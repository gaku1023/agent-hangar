import type { PeerDeviceDto } from '@agent-hangar/shared';
import { peerMark } from '../presenters/peerChoice.ts';
import { Icon } from './primitives/Icon.tsx';
import { useT } from './primitives/language.tsx';
import { Listbox } from './primitives/Listbox.tsx';
import type { ListboxOption } from './primitives/listboxModel.ts';

/** 「この PC」の行の値。ほかの PC の id と重ならない。 */
const HERE = ':here';

/**
 * 新しいセッションのダイアログの、見出しの右にある PC のメニュー（案 1C）。
 * 「この PC」とほかの PC を並べ、頼めない PC（つながらない、古い版）にはラベルの 1 語を添える。頼めない PC も選べて、そのときは起動のボタンが押せない。
 * 選んだ PC で使えない項目は、ダイアログの各チップが末尾に集めて薄くする（useLaunchChoice）。
 */
export function PcMenu(props: { peers: PeerDeviceDto[]; value: string | null; onChange: (id: string | null) => void }) {
  const t = useT();
  const tagOf = (p: PeerDeviceDto): string | undefined => {
    const m = peerMark(p);
    return m === null ? undefined : t(m === 'offline' ? 'newSession.pc.offline' : m === 'worker-outdated' ? 'newSession.pc.workerOutdated' : 'newSession.pc.outdated');
  };
  const options: ListboxOption[] = [
    { value: HERE, label: t('newSession.pc.here'), icon: 'otherPc' },
    ...props.peers.map((p) => ({ value: p.id, label: p.name, icon: 'otherPc' as const, ...(tagOf(p) ? { tag: tagOf(p)! } : {}) })),
  ];
  // 選んだ PC に頼めなければ、このチップが起動を止めている。赤い枠線にし、押せない起動を押すと揺れる（NewSessionDialog）。
  const chosen = props.peers.find((p) => p.id === props.value);
  const blocking = chosen !== undefined && peerMark(chosen) !== null;
  return (
    <Listbox id="new-session-pc" label={t('newSession.pc.label')} value={props.value ?? HERE} options={options} onChange={(v) => props.onChange(v === HERE ? null : v)}
      minWidth={Math.max(240, ...props.peers.map((p) => p.name.length * 9 + 110 + (tagOf(p) ? 110 : 0)))} align="end" faceClassName="set-chip pc-menu" {...(blocking ? { faceProps: { 'data-blocking': 'true' } } : {})}
      renderFace={(sel) => (
        <>
          <Icon name="otherPc" /><span className="set-chip-value">{sel?.label ?? ''}</span>
          {sel?.tag && <span className="listbox-tag">{sel.tag}</span>}
          <Icon name="chevronDown" />
        </>
      )} />
  );
}
