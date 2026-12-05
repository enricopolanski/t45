import { BROWSER_REPLAY_ENV, CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";
import * as Struct from "effect/Struct";

/** A capability whose browser runs elsewhere, reached over CDP, as `web-browser` and its kin. */
export const isBrowserCapability = (capability: Capability) =>
  capability.environment?.PLAYWRIGHT_MCP_CDP_ENDPOINT !== undefined;

const HAR_FILE = "browser-replay.har";
const INIT_PAGE_FILE = "browser-replay.cjs";

/**
 * Playwright CLI runs it in each new tab: the tab's context answers from the HAR alone and aborts
 * every request it doesn't hold, so nothing reaches the web.
 */
const INIT_PAGE = `const contexts = new WeakSet();
exports.default = async ({ page }) => {
  const context = page.context();
  if (contexts.has(context)) return;
  contexts.add(context);
  await context.routeFromHAR(process.env.${BROWSER_REPLAY_ENV}, { notFound: "abort" });
};
`;

/**
 * The browser capability as a benchmark attempt gets it: the same programs and note, driving the
 * VM's own headless Chromium, which serves only the case's captured pages. Its live endpoint,
 * hosts and secrets are gone, so a replayed run can't browse anything else.
 */
export const replayBrowser = (capability: Capability, har: string): Capability => ({
  ...Struct.omit(capability, ["environment", "hosts", "secrets"]),
  files: { ...capability.files, [HAR_FILE]: har, [INIT_PAGE_FILE]: INIT_PAGE },
  environment: {
    [BROWSER_REPLAY_ENV]: `${CAPABILITIES_DIR}/${HAR_FILE}`,
    PLAYWRIGHT_MCP_INIT_PAGE: `${CAPABILITIES_DIR}/${INIT_PAGE_FILE}`,
    // The agent image's Debian Chromium; the agent user can't run its sandbox.
    PLAYWRIGHT_MCP_EXECUTABLE_PATH: "/usr/bin/chromium",
    PLAYWRIGHT_MCP_SANDBOX: "false",
    PLAYWRIGHT_MCP_HEADLESS: "true",
    // Requests a service worker makes bypass the HAR routes.
    PLAYWRIGHT_MCP_BLOCK_SERVICE_WORKERS: "true",
  },
});
