import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: "node scripts/build.ts",
        cache: {
          input: [{ auto: true }, "!dist/**"],
          output: ["dist/programs.mjs"],
        },
      },
      test: {
        command: "vp test run --config ../../vite.base.config.ts --dir .",
      },
    },
  },
});
