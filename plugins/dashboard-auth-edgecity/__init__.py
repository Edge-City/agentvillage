"""Edge City dashboard auth: owner email OTP on Hermes's login form, the archive_read bearer, and
the resident guard (residents get a named set of dashboard features; landing admins get all).

See README.md. The archive_read token logic is in `_archive` and the resident guard in
`_resident_guard` (both standard library only).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from typing import Optional

try:
    from hermes_cli.dashboard_auth import (
        DashboardAuthProvider,
        InvalidCodeError,
        InvalidCredentialsError,
        LoginStart,
        ProviderError,
        RefreshExpiredError,
        Session,
        TokenPrincipal,
    )
except ModuleNotFoundError as _missing:
    # Only pytest imports this package without Hermes (to reach tests/, CI has no Hermes); the
    # placeholders let the module body load and register() refuses. Any other missing module raises.
    if (_missing.name or "").split(".")[0] != "hermes_cli":
        raise
    _HERMES_MISSING = _missing

    class DashboardAuthProvider:  # type: ignore[no-redef]
        pass

    class _Placeholder(Exception):
        pass

    InvalidCodeError = InvalidCredentialsError = ProviderError = RefreshExpiredError = _Placeholder  # type: ignore[misc]
    LoginStart = Session = TokenPrincipal = None  # type: ignore[assignment,misc]
else:
    _HERMES_MISSING = None

from . import _archive, _resident_guard

_log = logging.getLogger("dashboard-auth-edgecity")

_SIG_LEN = hashlib.sha256().digest_size
_ACCESS_TTL = 12 * 60 * 60
_REFRESH_TTL = 30 * 24 * 60 * 60
#: The signing key's generation. 1.3.0 replaces any key from before it once (SEC-1 M4): until 1.3.0
#: any dashboard session could download this store, so an older key may be known to a resident.
#: Every session signs in again once. Raise it to rotate again.
_KEY_EPOCH = "2"


def _env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if value:
        return value
    path = os.path.join(os.environ.get("HERMES_HOME", os.path.expanduser("~/.hermes")), ".env")
    try:
        # A line that is not UTF-8 leaves the others read; its own variable is unset.
        prefix = f"{name}=".encode()
        with open(path, "rb") as handle:
            for line in handle.read().splitlines():
                if line.startswith(prefix):
                    return line[len(prefix) :].decode("utf-8").strip().strip("'\"")
    except UnicodeDecodeError:
        return ""
    except OSError:
        pass
    return ""


def _looks_like_code(password: str) -> bool:
    text = (password or "").strip()
    return bool(text) and text.isdigit() and 4 <= len(text) <= 10


def _post_json(url: str, body: dict) -> tuple[int, dict]:
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            raw = response.read().decode("utf-8") or "{}"
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                parsed = {}
            return response.status, parsed if isinstance(parsed, dict) else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8") if exc.fp else ""
        try:
            parsed = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            parsed = {}
        return exc.code, parsed if isinstance(parsed, dict) else {}
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise ProviderError("control plane unavailable") from exc


def _sign(payload: dict, secret: bytes) -> str:
    raw = json.dumps(payload, separators=(",", ":")).encode()
    sig = hmac.new(secret, raw, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(raw + sig).decode()


def _unsign(token: str, secret: bytes, kind: str) -> Optional[dict]:
    try:
        blob = base64.urlsafe_b64decode(token.encode())
        if len(blob) <= _SIG_LEN:
            return None
        raw, sig = blob[:-_SIG_LEN], blob[-_SIG_LEN:]
        expected = hmac.new(secret, raw, hashlib.sha256).digest()
        if not hmac.compare_digest(sig, expected):
            return None
        payload = json.loads(raw)
    except Exception:
        return None
    if not isinstance(payload, dict) or payload.get("kind") != kind or not isinstance(payload.get("exp"), int) or payload["exp"] <= int(time.time()):
        return None
    return payload


_LOGIN_SCRIPT = """
<script>
(function () {
  function handle(form) {
    var emailInput = form.querySelector('input[name=username]');
    var codeInput = form.querySelector('input[name=password]');
    var emailWrap = emailInput && emailInput.closest('.field');
    var codeWrap = codeInput && codeInput.closest('.field');
    var codeLabel = codeWrap && codeWrap.querySelector('.field-label');
    var back = form.querySelector('.back-email');
    var title = document.querySelector('.card h1');
    var subtitle = document.querySelector('.subtitle');
    var btn = form.querySelector('button[type=submit]');
    var emailTitle = title ? title.textContent : '';
    var emailSubtitle = subtitle ? subtitle.textContent : '';
    if (codeWrap) { codeWrap.hidden = true; codeWrap.style.display = 'none'; }
    if (codeLabel) codeLabel.hidden = true;
    function showCode(email) {
      if (emailWrap) { emailWrap.hidden = true; emailWrap.style.display = 'none'; }
      if (codeWrap) { codeWrap.hidden = false; codeWrap.style.display = ''; }
      if (title) title.textContent = 'Enter verification code';
      if (subtitle) subtitle.textContent = 'We sent a 6-digit code to ' + email;
      if (btn) btn.textContent = 'Verify';
      if (back) back.hidden = false;
      if (codeInput) { codeInput.value = ''; codeInput.required = true; codeInput.focus(); }
    }
    function showEmail() {
      if (emailWrap) { emailWrap.hidden = false; emailWrap.style.display = ''; }
      if (codeWrap) { codeWrap.hidden = true; codeWrap.style.display = 'none'; }
      if (title) title.textContent = emailTitle;
      if (subtitle) subtitle.textContent = emailSubtitle;
      if (btn) btn.textContent = 'Sign in';
      if (back) back.hidden = true;
      if (codeInput) { codeInput.value = ''; codeInput.required = false; }
      if (emailInput) emailInput.focus();
    }
    if (back) back.addEventListener('click', showEmail);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var err = form.querySelector('.form-error');
      ev.stopImmediatePropagation();
      if (err) { err.hidden = true; err.textContent = ''; }
      var code = ((codeInput && codeInput.value) || '').trim();
      // The code box is showing and holds no code: the browser asks for one. An empty code asks the server to send one.
      if (codeInput && codeInput.required && !code) {
        codeInput.value = '';
        form.reportValidity();
        return;
      }
      if (btn) btn.disabled = true;
      var body = {
        provider: form.getAttribute('data-provider') || '',
        username: (emailInput && emailInput.value) || '',
        password: code,
        next: (form.querySelector('input[name=next]') || {}).value || ''
      };
      fetch('/auth/password-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'same-origin'
      }).then(function (resp) {
        if (resp.ok) {
          return resp.json().then(function (data) {
            window.location.assign((data && data.next) || '/');
          });
        }
        if (resp.status === 401 && !body.password) {
          showCode(body.username);
          if (btn) btn.disabled = false;
          return;
        }
        return resp.json().catch(function () { return {}; }).then(function (data) {
          var msg = resp.status === 429
            ? 'Too many attempts. Please wait and try again.'
            : (resp.status === 401 ? 'Invalid email or code.' : 'Sign-in failed. Please try again.');
          if (resp.status === 503 && typeof data.detail === 'string') {
            msg = data.detail.replace(/^Provider unreachable: /, '');
          }
          if (err) { err.textContent = msg; err.hidden = false; }
          if (btn) btn.disabled = false;
        });
      }).catch(function () {
        if (err) { err.textContent = 'Network error. Please try again.'; err.hidden = false; }
        if (btn) btn.disabled = false;
      });
    }, true);
  }
  var forms = document.querySelectorAll('form.provider-form[data-provider="edgecity"]');
  for (var i = 0; i < forms.length; i++) { handle(forms[i]); }
})();
</script>
"""




def _patch_hermes_login() -> None:
    """Adapt only this provider's form; leave other providers and branding alone."""
    try:
        from hermes_cli.dashboard_auth import login_page
    except ImportError:
        return
    original = login_page._render_password_form
    if getattr(original, "_edgecity", False):
        return
    def render(provider, next_path: str) -> str:
        if provider.name != "edgecity":
            return original(provider, next_path)
        html = (
            original(provider, next_path)
            .replace(">Username</span>", ">Edge City Email</span>")
            .replace(
                'type="text" name="username" autocomplete="username"',
                'type="email" name="username" autocomplete="email" placeholder="you@edgecity.live"',
            )
            .replace(">Password</span>", ">Code</span>")
            .replace(
                'type="password" name="password" autocomplete="current-password" required',
                'type="text" name="password" aria-label="Verification code" autocomplete="one-time-code" inputmode="numeric" maxlength="10" placeholder="000000"',
            )
            .replace(
                '<button class="provider-btn" type="submit">Sign in</button>',
                '<button class="provider-btn" type="submit">Sign in</button>\n'
                '        <button type="button" class="back-email" hidden>Use a different email</button>',
            )
        )
        return re.sub(
            r'(<label class="field")(>\s*<span class="field-label">Code</span>)',
            r'\1 hidden style="display:none"\2',
            html,
            count=1,
        ) + _LOGIN_SCRIPT

    render._edgecity = True
    login_page._render_password_form = render


class EdgeCityDashboardAuth(DashboardAuthProvider):
    name = "edgecity"
    display_name = "Edge City"
    supports_password = True

    def __init__(self) -> None:
        self._tenant_id = _env("TENANT_ID")
        self._cp = _env("CONTROL_PLANE_URL").rstrip("/")
        self._landing = _env("LANDING_URL").rstrip("/")
        if not self._tenant_id or not self._cp:
            raise ValueError("TENANT_ID and CONTROL_PLANE_URL are required")
        home = os.environ.get("HERMES_HOME", os.path.expanduser("~/.hermes"))
        private = os.path.join(home, ".dashboard-auth-edgecity")
        os.makedirs(private, mode=0o700, exist_ok=True)
        os.chmod(private, 0o700)
        self._db_path = os.path.join(private, "sessions.sqlite3")
        fd = os.open(self._db_path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
        os.chmod(self._db_path, 0o600)
        with self._db() as db:
            # One writer at a time across processes, so exactly one of them rotates an old key.
            db.execute("BEGIN IMMEDIATE")
            db.execute("CREATE TABLE IF NOT EXISTS identity (tenant TEXT PRIMARY KEY, secret BLOB NOT NULL)")
            db.execute("""CREATE TABLE IF NOT EXISTS sessions (
                sid TEXT PRIMARY KEY, tenant TEXT NOT NULL, subject TEXT NOT NULL,
                email TEXT NOT NULL, role TEXT NOT NULL, absolute_exp INTEGER NOT NULL,
                refresh_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)""")
            db.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            epoch = db.execute("SELECT value FROM meta WHERE key = 'key_epoch'").fetchone()
            if epoch is None or epoch[0] != _KEY_EPOCH:
                # A key from an older version may have been downloaded: replace it, and drop every
                # session row (no token signed with the old key verifies any more).
                db.execute("DELETE FROM identity")
                db.execute("DELETE FROM sessions")
                db.execute("INSERT OR REPLACE INTO meta VALUES ('key_epoch', ?)", (_KEY_EPOCH,))
                _log.info("dashboard-auth-edgecity: signing key generation %s; every session signs in again once", _KEY_EPOCH)
            db.execute("INSERT OR IGNORE INTO identity VALUES (?, ?)", (self._tenant_id, secrets.token_bytes(32)))
            self._secret = bytes(db.execute("SELECT secret FROM identity WHERE tenant = ?", (self._tenant_id,)).fetchone()[0])

    @contextmanager
    def _db(self):
        db = sqlite3.connect(self._db_path, timeout=10)
        try:
            with db:
                yield db
        finally:
            db.close()

    def _authorize(self, payload: dict) -> bool:
        status, body = _post_json(
            f"{self._cp}/tenants/{self._tenant_id}/dashboard-auth/authorize",
            {"user_id": payload["sub"], "email": payload["email"], "role": payload["role"]},
        )
        if status in (401, 403, 404):
            return False
        if status != 200 or body.get("ok") is not True:
            raise ProviderError("session authorization unavailable")
        return True

    def _payload(self, token: str, kind: str):
        payload = _unsign(token, self._secret, kind)
        if payload is None or payload.get("tenant") != self._tenant_id:
            return None
        if not all(isinstance(payload.get(key), str) for key in ("sid", "sub", "email", "role")):
            return None
        return payload

    def _active(self, db, payload):
        row = db.execute(
            "SELECT subject, email, role, absolute_exp, refresh_hash, revoked FROM sessions WHERE sid = ? AND tenant = ?",
            (payload["sid"], self._tenant_id),
        ).fetchone()
        if not row or row[5] or row[3] <= int(time.time()) or tuple(row[:3]) != (payload["sub"], payload["email"], payload["role"]):
            return None
        return row

    def start_login(self, *, redirect_uri: str) -> LoginStart:
        if not self._landing:
            raise ProviderError("LANDING_URL is not set")
        parsed = urllib.parse.urlparse(redirect_uri)
        if parsed.scheme not in ("http", "https") or not (parsed.path or "").endswith("/auth/callback"):
            raise ProviderError("invalid redirect_uri")
        code_verifier = base64.urlsafe_b64encode(secrets.token_bytes(64)).rstrip(b"=").decode()
        state = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
        params = urllib.parse.urlencode(
            {
                "tenantId": self._tenant_id,
                "redirect_uri": redirect_uri,
                "state": state,
            }
        )
        return LoginStart(
            redirect_url=f"{self._landing}/admin/dashboard-sso?{params}",
            cookie_payload={"hermes_session_pkce": f"state={state};verifier={code_verifier}"},
        )

    def complete_login(self, *, code: str, state: str, code_verifier: str, redirect_uri: str) -> Session:
        status, body = _post_json(
            f"{self._cp}/dashboard-admin/exchange",
            {"ticket": code, "tenantId": self._tenant_id},
        )
        if status == 400 or status == 401:
            raise InvalidCodeError("admin ticket rejected")
        if status != 200:
            raise ProviderError(f"admin exchange failed ({status})")
        if not body.get("user_id"):
            raise ProviderError("admin exchange returned no identity")
        return self._mint(str(body["user_id"]), str(body.get("email") or ""), "admin")

    def complete_password_login(self, *, username: str, password: str) -> Session:
        email = (username or "").strip().lower()
        if not email or "@" not in email:
            raise InvalidCredentialsError("invalid credentials")
        if not password.strip():
            status, _body = _post_json(
                f"{self._cp}/tenants/{self._tenant_id}/dashboard-auth/send",
                {"email": email},
            )
            if status != 200 or _body.get("ok") is not True:
                raise ProviderError("Too many attempts. Please wait." if status == 429 else "Could not send login code.")
            raise InvalidCredentialsError("code sent")
        if not _looks_like_code(password):
            raise InvalidCredentialsError("invalid code")
        status, body = _post_json(
            f"{self._cp}/tenants/{self._tenant_id}/dashboard-auth/verify",
            {"email": email, "code": password.strip()},
        )
        if status != 200:
            if status >= 500 or status == 429:
                raise ProviderError("Too many attempts. Please wait." if status == 429 else "Could not verify login code.")
            raise InvalidCredentialsError("invalid credentials")
        if not body.get("user_id") or str(body.get("email") or "").lower() != email:
            raise ProviderError("identity response invalid")
        return self._mint(str(body["user_id"]), email, "owner")

    def verify_session(self, *, access_token: str) -> Optional[Session]:
        payload = self._payload(access_token, "access")
        if payload is None:
            return None
        with self._db() as db:
            if not self._active(db, payload):
                return None
        if not self._authorize(payload):
            self._revoke(payload["sid"])
            return None
        return self._session(payload["sub"], payload["email"], payload["role"], payload["exp"], access_token, "")

    def refresh_session(self, *, refresh_token: str) -> Session:
        payload = self._payload(refresh_token, "refresh")
        if payload is None:
            raise RefreshExpiredError("refresh token expired or invalid")
        if not self._authorize(payload):
            self._revoke(payload["sid"])
            raise RefreshExpiredError("session no longer authorized")
        with self._db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = self._active(db, payload)
            if not row:
                raise RefreshExpiredError("session revoked or expired")
            digest = hashlib.sha256(refresh_token.encode()).hexdigest()
            if not hmac.compare_digest(row[4], digest):
                db.execute("UPDATE sessions SET revoked = 1 WHERE sid = ?", (payload["sid"],))
                db.commit()
                raise RefreshExpiredError("refresh token reused; session revoked")
            session = self._tokens(payload["sub"], payload["email"], payload["role"], payload["sid"], row[3])
            db.execute("UPDATE sessions SET refresh_hash = ? WHERE sid = ?",
                       (hashlib.sha256(session.refresh_token.encode()).hexdigest(), payload["sid"]))
            return session

    def _revoke(self, sid: str) -> None:
        with self._db() as db:
            db.execute("UPDATE sessions SET revoked = 1 WHERE sid = ? AND tenant = ?", (sid, self._tenant_id))

    def revoke_session(self, *, refresh_token: str) -> None:
        payload = self._payload(refresh_token, "refresh")
        if payload:
            self._revoke(payload["sid"])

    def _mint(self, user_id: str, email: str, role: str) -> Session:
        absolute_exp = int(time.time()) + _REFRESH_TTL
        sid = secrets.token_urlsafe(32)
        session = self._tokens(user_id, email, role, sid, absolute_exp)
        with self._db() as db:
            db.execute("DELETE FROM sessions WHERE absolute_exp <= ?", (int(time.time()),))
            db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
                       (sid, self._tenant_id, user_id, email, role, absolute_exp,
                        hashlib.sha256(session.refresh_token.encode()).hexdigest()))
        return session

    def _tokens(self, user_id: str, email: str, role: str, sid: str, absolute_exp: int) -> Session:
        exp = min(int(time.time()) + _ACCESS_TTL, absolute_exp)
        common = {"sub": user_id, "email": email, "role": role, "sid": sid, "tenant": self._tenant_id}
        access = _sign({**common, "kind": "access", "exp": exp}, self._secret)
        refresh = _sign({**common, "kind": "refresh", "exp": absolute_exp, "nonce": secrets.token_urlsafe(32)}, self._secret)
        return self._session(user_id, email, role, exp, access, refresh)

    def _session(self, user_id: str, email: str, role: str, exp: int, access: str, refresh: str) -> Session:
        return Session(
            user_id=user_id,
            email=email,
            display_name=email or user_id,
            org_id=role,
            provider=self.name,
            expires_at=exp,
            access_token=access,
            refresh_token=refresh,
        )


class EdgeCityArchiveReadAuth(DashboardAuthProvider):
    """Token-only provider for the archive job's per-tenant archive_read bearer (DATA-88).

    Never offered at login and never accepts a cookie or a session bearer
    (`supports_session=False`, `verify_session` returns None). `verify_token` answers only
    inside the route wrapper's decision on `GET /api/sessions` or
    `GET /api/sessions/<id>/messages`, signalled through this instance's own `archive_scope`
    (so a wrapper from any load of the plugin agrees with whichever instance is registered);
    asked by Hermes's generic seam about any other token route it returns None, so the token
    never authenticates anything else."""

    name = _archive.PROVIDER_NAME
    display_name = "Edge City archive (service credential)"
    supports_token = True
    supports_session = False
    _edgecity_archive = True

    def __init__(self) -> None:
        self.archive_scope = _archive.new_scope()

    def verify_token(self, *, token: str) -> Optional[TokenPrincipal]:
        if not _archive.verify(self.archive_scope, token):
            return None
        return TokenPrincipal(principal=_archive.PRINCIPAL, provider=self.name, scopes=(_archive.SCOPE,))

    def start_login(self, *, redirect_uri: str) -> LoginStart:
        raise NotImplementedError("edgecity-archive is a service credential; there is no login flow")

    def complete_login(self, *, code: str, state: str, code_verifier: str, redirect_uri: str) -> Session:
        raise NotImplementedError("edgecity-archive is a service credential; there is no login flow")

    def verify_session(self, *, access_token: str) -> Optional[Session]:
        return None

    def refresh_session(self, *, refresh_token: str) -> Session:
        raise RefreshExpiredError("edgecity-archive never issues sessions")

    def revoke_session(self, *, refresh_token: str) -> None:
        return None


def _registered_archive_provider():
    """The archive provider as Hermes's registry holds it now, or None (fail closed)."""
    from hermes_cli.dashboard_auth import get_provider

    provider = get_provider(_archive.PROVIDER_NAME)
    if getattr(provider, "_edgecity_archive", False) and getattr(provider, "supports_token", False):
        return provider if hasattr(provider, "archive_scope") else None
    return None


def _register_archive_read(ctx) -> None:
    """Register the token-only provider, then scope it with the route wrapper. Any failure
    leaves the archive token accepted nowhere and the owner login untouched."""
    try:
        provider = EdgeCityArchiveReadAuth()
        ctx.register_dashboard_auth_provider(provider)
        from hermes_cli.dashboard_auth import get_provider, token_auth

        if get_provider(_archive.PROVIDER_NAME) is not provider:
            # Hermes ignored the registration (a non-launch profile scope loads the plugin again
            # under another module name): leave the launch scope's provider and wrapper alone.
            _log.info("dashboard-auth-edgecity: archive_read wrapper left as is (registration_ignored)")
            return
        if not _archive.install(token_auth, lookup_provider=_registered_archive_provider):
            _log.warning("dashboard-auth-edgecity: archive_read not installed (seam_missing)")
    except Exception as exc:  # noqa: BLE001 - never break the owner login over the archive token
        _log.warning("dashboard-auth-edgecity: archive_read not installed (%s)", type(exc).__name__)


class ResidentGuardNotInstalled(RuntimeError):
    """The HTTP seam is missing: the plugin refuses to load, so Hermes refuses to serve a gated
    dashboard without its provider (fail closed, `web_server.py:1136`)."""


def _gateway_modules():
    """`tui_gateway.server`, `tui_gateway.ws` and `tui_gateway.server_requests`, loaded the first
    time a resident opens the chat socket (in the dashboard, `start_server` has imported
    `tui_gateway.server` by then)."""
    from tui_gateway import server, server_requests, ws

    return server, ws, server_requests


def _stored_session(session_id, profile=None, *, prefix):
    """One stored session's owner fields, read the way the session routes read it
    (`web_routers/sessions.py`: the profile's store, read only; an exact id, else, with `prefix`, the
    one unambiguous prefix match). None when there is no such session. Raises on a store failure
    (the guard then refuses)."""
    from hermes_cli.web_server_sessions import _open_session_db_for_profile

    db = _open_session_db_for_profile(profile or None, read_only=True)
    try:
        if prefix:
            resolved = db.resolve_session_id(session_id)
        else:
            resolved = session_id if db.get_session(session_id) else None
        row = db.get_session(resolved) if resolved else None
    finally:
        db.close()
    if not row:
        return None
    return {"id": row.get("id"), "user_id": row.get("user_id"), "source": row.get("source")}


def _session_owners(ids, profile=None):
    """`{id: {"id", "user_id", "source"}}` for the stored sessions among `ids` (exact ids, the
    profile's store, read only, one open), for the gateway's list rows. Raises on a store failure
    (the guard then refuses the list)."""
    from hermes_cli.web_server_sessions import _open_session_db_for_profile

    db = _open_session_db_for_profile(profile or None, read_only=True)
    try:
        out = {}
        for session_id in dict.fromkeys(ids):
            row = db.get_session(session_id)
            if row:
                out[session_id] = {"id": row.get("id"), "user_id": row.get("user_id"), "source": row.get("source")}
        return out
    finally:
        db.close()


def _session_list_page(query, limit, offset):
    """One page of Hermes's own `GET /api/sessions` handler (`web_routers/sessions.py` `get_sessions`)
    under the request's filters and order, compact rows only: what the guard builds a resident's
    own list from. The handler has already answered this query with a 200, so its parameters are
    valid; anything it raises refuses the list."""
    from hermes_cli.web_routers.sessions import get_sessions

    return get_sessions(
        limit=limit, offset=offset, min_messages=int(query.get("min_messages", 0)),
        archived=query.get("archived", "exclude"), order=query.get("order", "created"),
        source=query.get("source"), sources=query.get("sources"), exclude_sources=query.get("exclude_sources"),
        cwd_prefix=query.get("cwd_prefix"), full=False, profile=query.get("profile"))


def _reference_parser(text):
    from agent.context_references import parse_context_references

    return parse_context_references(text)


def _prompt_sanitizer(text):
    from hermes_cli.input_sanitize import sanitize_user_prompt_text

    return sanitize_user_prompt_text(text)


#: Where this plugin's own files are, for the agent read deny-list.
_PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
#: This plugin's private directory under HERMES_HOME: the signing key and the session store.
_PRIVATE_DIR_NAME = ".dashboard-auth-edgecity"


def _harden_agent_reads() -> None:
    """S-new-2, the cheap half: the key store and this plugin's own directory join Hermes's agent
    read deny-list (`agent.file_safety._READ_DENIED_DIRS`), so read_file and `@file:` refuse them,
    and `@file:`/`@folder:` to a private path under HERMES_HOME is refused for every caller
    (`harden_reference_reads`). Both required: if either seam is gone or reshaped, the plugin
    refuses to load, as for the HTTP seam. The agent's terminal can still read the store; moving
    the key out of its reach is SEC-2."""
    guard = _resident_guard
    try:
        from agent import file_safety

        ok = guard.harden_agent_reads(file_safety, [_PRIVATE_DIR_NAME, _PLUGIN_DIR])
    except Exception as exc:  # noqa: BLE001
        _log.error("dashboard-auth-edgecity: agent read deny-list NOT extended (%s); refusing to load",
                   type(exc).__name__)
        raise ResidentGuardNotInstalled(type(exc).__name__) from exc
    if not ok:
        _log.error("dashboard-auth-edgecity: agent read deny-list NOT extended (seam_missing); refusing to load")
        raise ResidentGuardNotInstalled("agent_reads_seam_missing")
    try:
        from agent import context_references

        refs_ok = guard.harden_reference_reads(context_references)
    except Exception as exc:  # noqa: BLE001
        _log.error("dashboard-auth-edgecity: @file: private-path check NOT installed (%s); refusing to load",
                   type(exc).__name__)
        raise ResidentGuardNotInstalled(type(exc).__name__) from exc
    if not refs_ok:
        # Required as the deny-list is (SEC1-refute2 N-r3-3): in the messaging gateway this check is
        # the only line against @file: to config.yaml, plugin code, hooks and the key store.
        _log.error("dashboard-auth-edgecity: @file: private-path check NOT installed (seam_missing); refusing to load")
        raise ResidentGuardNotInstalled("references_seam_missing")


def _files_module():
    return sys.modules.get("hermes_cli.web_routers.files")


def _install_chat_tab(guard) -> None:
    """The Chat tab for residents (1.4.0): `/api/pty` with a credential bound to the resident's
    login (README "The Chat tab"). Optional: without its seams a resident's `/api/pty` is refused,
    as in 1.3.x, and everything else stands."""
    try:
        from fastapi import HTTPException
        from hermes_cli import web_server_chat
        from hermes_cli.dashboard_auth import ws_tickets
        from hermes_cli.pty_session import RegistryFull

        ok = guard.install_pty(web_server_chat, ws_tickets,
                               refusal=lambda detail: HTTPException(status_code=403, detail=detail),
                               registry_full=RegistryFull)
    except Exception as exc:  # noqa: BLE001
        _log.warning("dashboard-auth-edgecity: the Chat tab stays closed to residents (%s)", type(exc).__name__)
        return
    if not ok:
        _log.warning("dashboard-auth-edgecity: the Chat tab stays closed to residents (seam_missing)")


def _install_resident_guard() -> None:
    """Install the resident guard on its three seams (README "Resident guard"). The HTTP seam is
    required: without it the plugin does not load. Without the socket seam the embedded chat is
    switched off for every session. The gateway seam installs the first time a resident opens the
    chat socket; until it is in place, residents cannot open it."""
    guard = _resident_guard
    _harden_agent_reads()
    try:
        import hermes_cli

        guard.set_private_roots([os.path.dirname(os.path.dirname(os.path.abspath(hermes_cli.__file__)))])
    except Exception:  # noqa: BLE001 - HERMES_HOME's own trees are private regardless
        pass
    try:
        from hermes_cli.dashboard_auth import middleware

        http_ok = guard.install(middleware)
    except Exception as exc:  # noqa: BLE001
        _log.error("dashboard-auth-edgecity: resident guard NOT installed (%s); refusing to load", type(exc).__name__)
        raise ResidentGuardNotInstalled(type(exc).__name__) from exc
    if not http_ok:
        _log.error("dashboard-auth-edgecity: resident guard NOT installed (seam_missing); refusing to load")
        raise ResidentGuardNotInstalled("seam_missing")
    try:
        from hermes_cli.dashboard_auth import ws_tickets

        tickets_ok = guard.install_tickets(ws_tickets)
    except Exception:  # noqa: BLE001
        tickets_ok = False
    if not tickets_ok:
        _log.warning("dashboard-auth-edgecity: socket tickets carry no role (seam_missing); "
                     "every socket is a resident's, the console and terminal are closed to admins too")
    try:
        from hermes_cli import web_server_chat

        ws_ok = guard.install_ws(web_server_chat)
    except Exception:  # noqa: BLE001
        ws_ok = False
    if not ws_ok:
        web_server = sys.modules.get("hermes_cli.web_server")
        closed = web_server is not None and guard.close_embedded_chat(web_server)
        _log.error("dashboard-auth-edgecity: socket guard NOT installed (seam_missing); embedded chat %s",
                   "switched off for every session" if closed else "left to Hermes (no dashboard in this process)")
    if ws_ok and tickets_ok:
        _install_chat_tab(guard)
    else:
        _log.warning("dashboard-auth-edgecity: the Chat tab stays closed to residents (socket seam missing)")
    guard.set_loader("gateway", _gateway_modules)
    guard.set_loader("files", _files_module)
    guard.set_session_lookup(_stored_session)
    guard.set_session_owners(_session_owners)
    guard.set_session_list(_session_list_page)
    guard.set_reference_parser(_reference_parser)
    guard.set_prompt_sanitizer(_prompt_sanitizer)
    if "tui_gateway.server" in sys.modules and "tui_gateway.ws" in sys.modules:
        guard._ensure("gateway")
    _log.info("dashboard-auth-edgecity: resident guard on (edgecity admin sessions: everything; "
              "everyone else: the resident allow-list)")


def register(ctx) -> None:
    if _HERMES_MISSING is not None:
        raise ImportError("dashboard-auth-edgecity needs hermes_cli.dashboard_auth") from _HERMES_MISSING
    # The guard first: if it cannot install, no provider is registered and a gated dashboard does
    # not start.
    _install_resident_guard()
    try:
        provider = EdgeCityDashboardAuth()
    except ValueError:
        # No edgecity provider means no edgecity admin: every session gets the resident list.
        return
    ctx.register_dashboard_auth_provider(provider)
    _register_archive_read(ctx)
    _patch_hermes_login()
