/** `spana test` replay-cache flags. */
export interface ReplayCacheFlags {
  /** `--strict-cache`: replay only, never call the model, never write. */
  strictCache?: boolean;
  /** `--no-cache`: ignore recordings and run live (still records after verification). */
  noCache?: boolean;
  /** `--cache-dir <path>`: replay cache directory (default `.spana/cache`). */
  cacheDir?: string;
}

/**
 * Read one replay-cache flag at `arg` into `flags`. Returns how many arguments it used (0 when
 * `arg` is not one of them), so the caller can skip a consumed `--cache-dir` value.
 */
export function readReplayCacheFlag(
  arg: string,
  next: string | undefined,
  flags: ReplayCacheFlags,
): number {
  if (arg === "--strict-cache") {
    flags.strictCache = true;
    return 1;
  }
  if (arg === "--no-cache") {
    flags.noCache = true;
    return 1;
  }
  if (arg === "--cache-dir" && next !== undefined) {
    // Consume the value even when empty so it never leaks into positional
    // arguments, but keep any earlier directory: downstream treats an empty
    // directory as unset, so storing it would silently discard a valid one.
    if (next) flags.cacheDir = next;
    return 2;
  }
  return 0;
}
