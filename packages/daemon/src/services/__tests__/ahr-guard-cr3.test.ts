import type { AhrPool } from '@anas/shared'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { expansionBusyRefusal, expansionStateRefusal, replaceShortBandRefusal } from '../ahr-guard.js'

/**
 * cr3 (INVENTED-STATE-H3): the new pool state `unknown` — the mount table
 * could not be read, so whether btrfs forced the filesystem read-only is not
 * known. The expansion's §4 pre-check refuses it like `readonly`: a reshape is
 * never started on the strength of a read that did not see.
 */
describe('expansionStateRefusal — cr3: an unknown pool state refuses', () => {
  const clean = [{ band: 1, state: 'clean' as const }]
  const pool = (state: string) => ({ name: 'tank', state, arrays: clean }) as unknown as Parameters<typeof expansionStateRefusal>[0]

  it('refuses `unknown` with the reason and no confirm bypass', () => {
    const refusal = expansionStateRefusal(pool('unknown'))
    assert.ok(refusal)
    assert.equal(refusal.status, 409)
    assert.match(refusal.message, /pool 'tank' is in an unknown state — the kernel mount table could not be read/)
    assert.match(refusal.message, /no confirm bypass/)
  })

  it('control: a healthy pool passes', () => {
    assert.equal(expansionStateRefusal(pool('healthy')), null)
  })
})

/**
 * cr5.on R7 (decision A): `unmounted` is a pool whose bands and volume are up
 * but whose filesystem is not mounted. A FRESH Expand needs that filesystem —
 * it grows it as the plan's last step — so the §4 pre-check refuses it before
 * the first act. (The Resume of a halted expansion runs `expansionGuard`'s
 * `stateGate` only for `ahr.expand`, so this refusal never strands a resume.)
 */
describe('expansionStateRefusal — cr5.on R7: a fresh Expand needs the filesystem mounted', () => {
  const clean = [{ band: 1, state: 'clean' as const }]
  const pool = (state: string) => ({ name: 'tank', state, arrays: clean }) as unknown as Parameters<typeof expansionStateRefusal>[0]

  it('refuses `unmounted`, naming the filesystem step and the way out', () => {
    const refusal = expansionStateRefusal(pool('unmounted'))
    assert.ok(refusal)
    assert.equal(refusal.status, 409)
    assert.equal(refusal.message, `Cannot expand: pool 'tank' is not mounted, and ANAS grows the filesystem as the last step of an expansion. Use Bring online in the Hybrid RAID view first. This refusal has no confirm bypass.`)
  })

  it('control: a mounted healthy pool still passes', () => {
    assert.equal(expansionStateRefusal(pool('healthy')), null)
  })
})

/**
 * cr5.gr (gr1): the first expansion's route refuses a pool md (or a scrub) is
 * busy on — the states the scrub door refuses on, one set (`AHR_POOL_BUSY_STATES`).
 * Node capture 2026-11-30: mdadm refuses a grow on a band it is checking, and
 * ACCEPTS one on a band that is rebuilding a member.
 */
describe('expansionBusyRefusal — cr5.gr: a busy pool is not expanded', () => {
  const pool = (state: string) => ({ name: 'tank', state, arrays: [] }) as unknown as Parameters<typeof expansionBusyRefusal>[0]

  for (const state of ['building', 'rebuilding', 'expanding', 'scrubbing']) {
    it(`refuses \`${state}\` with the reason and no confirm bypass`, () => {
      const refusal = expansionBusyRefusal(pool(state))
      assert.ok(refusal)
      assert.equal(refusal.status, 409)
      assert.equal(refusal.message, `Cannot expand: pool 'tank' is ${state}. An expansion never starts while md rebuilds, reshapes or checks a band of the pool, or while a scrub runs on it. Wait for it to finish (the Hybrid RAID view shows its progress), then expand. This refusal has no confirm bypass.`)
    })
  }

  it('control: a healthy pool passes', () => {
    assert.equal(expansionBusyRefusal(pool('healthy')), null)
  })
})

/**
 * cr5.rg, review finding 1: the incoming disk's own failed slice is never the
 * disk the sentence tells the operator to replace first. (A pool-shaped object:
 * the shape is the topology's, the mdstat-built cases live in the route tests.)
 */
describe('replaceShortBandRefusal — cr5.rg: the incoming disk is never the one to "replace first"', () => {
  const member = (disk: string, memberState: string) => ({ disk, memberState })
  const pool = (members: ReturnType<typeof member>[]) => ({
    name: 'tank',
    arrays: [{ band: 1, state: 'degraded', raidDevices: 3, activeDevices: 2, sync: null, members }],
  }) as unknown as Pick<AhrPool, 'name' | 'arrays'>
  const pair = { oldDiskId: 'X', newDiskId: 'N' }

  it('only N listed faulty: the missing member is gone, Add spare first', () => {
    const r = replaceShortBandRefusal(pool([member('X', 'in_sync'), member('Y', 'in_sync'), member('N', 'faulty')]), pair, 'replace X')
    assert.equal(r?.message, 'Cannot replace X by N: tank-r1 is short of a member other than X (2 of 3 members in sync), and md lists only the slice of N as faulty in it, so the missing member\'s disk is gone. md takes a disk added to tank-r1 into the missing member\'s place at once, so ANAS cannot copy X onto N there. Attach a new disk with Add spare first (md rebuilds tank-r1 onto it at once); once tank-r1 is whole, replace X. This refusal has no confirm bypass.')
  })

  it('N and Z listed faulty: Z is named, N is not', () => {
    const r = replaceShortBandRefusal(pool([member('X', 'in_sync'), member('Z', 'faulty'), member('N', 'faulty')]), pair, 'replace X')
    assert.ok(r?.message.includes('md lists Z as faulty in it'), r?.message)
    assert.ok(r?.message.includes('Replace Z first;'), r?.message)
    assert.ok(!r?.message.includes('Replace N'), r?.message)
  })
})
