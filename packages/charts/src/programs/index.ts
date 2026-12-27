import { program as runAgent } from "./run-agent.ts";
import { program as runScript } from "./run-script.ts";
import { program as takeTurn } from "./take-turn.ts";

/** Each program by the name of its module, under which `@t45/charts/programs` has its code. */
export const programs = { "run-script": runScript, "run-agent": runAgent, "take-turn": takeTurn };
