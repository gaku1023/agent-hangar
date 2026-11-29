import { createContext } from 'react';
import type { ResidentBridge } from '../runtime/resident.ts';

/**
 * 設定の「全般」の常駐の節が、デスクトップの殻に頼む口。
 * 設定は殻が持ちサーバを通らないので、操作の道（UiAction）ではなく Context で配る。
 * 殻の無い環境（ブラウザ、部品だけの試験）では null で、節を出さない。
 */
export const ResidentContext = createContext<ResidentBridge | null>(null);
