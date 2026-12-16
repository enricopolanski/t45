import { toMermaid } from "./sketch.ts";

type Actor = Parameters<typeof toMermaid>[0] & {
  readonly definition: { readonly id: string };
};

const htmlEntities: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => htmlEntities[character] ?? character);
}

type Page = { readonly path: `/${string}`; readonly label: string; readonly actor: Actor };

export function toHtml(actor: Actor, pages: readonly Page[] = []): string {
  const title = escapeHtml(actor.definition.id);
  const source = escapeHtml(toMermaid(actor));
  const links = pages.map((page) => {
    const current = page.actor === actor ? ' aria-current="page"' : "";
    return `<a href="${escapeHtml(page.path)}"${current}>${escapeHtml(page.label)}</a>`;
  });

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    :root {
      font: 16px/1.5 system-ui, sans-serif;
      color: #172539;
      background: #f2f5f9;
    }

    body {
      margin: 0;
    }

    main {
      max-width: 76rem;
      margin: 0 auto;
      padding: clamp(1.25rem, 5vw, 4rem);
    }

    nav {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem 1.25rem;
      margin-bottom: 1.5rem;
    }

    nav a {
      color: #355785;
      text-underline-offset: 0.25em;
    }

    nav a[aria-current] {
      color: #172539;
      font-weight: 700;
      text-decoration: none;
    }

    h1 {
      margin: 0 0 1.5rem;
      font-size: clamp(1.8rem, 4vw, 2.75rem);
      line-height: 1.15;
      overflow-wrap: anywhere;
    }

    #diagram {
      min-height: 16rem;
      overflow: auto;
      padding: clamp(1rem, 4vw, 3rem);
      border: 1px solid #d5deea;
      border-radius: 0.75rem;
      background: white;
    }

    #diagram svg {
      display: block;
      margin: 0 auto;
      min-width: 28rem;
      height: auto;
    }

    #status {
      margin: 0;
      color: #495c76;
    }
  </style>
</head>
<body>
  <main>
    ${links.length ? `<nav aria-label="Examples">${links.join(" ")}</nav>` : ""}
    <h1>${title}</h1>
    <section id="diagram" aria-label="State diagram" aria-busy="true">
      <p id="status" role="status">Rendering diagram…</p>
    </section>
    <pre id="source" hidden>${source}</pre>
    <noscript>Enable JavaScript to display the state diagram.</noscript>
  </main>
  <script src="https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.min.js"></script>
  <script>
    const diagram = document.getElementById("diagram");
    const status = document.getElementById("status");

    async function render() {
      try {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: "base",
          themeVariables: {
            primaryColor: "#eaf2fe",
            primaryBorderColor: "#6b89b6",
            primaryTextColor: "#172539",
            lineColor: "#526c92",
          },
        });
        const source = document.getElementById("source").textContent;
        const { svg } = await mermaid.render("statechart", source);
        diagram.innerHTML = svg;
      } catch {
        status.textContent = "The diagram could not be rendered.";
      } finally {
        diagram.setAttribute("aria-busy", "false");
      }
    }

    render();
  </script>
</body>
</html>
`;
}
