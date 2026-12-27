import { Agents } from "./Agents.ts";
import { Assignments } from "./Assignments.ts";
import { Authorization } from "../auth/Authorization.ts";
import { Capabilities } from "./Capabilities.ts";
import { Chats } from "./Chats.ts";
import { Collections } from "./Collections.ts";
import { Notifications } from "./Notifications.ts";
import { Organization } from "./Organization.ts";
import { Automations } from "./Automations.ts";
import { ChartAutomations } from "./ChartAutomations.ts";
import { ChartRuns } from "./ChartRuns.ts";
import { DataTypes } from "./DataTypes.ts";
import { Benchmarks } from "./Benchmarks.ts";
import { Skills } from "./Skills.ts";
import { Users } from "./Users.ts";
import { Workflows } from "./Workflows.ts";

export const RpcApi = Skills.merge(
  Capabilities,
  Agents,
  Users,
  Organization,
  Chats,
  Automations,
  ChartAutomations,
  ChartRuns,
  DataTypes,
  Benchmarks,
  Assignments,
  Notifications,
  Workflows,
  Collections,
).middleware(Authorization);
