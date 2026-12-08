import type { MdadmChange, MdadmStep } from './mdadm-conf-owner.js'
import { ConfigBackupError, ConfigConflictError } from './config-writer.js'
import { ANAS_MD_EVENT_HOOK } from './mdadm-conf-owner.js'

/**
 * The AHR jobs' WORDS about /etc/mdadm/mdadm.conf (AHR-DESIGN §2.6 / §7.2):
 * the refusal sentences the route and the job say about the pre-wipe check,
 * the ONE mapping from the owner's `change` codes to those words, the progress
 * lines a change sequence emits, and the survivor sentences a create or destroy
 * adds when a reload failed after the text was written (operator ruling
 * 2026-11-28). The writing itself — and the two reloads — live in the owner
 * (services/mdadm-conf-owner.ts); this file never touches the file.
 */

/** The refusal sentence for a foreign PROGRAM hook — one wording at the route and in the job. */
export function foreignProgramRefusal(program: string): string {
  return `mdadm.conf already has a PROGRAM line pointing at '${program}'. mdadm allows one monitor hook and ANAS never replaces one it does not own, so an AHR pool cannot be created here until that line is removed or pointed at ${ANAS_MD_EVENT_HOOK} — nothing was touched`
}

/** The unreadable-conf refusal — one wording at the route and in the job. */
export function foreignProgramUnreadable(reason: string): string {
  return `cannot read mdadm.conf (${reason}) — refusing to create a pool whose monitor hook could not be checked`
}

/** The dangling-link refusal (the write target cannot be resolved) — one wording at the route and in the job. */
export function foreignProgramLinkUnresolved(path: string, reason: string): string {
  return `${path} is a symbolic link whose target cannot be resolved (${reason}) — an AHR pool cannot be created here until mdadm.conf can be written; nothing was touched`
}

/** The codes that wrote nothing: what every job reports one of. */
export type MdadmRefusal = Exclude<MdadmChange, { code: 'written' } | { code: 'unchanged' }>

/**
 * Why a change wrote nothing, in the words the jobs say — the ONE mapping
 * (`conflict` and `backup-failed` keep the config writer's own messages;
 * `write-failed` and `invalid` carry their reason; the symlink and unreadable
 * refusals name the path and what was not written).
 */
export function mdadmChangeRefusal(change: MdadmRefusal, path: string): string {
  switch (change.code) {
    case 'foreign':
      return foreignProgramRefusal(change.program)
    case 'link-unresolved':
      return `${change.path} is a symbolic link whose target cannot be resolved (${change.reason}) — mdadm.conf was not written`
    case 'unreadable':
      return `${change.path} could not be checked before the write (${change.reason}) — mdadm.conf was not written`
    case 'conflict':
      return new ConfigConflictError(path).message
    case 'backup-failed':
      return new ConfigBackupError(path, change.backup, change.reason).message
    case 'write-failed':
      return change.reason
    case 'invalid':
      return change.reason
  }
}

/**
 * The job's progress lines for a change sequence: the site's own writing line,
 * then the two reloads the owner tells through `onStep`. ONE place for the
 * wording every AHR job shares.
 */
export function mdadmProgress(writingLine: string, updateProgress: (message: string) => void): (step: MdadmStep) => void {
  return (step) => {
    if (step === 'writing')
      updateProgress(writingLine)
    else if (step === 'refreshing-initramfs')
      updateProgress('Updating initramfs (mdadm.conf changed)')
    else
      updateProgress('Restarting the array monitor (mdmonitor)')
  }
}

/** True when an attempted change has something the operator must hear: a write that wrote nothing, or a written change whose reload failed. Nothing moved or everything moved cleanly = nothing to say. */
export function mdadmChangeNeedsReport(change: MdadmChange): boolean {
  if (change.code === 'unchanged')
    return false
  if (change.code === 'written')
    return (change.initramfs !== null && !change.initramfs.ok) || (change.monitor !== null && !change.monitor.ok)
  return true
}

/**
 * The writing line a destroy's unpin says: it names what the unpin is asked
 * to remove — the ARRAY pins, or, with none left, only ANAS's monitor hook
 * (own.12d a, own.12g). ONE place for the text.
 */
export function mdadmUnpinWritingLine(pinsAsked: number): string {
  return pinsAsked === 0 ? 'Removing the monitor hook from mdadm.conf' : 'Unpinning arrays from mdadm.conf'
}

/**
 * A destroy's mdadm.conf unpin: what it was ASKED to do and what the owner
 * answered. `pinsAsked` is how many ARRAY pins the destroy asked to remove
 * (0 = only ANAS's monitor hook was in scope), which decides whether a refusal
 * left ARRAY pins or only the hook behind (own.12g).
 */
export interface MdadmUnpinReport {
  pinsAsked: number
  change: MdadmChange
}

/**
 * The warnings a destroy's mdadm.conf unpin leaves the job (the destroy is
 * DONE — the pool torn down, the intent cleared): the pins that could not be
 * removed, or a reload that did not run after the text was written. Said the
 * way the fstab warning is said — joined into the completed job's warnings.
 */
export function mdadmDestroyWarnings(name: string, confPath: string, unpin: MdadmUnpinReport): string[] {
  const { change, pinsAsked } = unpin
  if (change.code === 'unchanged')
    return []
  if (change.code !== 'written') {
    const refusal = mdadmChangeRefusal(change, confPath)
    return [pinsAsked === 0
      ? `AHR pool '${name}' is destroyed, but ANAS could not remove its monitor hook line from ${confPath} (${refusal}) — remove the line 'PROGRAM ${ANAS_MD_EVENT_HOOK}' by hand, then run 'systemctl restart mdmonitor.service'`
      : `AHR pool '${name}' is destroyed, but its ARRAY pins could not be removed from ${confPath} (${refusal}) — remove the pool's ARRAY lines by hand, then run 'update-initramfs -u'`]
  }
  const warnings: string[] = []
  if (change.initramfs !== null && !change.initramfs.ok)
    warnings.push(`AHR pool '${name}' is destroyed and its ARRAY pins are removed from ${confPath}, but the initramfs was not refreshed (${change.initramfs.message}) — run 'update-initramfs -u'`)
  if (change.monitor !== null && !change.monitor.ok)
    warnings.push(`AHR pool '${name}' is destroyed and the monitor hook is removed from ${confPath}, but mdmonitor was not restarted (${change.monitor.message}) — run 'systemctl restart mdmonitor.service'`)
  return warnings
}
