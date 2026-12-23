const listeners = new Set<() => void>()

export function reportYjsInvalidChange(): void {
  for (const listener of [...listeners]) listener()
}

export function onYjsInvalidChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
