const KEY = "cw.userId";
const NAME_KEY = "cw.userName";
const COLOR_KEY = "cw.userColor";

export const MAX_NAME = 24;

/** Swatches for the first-open prompt (D68). The LLM keeps #c2410c, so it is not offered. */
export const COLORS: readonly string[] = [
  "#2563eb",
  "#16a34a",
  "#9333ea",
  "#db2777",
  "#0891b2",
  "#a16207",
  "#475569",
  "#dc2626",
];

export interface Profile {
  id: string;
  name: string;
  color: string;
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage blocked: the in-memory copies below keep this tab working
  }
}

let memId: string | undefined;
let memName: string | undefined;
let memColor: string | undefined;

/** Random stable user id (OQ-38). Falls back to a per-load id when storage is blocked. */
export function getUserId(): string {
  if (memId) return memId;
  const saved = read(KEY);
  if (saved) return (memId = saved);
  memId = randomId();
  write(KEY, memId);
  return memId;
}

/** Valid name (1..24 chars after trim) or undefined. */
export function cleanName(name: string): string | undefined {
  const n = name.trim();
  return n.length >= 1 && n.length <= MAX_NAME ? n : undefined;
}

/** Stored profile, or undefined until the person has picked a name (D22, D68). */
export function readProfile(): Profile | undefined {
  const name = memName ?? read(NAME_KEY) ?? undefined;
  if (!name || !cleanName(name)) return undefined;
  const color = memColor ?? read(COLOR_KEY) ?? COLORS[0]!;
  return { id: getUserId(), name, color };
}

export function saveProfile(name: string, color: string): Profile | undefined {
  const n = cleanName(name);
  if (!n) return undefined;
  memName = n;
  memColor = color;
  write(NAME_KEY, n);
  write(COLOR_KEY, color);
  return { id: getUserId(), name: n, color };
}
