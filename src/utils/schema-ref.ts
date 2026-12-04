const SCHEMA_REF_PREFIX = '#/components/schemas/';

/**
 * 從 `$ref` 取出 components.schemas 的 key
 *
 * `$ref` 是 URI fragment 形式的 JSON Pointer，非 ASCII 名稱可能被 percent-encode
 * （例如 Apifox 匯出的 `#/components/schemas/%E5%BB%A3%E5%91%8A`），
 * 需先 URI 解碼，再還原 JSON Pointer 的 `~1`（/）與 `~0`（~）跳脫。
 *
 * @returns schema key；不是指向 components.schemas 的 `$ref` 時回傳 null
 */
export function getSchemaNameFromRef(ref: string): string | null {
  if (!ref.startsWith(SCHEMA_REF_PREFIX)) return null;

  const encodedName = ref.slice(SCHEMA_REF_PREFIX.length);
  let name: string;
  try {
    name = decodeURIComponent(encodedName);
  } catch {
    // 非合法的 percent-encoding，視為未編碼的原始名稱
    name = encodedName;
  }
  return name.replace(/~1/g, '/').replace(/~0/g, '~');
}
