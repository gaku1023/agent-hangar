import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { AGENT_KINDS, AGENT_UI_CAPS, CODEX_PERMISSIONS, EFFORT_VALUES, type AgentUiCap, type AgentValue, type CodexEffortOption, type CodexModelOption, type CodexPermission, type OpencodeModeOption, type OpencodeModelOption, type OpencodeProviderOption } from '@agent-hangar/shared';
import { agentOnlyAttr } from './agentSwap.ts';
import { AGENT_TEXT } from '../presenters/agentText.ts';
import { AgentIcon } from './primitives/AgentIcon.tsx';
import { isComposing } from './ime.ts';
import { OpencodeModelPicker } from './OpencodeModelPicker.tsx';
import { SettingChip } from './primitives/Chip.tsx';
import { Icon, type IconName } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { MenuButton } from './primitives/MenuButton.tsx';
import { PermissionList } from './primitives/PermissionList.tsx';
import { PERMISSION_BYPASS, PERMISSION_DEFAULT, permissionLabel } from './primitives/permissionModel.ts';
import { PickList, type PickItem } from './primitives/PickList.tsx';
import { Popover } from './primitives/Popover.tsx';
import { splitCodexModels } from './codexModelGroups.ts';
import { collapseOut, growIn, motionOn } from './primitives/motionKit.ts';
import { usePresence } from './primitives/usePresence.ts';

/** チップの列が持つ値。空は「既定」で、起動の params に含めない。addDirs は 1 行に 1 つの文字で持つ（起動ダイアログと同じ）。 */
export type LaunchChipValues = { model: string; effort: string; permissionMode: string; worktree: string; name: string; addDirs: string };

/** アカウントのチップの選択肢。color は色の点、disabled は選べないもので、理由は tag に書く（未ログインなど）。 */
export type LaunchAccountOption = { value: string; label: string; color?: string; disabled?: boolean; tag?: string };

const MODELS = ['', 'fable', 'opus', 'sonnet', 'haiku'];
/** 「＋」から足せるチップ。並びはここの順で、足した順ではない。追加ディレクトリは Claude Code だけのもの。 */
const EXTRAS = ['name', 'addDirs'] as const;
type Extra = (typeof EXTRAS)[number];
const OPENCODE_EXTRAS: readonly Extra[] = ['name'];

/**
 * エージェントのチップ。opencodeNote と codexNote は一覧の opencode と Codex の行に添える版の確かめ（「opencode 2.1.4 · 検証済み」）。
 * offered は一覧に並べるエージェント（設定で有効にしたものだけ）。省くと Claude Code と opencode。
 */
export type LaunchAgentChip = { value: AgentValue; onChange: (value: AgentValue) => void; opencodeNote: string | null; codexNote?: string | null; offered?: readonly AgentValue[];
  /** 選んだ別の PC に入っていないエージェントと、その理由の 1 語。選べず、一覧の末尾に集めて薄くする。 */
  unavailable?: Record<string, string> };

/**
 * Codex を選んだときのチップ。モデルの空はデフォルト（params に載せない）。
 * models は Codex から取った一覧（到着する前は空）、efforts は選んだモデルで選べる推論の段階。permission は 3 段（読み取りのみ・自動・フルアクセス）の 1 つのチップで、フルアクセスは赤い枠線にする。
 */
export type LaunchCodexChips = {
  model: string; models: CodexModelOption[]; onModel: (value: string) => void;
  effort: string; efforts: CodexEffortOption[]; onEffort: (value: string) => void;
  /** 権限のチップ。省くとチップを出さない（統括は read-only に固定なので選ばせない）。 */
  permission?: CodexPermission; onPermission?: (value: CodexPermission) => void;
};

/** 権限の 3 段の文言のキー。 */
const CODEX_PERMISSION_TEXT: Record<CodexPermission, { label: 'launch.codexPermission.readOnly' | 'launch.codexPermission.auto' | 'launch.codexPermission.fullAccess'; note: 'launch.codexPermission.readOnlyNote' | 'launch.codexPermission.autoNote' | 'launch.codexPermission.fullAccessNote' }> = {
  'read-only': { label: 'launch.codexPermission.readOnly', note: 'launch.codexPermission.readOnlyNote' },
  auto: { label: 'launch.codexPermission.auto', note: 'launch.codexPermission.autoNote' },
  'full-access': { label: 'launch.codexPermission.fullAccess', note: 'launch.codexPermission.fullAccessNote' },
};

/**
 * opencode を選んだときのチップ。mode と model の空は既定（params に載せない）。
 * modelReset は前回のモデルが一覧から消えていてデフォルトに戻したことで、チップに data-reset で持つ（知らせの見せ方は試作で選ぶ途中）。
 * providers、pricesAt、fetchedAt はモデルのポップオーバー（OpencodeModelPicker）が費用の型と取得日に使う。
 * reloading は一覧の取り直しの途中、onReload は LM Studio の「再読み込み」、onManage は「プロバイダーを管理…」。
 */
export type LaunchOpencodeChips = {
  mode: string; modes: OpencodeModeOption[]; onMode: (value: string) => void;
  model: string; models: OpencodeModelOption[]; defaultModel: string | null; modelReset: boolean; onModel: (value: string) => void;
  /** モデルのチップを出さない（一覧を持たない古い版の PC を選んだとき、#698）。幅を折りたたんで抜け、戻すと伸びて入る。 */
  modelHidden?: boolean;
  /** 一覧がほかの PC のものなら、その PC の名前（ポップオーバーの下端に出す）。 */
  device?: string | null;
  providers: OpencodeProviderOption[]; pricesAt: number | null; fetchedAt: number; reloading: boolean; onReload: () => void; onManage: () => void;
  autoApprove: boolean; onAutoApprove: (value: boolean) => void;
  /** モデルのポップオーバーを開いた状態で出す（起動後にモデルが無かったチップから開いたとき）。 */
  pickModel?: boolean;
};

const dirCount = (text: string) => text.split('\n').filter((d) => d.trim()).length;

/**
 * チップと、押すと開く小さい面。面の見出しはチップの名前で、開く元は SettingChip である。
 * 面の高さは開く側の空きまでに抑え（bounded）、見出しを残して中身を送る。長い一覧（Codex のモデル）がウィンドウの外へ出ないためである。
 */
/** blocking は、選んだ値が起動を止めているチップ（他の PC に無いアカウント、入っていないエージェント）。赤い枠線にし、押せない起動を押すと揺れる（NewSessionDialog）。 */
export function ChipPopover(props: { name: string; value: string; tone?: 'default' | 'muted' | 'danger'; icon?: IconName; lead?: ReactNode; dot?: string; badge?: string; suffix?: string; showName?: boolean; width?: number; defaultOpen?: boolean; agentOnly?: AgentUiCap; blocking?: boolean; children: (close: () => void) => ReactNode }) {
  return (
    <Popover label={props.name} width={props.width ?? 240} align="start" className="launch-pop" bounded defaultOpen={props.defaultOpen}
      face={(p) => <SettingChip name={props.name} value={props.value} showName={props.showName ?? true} tone={props.tone} icon={props.icon} lead={props.lead} dot={props.dot} badge={props.badge} suffix={props.suffix} {...(props.agentOnly ? agentOnlyAttr(props.agentOnly) : {})} {...(props.blocking ? { 'data-blocking': 'true' } : {})} {...p} />}>
      {({ close }) => (
        <>
          <div className="pick-head">{props.name}</div>
          <div className="pick-scroll" data-pick-scroll="true">{props.children(close)}</div>
        </>
      )}
    </Popover>
  );
}

/** 一行の入力。Enter で決めて閉じ、外（起動のダイアログ）へは伝えない。変換を確定する Enter では閉じない。 */
function TextEditor(props: { name: string; placeholder: string; value: string; onChange: (v: string) => void; close: () => void; mono?: boolean }) {
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || isComposing(e)) return;
    e.preventDefault();
    e.stopPropagation();
    props.close();
  };
  return <input className={`input launch-input${props.mono ? ' mono' : ''}`} data-autofocus="true" aria-label={props.name} placeholder={props.placeholder} value={props.value} onChange={(e) => props.onChange(e.target.value)} onKeyDown={onKeyDown} />;
}

/**
 * モデルの一覧と、一覧に無い名前の入力欄。一覧にある値のときは欄を空にしておく。
 * 欄は打つたびに値を渡す（Enter を押さずに外を押して閉じても残る）。Enter は閉じるだけである。
 */
export function ModelEditor(props: { value: string; onChange: (v: string) => void; close: () => void; noDefault?: boolean }) {
  const t = useT();
  const listed = MODELS.includes(props.value);
  const [other, setOther] = useState(listed ? '' : props.value);
  const items: PickItem[] = MODELS.filter((m) => !props.noDefault || m !== '').map((m) => ({ value: m, label: m || t('launch.value.default') }));
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || isComposing(e)) return;
    e.preventDefault();
    e.stopPropagation();
    props.close();
  };
  return (
    <>
      <PickList label={t('launch.chip.model')} value={listed ? props.value : ''} items={items} onPick={(v) => { props.onChange(v); props.close(); }} />
      <input className="input launch-input mono" aria-label={t('launch.edit.modelOther')} placeholder={t('launch.edit.modelOther')} value={other} onChange={(e) => { setOther(e.target.value); props.onChange(e.target.value); }} onKeyDown={onKeyDown} />
    </>
  );
}

/**
 * 新しいセッションのチップの列（N2）。プロジェクト、アカウント、モデル、effort レベル、権限モード、worktree を 1 行に並べ、最後に「＋」を置く。
 * チップには値が常に見え、押すと小さい一覧か入力欄が開く。既定のままのチップは薄く、Bypass permissions のチップは赤い枠線と警告の印になる。
 * 名前と追加ディレクトリは「＋」から足すチップで、押すとチップが増えて入力欄が開く。値が入っているとき（下書き、前回の値）は、はじめから出す。
 * チップは一度出したら、値を消しても残す。打っている途中でチップが消えないようにするためである。
 * チップの名前は用語集のとおりで、幅が足りなければ折り返す（短い語に替えない）。
 * lead は先頭のチップ（プロジェクト。呼ぶ側の Listbox が描く）、account はアカウントが 2 件以上あるときだけ渡す。
 * 値は props で受け、変えるたびに onChange へ変えた欄だけを渡す。
 * agent は opencode（ベータ）を設定で有効にしたときだけ渡し、列の先頭に「エージェント」のチップを出す。
 * opencode を渡すと（エージェントが opencode のとき）、アカウント、モデル、effort レベル、権限モード、worktree、追加ディレクトリのチップの代わりに、モード、モデル、自動承認のチップを出す。
 * どちらかのエージェントだけのチップは data-agent-only を持ち、切り替えの動き（agentSwap.ts）がそれで消えるチップと入るチップを見分ける。
 */
export function LaunchChips(props: {
  values: LaunchChipValues;
  onChange: (patch: Partial<LaunchChipValues>) => void;
  lead?: ReactNode;
  agent?: LaunchAgentChip;
  opencode?: LaunchOpencodeChips;
  codex?: LaunchCodexChips;
  /** チップの列の要素。切り替えの動きがダイアログを探す起点にする。 */
  rootRef?: Ref<HTMLDivElement>;
  account?: { value: string; options: LaunchAccountOption[]; onChange: (value: string) => void };
  /** 前回の権限モード。一覧のその行に「前回」を添える。 */
  previousPermission?: string;
  /** 別の PC への起動。worktree と追加ディレクトリは渡せないので、そのチップを出さない。 */
  remote?: boolean;
  /** worktree のチップの値の後ろに添える淡い文字（予定は回ごとに日時が付くので「-MMDD-HHmm」）。 */
  worktreeSuffix?: string;
  /** 「この会話の続きから」で固定するチップ。アカウントは元の会話のまま、worktree は元の会話の場所を離れるので使えない。 */
  fixed?: { account?: boolean; worktree?: boolean };
}) {
  const t = useT();
  const { values, onChange } = props;
  // 一度出したチップの集まり。値が入ったチップは、描きながら足す。
  const [added, setAdded] = useState<Set<Extra>>(() => new Set(EXTRAS.filter((k) => values[k].trim() !== '')));
  const arrived = EXTRAS.filter((k) => values[k].trim() !== '' && !added.has(k));
  if (arrived.length) setAdded(new Set([...added, ...arrived]));
  // 「＋」から足したチップは、開いた状態で出す（入力欄へ焦点を送る）。
  const [fresh, setFresh] = useState<Extra | null>(null);
  const add = (k: Extra) => { setFresh(k); setAdded(new Set([...added, k])); };

  const none = t('launch.value.none');
  const def = t('launch.value.default');
  const bypass = values.permissionMode === PERMISSION_BYPASS;
  const account = props.account;
  const accountNow = account?.options.find((o) => o.value === account.value);
  const accountLabel = account ? accountNow?.label ?? account.value : '';
  const names: Record<Extra, string> = { name: t('launch.chip.name'), addDirs: t('launch.chip.addDirs') };
  const oc = props.opencode;
  const cx = props.codex;
  // opencode と Codex は自前のチップの組を持ち、effort・権限モード・worktree・追加ディレクトリのチップは出さない。
  const alt = !!(oc || cx);
  const extras = alt || props.remote ? OPENCODE_EXTRAS : EXTRAS;
  const extraItems = extras.filter((k) => !added.has(k)).map((k) => ({ key: k, label: names[k], onSelect: () => add(k) }));

  return (
    <div className="launch-chips" role="group" aria-label={t('launch.chips.label')} ref={props.rootRef}>
      {props.agent && <AgentChip {...props.agent} />}
      {props.lead}
      {account && props.fixed?.account && <SettingChip name={t('launch.chip.account')} value={accountLabel} dot={accountNow?.color} showName={false} tone="muted" locked />}
      {account && !props.fixed?.account && (
        <ChipPopover name={t('launch.chip.account')} value={accountLabel} dot={accountNow?.color} showName={false} suffix={accountNow?.disabled ? accountNow.tag : undefined} blocking={accountNow?.disabled === true} width={260} agentOnly="accounts">
          {(close) => (
            <PickList label={t('launch.chip.account')} value={account.value}
              items={account.options.map((o) => ({ value: o.value, label: o.label, disabled: o.disabled, tag: o.tag, lead: o.color ? <span className="st-dot" style={{ color: o.color }} aria-hidden="true" /> : undefined }))}
              onPick={(v) => { account.onChange(v); close(); }} />
          )}
        </ChipPopover>
      )}
      {oc && <OpencodeChips {...oc} />}
      {cx && <CodexChips {...cx} />}
      {!alt && (
        <>
          <ChipPopover name={t('launch.chip.model')} value={values.model || def} tone={values.model ? 'default' : 'muted'} agentOnly="modelText">
            {(close) => <ModelEditor value={values.model} onChange={(v) => onChange({ model: v })} close={close} />}
          </ChipPopover>
          <ChipPopover name={t('launch.chip.effort')} value={values.effort || def} tone={values.effort ? 'default' : 'muted'} agentOnly="effort">
            {(close) => (
              <PickList label={t('launch.chip.effort')} value={values.effort}
                items={EFFORT_VALUES.map((e, i) => ({ value: e, label: e || def, lead: e ? <EffortBars level={i} /> : undefined }))}
                onPick={(v) => { onChange({ effort: v }); close(); }} />
            )}
          </ChipPopover>
          <ChipPopover name={t('launch.permission.label')} value={permissionLabel(values.permissionMode, t)} tone={bypass ? 'danger' : values.permissionMode === PERMISSION_DEFAULT ? 'muted' : 'default'} icon={bypass ? 'warning' : undefined} agentOnly="permissionMode">
            {(close) => <PermissionList value={values.permissionMode} previous={props.previousPermission} onChange={(v) => { onChange({ permissionMode: v }); close(); }} />}
          </ChipPopover>
          {!props.remote && props.fixed?.worktree && <SettingChip name={t('launch.chip.worktree')} value={none} tone="muted" locked />}
          {!props.remote && !props.fixed?.worktree && <ChipPopover name={t('launch.chip.worktree')} value={values.worktree.trim() || none} suffix={values.worktree.trim() ? props.worktreeSuffix : undefined} tone={values.worktree.trim() ? 'default' : 'muted'} width={280} agentOnly="worktree">
            {(close) => <TextEditor name={t('launch.chip.worktree')} placeholder={t('launch.edit.worktreePlaceholder')} value={values.worktree} onChange={(v) => onChange({ worktree: v })} close={close} mono />}
          </ChipPopover>}
        </>
      )}
      {added.has('name') && (
        <ChipPopover name={names.name} value={values.name.trim() || none} tone={values.name.trim() ? 'default' : 'muted'} width={280} defaultOpen={fresh === 'name'}>
          {(close) => <TextEditor name={names.name} placeholder={t('launch.edit.namePlaceholder')} value={values.name} onChange={(v) => onChange({ name: v })} close={close} />}
        </ChipPopover>
      )}
      {!alt && !props.remote && added.has('addDirs') && (
        <ChipPopover name={names.addDirs} value={dirCount(values.addDirs) ? t('launch.value.dirCount', { n: dirCount(values.addDirs) }) : none} tone={dirCount(values.addDirs) ? 'default' : 'muted'} width={320} defaultOpen={fresh === 'addDirs'} agentOnly="addDirs">
          {() => (
            <>
              <textarea className="input launch-input mono" data-autofocus="true" rows={3} aria-label={names.addDirs} value={values.addDirs} onChange={(e) => onChange({ addDirs: e.target.value })} />
              <div className="launch-hint">{t('launch.edit.addDirsHint')}</div>
            </>
          )}
        </ChipPopover>
      )}
      {extraItems.length > 0 && <MenuButton label={t('launch.add.label')} title={t('launch.add.label')} items={extraItems} face={<Icon name="add" />} faceClassName="set-add" minWidth={200} align="start" />}
    </div>
  );
}

/**
 * エージェントのチップ（列の先頭）。値は Claude Code か opencode で、opencode のときは「ベータ」のラベルを添える。
 * チップは名前を見せず、値だけを出す（アカウントのチップと同じ）。一覧の opencode の行には「ベータ」と版の確かめを添える。
 * チップと一覧の行の頭には、エージェントの絵（サイドバーとタブと同じ組）を置く。隣に名前があるので、絵は読み上げない。
 */
/** 一覧に並べるエージェントの既定（offered を省いたとき）。Codex は設定で有効にしたときだけ呼び手が足す。 */
const DEFAULT_OFFERED: readonly AgentValue[] = AGENT_KINDS.filter((k) => k !== 'codex');

export function AgentChip(props: LaunchAgentChip) {
  const t = useT();
  const beta = t('launch.agent.beta');
  const label = (v: AgentValue) => t(AGENT_TEXT[v].launchLabel);
  const missing = props.unavailable?.[props.value];
  return (
    <ChipPopover name={t('launch.chip.agent')} value={label(props.value)} lead={<AgentIcon kind={props.value} decorative />} badge={AGENT_UI_CAPS[props.value].beta ? beta : undefined} suffix={missing} blocking={missing !== undefined} showName={false} width={260}>
      {(close) => (
        <PickList label={t('launch.chip.agent')} value={props.value}
          items={[...(props.offered ?? DEFAULT_OFFERED)].sort((a, b) => Number(!!props.unavailable?.[a]) - Number(!!props.unavailable?.[b])).map((k) => ({
            ...(props.unavailable?.[k] ? { disabled: true, tag: props.unavailable[k] } : {}),
            value: k, label: label(k), lead: <AgentIcon kind={k} decorative />,
            ...(AGENT_UI_CAPS[k].beta ? { badge: beta } : {}),
            ...(k === 'opencode' && props.opencodeNote ? { sub: props.opencodeNote } : {}),
            ...(k === 'codex' && props.codexNote ? { sub: props.codexNote } : {}),
          }))}
          onPick={(v) => { close(); props.onChange(v as AgentValue); }} />
      )}
    </ChipPopover>
  );
}

/**
 * opencode のチップ。モード（primary のエージェント）、モデル（モデルのポップオーバー。プロバイダーごとのまとまりで、費用の型とデータの扱いを添える）、自動承認（オフ／オン（--auto））。
 * 自動承認がオンのチップは赤い枠線にする（Bypass permissions と同じ）。
 */
function OpencodeChips(props: LaunchOpencodeChips) {
  const t = useT();
  const def = t('launch.value.default');
  const modeName = t('launch.chip.mode');
  const modelName = t('launch.chip.model');
  const autoName = t('launch.chip.autoApprove');
  return (
    <>
      <ChipPopover name={modeName} value={props.mode || def} tone={props.mode ? 'default' : 'muted'} width={300} agentOnly="modes">
        {(close) => (
          <PickList label={modeName} value={props.mode}
            items={props.modes.length ? props.modes.map((m) => ({ value: m.id, label: m.id, ...(m.description ? { sub: m.description } : {}) })) : [{ value: '', label: def }]}
            onPick={(v) => { props.onMode(v); close(); }} />
        )}
      </ChipPopover>
      <ChipSlot open={props.modelHidden !== true}>
        <OpencodeModelPicker label={modelName} value={props.model} models={props.models} providers={props.providers} defaultModel={props.defaultModel}
          pricesAt={props.pricesAt} fetchedAt={props.fetchedAt} reset={props.modelReset} reloading={props.reloading} device={props.device ?? null}
          onChange={props.onModel} onReload={props.onReload} onManage={props.onManage} defaultOpen={props.pickModel} faceProps={agentOnlyAttr('modes')} />
      </ChipSlot>
      <ChipPopover name={autoName} value={t(props.autoApprove ? 'launch.autoApprove.on' : 'launch.autoApprove.off')} tone={props.autoApprove ? 'danger' : 'muted'} width={280} agentOnly="modes">
        {(close) => (
          <PickList label={autoName} value={props.autoApprove ? 'on' : 'off'}
            items={[
              { value: 'off', label: t('launch.autoApprove.off'), sub: t('launch.autoApprove.offNote') },
              { value: 'on', label: t('launch.autoApprove.on'), sub: t('launch.autoApprove.onNote'), tone: 'danger' },
            ]}
            onPick={(v) => { props.onAutoApprove(v === 'on'); close(); }} />
        )}
      </ChipPopover>
    </>
  );
}

/**
 * Codex のチップ。モデル（Codex が返す一覧。デフォルトは codex の設定に任せる）、推論（選んだモデルで選べる段階）、権限（3 段の 1 枚）。
 * モデルは古い世代（splitCodexModels）を「過去のモデル」に折りたたんで下に置く。
 * フルアクセスは赤い枠線と警告の印にする（Bypass permissions と同じ）。下の注意はダイアログが出す。
 */
export function CodexChips(props: LaunchCodexChips) {
  const t = useT();
  const def = t('launch.value.default');
  const modelName = t('launch.chip.model');
  const reasoningName = t('launch.chip.reasoning');
  const permName = t('launch.chip.codexPermission');
  const modelNow = props.models.find((m) => m.id === props.model);
  const { current, older } = splitCodexModels(props.models);
  const modelItem = (m: CodexModelOption) => ({ value: m.id, label: m.label, ...(m.description ? { sub: m.description } : {}) });
  const permission = props.permission;
  const full = permission === 'full-access';
  return (
    <>
      <ChipPopover name={modelName} value={props.model ? modelNow?.label ?? props.model : def} tone={props.model ? 'default' : 'muted'} width={300} agentOnly="modelList">
        {(close) => (
          <PickList label={modelName} value={props.model} className="pick-clip"
            items={[{ value: '', label: def }, ...current.map(modelItem)]}
            more={older.length ? { label: t('launch.codex.olderModels'), items: older.map(modelItem) } : undefined}
            onPick={(v) => { props.onModel(v); close(); }} />
        )}
      </ChipPopover>
      <ChipPopover name={reasoningName} value={props.effort} width={300} agentOnly="modelList">
        {(close) => (
          <PickList label={reasoningName} value={props.effort}
            items={props.efforts.length ? props.efforts.map((e) => ({ value: e.id, label: e.id, ...(e.description ? { sub: e.description } : {}) })) : [{ value: props.effort, label: props.effort }]}
            onPick={(v) => { props.onEffort(v); close(); }} />
        )}
      </ChipPopover>
      {permission !== undefined && (
        <ChipPopover name={permName} value={t(CODEX_PERMISSION_TEXT[permission].label)} tone={full ? 'danger' : 'default'} icon={full ? 'warning' : undefined} width={320} agentOnly="modelList">
          {(close) => (
            <PickList label={permName} value={permission}
              items={CODEX_PERMISSIONS.map((p) => ({ value: p, label: t(CODEX_PERMISSION_TEXT[p].label), sub: t(CODEX_PERMISSION_TEXT[p].note), ...(p === 'full-access' ? { tone: 'danger' as const } : {}) }))}
              onPick={(v) => { props.onPermission?.(v as CodexPermission); close(); }} />
          )}
        </ChipPopover>
      )}
    </>
  );
}

/** effort の強さを 5 段の棒で添える。 */
export function EffortBars(props: { level: number }) {
  return <span className="effort-bars" aria-hidden="true">{[1, 2, 3, 4, 5].map((i) => <i key={i} data-on={i <= props.level ? 'true' : undefined} />)}</span>;
}

/**
 * 出したり引っ込めたりするチップの入れ物（#698 の、古い版の PC を選んだときのモデルのチップ）。
 * 引っ込めるときは幅を折りたたんで薄れ（collapseOut）、右のチップが詰まる。戻すときは幅を伸ばして入る（growIn）。初めの描画では動かさない。
 */
function ChipSlot(props: { open: boolean; children: ReactNode }) {
  const slot = usePresence<HTMLSpanElement>(props.open, (el) => (motionOn(el) ? collapseOut(el, 'x', { fade: true }) : null));
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    if (props.open && slot.ref.current) growIn(slot.ref.current, 'x');
    // 出る向きの変わり目だけで動かす。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open]);
  if (!slot.mounted) return null;
  return <span ref={slot.ref} className="chip-slot" aria-hidden={slot.leaving ? 'true' : undefined}>{props.children}</span>;
}
