// Agent names and the lookalike check. Names are never reused, because agent rows are never deleted.

// Letters from other scripts, and digits, that read as a Latin letter.
const LOOKALIKES: Record<string, string> = {
  "0": "o", "1": "l", i: "l", "|": "l", "5": "s",
  "а": "a", "в": "b", "е": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t",
  "у": "y", "х": "x", "ѕ": "s", "і": "l", "ј": "j", "ԁ": "d", "ԛ": "q", "ԝ": "w",
  "α": "a", "β": "b", "ε": "e", "ι": "l", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
};

/** Two names with the same skeleton look alike to a reader. */
export function skeleton(name: string): string {
  const plain = name.normalize("NFKC").toLowerCase().replace(/[-_.\s]/g, "");
  return [...plain].map((char) => LOOKALIKES[char] ?? char).join("");
}

export function shortTask(task: string): string {
  return task.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
}

/** Relaycast accepts lowercase letters, digits and hyphens in a channel name. */
export function slug(value: string): string {
  const last = value.split("/").filter(Boolean).at(-1) ?? "";
  return last.toLowerCase().replace(/\.git$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Names mentioned in a text, without the @ sign and without closing punctuation. */
export function mentions(text: string): string[] {
  const found = [...text.matchAll(/(?<![\w@.])@([\p{L}\p{N}][\p{L}\p{N}._-]*)/gu)].map((m) => m[1]!.replace(/[._-]+$/, ""));
  return [...new Set(found)];
}
