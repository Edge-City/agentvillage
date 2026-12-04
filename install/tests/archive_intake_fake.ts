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
const LINE_KEYS = new Set(["id", "session_id", "role", "content", "timestamp", "platform", "chat_type", "session_started_at", "lineage_root", "lineage_cut"]);
const SESSION = /^[A-Za-z0-9_.:@-]{1,128}$/;

export interface Interval { id: string; brief: string; fromAt: string; reachFrom: string | null; gaps: { from: string; to: string }[] }
export interface StoredObject { from: number; to: number; interval: string; redaction: string; redactionSha: string; lines: Record<string, unknown>[] }

export class FakeIntake {
  tenant: string;
  secret: string;
  clock: () => number;
  open: Interval | null = null;
  briefsR2 = ["r2-brief"];
  settleS = 600;
  /** Answers by marks, then by the interval they were given under ("0": a wait). */
  offers = new Map<string, Map<string, unknown>>();
  batches = new Map<string, { plainSha: string; receipt: Record<string, unknown> }>();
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
   * The platforms the open brief names for the agent's DM rows (lead ANSWER L74485; the cp's AGENT_DM_PLATFORMS_BY_BRIEF),
   * carried in the take as `dm_platforms` and checked at rows, as the cp does. Every DM platform the box knows by
   * default, so tests about something else are unchanged; null: the take carries no list (an older cp).
   */
  dmPlatforms: string[] | null = ["discord", "telegram", "whatsapp", "whatsapp_cloud", "slack", "signal", "mattermost", "matrix", "sms", "dingtalk", "feishu",
    "wecom", "weixin", "bluebubbles", "qqbot", "yuanbao"];
  /**
   * The DM proof (lead RULED L74580; cp archive-intake.js proveDm), as the cp does it: a line typed `dm`, or off Discord,
   * is kept only when its platform is in `provable` and `recorded` holds "<platform>\n<the session's chat id from the
   * body's dm_chats>" (the relay's channel_conversations); others are refused per row, counted in the fresh receipt
   * (left_out, unproven_sessions) and not stored; a stored receipt carries no such keys. null: no proof (a cp without it).
   */
  dmProof: { provable: string[]; recorded: Set<string> } | null = null;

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

  /** The relay records a direct conversation (relay-outbound.js note), for the DM proof. */
  recordDm(platform: string, chat: string): void {
    this.dmProof ??= { provable: ["discord"], recorded: new Set() };
    this.dmProof.recorded.add(`${platform}\n${chat}`);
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
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from || !Array.isArray(sessions)) return [400, { code: "marks_invalid" }];
    for (const s of sessions) {
      if (Object.keys(s).some((k) => !["session_id", "platform", "started_at", "first_id", "last_id", "count", "oldest_at", "newest_at", "chat_type"].includes(k))) return [400, { code: "sessions_invalid" }];
      if ((s.first_id as number) <= from || (s.last_id as number) > to || (s.count as number) < 1) return [400, { code: "sessions_invalid" }];
    }
    const key = `${from}-${to}`;
    const byInterval = this.offers.get(key) ?? new Map<string, unknown>();
    this.offers.set(key, byInterval);
    if (this.legacyReplay) {
      const anyTake = [...byInterval.entries()].find(([i]) => i !== "0");
      if (anyTake) return [200, anyTake[1]];
    }
    if (!this.open) {
      const wait = { take: null, wait: { settle_s: this.settleS } };
      byInterval.set("0", wait);
      return [200, wait];
    }
    const recorded = byInterval.get(this.open.id);
    if (recorded) return [200, recorded];
    const skip = this.briefsR2.includes(this.open.brief) ? [] : ["discord"];
    const reach = this.open.reachFrom ? Date.parse(this.open.reachFrom) : null;
    const listed = sessions.filter((s) => !skip.includes(s.platform as string) && !(reach !== null && (s.newest_at as number) * 1000 < reach)).map((s) => s.session_id);
    const answer = { take: { interval_id: this.open.id, brief_version: this.open.brief, from_at: this.open.fromAt, reach_from: this.open.reachFrom, withdrawn_gaps: this.open.gaps, sessions: listed,
      ...(this.dmPlatforms ? { dm_platforms: [...this.dmPlatforms] } : {}) }, skip_platforms: skip };
    byInterval.set(this.open.id, answer);
    return [200, answer];
  }

  private rows(b: Record<string, unknown>): [number, unknown, string?] {
    if (this.moduleUnreadable) return [503, { code: "redaction_unavailable" }];
    const rsha = b.redaction_sha;
    if (typeof rsha !== "string" || !/^[0-9a-f]{64}$/.test(rsha) || (this.redactionSha !== null && rsha !== this.redactionSha)) return [422, { code: "redaction_pin_mismatch" }];
    const from = b.from_mark as number;
    const to = b.to_mark as number;
    const grant = String(b.grant);
    const key = `${from}-${to}-${grant}`;
    const written = this.batches.get(key);
    if (written) return [200, written.receipt];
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
    if (!this.open || this.open.id !== answer.take.interval_id) return [200, { acked_through: to, kept: 0 }, plain];
    if (sha(plainBuf) !== b.plain_sha) return [400, { code: "plain_sha_mismatch" }, plain];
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
    if (this.dmProof) {
      const chats = b.dm_chats ?? {};
      if (!chats || typeof chats !== "object" || Array.isArray(chats)
        || Object.entries(chats).some(([sid, c]) => !SESSION.test(sid) || typeof c !== "string" || !/^-?[A-Za-z0-9_.:@]{1,64}$/.test(c))) return [400, { code: "dm_chats_invalid" }, plain];
      const text = plain.split("\n").filter(Boolean);
      const left: Record<string, number> = {};
      const unproven = new Set<string>();
      const keep: number[] = [];
      lines.forEach((m, i) => {
        if (!(m.chat_type === "dm" || m.platform !== "discord")) return void keep.push(i);
        if (!this.dmProof!.provable.includes(m.platform as string)) return void (left.dm_platform_unprovable = (left.dm_platform_unprovable ?? 0) + 1);
        const chat = (chats as Record<string, string>)[m.session_id as string];
        if (chat !== undefined && this.dmProof!.recorded.has(`${m.platform}\n${chat}`)) return void keep.push(i);
        left.dm_unproven = (left.dm_unproven ?? 0) + 1;
        unproven.add(m.session_id as string);
      });
      if (keep.length !== lines.length) {
        dm = { left_out: left, unproven_sessions: [...unproven].sort() };
        if (!keep.length) return [200, { acked_through: to, kept: 0, ...dm }, plain];
        kept = keep.map((i) => lines[i]!);
        keptSha = sha(keep.map((i) => `${text[i]}\n`).join(""));
      }
    }
    const object = `c/popup/${this.tenant}/delta.${from}-${to}.i${grant}.${keptSha}.jsonl.gz.age`; // the cp's name: one object per grant (cp 1686a27d)
    this.objects.push({ from, to, interval: answer.take.interval_id, redaction: String(b.redaction), redactionSha: rsha, lines: kept });
    const receipt = { acked_through: to, kept: kept.length, plain_sha: keptSha, object };
    this.batches.set(key, { plainSha: keptSha, receipt });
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
