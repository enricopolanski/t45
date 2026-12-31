import { getWebsite } from "@t45/contracts/models/BrowserStep";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

type Website = {
  /** Who waits longest is first. */
  readonly next: Semaphore.Semaphore;
  /** The browsers that opened it, or wait to. */
  readonly browsers: Set<string>;
  /** When its last page was opened, in milliseconds. */
  openedAt: number;
};

/**
 * Whose turn it is to open a page of a website. All browsers share the pause between two pages of
 * one: the longest that any of those using it was told to leave.
 */
export const makeTurns = Effect.sync(() => {
  const websites = new Map<string, Website>();
  const pauses = new Map<string, number>();
  return {
    /** Returns once the browser may open the page. */
    wait: Effect.fnUntraced(function* (browserId: string, address: string) {
      const name = getWebsite(address);
      const website = websites.get(name) ?? {
        next: yield* Semaphore.make(1),
        browsers: new Set(),
        openedAt: -Infinity,
      };
      websites.set(name, website);
      website.browsers.add(browserId);
      yield* Effect.gen(function* () {
        const pause = Math.max(...[...website.browsers].map((id) => pauses.get(id) ?? 0));
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.sleep(Math.max(0, website.openedAt + pause - now));
        website.openedAt = yield* Clock.currentTimeMillis;
      }).pipe(website.next.withPermit);
    }),
    setPause: (browserId: string, seconds: number) =>
      Effect.sync(() => void pauses.set(browserId, seconds * 1000)),
    /** The browser is gone, and so is its pause. */
    leave: (browserId: string) =>
      Effect.sync(() => {
        pauses.delete(browserId);
        for (const { browsers } of websites.values()) browsers.delete(browserId);
      }),
  };
});
export type Turns = Effect.Success<typeof makeTurns>;
