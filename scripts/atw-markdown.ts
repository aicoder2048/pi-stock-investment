const tag = (name: string) => (body: string) => `<${name}>${body}</${name}>`;

const opinion: Bun.markdown.RenderCallbacks = {
  text: (text) => Bun.escapeHTML(text),
  heading: (body, { level }) => tag("h" + Math.min(6, Math.max(3, level + 1)))(body),
  paragraph: tag("p"),
  blockquote: tag("blockquote"),
  code: (body) => `<pre><code>${body}</code></pre>`,
  codespan: tag("code"),
  list: (body, { ordered }) => tag(ordered ? "ol" : "ul")(body),
  listItem: tag("li"),
  hr: () => "<hr>",
  table: (body) => `<div class="scroll" tabindex="0"><table>${body}</table></div>`,
  thead: tag("thead"),
  tbody: tag("tbody"),
  tr: tag("tr"),
  th: tag("th"),
  td: tag("td"),
  strong: tag("strong"),
  emphasis: tag("em"),
  strikethrough: tag("del"),
  link: (label) => label,
  image: (alt) => alt,
};

export function renderOpinion(raw: string): string {
  // A percent sign before the closing delimiter can prevent emphasis next to Chinese text.
  const source = raw.replace(/(\*\*[+−-]?\d+(?:\.\d+)?%\*\*)(?=\p{Script=Han})/gu, "$1 ");
  return Bun.markdown.render(source, opinion, { noHtmlBlocks: true, noHtmlSpans: true, tables: true });
}
