#!/usr/bin/env bun
/**
 * The release gate: exits non-zero unless release/canary/v<version>.json is a signed, passing
 * canary result for exactly these sources. Run by `bun run release:tag` and by release.yml.
 *
 *   bun scripts/canary/verify.ts [--rev=HEAD]
 */
import { verifyCanary } from "./lib.ts";

const rev = process.argv.find((a) => a.startsWith("--rev="))?.slice(6) ?? "HEAD";
const outcome = await verifyCanary({ rev });
if (outcome.ok && outcome.result) {
  const r = outcome.result;
  console.log(
    `canary OK: spana-test ${r.version} passed ${r.clients.length} clients (${r.clients.map((c) => c.name).join(", ")}) on ${r.host} at ${r.finishedAt}, sources ${r.sourceDigest.slice(0, 12)} (${r.gitSha.slice(0, 10)})`,
  );
} else {
  console.error("canary gate: refusing to release");
  for (const p of outcome.problems) console.error(`  - ${p}`);
  process.exitCode = 1;
}
