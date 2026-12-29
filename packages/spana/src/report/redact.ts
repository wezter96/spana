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

const KEY_TOKEN_PATTERN = /[A-Za-z][A-Za-z0-9_.-]*/g;
const KEY_SEPARATOR_CHARS = /[=:\s"']+/y;
const KEY_VALUE_CHARS = /[A-Za-z0-9+/=_.-]+/y;
const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const EXACT_CREDENTIAL_LABELS = new Set([
  "key",
  "token",
  "secret",
  "password",
  "apikey",
  "accesskey",
]);
const CREDENTIAL_TOKEN_QUALIFIERS = new Set([
  "auth",
  "authentication",
  "authorization",
  "oauth",
  "access",
  "refresh",
  "id",
  "csrf",
  "session",
  "api",
  "bearer",
  "jwt",
]);
const CREDENTIAL_KEY_QUALIFIERS = new Set([
  "api",
  "access",
  "auth",
  "authentication",
  "authorization",
  "session",
  "private",
  "secret",
  "signing",
  "master",
  "encryption",
  "recovery",
  "reset",
  "client",
  "oauth",
  "ssh",
  "database",
  "db",
]);

function normalizeKeyLabel(key: string): string {
  return key.toLowerCase().replaceAll(/[._-]/g, "");
}

function keyLabelWords(key: string): string[] {
  return key
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll(/[._-]+/g, " ")
    .toLowerCase()
    .split(" ")
    .filter((word) => word.length > 0);
}

function hasEmbeddedCredentialQualifier(
  normalized: string,
  suffix: "token" | "key",
  qualifiers: ReadonlySet<string>,
): boolean {
  if (!normalized.endsWith(suffix)) return false;
  const prefix = normalized.slice(0, -suffix.length);
  for (const qualifier of qualifiers) {
    if (prefix === qualifier || prefix.endsWith(qualifier)) return true;
  }
  return false;
}

function isCredentialKeyLabel(key: string): boolean {
  const words = keyLabelWords(key);
  const normalized = words.join("");
  // Public keys are not secret merely because they are keys.
  if (words[0] === "public" || (normalized.startsWith("public") && normalized.endsWith("key"))) {
    return false;
  }
  if (EXACT_CREDENTIAL_LABELS.has(normalized)) return true;
  // Labels ending in secret/password are credential-shaped even when qualified
  // (`client_secret`, `db_password`); token/key need a credential qualifier so
  // public design tokens and object keys do not become false positives.
  const finalWord = words.at(-1);
  if (finalWord === "secret" || finalWord === "password") return true;
  const qualifiers = words.slice(0, -1);
  const qualifier = qualifiers.at(-1);
  return (
    (finalWord === "token" &&
      qualifier !== undefined &&
      CREDENTIAL_TOKEN_QUALIFIERS.has(qualifier)) ||
    (finalWord === "key" && qualifier !== undefined && CREDENTIAL_KEY_QUALIFIERS.has(qualifier)) ||
    hasEmbeddedCredentialQualifier(normalized, "token", CREDENTIAL_TOKEN_QUALIFIERS) ||
    hasEmbeddedCredentialQualifier(normalized, "key", CREDENTIAL_KEY_QUALIFIERS)
  );
}

function matchAt(pattern: RegExp, input: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(input)?.[0];
}

function redactKeyValueSecrets(input: string): string {
  KEY_TOKEN_PATTERN.lastIndex = 0;
  let output = "";
  let cursor = 0;

  for (let match = KEY_TOKEN_PATTERN.exec(input); match !== null;) {
    const key = match[0];
    const separatorStart = match.index + key.length;
    const separator = matchAt(KEY_SEPARATOR_CHARS, input, separatorStart);
    const valueStart = separatorStart + (separator?.length ?? 0);
    const rawValue =
      separator === undefined ? undefined : matchAt(KEY_VALUE_CHARS, input, valueStart);
    const value = rawValue?.replace(/\.+$/, "");
    if (rawValue && value && value.length >= 8 && isCredentialKeyLabel(key)) {
      const normalized = normalizeKeyLabel(key);
      const dotted = value.includes(".");
      const shouldRedact =
        JWT_SHAPE.test(value) || (rawValue.length >= 16 && (!dotted || normalized !== "key"));
      if (shouldRedact) {
        const valueEnd = valueStart + value.length;
        output += `${input.slice(cursor, valueStart)}${REDACTED}`;
        cursor = valueEnd;
        KEY_TOKEN_PATTERN.lastIndex = valueEnd;
      }
    }
    match = KEY_TOKEN_PATTERN.exec(input);
  }

  return output + input.slice(cursor);
}

/** Built-in patterns that match sensitive content. */
const builtinPatterns: RegExp[] = [
  // URL credentials: https://user:pass@host or http://user:pass@host
  /(?<=\/\/)[^/:@\s]+:[^/:@\s]+(?=@)/g,
  // Authorization headers: Basic xxx or Bearer xxx (including JWTs with dots)
  /(?<=(?:Authorization|authorization)[:\s]+(?:Basic|Bearer)\s+)[A-Za-z0-9+/=_.-]+/g,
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
    result = redactKeyValueSecrets(result);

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
