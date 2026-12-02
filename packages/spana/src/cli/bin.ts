import module from "node:module";

// Keep V8's compiled code of Spana's modules between runs (Node 22.1+; Bun has no such function).
// It must run before the CLI's own imports load, so the CLI is imported dynamically below.
// A run of one flow starts ~50 ms sooner (compiling Spana's modules took ~45 ms of each start).
try {
  (module as { enableCompileCache?: () => unknown }).enableCompileCache?.();
} catch {
  // a cache that cannot be written only costs speed
}
await import("./index.js");
