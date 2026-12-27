import type { Directive } from 'vue'

type ValueBox = HTMLInputElement | HTMLTextAreaElement

/** What the directive last wrote into the box, as the box holds it (a box rewrites some values: an input drops
 *  line breaks, a textarea turns CRLF into LF, a number box keeps only what it can read), and from what value;
 *  or what the box last committed. */
const written = new WeakMap<ValueBox, { held: string; from: string }>()
/** A value that arrived while the box held typing of its own: shown once the box is left with no net typing, or
 *  dropped by its commit or by an update that finds the box with no typing already showing the current value. */
const pending = new WeakMap<ValueBox, string>()

function write(el: ValueBox, text: string) {
  el.value = text
  written.set(el, { held: el.value, from: text })
  pending.delete(el)
}

function heldTyping(el: ValueBox): boolean {
  // A draft the box cannot read (a number box's "-", a half-typed date: `validity.badInput`, whose value then
  // reads "") is typing of its own too.
  return el.value !== written.get(el)?.held || (el instanceof HTMLInputElement && el.validity.badInput)
}

function onFocusOut(event: Event) {
  const el = event.target as ValueBox
  const next = pending.get(el)
  // Left with typing still there and no commit (a window switch): the value waits on.
  if (next === undefined || heldTyping(el)) return
  write(el, next)
}

/** The box committed what it holds (its `change`): that is no longer typing of its own, and it supersedes a value
 *  that arrived meanwhile. A next value that reads the same (the commit's echo, a redraw) leaves the box alone: a
 *  date box commits while it is still being typed in. One that differs (a rejected commit's rollback, a newer
 *  value) is written. */
function onChange(event: Event) {
  const el = event.target as ValueBox
  written.set(el, { held: el.value, from: el.value })
  pending.delete(el)
}

/** What the box last showed as written or committed, without its own typing since. */
export function shownFieldValue(el: ValueBox): string | undefined {
  return written.get(el)?.held
}

/** Drop the box's own typing without a commit (the title's Escape): it shows what it last held as written or
 *  committed, or a value that landed meanwhile; not the record's value, which can still lag behind a commit. */
export function revertFieldValue(el: ValueBox) {
  const next = pending.get(el)
  if (next !== undefined) {
    write(el, next)
    return
  }
  const last = written.get(el)
  if (last) el.value = last.held
}

/**
 * `v-field-value="[value, load key]"` on editable boxes, in place of `:value`. The load key marks a new load: the
 *   record id in the record drawer, a load count in the form view.
 * - A value that arrives while the box is focused and holds typing of its own (the box's own commit, still in
 *   flight then and accepted now, or someone else's change) does not overwrite the typing: the next blur commits
 *   the typing, which wins, as in the rich text editor. Left with no net typing (typed, then undone), the box shows
 *   that value then.
 * - Once the box commits what it holds, a next value that reads the same leaves it alone, and one that differs
 *   (its rollback when the server rejects it, a newer value) is written.
 * - A move to another record always writes the value, also when it reads the same: that clears a draft the box
 *   could not read (a number box's "-", which reads "").
 * - Otherwise the box shows the value, as `:value` does.
 */
export const vFieldValue: Directive<ValueBox, readonly [string, string | undefined]> = {
  mounted(el, { value: [text] }) {
    write(el, text)
    el.addEventListener('change', onChange)
    el.addEventListener('focusout', onFocusOut)
  },
  updated(el, { value: [text, recordId], oldValue }) {
    if (oldValue && recordId !== oldValue[1]) {
      write(el, text)
      return
    }
    if (el.ownerDocument.activeElement === el && heldTyping(el)) {
      // Only a value that changed has arrived; a redraw that brings the same one (which can still be the value from
      // before the box's own commit) is not one.
      if (!oldValue || text !== oldValue[0]) pending.set(el, text)
      return
    }
    // A box that already shows this value and holds no typing of its own drops a value that arrived while it held
    // typing: that value is older, and leaving the box must not bring it back.
    if (heldTyping(el) || written.get(el)?.from !== text) write(el, text)
    else pending.delete(el)
  },
  beforeUnmount(el) {
    el.removeEventListener('change', onChange)
    el.removeEventListener('focusout', onFocusOut)
  },
}
