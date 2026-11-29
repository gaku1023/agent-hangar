import { createContext } from 'react';
import type { ResidentBridge } from '../runtime/resident.ts';

/**
 * 設定の「全般」の常駐の節が、デスクトップアプリの Rust 側に頼む口。
 * 設定はRust 側が持ちサーバを通らないので、操作の道（UiAction）ではなく Context で配る。
 * Rust 側の無い環境（ブラウザ、部品だけの試験）では null で、節を出さない。
 */
export const ResidentContext = createContext<ResidentBridge | null>(null);
