/**
 * Whether an expression can match a path or something below it.
 *
 * The question is put to the expression itself and not to its text: `views\d+`, `views[0-9]+` and `views(?:\d)+` are one
 * expression, and none of them takes `/views` or `/views/1`. The expression becomes a set of states, which reads the path
 * character by character; below the path every character is possible. What it cannot follow (a reference back to a group,
 * a class by Unicode property) counts as a match, and so does a condition on what stands around a place, so the answer
 * can be a match too many and never one too few.
 */

type Reads = (character: string) => boolean
/** What has to follow for a step that reads nothing: a character, or undefined at the end of the path. */
type Follows = (next: string | undefined) => boolean

interface Step {
  readonly to: number
  readonly reads?: Reads
  readonly follows?: Follows
  /** Only before the first character. */
  readonly first?: boolean
}

const DIGIT: Reads = c => c >= '0' && c <= '9'
const WORD: Reads = c => /\w/.test(c)
const SPACE: Reads = c => /\s/.test(c)
const not = (reads: Reads): Reads => c => !reads(c)
const CLASSES: Readonly<Record<string, Reads>> = { d: DIGIT, D: not(DIGIT), w: WORD, W: not(WORD), s: SPACE, S: not(SPACE) }
const CONTROL: Readonly<Record<string, string>> = { t: '\t', n: '\n', r: '\r', f: '\f', v: '\v', 0: '\0' }
/** The end of a mount path, as Express writes it. */
const SEGMENT_END = '(?=\\/|$)'
const MOST_STATES = 20_000

class NotFollowed extends Error {}

class Machine {
  readonly steps: Step[][] = []
  readonly start: number
  readonly accepted: number
  private at = 0

  constructor(private readonly source: string, private readonly anyCase: boolean) {
    this.start = this.state()
    this.accepted = this.choice(this.start)
    if (this.at < source.length) throw new NotFollowed()
    // A match may begin anywhere unless the expression says otherwise.
    this.step(this.start, { to: this.start, reads: () => true })
  }

  private state(): number {
    if (this.steps.length >= MOST_STATES) throw new NotFollowed()
    return this.steps.push([]) - 1
  }

  private step(from: number, step: Step): number {
    this.steps[from]!.push(step)
    return step.to
  }

  private eat(text: string): boolean {
    if (!this.source.startsWith(text, this.at)) return false
    this.at += text.length
    return true
  }

  /** Each of these reads a part of the expression from the state `from` on and returns the state behind it. */
  private choice(from: number): number {
    const end = this.state()
    do {
      let last = this.step(from, { to: this.state() })
      while (this.at < this.source.length && !'|)'.includes(this.source[this.at]!)) last = this.repeated(last)
      this.step(last, { to: end })
    } while (this.eat('|'))
    return end
  }

  private repeated(from: number): number {
    const begin = this.at
    this.part(this.state())
    // Only now it is known how often: the part is built once for every time it can stand there.
    const [least, most] = this.count()
    const behind = this.at
    const once = (state: number): number => {
      this.at = begin
      const next = this.part(state)
      this.at = behind
      return next
    }
    let last = from
    for (let n = 0; n < least; n += 1) last = once(last)
    const end = this.step(last, { to: this.state() })
    if (most === Infinity) {
      this.step(once(end), { to: end })
      return end
    }
    for (let n = least; n < most; n += 1) this.step(last = once(last), { to: end })
    return end
  }

  private count(): readonly [least: number, most: number] {
    const counted = /^(?:([*+?])|\{(\d+)(,?)(\d*)\})\??/.exec(this.source.slice(this.at))
    if (!counted) return [1, 1]
    this.at += counted[0].length
    const [, sign, least, comma, most] = counted
    if (sign) return sign === '*' ? [0, Infinity] : sign === '+' ? [1, Infinity] : [0, 1]
    return [Number(least), most ? Number(most) : comma ? Infinity : Number(least)]
  }

  private part(from: number): number {
    if (this.eat(SEGMENT_END)) return this.step(from, { to: this.state(), follows: next => next === undefined || next === '/' })
    if (this.eat('(')) {
      const around = this.eat('?=') || this.eat('?!') || this.eat('?<=') || this.eat('?<!')
      if (!around && !this.eat('?:')) {
        const name = /^\?<[^>]*>/.exec(this.source.slice(this.at))
        if (name) this.at += name[0].length
        else if (this.source[this.at] === '?') throw new NotFollowed()
      }
      const end = this.choice(around ? this.state() : from)
      if (!this.eat(')')) throw new NotFollowed()
      return around ? this.step(from, { to: this.state() }) : end
    }
    if (this.eat('^')) return this.step(from, { to: this.state(), first: true })
    if (this.eat('$')) return this.step(from, { to: this.state(), follows: next => next === undefined })
    if (this.eat('\\b') || this.eat('\\B')) return this.step(from, { to: this.state() })
    return this.step(from, { to: this.state(), reads: this.eat('[') ? this.members() : this.eat('.') ? () => true : this.oneOf(this.character()) })
  }

  private members(): Reads {
    const none = this.eat('^')
    const members: Reads[] = []
    while (!this.eat(']')) {
      const low = this.character(true)
      if (typeof low !== 'string' || !/^-[^\]]/.test(this.source.slice(this.at))) { members.push(this.oneOf(low)); continue }
      this.at += 1
      const high = this.character(true)
      if (typeof high !== 'string') { members.push(this.oneOf(low), this.oneOf('-'), high); continue }
      members.push(this.inEitherCase(c => c >= low && c <= high))
    }
    const any: Reads = c => members.some(reads => reads(c))
    return none ? not(any) : any
  }

  private oneOf(read: string | Reads): Reads {
    return typeof read === 'string' ? this.inEitherCase(c => c === read) : read
  }

  private inEitherCase(reads: Reads): Reads {
    return this.anyCase ? c => reads(c.toLowerCase()) || reads(c.toUpperCase()) : reads
  }

  private character(inClass = false): string | Reads {
    const character = this.source[this.at]
    if (character === undefined) throw new NotFollowed()
    this.at += 1
    if (character !== '\\') return character
    const code = /^(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4}))/.exec(this.source.slice(this.at))
    if (code) { this.at += code[0].length; return String.fromCharCode(parseInt(code[1] ?? code[2]!, 16)) }
    const escaped = this.source[this.at]
    this.at += 1
    if (escaped === undefined || /[1-9kpPcxu]/.test(escaped)) throw new NotFollowed()
    if (inClass && escaped === 'b') return '\b'
    return CLASSES[escaped] ?? CONTROL[escaped] ?? escaped
  }
}

/** `path` starts with a slash and has none at its end. Letters count in both cases, and a slash may stand doubled. */
export function canMatchFrom(pattern: RegExp, path: string): boolean {
  let machine: Machine
  try {
    machine = new Machine(pattern.source, pattern.ignoreCase)
  } catch (error) {
    if (error instanceof NotFollowed) return true
    throw error
  }
  const { steps, accepted } = machine
  /** All states that can be reached without reading anything. */
  const idle = (from: Iterable<number>, next: string | undefined, first = false): Set<number> => {
    const reached = new Set(from)
    for (const state of reached) {
      for (const step of steps[state]!) {
        if (!step.reads && (!step.first || first) && (!step.follows || step.follows(next))) reached.add(step.to)
      }
    }
    return reached
  }
  const read = (from: Set<number>, characters: readonly string[]): Set<number> => new Set([...from]
    .flatMap(state => steps[state]!.filter(step => step.reads && characters.some(step.reads)).map(step => step.to)))

  let states = idle([machine.start], path[0], true)
  for (let at = 0; at < path.length; at += 1) {
    if (states.has(accepted)) return true
    const character = path[at]!
    const next = path[at + 1]
    if (character !== '/') {
      states = idle(read(states, [character.toLowerCase(), character.toUpperCase()]), next)
      continue
    }
    const behind = new Set<number>()
    for (let size = -1; size < behind.size;) {
      size = behind.size
      for (const state of read(states, ['/'])) behind.add(state)
      states = idle(behind, '/')
      if (states.has(accepted)) return true
    }
    states = idle(behind, next)
  }
  states = idle(states, '/')
  if (states.has(accepted)) return true
  // Below the path nothing is given: whatever a step reads or asks to follow can stand there.
  const below = read(states, ['/'])
  for (const state of below) for (const step of steps[state]!) if (!step.first) below.add(step.to)
  return below.has(accepted)
}
