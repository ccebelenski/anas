import { z } from 'zod'
import { AhrArraySync, AhrPoolState, ArrayLevel, ArrayState } from './ahr.js'
import { DiskId, ISODateTime } from './common.js'
import { PoolState, PoolUnmanaged, VdevRole, VdevState, VdevType } from './zfs.js'

/**
 * Dashboard schemas (Epic 2). Two endpoints:
 *   - GET /v1/status    — the base aggregate (2.1–2.6): pool health, capacity,
 *                         disk-health counts, share status, jobs, warnings.
 *   - GET /v1/telemetry — a LIVE sample (2.7): ARC, per-pool & per-disk I/O
 *                         (bytes/s, IOPS, latency), and network throughput.
 *                         Sampled on demand over a ~1s window; NO stored history
 *                         (Principle 7 — the client polls while the panel is open
 *                         and keeps any rolling buffer itself).
 */

// ---- GET /v1/status : base aggregate (stories 2.1–2.6) -----------------------

/**
 * A problem surfaced prominently on the dashboard (2.5). The category list is
 * ADDITIVE — a new task kind adds its own rather than borrowing one, so a
 * warning always deep-links to the view that can fix it (`cloud` = the cloud
 * sync tasks of rclone.2; the prefix-parameterised warning builder in
 * services/task-units.ts carries it).
 */
export const DashboardWarning = z.object({
  level: z.enum(['warning', 'critical']),
  // `command` (cr.34): a command anasd gave up on is still stuck in the
  // kernel (GET /v1/health lists it) — no view fixes it, so no deep link.
  // `unavailable` (cr.35): one section of this summary could not be read in
  // time; its `ref` is the DashboardSection, the message names the command.
  category: z.enum(['pool', 'disk', 'scrub', 'share', 'capacity', 'replication', 'mount', 'backup', 'ahr', 'schedule', 'iscsi', 'cloud', 'command', 'unavailable']),
  message: z.string(),
  /** Optional target name (pool/disk/share) the UI can deep-link to. */
  ref: z.string().optional(),
})
export type DashboardWarning = z.infer<typeof DashboardWarning>

/** Compact per-pool health/capacity for the dashboard (subset of PoolSummary). */
export const PoolStatusBrief = z.object({
  name: z.string(),
  /** Present when ANAS does not manage this pool (cr3; see `PoolUnmanaged`). */
  unmanaged: PoolUnmanaged.optional(),
  state: PoolState,
  /**
   * Capacity used, 0–100. `null` = unknown (cr4, P-3): the `zpool list -j`
   * pool did not carry the field; the panel renders unknown and the capacity
   * warning is not raised off a value nobody read.
   */
  capacity: z.number().min(0).max(100).nullable(),
  /** Total size in bytes. `null` = unknown (cr4, P-3). */
  size: z.number().nonnegative().nullable(),
  /** Allocated space in bytes. `null` = unknown (cr4, P-3). */
  allocated: z.number().nonnegative().nullable(),
  /** Free space in bytes. `null` = unknown (cr4, P-3). */
  free: z.number().nonnegative().nullable(),
  /**
   * ZFS's permanent-error count, from the same parsed `zpool status -jv`
   * (cr5.zv). `null` = unknown: the status could not be read, or did not
   * report this pool — the card that counts permanent errors is not raised on
   * a value nobody read.
   */
  errorCount: z.number().int().nonnegative().nullable(),
  /**
   * A scan is running. `null` = unknown (cr3): `zpool status` could not be
   * read or did not report this pool; the `pools` section is then also listed
   * in `StatusSummary.unavailable`.
   */
  scanRunning: z.boolean().nullable(),
})
export type PoolStatusBrief = z.infer<typeof PoolStatusBrief>

/**
 * Fleet health roll-up, keyed by the fused SMART+ZFS healthStatus. Each count
 * is `null` when it could not be read (cr3: the disk inventory itself failed —
 * never a row of zeros); the `disks` section is then listed in `unavailable`.
 */
export const DiskHealthCounts = z.object({
  total: z.number().int().nonnegative().nullable(),
  healthy: z.number().int().nonnegative().nullable(),
  warning: z.number().int().nonnegative().nullable(),
  critical: z.number().int().nonnegative().nullable(),
  unknown: z.number().int().nonnegative().nullable(),
})
export type DiskHealthCounts = z.infer<typeof DiskHealthCounts>

/**
 * Share service status (2.3). Active flags omitted when not detectable. A
 * count is `null` when its config file could not be read (cr3: unreadable is
 * never zero); the `shares` section is then listed in `unavailable`.
 */
export const ShareStatusBrief = z.object({
  smbCount: z.number().int().nonnegative().nullable(),
  nfsCount: z.number().int().nonnegative().nullable(),
  smbActive: z.boolean().optional(),
  nfsActive: z.boolean().optional(),
})
export type ShareStatusBrief = z.infer<typeof ShareStatusBrief>

/** A recent/active job for the activity panel (2.4). */
export const JobBrief = z.object({
  id: z.string(),
  kind: z.string(),
  status: z.string(),
  startedAt: ISODateTime.optional(),
  /** When the job reached a terminal state; omitted while still running. */
  finishedAt: ISODateTime.optional(),
  /**
   * Elapsed time in ms: finishedAt−startedAt for finished jobs, now−startedAt
   *  for running ones. Omitted when the job never started.
   */
  durationMs: z.number().nonnegative().optional(),
})
export type JobBrief = z.infer<typeof JobBrief>

// ---- AHR pools on the dashboard (story 11.13, AHR-DESIGN §10 revision) --------

/**
 * A band-array member (or hot spare) disk, brief form for the dashboard
 * composite: its stable by-id identity (never truncated in the UI) and the raw
 * disk size that sizes its tile.
 */
export const AhrBandMemberBrief = z.object({
  id: DiskId,
  /**
   * The raw disk size, or null when the pool's disk list does not carry the
   * member (cr3.followup: unknown, never an invented 0; the panel's
   * `bytesOrUnknown` renders it as unknown).
   */
  sizeBytes: z.number().int().nonnegative().nullable(),
})
export type AhrBandMemberBrief = z.infer<typeof AhrBandMemberBrief>

/**
 * One band's summary for the dashboard's Pool → band → member-disk composite:
 * the band index, its RAID level, the redundant-member count, and the member
 * disks (hot spares are reported at pool level, not inside a band).
 */
export const AhrBandBrief = z.object({
  band: z.number().int().positive(),
  level: ArrayLevel,
  /** Redundant member count (excludes hot spares) — the "× N" of "RAID5 × 4". */
  memberCount: z.number().int().nonnegative(),
  members: z.array(AhrBandMemberBrief),
  /**
   * The band's SLICE size — the bytes each member contributes to this band,
   * which is what a 20 TB disk actually gives a 7.28 TiB band (11.19). Distinct
   * from `members[].sizeBytes`, which is the member's whole raw DISK size:
   * showing the disk size against a band was the confusion this closes.
   *
   * OPTIONAL for version skew: a pre-0.2.4 daemon does not send it, and the UI
   * falls back to exactly its previous rendering (the 0.2.0↔0.2.1 additive-field
   * precedent). Never synthesized — an absent height is shown as absent.
   */
  heightBytes: z.number().int().nonnegative().optional(),
  /**
   * The band array's own state (11.19) — the dashboard band header renders the
   * same pill the Details view does, so a degraded or rebuilding BAND is
   * visible without opening the pool. Optional: version skew, as above.
   */
  state: ArrayState.optional(),
  /**
   * Progress of a sync running on THIS band (11.19). Present only while one
   * runs — a band whose sync is QUEUED behind another carries `state:
   * 'recovering'` with NO sync (see issue #9's DELAYED semantics), which is how
   * consumers tell running from queued. Optional: version skew, as above.
   */
  sync: AhrArraySync.optional(),
})
export type AhrBandBrief = z.infer<typeof AhrBandBrief>

/**
 * Compact per-AHR-pool summary for the dashboard's headline Pools section
 * (11.13 — AHR pools render alongside ZFS pools). Derived from the live
 * {@link import('./ahr.js').AhrPool} topology; carries only what the dashboard
 * block renders. `usedBytes` is OMITTED when unavailable (an unmounted pool has
 * no btrfs usage read) — never a wrong number. Fail-open `[]` on any AHR read
 * error, same contract as every other /v1/status source.
 */
export const AhrPoolBrief = z.object({
  name: z.string(),
  state: AhrPoolState,
  /**
   * Bytes the filesystem sits on (LV size / btrfs device size), or null when
   * the topology read could not say (cr3.followup: `GET /v1/ahr`'s own
   * `capacity.usableBytes: null`, never an invented 0; the panel's
   * `knownNumber` renders it as unknown).
   */
  usableBytes: z.number().int().nonnegative().nullable(),
  /** Bytes in use; omitted when unavailable (e.g. the pool is unmounted). */
  usedBytes: z.number().int().nonnegative().optional(),
  /** Mountpoint when mounted, else the LV device path (check `mounted`). */
  mountpoint: z.string(),
  mounted: z.boolean(),
  /** Whether the pool carries the §12 @data/@snapshots subvolume layout; null = unknown (cr3: the mount table could not be read). */
  subvolLayout: z.boolean().nullable(),
  /** Bands bottom-up, each with its RAID level + redundant members. */
  bands: z.array(AhrBandBrief),
  /** Hot spare disk(s) attached to the pool (labeled spare bay in the UI). */
  spares: z.array(AhrBandMemberBrief),
})
export type AhrPoolBrief = z.infer<typeof AhrPoolBrief>

/**
 * One part of GET /v1/status, each read by its own collector (cr.35). A
 * collector that does not finish in time — or whose read timed out — leaves
 * its part of the summary as the empty shape AND names itself in
 * `StatusSummary.unavailable`, with an `unavailable` warning card saying
 * which command did not answer. The rest of the dashboard renders: one hung
 * read never turns the whole summary into an error, and an unreadable
 * section never reads as an empty one (no pools, zero disks).
 */
export const DashboardSection = z.enum([
  'pools',
  'disks',
  'shares',
  'jobs',
  'replication',
  'mounts',
  'backup',
  'cloud',
  'ahr',
  'ahrPools',
  'schedules',
  'iscsi',
])
export type DashboardSection = z.infer<typeof DashboardSection>

export const StatusSummary = z.object({
  node: z.string(),
  pools: z.array(PoolStatusBrief),
  disks: DiskHealthCounts,
  shares: ShareStatusBrief,
  jobs: z.array(JobBrief),
  warnings: z.array(DashboardWarning),
  /** AHR pools for the headline Pools section (11.13); `[]` fail-open. */
  ahrPools: z.array(AhrPoolBrief),
  /**
   * The sections that could not be read this time (cr.35) — their fields
   * above are the empty shape, NOT an observation. Absent from an older
   * daemon; `[]` when everything answered.
   */
  unavailable: z.array(DashboardSection).optional(),
  /**
   * cr3: ZFS is not available on this node (its kernel module could not be
   * loaded, or `zpool` is not installed) — the plain statement the panel shows
   * in place of "No pools". `pools` is then `[]` as an answer: no ZFS pool can
   * exist. Absent when ZFS answered, and on an older daemon.
   */
  zfsUnavailable: z.string().optional(),
})
export type StatusSummary = z.infer<typeof StatusSummary>

// ---- GET /v1/telemetry : live sampled performance (story 2.7) ----------------

/**
 * I/O rates over the sample window. Latency is the average wait in nanoseconds
 *  (`zpool iostat -pl`), null when the device was idle / unavailable.
 */
export const IoStats = z.object({
  readBytesPerSec: z.number().nonnegative(),
  writeBytesPerSec: z.number().nonnegative(),
  readIops: z.number().nonnegative(),
  writeIops: z.number().nonnegative(),
  readLatencyNs: z.number().nonnegative().nullable(),
  writeLatencyNs: z.number().nonnegative().nullable(),
})
export type IoStats = z.infer<typeof IoStats>

export const ArcTelemetry = z.object({
  /**
   * Hit ratio over the window, 0–1 (falls back to the lifetime ratio when the
   *  window had no ARC accesses).
   */
  hitRatio: z.number().min(0).max(1),
  /** Current ARC size (bytes). */
  size: z.number().nonnegative(),
  /** Target size `c` (bytes). */
  target: z.number().nonnegative(),
  /** Max size `c_max` (bytes). */
  max: z.number().nonnegative(),
  /** L2ARC, null when none is configured. */
  l2: z.object({
    hitRatio: z.number().min(0).max(1),
    size: z.number().nonnegative(),
  }).nullable(),
})
export type ArcTelemetry = z.infer<typeof ArcTelemetry>

/** Leaf-disk I/O. Its pool and vdev are implied by nesting. */
export const DiskTelemetry = IoStats.extend({
  /** Stable by-id / identity (mapped from the iostat leaf name). */
  id: z.string(),
})
export type DiskTelemetry = z.infer<typeof DiskTelemetry>

/**
 * A vdev's aggregate I/O plus its topology (joined from `zpool status`) and
 *  the leaf disks it contains.
 */
export const VdevTelemetry = IoStats.extend({
  /** ZFS vdev name, e.g. "mirror-0". */
  name: z.string(),
  /** Topology type (mirror/raidz/…/disk). */
  type: VdevType,
  /**
   * Role within the pool (data/log/cache/special/dedup/spare). Absent when
   * `zpool status` could not be read or did not name this vdev (cr3: never a
   * guessed 'data').
   */
  role: VdevRole.optional(),
  /**
   * Vdev state (ONLINE/DEGRADED/FAULTED/...). Absent when `zpool status` could
   * not be read or did not name this vdev (cr3: never a guessed 'ONLINE').
   */
  state: VdevState.optional(),
  disks: z.array(DiskTelemetry),
})
export type VdevTelemetry = z.infer<typeof VdevTelemetry>

/** A pool's aggregate I/O plus the vdevs beneath it. */
export const PoolTelemetry = IoStats.extend({
  name: z.string(),
  vdevs: z.array(VdevTelemetry),
})
export type PoolTelemetry = z.infer<typeof PoolTelemetry>

// ---- AHR pool I/O telemetry (story 11.15, AHR-DESIGN §10) --------------------
//
// The AHR analog of the ZFS pool → vdev → disk I/O tree, derived from two
// /proc/diskstats samples ~1s apart (the same window ARC/net use): the pool's
// LV (dm device) is the pool level, each band's md array is the vdev level, and
// each band member's partition is the leaf disk. Same {@link IoStats} shape and
// ZFS-parallel field names — so the dashboard renders an AHR block's I/O strip
// with the SAME visual language as a ZFS block.
//
// LATENCY IS AWAIT, honestly labeled: `readLatencyNs`/`writeLatencyNs` are the
// diskstats await (per-direction tick-delta / io-delta), the total wait a
// request saw — NOT the device-service-time split ZFS's `disk_wait` gives. A
// direction with no completed I/O in the window reports `null` (idle), never a
// NaN or a fabricated 0.

/**
 * One band array's aggregate I/O (the md device) plus its member-disk leaves.
 * Parallels {@link VdevTelemetry}: the md array is a band's vdev-analog. Hot
 * spares carry no band I/O and are excluded (matching the §10 briefs).
 */
export const AhrBandTelemetry = IoStats.extend({
  /** Band index (1-based, bottom-up) — matches the /v1/status brief's band. */
  band: z.number().int().positive(),
  level: ArrayLevel,
  /** Member-disk I/O (each member partition's diskstats), keyed by disk by-id. */
  disks: z.array(DiskTelemetry),
})
export type AhrBandTelemetry = z.infer<typeof AhrBandTelemetry>

/**
 * An AHR pool's aggregate I/O (its LV) plus the bands beneath it. Parallels
 * {@link PoolTelemetry}; name-matched to the /v1/status `ahrPools` brief, the
 * same way ZFS `pools` telemetry is name-matched to its status pool.
 */
export const AhrPoolTelemetry = IoStats.extend({
  name: z.string(),
  bands: z.array(AhrBandTelemetry),
})
export type AhrPoolTelemetry = z.infer<typeof AhrPoolTelemetry>

export const NetInterface = z.object({
  name: z.string(),
  rxBytesPerSec: z.number().nonnegative(),
  txBytesPerSec: z.number().nonnegative(),
})
export type NetInterface = z.infer<typeof NetInterface>

export const NetTelemetry = z.object({
  interfaces: z.array(NetInterface),
  totalRxBytesPerSec: z.number().nonnegative(),
  totalTxBytesPerSec: z.number().nonnegative(),
})
export type NetTelemetry = z.infer<typeof NetTelemetry>

export const Telemetry = z.object({
  sampledAt: ISODateTime,
  /** Length of the sample window in ms (~1000). */
  windowMs: z.number().nonnegative(),
  /** `null` when arcstats could not be read (cr3: never a 0% ARC). */
  arc: ArcTelemetry.nullable(),
  /** Nested pool → vdevs[] → disks[] I/O tree. */
  pools: z.array(PoolTelemetry),
  /**
   * Why the ZFS pool I/O tree could not be sampled (cr3): `zpool list -j` or
   * `zpool iostat` could not be read, or the whole sample failed. `pools` is
   * then not an observation: it may be empty while pools exist. Absent when
   * the pool sample was read, and on an older daemon.
   */
  poolsUnavailable: z.string().optional(),
  /**
   * AHR pools' I/O tree (pool LV → band md → member disk), diskstats-derived
   * (11.15). Name-matched to the /v1/status `ahrPools` briefs. `[]` fail-open —
   * an AHR resolve error degrades this to empty without touching ZFS telemetry.
   */
  ahrPools: z.array(AhrPoolTelemetry),
  /** `null` when /proc/net/dev could not be read (cr3: never zero traffic). */
  net: NetTelemetry.nullable(),
})
export type Telemetry = z.infer<typeof Telemetry>
