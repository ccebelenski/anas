import type { AhrCapacity, AhrExpansionIntent, AhrExpansionStep, AhrPool, AhrPreviewBand, ArrayLevel } from '@anas/shared'
import type { AhrExpansionPlan } from '../ahr-layout.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { GuardRefusalError } from '../../safety/guard.js'
import { LVM_MIXED_BLOCK_ARGS } from '../ahr-exec.js'
import { diskLsblkArgs, ensureDiskPartitions, executeExpansion, executeReadd, executeReplace, projectExistingBands } from '../ahr-expand-exec.js'
import { readIntent, writeIntent } from '../ahr-intent.js'
import { planExpansion } from '../ahr-layout.js'

const GIB = 1024 ** 3
const MIB = 1024 ** 2

// The synthetic GiB-aligned "tank" world (the stage-0 fixtures are MiB-scale
// and pre-date the §2.5 granularity, so they cannot legally replan):
//  band 1 [0,2GiB]  raid5×3 (md127: X,Y,Z)   band 2 [2GiB,3GiB] raid1×2 (md126: Y,Z)
const X = 'ata-TANK_X' // 2 GiB class → sdq
const Y = 'ata-TANK_Y' // 3 GiB class → sdr
const Z = 'ata-TANK_Z' // 3 GiB class → sds
const W = 'ata-TANK_W' // 4 GiB class → sdt (incoming)
const V = 'ata-TANK_V' // 4 GiB class → sdu (incoming)
const N = 'ata-TANK_N' // 2 GiB class → sdv (replacement for X)

const SIZE_2G = 2 * GIB + 8 * MIB
const SIZE_3G = 3 * GIB + 8 * MIB
const SIZE_4G = 4 * GIB + 8 * MIB
const GPT_TAIL = 33 * 512

// Partition sizes exactly as sgdisk would carve them (GT-4).
const B1_INTERIOR = 2 * GIB - MIB // start 1MiB, end 2GiB
const B1_CLAMPED_2G = SIZE_2G - MIB - GPT_TAIL // X's top slice clamps to disk end
const B2_CLAMPED_3G = SIZE_3G - GPT_TAIL - 2 * GIB // Y/Z top slice
const B2_INTERIOR = GIB // [2GiB,3GiB] on a taller disk
const B3_INTERIOR = GIB // [3GiB,4GiB]

const R1_UUID = 'aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa'
const R2_UUID = 'bbbbbbbb:bbbbbbbb:bbbbbbbb:bbbbbbbb'
const R3_UUID = 'cccccccc:cccccccc:cccccccc:cccccccc'

const MDSTAT_BASE = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]

unused devices: <none>
`

const MDSTAT_WITH_R3 = `Personalities : [raid1] [raid5]
md125 : active raid1 sdu3[1] sdt3[0]
      1047552 blocks super 1.2 [2/2] [UU]

${MDSTAT_BASE.split('\n').slice(1).join('\n')}`

const MDSTAT_RESHAPING = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sdt1[3] sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/4] [UUUU]
      [==>..................]  reshape = 10.0% (209510/2095104) finish=5.0min speed=10240K/sec

unused devices: <none>
`

function mdstatReshapeDegraded(percent: string): string {
  return `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sdt1[3] sds1[2] sdr1[1] sdq1[0](F)
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/3] [_UUU]
      [===========>.........]  reshape = ${percent}% (1152307/2095104) finish=2.0min speed=10240K/sec

unused devices: <none>
`
}

const MDSTAT_DONE_DEGRADED = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sdt1[3] sds1[2] sdr1[1] sdq1[0](F)
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/3] [_UUU]

unused devices: <none>
`

const MDSTAT_INACTIVE = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : inactive sdt1[3](S) sds1[2](S) sdr1[1](S) sdq1[0](S)
      4190208 blocks super 1.2

unused devices: <none>
`

// Live --replace drill shapes (GT-4/GT-10 phase-d): copy running, then landed.
const MDSTAT_REPLACE_RUNNING = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sdv1[3](R) sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]
      [==>..................]  recovery = 12.0% (251412/2095104) finish=3.0min speed=10240K/sec

unused devices: <none>
`

const MDSTAT_REPLACE_DONE = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sdv1[3] sds1[2] sdr1[1] sdq1[0](F)
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]

unused devices: <none>
`

function exportFor(name: string, level: string, devices: number, uuid: string): string {
  return [
    `MD_LEVEL=${level}`,
    `MD_DEVICES=${devices}`,
    'MD_METADATA=1.2',
    `MD_UUID=${uuid}`,
    `MD_DEVNAME=${name}`,
    `MD_NAME=anas-test:${name}`, // homehost-prefixed on purpose (GT-3)
    '',
  ].join('\n')
}

interface PartSpec { name: string, size: number, label: string | null }

function diskJson(kernel: string, size: number, parts: PartSpec[]): string {
  return JSON.stringify({ blockdevices: [{
    name: kernel,
    type: 'disk',
    size,
    partlabel: null,
    children: parts.map(p => ({ name: p.name, type: 'part', size: p.size, partlabel: p.label })),
  }] })
}

const LSBLK = '/usr/bin/lsblk'
const MDADM = '/usr/sbin/mdadm'
const SGDISK = '/usr/sbin/sgdisk'
const PERL = '/usr/bin/perl'

const DISK_PARTS: Record<string, { kernel: string, size: number, parts: PartSpec[] }> = {
  [X]: { kernel: 'sdq', size: SIZE_2G, parts: [{ name: 'sdq1', size: B1_CLAMPED_2G, label: 'tank-d1-b1' }] },
  [Y]: { kernel: 'sdr', size: SIZE_3G, parts: [
    { name: 'sdr1', size: B1_INTERIOR, label: 'tank-d2-b1' },
    { name: 'sdr2', size: B2_CLAMPED_3G, label: 'tank-d2-b2' },
  ] },
  [Z]: { kernel: 'sds', size: SIZE_3G, parts: [
    { name: 'sds1', size: B1_INTERIOR, label: 'tank-d3-b1' },
    { name: 'sds2', size: B2_CLAMPED_3G, label: 'tank-d3-b2' },
  ] },
}

/**
 * Pin tank's arrays in an mdadm.conf the daemon reads (ANAS_MDADM_CONF) —
 * story ident.3: a pool's arrays are its own by their PINNED UUIDs, so the
 * resolver only sees the bands the conf names. Appends to a conf a test
 * already pointed the env at, else creates a fresh one.
 */
function pinConf(pins: [string, string][]): void {
  const path = process.env.ANAS_MDADM_CONF ?? join(mkdtempSync(join(tmpdir(), 'anas-ahr-pins-')), 'mdadm.conf')
  const existing = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  writeFileSync(path, existing + pins.map(([name, uuid]) => `ARRAY /dev/md/${name} metadata=1.2 UUID=${uuid}\n`).join(''))
  process.env.ANAS_MDADM_CONF = path
}

/**
 * cr5.rp: a live replace reads the outgoing member's md sysfs state before its
 * `--add` (a stale replacement mark is cleared first). The world's members
 * answer `in_sync`, as case A's capture shows them before the replace.
 */
function memberStates(): void {
  const root = mkdtempSync(join(tmpdir(), 'anas-ahr-sys-'))
  for (const [md, member] of [['md127', 'sdq1'], ['md127', 'sdr1'], ['md127', 'sds1'], ['md126', 'sdr2'], ['md126', 'sds2']]) {
    mkdirSync(join(root, `sys/block/${md}/md/dev-${member}`), { recursive: true })
    writeFileSync(join(root, `sys/block/${md}/md/dev-${member}/state`), 'in_sync\n')
  }
  process.env.ANAS_SELFHEAL_KERNEL_ROOT = root
}

/** The healthy stage-0 capture (fixtures/ahr/lvm-pvs.json, VG `ahr0` renamed `tank`): md126 and md127 in the VG, nothing free. */
const HEALTHY_PVS = readFileSync(join(import.meta.dirname, '../../fixtures/ahr/lvm-pvs.json'), 'utf8').replaceAll('ahr0', 'tank')

/** Register the baseline tank world on a fresh MockExecutor. */
function world(opts: { mdstat?: string | string[], r2Export?: string, pins?: [string, string][] } = {}): MockExecutor {
  pinConf(opts.pins ?? [['tank-r1', R1_UUID], ['tank-r2', R2_UUID], ['tank-r3', R3_UUID]])
  memberStates()
  const executor = new MockExecutor()
  const mdstat = opts.mdstat ?? MDSTAT_BASE
  if (Array.isArray(mdstat))
    executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], results: mdstat.map(s => ({ stdout: s, stderr: '', exitCode: 0 })) })
  else
    executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: mdstat, stderr: '', exitCode: 0 } })
  executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md127'], result: { stdout: exportFor('tank-r1', 'raid5', 3, R1_UUID), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md126'], result: { stdout: opts.r2Export ?? exportFor('tank-r2', 'raid1', 2, R2_UUID), stderr: '', exitCode: 0 } })
  for (const [id, d] of Object.entries(DISK_PARTS))
    executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${id}`), result: { stdout: diskJson(d.kernel, d.size, d.parts), stderr: '', exitCode: 0 } })
  // Notifications + udev settle succeed quietly.
  executor.addFixture({ command: PERL, result: { stdout: '', stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/udevadm', result: { stdout: '', stderr: '', exitCode: 0 } })
  // partx + the by-id link probe the partition step verifies with (issue #12).
  // Command-only, so arg-specific realpath fixtures in individual tests still win.
  executor.addFixture({ command: '/usr/bin/partx', result: { stdout: '', stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/sdt1\n', stderr: '', exitCode: 0 } })
  // cr5.pv: every run ends by reading the pool's band PVs (a band array with
  // no PV, or one outside the VG, is never reported complete). A test that
  // registers no `pvs` of its own gets the healthy two-band capture.
  const base = executor.exec.bind(executor)
  executor.exec = async (command, args, opts) => {
    const result = await base(command, args, opts)
    return command === '/usr/sbin/pvs' && result.exitCode === 127 && result.stderr.startsWith('mock: command not found')
      ? { stdout: HEALTHY_PVS, stderr: '', exitCode: 0 }
      : result
  }
  return executor
}

/** {@link HEALTHY_PVS} with band 3's PV (md125) in the VG too: md126's row under md125's name (derived). */
function healthyPvsWithR3(): string {
  const root = JSON.parse(HEALTHY_PVS) as { report: { pv: Record<string, string>[] }[] }
  const rows = root.report[0].pv
  rows.push({ ...rows.find(r => r.pv_name === '/dev/md126')!, pv_name: '/dev/md125' })
  return JSON.stringify(root)
}

/**
 * cr5.pv rule 4: a plan of array-create (or pv-create) alone leaves the new
 * band array with no PV (or its PV outside the VG), so the run never reports
 * complete. The step itself is done; the only thing that stopped the run is
 * the band-PV check at completion.
 */
function assertStoppedOnlyByR3Gap(outcome: { ok: boolean, error?: string, steps: AhrExpansionStep[] }): void {
  assert.equal(outcome.ok, false)
  assert.deepEqual(outcome.steps.map(s => s.status), outcome.steps.map(() => 'done'), outcome.error)
  assert.match(outcome.error ?? '', /^ANAS did not report the expansion of pool 'tank' complete: LVM reports (no physical volume on|the physical volume on) band array md\/tank-r3 \(\/dev\/md125\)(, | in no volume group)/)
}

function pband(band: number, startBytes: number, endBytes: number, memberCount: number, level: ArrayLevel | null): AhrPreviewBand {
  const heightBytes = endBytes - startBytes
  return {
    band,
    range: { startBytes, endBytes },
    memberCount,
    level,
    heightBytes,
    usableBytes: level === null ? 0 : heightBytes * (memberCount - 1),
    protected: level !== null,
  }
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

function mkPlan(bands: AhrPreviewBand[], steps: (Pick<AhrExpansionStep, 'kind' | 'target'> & { detail?: string })[]): AhrExpansionPlan {
  return {
    steps: steps.map((s, index) => ({ index, status: 'pending' as const, ...s })),
    preview: { bands, capacity: CAP, warnings: [], minDisksMet: true },
  }
}

function mkPool(): AhrPool {
  const member = (disk: string, part: string) =>
    ({ disk, partition: `/dev/disk/by-id/${disk}-part${part}`, memberState: 'in_sync' as const })
  return {
    name: 'tank',
    ahrType: 'ahr1',
    mountpoint: '/mnt/anas-ahr/tank',
    mounted: true,
    disks: [],
    subvolLayout: true,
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

function mkIntent(approved: string[], extra: Partial<AhrExpansionIntent> = {}): AhrExpansionIntent {
  return {
    id: randomUUID(),
    trigger: 'add-disk',
    approvedDisks: approved,
    before: CAP,
    after: { ...CAP, usableBytes: 6 * GIB },
    state: 'running',
    ...extra,
  }
}

/** Every recorded call that would MUTATE the system. */
function mutatingCalls(executor: MockExecutor): { command: string, args: string[] }[] {
  return executor.calls.filter((c) => {
    if (c.command === MDADM)
      return c.args[0] !== '--detail' && c.args[0] !== '--examine'
    if (c.command === '/usr/bin/btrfs')
      return c.args.includes('resize')
    return [SGDISK, '/usr/sbin/pvcreate', '/usr/sbin/pvresize', '/usr/sbin/vgextend', '/usr/sbin/lvextend', '/usr/sbin/update-initramfs'].includes(c.command)
  })
}

function notifyCalls(executor: MockExecutor, severity: string): { command: string, args: string[] }[] {
  return executor.calls.filter(c => c.command === PERL && c.args[2] === severity)
}

// LVM/btrfs report shapes for the tail steps (and, since issue #4, for the
// delivered-capacity read that completion reports).
function pvsJson(rows: { name: string, vg: string | null, size: number }[]): string {
  return JSON.stringify({ report: [{ pv: rows.map(r => ({ pv_name: r.name, vg_name: r.vg ?? '', pv_size: String(r.size), pv_free: '0' })) }] })
}
function vgsJson(free: number | string): string {
  return JSON.stringify({ report: [{ vg: [{ vg_name: 'tank', pv_count: '2', lv_count: '1', vg_size: String(5 * GIB), vg_free: String(free) }] }] })
}
function lvsJson(size: number | string): string {
  return JSON.stringify({ report: [{ lv: [{ lv_name: 'tank-vol', vg_name: 'tank', lv_attr: '-wi-ao----', lv_size: String(size) }] }] })
}
function btrfsUsageJson(deviceSize: number): string {
  return [
    'Overall:',
    `    Device size:\t\t${deviceSize}`,
    '    Used:\t\t1024',
    `    Free (estimated):\t\t${deviceSize - 4096}\t(min: ${deviceSize - 8192})`,
    '',
  ].join('\n')
}
const R1_BYTES = 4190208 * 1024

const B1 = pband(1, 0, 2 * GIB, 3, 'raid5')
const B1_GROWN = pband(1, 0, 2 * GIB, 4, 'raid5')
const B2 = pband(2, 2 * GIB, 3 * GIB, 2, 'raid1')
const B2_CONVERTED = pband(2, 2 * GIB, 3 * GIB, 3, 'raid5')
const B3 = pband(3, 3 * GIB, 4 * GIB, 2, 'raid1')

describe('ahr-expand-exec (Epic 11.6 — detect-then-delta steps)', () => {
  let dir: string
  let progress: string[]

  const run = (executor: MockExecutor, plan: AhrExpansionPlan, approved: string[], intent?: AhrExpansionIntent) =>
    executeExpansion(
      executor,
      { pool: mkPool(), intent: intent ?? mkIntent(approved), plan },
      (m) => { progress.push(m) },
      { intentDir: dir, pollIntervalMs: 1, log: () => {} },
    )

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ahr-exec-'))
    progress = []
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
    delete process.env.ANAS_MDADM_CONF
  })

  describe('partition', () => {
    it('skips slices whose partitions already exist (no sgdisk)', async () => {
      const executor = world()
      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'partition', target: Y }]), [X, Y, Z])
      assert.equal(outcome.ok, true)
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('carves only the missing slices for a new disk, with labels + FD00', async () => {
      const executor = world()
      // Before the carve the disk is bare; AFTER it the kernel must show the
      // slices — the partition step now VERIFIES that (issue #12) instead of
      // reporting done and failing minutes later.
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), results: [
        { stdout: diskJson('sdt', SIZE_4G, []), stderr: '', exitCode: 0 },
        { stdout: diskJson('sdt', SIZE_4G, [{ name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' }, { name: 'sdt2', size: B2_INTERIOR, label: 'tank-d4-b2' }]), stderr: '', exitCode: 0 },
      ] })
      // Pool-wide label scan (fresh disk gets max(d)+1 = d4).
      const tree = { blockdevices: Object.values(DISK_PARTS).map(d => ({
        name: d.kernel,
        type: 'disk',
        size: d.size,
        children: d.parts.map(p => ({ name: p.name, type: 'part', size: p.size, partlabel: p.label })),
      })) }
      executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: JSON.stringify(tree), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })

      const outcome = await run(executor, mkPlan([B1_GROWN, B2_CONVERTED], [{ kind: 'partition', target: W }]), [X, Y, Z, W])
      assert.equal(outcome.ok, true, outcome.error)
      const sgdisk = executor.calls.filter(c => c.command === SGDISK)
      assert.equal(sgdisk.length, 1)
      assert.deepEqual(sgdisk[0].args, [
        '-n',
        '1:1M:+2047M',
        '-t',
        '1:FD00',
        '-c',
        '1:tank-d4-b1',
        '-n',
        '2:2048M:+1024M',
        '-t',
        '2:FD00',
        '-c',
        '2:tank-d4-b2',
        `/dev/disk/by-id/${W}`,
      ])
      assert.ok(executor.calls.some(c => c.command === '/usr/bin/udevadm'))
    })
  })

  // cr5.sg (GT 2026-12-04, captures S6-S8): a disk that once held a
  // filesystem whose partition table was zapped reads blank, and ANAS's own
  // new slice can land at the OLD start — the stale labels then live INSIDE
  // the new partition (lsblk reads it as zfs_member). The partitions THIS
  // call creates go through the existing owner clearGhostMdSignatures (pool
  // creation + hot-spare attach already do); partitions that existed before
  // the call are never handed to it.
  describe('cr5.sg: signature-clearing covers the partitions a call creates, and only those', () => {
    const WIPEFS = '/usr/sbin/wipefs'
    const PARTX = '/usr/bin/partx'
    const CARVED = [
      { name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' },
      { name: 'sdt2', size: B2_INTERIOR, label: 'tank-d4-b2' },
    ]

    /** A fresh executor for a direct ensureDiskPartitions call on bare-until-carved disk W. */
    function carveWorld(before: PartSpec[], after: PartSpec[]): MockExecutor {
      const executor = new MockExecutor()
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), results: [
        { stdout: diskJson('sdt', SIZE_4G, before), stderr: '', exitCode: 0 },
        { stdout: diskJson('sdt', SIZE_4G, after), stderr: '', exitCode: 0 },
      ] })
      // Pool-wide label scan: members carry d1-d3, so W joins as d4.
      executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: JSON.stringify({ blockdevices: Object.values(DISK_PARTS).map(d => ({ name: d.kernel, type: 'disk', size: d.size, children: d.parts.map(p => ({ name: p.name, type: 'part', size: p.size, partlabel: p.label })) })) }), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: PARTX, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/udevadm', result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/sdt1\n', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: WIPEFS, result: { stdout: '', stderr: '', exitCode: 0 } })
      return executor
    }

    it('clears every partition it created — sgdisk first, the owner pass last', async () => {
      const executor = carveWorld([], CARVED)
      // The owner stops each partition's md holders before wiping it (capture
      // S8: udev assembles a dead array over a new slice). One holder exists.
      executor.addFixture({ command: '/usr/bin/ls', result: { stdout: 'md127\n', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, args: ['--stop', '/dev/md127'], result: { stdout: '', stderr: '', exitCode: 0 } })

      const { created } = await ensureDiskPartitions(executor, 'tank', W, [B1, B2])
      assert.equal(created, 2)

      // Exactly the created partitions' by-id paths, in creation order.
      assert.deepEqual(
        executor.calls.filter(c => c.command === WIPEFS).map(c => c.args),
        [['-a', `/dev/disk/by-id/${W}-part1`], ['-a', `/dev/disk/by-id/${W}-part2`]],
      )
      // The pass runs AFTER the table is written and the partitions verified,
      // and the step ends with the owner's own settle.
      const order = executor.calls.map(c => c.command)
      assert.ok(order.indexOf(SGDISK) < order.indexOf(WIPEFS), 'wipe after sgdisk')
      assert.ok(order.lastIndexOf(WIPEFS) < order.lastIndexOf('/usr/bin/udevadm'), 'settle after the wipes')
      assert.ok(executor.calls.some(c => c.command === MDADM && c.args[0] === '--stop'), 'holder stopped before its partition is wiped')
    })

    it('wipes ONLY the new slice — an existing slice on the disk is never handed to the owner', async () => {
      const executor = carveWorld(CARVED.slice(0, 1), CARVED)
      const { created } = await ensureDiskPartitions(executor, 'tank', W, [B1, B2])
      assert.equal(created, 1)
      assert.deepEqual(
        executor.calls.filter(c => c.command === WIPEFS).map(c => c.args),
        [['-a', `/dev/disk/by-id/${W}-part2`]],
      )
    })

    it('creates nothing → wipes nothing and runs no extra command', async () => {
      const executor = carveWorld(CARVED, CARVED)
      const { created } = await ensureDiskPartitions(executor, 'tank', W, [B1, B2])
      assert.equal(created, 0)
      // Only the disk-tree read the delta needs (the disk already carries its
      // d-number, so not even the pool-wide label scan runs) — nothing else.
      assert.deepEqual(executor.calls.map(c => c.command), [LSBLK])
    })
  })

  // cr3 AHR-CORE-L10: the pool-wide label scan that numbers a joining disk
  // used to read a FAILED lsblk as "no labels" — max 0, so the new disk was
  // labelled d1, a number an existing member already carries.
  describe('cr3 L10: an unreadable label scan stops the partition step before sgdisk', () => {
    for (const [label, result] of [
      ['lsblk exits non-zero', { stdout: '', stderr: 'lsblk: failed to access sysfs', exitCode: 32 }],
      ['lsblk answers garbage', { stdout: 'not json', stderr: '', exitCode: 0 }],
    ] as const) {
      it(label, async () => {
        const executor = world()
        executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, []), stderr: '', exitCode: 0 } })
        executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result })
        executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })
        const outcome = await run(executor, mkPlan([B1_GROWN, B2_CONVERTED], [{ kind: 'partition', target: W }]), [X, Y, Z, W])
        assert.equal(outcome.ok, false)
        assert.match(outcome.error!, /cannot be given a disk number that no other 'tank' disk carries; nothing was partitioned/)
        assert.ok(!executor.calls.some(c => c.command === SGDISK), 'no sgdisk ran')
      })
    }
  })

  describe('array-grow', () => {
    it('is a no-op when the member is present and raid-devices is at target', async () => {
      const executor = world()
      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'array-grow', target: 'md/tank-r1' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor), [])
    })

    // Issue #12: sgdisk writes the new slice to the GPT of a disk that is IN
    // USE (its other slices are live md members), and the kernel refuses the
    // whole-table BLKRRPART re-read that would publish it. `udevadm settle`
    // cannot help — there is no event to wait for. The step used to report
    // success and the job died ~6.5 minutes later in expectedBandMembers.
    it('publishes a new slice with partx and VERIFIES it appeared', async () => {
      const executor = world()
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), results: [
        { stdout: diskJson('sdt', SIZE_4G, []), stderr: '', exitCode: 0 },
        { stdout: diskJson('sdt', SIZE_4G, [{ name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' }, { name: 'sdt2', size: B2_INTERIOR, label: 'tank-d4-b2' }]), stderr: '', exitCode: 0 },
      ] })
      executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: JSON.stringify({ blockdevices: [] }), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })

      const outcome = await run(executor, mkPlan([B1_GROWN, B2_CONVERTED], [{ kind: 'partition', target: W }]), [X, Y, Z, W])
      assert.equal(outcome.ok, true, outcome.error)

      // BLKPG per-partition add — the mechanism that works on a held disk.
      const partx = executor.calls.filter(c => c.command === '/usr/bin/partx')
      assert.deepEqual(partx.map(c => c.args), [['-a', `/dev/disk/by-id/${W}`]])
      // …and it runs AFTER sgdisk wrote the table, not before.
      const order = executor.calls.map(c => c.command)
      assert.ok(order.indexOf(SGDISK) < order.indexOf('/usr/bin/partx'))
    })

    it('FAILS THE PARTITION STEP when the slice never becomes a device', async () => {
      const executor = world()
      // sgdisk succeeds and partx runs, but the kernel never adopts the slice:
      // the tree still shows a bare disk. The step must die HERE, naming the
      // real cause, not six minutes downstream in an unrelated step.
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, []), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: JSON.stringify({ blockdevices: [] }), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })

      const outcome = await run(executor, mkPlan([B1_GROWN, B2_CONVERTED], [{ kind: 'partition', target: W }]), [X, Y, Z, W])
      assert.equal(outcome.ok, false)
      assert.match(outcome.error!, /never appeared as/)
      assert.match(outcome.error!, /the disk is in use, so a whole-table re-read is refused/)
      // It never proceeded to touch md with a partition that does not exist.
      assert.ok(!executor.calls.some(c => c.command === MDADM && c.args.includes('--add')))
    })

    it('a by-id link that never materializes also fails the step', async () => {
      const executor = world()
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), results: [
        { stdout: diskJson('sdt', SIZE_4G, []), stderr: '', exitCode: 0 },
        { stdout: diskJson('sdt', SIZE_4G, [{ name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' }, { name: 'sdt2', size: B2_INTERIOR, label: 'tank-d4-b2' }]), stderr: '', exitCode: 0 },
      ] })
      executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: JSON.stringify({ blockdevices: [] }), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })
      // The kernel has the partition, but udev never made the -partN symlink
      // the md steps address it by.
      executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${W}-part1`], result: { stdout: '', stderr: 'no such file', exitCode: 1 } })

      const outcome = await run(executor, mkPlan([B1_GROWN, B2_CONVERTED], [{ kind: 'partition', target: W }]), [X, Y, Z, W])
      assert.equal(outcome.ok, false)
      assert.match(outcome.error!, /never appeared as/)
    })

    it('adds the new member then grows — never with --backup-file', async () => {
      const executor = world()
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, [{ name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' }, { name: 'sdt2', size: B2_INTERIOR, label: 'tank-d4-b2' }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })

      const outcome = await run(executor, mkPlan([B1_GROWN, B2], [{ kind: 'array-grow', target: 'md/tank-r1' }]), [X, Y, Z, W])
      assert.equal(outcome.ok, true, outcome.error)
      const md = mutatingCalls(executor).filter(c => c.command === MDADM)
      assert.deepEqual(md.map(c => c.args), [
        ['/dev/md127', '--add', `/dev/disk/by-id/${W}-part1`],
        ['--grow', '/dev/md127', '--raid-devices=4'],
      ])
      assert.ok(executor.calls.every(c => !c.args.some(a => a.includes('--backup-file'))))
    })

    it('FAILS with the exact stderr when mdadm demands a backup file (GT-6 violation signal)', async () => {
      const executor = world()
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, [{ name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      const stderr = 'mdadm: Need to backup 3072K of critical section.. please provide a --backup-file'
      executor.addFixture({ command: MDADM, args: ['--grow', '/dev/md127', '--raid-devices=4'], result: { stdout: '', stderr, exitCode: 1 } })

      const intent = mkIntent([X, Y, Z, W])
      const outcome = await run(executor, mkPlan([B1_GROWN, B2], [
        { kind: 'array-grow', target: 'md/tank-r1' },
        { kind: 'pv-resize', target: 'md/tank-r1' },
      ]), [X, Y, Z, W], intent)

      assert.equal(outcome.ok, false)
      assert.ok(outcome.error!.includes(stderr), 'the exact mdadm stderr is preserved')
      assert.match(outcome.error!, /GT-6/)
      assert.equal(outcome.failedStep?.kind, 'array-grow')
      // The pipeline halted: no later step ran, the intent is 'halted', one error notify.
      assert.ok(!executor.calls.some(c => c.command === '/usr/sbin/pvresize'))
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
      assert.equal(notifyCalls(executor, 'error').length, 1)
    })

    // Bug #6 (code review): with a hot spare (§11) attached, its slice sits as a
    // spare in the same band. `--grow --raid-devices=N` may absorb the HOT SPARE
    // into the new slot instead of the intended new slice — silently converting
    // the spare disk to a data member. The grow must be made deterministic:
    // remove the spare slice first, grow with only the new slice spare, re-add.
    it('§11: pulls the hot-spare slice out BEFORE the grow, then re-adds it', async () => {
      const S = 'ata-TANK_S'
      const withSpare = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sde1[4](S) sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]

unused devices: <none>
`
      const afterGrow = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sdt1[3] sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/4] [UUUU]

unused devices: <none>
`
      const executor = world({ mdstat: [withSpare, afterGrow] })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, [{ name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' }, { name: 'sdt2', size: B2_INTERIOR, label: 'tank-d4-b2' }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${S}`), result: { stdout: diskJson('sde', SIZE_2G, [{ name: 'sde1', size: B1_INTERIOR, label: 'tank-d5-b1' }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })

      const spareDisk = { id: S, sizeBytes: SIZE_2G, usableBytes: 2 * GIB, model: null, serial: null, role: 'spare' as const, partitions: [{ device: `/dev/disk/by-id/${S}-part1`, band: 1, sizeBytes: B1_INTERIOR }] }
      const poolWithSpare: AhrPool = { ...mkPool(), disks: [spareDisk] }

      const outcome = await executeExpansion(
        executor,
        { pool: poolWithSpare, intent: mkIntent([X, Y, Z, W]), plan: mkPlan([B1_GROWN, B2], [{ kind: 'array-grow', target: 'md/tank-r1' }]) },
        () => {},
        { intentDir: dir, pollIntervalMs: 1, log: () => {} },
      )
      assert.equal(outcome.ok, true, outcome.error)
      const md = mutatingCalls(executor).filter(c => c.command === MDADM)
      assert.deepEqual(md.map(c => c.args), [
        ['/dev/md127', '--add', `/dev/disk/by-id/${W}-part1`],
        ['/dev/md127', '--remove', `/dev/disk/by-id/${S}-part1`], // spare pulled FIRST
        ['--grow', '/dev/md127', '--raid-devices=4'],
        ['/dev/md127', '--add-spare', `/dev/disk/by-id/${S}-part1`], // coverage restored
      ])
    })
  })

  describe('array-convert', () => {
    it('is a no-op when the array is already converted', async () => {
      const executor = world({ r2Export: exportFor('tank-r2', 'raid5', 3, R2_UUID) })
      const outcome = await run(executor, mkPlan([B1, B2_CONVERTED], [{ kind: 'array-convert', target: 'md/tank-r2' }]), [X, Y, Z, W])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('adds the member then converts one-shot: --level=5 --raid-devices=3 (GT-7)', async () => {
      const executor = world()
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, [{ name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' }, { name: 'sdt2', size: B2_INTERIOR, label: 'tank-d4-b2' }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })

      const outcome = await run(executor, mkPlan([B1_GROWN, B2_CONVERTED], [{ kind: 'array-convert', target: 'md/tank-r2' }]), [X, Y, Z, W])
      assert.equal(outcome.ok, true, outcome.error)
      const md = mutatingCalls(executor).filter(c => c.command === MDADM)
      assert.deepEqual(md.map(c => c.args), [
        ['/dev/md126', '--add', `/dev/disk/by-id/${W}-part2`],
        ['--grow', '/dev/md126', '--level=5', '--raid-devices=3'],
      ])
    })
  })

  // cr5.gr (gr1): an expansion never grows a band md is busy on or that is
  // degraded, and a refused grow leaves the hot spare attached. Every md shape
  // and mdadm sentence below is the 2026-11-30 node capture
  // (fixtures/ahr/mdstat-grow-refused.PROVENANCE.md, cases G1-G4).
  describe('cr5.gr: busy or degraded bands, a refused grow, the incoming disk is never a hot spare', () => {
    const GROW_FIXTURES = join(import.meta.dirname, '../../fixtures/ahr')
    const captured = (name: string): string => readFileSync(join(GROW_FIXTURES, name), 'utf-8')
    const R2_BLOCK = MDSTAT_BASE.split('\n').slice(1, 4).join('\n')
    const R1_BLOCK = MDSTAT_BASE.split('\n').slice(4, 7).join('\n')
    /** A whole /proc/mdstat with the captured md127 block (r2 from the world). */
    const withR1 = (name: string) => `Personalities : [raid1] [raid5]\n${R2_BLOCK}\n${captured(name)}\nunused devices: <none>\n`
    /** And with the captured md126 block (r1 from the world). */
    const withR2 = (name: string) => `Personalities : [raid1] [raid5]\n${captured(name)}\n${R1_BLOCK}\nunused devices: <none>\n`
    const BUSY = captured('mdadm-grow-busy.stderr.txt')
    /** The capture's last /proc/mdstat: no arrays left. */
    const EMPTY = 'Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear] \nunused devices: <none>\n'
    const S = 'ata-TANK_S'
    const W_DISK = diskJson('sdt', SIZE_4G, [{ name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' }, { name: 'sdt2', size: B2_INTERIOR, label: 'tank-d4-b2' }])
    const S_DISK = diskJson('sde', SIZE_2G, [{ name: 'sde1', size: B1_INTERIOR, label: 'tank-d5-b1' }])
    const disk = (id: string, role: 'spare' | 'member', size: number) =>
      ({ id, sizeBytes: size, usableBytes: Math.floor(size / GIB) * GIB, model: null, serial: null, role, partitions: [{ device: `/dev/disk/by-id/${id}-part1` as const, band: 1, sizeBytes: B1_INTERIOR }] })
    const GROW_R1 = mkPlan([B1_GROWN, B2], [{ kind: 'array-grow', target: 'md/tank-r1' }])

    function bandWorld(mdstat: string | string[]): MockExecutor {
      const executor = world({ mdstat })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: W_DISK, stderr: '', exitCode: 0 } })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${S}`), result: { stdout: S_DISK, stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      return executor
    }
    const runOn = (executor: MockExecutor, plan: AhrExpansionPlan, disks: AhrPool['disks'] = []) => executeExpansion(
      executor,
      { pool: { ...mkPool(), disks }, intent: mkIntent([X, Y, Z, W]), plan },
      () => {},
      { intentDir: dir, pollIntervalMs: 1, log: () => {} },
    )
    const mdActs = (executor: MockExecutor) => mutatingCalls(executor).filter(c => c.command === MDADM).map(c => c.args)

    it('rule 1 (G1): a band md is checking gets nothing — no add, no detach, no grow — and the halt says what md does and what to do', async () => {
      const executor = bandWorld(withR1('mdstat-grow-check-spare-raid5.txt'))
      const outcome = await runOn(executor, GROW_R1, [disk(S, 'spare', SIZE_2G)])
      assert.equal(outcome.ok, false)
      assert.equal(outcome.failedStep?.kind, 'array-grow')
      assert.deepEqual(mdActs(executor), [])
      assert.equal(outcome.error, 'ANAS did not grow band tank-r1: md is running a check on it (1.1% done). mdadm refuses to reshape a band while md runs a check, a resync, a recovery or another reshape on it. Wait for the check to finish (the Hybrid RAID view and /proc/mdstat show its progress), then Resume the expansion.')
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    it('rule 1 (G2): a degraded band md is recovering gets nothing, though mdadm would accept the grow', async () => {
      const executor = bandWorld(withR1('mdstat-grow-degraded-recovering-raid5.txt'))
      const outcome = await runOn(executor, GROW_R1)
      assert.equal(outcome.ok, false)
      assert.deepEqual(mdActs(executor), [])
      assert.equal(outcome.error, 'ANAS did not grow band tank-r1: md is running a recovery on it (1.6% done) with 2 of 3 members in sync. Reshaping a band short of a member enters the double-failure window, and mdadm does not refuse it. Wait for the recovery to finish (the Hybrid RAID view and /proc/mdstat show its progress), then Resume the expansion.')
    })

    it('rule 1 (G3): a degraded idle band gets nothing (an added slice would be taken into the missing slot at once)', async () => {
      const executor = bandWorld(withR1('mdstat-grow-degraded-idle-raid5.txt'))
      const outcome = await runOn(executor, GROW_R1)
      assert.equal(outcome.ok, false)
      assert.deepEqual(mdActs(executor), [])
      assert.equal(outcome.error, 'ANAS did not grow band tank-r1: the band is degraded, with 2 of 3 members in sync, and md is not rebuilding it. Reshaping a band short of a member enters the double-failure window, and mdadm does not refuse it. ANAS refuses Replace and Add spare while this expansion exists, and cannot resume it once another disk takes the missing member\'s place: Abandon the expansion, replace the missing disk the way the Hybrid RAID view says, then Expand again once md has rebuilt the band.')
    })

    it('review F4: a band whose member counts could not be read gets nothing, and the sentence says the read failed', async () => {
      // DERIVED from the captured G3 degraded-idle block: its second line cut
      // before the `[3/2] [UU_]` group (a partial read). Without the counts the
      // band lists two healthy members and nothing else.
      const cut = captured('mdstat-grow-degraded-idle-raid5.txt').replace(' [3/2] [UU_]', '')
      assert.ok(!cut.includes('[3/2]'))
      const executor = bandWorld(`Personalities : [raid1] [raid5]\n${R2_BLOCK}\n${cut}\nunused devices: <none>\n`)
      const outcome = await runOn(executor, GROW_R1)
      assert.equal(outcome.ok, false)
      assert.deepEqual(mdActs(executor), [])
      assert.equal(outcome.error, 'ANAS did not grow band tank-r1: it could not read the band\'s member counts in /proc/mdstat, so it does not know whether the band is whole. Check \'cat /proc/mdstat\', then Resume the expansion.')
    })

    it('rule 1 (G4): a raid1 band md is checking is not converted', async () => {
      const executor = bandWorld(withR2('mdstat-grow-check-raid1.txt'))
      const outcome = await runOn(executor, mkPlan([B1_GROWN, B2_CONVERTED], [{ kind: 'array-convert', target: 'md/tank-r2' }]))
      assert.equal(outcome.ok, false)
      assert.deepEqual(mdActs(executor), [])
      assert.equal(outcome.error, 'ANAS did not convert band tank-r2: md is running a check on it (1.0% done). mdadm refuses to reshape a band while md runs a check, a resync, a recovery or another reshape on it. Wait for the check to finish (the Hybrid RAID view and /proc/mdstat show its progress), then Resume the expansion.')
    })

    it('rule 2: the expansion\'s own reshape (the band already at its new width) is a detected no-op, never a refusal', async () => {
      // The step's read, then the completion invariant's; the hold's wait then
      // finds no array (the empty mdstat the capture ends on) and halts THERE.
      const executor = bandWorld([withR1('mdstat-grow-reshape-running-raid5.txt'), withR1('mdstat-grow-reshape-running-raid5.txt'), EMPTY])
      executor.prependFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md127'], result: { stdout: exportFor('tank-r1', 'raid5', 4, R1_UUID), stderr: '', exitCode: 0 } })
      const outcome = await runOn(executor, GROW_R1)
      assert.equal(outcome.steps[0].status, 'done', outcome.steps[0].detail)
      assert.notEqual(outcome.failedStep?.kind, 'array-grow')
      assert.deepEqual(mdActs(executor), [])
    })

    it('rule 4 (G1 race): md refuses the grow after the check passed — the detached hot spare is attached again and the halt says what md said, what ANAS did and what is left', async () => {
      // Read 1: both W's slice (added by an earlier run) and S idle as spares —
      // rule 1 passes. md then refuses (a check started meanwhile, read 2).
      const executor = bandWorld([withR1('mdstat-grow-two-spares-idle-raid5.txt'), withR1('mdstat-grow-refused-check-raid5.txt')])
      executor.addFixture({ command: MDADM, args: ['--grow', '/dev/md127', '--raid-devices=4'], result: { stdout: '', stderr: BUSY, exitCode: 1 } })
      const outcome = await runOn(executor, GROW_R1, [disk(W, 'spare', SIZE_4G), disk(S, 'spare', SIZE_2G)])
      assert.equal(outcome.ok, false)
      assert.deepEqual(mdActs(executor), [
        ['/dev/md127', '--remove', `/dev/disk/by-id/${S}-part1`],
        ['--grow', '/dev/md127', '--raid-devices=4'],
        ['/dev/md127', '--add-spare', `/dev/disk/by-id/${S}-part1`],
      ])
      assert.equal(outcome.error, 'mdadm refused to grow band tank-r1: mdadm: /dev/md/tank-r1 is performing resync/recovery and cannot be reshaped. In this step ANAS detached the slice of hot spare ata-TANK_S and attached it again. md lists the slice of ata-TANK_W as a spare in the band, and Resume grows the band onto it.')
    })

    it('rule 4: a first run whose grow md refuses names the slice it added', async () => {
      const executor = bandWorld([MDSTAT_BASE, withR1('mdstat-grow-refused-check-raid5.txt')])
      executor.addFixture({ command: MDADM, args: ['--grow', '/dev/md127', '--raid-devices=4'], result: { stdout: '', stderr: BUSY, exitCode: 1 } })
      const outcome = await runOn(executor, GROW_R1)
      assert.deepEqual(mdActs(executor), [
        ['/dev/md127', '--add', `/dev/disk/by-id/${W}-part1`],
        ['--grow', '/dev/md127', '--raid-devices=4'],
      ])
      assert.equal(outcome.error, 'mdadm refused to grow band tank-r1: mdadm: /dev/md/tank-r1 is performing resync/recovery and cannot be reshaped. In this step ANAS added the slice of ata-TANK_W to the band. md lists the slice of ata-TANK_W as a spare in the band, and Resume grows the band onto it.')
    })

    it('rule 4: a hot spare that cannot be attached again is named with the hand command', async () => {
      const executor = bandWorld([withR1('mdstat-grow-two-spares-idle-raid5.txt'), withR1('mdstat-grow-refused-check-raid5.txt')])
      executor.addFixture({ command: MDADM, args: ['--grow', '/dev/md127', '--raid-devices=4'], result: { stdout: '', stderr: BUSY, exitCode: 1 } })
      executor.addFixture({ command: MDADM, args: ['/dev/md127', '--add-spare', `/dev/disk/by-id/${S}-part1`], result: { stdout: '', stderr: '', exitCode: 1 } })
      const outcome = await runOn(executor, GROW_R1, [disk(W, 'spare', SIZE_4G), disk(S, 'spare', SIZE_2G)])
      assert.equal(outcome.error, 'mdadm refused to grow band tank-r1: mdadm: /dev/md/tank-r1 is performing resync/recovery and cannot be reshaped. In this step ANAS detached the slice of hot spare ata-TANK_S and could not attach it again (/usr/sbin/mdadm /dev/md127 --add-spare /dev/disk/by-id/ata-TANK_S-part1 exited 1). Attach it by hand: mdadm /dev/md127 --add-spare /dev/disk/by-id/ata-TANK_S-part1. md lists the slice of ata-TANK_W as a spare in the band, and Resume grows the band onto it.')
    })

    it('rule 5 (finding 3 b): a Resume never removes the incoming disk\'s own slice, whatever role the topology reads for it', async () => {
      // Reads: the step's, the one after the grow, then the empty mdstat the
      // capture ends on (the run's tail is not under test here).
      const executor = bandWorld([withR1('mdstat-grow-two-spares-idle-raid5.txt'), withR1('mdstat-grow-reshape-running-raid5.txt'), EMPTY])
      const outcome = await runOn(executor, GROW_R1, [disk(W, 'spare', SIZE_4G), disk(S, 'spare', SIZE_2G)])
      assert.equal(outcome.steps[0].status, 'done', outcome.steps[0].detail)
      const acts = mdActs(executor)
      assert.ok(!acts.some(a => a.includes(`/dev/disk/by-id/${W}-part1`)), JSON.stringify(acts))
      assert.deepEqual(acts.slice(0, 3), [
        ['/dev/md127', '--remove', `/dev/disk/by-id/${S}-part1`],
        ['--grow', '/dev/md127', '--raid-devices=4'],
        ['/dev/md127', '--add-spare', `/dev/disk/by-id/${S}-part1`],
      ])
    })
  })

  describe('array-create', () => {
    it('skips an array that already exists', async () => {
      const executor = world({ mdstat: MDSTAT_WITH_R3 })
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md125'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: healthyPvsWithR3(), stderr: '', exitCode: 0 } })
      const outcome = await run(executor, mkPlan([B1, B2, B3], [{ kind: 'array-create', target: 'md/tank-r3' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('creates with explicit --data-offset + name, then pins + update-initramfs', async () => {
      process.env.ANAS_MDADM_CONF = join(dir, 'mdadm.conf')
      // r3 is NOT yet pinned (own.11: a pin that moves no byte runs no reload,
      // so the pre-pin comes only from a conf that lacks it, as on a real node).
      const executor = world({ pins: [['tank-r1', R1_UUID], ['tank-r2', R2_UUID]], mdstat: [MDSTAT_BASE, MDSTAT_WITH_R3] })
      const parts4 = (kernel: string, d: number): PartSpec[] => [
        { name: `${kernel}1`, size: B1_INTERIOR, label: `tank-d${d}-b1` },
        { name: `${kernel}2`, size: B2_INTERIOR, label: `tank-d${d}-b2` },
        { name: `${kernel}3`, size: B3_INTERIOR, label: `tank-d${d}-b3` },
      ]
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, parts4('sdt', 4)), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${V}`), result: { stdout: diskJson('sdu', SIZE_4G, parts4('sdu', 5)), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md125'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      // ident.3: the new array's UUID is read from the device just created.
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md/tank-r3'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/update-initramfs', result: { stdout: '', stderr: '', exitCode: 0 } })

      const outcome = await run(executor, mkPlan([B1_GROWN, B2_CONVERTED, B3], [{ kind: 'array-create', target: 'md/tank-r3' }]), [X, Y, Z, W, V])
      assertStoppedOnlyByR3Gap(outcome)
      const create = executor.calls.find(c => c.command === MDADM && c.args[0] === '--create')!
      assert.deepEqual(create.args, [
        '--create',
        '/dev/md/tank-r3',
        '--run',
        '--level=1',
        '--raid-devices=2',
        '--metadata=1.2',
        '--name=tank-r3',
        '--data-offset=8192s', // 4 MiB for a sub-128GiB member (GT-5 policy)
        '--bitmap=internal',
        `/dev/disk/by-id/${W}-part3`,
        `/dev/disk/by-id/${V}-part3`,
      ])
      // Pinned in mdadm.conf + initramfs refreshed (§2.6).
      const conf = await readFile(join(dir, 'mdadm.conf'), 'utf-8')
      assert.ok(conf.includes(R3_UUID))
      assert.ok(conf.includes('tank-r3'))
      assert.ok(executor.calls.some(c => c.command === '/usr/sbin/update-initramfs'))
    })

    it('a failed initramfs on the new array does NOT halt: the log line is kept, a warning is notified, the expansion continues (own.11)', async () => {
      process.env.ANAS_MDADM_CONF = join(dir, 'mdadm.conf')
      const lines: string[] = []
      const executor = world({ pins: [['tank-r1', R1_UUID], ['tank-r2', R2_UUID]], mdstat: [MDSTAT_BASE, MDSTAT_WITH_R3] })
      const parts4 = (kernel: string, d: number): PartSpec[] => [
        { name: `${kernel}1`, size: B1_INTERIOR, label: `tank-d${d}-b1` },
        { name: `${kernel}2`, size: B2_INTERIOR, label: `tank-d${d}-b2` },
        { name: `${kernel}3`, size: B3_INTERIOR, label: `tank-d${d}-b3` },
      ]
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, parts4('sdt', 4)), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${V}`), result: { stdout: diskJson('sdu', SIZE_4G, parts4('sdu', 5)), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md125'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md/tank-r3'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/update-initramfs', result: { stdout: '', stderr: 'boom', exitCode: 1 } })

      const outcome = await executeExpansion(
        executor,
        { pool: mkPool(), intent: mkIntent([X, Y, Z, W, V]), plan: mkPlan([B1_GROWN, B2_CONVERTED, B3], [{ kind: 'array-create', target: 'md/tank-r3' }]) },
        () => {},
        { intentDir: dir, pollIntervalMs: 1, log: line => lines.push(line) },
      )
      assertStoppedOnlyByR3Gap(outcome)
      assert.ok(lines.includes('ahr.expand pool=tank warn=update-initramfs-failed detail=boom'), 'the existing log line, word for word')
      assert.ok((await readFile(join(dir, 'mdadm.conf'), 'utf8')).includes(R3_UUID), 'the new array is pinned')
      const notify = executor.calls.find(c => c.command === PERL && c.args[3] === 'AHR expansion: the initramfs was not refreshed')
      assert.ok(notify, 'the warning was notified')
      assert.equal(notify.args[2], 'warning')
      assert.equal(
        notify.args[4],
        `AHR pool 'tank' expansion: the new array tank-r3 is pinned in ${join(dir, 'mdadm.conf')}, but the initramfs was not refreshed (boom) — run 'update-initramfs -u' before the next reboot; the expansion continues`,
      )
    })

    it('pins the new array into the mdadmConfPath it is handed, never the env when they differ (own.11)', async () => {
      const envConf = join(dir, 'env-mdadm.conf')
      const givenConf = join(dir, 'given-mdadm.conf')
      // `world` writes the env conf (empty: no pins); the job is handed another.
      process.env.ANAS_MDADM_CONF = envConf
      const executor = world({ pins: [], mdstat: [MDSTAT_BASE, MDSTAT_WITH_R3] })
      const parts4 = (kernel: string, d: number): PartSpec[] => [
        { name: `${kernel}1`, size: B1_INTERIOR, label: `tank-d${d}-b1` },
        { name: `${kernel}2`, size: B2_INTERIOR, label: `tank-d${d}-b2` },
        { name: `${kernel}3`, size: B3_INTERIOR, label: `tank-d${d}-b3` },
      ]
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, parts4('sdt', 4)), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${V}`), result: { stdout: diskJson('sdu', SIZE_4G, parts4('sdu', 5)), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md125'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md/tank-r3'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/update-initramfs', result: { stdout: '', stderr: '', exitCode: 0 } })

      const outcome = await executeExpansion(
        executor,
        { pool: mkPool(), intent: mkIntent([X, Y, Z, W, V]), plan: mkPlan([B1_GROWN, B2_CONVERTED, B3], [{ kind: 'array-create', target: 'md/tank-r3' }]) },
        () => {},
        { intentDir: dir, pollIntervalMs: 1, log: () => {}, mdadmConfPath: givenConf },
      )
      assertStoppedOnlyByR3Gap(outcome)
      assert.ok((await readFile(givenConf, 'utf8')).includes(R3_UUID), 'the pin landed in the path the job was handed')
      assert.equal(await readFile(envConf, 'utf8'), '', 'the env conf was not the file written')
    })

    // own.11: the pin array-create writes can already be there on a resumed
    // expansion (the array is live, its pin is missing — a recovered pin), or
    // the write itself can be refused. Both states are said exactly, and a
    // halt resumes to a completed pin.
    function arrayCreateWorld(mdstat: string | string[], opts: { examineR3?: boolean, initramfs?: number } = {}): MockExecutor {
      process.env.ANAS_MDADM_CONF = join(dir, 'mdadm.conf')
      const executor = world({ pins: [['tank-r1', R1_UUID], ['tank-r2', R2_UUID]], mdstat })
      const parts = (kernel: string, d: number): PartSpec[] => [
        { name: `${kernel}1`, size: B1_INTERIOR, label: `tank-d${d}-b1` },
        { name: `${kernel}2`, size: B2_INTERIOR, label: `tank-d${d}-b2` },
        { name: `${kernel}3`, size: B3_INTERIOR, label: `tank-d${d}-b3` },
      ]
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: { stdout: diskJson('sdt', SIZE_4G, parts('sdt', 4)), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${V}`), result: { stdout: diskJson('sdu', SIZE_4G, parts('sdu', 5)), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md125'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md/tank-r3'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      if (opts.examineR3)
        executor.addFixture({ command: MDADM, args: ['--examine', '--export', `/dev/disk/by-id/${W}-part3`], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      else
        executor.addFixture({ command: MDADM, args: ['--examine', '--export', `/dev/disk/by-id/${W}-part3`], result: { stdout: '', stderr: 'mdadm: No md superblock detected', exitCode: 1 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/update-initramfs', result: { stdout: '', stderr: opts.initramfs ? 'boom' : '', exitCode: opts.initramfs ?? 0 } })
      return executor
    }

    const createStepRun = (executor: MockExecutor, lines: string[], intent?: AhrExpansionIntent) => executeExpansion(
      executor,
      { pool: mkPool(), intent: intent ?? mkIntent([X, Y, Z, W, V]), plan: mkPlan([B1_GROWN, B2_CONVERTED, B3], [{ kind: 'array-create', target: 'md/tank-r3' }]) },
      () => {},
      { intentDir: dir, pollIntervalMs: 1, log: line => lines.push(line) },
    )

    it('a recovered pin: the array is live and its pin is missing — pinned, ONE initramfs, the log says pin=recovered, no --create', async () => {
      const lines: string[] = []
      const executor = arrayCreateWorld(MDSTAT_WITH_R3, { examineR3: true })
      const outcome = await createStepRun(executor, lines)
      assertStoppedOnlyByR3Gap(outcome)
      assert.ok(!executor.calls.some(c => c.command === MDADM && c.args[0] === '--create'), 'the live array is not re-created')
      assert.ok((await readFile(join(dir, 'mdadm.conf'), 'utf8')).includes(R3_UUID), 'the missing pin is written')
      assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/update-initramfs').length, 1, 'one reload for the pin that moved')
      assert.ok(lines.some(l => l.includes('pin=recovered')), 'the log names the recovery')
    })

    it('a recovered pin whose initramfs fails: the expansion continues, the log line and ONE warning are kept', async () => {
      const lines: string[] = []
      const executor = arrayCreateWorld(MDSTAT_WITH_R3, { examineR3: true, initramfs: 1 })
      const outcome = await createStepRun(executor, lines)
      assertStoppedOnlyByR3Gap(outcome)
      assert.ok(lines.includes('ahr.expand pool=tank warn=update-initramfs-failed detail=boom'), 'the existing log line, word for word')
      assert.equal(
        executor.calls.filter(c => c.command === PERL && c.args[3] === 'AHR expansion: the initramfs was not refreshed').length,
        1,
        'exactly one notification',
      )
    })

    it('a refused pin halts the expansion; a resume with the obstacle gone completes the pin and never re-creates the array', async () => {
      // The pin's recovery copy cannot be written (a DIRECTORY at <conf>.bak):
      // the array is created, the step fails, the intent halts — and no reload
      // runs for a pin that never landed.
      await mkdir(join(dir, 'mdadm.conf.bak'))
      const lines: string[] = []
      const executor = arrayCreateWorld([MDSTAT_BASE, MDSTAT_WITH_R3])
      const outcome = await createStepRun(executor, lines)
      assert.equal(outcome.ok, false)
      assert.ok(executor.calls.some(c => c.command === MDADM && c.args[0] === '--create'))
      assert.ok(!executor.calls.some(c => c.command === '/usr/sbin/update-initramfs'), 'nothing was pinned, nothing refreshed')
      const halted = await readIntent('tank', dir)
      assert.equal(halted?.state, 'halted')

      // Resume: the obstacle is gone, the array runs, its pin is missing — the
      // recovered-pin path completes it and the array is NOT built twice.
      await rm(join(dir, 'mdadm.conf.bak'), { recursive: true })
      const resumeLines: string[] = []
      const resume = arrayCreateWorld(MDSTAT_WITH_R3, { examineR3: true })
      const resumed = await createStepRun(resume, resumeLines, halted!)
      assertStoppedOnlyByR3Gap(resumed)
      assert.ok(!resume.calls.some(c => c.command === MDADM && c.args[0] === '--create'), 'the live array is not re-created')
      assert.ok((await readFile(join(dir, 'mdadm.conf'), 'utf8')).includes(R3_UUID), 'the resume completes the pin')
    })
  })

  describe('reshape-wait', () => {
    it('reports progress, continues degraded with exactly ONE error notify, never re-issues', async () => {
      const executor = world({ mdstat: [
        MDSTAT_RESHAPING, // resolve pass
        MDSTAT_RESHAPING,
        mdstatReshapeDegraded('55.0'),
        mdstatReshapeDegraded('80.0'),
        MDSTAT_DONE_DEGRADED,
      ] })
      const outcome = await run(executor, mkPlan([B1_GROWN, B2], [{ kind: 'reshape-wait', target: 'md/tank-r1' }]), [X, Y, Z, W])
      assert.equal(outcome.ok, true, outcome.error)
      assert.ok(progress.some(m => m.includes('10.0%')))
      assert.ok(progress.some(m => m.includes('55.0%') && m.includes('DEGRADED')))
      assert.equal(notifyCalls(executor, 'error').length, 1, 'degraded-during-reshape notifies exactly once')
      // Observation only: no mdadm beyond --detail, ever.
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('FAILS when the array goes inactive mid-wait (GT-8 family)', async () => {
      const executor = world({ mdstat: [MDSTAT_RESHAPING, MDSTAT_RESHAPING, MDSTAT_INACTIVE] })
      const intent = mkIntent([X, Y, Z, W])
      const outcome = await run(executor, mkPlan([B1_GROWN, B2], [{ kind: 'reshape-wait', target: 'md/tank-r1' }]), [X, Y, Z, W], intent)
      assert.equal(outcome.ok, false)
      assert.match(outcome.error!, /INACTIVE/)
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })
  })

  describe('LVM + filesystem tail', () => {
    it('pv-create skips an existing PV and creates a missing one', async () => {
      const withR3 = () => {
        const executor = world({ mdstat: MDSTAT_WITH_R3 })
        executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md125'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
        return executor
      }
      // cr5.pv: the report shows the rest of the pool (r1, r2 in the VG), so
      // the completion check sees what a whole plan leaves.
      const rest = [{ name: '/dev/md127', vg: 'tank', size: R1_BYTES }, { name: '/dev/md126', vg: 'tank', size: GIB }]
      // Already a PV → skip.
      let executor = withR3()
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: pvsJson([...rest, { name: '/dev/md125', vg: null, size: GIB }]), stderr: '', exitCode: 0 } })
      let outcome = await run(executor, mkPlan([B1, B2, B3], [{ kind: 'pv-create', target: 'md/tank-r3' }]), [X, Y, Z])
      assertStoppedOnlyByR3Gap(outcome)
      assert.deepEqual(mutatingCalls(executor), [])
      // Not yet a PV → pvcreate on the resolved kernel device.
      executor = withR3()
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: pvsJson(rest), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/pvcreate', result: { stdout: '', stderr: '', exitCode: 0 } })
      outcome = await run(executor, mkPlan([B1, B2, B3], [{ kind: 'pv-create', target: 'md/tank-r3' }]), [X, Y, Z])
      assertStoppedOnlyByR3Gap(outcome)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/sbin/pvcreate', ...LVM_MIXED_BLOCK_ARGS, '/dev/md125']])
    })

    it('pv-resize skips when the PV already matches the array size', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: pvsJson([{ name: '/dev/md127', vg: 'tank', size: R1_BYTES }, { name: '/dev/md126', vg: 'tank', size: GIB }]), stderr: '', exitCode: 0 } })
      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'pv-resize', target: 'md/tank-r1' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('pv-resize resizes a lagging PV', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: pvsJson([{ name: '/dev/md127', vg: 'tank', size: R1_BYTES - 2 * GIB }, { name: '/dev/md126', vg: 'tank', size: GIB }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/pvresize', result: { stdout: '', stderr: '', exitCode: 0 } })
      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'pv-resize', target: 'md/tank-r1' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/sbin/pvresize', '/dev/md127']])
    })

    it('vg-extend adds only PVs not yet in the VG (skip when all are in)', async () => {
      const base = () => {
        const executor = world({ mdstat: MDSTAT_WITH_R3 })
        executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md125'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
        executor.addFixture({ command: '/usr/sbin/vgextend', result: { stdout: '', stderr: '', exitCode: 0 } })
        return executor
      }
      const plan = mkPlan([B1, B2, B3], [{ kind: 'pv-create', target: 'md/tank-r3' }, { kind: 'vg-extend', target: 'tank' }])
      // Already in the VG → both steps no-ops.
      let executor = base()
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: pvsJson([{ name: '/dev/md127', vg: 'tank', size: R1_BYTES }, { name: '/dev/md126', vg: 'tank', size: GIB }, { name: '/dev/md125', vg: 'tank', size: GIB }]), stderr: '', exitCode: 0 } })
      let outcome = await run(executor, plan, [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor), [])
      // PV exists but unassigned → vgextend (cr.38: the VG is proven the
      // pool's first — its two band PVs are the pool's own arrays).
      executor = base()
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: pvsJson([{ name: '/dev/md/tank-r1', vg: 'tank', size: 2 * GIB }, { name: '/dev/md/tank-r2', vg: 'tank', size: GIB }, { name: '/dev/md125', vg: null, size: GIB }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson(0), stderr: '', exitCode: 0 } })
      outcome = await run(executor, plan, [X, Y, Z])
      // The static report still shows r3 outside the VG after vgextend.
      assertStoppedOnlyByR3Gap(outcome)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/sbin/vgextend', ...LVM_MIXED_BLOCK_ARGS, 'tank', '/dev/md125']])
    })

    it('cr.38: vg-extend refuses a VG named like the pool that is not provably the pool\'s (requirePoolVg) — no vgextend, the expansion halts', async () => {
      const executor = world({ mdstat: MDSTAT_WITH_R3 })
      executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md125'], result: { stdout: exportFor('tank-r3', 'raid1', 2, R3_UUID), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/vgextend', result: { stdout: '', stderr: '', exitCode: 0 } })
      // `tank` the VG is somebody else's: its one PV is a plain partition.
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: pvsJson([{ name: '/dev/sdz1', vg: 'tank', size: 5 * GIB }, { name: '/dev/md125', vg: null, size: GIB }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: JSON.stringify({ report: [{ vg: [{ vg_name: 'tank', pv_count: '1', lv_count: '1', vg_size: String(5 * GIB), vg_free: '0' }] }] }), stderr: '', exitCode: 0 } })
      const plan = mkPlan([B1, B2, B3], [{ kind: 'pv-create', target: 'md/tank-r3' }, { kind: 'vg-extend', target: 'tank' }])
      const outcome = await run(executor, plan, [X, Y, Z])
      assert.equal(outcome.ok, false)
      // cr5.pv fold 1 (review F1): no band array of the pool is a PV of `tank`, so
      // the band-PV read refuses before requirePoolVg is reached (pv-create, step 1).
      assert.match(outcome.error ?? '', /^ANAS could not read LVM's physical volumes: 'pvs' answered, but its report shows none of the band arrays of pool 'tank' \(\/dev\/md127, \/dev\/md126, \/dev\/md125\) in volume group 'tank'/)
      assert.deepEqual(mutatingCalls(executor).filter(c => ['/usr/sbin/vgextend', '/usr/sbin/pvcreate'].includes(c.command)), [], 'the VG was never extended, no PV created')
    })

    it('lv-extend consumes free space; skips when nothing is free', async () => {
      // Free space present → extend.
      let executor = world()
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson(GIB), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/lvextend', result: { stdout: '', stderr: '', exitCode: 0 } })
      let outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'lv-extend', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/sbin/lvextend', ...LVM_MIXED_BLOCK_ARGS, '-l', '+100%FREE', '/dev/tank/tank-vol']])
      // Nothing free → no-op.
      executor = world()
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson(0), stderr: '', exitCode: 0 } })
      outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'lv-extend', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('fs-grow REFUSES when lv-extend is not verified complete', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson(2 * GIB), stderr: '', exitCode: 0 } })
      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'fs-grow', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, false)
      // The whole sentence for THIS cause (the VG still has free space), not
      // the tail both the "still free" and the "free size unread" refusals
      // carry: a substring both share cannot tell the two worlds apart.
      assert.equal(outcome.error, `lv-extend is not complete (VG 'tank' still has 2 GiB free) — refusing to grow the filesystem before its block device`)
      assert.deepEqual(mutatingCalls(executor), [])
    })

    // cr4: an LVM size cell that could not be read (`unknown` in the report)
    // parses to null, never 0 — a 0 there made the three gates below read a
    // failed read as a finished step.
    it('lv-extend with an UNREAD vg_free runs the extend — an unread free size is not "nothing left"', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson('unknown'), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/lvextend', result: { stdout: '', stderr: '', exitCode: 0 } })
      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'lv-extend', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/sbin/lvextend', ...LVM_MIXED_BLOCK_ARGS, '-l', '+100%FREE', '/dev/tank/tank-vol']])
    })

    it('fs-grow REFUSES when vg_free could not be read — it cannot verify lv-extend finished', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson('unknown'), stderr: '', exitCode: 0 } })
      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'fs-grow', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, false)
      assert.equal(outcome.error, `the free space of volume group 'tank' could not be read, so whether lv-extend finished cannot be verified — refusing to grow the filesystem before its block device. Check the pool's expansion in the Hybrid RAID view, then Resume it`)
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('fs-grow with an UNREAD lv_size runs the resize — an unread LV size is not "already grown"', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson(0), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/lvs', result: { stdout: lvsJson('unknown'), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/findmnt', result: { stdout: JSON.stringify({ filesystems: [{ target: '/mnt/anas-ahr/tank', source: '/dev/mapper/tank-tank--vol', fstype: 'btrfs', options: 'rw,relatime' }] }), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: { stdout: btrfsUsageJson(5 * GIB), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/btrfs', result: { stdout: '', stderr: '', exitCode: 0 } })
      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'fs-grow', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/bin/btrfs', 'filesystem', 'resize', 'max', '/mnt/anas-ahr/tank']])
    })

    it('fs-grow runs btrfs resize max LAST — and skips when already grown', async () => {
      const usage = (deviceSize: number) => [
        'Overall:',
        `    Device size:\t\t${deviceSize}`,
        '    Used:\t\t1024',
        `    Free (estimated):\t\t${deviceSize - 4096}\t(min: ${deviceSize - 8192})`,
        '',
      ].join('\n')
      const withTail = (deviceSize: number) => {
        const executor = world()
        executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson(0), stderr: '', exitCode: 0 } })
        executor.addFixture({ command: '/usr/sbin/lvs', result: { stdout: lvsJson(5 * GIB), stderr: '', exitCode: 0 } })
        executor.addFixture({ command: '/usr/bin/findmnt', result: { stdout: JSON.stringify({ filesystems: [{ target: '/mnt/anas-ahr/tank', source: '/dev/mapper/tank-tank--vol', fstype: 'btrfs', options: 'rw,relatime' }] }), stderr: '', exitCode: 0 } })
        executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: { stdout: usage(deviceSize), stderr: '', exitCode: 0 } })
        executor.addFixture({ command: '/usr/bin/btrfs', result: { stdout: '', stderr: '', exitCode: 0 } })
        return executor
      }
      // Already at LV size → skip.
      let executor = withTail(5 * GIB)
      let outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'fs-grow', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor), [])
      // Smaller than the LV → resize max on the MOUNTPOINT.
      executor = withTail(3 * GIB)
      outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'fs-grow', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/bin/btrfs', 'filesystem', 'resize', 'max', '/mnt/anas-ahr/tank']])
    })

    // Bug #3 (code review): findmnt appends the mounted subvolume to a btrfs
    // source (`…-vol[/@data]`) — matching it raw against the mapper path MISSES
    // every §12 subvol-layout pool, so fs-grow deterministically halted with
    // "filesystem is not mounted" on EVERY new pool's expansion.
    it('fs-grow matches a §12 subvol mount whose findmnt source carries [/@data]', async () => {
      const usage = (deviceSize: number): string => [
        'Overall:',
        `    Device size:\t\t${deviceSize}`,
        '    Used:\t\t1024',
        `    Free (estimated):\t\t${deviceSize - 4096}\t(min: ${deviceSize - 8192})`,
        '',
      ].join('\n')
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson(0), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/lvs', result: { stdout: lvsJson(5 * GIB), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/findmnt', result: { stdout: JSON.stringify({ filesystems: [{
        target: '/mnt/anas-ahr/tank',
        source: '/dev/mapper/tank-tank--vol[/@data]', // the real subvol-layout source form
        fstype: 'btrfs',
        options: 'rw,relatime,subvolid=256,subvol=/@data',
      }] }), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: { stdout: usage(3 * GIB), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/btrfs', result: { stdout: '', stderr: '', exitCode: 0 } })

      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'fs-grow', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error) // before the fix: halts "not mounted"
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/bin/btrfs', 'filesystem', 'resize', 'max', '/mnt/anas-ahr/tank']])
    })

    it('fs-grow matches a pool the DAEMON mounted, whose findmnt source is the LV path (b7d06dbf4, node pass F1)', async () => {
      // cr.52r's fd-pinned direct mount (`mount -c … -- /dev/<vg>/<lv>`) does
      // not canonicalise its source, so findmnt reports `/dev/tank/tank-vol`
      // where a boot-time mount reports the mapper name; the grow must find
      // the mount under either spelling (before the fix: "not mounted").
      const usage = (deviceSize: number): string => [
        'Overall:',
        `    Device size:\t\t${deviceSize}`,
        '    Used:\t\t1024',
        `    Free (estimated):\t\t${deviceSize - 4096}\t(min: ${deviceSize - 8192})`,
        '',
      ].join('\n')
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/vgs', result: { stdout: vgsJson(0), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/lvs', result: { stdout: lvsJson(5 * GIB), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/findmnt', result: { stdout: JSON.stringify({ filesystems: [{
        target: '/mnt/anas-ahr/tank',
        source: '/dev/tank/tank-vol[/@data]', // the daemon-mounted spelling
        fstype: 'btrfs',
        options: 'rw,relatime,subvolid=256,subvol=/@data',
      }] }), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: { stdout: usage(3 * GIB), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/btrfs', result: { stdout: '', stderr: '', exitCode: 0 } })

      const outcome = await run(executor, mkPlan([B1, B2], [{ kind: 'fs-grow', target: 'tank-vol' }]), [X, Y, Z])
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/bin/btrfs', 'filesystem', 'resize', 'max', '/mnt/anas-ahr/tank']])
    })
  })

  describe('completion bookkeeping', () => {
    it('clears the intent and sends the before→after info notification', async () => {
      const executor = world()
      const intent = mkIntent([X, Y, Z])
      const outcome = await run(executor, mkPlan([B1, B2], []), [X, Y, Z], intent)
      assert.equal(outcome.ok, true)
      assert.equal(await readIntent('tank', dir), null)
      const info = notifyCalls(executor, 'info')
      assert.equal(info.length, 1)
      assert.match(info[0].args[4], /4 GiB → 6 GiB/)
    })
  })

  // -------------------------------------------------------------------------
  // Issue #4: resuming an expansion while the mdadm reshape is still in flight
  // completed the job in 152 ms on a real 4→5 × 22 TB pool, cleared the intent
  // and reported the PLANNED capacity — so when the kernel finished four days
  // later nothing ran pvresize → lvextend → btrfs resize, and the pool's usable
  // capacity silently never grew. These drive the REAL executor against a
  // reshaping mdstat; a stubbed job queue cannot catch this class.
  // -------------------------------------------------------------------------
  describe('completion invariant — never complete mid-sync (issue #4)', () => {
    // md publishes the GROWN size only when the reshape ENDS (4 members here,
    // 3 data → 6285312 blocks, up from 4190208).
    const MDSTAT_GROWN_IDLE = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sdt1[3] sds1[2] sdr1[1] sdq1[0]
      6285312 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/4] [UUUU]

unused devices: <none>
`
    const GROWN_BYTES = 6285312 * 1024

    /** The LVM/fs tail's fixtures: PV still at the OLD array size. */
    function withTailFixtures(executor: MockExecutor, opts: { lvBytes: number, pvs?: { name: string, vg: string | null, size: number }[] }): MockExecutor {
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: pvsJson(opts.pvs ?? [{ name: '/dev/md127', vg: 'tank', size: R1_BYTES }, { name: '/dev/md126', vg: 'tank', size: 1047552 * 1024 }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/pvresize', result: { stdout: '', stderr: '', exitCode: 0 } })
      // lv-extend sees free space; fs-grow (next read) must see it consumed.
      executor.addFixture({ command: '/usr/sbin/vgs', results: [
        { stdout: vgsJson(GIB), stderr: '', exitCode: 0 },
        { stdout: vgsJson(0), stderr: '', exitCode: 0 },
      ] })
      executor.addFixture({ command: '/usr/sbin/lvextend', result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/lvs', result: { stdout: lvsJson(opts.lvBytes), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/findmnt', result: { stdout: JSON.stringify({ filesystems: [{ target: '/mnt/anas-ahr/tank', source: '/dev/mapper/tank-tank--vol', fstype: 'btrfs', options: 'rw,relatime' }] }), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: { stdout: btrfsUsageJson(3 * GIB), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/btrfs', result: { stdout: '', stderr: '', exitCode: 0 } })
      return executor
    }

    it('THE BUG: an empty resume plan holds for the in-flight reshape, then delivers the tail', async () => {
      // mdstat reads: 1 invariant check, 2 reshape-wait resolve, 3 first poll
      // (still reshaping), 4+ idle with the grown size.
      const executor = withTailFixtures(
        world({ mdstat: [MDSTAT_RESHAPING, MDSTAT_RESHAPING, MDSTAT_RESHAPING, MDSTAT_GROWN_IDLE] }),
        { lvBytes: 6 * GIB },
      )
      const intent = mkIntent([X, Y, Z, W])
      await writeIntent('tank', intent, { dir })
      const intentPath = join(dir, 'tank.json')
      const intentPresentDuringWait: boolean[] = []

      // The plan a mid-reshape resume recomputes: the new disk is ALREADY an
      // md member, so §2.3 has nothing left to plan — not even a reshape-wait.
      const outcome = await executeExpansion(
        executor,
        { pool: mkPool(), intent, plan: mkPlan([B1_GROWN, B2], []) },
        (m) => {
          progress.push(m)
          if (m.includes('reshape'))
            intentPresentDuringWait.push(existsSync(intentPath))
        },
        { intentDir: dir, pollIntervalMs: 1, log: () => {} },
      )

      assert.equal(outcome.ok, true, outcome.error)
      // Before the fix this returned instantly with ZERO steps.
      assert.deepEqual(outcome.steps.map(s => s.kind), [
        'reshape-wait',
        'pv-create',
        'pv-resize',
        'vg-extend',
        'lv-extend',
        'fs-grow',
      ])
      assert.ok(intentPresentDuringWait.length > 0, 'the job actually waited on the reshape')
      assert.ok(intentPresentDuringWait.every(Boolean), 'the intent survived the whole in-flight reshape')
      assert.ok(progress.some(m => m.includes('reshape tank-r1') && m.includes('10.0%')), 'reshape progress is reported during the wait')

      // The size-dependent steps ran only AFTER mdstat flipped to idle (read 4).
      const firstResize = executor.calls.findIndex(c => c.command === '/usr/sbin/pvresize')
      assert.ok(firstResize > 0, 'pvresize ran')
      const mdstatReadsBefore = executor.calls.slice(0, firstResize).filter(c => c.command === '/usr/bin/cat').length
      assert.ok(mdstatReadsBefore >= 4, `no size-dependent step ran before md published the grown size (${mdstatReadsBefore} mdstat reads)`)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [
        ['/usr/sbin/pvresize', '/dev/md127'],
        ['/usr/sbin/lvextend', ...LVM_MIXED_BLOCK_ARGS, '-l', '+100%FREE', '/dev/tank/tank-vol'],
        ['/usr/bin/btrfs', 'filesystem', 'resize', 'max', '/mnt/anas-ahr/tank'],
      ])
      // Only NOW is the expansion over.
      assert.equal(await readIntent('tank', dir), null)
      assert.ok(GROWN_BYTES > R1_BYTES) // the fixture really does grow
    })

    // --- cr.38 session B: the guard's seams (WAVE3-DESIGN §3.2, §4.3) --------

    it('cr.38: the run gives its locks back for the md wait and re-gates before every act step after it', async () => {
      const executor = withTailFixtures(
        world({ mdstat: [MDSTAT_RESHAPING, MDSTAT_RESHAPING, MDSTAT_RESHAPING, MDSTAT_GROWN_IDLE] }),
        { lvBytes: 6 * GIB },
      )
      const intent = mkIntent([X, Y, Z, W])
      await writeIntent('tank', intent, { dir })
      const trace: string[] = []
      const mutations = () => mutatingCalls(executor).length
      const outcome = await executeExpansion(executor, { pool: mkPool(), intent, plan: mkPlan([B1_GROWN, B2], []) }, (m) => {
        progress.push(m)
      }, {
        intentDir: dir,
        pollIntervalMs: 1,
        log: () => {},
        hooks: {
          release: () => {
            trace.push(`release before any wait progress: ${!progress.some(m => m.includes('%'))}`)
          },
          reguard: async () => {
            trace.push(`reguard before mutation ${mutations() + 1}`)
            return mkPool()
          },
          reacquire: async () => {
            trace.push('reacquire')
          },
        },
      })
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(outcome.steps.map(s => s.kind), ['reshape-wait', 'pv-create', 'pv-resize', 'vg-extend', 'lv-extend', 'fs-grow'])
      assert.deepEqual(trace, [
        'release before any wait progress: true', // reshape-wait: md does the work
        'reguard before mutation 1', // pv-create (a no-op here: the PV exists)
        'reguard before mutation 1', // pv-resize → pvresize
        'reguard before mutation 2', // vg-extend (a no-op)
        'reguard before mutation 2', // lv-extend → lvextend
        'reguard before mutation 3', // fs-grow → btrfs resize
        'reacquire', // the verdict and the intent's clearing
      ])
      assert.ok(progress.some(m => m.includes('%')), 'the wait did report progress')
      assert.equal(await readIntent('tank', dir), null)
    })

    it('cr.38: a refusal at the reguard before a planned act step halts the expansion — the refusal is the cause, nothing after it runs', async () => {
      const executor = world()
      const intent = mkIntent([X, Y, Z])
      await writeIntent('tank', intent, { dir })
      const refusal = new GuardRefusalError({ status: 409, code: 'STATE_CHANGED', message: 'AHR pool \'tank\' changed since you confirmed' })
      const outcome = await executeExpansion(executor, { pool: mkPool(), intent, plan: mkPlan([B1, B2], [{ kind: 'pv-resize', target: 'md/tank-r1' }, { kind: 'lv-extend', target: 'tank-vol' }]) }, () => {}, {
        intentDir: dir,
        pollIntervalMs: 1,
        log: () => {},
        hooks: { release: () => {}, reguard: async () => Promise.reject(refusal), reacquire: async () => {} },
      })
      assert.equal(outcome.ok, false)
      assert.equal(outcome.cause, refusal)
      assert.deepEqual(outcome.steps.map(s => `${s.kind} ${s.status}`), ['pv-resize failed', 'lv-extend pending'])
      assert.deepEqual(mutatingCalls(executor), [])
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    it('cr.38: a refusal at the reguard after the wait halts the expansion before the next act — the steps after it never run, the refusal is the cause', async () => {
      const executor = withTailFixtures(
        world({ mdstat: [MDSTAT_RESHAPING, MDSTAT_RESHAPING, MDSTAT_RESHAPING, MDSTAT_GROWN_IDLE] }),
        { lvBytes: 6 * GIB },
      )
      const intent = mkIntent([X, Y, Z, W])
      await writeIntent('tank', intent, { dir })
      const refusal = new GuardRefusalError({ status: 409, code: 'CONFLICT', message: 'Cannot expand: array tank-r1 is degraded.' })
      const outcome = await executeExpansion(executor, { pool: mkPool(), intent, plan: mkPlan([B1_GROWN, B2], []) }, () => {}, {
        intentDir: dir,
        pollIntervalMs: 1,
        log: () => {},
        hooks: { release: () => {}, reguard: async () => Promise.reject(refusal), reacquire: async () => {} },
      })
      assert.equal(outcome.ok, false)
      assert.equal(outcome.cause, refusal, 'the refusal itself, so the job keeps its code')
      assert.deepEqual(outcome.steps.map(s => `${s.kind} ${s.status}`), ['reshape-wait done', 'pv-create failed', 'pv-resize pending', 'vg-extend pending', 'lv-extend pending', 'fs-grow pending'])
      assert.deepEqual(mutatingCalls(executor), [], 'nothing after the wait was acted on')
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    it('a plan that already contains its reshape-wait behaves exactly as before (nothing appended)', async () => {
      const executor = world({ mdstat: [MDSTAT_RESHAPING, MDSTAT_RESHAPING, MDSTAT_GROWN_IDLE] })
      const intent = mkIntent([X, Y, Z, W])
      await writeIntent('tank', intent, { dir })
      const outcome = await run(executor, mkPlan([B1_GROWN, B2], [{ kind: 'reshape-wait', target: 'md/tank-r1' }]), [X, Y, Z, W], intent)
      assert.equal(outcome.ok, true, outcome.error)
      // The invariant read finds every array idle → a pure no-op read.
      assert.deepEqual(outcome.steps.map(s => s.kind), ['reshape-wait'])
      assert.deepEqual(mutatingCalls(executor), [])
      assert.equal(await readIntent('tank', dir), null)
    })

    it('a queued (DELAYED) sync holds completion too', async () => {
      const delayed = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]
      \tresync=DELAYED

md127 : active raid5 sdt1[3] sds1[2] sdr1[1] sdq1[0]
      6285312 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/4] [UUUU]

unused devices: <none>
`
      const executor = withTailFixtures(world({ mdstat: [delayed, delayed, MDSTAT_GROWN_IDLE] }), {
        lvBytes: 6 * GIB,
        // r2's PV is already created and at size — only r1's grew.
        pvs: [
          { name: '/dev/md127', vg: 'tank', size: R1_BYTES },
          { name: '/dev/md126', vg: 'tank', size: 1047552 * 1024 },
        ],
      })
      const intent = mkIntent([X, Y, Z, W])
      await writeIntent('tank', intent, { dir })
      const outcome = await run(executor, mkPlan([B1_GROWN, B2], []), [X, Y, Z, W], intent)
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(outcome.steps.map(s => s.kind), ['reshape-wait', 'pv-create', 'pv-resize', 'vg-extend', 'lv-extend', 'fs-grow'])
      assert.equal(outcome.steps[0].target, 'md/tank-r2', 'the DELAYED band is the one held on')
      assert.equal(await readIntent('tank', dir), null)
    })

    it('a scrub (md check) is NOT a hold — it cannot change the array size', async () => {
      const checking = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]
      [==>..................]  check = 12.0% (251412/2095104) finish=300.0min speed=10240K/sec

unused devices: <none>
`
      const executor = world({ mdstat: checking })
      const intent = mkIntent([X, Y, Z])
      await writeIntent('tank', intent, { dir })
      const outcome = await run(executor, mkPlan([B1, B2], []), [X, Y, Z], intent)
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(outcome.steps, [])
      assert.equal(await readIntent('tank', dir), null)
    })
  })

  describe('delivered-capacity verification (issue #4)', () => {
    it('reports the MEASURED capacity, not the plan projection', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/lvs', result: { stdout: lvsJson(6 * GIB - 512 * MIB), stderr: '', exitCode: 0 } })
      const lines: string[] = []
      const intent = mkIntent([X, Y, Z]) // plan projects 6 GiB usable
      await writeIntent('tank', intent, { dir })

      const outcome = await executeExpansion(
        executor,
        { pool: mkPool(), intent, plan: mkPlan([B1, B2], []) },
        () => {},
        { intentDir: dir, pollIntervalMs: 1, log: line => lines.push(line) },
      )
      assert.equal(outcome.ok, true, outcome.error)
      const info = notifyCalls(executor, 'info')
      assert.equal(info.length, 1)
      assert.match(info[0].args[4], /4 GiB → 5\.5 GiB/, 'the measured figure, not the planned 6 GiB')
      const complete = lines.find(l => l.includes('status=complete'))!
      assert.match(complete, /usable=4294967296->5905580032/)
      assert.match(complete, /capacity=measured/)
      assert.match(complete, /planned=6442450944/)
      assert.equal(await readIntent('tank', dir), null)
    })

    it('a material shortfall HALTS instead of completing — the intent survives', async () => {
      const executor = world()
      // Every step reported done, but the volume is still 2 GiB short of plan.
      executor.addFixture({ command: '/usr/sbin/lvs', result: { stdout: lvsJson(4 * GIB), stderr: '', exitCode: 0 } })
      const intent = mkIntent([X, Y, Z])
      await writeIntent('tank', intent, { dir })

      const outcome = await run(executor, mkPlan([B1, B2], []), [X, Y, Z], intent)
      assert.equal(outcome.ok, false)
      assert.match(outcome.error!, /delivered 4 GiB .* projected 6 GiB — 2 GiB short/)
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
      assert.equal(notifyCalls(executor, 'info').length, 0, 'completion is NOT declared')
      assert.equal(notifyCalls(executor, 'error').length, 1)
    })

    it('layout overhead (data offsets + LVM rounding) is NOT a shortfall', async () => {
      const executor = world()
      // 6 GiB planned, delivered short by the §2.6 data offsets + LVM slack.
      executor.addFixture({ command: '/usr/sbin/lvs', result: { stdout: lvsJson(6 * GIB - 200 * MIB), stderr: '', exitCode: 0 } })
      const intent = mkIntent([X, Y, Z])
      await writeIntent('tank', intent, { dir })
      const outcome = await run(executor, mkPlan([B1, B2], []), [X, Y, Z], intent)
      assert.equal(outcome.ok, true, outcome.error)
      assert.equal(await readIntent('tank', dir), null)
    })
  })

  // -------------------------------------------------------------------------
  // cr5.pv: the LVM steps of an expansion halted between a band's build and the
  // filesystem growth. The LVM reports are the stunt-node captures of that
  // pool in its three states (fixtures/ahr/lvm-expand-halted.PROVENANCE.md:
  // `gtexpand` renamed `tank`; md127 = band 1, md126 = band 2, this world's
  // kernel names). The state AFTER `lvextend` was not captured: the chain test
  // derives it from P3 and says so.
  // -------------------------------------------------------------------------
  describe('cr5.pv: the LVM steps a halted expansion still owes', () => {
    const FIXTURES = join(import.meta.dirname, '../../fixtures/ahr')
    const lvm = (state: 'p1' | 'p2' | 'p3', cmd: 'pvs' | 'vgs' | 'lvs') => readFileSync(join(FIXTURES, `lvm-expand-halted-${state}-${cmd}.json`), 'utf8')
    const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 })
    const P1_LV_BYTES = 2139095040 // lvs in P1-P3: the volume before any lv-extend
    /** The topology read names each band's kernel device, which is how the captures name the PVs. */
    const livePool = (): AhrPool => ({ ...mkPool(), arrays: mkPool().arrays.map(a => ({ ...a, kernelName: a.band === 1 ? 'md127' : 'md126' })) })
    const runOn = (executor: MockExecutor, plan: AhrExpansionPlan, afterUsableBytes: number) =>
      executeExpansion(
        executor,
        { pool: livePool(), intent: mkIntent([X, Y, Z], { after: { ...CAP, usableBytes: afterUsableBytes } }), plan },
        (m) => { progress.push(m) },
        { intentDir: dir, pollIntervalMs: 1, log: () => {} },
      )
    /**
     * The world whose LVM reports follow what the run did: it starts in the
     * captured state `start` and moves on as LVM would, P1 -> (pvcreate) P2 ->
     * (vgextend) P3 -> (lvextend) grown. The grown state was not captured: it
     * is P3 with vg_free 0 and the LV as big as the VG (derived).
     */
    function lvmWorld(start: 'p1' | 'p2' | 'p3'): MockExecutor {
      const executor = world()
      const grown = {
        vgs: lvm('p3', 'vgs').replace('"vg_free":"6421479424"', '"vg_free":"0"'),
        lvs: lvm('p3', 'lvs').replace('"lv_size":"2139095040"', '"lv_size":"8560574464"'),
      }
      const reports: Record<string, 'pvs' | 'vgs' | 'lvs'> = { '/usr/sbin/pvs': 'pvs', '/usr/sbin/vgs': 'vgs', '/usr/sbin/lvs': 'lvs' }
      for (const cmd of [...Object.keys(reports), '/usr/sbin/pvcreate', '/usr/sbin/vgextend', '/usr/sbin/lvextend'])
        executor.addFixture({ command: cmd, result: ok('') })
      const ran = (cmd: string) => executor.calls.some(c => c.command === cmd)
      const base = executor.exec.bind(executor)
      executor.exec = async (command, args, opts) => {
        const result = await base(command, args, opts)
        const report = reports[command]
        if (!report)
          return result
        if (ran('/usr/sbin/lvextend') && report !== 'pvs')
          return ok(grown[report])
        const state = ran('/usr/sbin/vgextend') ? 'p3' : ran('/usr/sbin/pvcreate') ? 'p2' : start
        return ok(lvm(state, report))
      }
      executor.addFixture({ command: '/usr/bin/findmnt', result: ok(JSON.stringify({ filesystems: [{ target: '/mnt/anas-ahr/tank', source: '/dev/mapper/tank-tank--vol', fstype: 'btrfs', options: 'rw,relatime' }] })) })
      executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: ok(btrfsUsageJson(P1_LV_BYTES)) })
      executor.addFixture({ command: '/usr/bin/btrfs', result: ok('') })
      return executor
    }
    const tail = (kinds: AhrExpansionStep['kind'][]) => mkPlan([B1, B2], kinds.map(kind => ({
      kind,
      target: kind === 'pv-create' ? 'md/tank-r2' : kind === 'vg-extend' ? 'tank' : 'tank-vol',
    })))

    it('P2: vg-extend adds the band array whose PV is outside the VG, with no pv-create in the plan', async () => {
      const executor = lvmWorld('p2')
      await writeIntent('tank', mkIntent([X, Y, Z]), { dir })
      const outcome = await runOn(executor, tail(['vg-extend']), P1_LV_BYTES)
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/sbin/vgextend', ...LVM_MIXED_BLOCK_ARGS, 'tank', '/dev/md126']])
    })

    it('rule 2: vg-extend never takes a band array\'s PV out of another volume group; it halts naming it', async () => {
      const executor = world()
      // P2's capture with md126's PV put in a VG `other` (derived: not captured).
      executor.addFixture({ command: '/usr/sbin/pvs', result: ok(lvm('p2', 'pvs').replace('"pv_name":"/dev/md126", "vg_name":""', '"pv_name":"/dev/md126", "vg_name":"other"')) })
      executor.addFixture({ command: '/usr/sbin/vgs', result: ok(lvm('p2', 'vgs')) })
      executor.addFixture({ command: '/usr/sbin/vgextend', result: ok('') })
      await writeIntent('tank', mkIntent([X, Y, Z]), { dir })
      const outcome = await runOn(executor, tail(['vg-extend', 'lv-extend', 'fs-grow']), P1_LV_BYTES)
      assert.equal(outcome.ok, false)
      assert.equal(outcome.error, `LVM reports the physical volume on band array md/tank-r2 (/dev/md126) in volume group 'other', not in the pool's volume group 'tank'. `
      + `ANAS never takes a physical volume out of another volume group, so it did not run vgextend. `
      + `Check with 'pvs': if that volume group keeps nothing on the band array, remove the physical volume from it (vgreduce other /dev/md126), then Resume the expansion; otherwise Abandon the expansion.`)
      assert.deepEqual(mutatingCalls(executor), [])
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    it('rule 4 (the small-band case): a band array with no PV is never reported complete, even inside the capacity margin', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/pvs', result: ok(lvm('p1', 'pvs')) })
      executor.addFixture({ command: '/usr/sbin/lvs', result: ok(lvm('p1', 'lvs')) })
      const intent = mkIntent([X, Y, Z], { after: { ...CAP, usableBytes: P1_LV_BYTES + 512 * MIB } })
      await writeIntent('tank', intent, { dir })
      // 512 MiB short: inside plannedCapacityMarginBytes, so only rule 4 stops it.
      const outcome = await executeExpansion(executor, { pool: livePool(), intent, plan: mkPlan([B1, B2], []) }, () => {}, { intentDir: dir, pollIntervalMs: 1, log: () => {} })
      assert.equal(outcome.ok, false)
      assert.equal(outcome.error, `ANAS did not report the expansion of pool 'tank' complete: LVM reports no physical volume on band array md/tank-r2 (/dev/md126), `
      + `so the pool volume cannot use that band. Resume the expansion: ANAS plans the LVM steps still owed from what LVM reports.`)
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
      assert.equal(notifyCalls(executor, 'info').length, 0, 'completion is NOT declared')
    })

    it('rule 4: a band array whose PV is in no volume group is never reported complete', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/pvs', result: ok(lvm('p2', 'pvs')) })
      executor.addFixture({ command: '/usr/sbin/lvs', result: ok(lvm('p2', 'lvs')) })
      await writeIntent('tank', mkIntent([X, Y, Z]), { dir })
      const outcome = await runOn(executor, mkPlan([B1, B2], []), P1_LV_BYTES)
      assert.equal(outcome.ok, false)
      assert.equal(outcome.error, `ANAS did not report the expansion of pool 'tank' complete: LVM reports the physical volume on band array md/tank-r2 (/dev/md126) in no volume group, `
      + `so the pool volume cannot use that band. Resume the expansion: ANAS plans the LVM steps still owed from what LVM reports.`)
    })

    it('rule 4 + 5: an unreadable pvs at completion is never "nothing owed": the expansion halts naming the command', async () => {
      const executor = world()
      executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: '', stderr: '  Locking failed\n', exitCode: 5 } })
      executor.addFixture({ command: '/usr/sbin/lvs', result: ok(lvm('p3', 'lvs')) })
      await writeIntent('tank', mkIntent([X, Y, Z]), { dir })
      const outcome = await runOn(executor, mkPlan([B1, B2], []), P1_LV_BYTES)
      assert.equal(outcome.ok, false)
      assert.equal(outcome.error, `ANAS could not read LVM's physical volumes: 'pvs' exited 5 (Locking failed). `
      + `Without that report ANAS cannot tell whether every band array of pool 'tank' has its physical volume in the pool's volume group, so it did not report the expansion complete. `
      + `Run 'pvs' on the node to see why, fix it, then Resume the expansion.`)
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    /**
     * Fold 1: lv-extend ran (by hand here) and fs-grow did not. The reads after
     * lvextend are derived from P3 (vg_free 0, the LV as big as the VG, both band
     * PVs full); `btrfs filesystem usage -b` is the captured
     * fixtures/ahr/btrfs-usage.txt with its `Device size` set to the size under
     * test (derived).
     */
    function afterLvextendWorld(fsDeviceBytes: number): MockExecutor {
      const executor = world()
      const full = lvm('p3', 'pvs').replace('"pv_free":"2139095040"', '"pv_free":"0"').replace('"pv_free":"4282384384"', '"pv_free":"0"')
      executor.addFixture({ command: '/usr/sbin/pvs', result: ok(full) })
      executor.addFixture({ command: '/usr/sbin/vgs', result: ok(lvm('p3', 'vgs').replace('"vg_free":"6421479424"', '"vg_free":"0"')) })
      executor.addFixture({ command: '/usr/sbin/lvs', result: ok(lvm('p3', 'lvs').replace('"lv_size":"2139095040"', '"lv_size":"8560574464"')) })
      executor.addFixture({ command: '/usr/bin/findmnt', result: ok(JSON.stringify({ filesystems: [{ target: '/mnt/anas-ahr/tank', source: '/dev/mapper/tank-tank--vol', fstype: 'btrfs', options: 'rw,relatime' }] })) })
      const usage = readFileSync(join(FIXTURES, 'btrfs-usage.txt'), 'utf8').replace(/(Device size:\s+)\d+/, `$1${fsDeviceBytes}`)
      executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: ok(usage) })
      executor.addFixture({ command: '/usr/bin/btrfs', result: ok('') })
      return executor
    }

    it('fold 1: the fs-grow a Resume plans alone grows a filesystem still at its old size, then completes', async () => {
      const executor = afterLvextendWorld(P1_LV_BYTES)
      await writeIntent('tank', mkIntent([X, Y, Z]), { dir })
      const outcome = await runOn(executor, tail(['fs-grow']), 8 * GIB)
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [['/usr/bin/btrfs', 'filesystem', 'resize', 'max', '/mnt/anas-ahr/tank']])
      assert.equal(await readIntent('tank', dir), null)
    })

    it('fold 1: the same fs-grow on a filesystem that already fills its volume is a no-op, and the run completes', async () => {
      const executor = afterLvextendWorld(8560574464)
      await writeIntent('tank', mkIntent([X, Y, Z]), { dir })
      const outcome = await runOn(executor, tail(['fs-grow']), 8 * GIB)
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor), [])
      assert.equal(await readIntent('tank', dir), null)
    })

    it('rule 1: the plan a Resume derives in P1 runs pv-create, vg-extend, lv-extend, fs-grow and completes', async () => {
      const executor = lvmWorld('p1')
      await writeIntent('tank', mkIntent([X, Y, Z]), { dir })
      const outcome = await runOn(executor, tail(['pv-create', 'vg-extend', 'lv-extend', 'fs-grow']), 8 * GIB)
      assert.equal(outcome.ok, true, outcome.error)
      assert.deepEqual(mutatingCalls(executor).map(c => [c.command, ...c.args]), [
        ['/usr/sbin/pvcreate', ...LVM_MIXED_BLOCK_ARGS, '/dev/md126'],
        ['/usr/sbin/vgextend', ...LVM_MIXED_BLOCK_ARGS, 'tank', '/dev/md126'],
        ['/usr/sbin/lvextend', ...LVM_MIXED_BLOCK_ARGS, '-l', '+100%FREE', '/dev/tank/tank-vol'],
        ['/usr/bin/btrfs', 'filesystem', 'resize', 'max', '/mnt/anas-ahr/tank'],
      ])
      assert.equal(await readIntent('tank', dir), null)
    })
  })

  describe('executeReplace (one-band member, live disk)', () => {
    it('runs the full sequence: partition → add → replace --with → wait → remove → residual plan → retire', async () => {
      const executor = world({ mdstat: [
        MDSTAT_BASE, // phase-2 resolve
        MDSTAT_REPLACE_RUNNING, // wait poll 1
        MDSTAT_REPLACE_DONE, // wait poll 2 → old faulty, idle
        MDSTAT_REPLACE_DONE, // post-wait re-resolve (old still listed (F) → --remove)
      ] })
      // Incoming disk N: bare at first, partitioned after sgdisk.
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${N}`), results: [
        { stdout: diskJson('sdv', SIZE_2G, []), stderr: '', exitCode: 0 },
        { stdout: diskJson('sdv', SIZE_2G, [{ name: 'sdv1', size: B1_CLAMPED_2G, label: 'tank-d4-b1' }]), stderr: '', exitCode: 0 },
      ] })
      const tree = { blockdevices: Object.values(DISK_PARTS).map(d => ({
        name: d.kernel,
        type: 'disk',
        size: d.size,
        children: d.parts.map(p => ({ name: p.name, type: 'part', size: p.size, partlabel: p.label })),
      })) }
      executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: JSON.stringify(tree), stderr: '', exitCode: 0 } })
      // cr.57: the retired slice still carries tank-r1's superblock — the
      // pool's to zero, and the disk the pool's to zap.
      executor.addFixture({ command: MDADM, args: ['--examine', '--export', `/dev/disk/by-id/${X}-part1`], result: { stdout: exportFor('tank-r1', 'raid5', 3, R1_UUID), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })

      // The REAL planner produces the residual plan (§2.3): a pure same-shape
      // swap → only the partition step for the incoming disk.
      const plan = planExpansion({
        poolName: 'tank',
        tier: 'ahr1',
        existingBands: [
          { band: 1, startBytes: 0, endBytes: 2 * GIB, level: 'raid5', members: [X, Y, Z] },
          { band: 2, startBytes: 2 * GIB, endBytes: 3 * GIB, level: 'raid1', members: [Y, Z] },
        ],
        approvedDisks: [{ id: N, usableBytes: SIZE_2G }, { id: Y, usableBytes: SIZE_3G }, { id: Z, usableBytes: SIZE_3G }],
        replaced: { oldDiskId: X, newDiskId: N },
      })
      assert.deepEqual(plan.steps.map(s => s.kind), ['partition'])

      const intent = mkIntent([N, Y, Z], { trigger: 'replace-disk', replacedDisk: X, replacementDisk: N })
      const outcome = await executeReplace(
        executor,
        { pool: mkPool(), intent, plan, oldDiskId: X, newDiskId: N },
        () => {},
        { intentDir: dir, pollIntervalMs: 1, log: () => {} },
      )
      assert.equal(outcome.ok, true, outcome.error)

      const muts = mutatingCalls(executor).map(c => [c.command, ...c.args])
      assert.deepEqual(muts, [
        // Exact size — N's raw leaves room past the rounded boundary; the
        // §2.5 slack stays unpartitioned (no clamp-to-end spill).
        [SGDISK, '-n', '1:1M:+2047M', '-t', '1:FD00', '-c', '1:tank-d4-b1', `/dev/disk/by-id/${N}`],
        [MDADM, '/dev/md127', '--add', `/dev/disk/by-id/${N}-part1`],
        [MDADM, '/dev/md127', '--replace', '/dev/sdq1', '--with', `/dev/disk/by-id/${N}-part1`],
        [MDADM, '/dev/md127', '--remove', '/dev/sdq1'],
        [MDADM, '--zero-superblock', `/dev/disk/by-id/${X}-part1`],
        [SGDISK, '--zap-all', `/dev/disk/by-id/${X}`],
      ])
      // Intent cleared by the residual executeExpansion completion.
      assert.equal(await readIntent('tank', dir), null)
    })

    it('cr.38: re-gates before the partition, each band\'s swap and the detach; gives the locks back for the copy; re-acquires for the retire', async () => {
      const executor = world({ mdstat: [MDSTAT_BASE, MDSTAT_REPLACE_RUNNING, MDSTAT_REPLACE_DONE, MDSTAT_REPLACE_DONE] })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${N}`), results: [
        { stdout: diskJson('sdv', SIZE_2G, []), stderr: '', exitCode: 0 },
        { stdout: diskJson('sdv', SIZE_2G, [{ name: 'sdv1', size: B1_CLAMPED_2G, label: 'tank-d4-b1' }]), stderr: '', exitCode: 0 },
      ] })
      const tree = { blockdevices: Object.values(DISK_PARTS).map(d => ({
        name: d.kernel,
        type: 'disk',
        size: d.size,
        children: d.parts.map(p => ({ name: p.name, type: 'part', size: p.size, partlabel: p.label })),
      })) }
      executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: JSON.stringify(tree), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })
      const plan = planExpansion({
        poolName: 'tank',
        tier: 'ahr1',
        existingBands: [
          { band: 1, startBytes: 0, endBytes: 2 * GIB, level: 'raid5', members: [X, Y, Z] },
          { band: 2, startBytes: 2 * GIB, endBytes: 3 * GIB, level: 'raid1', members: [Y, Z] },
        ],
        approvedDisks: [{ id: N, usableBytes: SIZE_2G }, { id: Y, usableBytes: SIZE_3G }, { id: Z, usableBytes: SIZE_3G }],
        replaced: { oldDiskId: X, newDiskId: N },
      })
      const intent = mkIntent([N, Y, Z], { trigger: 'replace-disk', replacedDisk: X, replacementDisk: N })
      const trace: string[] = []
      const mutations = () => mutatingCalls(executor).length
      const outcome = await executeReplace(executor, { pool: mkPool(), intent, plan, oldDiskId: X, newDiskId: N }, () => {}, {
        intentDir: dir,
        pollIntervalMs: 1,
        log: () => {},
        hooks: {
          release: () => {
            trace.push(`release after mutation ${mutations()}`)
          },
          reguard: async () => {
            trace.push(`reguard before mutation ${mutations() + 1}`)
            return mkPool()
          },
          reacquire: async () => {
            trace.push(`reacquire before mutation ${mutations() + 1}`)
          },
        },
      })
      assert.equal(outcome.ok, true, outcome.error)
      // Mutations: 1 sgdisk (partition N), 2 --add, 3 --replace --with,
      // 4 --remove, 5 --zero-superblock, 6 --zap-all.
      assert.deepEqual(trace, [
        'reguard before mutation 1', // phase 1: partition the incoming disk
        'reguard before mutation 2', // band 1's swap
        'release after mutation 3', // the copy is md's
        'reguard before mutation 4', // detach the outgoing member
        'reguard before mutation 5', // the residual plan's partition step (a no-op now)
        'reacquire before mutation 5', // the expansion's verdict and its intent cleared
        'reacquire before mutation 5', // the retire, with no intent left to re-gate
      ])
    })

    it('cr5 C1: the band fails during the replace copy (no sync line, the outgoing member faulty): halted, never "complete"', async () => {
      // Without the band-lost check the wait returns here (the old member reads
      // faulty), the residual plan is empty, and the replace clears the intent
      // and announces completion on a band that has failed.
      const BROKEN = MDSTAT_REPLACE_DONE.replace('md127 : active raid5 sdv1[3] sds1[2] sdr1[1] sdq1[0](F)', 'md127 : broken raid5 sdv1[3] sds1[2] sdr1[1](F) sdq1[0](F)').replace('[3/3] [UUU]', '[3/1] [__U]')
      assert.notEqual(BROKEN, MDSTAT_REPLACE_DONE)
      const executor = world({ mdstat: [MDSTAT_BASE, BROKEN] })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${N}`), result: { stdout: diskJson('sdv', SIZE_2G, [{ name: 'sdv1', size: B1_CLAMPED_2G, label: 'tank-d4-b1' }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })
      const intent = mkIntent([N, Y, Z], { trigger: 'replace-disk', replacedDisk: X, replacementDisk: N })
      await writeIntent('tank', intent, { dir })
      const outcome = await executeReplace(executor, { pool: mkPool(), intent, plan: mkPlan([B1, B2], []), oldDiskId: X, newDiskId: N }, () => {}, { intentDir: dir, pollIntervalMs: 1, log: () => {} })
      assert.equal(outcome.ok, false)
      assert.match(outcome.error ?? '', /^array tank-r1 lost more members than it can rebuild from while ANAS waited on it \(1 of 3 in sync\)/)
      assert.equal((await readIntent('tank', dir))?.state, 'halted', 'the intent is halted, never cleared')
      const notices = executor.calls.filter(c => c.command === PERL).map(c => c.args.slice(2).join(' | '))
      assert.equal(notices.length, 1, notices.join(' || '))
      assert.match(notices[0], /^error \| AHR expansion halted: tank \| /)
      assert.match(notices[0], /The expansion is halted and the pool is NOT usable as it stands: recover the array first, then Resume or Abandon the expansion\.$/)
      assert.ok(!notices[0].includes('(usable)'))
    })

    it('cr5 C1: the band fails during an expansion\'s reshape wait: halted with the band-lost notice, nothing more run', { timeout: 20_000 }, async () => {
      const BROKEN_MID_RESHAPE = MDSTAT_RESHAPING.replace(/md127 : [^\n]*\n[^\n]*\n/, 'md127 : broken raid5 sdt1[3] sds1[2] sdr1[1](F) sdq1[0](F)\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/2] [__UU]\n')
      assert.notEqual(BROKEN_MID_RESHAPE, MDSTAT_RESHAPING)
      const executor = world({ mdstat: [MDSTAT_RESHAPING, MDSTAT_RESHAPING, BROKEN_MID_RESHAPE] })
      const intent = mkIntent([X, Y, Z, W])
      await writeIntent('tank', intent, { dir })
      const outcome = await executeExpansion(executor, { pool: mkPool(), intent, plan: mkPlan([B1_GROWN, B2], [{ kind: 'reshape-wait', target: 'md/tank-r1' }, { kind: 'pv-resize', target: 'md/tank-r1' }]) }, () => {}, { intentDir: dir, pollIntervalMs: 1, log: () => {} })
      assert.equal(outcome.ok, false)
      assert.match(outcome.error ?? '', /lost more members than it can rebuild from while ANAS waited on it/)
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
      assert.deepEqual(mutatingCalls(executor), [], 'the pv-resize after the wait never runs')
      const notices = executor.calls.filter(c => c.command === PERL).map(c => c.args.slice(2).join(' | '))
      assert.ok(notices.some(n => n.endsWith('The expansion is halted and the pool is NOT usable as it stands: recover the array first, then Resume or Abandon the expansion.')), notices.join(' || '))
      assert.ok(!notices.some(n => n.includes('(usable)')))
    })

    it('cr.38: a refusal at a band\'s reguard halts the replace before its --add — the refusal is the cause', async () => {
      // md finishes the copy at once if it is ever issued, so a run that skips
      // the refusal ends (and fails the assertions) instead of waiting forever.
      const executor = world({ mdstat: [MDSTAT_BASE, MDSTAT_REPLACE_DONE] })
      executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${N}`), result: { stdout: diskJson('sdv', SIZE_2G, [{ name: 'sdv1', size: B1_CLAMPED_2G, label: 'tank-d4-b1' }]), stderr: '', exitCode: 0 } })
      executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })
      const plan = mkPlan([B1, B2], [])
      const intent = mkIntent([N, Y, Z], { trigger: 'replace-disk', replacedDisk: X, replacementDisk: N })
      await writeIntent('tank', intent, { dir })
      const refusal = new GuardRefusalError({ status: 409, code: 'CONFLICT', message: `disk '${N}' is no longer available` })
      let calls = 0
      const outcome = await executeReplace(executor, { pool: mkPool(), intent, plan, oldDiskId: X, newDiskId: N }, () => {}, {
        intentDir: dir,
        pollIntervalMs: 1,
        log: () => {},
        hooks: {
          release: () => {},
          reguard: async () => (++calls === 1 ? mkPool() : Promise.reject(refusal)),
          reacquire: async () => {},
        },
      })
      assert.equal(outcome.ok, false)
      assert.equal(outcome.cause, refusal)
      assert.ok(!executor.calls.some(c => c.command === MDADM && (c.args.includes('--add') || c.args.includes('--replace'))), 'no --add, no --replace')
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    /**
     * cr.57 (review L13): the retire zeroed every labelled slice and then
     * zapped the whole GPT of the outgoing disk, healthy-or-not decided from
     * the ROUTE's copy of the pool. Destroy's per-partition ownership rule now
     * decides, and "healthy" is read from the pool the job re-read.
     */
    describe('cr.57 — retiring the outgoing disk', () => {
      /** The full-sequence world; `xExtra` adds partitions to the outgoing disk X. */
      function replaceWorld(xExtra: { name: string, size: number, label: string | null }[] = []): MockExecutor {
        const executor = world({ mdstat: [MDSTAT_BASE, MDSTAT_REPLACE_RUNNING, MDSTAT_REPLACE_DONE, MDSTAT_REPLACE_DONE] })
        if (xExtra.length > 0) {
          const x = DISK_PARTS[X]
          executor.prependFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${X}`), result: { stdout: diskJson(x.kernel, x.size, [...x.parts, ...xExtra]), stderr: '', exitCode: 0 } })
        }
        executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${N}`), results: [
          { stdout: diskJson('sdv', SIZE_2G, []), stderr: '', exitCode: 0 },
          { stdout: diskJson('sdv', SIZE_2G, [{ name: 'sdv1', size: B1_CLAMPED_2G, label: 'tank-d4-b1' }]), stderr: '', exitCode: 0 },
        ] })
        const tree = { blockdevices: Object.values(DISK_PARTS).map(d => ({
          name: d.kernel,
          type: 'disk',
          size: d.size,
          children: d.parts.map(p => ({ name: p.name, type: 'part', size: p.size, partlabel: p.label })),
        })) }
        executor.addFixture({ command: LSBLK, args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: JSON.stringify(tree), stderr: '', exitCode: 0 } })
        executor.addFixture({ command: MDADM, args: ['--examine', '--export', `/dev/disk/by-id/${X}-part1`], result: { stdout: exportFor('tank-r1', 'raid5', 3, R1_UUID), stderr: '', exitCode: 0 } })
        executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
        executor.addFixture({ command: SGDISK, result: { stdout: '', stderr: '', exitCode: 0 } })
        return executor
      }

      const replacePlan = () => planExpansion({
        poolName: 'tank',
        tier: 'ahr1',
        existingBands: [
          { band: 1, startBytes: 0, endBytes: 2 * GIB, level: 'raid5', members: [X, Y, Z] },
          { band: 2, startBytes: 2 * GIB, endBytes: 3 * GIB, level: 'raid1', members: [Y, Z] },
        ],
        approvedDisks: [{ id: N, usableBytes: SIZE_2G }, { id: Y, usableBytes: SIZE_3G }, { id: Z, usableBytes: SIZE_3G }],
        replaced: { oldDiskId: X, newDiskId: N },
      })

      const retireActs = (executor: MockExecutor) => mutatingCalls(executor)
        .filter(c => (c.command === MDADM && c.args[0] === '--zero-superblock') || (c.command === SGDISK && c.args[0] === '--zap-all'))
        .map(c => [c.command, ...c.args])

      it('a ZFS leaf in the outgoing disk\'s free tail keeps its GPT: only the pool\'s slice is zeroed, no zap, the sentence is said', async () => {
        // X-part2: unlabelled, no md superblock, and `blkid -p` answers the
        // captured ZFS data-leaf line (fixtures/zfs/blkid-p-zfs-member-partition.txt).
        const executor = replaceWorld([{ name: 'sdq2', size: GIB / 2, label: null }])
        executor.addFixture({ command: MDADM, args: ['--examine', '--export', `/dev/disk/by-id/${X}-part2`], result: { stdout: '', stderr: 'mdadm: No md superblock detected.', exitCode: 1 } })
        executor.addFixture({ command: '/usr/sbin/blkid', args: ['-p', `/dev/disk/by-id/${X}-part2`], result: { stdout: readFileSync(join(import.meta.dirname, '../../fixtures/zfs/blkid-p-zfs-member-partition.txt'), 'utf-8'), stderr: '', exitCode: 0 } })
        const progress: string[] = []
        const intent = mkIntent([N, Y, Z], { trigger: 'replace-disk', replacedDisk: X, replacementDisk: N })
        const outcome = await executeReplace(executor, { pool: mkPool(), intent, plan: replacePlan(), oldDiskId: X, newDiskId: N }, m => progress.push(m), { intentDir: dir, pollIntervalMs: 1, log: () => {} })
        assert.equal(outcome.ok, true, outcome.error)
        assert.deepEqual(retireActs(executor), [[MDADM, '--zero-superblock', `/dev/disk/by-id/${X}-part1`]])
        assert.ok(progress.includes(`Leaving the partition table on ${X} — it carries partitions that are not this pool's (/dev/disk/by-id/${X}-part2); only the pool's own slices were cleared`), progress.join(' | '))
      })

      it('"was the outgoing disk healthy" is read from the pool the job re-read: a member that failed while queued is left alone', async () => {
        const executor = replaceWorld()
        const intent = mkIntent([N, Y, Z], { trigger: 'replace-disk', replacedDisk: X, replacementDisk: N })
        // The route's copy (mkPool) shows X in sync; the job's re-read shows it faulty.
        const reread = (): AhrPool => {
          const p = mkPool()
          p.arrays = p.arrays.map(a => ({ ...a, members: a.members.map(m => m.disk === X ? { ...m, memberState: 'faulty' as const } : m) }))
          return p
        }
        const logs: string[] = []
        const outcome = await executeReplace(executor, { pool: mkPool(), intent, plan: replacePlan(), oldDiskId: X, newDiskId: N }, () => {}, {
          intentDir: dir,
          pollIntervalMs: 1,
          log: l => logs.push(l),
          hooks: { release: () => {}, reguard: async () => reread(), reacquire: async () => {} },
        })
        assert.equal(outcome.ok, true, outcome.error)
        assert.deepEqual(retireActs(executor), [], 'no zero, no zap on a disk that failed')
        assert.ok(logs.some(l => l.includes(`disk=${X} status=dead-left-alone`)), logs.join('\n'))
      })
    })
  })

  describe('projectExistingBands', () => {
    it('reconstructs exact boundaries from interior slices and clamped tops', async () => {
      const pool = mkPool()
      pool.disks = [
        { id: X, sizeBytes: SIZE_2G, usableBytes: 2 * GIB, model: null, serial: null, role: 'member', partitions: [{ device: `/dev/disk/by-id/${X}-part1`, band: 1, sizeBytes: B1_CLAMPED_2G }] },
        { id: Y, sizeBytes: SIZE_3G, usableBytes: 3 * GIB, model: null, serial: null, role: 'member', partitions: [
          { device: `/dev/disk/by-id/${Y}-part1`, band: 1, sizeBytes: B1_INTERIOR },
          { device: `/dev/disk/by-id/${Y}-part2`, band: 2, sizeBytes: B2_CLAMPED_3G },
        ] },
        { id: Z, sizeBytes: SIZE_3G, usableBytes: 3 * GIB, model: null, serial: null, role: 'member', partitions: [
          { device: `/dev/disk/by-id/${Z}-part1`, band: 1, sizeBytes: B1_INTERIOR },
          { device: `/dev/disk/by-id/${Z}-part2`, band: 2, sizeBytes: B2_CLAMPED_3G },
        ] },
      ]
      const bands = projectExistingBands(pool)
      assert.deepEqual(bands.map(b => [b.band, b.startBytes, b.endBytes, b.level]), [
        [1, 0, 2 * GIB, 'raid5'],
        [2, 2 * GIB, 3 * GIB, 'raid1'],
      ])
      assert.deepEqual(bands[0].members, [X, Y, Z])
      assert.deepEqual(bands[1].members, [Y, Z])
    })
  })
})

describe('executeReadd (11.9 — the returned-disk verb)', () => {
  // X's slice came back after a blip: mdstat lists sdq1 faulty, superblock
  // UUID still matches r1.
  const MDSTAT_X_FAULTY = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sds1[2] sdr1[1] sdq1[0](F)
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/2] [_UU]

unused devices: <none>
`
  const MDSTAT_X_RECOVERED = MDSTAT_BASE

  function readdWorld(opts: { examUuid?: string, readdExit?: number, mdstats?: string[] } = {}): MockExecutor {
    const executor = world({ mdstat: opts.mdstats ?? [MDSTAT_X_FAULTY, MDSTAT_X_RECOVERED] })
    executor.addFixture({
      command: MDADM,
      args: ['--examine', '--export', `/dev/disk/by-id/${X}-part1`],
      result: { stdout: `MD_UUID=${opts.examUuid ?? R1_UUID}\nMD_NAME=anas-test:tank-r1\n`, stderr: '', exitCode: 0 },
    })
    executor.addFixture({
      command: MDADM,
      args: ['/dev/md127', '--re-add', `/dev/disk/by-id/${X}-part1`],
      result: { stdout: '', stderr: opts.readdExit ? 'mdadm: --re-add for /dev/disk/by-id/... rejected' : '', exitCode: opts.readdExit ?? 0 },
    })
    executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } }) // --remove / fallback
    return executor
  }

  it('differential path: remove faulty slot → --re-add → wait → notify (exact argv)', async () => {
    const executor = readdWorld()
    const out = await executeReadd(executor, { pool: mkPool(), diskId: X }, () => {}, { pollIntervalMs: 1, log: () => {} })
    assert.deepEqual(out.bands, [{ band: 1, mode: 'differential' }])
    const mdadmCalls = executor.calls.filter(c => c.command === MDADM && c.args[0] !== '--detail' && c.args[0] !== '--examine')
    assert.deepEqual(mdadmCalls.map(c => c.args), [
      ['/dev/md127', '--remove', `/dev/disk/by-id/${X}-part1`],
      ['/dev/md127', '--re-add', `/dev/disk/by-id/${X}-part1`],
    ])
    const notify = executor.calls.filter(c => c.command === PERL).at(-1)!
    assert.equal(notify.args[2], 'info')
    assert.ok(String(notify.args[4]).includes('differential catch-up'))
  })

  it('fallback path: --re-add refused → --zero-superblock + --add (full rebuild)', async () => {
    const executor = readdWorld({ readdExit: 1 })
    const out = await executeReadd(executor, { pool: mkPool(), diskId: X }, () => {}, { pollIntervalMs: 1, log: () => {} })
    assert.deepEqual(out.bands, [{ band: 1, mode: 'full' }])
    const mdadmArgs = executor.calls.filter(c => c.command === MDADM).map(c => c.args)
    assert.ok(mdadmArgs.some(a => a[0] === '--zero-superblock' && a[1] === `/dev/disk/by-id/${X}-part1`))
    assert.ok(mdadmArgs.some(a => a[0] === '/dev/md127' && a[1] === '--add'))
    const notify = executor.calls.filter(c => c.command === PERL).at(-1)!
    assert.ok(String(notify.args[4]).includes('full rebuild'))
  })

  it('identity check: a lookalike slice with a foreign superblock UUID is REFUSED', async () => {
    const executor = readdWorld({ examUuid: 'ffffffff:ffffffff:ffffffff:ffffffff' })
    await assert.rejects(
      executeReadd(executor, { pool: mkPool(), diskId: X }, () => {}, { pollIntervalMs: 1, log: () => {} }),
      /does not match array/,
    )
    // No mutating mdadm command was issued.
    assert.ok(!executor.calls.some(c => c.command === MDADM && (c.args[1] === '--re-add' || c.args[1] === '--add')))
  })

  // --- cr.38 session B: the guard's seams -----------------------------------

  it('cr.38: re-gates before the band\'s re-add, gives the locks back for md\'s recovery', async () => {
    const executor = readdWorld({ mdstats: [MDSTAT_X_FAULTY, MDSTAT_X_FAULTY, MDSTAT_X_RECOVERED] })
    const readdIssued = () => executor.calls.some(c => c.command === MDADM && c.args[1] === '--re-add')
    const trace: string[] = []
    const out = await executeReadd(executor, { pool: mkPool(), diskId: X }, () => {}, {
      pollIntervalMs: 1,
      log: () => {},
      hooks: {
        release: () => {
          trace.push(`release (re-add issued: ${readdIssued()})`)
        },
        reguard: async () => {
          trace.push(`reguard (re-add issued: ${readdIssued()})`)
          return mkPool()
        },
      },
    })
    assert.deepEqual(out.bands, [{ band: 1, mode: 'differential' }])
    assert.deepEqual(trace, ['reguard (re-add issued: false)', 'release (re-add issued: true)'])
  })

  it('cr.38: a slot md took back while the job waited for its locks is left alone — no --re-add, no notification', async () => {
    const executor = readdWorld({ mdstats: [MDSTAT_X_FAULTY, MDSTAT_X_RECOVERED] })
    const out = await executeReadd(executor, { pool: mkPool(), diskId: X }, () => {}, {
      pollIntervalMs: 1,
      log: () => {},
      hooks: { release: () => {}, reguard: async () => mkPool() },
    })
    assert.deepEqual(out.bands, [])
    assert.ok(!executor.calls.some(c => c.command === MDADM && (c.args[1] === '--re-add' || c.args[1] === '--remove')))
    assert.ok(!executor.calls.some(c => c.command === PERL), 'nothing to announce')
  })

  it('cr.38: a slice whose superblock no longer names the band at the reguard is refused — no --re-add', async () => {
    const executor = readdWorld({ mdstats: [MDSTAT_X_FAULTY, MDSTAT_X_FAULTY, MDSTAT_X_RECOVERED] })
    executor.prependFixture({
      command: MDADM,
      args: ['--examine', '--export', `/dev/disk/by-id/${X}-part1`],
      results: [
        { stdout: `MD_UUID=${R1_UUID}\nMD_NAME=anas-test:tank-r1\n`, stderr: '', exitCode: 0 },
        { stdout: 'MD_UUID=ffffffff:ffffffff:ffffffff:ffffffff\nMD_NAME=anas-test:other-r1\n', stderr: '', exitCode: 0 },
      ],
    })
    await assert.rejects(
      executeReadd(executor, { pool: mkPool(), diskId: X }, () => {}, { pollIntervalMs: 1, log: () => {}, hooks: { release: () => {}, reguard: async () => mkPool() } }),
      /no longer matches array .* nothing was re-added/,
    )
    assert.ok(!executor.calls.some(c => c.command === MDADM && (c.args[1] === '--re-add' || c.args[1] === '--add' || c.args[1] === '--remove')))
  })

  it('absent device is refused before any command', async () => {
    const executor = world()
    executor.addFixture({ command: LSBLK, args: diskLsblkArgs('/dev/disk/by-id/ata-GONE'), result: { stdout: '', stderr: 'not a block device', exitCode: 32 } })
    await assert.rejects(
      executeReadd(executor, { pool: mkPool(), diskId: 'ata-GONE' }, () => {}, { pollIntervalMs: 1 }),
      /not present/,
    )
  })

  // Bug #4 (code review): a disk that dropped and returned WITHOUT a reboot
  // re-enumerates under a NEW kernel name, so the array's faulty slot still
  // names the OLD (now-absent) node. Matching on the returning disk's CURRENT
  // name misses it — the stale slot lingers, `--re-add` is refused, and the
  // differential catch-up silently degrades to a full rebuild. The stale slot
  // must be cleared by IDENTITY (detached), not by current name.
  it('reboot-less return under a NEW kernel name: clears the DETACHED slot, then --re-add', async () => {
    // md127 lists the OLD sdq1 faulty; X has come back as sdw (new name).
    const stale = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sds1[2] sdr1[1] sdq1[0](F)
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/2] [_UU]

unused devices: <none>
`
    const executor = new MockExecutor()
    // After the re-add md holds the returned slice under its NEW name (cr5.ra: the band is read for it).
    executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], results: [stale, MDSTAT_BASE.replace('sdq1[0]', 'sdw1[0]')].map(s => ({ stdout: s, stderr: '', exitCode: 0 })) })
    executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md127'], result: { stdout: exportFor('tank-r1', 'raid5', 3, R1_UUID), stderr: '', exitCode: 0 } })
    executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md126'], result: { stdout: exportFor('tank-r2', 'raid1', 2, R2_UUID), stderr: '', exitCode: 0 } })
    // X returns under a NEW kernel name (sdw), same by-id, same band label.
    executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${X}`), result: { stdout: diskJson('sdw', SIZE_2G, [{ name: 'sdw1', size: B1_CLAMPED_2G, label: 'tank-d1-b1' }]), stderr: '', exitCode: 0 } })
    executor.addFixture({ command: MDADM, args: ['--examine', '--export', `/dev/disk/by-id/${X}-part1`], result: { stdout: `MD_UUID=${R1_UUID}\n`, stderr: '', exitCode: 0 } })
    // The stale faulty device sdq1 is now ABSENT (X re-enumerated) → detached.
    executor.addFixture({ command: '/usr/bin/realpath', args: ['/dev/sdq1'], result: { stdout: '', stderr: 'No such file', exitCode: 1 } })
    executor.addFixture({ command: MDADM, args: ['/dev/md127', '--re-add', `/dev/disk/by-id/${X}-part1`], result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: PERL, result: { stdout: '', stderr: '', exitCode: 0 } })

    const out = await executeReadd(executor, { pool: mkPool(), diskId: X }, () => {}, { pollIntervalMs: 1, log: () => {} })
    assert.deepEqual(out.bands, [{ band: 1, mode: 'differential' }], 'differential path taken, NOT a silent full rebuild')
    const mdadmCalls = executor.calls.filter(c => c.command === MDADM && c.args[0] !== '--detail' && c.args[0] !== '--examine')
    assert.deepEqual(mdadmCalls.map(c => c.args), [
      ['/dev/md127', '--remove', 'detached'], // stale slot cleared by identity
      ['/dev/md127', '--re-add', `/dev/disk/by-id/${X}-part1`],
    ])
  })

  // nvme partition-suffix guard: an nvme disk's partitions are `nvme0n1p1`
  // (a `p` separator), NEVER `nvme0n11`. The stunt node is all sdX, so an
  // nvme partition-naming regression is invisible to live-proof — pve14
  // (production) has nvme disks. This locks the whole operational chain:
  // PART_NUMBER_RE must extract `1` from `nvme0n1p1` (not `11`/`01`), the md
  // member match must line up the p-separated kernel name, and every device
  // handed to mdadm must go through the by-id `-part1` symlink (which udev
  // creates uniformly for nvme AND sdX), never a `disk + '1'` concatenation.
  it('nvme member: --re-add rides the by-id -part1 link, never a p-concat', async () => {
    const NVME = 'nvme-SAMSUNG_MZVL2_TANK_X'
    // md127 (r1) lists the returned nvme slice `nvme0n1p1` faulty by its
    // p-separated kernel name; superblock UUID still matches r1.
    const nvmeFaulty = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sds1[2] sdr1[1] nvme0n1p1[0](F)
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/2] [_UU]

unused devices: <none>
`
    const executor = new MockExecutor()
    // After the re-add md holds the returned nvme slice in sync (cr5.ra: the band is read for it).
    executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], results: [nvmeFaulty, MDSTAT_BASE.replace('sdq1[0]', 'nvme0n1p1[0]')].map(s => ({ stdout: s, stderr: '', exitCode: 0 })) })
    executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md127'], result: { stdout: exportFor('tank-r1', 'raid5', 3, R1_UUID), stderr: '', exitCode: 0 } })
    executor.addFixture({ command: MDADM, args: ['--detail', '--export', '/dev/md126'], result: { stdout: exportFor('tank-r2', 'raid1', 2, R2_UUID), stderr: '', exitCode: 0 } })
    // The returned disk is nvme: whole disk `nvme0n1`, partition `nvme0n1p1`.
    executor.addFixture({ command: LSBLK, args: diskLsblkArgs(`/dev/disk/by-id/${NVME}`), result: { stdout: diskJson('nvme0n1', SIZE_2G, [{ name: 'nvme0n1p1', size: B1_CLAMPED_2G, label: 'tank-d1-b1' }]), stderr: '', exitCode: 0 } })
    executor.addFixture({ command: MDADM, args: ['--examine', '--export', `/dev/disk/by-id/${NVME}-part1`], result: { stdout: `MD_UUID=${R1_UUID}\n`, stderr: '', exitCode: 0 } })
    executor.addFixture({ command: MDADM, args: ['/dev/md127', '--re-add', `/dev/disk/by-id/${NVME}-part1`], result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: MDADM, result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: PERL, result: { stdout: '', stderr: '', exitCode: 0 } })

    const out = await executeReadd(executor, { pool: mkPool(), diskId: NVME }, () => {}, { pollIntervalMs: 1, log: () => {} })
    assert.deepEqual(out.bands, [{ band: 1, mode: 'differential' }])
    const mdadmCalls = executor.calls.filter(c => c.command === MDADM && c.args[0] !== '--detail' && c.args[0] !== '--examine')
    // partNumber 1 correctly extracted from `nvme0n1p1`; both the same-name
    // faulty-slot removal and the --re-add use the by-id `-part1` link.
    assert.deepEqual(mdadmCalls.map(c => c.args), [
      ['/dev/md127', '--remove', `/dev/disk/by-id/${NVME}-part1`],
      ['/dev/md127', '--re-add', `/dev/disk/by-id/${NVME}-part1`],
    ])
    // Belt-and-braces: nothing referenced a p-concatenated whole-disk path.
    assert.ok(!executor.calls.some(c => c.args.some(a => typeof a === 'string' && a.includes('nvme0n11'))))
  })
})
