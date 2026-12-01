import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useEmit } from '../action/chain.tsx';
import type { RamRowProps, RamSectionProps, RamSegmentProps } from '../presenters/ram.ts';
import { motionEase, motionMs } from './primitives/motion.ts';
import { collapseOut, growIn, motionOn } from './primitives/motionKit.ts';
import { useT } from './primitives/language.tsx';
import { SetRow } from './primitives/SetRow.tsx';
import { Switch } from './primitives/Switch.tsx';
import { useMotionList } from './primitives/useMotionList.ts';
import { usePresence } from './primitives/usePresence.ts';

/** 画面が開いている間、使用量を取り直す間隔。閉じたら止める。 */
export const RAM_POLL_MS = 5000;
/** 上限を動かしてから、止まったと見て保存するまでの間（引いている間は送らない）。 */
export const RAM_COMMIT_MS = 300;

/** 合計の数字。値が変わると、前の値から --dur の長さで数え上げる。動かない環境ではすぐ置き換える。 */
function CountUp(props: { value: number }) {
  const [shown, setShown] = useState(props.value);
  const from = useRef(props.value);
  useEffect(() => {
    const ms = motionMs('--dur');
    const start = from.current;
    if (!ms || start === props.value || typeof requestAnimationFrame === 'undefined') { from.current = props.value; setShown(props.value); return; }
    let raf = 0;
    const t0 = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms);
      const eased = 1 - (1 - k) ** 4;
      const v = start + (props.value - start) * eased;
      from.current = v;
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(step);
      else { from.current = props.value; setShown(props.value); }
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [props.value]);
  return <span className="ram-big">{shown.toFixed(1)}</span>;
}

/** バーの 1 区分。入るときは幅 0 から伸び、幅が変わると滑る（CSS の transition）。 */
function Seg(props: { seg: RamSegmentProps; r: (el: HTMLElement | null) => void }) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (typeof requestAnimationFrame === 'undefined') { setOn(true); return; }
    const id = requestAnimationFrame(() => setOn(true));
    return () => cancelAnimationFrame(id);
  }, []);
  return <div ref={props.r} className="ram-seg" data-ext={props.seg.color === null || undefined} style={{ width: `${on ? props.seg.widthPct : 0}%`, ...(props.seg.color ? { background: props.seg.color } : {}) }} />;
}

/** 区分が消えるときは、幅を 0 まで縮めてから外す。 */
const shrinkOut = (el: HTMLElement): Promise<unknown> => {
  if (!motionOn(el)) return Promise.resolve();
  return el.animate([{ width: `${el.offsetWidth}px` }, { width: '0px' }], { duration: motionMs('--dur', el), easing: motionEase('--ease-out', el), fill: 'forwards' }).finished.then(() => undefined, () => undefined);
};

function Bar(props: { ram: RamSectionProps; limit: number | null; onLimit: (gb: number) => void }) {
  const t = useT();
  const { ram } = props;
  const { list, ref } = useMotionList(ram.segments, (s) => s.id, { enter: 'none', flip: false, exit: shrinkOut });
  const bar = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState(false);
  const min = 4;
  const max = Math.max(min, ram.physicalGb);
  const pct = props.limit === null ? 0 : Math.min(100, (props.limit / ram.physicalGb) * 100);
  const at = (x: number) => {
    const r = bar.current!.getBoundingClientRect();
    const g = Math.round(((x - r.left) / r.width) * ram.physicalGb / 2) * 2;
    return Math.max(min, Math.min(max, g));
  };
  const onDown = (e: PointerEvent<HTMLDivElement>) => { e.currentTarget.setPointerCapture(e.pointerId); setDrag(true); };
  const onMove = (e: PointerEvent<HTMLDivElement>) => { if (drag) props.onLimit(at(e.clientX)); };
  const onUp = () => setDrag(false);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (props.limit === null) return;
    const next = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? props.limit + 2 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? props.limit - 2 : null;
    if (next === null) return;
    e.preventDefault();
    props.onLimit(Math.max(min, Math.min(max, next)));
  };
  return (
    <>
      <div className="ram-bar" ref={bar}>
        <div className="ram-bar-in">
          {list.map(({ key, item }) => <Seg key={key} seg={item} r={ref(key)} />)}
        </div>
        <div className="ram-limit" data-off={props.limit === null || undefined} data-drag={drag || undefined} style={{ left: `${pct}%` }} role="slider" tabIndex={props.limit === null ? -1 : 0}
          aria-label={t('settings.ram.limit.title')} aria-valuemin={min} aria-valuemax={max} aria-valuenow={props.limit ?? undefined} aria-valuetext={props.limit === null ? undefined : t('settings.ram.gb', { n: props.limit })}
          onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onKeyDown={onKey} />
      </div>
      <div className="ram-scale" aria-hidden="true"><span>0</span><span>{t('settings.ram.gb', { n: ram.physicalGb })}</span></div>
    </>
  );
}

function Row(props: { row: RamRowProps; onStop: (id: string) => void }) {
  const { row } = props;
  return (
    <div className="ram-row">
      <span className="ram-dot" data-ext={row.color === null || undefined} style={row.color ? { background: row.color } : undefined} />
      <div className="ram-name">
        <b>{row.name}</b>
        <div className="ram-sub">
          <span>{row.sub.source}</span>
          {(row.sub.busy ?? row.sub.ago) !== null && <span aria-hidden="true">·</span>}
          {row.sub.busy !== null && <span className="ram-busy">{row.sub.busy}</span>}
          {row.sub.ago !== null && <span>{row.sub.ago}</span>}
        </div>
      </div>
      <span className="ram-size">{row.size}</span>
      {row.action
        ? <button type="button" className="btn btn-sm ram-act" disabled={row.action.disabled} aria-label={`${row.action.label} ${row.name}`} onClick={() => props.onStop(row.id)}>{row.action.label}</button>
        : <span className="ram-act-gap" />}
    </div>
  );
}

/** 行の 1 段。行の出入りは高さを伸ばし、折りたたむ。 */
function Rows(props: { rows: RamRowProps[]; ext?: boolean; onStop: (id: string) => void }) {
  const { list, ref } = useMotionList(props.rows, (r) => r.id, { enter: 'grow', flip: false });
  if (list.length === 0) return null;
  return (
    <div className="ram-rows" data-ext={props.ext || undefined}>
      {list.map(({ key, item, leaving }) => (
        <div key={key} ref={ref(key)} className="ram-row-wrap" data-leaving={leaving || undefined} aria-hidden={leaving || undefined}><Row row={item} onStop={props.onStop} /></div>
      ))}
    </div>
  );
}

/** 上限のスライダー。スイッチを入れると、行の下へ伸びて出る。最初から開いているときは動かさない。 */
function LimitSlider(props: { ram: RamSectionProps; value: number | null; onChange: (gb: number) => void }) {
  const t = useT();
  const last = useRef(props.value);
  if (props.value !== null) last.current = props.value;
  const open = props.value !== null;
  const box = usePresence<HTMLDivElement>(open, (el) => (motionOn(el) ? collapseOut(el) : null));
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    if (open && box.ref.current) growIn(box.ref.current);
    // 開閉の変わり目だけで動かす。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  if (!box.mounted) return null;
  const max = Math.max(4, props.ram.physicalGb);
  return (
    <div ref={box.ref} className="ram-slider" aria-hidden={box.leaving ? true : undefined}>
      <input type="range" min={4} max={max} step={2} value={last.current ?? 4} aria-label={t('settings.ram.limit.title')} disabled={box.leaving}
        onChange={(e) => props.onChange(Number(e.target.value))} />
    </div>
  );
}

/** 設定の「RAM」の節。合計、バー、行（hangar の分と外の分）の面と、上限の面の 2 枚で並べる。 */
export function RamSection(props: { ram: RamSectionProps | null }) {
  const t = useT();
  const emit = useEmit();
  // 画面が開いている間だけ取り直す。
  useEffect(() => {
    emit({ type: 'ram.load' });
    const id = setInterval(() => emit({ type: 'ram.load' }), RAM_POLL_MS);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 引いている間の値。止まって少ししたら保存し、設定の値が追いついたら手放す。
  const [draft, setDraft] = useState<number | null | undefined>(undefined);
  const saved = props.ram?.limitGb ?? null;
  useEffect(() => {
    if (draft === undefined) return;
    if (draft === saved) { setDraft(undefined); return; }
    const id = setTimeout(() => emit({ type: 'settings.update', patch: { ramLimitGb: draft } }), RAM_COMMIT_MS);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, saved]);
  const lastLimit = useRef<number | null>(null);
  if (saved !== null) lastLimit.current = saved;

  const ram = props.ram;
  if (ram === null) return null;
  const limit = draft === undefined ? saved : draft;
  if (limit !== null) lastLimit.current = limit;
  const over = limit !== null && ram.total > limit;
  const value = limit === null ? t('settings.ram.limit.none') : t('settings.ram.gb', { n: limit });
  const stop = (id: string) => emit({ type: 'ram.stop', id });

  return (
    <>
      <section aria-label={t('settings.section.ram')} data-over={over || undefined}>
        <div className="ram-total">
          <CountUp value={ram.total} />
          <span className="ram-of">{t('settings.ram.unit')}</span>
          {limit !== null && <span className="ram-of">{t('settings.ram.of', { limit: t('settings.ram.gb', { n: limit }) })}</span>}
        </div>
        <Bar ram={ram} limit={limit} onLimit={(gb) => setDraft(gb)} />
        <Rows rows={ram.own} onStop={stop} />
        <Rows rows={ram.ext} ext onStop={stop} />
      </section>
      <section>
        <SetRow title={t('settings.ram.limit.title')}
          control={<><span className="set-row-value">{value}</span><Switch label={t('settings.ram.limit.title')} checked={limit !== null} onChange={(next) => setDraft(next ? lastLimit.current ?? ram.limitDefault : null)} /></>}
          below={<LimitSlider ram={ram} value={limit} onChange={(gb) => setDraft(gb)} />} />
      </section>
    </>
  );
}
