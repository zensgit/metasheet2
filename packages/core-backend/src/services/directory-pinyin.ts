import { pinyin } from 'pinyin-pro'

export function directoryPinyinKey(query: string): string | null {
  const key = query.toLowerCase().replace(/[\s'-]+/g, '').replace(/ü/g, 'v')
  return /^[a-z]+$/.test(key) ? key : null
}

export function directoryPinyinTerms(label: string, surname: boolean): [string, string] | undefined {
  if (!/\p{Script=Han}/u.test(label)) return undefined
  const syllables = pinyin(label, { type: 'array', toneType: 'none', surname: surname ? 'head' : 'off', v: true })
  return [
    syllables.join('').toLowerCase(),
    syllables.map(syllable => syllable[0]).join('').toLowerCase(),
  ]
}

export function matchesDirectoryPinyin(label: string, key: string, surname: boolean): boolean {
  return directoryPinyinTerms(label, surname)?.some(term => term.includes(key)) ?? false
}
