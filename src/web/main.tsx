import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { WorkerPoolContextProvider } from "@pierre/diffs/react";
import "@fontsource-variable/newsreader/standard.css";
import "@fontsource-variable/newsreader/standard-italic.css";
import "@fontsource/libertinus-mono";
import "@fontsource/courier-prime/400.css";
import "@fontsource/courier-prime/700.css";
import "@fontsource/courier-prime/400-italic.css";
import "@fontsource/courier-prime/700-italic.css";
import { App } from "./App.js";
import { createDiffWorker, DIFF_HIGHLIGHTER_OPTIONS } from "./lib/diffCache.js";
import "./styles.css";

const WORKER_POOL_OPTIONS = {
  workerFactory: createDiffWorker,
  totalASTLRUCacheSize: 120,
  mainThreadMaxCharacters: 40_000,
};

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found");
}

createRoot(rootEl).render(
  <StrictMode>
    <WorkerPoolContextProvider
      poolOptions={WORKER_POOL_OPTIONS}
      highlighterOptions={DIFF_HIGHLIGHTER_OPTIONS}
    >
      <App />
    </WorkerPoolContextProvider>
  </StrictMode>,
);
