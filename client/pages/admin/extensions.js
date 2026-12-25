/**
 * Most modes match a plain list of file extensions, such as `^csv$` or `^(kt|kts)$`. Those can be edited as a list;
 * any other regex is edited as text.
 */
const EXTENSION = /^(?:[\w#-]|\\[.+])+$/;

/** @returns {string[] | null} null if the regex is more than a list of extensions */
export function parseExtensions(regex) {
  const [, group, single] = /^\^(?:\((.+)\)|([^()|]+))\$$/.exec(regex) || [];
  const parts = group ? group.split('|') : [single];
  if (!parts[0] || !parts.every((part) => EXTENSION.test(part))) return null;
  return parts.map((part) => part.replaceAll('\\', ''));
}

export function buildRegex(extensions) {
  const parts = extensions.map((extension) => extension.replace(/[\\.+]/g, '\\$&'));
  if (!parts.length) return '';
  return parts.length === 1 ? `^${parts[0]}$` : `^(${parts.join('|')})$`;
}

/**
 * What someone typed as extensions: `.kt, kts` gives `kt` and `kts`. Anything unusual is left out. The app asks for
 * extensions in lower case, and phone keyboards start a field with a capital letter.
 */
export function readExtensions(text) {
  return text
    .toLowerCase()
    .split(/[\s,]+/)
    .map((part) => part.replace(/^\.+/, ''))
    .filter((part) => /^[\w#.+-]+$/.test(part));
}

/** Whether the server would use a mode for a file with this extension. */
export function matches(regex, extension) {
  try {
    return new RegExp(regex).test(extension);
  } catch {
    return false;
  }
}
