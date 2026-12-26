import { RecordedRun } from "./trace-player";
import { useState } from "react";
import {
  CheckCircle,
  XCircle,
  Loader2,
  Circle,
  X,
  Trash2,
  ChevronDown,
  ChevronRight,
  Image as ImageIcon,
  Filter,
} from "lucide-react";
import { studioTestId, toStudioTestIdSegment } from "@/lib/test-ids";

export interface Attachment {
  name: string;
  contentType: string;
  url: string;
}

export interface FlowResult {
  name: string;
  platform: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  error?: { message: string } | undefined;
  attachments?: Attachment[] | undefined;
  steps?:
    | Array<{
        command: string;
        status: "passed" | "failed";
        durationMs: number;
        error?: string | undefined;
        attachments?: Attachment[] | undefined;
      }>
    | undefined;
}

type Platform = "web" | "android" | "ios";
type StatusFilter = "passed" | "failed" | "skipped";

const STATUS_COLOR_BY_STATUS = {
  passed: "text-emerald-400",
  failed: "text-red-400",
  skipped: "text-zinc-500",
} satisfies Record<FlowResult["status"], string>;

function isPlatform(value: string): value is Platform {
  return value === "web" || value === "android" || value === "ios";
}

function toggleSetItem<T>(prev: Set<T>, item: T): Set<T> {
  const next = new Set(prev);
  if (next.has(item)) next.delete(item);
  else next.add(item);
  return next;
}

function ProgressBar({ platform, done, total }: { platform: string; done: number; total: number }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div
      className="flex items-center gap-2 text-xs"
      {...studioTestId(`studio-runner-progress-${platform}`)}
    >
      <span
        className="text-zinc-400 w-16"
        {...studioTestId(`studio-runner-progress-label-${platform}`)}
      >
        {platform}
      </span>
      <div className="flex-1 h-1.5 bg-zinc-800 rounded-full overflow-hidden">
        <div
          className="h-full bg-emerald-500 rounded-full transition-all duration-300"
          style={{ width: `${pct}%` }}
          {...studioTestId(`studio-runner-progress-bar-${platform}`)}
        />
      </div>
      <span
        className="text-zinc-500 tabular-nums w-20 text-right"
        {...studioTestId(`studio-runner-progress-value-${platform}`)}
      >
        {done}/{total} ({pct}%)
      </span>
    </div>
  );
}

function FilterToggle({
  label,
  active,
  onClick,
  color,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  color: string;
}) {
  return (
    <button
      onClick={onClick}
      {...studioTestId(`studio-runner-filter-${toStudioTestIdSegment(label)}`)}
      className={`px-2 py-0.5 rounded text-xs transition-colors border ${
        active ? `${color} border-current` : "text-zinc-600 border-zinc-800 hover:text-zinc-400"
      }`}
    >
      {label}
    </button>
  );
}

interface RunProgressProps {
  results: FlowResult[];
  isRunning: boolean;
  onSelectResult?: (result: FlowResult) => void;
  onRemoveResult?: (index: number) => void;
  onClearResults?: (() => void) | undefined;
  selectedResult?: FlowResult | undefined;
  progress?: Record<string, { done: number; total: number }> | undefined;
}

function StatusIcon({ status }: { status: FlowResult["status"] | "running" }) {
  switch (status) {
    case "passed":
      return <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />;
    case "failed":
      return <XCircle className="w-4 h-4 text-red-400 shrink-0" />;
    case "running":
      return <Loader2 className="w-4 h-4 text-blue-400 animate-spin shrink-0" />;
    case "skipped":
    default:
      return <Circle className="w-4 h-4 text-zinc-500 shrink-0" />;
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function ScreenshotList({
  attachments,
  testIdPrefix,
}: {
  attachments: Attachment[];
  testIdPrefix: string;
}) {
  const images = attachments.filter(
    (a) => a.contentType === "image/png" || a.contentType === "image/jpeg",
  );
  const [expanded, setExpanded] = useState<string | null>(null);

  if (images.length === 0) return null;

  return (
    <div {...studioTestId(`${testIdPrefix}-screenshots`)}>
      <div
        className="flex gap-2 overflow-x-auto pb-1"
        {...studioTestId(`${testIdPrefix}-thumbnails`)}
      >
        {images.map((img, i) => (
          <button
            key={i}
            onClick={() => setExpanded(expanded === img.url ? null : img.url)}
            className="shrink-0 rounded border border-zinc-700 hover:border-zinc-500 transition-colors overflow-hidden"
            {...studioTestId(`${testIdPrefix}-thumbnail-${toStudioTestIdSegment(img.name)}`)}
          >
            <img
              src={img.url}
              alt={img.name}
              loading="lazy"
              className="h-20 w-auto object-contain bg-zinc-900"
              {...studioTestId(
                `${testIdPrefix}-thumbnail-image-${toStudioTestIdSegment(img.name)}`,
              )}
            />
            <div
              className="text-[10px] text-zinc-500 px-1 py-0.5 truncate max-w-[100px]"
              {...studioTestId(`${testIdPrefix}-thumbnail-name-${toStudioTestIdSegment(img.name)}`)}
            >
              {img.name}
            </div>
          </button>
        ))}
      </div>
      {expanded && (
        <div
          className="mt-2 rounded border border-zinc-700 overflow-hidden cursor-pointer"
          onClick={() => setExpanded(null)}
          {...studioTestId(`${testIdPrefix}-expanded`)}
        >
          <img
            src={expanded}
            alt="Expanded screenshot"
            className="w-full h-auto bg-zinc-900"
            {...studioTestId(`${testIdPrefix}-expanded-image`)}
          />
        </div>
      )}
    </div>
  );
}

function ResultDetails({ result, resultKey }: { result: FlowResult; resultKey: string }) {
  const statusColor = STATUS_COLOR_BY_STATUS[result.status];

  return (
    <div
      className="p-3 space-y-3 border-t border-zinc-800 bg-zinc-800/20"
      {...studioTestId(`${resultKey}-details`)}
    >
      <div>
        <div className="flex items-center gap-3 text-xs" {...studioTestId(`${resultKey}-summary`)}>
          <span className="text-zinc-400" {...studioTestId(`${resultKey}-platform`)}>
            {result.platform}
          </span>
          <span className={statusColor} {...studioTestId(`${resultKey}-status`)}>
            {result.status}
          </span>
          <span className="text-zinc-500" {...studioTestId(`${resultKey}-duration`)}>
            {formatDuration(result.durationMs)}
          </span>
        </div>
      </div>

      {result.error && (
        <div
          className="rounded border border-red-900/50 bg-red-950/30 p-2"
          {...studioTestId(`${resultKey}-error`)}
        >
          <p
            className="text-xs font-medium text-red-400 mb-1"
            {...studioTestId(`${resultKey}-error-title`)}
          >
            Error
          </p>
          <pre
            className="text-xs text-red-300 whitespace-pre-wrap break-words font-mono"
            {...studioTestId(`${resultKey}-error-message`)}
          >
            {result.error.message}
          </pre>
        </div>
      )}

      {result.attachments && result.attachments.length > 0 && (
        <ScreenshotList
          attachments={result.attachments}
          testIdPrefix={`${resultKey}-attachments`}
        />
      )}

      <RecordedRun attachments={result.attachments ?? []} />
      {result.steps && result.steps.length > 0 && (
        <div {...studioTestId(`${resultKey}-steps`)}>
          <p
            className="text-xs font-medium text-zinc-400 mb-2"
            {...studioTestId(`${resultKey}-steps-title`)}
          >
            Steps
          </p>
          <div className="space-y-1" {...studioTestId(`${resultKey}-steps-list`)}>
            {result.steps.map((step, i) => (
              <div key={i} {...studioTestId(`${resultKey}-step-${i + 1}`)}>
                <div className="flex items-start gap-2 px-2 py-1.5 rounded bg-zinc-800/40">
                  {step.status === "passed" ? (
                    <CheckCircle className="w-3.5 h-3.5 text-emerald-400 mt-0.5 shrink-0" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-red-400 mt-0.5 shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        className="text-xs text-zinc-300 truncate"
                        {...studioTestId(`${resultKey}-step-command-${i + 1}`)}
                      >
                        {step.command}
                      </span>
                      {step.attachments && step.attachments.length > 0 && (
                        <ImageIcon className="w-3 h-3 text-zinc-500 shrink-0" />
                      )}
                      <span
                        className="text-[10px] text-zinc-500 tabular-nums shrink-0"
                        {...studioTestId(`${resultKey}-step-duration-${i + 1}`)}
                      >
                        {formatDuration(step.durationMs)}
                      </span>
                    </div>
                    {step.error && (
                      <p
                        className="text-[11px] text-red-400 mt-0.5 break-words"
                        {...studioTestId(`${resultKey}-step-error-${i + 1}`)}
                      >
                        {step.error}
                      </p>
                    )}
                  </div>
                </div>
                {step.attachments && step.attachments.length > 0 && (
                  <div
                    className="ml-6 mt-1 mb-2"
                    {...studioTestId(`${resultKey}-step-attachments-${i + 1}`)}
                  >
                    <ScreenshotList
                      attachments={step.attachments}
                      testIdPrefix={`${resultKey}-step-${i + 1}-attachments`}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

interface RunProgressHeaderProps {
  totalResults: number;
  isRunning: boolean;
  passed: number;
  failed: number;
  skipped: number;
  onClearResults?: (() => void) | undefined;
}

function RunProgressHeader({
  totalResults,
  isRunning,
  passed,
  failed,
  skipped,
  onClearResults,
}: RunProgressHeaderProps) {
  return (
    <div className="flex items-center justify-between px-4 py-2 border-b border-zinc-800 shrink-0">
      <h2
        className="text-sm font-semibold text-zinc-300"
        {...studioTestId("studio-runner-results-title")}
      >
        Results
      </h2>
      {(totalResults > 0 || isRunning) && (
        <div
          className="flex items-center gap-3 text-xs"
          {...studioTestId("studio-runner-results-summary")}
        >
          {isRunning && (
            <Loader2
              className="w-3.5 h-3.5 text-blue-400 animate-spin"
              {...studioTestId("studio-runner-results-running")}
            />
          )}
          {passed > 0 && (
            <span className="text-emerald-400" {...studioTestId("studio-runner-results-passed")}>
              {passed} passed
            </span>
          )}
          {failed > 0 && (
            <span className="text-red-400" {...studioTestId("studio-runner-results-failed")}>
              {failed} failed
            </span>
          )}
          {skipped > 0 && (
            <span className="text-zinc-500" {...studioTestId("studio-runner-results-skipped")}>
              {skipped} skipped
            </span>
          )}
          {totalResults > 0 && !isRunning && onClearResults && (
            <button
              onClick={onClearResults}
              className="text-zinc-500 hover:text-zinc-300 transition-colors ml-1"
              title="Clear all results"
              {...studioTestId("studio-runner-clear-results")}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface RunProgressFiltersProps {
  resultPlatforms: Platform[];
  platformFilter: Set<Platform>;
  statusFilter: Set<StatusFilter>;
  passed: number;
  failed: number;
  skipped: number;
  onTogglePlatform: (p: Platform) => void;
  onToggleStatus: (s: StatusFilter) => void;
  onClearFilters: () => void;
}

function RunProgressFilters({
  resultPlatforms,
  platformFilter,
  statusFilter,
  passed,
  failed,
  skipped,
  onTogglePlatform,
  onToggleStatus,
  onClearFilters,
}: RunProgressFiltersProps) {
  return (
    <div
      className="flex items-center gap-2 px-4 py-1.5 border-b border-zinc-800"
      {...studioTestId("studio-runner-filters")}
    >
      <Filter className="w-3 h-3 text-zinc-500" {...studioTestId("studio-runner-filters-icon")} />
      {resultPlatforms.map((p) => (
        <FilterToggle
          key={p}
          label={p}
          active={platformFilter.has(p)}
          onClick={() => onTogglePlatform(p)}
          color="text-blue-400"
        />
      ))}
      {resultPlatforms.length > 0 && <span className="text-zinc-800">|</span>}
      {passed > 0 && (
        <FilterToggle
          label="passed"
          active={statusFilter.has("passed")}
          onClick={() => onToggleStatus("passed")}
          color="text-emerald-400"
        />
      )}
      {failed > 0 && (
        <FilterToggle
          label="failed"
          active={statusFilter.has("failed")}
          onClick={() => onToggleStatus("failed")}
          color="text-red-400"
        />
      )}
      {skipped > 0 && (
        <FilterToggle
          label="skipped"
          active={statusFilter.has("skipped")}
          onClick={() => onToggleStatus("skipped")}
          color="text-zinc-400"
        />
      )}
      {(platformFilter.size > 0 || statusFilter.size > 0) && (
        <button
          onClick={onClearFilters}
          className="text-xs text-zinc-600 hover:text-zinc-400 ml-1"
          {...studioTestId("studio-runner-filters-clear")}
        >
          clear
        </button>
      )}
    </div>
  );
}

interface RunResultRowProps {
  result: FlowResult;
  originalIndex: number;
  isExpanded: boolean;
  isSelected: boolean;
  isRunning: boolean;
  onToggle: () => void;
  onRemove?: ((index: number) => void) | undefined;
}

function RunResultRow({
  result,
  originalIndex,
  isExpanded,
  isSelected,
  isRunning,
  onToggle,
  onRemove,
}: RunResultRowProps) {
  const resultTestId = `studio-runner-result-${toStudioTestIdSegment(
    `${result.name}-${result.platform}-${originalIndex}`,
  )}`;
  return (
    <div {...studioTestId(resultTestId)}>
      <div
        className={`group flex items-center gap-0.5 transition-colors ${
          isSelected ? "bg-zinc-800" : "hover:bg-zinc-800/50"
        }`}
        {...studioTestId(`${resultTestId}-row`)}
      >
        <button
          onClick={onToggle}
          className="flex-1 flex items-center gap-2.5 px-2 py-2 text-left min-w-0"
          {...studioTestId(`${resultTestId}-toggle`)}
        >
          {isExpanded ? (
            <ChevronDown className="w-4 h-4 text-zinc-500 shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-zinc-500 shrink-0" />
          )}
          <StatusIcon status={result.status} />
          <span
            className="text-sm text-zinc-200 truncate flex-1"
            {...studioTestId(`${resultTestId}-name`)}
          >
            {result.name}
          </span>
          <span className="text-xs text-zinc-500" {...studioTestId(`${resultTestId}-platform`)}>
            {result.platform}
          </span>
          <span
            className="text-xs text-zinc-500 tabular-nums"
            {...studioTestId(`${resultTestId}-duration`)}
          >
            {formatDuration(result.durationMs)}
          </span>
        </button>
        {onRemove && !isRunning && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onRemove(originalIndex);
            }}
            className="opacity-0 group-hover:opacity-100 p-2 mr-1 text-zinc-600 hover:text-zinc-300 transition-all shrink-0"
            title="Remove result"
            {...studioTestId(`${resultTestId}-remove`)}
          >
            <X className="w-3 h-3" />
          </button>
        )}
      </div>
      {isExpanded && (
        <div {...studioTestId(`${resultTestId}-details-container`)}>
          <ResultDetails result={result} resultKey={resultTestId} />
        </div>
      )}
    </div>
  );
}

export function RunProgress({
  results,
  isRunning,
  onSelectResult,
  onRemoveResult,
  onClearResults,
  selectedResult,
  progress,
}: RunProgressProps) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [platformFilter, setPlatformFilter] = useState<Set<Platform>>(new Set());
  const [statusFilter, setStatusFilter] = useState<Set<StatusFilter>>(new Set());

  const togglePlatformFilter = (p: Platform) => setPlatformFilter((prev) => toggleSetItem(prev, p));
  const toggleStatusFilter = (s: StatusFilter) => setStatusFilter((prev) => toggleSetItem(prev, s));
  const toggleExpand = (key: string) => setExpanded((prev) => toggleSetItem(prev, key));

  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;

  const filteredResults = results
    .map((result, originalIndex) => ({ result, originalIndex }))
    .filter(({ result: r }) => {
      if (platformFilter.size > 0 && (!isPlatform(r.platform) || !platformFilter.has(r.platform))) {
        return false;
      }
      return statusFilter.size === 0 || statusFilter.has(r.status);
    });

  const resultPlatforms = [...new Set(results.map((r) => r.platform))].filter(isPlatform);
  const showProgressBars = Boolean(progress && Object.keys(progress).length > 0 && isRunning);

  return (
    <div className="flex flex-col h-full" {...studioTestId("studio-runner-results")}>
      <RunProgressHeader
        totalResults={results.length}
        isRunning={isRunning}
        passed={passed}
        failed={failed}
        skipped={skipped}
        onClearResults={onClearResults}
      />

      {showProgressBars && progress && (
        <div
          className="px-4 py-2 space-y-1.5 border-b border-zinc-800"
          {...studioTestId("studio-runner-progress")}
        >
          {Object.entries(progress).map(([platform, { done, total }]) => (
            <ProgressBar key={platform} platform={platform} done={done} total={total} />
          ))}
        </div>
      )}

      {results.length > 0 && (
        <RunProgressFilters
          resultPlatforms={resultPlatforms}
          platformFilter={platformFilter}
          statusFilter={statusFilter}
          passed={passed}
          failed={failed}
          skipped={skipped}
          onTogglePlatform={togglePlatformFilter}
          onToggleStatus={toggleStatusFilter}
          onClearFilters={() => {
            setPlatformFilter(new Set());
            setStatusFilter(new Set());
          }}
        />
      )}

      <div className="flex-1 overflow-y-auto" {...studioTestId("studio-runner-results-scroll")}>
        {results.length === 0 && !isRunning && (
          <p
            className="text-sm text-zinc-500 px-2 py-4 text-center"
            {...studioTestId("studio-runner-results-empty")}
          >
            No results yet
          </p>
        )}
        {results.length === 0 && isRunning && (
          <p
            className="text-sm text-zinc-500 px-2 py-4 text-center flex items-center justify-center gap-2"
            {...studioTestId("studio-runner-results-running-message")}
          >
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            Running tests...
          </p>
        )}
        <div
          className="divide-y divide-zinc-800/50"
          {...studioTestId("studio-runner-results-list")}
        >
          {filteredResults.map(({ result, originalIndex }) => {
            const key = `${result.name}-${result.platform}-${originalIndex}`;
            const isSelected =
              selectedResult !== undefined &&
              selectedResult.name === result.name &&
              selectedResult.platform === result.platform;
            return (
              <RunResultRow
                key={key}
                result={result}
                originalIndex={originalIndex}
                isExpanded={expanded.has(key)}
                isSelected={isSelected}
                isRunning={isRunning}
                onToggle={() => {
                  onSelectResult?.(result);
                  toggleExpand(key);
                }}
                onRemove={onRemoveResult}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
