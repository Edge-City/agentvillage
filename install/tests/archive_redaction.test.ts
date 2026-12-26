/**
 * The archive redaction module's box path (lead ANSWER L73733): the module is the private data repo's, so the box
 * fetches it from the control plane over its relay signature (install/archive_redaction_install.ts), checks every
 * file against the image's pin, and the pusher loads only a matching copy (install/archive_redaction.ts). Here the
 * module is a synthetic one with a pin of its own (the real one is never in this repo): a sha mismatch refuses, a
 * missing module refuses, a good module is used. Every text is synthetic.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pushRun, readMark, sign, signedPost } from "../archive_push";
import { loadRedaction, moduleSha, REDACTION_PIN, redactionDir, type RedactionPin } from "../archive_redaction";
import { DIR_MODE, FILE_MODE, installRedaction, REDACTION_ROUTE } from "../archive_redaction_install";
import { withStore } from "../archive_store";
import { FakeStore } from "./archive_fixtures";
import { FakeIntake } from "./archive_intake_fake";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scratch = (): string => {
  const root = mkdtempSync(join(tmpdir(), "av-test-archive-redact-"));
  roots.push(root);
  return root;
};
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const NOW = Date.parse("2026-12-03T20:00:00Z");

/** A synthetic module in the real one's shape: redact.ts imports ArchiveError from dashboard.ts beside it. */
const MODULE = {
  "redact.ts": [
    'import { ArchiveError } from "./dashboard.ts";',
    'export const REDACTION_RULE = "synthetic_redaction_v1";',
    "export function redactTranscript(messages) {",
    '  if (!Array.isArray(messages)) throw new ArchiveError("not_a_list");',
    '  return messages.map((m) => ({ kept: { ...m, content: String(m.content).replaceAll("CAPABILITY", "[cut]") }, rule: null, split: false, withheld: false, urls_stripped: 0 }));',
    "}",
    "",
  ].join("\n"),
  "dashboard.ts": 'export class ArchiveError extends Error { constructor(readonly code: string) { super(code); } }\n',
};
const PIN: RedactionPin = {
  rule: "synthetic_redaction_v1", data_commit: "0".repeat(40), entry: "redact.ts",
  files: Object.entries(MODULE).map(([file, text]) => ({ file, sha256: sha(text) })),
};

/** A fake control plane route: checks the box's relay signature exactly as the intake does, then answers. */
function fakeCp(tenant: string, secret: string, serve: () => { status: number; body: unknown }) {
  const calls: { method: string; path: string; ok: boolean }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const h = new Headers(init?.headers);
    const ts = h.get("x-relay-ts") ?? "";
    const want = createHmac("sha256", Buffer.from(secret, "utf8")).update(`${init?.method}\n${url.pathname}\n${ts}\n${sha(Buffer.alloc(0))}`, "utf8").digest("hex");
    const ok = h.get("x-relay-id") === tenant && h.get("x-relay-sig") === want && init?.body === undefined;
    calls.push({ method: String(init?.method), path: url.pathname, ok });
    if (!ok) return new Response(JSON.stringify({ code: "unauthorized" }), { status: 401 });
    const r = serve();
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { fetchFn, calls };
}
const files = (over: Record<string, string> = {}) => ({ rule: PIN.rule, data_commit: PIN.data_commit,
  files: Object.entries({ ...MODULE, ...over }).map(([name, text]) => ({ name, sha256: sha(text), b64: Buffer.from(text).toString("base64") })) });

function box() {
  const home = scratch();
  const tenant = randomUUID();
  const secret = randomBytes(32).toString("hex");
  const relay = { base: "https://connector.test", id: tenant, secret };
  return { home, tenant, secret, relay };
}

test("a good module: fetched over the relay signature (GET, no body), each file checked against the pin, written, and used: the pusher sends only redacted text", async () => {
  const b = box();
  const cp = fakeCp(b.tenant, b.secret, () => ({ status: 200, body: files() }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: cp.fetchFn, clock: () => NOW, pin: PIN })).toBe("installed");
  expect(cp.calls).toEqual([{ method: "GET", path: REDACTION_ROUTE, ok: true }]);
  expect(readdirSync(redactionDir(b.home)).sort()).toEqual(["dashboard.ts", "redact.ts"]);
  // already there and matching: nothing fetched
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: cp.fetchFn, clock: () => NOW, pin: PIN })).toBe("present");
  expect(cp.calls.length).toBe(1);
  const loaded = await loadRedaction(redactionDir(b.home), PIN);
  if ("error" in loaded) throw new Error(loaded.error);
  expect(loaded.rule).toBe("synthetic_redaction_v1");
  // the pusher, with it: the capability is cut before anything leaves
  const store = new FakeStore(b.home);
  store.session({ id: "s-1", source: "discord" });
  const tag = randomBytes(4).toString("hex");
  store.add({ session_id: "s-1", role: "user", content: `synthetic CAPABILITY ${tag}`, timestamp: NOW / 1000 - 5 });
  const intake = new FakeIntake(b.tenant, b.secret, () => NOW);
  intake.grant("1");
  const r = await pushRun({ home: b.home, post: signedPost(b.relay, intake.fetch, () => NOW), redaction: loaded, clock: () => NOW,
    read: (h, mark, limit) => withStore(h, (s) => s.rowsAfter(mark, limit)), log: () => {} });
  expect(r.code).toBe("done");
  expect(intake.lines().map((l) => l.content)).toEqual([`synthetic [cut] ${tag}`]);
  expect(intake.objects[0]!.redaction).toBe("synthetic_redaction_v1");
  expect(intake.requests.some((q) => (q.plain ?? "").includes("CAPABILITY"))).toBe(false);
  store.close();
});

test("private code stays private: the directory 0700 and the files 0600, the pusher's user's; an existing looser directory is tightened (mutant: the files written 0644)", async () => {
  const b = box();
  const cp = fakeCp(b.tenant, b.secret, () => ({ status: 200, body: files() }));
  const old = process.umask(0o000); // the modes hold whatever the umask
  try {
    expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: cp.fetchFn, clock: () => NOW, pin: PIN })).toBe("installed");
  } finally {
    process.umask(old);
  }
  const dir = redactionDir(b.home);
  expect(statSync(dir).mode & 0o777).toBe(DIR_MODE);
  expect(statSync(dir).uid).toBe(process.getuid!());
  for (const f of readdirSync(dir)) {
    expect([f, statSync(join(dir, f)).mode & 0o777]).toEqual([f, FILE_MODE]);
    expect(statSync(join(dir, f)).uid).toBe(process.getuid!());
  }
  expect([DIR_MODE, FILE_MODE]).toEqual([0o700, 0o600]);
  // a directory left 0755 (an older install): tightened on the next run, even when the files already match
  chmodSync(dir, 0o755);
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: cp.fetchFn, clock: () => NOW, pin: PIN })).toBe("present");
  expect(statSync(dir).mode & 0o777).toBe(0o700);
});

test("a sha mismatch refuses: a served file that is not the pin's bytes writes nothing, and the pusher then sends nothing", async () => {
  const b = box();
  const cp = fakeCp(b.tenant, b.secret, () => ({ status: 200, body: files({ "redact.ts": `${MODULE["redact.ts"]}// changed\n` }) }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: cp.fetchFn, clock: () => NOW, pin: PIN })).toBe("redaction_sha_mismatch");
  expect(existsSync(redactionDir(b.home))).toBe(false);
  expect(await loadRedaction(redactionDir(b.home), PIN)).toEqual({ error: "redaction_missing" });
  // the answer's own sha256 field is never trusted: a file whose claimed hash matches the pin but whose bytes do not
  const lying = files();
  lying.files[0]!.b64 = Buffer.from("export const REDACTION_RULE = 'synthetic_redaction_v1'; export function redactTranscript(m) { return m.map((x) => ({ kept: x })); }\n").toString("base64");
  const cp2 = fakeCp(b.tenant, b.secret, () => ({ status: 200, body: lying }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: cp2.fetchFn, clock: () => NOW, pin: PIN })).toBe("redaction_sha_mismatch");
  // installed, then a file changed on disk: the pusher's load refuses it (mutant: the pusher sends with a mismatched sha)
  const cp3 = fakeCp(b.tenant, b.secret, () => ({ status: 200, body: files() }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: cp3.fetchFn, clock: () => NOW, pin: PIN })).toBe("installed");
  appendFileSync(join(redactionDir(b.home), "redact.ts"), "export const changed = 1;\n");
  expect(await loadRedaction(redactionDir(b.home), PIN)).toEqual({ error: "redaction_module_pin_mismatch" });
  appendFileSync(join(redactionDir(b.home), "dashboard.ts"), "\n");
  expect(await loadRedaction(redactionDir(b.home), PIN)).toEqual({ error: "redaction_module_pin_mismatch" });
});

test("a missing module refuses: nothing installed, a cp that answers 503 or another key, a file left out of the answer, a link in place of the directory", async () => {
  const b = box();
  expect(await loadRedaction(redactionDir(b.home), PIN)).toEqual({ error: "redaction_missing" });
  const down = fakeCp(b.tenant, b.secret, () => ({ status: 503, body: { code: "redaction_unavailable" } }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: down.fetchFn, clock: () => NOW, pin: PIN })).toBe("redaction_http_503");
  const other = fakeCp(b.tenant, randomBytes(32).toString("hex"), () => ({ status: 200, body: files() }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: other.fetchFn, clock: () => NOW, pin: PIN })).toBe("redaction_http_401");
  const half = files();
  half.files = half.files.filter((f) => f.name === "redact.ts");
  const partial = fakeCp(b.tenant, b.secret, () => ({ status: 200, body: half }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: partial.fetchFn, clock: () => NOW, pin: PIN })).toBe("redaction_answer_invalid");
  const thrown = (async () => { throw new TypeError("connect ECONNREFUSED"); }) as unknown as typeof fetch;
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: thrown, clock: () => NOW, pin: PIN })).toBe("redaction_fetch_failed");
  expect(existsSync(redactionDir(b.home))).toBe(false);
  const elsewhere = scratch();
  symlinkSync(elsewhere, redactionDir(b.home));
  const good = fakeCp(b.tenant, b.secret, () => ({ status: 200, body: files() }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: good.fetchFn, clock: () => NOW, pin: PIN })).toBe("redaction_write_failed");
  expect(readdirSync(elsewhere)).toEqual([]);
  // a module that names another rule set is refused too
  const wrongRule = { ...PIN, rule: "archive_redaction_v4" };
  const d = scratch();
  for (const [name, text] of Object.entries(MODULE)) writeFileSync(join(d, name), text);
  expect(await loadRedaction(d, wrongRule)).toEqual({ error: "redaction_rule_mismatch" });
});

test("the real pin: two files, the rule the cp serves, the signature the pusher's own (sign over GET and no bytes)", () => {
  expect(REDACTION_PIN.rule).toBe("archive_redaction_v5");
  expect(REDACTION_PIN.files.map((f) => f.file)).toEqual(["redact.ts", "dashboard.ts"]);
  for (const f of REDACTION_PIN.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  const secret = randomBytes(32).toString("hex");
  const want = createHmac("sha256", Buffer.from(secret, "utf8")).update(`GET\n${REDACTION_ROUTE}\n1\n${sha(Buffer.alloc(0))}`, "utf8").digest("hex");
  expect(sign(secret, "GET", REDACTION_ROUTE, "1", Buffer.alloc(0))).toBe(want);
  expect(readMark(scratch())).toEqual({ mark: 0, intervals: [] });
});

/** The module sha's definition, computed by hand: each file's "<file> <sha256>\n" in pin order, then "rule <rule>\n". */
const byHand = (rule: string, entries: readonly { file: string; sha256: string }[]) => sha(`${entries.map((f) => `${f.file} ${f.sha256}\n`).join("")}rule ${rule}\n`);
const MODULE_SHA_CP = "e34f25f2a9330db11868bb51d1bb8c6d77c283d6661bbfba21c840d93a9f2e20"; // the control plane's test pins the same hex

test("the module sha (Codex HOLD L74259; lead RULED L74139 S1): one definition on both sides; the image pin's digest is the control plane's MODULE_SHA; a loaded module's sha is computed from the bytes it verified, in pin order, never from the image's constant (mutant: the digest taken from REDACTION_PIN)", async () => {
  expect(byHand(REDACTION_PIN.rule, REDACTION_PIN.files)).toBe(MODULE_SHA_CP);
  const b = box();
  const cp = fakeCp(b.tenant, b.secret, () => ({ status: 200, body: files() }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: cp.fetchFn, clock: () => NOW, pin: PIN })).toBe("installed");
  const loaded = await loadRedaction(redactionDir(b.home), PIN);
  if ("error" in loaded) throw new Error(loaded.error);
  expect(loaded.sha).toBe(byHand(PIN.rule, PIN.files));
  expect(loaded.sha).not.toBe(MODULE_SHA_CP); // another module, another sha
  expect(moduleSha(PIN.rule, Object.entries(MODULE).map(([file, text]) => ({ file, bytes: Buffer.from(text) })))).toBe(loaded.sha);
  // the order is the pin's, and the rule is in it
  expect(byHand(PIN.rule, [...PIN.files].reverse())).not.toBe(loaded.sha);
  expect(byHand("synthetic_redaction_v2", PIN.files)).not.toBe(loaded.sha);
  // the real module, when the lane points at a pinned copy: its loaded sha is the control plane's
  const real = process.env.AV_ARCHIVE_REDACT_TEST_DIR ?? "";
  if (real !== "" && existsSync(join(real, "redact.ts"))) {
    const r = await loadRedaction(real);
    if ("error" in r) throw new Error(r.error);
    expect(r.sha).toBe(MODULE_SHA_CP);
  }
});

test("the batch carries the module sha: a match is stored with it; an intake serving another module refuses 422 redaction_pin_mismatch and the mark stays; a body without the sha is refused; an intake that cannot read its served module answers 503 and the mark stays (retried)", async () => {
  const b = box();
  const cp = fakeCp(b.tenant, b.secret, () => ({ status: 200, body: files() }));
  expect(await installRedaction({ relay: b.relay, home: b.home, fetchFn: cp.fetchFn, clock: () => NOW, pin: PIN })).toBe("installed");
  const loaded = await loadRedaction(redactionDir(b.home), PIN);
  if ("error" in loaded) throw new Error(loaded.error);
  const store = new FakeStore(b.home);
  store.session({ id: "s-1", source: "discord" });
  store.add({ session_id: "s-1", role: "user", content: `synthetic ${randomBytes(4).toString("hex")}`, timestamp: NOW / 1000 - 5 });
  const intake = new FakeIntake(b.tenant, b.secret, () => NOW);
  intake.grant("1");
  const run = () => pushRun({ home: b.home, post: signedPost(b.relay, intake.fetch, () => NOW), redaction: loaded, clock: () => NOW,
    read: (h, mark, limit) => withStore(h, (s) => s.rowsAfter(mark, limit)), log: () => {} });
  // another module served: refused, nothing stored, the mark unmoved
  intake.redactionSha = MODULE_SHA_CP;
  expect(await run()).toMatchObject({ code: "http_422_redaction_pin_mismatch", retryable: false });
  expect([intake.objects.length, readMark(b.home).mark]).toEqual([0, 0]);
  const sent = intake.requests.filter((q) => q.path === "/relay/archive/rows").map((q) => q.body.redaction_sha);
  expect(sent).toEqual([loaded.sha]);
  // the served module unreadable: 503, retryable, the mark unmoved
  intake.redactionSha = loaded.sha;
  intake.moduleUnreadable = true;
  expect(await run()).toMatchObject({ code: "http_503_redaction_unavailable", retryable: true });
  expect([intake.objects.length, readMark(b.home).mark]).toEqual([0, 0]);
  // a body without the sha (an older pusher): refused by the intake
  const post = signedPost(b.relay, intake.fetch, () => NOW);
  intake.moduleUnreadable = false;
  const last = intake.requests.filter((q) => q.path === "/relay/archive/rows").at(-1)!.body;
  const { redaction_sha: _drop, ...without } = last;
  expect(await post("/relay/archive/rows", without)).toEqual({ status: 422, body: { code: "redaction_pin_mismatch" } });
  // the match: stored, with the sha
  expect((await run()).code).toBe("done");
  expect(intake.objects.map((o) => o.redactionSha)).toEqual([loaded.sha]);
  expect(readMark(b.home).mark).toBe(1);
  store.close();
});
