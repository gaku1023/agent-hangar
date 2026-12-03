import { describe, expect, it } from 'vitest';
import { splitSentImages } from './chatImages.ts';

describe('splitSentImages（PC が文の末尾に足した画像のパスの行を外す）', () => {
  it('末尾の空行の後の drops の画像のパスを数え、本文だけを返す', () => {
    const text = 'この 2 枚と同じ並びに\n\n/Users/me/.agent-hangar/drops/1796318811262-0-phone-chat-1.jpg\n/Users/me/.agent-hangar/drops/1796318811262-0-phone-chat-2.jpg';
    expect(splitSentImages(text)).toEqual({ body: 'この 2 枚と同じ並びに', images: 2 });
  });

  it('引用符で包んだパス、Windows のパス、ほかの PC とスマホの起動の画像も数える', () => {
    const text = "見て\n\n'/Users/my name/.agent-hangar/drops/1-0-peer-1.png'\nC:\\Users\\me\\.agent-hangar\\drops\\2-0-phone-1.webp\n\"C:\\Users\\a b\\.agent-hangar\\drops\\3-1-phone-chat-3.jpeg\"";
    expect(splitSentImages(text)).toEqual({ body: '見て', images: 3 });
  });

  it('本文が空なら、パスだけの文を本文の空と枚数にする', () => {
    expect(splitSentImages('/h/.agent-hangar/drops/1-0-phone-chat-1.jpg')).toEqual({ body: '', images: 1 });
  });

  it('画像でないパス、drops の外、途中の段落、一部だけがパスの段落は外さない', () => {
    for (const text of [
      'ここ\n\n/Users/me/src/app.ts',
      'ここ\n\n/Users/me/pics/1-0-phone-chat-1.jpg',
      '/h/.agent-hangar/drops/1-0-phone-chat-1.jpg\n\nその後の文',
      'ここ\n\n/h/.agent-hangar/drops/1-0-phone-chat-1.jpg\nと書いた',
      'ふつうの文',
    ]) {
      expect(splitSentImages(text), text).toEqual({ body: text, images: 0 });
    }
  });
});
