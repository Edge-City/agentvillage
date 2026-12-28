/**
 * A fake archive intake for the pusher's tests: the wire as the control plane's `src/archive-intake.js` states it in
 * its header (cp branch v3-discord-7-archive-intake 9eeb20c4), as a `fetch` function, so no socket is opened. It
 * checks the signature exactly as the intake does (hex HMAC-SHA256 under the box's secret of
 * "<METHOD>\n<path>\n<ts>\n<sha256 of the body>"), records every offer's answer keyed by its marks AND the interval
 * open when it was given, as the cp does since its A2/A3 fold (cp `v3-discord-7-archive-intake` d9541884): the interval
 * open now is read first, a take recorded under it is replayed, under another one the marks are answered afresh and
 * recorded beside the old answer; with none open, `wait`, never binding. It checks every rows line against the answer
 * recorded under the request's grant (keys, ids, sessions, platforms, roles, a non-null reach), keeps one object per
 * batch per grant and answers the receipt, or `kept: 0` when the interval is no longer open. `legacyReplay` makes it
 * answer as the cp did before that fold (any recorded take replayed by marks alone), to test the pusher's guard. The
 * real intake is exercised by the lane's integrated trace; this is the unit tests' stand-in.
 */
import { createHash, createHmac } from "node:crypto";
import { gunzipSync } from "node:zlib";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
/** cp relay-outbound.js normalizeDmText: line ends as LF, NFC, outer white space trimmed. */
const normalizeDmText = (t: string) => String(t ?? "").replace(/\r\n?/g, "\n").normalize("NFC").trim();
const LINE_KEYS = new Set(["id", "session_id", "role", "content", "timestamp", "platform", "chat_type", "session_started_at", "lineage_root", "lineage_cut"]);
const SESSION = /^[A-Za-z0-9_.:@-]{1,128}$/;

export interface Interval { id: string; brief: string; fromAt: string; reachFrom: string | null; gaps: { from: string; to: string }[] }
export interface StoredObject { from: number; to: number; interval: string; redaction: string; redactionSha: string; lines: Record<string, unknown>[]; supplement?: number }

export class FakeIntake {
  tenant: string;
  secret: string;
  clock: () => number;
  open: Interval | null = null;
  briefsR2 = ["r2-brief"];
  settleS = 600;
  /** Answers by marks, then by the interval they were given under ("0": a wait). */
  offers = new Map<string, Map<string, unknown>>();
  batches = new Map<string, { plainSha: string; sentSha: string; receipt: Record<string, unknown> }>();
  /** The sessions each recorded take's offer listed, by "<from>-<to>-<interval>". */
  offered = new Map<string, string[]>();
  /**
   * The control plane compares what a box offers and sends at marks already written with what was offered and sent there
   * before, and answers 409 `marks_taken` when it is not the same. false: an older one, which replays the old take and
   * the old receipt whatever the box holds now.
   */
  comparesSha = true;
  /** Answer as the cp did before its A2/A3 fold: a recorded take replayed by marks alone, whatever is open now. */
  legacyReplay = false;
  objects: StoredObject[] = [];
  /** Every request as the box sent it: path, the parsed body and, for rows, the plain text it carried. */
  requests: { path: string; body: Record<string, unknown>; plain?: string; status: number }[] = [];
  /** The next request to this path throws as a dropped connection would (after the intake read it, or before). */
  drop: { path: string; afterWrite: boolean } | null = null;
  /** The next request to this path is answered with this status. */
  failNext: { path: string; status: number; code: string } | null = null;
  /** Called just before a rows request is checked (a withdrawal between offer and rows). */
  beforeRows: (() => void) | null = null;
  down = false;
  /**
   * The module sha this intake serves (the cp computes it from its pin): a rows request with a missing, malformed or
   * other `redaction_sha` is refused 422 `redaction_pin_mismatch`, as the cp does. null: any well-formed sha.
   */
  redactionSha: string | null = null;
  /** The intake cannot read its own served module: rows refused 503 `redaction_unavailable`, as the cp does. */
  moduleUnreadable = false;
  /**
   * The platforms the open brief names for the agent's DM rows (the cp's AGENT_DM_PLATFORMS_BY_BRIEF),
   * carried in the take as `dm_platforms` and checked at rows, as the cp does. Every DM platform the box knows by
   * default, so tests about something else are unchanged; null: the take carries no list (an older cp).
   */
  dmPlatforms: string[] | null = ["discord", "telegram", "whatsapp", "whatsapp_cloud", "slack", "signal", "mattermost", "matrix", "sms", "dingtalk", "feishu",
    "wecom", "weixin", "bluebubbles", "qqbot", "yuanbao"];
  /**
   * The per-row DM proof (cp archive-intake.js proveDm), as the cp does it: every line on a platform in
   * `provable`, typed exactly `dm`, its session's chat id sent (dm_chats); each resident row's relay id (dm_msgs) among
   * `delivered` ("<platform>\n<chat>\n<relay id>", the relay's record) and unbound or bound to this row; each agent row in a
   * session tied (now, or in `tied`) to that conversation. Refused per row, counted in the fresh receipt (left_out), not
   * stored; an untied resident row refuses itself only; agent rows of a session not tied are
   * OWED (below). null: no proof (a cp without it: every line kept).
   */
  dmProof: { provable: string[]; delivered: Map<string, { content: string; at: number }>; bound: Map<string, string>; tied: Map<string, string> } | null = null;
  /** What the cp owes the box, by "<from>-<to>-<grant>": the sessions, the next supplement, the turn. */
  owed = new Map<string, { from: number; to: number; grant: string; sessions: Set<string>; next: number; owedAt: number; triedAt: number | null }>();
  /** OWED_PER_ANSWER as the cp has it. */
  owedPerAnswer = 8;
  /** The take's dm_provable (the cp's R2_PROVABLE_DM_PLATFORMS), carried at every take answer. */
  dmProvable: string[] = ["discord"];
  /** Rows requests that carried no proof capability are refused 409 (the cp's DM_PROOF_VERSION). */
  requireProof = true;
  /** The box's history retention as its latest offer said it ("unreadable": retention_unreadable; undefined: never said). */
  retentionDays: number | null | "unreadable" | undefined = undefined;
  private tick = 0;

  constructor(tenant: string, secret: string, clock: () => number) {
    this.tenant = tenant;
    this.secret = secret;
    this.clock = clock;
  }

  grant(id: string, brief = "r2-brief", reachFrom: string | null = null, gaps: { from: string; to: string }[] = []): void {
    this.open = { id, brief, fromAt: new Date(this.clock()).toISOString(), reachFrom, gaps };
  }

  withdraw(): void {
    this.open = null;
  }

  /** The per-row proof on (the cp at #738 round 2). */
  proofOn(): NonNullable<FakeIntake["dmProof"]> {
    this.dmProof ??= { provable: ["discord"], delivered: new Map(), bound: new Map(), tied: new Map() };
    return this.dmProof;
  }

  /**
   * The relay delivered message `relayId`, with `text`, to the box in that DM at `atMs` (relay-outbound.js note writes
   * relay_dm_deliveries: the id, a keyed hash of the text normalized as relay-outbound.js normalizeDmText does, the time).
   */
  recordDelivery(platform: string, chat: string, relayId: string, text: string, atMs: number = this.clock()): void {
    this.proofOn().delivered.set(`${platform}\n${chat}\n${relayId}`, { content: normalizeDmText(text), at: atMs });
  }

  /** Every line the estate holds, in object order. */
  lines(): Record<string, unknown>[] {
    return this.objects.flatMap((o) => o.lines);
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const bytes = Buffer.from(init?.body as Uint8Array);
    if (this.down) throw new TypeError("connect ECONNREFUSED");
    const reply = (status: number, body: unknown) => {
      this.requests.push({ path: url.pathname, body: safeJson(bytes), status });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    };
    const h = new Headers(init?.headers);
    const ts = h.get("x-relay-ts") ?? "";
    const want = createHmac("sha256", Buffer.from(this.secret, "utf8")).update(`${init?.method}\n${url.pathname}\n${ts}\n${sha(bytes)}`, "utf8").digest("hex");
    if (h.get("x-relay-id") !== this.tenant || h.get("x-relay-sig") !== want) return reply(401, { code: "unauthorized" });
    if (Math.abs(Math.floor(this.clock() / 1000) - Number(ts)) > 300) return reply(401, { code: "clock_skew" });
    if (this.drop && this.drop.path === url.pathname) {
      const { afterWrite } = this.drop;
      this.drop = null;
      if (afterWrite) this.handle(url.pathname, bytes);
      this.requests.push({ path: url.pathname, body: safeJson(bytes), status: 0 });
      throw new TypeError("socket hang up");
    }
    if (this.failNext && this.failNext.path === url.pathname) {
      const f = this.failNext;
      this.failNext = null;
      return reply(f.status, { code: f.code });
    }
    const [status, body, plain] = this.handle(url.pathname, bytes);
    this.requests.push({ path: url.pathname, body: safeJson(bytes), status, ...(plain !== undefined ? { plain } : {}) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  private handle(path: string, bytes: Buffer): [number, unknown, string?] {
    const b = safeJson(bytes);
    if (path === "/relay/archive/offer") return this.offer(b);
    if (path === "/relay/archive/rows") return this.rows(b);
    return [404, { code: "not_found" }];
  }

  private offer(b: Record<string, unknown>): [number, unknown] {
    const from = b.from_mark as number;
    const to = b.to_mark as number;
    const sessions = b.sessions as Record<string, unknown>[];
    if (Array.isArray(sessions) && sessions.length && this.requireProof && b.dm_proof !== 1) return [409, { code: "dm_proof_required" }];
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from || !Array.isArray(sessions)) return [400, { code: "marks_invalid" }];
    // the box's history retention (cp archive-intake.js validOffer): a whole number of days or null
    if ("retention_days" in b && !(b.retention_days === null || (Number.isSafeInteger(b.retention_days) && (b.retention_days as number) >= 0))) return [400, { code: "retention_days_invalid" }];
    // the box could not read it: `retention_unreadable: true` alone, never beside retention_days
    if ("retention_unreadable" in b && (b.retention_unreadable !== true || "retention_days" in b)) return [400, { code: "retention_days_invalid" }];
    if ("retention_days" in b) this.retentionDays = b.retention_days as number | null;
    if (b.retention_unreadable === true) this.retentionDays = "unreadable";
    for (const s of sessions) {
      if (Object.keys(s).some((k) => !["session_id", "platform", "started_at", "first_id", "last_id", "count", "oldest_at", "newest_at", "chat_type"].includes(k))) return [400, { code: "sessions_invalid" }];
      if ((s.first_id as number) <= from || (s.last_id as number) > to || (s.count as number) < 1) return [400, { code: "sessions_invalid" }];
    }
    const key = `${from}-${to}`;
    const byInterval = this.offers.get(key) ?? new Map<string, unknown>();
    this.offers.set(key, byInterval);
    if (this.legacyReplay) {
      const anyTake = [...byInterval.entries()].find(([i]) => i !== "0");
      if (anyTake) return [200, this.withOwed(anyTake[1])];
    }
    if (!this.open) {
      const wait = { take: null, wait: { settle_s: this.settleS } };
      byInterval.set("0", wait);
      return [200, wait];
    }
    const recorded = byInterval.get(this.open.id);
    const names = sessions.map((s) => String(s.session_id));
    const before = this.offered.get(`${key}-${this.open.id}`) ?? [];
    if (recorded && (!this.comparesSha || names.every((n) => before.includes(n)))) return [200, this.withOwed(recorded)];
    if (recorded && this.batches.has(`${key}-${this.open.id}`)) return [409, { code: "marks_taken" }];
    this.offered.set(`${key}-${this.open.id}`, names);
    const skip = this.briefsR2.includes(this.open.brief) ? [] : ["discord"];
    const reach = this.open.reachFrom ? Date.parse(this.open.reachFrom) : null;
    const listed = sessions.filter((s) => !skip.includes(s.platform as string) && !(reach !== null && (s.newest_at as number) * 1000 < reach)).map((s) => s.session_id);
    const answer = { take: { interval_id: this.open.id, brief_version: this.open.brief, from_at: this.open.fromAt, reach_from: this.open.reachFrom, withdrawn_gaps: this.open.gaps, sessions: listed,
      ...(this.dmPlatforms ? { dm_platforms: [...this.dmPlatforms] } : {}) }, skip_platforms: skip };
    byInterval.set(this.open.id, answer);
    return [200, this.withOwed(answer)];
  }

  /** Owed sessions recorded for a batch (merged, never dropped); a new entry's next supplement past any at its marks. */
  private owe(key: string, from: number, to: number, grant: string, sessions: Set<string>): void {
    const cur = this.owed.get(key);
    if (cur) { for (const sid of sessions) cur.sessions.add(sid); return; }
    const used = [...this.batches.keys()].filter((k) => k === key || k.startsWith(`${key}-s`)).map((k) => (k.includes("-s") ? Number(k.split("-s")[1]) : 0));
    this.owed.set(key, { from, to, grant, sessions: new Set(sessions), next: 1 + Math.max(0, ...used), owedAt: ++this.tick, triedAt: null });
  }

  /**
   * A take answer as sent: dm_provable, and what is owed under its interval (never recorded): the entries a supplement can
   * pay now first (a session of it tied: cp archive-records.js owedFor), each part least recently tried first.
   */
  private withOwed(a: unknown): unknown {
    const ans = a as { take: Record<string, unknown> | null };
    if (!ans.take) return a;
    const grant = String(ans.take.interval_id);
    const tied = (o: { sessions: Set<string> }) => (this.dmProof ? [...o.sessions].some((sid) => this.dmProof!.tied.has(sid)) : false);
    const all = [...this.owed.values()].filter((o) => o.grant === grant)
      .sort((x, y) => Number(tied(y)) - Number(tied(x)) || (x.triedAt ?? -1) - (y.triedAt ?? -1) || x.owedAt - y.owedAt || x.from - y.from);
    const t = { ...ans, take: { ...ans.take, dm_provable: [...this.dmProvable] } };
    if (!all.length) return t;
    return { ...t, owed: all.slice(0, this.owedPerAnswer).map((o) => ({ from: o.from, to: o.to, sessions: [...o.sessions].sort(), supplement: o.next })), owed_count: all.length };
  }

  private rows(b: Record<string, unknown>): [number, unknown, string?] {
    if (this.moduleUnreadable) return [503, { code: "redaction_unavailable" }];
    const rsha = b.redaction_sha;
    if (this.requireProof && b.dm_proof !== 1) return [409, { code: "dm_proof_required" }];
    const chats = b.dm_chats ?? {};
    if (!chats || typeof chats !== "object" || Array.isArray(chats) || Object.keys(chats).length > 500
      || Object.entries(chats).some(([sid, c]) => !SESSION.test(sid) || typeof c !== "string" || !/^-?[A-Za-z0-9_.:@]{1,64}$/.test(c))) return [400, { code: "dm_chats_invalid" }];
    const msgs = b.dm_msgs ?? {};
    if (!msgs || typeof msgs !== "object" || Array.isArray(msgs) || Object.keys(msgs).length > 500
      || Object.entries(msgs).some(([id, r]) => !/^[1-9][0-9]{0,15}$/.test(id) || typeof r !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(r))) return [400, { code: "dm_msgs_invalid" }];
    const n = b.supplement === undefined ? 0 : b.supplement;
    if (!Number.isSafeInteger(n) || (n as number) < 0 || (b.supplement !== undefined && (n as number) < 1)) return [400, { code: "supplement_invalid" }];
    if (typeof rsha !== "string" || !/^[0-9a-f]{64}$/.test(rsha) || (this.redactionSha !== null && rsha !== this.redactionSha)) return [422, { code: "redaction_pin_mismatch" }];
    const from = b.from_mark as number;
    const to = b.to_mark as number;
    const grant = String(b.grant);
    const key = `${from}-${to}-${grant}${n ? `-s${n}` : ""}`;
    const sup = n ? { supplement: n } : {};
    const written = this.batches.get(key);
    if (written) return this.comparesSha && written.sentSha !== b.plain_sha ? [409, { code: "marks_taken" }] : [200, written.receipt];
    const owedKey = `${from}-${to}-${grant}`;
    const owedHere = n ? this.owed.get(owedKey) ?? null : null;
    if (owedHere) owedHere.triedAt = ++this.tick; // the turn, whatever comes of the try
    const byInterval = this.offers.get(`${from}-${to}`);
    const answer = byInterval?.get(grant) as { take: { interval_id: string; sessions: string[]; reach_from: string | null; withdrawn_gaps: { from: string; to: string }[] }; skip_platforms: string[] } | undefined;
    if (!answer || grant === "0") {
      if (!byInterval || byInterval.size === 0) return [409, { code: "no_offer" }];
      return [409, { code: [...byInterval.keys()].some((i) => i !== "0") ? "grant_mismatch" : "not_taken" }];
    }
    this.beforeRows?.();
    this.beforeRows = null;
    const plainBuf = gunzipSync(Buffer.from(String(b.gz), "base64"));
    const plain = plainBuf.toString("utf8");
    if (!this.open || this.open.id !== answer.take.interval_id) return [200, { acked_through: to, kept: 0, ...sup }, plain];
    if (sha(plainBuf) !== b.plain_sha) return [400, { code: "plain_sha_mismatch" }, plain];
    if (n && owedHere && owedHere.next !== n) return [409, { code: "supplement_not_next" }, plain];
    if (n && plainBuf.length === 0) return [200, { acked_through: to, kept: 0, ...sup }, plain];
    const lines = plain.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    if (lines.length === 0 || lines.length > 500 || plainBuf.length > 1024 * 1024) return [422, { code: "rows_too_many" }, plain];
    const reach = answer.take.reach_from ? Date.parse(answer.take.reach_from) : null;
    let last = from;
    for (const m of lines) {
      if (Object.keys(m).some((k) => !LINE_KEYS.has(k))) return [422, { code: "row_fields" }, plain];
      if (!((m.id as number) > last && (m.id as number) <= to)) return [422, { code: "row_id" }, plain];
      if (!answer.take.sessions.includes(m.session_id as string)) return [422, { code: "row_session_not_taken" }, plain];
      if (answer.skip_platforms.includes(m.platform as string)) return [422, { code: "row_platform" }, plain];
      if (m.role !== "user" && m.role !== "assistant") return [422, { code: "row_role" }, plain];
      if (m.role === "assistant" && (m.platform !== "discord" || m.chat_type === "dm") && !(this.dmPlatforms ?? []).includes(m.platform as string)) {
        return [422, { code: "row_platform_not_in_brief" }, plain];
      }
      if (typeof m.content !== "string") return [422, { code: "row_fields" }, plain];
      if (m.lineage_root !== undefined && (typeof m.lineage_root !== "string" || !SESSION.test(m.lineage_root))) return [422, { code: "row_lineage" }, plain];
      if (m.lineage_cut !== undefined && (m.lineage_cut !== true || m.lineage_root === undefined)) return [422, { code: "row_lineage" }, plain];
      if (reach !== null && (m.timestamp as number) * 1000 < reach) return [422, { code: "row_before_reach" }, plain];
      const ts = (m.timestamp as number) * 1000;
      if ((answer.take.withdrawn_gaps ?? []).some((g) => ts >= Date.parse(g.from) && ts < Date.parse(g.to))) return [422, { code: "row_in_withdrawn_gap" }, plain];
      last = m.id as number;
    }
    let kept = lines;
    let keptSha = String(b.plain_sha);
    let dm: Record<string, unknown> = {};
    const pays = new Set<string>();
    const ties: [string, string][] = [];
    const binds: [string, string][] = [];
    const owes = new Set<string>();
    if (this.dmProof || n) {
      const proof = this.proofOn();
      const text = plain.split("\n").filter(Boolean);
      const left: Record<string, number> = {};
      const out = (code: string) => { left[code] = (left[code] ?? 0) + 1; };
      const chatOf = (m: Record<string, unknown>) => (chats as Record<string, string>)[m.session_id as string];
      const keep = new Set<number>();
      const tiedNow = new Map<string, string>();
      const pending: number[] = [];
      lines.forEach((m, i) => {
        if (n && !(owedHere?.sessions.has(m.session_id as string))) return out("supplement_not_owed");
        if (!proof.provable.includes(m.platform as string)) return out("dm_platform_unprovable");
        if (m.chat_type !== "dm") return out("dm_unproven_label");
        if (chatOf(m) === undefined) return out("dm_no_chat_id");
        pending.push(i);
      });
      for (const i of pending) {
        const m = lines[i]!;
        if (m.role !== "user") continue;
        const sid = m.session_id as string;
        const conv = `${m.platform}\n${chatOf(m)}`;
        const relayId = (msgs as Record<string, string>)[String(m.id)];
        if (relayId === undefined) { out("dm_no_relay_id"); continue; }
        const d = `${conv}\n${relayId}`;
        const bind = `${sid}\n${m.id}`;
        const bound = proof.bound.get(d);
        const rec = proof.delivered.get(d);
        if (!rec || (bound !== undefined && bound !== bind) || (proof.tied.has(sid) && proof.tied.get(sid) !== conv)) { out("dm_untied"); continue; }
        if (rec.content !== normalizeDmText(String(m.content))) { out("dm_content_mismatch"); continue; }
        // no time window on the tie; the consent limits on the relay's own delivery time
        if (reach !== null && !(rec.at >= reach)) { out("dm_delivered_before_reach"); continue; }
        if ((answer.take.withdrawn_gaps ?? []).some((g) => rec.at >= Date.parse(g.from) && rec.at < Date.parse(g.to))) { out("dm_delivered_in_gap"); continue; }
        keep.add(i);
        tiedNow.set(sid, conv);
        if (bound === undefined) binds.push([d, bind]);
      }
      for (const i of pending) {
        const m = lines[i]!;
        if (m.role === "user") continue;
        const sid = m.session_id as string;
        const conv = `${m.platform}\n${chatOf(m)}`;
        if (proof.tied.has(sid) && proof.tied.get(sid) !== conv) out("dm_untied");
        else if (proof.tied.get(sid) === conv || tiedNow.get(sid) === conv) keep.add(i);
        else { out("dm_unproven"); owes.add(sid); }
      }
      for (const [sid, conv] of tiedNow) ties.push([sid, conv]);
      const idx = [...keep].sort((x, y) => x - y);
      for (const i of idx) pays.add(lines[i]!.session_id as string);
      if (idx.length !== lines.length) {
        dm = { left_out: left };
        if (!idx.length) {
          if (!n && owes.size) this.owe(owedKey, from, to, grant, owes);
          return [200, { acked_through: to, kept: 0, ...dm, ...sup }, plain];
        }
        kept = idx.map((i) => lines[i]!);
        keptSha = sha(idx.map((i) => `${text[i]}\n`).join(""));
      }
    }
    // the confirm: the tie made durable, what is owed moved
    if (this.dmProof) {
      for (const [sid, conv] of ties) if (!this.dmProof.tied.has(sid)) this.dmProof.tied.set(sid, conv);
      for (const [d, bind] of binds) if (!this.dmProof.bound.has(d)) this.dmProof.bound.set(d, bind);
    }
    if (!n && owes.size) this.owe(owedKey, from, to, grant, owes);
    if (n && owedHere) {
      for (const sid of pays) owedHere.sessions.delete(sid);
      owedHere.next = Math.max(owedHere.next, n + 1);
      if (!owedHere.sessions.size) this.owed.delete(owedKey);
    }
    const object = `c/popup/${this.tenant}/delta.${from}-${to}.i${grant}${n ? `.s${n}` : ""}.${keptSha}.jsonl.gz.age`; // the cp's name: one object per grant (cp 1686a27d), a supplement's .s<n>
    this.objects.push({ from, to, interval: answer.take.interval_id, redaction: String(b.redaction), redactionSha: rsha, lines: kept, supplement: n as number });
    const receipt = { acked_through: to, kept: kept.length, plain_sha: keptSha, object, ...sup };
    this.batches.set(key, { plainSha: keptSha, sentSha: String(b.plain_sha), receipt });
    return [200, { ...receipt, ...dm }, plain];
  }
}

function safeJson(bytes: Buffer): Record<string, unknown> {
  try {
    return JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}
