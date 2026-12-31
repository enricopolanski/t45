// @effect-diagnostics nodeBuiltinImport:off - This capability program runs as plain Node inside the agent VM.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";
import { TrimmedNonEmptyString } from "@t45/contracts/models/primitives";
import * as Schema from "effect/Schema";

const configPath = "browser-sites.json";
const decodeSites = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ url: Schema.String, profile: TrimmedNonEmptyString })),
  ),
);
const decodeSessions = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ browsers: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  ),
);
const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const readSites = async () => {
  try {
    return decodeSites(await NodeFSP.readFile(configPath, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw new Error(
      `Cannot read ${configPath}: ${error instanceof Error ? error.message : error}`,
      {
        cause: error,
      },
    );
  }
};

const siteUrl = (value: string) => {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("Browser sites must use an http:// or https:// URL.");
  return url;
};

/** The configured Browserless browser, with the site's saved profile selected. */
const browserlessBrowser = (profile: string | undefined) => {
  const configuredEndpoint = process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT;
  if (!configuredEndpoint) throw new Error("The Web browser capability is not configured.");
  const endpoint = new URL(configuredEndpoint);
  if (profile) {
    endpoint.searchParams.set("profile", profile);
    // Browserless restores the saved browser identity; locale matching would override its language.
    endpoint.searchParams.set("proxyLocaleMatch", "false");
  } else {
    endpoint.searchParams.delete("profile");
  }
  return {
    name: endpoint.toString(),
    environment: {
      PLAYWRIGHT_MCP_CDP_ENDPOINT: endpoint.toString(),
      // New isolated contexts do not contain the authentication loaded by Browserless.
      PLAYWRIGHT_MCP_ISOLATED: "false",
    },
  };
};

/** The VM's own Chromium, without the settings that would send Playwright CLI to Browserless. */
const plainBrowser = {
  name: "plain",
  environment: {
    PLAYWRIGHT_MCP_CDP_ENDPOINT: undefined,
    PLAYWRIGHT_MCP_CDP_HEADERS: undefined,
    // The agent image's Debian Chromium; the agent user can't run its sandbox.
    PLAYWRIGHT_MCP_EXECUTABLE_PATH: "/usr/bin/chromium",
    PLAYWRIGHT_MCP_SANDBOX: "false",
    PLAYWRIGHT_MCP_HEADLESS: "true",
  },
};

/** The runner's proxy signs for the sites it passes on. Chromium has a store of its own for that. */
const trustRunner = async () => {
  const authority = process.env.NODE_EXTRA_CA_CERTS;
  if (!authority) return;
  const store = `${NodeOS.homedir()}/.pki/nssdb`;
  await NodeFSP.mkdir(store, { recursive: true });
  await execFile("certutil", [
    "-A",
    "-d",
    `sql:${store}`,
    "-n",
    "runner",
    "-t",
    "C,,",
    "-i",
    authority,
  ]);
};

/**
 * A benchmark's local browser, which the capability's environment points at captured pages. The
 * variable is `BROWSER_REPLAY_ENV`, named here so the program doesn't bundle the capability model.
 */
const replayBrowser = () => {
  const har = process.env.T45_BROWSER_REPLAY;
  return har ? { name: har, environment: {} } : null;
};

const open = async () => {
  const [target, option, ...rest] = process.argv.slice(2);
  const isBrowserless = option === "--browserless";
  if (!target || target === "--help" || (option && !isBrowserless) || rest.length > 0) {
    process.stdout.write("Usage: node /opt/t45/browser-open.mjs <url> [--browserless]\n");
    process.stdout.write(
      'Reads browser-sites.json: [{ "url": "https://shop.example.com", "profile": "profile-name" }]. Matches the exact URL origin. Sites with a profile always open in Browserless; others only with --browserless, without a saved login.\n',
    );
    if (target !== "--help") process.exitCode = 1;
    return;
  }
  const url = siteUrl(target);
  const profiles = new Map<string, string>();
  for (const site of await readSites()) {
    const origin = siteUrl(site.url).origin;
    if (profiles.has(origin) && profiles.get(origin) !== site.profile)
      throw new Error(`Conflicting browser profiles for ${origin} in ${configPath}.`);
    profiles.set(origin, site.profile);
  }
  const profile = profiles.get(url.origin);
  const connection =
    replayBrowser() ?? (profile || isBrowserless ? browserlessBrowser(profile) : plainBrowser);
  // One live browser per profile, or per origin without a saved login. CLI owns its lifecycle.
  // The VM has the memory for only one Chromium of its own, so all sites share that one.
  const scope = profile ?? (connection === plainBrowser ? null : url.origin);
  const session = `t45-${NodeCrypto.createHash("sha256")
    .update(JSON.stringify([connection.name, scope]))
    .digest("hex")
    .slice(0, 16)}`;
  const run = (args: ReadonlyArray<string>) =>
    execFile("playwright-cli", args, {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, ...connection.environment },
    });
  const sessions = decodeSessions((await run(["list", "--json"])).stdout);
  if (connection === plainBrowser) await trustRunner();
  const command = sessions.browsers.some((browser) => browser.name === session) ? "goto" : "open";
  // A page that reloads itself, as Bing's results do, would cancel the way to the next one.
  if (command === "goto") await run([`-s=${session}`, "goto", "about:blank"]);
  const result = await run([`-s=${session}`, command, url.href]);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.stdout.write(`Browser profile: ${profile ?? "none"}.\n`);
  process.stdout.write(`Use playwright-cli -s=${session} <command> for this browser.\n`);
  process.stdout.write(
    "Open another URL with node /opt/t45/browser-open.mjs <url> to select its profile.\n",
  );
};

try {
  await open();
} catch (error) {
  // Playwright CLI says what went wrong on its standard output.
  if (error instanceof Error && "stdout" in error) process.stdout.write(String(error.stdout));
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
