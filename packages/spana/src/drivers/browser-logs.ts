import type { BrowserConsoleLog, BrowserJSError, BrowserLogWatch } from "./raw-driver.js";
import { browserRedactor } from "../report/redact.js";
import { Effect } from "effect";

const capacity = 500;
const important = new Set(["warn", "warning", "error", "assert"]);
const redact = (text: string) => browserRedactor.redact(text);
const redactConsoleText = (entry: BrowserConsoleLog) =>
  entry.argumentCount === undefined
    ? redact(entry.text)
    : browserRedactor.redact(entry.text, undefined, { consoleArgumentCount: entry.argumentCount });

export function maskLog(entry: BrowserConsoleLog): BrowserConsoleLog {
  const log = { ...entry, text: redactConsoleText(entry) };
  if (entry.location) {
    log.location = { ...entry.location };
    if (entry.location.url) log.location.url = redact(entry.location.url);
  }
  return log;
}

export function maskError(entry: BrowserJSError): BrowserJSError {
  const error = { ...entry, message: redact(entry.message) };
  if (entry.name) error.name = redact(entry.name);
  if (entry.stack) error.stack = redact(entry.stack);
  return error;
}

function copyConsoleLog(entry: BrowserConsoleLog): BrowserConsoleLog {
  return { ...entry, ...(entry.location ? { location: { ...entry.location } } : {}) };
}

/** Sequence numbers survive eviction, simultaneous events and driver resets. */
export function createBrowserLogs() {
  let sequence = 0;
  const logs = new Map<number, BrowserConsoleLog>();
  const noisy: number[] = [];
  const alerts: number[] = [];
  const errors = new Map<number, BrowserJSError>();

  function snapshot(after: number): BrowserLogWatch {
    return {
      getConsoleLogs: () =>
        Array.from(logs)
          .filter(([id]) => id > after)
          .map(([, log]) => maskLog(log)),
      getJSErrors: () =>
        Array.from(errors)
          .filter(([id]) => id > after)
          .map(([, error]) => maskError(error)),
    };
  }

  const all = snapshot(0);
  return {
    log(entry: BrowserConsoleLog) {
      const log = maskLog(entry);
      const bucket = important.has(log.type) ? alerts : noisy;
      logs.set(++sequence, copyConsoleLog(log));
      bucket.push(sequence);
      if (bucket.length > capacity) {
        const oldest = bucket.shift();
        if (oldest !== undefined) logs.delete(oldest);
      }
      return log;
    },
    error(entry: BrowserJSError) {
      const error = maskError(entry);
      errors.set(++sequence, { ...error });
      if (errors.size > capacity) {
        const oldest = errors.keys().next();
        if (!oldest.done) errors.delete(oldest.value);
      }
      return error;
    },
    clear() {
      logs.clear();
      errors.clear();
      alerts.length = 0;
      noisy.length = 0;
    },
    driver: {
      watch: () => snapshot(sequence),
      getConsoleLogs: () => Effect.sync(() => all.getConsoleLogs()),
      getJSErrors: () => Effect.sync(() => all.getJSErrors()),
    },
  };
}
