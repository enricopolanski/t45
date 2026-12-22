import type { Diagnostic } from "@t45/contracts/models/ChartAutomation";
import type { HighlighterCore } from "@shikijs/core";
import { useEffect, useMemo, useRef, useState } from "react";

import { CODE_THEME_NAME, getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";

const LINE_HEIGHT = 18;
const LANGUAGE = "typescript";

/**
 * A TypeScript file to write in. A text field has one colour, so its own text is transparent and
 * the same text shows in colour behind it, which also gives the field its size: both scroll as one.
 * It goes to `place`, selecting its line, whenever that changes.
 */
export function SourceEditor({
  path,
  source,
  place,
  onChange,
}: {
  readonly path: string;
  readonly source: string;
  readonly place: Diagnostic | undefined;
  readonly onChange: ((source: string) => void) | undefined;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const html = useHighlighted(source);
  useEffect(() => {
    const textarea = field.current;
    const view = scroller.current;
    if (!textarea || !view || place?.path !== path) return;
    const lines = textarea.value.split("\n");
    const start = lines.slice(0, place.line - 1).reduce((sum, { length }) => sum + length + 1, 0);
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(start, start + (lines[place.line - 1]?.length ?? 0));
    view.scrollTo(0, (place.line - 1) * LINE_HEIGHT - view.clientHeight / 3);
  }, [path, place]);
  return (
    <div className="control-frame min-h-0 flex-1">
      <div ref={scroller} className="w-full overflow-auto rounded-[inherit]">
        <div
          className="relative min-h-full w-max min-w-full"
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: `${LINE_HEIGHT}px`,
            tabSize: 2,
          }}
        >
          <pre aria-hidden className="px-3 py-1.5" style={{ font: "inherit" }}>
            {html === undefined ? source : <code dangerouslySetInnerHTML={{ __html: html }} />}
            {/* A last line that is empty takes no space without it. */}
            {"\n"}
          </pre>
          <textarea
            ref={field}
            aria-label={path}
            className="absolute inset-0 size-full resize-none overflow-hidden bg-transparent px-3 py-1.5 text-transparent caret-foreground outline-none"
            style={{ font: "inherit" }}
            readOnly={onChange === undefined}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            wrap="off"
            value={source}
            onChange={({ target }) => onChange?.(target.value)}
            onKeyDown={(event) => {
              // Escape leaves the settings, too far from code being written.
              if (event.key === "Escape") event.preventDefault();
            }}
          />
        </div>
      </div>
    </div>
  );
}

/** The source as coloured HTML; undefined until the highlighter is there. */
function useHighlighted(source: string) {
  const [highlighter, setHighlighter] = useState<HighlighterCore>();
  useEffect(() => {
    let isShown = true;
    getSyntaxHighlighterPromise(LANGUAGE).then(
      (loaded) => {
        if (isShown && loaded.getLoadedLanguages().includes(LANGUAGE)) setHighlighter(loaded);
      },
      // Without it the code stays readable, in one colour.
      () => {},
    );
    return () => {
      isShown = false;
    };
  }, []);
  return useMemo(
    () =>
      highlighter?.codeToHtml(source, {
        lang: LANGUAGE,
        theme: CODE_THEME_NAME,
        structure: "inline",
      }),
    [highlighter, source],
  );
}
