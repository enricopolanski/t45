import { apiQuery, apiWatch } from "../../state/rpc";

export const chartRunList = apiQuery("chartRuns.list");
export const chartRunDrawing = apiQuery("chartRuns.getDrawing");
export const watchChartRun = apiWatch("chartRuns.watch", { idleTtlMs: 15_000 });
