/** The word a failed read is reported with: the error's errno code, or its message when it has no code. */
export function errorWord(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err))
}

/**
 * The message a failed command, write or scrub is reported with (one copy,
 * own.14 a). Distinct from {@link errorWord} on purpose: a read failure names
 * itself by errno CODE; these sentences have always carried the whole message.
 */
export function why(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
