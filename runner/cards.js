// PNG cards without canvas: the 5x7 pixel font from darshan_watch.py.
import { deflateSync } from "node:zlib";
import { prettyDay } from "../core.js";

const FONT = {
  0: "01110100011000110001100011000101110", 1: "00100011000010000100001000010001110",
  2: "11111000010000111111100001000011111", 3: "11111000010000101111000010000111111",
  4: "10001100011000111111000010000100001", 5: "11111100001000011111000010000111111",
  6: "11111100001000011111100011000111111", 7: "11111000010001000100010000100001000",
  8: "01110100011000101110100011000101110", 9: "01111100011000101111000010000111111",
  A: "01110100011000111111100011000110001", B: "11110100011000111110100011000111110",
  C: "01111100001000010000100001000001111", D: "11110100011000110001100011000111110",
  E: "11111100001000011110100001000011111", F: "11111100001000011110100001000010000",
  G: "01111100001000010111100011000101111", H: "10001100011000111111100011000110001",
  I: "11111001000010000100001000010011111", J: "00111000100001000010000101001001100",
  L: "10000100001000010000100001000011111", M: "10001110111010110101100011000110001",
  N: "10001110011010110011100011000110001", O: "01110100011000110001100011000101110",
  P: "11110100011000111110100001000010000", R: "11110100011000111110101001001010001",
  S: "01111100001000001110000010000111110", T: "11111001000010000100001000010000100",
  U: "10001100011000110001100011000101110", V: "10001100011000110001100010101000100",
  Y: "10001100010101000100001000010000100", " ": "0".repeat(35),
};

const W = 960;
const H = 540;

function canvas(color) {
  const buf = Buffer.alloc(W * H * 3);
  fill(buf, 0, 0, W, H, color);
  return buf;
}

function fill(buf, x0, y0, x1, y1, [r, g, b]) {
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 3;
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b;
    }
  }
}

const gapOf = (scale) => Math.max(Math.floor(scale / 2), 2);
const textWidth = (text, scale) => Math.max(text.length * (5 * scale + gapOf(scale)) - gapOf(scale), 0);

function fitScale(text, maxWidth, start) {
  let scale = start;
  while (scale > 4 && textWidth(text, scale) > maxWidth) scale--;
  return scale;
}

function blit(buf, text, x, y, scale, color) {
  let cursor = x;
  for (const ch of text) {
    const bits = FONT[ch] ?? FONT[" "];
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (bits[row * 5 + col] !== "1") continue;
        const px = cursor + col * scale;
        const py = y + row * scale;
        fill(buf, Math.max(px, 0), Math.max(py, 0), Math.min(px + scale, W), Math.min(py + scale, H), color);
      }
    }
    cursor += 5 * scale + gapOf(scale);
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data) {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(tag, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(tag, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(buf) {
  const rows = [];
  for (let y = 0; y < H; y++) rows.push(Buffer.from([0]), buf.subarray(y * W * 3, (y + 1) * W * 3));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Green card for the watched date. */
export function renderSpecialCard(day) {
  const green = [14, 128, 58], white = [255, 255, 255], dark = [4, 64, 28];
  const buf = canvas(green);
  fill(buf, 0, 0, W, 28, dark);
  fill(buf, 0, H - 28, W, H, dark);
  fill(buf, 18, 18, W - 18, H - 18, white);
  fill(buf, 34, 34, W - 34, H - 34, green);
  const date = prettyDay(day);
  const ds = fitScale(date, W - 120, 13);
  blit(buf, "SABARIMALA", (W - textWidth("SABARIMALA", 8)) >> 1, 86, 8, white);
  blit(buf, date, (W - textWidth(date, ds)) >> 1, 200, ds, white);
  fill(buf, 140, 360, W - 140, 468, dark);
  blit(buf, "SLOT OPEN", (W - textWidth("SLOT OPEN", 11)) >> 1, 384, 11, white);
  return png(buf);
}

/** Navy and gold card for any other open date. */
export function renderOtherCard(days) {
  const navy = [18, 36, 86], gold = [232, 176, 36], cream = [255, 244, 214];
  const buf = canvas(navy);
  fill(buf, 0, 0, 72, H, gold);
  fill(buf, 72, 0, 84, H, cream);
  fill(buf, 84, 430, W, H, gold);
  const centre = (text, scale) => 84 + ((W - 84 - textWidth(text, scale)) >> 1);
  blit(buf, "SLOT AVAILABLE", centre("SLOT AVAILABLE", 8), 70, 8, gold);
  const labels = days.slice(0, 3).map(prettyDay);
  if (days.length > 3) labels.push("MORE DATES");
  let y = 170;
  for (const label of labels) {
    const s = fitScale(label, W - 160, labels.length > 2 ? 7 : 12); // keep clear of the gold band
    blit(buf, label, centre(label, s), y, s, cream);
    y += 7 * s + 18;
  }
  blit(buf, "SABARIMALA", centre("SABARIMALA", 7), 460, 7, navy);
  return png(buf);
}
