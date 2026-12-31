import { PanelLeft, PanelLeftClose } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { type CodeChart, codeCharts, exampleFolders } from "../charts.ts";
import {
  addDraft,
  getShownChart,
  keepDraft,
  removeDraft,
  showChart,
  useDrafts,
} from "../drafts.ts";
import { writeSource } from "../model/writeSource.ts";
import { Designer, PanelToggle } from "./Designer.tsx";
import { highlight } from "./highlight.ts";
import { toTitle } from "./words.ts";

/** The code, plain until its colours are ready. */
function Code({ source }: { readonly source: string }) {
  const [done, setDone] = useState<{ readonly source: string; readonly html: string }>();
  useEffect(() => {
    void highlight(source).then((html) => setDone({ source, html }));
  }, [source]);
  return (
    <div
      className="font-mono [&_pre]:m-0 [&_pre]:px-5 [&_pre]:py-4"
      style={{ fontSize: 12, lineHeight: "18px" }}
    >
      {done?.source === source ? (
        <div dangerouslySetInnerHTML={{ __html: done.html }} />
      ) : (
        <pre>{source}</pre>
      )}
    </div>
  );
}

/** The standalone app: the designer next to a list of charts, the examples and the drafts. */
export function ReadApp() {
  const { chart, drafts } = useDrafts();
  const { blueprint, code, draft } = useMemo(
    () => getShownChart({ chart, drafts }),
    [chart, drafts],
  );
  const [isListOpen, setIsListOpen] = useState(true);
  const list = (title: string, charts: readonly CodeChart[]) => (
    <section className="mb-4">
      <h2 className="mb-1 px-2" style={{ color: "#7b8794" }}>
        {title}
      </h2>
      {charts.map(({ name }) => (
        <button
          key={name}
          type="button"
          className="block w-full rounded px-2 py-1 text-left hover:bg-[#eef2f6]"
          style={{ background: chart === `code:${name}` ? "#e3edfb" : undefined }}
          onClick={() => showChart(`code:${name}`)}
        >
          {toTitle(name)}
        </button>
      ))}
    </section>
  );
  return (
    <div
      className="grid h-full"
      style={{
        gridTemplateColumns: `${isListOpen ? "13rem " : ""}minmax(0, 1fr)`,
        color: "#1f2933",
        fontFamily: "Segoe UI, system-ui, sans-serif",
        fontSize: 13,
        colorScheme: "light",
      }}
    >
      <nav
        className={`${isListOpen ? "" : "hidden "}overflow-y-auto border-r p-3`}
        style={{ borderColor: "#dde3ea", background: "#fff" }}
      >
        <section className="mb-4">
          <h2 className="mb-1 px-2" style={{ color: "#7b8794" }}>
            Mine
          </h2>
          {drafts.map(({ id, blueprint }) => (
            <button
              key={id}
              type="button"
              className="block w-full rounded px-2 py-1 text-left hover:bg-[#eef2f6]"
              style={{ background: chart === `draft:${id}` ? "#e3edfb" : undefined }}
              onClick={() => showChart(`draft:${id}`)}
            >
              {toTitle(blueprint.name)}
            </button>
          ))}
          <button
            type="button"
            className="block w-full rounded px-2 py-1 text-left hover:bg-[#eef2f6]"
            style={{ color: "#2458b8" }}
            onClick={() => addDraft()}
          >
            + A new process
          </button>
        </section>
        {exampleFolders.map(({ title, charts }) => (
          <div key={title}>{list(toTitle(title), charts)}</div>
        ))}
        {list("Others", codeCharts)}
      </nav>
      <Designer
        id={chart}
        blueprint={blueprint}
        {...(code ? { implementation: code } : { onChange: keepDraft })}
        start={
          <PanelToggle
            label={isListOpen ? "Hide the processes" : "Show the processes"}
            icon={isListOpen ? PanelLeftClose : PanelLeft}
            onClick={() => setIsListOpen(!isListOpen)}
          />
        }
        actions={
          draft ? (
            <button
              type="button"
              className="rounded px-3 py-1"
              style={{ color: "#b3432f" }}
              onClick={() =>
                window.confirm(`Delete “${toTitle(blueprint.name)}”?`) && removeDraft(draft.id)
              }
            >
              Delete
            </button>
          ) : (
            <button
              type="button"
              className="rounded px-3 py-1"
              style={{ background: "#eef2f6" }}
              onClick={() => addDraft(blueprint)}
            >
              Change a copy
            </button>
          )
        }
        // A draft has no file yet: it shows the code it would be.
        code={<Code source={code?.source ?? writeSource(blueprint)} />}
      />
    </div>
  );
}
