import { useState, useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { orpc } from "@/lib/client";
import { DeviceSelector } from "@/components/device-selector";
import { DeviceScreenshot } from "@/components/device-screenshot";
import { ElementDetails } from "@/components/element-details";
import { ElementTree } from "@/components/element-tree";
import { RefreshCw, Radio } from "lucide-react";
import { elementsAtPoint, getElementByPath } from "@/lib/element-tree";
import { studioTestId } from "@/lib/test-ids";

type Platform = "web" | "android" | "ios";

interface SelectorItem {
  strategy: string;
  value: string;
}

interface SelectableElement {
  resourceId?: string | undefined;
  accessibilityLabel?: string | undefined;
  text?: string | undefined;
}

function appendServerSelectors(
  selectorsData: readonly object[] | undefined,
  out: SelectorItem[],
): void {
  if (!selectorsData) return;
  for (const entry of selectorsData) {
    if (
      "strategy" in entry &&
      "value" in entry &&
      typeof entry.strategy === "string" &&
      typeof entry.value === "string"
    ) {
      out.push({ strategy: entry.strategy, value: entry.value });
    }
  }
}

function buildElementSelectors(
  selectedElement: SelectableElement | undefined,
  selectorsData: readonly object[] | undefined,
): SelectorItem[] {
  if (!selectedElement) return [];
  const selectors: SelectorItem[] = [];
  if (selectedElement.resourceId) {
    selectors.push({ strategy: "resourceId", value: selectedElement.resourceId });
  }
  if (selectedElement.accessibilityLabel) {
    selectors.push({ strategy: "accessibility", value: selectedElement.accessibilityLabel });
  }
  if (selectedElement.text) {
    selectors.push({ strategy: "text", value: selectedElement.text });
  }
  appendServerSelectors(selectorsData, selectors);
  return selectors;
}

export function InspectorPage() {
  const [platform, setPlatform] = useState<Platform>("web");
  const [deviceId, setDeviceId] = useState<string | undefined>(undefined);
  const [liveMode, setLiveMode] = useState(false);
  const [selectedPath, setSelectedPath] = useState<number[] | undefined>(undefined);
  const [hoveredPath, setHoveredPath] = useState<number[] | undefined>(undefined);

  const inspectorInput = { platform, deviceId };

  const { data: screenshotData, refetch: refetchScreenshot } = useQuery(
    orpc.inspector.screenshot.queryOptions({
      input: inspectorInput,
      refetchInterval: liveMode ? 1000 : false,
    }),
  );

  const { data: hierarchyData, refetch: refetchHierarchy } = useQuery(
    orpc.inspector.hierarchy.queryOptions({
      input: inspectorInput,
      refetchInterval: liveMode ? 2000 : false,
    }),
  );

  const { data: selectorsData } = useQuery(
    orpc.inspector.selectors.queryOptions({
      input: inspectorInput,
      enabled: !!hierarchyData,
    }),
  );

  const root = hierarchyData;
  const selectedElement = root && selectedPath ? getElementByPath(root, selectedPath) : undefined;
  const hoveredElement = root && hoveredPath ? getElementByPath(root, hoveredPath) : undefined;
  const elementSelectors = buildElementSelectors(selectedElement, selectorsData);

  const handleDeviceSelect = useCallback((p: Platform, id: string | undefined) => {
    setPlatform(p);
    setDeviceId(id);
    setSelectedPath(undefined);
    setHoveredPath(undefined);
  }, []);

  const handleClickPoint = useCallback(
    (x: number, y: number) => {
      if (!root) return;
      const matches = elementsAtPoint(root, x, y);
      const first = matches[0];
      if (first) {
        setSelectedPath(first.path);
      }
    },
    [root],
  );

  const handleHoverPoint = useCallback(
    (x: number, y: number) => {
      if (!root) return;
      const matches = elementsAtPoint(root, x, y);
      const first = matches[0];
      if (first) {
        setHoveredPath(first.path);
      } else {
        setHoveredPath(undefined);
      }
    },
    [root],
  );

  const handleHoverEnd = useCallback(() => {
    setHoveredPath(undefined);
  }, []);

  const handleTreeSelect = useCallback((path: number[]) => {
    setSelectedPath(path);
  }, []);

  const handleRefresh = useCallback(() => {
    void refetchScreenshot();
    void refetchHierarchy();
  }, [refetchScreenshot, refetchHierarchy]);

  return (
    <div
      className="flex flex-col gap-4 h-[calc(100vh-64px)]"
      {...studioTestId("studio-inspector-page")}
    >
      {/* Toolbar */}
      <div
        className="flex items-center gap-4 flex-wrap"
        {...studioTestId("studio-inspector-toolbar")}
      >
        <DeviceSelector
          platform={platform}
          deviceId={deviceId}
          onSelect={handleDeviceSelect}
          testIdPrefix="studio-inspector-device"
        />

        <div
          className="flex items-center gap-2 ml-auto"
          {...studioTestId("studio-inspector-actions")}
        >
          <button
            onClick={() => setLiveMode(!liveMode)}
            {...studioTestId("studio-inspector-live")}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded text-sm transition-colors ${
              liveMode
                ? "bg-emerald-600/20 text-emerald-400 border border-emerald-600/40"
                : "bg-zinc-800 text-zinc-400 border border-zinc-700 hover:text-zinc-200"
            }`}
          >
            <Radio className={`w-3.5 h-3.5 ${liveMode ? "animate-pulse" : ""}`} />
            Live
          </button>

          <button
            onClick={handleRefresh}
            {...studioTestId("studio-inspector-refresh")}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded text-sm bg-zinc-800 text-zinc-400 border border-zinc-700 hover:text-zinc-200 transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {/* Main content grid */}
      <div
        className="grid grid-cols-1 lg:grid-cols-[1fr_350px] gap-4 flex-1 min-h-0"
        {...studioTestId("studio-inspector-layout")}
      >
        {/* Screenshot */}
        <div
          className="min-h-0 overflow-auto"
          {...studioTestId("studio-inspector-screenshot-panel")}
        >
          <DeviceScreenshot
            image={screenshotData?.image}
            selectedBounds={selectedElement?.bounds}
            hoveredBounds={hoveredElement?.bounds}
            onClickPoint={handleClickPoint}
            onHoverPoint={handleHoverPoint}
            onHoverEnd={handleHoverEnd}
            testIdPrefix="studio-inspector-screenshot"
          />
        </div>

        {/* Element Details */}
        <div
          className="bg-zinc-900 rounded-lg border border-zinc-800 min-h-0 overflow-hidden"
          {...studioTestId("studio-inspector-details-panel")}
        >
          <div
            className="px-4 py-2 border-b border-zinc-800"
            {...studioTestId("studio-inspector-details-header")}
          >
            <h2
              className="text-sm font-semibold text-zinc-300"
              {...studioTestId("studio-inspector-details-title")}
            >
              Element Details
            </h2>
          </div>
          <ElementDetails element={selectedElement} selectors={elementSelectors} />
        </div>
      </div>

      {/* Element Tree */}
      <div
        className="bg-zinc-900 rounded-lg border border-zinc-800 h-[250px] min-h-0 overflow-hidden"
        {...studioTestId("studio-inspector-tree-panel")}
      >
        <ElementTree root={root} selectedPath={selectedPath} onSelect={handleTreeSelect} />
      </div>
    </div>
  );
}
