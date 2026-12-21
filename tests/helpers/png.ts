import { inflateSync } from "node:zlib";

export interface Raster {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel */
  data: Uint8Array;
}

/** Minimal PNG decoder: 8-bit, non-interlaced, grayscale / RGB / RGBA (what resvg writes). */
export function decodePng(png: Uint8Array): Raster {
  const buf = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8) throw new Error(`unsupported bit depth ${body[8]}`);
      colorType = body[9]!;
      if (body[12] !== 0) throw new Error("interlaced PNG not supported");
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (channels === 0) throw new Error(`unsupported color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const cur = new Uint8Array(stride);
  let prev = new Uint8Array(stride);
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels]! : 0;
      const b = prev[i]!;
      const c = i >= channels ? prev[i - channels]! : 0;
      let v = line[i]!;
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (channels === 4) {
        out[o] = cur[x * 4]!;
        out[o + 1] = cur[x * 4 + 1]!;
        out[o + 2] = cur[x * 4 + 2]!;
        out[o + 3] = cur[x * 4 + 3]!;
      } else if (channels === 3) {
        out[o] = cur[x * 3]!;
        out[o + 1] = cur[x * 3 + 1]!;
        out[o + 2] = cur[x * 3 + 2]!;
        out[o + 3] = 255;
      } else {
        const g = cur[x * channels]!;
        out[o] = out[o + 1] = out[o + 2] = g;
        out[o + 3] = channels === 2 ? cur[x * 2 + 1]! : 255;
      }
    }
    prev = Uint8Array.from(cur);
  }
  return { width, height, data: out };
}

export interface Bbox {
  x1: number;
  y1: number;
  /** exclusive */
  x2: number;
  y2: number;
}

/** Bounding box of pixels that differ from `base` (same size) by more than `threshold` per channel sum. */
export function diffBbox(img: Raster, base: Raster, threshold = 24): Bbox | null {
  if (img.width !== base.width || img.height !== base.height) throw new Error("size mismatch");
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -1;
  let y2 = -1;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const o = (y * img.width + x) * 4;
      const d =
        Math.abs(img.data[o]! - base.data[o]!) +
        Math.abs(img.data[o + 1]! - base.data[o + 1]!) +
        Math.abs(img.data[o + 2]! - base.data[o + 2]!);
      if (d > threshold) {
        if (x < x1) x1 = x;
        if (y < y1) y1 = y;
        if (x + 1 > x2) x2 = x + 1;
        if (y + 1 > y2) y2 = y + 1;
      }
    }
  }
  return x2 < 0 ? null : { x1, y1, x2, y2 };
}
