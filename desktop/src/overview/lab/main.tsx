/**
 * Entry point of the overview renderer's development harness (R-7). Built only
 * by `vite.overview-lab.config.ts`; not part of the browser explorer's or the
 * desktop's bundle.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { openSession } from "../../browser/api";
import OverviewLab from "./OverviewLab";
import "./lab.css";

const container = document.getElementById("root");
if (!container) {
  throw new Error("overview-lab.html must provide #root");
}

await openSession();

createRoot(container).render(
  <StrictMode>
    <OverviewLab />
  </StrictMode>,
);
