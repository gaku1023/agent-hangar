import type { AgentKind } from '@agent-hangar/shared/src/agents.ts';
import { launchJa } from '@agent-hangar/shared/src/i18n/ja/launch.ts';
import { CODEX_PERMISSIONS, DEFAULT_CODEX_PERMISSION, type CodexPermission } from '@agent-hangar/shared/src/codexCompat.ts';
import { MOBILE_LAUNCH_NAME_MAX, MOBILE_PROMPT_MAX, MOBILE_WORKTREE_RE, type MobileAccount, type MobileAgentOptions, type MobileCodexOptions, type MobileModelOption } from '@agent-hangar/shared/src/mobile.ts';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { workerTooOld } from '../api.ts';
import { createAsker, type Asker } from '../ask.ts';
import { useAttachments, type PutImage, type Shrink } from '../images.ts';
import type { InboxView } from '../inbox.ts';
import { launchChoices } from '../launch.ts';
import { AGENT_NAMES, DEFAULT_LABEL, EFFORT_OPTIONS, loadLaunchDefaults, MODEL_OPTIONS, PERMISSION_OPTIONS, permissionName } from '../launchDefaults.ts';
import { loadLastLaunch, saveLastLaunch } from '../lastLaunch.ts';
import type { LaunchSpec } from '../launchRun.ts';
import { phaseClass, usePresence } from '../presence.ts';
import type { Pairing, PhoneKey } from '../store.ts';
import { AgentIcon } from './AgentIcon.tsx';
import { Choice } from './Choice.tsx';
import { Composer } from './Composer.tsx';
import { Fold } from './Fold.tsx';
import { BottomSheet } from './BottomSheet.tsx';
import { ProjectPicker, projectLabel, type Sel } from './ProjectPicker.tsx';

/** 初期プロンプトの上限。PC はこれより長い依頼を断る。 */
export const PROMPT_MAX = MOBILE_PROMPT_MAX;
/** 残りがこの字数を切ったら、残りの字数を出す。 */
const PROMPT_NEAR = 500;

/** 候補が無いときの空の並び。描くたびに新しい配列を作らない（usePresence に同じものを渡す）。 */
const NO_PCS: string[] = [];
const NO_ACCOUNTS: MobileAccount[] = [];
const NO_ITEMS: string[] = [];
const NOTE_ON = ['note'];
const AUTO_ON = ['on'];
const FULL_ON = ['on'];
const NO_MODELS: MobileModelOption[] = [];
const NO_MODES: MobileAgentOptions['modes'] = [];

type Agent = AgentKind;

/** シートで選ぶチップ。 */
type SheetKey = 'project' | 'pc' | 'agent' | 'account' | 'model' | 'effort' | 'perm' | 'cxPerm' | 'cxModel' | 'cxEffort' | 'ocMode' | 'ocModel' | 'ocAuto';
/** チップの列のチップ。worktree は欄を、name（＋）は名前の欄を開く。 */
type ChipKey = SheetKey | 'worktree' | 'name';

/** モデルのチップに添える費用の型（PC のモデルのポップオーバーと同じ語）。 */
const COST_LABEL: Record<MobileModelOption['cost'], string> = { local: 'ローカル', free: '無料', metered: '従量', plan: '定額' };
/**
 * モデルのチップに添えるデータの扱い。判定は PC が shared の modelDataUse で付け（PC のモデルのポップオーバーと同じ）、文もポップオーバーと同じ辞書から引く。
 * 狭いチップに収めるため、PC 外へ出ないこと、学習に使わないこと、気を付けるもの（⚠）を出す。30 日保持は、PC のモデルのポップオーバーで見る。
 */
const DATA_LABEL: Partial<Record<NonNullable<MobileModelOption['data']>, string>> = {
  'on-device': launchJa['launch.model.data.onDevice'],
  'no-training': launchJa['launch.model.data.noTraining'],
  'may-train': launchJa['launch.model.data.mayTrain'],
  'provider-logs': launchJa['launch.model.data.providerLogs'],
};
const modelSub = (m: MobileModelOption): string => [m.group, COST_LABEL[m.cost], m.data ? DATA_LABEL[m.data] : undefined].filter(Boolean).join(' · ');

/** opencode の選択肢の問い合わせの結果。key は PC とプロジェクト。 */
type OcOptions = { key: string; ok: true; value: MobileAgentOptions | null } | { key: string; ok: false };
/** Codex の選択肢の問い合わせの結果。key は PC。 */
type CxOptions = { key: string; ok: true; value: MobileCodexOptions | null } | { key: string; ok: false };

/** Codex の権限のチップの文（PC の新規ダイアログと同じ辞書）。 */
const CODEX_PERMISSION_TEXT: Record<CodexPermission, { name: string; note: string }> = {
  'read-only': { name: launchJa['launch.codexPermission.readOnly'], note: launchJa['launch.codexPermission.readOnlyNote'] },
  auto: { name: launchJa['launch.codexPermission.auto'], note: launchJa['launch.codexPermission.autoNote'] },
  'full-access': { name: launchJa['launch.codexPermission.fullAccess'], note: launchJa['launch.codexPermission.fullAccessNote'] },
};
const NO_CX_MODELS: MobileCodexOptions['models'] = [];

const COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const safeColor = (c: string): string | null => (COLOR.test(c) ? c : null);

type Props = {
  /** 受信箱で読んだもの。PC ごとのプロジェクトとアカウント、生きている PC をここから読む。 */
  view: InboxView;
  /** 候補の問い合わせと画像の保存先に使う。 */
  pairing: Pairing;
  /**
   * 開いたときの、いちばん新しい世代のスマホ用の鍵。
   * 画面を閉じるまでこの鍵を使い続ける（後で変わっても読み替えない）。
   */
  phoneKey: PhoneKey;
  /** 試験で差し替える口。 */
  deps?: { asker?: Asker; putImage?: PutImage; shrink?: Shrink };
  /** 「始める」。key は画像を封じた鍵で、依頼も同じ鍵で封じる。画面を閉じて、起動のシートに進みを見せるのは呼び手。 */
  onLaunch: (spec: LaunchSpec, key: PhoneKey) => void;
  /** 閉じる。 */
  onClose: () => void;
  /** 閉じる動きの間。押せないようにして、下がって消える。 */
  leaving?: boolean;
};

/** 新しい会話の画面（B1 プロジェクト、C3 詳しい設定）。 */
/** アカウントのチップの下の使用率。5 時間があれば 5 時間、5 時間の枠が無い（週だけが到着した）なら週。 */
export function accountUsageSub(a: { fiveHour: number | null; sevenDay: number | null }): string | undefined {
  if (typeof a.fiveHour === 'number') return `5 時間 ${Math.round(a.fiveHour)}%`;
  if (typeof a.sevenDay === 'number') return `週 ${Math.round(a.sevenDay)}%`;
  return undefined;
}

export function NewSessionScreen({ view, pairing, phoneKey, deps, onLaunch, onClose, leaving }: Props): ReactNode {
  const alive = useMemo(() => new Set(view.devices.filter((d) => d.alive).map((d) => d.id)), [view]);
  const choices = useMemo(() => launchChoices(view.feeds, alive), [view, alive]);
  const names = useMemo(() => {
    const m = new Map(view.feeds.map((f) => [f.deviceId, f.deviceName]));
    for (const d of view.devices) if (d.name) m.set(d.id, d.name);
    return m;
  }, [view]);
  const running = useMemo(() => new Map(view.feeds.map((f) => [f.deviceId, (f.live ?? []).filter((l) => l.status === 'busy' || l.status === 'idle').length])), [view]);

  // 設定の「新しい会話のデフォルト」を最初から選んでおく。
  // 今そのプロジェクトに無い PC、その PC に無いアカウントは、下の候補の判定が無視する（今の初期値に戻す）。
  // caps で effort を使えない PC では effortSent が空にする。
  const [defaults] = useState(loadLaunchDefaults);
  // 前回の構成（プロジェクト、PC、アカウント、エージェント）は、設定のデフォルトより優先する。
  // 今は無いプロジェクトは選ばない。PC とアカウントは下の候補の判定が無視する。
  const [last] = useState(loadLastLaunch);
  const [sel, setSel] = useState<Sel>(() => {
    const p = last.project;
    if (!p) return null;
    if (p.scratch) return choices.scratchDeviceIds.length > 0 ? { scratch: true } : null;
    return choices.projects.some((x) => x.id === p.id) ? { scratch: false, id: p.id } : null;
  });
  const [pcPicked, setPcPicked] = useState<string | null>(last.pc ?? defaults.pc);
  const [acctPicked, setAcctPicked] = useState<string | null>(last.account ?? defaults.account);
  const [permissionMode, setPermissionMode] = useState(defaults.permissionMode);
  const [model, setModel] = useState(defaults.model);
  const [effort, setEffort] = useState(defaults.effort);
  // エージェント。opencode を選べるのは、caps.agents に opencode のある PC だけである（下の canOpencode）。
  // モード、モデル、自動承認は既定に持たない（モードとモデルは PC の一覧から選び、自動承認は危ない値なので毎回オフから）。
  const [agentPicked, setAgentPicked] = useState<Agent>(last.agent ?? (defaults.agent === 'opencode' || defaults.agent === 'codex' ? defaults.agent : 'claude-code'));
  const [ocMode, setOcMode] = useState('');
  const [ocModel, setOcModel] = useState('');
  const [ocAuto, setOcAuto] = useState(false);
  const [ocOptions, setOcOptions] = useState<OcOptions | null>(null);
  // Codex の権限は自動から（フルアクセスは危ない値なので、毎回の初期値にしない）。モデルと推論は PC の一覧から選ぶ。
  const [cxPerm, setCxPerm] = useState<CodexPermission>(DEFAULT_CODEX_PERMISSION);
  const [cxModel, setCxModel] = useState('');
  const [cxEffort, setCxEffort] = useState('');
  const [cxOptions, setCxOptions] = useState<CxOptions | null>(null);
  const [wtOpen, setWtOpen] = useState(false);
  const [nameOpen, setNameOpen] = useState(false);
  const [sheet, setSheet] = useState<{ kind: SheetKey; open: boolean } | null>(null);
  const [bumps, setBumps] = useState<Record<string, number>>({});
  // worktree と名前（PC の新規ダイアログと同じ）。caps.launchExtras のある PC にだけ出す。worktree は Claude Code だけ。
  const [worktree, setWorktree] = useState('');
  const [convName, setConvName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [submitted, setSubmitted] = useState(false);
  // 依頼の ID は画面を開いたときに振る。画像はこの ID の下に置き、依頼もこの ID で出す。
  const [launchId] = useState(() => globalThis.crypto.randomUUID());
  // 鍵は画面を開いたときのものに固める。
  // 開いている間に受信箱が新しい世代を読んでも、画像、問い合わせ、依頼を同じ世代で封じる（PC は依頼の世代で画像を開く）。
  const [key] = useState(() => phoneKey);
  // 候補の答えは画面の間だけ覚える（画面は開くたびに作り直す）。
  const [asker] = useState(() => deps?.asker ?? createAsker(pairing, key));
  const att = useAttachments({ pairing, key, launchId, put: deps?.putImage, shrink: deps?.shrink });
  const promptId = useId();
  const worktreeId = useId();
  const nameId = useId();
  const titleId = useId();

  // 候補が 1 つなら選んだことにし、候補から外れた選択は外す（選び直したプロジェクトに PC が無いなど）。
  const project = sel && !sel.scratch ? (choices.projects.find((p) => p.id === sel.id) ?? null) : null;
  // プロジェクトを選ぶ前は、動いている全 PC から選べる（PC とアカウントが決まれば / でグローバルのスキルが出る）。
  // 選んだプロジェクトに無い PC は、下の判定が外す。
  const pcOptions = sel ? (sel.scratch ? choices.scratchDeviceIds : (project?.deviceIds ?? NO_PCS)) : choices.scratchDeviceIds;
  // 起動を受けない設定の PC（caps.launch が false）は、候補の末尾に薄く出すだけで、選ばない。
  const refusing = useMemo(() => new Set(view.feeds.filter((f) => f.caps?.launch === false).map((f) => f.deviceId)), [view]);
  const usablePcs = pcOptions.filter((d) => !refusing.has(d));
  const pc = pcPicked && usablePcs.includes(pcPicked) ? pcPicked : usablePcs.length === 1 ? usablePcs[0]! : null;
  const accounts = pc ? choices.accountsOf(pc) : NO_ACCOUNTS;
  const account = acctPicked && accounts.some((a) => a.id === acctPicked) ? acctPicked : accounts.length === 1 ? accounts[0]!.id : null;
  const accountOf = account ? (accounts.find((a) => a.id === account) ?? null) : null;
  const pcName = pc ? (names.get(pc) ?? pc) : '';
  // 選んだ PC ができること。caps の無い素は rc.1 の PC で、依頼の画像と effort を黙って捨て、候補も返せない。
  // PC を選ぶまでは分からないので、出しておく。
  const caps = pc ? (view.feeds.find((f) => f.deviceId === pc)?.caps ?? null) : null;
  const workerOld = workerTooOld(view.workerCompat ?? null);
  const canAsk = !workerOld && (!pc || !!caps?.asks);
  const canImages = !workerOld && (!pc || !!caps?.images);
  const canEffort = !pc || !!caps?.effort;
  const canExtras = !!pc && !!caps?.launchExtras;
  // opencode は、選んだ PC が caps.agents に opencode を載せているときだけ選べる。
  // 載せていない PC（古い PC、opencode を無効にした PC）は依頼の agent を知らずに Claude を起動してしまうので、段ごと出さず、依頼にも agent を入れない。
  const canOpencode = !!pc && !!caps?.agents?.includes('opencode');
  const oc = canOpencode && agentPicked === 'opencode';
  // Codex も同じ決まり。caps.agents に codex の無い PC には、段ごと出さず、依頼にも agent を入れない。
  const canCodex = !!pc && !!caps?.agents?.includes('codex');
  const cx = canCodex && agentPicked === 'codex';
  const effortSent = canEffort && !oc && !cx ? effort : '';

  // opencode の選択肢は、opencode を選んでいる間だけ問い合わせる。PC はローカルに持った一覧を答える（取りに行かない）。
  const ocKey = oc && pc ? `${pc}\n${sel && !sel.scratch ? sel.id : ''}` : null;
  const ocProject = sel && !sel.scratch ? sel.id : null;
  useEffect(() => {
    if (!ocKey || !pc) return;
    if (workerOld) {
      setOcOptions({ key: ocKey, ok: false });
      return;
    }
    let stale = false;
    asker.agentOptions(pc, ocProject).then(
      (value) => {
        if (!stale) setOcOptions({ key: ocKey, ok: true, value });
      },
      () => {
        if (!stale) setOcOptions({ key: ocKey, ok: false });
      },
    );
    return () => {
      stale = true;
    };
    // 問い合わせは PC とプロジェクトが変わったときだけ出す（asker は画面の間同じ）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ocKey]);
  const ocNow = ocOptions && ocOptions.key === ocKey ? ocOptions : null;
  const ocList = ocNow?.ok ? ocNow.value : null;
  const ocModes = ocList?.modes ?? NO_MODES;
  const ocModels = ocList?.models ?? NO_MODELS;
  // 一覧から消えた値は送らない（PC を選び直した、一覧が変わった）。
  const ocModeSent = ocModes.some((m) => m.id === ocMode) ? ocMode : '';
  const ocModelSent = ocModels.some((m) => m.id === ocModel) ? ocModel : '';
  const ocModelName = ocModels.find((m) => m.id === ocModelSent)?.label ?? '';
  const ocHint = !ocNow ? null : !ocNow.ok || !ocNow.value ? 'モデルの一覧を取得できません。デフォルトで起動します。' : ocNow.value.stale ? 'PC の一覧（更新が古い可能性があります）' : null;
  const ocVersion = ocList?.version ? `${ocList.version} · ${ocList.verified ? '検証済み' : '未検証'}` : undefined;

  // Codex の選択肢は、Codex を選んでいる間だけ問い合わせる。場所に依らないので PC だけが鍵になる。
  const cxKey = cx && pc ? pc : null;
  useEffect(() => {
    if (!cxKey || !pc) return;
    if (workerOld) {
      setCxOptions({ key: cxKey, ok: false });
      return;
    }
    let stale = false;
    asker.codexOptions(pc).then(
      (value) => {
        if (!stale) setCxOptions({ key: cxKey, ok: true, value });
      },
      () => {
        if (!stale) setCxOptions({ key: cxKey, ok: false });
      },
    );
    return () => {
      stale = true;
    };
    // 問い合わせは PC が変わったときだけ出す（asker は画面の間同じ）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cxKey]);
  const cxNow = cxOptions && cxOptions.key === cxKey ? cxOptions : null;
  const cxList = cxNow?.ok ? cxNow.value : null;
  const cxModels = cxList?.models ?? NO_CX_MODELS;
  const cxModelSent = cxModels.some((m) => m.id === cxModel) ? cxModel : '';
  const cxModelName = cxModels.find((m) => m.id === cxModelSent)?.label ?? '';
  // 推論の段階は、選んだモデルのものだけ。モデルが既定のあいだは、どのモデルの段階も選べる（既定のモデルを PC の一覧は教えない）。
  const cxEfforts = useMemo(() => {
    const pickedModel = cxModels.find((m) => m.id === cxModelSent);
    return pickedModel ? pickedModel.efforts : [...new Set(cxModels.flatMap((m) => m.efforts))];
  }, [cxModels, cxModelSent]);
  const cxEffortSent = cxEfforts.includes(cxEffort) ? cxEffort : '';
  const cxHint = !cxNow ? null : !cxNow.ok || !cxNow.value ? 'モデルの一覧を取得できません。デフォルトで起動します。' : cxNow.value.stale ? 'PC の一覧（更新が古い可能性があります）' : null;
  const cxVersion = cxList?.version ? `${cxList.version} · ${cxList.verified ? '検証済み' : '未検証'}` : undefined;
  /** アカウントを使わないエージェント（opencode と Codex）。 */
  const noAccount = oc || cx;

  // worktree は Claude Code の依頼にだけ、名前は選んだエージェントに依らず入れる（どちらも caps.launchExtras のある PC にだけ）。
  const worktreeSent = canExtras && !oc && !cx ? worktree.trim() : '';
  const worktreeBad = worktreeSent !== '' && !MOBILE_WORKTREE_RE.test(worktreeSent);
  const nameSent = canExtras ? convName.trim() : '';
  const extras = { ...(worktreeSent && !worktreeBad ? { worktree: worktreeSent } : {}), ...(nameSent ? { name: nameSent } : {}) };
  const bypass = !noAccount && permissionMode === 'bypassPermissions';

  const tooLong = prompt.length > PROMPT_MAX;
  const left = PROMPT_MAX - prompt.length;
  const hasText = prompt.trim().length > 0 || att.ready.length > 0;
  const imagesBlocked = !canImages && att.items.length > 0;
  const ready = !!sel && (sel.scratch || !!project) && !!pc && (noAccount || !!account) && hasText && !att.busy && !att.failed && !imagesBlocked && !tooLong && !worktreeBad && !submitted;
  const nothing = choices.scratchDeviceIds.length === 0;

  // チップの列（試作 4A）。PC の新規ダイアログと同じ順に並べ、押すと下からシートで選ぶ。
  // エージェントのチップは、選べるエージェントが 2 つ以上あるときだけ出す。
  const worktreeAvail = canExtras && !noAccount;
  const chipKeysRaw: ChipKey[] = [
    'pc',
    ...(canOpencode || canCodex ? (['agent'] as const) : []),
    'project',
    ...(cx ? (['cxPerm', 'cxModel', 'cxEffort'] as const) : oc ? (['ocMode', 'ocModel', 'ocAuto'] as const) : (['account', 'model', ...(canEffort ? ['effort' as const] : []), 'perm', ...(worktreeAvail ? ['worktree' as const] : [])] as const)),
    ...(canExtras && !nameOpen ? (['name'] as const) : []),
  ];
  const chipKeys = chipKeysRaw.join(' ');
  const chipList = useMemo(() => chipKeys.split(' ') as ChipKey[], [chipKeys]);
  // worktree と名前の欄は、チップを押すとチップの列の下に伸びて現れる。
  const fieldKeysRaw = [...(wtOpen && worktreeAvail ? ['worktree'] : []), ...(nameOpen && canExtras ? ['name'] : [])];
  const fieldKeys = fieldKeysRaw.join(' ');
  const fieldList = useMemo(() => (fieldKeys ? fieldKeys.split(' ') : NO_ITEMS), [fieldKeys]);
  const fields = usePresence(fieldList, (k) => k);
  const fullNote = usePresence(cx && cxPerm === 'full-access' ? FULL_ON : NO_ITEMS, (k) => k);
  const autoNote = usePresence(oc && ocAuto ? AUTO_ON : NO_ITEMS, (k) => k);
  const noteShown = usePresence(effortSent === 'xhigh' || effortSent === 'max' ? NOTE_ON : NO_ITEMS, (k) => k);

  const closeSheet = (): void => setSheet((s) => (s ? { ...s, open: false } : s));
  const bump = (k: ChipKey): void => setBumps((b) => ({ ...b, [k]: (b[k] ?? 0) + 1 }));
  /** シートで選んだら、値を替えてシートを閉じ、そのチップだけ薄れから現す。 */
  const choose = (k: ChipKey, fn: () => void) => (): void => {
    fn();
    closeSheet();
    bump(k);
  };

  type Chip = { text: string; dim?: boolean; danger?: boolean; off?: boolean; icon?: ReactNode; dot?: string | null };
  const chipOf = (k: ChipKey): Chip => {
    const dflt = (label: string, v: string): Chip => ({ text: v ? `${label} ${v}` : `${label} ${DEFAULT_LABEL}`, dim: !v });
    switch (k) {
      case 'pc':
        return { text: pc ? pcName : 'PC', dim: !pc, off: pcOptions.length === 0 };
      case 'agent':
        return { text: AGENT_NAMES[cx ? 'codex' : oc ? 'opencode' : 'claude-code'], icon: <AgentIcon kind={cx ? 'codex' : oc ? 'opencode' : 'claude-code'} /> };
      case 'project':
        return { text: !sel ? 'プロジェクト' : sel.scratch ? 'クイックセッション' : project ? projectLabel(project) : 'プロジェクト', dim: !sel };
      case 'account':
        return { text: accountOf ? accountOf.name || accountOf.id : 'アカウント', dim: !accountOf, off: !pc, dot: accountOf ? safeColor(accountOf.color) : undefined };
      case 'model':
        return dflt('モデル', model);
      case 'effort':
        return dflt('effort', effortSent);
      case 'perm':
        return permissionMode ? { text: permissionName(permissionMode), danger: permissionMode === 'bypassPermissions' } : { text: `権限 ${DEFAULT_LABEL}`, dim: true };
      case 'worktree':
        return worktree.trim() ? { text: `worktree ${worktree.trim()}`, danger: worktreeBad } : { text: 'worktree なし', dim: true };
      case 'ocMode':
        return dflt('モード', ocModeSent);
      case 'ocModel':
        return dflt('モデル', ocModelName);
      case 'ocAuto':
        return ocAuto ? { text: '自動承認 オン', danger: true } : { text: '自動承認 オフ', dim: true };
      case 'cxPerm':
        return { text: CODEX_PERMISSION_TEXT[cxPerm].name, danger: cxPerm === 'full-access' };
      case 'cxModel':
        return dflt('モデル', cxModelName);
      case 'cxEffort':
        return dflt('推論', cxEffortSent);
      case 'name':
        return { text: '＋' };
    }
  };
  const onChip = (k: ChipKey): void => {
    if (k === 'name') setNameOpen(true);
    else if (k === 'worktree') {
      if (wtOpen) document.getElementById(worktreeId)?.focus();
      else setWtOpen(true);
    } else setSheet({ kind: k, open: true });
  };

  /** シートの題と中身。 */
  const sheetOf = (k: SheetKey): { title: string; body: ReactNode } => {
    switch (k) {
      case 'project':
        return { title: 'プロジェクト', body: <ProjectPicker projects={choices.projects} sel={sel} names={names} onPick={(s) => choose('project', () => setSel(s))()} /> };
      case 'pc':
        return {
          title: 'PC',
          body: (
            <PickList label="PC">
              {[...usablePcs, ...pcOptions.filter((d) => refusing.has(d))].map((d) => {
                const n = running.get(d) ?? 0;
                const no = refusing.has(d);
                return <Choice key={d} checked={pc === d} disabled={no} onPick={choose('pc', () => setPcPicked(d))} title={names.get(d) ?? d} sub={no ? '起動を受けない' : n > 0 ? `実行中 ${n}` : undefined} />;
              })}
            </PickList>
          ),
        };
      case 'agent':
        return {
          title: 'エージェント',
          body: (
            <PickList label="エージェント">
              <Choice checked={!noAccount} onPick={choose('agent', () => setAgentPicked('claude-code'))} title={AGENT_NAMES['claude-code']} icon={<AgentIcon kind="claude-code" />} />
              {canCodex && <Choice checked={cx} onPick={choose('agent', () => setAgentPicked('codex'))} title={AGENT_NAMES.codex} badge="ベータ" sub={cx ? cxVersion : undefined} icon={<AgentIcon kind="codex" />} />}
              {canOpencode && <Choice checked={oc} onPick={choose('agent', () => setAgentPicked('opencode'))} title={AGENT_NAMES.opencode} badge="ベータ" sub={oc ? ocVersion : undefined} icon={<AgentIcon kind="opencode" />} />}
            </PickList>
          ),
        };
      case 'account':
        return {
          title: 'アカウント',
          body: (
            <>
              {accounts.length === 0 && <p className="ns-hint">{pcName} にアカウントがありません</p>}
              <PickList label="アカウント">
                {accounts.map((a) => (
                  <Choice key={`${pc}:${a.id}`} checked={account === a.id} onPick={choose('account', () => setAcctPicked(a.id))} title={a.name || a.id} dot={safeColor(a.color)} sub={accountUsageSub(a)} />
                ))}
              </PickList>
            </>
          ),
        };
      case 'model':
        return {
          title: 'モデル',
          body: (
            <PickList label="モデル">
              {MODEL_OPTIONS.map((m) => (
                <Choice key={m} value={m} checked={model === m} onPick={choose('model', () => setModel(m))} title={m || DEFAULT_LABEL} />
              ))}
            </PickList>
          ),
        };
      case 'effort':
        return {
          title: 'effort',
          body: (
            <PickList label="effort">
              {EFFORT_OPTIONS.map((v) => (
                <Choice key={v} value={v} checked={effort === v} onPick={choose('effort', () => setEffort(v))} title={v || DEFAULT_LABEL} />
              ))}
            </PickList>
          ),
        };
      case 'perm':
        return {
          title: '権限モード',
          body: (
            <PickList label="権限モード">
              {PERMISSION_OPTIONS.map((v) => (
                <Choice key={v} value={v} checked={permissionMode === v} onPick={choose('perm', () => setPermissionMode(v))} title={permissionName(v)} danger={v === 'bypassPermissions'} />
              ))}
            </PickList>
          ),
        };
      case 'cxPerm':
        return {
          title: '権限',
          body: (
            <PickList label="権限">
              {CODEX_PERMISSIONS.map((v) => (
                <Choice key={v} value={v} checked={cxPerm === v} onPick={choose('cxPerm', () => setCxPerm(v))} title={CODEX_PERMISSION_TEXT[v].name} sub={CODEX_PERMISSION_TEXT[v].note} danger={v === 'full-access'} />
              ))}
            </PickList>
          ),
        };
      case 'cxModel':
        return {
          title: 'モデル',
          body: (
            <>
              {cxHint && <p className="ns-hint">{cxHint}</p>}
              <PickList label="モデル">
                <Choice value="" checked={cxModelSent === ''} onPick={choose('cxModel', () => setCxModel(''))} title={DEFAULT_LABEL} />
                {cxModels.map((m) => (
                  <Choice key={m.id} value={m.id} checked={cxModelSent === m.id} onPick={choose('cxModel', () => setCxModel(m.id))} title={m.label} />
                ))}
              </PickList>
            </>
          ),
        };
      case 'cxEffort':
        return {
          title: '推論の強さ',
          body: (
            <PickList label="推論の強さ">
              <Choice value="" checked={cxEffortSent === ''} onPick={choose('cxEffort', () => setCxEffort(''))} title={DEFAULT_LABEL} />
              {cxEfforts.map((e) => (
                <Choice key={e} value={e} checked={cxEffortSent === e} onPick={choose('cxEffort', () => setCxEffort(e))} title={e} />
              ))}
            </PickList>
          ),
        };
      case 'ocMode':
        return {
          title: 'モード',
          body: (
            <PickList label="モード">
              <Choice value="" checked={ocModeSent === ''} onPick={choose('ocMode', () => setOcMode(''))} title={DEFAULT_LABEL} />
              {ocModes.map((m) => (
                <Choice key={m.id} value={m.id} checked={ocModeSent === m.id} onPick={choose('ocMode', () => setOcMode(m.id))} title={m.id} />
              ))}
            </PickList>
          ),
        };
      case 'ocModel':
        return {
          title: 'モデル',
          body: (
            <>
              {ocHint && <p className="ns-hint">{ocHint}</p>}
              <PickList label="モデル">
                <Choice stack value="" checked={ocModelSent === ''} onPick={choose('ocModel', () => setOcModel(''))} title={DEFAULT_LABEL} sub={ocList?.defaultModel ?? undefined} />
                {ocModels.map((m) => (
                  <Choice key={m.id} stack value={m.id} checked={ocModelSent === m.id} onPick={choose('ocModel', () => setOcModel(m.id))} title={m.label} sub={modelSub(m)} />
                ))}
              </PickList>
            </>
          ),
        };
      case 'ocAuto':
        return {
          title: '自動承認',
          body: (
            <PickList label="自動承認">
              <Choice value="off" checked={!ocAuto} onPick={choose('ocAuto', () => setOcAuto(false))} title="オフ" />
              <Choice value="on" checked={ocAuto} onPick={choose('ocAuto', () => setOcAuto(true))} title="オン（--auto）" danger />
            </PickList>
          ),
        };
    }
  };
  const sheetNow = sheet ? sheetOf(sheet.kind) : null;

  const start = (): void => {
    if (!ready || !sel || !pc || (!noAccount && !account)) return;
    setSubmitted(true);
    saveLastLaunch({ project: sel.scratch ? { scratch: true } : { scratch: false, id: sel.id }, pc, account, agent: cx ? 'codex' : oc ? 'opencode' : 'claude-code' });
    const images = att.ready;
    const imageRefs = images.length > 0 ? { images: images.map((i) => ({ n: i.n, mime: i.mime, bytes: i.data.length })) } : {};
    const target = { projectId: sel.scratch ? null : sel.id, scratch: sel.scratch };
    onLaunch(
      {
        targetDevice: pc,
        pcName,
        projectName: sel.scratch ? null : (project?.name || project?.id || null),
        accountId: noAccount ? '' : account!,
        accountName: !noAccount && accountOf ? accountOf.name || accountOf.id : null,
        accountColor: !noAccount && accountOf ? safeColor(accountOf.color) : null,
        // opencode の依頼は、アカウントと権限モードを空にし、effort を入れない（PC はこれが崩れた依頼を断る）。
        // Codex の依頼も、アカウントは空にする。権限は permissionMode に Codex の 3 段のどれかを入れ、effort は推論の段階を入れる（PC が写す先は mode と effort）。
        payload: cx
          ? {
              ...target,
              accountId: '',
              permissionMode: cxPerm,
              model: cxModelSent,
              ...(cxEffortSent ? { effort: cxEffortSent } : {}),
              prompt,
              ...imageRefs,
              agent: 'codex',
              ...(nameSent ? { name: nameSent } : {}),
            }
          : oc
          ? {
              ...target,
              accountId: '',
              permissionMode: '',
              model: ocModelSent,
              prompt,
              ...imageRefs,
              agent: 'opencode',
              ...(ocModeSent ? { mode: ocModeSent } : {}),
              ...(ocAuto ? { autoApprove: true } : {}),
              ...(nameSent ? { name: nameSent } : {}),
            }
          : {
              ...target,
              accountId: account!,
              permissionMode,
              model,
              ...(effortSent ? { effort: effortSent } : {}),
              prompt,
              ...imageRefs,
              ...extras,
            },
        skewMs: view.skewMs,
        id: launchId,
        ...(images.length > 0 ? { images } : {}),
      },
      key,
    );
  };

  const label = !sel
    ? 'プロジェクトを選んでください'
    : !pc
      ? 'PC を選んでください'
      : !noAccount && !account
        ? 'アカウントを選んでください'
        : imagesBlocked
          ? 'この PC では画像を添付できません'
          : att.failed
            ? '送信できなかった画像があります'
            : att.busy
              ? '画像の送信中…'
              : bypass
                ? 'Bypass permissions で起動'
                : `${pcName} で始める`;

  return (
    <div className={`ns ${leaving ? 'leaving' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} inert={leaving}>
      <header className="ns-head">
        <button type="button" className="ns-close" onClick={onClose}>
          閉じる
        </button>
        <h1 className="ns-title" id={titleId}>
          新しい会話
        </h1>
        <span aria-hidden="true" />
      </header>

      <div className="ns-scroll">
        {nothing ? (
          <p className="strip warn m-fade" role="status">
            新しい会話を受けられる PC がありません。PC の hangar が実行中か、クラウドに接続しているかを確認してください。
          </p>
        ) : (
          <fieldset className="ns-form" disabled={submitted}>
            <section className="ns-sec">
              <label className="vh" htmlFor={promptId}>
                初期プロンプト
              </label>
              <Composer
                id={promptId}
                value={prompt}
                onChange={setPrompt}
                asker={asker}
                pc={pc}
                pcName={pcName}
                projectId={sel && !sel.scratch ? sel.id : null}
                projectName={project ? project.name || project.id : null}
                accountId={noAccount ? null : account}
                accountName={!noAccount && accountOf ? accountOf.name || accountOf.id : null}
                agent={cx ? 'codex' : oc ? 'opencode' : undefined}
                attachments={att}
                canAsk={canAsk}
                canAttach={canImages}
              />
              {tooLong ? (
                <p className="ns-limit over m-fade" role="status">
                  {`${(-left).toLocaleString('en-US')} 字多い`}
                </p>
              ) : left < PROMPT_NEAR ? (
                <p className="ns-limit m-fade">あと {left.toLocaleString('en-US')} 字</p>
              ) : null}
            </section>

            <div className="chips">
              {chipList.map((k) => {
                const c = chipOf(k);
                const cls = ['chip', 'm-fade', k === 'name' ? 'plus' : '', c.dim ? 'dim' : '', c.danger ? 'danger' : ''].filter(Boolean).join(' ');
                return (
                  <button key={`${k}:${bumps[k] ?? 0}`} type="button" className={cls} data-chip={k} disabled={c.off} aria-haspopup={k === 'name' || k === 'worktree' ? undefined : 'dialog'} aria-label={k === 'name' ? '名前を追加' : undefined} onClick={() => onChip(k)}>
                    {c.dot !== undefined && <span className="acct-dot" style={c.dot ? { background: c.dot } : undefined} aria-hidden="true" />}
                    {c.icon !== undefined && <span aria-hidden="true">{c.icon}</span>}
                    {c.text}
                  </button>
                );
              })}
            </div>

            {fields.map((f) => (
              <Fold key={f.key} phase={f.phase}>
                {f.key === 'worktree' ? (
                  <input id={worktreeId} className="input" aria-label="worktree" value={worktree} placeholder="worktree の名前" aria-invalid={worktreeBad || undefined} autoFocus autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => setWorktree(e.target.value)} />
                ) : (
                  <input id={nameId} className="input" aria-label="名前" value={convName} placeholder="名前" maxLength={MOBILE_LAUNCH_NAME_MAX} autoFocus onChange={(e) => setConvName(e.target.value)} />
                )}
              </Fold>
            ))}

            {noteShown.map((n) => (
              <Fold key={n.key} phase={n.phase}>
                <p className="strip warn" role="note">
                  xhigh と max は考える時間が長く、使用量が増えます。
                </p>
              </Fold>
            ))}
            {fullNote.map((n) => (
              <Fold key={n.key} phase={n.phase}>
                <p className="strip danger" role="note">
                  {launchJa['launch.codexPermission.fullAccessWarn']}
                </p>
              </Fold>
            ))}
            {autoNote.map((n) => (
              <Fold key={n.key} phase={n.phase}>
                <p className="strip danger" role="note">
                  deny 以外をすべて許可
                </p>
              </Fold>
            ))}
          </fieldset>
        )}
      </div>

      <div className="ns-bar">
        <div className="ns-bar-in">
          <button type="button" className={`ns-start${ready && bypass ? ' danger' : ''}`} disabled={!ready} onClick={start}>
            {label}
          </button>
        </div>
      </div>

      <BottomSheet open={!!sheet?.open} title={sheetNow?.title ?? ''} closeText="閉じる" closeLabel="一覧を閉じる" onClose={closeSheet}>
        {sheetNow?.body}
      </BottomSheet>
    </div>
  );
}

/** シートの中の選択肢の並び。 */
function PickList({ label, children }: { label: string; children: ReactNode }): ReactNode {
  return (
    <div role="radiogroup" aria-label={label} className="pick-list">
      {children}
    </div>
  );
}
