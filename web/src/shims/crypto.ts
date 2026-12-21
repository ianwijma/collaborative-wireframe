/** Browser stand-in for the one `node:crypto` function the shared model code uses. */
export function randomInt(max: number): number {
  const buf = new Uint32Array(1);
  // Reject the biased tail so every value in [0, max) is equally likely.
  const limit = Math.floor(0x100000000 / max) * max;
  do crypto.getRandomValues(buf);
  while (buf[0]! >= limit);
  return buf[0]! % max;
}
