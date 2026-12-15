import { useState } from "react";

import { toastFailure } from "../state/query";

/** Runs one action at a time, reporting its failure under `title`. */
export function useGuardedAction() {
  const [isBusy, setBusy] = useState(false);
  const act = async (title: string, work: () => Promise<unknown>) => {
    if (isBusy) return;
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toastFailure(title, error);
    } finally {
      setBusy(false);
    }
  };
  return { isBusy, act };
}
