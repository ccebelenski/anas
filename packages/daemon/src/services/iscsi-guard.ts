/**
 * iSCSI verbs on the guard (story cr.40, docs/WAVE3-DESIGN.md §2.4, §3.3).
 *
 * Every target and LUN verb describes itself ONCE as a guard spec — how to
 * read the target (or the LUN), its identity, the revision an edit-shaped verb
 * was computed from, and the gate list — and both doors run that one spec:
 * the route answers a gate's refusal as its 4xx, the job re-reads under
 * `withIscsiLock` and re-runs every check before a single `targetcli` runs.
 *
 * Identity and revision, per object:
 *
 *  - a TARGET is its IQN (LIO has no rename, GT-10); its REVISION is a hash of
 *    the facts every target verb is computed from — the TPG tag, `enable`, the
 *    TPG `authentication` flag, the ACLs (initiator, CHAP user ids, whether
 *    credentials are set, mapped LUNs), the portals and the LUN list. Sessions
 *    are NOT in it: an initiator logging in changes no configuration, and the
 *    verbs whose answer depends on sessions gate on them by name.
 *  - a LUN is its unit serial, backstore and backing path (the index is only
 *    its address: indexes are reused lowest-free, ident.2); a delete that
 *    destroys the backing also binds the SERVED device as its scope (§3.3:
 *    the object it destroys).
 *
 * Why the target update binds a revision rather than re-diffing in the job
 * (F4): the update is a DIFF between the request's desired ACL/portal sets and
 * the target as it was when the request was computed. Re-diffing against a
 * fresh read would silently delete an ACL another operator added in between —
 * the review's "drops ACLs added since" — and diffing against the request-time
 * object without checking would send `acls delete` for an ACL someone else
 * already removed, which fails half-way through the sequence with no
 * `saveconfig` (GT-5). With the revision bound, the fresh target IS the
 * request-time target whenever the job acts, and any move refuses with
 * STATE_CHANGED before anything runs.
 */

import type { IscsiLun, IscsiTargetDetail, UpdateIscsiLunRequest, UpdateIscsiTargetRequest } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { LockClaim } from '../jobs/locks.js'
import type { JobHandler } from '../jobs/queue.js'
import type { Gate, GuardedBody, GuardPass, GuardReads, GuardSpec, ObjectView, Refusal } from '../safety/guard.js'
import type { IscsiRefusal } from './iscsi-mutate.js'
import type { IscsiPaths, IscsiReadContext } from './iscsi.js'
import { createHash } from 'node:crypto'
import { anasTargetName, isAnasIqn, portalKey } from '@anas/shared'
import { parseSnapshotNames, ZFS_DATASET_ABSENT_RE, zfsSnapshotListArgs } from '../parsers/zfs-list.js'
import { guardCheck, guarded, GuardRefusalError, iscsiLunClaim, iscsiTargetClaim } from '../safety/guard.js'
import { lunsMappingBackstore } from './iscsi-configfs.js'
import { assertInstalled, assertSaveable, readIscsiState, volumeOf, withIscsiLock, ZFS } from './iscsi-mutate.js'
import { aclNamesRefusal, backingPathRefusal, handsOffRefusal, zvolGrow } from './iscsi-rules.js'
import { checkServedDevice, statDeviceFrom } from './iscsi-served.js'
import { targetTpgs } from './iscsi.js'

/** One whole read of the LIO tree: the context and the targets built from it. */
export interface IscsiState {
  ctx: IscsiReadContext
  targets: IscsiTargetDetail[]
}

/** What a target verb's guard reads: the state, and the target in it. */
export interface TargetObject {
  state: IscsiState
  target: IscsiTargetDetail
}

/** What a LUN verb's guard reads: the target, and the LUN at the index (absent = gone). */
export interface LunObject extends TargetObject {
  lun: IscsiLun | undefined
}

export interface IscsiGuardDeps {
  executor: CommandExecutor
  paths: IscsiPaths
}

/** An `IscsiRefusal` (the services' shape) as the guard's 409 CONFLICT. */
export function conflict(refusal: IscsiRefusal): Refusal {
  return { status: 409, code: 'CONFLICT', reason: refusal.reason, message: refusal.message }
}

/**
 * The state reader of one guard run. The route has ALREADY read the state for
 * its pre-flight (LIO installed, not degraded), so the route door's run takes
 * that read once (`seed`) instead of a second one; every later run — the job's,
 * a `reguard` — reads afresh. Nothing read at the request reaches the job: the
 * seed is consumed by the first run, which is always the route's `guardCheck`.
 */
export function iscsiStateReader(deps: IscsiGuardDeps, seed?: IscsiState): (reads: GuardReads) => Promise<IscsiState> {
  let pending = seed
  return reads => reads.once('iscsi:state', async () => {
    if (pending) {
      const first = pending
      pending = undefined
      return first
    }
    return readIscsiState(deps.executor, deps.paths)
  })
}

/** Stable JSON (sorted keys), so a revision does not depend on read order. */
function stable(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value))
    return `[${value.map(stable).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).sort().map(k => `${JSON.stringify(k)}:${stable(obj[k])}`).join(',')}}`
}

/** Sorted copy (the package targets ES2022, so no `toSorted`). */
function sorted<T>(items: T[], key: (item: T) => string): T[] {
  const out = [...items]
  out.sort((a, b) => key(a).localeCompare(key(b)))
  return out
}

/**
 * The target's revision: a sha256 over the configuration every target verb is
 * computed from. Credentials enter only as "set or not", as the own.4(e)
 * "could not be read" mark, and never as a secret; sessions not at all (see
 * the module comment).
 */
export function targetRevision(target: IscsiTargetDetail): string {
  const facts = {
    tpgTag: target.tpgTag,
    enabled: target.enabled,
    authentication: target.security.authentication,
    acls: sorted(target.acls, a => a.initiatorIqn).map(a => ({
      initiator: a.initiatorIqn,
      chapUserid: a.chapUserid,
      chapCredentialsSet: a.chapCredentialsSet,
      mutualUserid: a.mutualUserid,
      mutualCredentialsSet: a.mutualCredentialsSet,
      // own.4(e): an ACL whose auth could not be READ is a different fact than
      // one that read as unset — a job must not bind against a revision that
      // was computed while the credentials were unknown.
      ...(a.authUnreadable === true ? { authUnreadable: true } : {}),
      mappedLuns: sorted(a.mappedLuns, n => String(n).padStart(6, '0')),
    })),
    portals: target.portals.map(portalKey).sort(),
    luns: sorted(target.luns, l => String(l.index).padStart(6, '0')).map(l => ({
      index: l.index,
      serial: l.serial,
      backstore: l.name,
      backingPath: l.backingPath,
    })),
  }
  return createHash('sha256').update(stable(facts)).digest('hex')
}

// ---------------------------------------------------------------------------
// Gates — each is the route's refusal, written once, run at both doors
// ---------------------------------------------------------------------------

/**
 * LIO present, and the live tree is not a degraded restore (every sequence
 * ends in `saveconfig`, GT-22) — the SAME two checks `preflight()` runs. Typed
 * for the STATE alone (own.4 (f)): the create door's object is the node's
 * whole iSCSI state with no target in it yet, and every other door's object
 * carries a target on top of that state, so this ONE gate runs at every door.
 */
export const saveableGate: Gate<{ state: IscsiState }> = async ({ state }) => {
  const refused = assertInstalled(state.ctx) ?? assertSaveable(state.ctx, state.targets)
  return refused ? conflict(refused) : null
}

/**
 * Is this target ANAS's to change? — {@link handsOffRefusal}, defined beside
 * `assertSaveable` in `iscsi-mutate.ts` (Repair's plan and the degraded
 * refusal ask it too) and re-exported here for the verbs that import it.
 */
export { handsOffRefusal }

/** A foreign or multi-TPG target is hands-off: {@link handsOffRefusal}. */
export const foreignGate: Gate<TargetObject> = async ({ target }) => {
  const refused = handsOffRefusal(target)
  return refused ? conflict(refused) : null
}

/**
 * cr3 (sessionCount): a session gate whose read did not see. An ACL whose
 * configfs `info` could not be read is not "nobody logged in" — the verb that
 * would drop such a session refuses until the read answers.
 */
export function sessionsUnreadableRefusal(what: string, action: string): IscsiRefusal {
  return {
    reason: 'sessions-unknown',
    message: `The session state of ${what} could not be read (an initiator ACL's configfs 'info' was unreadable), so ANAS `
      + `cannot tell whether an initiator is logged in. ${action} is refused until it reads back — a live initiator is never `
      + `yanked on a guess. Refresh the iSCSI screen and retry.`,
  }
}

/**
 * A target with a live session is never deleted: every session drops and each
 * host keeps a stale device with no kernel message (GT-42). A session that
 * could not be read refuses as well (cr3).
 */
export const targetSessionsGate: Gate<TargetObject> = async ({ target }) => {
  if (target.sessionsUnknown === true)
    return conflict(sessionsUnreadableRefusal(`target '${target.iqn}'`, 'Deleting it'))
  if (target.sessions.length === 0)
    return null
  const initiators = target.sessions.map(s => s.initiatorIqn)
  return conflict({
    reason: 'live-sessions',
    message: `Target '${target.iqn}' has ${initiators.length} live session${initiators.length === 1 ? '' : 's'} `
      + `(${initiators.join(', ')}). Deleting it drops ${initiators.length === 1 ? 'it' : 'them'} and leaves a stale device `
      + `on each host with no kernel message. Log the initiators out first. This refusal has no confirm bypass.`,
  })
}

/** A target with LUNs is never deleted: the LUNs go through their own door, where destroyBacking is the per-LUN choice. */
export const targetLunsGate: Gate<TargetObject> = async ({ target }) => {
  // Every TPG's LUNs (cr3, ISCSI-H2): `/iscsi delete` takes them all.
  const luns = targetTpgs(target).flatMap(t => t.luns)
  if (luns.length === 0)
    return null
  return conflict({
    reason: 'target-has-luns',
    message: `Target '${target.iqn}' still has ${luns.length} LUN${luns.length === 1 ? '' : 's'} `
      + `(${luns.map(l => l.name).join(', ')}). Delete the LUNs first `
      + `(their backing zvols/images are kept unless you choose destroyBacking on each). This refusal has no confirm bypass.`,
  })
}

/**
 * A new LUN's name is free NODE-WIDE: the backstore name is a global namespace
 * in LIO, not per-target, and it is the SCSI model string every initiator sees
 * (GT-15). The add-LUN door and the restore-as-a-new-LUN door both ask it.
 *
 * `restoreRunning` (cr3.lunrestore, review2 F): the caller's job view — a
 * backstore a whole-image restore is writing into right now is named as such,
 * and the operator is never told to remove it.
 */
export function lunNameFreeGate(name: string, restoreRunning?: (backingPath: string) => string | undefined): Gate<TargetObject> {
  return async ({ state }) => {
    if (state.targets.some(t => targetTpgs(t).some(g => g.luns.some(l => l.name === name)))) {
      return conflict({
        reason: 'name-taken',
        message: `A LUN named '${name}' already exists on this node. The name is the SCSI model string initiators see, so it has to be unique.`,
      })
    }
    // cr3 (ISCSI-M5): a BACKSTORE of that name that no LUN maps — live, or in
    // the saved configuration — takes the name too. The create would fail
    // ("exists") or, worse, the add's undo would delete a backstore this job
    // never made; and a persisted one comes back at the next boot.
    const live = state.ctx.live.backstores.find(b => b.name === name)
    const persisted = (state.ctx.persisted?.storageObjects ?? []).some(o => o.name === name)
    if (live || persisted) {
      const job = live?.udevPath ? restoreRunning?.(live.udevPath) : undefined
      const unique = 'The name is the SCSI model string initiators see, so it has to be unique'
      return conflict({
        reason: 'name-taken',
        message: live
          ? job
            ? `A backstore named '${name}' exists on this node and no LUN maps it: a whole-image restore is writing its image `
            + `right now (job ${job}). ${unique}: pick another name.`
            : `A backstore named '${name}' exists on this node and no LUN maps it. ${unique}: pick another name, or remove `
              + `that backstore with targetcli.`
          : `A backstore named '${name}' is in the saved configuration of this node (not in the live one), and no LUN maps it. `
            + `${unique}: pick another name. The next iSCSI change in ANAS saves the configuration without it.`,
      })
    }
    return null
  }
}

/** Enable/disable refuses a no-op rather than pretending it did something. */
export function notAlreadyGate(action: 'enable' | 'disable'): Gate<TargetObject> {
  return async ({ target }) => target.enabled === (action === 'enable')
    ? { status: 400, code: 'VALIDATION_ERROR', message: `Target '${target.iqn}' is already ${action}d` }
    : null
}

/**
 * A new target's NAME is free only if no ANAS target on this node carries it,
 * whatever month its IQN was minted in (cr3 ISCSI-L9 — the IQN carries the
 * `yyyy-mm` it was born in, and LIO has no rename, GT-10). The sentence names
 * the target that got there first; the create route's predicate, moved (own.4
 * (f)) so the job re-runs it and two creates of one name serialise on it.
 */
export function targetNameFreeGate(name: string, iqn: string): Gate<{ state: IscsiState }> {
  return async ({ state }) => {
    const namesake = state.targets.find(t => t.iqn === iqn || (isAnasIqn(t.iqn) && anasTargetName(t.iqn) === anasTargetName(iqn)))
    if (!namesake)
      return null
    return conflict({
      reason: 'target-exists',
      message: `A target named '${name}' already exists on this node (${namesake.iqn}). There is no rename in LIO — pick another name.`,
    })
  }
}

/**
 * The sentence a LUN verb refuses with while an initiator is logged in on it
 * (GT-42: LIO itself refuses nothing). `why` is the verb's own clause.
 */
export function lunSessionsMessage(iqn: string, index: number, initiators: string[], why: string): string {
  return `LUN ${index} of '${iqn}' has ${initiators.length} live session${initiators.length === 1 ? '' : 's'} `
    + `(${initiators.join(', ')}). ${why} Log the initiator out first. This refusal has no confirm bypass.`
}

/** The LUN-delete clause of {@link lunSessionsMessage} (the route's sentence since iscsi.4). */
export const LUN_DELETE_SESSIONS_WHY = 'LIO would delete it anyway and leave a stale device on the initiator with no kernel message — so ANAS refuses.'

// ---------------------------------------------------------------------------
// The target views and specs
// ---------------------------------------------------------------------------

/** `iSCSI target '<iqn>'` — how a target's messages name it. */
export function targetWhat(iqn: string): string {
  return `iSCSI target '${iqn}'`
}

/** The target as a guard object: IQN identity, configuration revision. */
export function targetView(
  deps: IscsiGuardDeps,
  iqn: string,
  opts: { seed?: IscsiState, revision?: boolean, scope?: ObjectView<TargetObject>['scope'], scopeLabels?: Record<string, string> } = {},
): ObjectView<TargetObject> {
  const readState = iscsiStateReader(deps, opts.seed)
  return {
    what: targetWhat(iqn),
    read: async (reads) => {
      const state = await readState(reads)
      const target = state.targets.find(t => t.iqn === iqn)
      return target ? { state, target } : null
    },
    notFound: () => ({ status: 404, code: 'NOT_FOUND', message: `iSCSI target '${iqn}' not found` }),
    id: async ({ target }) => ({ iqn: target.iqn }),
    ...(opts.revision === false ? {} : { revision: async ({ target }: TargetObject) => targetRevision(target) }),
    ...(opts.scope ? { scope: opts.scope } : {}),
    ...(opts.scopeLabels ? { scopeLabels: opts.scopeLabels } : {}),
    unbound: part => `Could not read the ${part === 'scope' ? 'live sessions' : 'configuration'} of ${targetWhat(iqn)} — refusing a change that cannot be bound to it`,
  }
}

/**
 * What a target edit does to the sessions that are live NOW: the initiators
 * whose ACL it removes (their session drops at once, GT-36) and the
 * connections that came in on a portal it removes (the session keeps running,
 * the next reconnect through that address fails, LP6). The SAME diff
 * `updateIscsiTarget` applies.
 */
export function updateSessionImpact(
  target: IscsiTargetDetail,
  req: Pick<UpdateIscsiTargetRequest, 'acls' | 'portals'>,
): { dropped: string[], stranded: { initiator: string, address: string, port: number }[] } {
  const dropped = req.acls === undefined
    ? []
    : target.sessions
        .filter(s => !req.acls?.some(a => a.initiatorIqn === s.initiatorIqn))
        .map(s => s.initiatorIqn)
  const removedPortals = req.portals === undefined
    ? []
    : target.portals.filter(p => !req.portals?.some(w => portalKey(w) === portalKey(p)))
  const stranded: { initiator: string, address: string, port: number }[] = []
  for (const p of removedPortals) {
    // A connection reports an address and no port (LP6), so a session is
    // matched to a removed portal by address.
    for (const s of target.sessions) {
      if (s.connections.some(c => c.address.toLowerCase() === p.address.toLowerCase()))
        stranded.push({ initiator: s.initiatorIqn, address: p.address, port: p.port })
    }
  }
  return { dropped, stranded }
}

/**
 * The scope a target edit binds: the sessions it affects. A session that logs
 * in on an ACL the edit removes AFTER the request (no confirm was asked, or the
 * confirm named other initiators) fails the job STATE_CHANGED — the operator
 * never agreed to drop it.
 */
export function updateSessionScope(req: Pick<UpdateIscsiTargetRequest, 'acls' | 'portals'>): NonNullable<ObjectView<TargetObject>['scope']> {
  return async ({ target }) => {
    const impact = updateSessionImpact(target, req)
    return {
      dropped: sorted(impact.dropped, s => s).join(', '),
      stranded: impact.stranded.map(s => `${s.initiator} via ${s.address}:${s.port}`).sort().join(', '),
    }
  }
}

/**
 * cr3 (sessionCount): a target edit that removes an ACL or a portal is
 * confirmed by the sessions it drops or strands — and with a session that
 * could not be read, that list is not known to be complete. Refused until the
 * read answers; an edit that removes nothing (a secret rotation, an added ACL)
 * touches no session and passes.
 */
export function updateSessionsReadableGate(req: Pick<UpdateIscsiTargetRequest, 'acls' | 'portals'>): Gate<TargetObject> {
  return async ({ target }) => {
    if (target.sessionsUnknown !== true)
      return null
    const removesAcl = req.acls !== undefined && target.acls.some(a => !req.acls?.some(w => w.initiatorIqn === a.initiatorIqn))
    const removesPortal = req.portals !== undefined && target.portals.some(p => !req.portals?.some(w => portalKey(w) === portalKey(p)))
    if (!removesAcl && !removesPortal)
      return null
    return conflict(sessionsUnreadableRefusal(`target '${target.iqn}'`, `An edit that removes ${removesAcl ? 'an initiator ACL' : 'a portal'}`))
  }
}

export const UPDATE_SESSION_SCOPE_LABELS: Record<string, string> = {
  dropped: 'live sessions this edit drops',
  stranded: 'live connections on portals this edit removes',
}

/** What a create's guard reads: the node's whole iSCSI state — there is no target yet. */
export interface IscsiStateObject {
  state: IscsiState
}

/**
 * The node's iSCSI configuration as a guard object (story own.4 (f)). `read`
 * is never null — an absent LIO stack is the FIRST GATE's refusal
 * (`lio-not-installed`), not a 404 for an object that does not exist — so the
 * id is a constant naming the configuration, and there is no revision or
 * scope: a create changes nothing of what it reads.
 */
export function iscsiStateView(deps: IscsiGuardDeps, opts: { seed?: IscsiState } = {}): ObjectView<IscsiStateObject> {
  const readState = iscsiStateReader(deps, opts.seed)
  return {
    what: 'the iSCSI configuration of this node',
    read: async reads => ({ state: await readState(reads) }),
    id: async () => ({ configuration: 'iscsi' }),
    unbound: () => 'Could not read the iSCSI configuration of this node — refusing a create that cannot be bound to it',
  }
}

/**
 * The create door's guard spec (story own.4 (f)) — its refusals are ONE gate
 * list, asked at the request and again inside the job, in the order the route
 * always asked them: LIO installed and the tree saveable (the pre-flight's
 * two checks — the job must never let a `saveconfig` write a truncated live
 * tree over the saved one, GT-22), then the NAME free node-wide (cr3
 * ISCSI-L9). The zero-ACL 400 is about the request body only and stays inline
 * in the route, after this list.
 */
export function targetCreateSpec(
  deps: IscsiGuardDeps,
  iqn: string,
  name: string,
  opts: { seed?: IscsiState, locks: GuardSpec<IscsiStateObject>['locks'] },
): GuardSpec<IscsiStateObject> {
  return {
    operation: 'iscsi.target.create',
    object: iscsiStateView(deps, opts),
    gates: [
      saveableGate,
      targetNameFreeGate(name, iqn),
    ],
    ...(opts.locks ? { locks: opts.locks } : {}),
  }
}

/**
 * The job door for every iSCSI verb: `guarded` (re-read → id → revision →
 * scope → every gate → body) UNDER the daemon-wide iSCSI mutex, so the re-read
 * and the `targetcli` sequence it decides are one step no other LIO mutation
 * can interleave with. The body must not take `withIscsiLock` itself (the
 * mutex is not reentrant).
 */
export function iscsiGuarded<O>(spec: GuardSpec<O>, pass: GuardPass<O>, body: GuardedBody<O>): JobHandler {
  const handler = guarded(spec, pass, body)
  return (updateProgress, ctx) => withIscsiLock(() => handler(updateProgress, ctx))
}

/**
 * A LUN verb's lock claims (WAVE3-DESIGN §4.2): the target's key — the verb
 * changes the target's LUN set or a mapping in it — and the LUN's own by unit
 * serial, both exclusive. A LUN whose serial cannot be read is locked by its
 * target alone (every LUN verb on that target serialises behind it anyway).
 */
export function lunClaims(iqn: string, serial: string | null): LockClaim[] {
  return [iscsiTargetClaim(iqn), ...(serial ? [iscsiLunClaim(serial)] : [])]
}

/**
 * The repair door's claims: one target key per target its plan touches and one
 * LUN key per repaired LUN that has a serial (the queue folds duplicates).
 */
export function repairClaims(items: { targetIqn: string, serial: string | null }[]): LockClaim[] {
  return items.flatMap(i => lunClaims(i.targetIqn, i.serial))
}

/**
 * Re-read a target NOW and run `gates` on it, for a job that owns its own
 * locking sections (the image restores, which must not hold the iSCSI mutex
 * across an hours-long stream): returns the fresh target, or throws the first
 * gate's refusal as a {@link GuardRefusalError} — the job's error code is the
 * route's.
 */
export async function refreshTarget(deps: IscsiGuardDeps, iqn: string, gates: Gate<TargetObject>[]): Promise<IscsiTargetDetail> {
  const view = targetView(deps, iqn, { revision: false })
  const pre = await guardCheck({ operation: 'iscsi.target.refresh', object: view, gates })
  if ('refusal' in pre)
    throw new GuardRefusalError(pre.refusal)
  return pre.object.target
}

// ---------------------------------------------------------------------------
// The LUN view (delete, update)
// ---------------------------------------------------------------------------

/** `LUN <n> of '<iqn>'` — how a LUN's messages name it. */
export function lunWhat(iqn: string, index: number): string {
  return `LUN ${index} of '${iqn}'`
}

/**
 * A zvol's OWN snapshots, by name (story `iscsi.4`, M5) — the same argument
 * builder and parser the Datasets door uses, direct children only.
 *
 * cr3 (ISCSI-M3): FAIL-CLOSED. This used to answer `[]` for a `zfs list` that
 * failed, so the gate passed and the plain `zfs destroy` was left to refuse
 * inside the job. `null` now means "could not read" and the gate refuses with
 * the reason. A volume that is not there has no snapshots (`[]`): what happens
 * to an absent backing is the served-device gate's and the job's to say.
 */
export async function zvolSnapshotNames(executor: CommandExecutor, dataset: string): Promise<string[] | null> {
  const r = await executor.exec(ZFS, zfsSnapshotListArgs(dataset))
  if (r.exitCode !== 0)
    return ZFS_DATASET_ABSENT_RE.test(r.stderr) ? [] : null
  if (!r.stdout.trim())
    return []
  try {
    return parseSnapshotNames(r.stdout)
  }
  catch {
    return null
  }
}

/** The served-device verdict of one guard run, read once and shared by the gate and the scope. */
function servedVerdict(deps: IscsiGuardDeps, reads: GuardReads, lun: IscsiLun, live: IscsiReadContext['live']): ReturnType<typeof checkServedDevice> {
  return reads.once(`iscsi:served:${lun.index}`, () => checkServedDevice(live, lun, statDeviceFrom(deps.paths)))
}

// --- the gates both LUN specs share, each written ONCE ----------------------

/**
 * The LUN at `index` of a target as the door read it (absent = gone) — how a
 * gate over a TARGET object asks about a LUN (own.4 (f): the in-place restore's
 * object is the target, and its LUN is addressed by the request's index).
 */
function lunAt(target: IscsiTargetDetail, index: number): IscsiLun | undefined {
  return target.luns.find(l => l.index === index)
}

/** The LUN at the index, or the route's 404. */
function lunExistsGate(index: number): Gate<TargetObject> {
  const exists: Gate<TargetObject> = async ({ target }) => lunAt(target, index)
    ? null
    : { status: 404, code: 'NOT_FOUND', message: `Target '${target.iqn}' has no LUN ${index}` }
  return exists
}

/**
 * own.4 (f): a whole-image restore writes AT the backing object, so the backing
 * has to be a block object ANAS understands — a `foreign` backing is somebody
 * else's storage and `unresolved` is the boot-restore hole (iscsi.5); writing
 * an image at either would be writing at a path ANAS cannot vouch for. The
 * sentence is the in-place restore route's, moved verbatim.
 */
function backingRestorableGate(index: number): Gate<TargetObject> {
  const restorable: Gate<TargetObject> = async ({ target }) => {
    const lun = lunAt(target, index)
    if (!lun || lun.kind === 'zvol' || lun.kind === 'file')
      return null
    return conflict({
      reason: 'backing-not-restorable',
      message: `LUN ${lun.index} of ${target.iqn} is backed by '${lun.backingPath}', which ANAS reports as `
        + `'${lun.kind}'. A whole-image restore writes directly at the backing object, so it is only offered `
        + 'for a ZFS volume or an image file ANAS can resolve.',
    })
  }
  return restorable
}

/** own.4 (f): and the backing has to be present — there is nothing to restore onto otherwise (the route's sentence, moved). */
function backingPresentGate(index: number): Gate<TargetObject> {
  const present: Gate<TargetObject> = async ({ target }) => {
    const lun = lunAt(target, index)
    if (!lun || lun.backingExists !== false)
      return null
    return conflict({
      reason: 'backing-missing',
      message: `The backing object '${lun.backingPath}' does not resolve on this node right now, so there is `
        + 'nothing to restore onto. Bring the storage back (import the pool, restore the image file) and '
        + 'repair the LUN from the iSCSI screen first.',
    })
  }
  return present
}

/**
 * The in-place image restore's gates (story own.4 (f)): the door's refusals are
 * ONE list, in the route's own order, asked at the request, again when the
 * queue starts the job (`guarded`, from the spec), and again under the iSCSI
 * lock before the target is disabled (the job body's `reverify`, from this same
 * list). The served-device, PBS, size and session questions are NOT here: they
 * are asked after this list at the request, and again by the job's own readers
 * at the moment of the act.
 */
export function imageRestoreGates(index: number): Gate<TargetObject>[] {
  return [saveableGate, foreignGate, lunExistsGate(index), backingRestorableGate(index), backingPresentGate(index)]
}

/** The way out every "Also destroy" refusal about an unseen device names. */
const LUN_DELETE_KEEP_BACKING = 'Delete the LUN without "Also destroy" to drop it; that leaves whatever is at that path untouched.'

/**
 * ident.2 (audit #8): a verb that acts on the backing object runs a ZFS verb on
 * the volume the PATH names (or unlinks the file at it), so that object must be
 * the one LIO serves.
 */
function lunServedGate(deps: IscsiGuardDeps, unknownWayOut?: string): Gate<LunObject> {
  const served: Gate<LunObject> = async ({ state, lun }, reads) => {
    if (!lun)
      return null
    const { refusal } = await servedVerdict(deps, reads, lun, state.ctx.live)
    if (!refusal)
      return null
    // The mismatch sentences name their own way out; a device that could not
    // be seen at all gets the door's (a refusal names what the operator can do).
    return conflict(unknownWayOut && refusal.reason === 'served-device-unknown'
      ? { ...refusal, message: `${refusal.message} ${unknownWayOut}` }
      : refusal)
  }
  return served
}

/** The served device as the bound scope — the object the verb acts on. */
function lunServedScope(deps: IscsiGuardDeps): NonNullable<ObjectView<LunObject>['scope']> {
  const scope: NonNullable<ObjectView<LunObject>['scope']> = async ({ state, lun }, reads) => {
    if (!lun)
      return null
    const verdict = await servedVerdict(deps, reads, lun, state.ctx.live)
    return verdict.device ? { backing: verdict.device } : null
  }
  return scope
}

/**
 * The LUN delete's guard spec. `destroyBacking` adds the gates about the
 * backing object (a backing whose kind ANAS cannot destroy is refused before
 * any confirm is offered, own.4 (f); a backstore another LUN still maps is
 * refused, cr3; the path must name the device LIO serves, ident.2; a zvol with
 * snapshots is refused before anything is unmapped, M5) and binds the served
 * device as the scope — the object the operator agreed to destroy.
 */
export function lunDeleteSpec(
  deps: IscsiGuardDeps,
  iqn: string,
  index: number,
  destroyBacking: boolean,
  opts: { seed?: IscsiState, locks: GuardSpec<LunObject>['locks'] },
): GuardSpec<LunObject> {
  const readState = iscsiStateReader(deps, opts.seed)
  const what = lunWhat(iqn, index)

  const sessions: Gate<LunObject> = async ({ target, lun }) => {
    if (lun?.connectedInitiatorsUnknown === true)
      return conflict(sessionsUnreadableRefusal(lunWhat(target.iqn, index), 'Deleting it'))
    if (!lun || lun.connectedInitiators.length === 0)
      return null
    return conflict({
      reason: 'session-open',
      message: lunSessionsMessage(target.iqn, index, lun.connectedInitiators, LUN_DELETE_SESSIONS_WHY),
    })
  }

  // M5: the job destroys a zvol with a PLAIN `zfs destroy` — never `-r` — and
  // that refuses a volume that has snapshots INSIDE the job, after the LUN is
  // unmapped and its backstore deleted, before `saveconfig`. So the snapshots
  // are a gate, named in the refusal, at both doors.
  const snapshots: Gate<LunObject> = async ({ lun }) => {
    if (!lun || lun.kind !== 'zvol')
      return null
    const dataset = volumeOf(lun)
    const names = await zvolSnapshotNames(deps.executor, dataset)
    if (names === null) {
      return conflict({
        reason: 'snapshots-unreadable',
        message: `The snapshots of the volume ${dataset} could not be listed, so ANAS cannot prove destroying it would `
          + `not fail half-way (a volume with snapshots is never destroyed). Retry, or delete the LUN without "Also destroy" `
          + `and keep the volume.`,
      })
    }
    if (names.length === 0)
      return null
    const shown = names.slice(0, 10).join(', ')
    const more = names.length > 10 ? `, and ${names.length - 10} more` : ''
    return conflict({
      reason: 'zvol-has-snapshots',
      message: `The volume ${dataset} has ${names.length} snapshot${names.length === 1 ? '' : 's'} `
        + `(${shown}${more}). Destroying the backing destroys the VOLUME only — ANAS never sweeps snapshots away as a `
        + `side effect, and 'zfs destroy' refuses a volume that still has any. Remove them on the Datasets screen first, `
        + `or delete the LUN without "Also destroy" and keep the volume. This refusal has no confirm bypass.`,
    })
  }

  // own.4 (f): `deleteIscsiLun` destroys the backing only in its zvol and
  // file branches — any other kind it deletes the LUN and backstore around
  // and silently keeps the backing, while the confirm the operator read
  // promised a removal. So "Also destroy" refuses an undeletable backing
  // BEFORE any confirm is offered, and the job re-runs the answer.
  const destroyable: Gate<LunObject> = async ({ lun }) => {
    if (!lun || lun.kind === 'zvol' || lun.kind === 'file')
      return null
    return conflict({
      reason: 'backing-not-destroyable',
      message: `LUN ${index} of '${iqn}' is backed by ${lun.backingPath}, which ANAS reports as '${lun.kind}': `
        + `it is not a volume or an image file that ANAS can destroy. Delete the LUN without "Also destroy"; `
        + `that removes the LUN and leaves whatever is at that path untouched. This refusal has no confirm bypass.`,
    })
  }

  // cr3 (ISCSI-M6): destroying the backing of a backstore another LUN still
  // maps would pull it from under that LUN (and any session on it).
  const shared: Gate<LunObject> = async ({ state, target, lun }) => {
    if (!lun)
      return null
    const others = lunsMappingBackstore(state.ctx.live, lun.plugin, lun.name, { targetIqn: target.iqn, tpgTag: target.tpgTag, lunIndex: lun.index })
    if (others.length === 0)
      return null
    return conflict({
      reason: 'backstore-shared',
      message: `The backstore '${lun.name}' is also mapped as ${others.map(o => `LUN ${o.lunIndex} of '${o.targetIqn}'${o.tpgTag === 1 ? '' : ` (TPG ${o.tpgTag})`}`).join(', ')}. `
        + `Destroying its backing would pull it from under that LUN too. Delete the LUN without "Also destroy" — ANAS then unmaps this LUN only and keeps the backstore. This refusal has no confirm bypass.`,
    })
  }

  return {
    operation: 'iscsi.lun.delete',
    object: {
      what,
      read: async (reads) => {
        const state = await readState(reads)
        const target = state.targets.find(t => t.iqn === iqn)
        return target ? { state, target, lun: target.luns.find(l => l.index === index) } : null
      },
      notFound: () => ({ status: 404, code: 'NOT_FOUND', message: `iSCSI target '${iqn}' not found` }),
      // ident.2 (audit #9): the serial and the backstore, never the index —
      // a LUN re-created at the index is a different LUN.
      id: async ({ lun }) => lun ? { serial: lun.serial ?? '(unknown)', backstore: lun.name, path: lun.backingPath } : null,
      ...(destroyBacking ? { scope: lunServedScope(deps) } : {}),
      scopeLabels: { backing: 'the backing device to destroy' },
      unbound: part => part === 'scope'
        ? `Could not verify which device ${what} serves — refusing to destroy a backing that cannot be bound to it`
        : `Could not read the identity of ${what} — refusing a delete that cannot be bound to it`,
    },
    gates: [
      saveableGate,
      foreignGate,
      lunExistsGate(index),
      sessions,
      ...(destroyBacking ? [destroyable, shared, lunServedGate(deps, LUN_DELETE_KEEP_BACKING), snapshots] : []),
    ],
    ...(opts.locks ? { locks: opts.locks } : {}),
  }
}

/**
 * The LUN update's guard spec (story own.4 (f)): grow, or change the write
 * cache — the door's refusals are ONE gate list, in the route's own order, so
 * the request and the job that runs later ask exactly the same questions and
 * answer with the same reason code and sentence. The size gates are built only
 * when the request asks for a size; the rest decide for themselves from the
 * LUN as the run reads it.
 *
 * A size change binds the served device as the scope (ident.2: the verb acts on
 * the backing object), exactly when the request asks for a size — the object
 * the operator's change lands on.
 */
export function lunUpdateSpec(
  deps: IscsiGuardDeps,
  iqn: string,
  index: number,
  req: Pick<UpdateIscsiLunRequest, 'size' | 'writeBack'>,
  opts: { seed?: IscsiState, locks: GuardSpec<LunObject>['locks'] },
): GuardSpec<LunObject> {
  const readState = iscsiStateReader(deps, opts.seed)
  const what = lunWhat(iqn, index)
  const size = req.size

  // M2 (#53): an unreadable current size used to fall through every gate below
  // as "this is a grow" — and both resize helpers are direction-blind (`zfs set
  // volsize=`, a bare truncate), so a smaller request was a silent truncation
  // even under a live session. If the current size cannot be read, no direction
  // can be proven, so no size change is accepted.
  const sizeKnown: Gate<LunObject> = async ({ lun }) => lun && lun.size === null
    ? conflict({
        reason: 'size-unknown',
        message: `LUN ${index}'s current size could not be read, so ANAS cannot prove a change to ${size} bytes `
          + `is a GROW rather than a SHRINK — and the resize is applied unchecked. Re-read the target's size `
          + `(refresh the iSCSI screen) and retry once it reads back. This refusal has no confirm bypass.`,
      })
    : null

  // The size checks come BEFORE the session ones so a shrink is refused as a
  // SHRINK even when a session is also open: "this would destroy data past the
  // new end" is the fact the operator needs, and "log the initiator out" would
  // be misleading advice — logging out would not make the shrink safe.
  const notShrink: Gate<LunObject> = async ({ lun }) => {
    if (!lun || lun.size === null || size === undefined || size >= lun.size)
      return null
    return conflict({
      reason: 'shrink',
      message: `LUN ${index} is ${lun.size} bytes; ${size} bytes would SHRINK it. `
        + `Anything written past the new end — a partition table, a filesystem, a database — would be gone, `
        + `and neither ZFS nor LIO would refuse or warn. This refusal has no confirm bypass.`,
    })
  }

  // cr3 (ISCSI-L10): a FILE resize recreates the backstore on its path; one
  // targetcli would re-split is refused here, before any act.
  const safeNames: Gate<LunObject> = async ({ target, lun }) => {
    if (!lun || lun.kind !== 'file')
      return null
    const refused = backingPathRefusal(lun.backingPath) ?? aclNamesRefusal(target.iqn, target.acls)
    return refused ? conflict(refused) : null
  }

  const managedBacking: Gate<LunObject> = async ({ lun }) => lun?.kind === 'foreign'
    ? conflict({
        reason: 'foreign-backing',
        message: `LUN ${index} is backed by ${lun.backingPath}, which is not storage ANAS manages — it cannot be resized from here`,
      })
    : null

  // GT-42: LIO offers NO protection here, so the session gate is ANAS's own.
  // ONE exception, and it is not a softening: growing a zvol is live (GT-28) —
  // nothing is unmapped, no backstore is recreated, the LUN keeps its identity
  // and the initiator picks the new size up on its next rescan. A FILE resize
  // is a different operation wearing the same name (GT-29: the size is fixed at
  // creation, so ANAS recreates the backstore), and a write-cache change is a
  // live attribute write on a backstore an initiator has open.
  const sessions: Gate<LunObject> = async ({ target, lun }) => {
    if (!lun || zvolGrow(lun, req))
      return null
    // cr3 (sessionCount): a mapped ACL whose session could not be read is not
    // "nobody logged in" — anything not allowed under a session refuses.
    if (lun.connectedInitiatorsUnknown === true)
      return conflict(sessionsUnreadableRefusal(lunWhat(target.iqn, index), 'This change'))
    if (lun.connectedInitiators.length === 0)
      return null
    // The zvol clause is part of the sentence rather than appended to it: a
    // refusal that ends in "…and by the way this is allowed" reads as an
    // afterthought, and it is the half the operator most needs.
    const zvolNote = lun.kind === 'zvol'
      ? ' (GROWING a zvol-backed LUN is allowed under a live session: it is live end to end; the initiator sees the new size after a rescan.)'
      : ''
    const why = req.writeBack !== undefined
      ? `ANAS refuses to change the write cache under a live session`
      : lun.kind === 'zvol'
        ? `ANAS refuses this resize under a live session`
        : `ANAS resizes a file-backed LUN by recreating its backstore (its size is fixed at creation), so it refuses that under a live session`
    const n = lun.connectedInitiators.length
    return conflict({
      reason: 'session-open',
      message: `${lunWhat(target.iqn, index)} has ${n} live session${n === 1 ? '' : 's'} `
        + `(${lun.connectedInitiators.join(', ')}). ${why} — LIO would do it anyway and leave a stale device on the `
        + `other host with no kernel message. Log the initiator out first. This refusal has no confirm bypass.${zvolNote}`,
    })
  }

  return {
    operation: 'iscsi.lun.update',
    object: {
      what,
      read: async (reads) => {
        const state = await readState(reads)
        const target = state.targets.find(t => t.iqn === iqn)
        return target ? { state, target, lun: target.luns.find(l => l.index === index) } : null
      },
      notFound: () => ({ status: 404, code: 'NOT_FOUND', message: `iSCSI target '${iqn}' not found` }),
      // ident.2 (audit #9): the serial, the backstore and the path, never the
      // index — a LUN re-created at the index is a different LUN.
      id: async ({ lun }) => lun ? { serial: lun.serial ?? '(unknown)', backstore: lun.name, path: lun.backingPath } : null,
      ...(size !== undefined ? { scope: lunServedScope(deps) } : {}),
      unbound: () => `Could not read the configuration of ${targetWhat(iqn)} — refusing a change that cannot be bound to it`,
    },
    gates: [
      saveableGate,
      foreignGate,
      lunExistsGate(index),
      ...(size !== undefined ? [sizeKnown, notShrink, safeNames, managedBacking, lunServedGate(deps)] : []),
      sessions,
    ],
    ...(opts.locks ? { locks: opts.locks } : {}),
  }
}
