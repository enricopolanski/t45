import {
  Bot,
  CircleDashed,
  CodeXml,
  Globe,
  type LucideIcon,
  UserRound,
  Workflow,
} from "lucide-react";

import type { ProgramImplementation } from "../model/blueprint.ts";

type Look = { readonly Icon: LucideIcon; readonly color: string; readonly words: string };

const looks = {
  statechart: { Icon: Workflow, color: "#0f7a64", words: "Statechart" },
  agent: { Icon: Bot, color: "#7a3d9a", words: "Agent" },
  browser: { Icon: Globe, color: "#a3506b", words: "Browser" },
  code: { Icon: CodeXml, color: "#2458b8", words: "Code" },
  user: { Icon: UserRound, color: "#5b4bb0", words: "User" },
} as const satisfies Record<ProgramImplementation["type"], Look>;
const open: Look = { Icon: CircleDashed, color: "#a35200", words: "Not decided yet" };

/** The sign of who does a program's work. */
export const getProgramLook = (type: ProgramImplementation["type"] | undefined): Look =>
  type === undefined ? open : looks[type];
