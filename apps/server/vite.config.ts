import "vite-plus/test/config";
import { defineConfig, mergeConfig } from "vite-plus";

import baseConfig from "../../vite.base.config.ts";

const serverTestTimeout = 5_000;

export default mergeConfig(
  baseConfig,
  defineConfig({
    run: {
      tasks: {
        dev: {
          command: 'vp pack --watch --on-success "node dist/bin.mjs"',
          cache: false,
        },
        "build:bundle": {
          command: "vp pack",
          dependsOn: ["@t45/charts#build"],
          cache: {
            env: ["BUILD_SHA"],
            output: ["dist/bin.mjs", "dist/bin.mjs.map"],
          },
        },
        test: { command: "vp test run", dependsOn: ["@t45/charts#build"] },
        // Wrangler bundles what `@t45/charts` last built, so both start from its build.
        "cloudflare:dev": {
          command: "wrangler dev",
          dependsOn: ["@t45/charts#build"],
          cache: false,
        },
        "cloudflare:deploy": {
          command: "wrangler deploy",
          dependsOn: ["@t45/charts#build"],
          cache: false,
        },
        build: {
          command: "node scripts/build.ts",
          dependsOn: ["build:bundle", "@t45/web#build"],
          cache: { output: ["dist/client/**"] },
        },
      },
    },
    pack: {
      entry: { bin: "src/bin.ts" },
      outputOptions: { codeSplitting: false },
      outDir: "dist",
      sourcemap: true,
      // The single-file bundle overwrites bin.mjs and its map; cleaning would also delete dist/client, which the
      // build copies there and the E2E agent apps serve, whenever a dev server repacks.
      clean: false,
      deps: {
        alwaysBundle: (id: string) => !id.startsWith("node:"),
        onlyBundle: false,
      },
      banner: {
        js: "#!/usr/bin/env node\n",
      },
      define: process.env.BUILD_SHA
        ? { "process.env.BUILD_SHA": JSON.stringify(process.env.BUILD_SHA) }
        : {},
    },
    test: {
      maxWorkers: "100%",
      name: "server",
      include: ["scripts/**/*.test.ts", "src/**/*.test.ts"],
      hookTimeout: serverTestTimeout,
      testTimeout: serverTestTimeout,
    },
  }),
);
