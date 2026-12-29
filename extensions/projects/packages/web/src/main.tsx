import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.tsx";
import { startBridge } from "./bridge.ts";
import { store } from "./store.ts";
import "./styles.css";

store.start();
void startBridge().then(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
