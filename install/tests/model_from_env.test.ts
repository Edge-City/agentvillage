/**
 * configureModelFromEnv: a config.yaml that names no turn model gets `model.default` from the `.env` HERMES_MODEL
 * line (Hermes's gateway reads the turn model from config.yaml only); a model that is set is never touched.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";
import YAML from "yaml";

import { capModelMaxTokens, configureModelFallback, configureModelFromEnv, FALLBACK_MODEL } from "../config";

const ORIGINAL_HOME = process.env.HERMES_HOME;
const homes: string[] = [];
afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = ORIGINAL_HOME;
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

/** A fresh $HERMES_HOME with `config` (text, or a document to dump; null: no file) and `.env` text (null: no file). */
function box(config: string | Record<string, unknown> | null, dotEnv: string | null): string {
  const home = mkdtempSync(join(tmpdir(), "av-model-from-env-"));
  homes.push(home);
  process.env.HERMES_HOME = home;
  if (config !== null) writeFileSync(join(home, "config.yaml"), typeof config === "string" ? config : YAML.stringify(config));
  if (dotEnv !== null) writeFileSync(join(home, ".env"), dotEnv);
  return join(home, "config.yaml");
}
const text = (path: string): string => readFileSync(path, "utf8");
const doc = (path: string): Record<string, unknown> => YAML.parse(text(path)) as Record<string, unknown>;

function logged(fn: () => void): string {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    fn();
    return log.mock.calls.map((c) => String(c[0])).join("\n");
  } finally {
    log.mockRestore();
  }
}

test("no model in config.yaml: model.default from .env HERMES_MODEL, every other key kept, the value never echoed; a re-run writes nothing", () => {
  const path = box({ model: { max_tokens: 4096, context_length: 90000 }, terminal: { cwd: "/h" } }, "OPENROUTER_API_KEY=k\nHERMES_MODEL=moonshotai/kimi-k3\n");
  const out = logged(configureModelFromEnv);
  expect(doc(path)).toEqual({ model: { max_tokens: 4096, context_length: 90000, default: "moonshotai/kimi-k3" }, terminal: { cwd: "/h" } });
  expect(out).toContain("set model.default from $HERMES_HOME/.env HERMES_MODEL");
  expect(out).not.toContain("kimi");
  const first = text(path);
  expect(logged(configureModelFromEnv)).toContain("config.yaml names a model; left as is");
  expect(text(path)).toBe(first);
});

test("no config.yaml, an empty one, `model:` null or a blank string: the model is written", () => {
  for (const config of [null, "", "model:\n", 'model: "  "\n', { model: { default: "", model: "  " } }]) {
    const path = box(config, "HERMES_MODEL=openai/gpt-6-luna\n");
    logged(configureModelFromEnv);
    expect({ config, model: (doc(path).model as Record<string, unknown>).default }).toEqual({ config, model: "openai/gpt-6-luna" });
  }
});

test("a model that is set is kept, whatever HERMES_MODEL says: a string, model.default, model.model, a non-string value", () => {
  for (const config of [
    "model: anthropic/claude-sonnet-5 # pinned\n",
    { model: { default: "anthropic/claude-sonnet-5", max_tokens: 4096 } },
    { model: { model: "anthropic/claude-sonnet-5" } },
    { model: { default: 7 } },
  ]) {
    const path = box(config, "HERMES_MODEL=moonshotai/kimi-k3\n");
    const before = text(path);
    const out = logged(configureModelFromEnv);
    expect({ config, after: text(path) }).toEqual({ config, after: before });
    expect(out).toContain("config.yaml names a model; left as is");
  }
});

test("no HERMES_MODEL (no .env, no line, a blank line, a commented-out line): config.yaml is left byte for byte, with a warning", () => {
  for (const dotEnv of [null, "OPENROUTER_API_KEY=k\n", "HERMES_MODEL=\n", "HERMES_MODEL=   \n", "# HERMES_MODEL=a/b\n"]) {
    const path = box({ model: { max_tokens: 4096 } }, dotEnv);
    const before = text(path);
    const out = logged(configureModelFromEnv);
    expect({ dotEnv, after: text(path) }).toEqual({ dotEnv, after: before });
    expect(out).toContain("$HERMES_HOME/.env has no HERMES_MODEL line");
  }
});

test("HERMES_MODEL is read as python-dotenv reads it: the last assignment wins, quotes and a trailing comment are dropped", () => {
  const path = box({}, 'HERMES_MODEL=old/model\nexport HERMES_MODEL="moonshotai/kimi-k3" # tenant model\n');
  logged(configureModelFromEnv);
  expect(doc(path).model).toEqual({ default: "moonshotai/kimi-k3" });
});

test("a value with a control character, a YAML merge key, or a model that is a list: left alone with a warning", () => {
  const cases: Array<[string | Record<string, unknown>, string, string]> = [
    [{ model: { max_tokens: 4096 } }, 'HERMES_MODEL="a/b\\nc: d"\n', "holds a control character"],
    ["base: &b {default: x/y}\nmodel:\n  <<: *b\n", "HERMES_MODEL=a/b\n", 'YAML merge key "<<" under model'],
    ["base: &b {model: {default: x/y}}\n<<: *b\n", "HERMES_MODEL=a/b\n", 'YAML merge key "<<" at the top'],
    [{ model: ["a/b"] }, "HERMES_MODEL=a/b\n", "model is a list, not a mapping"],
    ["- a\n- b\n", "HERMES_MODEL=a/b\n", "the top level of config.yaml is not a mapping"],
  ];
  for (const [config, dotEnv, line] of cases) {
    const path = box(config, dotEnv);
    const before = text(path);
    const out = logged(configureModelFromEnv);
    expect({ config, after: text(path) }).toEqual({ config, after: before });
    expect(out).toContain(line);
    expect(out).toContain("left model.default unset");
  }
});

test("in the installer's order (cap, model, fallback): a luna HERMES_MODEL makes config.yaml luna too, and the fallback step reads it", () => {
  const path = box(null, `HERMES_MODEL=${FALLBACK_MODEL}\nHERMES_MAX_TOKENS=4096\n`);
  logged(() => {
    capModelMaxTokens();
    configureModelFromEnv();
    configureModelFallback();
  });
  const d = doc(path);
  expect((d.model as Record<string, unknown>).default).toBe(FALLBACK_MODEL);
  expect((d.model as Record<string, unknown>).max_tokens).toBe(4096);
  // luna is the primary on both sources: no reasoning-off override for it (configureModelFallback's own rule).
  expect(d.agent).toBeUndefined();
});
