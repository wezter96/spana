/**
 * Log masking / redaction for secrets in console and artifact output.
 *
 * Detects and masks:
 * - URL credentials (user:pass@ in appium/cloud URLs)
 * - Common secret environment variable values
 * - Bearer/Basic auth tokens
 * - Custom patterns from config
 */

const REDACTED = "***";

/** Built-in patterns that match sensitive content. */
const builtinPatterns: RegExp[] = [
  // URL credentials: https://user:pass@host or http://user:pass@host
  /(?<=\/\/)[^/:@\s]+:[^/:@\s]+(?=@)/g,
  // Authorization headers: Basic xxx or Bearer xxx (including JWTs with dots)
  /(?<=(?:Authorization|authorization)[:\s]+(?:Basic|Bearer)\s+)[A-Za-z0-9+/=_.-]+/g,
  // bs://app-id references are not secrets, but bstack access keys look like hex strings after ':'
  // JWTs after common key names: the three-part eyJ shape is credential-shaped even
  // when the key label is as ambiguous as "key".
  /(?<=(?<![A-Za-z0-9_])(?:key|token|secret|password|apiKey|api_key|accessKey|access_key|(?:auth|access|refresh|id|csrf|session|api)[_-]?token)[=:\s"']+)eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gi,
  // Dotted opaque values after high-confidence secret labels. Plain "key" is excluded
  // so public identifiers such as checkout.payment.submit remain assertable.
  /(?<=(?<![A-Za-z0-9_])(?:token|secret|password|apiKey|api_key|accessKey|access_key|(?:auth|access|refresh|id|csrf|session|api)[_-]?token)[=:\s"']+)(?=[A-Za-z0-9+/=_.-]{16,})[A-Za-z0-9+/=_.-]*\.[A-Za-z0-9+/=_.-]+/gi,
  // Generic API key patterns: long hex/base64 strings following common key names.
  // A trailing dot means this is a dotted value handled by the narrower rules above.
  /(?<=(?<![A-Za-z0-9_])(?:key|token|secret|password|apiKey|api_key|accessKey|access_key|(?:auth|access|refresh|id|csrf|session|api)[_-]?token)[=:\s"']+)[A-Za-z0-9+/=_-]{16,}(?![A-Za-z0-9+/=_.-])/gi,
];

/** Environment variable name patterns that indicate secrets. */
const secretEnvPatterns = [
  /key$/i,
  /secret$/i,
  /token$/i,
  /password$/i,
  /^(?:BS|BROWSERSTACK)_/i,
  /^(?:SAUCE)_/i,
  /^(?:APPIUM)_.*(?:KEY|SECRET|TOKEN|PASSWORD)/i,
];

export interface RedactorConfig {
  /** Additional regex patterns to redact. */
  patterns?: RegExp[];
  /** Additional literal strings to redact (e.g., specific API keys). */
  literals?: string[];
  /** Whether to auto-detect secrets from environment variables. Default: true. */
  redactEnv?: boolean;
  /** Disable redaction entirely. Default: false. */
  disabled?: boolean;
}

export interface Redactor {
  /** Redact sensitive content from a string. */
  redact(input: string, mode?: "literals" | "url"): string;
  /** Register an additional literal secret to redact. Set force to skip length check. */
  addSecret(secret: string, force?: boolean): void;
}

export function createRedactor(config?: RedactorConfig): Redactor {
  if (config?.disabled) {
    return { redact: (input) => input, addSecret: () => {} };
  }

  const literalSecrets = new Set<string>(config?.literals ?? []);
  const customPatterns = config?.patterns ?? [];

  // Auto-detect secrets from environment variables
  if (config?.redactEnv !== false) {
    for (const [name, value] of Object.entries(process.env)) {
      if (!value || value.length < 8) continue;
      if (secretEnvPatterns.some((p) => p.test(name))) {
        literalSecrets.add(value);
      }
    }
  }

  function redact(input: string, mode?: "literals" | "url"): string {
    let result = input;

    // Redact literal secrets (longest first to avoid partial matches)
    const sorted = [...literalSecrets].toSorted((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (result.includes(secret)) {
        result = result.replaceAll(secret, REDACTED);
      }
    }

    if (mode === "literals") return result;

    // Recorded links are executable inputs. Match whole parameter names so public
    // identifiers like productKey survive while credentials stay out of the export.
    if (mode === "url") {
      return result
        .replaceAll(/(?<=\/\/)[^/?#\s@]+(?=@)/g, REDACTED)
        .replaceAll(
          /([?&#](?:key|(?:api|access|auth|session|recovery|(?:password[_-]?)?reset)[_-]?key|(?:[\w-]*token|[\w-]*secret|password))=)[^&#]*/gi,
          "$1" + REDACTED,
        );
    }

    // Apply built-in patterns
    for (const pattern of builtinPatterns) {
      // Reset lastIndex for global regexes
      pattern.lastIndex = 0;
      result = result.replace(pattern, REDACTED);
    }

    // Apply custom patterns
    for (const pattern of customPatterns) {
      pattern.lastIndex = 0;
      result = result.replace(pattern, REDACTED);
    }

    return result;
  }

  return {
    redact,
    addSecret(secret: string, force?: boolean) {
      if (force || secret.length >= 8) {
        literalSecrets.add(secret);
      }
    },
  };
}

/** Extract credentials from an Appium URL and register them for redaction. */
export function registerUrlSecrets(redactor: Redactor, url: string): void {
  try {
    const parsed = new URL(url);
    // URL credentials are always sensitive regardless of length
    if (parsed.username) redactor.addSecret(decodeURIComponent(parsed.username), true);
    if (parsed.password) redactor.addSecret(decodeURIComponent(parsed.password), true);
  } catch {
    // Not a valid URL — nothing to redact
  }
}

/** Shared by secret() and browser event handlers, which run outside the flow context. */
export const browserRedactor = createRedactor();
