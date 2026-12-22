import "./index.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { ReadApp } from "./reading/ReadApp.tsx";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReadApp />
  </StrictMode>,
);
