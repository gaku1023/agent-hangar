import { useEffect, useState } from 'react';
import { CONFIG_BUNDLE_MIN_WORKER_COMPAT } from '@agent-hangar/shared';
import { useEmit } from '../action/chain.tsx';
import type { ConfigSyncSectionProps } from '../presenters/configSync.ts';
import { ConfigGroup, Reveal } from './ConfigSyncParts.tsx';
import { ConfigInbox } from './ConfigInbox.tsx';
import { ConfigKindsList } from './ConfigKindsList.tsx';
import { InvestigateButton } from './InvestigateButton.tsx';
import { CommandLine } from './primitives/CommandLine.tsx';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { SetRow } from './primitives/SetRow.tsx';
import { revealWithin } from './primitives/revealWithin.ts';
import { Switch } from './primitives/Switch.tsx';

/**
 * 設定の「クラウド同期」の節の中の、Claude Code の設定の同期（作り直した実装。段 4 の PR 17）。
 * 送るものと適用の中身はダイアログで見せる（ConfigSyncDialog）。ここは常設の行だけを持つ。
 *
 * - 有効にする：入れるときは、送るものの一覧を見せて承認を取る。切るのはその場で保存する。
 * - 到着している変更、承認待ち、競合：押すとそれぞれのダイアログを開く。
 * - 種類ごとの行と到着したもの：ConfigKindsList と ConfigInbox（自動で走るコードを自動にするときだけ、行の下に注意のバナーを開く）。
 * - 送らなかった項目：件数が 0 でも行を残し、開くと理由と「それでも送る」を出す（e2）。
 * - バックアップ：書き込みの前の世代。戻す操作は Rust 側のネイティブの確認を経る（Rust 側が無ければコマンドを案内する）。
 */
export function ConfigSyncSection(props: { cfg: ConfigSyncSectionProps; cloudOff: boolean }) {
  const t = useT();
  const emit = useEmit();
  const c = props.cfg;
  const [unsentOpen, setUnsentOpen] = useState(c.focusUnsent);
  // 「それでも送る」の確認を出している行（3a）。
  const [sendAsk, setSendAsk] = useState<string | null>(null);
  // ベルの一覧の行から来たときは、送らなかった項目の行を開いて、見える所へ移る。行は節が揃ってから出るので、出たときにも見直す。
  const unsentAll = c.unsent.count + c.unsent.unknown;
  const showUnsent = c.enabled && !props.cloudOff && !c.needsCloud && unsentAll > 0;
  useEffect(() => {
    if (!c.focusUnsent || !showUnsent) return;
    setUnsentOpen(true);
    // scrollIntoView は WebKit で外箱まで動かすので、ページをスクロールする枠の中だけを動かす。
    const row = document.getElementById('settings-config-unsent');
    const box = row?.closest<HTMLElement>('.main');
    if (row && box) revealWithin(box, row);
  }, [c.focusUnsent, showUnsent]);
  const [backupsOpen, setBackupsOpen] = useState(false);
  const [heldOpen, setHeldOpen] = useState(false);
  const off = props.cloudOff || c.needsCloud;
  const on = c.enabled && !off;

  const toggle = (next: boolean) => {
    if (next) emit({ type: 'configSync.open', part: 'send' });
    else emit({ type: 'settings.update', patch: { configBundleSync: false } });
  };

  return (
    <section aria-labelledby="settings-config-h">
      <h3 className="h2" id="settings-config-h">{t('settings.cloud.config.title')}</h3>
      {/* 何を同期するかは ⓘ に折りたたむ。行には、使えない理由と、最後に送った時刻だけを出す。 */}
      <SetRow title={t('settings.cloud.config.enable')} info={t('configTargetsUi.sync.info')}
        desc={off ? t('settings.cloud.config.needsCloud') : on ? (
          <div className="cfg-line">
            {c.lastSent !== null ? t('configSyncUi.section.lastSent', { time: c.lastSent }) : t('configSyncUi.section.notSentYet')}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => emit({ type: 'configSync.open', part: 'send' })}>{t('configSyncUi.section.showOutgoing')}</button>
          </div>
        ) : undefined}
        control={<Switch label={t('settings.cloud.config.enable')} checked={on} disabled={off} onChange={toggle} />}
        below={on && c.workerPending ? (
          <div className="cfg-strip" data-tone="warn" role="status">
            <Icon name="alert" />
            <span><b>{t('configSyncUi.worker.title')}</b>{' '}{t('configSyncUi.worker.body')}</span>
            <span className="strip-acts"><InvestigateButton ctx={{ op: 'workerOutdated', message: `${t('configSyncUi.worker.title')} ${t('configSyncUi.worker.body')}`, worker: { feature: 'config', need: CONFIG_BUNDLE_MIN_WORKER_COMPAT } }} /></span>
          </div>
        ) : undefined} />
      {/* 種類ごとの行（C 性質ごと）と、右の「届いたもの」。親を切ると折りたたむ。 */}
      <Reveal open={on}>
        <div className="cfg-cols">
          <ConfigKindsList kinds={c.kinds} />
          <ConfigInbox inbox={c.inbox} />
        </div>
      </Reveal>
      {on && (
        <>
          {c.order && (
            <SetRow title={t('configSyncUi.order.title')}
              desc={t('configSyncUi.order.desc', { n: c.order.count, when: c.order.when })}
              control={(
                <>
                  <button type="button" className="btn btn-sm" onClick={() => emit({ type: 'configSync.order.cancel' })}>{t('configSyncUi.order.cancel')}</button>
                  {c.native && <button type="button" className="btn btn-sm btn-primary" onClick={() => emit({ type: 'configSync.order.apply' })}>{t('configSyncUi.word.apply')}</button>}
                </>
              )}
              below={c.native ? undefined : (
                <>
                  <div className="set-row-d">{t('configSyncUi.order.terminal')}</div>
                  <CommandLine command={c.order.command} />
                </>
              )} />
          )}
          <SetRow title={t('configSyncUi.incoming.title')}
            desc={c.incoming.count === 0 ? t('configSyncUi.incoming.none')
              : c.incoming.from ? t('configSyncUi.incoming.from', { n: c.incoming.count, from: c.incoming.from }) : t('configSyncUi.word.count', { n: c.incoming.count })}
            control={<button type="button" className="btn btn-sm btn-primary" disabled={c.incoming.count === 0} onClick={() => emit({ type: 'configSync.open', part: 'review' })}>{t('configSyncUi.incoming.review')}</button>}
            below={c.held.count > 0 ? (
              <>
                <button type="button" className="btn-link cfg-held-link" aria-expanded={heldOpen} onClick={() => setHeldOpen(!heldOpen)}>{t('configSyncUi.held.link', { n: c.held.count })}</button>
                <Reveal open={heldOpen}>
                  <ul className="cfg-list cfg-held" aria-label={t('configSyncUi.held.link', { n: c.held.count })}>
                    {c.held.rows.map((r) => (
                      <li key={r.id} className="cfg-it">
                        <span className="cfg-k mono" title={r.label}>{r.label}</span>
                        <span>{r.count !== null ? t('configSyncUi.word.count', { n: r.count }) : null}</span>
                        <span className="cfg-r"><span className="cfg-side">{r.reason}</span></span>
                      </li>
                    ))}
                  </ul>
                </Reveal>
              </>
            ) : undefined} />
          {/* 送らなかった項目は、0 件でも行を残す（e2）。送った直後の知らせはベルの一覧に入る（段 4 の PR 19）。 */}
          <SetRow id="settings-config-unsent" title={t('configSyncUi.unsent.title', { n: unsentAll })} info={t('configSyncUi.unsent.desc')}
            control={<button type="button" className="btn btn-sm" aria-expanded={unsentOpen && unsentAll > 0} disabled={unsentAll === 0} onClick={() => setUnsentOpen(!unsentOpen)}>{unsentOpen && unsentAll > 0 ? t('configSyncUi.word.fold') : t('configSyncUi.word.show')}</button>}
            below={(
              <Reveal open={unsentOpen && unsentAll > 0}>
                <div className="cfg-unsent">
                  {c.unsent.rows.length === 0 && <div className="faint">{t('settings.common.loading')}</div>}
                  {/* 理由ごとの群（3A）。「それでも送る」は行の下で確かめてから送る（3a）。 */}
                  {c.unsent.groups.map((g) => (
                    <ConfigGroup key={g.id} group={g}
                      renderAction={(r) => (r.sendId !== null && sendAsk !== r.sendId ? <button type="button" className="btn btn-sm" aria-label={t('configSyncUi.unsent.sendAnyway.label', { name: r.label })} onClick={() => setSendAsk(r.sendId)}>{t('configSyncUi.unsent.sendAnyway')}</button> : null)}
                      renderBelow={(r) => (r.sendId === null ? undefined : (
                        <Reveal open={sendAsk === r.sendId}>
                          <div className="cfg-strip" data-tone="danger" role="group" aria-label={t('configTargetsUi.unsent.anyway.title')}>
                            <Icon name="alert" />
                            <span><b>{t('configTargetsUi.unsent.anyway.title')}</b>{' '}{t('configTargetsUi.unsent.anyway.body')}</span>
                            <span className="spacer" />
                            <span className="cfg-strip-acts">
                              <button type="button" className="btn btn-sm" onClick={() => setSendAsk(null)}>{t('common.button.cancel')}</button>
                              <button type="button" className="btn btn-sm btn-primary" onClick={() => { setSendAsk(null); emit({ type: 'configSync.unsent.send', id: r.sendId! }); }}>{t('configTargetsUi.unsent.anyway.ok')}</button>
                            </span>
                          </div>
                        </Reveal>
                      ))} />
                  ))}
                </div>
              </Reveal>
            )} />
          <SetRow title={t('configSyncUi.backups.title', { n: c.backups.count })} desc={t('configSyncUi.backups.desc')}
            control={<button type="button" className="btn btn-sm" aria-expanded={backupsOpen && c.backups.count > 0} disabled={c.backups.count === 0} onClick={() => setBackupsOpen(!backupsOpen)}>{backupsOpen && c.backups.count > 0 ? t('configSyncUi.word.fold') : t('configSyncUi.word.show')}</button>}
            below={backupsOpen && c.backups.count > 0 ? (
              <div className="cfg-list">
                {c.backups.rows.length === 0 && <div className="faint">{t('settings.common.loading')}</div>}
                {c.backups.rows.map((g) => (
                  <div key={`${g.target}/${g.name}`} className="cfg-it cfg-gen">
                    <span className="cfg-k mono">{g.when}</span>
                    <span className="cfg-r"><span className="cfg-act" data-a="kind">{g.targetLabel}</span></span>
                    <span className="cfg-r">
                      <span className="cfg-side">{g.files}</span>
                      {c.native
                        ? <button type="button" className="btn btn-sm" aria-label={t('configSyncUi.backups.restore.label', { when: g.when })} onClick={() => emit({ type: 'configSync.restore', name: g.name, target: g.target })}>{t('configSyncUi.backups.restore')}</button>
                        : <CommandLine command={g.command} />}
                    </span>
                  </div>
                ))}
                {!c.native && <div className="set-row-d">{t('configSyncUi.backups.terminal')}</div>}
              </div>
            ) : undefined} />
        </>
      )}
    </section>
  );
}
