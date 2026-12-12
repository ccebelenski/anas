import type { Disk, ExpansionTarget, PoolClearResult, PoolDetail, PoolExpansionReport, PoolSummary, PveOwnership, VdevOnlineResult, VdevRole, VdevSpec } from '@anas/shared'
import type { FastifyInstance } from 'fastify'
import type { CommandExecutor, ExecResult } from '../executor/types.js'
import type { LockClaim, LockMode } from '../jobs/locks.js'
import type { JobQueue } from '../jobs/queue.js'
import type { PoolMount } from '../parsers/zfs-list.js'
import type { ParsedPoolStatus } from '../parsers/zpool-status.js'
import type { ConfirmStore } from '../safety/confirm.js'
import type { Advisory, Gate, GuardReads, GuardSpec, ObjectView, Refusal } from '../safety/guard.js'
import type { IscsiPaths } from '../services/iscsi.js'
import type { PoolReferenceStores } from '../services/pool-references.js'
import type { PveFootprint } from '../services/pve-footprint.js'
import type { PoolClearPlan } from '../services/zfs-pool-clear.js'
import type { DetachLookup } from '../services/zfs-vdev-detach.js'
import type { ResolvedLeaf } from '../services/zfs-vdev-leaf.js'
import type { ResolvedVdev } from '../services/zfs-vdev-remove.js'
import { AddVdevRequest, AttachDiskRequest, CreatePoolRequest, DestroyPoolQuery, ExportPoolRequest, ImportPoolRequest, isComposableDisk, isRemovableVdevRole, PoolMountpointRequest, PoolName, pveStoragePath, RemoveVdevRequest, ScrubRequest, TrimPoolRequest, UpdatePoolPropertiesRequest, VdevRequest } from '@anas/shared'
import { CommandTimeoutError } from '../executor/deadline.js'
import { parseByIdToKernel, parseByIdToKernelFull, parseDiskByIdListing, wholeDiskKernel } from '../parsers/disk-by-id.js'
import { parseFindmnt, readFindmntTable } from '../parsers/findmnt.js'
import { PVE_STORAGE_CFG } from '../parsers/pve-storage.js'
import { parsePoolMountpoints } from '../parsers/zfs-list.js'
import { parseZpoolFeature, parseZpoolGet } from '../parsers/zpool-get.js'
import { execZpool, parseZpoolList, unmanagedPoolName, zfsUnavailableReason, zfsUnavailableRefusal, zpoolListUnreadable } from '../parsers/zpool-list.js'
import { parsePoolBusyState, parseZpoolStatusPool, readZpoolStatusAnswer } from '../parsers/zpool-status.js'
import { parseZpoolUpgrade } from '../parsers/zpool-upgrade.js'
import { diskClaim, guardCheck, guardConfirm, guarded, GuardRefusalError, LockClaimsUnreadableError, mountClaim, poolClaims, runGates, sendRefusal, znameClaim, zpoolClaim } from '../safety/guard.js'
import { readPoolGuid } from '../safety/stable-id.js'
import { ahrSliceLabelOwner, classifyPartitionWithReason } from '../services/ahr-identity.js'
import { enrichBusyError } from '../services/busy-diagnosis.js'
import { DiskIdentityCache } from '../services/disk-identity-cache.js'
import { fstabFile } from '../services/fstab-file.js'
import { fstabMounts } from '../services/fstab-owner.js'
import { createIscsiClaimCache, heldByLun, heldByLunRefusal, LIO_UNREADABLE_KEY, lioUnreadableAdvisory } from '../services/iscsi-held.js'
import { mountTargetGate, normalizeMountpointPath, swapStageGate } from '../services/mounts.js'
import { BLKID_AMBIVALENT, BLKID_FOUND, BLKID_NOTHING, blkidContentSignatures, blkidPartEntryName, LSBLK_NONE_FOUND, parsePartitionProbe, PART_BY_ID_RE, PARTITION_PROBE_ARGS } from '../services/partition-device.js'
import { boundedPathLinkDeps } from '../services/path-link-probe.js'
import { poolReferenceKey, poolReferenceWarning, poolUnreadableWarning, readPoolReferences, readZfsScopePaths } from '../services/pool-references.js'
import { loadPveFootprint, systemPoolRefusalFrom } from '../services/pve-footprint.js'
import { buildCapability, buildExpansionTargets, busyDetail, detectLocalZfsVersion, RAIDZ_EXPANSION_FEATURE, raidzDegradedDetail, raidzParity } from '../services/zfs-expansion.js'
import { bootImportAfterImport, syncZfsImportUnit } from '../services/zfs-import-unit.js'
import { clearFailedMessage, clearReadBackMessage, clearStillListsMessage, planPoolClear } from '../services/zfs-pool-clear.js'
import { detachFailedMessage, detachReadBack, detachReadBackMessage, detachScope, planDetach } from '../services/zfs-vdev-detach.js'
import { isVdevRefusal, resolveLeafDevice, unknownVdevMessage } from '../services/zfs-vdev-leaf.js'
import { onlineFailedMessage, onlineLeafRefusal, onlineLeafUnknownMessage, onlineReadBackMessage, onlineStillNotMessage, resilverAfterOnline } from '../services/zfs-vdev-online.js'
import { NON_REMOVABLE_VDEV_MESSAGE, resolveVdev, stillPresentMessage, unreadablePoolMessage, vdevStillPresent } from '../services/zfs-vdev-remove.js'
import { collectDiskInventory, collectDisks, inventoryUnreadableFor, resolveLeafKernel } from './disks.js'
import { requireIdentity } from './identity.js'

const ZFS = '/usr/sbin/zfs'
const ZPOOL = '/usr/sbin/zpool'

/** What `zpool import` prints on stderr when nothing is importable (the honest empty scan). */
const ZPOOL_IMPORT_NONE = 'no pools available to import'
const WIPEFS = '/usr/sbin/wipefs'
const SGDISK = '/usr/sbin/sgdisk'
const LSBLK = '/usr/bin/lsblk'
const BLKID = '/usr/sbin/blkid'

const BY_ID_PREFIX = '/dev/disk/by-id/'
/** `/dev/sdb1`, `/dev/nvme0n1p2` — a leaf ZFS named by its kernel device. */
const KERNEL_DEV_PATH_RE = /^\/dev\/([a-z0-9]+)$/
const TRAILING_CR_RE = /\r$/
/** ZFS vdev names (raidz1-0, mirror-0, …) — charset guard for raidz-expand. */
const VDEV_NAME_RE = /^[\w-]+$/
/**
 * How long a vdev-remove job waits for the vdev to leave `zpool status` (story
 * vdevs.2). `zpool remove` of a log exits as soon as the ZIL flush is under
 * way, so a re-read straight afterwards can still show it.
 */
const VDEV_REMOVE_SETTLE_MS = 10_000
/** Gap between the settle re-reads. */
const VDEV_REMOVE_POLL_MS = 250

/**
 * Story cr.32 (WAVE3-DESIGN §5.2 rule 1): the request fields the export and
 * destroy confirms do NOT sign, each with its reason. None: every field
 * changes what the job does. `pools-guard.test.ts` pins both lists, and
 * `pools-guard-verbs.test.ts` the four cr.36 lists below.
 */
export const POOL_EXPORT_PRESENTATION_ONLY: Record<string, string> = {}
export const POOL_DESTROY_PRESENTATION_ONLY: Record<string, string> = {}
/** Story cr.36: the upgrade, mountpoint, forced-create and forced-import confirms — none either. */
export const POOL_UPGRADE_PRESENTATION_ONLY: Record<string, string> = {}
export const POOL_MOUNTPOINT_PRESENTATION_ONLY: Record<string, string> = {}
export const POOL_CREATE_PRESENTATION_ONLY: Record<string, string> = {}
export const POOL_IMPORT_PRESENTATION_ONLY: Record<string, string> = {}
export const POOL_DETACH_PRESENTATION_ONLY: Record<string, string> = {}

/** A destroyed pool's vdev leaf, resolved for disk hygiene (story 3.14). */
interface PoolLeaf {
  /**
   * Identity of the ACTUAL vdev device — WITH any `-partN` suffix, because that
   * is where ZFS wrote its four labels (two front, two back). `labelclear`/
   * `wipefs` must target this, not the whole disk: the parser's `disk.id`
   * already strips `-partN`, which would mis-target the whole-disk device and
   * leave the partition's labels intact. A by-id name where ZFS gave one, else
   * the kernel name. Reported back to the caller, so it names what was cleaned.
   */
  leafId: string
  /** The leaf's REAL device path — labelclear + wipefs target. */
  leafPath: string
  /**
   * Identity of the WHOLE disk (leafId minus its partition suffix). Absent for
   * a leaf ZFS names by any other path (by-partuuid, by-path, by-vdev, …):
   * that string cannot be reduced to a disk, so the job asks `lsblk`
   * (ident.1, audit #2 — never the stripped by-id whole disk).
   */
  wholeDiskId?: string
  /** The WHOLE disk's REAL device path — the GPT-zap and ownership-probe target. */
  wholeDiskPath?: string
  /** The leaf's vdev state from `zpool status` (ident.1: only ONLINE leaves are cleaned). */
  state?: string
  /**
   * The leaf's KERNEL partition name when ZFS named the device directly
   * (`/dev/sdb1`) rather than through by-id. The ownership guard resolves our
   * own partitions through the by-id map; a leaf that never had a by-id needs
   * this instead, or every partition of the disk reads as a stranger's.
   */
  leafKernel?: string
  /** The class of the vdev the leaf belongs to (nf.2/D5: cache and spare leaves are never wiped). */
  role: VdevRole
}

/**
 * What a destroy with cleanup does to a pool's leaves (story nf.2, node-pass
 * D5), decided ONCE: the confirm's "Disks to wipe" (the cr.32 bound scope),
 * the disk lock keys and the job's wipe loop all read this one answer, so
 * what is bound and shown is what is wiped.
 *
 * `wipe` is every ONLINE leaf of a class whose ZFS label names the pool —
 * data, log, special, dedup. `kept` is every other leaf with why: a cache
 * (L2ARC) or spare leaf's label names no pool (a spare can be shared between
 * pools), so ident.1's label check could never match it; a leaf that is not
 * ONLINE may be a stale path to another disk (ident.1). The job still checks
 * each `wipe` leaf's label before it touches it (never fail open).
 */
export interface CleanupLeaves {
  wipe: PoolLeaf[]
  kept: { leaf: string, why: string }[]
}

/** The vdev classes whose leaves carry a label naming the pool. */
const WIPED_ROLES: readonly VdevRole[] = ['data', 'log', 'special', 'dedup']

const KEPT_ROLE_WHY: Partial<Record<VdevRole, string>> = {
  cache: 'a cache (L2ARC) device\'s ZFS label names no pool',
  spare: 'a hot spare\'s ZFS label names no pool (a spare can serve other pools)',
}

/**
 * Split a pool's leaves into what a cleanup wipes and what it keeps (see
 * {@link CleanupLeaves}). A leaf listed twice — an in-use spare sits in its
 * data vdev AND in the spares section — is KEPT (cr3, review POOLS-DISKS-L9):
 * a hot spare can be shared with other pools, and wiping it because this pool
 * had it in use takes it from every pool that still lists it. The disk under
 * it then reads in use to the zap guard and keeps its table.
 *
 * Exported for the consumer-audit tests.
 */
export function cleanupLeaves(leaves: PoolLeaf[]): CleanupLeaves {
  const spares = new Set(leaves.filter(l => l.role === 'spare').map(l => l.leafId))
  const wipe = leaves.filter(l => WIPED_ROLES.includes(l.role) && (!l.state || l.state === 'ONLINE') && !spares.has(l.leafId))
  const wiped = new Set(wipe.map(l => l.leafId))
  const kept: CleanupLeaves['kept'] = []
  for (const leaf of leaves) {
    if (wiped.has(leaf.leafId) || kept.some(k => k.leaf === leaf.leafId))
      continue
    kept.push({ leaf: leaf.leafId, why: spares.has(leaf.leafId) ? KEPT_ROLE_WHY.spare! : KEPT_ROLE_WHY[leaf.role] ?? `the leaf was ${leaf.state}` })
  }
  return { wipe, kept }
}

/**
 * EVERY leaf of EVERY vdev class of a pool — data, log, cache, spare, special
 * and dedup alike. The one `vdevGroups` walk both the destroy cleanup and the
 * pool-list trim probe share, so "which classes count as leaves" is decided in
 * ONE place (vdevs.1 consumer audit, GitHub #66: a leaf of a log, special or
 * dedup vdev was invisible while the parser dropped those sections, and each
 * consumer would have had to learn about them separately). Which of them a
 * cleanup WIPES is {@link cleanupLeaves}'s answer (nf.2/D5), not this walk's.
 *
 * Exported for the consumer-audit tests.
 */
export function allVdevLeaves(pool: ParsedPoolStatus): LeafRef[] {
  const leaves: LeafRef[] = []
  for (const group of pool.vdevGroups) {
    for (const vdev of group.vdevs) {
      for (const disk of vdev.disks)
        leaves.push({ id: disk.id, path: disk.path, state: disk.state, role: group.role })
    }
  }
  return leaves
}

/**
 * Resolve a destroyed pool's leaves for cleanup. The leaf's real device node is
 * `disk.path` (`…-part1` for a partition vdev, the whole-disk by-id for a bare-
 * disk vdev); prefer it so labelclear hits the partition that actually holds the
 * labels. The whole disk is derived by stripping the trailing `-partN` from the
 * by-id name — uniform and nvme-safe (never a `sdb`+`1` / `nvme0n1`+`p1` concat).
 *
 * A pool built on the command line from `/dev/sdX` names has NO by-id anywhere
 * in `zpool status`: ZFS reports the kernel path and the kernel name. Composing
 * `/dev/disk/by-id/sdb1` out of that names nothing, so the cleanup used to fail
 * on every leaf of such a pool and leave the disk labelled (vdevs.1 live proof).
 * Those leaves are addressed by their kernel device instead, whole disk
 * included, through the same partition-suffix reduction the disk join uses.
 *
 * Any OTHER leaf path (by-partuuid, by-path, by-vdev, a mapper node) is used
 * exactly as ZFS reports it (story ident.1, audit #2). The old fallback read
 * the parser's id — already stripped of `-partN` — as a by-id name, so a
 * by-partuuid partition leaf resolved to the WHOLE disk and `wipefs -a`
 * erased its partition table. Such a leaf carries no whole disk here; the job
 * resolves it with `lsblk` before the zap guard.
 *
 * Exported for the consumer-audit tests.
 */
export function leavesFromStatus(pool: ParsedPoolStatus): PoolLeaf[] {
  return allVdevLeaves(pool).map(({ path, state, role }) => {
    const st = { role, ...(state ? { state } : {}) }
    if (path.startsWith(BY_ID_PREFIX)) {
      const leafId = path.slice(BY_ID_PREFIX.length)
      const wholeDiskId = leafId.replace(PART_BY_ID_RE, '')
      return {
        leafId,
        leafPath: `${BY_ID_PREFIX}${leafId}`,
        wholeDiskId,
        wholeDiskPath: `${BY_ID_PREFIX}${wholeDiskId}`,
        ...st,
      }
    }
    const kernel = KERNEL_DEV_PATH_RE.exec(path)?.[1]
    if (kernel) {
      const wholeDiskId = wholeDiskKernel(kernel)
      return {
        leafId: kernel,
        leafPath: `/dev/${kernel}`,
        wholeDiskId,
        wholeDiskPath: `/dev/${wholeDiskId}`,
        leafKernel: kernel,
        ...st,
      }
    }
    // Any other path: as given — never reduced to a guessed whole disk.
    return { leafId: path, leafPath: path, ...st }
  })
}

interface LsblkLeafRaw { name?: string, pkname?: string | null, type?: string }

/**
 * Resolve a leaf ZFS names by a path that is neither by-id nor a kernel name
 * (ident.1): `lsblk -J -o NAME,PKNAME,TYPE <path>` follows the symlink to the
 * kernel device. A partition's whole disk is its PKNAME; a whole-disk leaf is
 * its own. Null when lsblk cannot say — the disk is then never zapped.
 */
export function parseLsblkLeaf(json: string): { kernel: string, wholeKernel: string } | null {
  let dev: LsblkLeafRaw | undefined
  try {
    dev = (JSON.parse(json) as { blockdevices?: LsblkLeafRaw[] }).blockdevices?.[0]
  }
  catch {
    return null
  }
  if (!dev?.name)
    return null
  if (dev.type === 'part')
    return dev.pkname ? { kernel: dev.name, wholeKernel: dev.pkname } : null
  return { kernel: dev.name, wholeKernel: dev.name }
}

/**
 * The identity the destroy-cleanup classifier asks with: no md array is this
 * ZFS pool's, so any md superblock found on a neighbouring partition is
 * `foreign` (a tenant), never `ours`.
 */
const NO_AHR_IDENTITY = { uuids: new Set<string>() }

/** Whole-disk ownership verdict for the destroy-cleanup GPT-zap guard. */
type DiskOwnership = 'exclusive' | 'shared' | 'uncertain'

interface LsblkOwnChild { name?: string, type?: string, fstype?: string | null, mountpoint?: string | null, children?: unknown[] }

/**
 * SAFETY-CRITICAL guard: is a whole disk EXCLUSIVELY the destroyed pool's, so
 * its GPT can be zapped, or is it SHARED physical media that must be left intact?
 *
 * Enumerate the disk's partitions (structured `lsblk -J`). Every partition that
 * is NOT one of this pool's just-cleared leaves is examined for foreign use — a
 * mountpoint or an active device-mapper/holder child (lsblk), and then its
 * CONTENT through the same low-level probe the AHR destroy classifies with
 * (cr3, review POOLS-DISKS-H2): `classifyPartitionWithReason` — an md
 * superblock, or `blkid -p` reading the partition itself rather than udev's
 * cached FSTYPE. Only a partition that probe calls `blank` (exit 0 with
 * `PART_ENTRY_*` keys alone, the captured shape) is no tenant; anything else —
 * a filesystem, a nested partition table (a VM's disk written onto a raw
 * partition), more than one signature, or a probe that could not read the
 * device — is `shared` (never zap; the neighbour's data is untouchable). ZFS's
 * own reserved `-part9` is expected to read blank (no node capture yet: the
 * report's "Needs the node"). If the lsblk probe errors or can't be parsed ⇒
 * `uncertain`, and the CONSERVATIVE default leaves the disk partitioned.
 */
async function evaluateDiskOwnership(
  executor: CommandExecutor,
  wholeDiskPath: string,
  diskLeaves: PoolLeaf[],
  byIdToKernel: Map<string, string>,
): Promise<DiskOwnership | { ownership: 'uncertain', detail: string }> {
  // Kernel names of OUR leaves on this disk — excluded from the foreign scan.
  // A leaf ZFS named by its kernel device carries that name itself; every other
  // leaf resolves through the by-id map.
  const ourKernels = new Set<string>()
  for (const leaf of diskLeaves) {
    const kernel = byIdToKernel.get(leaf.leafId) ?? leaf.leafKernel
    if (kernel)
      ourKernels.add(kernel)
  }

  const probe = await executor.exec(LSBLK, ['-Jb', '-o', 'NAME,TYPE,FSTYPE,MOUNTPOINT', wholeDiskPath])
  if (probe.exitCode !== 0)
    return 'uncertain'

  let dev: { children?: LsblkOwnChild[] } | undefined
  try {
    const parsed = JSON.parse(probe.stdout) as { blockdevices?: { children?: LsblkOwnChild[] }[] }
    dev = parsed.blockdevices?.[0]
  }
  catch {
    return 'uncertain'
  }
  if (!dev)
    return 'uncertain'

  for (const child of dev.children ?? []) {
    if (child.type !== 'part' || !child.name)
      continue
    if (ourKernels.has(child.name))
      continue // ours — already labelcleared + wiped, never foreign.
    const inUse
      = (child.mountpoint != null && child.mountpoint !== '')
        || (child.fstype != null && child.fstype !== '')
        || (Array.isArray(child.children) && child.children.length > 0)
    if (inUse)
      return 'shared'
    // cr3 (H2): lsblk's FSTYPE is udev's cache and asks for no PTTYPE; a raw
    // open by qemu or LIO leaves no child. The partition itself is read.
    const { verdict, reason } = await classifyPartitionWithReason(executor, NO_AHR_IDENTITY, `/dev/${child.name}`)
    // A partition the probe could NOT READ is not known to be a tenant's:
    // the disk is kept as `uncertain`, with the classifier's sentence (cr3
    // re-review item 5). Content found is `shared`.
    if (verdict === 'foreign' && reason !== null)
      return { ownership: 'uncertain', detail: reason }
    if (verdict !== 'blank')
      return 'shared'
  }
  return 'exclusive'
}

/**
 * `zfs` itself could not be STARTED for a reason other than its absence
 * (cr3.followup: EACCES, a broken binary). The server answers it 503
 * UNAVAILABLE with this sentence (server.ts `UNREADABLE_LIST_ERRORS`, matched
 * by name), never a bare 500.
 */
export class ZfsCommandUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZfsCommandUnavailableError'
  }
}

/**
 * Every dataset's mountpoint + mounted flag, answered as a code (cr5.im: the
 * mountpoint gate needs "could not see" apart from "no datasets"):
 * `ok` with the map; `zfs-unavailable` when the zfs command is absent (spawn
 * ENOENT: ZFS is not available, so there are no datasets, and the pool list
 * says why); `unreadable` when `zfs list` exited non-zero, with its stderr.
 * cr3.followup: any other spawn failure throws
 * {@link ZfsCommandUnavailableError} (503 with its sentence). A timeout still
 * rejects. The display reads take {@link shownMountpoints}.
 */
type PoolMountsRead
  = | { code: 'ok', mounts: Map<string, PoolMount> }
    | { code: 'zfs-unavailable' }
    | { code: 'unreadable', reason: string }

async function readPoolMountpoints(executor: CommandExecutor): Promise<PoolMountsRead> {
  let res
  try {
    res = await executor.exec(ZFS, ['list', '-H', '-o', 'name,mountpoint,mounted'])
  }
  catch (err: unknown) {
    if (err instanceof CommandTimeoutError)
      throw err
    const e = err as NodeJS.ErrnoException
    if (e?.code === 'ENOENT')
      return { code: 'zfs-unavailable' }
    throw new ZfsCommandUnavailableError(`the zfs command could not be run (${e?.code ?? 'spawn failed'}: ${e instanceof Error ? e.message : String(err)})`)
  }
  return res.exitCode === 0
    ? { code: 'ok', mounts: parsePoolMountpoints(res.stdout) }
    : { code: 'unreadable', reason: res.stderr.trim() || `exit ${res.exitCode}` }
}

/** The map a DISPLAY read shows (story 3.27's Mount column): empty when the read did not answer `ok`, so the field is left off. */
function shownMountpoints(read: PoolMountsRead): Map<string, PoolMount> {
  return read.code === 'ok' ? read.mounts : new Map()
}

/**
 * A pool's descendant datasets that set their OWN explicit mountpoint (source
 * `local`/`received`) — these do NOT inherit the pool root, so a `zfs set
 * mountpoint` on the root leaves them where they are (story 3.27 confirm text).
 * Reads `zfs get -Hp -r -o name,value,source mountpoint <pool>`; FAIL-OPEN.
 */
async function readExplicitChildMountpoints(
  executor: CommandExecutor,
  poolName: string,
): Promise<{ name: string, value: string }[]> {
  const res = await executor.exec(ZFS, ['get', '-Hp', '-r', '-o', 'name,value,source', 'mountpoint', '--', poolName])
  if (res.exitCode !== 0)
    return []
  const out: { name: string, value: string }[] = []
  for (const rawLine of res.stdout.split('\n')) {
    const line = rawLine.replace(TRAILING_CR_RE, '')
    if (line.trim() === '')
      continue
    const parts = line.split('\t')
    if (parts.length < 3)
      continue
    const [name, value, source] = parts.map(p => p.trim())
    // The root itself is not a child; only 'local'/'received' are explicit
    // (inherited/default/`-` all track the pool root and move with it).
    if (!name || name === poolName)
      continue
    if (source.startsWith('local') || source.startsWith('received'))
      out.push({ name, value })
  }
  return out
}

/**
 * lsblk args to probe per-device discard support (Epic 4.12 trim gating).
 *  `-b` bytes, `-J` JSON, `-n` no headings, `-o NAME,DISC-GRAN`. A device is
 *  discard-capable iff its DISC-GRAN (discard granularity) is greater than 0.
 */
export const LSBLK_DISCARD_ARGS = ['-Jbno', 'NAME,DISC-GRAN']

/**
 * A leaf device reference from a pool's topology — enough to resolve it to a
 *  whole-disk kernel name via {@link resolveLeafKernel}.
 */
interface LeafRef {
  id: string
  path: string
  /** The leaf's vdev state (ONLINE, DEGRADED, UNAVAIL, …). */
  state?: string
  /** The class of the vdev it belongs to. */
  role: VdevRole
}

interface LsblkDiscardRaw {
  'name': string
  'disc-gran'?: number | string | null
  'children'?: LsblkDiscardRaw[]
}

/**
 * Parse `lsblk -Jbno NAME,DISC-GRAN` into the set of whole-disk KERNEL names
 * whose discard granularity is > 0 (i.e. the device supports TRIM/discard).
 * Partitions are reduced to their whole disk so the set keys the same way
 * {@link resolveLeafKernel} canonicalizes pool leaves. Fail-open: malformed
 * output yields an empty set.
 */
export function parseDiscardCapableKernels(lsblkJson: string): Set<string> {
  const capable = new Set<string>()
  let data: { blockdevices?: LsblkDiscardRaw[] }
  try {
    data = JSON.parse(lsblkJson)
  }
  catch {
    return capable
  }
  const walk = (dev: LsblkDiscardRaw): void => {
    if ((Number(dev['disc-gran']) || 0) > 0)
      capable.add(wholeDiskKernel(dev.name))
    for (const child of dev.children ?? [])
      walk(child)
  }
  for (const dev of data.blockdevices ?? [])
    walk(dev)
  return capable
}

/**
 * Whether a `lsblk -Jbno NAME,DISC-GRAN` answer is a readable table (cr3): an
 * object whose `blockdevices` is an array. {@link parseDiscardCapableKernels}
 * answers an empty set for anything else, which would read as "no device
 * supports TRIM" — the pool list asks this first and says unknown instead.
 */
export function isDiscardTable(lsblkJson: string): boolean {
  try {
    const data = JSON.parse(lsblkJson) as unknown
    return typeof data === 'object' && data !== null && Array.isArray((data as { blockdevices?: unknown }).blockdevices)
  }
  catch {
    return false
  }
}

/**
 * Whether ANY leaf of a pool lives on a discard-capable device. Each leaf is
 * canonicalized to its whole-disk kernel name (the identity both zpool-status
 * and lsblk agree on — see resolveLeafKernel) and tested against the capable
 * set. Unresolvable leaves are simply skipped — never throws.
 */
export function poolTrimSupported(
  leaves: Pick<LeafRef, 'id' | 'path'>[],
  byIdToKernel: Map<string, string>,
  capableKernels: Set<string>,
): boolean {
  for (const leaf of leaves) {
    const kernel = resolveLeafKernel(leaf.id, leaf.path, byIdToKernel)
    if (kernel && capableKernels.has(kernel))
      return true
  }
  return false
}

/**
 * Map a disk by-id identifier to its stable /dev/disk/by-id path. The id is
 * the validated basename: every request path to here passes the DiskId
 * schema (no `/`, no whitespace — cr.12) and the live inventory check, so
 * this cannot be steered out of the by-id directory (review H4).
 */
function byIdPath(id: string): string {
  return `/dev/disk/by-id/${id}`
}

/** `: <first stderr line>`, or nothing — the tail of an unreadable-read sentence. */
function firstStderrLine(stderr: string): string {
  const line = stderr.trim().split('\n')[0]
  return line ? `: ${line}` : ''
}

/**
 * Whether a `zpool list -j` answer is one a door can act on, or a read that
 * could not see the pool set (cr.64b2). `null` = the answer seen (an exit-0
 * listing, or the HONEST empty — zpool's non-zero exit with its "no pools
 * available" stderr, the shape the GET /pools empty check documents below);
 * anything else is the sentence saying the listing could not be read, which the
 * door refuses 503 UNAVAILABLE with. A create is never told a name is free, and
 * a live pool never 404s, by a listing that failed to read (L22 + the cr.64c
 * review's L: a failed list read as `[]` made a pool verb answer "not found").
 */
function listUnreadable(list: { exitCode: number, stdout: string, stderr: string }): string | null {
  return zpoolListUnreadable(list)
}

/**
 * The result of the composability pre-flight (cr.12): the named per-disk
 * problems, or WHY the inventory could not be read. Two altitudes — bad
 * disks are a 400 naming them; an unreadable inventory fails CLOSED as a
 * 409 with reason 'unreadable' (the attach route's unreadable-status idiom).
 * The partition pre-flight also names the INVENTORY id of the disk the
 * partition sits on (`diskId`, resolved from lsblk's PKNAME) — the one
 * spelling of its `disk:` lock key (cr.57, review L14).
 */
type ComposableCheck = { problems: string[], diskId?: string } | { unreadable: string }

/**
 * Whether a vdev spec carries redundancy. Every VdevSpec type except our
 * synthetic 'stripe' (bare disks, no redundancy keyword) has a per-type minimum
 * enforced by the schema (mirror ≥ 2, raidzN at its min), so "not a stripe" is a
 * sufficient redundancy test. Used to reject a special/dedup vdev whose loss
 * would take the whole pool (story 3.22).
 */
function isRedundantSpec(vdev: { type: string }): boolean {
  return vdev.type !== 'stripe'
}

/**
 * A log vdev ZFS can build (cr3, node ground truth on ZFS 2.4.2 `zpool create
 * -n`): `log raidz...` is always refused ("invalid vdev specification:
 * unsupported 'log' device: raidz"), while a single disk and a mirror are
 * accepted. Refused at the boundary so the request fails with a sentence, not
 * the job with zpool's. A single-disk log stays allowed (operator ruling
 * 2026-11-14: "not a recommended thing, but allowable if ZFS allows it").
 */
function logVdevProblem(vdev: { type: string }): string | null {
  return vdev.type.startsWith('raidz')
    ? `A log vdev cannot be ${vdev.type} — ZFS supports only single disks and mirrors as log devices`
    : null
}

/**
 * Build the `zpool create` argument array from a validated CreatePoolRequest.
 *
 * A data vdev contributes its redundancy keyword followed by its disk paths
 * (mirror → ['mirror', d1, d2], raidz2 → ['raidz2', ...]); 'stripe' is our
 * synthetic type meaning individual disks — no keyword, just the paths.
 * Log vdevs follow a single 'log' keyword (each mirrored/striped in turn);
 * cache and spare disks follow their 'cache'/'spare' keywords as plain disks.
 */
function buildCreateArgs(req: CreatePoolRequest): string[] {
  const args: string[] = ['create']

  if (req.force)
    args.push('-f')

  const p = req.properties
  if (p) {
    if (p.ashift !== undefined)
      args.push('-o', `ashift=${p.ashift}`)
    if (p.autoexpand !== undefined)
      args.push('-o', `autoexpand=${p.autoexpand ? 'on' : 'off'}`)
    if (p.autoreplace !== undefined)
      args.push('-o', `autoreplace=${p.autoreplace ? 'on' : 'off'}`)
    if (p.autotrim !== undefined)
      args.push('-o', `autotrim=${p.autotrim ? 'on' : 'off'}`)
  }
  // Story 3.31a: ANAS-created pools default to autoexpand=on so a later
  // replace-with-larger realizes the grown capacity automatically. Still
  // overridable — only defaulted when the request said nothing about it.
  if (p?.autoexpand === undefined)
    args.push('-o', 'autoexpand=on')

  if (req.mountpoint)
    args.push('-m', req.mountpoint)

  // cr.12: `--` ends option parsing before the pool name; the vdev-class
  // keywords (mirror/raidz/…) are operand-level to zpool and still parse
  // after it (proven against the real binary).
  args.push('--', req.name)

  // Data vdevs carry no class keyword; the redundant allocation classes
  // (log/special/dedup) and the bare-disk classes (cache/spare) follow, in the
  // order zpool expects. Redundancy for special/dedup is enforced by the caller
  // (isRedundantSpec) before this runs.
  for (const vdev of req.dataVdevs)
    args.push(...vdevSpecArgs(vdev))
  pushClassVdevs(args, 'log', req.logVdevs)
  pushClassVdevs(args, 'special', req.specialVdevs)
  pushClassVdevs(args, 'dedup', req.dedupVdevs)
  pushDiskClass(args, 'cache', req.cacheDisks)
  pushDiskClass(args, 'spare', req.spareDisks)

  return args
}

/**
 * The argv fragment for one vdev spec: its redundancy keyword (mirror/raidzN)
 * unless it's the synthetic 'stripe' (bare disks, no keyword), then the by-id
 * disk paths. THE single source of the "stripe → bare, else keyword" rule that
 * both pool-create and add-vdev depend on.
 */
function vdevSpecArgs(vdev: VdevSpec): string[] {
  const args: string[] = []
  if (vdev.type !== 'stripe')
    args.push(vdev.type)
  for (const id of vdev.disks)
    args.push(byIdPath(id))
  return args
}

/**
 * Append a redundant allocation class (log/special/dedup): the class keyword
 *  once, then each vdev's spec args. No-op when the list is empty.
 */
function pushClassVdevs(args: string[], keyword: string, vdevs: VdevSpec[] | undefined): void {
  if (!vdevs || vdevs.length === 0)
    return
  args.push(keyword)
  for (const vdev of vdevs)
    args.push(...vdevSpecArgs(vdev))
}

/** Append a bare-disk class (cache/spare): the keyword then plain disk paths. */
function pushDiskClass(args: string[], keyword: string, disks: string[] | undefined): void {
  if (!disks || disks.length === 0)
    return
  args.push(keyword)
  for (const id of disks)
    args.push(byIdPath(id))
}

/** An importable pool discovered by a `zpool import` scan. */
interface ImportablePool {
  name: string
  guid: string
  state: string
}

/**
 * Parse the human-readable output of `zpool import` (no args).
 *
 * `zpool import` scan has no structured/JSON output across supported OpenZFS
 * versions, so a text parse is the only option here (documented deviation from
 * "prefer structured output" — there is none). Each importable pool is a block:
 *
 *     pool: tank
 *       id: 12345678901234567890
 *    state: ONLINE
 *   action: The pool can be imported using its name or numeric identifier.
 *   config:
 *     ...topology...
 *
 * We extract the pool: / id: / state: header fields of each block.
 */
function parseImportScan(stdout: string): ImportablePool[] {
  return scanImportBlocks(stdout).pools
}

/**
 * The `zpool import` scan, every block judged (cr3 re-review 2 item 7): a
 * block with no `id:` line cannot be imported by guid and is no answer about
 * an importable pool — it is NOT offered (`pools` holds only blocks with an
 * id) and is named in `unreadable` so the scan says one entry could not be
 * read.
 */
function scanImportBlocks(stdout: string): { pools: ImportablePool[], unreadable: string[] } {
  const pools: ImportablePool[] = []
  const unreadable: string[] = []
  let current: Partial<ImportablePool> | null = null

  const push = () => {
    if (current && current.name) {
      if (!current.guid) {
        unreadable.push(current.name)
        return
      }
      pools.push({
        name: current.name,
        guid: current.guid,
        state: current.state ?? '',
      })
    }
  }

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim()
    const colon = line.indexOf(':')
    if (colon === -1)
      continue // topology/config lines have no "key: value" shape
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (key === 'pool') {
      // New block starts — flush the previous one.
      push()
      current = { name: value }
    }
    else if (current && key === 'id') {
      current.guid = value
    }
    else if (current && key === 'state') {
      current.state = value
    }
  }
  push()

  return { pools, unreadable }
}

/**
 * The pool's `pve` stamp the panel reads to grey out pool verbs: PVE's own
 * ownership of the pool root, or — cr.23 — a pool the one system-pool rule
 * flags only by FACTS the ownership read does not see (a filesystem mounted
 * at a system path, or both fact sources unreadable). Without this the panel
 * offered Export/Destroy on a pool the daemon then refused. Its children stay
 * manageable: only the pool-level verbs are refused for such a pool.
 */
export function poolStamp(pve: PveFootprint, pool: string): PveOwnership | null {
  const owned = pve.ownershipOf(pool)
  if (owned !== null || !pve.isSystemPool(pool))
    return owned
  return { kind: 'system', reason: systemPoolRefusalFrom(pve, pool).message, childrenManageable: true }
}

export async function poolRoutes(
  server: FastifyInstance,
  opts: {
    executor: CommandExecutor
    jobQueue: JobQueue
    confirmStore: ConfirmStore
    /**
     * /etc/fstab location (config IS the API) — for mountpoint collision checks.
     *  Defaults to /etc/fstab; overridable via the env-driven server wiring.
     */
    fstabPath?: string
    /**
     * smb.conf path (story cr.24) — the Export/Destroy confirms read it to name
     * SMB shares that reference the pool. Defaults in the wiring; when absent
     * the SMB-share reference kind is not checked.
     */
    smbConfPath?: string
    /**
     * /etc/exports path (story cr.24) — the NFS-export reference kind. Absent ⇒
     * not checked.
     */
    exportsPath?: string
    /**
     * The systemd unit-store dir (story cr.24) — backup/cloud/replication tasks
     * and the snapshot/scrub schedules that reference the pool. Absent ⇒ the
     * unit-store kinds are not checked.
     */
    systemdDir?: string
    /** The server's task stores (own.13 2a fold); absent, each is built from `systemdDir`. */
    stores?: PoolReferenceStores
    /**
     * storage.cfg path for PVE-managed detection (story 3.25). Defaults to the
     *  real PVE file; overridable so the hands-off guard is testable.
     */
    pveStoragePath?: string
    /**
     * iSCSI read-layer path overrides (story iscsi.6) — the held-by-LUN gate on
     * Destroy/Export reads configfs. Defaults to the real host locations.
     */
    iscsiPaths?: IscsiPaths
    /**
     * The disk inventory's identity cache, shared with the Disks screen. The
     * disk-composability pre-flight (the AHR composer's twin) reads the
     * inventory through it; when the wiring does not hand one over, a local
     * instance is built — identity is immutable per disk, so a second cache
     * only re-reads what it has not seen, never diverges.
     */
    diskIdentityCache?: DiskIdentityCache
    /**
     * How long the vdev-remove job waits for a removed vdev to disappear from
     * `zpool status` before it calls the removal failed (story vdevs.2). A log
     * removal flushes the ZIL first, so the vdev can linger for a moment after
     * `zpool remove` has already exited 0. Defaults to 10 s; the env override
     * keeps the failure path testable without a ten-second test.
     */
    vdevRemoveSettleMs?: number
    /** The server's resolved mdadm.conf path — the disk inventory's AHR membership asks the same file. */
    mdadmConfPath?: string
  },
) {
  const { executor, jobQueue, confirmStore } = opts
  const mdadmConfPath = opts.mdadmConfPath
  const fstabPath = opts.fstabPath ?? fstabFile.configuredPath()
  const vdevRemoveSettleMs = opts.vdevRemoveSettleMs ?? VDEV_REMOVE_SETTLE_MS
  const pveCfgPath = opts.pveStoragePath ?? PVE_STORAGE_CFG
  const iscsiPaths = opts.iscsiPaths ?? {}
  const diskIdentityCache = opts.diskIdentityCache ?? new DiskIdentityCache(executor)

  /**
   * The ONE "what references this pool" answer (story cr.24). The reference
   * sources come from the same paths the share/backup/schedule/mount routes
   * edit; absent options leave a source unchecked (never unreadable). The
   * pool's OWN paths come from the one scope reader (cr5.dr), fresh like every
   * other reference read.
   */
  async function poolReferences(poolName: string) {
    const owned = await readZfsScopePaths(executor, poolName)
    return readPoolReferences({
      executor,
      pool: poolName,
      paths: owned.paths,
      ...(owned.unreadable ? { pathsUnreadable: true } : {}),
      // A `mountpoint=legacy` dataset of the pool mounted through fstab is the
      // pool's own filesystem, never a mount beneath it (cr.31 D3).
      ownMounts: { zfsDatasets: true },
      ...(opts.smbConfPath ? { smbConfPath: opts.smbConfPath } : {}),
      ...(opts.exportsPath ? { exportsPath: opts.exportsPath } : {}),
      ...(opts.systemdDir ? { systemdDir: opts.systemdDir } : {}),
      ...(opts.stores ? { stores: opts.stores } : {}),
      ...(opts.fstabPath ? { fstabPath } : {}),
    })
  }

  /**
   * The disk-composability pre-flight (the AHR composer's twin, same message
   * shape): resolve every requested disk against the live inventory and name
   * any that ANAS knows must not be composed into a pool.
   *
   * Why ZFS needs what AHR always had: `handsOff: 'iscsi-served-here'` marks the
   * GT-43 loop-back disk — the node's own LUN coming back over its own
   * initiator — and `status` marks everything else that is not genuinely blank.
   * `zpool` itself cannot see either; handed such a disk it would happily build
   * storage on top of itself. One refusal per disk, joined `; `-style.
   *
   * A disk the inventory does NOT know is refused (cr.12 / review H4, matching
   * the AHR composer): the UI only ever offers inventory ids, so an id that
   * does not resolve is either a typo or hostile input, and handing it to
   * `zpool` as `/dev/disk/by-id/<id>` to fail from the job is the worse
   * answer. An inventory that cannot be read FAILS CLOSED — the same altitude
   * the attach route takes for an unreadable `zpool status` (vdevs.2): nothing
   * about the request is wrong, the node could not answer, so it is a 409 with
   * reason 'unreadable' and no bypass. Callers distinguish the two through
   * {@link ComposableCheck}.
   */
  async function composableDiskProblems(ids: string[]): Promise<ComposableCheck> {
    let inventory: Disk[]
    try {
      const read = await collectDiskInventory(executor, diskIdentityCache, iscsiPaths, mdadmConfPath)
      // cr3: a disk ANAS could not judge is a read that failed (409
      // unreadable), not a disk the request got wrong — `zpool status`
      // unread leaves every disk `unknown`, this node's LUN serials unread
      // leaves every iSCSI disk hands-off.
      const unreadable = inventoryUnreadableFor(read, ids)
      if (unreadable)
        return { unreadable }
      inventory = read.disks
    }
    catch (err: unknown) {
      const detail = err instanceof Error && err.message ? err.message : String(err)
      return { unreadable: `disk inventory could not be read (${detail})` }
    }
    const problems: string[] = []
    for (const id of ids) {
      const disk = inventory.find(d => d.id === id)
      if (!disk) {
        problems.push(`disk '${id}' not found`)
        continue
      }
      if (!isComposableDisk(disk)) {
        problems.push(disk.handsOff
          ? `disk '${id}' is hands-off: ${disk.handsOffReason ?? disk.handsOff}`
          : `disk '${id}' is not available (status: ${disk.status}${disk.poolName ? `, pool '${disk.poolName}'` : ''})`)
      }
    }
    return { problems }
  }

  /**
   * The PARTITION pre-flight (story nf.1, wave-3 node pass D1) — the
   * composability check for a new device named `<disk>-partN`. Before cr.12
   * an id the inventory did not know was skipped and `zpool` alone judged a
   * partition (the vdevs.2 / #66 live proof replaced a log partition by a
   * freed spare partition that way); cr.12 made an unknown id "not found" and
   * cr.36 put that check at both doors, so every partition was refused before
   * ZFS saw it. The inventory lists whole disks only, so a partition is
   * checked on what it is, from three reads:
   *
   *  - `lsblk -J -o NAME,TYPE,PKNAME,MOUNTPOINT <dev>`: the device exists
   *    (exit 32 = "none of specified devices found", a 400), is a `part`,
   *    is not mounted and has nothing stacked on it (a dm/md child);
   *  - the inventory: the disk it sits on (joined by its KERNEL name, so any
   *    by-id alias of the disk resolves) is one ANAS knows and is not
   *    hands-off (iscsi.6: this node's own LUN coming back is never storage).
   *    The disk is NOT required to be `available` — a disk whose other
   *    partitions are pool members is exactly the #66 layout;
   *  - `blkid -p <dev>`: the low-level probe reads the partition itself, not
   *    udev's cache, so a ZFS label (or any filesystem/RAID signature) written
   *    since the last udev event still refuses. Exit 2 = nothing; exit 0 with
   *    only `PART_ENTRY_*` keys = a blank partition (wave-3 capture); exit 8 =
   *    ambivalent, i.e. more than one signature. A blank partition whose
   *    `PART_ENTRY_NAME` is an AHR member or cache slice label is refused
   *    too (cr.57, review M3): AHR still counts it as its pool's.
   *
   * Same altitudes as the whole-disk check: a named problem is a 400, a read
   * that failed is a 409 `unreadable` (fail CLOSED).
   */
  async function partitionDeviceProblems(id: string): Promise<ComposableCheck> {
    const dev = byIdPath(id)
    const probe = await executor.exec(LSBLK, [...PARTITION_PROBE_ARGS, dev])
    if (probe.exitCode === LSBLK_NONE_FOUND)
      return { problems: [`partition '${id}' not found`] }
    if (probe.exitCode !== 0)
      return { unreadable: `partition '${id}' could not be read (lsblk exited ${probe.exitCode}${firstStderrLine(probe.stderr)})` }
    const part = parsePartitionProbe(probe.stdout)
    if (!part)
      return { unreadable: `partition '${id}' could not be read (lsblk's answer could not be parsed)` }
    if (part.type !== 'part')
      return { problems: [`'${id}' is not a partition (lsblk reports type '${part.type}')`] }

    let inventory: Disk[]
    try {
      inventory = await collectDisks(executor, diskIdentityCache, iscsiPaths, mdadmConfPath)
    }
    catch (err: unknown) {
      const detail = err instanceof Error && err.message ? err.message : String(err)
      return { unreadable: `disk inventory could not be read (${detail})` }
    }
    const disk = part.pkname ? inventory.find(d => d.name === part.pkname) : undefined
    if (!disk)
      return { problems: [`partition '${id}' is on a disk the inventory does not know (${part.pkname ?? 'lsblk names no parent disk'})`] }

    // cr3 re-review item 6: hands-off only because this node's LUNs could
    // not be read is an unread fact — 409 unreadable, not a 400.
    if (disk.handsOff === 'iscsi-unverified')
      return { unreadable: `partition '${id}' is on an iSCSI disk that could not be checked against this node's own LUNs (${disk.handsOffReason ?? disk.handsOff})` }
    const problems: string[] = []
    if (disk.handsOff)
      problems.push(`partition '${id}' is on a hands-off disk: ${disk.handsOffReason ?? disk.handsOff}`)
    if (part.mountpoint)
      problems.push(`partition '${id}' is mounted at ${part.mountpoint}`)
    if (part.holders.length > 0)
      problems.push(`partition '${id}' is in use by ${part.holders.join(', ')}`)

    const sig = await executor.exec(BLKID, ['-p', dev])
    if (sig.exitCode === BLKID_FOUND) {
      // cr.57 (review M3): an AHR slice is blank until md writes it — a
      // halted expansion leaves exactly that, and its resume then writes md
      // over whatever ZFS put there. The slice's GPT NAME says whose it is.
      const name = blkidPartEntryName(sig.stdout)
      const ahr = name !== null ? ahrSliceLabelOwner(name) : null
      if (ahr) {
        problems.push(ahr.kind === 'member'
          ? `partition '${id}' carries a member slice label '${name}' of AHR pool '${ahr.pool}' — AHR still counts it as that pool's (an expansion resume writes md onto it); delete or relabel the partition first if it is really free`
          : `partition '${id}' carries a cache slice label '${name}' of AHR pool '${ahr.pool}' — AHR still counts it as that pool's (Detach cache reclaims it); delete or relabel the partition first if it is really free`)
      }
      const found = blkidContentSignatures(sig.stdout)
      if (found.length > 0) {
        // What it IS first (TYPE, a nested PTTYPE), then its name; every key
        // only when the line carries none of those.
        const named = ['TYPE=', 'PTTYPE=', 'LABEL='].flatMap(key => found.filter(f => f.startsWith(key)))
        problems.push(`partition '${id}' carries a signature (${(named.length > 0 ? named : found).join(', ')}) — clear it first if the partition is really free`)
      }
    }
    else if (sig.exitCode === BLKID_AMBIVALENT) {
      problems.push(`partition '${id}' carries more than one signature (blkid -p: ambivalent probing result) — clear it first if the partition is really free`)
    }
    else if (sig.exitCode !== BLKID_NOTHING) {
      return { unreadable: `partition '${id}' could not be probed for signatures (blkid exited ${sig.exitCode}${firstStderrLine(sig.stderr)})` }
    }
    return { problems, diskId: disk.id }
  }

  /** Every disk id a create request names, across all six vdev classes. */
  function createRequestDiskIds(req: CreatePoolRequest): string[] {
    return [
      ...req.dataVdevs.flatMap(v => v.disks),
      ...(req.logVdevs ?? []).flatMap(v => v.disks),
      ...(req.specialVdevs ?? []).flatMap(v => v.disks),
      ...(req.dedupVdevs ?? []).flatMap(v => v.disks),
      ...(req.cacheDisks ?? []),
      ...(req.spareDisks ?? []),
    ]
  }

  /** Stamp `heldByLun` onto every pool a LUN holds — one read for the grid. */
  async function annotatePoolsHeldByLun(pools: PoolSummary[]): Promise<void> {
    if (pools.length === 0)
      return
    const cache = createIscsiClaimCache(executor, iscsiPaths)
    if ((await cache.claims()).length === 0)
      return
    for (const pool of pools) {
      const held = await heldByLun(cache, { pool: pool.name })
      if (held)
        pool.heldByLun = held
    }
  }

  /**
   * The PVE footprint, loaded once per request (story pvepool.1). The ONE
   * answerer for "does PVE own this pool/dataset?" — it replaces the old
   * pool-level `poolPveStorages` helper and carries the system-pool boot facts
   * the hard refusals below need.
   */
  function pveFootprint() {
    return loadPveFootprint(executor, { pveStorageCfg: pveCfgPath })
  }

  /**
   * Every leaf of a pool, for disk cleanup (labelclear + zap) and for the
   * destroy confirm's bound scope (cr.32). Null when `zpool status` cannot be
   * read or does not list the pool — UNREADABLE, never "no leaves": a
   * cleanup destroy is then refused rather than bound to an empty set.
   */
  async function readPoolLeaves(poolName: string): Promise<PoolLeaf[] | null> {
    const statusResult = await executor.exec(ZPOOL, ['status', '-jv'])
    if (statusResult.exitCode !== 0)
      return null
    const pool = parseZpoolStatusPool(statusResult.stdout, poolName)
    return pool ? leavesFromStatus(pool) : null
  }

  // -------------------------------------------------------------------------
  // The pool verbs' guard specs (stories cr.32 and cr.36, WAVE3-DESIGN §2.1,
  // §3, ruling (j)). The route and the job run the SAME gate list against
  // facts each door reads for itself, and every job holds its lock keys
  // (cr.33, §4.2) before it re-reads.
  //
  // One fact, one answer (cr.36): wherever a pool verb asks whether the pool
  // is a SYSTEM pool, the refusal is 409 CONFLICT `system-pool`, and wherever
  // it asks whether PVE uses the pool, the refusal is 409 PVE_MANAGED
  // `pve-managed` — export, destroy, mountpoint, add and remove vdev, and
  // (the PVE question only, cr.47a) attach, replace, raidz expand. Before
  // cr.36 the vdev routes and the mountpoint
  // route answered PVE with 400 VALIDATION_ERROR: nothing about such a
  // request is malformed, the pool's state refuses it, and Principle 14 makes
  // a blocked operation a 409. The ownership question is one too: the pool
  // root OR any storage PVE keeps on the pool (the panel greys the same
  // verbs on any `pveStorages`).
  // -------------------------------------------------------------------------

  /** The per-run reads the pool gates share (one per guard run, never across doors). */
  const poolReads = {
    // cr3: execZpool keeps "zpool is not installed" an answer (ZFS unavailable).
    list: (reads: GuardReads) => reads.once('zpool-list', () => execZpool(executor, ['list', '-j'])),
    footprint: (reads: GuardReads) => reads.once('pve-footprint', () => pveFootprint()),
    claims: (reads: GuardReads) => reads.once('iscsi-claims', async () => createIscsiClaimCache(executor, iscsiPaths)),
    leaves: (reads: GuardReads, pool: string) => reads.once(`pool-leaves:${pool}`, () => readPoolLeaves(pool)),
    /** What a destroy with cleanup wipes and keeps (nf.2/D5) — the scope, the disk keys and the job all read this. */
    cleanup: (reads: GuardReads, pool: string) => reads.once(`pool-cleanup:${pool}`, async () => {
      const leaves = await poolReads.leaves(reads, pool)
      return leaves ? cleanupLeaves(leaves) : null
    }),
    /** `zpool status -jv` — the topology the vdev gates resolve against, and the job's argv after them (cr.36). */
    status: (reads: GuardReads) => reads.once('zpool-status', () => executor.exec(ZPOOL, ['status', '-jv'])),
    getAll: (reads: GuardReads) => reads.once('zpool-get-all', () => executor.exec(ZPOOL, ['get', 'all', '-j'])),
    zfsVersion: (reads: GuardReads) => reads.once('zfs-version', () => detectLocalZfsVersion(executor)),
    composable: (reads: GuardReads, ids: string[]) => reads.once(`composable:${ids.join(' ')}`, () => composableDiskProblems(ids)),
    /** The partition pre-flight (story nf.1) — fresh at each door, like every read here. */
    partition: (reads: GuardReads, id: string) => reads.once(`partition:${id}`, () => partitionDeviceProblems(id)),
    /** The `zpool import` scan — the name an importable guid will carry (cr.64b2-i (P)). */
    importScan: (reads: GuardReads) => reads.once('zpool-import-scan', () => execZpool(executor, ['import'])),
    mountpoints: (reads: GuardReads) => reads.once('pool-mountpoints', () => readPoolMountpoints(executor)),
    // cr.60 (review L26): the WHOLE table (a tmpfs or an armed automount at
    // the path is a mountpoint too — `--real` hid both), read strictly: null
    // is unreadable, and the collision gate refuses on it.
    liveMounts: (reads: GuardReads) => reads.once('findmnt', async () => {
      const text = await readFindmntTable(executor)
      return text === null ? null : parseFindmnt(text)
    }),
    fstab: (reads: GuardReads) => reads.once('fstab', () => fstabFile.readAbsentAsEmpty(fstabPath)),
  }

  /** The object a pool verb acts on: a pool `zpool list` names now. */
  interface PoolObject { name: string }

  /**
   * The SYSTEM-POOL gate (stories pvepool.1 + cr.23): the pool holds this
   * node's boot filesystem or one of its filesystems sits at a system path —
   * a hard 409, no confirm bypass, decided on facts (boot properties, the
   * live mount table), never on the pool's name.
   */
  const poolSystemGate: Gate<PoolObject> = async (pool, reads) => {
    const pve = await poolReads.footprint(reads)
    if (!pve.isSystemPool(pool.name))
      return null
    const refusal = systemPoolRefusalFrom(pve, pool.name)
    return { status: 409, code: 'CONFLICT', reason: refusal.reason, message: refusal.message }
  }

  /** What the PVE refusal says after the fact, per verb family (cr.36: one answer, the verb's own sentence). */
  const PVE_CONSEQUENCE = {
    'export-destroy': 'Exporting or destroying a pool PVE uses is left to PVE — remove the storage in PVE (Datacenter → Storage) first if the pool is meant to go.',
    'reshape': 'PVE owns the topology of the pools it manages: adding, removing, attaching, replacing or widening a vdev of a pool PVE uses is left to PVE.',
    'mountpoint': 'PVE\'s storages sit under the pool\'s mountpoint: moving a pool PVE uses is left to PVE.',
  } as const

  /**
   * The PVE-OWNERSHIP gate (cr.32, every pool-level verb since cr.36; EPICS
   * §2 "PVE territory is read-only and hands-off", DESIGN pvepool.1
   * "pool-level actions on a PVE pool stay hands-off"): a hard 409
   * PVE_MANAGED, no confirm bypass, when PVE owns the pool root OR any
   * storage PVE keeps on the pool — exporting, destroying, reshaping or
   * moving the pool touches a nested storage root (`tank/vmdata`) and every
   * guest disk under it just the same. Both questions go to the ONE ownership
   * answer (`ownershipOf`, the shared `pveOwnership` predicate); the storage
   * paths are the candidates the recursive-verb guard already takes. The
   * panel greys the same verbs on the same pools (any `pveStorages`).
   */
  function poolPveGate(family: keyof typeof PVE_CONSEQUENCE): Gate<PoolObject> {
    return async (pool, reads) => {
      const pve = await poolReads.footprint(reads)
      const storagePaths = (pve.storagesByPool.get(pool.name) ?? [])
        .map(ref => pveStoragePath(ref, pool.name))
        .filter((path): path is string => path !== undefined)
      const owned = pve.ownershipOf(pool.name) ?? pve.ownedDescendant(storagePaths, pool.name)?.ownership ?? null
      if (!owned)
        return null
      return {
        status: 409,
        code: 'PVE_MANAGED',
        reason: 'pve-managed',
        message: `Pool '${pool.name}' is PVE territory: ${owned.reason}. ${PVE_CONSEQUENCE[family]} This refusal has no confirm bypass.`,
      }
    }
  }

  /**
   * The HELD-BY-LUN gate (story iscsi.6): a LUN serving anything on the pool
   * makes export and destroy unsafe NOW — a hard 409, no confirm bypass.
   * ZFS does not reliably refuse `zpool destroy` over a claimed zvol, and its
   * `busy` for an export names nothing `fuser` can find (GT-40/41). Fail-open:
   * no LIO ⇒ nothing held; an unreadable LIO tree is disclosed as an advisory.
   */
  function poolLunGate(action: 'Exporting' | 'Destroying'): Gate<PoolObject> {
    return async (pool, reads) => {
      const held = await heldByLun(await poolReads.claims(reads), { pool: pool.name })
      if (!held)
        return null
      const refusal = heldByLunRefusal(`pool '${pool.name}'`, action, held)
      return { status: 409, code: 'CONFLICT', reason: refusal.reason, message: refusal.message }
    }
  }

  /**
   * The DISK-COMPOSABILITY gate (cr.12, a gate at both doors since cr.36):
   * every disk the verb writes must resolve in the inventory and be
   * composable NOW — a disk that joined a pool, took a partition table or
   * came back as this node's own LUN between the request and the job is
   * refused before `zpool` sees it. Two altitudes, unchanged: named disk
   * problems are a 400; an inventory that cannot be read fails CLOSED as a
   * 409 `unreadable` (`refusing` completes that sentence for the verb).
   */
  function composableGate<O>(ids: string[], refusing: string): Gate<O> {
    return async (_object, reads) => composableRefusal(await poolReads.composable(reads, ids), refusing)
  }

  /** The two altitudes of a composability answer (cr.12): named problems 400, an unreadable read 409. */
  function composableRefusal(check: ComposableCheck, refusing: string): Refusal | null {
    if ('unreadable' in check)
      return { status: 409, code: 'CONFLICT', reason: 'unreadable', message: `${check.unreadable}; ${refusing}` }
    if (check.problems.length > 0)
      return { status: 400, code: 'VALIDATION_ERROR', message: `Ineligible disk selection: ${check.problems.join('; ')}` }
    return null
  }

  /**
   * The NEW-DEVICE gate of the attach family (attach, replace, raidz expand):
   * a whole disk through the inventory's composability check, a by-id
   * partition (`<disk>-partN`, the vdevs.2 / #66 layout) through the
   * partition pre-flight (story nf.1). Both run at both doors (cr.36).
   */
  function newDeviceGate<O>(id: string, refusing: string): Gate<O> {
    if (!PART_BY_ID_RE.test(id))
      return composableGate<O>([id], refusing)
    return async (_object, reads) => composableRefusal(await poolReads.partition(reads, id), refusing)
  }

  /**
   * The MOUNTPOINT gates (story 3.27, identical to the AHR precedent; gates at
   * both doors since cr.36), the ONE list for every door that sets or adopts a
   * ZFS mountpoint (create, mountpoint change, and since cr5.im every stored
   * mountpoint an import would mount): `mp` is not already this pool's
   * mountpoint (`own.self`, the change route only), not a live mount, not
   * claimed in fstab, and not another dataset's mountpoint. Every read fails
   * CLOSED: the live mount table since cr.60 (review L26), the fstab through
   * its owner (an unreadable file throws its 503), and the dataset list since
   * cr5.im (a 3.27 fail-open read once found no collision).
   *
   * `own` names the ONE dataset that is not "another dataset": the pool root
   * being moved (`self`), or the imported dataset whose stored mountpoint is
   * judged (`dataset`: once imported with `-N` it is in the list at that very
   * path). Every other dataset, the imported pool's own siblings, parents and
   * children included, collides at an identical path (cr5.im fold 1, review
   * F1); parent/child PATHS never compare equal, so they pass. The import door
   * folds these sentences into its own refusal and gives its own way through,
   * so with `dataset` they drop the create door's "pick an unused path".
   */
  function mountpointGates<O>(mp: string, own: { self?: string, dataset?: string } = {}): Gate<O>[] {
    const gates: Gate<O>[] = []
    const { self, dataset } = own
    const pickTail = dataset === undefined ? ' — pick an unused path' : ''
    if (self) {
      gates.push(async (_object, reads) => {
        const read = await poolReads.mountpoints(reads)
        return read.code === 'ok' && read.mounts.get(self)?.mountpoint === mp
          ? { status: 400, code: 'VALIDATION_ERROR', message: `'${mp}' is already this pool's mountpoint` }
          : null
      })
    }
    // cr.52 (review H1): the one shared system-path refusal, at every door that
    // sets a mountpoint (pool create and pool mountpoint change both ride this
    // gate list). It is a gate like the collision checks, so the job re-runs it
    // under its lock before the argv reaches `zpool`.
    gates.push(
      mountTargetGate<O>(mp, boundedPathLinkDeps(executor)),
      // cr.52r D3's ZFS half: ZFS mounts for itself here, so the swap-stage
      // check closes the practical avenue — every existing ancestor of the
      // mountpoint must be root-owned and not group/other-writable. Applied to
      // the pool create + mountpoint change doors (and the dataset + import
      // doors); for AHR (btrfs) the daemon's own mount is fd-pinned instead.
      swapStageGate<O>(mp),
      async (_object, reads) => {
        const live = await poolReads.liveMounts(reads)
        if (live === null)
          return { status: 503, code: 'UNAVAILABLE', message: `ANAS could not read the kernel mount table (findmnt), so it cannot check whether '${mp}' is already a mountpoint — nothing was done` }
        return live.some(m => m.target === mp)
          ? { status: 409, code: 'CONFLICT', message: `'${mp}' is already a mountpoint${pickTail}` }
          : null
      },
      async (_object, reads) => fstabMounts.text.hasMount(await poolReads.fstab(reads), mp)
        ? { status: 409, code: 'CONFLICT', message: `'${mp}' is already claimed in fstab${pickTail}` }
        : null,
      async (_object, reads) => {
        const read = await poolReads.mountpoints(reads)
        if (read.code === 'unreadable')
          return { status: 503, code: 'UNAVAILABLE', message: `ANAS could not list the ZFS datasets (zfs list: ${read.reason}), so it cannot check whether '${mp}' is already another dataset's mountpoint; try again once \`zfs list\` answers` }
        if (read.code === 'zfs-unavailable')
          return null
        for (const [name, m] of read.mounts) {
          if (name !== self && name !== dataset && m.mountpoint === mp)
            return { status: 409, code: 'CONFLICT', message: `'${mp}' is already pool '${name}' mountpoint${pickTail}` }
        }
        return null
      },
    )
    return gates
  }

  /**
   * A `zpool status -jv` answer for ONE pool: the parsed pool, or why it is
   * not there (a non-zero exit, or an answer without the pool). The one rule
   * for every door that reads one pool's status, the guard lookups and the
   * jobs' read-backs alike (cr5.zv (b)).
   */
  function poolStatusOf(result: ExecResult, poolName: string): { status: ParsedPoolStatus } | { why: string } {
    const status = result.exitCode === 0 ? parseZpoolStatusPool(result.stdout, poolName) : null
    if (status)
      return { status }
    return { why: result.exitCode === 0 ? 'zpool status no longer reports the pool' : result.stderr.trim() || `zpool status exited with code ${result.exitCode}` }
  }

  /** A job's read-back of one pool's status after its command ({@link poolStatusOf}). */
  async function statusNow(poolName: string): Promise<{ status: ParsedPoolStatus } | { why: string }> {
    return poolStatusOf(await executor.exec(ZPOOL, ['status', '-jv']), poolName)
  }

  /**
   * The guard's `zpool status -jv` read of one pool for a vdev lookup
   * (cr.36r): the parsed pool and the raw answer (the busy state reads it),
   * or the 409 `unreadable` every lookup answers. A truly absent pool was
   * already 404'd by the object view (the `zpool list` read), so a status
   * that fails here is never "not found": it fails CLOSED, and `refusing`
   * ends the sentence for the verb.
   */
  async function guardStatus(reads: GuardReads, poolName: string, refusing: string): Promise<{ status: ParsedPoolStatus, stdout: string } | { refusal: Refusal }> {
    const result = await poolReads.status(reads)
    const read = poolStatusOf(result, poolName)
    if ('why' in read)
      return { refusal: { status: 409, code: 'CONFLICT', reason: 'unreadable', message: `pool ${poolName}'s status could not be read (${read.why}); ${refusing}` } }
    return { status: read.status, stdout: result.stdout }
  }

  /**
   * The existing leaf a mirror-attach or replace names, resolved against the
   * pool's own `zpool status` (story vdevs.1 fix batch) — and, for an attach,
   * the BUSY gate first (3.31: never a second resilver-inducing op mid
   * resilver/reflow; a replace is exempt, it may be replacing the degraded
   * disk). The gate and the job body call this with the same read, so the
   * job hands `zpool` the device the gate just resolved (cr.36: never the
   * request-time path). An unread status fails CLOSED (vdevs.2).
   */
  async function lookupLeaf(reads: GuardReads, poolName: string, existingDiskId: string, replace: boolean): Promise<{ path: string } | { refusal: Refusal }> {
    const read = await guardStatus(reads, poolName, `refusing to ${replace ? 'replace' : 'attach to'} a device it cannot identify`)
    if ('refusal' in read)
      return read
    if (!replace) {
      const busy = parsePoolBusyState(read.stdout, poolName)
      if (busy.busy)
        return { refusal: { status: 409, code: 'CONFLICT', reason: 'busy', message: busyDetail(busy, poolName) } }
    }
    const leaf = resolveLeafDevice(read.status, existingDiskId)
    if (!leaf)
      return { refusal: { status: 400, code: 'VALIDATION_ERROR', message: unknownVdevMessage(poolName, existingDiskId) } }
    if (isVdevRefusal(leaf))
      return { refusal: { status: 400, code: 'VALIDATION_ERROR', message: leaf.message } }
    return { path: leaf.path }
  }

  /**
   * The vdev a remove names, resolved against the pool's own `zpool status`
   * to the token ZFS reports (story vdevs.2), refused when it is unknown,
   * ambiguous, a spare at work, or of a class ZFS cannot simply drop. Gate
   * and job body share the read (cr.36: the job removes the token resolved
   * NOW, never the request-time one).
   */
  async function lookupRemoval(reads: GuardReads, poolName: string, requested: string): Promise<{ resolved: ResolvedVdev } | { refusal: Refusal }> {
    const read = await guardStatus(reads, poolName, 'refusing to remove a vdev it cannot identify')
    if ('refusal' in read)
      return read
    const lookup = resolveVdev(read.status, requested)
    if (!lookup)
      return { refusal: { status: 400, code: 'VALIDATION_ERROR', message: unknownVdevMessage(poolName, requested) } }
    // A name the pool carries but must not act on: it fits more than one leaf
    // (a split by-id device), or it is a spare ZFS has put to work.
    if (isVdevRefusal(lookup))
      return { refusal: { status: 400, code: 'VALIDATION_ERROR', message: lookup.message } }
    if (!isRemovableVdevRole(lookup.role))
      return { refusal: { status: 400, code: 'VALIDATION_ERROR', message: NON_REMOVABLE_VDEV_MESSAGE } }
    return { resolved: lookup }
  }

  /**
   * What Clear errors is about to reset, read from the guard's own
   * `zpool status -jv` (cr5.zv): the pool state, the permanent-error count and
   * list, and every leaf carrying a nonzero counter. A status that cannot be
   * read fails CLOSED with the same 409 the vdev lookups answer — a clear
   * whose counters and file list cannot be journalled is not run blind.
   */
  async function lookupClearPlan(reads: GuardReads, poolName: string): Promise<{ plan: PoolClearPlan } | { refusal: Refusal }> {
    const read = await guardStatus(reads, poolName, 'refusing to clear errors it cannot list')
    return 'refusal' in read ? read : { plan: planPoolClear(read.status) }
  }

  /**
   * The leaf Online names, resolved against the pool's own `zpool status` by
   * the owner the Replace door uses ({@link resolveLeafDevice}, cr5.zv) —
   * shaped like {@link lookupLeaf}, WITHOUT the busy gate: bringing a member
   * back is not a second resilver-inducing op the operator can postpone. The
   * resolution carries the leaf's state, which the gate refuses by. A status
   * that cannot be read fails CLOSED, as every vdev lookup does.
   */
  async function lookupOnlineLeaf(reads: GuardReads, poolName: string, requested: string): Promise<{ leaf: ResolvedLeaf } | { refusal: Refusal }> {
    const read = await guardStatus(reads, poolName, 'refusing to online a device it cannot identify')
    if ('refusal' in read)
      return read
    const leaf = resolveLeafDevice(read.status, requested)
    if (!leaf)
      return { refusal: { status: 400, code: 'VALIDATION_ERROR', message: unknownVdevMessage(poolName, requested) } }
    if (isVdevRefusal(leaf))
      return { refusal: { status: 400, code: 'VALIDATION_ERROR', message: leaf.message } }
    return { leaf }
  }

  /**
   * The detach Detach names, decided by its owner ({@link planDetach},
   * cr5.zv (b)) from the guard's own status read: the gate, the confirm text,
   * the bound scope and the job body all ask this one answer.
   */
  async function lookupDetach(reads: GuardReads, poolName: string, requested: string): Promise<DetachLookup> {
    const read = await guardStatus(reads, poolName, 'refusing to detach a device it cannot identify')
    return 'refusal' in read ? read : planDetach(read.status, parsePoolBusyState(read.stdout, poolName), requested)
  }

  /**
   * The RAIDZ-EXPANSION gates (story 3.31) as one gate, in their order: the
   * target is an existing raidz DATA vdev, the module is OpenZFS ≥ 2.3.0,
   * `feature@raidz_expansion` is enabled, and no resilver or reflow runs.
   */
  function raidzExpandGate(targetVdev: string): Gate<PoolObject> {
    return async (pool, reads) => {
      const poolName = pool.name
      const [read, getResult, version] = await Promise.all([
        guardStatus(reads, poolName, 'refusing to expand a vdev it cannot identify'),
        poolReads.getAll(reads),
        poolReads.zfsVersion(reads),
      ])
      if ('refusal' in read)
        return read.refusal
      const status = read.status

      // The target must be an existing raidz DATA vdev.
      const dataGroup = status.vdevGroups.find(g => g.role === 'data')
      const vdev = dataGroup?.vdevs.find(v => v.name === targetVdev)
      if (!vdev)
        return { status: 404, code: 'NOT_FOUND', message: `Vdev '${targetVdev}' not found in pool '${poolName}'` }
      if (raidzParity(vdev.type) === null)
        return { status: 400, code: 'VALIDATION_ERROR', message: `Vdev '${targetVdev}' is a ${vdev.type}, not a raidz — raidz expansion needs a raidz vdev (attach a mirror leg via existingDiskId instead)` }

      // GATE 1 (version): raidz expansion landed in OpenZFS 2.3.0.
      const featureValue = getResult.exitCode === 0 ? parseZpoolFeature(getResult.stdout, poolName, RAIDZ_EXPANSION_FEATURE) : null
      const capability = buildCapability(version, featureValue)
      if (!capability.moduleSupported)
        return { status: 409, code: 'CONFLICT', reason: 'version', message: `RAIDZ expansion needs OpenZFS ≥ 2.3.0; this node runs ${capability.zfsVersion ?? 'an undetectable version'}. This refusal has no confirm bypass.` }
      // GATE 1b (flag): feature@raidz_expansion must be enabled/active.
      if (!capability.featureEnabled)
        return { status: 409, code: 'CONFLICT', reason: 'flag', message: `Pool '${poolName}' has feature@raidz_expansion ${capability.featureState}. Enable it first with: zpool upgrade ${poolName}` }
      // GATE 2 (busy): no new expansion while a resilver/reflow runs.
      const busy = parsePoolBusyState(read.stdout, poolName)
      if (busy.busy)
        return { status: 409, code: 'CONFLICT', reason: 'busy', message: busyDetail(busy, poolName) }
      // GATE 3 (degraded, cr3 review POOLS-DISKS-M6): the read model refuses a
      // raidz that is not ONLINE (EPICS §2: a hard 409 with no bypass for a
      // degraded array); the door now says the same, so a direct POST or a
      // stale composer cannot widen it. Same sentence, one source.
      if (vdev.state !== 'ONLINE')
        return { status: 409, code: 'CONFLICT', reason: 'degraded', message: `${raidzDegradedDetail(vdev.name, vdev.state)} This refusal has no confirm bypass.` }
      return null
    }
  }

  /**
   * The `disk:` keys of a destroy cleanup's disks, in the INVENTORY's spelling
   * (cr3, review POOLS-DISKS-L10; the cr.57 L14 "one spelling" rule the attach
   * family already follows): ZFS names a leaf by the by-id IT chose (`wwn-...`)
   * while the inventory — and every AHR verb's lock — names the disk by the
   * highest-priority by-id (`ata-...`), so the leaf's whole disk is resolved to
   * its kernel device and back through the same listing the inventory reads.
   * A kernel-named leaf (`/dev/sdb1`) now carries its disk's key too. A
   * listing that could not be read refuses the lock (never a key in the wrong
   * spelling, which would serialise with nothing).
   */
  async function cleanupDiskKeys(wipe: PoolLeaf[]): Promise<string[]> {
    if (wipe.length === 0)
      return []
    const listing = await executor.exec('/usr/bin/ls', ['-la', BY_ID_PREFIX])
    if (listing.exitCode !== 0)
      throw new LockClaimsUnreadableError(`the disk by-id listing could not be read (ls exited ${listing.exitCode}${firstStderrLine(listing.stderr)}), so the disks a cleanup wipes cannot be locked by their inventory ids`)
    const byIdToKernel = parseByIdToKernel(listing.stdout)
    const inventoryId = parseDiskByIdListing(listing.stdout)
    const keys: string[] = []
    for (const leaf of wipe) {
      if (!leaf.wholeDiskId)
        continue
      const kernel = leaf.leafPath.startsWith(BY_ID_PREFIX) ? byIdToKernel.get(leaf.wholeDiskId) : leaf.wholeDiskId
      const id = kernel ? inventoryId.get(kernel) : undefined
      if (id)
        keys.push(id)
      else if (leaf.leafPath.startsWith(BY_ID_PREFIX))
        keys.push(leaf.wholeDiskId)
    }
    return keys
  }

  /** One exclusive `disk:` key per distinct disk id a verb writes, sorted (§4.2). */
  function diskClaims(ids: string[]): LockClaim[] {
    // Two steps on an array we own (`toSorted()` is ES2023; this package targets ES2022).
    const distinct = [...new Set(ids)]
    distinct.sort()
    return distinct.map(id => diskClaim(id))
  }

  /**
   * What still references the pool (story cr.24): one advisory per reference
   * and per unreadable source, plus the LIO-unreadable disclosure (D3: a
   * broken claims read fail-opens to "nothing held", which a node genuinely
   * serving a LUN would look exactly like). Warn, never refuse; the job
   * reports any the confirm did not list.
   */
  async function poolAdvisories(pool: PoolObject, reads: GuardReads): Promise<Advisory[]> {
    const read = await poolReferences(pool.name)
    const advisories: Advisory[] = [
      ...read.refs.map(ref => ({ key: `ref:${poolReferenceKey(ref)}`, warning: poolReferenceWarning(ref) })),
      ...read.unreadableSources.map(src => ({ key: `unreadable:${src.kind}`, warning: poolUnreadableWarning(src, pool.name) })),
    ]
    advisories.push(...(await lioUnreadableAdvisory(await poolReads.claims(reads), 'pool')))
    return advisories
  }

  /**
   * An existing pool as a guard object: the pool `zpool list` names now,
   * bound to its guid (story ident.1 — an export/import swap under the same
   * name is a different pool, so the job fails IDENTITY_MISMATCH and nothing
   * runs). `noun` names the verb in the unreadable-guid refusal. `extend`
   * adds what the verb resolves against the pool as it is NOW (the vdev a
   * remove names, the leaf an attach names): read with the object at each
   * door, so the gate that judges it and the job body that acts on it see
   * the same answer, and the body never acts on the route's.
   */
  function poolObjectView<X extends object = object>(
    poolName: string,
    noun: string,
    extend?: (reads: GuardReads) => Promise<X>,
  ): ObjectView<PoolObject & X> {
    // cr3: when ZFS itself is not available on the node, "not found" says so
    // — a 409 naming it, never a bare 404 or a generic unreadable.
    let zfsMissing: string | null = null
    return {
      what: `Pool '${poolName}'`,
      notFound: () => zfsMissing ? zfsUnavailableRefusal(zfsMissing) : { status: 404, code: 'NOT_FOUND', message: `Pool '${poolName}' not found` },
      read: async (reads) => {
        const list = await poolReads.list(reads)
        const unreadable = listUnreadable(list)
        if (unreadable)
          throw new LockClaimsUnreadableError(unreadable)
        zfsMissing = zfsUnavailableReason(list)
        if (zfsMissing)
          return null
        const pools = parseZpoolList(list.stdout)
        if (!pools.some(p => p.name === poolName))
          return null
        return { name: poolName, ...(extend ? await extend(reads) : {}) } as PoolObject & X
      },
      id: pool => readPoolGuid(executor, pool.name),
      unbound: () => `Could not read the guid of pool '${poolName}' — refusing ${noun} that cannot be bound to it`,
    }
  }

  /**
   * The guard spec of export and destroy (cr.32). `cleanup` (destroy only)
   * binds the leaves the cleanup would wipe as the confirm's scope: a leaf
   * added between the challenge and the job changes what the operator agreed
   * to wipe.
   */
  function poolGuardSpec(poolName: string, verb: 'export' | 'destroy', cleanup = false): GuardSpec<PoolObject & { cleanup?: CleanupLeaves | null }> {
    const action = verb === 'export' ? 'Exporting' : 'Destroying'
    const noun = verb === 'export' ? 'an export' : 'a destroy'
    // nf.2/D5: a cleanup destroy reads what it wipes WITH the object, at each
    // door — the scope binds `wipe`, the confirm lists it, the job wipes it.
    const base = poolObjectView(poolName, noun, async reads => cleanup ? { cleanup: await poolReads.cleanup(reads, poolName) } : {})
    return {
      operation: verb === 'export' ? 'zpool.export' : 'zpool.destroy',
      object: {
        ...base,
        ...(cleanup
          ? {
              scope: async pool => pool.cleanup
                ? { leaves: pool.cleanup.wipe.map(l => l.leafId).sort().join(', ') }
                : null,
            }
          : {}),
        scopeLabels: { leaves: 'the disks to wipe' },
        unbound: part => part === 'scope'
          ? `Could not read the member disks of pool '${poolName}' — refusing a destroy with cleanup that cannot be bound to them`
          : base.unbound(part),
      },
      gates: [poolSystemGate, poolPveGate('export-destroy'), poolLunGate(action)],
      advisories: poolAdvisories,
      // Story cr.33 (§4.2): both verbs are pool-structural and change the
      // namespace — the guid key and the name key, exclusive. A cleanup
      // destroy also writes the member disks: one `disk:` key per whole disk
      // its by-id leaves name (the leaves the scope just bound; same read).
      // A leaf ZFS names by kernel name or another path carries no disk key —
      // the inventory's keys are by-ids, and the job resolves those leaves
      // only after the pool is gone.
      locks: async (pool, bound) => {
        const claims = poolClaims(pool.name, bound.id.guid, 'exclusive', { namespace: true })
        if (!cleanup)
          return claims
        return [...claims, ...diskClaims(await cleanupDiskKeys(pool.cleanup?.wipe ?? []))]
      },
    }
  }

  /**
   * The guard spec of every other verb on an existing pool (cr.36): the pool
   * object bound to its guid, the verb's gates, and its lock keys — the
   * pool's guid key in `mode` (§4.2: exclusive for the pool-structural verbs
   * upgrade, mountpoint, add/remove vdev, attach, replace, raidz expand;
   * shared for scrub, trim and property sets, which change nothing about the
   * pool's shape) plus what the verb adds (the disks it writes, the path it
   * mounts at).
   */
  function poolVerbSpec<X extends object = object>(poolName: string, opts: {
    operation: string
    /** Names the verb in the unreadable-guid refusal: `an upgrade`. */
    noun: string
    /** What the verb resolves against the pool now ({@link poolObjectView}). */
    extend?: (reads: GuardReads) => Promise<X>
    gates?: Gate<PoolObject & X>[]
    mode?: LockMode
    /** Fixed claims, or claims read from the door's own reads (the new device's disk key, cr.57). */
    locks?: LockClaim[] | ((reads: GuardReads) => Promise<LockClaim[]>)
    /** What the confirm binds beside the guid, read from the object at both doors (cr5.zv (b)), with how its keys read. */
    scope?: { read: (object: PoolObject & X) => Record<string, string>, labels: Record<string, string> }
  }): GuardSpec<PoolObject & X> {
    const extra = opts.locks
    const view = poolObjectView(poolName, opts.noun, opts.extend)
    const scope = opts.scope
    return {
      operation: opts.operation,
      object: scope ? { ...view, scope: async object => scope.read(object), scopeLabels: scope.labels } : view,
      gates: opts.gates ?? [],
      locks: async (pool, bound, reads) => [
        ...poolClaims(pool.name, bound.id.guid, opts.mode ?? 'exclusive'),
        ...(typeof extra === 'function' ? await extra(reads) : extra ?? []),
      ],
    }
  }

  /**
   * The `disk:` key of the attach family's new device (cr.33, story nf.1):
   * its own id for a whole disk — the composability gate already required it
   * to BE the inventory's id — and the WHOLE disk's for a by-id partition, so
   * two verbs writing partitions of one disk, or one writing the disk itself,
   * serialise. ONE spelling (cr.57, review L14): the partition's disk key is
   * the inventory id the partition gate resolved from lsblk's PKNAME, never
   * the by-id prefix the caller typed — a `wwn-…-part4` attach and an AHR
   * spare or cache verb on the same disk (which lock the inventory's `ata-…`
   * id, `diskClaim`) take the same key. The locks are read after every gate
   * passed, so the partition read (once per guard run) has resolved the disk;
   * the typed prefix is only a fallback no passing request reaches.
   */
  function newDeviceLocks(id: string): LockClaim[] | ((reads: GuardReads) => Promise<LockClaim[]>) {
    if (!PART_BY_ID_RE.test(id))
      return diskClaims([id])
    return async (reads) => {
      const check = await poolReads.partition(reads, id)
      return diskClaims(['diskId' in check && check.diskId ? check.diskId : id.replace(PART_BY_ID_RE, '')])
    }
  }

  /** The gates add and remove vdev run first (pvepool.1): the system pool AND PVE. The attach family asks only PVE ({@link ATTACH_FAMILY_GATES}, cr.47a). */
  const RESHAPE_GATES: Gate<PoolObject>[] = [poolSystemGate, poolPveGate('reshape')]

  /**
   * The attach family's topology gates (cr.47a, operator ruling 2026-10-15):
   * attach, replace and raidz-expand answer only the PVE question. Before
   * wave 3 these verbs ran no topology gate at all (WAVE3-DESIGN §2.2), and a
   * verb the API allowed is not newly restricted on a SYSTEM pool — cr.36's
   * system-pool gate came off. The PVE-ownership gate stays (standing
   * "PVE territory is read-only and hands-off" ruling), and add/remove vdev
   * keep both, as they had them before wave 3.
   */
  const ATTACH_FAMILY_GATES: Gate<PoolObject>[] = [poolPveGate('reshape')]

  /** A pool that does not exist yet: the name a create claims. */
  interface NewPool { name: string }

  /**
   * The create's name gate: no imported pool carries the name (the system is
   * the source of truth). A listing that could not be read refuses 503 (L22) —
   * a failed `zpool list` is never "the name is free"; only zpool's own
   * "no pools available" empty keeps its honest-empty pass.
   */
  const poolNameFreeGate: Gate<NewPool> = async (pool, reads) => {
    const list = await poolReads.list(reads)
    const unreadable = listUnreadable(list)
    if (unreadable)
      return { status: 503, code: 'UNAVAILABLE', message: `Could not verify that the name '${pool.name}' is free: ${unreadable} — refusing a create that must never be told a name is free by a read that could not see` }
    const zfsMissing = zfsUnavailableReason(list)
    if (zfsMissing)
      return zfsUnavailableRefusal(zfsMissing)
    const pools = parseZpoolList(list.stdout)
    return pools.some(p => p.name === pool.name)
      ? { status: 409, code: 'CONFLICT', message: `Pool '${pool.name}' already exists` }
      : null
  }

  /**
   * The create's guard spec (cr.36): the name is the object (nothing else
   * exists yet), the gates are the name, the mountpoint and every disk, and
   * the job holds the name key, the mount path and every disk it writes.
   */
  function createSpec(req: CreatePoolRequest): GuardSpec<NewPool> {
    const ids = createRequestDiskIds(req)
    // cr.52r D5: a pool created WITHOUT `-m` mounts at ZFS's own default,
    // `/<name>` — the refusal and the collision gates run on that effective
    // mountpoint, never on "none" (a pool named `home` would silently mount at
    // `/home` otherwise). The mountpoint-change door's explicit `mp` is
    // unchanged (`mountpointGates(mp, { self })`).
    const mountpoint = req.mountpoint ?? `/${req.name}`
    return {
      operation: 'zpool.create',
      object: {
        what: `Pool '${req.name}'`,
        read: async () => ({ name: req.name }),
        id: async pool => ({ pool: pool.name }),
        unbound: () => `Could not bind the create of pool '${req.name}'`,
      },
      gates: [
        poolNameFreeGate,
        ...mountpointGates<NewPool>(mountpoint),
        composableGate<NewPool>(ids, 'refusing to compose disks it cannot identify'),
      ],
      locks: async () => [
        znameClaim(req.name),
        mountClaim(normalizeMountpointPath(mountpoint)),
        ...diskClaims(ids),
      ],
    }
  }

  /**
   * The import's guard spec (cr.36): no gate beyond the schema (§2.1), but
   * the job holds the namespace — the name key for an import by name; for an
   * import by guid, the guid key (the key the pool carries once imported)
   * BESIDE the name key the pool will carry, so an import serialises with an
   * export, destroy or create of the same pool or name (cr.64b2-i (P)).
   */
  function importSpec(req: ImportPoolRequest): GuardSpec<{ target: string }> {
    const target = req.name ?? req.guid!
    return {
      operation: 'zpool.import',
      object: {
        what: req.name ? `Pool '${target}'` : `the pool with guid ${target}`,
        read: async () => ({ target }),
        id: async object => ({ target: object.target }),
        unbound: () => `Could not bind the import of '${target}'`,
      },
      // cr.52r D4: the altroot itself runs the mount-target refusal (a `-R /etc`
      // import would land the root dataset's default at `/etc`) AND the
      // swap-stage ancestor check (ZFS mounts for itself after the import). The
      // STORED mountpoints are gated in the job (they are only knowable once
      // the pool is imported), which exports the pool again if any is refused.
      gates: [
        mountTargetGate<{ target: string }>(req.altroot, boundedPathLinkDeps(executor)),
        swapStageGate<{ target: string }>(req.altroot),
      ],
      locks: async (_object, _bound, reads) => {
        if (req.name)
          return [znameClaim(req.name)]
        // cr.64b2-i (P): read the NAME the guid will carry from the `zpool
        // import` scan (the same listing GET /pools/import reads) and hold it
        // exclusive beside the guid key — a create or an import of that name
        // must serialise with this import. A scan with nothing parseable and a
        // non-zero exit is a read that could not see the importable set (a
        // pool locked by another host blocks the scan while ZFS still prints
        // the other pools); the door refuses 503 rather than claim the guid
        // alone. A scan that names no pool for the guid holds the guid key
        // only — the import cannot follow a name this listing can show, and
        // the job's re-read refuses STATE_CHANGED if one appears by its turn.
        const scan = await poolReads.importScan(reads)
        if (scan.exitCode !== 0 && !scan.stdout.trim())
          throw new LockClaimsUnreadableError(`the importable pools could not be listed (zpool import: ${scan.stderr.trim() || `exit ${scan.exitCode}`}), so the name the pool with guid ${target} will carry cannot be locked against`)
        const name = parseImportScan(scan.stdout).find(p => p.guid === target)?.name
        return name
          ? [zpoolClaim(target, 'exclusive', name), znameClaim(name)]
          : [zpoolClaim(target, 'exclusive', target)]
      },
    }
  }

  /**
   * A gate's answer inside a job body that re-resolves what the gate just
   * resolved from the same read (cr.36). It cannot refuse there — the gate
   * passed on these very facts — but if it ever did, the job fails with the
   * gate's own code rather than acting on a guess.
   */
  function refused(refusal: Refusal): never {
    throw new GuardRefusalError(refusal)
  }

  /**
   * ident.1: give every leaf that names no whole disk (a by-partuuid, by-path
   * or by-vdev path) its kernel device and whole disk from `lsblk`, read
   * while the pool still exists. Unresolvable leaves keep no whole disk and
   * are never zapped.
   */
  async function resolveLeafDisks(leaves: PoolLeaf[]): Promise<PoolLeaf[]> {
    const out: PoolLeaf[] = []
    for (const leaf of leaves) {
      if (leaf.wholeDiskId) {
        out.push(leaf)
        continue
      }
      const r = await executor.exec(LSBLK, ['-J', '-o', 'NAME,PKNAME,TYPE', leaf.leafPath])
      const dev = r.exitCode === 0 ? parseLsblkLeaf(r.stdout) : null
      out.push(dev
        ? { ...leaf, leafKernel: dev.kernel, wholeDiskId: dev.wholeKernel, wholeDiskPath: `/dev/${dev.wholeKernel}` }
        : leaf)
    }
    return out
  }

  server.get('/pools', async (_request, reply) => {
    // cr3: every zpool read goes through execZpool — no binary is ZFS
    // unavailable, another spawn failure an unreadable (503), never a 500.
    const [listResult, statusResult, byIdResult, lsblkDiscardResult, upgradeResult, pve, poolMounts] = await Promise.all([
      execZpool(executor, ['list', '-j']),
      execZpool(executor, ['status', '-jv']),
      // by-id → kernel map, to canonicalize pool leaves for the discard probe.
      executor.exec('/usr/bin/ls', ['-la', '/dev/disk/by-id/']),
      // Per-device discard capability (Epic 4.12 Trim gating). Fail-open.
      executor.exec('/usr/bin/lsblk', LSBLK_DISCARD_ARGS),
      // Pools with supported-but-disabled features (Epic 4.12 Upgrade gating).
      // `zpool upgrade` (no args) has no -j; text-parsed. Fail-open.
      execZpool(executor, ['upgrade']),
      // Read-only PVE storage detection (Epic 3.25). Fail-open: off-PVE hosts
      // and parse errors yield an empty map, so this never breaks GET /pools.
      // The footprint service reads storage.cfg WITH the ZFS mountpoint map
      // (dir storages resolve) and the boot facts (system pools).
      pveFootprint(),
      // The pool ROOT dataset's mountpoint + mounted flag (story 3.27 — the
      // grid's Mount column). Fail-open: an old/absent zfs leaves the field off.
      readPoolMountpoints(executor).then(shownMountpoints),
    ])

    // The honest empty ("no pools available") is []; a listing that could not
    // be read is 503, never "no pools" (cr3, review POOLS-DISKS-M4). ZFS not
    // available on the node is [] with `zfsUnavailable`, the statement the
    // panel shows (cr3 review item 1).
    const unreadableList = listUnreadable(listResult)
    if (unreadableList) {
      reply.code(503)
      return { error: { code: 'UNAVAILABLE', message: `The pools could not be listed: ${unreadableList}` } }
    }
    const zfsMissing = zfsUnavailableReason(listResult)
    if (zfsMissing)
      return { data: [], zfsUnavailable: zfsMissing }
    if (listResult.exitCode !== 0)
      return { data: [] }

    const listData = parseZpoolList(listResult.stdout)
    // A status that could not be read leaves every pool's scan, trim and
    // health facts unknown (cr3) — never idle / unsupported.
    const statusAnswer = readZpoolStatusAnswer(statusResult)
    const statusData = 'pools' in statusAnswer ? statusAnswer.pools : []

    // Build a lookup from status data
    const statusByName = new Map(statusData.map(s => [s.name, s]))

    // Trim capability (Epic 4.12): resolve each pool's leaves to their whole-disk
    // kernel name and ask lsblk whether that device advertises discard. All
    // fail-open — a failed probe just leaves trimSupported false.
    const byIdToKernel = byIdResult.exitCode === 0
      ? parseByIdToKernel(byIdResult.stdout)
      : new Map<string, string>()
    const capableKernels = lsblkDiscardResult.exitCode === 0
      ? parseDiscardCapableKernels(lsblkDiscardResult.stdout)
      : new Set<string>()

    // Upgrade availability (Epic 4.12): pools with disabled features. `zpool
    // upgrade` exits 0 whether or not any pool needs upgrading; a non-zero exit
    // (probe failure) → null: every upgradeAvailable unknown (cr3, never false).
    const upgradablePools = upgradeResult.exitCode === 0
      ? parseZpoolUpgrade(upgradeResult.stdout)
      : null
    // Whether a "no discard-capable leaf" answer is a reading (cr3): the leaves
    // come from status, their kernel names from the by-id map, and the discard
    // columns from lsblk; with any of those unread, "false" is unknown.
    const trimReadsComplete = byIdResult.exitCode === 0 && lsblkDiscardResult.exitCode === 0 && isDiscardTable(lsblkDiscardResult.stdout)

    // Collect a pool's leaf devices (id + path) from its parsed topology — the
    // SAME all-classes walk the destroy cleanup uses, so a pool whose only
    // discard-capable device sits in a log/special/dedup vdev is still read as
    // trim-capable (vdevs.1 consumer audit).
    const leavesOf = (status: (typeof statusData)[number] | undefined): LeafRef[] =>
      status ? allVdevLeaves(status) : []

    // Merge list (sizes) with status (state, scan, health) into PoolSummary
    const pools: PoolSummary[] = listData.map((pool) => {
      const status = statusByName.get(pool.name)
      const scanning = status?.scan?.state === 'SCANNING'
      const mount = poolMounts.get(pool.name)
      const trim = poolTrimSupported(leavesOf(status), byIdToKernel, capableKernels)
      // cr3 (operator ruling 2026-11-14): a name PoolName refuses is listed
      // with its marker; the panel offers no verb on it.
      const unmanaged = unmanagedPoolName(pool.name)
      // Pool-root PVE ownership (pvepool.1 review fix 3): the SAME per-request
      // footprint as pveStorages asks about the pool's ROOT dataset, so a
      // system pool, a bare-path storage root, a dir storage on the root, and
      // the config-unreadable state are all visible in the grid. An ANAS pool
      // root is outside the footprint and carries no `pve` at all.
      const pveOwned = poolStamp(pve, pool.name)
      return {
        ...pool,
        state: status?.state ?? pool.state,
        // cr5.zv: the permanent-error count, from the SAME parsed status the
        // scan facts come from. Unknown when status could not be read or did
        // not report the pool — never 0 from a read nobody made.
        errorCount: status?.errorCount ?? null,
        // Unknown when status could not be read or did not report the pool.
        scanRunning: status ? scanning : null,
        // scanFunction is meaningful only while a scan is actually running — the
        // UI keys "Stop Scrub" (SCRUB only, never a RESILVER) off it.
        ...(scanning && status?.scan && { scanFunction: status.scan.function }),
        // A capable leaf found is a reading; "none found" is one only when
        // every read behind it answered.
        trimSupported: trim || (status && trimReadsComplete) ? trim : null,
        upgradeAvailable: upgradablePools ? upgradablePools.has(pool.name) : null,
        ...(status?.health && { health: status.health }),
        // Pool root mountpoint (story 3.27) — the Mount column. Absent ⇒ omitted.
        ...(mount && { mountpoint: mount.mountpoint, mounted: mount.mounted }),
        pveStorages: pve.storagesByPool.get(pool.name) ?? [],
        ...(pveOwned && { pve: pveOwned }),
        ...(unmanaged && { unmanaged }),
      }
    })

    // Story iscsi.6: which pools a LUN is holding, so the grid can grey Destroy
    // and Export with the reason in the tooltip rather than letting the operator
    // discover it from a 409. ONE claims read for the whole grid — never one per
    // row — and additive: a pool nothing holds carries no field at all.
    await annotatePoolsHeldByLun(pools)

    return { data: pools }
  })

  server.get<{ Params: { name: string } }>('/pools/:name', async (request, reply) => {
    const poolName = request.params.name

    const [statusResult, listResult, getResult, pve, poolMounts] = await Promise.all([
      execZpool(executor, ['status', '-jv']),
      execZpool(executor, ['list', '-j']),
      execZpool(executor, ['get', 'all', '-j']),
      // Read-only PVE storage detection (Epic 3.25) — fail-open (see GET /pools).
      // The footprint service always passes the ZFS mountpoint map, so a `dir`
      // storage backed by a dataset resolves here too (pvepool.1).
      pveFootprint(),
      // Pool root mountpoint + mounted flag (story 3.27) — fail-open.
      readPoolMountpoints(executor).then(shownMountpoints),
    ])

    // cr3 (review POOLS-DISKS-M4 / INVENTED-STATE-M8): 404 only when BOTH
    // readable listings say the pool is not there; a read that failed — or two
    // that disagree — is 503, never "not found" for a live pool. ZFS not
    // available on the node is the 409 naming it.
    const zfsMissing = zfsUnavailableReason(listResult) ?? zfsUnavailableReason(statusResult)
    if (zfsMissing) {
      const refusal = zfsUnavailableRefusal(zfsMissing)
      reply.code(refusal.status)
      return { error: { code: refusal.code, reason: refusal.reason, message: refusal.message } }
    }
    const statusAnswer = readZpoolStatusAnswer(statusResult)
    const unreadableList = listUnreadable(listResult)
    const unreadable = [
      ...('unreadable' in statusAnswer ? [statusAnswer.unreadable] : []),
      ...(unreadableList ? [unreadableList] : []),
    ]
    if (unreadable.length > 0) {
      reply.code(503)
      return { error: { code: 'UNAVAILABLE', message: `Pool '${poolName}' could not be read: ${unreadable.join('; ')}` } }
    }
    const status = 'pools' in statusAnswer ? statusAnswer.pools.find(p => p.name === poolName) ?? null : null
    const listPool = listResult.exitCode === 0
      ? parseZpoolList(listResult.stdout).find(p => p.name === poolName)
      : undefined
    if (!status && !listPool) {
      reply.code(404)
      return { error: { code: 'NOT_FOUND', message: `Pool '${poolName}' not found` } }
    }
    if (!status || !listPool) {
      reply.code(503)
      return { error: { code: 'UNAVAILABLE', message: `Pool '${poolName}' could not be read: zpool ${status ? 'list' : 'status'} did not report it while zpool ${status ? 'status' : 'list'} did (it may be being imported or exported); try again` } }
    }

    // Parse properties — the pool exists, so a property read that failed or
    // does not name it is unreadable, not "not found".
    const properties = getResult.exitCode === 0
      ? parseZpoolGet(getResult.stdout, poolName)
      : null
    if (!properties) {
      reply.code(503)
      return { error: { code: 'UNAVAILABLE', message: `Pool '${poolName}' could not be read: zpool get all -j ${getResult.exitCode !== 0 ? `exited ${getResult.exitCode}${firstStderrLine(getResult.stderr)}` : 'did not report it'}` } }
    }

    // Pool-root PVE ownership (pvepool.1 review fix 3) — the same per-request
    // footprint asks about the pool's ROOT dataset, so the detail view carries
    // the same verdict the list does. Absent for an ANAS pool.
    const pveOwned = poolStamp(pve, poolName)
    // cr3 (operator ruling 2026-11-14): a pool whose name PoolName refuses is
    // still READ — the detail is a read of the node, no argv carries the name
    // here — and carries the same marker the list does, so the panel shows it
    // read-only with the rename sentence instead of a verb that 400s.
    const unmanaged = unmanagedPoolName(poolName)

    const detail: PoolDetail = {
      name: poolName,
      ...(unmanaged && { unmanaged }),
      state: status.state,
      guid: status.guid,
      size: listPool.size,
      allocated: listPool.allocated,
      free: listPool.free,
      fragmentation: listPool.fragmentation,
      capacity: listPool.capacity,
      dedupRatio: listPool.dedupRatio,
      ...(status.health && { health: status.health }),
      errorCount: status.errorCount,
      errorList: status.errorList,
      vdevGroups: status.vdevGroups,
      scan: status.scan,
      properties,
      // Pool root mountpoint (story 3.27) — prefills the Change mount prompt.
      ...(poolMounts.get(poolName) && {
        mountpoint: poolMounts.get(poolName)!.mountpoint,
        mounted: poolMounts.get(poolName)!.mounted,
      }),
      pveStorages: pve.storagesByPool.get(poolName) ?? [],
      ...(pveOwned && { pve: pveOwned }),
    }

    return { data: detail }
  })

  server.post<{ Params: { name: string } }>('/pools/:name/scrub', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = ScrubRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid scrub request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const { action } = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.36: exists at the route, the same pool (guid) in the job, and
    // the pool's guid key SHARED — a scrub changes nothing about the pool's
    // shape, but an export or destroy queued beside it waits for it.
    const spec = poolVerbSpec(poolName, { operation: 'zpool.scrub', noun: 'a scrub', mode: 'shared' })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const args = action === 'stop'
      ? ['scrub', '-s', '--', poolName]
      : ['scrub', '--', poolName]

    const job = jobQueue.submit(
      'zpool.scrub',
      { ...identity, params: { pool: poolName, action } },
      guarded(spec, pre, async () => {
        const result = await executor.exec('/usr/sbin/zpool', args)
        if (result.exitCode !== 0) {
          throw new Error(result.stderr.trim() || `zpool scrub exited with code ${result.exitCode}`)
        }
        return null
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Trim a pool's SSDs (Epic 4.12). Trim is a safe online operation like scrub —
  // no confirmation gate. `start` issues a trim; `cancel` (-c) stops one.
  server.post<{ Params: { name: string } }>('/pools/:name/trim', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = TrimPoolRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid trim request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const { action } = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.36: as scrub — exists, the same pool in the job, guid key shared.
    const spec = poolVerbSpec(poolName, { operation: 'zpool.trim', noun: 'a trim', mode: 'shared' })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const args = action === 'cancel'
      ? ['trim', '-c', '--', poolName]
      : ['trim', '--', poolName]

    const job = jobQueue.submit(
      'zpool.trim',
      { ...identity, params: { pool: poolName, action } },
      guarded(spec, pre, async () => {
        const result = await executor.exec('/usr/sbin/zpool', args)
        if (result.exitCode !== 0) {
          throw new Error(result.stderr.trim() || `zpool trim exited with code ${result.exitCode}`)
        }
        return null
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Clear a pool's error counters (cr5.zv) — `zpool clear <pool>`. It resets
  // every leaf's READ/WRITE/CKSUM counters; it does NOT remove the
  // permanent-error list (ZFS keeps it until the damaged files, and any
  // snapshot holding them, are deleted and a scrub has finished), and the job
  // says so when a count survives. The operator ruled it works on EVERY pool:
  // it changes no topology, so it carries none of the topology gates
  // (RESHAPE_GATES / ATTACH_FAMILY_GATES). It still runs the house guard —
  // the pool exists, the job re-reads the SAME pool (guid), and the guid key
  // is held EXCLUSIVE: a clear can bring a FAULTED leg back with a resilver,
  // so it serialises with the structural verbs that touch the pool's shape.
  server.post<{ Params: { name: string } }>('/pools/:name/clear', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    const spec = poolVerbSpec(poolName, {
      operation: 'zpool.clear',
      noun: 'a clear',
      extend: async reads => ({ clear: await lookupClearPlan(reads, poolName) }),
      gates: [async pool => 'refusal' in pool.clear ? pool.clear.refusal : null],
    })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      'zpool.clear',
      { ...identity, params: { pool: poolName } },
      guarded(spec, pre, async (pool) => {
        // The plan is the job door's OWN re-read (cr.36): the counters and the
        // file list journalled below are what ZFS reports now, never the
        // route's snapshot.
        const plan = 'refusal' in pool.clear ? refused(pool.clear.refusal) : pool.clear.plan

        // (b) ONE journal entry — journald is the audit log; no file of ours.
        // It carries the pool, the counters about to be reset and the FULL
        // damaged-file list (or the reason ZFS could not list it), so the
        // record survives whatever ZFS reports after the clear.
        server.log.info(
          {
            event: 'zpool.clear',
            pool: poolName,
            state: plan.state,
            errorCount: plan.errorCount,
            cleared: plan.counters,
            ...(plan.errorList.kind === 'files' ? { files: plan.errorList.files } : {}),
            ...(plan.errorList.kind === 'unavailable' ? { filesUnavailable: plan.errorList.reason } : {}),
          },
          `zpool clear ${poolName}: resetting ${plan.counters.length} device counter${plan.counters.length === 1 ? '' : 's'}; ${plan.errorCount} permanent error${plan.errorCount === 1 ? '' : 's'} listed`,
        )

        // (c) `zpool clear` under the executor's `zpool clear` budget (a
        // suspended pool must not hold the job for ever).
        const result = await executor.exec(ZPOOL, ['clear', '--', poolName])
        if (result.exitCode !== 0) {
          throw new Error(clearFailedMessage(
            poolName,
            plan.state,
            result.stderr.trim() || `zpool clear exited with code ${result.exitCode}`,
          ))
        }

        // (e) Read the status BACK: the counters and the file list the result
        // reports are ZFS's answer after the clear, never the exit code's
        // promise. A read that fails is a failure that says the clear ran.
        const after = await statusNow(poolName)
        if ('why' in after)
          throw new Error(clearReadBackMessage(poolName, after.why))
        const afterStatus = after.status

        // (f)+(g) The result, then a job WARNING when permanent errors survive
        // (cr5.jw: a completed job's operator sentences ride `warnings`).
        const clearResult: PoolClearResult = {
          pool: poolName,
          stateBefore: plan.state,
          stateAfter: afterStatus.state,
          cleared: plan.counters,
          permanentErrors: afterStatus.errorCount,
          // 'none' is an EMPTY list (ZFS lists no damaged files); only an
          // unreadable errlist is null — "could not read" never stands in for
          // "none" (states, not strings / result code, not None).
          files: afterStatus.errorList.kind === 'unavailable'
            ? null
            : afterStatus.errorList.kind === 'files' ? afterStatus.errorList.files : [],
        }
        if (afterStatus.errorCount > 0)
          clearResult.warnings = [clearStillListsMessage(poolName, afterStatus.errorCount)]
        return clearResult
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Bring a pool member back online (cr5.zv) — `zpool online <pool> <leaf>`.
  // The request names ONE vdev (the same {@link VdevRequest} remove takes); it
  // is resolved against the pool's own status by the Replace door's owner, so
  // the argv carries the leaf path ZFS itself reports, never the request's
  // spelling. Works on EVERY pool (the operator's ruling: it changes no
  // topology), so no topology gate; the house guard still binds the pool (the
  // job re-reads the SAME guid) and holds the guid key exclusive. Refusals by
  // the leaf's STATE run at both doors: ONLINE and FAULTED are 409s naming the
  // way out, a spare is a 400, and OFFLINE/REMOVED/UNAVAIL are allowed. The
  // job succeeds only when the read-back shows the leaf ONLINE.
  server.post<{ Params: { name: string } }>('/pools/:name/vdevs/online', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = VdevRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid online request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const requestedVdev = bodyParsed.data.vdev

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    const spec = poolVerbSpec(poolName, {
      operation: 'zpool.online',
      noun: 'an online',
      extend: async reads => ({ online: await lookupOnlineLeaf(reads, poolName, requestedVdev) }),
      gates: [async pool => 'refusal' in pool.online
        ? pool.online.refusal
        : onlineLeafRefusal(poolName, requestedVdev, pool.online.leaf.state)],
    })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      'zpool.online',
      { ...identity, params: { pool: poolName, vdev: requestedVdev } },
      guarded(spec, pre, async (pool) => {
        // The leaf the JOB's own re-read resolved (cr.36): the argv carries the
        // path ZFS reports now, and the gate above refused a leaf that changed
        // state while the job waited.
        const leaf = 'refusal' in pool.online ? refused(pool.online.refusal) : pool.online.leaf
        const jobStartedAt = Date.now()

        const result = await executor.exec(ZPOOL, ['online', '--', poolName, leaf.path])
        if (result.exitCode !== 0) {
          throw new Error(onlineFailedMessage(
            poolName,
            requestedVdev,
            result.stderr.trim() || `zpool online exited with code ${result.exitCode}`,
          ))
        }

        // `zpool online` exits 0 even when it only warns that a faulted leaf
        // stays faulted (G3), so the exit code is never the answer: read the
        // pool back and look at THAT leaf.
        const after = await statusNow(poolName)
        if ('why' in after)
          throw new Error(onlineReadBackMessage(poolName, after.why))
        const afterStatus = after.status
        const afterLeaf = resolveLeafDevice(afterStatus, leaf.path)
        if (!afterLeaf || isVdevRefusal(afterLeaf))
          throw new Error(onlineLeafUnknownMessage(poolName, requestedVdev))
        if (afterLeaf.state !== 'ONLINE')
          throw new Error(onlineStillNotMessage(poolName, requestedVdev, afterLeaf.state))

        const onlineResult: VdevOnlineResult = {
          pool: poolName,
          vdev: requestedVdev,
          state: 'ONLINE',
          resilver: resilverAfterOnline(afterStatus.scan, jobStartedAt),
        }
        return onlineResult
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Detach a disk from a mirror or a spare slot (cr5.zv (b)) — `zpool detach
  // <pool> <leaf>`. Narrowed by the operator's ruling (2026-12-12): Replace
  // alone swaps a failed disk, so ANAS detaches only a mirror leg ZFS reports
  // FAULTED, REMOVED, UNAVAIL or OFFLINE while the mirror keeps a healthy leg,
  // the leaf a hot spare stands in for (the spare stays), and the hot spare
  // once that leaf is ONLINE again (it goes back to the spare list). Never a
  // working leg, never the last good copy, never during a resilver; no force.
  // Replace's pool rule: refused on a pool PVE manages (ATTACH_FAMILY_GATES).
  // Confirm-gated: the code binds the pool's guid and, as the scope, the disk
  // and what remains, so a pool that changed between the confirm and the job
  // is refused, never acted on. The job proves the result from the read-back.
  server.post<{ Params: { name: string } }>('/pools/:name/vdevs/detach', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = VdevRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid detach request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const requestedVdev = bodyParsed.data.vdev

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    const spec = poolVerbSpec(poolName, {
      operation: 'zpool.detach',
      noun: 'a detach',
      extend: async reads => ({ detach: await lookupDetach(reads, poolName, requestedVdev) }),
      gates: [...ATTACH_FAMILY_GATES, async pool => 'refusal' in pool.detach ? pool.detach.refusal : null],
      scope: { read: pool => detachScope(pool.detach), labels: { device: 'the disk', outcome: 'what happens' } },
    })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const routePlan = 'refusal' in pre.object.detach ? refused(pre.object.detach.refusal) : pre.object.detach.plan
    if (!guardConfirm(confirmStore, request, reply, spec, pre, {
      validated: { pool: poolName, vdev: requestedVdev },
      address: ['pool'],
      presentationOnly: POOL_DETACH_PRESENTATION_ONLY,
      message: routePlan.message,
      warnings: [routePlan.remains],
    })) {
      return reply
    }

    const job = jobQueue.submit(
      'zpool.detach',
      { ...identity, params: { pool: poolName, vdev: requestedVdev } },
      guarded(spec, pre, async (pool) => {
        // The plan the JOB's own re-read decided, bound to what the operator
        // confirmed (the scope): the argv carries the path ZFS reports now.
        const plan = 'refusal' in pool.detach ? refused(pool.detach.refusal) : pool.detach.plan
        const result = await executor.exec(ZPOOL, ['detach', '--', poolName, plan.path])
        if (result.exitCode !== 0)
          throw new Error(detachFailedMessage(poolName, plan, result.stderr.trim() || `zpool detach exited with code ${result.exitCode}`))
        // `zpool detach` returns once the change is synced (captured: the
        // read straight after shows it), so one read decides.
        const after = await statusNow(poolName)
        if ('why' in after)
          throw new Error(detachReadBackMessage(poolName, plan, after.why))
        const back = detachReadBack(after.status, plan, requestedVdev)
        if ('failure' in back)
          throw new Error(back.failure)
        return back.result
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Upgrade a pool's feature flags (Epic 4.12) — one-way. Enabling feature flags
  // is IRREVERSIBLE: the pool may no longer import on an older ZFS or another OS,
  // so this is confirmation-gated like destroy.
  server.post<{ Params: { name: string } }>('/pools/:name/upgrade', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.36 (§2.1 "pool upgrade"): the confirm binds the pool's guid,
    // not only its name, and the job re-reads it — an export/import swap
    // under the same name between the confirm and the job is
    // IDENTITY_MISMATCH and the other pool is never upgraded. Structural:
    // the guid key, exclusive.
    const spec = poolVerbSpec(poolName, { operation: 'zpool.upgrade', noun: 'an upgrade' })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    if (!guardConfirm(confirmStore, request, reply, spec, pre, {
      validated: { pool: poolName },
      address: ['pool'],
      presentationOnly: POOL_UPGRADE_PRESENTATION_ONLY,
      message: `Upgrading pool '${poolName}' enables new ZFS feature flags`,
      warnings: [
        'Enabling feature flags is one-way — the pool may no longer be importable on older ZFS versions or other systems.',
      ],
    })) {
      return reply
    }

    const job = jobQueue.submit(
      'zpool.upgrade',
      { ...identity, params: { pool: poolName } },
      guarded(spec, pre, async () => {
        const result = await executor.exec('/usr/sbin/zpool', ['upgrade', '--', poolName])
        if (result.exitCode !== 0) {
          throw new Error(result.stderr.trim() || `zpool upgrade exited with code ${result.exitCode}`)
        }
        return null
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Whitelist of user-settable pool properties and their allowed values
  // (Principle 5 — structured operations, not command passthrough). Booleans
  // are expressed to zpool as 'on'/'off'. ashift is creation-only and is
  // deliberately absent so a request to change it is rejected as invalid.
  const SETTABLE_POOL_PROPS: Record<string, readonly string[]> = {
    autoexpand: ['on', 'off'],
    autoreplace: ['on', 'off'],
    autotrim: ['on', 'off'],
    failmode: ['wait', 'continue', 'panic'],
  }

  server.put<{ Params: { name: string } }>('/pools/:name', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = UpdatePoolPropertiesRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid property update: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const { properties } = bodyParsed.data

    // Reject any property that is not settable (e.g. ashift) or any
    // out-of-range value before we touch the system.
    for (const [prop, value] of Object.entries(properties)) {
      const allowed = SETTABLE_POOL_PROPS[prop]
      if (!allowed) {
        reply.code(400)
        return { error: { code: 'VALIDATION_ERROR', message: `Property '${prop}' is not settable` } }
      }
      if (!allowed.includes(value)) {
        reply.code(400)
        return { error: { code: 'VALIDATION_ERROR', message: `Invalid value '${value}' for property '${prop}'` } }
      }
    }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.36: exists, the same pool in the job, guid key shared (a
    // property set does not reshape the pool).
    const spec = poolVerbSpec(poolName, { operation: 'zpool.set', noun: 'a property change', mode: 'shared' })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const changes = Object.entries(properties)

    const job = jobQueue.submit(
      'zpool.set',
      { ...identity, params: { pool: poolName, properties } },
      guarded(spec, pre, async (_pool, { updateProgress }) => {
        for (const [prop, value] of changes) {
          updateProgress(`Setting ${prop}=${value} on ${poolName}`)
          // cr.12: deliberately NO `--` here — `zpool set` rejects it outright
          // (probed: "invalid option '-'"). Injection is bounded by the
          // SETTABLE_POOL_PROPS whitelist + PoolName param validation.
          const result = await executor.exec('/usr/sbin/zpool', ['set', `${prop}=${value}`, poolName])
          if (result.exitCode !== 0) {
            throw new Error(result.stderr.trim() || `zpool set ${prop}=${value} exited with code ${result.exitCode}`)
          }
        }
        return null
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Change a pool's mountpoint (story 3.27 — retconned from AHR's mountpoint
  // flow, parallel construction). The ZFS mountpoint is a NATIVE dataset
  // property, so the mechanics differ honestly from AHR: the job is `zfs set
  // mountpoint=<path> <pool>` — ZFS unmounts and remounts itself and NO fstab is
  // written anywhere. Child datasets that inherit their mountpoint move with the
  // pool root; a child with its own explicit mountpoint stays put. Confirm-gated
  // (409 → 202). ANAS-managed pools only: a PVE-managed pool (story 3.25) is
  // hands-off — a hard 409 PVE_MANAGED since cr.36 (a 400 before).
  server.put<{ Params: { name: string } }>('/pools/:name/mountpoint', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = PoolMountpointRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid mountpoint request: ${bodyParsed.error.issues[0]?.message}` } }
    }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // The mountpoint is canonicalised ONCE at the door with the lock key's own
    // normaliser (cr.36r, mirroring 0ef1284e): `/mnt//x` and `/mnt/x` are one
    // directory, so the reserved check, every collision gate, the confirm
    // signature, the lock key and the `zfs set` argv all carry one spelling.
    const mp = normalizeMountpointPath(bodyParsed.data.mountpoint)
    // cr.52r doc ruling: /mnt/pve and / answer through the shared refusal —
    // the ONE 409 code (reason system-mount-target, the PVE-territory sentence
    // for /mnt/pve), like every other door that sets a mountpoint, instead of
    // this request-only 400.

    // Story cr.36 (§2.1 "pool mountpoint": every gate was request-time only).
    // One gate list at both doors: the system-pool hard 409 (pvepool.1 +
    // cr.23), the PVE hard 409 PVE_MANAGED (3.25 — the same answer every
    // pool verb gives since cr.36), not already this pool's mountpoint, and
    // the collision checks (live mount, fstab, another dataset). The job
    // holds the pool's guid key and the target path's `mount:` key, so a
    // mount or another pool moving onto the same path waits and is then
    // refused by the re-run collision gate.
    const spec = poolVerbSpec(poolName, {
      operation: 'zpool.mountpoint',
      noun: 'a mountpoint change',
      gates: [poolSystemGate, poolPveGate('mountpoint'), ...mountpointGates<PoolObject>(mp, { self: poolName })],
      locks: [mountClaim(normalizeMountpointPath(mp))],
    })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const current = shownMountpoints(await readPoolMountpoints(executor)).get(poolName)
    const currentMp = current?.mountpoint ?? null

    // Child datasets that inherit the pool root move with it; those with their
    // OWN explicit mountpoint stay put. The confirm text states both honestly.
    const explicitChildren = await readExplicitChildMountpoints(executor, poolName)
    const fromLabel = currentMp ?? `pool '${poolName}'`
    const warnings = [
      `Child datasets that inherit their mountpoint move with the pool root — their paths change from under '${fromLabel}' to under '${mp}'.`,
      current?.mounted === false
        ? `Pool '${poolName}' is not currently mounted; ZFS will set the property and mount it at '${mp}'.`
        : `ZFS briefly unmounts the pool and its inheriting datasets during the change — open files there will block it (retry after closing them).`,
    ]
    if (explicitChildren.length > 0) {
      const list = explicitChildren.slice(0, 5).map(c => `${c.name} → ${c.value}`).join(', ')
      const more = explicitChildren.length > 5 ? `, and ${explicitChildren.length - 5} more` : ''
      warnings.push(`${explicitChildren.length} child dataset(s) set their own explicit mountpoint (${list}${more}) — these stay where they are.`)
    }

    // Story cr.36: the code signs the whole validated request (the pool and
    // the normalised path) plus the pool's guid — a confirm minted for one
    // pool never moves another of the same name.
    if (!guardConfirm(confirmStore, request, reply, spec, pre, {
      validated: { pool: poolName, mountpoint: mp },
      address: ['pool'],
      presentationOnly: POOL_MOUNTPOINT_PRESENTATION_ONLY,
      message: `Changing pool '${poolName}' mountpoint${currentMp ? ` from '${currentMp}'` : ''} to '${mp}' remounts it and its inheriting datasets`,
      warnings,
    })) {
      return reply
    }

    const job = jobQueue.submit(
      'zpool.mountpoint',
      { ...identity, params: { pool: poolName, mountpoint: mp } },
      guarded(spec, pre, async () => {
        // ZFS-native: `zfs set mountpoint` unmounts and remounts the dataset (and
        // every inheriting descendant) itself — no fstab, no manual mount/umount.
        const result = await executor.exec(ZFS, ['set', '--', `mountpoint=${mp}`, poolName])
        if (result.exitCode !== 0) {
          // `zfs set mountpoint` unmounts to move — a busy pool blocks it; name
          // the holders (3.29). Path comes from the ZFS error (`cannot unmount`).
          const base = result.stderr.trim() || `zfs set mountpoint exited with code ${result.exitCode}`
          throw new Error(await enrichBusyError(executor, base, undefined, iscsiPaths))
        }
        return { pool: poolName, mountpoint: mp }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  server.post('/pools', async (request, reply) => {
    const bodyParsed = CreatePoolRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid create request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const req = bodyParsed.data

    // SAFETY (story 3.22): a special or dedup vdev holds pool-wide metadata — if
    // it dies, the whole pool is lost. Reject a non-redundant (stripe) one at the
    // boundary; we never pass -f to force it. Defense-in-depth behind the
    // composer's own gating.
    for (const cls of ['special', 'dedup'] as const) {
      const vdevs = cls === 'special' ? req.specialVdevs : req.dedupVdevs
      for (const vdev of vdevs ?? []) {
        if (!isRedundantSpec(vdev)) {
          reply.code(400)
          return { error: { code: 'VALIDATION_ERROR', message: `A ${cls} vdev must be redundant (mirror or raidz) — a single-disk or striped ${cls} vdev would risk the entire pool` } }
        }
      }
    }

    for (const vdev of req.logVdevs ?? []) {
      const problem = logVdevProblem(vdev)
      if (problem) {
        reply.code(400)
        return { error: { code: 'VALIDATION_ERROR', message: problem } }
      }
    }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Mountpoint override (story 3.27), the request-only half (WAVE3-DESIGN
    // §3.2): never in PVE's namespace, never `/`. `-m` is passed verbatim to
    // `zpool create`; ZFS owns the mount. (AbsolutePath already refused
    // relative paths and `legacy`/`none` at parse — this is the mounted-pool
    // flow only.) The path is canonicalised ONCE here with the lock key's own
    // normaliser (cr.36r, mirroring 0ef1284e) — the reserved check, the
    // collision gates, the confirm signature, the lock key and the `-m` argv
    // all carry the one spelling, so `/mnt//x` never slips past a check that
    // `/mnt/x` would fail.
    if (req.mountpoint !== undefined) {
      const raw = req.mountpoint
      const mp = normalizeMountpointPath(raw)
      // cr.52r doc ruling: /mnt/pve and / answer through the shared refusal
      // (ONE 409, reason system-mount-target) like every other setting door.
      req.mountpoint = mp
    }

    // Story cr.36 (§2.1 "pool create": disk eligibility, the name and the
    // mountpoint were request-time only). One gate list at both doors, in the
    // order the route always asked: the name is free (the system is the
    // source of truth), the mountpoint collides with nothing (a live mount,
    // fstab, another dataset), and every disk resolves in the inventory AND
    // is composable (D4 + cr.12: the GT-43 loop-back LUN is blank SCSI to the
    // kernel and to zpool — only the inventory's hands-off tag knows; an id
    // the inventory does not know is refused; an unreadable inventory fails
    // CLOSED). The job holds the name key, the mount path and every disk it
    // writes, so two creates naming one disk run one after the other and the
    // second is refused by its re-run composability gate.
    const spec = createSpec(req)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    // cr.12 (H4 step 4): `-f` on create is a label-overwrite — confirm-gated
    // like upgrade; a request without force never reaches the confirm. cr.36
    // (§5.1): the code signs the WHOLE validated request — the disks, the
    // vdev layout, the properties and the normalised mountpoint, not only the
    // name — so a code minted for one layout never forces another.
    if (req.force) {
      if (!guardConfirm(confirmStore, request, reply, spec, pre, {
        validated: { ...req },
        address: ['name'],
        presentationOnly: POOL_CREATE_PRESENTATION_ONLY,
        message: `Force-creating pool '${req.name}' is destructive`,
        warnings: [
          'Forcing the create overwrites any existing filesystem or pool labels on the selected disks.',
        ],
      })) {
        return reply
      }
    }

    const args = buildCreateArgs(req)

    const job = jobQueue.submit(
      'zpool.create',
      { ...identity, params: { pool: req.name, vdevs: req.dataVdevs.length } },
      guarded(spec, pre, async () => {
        // cr.34 (WAVE3-DESIGN §6.3): `zpool create` discards every device
        // first (no -K) — minutes on large SSDs; 30 min, not the job's 300 s.
        const result = await executor.exec('/usr/sbin/zpool', args, { timeoutMs: 1_800_000 })
        if (result.exitCode !== 0) {
          throw new Error(result.stderr.trim() || `zpool create exited with code ${result.exitCode}`)
        }
        // PVE parity (PVE/API2/Disks/ZFS.pm, their fix for Proxmox bug #2554) and
        // issue #22: zpool.cache alone is not a reliable boot import, so enable
        // the pool's own zfs-import@<pool>.service as a second, independent path.
        // Best-effort — the pool exists, so a systemctl hiccup only warns.
        const warning = await syncZfsImportUnit(executor, req.name, 'enable')
        return warning ? { warnings: [warning] } : null
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- Story 3.7: scan for importable pools (read, synchronous) -----------
  // GET /pools/import lists pools available to import (`zpool import` no args).
  // A read, not a mutation, so it returns 200 { data } synchronously — no job.
  server.get('/pools/import', async (_request, reply) => {
    const scanResult = await execZpool(executor, ['import'])
    // cr3: ZFS not available on the node — nothing can be imported; say so.
    const zfsMissing = zfsUnavailableReason(scanResult)
    if (zfsMissing)
      return { data: [], zfsUnavailable: zfsMissing }
    // `zpool import` with no importable pools prints its "no pools available
    // to import" sentence on stderr and nothing on stdout: the honest empty.
    // Any other non-zero exit with nothing on stdout is a scan that could not
    // be read — 503, never "no importable pools" (cr3, pools-panel review).
    if (!scanResult.stdout.trim()) {
      if (scanResult.stderr.trim() === ZPOOL_IMPORT_NONE || scanResult.exitCode === 0)
        return { data: [] }
      reply.code(503)
      return { error: { code: 'UNAVAILABLE', message: `The importable pools could not be listed: zpool import exited ${scanResult.exitCode}${firstStderrLine(scanResult.stderr)}` } }
    }
    // cr3: a block with no id is not offered; the scan says it could not be read.
    const scan = scanImportBlocks(scanResult.stdout)
    return {
      data: scan.pools,
      ...(scan.unreadable.length > 0 && { unreadableEntries: scan.unreadable.map(name => `the scan entry for '${name}' carries no pool id and cannot be imported from here`) }),
    }
  })

  // --- Story 3.7: import a pool by name or guid ---------------------------
  server.post('/pools/import', async (request, reply) => {
    const bodyParsed = ImportPoolRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid import request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const req = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    const target = req.name ?? req.guid!

    // Story cr.36: no gate beyond the schema (§2.1 "pool import"), but the
    // import runs on the guard so its job holds the namespace it changes
    // (the name key, or the guid key for an import by guid).
    const spec = importSpec(req)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    // cr.12 (H4 step 4): `-f` on import can mount a pool that is still ACTIVE
    // on another host — confirm-gated like upgrade; a request without force
    // never reaches the confirm. cr.36 (§5.1): the code signs the WHOLE
    // validated request — `altroot` included, which the cr.12 code left out —
    // so a code minted for one import never forces another.
    if (req.force) {
      if (!guardConfirm(confirmStore, request, reply, spec, pre, {
        validated: {
          ...(req.name !== undefined ? { name: req.name } : {}),
          ...(req.guid !== undefined ? { guid: req.guid } : {}),
          force: true,
          ...(req.altroot !== undefined ? { altroot: req.altroot } : {}),
        },
        address: ['name', 'guid'],
        presentationOnly: POOL_IMPORT_PRESENTATION_ONLY,
        message: `Force-importing '${target}' can corrupt a pool that is still active elsewhere`,
        warnings: [
          'Forcing the import may import a pool that is active on another host, which can corrupt it.',
        ],
      })) {
        return reply
      }
    }

    const args = ['import', '-N']
    if (req.force)
      args.push('-f')
    if (req.altroot)
      args.push('-R', req.altroot)
    args.push('--', target)

    const job = jobQueue.submit(
      'zpool.import',
      { ...identity, params: { target, force: req.force ?? false } },
      guarded(spec, pre, async (object, ctx) => {
        // cr.52r D4: the import is done as `zpool import -N` FIRST (import, no
        // mount); the pool's STORED mountpoints are read with
        // `zfs get -H -r -o name,property,value mountpoint,canmount <pool>`
        // (the value is already altroot-prefixed by the `-R`), and every
        // dataset whose effective mountpoint the refusal refuses FAILS the job
        // BEFORE any dataset is mounted — the pool is exported again so nothing
        // is left half-imported. This argv sequence is pinned by the cr.52r
        // tests.
        // cr.52s-b (1): a `zpool list` the job cannot read before the `-N`
        // import refuses the job 503 UNAVAILABLE naming the read and nothing is
        // imported — never "no pools" (a failed BEFORE listing would turn
        // `after - before` into every pool the second listing names, and a
        // refusal would then export them all — cr.52r defect 1).
        const before = await importListedNames(`the currently imported pools could not be listed for the import of '${target}'`)

        const result = await execZpool(executor, args)
        if (result.exitCode !== 0) {
          // cr3: ZFS not available on the node fails the import with the
          // plain statement (409 zfs-unavailable), nothing imported.
          const zfsMissing = zfsUnavailableReason(result)
          if (zfsMissing)
            throw new GuardRefusalError(zfsUnavailableRefusal(zfsMissing))
          throw new Error(result.stderr.trim() || `zpool import exited with code ${result.exitCode}`)
        }

        // The ONLY pool this job imported — by name the request's pool (a
        // `zpool import <name>` imports exactly it); by guid the name the
        // post-import listing gives, falling back to the name the cr.64b2-i
        // scan predicted for the guid. Never "everything the second listing
        // names that the first did not" (cr.52r defect 1).
        let pools: string[]
        if (req.name) {
          pools = [req.name]
        }
        else {
          let after: string[]
          try {
            after = await importListedNames(`the imported pools could not be listed after importing by guid ${target}`)
          }
          catch (readFailed) {
            // cr.52s-b (3): an import by GUID whose post-import listing cannot
            // be read fails CLOSED — there is no `zpool import` (the real one)
            // without a gate read. The imported-unmounted pool is exported
            // again (CHECKED, item 2) so the op is never left half-done, then
            // the read's refusal is the job's. The name to export is the one the
            // `zpool import` scan the job door read predicted the guid would
            // carry; a guid the scan named nothing for has no name to export,
            // and the refusal says the state the node is in.
            const scan = await poolReads.importScan(ctx.reads)
            const scanName = parseImportScan(scan.stdout).find(p => p.guid === target)?.name
            if (!scanName) {
              throw new Error(`${(readFailed as Error).message}. The pool imported by guid ${target} could not be exported because a name to export could not be read (the import scan listed no pool for the guid) — it is still imported unmounted; run \`zpool list\`, find the pool, and export it manually`)
            }
            await exportImportedAgain(scanName, [])
            throw readFailed
          }
          const imported = after.filter(name => !before.includes(name))
          // The guid's name is only knowable once the pool is imported; the
          // `zpool import` scan the job door read (cr.64b2-i) names exactly it,
          // and the diff answers when the scan named nothing.
          const scan = await poolReads.importScan(ctx.reads)
          const scanName = parseImportScan(scan.stdout).find(p => p.guid === target)?.name
          pools = scanName ? [scanName] : imported
          // cr.52s-b review (Opus 2026-10-17): with no scan name the diff must
          // name EXACTLY one newcomer. None is a listing that did not see the
          // pool the `-N` import just made — gating over nothing would run the
          // real (mounting) import with no gate read. Two or more is another
          // import or create landing in the same window (it holds other keys):
          // gating and exporting them all would export a pool this job never
          // imported and leave it exported. Either way no name is known for the
          // guid, so nothing is exported and the job refuses naming the state.
          if (pools.length !== 1) {
            const seen = pools.length === 0
              ? 'the post-import listing names no new pool'
              : `the post-import listing names ${pools.length} new pools (${pools.map(p => `'${p}'`).join(', ')}) and which one carries the guid cannot be told`
            throw new Error(`Import refused — the pool with guid ${target} was imported unmounted (-N), but the import scan named no pool for the guid and ${seen}, so its stored mountpoints could not be gated and nothing was mounted or exported. It is still imported unmounted; run \`zpool list -o name,guid\`, find the pool with guid ${target}, and export it with \`zpool export <name>\` before retrying`)
          }
        }

        // Gate every dataset's effective mountpoint BEFORE any mount. cr.52s-b
        // (5): `canmount` rides the SAME `zfs get` — one read, `-o
        // name,property,value` over `mountpoint,canmount` (a row per property
        // per dataset), and a dataset whose `canmount` is `off` is SKIPPED: it
        // never mounts at import, so its stored mountpoint (however dangerous)
        // is not a path ZFS will take. Exactly one pool is imported here (by
        // name the request's; by guid the one name checked above).
        const pool = pools[0]!
        const z = await executor.exec(ZFS, ['get', '-H', '-r', '-o', 'name,property,value', 'mountpoint,canmount', '--', pool])
        if (z.exitCode !== 0) {
          // cr.52s-b (4): a failed `zfs get` after the `-N` import exports the
          // pool again (CHECKED, item 2) and refuses naming the read — the op
          // is never left half-imported.
          await exportImportedAgain(pool, [])
          throw new Error(`could not read the stored mountpoints of '${pool}' before mounting it (zfs get: ${z.stderr.trim() || `exit ${z.exitCode}`}) — the pool was exported again, so nothing was left half-imported; fix the reason the read failed and retry`)
        }
        const datasets = new Map<string, { mountpoint: string, canmount: string }>()
        for (const line of z.stdout.split('\n')) {
          const [name, property, value] = line.split('\t')
          if (!name || (property !== 'mountpoint' && property !== 'canmount'))
            continue
          const row = datasets.get(name) ?? { mountpoint: '', canmount: '' }
          if (property === 'mountpoint')
            row.mountpoint = value?.trim() ?? ''
          else
            row.canmount = value?.trim() ?? ''
          datasets.set(name, row)
        }
        // cr.70 (b): a read that could not see never says safe. An exit-0
        // `zfs get` that names no mountpoint row for the POOL ROOT itself
        // (empty stdout, or rows for children only) gates NOTHING — the loop
        // below would find nothing to check and the mounting import would
        // run. Real zfs always prints the root's two rows, so this output
        // means the read did not see the pool it was asked about: it is the
        // cr.52s-b (4) case arrived at by another door — export the pool
        // again (CHECKED, item 2) and refuse, naming the read.
        if (!datasets.get(pool)?.mountpoint) {
          await exportImportedAgain(pool, [])
          throw new Error(`could not read the stored mountpoints of '${pool}' before mounting it (zfs get exited 0 but its output named no mountpoint for '${pool}' itself) — the pool was exported again, so nothing was left half-imported; fix the reason the read came back blind and retry`)
        }
        // cr5.im: every mountable stored mountpoint (already altroot-prefixed
        // by the `-R`, so the path judged is the path it will mount at) runs
        // the ONE gate list create and the mountpoint change run — the
        // system-path refusal and the swap-stage check (cr.52r D1-D3), a live
        // mountpoint, an fstab line, another dataset's mountpoint — with the
        // dataset's own row not counted as "another" (cr5.im fold 1: its
        // siblings are). OpenZFS mounts over
        // an existing mount (overlay=on), so a collision is refused here. A
        // read that could not see (503, or a read that throws) refuses the
        // whole import; every refusal exports the pool again first.
        const refused: string[] = []
        const refusedMountpoints: string[] = []
        const doneSentence = 'ANAS imported the pool without mounting it (-N) and exported it again, so ZFS mounted nothing'
        for (const [name, row] of datasets) {
          const value = row.mountpoint
          if (row.canmount === 'off' || value === '' || value === 'none' || value === 'legacy' || value === '-')
            continue
          let refusal: Refusal | null
          try {
            refusal = await runGates(mountpointGates<{ target: string }>(value, { dataset: name }), object, ctx.reads)
          }
          catch (readFailed) {
            await exportImportedAgain(pool, [])
            throw new GuardRefusalError({ status: 503, code: 'UNAVAILABLE', message: `ANAS refused to import pool '${pool}' because its mountpoint check could not read what it needs (${(readFailed as Error).message}); ${doneSentence}. Fix that read and import the pool again` })
          }
          if (refusal?.status === 503) {
            await exportImportedAgain(pool, [])
            throw new GuardRefusalError({ status: 503, code: 'UNAVAILABLE', message: `ANAS refused to import pool '${pool}': ${refusal.message}. ${doneSentence}. Fix that read and import the pool again` })
          }
          if (refusal) {
            refused.push(`dataset '${name}' at '${value}' (${refusal.message})`)
            refusedMountpoints.push(value)
          }
        }
        if (refused.length > 0) {
          // cr.52s-b (2): the undo export CHECKS its exit — a failed export
          // fails the job with the export's stderr, that the pool is STILL
          // imported (with -N, unmounted), at which mountpoint it would mount,
          // and what to run — never "exported again".
          await exportImportedAgain(pool, refusedMountpoints)
          throw new GuardRefusalError({
            status: 409,
            code: 'CONFLICT',
            message: `ANAS refused to import pool '${pool}' because ZFS would mount ${refused.join('; ')}. ${doneSentence}. `
              + `To import it, give each refused dataset another mountpoint at the shell (\`zpool import -N ${pool}\`, then \`zfs set mountpoint=<new path> <dataset>\`, then \`zpool export ${pool}\`) or clear what the reason names, then import the pool again`,
          })
        }

        // All effective mountpoints passed: export and re-import WITHOUT `-N`
        // (the original argv) so ZFS mounts the pool's datasets exactly as the
        // request meant — the same behavior the single non-`-N` import had.
        const e = await executor.exec('/usr/sbin/zpool', ['export', pool])
        if (e.exitCode !== 0)
          throw new Error(`could not re-export '${pool}' for a mounted import: ${e.stderr.trim() || `exit ${e.exitCode}`}`)
        const mountArgs = ['import']
        if (req.force)
          mountArgs.push('-f')
        if (req.altroot)
          mountArgs.push('-R', req.altroot)
        mountArgs.push('--', target)
        const mountResult = await executor.exec('/usr/sbin/zpool', mountArgs)
        if (mountResult.exitCode !== 0)
          throw new Error(mountResult.stderr.trim() || `zpool import exited with code ${mountResult.exitCode}`)

        // PVE parity (PVE/API2/Disks/ZFS.pm, their fix for Proxmox bug #2554) and
        // issue #22: an imported pool needs its zfs-import@<pool>.service enabled
        // too — zpool.cache alone is not a reliable boot import. cr5.im: not
        // for an altroot import (the unit's owner decides and says why).
        const warning = await bootImportAfterImport(executor, pool, req.altroot)
        return warning ? { warnings: [warning] } : null
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  /**
   * The names of the currently imported pools — the read behind the import's
   * before/after listing. A listing that could not be seen NEVER answers "no
   * pools": it refuses 503 UNAVAILABLE naming the `zpool list` read
   * (cr.52s-b (1)(3)) — "nothing there" from a failed BEFORE listing would
   * turn `after - before` into every pool the second listing names and a
   * refusal would then export them all (cr.52r defect 1).
   */
  async function importListedNames(what: string): Promise<string[]> {
    const listResult = await executor.exec(ZPOOL, ['list', '-j'])
    if (listResult.exitCode !== 0) {
      throw new GuardRefusalError({
        status: 503,
        code: 'UNAVAILABLE',
        message: `${what} (zpool list: ${listResult.stderr.trim() || `exit ${listResult.exitCode}`})`,
      })
    }
    return parseZpoolList(listResult.stdout).map(p => p.name)
  }

  /**
   * The CHECKED undo of an import the gate refused (cr.52s-b (2)): the pool the
   * job left imported-unmounted (`-N`) is exported again, and an export that
   * exits non-zero FAILS the job with the export's stderr and a sentence that
   * says the pool is STILL imported (with `-N`, unmounted), at which mountpoint
   * it would mount, and what to run — never the old "exported again". `mounts`
   * are the refused stored mountpoints the gate just read; a pool whose
   * mountpoints were never read (the ZFS get failed too) names none, and the
   * sentence says the state it is in.
   */
  async function exportImportedAgain(pool: string, mounts: readonly string[]): Promise<void> {
    const e = await executor.exec(ZPOOL, ['export', pool])
    if (e.exitCode === 0)
      return
    const at = mounts.length > 0 ? ` and would mount at ${mounts.map(m => `'${m}'`).join(' and ')}` : ''
    throw new Error(`could not export '${pool}': ${e.stderr.trim() || `exit ${e.exitCode}`}. The pool is STILL IMPORTED (with -N it was imported unmounted${at}); run \`zpool export ${pool}\` once nothing holds it and retry`)
  }

  // Add a vdev to an existing pool (stories 3.11, 3.21, 3.22). Expands the pool
  // by appending a new top-level vdev in the requested role/class. `stripe` is
  // our synthetic type — bare disks with no redundancy keyword; every other type
  // prepends its ZFS keyword. cache/spare carry bare `disks`; data/log/special/
  // dedup carry a redundant `vdev` (data may still be a bare stripe).
  //   data    → zpool add <pool> [<type>] <disks…>
  //   log     → zpool add <pool> log [<type>] <disks…>
  //   special → zpool add <pool> special <type> <disks…>   (redundant only)
  //   dedup   → zpool add <pool> dedup <type> <disks…>      (redundant only)
  //   cache   → zpool add <pool> cache <disks…>
  //   spare   → zpool add <pool> spare <disks…>
  server.post<{ Params: { name: string } }>('/pools/:name/vdevs', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = AddVdevRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid add-vdev request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const { role, vdev, disks } = bodyParsed.data

    // SAFETY (story 3.22): a special/dedup vdev whose loss loses the whole pool
    // must be redundant. Reject a stripe (or single-disk) one at the boundary;
    // never pass -f. Mirrors the create-path check.
    if ((role === 'special' || role === 'dedup') && vdev && !isRedundantSpec(vdev)) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `A ${role} vdev must be redundant (mirror or raidz) — a single-disk or striped ${role} vdev would risk the entire pool` } }
    }
    const logProblem = role === 'log' && vdev ? logVdevProblem(vdev) : null
    if (logProblem) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: logProblem } }
    }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.36 (§2.1 "add vdev": every gate was request-time only). One
    // gate list at both doors: the topology gates every reshape asks (the
    // system-pool hard 409, the PVE hard 409 PVE_MANAGED — PVE owns the
    // topology of the pools it manages), then the composability of every
    // disk the add writes (D4 + cr.12: a hands-off loop-back LUN or a
    // non-available disk is never composed in, whatever the role; an id the
    // inventory does not know is refused; an unreadable inventory fails
    // CLOSED). The job holds the pool's guid key and every disk's key.
    const candidateIds = role === 'cache' || role === 'spare' ? (disks ?? []) : vdev!.disks
    const spec = poolVerbSpec(poolName, {
      operation: 'zpool.add',
      noun: 'an add',
      gates: [...RESHAPE_GATES, composableGate<PoolObject>(candidateIds, 'refusing to compose disks it cannot identify')],
      locks: diskClaims(candidateIds),
    })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    // Build the argv by role. The schema guarantees cache/spare carry `disks`
    // and data/log/special/dedup carry `vdev`.
    let args: string[]
    let jobDisks: string[]
    let jobType: string
    if (role === 'cache' || role === 'spare') {
      const diskIds = disks ?? []
      args = ['add', '--', poolName, role, ...diskIds.map(byIdPath)]
      jobDisks = diskIds
      jobType = role
    }
    else {
      const v = vdev!
      const head = ['add', '--', poolName]
      // log/special/dedup prepend their class keyword; data has none.
      if (role === 'log' || role === 'special' || role === 'dedup')
        head.push(role)
      // vdevSpecArgs applies the shared stripe→bare / else→keyword rule + disks.
      args = [...head, ...vdevSpecArgs(v)]
      jobDisks = v.disks
      jobType = v.type
    }

    const job = jobQueue.submit(
      'zpool.add',
      { ...identity, params: { pool: poolName, role, type: jobType, disks: jobDisks } },
      guarded(spec, pre, async () => {
        const result = await executor.exec('/usr/sbin/zpool', args)
        if (result.exitCode !== 0) {
          throw new Error(result.stderr.trim() || `zpool add exited with code ${result.exitCode}`)
        }
        return null
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Remove a cache, log or spare vdev (story vdevs.2) — the add path's twin.
  // ZFS drops these three classes instantly: the L2ARC is a throw-away copy,
  // the ZIL flushes and logging reverts into the pool, and an unused spare
  // holds nothing. So this is a PLAIN job — no confirm code, nothing is
  // destroyed. data/special/dedup removal is device evacuation, a different
  // operation ANAS does not offer, and it is refused up front with one
  // sentence.
  //
  // The request names ONE vdev the way the pool view shows it — a leaf (by-id
  // name, by-id partition basename, or short kernel name) or a top-level vdev
  // name (`mirror-1`, a mirrored log). The daemon resolves that against the
  // pool's own `zpool status` and hands `zpool remove` the token ZFS itself
  // reports, so the argv never carries a name the user typed.
  server.post<{ Params: { name: string } }>('/pools/:name/vdevs/remove', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = RemoveVdevRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid remove-vdev request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const requestedVdev = bodyParsed.data.vdev

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.36 (§2.1 "remove vdev": every gate request-time only, and the
    // job used the request-time token). One gate list at both doors: the
    // topology gates (system pool, PVE), then the vdev the pool's own status
    // resolves NOW (the object carries the lookup) — the job removes the
    // token its own re-read resolved, so a vdev that went away, became
    // ambiguous or was put to work as a spare while the job waited is
    // refused, never guessed at.
    const spec = poolVerbSpec(poolName, {
      operation: 'zpool.remove',
      noun: 'a remove',
      extend: async reads => ({ removal: await lookupRemoval(reads, poolName, requestedVdev) }),
      gates: [...RESHAPE_GATES, async pool => 'refusal' in pool.removal ? pool.removal.refusal : null],
    })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const routeRole = 'resolved' in pre.object.removal ? pre.object.removal.resolved.role : null
    const job = jobQueue.submit(
      'zpool.remove',
      { ...identity, params: { pool: poolName, vdev: requestedVdev, role: routeRole } },
      guarded(spec, pre, async (pool) => {
        const resolved = 'refusal' in pool.removal ? refused(pool.removal.refusal) : pool.removal.resolved
        const { role, token } = resolved
        const result = await executor.exec(ZPOOL, ['remove', '--', poolName, token])
        if (result.exitCode !== 0)
          throw new Error(result.stderr.trim() || `zpool remove exited with code ${result.exitCode}`)

        // `zpool remove` of a log returns while the ZIL is still flushing, so a
        // straight re-read can still show the vdev. Poll until the POOL ITSELF
        // says it is gone, or say plainly that it did not (Principle 11 — the
        // system answers, we do not assume the command's exit code did).
        //
        // The loop FAILS CLOSED: a `zpool status` that exits non-zero, or one
        // whose output no longer carries the pool, is not an answer — it is a
        // read we could not make, and reporting success on it would tell the
        // operator the vdev came out when nothing verified that. Only a pool
        // that answers and no longer carries the token completes the job.
        const deadline = Date.now() + vdevRemoveSettleMs
        for (;;) {
          const after = await statusNow(poolName)
          if ('status' in after && !vdevStillPresent(after.status, resolved))
            return { pool: poolName, vdev: requestedVdev, role }
          const failure = 'status' in after
            ? stillPresentMessage(poolName, requestedVdev)
            : unreadablePoolMessage(poolName, after.why)
          if (Date.now() >= deadline)
            throw new Error(failure)
          await new Promise(resolve => setTimeout(resolve, VDEV_REMOVE_POLL_MS))
        }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Expansion eligibility (story 3.31, READ). For each top-level DATA vdev the
  // composer gets what a dropped disk would do (attach-leg vs raidz-expand),
  // whether it's allowed, the guiding refusal reason, and — for raidz — the
  // HONEST usable-gain estimate. Disk-independent (the gain of adding one disk
  // ≥ the column size depends only on the vdev, not which disk), so this needs
  // no candidate disk. Fail-soft reads throughout.
  server.get<{ Params: { name: string } }>('/pools/:name/expansion', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const [statusResult, getResult, version] = await Promise.all([
      execZpool(executor, ['status', '-jv']),
      execZpool(executor, ['get', 'all', '-j']),
      detectLocalZfsVersion(executor),
    ])

    // cr3: a status that could not be read is 503, never "not found".
    const statusAnswer = readZpoolStatusAnswer(statusResult)
    if ('unreadable' in statusAnswer) {
      reply.code(503)
      return { error: { code: 'UNAVAILABLE', message: `Pool '${poolName}' could not be read: ${statusAnswer.unreadable}` } }
    }
    const status = statusAnswer.pools.find(p => p.name === poolName) ?? null
    if (!status) {
      reply.code(404)
      return { error: { code: 'NOT_FOUND', message: `Pool '${poolName}' not found` } }
    }

    const featureValue = getResult.exitCode === 0
      ? parseZpoolFeature(getResult.stdout, poolName, RAIDZ_EXPANSION_FEATURE)
      : null
    const capability = buildCapability(version, featureValue)
    const busy = parsePoolBusyState(statusResult.stdout, poolName)
    const targets: ExpansionTarget[] = buildExpansionTargets(status, poolName, capability, busy)

    const report: PoolExpansionReport = { pool: poolName, capability, busy, targets }
    return { data: report }
  })

  // Attach/replace a leaf OR widen a raidz vdev (stories 3.12 + 3.31). The
  // request carries exactly one target — drop-location is intent:
  //   existingDiskId + replace=false → `zpool attach <pool> <leaf> <new>`  (mirror leg, +redundancy)
  //   existingDiskId + replace=true  → `zpool replace <pool> <old> <new>` (+ online -e realizes a larger disk)
  //   targetVdev                     → `zpool attach <pool> <raidz-vdev> <new>` (RAIDZ EXPANSION, +capacity)
  // Gates (3.31): raidz-expand needs OpenZFS ≥ 2.3.0 AND feature@raidz_expansion;
  // mirror-attach AND raidz-expand refuse while a resilver/reflow is in progress
  // (mirrors the AHR degraded-refusal altitude — a hard 409, no confirm bypass).
  server.post<{ Params: { name: string } }>('/pools/:name/attach', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = AttachDiskRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid attach request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const { existingDiskId, targetVdev, newDiskId, replace } = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Request-only (WAVE3-DESIGN §3.2): the raidz target's name is a ZFS
    // vdev name (raidz1-0, …) — a charset guard on what was typed.
    if (targetVdev !== undefined && !VDEV_NAME_RE.test(targetVdev)) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid vdev name '${targetVdev}'` } }
    }

    // Story cr.36 (§2.1 "raidz expand" / "attach / replace": every gate
    // request-time only, no topology gate at all, the leaf resolved once at
    // the request). The attach family stands behind the PVE hard 409
    // PVE_MANAGED — and, per the operator's ruling of 2026-10-15 (cr.47a),
    // behind nothing else topology-wise: the system-pool gate cr.36 added
    // came off, these verbs were allowed on a system pool before wave 3,
    // then the NEW disk's composability (D4 + cr.12: a loop-back
    // LUN, a non-available disk or an id the inventory does not know never
    // becomes a mirror leg, a replacement or a raidz column; an unreadable
    // inventory fails CLOSED). The EXISTING leaf is deliberately not checked
    // for composability: it is already a pool member, so the inventory
    // (honestly) reports it as anything but available — it is identified from
    // the pool's own status instead. Every gate runs again in the job, which
    // holds the pool's guid key and the new disk's key.
    const newPath = byIdPath(newDiskId)
    // Story nf.1 (wave-3 node pass D1): a by-id PARTITION as the new device is
    // checked as a partition, not looked up in the whole-disk inventory, and
    // locks its whole disk's key — the inventory's spelling (cr.57).
    const newDiskGate = newDeviceGate<PoolObject>(newDiskId, `refusing to ${replace ? 'replace' : 'attach to'} a device it cannot identify`)
    const newDiskLocks = newDeviceLocks(newDiskId)

    // ---- RAIDZ EXPANSION path (targetVdev present) -------------------------
    if (targetVdev !== undefined) {
      const spec = poolVerbSpec(poolName, {
        operation: 'zpool.raidz-expand',
        noun: 'a raidz expansion',
        gates: [...ATTACH_FAMILY_GATES, newDiskGate, raidzExpandGate(targetVdev)],
        locks: newDiskLocks,
      })
      const pre = await guardCheck(spec)
      if ('refusal' in pre)
        return sendRefusal(reply, pre.refusal)

      const job = jobQueue.submit(
        'zpool.raidz-expand',
        { ...identity, params: { pool: poolName, vdev: targetVdev, newDisk: newDiskId } },
        guarded(spec, pre, async () => {
          // SAME `zpool attach` verb aimed at the raidz VDEV NAME (not a leaf).
          const result = await executor.exec(ZPOOL, ['attach', '--', poolName, targetVdev, newPath])
          if (result.exitCode !== 0)
            throw new Error(result.stderr.trim() || `zpool attach (raidz expand) exited with code ${result.exitCode}`)
          return { pool: poolName, vdev: targetVdev, expanded: newDiskId }
        }),
        { locks: pre.locks },
      )
      reply.code(202)
      return { job }
    }

    // ---- LEAF path: mirror-attach or replace (story 3.12) ------------------
    //
    // The request names the existing leaf the way the pool view shows it: a
    // by-id disk id, a by-id partition basename (`ata-SSD-part1`), a short
    // kernel name, or the full device path. It is resolved against the pool's
    // own status (`lookupLeaf`, carried on the guard object) so `zpool
    // replace`/`attach` is handed the device ZFS itself reports (story vdevs.1
    // fix batch): on a split SSD — log on -part1, cache on -part2, data on
    // -part3 — every leaf carries the SAME stripped by-id id, and guessing at
    // one of the three would replace the wrong one. A name that fits several
    // leaves is refused with its candidates, exactly as the remove route
    // refuses it; a status that cannot be read fails CLOSED (vdevs.2); and a
    // mirror-attach refuses while a resilver/reflow runs (3.31). The job acts
    // on the device its own re-read resolved — never the request's.
    const spec = poolVerbSpec(poolName, {
      operation: replace ? 'zpool.replace' : 'zpool.attach',
      noun: replace ? 'a replace' : 'an attach',
      extend: async reads => ({ leaf: await lookupLeaf(reads, poolName, existingDiskId!, replace) }),
      gates: [...ATTACH_FAMILY_GATES, newDiskGate, async pool => 'refusal' in pool.leaf ? pool.leaf.refusal : null],
      locks: newDiskLocks,
    })
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      replace ? 'zpool.replace' : 'zpool.attach',
      { ...identity, params: { pool: poolName, existingDisk: existingDiskId, newDisk: newDiskId, replace } },
      guarded(spec, pre, async (pool) => {
        const existingPath = 'refusal' in pool.leaf ? refused(pool.leaf.refusal) : pool.leaf.path
        const args = replace
          ? ['replace', '--', poolName, existingPath, newPath]
          : ['attach', '--', poolName, existingPath, newPath]
        const result = await executor.exec('/usr/sbin/zpool', args)
        if (result.exitCode !== 0) {
          const verb = replace ? 'replace' : 'attach'
          throw new Error(result.stderr.trim() || `zpool ${verb} exited with code ${result.exitCode}`)
        }
        // Story 3.31a: after a replace, realize any grown capacity on the NEW
        // device even on autoexpand=off pools. `zpool online -e` expands the
        // device to its full size; a no-op when the replacement is not larger.
        // Guest philosophy: we only online -e the specific device we replaced —
        // we never flip the pool's autoexpand property. Best-effort: a failure
        // here does not fail the (already-succeeded) replace.
        if (replace)
          await executor.exec('/usr/sbin/zpool', ['online', '-e', '--', poolName, newPath])
        return null
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  server.post<{ Params: { name: string } }>('/pools/:name/export', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data

    const bodyParsed = ExportPoolRequest.safeParse(request.body ?? undefined)
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid export request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const { force } = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.32: the one guard spec both doors run — exists, the
    // system-pool hard 409 (pvepool.1 + cr.23: exporting it takes the running
    // node's root away), the held-by-LUN hard 409 (iscsi.6) — and the cr.24
    // references as advisories.
    const spec = poolGuardSpec(poolName, 'export')
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    // Story cr.24: name what STILL references the pool so the operator
    // decides with the facts (warn, never refuse). The generic "it becomes
    // unavailable" line stays only when nothing specific was found; the
    // unreadable-source sentences say what could not be checked.
    const referenceWarnings = pre.advisories.filter(a => a.key !== LIO_UNREADABLE_KEY)
    const warnings = [
      ...(referenceWarnings.length === 0
        ? [`Exporting '${poolName}' makes the pool and all its datasets unavailable until it is re-imported.`]
        : []),
      ...pre.advisories.map(a => a.warning),
    ]

    // Story cr.32 (M3): the code signs the whole validated request — `force`
    // included — plus the pool's guid (ident.1). A resend with another
    // `force` is 409 CONFIRM_SCOPE_CHANGED; an export/import swap under the
    // same name is 409 IDENTITY_MISMATCH.
    if (!guardConfirm(confirmStore, request, reply, spec, pre, {
      validated: { pool: poolName, force },
      address: ['pool'],
      presentationOnly: POOL_EXPORT_PRESENTATION_ONLY,
      message: `Exporting pool '${poolName}' has consequences`,
      warnings,
    })) {
      return reply
    }

    const args = force ? ['export', '-f', '--', poolName] : ['export', '--', poolName]

    const job = jobQueue.submit(
      'zpool.export',
      { ...identity, params: { pool: poolName, force, guid: pre.bound.id.guid } },
      // Ruling (j): the job re-reads the pool, compares the guid and re-runs
      // every gate above before `zpool export`; a refusal fails the job with
      // the gate's own code and sentence and nothing runs.
      guarded(spec, pre, async (_pool, ctx) => {
        const result = await executor.exec('/usr/sbin/zpool', args)
        if (result.exitCode !== 0) {
          // ZFS's `pool or dataset is busy` names nothing `fuser` can find
          // (GT-41) — the LIO branch of the diagnosis does.
          const base = result.stderr.trim() || `zpool export exited with code ${result.exitCode}`
          throw new Error(await enrichBusyError(executor, base, undefined, iscsiPaths))
        }

        // pools.r1 (audit #22, review M6): create/import enable the pool's
        // zfs-import@<pool>.service and destroy disables it; export must disable
        // it too — an exported pool answers `zpool import <pool>` at boot with a
        // plain failure, so the enabled unit fails every boot until the pool
        // comes back (twelve such units found on one real node). Re-import
        // re-enables. The root/boot pool can never get here: the system-pool
        // gate refuses it at both doors. Best-effort — the pool is already
        // exported; a hiccup here is a warning, never a failed job.
        const unitWarning = await syncZfsImportUnit(executor, poolName, 'disable')

        // Story cr.24 (ruling (j)): what references the pool now that the
        // confirm did not list — the operator confirmed an export, so the
        // record says what was still pointing at it when it ran.
        const resultWarnings: string[] = []
        if (unitWarning)
          resultWarnings.push(unitWarning)
        resultWarnings.push(...ctx.newAdvisories)
        return resultWarnings.length > 0 ? { warnings: resultWarnings } : null
      }),
      // Story cr.33: the job starts only when it holds the pool's keys; the
      // guard's re-read then sees whatever ran on the pool before it.
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // Destroy a pool (story 3.14) — the dangerous one. Refused outright for a
  // system pool, a PVE pool or a pool a LUN serves (no override); otherwise
  // confirmation-gated.
  server.delete<{ Params: { name: string }, Querystring: Record<string, unknown> }>('/pools/:name', async (request, reply) => {
    const nameParsed = PoolName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid pool name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const poolName = nameParsed.data
    // Opt-in disk hygiene (PVE's "Clean Up Disks"): after destroy, wipe each
    // freed member so it comes back pristine and immediately reusable. The
    // flag is normalised (absent ≡ `false`) before the confirm signs it.
    const { cleanup } = DestroyPoolQuery.parse(request.query ?? {})

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.32: exists, system pool, PVE ownership, held by a LUN — the
    // same list the job re-runs — and, with cleanup, the leaves it would wipe
    // bound as the confirm's scope.
    const spec = poolGuardSpec(poolName, 'destroy', cleanup)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const warnings = [
      `Destroying '${poolName}' is irreversible — all data in the pool is permanently lost.`,
      `Every dataset, snapshot, and volume in '${poolName}' will be destroyed.`,
    ]
    if (cleanup) {
      warnings.push(`The pool's disks will be wiped clean (existing ZFS labels removed).`)
      // What is bound is what was shown (WAVE3-DESIGN §5.2 rule 2) — and what
      // the job wipes (nf.2/D5); the leaves it keeps are said, with why.
      warnings.push(`Disks to wipe: ${pre.bound.scope?.leaves || 'none'}.`)
      warnings.push(...(pre.object.cleanup?.kept ?? []).map(k => `${k.leaf} is not wiped: ${k.why}.`))
    }
    // Story cr.24: what STILL references the pool, one warning per reference
    // and per unreadable source, then the LIO-unreadable disclosure (warn,
    // never refuse).
    warnings.push(...pre.advisories.map(a => a.warning))

    // Story cr.32 (M3): `cleanup` is bound. The confirm window re-challenges
    // in place when the box is ticked (cr.44), so the code always matches the
    // request it confirms; a resend whose code was minted with the other value
    // is 409 CONFIRM_SCOPE_CHANGED naming `cleanup`, with a fresh code.
    if (!guardConfirm(confirmStore, request, reply, spec, pre, {
      validated: { pool: poolName, cleanup },
      address: ['pool'],
      presentationOnly: POOL_DESTROY_PRESENTATION_ONLY,
      message: `Destroying pool '${poolName}' permanently erases all its data`,
      warnings,
    })) {
      return reply
    }

    const guid = pre.bound.id.guid
    const job = jobQueue.submit(
      'zpool.destroy',
      { ...identity, params: { pool: poolName, cleanup, guid } },
      // Ruling (j): guid, the bound leaf set and every gate are re-checked
      // against facts read now; a refusal fails the job before anything runs.
      guarded(spec, pre, async (pool, ctx) => {
        const { updateProgress } = ctx
        const newRefWarnings = ctx.newAdvisories

        // The member leaves BEFORE destroy — the pool must still exist to
        // enumerate them. These are the leaves the guard just compared with
        // the confirmed set (same read; nf.2/D5: the `wipe` set, cache and
        // spare leaves already kept); resolve every leaf that names no disk.
        const leaves = cleanup ? await resolveLeafDisks(pool.cleanup?.wipe ?? []) : []
        const kept = cleanup ? pool.cleanup?.kept ?? [] : []

        const result = await executor.exec(ZPOOL, ['destroy', '--', poolName])
        if (result.exitCode !== 0) {
          // A busy destroy fails to unmount a dataset — name the holders (3.29).
          // The path comes from the ZFS error itself (`cannot unmount '<path>'`).
          const base = result.stderr.trim() || `zpool destroy exited with code ${result.exitCode}`
          throw new Error(await enrichBusyError(executor, base, undefined, iscsiPaths))
        }

        // PVE parity (PVE/API2/Disks/ZFS.pm, their fix for Proxmox bug #2554) and
        // issue #22: the create/import path enables zfs-import@<pool>.service, so
        // destroy disables it — otherwise the unit outlives the pool and fails at
        // every boot. A system pool can never get here (the gate refuses it at
        // both doors), so this never touches a boot pool's unit.
        // Best-effort: the pool is already gone.
        const unitWarning = await syncZfsImportUnit(executor, poolName, 'disable')
        const unitWarnings = unitWarning ? [unitWarning] : []

        if (!(cleanup && leaves.length + kept.length > 0)) {
          const warnings = [...unitWarnings, ...newRefWarnings]
          return { destroyed: poolName, ...(warnings.length > 0 ? { warnings } : {}) }
        }
        // Opt-in disk hygiene ("Clean Up Disks"). All best-effort: the pool is
        // already destroyed, so nothing here may fail the job — every failure is
        // REPORTED in the result instead.
        //
        // (1) Per LEAF: `zpool labelclear` is ZFS's native all-four-labels clear
        //     (front AND back of the vdev device — where `wipefs -a` alone leaves
        //     the trailing pair, so the disk still reads as zfs_member). wipefs
        //     follows as belt-and-suspenders.
        // (2) Per WHOLE DISK: zap the GPT so the disk stops reading as
        //     `partitioned` and the inventory / AHR composer offer it again — but
        //     ONLY when the disk is EXCLUSIVELY this pool's. A shared disk (any
        //     foreign in-use partition) is left partitioned; conservative on any
        //     ownership-probe error. labelclear always runs BEFORE any zap.
        const byIdListing = await executor.exec('/usr/bin/ls', ['-la', BY_ID_PREFIX])
        const byIdToKernel = byIdListing.exitCode === 0
          ? parseByIdToKernelFull(byIdListing.stdout)
          : new Map<string, string>()

        // Story ident.1 (audit #2): a leaf is cleaned only when it is ONLINE
        // (a stale path on a faulted or missing leaf can name another disk
        // after a reshuffle) and its on-disk ZFS label says it belongs to the
        // pool just destroyed — `blkid -p` reports a zfs_member's pool guid as
        // UUID (the vdev's own as UUID_SUB). The state, and the classes whose
        // label names no pool (cache, spare), are decided before the confirm
        // (cleanupLeaves, nf.2/D5) and arrive here as `kept`; the label is
        // checked here, on the leaf about to be written. Anything else is
        // skipped with a note: never fail open.
        const wiped: string[] = []
        const wipedFailed: string[] = []
        const skipped: { leaf: string, reason: string }[] = kept.map(k => ({ leaf: k.leaf, reason: `not cleaned: ${k.why}` }))
        /** Leaves proven this pool's by their label — the only ones a zap may follow. */
        const matched: PoolLeaf[] = []
        for (const leaf of leaves) {
          const label = await executor.exec(BLKID, ['-p', '-s', 'UUID', '-o', 'value', leaf.leafPath])
          const labelGuid = label.exitCode === 0 ? label.stdout.trim() : ''
          if (labelGuid !== guid) {
            skipped.push({
              leaf: leaf.leafId,
              reason: labelGuid
                ? `not cleaned: its ZFS label names pool guid ${labelGuid}, not ${guid}`
                : `not cleaned: no ZFS label of pool guid ${guid} found on it`,
            })
            continue
          }
          matched.push(leaf)
          updateProgress(`Clearing ZFS labels on ${leaf.leafId}`)
          // The leaf path is pool-status-sourced, not user input; `--` is
          // defense-in-depth against a crafted on-disk label path (probed).
          const labelclear = await executor.exec(ZPOOL, ['labelclear', '-f', '--', leaf.leafPath])
          const wipe = await executor.exec(WIPEFS, ['-a', '--force', leaf.leafPath])
          if (labelclear.exitCode === 0 && wipe.exitCode === 0)
            wiped.push(leaf.leafId)
          else
            wipedFailed.push(leaf.leafId)
        }

        // Group the MATCHED leaves by whole disk (dedup: many leaves on one
        // disk ⇒ one zap). A leaf whose disk could not be resolved is never
        // zapped; a disk with a skipped leaf still reads as in use (its label
        // is intact) to the ownership probe and is preserved.
        const byWholeDisk = new Map<string, PoolLeaf[]>()
        for (const leaf of matched) {
          if (!leaf.wholeDiskId || !leaf.wholeDiskPath) {
            skipped.push({ leaf: leaf.leafId, reason: 'disk not zapped: its whole disk could not be resolved' })
            continue
          }
          const list = byWholeDisk.get(leaf.wholeDiskId) ?? []
          list.push(leaf)
          byWholeDisk.set(leaf.wholeDiskId, list)
        }

        const zapped: string[] = []
        const preserved: { disk: string, reason: 'shared' | 'uncertain', detail?: string }[] = []
        for (const [wholeDiskId, diskLeaves] of byWholeDisk) {
          const wholeDiskPath = diskLeaves[0].wholeDiskPath!
          const ownership = await evaluateDiskOwnership(executor, wholeDiskPath, diskLeaves, byIdToKernel)
          if (typeof ownership === 'object') {
            preserved.push({ disk: wholeDiskId, reason: ownership.ownership, detail: ownership.detail })
            continue
          }
          if (ownership !== 'exclusive') {
            preserved.push({ disk: wholeDiskId, reason: ownership })
            continue
          }
          updateProgress(`Zapping GPT on ${wholeDiskId}`)
          await executor.exec(SGDISK, ['--zap-all', wholeDiskPath])
          await executor.exec(WIPEFS, ['-a', wholeDiskPath])
          zapped.push(wholeDiskId)
        }

        const cleanupResult: {
          destroyed: string
          wiped?: string[]
          wipedFailed?: string[]
          zapped?: string[]
          preserved?: { disk: string, reason: 'shared' | 'uncertain', detail?: string }[]
          skipped?: { leaf: string, reason: string }[]
          warnings?: string[]
        } = { destroyed: poolName }
        const warningsOut = [...unitWarnings, ...newRefWarnings, ...skipped.map(k => `${k.leaf}: ${k.reason}`)]
        if (warningsOut.length > 0)
          cleanupResult.warnings = warningsOut
        if (skipped.length > 0)
          cleanupResult.skipped = skipped
        if (wiped.length > 0)
          cleanupResult.wiped = wiped
        if (wipedFailed.length > 0)
          cleanupResult.wipedFailed = wipedFailed
        if (zapped.length > 0)
          cleanupResult.zapped = zapped
        if (preserved.length > 0)
          cleanupResult.preserved = preserved
        return cleanupResult
      }),
      // Story cr.33: the pool's keys, and with cleanup the disks it wipes.
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })
}
