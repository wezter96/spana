import { execFileSync } from "node:child_process";

let cachedHdcPath: string | null | undefined;

/** Find the HarmonyOS `hdc` CLI binary (memoized per process). */
export function findHDC(): string | null {
  if (cachedHdcPath !== undefined) return cachedHdcPath;

  const home = process.env["HOME"] ?? "";
  const candidates = [
    process.env["SPANA_HDC_PATH"] ?? "",
    "hdc",
    process.env["DEVECO_SDK_HOME"]
      ? `${process.env["DEVECO_SDK_HOME"]}/default/openharmony/toolchains/hdc`
      : "",
    process.env["OHOS_SDK_HOME"] ? `${process.env["OHOS_SDK_HOME"]}/toolchains/hdc` : "",
    process.env["HARMONY_HOME"] ? `${process.env["HARMONY_HOME"]}/toolchains/hdc` : "",
    home ? `${home}/Library/OpenHarmony/Sdk/toolchains/hdc` : "",
    "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/hdc",
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["-v"], { stdio: "ignore", timeout: 3000 });
      cachedHdcPath = candidate;
      return candidate;
    } catch {
      // try next
    }
  }
  cachedHdcPath = null;
  return null;
}

/** Parse `hdc list targets` output into target IDs (e.g. `127.0.0.1:5555` or phone serial). */
export function parseHdcTargets(output: string): string[] {
  const targets: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line === "[Empty]" || line.startsWith("[Fail]")) continue;
    targets.push(line);
  }
  return targets;
}

/** List connected HarmonyOS emulators and phones via `hdc list targets`. */
export function listHarmonyTargets(): string[] {
  const hdc = findHDC();
  if (!hdc) return [];
  try {
    const output = execFileSync(hdc, ["list", "targets"], {
      encoding: "utf8",
      timeout: 5000,
    });
    return parseHdcTargets(output);
  } catch {
    return [];
  }
}

/** Return the first available HarmonyOS target, or `null` if none is connected. */
export function firstHarmonyTarget(): string | null {
  return listHarmonyTargets()[0] ?? null;
}

function requireHdc(): string {
  const hdc = findHDC();
  if (!hdc) {
    throw new Error(
      "HarmonyOS `hdc` CLI not found. Install DevEco Studio / Command Line Tools and ensure `hdc` is on PATH (or set `SPANA_HDC_PATH`).",
    );
  }
  return hdc;
}

/** Execute a shell command on a HarmonyOS target (`hdc -t <target> shell <cmd>`). */
export function hdcShell(target: string, command: string, timeoutMs = 15_000): string {
  const hdc = requireHdc();
  return execFileSync(hdc, ["-t", target, "shell", command], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
}

/** Install a signed `.hap` package on a HarmonyOS target (`hdc file send` + `bm install -p`). */
export function hdcInstall(target: string, hapPath: string): void {
  const hdc = requireHdc();
  const remoteHap = "/data/local/tmp/spana_app.hap";
  execFileSync(hdc, ["-t", target, "file", "send", hapPath, remoteHap], {
    stdio: "inherit",
    timeout: 60_000,
  });
  try {
    hdcShell(target, `bm install -p ${remoteHap}`, 120_000);
  } finally {
    try {
      hdcShell(target, `rm -f ${remoteHap}`, 5000);
    } catch {
      // Best-effort cleanup
    }
  }
}

/** Launch a HarmonyOS ability (`aa start -a <ability> -b <bundle>`), with optional deep-link URL. */
export function hdcLaunch(
  target: string,
  bundleName: string,
  abilityName = "EntryAbility",
  deepLink?: string,
): void {
  const urlFlag = deepLink ? ` -U '${deepLink.replaceAll("'", "'\\''")}'` : "";
  hdcShell(target, `aa start -a ${abilityName} -b ${bundleName}${urlFlag}`);
}

/** Force-stop a HarmonyOS app (`aa force-stop <bundle>`). */
export function hdcForceStop(target: string, bundleName: string): void {
  try {
    hdcShell(target, `aa force-stop ${bundleName}`);
  } catch {
    // App may not be running
  }
}

/** Forward a host TCP port to a device TCP port (`hdc -t <target> fport tcp:<host> tcp:<device>`). */
export function hdcFport(target: string, hostPort: number, devicePort: number): void {
  const hdc = requireHdc();
  execFileSync(hdc, ["-t", target, "fport", `tcp:${hostPort}`, `tcp:${devicePort}`], {
    stdio: "ignore",
    timeout: 5000,
  });
}

/** Remove an `hdc fport` TCP forward rule. */
export function hdcFportRemove(target: string, hostPort: number, devicePort: number): void {
  const hdc = findHDC();
  if (!hdc) return;
  try {
    execFileSync(hdc, ["-t", target, "fport", "rm", `tcp:${hostPort}`, `tcp:${devicePort}`], {
      stdio: "ignore",
      timeout: 5000,
    });
  } catch {
    // Already removed
  }
}

/** Reverse-forward a device loopback port to a host port (`hdc -t <target> rport tcp:<device> tcp:<host>`). */
export function hdcRport(target: string, devicePort: number, hostPort: number): void {
  const hdc = requireHdc();
  execFileSync(hdc, ["-t", target, "rport", `tcp:${devicePort}`, `tcp:${hostPort}`], {
    stdio: "ignore",
    timeout: 5000,
  });
}

/** Remove an `hdc rport` reverse-forward rule. */
export function hdcRportRemove(target: string, devicePort: number, hostPort: number): void {
  const hdc = findHDC();
  if (!hdc) return;
  try {
    execFileSync(hdc, ["-t", target, "rport", "rm", `tcp:${devicePort}`, `tcp:${hostPort}`], {
      stdio: "ignore",
      timeout: 5000,
    });
  } catch {
    // Already removed
  }
}

/** Pull a file from a HarmonyOS target (`hdc -t <target> file recv <remote> <local>`). */
export function hdcFileRecv(target: string, remotePath: string, localPath: string): void {
  const hdc = requireHdc();
  execFileSync(hdc, ["-t", target, "file", "recv", remotePath, localPath], {
    stdio: "ignore",
    timeout: 15_000,
  });
}
