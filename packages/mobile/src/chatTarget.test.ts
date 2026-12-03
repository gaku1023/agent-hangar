import { describe, expect, it } from 'vitest';
import { chatTargetOf, chatTargetOfLaunch, chatTargetOfNotice } from './chatTarget.ts';
import type { InboxView, Row } from './inbox.ts';

const row = { sessionId: 's-1', deviceId: 'pc-1', deviceName: 'Mac', projectName: 'alpha', title: '題', agent: null, rcUrl: null } as unknown as Row;
const view = (launch?: false): InboxView =>
  ({ feeds: [{ deviceId: 'pc-1', deviceName: 'Mac', caps: { asks: true, images: true, effort: true, chat: { input: true }, ...(launch === false ? { launch } : {}) } }], waiting: [row], running: [], returning: [], doneToday: [] }) as unknown as InboxView;

describe('会話のページの宛先の images（会話の送信に画像を添えられるか）', () => {
  it('caps.chat.images が真の PC だけ images を真にする', () => {
    expect(chatTargetOf(view(), row)!.images).toBe(false);
    const withImages = { ...view(), feeds: [{ deviceId: 'pc-1', deviceName: 'Mac', caps: { asks: true, images: true, effort: true, chat: { input: true, images: true } } }] } as unknown as InboxView;
    expect(chatTargetOf(withImages, row)!.images).toBe(true);
  });
});

describe('会話のページの宛先の launch（スマホからの再開を受けるか）', () => {
  it('caps.launch が false の PC は launch を偽に、それ以外は真にする', () => {
    expect(chatTargetOf(view(false), row)!.launch).toBe(false);
    expect(chatTargetOf(view(), row)!.launch).toBe(true);
  });

  it('起動後のシートと通知から開く宛先も同じ', () => {
    const l = { sessionId: 's-9', deviceId: 'pc-1', deviceName: 'Mac', projectName: 'alpha', title: '', agent: null };
    expect(chatTargetOfLaunch(view(false), l)!.launch).toBe(false);
    expect(chatTargetOfLaunch(view(), l)!.launch).toBe(true);
    expect(chatTargetOfNotice(view(false), { id: 's-9', deviceId: 'pc-1' } as never)!.launch).toBe(false);
  });
});
