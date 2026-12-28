import { formatRoute, SCHEDULE_MAX_EVERY_MINUTES, SCHEDULE_MIN_EVERY_MINUTES, SCHEDULE_PROMPT_MAX, type ScheduleInput, type ScheduleSpec, type ScheduleTarget, type UiAction } from '@agent-hangar/shared';
import { useEffect, useRef, useState } from 'react';
import { useEmit } from '../action/chain.tsx';
import type { ScheduleLink, ScheduleMonthRow, ScheduleRow, SchedulesProps } from '../presenters/schedules.ts';
import { EventBindingForm } from './EventBindingForm.tsx';
import { EventList } from './EventRows.tsx';
import { PageHeading } from './PageHeading.tsx';
import { useFlip } from './primitives/flip.ts';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { collapseOut } from './primitives/motionKit.ts';
import { Segmented } from './primitives/Segmented.tsx';
import { Grow, RunDots, RunList } from './schedulesParts.tsx';
import { scheduleTargetOf, useLaunchChoice, type LaunchBuilt } from './useLaunchChoice.tsx';

/** 月曜を頭にした曜日の並び。値は Date.getDay()。 */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const localTime = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** 送り先が新しい会話のときの起動の項目（プロジェクト、エージェント、モデルなど）は、useLaunchChoice が持つ。 */
type Draft = {
  prompt: string; kind: ScheduleSpec['kind']; days: number[]; time: string; minutes: string; date: string;
  dest: ScheduleTarget['kind']; sessionId: string;
};

function draftOf(props: SchedulesProps, row: ScheduleRow | null): Draft {
  const tomorrow = Date.now() + 86_400_000;
  const base: Draft = {
    prompt: '', kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00', minutes: '30', date: localDate(tomorrow),
    dest: 'new', sessionId: props.sessions[0]?.id ?? '',
  };
  if (!row) return base;
  const s = row.spec;
  const t = row.target;
  return {
    ...base, prompt: row.prompt, kind: s.kind,
    ...(s.kind === 'weekly' ? { days: s.days, time: s.time } : {}),
    ...(s.kind === 'every' ? { minutes: String(s.minutes) } : {}),
    ...(s.kind === 'once' ? { date: localDate(s.at), time: localTime(s.at) } : {}),
    dest: t.kind,
    ...(t.kind === 'session' ? { sessionId: t.sessionId } : {}),
  };
}

/** 入力から送る形を組む。足りなければ null で、作成のボタンが押せない。new は新しい会話のチップから組んだ起動の項目で、送り先が既存の会話のときは null。 */
function inputOf(d: Draft, built: LaunchBuilt | null, blocked: boolean): ScheduleInput | null {
  if (!d.prompt.trim() || d.prompt.length > SCHEDULE_PROMPT_MAX) return null;
  let spec: ScheduleSpec;
  if (d.kind === 'weekly') {
    if (d.days.length === 0 || !d.time) return null;
    spec = { kind: 'weekly', days: d.days, time: d.time };
  } else if (d.kind === 'every') {
    const minutes = Number(d.minutes);
    if (!Number.isInteger(minutes) || minutes < SCHEDULE_MIN_EVERY_MINUTES || minutes > SCHEDULE_MAX_EVERY_MINUTES) return null;
    spec = { kind: 'every', minutes };
  } else {
    const at = new Date(`${d.date}T${d.time}`).getTime();
    if (!Number.isFinite(at) || at <= Date.now()) return null;
    spec = { kind: 'once', at };
  }
  if (d.dest === 'new') {
    // フォルダを選んだときは、保存の後にプロジェクトを登録する（mediator）。そのとき target の projectId は空で、登録した id に差し替わる。
    if (!built || blocked || !(built.params.scratch || built.params.projectId || built.place)) return null;
    return { prompt: d.prompt, spec, target: scheduleTargetOf(built.params) };
  }
  return d.sessionId ? { prompt: d.prompt, spec, target: { kind: 'session', sessionId: d.sessionId } } : null;
}

function ScheduleForm(props: SchedulesProps & { row: ScheduleRow | null; onClose: () => void }) {
  const emit = useEmit();
  const t = useT();
  const [d, setD] = useState<Draft>(() => draftOf(props, props.row));
  const set = (p: Partial<Draft>) => setD((cur) => ({ ...cur, ...p }));
  // 新しい会話のチップは新しいセッションのダイアログと同じ部品で、前回値と下書きは持ち込まない。作るときは、最初のプロジェクト（無ければクイックセッション）を選んでおく。
  const saved = props.row?.target.kind === 'new' ? props.row.target : null;
  const first = props.launch.projects.find((p) => p.status !== 'archived')?.id ?? null;
  const lc = useLaunchChoice({ data: props.launch, projectId: first, scratch: first === null, schedule: { target: saved } });
  const built = d.dest === 'new' ? lc.build() : null;
  const input = inputOf(d, built, lc.blocked);
  const bypass = d.dest === 'new' && lc.bypass;
  const save = () => {
    if (!input) return;
    const place = built?.place ? { place: built.place } : {};
    emit(props.row ? { type: 'schedule.update', id: props.row.id, patch: input, ...place } : { type: 'schedule.create', input, ...place });
    props.onClose();
  };
  return (
    <div className="sch-form">
      <textarea className="input sch-prompt" autoFocus aria-label={t('schedules.form.prompt')} placeholder={t('schedules.form.prompt')} value={d.prompt} onChange={(e) => set({ prompt: e.target.value })} />
      <Segmented label={t('schedules.form.kind')} value={d.kind} onChange={(v) => set({ kind: v as Draft['kind'] })}
        options={[{ value: 'weekly', label: t('schedules.form.kind.weekly') }, { value: 'every', label: t('schedules.form.kind.every') }, { value: 'once', label: t('schedules.form.kind.once') }]} />
      <div className="sch-line" key={d.kind}>
        {d.kind === 'weekly' && (
          <>
            <div className="sch-days">
              {WEEK.map((day) => {
                const on = d.days.includes(day);
                return <button key={day} type="button" className="sch-day" aria-pressed={on} onClick={() => set({ days: on ? d.days.filter((x) => x !== day) : [...d.days, day] })}>{t(`schedules.day.d${day}` as 'schedules.day.d0')}</button>;
              })}
            </div>
            <input className="input" type="time" aria-label={t('schedules.form.time')} value={d.time} onChange={(e) => set({ time: e.target.value })} />
          </>
        )}
        {d.kind === 'every' && <><input className="input sch-minutes" type="number" min={SCHEDULE_MIN_EVERY_MINUTES} max={SCHEDULE_MAX_EVERY_MINUTES} aria-label={t('schedules.form.minutes')} value={d.minutes} onChange={(e) => set({ minutes: e.target.value })} /><span>{t('schedules.form.minutes')}</span></>}
        {d.kind === 'once' && (
          <>
            <input className="input" type="date" aria-label={t('schedules.form.date')} value={d.date} onChange={(e) => set({ date: e.target.value })} />
            <input className="input" type="time" aria-label={t('schedules.form.time')} value={d.time} onChange={(e) => set({ time: e.target.value })} />
          </>
        )}
      </div>
      <Segmented label={t('schedules.form.dest')} value={d.dest} onChange={(v) => set({ dest: v as Draft['dest'] })}
        options={[{ value: 'new', label: t('schedules.form.dest.new') }, { value: 'session', label: t('schedules.form.dest.session') }]} />
      {/* 送り先の切り替えで、チップの列と会話の選択を高さで開け閉めする。チップの値は開け閉めで失わない（useLaunchChoice が親で持つ）。 */}
      <Grow open={d.dest === 'new'}>{() => <div className="sch-launch">{lc.chips}{lc.notes}</div>}</Grow>
      <Grow open={d.dest === 'session'}>
        {() => <div className="sch-line"><select className="input sch-session" aria-label={t('schedules.form.session')} value={d.sessionId} onChange={(e) => set({ sessionId: e.target.value })}>{props.sessions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>}
      </Grow>
      <div className="sch-foot">
        <button type="button" className="btn btn-ghost" onClick={props.onClose}>{t('common.button.cancel')}</button>
        <button type="button" className={`btn ${bypass ? 'btn-danger-fill' : 'btn-primary'}`} disabled={!input} onClick={save}>{t(bypass ? (props.row ? 'schedules.form.saveBypass' : 'schedules.form.createBypass') : props.row ? 'schedules.form.save' : 'schedules.form.create')}</button>
      </div>
    </div>
  );
}

function SessionLink(props: { to: ScheduleLink }) {
  const emit = useEmit();
  const to = { name: 'session' as const, id: props.to.id };
  return <a href={formatRoute(to)} onClick={(e) => { e.preventDefault(); e.stopPropagation(); emit({ type: 'nav.go', to }); }}>{props.to.title}</a>;
}

/** 作った会話から送り先へ。矢印だけで向きを示し、ラベルは付けない。 */
function RouteLine({ route }: { route: ScheduleRow['route'] }) {
  if (route.back) return <span className="sch-route">↩ <SessionLink to={route.back} /></span>;
  if (!route.from && !route.to) return null;
  return <span className="sch-route">{route.from && <SessionLink to={route.from} />}{route.to && <> → {typeof route.to === 'string' ? route.to : <SessionLink to={route.to} />}</>}</span>;
}

type RowProps = SchedulesProps & { row: ScheduleRow; open: boolean; onOpen: (id: string | null) => void; rowRef?: (el: HTMLElement | null) => void };

/**
 * 行の外枠と、開いた中身（指示の全文、起動の設定、履歴、操作）。頭の並びは置き場所ごとに違うので head で受ける。
 * leave は、畳んでから知らせる（確認済みにする、削除）。
 */
function RowShell(props: RowProps & { kind: 'live' | 'undelivered' | 'ended'; off?: boolean; head: (leave: (a: UiAction) => void) => React.ReactNode }) {
  const emit = useEmit();
  const t = useT();
  const r = props.row;
  const [editing, setEditing] = useState(false);
  const [askDelete, setAskDelete] = useState(false);
  const [gone, setGone] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => { if (!props.open) { setEditing(false); setAskDelete(false); } }, [props.open]);
  const leave = (a: UiAction) => {
    setGone(true);
    const el = box.current;
    void (el ? collapseOut(el) : Promise.resolve()).then(() => emit(a));
  };
  return (
    <div className="sch-row" data-kind={props.kind} data-off={props.off ? 'true' : undefined} data-open={props.open ? 'true' : undefined} data-gone={gone ? 'true' : undefined} ref={(el) => { box.current = el; props.rowRef?.(el); }}>
      <div className="sch-head" onClick={() => props.onOpen(props.open ? null : r.id)}>{props.head(leave)}</div>
      <Grow open={props.open}>
        {() => editing
          ? <ScheduleForm {...props} row={r} onClose={() => setEditing(false)} />
          : (
            <div className="sch-detail">
              {r.chips.length > 0 && (
                <div className="sch-chips">
                  {r.chips.map((c) => <span key={c.name} className="set-chip sch-chip" data-tone={c.danger ? 'danger' : 'default'}><span className="set-chip-name">{c.name}</span><span className="set-chip-value">{c.value}</span>{c.suffix && <span className="wt-suffix" aria-hidden="true">{c.suffix}</span>}</span>)}
                </div>
              )}
              <div className="sch-full">{r.prompt}</div>
              <RunList runs={r.runs} />
              <div className="sch-acts">
                <button type="button" className="btn" onClick={() => emit({ type: 'schedule.run', id: r.id })}>{t('schedules.action.run')}</button>
                <button type="button" className="btn btn-ghost" onClick={() => setEditing(true)}>{t('schedules.action.edit')}</button>
                <span className="spacer" />
                {askDelete
                  ? <><button type="button" className="btn btn-ghost" onClick={() => setAskDelete(false)}>{t('common.button.cancel')}</button><button type="button" className="btn btn-danger-fill" onClick={() => leave({ type: 'schedule.delete', id: r.id })}>{t('schedules.action.deleteConfirm')}</button></>
                  : <button type="button" className="btn btn-ghost btn-danger" onClick={() => setAskDelete(true)}>{t('schedules.action.delete')}</button>}
              </div>
            </div>
          )}
      </Grow>
    </div>
  );
}

const RowTime = ({ at }: { at: ScheduleRow['at'] }) => <span className="sch-at num">{at && <><b>{at.day}</b><span>{at.time}</span></>}</span>;

/** これから動く予定と、停止中の予定の行。 */
function ScheduleRowView(props: RowProps & { onPause?: (row: ScheduleRow) => void }) {
  const emit = useEmit();
  const t = useT();
  const r = props.row;
  const live = r.enabled || r.runs[0]?.result === 'running';
  return (
    <RowShell {...props} kind="live" off={!live} head={() => (
      <>
        <RowTime at={r.at} />
        <span className="sch-main">
          <button type="button" className="sch-title" aria-expanded={props.open}>{r.prompt}</button>
          <RouteLine route={r.route} />
        </span>
        {/* 1 回だけの予定の時刻は左に出ているので、繰り返すものだけに出す。 */}
        <span className="sch-when">{r.spec.kind !== 'once' && r.when}</span>
        <RunDots runs={r.runs} />
        <button type="button" className="switch" role="switch" aria-checked={r.enabled} disabled={r.spent && !r.enabled} aria-label={t(r.enabled ? 'schedules.action.pause' : 'schedules.action.resume')}
          onClick={(e) => { e.stopPropagation(); if (r.enabled) props.onPause?.(r); emit({ type: 'schedule.update', id: r.id, patch: { enabled: !r.enabled } }); }} />
      </>
    )} />
  );
}

/** collapseOut が残した畳んだ形を外す。 */
const uncollapse = (el: HTMLElement | null) => el?.getAnimations?.().forEach((a) => a.cancel());

/** 先に出す件数。残りは押して開く。 */
const UNDELIVERED_SHOWN = 3;

/** 届かなかった予定。確認済みにするか、流し直すまで先頭に残る。 */
function UndeliveredSheet(props: SchedulesProps & { open: string | null; onOpen: (id: string | null) => void }) {
  const emit = useEmit();
  const t = useT();
  const [all, setAll] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const list = props.undelivered;
  // 畳んだ後に行が残っていれば（送れなかった、新しく増えた）、畳んだ形を外して見せる。
  const ids = list.map((r) => r.id).join();
  useEffect(() => { uncollapse(box.current); }, [ids]);
  const rest = list.slice(UNDELIVERED_SHOWN);
  const rowOf = (r: ScheduleRow) => (
    <RowShell key={r.id} {...props} row={r} open={props.open === r.id} kind="undelivered" head={(leave) => (
      <>
        <RowTime at={r.at} />
        <span className="sch-main">
          <button type="button" className="sch-title" aria-expanded={props.open === r.id}>{r.prompt}</button>
          <span className="sch-reason">{r.reason}</span>
          <RouteLine route={r.route} />
        </span>
        <span className="sch-acts">
          <button type="button" className="btn" onClick={(e) => { e.stopPropagation(); emit({ type: 'schedule.run', id: r.id }); }}>{t('schedules.action.run')}</button>
          <button type="button" className="btn btn-ghost btn-icon" aria-label={t('schedules.undelivered.confirm')} title={t('schedules.undelivered.confirm')}
            onClick={(e) => { e.stopPropagation(); leave({ type: 'schedule.confirm', ids: [r.id] }); }}><Icon name="check" /></button>
        </span>
      </>
    )} />
  );
  return (
    <div className="sch-list sch-undelivered" ref={box}>
      {list.slice(0, UNDELIVERED_SHOWN).map(rowOf)}
      <Grow open={all && rest.length > 0}>{() => rest.map(rowOf)}</Grow>
      {list.length > 1 && (
        <div className="sch-more">
          {!all && rest.length > 0 && <button type="button" className="btn btn-ghost" onClick={() => setAll(true)}>{t('schedules.undelivered.more', { n: rest.length })}</button>}
          <span className="spacer" />
          <button type="button" className="btn btn-ghost" onClick={() => {
            const ids = list.map((r) => r.id);
            void (box.current ? collapseOut(box.current) : Promise.resolve()).then(() => emit({ type: 'schedule.confirm', ids }));
          }}><Icon name="check" />{t('schedules.undelivered.confirmAll')}</button>
        </div>
      )}
    </div>
  );
}

function FoldHead(props: { open: boolean; onToggle: () => void; label: string; count: number }) {
  return (
    <button type="button" className="sch-fold" aria-expanded={props.open} onClick={props.onToggle}>
      <Icon name="chevron" /><span>{props.label}</span><span className="sch-count num">{props.count}</span>
    </button>
  );
}

function StoppedSheet(props: SchedulesProps & { rows: ScheduleRow[]; open: string | null; onOpen: (id: string | null) => void }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  return (
    <div className="sch-list">
      <FoldHead open={shown} onToggle={() => setShown(!shown)} label={t('schedules.stopped.title')} count={props.rows.length} />
      <Grow open={shown}>{() => props.rows.map((r) => <ScheduleRowView key={r.id} {...props} row={r} open={props.open === r.id} />)}</Grow>
    </div>
  );
}

/** 終わった予定のひと月。開いたときに読み、読めてから開く。 */
function EndedMonth(props: SchedulesProps & { month: ScheduleMonthRow; shown: boolean; onToggle: () => void; open: string | null; onOpen: (id: string | null) => void }) {
  const emit = useEmit();
  const t = useT();
  const { month, shown } = props;
  const [ask, setAsk] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  // 件数が変わったら（確認済みにした、1 件消した）、開いている月を読み直す。
  useEffect(() => { if (shown) emit({ type: 'schedule.loadEnded', month: month.month }); else setAsk(false); }, [shown, month.month, month.count, emit]);
  useEffect(() => { uncollapse(box.current); }, [month.count]);
  const rows = month.rows;
  return (
    <div className="sch-month" ref={box}>
      <FoldHead open={shown} onToggle={props.onToggle} label={month.label} count={month.count} />
      <Grow open={shown && rows !== null}>
        {() => (
          <>
            <div className="sch-month-rows">
              {(rows ?? []).map((r) => {
                const last = r.runs[0];
                const to = last?.sessionId && last.title ? { id: last.sessionId, title: last.title } : r.route.back ?? r.route.from;
                return (
                  <RowShell key={r.id} {...props} row={r} open={props.open === r.id} kind="ended" head={() => (
                    <>
                      <span className="sch-at num">{r.at && `${r.at.day} ${r.at.time}`}</span>
                      {last ? <i className="sch-dot" data-result={last.result} role="img" aria-label={last.label} title={last.label} /> : <i />}
                      <button type="button" className="sch-title" aria-expanded={props.open === r.id}>{r.prompt}</button>
                      <span className="sch-route">{to && <SessionLink to={to} />}</span>
                    </>
                  )} />
                );
              })}
            </div>
            <div className="sch-more">
              <span className="spacer" />
              {ask
                ? <><button type="button" className="btn btn-ghost" onClick={() => setAsk(false)}>{t('common.button.cancel')}</button><button type="button" className="btn btn-danger-fill" onClick={() => {
                  const ids = (rows ?? []).map((r) => r.id);
                  void (box.current ? collapseOut(box.current) : Promise.resolve()).then(() => emit({ type: 'schedule.deleteEnded', ids }));
                }}>{t('schedules.ended.deleteConfirm', { n: rows?.length ?? 0 })}</button></>
                : <button type="button" className="btn btn-ghost btn-danger" onClick={() => setAsk(true)}>{t('schedules.ended.deleteAll')}</button>}
            </div>
          </>
        )}
      </Grow>
    </div>
  );
}

/** 終わった予定。開くと、いちばん新しい月も開く。 */
function EndedSheet(props: SchedulesProps & { open: string | null; onOpen: (id: string | null) => void }) {
  const t = useT();
  const [shown, setShown] = useState(false);
  const [months, setMonths] = useState<readonly string[]>([]);
  const toggle = () => { setShown(!shown); setMonths(shown ? [] : [props.ended[0]!.month]); };
  return (
    <div className="sch-list">
      <FoldHead open={shown} onToggle={toggle} label={t('schedules.ended.title')} count={props.ended.reduce((n, m) => n + m.count, 0)} />
      <Grow open={shown}>
        {() => props.ended.map((m) => <EndedMonth key={m.month} {...props} month={m} shown={months.includes(m.month)} onToggle={() => setMonths(months.includes(m.month) ? months.filter((x) => x !== m.month) : [...months, m.month])} />)}
      </Grow>
    </div>
  );
}

/**
 * イベントを読み直す間隔。
 * サーバに押し出す道が無いので、画面を開いている間だけ、この間隔で読む。
 */
const EVENTS_POLL_MS = 15_000;
const KINDS = ['time', 'github', 'hook'] as const;
type Kind = (typeof KINDS)[number];

/**
 * 作成の入口。
 * イベントが使えるときは、先に種類のカード（時刻、GitHub、webhook）を選ぶ。
 * 時刻は今までの予定のフォームのまま。
 */
function CreateFlow(props: SchedulesProps & { onClose: () => void }) {
  const t = useT();
  const [kind, setKind] = useState<Kind>('time');
  if (!props.events) return <ScheduleForm {...props} row={null} onClose={props.onClose} />;
  return (
    <div className="sch-create">
      <div className="sch-kinds" role="radiogroup" aria-label={t('schedules.action.new')}>
        {KINDS.map((k) => (
          <button key={k} type="button" role="radio" className="sch-kind" aria-checked={kind === k} onClick={() => setKind(k)}>
            {k !== 'time' && <Icon name="bolt" />}<span>{t(`schedules.event.kind.${k}` as 'schedules.event.kind.time')}</span>
          </button>
        ))}
      </div>
      {kind === 'time' ? <ScheduleForm {...props} row={null} onClose={props.onClose} /> : <EventBindingForm key={kind} {...props} kind={kind} onClose={props.onClose} />}
    </div>
  );
}

/** 予定の画面（#549）。1 列で、行を押すとその場で開く。作成は一覧の頭に垂れて開く。入力は送るまで外へ出ないので、ここに持つ。 */
export function SchedulesScreen(props: SchedulesProps) {
  const t = useT();
  const emit = useEmit();
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // この画面で停止した予定は、画面を離れるまで元の場所に薄く残す。押し間違えても、すぐ戻せるようにするためである。
  const [pausedHere, setPausedHere] = useState<ReadonlyMap<string, number>>(new Map());
  const held = props.stopped.filter((r) => pausedHere.has(r.id));
  const stopped = props.stopped.filter((r) => !pausedHere.has(r.id));
  const orderOf = (r: ScheduleRow) => (r.runs[0]?.result === 'running' ? 0 : r.nextAt ?? pausedHere.get(r.id) ?? 0);
  const upcoming = held.length === 0 ? props.upcoming : [...props.upcoming, ...held].sort((a, b) => orderOf(a) - orderOf(b));
  const flip = useFlip(upcoming.map((r) => r.id));
  const ev = props.events;
  // イベントは開いたときに読み、開いている間は一定の間隔で読み直す。
  // 使えない PC では読みに行かない。
  const available = ev !== null;
  useEffect(() => {
    if (!available) return;
    emit({ type: 'events.load' });
    const id = setInterval(() => emit({ type: 'events.load' }), EVENTS_POLL_MS);
    return () => clearInterval(id);
  }, [available, emit]);
  const eventCount = ev ? ev.drafts.length + ev.claims.length + ev.rows.length : 0;
  // 節は、行か失敗の一文があるときだけ出す。
  // 時刻の見出しは、イベントの節と並ぶときだけ出す。
  const showEvents = ev !== null && (eventCount > 0 || ev.error !== null);
  // イベントの節が出るとき（行か失敗の一文があるとき）は、空の案内で隠さない。
  // 予定も行も無いまま読み込みが失敗した一文を出すため。
  const none = props.undelivered.length + props.upcoming.length + props.stopped.length + props.ended.length === 0;
  const empty = none && eventCount === 0 && !showEvents;
  return (
    <div className="screen schedules-screen">
      <PageHeading title={t('schedules.heading.title')}>
        <span className="spacer" />
        <button type="button" className="btn btn-primary" onClick={() => { setCreating(true); setOpen(null); }}><Icon name="add" /><span className="btn-label">{t('schedules.action.new')}</span></button>
      </PageHeading>
      {empty && !creating && <div className="empty">{t('schedules.list.empty')}</div>}
      {props.undelivered.length > 0 && <UndeliveredSheet {...props} open={open} onOpen={setOpen} />}
      {(creating || upcoming.length > 0 || showEvents) && (
        <div className="sch-list">
          <Grow open={creating}>{() => <CreateFlow {...props} onClose={() => setCreating(false)} />}</Grow>
          {showEvents && upcoming.length > 0 && <h2 className="sch-sec">{t('schedules.section.time')}</h2>}
          {upcoming.map((row) => <ScheduleRowView key={row.id} {...props} row={row} open={open === row.id} onOpen={setOpen} rowRef={flip(row.id)} onPause={(r) => setPausedHere(new Map(pausedHere).set(r.id, r.nextAt ?? 0))} />)}
          {ev && showEvents && (
            <section className="sch-events" aria-label={t('schedules.section.event')}>
              <h2 className="sch-sec"><Icon name="bolt" />{t('schedules.section.event')}</h2>
              {ev.error && <div className="sch-ev-error" role="alert">{ev.error}</div>}
              <EventList drafts={ev.drafts} claims={ev.claims} rows={ev.rows} rev={ev.rev} open={open} onOpen={setOpen} />
            </section>
          )}
        </div>
      )}
      {stopped.length > 0 && <StoppedSheet {...props} rows={stopped} open={open} onOpen={setOpen} />}
      {props.ended.length > 0 && <EndedSheet {...props} open={open} onOpen={setOpen} />}
    </div>
  );
}
