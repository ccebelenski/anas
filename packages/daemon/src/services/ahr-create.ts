import type { AhrType, MountEntry } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { MdadmArrayPin } from '../parsers/mdadm-conf.js'
import type { SpecOwner } from './ahr-fstab.js'
import type { AhrBandSlice } from './ahr-geometry.js'
import type { AhrLayoutDisk } from './ahr-layout.js'
import type { DiskIdentityCache } from './disk-identity-cache.js'
import type { FstabEdit, MountChange, ReloadReport } from './fstab-owner.js'
import type { MdadmChange } from './mdadm-conf-owner.js'
import { join } from 'node:path'
import { sameConfigPath } from '@anas/shared'
import { addMount, mountAlreadyInFstab, removeMount } from '../parsers/fstab.js'
import { mdadmDetailExportArgs, parseMdadmDetailExport } from '../parsers/mdadm-detail.js'
import { GuardRefusalError } from '../safety/guard.js'
import { ROLLED_BACK_MARKER } from './ahr-create-status.js'
import { destroyAhrPool } from './ahr-destroy.js'
import { requireComposableNow } from './ahr-disk-recheck.js'
import { LVM_MIXED_BLOCK_ARGS, run } from './ahr-exec.js'
import { AHR_ISCSI_DEVICE_TIMEOUT_OPTION, AHR_ISCSI_ORDERING_OPTION, ahrFstabEntry, ahrPoolLineAt, ahrPoolLineForRemount, foreignPoolLineSentence, mountAhrPool, resolveSpecOwners } from './ahr-fstab.js'
import { ahrDataOffsetArg, planDiskPartitions } from './ahr-geometry.js'
import { ahrNameOccupancy } from './ahr-identity.js'
import { clearIntent } from './ahr-intent.js'
import { floorToGranularity, planFreshLayout } from './ahr-layout.js'
import { foreignProgramLinkUnresolved, foreignProgramRefusal, foreignProgramUnreadable, mdadmChangeRefusal, mdadmDestroyWarnings, mdadmProgress } from './ahr-mdadm-conf.js'
import { ahrLvPath, ahrMountBase } from './ahr-paths.js'
import { SUBVOL_DATA, SUBVOL_SNAPSHOTS } from './ahr-snapshots.js'
import { isAhrMountReadOnly } from './ahr-topology.js'
import { duplicateKeyRefusal } from './config-duplicates.js'
import { fstabFile } from './fstab-file.js'
import { fstabMounts, mountItemFor } from './fstab-owner.js'
import { mdadmFile } from './mdadm-conf-file.js'
import { mdadmConf } from './mdadm-conf-owner.js'
import { mountChangeError, withUnmountClause } from './mount-change-error.js'
import { createMountpointThroughOpenedParent, mountThroughOpenedDir } from './mounts.js'
import { pveNotify } from './pve-notify.js'
import { UDEVADM, UDEVADM_SETTLE_BUDGET_MS, udevSettleArgs } from './udev-settle.js'

export { AHR_ISCSI_DEVICE_TIMEOUT_OPTION, AHR_ISCSI_ORDERING_OPTION } from './ahr-fstab.js'
export { ahrLvPath, ahrMountBase, DEFAULT_AHR_MOUNT_BASE } from './ahr-paths.js'

/**
 * AHR pool creation (Epic 11 + AHR, docs/AHR-DESIGN.md §4/§2.6) — the CREATE
 * mutation behind POST /v1/ahr. Builds the whole stack, bottom-up:
 *
 *   wipe (wipefs + sgdisk --zap-all, GT-12: stale foreign labels wedge hosts)
 *     → GPT band slices (planFreshLayout + planDiskPartitions; ONLY protected
 *       bands get partitions — §2.6, unused regions stay raw)
 *     → one mdadm array per band, metadata 1.2, deterministic name
 *       `<pool>-r<band>`, EXPLICIT --data-offset (GT-5/GT-6: the headroom is
 *       load-bearing for backup-file-free reshapes), then `wipefs -a` on the
 *       fresh md device (issue #17: PV labels at the data offset outlive every
 *       partition-level wipe and resurrect the old VG on an identical recreate)
 *     → ARRAY pins in mdadm.conf + the monitor PROGRAM hook (one owner write),
 *       then update-initramfs -u and the mdmonitor restart
 *     → LVM: pvcreate per array, one VG, one 100%FREE LV
 *     → btrfs `-d single -m dup` (NEVER btrfs-RAID — redundancy is md's job)
 *     → mountpoint + /etc/fstab (surgical addMount, nofail) + mount
 *
 * The initial RAID5/6 sync is deliberately NOT awaited: the pool is usable
 * immediately and the read layer reports it as `resyncing` ("building — pool
 * usable now"). Completion emits a PVE info notification (§7.2).
 */

const WIPEFS = '/usr/sbin/wipefs'
const SGDISK = '/usr/sbin/sgdisk'
const MDADM = '/usr/sbin/mdadm'
const REALPATH = '/usr/bin/realpath'
const LS = '/usr/bin/ls'
const PVCREATE = '/usr/sbin/pvcreate'
const VGCREATE = '/usr/sbin/vgcreate'
const LVCREATE = '/usr/sbin/lvcreate'
const MKFS_BTRFS = '/usr/sbin/mkfs.btrfs'
const BTRFS = '/usr/bin/btrfs'
const UMOUNT = '/usr/bin/umount'

const WHITESPACE_RE = /\s+/

/**
 * btrfs sector size, stated explicitly rather than inherited from the CPU page
 * size. It must be ≥ the LV's logical block size, which on a mixed-media pool
 * is the 4096 of its 4Kn band (issue #8) — 4 KiB satisfies every AHR stack.
 */
const BTRFS_SECTOR_SIZE = 4096

export interface AhrCreateSpec {
  name: string
  tier: AhrType
  /** Route-validated 'available' disks (by-id + usable bytes). */
  disks: AhrLayoutDisk[]
  /** Route-validated mountpoint override (default: <mountBase>/<name>). */
  mountpoint?: string
}

export interface AhrCreateOptions {
  /** /etc/fstab location (config IS the API; tests point at a temp file). */
  fstabPath: string
  /** mdadm.conf override (else ANAS_MDADM_CONF / the Debian default). */
  mdadmConfPath?: string
  /** Mount-base override (else ANAS_AHR_MOUNT_BASE / /mnt/anas-ahr). */
  mountBase?: string
  /**
   * The disk inventory's identity cache. When given (the route always gives
   * it), the job re-checks that every selected disk is STILL available before
   * the first wipe (story ident.3 (a)) — the request may have queued for hours.
   */
  diskCache?: DiskIdentityCache
  /**
   * The expansion-intent directory. When given, an intent file left under the
   * new pool's name — an earlier pool's, since the name passed the occupancy
   * check — is removed before anything is built, so the new pool never reads
   * as carrying someone else's halted expansion (story ident.3 (d)).
   */
  intentDir?: string
}

/**
 * Clear ghost md state on freshly carved partitions (§2.6 ghost-clearing).
 * Old md superblocks live INSIDE partitions (metadata 1.2, 4 KiB in) — a
 * whole-disk wipe never touches them, and when a new slice lands at the same
 * offset udev's incremental assembly can resurrect the dead array and hold
 * the partition busy before --create/--add runs. Stop any md holder of each
 * partition, then wipe the partition's signatures, then settle udev.
 * Shared by pool creation and hot-spare attach (§11).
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

// The AHR pool's fstab entry, its two option constants and the pool-mount
// helper live in services/ahr-fstab.ts (shared by ahr-create, ahr-snapshots
// and ahr-boot-scan — the entry is the mount's identity everywhere).

/**
 * Add {@link AHR_ISCSI_ORDERING_OPTION} and
 * {@link AHR_ISCSI_DEVICE_TIMEOUT_OPTION} to an EXISTING pool's fstab line,
 * once, surgically (story `iscsi.8`; device-timeout from live-proof O3).
 *
 * Called at the moment an image LUN is placed on an AHR pool — the moment the
 * ordering starts to matter and not before. Pools that will never hold a LUN are
 * left exactly as they are: ANAS is a guest in `/etc/fstab`, and a mass
 * migration that edited every AHR line on upgrade would be an owner's move.
 *
 * The line is found by MOUNTPOINT or by LV spec, the same pair
 * `changeAhrMountpoint` uses, so an unmounted or hand-edited pool is still
 * matched. `addMountOption` rewrites the options column and nothing else, one
 * token at a time, and is a byte-identical no-op when a token is already there —
 * so this is safe on the second, third and hundredth LUN, and a pool that
 * predates the device-timeout gains it the next time a LUN lands on it.
 *
 * Answers ONE code per outcome (own.9 b) and NEVER throws: a pool with no
 * fstab line (someone mounts it by hand) answers `no-line`; a write, a backup
 * or a reload that failed answers `failed`/`reload-failed` with the reason.
 * The old boolean could not tell "already there" from "the write failed", and
 * its `catch` reported a broken write as "nothing needed". The caller's job is
 * still never failed by this (`the ordering it establishes is for the NEXT
 * boot anyway`) — it says the failure in its own result or progress instead.
 */
export type AhrTargetOrdering
  = | { code: 'added' }
    | { code: 'present' }
    | { code: 'no-line' }
    | { code: 'reload-failed', reason: string }
    | { code: 'failed', reason: string }

/** The owner's failure answer as the words a caller prints inside its own sentence. */
function orderingFailureReason(change: MountChange): string {
  switch (change.code) {
    case 'conflict':
      return 'the file changed on disk while the write was pending'
    case 'backup-failed':
      return `its backup ${change.backup} could not be written (${change.reason})`
    case 'write-failed':
      return change.reason
    case 'unreadable':
      return `${change.path} could not be read (${change.reason})`
    case 'duplicated':
      return `the mountpoint is on more than one /etc/fstab line (${change.lines.join(', ')})`
    case 'changed':
      return 'the line changed on disk while the write was pending'
    case 'exists':
      return 'the line is already there in a form this add does not expect'
    default:
      return `the fstab owner answered '${change.code}'`
  }
}

export async function ensureAhrTargetOrdering(
  executor: CommandExecutor,
  fstabPath: string,
  pool: { name: string, mountpoint: string },
): Promise<AhrTargetOrdering> {
  // The pool's line is found by mountpoint OR by LV spec, the same pair
  // `changeAhrMountpoint` uses, so an unmounted or hand-edited pool is still
  // matched. cr3 AHR-CORE-M3: never the @snapshots line, which shares the spec.
  const read = await fstabFile.read(fstabPath)
  if (read.code === 'unreadable')
    return { code: 'failed', reason: `${read.path} could not be read (${read.reason})` }
  const text = read.code === 'ok' ? read.text : ''
  // THE line that stands for the pool — the line in ANAS's spelling, else one
  // that RESOLVES to the pool's volume. A line that is another device's (or
  // could not be resolved) never gets the pool's boot-ordering options; the
  // answer names it and the caller says so.
  const owners = await resolveSpecOwners(executor, text, pool.name)
  const at = ahrPoolLineAt(text, pool.name, { mountpoint: pool.mountpoint }, owners)
  if (at.code === 'none')
    return { code: 'no-line' }
  if (at.code === 'foreign') {
    // An UNRESOLVED line is never said to be "not the volume": the read could
    // not see what it names (operator ruling 2026-11-28).
    return {
      code: 'failed',
      reason: at.owner.code === 'unresolved'
        ? `the line for ${pool.mountpoint} in ${fstabPath} names ${at.entry.spec}, which could not be resolved to a device`
        : `the line for ${pool.mountpoint} in ${fstabPath} names ${at.entry.spec}, not the volume of pool '${pool.name}'`,
    }
  }
  const existing = at.entry
  // Two tokens, each added idempotently (the owner's `addOptions`): the
  // ordering edge (iscsi.8) and the bound on how long an absent device holds the
  // boot (O3), in create-time order — `before=` then `device-timeout=`. The
  // owner reloads systemd after a write that changed the file: the fstab
  // generator owns the mount unit, and the reload is how a changed line becomes
  // a changed unit without a reboot.
  const change = await fstabMounts.addOptions(executor, fstabPath, existing.mountpoint, [AHR_ISCSI_ORDERING_OPTION, AHR_ISCSI_DEVICE_TIMEOUT_OPTION])
  if (change.code === 'unchanged')
    return { code: 'present' }
  if (change.code === 'written')
    return change.reload.ok ? { code: 'added' } : { code: 'reload-failed', reason: change.reload.message }
  // The line went away between the read and the writer's lock.
  if (change.code === 'absent')
    return { code: 'no-line' }
  return { code: 'failed', reason: orderingFailureReason(change) }
}

/** One disk as the create planned it — the rollback's list of what to scrub. */
interface PlannedDisk {
  id: string
  devPath: string
  /** band → GPT partition number on this disk. */
  partNumberByBand: Map<number, number>
}

/**
 * What the in-flight create has touched, for the automatic rollback (issue
 * #11). Deliberately tiny and in-memory only: it lives exactly as long as the
 * job that owns it. This is NOT shadow state — nothing reads it to describe the
 * system, and nothing survives the job.
 */
interface CreateLedger {
  /**
   * Whether the FIRST destructive command has run. Before it, a failure has
   * changed nothing and must simply propagate; after it, the selected disks
   * hold only what this attempt built.
   */
  destructive: boolean
  /** The pool mountpoint, resolved up front so rollback has it at every stage. */
  mountpoint: string
  /**
   * Disks recorded once THEIR OWN wipe succeeded — including a
   * half-partitioned one (story ident.3 (a)). A disk whose wipe never ran, or
   * failed, is not this attempt's and the rollback never touches it.
   */
  planned: PlannedDisk[]
  /** md UUIDs of the arrays this attempt created — its own before they are pinned. */
  createdArrayUuids: string[]
  /**
   * The fstab entries this attempt wrote (cr3 AHR-CORE-H1) — recorded once the
   * write landed. The rollback removes exactly these and no other line: a
   * line at the same path is someone else's until this job wrote it.
   */
  fstabEntriesWritten: MountEntry[]
}

/**
 * The create pipeline itself. Everything it touches is recorded in `ledger` as
 * it goes, so a failure at ANY point can be rolled back by the caller — see
 * {@link createAhrPool}.
 */
async function executeCreate(
  executor: CommandExecutor,
  spec: AhrCreateSpec,
  updateProgress: (message: string) => void,
  opts: AhrCreateOptions,
  ledger: CreateLedger,
  mdadmConfPath: string,
): Promise<{ created: string, mountpoint: string, arrays: string[], reload: ReloadReport, mdadm: MdadmChange }> {
  const { name, tier } = spec
  const layout = planFreshLayout(spec.disks, tier)
  const protectedBands = layout.bands.filter(b => b.protected)
  if (protectedBands.length === 0)
    throw new Error(`no protected band is possible with the selected disks — an ${tier === 'ahr1' ? 'AHR-1' : 'AHR-2'} pool needs ${tier === 'ahr1' ? 2 : 4} disks reaching a common boundary`)

  // --- Job-time re-checks (story ident.3): the request may have waited in the
  // queue for hours. The name must still be free, and every disk must still
  // be available, BEFORE the first destructive command — a failure here has
  // touched nothing (ledger.destructive is still false).
  const occupied = await ahrNameOccupancy(executor, name, { mdadmConfPath: opts.mdadmConfPath })
  if (occupied.length > 0)
    throw new Error(`the pool name '${name}' is already in use on this node — nothing was touched: ${occupied.join('; ')}`)
  // cr3 AHR-CORE-M4: the monitor hook is installed after the arrays are
  // built, and a foreign PROGRAM line refuses it — ask the OWNER here, while
  // the disks are untouched, never after the wipe. The owner's answer also
  // catches a write target that cannot be resolved or read (own.11), which
  // used to pass this check and then fail the write AFTER the wipe.
  const takeable = await mdadmConf.canTakePool(mdadmConfPath)
  switch (takeable.code) {
    case 'ok':
      break
    case 'foreign':
      throw new Error(foreignProgramRefusal(takeable.program))
    case 'unreadable':
      throw new Error(foreignProgramUnreadable(takeable.reason))
    case 'link-unresolved':
      throw new Error(foreignProgramLinkUnresolved(takeable.path, takeable.reason))
  }
  if (opts.diskCache)
    await requireComposableNow(executor, opts.diskCache, spec.disks.map(d => d.id), opts.mdadmConfPath)
  if (opts.intentDir !== undefined)
    await clearIntent(name, opts.intentDir)

  // Deterministic disk ordinals (the `d<n>` of partition labels): ascending
  // rounded size, id as tie-break — the same order §2.1 sorts by.
  const disks = spec.disks
    .map(d => ({ id: d.id, rawBytes: d.usableBytes, roundedBytes: floorToGranularity(d.usableBytes) }))
    .sort((a, b) => a.roundedBytes - b.roundedBytes || a.id.localeCompare(b.id))

  // --- Wipe + partition (GT-12: prior signatures are a hazard, not residue) --
  const planned = ledger.planned
  for (const [i, disk] of disks.entries()) {
    const devPath = `/dev/disk/by-id/${disk.id}`
    // Only protected bands are partitioned (§2.6); a disk participates in a
    // band when it reaches the band's upper boundary. Both sets are contiguous
    // from byte 0, so the slice chain planDiskPartitions validates holds.
    const slices: AhrBandSlice[] = protectedBands
      .filter(b => disk.roundedBytes >= b.range.endBytes)
      .map(b => ({ band: b.band, startBytes: b.range.startBytes, endBytes: b.range.endBytes }))
    const specs = planDiskPartitions({
      poolName: name,
      diskNumber: i + 1,
      diskUsableBytes: disk.roundedBytes,
      diskRawBytes: disk.rawBytes,
      slices,
    })

    updateProgress(`Wiping ${disk.id} (${i + 1}/${disks.length})`)
    // THE POINT OF NO RETURN. Everything before this is planning; from here on
    // the selected disks carry only what THIS attempt put there, which is what
    // makes an automatic rollback safe (issue #11).
    ledger.destructive = true
    await run(executor, WIPEFS, ['-a', devPath])
    // Recorded once ITS OWN wipe succeeded (story ident.3 (a)): from here the
    // disk carries only this attempt's work, so the rollback may scrub it even
    // if the zap or the partitioning below fails halfway. A disk whose wipe
    // failed — busy, held, someone else's after all — never enters the list,
    // and the rollback never touches it.
    planned.push({
      id: disk.id,
      devPath,
      partNumberByBand: new Map(specs.map(s => [s.band, s.number])),
    })
    await run(executor, SGDISK, ['--zap-all', devPath])
    updateProgress(`Partitioning ${disk.id} (${specs.length} band slice${specs.length === 1 ? '' : 's'})`)
    await run(executor, SGDISK, [...specs.flatMap(s => s.sgdiskArgs), devPath])
  }
  updateProgress('Settling udev (partition device nodes)')
  // `udevadm settle` IS sufficient here, unlike on the expansion path (issue
  // #12, which needs `partx -a`). The difference is holders, not luck: create
  // only ever runs on disks the inventory reported 'available' and has just
  // wiped, so nothing holds them and sgdisk's whole-table BLKRRPART re-read
  // succeeds — the partitions exist by the time udev is asked about them.
  // Expansion partitions disks whose OTHER slices are live md members, and the
  // kernel refuses to re-read a held disk's table. If create ever gains the
  // ability to partition an in-use disk, it needs the expansion path's
  // partx-then-verify treatment.
  await run(executor, UDEVADM, udevSettleArgs(), { timeoutMs: UDEVADM_SETTLE_BUDGET_MS })

  // --- Clear ghost md state on the fresh partitions (§2.6) --------------------
  updateProgress('Clearing stale md signatures on new partitions')
  await clearGhostMdSignatures(
    executor,
    planned.flatMap(disk => Array.from(disk.partNumberByBand.values(), partNumber => ({ diskId: disk.id, partNumber }))),
  )

  // --- One mdadm array per protected band ------------------------------------
  const mdDevices: string[] = []
  const arrayNames: string[] = []
  for (const band of protectedBands) {
    const arrayName = `${name}-r${band.band}`
    const mdDev = `/dev/md/${arrayName}`
    const members = planned
      .filter(d => d.partNumberByBand.has(band.band))
      .map(d => `/dev/disk/by-id/${d.id}-part${d.partNumberByBand.get(band.band)}`)
    updateProgress(`Creating array ${arrayName} (${band.level}×${members.length})`)
    await run(executor, MDADM, [
      '--create',
      mdDev,
      `--level=${band.level}`,
      `--raid-devices=${members.length}`,
      '--metadata=1.2',
      `--name=${arrayName}`,
      // Explicit, deterministic data offset (GT-5) — the default varies with
      // member size and the headroom backs backup-file-free reshapes (GT-6).
      ahrDataOffsetArg(band.heightBytes),
      // Explicit write-intent bitmap (mdadm only defaults it ≥100 GB members):
      // md's differential-resilver analog — a transiently-offline member
      // re-adds with a fast catch-up sync instead of a full rebuild.
      '--bitmap=internal',
      '--run',
      ...members,
    ])
    // The array's identity, read from the device just created and recorded at
    // once (story ident.3): until the pin below lands, nothing on the system
    // says this array is the pool's, and a failed create's rollback needs to
    // know which arrays to stop — by UUID, never by a name another array could
    // share.
    const uuid = parseMdadmDetailExport((await run(executor, MDADM, mdadmDetailExportArgs(mdDev))).stdout).uuid
    if (!uuid)
      throw new Error(`could not read the md UUID of ${mdDev} — refusing to pin without an identity`)
    ledger.createdArrayUuids.push(uuid)
    // Wipe the fresh array's signatures IMMEDIATELY, unconditionally: a device
    // ANAS created one command ago can hold nothing but residue. That residue is
    // real, and NOTHING ELSE REACHES IT — an LVM PV label + VG metadata live at
    // the md DATA OFFSET (~128 MiB deep, INSIDE the member partitions), far
    // below anything partition- or disk-level wiping touches, and destroy's
    // `pvremove` can only clear PVs that LVM could still SEE. Recreating the
    // same deterministic geometry re-exposes the dead pool's labels byte for
    // byte, LVM "finds" the old VG, and pvcreate rightly refuses without -ff
    // (issue #17, pve5 2026-08-09).
    // Wiping here — before mdadm --detail, the pins, and any udev/LVM scan —
    // makes create immune to the whole resurrection class, whatever destroy
    // could or could not reach.
    await run(executor, WIPEFS, ['-a', mdDev])
    mdDevices.push(mdDev)
    arrayNames.push(arrayName)
  }

  // --- Pin names + monitor hook, then refresh the initramfs -------------------
  // The OWNER writes the pins and the hook in one edit and runs the reloads the
  // movement earns (initramfs then monitor); it reports what each said. A
  // reload that failed left the text in place (ruling 2026-11-28): the pool is
  // finished and the failure is a fact reported after the rollback try.
  const pins: MdadmArrayPin[] = arrayNames.map((arrayName, i) => ({ name: arrayName, uuid: ledger.createdArrayUuids[i] }))
  const mdadm = await mdadmConf.pinAndInstallHook(executor, mdadmConfPath, pins, { onStep: mdadmProgress('Pinning arrays in mdadm.conf', updateProgress) })
  if (mdadm.code !== 'written' && mdadm.code !== 'unchanged')
    throw new Error(mdadmChangeRefusal(mdadm, mdadmConfPath))

  // --- LVM: PVs in band order → one VG → one LV -------------------------------
  // LVM_MIXED_BLOCK_ARGS on every call: a mixed-media pool's bands legitimately
  // differ in logical block size (a 4Kn member makes its band 4096), which LVM
  // refuses by default — issue #8, where a 4Kn + 512e create died at vgcreate
  // AFTER the disks were wiped and the initial sync was already running.
  updateProgress('Creating LVM stack (PVs → VG → LV)')
  for (const mdDev of mdDevices)
    await run(executor, PVCREATE, [...LVM_MIXED_BLOCK_ARGS, mdDev])
  await run(executor, VGCREATE, [...LVM_MIXED_BLOCK_ARGS, name, ...mdDevices])
  await run(executor, LVCREATE, [...LVM_MIXED_BLOCK_ARGS, '-y', '-l', '100%FREE', '-n', `${name}-vol`, name])

  // --- btrfs on the single LV (filesystem ONLY — never btrfs-RAID) ------------
  // --sectorsize 4096 is EXPLICIT, not inherited from the CPU page size: it is
  // what makes a mixed-block-size LV safe (4096 ≥ the LV's stacked logical
  // block size, always), so the guarantee must not depend on the host's arch.
  const lvPath = ahrLvPath(name)
  updateProgress('Creating btrfs filesystem')
  // cr.34 (WAVE3-DESIGN §6.3): mkfs.btrfs discards the whole LV first — 30 min.
  await run(executor, MKFS_BTRFS, ['-L', name, '-d', 'single', '-m', 'dup', '--sectorsize', String(BTRFS_SECTOR_SIZE), lvPath], { timeoutMs: 1_800_000 })

  // --- Subvolume layout (§12): @data (mounted) + @snapshots (outside) ---------
  // Mount the top-level briefly at the mountpoint dir, carve the two
  // subvolumes, unmount — the pool then mounts `subvol=@data`, so snapshots
  // live OUTSIDE the operator's tree and rollback is a subvolume swap.
  const { mountpoint } = ledger
  // cr.52s-f F6: the mountpoint is created THROUGH ITS OPENED PARENT (the pin +
  // readlink proof, the leaf mkdir'd at `/proc/self/fd/<fd>/<leaf>`) — never
  // `mkdir(recursive)` on a textual path (the cr.52s-c swap: a parent exchanged
  // for a symlink between the door's re-gate and the mkdir created directories
  // THROUGH the link as root). A missing parent is refused naming it — the
  // create door's gate refuses it before the wipe; this is the second door.
  await createMountpointThroughOpenedParent(mountpoint)
  updateProgress('Creating btrfs subvolume layout (@data, @snapshots)')
  // cr.52r D3: mounted through the DIRECTORY the daemon opened (the top-level
  // btrfs pool's subvolid=5 mount); the kernel resolves `/proc/self/fd/3`, so a
  // parent swapped after the open cannot redirect the mount.
  const topLevel = await mountThroughOpenedDir(executor, mountpoint, ['-c', '-t', 'btrfs', '-o', 'subvolid=5', '--', lvPath])
  if (topLevel.exitCode !== 0)
    throw new Error(topLevel.stderr.trim() || `mount exited ${topLevel.exitCode}`)
  try {
    await run(executor, BTRFS, ['subvolume', 'create', join(mountpoint, SUBVOL_DATA)])
    await run(executor, BTRFS, ['subvolume', 'create', join(mountpoint, SUBVOL_SNAPSHOTS)])
  }
  finally {
    await run(executor, UMOUNT, ['--', mountpoint])
  }

  // --- Mountpoint + fstab persistence + mount (subvol=@data) -------------------
  updateProgress(`Mounting at ${mountpoint}`)
  const written = ahrFstabEntry(name, mountpoint, true)
  // The owner writes the line and reloads systemd as one act (own.9). A reload
  // that failed does NOT stop the create (operator ruling 2026-11-27): the
  // line is written, the mount below goes ahead, and the caller says what is
  // stale once the pool is mounted.
  const change = await fstabMounts.create(executor, opts.fstabPath, written)
  if (change.code !== 'written') {
    const failed = mountChangeError(change, { mountpoint, fstabPath: opts.fstabPath })
    if (failed !== null)
      throw failed
    throw new Error(`the /etc/fstab owner answered '${change.code}' to the new line for pool '${name}' at ${mountpoint} — the create cannot continue`)
  }
  ledger.fstabEntriesWritten.push(written)
  // cr.52r D3: the pool mounts DIRECTLY from the entry just written, through
  // the daemon-opened directory (the fd pins the mount; `-c` keeps the kernel
  // target as `/proc/self/fd/3`).
  await mountAhrPool(executor, { name, mountpoint, subvolLayout: true }, written)

  // Initial resync is NOT awaited — the pool is usable now; the read layer
  // shows the build progress as `resyncing`.
  updateProgress('Notifying PVE')
  await pveNotify(
    executor,
    'info',
    'AHR pool created',
    `Pool '${name}' (${tier === 'ahr1' ? '1-disk' : '2-disk'} fault tolerance, ${arrayNames.length} array${arrayNames.length === 1 ? '' : 's'}) was created and mounted at ${mountpoint}. The initial redundancy sync continues in the background; the pool is usable now.`,
  )

  return { created: name, mountpoint, arrays: arrayNames, reload: change.reload, mdadm }
}

/**
 * Create an AHR pool, rolling the partial stack back if anything fails (issue
 * #11).
 *
 * WHY AUTOMATIC TEARDOWN IS SAFE HERE, and nowhere else in ANAS: create WIPES
 * the selected disks as its first destructive act. From that instant the disks
 * contain only what this very attempt built, so tearing it down can destroy no
 * operator data — the alternative (leaving it) strands the disks in a half-built
 * state that no verb but a manual Destroy can clear, while the useless initial
 * sync grinds on for hours.
 *
 * The teardown REUSES {@link destroyAhrPool} — the same checks-then-acts path
 * the operator's own Destroy takes, proven on pve5 against a half-built
 * mid-recovery stack. There is deliberately no second teardown implementation to
 * drift out of step with the first.
 *
 * It calls the SERVICE, not the route: the 409 confirm gate exists to make an
 * operator state their intent to destroy data that is theirs. Here the job is
 * cleaning up what it ITSELF created seconds ago, on disks the operator already
 * confirmed for wiping when they started the create. A second confirmation would
 * have nothing new to tell them, and there is no operator in the loop to answer
 * it — the job is already failing.
 *
 * The job always fails with the ORIGINAL error (the actual diagnosis), annotated
 * with what happened to the partial pool. If the rollback ALSO fails, both are
 * reported: the original first, because it is still the thing that went wrong.
 *
 * KNOWN LIMITATION (accepted, out of scope): this is in-process. A daemon crash
 * or restart mid-create cannot run it, and the boot scan has no create branch
 * (unlike expansions, which persist an intent). Such a pool surfaces as `failed`
 * with Destroy available — visible and actionable, just not automatic.
 */
export async function createAhrPool(
  executor: CommandExecutor,
  spec: AhrCreateSpec,
  updateProgress: (message: string) => void,
  opts: AhrCreateOptions,
): Promise<{ created: string, mountpoint: string, arrays: string[] }> {
  const ledger: CreateLedger = {
    destructive: false,
    mountpoint: spec.mountpoint ?? join(ahrMountBase(opts.mountBase), spec.name),
    planned: [],
    createdArrayUuids: [],
    fstabEntriesWritten: [],
  }
  // The write target for every mdadm.conf sentence and check in this job — the
  // symlink rule applied ONCE, so the create, its rollback and its survivors
  // all name the same path.
  const mdadmConfPath = mdadmFile.resolvedPath({ explicit: opts.mdadmConfPath })

  let created: { created: string, mountpoint: string, arrays: string[], reload: ReloadReport, mdadm: MdadmChange }
  try {
    created = await executeCreate(executor, spec, updateProgress, opts, ledger, mdadmConfPath)
  }
  catch (err) {
    const original = err instanceof Error ? err.message : String(err)
    // Nothing destructive ran — the disks are untouched and there is nothing to
    // undo. Propagate the diagnosis unchanged; annotating it would imply a
    // cleanup that never needed to happen.
    if (!ledger.destructive)
      throw err

    updateProgress('Create FAILED — rolling back the partial pool')
    let rollbackError: string | null = null
    // The rollback's own daemon-reload, when the owner's reload failed: the
    // rollback is DONE all the same (today only systemd's units are stale).
    let rollbackReload: string | null = null
    // What the rollback's own unpin left to say (own.11): pins it could not
    // remove, or a reload that failed after it removed them. The rollback is
    // DONE all the same; the words say what survived.
    let rollbackConf: string[] = []
    try {
      const rolled = await destroyAhrPool(
        executor,
        {
          name: spec.name,
          // `mounted: true` lets destroy CONSIDER the mountpoint; its own live
          // findmnt check decides whether anything is actually mounted, so this
          // is correct at every stage — before the first mount and after it.
          // It unmounts only a filesystem whose SOURCE is this pool's LV (cr3
          // AHR-CORE-H1): whatever else sits at the path is left alone.
          mounted: true,
          mountpoint: ledger.mountpoint,
          disks: ledger.planned.map(d => ({
            id: d.id,
            partitions: Array.from(d.partNumberByBand.values(), n => ({ device: `/dev/disk/by-id/${d.id}-part${n}` })),
          })),
          // Identity by construction (story ident.3): the arrays this attempt
          // created, pinned or not, and the disks it wiped itself — nothing
          // else on the node is reachable from this teardown.
          createdArrayUuids: ledger.createdArrayUuids,
          disksWipedByCaller: true,
          // Only the lines this attempt wrote (cr3 AHR-CORE-H1).
          fstabEntriesWritten: ledger.fstabEntriesWritten,
        },
        m => updateProgress(`Rollback: ${m}`),
        { fstabPath: opts.fstabPath, mdadmConfPath: opts.mdadmConfPath },
      )
      if (!rolled.reload.ok)
        rollbackReload = rolled.reload.message
      if (rolled.mdadmConf !== undefined) {
        rollbackConf = mdadmDestroyWarnings(spec.name, mdadmConfPath, rolled.mdadmConf)
        // An unpin that WROTE NOTHING leaves the pool's ARRAY lines in the
        // conf, and the name check reads them: a retry under the same name is
        // refused until they are gone, whatever the marker above promises.
        if (rolled.mdadmConf.code !== 'written' && rolled.mdadmConf.code !== 'unchanged')
          rollbackConf.push(`the name '${spec.name}' stays in use until those lines are removed`)
      }
    }
    catch (rbErr) {
      rollbackError = rbErr instanceof Error ? rbErr.message : String(rbErr)
    }
    // The rollback IS done when only its reload failed (operator ruling
    // 2026-11-27): the words say what survived, never that the rollback failed.
    const rollbackNotes = rollbackError === null
      ? [
          ...(rollbackReload !== null ? [`systemd did not reload after the rollback (${rollbackReload}) — run 'systemctl daemon-reload'`] : []),
          ...rollbackConf,
        ]
      : []
    const reloadNote = rollbackNotes.map(note => `; ${note}`).join('')

    // Tell the operator either way — a create that failed while they were not
    // watching must never be discoverable only by reading job history. PVE's own
    // notification channel is the one that survives a daemon restart.
    await pveNotify(
      executor,
      'warning',
      'AHR pool creation failed',
      rollbackError === null
        ? `Creating pool '${spec.name}' failed: ${original}\n\nThe partial pool was rolled back — the selected disks are blank and the create can be retried.${rollbackNotes.length > 0 ? `\n\n${rollbackNotes.join('; ')}` : ''}`
        : `Creating pool '${spec.name}' failed: ${original}\n\nThe automatic rollback ALSO failed: ${rollbackError}\n\nThe partial pool is still on the disks — destroy it from the Hybrid RAID view before retrying.`,
    ).catch(() => {
      // Best-effort: a notification failure must never mask the real error.
    })

    if (rollbackError === null)
      throw new Error(`${original}${ROLLED_BACK_MARKER}${reloadNote}`)
    throw new Error(`${original} — the automatic rollback ALSO FAILED: ${rollbackError}; the partial pool is still on the disks and must be destroyed manually before retrying`)
  }

  // The pool is CREATED and MOUNTED; only a reload is stale (operator ruling
  // 2026-11-27/11-28). This runs OUTSIDE the try above, so nothing is rolled
  // back — the create failed for the job's record, not for the pool.
  const failures = createReloadFailures({
    name: spec.name,
    mountpoint: created.mountpoint,
    fstabPath: opts.fstabPath,
    mdadmConfPath,
    reload: created.reload,
    mdadm: created.mdadm,
  })
  if (failures.length > 0) {
    for (const failure of failures) {
      await pveNotify(executor, 'warning', failure.title, failure.sentence).catch(() => {
        // Best-effort, as the failure notify above.
      })
    }
    throw new Error(failures.map(f => f.sentence).join(' | '))
  }
  return { created: created.created, mountpoint: created.mountpoint, arrays: created.arrays }
}

/** One failed reload of a create that still finished: the notification title and the sentence the job fails with. */
interface CreateReloadFailure {
  title: string
  sentence: string
}

/**
 * The survivors sentences for a create that FINISHED but whose reloads did not
 * — the fstab reload, then the initramfs, then the monitor, in that order. ONE
 * place builds them from the three reports; the job joins the sentences and
 * notifies each failed one.
 */
function createReloadFailures(args: {
  name: string
  mountpoint: string
  fstabPath: string
  mdadmConfPath: string
  reload: ReloadReport
  mdadm: MdadmChange
}): CreateReloadFailure[] {
  const { name, mountpoint, fstabPath, mdadmConfPath, reload, mdadm } = args
  const failures: CreateReloadFailure[] = []
  if (!reload.ok) {
    failures.push({
      title: 'AHR pool created; systemd did not reload',
      sentence: `AHR pool create '${name}' failed — ${reload.message}; the pool is created and mounted at '${mountpoint}'; its line is written in ${fstabPath}; systemd's units are stale — run 'systemctl daemon-reload'; nothing was rolled back`,
    })
  }
  if (mdadm.code === 'written') {
    if (mdadm.initramfs !== null && !mdadm.initramfs.ok) {
      failures.push({
        title: 'AHR pool created; the initramfs was not refreshed',
        sentence: `AHR pool create '${name}' failed — ${mdadm.initramfs.message}; the pool is created and mounted at '${mountpoint}'; its arrays are pinned in ${mdadmConfPath}; the initramfs was not refreshed, so the next boot may assemble the arrays under other names — run 'update-initramfs -u'; nothing was rolled back`,
      })
    }
    if (mdadm.monitor !== null && !mdadm.monitor.ok) {
      failures.push({
        title: 'AHR pool created; mdmonitor was not restarted',
        sentence: `AHR pool create '${name}' failed — ${mdadm.monitor.message}; the pool is created and mounted at '${mountpoint}'; the monitor hook is written in ${mdadmConfPath}; mdmonitor was not restarted, so array events do not reach ANAS until it restarts — run 'systemctl restart mdmonitor.service'; nothing was rolled back`,
      })
    }
  }
  return failures
}

/**
 * Remount a btrfs-forced-readonly pool read-write (story ahrcache.1 slice 2,
 * AHR-DESIGN §13 "Resolved 2026-09-24"): `umount` then `mount`, nothing else.
 *
 * UMOUNT + MOUNT, not `mount -o remount,rw`, and that is measured rather than
 * chosen (GT-20). After an I/O error aborts a metadata transaction btrfs sets a
 * flag that a remount cannot clear:
 *
 *   # mount -o remount,rw /mnt/anas-ahr/gtcache
 *   mount: /mnt/anas-ahr/gtcache: mount point not mounted or bad option.
 *   BTRFS error (device dm-0 state EMA): remounting read-write after error is
 *   not allowed
 *
 * `umount` + `mount` restored rw cleanly on the same pool and reset
 * `btrfs device stats` to zero. So the cheap-looking call is the one that does
 * not work, and the expensive one — which breaks every open handle on the
 * filesystem — is the only recovery there is. That cost is what the route's
 * confirm gate is for.
 *
 * The mount carries the pool's OWN fstab line as stored — its spec and every
 * option it has (`subvol=@data`, `nofail`, the iSCSI ordering pair, and whatever
 * the operator added: `noatime`, `compress=`, …), mounted directly through the
 * daemon-opened directory (cr.52r D3, cr.52s-a). The line is read BEFORE the
 * unmount, so an unreadable fstab refuses with nothing done; a pool with no line
 * re-mounts with ANAS's defaults and the progress says so. This verb never
 * invents a mount, it re-runs the one the node already has.
 *
 * The result is VERIFIED, never assumed: `mount` can succeed and land read-only
 * again when the underlying cause is still there, and reporting that as success
 * would send the operator away from the one screen that could tell them.
 */
export async function remountAhrPool(
  executor: CommandExecutor,
  pool: { name: string, mountpoint: string, subvolLayout: boolean | null },
  updateProgress: (message: string) => void,
  opts: { fstabPath?: string } = {},
): Promise<{ mountpoint: string, readOnly: boolean }> {
  // cr3 review 3 / cr4 D-30: a layout that could not be read refuses before
  // the unmount. The remount route's `systemPoolGate` proves the mount table
  // readable at the confirm and again in the job, so a null layout here means
  // the pool is not mounted — the one cause this sentence may name.
  if (pool.subvolLayout === null)
    throw new Error(`pool '${pool.name}' is not mounted, so its layout cannot be read and its mount cannot be verified — nothing was unmounted. Mount it from the Hybrid RAID view, then try again`)
  const line = await ahrPoolLineForRemount(executor, opts.fstabPath ?? fstabFile.configuredPath(), pool.name, updateProgress, pool.mountpoint)

  updateProgress(`Unmounting ${pool.mountpoint}`)
  await run(executor, UMOUNT, ['--', pool.mountpoint], { busyPath: pool.mountpoint })

  updateProgress(`Mounting ${pool.mountpoint}`)
  await mountAhrPool(executor, pool, line)

  const readOnly = await isAhrMountReadOnly(executor, pool.mountpoint)
  // cr3: a mount table that could not be read never verifies the remount —
  // "writable again" is exactly the claim it cannot make.
  if (readOnly === null)
    throw new Error(`pool '${pool.name}' was mounted again, but the kernel mount table could not be read to verify it is writable — check the Hybrid RAID view before relying on it`)
  if (readOnly) {
    throw new Error(
      `pool '${pool.name}' mounted again but is STILL read-only. btrfs re-applies the flag when the fault that caused it `
      + `is still present — check the pool's read cache and its band arrays in the Hybrid RAID view, and \`dmesg\` for the `
      + `BTRFS error that names the device`,
    )
  }
  return { mountpoint: pool.mountpoint, readOnly: false }
}

/**
 * The refusal a move whose pool has no line of its own to carry answers when
 * its layout could not be read: ANAS's default line would need the layout, so
 * the move cannot be made without one.
 */
function unknownLayoutRefusal(name: string, fstabPath: string): Error {
  return new Error(`pool '${name}' is not mounted, so its layout cannot be read, and it has no line of its own in ${fstabPath} to carry — nothing was unmounted. Mount it from the Hybrid RAID view, then try again`)
}

/**
 * The refusal a move answers UNDER the writer's lock when the pool's own line
 * went away during the unmount and ANAS's default line cannot stand in for it:
 * the pool is down and the sentence says so.
 */
function unknownLayoutDuringMove(name: string, fstabPath: string, mountpoint: string): Error {
  return new Error(`the line of pool '${name}' in ${fstabPath} went away during the move, and the pool is not mounted so its layout cannot be read — the pool is unmounted. Mount it from the Hybrid RAID view at '${mountpoint}'`)
}

/** The pool facts a move decides from — the mountpoint it was read at and the layout read from it. */
interface PoolMoveFacts {
  name: string
  mountpoint: string
  subvolLayout: boolean | null
}

/** Why a move is refused — a fact, never a sentence; the mapper below says it in the move's words. */
type PoolMoveRefusal
  = | { kind: 'duplicated', mountpoint: string, lines: number[] }
    | { kind: 'exists', mountpoint: string }
    | { kind: 'other-device', mountpoint: string, spec: string, device: string }
    | { kind: 'unresolved-line', mountpoint: string, spec: string }
    | { kind: 'layout-unknown' }

/** What the move decides on one text: the entry to mount and the file it produces, or the refusal. */
type PoolMoveDecision
  = | { text: string, moved: MountEntry }
    | { refuse: PoolMoveRefusal }

/**
 * THE move decision (own.9 b fold 4): one pure function on the current text,
 * asked TWICE — on the function's first read, to refuse before the unmount what
 * can already be refused, and under the config writer's lock, where its answer
 * is what gets written. Both uses ask this same function on the text in front
 * of them, so a file that changed in between (the operator edits the line while
 * the pool unmounts) is decided from the line the lock actually finds — main's
 * behaviour — never from a stale read.
 *
 * Rules, in order:
 *  a. THE line that stands for the pool (`ahrPoolLineAt`: the line in ANAS's
 *     spelling wins, zero commands; else the one that resolves to its volume);
 *  b. that line's mountpoint, or the pool's, on more than one line → `duplicated`;
 *  c. the NEW mountpoint carrying a line other than the one being moved → `exists`;
 *  d. THE pool's ACTIVE line moves with only its mountpoint changed, however
 *     it is spelled — its spec and the operator's options stay;
 *  e. otherwise ANAS's default line is written, which needs the layout — a
 *     layout that could not be read → `layout-unknown`;
 *  f. main's transform, byte for byte: the found line is removed and the moved
 *     one appended, in ONE write.
 */
function poolMoveDecision(current: string, pool: PoolMoveFacts, newMountpoint: string, owners: ReadonlyMap<string, SpecOwner>): PoolMoveDecision {
  // b. a mountpoint on more than one line would leave it on two after the move.
  const poolLines = mountItemFor(current, pool.mountpoint)?.lines ?? []
  if (poolLines.length > 1)
    return { refuse: { kind: 'duplicated', mountpoint: pool.mountpoint, lines: poolLines } }
  // a. the line that STANDS FOR the pool — or a line at its mountpoint that is
  // another device's (or could not be resolved): that line is not the pool's,
  // and moving the pool onto it would replace another filesystem's line.
  const at = ahrPoolLineAt(current, pool.name, { mountpoint: pool.mountpoint }, owners)
  if (at.code === 'foreign') {
    return { refuse: at.owner.code === 'other'
      ? { kind: 'other-device', mountpoint: pool.mountpoint, spec: at.entry.spec, device: at.owner.device }
      : { kind: 'unresolved-line', mountpoint: pool.mountpoint, spec: at.entry.spec } }
  }
  // The line this move REPLACES: THE line (carried as stored) or the pool's
  // DISABLED line in ANAS's spelling (removed; main wrote a default in its
  // place, one line for the volume, never two).
  const existing = at.code === 'line' || at.code === 'disabled' ? at.entry : undefined
  if (existing !== undefined) {
    const existingLines = mountItemFor(current, existing.mountpoint)?.lines ?? []
    if (existingLines.length > 1)
      return { refuse: { kind: 'duplicated', mountpoint: existing.mountpoint, lines: existingLines } }
  }
  // c. a move must never put a second line on its TARGET — unless the line at
  // the target IS the one being moved (the operator moved it there already).
  const target = mountItemFor(current, newMountpoint)
  const movingTheTarget = existing !== undefined && sameConfigPath(existing.mountpoint, newMountpoint)
  if (target !== null && !movingTheTarget)
    return { refuse: { kind: 'exists', mountpoint: newMountpoint } }
  // d/e. THE pool's ACTIVE line is carried AS STORED however it is spelled
  // (`UUID=`, `LABEL=` and the others: its spec and every operator option stay); a disabled
  // line and no line alike are replaced by ANAS's default line, which needs the
  // layout.
  const moved = at.code === 'line'
    ? { ...at.entry, mountpoint: newMountpoint }
    : pool.subvolLayout === null
      ? null
      : ahrFstabEntry(pool.name, newMountpoint, pool.subvolLayout)
  if (moved === null)
    return { refuse: { kind: 'layout-unknown' } }
  // f. main's transform: remove the line that stood for the pool, append the moved one.
  return { text: addMount(existing ? removeMount(current, existing.mountpoint) : current, moved), moved }
}

/** What every sentence about a pool move is told. */
interface PoolMoveSubject {
  name: string
  target: string
  oldMountpoint: string
  fstabPath: string
}

/**
 * The refusal in the move's own words — the same sentence the shared mapper
 * gives (`exists` and `duplicated` through it), and the layout refusal as its
 * phase's sentence: `duringMove` is the lock-held use (the line went away while
 * the pool was unmounted), not the pre-unmount one (nothing was unmounted).
 */
function poolMoveRefusalError(refusal: PoolMoveRefusal, subject: PoolMoveSubject, duringMove: boolean): Error {
  const moment = duringMove ? 'under-lock' : 'before'
  switch (refusal.kind) {
    case 'exists':
      return new Error(mountAlreadyInFstab(refusal.mountpoint))
    case 'duplicated':
      return new GuardRefusalError(duplicateKeyRefusal(refusal.mountpoint, refusal.lines, '/etc/fstab'))
    case 'other-device':
      return new Error(foreignPoolLineSentence({ fstabPath: subject.fstabPath, mountpoint: refusal.mountpoint, spec: refusal.spec, name: subject.name, device: refusal.device, moment }))
    case 'unresolved-line':
      return new Error(foreignPoolLineSentence({ fstabPath: subject.fstabPath, mountpoint: refusal.mountpoint, spec: refusal.spec, name: subject.name, device: null, moment }))
    case 'layout-unknown':
      return duringMove
        ? unknownLayoutDuringMove(subject.name, subject.fstabPath, subject.oldMountpoint)
        : unknownLayoutRefusal(subject.name, subject.fstabPath)
  }
}

/**
 * `mountChangeError`, told that THIS job already unmounted the pool: an owner
 * answer that wrote nothing must not leave the operator thinking nothing
 * happened — the pool is down, and it stays down until it is mounted again.
 * An `exists` answer is about the move's TARGET — the sentence names the new
 * path, not the old one. The mounts route's `settleMountChangeAfterUnmount` is
 * the same idea for a MOUNT's line; its subject and its clause are the mount's,
 * this one's are the pool's and the old mountpoint's, and both append their
 * clause through the one `withUnmountClause`.
 */
function poolMoveError(
  result: FstabEdit<PoolMoveRefusal>,
  subject: PoolMoveSubject,
  unmounted: boolean,
): Error | null {
  const clause = `pool '${subject.name}' was already unmounted by this job and stays unmounted — mount it from the Hybrid RAID view at '${subject.oldMountpoint}'`
  let failed: Error | null
  if (result.code === 'written' || result.code === 'unchanged')
    failed = null
  else if (result.code === 'refused')
    failed = poolMoveRefusalError(result.refusal, subject, true)
  else
    failed = mountChangeError(result, { mountpoint: subject.target, fstabPath: subject.fstabPath })
  if (failed === null || !unmounted)
    return failed
  if (failed instanceof GuardRefusalError)
    return new GuardRefusalError({ ...failed.refusal, message: withUnmountClause(failed.refusal.message, clause) })
  failed.message = withUnmountClause(failed.message, clause)
  return failed
}

/**
 * Change a pool's mountpoint (route-validated: absolute, not reserved, no
 * collisions — and cr.52s-f F6: the new mountpoint's PARENT must exist, refused
 * at the gate (route and job) before anything is unmounted, never a recursive
 * chain a user could re-point). Brief service interruption at the old path:
 * umount → surgical fstab rewrite → mount at the new path. The only mutable
 * identity an AHR pool has — everything else (md names, VG/LV) is fixed at
 * creation.
 */
export async function changeAhrMountpoint(
  executor: CommandExecutor,
  pool: { name: string, mountpoint: string, mounted: boolean, subvolLayout: boolean | null },
  newMountpoint: string,
  updateProgress: (message: string) => void,
  opts: { fstabPath: string },
): Promise<{ mountpoint: string, reload: { ok: true } | { ok: false, message: string } }> {
  const { name } = pool
  const subvolLayout = pool.subvolLayout
  const subject: PoolMoveSubject = { name, target: newMountpoint, oldMountpoint: pool.mountpoint, fstabPath: opts.fstabPath }
  const facts: PoolMoveFacts = { name, mountpoint: pool.mountpoint, subvolLayout }
  // The file is read ONCE before the unmount: the unreadable handling and the
  // EARLY decision both answer from it. An absent fstab reads as an empty one;
  // a failed read is never "no line".
  const read = await fstabFile.read(opts.fstabPath)
  if (read.code === 'unreadable') {
    // cr3 review 3 / cr4 D-30: the one sentence the unmounted, layout-blind
    // pool answers — it must not be replaced by the generic file refusal.
    if (subvolLayout === null)
      throw new Error(`could not read ${opts.fstabPath} for a line of pool '${name}' to carry (${read.reason}), and the pool is not mounted so its layout cannot be read — nothing was unmounted`)
    const failed = mountChangeError({ code: 'unreadable', path: read.path, reason: read.reason }, { mountpoint: pool.mountpoint, fstabPath: opts.fstabPath })
    if (failed !== null)
      throw failed
    throw new Error(`could not read ${opts.fstabPath} for a line of pool '${name}' (${read.reason}) — nothing was unmounted`)
  }
  const current = read.code === 'ok' ? read.text : ''
  // The lines at the pool's mountpoint that are not its own by spelling are
  // resolved BEFORE the first decision, so a line that is not the pool's is
  // refused before anything is unmounted. The map is keyed by spec and reused
  // under the lock: a spec the lock's text gained since is not in it, and the
  // decision refuses rather than take a line it never resolved.
  const owners = await resolveSpecOwners(executor, current, name)
  // The SAME decision that runs under the writer's lock runs here first, on the
  // first read, only to refuse BEFORE the unmount what can already be refused.
  // What it answers here is never written — the lock's answer is.
  const early = poolMoveDecision(current, facts, newMountpoint, owners)
  if ('refuse' in early)
    throw poolMoveRefusalError(early.refuse, subject, false)

  // Whether THIS job unmounted the pool: an fstab change that then writes
  // nothing leaves it down, and the error must say so (see `poolMoveError`).
  let unmounted = false
  if (pool.mounted) {
    updateProgress(`Unmounting ${pool.mountpoint}`)
    await run(executor, UMOUNT, ['--', pool.mountpoint], { busyPath: pool.mountpoint })
    unmounted = true
  }

  updateProgress('Rewriting the fstab entry (surgical)')
  // The entry the UNDER-LOCK decision produced — the line the mount below uses.
  let moved: MountEntry | null = null
  const change = await fstabMounts.edit<PoolMoveRefusal>(executor, opts.fstabPath, (locked) => {
    const decision = poolMoveDecision(locked, facts, newMountpoint, owners)
    if ('refuse' in decision)
      return { refuse: decision.refuse }
    moved = decision.moved
    return { text: decision.text }
  })
  // `unchanged`: the file already holds exactly what this move would write (the
  // operator moved the line to the new path himself while the pool unmounted).
  // No-change is success (operator ruling 2026-11-27): nothing was written, no
  // reload ran, and the pool mounts from that line, as main's write-then-mount
  // did for the same file.
  const failed = poolMoveError(change, subject, unmounted)
  if (failed !== null)
    throw failed

  updateProgress(`Mounting at ${newMountpoint}`)
  // cr.52s-f F6: through the opened parent, same rule as the create (no chain
  // ever mkdir'd through a planted link). The move's GATE — route and job
  // re-run, BEFORE the unmount — already refuses a missing parent naming it,
  // so a pool is never unmounted toward nowhere; this is the second door.
  await createMountpointThroughOpenedParent(newMountpoint)
  // cr.52r D3: the move's mount, through the daemon-opened directory — the
  // line just written, as written.
  await mountAhrPool(executor, { name, mountpoint: newMountpoint, subvolLayout }, moved)
  // The old mountpoint directory stays (plain umount semantics — the mounts
  // feature's recorded decision).

  // The pool is MOUNTED at its new path; a failed reload only leaves systemd's
  // units stale (operator ruling 2026-11-27) — nothing is rolled back. The
  // fact goes back to the caller, which turns it into the job's warning.
  return { mountpoint: newMountpoint, reload: change.code === 'written' && !change.reload.ok ? { ok: false, message: change.reload.message } : { ok: true } }
}
