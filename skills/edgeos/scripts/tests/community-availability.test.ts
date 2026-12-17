import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as directory } from "../directory";
import { run as profile } from "../profile";

for (const [name, run] of [["directory", directory], ["profile", profile]] as const) {
  describe(`${name}: community availability`, () => {
    async function probe(lines: string[], processEnv: Record<string, string> = {}) {
      const home = mkdtempSync(join(tmpdir(), "community-availability-"));
      writeFileSync(join(home, ".env"), lines.join("\n"));
      let calls = 0;
      const fetcher = (async () => { calls++; return new Response("{}", { status: 403 }); }) as typeof fetch;
      try {
        const result = await run([], { HERMES_HOME: home, ...processEnv }, fetcher);
        return { result, calls };
      } finally { rmSync(home, { recursive: true, force: true }); }
    }

    test("explicit marker and no key return locally from process or file", async () => {
      const expected = { result: { code: 2, out: "", err: "Not available in this community.\n" }, calls: 0 };
      expect(await probe([], { AV_COMMUNITY_FEATURES_OFF: "1" })).toEqual(expected);
      expect(await probe(["AV_COMMUNITY_FEATURES_OFF=1"])).toEqual(expected);
    });

    test("missing key alone retains the existing response for every other marker", async () => {
      const before = await probe([]);
      expect(before.result.err).toContain("EDGEOS_API_KEY is not set");
      for (const marker of ["", "0", "true", "yes", "on", "2"]) {
        expect(await probe([], { AV_COMMUNITY_FEATURES_OFF: marker })).toEqual(before);
      }
    });

    test("a process or file key preserves the complete existing result and calls", async () => {
      const settings = [
        "CONTROL_PLANE_URL=https://control-plane-production-606c.up.railway.app",
        "TENANT_ID=3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f",
        "AV_POPUP_ID=7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
      ];
      for (const fileKey of [false, true]) {
        const lines = [...settings, ...(fileKey ? ["EDGEOS_API_KEY=example-not-a-key"] : [])];
        const env = fileKey ? {} : { EDGEOS_API_KEY: "example-not-a-key" };
        const before = await probe(lines, env);
        expect(before.calls).toBeGreaterThan(0);
        expect(await probe(lines, { ...env, AV_COMMUNITY_FEATURES_OFF: "1" })).toEqual(before);
      }
    });
  });
}
