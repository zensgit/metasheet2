export interface CliWriter {
  write(chunk: string): void
}

const controlCharacters = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

export function stripControlCharacters(value: string): string {
  return value.replace(controlCharacters, '')
}

export function writeLine(writer: CliWriter, message: string): void {
  writer.write(`${stripControlCharacters(message)}\n`)
}

export function writeJson(writer: CliWriter, value: unknown): void {
  writer.write(`${JSON.stringify(value)}\n`)
}
