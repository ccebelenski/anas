import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { diskLsblkArgs, executeReadd, REPLACE_START_POLLS } from '../ahr-expand-exec.js'
import { loadFixture } from './ahr-test-support.js'

/**
 * cr5.ra: a Re-add whose slice fails during the rebuild stops and says so.
 * Before this, md going idle ended the band's wait and the job reported
 * "Redundancy is restored" whatever md showed (probe 2026-12-04: Q3, Q4 and
 * Q5 all completed). The screens are the node capture of 2026-12-04
 * (`mdstat-readd.PROVENANCE.md`); band 2 is band 1 renamed.
 */
describe('cr5.ra: the Re-add reads each band after the rebuild, and stops on one md does not hold whole', () => {
  const GIB = 1024 ** 3
  const R1 = 'aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa'
  const R2 = 'bbbbbbbb:bbbbbbbb:bbbbbbbb:bbbbbbbb'
  const X = 'ata-TANK_X'
  const NEXT = 'Check the disk (the node\'s Disks view shows its SMART data), then Re-add it again, or Replace it.'
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-readd-outcome-'))
    await writeFile(join(dir, 'mdadm.conf'), `ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${R1}\nARRAY /dev/md/tank-r2 metadata=1.2 UUID=${R2}\n`)
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** The captured block of band 1 renamed to band 2 (`md126`, the `2` partitions). */
  const band2 = (block: string) => block.replace('md127', 'md126').replace(/sd([qrs])1\[/g, 'sd$12[')
  /** /proc/mdstat with band 1 as `r1` and, when given, band 2 as `r2` (fixture names without the prefix). */
  const screen = (r1: string, r2?: string) => `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear] \n${loadFixture(`mdstat-readd-${r1}-raid5.txt`)}${r2 === undefined ? '' : `\n${band2(loadFixture(`mdstat-readd-${r2}-raid5.txt`))}`}\nunused devices: <none>\n`

  /** Run the Re-add of X: mdstat reads `before`, then each of `after` in turn (the last repeats; null = the read fails). */
  async function readd(after: (string | null)[], opts: { bands?: 1 | 2, readdExit?: number } = {}) {
    const two = opts.bands === 2
    const ex = new MockExecutor()
    const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 })
    const before = screen('gone', two ? 'gone' : undefined)
    ex.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], results: [before, ...after].map(s => s === null ? { stdout: '', stderr: 'cat: /proc/mdstat: Input/output error', exitCode: 1 } : ok(s)) })
    for (const [md, uuid, name] of [['md127', R1, 'tank-r1'], ['md126', R2, 'tank-r2']])
      ex.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', `/dev/${md}`], result: ok(['MD_LEVEL=raid5', 'MD_DEVICES=3', `MD_UUID=${uuid}`, `MD_DEVNAME=${name}`, `MD_NAME=h:${name}`, ''].join('\n')) })
    for (const [part, uuid] of [['1', R1], ['2', R2]])
      ex.addFixture({ command: '/usr/sbin/mdadm', args: ['--examine', '--export', `/dev/disk/by-id/${X}-part${part}`], result: ok(`MD_UUID=${uuid}\n`) })
    const parts = [{ name: 'sdq1', type: 'part', size: GIB, partlabel: 'tank-d1-b1' }, ...(two ? [{ name: 'sdq2', type: 'part', size: GIB, partlabel: 'tank-d1-b2' }] : [])]
    ex.addFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs(`/dev/disk/by-id/${X}`), result: ok(JSON.stringify({ blockdevices: [{ name: 'sdq', type: 'disk', size: 2 * GIB, children: parts }] })) })
    if (opts.readdExit)
      ex.addFixture({ command: '/usr/sbin/mdadm', args: ['/dev/md127', '--re-add', `/dev/disk/by-id/${X}-part1`], result: { stdout: '', stderr: 'mdadm: --re-add for /dev/disk/by-id/ata-TANK_X-part1 to /dev/md127 is not possible', exitCode: opts.readdExit } })
    for (const c of ['/usr/sbin/mdadm', '/usr/bin/perl', '/usr/bin/realpath'])
      ex.addFixture({ command: c, result: ok('') })
    let err: Error | null = null
    let bands: unknown = null
    try {
      bands = (await executeReadd(ex, { pool: { name: 'tank', arrays: [], disks: [] } as never, diskId: X }, () => {}, { pollIntervalMs: 1, log: () => {}, mdadmConfPath: join(dir, 'mdadm.conf') })).bands
    }
    catch (e) {
      err = e as Error
    }
    return {
      err,
      bands,
      notices: ex.calls.filter(c => c.command === '/usr/bin/perl').map(c => `${c.args[2]} | ${c.args[4]}`),
      acts: ex.calls.filter(c => c.command === '/usr/sbin/mdadm' && !['--detail', '--examine'].includes(c.args[0])).map(c => c.args.join(' ')),
      polls: ex.calls.filter(c => c.command === '/usr/bin/cat').length,
    }
  }

  it('Q3, differential: the re-added slice fails during the catch-up: the job fails at the band, says md lists it faulty, and nothing announces redundancy', async () => {
    const r = await readd([screen('spare'), screen('failed')])
    assert.equal(r.err?.message, `ANAS stopped the re-add of ${X} at tank-r1: md lists the re-added slice sdq1 as faulty; 2 of 3 members in sync; md is idle, so tank-r1 is still short of a member. No band rejoined in this run. ${NEXT}`)
    assert.deepEqual(r.notices, [], 'no notice: no "redundancy restored", no "disk failed during reshape"')
  })

  it('Q4, full rebuild (md refused the --re-add): the slice fails during the rebuild: the same stop', async () => {
    const r = await readd([screen('recovering'), screen('failed')], { readdExit: 1 })
    assert.ok(r.acts.includes(`--zero-superblock /dev/disk/by-id/${X}-part1`) && r.acts.includes(`/dev/md127 --add /dev/disk/by-id/${X}-part1`), r.acts.join(' | '))
    assert.match(r.err?.message ?? '', /at tank-r1: md lists the re-added slice sdq1 as faulty; 2 of 3 members in sync; md is idle, so tank-r1 is still short of a member\./)
    assert.deepEqual(r.notices, [])
  })

  it('Q5: the slice is gone from the band when the rebuild ends: md does not list it', async () => {
    const r = await readd([screen('recovering'), screen('gone')])
    assert.match(r.err?.message ?? '', /at tank-r1: md does not list the re-added slice sdq1; 2 of 3 members in sync; md is idle, so tank-r1 is still short of a member\./)
    assert.deepEqual(r.notices, [])
  })

  it('Q2 for good: md keeps the slice as a spare and never rebuilds: the wait gives md its start polls, then the job stops and says so', async () => {
    const r = await readd([screen('spare')])
    assert.match(r.err?.message ?? '', /at tank-r1: md lists the re-added slice sdq1 as a spare; 2 of 3 members in sync; md is idle, so tank-r1 is still short of a member\./)
    assert.ok(r.polls >= 1 + REPLACE_START_POLLS, `waited ${r.polls} reads`)
  })

  it('Q2 as the transient it was on the node: spare with no progress line, then the recovery, then whole: rejoined, and the notice says what md showed', async () => {
    const r = await readd([screen('spare'), screen('recovering'), screen('rejoined')])
    assert.equal(r.err, null)
    assert.deepEqual(r.bands, [{ band: 1, mode: 'differential' }])
    assert.deepEqual(r.notices, [`info | Disk ${X} rejoined pool 'tank': band 1 (differential catch-up). When each band's rebuild ended, md listed every member of that band in sync.`])
  })

  it('point 4: ANOTHER member fails during the rebuild: the sentence says md lists the re-added slice as a member, and the band short, never that the slice failed', async () => {
    const r = await readd([screen('recovering'), screen('other-failed')])
    assert.match(r.err?.message ?? '', /at tank-r1: md lists the re-added slice sdq1 as a member; 2 of 3 members in sync; md is idle, so tank-r1 is still short of a member\./)
    assert.ok(!(r.err?.message ?? '').includes('sdq1 as faulty'))
    assert.ok((r.err?.message ?? '').endsWith('md took this disk back, and tank-r1 is short of another member: the Hybrid RAID view shows which disk, and what to do about it.'), r.err?.message)
    assert.deepEqual(r.notices, [])
  })

  it('the band cannot be read after the wait: its own sentence, which says neither "restored" nor "failed"', async () => {
    const r = await readd([screen('failed'), null])
    const m = r.err?.message ?? ''
    assert.equal(m, `ANAS stopped the re-add of ${X} at tank-r1: ANAS waited on md's rebuild and then could not read tank-r1 (cat: /proc/mdstat: Input/output error), so it does not know whether md took the disk back. Check tank-r1 in 'cat /proc/mdstat': if md does not list the disk's slice there as a member with every slot in sync, Re-add the disk again.`)
    assert.ok(!/faulty|restored|failed/i.test(m.replace('Input/output error', '')), m)
    assert.deepEqual(r.notices, [])
  })

  it('two bands, the first fails: the job stops there and never touches the second', async () => {
    const r = await readd([screen('failed', 'gone')], { bands: 2 })
    assert.equal(r.err?.message, `ANAS stopped the re-add of ${X} at tank-r1: md lists the re-added slice sdq1 as faulty; 2 of 3 members in sync; md is idle, so tank-r1 is still short of a member. No band rejoined in this run. ANAS did not re-add the disk to the bands after tank-r1. ${NEXT}`)
    assert.ok(!r.acts.some(a => a.includes('-part2')), r.acts.join(' | '))
  })

  it('two bands, the first rejoins and the second fails: the sentence names the band that rejoined, and no notice claims the pool', async () => {
    const r = await readd([screen('rejoined', 'gone'), screen('rejoined', 'gone'), screen('rejoined', 'failed')], { bands: 2 })
    assert.equal(r.err?.message, `ANAS stopped the re-add of ${X} at tank-r2: md lists the re-added slice sdq2 as faulty; 2 of 3 members in sync; md is idle, so tank-r2 is still short of a member. In this run md took the disk back into band 1 (differential catch-up) with every member in sync. ${NEXT}`)
    assert.deepEqual(r.notices, [])
  })
})
