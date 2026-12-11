/** Normalize a query for the precomputed department terms in the directory mirror. */
export function directoryPinyinSearchKey(query: string): string | null {
  const key = query.toLowerCase().replace(/[\s'-]+/g, '').replace(/ü/g, 'v')
  return /^[a-z]+$/.test(key) ? key : null
}
