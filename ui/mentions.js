// The list that opens after @ in a message box. Keyboard: up and down, Enter or Tab to take, Escape to close.
import { h } from "/dom.js";

const LIMIT = 8;
let count = 0;

const plain = (text) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

/** Lower is better; undefined does not match. */
function score(entry, query) {
  const [name, handle] = [plain(entry.label.replace(/^@/, "")), entry.insert];
  if (!query) return 0;
  if (name.startsWith(query) || handle.startsWith(query)) return 0;
  if (name.split(" ").some((word) => word.startsWith(query))) return 1;
  if (name.includes(query) || handle.includes(query)) return 2;
  return plain(entry.about).split(/[\s,]+/).some((word) => word.startsWith(query)) ? 3 : undefined;
}

export function mentionPicker(text, candidates) {
  const id = `mentions${++count}`;
  const list = h("ul", { class: "picker", id, role: "listbox", "aria-label": "Who to mention", hidden: true });
  let found = [];
  let index = 0;
  let dismissed = -1; // Where an @ stands whose list was closed with Escape.
  for (const [key, value] of Object.entries({ role: "combobox", "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": id })) text.setAttribute(key, value);

  function token() {
    if (text.selectionStart !== text.selectionEnd) return null;
    const match = /(?:^|[\s([{])@([\p{L}\p{N}._-]*)$/u.exec(text.value.slice(0, text.selectionStart));
    return match && { query: plain(match[1]), start: text.selectionStart - match[1].length - 1 };
  }

  function close() {
    list.hidden = true;
    found = [];
    text.setAttribute("aria-expanded", "false");
    text.removeAttribute("aria-activedescendant");
  }

  function mark() {
    [...list.children].forEach((row, i) => row.setAttribute("aria-selected", String(i === index)));
    list.children[index]?.scrollIntoView({ block: "nearest" });
    text.setAttribute("aria-activedescendant", `${id}-${index}`);
  }

  function take(entry) {
    const at = token();
    if (!at) return close();
    // Replace the rest of the word too when the caret stands inside it.
    const rest = /^[\p{L}\p{N}._-]*/u.exec(text.value.slice(text.selectionStart))[0].length;
    const end = text.selectionStart + rest;
    text.setRangeText(`@${entry.insert}${/^\s/.test(text.value.slice(end)) ? "" : " "}`, at.start, end, "end");
    close();
    text.focus();
    text.dispatchEvent(new Event("input"));
  }

  function update() {
    const at = token();
    if (!at) dismissed = -1;
    if (!at || at.start === dismissed) return close();
    const chosen = found[index]?.insert;
    found = candidates().map((entry, order) => ({ entry, order, rank: score(entry, at.query) })).filter((c) => c.rank !== undefined)
      .sort((a, b) => a.rank - b.rank || a.order - b.order).slice(0, LIMIT).map((c) => c.entry);
    if (!found.length || (found.length === 1 && found[0].insert === at.query)) return close();
    index = Math.max(0, list.hidden ? 0 : found.findIndex((entry) => entry.insert === chosen));
    list.replaceChildren(...found.map((entry, i) => h("li", { role: "option", id: `${id}-${i}`, onpointermove: () => { if (index !== i) { index = i; mark(); } },
      // A press must not take the focus out of the message box.
      onpointerdown: (event) => event.preventDefault(), onclick: () => take(entry) },
      entry.picture ? entry.picture() : h("span", { class: "avatar s28 group", "aria-hidden": "true" }, "@"),
      h("span", { class: "name" }, entry.label, h("span", { class: "sub" }, entry.about)),
      entry.group ? null : h("span", { class: "handle" }, `@${entry.insert}`))));
    list.hidden = false;
    text.setAttribute("aria-expanded", "true");
    mark();
  }

  text.addEventListener("input", update);
  text.addEventListener("click", update);
  text.addEventListener("keyup", (event) => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) update(); });
  text.addEventListener("blur", close);

  return {
    list, close,
    /** Returns true when the list used the key. */
    key(event) {
      if (list.hidden || event.isComposing) return false;
      if (event.key === "ArrowDown") index = (index + 1) % found.length;
      else if (event.key === "ArrowUp") index = (index + found.length - 1) % found.length;
      else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) { event.preventDefault(); take(found[index]); return true; }
      else if (event.key === "Escape") { event.preventDefault(); dismissed = token()?.start ?? -1; close(); return true; }
      else return false;
      event.preventDefault();
      mark();
      return true;
    },
    /** The @ button, for touch screens and the mouse. */
    open() {
      text.focus();
      dismissed = -1;
      if (!token()) {
        const before = text.value.slice(0, text.selectionStart);
        text.setRangeText(`${before && !/\s$/.test(before) ? " " : ""}@`, text.selectionStart, text.selectionEnd, "end");
        text.dispatchEvent(new Event("input"));
      } else update();
    },
  };
}
