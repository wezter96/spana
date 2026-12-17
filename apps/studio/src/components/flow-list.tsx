import { useState } from "react";
import { Play } from "lucide-react";
import { studioTestId, toStudioTestIdSegment } from "@/lib/test-ids";

interface Flow {
  name: string;
  tags: string[];
  platforms: string[];
}

interface FlowListProps {
  flows: Flow[];
  onPlay: (name: string) => void;
  busy: boolean;
  selectedFlows: Set<string>;
  onToggleFlow: (name: string) => void;
  onSelectAll: () => void;
  onDeselectAll: () => void;
}

export function FlowList({
  flows,
  onPlay,
  busy,
  selectedFlows,
  onToggleFlow,
  onSelectAll,
  onDeselectAll,
}: FlowListProps) {
  const [query, setQuery] = useState("");
  const visible = flows.filter((f) =>
    [f.name, ...f.tags].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  const allSelected = flows.length > 0 && flows.every((f) => selectedFlows.has(f.name));

  return (
    <div className="flex flex-col h-full" {...studioTestId("studio-runner-flow-list")}>
      <div className="flex items-center justify-between px-4 py-2 border-b border-zinc-800">
        <h2
          className="text-sm font-semibold text-zinc-300"
          {...studioTestId("studio-runner-flow-list-title")}
        >
          Flows
        </h2>
        <div className="flex gap-2">
          <button
            onClick={onSelectAll}
            disabled={allSelected}
            {...studioTestId("studio-runner-select-all")}
            className="text-xs text-zinc-400 hover:text-zinc-200 disabled:opacity-40 disabled:cursor-default"
          >
            Select all
          </button>
          <button
            onClick={onDeselectAll}
            disabled={selectedFlows.size === 0}
            {...studioTestId("studio-runner-deselect-all")}
            className="text-xs text-zinc-400 hover:text-zinc-200 disabled:opacity-40 disabled:cursor-default"
          >
            Deselect all
          </button>
        </div>
      </div>

      <input
        type="search"
        aria-label="Filter flows"
        placeholder="Filter by name or tag"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="m-2 text-sm bg-zinc-950 px-3 py-2 rounded-md border border-zinc-800"
      />
      <div
        className="flex-1 overflow-y-auto p-2"
        {...studioTestId("studio-runner-flow-list-scroll")}
      >
        {flows.length === 0 && (
          <p
            className="text-sm text-zinc-500 px-2 py-4 text-center"
            {...studioTestId("studio-runner-flow-list-empty")}
          >
            No flows discovered
          </p>
        )}
        {visible.map((flow) => (
          <div className="flex items-center" key={flow.name}>
            <button
              type="button"
              disabled={busy}
              onClick={() => onPlay(flow.name)}
              aria-label={`Run ${flow.name}`}
              title="Run only this flow"
              className="p-1.5 rounded text-emerald-400 hover:bg-zinc-800 disabled:opacity-40"
            >
              <Play size={14} />
            </button>
            <label
              {...studioTestId(`studio-runner-flow-${toStudioTestIdSegment(flow.name)}`)}
              className="flex min-w-0 flex-1 items-start gap-2.5 px-2 py-1.5 rounded hover:bg-zinc-800/50 cursor-pointer"
            >
              <input
                type="checkbox"
                checked={selectedFlows.has(flow.name)}
                onChange={() => onToggleFlow(flow.name)}
                {...studioTestId(`studio-runner-flow-checkbox-${toStudioTestIdSegment(flow.name)}`)}
                className="mt-0.5 accent-emerald-500"
              />
              <div className="min-w-0">
                <span
                  className="text-sm text-zinc-200 block truncate"
                  {...studioTestId(`studio-runner-flow-name-${toStudioTestIdSegment(flow.name)}`)}
                >
                  {flow.name}
                </span>
                {flow.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-0.5">
                    {flow.tags.map((tag) => (
                      <span
                        key={tag}
                        {...studioTestId(
                          `studio-runner-flow-tag-${toStudioTestIdSegment(flow.name)}-${toStudioTestIdSegment(tag)}`,
                        )}
                        className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </label>
          </div>
        ))}
      </div>
    </div>
  );
}
