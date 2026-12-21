import { useEffect, useRef, useState } from "react";
import {
  parseDomRect,
  type DomRect,
  type DomSnapshotEntry,
} from "../../../../packages/spana/src/core/dom-snapshot.js";

export type DomSnapshots = Map<string, DomSnapshotEntry>;

export interface DomStep {
  beforeSnapshotId?: unknown;
  afterSnapshotId?: unknown;
  targetRect?: unknown;
  wallTimeMs?: unknown;
}

const phases = ["Before", "Action", "After"] as const;
type Phase = (typeof phases)[number];
const MAX_FRAME_HEIGHT = 420;
// Events this long after an action still belong to it (responses, late logs).
const TRAILING_MS = 500;

function snapshot(snapshots: DomSnapshots, id: unknown): DomSnapshotEntry | undefined {
  return typeof id === "string" ? snapshots.get(id) : undefined;
}

function stepWindow(step: DomStep, snap: DomSnapshotEntry | undefined) {
  const wall = step.wallTimeMs;
  if (typeof wall === "object" && wall && "start" in wall && "end" in wall) {
    const { start, end } = wall;
    if (typeof start === "number" && typeof end === "number")
      return { start, end: end + TRAILING_MS };
  }
  return snap ? { start: snap.timestampMs, end: snap.timestampMs + TRAILING_MS } : undefined;
}

function eventTime(row: unknown): number | undefined {
  if (typeof row !== "object" || !row) return undefined;
  const time =
    "timestampMs" in row ? row.timestampMs : "startedAtMs" in row ? row.startedAtMs : undefined;
  return typeof time === "number" && Number.isFinite(time) ? time : undefined;
}

function describe(row: unknown): string {
  if (typeof row !== "object" || !row) return String(row);
  if ("text" in row) return `[${"type" in row ? String(row.type) : "log"}] ${String(row.text)}`;
  if ("url" in row) {
    const status =
      "failed" in row && row.failed
        ? "ERR"
        : "status" in row && typeof row.status === "number"
          ? String(row.status)
          : "-";
    return `${"method" in row ? String(row.method) : "GET"} ${status} ${String(row.url)}`;
  }
  return JSON.stringify(row);
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver((entries) => setWidth(entries[0]?.contentRect.width ?? 0));
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

function Highlight({ rect, left, top }: { rect: DomRect; left: number; top: number }) {
  const cx = rect.x - left + rect.width / 2;
  const cy = rect.y - top + rect.height / 2;
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0">
      <div className="absolute inset-x-0 h-px bg-pink-500/60" style={{ top: cy }} />
      <div className="absolute inset-y-0 w-px bg-pink-500/60" style={{ left: cx }} />
      <div
        className="absolute border-2 border-pink-500 bg-pink-500/20"
        style={{
          left: rect.x - left,
          top: rect.y - top,
          width: rect.width,
          height: rect.height,
        }}
      />
      <div
        className="absolute size-3 -translate-1/2 rounded-full bg-pink-500 ring-2 ring-white"
        style={{ left: cx, top: cy }}
      />
    </div>
  );
}

function Frame({ snap, rect }: { snap: DomSnapshotEntry; rect: DomRect | undefined }) {
  const { ref, width } = useWidth();
  const { width: vw, height: vh } = snap.viewport;
  const scale = vw > 0 && vh > 0 ? Math.min(1, width / vw, MAX_FRAME_HEIGHT / vh) : 0;
  let left = Math.max(0, snap.scroll.x);
  let top = Math.max(0, snap.scroll.y);
  // The target may sit outside the captured scroll position (the action scrolled it into view).
  if (rect) {
    if (rect.y < top || rect.y + rect.height > top + vh) top = Math.max(0, rect.y - vh / 3);
    if (rect.x < left || rect.x + rect.width > left + vw) left = Math.max(0, rect.x - vw / 3);
  }
  return (
    <div ref={ref} className="w-full">
      <div
        className="relative mx-auto overflow-hidden bg-white"
        style={{ width: vw * scale, height: vh * scale }}
      >
        <div
          className="absolute left-0 top-0 origin-top-left"
          style={{ width: vw, height: vh, transform: `scale(${scale})` }}
        >
          {/* sandbox="" forbids scrolling the frame, so it expands by (left, top) and shifts via translate; Declarative Shadow DOM, rasterized canvases, srcdoc iframes and inner scroll offsets render natively with zero JS. */}
          <iframe
            sandbox=""
            srcDoc={snap.html}
            title={`DOM snapshot of ${snap.url}`}
            className="absolute left-0 top-0 border-0 bg-white"
            style={{
              width: vw + left,
              height: vh + top,
              transform: `translate(${-left}px, ${-top}px)`,
            }}
          />
          {rect && <Highlight rect={rect} left={left} top={top} />}
        </div>
      </div>
    </div>
  );
}

export function DomTimeTravel({
  step,
  snapshots,
  consoleLogs,
  network,
}: {
  step: DomStep;
  snapshots: DomSnapshots;
  consoleLogs: unknown[];
  network: unknown[];
}) {
  const [phase, setPhase] = useState<Phase>("Action");
  const [source, setSource] = useState(false);
  const [events, setEvents] = useState<"Console" | "Network">("Console");
  const before = snapshot(snapshots, step.beforeSnapshotId);
  const after = snapshot(snapshots, step.afterSnapshotId);
  const snap = phase === "After" ? (after ?? before) : (before ?? after);
  const rect = phase === "Action" ? parseDomRect(step.targetRect) : undefined;
  const span = stepWindow(step, snap);
  const rows = (events === "Console" ? consoleLogs : network).filter((row) => {
    const time = eventTime(row);
    return span && time !== undefined && time >= span.start && time <= span.end;
  });
  return (
    <div className="w-full self-stretch space-y-2 p-2 bg-zinc-950">
      <div className="flex flex-wrap items-center gap-1">
        {phases.map((p) => (
          <button
            key={p}
            type="button"
            aria-pressed={phase === p}
            onClick={() => setPhase(p)}
            className={`rounded px-2 py-1 ${phase === p ? "bg-zinc-700 text-white" : "hover:bg-zinc-800"}`}
          >
            {p}
          </button>
        ))}
        <span className="truncate text-zinc-500 px-2">{snap?.url}</span>
        <button
          type="button"
          aria-pressed={source}
          onClick={() => setSource(!source)}
          className="ml-auto rounded px-2 py-1 hover:bg-zinc-800"
        >
          {source ? "Rendered" : "Inspect HTML"}
        </button>
      </div>
      {!snap ? (
        <p className="p-3">No DOM snapshot for this step</p>
      ) : snap.html === undefined ? (
        <p className="p-3">
          Snapshot omitted: the page was {Math.round(snap.bytes / 1024)} KB, over the size cap.
        </p>
      ) : source ? (
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all p-2">{snap.html}</pre>
      ) : (
        <Frame snap={snap} rect={rect} />
      )}
      <div className="flex gap-1">
        {(["Console", "Network"] as const).map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={events === t}
            onClick={() => setEvents(t)}
            className={`rounded px-2 py-1 ${events === t ? "bg-zinc-700 text-white" : "hover:bg-zinc-800"}`}
          >
            {t} during step
          </button>
        ))}
      </div>
      <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all p-2 bg-black rounded">
        {rows.length ? rows.map(describe).join("\n") : "No events during this step"}
      </pre>
    </div>
  );
}
