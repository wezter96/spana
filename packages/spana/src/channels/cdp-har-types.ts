export interface CdpHarOptions {
  /** `"embed"` (default) stores response bodies via `Network.getResponseBody`; `"omit"` skips them. */
  content?: "embed" | "omit";
  /** Record only matching request URLs: RegExp, glob (`*`, `**`) or substring. */
  urlFilter?: string | RegExp;
  /** Header names (any case) whose values become `[REDACTED]`; `cookie`/`set-cookie` also redact the cookie lists. */
  redactHeaders?: readonly string[];
  /** Embedded bodies are cut to this many decoded bytes. Default: 256 KB. */
  maxBodyBytes?: number;
}
