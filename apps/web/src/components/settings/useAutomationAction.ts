import { useState } from "react";
import { toastFailure } from "../../state/query";

/** Runs `work` once at a time, reporting its failure under `title`. */
export function useAutomationAction() {
  const [busy, setBusy] = useState(false);
  const act = async (title: string, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toastFailure(title, error);
    } finally {
      setBusy(false);
    }
  };
  return { busy, act };
}
