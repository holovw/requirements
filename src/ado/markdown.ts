import TurndownService from "turndown";

const converter = new TurndownService({ headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced" });
converter.remove(["script", "style"]);
converter.addRule("embedded-image", {
  filter: node => node.nodeName === "IMG" && /^data:/i.test(node.getAttribute("src") ?? ""),
  replacement: (_, node) => `![${(node as HTMLElement).getAttribute("alt") ?? ""}](embedded-image)`,
});

converter.addRule("table", {
  filter: "table",
  replacement: (_, node) => {
    const table = node as HTMLTableElement;
    const rows = Array.from(table.rows, tr => Array.from(tr.cells));
    const width = rows[0]?.length;
    // Keep complex layouts intact instead of guessing which headers belong to merged cells.
    if (!width || table.querySelector("table,caption,[rowspan],[colspan]") || rows.some(row => row.length !== width)) {
      return "\n\n" + table.outerHTML + "\n\n";
    }
    const lines = rows.map(row => "| " + row.map(cell =>
      converter.turndown(cell.innerHTML).replaceAll("|", "\\|").replace(/\n+/g, "<br>"),
    ).join(" | ") + " |");
    if (!rows[0]!.some(cell => cell.tagName === "TH")) lines.unshift("|".repeat(width + 1));
    lines.splice(1, 0, "|" + " --- |".repeat(width));
    return "\n\n" + lines.join("\n") + "\n\n";
  },
});

export function markdown(value: string) {
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (!/<\/?(?:a|b|br|code|del|div|em|font|h[1-6]|i|img|li|ol|p|pre|s|script|span|strong|style|table|u|ul|blockquote)\b[^>]*>|&(?:#\d+|#x[\da-f]+|[a-z]+);/i.test(text)) return text;
  return converter.turndown(text).replaceAll("\u00a0", " ").trim();
}

export function mentions(value: string) {
  const ids = new Set<string>();
  for (const match of value.matchAll(/(?:\bAB#|(?:^|[\s([>])#|\/_workitems\/edit\/|\b(?:US|TASK|BUG)-)([1-9]\d*)\b/gi)) {
    ids.add(match[1]!);
  }
  return ids;
}
