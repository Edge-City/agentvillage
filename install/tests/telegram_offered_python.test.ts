/**
 * The two reads of "does this box offer Telegram" give the same answers: the TypeScript one the welcome and the
 * installer use (skills/agent-profile/scripts/box-community.ts `telegramOffered`) and av-events' one the plugins use
 * (plugins/av-events/_core.py `telegram_offered`). One vector list, both reads, every answer compared: the process
 * environment (absent, blank, whitespace of either language, a value), and `$HERMES_HOME/.env` files whole, odd or
 * broken. Placeholder values only.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, expect, test } from "bun:test";

import { TELEGRAM_TOKEN_ENV, telegramOffered } from "../../skills/agent-profile/scripts/box-community";

const REPO = join(import.meta.dir, "..", "..");
const CORE = join(REPO, "plugins", "av-events", "_core.py");
const work = mkdtempSync(join(tmpdir(), "telegram-offered-python-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const ch = (code: number): string => String.fromCodePoint(code);
const T = "TELEGRAM_BOT_TOKEN";

/** Text whose every character is one byte of the file. */
const latin1 = (text: string): Buffer => Buffer.from(text, "latin1");

/** What `.env` holds: text, raw bytes, a directory, or nothing. */
type DotEnv = string | Buffer | "dir" | null;

/** [label, the token in the process environment (undefined: not there at all), the home's .env]. */
const VECTORS: [string, string | undefined, DotEnv][] = [
  ["nothing anywhere", undefined, null],
  ["a value in the environment", "placeholder-token", null],
  ["a padded value in the environment", "  placeholder-token \t", null],
  ["blank in the environment", "", null],
  ["spaces in the environment", "   ", null],
  ["blank in the environment beats the file", "", `${T}=placeholder-token\n`],
  ["spaces in the environment beat the file", " \t ", `${T}=placeholder-token\n`],
  ["NBSP in the environment (both strip it)", ch(0xa0), null],
  ["a file separator in the environment (Python strips it, JS trim would not)", ch(0x1c), null],
  ["NEL in the environment (Python strips it, JS trim would not)", ch(0x85), null],
  ["a BOM in the environment (JS trim would strip it, Python does not)", ch(0xfeff), null],
  ["ideographic space in the environment", ch(0x3000), null],
  ["line separator in the environment", ch(0x2028), null],
  ["only the file", undefined, `${T}=placeholder-token\n`],
  ["the file, no newline at the end", undefined, `${T}=placeholder-token`],
  ["the file, blank", undefined, `${T}=\n`],
  ["the file, spaces", undefined, `${T}=   \n`],
  ["the file, empty single quotes", undefined, `${T}=''\n`],
  ["the file, empty double quotes", undefined, `${T}=""\n`],
  ["the file, a quoted space", undefined, `${T}=' '\n`],
  ["the file, quotes of both kinds", undefined, `${T}="'"\n`],
  ["the file, a quoted value", undefined, `${T}='placeholder-token'\n`],
  ["the file, spaces round the name and value", undefined, `   ${T}  =  placeholder-token  \n`],
  ["the file, an export prefix (not the name)", undefined, `export ${T}=placeholder-token\n`],
  ["the file, commented out", undefined, `# ${T}=placeholder-token\n`],
  ["the file, commented out after spaces", undefined, `   #${T}=placeholder-token\n`],
  ["the file, no equals sign", undefined, `${T} placeholder-token\n`],
  ["the file, a lower-case name", undefined, `telegram_bot_token=placeholder-token\n`],
  ["the file, a longer name", undefined, `${T}_X=placeholder-token\n`],
  ["the file, the last line wins (blank)", undefined, `${T}=placeholder-token\n${T}=\n`],
  ["the file, the last line wins (value)", undefined, `${T}=\n${T}=placeholder-token\n`],
  ["the file, CRLF", undefined, `A=1\r\n${T}=placeholder-token\r\n`],
  ["the file, CR only", undefined, `A=1\r${T}=placeholder-token\r`],
  ["the file, CR only, blank value", undefined, `${T}=placeholder-token\r${T}=\r`],
  ["the file, a BOM first", undefined, `${ch(0xfeff)}${T}=placeholder-token\n`],
  ["the file, a BOM first, blank", undefined, `${ch(0xfeff)}${T}=\n`],
  ["the file, a BOM on the second line (part of the name)", undefined, `A=1\n${ch(0xfeff)}${T}=placeholder-token\n`],
  ["the file, a value of a file separator", undefined, `${T}=${ch(0x1c)}\n`],
  ["the file, a value of NEL", undefined, `${T}=${ch(0x85)}\n`],
  ["the file, a value of a BOM", undefined, `${T}=${ch(0xfeff)}\n`],
  ["the file, a line separator inside the line", undefined, `${T}=${ch(0x2028)}\n`],
  ["the file, a line separator then a value", undefined, `${T}=${ch(0x2028)}x\n`],
  ["the file, a NUL value", undefined, `${T}=${ch(0)}\n`],
  ["the file, equals in the value", undefined, `${T}==\n`],
  ["the file, an empty name line before", undefined, `=x\n${T}=placeholder-token\n`],
  ["the file, other lines only", undefined, "A=1\nB=2\n"],
  ["the file, empty", undefined, ""],
  ["the file, bad UTF-8 elsewhere", undefined, Buffer.concat([Buffer.from("A="), Buffer.from([0xff, 0xfe]), Buffer.from(`\n${T}=\n`)])],
  ["the file, bad UTF-8 in the value", undefined, Buffer.concat([Buffer.from(`${T}=`), Buffer.from([0xc3]), Buffer.from("\n")])],
  ["the file, bad UTF-8 elsewhere, no token line", undefined, latin1("A=\xe9\n")],
  ["the file, bad UTF-8 elsewhere, then the token", undefined, latin1(`A=\xe9\n${T}=placeholder-token\n`)],
  ["the file, bad UTF-8 in a comment", undefined, latin1(` \t# \xe9 ${T}=x\n`)],
  ["the file, bad UTF-8 in a comment after a no-break space", undefined, latin1(`\xc2\xa0# \xe9\n`)],
  ["the file, bad UTF-8 in the value, then a blank one", undefined, latin1(`${T}=\xe9\n${T}=\n`)],
  ["the file, a value, then one with bad UTF-8", undefined, latin1(`${T}=placeholder-token\n ${T} =\xe9\n`)],
  ["the file, bad UTF-8 in a name", undefined, latin1(`${T}\xe9=\n${T}=\n`)],
  ["the file, bad UTF-8 and no equals sign", undefined, latin1("\xe9\n")],
  ["the file, a BOM first, bad UTF-8 elsewhere", undefined, latin1(`\xef\xbb\xbf${T}=placeholder-token\r\nA=\xe9\r\n`)],
  ["the file, an encoded surrogate", undefined, Buffer.concat([Buffer.from(`${T}=`), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from("\n")])],
  ["the file, bad UTF-8 but the environment decides", "", Buffer.from([0xff, 0xfe])],
  ["the file is a directory", undefined, "dir"],
];

const RUNNER = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("telegram_offered_parity", sys.argv[1])
core = importlib.util.module_from_spec(spec); spec.loader.exec_module(core)
cases = json.load(open(sys.argv[2], encoding="utf-8"))
out = []
for case in cases:
    os.environ["HERMES_HOME"] = case["home"]
    os.environ.pop("${T}", None)
    if case["env"] is not None:
        os.environ["${T}"] = case["env"]
    out.append(core.telegram_offered())
open(sys.argv[3], "w", encoding="utf-8").write(json.dumps(out))
`;

test("the Python read answers every vector as the TypeScript read does", () => {
  const cases = VECTORS.map(([label, env, dotenv], i) => {
    const home = join(work, `home-${i}`);
    mkdirSync(home, { recursive: true });
    if (dotenv === "dir") mkdirSync(join(home, ".env"));
    else if (dotenv !== null) writeFileSync(join(home, ".env"), dotenv);
    return { label, env: env ?? null, home };
  });
  writeFileSync(join(work, "in.json"), JSON.stringify(cases));
  const run = Bun.spawnSync(["python3", "-I", "-c", RUNNER, CORE, join(work, "in.json"), join(work, "out.json")], {
    env: { PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "pipe",
  });
  expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const py = JSON.parse(readFileSync(join(work, "out.json"), "utf8")) as boolean[];
  expect(py).toHaveLength(VECTORS.length);
  cases.forEach(({ label, env, home }, i) => {
    const ts = telegramOffered(home, env === null ? {} : { [T]: env });
    expect({ label, python: py[i] }).toEqual({ label, python: ts });
  });
  // The vectors reach both answers, and each of the reads' turns.
  expect(py.filter((x) => x).length).toBeGreaterThanOrEqual(12);
  expect(py.filter((x) => !x).length).toBeGreaterThanOrEqual(12);
});

test("the TypeScript read: today's box, no token, a failed read", () => {
  const home = join(work, "plain");
  mkdirSync(home, { recursive: true });
  expect(telegramOffered(home, { [T]: "placeholder-token" })).toBe(true);
  expect(telegramOffered(home, {})).toBe(false);
  // A line whose name cannot be read may be the token's, and unsure is Telegram.
  writeFileSync(join(home, ".env"), Buffer.from([0x80]));
  expect(telegramOffered(home, {})).toBe(true);
  // An environment that throws on read: Telegram.
  const throwing = new Proxy({}, { get: () => { throw new Error("boom"); } }) as Record<string, string | undefined>;
  expect(telegramOffered(home, throwing)).toBe(true);
});

test("the two reads name the same variable; the TypeScript read is the installer's only one, and the welcome reads no token at all", () => {
  expect(TELEGRAM_TOKEN_ENV).toBe(T);
  expect(readFileSync(CORE, "utf8")).toContain(`TELEGRAM_TOKEN_ENV = "${T}"`);
  for (const rel of ["skills/index-network/scripts/welcome.ts", "install/box_place.ts", "install/install.ts"]) {
    // The code, without its comments (prose may name the variable).
    const text = readFileSync(join(REPO, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
    expect({ rel, names: text.includes(T) }).toEqual({ rel, names: false });
  }
  // The welcome runs as a terminal subprocess, which is never given the token: it reads the install's mark instead.
  const welcome = readFileSync(join(REPO, "skills/index-network/scripts/welcome.ts"), "utf8");
  expect(welcome).toContain("stagedWithoutTelegram(home)");
  expect(welcome.includes("telegramOffered")).toBe(false);
  expect(readFileSync(join(REPO, "install/box_place.ts"), "utf8")).toContain("telegramOffered(home, env)");
});
