/**
 * Slice 7 items 7.5 and 7.5b, the box's archive pusher (install/archive_push.ts), against a session store with
 * Hermes's own tables and a fake intake that speaks the control plane's wire (archive_intake_fake.ts). Discord spec
 * v2.2 D15 and 3.5c, with the errata after v2.2: A11 first, then T-A1, T-A4, T-A9,
 * T-A13, T-A18, T-A20, T-A21, the rewind once, the reach, the stale recorded answer, the signature, the limits.
 * Every text here is synthetic.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AUTHOR_ROUTED_PLATFORMS, DM_PLATFORMS, LEASE_S, MARK_REL, MAX_PLAIN, RETRY_MS, STATUS_REL, TURN_QUIET_MS, WATCH_POLL_MS,
  LOCK_REL, connectorBase, formBatch, pushRun, readMark, relayFor, relayFromEnv, runArchiveCommand, sign, signedPost, signedString, tryFileLock, trigger, watch,
  takenLines, parseAnswer, processIdentity, type LeaseAnswer, type Post, type PushContext,
  DM_PROOF_VERSION, OWED_PER_RUN, OWED_IDLE_MIN_MS, OWED_IDLE_MAX_MS, dmProvable, type RunResult,
  HERMES_RETENTION_DAYS_DEFAULT, historyRetentionDays, hermesManagedConfig, MANAGED_SCOPE_UNKNOWN, RETENTION_UNREADABLE, type BoxRetention,
} from "../archive_push";
import { loadRedaction, moduleSha, REDACTION_PIN, redactionDir, type Redaction } from "../archive_redaction";
import { LINEAGE_MAX_DEPTH, lineageRoot, StoreReadError, storePath, withStore } from "../archive_store";
import { hermesJobCommand, jobsBusy } from "../sleep";
import { FakeIntake } from "./archive_intake_fake";
import { FakeStore } from "./archive_fixtures";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scratch = (): string => {
  const root = mkdtempSync(join(tmpdir(), "av-test-archive-push-"));
  roots.push(root);
  return root;
};

/**
 * The redaction module is the private data repo's and is never in this public repo: a box gets
 * it from the control plane at install (archive_redaction_install.ts). A run with a copy of the pinned files points
 * AV_ARCHIVE_REDACT_TEST_DIR at them (the lane uses the cp's own copy); then T-A20 tests the real rules. Otherwise
 * the push tests run with this synthetic stand-in: it keeps every message as it is, under a rule name of its own, so
 * the wire, the mark and A11 are exercised.
 */
const REAL_DIR = process.env.AV_ARCHIVE_REDACT_TEST_DIR ?? "";
const VENDORED = REAL_DIR !== "" && existsSync(join(REAL_DIR, "redact.ts"));
const SYNTHETIC_REDACTION: Redaction = {
  rule: "archive_redaction_test",
  sha: moduleSha("archive_redaction_test", [{ file: "synthetic.ts", bytes: Buffer.from("synthetic stand-in", "utf8") }]),
  transcript: (messages) => messages.map((m) => ({ kept: { ...m }, rule: null, split: false, withheld: false, urls_stripped: 0 })),
};
let redaction: Redaction | null = null;
beforeEach(async () => {
  const r = VENDORED ? await loadRedaction(REAL_DIR) : { error: "redaction_missing" as const };
  if (VENDORED && "error" in r) throw new Error(`AV_ARCHIVE_REDACT_TEST_DIR is not the pinned module: ${r.error}`);
  redaction = "error" in r ? SYNTHETIC_REDACTION : r;
});

const NOW = Date.parse("2026-12-03T20:00:00Z");
const sec = (ms: number) => ms / 1000;

/** A box: a live store, a fake intake, and a push context reading the store in process. */
function box(opts: { now?: number } = {}) {
  const home = scratch();
  const clock = { now: opts.now ?? NOW };
  const store = new FakeStore(home);
  const tenant = randomUUID();
  const secret = randomBytes(32).toString("hex");
  const intake = new FakeIntake(tenant, secret, () => clock.now);
  intake.redactionSha = redaction?.sha ?? null; // the cp's served module: the box's must match it
  const relay = { base: "https://connector.test", id: tenant, secret };
  const ctx = (over: Partial<PushContext> = {}): PushContext => ({
    home, post: signedPost(relay, intake.fetch, () => clock.now), redaction, clock: () => clock.now,
    read: (h, mark, limit) => withStore(h, (s) => s.rowsAfter(mark, limit)), log: () => {}, ...over,
  });
  /** Every text the box sent: each rows request's plain text and each request's JSON. */
  const sent = () => intake.requests.map((r) => `${JSON.stringify(r.body)}\n${r.plain ?? ""}`).join("\n");
  return { home, clock, store, intake, relay, ctx, sent, mark: () => readMark(home).mark };
}

const words = (tag: string) => `synthetic ${tag} ${randomBytes(4).toString("hex")}`;

test("A11 (the first test): a user row the box cannot show is its resident's own never leaves it, and is counted", async () => {
  const b = box();
  const t = sec(NOW) - 60;
  b.store
    .session({ id: "discord-dm", source: "discord", chat_type: "dm" })
    .session({ id: "discord-guild", source: "discord", chat_type: "group" })
    .session({ id: "telegram-dm", source: "telegram", chat_type: "dm" })
    .session({ id: "telegram-group", source: "telegram", chat_type: "group" })
    .session({ id: "cron-brief", source: "cron", chat_type: null });
  const keep: string[] = [];
  const out: string[] = [];
  const add = (session: string, role: string, extra: Record<string, unknown> = {}, sendIt: boolean) => {
    const text = words(`${session}-${role}`);
    b.store.add({ session_id: session, role, content: text, timestamp: t, ...extra });
    (sendIt ? keep : out).push(text);
  };
  add("discord-dm", "user", {}, true);
  add("discord-dm", "assistant", {}, true);
  add("discord-guild", "user", {}, true); // the connector routes Discord by author: only the resident's reach the box
  add("discord-guild", "user", { display_kind: "steer" }, true); // the resident's own message, sent mid-run
  add("discord-guild", "user", { display_kind: "internal_notification" }, false); // Hermes injected it
  add("discord-guild", "user", { observed: true }, false); // seen in a group, not addressed: someone else's
  add("telegram-dm", "user", {}, false); // the DM's counterpart is whoever the allow-list admits
  add("telegram-dm", "assistant", {}, true);
  add("telegram-group", "user", {}, false); // a group: other people's words, [sender] prefixes, channel context
  add("telegram-group", "user", { observed: true }, false);
  add("cron-brief", "user", {}, false); // a script-built prompt, which can quote other residents' data
  b.intake.grant("1");
  const r = await pushRun(b.ctx());
  expect(r.code).toBe("done");
  expect(b.mark()).toBe(11);
  const sentText = b.sent();
  for (const text of out) expect(sentText.includes(text)).toBe(false);
  expect(b.intake.lines().map((l) => l.content).sort()).toEqual([...keep].sort());
  const status = JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8"));
  expect(status.left_out.user_unknown_author).toBe(out.length);
  expect([...AUTHOR_ROUTED_PLATFORMS]).toEqual(["discord"]);
});

test("S4: the agent's rows go only from the resident's own conversations with it: a DM, or a Discord mention exchange; group, channel, thread, cron and api sessions' assistant rows never leave, and are counted (mutant: assistant rows on every session)", async () => {
  const b = box();
  const t = sec(NOW) - 60;
  b.store
    .session({ id: "discord-dm", source: "discord", chat_type: "dm" })
    .session({ id: "discord-guild", source: "discord", chat_type: "group" }) // a mention exchange through the connector
    .session({ id: "telegram-dm", source: "telegram", chat_type: "dm" })
    .session({ id: "telegram-group", source: "telegram", chat_type: "group" })
    .session({ id: "slack-channel", source: "slack", chat_type: "channel" })
    .session({ id: "telegram-thread", source: "telegram", chat_type: "thread" })
    .session({ id: "cron-brief", source: "cron", chat_type: null })
    .session({ id: "cron-dm", source: "cron", chat_type: "dm" })
    .session({ id: "api", source: "api_server", chat_type: null })
    .session({ id: "cli", source: "cli", chat_type: "dm" })
    .session({ id: "email-dm", source: "email", chat_type: "dm" })
    .session({ id: "unknown-dm", source: "newchat", chat_type: "dm" })
    .session({ id: "telegram-untyped", source: "telegram", chat_type: null });
  const keep: string[] = [];
  const out: string[] = [];
  for (const [session, sendIt] of [
    ["discord-dm", true], ["discord-guild", true], ["telegram-dm", true],
    ["telegram-group", false], ["slack-channel", false], ["telegram-thread", false], ["cron-brief", false], ["cron-dm", false],
    ["api", false], ["cli", false], ["email-dm", false], ["unknown-dm", false], ["telegram-untyped", false],
  ] as const) {
    const text = words(`${session}-assistant`);
    b.store.add({ session_id: session, role: "assistant", content: text, timestamp: t });
    (sendIt ? keep : out).push(text);
  }
  b.intake.grant("1");
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.mark()).toBe(13);
  const sentText = b.sent();
  for (const text of out) expect(sentText.includes(text)).toBe(false);
  expect(b.intake.lines().map((l) => l.content).sort()).toEqual([...keep].sort());
  // Not even listed in an offer: the offer names only sessions with a row that could be sent.
  const offered = b.intake.requests.filter((q) => q.path.endsWith("offer")).flatMap((q) => (q.body.sessions as { session_id: string }[]).map((x) => x.session_id));
  expect([...new Set(offered)].sort()).toEqual(["discord-dm", "discord-guild", "telegram-dm"]);
  const status = JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8"));
  expect(status.left_out.assistant_not_own_conversation).toBe(out.length);
});

test("the agent's DM rows go only on platforms the resident's brief names (the take's dm_platforms); others stay out, counted platform_not_in_brief; a take without the list names none (fail closed); a malformed list is no answer; the intake refuses them too (mutant: dm_platforms ignored)", async () => {
  const fill = (b: ReturnType<typeof box>) => {
    const t = sec(NOW) - 60;
    b.store.session({ id: "discord-dm", source: "discord", chat_type: "dm" }).session({ id: "discord-guild", source: "discord", chat_type: "group" })
      .session({ id: "telegram-dm", source: "telegram", chat_type: "dm" }).session({ id: "whatsapp-dm", source: "whatsapp", chat_type: "dm" });
    for (const s of ["discord-dm", "discord-guild", "telegram-dm", "whatsapp-dm"]) b.store.add({ session_id: s, role: "assistant", content: words(`${s}-a`), timestamp: t });
    b.intake.grant("1");
  };
  // India's av2 briefs name Telegram: its DM goes, Discord's guild exchange goes (not a DM), the Discord and WhatsApp DMs do not
  const india = box();
  fill(india);
  india.intake.dmPlatforms = ["telegram"];
  expect((await pushRun(india.ctx())).code).toBe("done");
  expect(india.intake.lines().map((l) => l.session_id).sort()).toEqual(["discord-guild", "telegram-dm"]);
  expect(JSON.parse(readFileSync(join(india.home, STATUS_REL), "utf8")).left_out.platform_not_in_brief).toBe(2);
  // the Mox brief names Discord and Telegram
  const mox = box();
  fill(mox);
  mox.intake.dmPlatforms = ["discord", "telegram"];
  expect((await pushRun(mox.ctx())).code).toBe("done");
  expect(mox.intake.lines().map((l) => l.session_id).sort()).toEqual(["discord-dm", "discord-guild", "telegram-dm"]);
  // an older cp's take without the list: none of the agent's DM rows go
  const old = box();
  fill(old);
  old.intake.dmPlatforms = null;
  expect((await pushRun(old.ctx())).code).toBe("done");
  expect(old.intake.lines().map((l) => l.session_id)).toEqual(["discord-guild"]);
  expect(JSON.parse(readFileSync(join(old.home, STATUS_REL), "utf8")).left_out.platform_not_in_brief).toBe(3);
  // a malformed list is no answer
  for (const dm of ["telegram", [7], ["Tele gram"], null]) {
    const a = parseAnswer({ take: { interval_id: "1", sessions: [], reach_from: null, withdrawn_gaps: [], dm_platforms: dm }, skip_platforms: [] });
    expect([dm, a === null ? null : a.take && (a.take as { dm_platforms: string[] }).dm_platforms]).toEqual([dm, dm === null ? [] : null]);
  }
});

test("LINE is closed to the archive (absent from the approved consent): line is in neither list a row goes on, so no row of a LINE chat leaves the box, the resident's or the agent's, even under a take that names line as a DM platform; each is counted; the other rows go as before (mutants: line in DM_PLATFORMS; line in AUTHOR_ROUTED_PLATFORMS)", async () => {
  expect(DM_PLATFORMS.has("line")).toBe(false);
  expect(AUTHOR_ROUTED_PLATFORMS.has("line")).toBe(false);
  const fill = (b: ReturnType<typeof box>) => {
    const t = sec(NOW) - 60;
    b.store.session({ id: "line-dm", source: "line", chat_type: "dm" }).session({ id: "discord-dm", source: "discord", chat_type: "dm" });
    for (const s of ["line-dm", "discord-dm"]) {
      b.store.add({ session_id: s, role: "user", content: words(`${s}-u`), timestamp: t });
      b.store.add({ session_id: s, role: "assistant", content: words(`${s}-a`), timestamp: t + 1 });
    }
    b.intake.grant("1");
  };
  for (const dm of [["discord", "telegram"], ["discord", "telegram", "line"]]) {
    const b = box();
    fill(b);
    b.intake.dmPlatforms = dm;
    expect((await pushRun(b.ctx())).code).toBe("done");
    const sent = b.intake.lines();
    expect([dm, sent.map((l) => `${l.session_id}/${l.role}`).sort()]).toEqual([dm, ["discord-dm/assistant", "discord-dm/user"]]);
    expect(JSON.stringify(sent)).not.toContain("line-dm");
    const leftOut = JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8")).left_out;
    expect([dm, leftOut.user_unknown_author, leftOut.assistant_not_own_conversation]).toEqual([dm, 1, 1]);
  }
});

test("S3: a store the pusher refuses (store_not_wal: Hermes keeps DELETE mode on a WAL-reset SQLite) sends nothing, not even the start's empty offer, so the cp sees the box silent; the refusal is counted by code in the status and logged; a busy store is not counted and the start's offer still goes (mutant: the empty offer sent first)", async () => {
  const b = box();
  b.intake.grant("1");
  const lines: string[] = [];
  const refused = await pushRun(b.ctx({ read: () => { throw new StoreReadError("store_not_wal"); }, log: (l) => lines.push(l) }), { emptyOffer: true });
  expect(refused).toMatchObject({ code: "store_not_wal", retryable: false });
  expect(b.intake.requests).toEqual([]);
  expect(lines).toContain("archive-push: run code=store_not_wal batches=0");
  await pushRun(b.ctx({ read: () => { throw new StoreReadError("store_not_wal"); } }), { emptyOffer: true });
  let status = JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8"));
  expect([status.store_refused, status.last_error]).toEqual([{ store_not_wal: 2 }, "store_not_wal"]);
  const busy = await pushRun(b.ctx({ read: () => { throw new StoreReadError("store_busy"); } }), { emptyOffer: true });
  expect(busy).toMatchObject({ code: "store_busy", retryable: true });
  expect(b.intake.requests.map((q) => q.path)).toEqual(["/relay/archive/offer"]);
  status = JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8"));
  expect(status.store_refused).toEqual({ store_not_wal: 2 });
  // (a real store left in DELETE mode is refused store_not_wal: archive_store_wal.test.ts, "a store not in WAL mode")
});

test("S4: a lock left by a stopped holder whose pid is alive again is taken over: the file records the holder's identity (boot id and start time), and a live pid of another identity, or this process's own pid in a lock it does not hold, is stale; a live holder of the same identity, an older pusher's lock naming a live pid, and this process's own held lock stay busy (mutant: the identity not compared)", () => {
  const path = join(scratch(), "archive.lock");
  const ident = (pid: number): string | null => (pid === 1 ? "boot-b:5" : `boot-b:${pid}`);
  writeFileSync(path, "1 deadbeefdeadbeef boot-a:100\n"); // pid 1 now is another process (another boot)
  const a = tryFileLock(path, ident);
  expect(a).not.toBeNull();
  expect(readFileSync(path, "utf8")).toMatch(new RegExp(`^${process.pid} [0-9a-f]{16} boot-b:${process.pid}\\n$`));
  a!.release();
  writeFileSync(path, "1 deadbeefdeadbeef boot-b:5\n"); // the same process: a live holder
  expect(tryFileLock(path, ident)).toBeNull();
  writeFileSync(path, `${process.pid} deadbeefdeadbeef -\n`); // this pid, a lock this process does not hold
  const mine = tryFileLock(path, ident);
  expect(mine).not.toBeNull();
  expect(tryFileLock(path, ident)).toBeNull(); // held here: busy
  mine!.release();
  writeFileSync(path, "1 deadbeefdeadbeef\n"); // an older pusher's lock, no identity, a live pid: busy, as before
  expect(tryFileLock(path, () => null)).toBeNull();
  writeFileSync(path, "99999999 deadbeefdeadbeef boot-a:1\n"); // a dead pid: taken
  const dead = tryFileLock(path, ident);
  expect(dead).not.toBeNull();
  dead!.release();
  // the real identity: on Linux the boot id and the start time, the same on each read; elsewhere none
  const id = processIdentity(process.pid);
  if (process.platform === "linux") {
    expect(id).toMatch(/^[0-9a-f-]{36}:[0-9]+$/);
    expect(processIdentity(process.pid)).toBe(id);
  } else expect(id).toBeNull();
});

test("T-A1: no consent, nothing leaves: offers carry no text, no rows request, and the mark moves past old rows", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const texts = [words("a"), words("b"), words("c")];
  for (const text of texts) b.store.add({ session_id: "s-1", role: "user", content: text, timestamp: sec(NOW) - 3600 });
  const r = await pushRun(b.ctx(), { emptyOffer: true });
  expect(r.code).toBe("done");
  expect(b.intake.requests.map((q) => q.path)).toEqual(["/relay/archive/offer", "/relay/archive/offer"]);
  expect(b.intake.requests[0]!.body).toEqual({ from_mark: 0, to_mark: 0, sessions: [], dm_proof: DM_PROOF_VERSION, retention_days: 90 }); // the empty offer at a start
  for (const text of texts) expect(b.sent().includes(text)).toBe(false);
  expect(b.mark()).toBe(3);
});

test("T-A18: a wait discards only rows older than settle_s; the mark stops in front of the first young row, then a grant takes it", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const old = words("old");
  const young = words("young");
  b.store.add({ session_id: "s-1", role: "user", content: old, timestamp: sec(NOW) - 20 * 60 });
  b.store.add({ session_id: "s-1", role: "user", content: young, timestamp: sec(NOW) - 2 * 60 });
  b.store.add({ session_id: "s-1", role: "assistant", content: words("old-after"), timestamp: sec(NOW) - 30 * 60 });
  const r = await pushRun(b.ctx());
  expect([r.code, b.mark()]).toEqual(["held_young", 1]);
  expect(r.holdUntilMs).toBe(Math.ceil((sec(NOW) - 120 + 600) * 1000) + 1000);
  expect(b.sent().includes(old) || b.sent().includes(young)).toBe(false);
  // All young: the mark does not move at all on a wait.
  const c = box();
  c.store.session({ id: "s-1", source: "discord" });
  c.store.add({ session_id: "s-1", role: "user", content: words("y1"), timestamp: sec(NOW) - 10 });
  expect((await pushRun(c.ctx())).code).toBe("held_young");
  expect(c.mark()).toBe(0);
  expect(existsSync(join(c.home, MARK_REL))).toBe(false);
  // The grant reaches the cp before the next offer: the young rows are taken and sent.
  b.intake.grant("7");
  b.clock.now += 60_000;
  const r2 = await pushRun(b.ctx());
  expect(r2.code).toBe("done");
  expect(b.intake.lines().map((l) => l.content)).toContain(young);
  expect(b.mark()).toBe(3);
});

test("T-A4: the connection drops mid-rows: no ack, the mark unchanged; the next push sends the same rows and one object is written", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const text = words("cut");
  b.store.add({ session_id: "s-1", role: "user", content: text, timestamp: sec(NOW) - 5 });
  b.intake.grant("3");
  b.intake.drop = { path: "/relay/archive/rows", afterWrite: false };
  const r = await pushRun(b.ctx());
  expect([r.code, r.retryable, b.mark(), b.intake.objects.length]).toEqual(["network", true, 0, 0]);
  const again = await pushRun(b.ctx());
  expect([again.code, b.mark(), b.intake.objects.length]).toEqual(["done", 1, 1]);
  expect(b.intake.objects[0]!.lines.map((l) => l.content)).toEqual([text]);
  // Written, and the answer lost on the wire: the retry gets the stored receipt, still one object.
  const c = box();
  c.store.session({ id: "s-1", source: "discord" });
  c.store.add({ session_id: "s-1", role: "user", content: words("lost"), timestamp: sec(NOW) - 5 });
  c.intake.grant("3");
  c.intake.drop = { path: "/relay/archive/rows", afterWrite: true };
  expect((await pushRun(c.ctx())).code).toBe("network");
  expect([c.mark(), c.intake.objects.length]).toEqual([0, 1]);
  expect((await pushRun(c.ctx())).code).toBe("done");
  expect([c.mark(), c.intake.objects.length]).toEqual([1, 1]);
});

test("409, 4xx and 5xx leave the mark; 5xx and 409 are retryable, a 4xx is not", async () => {
  for (const [status, code, retryable] of [[503, "store_unavailable", true], [409, "in_hand", true], [422, "row_id", false], [401, "unauthorized", false]] as const) {
    const b = box();
    b.store.session({ id: "s-1", source: "discord" });
    b.store.add({ session_id: "s-1", role: "user", content: words("x"), timestamp: sec(NOW) - 5 });
    b.intake.grant("3");
    b.intake.failNext = { path: "/relay/archive/rows", status, code };
    const r = await pushRun(b.ctx());
    expect([r.code, r.retryable, b.mark()]).toEqual([`http_${status}_${code}`, retryable, 0]);
  }
});

test("T-A13: the mark is a row id: equal timestamps across two sessions and a late row with an old timestamp are each offered once, none skipped", async () => {
  const b = box();
  b.store.session({ id: "s-a", source: "discord" }).session({ id: "s-b", source: "discord", chat_type: "group" });
  const t = sec(NOW) - 30;
  for (let i = 0; i < 6; i += 1) b.store.add({ session_id: i % 2 ? "s-a" : "s-b", role: "user", content: `same-time ${i}`, timestamp: t });
  b.intake.grant("4");
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.mark()).toBe(6);
  b.store.add({ session_id: "s-a", role: "assistant", content: "late, older timestamp", timestamp: t - 3000 });
  b.store.add({ session_id: "s-b", role: "user", content: "same-time 6", timestamp: t });
  expect((await pushRun(b.ctx())).code).toBe("done");
  const ids = b.intake.lines().map((l) => l.id);
  expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  const offers = b.intake.requests.filter((q) => q.path.endsWith("offer")).map((q) => [q.body.from_mark, q.body.to_mark]);
  expect(offers).toEqual([[0, 6], [6, 8]]);
});

test("the rewind: at a take naming an interval not seen, the mark goes back to the store's start once, and only once", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  for (let i = 0; i < 3; i += 1) b.store.add({ session_id: "s-1", role: "user", content: `before ${i}`, timestamp: sec(NOW) - 3600 });
  // No consent: the old rows are discarded (T-A1).
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.mark()).toBe(3);
  // A grant (Q10, retroactive): the first take names interval 9: rewind once and send the earlier rows.
  b.intake.grant("9");
  b.store.add({ session_id: "s-1", role: "user", content: "after", timestamp: sec(NOW) - 5 });
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.intake.lines().map((l) => l.content)).toEqual(["before 0", "before 1", "before 2", "after"]);
  expect(readMark(b.home)).toEqual({ mark: 4, intervals: ["9"] });
  // More rows under the same interval: no second rewind.
  b.store.add({ session_id: "s-1", role: "user", content: "later", timestamp: sec(NOW) - 1 });
  expect((await pushRun(b.ctx(), { emptyOffer: true })).code).toBe("done");
  expect(b.intake.lines().map((l) => l.content)).toEqual(["before 0", "before 1", "before 2", "after", "later"]);
  const status = JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8"));
  expect(status.rewinds).toBe(1);
  expect(b.intake.requests.filter((q) => q.path.endsWith("offer") && q.body.from_mark === 0).length).toBe(2); // [0,3] answered wait; [3,4] named interval 9, so the rewind; then [0,4] taken
});

test("reach_from null (the paired cp, A137): no lower bound: after G1, a withdrawal and G2, a row said before the withdrawal is sent by the one rewind", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const early = words("before-withdrawal");
  b.store.add({ session_id: "s-1", role: "user", content: early, timestamp: sec(NOW) - 7200 });
  b.intake.grant("12");
  expect((await pushRun(b.ctx())).code).toBe("done");
  b.intake.withdraw();
  b.store.add({ session_id: "s-1", role: "assistant", content: words("in-the-gap"), timestamp: sec(NOW) - 3000 });
  expect((await pushRun(b.ctx())).code).toBe("done"); // no consent: the gap row is discarded (T-A1)
  b.intake.grant("13");
  b.store.add({ session_id: "s-1", role: "user", content: words("after"), timestamp: sec(NOW) - 5 });
  expect((await pushRun(b.ctx())).code).toBe("done");
  const under13 = b.intake.objects.filter((o) => o.interval === "13").flatMap((o) => o.lines.map((l) => l.content));
  expect(under13.length).toBe(3);
  expect(under13).toContain(early);
  expect(readMark(b.home)).toEqual({ mark: 3, intervals: ["12", "13"] });
});

test("withdrawn_gaps (a brief whose text keeps withdrawn time out, Agent Village's av2 notice): rows inside a gap are not sent and the mark moves past them; rows before the withdrawal and after the regrant are (mutant: the gaps ignored)", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const before = words("before");
  const gap = words("in-the-gap");
  const after = words("after");
  b.store.add({ session_id: "s-1", role: "user", content: before, timestamp: sec(NOW) - 7200 });
  b.store.add({ session_id: "s-1", role: "assistant", content: gap, timestamp: sec(NOW) - 3000 });
  b.store.add({ session_id: "s-1", role: "user", content: after, timestamp: sec(NOW) - 600 });
  b.intake.grant("60", "r2-brief", null, [{ from: new Date(NOW - 3600_000).toISOString(), to: new Date(NOW - 1800_000).toISOString() }]);
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.intake.lines().map((l) => l.content)).toEqual([before, after]);
  expect(b.sent().includes(gap)).toBe(false);
  expect(b.mark()).toBe(3);
  // a malformed gap list is no answer: nothing is sent, the mark stays
  const c = box();
  c.store.session({ id: "s-1", source: "discord" });
  c.store.add({ session_id: "s-1", role: "user", content: words("x"), timestamp: sec(NOW) - 5 });
  c.intake.grant("61", "r2-brief", null, [{ from: "not a time", to: "nor this" }]);
  expect([(await pushRun(c.ctx())).code, c.mark()]).toEqual(["answer_invalid", 0]);
});

test("reach_from non-null (an answer from an intake built to the superseded rule): still honoured, nothing before it is sent; the mark moves past it", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const before = words("before-withdrawal");
  const after = words("after-withdrawal");
  b.store.add({ session_id: "s-1", role: "user", content: before, timestamp: sec(NOW) - 7200 });
  b.store.add({ session_id: "s-1", role: "assistant", content: after, timestamp: sec(NOW) - 600 });
  b.intake.grant("12", "r2-brief", new Date(NOW - 3600_000).toISOString());
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.sent().includes(before)).toBe(false);
  expect(b.intake.lines().map((l) => l.content)).toEqual([after]);
  expect(b.mark()).toBe(2);
});

test("S5: after an executed withdrawal deletion the cp bounds the regrant's take by reach_from = the withdrawal instant + 1 ms; the rewind sends nothing at or before that instant, the mark moves past it", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const W = NOW - 3600_000; // the withdrawal instant, in ms
  const before = words("before-withdrawal");
  const atW = words("at-the-withdrawal-instant");
  const out = words("while-withdrawn");
  b.store.add({ session_id: "s-1", role: "user", content: before, timestamp: sec(W) - 600 });
  b.store.add({ session_id: "s-1", role: "assistant", content: atW, timestamp: sec(W) });
  b.store.add({ session_id: "s-1", role: "user", content: out, timestamp: sec(W) + 600 });
  b.intake.grant("70");
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.intake.lines().map((l) => l.content)).toEqual([before, atW, out]);
  // Withdrawn; the estate's deletion of the research copies executed; then a new grant: the cp's archive-reach.js (iii).
  b.intake.withdraw();
  b.intake.grant("71", "r2-brief", new Date(W + 1).toISOString());
  const fresh = words("after-regrant");
  b.store.add({ session_id: "s-1", role: "user", content: fresh, timestamp: sec(NOW) - 30 });
  expect((await pushRun(b.ctx(), { emptyOffer: true })).code).toBe("done");
  const underG2 = b.intake.objects.filter((o) => o.interval === "71").flatMap((o) => o.lines.map((l) => l.content));
  // The rewind ran (the row after the instant goes again under the new grant), but nothing at or before W returns.
  expect(underG2).toEqual([out, fresh]);
  expect(readMark(b.home)).toEqual({ mark: 4, intervals: ["70", "71"] });
});

test("T-A14's brief change: a second grant under an R2 brief: the rewind, and the marks the first grant answered are answered afresh under the second; Discord rows are sent", async () => {
  const b = box();
  b.store.session({ id: "d-1", source: "discord" }).session({ id: "c-1", source: "telegram", chat_type: "dm" });
  const discord = words("discord");
  b.store.add({ session_id: "d-1", role: "user", content: discord, timestamp: sec(NOW) - 600 });
  b.store.add({ session_id: "c-1", role: "assistant", content: words("telegram"), timestamp: sec(NOW) - 590 });
  // First grant under a brief outside R2: Discord is skipped, the agent's Telegram DM reply sent (S4: a DM).
  b.intake.grant("20", "old-brief");
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.intake.lines().map((l) => l.platform)).toEqual(["telegram"]);
  // A second grant under an R2 brief: rewind; (0, 2) holds interval 20's take, and is answered afresh under 21.
  b.intake.grant("21", "r2-brief");
  b.store.add({ session_id: "d-1", role: "assistant", content: words("new"), timestamp: sec(NOW) - 5 });
  expect((await pushRun(b.ctx(), { emptyOffer: true })).code).toBe("done");
  expect(b.intake.objects.at(-1)!.interval).toBe("21");
  expect(b.intake.lines().filter((l) => l.platform === "discord").map((l) => l.content)).toContain(discord);
  expect(readMark(b.home)).toEqual({ mark: 3, intervals: ["20", "21"] });
});

test("the guard: an intake that replays a take of an older interval (the cp before its A2/A3 fold) is never sent rows under it: the batch is offered one row shorter (mutant: the stale guard removed)", async () => {
  const b = box();
  b.store.session({ id: "d-1", source: "discord" });
  for (let i = 0; i < 2; i += 1) b.store.add({ session_id: "d-1", role: "user", content: words(`g${i}`), timestamp: sec(NOW) - 600 + i });
  b.intake.grant("20");
  expect((await pushRun(b.ctx())).code).toBe("done"); // (0, 2) taken and written under 20
  b.intake.legacyReplay = true;
  b.intake.grant("21");
  // the start learns 21, rewinds; (0, 2) is replayed as 20's take: stale, so (0, 1) then (1, 2) under 21
  expect((await pushRun(b.ctx(), { emptyOffer: true })).code).toBe("done");
  expect(b.intake.requests.filter((q) => q.path.endsWith("rows") && q.body.grant === "20").length).toBe(1); // only the first push's
  expect(b.intake.objects.filter((o) => o.interval === "21").flatMap((o) => o.lines).length).toBe(2);
  expect(readMark(b.home)).toEqual({ mark: 2, intervals: ["20", "21"] });
});

test("A2: a quiet box: G1 takes everything; a withdrawal; G2 with NO new message: the start's empty offer at the unchanged mark learns G2, one rewind, every row sent again under G2; the next start does not rewind", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const texts = [words("q1"), words("q2")];
  b.store.add({ session_id: "s-1", role: "user", content: texts[0], timestamp: sec(NOW) - 7200 });
  b.store.add({ session_id: "s-1", role: "assistant", content: texts[1], timestamp: sec(NOW) - 7100 });
  b.intake.grant("31");
  expect((await pushRun(b.ctx(), { emptyOffer: true })).code).toBe("done");
  expect((await pushRun(b.ctx(), { emptyOffer: true })).code).toBe("done"); // a start at mark 2: (2, 2) answered under 31
  expect(b.intake.offers.get("2-2")?.has("31")).toBe(true);
  b.intake.withdraw();
  b.intake.grant("32");
  expect((await pushRun(b.ctx(), { emptyOffer: true })).code).toBe("done");
  expect(b.intake.objects.filter((o) => o.interval === "32").flatMap((o) => o.lines.map((l) => l.content))).toEqual(texts);
  expect(readMark(b.home)).toEqual({ mark: 2, intervals: ["31", "32"] });
  expect((await pushRun(b.ctx(), { emptyOffer: true })).code).toBe("done");
  const status = JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8"));
  expect([status.rewinds, b.intake.objects.length]).toEqual([1, 2]);
});

test("A3: seen [G1, G2], mark 0, one row, (0, 1) recorded under G1: the offer gets a fresh take of G2 and a receipt, never held_stale", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const text = words("one");
  b.store.add({ session_id: "s-1", role: "user", content: text, timestamp: sec(NOW) - 7200 });
  b.intake.grant("41");
  expect((await pushRun(b.ctx())).code).toBe("done");
  b.intake.withdraw();
  b.intake.grant("42");
  writeFileSync(join(b.home, MARK_REL), `${JSON.stringify({ v: 1, mark: 0, intervals: ["41", "42"] })}\n`); // rewound for 42 at a start
  const r = await pushRun(b.ctx());
  expect([r.code, b.mark()]).toEqual(["done", 1]);
  expect(b.intake.objects.map((o) => o.interval)).toEqual(["41", "42"]);
  expect(b.intake.objects[1]!.lines.map((l) => l.content)).toEqual([text]);
});

/** A box whose store starts again: the old one sent (0, 2]; the new one counts its rows from 1 and has forgotten its mark. */
async function startedAgain(b: ReturnType<typeof box>, session = "new-1"): Promise<{ old: string[]; fresh: string[] }> {
  const old = [words("old-a"), words("old-b")];
  b.store.session({ id: "old-1", source: "discord" });
  for (const t of old) b.store.add({ session_id: "old-1", role: "user", content: t, timestamp: sec(NOW) - 7200 });
  b.intake.grant("71");
  expect((await pushRun(b.ctx())).code).toBe("done");
  b.store.db.exec("DELETE FROM messages; DELETE FROM sessions; DELETE FROM sqlite_sequence;");
  rmSync(join(b.home, MARK_REL));
  const fresh = [words("new-a"), words("new-b")];
  b.store.session({ id: session, source: "discord" });
  for (const t of fresh) b.store.add({ session_id: session, role: "user", content: t, timestamp: sec(NOW) - 60 });
  return { old, fresh };
}

test("a store that starts again: marks its old store used are refused (marks_taken), the batch goes one row shorter, and every new row is stored (mutant: the refusal only retried)", async () => {
  const b = box();
  const { old, fresh } = await startedAgain(b);
  const r = await pushRun(b.ctx());
  expect([r.code, r.retryable, b.mark()]).toEqual(["done", false, 2]);
  expect(b.intake.lines().map((l) => l.content).sort()).toEqual([...old, ...fresh].sort());
});

test("a store that starts again, one row: the row is held, not lost, and goes with the next one", async () => {
  const b = box();
  b.store.session({ id: "old-1", source: "discord" });
  b.store.add({ session_id: "old-1", role: "user", content: words("old"), timestamp: sec(NOW) - 7200 });
  b.intake.grant("72");
  expect((await pushRun(b.ctx())).code).toBe("done");
  b.store.db.exec("DELETE FROM messages; DELETE FROM sessions; DELETE FROM sqlite_sequence;");
  rmSync(join(b.home, MARK_REL));
  const fresh = [words("one"), words("two")];
  b.store.session({ id: "new-1", source: "discord" });
  b.store.add({ session_id: "new-1", role: "user", content: fresh[0], timestamp: sec(NOW) - 60 });
  const r = await pushRun(b.ctx());
  expect([r.code, r.retryable, b.mark()]).toEqual(["held_marks_taken", false, 0]);
  expect(JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8")).last_error).toBe("held_marks_taken");
  b.store.add({ session_id: "new-1", role: "user", content: fresh[1], timestamp: sec(NOW) - 30 });
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.mark()).toBe(2);
  expect(b.intake.lines().map((l) => l.content).slice(1)).toEqual(fresh);
});

test("a receipt for other rows is not this batch's: an older control plane answers what it holds at these marks; a receipt that kept every row sent but names another sha never moves the mark past them (mutant: the sha not compared)", async () => {
  const b = box();
  const { old, fresh } = await startedAgain(b, "old-1"); // the same session name, so the replayed take lists it
  b.intake.comparesSha = false;
  const r = await pushRun(b.ctx());
  expect([r.code, b.mark()]).toEqual(["done", 2]);
  expect(b.intake.lines().map((l) => l.content).sort()).toEqual([...old, ...fresh].sort());
});

test("a lost answer still gets its receipt: the same rows at the same marks, the mark moved once, nothing sent twice", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  b.store.add({ session_id: "s-1", role: "user", content: words("q"), timestamp: sec(NOW) - 60 });
  b.intake.grant("73");
  b.intake.drop = { path: "/relay/archive/rows", afterWrite: true };
  expect((await pushRun(b.ctx())).code).toBe("network");
  expect(b.mark()).toBe(0);
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect([b.mark(), b.intake.objects.length]).toEqual([1, 1]);
});

test("deleted material never returns (consolidation item 6): a session the resident deleted from the store is absent from the new grant's rewind; what is still held is sent", async () => {
  const b = box();
  b.store.session({ id: "kept", source: "discord" }).session({ id: "gone", source: "discord" });
  const kept = words("kept");
  const gone = words("gone");
  b.store.add({ session_id: "kept", role: "user", content: kept, timestamp: sec(NOW) - 7200 });
  b.store.add({ session_id: "gone", role: "user", content: gone, timestamp: sec(NOW) - 7100 });
  b.intake.grant("51");
  expect((await pushRun(b.ctx())).code).toBe("done");
  b.intake.withdraw();
  b.store.db.exec("DELETE FROM messages WHERE session_id = 'gone'"); // Hermes deletes the session from the store
  b.store.db.exec("DELETE FROM sessions WHERE id = 'gone'");
  b.intake.grant("52");
  expect((await pushRun(b.ctx(), { emptyOffer: true })).code).toBe("done");
  const under52 = b.intake.objects.filter((o) => o.interval === "52").flatMap((o) => o.lines.map((l) => l.content));
  expect(under52).toEqual([kept]);
  expect(b.intake.requests.filter((q) => q.path.endsWith("rows")).slice(1).some((q) => (q.plain ?? "").includes(gone))).toBe(false);
});

test("withdrawn between offer and rows: kept 0 and the mark moves (T-A3, the box's half)", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  b.store.add({ session_id: "s-1", role: "user", content: words("w"), timestamp: sec(NOW) - 5 });
  b.intake.grant("30");
  b.intake.beforeRows = () => b.intake.withdraw();
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect([b.mark(), b.intake.objects.length]).toEqual([1, 0]);
});

test("T-A20: a signed Index link and a one-time sign-in link leave the box cut, under the rule version; no tool row is sent", async () => {
  if (!VENDORED) {
    // The seam with no pinned copy: offers go, a take with rows is held, the mark does not move, no text leaves.
    const b = box();
    b.store.session({ id: "s-1", source: "discord" });
    const text = words("held");
    b.store.add({ session_id: "s-1", role: "user", content: text, timestamp: sec(NOW) - 5 });
    b.intake.grant("1");
    expect((await pushRun(b.ctx({ redaction: null }))).code).toBe("held_redaction_unavailable");
    expect([b.mark(), b.sent().includes(text)]).toEqual([0, false]);
    return;
  }
  expect(redaction?.rule).toBe(REDACTION_PIN.rule);
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const viewer = randomBytes(6).toString("hex");
  const sig = randomBytes(6).toString("hex");
  const token = randomBytes(8).toString("hex");
  b.store.add({ session_id: "s-1", role: "assistant", content: `accept: https://index.network/o/abc?action=accept&viewer=${viewer}&sig=${sig}&surface=telegram and sign in: https://kismet-village.vercel.app/u/${token}?next=chat`, timestamp: sec(NOW) - 9 });
  b.store.add({ session_id: "s-1", role: "tool", content: `tool output ${token}`, timestamp: sec(NOW) - 8 });
  b.store.add({ session_id: "s-1", role: "user", content: [{ type: "text", text: "a part" }, { type: "image_url", image_url: { url: "x" } }], timestamp: sec(NOW) - 7 });
  b.intake.grant("1");
  expect((await pushRun(b.ctx())).code).toBe("done");
  const lines = b.intake.lines();
  expect(lines.map((l) => [l.role, l.content])).toEqual([
    ["assistant", "accept: https://index.network/o/abc and sign in: https://kismet-village.vercel.app/u/[redacted]"],
    ["user", "a part"],
  ]);
  for (const secret of [viewer, sig, token]) expect(b.sent().includes(secret)).toBe(false);
  expect(b.intake.objects[0]!.redaction).toBe("archive_redaction_v5");
  // A compaction summary row is the rule's to drop.
  b.store.add({ session_id: "s-1", role: "assistant", content: "[CONTEXT COMPACTION] synthetic summary", timestamp: sec(NOW) - 1, compressed_summary: true });
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.intake.lines().length).toBe(2);
});

test("the redaction seam refuses a copy that does not match its pin, and the pusher then sends nothing", async () => {
  const dir = scratch();
  expect(await loadRedaction(dir)).toEqual({ error: "redaction_missing" });
  for (const f of ["redact.ts", "dashboard.ts"]) writeFileSync(join(dir, f), "export const REDACTION_RULE = 'archive_redaction_v5'; export function redactTranscript(m) { return m.map((message) => ({ message, kept: message, rule: null, split: false, withheld: false, urls_stripped: 0 })); }\n");
  expect(await loadRedaction(dir)).toEqual({ error: "redaction_module_pin_mismatch" });
  // with no module the pusher holds every batch with rows to send, whatever the vendored state of the run
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  const text = words("held");
  b.store.add({ session_id: "s-1", role: "user", content: text, timestamp: sec(NOW) - 5 });
  b.intake.grant("1");
  expect((await pushRun(b.ctx({ redaction: null }))).code).toBe("held_redaction_unavailable");
  expect([b.mark(), b.sent().includes(text), b.intake.requests.filter((q) => q.path.endsWith("rows")).length]).toEqual([0, false, 0]);
});

test("T-A21: a restored volume: the mark goes back and ids repeat for new messages; a new object holds them and the estate sees the clash", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  for (let i = 1; i <= 2; i += 1) b.store.add({ session_id: "s-1", role: "user", content: `kept ${i}`, timestamp: sec(NOW) - 100 + i });
  b.intake.grant("1");
  expect((await pushRun(b.ctx())).code).toBe("done");
  // A snapshot of the volume now (the store and the mark), then two more rows pushed.
  b.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const snap = scratch();
  copyFileSync(storePath(b.home), join(snap, "state.db"));
  copyFileSync(join(b.home, MARK_REL), join(snap, "archive.mark"));
  for (let i = 3; i <= 4; i += 1) b.store.add({ session_id: "s-1", role: "user", content: `lost ${i}`, timestamp: sec(NOW) - 50 + i });
  expect((await pushRun(b.ctx())).code).toBe("done");
  // The volume is restored from the snapshot; three new messages take ids 3 to 5.
  b.store.close();
  for (const side of ["-wal", "-shm"]) rmSync(`${storePath(b.home)}${side}`, { force: true });
  copyFileSync(join(snap, "state.db"), storePath(b.home));
  copyFileSync(join(snap, "archive.mark"), join(b.home, MARK_REL));
  const restored = new FakeStore(b.home, "wal", true);
  for (let i = 3; i <= 5; i += 1) restored.add({ session_id: "s-1", role: "user", content: `new ${i}`, timestamp: sec(NOW) + i });
  expect(b.mark()).toBe(2);
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.intake.objects.map((o) => [o.from, o.to])).toEqual([[0, 2], [2, 4], [2, 5]]);
  // The estate's reader drops repeats on (tenant, session, id, timestamp) and flags a clash whose content differs.
  const seen = new Map<string, string>();
  const clashes: number[] = [];
  for (const l of b.intake.lines()) {
    const key = `${l.session_id}|${l.id}|${l.timestamp}`;
    if (seen.has(key) && seen.get(key) !== l.content) clashes.push(l.id as number);
    seen.set(key, l.content as string);
  }
  const byId = b.intake.lines().filter((l) => l.id === 3 || l.id === 4).map((l) => l.content);
  expect(byId).toEqual(["lost 3", "lost 4", "new 3", "new 4"]);
  expect(clashes).toEqual([]); // the timestamps differ, so the estate keeps both as different messages
  restored.close();
});

test("the limits: at most 500 rows and 1 MiB of plain JSONL a batch; a row over 1 MiB on its own is left out", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  for (let i = 0; i < 620; i += 1) b.store.add({ session_id: "s-1", role: "user", content: `row ${i}`, timestamp: sec(NOW) - 900 });
  b.intake.grant("1");
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.intake.objects.map((o) => o.lines.length)).toEqual([500, 120]);
  const c = box();
  c.store.session({ id: "s-1", source: "discord" });
  const third = Math.floor(MAX_PLAIN / 3);
  for (let i = 0; i < 4; i += 1) c.store.add({ session_id: "s-1", role: "user", content: "x".repeat(third), timestamp: sec(NOW) - 900 });
  c.store.add({ session_id: "s-1", role: "user", content: "y".repeat(MAX_PLAIN), timestamp: sec(NOW) - 900 });
  c.intake.grant("1");
  expect((await pushRun(c.ctx())).code).toBe("done");
  expect(c.intake.objects.map((o) => o.lines.length)).toEqual([2, 2]);
  expect(c.mark()).toBe(5);
  const status = JSON.parse(readFileSync(join(c.home, STATUS_REL), "utf8"));
  expect(status.left_out.too_large).toBe(1);
});

test("the signature: the intake's string, under the secret as UTF-8; another key is refused and the mark does not move", async () => {
  const b = box();
  const body = Buffer.from("{}");
  expect(signedString("POST", "/relay/archive/offer", "1", "ab")).toBe("POST\n/relay/archive/offer\n1\nab");
  expect(sign(b.relay.secret, "POST", "/p", "1", body)).toMatch(/^[0-9a-f]{64}$/);
  b.store.session({ id: "s-1", source: "discord" });
  b.store.add({ session_id: "s-1", role: "user", content: words("k"), timestamp: sec(NOW) - 5 });
  b.intake.grant("1");
  const wrong = signedPost({ ...b.relay, secret: randomBytes(32).toString("hex") }, b.intake.fetch, () => b.clock.now);
  const r = await pushRun(b.ctx({ post: wrong }));
  expect([r.code, b.mark()]).toEqual(["http_401_unauthorized", 0]);
  expect((await pushRun(b.ctx())).code).toBe("done");
});

test("the relay key: the connector base as Hermes derives it; plain http only to this host; a malformed id refused", () => {
  expect(connectorBase("wss://c.example/relay")).toBe("https://c.example");
  expect(connectorBase("https://c.example/")).toBe("https://c.example");
  expect(connectorBase("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
  const id = randomUUID();
  const secret = randomBytes(32).toString("hex");
  expect(relayFromEnv({ GATEWAY_RELAY_URL: "wss://c.example/relay", GATEWAY_RELAY_ID: id, GATEWAY_RELAY_SECRET: secret })).toEqual({ base: "https://c.example", id, secret });
  expect(relayFromEnv({ GATEWAY_RELAY_URL: "ws://c.example/relay", GATEWAY_RELAY_ID: id, GATEWAY_RELAY_SECRET: secret })).toBeNull();
  expect(relayFromEnv({ GATEWAY_RELAY_URL: "wss://c.example/relay", GATEWAY_RELAY_ID: "not-a-uuid", GATEWAY_RELAY_SECRET: secret })).toBeNull();
  expect(relayFromEnv({ GATEWAY_RELAY_URL: "wss://c.example/relay", GATEWAY_RELAY_ID: id })).toBeNull();
});

test("S1: the relay id and secret are read from $HERMES_HOME/.env, where the control plane writes them and Hermes reads them; the URL from the process environment only", async () => {
  const home = scratch();
  const id = randomUUID();
  const secret = randomBytes(32).toString("hex");
  const url = "wss://c.example/relay";
  const dotenv = (text: string) => writeFileSync(join(home, ".env"), text, { mode: 0o600 });
  // A v3 Fly box: the machine's environment has the URL (the create allow list) and the switch; the pair is in .env only.
  dotenv(`OPENROUTER_API_KEY=x\nGATEWAY_RELAY_ID=${id}\nGATEWAY_RELAY_SECRET="${secret}"\n`);
  expect(relayFor(home, { GATEWAY_RELAY_URL: url })).toEqual({ base: "https://c.example", id, secret });
  // .env over the process environment, as load_hermes_dotenv(override) leaves the gateway's: the file's pair wins.
  expect(relayFor(home, { GATEWAY_RELAY_URL: url, GATEWAY_RELAY_ID: randomUUID(), GATEWAY_RELAY_SECRET: "stale" })).toEqual({ base: "https://c.example", id, secret });
  // The last assignment wins, as python-dotenv reads it.
  const newer = randomBytes(32).toString("hex");
  dotenv(`GATEWAY_RELAY_ID=${id}\nGATEWAY_RELAY_SECRET=${secret}\nGATEWAY_RELAY_SECRET=${newer}\n`);
  expect(relayFor(home, { GATEWAY_RELAY_URL: url })?.secret).toBe(newer);
  // A URL in .env never counts: the text's destination is the machine's environment's alone.
  dotenv(`GATEWAY_RELAY_URL=wss://elsewhere.example/relay\nGATEWAY_RELAY_ID=${id}\nGATEWAY_RELAY_SECRET=${secret}\n`);
  expect(relayFor(home, {})).toBeNull();
  expect(relayFor(home, { GATEWAY_RELAY_URL: url })?.base).toBe("https://c.example");
  // A blank assignment in .env is unset, as Hermes then sees it, whatever the process environment holds.
  dotenv(`GATEWAY_RELAY_ID=${id}\nGATEWAY_RELAY_SECRET=\n`);
  expect(relayFor(home, { GATEWAY_RELAY_URL: url, GATEWAY_RELAY_SECRET: secret })).toBeNull();
  const env = { AV_ARCHIVE_PUSH: "1", GATEWAY_RELAY_URL: url, GATEWAY_RELAY_ID: id, GATEWAY_RELAY_SECRET: secret };
  expect((await runArchiveCommand(["push"], env, home)).out).toEqual({ ok: false, error: "relay-unset" });
  // No .env assignment: the process environment's (a box whose exec carries the pair).
  rmSync(join(home, ".env"));
  expect(relayFor(home, { GATEWAY_RELAY_URL: url, GATEWAY_RELAY_ID: id, GATEWAY_RELAY_SECRET: secret })).toEqual({ base: "https://c.example", id, secret });
  expect(relayFor(home, { GATEWAY_RELAY_URL: url })).toBeNull();
});

test("T-A9: with the intake down the pusher takes one 30 s lease, retries at 30 s and 2 min with none, then stops; the delta stays on the volume and nothing it does is busy to the sleeper", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  b.store.add({ session_id: "s-1", role: "user", content: words("down"), timestamp: sec(NOW) - 5 });
  b.intake.grant("1");
  b.intake.down = true;
  const leases: string[] = [];
  const slept: number[] = [];
  const r = await trigger({ ...b.ctx(), lease: async () => { leases.push("lease"); return "ok" as LeaseAnswer; }, sleep: async (ms) => { slept.push(ms); b.clock.now += ms; } }, "turn");
  expect([r.code, r.attempts, leases.length, slept]).toEqual(["network", 3, 1, [...RETRY_MS]]);
  expect(LEASE_S).toBe(30);
  expect(b.mark()).toBe(0);
  expect(withStore(b.home, (s) => s.maxId())).toBe(1);
  // The sleeper's busy check does not see the pusher's process, and the pusher holds no lock it reads.
  expect(hermesJobCommand(["/opt/av-box/bin/bun", "--no-env-file", "/opt/av-box/overlay/install/archive_push.ts", "start"])).toBe(false);
  expect(jobsBusy(b.home, b.clock.now, () => [["/opt/av-box/bin/bun", "--no-env-file", "/opt/av-box/overlay/install/archive_push.ts", "start"]])).toBeNull();
  // A lease that answers busy (the box going down): nothing is done until the next trigger.
  const busy = await trigger({ ...b.ctx(), lease: async () => "busy" as LeaseAnswer, sleep: async () => {} }, "turn");
  expect([busy.code, busy.attempts]).toEqual(["lease_busy", 0]);
});

test("the start trigger sends the empty offer once, then the delta; a second pusher waits on the lock", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  b.store.add({ session_id: "s-1", role: "user", content: words("s"), timestamp: sec(NOW) - 5 });
  b.intake.grant("1");
  b.intake.failNext = { path: "/relay/archive/offer", status: 503, code: "not_holder" };
  const r = await trigger({ ...b.ctx(), lease: async () => "ok" as LeaseAnswer, sleep: async () => {} }, "start");
  expect([r.code, r.attempts]).toEqual(["done", 2]);
  const offers = b.intake.requests.filter((q) => q.path.endsWith("offer") && q.status === 200).map((q) => q.body);
  expect(offers[0]).toEqual({ from_mark: 0, to_mark: 0, sessions: [], dm_proof: DM_PROOF_VERSION, retention_days: 90 });
  expect(offers.filter((o) => (o.sessions as unknown[]).length === 0 && o.from_mark === o.to_mark).length).toBe(1);
  expect(b.mark()).toBe(1);
});

test("the watcher: a push about 20 s after the store stops growing, with the lease on the first attempt only", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  b.intake.grant("1");
  let leases = 0;
  const growth = [0, 0, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2];
  let poll = 0;
  const pushedAt: number[] = [];
  await watch({
    ...b.ctx(), polls: growth.length, lease: async () => { leases += 1; return "ok"; },
    sleep: async (ms) => {
      b.clock.now += ms;
      poll += 1;
      const want = growth[poll] ?? 2;
      while (withStore(b.home, (s) => s.maxId()) < want) b.store.add({ session_id: "s-1", role: "user", content: words("w"), timestamp: sec(b.clock.now) });
    },
    maxId: (h) => withStore(h, (s) => s.maxId()),
    post: async (path, body) => {
      if (path.endsWith("rows")) pushedAt.push(b.clock.now);
      return signedPost(b.relay, b.intake.fetch, () => b.clock.now)(path, body);
    },
  });
  expect(b.mark()).toBe(2);
  expect(pushedAt.length).toBe(1);
  expect(pushedAt[0]! - (NOW + 3 * WATCH_POLL_MS)).toBeGreaterThanOrEqual(TURN_QUIET_MS);
  expect(leases).toBe(1);
});

test("S2: while another pusher holds the lock, neither the watcher nor a trigger takes the lease; the watcher takes its one lease once it holds the lock (mutant: the lease before the lock)", async () => {
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  b.store.add({ session_id: "s-1", role: "user", content: words("s2"), timestamp: sec(NOW) - 600 });
  b.store.add({ session_id: "s-1", role: "assistant", content: words("s2"), timestamp: sec(NOW) - 590 });
  b.intake.grant("1");
  // Another pusher (a second `start` from a wake on a box already up) is at work: a live pid holds the lock.
  mkdirSync(join(b.home, "state"), { mode: 0o700 });
  const other = tryFileLock(join(b.home, LOCK_REL));
  expect(other).not.toBeNull();
  let leases = 0;
  const lease = async () => { leases += 1; return "ok" as LeaseAnswer; };
  const busy = await trigger({ ...b.ctx(), lease, sleep: async () => {} }, "turn");
  expect([busy.code, busy.attempts, leases]).toEqual(["lock_busy", 1, 0]);
  const leasedAt: number[] = [];
  const pushedAt: number[] = [];
  const POLLS = 20;
  const RELEASE_AT = 12; // 60 s of polls against a held lock, then the other pusher ends
  let poll = 0;
  await watch({
    ...b.ctx(), polls: POLLS,
    lease: async () => { leases += 1; leasedAt.push(poll); return "ok"; },
    sleep: async (ms) => {
      b.clock.now += ms;
      poll += 1;
      if (poll === RELEASE_AT) other!.release();
    },
    maxId: (h) => withStore(h, (s) => s.maxId()),
    post: async (path, body) => {
      if (path.endsWith("rows")) pushedAt.push(poll);
      return signedPost(b.relay, b.intake.fetch, () => b.clock.now)(path, body);
    },
  });
  // Without the fix: a lease at every 5 s poll the watcher found the lock held (the review's probe: 8 in 60 s).
  expect(leases).toBe(1);
  expect(leasedAt[0]!).toBeGreaterThanOrEqual(RELEASE_AT);
  expect(pushedAt.length).toBe(1);
  expect(b.mark()).toBe(2);
});

test("the switch and relay-only are read again before each batch, trigger attempt and watcher push: when either turns false nothing more is sent and the watcher ends (mutant: checked only at start)", async () => {
  // Between batches: 600 rows are two batches; the switch goes off after the first.
  const a = box();
  a.store.session({ id: "s-1", source: "discord" });
  for (let i = 0; i < 600; i += 1) a.store.add({ session_id: "s-1", role: "user", content: `row ${i}`, timestamp: sec(NOW) - 600 });
  a.intake.grant("90");
  let checks = 0;
  const r = await pushRun(a.ctx({ stillOn: () => (checks += 1) <= 2 })); // at the run's start and before batch 1
  expect([r.code, r.batches, a.mark(), a.intake.objects.length]).toEqual(["archive_push_off", 1, 500, 1]);
  // A trigger with the switch off: no lock, no lease, nothing sent.
  let leases = 0;
  const t = await trigger({ ...a.ctx({ stillOn: () => false }), lease: async () => { leases += 1; return "ok" as LeaseAnswer; }, sleep: async () => {} }, "turn");
  expect([t.code, leases, a.intake.objects.length]).toEqual(["archive_push_off", 0, 1]);
  // The watcher: on for its first push, then the box stops being relay-only; the store grows; the watcher ends.
  const b = box();
  b.store.session({ id: "s-1", source: "discord" });
  b.intake.grant("91");
  let on = true;
  let poll = 0;
  const pushedAt: number[] = [];
  const growth = [1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2];
  await watch({
    ...b.ctx({ stillOn: () => on, offReason: () => (on ? null : "relay_in_config") }), polls: 40, lease: async () => "ok",
    sleep: async (ms) => {
      b.clock.now += ms;
      poll += 1;
      if (pushedAt.length === 1) on = false;
      const want = growth[poll] ?? 2;
      while (withStore(b.home, (s) => s.maxId()) < want) b.store.add({ session_id: "s-1", role: "user", content: words("w"), timestamp: sec(b.clock.now) });
    },
    maxId: (h) => withStore(h, (s) => s.maxId()),
    post: async (path, body) => {
      if (path.endsWith("rows")) pushedAt.push(poll);
      return signedPost(b.relay, b.intake.fetch, () => b.clock.now)(path, body);
    },
  });
  expect(pushedAt.length).toBe(1);
  expect(b.mark()).toBe(1);
  expect(poll).toBeLessThan(40); // it returned, not ran out its polls
  // its refusal is noted by reason, once, and nothing more was pushed
  const st = JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8"));
  expect([st.relay_refused, st.last_relay_refusal?.code]).toEqual([{ relay_in_config: 1 }, "relay_in_config"]);
});

test("the command: refused off, as root and with no relay key; on, it pushes", async () => {
  const b = box();
  const env = { AV_ARCHIVE_PUSH: "1", GATEWAY_RELAY_URL: "wss://c.example/relay", GATEWAY_RELAY_ID: b.relay.id, GATEWAY_RELAY_SECRET: b.relay.secret };
  expect((await runArchiveCommand(["push"], { ...env, AV_ARCHIVE_PUSH: "" }, b.home)).out).toEqual({ ok: false, error: "archive-push-off" });
  expect((await runArchiveCommand(["push"], { ...env, GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS: "telegram" }, b.home)).out).toEqual({ ok: false, error: "archive-push-off", reason: "allow_direct_env" });
  expect((await runArchiveCommand(["push"], { ...env, GATEWAY_RELAY_SECRET: "" }, b.home)).out).toEqual({ ok: false, error: "relay-unset" });
  expect((await runArchiveCommand(["bogus"], env, b.home)).out).toEqual({ ok: false, error: "usage" });
  expect((await runArchiveCommand(["status"], env, b.home)).out.ok).toBe(true);
});

test.if(VENDORED)("N1: the command's own wiring re-reads the switch and relay-only between batches: a .env that turns direct platforms on after the first batch stops the second (mutants m03b, m03c: the command's stillOn removed, or always true)", async () => {
  const b = box({ now: Date.now() }); // the command signs with the real clock
  b.store.session({ id: "s-1", source: "discord" });
  for (let i = 0; i < 600; i += 1) b.store.add({ session_id: "s-1", role: "user", content: `row ${i}`, timestamp: sec(b.clock.now) - 600 });
  b.intake.grant("92");
  mkdirSync(redactionDir(b.home), { recursive: true, mode: 0o700 });
  for (const f of REDACTION_PIN.files) copyFileSync(join(REAL_DIR, f.file), join(redactionDir(b.home), f.file));
  const env = { AV_ARCHIVE_PUSH: "1", GATEWAY_RELAY_URL: "wss://c.example/relay", GATEWAY_RELAY_ID: b.relay.id, GATEWAY_RELAY_SECRET: b.relay.secret };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await b.intake.fetch(input, init);
    if (String(input).endsWith("/rows")) writeFileSync(join(b.home, ".env"), "GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS=true\n");
    return res;
  }) as typeof fetch;
  try {
    const r = await runArchiveCommand(["push"], env, b.home);
    expect([r.out.code, b.intake.objects.length, b.mark()]).toEqual(["archive_push_off", 1, 500]);
    // the mid-run refusal is named in the answer and kept in the status the run itself writes (a
    // separate write was overwritten by the run's finish)
    expect(r.out.reason).toBe("allow_direct_dotenv");
    const st = JSON.parse(readFileSync(join(b.home, "av-events", "archive-status.json"), "utf8"));
    expect([st.relay_refused, st.last_relay_refusal?.code, st.mark]).toEqual([{ allow_direct_dotenv: 1 }, "allow_direct_dotenv", 500]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("N1: the summary flag reaches the redaction; skip_platforms is honoured by the box itself; a 200 that is not this batch's receipt never moves the mark", async () => {
  // m09: the module decides on `_compressed_summary`, so the flag must reach it as Hermes stored it.
  const seen: Record<string, unknown>[] = [];
  const capture: Redaction = { rule: "archive_redaction_test", sha: redaction!.sha, transcript: (ms) => { seen.push(...(ms as Record<string, unknown>[])); return SYNTHETIC_REDACTION.transcript(ms); } };
  const a = box();
  a.store.session({ id: "s-1", source: "discord" });
  a.store.add({ session_id: "s-1", role: "assistant", content: words("summary"), timestamp: sec(NOW) - 60, compressed_summary: true });
  a.store.add({ session_id: "s-1", role: "assistant", content: words("reply"), timestamp: sec(NOW) - 50 });
  a.intake.grant("80");
  expect((await pushRun(a.ctx({ redaction: capture }))).code).toBe("done");
  expect(seen.map((m) => m._compressed_summary)).toEqual([true, false]);
  // m13: a listed session on a platform the answer skips is not taken, even if the intake listed it.
  const rows = [
    { id: 1, session_id: "d-1", role: "user", content: "x", too_large: false, timestamp: 1, observed: false, shown: true, compressed_summary: false, display_kind: null, platform: "discord", chat_type: "dm", started_at: 1 },
    { id: 2, session_id: "t-1", role: "assistant", content: "y", too_large: false, timestamp: 2, observed: false, shown: true, compressed_summary: false, display_kind: null, platform: "telegram", chat_type: "dm", started_at: 1 },
  ];
  const batch = formBatch(rows, 0, null);
  const take = { interval_id: "1", reach_from: null, withdrawn_gaps: [], sessions: ["d-1", "t-1"], dm_platforms: ["discord", "telegram"] };
  expect(takenLines(batch, { take, skip_platforms: ["discord"] }).map((l) => l.session_id)).toEqual(["t-1"]);
  expect(takenLines(batch, { take, skip_platforms: [] }).map((l) => l.session_id)).toEqual(["d-1", "t-1"]);
  // m16: a 200 to rows whose receipt names another mark (or none) is receipt_invalid, and the mark stays.
  for (const bad of [{ acked_through: 99, kept: 1 }, { kept: 1 }, { acked_through: 1 }, null]) {
    const c = box();
    c.store.session({ id: "s-1", source: "discord" });
    c.store.add({ session_id: "s-1", role: "user", content: words("r"), timestamp: sec(NOW) - 60 });
    c.intake.grant("81");
    const real = c.ctx().post;
    const lying: Post = async (path, body) => {
      const r = await real(path, body);
      return path.endsWith("rows") && "status" in r ? { status: 200, body: bad } : r;
    };
    expect([(await pushRun(c.ctx({ post: lying }))).code, c.mark()]).toEqual(["receipt_invalid", 0]);
  }
});

test("formBatch: rows a take could never send are counted by reason; sessions list only rows that could be sent", () => {
  const rows = [
    { id: 1, session_id: "s-1", role: "tool", content: null, too_large: false, timestamp: 1, observed: false, shown: true, compressed_summary: false, display_kind: null, platform: "discord", chat_type: "dm", started_at: 1 },
    { id: 2, session_id: "s-1", role: "user", content: "x", too_large: false, timestamp: 2, observed: false, shown: false, compressed_summary: false, display_kind: null, platform: "discord", chat_type: "dm", started_at: 1 },
    { id: 3, session_id: "bad id!", role: "user", content: "x", too_large: false, timestamp: 3, observed: false, shown: true, compressed_summary: false, display_kind: null, platform: "discord", chat_type: "dm", started_at: 1 },
    { id: 4, session_id: "s-1", role: "assistant", content: "y", too_large: false, timestamp: 4, observed: false, shown: true, compressed_summary: false, display_kind: null, platform: "discord", chat_type: "dm", started_at: 1 },
  ];
  const batch = formBatch(rows, 0, null);
  expect(batch.leftOut).toEqual({ tool: 1, not_shown: 1, session_unreadable: 1 });
  expect(batch.sessions).toEqual([{ session_id: "s-1", platform: "discord", started_at: 1, first_id: 4, last_id: 4, count: 1, oldest_at: 4, newest_at: 4, chat_type: "dm" }]);
  expect([batch.from, batch.to, batch.redacted]).toEqual([0, 4, false]);
});

test("lineage: lineageRoot walks parent_session_id to the root, a session with no parent its own root; capped at LINEAGE_MAX_DEPTH steps, never a session twice; a broken walk gives the last id reached and cut", () => {
  const chain = (m: Record<string, string | null>) => (x: string) => (x in m ? m[x] : undefined);
  expect(lineageRoot("a", chain({ a: null }))).toEqual({ root: "a", cut: false });
  expect(lineageRoot("a", chain({ a: "" }))).toEqual({ root: "a", cut: false });
  expect(lineageRoot("c", chain({ c: "b", b: "a", a: null }))).toEqual({ root: "a", cut: false });
  // a cycle: stops before visiting a session twice
  expect(lineageRoot("c", chain({ c: "b", b: "a", a: "c" }))).toEqual({ root: "a", cut: true });
  expect(lineageRoot("s", chain({ s: "s" }))).toEqual({ root: "s", cut: true });
  // a parent with no session row (deleted): the parent id named is the last reached
  expect(lineageRoot("c", chain({ c: "gone", }))).toEqual({ root: "gone", cut: true });
  // a parent id not shaped as a session id: the walk stops where it was
  expect(lineageRoot("c", chain({ c: "bad id!" }))).toEqual({ root: "c", cut: true });
  // at exactly the cap, the walk ends on a session with no row: cut, as a shorter chain to a missing session is
  const atCap: Record<string, string | null> = {};
  for (let i = 0; i < LINEAGE_MAX_DEPTH; i += 1) atCap[`s${i}`] = `s${i + 1}`;
  expect(lineageRoot("s0", chain(atCap))).toEqual({ root: `s${LINEAGE_MAX_DEPTH}`, cut: true });
  // and one short of a missing session's cap: the same answer
  const under: Record<string, string | null> = {};
  for (let i = 0; i < LINEAGE_MAX_DEPTH - 1; i += 1) under[`s${i}`] = `s${i + 1}`;
  expect(lineageRoot("s0", chain(under))).toEqual({ root: `s${LINEAGE_MAX_DEPTH - 1}`, cut: true });
  // at exactly the cap, the walk ends on a true root: not cut
  expect(lineageRoot("s0", chain({ ...atCap, [`s${LINEAGE_MAX_DEPTH}`]: null }))).toEqual({ root: `s${LINEAGE_MAX_DEPTH}`, cut: false });
  // the cap: a chain longer than LINEAGE_MAX_DEPTH stops at it; exactly as long, a true root
  expect(LINEAGE_MAX_DEPTH).toBe(64);
  const long = (n: number) => { const m: Record<string, string | null> = {}; for (let i = 0; i < n; i += 1) m[`s${i}`] = `s${i + 1}`; m[`s${n}`] = null; return m; };
  expect(lineageRoot("s0", chain(long(64)))).toEqual({ root: "s64", cut: false });
  expect(lineageRoot("s0", chain(long(65)))).toEqual({ root: "s64", cut: true });
  let calls = 0;
  lineageRoot("s0", (x) => { calls += 1; return chain(long(1000))(x); });
  expect(calls).toBeLessThanOrEqual(LINEAGE_MAX_DEPTH + 2);
});

test("lineage on the wire: each row carries its session's lineage_root from the store's parent chain (a child of a compression or branch: its root; a session with no parent: itself); a broken walk sends the last id reached with lineage_cut and counts it in the status (mutant: the root replaced by the session's own id)", async () => {
  const b = box();
  b.store.session({ id: "root-1", source: "discord" });
  b.store.session({ id: "mid-1", source: "discord", parent_session_id: "root-1" });
  b.store.session({ id: "leaf-1", source: "discord", parent_session_id: "mid-1" });
  b.store.session({ id: "orphan-1", source: "discord", parent_session_id: "gone-1" });
  b.store.session({ id: "loop-a", source: "discord", parent_session_id: "loop-b" });
  b.store.session({ id: "loop-b", source: "discord", parent_session_id: "loop-a" });
  const t = sec(NOW) - 60;
  for (const id of ["root-1", "leaf-1", "orphan-1", "loop-a"]) b.store.add({ session_id: id, role: "user", content: words(id), timestamp: t });
  b.intake.grant("70");
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.intake.lines().map((l) => [l.session_id, l.lineage_root, l.lineage_cut])).toEqual([
    ["root-1", "root-1", undefined],
    ["leaf-1", "root-1", undefined],
    ["orphan-1", "gone-1", true],
    ["loop-a", "loop-b", true],
  ]);
  const status = JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8"));
  expect(status.lineage_cut).toBe(2);
});

// ── the DM proof: each direct-conversation row against the relay's own record ──────────────────

/** A synthetic chat id (a Discord snowflake's shape), unique per test so a search for it means something. */
const chatId = () => `9${randomBytes(8).readBigUInt64BE().toString().padStart(17, "0").slice(0, 17)}`;
const rowsReqs = (b: ReturnType<typeof box>) => b.intake.requests.filter((r) => r.path === "/relay/archive/rows");
const statusOf = (b: ReturnType<typeof box>) => JSON.parse(readFileSync(join(b.home, STATUS_REL), "utf8"));
let relayNext = 7_000_000;
/** A resident's DM row the relay delivered: its relay id kept by Hermes (platform_message_id), and the relay's record of it. */
const delivered = (b: ReturnType<typeof box>, session: string, chat: string, t: number, content = words(session)) => {
  const relayId = String((relayNext += 1));
  b.intake.recordDelivery("discord", chat, relayId, content, t * 1000);
  return b.store.add({ session_id: session, role: "user", content, timestamp: t, platform_message_id: relayId });
};

test("the per-row DM proof on the wire: dm_proof on every offer and rows request; beside the plain rows, never in a line or an offer, dm_chats only for DM sessions on the take's dm_provable platforms (a Telegram chat id never leaves) and only for sessions sent, and dm_msgs each sent resident DM row's relay id (mutants: the chat id in the line; a Telegram chat id sent; every session's chat id sent)", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 60;
  const dmChat = chatId();
  const tgChat = chatId();
  b.store.session({ id: "disc-dm", source: "discord", chat_type: "dm", chat_id: dmChat })
    .session({ id: "disc-guild", source: "discord", chat_type: "group", chat_id: chatId() })
    .session({ id: "tg-dm", source: "telegram", chat_type: "dm", chat_id: tgChat })
    .session({ id: "disc-other", source: "discord", chat_type: "dm", chat_id: chatId() });
  const u = delivered(b, "disc-dm", dmChat, t);
  b.store.add({ session_id: "disc-dm", role: "assistant", content: words("a"), timestamp: t });
  b.store.add({ session_id: "disc-guild", role: "user", content: words("g"), timestamp: t });
  b.store.add({ session_id: "tg-dm", role: "assistant", content: words("t"), timestamp: t });
  b.store.add({ session_id: "disc-other", role: "user", content: words("o"), timestamp: t, observed: true }); // left out by the box: never sent
  b.intake.grant("1");
  expect((await pushRun(b.ctx())).code).toBe("done");
  const offers = b.intake.requests.filter((r) => r.path.endsWith("offer"));
  expect(offers.every((r) => r.body.dm_proof === DM_PROOF_VERSION)).toBe(true);
  const req = rowsReqs(b)[0]!;
  expect([req.body.dm_proof, req.body.dm_chats, req.body.dm_msgs]).toEqual([DM_PROOF_VERSION, { "disc-dm": dmChat }, { [String(u)]: String(relayNext) }]);
  expect(b.sent().includes(tgChat)).toBe(false);
  for (const r of b.intake.requests) {
    expect(JSON.stringify(r.body.sessions ?? []).includes(dmChat)).toBe(false);
    expect((r.plain ?? "").includes(dmChat) || (r.plain ?? "").includes(String(relayNext))).toBe(false);
  }
  const st = statusOf(b);
  expect([st.left_out.dm_unproven_label, st.left_out.dm_platform_unprovable, b.intake.lines().length]).toEqual([1, 1, 2]);
  expect([dmProvable({ platform: "discord", chat_type: "dm" }, ["discord"]), dmProvable({ platform: "discord", chat_type: "group" }, ["discord"]),
    dmProvable({ platform: "telegram", chat_type: "dm" }, ["discord"]), dmProvable({ platform: "discord", chat_type: "dm" }, [])]).toEqual([true, false, false, false]);
});

test("S5: a box without the proof capability (a pusher at #666) is held at the offer, 409 dm_proof_required, and its mark does not move past the rows; once the pusher is updated the same rows are sent, proven and admitted", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 60;
  const chat = chatId();
  b.store.session({ id: "disc-dm", source: "discord", chat_type: "dm", chat_id: chat });
  delivered(b, "disc-dm", chat, t);
  b.store.add({ session_id: "disc-dm", role: "assistant", content: words("a"), timestamp: t });
  b.intake.grant("1");
  // the older pusher: no dm_proof, no dm_chats, no dm_msgs
  const strip = (post: Post): Post => async (path, body) => {
    const { dm_proof: _p, dm_chats: _c, dm_msgs: _m, ...rest } = body as Record<string, unknown>;
    return post(path, rest);
  };
  const ctx = b.ctx();
  const old = await pushRun({ ...ctx, post: strip(ctx.post) });
  expect([old.code, old.retryable, b.mark(), b.intake.lines().length]).toEqual(["http_409_dm_proof_required", true, 0, 0]);
  const r = await pushRun(b.ctx());
  expect([r.code, b.mark(), b.intake.lines().length]).toEqual(["done", 2, 2]);
});

test("WHAT IS OWED: the agent wrote first: its rows are refused dm_unproven and the mark moves past them; the box keeps nothing (no list in the mark file); the next take lists the entry; after the resident answers, the run sends its delta first and then supplement 1, which is admitted under its own name; the status counts served, waiting and admitted (mutant: the catch-up ignoring owed)", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 60;
  const chat = chatId();
  b.store.session({ id: "disc-new", source: "discord", chat_type: "dm", chat_id: chat });
  const first = b.store.add({ session_id: "disc-new", role: "assistant", content: words("first"), timestamp: t });
  b.intake.grant("1");
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect([b.mark(), b.intake.lines().length, statusOf(b).left_out.dm_unproven]).toEqual([1, 0, 1]);
  expect(Object.keys(JSON.parse(readFileSync(join(b.home, MARK_REL), "utf8"))).sort()).toEqual(["intervals", "mark", "v"]);
  expect([...b.intake.owed.values()].map((o) => [o.from, o.to, [...o.sessions], o.next])).toEqual([[0, 1, ["disc-new"], 1]]);
  // a run before the resident answers: the supplement is refused, nothing written, still owed
  b.store.session({ id: "disc-x", source: "discord", chat_type: "dm", chat_id: chatId() });
  b.store.add({ session_id: "disc-x", role: "assistant", content: words("x"), timestamp: t });
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect([statusOf(b).owed_served, b.intake.lines().length, b.intake.owed.size]).toEqual([1, 0, 2]);
  // the resident answers (the relay delivered it and recorded the delivery)
  const reply = delivered(b, "disc-new", chat, t + 1);
  const before = rowsReqs(b).length;
  expect((await pushRun(b.ctx())).code).toBe("done");
  const order = rowsReqs(b).slice(before).map((r) => r.body.supplement ?? 0);
  expect(order).toEqual([0, 1, 1]); // the delta first, then the supplements (each entry's n is 1)
  expect(b.intake.lines().map((l) => l.id)).toEqual([reply, first]);
  expect(b.intake.objects.at(-1)!.supplement).toBe(1);
  const st = statusOf(b);
  expect([st.owed_served, st.owed_waiting, st.owed_admitted, st.owed_error]).toEqual([2, 0, 1, null]);
  expect([...b.intake.owed.values()].map((o) => [...o.sessions])).toEqual([["disc-x"]]);
});

test("H1 acceptance, with no filler: 101 sessions the agent wrote first, over 101 runs: the mark advances past each, nothing is evicted (the cp keeps all 101 owed); the first one's resident answers; its original rows arrive by supplement on runs with no new row in the store (idle runs ask for what is owed), with no new grant and no reset; the tied entry is listed first (mutants: the idle run ignores owed; the rotation removed, in the fake as in the cp)", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 60;
  const chats: string[] = [];
  const firsts: number[] = [];
  b.intake.grant("1");
  for (let i = 0; i < 101; i += 1) {
    chats.push(chatId());
    b.store.session({ id: `dm-${i}`, source: "discord", chat_type: "dm", chat_id: chats[i]! });
    firsts.push(b.store.add({ session_id: `dm-${i}`, role: "assistant", content: words(`dm-${i}`), timestamp: t }));
    await pushRun(b.ctx());
  }
  expect([b.mark(), b.intake.owed.size, b.intake.lines().length]).toEqual([101, 101, 0]);
  // the resident answers; then the box's store never grows again: every later run is idle (no filler row)
  delivered(b, "dm-0", chats[0]!, t + 1);
  b.intake.failNext = { path: "/relay/archive/rows", status: 503, code: "unavailable" }; // the forward delta itself fails once
  expect((await pushRun(b.ctx())).code).toBe("http_503_unavailable");
  const max = withStore(b.home, (s) => s.maxId());
  let runs = 0;
  while (!b.intake.lines().some((l) => l.id === firsts[0]) && runs < 40) {
    runs += 1;
    await pushRun(b.ctx());
  }
  expect(b.intake.lines().some((l) => l.id === firsts[0])).toBe(true);
  expect(runs).toBe(1); // the delta (the resident's row ties dm-0), then dm-0's entry, listed first: one run
  expect(withStore(b.home, (s) => s.maxId())).toBe(max); // nothing added to the store to force it
  // idle runs from here: each asks once (an empty offer at the mark) and serves OWED_PER_RUN entries, admitting nothing
  const before = b.intake.requests.length;
  const idle = await pushRun(b.ctx());
  expect([idle.code, idle.owed]).toEqual(["done", { count: 100, served: OWED_PER_RUN, error: null, admitted: 0 }]);
  expect(b.intake.requests.length - before).toBe(1 + 2 * OWED_PER_RUN);
  expect(b.intake.requests[before]!.body).toEqual({ from_mark: b.mark(), to_mark: b.mark(), sessions: [], dm_proof: DM_PROOF_VERSION, retention_days: 90 });
  expect([b.intake.owed.size, statusOf(b).rewinds, statusOf(b).owed_fetches]).toEqual([100, 0, 2]); // asked after the delta (its admitted row tied dm-0), then by the idle run
});

test("H2 acceptance: stored receipts with other bytes already exist at the original's marks and at the obvious alternative marks (4, 9], (3, 9], (2, 9], (1, 9]; a later run still makes progress, because the supplement has its own identity (marks, grant, n) (mutant: a supplement keyed like the original)", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 60;
  const chat = chatId();
  b.store.session({ id: "disc-new", source: "discord", chat_type: "dm", chat_id: chat }).session({ id: "g", source: "discord", chat_type: "group" });
  b.intake.grant("1");
  for (let i = 0; i < 5; i += 1) b.store.add({ session_id: "g", role: "user", content: words("g"), timestamp: t });
  await pushRun(b.ctx()); // (0, 5]
  const owedRow = b.store.add({ session_id: "disc-new", role: "assistant", content: words("owed"), timestamp: t });
  for (let i = 0; i < 3; i += 1) b.store.add({ session_id: "g", role: "user", content: words("g"), timestamp: t });
  await pushRun(b.ctx()); // (5, 9]: the owed row refused
  expect([...b.intake.owed.keys()]).toEqual(["5-9-1"]);
  for (const from of [5, 4, 3, 2, 1]) b.intake.batches.set(`${from}-9-1`, { plainSha: "f".repeat(64), receipt: { acked_through: 9, kept: 3, plain_sha: "f".repeat(64), object: `other-${from}` } });
  delivered(b, "disc-new", chat, t + 1);
  await pushRun(b.ctx());
  expect(b.intake.lines().some((l) => l.id === owedRow)).toBe(true);
  expect(b.intake.owed.size).toBe(0);
});

test("S3: a supplement answered with a non-retryable refusal does not end the run before its delta: the delta is sent first, the catch-up stops and notes owed_error, the run answers done; the next run serves the entry", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 60;
  const chat = chatId();
  b.store.session({ id: "disc-new", source: "discord", chat_type: "dm", chat_id: chat }).session({ id: "g", source: "discord", chat_type: "group" });
  b.intake.grant("1");
  const first = b.store.add({ session_id: "disc-new", role: "assistant", content: words("first"), timestamp: t });
  await pushRun(b.ctx());
  delivered(b, "disc-new", chat, t + 1);
  const fetch0 = b.intake.fetch;
  let rowsSeen = 0;
  const ctx = b.ctx({ post: signedPost(b.relay, (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/rows") && (rowsSeen += 1) === 2) return new Response(JSON.stringify({ code: "row_fields" }), { status: 422 });
    return fetch0(input, init);
  }) as typeof fetch, () => b.clock.now) });
  const r = await pushRun(ctx);
  expect([r.code, b.mark(), statusOf(b).owed_error, statusOf(b).last_error]).toEqual(["done", 2, "http_422_row_fields", null]);
  expect(r.owed).toEqual({ count: 1, served: 0, error: "http_422_row_fields", admitted: 0 });
  expect(b.intake.lines().some((l) => l.id === first)).toBe(false);
  // the next run, with no new row (an idle run asks for what is owed and serves it)
  const max = withStore(b.home, (s) => s.maxId());
  const again = await pushRun(b.ctx());
  expect([again.code, again.owed]).toEqual(["done", { count: 1, served: 1, error: null, admitted: 1 }]);
  expect(b.intake.lines().some((l) => l.id === first)).toBe(true);
  expect(withStore(b.home, (s) => s.maxId())).toBe(max);
});

test("S1, under owed: a receipt lost after the write (the mark not moved) loses nothing: the retry gets the stored receipt, the mark moves, and the cp already holds what is owed; a new grant's rewind re-sends from the store's start, the old interval's entries are not served, and the rows are owed again under the new grant until proven", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 60;
  const chat = chatId();
  b.store.session({ id: "disc-new", source: "discord", chat_type: "dm", chat_id: chat });
  b.intake.grant("1");
  const first = b.store.add({ session_id: "disc-new", role: "assistant", content: words("first"), timestamp: t });
  b.intake.drop = { path: "/relay/archive/rows", afterWrite: true };
  expect((await pushRun(b.ctx())).code).toBe("network");
  expect([b.mark(), b.intake.owed.size]).toEqual([0, 1]); // the cp recorded what is owed before it answered
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect([b.mark(), b.intake.owed.size]).toEqual([1, 1]);
  // a new grant: the rewind; grant 1's entry is never served under grant 2; the rows are refused and owed under grant 2
  const g1Supplements = rowsReqs(b).filter((r) => r.body.supplement !== undefined && r.body.grant === "1").length;
  b.clock.now += 60_000;
  b.intake.grant("2");
  await pushRun(b.ctx(), { emptyOffer: true }); // a start: the empty offer learns grant 2
  expect([statusOf(b).rewinds, [...b.intake.owed.keys()].sort()]).toEqual([1, ["0-1-1", "0-1-2"]]);
  expect(rowsReqs(b).filter((r) => r.body.supplement !== undefined && r.body.grant === "1").length).toBe(g1Supplements);
  delivered(b, "disc-new", chat, t + 1);
  await pushRun(b.ctx());
  expect(b.intake.lines().filter((l) => l.id === first).length).toBe(1);
  expect([...b.intake.owed.keys()]).toEqual(["0-1-1"]); // grant 1's, never served again (no row of it can be written)
});

test("an owed entry the box no longer holds (Hermes deleted the session) is sent empty, so the cp turns it and the rest are served; it stays owed; a Telegram DM row is refused and never owed", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 60;
  b.intake.grant("1");
  const chats = [chatId(), chatId(), chatId()];
  for (let i = 0; i < 3; i += 1) {
    b.store.session({ id: `dm-${i}`, source: "discord", chat_type: "dm", chat_id: chats[i]! });
    b.store.add({ session_id: `dm-${i}`, role: "assistant", content: words(`dm-${i}`), timestamp: t });
    await pushRun(b.ctx());
  }
  b.store.db.query("DELETE FROM messages WHERE session_id = 'dm-0'").run();
  b.store.session({ id: "tg", source: "telegram", chat_type: "dm", chat_id: chatId() });
  b.store.add({ session_id: "tg", role: "assistant", content: words("tg"), timestamp: t });
  const before = rowsReqs(b).length;
  await pushRun(b.ctx());
  expect(rowsReqs(b).slice(before).filter((r) => r.body.supplement !== undefined).map((r) => r.body.from_mark).sort()).toEqual([0, 1, 2]); // every entry served
  const empty = rowsReqs(b).filter((r) => r.body.supplement !== undefined && r.body.from_mark === 0).at(-1)!;
  expect([empty.plain, empty.status]).toEqual(["", 200]);
  expect([...b.intake.owed.keys()].sort()).toEqual(["0-1-1", "1-2-1", "2-3-1"]);
  expect(statusOf(b).left_out.dm_platform_unprovable).toBe(1);
});

test("a refused resident row refuses only itself: a resident row whose stored text is not what the relay delivered under its id is refused (dm_content_mismatch) and never owed, and refuses only itself: the tied resident row of its session and the agent row are admitted; a session whose only resident row is so refused has its agent row owed, not lost, and supplement 1 brings it once the resident writes again, with no new grant (mutant: the session refused whole, in the fake as in the cp)", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 60;
  const chat = chatId();
  b.store.session({ id: "disc-dm", source: "discord", chat_type: "dm", chat_id: chat });
  const ok = delivered(b, "disc-dm", chat, t);
  const relayId = String((relayNext += 1));
  b.intake.recordDelivery("discord", chat, relayId, "the words the relay delivered", t * 1000);
  b.store.add({ session_id: "disc-dm", role: "user", content: "other words under that id", timestamp: t, platform_message_id: relayId });
  const answer = b.store.add({ session_id: "disc-dm", role: "assistant", content: words("answer"), timestamp: t + 1 });
  // a second session whose only resident row is changed (the redaction cut a URL): its agent row is owed
  const chat2 = chatId();
  b.store.session({ id: "disc-cut", source: "discord", chat_type: "dm", chat_id: chat2 });
  const cutId = String((relayNext += 1));
  b.intake.recordDelivery("discord", chat2, cutId, "see the link I sent", t * 1000);
  const cut = b.store.add({ session_id: "disc-cut", role: "user", content: "see the link I sent [link removed]", timestamp: t + 2, platform_message_id: cutId });
  const owedAnswer = b.store.add({ session_id: "disc-cut", role: "assistant", content: words("owed"), timestamp: t + 3 });
  b.intake.grant("1");
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect([statusOf(b).left_out.dm_content_mismatch, statusOf(b).left_out.dm_unproven]).toEqual([2, 1]);
  expect(b.intake.lines().map((l) => l.id)).toEqual([ok, answer]); // the refused row only; its session's tied rows kept
  expect(b.mark()).toBe(owedAnswer);
  expect([...b.intake.owed.values()].map((o) => [o.from, o.to, [...o.sessions], o.next])).toEqual([[0, owedAnswer, ["disc-cut"], 1]]);
  // the resident writes again in that session: the run's delta ties it, then supplement 1 admits the owed agent row
  const again = delivered(b, "disc-cut", chat2, t + 4);
  expect((await pushRun(b.ctx())).code).toBe("done");
  expect(b.intake.lines().map((l) => l.id)).toEqual([ok, answer, again, owedAnswer]);
  expect(b.intake.objects.at(-1)!.supplement).toBe(1);
  expect(b.intake.owed.size).toBe(0);
  expect(cut).toBeLessThan(owedAnswer);
});

// ── H3: idle runs fetch and serve what is owed; the watcher's owed cadence ───────────────────────

/**
 * The watcher over `polls` polls of WATCH_POLL_MS on the box's clock; every request it sends recorded with its time and
 * whether it was a supplement; `failRows(n)`: the n-th rows request (from 1) is answered 503 without reaching the intake.
 */
async function watchFor(b: ReturnType<typeof box>, polls: number, opts: { failRows?: (n: number) => boolean; first?: RunResult } = {}) {
  const log: { at: number; path: string; supplement: boolean; status: number }[] = [];
  const real = signedPost(b.relay, b.intake.fetch, () => b.clock.now);
  let rows = 0;
  let leases = 0;
  await watch({
    ...b.ctx(), polls, ...(opts.first ? { first: opts.first } : {}), lease: async () => { leases += 1; return "ok"; },
    sleep: async (ms) => { b.clock.now += ms; },
    maxId: (h) => withStore(h, (s) => s.maxId()),
    post: async (path, body) => {
      const supplement = (body as { supplement?: unknown }).supplement !== undefined;
      if (path.endsWith("/rows") && opts.failRows?.((rows += 1))) {
        log.push({ at: b.clock.now, path, supplement, status: 503 });
        return { status: 503, body: { code: "unavailable" } };
      }
      const res = await real(path, body);
      log.push({ at: b.clock.now, path, supplement, status: "status" in res ? res.status : 0 });
      return res;
    },
  });
  return { log, leases };
}

test("H3 acceptance: more owed entries than OWED_PER_RUN; the resident's row ties a waiting session; its forward push runs and its first supplement fails (503); then no new message, no restart, no new grant, no reset, no filler: the watcher's own cadence retries at 30 s and serves every proven earlier row on idle runs, the payable entries first; with only unpayable entries left it waits an hour, not a poll, and takes no lease for any of it (mutant: the idle run ignores owed)", async () => {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 600;
  const chatW = chatId();
  const chatZ = chatId();
  b.store.session({ id: "disc-w", source: "discord", chat_type: "dm", chat_id: chatW }).session({ id: "disc-z", source: "discord", chat_type: "dm", chat_id: chatZ });
  b.intake.grant("1");
  const owedW: number[] = [];
  for (let i = 0; i < 10; i += 1) {
    owedW.push(b.store.add({ session_id: "disc-w", role: "assistant", content: words(`w${i}`), timestamp: t }));
    await pushRun(b.ctx());
  }
  for (let i = 0; i < 3; i += 1) {
    b.store.add({ session_id: "disc-z", role: "assistant", content: words(`z${i}`), timestamp: t }); // never answered: never payable
    await pushRun(b.ctx());
  }
  expect([b.mark(), b.intake.owed.size, b.intake.lines().length]).toEqual([13, 13, 0]);
  // the resident answers in disc-w (the relay delivered it); nothing is added to the store after this
  const reply = delivered(b, "disc-w", chatW, t + 1);
  const max = withStore(b.home, (s) => s.maxId());
  const start = b.clock.now;
  const POLLS = Math.ceil((OWED_IDLE_MIN_MS + 10 * 60_000) / WATCH_POLL_MS); // an hour and ten minutes of polls
  const { log, leases } = await watchFor(b, POLLS, { failRows: (n) => n === 2 }); // the forward delta, then its first supplement fails
  // every proven earlier row arrived, by the watcher's own runs; the store, the grant and the mark's interval unchanged
  const got = new Set(b.intake.lines().map((l) => l.id as number));
  expect([reply, ...owedW].filter((id) => !got.has(id))).toEqual([]);
  expect([withStore(b.home, (s) => s.maxId()), statusOf(b).rewinds, b.intake.open!.id]).toEqual([max, 0, "1"]);
  expect([...b.intake.owed.values()].map((o) => [...o.sessions])).toEqual([["disc-z"], ["disc-z"], ["disc-z"]]);
  // the forward push (with its one lease) about 20 s after the watcher began; its failed supplement tried again 30 s later
  const fwd = log.find((r) => r.path.endsWith("/rows") && !r.supplement)!;
  const failed = log.find((r) => r.status === 503)!;
  expect([fwd.at - start >= TURN_QUIET_MS, failed.supplement, leases]).toEqual([true, true, 1]);
  const after = log.filter((r) => r.at > failed.at);
  expect(after[0]!.at - failed.at).toBe(RETRY_MS[0]!);
  // the owed runs on consecutive polls while each admits rows; then one that admits none, and the next an hour on
  const runs = [...new Set(after.map((r) => r.at))];
  const gaps = runs.slice(1).map((at, i) => at - runs[i]!);
  expect(gaps.slice(0, -1).every((g) => g === WATCH_POLL_MS)).toBe(true);
  expect(gaps.at(-1)).toBeGreaterThanOrEqual(OWED_IDLE_MIN_MS);
  expect(runs.length).toBeLessThanOrEqual(Math.ceil(13 / OWED_PER_RUN) + 2);
  // each owed run: one empty offer and at most OWED_PER_RUN supplements (an offer and a rows request each)
  for (const at of runs) expect(after.filter((r) => r.at === at).length).toBeLessThanOrEqual(1 + 2 * OWED_PER_RUN);
  expect(statusOf(b).owed_fetches).toBeGreaterThanOrEqual(runs.length);
}, 60_000);

test("H3, the cadence's bounds: with nothing owed the watcher sends nothing while the store is quiet (no request per poll); with only unpayable entries owed it runs at 1 h, then 2 h, 4 h, ..., at most every 24 h; a start's own run seeds it (its failed supplement retried at 30 s); a forward push resets the wait to an hour", async () => {
  // nothing owed: a pushed box, then an idle day of polls
  const a = box();
  a.intake.proofOn();
  a.store.session({ id: "disc-a", source: "discord", chat_type: "dm", chat_id: chatId() });
  a.intake.grant("1");
  const chatA = chatId();
  a.store.session({ id: "disc-b", source: "discord", chat_type: "dm", chat_id: chatA });
  delivered(a, "disc-b", chatA, sec(NOW) - 60);
  const quiet = await watchFor(a, Math.ceil(26 * 3600_000 / WATCH_POLL_MS));
  expect(quiet.log.map((r) => r.path)).toEqual(["/relay/archive/offer", "/relay/archive/rows"]); // the one forward push, nothing after
  // unpayable entries only: owed runs at 1, 2, 4, 8, 16 then every 24 hours
  const b = box();
  b.intake.proofOn();
  b.store.session({ id: "disc-z", source: "discord", chat_type: "dm", chat_id: chatId() });
  b.intake.grant("1");
  b.store.add({ session_id: "disc-z", role: "assistant", content: words("z"), timestamp: sec(NOW) - 60 });
  await pushRun(b.ctx());
  const start = b.clock.now;
  const first: RunResult = { code: "done", retryable: false, batches: 0, owed: { count: 1, served: 0, error: "network", admitted: 0 } };
  const z = await watchFor(b, Math.ceil(80 * 3600_000 / WATCH_POLL_MS), { first });
  const runs = [...new Set(z.log.map((r) => r.at))].map((at) => at - start);
  const H = 3600_000;
  const R0 = RETRY_MS[0]!;
  // the start's failed supplement tried again at 30 s; that run admits nothing: then the idle waits, each from the run before
  let at = R0;
  const want = [R0];
  for (const wait of [1, 2, 4, 8, 16, 24, 24].map((h) => h * H)) {
    at += wait;
    if (at <= 80 * H) want.push(at);
  }
  expect(runs).toEqual(want);
  expect([OWED_IDLE_MIN_MS, OWED_IDLE_MAX_MS, z.leases]).toEqual([H, 24 * H, 0]);
  // a forward push resets the wait: a new row, then the owed run an hour after it
  const c = box();
  c.intake.proofOn();
  c.store.session({ id: "disc-z", source: "discord", chat_type: "dm", chat_id: chatId() }).session({ id: "g", source: "discord", chat_type: "group" });
  c.intake.grant("1");
  c.store.add({ session_id: "disc-z", role: "assistant", content: words("z"), timestamp: sec(NOW) - 60 });
  await pushRun(c.ctx());
  c.store.add({ session_id: "g", role: "user", content: words("g"), timestamp: sec(NOW) });
  const t0 = c.clock.now;
  const cz = await watchFor(c, Math.ceil(70 * 60_000 / WATCH_POLL_MS));
  const cr = [...new Set(cz.log.map((r) => r.at))].map((x) => x - t0);
  expect(cr.length).toBe(2);
  expect(cr[1]! - cr[0]!).toBe(H);
}, 120_000); // N12: over 5 s under load (5.67 s at load 46; it timed out here at load 45)

// ── H3: a run that got no answer is no word that nothing is owed ─────────────────────────

/**
 * Owed work known to the watcher (13 entries, 10 of them payable once the resident's row ties disc-w), the box at its
 * mark: returns the box, the start's own run (it pushed the resident's row and served what it could, so an owed run is
 * due at the next poll), the owed rows and the store's max.
 */
async function owedAtMark() {
  const b = box();
  b.intake.proofOn();
  const t = sec(NOW) - 600;
  const chatW = chatId();
  b.store.session({ id: "disc-w", source: "discord", chat_type: "dm", chat_id: chatW }).session({ id: "disc-z", source: "discord", chat_type: "dm", chat_id: chatId() });
  b.intake.grant("1");
  const owedW: number[] = [];
  for (let i = 0; i < 10; i += 1) {
    owedW.push(b.store.add({ session_id: "disc-w", role: "assistant", content: words(`w${i}`), timestamp: t }));
    await pushRun(b.ctx());
  }
  for (let i = 0; i < 3; i += 1) {
    b.store.add({ session_id: "disc-z", role: "assistant", content: words(`z${i}`), timestamp: t }); // never answered: never payable
    await pushRun(b.ctx());
  }
  const reply = delivered(b, "disc-w", chatW, t + 1);
  const first = await pushRun(b.ctx()); // the start's run: the resident's row forward, then what it can of the owed
  const max = withStore(b.home, (s) => s.maxId());
  return { b, first, owedW, reply, max };
}

test("H3 acceptance, a run with no answer: the watcher has payable owed entries and an owed run due, the box at its mark; that run's first store read fails once (store_busy, store_unopenable, store_timeout), the next would succeed; with no new message, no restart, no filler and no grant change, the watcher still tries again (at 30 s, a failed supplement's backoff) and every proven earlier row is admitted; the max and the mark never move; a bounded number of requests, no lease (mutant: the retryable error setting the schedule to never)", async () => {
  for (const code of ["store_busy", "store_unopenable", "store_timeout"] as const) {
    const { b, first, owedW, reply, max } = await owedAtMark();
    expect([first.code, first.owed!.error, first.owed!.admitted > 0, first.owed!.count > first.owed!.served]).toEqual(["done", null, true, true]);
    expect(b.mark()).toBe(max);
    const left = owedW.filter((id) => !new Set(b.intake.lines().map((l) => l.id as number)).has(id));
    expect(left.length).toBeGreaterThan(0); // payable owed rows still to come
    const mark = b.mark();
    const start = b.clock.now;
    // the store: the first read of the watcher's runs fails, every later one succeeds
    let reads = 0;
    let failed = 0;
    const real = b.ctx().read!;
    const read = (h: string, m: number, limit: number) => {
      reads += 1;
      if (reads === 1) { failed += 1; throw new StoreReadError(code); }
      return real(h, m, limit);
    };
    const log: { at: number; path: string }[] = [];
    const post = signedPost(b.relay, b.intake.fetch, () => b.clock.now);
    let leases = 0;
    await watch({
      ...b.ctx({ read }), first, polls: Math.ceil((OWED_IDLE_MIN_MS + 10 * 60_000) / WATCH_POLL_MS), lease: async () => { leases += 1; return "ok"; },
      sleep: async (ms) => { b.clock.now += ms; },
      maxId: (h) => withStore(h, (s) => s.maxId()),
      post: async (path, body) => { log.push({ at: b.clock.now, path }); return post(path, body); },
    });
    // the one failed read was the first owed run's, at the first poll; the next try came 30 s later, by the watcher alone
    expect([code, failed, log[0]!.at - start]).toEqual([code, 1, RETRY_MS[0]!]);
    // every proven earlier row arrived; the store, the mark, the grant unchanged; no rewind, no lease
    const got = new Set(b.intake.lines().map((l) => l.id as number));
    expect([code, [reply, ...owedW].filter((id) => !got.has(id))]).toEqual([code, []]);
    expect([withStore(b.home, (s) => s.maxId()), b.mark(), mark, statusOf(b).rewinds, b.intake.open!.id, leases]).toEqual([max, max, max, 0, "1", 0]);
    expect([...b.intake.owed.values()].map((o) => [...o.sessions])).toEqual([["disc-z"], ["disc-z"], ["disc-z"]]);
    // bounded: each owed run one empty offer and at most OWED_PER_RUN supplements; a handful of runs, then the idle wait
    const runs = [...new Set(log.map((r) => r.at))];
    for (const at of runs) expect(log.filter((r) => r.at === at).length).toBeLessThanOrEqual(1 + 2 * OWED_PER_RUN);
    expect(runs.length).toBeLessThanOrEqual(Math.ceil(13 / OWED_PER_RUN) + 2);
    expect(runs.at(-1)! - runs.at(-2)!).toBeGreaterThanOrEqual(OWED_IDLE_MIN_MS); // only unpayable entries left: an hour on, not a poll
  }
}, 120_000);

test("H3: only the control plane says nothing is owed: an owed run whose store keeps failing is tried again on the failed supplement's backoff (30 s, 2 min, then 1 h doubling), never left at never; an owed run answered wait (the grant withdrawn: no grant, nothing owed) ends the cadence; a start that got no answer at all asks on the same backoff (mutant: the retryable error setting the schedule to never)", async () => {
  // the store fails at every owed run: no request at all, and yet the tries go on (bounded: 30 s, 2 min, 1 h, 30 s, ...)
  const a = await owedAtMark();
  const start = a.b.clock.now;
  const tries: number[] = [];
  const res: { at: number }[] = [];
  const post = signedPost(a.b.relay, a.b.intake.fetch, () => a.b.clock.now);
  await watch({
    ...a.b.ctx({ read: () => { tries.push(a.b.clock.now - start); throw new StoreReadError("store_busy"); } }), first: a.first,
    polls: Math.ceil(4 * 3600_000 / WATCH_POLL_MS), lease: async () => "ok", sleep: async (ms) => { a.b.clock.now += ms; },
    maxId: (h) => withStore(h, (s) => s.maxId()), post: async (path, body) => { res.push({ at: a.b.clock.now }); return post(path, body); },
  });
  const H = 3600_000;
  const R0 = RETRY_MS[0]!;
  const R1 = RETRY_MS[1]!;
  // at the first poll; then 30 s, 2 min, an hour; then 30 s, 2 min, two hours ...
  expect(tries.slice(0, 7)).toEqual([0, R0, R0 + R1, R0 + R1 + H, R0 + R1 + H + R0, R0 + R1 + H + R0 + R1, R0 + R1 + H + R0 + R1 + 2 * H]);
  expect(res.length).toBe(0);
  // an owed run answered wait: the control plane's word that nothing is owed (no grant); no owed run after it
  const w = await owedAtMark();
  w.b.intake.withdraw();
  const wl: number[] = [];
  const wpost = signedPost(w.b.relay, w.b.intake.fetch, () => w.b.clock.now);
  await watch({
    ...w.b.ctx(), first: w.first, polls: Math.ceil(30 * 3600_000 / WATCH_POLL_MS), lease: async () => "ok", sleep: async (ms) => { w.b.clock.now += ms; },
    maxId: (h) => withStore(h, (s) => s.maxId()), post: async (path, body) => { wl.push(w.b.clock.now); return wpost(path, body); },
  });
  expect(wl.length).toBe(1); // the one owed run's empty offer, answered wait; nothing for 30 hours after it
  expect(w.b.intake.requests.at(-1)!.body).toMatchObject({ sessions: [] });
  // a start whose run got no answer (its store busy through every try): nothing known, so an owed run asks at 30 s
  const s = await owedAtMark();
  const startNo: RunResult = { code: "store_busy", retryable: true, batches: 0 };
  const sl: number[] = [];
  const s0 = s.b.clock.now;
  const spost = signedPost(s.b.relay, s.b.intake.fetch, () => s.b.clock.now);
  await watch({
    ...s.b.ctx(), first: startNo, polls: Math.ceil(10 * 60_000 / WATCH_POLL_MS), lease: async () => "ok", sleep: async (ms) => { s.b.clock.now += ms; },
    maxId: (h) => withStore(h, (x) => x.maxId()), post: async (path, body) => { sl.push(s.b.clock.now - s0); return spost(path, body); },
  });
  expect(sl[0]).toBe(R0);
  const got = new Set(s.b.intake.lines().map((l) => l.id as number));
  expect(s.owedW.filter((id) => !got.has(id))).toEqual([]);
}, 120_000);

// ── the box's history retention, read as the pinned Hermes reads it, sent in every offer ────────

/** Hermes's own reading of a config.yaml (PyYAML, its defaults deep-merged, gateway/run.py:4723-4734), when PyYAML is here. */
function hermesReads(text: string): number | null | "no_pyyaml" {
  const py = [
    "import sys, yaml",
    "cfg = yaml.safe_load(sys.stdin.read()) or {}",
    "s = {'auto_prune': True, 'retention_days': 90}",
    "v = cfg.get('sessions')",
    "s.update(v if isinstance(v, dict) else {})",
    "d = int(s.get('retention_days', 90)) if s.get('auto_prune', False) else None",
    "print('null' if d is None or d < 0 else d)",
  ].join("\n");
  const r = Bun.spawnSync(["python3", "-I", "-c", py], { stdin: Buffer.from(text, "utf8") });
  if (r.exitCode !== 0) return String(r.stderr).includes("No module named 'yaml'") ? "no_pyyaml" : (() => { throw new Error(String(r.stderr)); })();
  const out = String(r.stdout).trim();
  return out === "null" ? null : Number(out);
}

test("the box's history retention as the pinned Hermes reads it: no config.yaml or no sessions key is Hermes's default (90); sessions.retention_days in days; auto_prune off (or a negative retention) is null, the store keeps its history; what this reader cannot read is RETENTION_UNREADABLE; each known answer is Hermes's own (PyYAML over its defaults, when present) (mutant: the box's retention ignored)", () => {
  const home = scratch();
  const cfg = join(home, "config.yaml");
  expect(historyRetentionDays(home, null)).toBe(HERMES_RETENTION_DAYS_DEFAULT);
  const U = RETENTION_UNREADABLE;
  const cases: [string, BoxRetention][] = [
    ["model: x\n", 90],
    ["sessions:\n  retention_days: 365\n", 365],
    ["model:\n  default: x\nsessions:   # history\n  auto_prune: true\n  retention_days: 400  # days\n  vacuum_after_prune: false\nother: 1\n", 400],
    ["sessions:\n    retention_days: '30'\n", 30],
    ["sessions:\n  auto_prune: false\n  retention_days: 365\n", null],
    ["sessions:\n  auto_prune: off\n", null],
    ["sessions:\n  auto_prune: \"false\"\n  retention_days: 120\n", 120], // a quoted string is true to Hermes
    ["sessions:\n  retention_days: -1\n", null],
    ["sessions:\n  retention_days: 0\n", 0],
    ["sessions:\n", 90],
    ["sessions: {}\n", 90],
    ["sessions:\n  min_interval_hours: 24\n  extra:\n    retention_days: 9\n", 90],
    ["sessions: {retention_days: 365}\n", U],
    ["sessions:\n  retention_days: 365\nsessions:\n  retention_days: 30\n", U],
    ["sessions:\n  retention_days: 365\n  retention_days: 30\n", U],
    ["sessions:\n  retention_days: 1e3\n", U],
    ["sessions:\n  retention_days: ${DAYS}\n", U],
    ["sessions:\n  auto_prune: maybe\n", U],
    ["\"sessions\":\n  retention_days: 365\n", U],
    ["sessions:\n\tretention_days: 365\n", U],
    ["sessions:\n  retention_days: \"${DAYS}\"\n", U],
    ["sessions:\n  auto_prune: ${PRUNE}\n", U],
    ["sessions:\n  auto_prune: \"${PRUNE}\"\n", U], // quoted, still expanded by Hermes
    ["sessions:\n  auto_prune: '${PRUNE}'\n  retention_days: 30\n", U],
    ["sessions:\n  auto_prune: true\n  retention_days: '${DAYS}'\n", U],
    // S4: a deeper line after a retention key continues that key's value (a multi-line plain
    // scalar or a nested block), which this reader cannot read; after another key it is skipped; a comment is no value
    ["sessions:\n  auto_prune:\n    true\n", U], // Hermes reads true and prunes
    ["sessions:\n  auto_prune:\n    \"${PRUNE}\"\n", U], // expanded by Hermes
    ["sessions:\n  auto_prune: false\n    x\n", U], // Hermes reads the string "false x", true
    ["sessions:\n  retention_days: 3\n    0\n", U], // Hermes cannot read "3 0" as a whole number
    ["sessions:\n  retention_days:\n    - 30\n", U],
    ["sessions:\n  auto_prune: true\n    # a note\n  retention_days: 30\n", 30],
    ["sessions:\n  retention_days: 30\n  extra:\n    auto_prune: false\n", 30],
  ];
  for (const [text, want] of cases) {
    writeFileSync(cfg, text);
    expect([text, historyRetentionDays(home, null)]).toEqual([text, want]);
    const hermes = want === U ? "unknown" : hermesReads(text);
    if (hermes !== "no_pyyaml" && hermes !== "unknown") expect([text, hermes]).toEqual([text, want]);
  }
  // Hermes's own example file, as shipped (its sessions block commented out): the default (with the pinned checkout)
  const ref = process.env.AV_HERMES_JOBAPI_TEST_DIR;
  if (ref && existsSync(join(ref, "cli-config.yaml.example"))) {
    writeFileSync(cfg, readFileSync(join(ref, "cli-config.yaml.example"), "utf8"));
    expect(historyRetentionDays(home, null)).toBe(90);
  }
});

test("every offer carries the box's retention as read once a run (the forward offer, the empty offer, a supplement's); unreadable: retention_unreadable, no retention_days; the fake intake keeps the latest", async () => {
  const b = box();
  writeFileSync(join(b.home, "config.yaml"), "sessions:\n  retention_days: 200\n");
  b.store.session({ id: "g", source: "discord", chat_type: "group" });
  b.intake.grant("1");
  b.store.add({ session_id: "g", role: "user", content: words("g"), timestamp: sec(NOW) - 60 });
  await trigger({ ...b.ctx(), lease: async () => "ok" }, "start");
  const offers = b.intake.requests.filter((r) => r.path === "/relay/archive/offer");
  expect(offers.length).toBeGreaterThanOrEqual(2);
  expect(offers.map((r) => (r.body as { retention_days?: unknown }).retention_days)).toEqual(offers.map(() => 200));
  expect(b.intake.retentionDays).toBe(200);
  writeFileSync(join(b.home, "config.yaml"), "sessions:\n  auto_prune: false\n");
  b.store.add({ session_id: "g", role: "user", content: words("g2"), timestamp: sec(NOW) - 30 });
  await pushRun(b.ctx());
  expect(b.intake.retentionDays).toBeNull();
  writeFileSync(join(b.home, "config.yaml"), "sessions: {retention_days: 9}\n");
  const n = b.intake.requests.length;
  await pushRun(b.ctx());
  const later = b.intake.requests.slice(n).filter((r) => r.path === "/relay/archive/offer");
  expect(later.length).toBe(1);
  expect("retention_days" in (later[0]!.body as object)).toBe(false);
  expect((later[0]!.body as { retention_unreadable?: unknown }).retention_unreadable).toBe(true);
  expect(b.intake.retentionDays).toBe("unreadable"); // said as unreadable: not the last word, not none
});

// ── an unreadable retention is said as such, never as none ────────────────────────────────────

test("the three cases on the wire, each offer exactly: retention set (whole days), auto_prune off (retention_days null), unreadable (flow style, ${VAR}, a managed-scope config: retention_unreadable true and no retention_days) (mutant: the unreadable case reported as auto_prune off)", async () => {
  const b = box();
  b.store.session({ id: "g", source: "discord", chat_type: "group" });
  b.intake.grant("1");
  const cases: [string, Record<string, unknown>, BoxRetention][] = [
    ["sessions:\n  retention_days: 200\n", { retention_days: 200 }, 200],
    ["sessions:\n  auto_prune: false\n  retention_days: 200\n", { retention_days: null }, null],
    ["sessions: {retention_days: 200}\n", { retention_unreadable: true }, "unreadable"],
    ["sessions:\n  retention_days: ${DAYS}\n", { retention_unreadable: true }, "unreadable"],
    ["sessions:\n  auto_prune: ${PRUNE}\n", { retention_unreadable: true }, "unreadable"],
    ["sessions:\n  auto_prune: \"${PRUNE}\"\n", { retention_unreadable: true }, "unreadable"],
  ];
  let k = 0;
  for (const [text, said, kept] of cases) {
    writeFileSync(join(b.home, "config.yaml"), text);
    b.store.add({ session_id: "g", role: "user", content: words(`g${k}`), timestamp: sec(NOW) - 60 + k++ });
    const n = b.intake.requests.length;
    await pushRun({ ...b.ctx(), retention: () => historyRetentionDays(b.home, null) });
    const offers = b.intake.requests.slice(n).filter((r) => r.path === "/relay/archive/offer");
    expect(offers.length).toBeGreaterThanOrEqual(1);
    for (const o of offers) {
      const body = o.body as Record<string, unknown>;
      expect([text, Object.fromEntries(Object.entries(body).filter(([key]) => key.startsWith("retention")))]).toEqual([text, said]);
    }
    expect([text, b.intake.retentionDays]).toEqual([text, kept]);
  }
});

test("a managed-scope config.yaml (Hermes managed_scope.py get_managed_dir: $HERMES_MANAGED_DIR when a directory, else /etc/hermes) makes the retention unreadable, whatever the box's own file says; no file there, the box's own file is read; the default run reads the scope from the process environment", async () => {
  const home = scratch();
  writeFileSync(join(home, "config.yaml"), "sessions:\n  retention_days: 200\n");
  const scope = scratch();
  const managed = join(scope, "config.yaml");
  expect(hermesManagedConfig({ HERMES_MANAGED_DIR: scope })).toBe(managed);
  expect(hermesManagedConfig({ HERMES_MANAGED_DIR: join(scope, "absent") })).toBeNull(); // an override that is no directory: no scope (no fall-back)
  expect(historyRetentionDays(home, managed)).toBe(200); // the scope has no config.yaml
  writeFileSync(managed, "model: x\n");
  expect(historyRetentionDays(home, managed)).toBe(RETENTION_UNREADABLE);
  expect(historyRetentionDays(home, null)).toBe(200);
  // through a run with the default reader: the scope from the process environment
  const b = box();
  b.store.session({ id: "g", source: "discord", chat_type: "group" });
  b.intake.grant("1");
  writeFileSync(join(b.home, "config.yaml"), "sessions:\n  retention_days: 200\n");
  b.store.add({ session_id: "g", role: "user", content: words("g"), timestamp: sec(NOW) - 60 });
  const before = process.env.HERMES_MANAGED_DIR;
  process.env.HERMES_MANAGED_DIR = scope;
  try {
    await pushRun(b.ctx());
  } finally {
    if (before === undefined) delete process.env.HERMES_MANAGED_DIR;
    else process.env.HERMES_MANAGED_DIR = before;
  }
  const offers = b.intake.requests.filter((r) => r.path === "/relay/archive/offer");
  expect(offers.length).toBeGreaterThanOrEqual(1);
  for (const o of offers) expect([(o.body as Record<string, unknown>).retention_unreadable, "retention_days" in (o.body as object)]).toEqual([true, false]);
  expect(b.intake.retentionDays).toBe("unreadable");
});

test("S5: the box's own config.yaml that cannot be looked up (a name too long; a home this process cannot search) or cannot be read (mode 000) is unreadable and counted, never read as absent (Hermes's 90); only ENOENT is absent (mutants m04b, m04c: either read as 90)", () => {
  const U = RETENTION_UNREADABLE;
  // a stat error other than ENOENT, whoever runs the test: ENAMETOOLONG
  expect(historyRetentionDays(join(scratch(), "h".repeat(300)), null)).toBe(U);
  // no file at all: absent, Hermes's default
  expect(historyRetentionDays(scratch(), null)).toBe(HERMES_RETENTION_DAYS_DEFAULT);
  const home = join(scratch(), "home");
  mkdirSync(home);
  const cfg = join(home, "config.yaml");
  writeFileSync(cfg, "sessions:\n  retention_days: 200\n");
  expect(historyRetentionDays(home, null)).toBe(200);
  // a real EACCES on the lookup: the home cannot be searched
  chmodSync(home, 0o000);
  try {
    expect(historyRetentionDays(home, null)).toBe(U);
  } finally {
    chmodSync(home, 0o700);
  }
  // the file is there and cannot be read
  chmodSync(cfg, 0o000);
  try {
    expect(historyRetentionDays(home, null)).toBe(U);
  } finally {
    chmodSync(cfg, 0o600);
  }
  expect(historyRetentionDays(home, null)).toBe(200);
});

// ── a managed scope that cannot be looked up is unknown, never absent ─────────────────────────────

test("the managed scope's lookup: only ENOENT or ENOTDIR (or a non-directory) is no scope; EACCES, EIO or any other stat error is unknown, and the retention is then unreadable, whatever the box's own file says (mutant: the stat error read as absent)", () => {
  const home = scratch();
  writeFileSync(join(home, "config.yaml"), "sessions:\n  retention_days: 200\n");
  const throwing = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
  for (const code of ["ENOENT", "ENOTDIR"]) expect([code, hermesManagedConfig({ HERMES_MANAGED_DIR: "/x" }, throwing(code))]).toEqual([code, null]);
  for (const code of ["EACCES", "EIO", "ELOOP", "EPERM"]) expect([code, hermesManagedConfig({ HERMES_MANAGED_DIR: "/x" }, throwing(code))]).toEqual([code, MANAGED_SCOPE_UNKNOWN]);
  expect(hermesManagedConfig({}, throwing("EACCES"))).toBe(MANAGED_SCOPE_UNKNOWN); // /etc/hermes too
  expect(hermesManagedConfig({}, () => { throw new Error("no code"); })).toBe(MANAGED_SCOPE_UNKNOWN);
  expect(hermesManagedConfig({ HERMES_MANAGED_DIR: "/x" }, () => ({ isDirectory: () => false }))).toBeNull();
  expect(historyRetentionDays(home, MANAGED_SCOPE_UNKNOWN)).toBe(RETENTION_UNREADABLE);
  expect(historyRetentionDays(home, null)).toBe(200);
  // a real EACCES: the override under a directory this process cannot search
  const scope = scratch();
  const locked = join(scope, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  try {
    expect(hermesManagedConfig({ HERMES_MANAGED_DIR: join(locked, "inner") })).toBe(MANAGED_SCOPE_UNKNOWN);
    // and a scope directory that is there but cannot be searched: its config.yaml is unknown, so unreadable
    expect(hermesManagedConfig({ HERMES_MANAGED_DIR: locked })).toBe(join(locked, "config.yaml"));
    expect(historyRetentionDays(home, join(locked, "config.yaml"))).toBe(RETENTION_UNREADABLE);
  } finally {
    chmodSync(locked, 0o700);
  }
});

test("through a run with the default reader, a managed scope whose lookup fails with EACCES sends retention_unreadable and no retention_days; once the scope is confirmed absent, the box's own days are sent", async () => {
  const b = box();
  b.store.session({ id: "g", source: "discord", chat_type: "group" });
  b.intake.grant("1");
  writeFileSync(join(b.home, "config.yaml"), "sessions:\n  retention_days: 200\n");
  const scope = scratch();
  const locked = join(scope, "locked");
  mkdirSync(locked);
  const before = process.env.HERMES_MANAGED_DIR;
  const run = async (k: number) => {
    b.store.add({ session_id: "g", role: "user", content: words(`g${k}`), timestamp: sec(NOW) - 60 + k });
    const n = b.intake.requests.length;
    await pushRun(b.ctx());
    const offers = b.intake.requests.slice(n).filter((r) => r.path === "/relay/archive/offer");
    expect(offers.length).toBeGreaterThanOrEqual(1);
    return offers.map((o) => Object.fromEntries(Object.entries(o.body as Record<string, unknown>).filter(([key]) => key.startsWith("retention"))));
  };
  process.env.HERMES_MANAGED_DIR = join(locked, "inner");
  chmodSync(locked, 0o000);
  try {
    for (const said of await run(0)) expect(said).toEqual({ retention_unreadable: true });
    expect(b.intake.retentionDays).toBe("unreadable");
    chmodSync(locked, 0o700); // now searchable: inner is confirmed absent (ENOENT), so no scope
    for (const said of await run(1)) expect(said).toEqual({ retention_days: 200 });
    expect(b.intake.retentionDays).toBe(200);
  } finally {
    chmodSync(locked, 0o700);
    if (before === undefined) delete process.env.HERMES_MANAGED_DIR;
    else process.env.HERMES_MANAGED_DIR = before;
  }
});
