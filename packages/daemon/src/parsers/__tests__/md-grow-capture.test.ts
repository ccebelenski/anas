import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { parseMdstat } from '../mdstat.js'

/**
 * cr5.gr (gr1): the lines an expansion's grow reads on a busy or degraded
 * band, captured 2026-11-30 on the stunt node (kernel 7.0.14-pve, mdadm 4.4) —
 * fixtures/ahr/mdstat-grow-refused.PROVENANCE.md says which case each file is.
 */
const FIXTURES = join(import.meta.dirname, '../../fixtures/ahr')
function only(name: string) {
  const arrays = parseMdstat(readFileSync(join(FIXTURES, name), 'utf-8'))
  assert.equal(arrays.length, 1, name)
  return arrays[0]
}
function shape(name: string) {
  const md = only(name)
  return {
    counts: [md.raidDevices, md.activeDevices],
    sync: md.sync ? [md.sync.action, md.sync.percent] : null,
    spares: md.members.filter(m => m.spare).map(m => m.device),
  }
}

describe('cr5.gr: the captured grow lines in mdstat', () => {
  it('G1: a check with the hot spare attached; after the refused grow the new slice is the only spare; both spares after the re-attach', () => {
    assert.deepEqual(shape('mdstat-grow-check-spare-raid5.txt'), { counts: [3, 3], sync: ['check', 1.1], spares: ['sde1'] })
    assert.deepEqual(shape('mdstat-grow-refused-check-raid5.txt'), { counts: [3, 3], sync: ['check', 2.5], spares: ['sdt1'] })
    assert.deepEqual(shape('mdstat-grow-refused-reattached-raid5.txt'), { counts: [3, 3], sync: ['check', 3.0], spares: ['sde1', 'sdt1'] })
    assert.deepEqual(shape('mdstat-grow-two-spares-idle-raid5.txt'), { counts: [3, 3], sync: null, spares: ['sde1', 'sdt1'] })
    assert.deepEqual(shape('mdstat-grow-reshape-running-raid5.txt'), { counts: [4, 4], sync: ['reshape', 1.1], spares: [] })
  })

  it('G2/G3: a degraded band, recovering and idle', () => {
    assert.deepEqual(shape('mdstat-grow-degraded-recovering-raid5.txt'), { counts: [3, 2], sync: ['recovery', 1.6], spares: [] })
    assert.deepEqual(shape('mdstat-grow-degraded-idle-raid5.txt'), { counts: [3, 2], sync: null, spares: [] })
  })

  it('G4: a raid1 band md is checking', () => {
    assert.deepEqual(shape('mdstat-grow-check-raid1.txt'), { counts: [2, 2], sync: ['check', 1.0], spares: [] })
  })
})
