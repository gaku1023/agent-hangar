/**
 * PC 名のラベル（.pc-pill）に出す短い名前。mDNS の末尾の `.local` は、どの Mac にも付くのでラベルでは落とす。
 * 全文はラベルの title に残す。
 */
export function pillName(name: string): string {
  const short = name.replace(/\.local\.?$/i, '');
  return short === '' ? name : short;
}
