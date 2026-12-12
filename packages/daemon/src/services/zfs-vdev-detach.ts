import type { PoolDisk, Vdev, VdevDetachCase, VdevDetachResult, VdevDetachRule, VdevRole, VdevState } from '@anas/shared'
import type { ParsedPoolStatus, PoolBusyState } from '../parsers/zpool-status.js'
import type { Refusal } from '../safety/guard.js'
import { busyDetail } from './zfs-expansion.js'
import { isVdevRefusal, resolveLeafDevice, unknownVdevMessage } from './zfs-vdev-leaf.js'

/**
 * cr5.zv (b) — `zpool detach <pool> <leaf>` as ANAS offers it: ONE function
 * from the parsed status, the busy state and the named leaf to a closed set of
 * outcomes ({@link planDetach}), asked by the route gate, the confirm text, the
 * confirm's bound scope and the job's re-read alike; and the job's read-back
 * ({@link detachReadBack}).
 *
 * The operator's ruling (2026-12-12): Detach is dangerous and Replace alone
 * swaps a failed disk, so ANAS offers it only on (1) a mirror leg ZFS reports
 * FAULTED, REMOVED, UNAVAIL or OFFLINE while the mirror keeps a healthy leg,
 * and (2) the two spare cases: the leaf a hot spare stands in for (the spare
 * stays for good) and the hot spare once that leaf is ONLINE again (the spare
 * goes back to the spare list). Never a working leg, never the last good copy.
 *
 * Ground truth (PVE 9.3 / zfs-2.4.4-pve1, 2026-12-12, t/zcap g1-g3 and z1 F):
 *  - a single-disk vdev: `only applicable to mirror and replacing vdevs`, rc 255;
 *  - the only healthy leg: `no valid replicas`, rc 255, nothing changed;
 *  - the OFFLINE leg of a two-way mirror: rc 0, the mirror goes and the
 *    remaining disk is the top-level vdev; of a three-way mirror: a two-way
 *    mirror stays;
 *  - the leaf a spare stands in for (FAULTED or OFFLINE; under a mirror or a
 *    raidz): rc 0, the spare is a plain member and the spare list drops it;
 *  - the spare over an ONLINE original: rc 0, the spare is AVAIL again. ZFS
 *    does this by itself after a `zpool clear` of the original (the spare was
 *    already AVAIL when read); after a `zpool online` the spare stays INUSE;
 *  - during a resilver ZFS accepts the detach, and the leaf being resilvered
 *    reads plain ONLINE with no marker of its own, so ANAS cannot tell a full
 *    copy from a partial one and refuses until the resilver ends;
 *  - under a paused scrub the detach runs and the scrub record stays: a scrub
 *    does not refuse (the attach family's busy rule, {@link PoolBusyState}).
 */

/** A detach ANAS will run, as the guard read it. */
export interface DetachPlan {
  outcome: VdevDetachCase
  /** Exactly what `zpool detach` is handed: the leaf's device path as ZFS reports it. */
  path: string
  /** How the sentences name the leaf: its by-id. */
  id: string
  state: VdevState
  /** The top-level vdev it sits in (`mirror-0`, `raidz1-0`, a top-level `spare-0`). */
  vdev: string
  /** The confirm's message. */
  message: string
  /** What redundancy is left afterwards: the confirm's warning and the bound scope. */
  remains: string
  /** The device paths that stay in the vdev; the read-back finds the vdev by them. */
  stays: string[]
  /** The hot spare's device path, in a spare case. */
  spare?: string
}

export type DetachLookup = { plan: DetachPlan } | { refusal: Refusal }

/** ZFS states of a leg ANAS may detach (ruling 2026-12-12). DEGRADED still serves. */
const UNHEALTHY = new Set<VdevState>(['FAULTED', 'REMOVED', 'UNAVAIL', 'OFFLINE'])

/** One member of a top-level vdev: a leaf, or the leaves of one nested slot. */
interface Member { id: string, leaves: PoolDisk[] }

const healthy = (m: Member): boolean => m.leaves.some(l => l.state === 'ONLINE')

function members(vdev: Vdev): Member[] {
  const out = new Map<string, Member>()
  for (const disk of vdev.disks) {
    const key = disk.slot?.vdev ?? disk.path
    const m = out.get(key) ?? { id: disk.slot?.vdev ?? disk.id, leaves: [] }
    m.leaves.push(disk)
    out.set(key, m)
  }
  return [...out.values()]
}

/** Where a device sits in the pool's vdev tree (not the spares section), or null. */
function placeInTree(status: ParsedPoolStatus, path: string): { role: VdevRole, vdev: Vdev, disk: PoolDisk } | null {
  for (const group of status.vdevGroups) {
    if (group.role === 'spare')
      continue
    for (const vdev of group.vdevs) {
      const disk = vdev.disks.find(d => d.path === path)
      if (disk)
        return { role: group.role, vdev, disk }
    }
  }
  return null
}

/** What redundancy the vdev has once the detach has run. */
function afterSentence(vdev: Vdev, after: Member[]): string {
  const good = after.filter(healthy).length
  if (after.length === 1) {
    // A slot is two disks, not one: name them, never the slot as a disk.
    const [only] = after
    return only.leaves.length > 1
      ? `Afterwards ${vdev.name} holds ${only.id} alone (${only.leaves.map(l => `'${l.id}' ${l.state}`).join(', ')}), with no other leg.`
      : `Afterwards ${vdev.name} becomes the single disk '${only.id}', with no redundancy.`
  }
  if (vdev.type !== 'mirror')
    return `Afterwards ${vdev.name} keeps its ${after.length} members, ${good === after.length ? 'all healthy' : `${good} of them healthy`}.`
  const others = after.length - good
  return good > 1
    ? `Afterwards ${vdev.name} is a ${after.length}-way mirror with ${good} healthy legs.`
    : `Afterwards ${vdev.name} is a ${after.length}-way mirror with one healthy leg, and no redundancy until you bring back or replace the other${others > 1 ? 's' : ''}.`
}

function refuse(rule: VdevDetachRule, message: string, status: 400 | 409 = 409): { refusal: Refusal } {
  return { refusal: { status, code: status === 400 ? 'VALIDATION_ERROR' : 'CONFLICT', reason: rule, message } }
}

/** The members after the leaf `gone` leaves the vdev; a slot keeps the leaf that stays. */
function membersWithout(vdev: Vdev, gone: string): Member[] {
  return members(vdev)
    .map(m => m.leaves.some(l => l.path === gone)
      ? { id: m.leaves.find(l => l.path !== gone)?.id ?? '', leaves: m.leaves.filter(l => l.path !== gone) }
      : m)
    .filter(m => m.leaves.length > 0)
}

function allowed(vdev: Vdev, leaf: PoolDisk, outcome: VdevDetachCase, message: string, lead: string, spare?: PoolDisk): { plan: DetachPlan } {
  const after = membersWithout(vdev, leaf.path)
  return {
    plan: {
      outcome,
      path: leaf.path,
      id: leaf.id,
      state: leaf.state,
      vdev: vdev.name,
      message,
      remains: `${lead}${afterSentence(vdev, after)}`,
      stays: after.flatMap(m => m.leaves.map(l => l.path)),
      ...(spare && { spare: spare.path }),
    },
  }
}

/**
 * The detach `name` asks for, decided from the pool as ZFS reports it now:
 * the one allowed case and what remains, or the one rule that refuses it.
 * Request errors (unknown, ambiguous, not a disk, a spare not at work, not in
 * a mirror) are 400s; refusals by the pool's state are 409s.
 */
export function planDetach(status: ParsedPoolStatus, busy: PoolBusyState, name: string): DetachLookup {
  const pool = status.name
  const leaf = resolveLeafDevice(status, name)
  if (!leaf) {
    const isVdev = status.vdevGroups.some(g => g.vdevs.some(v => v.name === name || v.disks.some(d => d.slot?.vdev === name)))
    return isVdev
      ? refuse('not-a-disk', `'${name}' is a vdev of pool '${pool}', not a disk. Name the disk to detach.`, 400)
      : { refusal: { status: 400, code: 'VALIDATION_ERROR', message: unknownVdevMessage(pool, name) } }
  }
  if (isVdevRefusal(leaf))
    return { refusal: { status: 400, code: 'VALIDATION_ERROR', message: leaf.message } }

  const placed = placeInTree(status, leaf.path)
  // Listed only in the spares section: a spare the pool has not put to work.
  if (!placed)
    return refuse('standby-spare', `'${name}' is a spare that pool '${pool}' has not put to work. Use Remove to take a spare off the pool.`, 400)
  const { role, vdev, disk } = placed
  const slot = disk.slot
  if (!slot && vdev.type !== 'mirror') {
    const why = vdev.type === 'disk'
      ? (role === 'data' || role === 'special' || role === 'dedup'
          ? `is a single-disk vdev of pool '${pool}', so ZFS has nothing to detach it from. Use Replace to swap the disk.`
          : `is a ${role} device of pool '${pool}'. Use Remove to take it off the pool.`)
      : `is a member of ${vdev.name} in pool '${pool}', and ZFS detaches disks only from mirrors. Use Replace to swap it.`
    return refuse('not-in-mirror', `'${disk.id}' ${why}`, 400)
  }

  // After the request checks: an ONLINE leaf may still be filling.
  if (busy.busy)
    return refuse('busy', busyDetail(busy, pool))

  if (slot?.type === 'replacing')
    return refuse('replacing', `ZFS is replacing a disk in ${slot.vdev} of pool '${pool}', and '${disk.id}' is part of that replace. Let the replace finish, or run 'zpool detach ${pool} ${disk.path}' yourself to end it.`)

  if (slot?.type === 'spare') {
    const inSlot = vdev.disks.filter(d => d.slot?.vdev === slot.vdev)
    const originals = inSlot.filter(d => !d.slot?.hotSpare)
    const spares = inSlot.filter(d => d.slot?.hotSpare)
    if (originals.length !== 1 || spares.length !== 1)
      return refuse('unusual-shape', `${slot.vdev} in pool '${pool}' does not hold one disk and one hot spare, and ANAS does not detach from it. Run 'zpool detach ${pool} ${disk.path}' yourself if you mean to.`)
    const [original] = originals
    const [spare] = spares
    if (disk === spare) {
      // Neither is healthy: the spare holds no good copy to speak of.
      if (original.state !== 'ONLINE' && spare.state !== 'ONLINE')
        return refuse('spare-not-healthy', `The spare '${spare.id}' is ${spare.state} and '${original.id}', which it stands in for, is ${original.state}, so ANAS detaches neither. Use Replace on '${original.id}'.`)
      if (original.state !== 'ONLINE')
        return refuse('original-not-healthy', `The spare '${spare.id}' stands in for '${original.id}', which ZFS reports ${original.state}, so the spare holds the good copy. Detach '${original.id}' instead to keep the spare as a member, or use Replace on '${original.id}'.`)
      return allowed(vdev, spare, 'return-spare', `Detaching the spare '${spare.id}' takes it out of ${vdev.name} of pool '${pool}' and returns it to the spare list`, `The spare '${spare.id}' goes back to the pool's spare list, and '${original.id}' serves on its own again. `, spare)
    }
    if (original.state === 'ONLINE')
      return refuse('original-healthy', `'${original.id}' is ONLINE again in ${vdev.name} of pool '${pool}', with the spare '${spare.id}' beside it. Detach the spare to return it to the spare list; to keep the spare and drop '${original.id}', run 'zpool detach ${pool} ${original.path}' yourself.`)
    if (spare.state !== 'ONLINE')
      return refuse('spare-not-healthy', `The spare '${spare.id}' that stands in for '${original.id}' is ${spare.state}, so it cannot take its place. Use Replace on '${original.id}' instead.`)
    return allowed(vdev, original, 'keep-spare', `Detaching '${original.id}' takes the ${original.state} disk out of ${vdev.name} of pool '${pool}' for good and keeps the spare '${spare.id}' in its place`, `The spare '${spare.id}' becomes a permanent member and leaves the pool's spare list. `, spare)
  }

  // A direct leg of a mirror.
  const otherGood = members(vdev).filter(m => !m.leaves.includes(disk) && healthy(m)).length
  if (otherGood === 0)
    return refuse('last-good-copy', `No other leg of ${vdev.name} in pool '${pool}' is healthy, so '${disk.id}' may hold the last good copy of its data, and ANAS will not detach it. Bring another leg back with Online or Clear errors, or use Replace on a failed leg.`)
  if (!UNHEALTHY.has(disk.state))
    return refuse('leg-in-service', `'${disk.id}' is ${disk.state} in ${vdev.name} of pool '${pool}', and ZFS still reads from it. ANAS detaches only a leg ZFS reports FAULTED, REMOVED, UNAVAIL or OFFLINE; to shrink a working mirror, run 'zpool detach ${pool} ${disk.path}' yourself.`)
  return allowed(vdev, disk, 'failed-leg', `Detaching '${disk.id}' takes the ${disk.state} disk out of ${vdev.name} of pool '${pool}' for good`, '')
}

/**
 * The bound scope of a detach: the disk and what remains, as the operator saw
 * them; a lookup that now refuses binds its sentence, so the job's refusal
 * says what stands in the way.
 */
export function detachScope(lookup: DetachLookup): Record<string, string> {
  return 'plan' in lookup
    ? { device: lookup.plan.path, outcome: lookup.plan.remains }
    : { outcome: lookup.refusal.message }
}

/** The job's failure when `zpool detach` exits non-zero. */
export function detachFailedMessage(pool: string, plan: DetachPlan, detail: string): string {
  return `ZFS did not detach '${plan.id}' from pool '${pool}': ${detail}. Check the pool's status, then use Detach again.`
}

/** The job's failure when the status read-back itself did not answer. */
export function detachReadBackMessage(pool: string, plan: DetachPlan, detail: string): string {
  return `ZFS accepted the detach of '${plan.id}' from pool '${pool}', and then the pool's status could not be read back (${detail}). Check the pool's status.`
}

/**
 * The job's verdict from the status read back after `zpool detach` exited 0:
 * the leaf is out of the vdev tree, the disks that stayed are there, and in a
 * spare case the spare is where the case puts it. The answer is the result,
 * or the failure sentence; never the exit code's promise.
 */
export function detachReadBack(status: ParsedPoolStatus, plan: DetachPlan, requested: string): { result: VdevDetachResult } | { failure: string } {
  const pool = status.name
  const check = `Check the pool's status`
  if (placeInTree(status, plan.path))
    return { failure: `ZFS accepted the command, and '${plan.id}' is still part of pool '${pool}'. ${check}, then use Detach again.` }
  // Every disk that was to stay is there, and in one vdev: one of them gone
  // is not the outcome the operator confirmed.
  const stays = plan.stays.map(path => placeInTree(status, path))
  const stay = stays[0]
  if (!stay || stays.some(s => s?.vdev !== stay.vdev))
    return { failure: `ZFS accepted the detach of '${plan.id}', and pool '${pool}' no longer lists the disks that were to stay in ${plan.vdev}. ${check}.` }
  const result: VdevDetachResult = {
    pool,
    vdev: requested,
    outcome: plan.outcome,
    detached: plan.path,
    now: { name: stay.vdev.name, type: stay.vdev.type, state: stay.vdev.state, disks: stay.vdev.disks.map(d => ({ device: d.path, state: d.state })) },
  }
  if (plan.spare) {
    const listed = status.vdevGroups.find(g => g.role === 'spare')?.vdevs.flatMap(v => v.disks).find(d => d.path === plan.spare)
    const returned = plan.outcome === 'return-spare'
    if (returned ? listed?.state !== 'AVAIL' : listed !== undefined || !placeInTree(status, plan.spare))
      return { failure: `ZFS accepted the detach of '${plan.id}', and pool '${pool}' does not show the spare ${returned ? 'back on its spare list' : 'as a member'} (spare list: ${listed?.state ?? 'not listed'}). ${check}.` }
    result.spare = { device: plan.spare, now: returned ? 'available' : 'member' }
  }
  return { result }
}
