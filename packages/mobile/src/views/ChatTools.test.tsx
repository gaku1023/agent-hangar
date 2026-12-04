// @vitest-environment jsdom
import type { PeerChatItem } from '@agent-hangar/shared';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { groupChat, ToolGroup } from './ChatTools.tsx';
import { Markdown } from './Markdown.tsx';

afterEach(cleanup);

const tool = (uuid: string, name: string, summary: string, ok = true): PeerChatItem => ({ uuid, at: 1, kind: 'tool', text: summary, tool: { name, summary, ok } });
const say = (uuid: string, text: string): PeerChatItem => ({ uuid, at: 1, kind: 'assistant', text });
const think = (uuid: string): PeerChatItem => ({ uuid, at: 1, kind: 'thinking', text: '考える' });

describe('groupChat', () => {
  it('続けて呼んだツールと思考を 1 つにまとめ、返答や利用者の文で切る', () => {
    const rows = groupChat([say('a', 'x'), think('t'), tool('b', 'Read', 'f'), tool('c', 'Bash', 'npm test', false), say('d', 'y'), tool('e', 'Bash', 'git status')]);
    expect(rows.map((r) => (r.kind === 'tools' ? `T:${r.items.map((i) => i.uuid).join('')}` : r.item.uuid))).toEqual(['a', 'T:tbc', 'd', 'T:e']);
    expect(rows[0]!.key).toBe('a');
    expect(rows[1]!.key).toBe('t');
  });

  it('許可・質問の付いた項目はまとめない', () => {
    const ask: PeerChatItem = { ...tool('q', 'Bash', 'rm'), ask: { askId: 'k', kind: 'permission', tool: 'Bash', options: [], multi: false, allowText: false } };
    const rows = groupChat([tool('a', 'Read', 'f'), ask, tool('b', 'Read', 'g')]);
    expect(rows.map((r) => r.kind)).toEqual(['tools', 'item', 'tools']);
  });
});

describe('ToolGroup', () => {
  it('最初は閉じていて回数と失敗の数だけを出し、押すと 1 件ずつ開く', () => {
    render(<ToolGroup items={[think('t'), tool('b', 'Read', 'a.ts'), tool('c', 'Bash', 'npm test', false)]} cls="" style={undefined} />);
    const head = screen.getByRole('button');
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(head.textContent).toContain('ツール呼び出し 2 回');
    expect(head.textContent).toContain('失敗 1');
    expect(screen.queryByText('Read a.ts')).toBeNull();
    fireEvent.click(head);
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Read a.ts')).toBeTruthy();
    expect(screen.getByText('考える')).toBeTruthy();
  });
});

describe('Markdown', () => {
  it('見出し・太字・箇条書き・コードを要素で描き、記号を残さない', () => {
    const { container } = render(<Markdown text={'## 題\n- **太字** と `code`\n  - 入れ子\n\n```\nnpm test\n```'} />);
    expect(container.querySelector('h2')?.textContent).toBe('題');
    expect(container.querySelector('li strong')?.textContent).toBe('太字');
    expect(container.querySelector('li code')?.textContent).toBe('code');
    expect(container.querySelector('li li')?.textContent).toBe('入れ子');
    expect(container.querySelector('pre code')?.textContent).toBe('npm test');
    expect(container.textContent).not.toContain('**');
  });

  it('http のリンクだけを開けるようにする', () => {
    const { container } = render(<Markdown text={'[外](https://example.com) と [中](hangar://session/x)'} />);
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(container.querySelector('a')?.getAttribute('target')).toBe('_blank');
  });
});
