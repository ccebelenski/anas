import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { MD_CLEAR_WANT_REPLACEMENT, mdMemberStateAttr, parseMdMemberState } from '../md-member-state.js'
import { mdMemberInSync, parseMdstat } from '../mdstat.js'

/**
 * cr5.rp: the lines a Hybrid RAID replace reads when its incoming disk fails,
 * captured 2026-11-30 on the stunt node (kernel 7.0.14-pve, mdadm 4.4) —
 * fixtures/ahr/mdstat-replace-incoming.PROVENANCE.md says which case each file is.
 */
const FIXTURES = join(import.meta.dirname, '../../fixtures/ahr')
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf-8')
function md127(name: string) {
  const md = parseMdstat(fixture(name)).find(a => a.kernelName === 'md127')
  assert.ok(md, `${name} has md127`)
  return md
}
const member = (name: string, device: string) => md127(name).members.find(m => m.device === device)

/** The captured `state=` value of one member under one `---` header of md-member-state-replace.txt. */
function capturedState(caseHeader: string, sampleHeader: string, device: string): string {
  const lines = fixture('md-member-state-replace.txt').split('\n')
  const start = lines.findIndex(l => l.startsWith(`===== CASE ${caseHeader}`))
  assert.ok(start >= 0, caseHeader)
  const sample = lines.findIndex((l, i) => i > start && l === `--- ${sampleHeader}`)
  assert.ok(sample >= 0, sampleHeader)
  for (const line of lines.slice(sample + 1)) {
    if (line.startsWith('---') || line.startsWith('====='))
      break
    // Cases A-I print `state=<words> slot=<n>`; case J prints the words alone.
    const m = line.match(/^ {2}dev-(\S+): (?:state=)?(\S+)(?: slot=\S+)?$/)
    if (m && m[1] === device)
      return m[2]
  }
  throw new Error(`no ${device} under ${caseHeader} / ${sampleHeader}`)
}

describe('cr5.rp: the captured replace lines in mdstat', () => {
  it('case A/B: the incoming slice failed mid-copy reads (F), the outgoing a plain member, 3 of 3, no sync line', () => {
    for (const name of ['mdstat-replace-incoming-failed-raid5.txt', 'mdstat-replace-incoming-io-failed-raid5.txt']) {
      const md = md127(name)
      assert.deepEqual([md.raidDevices, md.activeDevices, md.sync, md.syncDelayed, md.syncPending], [3, 3, null, false, false], name)
      assert.deepEqual(member(name, 'dm-3'), { device: 'dm-3', number: 3, faulty: true, spare: false, replacement: false }, name)
      assert.deepEqual(member(name, 'dm-0'), { device: 'dm-0', number: 0, faulty: false, spare: false, replacement: false }, name)
    }
  })

  it('case A: the copy running reads the incoming as the (R) replacement with a recovery line', () => {
    const md = md127('mdstat-replace-running-raid5.txt')
    assert.equal(md.sync?.action, 'recovery')
    assert.equal(member('mdstat-replace-running-raid5.txt', 'dm-3')?.replacement, true)
    assert.equal(member('mdstat-replace-running-raid1.txt', 'dm-2')?.replacement, true)
  })

  it('case C: the rebuilding member prints no flag, so the flags alone never say "in sync"', () => {
    const running = md127('mdstat-rebuild-running-raid5.txt')
    assert.deepEqual(member('mdstat-rebuild-running-raid5.txt', 'dm-3'), { device: 'dm-3', number: 3, faulty: false, spare: false, replacement: false })
    assert.equal(mdMemberInSync(running, 'dm-3'), false, 'a sync is running')
    // The same line with md idle (the recovery line taken out): still [3/2], so not in sync.
    const idle = parseMdstat(fixture('mdstat-rebuild-running-raid5.txt').replace(/^.*recovery =.*\n/m, ''))[0]
    assert.equal(idle.sync, null)
    assert.equal(mdMemberInSync(idle, 'dm-3'), false, 'one slot is still missing')
    const failed = md127('mdstat-rebuild-incoming-failed-raid5.txt')
    assert.deepEqual([failed.raidDevices, failed.activeDevices, member('mdstat-rebuild-incoming-failed-raid5.txt', 'dm-3')?.faulty], [3, 2, true])
  })

  it('mdMemberInSync: a listed member with no flag on an idle array with every slot in sync; never a faulty, spare or replacement one', () => {
    const removed = md127('mdstat-replace-incoming-removed-raid5.txt')
    assert.equal(mdMemberInSync(removed, 'dm-0'), true)
    assert.equal(mdMemberInSync(removed, 'dm-3'), false, 'not listed')
    assert.equal(mdMemberInSync(md127('mdstat-replace-incoming-failed-raid5.txt'), 'dm-3'), false, '(F)')
    assert.equal(mdMemberInSync(md127('mdstat-replace-mark-cleared-spare-stays.txt'), 'dm-5'), false, '(S)')
    assert.equal(mdMemberInSync(md127('mdstat-replace-running-raid5.txt'), 'dm-3'), false, '(R) and a sync running')
    // Counts it cannot read answer false.
    assert.equal(mdMemberInSync(parseMdstat('md9 : active raid5 sdb[0]\n')[0], 'sdb'), false)
  })

  it('case J: the hot-unplugged incoming is not listed at all, on an (auto-read-only) array that still counts 3 of 3', () => {
    const md = md127('mdstat-replace-hotunplug-gone-raid5.txt')
    assert.deepEqual([md.active, md.autoReadOnly, md.personality, md.raidDevices, md.activeDevices, md.sync], [true, true, 'raid5', 3, 3, null])
    assert.deepEqual(md.members.map(m => m.device), ['sdd1', 'sdc1', 'sdb1'])
    assert.equal(member('mdstat-replace-hotunplug-running-raid5.txt', 'sde1')?.replacement, true)
  })

  it('case F/I: the band\'s own spare taken as the replacement beside the failed incoming, then in sync beside the faulty outgoing', () => {
    assert.deepEqual(md127('mdstat-replace-spare-taken-over-raid5.txt').members.map(m => [m.device, m.faulty, m.replacement]), [['dm-3', true, false], ['dm-4', false, true], ['dm-2', false, false], ['dm-1', false, false], ['dm-0', false, false]])
    const finished = md127('mdstat-replace-spare-finished-raid5.txt')
    assert.equal(mdMemberInSync(finished, 'dm-4'), true)
    assert.equal(member('mdstat-replace-spare-finished-raid5.txt', 'dm-0')?.faulty, true)
    assert.equal(member('mdstat-replace-spare-finished-raid5.txt', 'dm-3')?.faulty, true)
  })

  it('case H: a live replace run to completion lists the incoming plain and in sync, the outgoing (F)', () => {
    const landed = md127('mdstat-replace-landed-raid5.txt')
    assert.equal(mdMemberInSync(landed, 'dm-3'), true)
    assert.equal(member('mdstat-replace-landed-raid5.txt', 'dm-0')?.faulty, true)
  })

  it('case E: a spare added while the outgoing member keeps its mark is taken as the replacement; after the clear it stays a spare', () => {
    assert.equal(member('mdstat-replace-mark-left-spare-taken.txt', 'dm-4')?.replacement, true)
    assert.equal(md127('mdstat-replace-mark-left-spare-taken.txt').sync?.action, 'recovery')
    assert.equal(member('mdstat-replace-mark-cleared-spare-stays.txt', 'dm-5')?.spare, true)
    assert.equal(md127('mdstat-replace-mark-cleared-spare-stays.txt').sync, null)
  })
})

describe('cr5.rp: parseMdMemberState (a member\'s sysfs state, captured)', () => {
  const words = (text: string) => {
    const read = parseMdMemberState(text)
    assert.equal(read.code, 'ok', text)
    // eslint-disable-next-line e18e/prefer-array-to-sorted -- toSorted() is ES2023; this package targets ES2022 (no such lib member)
    return read.code === 'ok' ? [...read.words].sort() : []
  }

  it('reads the outgoing member\'s mark, and its absence after the clear', () => {
    assert.deepEqual(words(capturedState('A', 'replace running', 'dm-0')), ['in_sync', 'want_replacement'])
    assert.deepEqual(words(capturedState('A', 'incoming removed', 'dm-0')), ['in_sync', 'want_replacement'], 'the mark outlives the removed incoming')
    assert.deepEqual(words(capturedState('E', 'after the clear', 'dm-0')), ['in_sync'])
  })

  it('reads the incoming member in every captured shape', () => {
    assert.deepEqual(words(capturedState('A', 'replace running', 'dm-3')), ['replacement', 'spare'])
    assert.deepEqual(words(capturedState('A', 'incoming failed (mdadm --fail), +3 s', 'dm-3')), ['faulty', 'replacement'])
    assert.deepEqual(words(capturedState('B', 'incoming I/O dead, +6 s', 'dm-3')), ['faulty', 'replacement'])
    assert.deepEqual(words(capturedState('C', 'rebuild onto n running', 'dm-3')), ['spare'])
    assert.deepEqual(words(capturedState('C', 'n I/O dead, +6 s', 'dm-3')), ['faulty', 'write_error'])
    assert.deepEqual(words(capturedState('D', 'incoming I/O dead, +6 s', 'dm-2')), ['faulty', 'replacement', 'write_error'])
  })

  it('reads case H to J: the landed incoming in sync, the spare md finished onto, the hot-unplug\'s outgoing still marked', () => {
    assert.deepEqual(words(capturedState('H', 'landed', 'dm-3')), ['in_sync'])
    assert.deepEqual(words(capturedState('H', 'landed', 'dm-0')), ['faulty'])
    assert.deepEqual(words(capturedState('F', 'n I/O dead, +6 s', 'dm-4')), ['replacement', 'spare'])
    assert.deepEqual(words(capturedState('F', 'after the clear attempt', 'dm-0')), ['in_sync'], 'the clear takes the word away while md copies onto the spare')
    assert.deepEqual(words(capturedState('I', 'md finished onto the spare by itself', 'dm-4')), ['in_sync'])
    assert.deepEqual(words(capturedState('I', 'md finished onto the spare by itself', 'dm-3')), ['faulty', 'replacement'])
    assert.deepEqual(words(capturedState('J', 'incoming hot-unplugged, +6 s', 'sdb1')), ['in_sync', 'want_replacement'])
  })

  it('a word the kernel may add is kept apart, never read as one it knows; an empty read is not a state', () => {
    const read = parseMdMemberState('in_sync,some_future_word\n')
    assert.equal(read.code, 'ok')
    if (read.code === 'ok') {
      assert.deepEqual([...read.words], ['in_sync'])
      assert.deepEqual(read.unknown, ['some_future_word'])
    }
    assert.equal(parseMdMemberState('\n').code, 'empty')
    assert.equal(parseMdMemberState('want_replacementx').code, 'ok')
    const near = parseMdMemberState('want_replacementx')
    assert.ok(near.code === 'ok' && !near.words.has('want_replacement'))
  })

  it('names the attribute and the clear word the capture used (case E: echo -want_replacement > dev-dm-0/state)', () => {
    assert.equal(mdMemberStateAttr('dm-0'), 'dev-dm-0/state')
    assert.equal(MD_CLEAR_WANT_REPLACEMENT, '-want_replacement')
    assert.ok(fixture('md-member-state-replace.txt').includes(`--- clear by hand: echo ${MD_CLEAR_WANT_REPLACEMENT} > ${mdMemberStateAttr('dm-0')}: rc=0`))
  })
})
