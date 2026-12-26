import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { isRecord } from "../../core/type-guards.js";
import { uncheckedCast } from "../../core/unchecked-generic.js";

export interface WindowsUiaDaemonClient {
  request<T extends Record<string, unknown>>(
    payload: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  close(): Promise<void>;
}

/**
 * PowerShell persistent loop: loads UIAutomationClient, System.Drawing, and Win32 mouse
 * P/Invoke ONCE at startup, eliminating 300–800 ms CLR + Add-Type compilation per action.
 */
const PS_DAEMON_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SpanaWinInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
}
'@
function Invoke-SpanaOp($req) {
  $op = [string]$req.op
  switch ($op) {
    'ping' { return @{ ok = $true; pong = $true } }
    'tap' {
      $x = [int][Math]::Round([double]$req.x); $y = [int][Math]::Round([double]$req.y)
      $clicks = if ($req.clicks) { [int]$req.clicks } else { 1 }
      [SpanaWinInput]::SetCursorPos($x, $y) | Out-Null
      for ($i = 0; $i -lt $clicks; $i++) {
        [SpanaWinInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        [SpanaWinInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      }
      return @{ ok = $true }
    }
    'swipe' {
      $sx = [double]$req.startX; $sy = [double]$req.startY; $ex = [double]$req.endX; $ey = [double]$req.endY
      $steps = 10
      [SpanaWinInput]::SetCursorPos([int]$sx, [int]$sy) | Out-Null
      [SpanaWinInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      for ($i = 1; $i -le $steps; $i++) {
        $t = $i / [double]$steps
        [SpanaWinInput]::SetCursorPos([int]($sx + ($ex - $sx) * $t), [int]($sy + ($ey - $sy) * $t)) | Out-Null
      }
      [SpanaWinInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      return @{ ok = $true }
    }
    'type' { [System.Windows.Forms.SendKeys]::SendWait([string]$req.text); return @{ ok = $true } }
    'key' { [System.Windows.Forms.SendKeys]::SendWait([string]$req.key); return @{ ok = $true } }
    'screenshot' {
      $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
      $ms = New-Object System.IO.MemoryStream
      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
      $b64 = [Convert]::ToBase64String($ms.ToArray()); $ms.Dispose()
      return @{ ok = $true; pngBase64 = $b64; width = $b.Width; height = $b.Height }
    }
    'batch' {
      $steps = @()
      $idx = 0
      foreach ($sub in $req.ops) {
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        try {
          $r = Invoke-SpanaOp $sub
          $sw.Stop()
          $steps += @{ command = [string]$sub.op; status = 'passed'; durationMs = $sw.Elapsed.TotalMilliseconds }
        } catch {
          $sw.Stop()
          $steps += @{ command = [string]$sub.op; status = 'failed'; durationMs = $sw.Elapsed.TotalMilliseconds; error = $_.Exception.Message }
          return @{ ok = $false; failedIndex = $idx; error = $_.Exception.Message; steps = $steps }
        }
        $idx++
      }
      return @{ ok = $true; steps = $steps }
    }
    default { return @{ ok = $false; error = "Unknown op: $op" } }
  }
}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $res = Invoke-SpanaOp $req
    $res.id = $id
    [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress -Depth 12))
  } catch {
    [Console]::Out.WriteLine((@{ id = $id; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
  [Console]::Out.Flush()
}
`;

/** Spawn a persistent stdio JSON-lines worker (`powershell.exe` / `pwsh`, or custom command for tests). */
export function spawnWindowsUiaDaemon(
  shellBinary = process.platform === "win32" ? "powershell.exe" : "pwsh",
  args: string[] = ["-NoProfile", "-NonInteractive", "-Command", PS_DAEMON_SCRIPT],
  defaultTimeoutMs = 20_000,
): WindowsUiaDaemonClient {
  const child: ChildProcess = spawn(shellBinary, args, { stdio: ["pipe", "pipe", "pipe"] });
  let nextId = 1;
  let closed = false;
  const pending = new Map<
    number,
    {
      resolve: (val: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAll = (err: Error) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  if (child.stdout) {
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const id = typeof parsed["id"] === "number" ? parsed["id"] : -1;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      if (parsed["ok"] === false) {
        entry.reject(
          new Error(
            typeof parsed["error"] === "string" ? parsed["error"] : "Windows UIA daemon error",
          ),
        );
      } else {
        entry.resolve(parsed);
      }
    });
  }

  child.once("error", (err) => rejectAll(err));
  child.once("exit", (code, signal) => {
    closed = true;
    rejectAll(new Error(`Windows UIA daemon exited (${signal ?? code ?? "unknown"})`));
  });

  return {
    request<T extends Record<string, unknown>>(
      payload: Record<string, unknown>,
      timeoutMs = defaultTimeoutMs,
    ): Promise<T> {
      if (closed || !child.stdin?.writable) {
        return Promise.reject(new Error("Windows UIA daemon is closed"));
      }
      const id = nextId++;
      return new Promise<T>((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectReq(new Error(`Windows UIA daemon "${String(payload["op"])}" timed out`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (val) => resolveReq(uncheckedCast<T>(val)),
          reject: rejectReq,
          timer,
        });
        child.stdin!.write(`${JSON.stringify({ ...payload, id })}\n`);
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      rejectAll(new Error("Windows UIA daemon closed"));
      child.stdin?.end();
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
          resolveExit();
        }, 1_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolveExit();
        }
      });
    },
  };
}
