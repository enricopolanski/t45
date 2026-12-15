import { useTranslation } from "~/i18n/locale";
import type { Chart, State } from "@t45/contracts/models/Chart";
import type * as Schema from "effect/Schema";

import { Badge } from "../ui/badge";

/** The dotted paths of the active states in a state value, as XState names them. */
const activePaths = (value: Schema.Json | null, prefix = ""): ReadonlyArray<string> => {
  if (typeof value === "string") return [`${prefix}${value}`];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([key, nested]) => [
    `${prefix}${key}`,
    ...activePaths(nested, `${prefix}${key}.`),
  ]);
};

/** A chart's states as a tree: the events each takes, what it starts, and which are active. */
export function ChartTree({
  chart,
  value,
}: {
  readonly chart: Chart;
  /** The active states; null shows none. */
  readonly value: Schema.Json | null;
}) {
  const t = useTranslation();
  const active = new Set(activePaths(value));
  return (
    <section aria-label={t("Chart")} className="rounded-xl border bg-card p-4 text-sm">
      {chart.on !== undefined && (
        <p className="mb-2 text-xs text-muted-foreground">
          {t("In any state: {0}", Object.keys(chart.on).join(", "))}
        </p>
      )}
      <StateList states={chart.states} path={[]} active={active} />
    </section>
  );
}

function StateList({
  states,
  path,
  active,
}: {
  readonly states: { readonly [name: string]: State };
  readonly path: ReadonlyArray<string>;
  readonly active: ReadonlySet<string>;
}) {
  return (
    <ul className="flex flex-col gap-1">
      {Object.entries(states).map(([name, state]) => (
        <StateItem key={name} name={name} state={state} path={[...path, name]} active={active} />
      ))}
    </ul>
  );
}

function StateItem({
  name,
  state,
  path,
  active,
}: {
  readonly name: string;
  readonly state: State;
  readonly path: ReadonlyArray<string>;
  readonly active: ReadonlySet<string>;
}) {
  const t = useTranslation();
  const isActive = active.has(path.join("."));
  const events = Object.keys(state.on ?? {});
  return (
    <li className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span
          aria-hidden
          className={`size-2 shrink-0 rounded-full ${isActive ? "bg-info" : "bg-border"}`}
        />
        <span className={isActive ? "font-semibold" : "text-muted-foreground"}>{name}</span>
        {isActive && <span className="sr-only">{t("Active")}</span>}
        {state.type !== undefined && (
          <Badge size="sm" variant="outline">
            {state.type}
          </Badge>
        )}
        {state.invoke?.map((invoke) => (
          <Badge key={invoke.id} size="sm" variant="secondary">
            {`${invoke.id}: ${invoke.program.program}`}
          </Badge>
        ))}
        {events.length > 0 && (
          <span className="text-xs text-muted-foreground">{events.join(", ")}</span>
        )}
      </div>
      {state.states !== undefined && (
        <div className="ms-1 border-s ps-3">
          <StateList states={state.states} path={path} active={active} />
        </div>
      )}
    </li>
  );
}
