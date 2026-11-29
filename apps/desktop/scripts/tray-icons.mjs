// macOS のメニューバーのアイコンを icons/tray-mac.svg から作る。結果の PNG はコミットする。
// 使い方：node apps/desktop/scripts/tray-icons.mjs
// 入力待ちの版は、右上に点を置き、点のまわりを抜いて絵と分ける。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const at = (name) => fileURLToPath(new URL(`../src-tauri/icons/${name}`, import.meta.url));
const svg = readFileSync(at('tray-mac.svg'), 'utf8').replace(/<!--[\s\S]*?-->\s*/g, '');
const head = svg.slice(0, svg.indexOf('>') + 1);
const body = svg.slice(head.length, svg.lastIndexOf('</svg>'));
const waiting = `${head}
  <mask id="gap" maskUnits="userSpaceOnUse" x="0" y="0" width="22" height="22">
    <rect width="22" height="22" fill="#fff"/><circle cx="18" cy="5" r="5.4" fill="#000"/>
  </mask>
  <g mask="url(#gap)">${body}</g>
  <circle cx="18" cy="5" r="3.6" fill="#000"/>
</svg>`;

for (const [name, source] of [['tray-mac.png', svg], ['tray-mac-waiting.png', waiting]]) {
  await sharp(Buffer.from(source)).png().toFile(at(name));
}
