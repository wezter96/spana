import { flowMatrix } from "../../packages/spana/src/api/matrix.js";

function expandComparatorGroup(
  op: "^" | "~" | ">=",
  major: number,
  minor: number,
  patch: number,
): string {
  const base = `${major}.${minor}.${patch}`;
  if (op === ">=") return `>=${base}`;
  if (op === "~") return `>=${base} <${major}.${minor + 1}.0`;
  if (major > 0) return `>=${base} <${major + 1}.0.0`;
  if (minor > 0) return `>=${base} <0.${minor + 1}.0`;
  return `>=${base} <0.0.${patch + 1}`;
}

/**
 * 3 range kinds × 4 majors × 4 minors × 3 patches × 4 tags = 576 Blood WASM SemVer cases.
 * Exercises `bv_tag`, `bv_compare` (build-metadata stripped per Bloodver's `required()` ABI),
 * and `bv_test` (expanded comparator groups per Bloodver's `testGroup()` ABI) inside
 * `bloodver.wasm` with cached module compilation and in-place linear-memory snapshot/restore.
 */
export default flowMatrix(
  "Bloodver WASM",
  {
    axes: {
      op: ["^", "~", ">="] as const,
      major: [0, 1, 2, 10] as const,
      minor: [0, 1, 4, 12] as const,
      patch: [0, 2, 9] as const,
      tag: ["", "-alpha.1", "-beta.2", "+build.7"] as const,
    },
    affinityBy: "op",
    caseName: (c, idx) =>
      `BV #${String(idx).padStart(3, "0")} [${c.op}${c.major}.${c.minor}.${c.patch}${c.tag}]`,
  },
  async ({ app, expect, case: c }) => {
    const core = `${c.major}.${c.minor}.${c.patch}`;
    const fullVer = `${core}${c.tag}`;
    const isPre = c.tag.startsWith("-");
    const comparableVer = isPre ? fullVer : core;
    const nextPatch = `${c.major}.${c.minor}.${c.patch + 1}`;
    const expr = expandComparatorGroup(c.op, c.major, c.minor, c.patch);

    const script = `(() => {
      const ptr = exports.blood_alloc(4096, 16) >>> 0;
      const fullLen = wasm.writeUtf8(ptr, ${JSON.stringify(fullVer)});
      const tagLen = exports.bv_tag(ptr, fullLen);
      const vLen = wasm.writeUtf8(ptr, ${JSON.stringify(comparableVer)});
      const cLen = wasm.writeUtf8(ptr + 1024, ${JSON.stringify(core)});
      const cmpSelf = exports.bv_compare(ptr, vLen, ptr + 1024, cLen);
      const nLen = wasm.writeUtf8(ptr + 1024, ${JSON.stringify(nextPatch)});
      const cmpNext = exports.bv_compare(ptr, vLen, ptr + 1024, nLen);
      const eLen = wasm.writeUtf8(ptr + 2048, ${JSON.stringify(expr)});
      const incPre = ${isPre ? 1 : 0};
      const satisfiesSelf = exports.bv_test(ptr, vLen, ptr + 2048, eLen, incPre);
      const satisfiesNext = exports.bv_test(ptr + 1024, nLen, ptr + 2048, eLen, incPre);
      return { tagLen, cmpSelf, cmpNext, satisfiesSelf, satisfiesNext };
    })()`;

    const out = await app.evaluate<{
      tagLen: number;
      cmpSelf: number;
      cmpNext: number;
      satisfiesSelf: number;
      satisfiesNext: number;
    }>(script);

    if (!out || out.tagLen <= 0) {
      throw new Error(`Bloodver rejected valid version ${fullVer} (tagLen=${out?.tagLen})`);
    }
    const expectedCmpSelf = isPre ? -1 : 0;
    if (out.cmpSelf !== expectedCmpSelf) {
      throw new Error(
        `bv_compare(${comparableVer}, ${core}) = ${out.cmpSelf}, expected ${expectedCmpSelf}`,
      );
    }
    if (out.cmpNext !== -1) {
      throw new Error(`bv_compare(${comparableVer}, ${nextPatch}) = ${out.cmpNext}, expected -1`);
    }
    const expectedSelfSat = isPre ? 0 : 1;
    if (out.satisfiesSelf !== expectedSelfSat) {
      throw new Error(
        `bv_test(${comparableVer}, ${expr}) = ${out.satisfiesSelf}, expected ${expectedSelfSat}`,
      );
    }
    // ^0.0.patch expands to <0.0.(patch+1), so nextPatch must NOT satisfy it.
    const expectedNextSat = c.op === "^" && c.major === 0 && c.minor === 0 ? 0 : 1;
    if (out.satisfiesNext !== expectedNextSat) {
      throw new Error(
        `bv_test(${nextPatch}, ${expr}) = ${out.satisfiesNext}, expected ${expectedNextSat}`,
      );
    }
    await expect.noWasmTraps();
  },
);
