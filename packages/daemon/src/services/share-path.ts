import type { SharePathState, UnmountedMount } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { Refusal } from '../safety/guard.js'
import type { PathLinkDeps } from './mounts.js'
import type { SharePathClaim } from './pve-footprint.js'
import { CommandTimeoutError } from '../executor/deadline.js'
import { probePathKind } from './backup-restore-files.js'
import { findPathLink, longestExistingAncestorBy, normalizeMountpointPath, realPathThrough } from './mounts.js'
import { ownershipRefusal, pveManagedRefusal } from './pve-footprint.js'
import { boundedRealpathRun, mountWhere, notThereClause, readSourceGuardFacts, unmountedMountFor, unreadableFactsWhat, zfsFactsUnreadableWhat } from './source-guard.js'

/**
 * The read-time check of a share's backing path (cr.35, WAVE3-DESIGN §6.1
 * gap 1).
 *
 * It used to be a `statSync` in the daemon's own process. A share whose path
 * sits on a dead HARD NFS mount blocks that call in the kernel, and with it
 * the daemon's event loop: every request on the node, not just the share
 * list. (An async `fs.stat` would only move the hang into libuv's four-thread
 * pool, where four dead shares starve every file read the daemon makes.) So
 * the check is a child process, through the executor, under GNU `timeout` —
 * the same `timeout 2 stat -f` the mounts family probes liveness with
 * (fixtures/mounts/stat-f-exit-codes.txt is its capture: 0 healthy, 1 +
 * "No such file or directory" for a missing path, 124 after 2 s for a dead
 * hard NFS mount).
 *
 * A path that does not answer is `not-answering` — never `exists` and never
 * `missing` as a guess.
 */

const TIMEOUT = '/usr/bin/timeout'
const STAT = '/usr/bin/stat'

/** Seconds the stat may take before it is "not answering". */
export const SHARE_PATH_PROBE_S = 2

/** GNU `timeout`'s exit when it killed the child (124), and when its -k KILL had to (137). */
const TIMED_OUT_EXITS = new Set([124, 137])

/** stat's ENOENT / ENOTDIR texts in the C locale the probe forces. */
const MISSING_RE = /No such file or directory|Not a directory/

export interface SharePathProbe {
  state: SharePathState
  /** For `not-answering` and `unreadable`: what the probe saw, in one line. For `not-mounted` (and `unreadable` through the mount facts): the sentence. */
  detail?: string
  /** The mount behind the verdict: `not-mounted`, and `unreadable` when the ZFS facts could not prove it. */
  mount?: UnmountedMount
  /** `unreadable`: the mount facts could not decide the path (cr5.sp). */
  cause?: 'mount-facts'
  /**
   * `not-mounted` only: the stat said the path is ABSENT (the usual shape of a
   * share below a mountpoint whose mount is not there). Nothing is served
   * from an absent path, so the sentences say that instead of "what is at
   * the path now".
   */
  absent?: true
}

/**
 * `timeout -k 1 2 stat -f -c %t -- <path>`. TERM at 2 s ends a stat on a hard
 * NFS mount (the capture's 124); `-k 1` sends KILL a second later to one that
 * ignored it (137). The executor's own deadline sits above both (2 + 1 + 5 s).
 */
export function sharePathProbeArgs(path: string): string[] {
  return ['-k', '1', String(SHARE_PATH_PROBE_S), STAT, '-f', '-c', '%t', '--', path]
}

/** Check one share path. Never throws. */
export async function probeSharePath(executor: CommandExecutor, path: string): Promise<SharePathProbe> {
  let r
  try {
    // LC_ALL=C: the missing-path verdict reads stat's error text, which is
    // translated in any other locale.
    r = await executor.exec(TIMEOUT, sharePathProbeArgs(path), { env: { LC_ALL: 'C' } })
  }
  catch (err) {
    if (err instanceof CommandTimeoutError) {
      // `timeout` itself could not end the stat (a process in uninterruptible
      // sleep): the executor stopped waiting. Still "not answering".
      return { state: 'not-answering', detail: `the stat did not return (${err.abandoned ? 'stuck in the kernel' : 'stopped'} after ${Math.round(err.budgetMs / 1000)} s)` }
    }
    return { state: 'unreadable', detail: err instanceof Error ? err.message : String(err) }
  }
  if (r.exitCode === 0)
    return { state: 'exists' }
  if (TIMED_OUT_EXITS.has(r.exitCode))
    return { state: 'not-answering', detail: `the stat did not return within ${SHARE_PATH_PROBE_S} s` }
  const line = r.stderr.trim().split('\n')[0] ?? ''
  if (r.exitCode === 1 && MISSING_RE.test(line))
    return { state: 'missing' }
  return { state: 'unreadable', detail: line || `stat exited ${r.exitCode}` }
}

/**
 * The wire fields for a share's path check: `pathState` always, the older
 * `pathExists` only where it is a fact (exists / missing), and `pathDetail`
 * only where the daemon has a sentence for it (`not-mounted`, and `unreadable`
 * decided by the mount facts). A `not-mounted` path whose directory is there
 * is NOT a "missing", so `pathExists` stays absent for it; one whose directory
 * is absent carries `pathExists: false`, which is the fact (cr5.sp, cr5.spg).
 */
export function sharePathFields(probe: SharePathProbe): { pathState: SharePathState, pathExists?: boolean, pathDetail?: string } {
  if (probe.state === 'exists')
    return { pathState: 'exists', pathExists: true }
  if (probe.state === 'missing')
    return { pathState: 'missing', pathExists: false }
  if ((probe.state === 'not-mounted' || probe.cause === 'mount-facts') && probe.detail !== undefined)
    return { pathState: probe.state, ...(probe.absent ? { pathExists: false } : {}), pathDetail: probe.detail }
  return { pathState: probe.state }
}

/**
 * Check many paths at once, each path once (two shares on one path cost one
 * stat). Each check is its own child under its own 2 s, so one dead mount
 * never delays the others.
 */
export async function probeSharePaths(executor: CommandExecutor, paths: readonly string[]): Promise<Map<string, SharePathProbe>> {
  const unique = [...new Set(paths)]
  const results = await Promise.all(unique.map(p => probeSharePath(executor, p)))
  return new Map(unique.map((p, i) => [p, results[i]]))
}

/**
 * cr5.sp: the sentence for a path that answered but sits on storage that is
 * not mounted — the directory below the mountpoint is what clients are served.
 * `<where>` and `<clause>` are source-guard's own (mountWhere / notThereClause),
 * so the dashboard card, the share rows and the guard's refusal name the mount
 * the one way.
 */
export function notMountedSentence(path: string, mount: UnmountedMount, absent = false): string {
  const served = absent
    ? 'Nothing is at the path now, so clients cannot use the share.'
    : 'Clients are served what is at the path now, not this storage, and anything written through the share lands there instead.'
  return `${mountWhere(path, mount)} ${notThereClause(mount)}. ${served} The share is right again once its storage is mounted there.`
}

/** The mount facts could not be read: whether the path is on its storage is unknown. */
function mountFactsUnknownSentence(what: string): string {
  return `${what}, so whether this path is on its storage is not known.`
}

/** The ZFS facts failed and the path is below a live ZFS mount: not provably mounted. */
function unprovedMountSentence(path: string, mount: UnmountedMount): string {
  return `${mountWhere(path, mount)} ${notThereClause(mount)}.`
}

/**
 * cr5.spg: the two states a mutation door refuses on. `not-mounted` — the
 * storage is known to be away; `unknown` — the mount facts could not say
 * whether it is there. Both refuse (operator ruling 2026-11-29: "Refusal
 * please - unknown state"); nothing else does. The doors branch on
 * {@link storageRefusalState} alone, never on a sentence.
 */
export type StorageRefusal = 'not-mounted' | 'unknown'

/**
 * The ONE decision: does this probe refuse a mutation on the path, and on
 * which fact? `not-answering`, `missing`, `exists` and a `unreadable` that is
 * the stat's own answer (ESTALE) are not this question — the doors keep their
 * existing handling for those.
 */
export function storageRefusalState(probe: SharePathProbe): StorageRefusal | null {
  if (probe.state === 'not-mounted')
    return 'not-mounted'
  if (probe.state === 'unreadable' && probe.cause === 'mount-facts')
    return 'unknown'
  return null
}

/**
 * cr5.spg: the permissions door's refusal for a share whose storage
 * is not mounted. `<where>` and `<clause>` are source-guard's own, so the list
 * card, the source guard and this door name the mount the one way; the ending
 * is the door's own, because it says what did NOT happen here.
 */
export function accessNotMountedSentence(path: string, mount: UnmountedMount, absent = false): string {
  const what = absent
    ? 'nothing is at the path now, so there were no permissions to read or change.'
    : 'what is at the path now is not this share\'s storage, so its permissions were not read or changed.'
  return `${mountWhere(path, mount)} ${notThereClause(mount)} - ${what} Mount it, then try again.`
}

/** The permissions door's refusal when whether the path is on its storage could not be checked. */
export function accessNotCheckedSentence(path: string, reason: string): string {
  return `Whether '${path}' is on its storage could not be checked (${reason}) - `
    + 'its permissions were not read or changed. Try again once that can be read.'
}

/**
 * cr5.sp: the share readers' path check. The stat decides `not-answering` and
 * its own `unreadable` alone — the mount facts are NOT consulted for them and no
 * realpath runs. An `exists` path is asked whether it sits on its storage, and a
 * `missing` one too: the common shape of an unmounted network mount is a share
 * BELOW the mountpoint (`/mnt/nas` did not mount, the share is
 * `/mnt/nas/films`), so the directory is simply absent underneath and must be
 * judged against the facts as well — otherwise a dead mount reads as "missing"
 * and the id walk answers "owns nothing". A `missing` path is judged AS WRITTEN
 * (ENOENT is an answer, there is nothing to resolve), so only `exists` paths get
 * a realpath child; the facts are read when at least one path is `exists` or
 * `missing`. On a configured mount that is not there the path is `not-mounted`;
 * when the facts themselves could not be read it is `unreadable` with
 * `cause: 'mount-facts'` — a path whose storage cannot be checked never reads
 * as fine, and never as "owns nothing".
 *
 * `mountFactsUnreadable` is the ONE reason a share path could not be proved on
 * its storage (null when every path was judged): the guard's `<what>` when a
 * whole fact read failed, or the ZFS-facts reason when a path below a live ZFS
 * mount could not be proved after `zfs list` failed. The dashboard states it
 * once for the section instead of once per share.
 */
export async function checkSharePaths(
  executor: CommandExecutor,
  fstabPath: string,
  paths: readonly string[],
): Promise<{ probes: Map<string, SharePathProbe>, mountFactsUnreadable: string | null }> {
  const probes = await probeSharePaths(executor, paths)
  // Two stat answers still need the mount facts: `exists` (the directory is
  // there — is it on its storage?) and `missing` (absent — the usual shape of an
  // unmounted network mount, judged as written). `not-answering` and the stat's
  // own `unreadable` never read the facts.
  const judged = [...probes].filter(([, p]) => p.state === 'exists' || p.state === 'missing')
  if (judged.length === 0)
    return { probes, mountFactsUnreadable: null }
  // Only `exists` paths get resolved: there is nothing to resolve below an
  // ENOENT, so a `missing` path spawns no realpath child.
  const facts = await readSourceGuardFacts(executor, fstabPath, judged.filter(([, p]) => p.state === 'exists').map(([path]) => path))
  // A failed `zfs list` is NOT a whole-facts failure (a path on no ZFS is still
  // judgeable), so it does not enter `factsUnreadable`; but once a path below a
  // live ZFS mount could not be proved mounted, its reason is named once for
  // the section rather than carded per share.
  const factsUnreadable = unreadableFactsWhat(facts)
  let mountFactsUnreadable = factsUnreadable
  for (const [path, stat] of judged) {
    if (factsUnreadable !== null) {
      probes.set(path, { state: 'unreadable', cause: 'mount-facts', detail: mountFactsUnknownSentence(factsUnreadable) })
      continue
    }
    // A share on a dataset with `canmount=off` is a deliberate layout: a
    // container dataset whose children are the storage. It is never mounted
    // and holds no data, so the path is judged against the next configured
    // mount up (the owner's own option, one derivation). Backup, cloud and
    // restore keep the default and still refuse a container (it is the wrong
    // thing to archive).
    const mount = unmountedMountFor(path, facts, { skipNeverMounted: true })
    if (mount === null)
      continue
    if (mount.zfsFactsUnavailable) {
      probes.set(path, { state: 'unreadable', cause: 'mount-facts', mount, detail: unprovedMountSentence(path, mount) })
      mountFactsUnreadable = zfsFactsUnreadableWhat()
      continue
    }
    const absent = stat.state === 'missing'
    probes.set(path, { state: 'not-mounted', mount, ...(absent ? { absent } : {}), detail: notMountedSentence(path, mount, absent) })
  }
  return { probes, mountFactsUnreadable }
}

/**
 * cr3.shares L6: does an SMB `path` carry a Samba `%` macro (`%U`, `%S`, ...)?
 * Samba substitutes it per connection, so the literal string names no
 * directory to check: such a path is not probed and carries no path state
 * (unknown, never "missing"). NFS has no macros; this is the SMB question.
 */
export function isSambaTemplatedPath(path: string): boolean {
  return path.includes('%')
}

/**
 * cr3.shares M4: the share-path backstop's THREE-valued answer — structurally
 * the pools area's `SharePathVerdict` (cr3.pools-disks, `pve.sharePathVerdict`
 * in services/pve-footprint.ts): `no-claim` is the ONLY answer that opens a
 * share door; `claim` is PVE's claim; `cannot-see` is the daemon unable to
 * judge the path (its `zfs list` mountpoint read failed, or storage.cfg is
 * unreadable, and the mount table does not prove the path non-ZFS).
 */
export type ShareDoorVerdict
  = | { kind: 'no-claim' }
    | { kind: 'claim', claim: SharePathClaim }
    | { kind: 'cannot-see', reason: string }

/** The cannot-see refusal sentence (400 — not a PVE claim). */
export function cannotSeeMessage(noun: string, path: string, reason: string): string {
  return `Could not tell whether ${noun.toLowerCase()} '${path}' is PVE territory — ${reason}; refusing until it can be read`
}

/**
 * cr3.shares M4: the ONE refusal the share doors (SMB create/edit, NFS create)
 * give for the footprint's answer about a share path. Only a positive
 * `no-claim` opens the door: a claim on an owned dataset or a dir storage's
 * path is the territory fact (409 PVE_MANAGED; an unreadable storage.cfg's
 * `config-unreadable` ownership keeps its 400), and `cannot-see` — or any
 * verdict this code does not know — refuses 400 as the cannot-see fact.
 */
export function sharePathVerdictRefusal(verdict: ShareDoorVerdict, noun: string, path: string, plural = 'shares'): Refusal | null {
  if (verdict.kind === 'no-claim')
    return null
  if (verdict.kind === 'claim') {
    const claim = verdict.claim
    if (claim.kind === 'dataset')
      return ownershipRefusal(claim.ownership, `${noun} '${path}' is on '${claim.dataset}', which is PVE-owned — ${claim.ownership.reason}`)
    return pveManagedRefusal(`${noun} '${path}' is inside '${claim.path}', a path PVE storage '${claim.storage}' claims — ${plural} cannot serve PVE territory`)
  }
  const reason = (verdict as { reason?: unknown }).reason
  return {
    status: 400,
    code: 'VALIDATION_ERROR',
    message: cannotSeeMessage(noun, path, typeof reason === 'string' && reason ? reason : 'the footprint could not be read'),
  }
}

// ============================================================================
// cr5.sl: a share path reached through a symbolic link
// ============================================================================

/** A bounded read that could not answer: why, in one phrase. */
interface LinkUnchecked { unchecked: string }

/** `stat -c %F`'s word for a symbolic link (C locale, captured with GNU coreutils stat). */
const STAT_SYMLINK_KIND = 'symbolic link'

/**
 * The share doors' filesystem for {@link findPathLink}: every read is a
 * bounded child through the executor, never an in-process lstat or realpath.
 * A share path is often below a network mount, and a dead hard mount pins a
 * libuv thread for ever on an in-process call (the hang trap this file's
 * header names). The lstat is {@link probePathKind} (`timeout 10 stat -c %F`:
 * absent only on stat's own ENOENT, every other failure unknown), the
 * resolve {@link boundedRealpathRun} (`timeout -s KILL 5 realpath -e`).
 */
function boundedPathLinkDeps(executor: CommandExecutor): PathLinkDeps<LinkUnchecked> {
  const kindOf = async (path: string): Promise<{ kind: string } | { absent: true } | LinkUnchecked> => {
    const probe = await probePathKind(executor, path)
    return 'unknown' in probe ? { unchecked: probe.unknown } : probe
  }
  return {
    longestExistingAncestor: async path => longestExistingAncestorBy(path, async (p) => {
      const kind = await kindOf(p)
      return 'unchecked' in kind ? kind : 'kind' in kind
    }),
    async pathIsSymlink(path) {
      const kind = await kindOf(path)
      return 'unchecked' in kind ? kind : 'kind' in kind && kind.kind === STAT_SYMLINK_KIND
    },
    async realpath(path) {
      const r = await boundedRealpathRun(executor, path, 'existing')
      if (r.path !== undefined)
        return r.path
      return r.answered ? null : { unchecked: `resolving '${path}' did not answer` }
    },
  }
}

/** The three doors that set a share's path (an NFS edit cannot move its path). */
export type SharePathDoor = 'smb-create' | 'smb-path' | 'nfs-create'

/** What each door calls its object, and what it did not do when it refuses. */
const SHARE_PATH_DOORS: Record<SharePathDoor, { noun: string, notDone: string }> = {
  'smb-create': { noun: 'share', notDone: 'the share was not created' },
  'smb-path': { noun: 'share', notDone: 'the share\'s path was not changed' },
  'nfs-create': { noun: 'export', notDone: 'the export was not created' },
}

/** The machine-readable reasons of the two refusals. */
const SHARE_PATH_LINK_REASON = 'path-through-symlink' as const
const SHARE_PATH_LINK_UNCHECKED_REASON = 'path-link-unchecked' as const

/**
 * cr5.sl (operator ruling 2026-11-29): a share or export is not created, and
 * an SMB share's path is not changed, on a path reached through a symbolic
 * link: a link as the final component or anywhere above it in the part of the
 * path that exists (the walk is the mount door's own, {@link findPathLink}).
 * When that could not be checked (a component that answered neither "there"
 * nor "absent", a probe that hung, a link whose real path does not resolve)
 * the door refuses too: an unknown state is a refusal. A spelling difference
 * (`/srv//x`, `/srv/x/`, `/./`) is not a link: the walk runs on the normalised
 * path, and the sentence quotes the path as the request typed it. One gate,
 * run at the route and again in the job.
 */
export async function sharePathLinkRefusal(executor: CommandExecutor, typed: string, door: SharePathDoor): Promise<Refusal | null> {
  const { noun, notDone } = SHARE_PATH_DOORS[door]
  const refuse = (reason: string, message: string): Refusal => ({ status: 409, code: 'CONFLICT', reason, message })
  const unchecked = (why: string): Refusal => refuse(SHARE_PATH_LINK_UNCHECKED_REASON, `The real path of '${typed}' could not be read (${why}), so ${notDone}. Check the path on the node with \`namei -l '${typed}'\`, then try again.`)
  const path = normalizeMountpointPath(typed)
  const deps = boundedPathLinkDeps(executor)
  const walk = await findPathLink(path, deps)
  if ('unchecked' in walk)
    return unchecked(walk.unchecked)
  if (walk.link === null)
    return null
  const real = await realPathThrough(path, walk.ancestor, deps)
  if (real === null)
    return unchecked(`'${walk.link}' is a symbolic link that does not resolve`)
  if ('unchecked' in real)
    return unchecked(real.unchecked)
  return refuse(SHARE_PATH_LINK_REASON, `'${typed}' is reached through a symbolic link; its real path is '${real.resolved}'. Use the real path for the ${noun}.`)
}
