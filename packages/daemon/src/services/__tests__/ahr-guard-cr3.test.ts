import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { expansionBusyRefusal, expansionStateRefusal } from '../ahr-guard.js'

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
