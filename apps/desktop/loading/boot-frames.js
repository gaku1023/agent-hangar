// 起動画面のハンガーの動き。
// 値と式は docs/superpowers/specs/2026-09-29-ui-refresh/boot-animation.html の ENTRY.pendulum と frameOf が正本で、それをそのまま移した。
// 読み込みが終わった合図（finishOf）は docs/superpowers/specs/2026-09-29-ui-refresh/boot-finish.html の K3 と F4 が正本である。
// 画面に依らない計算だけを置き、描くのは boot.js が受け持つ（試験は apps/desktop/test/boot.test.ts）。

const INK = '#1c1b2e';
const BLUE = '#4a63e8';
const HAZE = '#e2e7ff';
const CHEV = '#e8e6e1';
/** カードごとのカーソルの色。杏、赤、灰、杏、杏、灰の順に巡る。 */
const CURSORS = ['#ffb86b', '#e5533d', '#b5b2c4', '#ffb86b', '#ffb86b', '#b5b2c4'];

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => '#' + hex(a).map((v, i) => Math.round(v + (hex(b)[i] - v) * t).toString(16).padStart(2, '0')).join('');
const clamp = (t) => Math.max(0, Math.min(1, t));
const eOut = (t) => 1 - Math.pow(1 - t, 3);
/** 0→1 の間で 0 から膨らんで 0 に戻る山。t が a〜b の外では 0。 */
const bump = (t, a, b) => Math.sin(Math.PI * clamp((t - a) / (b - a)));

// 並べ方。1 本奥へ行くごとに 0.85 倍、横へカードの幅 62 の 13%、上へカードの高さ 72 の 3.5%（静止した原図と同じ）。
const R = 0.85;
const K = 0.13 * 62;
const UP = 0.035 * 72;
/** 奥への位置 u（0 が手前、小数も取る）のカードの配置位置と倍率。 */
export const geo = (u) => { const g = (1 - Math.pow(R, u)) / (1 - R); return { x: K * g, y: -UP * g, s: Math.pow(R, u) }; };

// 振り子の角速度（約 1 往復／秒）と減衰。
const W = 6.3;
const Z = 2.4;
/** 1 周期の長さ。待っている間の文の点も同じ周期で増やす。 */
export const CYCLE_MS = 1600;
const PER = CYCLE_MS / 1000;
// 周期のうち、新しいカードが掛かる部分（H）、全体が奥へ送られる部分（SL）、カードごとの送りの遅れ（WV）の割合。
const H = 0.34;
const SL = 0.34;
const WV = 0.07;

/** 降りながら少しずつ傾き、掛かった角度のまま振り子として揺れ始める。d は掛かるまでの進み、tau は掛かってからの秒数。 */
const pendulum = (d, tau, landed) => {
  const A = 5;
  if (!landed) return { dy: -34 * (1 - eOut(d)), ang: A * eOut(d), op: eOut(d) };
  return { dy: 0, ang: A * Math.exp(-Z * tau) * Math.cos(W * tau), op: 1 };
};

/**
 * 時刻 T 秒のカードの並び。奥のカードから順に返す。
 * u は奥への位置、id はカードの通し番号、ang は傾き（度）、dy は縦のずれ、op は不透明度。
 */
export function frameOf(T) {
  const n = Math.floor(T / PER);
  const f = (T / PER) % 1;
  const tSec = f * PER;
  const out = [];
  const landT = H * 0.92 * PER;
  for (let k = 0; k <= 4; k++) {
    const id = n - k;
    const local = clamp((f - H - k * WV) / SL);
    let u = k + eOut(local);
    let dy = 0;
    let op = 1;
    let ang = 0;
    const damp = 1 - Math.min(u, 3) / 5;
    const B = 3.2 * damp;
    const endT = (H + k * WV + SL) * PER;
    // 送り：動く間は後ろへ遅れ、止まったら振り子として前へ振れて戻る（角度と向きが途切れない）。
    if (local > 0 && local < 1) ang = -B * Math.sin(local * Math.PI);
    else if (local >= 1) { const tau = tSec - endT; ang = B * 0.7 * Math.exp(-Z * tau) * Math.sin(W * tau); }
    else if (k > 0) { const tau = tSec + PER - (endT - WV * PER); ang = B * 0.7 * Math.exp(-Z * tau) * Math.sin(W * tau); } // 前の周期の送りの揺れの続き
    // 先頭のカードは、周期の頭で掛かる。その揺れが送りの前まで続く。
    if (k === 0) {
      const landed = tSec >= landT;
      const d = clamp(tSec / landT);
      const tau = Math.max(0, tSec - landT);
      const e = pendulum(d, tau, landed);
      if (f < H) { dy = e.dy; op = e.op; ang = e.ang; }
      else { ang += pendulum(1, tau, true).ang * (local < 1 ? 1 : Math.exp(-3 * (tSec - endT))); }
    }
    if (u > 3) op *= clamp(1 - (u - 3) / 0.8);
    if (op <= 0) continue;
    out.push({ u, id, ang, dy, op });
  }
  return out.sort((p, q) => q.u - p.u);
}

// 竿と外枠は、静止した原図（packages/ui/src/brand/logo.ts の layout）と同じ置き方にする。
const P = [0, 1, 2, 3].map(geo);
let box = [Infinity, Infinity, -Infinity, -Infinity];
for (const p of P) box = [Math.min(box[0], p.x - 31 * p.s), Math.min(box[1], p.y - 3 * p.s), Math.max(box[2], p.x + 31 * p.s), Math.max(box[3], p.y + 69 * p.s)];
const SC = Math.min(70 / (box[2] - box[0]), 66 / (box[3] - box[1]));
const TX = 50 - (SC * (box[0] + box[2])) / 2;
const TY = 51 - (SC * (box[1] + box[3])) / 2;
const R0 = geo(-1.1);
const R1 = geo(3.6);
const DEFS = `<defs><linearGradient id="RG" gradientUnits="userSpaceOnUse" x1="${R0.x}" y1="0" x2="${R1.x}" y2="0"><stop offset="0" stop-color="${INK}" stop-opacity="0"/><stop offset=".2" stop-color="${INK}"/><stop offset=".4" stop-color="${INK}"/><stop offset="1" stop-color="${HAZE}"/></linearGradient></defs>`;
const RAIL = `<path d="M${R0.x} ${R0.y - 1}L${R1.x} ${R1.y - 1}" stroke="url(#RG)" stroke-width="2.6" stroke-linecap="round"/>`;

const colors = (t, cur) => ({ ink: mix(INK, HAZE, t), blue: mix(BLUE, HAZE, t), chev: mix(CHEV, HAZE, t * 0.6), cur: mix(cur, HAZE, t * 0.45), r: mix('#ff6a55', HAZE, t), y: mix('#ffc34d', HAZE, t), g: mix('#3fb58a', HAZE, t) });
const item = (c) => `<path d="M0 10v-4a4.2 4.2 0 1 0-4.2-4.2" fill="none" stroke="${c.ink}" stroke-width="2.8" stroke-linecap="round"/><rect x="-30" y="29" width="60" height="40" rx="5" fill="${c.ink}"/>`
  + `<path d="M0 10L-31 31H31Z" fill="none" stroke="${c.blue}" stroke-width="4" stroke-linejoin="round"/>`
  + `<circle cx="-23" cy="37" r="2" fill="${c.r}"/><circle cx="-16.5" cy="37" r="2" fill="${c.y}"/><circle cx="-10" cy="37" r="2" fill="${c.g}"/>`
  + `<path d="M-23 46l7 5.5-7 5.5" fill="none" stroke="${c.chev}" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/><rect x="-12" y="55" width="13" height="4" rx="2" fill="${c.cur}"/>`;
const draw = (c) => {
  const p = geo(c.u);
  const t = clamp(c.u / 3) * 0.86 + Math.max(0, c.u - 3) * 0.1;
  return `<g transform="translate(${p.x.toFixed(2)} ${(p.y + c.dy).toFixed(2)}) scale(${p.s.toFixed(4)})" opacity="${c.op.toFixed(3)}"><g transform="rotate(${c.ang.toFixed(2)})">${item(colors(Math.min(t, 0.95), CURSORS[((c.id % 6) + 6) % 6]))}</g></g>`;
};

const scene = (cards) => `${DEFS}<g transform="translate(${TX} ${TY}) scale(${SC})">${RAIL}${cards.map(draw).join('')}</g>`;

/** 時刻 T 秒の絵。viewBox 0 0 100 100 の svg の中身にする。 */
export const frameSvg = (T) => scene(frameOf(T));

/** 読み込みが終わった合図の長さ（秒）。周の境目から打つ。 */
export const BEAT_S = 0.5;
/** 合図の後、UI の背景の光が画面いっぱいに満ちる長さ（秒）。 */
export const BLOOM_S = 0.4;
/** 合図を打ち始めてから光が満ち切るまで。lib.rs の BOOT_FINISH_MS と揃える（config.test.ts が突き合わせる）。
 * Rust 側はこの長さだけ待ってから画面を移す。 */
export const FINISH_MS = 900;
// 最後の一枚が掛かるまで。待っている間のカード（掛かるまで周期の 31%）より速く降ろし、「終わった」を詰めて見せる。
const DROP = BEAT_S * 0.35;
// 送りの途中で合図に入ったとき、奥のカードを行き先まで運び切る長さ。
const SLIDE = BEAT_S * 0.6;
// 掛かったカードが振れ始める角度。待っている間のカード（pendulum の A）と同じにする。
const SWING = 5;
const eOutSine = (t) => Math.sin((t * Math.PI) / 2);

/**
 * ループの時刻 T 秒で合図を打ち始めてから tb 秒の様子。周の境目でなくてよい。
 * 送りの途中のカードは行き先の位置まで運び切り、揺れは今の角度から収める。
 * 手前の位置（u=0）へ降りてきているカードがあればそれを掛け、無ければ新しいカードを上から素早く降ろす。
 * どちらでも最後は 4 枚の原図になり（cards）、ロゴが小さく一度弾む（scale）。
 * そこから光の輪が二重に画面の端まで広がり（rings、各 0→1）、輪を追って UI の背景の光が満ちる（bloom）。
 * 待っている間のループが一度もしない動き（弾む、輪が広がる）を使い、終わったことをはっきり分からせる。
 */
export function finishOf(T, tb) {
  const settle = Math.exp(-4 * tb);
  const slide = eOutSine(clamp(tb / SLIDE));
  const n = Math.floor(T / PER);
  // この周の送りが始まっていれば、どのカードも 1 本奥が行き先になる。送りは手前から波で始まるので、動き出す前のカードも含める。
  const sliding = (T / PER) % 1 >= H;
  const cards = [];
  let front = null;
  for (const c of frameOf(T)) {
    // カードの並び順（手前から 0, 1, 2 …）から行き先を決める。
    const to = n - c.id + (sliding ? 1 : 0);
    if (to === 0) { front = c; continue; }
    const u = c.u + (to - c.u) * slide;
    // 奥へ抜けるカードは、ループと同じく霞に溶けてから消える。
    const op = u > 3 ? clamp(1 - (u - 3) / 0.8) : 1;
    if (op <= 0) continue;
    cards.push({ u, id: c.id, ang: c.ang * settle, dy: 0, op });
  }
  const id = front ? front.id : n + 1;
  let last;
  if (front && front.dy === 0 && front.op >= 1) {
    // もう掛かっているカードは、揺れを収めるだけにする。
    last = { ang: front.ang * settle, dy: 0, op: 1 };
  } else if (tb < DROP) {
    const from = front ?? { dy: -34, op: 0, ang: 0 };
    const q = eOut(tb / DROP);
    last = { dy: from.dy * (1 - q), op: from.op + (1 - from.op) * q, ang: from.ang + (SWING - from.ang) * q };
  } else {
    // 掛かった角度のまま、振り子として揺れ始める。
    const tau = ((tb - DROP) * 0.5) / DROP;
    last = { dy: 0, op: 1, ang: SWING * Math.exp(-Z * tau) * Math.cos(W * tau) };
  }
  cards.push({ u: 0, id, ...last });
  return {
    cards: cards.sort((p, q) => q.u - p.u),
    scale: 1 + 0.07 * bump(tb, BEAT_S * 0.3, BEAT_S * 0.7),
    rings: [0, 0.18].map((d) => clamp((tb - BEAT_S * (0.32 + d)) / (BEAT_S * 0.9))),
    bloom: clamp((tb - BEAT_S) / BLOOM_S),
  };
}

/** 合図を打ち始めてから tb 秒の絵。frameSvg と同じく svg の中身にする。 */
export const finishSvg = (T, tb) => scene(finishOf(T, tb).cards);

/** 経過 ms にいちばん近い周の境目の時刻（秒）。失敗の文が出て止めるときは、この時刻の絵で静止する。
 * 境目の絵は送りを終えた並びで、新しいカードはまだ降りてきていない。 */
export const nearestBoundary = (ms) => (Math.round(ms / CYCLE_MS) * CYCLE_MS) / 1000;

/** 待っている間の文の後ろの点。ハンガーの 1 周期で 1 つ、2 つ、3 つと増えて戻る。 */
export const dots = (ms) => '.'.repeat(1 + (Math.floor(ms / (CYCLE_MS / 3)) % 3));

/** 起動を待ち始めてから、秒数を添えるまでの長さ。 */
export const SLOW_AFTER_MS = 3000;

/**
 * 待っている間の文の日英の表。言語は Rust 側が起動の頭で決めて boot_state で渡す（lib.rs）。
 * ページは UI の辞書を使えないので、ここに持つ。知らない言語は日本語（UI の既定）で出す。
 */
const WAIT = {
  ja: {
    loading: '読み込み中',
    welcome: 'ようこそ',
    slow: (s) => `（${s} 秒）`,
    starting: 'サーバーを起動中',
    indexing: (done, total) => `インデックスを作成中 ${done} / ${total} 件`,
    rebuilding: (done, total) => `インデックスを再構築中 ${done} / ${total} 件`,
    checking: 'セッションを確認中',
  },
  en: {
    loading: 'Loading',
    welcome: 'Welcome',
    slow: (s) => ` (${s} s)`,
    starting: 'Starting the server',
    indexing: (done, total) => `Indexing sessions ${done} / ${total}`,
    rebuilding: (done, total) => `Rebuilding the index ${done} / ${total}`,
    checking: 'Checking sessions',
  },
};
const wait = (lang) => WAIT[lang] ?? WAIT.ja;

/** 待っている間の見出しの文（読み込み中）と、合図の文（ようこそ）。 */
export const waitText = (lang) => ({ loading: wait(lang).loading, welcome: wait(lang).welcome });

/** 待ちが長いときに添える秒数。SLOW_AFTER_MS より前は空。 */
export const slowSuffix = (ms, lang = 'ja') => (ms < SLOW_AFTER_MS ? '' : wait(lang).slow(Math.floor(ms / 1000)));

const count = (n) => n.toLocaleString('en-US');
/**
 * 何をしているかの文。Rust 側が渡す索引の進み具合（lib.rs の progress_js）から作る。
 * ふだんは 0.2 秒で済むので、最初の周の境目（CYCLE_MS）までは出さない。一瞬だけ出て消える文は読めない。
 * 進み具合がまだ到着していなければ、サーバの起動を待っているところである。
 */
export function detailText(p, ms, lang = 'ja') {
  const w = wait(lang);
  if (ms < CYCLE_MS) return '';
  if (!p) return w.starting;
  if (p.phase === 'indexing') return w.indexing(count(p.done), count(p.total));
  if (p.phase === 'rebuilding') return w.rebuilding(count(p.done), count(p.total));
  return w.checking;
}
