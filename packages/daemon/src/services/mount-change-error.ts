import type { MountChange } from './fstab-owner.js'
import { GuardRefusalError, revisionChangedRefusal } from '../safety/guard.js'
import { duplicateKeyRefusal } from './config-duplicates.js'
import { ConfigFileUnreadableError } from './config-file-owner.js'
import { ConfigBackupError, ConfigConflictError } from './config-writer.js'
import { fstabMounts } from './fstab-owner.js'

/**
 * The /etc/fstab OWNER speaks facts (`services/fstab-owner.ts`: a code, the
 * item, the reload report) and the CALLER says the sentence. Its callers are
 * many now — the mounts route, the AHR create/destroy/mountpoint services and
 * the self-service snapshots mount — and they must refuse an answer in ONE
 * voice: this is that voice, the mapping from the owner's code to the error a
 * job fails with.
 *
 * It sits beside the owner, outside it, because the sentences are the callers'
 * language (the route's): the owner never builds one. It is NOT in
 * `services/mounts.ts` because that module is imported by `ahr-fstab.ts`,
 * which is imported by `ahr-topology.ts`, which `safety/guard.ts` imports — a
 * module here that reached `safety/guard.ts` from `services/mounts.ts` would
 * close that cycle.
 *
 * `null` means the change itself is not a failure (`written`/`unchanged`);
 * whether a failed reload is a failure is the caller's ruling, so it is read
 * from `written.reload`, never decided here.
 */

/** What every call in this file must be told to build the sentence. */
export interface MountChangeSubject {
  /** The mountpoint the change was about (a move's is the OLD one). */
  mountpoint: string
  /** The file the change was made in — the route's own path, said in its sentences. */
  fstabPath: string
  /** The operator's confirm, which a revision refusal's words depend on. */
  confirmed?: boolean
}

/**
 * A refusal sentence with the "already unmounted by this job" clause appended
 * (own.9 b fold 2): the full stop that ends the base sentence is replaced by
 * the clause's own `;`, never doubled into `.;`, and a base without one gets
 * the `;` added. The pool move (`services/ahr-create.ts`'s `poolMoveError`)
 * and the mounts route's `settleMountChangeAfterUnmount` both append their
 * clause through this ONE rule.
 */
export function withUnmountClause(base: string, clause: string): string {
  return `${base.endsWith('.') ? base.slice(0, -1) : base}; ${clause}`
}

/** The error a failed change answers, or null when the owner wrote (or had nothing to write). */
export function mountChangeError(result: MountChange, subject: MountChangeSubject): Error | null {
  switch (result.code) {
    case 'written':
    case 'unchanged':
      return null
    case 'exists':
      return new Error(fstabMounts.mountAlreadyInFstab(subject.mountpoint))
    case 'absent':
      return new Error(`Mount '${subject.mountpoint}' is not in /etc/fstab`)
    case 'duplicated':
      return new GuardRefusalError(duplicateKeyRefusal(subject.mountpoint, result.lines, '/etc/fstab'))
    case 'changed':
      return new GuardRefusalError(revisionChangedRefusal(`Mount '${subject.mountpoint}'`, subject.confirmed === true))
    case 'conflict':
      return new ConfigConflictError(subject.fstabPath)
    case 'backup-failed':
      return new ConfigBackupError(subject.fstabPath, result.backup, result.reason)
    case 'write-failed':
      return new Error(result.reason)
    case 'unreadable':
      return new ConfigFileUnreadableError(result.path, result.reason)
  }
}
