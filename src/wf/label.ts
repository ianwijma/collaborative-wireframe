/**
 * Label codec between the model and `.wf` text (wf-language 6.1, 6.3, 6.5).
 *
 * Model label = IW label syntax minus the statement-level escapes:
 *  - `\;` `\#` `\"` `\\` are decoded to the plain character,
 *  - a backslash before a flag-shaped word (`\.5`, `\.com`) is dropped,
 *  - `|` and `*` (parts, active marker) and `\|`, `\*` stay exactly as IW reads them.
 * Runs of whitespace collapse to one space (IW does the same); one leading and one trailing
 * space survive through quotes.
 */

export const FLAG_SHAPED = /^\.[a-z]*\d*$/;

export function isFlagShaped(word: string): boolean {
  return word.length > 1 && FLAG_SHAPED.test(word);
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export function encodeLabel(raw: string | undefined): string {
  if (!raw) return "";
  const s = raw.replace(CONTROL, "").replace(/[\s\u0085]+/g, " ");
  if (s === "") return "";
  const lead = s.startsWith(" ");
  const trail = s.endsWith(" ");
  const words = s.split(" ").map((w) => {
    if (isFlagShaped(w)) return `\\${w}`;
    let out = "";
    for (let i = 0; i < w.length; i++) {
      const c = w[i]!;
      const next = w[i + 1];
      if (c === ";" || c === '"') out += `\\${c}`;
      else if (c === "#") out += next === undefined ? "\\#" : "#";
      else if (c === "\\") out += next !== undefined && ";#\"\\".includes(next) ? "\\\\" : "\\";
      else out += c;
    }
    // a literal `\.5` would read back as the escaped flag word `.5`: double the backslash
    if (/^\\\.[a-z]*\d*$/.test(out) && out.length > 2) out = `\\${out}`;
    return out;
  });
  const body = words.join(" ");
  if (!lead && !trail) return body;
  // a trailing backslash would escape the closing quote: double it (it decodes to one backslash)
  return `"${body.endsWith("\\") ? `${body}\\` : body}"`;
}

/** Strip one outer quote pair (wf-language 6.3): starts with `"`, ends with an unescaped `"`. */
export function stripOuterQuotes(s: string): string {
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  let backslashes = 0;
  for (let i = s.length - 2; i >= 0 && s[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 0 ? s.slice(1, -1) : s;
}

export function decodeLabel(raw: string): string {
  const words = raw.split(" ").map((w) => {
    const m = /^\\(\.[a-z]*\d*)$/.exec(w);
    return m && m[1]!.length > 1 ? m[1]! : w;
  });
  const s = words.join(" ");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const next = s[i + 1];
    if (c === "\\" && next !== undefined && ";#\"\\".includes(next)) {
      out += next;
      i++;
    } else out += c;
  }
  return out;
}
