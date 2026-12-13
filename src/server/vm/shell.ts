/**
 * Quotes a value for a POSIX shell command. Used only for commands that are
 * sent over SSH to the guest, never for host-side shell execution.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
