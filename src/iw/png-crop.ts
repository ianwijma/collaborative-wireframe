import { deflateSync, inflateSync } from "node:zlib";

export interface Raster {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel */
  data: Uint8Array;
}

/** A pixel / canvas rectangle. */
export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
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

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  out.set(body, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

/** PNG encoder: 8-bit RGBA, no filtering. */
export function encodePng(img: Raster): Uint8Array {
  const { width, height, data } = img;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

/** Clamp a rect (pixels) to an image of `w` x `h`; at least 1 x 1. */
export function clampRect(r: CropRect, w: number, h: number): CropRect {
  const x1 = Math.min(w - 1, Math.max(0, Math.floor(r.x)));
  const y1 = Math.min(h - 1, Math.max(0, Math.floor(r.y)));
  const x2 = Math.min(w, Math.max(x1 + 1, Math.ceil(r.x + r.w)));
  const y2 = Math.min(h, Math.max(y1 + 1, Math.ceil(r.y + r.h)));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** Crop a PNG to `rect` (pixels, clamped to the image). Returns the new PNG and the rect actually used. */
export function cropPng(png: Uint8Array, rect: CropRect): { png: Uint8Array; rect: CropRect } {
  const img = decodePng(png);
  const r = clampRect(rect, img.width, img.height);
  const out = new Uint8Array(r.w * r.h * 4);
  for (let y = 0; y < r.h; y++) {
    const from = ((r.y + y) * img.width + r.x) * 4;
    out.set(img.data.subarray(from, from + r.w * 4), y * r.w * 4);
  }
  return { png: encodePng({ width: r.w, height: r.h, data: out }), rect: r };
}

/** Size of a PNG from its IHDR. */
export function pngSize(png: Uint8Array): { w: number; h: number } {
  const buf = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

/**
 * Crop an SVG to `rect` (SVG user units) by rewriting the root `width`, `height` and `viewBox`.
 * The rect is clamped to the current viewBox (or width/height).
 */
export function cropSvg(svg: string, rect: CropRect): { svg: string; rect: CropRect; w: number; h: number } {
  const m = /<svg\b[^>]*>/.exec(svg);
  if (!m) throw new Error("not an SVG");
  const tag = m[0];
  const vb = /viewBox="\s*([-\d.]+)[ ,]+([-\d.]+)[ ,]+([-\d.]+)[ ,]+([-\d.]+)\s*"/.exec(tag);
  const full = vb
    ? { x: Number(vb[1]), y: Number(vb[2]), w: Number(vb[3]), h: Number(vb[4]) }
    : { x: 0, y: 0, w: Number(/\swidth="([\d.]+)/.exec(tag)?.[1] ?? 0), h: Number(/\sheight="([\d.]+)/.exec(tag)?.[1] ?? 0) };
  const x1 = Math.max(full.x, Math.floor(rect.x));
  const y1 = Math.max(full.y, Math.floor(rect.y));
  const x2 = Math.max(x1 + 1, Math.min(full.x + full.w, Math.ceil(rect.x + rect.w)));
  const y2 = Math.max(y1 + 1, Math.min(full.y + full.h, Math.ceil(rect.y + rect.h)));
  const w = x2 - x1;
  const h = y2 - y1;
  let next = tag.replace(/\swidth="[^"]*"/, "").replace(/\sheight="[^"]*"/, "").replace(/\sviewBox="[^"]*"/, "");
  next = next.replace(/<svg\b/, `<svg width="${w}" height="${h}" viewBox="${x1} ${y1} ${w} ${h}"`);
  return { svg: svg.replace(tag, next), rect: { x: x1, y: y1, w, h }, w, h };
}
