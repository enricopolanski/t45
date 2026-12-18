import "@xyflow/react/base.css";
import "./index.css";

import { ReactFlowProvider } from "@xyflow/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { ReadApp } from "./reading/ReadApp.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReactFlowProvider>
      <ReadApp />
    </ReactFlowProvider>
  </StrictMode>,
);
