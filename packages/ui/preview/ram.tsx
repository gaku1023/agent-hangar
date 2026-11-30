// 設定の「RAM」の節を、本物の部品で出すページ（撮るとき用）。
// `npm run dev -w @agent-hangar/ui` のあと /preview/ram.html を開く。
// 本番の bundle には入らない。値はすべて作り物である。
// ?limit=上限（GB。省くと上限なし）。?motion=off で動きを止めた形。
// 操作は手元の値だけを替える。止めるボタンで行が消え、上限の線とスイッチで上限が動く。
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '../src/styles/tokens.css';
import '../src/styles/base.css';
import '../src/styles/workbench.css';
import '../src/styles/controls.css';
import '../src/styles/settings.css';
import '../src/styles/ram.css';
import { BYTES_PER_GB, translator, type RamItem, type RamSnapshot, type UiAction } from '@agent-hangar/shared';
import { ActionRoot } from '../src/action/chain.tsx';
import { presentRam, ramTocState } from '../src/presenters/ram.ts';
import { Icon } from '../src/views/primitives/Icon.tsx';
import { LanguageRoot } from '../src/views/primitives/language.tsx';
import { RamSection } from '../src/views/RamSection.tsx';

const params = new URLSearchParams(location.search);
if (params.get('motion') === 'off') document.documentElement.style.setProperty('--dur', '0ms');
const t = translator('ja');
const GB = BYTES_PER_GB;
const MIN = 60_000;
const startedAt = Date.now();
const item = (over: Partial<RamItem> & Pick<RamItem, 'id' | 'name' | 'bytes'>): RamItem => ({ kind: 'lmstudio', source: 'LM Studio', owned: true, busy: false, lastUsedAt: startedAt - 3 * MIN, ...over });
const FIRST: RamItem[] = [
  item({ id: 'translate', kind: 'translate', name: '翻訳（plamo-translate）', source: 'MLX', bytes: 2.6 * GB }),
  item({ id: 'lmstudio:a', name: 'qwen3.8-27b', bytes: 16 * GB, busy: true, lastUsedAt: startedAt - MIN }),
  item({ id: 'voice', kind: 'voice', name: '音声（hangar-voice）', source: 'Apple の音声認識', bytes: 0.1 * GB, lastUsedAt: startedAt - 40 * MIN }),
  item({ id: 'lmstudio:b', name: 'gemma-4-12b', bytes: 8.2 * GB, owned: false, lastUsedAt: null }),
  item({ id: 'engine:vv', kind: 'engine', name: 'VOICEVOX', source: 'エンジン', bytes: 1.4 * GB, owned: false, lastUsedAt: null }),
];

function Page() {
  const [items, setItems] = useState(FIRST);
  const [limit, setLimit] = useState<number | null>(params.get('limit') ? Number(params.get('limit')) : null);
  const snap: RamSnapshot = useMemo(() => ({ physicalBytes: 64 * GB, limitBytes: limit === null ? null : limit * GB, items, at: Date.now() }), [items, limit]);
  const onAction = (a: UiAction) => {
    if (a.type === 'ram.stop') setItems((xs) => xs.filter((x) => x.id !== a.id));
    if (a.type === 'settings.update' && 'ramLimitGb' in a.patch) setLimit((a.patch.ramLimitGb as number | null | undefined) ?? null);
  };
  useEffect(() => { (window as unknown as { __ram: unknown }).__ram = { grow: () => setItems((xs) => xs.map((x) => (x.id === 'translate' ? { ...x, bytes: 16 * GB } : x))) }; }, []);
  const ram = presentRam(snap, limit, t, Date.now());
  const toc = ramTocState(snap, limit, t);
  return (
    <LanguageRoot language="ja">
      <ActionRoot onAction={onAction}>
        <div className="screen settings-screen" style={{ padding: 24 }}>
          <div className="settings-layout">
            <nav className="settings-toc">
              <button type="button" className="settings-toc-item"><Icon name="usage" /><span className="settings-toc-text"><span className="settings-toc-t">使用量</span><span className="settings-toc-s">直近 30 日 · 128 セッション</span></span></button>
              <button type="button" className="settings-toc-item" aria-current="page"><Icon name="memory" /><span className="settings-toc-text"><span className="settings-toc-t">RAM</span><span className="settings-toc-s" data-tone={toc.tone}>{toc.state}</span></span></button>
            </nav>
            <div className="settings-page">
              <div className="settings-group">
                <h2 className="settings-group-h">RAM</h2>
                <RamSection ram={ram} />
              </div>
            </div>
          </div>
        </div>
      </ActionRoot>
    </LanguageRoot>
  );
}

createRoot(document.getElementById('root')!).render(<Page />);
