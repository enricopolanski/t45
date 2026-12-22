import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AdminOnly } from "../auth/Authorization.ts";
import {
  ChartAutomation,
  ChartAutomationId,
  CheckFailed,
  Refused,
} from "../models/ChartAutomation.ts";
import { NotFound } from "./errors.ts";

/** One in a list, without its drawing and code. */
export const ChartAutomationSummary = Schema.Struct(
  Struct.omit(ChartAutomation.fields, ["blueprint", "files"]),
);
export type ChartAutomationSummary = typeof ChartAutomationSummary.Type;

export const ChartAutomations = RpcGroup.make(
  Rpc.make("list", { success: Schema.Array(ChartAutomationSummary) }),
  Rpc.make("get", {
    payload: { id: ChartAutomationId },
    success: ChartAutomation,
    error: NotFound,
  }),
  /** The automation, then again after each change to it. */
  Rpc.make("watch", {
    payload: { id: ChartAutomationId },
    success: ChartAutomation,
    error: NotFound,
    stream: true,
  }),
  /** Starts with a small example drawing and no code. */
  Rpc.make("create", {
    payload: Struct.pick(ChartAutomation.fields, ["title"]),
    success: ChartAutomation,
  }),
  /**
   * Replaces the title, the drawing and all the code, and forgets the last check. Refused unless
   * `revision` is the current one.
   */
  Rpc.make("save", {
    payload: Struct.pick(ChartAutomation.fields, ["id", "revision", "title", "blueprint", "files"]),
    success: ChartAutomation,
    error: Schema.Union([Refused, NotFound]),
  }),
  /**
   * Checks that the saved code typechecks against the drawing and compiles, and keeps the result.
   * Refused unless `revision` is the current one.
   */
  Rpc.make("check", {
    payload: Struct.pick(ChartAutomation.fields, ["id", "revision"]),
    success: ChartAutomation,
    error: Schema.Union([Refused, CheckFailed, NotFound]),
  }),
  /** For good. */
  Rpc.make("archive", { payload: { id: ChartAutomationId }, error: NotFound }),
)
  .middleware(AdminOnly)
  .prefix("chartAutomations.");
