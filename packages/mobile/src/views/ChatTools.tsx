import { transcriptJa } from '@agent-hangar/shared/src/i18n/ja/transcript.ts';
import type { PeerChatItem } from '@agent-hangar/shared/src/peerChat.ts';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { usePresence } from '../presence.ts';
import { Fold } from './Fold.tsx';

/** 会話の 1 行。続けて呼んだツールと思考は 1 つにまとめる（PC の本文のまとめ T1 と同じ切り方）。 */
export type ChatRow = { kind: 'item'; key: string; item: PeerChatItem } | { kind: 'tools'; key: string; items: PeerChatItem[] };

const folds = (it: PeerChatItem): boolean => !it.ask && (it.kind === 'tool' || it.kind === 'thinking');

/** 項目を行に並べる。許可・質問は会話の一部なので、まとめずに 1 つで置く。行の key は先頭の項目の uuid。 */
export function groupChat(items: readonly PeerChatItem[]): ChatRow[] {
  const rows: ChatRow[] = [];
  let open: Extract<ChatRow, { kind: 'tools' }> | null = null;
  for (const it of items) {
    if (!folds(it)) {
      rows.push({ kind: 'item', key: it.uuid, item: it });
      open = null;
    } else if (open) {
      open.items.push(it);
    } else {
      open = { kind: 'tools', key: it.uuid, items: [it] };
      rows.push(open);
    }
  }
  return rows;
}

const OPEN = ['open'];
const NONE: string[] = [];

/**
 * まとめの行。最初は閉じて「ツール呼び出し N 回 · 失敗 M」の 1 行だけを出し、押すと 1 件ずつの行が伸びて出る（m-grow・m-collapse）。
 * 思考だけのまとめは、回数の代わりに思考の 1 件目を出す。
 */
export function ToolGroup({ items, cls, style }: { items: PeerChatItem[]; cls: string; style: CSSProperties | undefined }): ReactNode {
  const [open, setOpen] = useState(false);
  const body = usePresence(open ? OPEN : NONE, (k) => k);
  const tools = items.filter((it) => it.kind === 'tool');
  const failed = tools.filter((it) => it.tool?.ok === false).length;
  const label = tools.length > 0 ? transcriptJa['transcript.toolGroup.count'].replace('{n}', String(tools.length)) : (items[0]?.text.split('\n')[0] ?? '');
  return (
    <div className={`it-tools${open ? ' open' : ''}${cls}`} style={style}>
      <button type="button" className="it-tools-h" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="chev" aria-hidden="true">›</span>
        <span className="lb">{label}</span>
        {failed > 0 && <span className="bad">· {transcriptJa['transcript.toolGroup.failed'].replace('{n}', String(failed))}</span>}
      </button>
      {body.map((p) => (
        <Fold key={p.key} phase={p.phase}>
          <div className="it-tools-list">
            {items.map((it) =>
              it.kind === 'thinking' ? (
                <div key={it.uuid} className="it-tool th">{it.text}</div>
              ) : (
                <div key={it.uuid} className={`it-tool${it.tool?.ok === false ? ' ng' : ' ok'}`}>
                  {it.tool ? `${it.tool.name} ${it.tool.summary}`.trim() : it.text}
                </div>
              ),
            )}
          </div>
        </Fold>
      ))}
    </div>
  );
}
