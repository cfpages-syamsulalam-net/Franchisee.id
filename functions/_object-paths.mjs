/**
 * Which object paths a written or stored value names. One classifier for writer input and stored values: addresses
 * are parsed, dot segments normalized and the path percent-decoded exactly once. A value that cannot be settled that
 * way is `null`, which every caller treats as "may name anything". Pure text; imports nothing.
 */

const URL_TEXT = /https?:[\\/](?:(?!https?:[\\/])[^\s"'<>])*/gi;
// One whole address ending in a file name, so a key that contains spaces is read in full.
const FILE_URL = /^https?:[\\/][^\r\n]*\.[A-Za-z0-9]{1,8}$/i;
// A relative or host-less path. Prose such as "50%/bulan" is not one.
const PATH_TEXT = /^(?:\.{0,2}[\\/]\S*|[^\s:]*[\\/]\S*\.[A-Za-z0-9]{1,8}(?:[?#]\S*)?)$/;
const MAX_DEPTH = 8;

function collect(value, out, depth) {
  if (depth > MAX_DEPTH) return false;
  if (value && typeof value === "object") return Object.values(value).every((item) => collect(item, out, depth + 1));
  if (typeof value !== "string") return true;
  const text = value.trim();
  if (/^[[{"]/.test(text)) {
    try {
      return collect(JSON.parse(text), out, depth + 1);
    } catch {
      // A broken document with escapes cannot be read either way.
      if (text.includes("\\")) return false;
    }
  }
  out.push(...text.split(/[\r\n]+/));
  return true;
}

function decodedPath(address) {
  try {
    const url = new URL(address, "https://base.invalid/");
    const path = decodeURIComponent(url.pathname);
    if (/%[0-9a-f]{2}/i.test(path) || path.includes("\\") || path.split("/").some((part) => part === "." || part === "..")) {
      return null;
    }
    // A query may carry a key too; tracking links are not rejected for their own encoding.
    let query = url.search;
    try {
      query = decodeURIComponent(query);
    } catch {}
    return query ? `${path}\n${query}` : path;
  } catch {
    return null;
  }
}

/** Every decoded path the value names, or null when the value cannot be classified. */
export function namedPaths(value) {
  const lines = [];
  if (!collect(value, lines, 0)) return null;
  const paths = [];
  for (const line of lines) {
    const addresses = line.match(URL_TEXT) || [];
    if (addresses.length === 1 && addresses[0] !== line && FILE_URL.test(line)) addresses.push(line);
    if (!addresses.length && PATH_TEXT.test(line)) addresses.push(line);
    for (const address of addresses) {
      const path = decodedPath(address);
      if (path === null) return null;
      paths.push(path);
    }
  }
  return paths;
}

export const namesKey = (paths, key) => paths.some((path) => path.includes(key));
