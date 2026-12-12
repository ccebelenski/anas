import { z } from 'zod'
import { AbsolutePath, DevicePath, DiskId, ISODateTime, PoolName } from './common.js'
import { IscsiHeldByLun } from './iscsi.js'

// --- Enums ---

/** ZFS pool-level states */
export const PoolState = z.enum([
  'ONLINE',
  'DEGRADED',
  'FAULTED',
  'OFFLINE',
  'REMOVED',
  'UNAVAIL',
  'SUSPENDED',
])
export type PoolState = z.infer<typeof PoolState>

/** Vdev/disk states (pools suspend, vdevs don't) */
export const VdevState = z.enum([
  'ONLINE',
  'DEGRADED',
  'FAULTED',
  'OFFLINE',
  'REMOVED',
  'UNAVAIL',
  'AVAIL',
  'INUSE',
])
export type VdevState = z.infer<typeof VdevState>

/** ZFS vdev topology types */
export const VdevType = z.enum([
  'disk',
  'mirror',
  'raidz',
  'raidz2',
  'raidz3',
  'draid',
  'draid2',
  'draid3',
  'replacing',
  'spare',
])
export type VdevType = z.infer<typeof VdevType>

/**
 * Top-level vdev types that GROUP their leaves in `zpool status` and
 * `zpool iostat -v` output. A leaf inside one of these is not a vdev of its
 * own — the whole `mirror-N`/`raidz-N`/`draid-N`/`replacing-N` reports as one,
 * and its members print nested UNDER it. One set, asked by every consumer that
 * has to tell a grouping container from a bare leaf (the dashboard topology
 * join, the vdev-remove resolver) — never a second copy that can drift.
 */
export const GROUPING_VDEV_TYPES: ReadonlySet<VdevType> = new Set<VdevType>([
  'mirror',
  'raidz',
  'raidz2',
  'raidz3',
  'draid',
  'draid2',
  'draid3',
  'replacing',
])

/** Vdev role — our concept, not ZFS's. ZFS uses position, we're explicit. */
export const VdevRole = z.enum([
  'data',
  'log',
  'cache',
  'spare',
  'special',
  'dedup',
])
export type VdevRole = z.infer<typeof VdevRole>

/** Scan operation type */
export const ScanFunction = z.enum(['SCRUB', 'RESILVER'])
export type ScanFunction = z.infer<typeof ScanFunction>

/** Scan operation state */
export const ScanState = z.enum(['SCANNING', 'FINISHED', 'CANCELED', 'NONE'])
export type ScanState = z.infer<typeof ScanState>

// --- Read models (API responses) ---

/**
 * Where a leaf sits when ZFS nests it one level inside a `spare-N` (a hot
 * spare standing in for it) or a `replacing-N` (a replace in progress)
 * (cr5.zv (b)). The parser lists such leaves in their top-level vdev's
 * `disks`; this keeps the nesting as a fact. Ground truth (zfs-2.4.4,
 * 2026-12-12): ZFS gives the hot spare inside a `spare-N` the class `spare`
 * and the leaf it stands in for the class of the vdev (`normal`).
 */
export const LeafSlot = z.object({
  /** The nested vdev as ZFS names it: `spare-1`, `replacing-0`. */
  vdev: z.string(),
  type: z.enum(['spare', 'replacing']),
  /** True only for the hot spare inside a `spare-N`. */
  hotSpare: z.boolean(),
})
export type LeafSlot = z.infer<typeof LeafSlot>

/** A leaf disk within a pool's vdev topology */
export const PoolDisk = z.object({
  /** by-id identifier, e.g. "scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT1" */
  id: z.string(),
  /** Full device path, e.g. "/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT1-part1" */
  path: DevicePath,
  state: VdevState,
  readErrors: z.number().int().nonnegative(),
  writeErrors: z.number().int().nonnegative(),
  checksumErrors: z.number().int().nonnegative(),
  slowIos: z.number().int().nonnegative(),
  /** Absent: the leaf is a direct child of its top-level vdev. */
  slot: LeafSlot.optional(),
})
export type PoolDisk = z.infer<typeof PoolDisk>

/** A vdev (mirror, raidz, etc.) containing one or more disks */
export const Vdev = z.object({
  /** ZFS vdev name, e.g. "mirror-0", "raidz1-0" */
  name: z.string(),
  type: VdevType,
  state: VdevState,
  /** Allocated space in bytes */
  allocated: z.number().nonnegative().optional(),
  /** Total usable space in bytes */
  size: z.number().nonnegative().optional(),
  readErrors: z.number().int().nonnegative(),
  writeErrors: z.number().int().nonnegative(),
  checksumErrors: z.number().int().nonnegative(),
  /** Leaf disks in this vdev */
  disks: z.array(PoolDisk),
})
export type Vdev = z.infer<typeof Vdev>

/** Vdevs grouped by role — data, log, cache, spare, special, dedup */
export const VdevGroup = z.object({
  role: VdevRole,
  vdevs: z.array(Vdev),
})
export type VdevGroup = z.infer<typeof VdevGroup>

/** Scan (scrub or resilver) status */
export const ScanStatus = z.object({
  function: ScanFunction,
  state: ScanState,
  startedAt: ISODateTime,
  /** null if scan is still in progress */
  finishedAt: ISODateTime.nullable(),
  /** Total bytes to examine */
  totalBytes: z.number().nonnegative(),
  /** Bytes examined so far */
  examinedBytes: z.number().nonnegative(),
  /** Bytes processed (repaired) */
  processedBytes: z.number().nonnegative(),
  /** Errors found during scan */
  errors: z.number().int().nonnegative(),
  /** Progress 0–100, derived from examined/total */
  percentComplete: z.number().min(0).max(100),
})
export type ScanStatus = z.infer<typeof ScanStatus>

/** Health message shown when a pool is not ONLINE */
export const PoolHealthMessage = z.object({
  /** ZFS message ID, e.g. "ZFS-8000-HC" */
  msgId: z.string().optional(),
  /** Human-readable status description */
  status: z.string(),
  /** Recommended action */
  action: z.string(),
  /** URL for more info */
  moreInfo: z.string().url().optional(),
})
export type PoolHealthMessage = z.infer<typeof PoolHealthMessage>

export const PveStorageRef = z.object({
  /** PVE storage id, e.g. 'local-zfs' or 'datapool'. */
  storage: z.string(),
  /** PVE storage type that references the pool. */
  type: z.enum(['zfspool', 'dir', 'zfs']),
  /** The pool/dataset the storage points at (zfspool `pool` line), if any. */
  dataset: z.string().optional(),
  /** PVE content types this storage serves (images, rootdir, backup, iso, …). */
  content: z.array(z.string()),
})
export type PveStorageRef = z.infer<typeof PveStorageRef>

/** What kind of PVE footprint claim covers a dataset (story pvepool.1). */
export const PveOwnershipKind = z.enum(['storage-root', 'guest-volume', 'dir-storage', 'system', 'config-unreadable'])
export type PveOwnershipKind = z.infer<typeof PveOwnershipKind>

/**
 * PVE's ownership claim on ONE dataset — the verdict of the shared pure
 * predicate `pveOwnership()` (DESIGN.md "PVE footprint ownership", from
 * ZFSPoolPlugin.pm). A dataset with NO verdict is outside PVE's footprint and
 * ANAS may manage it. Pool-level PVE refusals are separate and unchanged.
 */
export const PveOwnership = z.object({
  kind: PveOwnershipKind,
  /** PVE storage id, e.g. 'local-zfs'; absent for kind 'system'. */
  storage: z.string().optional(),
  /** One sentence naming the storage (or pool) and the dataset. */
  reason: z.string(),
  /**
   * Whether ANAS may still create/manage DIRECT children of this owned dataset
   * (pvepool.1 review fix 3) — true when a non-guest-named child would sit
   * OUTSIDE PVE's footprint, so only the dataset itself is hands-off. Absent
   * (or false) when the children are PVE's too. Stamped by the daemon's
   * footprint service on OWNED answers only; an older daemon omits it
   * (version-skew ruling: no field ⇒ no gating).
   */
  childrenManageable: z.boolean().optional(),
})
export type PveOwnership = z.infer<typeof PveOwnership>

/**
 * Boot facts for a pool something boots from — the bootfs dataset (`zpool get
 * bootfs`, when set) and the dataset mounted at / (when it is on this pool),
 * read once per request. When present for a pool, the boot tree is
 * system-owned and hands-off regardless of storage.cfg.
 */
export const SystemPoolFacts = z.object({
  pool: z.string(),
  /** Dataset from `zpool get bootfs` when set. */
  bootfs: z.string().optional(),
  /** Dataset mounted at / when it is on this pool. */
  rootDataset: z.string().optional(),
})
export type SystemPoolFacts = z.infer<typeof SystemPoolFacts>

/**
 * Why ANAS lists a pool it does not manage (cr3, operator ruling 2026-11-14):
 * `pool-name` — the pool exists on the node, but its name is one ZFS allows
 * and ANAS's `PoolName` refuses (a `.`, `:` or space). No verb is offered;
 * `message` is the sentence the panel shows (it names the export/import
 * rename). Additive and optional: absent on every pool ANAS manages.
 */
export const PoolUnmanaged = z.object({
  reason: z.enum(['pool-name']),
  message: z.string(),
})
export type PoolUnmanaged = z.infer<typeof PoolUnmanaged>

/**
 * The pool's permanent-error list as `zpool status -jv` reports it (cr5.zv) —
 * a modelled state, never one field with two meanings. ZFS's `errlist` is an
 * ARRAY of damaged dataset/snapshot paths when it has permanent errors, a
 * STRING when it cannot read the list at all, and absent/null when there are
 * none:
 *
 *  - `none`        ZFS listed no errors (the field was absent or null);
 *  - `files`       the field was an array. `files` may be EMPTY while
 *                  `errorCount` is still above 0: ZFS keeps the permanent-error
 *                  count until the damaged files (and any snapshot holding
 *                  them) are deleted and a scrub has finished — `zpool clear`
 *                  does not reset it;
 *  - `unavailable` the field was a string — ZFS could not read the list, and
 *                  the string is its own reason (under a SUSPENDED pool:
 *                  "Resource temporarily unavailable").
 */
export const PoolErrorList = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('files'), files: z.array(z.string()) }),
  z.object({ kind: z.literal('unavailable'), reason: z.string() }),
])
export type PoolErrorList = z.infer<typeof PoolErrorList>

/** Pool summary for list views (GET /v1/pools) */
export const PoolSummary = z.object({
  /**
   * The pool's name as ZFS reports it. A plain string since cr3: a pool whose
   * name `PoolName` refuses is still listed, carrying `unmanaged`.
   */
  name: z.string(),
  /** Present when ANAS does not manage this pool ({@link PoolUnmanaged}): offer no verb on it. */
  unmanaged: PoolUnmanaged.optional(),
  state: PoolState,
  /**
   * Total pool size in bytes. `null` = unknown (cr4, P-3): a `zpool list -j`
   * pool whose `properties` bag did not carry this field — the same rule
   * `parseZpoolGet` follows, so an absent cell never reads as 0 bytes.
   */
  size: z.number().nonnegative().nullable(),
  /** Allocated space in bytes. `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  allocated: z.number().nonnegative().nullable(),
  /** Free space in bytes. `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  free: z.number().nonnegative().nullable(),
  /** Fragmentation percentage 0–100. `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  fragmentation: z.number().min(0).max(100).nullable(),
  /** Capacity percentage 0–100. `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  capacity: z.number().min(0).max(100).nullable(),
  /** Dedup ratio as a float (1.0 = no dedup). `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  dedupRatio: z.number().nonnegative().nullable(),
  /**
   * ZFS's count of permanent data errors, from the SAME parsed `zpool status
   * -jv` the scanner facts come from (cr5.zv). `null` = unknown: the status
   * could not be read, or did not report this pool.
   */
  errorCount: z.number().int().nonnegative().nullable(),
  /**
   * Whether a scan (scrub/resilver) is currently running. `null` = unknown:
   * `zpool status` could not be read, or did not report this pool (cr3, the
   * wave's rule: a read that failed never reads as idle). An older panel
   * treats null as not running; a current one renders unknown.
   */
  scanRunning: z.boolean().nullable(),
  /**
   * Scan operation type — present ONLY while a scan runs. Lets the UI offer
   *  "Stop Scrub" for a SCRUB but not a RESILVER (a resilver cannot be stopped).
   */
  scanFunction: ScanFunction.optional(),
  /**
   * Any member device of the pool supports discard (TRIM). Gates the Trim
   * action. `null` = unknown (cr3): the pool's leaves (`zpool status`), the
   * by-id map or lsblk's discard columns could not be read. A pool whose reads
   * all answered always carries a boolean. (`.default(false)` dropped in cr3:
   * absent is unknown too, never false.)
   */
  trimSupported: z.boolean().nullable(),
  /**
   * The pool has supported-but-disabled features (a `zpool upgrade` would enable
   *  them). Gates the Upgrade action. `null` = unknown (cr3): `zpool upgrade`
   *  could not be read.
   */
  upgradeAvailable: z.boolean().nullable(),
  /** Health message, present only when pool is not ONLINE */
  health: PoolHealthMessage.optional(),
  /**
   * The pool ROOT dataset's mountpoint (story 3.27) — a filesystem path, or the
   * literal `legacy`/`none`/`-` when the root is not mounted at a directory.
   * Read from `zfs get mountpoint <pool>`; absent on old daemons that predate
   * the Mount column (the UI then renders nothing). Mirrors AHR's `mountpoint`.
   */
  mountpoint: z.string().optional(),
  /**
   * Whether the pool root dataset is currently mounted. Mirrors AHR's `mounted`;
   *  drives the "(not mounted)" presentation in the pool grid's Mount column.
   */
  mounted: z.boolean().optional(),
  /**
   * PVE storages referencing this pool (read-only, from /etc/pve/storage.cfg).
   *  Empty ⇒ not PVE-managed.
   */
  pveStorages: z.array(PveStorageRef).default([]),
  /**
   * An iSCSI LUN currently holds something on this pool (story `iscsi.6`) — a
   * zvol served as a block backstore, or an image file on one of its datasets.
   * Destroy and Export are refused while it does. Present only when something
   * holds it; an older daemon omits it (version-skew ruling: no field ⇒ no
   * gating).
   */
  heldByLun: IscsiHeldByLun.optional(),
  /**
   * PVE's ownership claim on this pool's ROOT dataset (pvepool.1 review fix 3)
   * — the same verdict the datasets tree stamps, so a system pool, a bare-path
   * storage root, a dir storage on the root, and the config-unreadable state
   * are all visible in the grid. Absent when the pool root is outside PVE's
   * footprint (an ANAS pool). Additive and optional (version-skew ruling).
   */
  pve: PveOwnership.optional(),
})
export type PoolSummary = z.infer<typeof PoolSummary>

/** Selected pool properties as typed fields */
/**
 * Typed pool properties from `zpool get all -j`. cr3: each is `null` when the
 * read did not return it (or returned a value outside its domain) — never a
 * default (`failmode` 'wait', a boolean false, an ashift of 0). The Edit Pool
 * dialog refuses to open on a null.
 */
export const PoolProperties = z.object({
  ashift: z.number().int().nullable(),
  autoexpand: z.boolean().nullable(),
  autoreplace: z.boolean().nullable(),
  autotrim: z.boolean().nullable(),
  failmode: z.enum(['wait', 'continue', 'panic']).nullable(),
  /** Full property bag for advanced users (property name → value string) */
  all: z.record(z.string(), z.string()).optional(),
})
export type PoolProperties = z.infer<typeof PoolProperties>

/** Full pool detail (GET /v1/pools/:name) */
export const PoolDetail = z.object({
  /** The pool's name as ZFS reports it (a plain string since cr3, as on PoolSummary). */
  name: z.string(),
  /** Present when ANAS does not manage this pool (cr3, {@link PoolUnmanaged}): the detail is read-only. */
  unmanaged: PoolUnmanaged.optional(),
  state: PoolState,
  /** Pool GUID as string (64-bit, exceeds JS safe integer range) */
  guid: z.string(),
  /** Total pool size in bytes. `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  size: z.number().nonnegative().nullable(),
  /** Allocated space in bytes. `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  allocated: z.number().nonnegative().nullable(),
  /** Free space in bytes. `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  free: z.number().nonnegative().nullable(),
  /** Fragmentation percentage 0–100. `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  fragmentation: z.number().min(0).max(100).nullable(),
  /** Capacity percentage 0–100. `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  capacity: z.number().min(0).max(100).nullable(),
  /** Dedup ratio as a float (1.0 = no dedup). `null` = unknown (cr4, P-3: the `zpool list -j` pool did not carry the field), never 0. */
  dedupRatio: z.number().nonnegative().nullable(),
  /** Health message, present only when pool is not ONLINE */
  health: PoolHealthMessage.optional(),
  /** Total error count for the pool */
  errorCount: z.number().int().nonnegative(),
  /**
   * The permanent-error list from the same `zpool status -jv` read (cr5.zv):
   * no errors listed, the damaged files, or ZFS's own reason it could not list
   * them. Replaces the old `errorDetail` string, which held the array or the
   * reason without saying which it was.
   */
  errorList: PoolErrorList,
  /** Vdevs grouped by role */
  vdevGroups: z.array(VdevGroup),
  /** Last or current scan status, null if no scan has ever run */
  scan: ScanStatus.nullable(),
  /** Pool properties */
  properties: PoolProperties,
  /**
   * The pool ROOT dataset's mountpoint (story 3.27) — a path, or the literal
   *  `legacy`/`none`/`-`. Read from `zfs get mountpoint <pool>`; absent on old
   *  daemons. Prefilled into the Change mount prompt. Mirrors AHR's `mountpoint`.
   */
  mountpoint: z.string().optional(),
  /** Whether the pool root dataset is currently mounted (mirrors AHR's `mounted`). */
  mounted: z.boolean().optional(),
  /**
   * PVE storages referencing this pool (read-only, from /etc/pve/storage.cfg).
   *  Empty ⇒ not PVE-managed.
   */
  pveStorages: z.array(PveStorageRef).default([]),
  /**
   * PVE's ownership claim on this pool's ROOT dataset (pvepool.1 review fix 3)
   * — the same per-node verdict the list view carries; see {@link PoolSummary}
   * `pve`. Absent when the pool root is outside PVE's footprint.
   */
  pve: PveOwnership.optional(),
})
export type PoolDetail = z.infer<typeof PoolDetail>

// --- Write models (API requests) ---

/**
 * Vdev specification for pool creation or expansion.
 *  'stripe' is our synthetic type — means individual disk vdevs (no redundancy).
 */
export const VdevSpec = z
  .object({
    type: z.enum(['mirror', 'raidz', 'raidz2', 'raidz3', 'stripe']),
    /**
     * Disk by-id identifiers (cr.12: DiskId keeps path separators and
     * whitespace out of the argv; the daemon's inventory check is the
     * authority on what exists).
     */
    disks: z.array(DiskId).min(1),
  })
  .check((ctx) => {
    const minDisks: Record<string, number> = {
      mirror: 2,
      raidz: 3,
      raidz2: 4,
      raidz3: 5,
      stripe: 1,
    }
    const min = minDisks[ctx.value.type]
    if (ctx.value.disks.length < min) {
      ctx.issues.push({
        code: 'custom',
        message: `${ctx.value.type} requires at least ${min} disk(s), got ${ctx.value.disks.length}`,
        path: ['disks'],
        input: ctx.value.disks,
      })
    }
  })
export type VdevSpec = z.infer<typeof VdevSpec>

/** Create a new ZFS pool (POST /v1/pools) */
export const CreatePoolRequest = z.object({
  name: PoolName,
  /** Data vdevs (required, at least one) */
  dataVdevs: z.array(VdevSpec).min(1),
  /** Log (ZIL) vdevs */
  logVdevs: z.array(VdevSpec).optional(),
  /**
   * Special allocation-class vdevs (metadata / small blocks). Redundant vdevs,
   *  not bare disks — their loss loses the WHOLE pool, so the daemon rejects a
   *  non-redundant (stripe) special vdev at its boundary (story 3.22).
   */
  specialVdevs: z.array(VdevSpec).optional(),
  /**
   * Dedup allocation-class vdevs (the dedup table). Redundant vdevs, not bare
   *  disks — same pool-wide-loss risk as special vdevs (story 3.22).
   */
  dedupVdevs: z.array(VdevSpec).optional(),
  /** Cache (L2ARC) disk IDs — always individual disks */
  cacheDisks: z.array(DiskId).optional(),
  /** Hot spare disk IDs — always individual disks */
  spareDisks: z.array(DiskId).optional(),
  /** Properties to set at creation time */
  properties: z
    .object({
      ashift: z.number().int().min(9).max(16).optional(),
      autoexpand: z.boolean().optional(),
      autoreplace: z.boolean().optional(),
      autotrim: z.boolean().optional(),
    })
    .optional(),
  /** Mount point override (default: /<poolname>) */
  mountpoint: AbsolutePath.optional(),
  /** Force creation (bypasses some safety checks) */
  force: z.boolean().optional(),
})
export type CreatePoolRequest = z.infer<typeof CreatePoolRequest>

/**
 * PUT /v1/pools/:name/mountpoint — change where a pool's root dataset mounts
 * (story 3.27, retconned from AHR's mountpoint flow). The ZFS mountpoint is a
 * native dataset property, so the job is `zfs set mountpoint=<path> <pool>`
 * (ZFS unmounts/remounts itself — NO fstab writes). Child datasets that inherit
 * their mountpoint move with the pool root; a child with its OWN explicit
 * mountpoint stays put. Same collision/reserved constraints as the create-time
 * override; `legacy`/`none` are refused (not absolute paths) — this is the
 * mounted-pool flow only. Mirrors AhrMountpointRequest. ANAS-managed pools only
 * (PVE-managed pools are hands-off per story 3.25 and the route 400s for them).
 */
export const PoolMountpointRequest = z.object({
  mountpoint: AbsolutePath,
})
export type PoolMountpointRequest = z.infer<typeof PoolMountpointRequest>

/** Update pool properties (PUT /v1/pools/:name) */
export const UpdatePoolPropertiesRequest = z.object({
  properties: z
    .record(z.string(), z.string())
    .refine(
      obj => Object.keys(obj).length > 0,
      'At least one property must be specified',
    ),
})
export type UpdatePoolPropertiesRequest = z.infer<typeof UpdatePoolPropertiesRequest>

/** Start or stop a scrub (POST /v1/pools/:name/scrub) */
export const ScrubRequest = z.object({
  action: z.enum(['start', 'stop']).default('start'),
})
export type ScrubRequest = z.infer<typeof ScrubRequest>

/** Trim a pool's SSDs (POST /v1/pools/:name/trim) — Epic 4.12. */
export const TrimPoolRequest = z.object({
  action: z.enum(['start', 'cancel']).default('start'),
})
export type TrimPoolRequest = z.infer<typeof TrimPoolRequest>

// Pool feature-flag upgrade (POST /v1/pools/:name/upgrade) needs no body — it
// enables all supported features on the pool. One-way; the UI must warn.

/**
 * Export a pool (POST /v1/pools/:name/export). The body may be absent; the
 * parse applies the default either way, so an omitted `force` and an explicit
 * `false` are the same request — the confirm code signs the parsed value
 * (cr.32).
 */
export const ExportPoolRequest = z
  .object({
    force: z.boolean().default(false),
  })
  .default({ force: false })
export type ExportPoolRequest = z.infer<typeof ExportPoolRequest>

/**
 * A pool-destroy query flag as the route has always read it: `true` or `1`
 * is on; anything else — absent, `false`, `0`, an empty value, another
 * spelling, a repeated key (which arrives as an array) — is off. Lenient on
 * purpose: the destroy confirm is unconditional, and cr.44 pins that every
 * one of these forms meets the confirm rather than a 400. The value is
 * normalised before the confirm signs it (cr.32), so `?cleanup=false` and an
 * absent flag sign the same.
 */
export const PoolQueryFlag = z.unknown().transform(v => v === true || v === 'true' || v === '1')

/** Query params for DELETE /v1/pools/:name (story 3.14; bound into the confirm by cr.32). */
export const DestroyPoolQuery = z.object({
  /** Opt-in disk hygiene after the destroy (PVE's "Clean Up Disks"). */
  cleanup: PoolQueryFlag,
})
export type DestroyPoolQuery = z.infer<typeof DestroyPoolQuery>

/** Import a pool (POST /v1/pools/import) */
export const ImportPoolRequest = z
  .object({
    /** Pool name to import (cr.12: PoolName, like every other pool-name surface) */
    name: PoolName.optional(),
    /** Pool GUID to import — ZFS guids are decimal digits (cr.12) */
    guid: z.string().regex(/^\d+$/, 'Pool GUID must be decimal digits').optional(),
    /** Force import */
    force: z.boolean().optional(),
    /** Alternative root */
    altroot: AbsolutePath.optional(),
  })
  .refine(data => data.name || data.guid, 'Either name or guid must be specified')
export type ImportPoolRequest = z.infer<typeof ImportPoolRequest>

/**
 * Add a vdev to an existing pool (POST /v1/pools/:name/vdevs).
 *
 * `role` selects the vdev class (default 'data' so pre-role callers still
 * validate). data/log/special/dedup are redundant vdevs and carry a `vdev`
 * (VdevSpec); cache/spare are always bare disks and carry `disks` (string[]).
 * The check enforces exactly the right field per role. The special/dedup
 * redundancy rule (no stripe — its loss loses the whole pool) is enforced at
 * the daemon boundary, not here.
 */
export const AddVdevRequest = z
  .object({
    /** Vdev class. Omitted ⇒ 'data' (backward-compatible with { vdev }). */
    role: VdevRole.default('data'),
    /** Redundant vdev spec — for data/log/special/dedup roles. */
    vdev: VdevSpec.optional(),
    /** Bare disk IDs — for cache/spare roles (always individual disks). */
    disks: z.array(DiskId).optional(),
  })
  .check((ctx) => {
    const { role, vdev, disks } = ctx.value
    const bare = role === 'cache' || role === 'spare'
    if (bare) {
      if (!disks || disks.length < 1) {
        ctx.issues.push({
          code: 'custom',
          message: `${role} vdev requires at least one disk in 'disks'`,
          path: ['disks'],
          input: disks,
        })
      }
      if (vdev) {
        ctx.issues.push({
          code: 'custom',
          message: `${role} vdev takes bare 'disks', not a 'vdev' spec`,
          path: ['vdev'],
          input: vdev,
        })
      }
    }
    else {
      if (!vdev) {
        ctx.issues.push({
          code: 'custom',
          message: `${role} vdev requires a 'vdev' spec`,
          path: ['vdev'],
          input: vdev,
        })
      }
      if (disks) {
        ctx.issues.push({
          code: 'custom',
          message: `${role} vdev takes a 'vdev' spec, not bare 'disks'`,
          path: ['disks'],
          input: disks,
        })
      }
    }
  })
export type AddVdevRequest = z.infer<typeof AddVdevRequest>

/**
 * The vdev roles `zpool remove` can take out of a live pool instantly (story
 * vdevs.2). ZFS drops a cache, log or spare device with no data movement: the
 * L2ARC is a throw-away copy, the ZIL flushes and reverts to in-pool logging,
 * and a spare holds nothing until it is used. `data`, `special` and `dedup` are
 * deliberately ABSENT — removing one of those is device evacuation, a different
 * operation ANAS does not offer.
 */
export const REMOVABLE_VDEV_ROLES: readonly VdevRole[] = ['cache', 'log', 'spare']

/** True when `zpool remove` may take this role out (story vdevs.2). */
export function isRemovableVdevRole(role: VdevRole): boolean {
  return REMOVABLE_VDEV_ROLES.includes(role)
}

/**
 * A request that names ONE vdev of a pool (cr5.zv): the one shape every door
 * that acts on a single vdev shares, never a per-route copy. `vdev` names the
 * vdev as `zpool status` shows it: a leaf (a by-id name such as
 * `ata-…_WD-1234`, a by-id partition basename, or a short kernel name such as
 * `sdb3`) or a top-level vdev name (`mirror-1`, for a mirrored log). The
 * daemon resolves the name against the pool's parsed status and answers for
 * what the pool actually carries — the character class here is the same one
 * {@link DiskId} uses and only keeps whitespace and path separators out of the
 * argv; it is not the authority on what exists.
 */
export const VdevRequest = z.object({
  vdev: z
    .string()
    .min(1)
    .regex(/^[\w.-]+$/, 'Invalid vdev name — a leaf name, a by-id name, or a vdev name such as mirror-1'),
})
export type VdevRequest = z.infer<typeof VdevRequest>

/** Remove a cache, log or spare vdev (POST /v1/pools/:name/vdevs/remove) — the same one-vdev request. */
export const RemoveVdevRequest = VdevRequest
export type RemoveVdevRequest = z.infer<typeof RemoveVdevRequest>

/**
 * Attach/replace a leaf OR widen a raidz vdev (POST /v1/pools/:name/attach).
 *
 * Story 3.31 — drop-location is intent. The request carries EXACTLY ONE target:
 *  - `existingDiskId` (a leaf by-id) → `zpool attach`/`replace` on that leaf:
 *      • replace=false → add a mirror LEG (+redundancy, no capacity)
 *      • replace=true  → swap a failed/old device
 *  - `targetVdev` (a raidz vdev NAME, e.g. "raidz1-0") → RAIDZ EXPANSION: the
 *      SAME `zpool attach` verb aimed at the VDEV widens it by one disk
 *      (+capacity, reflow). NEW in 3.31; version/flag/busy-gated at the daemon.
 *
 * ONE disk per attach — OpenZFS has no atomic multi-disk widen.
 */
export const AttachDiskRequest = z
  .object({
    /** Existing leaf to mirror-attach-to or replace (by-id). Leaf target. */
    existingDiskId: z.string().optional(),
    /** Target raidz vdev NAME to widen (raidz-expand). Mutually excl. with existingDiskId. */
    targetVdev: z.string().optional(),
    /** New disk to add (by-id). */
    newDiskId: DiskId,
    /** true = replace (leaf only); false = attach mirror leg / raidz-expand. */
    replace: z.boolean().default(false),
  })
  .check((ctx) => {
    const { existingDiskId, targetVdev, replace } = ctx.value
    const hasLeaf = existingDiskId !== undefined && existingDiskId !== ''
    const hasVdev = targetVdev !== undefined && targetVdev !== ''
    if (hasLeaf === hasVdev) {
      ctx.issues.push({
        code: 'custom',
        message: 'exactly one of existingDiskId (mirror-attach/replace) or targetVdev (raidz-expand) is required',
        path: ['existingDiskId'],
        input: existingDiskId,
      })
    }
    if (replace && hasVdev) {
      ctx.issues.push({
        code: 'custom',
        message: 'replace targets a leaf device (existingDiskId), never a raidz vdev',
        path: ['replace'],
        input: replace,
      })
    }
  })
export type AttachDiskRequest = z.infer<typeof AttachDiskRequest>

// --- cr5.zv: Clear errors and Online job results ----------------------------

/**
 * One leaf whose READ/WRITE/CKSUM counters Clear errors resets (cr5.zv). Only
 * leaves carrying a nonzero counter are listed; `device` is the leaf's own
 * device path as ZFS reports it (the spelling `zpool` itself uses).
 */
export const PoolClearCounter = z.object({
  device: z.string(),
  readErrors: z.number().int().nonnegative(),
  writeErrors: z.number().int().nonnegative(),
  checksumErrors: z.number().int().nonnegative(),
})
export type PoolClearCounter = z.infer<typeof PoolClearCounter>

/**
 * What `POST /v1/pools/:name/clear`'s job (`zpool.clear`) reports (cr5.zv).
 *
 * `zpool clear <pool>` resets the device counters ONLY: it does not remove the
 * permanent-error list, which ZFS keeps until the damaged files (and any
 * snapshot holding them) are deleted and a scrub has finished. So
 * `permanentErrors`/`files` are read BACK after the clear, and a count still
 * above 0 rides as a job warning (see `warnings`).
 */
export const PoolClearResult = z.object({
  pool: z.string(),
  /** The pool state the guard read before the clear. */
  stateBefore: PoolState,
  /** The pool state ZFS reports after the clear. */
  stateAfter: PoolState,
  /** The leaves whose counters the clear reset, as read before it ran. */
  cleared: z.array(PoolClearCounter),
  /** ZFS's permanent-error count after the clear (it may be unchanged). */
  permanentErrors: z.number().int().nonnegative(),
  /**
   * The damaged paths ZFS lists after the clear. `null` = the list could not
   * be read (ZFS gave a reason instead, e.g. while the pool is still
   * suspended); an empty array is ZFS listing no paths.
   */
  files: z.array(z.string()).nullable(),
  /** Operator sentences for the completed job (`job.result.warnings`, cr5.jw). */
  warnings: z.array(z.string()).optional(),
})
export type PoolClearResult = z.infer<typeof PoolClearResult>

/**
 * What `POST /v1/pools/:name/vdevs/online`'s job (`zpool.online`) reports
 * (cr5.zv). The job succeeds only when ZFS reports the leaf ONLINE afterwards,
 * so `state` is always ONLINE on a success.
 */
export const VdevOnlineResult = z.object({
  pool: z.string(),
  /** The leaf as the request named it. */
  vdev: z.string(),
  /** The leaf's state in the read-back: ONLINE, the one state a success has. */
  state: z.literal('ONLINE'),
  /**
   * A resilver is scanning now, or one finished AFTER the job started. ZFS
   * resumes/rebuilds a member brought back online, so the operator sees that
   * the pool is working on it.
   */
  resilver: z.boolean(),
})
export type VdevOnlineResult = z.infer<typeof VdevOnlineResult>

/**
 * The three detaches ANAS offers (cr5.zv (b), operator ruling 2026-12-12):
 *  - `failed-leg`   a mirror leg ZFS reports FAULTED, REMOVED, UNAVAIL or
 *                   OFFLINE, while the mirror keeps a healthy leg;
 *  - `keep-spare`   the leaf a hot spare stands in for: the spare becomes a
 *                   permanent member and leaves the spare list;
 *  - `return-spare` the hot spare, once the leaf it stands in for is ONLINE
 *                   again: the spare goes back to the spare list.
 */
export const VdevDetachCase = z.enum(['failed-leg', 'keep-spare', 'return-spare'])
export type VdevDetachCase = z.infer<typeof VdevDetachCase>

/**
 * Why ANAS refuses a detach (the refusal's `reason`, cr5.zv (b)). Every rule
 * has one sentence that names the way out.
 */
export const VdevDetachRule = z.enum([
  /** A resilver or a raidz-expansion reflow runs: an ONLINE leaf may not hold a full copy yet. */
  'busy',
  /** The name is a vdev (`mirror-0`, `spare-1`), not a disk. */
  'not-a-disk',
  /** A spare the pool has not put to work: Remove takes it off. */
  'standby-spare',
  /** Not in a mirror or a spare slot: a raidz member, a single-disk vdev, a cache or log device. */
  'not-in-mirror',
  /** Part of a `replacing-N`. */
  'replacing',
  /** A leg ZFS still reads from (ONLINE, DEGRADED) while another leg is healthy: shrinking a working mirror stays a hand act. */
  'leg-in-service',
  /** No other leg is healthy: the leg may hold the last good copy. */
  'last-good-copy',
  /** The hot spare, while the leaf it stands in for is not healthy: the spare holds the good copy. */
  'original-not-healthy',
  /** The leaf a spare stands in for, while it is ONLINE again: detach the spare instead. */
  'original-healthy',
  /** The leaf a spare stands in for, while the spare is not ONLINE. */
  'spare-not-healthy',
  /** A `spare-N` that does not hold one leaf and one hot spare. */
  'unusual-shape',
])
export type VdevDetachRule = z.infer<typeof VdevDetachRule>

/**
 * What `POST /v1/pools/:name/vdevs/detach`'s job (`zpool.detach`) reports
 * (cr5.zv (b)), read BACK from `zpool status -jv` after the command.
 */
export const VdevDetachResult = z.object({
  pool: z.string(),
  /** The leaf as the request named it. */
  vdev: z.string(),
  outcome: VdevDetachCase,
  /** The device `zpool detach` was handed, as ZFS reports it. */
  detached: z.string(),
  /** The top-level vdev the disks that stayed sit in now (a two-way mirror that lost a leg is a single disk). */
  now: z.object({
    name: z.string(),
    type: VdevType,
    state: VdevState,
    disks: z.array(z.object({ device: z.string(), state: VdevState })),
  }),
  /** The hot spare of a spare case: back on the spare list, or a member of the vdev for good. */
  spare: z.object({ device: z.string(), now: z.enum(['available', 'member']) }).optional(),
})
export type VdevDetachResult = z.infer<typeof VdevDetachResult>

// --- Story 3.31: full pool expansion — eligibility/verdict read models -------

/** What a disk dropped onto a target vdev does. */
export const ExpansionOpKind = z.enum(['attach-leg', 'raidz-expand'])
export type ExpansionOpKind = z.infer<typeof ExpansionOpKind>

/**
 * Why an expansion target is refused — the UI turns this into a guiding message.
 *  - `version`     node's OpenZFS module is < 2.3.0 (no raidz expansion)
 *  - `flag`        pool's feature@raidz_expansion is disabled (offer zpool upgrade)
 *  - `busy`        a resilver or raidz-expansion reflow is in progress
 *  - `degraded`    a raidz can't be widened while degraded
 *  - `unsupported` the vdev type can't be expanded this way (e.g. draid)
 */
export const ExpansionGateReason = z.enum(['version', 'flag', 'busy', 'degraded', 'unsupported'])
export type ExpansionGateReason = z.infer<typeof ExpansionGateReason>

/** The node's raidz-expansion capability: module version × pool feature flag. */
export const ExpansionCapability = z.object({
  /** Detected local OpenZFS module version, e.g. "2.3.1"; null if undetectable. */
  zfsVersion: z.string().nullable(),
  /** Module is ≥ 2.3.0 (raidz expansion landed in OpenZFS 2.3.0). */
  moduleSupported: z.boolean(),
  /** Pool's feature@raidz_expansion state. */
  featureState: z.enum(['disabled', 'enabled', 'active', 'unknown']),
  /** feature is enabled or active (usable). */
  featureEnabled: z.boolean(),
  /** Both module + feature satisfied — raidz expansion is possible on this pool. */
  raidzExpandAvailable: z.boolean(),
})
export type ExpansionCapability = z.infer<typeof ExpansionCapability>

/** An in-progress resilver or raidz reflow that blocks any new expansion. */
export const ExpansionBusyState = z.object({
  busy: z.boolean(),
  /** The operation in progress — present only when busy. */
  operation: z.enum(['resilver', 'raidz-expand']).optional(),
  /** Progress 0–100 — present when derivable. */
  percentComplete: z.number().min(0).max(100).optional(),
  /** The vdev being reflowed (raidz-expand only), when known. */
  vdev: z.string().optional(),
})
export type ExpansionBusyState = z.infer<typeof ExpansionBusyState>

/**
 * Per top-level DATA vdev: what a disk-drop here does and whether it's allowed.
 * Capacity figures are raidz-expand only and are ESTIMATES (see advisories) —
 * live-verify on real hardware.
 */
export const ExpansionTarget = z.object({
  /** vdev name, e.g. "mirror-0", "raidz1-0", or a single-disk vdev's leaf name. */
  vdevName: z.string(),
  vdevType: VdevType,
  /** The operation a disk-drop performs here. */
  kind: ExpansionOpKind,
  allowed: z.boolean(),
  /** Refusal reason — present only when !allowed. */
  reason: ExpansionGateReason.optional(),
  /** Guiding message when refused (states the fix). */
  reasonDetail: z.string().optional(),
  /**
   * raidz-expand only: usable bytes of ONE added data column — the naive "+1
   * disk" figure the UI must NOT present as the whole truth (see honest gain).
   */
  naiveUsableGainBytes: z.number().nonnegative().optional(),
  /**
   * raidz-expand only: the HONEST realized usable gain — LESS than naive because
   * existing blocks keep their pre-expansion parity ratio until rewritten. An
   * ESTIMATE; omitted when the vdev's allocation is unknown.
   */
  honestUsableGainBytes: z.number().nonnegative().optional(),
  /** Advisories: rewrite-to-realize, wide-raidz1 widening, wasted excess, etc. */
  advisories: z.array(z.string()).default([]),
})
export type ExpansionTarget = z.infer<typeof ExpansionTarget>

/**
 * GET /v1/pools/:name/expansion — the composer's expansion eligibility (READ,
 * no mutation). One `targets` entry per top-level data vdev (the drag-drop
 * targets), plus the node capability and any blocking busy state.
 */
export const PoolExpansionReport = z.object({
  pool: PoolName,
  capability: ExpansionCapability,
  busy: ExpansionBusyState,
  targets: z.array(ExpansionTarget),
})
export type PoolExpansionReport = z.infer<typeof PoolExpansionReport>
