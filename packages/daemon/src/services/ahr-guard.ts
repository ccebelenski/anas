import type { AhrExpansionIntent, AhrPool, AhrPoolState, AhrReplacePair, IscsiHeldByLun } from '@anas/shared'
import type { CommandExecutor, ExecResult } from '../executor/types.js'
import type { JobQueue, LockClaim, LockMode } from '../jobs/queue.js'
import type { Gate, GuardBound, GuardReads, ObjectView, Refusal } from '../safety/guard.js'
import type { PoolIntent } from './ahr-intent.js'
import type { AhrOnlineFailureCode, AhrOnlineRead } from './ahr-online.js'
import type { IscsiClaimCache } from './iscsi-held.js'
import type { IscsiPaths } from './iscsi.js'
import type { MdadmDocRead } from './mdadm-conf-owner.js'
import { currentLane } from '../executor/deadline.js'
import { ahrPoolClaims, diskClaim, GuardRefusalError } from '../safety/guard.js'
import { bandLostRefusalMessage } from './ahr-band-lost.js'
import { ahrConfChangeRefusal } from './ahr-conf-unreadable.js'
import { isIntentStale } from './ahr-identity.js'
import { readIntent, readPoolIntent } from './ahr-intent.js'
import { AhrOnlineError, BRING_ONLINE_CLAUSE, readAhrOnlinePlan } from './ahr-online.js'
import { AHR_FINDMNT_ARGS, bandSlotMembers, readAhrPools } from './ahr-topology.js'
import { createIscsiClaimCache, heldByLun, heldByLunRefusal } from './iscsi-held.js'
import { readIscsiHealth } from './iscsi-quarantine.js'
import { mdadmFile } from './mdadm-conf-file.js'
import { mdadmConf } from './mdadm-conf-owner.js'
import { ahrSystemMountRefusal, systemMountPoolsFromJson } from './system-mounts.js'

/**
 * The AHR verbs' shared guard pieces (story cr.38 session A, WAVE3-DESIGN §2.3,
 * §3, §4.2; ruling (j)). Every short AHR verb describes itself as a
 * `GuardSpec<AhrPool>` built from these: the pool `readAhrPools` names now,
 * bound to its identity, the gates both doors run, and the pool's lock keys.
 *
 * One fact, one gate: the system-pool question, the LUN-held question and
 * the expansion-intent question are each answered here once, and every verb
 * that asks them asks this module.
 */

const FINDMNT = '/usr/bin/findmnt'

/**
 * Is an iSCSI LUN's image file living on this AHR pool (story iscsi.6)?
 *
 * A file on the btrfs volume IS the AHR block object — AHR's only backing kind
 * — so it is matched two ways: by the pool NAME (`classifyBacking` resolves an
 * AHR-hosted file onto its pool) and by the MOUNTPOINT (which still answers
 * when the pool could not be classified). `rm` of a backing file succeeds
 * silently and LIO keeps serving the unlinked inode (GT-40), so an unmount, a
 * destroy — or a rollback swapping `@data` out from under the file (issue #51)
 * — is data loss with no error anywhere.
 *
 * Moved here from routes/ahr-mutate.ts (cr.38) so the guard's LUN gate and the
 * routes that still ask it directly (parity rewrite, mirror reconcile) run the
 * SAME check — one source, one phrasing. ahr-mutate re-exports it.
 */
export async function ahrPoolHeldByLun(
  executor: CommandExecutor,
  iscsiPaths: IscsiPaths,
  pool: { name: string, mountpoint: string, mounted: boolean },
  cache: IscsiClaimCache = createIscsiClaimCache(executor, iscsiPaths),
): Promise<IscsiHeldByLun | null> {
  const subject: { pool: string, path?: string } = { pool: pool.name }
  if (pool.mounted && pool.mountpoint.startsWith('/'))
    subject.path = pool.mountpoint
  return heldByLun(cache, subject)
}

/**
 * The hard-409 body for a held pool — ONE shape (`CONFLICT` /
 * `reason: 'held-by-lun'`, no confirm bypass in the text) for every caller.
 * `heldByLunRefusal` writes the message; this shapes the response.
 */
export function ahrHeldByLunConflict(what: string, action: string, held: IscsiHeldByLun) {
  const refusal = heldByLunRefusal(what, action, held)
  return { error: { code: 'CONFLICT', reason: refusal.reason, message: refusal.message } }
}

/**
 * The S-refuse for an unreadable mdadm.conf read, or null when the read SAW
 * the file (or it is honestly absent — a node with no array has no file, and
 * everything behaves as today). The ONE turn of the owner's fact into the
 * refusal; the sentence itself lives in services/ahr-conf-unreadable.ts.
 */
function confRefusalFrom(read: MdadmDocRead): Refusal | null {
  return read.code === 'unreadable' ? ahrConfChangeRefusal(read.path, read.reason) : null
}

/**
 * Ask the mdadm.conf fact NOW — the refusal an AHR door answers with before
 * its first act, for the doors that run no guard gate list at the route (the
 * create family's expand/replace/resume confirms, the access PUT). A door
 * that runs the guard gets the same refusal from `confGate` (or from the
 * pool view's answer to a missing pool) instead of asking twice.
 */
export async function ahrConfUnreadableRefusal(mdadmConfPath?: string): Promise<Refusal | null> {
  return confRefusalFrom(await mdadmConf.read(mdadmFile.resolvedPath({ explicit: mdadmConfPath })))
}

/**
 * No verb adds a disk to a band that cannot rebuild a member (cr5 C1): Re-add,
 * Replace, an expansion and its Resume, and a spare (md starts rebuilding onto
 * a spare at once). The state is the topology's `failed` (`mdCannotRebuild`);
 * this is its ONE turn into a refusal, at the route and again in the job.
 * `verb` completes "Cannot ...": "re-add a disk", "add a spare".
 */
export function bandLostRefusal(pool: Pick<AhrPool, 'name' | 'arrays'>, verb: string): Refusal | null {
  const lost = pool.arrays.find(a => a.state === 'failed')
  return lost
    ? { status: 409, code: 'CONFLICT', message: bandLostRefusalMessage(verb, `${pool.name}-r${lost.band}`, lost) }
    : null
}

/**
 * A replace of X by N refused while a band holding a live slice of X is short
 * of a member other than X (cr5.rg), or null. Node capture 2026-11-30 (R1-R3,
 * fixtures/ahr/mdstat-replace-degraded.PROVENANCE.md): md takes N into the
 * missing member's place at once, `--replace X --with N` is refused and still
 * marks X, and that mark takes the next disk added as X's replacement. Every
 * band of X is checked, at the route and before each band in the job. Not
 * refused: a band X's own slice left (the rebuild Replace exists for), and a
 * band md copies onto N as N's replacement copy. A band past its redundancy
 * answers `bandLostRefusal` first at every door. `then` ends the sentence.
 */
export function replaceShortBandRefusal(pool: Pick<AhrPool, 'name' | 'arrays'>, replace: AhrReplacePair, then: string): Refusal | null {
  const { oldDiskId: x, newDiskId: n } = replace
  for (const a of pool.arrays) {
    if (!a.members.some(m => m.disk === x && (m.memberState === 'in_sync' || m.memberState === 'rebuilding'))
      || a.members.some(m => m.disk === n && m.memberState === 'rebuilding')) {
      continue
    }
    const label = `${pool.name}-r${a.band}`
    const head = `Cannot replace ${x} by ${n}:`
    const tail = `once ${label} is whole, ${then}. This refusal has no confirm bypass.`
    // A read that could not see never says "whole".
    if (a.raidDevices === undefined || a.activeDevices === undefined)
      return { status: 409, code: 'CONFLICT', message: `${head} ANAS could not read md's member counts for ${label} in /proc/mdstat, so it does not know whether ${label} is short of a member. Check 'cat /proc/mdstat'; ${tail}` }
    if (a.activeDevices >= a.raidDevices)
      continue
    const short = `${label} is short of a member other than ${x} (${a.activeDevices} of ${a.raidDevices} members in sync)`
    // Never the incoming disk: "replace N first" would send the operator the
    // wrong way (review, finding 1). Its own failed slice is the Abandon's.
    const failed = a.members.filter(m => m.memberState === 'faulty' && m.disk !== n).map(m => m.disk).join(' and ')
    const listed = failed
      ? `md lists ${failed} as faulty in it`
      : a.members.some(m => m.memberState === 'faulty' && m.disk === n)
        ? `md lists only the slice of ${n} as faulty in it, so the missing member's disk is gone`
        : `md lists no failed member in it, so that member's disk is gone`
    // While md rebuilds, a disk is in the missing place: only a listed failure is said (finding 3).
    const message = a.state === 'recovering'
      ? `${head} ${a.sync ? `md is rebuilding ${label} (${a.sync.percent.toFixed(1)}% done)` : `md has a rebuild of ${label} queued`}, and ${short}${failed ? `; ${listed}` : ''}. Wait for md to finish the rebuild (the Hybrid RAID view shows its progress); ${tail}`
      : `${head} ${short}, and ${listed}. md takes a disk added to ${label} into the missing member's place at once, so ANAS cannot copy ${x} onto ${n} there. ${failed ? `Replace ${failed} first` : `Attach a new disk with Add spare first (md rebuilds ${label} onto it at once)`}; ${tail}`
    return { status: 409, code: 'CONFLICT', message }
  }
  return null
}

/**
 * The Resume of an expansion or replace whose bands md changed under it
 * (cr5.rm), or null. A disk md lists in a band slot ({@link bandSlotMembers})
 * that is neither in the intent's approved set nor its replaced or
 * replacement disk got there after the expansion started (a hot spare or a
 * replacement disk), and the planner never treats it as intent: ANAS does not
 * resume such an expansion (ruling 2026-12-04). Decided from the topology and
 * the intent alone, before the missing-disk check and the confirm, at the
 * route and again in `resumeExpansion` (the boot re-attach). The approved
 * disks md lists in no band are the ones Abandon leaves with whatever slices
 * the expansion made; an offline pool (a band md could not start) names none.
 */
export function expansionMembershipRefusal(pool: Pick<AhrPool, 'name' | 'state' | 'arrays'>, intent: Pick<AhrExpansionIntent, 'approvedDisks' | 'replacedDisk' | 'replacementDisk' | 'trigger'>): Refusal | null {
  const known = new Set([...intent.approvedDisks, intent.replacedDisk, intent.replacementDisk])
  const outside = new Map<string, string[]>()
  for (const a of pool.arrays) {
    for (const m of bandSlotMembers(a).filter(m => !known.has(m.disk)))
      outside.set(m.disk, [...(outside.get(m.disk) ?? []), `${pool.name}-r${a.band}`])
  }
  if (outside.size === 0)
    return null
  const one = outside.size === 1
  const listed = new Set(pool.arrays.flatMap(a => a.members.map(m => m.disk)))
  const unlisted = intent.approvedDisks.filter(d => !listed.has(d))
  // A replace intent reads as a replace: its way out is Abandon alone (review
  // F1: "start a new Expand" is the wrong verb for it).
  const replace = intent.trigger === 'replace-disk'
  const noun = replace ? 'replace' : 'expansion'
  const left = pool.state === 'offline'
    ? ` Pool '${pool.name}' is offline, so ANAS cannot tell which disks of this ${noun} md lists in no band; Resume again once the pool is online and this refusal names them.`
    : unlisted.length > 0
      ? ` Abandon leaves any slice this ${noun} made on ${unlisted.join(' and ')}, which md lists in no band of this pool: once you have checked that nothing else uses it, wipe each one the node's Disks view shows partitioned (Wipe Disk) before you choose it for a pool again.`
      : ''
  return {
    status: 409,
    code: 'CONFLICT',
    message: `Cannot resume the ${replace ? `replace of ${intent.replacedDisk} by ${intent.replacementDisk} in pool '${pool.name}'` : `expansion of pool '${pool.name}'`}: md lists ${Array.from(outside, ([d, bands]) => `${d} in ${bands.join(' and ')}`).join(', ')}, ${one ? 'a disk' : 'disks'} this ${noun} does not know. `
      + `md took ${one ? 'it' : 'them'} into a member's place after the ${noun} started (${replace ? 'a hot spare or another disk' : 'a hot spare or a replacement disk'}), and ANAS cannot resume ${replace ? 'a replace' : 'an expansion'} whose bands changed. `
      + `${replace ? 'Abandon the replace; the Hybrid RAID view then shows what the pool still needs.' : 'Abandon the expansion, then start a new Expand.'}${left} This refusal has no confirm bypass.`,
  }
}

/** The pool's array UUIDs, sorted — part of every AHR verb's bound identity. */
export function poolArrayUuids(pool: Pick<AhrPool, 'arrays'>): string[] {
  return pool.arrays.map(a => a.uuid ?? `unknown:${a.band}`).sort()
}

/**
 * The §4 pre-check of an expansion, as one function for both doors (story
 * cr.38 session B; the expand route's `refuseDegraded` since Epic 11.6): never
 * start a reshape on a degraded, inactive, failed, read-only or offline pool.
 * `inactive` and `offline` are named for their own reason — an unassembled
 * volume has no double-failure window, it has nothing to reshape. A hard 409,
 * no confirm bypass.
 */
export function expansionStateRefusal(pool: Pick<AhrPool, 'name' | 'state' | 'arrays'>): Refusal | null {
  // cr5 C1: a band past its redundancy answers its own sentence at both doors
  // — never "replace/rebuild first", the act that sentence forbids.
  const lost = bandLostRefusal(pool, 'expand')
  if (lost)
    return lost
  const badArray = pool.arrays.find(a => a.state === 'degraded' || a.state === 'inactive' || a.state === 'failed')
  if (!badArray && pool.state !== 'offline' && pool.state !== 'failed' && pool.state !== 'readonly' && pool.state !== 'unknown') {
    // cr5.on R7: an expansion grows the FILESYSTEM as its last step, so an
    // unmounted pool would strand a half-done reshape at that step — refuse
    // before the first act, not at the grow. Keyed on the STATE, so a pool
    // whose mount table could not be read answers the `unknown` sentence
    // above and never "not mounted" from a read that did not see. The Resume
    // of a halted expansion does not pass through this function's gate list
    // (`expansionGuard` applies `stateGate` only to `ahr.expand`), so it
    // stays allowed on an unmounted pool — it finishes an already-approved
    // plan whose filesystem step waits for a mounted pool.
    if (pool.state === 'unmounted')
      return { status: 409, code: 'CONFLICT', message: `Cannot expand: pool '${pool.name}' is not mounted, and ANAS grows the filesystem as the last step of an expansion. ${BRING_ONLINE_CLAUSE} first. This refusal has no confirm bypass.` }
    return null
  }
  // cr3 (INVENTED-STATE-H3): a pool whose read-only flag could not be read is
  // never reshaped on the strength of a read that did not see.
  if (!badArray && pool.state === 'unknown')
    return { status: 409, code: 'CONFLICT', message: `Cannot expand: pool '${pool.name}' is in an unknown state — the kernel mount table could not be read, so whether its filesystem is read-only is not known. Retry once it can be read. This refusal has no confirm bypass.` }
  const unreachable = pool.state === 'offline' || badArray?.state === 'inactive'
  const what = badArray
    ? `array ${pool.name}-r${badArray.band} is ${badArray.state}`
    : `pool '${pool.name}' is ${pool.state}`
  const why = unreachable
    ? `The volume is not assembled, so there is nothing to reshape — bring the pool back online first.`
    : `Reshaping a degraded pool voluntarily enters the double-failure window (§4) — replace/rebuild first.`
  return { status: 409, code: 'CONFLICT', message: `Cannot expand: ${what}. ${why} This refusal has no confirm bypass.` }
}

/**
 * The pool states in which md runs a whole-band pass on the pool (a first
 * build, a rebuild, a reshape, a check) or a scrub reads it — the topology's
 * fusion is the classifier, this is the one list of which of its words mean
 * "busy". The scrub door refuses on them, and so does the first expansion
 * (cr5.gr): two whole-device passes are never started side by side.
 */
export const AHR_POOL_BUSY_STATES: ReadonlySet<AhrPoolState> = new Set<AhrPoolState>(['building', 'rebuilding', 'expanding', 'scrubbing'])

/**
 * The first expansion's refusal of a busy pool (cr5.gr), or null. Asked at the
 * route only: there no intent exists, so whatever md is doing is not this
 * expansion's work. The job asks the same question per band, before each grow
 * or convert, where it can tell its own reshape from somebody else's (the
 * executor's `bandActRefusal`). Node capture 2026-11-30: mdadm refuses to grow
 * a band it is checking, and grows one it is rebuilding, short of the member.
 * A hard 409, no confirm bypass, as {@link expansionStateRefusal}.
 */
export function expansionBusyRefusal(pool: Pick<AhrPool, 'name' | 'state'>): Refusal | null {
  if (!AHR_POOL_BUSY_STATES.has(pool.state))
    return null
  return { status: 409, code: 'CONFLICT', message: `Cannot expand: pool '${pool.name}' is ${pool.state}. An expansion never starts while md rebuilds, reshapes or checks a band of the pool, or while a scrub runs on it. Wait for it to finish (the Hybrid RAID view shows its progress), then expand. This refusal has no confirm bypass.` }
}

/**
 * The LIO-unreadable disclosure advisory, shared by every AHR verb and the
 * ZFS doors — the key, the sentence and the read-failed test live in ONE place
 * (`services/iscsi-held.ts`), so a new door cannot drift the wording.
 */
export { lioUnreadableAdvisory } from './iscsi-held.js'

/**
 * The Bring online door's ONE status mapping (cr5.on R2 gate 1): a code that
 * means a read could NOT see is 503 UNAVAILABLE; every other refusal is 409
 * CONFLICT. The act's own sentence rides through unchanged. The route and the
 * job both answer from the object view's `refusal`, which this builds.
 */
const AHR_ONLINE_UNREADABLE_CODES: ReadonlySet<AhrOnlineFailureCode> = new Set<AhrOnlineFailureCode>([
  'conf-unreadable',
  'md-unreadable',
  'topology-unreadable',
  'mount-unreadable',
  'fstab-unreadable',
  'member-unreadable',
  'command-unanswered',
])

export function ahrOnlineRefusal(error: AhrOnlineError): Refusal {
  const unread = AHR_ONLINE_UNREADABLE_CODES.has(error.code)
  return { status: unread ? 503 : 409, code: unread ? 'UNAVAILABLE' : 'CONFLICT', message: error.message }
}

/**
 * The Bring online door's guard object (cr5.on R2): the act's plan, or its
 * already-online answer, or the act's own refusal. One shape for both doors.
 */
export interface AhrOnlineObject {
  name: string
  /** The plan, or the already-online answer (both carry the pool's identity); null only when the read refused. */
  result: AhrOnlineRead | null
  /** The act's refusal, already mapped to its status; the first gate answers it. */
  refusal: Refusal | null
}

/**
 * The identity the expansion-driven question judges an intent against. A
 * topology row fills it from its arrays and VG; a pool with NO row (every
 * band stopped, only mdadm.conf pins it) from its pinned band UUIDs and a null
 * VG. One shape, so one gate body serves both forms.
 */
export interface ExpansionDrivenPool {
  name: string
  /** The pool's array UUIDs: the topology's arrays, or the pinned bands when there is no row. */
  uuids: Iterable<string>
  /** The VG UUID a topology row carries; null when the pool has no row. */
  vgUuid: string | null
}

/** A topology row as {@link ExpansionDrivenPool}. */
export function expansionDrivenPool(pool: Pick<AhrPool, 'name' | 'arrays' | 'vg'>): ExpansionDrivenPool {
  return {
    name: pool.name,
    uuids: pool.arrays.flatMap(a => (typeof a.uuid === 'string' ? [a.uuid] : [])),
    vgUuid: pool.vg.uuid ?? null,
  }
}

export interface AhrGuardDeps {
  executor: CommandExecutor
  /** AhrExpansionIntent store directory. */
  intentDir: string
  /**
   * The iSCSI read-layer paths (a function: the snapshot routes read the
   * server's decorated object lazily, after registration).
   */
  iscsiPaths: () => IscsiPaths
  /** The queue — only the destroy's in-flight gate reads it. */
  jobQueue?: JobQueue
  /** mdadm.conf override for the topology read (routes that never passed one leave it out). */
  mdadmConfPath?: string
}

/** The shared reads, gates, object view and lock claims of the AHR verbs. */
export function ahrGuard(deps: AhrGuardDeps) {
  const { executor, intentDir } = deps

  /** One guard run's reads (never shared between the route's run and the job's). */
  const reads = {
    /** Can mdadm.conf be read? Asked through its owner, once per guard run (ahr.ro). */
    conf: (r: GuardReads): Promise<MdadmDocRead> => r.once('ahr-conf', () => mdadmConf.read(mdadmFile.resolvedPath({ explicit: deps.mdadmConfPath }))),
    /** The AHR topology — every pool `readAhrPools` names now. */
    pools: (r: GuardReads): Promise<AhrPool[]> => r.once('ahr-pools', () => readAhrPools(executor, deps.mdadmConfPath)),
    /** `findmnt` in the AHR table shape — the system-pool gate and the mountpoint collision gate share it. */
    findmnt: (r: GuardReads): Promise<ExecResult> => r.once('ahr-findmnt', () => executor.exec(FINDMNT, AHR_FINDMNT_ARGS)),
    /** The LIO claims, read once per run (the gate and the LIO-unreadable advisory share it). */
    claims: (r: GuardReads): Promise<IscsiClaimCache> => r.once('iscsi-claims', async () => createIscsiClaimCache(executor, deps.iscsiPaths())),
    /** The iSCSI health — the placeholder-LUN gate's source of stub facts, read once per run. */
    iscsiHealth: (r: GuardReads) => r.once('iscsi-health', () => readIscsiHealth(executor, deps.iscsiPaths())),
    /** This pool's expansion intent (a stale one, an earlier namesake's, reads as none — ident.3). */
    intent: (r: GuardReads, pool: AhrPool): Promise<PoolIntent> => r.once(`ahr-intent:${pool.name}`, () => readPoolIntent(pool, intentDir)),
  }

  /**
   * An existing AHR pool as a guard object: the pool the topology names now,
   * bound to its identity — the sorted band array UUIDs (what destroy bound
   * since ident.3) plus the VG UUID when `vgs` reports it (§3.3). A pool
   * destroyed and re-created under the same name between the confirm and the
   * job is another pool: the job fails IDENTITY_MISMATCH and nothing runs.
   */
  function poolView(name: string, noun: string): ObjectView<AhrPool> {
    // This run's conf refusal, held from the object read: with an unreadable
    // conf `readAhrPools` reads "no pins" and may not name the pool at all —
    // the answer to a missing pool is then S-refuse, never a 404 derived
    // from a read that did not see (ahr.ro).
    let unreadableConf: Refusal | null = null
    return {
      what: `AHR pool '${name}'`,
      read: async (r) => {
        unreadableConf = confRefusalFrom(await reads.conf(r))
        return (await reads.pools(r)).find(p => p.name === name) ?? null
      },
      notFound: () => unreadableConf ?? { status: 404, code: 'NOT_FOUND', message: `AHR pool '${name}' not found` },
      id: async pool => ({
        arrays: poolArrayUuids(pool).join(','),
        ...(pool.vg.uuid ? { vgUuid: pool.vg.uuid } : {}),
      }),
      unbound: () => `Could not read the identity of AHR pool '${name}' — refusing ${noun} that cannot be bound to it`,
    }
  }

  /**
   * The Bring online door's object (cr5.on R2): the act's plan read ONCE per
   * guard run. A pool with a row answers through the topology; a pool only
   * mdadm.conf pins (no row — every band absent) has no row, so THIS view is
   * its answer, not `poolView` (which would 404 it). `not-found` is a 404; a
   * read that could not see is a refusal, never a 404.
   */
  function onlineView(name: string, fstabPath: string): ObjectView<AhrOnlineObject> {
    return {
      what: `AHR pool '${name}'`,
      read: async (r) => {
        try {
          const result = await r.once('ahr-online-plan', () => readAhrOnlinePlan(executor, name, { fstabPath, mdadmConfPath: deps.mdadmConfPath }))
          return { name, result, refusal: null }
        }
        catch (err) {
          if (!(err instanceof AhrOnlineError))
            throw err
          if (err.code === 'not-found')
            return null
          return { name, result: null, refusal: ahrOnlineRefusal(err) }
        }
      },
      // A refused read carries no plan: the first gate answers it at the
      // route. The job door reads the id BEFORE its gates, so a refusal there
      // fails the job with that same refusal — never an invented identity or a
      // false identity-mismatch (a read that did not see never invents one).
      //
      // The binding is the pool's PINNED BAND UUIDS and nothing else. The VG
      // UUID comes and goes as the pool comes up (a band assemble activates a
      // PV), so including it made the SAME pool "not the one" whenever a band
      // started between the route and the job. The band UUIDs are the pool's
      // identity: a destroyed and re-created namesake pins new ones.
      id: async (obj) => {
        if (obj.refusal)
          throw new GuardRefusalError(obj.refusal)
        const result = obj.result
        if (result === null)
          return null
        return { arrays: result.bandUuids.join(',') }
      },
      unbound: () => `Could not read the identity of AHR pool '${name}' — refusing an operation that cannot be bound to it`,
    }
  }

  /**
   * The PLACEHOLDER-LUN gate (cr5.on R2 gate 7): when an image's filesystem did
   * not mount, the restore service creates a fileio backing at the recorded
   * size, so a LUN ANAS serves can stand on a 0-byte file under the pool's own
   * mountpoint — right size, right serial, and anything reading it gets zeros
   * (story iscsi.8, live-proof F2). The stub fact is the iSCSI health read's
   * (`fileStubVerdict` decides it); this gate only matches its rows to the
   * plan's resolved mountpoint. The way out is Repair, the one iSCSI verb that
   * unmaps an ANAS-owned stub and leaves its saved record for a later restore.
   * Deliberately NOT the LUN-held gate: a LUN whose file legitimately lives on
   * the pool is a reason to bring it online, never to refuse it.
   */
  const onlinePlaceholderGate: Gate<AhrOnlineObject> = async (obj, r) => {
    // The plan carries the mountpoint its line NAMES, resolved or not (H5), so
    // a stub under it refuses before the act even while the line cannot be
    // judged; an already-online pool is refused by its own gate at the route
    // and reports success in the job.
    const mountpoint = obj.result?.code === 'plan' ? obj.result.mountpoint : null
    if (mountpoint === null)
      return null
    const { health } = await reads.iscsiHealth(r)
    const under = mountpoint.endsWith('/') ? mountpoint : `${mountpoint}/`
    const stub = health.stubLuns.find(s => s.ownership === 'anas' && s.zeroSized && s.backingPath.startsWith(under))
    return stub
      ? {
          status: 409,
          code: 'CONFLICT',
          message: `A placeholder for iSCSI LUN '${stub.backstoreName}' is being served from under '${mountpoint}'. Use Repair on the iSCSI screen to take it offline, then use Bring online again.`,
        }
      : null
  }

  /**
   * The SYSTEM-POOL gate (story cr.23, a gate at both doors since cr.38): an
   * AHR pool has no boot facts, so the live mount table is its whole answer —
   * one of its own filesystems at a system path, or an UNREADABLE table (fail
   * closed: a missing fact may only tighten the gate), is a hard 409, no
   * confirm bypass.
   */
  const systemPoolGate: Gate<AhrPool> = async (pool, r) => {
    const res = await reads.findmnt(r)
    const refusal = ahrSystemMountRefusal(pool.name, res.exitCode === 0 ? systemMountPoolsFromJson(res.stdout) : null)
    return refusal ? { status: 409, code: 'CONFLICT', reason: refusal.reason, message: refusal.message } : null
  }

  /**
   * The HELD-BY-LUN gate (story iscsi.6, re-run in the job since cr.38): a
   * LUN's image file on the pool makes the verb unsafe NOW — a hard 409, no
   * confirm bypass. `what` names the object in the sentence (`the mountpoint
   * of AHR pool 'x'`), `action` the verb (`Destroying`).
   */
  function lunGate(action: string, what?: (pool: AhrPool) => string): Gate<AhrPool> {
    return async (pool, r) => {
      const held = await ahrPoolHeldByLun(executor, deps.iscsiPaths(), pool, await reads.claims(r))
      if (!held)
        return null
      const refusal = heldByLunRefusal(what ? what(pool) : `AHR pool '${pool.name}'`, action, held)
      return { status: 409, code: 'CONFLICT', reason: refusal.reason, message: refusal.message }
    }
  }

  /**
   * The EXPANSION-INTENT gate (spare, cache and snapshot verbs; re-run in the
   * job since cr.38): while this pool has an expansion intent its band
   * geometry and VG shape are in flight, so the verb waits. `consequence`
   * completes the sentence for the verb.
   */
  function intentGate(consequence: string): Gate<AhrPool> {
    return async (pool, r) => {
      const existing = (await reads.intent(r, pool)).intent
      return existing
        ? { status: 409, code: 'CONFLICT', message: `Pool '${pool.name}' has an expansion intent (state '${existing.state}') — ${consequence}.` }
        : null
    }
  }

  /**
   * Every AHR job in flight on the pool, by operation family: destroy refuses
   * while any of them is queued or running (story ident.3 (d)) — at the route
   * and, since cr.38, again in its own job.
   *
   * In the job only a job submitted BEFORE it counts (cr.63, review L18): the
   * queue's own submission order (`findActive`'s `before:` option, cr.38 —
   * the order the queue grants in, never wall time), the question the repair
   * family's re-check already asks. A job submitted AFTER the destroy passed
   * its route — a timer's scrub while the confirmed destroy waits for a slot —
   * is not in the destroy's way: it queues behind the destroy's exclusive key
   * and its own re-check finds the pool gone. Counting it refused a confirmed
   * destroy for a job that could not have run first. The job's own record is
   * never the answer either: the scan stops at it. At the route there is no
   * job yet, so every job in flight counts.
   */
  function inFlightGate(operations: readonly string[], verb: string): Gate<{ name: string }> {
    return async (pool) => {
      const queue = deps.jobQueue
      if (!queue)
        return null
      const self = currentLane().jobId
      for (const operation of operations) {
        for (const key of ['name', 'pool']) {
          const busy = queue.findActive(operation, pool.name, key, undefined, self ? { before: self } : {})
          if (busy) {
            return {
              status: 409,
              code: 'CONFLICT',
              message: `AHR pool '${pool.name}' has an ${busy.operation} job in flight (job ${busy.id}). Wait for it to finish (or cancel it) before ${verb}`,
            }
          }
        }
      }
      return null
    }
  }

  /**
   * The EXPANSION-DRIVEN gate (story ident.3 (d), moved here from the destroy
   * route so Bring online asks the SAME owner): an expansion whose intent is
   * `running` — and not stale for this pool — is mid-flight on these very
   * arrays. A halted (or absent) intent passes. An unreadable intent file
   * reads as none, as it always has: the destroy clears it with the pool, and
   * refusing over a corrupt file would leave the pool undestroyable. `message`
   * states the verb's own refusal; only the fact is shared.
   *
   * ONE body over the identity the staleness test needs (G4 of the c3
   * review): a topology row supplies its array UUIDs and VG UUID
   * ({@link expansionDrivenPool}), a pool with no row its PINNED band UUIDs
   * and no VG (cr5.on H11, only mdadm.conf pins it, every band stopped). An
   * intent the owner cannot prove another pool's refuses (fail closed).
   */
  function expansionDrivenGate(message: (name: string) => string): Gate<ExpansionDrivenPool> {
    return async (pool) => {
      const liveIntent = await readIntent(pool.name, intentDir).catch(() => null)
      return liveIntent?.state === 'running' && !isIntentStale(liveIntent, { uuids: pool.uuids, vgUuid: pool.vgUuid })
        ? { status: 409, code: 'CONFLICT', message: message(pool.name) }
        : null
    }
  }

  /**
   * The pool's lock claims (§4.2): `ahr:<vg uuid>` in `mode` (the name key
   * alone when the VG UUID is unreadable), `ahrname:<name>` for a namespace
   * verb, and one `disk:` key per whole disk the verb writes.
   */
  function claims(pool: AhrPool, _bound: GuardBound, mode: LockMode, opts: { namespace?: boolean, disks?: string[], extra?: LockClaim[] } = {}): LockClaim[] {
    const disks = [...new Set(opts.disks ?? [])]
    disks.sort()
    return [...ahrPoolClaims(pool.name, pool.vg.uuid, mode, { namespace: opts.namespace }), ...disks.map(id => diskClaim(id)), ...(opts.extra ?? [])]
  }

  /**
   * The CONF gate (ahr.ro, the 2026-11-28 ruling): while mdadm.conf exists
   * but cannot be read, the node's Hybrid RAID pools cannot be identified
   * safely, so every verb that CHANGES a pool refuses with S-refuse (503
   * UNAVAILABLE) — FIRST in every changing verb's gate list, at both doors
   * (a job whose conf broke while it waited fails before its first act).
   * An ABSENT conf passes: a node with no array has no file.
   */
  // `unknown` so it fits every AHR spec's object type (the create's
  // NewAhrPool as much as a read pool) — the gate never looks at the object.
  const confGate: Gate<unknown> = async (_pool, r) => confRefusalFrom(await reads.conf(r))

  return { reads, confGate, poolView, onlineView, onlinePlaceholderGate, systemPoolGate, lunGate, intentGate, expansionDrivenGate, inFlightGate, claims }
}

export type AhrGuard = ReturnType<typeof ahrGuard>
