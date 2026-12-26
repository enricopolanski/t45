import pierreLight from "@pierre/theme/pierre-light";
import { createHighlighterCore } from "@shikijs/core";
import { createOnigurumaEngine } from "@shikijs/engine-oniguruma";

/** TypeScript in the colours T45 gives code. */
const highlighter = createHighlighterCore({
  themes: [
    {
      name: "pierre-light",
      type: pierreLight.type,
      colors: pierreLight.colors,
      settings: [...pierreLight.tokenColors],
    },
  ],
  langs: [import("@shikijs/langs/typescript")],
  engine: createOnigurumaEngine(import("@shikijs/engine-oniguruma/wasm-inlined")),
});

export const highlight = async (source: string) =>
  (await highlighter).codeToHtml(source, { lang: "typescript", theme: "pierre-light" });
