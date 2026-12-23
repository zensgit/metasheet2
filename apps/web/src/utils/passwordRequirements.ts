export type PasswordRequirementLocale = 'zh' | 'en'

export type PasswordRequirementCopy = {
  title: string
  items: string[]
}

const weakPatterns = ['password', '123456', 'qwerty', 'abc123', 'letmein', 'admin']

export function generatePassword(): string {
  // Exactly 64 symbols, so every symbol is equally likely for a random byte.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const bytes = new Uint8Array(28)
  for (let attempt = 0; attempt < 32; attempt++) {
    globalThis.crypto.getRandomValues(bytes)
    const password = Array.from(bytes, byte => alphabet[byte % alphabet.length]).join('')
    const lower = password.toLowerCase()
    if (/[A-Z]/.test(password) && /[a-z]/.test(password) && /[0-9]/.test(password)
      && !weakPatterns.some(pattern => lower.includes(pattern))) {
      return password
    }
  }
  throw new Error('Secure password generation failed')
}

const PASSWORD_REQUIREMENTS_ZH: PasswordRequirementCopy = {
  title: '密码要求',
  items: [
    '8-128 位字符',
    '至少包含 1 个小写字母',
    '至少包含 1 个大写字母',
    '至少包含 1 个数字',
    `不要包含 ${weakPatterns.join('、')} 等常见弱口令片段`,
  ],
}

const PASSWORD_REQUIREMENTS_EN: PasswordRequirementCopy = {
  title: 'Password requirements',
  items: [
    '8-128 characters',
    'At least 1 lowercase letter',
    'At least 1 uppercase letter',
    'At least 1 number',
    `Do not include common weak patterns such as ${weakPatterns.slice(0, -1).join(', ')}, or ${weakPatterns[weakPatterns.length - 1]}`,
  ],
}

export function getPasswordRequirementCopy(locale: PasswordRequirementLocale): PasswordRequirementCopy {
  return locale === 'zh' ? PASSWORD_REQUIREMENTS_ZH : PASSWORD_REQUIREMENTS_EN
}
