/**
 * 起動の区切りごとの経過を控え、起動の終わりの 1 行に添える（server.ts の「agent-hangar ready in」の行）。
 * 起動が遅いときに、どの段で止まったかをログだけで切り分けるためである（2026-11-30。マイグレーションの前の控えが 10〜40 秒止めていた）。
 * 時刻は performance.now()（プロセスの開始からのミリ秒）で受ける。最初の区切り（import）はプロセスの開始から、以降は前の区切りから数える。
 */
export class BootTimeline {
  private readonly marks: { name: string; at: number }[];

  /** startAt は startServer に入った時刻。そこまでが Node の起動とモジュールの読み込みである。 */
  constructor(private readonly startAt: number) {
    this.marks = [{ name: 'import', at: startAt }];
  }

  mark(name: string, at: number = performance.now()): void {
    this.marks.push({ name, at });
  }

  /** startServer に入ってからの経過（ミリ秒）。従来の「ready in」の数と同じ数え方である。 */
  sinceStart(at: number = performance.now()): number {
    return at - this.startAt;
  }

  format(): string {
    return this.marks.map((m, i) => `${m.name} ${((m.at - (i === 0 ? 0 : this.marks[i - 1]!.at)) / 1000).toFixed(2)}s`).join(', ');
  }
}
