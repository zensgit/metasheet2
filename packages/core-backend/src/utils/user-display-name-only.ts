/** Labels that require a name must also handle legacy names copied from identifiers. */
export function userDisplayNameOnly(id: string, name: unknown): string | undefined {
  const display = typeof name === 'string' ? name.trim() : ''
  return display && display !== id && !/^\S+@\S+$/.test(display) ? display : undefined
}
