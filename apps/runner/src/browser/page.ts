/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Runs in the browser's machine, inside Playwright CLI.
/**
 * What Playwright CLI has no command for. The runner bundles it into the browser's machine, where
 * Playwright CLI hands it every page (`browser.initPage`). Before a page opens a website, it waits
 * until the runner says that it's its turn, and it knows how the page stands.
 */
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import { type KnownPage, type Reading, saysText } from "@t45/contracts/models/BrowserStep";
import type * as Schema from "effect/Schema";
import type { Browser, Locator, Page, Request } from "playwright";

import { TURNS_SOCKET } from "./turnsSocket.ts";

/** Until it counts as all there, how long a page's text may not change. */
const REST_MS = 1000;
/** A request open for longer waits for news, such as those of a chat, and not for the page. */
const LONG_REQUEST_MS = 5000;
const POLL_MS = 150;
/** How long a website may take to answer. */
const ANSWER_MS = 60_000;

type Standing = {
  /** Its target, which is also what its main frame is called. */
  id: string;
  /** What the website answered with. */
  status: number | null;
  /** Whether it is Cloudflare's check. */
  isCheck: boolean;
  /** The page on its way, if one is. */
  going: Request | null;
  /** What the page loads by itself, and since when. */
  readonly loading: Map<Request, number>;
};
const standings = new Map<Page, Standing>();
/** The pages that wait for their turn, by their targets. */
const waiting = new Set<string>();
const isWaiting = (page: Page) => waiting.has(standings.get(page)!.id);

/** Finds an element as Playwright CLI's own commands do. */
const { iso } = NodeModule.createRequire(process.argv[1]!)("playwright-core/lib/coreBundle") as {
  readonly iso: {
    readonly locatorOrSelectorAsSelector: (language: "javascript", target: string) => string;
  };
};
function locate(root: Page | Locator, target: string) {
  const selector = iso.locatorOrSelectorAsSelector("javascript", target);
  if (selector === "") throw new Error(`"${target}" doesn't name an element.`);
  return root.locator(selector);
}
const firstVisible = (found: Locator) => found.filter({ visible: true }).first();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How much time has passed for a page since the last call. While it waits for its turn, none does. */
function makeClock(page: Page) {
  let last = performance.now();
  return () => {
    const now = performance.now();
    const passed = isWaiting(page) ? 0 : now - last;
    last = now;
    return passed;
  };
}

const textOf = (element: Locator) =>
  element.evaluate((one) =>
    (one instanceof HTMLInputElement || one instanceof HTMLTextAreaElement
      ? one.value
      : (one as HTMLElement).innerText
    )
      .replace(/\s+/gu, " ")
      .trim(),
  );

async function readTable(table: Locator) {
  const rows = await table.evaluate((element) =>
    [...element.querySelectorAll("tr")]
      .map((row) =>
        [...row.querySelectorAll("th,td")].map((cell) =>
          (cell.textContent ?? "").replace(/\s+/gu, " ").replaceAll("|", "/").trim(),
        ),
      )
      .filter((cells) => cells.some((cell) => cell !== "")),
  );
  const [head, ...rest] = rows;
  if (head === undefined) return "";
  const width = Math.max(...rows.map((cells) => cells.length));
  const line = (cells: readonly string[]) =>
    `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
  return [line(head), `|${" --- |".repeat(width)}`, ...rest.map(line)].join("\n");
}

type Readings = { readonly [field: string]: Reading };
/** Undefined when something isn't there, or is empty, that has to be. */
async function readAll(page: Page, root: Page | Locator, readings: Readings) {
  const values: Record<string, Schema.Json> = {};
  for (const [field, reading] of Object.entries(readings)) {
    const value = await readOne(page, root, reading);
    if (value.length > 0) values[field] = value;
    else if (reading.ifThere) values[field] = value;
    else return undefined;
  }
  return values;
}
async function readOne(page: Page, root: Page | Locator, reading: Reading) {
  if (!("of" in reading)) return reading.read === "address" ? page.url() : page.title();
  const found = locate(root, reading.of);
  if (reading.read === "list") {
    const entries: Schema.Json[] = [];
    for (const entry of await found.all()) {
      const value =
        reading.each === undefined ? await textOf(entry) : await readAll(page, entry, reading.each);
      if (value !== undefined && value !== "") entries.push(value);
    }
    return entries;
  }
  if (reading.read === "attribute") {
    if ((await found.count()) === 0) return "";
    const value = (await found.first().getAttribute(reading.name)) ?? "";
    const isAddress = value !== "" && /^(src|href)$/u.test(reading.name);
    return isAddress ? new URL(value, page.url()).toString() : value;
  }
  const element = firstVisible(found);
  if ((await element.count()) === 0) return "";
  return reading.read === "table" ? readTable(element) : textOf(element);
}

/** What the page says as an answer, or undefined when it isn't that page. */
async function readAs(page: Page, text: string, { when = {}, reads }: KnownPage) {
  const { address, status, shows, butNot = [], says } = when;
  if (status && !status.includes(standings.get(page)!.status ?? 0)) return undefined;
  if (address !== undefined && !page.url().includes(address)) return undefined;
  if (says !== undefined && !saysText(text, says)) return undefined;
  if (shows !== undefined) {
    const element = firstVisible(locate(page, shows));
    if ((await element.count()) === 0) return undefined;
    const shown = butNot.length === 0 ? "" : await textOf(element);
    if (butNot.some((part) => saysText(shown, part))) return undefined;
  }
  return reads && Object.keys(reads).length > 0 ? readAll(page, page, reads) : null;
}

export type Recognised =
  /** One of the pages that the step knows, by its place in the list. */
  | { readonly page: number; readonly data: Schema.Json }
  /** Kept out by the website. */
  | { readonly isBlocked: true }
  /** None of them in time. One may have been there but for what the step reads as `field`. */
  | {
      readonly address: string;
      readonly lacking: { readonly answer: string; readonly field: string } | null;
    };

/** What a page lacks that otherwise is one of those that the step knows. */
async function findLacking(page: Page, text: string, known: readonly KnownPage[]) {
  for (const { reads = {}, ...one } of known) {
    if ((await readAs(page, text, one)) === undefined) continue;
    for (const [field, reading] of Object.entries(reads))
      if ((await readAll(page, page, { [field]: reading })) === undefined)
        return { answer: one.answer, field };
  }
  return null;
}

const inPage = {
  getAddress: async (page: Page) => page.url(),

  /** Which of the pages this is, once it is there. `checkMs` is for a check to let the browser through. */
  async recognise(
    page: Page,
    options: {
      readonly pages: readonly KnownPage[];
      readonly waitMs: number;
      readonly checkMs: number;
    },
  ): Promise<Recognised> {
    const standing = standings.get(page)!;
    const known = options.pages.filter(({ when }) => when !== undefined && !when.isBlocked);
    const clock = makeClock(page);
    let { waitMs, checkMs } = options;
    let text = "";
    let restMs = 0;
    while (true) {
      const passed = clock();
      if (standing.isCheck || standing.status === 403) {
        checkMs -= passed;
        if (checkMs <= 0) return { isBlocked: true };
      } else if (!isWaiting(page)) {
        waitMs -= passed;
        const isLate = waitMs <= 0;
        const now = performance.now();
        const isLoading =
          standing.going !== null ||
          [...standing.loading.values()].some((since) => now - since < LONG_REQUEST_MS);
        try {
          const shown = await page.evaluate(() =>
            document.readyState === "loading" ? "" : (document.body?.innerText ?? ""),
          );
          restMs = isLoading || shown !== text ? 0 : restMs + passed;
          text = shown;
          for (const one of isLoading && !isLate ? [] : known) {
            // What a page further up needs may still come, so the others count once it's all there.
            if (one !== known[0] && restMs < REST_MS && !isLate) break;
            const data = await readAs(page, text, one);
            if (data !== undefined) return { page: options.pages.indexOf(one), data };
          }
        } catch (error) {
          // The page went on to another one while it was read.
          if (isLate || !/destroyed|closed|navigat|detached/iu.test(String(error))) throw error;
        }
        if (isLate) return { address: page.url(), lacking: await findLacking(page, text, known) };
      }
      await sleep(POLL_MS);
    }
  },

  /** The page as it is, to look at elsewhere: there, its styles and pictures load but no code runs. */
  async capture(page: Page) {
    const html = await page.evaluate(() => {
      const shadowRoots: ShadowRoot[] = [];
      const visit = (root: Document | ShadowRoot) => {
        for (const { shadowRoot } of root.querySelectorAll("*")) {
          if (shadowRoot === null) continue;
          shadowRoots.push(shadowRoot);
          visit(shadowRoot);
        }
      };
      visit(document);
      const { documentElement: root, baseURI } = document;
      const base = document.createElement("base");
      base.href = baseURI;
      const top = `<meta charset="utf-8">${base.outerHTML}<meta http-equiv="Content-Security-Policy" content="script-src 'none'">`;
      const inside = root
        .getHTML({ shadowRoots })
        .replace(/<head[^>]*>/u, (head) => `${head}${top}`)
        // Some websites write down there what is typed.
        .replace(/<input[^>]*type="password"[^>]*>/gu, (field) =>
          field.replace(/ value="[^"]*"/u, ""),
        );
      return (root.cloneNode(false) as Element).outerHTML.replace(
        "></html>",
        () => `>${inside}</html>`,
      );
    });
    const screenshot = await page
      .screenshot({ type: "jpeg", quality: 75, timeout: 10_000 })
      .catch(() => undefined);
    return {
      html: `<!doctype html>\n${html}`,
      screenshot: screenshot?.toString("base64") ?? null,
    };
  },

  /** Whether the page shows the element, or does within that time. */
  async waitFor(page: Page, target: string, waitMs: number) {
    const element = firstVisible(locate(page, target));
    const clock = makeClock(page);
    for (let left = waitMs; left > 0; left -= clock()) {
      if ((await element.count().catch(() => 0)) > 0) return true;
      await sleep(POLL_MS);
    }
    return false;
  },
};
export type InPage = typeof inPage;

/** Returns once the page is there that was on its way. */
async function arrive(page: Page) {
  const clock = makeClock(page);
  for (let left = 30_000; left > 0; left -= clock()) {
    if (!isWaiting(page) && standings.get(page)!.going === null) return;
    await sleep(POLL_MS);
  }
}

/** Has every page wait for its turn before it opens a website. */
async function waitForTurns(browser: Browser) {
  const asked = new Map<string, () => void>();
  let count = 0;
  let runner: NodeNet.Socket | undefined;
  await new Promise<void>((resolve) => {
    NodeNet.createServer((socket) => {
      runner = socket;
      let rest = "";
      socket.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = `${rest}${chunk}`.split("\n");
        rest = lines.pop()!;
        for (const id of lines) asked.get(id)?.();
      });
    }).listen(TURNS_SOCKET, resolve);
  });

  const cdp = await browser.newBrowserCDPSession();
  /** Frames inside a page aren't pages: they don't wait. */
  const isPage = async (frameId: string) => {
    const { targetInfos } = await cdp.send("Target.getTargets");
    return targetInfos.some(({ type, targetId }) => type === "page" && targetId === frameId);
  };
  /** Cloudflare opens the same page again once it lets the browser through. */
  const isAfterCheck = (frameId: string, address: string) =>
    [...standings].some(
      ([page, { id, isCheck }]) =>
        id === frameId && isCheck && page.url().split(/[?#]/u)[0] === address.split(/[?#]/u)[0],
    );
  /** Playwright CLI doesn't stop by itself, because it can't tell this from waiting for a turn. */
  const stopLate = (frameId: string, address: string) =>
    setTimeout(() => {
      for (const [page, { id, going }] of standings)
        if (id === frameId && going?.url() === address)
          page.evaluate(() => window.stop()).catch(() => {});
    }, ANSWER_MS).unref();
  cdp.on("Fetch.requestPaused", async ({ requestId, frameId, request, redirectedRequestId }) => {
    try {
      const isNew = redirectedRequestId === undefined && /^https?:/u.test(request.url);
      if (isNew && (await isPage(frameId)) && !isAfterCheck(frameId, request.url)) {
        const id = String(++count);
        waiting.add(frameId);
        await new Promise<void>((resolve) => {
          asked.set(id, resolve);
          runner?.write(`${JSON.stringify({ id, address: request.url })}\n`);
        });
        asked.delete(id);
        stopLate(frameId, request.url);
      }
    } finally {
      waiting.delete(frameId);
      // The page may be gone by now.
      await cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
    }
  });
  await cdp.send("Fetch.enable", {
    patterns: [{ resourceType: "Document", requestStage: "Request" }],
  });
}

let turns: Promise<void> | undefined;

export default async function start({ page }: { readonly page: Page }) {
  if (standings.has(page)) return;
  const standing: Standing = {
    id: "",
    status: null,
    isCheck: false,
    going: null,
    loading: new Map(),
  };
  standings.set(page, standing);
  const isMain = (request: Request) =>
    request.isNavigationRequest() && request.frame() === page.mainFrame();
  page.on("request", (request) => {
    if (isMain(request)) standing.going = request;
    else if (["xhr", "fetch"].includes(request.resourceType()))
      standing.loading.set(request, performance.now());
  });
  page.on("response", (response) => {
    if (!isMain(response.request())) return;
    standing.status = response.status();
    standing.isCheck = response.headers()["cf-mitigated"] === "challenge";
  });
  const settle = (request: Request) => standing.loading.delete(request);
  page.on("requestfinished", settle);
  page.on("requestfailed", (request) => {
    settle(request);
    if (standing.going === request) standing.going = null;
  });
  page.on("domcontentloaded", () => {
    standing.going = null;
    standing.loading.clear();
  });
  page.on("close", () => standings.delete(page));
  Object.assign(page, { t45: inPage });
  // What Playwright CLI does after a click that leads to another page. The old one has long loaded,
  // so it would answer with that while the new one still waits for its turn.
  const frame = page.mainFrame();
  const waitForLoadState = frame.waitForLoadState.bind(frame);
  frame.waitForLoadState = async (...args) => {
    await arrive(page);
    return waitForLoadState(...args);
  };
  const cdp = await page.context().newCDPSession(page);
  standing.id = (await cdp.send("Target.getTargetInfo")).targetInfo.targetId;
  await cdp.detach();
  await (turns ??= waitForTurns(page.context().browser()!));
}
