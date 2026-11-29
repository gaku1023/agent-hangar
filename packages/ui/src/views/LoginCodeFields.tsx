import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isComposing } from './ime.ts';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { shakeX } from './primitives/motionKit.ts';

/**
 * Claude Code のログインのコード入力（会話の確認の部品 AskCard と、設定のアカウントの行で共用する）。
 * 1 行目に「ブラウザで開く」と URL のコピー、2 行目に認証コードの欄と「送信」を並べる（補助の説明は置かない）。
 * コードが断られる（rejected が増える）と、欄が aria-invalid になって揺れる（motionKit の shakeX。書き直すと外れる）。
 * disabled は送れない間（送信中、答え済み）、locked は受け付けない設定の PC（リンクも押せない印にする）。
 */
export function LoginCodeFields(props: { url: string; rejected: number; disabled: boolean; locked?: boolean; onSend: (code: string) => void }) {
  const t = useT();
  const [text, setText] = useState('');
  // 断られた回数が増えたら、欄を無効の印にして揺らす（開いたときにすでに付いている回数は、今の断りではない）。
  const codeRef = useRef<HTMLInputElement>(null);
  const seen = useRef(props.rejected);
  const [refused, setRefused] = useState(false);
  useLayoutEffect(() => {
    if (props.rejected > seen.current) {
      setRefused(true);
      if (codeRef.current) { shakeX(codeRef.current); codeRef.current.select(); }
    }
    seen.current = props.rejected;
  }, [props.rejected]);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  const copyUrl = () => {
    try { void navigator.clipboard.writeText(props.url).then(() => setCopied(true), () => {}); } catch { /* 書けない環境では何もしない */ }
  };
  const send = () => { if (!props.disabled && text.trim() !== '') { setRefused(false); props.onSend(text.trim()); } };

  return (
    <>
      <div className="pchat-login-row">
        <a className="btn btn-primary" href={props.url} target="_blank" rel="noreferrer noopener" aria-disabled={props.locked ? 'true' : undefined}><Icon name="externalLink" />{t('peerChat.ask.loginOpen')}</a>
        <button type="button" className="btn btn-icon" aria-label={t('peerChat.ask.loginCopy')} title={t('peerChat.ask.loginCopy')} onClick={copyUrl}><Icon name={copied ? 'check' : 'copy'} /></button>
      </div>
      <div className="pchat-login-row">
        <input ref={codeRef} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false} value={text} placeholder={t('peerChat.ask.loginCode')} aria-label={t('peerChat.ask.loginCode')}
          aria-invalid={refused ? 'true' : undefined} title={refused ? t('peerChat.ask.loginRejected') : undefined} disabled={props.disabled}
          onChange={(e) => { setText(e.target.value); setRefused(false); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !isComposing(e)) send(); }} />
        <button type="button" className="btn" disabled={props.disabled || text.trim() === ''} onClick={send}>{t('peerChat.ask.loginSend')}</button>
      </div>
    </>
  );
}
