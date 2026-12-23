import { posix } from "node:path";

export const home = "README.md";
export const report = "requirements-analysis/README.md";
export const byTicket = "requirements-analysis/by-ticket.md";
export const byEndpoint = "requirements-analysis/by-endpoint.md";

// Keep untrusted source strings in text nodes, including Markdown and HTML in quotes.
export function plain(value: string) {
  return value.replace(/\s+/g, " ").trim().replace(/[&<>\[\]\\`*_~|!#]/g, c => "&#" + c.charCodeAt(0) + ";");
}
// Markdown and HTML normally collapse whitespace. Preserve meaningful runs
// in a preformatted text block, escaping source HTML and link delimiters.
export function needsBlock(value: string) {
  return /[\r\n\t]| {2}|^\s|\s$/.test(value);
}
export function verbatim(value: string, quoted = false) {
  if (needsBlock(value)) {
    const escaped = value.replace(/[&<>\[\]]/g, c => "&#" + c.charCodeAt(0) + ";");
    return "\n\n<pre>" + escaped + "</pre>\n\n";
  }
  return quoted ? "«" + plain(value) + "»" : plain(value);
}
export function anchor(id: string) {
  if (!/^[\w-]+$/.test(id)) throw new Error("Unsafe document anchor");
  return '<a id="' + id + '"></a>';
}
export function link(from: string, to: string, label: string, id?: string) {
  const file = from === to && id ? "" : posix.relative(posix.dirname(from), to);
  return "[" + plain(label) + "](" + file + (id ? "#" + id : "") + ")";
}
export function ticketLink(from: string, id: string) {
  return link(from, byTicket, "ADO " + id, "ticket-" + id);
}
export function document(file: string, title: string, body: string[]) {
  const nav = [[home, "Огляд"], [report, "Покриття"], [byTicket, "Тікети"], [byEndpoint, "API"]] as const;
  return ["# " + plain(title), nav.filter(([path]) => path !== file).map(([path, name]) => link(file, path, name)).join(" · "),
    ...body].filter(Boolean).join("\n\n") + "\n";
}

export function verifyLinks(files: Map<string, string>) {
  const targets = new Map<string, Set<string>>();
  let links = 0;
  for (const [file, body] of files) {
    const ids = new Set<string>();
    for (const match of body.matchAll(/<a id="([\w-]+)"><\/a>/g)) {
      const id = match[1]!;
      if (ids.has(id)) throw new Error("Duplicate anchor " + file + "#" + id);
      ids.add(id);
    }
    targets.set(file, ids);
  }
  for (const [file, body] of files) {
    for (const match of body.matchAll(/\]\(([^)\n]*)\)/g)) {
      const href = match[1]!;
      if (/^https?:\/\//i.test(href)) continue;
      const [path, id] = href.split("#");
      const dest = path ? posix.join(posix.dirname(file), path) : file;
      const anchors = targets.get(dest);
      if (!anchors || (id && !anchors.has(id))) throw new Error("Broken link in " + file + " to " + href);
      links++;
    }
  }
  return links;
}
