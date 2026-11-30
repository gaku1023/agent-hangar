import { useState } from 'react';

/**
 * 遅れて届いたか。同じ scope（セッションなど）のまま key が替わった間だけ真になる。
 * 開いた直後と、scope を替えた直後は偽（最初からあるものは動かさない）。
 * 真は scope が替わるまで保つ。印が途中で外れると、再生している動きが切れるためである。
 * 要素は key で作り直されるので、真の印を付けた作り直しの 1 回だけが動く（styles の [data-late='true']）。
 */
export function useLate(scope: string, key: string): boolean {
  const [s, setS] = useState({ scope, key, late: false });
  if (s.scope !== scope) { setS({ scope, key, late: false }); return false; }
  if (s.key !== key) { setS({ scope, key, late: true }); return true; }
  return s.late;
}
