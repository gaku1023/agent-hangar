import { createContext, useContext, type ReactNode } from 'react';
import { markTerms, type MarkOptions } from '../../presenters/highlight.ts';

/** 本文に付ける印。query が空なら印を付けない。 */
export type Marking = { query: string } & MarkOptions;

const MarkContext = createContext<Marking | null>(null);

/** この下で描く文字に、検索語の印を付ける。 */
export function MarkProvider(props: { value: Marking | null; children: ReactNode }) {
  return <MarkContext.Provider value={props.value}>{props.children}</MarkContext.Provider>;
}

/**
 * 本文の文字の葉。印の文脈があれば一致に <mark> を付ける。
 * 本文の中の検索は、同じ葉ごとにデータで一致を数える（presenters/find.ts）。印の数とずれないよう、描く文字はここを通す。
 */
export function Hl(props: { text: string }) {
  const m = useContext(MarkContext);
  if (!m || m.query === '' || props.text === '') return <>{props.text}</>;
  const segs = markTerms(props.text, m.query, m);
  return <>{segs.map((s, i) => (s.hit ? <mark key={i} className="hit">{s.text}</mark> : s.text))}</>;
}

/**
 * 1 つの葉の [from, to) だけを描く。葉を 2 つの部品に分けて描くとき（本文のパスのリンクと、その後ろの文字）に使う。
 * 一致は葉の全体で探すので、分け目の前後で同じ一致を取りこぼさない（分け目をまたぐ一致だけは印が 2 つに割れる）。
 */
export function HlRange(props: { text: string; from: number; to: number }) {
  const m = useContext(MarkContext);
  const part = props.text.slice(props.from, props.to);
  if (!m || m.query === '' || part === '') return <>{part}</>;
  const out: ReactNode[] = [];
  let at = 0;
  for (const s of markTerms(props.text, m.query, m)) {
    const a = Math.max(at, props.from);
    const b = Math.min(at + s.text.length, props.to);
    if (a < b) {
      const t = props.text.slice(a, b);
      out.push(s.hit ? <mark key={out.length} className="hit">{t}</mark> : t);
    }
    at += s.text.length;
  }
  return <>{out}</>;
}
