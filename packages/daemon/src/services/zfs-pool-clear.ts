import type { PoolClearCounter, PoolErrorList, PoolState } from '@anas/shared'
import type { ParsedPoolStatus } from '../parsers/zpool-status.js'

/**
 * cr5.zv — what `zpool clear <pool>` resets and what it does not, read from
 * the ONE parsed `zpool status -jv` the guard already has.
 *
 * Ground truth (PVE 9.3 / zfs-2.4.4-pve1, 2026-12-12): `zpool clear` resets
 * every leaf's READ/WRITE/CKSUM counters (rc 0, repeatable, rc 0 on a pool with
 * nothing to clear). It does NOT remove the permanent-error list: `error_count`
 * and `errlist` were unchanged after the clear and after a further scrub, and
 * went away only once the damaged files AND the snapshot holding them were
 * deleted and a scrub had finished. On a FAULTED leg `zpool clear` also brings
 * the leg back ONLINE with a resilver.
 */

/** The counters Clear errors is about to reset, and the error facts around them. */
export interface PoolClearPlan {
  /** The pool state the guard read before the clear. */
  state: PoolState
  /** ZFS's permanent-error count before the clear. */
  errorCount: number
  /** The permanent-error list before the clear (none / files / unavailable). */
  errorList: PoolErrorList
  /** Every leaf with a nonzero read/write/checksum counter, in topology order. */
  counters: PoolClearCounter[]
}

/**
 * The leaves Clear errors resets: the pool's leaf DISKS (the parser's `PoolDisk`
 * carries the device counters), skipping leaves whose three counters are all
 * zero (nothing for the clear to reset). A device listed twice — an active
 * spare appears under the data vdev it patches AND in the spares section — is
 * one leaf, so it is counted once, by the device path ZFS reports.
 */
export function planPoolClear(status: ParsedPoolStatus): PoolClearPlan {
  const counters: PoolClearCounter[] = []
  const seen = new Set<string>()
  for (const group of status.vdevGroups) {
    for (const vdev of group.vdevs) {
      for (const disk of vdev.disks) {
        if (seen.has(disk.path))
          continue
        seen.add(disk.path)
        if (disk.readErrors === 0 && disk.writeErrors === 0 && disk.checksumErrors === 0)
          continue
        counters.push({
          device: disk.path,
          readErrors: disk.readErrors,
          writeErrors: disk.writeErrors,
          checksumErrors: disk.checksumErrors,
        })
      }
    }
  }
  return { state: status.state, errorCount: status.errorCount, errorList: status.errorList, counters }
}

/**
 * The job's failure sentence when `zpool clear` exits non-zero. The way out
 * turns on the state read BEFORE the clear: a SUSPENDED pool is a disk that is
 * not connected (captured: `cannot clear errors for zt2: I/O error`, rc 1,
 * while the disk was out), anything else is the operator's next look.
 */
export function clearFailedMessage(pool: string, stateBefore: PoolState, detail: string): string {
  const wayOut = stateBefore === 'SUSPENDED'
    ? ' A disk of the pool is not connected. Reconnect it, then use Clear errors again.'
    : ' Check the pool\'s status and try again.'
  return `ZFS did not clear pool '${pool}': ${detail}.${wayOut}`
}

/**
 * The job's failure when the clear ran (rc 0) and the pool's status could not
 * be read back. The clear is NOT reported as a success on a read nobody made.
 */
export function clearReadBackMessage(pool: string, detail: string): string {
  return `ZFS cleared pool '${pool}', and then the pool's status could not be read back (${detail}). Check the pool's status.`
}

/**
 * The completed job's warning when permanent errors survive the clear. It
 * names the reason the operator sees a count after pressing Clear errors:
 * the verb resets device counters, never the list.
 */
export function clearStillListsMessage(pool: string, count: number): string {
  return `ZFS still lists ${count} permanent error${count === 1 ? '' : 's'} on pool '${pool}'. Clear errors resets the device counters only: ZFS keeps the list until you restore or delete the damaged files, and any snapshot that holds them, and a scrub has finished.`
}
