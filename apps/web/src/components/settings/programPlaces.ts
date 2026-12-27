import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A step of a statechart, whose program people look into or came through. */
const Place = Schema.Struct({ chart: Schema.String, step: Schema.String });
export type Place = typeof Place.Type;
const decodePlaces = Schema.decodeUnknownOption(Schema.NonEmptyArray(Place));

/** The way back from what does a program's work: the steps people came through, the last one last. */
export interface TrailSearch {
  readonly from?: ReadonlyArray<Place>;
}
export interface ChartAutomationSearch extends TrailSearch {
  readonly view?: "code" | "runs";
  /** The run to follow. */
  readonly run?: string;
  /** The code file to begin with. */
  readonly file?: string;
  /** The assistant is open, in the navigation's place. */
  readonly chat?: true;
  /** The programs people look into beside the drawing, each found in the one before. */
  readonly look?: ReadonlyArray<Place>;
  /** The step that people come back to. */
  readonly at?: string;
}

/** Without what doesn't fit, such as in a link that someone changed by hand. */
export const readTrail = (search: Record<string, unknown>): TrailSearch => {
  const from = Option.getOrUndefined(decodePlaces(search.from));
  return { ...(from && { from }) };
};
export const readChartAutomationSearch = (
  search: Record<string, unknown>,
): ChartAutomationSearch => {
  const look = Option.getOrUndefined(decodePlaces(search.look));
  return {
    ...readTrail(search),
    ...((search.view === "code" || search.view === "runs") && { view: search.view }),
    ...(typeof search.run === "string" && { run: search.run }),
    ...(typeof search.file === "string" && { file: search.file }),
    ...(search.chat === true && { chat: true }),
    ...(look && { look }),
    ...(typeof search.at === "string" && { at: search.at }),
  };
};
