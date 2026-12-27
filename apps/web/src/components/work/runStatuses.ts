import {
  CircleCheckIcon,
  CircleStopIcon,
  CircleXIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
  UserRoundIcon,
} from "lucide-react";

/** How a run stands; only that of a statechart can be waiting or stuck. */
export const RUN_STATUSES = {
  running: { label: "Running", Icon: LoaderCircleIcon, tone: "animate-spin text-info" },
  waiting: { label: "Waiting for someone", Icon: UserRoundIcon, tone: "text-info-foreground" },
  stuck: { label: "Needs help", Icon: TriangleAlertIcon, tone: "text-warning-foreground" },
  completed: { label: "Completed", Icon: CircleCheckIcon, tone: "text-success-foreground" },
  failed: { label: "Failed", Icon: CircleXIcon, tone: "text-destructive-foreground" },
  stopped: { label: "Stopped", Icon: CircleStopIcon, tone: "text-muted-foreground" },
} as const;
