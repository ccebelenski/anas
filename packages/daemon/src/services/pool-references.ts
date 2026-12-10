import type { CommandExecutor } from '../executor/types.js'
import type { BackupTaskStore } from './backup-units.js'
import type { CloudTaskStore } from './cloud-units.js'
import type { ReplicationTaskStore } from './replication-units.js'
import type { SnapshotScheduleStore } from './snapshot-schedule-units.js'
import { effectiveArchiveKind, isPathWithin, zvolDatasetFromPath } from '@anas/shared'
import { parseFindmnt, readFindmntTable } from '../parsers/findmnt.js'
import { parsePoolMountpoints } from '../parsers/zfs-list.js'
import { backupTasks } from './backup-units.js'
import { cloudTasks } from './cloud-units.js'
import { nfsExports } from './exports-owner.js'
import { fstabMounts } from './fstab-owner.js'
import { replicationTasks } from './replication-units.js'
import { readScrubSchedule, SCRUB_SERVICE_NAME } from './scrub-schedule-units.js'
import { smbConfFile } from './smb-conf-file.js'
import { SMB_OTHER_CONFIG_WARNING, smbShares } from './smb-conf-owner.js'
import { snapshotSchedules } from './snapshot-schedule-units.js'
import { listServiceUnitsChecked } from './systemd-unit-store.js'
import { listIsComplete } from './task-units.js'

/**
 * Story cr.24 — ONE helper answering "what references this path?".
 *
 * A pool export or destroy (ZFS) and a pool destroy (AHR) list every REFERENCE
 * whose path lives on the pool — an SMB share, an NFS export, a backup task
 * source, a replication task, a cloud-sync task, a snapshot / scrub schedule, an
 * ANAS mount — in the confirm warnings, so the operator decides with the facts.
 * They do not refuse (state the failure mode once, §2 "Guide, don't just warn");
 * the job re-reads the same list before it acts (ruling (j)) and reports
 * references that appeared after the confirm in the result.
 *
 * Every source is read through the module's existing reader (Principle 11), and
 * a source that CANNOT be read is reported as an {@link UnreadablePoolSource} —
 * never silently skipped, because "could not read" must not read as "nothing
 * references the pool". Every task store answers completeness from its one
 * list answer — the factory stores' `listIsComplete`, the schedules'
 * `readScheduleList().complete` (own.13 2a fold d) — so a unit file that cannot
 * be read, does not parse, or names another task, and an unlistable directory,
 * are all disclosed. The scrub timer keeps `listServiceUnitsChecked`.
 *
 * Path matching uses the shared `isPathWithin` (never a string prefix).
 * References that are intrinsic to the pool itself — the snapshot target, the
 * replication source/target pool, the AHR scrub-timer pool list — are matched
 * by the pool NAME in the dataset-name namespace.
 *
 * DELIBERATE NON-REFERENCE (a judgement call on the spec): a ZFS pool's
 * `org.debian:periodic-scrub` property is not listed. It lives ON the pool,
 * disappears with it, and reads as "on" by default (`zfs get` failing
 * fail-opens to the distro default), so reporting it would warn on every pool
 * that merely has the default on. Only the AHR node-level `anas-scrub` timer
 * dangles (its pool list names a pool that will no longer exist) and is listed.
 *
 * Story cr5.dr widened the READER from pools to any ZFS SCOPE: the pool's name
 * space IS a dataset name space, so a dataset door passes the dataset's full
 * name as `ctx.pool` and the same matching answers "at or under the dataset"
 * (see {@link readDatasetReferences}).
 */

const ZFS = '/usr/sbin/zfs'

/** The kinds of reference this helper can find, and can fail to read. */
export type PoolReferenceKind
  = | 'smb'
    | 'nfs'
    | 'backup'
    | 'replication'
    | 'cloud'
    | 'snapshot-schedule'
    | 'scrub-schedule'
    | 'mount'

/** One thing that references a path on the pool. */
export interface PoolReference {
  kind: PoolReferenceKind
  /** The reference's name — a share name, a task name, a schedule label, a mountpoint. */
  name: string
  /** The path (or dataset name) on the pool that the reference points at. */
  path: string
}

/**
 * What can fail to be read: a reference kind's own store, or the POOL'S PATH
 * LIST itself (`pool-paths`, cr.57 / review L25) — without it no path-based
 * kind can be judged, so it is disclosed rather than read as "nothing".
 */
export type PoolReferenceSource
  = | PoolReferenceKind
    | 'pool-paths'
    /**
     * The main smb.conf was read, but it loads other configuration ANAS does
     * not read (own.5): a share defined there may sit on the pool unseen.
     */
    | 'smb-other-config'

/** A source that could not be read — the caller discloses it at the confirm door. */
export interface UnreadablePoolSource {
  kind: PoolReferenceSource
  unreadable: true
}

/** Everything {@link readPoolReferences} found. */
export interface PoolReferenceRead {
  refs: PoolReference[]
  unreadableSources: UnreadablePoolSource[]
}

/**
 * The task stores the server built once (own.13 2a fold) — a reference reader
 * asks these instead of building a second store on the same directory. Each
 * kind is optional: absent (a caller with no route above it, e.g. a test) it
 * is built from `systemdDir`.
 */
export interface PoolReferenceStores {
  backup?: BackupTaskStore
  cloud?: CloudTaskStore
  replication?: ReplicationTaskStore
  schedule?: SnapshotScheduleStore
}

/** What the helper needs to answer "what references this pool". */
export interface PoolReferenceContext {
  executor: CommandExecutor
  /**
   * The scope in the ZFS dataset-name namespace, matched by the name-based
   * kinds (replication source/target, snapshot / AHR scrub targets): a POOL
   * name today; since cr5.dr a dataset door passes the dataset's FULL name
   * ({@link readDatasetReferences}), and "in the namespace" reads as "at or
   * under the scope".
   */
  pool: string
  /**
   * The paths the pool owns — its datasets' mountpoints (ZFS) or its mounted
   * `@data` path (AHR). References whose path is at or under one of these count.
   */
  paths: string[]
  /**
   * The caller could not read the whole path list (cr.57 / review L25: a
   * failed `zfs list` or `findmnt`). `paths` then holds what WAS read (maybe
   * nothing); the read reports an unreadable `pool-paths` source so the
   * confirm door says the path-based kinds could not be fully checked —
   * "could not read" never reads as "nothing references the pool".
   */
  pathsUnreadable?: boolean
  /**
   * smb.conf location (config IS the API). Absent ⇒ the SMB-share kind is not
   * checked. An unreadable file · unreadable:smb.
   */
  smbConfPath?: string
  /** /etc/exports location. Absent ⇒ the NFS-export kind is not checked. */
  exportsPath?: string
  /**
   * The systemd unit directory holding the task/schedule stores. Absent ⇒ the
   * unit-store kinds (backup, cloud, replication, schedules, AHR scrub) are NOT
   * checked at all, and no `unreadable` is reported for them.
   */
  systemdDir?: string
  /** The server's task stores; absent, each is built from `systemdDir`. */
  stores?: PoolReferenceStores
  /** /etc/fstab location for the ANAS-mount reference. Absent ⇒ not checked. */
  fstabPath?: string
  /**
   * What fstab may carry of the pool's OWN filesystems — the pool itself, never
   * a reference to it (story cr.31 D3). The confirm already says the pool's
   * filesystem goes; listing its own line as "a mount beneath this pool" named
   * the pool as a reference to itself on every AHR destroy.
   *
   *  - `mountpoints`: an AHR pool's mounted `@data` path — the fstab line ANAS
   *    wrote for the pool. An entry AT one of these is the pool's own mount;
   *    an entry UNDER one is still a reference.
   *  - `zfsDatasets`: a ZFS pool's datasets mount themselves (no fstab line),
   *    except a `mountpoint=legacy` dataset, which is mounted through fstab
   *    (`<pool>/<ds> <dir> zfs …`). An fstab entry of fstype `zfs` whose spec
   *    is a dataset of this pool is the pool's own dataset, not a reference.
   */
  ownMounts?: { mountpoints?: string[], zfsDatasets?: boolean }
  /**
   * Story cr.39: read ONLY these kinds (absent = every kind the paths above
   * enable). A mount's path is not in any pool's dataset namespace, so the
   * dataset-matched kinds (replication, snapshot and scrub schedules) cannot
   * reference it — reading their stores would only add "could not check"
   * disclosures for references that cannot exist.
   */
  kinds?: ReadonlySet<PoolReferenceKind>
}

/**
 * The identity of one reference for the confirm-vs-job comparison: a reference
 * that appeared after the confirm has a key the confirmed list does not carry.
 */
export function poolReferenceKey(ref: PoolReference): string {
  return `${ref.kind}|${ref.name}|${ref.path}`
}

/** What ends a ZFS dataset name inside a wider name: a snapshot `@`, or a bind mount's findmnt source suffix `tank/a[/sub]`. */
const ZFS_NAME_SUFFIX_RE = /[@[]/

/**
 * Is a ZFS name (a dataset, or a findmnt zfs SOURCE carrying a `[/sub]` bind
 * suffix) at or under `scope`? The scope is a pool name or (cr5.dr) a dataset
 * name: `tank` covers the whole pool; `tank/a` covers `tank/a` and `tank/a/b`
 * but never the sibling `tank/ab` and never the parent `tank`. For a pool
 * scope this is exactly the old pool-rooted reading (a pool name has no `/`).
 */
function nameAtOrUnder(name: string, scope: string): boolean {
  const dataset = name.split(ZFS_NAME_SUFFIX_RE, 1)[0]
  return dataset === scope || dataset.startsWith(`${scope}/`)
}

const TRAILING_SLASHES_RE = /\/+$/

/** The same directory, ignoring trailing slashes (`/mnt/x/` is `/mnt/x`). */
function samePath(a: string, b: string): boolean {
  const strip = (p: string) => (p.length > 1 ? p.replace(TRAILING_SLASHES_RE, '') : p)
  return strip(a) === strip(b)
}

/**
 * Is this fstab entry one of the pool's OWN filesystems (story cr.31 D3,
 * {@link PoolReferenceContext.ownMounts}) rather than something mounted
 * beneath it?
 */
function isOwnMount(entry: { spec: string, mountpoint: string, fstype: string }, ctx: PoolReferenceContext): boolean {
  const own = ctx.ownMounts
  if (!own)
    return false
  if (own.mountpoints?.some(mp => samePath(mp, entry.mountpoint)))
    return true
  return own.zfsDatasets === true && entry.fstype === 'zfs' && nameAtOrUnder(entry.spec, ctx.pool)
}

/**
 * Is `path` at or under one of the pool's own paths? The one question every
 * path-based reference kind asks — shared `isPathWithin`, never a prefix splice.
 */
function pathAtOrUnder(path: string, poolPaths: string[]): boolean {
  return poolPaths.some(mp => isPathWithin(mp, path))
}

/**
 * Read every reference and every unreadable source for the pool. Never throws:
 * an unreadable source is reported, not propagated — the confirm door must get
 * a full answer (refs + what could not be checked) in one call.
 */
export async function readPoolReferences(ctx: PoolReferenceContext): Promise<PoolReferenceRead> {
  const refs: PoolReference[] = []
  const unreadableSources: UnreadablePoolSource[] = []
  const onPoolPath = (path: string) => pathAtOrUnder(path, ctx.paths)
  const wanted = (kind: PoolReferenceKind): boolean => !ctx.kinds || ctx.kinds.has(kind)
  if (ctx.pathsUnreadable)
    unreadableSources.push({ kind: 'pool-paths', unreadable: true })

  // --- SMB shares (smb.conf) + NFS exports (/etc/exports) -------------------
  // The owner answers absent separately: an ABSENT file genuinely has no shares
  // (the "samba removed" case in share-identity.ts is this exact reading), so
  // only a file that is there and unreadable is an unreadable source.
  if (ctx.smbConfPath && wanted('smb')) {
    const smbRead = await smbConfFile.read(ctx.smbConfPath)
    if (smbRead.code === 'unreadable') {
      unreadableSources.push({ kind: 'smb', unreadable: true })
    }
    else {
      for (const share of smbShares.text.shares(smbRead.code === 'ok' ? smbRead.text : '')) {
        if (onPoolPath(share.path))
          refs.push({ kind: 'smb', name: share.name, path: share.path })
      }
      // own.5: the file itself was read, but it loads other configuration;
      // disclosed IN ADDITION to the references found in the main file.
      if (smbRead.code === 'ok' && smbShares.text.otherConfiguration(smbRead.text).length > 0)
        unreadableSources.push({ kind: 'smb-other-config', unreadable: true })
    }
  }

  if (ctx.exportsPath && wanted('nfs')) {
    const exportsRead = await nfsExports.pathsOf(ctx.exportsPath)
    if (exportsRead.code === 'unreadable') {
      unreadableSources.push({ kind: 'nfs', unreadable: true })
    }
    else {
      for (const expPath of exportsRead.code === 'ok' ? exportsRead.paths : []) {
        if (onPoolPath(expPath))
          refs.push({ kind: 'nfs', name: expPath, path: expPath })
      }
    }
  }

  // --- Unit-store kinds (backup, cloud, replication, schedules, AHR scrub) --
  if (ctx.systemdDir) {
    const dir = ctx.systemdDir
    // The server's stores where it passed them (own.13 2a fold); a caller with
    // no route above it (a test) builds each on the same directory.
    if (wanted('backup')) {
      // own.13 2a fold (d): every kind's completeness is the SAME answer — the
      // factory stores read listIsComplete; the schedule store's `complete`
      // from readScheduleList agrees (an unlistable directory is not complete).
      const backupList = await (ctx.stores?.backup ?? backupTasks(dir)).list()
      if (!listIsComplete(backupList))
        unreadableSources.push({ kind: 'backup', unreadable: true })
      for (const task of backupList.code === 'ok' ? backupList.items : []) {
        for (const archive of task.archives ?? []) {
          if (onPoolPath(archive.path)) {
            refs.push({ kind: 'backup', name: task.name, path: archive.path })
          }
          else if (effectiveArchiveKind(archive) === 'img') {
            // An `img` archive's source may be a ZVOL DEVICE (`/dev/zvol/<pool>/<vol>`),
            // which is not a path under a mountpoint — match it by its dataset name.
            const dataset = zvolDatasetFromPath(archive.path)
            if (dataset && nameAtOrUnder(dataset, ctx.pool))
              refs.push({ kind: 'backup', name: task.name, path: archive.path })
          }
        }
      }
    }

    if (wanted('cloud')) {
      const cloudList = await (ctx.stores?.cloud ?? cloudTasks(dir)).list()
      if (!listIsComplete(cloudList))
        unreadableSources.push({ kind: 'cloud', unreadable: true })
      for (const task of cloudList.code === 'ok' ? cloudList.items : []) {
        if (onPoolPath(task.source))
          refs.push({ kind: 'cloud', name: task.name, path: task.source })
      }
    }

    if (wanted('replication')) {
      const replication = await (ctx.stores?.replication ?? replicationTasks(dir)).list()
      if (!listIsComplete(replication))
        unreadableSources.push({ kind: 'replication', unreadable: true })
      for (const task of replication.code === 'ok' ? replication.items : []) {
        // cr5.dr: the task's FULL dataset names are matched against the scope,
        // not its pool part alone — a dataset destroy names a task whose
        // source dataset IS the dataset or sits below it. For a pool scope
        // this answers exactly what `task.source.pool === ctx.pool` did (the
        // full name always lives inside its pool's namespace).
        const sourcePath = task.source.dataset === '' ? task.source.pool : `${task.source.pool}/${task.source.dataset}`
        if (nameAtOrUnder(sourcePath, ctx.pool))
          refs.push({ kind: 'replication', name: task.name, path: sourcePath })
        // A LOCAL target on this scope (stage-3 `location.kind` defaults to
        // local): a remote target's zfs recv runs on the other node and does
        // not live here.
        const location = task.target.location
        if (location === undefined || location.kind === 'local') {
          const dataset = task.target.dataset ?? ''
          const targetPath = dataset === '' ? task.target.pool : `${task.target.pool}/${dataset}`
          if (nameAtOrUnder(targetPath, ctx.pool))
            refs.push({ kind: 'replication', name: task.name, path: targetPath })
        }
      }
    }

    if (wanted('snapshot-schedule')) {
      const schedules = await (ctx.stores?.schedule ?? snapshotSchedules(dir)).readScheduleList()
      if (!schedules.complete)
        unreadableSources.push({ kind: 'snapshot-schedule', unreadable: true })
      for (const schedule of schedules.schedules) {
        if (schedule.target.kind === 'zfs' && nameAtOrUnder(schedule.target.dataset, ctx.pool))
          refs.push({ kind: 'snapshot-schedule', name: schedule.name, path: schedule.target.dataset })
        if (schedule.target.kind === 'ahr' && schedule.target.pool === ctx.pool)
          refs.push({ kind: 'snapshot-schedule', name: schedule.name, path: schedule.target.pool })
      }
    }

    // The node-level AHR scrub timer lists the pools it scrubs. An ABSENT unit
    // is no schedule; an unreadable unit dir, or a unit FILE that exists but
    // does not parse as ours, means the pool list could not be read and is
    // disclosed (never assumed absent).
    if (wanted('scrub-schedule')) {
      const scrubListed = await listServiceUnitsChecked(dir, 'anas-scrub')
      const scrub = await readScrubSchedule(dir)
      if (!scrubListed.complete || (scrubListed.files.includes(SCRUB_SERVICE_NAME) && scrub === null)) {
        unreadableSources.push({ kind: 'scrub-schedule', unreadable: true })
      }
      else if (scrub && scrub.pools.includes(ctx.pool)) {
        refs.push({ kind: 'scrub-schedule', name: 'ANAS scrub timer', path: ctx.pool })
      }
    }
  }

  // --- ANAS mounts (fstab) whose mountpoint is under the pool — never the
  // pool's own filesystem (cr.31 D3) ------------------------------------------
  if (ctx.fstabPath && wanted('mount')) {
    const fstab = await fstabMounts.read(ctx.fstabPath)
    if (fstab.code === 'ok') {
      for (const entry of fstab.entries) {
        if (onPoolPath(entry.mountpoint) && !isOwnMount(entry, ctx))
          refs.push({ kind: 'mount', name: entry.mountpoint, path: entry.mountpoint })
      }
    }
    else if (fstab.code === 'unreadable') {
      unreadableSources.push({ kind: 'mount', unreadable: true })
    }
    // An absent fstab configures no mounts.
  }

  return { refs, unreadableSources }
}

/** What {@link readZfsScopePaths} answers: the paths the scope owns, and whether that could be fully read. */
export interface ZfsScopePaths {
  paths: string[]
  /** The `zfs list` or the mount-table read failed — `paths` holds only what WAS read, and the door discloses it (cr.57 / review L25). */
  unreadable: boolean
}

/**
 * The ONE derivation of "the paths a ZFS scope owns" (story cr5.dr: lifted out
 * of the pool routes' closure so the pool door and the dataset door ask the
 * same question and get the same answer). `scope` is a POOL name or a DATASET
 * name: for `tank` every dataset of the pool, for `tank/a` the dataset and its
 * descendants — never the sibling `tank/ab`, never the parent `tank`.
 *
 * Read FRESH each call so the confirm door and the job see the scope as it is
 * now (the job-time re-read is the whole point of ruling (j)). Only path
 * mountpoints count: `legacy`/`none`/`-` have no path a reference points at.
 *
 * cr.57 (review L25), two more facts: a `mountpoint=legacy` dataset has a
 * path all the same — wherever it is MOUNTED (fstab or by hand) — so every
 * live mount whose filesystem is one of the scope's datasets (`findmnt`,
 * fstype `zfs`, source at or under the scope) adds its target; and a read
 * that fails is `unreadable`, never "the scope has no paths" (the strict
 * read here; `readPoolMountpoints` stays fail-open for its other callers).
 */
export async function readZfsScopePaths(executor: CommandExecutor, scope: string): Promise<ZfsScopePaths> {
  const paths = new Set<string>()
  let unreadable = false
  const list = await executor.exec(ZFS, ['list', '-H', '-o', 'name,mountpoint,mounted'])
  if (list.exitCode === 0) {
    for (const [dataset, m] of parsePoolMountpoints(list.stdout)) {
      if (nameAtOrUnder(dataset, scope) && m.mountpoint.startsWith('/'))
        paths.add(m.mountpoint)
    }
  }
  else {
    unreadable = true
  }
  // cr.60 (L26): the ONE strict mount-table read (a wrong shape at any
  // depth is unreadable too; `nameAtOrUnder` already cuts a bind's `[fsroot]`
  // suffix, so `tank[/home]` counts as pool tank's).
  const mounted = await readFindmntTable(executor, ['--json', '--real'])
  if (mounted !== null) {
    for (const fs of parseFindmnt(mounted)) {
      if (fs.fstype === 'zfs' && fs.target.startsWith('/') && nameAtOrUnder(fs.source, scope))
        paths.add(fs.target)
    }
  }
  else {
    unreadable = true
  }
  return { paths: [...paths], unreadable }
}

/**
 * The confirm-door sentence for ONE reference (story cr.24). The KIND and the
 * NAME are always present so the operator can act on the warning, and the path
 * says where it points at. ASCII only (the confirm body can become a job error
 * and a notification body line — the mojibake rule).
 *
 * `noun` names the scope the reference sits on: `'pool'` everywhere it always
 * did, `'dataset'` for the dataset destroy door (cr5.dr) — the one word the
 * two doors differ by.
 */
export function poolReferenceWarning(ref: PoolReference, noun: 'pool' | 'dataset' = 'pool'): string {
  switch (ref.kind) {
    case 'smb':
      return `SMB share '${ref.name}' serves '${ref.path}', which is a path on this ${noun}, and will stop working`
    case 'nfs':
      return `NFS export '${ref.name}' serves a path on this ${noun} and will stop working`
    case 'backup':
      return `Backup task '${ref.name}' backs up '${ref.path}', which lives on this ${noun} - the source disappears with it`
    case 'replication':
      return `Replication task '${ref.name}' references '${ref.path}' on this ${noun} and will break`
    case 'cloud':
      return `Cloud-sync task '${ref.name}' syncs '${ref.path}', which lives on this ${noun}`
    case 'snapshot-schedule':
      return `Snapshot schedule '${ref.name}' takes snapshots of '${ref.path}' on this ${noun}`
    case 'scrub-schedule':
      return `Scrub schedule '${ref.name}' targets '${ref.path}' on this ${noun}`
    case 'mount':
      return `Mount '${ref.name}' is mounted beneath this ${noun} and will stop working`
  }
}

/**
 * The confirm-door sentence for ONE unreadable source (story cr.24): says
 * exactly which kind could not be read and invites a hand check — the "fail-open
 * is not fail-silent (D3)" disclosure pattern the LUN-claims reads already use.
 */
export function poolUnreadableWarning(source: UnreadablePoolSource, pool: string): string {
  switch (source.kind) {
    case 'pool-paths':
      return `ANAS could not read every path on '${pool}' (its datasets' mountpoints and the filesystems mounted from it), so it could not fully check whether a share, export, backup or cloud-sync task, or mount uses a path on it. Verify them before confirming.`
    case 'smb':
      return `ANAS could not read smb.conf, so it could not check whether an SMB share references '${pool}'. If this node has SMB shares, verify their paths before confirming.`
    case 'smb-other-config':
      return SMB_OTHER_CONFIG_WARNING
    case 'nfs':
      return `ANAS could not read /etc/exports, so it could not check whether an NFS export references '${pool}'. If this node exports NFS, verify the exports before confirming.`
    case 'backup':
      return `ANAS could not read the backup task store, so it could not check whether a backup task sources from '${pool}'. If this node has backup tasks, verify their sources before confirming.`
    case 'replication':
      return `ANAS could not read the replication task store, so it could not check whether a replication task references '${pool}'. If this node has replication tasks, verify them before confirming.`
    case 'cloud':
      return `ANAS could not read the cloud-sync task store, so it could not check whether a cloud-sync task syncs a path on '${pool}'. If this node has cloud-sync tasks, verify their sources before confirming.`
    case 'snapshot-schedule':
      return `ANAS could not read the snapshot schedule store, so it could not check whether a snapshot schedule targets '${pool}'. If this node has snapshot schedules, verify them before confirming.`
    case 'scrub-schedule':
      return `ANAS could not read the scrub schedule, so it could not check whether it targets '${pool}'. If scrubs are scheduled, verify them before confirming.`
    case 'mount':
      return `ANAS could not read /etc/fstab, so it could not check whether a mount lives beneath '${pool}'. If this node has mounts, verify their mountpoints before confirming.`
  }
}

/**
 * The confirm-door warnings for a whole read: one per reference, then one per
 * unreadable source — built in the route, but the sentence style lives here so
 * Pools and AHR never drift.
 */
export function poolReferenceWarnings(read: PoolReferenceRead, pool: string): string[] {
  return [
    ...read.refs.map(ref => poolReferenceWarning(ref)),
    ...read.unreadableSources.map(s => poolUnreadableWarning(s, pool)),
  ]
}

// ---------------------------------------------------------------------------
// Story cr.39 — what rides a MOUNT's path (EPICS §2 Mounts: "unmount
// cross-checks shares and backup tasks riding the path"; WAVE3-DESIGN §10 Q4:
// warn, never refuse). The SAME reader as the pools, scoped to the kinds a
// path can carry; the sentences say "this mount" instead of "this pool".
// ---------------------------------------------------------------------------

/**
 * The kinds that can reference a path on a mount: shares, exports, the
 * path-sourced tasks, and an fstab mount nested beneath it. Replication and
 * snapshot/scrub schedules address datasets by pool name, which an NFS/CIFS
 * mountpoint never is.
 */
export const MOUNT_REFERENCE_KINDS: ReadonlySet<PoolReferenceKind> = new Set<PoolReferenceKind>(['smb', 'nfs', 'backup', 'cloud', 'mount'])

/** Where the reference sources live — the same paths the share/task/mount routes edit. */
export interface MountReferenceContext {
  executor: CommandExecutor
  mountpoint: string
  smbConfPath?: string
  exportsPath?: string
  systemdDir?: string
  /** The server's task stores; absent, each is built from `systemdDir`. */
  stores?: PoolReferenceStores
  fstabPath?: string
}

/**
 * Everything that references a path at or under `mountpoint`, and every
 * source that could not be read. The mount's OWN fstab line is not a
 * reference to itself (cr.31 D3's rule, by mountpoint); a line mounted
 * beneath it is. Never throws.
 */
export async function readMountReferences(ctx: MountReferenceContext): Promise<PoolReferenceRead> {
  return readPoolReferences({
    executor: ctx.executor,
    // No dataset-matched kind is read (MOUNT_REFERENCE_KINDS), and a zvol
    // device path's dataset never starts with `/`, so the "pool" namespace
    // matches nothing here.
    pool: ctx.mountpoint,
    paths: [ctx.mountpoint],
    ownMounts: { mountpoints: [ctx.mountpoint] },
    kinds: MOUNT_REFERENCE_KINDS,
    ...(ctx.smbConfPath ? { smbConfPath: ctx.smbConfPath } : {}),
    ...(ctx.exportsPath ? { exportsPath: ctx.exportsPath } : {}),
    ...(ctx.systemdDir ? { systemdDir: ctx.systemdDir } : {}),
    ...(ctx.stores ? { stores: ctx.stores } : {}),
    ...(ctx.fstabPath ? { fstabPath: ctx.fstabPath } : {}),
  })
}

/** The confirm-door sentence for ONE reference riding a mount. ASCII only (the mojibake rule). */
export function mountReferenceWarning(ref: PoolReference): string {
  switch (ref.kind) {
    case 'smb':
      return `SMB share '${ref.name}' serves '${ref.path}', which is on this mount, and stops working while it is not mounted`
    case 'nfs':
      return `NFS export '${ref.name}' serves a path on this mount and stops working while it is not mounted`
    case 'backup':
      return `Backup task '${ref.name}' backs up '${ref.path}', which is on this mount - its source is missing while it is not mounted`
    case 'cloud':
      return `Cloud-sync task '${ref.name}' syncs '${ref.path}', which is on this mount - its source is missing while it is not mounted`
    case 'mount':
      return `Mount '${ref.name}' is mounted beneath this mount and stops working with it`
    default:
      return poolReferenceWarning(ref)
  }
}

/** The confirm-door sentence for ONE source that could not be read (the D3 disclosure). */
export function mountUnreadableWarning(source: UnreadablePoolSource, mountpoint: string): string {
  switch (source.kind) {
    case 'smb':
      return `ANAS could not read smb.conf, so it could not check whether an SMB share serves a path on '${mountpoint}'. If this node has SMB shares, verify their paths before confirming.`
    case 'smb-other-config':
      return SMB_OTHER_CONFIG_WARNING
    case 'nfs':
      return `ANAS could not read /etc/exports, so it could not check whether an NFS export serves a path on '${mountpoint}'. If this node exports NFS, verify the exports before confirming.`
    case 'backup':
      return `ANAS could not read the backup task store, so it could not check whether a backup task sources from '${mountpoint}'. If this node has backup tasks, verify their sources before confirming.`
    case 'cloud':
      return `ANAS could not read the cloud-sync task store, so it could not check whether a cloud-sync task syncs a path on '${mountpoint}'. If this node has cloud-sync tasks, verify their sources before confirming.`
    case 'mount':
      return `ANAS could not read /etc/fstab, so it could not check whether a mount lives beneath '${mountpoint}'. If this node has mounts, verify their mountpoints before confirming.`
    default:
      return poolUnreadableWarning(source, mountpoint)
  }
}

// ---------------------------------------------------------------------------
// Story cr5.dr — what rides a DATASET destroy. The confirm names EVERY
// reference to the dataset or to anything its destroy takes with it (a
// non-recursive destroy of a dataset that has children does not run at all,
// so the descendant scope is right in both modes). The SAME reader as the
// pools, scoped by the dataset's full name; the sentences say "this dataset"
// instead of "this pool" — one word, one parameter, the pool door unchanged.
// ---------------------------------------------------------------------------

/**
 * The kinds that can reference a ZFS dataset or its descendants. The scrub
 * schedule lists POOLS — destroying one dataset never dangles it, so its
 * store is not read (and its unreadable is not disclosed) for a dataset.
 */
export const DATASET_REFERENCE_KINDS: ReadonlySet<PoolReferenceKind> = new Set<PoolReferenceKind>(
  ['smb', 'nfs', 'backup', 'replication', 'cloud', 'snapshot-schedule', 'mount'],
)

/** Where the reference sources live — the same paths the share/task/mount routes edit. */
export interface DatasetReferenceContext {
  executor: CommandExecutor
  /** The dataset's full name (`tank/a`) — the namespace the name-matched kinds compare against. */
  dataset: string
  /** The paths the dataset and its descendants own ({@link readZfsScopePaths}). */
  paths: string[]
  /** The caller could not read the whole path list — disclosed as `pool-paths`, never read as "no paths". */
  pathsUnreadable?: boolean
  smbConfPath?: string
  exportsPath?: string
  systemdDir?: string
  /** The server's task stores; absent, each is built from `systemdDir`. */
  stores?: PoolReferenceStores
  fstabPath?: string
}

/**
 * Everything that references the dataset or anything below it, and every
 * source that could not be read. The scope's OWN fstab lines (the dataset and
 * its descendants mounted through fstab, cr.31 D3's rule on the dataset
 * namespace) are not references to themselves; a foreign mount beneath one of
 * the scope's mountpoints is. Never throws.
 */
export async function readDatasetReferences(ctx: DatasetReferenceContext): Promise<PoolReferenceRead> {
  return readPoolReferences({
    executor: ctx.executor,
    // The dataset's full name is its own namespace: every name-based match
    // asks "at or under the dataset" (nameAtOrUnder), and the pool-shaped
    // matches (AHR snapshot target, scrub pool list) can never name a dataset.
    pool: ctx.dataset,
    paths: ctx.paths,
    ...(ctx.pathsUnreadable ? { pathsUnreadable: true } : {}),
    ownMounts: { zfsDatasets: true },
    kinds: DATASET_REFERENCE_KINDS,
    ...(ctx.smbConfPath ? { smbConfPath: ctx.smbConfPath } : {}),
    ...(ctx.exportsPath ? { exportsPath: ctx.exportsPath } : {}),
    ...(ctx.systemdDir ? { systemdDir: ctx.systemdDir } : {}),
    ...(ctx.stores ? { stores: ctx.stores } : {}),
    ...(ctx.fstabPath ? { fstabPath: ctx.fstabPath } : {}),
  })
}
