import { StrictMode, useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "./lib/query";
import { InspectorPage } from "./pages/inspector";
import { RunnerPage } from "./pages/runner";
import { RecorderPage } from "./pages/recorder";
import { Toaster } from "sonner";
import { studioTestId } from "./lib/test-ids";
import "./index.css";

type Page = "inspector" | "runner" | "recorder";

function App() {
  const [page, setPage] = useState<Page>(
    window.location.hash === "#runner" ? "runner" : "inspector",
  );

  useEffect(() => {
    console.log("[studio] App mounted, page:", page);
  }, [page]);

  return (
    <QueryClientProvider client={queryClient}>
      <div
        className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col"
        {...studioTestId("studio-app")}
      >
        <header className="border-b border-zinc-800 px-6 py-3 flex items-center gap-6">
          <h1 className="text-lg font-bold" {...studioTestId("studio-title")}>
            Spana Studio
          </h1>
          <nav className="flex gap-1" {...studioTestId("studio-nav")}>
            <button
              onClick={() => setPage("inspector")}
              {...studioTestId("studio-nav-inspector")}
              className={`px-3 py-1.5 rounded text-sm ${
                page === "inspector"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Inspector
            </button>
            <button
              onClick={() => setPage("runner")}
              {...studioTestId("studio-nav-runner")}
              className={`px-3 py-1.5 rounded text-sm ${
                page === "runner"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Test Runner
            </button>
            <button
              onClick={() => setPage("recorder")}
              {...studioTestId("studio-nav-recorder")}
              className={`px-3 py-1.5 rounded text-sm ${
                page === "recorder"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Recorder
            </button>
          </nav>
        </header>
        <main className="flex-1 p-6" {...studioTestId("studio-main")}>
          <div className={page === "inspector" ? "" : "hidden"}>
            {page === "inspector" && <InspectorPage />}
          </div>
          <div className={page === "runner" ? "" : "hidden"}>
            <RunnerPage />
          </div>
          <div className={page === "recorder" ? "" : "hidden"}>
            <RecorderPage />
          </div>
        </main>
      </div>
      <Toaster theme="dark" />
    </QueryClientProvider>
  );
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Missing #root element");
createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
