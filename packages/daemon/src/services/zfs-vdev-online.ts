import type { ScanStatus, VdevState } from '@anas/shared'
import type { Refusal } from '../safety/guard.js'

/**
 * cr5.zv — `zpool online <pool> <leaf>` as ANAS offers it: the refusals by
 * the leaf's STATE, the sentences of the post-command read-back, and the
 * resilver fact.
 *
 * Ground truth (PVE 9.3 / zfs-2.4.4-pve1, 2026-12-12): on an OFFLINE leg
 * `zpool online` exits 0 and the leg goes ONLINE with a `RESILVER` scan. On a
 * leg already ONLINE it exits 0 and nothing changes. On a FAULTED leg it exits
 * 0 and prints `warning: device '…' onlined, but remains in faulted state` /
 * `use 'zpool clear' to restore a faulted device` — the leaf STAYS FAULTED, so
 * ANAS refuses it up front and points at Clear errors. A leg whose disk is
 * still absent has no capture: the read-back rule decides, never the exit code.
 */

/**
 * The refusal for a leaf Online must not act on, decided by its state — never
 * by a message text. ONLINE is a no-op; FAULTED stays faulted under `zpool
 * online` and is Clear errors' job; a spare is not a pool member ZFS has taken
 * offline. OFFLINE, REMOVED and UNAVAIL (and a DEGRADED leaf) are allowed —
 * the post-command read-back decides whether the command actually brought the
 * leaf back.
 */
export function onlineLeafRefusal(pool: string, vdev: string, state: VdevState): Refusal | null {
  switch (state) {
    case 'ONLINE':
      return { status: 409, code: 'CONFLICT', message: `'${vdev}' is already online in pool '${pool}'.` }
    case 'FAULTED':
      return { status: 409, code: 'CONFLICT', message: `ZFS has faulted '${vdev}'. Use Clear errors to tell ZFS the device is repaired, or Replace to swap it.` }
    case 'AVAIL':
    case 'INUSE':
      return { status: 400, code: 'VALIDATION_ERROR', message: `'${vdev}' is a spare in pool '${pool}'. Online brings back a member ZFS has taken offline; a spare is not a member until ZFS activates it.` }
    default:
      return null
  }
}

/** The job's failure when `zpool online` exits non-zero. */
export function onlineFailedMessage(pool: string, vdev: string, detail: string): string {
  return `ZFS did not online '${vdev}' in pool '${pool}': ${detail}. Check that the disk is connected, then use Online again; use Replace if the disk is gone.`
}

/** The job's failure when the command exited 0 and the leaf is still not ONLINE. */
export function onlineStillNotMessage(pool: string, vdev: string, state: VdevState): string {
  return `ZFS accepted the command, and '${vdev}' is still ${state} in pool '${pool}'. Check that the disk is connected, then use Online again; use Replace if the disk is gone.`
}

/**
 * The job's failure when the read-back answers but no longer lists the leaf
 * at all — the one shape that is neither "still in a state" nor a failed read.
 */
export function onlineLeafUnknownMessage(pool: string, vdev: string): string {
  return `ZFS accepted the command, and pool '${pool}' no longer lists '${vdev}' as a leaf. Check that the disk is connected, then use Online again; use Replace if the disk is gone.`
}

/** The job's failure when the status read-back itself did not answer. */
export function onlineReadBackMessage(pool: string, detail: string): string {
  return `ZFS accepted the command for pool '${pool}', and then the pool's status could not be read back (${detail}). Check the pool's status.`
}

/**
 * Did bringing the leaf back start a resilver — one scanning now, or one that
 * FINISHED after the job began? `startedAtMs` is the job's own start, so a
 * resilver that finished before the command is not attributed to this Online.
 */
export function resilverAfterOnline(scan: ScanStatus | null, startedAtMs: number): boolean {
  if (!scan || scan.function !== 'RESILVER')
    return false
  if (scan.state === 'SCANNING')
    return true
  if (scan.state !== 'FINISHED' || !scan.finishedAt)
    return false
  const finished = Date.parse(scan.finishedAt)
  return !Number.isNaN(finished) && finished > startedAtMs
}
