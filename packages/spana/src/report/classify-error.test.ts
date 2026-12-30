import { describe, it, expect } from "bun:test";
import {
  AppCrashedError,
  AppNotInstalledError,
  ConfigError,
  DeviceDisconnectedError,
  DriverError,
  ElementNotFoundError,
  TextMismatchError,
  WaitTimeoutError,
} from "../errors.js";
import { classifyError } from "./classify-error.js";

describe("classifyError", () => {
  it("classifies ElementNotFoundError by tag", () => {
    const error = new ElementNotFoundError({
      message: "not found",
      selector: { testID: "login-btn" },
      timeoutMs: 5000,
    });
    const result = classifyError(error);
    expect(result.category).toBe("element-not-found");
    expect(result.suggestion).toContain('testID="login-btn"');
    expect(result.suggestion).toContain("spana selectors");
  });

  it("classifies WaitTimeoutError by tag", () => {
    const error = new WaitTimeoutError({
      message: "wait timeout",
      selector: { text: "Welcome" },
      timeoutMs: 3000,
    });
    const result = classifyError(error);
    expect(result.category).toBe("element-not-found");
    expect(result.suggestion).toContain('text="Welcome"');
  });

  it("classifies TextMismatchError by tag", () => {
    const error = new TextMismatchError({
      message: "mismatch",
      expected: "Hello",
      actual: "Goodbye",
      selector: { testID: "title" },
    });
    const result = classifyError(error);
    expect(result.category).toBe("text-mismatch");
    expect(result.suggestion).toContain('"Hello"');
    expect(result.suggestion).toContain('"Goodbye"');
  });

  it("classifies DeviceDisconnectedError by tag", () => {
    const error = new DeviceDisconnectedError({
      message: "lost",
      deviceId: "emulator-5554",
    });
    const result = classifyError(error);
    expect(result.category).toBe("device-disconnected");
    expect(result.suggestion).toContain("emulator-5554");
  });

  it("classifies AppCrashedError by tag", () => {
    const error = new AppCrashedError({
      message: "crash",
      appId: "com.example.app",
    });
    const result = classifyError(error);
    expect(result.category).toBe("app-crashed");
    expect(result.suggestion).toContain("com.example.app");
  });

  it("classifies a crashed page renderer as app-crashed, even inside a DriverError", () => {
    const error = new DriverError({
      message: "Page crashed: the browser's renderer process for this page died (Target crashed)",
    });
    const result = classifyError(error);
    expect(result.category).toBe("app-crashed");
    expect(result.suggestion).toContain("renderer process");
  });

  it("classifies AppNotInstalledError by tag", () => {
    const error = new AppNotInstalledError({
      message: "not installed",
      appId: "com.example.app",
    });
    const result = classifyError(error);
    expect(result.category).toBe("app-not-installed");
    expect(result.suggestion).toContain("com.example.app");
  });

  it("classifies DriverError by tag", () => {
    const error = new DriverError({
      message: "driver fail",
      command: "tap",
    });
    const result = classifyError(error);
    expect(result.category).toBe("driver-error");
    expect(result.suggestion).toContain('"tap"');
  });

  it("adds scroll-specific guidance for scrollUntilVisible failures", () => {
    const error = new ElementNotFoundError({
      message:
        'Element not found after 5 scroll(s) toward down — selector: testID: "playground-sentinel"',
      selector: { testID: "playground-sentinel" },
      timeoutMs: 5000,
    });
    const result = classifyError(error);
    expect(result.category).toBe("element-not-found");
    expect(result.suggestion).toContain("stayed off-screen while scrolling");
    expect(result.suggestion).toContain("maxScrolls");
  });

  it("adds back-navigation guidance for backUntilVisible failures", () => {
    const error = new ElementNotFoundError({
      message:
        'Element not found after 2 back action(s) — selector: testID: "home-title". If this screen uses an in-app close or back control, tap that element instead of relying on system back.',
      selector: { testID: "home-title" },
      timeoutMs: 5000,
    });
    const result = classifyError(error);
    expect(result.category).toBe("element-not-found");
    expect(result.suggestion).toContain("navigating back");
    expect(result.suggestion).toContain("maxBacks");
  });

  it("adds keyboard dismissal guidance for DriverError messages", () => {
    const error = new DriverError({
      message:
        'dismissKeyboard() failed with strategy "auto" on android. hideKeyboard(): nope. back(): nope.',
    });
    const result = classifyError(error);
    expect(result.category).toBe("driver-error");
    expect(result.suggestion).toContain("Keyboard dismissal failed");
    expect(result.suggestion).toContain('strategy: "back"');
  });

  it("classifies ConfigError by tag", () => {
    const error = new ConfigError({ message: "bad config" });
    const result = classifyError(error);
    expect(result.category).toBe("config-error");
    expect(result.suggestion).toContain("validate-config");
  });

  it("falls back to heuristic for timeout messages", () => {
    const result = classifyError(new Error("Operation timed out after 5000ms"));
    expect(result.category).toBe("timeout");
    expect(result.suggestion).toContain("waitTimeout");
  });

  it("falls back to heuristic for not found messages", () => {
    const result = classifyError(new Error("Element not found"));
    expect(result.category).toBe("element-not-found");
    expect(result.suggestion).toContain("spana selectors");
  });

  it("falls back to heuristic for connection errors", () => {
    const result = classifyError(new Error("ECONNREFUSED 127.0.0.1:4723"));
    expect(result.category).toBe("device-disconnected");
  });

  it("classifies timeout text uniformly across browser, desktop, and mobile driver transports", () => {
    const cases = [
      ["playwright", "Timeout 5000ms exceeded."],
      ["cdp", 'CDP command "Runtime.evaluate" timed out after 10000ms'],
      ["bidi", "WebDriver BiDi command timed out (script.evaluate) after 15000ms"],
      ["electron", "CDP: WebSocket connection to ws://127.0.0.1:9222 timed out after 10000ms"],
      ["android-agent", 'AndroidAgent "tap" timed out after 15000ms'],
      ["native-bridge", 'NativeBridge "tap" timed out after 10000ms'],
      ["spana-bridge", 'spana-bridge "evaluate" timed out after 1000ms'],
    ] as const;

    for (const [driver, message] of cases) {
      expect(classifyError(new Error(message)).category, driver).toBe("timeout");
    }
  });

  it("does not treat hyphens inside selector text as timeout evidence", () => {
    const result = classifyError(
      new Error('Element matching text "session-timeout" was not found'),
    );
    expect(result.category).toBe("element-not-found");
  });

  it("classifies transport loss uniformly across browser, desktop, and mobile driver transports", () => {
    const cases = [
      ["cdp", "CDP WebSocket closed"],
      ["bidi", "WebDriver BiDi WebSocket closed"],
      ["electron", "CDP WebSocket closed"],
      ["spana-bridge", "spana-bridge client disconnected"],
      ["mobile-appium", "ECONNRESET"],
    ] as const;

    for (const [driver, message] of cases) {
      expect(classifyError(new Error(message)).category, driver).toBe("device-disconnected");
    }
  });

  it("returns unknown for unrecognized errors", () => {
    const result = classifyError(new Error("something unexpected"));
    expect(result.category).toBe("unknown");
    expect(result.suggestion).toBeUndefined();
  });
});
