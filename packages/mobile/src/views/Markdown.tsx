import { parseMarkdown, type Block, type Inline } from '@agent-hangar/shared/src/markdown.ts';
import { useMemo, type ReactNode } from 'react';

/**
 * 返答の Markdown を描く。読み方は PC の本文と同じ（shared/src/markdown.ts）。
 * 文字は React の子として渡すので、HTML は文字のまま出る。
 * スマホでは開けないので、ローカルのパスはただの文字、hangar 自身のリンクは名前だけにする。
 */
export function Markdown({ text }: { text: string }): ReactNode {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className="md">{blocks.map(block)}</div>;
}

function block(b: Block, i: number): ReactNode {
  switch (b.t) {
    case 'p':
      return <p key={i}>{inline(b.inl)}</p>;
    case 'h': {
      const H = `h${Math.min(6, Math.max(1, b.level))}` as 'h1';
      return <H key={i}>{inline(b.inl)}</H>;
    }
    case 'code':
      return (
        <pre key={i}>
          <code>{b.text}</code>
        </pre>
      );
    case 'list': {
      const items = b.items.map((it, j) => <li key={j}>{it.map(block)}</li>);
      return b.ordered ? <ol key={i} start={b.start}>{items}</ol> : <ul key={i}>{items}</ul>;
    }
    case 'table':
      return (
        <div key={i} className="md-table">
          <table>
            <thead>
              <tr>{b.head.map((c, j) => <th key={j} style={b.align[j] ? { textAlign: b.align[j]! } : undefined}>{inline(c)}</th>)}</tr>
            </thead>
            <tbody>
              {b.rows.map((r, k) => (
                <tr key={k}>{r.map((c, j) => <td key={j} style={b.align[j] ? { textAlign: b.align[j]! } : undefined}>{inline(c)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'quote':
      return <blockquote key={i}>{b.children.map(block)}</blockquote>;
    case 'hr':
      return <hr key={i} />;
  }
}

function inline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return n.text;
      case 'code':
        return <code key={i}>{n.text}</code>;
      case 'path':
        return n.code ? <code key={i}>{n.text}</code> : n.text;
      case 'strong':
        return <strong key={i}>{inline(n.children)}</strong>;
      case 'em':
        return <em key={i}>{inline(n.children)}</em>;
      case 'del':
        return <del key={i}>{inline(n.children)}</del>;
      case 'link':
        return /^https?:/i.test(n.href) ? (
          <a key={i} href={n.href} target="_blank" rel="noreferrer noopener">
            {inline(n.children)}
          </a>
        ) : (
          <span key={i}>{inline(n.children)}</span>
        );
      case 'br':
        return <br key={i} />;
    }
  });
}
