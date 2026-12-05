import type { CommandExecutor } from '../executor/types.js'
import { run } from './ahr-exec.js'
import { UDEVADM, UDEVADM_SETTLE_BUDGET_MS, udevSettleArgs } from './udev-settle.js'

const MDADM = '/usr/sbin/mdadm'
const REALPATH = '/usr/bin/realpath'
const LS = '/usr/bin/ls'
const WIPEFS = '/usr/sbin/wipefs'

const WHITESPACE_RE = /\s+/

/**
 * Clear ghost md state on freshly carved partitions (§2.6 ghost-clearing).
 * Old md superblocks live INSIDE partitions (metadata 1.2, 4 KiB in) — a
 * whole-disk wipe never touches them, and when a new slice lands at the same
 * offset udev's incremental assembly can resurrect the dead array and hold
 * the partition busy before --create/--add runs. Foreign labels behave the
 * same way (cr5.sg, GT 2026-12-04 S6/S7): a zapped ZFS disk reads blank,
 * ANAS's new slice lands at the old start, and `lsblk` reports the partition
 * as zfs_member until wipefs clears it. Stop any md holder of each
 * partition, then wipe the partition's signatures, then settle udev.
 *
 * The ONE owner of this act (moved out of ahr-create so the expansion path
 * can call it without a cycle): pool creation, hot-spare attach and every
 * ensureDiskPartitions call of an expansion, a replace or a spare extension
 * go through it. Callers hand it ONLY the partitions they just created — a
 * slice that existed before the call is never passed here.
 *
 * The wipe is a plain `exec`, not the checked `run`: a wipe that fails does
 * not stop the caller here; the caller's own re-read of the disk reports
 * what it still sees (on the expansion path, that re-check halts the job).
 */
export async function clearGhostMdSignatures(
  executor: CommandExecutor,
  partitions: { diskId: string, partNumber: number }[],
): Promise<void> {
  for (const p of partitions) {
    const partPath = `/dev/disk/by-id/${p.diskId}-part${p.partNumber}`
    const real = await executor.exec(REALPATH, [partPath])
    if (real.exitCode === 0) {
      const kname = real.stdout.trim().split('/').pop()
      const holders = await executor.exec(LS, [`/sys/class/block/${kname}/holders`])
      for (const holder of holders.stdout.split(WHITESPACE_RE).filter(h => h.startsWith('md')))
        await executor.exec(MDADM, ['--stop', `/dev/${holder}`])
    }
    await executor.exec(WIPEFS, ['-a', partPath])
  }
  await run(executor, UDEVADM, udevSettleArgs(), { timeoutMs: UDEVADM_SETTLE_BUDGET_MS })
}
