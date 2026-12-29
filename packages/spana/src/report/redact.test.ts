import { describe, it, expect } from "bun:test";
import { createRedactor, registerUrlSecrets } from "./redact.js";

describe("createRedactor", () => {
  it("redacts URL credentials", () => {
    const r = createRedactor({ redactEnv: false });
    expect(r.redact("https://myuser:s3cret@hub-cloud.browserstack.com/wd/hub")).toBe(
      "https://***@hub-cloud.browserstack.com/wd/hub",
    );
  });

  it("redacts credentials in http URLs", () => {
    const r = createRedactor({ redactEnv: false });
    expect(r.redact("http://admin:password123@localhost:4723")).toBe("http://***@localhost:4723");
  });

  it("redacts Basic auth tokens", () => {
    const r = createRedactor({ redactEnv: false });
    expect(r.redact("Authorization: Basic dXNlcjpwYXNz")).toBe("Authorization: Basic ***");
  });

  it("redacts Bearer tokens", () => {
    const r = createRedactor({ redactEnv: false });
    expect(r.redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe(
      "Authorization: Bearer ***",
    );
  });

  it("redacts values after common key names", () => {
    const r = createRedactor({ redactEnv: false });
    expect(r.redact("apiKey=abcdef1234567890")).toBe("apiKey=***");
    expect(r.redact('access_key: "ABCDEFGHIJKLMNOP"')).toBe('access_key: "***"');
    expect(r.redact("flow failed with apiKey=abcdef1234567890")).toBe(
      "flow failed with apiKey=***",
    );
  });

  it("redacts JWT key values without masking dotted public identifiers", () => {
    const r = createRedactor({ redactEnv: false });
    expect(r.redact("token=eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe("token=***");
    expect(r.redact("key=eyJhbGciOiJIUzI1NiJ9.payload.signature.")).toBe("key=***.");
    expect(r.redact("apiKey=abcdef1234567890.")).toBe("apiKey=***.");
    expect(r.redact("apiKey=abcdefghijklmno.")).toBe("apiKey=***.");
    expect(r.redact("apiKey=abcdefghijklmno")).toBe("apiKey=***");
    expect(r.redact("password=abcdefghijklmno.")).toBe("password=***.");
    expect(r.redact("password=abcdefghijklmno")).toBe("password=***");
    expect(r.redact("key: shippingAddress.")).toBe("key: shippingAddress.");
    expect(r.redact("Password validation failed")).toBe("Password validation failed");
    expect(r.redact("password validation failed")).toBe("password validation failed");
    expect(r.redact("password abcdefgh trailing")).toBe("password abcdefgh trailing");
    expect(r.redact("Password requirements")).toBe("Password ***");
    expect(r.redact("Password requirements", undefined, { consoleArgumentCount: 1 })).toBe(
      "Password ***",
    );
    expect(r.redact("password abcdefghijklmno")).toBe("password ***");
    expect(r.redact('password "abcdefghijklmno"')).toBe('password "***"');
    expect(r.redact('apiKey "abcdefghijklmno"')).toBe('apiKey "***"');
    expect(r.redact("client_secret 'abcdefghijklmnop'")).toBe("client_secret '***'");
    expect(r.redact('password "abcdefghijklmno" trailing')).toBe(
      'password "abcdefghijklmno" trailing',
    );
    expect(r.redact('expected "password" validation')).toBe('expected "password" validation');
    expect(r.redact('Expected text "Password confirmation"')).toBe(
      'Expected text "Password confirmation"',
    );
    expect(r.redact('selector: { text: "Enter password" }')).toBe(
      'selector: { text: "Enter password" }',
    );
    expect(r.redact('selector: { text: "Reset password tomorrow" }')).toBe(
      'selector: { text: "Reset password tomorrow" }',
    );
    expect(r.redact("key abcdefghijklmnop")).toBe("key abcdefghijklmnop");
    expect(r.redact("key abcdefghijklmnop", undefined, { consoleArgumentCount: 1 })).toBe(
      "key abcdefghijklmnop",
    );
    expect(r.redact('key "abcdefghijklmnop"', undefined, { consoleArgumentCount: 1 })).toBe(
      'key "abcdefghijklmnop"',
    );
    expect(r.redact('key "abcdefghijklmnop"', undefined, { consoleArgumentCount: 2 })).toBe(
      'key "***"',
    );
    expect(r.redact("password abcdefghijklmno", undefined, { consoleArgumentCount: 2 })).toBe(
      "password ***",
    );
    expect(r.redact("apiKey abcdefghijklmno", undefined, { consoleArgumentCount: 2 })).toBe(
      "apiKey ***",
    );
    expect(r.redact("key abcdefghijklmnop", undefined, { consoleArgumentCount: 2 })).toBe(
      "key ***",
    );
    expect(r.redact("token eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe("token ***");
    expect(r.redact("key eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe("key ***");
    expect(r.redact("publicKey eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe("publicKey ***");
    expect(r.redact("token eyJhbGciOiJIUzI1NiJ9.payload.signature trailing")).toBe(
      "token *** trailing",
    );
    expect(r.redact('expected "token" eyJhbGciOiJIUzI1NiJ9.payload.signature')).toBe(
      'expected "token" ***',
    );
    expect(r.redact("token=ab12cd34ef56.gh78ij90kl12.mn34op56qr78")).toBe("token=***");
    expect(r.redact("authToken=ab12cd34ef56.gh78ij90kl12.mn34op56qr78")).toBe("authToken=***");
    expect(r.redact("key: checkout.payment.submit")).toBe("key: checkout.payment.submit");
    expect(r.redact("designToken: color.background.primary")).toBe(
      "designToken: color.background.primary",
    );
    expect(r.redact("design_token: color.background.primary")).toBe(
      "design_token: color.background.primary",
    );
    expect(r.redact("borderRadiusToken: radius.button.medium")).toBe(
      "borderRadiusToken: radius.button.medium",
    );
    expect(r.redact("authThemeToken: color.background.primary")).toBe(
      "authThemeToken: color.background.primary",
    );
    expect(r.redact("private_key=ABCDEFGHIJKLMNOP")).toBe("private_key=***");
    expect(r.redact("client_secret=ABCDEFGHIJKLMNOP")).toBe("client_secret=***");
    expect(r.redact("db_password=ABCDEFGHIJKLMNOP")).toBe("db_password=***");
    expect(r.redact("oauth_token=ABCDEFGHIJKLMNOP")).toBe("oauth_token=***");
    expect(r.redact("authenticationToken=ABCDEFGHIJKLMNOP")).toBe("authenticationToken=***");
    expect(r.redact("stripeApiKey=ABCDEFGHIJKLMNOP")).toBe("stripeApiKey=***");
    expect(r.redact("stripeapikey=ABCDEFGHIJKLMNOP")).toBe("stripeapikey=***");
    expect(r.redact("publicKey=ABCDEFGHIJKLMNOP")).toBe("publicKey=ABCDEFGHIJKLMNOP");
    expect(r.redact("publickey=ABCDEFGHIJKLMNOP")).toBe("publickey=ABCDEFGHIJKLMNOP");
    expect(r.redact("public.key=ABCDEFGHIJKLMNOP")).toBe("public.key=ABCDEFGHIJKLMNOP");
    expect(r.redact("publicSecret=ABCDEFGHIJKLMNOP")).toBe("publicSecret=***");
    expect(r.redact("public_password=ABCDEFGHIJKLMNOP")).toBe("public_password=***");
    expect(r.redact("publicAuthToken=ABCDEFGHIJKLMNOP")).toBe("publicAuthToken=***");
    expect(r.redact("publicKey=eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe("publicKey=***");
    expect(r.redact("clientsecret=ABCDEFGHIJKLMNOP")).toBe("clientsecret=***");
    expect(r.redact("dbpassword=ABCDEFGHIJKLMNOP")).toBe("dbpassword=***");
    expect(r.redact("private_token=glpat-1234567890abcdef")).toBe("private_token=***");
    expect(r.redact("reset_token=ABCDEFGHIJKLMNOP")).toBe("reset_token=***");
    expect(r.redact("password_reset_token=ABCDEFGHIJKLMNOP")).toBe("password_reset_token=***");
    expect(r.redact("github_token=ghp_1234567890abcdef")).toBe("github_token=***");
    expect(r.redact("browserstack_key=ABCDEFGHIJKLMNOP")).toBe("browserstack_key=***");
    expect(r.redact("response.token=ABCDEFGHIJKLMNOP")).toBe("response.token=***");
    expect(r.redact("response.key=ABCDEFGHIJKLMNOP")).toBe("response.key=***");
    expect(r.redact("response.key: checkout.payment.submit")).toBe(
      "response.key: checkout.payment.submit",
    );
    expect(r.redact("body.token=eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe("body.token=***");
    expect(r.redact("reset_token=eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe("reset_token=***");
    expect(r.redact("design.token: color.background.primary")).toBe(
      "design.token: color.background.primary",
    );
    expect(r.redact("gridToken: layout.grid.medium")).toBe("gridToken: layout.grid.medium");
    expect(r.redact("gridtoken: layout.grid.medium")).toBe("gridtoken: layout.grid.medium");
    expect(r.redact("solidToken: border.solid.thin")).toBe("solidToken: border.solid.thin");
    expect(r.redact("fluidToken: spacing.fluid.large")).toBe("fluidToken: spacing.fluid.large");
    expect(r.redact("androidToken: color.android.primary")).toBe(
      "androidToken: color.android.primary",
    );
    expect(r.redact("theme_grid_token: layout.grid.md")).toBe("theme_grid_token: layout.grid.md");
    expect(r.redact("validToken: state.valid.success")).toBe("validToken: state.valid.success");
    expect(r.redact("fdb_key: schema.fdb.primary")).toBe("fdb_key: schema.fdb.primary");
    expect(r.redact("idToken=ABCDEFGHIJKLMNOP")).toBe("idToken=***");
    expect(r.redact("idtoken=ABCDEFGHIJKLMNOP")).toBe("idtoken=***");
    expect(r.redact("db_key=ABCDEFGHIJKLMNOP")).toBe("db_key=***");
    expect(r.redact("dbkey=ABCDEFGHIJKLMNOP")).toBe("dbkey=***");
    expect(r.redact("compattoken: compat.mode.legacy")).toBe("compattoken: compat.mode.legacy");
    expect(r.redact("client_secret=ab12cd34ef56.gh78ij90kl12.mn34op56qr78")).toBe(
      "client_secret=***",
    );
    expect(r.redact("private_key=eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe("private_key=***");
  });

  it("redacts literal secrets added via addSecret", () => {
    const r = createRedactor({ redactEnv: false });
    r.addSecret("my-super-secret-key");
    expect(r.redact("The key is my-super-secret-key here")).toBe("The key is *** here");
  });

  it("ignores short secrets in addSecret", () => {
    const r = createRedactor({ redactEnv: false });
    r.addSecret("short");
    expect(r.redact("short value")).toBe("short value");
  });

  it("redacts custom patterns", () => {
    const r = createRedactor({
      redactEnv: false,
      patterns: [/sk-[a-zA-Z0-9]{20,}/g],
    });
    expect(r.redact("key: sk-abcdefghijklmnopqrstuvwxyz")).toBe("key: ***");
  });

  it("redacts custom literal strings", () => {
    const r = createRedactor({
      redactEnv: false,
      literals: ["my-hardcoded-secret"],
    });
    expect(r.redact("url contains my-hardcoded-secret in path")).toBe("url contains *** in path");
  });

  it("returns input unchanged when disabled", () => {
    const r = createRedactor({ disabled: true });
    expect(r.redact("https://user:pass@host.com")).toBe("https://user:pass@host.com");
  });

  it("leaves non-sensitive content alone", () => {
    const r = createRedactor({ redactEnv: false });
    const msg = 'Element not found within 5000ms — selector: { testID: "login-btn" }';
    expect(r.redact(msg)).toBe(msg);
  });
});

describe("registerUrlSecrets", () => {
  it("registers username and password from URL", () => {
    const r = createRedactor({ redactEnv: false });
    registerUrlSecrets(r, "https://myuser99:xK9mP2qR@hub.browserstack.com/wd/hub");
    expect(r.redact("user is myuser99 with key xK9mP2qR")).toBe("user is *** with key ***");
  });

  it("handles URL-encoded credentials", () => {
    const r = createRedactor({ redactEnv: false });
    registerUrlSecrets(r, "https://user%40domain:p%40ss@host.com");
    expect(r.redact("login as user@domain with p@ss")).toBe("login as *** with ***");
  });

  it("handles URLs without credentials gracefully", () => {
    const r = createRedactor({ redactEnv: false });
    registerUrlSecrets(r, "http://localhost:4723");
    expect(r.redact("http://localhost:4723")).toBe("http://localhost:4723");
  });

  it("handles invalid URLs gracefully", () => {
    const r = createRedactor({ redactEnv: false });
    registerUrlSecrets(r, "not a url");
    expect(r.redact("not a url")).toBe("not a url");
  });
});
