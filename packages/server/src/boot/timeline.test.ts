import { describe, expect, it } from 'vitest';
import { BootTimeline } from './timeline.ts';

describe('BootTimeline', () => {
  it('区切りごとに前の区切りからの経過を秒で並べ、最初の区切りはプロセスの開始から数える', () => {
    const t = new BootTimeline(120);
    t.mark('db', 150);
    t.mark('listen', 152);
    t.mark('index', 400);
    expect(t.format()).toBe('import 0.12s, db 0.03s, listen 0.00s, index 0.25s');
  });
  it('起動の全体はプロセスの開始からではなく、最初の区切りから数える', () => {
    const t = new BootTimeline(120);
    t.mark('index', 520);
    expect(t.sinceStart(620)).toBe(500);
  });
});
