import { Option, Schema } from "effect";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { ignoreBestEffortFailure } from "../core/rejections.js";
import { isRecord } from "../core/type-guards.js";

type ReadyMatcher = RegExp | string;

type CloudOptionValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly CloudOptionValue[]
  | { readonly [key: string]: CloudOptionValue };

type CloudOptionRecord = Record<string, CloudOptionValue>;

interface AppiumCredentials {
  url: URL;
  username: string;
  password: string;
}

const UploadResponseJsonSchema = Schema.fromJsonString(Schema.JsonObject);

function matchesReady(output: string, readyWhen: ReadyMatcher[]): boolean {
  return readyWhen.some((matcher) =>
    typeof matcher === "string"
      ? output.includes(matcher)
      : new RegExp(matcher.source, matcher.flags).test(output),
  );
}

function isPlainCloudOptionObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isCloudOptionValue(value: unknown): value is CloudOptionValue {
  const pending: Array<{ value: unknown; exiting: boolean }> = [{ value, exiting: false }];
  const visiting = new Set<object>();
  const validObjects = new Set<object>();

  while (pending.length > 0) {
    const frame = pending.pop();
    if (!frame) continue;
    const current = frame.value;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (
      current === null ||
      current === undefined ||
      typeof current === "string" ||
      typeof current === "boolean"
    ) {
      continue;
    }
    if (typeof current !== "object") return false;

    if (frame.exiting) {
      visiting.delete(current);
      validObjects.add(current);
      continue;
    }
    if (validObjects.has(current)) continue;
    if (visiting.has(current)) return false;
    if (!Array.isArray(current) && !isPlainCloudOptionObject(current)) return false;

    visiting.add(current);
    pending.push({ value: current, exiting: true });
    const children: readonly unknown[] = Array.isArray(current) ? current : Object.values(current);
    for (const child of children) {
      pending.push({ value: child, exiting: false });
    }
  }
  return true;
}

function isCloudOptionRecord(value: unknown): value is CloudOptionRecord {
  return isPlainCloudOptionObject(value) && Object.values(value).every(isCloudOptionValue);
}

export function readOptionRecord(value: unknown, fieldName: string): CloudOptionRecord {
  if (value === undefined) {
    return {};
  }

  if (isCloudOptionRecord(value)) {
    return value;
  }

  throw new Error(`${fieldName} must be an object.`);
}

export function hasConfig(value: object | undefined): boolean {
  if (value === undefined) {
    return false;
  }

  return Object.keys(value).length > 0;
}

export function parseAppiumCredentials(appiumUrl: string, label: string): AppiumCredentials {
  let url: URL;
  try {
    url = new URL(appiumUrl);
  } catch {
    throw new Error(`${label} helper features require a valid URL in execution.appium.serverUrl.`);
  }

  const credentialsMessage = `${label} helper features require credentials in execution.appium.serverUrl.`;
  let username: string;
  let password: string;
  try {
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw new Error(credentialsMessage);
  }

  if (!username || !password) {
    throw new Error(credentialsMessage);
  }

  return { url, username, password };
}

function parseUploadResponseJson(text: string): Schema.JsonObject {
  const parsed = Schema.decodeOption(UploadResponseJsonSchema)(text);
  if (Option.isNone(parsed)) {
    throw new Error(`Upload request returned invalid JSON: ${text}`);
  }
  return parsed.value;
}

function extractUploadErrorMessage(json: Schema.JsonObject, fallback: string): string {
  if (typeof json["message"] === "string" && json["message"]) {
    return json["message"];
  }
  if (typeof json["error"] === "string" && json["error"]) {
    return json["error"];
  }
  return fallback;
}

export async function uploadMultipartJson(options: {
  url: string;
  auth: string;
  fileField: string;
  filePath: string;
  fileName?: string | undefined;
  fields?: Record<string, string> | undefined;
}): Promise<Schema.JsonObject> {
  const body = new FormData();
  const bytes = await readFile(options.filePath);
  body.set(options.fileField, new Blob([bytes]), options.fileName ?? basename(options.filePath));

  for (const [key, value] of Object.entries(options.fields ?? {})) {
    body.set(key, value);
  }

  const response = await fetch(options.url, {
    method: "POST",
    headers: {
      Authorization: options.auth,
    },
    body,
  });

  const text = await response.text();
  const json = parseUploadResponseJson(text);

  if (!response.ok) {
    throw new Error(
      `Upload request failed with ${response.status}: ${extractUploadErrorMessage(json, text)}`,
    );
  }

  return json;
}

function hasProcessExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasProcessExited(child)) {
    return true;
  }

  return await new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);

    const onExit = () => {
      cleanup();
      resolve(true);
    };

    const cleanup = () => {
      clearTimeout(timeout);
      child.off("exit", onExit);
      child.off("close", onExit);
    };

    child.once("exit", onExit);
    child.once("close", onExit);
  });
}

async function stopManagedProcess(child: ChildProcess, label: string): Promise<void> {
  if (hasProcessExited(child)) {
    return;
  }

  child.kill("SIGTERM");
  if (await waitForExit(child, 5_000)) {
    return;
  }

  child.kill("SIGKILL");
  if (!(await waitForExit(child, 1_000))) {
    throw new Error(`Timed out waiting for ${label} to stop.`);
  }
}

export async function startManagedProcess(options: {
  label: string;
  command: string;
  args: string[];
  readyWhen: ReadyMatcher[];
}): Promise<() => Promise<void>> {
  const child = spawn(options.command, options.args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise<void>((resolve, reject) => {
    let output = "";

    const onData = (chunk: Buffer | string) => {
      output += chunk.toString();
      if (matchesReady(output, options.readyWhen)) {
        cleanup();
        resolve();
      }
    };

    const onError = (error: Error) => {
      cleanup();
      reject(new Error(`Failed to start ${options.label}: ${error.message}`));
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      const suffix = output.trim() ? `\n${output.trim()}` : "";
      reject(
        new Error(
          `${options.label} exited before it became ready (code=${code ?? "null"}, signal=${signal ?? "null"}).${suffix}`,
        ),
      );
    };

    const timeout = setTimeout(() => {
      cleanup();
      void stopManagedProcess(child, options.label).catch(ignoreBestEffortFailure);
      reject(new Error(`Timed out waiting for ${options.label} to become ready.`));
    }, 30_000);

    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.stderr.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
  });

  return async () => {
    await stopManagedProcess(child, options.label);
  };
}
