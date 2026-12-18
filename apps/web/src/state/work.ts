import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atomRegistry";
import { useLoaded } from "./query";
import { apiQuery, apiWatch } from "./rpc";

const myWork = apiQuery("assignments.listAssignments")(undefined).pipe(Atom.refreshOnWindowFocus);
export const notifications = apiQuery("notifications.list")(undefined).pipe(
  Atom.withRefresh("30 seconds"),
  Atom.refreshOnWindowFocus,
);

const startable = apiQuery("workflows.listStartableProjects")(undefined);
const watchedSteps = apiWatch("workflows.watchStep", { idleTtlMs: 15_000 });
/** A step as its pages show it: its linked records carry what their tables and cards show. */
export const stepViews = ({ stepId }: { readonly stepId: string }) =>
  watchedSteps({ stepId, shouldSummarizeRecords: true });

const STEP_LINK = /^\/my-work\/([^/?#]+)(?:[?#]|$)/;

/** Starts loading a step as soon as a link to it is pressed, ahead of the click that opens it. */
export function loadStepsOnPress() {
  document.addEventListener(
    "pointerdown",
    (event) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      const stepId = link?.getAttribute("href")?.match(STEP_LINK)?.[1];
      // Released at once: the step stays loaded for its idle time, for the page the click opens.
      if (stepId !== undefined) appAtomRegistry.mount(stepViews({ stepId }))();
    },
    { capture: true },
  );
}

export const useMyWork = () => useLoaded(myWork);
export const useStartableProjects = () => useLoaded(startable);

/** What starting a ticket asks changes with each version a project adopts. */
export const refreshStartableProjects = () => appAtomRegistry.refresh(startable);

export function workChanged() {
  appAtomRegistry.refresh(myWork);
  appAtomRegistry.refresh(notifications);
}
