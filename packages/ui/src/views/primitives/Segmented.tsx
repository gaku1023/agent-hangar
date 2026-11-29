import { type KeyboardEvent, type ReactNode } from 'react';
import { useThumb } from './useThumb.ts';

/** dim は薄く見せるだけで、押せる（声の出どころで、止まっているエンジン）。 */
export type SegmentedOption = { value: string; label: string; lead?: ReactNode; dim?: boolean };

/**
 * 切り替えのバー。選んだ項目の下に白い玉を置き、選び直すと玉が滑る。
 * 最初の配置で玉が端から滑ってこないよう、1 フレーム置いてから動きを有効にする（data-ready）。玉の置き方は useThumb が持つ。
 */
export function Segmented(props: { label: string; value: string; options: SegmentedOption[]; onChange: (value: string) => void; size?: 'sm' | 'xs'; disabled?: boolean }) {
  const { box, thumb, ready } = useThumb<HTMLSpanElement>('[aria-checked="true"]', [props.value, props.options]);
  const checked = props.options.findIndex((o) => o.value === props.value);

  const pick = (value: string) => { if (!props.disabled && value !== props.value) props.onChange(value); };

  const onKey = (e: KeyboardEvent<HTMLSpanElement>) => {
    // ⌘← は戻る、などの大域のキー。選び直しに奪わない。
    if (e.altKey || e.metaKey || e.ctrlKey) return;
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const n = props.options.length;
    const next = (Math.max(checked, 0) + step + n) % n;
    pick(props.options[next]!.value);
    box.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
  };

  return (
    <span ref={box} className={`seg seg-${props.size ?? 'sm'}`} role="radiogroup" aria-label={props.label} data-ready={ready ? 'true' : undefined} aria-disabled={props.disabled ? 'true' : undefined} onKeyDown={onKey}>
      <span ref={thumb} className="seg-thumb" aria-hidden="true" />
      {props.options.map((o, i) => (
        <button key={o.value} type="button" role="radio" aria-checked={i === checked} data-dim={o.dim ? 'true' : undefined} tabIndex={i === Math.max(checked, 0) ? 0 : -1} disabled={props.disabled} onClick={() => pick(o.value)}>
          {o.lead && <span className="seg-lead" aria-hidden="true">{o.lead}</span>}
          <span className="seg-label">{o.label}</span>
        </button>
      ))}
    </span>
  );
}
