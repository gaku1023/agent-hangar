// Windows のタスクバーに重ねる数の絵（1〜9 と 9+）を作る。結果の PNG はコミットする。
// 使い方：node apps/desktop/scripts/taskbar-badges.mjs
// 32x32 の赤い丸（トレイの印と同じ 229,57,53）に白い輪郭と白い数。表示は 16x16 なので 2 倍で作る。
// 数は SVG の text で描くので、作る PC の太字のサンセリフに依る。作り直したら絵を目で確かめる。
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const at = (name) => fileURLToPath(new URL(`../src-tauri/icons/${name}`, import.meta.url));
const svg = (text) => {
  const size = text.length > 1 ? 17 : 22;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
  <circle cx="16" cy="16" r="14.5" fill="rgb(229,57,53)" stroke="#fff" stroke-width="3"/>
  <text x="16" y="16" text-anchor="middle" dominant-baseline="central" dy="0.5" font-family="Helvetica, Arial, 'Segoe UI', sans-serif" font-weight="700" font-size="${size}" fill="#fff">${text}</text>
</svg>`;
};

const files = [...'123456789'].map((d) => [`taskbar-badge-${d}.png`, d]);
files.push(['taskbar-badge-9plus.png', '9+']);
for (const [file, text] of files) {
  await sharp(Buffer.from(svg(text))).png().toFile(at(file));
}
