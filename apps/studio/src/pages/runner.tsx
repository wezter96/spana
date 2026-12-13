import { useState, useCallback, useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { orpc, client } from "@/lib/client";
import { FlowList } from "@/components/flow-list";
import { RunProgress, type FlowResult } from "@/components/run-progress";
import { DeviceSelector } from "../components/device-selector.js";
import { Play, RotateCcw } from "lucide-react";
import { studioTestId } from "@/lib/test-ids";

type Platform = "web" | "android" | "ios";

const ALL_PLATFORMS: Platform[] = ["web", "android", "ios"];

const SESSION_KEY = "spana-studio-runner";

function loadSession(): { runId: string | null; results: FlowResult[]; platforms: Platform[] } {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return { runId: null, results: [], platforms: ["web"] };
    return JSON.parse(raw);
  } catch {
    return { runId: null, results: [], platforms: ["web"] };
  }
}

function saveSession(data: { runId: string | null; results: FlowResult[]; platforms: Platform[] }) {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(data));
  } catch {
    // storage full or unavailable
  }
}

function useRunnerSession() {
  const session = useRef(loadSession());
  const [runId, setRunId] = useState<string | null>(session.current.runId);
  const [cachedResults, setCachedResults] = useState<FlowResult[]>(session.current.results);
  const [platforms, setPlatforms] = useState<Set<Platform>>(new Set(session.current.platforms));

  const saveResults = useCallback(
    (results: FlowResult[], completed: boolean) => {
      if (completed && results.length > 0) {
        setCachedResults(results);
        saveSession({ runId, results, platforms: [...platforms] });
      }
    },
    [runId, platforms],
  );

  const clearSession = useCallback(() => {
    setCachedResults([]);
    setRunId(null);
    saveSession({ runId: null, results: [], platforms: [...platforms] });
  }, [platforms]);

  return {
    runId,
    setRunId,
    cachedResults,
    setCachedResults,
    platforms,
    setPlatforms,
    saveResults,
    clearSession,
  };
}

function useRunExecution(opts: {
  platforms: Set<Platform>;
  selectedFlows: Set<string>;
  flowCount: number;
  deviceIds: Record<Platform, string | undefined>;
  captureScreenshots: boolean;
  captureSteps: boolean;
  onRunStarted: (runId: string) => void;
}) {
  const [isStarting, setIsStarting] = useState(false);

  const handleRun = useCallback(async () => {
    if (opts.platforms.size === 0 || opts.selectedFlows.size === 0) return;
    setIsStarting(true);
    try {
      const allSelected = opts.selectedFlows.size === opts.flowCount;
      const devices = [...opts.platforms]
        .map((p) => ({ platform: p, deviceId: opts.deviceIds[p] }))
        .filter((d) => d.deviceId);
      const result = await client.tests.run({
        platforms: [...opts.platforms],
        grep: allSelected ? undefined : [...opts.selectedFlows][0],
        captureScreenshots: opts.captureScreenshots || undefined,
        captureSteps: opts.captureSteps || undefined,
        devices: devices.length > 0 ? devices : undefined,
      });
      opts.onRunStarted(result.runId);
    } finally {
      setIsStarting(false);
    }
  }, [
    opts.platforms,
    opts.selectedFlows,
    opts.flowCount,
    opts.deviceIds,
    opts.captureScreenshots,
    opts.captureSteps,
    opts.onRunStarted,
  ]);

  const handleRerunFailed = useCallback(
    async (failedResults: FlowResult[]) => {
      const failedNames = failedResults.filter((r) => r.status === "failed").map((r) => r.name);
      if (failedNames.length === 0 || opts.platforms.size === 0) return;
      setIsStarting(true);
      try {
        const grep = failedNames.join("|");
        const result = await client.tests.run({
          platforms: [...opts.platforms],
          grep,
        });
        opts.onRunStarted(result.runId);
      } finally {
        setIsStarting(false);
      }
    },
    [opts.platforms, opts.onRunStarted],
  );

  return { isStarting, handleRun, handleRerunFailed };
}

export function RunnerPage() {
  const {
    runId,
    setRunId,
    cachedResults,
    setCachedResults,
    platforms,
    setPlatforms,
    saveResults,
    clearSession,
  } = useRunnerSession();

  const [selectedFlows, setSelectedFlows] = useState<Set<string>>(new Set());
  const [selectedResult, setSelectedResult] = useState<FlowResult | undefined>(undefined);
  const [captureScreenshots, setCaptureScreenshots] = useState(false);
  const [captureSteps, setCaptureSteps] = useState(false);
  const [deviceIds, setDeviceIds] = useState<Record<Platform, string | undefined>>(() => ({
    web: undefined,
    android: undefined,
    ios: undefined,
  }));

  // Discover flows
  const { data: flowsData } = useQuery(orpc.tests.listFlows.queryOptions({ input: {} }));
  const flows = flowsData?.flows ?? [];

  // Poll run status when we have an active run
  const { data: statusData } = useQuery(
    orpc.tests.status.queryOptions({
      input: { runId: runId ?? "" },
      enabled: !!runId,
      refetchInterval: runId ? 1000 : false,
    }),
  );

  const isRunning = !!runId && statusData?.status === "running";
  const liveResults: FlowResult[] = (statusData?.results ?? []).map((r) => ({
    name: r.name,
    platform: r.platform,
    status: r.status === "passed" || r.status === "failed" ? r.status : "skipped",
    durationMs: r.durationMs,
    error: r.error ? { message: r.error.message } : undefined,
    attachments: r.attachments?.map((a) => ({
      name: a.name,
      contentType: a.contentType,
      url: "url" in a && typeof a.url === "string" ? a.url : a.path,
    })),
    steps: r.steps?.map((s) => ({
      command: s.command,
      status: s.status === "passed" ? "passed" : "failed",
      durationMs: s.durationMs,
      error: s.error,
      attachments: s.attachments?.map((a) => ({
        name: a.name,
        contentType: a.contentType,
        url: "url" in a && typeof a.url === "string" ? a.url : a.path,
      })),
    })),
  }));
  const runCompleted = statusData?.status === "completed";
  const progress = statusData?.progress;

  // Use live results when available, fall back to cached
  const results = liveResults.length > 0 ? liveResults : cachedResults;

  // Persist results to sessionStorage when run completes
  useEffect(() => {
    saveResults(liveResults, runCompleted);
  }, [runCompleted, liveResults.length]);

  const onRunStarted = useCallback(
    (newRunId: string) => {
      setRunId(newRunId);
      setCachedResults([]);
      saveSession({ runId: newRunId, results: [], platforms: [...platforms] });
    },
    [setRunId, setCachedResults, platforms],
  );

  const {
    isStarting,
    handleRun: executeRun,
    handleRerunFailed: executeRerunFailed,
  } = useRunExecution({
    platforms,
    selectedFlows,
    flowCount: flows.length,
    deviceIds,
    captureScreenshots,
    captureSteps,
    onRunStarted,
  });

  // Auto-select all flows on first load
  useEffect(() => {
    if (flows.length > 0 && selectedFlows.size === 0) {
      setSelectedFlows(new Set(flows.map((f) => f.name)));
    }
  }, [flows.length]);

  const handleRun = useCallback(async () => {
    setSelectedResult(undefined);
    await executeRun();
  }, [executeRun]);

  const handleRerunFailed = useCallback(async () => {
    setSelectedResult(undefined);
    await executeRerunFailed(results);
  }, [executeRerunFailed, results]);

  const handleDeviceSelect = useCallback((platform: Platform, id: string | undefined) => {
    setDeviceIds((prev) => ({ ...prev, [platform]: id }));
  }, []);

  const togglePlatform = useCallback((p: Platform) => {
    setPlatforms((prev) => {
      const next = new Set(prev);
      if (next.has(p)) {
        if (next.size > 1) next.delete(p);
      } else {
        next.add(p);
      }
      return next;
    });
  }, []);

  const toggleFlow = useCallback((name: string) => {
    setSelectedFlows((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    setSelectedFlows(new Set(flows.map((f) => f.name)));
  }, [flows]);

  const deselectAll = useCallback(() => {
    setSelectedFlows(new Set());
  }, []);

  const hasFailed = results.some((r) => r.status === "failed");

  const handleRemoveResult = useCallback(
    (index: number) => {
      const updated = results.filter((_, i) => i !== index);
      setCachedResults(updated);
      saveSession({ runId, results: updated, platforms: [...platforms] });
      if (selectedResult && results[index] === selectedResult) {
        setSelectedResult(undefined);
      }
    },
    [results, runId, platforms, selectedResult, setCachedResults],
  );

  const handleClearResults = useCallback(() => {
    clearSession();
    setSelectedResult(undefined);
  }, [clearSession]);

  return (
    <div
      className="flex flex-col gap-4 h-[calc(100vh-64px)]"
      {...studioTestId("studio-runner-page")}
    >
      {/* Toolbar */}
      <div className="flex items-center gap-4 flex-wrap" {...studioTestId("studio-runner-toolbar")}>
        <div className="flex items-center gap-2" {...studioTestId("studio-runner-platforms")}>
          <span
            className="text-xs text-zinc-400"
            {...studioTestId("studio-runner-platforms-label")}
          >
            Platforms:
          </span>
          {ALL_PLATFORMS.map((p) => (
            <button
              key={p}
              onClick={() => togglePlatform(p)}
              {...studioTestId(`studio-runner-platform-${p}`)}
              className={`px-3 py-1.5 rounded text-sm transition-colors ${
                platforms.has(p)
                  ? "bg-zinc-800 text-zinc-100 border border-zinc-600"
                  : "text-zinc-500 border border-zinc-800 hover:text-zinc-300 hover:border-zinc-700"
              }`}
            >
              {p}
            </button>
          ))}
        </div>

        <div
          className="flex items-center gap-3 border-l border-zinc-800 pl-4 ml-2"
          {...studioTestId("studio-runner-device-selectors")}
        >
          {[...platforms].map((p) => (
            <DeviceSelector
              key={p}
              platform={p}
              deviceId={deviceIds[p]}
              onSelect={handleDeviceSelect}
              testIdPrefix="studio-runner-device"
            />
          ))}
        </div>

        <div
          className="flex items-center gap-3 border-l border-zinc-800 pl-4 ml-2"
          {...studioTestId("studio-runner-capture-options")}
        >
          <label
            className="flex items-center gap-1.5 text-xs text-zinc-400 cursor-pointer select-none"
            {...studioTestId("studio-runner-capture-screenshots")}
          >
            <input
              type="checkbox"
              checked={captureScreenshots}
              onChange={(e) => setCaptureScreenshots(e.target.checked)}
              className="rounded border-zinc-600"
              {...studioTestId("studio-runner-capture-screenshots-input")}
            />
            Screenshots
          </label>
          <label
            className="flex items-center gap-1.5 text-xs text-zinc-400 cursor-pointer select-none"
            {...studioTestId("studio-runner-capture-steps")}
          >
            <input
              type="checkbox"
              checked={captureSteps}
              onChange={(e) => setCaptureSteps(e.target.checked)}
              className="rounded border-zinc-600"
              {...studioTestId("studio-runner-capture-steps-input")}
            />
            Step captures
          </label>
        </div>

        <div className="flex items-center gap-2 ml-auto" {...studioTestId("studio-runner-actions")}>
          {hasFailed && runCompleted && (
            <button
              onClick={() => {
                void handleRerunFailed();
              }}
              disabled={isStarting || isRunning}
              {...studioTestId("studio-runner-rerun-failed")}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded text-sm bg-zinc-800 text-zinc-400 border border-zinc-700 hover:text-zinc-200 transition-colors disabled:opacity-40"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Re-run Failed
            </button>
          )}
          <button
            onClick={() => {
              void handleRun();
            }}
            disabled={isStarting || isRunning || selectedFlows.size === 0 || platforms.size === 0}
            {...studioTestId("studio-runner-run")}
            className="flex items-center gap-1.5 px-4 py-1.5 rounded text-sm bg-emerald-600 text-white hover:bg-emerald-500 transition-colors disabled:opacity-40 disabled:cursor-default"
          >
            <Play className="w-3.5 h-3.5" />
            {isStarting ? "Starting..." : isRunning ? "Running..." : "Run"}
          </button>
        </div>
      </div>

      {/* 2-column grid */}
      <div
        className="grid grid-cols-1 lg:grid-cols-4 gap-4 flex-1 min-h-0"
        {...studioTestId("studio-runner-layout")}
      >
        {/* Left: Flow list */}
        <div
          className="bg-zinc-900 rounded-lg border border-zinc-800 min-h-0 overflow-hidden lg:col-span-1"
          {...studioTestId("studio-runner-flows-panel")}
        >
          <FlowList
            flows={flows}
            selectedFlows={selectedFlows}
            onToggleFlow={toggleFlow}
            onSelectAll={selectAll}
            onDeselectAll={deselectAll}
          />
        </div>

        {/* Right: Results with expandable details */}
        <div
          className="bg-zinc-900 rounded-lg border border-zinc-800 min-h-0 overflow-hidden lg:col-span-3"
          {...studioTestId("studio-runner-results-panel")}
        >
          <RunProgress
            results={results}
            isRunning={isRunning || isStarting}
            onSelectResult={setSelectedResult}
            onRemoveResult={handleRemoveResult}
            onClearResults={handleClearResults}
            selectedResult={selectedResult}
            progress={progress}
          />
        </div>
      </div>
    </div>
  );
}
