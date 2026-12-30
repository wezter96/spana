import { useState, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileUp, Film, X } from "lucide-react";
import { toast } from "sonner";
import type { Attachment } from "./attachment-types";
import { DomTimeTravel, type DomSnapshots, type DomStep } from "./dom-timetravel";
import { parseDomSnapshots } from "../../../../packages/spana/src/core/dom-snapshot.js";

type Step = DomStep & {
  command: string;
  durationMs: number;
  startedAtMs: number;
  status: string;
  screenshotDataUrl?: string;
  selector?: unknown;
  error?: string;
};
type Trace = {
  flowName: string;
  steps: Step[];
  durationMs: number;
  network: unknown[];
  consoleLogs: unknown[];
  jsErrors: unknown[];
  domSnapshot?: string;
  ariaSnapshot?: string;
  error?: unknown;
  /** Parsed `domSnapshots`; empty for older traces and native platforms. */
  snapshots: DomSnapshots;
};
function parseTrace(text: string): Trace {
  const data = JSON.parse(text);
  if (
    data?.schemaVersion !== 1 ||
    typeof data.flowName !== "string" ||
    !Number.isFinite(data.durationMs) ||
    ![data.network, data.consoleLogs, data.jsErrors, data.steps].every(Array.isArray) ||
    !data.steps.every(
      (s: Step) =>
        typeof s?.command === "string" &&
        Number.isFinite(s.startedAtMs) &&
        Number.isFinite(s.durationMs) &&
        typeof s.status === "string" &&
        (s.screenshotDataUrl === undefined || typeof s.screenshotDataUrl === "string"),
    )
  ) {
    throw new Error("Choose a Spana trace.json file.");
  }
  return { ...data, snapshots: parseDomSnapshots(data.domSnapshots) };
}

const tabs = ["Action", "Network", "Console", "Errors", "DOM / ARIA"] as const;

type View = "DOM" | "Video" | "Frame";
const VIEW_LABELS: Record<View, string> = {
  DOM: "DOM snapshot",
  Video: "Video",
  Frame: "Step frame",
};

function Player({ trace, video }: { trace?: Trace | undefined; video?: string | undefined }) {
  const [index, setIndex] = useState(0);
  const [tab, setTab] = useState<(typeof tabs)[number]>("Action");
  const [picked, setView] = useState<View>();
  const ref = useRef<HTMLVideoElement>(null);
  const step = trace?.steps[index];
  const views: View[] = [
    ...(trace?.snapshots.size ? (["DOM"] as const) : []),
    ...(video ? (["Video"] as const) : []),
    "Frame",
  ];
  const view = picked && views.includes(picked) ? picked : (views[0] ?? "Frame");
  const frame = step?.screenshotDataUrl;
  const [filter, setFilter] = useState("");
  const inspect = (item: Step, i: number) => {
    setIndex(i);
    if (ref.current) {
      ref.current.pause();
      ref.current.currentTime = item.startedAtMs / 1000;
    }
  };
  const rows = {
    Network: trace?.network,
    Console: trace?.consoleLogs,
    Errors: [...(trace?.jsErrors ?? []), trace?.error].filter(Boolean),
    Action: undefined,
    "DOM / ARIA": undefined,
  }[tab];
  const body = rows
    ? rows
        .filter((row) => JSON.stringify(row).toLowerCase().includes(filter.toLowerCase()))
        .map((row) => JSON.stringify(row, null, 2))
        .join("\n\n")
    : tab === "DOM / ARIA"
      ? [trace?.ariaSnapshot, trace?.domSnapshot].filter(Boolean).join("\n\n")
      : JSON.stringify({ ...step, screenshotDataUrl: undefined }, null, 2);
  return (
    <section className="space-y-3 min-w-0 text-xs text-zinc-300">
      <div className="flex items-center gap-3">
        <Film size={16} className="text-emerald-400" />
        <strong className="truncate">{trace?.flowName ?? "Recording"}</strong>
        {views.length > 1 && (
          <div className="ml-auto flex gap-1">
            {views.map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                className={view === v ? "text-white" : "text-emerald-300"}
                onClick={() => {
                  ref.current?.pause();
                  setView(v);
                }}
              >
                {VIEW_LABELS[v]}
              </button>
            ))}
          </div>
        )}
      </div>
      <div
        className="grid md:grid-cols-[minmax(160px,30%)_1fr] rounded-lg border border-zinc-700 overflow-hidden"
        onKeyDown={(e) => {
          const move = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
          const next = trace?.steps[index + (move ?? 0)];
          // Inputs and the video keep their own arrow keys (caret, seeking).
          const own = e.target instanceof HTMLInputElement || e.target instanceof HTMLVideoElement;
          if (!move || !next || own) return;
          e.preventDefault();
          inspect(next, index + move);
        }}
      >
        <div
          className="max-h-[36rem] overflow-auto bg-zinc-900"
          aria-label="Steps, use arrow keys to scrub"
        >
          {trace?.steps.map((s, i) => (
            <button
              type="button"
              key={i}
              onClick={() => inspect(s, i)}
              aria-pressed={i === index}
              className={`w-full flex items-center text-left gap-2 p-2.5 hover:bg-zinc-800 ${index === i ? "bg-emerald-900/50" : ""}`}
            >
              <span className={s.status === "failed" ? "text-red-400" : "text-zinc-500"}>
                {i + 1}
              </span>
              <span className="truncate">{s.command}</span>
              <span className="ml-auto text-zinc-400 tabular-nums">{s.durationMs}ms</span>
            </button>
          ))}
          {!trace?.steps.length && <p className="p-3">No action snapshots</p>}
        </div>
        <div className="min-w-0 bg-black grid place-items-center min-h-44">
          {video && (
            <video
              ref={ref}
              controls
              preload="metadata"
              src={video}
              hidden={view !== "Video"}
              className="w-full max-h-96"
              onTimeUpdate={(e) => {
                const el = e.currentTarget;
                if (!el.paused && trace)
                  setIndex(
                    Math.max(
                      0,
                      trace.steps.findLastIndex((s) => s.startedAtMs <= el.currentTime * 1000),
                    ),
                  );
              }}
            />
          )}
          {view === "DOM" && trace && step && (
            <DomTimeTravel
              step={step}
              snapshots={trace.snapshots}
              consoleLogs={trace.consoleLogs}
              network={trace.network}
            />
          )}
          {view === "Frame" &&
            (frame && /^data:image\/(png|jpeg|webp);base64,/.test(frame) ? (
              <img className="max-h-96 object-contain" src={frame} alt={step?.command} />
            ) : (
              <p>No frame for this action</p>
            ))}
        </div>
      </div>
      {trace && (
        <>
          <div className="flex flex-wrap gap-1">
            {tabs.map((t) => (
              <button
                key={t}
                onClick={() => {
                  setFilter("");
                  setTab(t);
                }}
                className={`rounded px-2 py-1.5 ${tab === t ? "bg-zinc-700 text-white" : "hover:bg-zinc-800"}`}
              >
                {t}
              </button>
            ))}
            {rows && (
              <input
                type="search"
                aria-label="Filter trace"
                placeholder="Filter events"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="ml-auto bg-zinc-950 px-2 rounded"
              />
            )}
          </div>
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all p-3 bg-zinc-950 rounded">
            {body || "No events captured"}
          </pre>
        </>
      )}
    </section>
  );
}

export function RecordedRun({ attachments }: { attachments: Attachment[] }) {
  const video = attachments.find((a) => a.contentType.startsWith("video/"))?.url;
  const url = attachments.find((a) => a.name === "trace-json")?.url;
  const query = useQuery({
    queryKey: ["recording", url],
    enabled: !!url,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    queryFn: async () => {
      if (!url) throw new Error("Missing trace");
      const response = await fetch(url);
      if (!response.ok) throw new Error("Trace file unavailable");
      return parseTrace(await response.text());
    },
  });
  if (!video && !url) return null;
  return (
    <div className="space-y-2">
      {query.isError && <p role="alert">Trace unavailable. Rerun with recording enabled.</p>}
      {url && (
        <a className="text-xs text-emerald-400" download="trace.json" href={url}>
          Download trace
        </a>
      )}
      <Player trace={query.data} video={video} />
      {!video && query.data && (
        <p className="text-xs text-zinc-400">
          No video recorded. Web video needs Chromium CDP and ffmpeg.
        </p>
      )}
    </div>
  );
}

export function OpenTrace() {
  const [trace, setTrace] = useState<Trace>();
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <label className="flex items-center gap-2 text-xs cursor-pointer text-zinc-300 hover:text-white">
        <FileUp size={14} />
        Open trace
        <input
          type="file"
          className="sr-only"
          accept=".json,application/json"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            try {
              setTrace(parseTrace(await file.text()));
              dialog.current?.showModal();
            } catch {
              toast.error("Choose a valid Spana trace.json file.");
            }
          }}
        />
      </label>
      <dialog
        ref={dialog}
        onClose={() => setTrace(undefined)}
        className="m-auto w-5xl max-w-[94vw] max-h-[90vh] overflow-auto bg-zinc-900 rounded-xl p-5 backdrop:bg-black/70"
      >
        <button
          aria-label="Close trace"
          className="float-right text-zinc-300"
          onClick={() => dialog.current?.close()}
        >
          <X size={18} />
        </button>
        {trace && <Player trace={trace} />}
      </dialog>
    </>
  );
}
