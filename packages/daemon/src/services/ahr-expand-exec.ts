import type {
  AhrExpansionIntent,
  AhrExpansionStep,
  AhrPool,
  AhrPreviewBand,
} from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { LvmPv } from '../parsers/lvm-report.js'
import type { MdadmDetailExport } from '../parsers/mdadm-detail.js'
import type { MdstatArray } from '../parsers/mdstat.js'
import type { RetireVerdict } from './ahr-identity.js'
import type { AhrExpansionPlan, ExistingBand } from './ahr-layout.js'
import { btrfsUsageArgs, parseBtrfsUsage } from '../parsers/btrfs-usage.js'
import { parseFindmnt } from '../parsers/findmnt.js'
import { isLvmReport, LVS_ARGS, parseLvsReport, parsePvsReport, parseVgsReport, PVS_ARGS, VGS_ARGS } from '../parsers/lvm-report.js'
import { MD_CLEAR_WANT_REPLACEMENT, mdMemberStateAttr, parseMdMemberState } from '../parsers/md-member-state.js'
import { matchAhrArrayName, mdadmDetailExportArgs, parseMdadmDetailExport } from '../parsers/mdadm-detail.js'
import { mdCannotRebuild, mdMemberInSync, MDSTAT_CAT_ARGS, parseMdstat } from '../parsers/mdstat.js'
import { BAND_LOST_HALT_TAIL, bandLostDuringWaitMessage, bandLostRefusalMessage } from './ahr-band-lost.js'
import { UNKNOWN_PV_NAME } from './ahr-cache-state.js'
import { LVM_MIXED_BLOCK_ARGS } from './ahr-exec.js'
import { ahrDataOffsetArg, ahrDataOffsetBytes, planDiskPartitions } from './ahr-geometry.js'
import { clearGhostMdSignatures } from './ahr-ghost-clear.js'
import { classifyRetiredPartitionWithReason, examineMember, mayZapRetiredDisk, readAhrPoolIdentity, requirePoolVg, retiredDiskKeptSentence } from './ahr-identity.js'
import { clearIntent, defaultAhrIntentDir, writeIntent } from './ahr-intent.js'
import { AHR_SIZE_GRANULARITY_BYTES, floorToGranularity, fmtBytes, fmtKnownBytes, isPvUnderSized } from './ahr-layout.js'
import { mdadmChangeRefusal } from './ahr-mdadm-conf.js'
import { AHR_FINDMNT_ARGS, arrayState, bandSlotMembers, stripSubvolSuffix } from './ahr-topology.js'
import { mdadmFile } from './mdadm-conf-file.js'
import { mdadmConf } from './mdadm-conf-owner.js'
import { pveNotify } from './pve-notify.js'
import { mdSysPath, readMdAttr, writeMdAttr } from './selfheal-io.js'
import { UDEVADM, UDEVADM_SETTLE_BUDGET_MS, udevSettleArgs } from './udev-settle.js'

/**
 * AHR expansion step executor (11.6, §5) — the dangerous part, kept dumb:
 * the planner owns every layout decision; this module only realizes the
 * ordered step list. Each step is DETECT-THEN-DELTA (§5.1): read what the
 * system IS, do only the remaining delta — that, not a persisted step log,
 * is what makes resume "recompute-and-continue" (§5.3).
 *
 * Hard rules:
 *  - NEVER `--backup-file` (§5.1/GT-6): offset-based reshapes only. mdadm
 *    demanding one is a design-violation signal — fail with its stderr,
 *    never work around.
 *  - NEVER re-issue a reshape: `reshape-wait` only observes /proc/mdstat;
 *    the kernel owns reshape resumability.
 *  - NEVER declare an expansion complete (or clear its intent) while one of
 *    the pool's arrays is still syncing (issue #4) — md publishes a grown
 *    array size only when the reshape ENDS, so every size-dependent step that
 *    ran before then honestly no-op'd against the OLD size.
 *  - The filesystem grows LAST, only after the LV beneath is verified
 *    extended.
 *  - A step failure halts in a known state: intent → 'halted', PVE error
 *    notification naming the failed layer, return. The pool stays as it is
 *    (usually mounted and usable).
 */

const CAT = '/usr/bin/cat'
const LSBLK = '/usr/bin/lsblk'
const SGDISK = '/usr/sbin/sgdisk'
const MDADM = '/usr/sbin/mdadm'
const PARTX = '/usr/bin/partx'
const REALPATH = '/usr/bin/realpath'

/**
 * Bounded wait for a freshly added partition to become a device + by-id link.
 * Short and few: BLKPG add is synchronous and the udev symlink follows within
 * milliseconds — this exists to absorb that lag, not to mask a real refusal.
 */
const PARTITION_APPEAR_ATTEMPTS = 10
const PARTITION_APPEAR_INTERVAL_MS = 200
const PVCREATE = '/usr/sbin/pvcreate'
const PVRESIZE = '/usr/sbin/pvresize'
const VGEXTEND = '/usr/sbin/vgextend'
const LVEXTEND = '/usr/sbin/lvextend'
const PVS = '/usr/sbin/pvs'
const VGS = '/usr/sbin/vgs'
const LVS = '/usr/sbin/lvs'
const BTRFS = '/usr/bin/btrfs'
const FINDMNT = '/usr/bin/findmnt'

const MIB = 1024 ** 2

/** mdadm stderr demanding a backup file — the GT-6 design-violation signal. */
const BACKUP_FILE_RE = /backup[ -]?file/i

/** `md/<pool>-r<band>` step target. */
const MD_TARGET_RE = /^md\/(.+)-r(\d+)$/

/** Runs of whitespace in mdadm's words (a refusal can span lines) and the full stop that may end them. */
const WHITESPACE_RUN_RE = /\s+/g
const FINAL_STOP_RE = /\.$/

/** Trailing partition number of a kernel partition name (`sdq1`, `nvme0n1p2`). */
const PART_NUMBER_RE = /(\d+)$/

/**
 * Detection slack for the LVM no-op checks: PV metadata (~1 MiB) + extent
 * rounding (4 MiB default) sit between an md array's size and its PV's, and a
 * REAL growth delta is at least the 1 GiB layout granularity — so anything
 * within this margin is "already done".
 */
const LVM_SLACK_BYTES = 128 * MIB

/** VG free space below this is "nothing left to extend into" (< 2 extents). */
const VG_FREE_EPSILON_BYTES = 8 * MIB

/** `lsblk` args for one disk: its partitions with sizes + labels. */
export function diskLsblkArgs(device: string): string[] {
  return ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL', device]
}

function byIdPath(diskId: string): string {
  return `/dev/disk/by-id/${diskId}`
}

function partByIdPath(diskId: string, partNumber: number): string {
  return `/dev/disk/by-id/${diskId}-part${partNumber}`
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// ---- Inputs / outcome -------------------------------------------------------

export interface ExpansionInput {
  pool: AhrPool
  intent: AhrExpansionIntent
  plan: AhrExpansionPlan
}

/**
 * The guard's seams into a long expansion job (story cr.38 session B,
 * WAVE3-DESIGN §3.2, §4.3). The executor calls `release` before every md wait
 * it only WATCHES (a reshape, a replace copy, a recovery) and `reguard` before
 * every step that changes the pool, so the pool is not held for days by a job
 * that is waiting on the kernel, and every act is gated against the pool as it
 * is NOW — never the one the route read. Absent (the executor's own tests, the
 * dev entry) = no locks to give back and nothing to re-gate.
 */
export interface ExpansionHooks {
  /** Give the job's locks back before an md wait (`ctx.release()`). */
  release: () => void
  /**
   * Re-acquire the locks, re-read the pool and re-run the guard's id, intent
   * and gates (`ctx.reguard()`); resolves with the pool as it is now, throws
   * the refusal.
   */
  reguard: () => Promise<AhrPool>
  /**
   * Re-acquire the locks only — for the guided replace's retire of the
   * outgoing disk, which runs after the expansion cleared its intent, so there
   * is no expansion left to re-gate (the step re-reads the disk itself), and
   * for its cleanup after the incoming disk failed (cr5.rp), which undoes the
   * job's own act and must not be stopped by a gate.
   */
  reacquire: () => Promise<void>
}

export interface ExpansionOptions {
  /** Intent store directory (default ANAS_AHR_INTENT_DIR / /etc/anas/ahr). */
  intentDir?: string
  /** The guard's release/reguard seams (cr.38); absent = none. */
  hooks?: ExpansionHooks
  /** reshape-wait poll interval (default 3000 ms; tests shrink it). */
  pollIntervalMs?: number
  /** Structured step-transition log sink (default console — journald, §7.1). */
  log?: (line: string) => void
  /** mdadm.conf location the array-create pin writes (the server's resolved path). */
  mdadmConfPath?: string
  /** md sysfs reads and writes of the guided replace (cr5.rp); absent = the owner's. Tests hand their own. */
  mdAttrs?: MdAttrs
}

export interface ExpansionOutcome {
  ok: boolean
  /** The plan's steps with their final statuses. */
  steps: AhrExpansionStep[]
  /** The step that halted the pipeline, when !ok. */
  failedStep?: AhrExpansionStep
  /** The failure message, when !ok. */
  error?: string
  /**
   * The error that halted the run, when it is the guard's (cr.38): a reguard
   * refusal carries its own `jobErrorCode`, and the job rethrows it so the UI
   * reads the refusal's code, not a generic failure.
   */
  cause?: unknown
}

// ---- Existing-band projection (planner input from a live pool) --------------

/**
 * Project a live pool's arrays into the §2.3 planner's immutable
 * {@link ExistingBand} constraints. Boundaries come from partition geometry,
 * never disk-size guesses: an interior slice's size is exactly the band
 * height (+1 MiB GPT displacement in band 0 — GT-4); when every member's
 * slice clamps to its disk's end, the boundary is those disks' §2.5 rounded
 * usable size — by construction where the clamped slice ends.
 */
export function projectExistingBands(pool: AhrPool): ExistingBand[] {
  const arrays = [...pool.arrays]
  arrays.sort((a, b) => a.band - b.band)
  const out: ExistingBand[] = []
  let start = 0
  for (const [i, arr] of arrays.entries()) {
    const exactHeights: number[] = []
    const clampedUsables: number[] = []
    for (const member of arr.members) {
      const disk = pool.disks.find(d => d.id === member.disk)
      const part = disk?.partitions.find(p => p.band === arr.band)
      if (!disk || !part)
        continue
      const isTopSlice = !disk.partitions.some(p => p.band > arr.band)
      const covered = MIB + disk.partitions.reduce((sum, p) => sum + p.sizeBytes, 0)
      if (isTopSlice && disk.sizeBytes > 0 && disk.sizeBytes - covered < MIB)
        clampedUsables.push(floorToGranularity(disk.sizeBytes))
      else
        exactHeights.push(part.sizeBytes + (i === 0 ? MIB : 0))
    }
    let end: number
    if (exactHeights.length > 0)
      end = start + Math.max(...exactHeights)
    else if (clampedUsables.length > 0)
      end = Math.min(...clampedUsables)
    else
      throw new Error(`cannot project band ${arr.band} of pool '${pool.name}' — no member partition geometry found`)
    if (end <= start)
      throw new Error(`projected band ${arr.band} of pool '${pool.name}' has a non-positive height — partition geometry is inconsistent`)
    out.push({
      band: arr.band,
      startBytes: start,
      endBytes: end,
      level: arr.level,
      // Spare slices (mdstat `(S)`, §11) are NOT band members: the planner
      // must never require the spare disk in the approved set, count it
      // toward member totals, or treat it as growable membership. Nor is a
      // replacement md is copying onto (`(R)`): cr5.rp, node proof item b, a
      // Resume during a running replace counted it and read the band as
      // shrinking from 3 members to 2.
      members: bandSlotMembers(arr).map(m => m.disk),
    })
    start = end
  }
  return out
}

// ---- Shared system-reading helpers ------------------------------------------

/** A command that must succeed; throws its stderr verbatim otherwise. */
async function execChecked(executor: CommandExecutor, command: string, args: string[]): Promise<string> {
  const r = await executor.exec(command, args)
  if (r.exitCode !== 0) {
    const stderr = r.stderr.trim() || `${command} ${args.join(' ')} exited ${r.exitCode}`
    if (BACKUP_FILE_RE.test(r.stderr)) {
      throw new Error(
        `mdadm demanded a backup file — that violates the AHR offset-based reshape mandate (§5.1/GT-6) `
        + `and is never worked around; the array's data offsets need investigation. mdadm said: ${stderr}`,
      )
    }
    throw new Error(stderr)
  }
  return r.stdout
}

export interface DiskTree {
  /** Whole-disk kernel name. */
  kernel: string
  sizeBytes: number
  parts: { name: string, number: number | null, sizeBytes: number, partlabel: string | null }[]
}

/** One disk's live partition view, or null when the device is absent. */
export async function readDiskTree(executor: CommandExecutor, device: string): Promise<DiskTree | null> {
  const r = await executor.exec(LSBLK, diskLsblkArgs(device))
  if (r.exitCode !== 0)
    return null
  interface Node { name?: string, type?: string, size?: number, partlabel?: string | null, children?: Node[] }
  let root: { blockdevices?: Node[] }
  try {
    root = JSON.parse(r.stdout)
  }
  catch {
    return null
  }
  const disk = (root.blockdevices ?? []).find(d => d.type === 'disk' && d.name)
  if (!disk)
    return null
  const parts = (disk.children ?? [])
    .filter(c => c.type === 'part' && c.name)
    .map(c => ({
      name: c.name!,
      number: PART_NUMBER_RE.test(c.name!) ? Number.parseInt(c.name!.match(PART_NUMBER_RE)![1], 10) : null,
      sizeBytes: c.size ?? 0,
      partlabel: c.partlabel ?? null,
    }))
  return { kernel: disk.name!, sizeBytes: disk.size ?? 0, parts }
}

/** One resolved (live) band array — kernel handle valid for this pass only. */
export interface ResolvedArray {
  band: number
  kernelName: string
  /** Kernel device path (`/dev/md127`) — the handle commands run against. */
  dev: string
  md: MdstatArray
  detail: MdadmDetailExport
}

/**
 * Resolve a pool's live arrays (GT-2/GT-3 discipline): /proc/mdstat discovers,
 * `--detail --export` identifies. Keyed by band.
 *
 * Only the pool's OWN arrays (story ident.3, identity audit #4): a same-named
 * array whose UUID is not pinned for the pool and that is not a PV of its VG
 * is someone else's, and used to win the band slot here — after which every
 * grow, spare add, re-add and spare removal acted on its members. The rule is
 * the shared one ({@link readAhrPoolIdentity}). An unreadable mdstat still
 * throws: "no arrays" must never be concluded from a read that failed.
 */
export async function resolveAhrArrays(executor: CommandExecutor, poolName: string, mdadmConfPath?: string): Promise<Map<number, ResolvedArray>> {
  const mdstatText = await execChecked(executor, CAT, MDSTAT_CAT_ARGS)
  const out = new Map<number, ResolvedArray>()
  const identity = await readAhrPoolIdentity(executor, poolName, { mdstatText, ...(mdadmConfPath !== undefined ? { mdadmConfPath } : {}) })
  for (const a of identity.arrays)
    out.set(a.band, { band: a.band, kernelName: a.kernelName, dev: a.dev, md: a.mdstat, detail: a.detail })
  return out
}

const bandLabelCache = new Map<string, RegExp>()
/** `<pool>-d<n>-b<band>` partition-label matcher (d-number-agnostic). */
function bandLabelRe(poolName: string, band: number): RegExp {
  const key = `${poolName}:${band}`
  let re = bandLabelCache.get(key)
  if (!re) {
    re = new RegExp(`^${poolName}-d\\d+-b${band}$`)
    bandLabelCache.set(key, re)
  }
  return re
}

/** The `<pool>-d(\d+)-` label prefix, for d-number recovery/assignment. */
/** A disk's slice of one band (`<pool>-d<n>-b<band>`), or undefined. */
function bandSlice(disk: DiskTree | null, poolName: string, band: number): DiskTree['parts'][number] | undefined {
  return disk?.parts.find(p => p.partlabel !== null && bandLabelRe(poolName, band).test(p.partlabel))
}

const dNumberCache = new Map<string, RegExp>()
function dNumberRe(poolName: string): RegExp {
  let re = dNumberCache.get(poolName)
  if (!re) {
    re = new RegExp(`^${poolName}-d(\\d+)-b\\d+$`)
    dNumberCache.set(poolName, re)
  }
  return re
}

/** lsblk args reused from the topology reader for the pool-wide label scan. */
const POOL_SCAN_LSBLK_ARGS = ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL']

/**
 * The `d<n>` ordinal for a disk's partition labels: its own existing labels
 * win (a disk keeps its number for life); a fresh disk gets max(seen)+1 from a
 * pool-wide label scan.
 */
async function resolveDiskNumber(executor: CommandExecutor, poolName: string, disk: DiskTree): Promise<number> {
  const re = dNumberRe(poolName)
  for (const p of disk.parts) {
    const m = p.partlabel?.match(re)
    if (m)
      return Number.parseInt(m[1], 10)
  }
  // cr3 AHR-CORE-L10: a scan that could not see never reads as "no labels" —
  // max 0 handed a joining disk `d1`, a label another member already carries.
  // An unreadable or unparsable tree stops the step before sgdisk writes.
  let max = 0
  const r = await executor.exec(LSBLK, POOL_SCAN_LSBLK_ARGS)
  if (r.exitCode !== 0)
    throw new Error(`cannot read the pool-wide partition labels (lsblk: ${r.stderr.trim().split('\n')[0] || `exit ${r.exitCode}`}) — the disk '${disk.kernel}' cannot be given a disk number that no other '${poolName}' disk carries; nothing was partitioned`)
  interface Node { partlabel?: string | null, children?: Node[] }
  let roots: Node[]
  try {
    const parsed = JSON.parse(r.stdout) as { blockdevices?: unknown }
    if (!Array.isArray(parsed.blockdevices))
      throw new Error('no blockdevices array')
    roots = parsed.blockdevices as Node[]
  }
  catch {
    throw new Error(`the pool-wide partition label scan (lsblk) answered in an unexpected shape — the disk '${disk.kernel}' cannot be given a disk number that no other '${poolName}' disk carries; nothing was partitioned`)
  }
  const walk = (node: Node): void => {
    const m = node.partlabel?.match(re)
    if (m)
      max = Math.max(max, Number.parseInt(m[1], 10))
    for (const child of node.children ?? [])
      walk(child)
  }
  for (const dev of roots)
    walk(dev)
  return max + 1
}

/**
 * DETECT-THEN-DELTA partitioning of one disk: compute the disk's full slice
 * chain from the plan's protected bands, skip every slice whose partition
 * already exists (matched by its band label), and sgdisk only the missing
 * ones. Exported for the replace job, which partitions the incoming disk
 * before its first `mdadm --add`.
 *
 * Every partition THIS call creates then goes through the signature-clearing
 * owner (cr5.sg, GT 2026-12-04 S6/S7): a slice laid at a zapped old
 * filesystem's start carries its labels inside the new partition, and the
 * expansion's own disk re-check later reads such a disk as something else.
 * Partitions that already existed are never handed to the owner.
 */
export async function ensureDiskPartitions(
  executor: CommandExecutor,
  poolName: string,
  diskId: string,
  previewBands: AhrPreviewBand[],
): Promise<{ created: number }> {
  const dev = byIdPath(diskId)
  const disk = await readDiskTree(executor, dev)
  if (!disk)
    throw new Error(`disk '${diskId}' is not present — a missing disk is never partitioned around`)
  const usable = floorToGranularity(disk.sizeBytes)
  const slices = previewBands
    .filter(b => b.level !== null && b.range.endBytes <= usable)
    .map(b => ({ band: b.band, startBytes: b.range.startBytes, endBytes: b.range.endBytes }))
  if (slices.length === 0)
    return { created: 0 }

  const diskNumber = await resolveDiskNumber(executor, poolName, disk)
  const specs = planDiskPartitions({ poolName, diskNumber, diskUsableBytes: usable, diskRawBytes: disk.sizeBytes, slices })
  const missing = specs.filter((spec) => {
    if (bandSlice(disk, poolName, spec.band))
      return false // slice already carved (any d-number)
    const collision = disk.parts.find(p => p.number === spec.number)
    if (collision) {
      throw new Error(
        `partition ${spec.number} already exists on '${diskId}' with unexpected label `
        + `'${collision.partlabel ?? ''}' — refusing to touch a partition ANAS does not recognize`,
      )
    }
    return true
  })
  if (missing.length === 0)
    return { created: 0 }

  await execChecked(executor, SGDISK, [...missing.flatMap(s => s.sgdiskArgs), dev])

  // sgdisk wrote the GPT, but on a disk that is IN USE (every member disk of a
  // live pool is — md holds its existing slices) the kernel REFUSES the
  // BLKRRPART whole-table re-read that would publish the new partition. The
  // node never appears, and `udevadm settle` cannot help: it drains the udev
  // queue for events that were never generated (issue #12 — the expansion then
  // died ~6.5 minutes later in expectedBandMembers, far from the cause).
  //
  // `partx -a` uses BLKPG to add partitions ONE AT A TIME, which needs no
  // exclusive re-read and works on a held disk. It reports "error adding
  // partitions" for the ones the kernel already knows, which is expected and
  // harmless here — we verify the real outcome below rather than trusting an
  // exit code that conflates "already present" with "failed".
  await executor.exec(PARTX, ['-a', dev])
  // udev still owns the by-id SYMLINKS, and those it does emit events for.
  await executor.exec(UDEVADM, udevSettleArgs(), { timeoutMs: UDEVADM_SETTLE_BUDGET_MS })

  // VERIFY, never assume. Reporting this step done without the devices present
  // is what turned a partitioning failure into an unrelated error six minutes
  // downstream. The step that creates a thing is the step that must prove it.
  const expected = missing.map(s => s.number)
  const appeared = await waitForPartitions(executor, dev, diskId, expected)
  if (appeared.length > 0) {
    throw new Error(
      `partition${appeared.length === 1 ? '' : 's'} ${appeared.join(', ')} on '${diskId}' `
      + `${appeared.length === 1 ? 'was' : 'were'} written to the GPT but never appeared as ${appeared.length === 1 ? 'a device' : 'devices'} — `
      + `the kernel did not adopt the new partition table (the disk is in use, so a whole-table re-read is refused). `
      + `Check \`partx -a ${dev}\` and \`dmesg\`; the slice exists on disk, so re-running the expansion is safe`,
    )
  }
  // Present AND clean: wipe the old signatures out of exactly the partitions
  // this call created — the same owner pool creation and spare attach use.
  await clearGhostMdSignatures(executor, missing.map(s => ({ diskId, partNumber: s.number })))
  return { created: missing.length }
}

/**
 * Wait (bounded) for each expected partition number to exist as BOTH a kernel
 * device and its `-partN` by-id symlink — the two forms every later step uses.
 * Returns the numbers that never showed up (empty = all present).
 *
 * Polling rather than a single check because BLKPG add and the udev symlink
 * that follows it are asynchronous; polling rather than a fixed sleep because
 * the normal case resolves in one pass.
 */
async function waitForPartitions(
  executor: CommandExecutor,
  dev: string,
  diskId: string,
  expected: readonly number[],
): Promise<number[]> {
  let outstanding = [...expected]
  for (let attempt = 0; attempt < PARTITION_APPEAR_ATTEMPTS && outstanding.length > 0; attempt++) {
    if (attempt > 0)
      await sleep(PARTITION_APPEAR_INTERVAL_MS)
    const tree = await readDiskTree(executor, dev)
    const present = new Set((tree?.parts ?? []).map(p => p.number).filter((n): n is number => n !== null))
    const stillMissing: number[] = []
    for (const number of outstanding) {
      if (!present.has(number)) {
        stillMissing.push(number)
        continue
      }
      // The kernel has it; the by-id link the md steps address it by may lag.
      const link = await executor.exec(REALPATH, [`${byIdPath(diskId)}-part${number}`])
      if (link.exitCode !== 0)
        stillMissing.push(number)
    }
    outstanding = stillMissing
  }
  return outstanding
}

interface BandMember {
  diskId: string
  partKernel: string
  partNumber: number
  partByIdPath: string
}

/**
 * The member partitions a band SHOULD have per the plan: every approved disk
 * tall enough for the band, each contributing its labeled slice. A serving
 * disk without its slice fails the step (the plan's partition steps precede
 * every md step — a missing slice means something external interfered).
 */
async function expectedBandMembers(
  executor: CommandExecutor,
  poolName: string,
  band: AhrPreviewBand,
  approvedDisks: string[],
): Promise<BandMember[]> {
  const out: BandMember[] = []
  for (const diskId of approvedDisks) {
    const disk = await readDiskTree(executor, byIdPath(diskId))
    if (!disk)
      throw new Error(`approved disk '${diskId}' is not present — a missing disk is never treated as intent (§5.3)`)
    if (floorToGranularity(disk.sizeBytes) < band.range.endBytes)
      continue
    const part = bandSlice(disk, poolName, band.band)
    if (!part || part.number === null)
      throw new Error(`disk '${diskId}' has no partition for band ${band.band} — the partition step did not complete`)
    out.push({ diskId, partKernel: part.name, partNumber: part.number, partByIdPath: partByIdPath(diskId, part.number) })
  }
  return out
}

/** Numeric mdadm level for a shared-schema level ('raid5' → '5'). */
function levelNumber(level: string): string {
  return level.replace('raid', '')
}

/**
 * Attach one disk's labeled band slice to its band array as a hot spare
 * (§11). Idempotent: an existing member (spare or otherwise) is left alone.
 * Shared by the spare-attach verb (services/ahr-spare.ts) and the expansion
 * coupling below. Returns true when a slice was actually added.
 */
export async function addSpareSlice(
  executor: CommandExecutor,
  poolName: string,
  diskId: string,
  band: number,
  arrayDev: string,
  currentMemberKernels: ReadonlySet<string>,
): Promise<boolean> {
  const disk = await readDiskTree(executor, byIdPath(diskId))
  if (!disk)
    throw new Error(`spare disk '${diskId}' is not present — a missing disk is never worked around`)
  const part = bandSlice(disk, poolName, band)
  if (!part || part.number === null)
    throw new Error(`spare disk '${diskId}' has no partition for band ${band} — the partition step did not complete`)
  if (currentMemberKernels.has(part.name))
    return false // already attached (resume/no-op path)
  await execChecked(executor, MDADM, [arrayDev, '--add-spare', partByIdPath(diskId, part.number)])
  return true
}

/**
 * Slot hygiene shared by spare-attach (§11) and Re-add (11.9): `--remove
 * detached` any FAULTY member whose device node is now ABSENT. Covers the
 * reboot-less return a name match misses: the disk re-enumerates under a NEW
 * kernel name, so the faulty slot still names the old (gone) node. Never
 * touches a faulty-but-PRESENT disk — that stays for Replace/Re-add to own.
 * Returns true when a `--remove detached` was issued.
 */
export async function removeDetachedFaultySlots(
  executor: CommandExecutor,
  arrayDev: string,
  members: readonly MdstatArray['members'][number][],
): Promise<boolean> {
  const faulty = members.filter(m => m.faulty)
  if (faulty.length === 0)
    return false
  let anyAbsent = false
  for (const m of faulty) {
    const real = await executor.exec(REALPATH, [`/dev/${m.device}`])
    if (real.exitCode !== 0)
      anyAbsent = true
  }
  if (!anyAbsent)
    return false
  await executor.exec(MDADM, [arrayDev, '--remove', 'detached'])
  return true
}

// ---- reshape-wait ----------------------------------------------------------

interface WaitContext {
  poolName: string
  label: string
  kernelName: string
  pollIntervalMs: number
  updateProgress: (message: string) => void
  log: (line: string) => void
  /** Kernel names already error-notified for degraded-during-sync (§8 once). */
  degradedNotified: Set<string>
}

/**
 * Observe one array until its sync thread (reshape/resync/recover) finishes.
 * NEVER issues a command beyond reading /proc/mdstat — the kernel owns
 * reshape resumability (§5.1). Throws when the array disappears or goes
 * INACTIVE (the GT-8 family — e.g. an external event mid-wait); a
 * degraded-but-reshaping array CONTINUES, with one 'error' notification for
 * the §8 combined-risk state.
 */
async function waitForArrayIdle(executor: CommandExecutor, ctx: WaitContext): Promise<void> {
  let lastDecile = -1
  for (;;) {
    const text = await execChecked(executor, CAT, MDSTAT_CAT_ARGS)
    const md = parseMdstat(text).find(a => a.kernelName === ctx.kernelName)
    if (!md)
      throw new Error(`array ${ctx.label} (${ctx.kernelName}) disappeared from /proc/mdstat during the wait`)
    if (!md.active) {
      throw new Error(
        `array ${ctx.label} went INACTIVE during the wait (all members demoted to spares — the GT-8 `
        + `post-interruption state). The daemon's boot recovery ladder (mdadm --run, then --readwrite) `
        + `restores it; Resume the expansion afterwards.`,
      )
    }
    // cr5 C1: a band that fails WHILE it is watched is never progress and
    // never idle — md can print a frozen recovery line for it, or none at all
    // with every slot `U` (captured), and the caller would wait for ever or
    // report redundancy restored.
    if (mdCannotRebuild(md))
      throw new Error(bandLostDuringWaitMessage(ctx.label, mdCounts(md)))
    const degraded = (md.raidDevices !== null && md.activeDevices !== null && md.activeDevices < md.raidDevices)
      || md.members.some(m => m.faulty)
    if (degraded && md.sync && !ctx.degradedNotified.has(ctx.kernelName)) {
      ctx.degradedNotified.add(ctx.kernelName)
      await pveNotify(
        executor,
        'error',
        `AHR: disk failed during reshape (${ctx.poolName})`,
        `Array ${ctx.label} is degraded while its ${md.sync.action} continues — the combined-risk state (§8): `
        + `md will finish the operation degraded, but a second disk failure now means data loss. `
        + `Do not remove any disk; replace the failed one as soon as the operation completes.`,
      )
    }
    if (md.sync) {
      const pct = md.sync.percent
      const speed = md.sync.speedKibPerSec !== null ? `${(md.sync.speedKibPerSec / 1024).toFixed(1)} MiB/s` : 'speed n/a'
      const eta = md.sync.finishMinutes !== null ? `ETA ${Math.ceil(md.sync.finishMinutes)} min` : 'ETA n/a'
      ctx.updateProgress(`${md.sync.action} ${ctx.label}: ${pct.toFixed(1)}% (${speed}, ${eta})${degraded ? ' — DEGRADED' : ''}`)
      const decile = Math.floor(pct / 10)
      if (decile > lastDecile) {
        lastDecile = decile
        ctx.log(`ahr.expand pool=${ctx.poolName} step=reshape-wait target=${ctx.label} progress=${pct.toFixed(1)}%`)
      }
      await sleep(ctx.pollIntervalMs)
      continue
    }
    if (md.syncDelayed || md.syncPending) {
      ctx.updateProgress(`${ctx.label}: sync queued behind another array`)
      await sleep(ctx.pollIntervalMs)
      continue
    }
    return
  }
}

// ---- The completion invariant (issue #4) -----------------------------------

/**
 * The bands of `poolName` whose array still has a size-changing sync in
 * flight or queued — the condition under which an expansion must NOT be
 * declared complete (issue #4). Matches what {@link waitForArrayIdle} waits
 * out: a running sync, or one `DELAYED`/`PENDING` behind another array.
 *
 * `check` (a scrub) is deliberately NOT a hold: it reads the array without
 * ever changing its size, so it cannot orphan a size-dependent step, and
 * blocking an expansion's completion behind a multi-hour scrub would be a
 * false hold.
 *
 * Observation only — /proc/mdstat + `--detail --export`, no mutation.
 */
export async function syncingAhrBands(executor: CommandExecutor, poolName: string, mdadmConfPath?: string): Promise<number[]> {
  const bands: number[] = []
  for (const [band, resolved] of await resolveAhrArrays(executor, poolName, mdadmConfPath)) {
    const { md } = resolved
    if ((md.sync !== null && md.sync.action !== 'check') || md.syncDelayed || md.syncPending)
      bands.push(band)
  }
  bands.sort((a, b) => a - b)
  return bands
}

// ---- What LVM reports for the pool's band arrays (issue #13, cr5.pv) --------

/**
 * What LVM reports for one band array of the pool: no PV on it, a PV in no
 * volume group, a PV in another volume group, or a PV in the pool's own.
 * `underSized` is {@link isPvUnderSized} on the PV's size against its device's
 * (issue #13); an unread size is never under-sized.
 */
export type BandPv
  = | { band: number, dev: string, pv: 'none' }
    | { band: number, dev: string, pv: 'no-vg', underSized: boolean }
    | { band: number, dev: string, pv: 'other-vg', vgName: string }
    | { band: number, dev: string, pv: 'pool-vg', underSized: boolean, freeBytes: number | null }

/** A PV of the pool's VG that is not one of its band arrays, with free space on it (null: LVM did not report it). */
export interface StrayFreePv { name: string, freeBytes: number | null }

/**
 * The one read of the pool's band PVs (cr5.pv, result-code rule): `read` with
 * every band array {@link resolveAhrArrays} returns for the pool, ascending,
 * and the free space LVM reports on PVs of the pool's VG that are not band
 * arrays; or why `pvs` could not be read. Nothing is concluded from a failed
 * read, in either direction. A report that shows NO band array of the pool in
 * the pool's VG (review F1: `{"pv":[]}` parses as a report) cannot be right for
 * a live pool, whose volume sits on at least one band PV: it counts as a read
 * that failed (`pvs-no-pool-band`), never as "every band has no PV".
 */
export type PoolBandPvs
  = | { status: 'read', bands: BandPv[], strayFree: StrayFreePv[] }
    | { status: 'pvs-failed', exitCode: number, stderr: string }
    | { status: 'pvs-unparsable' }
    | { status: 'pvs-no-pool-band', devs: string[] }

/**
 * Sort the pool's band arrays by what `pvs` reports for each: pure, so the
 * captures drive it directly. A PV is a band's when LVM names it by the
 * array's kernel path or by `/dev/md/<pool>-r<N>`.
 */
function classifyPoolBandPvs(poolName: string, pvs: readonly LvmPv[], arrays: ReadonlyMap<number, { dev: string }>): PoolBandPvs {
  const bandNames = new Set<string>()
  const bands: BandPv[] = []
  for (const [band, { dev }] of arrays) {
    const alias = `/dev/md/${poolName}-r${band}`
    bandNames.add(dev).add(alias)
    const pv = pvs.find(p => p.name === dev || p.name === alias)
    if (!pv)
      bands.push({ band, dev, pv: 'none' })
    else if (pv.vgName === null)
      bands.push({ band, dev, pv: 'no-vg', underSized: isPvUnderSized(pv.sizeBytes, pv.devSizeBytes) })
    else if (pv.vgName !== poolName)
      bands.push({ band, dev, pv: 'other-vg', vgName: pv.vgName })
    else
      bands.push({ band, dev, pv: 'pool-vg', underSized: isPvUnderSized(pv.sizeBytes, pv.devSizeBytes), freeBytes: pv.freeBytes })
  }
  // Ascending band order: the steps must read bottom-up like every other plan.
  bands.sort((a, b) => a.band - b.band)
  if (bands.length > 0 && !bands.some(b => b.pv === 'pool-vg'))
    return { status: 'pvs-no-pool-band', devs: bands.map(b => b.dev) }
  const strayFree = pvs
    .filter(p => p.vgName === poolName && p.name !== UNKNOWN_PV_NAME && !bandNames.has(p.name))
    .filter(p => p.freeBytes === null || p.freeBytes >= VG_FREE_EPSILON_BYTES)
    .map(p => ({ name: p.name, freeBytes: p.freeBytes }))
  return { status: 'read', bands, strayFree }
}

/**
 * Read `pvs` and the pool's band arrays and classify them
 * ({@link classifyPoolBandPvs}). `resolveAhrArrays` still throws on an
 * unreadable mdstat: no band is concluded from a read that failed.
 */
export async function readPoolBandPvs(executor: CommandExecutor, poolName: string, mdadmConfPath?: string): Promise<PoolBandPvs> {
  const res = await executor.exec(PVS, PVS_ARGS)
  if (res.exitCode !== 0)
    return { status: 'pvs-failed', exitCode: res.exitCode, stderr: res.stderr }
  if (!isLvmReport(res.stdout, 'pv'))
    return { status: 'pvs-unparsable' }
  return classifyPoolBandPvs(poolName, parsePvsReport(res.stdout), await resolveAhrArrays(executor, poolName, mdadmConfPath))
}

/** The operator's path when `pvs` could not be read. */
const PVS_UNREAD_PATH = `Run 'pvs' on the node to see why, fix it, then Resume the expansion.`

/** Why `pvs` could not be read, as the first sentence of a refusal. */
function pvsUnreadSentence(poolName: string, read: Exclude<PoolBandPvs, { status: 'read' }>): string {
  if (read.status === 'pvs-no-pool-band') {
    return `ANAS could not read LVM's physical volumes: 'pvs' answered, but its report shows none of the band arrays of pool '${poolName}' (${read.devs.join(', ')}) `
      + `in volume group '${poolName}', and the pool's volume sits on at least one of them.`
  }
  if (read.status === 'pvs-unparsable')
    return `ANAS could not read LVM's physical volumes: 'pvs' answered with no report ANAS can read.`
  const said = read.stderr.trim().split('\n')[0]
  return `ANAS could not read LVM's physical volumes: 'pvs' exited ${read.exitCode}${said ? ` (${said})` : ''}.`
}

/** `md/<pool>-r<N> (/dev/mdX)`, how every sentence below names a band array. */
function bandArrayName(poolName: string, b: BandPv): string {
  return `band array md/${poolName}-r${b.band} (${b.dev})`
}

/**
 * Rule 2 (cr5.pv): a PV of another volume group on a band array is never
 * taken. `didNot` is what ANAS left undone, in its own words.
 */
function otherVgSentence(poolName: string, foreign: readonly (BandPv & { pv: 'other-vg' })[], didNot: string): string {
  const parts = foreign.map(b => `the physical volume on ${bandArrayName(poolName, b)} in volume group '${b.vgName}'`)
  return `LVM reports ${parts.join(' and ')}, not in the pool's volume group '${poolName}'. `
    + `ANAS never takes a physical volume out of another volume group, so it ${didNot}. `
    + `Check with 'pvs': if that volume group keeps nothing on the band array, remove the physical volume from it `
    + `(${foreign.map(b => `vgreduce ${b.vgName} ${b.dev}`).join(', ')}), then Resume the expansion; otherwise Abandon the expansion.`
}

/**
 * The LVM steps a pool's band arrays still owe, derived from what LVM reports
 * and never from what an earlier run said it did (issue #13, cr5.pv):
 *
 *  - pvCreate: a band array with no PV on it;
 *  - pvResize: a PV smaller than its grown array (issue #13);
 *  - vgExtend: a band array whose PV is not in the pool's VG (or not yet made);
 *  - lvExtend: any of the above, or free space on the band arrays' PVs inside
 *    the pool's VG that the pool volume has not taken;
 *  - fsGrow: the fs-grow step on its own, so a Resume after lv-extend ran and
 *    fs-grow did not never completes with the filesystem short of its volume
 *    (the step's own no-op detection answers whether it fills it).
 */
export interface OwedLvmSteps {
  pvCreate: number[]
  pvResize: number[]
  vgExtend: number[]
  lvExtend: boolean
  fsGrow: boolean
}

/** {@link owedLvmSteps}'s answer: the steps owed (possibly none), or a refusal sentence. */
export type OwedLvm
  = | { status: 'owed', owed: OwedLvmSteps }
    | { status: 'refused', sentence: string }

/**
 * What a Resume owes the pool's LVM layer, from one {@link PoolBandPvs} read.
 * Refuses (a sentence, nothing planned) when the read failed (rule 5), when a
 * band array's PV belongs to another VG (rule 2), when a band PV's free space
 * went unreported and nothing else decides the lv-extend, and when the
 * lv-extend would also take free space the pool volume does not own (rule 3).
 *
 * Rule 3, how the volume's own space is told apart: the expansion's lv-extend
 * is `lvextend -l +100%FREE` (runStep), so it takes every free extent of the
 * VG. The pool volume's own are the free extents on its band arrays' PVs. The
 * read cache keeps none: its LV is `lvcreate -l 100%PVS` on its own slices
 * (services/ahr-cache.ts attachAhrCache) and a healthy cache PV reports
 * `pv_free` 0 (fixtures/ahr/lvm-pvs-cached.json). Free space on any other PV of
 * the VG (a half-attached cache slice, a PV added by hand) is somebody else's.
 */
export function owedLvmSteps(poolName: string, read: PoolBandPvs): OwedLvm {
  const nothing = 'planned and ran nothing'
  if (read.status !== 'read') {
    return { status: 'refused', sentence: `${pvsUnreadSentence(poolName, read)} Without that report ANAS cannot tell which LVM steps the expansion of pool '${poolName}' still owes, so it ${nothing}. ${PVS_UNREAD_PATH}` }
  }
  const foreign = read.bands.filter((b): b is BandPv & { pv: 'other-vg' } => b.pv === 'other-vg')
  if (foreign.length > 0)
    return { status: 'refused', sentence: otherVgSentence(poolName, foreign, nothing) }
  const pvCreate = read.bands.filter(b => b.pv === 'none').map(b => b.band)
  const pvResize = read.bands.filter(b => (b.pv === 'no-vg' || b.pv === 'pool-vg') && b.underSized).map(b => b.band)
  const vgExtend = read.bands.filter(b => b.pv === 'none' || b.pv === 'no-vg').map(b => b.band)
  const inVg = read.bands.filter((b): b is BandPv & { pv: 'pool-vg' } => b.pv === 'pool-vg')
  let lvExtend = pvCreate.length > 0 || pvResize.length > 0 || vgExtend.length > 0
  if (!lvExtend) {
    const unread = inVg.filter(b => b.freeBytes === null)
    if (unread.length > 0) {
      return { status: 'refused', sentence: `LVM did not report the free space of the physical volume on ${unread.map(b => bandArrayName(poolName, b)).join(' or ')}, `
        + `so ANAS cannot tell whether the volume of pool '${poolName}' still has space to take, and it ${nothing}. Run 'pvs -o +pv_free' on the node to see the report, then Resume the expansion.` }
    }
    lvExtend = inVg.reduce((sum, b) => sum + (b.freeBytes ?? 0), 0) >= VG_FREE_EPSILON_BYTES
  }
  if (lvExtend && read.strayFree.length > 0) {
    const named = read.strayFree.map(p => `${p.name} (${p.freeBytes === null ? 'free space not reported' : `${fmtBytes(p.freeBytes)} free`})`)
    const many = read.strayFree.length > 1
    return { status: 'refused', sentence: `Volume group '${poolName}' has free space on ${named.join(', ')}, which ${many ? 'are not band arrays' : 'is not a band array'} of the pool: `
      + `a read-cache slice or a device somebody added by hand. The expansion's lvextend takes every free extent of the group, so ANAS ${nothing} rather than give that space to the pool volume. `
      + `If it is the pool's read cache, detach the cache in the Hybrid RAID view and attach it again; if somebody added it by hand, remove it from the group `
      + `(${read.strayFree.map(p => `vgreduce ${poolName} ${p.name}`).join(', ')}) or put its space to use. Then Resume the expansion.` }
  }
  // fs-grow on its own refuses while the VG has free space (it cannot verify
  // lv-extend finished), so with free space on a PV that is not a band array
  // and nothing else owed it is left unplanned: the one state where a Resume
  // still cannot prove the filesystem fills its volume (the residual).
  return { status: 'owed', owed: { pvCreate, pvResize, vgExtend, lvExtend, fsGrow: read.strayFree.length === 0 } }
}

/**
 * Rule 4 (cr5.pv): the sentence that stops an expansion being reported
 * complete while a band array of the pool has no PV, or its PV is outside the
 * pool's VG; null when every band array's PV is in it.
 */
function bandPvGapSentence(poolName: string, read: PoolBandPvs): string | null {
  if (read.status !== 'read') {
    return `${pvsUnreadSentence(poolName, read)} Without that report ANAS cannot tell whether every band array of pool '${poolName}' has its physical volume in the pool's volume group, `
      + `so it did not report the expansion complete. ${PVS_UNREAD_PATH}`
  }
  const gaps = read.bands.filter(b => b.pv !== 'pool-vg')
  if (gaps.length === 0)
    return null
  const parts = gaps.map(b => b.pv === 'none'
    ? `no physical volume on ${bandArrayName(poolName, b)}`
    : `the physical volume on ${bandArrayName(poolName, b)} in ${b.pv === 'other-vg' ? `volume group '${b.vgName}'` : 'no volume group'}`)
  return `ANAS did not report the expansion of pool '${poolName}' complete: LVM reports ${parts.join(' and ')}, `
    + `so the pool volume cannot use ${gaps.length === 1 ? 'that band' : 'those bands'}. Resume the expansion: ANAS plans the LVM steps still owed from what LVM reports.`
}

/**
 * The catch-up steps for what {@link owedLvmSteps} found (issue #13, cr5.pv):
 * a pv-create or pv-resize per band, bottom-up, then the shared tail that
 * turns band capacity into filesystem space. A band step brings the whole
 * tail; without one, vg-extend comes only for a PV outside the VG,
 * lv-extend + fs-grow only for free space the volume has not taken, and
 * fs-grow alone when `fsGrow` asks for it.
 *
 * Deliberately NO reshape-wait: these bands are done reshaping; that is
 * precisely why they were missed.
 */
export function pvCatchUpSteps(
  poolName: string,
  lvName: string,
  owed: OwedLvmSteps,
): Omit<AhrExpansionStep, 'index'>[] {
  const steps: Omit<AhrExpansionStep, 'index'>[] = []
  // Bottom-up, like every other plan.
  const bands = [...new Set([...owed.pvCreate, ...owed.pvResize])]
  bands.sort((a, b) => a - b)
  for (const band of bands) {
    if (owed.pvCreate.includes(band)) {
      steps.push({ kind: 'pv-create', target: `md/${poolName}-r${band}`, status: 'pending', detail: 'md built the band array, but LVM reports no physical volume on it' })
    }
    else {
      steps.push({ kind: 'pv-resize', target: `md/${poolName}-r${band}`, status: 'pending', detail: 'the array grew but its PV still reports the old size — capacity is stranded below LVM' })
    }
  }
  const bandSteps = steps.length > 0
  if (bandSteps || owed.vgExtend.length > 0)
    steps.push({ kind: 'vg-extend', target: poolName, status: 'pending' })
  if (bandSteps || owed.lvExtend)
    steps.push({ kind: 'lv-extend', target: lvName, status: 'pending' })
  if (bandSteps || owed.lvExtend || owed.fsGrow)
    steps.push({ kind: 'fs-grow', target: lvName, status: 'pending' })
  return steps
}

/**
 * The steps still owed to a pool whose arrays are mid-sync: the `reshape-wait`
 * for each affected band, then the size-dependent tail that can only deliver
 * once md publishes the grown size (§5.1 order — pv, then vg, then lv, then
 * the filesystem LAST).
 *
 * ONE definition, shared by the two layers that need it (single source):
 *  - the resume planner (services/ahr-expand-resume.ts) appends these to a
 *    plan recomputed mid-reshape, so the operator sees the real remaining
 *    work and gets reshape progress for the whole wait;
 *  - {@link executeExpansion}'s completion invariant appends the same steps
 *    as the backstop, whatever plan it was handed (including an empty one).
 *
 * Every step is detect-then-delta, so a band that is already pv-created /
 * extended costs one read and logs "already done".
 */
export function syncCompletionSteps(
  poolName: string,
  lvName: string,
  bands: readonly number[],
): Omit<AhrExpansionStep, 'index'>[] {
  if (bands.length === 0)
    return []
  const steps: Omit<AhrExpansionStep, 'index'>[] = bands.map(band => ({
    kind: 'reshape-wait' as const,
    target: `md/${poolName}-r${band}`,
    status: 'pending' as const,
    detail: 'sync in flight — no size-dependent step may run (or complete) before it ends',
  }))
  for (const band of bands) {
    steps.push({ kind: 'pv-create', target: `md/${poolName}-r${band}`, status: 'pending' })
    steps.push({ kind: 'pv-resize', target: `md/${poolName}-r${band}`, status: 'pending' })
  }
  steps.push({ kind: 'vg-extend', target: poolName, status: 'pending' })
  steps.push({ kind: 'lv-extend', target: lvName, status: 'pending' })
  steps.push({ kind: 'fs-grow', target: lvName, status: 'pending' })
  return steps
}

/**
 * The pool's DELIVERED usable capacity: the size of the LV the filesystem
 * sits on — the very figure services/ahr-topology.ts reports as
 * `capacity.usableBytes`, so "before → after" compares like with like.
 * Returns null when it cannot be read (never throws): an unreadable `lvs` is
 * a reason to stop CLAIMING a number, not to halt an expansion whose every
 * step succeeded.
 */
async function readDeliveredUsableBytes(executor: CommandExecutor, pool: AhrPool): Promise<number | null> {
  const r = await executor.exec(LVS, LVS_ARGS)
  if (r.exitCode !== 0)
    return null
  try {
    const lv = parseLvsReport(r.stdout).find(l => l.vgName === pool.name && l.name === pool.lv.name)
    return lv?.sizeBytes ?? null
  }
  catch {
    return null
  }
}

/**
 * How far BELOW the plan's projected usable capacity a fully-delivered pool
 * legitimately lands. The planner projects band geometry; the LV that
 * actually carries the filesystem is smaller by amounts the band math does
 * not model, all of them knowable:
 *
 *  - the §2.6 data offset reserved ahead of every DATA member's payload
 *    (256 MiB on TB-scale members) — the dominant term, and it grows with the
 *    member count, so a FLAT 1 GiB margin would false-halt a real 4→5 × 22 TB
 *    raid5 grow (four data members = 1 GiB of offset on its own);
 *  - LVM PV metadata + extent rounding per array ({@link LVM_SLACK_BYTES});
 *  - one §2.5 granularity unit of general slack.
 *
 * A genuine shortfall — the post-steps never delivering — is band-sized
 * (TiB), so this separates the two without inventing a percentage.
 */
function plannedCapacityMarginBytes(plan: AhrExpansionPlan): number {
  let margin = AHR_SIZE_GRANULARITY_BYTES
  for (const b of plan.preview.bands) {
    if (!b.protected || b.heightBytes <= 0)
      continue
    const dataMembers = Math.max(1, Math.round(b.usableBytes / b.heightBytes))
    margin += dataMembers * ahrDataOffsetBytes(b.heightBytes) + LVM_SLACK_BYTES
  }
  return margin
}

// ---- The step executor ------------------------------------------------------

interface StepContext {
  executor: CommandExecutor
  /** The pool as last read — replaced by every `reguard` (cr.38: never the route's copy). */
  pool: AhrPool
  intent: AhrExpansionIntent
  plan: AhrExpansionPlan
  updateProgress: (message: string) => void
  log: (line: string) => void
  pollIntervalMs: number
  degradedNotified: Set<string>
  hooks?: ExpansionHooks
  /** mdadm.conf location the array-create pin writes (the server's resolved path). */
  mdadmConfPath?: string
}

/**
 * Pin ONE new array through the OWNER and refresh the initramfs — the ONE
 * place both array-create paths write the conf (own.11). A write that was
 * refused fails the step (the intent halts, as a pin that could not be written
 * always did); a
 * written pin whose initramfs failed keeps the existing log line, NOTIFIES,
 * and continues — an expansion is not a create and must not halt over a stale
 * boot copy (operator ruling 2026-11-28).
 */
async function pinArrayAndRefreshInitramfs(executor: CommandExecutor, ctx: StepContext, name: string, uuid: string): Promise<void> {
  const confPath = mdadmFile.resolvedPath({ explicit: ctx.mdadmConfPath })
  const change = await mdadmConf.pin(executor, confPath, [{ name, uuid }])
  if (change.code === 'unchanged')
    return
  if (change.code !== 'written')
    throw new Error(mdadmChangeRefusal(change, confPath))
  if (change.initramfs !== null && !change.initramfs.ok) {
    ctx.log(`ahr.expand pool=${ctx.pool.name} warn=update-initramfs-failed detail=${change.initramfs.message}`)
    const sentence = `AHR pool '${ctx.pool.name}' expansion: the new array ${name} is pinned in ${confPath}, but the initramfs was not refreshed (${change.initramfs.message}) — run 'update-initramfs -u' before the next reboot; the expansion continues`
    await pveNotify(executor, 'warning', 'AHR expansion: the initramfs was not refreshed', sentence).catch(() => {
      // Best-effort: a notification failure must never fail the expansion.
    })
  }
}

/** Parse a `md/<pool>-r<band>` step target, verifying the pool matches. */
function bandFromTarget(target: string, poolName: string): { band: number, previewLabel: string } {
  const m = target.match(MD_TARGET_RE)
  if (!m || m[1] !== poolName)
    throw new Error(`step target '${target}' does not belong to pool '${poolName}'`)
  return { band: Number.parseInt(m[2], 10), previewLabel: `${poolName}-r${m[2]}` }
}

function previewBand(ctx: StepContext, band: number): AhrPreviewBand {
  const pb = ctx.plan.preview.bands.find(b => b.band === band)
  if (!pb)
    throw new Error(`plan preview has no band ${band} — plan and step list disagree (planner bug)`)
  return pb
}

/**
 * The pool's hot spares as an expansion of `approvedDisks` sees them (cr5.gr):
 * every disk the topology reads as role `spare`, except a disk this expansion
 * is adding. After md refused a grow, the incoming disk's slice sits in its
 * band as a spare `(S)` and no other slice of it is in an array, so the
 * topology reads the disk as a hot spare; it is not one, and the detach, the
 * re-attach and the plan's coverage warnings never treat it as one. The route
 * never approves a real hot spare (cr3 AHR-CORE-M2), so the exclusion drops
 * nothing that is one.
 */
export function expansionHotSpares(pool: Pick<AhrPool, 'disks'>, approvedDisks: readonly string[]): AhrPool['disks'] {
  return pool.disks.filter(d => d.role === 'spare' && !approvedDisks.includes(d.id))
}

/** The expansion's hot spares whose §2.5-rounded usable size reaches this band's top edge. */
function bandCoveringSpares(pool: AhrPool, pb: AhrPreviewBand, approvedDisks: readonly string[]): AhrPool['disks'] {
  return expansionHotSpares(pool, approvedDisks).filter(d => d.usableBytes >= pb.range.endBytes)
}

/** A hot-spare slice a step took out of its band (cr5.gr: what it attaches again). */
interface DetachedSpare {
  id: string
  partPath: string
}

/**
 * Detach the pool's hot-spare slices from a band BEFORE a --grow/--convert
 * reshape (§11 spare-absorption guard): with both the new member slice and a
 * hot-spare slice sitting as spares, md may absorb the HOT SPARE into the
 * new raid slot — spare disk silently becomes a data member while the new
 * slice stays spare. A spare `--remove` is instant and safe; removing first
 * leaves only the intended slice for md to fill. Idempotent (resume path).
 */
async function detachBandSpares(
  executor: CommandExecutor,
  poolName: string,
  band: number,
  resolved: ResolvedArray,
  spares: AhrPool['disks'],
  detached: DetachedSpare[],
): Promise<void> {
  const memberKernels = new Set(resolved.md.members.map(m => m.device))
  for (const s of spares) {
    const disk = await readDiskTree(executor, byIdPath(s.id))
    const part = bandSlice(disk, poolName, band)
    if (!disk || !part || part.number === null || !memberKernels.has(part.name))
      continue
    const partPath = partByIdPath(s.id, part.number)
    await execChecked(executor, MDADM, [resolved.dev, '--remove', partPath])
    // Recorded as it lands, so a later refusal knows exactly what to put back.
    detached.push({ id: s.id, partPath })
  }
}

/**
 * Re-attach the pool's hot-spare slices to a band after a grow/convert — or
 * confirm coverage on the no-op/resume path — so a spare NEVER silently loses
 * coverage (§11). Best-effort: a transient refusal (e.g. mid-reshape) only
 * logs; the next run re-ensures. `addSpareSlice` is idempotent (an
 * already-attached slice is skipped). Returns the spares it could not attach,
 * with what stopped each (cr5.gr: a refused reshape names them).
 */
async function ensureBandSpares(
  ctx: StepContext,
  band: number,
  arrayDev: string,
  spares: AhrPool['disks'],
  memberKernels: ReadonlySet<string>,
): Promise<{ id: string, detail: string }[]> {
  const failed: { id: string, detail: string }[] = []
  for (const s of spares) {
    try {
      if (await addSpareSlice(ctx.executor, ctx.pool.name, s.id, band, arrayDev, memberKernels))
        ctx.log(`ahr.expand pool=${ctx.pool.name} band=${band} spare=${s.id} status=re-attached`)
    }
    catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      ctx.log(`ahr.expand pool=${ctx.pool.name} band=${band} spare=${s.id} warn=reattach-failed detail=${detail}`)
      failed.push({ id: s.id, detail })
    }
  }
  return failed
}

/**
 * Why no expansion act (an `--add` of a new slice, a spare detach, a grow, a
 * convert) may be issued on this band now, or null (cr5.gr). Asked by
 * array-grow and array-convert AFTER their no-op detection and BEFORE their
 * first act, so it holds on the first run, the operator's Resume and the boot
 * re-attach alike (all three drive these steps).
 *
 * Own work versus foreign work: every act an expansion makes on an existing
 * band happens inside that band's one step, and the step's no-op detection
 * (the band already at the plan's width and level with every approved slice
 * in it) is what says the act was made. A band whose step still has work to
 * do therefore carries nothing this expansion started, and whatever md is
 * doing on it is somebody else's: a check, a resync or repair, a rebuild, a
 * reshape. The expansion's own reshape, and the initial build of a band it
 * created, never reach this question (the no-op path, and array-create, which
 * never asks it). Node capture 2026-11-30 (G1-G4): mdadm refuses to grow a
 * band it is checking, and ACCEPTS a grow of a band that is rebuilding a
 * member or is short of one, so only this check keeps the reshape out of the
 * double-failure window.
 *
 * The state is the topology's (`arrayState`, `mdCannotRebuild`); the sentence
 * reports md's own counts and progress line.
 */
function bandActRefusal(label: string, md: MdstatArray, verb: 'grow' | 'convert'): string | null {
  if (mdCannotRebuild(md))
    return bandLostRefusalMessage(`${verb} band ${label}`, label, mdCounts(md))
  const state = arrayState(md)
  const head = `ANAS did not ${verb} band ${label}`
  if (state === 'inactive')
    return `${head}: md lists the band inactive (assembled but not started), so there is nothing to reshape. Bring it back first (the pool's advisory in the Hybrid RAID view says how), then Resume the expansion.`
  // A read that could not see never says "whole" (review, F4): without md's
  // member counts a band short of a member with its failed slice already gone
  // (capture G3) reads like a healthy one.
  if (md.raidDevices === null || md.activeDevices === null)
    return `${head}: it could not read the band's member counts in /proc/mdstat, so it does not know whether the band is whole. Check 'cat /proc/mdstat', then Resume the expansion.`
  const inSync = md.raidDevices !== null && md.activeDevices !== null && md.activeDevices < md.raidDevices
    ? `${md.activeDevices} of ${md.raidDevices} members in sync`
    : null
  const short = state === 'degraded' || inSync !== null
  const why = short
    ? 'Reshaping a band short of a member enters the double-failure window, and mdadm does not refuse it.'
    : 'mdadm refuses to reshape a band while md runs a check, a resync, a recovery or another reshape on it.'
  if (md.sync) {
    const { action } = md.sync
    return `${head}: md is running a ${action} on it (${md.sync.percent.toFixed(1)}% done)${inSync ? ` with ${inSync}` : ''}. ${why} Wait for the ${action} to finish (the Hybrid RAID view and /proc/mdstat show its progress), then Resume the expansion.`
  }
  if (md.syncDelayed || md.syncPending)
    return `${head}: md has a sync queued on it${inSync ? ` with ${inSync}` : ''}. ${why} Wait for md to run it and finish (/proc/mdstat shows it), then Resume the expansion.`
  if (short)
    return `${head}: the band is degraded${inSync ? `, with ${inSync},` : ''} and md is not rebuilding it. ${why} ANAS refuses Replace and Add spare while this expansion exists, and cannot resume it once another disk takes the missing member's place: Abandon the expansion, replace the missing disk the way the Hybrid RAID view says, then Expand again once md has rebuilt the band.`
  return null
}

/** One band's grow or convert, as `reshapeBand` makes it. */
interface BandReshape {
  band: number
  label: string
  verb: 'grow' | 'convert'
  resolved: ResolvedArray
  spares: AhrPool['disks']
  /** The approved slices this band should hold (`expectedBandMembers`). */
  members: BandMember[]
  /** The `mdadm --grow` argv, or null when the band is already at its width and only slices are owed. */
  growArgs: string[] | null
}

/** The slices of `ids` (one disk, or several); `start` capitalizes for a sentence's first word. */
function slicesOf(ids: string[], start = false): string {
  return `${start ? 'T' : 't'}he slice${ids.length === 1 ? '' : 's'} of ${ids.join(', ')}`
}

/**
 * The acts of a grow or convert (cr5.gr): `--add` each approved slice the band
 * lacks, take the hot spares out (§11 spare-absorption guard), then the grow.
 * On success the spares are attached again, as always. When mdadm refuses any
 * act, the step leaves the band as it found it as far as it can: every
 * hot-spare slice it detached is attached again, and the error says what
 * mdadm said, what ANAS did in this step, and what is left, read from the band
 * afterwards (a slice added and listed as a spare stays; Resume grows onto it).
 */
async function reshapeBand(ctx: StepContext, r: BandReshape): Promise<void> {
  const { executor, pool } = ctx
  const { band, label, resolved } = r
  const before = new Map(resolved.md.members.map(m => [m.device, m]))
  const toAdd = r.members.filter(m => !before.has(m.partKernel))
  // The slices this expansion still brings into the band: not listed, or listed as a spare.
  const incoming = r.members.filter(m => !before.has(m.partKernel) || before.get(m.partKernel)!.spare)
  const added: string[] = []
  const detached: DetachedSpare[] = []
  let act = ''
  try {
    for (const m of toAdd) {
      act = `add ${slicesOf([m.diskId])} to band ${label}`
      await execChecked(executor, MDADM, [resolved.dev, '--add', m.partByIdPath])
      added.push(m.diskId)
    }
    if (r.growArgs === null)
      return
    act = `take the hot spares out of band ${label}`
    await detachBandSpares(executor, pool.name, band, resolved, r.spares, detached)
    act = `${r.verb} band ${label}`
    // NO --backup-file, ever (§5.1/GT-6): offsets carry the critical section.
    await execChecked(executor, MDADM, r.growArgs)
  }
  catch (err) {
    const said = (err instanceof Error ? err.message : String(err)).replace(WHITESPACE_RUN_RE, ' ').trim().replace(FINAL_STOP_RE, '')
    throw new Error(await refusedReshapeMessage(ctx, r, { act, said, added, detached, incoming }))
  }
  const post = (await resolveAhrArrays(executor, pool.name, ctx.mdadmConfPath)).get(band)
  if (post)
    await ensureBandSpares(ctx, band, post.dev, r.spares, new Set(post.md.members.map(m => m.device)))
}

/** Put the detached spares back after a refusal and say what happened (see {@link reshapeBand}). */
async function refusedReshapeMessage(
  ctx: StepContext,
  r: BandReshape,
  what: { act: string, said: string, added: string[], detached: DetachedSpare[], incoming: BandMember[] },
): Promise<string> {
  let post: ResolvedArray | null
  try {
    post = (await resolveAhrArrays(ctx.executor, ctx.pool.name, ctx.mdadmConfPath)).get(r.band) ?? null
  }
  catch {
    post = null
  }
  const failed = what.detached.length === 0
    ? []
    : await ensureBandSpares(ctx, r.band, r.resolved.dev, r.spares.filter(s => what.detached.some(d => d.id === s.id)), new Set(post?.md.members.map(m => m.device) ?? []))
  const did: string[] = []
  if (what.added.length > 0)
    did.push(`added ${slicesOf(what.added)} to the band`)
  for (const d of what.detached) {
    const f = failed.find(x => x.id === d.id)
    did.push(f
      ? `detached the slice of hot spare ${d.id} and could not attach it again (${f.detail})`
      : `detached the slice of hot spare ${d.id} and attached it again`)
  }
  const parts = [
    `mdadm refused to ${what.act}: ${what.said}.`,
    did.length > 0 ? `In this step ANAS ${did.join(', and ')}.` : 'In this step ANAS added nothing to the band and detached no hot spare.',
  ]
  for (const d of what.detached.filter(x => failed.some(f => f.id === x.id)))
    parts.push(`Attach ${failed.length === 1 ? 'it' : `the slice of ${d.id}`} by hand: mdadm ${r.resolved.dev} --add-spare ${d.partPath}.`)
  if (what.incoming.length > 0) {
    if (post === null) {
      parts.push(`ANAS could not read the band afterwards: check ${slicesOf(what.incoming.map(m => m.diskId))} in /proc/mdstat before you Resume.`)
    }
    else {
      const spareNow = what.incoming.filter(m => post.md.members.some(x => x.device === m.partKernel && x.spare)).map(m => m.diskId)
      const otherNow = what.incoming.map(m => m.diskId).filter(id => !spareNow.includes(id))
      if (spareNow.length > 0)
        parts.push(`md lists ${slicesOf(spareNow)} as ${spareNow.length === 1 ? 'a spare' : 'spares'} in the band, and Resume ${r.verb === 'grow' ? 'grows' : 'converts'} the band onto ${spareNow.length === 1 ? 'it' : 'them'}.`)
      if (otherNow.length > 0)
        parts.push(`md does not list ${slicesOf(otherNow)} as ${otherNow.length === 1 ? 'a spare' : 'spares'} in the band now: check the band in /proc/mdstat before you Resume.`)
    }
  }
  return parts.join(' ')
}

/** Run one step. Returns true when the step was a detected no-op. */
async function runStep(ctx: StepContext, step: AhrExpansionStep): Promise<boolean> {
  const { executor, pool } = ctx
  switch (step.kind) {
    case 'partition': {
      const { created } = await ensureDiskPartitions(executor, pool.name, step.target, ctx.plan.preview.bands)
      return created === 0
    }

    case 'array-grow': {
      const { band, previewLabel } = bandFromTarget(step.target, pool.name)
      const pb = previewBand(ctx, band)
      const arrays = await resolveAhrArrays(executor, pool.name, ctx.mdadmConfPath)
      const resolved = arrays.get(band)
      if (!resolved)
        throw new Error(`array ${pool.name}-r${band} not found — cannot grow an array that does not exist`)
      const spares = bandCoveringSpares(pool, pb, ctx.intent.approvedDisks)
      const current = new Set(resolved.md.members.map(m => m.device))
      const members = await expectedBandMembers(executor, pool.name, pb, ctx.intent.approvedDisks)
      const toAdd = members.filter(m => !current.has(m.partKernel))
      const raidDevices = resolved.detail.devices ?? resolved.md.raidDevices ?? 0
      if (toAdd.length === 0 && raidDevices >= pb.memberCount) {
        // Already grown — still re-ensure spare coverage (resume path). This is
        // also where the expansion's OWN reshape lands (cr5.gr rule 2).
        await ensureBandSpares(ctx, band, resolved.dev, spares, current)
        return true
      }
      const refused = bandActRefusal(previewLabel, resolved.md, 'grow')
      if (refused)
        throw new Error(refused)
      await reshapeBand(ctx, {
        band,
        label: previewLabel,
        verb: 'grow',
        resolved,
        spares,
        members,
        growArgs: raidDevices < pb.memberCount ? ['--grow', resolved.dev, `--raid-devices=${pb.memberCount}`] : null,
      })
      return false
    }

    case 'array-convert': {
      const { band, previewLabel } = bandFromTarget(step.target, pool.name)
      const pb = previewBand(ctx, band)
      if (pb.level === null)
        throw new Error(`plan preview band ${band} has no level for array-convert (planner bug)`)
      const arrays = await resolveAhrArrays(executor, pool.name, ctx.mdadmConfPath)
      const resolved = arrays.get(band)
      if (!resolved)
        throw new Error(`array ${pool.name}-r${band} not found — cannot convert an array that does not exist`)
      const spares = bandCoveringSpares(pool, pb, ctx.intent.approvedDisks)
      const raidDevices = resolved.detail.devices ?? resolved.md.raidDevices ?? 0
      const level = resolved.detail.level ?? resolved.md.personality
      if (level === pb.level && raidDevices >= pb.memberCount) {
        // Already converted — still confirm spare coverage (resume path). This
        // is also where the expansion's OWN convert lands (cr5.gr rule 2).
        await ensureBandSpares(ctx, band, resolved.dev, spares, new Set(resolved.md.members.map(m => m.device)))
        return true
      }
      const refused = bandActRefusal(previewLabel, resolved.md, 'convert')
      if (refused)
        throw new Error(refused)
      const members = await expectedBandMembers(executor, pool.name, pb, ctx.intent.approvedDisks)
      await reshapeBand(ctx, {
        band,
        label: previewLabel,
        verb: 'convert',
        resolved,
        spares,
        members,
        // One-shot level+count change (GT-7) when the level moves; offset-based, NO --backup-file.
        growArgs: level !== pb.level
          ? ['--grow', resolved.dev, `--level=${levelNumber(pb.level)}`, `--raid-devices=${pb.memberCount}`]
          : ['--grow', resolved.dev, `--raid-devices=${pb.memberCount}`],
      })
      return false
    }

    case 'array-create': {
      const { band } = bandFromTarget(step.target, pool.name)
      const pb = previewBand(ctx, band)
      if (pb.level === null)
        throw new Error(`plan preview band ${band} has no level for array-create (planner bug)`)
      const before = await resolveAhrArrays(executor, pool.name, ctx.mdadmConfPath)
      let resolved = before.get(band)
      let created = false
      let members: BandMember[] = []
      if (!resolved) {
        members = await expectedBandMembers(executor, pool.name, pb, ctx.intent.approvedDisks)
        if (members.length !== pb.memberCount)
          throw new Error(`band ${band} expects ${pb.memberCount} member slices but ${members.length} are present`)
        const name = `${pool.name}-r${band}`
        // A previous pass may have CREATED this array and died before the pin
        // landed (story ident.3): unpinned and not yet a PV, it is invisible to
        // the ownership rule, and a second --create would fail on busy members.
        // The members are this expansion's own labelled slices on approved
        // disks, so a superblock naming THIS band inside the first of them is
        // the array this step made — pin it and carry on.
        const inside = await examineMember(executor, members[0].partByIdPath)
        const insideName = inside.outcome === 'answered' && inside.name ? matchAhrArrayName(inside.name) : null
        if (inside.outcome === 'answered' && inside.uuid !== null && insideName?.pool === pool.name && insideName.band === band) {
          await pinArrayAndRefreshInitramfs(executor, ctx, name, inside.uuid)
          ctx.log(`ahr.expand pool=${pool.name} step=array-create target=${step.target} pin=recovered uuid=${inside.uuid}`)
          resolved = (await resolveAhrArrays(executor, pool.name, ctx.mdadmConfPath)).get(band)
        }
      }
      if (!resolved) {
        created = true
        const name = `${pool.name}-r${band}`
        await execChecked(executor, MDADM, [
          '--create',
          `/dev/md/${name}`,
          '--run',
          `--level=${levelNumber(pb.level)}`,
          `--raid-devices=${pb.memberCount}`,
          '--metadata=1.2',
          `--name=${name}`,
          // Generous data offset (§2.6/GT-5): reshape headroom keeps future
          // grows backup-file-free.
          ahrDataOffsetArg(pb.heightBytes),
          // Write-intent bitmap: fast differential --re-add (see ahr-create.ts).
          '--bitmap=internal',
          ...members.map(m => m.partByIdPath),
        ])
        // Pin the new array + refresh the initramfs copy (§2.6). The pin is
        // the array's IDENTITY now (story ident.3), not only its boot name:
        // until it lands, the array is neither pinned nor a PV of the VG, and
        // the ownership rule would not count it as this pool's. So the UUID
        // is read from the device this step just created — never by a name
        // lookup, which a same-named foreign array could answer — and a pin
        // that cannot be written fails the step (the intent halts; a resume
        // recovers the pin from the member superblock above).
        const uuid = parseMdadmDetailExport(await execChecked(executor, MDADM, mdadmDetailExportArgs(`/dev/md/${name}`))).uuid
        if (!uuid)
          throw new Error(`could not read the md UUID of the new array ${name} — refusing to continue without its identity`)
        await pinArrayAndRefreshInitramfs(executor, ctx, name, uuid)
        resolved = (await resolveAhrArrays(executor, pool.name, ctx.mdadmConfPath)).get(band)
      }

      // §11 expansion coupling: a new band extends every attached spare that
      // can reach its boundary (partition + --add-spare). Runs on EVERY pass —
      // the already-created resume path must not skip it, or a spare silently
      // loses coverage. Too-short spares were named in the plan warnings.
      const spares = bandCoveringSpares(pool, pb, ctx.intent.approvedDisks)
      let extended = 0
      if (spares.length > 0) {
        if (!resolved)
          resolved = (await resolveAhrArrays(executor, pool.name, ctx.mdadmConfPath)).get(band)
        if (!resolved)
          throw new Error(`array ${pool.name}-r${band} not found after create — cannot extend the pool's hot spares onto it`)
        const memberKernels = new Set(resolved.md.members.map(m => m.device))
        for (const s of spares) {
          ctx.updateProgress(`extending hot spare ${s.id} to band ${band}`)
          await ensureDiskPartitions(executor, pool.name, s.id, ctx.plan.preview.bands)
          if (await addSpareSlice(executor, pool.name, s.id, band, resolved.dev, memberKernels)) {
            extended++
            ctx.log(`ahr.expand pool=${pool.name} step=array-create target=${step.target} spare=${s.id} status=extended`)
          }
        }
      }
      return !created && extended === 0
    }

    case 'reshape-wait': {
      const { band } = bandFromTarget(step.target, pool.name)
      const arrays = await resolveAhrArrays(executor, pool.name, ctx.mdadmConfPath)
      const resolved = arrays.get(band)
      if (!resolved)
        throw new Error(`array ${pool.name}-r${band} not found for reshape-wait`)
      await waitForArrayIdle(executor, {
        poolName: pool.name,
        label: `${pool.name}-r${band}`,
        kernelName: resolved.kernelName,
        pollIntervalMs: ctx.pollIntervalMs,
        updateProgress: ctx.updateProgress,
        log: ctx.log,
        degradedNotified: ctx.degradedNotified,
      })
      return false
    }

    case 'pv-create': {
      const { band } = bandFromTarget(step.target, pool.name)
      const read = await readPoolBandPvs(executor, pool.name, ctx.mdadmConfPath)
      if (read.status !== 'read')
        throw new Error(`${pvsUnreadSentence(pool.name, read)} ANAS did not run pvcreate. ${PVS_UNREAD_PATH}`)
      const b = read.bands.find(x => x.band === band)
      if (!b)
        throw new Error(`array ${pool.name}-r${band} not found for pv-create`)
      if (b.pv !== 'none')
        return true
      // Mixed logical block sizes across bands are legitimate on mixed media
      // (issue #8) — the create path passes the same flag; a band added by an
      // expansion must not be the one LVM refuses.
      await execChecked(executor, PVCREATE, [...LVM_MIXED_BLOCK_ARGS, b.dev])
      return false
    }

    case 'pv-resize': {
      const { band } = bandFromTarget(step.target, pool.name)
      const arrays = await resolveAhrArrays(executor, pool.name, ctx.mdadmConfPath)
      const resolved = arrays.get(band)
      if (!resolved)
        throw new Error(`array ${pool.name}-r${band} not found for pv-resize`)
      const pvs = parsePvsReport(await execChecked(executor, PVS, PVS_ARGS))
      const pv = pvs.find(p => p.name === resolved.dev || p.name === `/dev/md/${pool.name}-r${band}`)
      if (!pv)
        throw new Error(`PV for array ${pool.name}-r${band} not found — the pool's LVM layer is inconsistent`)
      const arrayBytes = (resolved.md.blocks ?? 0) * 1024
      // An unread PV size cannot prove the resize is done: run it, which is
      // idempotent on an already-sized PV.
      if (arrayBytes > 0 && pv.sizeBytes !== null && pv.sizeBytes >= arrayBytes - LVM_SLACK_BYTES)
        return true // already resized
      await execChecked(executor, PVRESIZE, [resolved.dev])
      return false
    }

    case 'vg-extend': {
      // cr5.pv: the PVs to add are every band array of the pool whose PV LVM
      // reports in no VG, from the one band-PV read; each of the plan's
      // pv-create targets must have its PV by now. A band PV of another VG is
      // never taken (rule 2).
      const read = await readPoolBandPvs(executor, pool.name, ctx.mdadmConfPath)
      if (read.status !== 'read')
        throw new Error(`${pvsUnreadSentence(pool.name, read)} ANAS did not run vgextend. ${PVS_UNREAD_PATH}`)
      for (const step of ctx.plan.steps.filter(s => s.kind === 'pv-create')) {
        const { band } = bandFromTarget(step.target, pool.name)
        const b = read.bands.find(x => x.band === band)
        if (!b)
          throw new Error(`array ${pool.name}-r${band} not found for vg-extend`)
        if (b.pv === 'none')
          throw new Error(`PV for array ${pool.name}-r${band} not found — pv-create did not complete`)
      }
      const foreign = read.bands.filter((b): b is BandPv & { pv: 'other-vg' } => b.pv === 'other-vg')
      if (foreign.length > 0)
        throw new Error(otherVgSentence(pool.name, foreign, 'did not run vgextend'))
      const toAdd = read.bands.filter(b => b.pv === 'no-vg').map(b => b.dev)
      if (toAdd.length === 0)
        return true
      // cr.38: the VG named like the pool must be PROVABLY the pool's before
      // it is extended — the same gate the cache attach runs before its
      // `vgextend` (cr.22's `requirePoolVg`). Throws (fail closed) and halts.
      await requirePoolVg(executor, pool.name, { arrays: pool.arrays.map(a => ({ pool: pool.name, band: a.band, ...(a.kernelName ? { kernelName: a.kernelName } : {}) })) })
      await execChecked(executor, VGEXTEND, [...LVM_MIXED_BLOCK_ARGS, pool.name, ...toAdd])
      return false
    }

    case 'lv-extend': {
      const vgs = parseVgsReport(await execChecked(executor, VGS, VGS_ARGS))
      const vg = vgs.find(v => v.name === pool.name)
      if (!vg)
        throw new Error(`volume group '${pool.name}' not found — cannot extend its LV`)
      // An unread free size cannot prove there is nothing left: the extend is
      // idempotent on a VG with nothing free.
      if (vg.freeBytes !== null && vg.freeBytes < VG_FREE_EPSILON_BYTES)
        return true // nothing left to extend into — already done
      await execChecked(executor, LVEXTEND, [...LVM_MIXED_BLOCK_ARGS, '-l', '+100%FREE', `/dev/${pool.name}/${pool.lv.name}`])
      return false
    }

    case 'fs-grow': {
      // LAST, and only after the LV beneath it is VERIFIED extended (§5.1).
      const vgs = parseVgsReport(await execChecked(executor, VGS, VGS_ARGS))
      const vg = vgs.find(v => v.name === pool.name)
      if (!vg)
        throw new Error(`volume group '${pool.name}' not found — refusing to grow the filesystem`)
      // An unread free size cannot verify that lv-extend finished, and this
      // step runs only after that is PROVEN — so it refuses rather than grow a
      // filesystem over a block device it could not confirm.
      if (vg.freeBytes === null)
        throw new Error(`the free space of volume group '${pool.name}' could not be read, so whether lv-extend finished cannot be verified — refusing to grow the filesystem before its block device. Check the pool's expansion in the Hybrid RAID view, then Resume it`)
      if (vg.freeBytes >= VG_FREE_EPSILON_BYTES)
        throw new Error(`lv-extend is not complete (VG '${pool.name}' still has ${fmtBytes(vg.freeBytes)} free) — refusing to grow the filesystem before its block device`)
      const lvs = parseLvsReport(await execChecked(executor, LVS, LVS_ARGS))
      const lv = lvs.find(l => l.vgName === pool.name && l.name === pool.lv.name)
      if (!lv)
        throw new Error(`logical volume '${pool.name}/${pool.lv.name}' not found — refusing to grow the filesystem`)
      const mapperPath = `/dev/mapper/${dmName(pool.name, pool.lv.name)}`
      const mounts = parseFindmnt(await execChecked(executor, FINDMNT, AHR_FINDMNT_ARGS))
      // findmnt appends the mounted subvolume to a btrfs source
      // (`…-vol[/@data]`) — strip before matching, else every §12
      // subvol-layout pool's fs-grow halts here.
      // A daemon-run `mount -c` records `/dev/<vg>/<lv>` as given, so both
      // spellings name the pool's mount (stunt node, 2026-10-17).
      const mount = mounts.find(m => [mapperPath, `/dev/${pool.name}/${pool.lv.name}`].includes(stripSubvolSuffix(m.source)))
      if (!mount)
        throw new Error(`pool '${pool.name}' filesystem is not mounted — btrfs can only be resized mounted`)
      const usageRes = await executor.exec(BTRFS, btrfsUsageArgs(mount.target))
      if (usageRes.exitCode === 0) {
        const usage = parseBtrfsUsage(usageRes.stdout)
        // An unread LV size cannot prove the filesystem already fills it: the
        // resize below is idempotent, so it runs.
        if (usage.deviceSizeBytes !== null && lv.sizeBytes !== null && usage.deviceSizeBytes >= lv.sizeBytes - LVM_SLACK_BYTES)
          return true // filesystem already fills the LV
      }
      await execChecked(executor, BTRFS, ['filesystem', 'resize', 'max', mount.target])
      return false
    }

    default:
      throw new Error(`unknown step kind '${step.kind as string}'`)
  }
}

/** dm name of `<vg>-<lv>` (device-mapper escapes `-` as `--`). */
function dmName(vg: string, lv: string): string {
  return `${vg.replaceAll('-', '--')}-${lv.replaceAll('-', '--')}`
}

/** Is a band of the pool past its redundancy right now? `unreadable` when the md read failed. */
async function poolHasLostBand(executor: CommandExecutor, poolName: string, mdadmConfPath?: string): Promise<'lost' | 'none' | 'unreadable'> {
  try {
    const arrays = await resolveAhrArrays(executor, poolName, mdadmConfPath)
    // A pool always has a band: an empty map is a read that could not see.
    if (arrays.size === 0)
      return 'unreadable'
    return [...arrays.values()].some(a => mdCannotRebuild(a.md)) ? 'lost' : 'none'
  }
  catch {
    return 'unreadable'
  }
}

/**
 * Halt bookkeeping shared by the expansion and replace drivers — and, since
 * cr.38, by a job the guard refused before its first step (the intent it was
 * submitted for must not stay `running` with nothing driving it).
 */
export async function haltWithFailure(
  executor: CommandExecutor,
  input: Pick<ExpansionInput, 'intent'> & { pool: Pick<AhrPool, 'name'> },
  intentDir: string,
  layer: string,
  message: string,
  mdadmConfPath?: string,
): Promise<void> {
  await writeIntent(input.pool.name, { ...input.intent, state: 'halted' }, { dir: intentDir })
  // cr5 C1: the tail is decided by the FACT, asked now — whichever door
  // raised the halt (a wait loop, a step's re-check, the first re-check), a
  // pool with a failed band is never called usable. A read that could not see
  // claims neither.
  const lost = await poolHasLostBand(executor, input.pool.name, mdadmConfPath)
  const tail = lost === 'lost'
    ? BAND_LOST_HALT_TAIL
    : lost === 'none'
      ? `the pool remains at its current (usable) layout. Fix the cause and Resume (recompute-and-continue), or Abandon the expansion.`
      : `Fix the cause and Resume (recompute-and-continue), or Abandon the expansion.`
  await pveNotify(
    executor,
    'error',
    `AHR expansion halted: ${input.pool.name}`,
    `${layer} failed: ${message} — ${tail}`,
  )
}

/**
 * Run an ordered step list. Returns the step that failed (its `detail` holds
 * the message), or null when every step completed. The one execution path —
 * the plan's steps and the completion invariant's steps both go through it.
 */
async function runStepList(ctx: StepContext, steps: AhrExpansionStep[]): Promise<{ step: AhrExpansionStep, cause: unknown } | null> {
  for (const step of steps) {
    step.status = 'running'
    ctx.log(`ahr.expand pool=${ctx.pool.name} step=${step.kind} target=${step.target} status=running`)
    ctx.updateProgress(`${step.kind}: ${step.target}`)
    try {
      // cr.38 (§4.3): a reshape-wait only WATCHES md, so the job's locks go
      // back first; every other step changes the pool, so it re-acquires them
      // and re-gates against the pool as it is now. A refusal fails the step
      // like any other error (the intent halts) and keeps its code.
      if (ctx.hooks) {
        if (step.kind === 'reshape-wait')
          ctx.hooks.release()
        else
          ctx.pool = await ctx.hooks.reguard()
      }
      const skipped = await runStep(ctx, step)
      step.status = 'done'
      ctx.log(`ahr.expand pool=${ctx.pool.name} step=${step.kind} target=${step.target} status=done${skipped ? ' (already done)' : ''}`)
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      step.status = 'failed'
      step.detail = message
      ctx.log(`ahr.expand pool=${ctx.pool.name} step=${step.kind} target=${step.target} status=failed error=${message}`)
      return { step, cause: err }
    }
  }
  return null
}

/**
 * Drive an expansion plan to completion (§5.1). Steps run strictly in the
 * planner's order; each is detect-then-delta. On the first failure the
 * pipeline halts: intent → 'halted', PVE 'error' notification naming the
 * failed layer, outcome returned (the job layer decides how to surface it).
 *
 * Before completion two things are enforced, both of them load-bearing
 * (issue #4):
 *
 *  1. THE INVARIANT — an expansion is never complete, and its intent is never
 *     cleared, while any of the pool's arrays is still syncing. A resume that
 *     enters mid-reshape recomputes a plan with nothing left to do (the new
 *     disk is already an md member), and md publishes the grown array size
 *     only when the reshape ENDS — so without this hold the job would walk to
 *     "complete" in milliseconds, having no-op'd every size-dependent step
 *     against the OLD size, and the LVM/filesystem grow would be orphaned for
 *     good when the kernel finished days later. The hold WAITS (never
 *     re-issues, §5.1) and then runs the size-dependent tail, so the pv/lv/fs
 *     steps deliver AFTER the new size exists.
 *  2. THE REPORT — completion states the capacity actually MEASURED on the
 *     pool, not the plan's projection, and a material shortfall against the
 *     plan halts instead of silently completing (the intent survives for
 *     operator review).
 *
 * On completion the intent is CLEARED and an 'info' notification carries the
 * before → after capacity.
 */
export async function executeExpansion(
  executor: CommandExecutor,
  input: ExpansionInput,
  updateProgress: (message: string) => void,
  opts: ExpansionOptions = {},
): Promise<ExpansionOutcome> {
  const intentDir = opts.intentDir ?? defaultAhrIntentDir()
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`))
  const pool = input.pool
  const ctx: StepContext = {
    executor,
    pool,
    intent: input.intent,
    plan: input.plan,
    updateProgress,
    log,
    pollIntervalMs: opts.pollIntervalMs ?? 3000,
    degradedNotified: new Set(),
    ...(opts.hooks ? { hooks: opts.hooks } : {}),
    ...(opts.mdadmConfPath !== undefined ? { mdadmConfPath: opts.mdadmConfPath } : {}),
  }

  const steps = input.plan.steps.map(s => ({ ...s }))
  const halt = async (layer: string, message: string, failedStep?: AhrExpansionStep, cause?: unknown): Promise<ExpansionOutcome> => {
    await haltWithFailure(executor, input, intentDir, layer, message, opts.mdadmConfPath)
    return { ok: false, steps, failedStep, error: message, ...(cause !== undefined ? { cause } : {}) }
  }

  const failed = await runStepList(ctx, steps)
  if (failed)
    return halt(`step '${failed.step.kind}' (${failed.step.target})`, failed.step.detail!, failed.step, failed.cause)

  // ---- 1. The completion invariant (issue #4) -----------------------------
  let holdBands: number[]
  try {
    holdBands = await syncingAhrBands(executor, pool.name, opts.mdadmConfPath)
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log(`ahr.expand pool=${pool.name} status=failed error=${message}`)
    return halt('completion invariant (reading md sync state)', message)
  }
  if (holdBands.length > 0) {
    log(`ahr.expand pool=${pool.name} status=hold bands=${holdBands.join(',')} reason=sync-in-flight`)
    const base = steps.length
    const extra = syncCompletionSteps(pool.name, pool.lv.name, holdBands)
      .map((s, i) => ({ ...s, index: base + i }))
    steps.push(...extra)
    // The tail's vg-extend derives its PV list from the plan's pv-create
    // steps — run it against a plan that includes the appended ones.
    const holdCtx: StepContext = { ...ctx, plan: { ...input.plan, steps: [...input.plan.steps, ...extra] } }
    const failedHold = await runStepList(holdCtx, extra)
    ctx.pool = holdCtx.pool
    if (failedHold)
      return halt(`step '${failedHold.step.kind}' (${failedHold.step.target})`, failedHold.step.detail!, failedHold.step, failedHold.cause)
  }

  // ---- 2. Honest completion report ----------------------------------------
  // cr.38: the run may have ended on a wait with its locks given back; the
  // verdict and the intent's clearing happen under them again.
  if (ctx.hooks)
    await ctx.hooks.reacquire()
  // cr5.pv rule 4: never complete while a band array of the pool has no PV,
  // or its PV is outside the pool's VG, however small the band (a shortfall
  // inside plannedCapacityMarginBytes used to "complete" and strand it).
  let gap: string | null
  try {
    gap = bandPvGapSentence(pool.name, await readPoolBandPvs(executor, pool.name, opts.mdadmConfPath))
  }
  catch (err) {
    gap = `ANAS could not read the band arrays of pool '${pool.name}' (${err instanceof Error ? err.message : String(err)}), `
      + `so it did not report the expansion complete. Check the arrays in /proc/mdstat, then Resume the expansion.`
  }
  if (gap !== null) {
    log(`ahr.expand pool=${pool.name} status=band-pv-gap`)
    return halt('band physical volumes', gap)
  }
  const { before, after } = input.intent
  const delivered = await readDeliveredUsableBytes(executor, ctx.pool)
  if (delivered !== null && after.usableBytes !== null && after.usableBytes - delivered > plannedCapacityMarginBytes(input.plan)) {
    const message
      = `the pool delivered ${fmtBytes(delivered)} of usable capacity but the plan projected `
        + `${fmtBytes(after.usableBytes)} — ${fmtBytes(after.usableBytes - delivered)} short. Every step reported `
        + `done, so the block layer and the volume/filesystem above it disagree; the expansion is NOT being `
        + `reported complete. Check the pool's arrays, PV/VG/LV sizes and filesystem size, then Resume `
        + `(recompute-and-continue) or Abandon.`
    log(`ahr.expand pool=${pool.name} status=shortfall usable=${before.usableBytes}->${delivered} planned=${after.usableBytes}`)
    return halt('delivered-capacity verification', message)
  }

  await clearIntent(pool.name, intentDir)
  const usableBytes = delivered ?? after.usableBytes
  const pendingDelta = after.pendingBytes - before.pendingBytes
  await pveNotify(
    executor,
    'info',
    `AHR expansion complete: ${pool.name}`,
    `Usable capacity ${fmtKnownBytes(before.usableBytes)} → ${fmtKnownBytes(usableBytes)}${
      delivered === null ? ' (projected — the volume size could not be read)' : ''}.${
      pendingDelta > 0
        ? ` ${fmtBytes(after.pendingBytes)} is pending — physically present but locked until more disks cross the top band boundary (§5.2).`
        : ''}`,
  )
  log(
    `ahr.expand pool=${pool.name} status=complete usable=${before.usableBytes}->${usableBytes} `
    + `capacity=${delivered === null ? 'projected' : 'measured'} planned=${after.usableBytes}`,
  )
  return { ok: true, steps }
}

// ---- Guided replace ---------------------------------------------------------

/**
 * The md sysfs attributes the guided replace reads and writes, through their
 * owner (services/selfheal-io.ts). A seam for the tests; the daemon never
 * passes one.
 */
export interface MdAttrs {
  read: (mdKernel: string, key: string) => Promise<string>
  write: (mdKernel: string, key: string, value: string) => Promise<void>
}

const MD_ATTRS: MdAttrs = {
  read: async (mdKernel, key) => readMdAttr(mdSysPath(mdKernel), key),
  write: async (mdKernel, key, value) => writeMdAttr(mdSysPath(mdKernel), key, value),
}

export interface ReplaceInput extends ExpansionInput {
  oldDiskId: string
  newDiskId: string
}

/**
 * Guided single-disk replace (§5.1): partition the incoming disk, then per
 * band — SEQUENTIALLY, bands share the one incoming spindle (GT-10) —
 * `mdadm --add` the new slice and `--replace --with` (outgoing member stays
 * in-array during the copy: no degraded window). An already-faulty/absent
 * outgoing member gets a plain `--add` rebuild — `--replace` needs a live
 * source. Residual expansion steps (new bands the replacement unlocks) then
 * run through {@link executeExpansion}, which owns intent completion.
 * Finally the outgoing disk is superblock-zeroed and GPT-zapped — ONLY when
 * still present and healthy; a dead disk is left alone. Bands keep their
 * names: nothing is unpinned.
 */
export async function executeReplace(
  executor: CommandExecutor,
  input: ReplaceInput,
  updateProgress: (message: string) => void,
  opts: ExpansionOptions = {},
): Promise<ExpansionOutcome> {
  const intentDir = opts.intentDir ?? defaultAhrIntentDir()
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`))
  const pollIntervalMs = opts.pollIntervalMs ?? 3000
  const { pool, oldDiskId, newDiskId } = input
  const hooks = opts.hooks
  const mdAttrs = opts.mdAttrs ?? MD_ATTRS
  /** The pool as the last reguard read it (cr.38) — phase 3 starts from it, never from the route's copy. */
  let live = pool
  /** cr.38: re-acquire, re-read and re-gate before an act step (no-op without the guard). */
  const reguard = async (): Promise<void> => {
    if (hooks)
      live = await hooks.reguard()
  }

  const oldBands = pool.arrays
    .filter(a => a.members.some(m => m.disk === oldDiskId))
    .map(a => a.band)
    .sort((a, b) => a - b)
  /** The outgoing disk is a healthy member of every band it sits in, in `p`. */
  const oldHealthyIn = (p: AhrPool): boolean => p.arrays.every(a =>
    a.members.every(m => m.disk !== oldDiskId || m.memberState === 'in_sync'),
  )
  let oldWasHealthy = oldHealthyIn(pool)

  try {
    // Phase 1 — partition the incoming disk for every band it will serve.
    await reguard()
    // cr.57 (review L13): "was the outgoing disk healthy" is read from the
    // pool as the job re-read it under its locks, not the route's copy — a
    // job can wait hours, and a disk that failed meanwhile is left alone.
    oldWasHealthy = oldHealthyIn(live)
    updateProgress(`partitioning ${newDiskId}`)
    log(`ahr.replace pool=${pool.name} phase=partition disk=${newDiskId}`)
    await ensureDiskPartitions(executor, pool.name, newDiskId, input.plan.preview.bands)
    const newDisk = await readDiskTree(executor, byIdPath(newDiskId))
    if (!newDisk)
      throw new Error(`replacement disk '${newDiskId}' is not present`)

    // Phase 2 — swap band by band, sequentially (one spindle, GT-10).
    for (const band of oldBands) {
      // cr.38: each band's swap is an act on the pool — under the locks, gated now.
      await reguard()
      const readBand = async (): Promise<ResolvedArray> => {
        const resolved = (await resolveAhrArrays(executor, pool.name, opts.mdadmConfPath)).get(band)
        if (!resolved)
          throw new Error(`array ${pool.name}-r${band} not found for replace`)
        return resolved
      }
      let resolved = await readBand()
      const label = `${pool.name}-r${band}`

      const newPart = bandSlice(newDisk, pool.name, band)
      if (!newPart || newPart.number === null)
        throw new Error(`replacement disk '${newDiskId}' has no partition for band ${band}`)
      const newPartPath = partByIdPath(newDiskId, newPart.number)
      const oldTree = await readDiskTree(executor, byIdPath(oldDiskId))
      const oldPart = bandSlice(oldTree, pool.name, band)
      const oldKernel = oldPart?.name ?? null
      const target = (r: ResolvedArray): IncomingCleanupTarget => ({ label, dev: r.dev, kernelName: r.kernelName, oldDiskId, newDiskId, oldKernel, newKernel: newPart.name, newPartPath })
      /** This run's acts on the band, appended wherever one is issued (review 2, finding 3). */
      const acts: BandActs = { removed: false, markCleared: false, added: false, askedCopy: false }
      const cleanupEnv: CleanupEnv = { attrs: mdAttrs, settleMs: pollIntervalMs }
      /** The pool as the band's entry read it: a spare md takes later is named by it (node proof, item e). */
      const bandPool = live
      /** md holds another slice, or rebuilt the band without the incoming: nothing is added; the failed slice goes (oracle 3). */
      const bandTaken = async (r: ResolvedArray, st: Extract<ReplaceBandState, { code: 'taken-over' | 'done-without-incoming' }>): Promise<never> => {
        const cleanup = await clearFailedIncoming(executor, r.md, target(r), cleanupEnv)
        const onto = st.code === 'taken-over' ? await resolveTakenSlice(executor, bandPool, band, st.onto) : null
        throw new Error(bandTakenMessage(r.md, st, target(r), cleanup, acts.added, onto))
      }

      // cr5.rp: the band as md shows it decides what is left to do. A failed
      // incoming slice from an earlier run (a restart, a cleanup that did not
      // finish) is cleared first: `--replace --with` a faulty slice is refused
      // AND marks the outgoing member (case E), and while that mark is set md
      // takes any disk added to the band as the replacement.
      let state = replaceBandState(resolved.md, oldKernel, newPart.name)
      if (state.code === 'incoming-failed') {
        const cleanup = await clearFailedIncoming(executor, resolved.md, target(resolved), cleanupEnv)
        acts.removed = cleanup.remove.code === 'removed'
        acts.markCleared = cleanup.mark.code === 'cleared'
        const said = incomingCleanupSentence(cleanup, target(resolved))
        if (incomingCleanupLeft(cleanup, target(resolved)).length > 0)
          throw new Error(`${label} still carries what an earlier run of this replace left behind, and ANAS added nothing to it: ${said}`)
        log(`ahr.replace pool=${pool.name} band=${band} status=leftover-cleared detail=${said}`)
        updateProgress(said)
        resolved = await readBand()
        state = replaceBandState(resolved.md, oldKernel, newPart.name)
        if (state.code === 'incoming-failed')
          throw new Error(`${label} still lists the failed slice of ${newDiskId} after ANAS removed it (${replaceBandSeen(resolved.md, oldKernel, newPart.name)}); ANAS added nothing to it`)
      }
      // Oracle 4: a failed slice in the band that is neither this replace's
      // incoming nor its outgoing is another disk's; it is named, never silent.
      for (const other of resolved.md.members.filter(m => m.faulty && m.device !== newPart.name && m.device !== oldKernel)) {
        const said = otherFaultySliceSentence(label, other.device, newDiskId, oldDiskId)
        log(`ahr.replace pool=${pool.name} band=${band} status=other-faulty-left slice=${other.device}`)
        updateProgress(said)
      }
      if (state.code === 'swapped') {
        log(`ahr.replace pool=${pool.name} band=${band} status=already-swapped`)
        continue // this band's swap already completed (resume path)
      }
      if (state.code === 'taken-over' || state.code === 'done-without-incoming')
        await bandTaken(resolved, state)
      if (state.code === 'outgoing-unidentified')
        throw new Error(outgoingUnidentifiedMessage(resolved.md, target(resolved), oldTree !== null, `${pool.name}-d<n>-b${band}`, acts))

      const oldMember = oldKernel === null ? undefined : resolved.md.members.find(m => m.device === oldKernel)
      const outgoingLive = oldMember !== undefined && !oldMember.faulty
      if (state.code === 'copying') {
        // A restart mid-copy: md is already doing what this band asks.
        updateProgress(`${label}: md is already copying onto ${newDiskId}`)
      }
      else {
        const incoming = resolved.md.members.find(m => m.device === newPart.name)
        let askCopy = outgoingLive
        if (outgoingLive && oldKernel !== null) {
          // Oracle 2 and fold 2 point 1: the mark decides, never the (R) flag
          // alone. Marked with the incoming as the replacement = the copy was
          // asked for and md has not started it: wait. Marked otherwise = a
          // stale mark (case E): cleared before anything is added, so md does
          // not take the --add by itself. Not marked = ask for the copy, also
          // when the slice is listed (S)(R) (case K: a returned disk; the
          // --replace then starts the copy, rc 0).
          const mark = await readReplacementMark(resolved.kernelName, oldKernel, mdAttrs)
          let markCleanup: IncomingCleanup | null = mark.code === 'unreadable' ? { remove: { code: 'none' }, mark } : null
          if (mark.code === 'set' && incoming?.replacement === true) {
            askCopy = false
          }
          else if (mark.code === 'set') {
            markCleanup = { remove: { code: 'none' }, mark: await writeMarkClear(resolved.kernelName, oldKernel, mdAttrs) }
          }
          const markLeft = markCleanup === null ? null : markLeftSentence(markCleanup, target(resolved))
          if (markLeft !== null)
            throw new Error(`ANAS added nothing to ${label}: ${markLeft}`)
          if (markCleanup?.mark.code === 'cleared') {
            acts.markCleared = true
            const said = incomingCleanupDone(markCleanup, target(resolved))
            log(`ahr.replace pool=${pool.name} band=${band} status=stale-mark-cleared`)
            updateProgress(said)
          }
        }
        if (state.code === 'incoming-absent') {
          await execChecked(executor, MDADM, [resolved.dev, '--add', newPartPath])
          acts.added = true
        }
        if (askCopy) {
          // Live outgoing member: copy without ever dropping redundancy.
          updateProgress(`replacing ${oldDiskId} in ${label} (live copy, no degraded window)`)
          acts.askedCopy = true
          const r = await executor.exec(MDADM, [resolved.dev, '--replace', `/dev/${oldKernel}`, '--with', newPartPath])
          if (r.exitCode !== 0) {
            const words = r.stderr.split('\n').map(l => l.trim()).filter(l => l.length > 0).join(' ') || `mdadm --replace exited ${r.exitCode}`
            const after = await readBand()
            const st = replaceBandState(after.md, oldKernel, newPart.name)
            if (st.code === 'taken-over' || st.code === 'done-without-incoming')
              await bandTaken(after, st)
            if (st.code === 'copying') {
              // Case G: md already copies onto the incoming slice; mdadm's
              // refusal of a second --with says only that.
              log(`ahr.replace pool=${pool.name} band=${band} warn=replace-refused-copy-running detail=${words}`)
            }
            else {
              // Case E: mdadm marks the outgoing member even when it refuses the --with.
              const cleanup = await clearFailedIncoming(executor, after.md, target(after), cleanupEnv)
              const said = incomingCleanupSentence(cleanup, target(after))
              throw new Error(`mdadm refused to copy ${label} onto ${newDiskId}: ${words}. ${said || `md shows: ${replaceBandSeen(after.md, oldKernel, newPart.name)}.`}`)
            }
          }
        }
        else if (!outgoingLive) {
          // Dead/absent outgoing member: the --add above already starts the
          // rebuild into the new slice (the band was degraded).
          updateProgress(`rebuilding ${label} onto ${newDiskId}`)
        }
      }

      // cr.38 (§4.3): the copy is md's; the job only watches it.
      hooks?.release()
      const end = await waitForReplaceDone(executor, {
        kernelName: resolved.kernelName,
        label,
        oldPartKernel: oldKernel,
        newPartKernel: newPart.name,
        incomingSeen: state.code !== 'incoming-absent',
        pollIntervalMs,
        updateProgress,
        log,
        poolName: pool.name,
      })
      if (end.code === 'stalled')
        throw new Error(replaceStalledMessage(target(resolved), end.seen, acts))
      if (end.code !== 'swapped') {
        // cr5.rp: the cleanup undoes this job's own act — under the locks,
        // never behind a gate — on the band as it is now.
        await hooks?.reacquire()
        const now = await readBand()
        const st = replaceBandState(now.md, oldKernel, newPart.name)
        if (st.code === 'taken-over' || st.code === 'done-without-incoming')
          await bandTaken(now, st)
        if (st.code === 'outgoing-unidentified')
          throw new Error(outgoingUnidentifiedMessage(now.md, target(now), oldTree !== null, `${pool.name}-d<n>-b${band}`, acts))
        const cleanup = await clearFailedIncoming(executor, now.md, target(now), cleanupEnv)
        throw new Error(incomingFailedMessage(now.md, target(now), cleanup, st.code === 'incoming-absent' ? 'gone' : 'failed'))
      }

      // Rule 2: "swapped" is what md shows after the wait, read again — the
      // incoming slice in sync — never inferred from md being idle.
      if (oldPart)
        await reguard()
      const post = await readBand()
      if (replaceBandState(post.md, oldKernel, newPart.name).code !== 'swapped')
        throw new Error(replaceStalledMessage(target(post), replaceBandSeen(post.md, oldKernel, newPart.name), acts))
      // The outgoing member is marked faulty once the copy lands — detach it.
      if (oldKernel !== null && post.md.members.some(m => m.device === oldKernel)) {
        const r = await executor.exec(MDADM, [post.dev, '--remove', `/dev/${oldKernel}`])
        if (r.exitCode !== 0)
          log(`ahr.replace pool=${pool.name} band=${band} warn=remove-failed detail=${r.stderr.trim()}`)
      }
      log(`ahr.replace pool=${pool.name} band=${band} status=swapped`)
    }
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log(`ahr.replace pool=${pool.name} status=failed error=${message}`)
    await haltWithFailure(executor, input, intentDir, `disk replace (${oldDiskId} → ${newDiskId})`, message, opts.mdadmConfPath)
    return { ok: false, steps: input.plan.steps.map(s => ({ ...s })), error: message, cause: err }
  }

  // Phase 3 — residual expansion steps (new bands the replacement unlocked).
  // executeExpansion owns intent completion/halting and the final notification.
  const outcome = await executeExpansion(executor, { ...input, pool: live }, updateProgress, opts)
  if (!outcome.ok)
    return outcome

  // Phase 4 — retire the outgoing disk, ONLY if still present and healthy.
  // Best-effort: the replace has fully succeeded; cleanup failure only logs.
  if (oldWasHealthy) {
    try {
      // cr.38: the expansion cleared its intent, so there is nothing left to
      // re-gate — but the zeroing and the zap still run under the locks.
      await hooks?.reacquire()
      const oldDisk = await readDiskTree(executor, byIdPath(oldDiskId))
      if (oldDisk) {
        // cr.57 (review L13): destroy's per-partition ownership rule decides,
        // read before the first zero — only the pool's own slices are
        // cleared, and the GPT goes only when every partition is the pool's.
        // Since nf.1 a partition the operator cut in the disk's free tail can
        // be a ZFS leaf; zapping the table erased it.
        const identity = await readAhrPoolIdentity(executor, pool.name, { ...(opts.mdadmConfPath !== undefined ? { mdadmConfPath: opts.mdadmConfPath } : {}) })
        const facts: { path: string, verdict: RetireVerdict, reason: string | null }[] = []
        for (const part of oldDisk.parts) {
          const path = part.number !== null ? partByIdPath(oldDiskId, part.number) : `/dev/${part.name}`
          facts.push({ path, ...await classifyRetiredPartitionWithReason(executor, identity, pool.name, path, part.partlabel) })
        }
        updateProgress(`retiring ${oldDiskId} (zero superblocks, zap GPT)`)
        for (const f of facts) {
          if (f.verdict === 'ours')
            await executor.exec(MDADM, ['--zero-superblock', f.path])
        }
        if (mayZapRetiredDisk(facts.map(f => f.verdict))) {
          await executor.exec(SGDISK, ['--zap-all', byIdPath(oldDiskId)])
          log(`ahr.replace pool=${pool.name} disk=${oldDiskId} status=retired`)
        }
        else {
          // cr.64b2-iii (K): a `foreign` that came from a read that could not
          // see carries its sentence — the retire says so in the progress and
          // the log, not just the path.
          const kept = retiredDiskKeptSentence(oldDiskId, facts.filter(f => f.verdict === 'foreign').map(f => f.path))
          const unread = facts.filter(f => f.verdict === 'foreign' && f.reason !== null).map(f => f.reason as string)
          const detail = unread.length > 0 ? `${kept} ${unread.join(' ')}` : kept
          updateProgress(detail)
          log(`ahr.replace pool=${pool.name} disk=${oldDiskId} status=retired-table-kept detail=${detail}`)
        }
      }
      else {
        log(`ahr.replace pool=${pool.name} disk=${oldDiskId} status=absent-left-alone`)
      }
    }
    catch (err) {
      log(`ahr.replace pool=${pool.name} warn=retire-failed detail=${err instanceof Error ? err.message : String(err)}`)
    }
  }
  else {
    log(`ahr.replace pool=${pool.name} disk=${oldDiskId} status=dead-left-alone`)
  }
  return outcome
}

// ---- Guided replace: the incoming slice (cr5.rp) ---------------------------
//
// Ground truth 2026-11-30 (kernel 7.0.14-pve, mdadm 4.4; fixtures/ahr/
// mdstat-replace-incoming.PROVENANCE.md): when the incoming slice fails, md
// stops the copy or the rebuild, lists the slice `(F)`, goes idle and retries
// nothing. In a live copy the outgoing member stays in sync and KEEPS md's
// `want_replacement` mark, also once the failed slice is removed, and while the
// mark is set md takes any disk added to the band as the replacement at once,
// which ends with the outgoing member dropped. `echo -want_replacement` into
// the member's sysfs state clears it.

/**
 * Idle polls a replace waits for md to start a copy it was asked for before it
 * stops and says what it sees. md starts the copy moments after `--replace` or
 * `--add`; at the default 3 s poll this is half a minute.
 */
export const REPLACE_START_POLLS = 10

/** One band of a guided replace, as mdstat shows its incoming slice. */
export type ReplaceBandState
  = | { code: 'swapped' } // the incoming slice in sync, the outgoing gone or faulty
    | { code: 'copying' } // md's recovery running or queued, the incoming slice listed and not faulty
    | { code: 'not-started' } // the incoming slice listed, not faulty, not in sync, no recovery
    | { code: 'incoming-failed' } // the incoming slice listed (F)
    | { code: 'incoming-absent' } // the incoming slice not in the array
    | { code: 'taken-over', onto: string, copying: boolean } // md holds ANOTHER slice as the replacement (cases F, G, E)
    | { code: 'done-without-incoming' } // md rebuilt the band without the incoming (case I): whole, idle, the outgoing gone or faulty
    | { code: 'outgoing-unidentified' } // whole and idle, the outgoing slice not identified, no faulty member that could be it (review 3, finding 3)

/**
 * md's own copy for a replace or a rebuild: `recovery` (every capture, cases A
 * to J), or a sync md has queued. A `check`, `resync` or `reshape` is not the
 * replace's copy and never holds its wait.
 */
function replaceCopyRunning(md: MdstatArray): boolean {
  return md.sync?.action === 'recovery' || md.syncDelayed || md.syncPending
}

/** THE classifier the band entry, the wait, the verdict after it and the Abandon all ask. */
export function replaceBandState(md: MdstatArray, oldKernel: string | null, newKernel: string | null): ReplaceBandState {
  const other = md.members.find(m => m.replacement && !m.faulty && m.device !== newKernel)
  if (other)
    return { code: 'taken-over', onto: other.device, copying: replaceCopyRunning(md) }
  const incoming = newKernel === null ? undefined : md.members.find(m => m.device === newKernel)
  const outgoing = oldKernel === null ? undefined : md.members.find(m => m.device === oldKernel)
  const outgoingOut = !outgoing || outgoing.faulty
  if (incoming && !incoming.faulty) {
    if (mdMemberInSync(md, incoming.device) && outgoingOut)
      return { code: 'swapped' }
    return replaceCopyRunning(md) ? { code: 'copying' } : { code: 'not-started' }
  }
  if (outgoingOut && !replaceCopyRunning(md) && md.raidDevices !== null && md.activeDevices === md.raidDevices) {
    // A slice that could not be identified is not a slice that is gone: with
    // no faulty member that could be it, the outgoing may be a live member.
    if (oldKernel === null && !md.members.some(m => m.faulty && m.device !== newKernel))
      return { code: 'outgoing-unidentified' }
    return { code: 'done-without-incoming' }
  }
  return incoming ? { code: 'incoming-failed' } : { code: 'incoming-absent' }
}

function memberSeen(md: MdstatArray, kernel: string, what: string): string {
  const m = md.members.find(x => x.device === kernel)
  if (!m)
    return `md does not list ${what}`
  if (m.faulty)
    return `md lists ${what} as faulty`
  if (m.spare)
    return m.replacement ? `md lists ${what} as a spare it holds as the replacement` : `md lists ${what} as a spare`
  return m.replacement ? `md lists ${what} as the replacement` : `md lists ${what} as a member`
}

/** What md shows of a replace's band, for the sentence that stops on it. */
function replaceBandSeen(md: MdstatArray, oldKernel: string | null, newKernel: string): string {
  return bandSeen(md, [
    memberSeen(md, newKernel, `the incoming slice ${newKernel}`),
    oldKernel === null ? 'ANAS found no slice of the outgoing disk' : memberSeen(md, oldKernel, `the outgoing slice ${oldKernel}`),
  ])
}

/** What md shows of a band after a wait on it: the slices' clauses ({@link memberSeen}), then md's counts and sync. Replace and Re-add both say it. */
function bandSeen(md: MdstatArray, slices: string[]): string {
  return [
    ...slices,
    md.activeDevices !== null && md.raidDevices !== null ? `${md.activeDevices} of ${md.raidDevices} members in sync` : `ANAS could not read md's member counts`,
    md.sync !== null ? `md is running a ${md.sync.action} at ${md.sync.percent.toFixed(1)}%` : md.syncDelayed || md.syncPending ? 'md has a sync queued' : 'md is idle',
  ].join('; ')
}

/** One band of a replace, named for its cleanup and its sentences. */
interface IncomingCleanupTarget {
  label: string
  /** `/dev/mdNNN`. */
  dev: string
  kernelName: string
  oldDiskId: string
  newDiskId: string
  /** The outgoing disk's slice in this band; null when the disk or the slice is not there. */
  oldKernel: string | null
  /** The incoming disk's slice in this band; null when ANAS could not read which one it is. */
  newKernel: string | null
  newPartPath: string | null
}

/** What clearing a failed incoming slice did, one code per act. `arg` is what the remove named. */
export interface IncomingCleanup {
  remove: { code: 'removed', arg: string } | { code: 'none' } | { code: 'failed', arg: string, detail: string }
  mark:
    | { code: 'cleared' }
    | { code: 'not-set' }
    | { code: 'no-outgoing' }
    | { code: 'replacement-held', onto: string, copying: boolean }
    | { code: 'unreadable', detail: string }
    | { code: 'failed', detail: string }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Clear what a failed incoming slice leaves on one band, in the captured order
 * (case E): remove the slice when md lists it faulty, then clear md's
 * `want_replacement` mark on the outgoing member when it is listed, not
 * faulty, carries the mark, and no replacement is held. The remove names the
 * by-id path while the incoming disk is there, else the kernel name mdstat
 * lists (case J: the by-id path of a disk that left is gone). The outgoing
 * member is never failed, removed or zeroed here.
 */
async function clearFailedIncoming(executor: CommandExecutor, md: MdstatArray, t: IncomingCleanupTarget, env: CleanupEnv): Promise<IncomingCleanup> {
  const incoming = t.newKernel === null ? undefined : md.members.find(m => m.device === t.newKernel)
  let remove: IncomingCleanup['remove'] = { code: 'none' }
  if (incoming?.faulty) {
    const present = t.newPartPath !== null && (await readDiskTree(executor, byIdPath(t.newDiskId))) !== null
    remove = await removeFaultySlice(executor, t.dev, present ? t.newPartPath! : incoming.device, env.settleMs)
  }
  return { remove, mark: await clearReplacementMark(md, t, env.attrs) }
}

/** What the cleanup needs besides the band: the md sysfs owner, and the settle before a busy remove is retried. */
interface CleanupEnv {
  attrs: MdAttrs
  settleMs: number
}

/** mdadm's answer to a remove issued while md still holds the failed slice (node proof 2026-11-30, item d). */
const REMOVE_BUSY_RE = /Device or resource busy/i

/** Settle before the one retry of a busy remove, outside a job (Abandon). */
export const REMOVE_SETTLE_MS = 2000

/**
 * Remove one faulty slice from an array. A remove md refuses as busy right
 * after the failure (node proof, item d: a remove a few seconds later worked)
 * is retried ONCE after `settleMs`; no loop.
 */
async function removeFaultySlice(executor: CommandExecutor, dev: string, arg: string, settleMs: number): Promise<IncomingCleanup['remove']> {
  let r = await executor.exec(MDADM, [dev, '--remove', arg])
  if (r.exitCode !== 0 && REMOVE_BUSY_RE.test(r.stderr)) {
    await sleep(settleMs)
    r = await executor.exec(MDADM, [dev, '--remove', arg])
  }
  return r.exitCode === 0 ? { code: 'removed', arg } : { code: 'failed', arg, detail: r.stderr.trim() || `mdadm exited ${r.exitCode}` }
}

/** Whether the outgoing member carries md's replacement mark, read from its sysfs state. */
async function readReplacementMark(kernelName: string, outgoing: string, attrs: MdAttrs): Promise<{ code: 'set' } | { code: 'not-set' } | { code: 'unreadable', detail: string }> {
  const attr = mdMemberStateAttr(outgoing)
  let read: ReturnType<typeof parseMdMemberState>
  try {
    read = parseMdMemberState(await attrs.read(kernelName, attr))
  }
  catch (err) {
    return { code: 'unreadable', detail: errorText(err) }
  }
  if (read.code === 'empty')
    return { code: 'unreadable', detail: `${attr} read empty` }
  return read.words.has('want_replacement') ? { code: 'set' } : { code: 'not-set' }
}

/** Write `-want_replacement` into the outgoing member's state (cases E, G: rc 0, the word goes). */
async function writeMarkClear(kernelName: string, outgoing: string, attrs: MdAttrs): Promise<{ code: 'cleared' } | { code: 'failed', detail: string }> {
  try {
    await attrs.write(kernelName, mdMemberStateAttr(outgoing), MD_CLEAR_WANT_REPLACEMENT)
  }
  catch (err) {
    return { code: 'failed', detail: errorText(err) }
  }
  return { code: 'cleared' }
}

async function clearReplacementMark(md: MdstatArray, t: IncomingCleanupTarget, attrs: MdAttrs): Promise<IncomingCleanup['mark']> {
  const outgoing = t.oldKernel === null ? undefined : md.members.find(m => m.device === t.oldKernel)
  if (!outgoing || outgoing.faulty)
    return { code: 'no-outgoing' }
  // A replacement md holds keeps the mark: case F, the write takes the word
  // away and the copy onto the spare goes on, so it is not written then.
  const held = md.members.find(m => m.replacement && !m.faulty)
  if (held)
    return { code: 'replacement-held', onto: held.device, copying: replaceCopyRunning(md) }
  const read = await readReplacementMark(t.kernelName, outgoing.device, attrs)
  if (read.code !== 'set')
    return read
  return writeMarkClear(t.kernelName, outgoing.device, attrs)
}

/** The remove that failed, with a hand command that names what the remove named. */
function removeLeftSentence(c: IncomingCleanup, t: IncomingCleanupTarget): string | null {
  return c.remove.code === 'failed'
    ? `ANAS could not remove the failed slice of ${t.newDiskId} from ${t.label} (${c.remove.detail}); remove it by hand with 'mdadm ${t.dev} --remove ${c.remove.arg}'.`
    : null
}

/** The mark that could not be read or cleared: the hazard and the hand command. */
function markLeftSentence(c: IncomingCleanup, t: IncomingCleanupTarget): string | null {
  if (c.mark.code !== 'failed' && c.mark.code !== 'unreadable')
    return null
  const path = `/sys/block/${t.kernelName}/md/${mdMemberStateAttr(t.oldKernel ?? '')}`
  const hazard = `before you add any disk to ${t.label}: while the slice carries the mark, md takes any disk added to ${t.label} as the replacement and then drops ${t.oldDiskId} from it.`
  return c.mark.code === 'failed'
    ? `ANAS could not clear md's replacement mark on the slice of ${t.oldDiskId} (${c.mark.detail}); clear it by hand with 'echo ${MD_CLEAR_WANT_REPLACEMENT} > ${path}' ${hazard}`
    : `ANAS could not read whether the slice of ${t.oldDiskId} still carries md's replacement mark (${c.mark.detail}); read ${path}, and if it lists want_replacement, clear it with 'echo ${MD_CLEAR_WANT_REPLACEMENT} > ${path}' ${hazard}`
}

/** What the cleanup could not finish, each naming the hand command; empty when nothing is left. */
function incomingCleanupLeft(c: IncomingCleanup, t: IncomingCleanupTarget): string[] {
  return [removeLeftSentence(c, t), markLeftSentence(c, t)].filter((s): s is string => s !== null)
}

/** What the cleanup did, as one sentence; '' when it did nothing. */
function incomingCleanupDone(c: IncomingCleanup, t: IncomingCleanupTarget): string {
  const done: string[] = []
  if (c.remove.code === 'removed')
    done.push(`removed the failed slice of ${t.newDiskId} from ${t.label}`)
  if (c.mark.code === 'cleared')
    done.push(`cleared md's replacement mark on the slice of ${t.oldDiskId}`)
  return done.length === 0
    ? ''
    : `ANAS ${done.join(' and ')}${c.mark.code === 'cleared' ? `, so md does not take a disk added to ${t.label} later as its replacement` : ''}.`
}

/** What the cleanup did and what it left, as sentences; '' when there was nothing to do. */
function incomingCleanupSentence(c: IncomingCleanup, t: IncomingCleanupTarget): string {
  return [incomingCleanupDone(c, t), ...incomingCleanupLeft(c, t)].filter(s => s.length > 0).join(' ')
}

function redundancySentence(md: MdstatArray, label: string, still: boolean): string {
  if (md.activeDevices === null || md.raidDevices === null)
    return `ANAS could not read md's member counts for ${label}.`
  return md.activeDevices >= md.raidDevices
    ? `${label} has its full redundancy.`
    : `${label} is ${still ? 'still ' : ''}degraded (${md.activeDevices} of ${md.raidDevices} members in sync): it has not regained its redundancy.`
}

/**
 * The halt sentence of a replace whose incoming slice failed (`failed`: md
 * lists it `(F)`) or left the band (`gone`: case J, a disk off its bus), true
 * in both shapes, a live copy and a rebuild (md re-read after the failure).
 */
function incomingFailedMessage(md: MdstatArray, t: IncomingCleanupTarget, cleanup: IncomingCleanup, how: 'failed' | 'gone'): string {
  const outgoing = t.oldKernel === null ? undefined : md.members.find(m => m.device === t.oldKernel)
  const live = outgoing !== undefined && !outgoing.faulty
  const work = live ? 'copy' : 'rebuild'
  const what = how === 'failed'
    ? `the new disk ${t.newDiskId} failed while md was ${live ? 'copying' : 'rebuilding'} ${t.label} onto it, and md stopped the ${work}.`
    : `the slice of the new disk ${t.newDiskId} is no longer in ${t.label} (the disk may have dropped off its bus), and the ${work} onto it stopped.`
  const head = live
    ? `${what} ${t.oldDiskId} is still a member of ${t.label}; ANAS did not fail, remove or wipe it. ${redundancySentence(md, t.label, false)}`
    : `${what} ${redundancySentence(md, t.label, true)}`
  const next = `If ${t.newDiskId} comes back healthy (a loose cable, say), Resume ${live ? 'copies' : 'rebuilds'} ${t.label} onto it again; to use another disk, Abandon this replace and start a new one with that disk.`
  return [head, incomingCleanupSentence(cleanup, t), next].filter(s => s.length > 0).join(' ')
}

/** What md is doing when it holds another slice as the replacement (cases F and I: copying, then done). */
function takenOverSentence(t: IncomingCleanupTarget, onto: TakenSlice, copying: boolean): string {
  const name = onto.diskId === null ? onto.kernel : `${onto.diskId} (${onto.kernel})`
  if (!copying)
    return `md holds ${name} in ${t.label} as the replacement for the slice of ${t.oldDiskId} but is not copying onto it; 'mdadm --detail /dev/md/${t.label}' shows the band.`
  const was = onto.hotSpare ? `the pool's hot spare in ${t.label}` : `a spare in ${t.label}`
  const after = onto.hotSpare
    ? `${t.label} has its full redundancy on ${name}, and the pool has no hot spare left`
    : `and ${t.label} has its full redundancy on ${name}`
  return `md is copying the slice of ${t.oldDiskId} onto ${name} by itself: ${name} was ${was}, and md took it as the replacement when the new disk ${t.newDiskId} failed or left ${t.label}. When the copy finishes, md marks the slice of ${t.oldDiskId} faulty and leaves it listed in ${t.label}${onto.hotSpare ? ', ' : ' '}${after}.`
}

/** The slice md took as the replacement, named by its disk when one of the pool's disks carries it (node proof, item e). */
interface TakenSlice {
  kernel: string
  diskId: string | null
  /** The disk is one the pool topology lists as its hot spare. */
  hotSpare: boolean
}

/** Which of the pool's disks carries a band's slice `kernel` (its band slice read from the disk), or null. */
/**
 * Which disk the pool lists carries `kernel` as its slice of `band`: `owner`;
 * `none` only when EVERY disk the pool lists was read and none carries it;
 * `unknown` when a disk could not be read or the pool lists none (review 3,
 * findings 6 and 7: unknown is not no).
 */
type SliceOwner
  = | { code: 'owner', disk: AhrPool['disks'][number] }
    | { code: 'none' }
    | { code: 'unknown', reason: string }

async function poolSliceOwner(executor: CommandExecutor, pool: Pick<AhrPool, 'name' | 'disks'>, band: number, kernel: string): Promise<SliceOwner> {
  if (pool.disks.length === 0)
    return { code: 'unknown', reason: 'the pool lists no disks to check it against' }
  const unread: string[] = []
  for (const disk of pool.disks) {
    const tree = await readDiskTree(executor, byIdPath(disk.id))
    if (tree === null) {
      unread.push(disk.id)
      continue
    }
    if (bandSlice(tree, pool.name, band)?.name === kernel)
      return { code: 'owner', disk }
  }
  return unread.length > 0 ? { code: 'unknown', reason: `it could not read every disk of the pool (${unread.join(', ')})` } : { code: 'none' }
}

async function resolveTakenSlice(executor: CommandExecutor, pool: Pick<AhrPool, 'name' | 'disks'>, band: number, kernel: string): Promise<TakenSlice> {
  const owner = await poolSliceOwner(executor, pool, band, kernel)
  return owner.code === 'owner' ? { kernel, diskId: owner.disk.id, hotSpare: owner.disk.role === 'spare' } : { kernel, diskId: null, hotSpare: false }
}

/** A failed slice in the band that is neither the incoming's nor the outgoing's: named, left alone. */
function otherFaultySliceSentence(label: string, kernel: string, newDiskId: string, oldDiskId: string): string {
  return `${label} also lists the failed slice ${kernel}, which is not the slice of ${newDiskId} or of ${oldDiskId}; ANAS left it ('mdadm --detail /dev/md/${label}' shows it).`
}

/** The outgoing slice md took out of use and left listed (case I): named, left to the operator. */
function outgoingLeftListedSentence(md: MdstatArray, t: IncomingCleanupTarget): string | null {
  const outgoing = t.oldKernel === null ? undefined : md.members.find(m => m.device === t.oldKernel)
  return outgoing?.faulty
    ? `${t.label} still lists the slice of ${t.oldDiskId}, as faulty; ANAS leaves it for you to remove ('mdadm --detail /dev/md/${t.label}' shows it).`
    : null
}

/**
 * The halt sentence when md holds another slice as the replacement, or has
 * rebuilt the band without the incoming (oracle 3): the job adds nothing to
 * such a band, and says what md is doing or did.
 */
function bandTakenMessage(md: MdstatArray, state: Extract<ReplaceBandState, { code: 'taken-over' | 'done-without-incoming' }>, t: IncomingCleanupTarget, cleanup: IncomingCleanup, addedThisRun: boolean, onto: TakenSlice | null): string {
  const said = incomingCleanupSentence(cleanup, t)
  if (state.code === 'taken-over') {
    const taken = onto ?? { kernel: state.onto, diskId: null, hotSpare: false }
    const name = taken.diskId === null ? taken.kernel : `${taken.diskId} (${taken.kernel})`
    return [
      takenOverSentence(t, taken, state.copying),
      said,
      `ANAS did not touch ${name} or md's replacement mark, and did not fail, remove or wipe ${t.oldDiskId}. This replace has nothing left to copy onto ${t.newDiskId} in ${t.label}: Abandon it${state.copying && taken.hotSpare ? ', and attach a new hot spare once md has finished' : ''}.`,
    ].filter(s => s.length > 0).join(' ')
  }
  return [
    `md has already rebuilt ${t.label} without the new disk ${t.newDiskId}: ${redundancySentence(md, t.label, false)}`,
    said,
    outgoingLeftListedSentence(md, t) ?? '',
    `This replace has nothing left to do in ${t.label}${addedThisRun ? '' : ', and ANAS added nothing to it'}: Abandon it.`,
  ].filter(s => s.length > 0).join(' ')
}

/** What this run did to the band before it stopped, for the stall sentence (oracle 6). */
interface BandActs {
  removed: boolean
  markCleared: boolean
  added: boolean
  askedCopy: boolean
}

/** What this run did to the band, as one sentence; `none` when it did nothing. */
function bandActsSentence(t: IncomingCleanupTarget, acts: BandActs, none: string): string {
  const done = [
    ...(acts.removed ? [`removed the failed slice of ${t.newDiskId} from ${t.label}`] : []),
    ...(acts.markCleared ? [`cleared md's replacement mark on the slice of ${t.oldDiskId}`] : []),
    ...(acts.added ? [`added the slice of ${t.newDiskId} to ${t.label}`] : []),
    ...(acts.askedCopy ? [`asked md to copy ${t.label} onto ${t.newDiskId}`] : []),
  ]
  return done.length === 0
    ? none
    : `In this run ANAS ${done.length === 1 ? done[0] : `${done.slice(0, -1).join(', ')} and ${done.at(-1)}`}; it changed nothing else.`
}

/** The halt sentence of a replace whose band md shows as neither done nor failed. */
function replaceStalledMessage(t: IncomingCleanupTarget, seen: string, acts: BandActs): string {
  return `ANAS stopped waiting on ${t.label}: md is not copying onto ${t.newDiskId}, and what it shows neither completes the replace nor says that ${t.newDiskId} failed (${seen}). ${bandActsSentence(t, acts, 'ANAS changed nothing more.')} Check 'cat /proc/mdstat' and 'mdadm --detail /dev/md/${t.label}' before you Resume.`
}

/**
 * The halt sentence of a band whose outgoing slice could not be identified
 * while md shows the band whole (review 3, finding 3): a read that could not
 * see never says the outgoing is gone.
 */
function outgoingUnidentifiedMessage(md: MdstatArray, t: IncomingCleanupTarget, oldDiskRead: boolean, labelPattern: string, acts: BandActs): string {
  const why = oldDiskRead ? `no partition of ${t.oldDiskId} carries the label of its ${t.label} slice` : `ANAS could not read ${t.oldDiskId}`
  return `ANAS could not identify the slice of ${t.oldDiskId} in ${t.label}: ${why}. md shows ${t.label} whole (${replaceBandSeen(md, null, t.newKernel ?? '')}), so the slice of ${t.oldDiskId} may still be one of its members. ${bandActsSentence(t, acts, `ANAS added nothing to ${t.label} and changed nothing.`)} Check that ${t.oldDiskId} is attached and that 'lsblk -o NAME,PARTLABEL /dev/disk/by-id/${t.oldDiskId}' lists a partition labelled ${labelPattern}, then Resume, or Abandon the replace.`
}

/** What a replace's band shows when its wait ends: a terminal state of {@link replaceBandState}, or a copy md never started. */
export type ReplaceWaitEnd
  = | Exclude<ReplaceBandState, { code: 'copying' | 'not-started' }>
    | { code: 'stalled', seen: string }

export interface ReplaceWaitContext {
  poolName: string
  label: string
  kernelName: string
  /** The outgoing member's kernel partition name, when the disk is present. */
  oldPartKernel: string | null
  /** The incoming slice's kernel partition name. */
  newPartKernel: string
  /**
   * The band's entry read listed the incoming slice. A slice not listed is
   * "gone" only once it was seen (here or in the wait): right after an
   * `--add`, mdstat may not list it yet (review 2, finding 1).
   */
  incomingSeen: boolean
  pollIntervalMs: number
  updateProgress: (message: string) => void
  log: (line: string) => void
}

/**
 * Wait for one band's replace or rebuild copy to end, on what md shows of the
 * INCOMING slice ({@link replaceBandState}): in sync; failed (the first poll
 * that lists it `(F)`); gone from the array once it was seen listed (at once,
 * case J; a slice not listed YET after the `--add` waits with the transient);
 * another slice held
 * as the replacement (case F); the band rebuilt without it (case I); or a copy
 * md never starts ({@link REPLACE_START_POLLS} idle polls). Every exit is a
 * code; nothing here sleeps for ever. Observation only — it issues no md command.
 * The Re-add's rebuild onto its returned slice waits here too (cr5.ra), with no
 * outgoing slice.
 */
export async function waitForReplaceDone(executor: CommandExecutor, ctx: ReplaceWaitContext): Promise<ReplaceWaitEnd> {
  let idlePolls = 0
  let seen = ctx.incomingSeen
  for (;;) {
    const text = await execChecked(executor, CAT, MDSTAT_CAT_ARGS)
    const md = parseMdstat(text).find(a => a.kernelName === ctx.kernelName)
    if (!md)
      throw new Error(`array ${ctx.label} (${ctx.kernelName}) disappeared from /proc/mdstat while ANAS waited on it`)
    if (!md.active)
      throw new Error(`array ${ctx.label} went INACTIVE while ANAS waited on it. The daemon's boot recovery (GT-8 ladder) brings it back; Resume the replace or run the Re-add again after that.`)
    if (mdCannotRebuild(md))
      throw new Error(bandLostDuringWaitMessage(ctx.label, mdCounts(md)))
    seen ||= md.members.some(m => m.device === ctx.newPartKernel)
    const raw = replaceBandState(md, ctx.oldPartKernel, ctx.newPartKernel)
    // Not listed YET is not "left": until the slice was seen, it counts with the not-started transient.
    const state: ReplaceBandState = raw.code === 'incoming-absent' && !seen ? { code: 'not-started' } : raw
    if (state.code === 'copying') {
      idlePolls = 0
      if (md.sync) {
        const speed = md.sync.speedKibPerSec !== null ? `${(md.sync.speedKibPerSec / 1024).toFixed(1)} MiB/s` : 'speed n/a'
        const eta = md.sync.finishMinutes !== null ? `ETA ${Math.ceil(md.sync.finishMinutes)} min` : 'ETA n/a'
        ctx.updateProgress(`${md.sync.action} ${ctx.label}: ${md.sync.percent.toFixed(1)}% (${speed}, ${eta})`)
      }
      else {
        ctx.updateProgress(`${ctx.label}: md queued the copy behind another array`)
      }
    }
    else if (state.code === 'not-started') {
      idlePolls++
      if (idlePolls >= REPLACE_START_POLLS)
        return { code: 'stalled', seen: replaceBandSeen(md, ctx.oldPartKernel, ctx.newPartKernel) }
      ctx.updateProgress(`${ctx.label}: waiting for md to start the copy`)
    }
    else {
      return state
    }
    await sleep(ctx.pollIntervalMs)
  }
}

/** What Abandon of a replace did and saw on the pool's bands. */
export type ReplaceLeftovers
  = | { code: 'abandonable', said: string[], warnings: string[] }
    | { code: 'left', sentence: string }

/**
 * Abandon of a guided replace (cr5.rp): clear what a failed incoming slice
 * left on every band of the pool, before the intent goes. Only a mark ANAS
 * could not read or clear keeps the intent (`left`): while it is set md takes
 * any disk added as the replacement. Everything else it cannot settle — md
 * copying onto another slice (case F), a failed slice it cannot remove, the
 * outgoing slice md took out of use (case I) — goes, the intent with it, and
 * is said in `warnings`. After its acts it reads the bands again, and every
 * failed slice still listed that is not the outgoing slice is named
 * (fold 2, point 4; node proof, item c).
 */
export async function clearReplaceLeftovers(
  executor: CommandExecutor,
  input: { pool: Pick<AhrPool, 'name' | 'disks'>, oldDiskId: string, newDiskId: string },
  opts: { mdadmConfPath?: string, mdAttrs?: MdAttrs, settleMs?: number } = {},
): Promise<ReplaceLeftovers> {
  const { pool, oldDiskId, newDiskId } = input
  const poolName = pool.name
  const env: CleanupEnv = { attrs: opts.mdAttrs ?? MD_ATTRS, settleMs: opts.settleMs ?? REMOVE_SETTLE_MS }
  const arrays = await resolveAhrArrays(executor, poolName, opts.mdadmConfPath)
  const oldDisk = await readDiskTree(executor, byIdPath(oldDiskId))
  const newDisk = await readDiskTree(executor, byIdPath(newDiskId))
  const said: string[] = []
  const warnings: string[] = []
  const left: string[] = []
  /** Per band: the outgoing slice, and the slices whose failed remove is already said. */
  const named = new Map<number, { oldKernel: string | null, failed: Set<string> }>()
  // eslint-disable-next-line e18e/prefer-array-to-sorted -- toSorted() is ES2023; this package targets ES2022 (no such lib member)
  for (const [band, resolved] of [...arrays.entries()].sort((a, b) => a[0] - b[0])) {
    const oldPart = bandSlice(oldDisk, poolName, band)
    const newPart = bandSlice(newDisk, poolName, band)
    const t: IncomingCleanupTarget = {
      label: `${poolName}-r${band}`,
      dev: resolved.dev,
      kernelName: resolved.kernelName,
      oldDiskId,
      newDiskId,
      oldKernel: oldPart?.name ?? null,
      newKernel: newPart?.name ?? null,
      newPartPath: newPart?.number != null ? partByIdPath(newDiskId, newPart.number) : null,
    }
    const failed = new Set<string>()
    named.set(band, { oldKernel: t.oldKernel, failed })
    const state = replaceBandState(resolved.md, t.oldKernel, t.newKernel)
    const cleanup = await clearFailedIncoming(executor, resolved.md, t, env)
    if (markLeftSentence(cleanup, t) !== null) {
      left.push(incomingCleanupSentence(cleanup, t))
      continue
    }
    const done = incomingCleanupDone(cleanup, t)
    if (done.length > 0)
      said.push(done)
    const removeLeft = removeLeftSentence(cleanup, t)
    if (removeLeft !== null && t.newKernel !== null) {
      failed.add(t.newKernel)
      warnings.push(removeLeft)
    }
    if (cleanup.mark.code === 'replacement-held')
      warnings.push(`${takenOverSentence(t, await resolveTakenSlice(executor, pool, band, cleanup.mark.onto), cleanup.mark.copying)} ANAS left md's replacement mark on the slice of ${oldDiskId} in place.`)
    if (state.code === 'done-without-incoming') {
      const listed = outgoingLeftListedSentence(resolved.md, t)
      if (listed !== null)
        warnings.push(`md has already rebuilt ${t.label} without ${newDiskId}. ${listed}`)
    }
    // A failed slice this run could not match to the incoming disk (its disk
    // is gone, or its slice cannot be identified on it): when the outgoing
    // slice is known, it is not that, and no other disk of the pool carries
    // it, it is in THIS array and is removed by the name mdstat lists.
    if (t.oldKernel !== null) {
      for (const m of resolved.md.members.filter(x => x.faulty && x.device !== t.oldKernel && x.device !== t.newKernel)) {
        // Removed only when every disk of the pool was read and none carries it.
        const owner = await poolSliceOwner(executor, pool, band, m.device)
        if (owner.code !== 'none')
          continue
        const r = await removeFaultySlice(executor, t.dev, m.device, env.settleMs)
        if (r.code === 'removed') {
          warnings.push(`ANAS removed the failed slice ${m.device} from ${t.label}: ANAS could not match it to ${newDiskId}, it is not the slice of ${oldDiskId}, and no other disk of the pool carries it.`)
        }
        else if (r.code === 'failed') {
          failed.add(m.device)
          warnings.push(`ANAS could not remove the failed slice ${m.device} from ${t.label} (${r.detail}); remove it by hand with 'mdadm ${t.dev} --remove ${m.device}'.`)
        }
      }
    }
  }
  if (left.length > 0)
    return { code: 'left', sentence: `ANAS did not abandon the replace of ${oldDiskId} by ${newDiskId}: ${[...said, ...left].join(' ')} ANAS kept the expansion intent; Abandon again after that.` }
  // Read the bands again: a failed slice still listed is never left unsaid.
  for (const [band, resolved] of await resolveAhrArrays(executor, poolName, opts.mdadmConfPath)) {
    const seen = named.get(band)
    for (const m of resolved.md.members.filter(x => x.faulty && x.device !== seen?.oldKernel && !seen?.failed.has(x.device))) {
      const owner = await poolSliceOwner(executor, pool, band, m.device)
      warnings.push(`${pool.name}-r${band} still lists the failed slice ${m.device}${owner.code === 'owner' ? ` of ${owner.disk.id}` : ''}; ANAS did not remove it${owner.code === 'unknown' ? `, because ${owner.reason}` : ''}, and 'mdadm --detail /dev/md/${pool.name}-r${band}' shows it.`)
    }
  }
  return { code: 'abandonable', said, warnings }
}

// ---- Re-add (story 11.9: the returned-disk verb) ---------------------------

/** md's `[n/m]` in the shape the band-lost sentences take. */
function mdCounts(md: MdstatArray): { activeDevices?: number, raidDevices?: number } {
  return { ...(md.activeDevices !== null ? { activeDevices: md.activeDevices } : {}), ...(md.raidDevices !== null ? { raidDevices: md.raidDevices } : {}) }
}

/** The Re-add's refusal for a band that cannot rebuild a member (the shared sentence, from md's own counts). */
function readdBandLost(poolName: string, band: number, md: MdstatArray): string {
  return bandLostRefusalMessage('re-add a disk', `${poolName}-r${band}`, mdCounts(md))
}

/** The md array UUID a slice's superblock names (`mdadm --examine`), or null. */
async function sliceArrayUuid(executor: CommandExecutor, partPath: string): Promise<string | null> {
  const exam = await executor.exec(MDADM, ['--examine', '--export', partPath])
  return exam.exitCode === 0 ? parseMdadmDetailExport(exam.stdout).uuid : null
}

export interface ReaddBandResult {
  band: number
  /** 'differential' = --re-add rode the write-intent bitmap; 'full' = rebuild. */
  mode: 'differential' | 'full'
}

/** The bands a Re-add took back, as its notice and its stop sentence name them. */
function readdBandsSaid(results: ReaddBandResult[]): string {
  return results.map(r => `band ${r.band} (${r.mode === 'differential' ? 'differential catch-up' : 'full rebuild'})`).join(', ')
}

/** A band read after the Re-add's wait: md's view of it, or why ANAS could not see it. */
type ReaddBandRead = { code: 'read', md: MdstatArray } | { code: 'unread', why: string }

/**
 * The Re-add's stop at a band whose read after the wait does not show the
 * re-added slice in sync on a whole band (cr5.ra): what md shows of the slice
 * and of the band, each from that read, or that the read could not see (then
 * it says neither "restored" nor "failed").
 */
function readdStoppedMessage(t: { diskId: string, label: string, slice: string, later: boolean }, read: ReaddBandRead, rejoined: ReaddBandResult[]): string {
  const md = read.code === 'read' ? read.md : null
  const seen = md === null
    ? `ANAS waited on md's rebuild and then could not read ${t.label} (${read.code === 'unread' ? read.why : ''}), so it does not know whether md took the disk back`
    : `${bandSeen(md, [memberSeen(md, t.slice, `the re-added slice ${t.slice}`)])}${md.activeDevices !== null && md.raidDevices !== null && md.activeDevices < md.raidDevices ? `, so ${t.label} is still short of a member` : ''}`
  // Review folds: a read that could not see claims no "no band rejoined"; a
  // slice md took back on a band short of ANOTHER member points at that member.
  const earlier = rejoined.length > 0
    ? ` In this run md took the disk back into ${readdBandsSaid(rejoined)} with every member in sync.`
    : md === null ? '' : ' No band rejoined in this run.'
  const sliceBack = md?.members.some(m => m.device === t.slice && !m.faulty && !m.spare && !m.replacement) ?? false
  const next = md === null
    ? `Check ${t.label} in 'cat /proc/mdstat': if md does not list the disk's slice there as a member with every slot in sync, Re-add the disk again.`
    : sliceBack
      ? `md took this disk back, and ${t.label} is short of another member: the Hybrid RAID view shows which disk, and what to do about it.`
      : 'Check the disk (the node\'s Disks view shows its SMART data), then Re-add it again, or Replace it.'
  return `ANAS stopped the re-add of ${t.diskId} at ${t.label}: ${seen}.${earlier}${t.later ? ` ANAS did not re-add the disk to the bands after ${t.label}.` : ''} ${next}`
}

/**
 * Guided re-add of a disk that fell offline and came back (11.9, §8). For
 * every partition on the disk whose label matches this pool AND whose md
 * superblock UUID matches the band's array (the identity check — a lookalike
 * slice from some other life is refused, never absorbed):
 *
 *   remove the faulty slot if still attached → `mdadm --re-add` (with the
 *   §2.6 write-intent bitmap this is a differential catch-up — md's resilver
 *   analog) → on refusal, fall back to a FULL member rebuild
 *   (--zero-superblock + --add) → wait each recovery out sequentially.
 *
 * Throws when the device is absent or no slice qualifies — the route turns
 * that into a 400 naming the reason. After each band's wait the band is read
 * again: it rejoined only when md lists the slice in sync on a whole band
 * ({@link mdMemberInSync}); otherwise the job stops there (cr5.ra).
 */
export async function executeReadd(
  executor: CommandExecutor,
  input: { pool: AhrPool, diskId: string },
  updateProgress: (message: string) => void,
  opts: { pollIntervalMs?: number, log?: (line: string) => void, hooks?: Pick<ExpansionHooks, 'release' | 'reguard'>, mdadmConfPath?: string } = {},
): Promise<{ bands: ReaddBandResult[] }> {
  const { pool, diskId } = input
  const hooks = opts.hooks
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`))
  const pollIntervalMs = opts.pollIntervalMs ?? 3000

  const disk = await readDiskTree(executor, byIdPath(diskId))
  if (!disk)
    throw new Error(`disk '${diskId}' is not present — re-add needs the returned device attached`)

  const arrays = await resolveAhrArrays(executor, pool.name, opts.mdadmConfPath)
  const candidates: { band: number, array: ResolvedArray, partPath: string, partKernel: string }[] = []
  const rejects: string[] = []
  // eslint-disable-next-line e18e/prefer-array-to-sorted -- toSorted() is ES2023; this package targets ES2022 (no such lib member)
  for (const [band, array] of [...arrays.entries()].sort((a, b) => a[0] - b[0])) {
    const part = bandSlice(disk, pool.name, band)
    if (!part)
      continue
    // Already an active in-sync member? Nothing to do for this band.
    const member = array.md.members.find(m => m.device === part.name)
    if (member && !member.faulty)
      continue
    const partPath = `${byIdPath(diskId)}-part${part.number}`
    // Identity check: the slice's superblock must belong to THIS band array.
    const examUuid = await sliceArrayUuid(executor, partPath)
    if (examUuid !== array.detail.uuid) {
      rejects.push(`band ${band}: slice superblock ${examUuid ?? '(none)'} does not match array ${array.detail.uuid ?? '(unknown)'}`)
      continue
    }
    candidates.push({ band, array, partPath, partKernel: part.name })
  }
  if (candidates.length === 0) {
    throw new Error(
      `disk '${diskId}' has no re-addable slice for pool '${pool.name}'${
        rejects.length ? ` — ${rejects.join('; ')}` : ' — no matching band partitions found'}`,
    )
  }

  // cr5 C1: BEFORE the first md act, on every band of the pool — a member
  // re-added to an array that cannot rebuild it is accepted by mdadm (exit 0)
  // and md records what it cannot rebuild as unreadable (ground truth
  // 2026-11-28). One failed band refuses the whole re-add: no partial rejoin.
  const lostBand = [...arrays.entries()].find(([, array]) => mdCannotRebuild(array.md))
  if (lostBand)
    throw new Error(readdBandLost(pool.name, lostBand[0], lostBand[1].md))

  const results: ReaddBandResult[] = []
  for (const first of candidates) {
    let c = first
    const label = `${pool.name}-r${c.band}`
    if (hooks) {
      // cr.38: each band's re-add is an act on the pool. Under the locks and
      // gated now — and, after the previous band's recovery (hours on a full
      // rebuild), against the array as it is NOW: re-resolved, its slice's
      // identity checked again, a slot md already took back left alone.
      await hooks.reguard()
      const now = (await resolveAhrArrays(executor, pool.name, opts.mdadmConfPath)).get(c.band)
      if (!now)
        throw new Error(`array ${label} is no longer assembled — nothing was re-added to it`)
      const uuidNow = await sliceArrayUuid(executor, c.partPath)
      if (uuidNow !== now.detail.uuid)
        throw new Error(`band ${c.band}: slice superblock ${uuidNow ?? '(none)'} no longer matches array ${now.detail.uuid ?? '(unknown)'} — nothing was re-added to ${label}`)
      if (now.md.members.some(m => m.device === c.partKernel && !m.faulty)) {
        log(`ahr.readd pool=${pool.name} band=${c.band} status=already-member`)
        continue
      }
      // The band as it is NOW (the previous band's recovery took hours): a
      // second member lost meanwhile ends the re-add before this band's act.
      if (mdCannotRebuild(now.md))
        throw new Error(readdBandLost(pool.name, c.band, now.md))
      c = { ...c, array: now }
    }
    // Clear the stale faulty slot or `--re-add` is refused (and 11.9's
    // differential catch-up silently degrades to a full rebuild). Matched by
    // what the slot IS, not the disk's current name: a same-name return
    // (reboot) leaves the returning partition itself listed faulty; a
    // reboot-less return re-enumerates under a NEW name, so the slot names
    // the old (gone) node and only `--remove detached` catches it.
    if (c.array.md.members.some(m => m.device === c.partKernel && m.faulty)) {
      updateProgress(`removing faulty slot ${c.partKernel} from ${label}`)
      await executor.exec(MDADM, [c.array.dev, '--remove', c.partPath])
    }
    else if (await removeDetachedFaultySlots(executor, c.array.dev, c.array.md.members)) {
      updateProgress(`removed detached faulty slot(s) from ${label}`)
    }

    updateProgress(`re-adding ${c.partPath} to ${label}`)
    log(`ahr.readd pool=${pool.name} band=${c.band} part=${c.partPath} attempt=re-add`)
    const readd = await executor.exec(MDADM, [c.array.dev, '--re-add', c.partPath])
    let mode: ReaddBandResult['mode'] = 'differential'
    if (readd.exitCode !== 0) {
      // md refused the shortcut (no bitmap coverage / stale event count):
      // full rebuild as a brand-new member — stated in the confirm upfront.
      mode = 'full'
      updateProgress(`--re-add refused for ${label} (${readd.stderr.trim() || 'no reason given'}) — full rebuild`)
      log(`ahr.readd pool=${pool.name} band=${c.band} fallback=full-rebuild`)
      await execChecked(executor, MDADM, ['--zero-superblock', c.partPath])
      await execChecked(executor, MDADM, [c.array.dev, '--add', c.partPath])
    }

    // cr.38 (§4.3): the recovery is md's; the job only watches it. The wait
    // is the one for a rebuild onto a named slice (cr5.ra): md going idle is
    // not the slice rejoining, and right after the `--re-add` md can list it
    // `(S)` with no progress line yet (capture Q2).
    hooks?.release()
    await waitForReplaceDone(executor, {
      poolName: pool.name,
      label,
      kernelName: c.array.kernelName,
      oldPartKernel: null,
      newPartKernel: c.partKernel,
      incomingSeen: false,
      pollIntervalMs,
      updateProgress,
      log,
    })
    // The outcome is READ, never assumed from the wait's end.
    let read: ReaddBandRead
    try {
      const now = (await resolveAhrArrays(executor, pool.name, opts.mdadmConfPath)).get(c.band)
      read = now ? { code: 'read', md: now.md } : { code: 'unread', why: 'md no longer lists it as an array of the pool' }
    }
    catch (err) {
      read = { code: 'unread', why: err instanceof Error ? err.message : String(err) }
    }
    if (read.code === 'unread' || !mdMemberInSync(read.md, c.partKernel)) {
      log(`ahr.readd pool=${pool.name} band=${c.band} status=not-rejoined`)
      throw new Error(readdStoppedMessage({ diskId, label, slice: c.partKernel, later: candidates.at(-1) !== first }, read, results))
    }
    results.push({ band: c.band, mode })
  }

  // Every band md took back on its own while the job waited (cr.38): nothing
  // was re-added by this run, so there is nothing to announce. The notice
  // speaks of the bands this run read back whole, never of the pool.
  if (results.length === 0)
    return { bands: results }
  await pveNotify(
    executor,
    'info',
    `AHR: disk re-added (${pool.name})`,
    `Disk ${diskId} rejoined pool '${pool.name}': ${readdBandsSaid(results)}. When each band's rebuild ended, md listed every member of that band in sync.`,
  )
  return { bands: results }
}
