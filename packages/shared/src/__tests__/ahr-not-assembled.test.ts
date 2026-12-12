import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AhrNotAssembled, AhrNotAssembledBand, AhrPoolState } from '../schemas/ahr.js'

/**
 * Story cr5.on (a), decision A and B: the pool state `unmounted` and the
 * `notAssembled` list entry. The fee text of the band fixtures below is not
 * copied from a capture — this file tests the SCHEMA only; the read layer's
 * captures live in the daemon's tests.
 */

const UUID = 'ecb89235:d80cb00c:cbafbee6:23e0aeba'

describe('AhrPoolState — unmounted (cr5.on decision A)', () => {
  it('accepts the new value beside every old one', () => {
    assert.equal(AhrPoolState.parse('unmounted'), 'unmounted')
    for (const state of ['unknown', 'healthy', 'building', 'degraded', 'expanding', 'rebuilding', 'scrubbing', 'offline', 'failed', 'readonly'])
      assert.equal(AhrPoolState.parse(state), state)
  })

  it('still refuses a word it does not model', () => {
    assert.equal(AhrPoolState.safeParse('not-mounted').success, false)
  })
})

describe('AhrNotAssembledBand / AhrNotAssembled (cr5.on decision B)', () => {
  it('parses an inactive band with its members and an absent band with none', () => {
    const inactive = AhrNotAssembledBand.parse({ band: 1, device: '/dev/md/gtonline-r1', uuid: UUID, shape: 'inactive', members: ['/dev/sde1'] })
    assert.equal(inactive.shape, 'inactive')
    const absent = AhrNotAssembledBand.parse({ band: 2, device: '/dev/md/gtonline-r2', uuid: UUID, shape: 'absent', members: [] })
    assert.deepEqual(absent.members, [])
  })

  it('refuses a malformed UUID, a bad shape and a non-device member', () => {
    assert.equal(AhrNotAssembledBand.safeParse({ band: 1, device: '/dev/md/x-r1', uuid: 'not-a-uuid', shape: 'absent', members: [] }).success, false)
    assert.equal(AhrNotAssembledBand.safeParse({ band: 1, device: '/dev/md/x-r1', uuid: UUID, shape: 'stopped', members: [] }).success, false)
    assert.equal(AhrNotAssembledBand.safeParse({ band: 1, device: '/dev/md/x-r1', uuid: UUID, shape: 'inactive', members: ['sde1'] }).success, false)
  })

  it('an entry needs a pool name and at least one band', () => {
    const entry = AhrNotAssembled.parse({
      name: 'gtonline',
      bands: [{ band: 1, device: '/dev/md/gtonline-r1', uuid: UUID, shape: 'inactive', members: ['/dev/sde1'] }],
    })
    assert.equal(entry.name, 'gtonline')
    assert.equal(AhrNotAssembled.safeParse({ name: 'gtonline', bands: [] }).success, false)
    assert.equal(AhrNotAssembled.safeParse({ name: '9bad name!', bands: entry.bands }).success, false)
  })
})
