import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { bandLostAdvisory } from '../ahr-band-lost.js'
import { diskLsblkArgs, executeReadd } from '../ahr-expand-exec.js'
import { bandLostRefusal } from '../ahr-guard.js'
import { buildAhrWarnings, readAhrPools } from '../ahr-topology.js'
import { healthyExecutor, loadFixture } from './ahr-test-support.js'

/**
 * cr5 C1 — a band that cannot rebuild a member is FAILED, and nothing adds a
 * disk to it. Ground truth 2026-11-28 (stunt node, kernel 7.0, mdadm 4.4):
 * `mdadm --re-add` to an array the kernel calls `broken` EXITS 0, md starts a
 * recovery it has no sources for and records the stripes it cannot rebuild as
 * bad blocks on the re-added members; the data stays unreadable after a forced
 * reassembly. Before this the band read `degraded — replace the failed disk
 * before a second failure`, and the Re-add reported a differential success.
 */

/** mdstat-clean with band 1 (md127) replaced by `header` + `status`. */
function mdstatWithBand1(header: string, status: string): string {
  const text = loadFixture('mdstat-clean.txt').replace(/md127 : active raid5 [^\n]*\n[^\n]*\n/, `md127 : ${header}\n      2089984 blocks super 1.2 level 5, 512k chunk, algorithm 2 ${status}\n`)
  assert.ok(text.includes(header), 'the fixture carries md127 as a raid5 band')
  return text
}

describe('a band past its redundancy reads FAILED (cr5 C1)', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-band-failed-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  for (const [label, header, status] of [
    ['the kernel says broken', 'broken raid5 sdd1[3](F) sdb1[0]', '[3/1] [U__]'],
    ['broken, after both members were re-added and every slot reads U', 'broken raid5 sdd1[3] sdc1[1] sdb1[0]', '[3/3] [UUU]'],
    ['still "active", two of three members faulty', 'active raid5 sdd1[3](F) sdc1[1](F) sdb1[0]', '[3/1] [U__]'],
  ] as const) {
    it(`${label}: the band is failed, the pool is failed, the card is critical and says not to add a disk`, async () => {
      const pools = await readAhrPools(healthyExecutor({ mdstat: mdstatWithBand1(header, status) }), join(dir, 'none.conf'))
      const pool = pools.find(p => p.arrays.some(a => a.band === 1))
      assert.ok(pool, 'the pool is still listed')
      assert.equal(pool.arrays.find(a => a.band === 1)?.state, 'failed')
      assert.equal(pool.state, 'failed')
      assert.ok(pool.advisories.some(a => a.includes(`array ${pool.name}-r1 has FAILED`)), pool.advisories.join(' | '))
      assert.ok(!pool.advisories.some(a => a.includes('before a second failure')), 'never the single-failure advice')
      const cards = buildAhrWarnings(pools).filter(w => w.message.includes(pool.name))
      assert.equal(cards.length, 1)
      assert.equal(cards[0].level, 'critical')
      assert.match(cards[0].message, /has a FAILED array/)
      assert.match(cards[0].message, /Do not re-add, replace or add a disk/)
      assert.ok(!cards[0].message.includes('LVM/filesystem layer is missing'), 'never the missing-LVM sentence: the volume is there')
    })
  }

  it('one member down is still degraded, with the single-failure advice', async () => {
    const pools = await readAhrPools(healthyExecutor({ mdstat: mdstatWithBand1('active raid5 sdd1[3] sdc1[1](F) sdb1[0]', '[3/2] [U_U]') }), join(dir, 'none.conf'))
    const pool = pools.find(p => p.arrays.some(a => a.band === 1))
    assert.equal(pool?.arrays.find(a => a.band === 1)?.state, 'degraded')
    assert.equal(pool?.state, 'degraded')
  })

  it('the refusal every disk-adding verb answers names the array and the evidence, and points at the advisory', () => {
    const pool = { name: 'tank', arrays: [{ band: 1, state: 'clean' }, { band: 2, state: 'failed', raidDevices: 3, activeDevices: 1 }] }
    assert.deepEqual(bandLostRefusal(pool as never, 're-add a disk'), {
      status: 409,
      code: 'CONFLICT',
      message: 'Cannot re-add a disk: array tank-r2 has lost more members than it can rebuild from (1 of 3 in sync). A disk added to it now is not rebuilt: md records the data it cannot rebuild as unreadable. Nothing was changed. The pool\'s advisory in the Hybrid RAID view says what can be done.',
    })
    assert.equal(bandLostRefusal({ name: 'tank', arrays: [{ band: 1, state: 'degraded' }] } as never, 're-add a disk'), null)
  })

  it('every slot reading in sync on a broken array: the kernel\'s word is the evidence, never "3 of 3 in sync" (review finding 4)', () => {
    const pool = { name: 'tank', arrays: [{ band: 1, state: 'failed', raidDevices: 3, activeDevices: 3 }] }
    const message = bandLostRefusal(pool as never, 're-add a disk')?.message ?? ''
    assert.match(message, /\(the kernel marks it broken\)/)
    assert.ok(!message.includes('3 of 3'))
  })

  it('the advisory gives the hand recovery with the stack around the array (review 1 finding 7)', () => {
    assert.equal(
      bandLostAdvisory('tank', 1, { activeDevices: 1, raidDevices: 3 }, false),
      'array tank-r1 has FAILED: it has lost more members than it can run on (1 of 3 in sync), and the data on it cannot be read. Do not re-add, replace or add a disk: one added now is not rebuilt. To recover it by hand, and only if no disk was added or re-added to the array since it failed (\'mdadm --examine-badblocks\' lists nothing on any member): take the pool offline (stop what uses it, unmount it, \'vgchange -an tank\'), stop the array, and start it again with \'mdadm --assemble --force\' from just enough members for it to run, taking those whose \'mdadm --examine\' shows the highest event counts and leaving out the rest (the ones lost first); then \'vgchange -ay tank\', mount the pool, and Re-add what was left out. What was written after the array failed may be lost',
    )
  })

  it('once a member was added after the failure the advisory never offers the reassembly and never selects by event count (review 2 finding A)', () => {
    for (const counts of [{ activeDevices: 1, raidDevices: 3 }, { activeDevices: 3, raidDevices: 3 }]) {
      const added = bandLostAdvisory('tank', 1, counts, true)
      assert.match(added, /^array tank-r1 has FAILED \(/)
      assert.match(added, /a member was being rebuilt on it when it failed, was added to it since, or is listed on it as a spare/)
      assert.match(added, /do not pick members by their event count/)
      assert.ok(!added.includes('--assemble'), 'the captures refute that remedy once a member was added')
    }
  })

  // The captured mid-state (case J): the stale member re-added to the broken
  // array, a recovery running with no sources, the slots still [3/1].
  for (const [label, header, status, sync] of [
    ['a recovery running on a broken band', 'broken raid5 sdc1[1] sdb1[0]', '[3/1] [U__]', '      [>....................]  recovery =  3.8% (10464/262144) finish=1.2min speed=3488K/sec\n'],
    ['every member added back', 'broken raid5 sdd1[3] sdc1[1] sdb1[0]', '[3/3] [UUU]', ''],
  ] as const) {
    it(`${label}: the pool's advisory is the member-added one`, async () => {
      const mdstat = mdstatWithBand1(header, status).replace(`${status}\n`, `${status}\n${sync}`)
      const pools = await readAhrPools(healthyExecutor({ mdstat }), join(dir, 'none.conf'))
      const pool = pools.find(p => p.arrays.some(a => a.band === 1))
      assert.equal(pool?.state, 'failed')
      const advisory = pool?.advisories.find(a => a.includes('has FAILED')) ?? ''
      assert.match(advisory, /a member was being rebuilt on it when it failed, was added to it since, or is listed on it as a spare/)
      assert.ok(!advisory.includes('--assemble'))
    })
  }

  it('nothing added yet (the captured first state): the advisory carries the recovery', async () => {
    const pools = await readAhrPools(healthyExecutor({ mdstat: mdstatWithBand1('broken raid5 sdd1[3](F) sdb1[0]', '[3/1] [U__]') }), join(dir, 'none.conf'))
    const advisory = pools.flatMap(p => p.advisories).find(a => a.includes('has FAILED')) ?? ''
    assert.match(advisory, /mdadm --assemble --force/)
  })
})

describe('Re-add never acts on a band that cannot rebuild a member (cr5 C1)', () => {
  const GIB = 1024 ** 3
  const R1 = 'aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa'
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-readd-failed-'))
    await writeFile(join(dir, 'mdadm.conf'), `ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${R1}\n`)
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** The returned disk X holds slot 0's slice; `mdstat` is the array as the node reads it. */
  function executorFor(mdstat: string): MockExecutor {
    const ex = new MockExecutor()
    const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 })
    ex.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: ok(mdstat) })
    ex.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: ok(['MD_LEVEL=raid5', 'MD_DEVICES=3', `MD_UUID=${R1}`, 'MD_DEVNAME=tank-r1', 'MD_NAME=h:tank-r1', ''].join('\n')) })
    ex.addFixture({ command: '/usr/sbin/mdadm', args: ['--examine', '--export', '/dev/disk/by-id/ata-TANK_X-part1'], result: ok([`MD_UUID=${R1}`, ''].join('\n')) })
    ex.addFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs('/dev/disk/by-id/ata-TANK_X'), result: ok(JSON.stringify({ blockdevices: [{ name: 'sdq', type: 'disk', size: 2 * GIB, children: [{ name: 'sdq1', type: 'part', size: 2 * GIB - 1, partlabel: 'tank-d1-b1' }] }] })) })
    // What the NODE answers (captured): the re-add to a broken array exits 0.
    for (const c of ['/usr/sbin/mdadm', '/usr/bin/perl', '/usr/bin/realpath'])
      ex.addFixture({ command: c, result: ok('') })
    return ex
  }

  /** Every md command that is not a read. */
  function mdActs(ex: MockExecutor): string[] {
    return ex.calls.filter(c => c.command === '/usr/sbin/mdadm' && !['--detail', '--examine'].includes(c.args[0])).map(c => c.args.join(' '))
  }

  for (const [label, mdstat] of [
    ['the kernel says broken (captured)', 'Personalities : [raid5]\nmd127 : broken raid5 sds1[2] sdq1[0](F)\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/1] [__U]\n\nunused devices: <none>\n'],
    ['two of three members faulty', 'Personalities : [raid5]\nmd127 : active raid5 sds1[2] sdr1[1](F) sdq1[0](F)\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/1] [__U]\n\nunused devices: <none>\n'],
  ] as const) {
    it(`${label}: the job fails before its first md act`, async () => {
      const ex = executorFor(mdstat)
      await assert.rejects(
        executeReadd(ex, { pool: { name: 'tank', arrays: [], disks: [] } as never, diskId: 'ata-TANK_X' }, () => {}, { pollIntervalMs: 1, log: () => {}, mdadmConfPath: join(dir, 'mdadm.conf') }),
        /Cannot re-add a disk: array tank-r1 has lost more members than it can rebuild from \(1 of 3 in sync\)/,
      )
      assert.deepEqual(mdActs(ex), [], 'no --remove, no --re-add, no --zero-superblock, no --add')
    })
  }
})

/**
 * Review finding 1: a band that fails WHILE the job waits on it. The Re-add
 * onto a degraded RAID5 is allowed; after the `--re-add` the band reads
 * `broken` — with the captured frozen recovery line (the wait looped for ever)
 * or with none and every slot `U` (the job reported "Redundancy is restored").
 */
describe('a band that fails while a job waits on it ends the job with the band-lost sentence (cr5 C1)', () => {
  const GIB = 1024 ** 3
  const R1 = 'aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa'
  const DEGRADED = 'Personalities : [raid5]\nmd127 : active raid5 sds1[2] sdr1[1] sdq1[0](F)\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/2] [_UU]\n\nunused devices: <none>\n'
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-readd-wait-'))
    await writeFile(join(dir, 'mdadm.conf'), `ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${R1}\n`)
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** mdstat reads DEGRADED until the `--re-add` ran, then `after`; a wait that never ends is cut at 300 polls. */
  class FlipExecutor extends MockExecutor {
    private readded = false
    private polls = 0
    constructor(private readonly after: string) {
      super()
    }

    override async exec(command: string, args: string[], opts?: Parameters<MockExecutor['exec']>[2]) {
      if (command === '/usr/sbin/mdadm' && args[1] === '--re-add')
        this.readded = true
      if (command === '/usr/bin/cat' && this.readded) {
        this.calls.push({ command, args })
        if (++this.polls > 300)
          throw new Error('TEST: still waiting after 300 mdstat polls on a broken band')
        return { stdout: this.after, stderr: '', exitCode: 0 }
      }
      return super.exec(command, args, opts)
    }
  }

  for (const [label, after, evidence] of [
    ['the captured frozen recovery line', 'Personalities : [raid5]\nmd127 : broken raid5 sdq1[0] sds1[2] sdr1[1](F)\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/1] [__U]\n      [===================>.]  recovery = 99.8% (262144/262144) finish=0.0min speed=0K/sec\n      bitmap: 0/1 pages [0KB], 65536KB chunk\n\nunused devices: <none>\n', '1 of 3 in sync'],
    ['no sync line and every slot U', 'Personalities : [raid5]\nmd127 : broken raid5 sdq1[0] sds1[2] sdr1[1]\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]\n      bitmap: 1/1 pages [4KB], 65536KB chunk\n\nunused devices: <none>\n', 'the kernel marks it broken'],
  ] as const) {
    it(`${label}: the job fails, and never notifies that redundancy is restored`, async () => {
      const ex = new FlipExecutor(after)
      const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 })
      ex.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: ok(DEGRADED) })
      ex.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: ok(['MD_LEVEL=raid5', 'MD_DEVICES=3', `MD_UUID=${R1}`, 'MD_DEVNAME=tank-r1', 'MD_NAME=h:tank-r1', ''].join('\n')) })
      ex.addFixture({ command: '/usr/sbin/mdadm', args: ['--examine', '--export', '/dev/disk/by-id/ata-TANK_X-part1'], result: ok([`MD_UUID=${R1}`, ''].join('\n')) })
      ex.addFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs('/dev/disk/by-id/ata-TANK_X'), result: ok(JSON.stringify({ blockdevices: [{ name: 'sdq', type: 'disk', size: 2 * GIB, children: [{ name: 'sdq1', type: 'part', size: 2 * GIB - 1, partlabel: 'tank-d1-b1' }] }] })) })
      for (const c of ['/usr/sbin/mdadm', '/usr/bin/perl', '/usr/bin/realpath'])
        ex.addFixture({ command: c, result: ok('') })
      await assert.rejects(
        executeReadd(ex, { pool: { name: 'tank', arrays: [], disks: [] } as never, diskId: 'ata-TANK_X' }, () => {}, { pollIntervalMs: 1, log: () => {}, mdadmConfPath: join(dir, 'mdadm.conf') }),
        (err: Error) => {
          assert.equal(err.message, `array tank-r1 lost more members than it can rebuild from while ANAS waited on it (${evidence}). The operation did not finish and redundancy is NOT restored; nothing more was added to the array. The pool's advisory in the Hybrid RAID view says what can be done.`)
          return true
        },
      )
      const notices = ex.calls.filter(c => c.command === '/usr/bin/perl').map(c => c.args.join(' '))
      assert.ok(!notices.some(n => n.includes('Redundancy is restored')), notices.join(' || '))
    })
  }
})
