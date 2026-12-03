/**
 * v3 sleep mode: Hermes's Telegram conflict restart keeps the backlog (install/hermes_runtime_patches.ts,
 * docs/sleep-mode.md): upstream's fix (NousResearch/hermes-agent PR #150983, first in v0.23.1) carried early, under
 * AV_SLEEP_MODE only. Five parts:
 *   - the source patch on byte-for-byte excerpts of Hermes's adapter.py (fixtures/): v2026.9.24 (patched), v0.23.1
 *     (upstream-fixed) and v2026.9.24 as overlay #650 patched it (rewritten to the current form), all or nothing;
 *   - the image build's Python port (box-image/patch_telegram_conflict.py), byte-equal on every case;
 *   - the patched logic itself, run by telegram_conflict_patch_check.py (python3 -I) on a fake bot;
 *   - the excerpt and the patch against the pinned Hermes checkout, when it is there (CI checks it out);
 *   - the install step, and the real install entry point: adapter.py untouched with sleep mode off, patched with it on.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { patchHermesTelegramConflict, patchTelegramConflictSource, telegramConflictPatchLine } from "../hermes_runtime_patches";

const FIXTURES = join(import.meta.dir, "fixtures");
const FIXTURE = join(FIXTURES, "hermes_telegram_adapter.v2026.9.24.py.fixture");
const CHECK = join(import.meta.dir, "telegram_conflict_patch_check.py");
const REPO = join(import.meta.dir, "..", "..");
const upstream = readFileSync(FIXTURE, "utf8");
/** v0.23.1: upstream's fix is in (the restart passes False). */
const fixedUpstream = readFileSync(join(FIXTURES, "hermes_telegram_adapter.v0.23.1.py.fixture"), "utf8");
/** v2026.9.24 as overlay #650 patched it (getWebhookInfo helper); its first five header lines differ from `upstream`'s. */
const ov650 = readFileSync(join(FIXTURES, "hermes_telegram_adapter.v2026.9.24.ov650-patched.py.fixture"), "utf8");
const belowHeader = (text: string) => text.split("\n").slice(5).join("\n");

const HEAD = "    async def _handle_polling_conflict(self, error: Exception) -> None:\n";
const RESTART =
  "                await self._start_polling_once(app, drop_pending_updates=True, error_callback=self._polling_error_callback_ref)\n";
const FIXED =
  "                await self._start_polling_once(app, drop_pending_updates=False, error_callback=self._polling_error_callback_ref)\n";
const SLEEP_EXPR = 'drop_pending_updates=str(os.environ.get("AV_SLEEP_MODE") or "").strip().lower() not in ("1", "true", "yes", "on")';

const dirs: string[] = [];
function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("patchTelegramConflictSource", () => {
  test("the v2026.9.24 excerpt: applied; only the restart line changes, to upstream's False under sleep mode", () => {
    expect(count(upstream, HEAD)).toBe(1);
    expect(count(upstream, RESTART)).toBe(1);
    const { source, status } = patchTelegramConflictSource(upstream);
    expect(status).toBe("applied");
    expect(source).not.toContain(RESTART);
    expect(count(source, `await self._start_polling_once(app, ${SLEEP_EXPR}, error_callback=self._polling_error_callback_ref)\n`)).toBe(1);
    expect(source).toContain("PR #150983 (merge commit 369e7d66e9a4d99979efbc4519bc48ee24921526, first in v0.23.1)");
    expect(source).not.toContain("get_webhook_info");
    expect(source).not.toContain("_av_conflict_drop_pending");
    // Everything else is upstream's: putting the one restart line back gives the excerpt.
    const start = source.indexOf("                # agentvillage overlay patch");
    const end = source.indexOf("error_callback=self._polling_error_callback_ref)\n", start) + "error_callback=self._polling_error_callback_ref)\n".length;
    expect(source.slice(0, start) + RESTART + source.slice(end)).toBe(upstream);
  });

  test("idempotent: a second run changes nothing and answers already-applied", () => {
    const once = patchTelegramConflictSource(upstream);
    expect(patchTelegramConflictSource(once.source)).toEqual({ source: once.source, status: "already-applied" });
  });

  test("v0.23.1, which has upstream's fix: upstream-fixed, nothing written", () => {
    expect(count(fixedUpstream, FIXED)).toBe(1);
    expect(fixedUpstream).not.toContain(RESTART);
    expect(patchTelegramConflictSource(fixedUpstream)).toEqual({ source: fixedUpstream, status: "upstream-fixed" });
    // The False line outside the handler (as v2026.9.24 has one at :2142, 12 spaces in) does not count.
    const outside = upstream.replace(RESTART, "").replace(HEAD, `    async def _other(self, app) -> None:\n${FIXED}\n${HEAD}`);
    expect(patchTelegramConflictSource(outside).status).toBe("anchor-missing");
  });

  test("#650's form: rewritten to the current form (as if patched fresh), then already-applied", () => {
    expect(ov650).toContain("async def _av_conflict_drop_pending(self) -> bool:");
    const once = patchTelegramConflictSource(ov650);
    expect(once.status).toBe("rewritten");
    expect(once.source).not.toContain("_av_conflict_drop_pending");
    expect(once.source).not.toContain("get_webhook_info()");
    expect(belowHeader(once.source)).toBe(belowHeader(patchTelegramConflictSource(upstream).source));
    expect(patchTelegramConflictSource(once.source)).toEqual({ source: once.source, status: "already-applied" });
  });

  test("anchor missing: the restart reworded, the handler renamed, or the restart outside the handler; nothing written", () => {
    const cases = [
      upstream.replace(RESTART, RESTART.replace("drop_pending_updates=True", "drop_pending_updates=drop")),
      upstream.replace(HEAD, HEAD.replace("_handle_polling_conflict", "_recover_polling_conflict")),
      // The restart now in another method that follows the handler.
      upstream.replace(RESTART, `    async def _elsewhere(self, app) -> None:\n${RESTART}`),
      // The restart before the handler's head.
      upstream.replace(RESTART, "").replace(HEAD, `${RESTART}${HEAD}`),
    ];
    for (const text of cases) {
      expect(text).not.toBe(upstream);
      expect(patchTelegramConflictSource(text)).toEqual({ source: text, status: "anchor-missing" });
    }
  });

  test("anchor twice: the restart or the handler head appears twice; nothing written", () => {
    const cases = [upstream.replace(RESTART, RESTART + RESTART), upstream.replace(HEAD, `${HEAD}        pass\n\n${HEAD}`)];
    for (const text of cases) expect(patchTelegramConflictSource(text)).toEqual({ source: text, status: "anchor-twice" });
  });

  test("a line of ours not in a form this overlay writes: foreign-patch, nothing written", () => {
    const patched = patchTelegramConflictSource(upstream).source;
    const cases = [
      patched.replace('("1", "true", "yes", "on")', '("1", "true")'), // the current form, edited
      ov650.replace("timeout=10.0", "timeout=60.0"), // #650's form, edited
      upstream.replace(RESTART, RESTART.replace("drop_pending_updates=True", "drop_pending_updates=await self._av_conflict_drop_pending()")),
      patched + patched.slice(patched.indexOf("                # agentvillage overlay patch")), // two of ours
    ];
    for (const text of cases) expect(patchTelegramConflictSource(text)).toEqual({ source: text, status: "foreign-patch" });
  });
});

// box-image/patch_telegram_conflict.py: the image build's Python port. Same bytes, same word, on every case here.
const PORT = join(REPO, "box-image", "patch_telegram_conflict.py");
const PORT_RUNNER = [
  "import importlib.util, json, sys",
  "spec = importlib.util.spec_from_file_location('port', sys.argv[1]); port = importlib.util.module_from_spec(spec)",
  "spec.loader.exec_module(port)",
  "cases = json.load(open(sys.argv[2], encoding='utf-8'))",
  "json.dump([list(port.patch_source(text)) for text in cases], open(sys.argv[3], 'w', encoding='utf-8'))",
].join("\n");

function portResults(cases: string[]): [string, string][] {
  const dir = scratch("tg-conflict-port-");
  writeFileSync(join(dir, "in.json"), JSON.stringify(cases));
  const run = Bun.spawnSync(["python3", "-I", "-c", PORT_RUNNER, PORT, join(dir, "in.json"), join(dir, "out.json")], {
    stdout: "pipe", stderr: "pipe",
  });
  expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  return JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
}

/** Every input the source-patch tests above use, and a few more edges. */
function patchCases(): string[] {
  const patched = patchTelegramConflictSource(upstream).source;
  return [
    upstream,
    patched,
    fixedUpstream,
    ov650,
    patchTelegramConflictSource(ov650).source,
    upstream.replace(RESTART, RESTART.replace("drop_pending_updates=True", "drop_pending_updates=drop")),
    upstream.replace(HEAD, HEAD.replace("_handle_polling_conflict", "_recover_polling_conflict")),
    upstream.replace(RESTART, `    async def _elsewhere(self, app) -> None:\n${RESTART}`),
    upstream.replace(RESTART, "").replace(HEAD, `${RESTART}${HEAD}`),
    upstream.replace(RESTART, "").replace(HEAD, `    async def _other(self, app) -> None:\n${FIXED}\n${HEAD}`),
    upstream.replace(RESTART, RESTART + RESTART),
    upstream.replace(HEAD, `${HEAD}        pass\n\n${HEAD}`),
    patched.replace('("1", "true", "yes", "on")', '("1", "true")'),
    ov650.replace("timeout=10.0", "timeout=60.0"),
    upstream.replace(RESTART, RESTART.replace("drop_pending_updates=True", "drop_pending_updates=await self._av_conflict_drop_pending()")),
    patched + patched.slice(patched.indexOf("                # agentvillage overlay patch")),
    fixedUpstream.replace(FIXED, FIXED + FIXED),
    upstream.replaceAll("\n", "\r\n"),
    `# é ☤ 🛰 non-ASCII before the anchors\n${upstream}`,
    "",
  ];
}

describe("the image build's Python port (box-image/patch_telegram_conflict.py)", () => {
  test("gives the same bytes and the same word as patchTelegramConflictSource on every case", () => {
    const cases = patchCases();
    const port = portResults(cases);
    const words = cases.map((text) => patchTelegramConflictSource(text).status);
    expect(words).toEqual([
      "applied", "already-applied", "upstream-fixed", "rewritten", "already-applied",
      "anchor-missing", "anchor-missing", "anchor-missing", "anchor-missing", "anchor-missing",
      "anchor-twice", "anchor-twice",
      "foreign-patch", "foreign-patch", "foreign-patch", "foreign-patch",
      "anchor-missing", "anchor-missing", "applied", "anchor-missing",
    ]);
    cases.forEach((text, i) => {
      const ts = patchTelegramConflictSource(text);
      expect({ i, word: port[i]![1] }).toEqual({ i, word: ts.status });
      expect(port[i]![0] === ts.source).toBe(true);
    });
  }, 60_000);

  test("as the build runs it: applied (exit 0, byte-equal to the TS), then already-applied (exit 1)", () => {
    const dir = scratch("tg-conflict-port-cli-");
    const path = join(dir, "adapter.py");
    writeFileSync(path, upstream);
    const first = Bun.spawnSync(["python3", "-I", PORT, path], { stdout: "pipe", stderr: "pipe" });
    expect({ code: first.exitCode, out: first.stdout.toString() }).toEqual({ code: 0, out: "telegram_conflict_patch=applied\n" });
    expect(readFileSync(path, "utf8")).toBe(patchTelegramConflictSource(upstream).source);
    const second = Bun.spawnSync(["python3", "-I", PORT, path], { stdout: "pipe", stderr: "pipe" });
    expect({ code: second.exitCode, out: second.stdout.toString() }).toEqual({ code: 1, out: "telegram_conflict_patch=already-applied\n" });
  }, 60_000);

  test("as the build runs it: a Hermes with upstream's fix is success (exit 0) and is not written", () => {
    const dir = scratch("tg-conflict-port-fixed-");
    const path = join(dir, "adapter.py");
    writeFileSync(path, fixedUpstream);
    const run = Bun.spawnSync(["python3", "-I", PORT, path], { stdout: "pipe", stderr: "pipe" });
    expect({ code: run.exitCode, out: run.stdout.toString() }).toEqual({ code: 0, out: "telegram_conflict_patch=upstream-fixed\n" });
    expect(run.stderr.toString()).toContain("no longer needed");
    expect(readFileSync(path, "utf8")).toBe(fixedUpstream);
  }, 60_000);

  test("as the build runs it: a base with #650's form is rewritten but fails the build (a fresh image is never pre-patched)", () => {
    const dir = scratch("tg-conflict-port-ov650-");
    const path = join(dir, "adapter.py");
    writeFileSync(path, ov650);
    const run = Bun.spawnSync(["python3", "-I", PORT, path], { stdout: "pipe", stderr: "pipe" });
    expect({ code: run.exitCode, out: run.stdout.toString() }).toEqual({ code: 1, out: "telegram_conflict_patch=rewritten\n" });
    expect(readFileSync(path, "utf8")).toBe(patchTelegramConflictSource(ov650).source);
  }, 60_000);
});

describe("the patched logic on a fake bot (python3 -I)", () => {
  test("sleep mode on: the restart keeps the queue (False), webhook set or not, no getWebhookInfo; off: True as upstream", () => {
    const run = (patched: string) => {
      const dir = scratch("tg-conflict-py-");
      const before = join(dir, "upstream.py");
      const after = join(dir, "patched.py");
      writeFileSync(before, upstream);
      writeFileSync(after, patched);
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.AV_SLEEP_MODE;
      const done = Bun.spawnSync(["python3", "-I", CHECK, before, after], { env, stdout: "pipe", stderr: "pipe" });
      const out = done.stdout.toString();
      expect({ code: done.exitCode, stderr: done.stderr.toString(), failures: out ? JSON.parse(out).failures : out }).toEqual({
        code: 0, stderr: "", failures: [],
      });
      return JSON.parse(out).results;
    };
    // The fresh patch, and #650's form rewritten, behave the same.
    for (const patched of [patchTelegramConflictSource(upstream).source, patchTelegramConflictSource(ov650).source]) {
      const results = run(patched);
      expect(results["sleep-on-1-webhook-set"]).toMatchObject({ starts: [false], bot: [] });
      expect(results["sleep-on-1-webhook-none"]).toMatchObject({ starts: [false], bot: [] });
      expect(results["sleep-off-unset"]).toMatchObject({ starts: [true], bot: [] });
      expect(results["sleep-off-unset"].trace).toEqual(results["upstream-unset"].trace);
      expect(results["upstream-sleep-on"].starts).toEqual([true]);
    }
  }, 60_000);
});

// The pinned Hermes checkout: CI's .test-deps/hermes-agent (AV_HERMES_JOBAPI_TEST_DIR), else the local reference.
const ref = process.env.AV_HERMES_JOBAPI_TEST_DIR ?? "/Users/carter/dev/hermes-agent-ref-v2026.9.24";
const realAdapter = join(ref, "plugins", "platforms", "telegram", "adapter.py");

test.skipIf(!existsSync(realAdapter) && !process.env.AV_HERMES_JOBAPI_TEST_DIR)(
  "the pinned Hermes adapter: the excerpt is its text, the patch applies once and compiles",
  () => {
    const real = readFileSync(realAdapter, "utf8");
    // The excerpt's code (after its header) is three verbatim regions of the real file.
    const code = upstream.slice(upstream.indexOf("class TelegramAdapter(BasePlatformAdapter):\n"));
    const [classLine, rest] = [code.slice(0, code.indexOf("\n") + 1), code.slice(code.indexOf("\n") + 2)];
    const split = rest.indexOf(HEAD);
    for (const region of [classLine, rest.slice(0, split), rest.slice(split)]) expect(count(real, region)).toBe(1);

    const { source, status } = patchTelegramConflictSource(real);
    expect(status).toBe("applied");
    const [portSource, portWord] = portResults([real])[0]!;
    expect(portWord).toBe("applied");
    expect(portSource === source).toBe(true);
    expect(patchTelegramConflictSource(source).status).toBe("already-applied");
    const dir = scratch("tg-conflict-real-");
    const path = join(dir, "adapter.py");
    writeFileSync(path, source);
    const compiled = Bun.spawnSync(["python3", "-I", "-c", "import sys; compile(open(sys.argv[1]).read(), sys.argv[1], 'exec')", path], {
      stdout: "pipe", stderr: "pipe",
    });
    expect({ code: compiled.exitCode, stderr: compiled.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  },
);

describe("patchHermesTelegramConflict (the install step)", () => {
  function setup(text: string): string {
    const dir = scratch("tg-conflict-step-");
    const path = join(dir, "adapter.py");
    writeFileSync(path, text);
    chmodSync(path, 0o644);
    return path;
  }
  function quiet<T>(fn: () => T): { value: T; out: string; err: string } {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const value = fn();
      return { value, out: log.mock.calls.map((c) => String(c[0])).join("\n"), err: warn.mock.calls.map((c) => String(c[0])).join("\n") };
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  }

  test("applied, then already-applied with the file left as it is; the mode is kept; check line each time", () => {
    const path = setup(upstream);
    const first = quiet(() => patchHermesTelegramConflict(() => path));
    expect(first.value).toBe("applied");
    expect(first.out.split("\n")).toContain(telegramConflictPatchLine("applied"));
    expect(first.err).toBe("");
    const patched = readFileSync(path, "utf8");
    expect(patched).toBe(patchTelegramConflictSource(upstream).source);
    expect(statSync(path).mode & 0o777).toBe(0o644);
    const mtime = statSync(path).mtimeMs;
    const second = quiet(() => patchHermesTelegramConflict(() => path));
    expect(second.value).toBe("already-applied");
    expect(second.out.split("\n")).toContain("agentvillage-install: telegram_conflict_patch=already-applied");
    expect(readFileSync(path, "utf8")).toBe(patched);
    expect(statSync(path).mtimeMs).toBe(mtime);
  });

  test("anchor missing or twice: the file is not touched and the warning is loud", () => {
    for (const [text, word] of [
      [upstream.replace(RESTART, ""), "anchor-missing"],
      [upstream.replace(RESTART, RESTART + RESTART), "anchor-twice"],
    ] as const) {
      const path = setup(text);
      const run = quiet(() => patchHermesTelegramConflict(() => path));
      expect(run.value).toBe(word);
      expect(run.out.split("\n")).toContain(`agentvillage-install: telegram_conflict_patch=${word}`);
      expect(run.err).toContain("WARNING: Hermes Telegram conflict patch not in place");
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  });

  test("a folder the installer cannot write (the Hermes image's read-only /opt/hermes): write-failed, untouched, loud", () => {
    const path = setup(upstream);
    const dir = join(path, "..");
    chmodSync(dir, 0o555);
    try {
      const run = quiet(() => patchHermesTelegramConflict(() => path));
      expect(run.value).toBe("write-failed");
      expect(run.out.split("\n")).toContain("agentvillage-install: telegram_conflict_patch=write-failed");
      expect(run.err).toContain("WARNING: Hermes Telegram conflict patch not in place (write-failed");
      expect(readFileSync(path, "utf8")).toBe(upstream);
      expect(readdirSync(dir)).toEqual(["adapter.py"]);
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  test("read-only file and folder already patched (the image did it): already-applied, no warning, nothing written", () => {
    const patched = patchTelegramConflictSource(upstream).source;
    const path = setup(patched);
    const dir = join(path, "..");
    chmodSync(path, 0o444);
    chmodSync(dir, 0o555);
    try {
      const run = quiet(() => patchHermesTelegramConflict(() => path));
      expect(run.value).toBe("already-applied");
      expect(run.out.split("\n")).toContain("agentvillage-install: telegram_conflict_patch=already-applied");
      expect(run.err).toBe("");
      expect(readFileSync(path, "utf8")).toBe(patched);
    } finally {
      chmodSync(dir, 0o755);
      chmodSync(path, 0o644);
    }
  });

  test("read-only Hermes with upstream's fix (v0.23.1): upstream-fixed, no warning, nothing written", () => {
    const path = setup(fixedUpstream);
    const dir = join(path, "..");
    chmodSync(path, 0o444);
    chmodSync(dir, 0o555);
    try {
      const run = quiet(() => patchHermesTelegramConflict(() => path));
      expect(run.value).toBe("upstream-fixed");
      expect(run.out.split("\n")).toContain("agentvillage-install: telegram_conflict_patch=upstream-fixed");
      expect(run.err).toBe("");
      expect(readFileSync(path, "utf8")).toBe(fixedUpstream);
    } finally {
      chmodSync(dir, 0o755);
      chmodSync(path, 0o644);
    }
  });

  test("#650's form: rewritten in place (no warning), then already-applied; read-only, write-failed and loud", () => {
    const path = setup(ov650);
    const first = quiet(() => patchHermesTelegramConflict(() => path));
    expect(first.value).toBe("rewritten");
    expect(first.err).toBe("");
    expect(readFileSync(path, "utf8")).toBe(patchTelegramConflictSource(ov650).source);
    expect(statSync(path).mode & 0o777).toBe(0o644);
    const second = quiet(() => patchHermesTelegramConflict(() => path));
    expect(second.value).toBe("already-applied");
    expect(second.err).toBe("");

    const locked = setup(ov650);
    chmodSync(join(locked, ".."), 0o555);
    try {
      const run = quiet(() => patchHermesTelegramConflict(() => locked));
      expect(run.value).toBe("write-failed");
      expect(run.err).toContain("WARNING: Hermes Telegram conflict patch not in place (write-failed");
      expect(readFileSync(locked, "utf8")).toBe(ov650);
    } finally {
      chmodSync(join(locked, ".."), 0o755);
    }
  });

  test("no adapter found: adapter-not-found, loud", () => {
    const run = quiet(() => patchHermesTelegramConflict(() => null));
    expect(run.value).toBe("adapter-not-found");
    expect(run.err).toContain("WARNING");
  });
});

describe("install.ts: the step runs only under sleep mode", () => {
  function box(adapterText: string) {
    const home = scratch("tg-conflict-install-");
    const bin = join(home, "hermes");
    writeFileSync(bin, '#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo "stub 0.0.0"; fi\nexit 0\n');
    chmodSync(bin, 0o755);
    const adapter = join(home, "hermes-src", "adapter.py");
    Bun.spawnSync(["mkdir", "-p", join(home, "hermes-src")]);
    writeFileSync(adapter, adapterText);
    // Hermes's Python stand-in: records each call, then names the adapter (any script it is given).
    const marks = join(home, "python-calls");
    const python = join(home, "fake-python");
    writeFileSync(python, `#!/bin/sh\necho called >> '${marks}'\necho '${adapter}'\n`);
    chmodSync(python, 0o755);
    writeFileSync(join(home, "config.yaml"), "model:\n  default: m\n");
    return { home, bin, adapter, marks, python };
  }
  function install(b: ReturnType<typeof box>, sleep: string | undefined) {
    const env: Record<string, string | undefined> = {
      ...process.env, HOME: b.home, HERMES_HOME: b.home, HERMES_BIN: b.bin, HERMES_PYTHON: b.python,
    };
    for (const key of ["AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "HERMES_TIMEZONE", "AV_APPROVAL_HERMES_PYTHON", "AV_GATE_NONCE", "AV_SLEEP_MODE", "HERMES_BUNDLED_PLUGINS"]) delete env[key];
    if (sleep !== undefined) env.AV_SLEEP_MODE = sleep;
    const done = Bun.spawnSync(
      ["bun", join(REPO, "install", "install.ts"), "--index-api-key", "ix_tgconflict_seed", "--no-restart", "--skip-index"],
      { cwd: REPO, env, stdout: "pipe", stderr: "pipe" },
    );
    const status = JSON.parse(readFileSync(join(b.home, "av-events", "install-status.json"), "utf8")) as Record<string, unknown>;
    return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString(), status };
  }

  test("sleep mode off (unset or 0): adapter.py is not read or written, no check line, no status key", () => {
    for (const sleep of [undefined, "0"]) {
      const b = box(upstream);
      const before = statSync(b.adapter).mtimeMs;
      const run = install(b, sleep);
      expect({ code: run.code, stderr: run.code === 0 ? "" : run.stderr }).toEqual({ code: 0, stderr: "" });
      expect(readFileSync(b.adapter, "utf8")).toBe(upstream);
      expect(statSync(b.adapter).mtimeMs).toBe(before);
      expect(existsSync(b.marks)).toBe(false); // Hermes's Python was never asked where the adapter is
      expect(run.stdout).not.toContain("telegram_conflict_patch");
      expect("telegram_conflict_patch" in run.status).toBe(false);
    }
  }, 240_000);

  test("sleep mode on: patched, the check line at the step and in the summary, recorded in the status file", () => {
    const b = box(upstream);
    const run = install(b, "1");
    expect({ code: run.code, stderr: run.code === 0 ? "" : run.stderr }).toEqual({ code: 0, stderr: "" });
    expect(readFileSync(b.adapter, "utf8")).toBe(patchTelegramConflictSource(upstream).source);
    expect(run.stdout.split("\n").filter((l) => l === "agentvillage-install: telegram_conflict_patch=applied").length).toBe(2);
    expect(run.status.telegram_conflict_patch).toBe("applied");
    expect(run.stderr).not.toContain("conflict patch");
  }, 120_000);

  test("sleep mode on, a read-only Hermes folder: patched by the image -> already-applied, quiet; unpatched -> write-failed, loud", () => {
    for (const [text, word] of [[patchTelegramConflictSource(upstream).source, "already-applied"], [upstream, "write-failed"]] as const) {
      const b = box(text);
      const dir = join(b.adapter, "..");
      chmodSync(b.adapter, 0o444);
      chmodSync(dir, 0o555);
      try {
        const run = install(b, "1");
        expect(run.code).toBe(0);
        expect(readFileSync(b.adapter, "utf8")).toBe(text);
        expect(run.stdout.split("\n").filter((l) => l === `agentvillage-install: telegram_conflict_patch=${word}`).length).toBe(2);
        expect(run.status.telegram_conflict_patch).toBe(word);
        if (word === "already-applied") {
          expect(run.stderr).not.toContain("conflict patch");
        } else {
          expect(run.stderr).toContain("WARNING: Hermes Telegram conflict patch not in place (write-failed");
          expect(run.stderr).toContain("warning: sleep mode is on but the Hermes Telegram conflict patch is not in place (write-failed)");
        }
      } finally {
        chmodSync(dir, 0o755);
        chmodSync(b.adapter, 0o644);
      }
    }
  }, 240_000);

  test("sleep mode on, a Hermes with upstream's fix (read-only): upstream-fixed twice, recorded, no warning, untouched", () => {
    const b = box(fixedUpstream);
    const dir = join(b.adapter, "..");
    chmodSync(b.adapter, 0o444);
    chmodSync(dir, 0o555);
    try {
      const run = install(b, "1");
      expect({ code: run.code, stderr: run.code === 0 ? "" : run.stderr }).toEqual({ code: 0, stderr: "" });
      expect(readFileSync(b.adapter, "utf8")).toBe(fixedUpstream);
      expect(run.stdout.split("\n").filter((l) => l === "agentvillage-install: telegram_conflict_patch=upstream-fixed").length).toBe(2);
      expect(run.status.telegram_conflict_patch).toBe("upstream-fixed");
      expect(run.stderr).not.toContain("conflict patch");
    } finally {
      chmodSync(dir, 0o755);
      chmodSync(b.adapter, 0o644);
    }
  }, 120_000);

  test("sleep mode on, anchor missing: the install goes on (exit 0), adapter untouched, the warning is loud", () => {
    const moved = upstream.replace(RESTART, RESTART.replace("drop_pending_updates=True", "drop_pending_updates=drop"));
    const b = box(moved);
    const run = install(b, "true");
    expect(run.code).toBe(0);
    expect(readFileSync(b.adapter, "utf8")).toBe(moved);
    expect(run.stdout.split("\n")).toContain("agentvillage-install: telegram_conflict_patch=anchor-missing");
    expect(run.status.telegram_conflict_patch).toBe("anchor-missing");
    expect(run.stderr).toContain("WARNING: Hermes Telegram conflict patch not in place (anchor-missing)");
    expect(run.stderr).toContain("warning: sleep mode is on but the Hermes Telegram conflict patch is not in place (anchor-missing)");
  }, 120_000);
});
