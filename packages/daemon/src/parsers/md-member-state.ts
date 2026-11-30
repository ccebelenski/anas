/**
 * Parser for one md member's sysfs state, `/sys/block/<md>/md/dev-<member>/state`
 * (cr5.rp): the kernel's comma-separated words. Captured 2026-11-30 (kernel
 * 7.0.14-pve; fixtures/ahr/md-member-state-replace.txt): `in_sync`,
 * `in_sync,want_replacement`, `spare`, `spare,replacement`,
 * `faulty,replacement`, `faulty,write_error`, `faulty,write_error,replacement`.
 */

/** The words the kernel prints in a member's `state` (drivers/md/md.c, state_show). */
export type MdMemberStateWord
  = | 'faulty'
    | 'in_sync'
    | 'journal'
    | 'write_mostly'
    | 'blocked'
    | 'spare'
    | 'write_error'
    | 'want_replacement'
    | 'replacement'
    | 'external_bbl'
    | 'clustered'
    | 'failfast'

const KNOWN_WORDS: ReadonlySet<string> = new Set<MdMemberStateWord>([
  'faulty',
  'in_sync',
  'journal',
  'write_mostly',
  'blocked',
  'spare',
  'write_error',
  'want_replacement',
  'replacement',
  'external_bbl',
  'clustered',
  'failfast',
])

/**
 * What a read of the attribute says. `empty`: nothing to read, which the
 * kernel never prints for a member (every member is at least `spare`), so it
 * is not a state. A word this does not know is kept in `unknown`, never read
 * as one it knows.
 */
export type MdMemberStateRead
  = | { code: 'ok', words: ReadonlySet<MdMemberStateWord>, unknown: string[] }
    | { code: 'empty' }

export function parseMdMemberState(text: string): MdMemberStateRead {
  const tokens = text.trim().split(',').map(t => t.trim()).filter(t => t.length > 0)
  if (tokens.length === 0)
    return { code: 'empty' }
  const words = new Set<MdMemberStateWord>()
  const unknown: string[] = []
  for (const token of tokens) {
    if (KNOWN_WORDS.has(token))
      words.add(token as MdMemberStateWord)
    else
      unknown.push(token)
  }
  return { code: 'ok', words, unknown }
}

/** The member's state attribute, relative to the array's md sysfs directory. */
export function mdMemberStateAttr(member: string): string {
  return `dev-${member}/state`
}

/** The word that clears md's replacement mark on a member (case E: rc 0, the state back to `in_sync`). */
export const MD_CLEAR_WANT_REPLACEMENT = '-want_replacement'
