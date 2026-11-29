import type { SharePathState, UnmountedMount } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { Refusal } from '../safety/guard.js'
import type { SharePathClaim } from './pve-footprint.js'
import { CommandTimeoutError } from '../executor/deadline.js'
import { ownershipRefusal, pveManagedRefusal } from './pve-footprint.js'
import { mountWhere, notThereClause, readSourceGuardFacts, unmountedMountFor, unreadableFactsWhat, zfsFactsUnreadableWhat } from './source-guard.js'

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
 * decided by the mount facts). A `not-mounted` path is NOT a "missing": the
 * directory is there, so `pathExists` stays absent (cr5.sp).
 */
export function sharePathFields(probe: SharePathProbe): { pathState: SharePathState, pathExists?: boolean, pathDetail?: string } {
  if (probe.state === 'exists')
    return { pathState: 'exists', pathExists: true }
  if (probe.state === 'missing')
    return { pathState: 'missing', pathExists: false }
  if ((probe.state === 'not-mounted' || probe.cause === 'mount-facts') && probe.detail !== undefined)
    return { pathState: probe.state, pathDetail: probe.detail }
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
export function notMountedSentence(path: string, mount: UnmountedMount): string {
  return `${mountWhere(path, mount)} ${notThereClause(mount)}. `
    + 'Clients are served what is at the path now, not this storage, and anything written through the share lands there instead. '
    + 'The share is right again once its storage is mounted there.'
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
 * cr5.sp: the share readers' path check. The stat decides first (missing /
 * not-answering / unreadable are the stat's own answers and the mount facts are
 * NOT consulted for them — no realpath runs on a path that did not answer).
 * For the paths that answered, the source-guard facts are read ONCE for the
 * whole list, and a path on a configured mount that is not there is
 * `not-mounted` rather than `exists`. When the facts themselves could not be
 * read the path is `unreadable` with `cause: 'mount-facts'` — a path whose
 * storage cannot be checked never reads as fine.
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
  const answered = [...probes].filter(([, p]) => p.state === 'exists').map(([path]) => path)
  if (answered.length === 0)
    return { probes, mountFactsUnreadable: null }
  const facts = await readSourceGuardFacts(executor, fstabPath, answered)
  // A failed `zfs list` is NOT a whole-facts failure (a path on no ZFS is still
  // judgeable), so it does not enter `factsUnreadable`; but once a path below a
  // live ZFS mount could not be proved mounted, its reason is named once for
  // the section rather than carded per share.
  const factsUnreadable = unreadableFactsWhat(facts)
  let mountFactsUnreadable = factsUnreadable
  for (const path of answered) {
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
    probes.set(path, { state: 'not-mounted', mount, detail: notMountedSentence(path, mount) })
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
