'use strict';
/* icon.js — 零依赖生成托盘用 PNG（16/32 两档），避免引入原生图片库
 * 画的是一个深色圆角气泡 + 三个白点（对话中），外加右下角小圆点表示“已连接”。 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([td, data])), 0);
  return Buffer.concat([len, td, data, crc]);
}
function rgba(r, g, b, a) {
  return [r, g, b, a];
}
function inRoundRect(px, py, x, y, w, h, rad) {
  if (px < x || px > x + w || py < y || py > y + h) return false;
  const cx = Math.min(Math.max(px, x + rad), x + w - rad);
  const cy = Math.min(Math.max(py, y + rad), y + h - rad);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= rad * rad + 0.001;
}
function inTriangle(px, py, x1, y1, x2, y2, x3, y3) {
  const d1 = (px - x2) * (y1 - y2) - (x1 - x2) * (py - y2);
  const d2 = (px - x3) * (y2 - y3) - (x2 - x3) * (py - y3);
  const d3 = (px - x1) * (y3 - y1) - (x3 - x1) * (py - y1);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}
/* 用浮点采样抗锯齿：每个输出像素取 3x3 子采样求平均 */
function sample(ox, oy, size, scale) {
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  const N = 3;
  for (let sy = 0; sy < N; sy++) {
    for (let sx = 0; sx < N; sx++) {
      const px = (ox + (sx + 0.5) / N) / scale;
      const py = (oy + (sy + 0.5) / N) / scale;
      const c = shadeAt(px, py, size);
      r += c[0] * c[3];
      g += c[1] * c[3];
      b += c[2] * c[3];
      a += c[3];
    }
  }
  const n = N * N;
  return rgba(Math.round(r / n), Math.round(g / n), Math.round(b / n), Math.round(a / n));
}
function shadeAt(u, v, size) {
  const pad = size * 0.07;
  const bw = size - pad * 2;
  const bh = size * 0.66;
  const bx = pad;
  const by = pad;
  const rad = size * 0.2;
  const body = rgba(38, 92, 255, 255); // DeepSeek 蓝
  const inner = rgba(28, 74, 224, 255);
  let c = rgba(0, 0, 0, 0);
  if (inRoundRect(u, v, bx, by, bw, bh, rad)) c = body;
  const tx = bx + size * 0.24;
  const ty = by + bh - 1;
  if (inTriangle(u, v, tx - size * 0.13, ty, tx + size * 0.13, ty, tx, ty + size * 0.26)) {
    c = body;
  }
  if (c[3]) {
    if (inRoundRect(u, v, bx + 1.2, by + 1.2, bw - 2.4, bh - 2.4, rad)) c = inner;
  }
  const dots = [0.3, 0.5, 0.7].map((f) => bx + bw * f);
  const cy = by + bh * 0.5;
  const dr = size * 0.062;
  for (const dx of dots) {
    const ddx = u - dx;
    const ddy = v - cy;
    if (ddx * ddx + ddy * ddy <= dr * dr) {
      const edge = (ddx * ddx + ddy * ddy) / (dr * dr);
      const mix = edge > 0.55 ? 0.85 : 1;
      c = rgba(Math.round(235 * mix + 30 * (1 - mix)), Math.round(242 * mix + 40 * (1 - mix)), 255, 255);
    }
  }
  const ox = size - size * 0.19;
  const oy = size - size * 0.19;
  const orad = size * 0.13;
  const ddx = u - ox;
  const ddy = v - oy;
  if (ddx * ddx + ddy * ddy <= orad * orad) {
    const halo = ddx * ddx + ddy * ddy > (orad * 0.62) ** 2;
    if (!halo) c = rgba(255, 255, 255, 255);
    else c = rgba(255, 255, 255, 180);
  }
  return c;
}
function encode(size, scale) {
  const W = Math.round(size * scale);
  const H = Math.round(size * scale);
  const raw = Buffer.alloc(H * (W * 4 + 1));
  let o = 0;
  for (let y = 0; y < H; y++) {
    raw[o++] = 0; // filter: none
    for (let x = 0; x < W; x++) {
      const c = sample(x + 0.5, y + 0.5, size, scale);
      raw[o++] = c[0];
      raw[o++] = c[1];
      raw[o++] = c[2];
      raw[o++] = c[3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function ensureIcons(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const out = {};
  const variants = [
    ['tray', 32, 1],
    ['tray@2x', 32, 2],
    ['tray16', 16, 1],
  ];
  for (const [name, size, scale] of variants) {
    const file = path.join(dir, name + '.png');
    fs.writeFileSync(file, encode(size, scale));
    out[name] = file;
  }
  return out;
}
module.exports = { ensureIcons };