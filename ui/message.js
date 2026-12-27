// Draws the text of a message: Markdown, code, diagrams and cards. Every text becomes a text node and every tag one of
// the fixed parts here, so nothing in a message can become HTML of its own.
import { diagram } from "/diagram.js";
import { h, svg } from "/dom.js";
import { read } from "/markup.js";

const COLOURS = { blue: "blue", info: "blue", green: "green", success: "green", amber: "amber", yellow: "amber", orange: "amber", warning: "amber", red: "red", danger: "red", error: "red" };
const ICONS = {
  "arrow-down": "M12 5v14M6 13l6 6 6-6", "arrow-right": "M5 12h14M13 6l6 6-6 6", check: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M8 12.5l2.7 2.7L16 9.5", x: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M9 9l6 6M15 9l-6 6",
  clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7v5l3 2", alert: "M12 4L2.5 20h19zM12 10v4M12 17v.5", code: "M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14", pen: "M4 20l1-5L16 4l4 4L9 19zM13.5 6.5l4 4",
  database: "M4 6c0-4 16-4 16 0s-16 4-16 0v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0", server: "M4 4h16v7H4zM4 13h16v7H4zM8 7.5h.5M8 16.5h.5", user: "M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8M4 21c0-8 16-8 16 0", robot: "M5 9h14v10H5zM12 9V5M9 13v2M15 13v2",
  lock: "M5 11h14v10H5zM8 11V8a4 4 0 0 1 8 0v3", money: "M3 6h18v12H3zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5", globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18", search: "M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13M15.5 15.5L21 21",
  package: "M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9",
};
const SAME = { "check-circle": "check", "check-circle-filled": "check", "x-circle": "x", "pen-tool": "pen", "alert-triangle": "alert", warning: "alert", bot: "robot", lightning: "alert" };
const own = (table, key) => (Object.hasOwn(table, key ?? "") ? table[key] : undefined);

const MARKS = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\[\]\n]+)\]\((https?:\/\/[^\s()]+)\)|(https?:\/\/[^\s<>"'()\]]*[^\s<>"'()\].,;:!?*])|(?<![\w@.])@([\p{L}\p{N}][\p{L}\p{N}._-]*)/gu;
const link = (href, text) => h("a", { href, target: "_blank", rel: "noreferrer noopener", title: text === href ? null : href }, text);

/** mention(name) gives the node for @name, or null when nobody is called that. */
function inline(text, mention) {
  const parts = [];
  let end = 0;
  for (const match of text.matchAll(MARKS)) {
    const [all, code, bold, label, target, address, word] = match;
    let node;
    let length = all.length;
    if (code) node = h("code", {}, code);
    else if (bold) node = h("strong", {}, inline(bold, mention));
    else if (label) node = link(target, label);
    else if (address) node = link(address, address);
    else {
      const name = word.replace(/[._-]+$/, "");
      node = mention(name);
      if (!node) continue;
      length = 1 + name.length;
    }
    parts.push(text.slice(end, match.index), node);
    end = match.index + length;
  }
  return [...parts, text.slice(end)].filter((part) => part !== "");
}

function icon(name, colour) {
  const path = own(ICONS, own(SAME, name) ?? name);
  return path ? h("span", { class: `icon ${colour}`, "aria-hidden": "true" }, svg("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round" }, svg("path", { d: path }))) : null;
}

function bar(value, colour) {
  const share = Math.min(100, Math.max(0, Number.parseFloat(value) || 0));
  const fill = h("span", {});
  fill.style.width = `${share}%`;
  return h("div", { class: `bar ${colour}`, role: "img", "aria-label": `${share}%` }, fill);
}

function draw(node, mention) {
  const all = (children) => children.map((child) => draw(child, mention));
  const say = (text) => inline(text, mention);
  const { attributes: a = {} } = node;
  const colour = own(COLOURS, a.color) ?? own(COLOURS, a.background) ?? "";
  const placed = [["start", "center", "end"].includes(a.align) && `align-${a.align}`, ["center", "end", "between"].includes(a.justify) && `justify-${a.justify}`].filter(Boolean).join(" ");
  switch (node.type) {
    case "p": return h("p", {}, say(node.text));
    case "span": return h("span", {}, say(node.text));
    case "heading": return h("h4", { class: node.level < 3 ? "large" : null }, say(node.text));
    case "rule": case "divider": return h("hr");
    case "quote": return h("blockquote", {}, all(node.children));
    case "code": return node.language === "mermaid" ? diagram(node.text.trim()) : h("pre", {}, node.text);
    case "list": return h(node.start === null ? "ul" : "ol", { start: node.start }, node.items.map((item) => h("li", {}, say(item.text), all(item.children))));
    case "table": return h("div", { class: "table" }, h("table", {}, h("thead", {}, h("tr", {}, node.head.map((cell) => h("th", {}, say(cell))))),
      h("tbody", {}, node.rows.map((row) => h("tr", {}, row.map((cell) => h("td", {}, say(cell))))))));
    case "card": return h("section", { class: "sheet" }, all(node.children));
    case "box": return h("div", { class: `box ${colour} ${placed}` }, all(node.children));
    case "row": return h("div", { class: `line ${placed}` }, all(node.children));
    case "grid": return h("div", { class: `grid c${Math.min(4, Math.max(1, Number.parseInt(a.columns, 10) || 2))}` }, all(node.children));
    case "grid-item": return h("div", { class: "cell" }, all(node.children));
    case "title": return h("h4", {}, all(node.children));
    case "caption": return h("p", { class: "caption" }, all(node.children));
    case "text": return h("p", { class: `toned ${colour}` }, all(node.children));
    case "badge": return h("span", { class: `mark ${colour}` }, all(node.children));
    case "icon": return icon(a.name, colour);
    case "bar": return bar(a.value, colour);
    case "spacer": return h("span", { class: "spacer" });
  }
  return null;
}

export const message = (text, mention) => read(text).map((node) => draw(node, mention));
