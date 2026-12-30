// 生成 256x256 Notion Mail 风格应用图标（纯 Node，无第三方依赖）
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

const W = 256, H = 256, R = 48;
const buf = Buffer.alloc(W * H * 4, 0);

function set(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
}
function inRounded(x, y) {
  const cx = x < R ? R : (x > W - R ? W - R : x);
  const cy = y < R ? R : (y > H - R ? H - R : y);
  return (x - cx) ** 2 + (y - cy) ** 2 <= R * R;
}
function rect(x1, y1, x2, y2, t) {
  for (let y = y1 - t; y <= y2 + t; y++) {
    for (let x = x1 - t; x <= x2 + t; x++) {
      const nearX = x >= x1 - t && x <= x2 + t;
      const nearY = y >= y1 - t && y <= y2 + t;
      const onX = (x >= x1 - t && x <= x1 + t) || (x >= x2 - t && x <= x2 + t);
      const onY = (y >= y1 - t && y <= y1 + t) || (y >= y2 - t && y <= y2 + t);
      if (nearX && nearY && (onX || onY)) set(x, y, 255, 255, 255, 255);
    }
  }
}
function line(x1, y1, x2, y2, t) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  for (let y = Math.min(y1, y2) - t; y <= Math.max(y1, y2) + t; y++) {
    for (let x = Math.min(x1, x2) - t; x <= Math.max(x1, x2) + t; x++) {
      const px = x - x1, py = y - y1;
      let u = len2 ? (px * dx + py * dy) / len2 : 0;
      u = Math.max(0, Math.min(1, u));
      const qx = x1 + u * dx, qy = y1 + u * dy;
      if ((x - qx) ** 2 + (y - qy) ** 2 <= t * t) set(x, y, 255, 255, 255, 255);
    }
  }
}

for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    if (inRounded(x, y)) set(x, y, 25, 25, 25, 255);
  }
}
rect(52, 76, 204, 180, 7);
line(52, 88, 128, 144, 7);
line(204, 88, 128, 144, 7);

// --- minimal PNG encoder ---
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b) {
  let c = 0xffffffff;
  for (const byte of b) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
const raw = Buffer.alloc(H * (1 + W * 4));
for (let y = 0; y < H; y++) {
  raw[y * (1 + W * 4)] = 0;
  buf.copy(raw, y * (1 + W * 4) + 1, y * W * 4, (y + 1) * W * 4);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
]);
const out = path.join(__dirname, 'icon.png');
fs.writeFileSync(out, png);
console.log('icon written:', out, png.length, 'bytes');
