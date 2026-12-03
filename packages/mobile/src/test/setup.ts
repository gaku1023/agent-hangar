import '@testing-library/jest-dom/vitest';
import 'fake-indexeddb/auto';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// vitest の globals を使わないので、Testing Library の自動 cleanup が効かない。試験ごとに描画した木を外す。
// 新しい会話の画面は、始めると前回の構成を localStorage に残す。次の試験の初期値に混ざらないよう、試験ごとに消す。
afterEach(() => {
  cleanup();
  localStorage.removeItem('hangar.mobile.lastLaunch');
});
