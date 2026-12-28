import fs from 'node:fs';

// 別のアカウントで再開し、持ち主の問いで「Copy to … and continue」を選んだときの写し（docs/design.md の「アカウント」）。
// Claude Code は会話を新しい ID の本文へ写す。写した行には forkedFrom（元の ID）、本文の先頭には持ち主（session-owner の accountUuid）を書く。
// /branch や --fork-session の写しにも forkedFrom は付くが、持ち主は元と同じである。持ち主が違うものだけを、会話の続きと見る。

/** 先頭から読む大きさ。持ち主は先頭の数行、forkedFrom は最初の会話の行にある（2.1.345〜2.1.358 の実物で 16KB 以内）。 */
const HEAD_BYTES = 256 * 1024;

type Head = { owner: string | null; forkedFrom: string | null };

function readHead(path: string): Head {
  const out: Head = { owner: null, forkedFrom: null };
  let text: string;
  try {
    const fd = fs.openSync(path, 'r');
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
    } finally { fs.closeSync(fd); }
  } catch { return out; }
  // 最後の要素は、途中で切れた行か空である。
  for (const line of text.split('\n').slice(0, -1)) {
    if (!line.includes('"session-owner"') && !line.includes('"forkedFrom"')) continue;
    let r: { type?: unknown; accountUuid?: unknown; forkedFrom?: { sessionId?: unknown } | null };
    try { r = JSON.parse(line); } catch { continue; }
    if (out.owner === null && r.type === 'session-owner' && typeof r.accountUuid === 'string') out.owner = r.accountUuid;
    if (out.forkedFrom === null && typeof r.forkedFrom?.sessionId === 'string') out.forkedFrom = r.forkedFrom.sessionId;
    if (out.owner !== null && out.forkedFrom !== null) break;
  }
  return out;
}

/** 本文（path）が別のアカウントへの写しなら、元の会話の ID を返す。元の本文が見つからない、持ち主が分からないときは null。 */
export function ownerCopySource(path: string, pathOf: (providerSessionId: string) => string | null): string | null {
  const copy = readHead(path);
  if (copy.owner === null || copy.forkedFrom === null) return null;
  const from = pathOf(copy.forkedFrom);
  if (from === null) return null;
  const owner = readHead(from).owner;
  return owner !== null && owner !== copy.owner ? copy.forkedFrom : null;
}

/** 本文の持ち主（会話を始めたアカウントの accountUuid）。記録が無い（2.1.319 より前）、読めないときは null。 */
export const transcriptOwner = (path: string): string | null => readHead(path).owner;
