import type { AhrPool } from '@anas/shared'
import type { CommandExecutor, ExecResult } from '../executor/types.js'
import type { LvmLv, LvmPv } from '../parsers/lvm-report.js'
import type { DiskTree } from './ahr-expand-exec.js'
import { parseDiskByIdListing } from '../parsers/disk-by-id.js'
import { lvIsCacheTarget, parseLvsReport, parsePvsReport, PVS_ARGS } from '../parsers/lvm-report.js'
import {
  cacheLvName,
  cachePartitionLabel,
  cacheRecoveryNotification,
  isMdPvName,
  matchCachePartitionLabel,
  rotatingCacheAdvisory,
  SGDISK_LVM_TYPE,
  UNKNOWN_PV_NAME,
} from './ahr-cache-state.js'
import { ahrConfCacheUncheckedBody } from './ahr-conf-unreadable.js'
import { LVM_MIXED_BLOCK_ARGS, run } from './ahr-exec.js'
import { readDiskTree } from './ahr-expand-exec.js'
import { readPoolBandCount, requirePoolVg } from './ahr-identity.js'
import { isAhrMountReadOnly } from './ahr-topology.js'
import { mdadmFile } from './mdadm-conf-file.js'
import { mdadmConf } from './mdadm-conf-owner.js'
import { BLKID_FOUND, BLKID_NOTHING, blkidContentSignatures } from './partition-device.js'
import { pveNotify } from './pve-notify.js'
import { UDEVADM, UDEVADM_SETTLE_BUDGET_MS, udevSettleArgs } from './udev-settle.js'

/**
 * AHR read cache — the attach/detach executor (story ahrcache.1,
 * AHR-DESIGN §13, GitHub #63).
 *
 * Shape: the pool VG already carries the concatenation layer, so the cache
 * sits where LVM expects it — one GPT slice per cache disk → `pvcreate` →
 * `vgextend <pool>` → one linear `<pool>-cache` LV across those slices →
 * `lvconvert --type cache --cachevol … --cachemode writethrough`. The pool LV
 * keeps its name, its mapper path and its dm number across attach, failure and
 * detach (GT-18), so mounts, shares, LUNs and the fstab line are untouched.
 *
 * Linear, not mirrored, on purpose: a writethrough cache is never the only
 * copy of anything, so redundancy would buy nothing and cost half the flash.
 * For the same reason neither verb is confirm-gated — nothing holding data is
 * destroyed — and `--uncache` is safe to run unattended (dirty blocks are zero
 * by construction).
 *
 * Both verbs are §5.1 detect-then-delta sequences: every step first reads what
 * the system IS and performs only the remaining delta, so a re-run after an
 * interruption is a no-op for work already done, and a failed attach is undone
 * by the detach sequence, which is itself re-runnable.
 *
 * TWO mechanical facts from GT §18 the steps exist to honor:
 *  - `pvcreate` ABORTS non-interactively when the slice carries a stale foreign
 *    signature ("1 existing signature left on the device"), and `vgextend` then
 *    fails with a misleading "not found in Volume Group". Attach therefore
 *    `wipefs -a`s the slice first, exactly as `ahr-create` wipes a member disk.
 *  - detach must DELETE the partition (`sgdisk -d`), not merely `pvremove` +
 *    `wipefs` it: a partition with no filesystem is still a partition, and the
 *    disk keeps reading `other` in /v1/disks instead of `available` (GT-22).
 */

const SGDISK = '/usr/sbin/sgdisk'
const PARTX = '/usr/bin/partx'
const WIPEFS = '/usr/sbin/wipefs'
const REALPATH = '/usr/bin/realpath'
const LS = '/usr/bin/ls'
const PVCREATE = '/usr/sbin/pvcreate'
const PVREMOVE = '/usr/sbin/pvremove'
const PVS = '/usr/sbin/pvs'
const VGEXTEND = '/usr/sbin/vgextend'
const VGREDUCE = '/usr/sbin/vgreduce'
const LVCREATE = '/usr/sbin/lvcreate'
const LVREMOVE = '/usr/sbin/lvremove'
const LVCONVERT = '/usr/sbin/lvconvert'
const LVS = '/usr/sbin/lvs'
const LSBLK = '/usr/bin/lsblk'
const BLKID = '/usr/sbin/blkid'

/**
 * The lvm report flags these steps re-read LV state with. The topology
 * reader's LVS_ARGS carry the cache COLUMNS; here only names and attributes
 * are consulted, so the default columns suffice — and the same parser reads
 * both. Deliberately without `-a`: the hidden `_cvol`/`_corig` sub-LVs would
 * make "is there an orphan `<pool>-cache` LV" unanswerable.
 */
const LVS_STATE_ARGS = ['--reportformat', 'json', '--units', 'b', '--nosuffix']

/** lsblk args for the cache-slice sweep: the device tree with partition labels. */
export const AHR_CACHE_LSBLK_ARGS = ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL']

/** `/dev/sdd1` → `sdd1`: the kernel-name key the lsblk partition index uses. */
const DEV_PREFIX_RE = /^\/dev\//

/** The trailing partition number of a kernel device name (`sdd1` → 1). */
const PART_NUMBER_RE = /(\d+)$/

function byIdPath(diskId: string): string {
  return `/dev/disk/by-id/${diskId}`
}

// ---- Live slice discovery (detach + re-run detection) ----------------------

/** One cache slice of a pool, as it stands on disk right now. */
export interface CacheSlice {
  /** Whole-disk by-id. */
  diskId: string
  /** GPT partition number. */
  partNumber: number
  /** The slice's by-id device path. */
  path: string
  /** The slice's kernel device path, as lvm names it (`/dev/sdd1`). */
  kernelPath: string
  /** Slice ordinal encoded in the label (`<pool>-cache<n>`). */
  ordinal: number
}

/** The first line of a command's stderr, for an error message. */
function stderrHead(stderr: string): string {
  return stderr.trim().split('\n')[0]?.trim() ?? ''
}

/**
 * What a labelled cache slice that is NOT a PV of the pool's VG carries
 * (cr3 AHR-CORE-L11): `ours` — exit 0 with nothing but the partition's own
 * PART_ENTRY_* keys (the captured blank shape), or only an LVM PV label (the
 * leftover a died-and-returned cache device brings back, §13); `unreadable` —
 * any other exit (exit 2 included) or a probe that could not run; otherwise
 * the signature found, named for the operator (`TYPE=ext4`).
 */
async function leftoverSliceContent(executor: CommandExecutor, path: string): Promise<'ours' | 'unreadable' | string> {
  let probe: ExecResult
  try {
    probe = await executor.exec(BLKID, ['-p', path])
  }
  catch {
    return 'unreadable'
  }
  // Exit 2 is never "blank" on a PARTITION (cr3 review 4, `ahr-identity.ts`'s
  // rule): a readable blank slice answers exit 0 with its PART_ENTRY_* keys;
  // exit 2 with an error line is a device blkid could not open (the captured
  // `Permission denied` shape), and exit 2 in silence is a path that is gone.
  if (probe.exitCode !== BLKID_FOUND)
    return 'unreadable'
  const signatures = blkidContentSignatures(probe.stdout)
  const type = signatures.find(sig => sig.startsWith('TYPE='))
  if (signatures.length === 0 || type === 'TYPE=LVM2_member')
    return 'ours'
  return type ?? signatures[0]
}

/** `pvs` with the PV's own UUID — the identity LVM wrote into the device's label. */
export const CACHE_PV_IDENTITY_ARGS = ['--reportformat', 'json', '--units', 'b', '--nosuffix', '-o', 'pv_name,pv_uuid,vg_name']
/** The `UUID="..."` pair of `blkid -p` (never PTUUID or PART_ENTRY_UUID: `\b` before U). */
const BLKID_UUID_RE = /\bUUID="([^"]*)"/
/** The GPT partition NAME `blkid -p` reports beside the content keys. */
const PART_ENTRY_NAME_RE = /\bPART_ENTRY_NAME="([^"]*)"/
const UUID_DASHES_RE = /-/g

/** An LVM UUID compared as LVM means it: dashes and case are presentation. */
function lvmUuidKey(uuid: string): string {
  return uuid.replace(UUID_DASHES_RE, '').toLowerCase()
}

/**
 * The NAMED non-md PVs of the pool's VG that are not one of this pool's
 * labelled cache slices (cr3 review2 3) — by `blkid -p`'s PART_ENTRY_NAME.
 * A device that cannot be probed counts as not ours (it cannot be proven).
 */
export async function pvsNotOursInVg(executor: CommandExecutor, pool: string, inVg: LvmPv[]): Promise<string[]> {
  const out: string[] = []
  for (const pv of inVg.filter(p => p.name !== UNKNOWN_PV_NAME && !isMdPvName(p.name))) {
    let label: string | null = null
    try {
      const probe = await executor.exec(BLKID, ['-p', pv.name])
      label = probe.exitCode === BLKID_FOUND ? probe.stdout.match(PART_ENTRY_NAME_RE)?.[1] ?? null : null
    }
    catch {
      label = null
    }
    if (label === null || matchCachePartitionLabel(pool, label) === null)
      out.push(pv.name)
  }
  return out
}

/**
 * Is THE cache device of this pool still here (cr3, the cache-event door)?
 * Answered by IDENTITY, never by a GPT label: every non-md PV LVM records in
 * the pool's VG (the cache PVs) must still be a device whose LVM label
 * carries that PV's own UUID — `blkid -p` probes the label on the device
 * itself, bypassing every cache. A label sweep answered "a `<pool>-cache<n>`
 * slice exists somewhere": a stale slice left on an earlier cache disk (detach
 * keeps the slice) hid the loss of the live one, and the pool served EIO.
 *
 * Ground truth (PVE 9, LVM 2.03.31, loop devices — `fixtures/ahr/
 * pvs-uuid-missing-pv-row.json`, `blkid-p-lvm-pv.txt`): `pvs` exits 0 with a
 * missing PV listed as `[unknown]` beside its `pv_uuid`, and `blkid -p` on a
 * live PV prints `UUID=` in the same dashed form as `pv_uuid`.
 *
 *  - `missing`: an `[unknown]` PV while EVERY band already has its own named
 *    md PV — counted by `poolBandCount` (arrays seen OR pinned: a band absent
 *    from mdstat is still a band) — and every named non-md PV is this pool's
 *    labelled cache slice; or a labelled cache PV whose device now probes
 *    with no PV label or another PV's UUID;
 *  - `present`: every cache PV probes as itself;
 *  - `unknown`: anything else — pvs unreadable or timed out; the band count
 *    unknown (mdadm.conf unreadable); a band without its named md PV; any
 *    named non-md PV that is NOT one of this pool's labelled cache slices,
 *    or whose device is gone so its label cannot be read (cr3 review2 3, the
 *    coordinator's ruling: the unattended rungs act only on what ANAS made —
 *    the recovery runs `vgreduce --removemissing`, which would drop an
 *    operator's own missing PV record); a probe that could not SEE (exit 2
 *    with an error line, exit 8, any other exit, a throw or a timeout). Unknown
 *    runs nothing: this verdict drives an unattended `lvconvert --uncache`.
 */
export async function cacheDeviceVerdict(
  executor: CommandExecutor,
  pool: { name: string, bandCount: number | null },
  opts: { timeoutMs?: number } = {},
): Promise<{ verdict: 'present' | 'missing' | 'unknown', detail: string }> {
  const budget = opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : undefined
  let res: ExecResult
  try {
    res = await executor.exec(PVS, CACHE_PV_IDENTITY_ARGS, budget)
  }
  catch (err) {
    return { verdict: 'unknown', detail: `pvs could not be read (${err instanceof Error ? err.message : String(err)})` }
  }
  if (res.exitCode !== 0)
    return { verdict: 'unknown', detail: `pvs exited ${res.exitCode}${stderrHead(res.stderr) ? ` (${stderrHead(res.stderr)})` : ''}` }
  let rows: { pv_name?: string, pv_uuid?: string, vg_name?: string }[]
  try {
    const root = JSON.parse(res.stdout) as { report?: { pv?: typeof rows }[] }
    if (!Array.isArray(root.report))
      return { verdict: 'unknown', detail: 'pvs answered without a report' }
    rows = root.report.flatMap(section => section.pv ?? [])
  }
  catch {
    return { verdict: 'unknown', detail: 'pvs answered output that is not JSON' }
  }
  const inVg = rows.filter(r => r.vg_name === pool.name && typeof r.pv_name === 'string')
  const bandPvCount = inVg.filter(r => isMdPvName(r.pv_name!)).length

  // Every NAMED non-md PV is probed once: its GPT label (PART_ENTRY_NAME, from
  // the same `blkid -p` line) says whether ANAS made it a cache slice of this
  // pool, its LVM label whether it is still that PV. cr3 review2 3 (the
  // coordinator's ruling): the unattended rungs act ONLY on what ANAS made —
  // a PV ANAS did not label, or one whose device is gone so its label cannot
  // be read, makes the whole answer `unknown`.
  let cacheMissing: string | null = null
  let cachePvs = 0
  for (const pv of inVg.filter(r => r.pv_name !== UNKNOWN_PV_NAME && !isMdPvName(r.pv_name!))) {
    let probe: ExecResult
    try {
      probe = await executor.exec(BLKID, ['-p', pv.pv_name!], budget)
    }
    catch (err) {
      return { verdict: 'unknown', detail: `blkid -p ${pv.pv_name} could not be read (${err instanceof Error ? err.message : String(err)})` }
    }
    if (probe.exitCode === BLKID_NOTHING && probe.stdout.trim() === '' && probe.stderr.trim() === '')
      return { verdict: 'unknown', detail: `${pv.pv_name} is gone (blkid -p: exit 2, no output), so whether it was this pool's cache slice cannot be read` }
    if (probe.exitCode !== BLKID_FOUND)
      return { verdict: 'unknown', detail: `blkid -p ${pv.pv_name} could not see the device (exit ${probe.exitCode}${stderrHead(probe.stderr) ? `: ${stderrHead(probe.stderr)}` : ''})` }
    const label = probe.stdout.match(PART_ENTRY_NAME_RE)?.[1] ?? null
    if (label === null || matchCachePartitionLabel(pool.name, label) === null)
      return { verdict: 'unknown', detail: `volume group '${pool.name}' holds ${pv.pv_name}, which is not one of this pool's cache slices — the unattended recovery acts only on what ANAS made` }
    cachePvs++
    if (typeof pv.pv_uuid !== 'string' || pv.pv_uuid === '')
      return { verdict: 'unknown', detail: `pvs gave no UUID for ${pv.pv_name}` }
    const uuid = probe.stdout.match(BLKID_UUID_RE)?.[1]
    if (uuid === undefined || lvmUuidKey(uuid) !== lvmUuidKey(pv.pv_uuid))
      cacheMissing = `${pv.pv_name} no longer carries the cache PV ${pv.pv_uuid} (${uuid === undefined ? 'no PV label' : `it is ${uuid}`})`
  }
  if (inVg.some(r => r.pv_name === UNKNOWN_PV_NAME)) {
    // A missing row beside a cache slice that is still here is not the
    // cache's: an operator's PV that vanished, never ANAS's to drop.
    if (cachePvs > 0 && cacheMissing === null)
      return { verdict: 'unknown', detail: `a PV of '${pool.name}' reads [unknown] while its cache slice is present — the missing one is not the cache` }
    if (pool.bandCount === null)
      return { verdict: 'unknown', detail: `a PV of '${pool.name}' reads [unknown], and the pool's band count could not be read (mdadm.conf)` }
    return bandPvCount >= pool.bandCount
      ? { verdict: 'missing', detail: `a PV of '${pool.name}' reads [unknown] while every band has its own named md PV` }
      : { verdict: 'unknown', detail: `a PV of '${pool.name}' reads [unknown], and a band has no named md PV — it may be the band's, not the cache's` }
  }
  if (cacheMissing !== null)
    return { verdict: 'missing', detail: cacheMissing }
  if (cachePvs === 0)
    return { verdict: 'unknown', detail: `volume group '${pool.name}' records no cache PV` }
  return { verdict: 'present', detail: 'every cache PV probes as itself' }
}

/**
 * Every `<pool>-cache<n>` slice the host can currently see, ordinal ascending.
 * Read by LABEL rather than from LVM, because detach must still find a slice
 * after `pvremove` and `wipefs` have erased every trace LVM knew about — which
 * is exactly the state GT-22 caught leaving the disk permanently unusable.
 *
 * THROWS when the read itself fails — `lsblk` exits non-zero or prints
 * something that is not JSON, or the by-id listing cannot be read (every slice
 * is addressed by its by-id path, so without the listing no slice can be
 * named). An empty list is the answer ONLY when the host genuinely shows no
 * slice. The distinction matters because detach drives vgreduce, pvremove,
 * wipefs and sgdisk from this list: a failed read that answered `[]` made the
 * detach skip every cleanup step after `--uncache` and report success with
 * nothing released, leaving the cache PV in the VG as free extents a later
 * expansion would grow the pool onto.
 */
export async function findCacheSlices(executor: CommandExecutor, pool: string): Promise<CacheSlice[]> {
  const [lsblkRes, byIdRes] = await Promise.all([
    executor.exec(LSBLK, AHR_CACHE_LSBLK_ARGS),
    executor.exec(LS, ['-la', '/dev/disk/by-id/']),
  ])
  if (lsblkRes.exitCode !== 0) {
    throw new Error(
      `could not read the block-device tree to find the cache slices of '${pool}': lsblk exited ${lsblkRes.exitCode}`
      + `${stderrHead(lsblkRes.stderr) ? ` (${stderrHead(lsblkRes.stderr)})` : ''}`,
    )
  }
  if (byIdRes.exitCode !== 0) {
    throw new Error(
      `could not read /dev/disk/by-id to name the cache slices of '${pool}': ls exited ${byIdRes.exitCode}`
      + `${stderrHead(byIdRes.stderr) ? ` (${stderrHead(byIdRes.stderr)})` : ''}`,
    )
  }
  const byIdMap = parseDiskByIdListing(byIdRes.stdout)
  interface Node { name?: string, type?: string, partlabel?: string | null, children?: Node[] }
  let root: { blockdevices?: Node[] }
  try {
    root = JSON.parse(lsblkRes.stdout)
  }
  catch {
    throw new Error(
      `could not read the block-device tree to find the cache slices of '${pool}': lsblk printed output that is not JSON`
      + ` (${lsblkRes.stdout.trim().slice(0, 80) || 'empty'})`,
    )
  }
  const slices: CacheSlice[] = []
  for (const disk of root.blockdevices ?? []) {
    if (disk.type !== 'disk' || !disk.name)
      continue
    const diskId = byIdMap.get(disk.name)
    if (diskId === undefined)
      continue
    for (const child of disk.children ?? []) {
      if (child.type !== 'part' || !child.name || !child.partlabel)
        continue
      const ordinal = matchCachePartitionLabel(pool, child.partlabel)
      if (ordinal === null)
        continue
      const num = child.name.match(PART_NUMBER_RE)
      if (!num)
        continue
      const partNumber = Number.parseInt(num[1], 10)
      slices.push({
        diskId,
        partNumber,
        path: `${byIdPath(diskId)}-part${partNumber}`,
        kernelPath: `/dev/${child.name}`,
        ordinal,
      })
    }
  }
  slices.sort((a, b) => a.ordinal - b.ordinal)
  return slices
}

// ---- Shared state reads -----------------------------------------------------

/**
 * Bytes of the PVs that sit on this pool's own cache slices — the cache's
 * size, scoped to what ANAS labelled. "Every non-md PV in the VG" would count a
 * PV an operator added by hand as cache flash.
 */
function cachePvBytes(pvs: LvmPv[], pool: string, sliceDevices: Set<string>): number | null {
  let total: number | null = 0
  for (const pv of pvs.filter(p => p.vgName === pool && sliceDevices.has(p.name))) {
    // One unread size makes the total unknown (cr4) — never a short one.
    if (pv.sizeBytes === null)
      total = null
    else if (total !== null)
      total += pv.sizeBytes
  }
  return total
}

/** Every LV of the pool VG as `lvs` reports it right now. */
async function readVgLvs(executor: CommandExecutor, pool: string): Promise<LvmLv[]> {
  const res = await executor.exec(LVS, LVS_STATE_ARGS)
  if (res.exitCode !== 0)
    throw new Error(`could not read LVM logical volumes: ${res.stderr.trim() || `lvs exited ${res.exitCode}`}`)
  return parseLvsReport(res.stdout).filter(l => l.vgName === pool)
}

/**
 * Every PV `pvs` reports right now. Fail-open would be WRONG here: each step
 * decides its delta from this read, and an empty list reads as "nothing is
 * done yet", which would re-run work that is already complete.
 */
async function readPvs(executor: CommandExecutor): Promise<LvmPv[]> {
  const res = await executor.exec(PVS, PVS_ARGS)
  if (res.exitCode !== 0)
    throw new Error(`could not read LVM physical volumes: ${res.stderr.trim() || `pvs exited ${res.exitCode}`}`)
  return parsePvsReport(res.stdout)
}

// ---- cache-attach -----------------------------------------------------------

/** Structured log sink (default stdout → journald, §7.1). */
export interface CacheOptions {
  log?: (line: string) => void
  /** The server's resolved mdadm.conf path — the band-count read asks the same file. */
  mdadmConfPath?: string
  /**
   * Test seam for the cr.50 detach heal: the wait between `partx -d`
   * attempts. Defaults to `PARTITION_GONE_INTERVAL_MS`.
   */
  partxRetryIntervalMs?: number
}

export interface CacheAttachInput {
  pool: AhrPool
  /** Cache disks by-id, in the order the operator picked them. */
  diskIds: string[]
  /**
   * The rotating disks among them, by-id. A rotating cache is LEGAL — this
   * carries the ONE advisory sentence, not an argument (no babysitting).
   */
  rotationalIds?: string[]
}

export interface CacheAttachResult {
  pool: string
  devices: string[]
  /** The cache PVs' total; null when a PV size could not be read (cr4). */
  sizeBytes: number | null
  /** Rides out as the job result's `warnings` — the established advisory home. */
  warnings?: string[]
}

/**
 * Attach a writethrough read cache to an existing pool (§13).
 *
 * Per disk: GPT slice by by-id (label `<pool>-cache<n>`, type 8E00) →
 * `udevadm settle` → `wipefs -a` the slice → `pvcreate` → `vgextend`. Then one
 * linear `<pool>-cache` LV across the cache PVs only, and finally the
 * `lvconvert --type cache` that puts it in front of `<pool>-vol`.
 *
 * `sgdisk` + `udevadm settle` is the CREATE path's pair and it is the right one
 * here (GT-21): a cache disk is idle by definition at attach time — nothing
 * holds it, so the kernel's whole-table re-read succeeds and the slice
 * publishes at once. The expansion path's `partx -a` dance answers a holders
 * problem this path does not have.
 */
export async function attachAhrCache(
  executor: CommandExecutor,
  input: CacheAttachInput,
  updateProgress: (message: string) => void,
  opts: CacheOptions = {},
): Promise<CacheAttachResult> {
  const { pool, diskIds } = input
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`))
  const lvName = pool.lv.name
  const cacheLv = cacheLvName(pool.name)

  // --- Completion is detected FIRST, before any per-step delta -------------
  // Once `lvconvert` has run, the cache volume becomes the HIDDEN
  // `[<pool>-cache_cvol]`, which `lvs` without `-a` does not list — so the
  // "does the cache volume exist yet" test below would answer no on a fully
  // cached pool and re-issue `lvcreate`. The pool LV's own attribute is the
  // honest completion marker, and it is the first thing read.
  const already = (await readVgLvs(executor, pool.name)).find(l => l.name === lvName)
  if (already && lvIsCacheTarget(already.attr)) {
    updateProgress(`Pool '${pool.name}' already has a read cache`)
    const slices = await findCacheSlices(executor, pool.name)
    const sizeBytes = cachePvBytes(await readPvs(executor), pool.name, new Set(slices.flatMap(s => [s.kernelPath, s.path])))
    // The pool's OWN cache devices, not the ones this request asked for: the
    // cache that is already there may be built on other disks entirely (the
    // route's 409 catches that from the topology read, but a job that reaches
    // here has raced past it), and echoing the request would report the
    // operator's untouched disks as the cache.
    const devices = pool.cache && pool.cache.devices.length > 0 ? pool.cache.devices : diskIds
    return { pool: pool.name, devices, sizeBytes }
  }

  try {
    // --- Per disk: slice → wipe → pvcreate → vgextend ----------------------
    const slicePaths: string[] = []
    const sliceDevices = new Set<string>()
    for (const [i, diskId] of diskIds.entries()) {
      const slice = await ensureCachePv(executor, { pool: pool.name, diskId, ordinal: i + 1, updateProgress, log })
      slicePaths.push(slice.path)
      sliceDevices.add(slice.path).add(slice.kernelPath)
    }

    // --- The cache LV: linear across the cache PVs ONLY ---------------------
    // `-l 100%PVS` with the PVs named (GT-18's exact, proven form): it takes
    // all free extents of THOSE PVs and nothing else, so the cache can never
    // land on a band array. `lvconvert` then splits it into cdata + cmeta.
    if (!(await readVgLvs(executor, pool.name)).some(l => l.name === cacheLv)) {
      updateProgress(`Creating the cache volume '${cacheLv}' (${slicePaths.length} slice${slicePaths.length === 1 ? '' : 's'})`)
      await run(executor, LVCREATE, [...LVM_MIXED_BLOCK_ARGS, '-y', '-n', cacheLv, '-l', '100%PVS', pool.name, ...slicePaths])
      log(`ahr.cache pool=${pool.name} lv=${cacheLv} status=created`)
    }

    // --- Put it in front of the pool volume ---------------------------------
    // `-y` is load-bearing: lvconvert prompts otherwise and a job has no tty
    // (GT-18). Writethrough always — the mode is a parameter nowhere in this
    // product (EPICS §2: writeback and --type writecache are not exposed).
    const poolLv = (await readVgLvs(executor, pool.name)).find(l => l.name === lvName)
    if (!poolLv)
      throw new Error(`logical volume '${pool.name}/${lvName}' not found — refusing to attach a cache to a pool whose volume is missing`)
    if (!lvIsCacheTarget(poolLv.attr)) {
      updateProgress(`Attaching the cache to ${pool.name}/${lvName} (writethrough)`)
      await run(executor, LVCONVERT, [
        ...LVM_MIXED_BLOCK_ARGS,
        '-y',
        '--type',
        'cache',
        '--cachevol',
        cacheLv,
        '--cachemode',
        'writethrough',
        `${pool.name}/${lvName}`,
      ])
      log(`ahr.cache pool=${pool.name} disks=${diskIds.join(',')} status=attached mode=writethrough`)
    }

    const sizeBytes = cachePvBytes(await readPvs(executor), pool.name, sliceDevices)
    const warnings = input.rotationalIds && input.rotationalIds.length > 0
      ? [rotatingCacheAdvisory(input.rotationalIds)]
      : undefined
    return { pool: pool.name, devices: diskIds, sizeBytes, ...(warnings ? { warnings } : {}) }
  }
  catch (err) {
    // Roll back what this attempt put on the disks (issue #11's rule: an
    // operation that could only have been half-done by THIS run cleans up
    // after itself, so the pool is left uncached and the disks clean rather
    // than half-consumed — a stray cache PV would sit in the VG as free
    // extents a later expansion would try to grow the pool onto).
    //
    // Best-effort but NOT silent: the step's own error is the one the operator
    // needs and a rollback failure must never replace it, so the cause is what
    // is re-thrown — and the rollback's own failure goes to the journal, named
    // by pool and step. Swallowing it outright left a half-attached cache
    // (a stray PV in the VG, a slice on the disk) with nothing anywhere saying
    // the cleanup had not worked.
    updateProgress('Attach failed — removing what this attempt created')
    await detachAhrCache(executor, { pool }, () => {}, opts).catch((rbErr: unknown) => {
      const message = rbErr instanceof Error ? rbErr.message : String(rbErr)
      log(`ahr.cache pool=${pool.name} step=rollback status=failed error=${message}`)
      updateProgress(`The cleanup ALSO failed: ${message} — detach the cache to finish it`)
    })
    throw err
  }
}

/**
 * One cache disk, from bare metal to a PV of the pool VG; returns the slice's
 * by-id path and the kernel path lvm names it by. Each of the three acts
 * detects its own completion, so this is re-runnable at any point.
 */
async function ensureCachePv(
  executor: CommandExecutor,
  ctx: {
    pool: string
    diskId: string
    ordinal: number
    updateProgress: (message: string) => void
    log: (line: string) => void
  },
): Promise<{ path: string, kernelPath: string }> {
  const { pool, diskId, ordinal, updateProgress, log } = ctx
  const label = cachePartitionLabel(pool, ordinal)
  const dev = byIdPath(diskId)

  // 1. The slice. Detected by LABEL — the disk's own record of what it is for.
  let tree = await readDiskTree(executor, dev)
  if (!tree)
    throw new Error(`cache disk '${diskId}' is not attached (no /dev/disk/by-id entry) — nothing to partition`)
  let slice = tree.parts.find(p => p.partlabel === label)
  if (!slice) {
    if (tree.parts.length > 0) {
      throw new Error(
        `disk '${diskId}' already carries ${tree.parts.length} partition${tree.parts.length === 1 ? '' : 's'} `
        + `and none is a '${label}' cache slice — refusing to partition a disk that is not empty`,
      )
    }
    updateProgress(`Creating the cache slice on ${diskId}`)
    // Whole disk, 1 MiB to the last usable sector (GT-4's start, the create
    // path's end clamp). ONE slice per cache disk, deliberately: a second slice
    // on an already-attached cache disk would be a partition on a HELD disk,
    // which needs the expansion path's partx-then-verify (GT-21).
    await run(executor, SGDISK, ['-n', '1:1M:0', '-t', `1:${SGDISK_LVM_TYPE}`, '-c', `1:${label}`, dev])
    // The kernel node appears at once on an idle disk; the by-id symlink and
    // the PARTLABEL need the settle (GT-21).
    await run(executor, UDEVADM, udevSettleArgs(), { timeoutMs: UDEVADM_SETTLE_BUDGET_MS })
    tree = await readDiskTree(executor, dev)
    slice = tree?.parts.find(p => p.partlabel === label)
    log(`ahr.cache pool=${pool} disk=${diskId} slice=${label} status=created`)
  }
  if (!slice || slice.number === null) {
    throw new Error(
      `the cache slice '${label}' was written to the GPT of '${diskId}' but never appeared as a device — `
      + `check \`dmesg\`; the slice exists on disk, so re-running the attach is safe`,
    )
  }
  const slicePath = `${dev}-part${slice.number}`
  // VERIFY the by-id form every later step addresses it by — the step that
  // creates a thing is the step that proves it (§5.1, issue #12).
  const resolved = await executor.exec(REALPATH, [slicePath])
  if (resolved.exitCode !== 0)
    throw new Error(`the cache slice device '${slicePath}' did not appear — udev has not published the partition`)
  const kernelPath = resolved.stdout.trim()

  const pv = (await readPvs(executor)).find(p => p.name === slicePath || p.name === kernelPath)

  // 2. The PV. `wipefs -a` FIRST: a recycled disk's stale signature makes
  //    `pvcreate` abort non-interactively, and `vgextend` then fails with a
  //    misleading "not found in Volume Group" (GT-18).
  if (!pv) {
    updateProgress(`Preparing ${diskId} as a cache physical volume`)
    await run(executor, WIPEFS, ['-a', slicePath])
    await run(executor, PVCREATE, [...LVM_MIXED_BLOCK_ARGS, slicePath])
    log(`ahr.cache pool=${pool} disk=${diskId} pv=${slicePath} status=created`)
  }

  // 3. Into the VG.
  if (pv?.vgName !== pool) {
    updateProgress(`Adding ${diskId} to volume group '${pool}'`)
    await run(executor, VGEXTEND, [...LVM_MIXED_BLOCK_ARGS, pool, slicePath])
    log(`ahr.cache pool=${pool} disk=${diskId} status=vg-extended`)
  }
  return { path: slicePath, kernelPath }
}

// ---- cache-detach -----------------------------------------------------------

/** The pool's band arrays as the LVM gates match them (`/dev/<kernel>` or `/dev/md/<pool>-r<N>`). */
function poolBandArrays(pool: AhrPool): Array<{ pool: string, band: number, kernelName?: string }> {
  return pool.arrays.map(a => ({ pool: pool.name, band: a.band, kernelName: a.kernelName }))
}

/**
 * `lvconvert --uncache <vg>/<lv>` — the ONE command that releases a dm-cache,
 * in the ONE place that knows how to spell it.
 *
 * Detach is not its only caller: DESTROY must run it before `lvremove`,
 * because a cached pool's LV is a dm-cache TARGET and `lvremove` refuses one,
 * which left the pool half-destroyed (unmounted, fstab line gone, VG/LV and
 * arrays intact). A second copy of the argv there would be a copy that drifts.
 *
 * Live and unconditional by design (GT-20): it needs no `--force`, no unmount
 * and under a third of a second, and it works with the cache device ABSENT —
 * writethrough guarantees there is nothing to flush.
 */
export async function uncacheAhrLv(executor: CommandExecutor, vg: string, lvName: string): Promise<void> {
  await run(executor, LVCONVERT, [...LVM_MIXED_BLOCK_ARGS, '-y', '--uncache', `${vg}/${lvName}`])
}

/**
 * `vgreduce --removemissing <vg>` — with a first-pass count, and LVM's own
 * refusal behind it.
 *
 * `--removemissing` drops EVERY absent PV, not the one we mean. A stopped band
 * md array reads `[unknown]` in `pvs` exactly as a dead cache device does
 * (GT-19), so this test refuses when a band's named PV is missing while its
 * array is listed. Be honest about its reach: `pool.arrays` comes from
 * `/proc/mdstat`, so an array that is STOPPED is in neither count — this test
 * cannot see that shape. The real protection there is LVM's own: plain
 * `--removemissing` (never `--force`) refuses while a missing PV still carries
 * extents of a listed LV, and succeeds only once no LV needs it (proven on
 * real LVM, wave1b R2).
 *
 * Extracted because detach is no longer its only caller — the udev auto-uncache
 * rung and the boot rung (slice 2) run the same drop, and a second copy of this
 * guard is a copy that can be forgotten in exactly the case it exists for.
 *
 * Throws with the operator's next move; never runs `vgreduce` on a doubt.
 */
export async function dropMissingCachePv(
  executor: CommandExecutor,
  ctx: {
    pool: AhrPool
    /** The PVs `pvs` reports in this pool's VG, already filtered. */
    inVg: LvmPv[]
    updateProgress: (message: string) => void
    log: (line: string) => void
    mdadmConfPath?: string
  },
): Promise<void> {
  const { pool, inVg, updateProgress, log } = ctx
  const missing = inVg.filter(p => p.name === UNKNOWN_PV_NAME)
  if (missing.length === 0)
    return
  const bandPvCount = inVg.filter(p => isMdPvName(p.name)).length
  // cr3 review2 2: the bands the pins name count too (a band absent from
  // mdstat is still a band); an unreadable conf is a doubt — no vgreduce.
  const bandCount = await readPoolBandCount(pool.name, pool.arrays.length, ctx.mdadmConfPath)
  if (bandCount === null) {
    throw new Error(
      `the pool's band count could not be read (mdadm.conf), so a missing physical volume of '${pool.name}' cannot be told from a stopped band's — `
      + `'vgreduce --removemissing' was not run. Check mdadm.conf, then detach the cache`,
    )
  }
  if (bandPvCount < bandCount) {
    throw new Error(
      `volume group '${pool.name}' is missing ${missing.length} physical volume${missing.length === 1 ? '' : 's'} `
      + `while only ${bandPvCount} of ${bandCount} band arrays are present — a stopped band array is indistinguishable `
      + `from a failed cache device here, and 'vgreduce --removemissing' would drop the band's physical volume with the cache's. `
      + `Bring the band arrays up first (see the Hybrid RAID view), then detach the cache`,
    )
  }
  updateProgress(`Dropping the missing cache device from volume group '${pool.name}'`)
  await run(executor, VGREDUCE, [...LVM_MIXED_BLOCK_ARGS, '--removemissing', pool.name])
  log(`ahr.cache pool=${pool.name} status=vg-reduced-missing`)
}

export interface CacheDetachResult {
  pool: string
  /** The disks handed back to the inventory (their slices are gone). */
  released: string[]
}

/**
 * Bounded wait of the cr.50 detach heal — the same shape as the expansion's
 * appear-wait (ahr-expand-exec.ts `waitForPartitions`): the holders that make
 * the kernel refuse a table re-read (udev's blkid/pvscan reacting to the
 * wipefs change event, a pvestatd poll, a disk hot-added seconds earlier) are
 * all brief, so this absorbs their lag, not a real refusal.
 */
const PARTITION_GONE_ATTEMPTS = 10
const PARTITION_GONE_INTERVAL_MS = 200

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * What the kernel says about partition `number` of a disk: `gone` only when a
 * READ tree does not list it. A null tree (the per-disk lsblk failed or was
 * unparsable — exactly what a udev storm around a hot-add produces) is
 * `unreadable`, never `gone`: a read that could not see cannot assert the
 * slice is gone (the cr.50 review's reproduced defect). The device-gone
 * recovery (GT-20) never reaches this check — findCacheSlices finds no slice
 * on an absent device — so null here is not that case.
 */
type KernelVerdict = 'gone' | 'listed' | 'unreadable'
function kernelVerdict(tree: DiskTree | null, number: number): KernelVerdict {
  if (tree === null)
    return 'unreadable'
  return tree.parts.some(p => p.number === number) ? 'listed' : 'gone'
}

/**
 * Heal the cr.50 race: `sgdisk -d` deletes the slice from the GPT and asks
 * the kernel for a whole-table re-read (BLKRRPART) — but when anything holds
 * the disk at that instant the kernel REFUSES, and sgdisk still exits 0. The
 * partition stays in the kernel, /v1/disks reads the disk `other` for ever,
 * and nothing says why (node-proven 2026-10-16: shape-1 detach logged
 * `status=released` with no kernel re-read line).
 *
 * `partx -d` deletes the ONE partition through BLKPG, which needs no
 * exclusive re-read and works on a held disk — the delete twin of the
 * reasoning in the expansion's `partx -a` (ahr-expand-exec.ts). A non-zero
 * partx while a holder still has the partition node open means "try again on
 * the next attempt", never failure: the verdict comes from the tree re-read,
 * not the exit code. Done once a READ tree stops listing it; an unreadable
 * tree is another attempt, never "gone". Returns the last verdict and the
 * last non-zero partx's stderr, so a failure can say what partx itself said.
 */
async function waitForPartitionGone(
  executor: CommandExecutor,
  dev: string,
  kernelDev: string,
  number: number,
  intervalMs: number,
): Promise<{ verdict: KernelVerdict, lastPartxError: string }> {
  let verdict: KernelVerdict = 'listed'
  let lastPartxError = ''
  for (let attempt = 0; attempt < PARTITION_GONE_ATTEMPTS; attempt++) {
    if (attempt > 0)
      await sleep(intervalMs)
    const partx = await executor.exec(PARTX, ['-d', String(number), kernelDev])
    if (partx.exitCode !== 0)
      lastPartxError = stderrHead(partx.stderr) || `partx exited ${partx.exitCode}`
    await run(executor, UDEVADM, udevSettleArgs(), { timeoutMs: UDEVADM_SETTLE_BUDGET_MS })
    verdict = kernelVerdict(await readDiskTree(executor, dev), number)
    if (verdict === 'gone')
      break
  }
  return { verdict, lastPartxError }
}

/**
 * Detach the read cache (§13) — also the RECOVERY path when the cache device
 * has failed, which is why every step tolerates the device being absent:
 *
 *   `lvconvert --uncache` → `lvremove` any orphan cache volume
 *     → `vgreduce` (or `--removemissing`) → `pvremove` → `wipefs -a`
 *     → `sgdisk -d`
 *
 * `--uncache` is live and needs no force, no unmount and under a third of a
 * second, with the device present OR gone (GT-20): writethrough guarantees
 * there is nothing to flush, so there is no dirty-data path to lose. Read
 * service resumes on the very next I/O.
 *
 * It ENDS at deleting the partition, not at wiping it: a wiped partition is
 * still a partition, and /v1/disks reports the disk `other` — never
 * `available` — until the slice is removed from the GPT (GT-22). `sgdisk -d`
 * exiting 0 is not yet that proof (cr.50): the step settles, asks the kernel,
 * and heals a refused re-read with `partx -d` — see `waitForPartitionGone`.
 *
 * The VG verbs (uncache, the orphan lvremove, vgreduce) run only after
 * `requirePoolVg` (cr.22) proves the VG named like the pool is the pool's: the
 * slice guards decide which PARTITIONS are ours, and say nothing about whose
 * VG `<pool>/<lv>` is.
 */
export async function detachAhrCache(
  executor: CommandExecutor,
  input: { pool: AhrPool },
  updateProgress: (message: string) => void,
  opts: CacheOptions = {},
): Promise<CacheDetachResult> {
  const { pool } = input
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`))
  const lvName = pool.lv.name
  const cacheLv = cacheLvName(pool.name)

  // The on-disk truth about which disks are OURS, read FIRST — before any
  // mutation: a `<pool>-cache<n>` GPT label is the only thing that says a disk
  // carries this pool's cache, and it survives `pvremove` and `wipefs`
  // (GT-22). Every step after the uncache is driven from this list, so an
  // unreadable one must stop the detach here (findCacheSlices throws), with
  // nothing yet changed — not after the uncache, where "no slices" would have
  // skipped every cleanup step and reported success.
  //
  // A label is a NAME, though, and names are not identity (story ident.3,
  // identity audit #4): a `<pool>-cache<n>` slice that LVM counts in ANOTHER
  // volume group is that VG's — a pool of the same name moved in from another
  // node — and detach never touches it. What detach acts on is a slice that is
  // a PV of THIS pool's VG, or a slice that is a PV of no VG at all: the
  // leftover a died-and-returned cache device carries back (§13), which only
  // a partition delete reaches, never a whole-disk zap.
  const pvsBefore = await readPvs(executor)
  const labelled = await findCacheSlices(executor, pool.name)
  const slices: CacheSlice[] = []
  for (const slice of labelled) {
    const pv = pvsBefore.find(p => p.name === slice.kernelPath || p.name === slice.path)
    if (pv && pv.vgName !== null && pv.vgName !== pool.name) {
      updateProgress(`Leaving ${slice.diskId} alone: its '${pool.name}-cache${slice.ordinal}' slice belongs to volume group '${pv.vgName}', not this pool`)
      log(`ahr.cache pool=${pool.name} disk=${slice.diskId} status=skipped reason=pv-of-vg-${pv.vgName}`)
      continue
    }
    // cr3 AHR-CORE-L11: a labelled slice that is NOT a PV of this VG was
    // wiped and deleted on its label alone. The label is a name; the content
    // decides. A leftover of this pool's cache carries nothing or a stale LVM
    // PV label — anything else (a filesystem, an md member, another
    // signature) is someone's data on a slice that happens to wear the name,
    // and a probe that could not be made is no licence either.
    if (!pv || pv.vgName !== pool.name) {
      const content = await leftoverSliceContent(executor, slice.path)
      if (content !== 'ours') {
        const why = content === 'unreadable'
          ? 'its content could not be probed (blkid)'
          : `it carries ${content}, not a leftover of this pool's cache`
        updateProgress(`Leaving ${slice.diskId} alone: its '${pool.name}-cache${slice.ordinal}' slice is not in volume group '${pool.name}' and ${why}`)
        log(`ahr.cache pool=${pool.name} disk=${slice.diskId} status=skipped reason=leftover-content-${content === 'unreadable' ? 'unreadable' : 'foreign'}`)
        continue
      }
    }
    slices.push(slice)
  }
  const sliceDevices = new Set(slices.flatMap(s => [s.kernelPath, s.path]))

  // THE VG IS THE POOL'S, ON THE DISKS (cr.22, code review H6 finding 3) —
  // before the uncache, the orphan lvremove and the vgreduce act on the VG
  // named like the pool. The slice guards above protect PARTITIONS; they say
  // nothing about the VG, and `lvconvert --uncache <pool>/<lv>` on a VG that
  // only shares the pool's name would strip someone else's cache. The anchor:
  // a named PV of the VG that is one of the pool's band arrays or one of its
  // labelled cache slices. A foreign PV beside that anchor is left alone, as
  // detach always has.
  await requirePoolVg(executor, pool.name, {
    arrays: poolBandArrays(pool),
    partsByKernel: new Map(labelled.map(s => [s.kernelPath.replace(DEV_PREFIX_RE, ''), { partlabel: cachePartitionLabel(pool.name, s.ordinal) }])),
  })

  // 1. Uncache — drops the cache volume and restores direct service.
  const lvs = await readVgLvs(executor, pool.name)
  const poolLv = lvs.find(l => l.name === lvName)
  if (poolLv && lvIsCacheTarget(poolLv.attr)) {
    updateProgress(`Removing the cache from ${pool.name}/${lvName}`)
    await uncacheAhrLv(executor, pool.name, lvName)
    log(`ahr.cache pool=${pool.name} status=uncached`)
  }
  // 1b. An ORPHAN `<pool>-cache` volume — an attach that died between
  //     `lvcreate` and `lvconvert`. It is visible only while it is NOT in front
  //     of the pool volume (a live one is the hidden `_cvol`), so this branch
  //     can only ever see the half-done case, and `vgreduce` below cannot
  //     proceed while it holds the cache PV.
  if (!lvIsCacheTarget(poolLv?.attr ?? '') && lvs.some(l => l.name === cacheLv)) {
    updateProgress(`Removing the unattached cache volume '${cacheLv}'`)
    await run(executor, LVREMOVE, [...LVM_MIXED_BLOCK_ARGS, '-f', `${pool.name}/${cacheLv}`])
    log(`ahr.cache pool=${pool.name} lv=${cacheLv} status=orphan-removed`)
  }

  // 2. The cache PVs leave the VG. A PV whose device is GONE cannot be named,
  //    so `--removemissing` is the only form that reaches it (GT-20); it
  //    rewrites a consistent VG and drops the ghost.
  const inVg = (await readPvs(executor)).filter(p => p.vgName === pool.name)
  const missing = inVg.filter(p => p.name === UNKNOWN_PV_NAME)
  // ONLY the PVs sitting on a disk that carries one of OUR slices. The old
  // test — "in the VG and not an md device" — ejected every non-md PV there,
  // including one an operator had added to the VG by hand, which detach has no
  // business touching (guest philosophy: we own what we labelled, nothing else).
  const namedCache = inVg.filter(p => sliceDevices.has(p.name))
  if (missing.length > 0)
    await dropMissingCachePv(executor, { pool, inVg, updateProgress, log, ...(opts.mdadmConfPath !== undefined ? { mdadmConfPath: opts.mdadmConfPath } : {}) })
  if (namedCache.length > 0) {
    updateProgress(`Removing ${namedCache.length} cache device${namedCache.length === 1 ? '' : 's'} from volume group '${pool.name}'`)
    await run(executor, VGREDUCE, [...LVM_MIXED_BLOCK_ARGS, pool.name, ...namedCache.map(p => p.name)])
    log(`ahr.cache pool=${pool.name} status=vg-reduced`)
  }

  // 3–5. Per slice: drop the PV label, wipe, and DELETE the partition. Driven
  //      by the on-disk labels, so a slice LVM has already forgotten is still
  //      found and still handed back.
  const remaining = slices.length > 0 ? await readPvs(executor) : []
  const released: string[] = []
  for (const slice of slices) {
    if (remaining.some(p => p.name === slice.kernelPath || p.name === slice.path)) {
      updateProgress(`Removing the physical-volume label from ${slice.diskId}`)
      await run(executor, PVREMOVE, [...LVM_MIXED_BLOCK_ARGS, '-y', slice.path])
    }
    updateProgress(`Wiping the cache slice on ${slice.diskId}`)
    await run(executor, WIPEFS, ['-a', slice.path])
    // THE step that hands the disk back. Without it /v1/disks keeps reporting
    // the disk `other` for ever and it can never be picked again (GT-22).
    updateProgress(`Deleting the cache slice from ${slice.diskId}`)
    await run(executor, SGDISK, ['-d', String(slice.partNumber), byIdPath(slice.diskId)])
    // cr.50: sgdisk's exit code does NOT mean the kernel adopted the new
    // table — a holder at the instant of its BLKRRPART makes the kernel
    // refuse and sgdisk still exits 0 (see waitForPartitionGone). Settle,
    // then ASK the kernel: released only once it says the slice is gone.
    await run(executor, UDEVADM, udevSettleArgs(), { timeoutMs: UDEVADM_SETTLE_BUDGET_MS })
    const tree = await readDiskTree(executor, byIdPath(slice.diskId))
    const first = kernelVerdict(tree, slice.partNumber)
    if (first !== 'gone') {
      if (first === 'listed')
        updateProgress(`The kernel kept the old partition table of ${slice.diskId} (something held the disk); removing the slice directly`)
      else
        updateProgress(`The kernel's partition table of ${slice.diskId} could not be read after the delete; asking again and removing the slice directly`)
      log(`ahr.cache pool=${pool.name} disk=${slice.diskId} slice=${slice.partNumber} status=${first === 'listed' ? 'kernel-table-kept' : 'kernel-table-unreadable'}`)
      // The kernel name the direct removal addresses: from the tree when it
      // was read, else resolved from the by-id link (an unreadable tree has
      // no name to offer). Neither known → the disk cannot be asked at all.
      let kernelName = tree?.kernel ?? ''
      if (kernelName === '') {
        const resolved = await executor.exec(REALPATH, [byIdPath(slice.diskId)])
        kernelName = resolved.exitCode === 0 ? resolved.stdout.trim().replace(DEV_PREFIX_RE, '') : ''
      }
      if (kernelName === '') {
        throw new Error(
          `\`${slice.diskId}\`'s cache slice ${slice.partNumber} was deleted from the GPT but the disk could not be read afterwards `
          + `(neither lsblk nor realpath answered), so the detach cannot say whether the kernel still lists the slice. `
          + `Check \`lsblk /dev/disk/by-id/${slice.diskId}\`; the slice is already gone on disk, so re-running Detach is safe`,
        )
      }
      const { verdict, lastPartxError } = await waitForPartitionGone(
        executor,
        byIdPath(slice.diskId),
        `/dev/${kernelName}`,
        slice.partNumber,
        opts.partxRetryIntervalMs ?? PARTITION_GONE_INTERVAL_MS,
      )
      if (verdict !== 'gone') {
        const partxNote = lastPartxError ? ` (last partx answer: ${lastPartxError})` : ''
        throw new Error(verdict === 'listed'
          ? `\`${slice.diskId}\`'s cache slice ${slice.partNumber} was deleted from the GPT but the kernel still lists it — `
          + `something holds the disk, so neither a table re-read nor a direct removal went through${partxNote}. `
          + `Run \`partx -d ${slice.partNumber} /dev/${kernelName}\` (or \`blockdev --rereadpt /dev/${kernelName}\`) once the holder is gone; `
          + `the slice is already gone on disk, so re-running Detach is safe`
          : `\`${slice.diskId}\`'s cache slice ${slice.partNumber} was deleted from the GPT but the kernel's partition table could not be read `
            + `afterwards${partxNote}, so the detach cannot say whether the slice is gone. `
            + `Check \`lsblk /dev/${kernelName}\` and run \`partx -d ${slice.partNumber} /dev/${kernelName}\` if it still lists the slice; `
            + `the slice is already gone on disk, so re-running Detach is safe`)
      }
    }
    released.push(slice.diskId)
    log(`ahr.cache pool=${pool.name} disk=${slice.diskId} slice=${slice.partNumber} status=released`)
  }
  if (slices.length > 0)
    await run(executor, UDEVADM, udevSettleArgs(), { timeoutMs: UDEVADM_SETTLE_BUDGET_MS })

  return { pool: pool.name, released: [...new Set(released)] }
}

// ---- The automatic recovery (slice 2) ---------------------------------------

/**
 * The VG names whose pool LV is a dm-cache TARGET right now — ONE `lvs` call.
 *
 * The boot rung's cheap pre-check. A full `readAhrPools()` is a dozen commands
 * (mdstat, a `mdadm --detail` per array, two lsblk trees, the by-id listing,
 * vgs/lvs/pvs, findmnt, a btrfs usage read per pool), and the overwhelming
 * majority of daemon starts have no cache on the node at all, let alone a
 * broken one. This answers "is there anything here that could possibly need the
 * cache rung?" for the price of one command, and the expensive read happens
 * only when the answer is yes.
 *
 * Fail-open with an EMPTY list, deliberately (cr.61r: said so, not closed).
 * An unreadable `lvs` at daemon start is not evidence of a failed cache, and
 * the rung this gates is a repair, not an alarm: the honest consequence is
 * that the boot rung does not run for this start and NOTHING warns — the retry
 * doors are the udev event on the next device change and the next daemon
 * start. The strict alternative (warn when `lvs` fails) does not fit the
 * warning the scan has: `notifyCacheUnchecked` is per-VG and names the VG that
 * carries a cache, and an unreadable `lvs` cannot name any VG — closing this
 * door open would mean inventing a node-wide "cache state unchecked" alarm for
 * a gate that only decides whether a repair may be needed. A topology that IS
 * readable but fails later still warns per cached VG (cr.61, review M8).
 */
export async function cachedVgNames(executor: CommandExecutor): Promise<Set<string>> {
  const res = await executor.exec(LVS, LVS_STATE_ARGS)
  if (res.exitCode !== 0)
    return new Set()
  return new Set(parseLvsReport(res.stdout).filter(l => lvIsCacheTarget(l.attr)).map(l => l.vgName))
}

export interface CacheRecoveryResult {
  pool: string
  /** Whether `lvconvert --uncache` actually ran (false = already uncached). */
  uncached: boolean
  /** Whether the ghost PV was dropped from the VG. */
  vgReduced: boolean
  /** The filesystem is btrfs-forced-readonly and needs the Remount verb; null = the mount table could not be read (cr3). */
  readOnly: boolean | null
  /** How the device was named in the notification (by-id, slice label, null). */
  device: string | null
}

/**
 * The automatic recovery from a failed/missing cache device (ahrcache.1
 * slice 2, §13 "Resolved 2026-09-24") — the body of BOTH rungs: the udev
 * auto-uncache on a cache disk's removal, and the boot rung at activation.
 *
 *   `lvconvert --uncache` → `vgreduce --removemissing` (guarded) → notify
 *
 * It runs UNATTENDED, which every line of GT-20 licenses: `--uncache` needs no
 * `--force`, no unmount and under a third of a second; a writethrough cache
 * holds no dirty block by construction, so there is nothing to flush and
 * nothing to lose; and read service resumes on the very next I/O. Leaving the
 * pool returning EIO on every read while a human finds a button is strictly
 * worse.
 *
 * Deliberately NARROWER than {@link detachAhrCache}: it does NOT wipe or delete
 * the `<pool>-cache<n>` slice. A device that died and comes back carries that
 * slice, and it is what keeps the disk attributed to its pool so the UI can
 * offer Reclaim (Detach cache) rather than showing an unexplained foreign disk.
 * With the device absent there is no slice to find anyway; with the device
 * present-but-broken, deleting it would be a destructive step taken by a
 * machine, which this rung is not licensed for.
 *
 * IDEMPOTENT: a second event on an already-uncached pool finds no cache target
 * and no missing PV, runs no command, and reports `uncached: false`.
 */
export async function recoverFailedAhrCache(
  executor: CommandExecutor,
  input: {
    pool: AhrPool
    /** How the device was named by whoever raised the event (a GPT label). */
    sliceLabel?: string | null
    /** `missing` at activation (boot rung), `failed` under a live pool. */
    reason?: 'failed' | 'missing'
  },
  updateProgress: (message: string) => void,
  opts: CacheOptions = {},
): Promise<CacheRecoveryResult> {
  const { pool } = input
  const reason = input.reason ?? 'failed'
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`))
  const lvName = pool.lv.name

  // The device's name, as honestly as it can still be given: the by-id the
  // topology resolved while the disk was there, else the GPT label udev
  // reported, else nothing. A disk that is gone cannot be asked what it was.
  const device = pool.cache?.devices[0] ?? input.sliceLabel ?? null

  // The VG must be provably the pool's before an UNATTENDED uncache (cr.22):
  // a named band PV of the pool's anchors it. No slice labels are read here —
  // the slice is usually the thing that vanished — so a band is the anchor,
  // which every shape this rung recovers has (a dead cache under the band
  // guard means every band's md PV is named).
  await requirePoolVg(executor, pool.name, { arrays: poolBandArrays(pool) })

  // 1. Uncache. The pool LV's own attribute is the completion marker (a live
  //    cache volume is the HIDDEN `_cvol`, which `lvs` without `-a` never
  //    lists), so this is the test a re-run re-asks and answers "done".
  const poolLv = (await readVgLvs(executor, pool.name)).find(l => l.name === lvName)
  let uncached = false
  if (poolLv && lvIsCacheTarget(poolLv.attr)) {
    updateProgress(`Removing the failed cache from ${pool.name}/${lvName}`)
    await uncacheAhrLv(executor, pool.name, lvName)
    log(`ahr.cache pool=${pool.name} rung=recover status=uncached device=${device ?? 'unknown'}`)
    uncached = true
  }
  else {
    log(`ahr.cache pool=${pool.name} rung=recover status=already-uncached`)
  }

  // 2. Drop the ghost PV — behind the band guard, which is the whole reason
  //    this is a shared helper (an unassembled band reads `[unknown]` too).
  const inVg = (await readPvs(executor)).filter(p => p.vgName === pool.name)
  let vgReduced = inVg.some(p => p.name === UNKNOWN_PV_NAME)
  // cr3 review2 3 (the coordinator's ruling): this recovery runs UNATTENDED
  // (the udev and boot rungs), and `--removemissing` drops EVERY missing PV
  // record. Beside a PV that is not one of this pool's labelled cache slices
  // (an operator's own), it is never run here — that record is the operator's
  // to drop, through Detach cache with them present. The uncache above
  // already restored reads; the note below says what was left.
  if (vgReduced) {
    const foreign = await pvsNotOursInVg(executor, pool.name, inVg)
    if (foreign.length > 0) {
      vgReduced = false
      updateProgress(`Left the missing physical-volume record in volume group '${pool.name}': the group also holds ${foreign.join(', ')}, which ANAS did not make — use Detach cache to finish`)
      log(`ahr.cache pool=${pool.name} rung=recover status=vgreduce-skipped reason=pv-not-ours pvs=${foreign.join(',')}`)
    }
  }
  if (vgReduced)
    await dropMissingCachePv(executor, { pool, inVg, updateProgress, log, ...(opts.mdadmConfPath !== undefined ? { mdadmConfPath: opts.mdadmConfPath } : {}) })

  // 3. The fact that decides what the operator is told. Read AFTER the
  //    uncache: the write that trips btrfs can land during the failure window.
  const readOnly = pool.mounted ? await isAhrMountReadOnly(executor, pool.mountpoint) : false

  // 4. One notification, best-effort — a broken mail target must never fail a
  //    recovery that already restored service (the standing AHR posture).
  const note = cacheRecoveryNotification({ pool: pool.name, device, readOnly, reason })
  await pveNotify(executor, 'warning', note.title, note.body)
  log(`ahr.cache pool=${pool.name} rung=recover readonly=${readOnly} notified=1`)

  return { pool: pool.name, uncached, vgReduced, readOnly, device }
}

/**
 * The error-severity notification the automatic recovery sends when it could
 * not restore service — ONE builder for both rungs (parallel construction):
 * the boot rung at activation (`when: 'boot'`) and the udev rung's event job
 * under a live pool (`when: 'udev'`). Both failures leave the pool serving
 * nothing — every read through a dead dm-cache is an I/O error — and both run
 * unattended, so the announcement is identical down to the operator's next
 * move. Only the clause naming WHEN it tried differs.
 */
export async function notifyCacheRecoveryFailed(
  executor: CommandExecutor,
  pool: string,
  when: 'boot' | 'udev',
  message: string,
  /**
   * What the evidence said: `missing` only when the cache PV's device is gone
   * (an `[unknown]` PV under the band guard, or no labelled slice left on any
   * disk); `failed` for a cache whose device is present but reports a failure.
   * The body never claims a device is missing on the strength of a dm answer.
   */
  cause: 'missing' | 'failed',
): Promise<void> {
  await pveNotify(
    executor,
    'error',
    `AHR read cache recovery FAILED: ${pool}`,
    `Pool '${pool}' has a read cache ${cause === 'missing' ? 'whose device is missing' : 'that has failed'}, and ANAS could not drop it automatically `
    + `${when === 'boot' ? 'at start-up' : 'after the cache device was removed'}: ${message} `
    + `The pool cannot serve reads until the cache is removed — every read through a dead dm-cache returns an I/O error. `
    + `Detach the cache from the Hybrid RAID view once the reason above is dealt with.`,
  )
}

/**
 * A node-started cache recovery that an unreadable mdadm.conf holds off is
 * NOT silent (ahr.ro, operator ruling 2026-11-28): ONE question to the file's
 * owner, and one warning per VG when it answers `unreadable`. Answers whether
 * the conf is unreadable, so the caller skips its rung on the same read. Both
 * rungs call it — the boot scan for every cached VG, the udev event for its
 * pool — and an absent or readable file notifies nobody.
 */
export async function notifyCacheHeldByConf(
  executor: CommandExecutor,
  vgs: Iterable<string>,
  when: 'boot' | 'udev',
  mdadmConfPath?: string,
): Promise<{ code: 'held', path: string, reason: string } | { code: 'readable' }> {
  const read = await mdadmConf.read(mdadmFile.resolvedPath({ explicit: mdadmConfPath }))
  if (read.code !== 'unreadable')
    return { code: 'readable' }
  for (const vg of vgs)
    await pveNotify(executor, 'warning', `AHR read cache not checked: ${vg}`, ahrConfCacheUncheckedBody(vg, when, read.path, read.reason))
  return { code: 'held', path: read.path, reason: read.reason }
}
