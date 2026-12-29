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
  "xsrf",
  "session",
  "api",
  "bearer",
  "jwt",
  "private",
  "secret",
  "reset",
  "recovery",
  "verification",
  "verify",
  "invite",
  "magic",
  "client",
  "service",
  "user",
  "app",
  "bot",
  "webhook",
  "device",
  "push",
  "signing",
  "sso",
  "oidc",
  "saml",
  "github",
  "gitlab",
  "slack",
  "npm",
  "personal",
  "pat",
  "mfa",
  "totp",
  "otp",
  "security",
  "login",
  "signup",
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
  "browserstack",
  "sauce",
  "stripe",
  "deploy",
  "kms",
  "gpg",
  "pgp",
  "tls",
  "ssl",
  "hmac",
  "jwt",
  "refresh",
  "csrf",
  "xsrf",
]);
const NON_SECRET_TOKEN_PARENTS = new Set([
  "design",
  "theme",
  "style",
  "color",
  "font",
  "spacing",
  "radius",
  "border",
  "layout",
  "typography",
  "shadow",
  "elevation",
  "opacity",
  "motion",
  "surface",
  "icon",
  "grid",
  "size",
  "breakpoint",
  "zindex",
  "duration",
  "easing",
]);

function keyLabelWords(key: string): string[] {
  return key
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll(/[._-]+/g, " ")
    .toLowerCase()
    .split(" ")
    .filter((word) => word.length > 0);
}

function parseKeyLabel(key: string): { leafWords: string[]; parentLastWord: string | undefined } {
  const dotIndex = key.lastIndexOf(".");
  if (dotIndex < 0) {
    return { leafWords: keyLabelWords(key), parentLastWord: undefined };
  }
  const parentWords = keyLabelWords(key.slice(0, dotIndex));
  return {
    leafWords: keyLabelWords(key.slice(dotIndex + 1)),
    parentLastWord: parentWords.at(-1),
  };
}

function hasCredentialSuffix(normalized: string, finalWord: string | undefined): boolean {
  if (
    finalWord === "key" ||
    finalWord === "token" ||
    finalWord === "secret" ||
    finalWord === "password"
  ) {
    return true;
  }
  return (
    normalized.endsWith("key") ||
    normalized.endsWith("token") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("password")
  );
}

function isPublicKeyLabel(
  leafWords: readonly string[],
  normalized: string,
  finalWord: string | undefined,
  parentLastWord: string | undefined,
): boolean {
  if (normalized.startsWith("public") && normalized.endsWith("key")) return true;
  return (
    finalWord === "key" &&
    (leafWords[0] === "public" || (leafWords.length === 1 && parentLastWord === "public"))
  );
}

function hasEmbeddedCredentialQualifier(
  normalized: string,
  suffix: "token" | "key",
  qualifiers: ReadonlySet<string>,
): boolean {
  if (!normalized.endsWith(suffix)) return false;
  const prefix = normalized.slice(0, -suffix.length);
  for (const qualifier of qualifiers) {
    if (prefix === qualifier) return true;
    // Require >= 4 chars (or "api") for suffix matching so short words like "id"/"db"
    // do not turn single-word labels such as gridtoken or fdbkey into false positives.
    if ((qualifier === "api" || qualifier.length >= 4) && prefix.endsWith(qualifier)) return true;
  }
  return false;
}

type CredentialLabelConfidence = "none" | "generic" | "high";

function credentialKeyLabelConfidence(
  leafWords: readonly string[],
  normalized: string,
  finalWord: string | undefined,
  parentLastWord: string | undefined,
): CredentialLabelConfidence {
  // Public keys are not secret merely because they are keys,
  // but publicSecret / publicPassword / publicAuthToken must still redact.
  if (isPublicKeyLabel(leafWords, normalized, finalWord, parentLastWord)) {
    return "none";
  }
  // Labels ending in secret/password are credential-shaped even when qualified
  // (`client_secret`, `db_password`, `clientsecret`); token/key need a credential
  // qualifier so public design tokens and object keys do not become false positives.
  if (
    finalWord === "secret" ||
    finalWord === "password" ||
    normalized.endsWith("secret") ||
    normalized.endsWith("password")
  ) {
    return "high";
  }
  if (EXACT_CREDENTIAL_LABELS.has(normalized)) {
    if (
      normalized === "token" &&
      parentLastWord !== undefined &&
      NON_SECRET_TOKEN_PARENTS.has(parentLastWord)
    ) {
      return "none";
    }
    return normalized === "key" || normalized === "token" ? "generic" : "high";
  }
  if (leafWords.length > 1) {
    const qualifier = leafWords.at(-2);
    if (qualifier === undefined) return "none";
    return (finalWord === "token" && CREDENTIAL_TOKEN_QUALIFIERS.has(qualifier)) ||
      (finalWord === "key" && CREDENTIAL_KEY_QUALIFIERS.has(qualifier))
      ? "high"
      : "none";
  }
  return hasEmbeddedCredentialQualifier(normalized, "token", CREDENTIAL_TOKEN_QUALIFIERS) ||
    hasEmbeddedCredentialQualifier(normalized, "key", CREDENTIAL_KEY_QUALIFIERS)
    ? "high"
    : "none";
}

function matchAt(pattern: RegExp, input: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(input)?.[0];
}

function redactKeyValueSecrets(input: string, consoleArgumentCount?: number): string {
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
    if (rawValue && value && value.length >= 8) {
      const { leafWords, parentLastWord } = parseKeyLabel(key);
      const normalized = leafWords.join("");
      const finalWord = leafWords.at(-1);
      const confidence = credentialKeyLabelConfidence(
        leafWords,
        normalized,
        finalWord,
        parentLastWord,
      );
      const longEnough = confidence === "high" ? value.length >= 8 : value.length >= 16;
      const explicitKeyValueDelimiter = separator !== undefined && /[=:]/.test(separator);
      const quoteAfterSpace =
        separator !== undefined && !explicitKeyValueDelimiter && /^\s+["']$/.test(separator)
          ? separator.at(-1)
          : undefined;
      const whitespaceSeparator =
        separator !== undefined &&
        !explicitKeyValueDelimiter &&
        (/^\s+$/.test(separator) || quoteAfterSpace !== undefined);
      const trailingAfterValue = input.slice(valueStart + rawValue.length);
      const isTerminalValue =
        trailingAfterValue.trim().length === 0 ||
        (quoteAfterSpace !== undefined &&
          trailingAfterValue.startsWith(quoteAfterSpace) &&
          trailingAfterValue.slice(1).trim().length === 0);
      // Console drivers flatten separate arguments with spaces. Multi-argument entries may
      // treat a terminal whitespace-delimited token as key/value. Single/unknown-arity strings
      // get the same treatment only for high-confidence credential labels: this can mask prose
      // such as "Password requirements", but failing closed is preferable to artifact leakage.
      const terminalSpaceDelimitedValue =
        whitespaceSeparator &&
        isTerminalValue &&
        ((consoleArgumentCount !== undefined && consoleArgumentCount > 1) || confidence === "high");
      const keyValueDelimiter = explicitKeyValueDelimiter || terminalSpaceDelimitedValue;
      // JWT-shaped values after a credential-suffixed label are never prose, so keep masking
      // them regardless of delimiter or trailing text (preserving #51 behavior).
      const shouldRedact = JWT_SHAPE.test(value)
        ? hasCredentialSuffix(normalized, finalWord)
        : keyValueDelimiter &&
          confidence !== "none" &&
          longEnough &&
          (!value.includes(".") || normalized !== "key");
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

interface RedactOptions {
  /** Argument count of a browser console call when `input` is its flattened text. */
  consoleArgumentCount?: number;
}

export interface Redactor {
  /** Redact sensitive content from a string. */
  redact(input: string, mode?: "literals" | "url", options?: RedactOptions): string;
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

  function redact(input: string, mode?: "literals" | "url", options?: RedactOptions): string {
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
    result = redactKeyValueSecrets(result, options?.consoleArgumentCount);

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
