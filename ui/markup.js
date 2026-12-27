// Reads the Markdown and the card tags of a message into a tree of plain objects. It knows nothing about the page, so
// the tests run it in Node. message.js draws the tree. Whatever it does not understand stays text.

/** Tags inside <card>. true: holds blocks. "line": holds one line of text. false: empty. grid-item only groups. */
const TAGS = { box: true, row: true, grid: true, "grid-item": true, title: "line", caption: "line", text: "line", badge: "line", icon: false, bar: false, divider: false, spacer: false };
const TAG = /<(\/?)([a-z][a-z-]*)((?:\s+[a-zA-Z]+(?:=(?:"[^"]*"|\{[^{}]*\}|[^\s"'<>{}\/]+))?)*)\s*(\/?)>/g;
const ATTRIBUTE = /([a-zA-Z]+)(?:=(?:"([^"]*)"|\{([^{}]*)\}|([^\s]+)))?/g;
const DEPTH = 8;

const FENCE = /^\s*```\s*([\w-]*)\s*$/;
const ITEM = /^(\s*)(?:([-*•])|(\d{1,4})[.)])\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE = /^\s*>\s?/;
const COLUMNS = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const CARD = /^\s*<card(?=[\s>])/;

const indent = (line) => line.length - line.trimStart().length;
const cells = (line) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));

function dedent(lines) {
  const least = Math.min(...lines.filter((line) => line.trim()).map(indent));
  return Number.isFinite(least) ? lines.map((line) => line.slice(least)) : lines;
}

const isTable = (lines, i) => lines[i].includes("|") && i + 1 < lines.length && lines[i + 1].includes("-") && COLUMNS.test(lines[i + 1]) && cells(lines[i]).length === cells(lines[i + 1]).length;

/** cards: whether a <card> may start here. It may not inside another one. */
function blocks(lines, cards, depth) {
  const out = [];
  let words = [];
  const flush = () => { if (words.length) out.push({ type: "p", text: words.join("\n") }); words = []; };
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const fence = FENCE.exec(line);
    const heading = HEADING.exec(line);
    const item = depth < DEPTH && ITEM.exec(line);
    if (!line.trim()) { flush(); i++; continue; }
    if (fence) {
      let end = i + 1;
      while (end < lines.length && !/^\s*```\s*$/.test(lines[end])) end++;
      flush();
      out.push({ type: "code", language: fence[1], text: lines.slice(i + 1, end).join("\n") });
      i = end + 1;
      continue;
    }
    if (cards && CARD.test(line)) {
      const read = card(lines, i, depth);
      if (read) {
        flush();
        out.push(read.node);
        lines = [read.rest, ...lines.slice(read.next)];
        i = 0;
        continue;
      }
    }
    if (heading) { flush(); out.push({ type: "heading", level: heading[1].length, text: heading[2] }); i++; continue; }
    if (RULE.test(line)) { flush(); out.push({ type: "rule" }); i++; continue; }
    if (isTable(lines, i)) {
      flush();
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes("|"); i++) rows.push(head.map((_, n) => cells(lines[i])[n] ?? ""));
      out.push({ type: "table", head, rows });
      continue;
    }
    if (QUOTE.test(line) && depth < DEPTH) {
      flush();
      const inner = [];
      for (; i < lines.length && QUOTE.test(lines[i]); i++) inner.push(lines[i].replace(QUOTE, ""));
      out.push({ type: "quote", children: blocks(inner, false, depth + 1) });
      continue;
    }
    if (item) {
      flush();
      const list = { type: "list", start: item[3] === undefined ? null : Number(item[3]), items: [] };
      const level = item[1].length;
      for (let next = item; next;) {
        const inner = [];
        for (i++; i < lines.length && (lines[i].trim() ? indent(lines[i]) > level : lines.slice(i).find((l) => l.trim()) && indent(lines.slice(i).find((l) => l.trim())) > level); i++) inner.push(lines[i]);
        list.items.push({ text: next[4], children: blocks(dedent(inner), false, depth + 1) });
        let ahead = i;
        while (ahead < lines.length && !lines[ahead].trim()) ahead++;
        next = ahead < lines.length ? ITEM.exec(lines[ahead]) : null;
        if (next && (next[1].length !== level || (next[3] === undefined) !== (list.start === null))) next = null;
        if (next) i = ahead;
      }
      out.push(list);
      continue;
    }
    words.push(line);
    i++;
  }
  flush();
  return out;
}

function attributes(text) {
  const out = {};
  for (const [, name, quoted, braced, bare] of text.matchAll(ATTRIBUTE)) out[name] = (quoted ?? braced ?? bare ?? "true").replace(/^["'`]|["'`]$/g, "");
  return out;
}

/** Reads from <card> to </card>. Returns null when it never ends, and the caller then shows it as text. */
function card(lines, from, depth) {
  const text = lines.slice(from).join("\n");
  const end = text.indexOf("</card>");
  TAG.lastIndex = 0;
  const first = TAG.exec(text);
  if (end < 0 || first?.[2] !== "card" || first[4] || first.index !== indent(text) || first.index > end) return null;
  const root = { type: "card", attributes: attributes(first[3]), children: [] };
  const open = [root];
  let words = "";
  const flush = () => {
    const parent = open.at(-1);
    if (words.trim()) parent.children.push(...(TAGS[parent.type] === "line" ? [{ type: "span", text: words.trim().replace(/\s*\n\s*/g, " ") }] : blocks(dedent(words.split("\n")), false, depth + open.length)));
    words = "";
  };
  const inner = text.slice(TAG.lastIndex, end);
  TAG.lastIndex = 0; // matchAll starts from here.
  let at = 0;
  for (const match of inner.matchAll(TAG)) {
    const [all, closing, name, given, empty] = match;
    words += inner.slice(at, match.index);
    at = match.index + all.length;
    const known = Object.hasOwn(TAGS, name);
    const opened = open.findLastIndex((node, i) => i > 0 && node.type === name);
    if (!known || (closing ? opened < 0 : TAGS[open.at(-1).type] === "line" || open.length > DEPTH)) { words += all; continue; }
    flush();
    if (closing) open.length = opened; // Also ends what was left open inside it.
    else {
      const node = { type: name, attributes: attributes(given), children: [] };
      open.at(-1).children.push(node);
      if (!empty && TAGS[name]) open.push(node);
    }
  }
  words += inner.slice(at);
  flush();
  const after = text.slice(end + "</card>".length);
  const [rest = ""] = after.split("\n");
  return { node: root, rest, next: from + text.slice(0, end).split("\n").length };
}

export const read = (text) => blocks(text.replaceAll("\r\n", "\n").split("\n"), true, 0);
