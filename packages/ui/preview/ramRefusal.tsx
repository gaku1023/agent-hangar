// RAM の上限による断りを、本物の部品で出すページ（撮るとき用）。
// `npm run dev -w @agent-hangar/ui` のあと /preview/ramRefusal.html を開く。
// 本番の bundle には入らない。値はすべて作り物である。
// ?motion=off で動きを止めた形。
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import '../src/styles/tokens.css';
import '../src/styles/base.css';
import '../src/styles/workbench.css';
import '../src/styles/controls.css';
import '../src/styles/transcript.css';
import { BYTES_PER_GB, translator, type LaunchPrepDto } from '@agent-hangar/shared';
import { ActionRoot } from '../src/action/chain.tsx';
import { presentLaunchPrep } from '../src/presenters/launchPrep.ts';
import { LaunchPrepFailed } from '../src/views/LaunchPrepBox.tsx';
import { renderItem } from '../src/views/Transcript.tsx';
import { TranslateContext, type TranslateApi } from '../src/views/translateMsg.tsx';
import { LanguageRoot } from '../src/views/primitives/language.tsx';

const params = new URLSearchParams(location.search);
if (params.get('motion') === 'off') document.documentElement.style.setProperty('--dur', '0ms');
const t = translator('ja');
const GB = BYTES_PER_GB;
const refusal = { code: 'ram-limit' as const, limitBytes: 32 * GB, totalBytes: 21.5 * GB, needBytes: 16 * GB };
const prep: LaunchPrepDto = {
  key: 'preview-key', phase: 'failed', startedAt: 0, endedAt: 1, ask: null, reason: 'RAM limit exceeded',
  refusal: { ...refusal, model: 'qwen3.8-27b' },
  steps: [{ id: '1', kind: 'local-model', target: 'qwen3.8-27b', action: 'load', state: 'failed', fromContext: null, toContext: 65_536, startedAt: 0, endedAt: 1, reason: null }],
};
const view = presentLaunchPrep(prep, t, null);
const api: TranslateApi = { cached: () => null, translate: async () => ({ refusal: { ...refusal, limitBytes: 16 * GB, totalBytes: 14 * GB, needBytes: 4 * GB } }) };

function Page() {
  return (
    <LanguageRoot language="ja">
      <ActionRoot onAction={(a) => { (window as unknown as { __last: unknown }).__last = a; }}>
        <div style={{ width: 560, padding: 24, display: 'flex', flexDirection: 'column', gap: 32 }}>
          <div data-scene="launch"><LaunchPrepFailed reason={view.failure} title={view.failureTitle} detail={view.failureDetail} action={view.failureAction} /></div>
          <div data-scene="translate">
            <TranslateContext.Provider value={api}>
              {renderItem('s1', { kind: 'assistant', seq: 1, text: 'I delayed the removal until the next sync, so the row no longer jumps.', when: '10:00' })}
            </TranslateContext.Provider>
          </div>
        </div>
      </ActionRoot>
    </LanguageRoot>
  );
}

createRoot(document.getElementById('root')!).render(<Page />);
