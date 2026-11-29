import { BEAT_S, FINISH_MS, detailText, dots, finishOf, finishSvg, frameSvg, nearestBoundary, slowSuffix, waitText } from './boot-frames.js';
import { failView, pickText, updateView } from './boot-fail.js';

// 起動画面の描画。動きの時計はページの load から数える。
// 合図の口（__hangarBootFinish）は、読み込みが終わった合図を打ち、UI の背景の光を画面いっぱいに満たす。
// Rust 側は準備ができたらすぐ呼ぶ。周の境目は待たず、合図が今のカードの並びから受け止める（boot-frames.js の finishOf）。
// Rust 側はその長さ（FINISH_MS）だけ待ってから画面を移すので、移る直前の絵は UI の背景そのものになる。
// reduced motion では、静止した原図（logo.svg）と文字だけを出し、合図も文と溶かしだけにする。
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
const status = document.getElementById('status');
const detail = document.getElementById('detail');
const main = document.querySelector('main');
const aura = document.getElementById('aura');
const fx = document.getElementById('fx');
let t0 = null;
const begin = () => { t0 = performance.now(); };
if (document.readyState === 'complete') begin();
else addEventListener('load', begin, { once: true });
const since = () => (t0 === null ? 0 : performance.now() - t0);

// 待っている間の文の言語。Rust 側が起動の頭で決め（初めての起動なら OS の表示言語を設定に書き）、boot_state で渡す。
// 到達するまでは文を出さない。英語の OS で日本語を一瞬出さないためである。Rust 側に聞けなければ日本語（UI の既定）にする。
let lang = null;
const setLang = (l) => {
  lang = l === 'en' ? 'en' : 'ja';
  document.documentElement.lang = lang;
};

const clamp = (t) => Math.max(0, Math.min(1, t));
const eOut = (t) => 1 - Math.pow(1 - t, 3);
const eIn = (t) => t * t * t;
const BLUE = '#4a63e8';
/** ロゴの大きさ（px）。index.html の静止画と揃える（config.test.ts が突き合わせる）。 */
const LOGO = 128;

let svg = null;
let raf = 0;
let stopped = false;
if (!still) {
  svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('width', String(LOGO));
  svg.setAttribute('height', String(LOGO));
  svg.setAttribute('aria-hidden', 'true');
  // 揺れるカードは枠から少しはみ出すので、切らない。弾むときはカードの真ん中あたりを軸にする。
  svg.style.overflow = 'visible';
  svg.style.transformOrigin = '50% 60%';
  document.getElementById('logo').replaceWith(svg);
  const frame = (now) => {
    if (stopped) return;
    // 失敗の文が出たら、起動はもう進まない。流れ続けると、まだ待てば済むように見える。
    if (status.dataset.level === 'error') { settle(); return; }
    svg.innerHTML = frameSvg(t0 === null ? 0 : (now - t0) / 1000);
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
}

// 流れを止める。
function stop() {
  if (stopped) return false;
  stopped = true;
  cancelAnimationFrame(raf);
  return true;
}

// 流れを止め、いちばん近い周の境目の絵で静止させる。止めないと、失敗の文の横でカードが降り続ける。
function settle() {
  if (stop() && svg) svg.innerHTML = frameSvg(nearestBoundary(since()));
}

// 読み込みが終わった合図（K3）と、UI の背景の光が満ちる動き（F4）。値は boot-frames.js の finishOf が持つ。
let finishing = null;

function finish() {
  if (finishing || status.dataset.level === 'error') return;
  // 合図は今の時刻の絵から続ける。境目の絵へ跳ばない。
  const T = since() / 1000;
  stop();
  status.dataset.level = 'ready';
  status.textContent = waitText(lang ?? 'ja').welcome;
  detail.textContent = '';
  // 輪と光はロゴの真ん中から広げる。ウィンドウの大きさは 1400×900 を基準に、大きいウィンドウほど遠くまで到達させる。
  const box = (svg || document.getElementById('logo')).getBoundingClientRect();
  const S = box.width || LOGO;
  const cx = box.left + box.width / 2;
  const cy = box.top + S * 0.55;
  const k = Math.max(innerWidth / 1400, innerHeight / 900, 1);
  const start = performance.now();
  finishing = { T, raf: 0 };
  const draw = (now) => {
    const tb = Math.max(0, (now - start) / 1000);
    const f = finishOf(T, tb);
    if (!still) {
      svg.innerHTML = finishSvg(T, tb);
      svg.style.transform = `scale(${f.scale.toFixed(4)})`;
      fx.innerHTML = f.rings.map((r) => (r <= 0 || r >= 1 ? '' : `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(S * 0.45 + 900 * k * eOut(r)).toFixed(1)}" fill="none" stroke="${BLUE}" stroke-width="${(3 * (1 - r) + 0.5).toFixed(2)}" opacity="${(0.7 * (1 - r)).toFixed(3)}"/>`)).join('');
    }
    const done = tb * 1000 >= FINISH_MS;
    // F4：ロゴの奥から光が円く滲みながら満ち、ロゴと文字は少し浮きながら溶ける。
    // 満ち切った絵は枠線のぼかしを外し、UI の背景（.shell::before）と一致させる。
    const q = eOut(f.bloom);
    const mask = still || done ? '' : `radial-gradient(circle at ${cx.toFixed(0)}px ${cy.toFixed(0)}px, #000 ${((S * 0.5 + (1900 * k - S * 0.5) * q) * 0.55).toFixed(0)}px, transparent ${(S * 0.5 + (1900 * k - S * 0.5) * q).toFixed(0)}px)`;
    aura.style.webkitMaskImage = mask;
    aura.style.maskImage = mask;
    aura.style.opacity = String(done ? 1 : still ? Number(q.toFixed(3)) : Number(clamp(f.bloom / 0.3).toFixed(3)));
    main.style.opacity = String(done ? 0 : Number((1 - eIn(f.bloom)).toFixed(3)));
    if (!still) main.style.transform = `translateY(${(-16 * eIn(f.bloom)).toFixed(2)}px)`;
    if (!done) finishing.raf = requestAnimationFrame(draw);
  };
  draw(start);
  report();
}

// 合図の後に失敗の文が出たら（画面を移せなかったとき）、合図を取り消して文が読めるように戻す。
// ロゴは合図で締まった 4 枚の絵のまま止める。
new MutationObserver(() => {
  if (status.dataset.level !== 'error' || !finishing) return;
  cancelAnimationFrame(finishing.raf);
  for (const p of ['opacity', 'transform']) main.style[p] = '';
  aura.style.opacity = '0';
  aura.style.webkitMaskImage = '';
  aura.style.maskImage = '';
  fx.innerHTML = '';
  if (svg) { svg.style.transform = ''; svg.innerHTML = finishSvg(finishing.T, BEAT_S); }
}).observe(status, { attributes: true, attributeFilter: ['data-level'] });

window.__hangarBootFinish = finish;

// 待っている間の文。「読み込み中」の後ろの点を増やし、長いときは秒数を、境目を過ぎたら何をしているかを添える。
// Rust 側が渡すのは失敗（__hangarBootFail。data-level="error" の印が立つ）と、索引の進み具合（__hangarBootProgress）だけで、ほかの文はここで作る。
// 失敗や合図の文が出たら、もう触らない。
let progress = null;
window.__hangarBootProgress = (p) => { progress = p; };
const tick = setInterval(() => {
  if (status.dataset.level === 'error') { detail.textContent = ''; clearInterval(tick); return; }
  if (status.dataset.level === 'ready') { clearInterval(tick); return; }
  if (t0 === null || lang === null) return;
  const ms = performance.now() - t0;
  // 点の数が変わっても語が左右に揺れないよう、点のディレクトリの幅を取り、左にも同じ幅の空きを置く。
  const html = `<span class="dots-pad"></span>${waitText(lang).loading}<span class="dots">${still ? '...' : dots(ms)}</span>${slowSuffix(ms, lang)}`;
  if (status.dataset.html !== html) { status.innerHTML = html; status.dataset.html = html; }
  const d = detailText(progress, ms, lang);
  if (detail.textContent !== d) detail.textContent = d;
}, 100);

// 起動に失敗したら、Rust 側が種類と数を渡し、ページが 1 枚のカードで出す（2.11.3）。
// カードの文は boot-fail.js の表から引く。Rust 側の文字列は innerHTML に入れず、textContent だけで書く。
// 「もう一度試す」と「ログを開く」は Rust 側の命令（lib.rs の retry_boot と open_log）で、このページ（tauri://localhost）からだけ呼べる（capabilities/boot-screen.json）。
// やり直すと Rust 側がこのページを読み込み直すので、ボタンは一度押したら押せなくしておく。Rust 側が断ったら戻す。
const $ = (id) => document.getElementById(id);
const card = $('fail');
const brand = $('fail-brand');
const retry = $('boot-retry');
const openLog = $('boot-log');
const copyCommand = $('fail-command-copy');
const copyAll = $('fail-copy-all');
const foot = retry.parentElement;
const primary = $('fail-primary');
const pickNode = $('boot-pick-node');
const pickNote = $('fail-pick-note');
const toggle = $('fail-detail-toggle');
const detailBox = $('fail-detail-box');
// 折りたたんだ詳細の開閉。開いているときだけ、詳細の枠を見せる。
const expand = (open) => {
  detailBox.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  placeCard();
};

// カードの上端を留める。
// カードは出したときの高さでウィンドウの縦の真ん中に置き、その上端を覚える。後から更新のバナーが足されたり詳細を開いたりして高くなっても、上端は動かさずに下へ伸ばす。
// 中央揃えのままだと、Rust 側がカードを描いた後に見つけた版のバナーが足されたとき、カードがバナーの高さの半分だけ上へ跳ねた（約 37px）。
// ウィンドウの下端からはみ出すときだけ、収まる分だけ上げる。ウィンドウの大きさが変わったら、そのときの高さで真ん中に置き直す。
// 余白は index.html の body[data-fail] と同じ（上はヘッダーの高さ 44px、下は 24px）。カードの高さの上限（max-height）も同じ余白から決まる。
const CARD_TOP = 44;
const CARD_BOTTOM = 24;
let pinnedTop = null;
function placeCard() {
  if (card.hidden) return;
  const h = card.offsetHeight;
  const vh = window.innerHeight;
  if (pinnedTop === null) pinnedTop = CARD_TOP + Math.max(0, Math.round((vh - CARD_TOP - CARD_BOTTOM - h) / 2));
  const top = Math.max(CARD_TOP, Math.min(pinnedTop, vh - CARD_BOTTOM - h));
  card.style.marginTop = `${top - CARD_TOP}px`;
  document.body.dataset.failPinned = 'true';
}
addEventListener('resize', () => { pinnedTop = null; placeCard(); });
// 中身が後から変わる（言葉の折り返し、記録の追記）ときも、上端を保ったまま置き直す。
if (typeof ResizeObserver === 'function') new ResizeObserver(() => placeCard()).observe(card);
const invoke = (...a) => window.__TAURI_INTERNALS__?.invoke?.(...a);

// 試験のための書き出し（lib.rs の boot_probe）。Rust 側が HANGAR_BOOT_PROBE を持って起きたときだけ、boot_state が probe を真で返す。
// そのときだけ、ページが描いた様子（カードが出たか、印、種類、見出し、詳細）を DOM から読んで Rust 側へ渡し、Rust 側がファイルに書く。
// CI はそれを読んで、Node の無い機械でカードに切り替わったことを確かめる。ふだんの起動では呼ばない。
let probing = false;
function report() {
  if (!probing) return;
  const drawn = {
    level: status.dataset.level ?? null,
    card: !card.hidden,
    kind: document.body.dataset.fail ?? null,
    lang: document.documentElement.lang,
    title: $('fail-title').textContent,
    detail: $('fail-detail').textContent,
  };
  Promise.resolve(invoke('boot_probe', { drawn })).catch(() => {});
}
// 今のカードのコピーする文と、押した印を戻す文。
let view = null;
const restore = new Map();

// クリップボードの口が無いページ（権限が無い、口そのものが無い）でも写せるよう、選択して copy の命令を打つ。
function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

async function copy(text, button, idle) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    ok = legacyCopy(text);
  }
  if (!ok || !view) return;
  button.textContent = view.labels.copied;
  clearTimeout(restore.get(button));
  restore.set(button, setTimeout(() => { button.textContent = idle(); }, 1500));
}

window.__hangarBootFail = (info) => {
  view = failView(info);
  // 出し直したカードは、その高さで真ん中に置き直す。
  pinnedTop = null;
  const v = view;
  document.documentElement.lang = v.lang;
  $('fail-title').textContent = v.title;
  $('fail-what').textContent = v.what;
  // Node のカードは、次にすることの列の代わりに、命令（または手順の列）の前の 1 文を出す。前置きの文があれば、列の見出しは出さない。
  $('fail-lead').hidden = v.lead === null;
  $('fail-lead').textContent = v.lead ?? '';
  $('fail-next').hidden = v.steps.length === 0 || v.lead !== null;
  $('fail-steps').hidden = v.steps.length === 0;
  $('fail-next').textContent = v.labels.whatNext;
  $('fail-steps').replaceChildren(...v.steps.map((step) => Object.assign(document.createElement('li'), { textContent: step })));
  $('fail-command-box').hidden = v.command === null;
  $('fail-command').textContent = v.command ?? '';
  $('fail-details-label').textContent = v.labels.details;
  $('fail-log-at').textContent = v.labels.logAt;
  $('fail-detail').textContent = v.detail;
  $('fail-env').textContent = v.footer;
  copyCommand.textContent = v.labels.copyCommand;
  copyAll.textContent = v.labels.copyAll;
  openLog.textContent = v.labels.openLog;
  retry.textContent = v.labels.tryAgain;
  retry.disabled = false;
  // 前置きの文のあるカード（Node のカード）は、主のボタンを命令のすぐ下へ移し、「node を選ぶ…」と並べる。ほかのカードでは下端に戻す。
  // コマンドの無いカード（古い Node がある Windows）は、選ぶボタンを主にして先に置く。
  if (v.lead !== null) {
    if (v.pick?.primary) primary.append(pickNode, retry);
    else primary.append(retry, pickNode);
  } else {
    foot.append(retry);
  }
  primary.hidden = v.lead === null;
  pickNode.hidden = v.pick === null;
  pickNode.textContent = v.pick?.label ?? '';
  pickNode.disabled = false;
  pickNote.hidden = true;
  pickNote.textContent = '';
  // 詳細を折りたたむカードは、開く 1 行を出して折りたたんだ状態から始める。ほかのカードは開いたまま。
  $('fail-detail-toggle-label').textContent = v.labels.detailsToggle;
  toggle.hidden = !v.collapsed;
  expand(!v.collapsed);
  // 待っている間の絵はもう進まない。印を立てると、流れと待ちの文が止まり、合図の途中だったなら元へ戻す（上の観察）。
  status.dataset.level = 'error';
  main.hidden = true;
  // カードをウィンドウの中に収める余白（上はヘッダーの高さ）を効かせる。種類は印として残す。
  document.body.dataset.fail = v.kind;
  brand.hidden = false;
  card.hidden = false;
  // カードの中の更新も、このカードの言語で描き直す。
  drawUpdate();
  // Enter で主のボタン（ふつうは「もう一度試す」）を押せるよう、焦点をここに置く。
  (v.pick?.primary ? pickNode : retry).focus({ preventScroll: true });
  report();
  tellCardShown();
};

// カードを描いたことを Rust 側に知らせる（lib.rs の boot_card_shown）。Rust 側はこれを受けてから、1 度だけ更新を確かめる。
// Rust 側が失敗を知った時点で確かめ始めると、マニフェストの取得と証明書の検証がカードの最初の描画と重なる。
// 描いたコマの後（requestAnimationFrame の中から次の番）で知らせる。ウィンドウが隠れていてコマが来なければ、見えるまで待つ。
// 答えは待たない。Rust 側が新しい版を見つけたら、__hangarBootUpdate でバナーを足す。
let cardTold = false;
function tellCardShown() {
  if (cardTold) return;
  cardTold = true;
  requestAnimationFrame(() => setTimeout(() => { Promise.resolve(invoke('boot_card_shown')).catch(() => {}); }, 0));
}

// カードの中の更新（lib.rs の update_check、update_download、update_status、update_install。起動画面にも与えてある：capabilities/boot-screen.json）。
// 起動に失敗する版を入れた人は UI まで到達せず、UI の自動の確認では新しいバージョンを受け取れない。なのでカードの中から確かめ、ダウンロードしてインストールする。
// インストールが済むと Rust 側が再起動する。Rust 側はカードを描いた知らせ（boot_card_shown）を受けて 1 度だけ自分でも確かめ、見つけた版を boot_state の update と __hangarBootUpdate で渡す。
// 文と見せ方は boot-fail.js の updateView が決め、ここは様子（upd）を持って命令を呼ぶだけにする。
const updateBox = $('fail-update');
const updateBar = $('fail-update-bar');
const updateGo = $('fail-update-go');
const updateCheck = $('boot-update');
const updateNote = $('fail-update-note');
/** 取得の進みを読む間隔（ミリ秒）。 */
const UPDATE_POLL_MS = 250;
let upd = { phase: 'idle' };
let poll = 0;
// 取得とインストールの途中で「もう一度試す」を止めているか。
let retryHeld = false;

function drawUpdate() {
  if (!view) return;
  const u = updateView(view.lang, upd, view.current, view.kind);
  updateCheck.hidden = u.check.hidden;
  updateCheck.disabled = u.check.disabled;
  updateCheck.textContent = u.check.label;
  updateNote.hidden = u.note === null;
  updateNote.textContent = u.note ?? '';
  // バナーが主のボタン（ダウンロードしてインストール）を持つ間は、主のボタンを 2 つにしない。
  // 「node を選ぶ…」が主のカードでは、そちらを主の見た目にし、「もう一度試す」は並のボタンにする。
  const pickFirst = view.pick?.primary === true;
  retry.classList.toggle('btn-primary', !u.demote && !pickFirst);
  pickNode.classList.toggle('btn-primary', !u.demote && pickFirst);
  // ダウンロードとインストールの途中は、起動のやり直しでページを読み込み直させない。済まずに失敗したら戻す。
  const busy = upd.phase === 'downloading' || upd.phase === 'installing';
  if (busy) retry.disabled = true;
  else if (retryHeld) retry.disabled = false;
  retryHeld = busy;
  updateBox.hidden = u.band === null;
  if (u.band === null) { placeCard(); return; }
  updateBox.dataset.tone = u.band.tone;
  $('fail-update-title').textContent = u.band.title;
  $('fail-update-detail').textContent = u.band.detail;
  updateBar.hidden = u.band.progress === null;
  if (u.band.progress !== null) {
    const pct = Math.round(u.band.progress * 100);
    updateBar.setAttribute('aria-valuenow', String(pct));
    updateBar.setAttribute('aria-label', u.band.progressLabel);
    updateBar.firstElementChild.style.width = `${pct}%`;
  }
  updateGo.hidden = u.band.action === null;
  updateGo.textContent = u.band.action ?? '';
  placeCard();
}
const setUpdate = (next) => { upd = next; drawUpdate(); };
// Rust 側が返した失敗の分類（updater.rs の failure_kind）。知らない形は other と読む（文は updateView が選ぶ）。
const reasonOf = (e) => (typeof e?.kind === 'string' ? e.kind : 'other');
const versionOf = (v) => (typeof v?.version === 'string' && v.version !== '' ? v.version : null);

// Rust 側が見つけた版をバナーに出す。ダウンロードとインストールの途中は崩さない。
function offerUpdate(found) {
  const version = versionOf(found);
  if (version === null) return;
  const quiet = ['idle', 'checking', 'latest', 'available'].includes(upd.phase) || (upd.phase === 'failed' && upd.step === 'check');
  if (quiet) setUpdate({ phase: 'available', version });
}
window.__hangarBootUpdate = offerUpdate;

updateCheck.addEventListener('click', () => {
  if (updateCheck.disabled) return;
  setUpdate({ phase: 'checking' });
  Promise.resolve(invoke('update_check')).then(
    (r) => {
      if (upd.phase !== 'checking') return;
      const version = versionOf(r);
      setUpdate(version === null ? { phase: 'latest' } : { phase: 'available', version });
    },
    (e) => { if (upd.phase === 'checking') setUpdate({ phase: 'failed', step: 'check', version: null, reason: reasonOf(e) }); },
  );
});

updateGo.addEventListener('click', () => {
  const version = upd.version;
  if (typeof version !== 'string' || !(upd.phase === 'available' || upd.phase === 'failed')) return;
  setUpdate({ phase: 'downloading', version, done: 0, total: null });
  clearInterval(poll);
  poll = setInterval(() => {
    Promise.resolve(invoke('update_status')).then((s) => {
      if (upd.phase !== 'downloading' || typeof s?.done !== 'number') return;
      setUpdate({ ...upd, done: s.done, total: typeof s.total === 'number' ? s.total : null });
    }).catch(() => {});
  }, UPDATE_POLL_MS);
  let step = 'download';
  Promise.resolve(invoke('update_download'))
    .then(() => {
      clearInterval(poll);
      step = 'install';
      setUpdate({ phase: 'installing', version });
      return invoke('update_install');
    })
    .catch((e) => {
      clearInterval(poll);
      setUpdate({ phase: 'failed', step, version, reason: reasonOf(e) });
    });
});

function retryBoot() {
  retry.disabled = true;
  Promise.resolve(invoke('retry_boot')).catch(() => { retry.disabled = false; });
}
retry.addEventListener('click', () => {
  if (retry.disabled) return;
  retryBoot();
});
// 「node を選ぶ…」（lib.rs の pick_node）。Rust 側がファイルの選択を開き、選んだ Node を設定の欄と同じ条件で確かめる。
// 合えば Rust 側が nodePath に書くので、起動をやり直す。合わなければ理由をカードに添え、もう一度選べるようにする。取り消しなら何もしない。
pickNode.addEventListener('click', () => {
  if (pickNode.disabled) return;
  pickNode.disabled = true;
  pickNote.hidden = true;
  Promise.resolve(invoke('pick_node')).then(
    (r) => {
      if (r?.result === 'ok') { retryBoot(); return; }
      pickNode.disabled = false;
      const note = view ? pickText(view.lang, r) : null;
      pickNote.textContent = note ?? '';
      pickNote.hidden = note === null;
      placeCard();
    },
    () => { pickNode.disabled = false; },
  );
});
openLog.addEventListener('click', () => { Promise.resolve(invoke('open_log')).catch(() => {}); });
copyCommand.addEventListener('click', () => { if (view?.command) copy(view.command, copyCommand, () => view.labels.copyCommand); });
toggle.addEventListener('click', () => expand(detailBox.hidden));
copyAll.addEventListener('click', () => { if (view) copy(view.copyText, copyAll, () => view.labels.copyAll); });

// 口を作り終えたので、Rust 側に今の様子を問い合わせ、先に起きたことを引き取る（lib.rs の boot_state）。
// Rust 側の評価は、このページの口が出来る前に到達すると捨てられる。macOS では読み込みの合図の時点でもまだこのページが走っておらず、
// 起動の直後に出た失敗が落ちて、読み込み中のまま止まった。Rust 側は失敗、進み具合、合図を状態として持っている。
// 口が出来た後に起きたことは、Rust 側がその場で評価して渡すので、問い合わせは一度でよい。
// 問い合わせが断られても、待っている間の画面のまま続ける。
// 試験のための書き出しが求められていれば（probe）、引き取った後の様子を一度渡す。カードと合図は描いた時にも渡す。
Promise.resolve(invoke('boot_state')).then((s) => {
  setLang(s?.lang);
  if (!s) return;
  probing = s.probe === true;
  if (s.progress) progress = s.progress;
  // Rust 側が先に見つけていた新しいバージョン。カードを出すときにバナーへ載る。
  if (s.update) offerUpdate(s.update);
  if (s.failure) window.__hangarBootFail(s.failure);
  else if (s.finishing) finish();
  else report();
}).catch(() => { setLang(null); });
