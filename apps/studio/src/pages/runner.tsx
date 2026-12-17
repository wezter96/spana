import { toast } from "sonner";
import { OpenTrace } from "../components/trace-player";
import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { orpc, client } from "@/lib/client";
import { FlowList } from "@/components/flow-list";
import { RunProgress, type Attachment, type FlowResult } from "@/components/run-progress";
import { DeviceSelector } from "../components/device-selector.js";
import { Play, RotateCcw } from "lucide-react";
import { studioTestId } from "@/lib/test-ids";

type Platform = "web" | "android" | "ios";

const ALL_PLATFORMS: Platform[] = ["web", "android", "ios"];
const SESSION_KEY = "spana-studio-runner";

interface RunnerSessionData {
  runId: string | null;
  results: FlowResult[];
  platforms: Platform[];
}

function defaultRunnerSession(): RunnerSessionData {
  return { runId: null, results: [], platforms: ["web"] };
}

function isPlatform(value: unknown): value is Platform {
  return value === "web" || value === "android" || value === "ios";
}

function isPlainObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFlowStatus(value: unknown): value is FlowResult["status"] {
  return value === "passed" || value === "failed" || value === "skipped";
}

function isFlowResultLike(value: unknown): value is FlowResult {
  if (!isPlainObject(value)) return false;
  if (!("name" in value) || typeof value.name !== "string") return false;
  if (!("platform" in value) || typeof value.platform !== "string") return false;
  if (!("status" in value) || !isFlowStatus(value.status)) return false;
  return "durationMs" in value && typeof value.durationMs === "number";
}

function isRunnerSessionData(value: unknown): value is RunnerSessionData {
  if (!isPlainObject(value)) return false;
  if (!("runId" in value) || (value.runId !== null && typeof value.runId !== "string")) {
    return false;
  }
  if (!("platforms" in value) || !Array.isArray(value.platforms)) return false;
  if (!value.platforms.every(isPlatform)) return false;
  if (!("results" in value) || !Array.isArray(value.results)) return false;
  return value.results.every(isFlowResultLike);
}

function parseJson(raw: string | null): RunnerSessionData {
  if (!raw) return defaultRunnerSession();
  const parsed: unknown = JSON.parse(raw);
  return isRunnerSessionData(parsed) ? parsed : defaultRunnerSession();
}

function loadSession(): RunnerSessionData {
  try {
    return parseJson(sessionStorage.getItem(SESSION_KEY));
  } catch {
    return defaultRunnerSession();
  }
}

function saveSession(data: RunnerSessionData) {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(data));
  } catch {
    // storage full or unavailable
  }
}

interface RawAttachment {
  name: string;
  contentType: string;
  path: string;
  url?: string;
}

interface RawStatusResult {
  name: string;
  platform: string;
  status: string;
  durationMs: number;
  error?: { message: string };
  attachments?: RawAttachment[];
  steps?: Array<{
    command: string;
    status: string;
    durationMs: number;
    error?: string;
    attachments?: RawAttachment[];
  }>;
}

function mapAttachments(attachments: RawAttachment[] | undefined): Attachment[] | undefined {
  return attachments?.map((a) => ({
    name: a.name,
    contentType: a.contentType,
    url: typeof a.url === "string" ? a.url : a.path,
  }));
}

function mapStatusResults(results: RawStatusResult[] | undefined): FlowResult[] {
  if (!results) return [];
  return results.map((r) => ({
    name: r.name,
    platform: r.platform,
    status: r.status === "passed" || r.status === "failed" ? r.status : "skipped",
    durationMs: r.durationMs,
    error: r.error ? { message: r.error.message } : undefined,
    attachments: mapAttachments(r.attachments),
    steps: r.steps?.map((s) => ({
      command: s.command,
      status: s.status === "passed" ? "passed" : "failed",
      durationMs: s.durationMs,
      error: s.error,
      attachments: mapAttachments(s.attachments),
    })),
  }));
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
  record: RecordingMode;
  onRunStarted: (runId: string) => void;
}) {
  const [isStarting, setIsStarting] = useState(false);

  const handleRun = useCallback(
    async (only?: string[]) => {
      const names = only ?? [...opts.selectedFlows];
      if (opts.platforms.size === 0 || names.length === 0) return;
      setIsStarting(true);
      try {
        const allSelected = !only && opts.selectedFlows.size === opts.flowCount;
        const devices = [...opts.platforms].flatMap((p) => {
          const deviceId = opts.deviceIds[p];
          return deviceId ? [{ platform: p, deviceId }] : [];
        });
        const result = await client.tests.run({
          platforms: [...opts.platforms],
          grep: allSelected
            ? undefined
            : "/^(?:" +
              names.map((name) => name.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") +
              ")(?: @|$)/",
          record:
            opts.record === "all" || (opts.record === "auto" && (names.length === 1 || !!only)),
          captureScreenshots: opts.captureScreenshots || undefined,
          captureSteps: opts.captureSteps || undefined,
          devices: devices.length > 0 ? devices : undefined,
        });
        opts.onRunStarted(result.runId);
      } catch (error) {
        toast.error(String(error));
      } finally {
        setIsStarting(false);
      }
    },
    [
      opts.platforms,
      opts.selectedFlows,
      opts.flowCount,
      opts.deviceIds,
      opts.captureScreenshots,
      opts.captureSteps,
      opts.record,
      opts.onRunStarted,
    ],
  );

  const handleRerunFailed = useCallback(
    (failedResults: FlowResult[]) =>
      handleRun(failedResults.filter((r) => r.status === "failed").map((r) => r.name)),
    [handleRun],
  );
  return { isStarting, handleRun, handleRerunFailed };
}

interface RunnerToolbarProps {
  platforms: Set<Platform>;
  deviceIds: Record<Platform, string | undefined>;
  captureScreenshots: boolean;
  captureSteps: boolean;
  record: RecordingMode;
  hasFailed: boolean;
  runCompleted: boolean;
  isStarting: boolean;
  isRunning: boolean;
  canRun: boolean;
  onTogglePlatform: (p: Platform) => void;
  onDeviceSelect: (platform: Platform, id: string | undefined) => void;
  onCaptureScreenshotsChange: (checked: boolean) => void;
  onCaptureStepsChange: (checked: boolean) => void;
  onRerunFailed: () => void;
  onRun: () => void;
  onRecord: (value: RecordingMode) => void;
  runText: string;
}

function RunnerToolbar({
  platforms,
  deviceIds,
  captureScreenshots,
  captureSteps,
  hasFailed,
  runCompleted,
  isStarting,
  isRunning,
  canRun,
  onTogglePlatform,
  onDeviceSelect,
  onCaptureScreenshotsChange,
  onCaptureStepsChange,
  onRerunFailed,
  onRun,
  record,
  onRecord,
  runText,
}: RunnerToolbarProps) {
  const runLabel = isStarting ? "Starting..." : isRunning ? "Running..." : runText;
  return (
    <div className="flex items-center gap-4 flex-wrap" {...studioTestId("studio-runner-toolbar")}>
      <div className="flex items-center gap-2" {...studioTestId("studio-runner-platforms")}>
        <span className="text-xs text-zinc-400" {...studioTestId("studio-runner-platforms-label")}>
          Platforms:
        </span>
        {ALL_PLATFORMS.map((p) => (
          <button
            key={p}
            onClick={() => onTogglePlatform(p)}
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
            onSelect={onDeviceSelect}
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
            onChange={(e) => onCaptureScreenshotsChange(e.target.checked)}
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
            onChange={(e) => onCaptureStepsChange(e.target.checked)}
            className="rounded border-zinc-600"
            {...studioTestId("studio-runner-capture-steps-input")}
          />
          Step captures
        </label>
      </div>

      <label className="flex items-center gap-2 text-xs text-zinc-300">
        Video &amp; trace
        <select
          value={record}
          className="bg-zinc-800 rounded px-2 py-1"
          onChange={(e) => {
            const mode = e.target.value;
            if (mode === "auto" || mode === "all" || mode === "off") onRecord(mode);
          }}
        >
          <option value="auto">Single tests &amp; retries</option>
          <option value="all">All runs</option>
          <option value="off">Off</option>
        </select>
      </label>
      <OpenTrace />
      <div className="flex items-center gap-2 ml-auto" {...studioTestId("studio-runner-actions")}>
        {hasFailed && runCompleted && (
          <button
            onClick={onRerunFailed}
            disabled={isStarting || isRunning}
            {...studioTestId("studio-runner-rerun-failed")}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded text-sm bg-zinc-800 text-zinc-400 border border-zinc-700 hover:text-zinc-200 transition-colors disabled:opacity-40"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Re-run Failed
          </button>
        )}
        <button
          onClick={onRun}
          disabled={!canRun}
          {...studioTestId("studio-runner-run")}
          className="flex items-center gap-1.5 px-4 py-1.5 rounded text-sm bg-emerald-600 text-white hover:bg-emerald-500 transition-colors disabled:opacity-40 disabled:cursor-default"
        >
          <Play className="w-3.5 h-3.5" />
          {runLabel}
        </button>
      </div>
    </div>
  );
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
  const [record, setRecord] = useState<RecordingMode>("auto");
  const [captureSteps, setCaptureSteps] = useState(false);
  const [deviceIds, setDeviceIds] = useState<Record<Platform, string | undefined>>(() => ({
    web: undefined,
    android: undefined,
    ios: undefined,
  }));

  const { data: flowsData } = useQuery(orpc.tests.listFlows.queryOptions({ input: {} }));
  const flows = flowsData?.flows ?? [];

  // Results are append-only for a run. Keep earlier steps in the query cache
  // so a long suite only transfers each result once.
  const { data: statusData, error: statusError } = useQuery({
    queryKey: ["studio-run", runId],
    enabled: !!runId,
    queryFn: async ({ client: cache, queryKey }) => {
      const previous =
        cache.getQueryData<Awaited<ReturnType<typeof client.tests.status>>>(queryKey);
      const results = previous?.results ?? [];
      const next = await client.tests.status({ runId: runId ?? "", offset: results.length });
      if (next.status === "not_found") return next;
      return { ...next, results: next.results.length ? results.concat(next.results) : results };
    },
    refetchInterval: (query) => (query.state.data?.status === "running" ? 600 : false),
  });

  const isRunning = !!runId && !statusError && (!statusData || statusData.status === "running");
  const liveResults = useMemo(() => mapStatusResults(statusData?.results), [statusData?.results]);
  const runCompleted = statusData?.status === "completed";
  const progress = statusData?.progress;
  const results = liveResults.length > 0 ? liveResults : cachedResults;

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
    record,
    onRunStarted,
  });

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

  const canRun = !isStarting && !isRunning && selectedFlows.size > 0 && platforms.size > 0;

  return (
    <div
      className="flex flex-col gap-4 h-[calc(100vh-64px)]"
      {...studioTestId("studio-runner-page")}
    >
      {statusError && <p role="alert">Could not read the run. {statusError.message}</p>}
      {statusData && "failure" in statusData && statusData.failure && (
        <div role="alert" className="text-sm text-red-300">
          {statusData.failure}
        </div>
      )}
      <RunnerToolbar
        runText={
          selectedFlows.size === flows.length ? "Run all" : `Run selected (${selectedFlows.size})`
        }
        record={record}
        onRecord={setRecord}
        platforms={platforms}
        deviceIds={deviceIds}
        captureScreenshots={captureScreenshots}
        captureSteps={captureSteps}
        hasFailed={hasFailed}
        runCompleted={runCompleted}
        isStarting={isStarting}
        isRunning={isRunning}
        canRun={canRun}
        onTogglePlatform={togglePlatform}
        onDeviceSelect={handleDeviceSelect}
        onCaptureScreenshotsChange={setCaptureScreenshots}
        onCaptureStepsChange={setCaptureSteps}
        onRerunFailed={() => {
          void handleRerunFailed();
        }}
        onRun={() => {
          void handleRun();
        }}
      />

      <div
        className="grid grid-cols-1 lg:grid-cols-4 gap-4 flex-1 min-h-0"
        {...studioTestId("studio-runner-layout")}
      >
        <div
          className="bg-zinc-900 rounded-lg border border-zinc-800 min-h-0 overflow-hidden lg:col-span-1"
          {...studioTestId("studio-runner-flows-panel")}
        >
          <FlowList
            busy={isStarting || isRunning}
            onPlay={(name) => {
              setSelectedResult(undefined);
              void executeRun([name]);
            }}
            flows={flows}
            selectedFlows={selectedFlows}
            onToggleFlow={toggleFlow}
            onSelectAll={selectAll}
            onDeselectAll={deselectAll}
          />
        </div>

        <div
          className="bg-zinc-900 rounded-lg border border-zinc-800 min-h-0 overflow-hidden lg:col-span-3"
          {...studioTestId("studio-runner-results-panel")}
        >
          <RunProgress
            key={runId}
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

type RecordingMode = "auto" | "all" | "off";
