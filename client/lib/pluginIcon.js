/** The sizes that the server makes (server/lib/pluginIcons.js). */
export const ICON_SIZES = [96, 192, 288];

/**
 * The `src` and `srcset` of a plugin's icon in a list. Developers upload icons of up to thousands of pixels, and a list of
 * them needs more memory than slow phones have.
 * @param {string} id
 * @param {number} size How large it is shown, in CSS pixels
 */
export function pluginIcon(id, size) {
  const url = `/plugin-icon/${encodeURIComponent(id)}`;
  const sources = [1, 2, 3].map((density) => {
    const width = ICON_SIZES.find((width) => width >= size * density) ?? ICON_SIZES.at(-1);
    return { density, url: `${url}?size=${width}` };
  });
  const distinct = sources.filter((source, index) => source.url !== sources[index - 1]?.url);
  return { src: sources[0].url, srcset: distinct.map((source) => `${source.url} ${source.density}x`).join(', ') };
}
