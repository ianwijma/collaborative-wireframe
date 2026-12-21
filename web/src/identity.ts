const KEY = "cw.userId";

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Random stable user id (OQ-38). Falls back to a per-load id when storage is blocked. */
export function getUserId(): string {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved) return saved;
    const id = randomId();
    localStorage.setItem(KEY, id);
    return id;
  } catch {
    return randomId();
  }
}
