// Shows a ```mermaid block as a picture. A hidden frame draws it (draw.html), and the page only ever shows the result as
// an image: scripts, links and outside files inside an image do nothing, whatever an agent wrote.
import { h } from "/dom.js";

const drawn = new Map(); // Theme and source -> answer, because every live update builds all messages again.
const waiting = new Map(); // Number -> what to do with the answer.
const dark = matchMedia("(prefers-color-scheme: dark)");
const KEEP = 200;
let frame;
let ready;
let count = 0;

function ask(source, theme) {
  ready ??= new Promise((resolve) => {
    addEventListener("message", (event) => {
      if (event.source !== frame?.contentWindow || event.origin !== location.origin) return;
      if (event.data.ready) return resolve();
      waiting.get(event.data.id)?.(event.data);
      waiting.delete(event.data.id);
    });
    frame = h("iframe", { src: "/draw.html", class: "offstage", "aria-hidden": "true", tabindex: "-1" });
    document.body.append(frame);
  });
  const id = ++count;
  return ready.then(() => new Promise((resolve) => {
    waiting.set(id, resolve);
    frame.contentWindow.postMessage({ id, source, theme }, location.origin);
  }));
}

const picture = (answer) => h("img", { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(answer.svg)}`, width: answer.width, height: answer.height, alt: "Diagram", decoding: "sync" });

function enlarge(answer, source) {
  const canvas = h("div", { class: "canvas" }, picture(answer));
  const size = h("button", { class: "quiet", type: "button", onclick: () => fit(!canvas.classList.contains("fit")) });
  const fit = (on) => { canvas.classList.toggle("fit", on); size.textContent = on ? "Actual size" : "Fit to window"; };
  const dialog = h("dialog", { class: "zoom", "aria-label": "Diagram", onclose: () => dialog.remove(), onclick: (event) => { if (event.target === dialog) dialog.close(); } },
    h("div", { class: "head" }, h("h2", {}, "Diagram"), size, h("button", { class: "quiet", type: "button", onclick: () => dialog.close() }, "Close")),
    canvas, h("details", {}, h("summary", {}, "Source"), h("pre", {}, source)));
  document.body.append(dialog);
  dialog.showModal();
  // Fitting a wide diagram would make its text too small to read, so that one starts at its own size and scrolls.
  fit(Math.min(canvas.clientWidth / answer.width, canvas.clientHeight / answer.height) > 0.7);
}

function fill(box, answer, source) {
  if (answer.error) box.replaceChildren(h("figcaption", { title: answer.error }, "This diagram can't be drawn. Its source:"), h("pre", {}, source));
  else box.replaceChildren(h("button", { type: "button", title: "Show larger", "aria-label": "Diagram, show larger", onclick: () => enlarge(answer, source) }, picture(answer)));
}

export function diagram(source) {
  const theme = dark.matches ? "dark" : "light";
  const key = `${theme}\n${source}`;
  const box = h("figure", { class: "diagram" });
  const known = drawn.get(key);
  if (known && !(known instanceof Promise)) { fill(box, known, source); return box; }
  box.append(h("figcaption", {}, "Drawing the diagram…"));
  const work = known ?? ask(source, theme).then((answer) => { drawn.set(key, answer); return answer; });
  if (!known) {
    drawn.set(key, work);
    if (drawn.size > KEEP) drawn.delete(drawn.keys().next().value);
  }
  work.then((answer) => {
    // The picture is taller than the line it replaces: stay at the newest message.
    const list = box.closest(".messages");
    const bottom = list && list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    fill(box, answer, source);
    if (bottom) list.scrollTop = list.scrollHeight;
  });
  return box;
}

export const onTheme = (redraw) => dark.addEventListener("change", redraw);
