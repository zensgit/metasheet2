import { pinyin } from 'pinyin-pro'

export function directoryPinyinKey(query: string): string | null {
  const key = query.toLowerCase().replace(/[\s'-]+/g, '').replace(/ü/g, 'v')
  return /^[a-z]+$/.test(key) ? key : null
}

export function matchesDirectoryPinyin(label: string, key: string, surname: boolean): boolean {
  if (!/\p{Script=Han}/u.test(label)) return false
  const syllables = pinyin(label, { type: 'array', toneType: 'none', surname: surname ? 'head' : 'off', v: true })
  return syllables.join('').toLowerCase().includes(key)
    || syllables.map(s => s[0]).join('').toLowerCase().includes(key)
}
