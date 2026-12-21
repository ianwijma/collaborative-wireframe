import { randomInt } from "node:crypto";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
export const ID_LENGTH = 6;
export const ID_PATTERN = /^[a-z0-9]{6}$/;

/** New 6-char [a-z0-9] id that is not in `taken`. */
export function newId(taken: ReadonlySet<string> | ((id: string) => boolean) = new Set()): string {
  const isTaken = typeof taken === "function" ? taken : (id: string) => taken.has(id);
  for (;;) {
    let id = "";
    for (let i = 0; i < ID_LENGTH; i++) id += ALPHABET[randomInt(ALPHABET.length)];
    if (!isTaken(id)) return id;
  }
}
