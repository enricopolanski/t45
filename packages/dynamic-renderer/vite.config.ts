import * as NodeURL from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

/** The engine's examples are outside this package, where Vite doesn't look for new files. */
const examples = NodeURL.fileURLToPath(
  new URL("../execution-engine/src/examples", import.meta.url),
);

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    { name: "watch-examples", configureServer: (server) => void server.watcher.add(examples) },
  ],
  resolve: { dedupe: ["react", "react-dom", "effect"] },
  server: { host: "127.0.0.1", port: 5744, strictPort: true },
});
