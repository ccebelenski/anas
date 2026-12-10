import { ConfigBackupError, ConfigConflictError, editConfig } from './config-writer.js'
import { why } from './error-word.js'

/**
 * The ONE lock-held config edit the four config-file owners run (own.14 a):
 * `decide` runs ONCE, on the text the config writer read under its per-file
 * lock, and the writer's failures are caught in exactly one place — here. No
 * reload, baseline, gate or restore, and no file's name: those are each owner's
 * own work, in the order they run it today, around this call.
 */

/** What `decide` answers on the text the writer holds: the candidate to write with `carry` (whatever the owner needs after the write), or the owner's own answer with nothing written. A `decide` that throws is the caller's bug or its own value class: it lands in the catch. */
export type ChangeDecision<C, A>
  = | { text: string, carry: C }
    | { answer: A }

/** The writer's own three failures. Each owner's answer union carries these very members. */
export type ChangeFailure
  = | { code: 'conflict' }
    | { code: 'backup-failed', backup: string, reason: string }
    | { code: 'write-failed', reason: string }

/** What the lock-held edit answered: what the writer did to the file, or what `decide` answered instead of writing. */
export type Applied<C, A>
  = | { code: 'wrote', from: string, to: string, carry: C } // the writer replaced the file
    | { code: 'same', to: string, carry: C } // a candidate was offered, the writer wrote nothing
    | { code: 'answered', answer: A } // the decision wrote nothing and answers itself (also an `opts.failure` mapping's home)
    | ChangeFailure

/**
 * Run one owner's change through the config writer: the decision, the conflict
 * re-check, the backup and the atomic write, under one lock. What the writer
 * sees differ from the file answers `wrote`, or `conflict` when a hand edit
 * landed meanwhile; what it sees equal answers `same`; a decision that writes
 * nothing answers itself (the writer's no-op short cut runs before its conflict
 * re-check, as it did for every owner before). `opts.failure` lets an owner map
 * its own error class first (mdadm's `MdadmConfValueError` answers `invalid`);
 * null leaves the three shared failures — the classes are disjoint, so mapping
 * first changes what nothing else answers.
 */
export async function applyConfigChange<C, A>(
  path: string,
  decide: (current: string) => ChangeDecision<C, A> | Promise<ChangeDecision<C, A>>,
  opts: { failure?: (err: unknown) => A | null } = {},
): Promise<Applied<C, A>> {
  let from = ''
  let decision = null as ChangeDecision<C, A> | null
  let wrote = false
  try {
    wrote = await editConfig(path, async (current) => {
      const offered = await decide(current)
      decision = offered
      if ('answer' in offered)
        return current
      from = current
      return offered.text
    })
  }
  catch (err) {
    const mapped = opts.failure === undefined ? null : opts.failure(err)
    if (mapped !== null)
      return { code: 'answered', answer: mapped }
    if (err instanceof ConfigConflictError)
      return { code: 'conflict' }
    if (err instanceof ConfigBackupError)
      return { code: 'backup-failed', backup: err.backup, reason: err.reason }
    // Any other failure answers itself; nothing was written by an attempt that could not reach the rename.
    return { code: 'write-failed', reason: why(err) }
  }
  // `decision` and `from` are assigned inside the transform above, which the
  // compiler's flow analysis does not follow across that call — re-assert the
  // decision's type. The writer ran the transform exactly once, so it holds one.
  const chosen = decision as ChangeDecision<C, A>
  if ('answer' in chosen)
    return { code: 'answered', answer: chosen.answer }
  return wrote
    ? { code: 'wrote', from, to: chosen.text, carry: chosen.carry }
    : { code: 'same', to: chosen.text, carry: chosen.carry }
}
