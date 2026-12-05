import type { UnmountedMount } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { FindmntNode } from '../parsers/findmnt.js'
import type { LiveAtTarget } from './mount-match.js'
import { configPathKey, isPathWithin, sameConfigPath } from '@anas/shared'
import { parseFindmnt } from '../parsers/findmnt.js'
import { parseFstab } from '../parsers/fstab.js'
import { fstabFile } from './fstab-file.js'
import { liveAtTarget, specMatchesLive } from './mount-match.js'
import { readFindmnt } from './mounts.js'

const ZFS = '/usr/sbin/zfs'
const TIMEOUT = '/usr/bin/timeout'
const REALPATH = '/usr/bin/realpath'
/** Seconds a path resolution may take before the path is judged as written. */
const REALPATH_TIMEOUT_S = '5'

/**
 * The ONE configured-but-unmounted source check (story rclone.2; story
 * backup2.11 wires it into backup).
 *
 * The incident it exists for: a boot race left a CIFS mount defined in
 * `/etc/fstab` unmounted, and the job that read through it saw the EMPTY
 * MOUNTPOINT DIRECTORY and happily did its work on nothing. For a backup that
 * is a near-empty snapshot presented as a good one; for an rclone `sync` it is
 * the catastrophic shape — an empty source mirrors as a delete of everything at
 * the destination. So a path that sits on a mount the system was configured to
 * have, and does not currently have, is REFUSED with the mount named.
 *
 * The facts are ones the daemon already reads for the Mounts view:
 *   1. `/etc/fstab` — what the system is configured to mount (the parser is
 *      Mounts' own, so a disabled line — an `x-anas.disabled` option token, or
 *      a legacy `#ANAS ` comment — is still a configured mount and an entry
 *      with a non-absolute mountpoint — swap — is already dropped). A `noauto`
 *      line is NOT configured to be mounted at boot — it mounts on demand,
 *      when somebody runs `mount` for it — so it is not the boot race this
 *      guard exists for and does not count as configured.
 *   2. ZFS `mountpoint,canmount,mounted` (story ident.4 (c), audit #16) — a
 *      dataset whose key is not loaded, or with `canmount=off`/`noauto`, is
 *      not mounted and its mountpoint is an empty directory on the parent;
 *      before ident.4 such a source backed up as an empty "good" snapshot.
 *   3. `findmnt --json` — what is mounted right now. It reads
 *      `/proc/self/mountinfo`, so it can never hang, even on a dead NFS server.
 *      A configured mountpoint counts as mounted only when what the kernel has
 *      there IS the configured thing (services/mount-match.ts): a local disk
 *      mounted by hand where a failed CIFS line points is "not mounted".
 *
 * The source is judged as written and as `realpath` resolves it (bounded by
 * `timeout`), so a symlink into an unmounted mount is refused too.
 *
 * Two deliberate limits, both stated rather than papered over:
 *   - ONLY a configured mount (fstab or ZFS) is detectable. A path under a mount
 *     somebody mounted by hand and then unmounted is indistinguishable from a
 *     path that was always a plain directory — nothing on the system records
 *     the intent. An absent path is the caller's own existence check.
 *   - NOT fail-open on the mount table or the fstab. An unreadable mount
 *     table (or an unreadable fstab) means the guard cannot see the system,
 *     and a missing fact may only tighten: `guardSourcePath` answers
 *     `unreadableFactsRefusal` and the path is refused rather than read as
 *     "nothing is missing". `unmountedMountFor` on its own names no mount it
 *     could not see — every gate calls the refusal first.
 *   - NOT fail-open on the ZFS facts (ident.4 review). An unmounted dataset's
 *     mountpoint is an ordinary empty directory on its mounted parent, so
 *     without `zfs list` a path below a live ZFS mount cannot be told apart
 *     from one. While the ZFS facts are unavailable, a path that sits BELOW a
 *     live ZFS mount (not at it) is refused with that reason stated
 *     (`zfsFactsUnavailable`); a path at a live ZFS mount, or on no ZFS at
 *     all, is judged as before.
 */

/** The facts one guard pass needs — read once, reusable for several paths. */
export interface SourceGuardFacts {
  /**
   * Every configured mount, absolute mountpoints only: the fstab lines (file
   * order) with the two fstab fields a refusal sentence NAMES — `source`
   * (fs_spec) and `fstype` (fs_vfstype) — then every ZFS filesystem whose
   * `mountpoint` is a path (story ident.4 (c): `origin: 'zfs'`, `source` = the
   * dataset). `noauto` fstab entries are not among them: they are not
   * configured to be mounted at boot.
   */
  configured: UnmountedMount[]
  /** Mountpoints the kernel currently has (findmnt targets). */
  mounted: Set<string>
  /** The flattened kernel table, for the live-source comparison (ident.4 (c)). */
  live: FindmntNode[]
  /**
   * Resolved paths (`realpath -e`) for the paths the facts were read for: a
   * symlinked source is judged where it really leads as well as where it is
   * written. A path absent here is judged as written.
   */
  realpaths: Map<string, string>
  /**
   * The mount table could not be read. {@link unmountedMountFor} names no
   * mount it could not see, and {@link guardSourcePath} refuses the path
   * through {@link unreadableFactsRefusal} (a missing fact may only tighten).
   */
  mountTableUnavailable: boolean
  /**
   * The ZFS mount facts could not be read (`zfs list` failed, answered a row
   * that does not parse, or the command is missing while ZFS is mounted).
   * While true a path below a live ZFS mount is not provably mounted and is
   * refused.
   */
  zfsFactsUnavailable: boolean
  /** cr5.cs fold 1: why the ZFS mount facts could not be read, when {@link zfsFactsUnavailable}. */
  zfsFactsProblem?: string
  /**
   * cr3.backup (handed by the cloud builder): /etc/fstab exists but could not
   * be read — the reason. Absent when it was read, or is simply not there.
   * While set, whether a path is on a configured-but-unmounted mount is
   * UNKNOWN, and {@link guardSourcePath} refuses (a missing fact may only
   * tighten the guard, never open it).
   */
  fstabUnavailable?: string
}

/** The ZFS mount facts read: one tab-separated row per filesystem (exported for the test worlds that answer it). */
export const ZFS_MOUNT_FACTS_ARGS = ['list', '-H', '-p', '-t', 'filesystem', '-o', 'name,mountpoint,canmount,mounted'] as const

/** One row of `zfs list -H -p -t filesystem -o name,mountpoint,canmount,mounted`. */
interface ZfsMountRow {
  name: string
  mountpoint: string
  canmount: string
  mounted: boolean
}

const CANMOUNT_VALUES: ReadonlySet<string> = new Set(['on', 'off', 'noauto'])

/**
 * THE shape check for a `zfs list -H -t filesystem -o name,mountpoint,canmount`
 * answer, with `,mounted` when `withMounted` (cr5.cs fold 1: the cloud
 * runner's complete nested read, cr3 second review E1, and the source guard's
 * mount facts share it). Every non-empty line must be exactly the columns
 * asked for: a name, a mountpoint (a path, or a word such as `legacy` or
 * `none`), a canmount ZFS knows and, when asked, `yes` or `no`. A line that
 * is not such a row means the answer is not the whole list — a FAILED read,
 * never a short one: the problem names the line.
 */
export function checkZfsFilesystemRows(text: string, withMounted: boolean): { rows: string[][] } | { problem: string } {
  const columns = withMounted ? 4 : 3
  const rows: string[][] = []
  for (const line of text.split('\n')) {
    if (line === '')
      continue
    const f = line.split('\t')
    if (f.length !== columns || f[0] === '' || f[1] === '' || !CANMOUNT_VALUES.has(f[2]!) || (withMounted && f[3] !== 'yes' && f[3] !== 'no'))
      return { problem: `zfs list answered a row that does not parse: ${JSON.stringify(line.slice(0, 120))}` }
    rows.push(f)
  }
  return { rows }
}

/**
 * Parse the ZFS mount facts through {@link checkZfsFilesystemRows}: a line
 * that is not a row fails the whole answer. Rows whose mountpoint is not a
 * path (`legacy`, `none`) are real rows that name no ZFS-managed mount (a
 * legacy one is an fstab line, and the fstab half covers it) and are left out.
 */
export function parseZfsMountFacts(text: string): { rows: ZfsMountRow[] } | { problem: string } {
  const checked = checkZfsFilesystemRows(text, true)
  if ('problem' in checked)
    return checked
  return {
    rows: checked.rows
      .filter(f => f[1]!.startsWith('/'))
      .map(([name, mountpoint, canmount, mounted]) => ({ name: name!, mountpoint: mountpoint!, canmount: canmount!, mounted: mounted === 'yes' })),
  }
}

/**
 * What the ZFS mount facts read answered (cr5.cs fold 1), one code per
 * outcome: the text; `absent` — the `zfs` command does not exist (spawn
 * ENOENT), so the node has no ZFS datasets; or `unreadable` with why.
 */
export type ZfsMountRead
  = | { code: 'ok', text: string }
    | { code: 'absent' }
    | { code: 'unreadable', problem: string }

/**
 * Build the facts from the texts. PURE, so every case in the matrix (source
 * on an unmounted mount, under one, on a mounted one, on a different
 * filesystem at the configured target, on an unmounted ZFS dataset, on no
 * configured mount at all, an unreadable table) is expressible as strings.
 */
export function buildSourceGuardFacts(
  fstabText: string,
  findmntText: string,
  /**
   * The ZFS mount facts: what the read answered ({@link ZfsMountRead}), or its
   * text alone (the read answered), or null (the read FAILED, not "no
   * datasets").
   */
  zfsRead: ZfsMountRead | string | null = '',
  realpaths: Map<string, string> = new Map(),
  /** cr3.backup: why /etc/fstab could not be read (absent = it was, or it does not exist). */
  fstabUnavailable?: string,
): SourceGuardFacts {
  const nodes = parseFindmnt(findmntText)
  const fstab: UnmountedMount[] = parseFstab(fstabText)
    // The parser has already classified the option list (`MountCommonOptions`),
    // so `noauto` is read from its structured field — never re-parsed from
    // the raw line. On a disabled entry that field is the OPERATOR's value (a
    // bare `x-anas.disabled` reads false — ANAS forced the noauto), so a
    // disabled entry still counts here: it is configured, just switched off.
    .filter(e => !e.options.common.noauto)
    .map(e => ({
      mountpoint: e.mountpoint,
      source: e.spec,
      fstype: e.fstype,
      disabled: e.disabled === true,
    }))
  const read: ZfsMountRead = zfsRead === null
    ? { code: 'unreadable', problem: 'zfs list failed' }
    : typeof zfsRead === 'string' ? { code: 'ok', text: zfsRead } : zfsRead
  const parsed = read.code === 'ok' ? parseZfsMountFacts(read.text) : { rows: [] }
  // Fail closed: a read that failed, an answer with a row that does not
  // parse, and a missing command on a node whose mount table shows ZFS
  // mounted (ZFS is there; only its tool is not) are all unreadable. A
  // missing command with no ZFS mounted is a node without ZFS: no datasets.
  const zfsProblem = read.code === 'unreadable'
    ? read.problem
    : 'problem' in parsed
      ? parsed.problem
      : read.code === 'absent' && nodes.some(n => n.fstype === 'zfs')
        ? `${ZFS} is missing while the mount table shows ZFS filesystems mounted`
        : undefined
  const zfs: UnmountedMount[] = ('rows' in parsed && zfsProblem === undefined ? parsed.rows : []).map(r => ({
    mountpoint: r.mountpoint,
    source: r.name,
    fstype: 'zfs',
    origin: 'zfs' as const,
    canmount: r.canmount,
  }))
  return {
    configured: [...fstab, ...zfs],
    mounted: new Set(nodes.map(n => n.target)),
    live: nodes,
    realpaths,
    // An empty table is the unreadable case: a running Linux system always has
    // at least `/` mounted, so zero rows can only mean the read failed — and
    // without it EVERY path would look like it sits on an unmounted `/`.
    mountTableUnavailable: nodes.length === 0,
    zfsFactsUnavailable: zfsProblem !== undefined,
    ...(zfsProblem !== undefined ? { zfsFactsProblem: zfsProblem } : {}),
    ...(fstabUnavailable !== undefined ? { fstabUnavailable } : {}),
  }
}

/**
 * `zfs list` for the mount facts, one code per outcome ({@link ZfsMountRead}).
 * A node without a single pool answers exit 0 with nothing: `ok` with no
 * rows, "no datasets". A node without the `zfs` command (spawn ENOENT) is
 * `absent`: it has no datasets either, unless its mount table shows ZFS
 * mounted ({@link buildSourceGuardFacts} judges that). Any other spawn
 * failure and a non-zero exit are `unreadable`, with why.
 */
async function readZfsMountText(executor: CommandExecutor): Promise<ZfsMountRead> {
  try {
    const r = await executor.exec(ZFS, [...ZFS_MOUNT_FACTS_ARGS])
    if (r.exitCode === 0)
      return { code: 'ok', text: r.stdout }
    const said = r.stderr.trim().split('\n')[0]
    return { code: 'unreadable', problem: `zfs list exited ${r.exitCode}${said ? `: ${said}` : ''}` }
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return { code: 'absent' }
    return { code: 'unreadable', problem: `zfs list could not run: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/**
 * THE bounded path resolver (cr3.backup M3: the source guard and the lock
 * derivation of the backup and cloud run doors resolve the same paths, and
 * now through this one function). `realpath` runs in a child bounded by
 * `timeout -s KILL` — resolving a path stats every component, and a component
 * on a dead hard-mounted NFS server would otherwise hang the caller (the hang
 * trap; node's in-process `fs.realpath` pins a libuv thread there, and four
 * such sources exhaust the pool every other fs call in anasd shares).
 *
 * `existing` (`realpath -e`): every component must exist. `missingOk`
 * (`realpath -m`): the existing components are resolved through their
 * symlinks and a missing tail is appended as written (proven on a scratch
 * tree: `link/missing/deeper` resolves to `real/missing/deeper`; a symlink
 * loop comes back as written).
 *
 * `path` is the answer, or undefined; `answered` says whether realpath ITSELF
 * gave the verdict (exit 0 or its own refusal) rather than being killed by the
 * timeout or never starting — a caller that would ask again must not ask a
 * path that just hung.
 */
export async function boundedRealpathRun(
  executor: CommandExecutor,
  path: string,
  mode: 'existing' | 'missingOk',
): Promise<{ path: string | undefined, answered: boolean }> {
  try {
    const r = await executor.exec(TIMEOUT, ['-s', 'KILL', REALPATH_TIMEOUT_S, REALPATH, mode === 'existing' ? '-e' : '-m', '--', path])
    // cr3 (merge, from the cloud lane): exactly one trailing newline is
    // realpath's own; a path that ENDS in whitespace must stay that path.
    const out = r.stdout.endsWith('\n') ? r.stdout.slice(0, -1) : r.stdout
    const ok = r.exitCode === 0 && out.startsWith('/') && !out.includes('\n')
    return { path: ok ? out : undefined, answered: r.exitCode === 0 || r.exitCode === 1 }
  }
  catch {
    return { path: undefined, answered: false }
  }
}

/** {@link boundedRealpathRun}'s answer alone: undefined = judge the path as written. */
export async function boundedRealpath(
  executor: CommandExecutor,
  path: string,
  mode: 'existing' | 'missingOk' = 'existing',
): Promise<string | undefined> {
  return (await boundedRealpathRun(executor, path, mode)).path
}

/** The guard's own use: `realpath -e`, bounded. */
async function resolvePath(executor: CommandExecutor, path: string): Promise<string | undefined> {
  return boundedRealpath(executor, path, 'existing')
}

/**
 * Read the facts the way the Mounts view reads them, plus the ZFS mount facts
 * and the resolved form of `paths` (the sources about to be judged). Never
 * throws.
 */
export async function readSourceGuardFacts(
  executor: CommandExecutor,
  fstabPath: string,
  paths: string[] = [],
): Promise<SourceGuardFacts> {
  let fstabText = ''
  let fstabUnavailable: string | undefined
  const fstab = await fstabFile.read(fstabPath)
  // An absent fstab configures nothing; an unreadable one (cr3.backup)
  // never becomes "nothing configured".
  if (fstab.code === 'ok')
    fstabText = fstab.text
  else if (fstab.code === 'unreadable')
    fstabUnavailable = fstab.reason
  // Every path resolution is its own bounded child and they share no state,
  // so they run together with the findmnt and zfs reads: before this a list
  // of 50 shares cost 50 sequential children, each with its own 5 s bound.
  // The fstab read stays first (the others do not depend on it, but a list of
  // paths is known before any of them starts).
  const unique = [...new Set(paths)]
  const [findmntText, zfsRead, resolved] = await Promise.all([
    readFindmnt(executor),
    readZfsMountText(executor),
    Promise.all(unique.map(async p => ({ path: p, real: await resolvePath(executor, p) }))),
  ])
  const realpaths = new Map<string, string>()
  for (const { path, real } of resolved) {
    if (real && real !== path)
      realpaths.set(path, real)
  }
  return buildSourceGuardFacts(fstabText, findmntText, zfsRead, realpaths, fstabUnavailable)
}

/**
 * Is a configured mount actually THERE? Something is mounted at its
 * mountpoint AND it is the configured thing (ident.4 (c)): the live source and
 * fstype match (`specMatchesLive`). An fstab automount whose placeholder is
 * armed counts as there — the first access mounts it.
 */
function configuredIsThere(entry: UnmountedMount, live: LiveAtTarget): boolean {
  if (live.real)
    return specMatchesLive({ spec: entry.source, fstype: entry.fstype }, live.real)
  return live.armed && entry.origin !== 'zfs'
}

/** The deepest configured mountpoint containing `path`, with every entry configured there. */
function deepestConfigured(path: string, facts: SourceGuardFacts, skipNeverMounted: boolean): UnmountedMount[] {
  let bestLen = -1
  let best: UnmountedMount[] = []
  for (const entry of facts.configured) {
    if (skipNeverMounted && entry.origin === 'zfs' && entry.canmount === 'off')
      continue
    if (!isPathWithin(entry.mountpoint, path))
      continue
    // Depth is the path's, not the spelling's: `/mnt/x` and `/mnt/x/` tie.
    const key = configPathKey(entry.mountpoint)
    const len = key === '/' ? 0 : key.length
    if (len > bestLen) {
      best = [entry]
      bestLen = len
    }
    else if (len === bestLen) {
      best.push(entry)
    }
  }
  return best
}

/**
 * The verdict for ONE mountpoint and every entry configured at it: the
 * not-there mount (`named`, with what the kernel has there instead), or null
 * when it is there. Several configurations may name one mountpoint (two boot
 * environments both `mountpoint=/`, an fstab line and a dataset): the
 * mountpoint is there when ANY of them is what the kernel has.
 */
function notThereAt(entries: UnmountedMount[], named: UnmountedMount, facts: SourceGuardFacts): UnmountedMount | null {
  const live = liveAtTarget(facts.live, entries[0].mountpoint)
  if (entries.some(e => configuredIsThere(e, live)))
    return null
  return live.real
    ? { ...named, mountedSource: live.real.source, mountedFstype: live.real.fstype }
    : named
}

/** The not-there mount for one written-or-resolved path, or null. */
function unmountedFor(path: string, facts: SourceGuardFacts, skipNeverMounted: boolean): UnmountedMount | null {
  const entries = deepestConfigured(path, facts, skipNeverMounted)
  if (entries.length === 0)
    return null
  return notThereAt(entries, entries.find(e => e.origin !== 'zfs') ?? entries[0], facts)
}

/**
 * Does the system mount this configured entry by itself? An fstab entry among
 * the configured ones does (a `noauto` line never got there; a disabled line
 * stays configured, see {@link buildSourceGuardFacts}); a ZFS dataset only
 * with `canmount=on` — `noauto` waits for somebody to mount it and `off` is
 * never mounted, so ANAS cannot know that either should be there now.
 */
function mountedByConfiguration(entry: UnmountedMount): boolean {
  return entry.origin !== 'zfs' || entry.canmount === 'on'
}

/** What {@link unmountedMountsBelow} answers: one code per outcome. */
export type MountsBelowVerdict
  = | { code: 'all-there' }
    | { code: 'not-there', mounts: UnmountedMount[] }
    | { code: 'unreadable', what: string }

/**
 * cr5.cs: every mount the system's configuration puts strictly BELOW `path`
 * that is not there right now — the question {@link unmountedMountFor} does
 * not ask (it answers for the mountpoint CONTAINING the path). A run that
 * reads `path` live sees each one as an empty directory (or as a different
 * filesystem); for an rclone `sync` that is a delete of its copy at the
 * destination.
 *
 * Counted: every configured mountpoint below the path at which the system
 * mounts something by itself ({@link mountedByConfiguration}); it is there
 * when any entry configured at it is what the kernel has (an armed automount
 * counts). The path is judged as written and, when the facts carry it, as it
 * resolves. A mount AT the path is not below it.
 *
 * Fail closed: any of the three reads that failed (the fstab, the mount
 * table, the ZFS mount facts) answers `unreadable` with the read named —
 * without it a missing mount below the path cannot be ruled out.
 */
export function unmountedMountsBelow(path: string, facts: SourceGuardFacts): MountsBelowVerdict {
  const what = unreadableFactsWhat(facts) ?? (facts.zfsFactsUnavailable ? zfsFactsUnreadableWhat(facts.zfsFactsProblem) : null)
  if (what !== null)
    return { code: 'unreadable', what }
  const real = facts.realpaths.get(path)
  const roots = real ? [path, real] : [path]
  const byMountpoint = new Map<string, UnmountedMount[]>()
  for (const entry of facts.configured) {
    if (!roots.some(r => isPathWithin(r, entry.mountpoint) && !sameConfigPath(r, entry.mountpoint)))
      continue
    const key = configPathKey(entry.mountpoint)
    byMountpoint.set(key, [...(byMountpoint.get(key) ?? []), entry])
  }
  const mounts: UnmountedMount[] = []
  for (const entries of byMountpoint.values()) {
    const counted = entries.filter(mountedByConfiguration)
    if (counted.length === 0)
      continue
    const missing = notThereAt(entries, counted.find(e => e.origin !== 'zfs') ?? counted[0], facts)
    if (missing)
      mounts.push(missing)
  }
  mounts.sort((a, b) => (a.mountpoint < b.mountpoint ? -1 : a.mountpoint > b.mountpoint ? 1 : 0))
  return mounts.length ? { code: 'not-there', mounts } : { code: 'all-there' }
}

/** The note a refusal adds for an fstab entry that is disabled (one wording for every sentence that names one). */
export function fstabDisabledNote(mount: UnmountedMount): string {
  return mount.disabled ? ' (its /etc/fstab entry is disabled)' : ''
}

/**
 * The configured mount `path` sits on that is not there right now — nothing
 * mounted at it, or a different filesystem than the configured one — or null
 * when there is none.
 *
 * LONGEST-PREFIX match, exactly as the consistency derivation finds a path's
 * filesystem: the deepest configured mountpoint containing the path is the one
 * the path is actually on, and a shallower one being absent says nothing about
 * it. The path is judged as written AND, when the facts carry it, as resolved
 * (a symlink into an unmounted mount is refused too). Pure prefix arithmetic —
 * the path itself is never touched here (the hang trap applies here as
 * everywhere; the resolution ran bounded in `readSourceGuardFacts`).
 *
 * `opts.skipNeverMounted` leaves ZFS entries with `canmount=off` out of the
 * configured set first: such a dataset is never mounted and holds no data of
 * its own, so a directory at or under its mountpoint physically lives on the
 * next configured mount up. The share readers pass it; the backup, cloud and
 * restore guards keep the default, which still refuses a container (it is the
 * wrong thing to archive).
 */
export function unmountedMountFor(
  path: string,
  facts: SourceGuardFacts,
  opts: { skipNeverMounted?: boolean } = {},
): UnmountedMount | null {
  if (facts.mountTableUnavailable)
    return null
  const skip = opts.skipNeverMounted === true
  const real = facts.realpaths.get(path)
  const configured = unmountedFor(path, facts, skip) ?? (real ? unmountedFor(real, facts, skip) : null)
  if (configured)
    return configured
  if (!facts.zfsFactsUnavailable)
    return null
  return belowLiveZfs(path, facts) ?? (real ? belowLiveZfs(real, facts) : null)
}

/**
 * ZFS facts unavailable: the live ZFS mount `path` sits BELOW (not at), as the
 * not-provably-mounted verdict, or null. The deepest live mount containing the
 * path is the filesystem it is on; a later row at the same target is stacked
 * on top.
 */
function belowLiveZfs(path: string, facts: SourceGuardFacts): UnmountedMount | null {
  let best: FindmntNode | undefined
  for (const n of facts.live) {
    if (n.fstype === 'autofs' || !isPathWithin(n.target, path))
      continue
    if (!best || n.target.length >= best.target.length)
      best = n
  }
  // AT the live mount, not below it: the same path comparison as everywhere
  // else, so a trailing-slash spelling of the mountpoint is "at" it.
  if (!best || best.fstype !== 'zfs' || sameConfigPath(best.target, path))
    return null
  return { mountpoint: best.target, source: best.source, fstype: 'zfs', origin: 'zfs', zfsFactsUnavailable: true }
}

/**
 * How a judged path relates to the mountpoint: AT it, UNDER it, or — through
 * the realpath — LEADING INTO it. The one decision the `<where>` renderings
 * share, so a sentence that needs only the relation cannot word it differently.
 * A path judged through its realpath can lead somewhere the written spelling
 * does not sit: it "leads into" the mountpoint, not "under" it. Decided by the
 * same path comparison everything else uses (trailing slashes are spelling,
 * not path: `/mnt/x/` IS the mountpoint `/mnt/x`).
 */
function mountPosition(path: string, mountpoint: string): 'at' | 'under' | 'leads' {
  if (!isPathWithin(mountpoint, path))
    return 'leads'
  return sameConfigPath(path, mountpoint) ? 'at' : 'under'
}

/**
 * The `<where>` half of the guard's sentences — the only place that decides
 * whether the path IS the mountpoint or sits under it. One derivation, so the
 * refusal, the dashboard card and the share list cannot word it differently.
 */
export function mountWhere(path: string, mount: UnmountedMount): string {
  switch (mountPosition(path, mount.mountpoint)) {
    case 'leads':
      return `${path} leads into ${mount.mountpoint}, which is`
    case 'at':
      return `${path} is`
    default:
      return `${path} is under ${mount.mountpoint}, which is`
  }
}

/**
 * {@link mountWhere}'s bare form, without the "which is" tail the sentence
 * builds on: `<path> is at <mountpoint>`, `<path> is under <mountpoint>`,
 * `<path> leads into <mountpoint>`. Same decision, rendered once.
 */
export function mountWhereBare(path: string, mount: UnmountedMount): string {
  switch (mountPosition(path, mount.mountpoint)) {
    case 'leads':
      return `${path} leads into ${mount.mountpoint}`
    case 'at':
      return `${path} is at ${mount.mountpoint}`
    default:
      return `${path} is under ${mount.mountpoint}`
  }
}

/**
 * The refusal sentence. ASCII only (it becomes a job error and a notification
 * body line — the mojibake rule), and it NAMES the mount, because "the source
 * is empty" without the mount name sends the operator looking in the wrong
 * place.
 */
export function unmountedSourceRefusal(path: string, mount: UnmountedMount): string {
  const where = mountWhere(path, mount)
  if (mount.zfsFactsUnavailable) {
    return `${mountWhereBare(path, mount)} (ZFS dataset ${mount.source}), and the ZFS mount facts could not be read (zfs list failed) - `
      + `whether ${path} is the mountpoint of a dataset that is not mounted right now cannot be proved, so the run is refused instead of reading through it. `
      + `Run it again once zfs list answers.`
  }
  if (mount.origin === 'zfs') {
    const why = mount.canmount === 'off'
      ? ` (canmount=off - it is never mounted)`
      : mount.mountedSource
        ? ''
        : ` (an encrypted dataset whose key is not loaded stays unmounted too)`
    const other = mount.mountedSource ? `; ${mount.mountedSource} (${mount.mountedFstype ?? 'unknown type'}) is mounted there instead` : ''
    return `${where} the mountpoint of ZFS dataset ${mount.source}, which is not mounted right now${why}${other} - `
      + `the directory would be empty or a different filesystem, so the run is refused instead of reading through it. `
      + `Mount ${mount.source} and run it again.`
  }
  const disabled = fstabDisabledNote(mount)
  if (mount.mountedSource) {
    return `${where} a mount defined in /etc/fstab as ${mount.source} (${mount.fstype}), but ${mount.mountedSource} (${mount.mountedFstype ?? 'unknown type'}) is mounted there instead${disabled} - `
      + `the run would read a different filesystem than the one configured, so it is refused. `
      + `Unmount what is at ${mount.mountpoint}, mount ${mount.source} there, and run it again.`
  }
  return `${where} a mount defined in /etc/fstab but not mounted right now${disabled} - `
    + `the directory would be empty or incomplete, so the run is refused instead of reading through it. `
    + `Mount ${mount.mountpoint} and run it again.`
}

/**
 * The "which is …" clause naming WHY a configured mount is not there — the one
 * wording the backup archive refusal and any other short form share. The
 * plain fstab case reads exactly as it did before ident.4.
 */
export function notThereClause(mount: UnmountedMount): string {
  const instead = mount.mountedSource ? ` but has ${mount.mountedSource} (${mount.mountedFstype ?? 'unknown type'}) mounted instead` : ''
  if (mount.zfsFactsUnavailable)
    return 'a ZFS dataset whose mount facts could not be read (zfs list failed), so the path cannot be proved to be mounted'
  if (mount.origin === 'zfs') {
    const off = mount.canmount === 'off' ? ' (canmount=off)' : ''
    return instead
      ? `the mountpoint of ZFS dataset ${mount.source}${off}${instead}`
      : `the mountpoint of ZFS dataset ${mount.source}${off} but not mounted`
  }
  return instead ? `configured in /etc/fstab${instead}` : 'configured in /etc/fstab but not mounted'
}

/**
 * The whole guard in one call: the refusal sentence for `path`, or null when it
 * is not on a configured-but-unmounted mount. The caller decides what a
 * refusal means (a 400 on a door, a thrown run failure inside a job).
 */
export function guardSourcePath(path: string, facts: SourceGuardFacts): string | null {
  // The cloud doors tighten on an unreadable fstab AND on an unreadable mount
  // table (cr3 merge: the cloud lane's tests give every world a readable
  // table), the same refusal the backup doors give.
  const unreadable = unreadableFactsRefusal(path, facts)
  if (unreadable)
    return unreadable
  const mount = unmountedMountFor(path, facts)
  return mount ? unmountedSourceRefusal(path, mount) : null
}

/**
 * cr3.backup: the refusal for a path whose guard could not read one of its two
 * facts — /etc/fstab (handed by cloud) or the kernel mount table (cr3 review)
 * — or null when both were read. A guard that cannot see whether the path is
 * on a configured-but-unmounted mount refuses; a missing fact may only
 * tighten. Every door that judges a path with these facts asks it first: the
 * cloud runner and preview (through {@link guardSourcePath}), the backup
 * runner, the file-restore destination.
 */
export function unreadableFactsRefusal(path: string, facts: SourceGuardFacts): string | null {
  const what = unreadableFactsWhat(facts)
  if (what === null)
    return null
  return `${path}: ${what}, so whether it is on a mount the system is configured to have and does not have `
    + 'right now is unknown - refusing rather than reading an empty mountpoint'
}

/**
 * The `<what>` both the refusal above and the dashboard's one-line incomplete
 * reason use: which of the guard's two facts could not be read, spelled the
 * one way. null = both were read.
 */
export function unreadableFactsWhat(facts: SourceGuardFacts): string | null {
  return facts.fstabUnavailable !== undefined
    ? `/etc/fstab could not be read (${facts.fstabUnavailable})`
    : facts.mountTableUnavailable ? 'the mount table could not be read (findmnt)' : null
}

/**
 * The ZFS mount facts could not be read — the `<what>` the share section
 * states ONCE for a list when a path below a live ZFS mount could not be
 * proved mounted. Kept OUT of {@link unreadableFactsWhat} on purpose: that
 * function feeds {@link unreadableFactsRefusal}, and treating a failed `zfs
 * list` as a whole-facts failure there would refuse every path on a ZFS-root
 * node, including paths on no ZFS at all, which is not what the guard does.
 * `problem` (cr5.cs fold 1) is the read's own reason, when the caller has it.
 */
export function zfsFactsUnreadableWhat(problem = 'zfs list failed'): string {
  return `the ZFS mount facts could not be read (${problem})`
}

/** {@link guardSourcePath} with its own fact read — the one-shot form. */
export async function guardSource(
  executor: CommandExecutor,
  path: string,
  fstabPath: string,
): Promise<string | null> {
  return guardSourcePath(path, await readSourceGuardFacts(executor, fstabPath, [path]))
}
