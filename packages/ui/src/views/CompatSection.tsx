import type { CompatState } from '@agent-hangar/shared';
import type { CompatProps } from '../presenters/compat.ts';
import { InvestigateButton } from './InvestigateButton.tsx';
import { CopyButton } from './primitives/CommandLine.tsx';
import { Icon } from './primitives/Icon.tsx';
import { InfoTip } from './primitives/InfoTip.tsx';
import { useT } from './primitives/language.tsx';

/**
 * ずれの中身（A4）。止めた機能は常に出し、契約、値、版、最初に見た時刻、止めた機能の表は「ずれ N 件の中身」で折りたたむ。
 * 表の下に記録の保存先と「報告用に写す」を置く。設定の互換の節が使う。
 * 開いているかどうかは画面の中だけの見え方なので、details に任せて Mediator には置かない。
 * 中身が到着する前（rows が null）は何も出さない。
 */
export function CompatDrifts(props: { c: CompatProps }) {
  const c = props.c;
  const t = useT();
  if (c.state !== 'drift' || c.rows === null) return null;
  return (
    <>
      {c.stops && c.stops.length > 0 && (
        <ul className="cp-stops" aria-label={t('compat.section.stopsAria')}>
          {c.stops.map((s) => <li key={s}>{s}</li>)}
        </ul>
      )}
      <details className="cp-more">
        <summary><Icon name="chevron" />{t('compat.section.moreSummary', { n: c.count })}</summary>
        <div className="cp-more-body">
          <table className="cp-tab">
            <colgroup><col className="c-k" /><col /><col className="c-v" /><col className="c-t" /><col className="c-f" /></colgroup>
            <thead><tr><th>{t('compat.section.colContract')}</th><th>{t('compat.section.colValue')}</th><th>{t('compat.section.colVersion')}</th><th>{t('compat.section.colFirstSeen')}</th><th>{t('compat.section.colStop')}</th></tr></thead>
            <tbody>
              {c.rows.map((r) => (
                <tr key={r.key}>
                  <td>{r.contract}</td>
                  <td><code>{r.value}</code></td>
                  <td className="cp-n">{r.version}</td>
                  <td className="cp-n">{r.firstSeen}</td>
                  <td>{r.stop ?? <span className="faint">{t('compat.table.none')}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="cp-foot">
            <span className="faint">{t('compat.section.recordBefore')}<code>~/.agent-hangar/compat.json</code>{t('compat.section.recordAfter')}</span>
            {c.report && <CopyButton text={c.report} ariaLabel={t('compat.section.copyReport')} label={t('compat.section.copyReport')} />}
          </div>
        </div>
      </details>
    </>
  );
}

/** 見出しの右端のラベルの調子。未確認の版は止めていないので、印の無い灰色にする。 */
const BADGE_TONE: Record<CompatState, 'ok' | 'info' | 'warn'> = { ok: 'ok', unverified: 'info', drift: 'warn' };

/**
 * 設定の「連携」の群の先頭の節（C2）。
 * MCP と statusline の節と同じく、見出しと右端のラベルで状態を言い、本文にこの PC の版と確かめた版を出す。
 * 未確認の版は版の並びに止めていないことを添え、ずれは前置きの下に止めた機能と折りたたんだ細目（CompatDrifts）を出す。
 * 準備の確かめが到着する前は「確かめています」と出す。
 */
export function CompatSection(props: { compat: CompatProps | null }) {
  const c = props.compat;
  const t = useT();
  return (
    <section className="cp-sec" id="settings-compat">
      <h3 className="h2">
        {t('compat.section.title')}
        <InfoTip label={t('compat.section.title')}>{t('compat.section.leadBefore')}<code>~/.claude</code>{t('compat.section.leadAfter')}</InfoTip>
        {c && (
          <span className="badge" data-tone={BADGE_TONE[c.state]}>
            {c.state === 'ok' && <Icon name="check" />}
            {c.state === 'drift' && <Icon name="alert" />}
            {c.badge}
          </span>
        )}
        {/* ずれはその場で直せない（hangar の更新か Claude Code の版の戻しが要る）。報告の文（中身が到着する前はラベルと前置き）を入れてエージェントに調べさせる。 */}
        {c?.state === 'drift' && <InvestigateButton ctx={{ op: 'compat', agent: 'claude-code', message: c.report ?? [c.badge, c.lead].filter(Boolean).join('\n') }} />}
      </h3>
      {c === null ? <div className="faint" style={{ marginTop: 4 }}>{t('compat.section.checking')}</div> : (
        <div className="cp-vers">
          <span>{t('compat.section.installed')} <code>{c.localVersion}</code></span>
          <span>{t('compat.section.verified')} <code>{c.verifiedVersion}</code></span>
          {c.state === 'unverified' && c.lead && <span className="faint">{c.lead}</span>}
        </div>
      )}
      {c !== null && c.state === 'drift' && (
        <>
          {c.lead && <div className="cp-lead">{t('compat.section.sentence', { text: c.lead })}</div>}
          <CompatDrifts c={c} />
        </>
      )}
    </section>
  );
}
