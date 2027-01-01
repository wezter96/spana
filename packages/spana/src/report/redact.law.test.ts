import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { createRedactor, registerUrlSecrets } from "./redact.js";

const LONG_SECRET = "abcdefgh12345678";
const redactor = () => createRedactor({ redactEnv: false });
const pairs = (value: string): [string, string][] =>
  value.split("|").map((entry) => {
    const separator = entry.indexOf(":");
    return [entry.slice(0, separator), entry.slice(separator + 1)];
  });

const TOKEN_QUALIFIERS =
  "auth authentication authorization oauth access refresh id csrf xsrf session api bearer jwt private secret reset recovery verification verify invite magic client service user app bot webhook device push signing sso oidc saml github gitlab slack npm personal pat mfa totp otp security login signup".split(
    " ",
  );
const KEY_QUALIFIERS =
  "api access auth authentication authorization session private secret signing master encryption recovery reset client oauth ssh database db browserstack sauce stripe deploy kms gpg pgp tls ssl hmac jwt refresh csrf xsrf".split(
    " ",
  );
const PUBLIC_TOKEN_PARENTS =
  "design theme style color font spacing radius border layout typography shadow elevation opacity motion surface icon grid size breakpoint zindex duration easing".split(
    " ",
  );

describe("redaction credential-label laws", () => {
  test("every credential token qualifier is secret in snake/camel/embedded forms", () => {
    const r = redactor();
    for (const qualifier of TOKEN_QUALIFIERS) {
      const input = `${qualifier}_token=${LONG_SECRET}`;
      expect(r.redact(input)).toBe(`${qualifier}_token=***`);
    }
    for (const label of "OAuthToken OIDCAuthToken URLSigningKey stripeApiKey publicAuthToken passwordResetToken".split(
      " ",
    )) {
      expect(r.redact(`${label}=${LONG_SECRET}`)).toBe(`${label}=***`);
    }
  });

  test("every credential key qualifier is secret, including database and cryptographic keys", () => {
    const r = redactor();
    for (const qualifier of KEY_QUALIFIERS) {
      const input = `${qualifier}_key=${LONG_SECRET}`;
      expect(r.redact(input)).toBe(`${qualifier}_key=***`);
    }
  });

  test("every public design-token parent stays public for dotted object values", () => {
    const r = redactor();
    for (const parent of PUBLIC_TOKEN_PARENTS) {
      const input = `${parent}.token: color.background.primary`;
      expect(r.redact(input)).toBe(input);
    }
  });

  test("exact credential labels obey their high/generic length boundaries", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 24 }), (length) => {
        const r = redactor();
        const value = "a".repeat(length);
        for (const label of ["password", "secret", "apiKey", "access_key"]) {
          const input = `${label}=${value}`;
          expect(r.redact(input)).toBe(length >= 8 ? `${label}=***` : input);
        }
        for (const label of ["key", "token"]) {
          const input = `${label}=${value}`;
          expect(r.redact(input)).toBe(length >= 16 ? `${label}=***` : input);
        }
      }),
    );
  });

  test("JWT detection is anchored while malformed short JWT lookalikes stay prose", () => {
    const r = redactor();
    expect(r.redact("token=xeyJx.a.b")).toBe("token=xeyJx.a.b");
    expect(r.redact("token=eyJx.a.b.c")).toBe("token=eyJx.a.b.c");
  });

  test("all trailing full stops are outside the redacted value", () => {
    const r = redactor();
    expect(r.redact("apiKey=abcdefghijklmno...")).toBe("apiKey=***...");
    expect(r.redact("password=abcdefgh...")).toBe("password=***...");
  });

  test("terminal whitespace-delimited generic keys require console arity above one", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5 }), (count) => {
        const input = "key abcdefghijklmnop";
        const out = redactor().redact(input, undefined, { consoleArgumentCount: count });
        expect(out).toBe(count > 1 ? "key ***" : input);
      }),
    );
    expect(redactor().redact('password  "abcdefgh"')).toBe('password  "***"');
    expect(redactor().redact('password "abcdefgh"   ')).toBe('password "***"   ');
    expect(redactor().redact("password abcdefgh   ")).toBe("password ***   ");
    expect(redactor().redact("password  abcdefgh")).toBe("password  ***");
    expect(redactor().redact('password " abcdefgh')).toBe('password " abcdefgh');
    expect(redactor().redact('password  "abcdefgh!')).toBe('password  "abcdefgh!');
    expect(redactor().redact('password" "abcdefgh')).toBe('password" "abcdefgh');
    expect(redactor().redact("password=........")).toBe("password=........");
  });

  test("credential suffixes admit short JWTs only for exact secret words", () => {
    const r = redactor();
    for (const label of "key token secret password xkey xtoken xsecret xpassword".split(" ")) {
      expect(r.redact(`${label}=eyJx.a.b`)).toBe(`${label}=***`);
    }
    for (const label of "design xkeys publicValue".split(" ")) {
      const input = `${label}=eyJx.a.b`;
      expect(r.redact(input)).toBe(input);
    }
    for (const label of "auth_token_ xapikey user_db_key theme.key auth.token public.token public.apiKey".split(
      " ",
    )) {
      expect(r.redact(`${label}=${LONG_SECRET}`)).toBe(`${label}=***`);
    }
    expect(r.redact("xauthkey=abcdefgh")).toBe("xauthkey=***");
    expect(r.redact(`publicSigningKey=${LONG_SECRET}`)).toBe(`publicSigningKey=${LONG_SECRET}`);
    expect(r.redact(`xauthxyz=${LONG_SECRET}`)).toBe(`xauthxyz=${LONG_SECRET}`);
    expect(r.redact(`bearer_key=${LONG_SECRET}`)).toBe(`bearer_key=${LONG_SECRET}`);
    expect(r.redact(`master_token=${LONG_SECRET}`)).toBe(`master_token=${LONG_SECRET}`);
  });
});

describe("redaction literal, environment, and custom-pattern laws", () => {
  test("literal secrets use exact length boundaries, force, and longest-first ordering", () => {
    const boundary = redactor();
    boundary.addSecret("abcdefg");
    boundary.addSecret("abcdefgh");
    expect(boundary.redact("abcdefg abcdefgh")).toBe("abcdefg ***");

    const forced = redactor();
    forced.addSecret("abc", true);
    expect(forced.redact("abc abc")).toBe("*** ***");

    const overlapping = redactor();
    overlapping.addSecret("abcdefgh");
    overlapping.addSecret("abcdefgh12");
    expect(overlapping.redact("x abcdefgh12 y")).toBe("x *** y");
  });

  test("empty configured literals never explode into every character boundary", () => {
    const r = createRedactor({ redactEnv: false, literals: [""] });
    r.addSecret("", true);
    expect(r.redact("abc")).toBe("abc");
  });

  test("absent literals do not invent secrets and environment redaction can be disabled", () => {
    process.env.SPANA_LAW_DISABLED_SECRET = "disabledsecret";
    try {
      expect(redactor().redact("Stryker was here")).toBe("Stryker was here");
      const disabled = createRedactor({ redactEnv: false });
      expect(disabled.redact("disabledsecret")).toBe("disabledsecret");
    } finally {
      delete process.env.SPANA_LAW_DISABLED_SECRET;
    }
  });

  test("custom patterns are the only thing that redacts a non-credential label and are reset between calls", () => {
    const r = createRedactor({ redactEnv: false, patterns: [/sk-[a-z0-9]{8,}/g] });
    const input = "pattern sk-abcdefgh123";
    expect(r.redact(input)).toBe("pattern ***");
    expect(r.redact(input)).toBe("pattern ***");
  });

  test("secret-like environment values are detected only at credential suffixes", () => {
    const entries = pairs(
      "SPANA_LAW_API_KEY:envkey123|SPANA_LAW_SECRET:envsecret|SPANA_LAW_TOKEN:envtoken|SPANA_LAW_PASSWORD:envpass1|BS_LAW_USER:browserst|SAUCE_LAW_KEY:saucekey|APPIUM_LAW_TOKEN:appiumtok",
    );
    const controlled = [
      ...entries.map(([name]) => name),
      ..."SPANA_LAW_KEYSTONE SPANA_LAW_TOKENS SECRET_SPANA_LAW PASSWORD_SPANA_LAW XBS_LAW_USER XSAUCE_LAW_USER APPIUM_LAWSECRET_VALUE XAPPIUM_LAWSECRET_VALUE SPANA_LAW_SHORT_KEY".split(
        " ",
      ),
    ];
    try {
      for (const [name, value] of entries) process.env[name] = value;
      for (const [name, value] of pairs(
        "SPANA_LAW_KEYSTONE:notkeysecret|SPANA_LAW_TOKENS:nottokensecret|SECRET_SPANA_LAW:secretprefix|PASSWORD_SPANA_LAW:passwordprefix|XBS_LAW_USER:xbrowsernegative|XSAUCE_LAW_USER:xsaucenegative|APPIUM_LAWSECRET_VALUE:appiumsecret|XAPPIUM_LAWSECRET_VALUE:xappiumnegative|SPANA_LAW_SHORT_KEY:short12",
      )) {
        process.env[name] = value;
      }
      const r = createRedactor();
      for (const [, value] of entries) expect(r.redact(`value ${value}`)).toBe("value ***");
      for (const value of "notkeysecret nottokensecret secretprefix passwordprefix xbrowsernegative xsaucenegative xappiumnegative short12".split(
        " ",
      )) {
        expect(r.redact(`value ${value}`)).toBe(`value ${value}`);
      }
      expect(r.redact("value appiumsecret")).toBe("value ***");
    } finally {
      for (const name of controlled) delete process.env[name];
    }
  });
});

describe("URL and header redaction laws", () => {
  test("URL mode redacts credential parameters but preserves public identifiers and parameter names", () => {
    const r = redactor();
    for (const param of "key apikey access-key auth_key sessionkey recovery_key resetkey passwordresetkey password-reset-key secret client-secret x_secret password".split(
      " ",
    )) {
      const input = `https://example.com/x?${param}=abc`;
      expect(r.redact(input, "url")).toBe(`https://example.com/x?${param}=***`);
    }
    const cases = [
      ["https://example.com/x?token=abc#frag", "https://example.com/x?token=***#frag"],
      [
        "https://example.com/x?productKey=abc&monkey=abc&theme_token=abc",
        "https://example.com/x?productKey=abc&monkey=abc&theme_token=***",
      ],
      [
        "https://user:pass@example.com/x?token=abc&productKey=public",
        "https://***@example.com/x?token=***&productKey=public",
      ],
    ] as const;
    for (const [input, expected] of cases) expect(r.redact(input, "url")).toBe(expected);
  });

  test("URL credential values stop before the next parameter or fragment", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9]{1,24}$/), (value) => {
        const input = `https://example.com/?token=${value}&next=1#frag`;
        expect(redactor().redact(input, "url")).toBe("https://example.com/?token=***&next=1#frag");
      }),
    );
  });

  test("literals mode does not apply URL or key-value pattern redaction", () => {
    const r = createRedactor({ redactEnv: false, literals: ["literal-secret"] });
    const input = "https://user:pass@example.com token=eyJx.a.b literal-secret";
    expect(r.redact(input, "literals")).toBe("https://user:pass@example.com token=eyJx.a.b ***");
  });

  test("authorization headers redact Basic and Bearer values case-insensitively", () => {
    const r = redactor();
    expect(r.redact("authorization: bearer abcdef123456")).toBe("authorization: bearer ***");
    expect(r.redact("AUTHORIZATION: Bearer abcdef123456")).toBe("AUTHORIZATION: Bearer ***");
    expect(r.redact("Authorization bearer abcdef123456")).toBe("Authorization bearer ***");
    expect(r.redact("Authorization: basic abcdef123456")).toBe("Authorization: basic ***");
    expect(r.redact("Authorization: Bearer  abcdef123456")).toBe("Authorization: Bearer  ***");
  });

  test("multiple URL credential pairs are all masked without masking credential-free URLs", () => {
    const r = redactor();
    expect(r.redact("https://u:p@a.test http://x:y@b.test https://c.test")).toBe(
      "https://***@a.test http://***@b.test https://c.test",
    );
  });
});

describe("redaction invariant laws", () => {
  const fragment = fc.constantFrom(
    ..."Element not found login button 5000ms color.background.primary".split(" "),
  );

  test("ordinary diagnostic prose without credential labels is unchanged", () => {
    fc.assert(
      fc.property(fc.array(fragment, { minLength: 1, maxLength: 8 }), (parts) => {
        const input = parts.join(" ");
        expect(redactor().redact(input)).toBe(input);
      }),
    );
  });

  test("redaction is idempotent across mixed prose, URLs, headers, keys, and literals", () => {
    const r = createRedactor({ redactEnv: false, literals: ["literal-secret"] });
    const pieces = fc.constantFrom(
      ..."plain text|password=abcdefgh|key=abcdefghijklmnop|https://user:pass@example.com|Authorization: Bearer abcdef123456|literal-secret|design.token: color.background.primary".split(
        "|",
      ),
    );
    fc.assert(
      fc.property(fc.array(pieces, { maxLength: 8 }), (parts) => {
        const once = r.redact(parts.join(" "));
        expect(r.redact(once)).toBe(once);
      }),
    );
  });

  test("malformed percent escapes fall back to raw credentials and valid escapes register both forms", () => {
    const r = redactor();
    registerUrlSecrets(r, "https://u%zz:p%20x@example.com");
    expect(r.redact("u%zz p%20x p x")).toBe("*** *** ***");
  });

  test("short URL credentials are force-registered literally", () => {
    const r = redactor();
    registerUrlSecrets(r, "https://u:p@example.com");
    expect(r.redact("u p")).toBe("*** ***");
  });
});
