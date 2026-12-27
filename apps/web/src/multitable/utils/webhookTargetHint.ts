// Webhook target hints (since on-prem R81 the server refuses any webhook target that is not a public
// https address). Used by the two places a user types a webhook target:
//   - MetaAutomationRuleEditor.vue, 「发送 Webhook」 action URL
//   - MetaApiTokenManager.vue, 「API 与 Webhook」 subscription URL
//
// `classifyWebhookTarget` MIRRORS the server's URL-only check
// (packages/core-backend/src/multitable/webhook-ssrf-guard.ts `checkWebhookTargetUrlShape`) — same
// emptiness rule, same WHATWG `new URL` parse, same https-only rule, same internal-name list, same
// IP ranges and embedded IPv4 handling, same order of checks. It decides NOTHING: the
// server is the boundary. The UI only shows a warning from it and never blocks a save on it, so a
// divergence can at worst show (or miss) a hint, never stop a valid save.
//
// Drift guard: packages/core-backend/tests/fixtures/webhook-target-shape-truth-table.json is replayed by
// BOTH apps/web/tests/webhook-target-hint.spec.ts (this file) and
// packages/core-backend/tests/unit/webhook-target-shape-parity.test.ts (the server check). Change one
// side without the other and that side's own run turns red.
//
// Not covered here (by design): a public-looking name that RESOLVES to an internal address. The browser
// cannot resolve names; the server refuses those at send time only. The help text says so.

/** Closed set of hint classes, one per `checkWebhookTargetUrlShape` outcome. */
export type WebhookTargetHintClass =
  /** Server: `{ ok: true }`. */
  | 'ok'
  /** Server: 'URL is required' (missing, non-string, blank). */
  | 'empty'
  /** Server: 'URL is malformed' (`new URL` throws). */
  | 'malformed'
  /** Server: 'scheme not allowed: … (https only)'. */
  | 'not_https'
  /** Server: 'target host is internal' (localhost, *.localhost, *.internal, *.local). */
  | 'internal_name'
  /** Server: 'target IP is internal' (internal or unparseable IP literal). */
  | 'internal_ip'

// Special-purpose /24s from the backend's ipaddr.js 2.4.0 IPv4 ranges.
const NON_PUBLIC_IPV4_24 = new Set([
  '192.0.0', '192.0.2', '192.31.196', '192.52.193', '192.88.99', '192.175.48',
  '198.51.100', '203.0.113',
])

/** Webhook checks plus the shared egress classifier's non-unicast IPv4 ranges. */
function isInternalIpv4(ip: string): boolean {
  const parts = ip.trim().split('.')
  if (parts.length !== 4) return true
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN))
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c] = nums
  if (a === 0) return true // 0.0.0.0/8 "this host"
  if (a === 127) return true // loopback 127/8
  if (a === 10) return true // RFC1918 10/8
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918 172.16/12
  if (a === 192 && b === 168) return true // RFC1918 192.168/16
  if (a === 169 && b === 254) return true // link-local 169.254/16 (incl. the cloud metadata address)
  if (a === 100 && b >= 64 && b <= 127) return true // shared address space
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
  if (a >= 224) return true // multicast, reserved and broadcast
  return NON_PUBLIC_IPV4_24.has(`${a}.${b}.${c}`)
}

/** URL.hostname has already converted dotted tails to hex and removed any ambiguity about syntax. */
function ipv6Groups(address: string): number[] | null {
  const halves = address.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const missing = 8 - left.length - right.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null
  return groups.map((g) => parseInt(g, 16))
}

function isInternalIpv6(ip: string): boolean {
  const groups = ipv6Groups(ip)
  if (!groups) return true
  const [first, second, third, , fifth, sixth, hi, lo] = groups
  // The webhook guard always refuses ULA and link-local, even with an embedded public IPv4.
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return true

  // Match guards/egress-guard.ts in order. Embedded IPv4 takes precedence over the remaining ranges.
  const startsWith = (...prefix: number[]) => prefix.every((part, i) => groups[i] === part)
  const blockedV4 = (high: number, low: number) =>
    isInternalIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
  if (startsWith(0, 0, 0, 0, 0, 0xffff)) return blockedV4(hi, lo) // mapped
  if (startsWith(0, 0, 0, 0, 0, 0)) return blockedV4(hi, lo) // compatible, including :: and ::1
  if ((fifth === 0 || fifth === 0x200) && sixth === 0x5efe) return blockedV4(hi, lo) // ISATAP
  if (startsWith(0x64, 0xff9b, 0, 0, 0, 0)) return blockedV4(hi, lo) // NAT64
  if (first === 0x2002) return blockedV4(second, third) // 6to4

  return first >= 0xfec0 // site-local and multicast
    || startsWith(0x100, 0, 0, 0) // discard
    || startsWith(0, 0, 0, 0, 0xffff, 0) // RFC 6145
    || startsWith(0x64, 0xff9b, 1) // local-use translation
    || (first === 0x2001 && (second < 0x200 || second === 0xdb8)) // 2001::/23 and documentation
    || startsWith(0x2620, 0x4f, 0x8000) // AS112
    || (first === 0x3fff && second < 0x1000) // documentation
    || first === 0x5f00 // segment routing
}

/** Mirror of the server's `isInternalAddress`. */
function isInternalAddress(ip: string): boolean {
  return ip.includes(':') ? isInternalIpv6(ip) : isInternalIpv4(ip)
}

/** Mirror of the server's `isInternalHostname`. */
function isInternalHostname(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '')
  if (h === 'localhost') return true
  if (h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true
  return false
}

/** Mirror of the server's `checkWebhookTargetUrlShape`, answering a closed-set class instead of a reason. */
export function classifyWebhookTarget(rawUrl: unknown): WebhookTargetHintClass {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return 'empty'
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return 'malformed'
  }
  if (parsed.protocol !== 'https:') return 'not_https'
  const hostname = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '')
  if (isInternalHostname(hostname)) return 'internal_name'
  const isIpLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')
  if (isIpLiteral && isInternalAddress(hostname)) return 'internal_ip'
  return 'ok'
}

// ── Copy ─────────────────────────────────────────────────────────────────────────────────────────

export type WebhookTargetLabelKey =
  | 'help'
  | 'warn.malformed'
  | 'warn.notHttps'
  | 'warn.internalName'
  | 'warn.internalIp'
  | 'refused.dnsResolvedInternal'
  | 'refused.generic'
  | 'refused.prefix'

// One table for both forms, so the rule editor and the subscription form cannot word the same rule
// differently. Never interpolates the URL.
const LABELS: Record<WebhookTargetLabelKey, { en: string; zh: string }> = {
  help: {
    en: 'Enter a publicly reachable https address. Intranet names such as localhost, *.local and *.internal are refused. A name that resolves to even one non-public address is refused when sending.',
    zh: '只能填公网可访问的 https 地址。内网域名（如 localhost、*.local、*.internal）会被拒绝。域名只要解析出一个非公网地址，就会在发送时被拒绝。',
  },
  'warn.malformed': {
    en: 'This is not a valid URL and will be refused. Enter a full https:// address.',
    zh: '这不是有效的网址，会被拒绝。请填写完整的 https:// 地址。',
  },
  'warn.notHttps': {
    en: 'Only https:// addresses are allowed; http and other schemes are refused and nothing is sent.',
    zh: '只能使用 https:// 开头的地址；http 等其他协议会被拒绝，不会发出。',
  },
  'warn.internalName': {
    en: 'This is an intranet name (such as localhost, *.local, *.internal); it is refused and nothing is sent. Enter a publicly reachable https address.',
    zh: '这是内网域名（如 localhost、*.local、*.internal），会被拒绝，不会发出。请填写公网可访问的 https 地址。',
  },
  'warn.internalIp': {
    en: 'This is not a public address. Nothing will be sent. Enter a publicly reachable https address.',
    zh: '这不是公网地址，无法发送。请填写公网可访问的 https 地址。',
  },
  'refused.dnsResolvedInternal': {
    en: 'This name resolves to at least one non-public address. Nothing will be sent.',
    zh: '该域名解析出了非公网地址，无法发送。',
  },
  'refused.generic': {
    en: 'The target address was refused: only a publicly reachable https address is allowed.',
    zh: '目标地址被拒绝：只能填公网可访问的 https 地址。',
  },
  'refused.prefix': {
    en: 'Not saved: ',
    zh: '未保存：',
  },
}

export function webhookTargetLabel(key: WebhookTargetLabelKey, isZh: boolean): string {
  const entry = LABELS[key]
  return isZh ? entry.zh : entry.en
}

/** The fixed help line shown under both URL inputs. */
export function webhookTargetHelpText(isZh: boolean): string {
  return webhookTargetLabel('help', isZh)
}

const HINT_KEY: Record<WebhookTargetHintClass, WebhookTargetLabelKey | null> = {
  ok: null,
  empty: null, // nothing typed yet: the help line is enough
  malformed: 'warn.malformed',
  not_https: 'warn.notHttps',
  internal_name: 'warn.internalName',
  internal_ip: 'warn.internalIp',
}

/** Live warning while typing, or null when there is nothing to warn about. Never blocks a save. */
export function webhookTargetHint(rawUrl: unknown, isZh: boolean): string | null {
  const key = HINT_KEY[classifyWebhookTarget(rawUrl)]
  return key ? webhookTargetLabel(key, isZh) : null
}

// ── Save-time refusals ───────────────────────────────────────────────────────────────────────────

/**
 * Server refusal classes (packages/core-backend/src/multitable/webhook-refusal-class.ts
 * `WebhookRefusalClass`) → copy. A class missing here falls back to `refused.generic`, never the raw code.
 */
const REFUSAL_CLASS_KEY: Record<string, WebhookTargetLabelKey> = {
  'invalid-url': 'warn.malformed',
  'scheme-not-allowed': 'warn.notHttps',
  loopback: 'warn.internalIp',
  private: 'warn.internalIp',
  'link-local': 'warn.internalIp',
  'unique-local': 'warn.internalIp',
  unspecified: 'warn.internalIp',
  'non-public': 'warn.internalIp',
  'internal-name': 'warn.internalName',
  'dns-resolved-internal': 'refused.dnsResolvedInternal',
}

/** Copy for one server refusal class; unknown / missing classes get the generic sentence. */
export function webhookRefusalClassMessage(refusalClass: string | null | undefined, isZh: boolean): string {
  const key = (refusalClass && Object.prototype.hasOwnProperty.call(REFUSAL_CLASS_KEY, refusalClass))
    ? REFUSAL_CLASS_KEY[refusalClass]
    : 'refused.generic'
  return webhookTargetLabel(key, isZh)
}

/** Is this refusal class one the copy table names specifically (not the generic fallback)? */
export function isKnownWebhookRefusalClass(refusalClass: string): boolean {
  return Object.prototype.hasOwnProperty.call(REFUSAL_CLASS_KEY, refusalClass)
}

export const WEBHOOK_TARGET_REJECTED_CODE = 'WEBHOOK_TARGET_REJECTED'

// The three server sentences this maps (all values-free: they never carry the URL):
//   rules          automation-service.ts preflightAutomationWebhookTargets:
//                  code WEBHOOK_TARGET_REJECTED, 'send_webhook target refused (<class>) at <path>'
//   subscriptions  webhook-service.ts assertTargetShape (code <ACTION>_FAILED or WEBHOOK_TARGET_REJECTED):
//                  'Webhook URL is not a valid URL' | 'Webhook URL must use HTTPS' | 'WEBHOOK_TARGET_REJECTED:<class>'
const RULE_REFUSAL = /^send_webhook target refused \(([a-z0-9-]+)\)/
const SUBSCRIPTION_REFUSAL = /^WEBHOOK_TARGET_REJECTED:([a-z0-9-]+)$/

/**
 * Readable copy for a save the server refused because of the webhook target, or null when the error is
 * something else (the caller keeps its own handling). The result never contains the URL.
 */
export function webhookTargetSaveErrorMessage(err: unknown, isZh: boolean): string | null {
  if (typeof err !== 'object' || err === null) return null
  const code = typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : ''
  const message = typeof (err as { message?: unknown }).message === 'string' ? (err as { message: string }).message : ''
  const prefix = webhookTargetLabel('refused.prefix', isZh)
  if (message === 'Webhook URL is not a valid URL') return prefix + webhookTargetLabel('warn.malformed', isZh)
  if (message === 'Webhook URL must use HTTPS') return prefix + webhookTargetLabel('warn.notHttps', isZh)
  const ruleMatch = message.match(RULE_REFUSAL)
  const subscriptionMatch = message.match(SUBSCRIPTION_REFUSAL)
  if (code !== WEBHOOK_TARGET_REJECTED_CODE && !ruleMatch && !subscriptionMatch) return null
  const refusalClass = ruleMatch?.[1] ?? subscriptionMatch?.[1] ?? null
  return prefix + webhookRefusalClassMessage(refusalClass, isZh)
}
