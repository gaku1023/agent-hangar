import type { MobileLaunchApprovalAnswer } from '@agent-hangar/shared/src/mobile.ts';
import { useState, type ReactNode } from 'react';
import { askPc, AskError, type AskReply } from '../ask.ts';
import type { LaunchApprovalRow } from '../inbox.ts';
import { usePresence } from '../presence.ts';
import { currentKey, type Keyring, type Pairing } from '../store.ts';
import { Fold } from './Fold.tsx';

type Ask = (row: LaunchApprovalRow, answer: MobileLaunchApprovalAnswer) => Promise<AskReply>;

type Props = {
  rows: LaunchApprovalRow[];
  pairing: Pairing;
  keys: Keyring;
  /** 答えた後に受信箱を読み直す。 */
  onAnswered: () => void;
  /** 問い合わせの口。試験が差し替える。 */
  ask?: Ask;
};

const OFFLINE_TEXT = 'PC につながっていません';
const FAILURE_TEXT = '答えを送れませんでした';

/**
 * MCP の起動が準備の問いで止まった承認待ち（#882）。削除の依頼（ApprovalList）の下に置く。行が無ければ何も描かない。
 * 見出しと答えのボタンは PC が作った文をそのまま出し、答えは宛先の PC への問い合わせで返す。PC が見えないときは押せない。
 * 答えを受けて起動中の行（state が launching）は、ボタンの代わりに進行の 1 行を出す。
 * 答えた行は読み直しを待たずに折りたたむ。ただし別の問いが出た（asked）ときは、読み直しで新しい問いを出す。
 */
export function LaunchApprovalList({ rows, pairing, keys, onAnswered, ask }: Props): ReactNode {
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const shown = rows.filter((r) => !answered.has(r.id));
  const list = usePresence(shown, (r) => r.id);
  const send: Ask = ask ?? (async (r, answer) => {
    const key = currentKey(keys);
    if (!key) throw new AskError('unpaired');
    return askPc(pairing, key, r.deviceId, { kind: 'launch-approval', id: r.id, answer });
  });
  if (list.length === 0) return null;
  return (
    <section className="approvals">
      {list.map((p) => (
        <Fold key={p.key} phase={p.phase}>
          <LaunchApprovalCard row={p.item} send={send} onGone={() => { setAnswered((s) => new Set(s).add(p.item.id)); onAnswered(); }} onChanged={onAnswered} />
        </Fold>
      ))}
    </section>
  );
}

function LaunchApprovalCard({ row, send, onGone, onChanged }: { row: LaunchApprovalRow; send: Ask; onGone: () => void; onChanged: () => void }): ReactNode {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const noPc = !row.alive || offline;
  const launching = busy || row.state === 'launching';

  const answer = async (a: MobileLaunchApprovalAnswer): Promise<void> => {
    setBusy(true);
    setFailure(null);
    setOffline(false);
    try {
      const r = await send(row, a);
      if (!('launchApproval' in r)) { setFailure(FAILURE_TEXT); setBusy(false); return; }
      if (r.launchApproval === 'accepted') { onChanged(); return; }
      if (r.launchApproval === 'asked') { setBusy(false); onChanged(); return; }
      onGone();
    } catch (e) {
      if (e instanceof AskError && (e.reason === 'pc-offline' || e.reason === 'pc-timeout' || e.reason === 'not-found')) setOffline(true);
      else setFailure(FAILURE_TEXT);
      setBusy(false);
    }
  };

  return (
    <div className="card approval">
      {(row.from !== null || row.device !== null) && (
        <p className="approval-from">
          {row.from !== null && <span>{row.from}</span>}
          {row.device !== null && <span className="approval-pc">{row.device}</span>}
        </p>
      )}
      <p className="approval-q">{row.title}</p>
      <p className="approval-f">{row.body}</p>
      {row.hint !== null && <p className="approval-f">{row.hint}</p>}
      {launching && <p className="approval-note"><span className="approval-spin" aria-hidden="true" />起動中…</p>}
      {!launching && failure !== null && <p className="approval-note fail" role="status">{failure}</p>}
      {!launching && failure === null && noPc && <p className="approval-note" role="status">{OFFLINE_TEXT}</p>}
      {!launching && (
        <div className="approval-acts">
          {row.choices.map((c) => (
            <button key={c.id} type="button" className={c.primary ? 'approval-btn go' : 'approval-btn'} disabled={noPc} onClick={() => void answer({ choice: c.choice })}>{c.label}</button>
          ))}
          <button type="button" className="approval-btn" disabled={noPc} onClick={() => void answer({ cancel: true })}>中止</button>
        </div>
      )}
    </div>
  );
}
