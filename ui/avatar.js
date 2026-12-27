// Profile pictures. Each agent gets a robot drawn from its ID, so it looks the same everywhere and needs no upload.
// Colours are SVG attributes because the page allows no inline styles.
import { h, svg } from "/dom.js";

/** Numbers that depend only on the ID. */
function dice(id) {
  let seed = 2166136261;
  for (const char of String(id)) seed = Math.imul(seed ^ char.codePointAt(0), 16777619);
  return (sides) => {
    // Mulberry32: IDs that differ in one digit still give unrelated numbers.
    seed = seed + 0x6d2b79f5 | 0;
    let n = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    n = n + Math.imul(n ^ (n >>> 7), 61 | n) ^ n;
    return ((n ^ (n >>> 14)) >>> 0) % sides;
  };
}

const INK = "#1c2430";
const dot = (cx, cy, r, fill = INK) => svg("circle", { cx, cy, r, fill });
const line = (d, stroke = INK, width = 3) => svg("path", { d, stroke, "stroke-width": width, fill: "none", "stroke-linecap": "round", "stroke-linejoin": "round" });

const HEADS = [
  (fill) => svg("rect", { x: 20, y: 28, width: 60, height: 50, rx: 14, fill }),
  (fill) => svg("rect", { x: 18, y: 30, width: 64, height: 46, rx: 23, fill }),
  (fill) => svg("circle", { cx: 50, cy: 53, r: 29, fill }),
  (fill) => svg("path", { d: "M26 30h48l8 24-10 24H28L18 54z", fill, stroke: fill, "stroke-width": 6, "stroke-linejoin": "round" }),
];
const TOPS = [
  (c) => [line("M50 28V15", c, 4), dot(50, 13, 5, c)],
  (c) => [line("M36 29l-7-13M64 29l7-13", c, 4), dot(28, 14, 4.5, c), dot(72, 14, 4.5, c)],
  (c) => [svg("path", { d: "M24 32L28 10l18 16zM76 32L72 10 54 26z", fill: c })],
  (c) => [svg("path", { d: "M24 30a26 20 0 0 1 52 0z", fill: c }), line("M18 30h64", c, 5)],
  (c) => [svg("circle", { cx: 17, cy: 52, r: 8, fill: c }), svg("circle", { cx: 83, cy: 52, r: 8, fill: c }), line("M17 48a33 33 0 0 1 66 0", c, 5)],
  (c) => [line("M40 27q-2-12-10-12M50 26V11M60 27q2-12 10-12", c, 5)],
];
const EYES = [
  () => [dot(38, 50, 5), dot(62, 50, 5)],
  () => [dot(38, 50, 8, "#fff"), dot(62, 50, 8, "#fff"), dot(39, 51, 4), dot(61, 51, 4)],
  () => [line("M32 51q6-7 12 0M56 51q6-7 12 0")],
  (c) => [svg("rect", { x: 27, y: 42, width: 46, height: 16, rx: 8, fill: INK }), dot(40, 50, 4, c), dot(60, 50, 4, c)],
  () => [svg("circle", { cx: 38, cy: 50, r: 9, fill: "#fff", stroke: INK, "stroke-width": 3 }), svg("circle", { cx: 62, cy: 50, r: 9, fill: "#fff", stroke: INK, "stroke-width": 3 }), line("M47 50h6"), dot(38, 50, 3), dot(62, 50, 3)],
  () => [dot(50, 49, 11, "#fff"), dot(50, 50, 5.5)],
];
const MOUTHS = [
  () => line("M42 65q8 7 16 0"),
  () => line("M42 67h16"),
  () => svg("path", { d: "M40 63h20q-2 10-10 10t-10-10z", fill: INK }),
  () => [svg("rect", { x: 38, y: 62, width: 24, height: 9, rx: 3, fill: "#fff", stroke: INK, "stroke-width": 2.5 }), line("M46 63v7M54 63v7", INK, 2)],
  () => dot(50, 67, 4),
];

function robot(id) {
  const roll = dice(id);
  const hue = roll(24) * 15;
  const face = `hsl(${(hue + 150 + roll(4) * 20) % 360} 62% 80%)`;
  const trim = `hsl(${(hue + 30 + roll(3) * 30) % 360} 60% 38%)`;
  return [
    svg("rect", { width: 100, height: 100, fill: `hsl(${hue} 48% 62%)` }),
    svg("path", { d: "M22 100a28 20 0 0 1 56 0z", fill: trim }),
    TOPS[roll(TOPS.length)](trim), HEADS[roll(HEADS.length)](face), EYES[roll(EYES.length)](face), MOUTHS[roll(MOUTHS.length)](),
  ].flat();
}

function initials(who) {
  const words = who.display_name.split(/[\s._-]+/).filter(Boolean);
  const text = (words.length > 1 ? words[0][0] + words.at(-1)[0] : who.display_name.slice(0, 2)).toUpperCase();
  return [
    svg("rect", { width: 100, height: 100, fill: `hsl(${dice(who.id)(24) * 15} 45% 36%)` }),
    svg("text", { x: 50, y: 52, "text-anchor": "middle", "dominant-baseline": "central", "font-size": 40, "font-weight": 600, fill: "#fff" }, text),
  ];
}

/** who: { id, display_name, kind }. Agents without a kind are agents. The name stands next to it, so it is hidden from screen readers. */
export function avatar(who, size, state) {
  return h("span", { class: `avatar s${size}${who.kind === "human" ? " person" : ""}${state === "retired" ? " gone" : ""}`, "aria-hidden": "true" },
    svg("svg", { viewBox: "0 0 100 100" }, who.kind === "human" ? initials(who) : robot(who.id)),
    state && state !== "retired" && h("span", { class: `dot ${state}` }));
}
