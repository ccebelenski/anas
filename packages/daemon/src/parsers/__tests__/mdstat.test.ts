import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mdCannotRebuild, mdMemberAddedOrRebuilding, parseMdstat } from '../mdstat.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(__dirname, '../../fixtures/ahr')
function loadFixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf-8')
}

describe('parseMdstat', () => {
  it('parses the clean two-array state (stage-0 phase A, post-sync)', () => {
    const arrays = parseMdstat(loadFixture('mdstat-clean.txt'))
    assert.equal(arrays.length, 2)

    const r2 = arrays.find(a => a.kernelName === 'md126')!
    assert.equal(r2.active, true)
    assert.equal(r2.personality, 'raid1')
    assert.equal(r2.blocks, 523200)
    assert.equal(r2.raidDevices, 2)
    assert.equal(r2.activeDevices, 2)
    assert.equal(r2.statusFlags, 'UU')
    assert.equal(r2.sync, null)
    assert.deepEqual(r2.members.map(m => m.device).sort(), ['sdc2', 'sdd2'])

    const r1 = arrays.find(a => a.kernelName === 'md127')!
    assert.equal(r1.personality, 'raid5')
    assert.equal(r1.blocks, 2089984)
    assert.deepEqual(r1.statusFlags, 'UUU')
    // Device NUMBERS are preserved (sdd1 is [3] — number ≠ raid slot).
    assert.equal(r1.members.find(m => m.device === 'sdd1')!.number, 3)
  })

  it('parses the initial-recovery state: sync line + DELAYED marker', () => {
    const arrays = parseMdstat(loadFixture('mdstat-initial-recovery.txt'))

    const r2 = arrays.find(a => a.kernelName === 'md126')!
    assert.equal(r2.syncDelayed, true)
    assert.equal(r2.sync, null)

    const r1 = arrays.find(a => a.kernelName === 'md127')!
    // [3/2] [UU_] — degraded-looking while the initial sync builds parity.
    assert.equal(r1.raidDevices, 3)
    assert.equal(r1.activeDevices, 2)
    assert.equal(r1.statusFlags, 'UU_')
    assert.ok(r1.sync)
    assert.equal(r1.sync.action, 'recovery')
    assert.equal(r1.sync.percent, 1.9)
    assert.equal(r1.sync.doneBlocks, 20472)
    assert.equal(r1.sync.totalBlocks, 1044992)
    assert.equal(r1.sync.finishMinutes, 0.8)
    assert.equal(r1.sync.speedKibPerSec, 20472)
  })

  it('parses the three-array post-expansion state (phase B)', () => {
    const arrays = parseMdstat(loadFixture('mdstat-expanded.txt'))
    assert.equal(arrays.length, 3)
    // Kernel numbers INVERTED from creation order (GT-2) — parser just reports.
    assert.deepEqual(arrays.map(a => a.kernelName), ['md125', 'md126', 'md127'])
    const converted = arrays.find(a => a.kernelName === 'md126')!
    assert.equal(converted.personality, 'raid5')
    assert.equal(converted.members.length, 3)
  })

  it('parses the degraded-reshape drill: (F) member + reshape line (phase C1)', () => {
    const arrays = parseMdstat(loadFixture('mdstat-reshape-degraded.txt'))
    const r1 = arrays.find(a => a.kernelName === 'md127')!
    assert.equal(r1.members.length, 5)
    const failed = r1.members.find(m => m.device === 'sdb1')!
    assert.equal(failed.faulty, true)
    assert.equal(failed.spare, false)
    assert.equal(r1.raidDevices, 5)
    assert.equal(r1.activeDevices, 4)
    assert.equal(r1.statusFlags, '_UUUU')
    assert.ok(r1.sync)
    assert.equal(r1.sync.action, 'reshape')
    assert.equal(r1.sync.percent, 0.4)
    assert.equal(r1.sync.finishMinutes, 16.7)
    assert.equal(r1.sync.speedKibPerSec, 1024)
  })

  it('parses a partial fragment: --replace with an (R) member (phase D)', () => {
    // grep -A3 output — no Personalities header, single array block.
    const arrays = parseMdstat(loadFixture('mdstat-replace-fragment.txt'))
    assert.equal(arrays.length, 1)
    const r1 = arrays[0]
    const replacement = r1.members.find(m => m.device === 'sdg1')!
    assert.equal(replacement.replacement, true)
    assert.equal(replacement.number, 7)
    assert.equal(r1.sync!.action, 'recovery')
    assert.equal(r1.sync!.percent, 1.5)
    assert.equal(r1.sync!.speedKibPerSec, 3276)
  })

  it('parses the GT-8 inactive-all-spares state (post-power-loss assembly)', () => {
    const arrays = parseMdstat(loadFixture('mdstat-inactive-spares.txt'))
    assert.equal(arrays.length, 1)
    const a = arrays[0]
    assert.equal(a.active, false)
    assert.equal(a.personality, null)
    assert.equal(a.members.length, 4)
    assert.ok(a.members.every(m => m.spare))
    assert.equal(a.blocks, 4179968)
  })

  it('flags (auto-read-only) without treating it as a distinct state (GT-9)', () => {
    // The normal post-assembly state of every array until first write.
    const text = [
      'Personalities : [raid1] [raid5]',
      'md127 : active (auto-read-only) raid5 sdd1[3] sdc1[1] sdb1[0]',
      '      2089984 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]',
      '',
      'unused devices: <none>',
    ].join('\n')
    const [a] = parseMdstat(text)
    assert.equal(a.active, true)
    assert.equal(a.readOnly, true)
    assert.equal(a.autoReadOnly, true)
    assert.equal(a.personality, 'raid5')
    assert.equal(a.members.length, 3)
  })

  it('is total: garbage and empty input yield an empty list', () => {
    assert.deepEqual(parseMdstat(''), [])
    assert.deepEqual(parseMdstat('not mdstat at all\nnope'), [])
  })
})

/**
 * cr5 C1 (whole-codebase review 2026-11-28, node ground truth the same night).
 * A RAID5 that loses a second member reads `broken` in /proc/mdstat (kernel
 * 7.0, mdadm 4.4) — a word the header rule did not know, so the array was not
 * parsed at all. Every text here is a CAPTURE (fixtures/ahr/mdstat-broken.PROVENANCE.md).
 */
describe('parseMdstat — an array the kernel calls broken', () => {
  for (const [file, members, counts] of [
    ['mdstat-broken-raid5.txt', ['sdd', 'sdb'], [3, 1]],
    ['mdstat-broken-auto-read-only.txt', ['sdb'], [3, 1]],
    ['mdstat-broken-after-readd.txt', ['sdc', 'sdb'], [3, 1]],
    ['mdstat-broken-all-readded.txt', ['sdd', 'sdc', 'sdb'], [3, 3]],
  ] as const) {
    it(`${file}: parsed, started, and marked broken`, () => {
      const arrays = parseMdstat(loadFixture(file))
      assert.equal(arrays.length, 1)
      const md = arrays[0]
      assert.equal(md.kernelName, 'md127')
      assert.equal(md.broken, true)
      assert.equal(md.active, true, 'a broken array is a started array')
      assert.equal(md.personality, 'raid5')
      assert.deepEqual(md.members.map(m => m.device), [...members])
      assert.deepEqual([md.raidDevices, md.activeDevices], [...counts])
      assert.equal(mdCannotRebuild(md), true, 'the kernel word alone decides: every slot reading U changes nothing')
    })
  }

  it('the auto-read-only marker is still read beside the broken word', () => {
    const md = parseMdstat(loadFixture('mdstat-broken-auto-read-only.txt'))[0]
    assert.equal(md.autoReadOnly, true)
  })

  it('an array the kernel has not marked is judged by its level: in sync members against what the level can lose', () => {
    const one = (line: string, status: string) => parseMdstat(`md9 : ${line}\n      100 blocks super 1.2 ${status}\n`)[0]
    assert.equal(one('active raid5 sdc1[2] sdb1[1](F) sda1[0]', '[3/2] [U_U]').broken, false)
    assert.equal(mdCannotRebuild(one('active raid5 sdc1[2] sdb1[1](F) sda1[0]', '[3/2] [U_U]')), false, 'raid5 minus one rebuilds')
    assert.equal(mdCannotRebuild(one('active raid5 sdc1[2] sdb1[1](F) sda1[0](F)', '[3/1] [__U]')), true, 'raid5 minus two cannot')
    assert.equal(mdCannotRebuild(one('active raid6 sdd1[3] sdc1[2] sdb1[1](F) sda1[0](F)', '[4/2] [__UU]')), false, 'raid6 minus two rebuilds')
    assert.equal(mdCannotRebuild(one('active raid6 sdd1[3] sdc1[2](F) sdb1[1](F) sda1[0](F)', '[4/1] [___U]')), true)
    assert.equal(mdCannotRebuild(one('active raid1 sdb1[1](F) sda1[0]', '[2/1] [U_]')), false, 'a mirror rebuilds from one member')
    assert.equal(mdCannotRebuild(one('active raid1 sdb1[1](F) sda1[0](F)', '[2/0] [__]')), true)
    assert.equal(mdCannotRebuild(parseMdstat(loadFixture('mdstat-clean.txt'))[0]), false)
  })

  it('an array header with a word this parser does not know is not read, and its lines never land on the array before it (review finding 11)', () => {
    const text = 'md9 : active raid5 sdc1[2] sdb1[1] sda1[0]\n      100 blocks super 1.2 [3/3] [UUU]\n\nmd8 : frozen raid5 sdf1[2] sde1[1](F)\n      100 blocks super 1.2 [3/1] [__U]\n'
    const arrays = parseMdstat(text)
    assert.deepEqual(arrays.map(a => a.kernelName), ['md9'])
    assert.deepEqual([arrays[0].raidDevices, arrays[0].activeDevices, arrays[0].statusFlags], [3, 3, 'UUU'])
  })

  it('whether a member was added after the failure is read from the captured shapes (review 2 finding A)', () => {
    const added = (file: string) => mdMemberAddedOrRebuilding(parseMdstat(loadFixture(file))[0])
    assert.equal(added('mdstat-broken-raid5.txt'), false, 'two lost, nothing added')
    assert.equal(added('mdstat-broken-auto-read-only.txt'), false)
    assert.equal(added('mdstat-broken-after-readd.txt'), true, 'a recovery line on an array that cannot rebuild')
    assert.equal(added('mdstat-broken-all-readded.txt'), true, 'every slot U under the broken word')
    assert.equal(added('mdstat-clean.txt'), false, 'never said of an array that can rebuild')
  })

  it('the shapes the third review derived: within tolerance under the broken word, a spare listed, counts unreadable (all fail closed)', () => {
    const one = (line: string, status: string) => parseMdstat(`md9 : ${line}\n      100 blocks super 1.2 ${status}\n`)[0]
    // The stale member's sourceless recovery finished, the other disk not back yet.
    assert.equal(mdMemberAddedOrRebuilding(one('broken raid5 sdc[1] sdb[0]', '[3/2] [UU_]')), true)
    assert.equal(mdMemberAddedOrRebuilding(one('broken raid6 sdd[3] sdc[1] sdb[0]', '[5/3] [UUU__]')), true)
    // An added member md lists as a spare.
    assert.equal(mdMemberAddedOrRebuilding(one('broken raid5 sdc[3](S) sdb[0]', '[3/1] [U__]')), true)
    // Counts this cannot read: never "nothing added".
    assert.equal(mdMemberAddedOrRebuilding(parseMdstat('md9 : broken raid5 sdb[0]\n')[0]), true)
    // Nothing added, RAID6 three lost.
    assert.equal(mdMemberAddedOrRebuilding(one('broken raid6 sdc[1] sdb[0]', '[5/2] [UU___]')), false)
  })

  it('a mirror that lost both members, nothing added (captured): failed, and never read as "a member was added" (review 4 finding 1)', () => {
    const md = parseMdstat(loadFixture('mdstat-broken-raid1.txt'))[0]
    assert.deepEqual([md.broken, md.personality, md.raidDevices, md.activeDevices], [true, 'raid1', 2, 1])
    assert.equal(mdCannotRebuild(md), true)
    assert.equal(mdMemberAddedOrRebuilding(md), false)
    // A mirror re-added to it shows through the listed members.
    assert.equal(mdMemberAddedOrRebuilding(parseMdstat('md9 : broken raid1 sdc[1] sdb[0]\n      100 blocks super 1.2 [2/1] [U_]\n')[0]), true)
  })
})
