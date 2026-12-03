import { useEffect, useId, useRef, type CSSProperties, type ReactNode } from 'react';
import { useViewport } from '../keyboard.ts';
import { useSheetPhase } from '../presence.ts';

type Props = {
  open: boolean;
  title: string;
  /** 右上の文字。無ければ右上に出さない（確認のシートのように、閉じる操作を中に持つとき）。 */
  closeText?: string;
  /** 読み上げの名前。画面の文字を含めること。 */
  closeLabel?: string;
  /** 見出しを画面に出さない（読み上げの名前にだけ使う）。項目だけを並べるメニューに使う。 */
  titleHidden?: boolean;
  onClose: () => void;
  children: ReactNode;
};

/**
 * 下から出るシート。背景（scrim）をタップするか、右上の文字で閉じる。
 * 閉じるときは下がって消える（動きを減らす設定ではすぐ外す）。
 */
export function BottomSheet({ open, title, closeText, closeLabel, titleHidden, onClose, children }: Props): ReactNode {
  const { mounted, leaving } = useSheetPhase(open);
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const { inset, height } = useViewport();
  // 中の検索欄でキーボードが出たら、下端をキーボードの上端に合わせ、見える範囲いっぱいの高さに固定する。
  // 絞り込みで中身が減ってもシートの高さが変わらず、検索欄が下へずれてキーボードに隠れないため。
  const kb = inset > 0;
  const kbStyle = kb ? ({ '--kb': `${inset}px`, '--vvh': `${height}px` } as CSSProperties) : undefined;
  useEffect(() => {
    if (mounted && !leaving) ref.current?.focus({ preventScroll: true });
    // 開いたときだけ。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted]);
  if (!mounted) return null;
  return (
    <>
      <div className={`scrim ${leaving ? 'leaving' : ''}`} data-testid="sheet-scrim" onClick={onClose} />
      <div ref={ref} className={`bsheet${kb ? ' kb' : ''}${leaving ? ' leaving' : ''}`} style={kbStyle} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1} inert={leaving}>
        <div className="grab" aria-hidden="true" />
        {titleHidden ? (
          <h2 className="vh" id={id}>
            {title}
          </h2>
        ) : (
        <header className="bs-head">
          <span aria-hidden="true" />
          <h2 className="bs-title" id={id}>
            {title}
          </h2>
          {closeText ? (
            <button type="button" className="bs-close" aria-label={closeLabel} onClick={onClose}>
              {closeText}
            </button>
          ) : (
            <span aria-hidden="true" />
          )}
        </header>
        )}
        <div className="bs-body">{children}</div>
      </div>
    </>
  );
}
