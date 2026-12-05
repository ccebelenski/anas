import type { AhrCapacity, AhrExpansionIntent, AhrPool } from '@anas/shared'
import type { MdAttrs, ReplaceWaitEnd } from '../ahr-expand-exec.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { MDSTAT_CAT_ARGS, parseMdstat } from '../../parsers/mdstat.js'
import { clearReplaceLeftovers, diskLsblkArgs, executeReplace, projectExistingBands, REPLACE_START_POLLS, replaceBandState, waitForReplaceDone } from '../ahr-expand-exec.js'
import { readIntent, writeIntent } from '../ahr-intent.js'
import { planExpansion } from '../ahr-layout.js'

/**
 * cr5.rp: a Hybrid RAID replace whose incoming disk fails stops and says so.
 *
 * Every md line here is captured (2026-11-30, the stunt node, kernel
 * 7.0.14-pve, mdadm 4.4; fixtures/ahr/mdstat-replace-incoming.PROVENANCE.md,
 * cases A to J). The wait tests read the files as captured (`dm-*`, `sd*`
 * names). The replace-step tests put the captured md127 block on the synthetic
 * pool `tank` of ahr-expand-exec.test.ts by renaming its devices only: the
 * captured outgoing `a` (device 0: dm-0, J's sdb1) is X's slice sdq1, the two
 * other members (dm-1/dm-2, J's sdc1/sdd1) are Y/Z (sdr1/sds1), the incoming `n`
 * (dm-3, J's sde1) is N's slice sdv1, and the band's own hot spare `s` (dm-4) is
 * sdw1. Two shapes are DERIVED from captured lines and say so where they are
 * built: the copy not started yet (the captured running line without its
 * recovery line) and a scrub over a landed band (case H's landed line with the
 * stage-0 check line of mdstat-check.txt under it).
 *
 * md's sysfs state of the outgoing member is modelled as the capture shows it
 * moving: a `--replace` marks it (case A, and a refused one too, case E), and
 * `-want_replacement` clears it (cases E and G).
 */

const GIB = 1024 ** 3
const MIB = 1024 ** 2
const X = 'ata-TANK_X'
const Y = 'ata-TANK_Y'
const Z = 'ata-TANK_Z'
const N = 'ata-TANK_N'
const SIZE_2G = 2 * GIB + 8 * MIB
const SIZE_3G = 3 * GIB + 8 * MIB
const GPT_TAIL = 33 * 512
const B1_INTERIOR = 2 * GIB - MIB
const B1_CLAMPED_2G = SIZE_2G - MIB - GPT_TAIL
const B2_CLAMPED_3G = SIZE_3G - GPT_TAIL - 2 * GIB
const R1_UUID = 'aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa'
const R2_UUID = 'bbbbbbbb:bbbbbbbb:bbbbbbbb:bbbbbbbb'
const LSBLK = '/usr/bin/lsblk'
const MDADM = '/usr/sbin/mdadm'
const SGDISK = '/usr/sbin/sgdisk'
const PERL = '/usr/bin/perl'
const N_PART = `/dev/disk/by-id/${N}-part1`

const FIXTURES = join(import.meta.dirname, '../../fixtures/ahr')
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf-8')

// ---- the captured lines -----------------------------------------------------

const A_RUNNING = fixture('mdstat-replace-running-raid5.txt')
const A_FAILED = fixture('mdstat-replace-incoming-failed-raid5.txt')
const A_REMOVED = fixture('mdstat-replace-incoming-removed-raid5.txt')
const B_FAILED = fixture('mdstat-replace-incoming-io-failed-raid5.txt')
const C_DEGRADED = fixture('mdstat-rebuild-degraded-raid5.txt')
const C_RUNNING = fixture('mdstat-rebuild-running-raid5.txt')
const C_FAILED = fixture('mdstat-rebuild-incoming-failed-raid5.txt')
const D_RUNNING = fixture('mdstat-replace-running-raid1.txt')
const D_FAILED = fixture('mdstat-replace-incoming-failed-raid1.txt')
const F_SPARE_ATTACHED = fixture('mdstat-replace-spare-attached-raid5.txt')
const F_RUNNING = fixture('mdstat-replace-spare-running-raid5.txt')
const F_TAKEN_OVER = fixture('mdstat-replace-spare-taken-over-raid5.txt')
const F_COPYING_AFTER_REMOVE = fixture('mdstat-replace-spare-copying-after-remove-raid5.txt')
const G_STALE_MARK_ADD_TAKEN = fixture('mdstat-replace-stale-mark-add-taken-raid5.txt')
const H_LANDED = fixture('mdstat-replace-landed-raid5.txt')
const H_OUTGOING_REMOVED = fixture('mdstat-replace-landed-outgoing-removed-raid5.txt')
const I_FINISHED_ON_SPARE = fixture('mdstat-replace-spare-finished-raid5.txt')
const I_FINISHED_REMOVED = fixture('mdstat-replace-spare-finished-removed-raid5.txt')
const J_RUNNING = fixture('mdstat-replace-hotunplug-running-raid5.txt')
const J_GONE = fixture('mdstat-replace-hotunplug-gone-raid5.txt')
/** Case K, a real ANAS pool (raid1): the hot-unplugged incoming RETURNED, listed (S)(R), md idle, the outgoing NOT marked. */
const K_RETURNED = fixture('mdstat-replace-returned-raid1.txt')
/** Case K after `--replace <outgoing> --with <that slice>` (rc 0): the copy runs. */
const K_COPYING = fixture('mdstat-replace-returned-copying-raid1.txt')
/** DERIVED: case K's copy landed — K's copying line without its recovery line, the (R) gone from the incoming and an (F) on the outgoing (the landed shape case H captured). */
const K_LANDED = K_COPYING.replace(/^.*recovery =.*\n/m, '').replace('sdd1[2](R) sdc1[1] sdb1[0]', 'sdd1[2] sdc1[1] sdb1[0](F)')
/** The outgoing member's captured state in case K: NOT marked. */
const K_OUTGOING_STATE = fixture('md-member-state-returned.txt').split('\n').find(l => l.startsWith('  md127/dev-sdb1: '))!.replace('  md127/dev-sdb1: ', '')
/** DERIVED: `--replace` issued, md has not started the copy — the captured running line without its recovery line. */
const A_NOT_STARTED = A_RUNNING.replace(/^.*recovery =.*\n/m, '')
/** DERIVED: md idle after the rebuild line, the band still [3/2] — the captured rebuild line without its recovery line. */
const C_IDLE_DEGRADED = C_RUNNING.replace(/^.*recovery =.*\n/m, '')
/** DERIVED: a scrub on the landed band — case H's landed lines with the stage-0 check line (mdstat-check.txt) under them. */
const CHECK_LINE = fixture('mdstat-check.txt').split('\n').find(l => l.includes(' check = '))!
const H_LANDED_CHECKING = H_LANDED.replace(/(\[UUU\]\n)/, `$1${CHECK_LINE}\n`)
/** Case E, the captured refusal of a second `--replace --with` the faulty slice. */
const REPLACE_WITH_FAULTY_STDERR = fixture('mdadm-replace-with-faulty.stderr.txt')
/** Case G, the captured refusal of `--replace --with` a slice md already took as the replacement. */
const REPLACE_WITH_ACTIVE_STDERR = fixture('mdadm-replace-with-active.stderr.txt')

for (const [derived, from] of [[A_NOT_STARTED, A_RUNNING], [C_IDLE_DEGRADED, C_RUNNING], [H_LANDED_CHECKING, H_LANDED], [K_LANDED, K_COPYING]])
  assert.notEqual(derived, from, 'derived')
assert.ok(CHECK_LINE)

const R2_BLOCK = 'md126 : active raid1 sds2[1] sdr2[0]\n      1047552 blocks super 1.2 [2/2] [UU]\n\n'
/** A captured md127 block on tank's devices. */
function onTank(captured: string): string {
  const named = captured
    .replaceAll('dm-0[', 'sdq1[')
    .replaceAll('dm-1[', 'sdr1[')
    .replaceAll('dm-2[', 'sds1[')
    .replaceAll('dm-3[', 'sdv1[')
    .replaceAll('dm-4[', 'sdw1[')
    .replaceAll('sdb1[', 'sdq1[')
    .replaceAll('sdc1[', 'sdr1[')
    .replaceAll('sdd1[', 'sds1[')
    .replaceAll('sde1[', 'sdv1[')
  return `Personalities : [raid1] [raid5]\n${R2_BLOCK}${named}`
}

/** Case K's block on tank's devices: the captured outgoing sdb1 is X's sdq1, sdc1 is Y's sdr1, the incoming sdd1 is N's sdv1. */
function onTankK(captured: string): string {
  const named = captured.replaceAll('sdb1[', 'sdq1[').replaceAll('sdc1[', 'sdr1[').replaceAll('sdd1[', 'sdv1[')
  return `Personalities : [raid1] [raid5]\n${R2_BLOCK}${named}`
}

// ---- the wait, on the captured lines as they are -----------------------------

describe('cr5.rp: waitForReplaceDone ends on what the incoming slice shows', () => {
  async function wait(screens: string[], kernels: { old: string | null, new: string, seen?: boolean }): Promise<{ end: ReplaceWaitEnd, polls: number, progress: string[] }> {
    const executor = new MockExecutor()
    executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], results: screens.map(s => ({ stdout: s, stderr: '', exitCode: 0 })) })
    const progress: string[] = []
    const end = await waitForReplaceDone(executor, {
      poolName: 'gtr',
      label: 'gtr-r1',
      kernelName: 'md127',
      oldPartKernel: kernels.old,
      newPartKernel: kernels.new,
      incomingSeen: kernels.seen ?? true,
      pollIntervalMs: 1,
      updateProgress: m => progress.push(m),
      log: () => {},
    })
    return { end, polls: executor.calls.filter(c => c.command === '/usr/bin/cat').length, progress }
  }

  it('case A, live copy, the incoming failed with mdadm --fail: ends incoming-failed on the first idle poll', async () => {
    const { end, polls } = await wait([A_RUNNING, A_FAILED, A_FAILED], { old: 'dm-0', new: 'dm-3' })
    assert.equal(end.code, 'incoming-failed')
    assert.equal(polls, 2)
  })

  it('case B, live copy, the incoming returned I/O errors: ends incoming-failed on the first idle poll', async () => {
    const { end, polls } = await wait([A_RUNNING, B_FAILED], { old: 'dm-0', new: 'dm-3' })
    assert.equal(end.code, 'incoming-failed')
    assert.equal(polls, 2)
  })

  it('case C, rebuild onto the incoming (the outgoing dead and removed): ends incoming-failed, never swapped', async () => {
    const { end, polls } = await wait([C_RUNNING, C_FAILED, C_FAILED], { old: null, new: 'dm-3' })
    assert.equal(end.code, 'incoming-failed')
    assert.equal(polls, 2)
  })

  it('case D, raid1 live copy: ends incoming-failed on the first idle poll', async () => {
    const { end, polls } = await wait([D_RUNNING, D_FAILED], { old: 'dm-0', new: 'dm-2' })
    assert.equal(end.code, 'incoming-failed')
    assert.equal(polls, 2)
  })

  it('case J, the incoming disk hot-unplugged mid-copy: its slice vanishes, and that ends the wait at once as a failure (incoming-absent), never stalled', async () => {
    const { end, polls } = await wait([J_RUNNING, J_GONE], { old: 'sdb1', new: 'sde1' })
    assert.equal(end.code, 'incoming-absent')
    assert.equal(polls, 2)
  })

  it('case F, the band\'s own hot spare takes over when the incoming dies: ends taken-over, naming the spare, while md still copies', async () => {
    const { end, polls } = await wait([F_RUNNING, F_TAKEN_OVER], { old: 'dm-0', new: 'dm-3' })
    assert.deepEqual(end, { code: 'taken-over', onto: 'dm-4', copying: true })
    assert.equal(polls, 2)
  })

  it('case H, a live replace run to completion (captured): swapped', async () => {
    const { end, polls, progress } = await wait([A_RUNNING, H_LANDED], { old: 'dm-0', new: 'dm-3' })
    assert.equal(end.code, 'swapped')
    assert.equal(polls, 2)
    assert.ok(progress.some(p => p.startsWith('recovery gtr-r1: 2.0%')), progress.join(' | '))
  })

  it('a scrub over the landed band is not the replace\'s copy: swapped, never "check" progress', async () => {
    const { end, progress } = await wait([H_LANDED_CHECKING], { old: 'dm-0', new: 'dm-3' })
    assert.equal(end.code, 'swapped')
    assert.deepEqual(progress, [])
  })

  it('the transient still waits: --replace issued and the copy not started yet, then the copy runs and lands', async () => {
    const { end, polls } = await wait([A_NOT_STARTED, A_NOT_STARTED, A_RUNNING, H_LANDED], { old: 'dm-0', new: 'dm-3' })
    assert.equal(end.code, 'swapped')
    assert.equal(polls, 4)
  })

  it(`the transient is bounded: a copy md never starts ends stalled after ${REPLACE_START_POLLS} idle polls, saying what was seen`, async () => {
    const { end, polls } = await wait([A_NOT_STARTED], { old: 'dm-0', new: 'dm-3' })
    assert.equal(end.code, 'stalled')
    assert.equal(polls, REPLACE_START_POLLS)
    assert.equal(end.code === 'stalled' ? end.seen : '', 'md lists the incoming slice dm-3 as the replacement; md lists the outgoing slice dm-0 as a member; 3 of 3 members in sync; md is idle')
  })

  it('case C: md idle with the incoming listed and the band still 2 of 3 is never swapped (the old wait returned here)', async () => {
    const { end } = await wait([C_IDLE_DEGRADED], { old: null, new: 'dm-3' })
    assert.equal(end.code, 'stalled')
    assert.equal(end.code === 'stalled' ? end.seen : '', 'md lists the incoming slice dm-3 as a member; ANAS found no slice of the outgoing disk; 2 of 3 members in sync; md is idle')
  })

  it('review 2 finding 1: a slice not listed YET after the --add is not "left": it waits with the transient, then the copy runs and lands', async () => {
    const { end, polls } = await wait([A_REMOVED, A_REMOVED, A_RUNNING, H_LANDED], { old: 'dm-0', new: 'dm-3', seen: false })
    assert.equal(end.code, 'swapped')
    assert.equal(polls, 4)
  })

  it('a slice never listed after the --add is bounded like the transient: stalled, never "failed"', async () => {
    const { end, polls } = await wait([A_REMOVED], { old: 'dm-0', new: 'dm-3', seen: false })
    assert.equal(end.code, 'stalled')
    assert.equal(polls, REPLACE_START_POLLS)
  })

  it('case J still ends at once when the slice was seen in the wait and then left, also when the entry had not listed it', async () => {
    const { end, polls } = await wait([J_RUNNING, J_GONE], { old: 'sdb1', new: 'sde1', seen: false })
    assert.equal(end.code, 'incoming-absent')
    assert.equal(polls, 2)
  })

  it('case K: a returned slice listed (S)(R) is said as a spare held as the replacement', async () => {
    const { end } = await wait([K_RETURNED], { old: 'sdb1', new: 'sdd1' })
    assert.equal(end.code === 'stalled' ? end.seen : end.code, 'md lists the incoming slice sdd1 as a spare it holds as the replacement; md lists the outgoing slice sdb1 as a member; 2 of 2 members in sync; md is idle')
  })

  it('replaceBandState on the captured lines', () => {
    const state = (text: string, old: string | null, incoming: string) => replaceBandState(parseMdstat(text)[0], old, incoming)
    assert.equal(state(A_RUNNING, 'dm-0', 'dm-3').code, 'copying')
    assert.equal(state(A_FAILED, 'dm-0', 'dm-3').code, 'incoming-failed')
    assert.equal(state(A_REMOVED, 'dm-0', 'dm-3').code, 'incoming-absent')
    assert.equal(state(C_RUNNING, null, 'dm-3').code, 'copying')
    assert.equal(state(C_FAILED, null, 'dm-3').code, 'incoming-failed')
    assert.equal(state(C_DEGRADED, null, 'dm-3').code, 'incoming-absent')
    assert.equal(state(A_NOT_STARTED, 'dm-0', 'dm-3').code, 'not-started')
    assert.equal(state(H_LANDED, 'dm-0', 'dm-3').code, 'swapped')
    assert.equal(state(H_OUTGOING_REMOVED, 'dm-0', 'dm-3').code, 'swapped')
    assert.equal(state(F_SPARE_ATTACHED, 'dm-0', 'dm-3').code, 'incoming-absent')
    assert.equal(state(F_RUNNING, 'dm-0', 'dm-3').code, 'copying')
    assert.deepEqual(state(F_TAKEN_OVER, 'dm-0', 'dm-3'), { code: 'taken-over', onto: 'dm-4', copying: true })
    assert.deepEqual(state(F_COPYING_AFTER_REMOVE, 'dm-0', 'dm-3'), { code: 'taken-over', onto: 'dm-4', copying: true })
    assert.deepEqual(state(G_STALE_MARK_ADD_TAKEN, 'dm-0', 'dm-3'), { code: 'taken-over', onto: 'dm-4', copying: true })
    assert.equal(state(I_FINISHED_ON_SPARE, 'dm-0', 'dm-3').code, 'done-without-incoming')
    assert.equal(state(I_FINISHED_REMOVED, 'dm-0', 'dm-3').code, 'done-without-incoming')
    assert.equal(state(J_RUNNING, 'sdb1', 'sde1').code, 'copying')
    assert.equal(state(J_GONE, 'sdb1', 'sde1').code, 'incoming-absent')
    assert.equal(state(H_LANDED_CHECKING, 'dm-0', 'dm-3').code, 'swapped')
    assert.equal(state(K_RETURNED, 'sdb1', 'sdd1').code, 'not-started')
    assert.equal(state(K_COPYING, 'sdb1', 'sdd1').code, 'copying')
    // Review 3 finding 3: an outgoing slice that could not be identified is not "gone".
    assert.equal(state(A_REMOVED, null, 'dm-3').code, 'outgoing-unidentified')
    assert.equal(state(A_FAILED, null, 'dm-3').code, 'outgoing-unidentified')
    assert.equal(state(I_FINISHED_ON_SPARE, null, 'dm-3').code, 'done-without-incoming', 'a faulty member that could be the outgoing slice is listed')
    assert.equal(state(C_DEGRADED, null, 'dm-3').code, 'incoming-absent', 'the band is not whole: the rebuild still starts')
  })
})

// ---- the replace step, on tank ----------------------------------------------

function exportFor(name: string, level: string, devices: number, uuid: string): string {
  return [`MD_LEVEL=${level}`, `MD_DEVICES=${devices}`, 'MD_METADATA=1.2', `MD_UUID=${uuid}`, `MD_DEVNAME=${name}`, `MD_NAME=anas-test:${name}`, ''].join('\n')
}

interface PartSpec { name: string, size: number, label: string | null }
function diskJson(kernel: string, size: number, parts: PartSpec[]): string {
  return JSON.stringify({ blockdevices: [{ name: kernel, type: 'disk', size, partlabel: null, children: parts.map(p => ({ name: p.name, type: 'part', size: p.size, partlabel: p.label })) }] })
}

const DISK_PARTS: Record<string, { kernel: string, size: number, parts: PartSpec[] }> = {
  [X]: { kernel: 'sdq', size: SIZE_2G, parts: [{ name: 'sdq1', size: B1_CLAMPED_2G, label: 'tank-d1-b1' }] },
  [Y]: { kernel: 'sdr', size: SIZE_3G, parts: [{ name: 'sdr1', size: B1_INTERIOR, label: 'tank-d2-b1' }, { name: 'sdr2', size: B2_CLAMPED_3G, label: 'tank-d2-b2' }] },
  [Z]: { kernel: 'sds', size: SIZE_3G, parts: [{ name: 'sds1', size: B1_INTERIOR, label: 'tank-d3-b1' }, { name: 'sds2', size: B2_CLAMPED_3G, label: 'tank-d3-b2' }] },
  [N]: { kernel: 'sdv', size: SIZE_2G, parts: [{ name: 'sdv1', size: B1_CLAMPED_2G, label: 'tank-d4-b1' }] },
  'ata-TANK_S': { kernel: 'sdw', size: SIZE_2G, parts: [{ name: 'sdw1', size: B1_CLAMPED_2G, label: 'tank-d5-b1' }] },
}

/**
 * The outgoing member's sysfs state as the capture shows it moving: a
 * `--replace` sets the mark (case A; a refused one too, case E), the write of
 * `-want_replacement` takes it away (cases E, F and G).
 */
class MdSys {
  state: string
  constructor(readonly trace: string[], initial: string, readonly fail: { read?: Error, write?: Error } = {}) {
    this.state = initial
  }

  readonly attrs: MdAttrs = {
    read: async (md, key) => {
      this.trace.push(`read ${md} ${key}`)
      if (this.fail.read)
        throw this.fail.read
      return `${this.state}\n`
    },
    write: async (md, key, value) => {
      this.trace.push(`write ${md} ${key} ${value}`)
      if (this.fail.write)
        throw this.fail.write
      if (value === '-want_replacement')
        this.state = this.state.split(',').filter(w => w !== 'want_replacement').join(',')
    },
  }

  onMdadm(args: string[]): void {
    if (args[1] === '--replace' && !this.state.includes('want_replacement'))
      this.state = `${this.state},want_replacement`
  }
}

/** Every mdadm act, in the order issued, beside the md sysfs reads and writes (one trace). */
class TraceExecutor extends MockExecutor {
  sys: MdSys | null = null
  constructor(readonly trace: string[]) {
    super()
  }

  override async exec(command: string, args: string[], opts?: Parameters<MockExecutor['exec']>[2]) {
    if (command === MDADM && args[0] !== '--detail' && args[0] !== '--examine') {
      this.trace.push(`mdadm ${args.join(' ')}`)
      this.sys?.onMdadm(args)
    }
    if (command === SGDISK)
      this.trace.push(`sgdisk ${args.join(' ')}`)
    return super.exec(command, args, opts)
  }
}

/**
 * tank, with N already partitioned (the partition step is the no-op it is on a
 * resume), md answering `screens` in turn. `nGoneAfter`: N's lsblk answers for
 * that many reads, then the disk is gone (its by-id path no longer resolves).
 */
function world(trace: string[], screens: string[], opts: { xAbsent?: boolean, nGoneAfter?: number, gone?: string[] } = {}): TraceExecutor {
  const conf = join(mkdtempSync(join(tmpdir(), 'anas-rp-pins-')), 'mdadm.conf')
  writeFileSync(conf, `ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${R1_UUID}\nARRAY /dev/md/tank-r2 metadata=1.2 UUID=${R2_UUID}\n`)
  process.env.ANAS_MDADM_CONF = conf
  const executor = new TraceExecutor(trace)
  executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], results: screens.map(s => ({ stdout: s, stderr: '', exitCode: 0 })) })
  executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md127'], result: { stdout: exportFor('tank-r1', 'raid5', 3, R1_UUID), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md126'], result: { stdout: exportFor('tank-r2', 'raid1', 2, R2_UUID), stderr: '', exitCode: 0 } })
  // cr5.pv: every run ends by reading the pool's band PVs: the healthy
  // capture (fixtures/ahr/lvm-pvs.json, `ahr0` renamed `tank`), r1 and r2 in the VG.
  executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: readFileSync(join(import.meta.dirname, '../../fixtures/ahr/lvm-pvs.json'), 'utf8').replaceAll('ahr0', 'tank'), stderr: '', exitCode: 0 } })
  const gone = (id: string) => ({ stdout: '', stderr: `lsblk: /dev/disk/by-id/${id}: not a block device`, exitCode: 32 })
  for (const [id, d] of Object.entries(DISK_PARTS)) {
    const present = { stdout: diskJson(d.kernel, d.size, d.parts), stderr: '', exitCode: 0 }
    if (id === N && opts.nGoneAfter !== undefined)
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${id}`), results: [...(Array.from({ length: opts.nGoneAfter }).fill(present) as (typeof present)[]), gone(id)] })
    else
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${id}`), result: (id === X && opts.xAbsent) || opts.gone?.includes(id) ? gone(id) : present })
  }
  const tree = { blockdevices: Object.values(DISK_PARTS).map(d => ({ name: d.kernel, type: 'disk', size: d.size, children: d.parts.map(p => ({ name: p.name, type: 'part', size: p.size, partlabel: p.label })) })) }
  executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: JSON.stringify(tree), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: MDADM, args: ['--examine', '--export', `/dev/disk/by-id/${X}-part1`], result: { stdout: exportFor('tank-r1', 'raid5', 3, R1_UUID), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: PERL, result: { stdout: '', stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/udevadm', result: { stdout: '', stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/partx', result: { stdout: '', stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/sdv1\n', stderr: '', exitCode: 0 } })
  executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
  executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })
  return executor
}

const CAP: AhrCapacity = { rawBytes: 0, usableBytes: 4 * GIB, usedBytes: 0, freeBytes: 0, redundancyOverheadBytes: 0, unprotectedWastedBytes: 0, pendingBytes: 0 }

/** The band's own hot spare of the F/I tests: disk S, slice sdw1 (the capture's `s`, dm-4). */
const S = 'ata-TANK_S'
const S_DISK: AhrPool['disks'][number] = { id: S, sizeBytes: SIZE_2G, usableBytes: 2 * GIB, model: null, serial: null, role: 'spare', partitions: [] }

function mkPool(disks: AhrPool['disks'] = []): AhrPool {
  const m = (disk: string, part: string) => ({ disk, partition: `/dev/disk/by-id/${disk}-part${part}`, memberState: 'in_sync' as const })
  return {
    name: 'tank',
    ahrType: 'ahr1',
    mountpoint: '/mnt/anas-ahr/tank',
    mounted: true,
    disks,
    subvolLayout: true,
    arrays: [
      { device: '/dev/md/tank-r1', band: 1, level: 'raid5', heightBytes: 2 * GIB, members: [m(X, '1'), m(Y, '1'), m(Z, '1')], state: 'clean' },
      { device: '/dev/md/tank-r2', band: 2, level: 'raid1', heightBytes: GIB, members: [m(Y, '2'), m(Z, '2')], state: 'clean' },
    ],
    vg: { name: 'tank', sizeBytes: 5 * GIB, freeBytes: 0 },
    lv: { name: 'tank-vol', sizeBytes: 5 * GIB },
    capacity: CAP,
    state: 'healthy',
    advisories: [],
  }
}

function plan() {
  return planExpansion({
    poolName: 'tank',
    tier: 'ahr1',
    existingBands: [
      { band: 1, startBytes: 0, endBytes: 2 * GIB, level: 'raid5', members: [X, Y, Z] },
      { band: 2, startBytes: 2 * GIB, endBytes: 3 * GIB, level: 'raid1', members: [Y, Z] },
    ],
    approvedDisks: [{ id: N, usableBytes: SIZE_2G }, { id: Y, usableBytes: SIZE_3G }, { id: Z, usableBytes: SIZE_3G }],
    replaced: { oldDiskId: X, newDiskId: N },
  })
}

const intentFor = (): AhrExpansionIntent => ({ id: randomUUID(), trigger: 'replace-disk', approvedDisks: [N, Y, Z], replacedDisk: X, replacementDisk: N, before: CAP, after: CAP, state: 'running' })

/** The acts that name the outgoing member: only the --replace's own source, ever, on a failure path. */
const actsOnOutgoing = (trace: string[]) => trace.filter(t => t.startsWith('mdadm') && (t.includes('sdq1') || t.includes(X)) && !t.includes('--replace'))
const added = (trace: string[]) => trace.filter(t => t.includes('--add') || t.includes('--replace'))

const IN_SYNC = 'in_sync'
const MARKED = 'in_sync,want_replacement'
const LIVE_FAILED = `the new disk ${N} failed while md was copying tank-r1 onto it, and md stopped the copy. ${X} is still a member of tank-r1; ANAS did not fail, remove or wipe it. tank-r1 has its full redundancy.`
const CLEANED = `ANAS removed the failed slice of ${N} from tank-r1 and cleared md's replacement mark on the slice of ${X}, so md does not take a disk added to tank-r1 later as its replacement.`
const NEXT_COPY = `If ${N} comes back healthy (a loose cable, say), Resume copies tank-r1 onto it again; to use another disk, Abandon this replace and start a new one with that disk.`
const MARK_PATH = '/sys/block/md127/md/dev-sdq1/state'
const MARK_HAZARD = `before you add any disk to tank-r1: while the slice carries the mark, md takes any disk added to tank-r1 as the replacement and then drops ${X} from it.`
/** md took the pool's hot spare (S, listed in the pool topology as `spare`): named by its disk, the hot spare said used up. */
const TAKEN_OVER = `md is copying the slice of ${X} onto ${S} (sdw1) by itself: ${S} (sdw1) was the pool's hot spare in tank-r1, and md took it as the replacement when the new disk ${N} failed or left tank-r1. When the copy finishes, md marks the slice of ${X} faulty and leaves it listed in tank-r1, tank-r1 has its full redundancy on ${S} (sdw1), and the pool has no hot spare left.`
const TAKEN_OVER_NEXT = `ANAS did not touch ${S} (sdw1) or md's replacement mark, and did not fail, remove or wipe ${X}. This replace has nothing left to copy onto ${N} in tank-r1: Abandon it, and attach a new hot spare once md has finished.`
/** md took a slice no disk of the pool carries: named by the kernel, and no hot-spare claim. */
const TAKEN_OVER_UNKNOWN = `md is copying the slice of ${X} onto sdw1 by itself: sdw1 was a spare in tank-r1, and md took it as the replacement when the new disk ${N} failed or left tank-r1. When the copy finishes, md marks the slice of ${X} faulty and leaves it listed in tank-r1 and tank-r1 has its full redundancy on sdw1.`
const TAKEN_OVER_UNKNOWN_NEXT = `ANAS did not touch sdw1 or md's replacement mark, and did not fail, remove or wipe ${X}. This replace has nothing left to copy onto ${N} in tank-r1: Abandon it.`

describe('cr5.rp: executeReplace when the incoming disk fails', () => {
  let dir: string
  let trace: string[]
  let logs: string[]
  let progress: string[]

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-rp-'))
    trace = []
    logs = []
    progress = []
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
    delete process.env.ANAS_MDADM_CONF
  })

  const run = async (executor: TraceExecutor, sys: MdSys, intent = intentFor(), pool = mkPool()) => {
    executor.sys = sys
    await writeIntent('tank', intent, { dir })
    return executeReplace(executor, { pool, intent, plan: plan(), oldDiskId: X, newDiskId: N }, m => progress.push(m), { intentDir: dir, pollIntervalMs: 1, log: l => logs.push(l), mdAttrs: sys.attrs })
  }
  const notices = (executor: MockExecutor) => executor.calls.filter(c => c.command === PERL).map(c => c.args.slice(2).join(' | '))

  it('case A: halted, never cleared or "swapped" or "complete"; the mark read before the --add; the failed slice removed, then the mark cleared, in that order; the outgoing member untouched', async () => {
    // The band before the replace is the captured healthy shape (case A once the failed incoming was removed).
    const executor = world(trace, [onTank(A_REMOVED), onTank(A_RUNNING), onTank(A_FAILED), onTank(A_FAILED)])
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error, `${LIVE_FAILED} ${CLEANED} ${NEXT_COPY}`)
    assert.equal((await readIntent('tank', dir))?.state, 'halted', 'the intent is halted, never cleared')
    assert.deepEqual(trace, [
      'read md127 dev-sdq1/state',
      `mdadm /dev/md127 --add ${N_PART}`,
      `mdadm /dev/md127 --replace /dev/sdq1 --with ${N_PART}`,
      `mdadm /dev/md127 --remove ${N_PART}`,
      'read md127 dev-sdq1/state',
      'write md127 dev-sdq1/state -want_replacement',
    ])
    assert.deepEqual(actsOnOutgoing(trace), [])
    assert.ok(!logs.some(l => l.includes('status=swapped')), logs.join('\n'))
    const said = notices(executor)
    assert.equal(said.length, 1, said.join(' || '))
    assert.match(said[0], /^error \| AHR expansion halted: tank \| /)
    assert.ok(!said.some(n => n.includes('complete')))
  })

  it('case C: the rebuild onto the incoming fails: halted, the band is said to be still degraded, no mark read or written (no outgoing member)', async () => {
    const executor = world(trace, [onTank(C_DEGRADED), onTank(C_RUNNING), onTank(C_FAILED), onTank(C_FAILED)], { xAbsent: true })
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error, `the new disk ${N} failed while md was rebuilding tank-r1 onto it, and md stopped the rebuild. tank-r1 is still degraded (2 of 3 members in sync): it has not regained its redundancy. ANAS removed the failed slice of ${N} from tank-r1. If ${N} comes back healthy (a loose cable, say), Resume rebuilds tank-r1 onto it again; to use another disk, Abandon this replace and start a new one with that disk.`)
    assert.equal((await readIntent('tank', dir))?.state, 'halted')
    assert.deepEqual(trace, [`mdadm /dev/md127 --add ${N_PART}`, `mdadm /dev/md127 --remove ${N_PART}`])
    assert.ok(!logs.some(l => l.includes('status=swapped')))
  })

  it('case J: the incoming disk hot-unplugged mid-copy: halted with the "no longer in" sentence, the mark cleared, nothing to remove', async () => {
    const executor = world(trace, [onTank(A_REMOVED), onTank(J_RUNNING), onTank(J_GONE), onTank(J_GONE)], { nGoneAfter: 2 })
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error, `the slice of the new disk ${N} is no longer in tank-r1 (the disk may have dropped off its bus), and the copy onto it stopped. ${X} is still a member of tank-r1; ANAS did not fail, remove or wipe it. tank-r1 has its full redundancy. ANAS cleared md's replacement mark on the slice of ${X}, so md does not take a disk added to tank-r1 later as its replacement. ${NEXT_COPY}`)
    assert.deepEqual(trace.slice(3), ['read md127 dev-sdq1/state', 'write md127 dev-sdq1/state -want_replacement'])
    assert.equal((await readIntent('tank', dir))?.state, 'halted')
  })

  it('case F: the band\'s own hot spare takes over: halted, saying md copies onto the spare by itself; the failed slice removed; the mark left alone', async () => {
    const executor = world(trace, [onTank(F_SPARE_ATTACHED), onTank(F_RUNNING), onTank(F_TAKEN_OVER), onTank(F_TAKEN_OVER)])
    const outcome = await run(executor, new MdSys(trace, IN_SYNC), intentFor(), mkPool([S_DISK]))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error, `${TAKEN_OVER} ANAS removed the failed slice of ${N} from tank-r1. ${TAKEN_OVER_NEXT}`)
    assert.ok(!outcome.error?.includes('md stopped the copy') && !outcome.error?.includes('Resume copies'))
    assert.deepEqual(trace.slice(3), [`mdadm /dev/md127 --remove ${N_PART}`], 'no mark read or write while md holds the spare as the replacement')
    assert.equal((await readIntent('tank', dir))?.state, 'halted')
  })

  it('a failed slice whose disk is gone is removed by the kernel name mdstat lists; a remove that fails names a command that can run', async () => {
    const executor = world(trace, [onTank(A_REMOVED), onTank(A_RUNNING), onTank(A_FAILED), onTank(A_FAILED)], { nGoneAfter: 2 })
    executor.prependFixture({ command: MDADM, args: ['/dev/md127', '--remove', 'sdv1'], result: { stdout: '', stderr: 'mdadm: hot remove failed for sdv1: Device or resource busy\n', exitCode: 1 } })
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.ok(trace.includes('mdadm /dev/md127 --remove sdv1'), trace.join('\n'))
    assert.ok(!trace.includes(`mdadm /dev/md127 --remove ${N_PART}`))
    assert.equal(outcome.error, `${LIVE_FAILED} ANAS cleared md's replacement mark on the slice of ${X}, so md does not take a disk added to tank-r1 later as its replacement. ANAS could not remove the failed slice of ${N} from tank-r1 (mdadm: hot remove failed for sdv1: Device or resource busy); remove it by hand with 'mdadm /dev/md127 --remove sdv1'. ${NEXT_COPY}`)
  })

  it('a cleanup act that fails says which hand command finishes it: the remove refused, the mark write refused', async () => {
    const executor = world(trace, [onTank(A_REMOVED), onTank(A_RUNNING), onTank(A_FAILED), onTank(A_FAILED)])
    executor.prependFixture({ command: MDADM, args: ['/dev/md127', '--remove', N_PART], result: { stdout: '', stderr: `mdadm: hot remove failed for ${N_PART}: Device or resource busy\n`, exitCode: 1 } })
    const outcome = await run(executor, new MdSys(trace, IN_SYNC, { write: new Error('EBUSY: resource busy or locked, write') }))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error, `${LIVE_FAILED} ANAS could not remove the failed slice of ${N} from tank-r1 (mdadm: hot remove failed for ${N_PART}: Device or resource busy); remove it by hand with 'mdadm /dev/md127 --remove ${N_PART}'. ANAS could not clear md's replacement mark on the slice of ${X} (EBUSY: resource busy or locked, write); clear it by hand with 'echo -want_replacement > ${MARK_PATH}' ${MARK_HAZARD} ${NEXT_COPY}`)
    assert.equal((await readIntent('tank', dir))?.state, 'halted')
    assert.deepEqual(actsOnOutgoing(trace), [])
  })

  it('the mark that cannot be read after the failure is said, with the read and the clear to run', async () => {
    const executor = world(trace, [onTank(A_REMOVED), onTank(A_RUNNING), onTank(A_FAILED), onTank(A_FAILED)])
    const sys = new MdSys(trace, IN_SYNC)
    // The entry read passes; the read after the failure fails.
    const read = sys.attrs.read
    let reads = 0
    sys.attrs.read = async (md, key) => (++reads === 1 ? read(md, key) : Promise.reject(new Error(`ENOENT: no such file or directory, open '${MARK_PATH}'`)))
    const outcome = await run(executor, sys)
    assert.equal(outcome.error, `${LIVE_FAILED} ANAS removed the failed slice of ${N} from tank-r1. ANAS could not read whether the slice of ${X} still carries md's replacement mark (ENOENT: no such file or directory, open '${MARK_PATH}'); read ${MARK_PATH}, and if it lists want_replacement, clear it with 'echo -want_replacement > ${MARK_PATH}' ${MARK_HAZARD} ${NEXT_COPY}`)
    assert.ok(!trace.some(t => t.startsWith('write')))
  })

  it('case E1: a --replace mdadm refuses (the captured refusal) still marks the outgoing member: the mark is cleared before the halt', async () => {
    const executor = world(trace, [onTank(A_REMOVED), onTank(A_FAILED)])
    executor.prependFixture({ command: MDADM, args: ['/dev/md127', '--replace', '/dev/sdq1', '--with', N_PART], result: { stdout: '', stderr: REPLACE_WITH_FAULTY_STDERR, exitCode: 1 } })
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error, `mdadm refused to copy tank-r1 onto ${N}: mdadm: Marked /dev/mapper/gtr-a (device 0 in /dev/md/gtr) for replacement mdadm: /dev/mapper/gtr-n is faulty and cannot be a replacement. ${CLEANED}`)
    assert.deepEqual(trace.slice(3), [`mdadm /dev/md127 --remove ${N_PART}`, 'read md127 dev-sdq1/state', 'write md127 dev-sdq1/state -want_replacement'])
    assert.equal((await readIntent('tank', dir))?.state, 'halted')
  })

  it('case G: a --replace refused because md already copies onto the incoming is not a refusal: the job waits the copy out', async () => {
    const executor = world(trace, [onTank(A_REMOVED), onTank(A_RUNNING), onTank(A_RUNNING), onTank(H_LANDED), onTank(H_LANDED)])
    executor.prependFixture({ command: MDADM, args: ['/dev/md127', '--replace', '/dev/sdq1', '--with', N_PART], result: { stdout: '', stderr: REPLACE_WITH_ACTIVE_STDERR, exitCode: 1 } })
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.ok, true, outcome.error)
    assert.ok(logs.some(l => l.includes('band=1 status=swapped')))
  })

  it('a stall after this run added the slice says so: never "Nothing more was changed"', async () => {
    const executor = world(trace, [onTank(A_REMOVED), onTank(A_NOT_STARTED)])
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.error, `ANAS stopped waiting on tank-r1: md is not copying onto ${N}, and what it shows neither completes the replace nor says that ${N} failed (md lists the incoming slice sdv1 as the replacement; md lists the outgoing slice sdq1 as a member; 3 of 3 members in sync; md is idle). In this run ANAS added the slice of ${N} to tank-r1 and asked md to copy tank-r1 onto ${N}; it changed nothing else. Check 'cat /proc/mdstat' and 'mdadm --detail /dev/md/tank-r1' before you Resume.`)
  })

  it('review 2 finding 1: mdstat not listing the slice yet after the --add is waited out, never "failed"', async () => {
    const executor = world(trace, [onTank(A_REMOVED), onTank(A_REMOVED), onTank(A_RUNNING), onTank(H_LANDED), onTank(H_LANDED)])
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.ok, true, outcome.error)
  })

  it('node item d: a remove mdadm refuses as busy right after the failure is retried once, then said as done', async () => {
    const executor = world(trace, [onTank(A_REMOVED), onTank(A_RUNNING), onTank(A_FAILED), onTank(A_FAILED)])
    executor.prependFixture({ command: MDADM, args: ['/dev/md127', '--remove', N_PART], results: [
      { stdout: '', stderr: `mdadm: hot remove failed for ${N_PART}: Device or resource busy\n`, exitCode: 1 },
      { stdout: '', stderr: '', exitCode: 0 },
    ] })
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.error, `${LIVE_FAILED} ${CLEANED} ${NEXT_COPY}`)
    assert.equal(trace.filter(t => t === `mdadm /dev/md127 --remove ${N_PART}`).length, 2)
  })

  it('fold 2 point 4: a failed slice in the band that is neither the incoming\'s nor the outgoing\'s is named at the band entry, and left', async () => {
    const other = onTank(A_FAILED).replace('sdv1[3](F)', 'sdx1[3](F)')
    assert.notEqual(other, onTank(A_FAILED))
    const executor = world(trace, [other])
    await run(executor, new MdSys(trace, IN_SYNC))
    assert.ok(progress.includes(`tank-r1 also lists the failed slice sdx1, which is not the slice of ${N} or of ${X}; ANAS left it ('mdadm --detail /dev/md/tank-r1' shows it).`), progress.join(' | '))
    assert.ok(!trace.some(t => t.includes('sdx1')), 'never removed')
  })

  it('case F with a slice no disk of the pool carries: named by the kernel, no hot-spare claim', async () => {
    const executor = world(trace, [onTank(F_SPARE_ATTACHED), onTank(F_RUNNING), onTank(F_TAKEN_OVER), onTank(F_TAKEN_OVER)])
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.error, `${TAKEN_OVER_UNKNOWN} ANAS removed the failed slice of ${N} from tank-r1. ${TAKEN_OVER_UNKNOWN_NEXT}`)
  })

  it('review 3 finding 3: a whole band whose outgoing disk cannot be read is never "rebuilt without": it halts saying the slice of X could not be identified, nothing added', async () => {
    const executor = world(trace, [onTank(A_REMOVED)], { xAbsent: true })
    const outcome = await run(executor, new MdSys(trace, IN_SYNC))
    assert.equal(outcome.error, `ANAS could not identify the slice of ${X} in tank-r1: ANAS could not read ${X}. md shows tank-r1 whole (md does not list the incoming slice sdv1; ANAS found no slice of the outgoing disk; 3 of 3 members in sync; md is idle), so the slice of ${X} may still be one of its members. ANAS added nothing to tank-r1 and changed nothing. Check that ${X} is attached and that 'lsblk -o NAME,PARTLABEL /dev/disk/by-id/${X}' lists a partition labelled tank-d<n>-b1, then Resume, or Abandon the replace.`)
    assert.deepEqual(trace, [])
    assert.equal((await readIntent('tank', dir))?.state, 'halted')
  })

  describe('Resume (the operator verb and the boot re-attach both run executeReplace again)', () => {
    it('case K: the returned slice listed (S)(R) with the outgoing not marked: --replace is asked (no --add), the copy runs and lands', async () => {
      const executor = world(trace, [onTankK(K_RETURNED), onTankK(K_COPYING), onTankK(K_LANDED), onTankK(K_LANDED)])
      const outcome = await run(executor, new MdSys(trace, K_OUTGOING_STATE))
      assert.equal(K_OUTGOING_STATE, 'in_sync')
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(trace.slice(0, 2), ['read md127 dev-sdq1/state', `mdadm /dev/md127 --replace /dev/sdq1 --with ${N_PART}`])
      assert.ok(!trace.some(t => t.includes('--add')))
      assert.ok(logs.some(l => l.includes('band=1 status=swapped')))
    })

    it('the copy asked and not started yet (the incoming (R), the outgoing marked): no second --replace; it is waited out', async () => {
      const executor = world(trace, [onTank(A_NOT_STARTED), onTank(A_RUNNING), onTank(H_LANDED), onTank(H_LANDED)])
      const outcome = await run(executor, new MdSys(trace, MARKED))
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(trace.slice(0, 1), ['read md127 dev-sdq1/state'])
      assert.ok(!trace.some(t => t.includes('--add') || t.includes('--replace') || t.startsWith('write')), trace.join('\n'))
    })

    it('review 2 finding 3: the stall lists every act of the run on the band, the entry cleanup\'s too', async () => {
      const executor = world(trace, [onTank(A_FAILED), onTank(A_REMOVED), onTank(A_NOT_STARTED)])
      const outcome = await run(executor, new MdSys(trace, MARKED))
      assert.equal(outcome.error, `ANAS stopped waiting on tank-r1: md is not copying onto ${N}, and what it shows neither completes the replace nor says that ${N} failed (md lists the incoming slice sdv1 as the replacement; md lists the outgoing slice sdq1 as a member; 3 of 3 members in sync; md is idle). In this run ANAS removed the failed slice of ${N} from tank-r1, cleared md's replacement mark on the slice of ${X}, added the slice of ${N} to tank-r1 and asked md to copy tank-r1 onto ${N}; it changed nothing else. Check 'cat /proc/mdstat' and 'mdadm --detail /dev/md/tank-r1' before you Resume.`)
    })

    it('the failed slice still listed (a restart mid-failure): removed and the mark cleared BEFORE the --add, then the copy runs again and completes', async () => {
      const executor = world(trace, [onTank(A_FAILED), onTank(A_REMOVED), onTank(A_RUNNING), onTank(H_LANDED), onTank(H_LANDED)])
      const outcome = await run(executor, new MdSys(trace, MARKED))
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(trace, [
        `mdadm /dev/md127 --remove ${N_PART}`,
        'read md127 dev-sdq1/state',
        'write md127 dev-sdq1/state -want_replacement',
        'read md127 dev-sdq1/state',
        `mdadm /dev/md127 --add ${N_PART}`,
        `mdadm /dev/md127 --replace /dev/sdq1 --with ${N_PART}`,
        // The copy landed (case H): the success path detaches the faulty outgoing member and retires the disk.
        'mdadm /dev/md127 --remove /dev/sdq1',
        `mdadm --zero-superblock /dev/disk/by-id/${X}-part1`,
        `sgdisk --zap-all /dev/disk/by-id/${X}`,
      ])
      assert.ok(logs.some(l => l.includes('band=1 status=swapped')))
      assert.equal(await readIntent('tank', dir), null)
    })

    it('finding 3: a restart between the remove and the clear (the incoming gone, the mark still set): the mark is cleared before the --add, so the copy is the one ANAS asks for', async () => {
      const executor = world(trace, [onTank(A_REMOVED), onTank(A_RUNNING), onTank(H_LANDED), onTank(H_LANDED)])
      const outcome = await run(executor, new MdSys(trace, MARKED))
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(trace.slice(0, 4), [
        'read md127 dev-sdq1/state',
        'write md127 dev-sdq1/state -want_replacement',
        `mdadm /dev/md127 --add ${N_PART}`,
        `mdadm /dev/md127 --replace /dev/sdq1 --with ${N_PART}`,
      ])
    })

    it('a stale mark that cannot be read or cleared before the --add: nothing is added, and the hand command is said', async () => {
      const executor = world(trace, [onTank(A_REMOVED)])
      const outcome = await run(executor, new MdSys(trace, MARKED, { write: new Error('EINVAL: invalid argument, write') }))
      assert.equal(outcome.error, `ANAS added nothing to tank-r1: ANAS could not clear md's replacement mark on the slice of ${X} (EINVAL: invalid argument, write); clear it by hand with 'echo -want_replacement > ${MARK_PATH}' ${MARK_HAZARD}`)
      assert.deepEqual(added(trace), [])
      const unreadable = world([], [onTank(A_REMOVED)])
      const t2: string[] = []
      const out2 = await run(unreadable, new MdSys(t2, MARKED, { read: new Error(`ENOENT: no such file or directory, open '${MARK_PATH}'`) }))
      assert.equal(out2.error, `ANAS added nothing to tank-r1: ANAS could not read whether the slice of ${X} still carries md's replacement mark (ENOENT: no such file or directory, open '${MARK_PATH}'); read ${MARK_PATH}, and if it lists want_replacement, clear it with 'echo -want_replacement > ${MARK_PATH}' ${MARK_HAZARD}`)
      assert.deepEqual(added(t2), [])
    })

    it('md still copying onto the incoming (a restart mid-copy): no second --add or --replace; the copy is waited out', async () => {
      const executor = world(trace, [onTank(A_RUNNING), onTank(A_RUNNING), onTank(H_LANDED), onTank(H_LANDED)])
      const outcome = await run(executor, new MdSys(trace, MARKED))
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(added(trace), [])
      assert.ok(!trace.some(t => t.startsWith('read') || t.startsWith('write')), 'a running copy is never touched')
    })

    it('a leftover that cannot be cleared refuses the band with nothing added', async () => {
      const executor = world(trace, [onTank(A_FAILED), onTank(A_REMOVED)])
      const outcome = await run(executor, new MdSys(trace, MARKED, { write: new Error('EINVAL: invalid argument, write') }))
      assert.equal(outcome.ok, false)
      assert.equal(outcome.error, `tank-r1 still carries what an earlier run of this replace left behind, and ANAS added nothing to it: ANAS removed the failed slice of ${N} from tank-r1. ANAS could not clear md's replacement mark on the slice of ${X} (EINVAL: invalid argument, write); clear it by hand with 'echo -want_replacement > ${MARK_PATH}' ${MARK_HAZARD}`)
      assert.deepEqual(added(trace), [])
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    it('the band already swapped is skipped only when the incoming is in sync, never because the outgoing is gone', async () => {
      // Case C's failed line on a Resume: the outgoing is absent and the
      // incoming is listed — the old check called this "already swapped".
      const executor = world(trace, [onTank(C_FAILED), onTank(C_DEGRADED), onTank(C_RUNNING), onTank(C_FAILED), onTank(C_FAILED)], { xAbsent: true })
      const outcome = await run(executor, new MdSys(trace, IN_SYNC))
      assert.equal(outcome.ok, false)
      assert.ok(!logs.some(l => l.includes('already-swapped') || l.includes('status=swapped')), logs.join('\n'))
      assert.deepEqual(trace, [`mdadm /dev/md127 --remove ${N_PART}`, `mdadm /dev/md127 --add ${N_PART}`, `mdadm /dev/md127 --remove ${N_PART}`])
    })

    it('case F on a Resume (md still copying onto the band\'s spare): nothing is added; the halt says what md is doing', async () => {
      const executor = world(trace, [onTank(F_COPYING_AFTER_REMOVE)])
      const outcome = await run(executor, new MdSys(trace, MARKED))
      // No disk of the pool (as this run read it) carries sdw1: no hot-spare claim (review 2, POSSIBLE 4).
      assert.equal(outcome.error, `${TAKEN_OVER_UNKNOWN} ${TAKEN_OVER_UNKNOWN_NEXT}`)
      assert.deepEqual(trace, [], 'no --add, no --replace, no mark touched')
    })

    it('finding 2, case I on a Resume (md finished onto the spare): nothing is added; the failed slice is removed and the outgoing still listed is named', async () => {
      const executor = world(trace, [onTank(I_FINISHED_ON_SPARE), onTank(I_FINISHED_ON_SPARE)])
      const outcome = await run(executor, new MdSys(trace, IN_SYNC))
      assert.equal(outcome.error, `md has already rebuilt tank-r1 without the new disk ${N}: tank-r1 has its full redundancy. ANAS removed the failed slice of ${N} from tank-r1. tank-r1 still lists the slice of ${X}, as faulty; ANAS leaves it for you to remove ('mdadm --detail /dev/md/tank-r1' shows it). This replace has nothing left to do in tank-r1, and ANAS added nothing to it: Abandon it.`)
      assert.deepEqual(trace, [`mdadm /dev/md127 --remove ${N_PART}`])
      assert.ok(!outcome.error?.includes('Nothing more was changed'))
      const removed = world([], [onTank(I_FINISHED_REMOVED)])
      const t2: string[] = []
      const out2 = await run(removed, new MdSys(t2, IN_SYNC))
      assert.equal(out2.error, `md has already rebuilt tank-r1 without the new disk ${N}: tank-r1 has its full redundancy. This replace has nothing left to do in tank-r1, and ANAS added nothing to it: Abandon it.`)
      assert.deepEqual(t2, [])
    })
  })
})

describe('cr5.rp node item b: a replace copy md is running is not a band member of its own', () => {
  it('projectExistingBands leaves the (R) slice (memberState rebuilding) out, so a Resume during the copy plans no shrink', () => {
    const pool = mkPool()
    pool.disks = [
      { id: X, sizeBytes: SIZE_2G, usableBytes: 2 * GIB, model: null, serial: null, role: 'member', partitions: [{ device: `/dev/disk/by-id/${X}-part1`, band: 1, sizeBytes: B1_CLAMPED_2G }] },
      { id: Y, sizeBytes: SIZE_3G, usableBytes: 3 * GIB, model: null, serial: null, role: 'member', partitions: [{ device: `/dev/disk/by-id/${Y}-part1`, band: 1, sizeBytes: B1_INTERIOR }, { device: `/dev/disk/by-id/${Y}-part2`, band: 2, sizeBytes: B2_CLAMPED_3G }] },
      { id: Z, sizeBytes: SIZE_3G, usableBytes: 3 * GIB, model: null, serial: null, role: 'member', partitions: [{ device: `/dev/disk/by-id/${Z}-part1`, band: 1, sizeBytes: B1_INTERIOR }, { device: `/dev/disk/by-id/${Z}-part2`, band: 2, sizeBytes: B2_CLAMPED_3G }] },
      { id: N, sizeBytes: SIZE_2G, usableBytes: 2 * GIB, model: null, serial: null, role: 'member', partitions: [{ device: `/dev/disk/by-id/${N}-part1`, band: 1, sizeBytes: B1_CLAMPED_2G }] },
    ]
    // The topology's reading of case K's copying line on band 1: N's slice is (R) -> memberState 'rebuilding'.
    pool.arrays[0].members.push({ disk: N, partition: `/dev/disk/by-id/${N}-part1`, memberState: 'rebuilding' })
    const bands = projectExistingBands(pool)
    assert.deepEqual(bands[0].members, [X, Y, Z])
    // The Resume's plan of this replace (the planner the route asks) no longer refuses with "would shrink".
    assert.doesNotThrow(() => planExpansion({
      poolName: 'tank',
      tier: 'ahr1',
      existingBands: bands,
      approvedDisks: [{ id: N, usableBytes: SIZE_2G }, { id: Y, usableBytes: SIZE_3G }, { id: Z, usableBytes: SIZE_3G }],
      replaced: { oldDiskId: X, newDiskId: N },
    }))
  })
})

describe('cr5.rp fold 2 point 4: Abandon re-reads the band and names every failed slice still listed', () => {
  const Z_DISK: AhrPool['disks'][number] = { id: Z, sizeBytes: SIZE_3G, usableBytes: 3 * GIB, model: null, serial: null, role: 'member', partitions: [] }
  /** DERIVED: case A's failed line with Z's slice sds1 also listed faulty; after the incoming's remove, case A's removed line with it. */
  const zFailed = onTank(A_FAILED).replace('sds1[2]', 'sds1[2](F)')
  const zAfter = onTank(A_REMOVED).replace('sds1[2]', 'sds1[2](F)')

  for (const [name, disks, gone, reason] of [
    ['review 3 finding 6/7 (e2): a pool disk whose tree cannot be read', [Z_DISK], [Z], `it could not read every disk of the pool (${Z})`],
    ['review 3 finding 6 (e1): a pool that lists no disks', [], [], 'the pool lists no disks to check it against'],
  ] as const) {
    it(`${name}: the unmatched failed slice is NOT removed; the still-listed warning says why`, async () => {
      const trace: string[] = []
      assert.notEqual(zFailed, onTank(A_FAILED))
      const executor = world(trace, [zFailed, zAfter], { gone: [...gone] })
      const sys = new MdSys(trace, MARKED)
      executor.sys = sys
      const result = await clearReplaceLeftovers(executor, { pool: mkPool([...disks]), oldDiskId: X, newDiskId: N }, { mdAttrs: sys.attrs, settleMs: 1 })
      assert.deepEqual(result, {
        code: 'abandonable',
        said: [CLEANED],
        warnings: [`tank-r1 still lists the failed slice sds1; ANAS did not remove it, because ${reason}, and 'mdadm --detail /dev/md/tank-r1' shows it.`],
      })
      assert.ok(!trace.some(t => t.includes('--remove sds1')), trace.join('\n'))
    })
  }

  afterEach(() => {
    delete process.env.ANAS_MDADM_CONF
  })

  it('a failed slice another disk of the pool carries is left, and named by that disk', async () => {
    const trace: string[] = []
    // DERIVED: case A's failed line with the band's spare (S's sdw1) also listed faulty.
    const both = onTank(A_FAILED).replace('sdv1[3](F)', 'sdv1[3](F) sdw1[4](F)')
    const after = onTank(A_REMOVED).replace('sds1[2]', 'sdw1[4](F) sds1[2]')
    assert.notEqual(both, onTank(A_FAILED))
    const executor = world(trace, [both, after])
    const sys = new MdSys(trace, MARKED)
    executor.sys = sys
    const result = await clearReplaceLeftovers(executor, { pool: mkPool([S_DISK]), oldDiskId: X, newDiskId: N }, { mdAttrs: sys.attrs, settleMs: 1 })
    assert.deepEqual(result, {
      code: 'abandonable',
      said: [CLEANED],
      warnings: [`tank-r1 still lists the failed slice sdw1 of ${S}; ANAS did not remove it, and 'mdadm --detail /dev/md/tank-r1' shows it.`],
    })
    assert.ok(!trace.some(t => t.includes('sdw1')), 'the other disk\'s slice is never removed')
  })
})
