import { test, expect } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { ProviderUnavailableError } from "../core/replay-cache.js";
import { makeStubApp } from "../../test/support/agent-app.js";
import { createFlowAgent, unique } from "./agent-fixture.js";

test("only verified input is reusable, with fresh bindings even after an outage", async () => {
  await fc.assert(
    fc.asyncProperty(fc.uuid(), fc.uuid(), fc.boolean(), async (password, replacement, verify) => {
      const cacheDir = mkdtempSync(join(tmpdir(), "spana-replay-law-"));
      try {
        const calls: string[] = [];
        const options = { flowName: "sign up", platform: "web", app: makeStubApp(calls), cacheDir };
        const id = unique("name");
        const agent = createFlowAgent({
          ...options,
          executor: {
            async act() {
              return { actions: [{ kind: "inputText", text: id + " " + password }] };
            },
          },
        });
        await agent.act("register " + id, { secrets: { password } });
        if (verify) agent.markVerified();
        agent.finalize(true);
        const files = readdirSync(cacheDir);
        expect(files).toHaveLength(Number(verify));
        if (!verify) return;
        const path = join(cacheDir, files[0] ?? "");
        const raw = readFileSync(path, "utf8");
        expect(raw).not.toContain(id);
        expect(raw).not.toContain(password);
        const replay = createFlowAgent(options);
        const next = unique("name");
        await replay.act("register " + next, { secrets: { password: replacement } });
        expect(calls).toEqual(["input:" + next + " " + replacement]);
        replay.finalize(
          false,
          new Error("wrapped", { cause: new ProviderUnavailableError("offline") }),
        );
        expect(readFileSync(path, "utf8")).toBe(raw);
      } finally {
        rmSync(cacheDir, { recursive: true, force: true });
      }
    }),
    { numRuns: 30 },
  );
});
