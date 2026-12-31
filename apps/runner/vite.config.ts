import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      test: {
        command:
          "vp test run --config ../../vite.base.config.ts --dir tests --exclude '**/docker/**'",
        dependsOn: ["@t45/charts#build"],
        // To cache, Vite+ loads a library into every process, which needs file descriptors of its own:
        // a process that a test leaves without any then blocks.
        cache: false,
      },
      // Fails without Docker, so the checks of a commit leave it out.
      "test:docker": {
        command: "vp test run --config ../../vite.base.config.ts --dir tests/docker",
        dependsOn: ["@t45/charts#build"],
        cache: false,
      },
    },
  },
});
