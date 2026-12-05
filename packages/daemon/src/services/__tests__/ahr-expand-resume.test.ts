import type { AhrCapacity, AhrExpansionIntent, AhrPool, JobRef } from '@anas/shared'
import type { JobQueue } from '../../jobs/queue.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { LSBLK_ARGS } from '../../parsers/lsblk.js'
import { LVS_ARGS, PVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { diskLsblkArgs } from '../ahr-expand-exec.js'
import { resumeExpansion } from '../ahr-expand-resume.js'
import { readIntent, writeIntent } from '../ahr-intent.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS } from '../ahr-topology.js'
import { DiskIdentityCache } from '../disk-identity-cache.js'

/**
 * The §5.3 resume core (services/ahr-expand-resume.ts), driven directly —
 * the seam BOTH the operator verb (POST .../expand/resume) and the daemon
 * boot re-attach (services/ahr-boot-scan.ts) go through.
 *
 * Issue #4: a resume entered mid-reshape recomputes a plan with NOTHING in it
 * (the new disk is already an md member), so the job used to walk straight to
 * "complete", clear the intent, and orphan the LVM/filesystem grow. The plan
 * must name the work the in-flight reshape still owes.
 *
 * Same GiB-aligned synthetic "tank" as ahr-expand-exec.test.ts:
 *   band 1 [0,2GiB] raid5×3 (md127: X,Y,Z)  band 2 [2,3GiB] raid1×2 (md126: Y,Z)
 */

const GIB = 1024 ** 3
const MIB = 1024 ** 2

const X = 'ata-TANK_X' // 2 GiB class → sdq
const Y = 'ata-TANK_Y' // 3 GiB class → sdr
const Z = 'ata-TANK_Z' // 3 GiB class → sds

const SIZE_2G = 2 * GIB + 8 * MIB
const SIZE_3G = 3 * GIB + 8 * MIB
const GPT_TAIL = 33 * 512
const B1_INTERIOR = 2 * GIB - MIB
const B1_CLAMPED_2G = SIZE_2G - MIB - GPT_TAIL
const B2_CLAMPED_3G = SIZE_3G - GPT_TAIL - 2 * GIB

const MDSTAT_IDLE = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]

unused devices: <none>
`

// The production shape: the expansion's member is already in the array and the
// kernel reshape is hours/days from done.
const MDSTAT_RESHAPING = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]
      [>....................]  reshape =  3.5% (73330/2095104) finish=5760.0min speed=2048K/sec

unused devices: <none>
`

function exportFor(name: string, level: string, devices: number, uuid: string): string {
  return `MD_LEVEL=${level}\nMD_DEVICES=${devices}\nMD_METADATA=1.2\nMD_UUID=${uuid}\nMD_DEVNAME=${name}\nMD_NAME=anas-test:${name}\n`
}

const HEALTHY_PVS = readFileSync(join(import.meta.dirname, '../../fixtures/ahr/lvm-pvs.json'), 'utf8').replaceAll('ahr0', 'tank')

function buildExecutor(mdstat: string): MockExecutor {
  const executor = new MockExecutor()
  executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: mdstat, stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: { stdout: exportFor('tank-r1', 'raid5', 3, 'aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa'), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md126'], result: { stdout: exportFor('tank-r2', 'raid1', 2, 'bbbbbbbb:bbbbbbbb:bbbbbbbb:bbbbbbbb'), stderr: '', exitCode: 0 } })
  // cr5.pv: a Resume reads the pool's band PVs (an unreadable report halts
  // it). A test that registers no `pvs` of its own gets the healthy two-band
  // capture (fixtures/ahr/lvm-pvs.json, VG `ahr0` renamed `tank`).
  const base = executor.exec.bind(executor)
  executor.exec = async (command, args, opts) => {
    const result = await base(command, args, opts)
    return command === '/usr/sbin/pvs' && result.exitCode === 127 && result.stderr.startsWith('mock: command not found')
      ? { stdout: HEALTHY_PVS, stderr: '', exitCode: 0 }
      : result
  }
  return executor
}

const CAP: AhrCapacity = {
  rawBytes: 0,
  usableBytes: 4 * GIB,
  usedBytes: 0,
  freeBytes: 0,
  redundancyOverheadBytes: 0,
  unprotectedWastedBytes: 0,
  pendingBytes: 0,
}

function mkPool(): AhrPool {
  const member = (disk: string, part: string) =>
    ({ disk, partition: `/dev/disk/by-id/${disk}-part${part}`, memberState: 'in_sync' as const })
  return {
    name: 'tank',
    ahrType: 'ahr1',
    mountpoint: '/mnt/anas-ahr/tank',
    mounted: true,
    subvolLayout: true,
    disks: [
      { id: X, sizeBytes: SIZE_2G, usableBytes: 2 * GIB, model: null, serial: null, role: 'member', partitions: [{ device: `/dev/disk/by-id/${X}-part1`, band: 1, sizeBytes: B1_CLAMPED_2G }] },
      { id: Y, sizeBytes: SIZE_3G, usableBytes: 3 * GIB, model: null, serial: null, role: 'member', partitions: [
        { device: `/dev/disk/by-id/${Y}-part1`, band: 1, sizeBytes: B1_INTERIOR },
        { device: `/dev/disk/by-id/${Y}-part2`, band: 2, sizeBytes: B2_CLAMPED_3G },
      ] },
      { id: Z, sizeBytes: SIZE_3G, usableBytes: 3 * GIB, model: null, serial: null, role: 'member', partitions: [
        { device: `/dev/disk/by-id/${Z}-part1`, band: 1, sizeBytes: B1_INTERIOR },
        { device: `/dev/disk/by-id/${Z}-part2`, band: 2, sizeBytes: B2_CLAMPED_3G },
      ] },
    ],
    arrays: [
      { device: '/dev/md/tank-r1', band: 1, level: 'raid5', heightBytes: 2 * GIB, members: [member(X, '1'), member(Y, '1'), member(Z, '1')], state: 'clean' },
      { device: '/dev/md/tank-r2', band: 2, level: 'raid1', heightBytes: GIB, members: [member(Y, '2'), member(Z, '2')], state: 'clean' },
    ],
    vg: { name: 'tank', sizeBytes: 5 * GIB, freeBytes: 0 },
    lv: { name: 'tank-vol', sizeBytes: 5 * GIB },
    capacity: CAP,
    state: 'healthy',
    advisories: [],
  }
}

function mkIntent(): AhrExpansionIntent {
  return {
    id: randomUUID(),
    trigger: 'add-disk',
    approvedDisks: [X, Y, Z],
    before: CAP,
    after: { ...CAP, usableBytes: 6 * GIB },
    state: 'halted',
  }
}

/** A jobQueue that records the submission and NEVER runs the handler. */
function stubJobQueue(): { submitted: string[], queue: JobQueue } {
  const submitted: string[] = []
  const submit = (operation: string): JobRef => {
    submitted.push(operation)
    return { id: 'stub-job', status: 'queued', operation, createdAt: '2026-01-01T00:00:00.000Z', createdBy: 'root@pam' }
  }
  return { submitted, queue: { submit } as unknown as JobQueue }
}

const IDENTITY = { user: 'root@pam', uid: 0 }

const S = 'ata-TANK_S' // a disk the expansion never approved (the pool's hot spare)

/**
 * cr5.rm, the real pool's shape (2026-11-30): X failed in tank-r1 in the
 * middle of an expansion and md rebuilt the band onto S. md still lists X's
 * slice as faulty; S holds X's slot in sync.
 */
function spareTookXSlot(): AhrPool {
  const pool = mkPool()
  pool.disks.push({ id: S, sizeBytes: SIZE_3G, usableBytes: 3 * GIB, model: null, serial: null, role: 'member', partitions: [{ device: `/dev/disk/by-id/${S}-part1`, band: 1, sizeBytes: B1_INTERIOR }] })
  const r1 = pool.arrays[0]
  r1.members = [{ ...r1.members[0], memberState: 'faulty' }, { disk: S, partition: `/dev/disk/by-id/${S}-part1`, memberState: 'in_sync' }, ...r1.members.slice(1)]
  return pool
}

/** The cr5.rm refusal, as the operator reads it. */
function membershipRefusal(listed: string, pronoun: string, unlisted?: string): string {
  return `Cannot resume the expansion of pool 'tank': md lists ${listed} this expansion does not know. `
    + `md took ${pronoun} into a member's place after the expansion started (a hot spare or a replacement disk), `
    + `and ANAS cannot resume an expansion whose bands changed. Abandon the expansion, then start a new Expand.${
      unlisted
        ? ` Abandon leaves any slice this expansion made on ${unlisted}, which md lists in no band of this pool: `
        + `once you have checked that nothing else uses it, wipe each one the node's Disks view shows partitioned (Wipe Disk) before you choose it for a pool again.`
        : ''
    } This refusal has no confirm bypass.`
}

describe('resumeExpansion — the shared §5.3 recompute-and-continue core', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ahr-resume-'))
    // tank's arrays are ANAS-pinned (story ident.3 — the resolver admits a
    // pool's arrays by their pinned UUIDs).
    process.env.ANAS_MDADM_CONF = join(dir, 'mdadm.conf')
    await writeFile(process.env.ANAS_MDADM_CONF, [
      'ARRAY /dev/md/tank-r1 metadata=1.2 UUID=aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa',
      'ARRAY /dev/md/tank-r2 metadata=1.2 UUID=bbbbbbbb:bbbbbbbb:bbbbbbbb:bbbbbbbb',
      '',
    ].join('\n'))
  })
  afterEach(async () => {
    delete process.env.ANAS_MDADM_CONF
    await rm(dir, { recursive: true, force: true })
  })

  const resume = async (executor: MockExecutor) => {
    const { submitted, queue } = stubJobQueue()
    const intent = mkIntent()
    await writeIntent('tank', intent, { dir })
    const result = await resumeExpansion({
      pool: mkPool(),
      intent,
      executor,
      jobQueue: queue,
      diskCache: new DiskIdentityCache(executor),
      intentDir: dir,
      identity: IDENTITY,
    })
    return { result, submitted }
  }

  it('issue #4: a plan recomputed mid-reshape names the wait AND the size-dependent tail', async () => {
    const { result, submitted } = await resume(buildExecutor(MDSTAT_RESHAPING))
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    assert.deepEqual(submitted, ['ahr.expand.resume'])
    if (!result.ok)
      return
    // §2.3 alone plans NOTHING here (the topology already matches the approved
    // set) — that emptiness is exactly what completed in 152 ms in production.
    assert.deepEqual(result.bundle.plan.steps.map(s => s.kind), [
      'reshape-wait',
      'pv-create',
      'pv-resize',
      'vg-extend',
      'lv-extend',
      'fs-grow',
    ])
    assert.equal(result.bundle.plan.steps[0].target, 'md/tank-r1')
    assert.deepEqual(result.bundle.plan.steps.map(s => s.index), [0, 1, 2, 3, 4, 5])
    assert.equal((await readIntent('tank', dir))?.state, 'running')
  })

  it('a pool that is not mounted gets no lone fs-grow: btrfs resizes only a mounted filesystem, and the step would only halt the Resume', async () => {
    const executor = buildExecutor(MDSTAT_IDLE)
    const { queue } = stubJobQueue()
    const intent = mkIntent()
    await writeIntent('tank', intent, { dir })
    const result = await resumeExpansion({ pool: { ...mkPool(), mounted: false }, intent, executor, jobQueue: queue, diskCache: new DiskIdentityCache(executor), intentDir: dir, identity: IDENTITY })
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    if (result.ok)
      assert.deepEqual(result.bundle.plan.steps, [])
  })

  it('with every array idle the recomputed plan is unchanged (no invented work)', async () => {
    const { result } = await resume(buildExecutor(MDSTAT_IDLE))
    assert.equal(result.ok, true, result.ok ? '' : result.message)
    if (!result.ok)
      return
    // cr5.pv fold 1: a Resume always checks that the filesystem fills its volume; the step no-ops when it does.
    assert.deepEqual(result.bundle.plan.steps.map(s => `${s.kind} ${s.target}`), ['fs-grow tank-vol'])
  })

  // -----------------------------------------------------------------------
  // Issue #13, from the live stage run: the reshapes FINISHED, but the job
  // died before pv-resize. §2.3 then plans nothing (arrays already match the
  // approved set), the #4 completion invariant correctly refuses to call it
  // done (13.96 vs 18 GiB delivered), and every further Resume is an identical
  // ~300 ms failure — the capacity is stranded forever. The observed evidence
  // was PV PSize < DevSize on the grown bands.
  // -----------------------------------------------------------------------
  describe('stranded PV capacity (issue #13)', () => {
    /** `pvs` reporting a PV that never grew to cover its (grown) array. */
    function withPvs(executor: MockExecutor, rows: { name: string, size: number, devSize: number }[]): MockExecutor {
      executor.addFixture({
        command: '/usr/sbin/pvs',
        result: {
          stdout: JSON.stringify({ report: [{ pv: rows.map(r => ({
            pv_name: r.name,
            vg_name: 'tank',
            pv_size: String(r.size),
            pv_free: '0',
            dev_size: String(r.devSize),
          })) }] }),
          stderr: '',
          exitCode: 0,
        },
      })
      return executor
    }

    it('THE BUG: an idle, fully-grown pool with unresized PVs plans the pv-resize catch-up', async () => {
      const executor = withPvs(buildExecutor(MDSTAT_IDLE), [
        // Band 1 grew; its PV still reports the pre-reshape size.
        { name: '/dev/md127', size: 4 * GIB, devSize: 6 * GIB },
        // Band 2 is already whole — it must NOT be given busywork.
        { name: '/dev/md126', size: GIB, devSize: GIB },
      ])
      const { result, submitted } = await resume(executor)
      assert.equal(result.ok, true, result.ok ? '' : result.message)
      assert.deepEqual(submitted, ['ahr.expand.resume'], 'the resume must actually run')
      if (!result.ok)
        return

      // Without this fix the plan is EMPTY and the resume is a permanent no-op.
      assert.deepEqual(result.bundle.plan.steps.map(s => s.kind), [
        'pv-resize',
        'vg-extend',
        'lv-extend',
        'fs-grow',
      ])
      // Only the stranded band is resized — derived from truth, not guessed.
      assert.equal(result.bundle.plan.steps[0].target, 'md/tank-r1')
      assert.deepEqual(result.bundle.plan.steps.map(s => s.index), [0, 1, 2, 3])
      assert.match(result.bundle.plan.steps[0].detail!, /capacity is stranded below LVM/)
      assert.equal((await readIntent('tank', dir))?.state, 'running')
    })

    // A healthy, fully-resized PV always sits a few MiB under its device (LVM
    // metadata + PE rounding). Real pve5 numbers, 2026-08-09 — a bare
    // `pv_size < dev_size` would plan a cosmetic pv-resize for every band.
    it('the few-MiB metadata delta of a HEALTHY PV plans nothing', async () => {
      const executor = withPvs(buildExecutor(MDSTAT_IDLE), [
        { name: '/dev/md127', size: 32005014159360, devSize: 32005018353664 },
        { name: '/dev/md126', size: 11999597559808, devSize: 11999600705536 },
      ])
      const { result } = await resume(executor)
      assert.equal(result.ok, true, result.ok ? '' : result.message)
      if (!result.ok)
        return
      // cr5.pv fold 1: a Resume always checks that the filesystem fills its volume; the step no-ops when it does.
      assert.deepEqual(result.bundle.plan.steps.map(s => `${s.kind} ${s.target}`), ['fs-grow tank-vol'])
    })

    it('PVs that already cover their arrays add nothing (idempotent, no busywork)', async () => {
      const executor = withPvs(buildExecutor(MDSTAT_IDLE), [
        { name: '/dev/md127', size: 6 * GIB, devSize: 6 * GIB },
        { name: '/dev/md126', size: GIB, devSize: GIB },
      ])
      const { result } = await resume(executor)
      assert.equal(result.ok, true, result.ok ? '' : result.message)
      if (!result.ok)
        return
      // cr5.pv fold 1: a Resume always checks that the filesystem fills its volume; the step no-ops when it does.
      assert.deepEqual(result.bundle.plan.steps.map(s => `${s.kind} ${s.target}`), ['fs-grow tank-vol'])
    })

    it('a mid-reshape resume is not double-planned — the in-flight tail already covers it', async () => {
      // Both augmentations could fire here; the pv one must defer to the sync
      // one, which already plans a pv-resize for that band.
      // cr5.pv: r2's PV is listed too (whole, in the VG); a band array with
      // no PV is an owed pv-create now.
      const executor = withPvs(buildExecutor(MDSTAT_RESHAPING), [
        { name: '/dev/md127', size: 4 * GIB, devSize: 6 * GIB },
        { name: '/dev/md126', size: GIB, devSize: GIB },
      ])
      const { result } = await resume(executor)
      assert.equal(result.ok, true, result.ok ? '' : result.message)
      if (!result.ok)
        return
      assert.deepEqual(result.bundle.plan.steps.map(s => s.kind), [
        'reshape-wait',
        'pv-create',
        'pv-resize',
        'vg-extend',
        'lv-extend',
        'fs-grow',
      ])
      assert.equal(result.bundle.plan.steps.filter(s => s.kind === 'pv-resize').length, 1)
    })

    // cr5.pv rule 5 inverted this pin: it was fail-open ("never a blocked
    // resume"), and an unread report must never say "nothing owed".
    it('an unreadable pvs halts the Resume — fail closed, nothing planned (cr5.pv)', async () => {
      const executor = buildExecutor(MDSTAT_IDLE)
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: '', stderr: 'pvs: command failed', exitCode: 5 } })
      const { result, submitted } = await resume(executor)
      assert.equal(result.ok, false)
      assert.match(result.ok ? '' : result.message, /^ANAS could not read LVM's physical volumes: 'pvs' exited 5 \(pvs: command failed\)\./)
      assert.deepEqual(submitted, [])
    })
  })

  /**
   * cr.57 (review M3): a halted expansion cut W's slices (`tank-d4-b1`,
   * `tank-d4-b2`) and stopped before md wrote them; while it sat halted a ZFS
   * attach took `-part2` as a leaf (the other half of M3 — the partition gate
   * saw a blank partition). On Resume the half-joined check read only md
   * superblocks, so the ZFS leaf read `blank` and the resume went on to
   * `mdadm --add` over it. Now any content `blkid -p` finds is foreign.
   *
   * The `blkid -p` answers are the stunt-node captures
   * (`fixtures/zfs/blkid-p-blank-partition.txt` for -part1,
   * `fixtures/zfs/blkid-p-zfs-member-partition.txt` for -part2: a live ZFS
   * data leaf on a GPT partition), read verbatim; the parsers ignore the
   * device path at the head of the line.
   */
  describe('cr.57 — a half-joined slice that became a ZFS leaf stops the resume', () => {
    const W = 'ata-TANK_W' // the disk the halted expansion was adding → sdt
    const SIZE_4G = 4 * GIB + 8 * MIB
    const FIXTURES = join(import.meta.dirname, '../../fixtures/zfs')
    const capture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf-8')

    function halfJoinedWorld(part2Blkid: string): MockExecutor {
      const executor = buildExecutor(MDSTAT_IDLE)
      const disks = [
        { kernel: 'sdq', id: X, size: SIZE_2G, parts: ['sdq1'] },
        { kernel: 'sdr', id: Y, size: SIZE_3G, parts: ['sdr1', 'sdr2'] },
        { kernel: 'sds', id: Z, size: SIZE_3G, parts: ['sds1', 'sds2'] },
        { kernel: 'sdt', id: W, size: SIZE_4G, parts: ['sdt1', 'sdt2'] },
      ]
      // The inventory (collectDisks): W carries partitions, so it is not
      // `available` — the resume asks the half-joined check about it.
      executor.addFixture({ command: '/usr/bin/lsblk', args: [...LSBLK_ARGS], result: { stdout: JSON.stringify({ blockdevices: disks.map(d => ({
        'name': d.kernel,
        'type': 'disk',
        'size': d.size,
        'model': 'SYNTH DISK',
        'serial': d.id.replace('ata-', ''),
        'tran': 'sata',
        'fstype': null,
        'mountpoint': null,
        'rota': true,
        'phy-sec': 4096,
        'log-sec': 512,
        'children': d.parts.map(p => ({ name: p, type: 'part', size: GIB, fstype: null, mountpoint: null })),
      })) }), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: { stdout: `${disks.map(d => `lrwxrwxrwx 1 root root 9 Jul 23 10:00 ${d.id} -> ../../${d.kernel}`).join('\n')}\n`, stderr: '', exitCode: 0 } })
      // cr3 (merge): the inventory's ZFS read must ANSWER — a node with no
      // pools prints this document (OpenZFS: `zpool status -j` with no pools);
      // an unanswered read would make every disk `unknown` and stop the
      // resume before the half-joined check this test is about.
      executor.addFixture({ command: '/usr/sbin/zpool', args: ['status', '-jv'], result: { stdout: '{"output_version":{"command":"zpool status","vers_major":0,"vers_minor":1},"pools":{}}\n', stderr: '', exitCode: 0 } })
      // cr3.followup: the inventory's AHR read must ANSWER too — a topology
      // read that failed now makes every disk without positive evidence
      // `unknown` (as a failed zpool status does), which would stop the
      // resume before the half-joined check. The answers are the stack the
      // world's mdstat implies: X/Y/Z's slices under md126/md127, the arrays
      // PVs of VG `tank`, its LV not mounted; W's two slices carry the
      // expansion's partlabels and no md.
      const md = (name: string, level: string) => ({ name, type: level, size: GIB, fstype: 'LVM2_member', mountpoint: null, partlabel: null })
      const slice = (name: string, label: string, array?: ReturnType<typeof md>) =>
        ({ name, type: 'part', size: GIB, fstype: array ? 'linux_raid_member' : null, mountpoint: null, partlabel: label, ...(array ? { children: [array] } : {}) })
      const r1 = md('md127', 'raid5')
      const r2 = md('md126', 'raid1')
      const ahrTree = { blockdevices: [
        { name: 'sdq', type: 'disk', size: SIZE_2G, fstype: null, mountpoint: null, partlabel: null, children: [slice('sdq1', 'tank-d1-b1', r1)] },
        { name: 'sdr', type: 'disk', size: SIZE_3G, fstype: null, mountpoint: null, partlabel: null, children: [slice('sdr1', 'tank-d2-b1', r1), slice('sdr2', 'tank-d2-b2', r2)] },
        { name: 'sds', type: 'disk', size: SIZE_3G, fstype: null, mountpoint: null, partlabel: null, children: [slice('sds1', 'tank-d3-b1', r1), slice('sds2', 'tank-d3-b2', r2)] },
        { name: 'sdt', type: 'disk', size: SIZE_4G, fstype: null, mountpoint: null, partlabel: null, children: [slice('sdt1', 'tank-d4-b1'), slice('sdt2', 'tank-d4-b2')] },
      ] }
      const report = (key: string, rows: object[]) => ({ stdout: JSON.stringify({ report: [{ [key]: rows }] }), stderr: '', exitCode: 0 })
      executor.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: { stdout: JSON.stringify(ahrTree), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: report('vg', [{ vg_name: 'tank', pv_count: '2', lv_count: '1', snap_count: '0', vg_attr: 'wz--n-', vg_size: '5.00g', vg_free: '0 ' }]) })
      executor.addFixture({ command: '/usr/sbin/pvs', args: PVS_ARGS, result: report('pv', [
        { pv_name: '/dev/md126', vg_name: 'tank', pv_fmt: 'lvm2', pv_attr: 'a--', pv_size: '1.00g', pv_free: '0 ' },
        { pv_name: '/dev/md127', vg_name: 'tank', pv_fmt: 'lvm2', pv_attr: 'a--', pv_size: '4.00g', pv_free: '0 ' },
      ]) })
      executor.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: report('lv', [{ lv_name: 'tank-vol', vg_name: 'tank', lv_attr: '-wi-a-----', lv_size: '5.00g', pool_lv: '', origin: '' }]) })
      executor.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: { stdout: JSON.stringify({ filesystems: [] }), stderr: '', exitCode: 0 } })
      // W's own GPT (readDiskTree): both slices carry THIS pool's labels.
      executor.addFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: JSON.stringify({ blockdevices: [{ name: 'sdt', type: 'disk', size: SIZE_4G, partlabel: null, children: [
        { name: 'sdt1', type: 'part', size: 2 * GIB - MIB, partlabel: 'tank-d4-b1' },
        { name: 'sdt2', type: 'part', size: GIB, partlabel: 'tank-d4-b2' },
      ] }] }), stderr: '', exitCode: 0 } })
      for (const n of [1, 2]) {
        const dev = `/dev/disk/by-id/${W}-part${n}`
        executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--examine', '--export', dev], result: { stdout: '', stderr: `mdadm: No md superblock detected on ${dev}.`, exitCode: 1 } })
      }
      executor.addFixture({ command: '/usr/sbin/blkid', args: ['-p', `/dev/disk/by-id/${W}-part1`], result: { stdout: capture('blkid-p-blank-partition.txt'), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/blkid', args: ['-p', `/dev/disk/by-id/${W}-part2`], result: { stdout: part2Blkid, stderr: '', exitCode: 0 } })
      return executor
    }

    const resumeWithW = async (executor: MockExecutor) => {
      const { submitted, queue } = stubJobQueue()
      const intent = { ...mkIntent(), approvedDisks: [X, Y, Z, W] }
      await writeIntent('tank', intent, { dir })
      const result = await resumeExpansion({ pool: mkPool(), intent, executor, jobQueue: queue, diskCache: new DiskIdentityCache(executor), intentDir: dir, identity: IDENTITY })
      return { result, submitted }
    }

    it('the ZFS leaf in -part2 makes W foreign: refused, nothing submitted, the intent stays halted', async () => {
      const { result, submitted } = await resumeWithW(halfJoinedWorld(capture('blkid-p-zfs-member-partition.txt')))
      assert.equal(result.ok, false, 'the resume must not drive md onto a ZFS leaf')
      if (result.ok)
        return
      assert.equal(result.reason, 'missing-disk')
      assert.match(result.message, new RegExp(`disk '${W}' is no longer available .*does not carry only this expansion's own 'tank' slices`))
      assert.deepEqual(submitted, [])
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    it('cr5.rm order: md lists a disk outside the expansion AND W is foreign: the membership sentence answers, not the missing-disk one', async () => {
      const { submitted, queue } = stubJobQueue()
      const intent = { ...mkIntent(), approvedDisks: [X, Y, Z, W] }
      await writeIntent('tank', intent, { dir })
      const executor = halfJoinedWorld(capture('blkid-p-zfs-member-partition.txt'))
      const result = await resumeExpansion({ pool: spareTookXSlot(), intent, executor, jobQueue: queue, diskCache: new DiskIdentityCache(executor), intentDir: dir, identity: IDENTITY })
      assert.equal(result.ok, false)
      if (result.ok)
        return
      assert.equal(result.reason, 'membership-changed')
      assert.equal(result.message, membershipRefusal(`${S} in tank-r1, a disk`, 'it', W))
      assert.deepEqual(submitted, [])
    })

    it('the same slices still BLANK (captured blank line on both) resume as before', async () => {
      const { result, submitted } = await resumeWithW(halfJoinedWorld(capture('blkid-p-blank-partition.txt')))
      assert.equal(result.ok, true, result.ok ? '' : result.message)
      assert.deepEqual(submitted, ['ahr.expand.resume'])
    })
  })

  /**
   * cr5.pv (review 2026-11-28 ahr-change 5, reproduced on the stunt node
   * 2026-11-30): an expansion that halted between a new band's build and the
   * filesystem growth was planned NOTHING by every Resume, because the planner
   * plans pv-create and vg-extend only for a band it creates in this plan.
   * The LVM reports are the captures of that pool in its three states
   * (fixtures/ahr/lvm-expand-halted.PROVENANCE.md; `gtexpand` renamed `tank`,
   * md127 = band 1, md126 = band 2, the kernel names of this harness).
   */
  describe('cr5.pv: a Resume halted between a band\'s build and the filesystem growth', () => {
    const FIXTURES = join(import.meta.dirname, '../../fixtures/ahr')
    const captured = (name: string) => readFileSync(join(FIXTURES, name), 'utf8')
    const pvsIn = (state: 'p1' | 'p2' | 'p3') => captured(`lvm-expand-halted-${state}-pvs.json`)
    /** The cache slice row of fixtures/ahr/lvm-pvs-cached.json (pv_free 0), its VG renamed `tank`. */
    const cachePv = () => ({ ...(JSON.parse(captured('lvm-pvs-cached.json')) as { report: { pv: Record<string, string>[] }[] }).report[0].pv.find(r => r.pv_name === '/dev/sdd1')!, vg_name: 'tank' })
    /** A captured report with rows added or changed (each test says which, and why). */
    const editRows = (json: string, edit: (rows: Record<string, string>[]) => void) => {
      const root = JSON.parse(json) as { report: { pv: Record<string, string>[] }[] }
      edit(root.report[0].pv)
      return JSON.stringify(root)
    }
    function inState(pvs: { stdout: string, stderr?: string, exitCode?: number }): MockExecutor {
      const executor = buildExecutor(MDSTAT_IDLE)
      executor.addFixture({ command: '/usr/sbin/pvs', args: [...PVS_ARGS], result: { stdout: pvs.stdout, stderr: pvs.stderr ?? '', exitCode: pvs.exitCode ?? 0 } })
      return executor
    }
    const planOf = (result: Awaited<ReturnType<typeof resume>>['result']) => {
      assert.equal(result.ok, true, result.ok ? '' : result.message)
      return result.ok ? result.bundle.plan.steps.map(s => `${s.kind} ${s.target}`) : []
    }
    const refusalOf = async (result: Awaited<ReturnType<typeof resume>>['result'], submitted: string[]) => {
      assert.equal(result.ok, false)
      assert.deepEqual(submitted, [], 'nothing submitted')
      assert.equal((await readIntent('tank', dir))?.state, 'halted', 'the intent stays halted')
      return result.ok ? '' : `${result.reason}: ${result.message}`
    }

    it('P1 (band 2 built, no PV on it): pv-create r2, vg-extend, lv-extend, fs-grow', async () => {
      const { result, submitted } = await resume(inState({ stdout: pvsIn('p1') }))
      assert.deepEqual(planOf(result), ['pv-create md/tank-r2', 'vg-extend tank', 'lv-extend tank-vol', 'fs-grow tank-vol'])
      assert.deepEqual(submitted, ['ahr.expand.resume'])
    })

    it('P2 (the PV exists, outside the VG): vg-extend, lv-extend, fs-grow', async () => {
      const { result } = await resume(inState({ stdout: pvsIn('p2') }))
      assert.deepEqual(planOf(result), ['vg-extend tank', 'lv-extend tank-vol', 'fs-grow tank-vol'])
    })

    it('P3 (in the VG, the volume not extended): lv-extend, fs-grow; the new PV\'s 3.94 MiB extent rounding is not an under-sized PV', async () => {
      const { result } = await resume(inState({ stdout: pvsIn('p3') }))
      assert.deepEqual(planOf(result), ['lv-extend tank-vol', 'fs-grow tank-vol'])
    })

    it('rule 2: a PV of ANOTHER volume group on a band array is never taken; the Resume halts naming it', async () => {
      // P2's capture with md126's PV put in a VG `other` (derived: not captured).
      const pvs = editRows(pvsIn('p2'), (rows) => {
        rows.find(r => r.pv_name === '/dev/md126')!.vg_name = 'other'
      })
      const { result, submitted } = await resume(inState({ stdout: pvs }))
      assert.equal(await refusalOf(result, submitted), 'plan-error: '
      + `LVM reports the physical volume on band array md/tank-r2 (/dev/md126) in volume group 'other', not in the pool's volume group 'tank'. `
      + `ANAS never takes a physical volume out of another volume group, so it planned and ran nothing. `
      + `Check with 'pvs': if that volume group keeps nothing on the band array, remove the physical volume from it (vgreduce other /dev/md126), then Resume the expansion; otherwise Abandon the expansion.`)
    })

    it('rule 3: a healthy read cache keeps no free space, so P3 beside the captured cache PV still plans lv-extend', async () => {
      const pvs = editRows(pvsIn('p3'), rows => rows.push(cachePv()))
      const { result } = await resume(inState({ stdout: pvs }))
      assert.deepEqual(planOf(result), ['lv-extend tank-vol', 'fs-grow tank-vol'])
    })

    it('rule 3: free space on a PV of the pool VG that is NOT a band array halts instead of extending', async () => {
      // The captured cache slice row with 1 GiB left free (derived: a half-attached cache).
      const pvs = editRows(pvsIn('p3'), rows => rows.push({ ...cachePv(), pv_free: String(GIB) }))
      const { result, submitted } = await resume(inState({ stdout: pvs }))
      assert.equal(await refusalOf(result, submitted), 'plan-error: '
      + `Volume group 'tank' has free space on /dev/sdd1 (1 GiB free), which is not a band array of the pool: a read-cache slice or a device somebody added by hand. `
      + `The expansion's lvextend takes every free extent of the group, so ANAS planned and ran nothing rather than give that space to the pool volume. `
      + `If it is the pool's read cache, detach the cache in the Hybrid RAID view and attach it again; if somebody added it by hand, remove it from the group (vgreduce tank /dev/sdd1) or put its space to use. Then Resume the expansion.`)
    })

    it('rule 3: free space only off the band arrays, nothing else owed: nothing planned and no halt (not the expansion\'s space)', async () => {
      // The healthy stage-0 capture (fixtures/ahr/lvm-pvs.json, `ahr0` renamed `tank`) with the
      // cache slice row left 1 GiB free (derived).
      const pvs = editRows(captured('lvm-pvs.json').replaceAll('ahr0', 'tank'), rows => rows.push({ ...cachePv(), pv_free: String(GIB) }))
      const { result } = await resume(inState({ stdout: pvs }))
      assert.deepEqual(planOf(result), [])
    })

    it('rule 5: pvs exits non-zero: the Resume halts naming the command; nothing is planned or submitted', async () => {
      const { result, submitted } = await resume(inState({ stdout: '', stderr: '  Locking failed\nmore', exitCode: 5 }))
      assert.equal(await refusalOf(result, submitted), 'plan-error: '
      + `ANAS could not read LVM's physical volumes: 'pvs' exited 5 (Locking failed). `
      + `Without that report ANAS cannot tell which LVM steps the expansion of pool 'tank' still owes, so it planned and ran nothing. `
      + `Run 'pvs' on the node to see why, fix it, then Resume the expansion.`)
    })

    it('fold 1: P3 after lvextend by hand (no free space left, filesystem not grown): the plan is fs-grow alone', async () => {
      // P3's capture with both band PVs' free space taken by the lvextend (derived).
      const pvs = editRows(pvsIn('p3'), (rows) => {
        for (const r of rows) r.pv_free = '0'
      })
      const { result } = await resume(inState({ stdout: pvs }))
      assert.deepEqual(planOf(result), ['fs-grow tank-vol'])
    })

    it('fold 1 (review F1): a pvs report with no rows is not "every band has no PV": the Resume halts naming pvs', async () => {
      const { result, submitted } = await resume(inState({ stdout: JSON.stringify({ report: [{ pv: [] }] }) }))
      assert.equal(await refusalOf(result, submitted), 'plan-error: '
      + `ANAS could not read LVM's physical volumes: 'pvs' answered, but its report shows none of the band arrays of pool 'tank' (/dev/md127, /dev/md126) in volume group 'tank', and the pool's volume sits on at least one of them. `
      + `Without that report ANAS cannot tell which LVM steps the expansion of pool 'tank' still owes, so it planned and ran nothing. `
      + `Run 'pvs' on the node to see why, fix it, then Resume the expansion.`)
    })

    it('rule 5: pvs answers with no report: the Resume halts naming the command', async () => {
      const { result, submitted } = await resume(inState({ stdout: 'not json' }))
      assert.equal(await refusalOf(result, submitted), 'plan-error: '
      + `ANAS could not read LVM's physical volumes: 'pvs' answered with no report ANAS can read. `
      + `Without that report ANAS cannot tell which LVM steps the expansion of pool 'tank' still owes, so it planned and ran nothing. `
      + `Run 'pvs' on the node to see why, fix it, then Resume the expansion.`)
    })
  })

  /**
   * cr5.rm (found on a real pool 2026-11-30): md took a disk the expansion
   * never approved into a band after the expansion started. Every Resume
   * answered the planner's "approve the disk or declare a replacement", which
   * no surface offers for a halted expansion (ruling 2026-12-04: ANAS does not
   * learn to resume it; the refusal says so and names the way out).
   */
  describe('cr5.rm: md lists a band member the expansion does not know', () => {
    const W = 'ata-TANK_W' // the disk the halted expansion was adding (md lists it in no band)

    const resumeOn = async (pool: AhrPool, intent: AhrExpansionIntent) => {
      const { submitted, queue } = stubJobQueue()
      await writeIntent('tank', intent, { dir })
      const executor = buildExecutor(MDSTAT_IDLE)
      const result = await resumeExpansion({ pool, intent, executor, jobQueue: queue, diskCache: new DiskIdentityCache(executor), intentDir: dir, identity: IDENTITY })
      return { result, submitted, executor }
    }

    it('the real pool\'s shape: S in X\'s slot of tank-r1 is refused before any read, naming W that Abandon leaves; nothing submitted, the intent stays halted', async () => {
      const { result, submitted, executor } = await resumeOn(spareTookXSlot(), { ...mkIntent(), approvedDisks: [X, Y, Z, W] })
      assert.equal(result.ok, false)
      if (result.ok)
        return
      assert.equal(result.reason, 'membership-changed')
      assert.equal(result.message, membershipRefusal(`${S} in tank-r1, a disk`, 'it', W))
      assert.deepEqual(submitted, [])
      assert.deepEqual(executor.calls, [], 'decided from the topology and the intent: no command runs')
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    it('a disk of the expansion that md lists in a band is never named for wiping; with none unlisted the clause is absent', async () => {
      const pool = spareTookXSlot()
      pool.arrays[0].members.push({ disk: W, partition: `/dev/disk/by-id/${W}-part1`, memberState: 'in_sync' })
      const { result } = await resumeOn(pool, { ...mkIntent(), approvedDisks: [X, Y, Z, W] })
      assert.equal(result.ok ? '' : result.message, membershipRefusal(`${S} in tank-r1, a disk`, 'it'))
    })

    it('two outside disks, one in two bands: each named once with its bands', async () => {
      const pool = spareTookXSlot()
      const T = 'ata-TANK_T'
      pool.arrays[1].members = [{ disk: S, partition: `/dev/disk/by-id/${S}-part2`, memberState: 'in_sync' }, { disk: T, partition: `/dev/disk/by-id/${T}-part2`, memberState: 'in_sync' }]
      const { result } = await resumeOn(pool, { ...mkIntent(), approvedDisks: [X, Y, Z, W] })
      assert.equal(result.ok ? '' : result.message, membershipRefusal(`${S} in tank-r1 and tank-r2, ${T} in tank-r2, disks`, 'them', W))
    })

    it('fail closed: an offline pool names no disk for wiping', async () => {
      const pool = { ...spareTookXSlot(), state: 'offline' as const }
      const { result } = await resumeOn(pool, { ...mkIntent(), approvedDisks: [X, Y, Z, W] })
      assert.equal(result.ok ? '' : result.message, membershipRefusal(`${S} in tank-r1, a disk`, 'it').replace(' This refusal', ` Pool 'tank' is offline, so ANAS cannot tell which disks of this expansion md lists in no band; Resume again once the pool is online and this refusal names them. This refusal`))
    })

    it('a hot spare md has NOT taken into a slot (mdstat (S)) is not a band member: the Resume goes on', async () => {
      const pool = mkPool()
      pool.arrays[0].members.push({ disk: S, partition: `/dev/disk/by-id/${S}-part1`, memberState: 'spare' })
      const { result, submitted } = await resumeOn(pool, mkIntent())
      assert.equal(result.ok, true, result.ok ? '' : result.message)
      assert.deepEqual(submitted, ['ahr.expand.resume'])
    })

    it('a replace: the replaced disk and the declared replacement (copying (R), then in sync) never trip it', async () => {
      const N = 'ata-TANK_N'
      const replaceIntent = { ...mkIntent(), trigger: 'replace-disk' as const, approvedDisks: [Y, Z, N], replacedDisk: X, replacementDisk: N }
      for (const [xState, nState] of [['in_sync', 'rebuilding'], ['faulty', 'in_sync']] as const) {
        const pool = mkPool()
        pool.arrays[0].members[0] = { ...pool.arrays[0].members[0], memberState: xState }
        pool.arrays[0].members.push({ disk: N, partition: `/dev/disk/by-id/${N}-part1`, memberState: nState })
        pool.disks.push({ id: N, sizeBytes: SIZE_3G, usableBytes: 3 * GIB, model: null, serial: null, role: 'member', partitions: [{ device: `/dev/disk/by-id/${N}-part1`, band: 1, sizeBytes: B1_INTERIOR }] })
        const { result } = await resumeOn(pool, { ...replaceIntent, id: randomUUID() })
        assert.notEqual(result.ok ? 'ok' : result.reason, 'membership-changed', `${xState}/${nState}`)
      }
    })

    it('a replace whose hot-spare takeover landed (S in X\'s slot) reads as a replace and ends at Abandon (review F1)', async () => {
      const N = 'ata-TANK_N'
      const { result } = await resumeOn(spareTookXSlot(), { ...mkIntent(), trigger: 'replace-disk', approvedDisks: [Y, Z, N], replacedDisk: X, replacementDisk: N })
      assert.equal(result.ok ? '' : result.message, `Cannot resume the replace of ${X} by ${N} in pool 'tank': md lists ${S} in tank-r1, a disk this replace does not know. `
      + `md took it into a member's place after the replace started (a hot spare or another disk), and ANAS cannot resume a replace whose bands changed. `
      + `Abandon the replace; the Hybrid RAID view then shows what the pool still needs. `
      + `Abandon leaves any slice this replace made on ${N}, which md lists in no band of this pool: once you have checked that nothing else uses it, `
      + `wipe each one the node's Disks view shows partitioned (Wipe Disk) before you choose it for a pool again. This refusal has no confirm bypass.`)
    })
  })

  it('fails closed when md sync state cannot be read (never drives a plan that might complete mid-reshape)', async () => {
    const executor = new MockExecutor()
    executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: '', stderr: 'cat: /proc/mdstat: No such file', exitCode: 1 } })
    const { result, submitted } = await resume(executor)
    assert.equal(result.ok, false)
    if (result.ok)
      return
    assert.equal(result.reason, 'plan-error')
    assert.match(result.message, /could not read md sync state/)
    assert.deepEqual(submitted, [], 'nothing submitted')
    assert.equal((await readIntent('tank', dir))?.state, 'halted', 'the intent stays halted')
  })
})
