import { expect, test } from "bun:test";
import { join } from "node:path";

const read = (...argv: string[]) => {
  const done = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `const { readFlag } = await import(${JSON.stringify(join(import.meta.dir, "..", "args.ts"))}); console.log(JSON.stringify(readFlag("--key") ?? null));`, "--", "script", ...argv], { stdout: "pipe", stderr: "pipe" });
  return { code: done.exitCode, stdout: done.stdout.toString().trim(), stderr: done.stderr.toString().trim() };
};

test("a flag with no value names the flag alone: what stands after it is never printed", () => {
  for (const argv of [["--key"], ["--key", "--made-up-value"]]) {
    expect(read(...argv)).toEqual({ code: 1, stdout: "", stderr: "error: --key requires a value" });
  }
});

test("a value is read after the flag or after =, one that begins with -- only after =", () => {
  expect(read("--key", "abc")).toEqual({ code: 0, stdout: '"abc"', stderr: "" });
  expect(read("--key=--abc")).toEqual({ code: 0, stdout: '"--abc"', stderr: "" });
  expect(read("--other", "abc")).toEqual({ code: 0, stdout: "null", stderr: "" });
});
