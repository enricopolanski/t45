import { CAPABILITIES_DIR, Capability } from "@t45/contracts/models/Capability";

/**
 * Browserless's Amsterdam fleet, the closest to Germany: with a German residential IP, and it solves
 * CAPTCHAs and Cloudflare's checks by itself.
 */
export const BROWSERLESS = {
  host: "production-ams.browserless.io",
  endpoint:
    "wss://production-ams.browserless.io/stealth?proxy=residential&proxyCountry=de&proxyLocaleMatch=1&solveCaptchas=true",
  secret: "BROWSERLESS_TOKEN",
} as const;

/**
 * The VM's own Chromium, and for sites that turn it away a Browserless Cloud browser with a German
 * residential IP that solves CAPTCHAs. Playwright CLI in the VM connects to that one over CDP; the
 * token is substituted on the way out. An agent needs an open network for its own Chromium.
 */
export const webBrowser = Capability.make({
  id: "web-browser",
  name: "Web browser",
  description:
    "Visits websites in the agent's own browser, or in a cloud browser with a German residential IP when a site blocks it.",
  hosts: [BROWSERLESS.host],
  secrets: [BROWSERLESS.secret],
  environment: {
    PLAYWRIGHT_MCP_CDP_ENDPOINT: BROWSERLESS.endpoint,
    PLAYWRIGHT_MCP_CDP_HEADERS: `Authorization: Bearer {{${BROWSERLESS.secret}}}`,
  },
  note: `# Web browser

To read websites, \`playwright-cli\` drives a Chrome (\`playwright-cli --help\`). Open every URL with \`node ${CAPABILITIES_DIR}/browser-open.mjs <url>\`: it opens in this computer's own browser. Only when that site blocks it, with a robot check, a refusal or a page that doesn't load, open the same URL again with \`--browserless\` at the end: that browser runs elsewhere, has a German IP and deals with CAPTCHAs itself. Search engines don't work from this computer's own browser, so open searches with \`--browserless\` right away. If a page still shows a robot check there, report that the site blocks automated access, and don't try to get around it.

The command also reads \`browser-sites.json\` from the working folder, which names sites with a saved login. The optional file is a JSON array of \`{ "url": "https://shop.example.com", "profile": "profile-name" }\` entries. Matching uses the exact URL origin (scheme, hostname and port); list each site's origins explicitly. These sites always open in Browserless with their profile, and entries with the same profile share a browser. All others open without a saved login.

The opening command prints the session name. Use \`playwright-cli -s=<session> <command>\` for clicks, extraction, snapshots and other actions on that browser. For another URL, use the opening command again. Run \`playwright-cli close-all\` when finished. Do not set browser endpoints, choose profiles, enter credentials or save authentication yourself. If a configured site asks you to sign in, report that its saved login needs refreshing and stop collecting its prices.`,
});
