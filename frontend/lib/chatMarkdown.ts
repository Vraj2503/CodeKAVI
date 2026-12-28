import type { Root } from "mdast";
import type { Plugin } from "unified";

function expandTable(line: string): string {
  // Match the collapsed format only when it has a header, a separator, and data.
  if (!/^\\?\|[^\n]*\|[ \t]*$/.test(line)) return line;
  const rows = line.trimEnd().replace(/^\\/, "").split(/(?<=(?<!\\)\|)[ \t]+(?=\|)/);
  const separator = rows[1];
  if (rows.length < 3 || !/^\|(?:[ \t]*:?-+:?[ \t]*\|){2,}$/.test(separator)) {
    return line;
  }

  const pipeCount = separator.split("|").length;
  if (!rows.every((row) => row.split(/(?<!\\)\|/).length === pipeCount)) return line;
  return `\n${rows.join("\n")}\n`;
}

// Repair saved replies at render time. Only inspect top-level paragraph source,
// so fenced examples, code blocks and valid Markdown tables keep their syntax.
export const remarkCollapsedTables: Plugin<[], Root> = function () {
  return (tree, file) => {
    const source = String(file);
    let markdown = source;

    for (const node of [...tree.children].reverse()) {
      if (node.type !== "paragraph") continue;
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) continue;

      const paragraph = source.slice(start, end);
      const expanded = paragraph.replace(/[^\r\n]+/g, expandTable);
      if (expanded !== paragraph) {
        markdown = markdown.slice(0, start) + expanded + markdown.slice(end);
      }
    }

    // This processor uses the same Markdown parser that produced the input root.
    if (markdown !== source) return this.parse(markdown) as Root;
  };
};
