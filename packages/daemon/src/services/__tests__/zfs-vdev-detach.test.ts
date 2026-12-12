import type { VdevDetachRule } from '@anas/shared'
import type { ParsedPoolStatus, PoolBusyState } from '../../parsers/zpool-status.js'
import type { DetachLookup, DetachPlan } from '../zfs-vdev-detach.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parsePoolBusyState, parseZpoolStatusPool } from '../../parsers/zpool-status.js'
import { detachReadBack, detachScope, planDetach } from '../zfs-vdev-detach.js'
import { resolveLeafDevice } from '../zfs-vdev-leaf.js'
import { onlineLeafRefusal } from '../zfs-vdev-online.js'

/**
 * cr5.zv (b) — the Detach decision table, every row over a CAPTURED
 * `zpool status -jv` (PVE 9.3 / zfs-2.4.4-pve1, 2026-12-12; provenance in
 * fixtures/zfs/NOTES.md). The busy state is read from the same capture by
 * its owner, as the route reads it.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/zfs')
const H = 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT'
const dev = (n: number): string => `/dev/disk/by-id/${H}${n}-part1`

function capture(file: string, pool: string): { status: ParsedPoolStatus, busy: PoolBusyState } {
  const raw = readFileSync(join(FIXTURES, file), 'utf-8')
  const status = parseZpoolStatusPool(raw, pool)
  assert.ok(status, `${file} carries pool ${pool}`)
  return { status, busy: parsePoolBusyState(raw, pool) }
}

function plan(file: string, pool: string, name: string): DetachLookup {
  const { status, busy } = capture(file, pool)
  return planDetach(status, busy, name)
}

function allowedPlan(lookup: DetachLookup): DetachPlan {
  assert.ok('plan' in lookup, `refused: ${'refusal' in lookup ? lookup.refusal.message : ''}`)
  return lookup.plan
}

function refusal(lookup: DetachLookup, rule: VdevDetachRule | undefined, status: number): string {
  assert.ok('refusal' in lookup, 'expected a refusal')
  assert.equal(lookup.refusal.reason, rule)
  assert.equal(lookup.refusal.status, status)
  return lookup.refusal.message
}

describe('cr5.zv (b) — the parser keeps the spare / replacing slot as a fact', () => {
  it('a spare at work in a mirror: the original and the hot spare carry spare-1, the plain leg carries nothing', () => {
    const { status } = capture('zpool-status-spare-inuse-faulted-2.4.4.json', 'zt1')
    const mirror = status.vdevGroups.find(g => g.role === 'data')!.vdevs[0]
    assert.deepEqual(mirror.disks.map(d => [d.id, d.state, d.slot]), [
      [`${H}21`, 'ONLINE', undefined],
      [`${H}22`, 'FAULTED', { vdev: 'spare-1', type: 'spare', hotSpare: false }],
      [`${H}24`, 'ONLINE', { vdev: 'spare-1', type: 'spare', hotSpare: true }],
    ])
  })

  it('a replace in progress: both disks of replacing-0 carry the slot, neither is a hot spare', () => {
    const { status } = capture('zpool-status-replacing-2.4.4.json', 'zt4')
    const slots = status.vdevGroups[0].vdevs[0].disks.map(d => d.slot)
    assert.deepEqual(slots, [
      { vdev: 'replacing-0', type: 'replacing', hotSpare: false },
      { vdev: 'replacing-0', type: 'replacing', hotSpare: false },
      undefined,
    ])
  })
})

describe('cr5.zv (b) — an in-use spare resolves to its spares entry (the Online door\'s spare sentence)', () => {
  it('naming the INUSE spare answers role spare, state INUSE, and Online refuses it as a spare', () => {
    const { status } = capture('zpool-status-spare-inuse-faulted-2.4.4.json', 'zt1')
    const leaf = resolveLeafDevice(status, `${H}24`)
    assert.ok(leaf && !('refusal' in leaf))
    assert.deepEqual([leaf.role, leaf.state, leaf.path], ['spare', 'INUSE', dev(24)])
    assert.equal(onlineLeafRefusal('zt1', `${H}24`, leaf.state)?.status, 400)
  })
})

describe('cr5.zv (b) — Detach allowed: the three cases and what remains', () => {
  it('failed-leg: the OFFLINE leg of a two-way mirror; the mirror becomes a single disk', () => {
    const p = allowedPlan(plan('zpool-status-mirror-offline-2.4.4.json', 'zt5', `${H}22`))
    assert.deepEqual(p, {
      outcome: 'failed-leg',
      path: dev(22),
      id: `${H}22`,
      state: 'OFFLINE',
      vdev: 'mirror-0',
      message: `Detaching '${H}22' takes the OFFLINE disk out of mirror-0 of pool 'zt5' for good`,
      remains: `Afterwards mirror-0 becomes the single disk '${H}21', with no redundancy.`,
      stays: [dev(21)],
    })
  })

  it('failed-leg: the OFFLINE leg of a three-way mirror; a two-way mirror with two healthy legs remains', () => {
    const p = allowedPlan(plan('zpool-status-mirror3-offline-2.4.4.json', 'zt3', `${H}23`))
    assert.equal(p.remains, 'Afterwards mirror-0 is a 2-way mirror with 2 healthy legs.')
    assert.deepEqual(p.stays, [dev(21), dev(22)])
  })

  it('failed-leg under a paused scrub: a scrub does not refuse (captured: the detach ran, the scrub record stayed)', () => {
    const p = allowedPlan(plan('zpool-status-scrub-paused-2.4.4.json', 'zt5', `${H}23`))
    assert.equal(p.outcome, 'failed-leg')
  })

  it('keep-spare: the FAULTED leaf a spare stands in for, in a mirror', () => {
    const p = allowedPlan(plan('zpool-status-spare-inuse-faulted-2.4.4.json', 'zt1', `${H}22`))
    assert.deepEqual(p, {
      outcome: 'keep-spare',
      path: dev(22),
      id: `${H}22`,
      state: 'FAULTED',
      vdev: 'mirror-0',
      message: `Detaching '${H}22' takes the FAULTED disk out of mirror-0 of pool 'zt1' for good and keeps the spare '${H}24' in its place`,
      remains: `The spare '${H}24' becomes a permanent member and leaves the pool's spare list. Afterwards mirror-0 is a 2-way mirror with 2 healthy legs.`,
      stays: [dev(21), dev(24)],
      spare: dev(24),
    })
  })

  it('keep-spare: an OFFLINE original a spare stands in for', () => {
    assert.equal(allowedPlan(plan('zpool-status-spare-inuse-offline-2.4.4.json', 'zt2', `${H}22`)).outcome, 'keep-spare')
  })

  it('keep-spare in a raidz: the raidz keeps its three members', () => {
    const p = allowedPlan(plan('zpool-status-raidz-spare-inuse-2.4.4.json', 'zt6', `${H}22`))
    assert.equal(p.remains, `The spare '${H}24' becomes a permanent member and leaves the pool's spare list. Afterwards raidz1-0 keeps its 3 members, all healthy.`)
  })

  it('return-spare: the spare beside an original that is ONLINE again goes back to the spare list', () => {
    const p = allowedPlan(plan('zpool-status-spare-inuse-online-2.4.4.json', 'zt2', `${H}24`))
    assert.deepEqual(p, {
      outcome: 'return-spare',
      path: dev(24),
      id: `${H}24`,
      state: 'ONLINE',
      vdev: 'mirror-0',
      message: `Detaching the spare '${H}24' takes it out of mirror-0 of pool 'zt2' and returns it to the spare list`,
      remains: `The spare '${H}24' goes back to the pool's spare list, and '${H}22' serves on its own again. Afterwards mirror-0 is a 2-way mirror with 2 healthy legs.`,
      stays: [dev(21), dev(22)],
      spare: dev(24),
    })
  })

  it('return-spare in a raidz', () => {
    assert.equal(allowedPlan(plan('zpool-status-raidz-spare-inuse-online-2.4.4.json', 'zt6', `${H}24`)).outcome, 'return-spare')
  })

  it('the bound scope is the disk and what remains; a refusal binds its sentence alone', () => {
    const lookup = plan('zpool-status-mirror-offline-2.4.4.json', 'zt5', `${H}22`)
    assert.deepEqual(detachScope(lookup), { device: dev(22), outcome: `Afterwards mirror-0 becomes the single disk '${H}21', with no redundancy.` })
    const refused = plan('zpool-status-mirror-offline-2.4.4.json', 'zt5', `${H}21`)
    assert.deepEqual(detachScope(refused), { outcome: 'refusal' in refused ? refused.refusal.message : '' })
  })
})

describe('cr5.zv (b) — Detach refused: every rule, its status and its sentence', () => {
  it('a healthy leg of a healthy mirror: leg-in-service, the hand command named', () => {
    assert.equal(
      refusal(plan('zpool-status-mirror3-detached-2.4.4.json', 'zt3', `${H}21`), 'leg-in-service', 409),
      `'${H}21' is ONLINE in mirror-0 of pool 'zt3', and ZFS still reads from it. ANAS detaches only a leg ZFS reports FAULTED, REMOVED, UNAVAIL or OFFLINE; to shrink a working mirror, run 'zpool detach zt3 ${dev(21)}' yourself.`,
    )
  })

  it('a healthy leg beside an OFFLINE one, while another healthy leg stays: leg-in-service', () => {
    refusal(plan('zpool-status-mirror3-offline-2.4.4.json', 'zt3', `${H}21`), 'leg-in-service', 409)
  })

  it('the only healthy leg: last-good-copy (ZFS answers `no valid replicas`)', () => {
    assert.equal(
      refusal(plan('zpool-status-mirror-offline-2.4.4.json', 'zt5', `${H}21`), 'last-good-copy', 409),
      `No other leg of mirror-0 in pool 'zt5' is healthy, so '${H}21' may hold the last good copy of its data, and ANAS will not detach it. Bring another leg back with Online or Clear errors, or use Replace on a failed leg.`,
    )
  })

  it('the spare while its original is FAULTED or OFFLINE: original-not-healthy, pointing at the original', () => {
    const expected = (state: string): string => `The spare '${H}24' stands in for '${H}22', which ZFS reports ${state}, so the spare holds the good copy. Detach '${H}22' instead to keep the spare as a member, or use Replace on '${H}22'.`
    assert.equal(refusal(plan('zpool-status-spare-inuse-faulted-2.4.4.json', 'zt1', `${H}24`), 'original-not-healthy', 409), expected('FAULTED'))
    assert.equal(refusal(plan('zpool-status-spare-inuse-offline-2.4.4.json', 'zt2', `${H}24`), 'original-not-healthy', 409), expected('OFFLINE'))
    refusal(plan('zpool-status-raidz-spare-inuse-2.4.4.json', 'zt6', `${H}24`), 'original-not-healthy', 409)
  })

  it('spare and original both unhealthy: naming either refuses spare-not-healthy, and neither sentence points at the other (review of cr5.zv)', () => {
    const { status, busy } = capture('zpool-status-spare-inuse-faulted-2.4.4.json', 'zt1')
    const both = structuredClone(status)
    for (const d of both.vdevGroups.find(g => g.role === 'data')!.vdevs[0].disks) {
      if (d.slot?.hotSpare)
        d.state = 'FAULTED'
    }
    assert.equal(
      refusal(planDetach(both, busy, `${H}24`), 'spare-not-healthy', 409),
      `The spare '${H}24' is FAULTED and '${H}22', which it stands in for, is FAULTED, so ANAS detaches neither. Use Replace on '${H}22'.`,
    )
    refusal(planDetach(both, busy, `${H}22`), 'spare-not-healthy', 409)
  })

  it('a failed plain leg beside a spare slot: the confirm names the slot and its two disks, never the slot as a single disk (review of cr5.zv)', () => {
    const { status, busy } = capture('zpool-status-spare-inuse-faulted-2.4.4.json', 'zt1')
    const shaped = structuredClone(status)
    const plain = shaped.vdevGroups.find(g => g.role === 'data')!.vdevs[0].disks.find(d => !d.slot)!
    plain.state = 'FAULTED'
    const p = allowedPlan(planDetach(shaped, busy, plain.id))
    assert.equal(p.outcome, 'failed-leg')
    assert.equal(p.remains, `Afterwards mirror-0 holds spare-1 alone ('${H}22' FAULTED, '${H}24' ONLINE), with no other leg.`)
  })

  it('the original while it is ONLINE again: original-healthy, pointing at the spare', () => {
    assert.equal(
      refusal(plan('zpool-status-spare-inuse-online-2.4.4.json', 'zt2', `${H}22`), 'original-healthy', 409),
      `'${H}22' is ONLINE again in mirror-0 of pool 'zt2', with the spare '${H}24' beside it. Detach the spare to return it to the spare list; to keep the spare and drop '${H}22', run 'zpool detach zt2 ${dev(22)}' yourself.`,
    )
  })

  it('during a resilver: busy, try again when it finishes (the resilvering leaf reads plain ONLINE)', () => {
    assert.equal(
      refusal(plan('zpool-status-resilver-attach-2.4.4.json', 'zt4', `${H}22`), 'busy', 409),
      `Pool 'zt4' has a resilver in progress (99.52% done) — try again when it finishes.`,
    )
  })

  it('a disk in a replacing-N with no resilver running: replacing, the hand command named', () => {
    const { status } = capture('zpool-status-replacing-2.4.4.json', 'zt4')
    assert.equal(
      refusal(planDetach(status, { busy: false }, `${H}24`), 'replacing', 409),
      `ZFS is replacing a disk in replacing-0 of pool 'zt4', and '${H}24' is part of that replace. Let the replace finish, or run 'zpool detach zt4 ${dev(24)}' yourself to end it.`,
    )
  })

  it('a raidz member, a single-disk vdev and a cache device: not-in-mirror (400), each with its way out', () => {
    assert.equal(
      refusal(plan('zpool-status-raidz-spare-kept-2.4.4.json', 'zt6', `${H}21`), 'not-in-mirror', 400),
      `'${H}21' is a member of raidz1-0 in pool 'zt6', and ZFS detaches disks only from mirrors. Use Replace to swap it.`,
    )
    assert.equal(
      refusal(plan('zpool-status-mirror-detached-to-disk-2.4.4.json', 'zt5', `${H}21`), 'not-in-mirror', 400),
      `'${H}21' is a single-disk vdev of pool 'zt5', so ZFS has nothing to detach it from. Use Replace to swap the disk.`,
    )
    const classes = capture('zpool-status-all-vdev-classes-jv-2.4.4.json', 'gtvdev').status
    const cacheLeaf = classes.vdevGroups.find(g => g.role === 'cache')!.vdevs[0].disks[0]
    assert.equal(
      refusal(planDetach(classes, { busy: false }, cacheLeaf.id), 'not-in-mirror', 400),
      `'${cacheLeaf.id}' is a cache device of pool 'gtvdev'. Use Remove to take it off the pool.`,
    )
  })

  it('a spare the pool has not put to work: standby-spare (400), pointing at Remove', () => {
    assert.equal(
      refusal(plan('zpool-status-spare-returned-2.4.4.json', 'zt2', `${H}24`), 'standby-spare', 400),
      `'${H}24' is a spare that pool 'zt2' has not put to work. Use Remove to take a spare off the pool.`,
    )
  })

  it('a vdev name, top-level or nested: not-a-disk (400)', () => {
    assert.equal(refusal(plan('zpool-status-mirror-offline-2.4.4.json', 'zt5', 'mirror-0'), 'not-a-disk', 400), `'mirror-0' is a vdev of pool 'zt5', not a disk. Name the disk to detach.`)
    refusal(plan('zpool-status-spare-inuse-faulted-2.4.4.json', 'zt1', 'spare-1'), 'not-a-disk', 400)
  })

  it('a name the pool does not carry: the shared unknown-vdev 400, no rule', () => {
    assert.equal(refusal(plan('zpool-status-mirror-offline-2.4.4.json', 'zt5', 'nonesuch'), undefined, 400), `pool zt5 carries no vdev 'nonesuch'`)
  })
})

describe('cr5.zv (b) — the job\'s read-back, over the capture taken after each detach', () => {
  const cases = [
    { before: 'zpool-status-mirror-offline-2.4.4.json', after: 'zpool-status-mirror-detached-to-disk-2.4.4.json', pool: 'zt5', leaf: 22, now: { name: `${H}21`, type: 'disk', legs: [21] }, spare: undefined },
    { before: 'zpool-status-mirror3-offline-2.4.4.json', after: 'zpool-status-mirror3-detached-2.4.4.json', pool: 'zt3', leaf: 23, now: { name: 'mirror-0', type: 'mirror', legs: [21, 22] }, spare: undefined },
    { before: 'zpool-status-spare-inuse-faulted-2.4.4.json', after: 'zpool-status-spare-kept-2.4.4.json', pool: 'zt1', leaf: 22, now: { name: 'mirror-0', type: 'mirror', legs: [21, 24] }, spare: 'member' },
    { before: 'zpool-status-spare-inuse-online-2.4.4.json', after: 'zpool-status-spare-returned-2.4.4.json', pool: 'zt2', leaf: 24, now: { name: 'mirror-0', type: 'mirror', legs: [21, 22] }, spare: 'available' },
    { before: 'zpool-status-raidz-spare-inuse-2.4.4.json', after: 'zpool-status-raidz-spare-kept-2.4.4.json', pool: 'zt6', leaf: 22, now: { name: 'raidz1-0', type: 'raidz', legs: [21, 24, 23] }, spare: 'member' },
    { before: 'zpool-status-raidz-spare-inuse-online-2.4.4.json', after: 'zpool-status-raidz-spare-returned-2.4.4.json', pool: 'zt6', leaf: 24, now: { name: 'raidz1-0', type: 'raidz', legs: [21, 22, 23] }, spare: 'available' },
  ] as const

  for (const c of cases) {
    it(`${c.before} -> ${c.after}: the leaf is gone and the vdev is what the capture shows`, () => {
      const p = allowedPlan(plan(c.before, c.pool, `${H}${c.leaf}`))
      const back = detachReadBack(capture(c.after, c.pool).status, p, `${H}${c.leaf}`)
      assert.ok('result' in back, 'failure' in back ? back.failure : '')
      assert.deepEqual(back.result.now, {
        name: c.now.name,
        type: c.now.type,
        state: 'ONLINE',
        disks: c.now.legs.map(n => ({ device: dev(n), state: 'ONLINE' })),
      })
      assert.equal(back.result.detached, dev(c.leaf))
      assert.deepEqual(back.result.spare, c.spare ? { device: dev(24), now: c.spare } : undefined)
    })
  }

  it('a read-back that still lists the leaf fails, naming it', () => {
    const p = allowedPlan(plan('zpool-status-mirror-offline-2.4.4.json', 'zt5', `${H}22`))
    const back = detachReadBack(capture('zpool-status-mirror-offline-2.4.4.json', 'zt5').status, p, `${H}22`)
    assert.deepEqual(back, { failure: `ZFS accepted the command, and '${H}22' is still part of pool 'zt5'. Check the pool's status, then use Detach again.` })
  })

  it('a read-back that lost a SECOND disk that was to stay fails (review of cr5.zv): every staying disk is checked', () => {
    // Three-way mirror, the OFFLINE leg detached; the read-back is a pool
    // where another leg went too (a hand act between the re-read and here).
    const p = allowedPlan(plan('zpool-status-mirror3-offline-2.4.4.json', 'zt3', `${H}23`))
    assert.equal(p.stays.length, 2)
    const after = structuredClone(capture('zpool-status-mirror3-detached-2.4.4.json', 'zt3').status)
    const mirror = after.vdevGroups.find(g => g.role === 'data')!.vdevs[0]
    mirror.disks = mirror.disks.filter(d => d.path !== p.stays[1])
    const back = detachReadBack(after, p, `${H}23`)
    assert.deepEqual(back, { failure: `ZFS accepted the detach of '${H}23', and pool 'zt3' no longer lists the disks that were to stay in mirror-0. Check the pool's status.` })
  })

  it('a spare case whose spare is not where the case puts it fails, naming the spare list state', () => {
    // Return-spare planned, but the pool read back is the keep-spare outcome.
    const p = allowedPlan(plan('zpool-status-spare-inuse-online-2.4.4.json', 'zt2', `${H}24`))
    const keptShape = capture('zpool-status-spare-kept-2.4.4.json', 'zt1').status
    const back = detachReadBack({ ...keptShape, name: 'zt2' }, { ...p, path: dev(22), stays: [dev(21)] }, `${H}24`)
    assert.deepEqual(back, { failure: `ZFS accepted the detach of '${H}24', and pool 'zt2' does not show the spare back on its spare list (spare list: not listed). Check the pool's status.` })
  })
})
