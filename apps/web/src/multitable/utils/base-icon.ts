/**
 * The text drawn in a base or template tile. `icon` holds either a glyph or a name such as `table` or `contract`
 * (the server's default and the built-in templates store names). A name does not fit the tile, so it is never drawn.
 */
export function baseIconText(icon: string | null | undefined, name: string): string {
  const value = icon?.trim() ?? ''
  if (value === 'table') return '▦'
  // Three or more plain ASCII characters are a name (`mdi:table`); one or two still fit the tile.
  if (value && !/^[\x20-\x7e]{3,}$/.test(value)) return value
  return [...name.trim()][0]?.toUpperCase() ?? '▦'
}
