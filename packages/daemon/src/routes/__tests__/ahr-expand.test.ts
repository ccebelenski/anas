import type { AhrCapacity, AhrExpansionIntent, AhrExpansionPlanResponse, Job } from '@anas/shared'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import Fastify from 'fastify'
import { MockExecutor } from '../../executor/mock.js'
import { JobForbiddenError, readRequestAuthority, runAsRequest } from '../../jobs/authority.js'
import { JobQueue } from '../../jobs/queue.js'
import { LSBLK_ARGS } from '../../parsers/lsblk.js'
import { LVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { ConfirmStore } from '../../safety/confirm.js'
import { diskLsblkArgs } from '../../services/ahr-expand-exec.js'
import { readIntent, writeIntent } from '../../services/ahr-intent.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS } from '../../services/ahr-topology.js'
import { DiskIdentityCache } from '../../services/disk-identity-cache.js'
import {
  AHR_ABANDON_PRESENTATION_ONLY,
  AHR_EXPAND_PRESENTATION_ONLY,
  AHR_EXPAND_RESUME_PRESENTATION_ONLY,
  AHR_READD_PRESENTATION_ONLY,
  AHR_REPLACE_PRESENTATION_ONLY,
  ahrExpansionRoutes,
} from '../ahr-expand.js'
import { settleJobs } from './settle-jobs.js'

const GIB = 1024 ** 3
const MIB = 1024 ** 2

// The GiB-aligned synthetic pool "tank" (see ahr-expand-exec.test.ts):
//  band 1 [0,2GiB] raid5×3 (md127: X,Y,Z), band 2 [2,3GiB] raid1×2 (md126: Y,Z).
const X = 'ata-TANK_X' // member, 2 GiB class → sdq
const Y = 'ata-TANK_Y' // member, 3 GiB class → sdr
const Z = 'ata-TANK_Z' // member, 3 GiB class → sds
const W = 'ata-TANK_W' // available, 4 GiB class → sdt
const S = 'ata-TANK_S' // available, 1 GiB class → sdu (too small for any band)

// The ahrexpand.1 §5.2 pool "quad": 4×2 GiB, ONE band raid5×4, and an LV that
// is EXACTLY the band math (6 GiB) — so a plan that adds nothing reads as a
// zero delta, and the guard's numbers are the clean 2/4 GiB of the story.
const D1 = 'ata-QUAD_D1' // member, 2 GiB class → sda
const D2 = 'ata-QUAD_D2' // member, 2 GiB class → sdb
const D3 = 'ata-QUAD_D3' // member, 2 GiB class → sdc
const D4 = 'ata-QUAD_D4' // member, 2 GiB class → sdd
const E = 'ata-QUAD_E' // available, 4 GiB class → sde
const E2 = 'ata-QUAD_E2' // available, 4 GiB class → sdf
const F = 'ata-QUAD_F' // available, 2 GiB class → sdg (the same-size replace)
const G = 'ata-QUAD_G' // available, 1 GiB class → sdh (strands below band 1)

const SIZE_2G = 2 * GIB + 8 * MIB
const SIZE_3G = 3 * GIB + 8 * MIB
const SIZE_4G = 4 * GIB + 8 * MIB
const SIZE_1G = GIB + 8 * MIB
const GPT_TAIL = 33 * 512
const B1_INTERIOR = 2 * GIB - MIB
const B1_CLAMPED_2G = SIZE_2G - MIB - GPT_TAIL
const B2_CLAMPED_3G = SIZE_3G - GPT_TAIL - 2 * GIB
const LV_SIZE = 5360320512
const LV_QUAD_SIZE = 6 * GIB // exactly the band math of raid5×4 over [0,2GiB]
const QUAD_MD_BLOCKS = Math.floor(B1_CLAMPED_2G / 512)

const MDSTAT_BASE = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]

md125 : active raid5 sda1[3] sdb1[2] sdc1[1] sdd1[0]
      ${QUAD_MD_BLOCKS} blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/4] [UUUU]

unused devices: <none>
`

// md127 assembled but NOT STARTED (every member (S), the GT-8 shape) → the band
// reads `inactive` and the pool `offline`. Before that split the band reported
// `degraded`, which is the only reason the §4 gate caught it; the gate now names
// both states, and this pins that it still refuses.
const MDSTAT_INACTIVE = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : inactive sds1[2](S) sdr1[1](S) sdq1[0](S)
      4190208 blocks super 1.2

unused devices: <none>
`

// A member lost from md127 → the pool reads degraded (the §4 refusal case).
const MDSTAT_DEGRADED = `Personalities : [raid1] [raid5]
md126 : active raid1 sds2[1] sdr2[0]
      1047552 blocks super 1.2 [2/2] [UU]

md127 : active raid5 sds1[2] sdr1[1]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/2] [_UU]

unused devices: <none>
`

const FIXTURES = join(import.meta.dirname, '../../fixtures/ahr')

/**
 * cr5.rg: a captured md127 block (fixtures/ahr/mdstat-replace-degraded.PROVENANCE.md,
 * cases R1 to R3) put in place of `tank`'s band array `md`, its loop members
 * renamed onto tank's slices (device renames only).
 */
function tankWith(file: string, md: 'md127' | 'md126', names: Record<string, string>, text = MDSTAT_BASE): string {
  let block = readFileSync(join(FIXTURES, file), 'utf-8').replace('md127 :', `${md} :`)
  for (const [from, to] of Object.entries(names))
    block = block.replaceAll(`${from}[`, `${to}[`)
  const out = text.replace(new RegExp(`${md} : [^\\n]*\\n[^\\n]*\\n`), block)
  assert.notEqual(out, text)
  return out
}
/** Band 1 of tank: the capture's a, b, c are X, Y, Z; the disk md rebuilds onto (n) is G (sdh), a disk the operator attached. */
const R1_ON_TANK = { loop0: 'sdq1', loop1: 'sdr1', loop2: 'sds1', loop3: 'sdh1' }

function exportFor(name: string, level: string, devices: number, uuid: string): string {
  return `MD_LEVEL=${level}\nMD_DEVICES=${devices}\nMD_METADATA=1.2\nMD_UUID=${uuid}\nMD_DEVNAME=${name}\nMD_NAME=anas-test:${name}\n`
}

interface PartNode { name: string, size: number, label: string, md: 'md127' | 'md126' | 'md125' }
interface DiskNode { kernel: string, id: string, size: number, parts: PartNode[] }

const DISKS: DiskNode[] = [
  { kernel: 'sdq', id: X, size: SIZE_2G, parts: [{ name: 'sdq1', size: B1_CLAMPED_2G, label: 'tank-d1-b1', md: 'md127' }] },
  { kernel: 'sdr', id: Y, size: SIZE_3G, parts: [
    { name: 'sdr1', size: B1_INTERIOR, label: 'tank-d2-b1', md: 'md127' },
    { name: 'sdr2', size: B2_CLAMPED_3G, label: 'tank-d2-b2', md: 'md126' },
  ] },
  { kernel: 'sds', id: Z, size: SIZE_3G, parts: [
    { name: 'sds1', size: B1_INTERIOR, label: 'tank-d3-b1', md: 'md127' },
    { name: 'sds2', size: B2_CLAMPED_3G, label: 'tank-d3-b2', md: 'md126' },
  ] },
  { kernel: 'sdt', id: W, size: SIZE_4G, parts: [] },
  { kernel: 'sdu', id: S, size: SIZE_1G, parts: [] },
  { kernel: 'sda', id: D1, size: SIZE_2G, parts: [{ name: 'sda1', size: B1_CLAMPED_2G, label: 'quad-d1-b1', md: 'md125' }] },
  { kernel: 'sdb', id: D2, size: SIZE_2G, parts: [{ name: 'sdb1', size: B1_CLAMPED_2G, label: 'quad-d2-b1', md: 'md125' }] },
  { kernel: 'sdc', id: D3, size: SIZE_2G, parts: [{ name: 'sdc1', size: B1_CLAMPED_2G, label: 'quad-d3-b1', md: 'md125' }] },
  { kernel: 'sdd', id: D4, size: SIZE_2G, parts: [{ name: 'sdd1', size: B1_CLAMPED_2G, label: 'quad-d4-b1', md: 'md125' }] },
  { kernel: 'sde', id: E, size: SIZE_4G, parts: [] },
  { kernel: 'sdf', id: E2, size: SIZE_4G, parts: [] },
  { kernel: 'sdg', id: F, size: SIZE_2G, parts: [] },
  { kernel: 'sdh', id: G, size: SIZE_1G, parts: [] },
]

const MD_SIZES = { md127: 4190208 * 1024, md126: 1047552 * 1024, md125: QUAD_MD_BLOCKS * 512 }
const LVM_NODE = { name: 'tank-tank--vol', type: 'lvm', size: LV_SIZE, fstype: 'btrfs', mountpoint: '/mnt/anas-ahr/tank', partlabel: null }
const LVM_QUAD_NODE = { name: 'quad-quad--vol', type: 'lvm', size: LV_QUAD_SIZE, fstype: 'btrfs', mountpoint: '/mnt/anas-ahr/quad', partlabel: null }

function ahrLsblkJson(): string {
  return JSON.stringify({ blockdevices: DISKS.map(d => ({
    name: d.kernel,
    type: 'disk',
    size: d.size,
    fstype: null,
    mountpoint: null,
    partlabel: null,
    model: 'SYNTH DISK',
    serial: d.id.replace('ata-', ''),
    children: d.parts.map(p => ({
      name: p.name,
      type: 'part',
      size: p.size,
      fstype: 'linux_raid_member',
      mountpoint: null,
      partlabel: p.label,
      children: [{ name: p.md, type: p.md === 'md126' ? 'raid1' : 'raid5', size: MD_SIZES[p.md], fstype: 'LVM2_member', mountpoint: null, partlabel: null, children: [p.md === 'md125' ? LVM_QUAD_NODE : LVM_NODE] }],
    })),
  })) })
}

function inventoryLsblkJson(): string {
  return JSON.stringify({ blockdevices: DISKS.map(d => ({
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
    'children': d.parts.map(p => ({ name: p.name, type: 'part', size: p.size, fstype: 'linux_raid_member', mountpoint: null })),
  })) })
}

const BY_ID_LISTING = `${DISKS.map(d => `lrwxrwxrwx 1 root root 9 Jul 23 10:00 ${d.id} -> ../../${d.kernel}`).join('\n')}\n`

const BTRFS_USAGE = [
  'Overall:',
  `    Device size:\t\t${LV_SIZE}`,
  '    Used:\t\t1048576',
  `    Free (estimated):\t\t${LV_SIZE - 2 * MIB}\t(min: ${LV_SIZE - 4 * MIB})`,
  '',
].join('\n')

const BTRFS_USAGE_QUAD = [
  'Overall:',
  `    Device size:\t\t${LV_QUAD_SIZE}`,
  '    Used:\t\t1048576',
  `    Free (estimated):\t\t${LV_QUAD_SIZE - 2 * MIB}\t(min: ${LV_QUAD_SIZE - 4 * MIB})`,
  '',
].join('\n')

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

const CAP: AhrCapacity = {
  rawBytes: 0,
  usableBytes: 0,
  usedBytes: 0,
  freeBytes: 0,
  redundancyOverheadBytes: 0,
  unprotectedWastedBytes: 0,
  pendingBytes: 0,
}

function mkIntent(state: AhrExpansionIntent['state']): AhrExpansionIntent {
  return { id: randomUUID(), trigger: 'add-disk', approvedDisks: [X, Y, Z, S], before: CAP, after: CAP, state }
}

/** The band-1 slice label the quad replacement disk arrives already carrying. */
const QUAD_NEW_SLICE_LABEL = 'quad-d5-b1'

/** `lsblk -Jb -o NAME,TYPE,SIZE,PARTLABEL <dev>` for ONE disk (readDiskTree). */
function diskTreeJson(kernel: string, size: number, parts: { name: string, size: number, label: string }[]): string {
  return JSON.stringify({ blockdevices: [{
    name: kernel,
    type: 'disk',
    size,
    partlabel: null,
    children: parts.map(p => ({ name: p.name, type: 'part', size: p.size, partlabel: p.label })),
  }] })
}

/**
 * A MockExecutor whose `/proc/mdstat` CHANGES once `mdadm --replace` has been
 * issued — the one state transition a guided replace waits on. Against a
 * static fixture the wait loop never returns (correctly: the outgoing member
 * is still a healthy member), so a test that wants to prove the confirm bypass
 * really drives the executor has to let md move.
 */
class ReplaceAwareExecutor extends MockExecutor {
  private swapped = false
  constructor(private readonly afterSwap: string) {
    super()
  }

  override async exec(command: string, args: string[], opts?: Parameters<MockExecutor['exec']>[2]) {
    if (this.swapped && command === '/usr/bin/cat' && args.join(' ') === MDSTAT_CAT_ARGS.join(' ')) {
      this.calls.push({ command, args })
      return { stdout: this.afterSwap, stderr: '', exitCode: 0 }
    }
    const result = await super.exec(command, args, opts)
    if (command === '/usr/sbin/mdadm' && args.includes('--replace'))
      this.swapped = true
    return result
  }
}

/** md125 after the copy landed: the incoming slice in, the outgoing one gone. */
function mdstatQuadSwapped(newPartKernel: string): string {
  return MDSTAT_BASE.replace('md125 : active raid5 sda1[3]', `md125 : active raid5 ${newPartKernel}[3]`)
}

const HEALTHY_PVS = (() => {
  const root = JSON.parse(readFileSync(join(import.meta.dirname, '../../fixtures/ahr/lvm-pvs.json'), 'utf8').replaceAll('ahr0', 'tank')) as { report: { pv: Record<string, string>[] }[] }
  const rows = root.report[0].pv
  rows.push({ ...rows.find(r => r.pv_name === '/dev/md126')!, pv_name: '/dev/md125', vg_name: 'quad' })
  return JSON.stringify(root)
})()

function buildExecutor(opts: { mdstat?: string, driveReplaceOf?: string, retireTreeEmpty?: string } = {}): MockExecutor {
  // The incoming disk is the one whose slice md125 ends up carrying.
  const incoming = DISKS.find(d => d.id === opts.driveReplaceOf)
  const executor = incoming
    ? new ReplaceAwareExecutor(mdstatQuadSwapped(`${incoming.kernel}1`))
    : new MockExecutor()
  executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: opts.mdstat ?? MDSTAT_BASE, stderr: '', exitCode: 0 } })
  if (incoming) {
    // cr5.rp: a live replace reads the outgoing member's md sysfs state before
    // its `--add`; every member answers `in_sync` (case A's capture, before the replace).
    const root = mkdtempSync(join(tmpdir(), 'anas-ahr-sys-'))
    for (const d of DISKS) {
      for (const p of d.parts) {
        mkdirSync(join(root, `sys/block/${p.md}/md/dev-${p.name}`), { recursive: true })
        writeFileSync(join(root, `sys/block/${p.md}/md/dev-${p.name}/state`), 'in_sync\n')
      }
    }
    process.env.ANAS_SELFHEAL_KERNEL_ROOT = root
    // Per-disk trees for the replace path. The incoming disk already carries
    // its band-1 slice, so the partition step is the detect-then-delta no-op
    // it is on a resume and the run reaches the mdadm work under test.
    for (const d of DISKS) {
      const parts = d.id === incoming.id
        ? [{ name: `${d.kernel}1`, size: B1_CLAMPED_2G, label: QUAD_NEW_SLICE_LABEL }]
        : d.parts.map(p => ({ name: p.name, size: p.size, label: p.label }))
      // cr.64b2-iii (J): `retireTreeEmpty` answers that disk's SECOND tree
      // read (the retire's) with no partitions at all — the swap itself sees
      // the normal tree.
      if (d.id === opts.retireTreeEmpty) {
        executor.addFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs(`/dev/disk/by-id/${d.id}`), results: [{ stdout: diskTreeJson(d.kernel, d.size, parts), stderr: '', exitCode: 0 }, { stdout: diskTreeJson(d.kernel, d.size, []), stderr: '', exitCode: 0 }] })
        continue
      }
      executor.addFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs(`/dev/disk/by-id/${d.id}`), result: { stdout: diskTreeJson(d.kernel, d.size, parts), stderr: '', exitCode: 0 } })
    }
    executor.addFixture({ command: '/usr/bin/lsblk', args: ['-Jb', '-o', 'NAME,TYPE,SIZE,PARTLABEL'], result: { stdout: ahrLsblkJson(), stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/sbin/mdadm', result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/sbin/sgdisk', result: { stdout: '', stderr: '', exitCode: 0 } })
  }
  executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: { stdout: exportFor('tank-r1', 'raid5', 3, 'aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa'), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md126'], result: { stdout: exportFor('tank-r2', 'raid1', 2, 'bbbbbbbb:bbbbbbbb:bbbbbbbb:bbbbbbbb'), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md125'], result: { stdout: exportFor('quad-r1', 'raid5', 4, 'cccccccc:cccccccc:cccccccc:cccccccc'), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...AHR_LSBLK_ARGS], result: { stdout: ahrLsblkJson(), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...LSBLK_ARGS], result: { stdout: inventoryLsblkJson(), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: { stdout: BY_ID_LISTING, stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/sbin/vgs', args: [...VGS_ARGS], result: { stdout: JSON.stringify({ report: [{ vg: [{ vg_name: 'tank', pv_count: '2', lv_count: '1', vg_size: String(LV_SIZE), vg_free: '0' }, { vg_name: 'quad', pv_count: '1', lv_count: '1', vg_size: String(LV_QUAD_SIZE), vg_free: '0' }] }] }), stderr: '', exitCode: 0 } })
  // cr3 AHR-CORE-M5: pvs answers — an unanswered one makes the AHR topology unreadable.
  // cr5.pv: every band array is a PV of its pool's VG (a band array with no PV
  // is a Resume's owed pv-create, and never reported complete): the healthy
  // capture, fixtures/ahr/lvm-pvs.json with `ahr0` renamed `tank`, plus quad's
  // one band (md126's row under md125's name, in VG `quad`: derived).
  executor.addFixture({ command: '/usr/sbin/pvs', result: { stdout: HEALTHY_PVS, stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/sbin/lvs', args: [...LVS_ARGS], result: { stdout: JSON.stringify({ report: [{ lv: [{ lv_name: 'tank-vol', vg_name: 'tank', lv_attr: '-wi-ao----', lv_size: String(LV_SIZE) }, { lv_name: 'quad-vol', vg_name: 'quad', lv_attr: '-wi-ao----', lv_size: String(LV_QUAD_SIZE) }] }] }), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/findmnt', args: [...AHR_FINDMNT_ARGS], result: { stdout: JSON.stringify({ filesystems: [{ target: '/mnt/anas-ahr/tank', source: '/dev/mapper/tank-tank--vol', fstype: 'btrfs', options: 'rw,relatime' }, { target: '/mnt/anas-ahr/quad', source: '/dev/mapper/quad-quad--vol', fstype: 'btrfs', options: 'rw,relatime' }] }), stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: { stdout: BTRFS_USAGE, stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/quad'], result: { stdout: BTRFS_USAGE_QUAD, stderr: '', exitCode: 0 } })
  // No ZFS pools, in the shape OpenZFS 2.4.x prints it: `zpool_do_status`
  // (cmd/zpool/zpool_main.c) with -j answers exit 0 and an empty `pools` object.
  executor.addFixture({ command: '/usr/sbin/zpool', args: ['status', '-jv'], result: { stdout: '{"output_version":{"command":"zpool status","vers_major":0,"vers_minor":1},"pools":{}}\n', stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/perl', result: { stdout: '', stderr: '', exitCode: 0 } })
  return executor
}

/** Commands that would MUTATE the system — a plan/preview must issue NONE. */
function mutatingCalls(executor: MockExecutor): { command: string, args: string[] }[] {
  return executor.calls.filter((c) => {
    if (c.command === '/usr/sbin/mdadm')
      return c.args[0] !== '--detail'
    if (c.command === '/usr/bin/btrfs')
      return c.args.includes('resize')
    return ['/usr/sbin/sgdisk', '/usr/sbin/pvcreate', '/usr/sbin/pvresize', '/usr/sbin/vgextend', '/usr/sbin/lvextend', '/usr/sbin/update-initramfs', '/usr/sbin/wipefs'].includes(c.command)
  })
}

async function waitForJob(jobQueue: JobQueue, id: string): Promise<Job> {
  for (let i = 0; i < 200; i++) {
    const job = jobQueue.get(id)
    if (job && (job.status === 'completed' || job.status === 'failed'))
      return job
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`job ${id} did not finish`)
}

describe('AHR expansion routes (Epic 11.6)', () => {
  let dir: string
  let executor: MockExecutor
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>

  async function build(opts: { mdstat?: string, driveReplaceOf?: string, retireTreeEmpty?: string } = {}) {
    executor = buildExecutor(opts)
    jobQueue = new JobQueue()
    server = Fastify({ logger: false })
    await server.register(ahrExpansionRoutes, {
      prefix: '/v1',
      executor,
      jobQueue,
      confirmStore: new ConfirmStore(),
      diskIdentityCache: new DiskIdentityCache(executor),
      intentDir: dir,
    })
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ahr-routes-'))
  })
  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(jobQueue)
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  })

  describe('POST /v1/ahr/:name/expand/plan', () => {
    it('computes before → after + steps with ZERO mutating commands', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/plan', payload: { addDisks: [W] } })
      assert.equal(res.statusCode, 200, res.body)
      const { data } = res.json() as { data: AhrExpansionPlanResponse }
      // Adding the 4 GiB disk: partition W, grow r1 (3→4), convert r2
      // (raid1×2 → raid5×3), waits, pv-resizes, then the one lv/fs tail.
      assert.deepEqual(data.steps.map(s => s.kind), [
        'partition',
        'array-grow',
        'reshape-wait',
        'array-convert',
        'reshape-wait',
        'pv-resize',
        'pv-resize',
        'lv-extend',
        'fs-grow',
      ])
      assert.ok(data.after.usableBytes !== null && data.before.usableBytes !== null && data.after.usableBytes > data.before.usableBytes)
      // The [3,4GiB] region has one disk → pending, stated concretely.
      assert.ok(data.after.pendingBytes > 0)
      assert.ok(data.warnings.some(w => w.includes('pending')))
      // ahrexpand.1: a positive-gain plan reports the gain and carries no
      // zeroGain detail.
      assert.ok(data.usableGain !== undefined && data.usableGain > 0, 'positive-gain plan reports usableGain')
      assert.equal(data.zeroGain, undefined)
      // The no-mutation guarantee.
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('404s for an unknown pool and 400s an empty request', async () => {
      await build()
      let res = await server.inject({ method: 'POST', url: '/v1/ahr/nope/expand/plan', payload: { addDisks: [W] } })
      assert.equal(res.statusCode, 404)
      res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/plan', payload: {} })
      assert.equal(res.statusCode, 400)
    })

    it('rejects a non-available disk by name', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/plan', payload: { addDisks: ['ata-NOPE'] } })
      assert.equal(res.statusCode, 400)
      assert.ok(res.json().error.message.includes('ata-NOPE'))
    })
  })

  /**
   * cr5 C1 — band r1 of `tank` has lost more members than a RAID5 runs on (the
   * kernel's `broken` word, captured). Every verb that would add a disk is
   * refused AT THE ROUTE with the one sentence: before a confirm code is
   * minted and before an intent is written.
   */
  describe('a band past its redundancy refuses every disk-adding verb at the route (cr5 C1)', () => {
    const MDSTAT_BROKEN = MDSTAT_BASE.replace(
      /md127 : active raid5 sds1\[2\] sdr1\[1\] sdq1\[0\]\n[^\n]*\n/,
      'md127 : broken raid5 sds1[2] sdr1[1](F)\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/1] [__U]\n',
    )
    const LOST = /array tank-r1 has lost more members than it can rebuild from \(1 of 3 in sync\)\. A disk added to it now is not rebuilt/

    it('the fixture carries the broken band', () => {
      assert.notEqual(MDSTAT_BROKEN, MDSTAT_BASE)
    })

    it('replace: 409 with the sentence, no confirm code, no intent left behind', async () => {
      await build({ mdstat: MDSTAT_BROKEN })
      const res = await server.inject({ method: 'POST', url: `/v1/ahr/tank/disk/${Y}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: W } })
      assert.equal(res.statusCode, 409, res.body)
      assert.match(res.json().error.message, /^Cannot replace a disk: /)
      assert.match(res.json().error.message, LOST)
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
      assert.equal(await readIntent('tank', dir), null, 'a refused replace never strands an intent in front of the Re-add')
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('resume of a halted expansion: 409 with the sentence, no confirm code', async () => {
      await build({ mdstat: MDSTAT_BROKEN })
      await writeIntent('tank', mkIntent('halted'), { dir })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/resume', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409, res.body)
      assert.match(res.json().error.message, /^Cannot resume the expansion: /)
      assert.match(res.json().error.message, LOST)
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
    })

    it('expand: the same sentence, never "replace/rebuild first"', async () => {
      await build({ mdstat: MDSTAT_BROKEN })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [W] } })
      assert.equal(res.statusCode, 409, res.body)
      assert.match(res.json().error.message, /^Cannot expand: /)
      assert.match(res.json().error.message, LOST)
      assert.ok(!res.json().error.message.includes('replace/rebuild first'))
    })

    it('re-add: 409 with the sentence, nothing run', async () => {
      await build({ mdstat: MDSTAT_BROKEN })
      const res = await server.inject({ method: 'POST', url: `/v1/ahr/tank/disk/${X}/readd`, headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409, res.body)
      assert.match(res.json().error.message, /^Cannot re-add a disk: /)
      assert.match(res.json().error.message, LOST)
      assert.deepEqual(mutatingCalls(executor), [])
    })
  })

  /**
   * cr5.rg (review 2026-11-28, ahr-change 6): a replace of X by N is refused,
   * before any act, while a band that holds a live slice of X is short of a
   * member other than X. Node capture R1-R3: md takes N into the missing
   * member's place at once, `--replace X --with N` is refused (rc 1) and marks
   * X, and that mark takes the next disk added as X's replacement.
   */
  describe('cr5.rg: a replace is refused while a band of the outgoing disk is short of another member', () => {
    const replaceX = { method: 'POST' as const, url: `/v1/ahr/tank/disk/${X}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: W } }
    const replaceY = { ...replaceX, url: `/v1/ahr/tank/disk/${Y}/replace` }
    /** R3 on band 2 (raid1): the capture's a is Y's slice, n (rebuilding into b's place) is G's. */
    const R3_ON_R2 = tankWith('mdstat-replace-degraded-added-raid1.txt', 'md126', { loop0: 'sdr2', loop2: 'sdh2' })
    const refused = async (req: typeof replaceX, message: string) => {
      const res = await server.inject(req)
      assert.equal(res.statusCode, 409, res.body)
      assert.equal(res.json().error.code, 'CONFLICT', res.body)
      assert.equal(res.json().error.message, message)
      assert.equal(res.headers['x-anas-confirm-code'], undefined, 'no confirm code is minted')
      assert.equal(await readIntent('tank', dir), null, 'no intent is written')
      assert.deepEqual(mutatingCalls(executor), [])
    }

    it('R1: the other member removed, md idle: refused, md lists no failed member, Add spare first', async () => {
      await build({ mdstat: tankWith('mdstat-replace-degraded-other-idle-raid5.txt', 'md127', R1_ON_TANK) })
      await refused(replaceX, `Cannot replace ${X} by ${W}: tank-r1 is short of a member other than ${X} (2 of 3 members in sync), and md lists no failed member in it, so that member's disk is gone. md takes a disk added to tank-r1 into the missing member's place at once, so ANAS cannot copy ${X} onto ${W} there. Attach a new disk with Add spare first (md rebuilds tank-r1 onto it at once); once tank-r1 is whole, replace ${X}. This refusal has no confirm bypass.`)
    })

    it('R2: the other member listed faulty: refused, naming it by disk id, Replace it first', async () => {
      await build({ mdstat: tankWith('mdstat-replace-degraded-faulty-idle-raid5.txt', 'md127', R1_ON_TANK) })
      await refused(replaceX, `Cannot replace ${X} by ${W}: tank-r1 is short of a member other than ${X} (2 of 3 members in sync), and md lists ${Z} as faulty in it. md takes a disk added to tank-r1 into the missing member's place at once, so ANAS cannot copy ${X} onto ${W} there. Replace ${Z} first; once tank-r1 is whole, replace ${X}. This refusal has no confirm bypass.`)
    })

    it('R1 rebuilding onto a disk the operator attached: refused, wait for the rebuild', async () => {
      await build({ mdstat: tankWith('mdstat-replace-degraded-other-added-raid5.txt', 'md127', R1_ON_TANK) })
      await refused(replaceX, `Cannot replace ${X} by ${W}: md is rebuilding tank-r1 (1.1% done), and tank-r1 is short of a member other than ${X} (2 of 3 members in sync). Wait for md to finish the rebuild (the Hybrid RAID view shows its progress); once tank-r1 is whole, replace ${X}. This refusal has no confirm bypass.`)
    })

    it('no partial ops: every band of the outgoing disk is checked before any act (Y: band 1 whole, band 2 rebuilding)', async () => {
      await build({ mdstat: R3_ON_R2 })
      await refused(replaceY, `Cannot replace ${Y} by ${W}: md is rebuilding tank-r2 (1.0% done), and tank-r2 is short of a member other than ${Y} (1 of 2 members in sync). Wait for md to finish the rebuild (the Hybrid RAID view shows its progress); once tank-r2 is whole, replace ${Y}. This refusal has no confirm bypass.`)
    })

    it('a band past its redundancy keeps its own refusal, which answers first', async () => {
      const broken = MDSTAT_BASE.replace(/md127 : active raid5 sds1\[2\] sdr1\[1\] sdq1\[0\]\n[^\n]*\n/, 'md127 : broken raid5 sds1[2] sdr1[1](F)\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/1] [__U]\n')
      await build({ mdstat: tankWith('mdstat-replace-degraded-added-raid1.txt', 'md126', { loop0: 'sdr2', loop2: 'sdh2' }, broken) })
      const res = await server.inject(replaceY)
      assert.equal(res.statusCode, 409, res.body)
      assert.match(res.json().error.message, /^Cannot replace a disk: array tank-r1 has lost more members than it can rebuild from/)
    })

    it('a band whose member counts could not be read is not whole: refused', async () => {
      // DERIVED from the captured R1 idle block: its second line cut before
      // the `[3/2] [UU_]` group (a partial read). Without the counts the band
      // lists two healthy members and nothing else.
      await build({ mdstat: tankWith('mdstat-replace-degraded-other-idle-raid5.txt', 'md127', R1_ON_TANK).replace(' [3/2] [UU_]', '') })
      await refused(replaceX, `Cannot replace ${X} by ${W}: ANAS could not read md's member counts for tank-r1 in /proc/mdstat, so it does not know whether tank-r1 is short of a member. Check 'cat /proc/mdstat'; once tank-r1 is whole, replace ${X}. This refusal has no confirm bypass.`)
    })

    it('the /expand door\'s replace form refuses the same unread band', async () => {
      await build({ mdstat: tankWith('mdstat-replace-degraded-other-idle-raid5.txt', 'md127', R1_ON_TANK).replace(' [3/2] [UU_]', '') })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { replace: { oldDiskId: X, newDiskId: W } } })
      assert.equal(res.statusCode, 409, res.body)
      assert.match(res.json().error.message, new RegExp(`^Cannot replace ${X} by ${W}: ANAS could not read md's member counts for tank-r1`))
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
    })

    it('the /expand door\'s replace form already refuses the captured short bands (refuseDegraded, the busy gate)', async () => {
      for (const file of ['mdstat-replace-degraded-other-idle-raid5.txt', 'mdstat-replace-degraded-other-added-raid5.txt']) {
        await build({ mdstat: tankWith(file, 'md127', R1_ON_TANK) })
        const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { replace: { oldDiskId: X, newDiskId: W } } })
        assert.equal(res.statusCode, 409, res.body)
        assert.equal(res.json().error.code, 'CONFLICT', res.body)
        await server.close()
      }
    })

    it('NOT refused: the band is degraded BY the outgoing disk (R2 with X as the faulty member): the confirm is asked', async () => {
      await build({ mdstat: tankWith('mdstat-replace-degraded-faulty-idle-raid5.txt', 'md127', { loop0: 'sds1', loop1: 'sdr1', loop2: 'sdq1' }) })
      const res = await server.inject(replaceX)
      assert.equal(res.statusCode, 409, res.body)
      assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED', res.body)
    })
  })

  describe('POST /v1/ahr/:name/expand', () => {
    it('REFUSES a degraded pool with a plain 409 (no confirm bypass)', async () => {
      await build({ mdstat: MDSTAT_DEGRADED })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [W] } })
      assert.equal(res.statusCode, 409)
      const { error } = res.json()
      assert.equal(error.code, 'CONFLICT')
      assert.match(error.message, /degraded/)
      assert.equal(res.headers['x-anas-confirm-code'], undefined, 'degraded refusal must not mint a confirm code')
    })

    it('REFUSES a pool whose band cannot start, for the honest reason', async () => {
      await build({ mdstat: MDSTAT_INACTIVE })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [W] } })
      assert.equal(res.statusCode, 409)
      const { error } = res.json()
      assert.equal(error.code, 'CONFLICT')
      assert.match(error.message, /is inactive/)
      // An unreachable volume gets its own reason: there is no double-failure
      // window to warn about when nothing is being served at all.
      assert.match(error.message, /nothing to reshape/)
      assert.ok(!error.message.includes('double-failure'), error.message)
      assert.equal(res.headers['x-anas-confirm-code'], undefined, 'no confirm bypass')
    })

    // cr5.gr (gr1): node capture G4 (fixtures/ahr/mdstat-grow-refused.PROVENANCE.md):
    // a check on r2 makes the pool `scrubbing`; the first expansion refuses it.
    it('cr5.gr: REFUSES a pool md is checking with a plain 409 (no confirm bypass), nothing run', async () => {
      const check = readFileSync(join(import.meta.dirname, '../../fixtures/ahr/mdstat-grow-check-raid1.txt'), 'utf-8')
      const r2 = MDSTAT_BASE.split('\n').slice(1, 4).join('\n')
      await build({ mdstat: MDSTAT_BASE.replace(r2, check) })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [W] } })
      assert.equal(res.statusCode, 409, res.body)
      const { error } = res.json()
      assert.equal(error.code, 'CONFLICT')
      assert.match(error.message, /^Cannot expand: pool 'tank' is scrubbing\. An expansion never starts while md rebuilds, reshapes or checks a band/)
      assert.equal(res.headers['x-anas-confirm-code'], undefined, 'no confirm bypass')
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('REFUSES a second expansion while an intent exists (409)', async () => {
      await build()
      await writeIntent('tank', mkIntent('halted'), { dir })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [W] } })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /already has an expansion intent/)
    })

    it('confirm-gates with reshape realism, then drives the job and clears the intent', async () => {
      await build()
      // S (1 GiB) joins no band: a legal zero-step expansion (stranded capacity).
      const first = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [S] } })
      assert.equal(first.statusCode, 409, first.body)
      assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED')
      const warnings: string[] = first.json().error.warnings
      assert.ok(warnings.some(w => w.includes('hours to DAYS')))
      assert.ok(warnings.some(w => w.includes('Do NOT remove disks')))
      // S reaches no boundary at all, so the planner says so in plain words
      // rather than reporting it "stranded above the 0 GiB boundary".
      assert.ok(warnings.some(w => w.includes(`disk '${S}': none of its 1 GiB can be used`)), warnings.join(' | '))
      const code = first.headers['x-anas-confirm-code'] as string
      assert.ok(code)

      const second = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code }, payload: { addDisks: [S] } })
      assert.equal(second.statusCode, 202, second.body)
      const job = await waitForJob(jobQueue, second.json().job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.equal(await readIntent('tank', dir), null, 'intent cleared on completion')
      assert.deepEqual(mutatingCalls(executor), [], 'a zero-step plan mutates nothing')
    })
  })

  describe('cr.28: the privilege is checked before the intent is persisted', () => {
    it('a Sys.Audit-only confirmed expand is refused 403 and leaves NO intent behind', async () => {
      // build() with the daemon's own authority hook and 403 mapping
      // (server.ts), set BEFORE the routes register so they inherit them.
      executor = buildExecutor({})
      jobQueue = new JobQueue()
      const app = Fastify({ logger: false })
      server = app
      app.addHook('onRequest', (request, _reply, done) => runAsRequest(readRequestAuthority(request.headers), done))
      app.setErrorHandler((error, _request, reply) => {
        if (error instanceof JobForbiddenError)
          return reply.code(403).send({ error: { code: 'FORBIDDEN', message: error.message } })
        return reply.send(error)
      })
      await app.register(ahrExpansionRoutes, { prefix: '/v1', executor, jobQueue, confirmStore: new ConfirmStore(), diskIdentityCache: new DiskIdentityCache(executor), intentDir: dir, mdadmConfPath: join(dir, 'mdadm.conf') })
      const first = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [S] } })
      const code = first.headers['x-anas-confirm-code'] as string
      assert.ok(code, first.body)
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: { ...IDENTITY_HEADERS, 'x-anas-privileges': 'Sys.Audit', 'x-anas-confirm': code }, payload: { addDisks: [S] } })
      assert.equal(res.statusCode, 403, res.body)
      assert.equal(await readIntent('tank', dir), null, 'no intent stranded without a driver')
    })
  })

  describe('POST /v1/ahr/:name/expand/resume', () => {
    it('409s when there is no halted intent (absent AND running)', async () => {
      await build()
      let res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/resume', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /no halted expansion/)
      await writeIntent('tank', mkIntent('running'), { dir })
      res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/resume', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /state 'running'/)
    })

    it('recomputes from current topology + approved set and re-drives (202)', async () => {
      await build()
      await writeIntent('tank', mkIntent('halted'), { dir })
      // ident.3 (d): resume goes through a confirm naming the disks it is about
      // to partition — the approved set may be days old.
      const first = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/resume', headers: IDENTITY_HEADERS })
      assert.equal(first.statusCode, 409, first.body)
      assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED')
      const code = first.headers['x-anas-confirm-code'] as string
      assert.ok(code)
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/resume', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code } })
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(jobQueue, res.json().job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.equal(await readIntent('tank', dir), null)
    })
  })

  describe('the intent is keyed by NAME — identity decides whose it is (ident.3)', () => {
    /** An intent written for an EARLIER pool named `tank` (its array is gone). */
    function staleIntent(state: AhrExpansionIntent['state']): AhrExpansionIntent {
      return { ...mkIntent(state), arrayUuids: ['77777777:77777777:77777777:77777777'] }
    }

    it('a stale HALTED intent is not this pool\'s: resume has nothing to resume, abandon nothing to abandon', async () => {
      await build()
      await writeIntent('tank', staleIntent('halted'), { dir })
      const resume = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/resume', headers: IDENTITY_HEADERS })
      assert.equal(resume.statusCode, 409)
      assert.match(resume.json().error.message, /no halted expansion/)
      const abandon = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/abandon', headers: IDENTITY_HEADERS })
      assert.equal(abandon.statusCode, 409)
      assert.match(abandon.json().error.message, /no expansion intent/)
    })

    it('a stale intent refuses nothing: a new expand proceeds and its intent REPLACES the stale one, recording this pool', async () => {
      await build()
      await writeIntent('tank', staleIntent('running'), { dir })
      const first = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [S] } })
      assert.equal(first.statusCode, 409, first.body)
      assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED', 'the stale intent did not block the expand')
      const code = first.headers['x-anas-confirm-code'] as string
      // Hold the job so the freshly written intent can be read back.
      const submit = jobQueue.submit.bind(jobQueue)
      const written: (AhrExpansionIntent | null)[] = []
      jobQueue.submit = (...[op, who, handler, opts]: Parameters<JobQueue['submit']>) => submit(op, who, async (...args: Parameters<typeof handler>) => {
        written.push(await readIntent('tank', dir))
        return handler(...args)
      }, opts)
      const second = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code }, payload: { addDisks: [S] } })
      assert.equal(second.statusCode, 202, second.body)
      await waitForJob(jobQueue, second.json().job.id)
      assert.equal(written.length, 1, 'an intent was written for the new expansion')
      assert.deepEqual(written[0]?.arrayUuids?.sort(), ['aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa', 'bbbbbbbb:bbbbbbbb:bbbbbbbb:bbbbbbbb'])
    })

    it('resume RE-CHECKS every approved disk: one that became something else while halted is refused, nothing driven', async () => {
      await build()
      // The halted expansion approved D1 — which is now a member of pool `quad`.
      await writeIntent('tank', { ...mkIntent('halted'), approvedDisks: [X, Y, Z, D1] }, { dir })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/resume', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409, res.body)
      assert.equal(res.json().error.code, 'CONFLICT')
      assert.match(res.json().error.message, new RegExp(`disk '${D1}' is no longer available .*may have been reused`))
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
      assert.deepEqual(mutatingCalls(executor), [])
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })

    it('cr5.rm: md lists a band member the expansion does not know: 409 before any confirm, naming the way out; nothing driven', async () => {
      await build()
      // The halted expansion approved Y, Z and S; md lists X in tank-r1 (a disk
      // md took into a member's place after the expansion started).
      await writeIntent('tank', { ...mkIntent('halted'), approvedDisks: [Y, Z, S] }, { dir })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/resume', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409, res.body)
      assert.equal(res.json().error.code, 'CONFLICT')
      assert.equal(res.json().error.message, `Cannot resume the expansion of pool 'tank': md lists ${X} in tank-r1, a disk this expansion does not know. `
      + `md took it into a member's place after the expansion started (a hot spare or a replacement disk), and ANAS cannot resume an expansion whose bands changed. `
      + `Abandon the expansion, then start a new Expand. Abandon leaves any slice this expansion made on ${S}, which md lists in no band of this pool: `
      + `once you have checked that nothing else uses it, wipe each one the node's Disks view shows partitioned (Wipe Disk) before you choose it for a pool again. This refusal has no confirm bypass.`)
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
      assert.deepEqual(mutatingCalls(executor), [])
      assert.equal((await readIntent('tank', dir))?.state, 'halted')
    })
  })

  describe('POST /v1/ahr/:name/expand/abandon', () => {
    it('confirm-gates naming the kept layout, then clears the intent (202)', async () => {
      await build()
      await writeIntent('tank', mkIntent('halted'), { dir })
      const first = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/abandon', headers: IDENTITY_HEADERS })
      assert.equal(first.statusCode, 409, first.body)
      assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED')
      const warnings: string[] = first.json().error.warnings
      assert.ok(warnings.some(w => w.includes('tank-r1 raid5×3')), 'names the current layout concretely')
      assert.ok(warnings.some(w => w.includes('nothing is rolled back')))
      const code = first.headers['x-anas-confirm-code'] as string

      const second = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/abandon', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code } })
      assert.equal(second.statusCode, 202, second.body)
      const job = await waitForJob(jobQueue, second.json().job.id)
      assert.equal(job.status, 'completed')
      assert.equal(await readIntent('tank', dir), null)
    })

    it('409s with no intent, and while the expansion is running', async () => {
      await build()
      let res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/abandon', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      await writeIntent('tank', mkIntent('running'), { dir })
      res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/abandon', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /currently being driven/)
    })

    // cr5.sg: `members` lists ROWS — an attached hot spare's slice is one — so
    // counting rows printed a three-disk band with a spare as raid5×4. The
    // band's real width is md's own slot count (`raidDevices`, the [n/m] of
    // mdstat), the same field the dashboard band brief counts from.
    it('names the band width as md counts it — an attached spare slice is not a member', async () => {
      await build({ mdstat: MDSTAT_BASE.replace('md127 : active raid5 sds1[2]', 'md127 : active raid5 sdg1[3](S) sds1[2]') })
      // F (sdg) is the spare: one band-1 slice, (S) in md127.
      const tree = JSON.parse(ahrLsblkJson()) as { blockdevices: { name: string, children?: object[] }[] }
      tree.blockdevices.find(d => d.name === 'sdg')!.children = [{ name: 'sdg1', type: 'part', size: B1_CLAMPED_2G, fstype: 'linux_raid_member', mountpoint: null, partlabel: 'tank-d4-b1', children: [] }]
      executor.prependFixture({ command: '/usr/bin/lsblk', args: [...AHR_LSBLK_ARGS], result: { stdout: JSON.stringify(tree), stderr: '', exitCode: 0 } })
      await writeIntent('tank', mkIntent('halted'), { dir })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/abandon', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409, res.body)
      assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
      const warnings: string[] = res.json().error.warnings
      assert.ok(warnings.some(w => w.includes('tank-r1 raid5×3')), warnings.join(' | '))
      assert.ok(!warnings.some(w => w.includes('raid5×4')), 'the spare slice is not counted as a member')
    })

    // cr5.sg fail-closed rule: a read that could not see the slot count (no
    // [n/m] on mdstat — the GT-8 inactive shape) never prints a number.
    it('prints the level alone when md shows no slot count — never a guessed number', async () => {
      await build({ mdstat: MDSTAT_INACTIVE })
      await writeIntent('tank', mkIntent('halted'), { dir })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/abandon', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409, res.body)
      assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
      const warnings: string[] = res.json().error.warnings
      assert.ok(warnings.some(w => w.includes('tank-r1 raid5, tank-r2 raid1×2')), warnings.join(' | '))
      assert.ok(!warnings.some(w => /tank-r1 raid5×\d/.test(w)), 'no count when mdstat carried no [n/m]')
    })
  })

  // cr3 AHR-CORE-M2 (review probe p4): the pool's OWN hot spare passed the
  // "already a member" test (a spare is not a band member), resolved from the
  // pool itself with no availability check, and the executor pulled the spare
  // slice out of its band before the grow. Any disk the pool holds in another
  // role is refused at every door that builds an approved set.
  describe('cr3 M2: a disk the pool holds as a hot spare is never added or swapped in', () => {
    // F (sdg) is quad's hot spare: one band-1 slice, (S) in md125.
    const MDSTAT_SPARE = MDSTAT_BASE.replace('md125 : active raid5 sda1[3]', 'md125 : active raid5 sdg1[4](S) sda1[3]')
    function withSpareTree(): void {
      const tree = JSON.parse(ahrLsblkJson()) as { blockdevices: { name: string, children?: object[] }[] }
      tree.blockdevices.find(d => d.name === 'sdg')!.children = [{ name: 'sdg1', type: 'part', size: B1_CLAMPED_2G, fstype: 'linux_raid_member', mountpoint: null, partlabel: 'quad-d5-b1', children: [] }]
      executor.prependFixture({ command: '/usr/bin/lsblk', args: [...AHR_LSBLK_ARGS], result: { stdout: JSON.stringify(tree), stderr: '', exitCode: 0 } })
    }

    it('expand/plan with the spare in addDisks answers 400 naming it, with no mutation', async () => {
      await build({ mdstat: MDSTAT_SPARE })
      withSpareTree()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/quad/expand/plan', payload: { addDisks: [F] } })
      assert.equal(res.statusCode, 400, res.body)
      assert.match(res.json().error.message, new RegExp(`disk '${F}' is a hot spare of pool 'quad' — detach it first`))
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('expand with the spare answers 400 before any confirm', async () => {
      await build({ mdstat: MDSTAT_SPARE })
      withSpareTree()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/quad/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [F] } })
      assert.equal(res.statusCode, 400, res.body)
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
    })

    // cr3 review 11: a member-role disk outside every band's membership (an
    // INACTIVE band lists its members as (S) rows) was called a "hot spare".
    it('cr3 review 11: the refusal names the disk\'s real role, never "hot spare" for a member', async () => {
      await build({ mdstat: MDSTAT_INACTIVE })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/plan', payload: { addDisks: [X] } })
      assert.equal(res.statusCode, 400, res.body)
      assert.ok(!res.json().error.message.includes('hot spare'), res.body)
      assert.match(res.json().error.message, new RegExp(`disk '${X}' is a member disk .*of pool 'tank'`))
    })

    it('replace onto the spare answers 400 (a spare is never promoted to a member by Replace)', async () => {
      await build({ mdstat: MDSTAT_SPARE })
      withSpareTree()
      const res = await server.inject({ method: 'POST', url: `/v1/ahr/quad/disk/${D1}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: F } })
      assert.equal(res.statusCode, 400, res.body)
      assert.match(res.json().error.message, new RegExp(`replacement disk '${F}' is a hot spare of pool 'quad'`))
      assert.deepEqual(mutatingCalls(executor), [])
    })
  })

  // cr3 (handed from the AHR-panel review, L7): the expansion confirm named no
  // disk that the expansion writes over. Every introduced disk is named.
  describe('cr3: the expand and replace confirms name every disk they overwrite', () => {
    it('expand: the added disk is named first in the confirm warnings', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [W] } })
      assert.equal(res.statusCode, 409, res.body)
      const warnings: string[] = res.json().error.warnings
      assert.match(warnings[0], new RegExp(`^${W} \\(4\\.01 GiB\\) will be partitioned for the pool: anything stored on it is permanently erased$`))
      assert.equal(warnings.filter(w => w.includes('permanently erased')).length, 1, 'only the disk joining')
    })

    it('replace: the incoming disk is named', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: `/v1/ahr/tank/disk/${X}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: W } })
      assert.equal(res.statusCode, 409, res.body)
      assert.ok((res.json().error.warnings as string[]).some(w => w.startsWith(`${W} (`) && w.includes('permanently erased')))
    })
  })

  describe('POST /v1/ahr/:name/disk/:oldId/replace', () => {
    it('rejects a too-small replacement with the planner message VERBATIM (400)', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: `/v1/ahr/tank/disk/${X}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: S } })
      assert.equal(res.statusCode, 400, res.body)
      const { error } = res.json()
      assert.equal(error.code, 'VALIDATION_ERROR')
      // The §2.5 replacement-slack refusal, word for word from the planner.
      assert.match(error.message, /too small for band 1/)
      assert.match(error.message, /§2\.5 replacement-slack check/)
      assert.deepEqual(mutatingCalls(executor), [], 'refused before any destructive action')
    })

    it('rejects a non-member old disk (400)', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: `/v1/ahr/tank/disk/${W}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: S } })
      assert.equal(res.statusCode, 400)
      assert.match(res.json().error.message, /not a member/)
    })

    it('confirm-gates the replace with copy realism + retire notice', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: `/v1/ahr/tank/disk/${X}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: W } })
      assert.equal(res.statusCode, 409, res.body)
      assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
      const warnings: string[] = res.json().error.warnings
      assert.ok(warnings.some(w => w.includes('mdadm --replace')))
      assert.ok(warnings.some(w => w.includes('retired')))
      assert.ok(res.headers['x-anas-confirm-code'])
      assert.deepEqual(mutatingCalls(executor), [])
    })

    // cr.64b2-iii (K, cr.64cr residual): the retire classifies the outgoing
    // disk's slices before zeroing anything. Here the low-level probe never
    // RUNS — the executor throws on `blkid -p` for the slice (the binary is
    // gone). A read that never happened must not call the slice `blank`
    // (blank zaps): the verdict is foreign, the table stays, and the
    // sentence naming what happened rides the job's progress.
    it('cr.64b2-iii: a blkid that cannot spawn keeps the retired disk\'s table — no zap argv, the sentence in the progress', async () => {
      await build({ driveReplaceOf: F })
      executor.addFixture({ command: '/usr/sbin/blkid', args: ['-p', `/dev/disk/by-id/${D1}-part1`], throws: new Error('spawn /usr/sbin/blkid ENOENT') })
      const first = await server.inject({ method: 'POST', url: `/v1/ahr/quad/disk/${D1}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: F } })
      const code = first.headers['x-anas-confirm-code'] as string
      assert.ok(code, first.body)
      const second = await server.inject({ method: 'POST', url: `/v1/ahr/quad/disk/${D1}/replace`, headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code }, payload: { newDiskId: F } })
      assert.equal(second.statusCode, 202, second.body)
      const job = await waitForJob(jobQueue, second.json().job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      // Nothing was zapped or zeroed on the outgoing disk.
      const zaps = executor.calls.filter(c => (c.command === '/usr/sbin/sgdisk' && c.args.includes('--zap-all')) || c.command === '/usr/sbin/wipefs' || (c.command === '/usr/sbin/mdadm' && c.args.includes('--zero-superblock')))
      assert.deepEqual(zaps, [], JSON.stringify(zaps))
      // The probe's own sentence, naming what happened, in the progress.
      assert.match(job.progress ?? '', /could not be probed by blkid -p \(the probe could not run: spawn \/usr\/sbin\/blkid ENOENT\) — a partition whose content cannot be read is not judged blank/)
    })

    // cr.64b2-iii (J, cr.57 (b)): the retire's kept-table sentence with an
    // EMPTY foreign list — reached when the disk's tree names no partitions
    // at all — must still read as a sentence. Before, it printed `()` and
    // claimed slices were cleared when nothing was.
    it('cr.64b2-iii: a retire finding no partitions keeps the table with a sentence that names the case, logged once', async () => {
      await build({ driveReplaceOf: F, retireTreeEmpty: D1 })
      // The retire's log line goes to the daemon's stdout (no log sink is
      // wired through submitExpansion) — capture it for the "once" count.
      const written: string[] = []
      const origWrite = process.stdout.write.bind(process.stdout)
      process.stdout.write = ((chunk: any): boolean => {
        written.push(String(chunk))
        return true
      }) as typeof process.stdout.write
      let job: Job
      try {
        const first = await server.inject({ method: 'POST', url: `/v1/ahr/quad/disk/${D1}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: F } })
        const code = first.headers['x-anas-confirm-code'] as string
        assert.ok(code, first.body)
        const second = await server.inject({ method: 'POST', url: `/v1/ahr/quad/disk/${D1}/replace`, headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code }, payload: { newDiskId: F } })
        assert.equal(second.statusCode, 202, second.body)
        job = await waitForJob(jobQueue, second.json().job.id)
      }
      finally {
        process.stdout.write = origWrite
      }
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const kept = job.progress ?? ''
      assert.match(kept, /^Leaving the partition table on ata-QUAD_D1 — no partition on it is provably this pool's, so nothing was cleared and the table stays$/)
      assert.ok(!kept.includes('()'), 'the empty list must not print empty parens')
      const logged = written.filter(l => l.includes('status=retired-table-kept'))
      assert.equal(logged.length, 1, `logged once: ${logged.join(' | ')}`)
      assert.match(logged[0], /detail=Leaving the partition table on ata-QUAD_D1 — no partition on it is provably this pool's/)
      // Nothing was zapped or zeroed.
      const zaps = executor.calls.filter(c => (c.command === '/usr/sbin/sgdisk' && c.args.includes('--zap-all')) || c.command === '/usr/sbin/wipefs' || (c.command === '/usr/sbin/mdadm' && c.args.includes('--zero-superblock')))
      assert.deepEqual(zaps, [], JSON.stringify(zaps))
    })
  })

  // ---- Zero-gain expand guard (ahrexpand.1, AHR-DESIGN §5.2) ----------------
  // The "quad" pool is 4×2 GiB, one band raid5×4 — the §5.2 shape at GiB
  // scale. The guard measures band math against band math, so the LV's exact
  // size no longer enters it; the numbers are the story's clean 2/4 GiB.
  //
  // The refusal is the PLANNER's own pending-capacity line, lifted verbatim —
  // and because a replace is unlocked by another replace (band 1 keeps its
  // four members), the second 4 GiB disk unlocks the [2,4 GiB] band alone.

  const QUAD_PENDING_LINE = '2 GiB of new capacity is pending — replace one more disk with ≥4 GiB to unlock ~2 GiB'
  const QUAD_ZERO_GAIN = `This plan adds no usable capacity: ${QUAD_PENDING_LINE}`

  describe('zero-gain expand guard (ahrexpand.1, §5.2)', () => {
    it('plan response: the exact §5.2 shape carries usableGain 0 + the shortfall and the unlock', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/quad/expand/plan', payload: { replace: { oldDiskId: D1, newDiskId: E } } })
      assert.equal(res.statusCode, 200, res.body)
      const { data } = res.json() as { data: AhrExpansionPlanResponse }
      assert.equal(data.usableGain, 0)
      assert.deepEqual(data.zeroGain, {
        shortfall: QUAD_ZERO_GAIN,
        unlockSize: 4 * GIB,
        unlockGain: 2 * GIB,
      })
      // …and the refusal quotes the planner's own warning, not a second
      // sentence that could drift from it.
      assert.ok(data.warnings.includes(QUAD_PENDING_LINE), data.warnings.join(' | '))
      assert.deepEqual(mutatingCalls(executor), [])
    })

    it('plan response: two 4 GiB disks → positive gain, no zeroGain', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/quad/expand/plan', payload: { replace: { oldDiskId: D1, newDiskId: E }, addDisks: [E2] } })
      assert.equal(res.statusCode, 200, res.body)
      const { data } = res.json() as { data: AhrExpansionPlanResponse }
      // Band 1 grows raid5×4 → raid5×5 (+2 GiB); the [2,4GiB] band forms
      // RAID1×2 (+2 GiB).
      assert.equal(data.usableGain, 4 * GIB)
      assert.equal(data.zeroGain, undefined)
    })

    it('expand: the zero-gain plan is refused with the guiding 409; the confirm code runs the job', async () => {
      await build({ driveReplaceOf: E })
      const first = await server.inject({ method: 'POST', url: '/v1/ahr/quad/expand', headers: IDENTITY_HEADERS, payload: { replace: { oldDiskId: D1, newDiskId: E } } })
      assert.equal(first.statusCode, 409, first.body)
      const { error } = first.json()
      assert.equal(error.code, 'CONFIRMATION_REQUIRED')
      // The MESSAGE is the guidance: the exact shortfall and what unlocks it.
      assert.equal(error.message, QUAD_ZERO_GAIN)
      const code = first.headers['x-anas-confirm-code'] as string
      assert.ok(code)
      assert.deepEqual(mutatingCalls(executor), [], 'refused before any destructive action')

      // The honest zero-gain case is still reachable — and the bypass does not
      // just mint a 202: the job RUNS the replace.
      const second = await server.inject({ method: 'POST', url: '/v1/ahr/quad/expand', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code }, payload: { replace: { oldDiskId: D1, newDiskId: E } } })
      assert.equal(second.statusCode, 202, second.body)
      const job = await waitForJob(jobQueue, second.json().job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.ok(
        mutatingCalls(executor).some(c => c.command === '/usr/sbin/mdadm' && c.args.includes('--replace') && c.args.includes('/dev/sda1')),
        JSON.stringify(mutatingCalls(executor)),
      )
      assert.equal(await readIntent('quad', dir), null, 'intent cleared on completion')
    })

    it('guided replace: the repair headline stays; the zero-gain fact is a warning, and the code runs the job', async () => {
      await build({ driveReplaceOf: F })
      const first = await server.inject({ method: 'POST', url: `/v1/ahr/quad/disk/${D1}/replace`, headers: IDENTITY_HEADERS, payload: { newDiskId: F } })
      assert.equal(first.statusCode, 409, first.body)
      const { error } = first.json()
      assert.equal(error.code, 'CONFIRMATION_REQUIRED')
      // Replace is a REPAIR verb: swapping a failing disk for one of the same
      // size is the point, so the headline is the repair and the zero-gain
      // fact is stated ONCE, below it.
      assert.equal(error.message, `Replacing disk '${D1}' in pool 'quad'`)
      const warnings: string[] = error.warnings
      assert.equal(
        warnings[0],
        'This plan adds no usable capacity: the replacement only inherits the bands its predecessor already served',
      )
      assert.equal(warnings.filter(w => w.includes('adds no usable capacity')).length, 1, 'said once')
      const code = first.headers['x-anas-confirm-code'] as string
      assert.ok(code)
      assert.deepEqual(mutatingCalls(executor), [])

      const second = await server.inject({ method: 'POST', url: `/v1/ahr/quad/disk/${D1}/replace`, headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code }, payload: { newDiskId: F } })
      assert.equal(second.statusCode, 202, second.body)
      const job = await waitForJob(jobQueue, second.json().job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.ok(
        mutatingCalls(executor).some(c => c.command === '/usr/sbin/mdadm' && c.args.includes('--replace') && c.args.includes('/dev/sda1')),
        JSON.stringify(mutatingCalls(executor)),
      )
      assert.equal(await readIntent('quad', dir), null, 'intent cleared on completion')
    })

    it('a positive-gain expand is NOT zero-gain gated (normal confirm surface, unchanged message)', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/quad/expand', headers: IDENTITY_HEADERS, payload: { replace: { oldDiskId: D1, newDiskId: E }, addDisks: [E2] } })
      assert.equal(res.statusCode, 409, res.body)
      const { error } = res.json()
      assert.equal(error.code, 'CONFIRMATION_REQUIRED')
      assert.equal(error.message, `Expanding AHR pool 'quad' starts an online reshape`)
      assert.ok(!error.message.includes('no usable capacity'))
      assert.ok(res.headers['x-anas-confirm-code'])
    })

    it('no reachable target: a zero-step plan flows unchanged (409 confirm → 202 → no-op, intent cleared)', async () => {
      await build()
      const first = await server.inject({ method: 'POST', url: '/v1/ahr/quad/expand', headers: IDENTITY_HEADERS, payload: { addDisks: [G] } })
      assert.equal(first.statusCode, 409, first.body)
      const { error } = first.json()
      assert.equal(error.code, 'CONFIRMATION_REQUIRED')
      // The guidance carries the planner's own line about the added disk,
      // verbatim — and an ADD-shaped plan is unlocked by another ADD.
      assert.equal(
        error.message,
        `This plan adds no usable capacity: disk '${G}': none of its 1 GiB can be used — it does not reach `
        + `the pool's lowest band boundary at 2 GiB, and existing band boundaries are immutable; `
        + `add one more disk of ≥2 GiB to unlock ~2 GiB`,
      )
      const code = first.headers['x-anas-confirm-code'] as string
      assert.ok(code)

      const second = await server.inject({ method: 'POST', url: '/v1/ahr/quad/expand', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code }, payload: { addDisks: [G] } })
      assert.equal(second.statusCode, 202, second.body)
      const job = await waitForJob(jobQueue, second.json().job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.equal(await readIntent('quad', dir), null, 'intent cleared on completion')
      assert.deepEqual(mutatingCalls(executor), [], 'a zero-step plan mutates nothing')
    })
  })
})

/**
 * Story cr.38 session A — abandon checks the intent's id and state in the job
 * (WAVE3-DESIGN §2.3 "resume / abandon": `clearIntent` checks neither). The
 * confirmed abandon is held behind four placeholder jobs; the intent is
 * resumed (running again) or replaced by another expansion's (a new id)
 * while it waits; the job refuses and the intent file is left as it is.
 */
describe('cr.38 — abandon re-checks the intent in the job (ruling (j))', () => {
  let dir: string
  let executor: MockExecutor
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cr38-abandon-'))
    executor = buildExecutor()
    jobQueue = new JobQueue()
    server = Fastify({ logger: false })
    await server.register(ahrExpansionRoutes, { prefix: '/v1', executor, jobQueue, confirmStore: new ConfirmStore(), diskIdentityCache: new DiskIdentityCache(executor), intentDir: dir })
  })
  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(jobQueue)
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  })

  const URL = '/v1/ahr/tank/expand/abandon'

  async function confirmedBehindFullQueue(): Promise<{ id: string, release: () => void }> {
    const first = await server.inject({ method: 'POST', url: URL, headers: IDENTITY_HEADERS })
    assert.equal(first.statusCode, 409, first.body)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    for (let i = 0; i < 4; i++)
      jobQueue.submit('test.hold', { user: 'test', uid: 0 }, () => held)
    const res = await server.inject({ method: 'POST', url: URL, headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(res.statusCode, 202, res.body)
    const id = res.json().job.id as string
    assert.equal(jobQueue.get(id)?.status, 'queued')
    return { id, release }
  }

  it('an intent resumed (running) while the confirmed abandon waits is NOT cleared — the job refuses', async () => {
    const halted = mkIntent('halted')
    await writeIntent('tank', halted, { dir })
    const { id, release } = await confirmedBehindFullQueue()
    await writeIntent('tank', { ...halted, state: 'running' }, { dir })
    release()
    const job = await waitForJob(jobQueue, id)
    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error?.code, 'CONFLICT')
    assert.match(job.error!.message, /currently being driven/)
    assert.equal((await readIntent('tank', dir))?.state, 'running', 'the running intent is untouched')
  })

  it('an intent REPLACED by another expansion\'s while the confirmed abandon waits is NOT cleared — STATE_CHANGED', async () => {
    await writeIntent('tank', mkIntent('halted'), { dir })
    const { id, release } = await confirmedBehindFullQueue()
    const other = mkIntent('halted')
    await writeIntent('tank', other, { dir })
    release()
    const job = await waitForJob(jobQueue, id)
    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error?.code, 'STATE_CHANGED')
    assert.equal((await readIntent('tank', dir))?.id, other.id, 'the other expansion\'s intent is untouched')
  })

  it('a code minted for one intent does not abandon another: the resend answers STATE_CHANGED with a fresh code', async () => {
    await writeIntent('tank', mkIntent('halted'), { dir })
    const first = await server.inject({ method: 'POST', url: URL, headers: IDENTITY_HEADERS })
    const other = mkIntent('halted')
    await writeIntent('tank', other, { dir })
    const res = await server.inject({ method: 'POST', url: URL, headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'STATE_CHANGED')
    assert.ok(res.headers['x-anas-confirm-code'])
    assert.equal((await readIntent('tank', dir))?.id, other.id)
  })

  it('the abandon confirm signs the whole request — no presentation-only fields', () => {
    assert.deepEqual(AHR_ABANDON_PRESENTATION_ONLY, {})
  })
})

/**
 * Story cr.38 session B — the LONG AHR verbs re-gate in the job (WAVE3-DESIGN
 * §2.3 rows "expand", "resume", "replace", "readd"; §8.2 race tests). Each
 * "Missing" cell gets the H8 race: the operator confirms, the job waits in
 * the real queue behind four held slots, the node changes, the slots are
 * released — and the job refuses with the gate's code before any mutating
 * argv, leaving the intent it was submitted for HALTED (never `running` with
 * nothing driving it).
 *
 * Fixtures: the GiB-aligned synthetic `tank` of this file (its shapes are the
 * stage-0 captures' at GiB scale — see ahr-expand-exec.test.ts). The flips
 * are this harness's own variants: `MDSTAT_DEGRADED` (a member lost from
 * md127), the inventory with one disk carrying a ZFS partition, and md127/
 * md126 answering new array UUIDs (the pool destroyed and re-created).
 */
describe('cr.38 session B — expand, resume, replace and readd re-gate in the job (ruling (j))', () => {
  let dir: string
  let executor: MockExecutor
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cr38b-'))
    executor = buildExecutor()
    jobQueue = new JobQueue()
    server = Fastify({ logger: false })
    await server.register(ahrExpansionRoutes, { prefix: '/v1', executor, jobQueue, confirmStore: new ConfirmStore(), diskIdentityCache: new DiskIdentityCache(executor), intentDir: dir })
  })
  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(jobQueue)
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  })

  interface Verb { url: string, payload?: Record<string, unknown> }
  const EXPAND: Verb = { url: '/v1/ahr/tank/expand', payload: { addDisks: [W] } }
  const RESUME: Verb = { url: '/v1/ahr/tank/expand/resume' }
  const REPLACE: Verb = { url: `/v1/ahr/tank/disk/${X}/replace`, payload: { newDiskId: W } }
  const READD: Verb = { url: `/v1/ahr/tank/disk/${X}/readd` }

  async function confirmBehindFullQueue(verb: Verb): Promise<{ id: string, release: () => void }> {
    const first = await server.inject({ method: 'POST', url: verb.url, headers: IDENTITY_HEADERS, payload: verb.payload })
    assert.equal(first.statusCode, 409, first.body)
    assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED', first.body)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    for (let i = 0; i < 4; i++)
      jobQueue.submit('test.hold', { user: 'test', uid: 0 }, () => held)
    const res = await server.inject({ method: 'POST', url: verb.url, headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string }, payload: verb.payload })
    assert.equal(res.statusCode, 202, res.body)
    const id = res.json().job.id as string
    assert.equal(jobQueue.get(id)?.status, 'queued', 'the confirmed job waits behind the held slots')
    return { id, release }
  }

  async function refusedInJob(id: string, release: () => void, code: string, message: RegExp): Promise<Job> {
    const before = mutatingCalls(executor).length
    release()
    const job = await waitForJob(jobQueue, id)
    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error?.code, code, JSON.stringify(job.error))
    assert.match(job.error!.message, message)
    assert.deepEqual(mutatingCalls(executor).slice(before), [], 'no mutating argv')
    return job
  }

  /** `W` now carries a ZFS partition — another pool's vdev (the inventory shape of this file, one child added). */
  function wBecomesAZfsVdev(): void {
    const inventory = JSON.parse(inventoryLsblkJson()) as { blockdevices: { name: string, children: unknown[] }[] }
    inventory.blockdevices.find(d => d.name === 'sdt')!.children = [{ name: 'sdt1', type: 'part', size: SIZE_4G - 2 * MIB, fstype: 'zfs_member', mountpoint: null }]
    executor.prependFixture({ command: '/usr/bin/lsblk', args: [...LSBLK_ARGS], result: { stdout: JSON.stringify(inventory), stderr: '', exitCode: 0 } })
  }

  /** Pool `tank` destroyed and re-created under its name: both band arrays answer new UUIDs. */
  function tankRecreated(): void {
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: { stdout: exportFor('tank-r1', 'raid5', 3, 'dddddddd:dddddddd:dddddddd:dddddddd'), stderr: '', exitCode: 0 } })
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md126'], result: { stdout: exportFor('tank-r2', 'raid1', 2, 'eeeeeeee:eeeeeeee:eeeeeeee:eeeeeeee'), stderr: '', exitCode: 0 } })
  }

  function tankDegrades(): void {
    executor.prependFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: MDSTAT_DEGRADED, stderr: '', exitCode: 0 } })
  }

  async function intentState(): Promise<string | undefined> {
    return (await readIntent('tank', dir))?.state
  }

  // --- control ---------------------------------------------------------------

  it('control: with nothing changed the held expand passes its re-check and goes on to partition the new disk', async () => {
    const { id, release } = await confirmBehindFullQueue(EXPAND)
    release()
    const job = await waitForJob(jobQueue, id)
    // The harness has no per-disk tree for W, so the partition step itself
    // fails — AFTER every gate passed, which is all the control asserts.
    assert.ok(!['CONFLICT', 'STATE_CHANGED', 'IDENTITY_MISMATCH'].includes(job.error?.code ?? ''), JSON.stringify(job.error))
    assert.match(job.error?.message ?? '', /disk|partition/, JSON.stringify(job.error))
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/lsblk' && c.args.join(' ') === diskLsblkArgs(`/dev/disk/by-id/${W}`).join(' ')), 'the partition step ran')
  })

  // --- expand: composability, degraded, identity --------------------------------

  it('expand: the new disk becomes another pool\'s vdev between the confirm and the job — refused, nothing written, the intent halted', async () => {
    const { id, release } = await confirmBehindFullQueue(EXPAND)
    wBecomesAZfsVdev()
    await refusedInJob(id, release, 'CONFLICT', new RegExp(`disk '${W}' is no longer available .*nothing more was done to pool 'tank'`))
    assert.equal(await intentState(), 'halted', 'resumable or abandonable — never a running intent nobody drives')
  })

  it('expand: a member lost between the confirm and the job — the §4 refusal in the job, nothing written, the intent halted', async () => {
    const { id, release } = await confirmBehindFullQueue(EXPAND)
    tankDegrades()
    await refusedInJob(id, release, 'CONFLICT', /^Cannot expand: array tank-r1 is degraded/)
    assert.equal(await intentState(), 'halted')
  })

  it('cr5 C1: a band fails between the confirm and the job — the band-lost sentence in the job, the intent halted, and the halt notice never calls the pool usable (review 3 finding 2)', async () => {
    const { id, release } = await confirmBehindFullQueue(EXPAND)
    executor.prependFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: MDSTAT_BASE.replace(/md127 : active raid5 sds1\[2\] sdr1\[1\] sdq1\[0\]\n[^\n]*\n/, 'md127 : broken raid5 sds1[2] sdr1[1](F)\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/1] [__U]\n'), stderr: '', exitCode: 0 } })
    await refusedInJob(id, release, 'CONFLICT', /^Cannot expand: array tank-r1 has lost more members than it can rebuild from \(1 of 3 in sync\)/)
    assert.equal(await intentState(), 'halted')
    const notices = executor.calls.filter(c => c.command === '/usr/bin/perl').map(c => c.args.slice(2).join(' | '))
    const halt = notices.find(n => n.includes('AHR expansion halted: tank')) ?? ''
    assert.match(halt, /The expansion is halted and the pool is NOT usable as it stands: recover the array first, then Resume or Abandon the expansion\.$/, notices.join(' || '))
    assert.ok(!halt.includes('(usable)'))
  })

  it('expand: the pool destroyed and re-created under its name between the confirm and the job — IDENTITY_MISMATCH, nothing written', async () => {
    const { id, release } = await confirmBehindFullQueue(EXPAND)
    tankRecreated()
    await refusedInJob(id, release, 'IDENTITY_MISMATCH', /AHR pool 'tank'/)
  })

  it('expand: the intent replaced by another expansion\'s while the job waits — STATE_CHANGED, the other intent untouched', async () => {
    const { id, release } = await confirmBehindFullQueue(EXPAND)
    const other = { ...mkIntent('halted'), arrayUuids: ['aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa'] }
    await writeIntent('tank', other, { dir })
    await refusedInJob(id, release, 'STATE_CHANGED', /AHR pool 'tank' changed since you confirmed/)
    assert.equal((await readIntent('tank', dir))?.id, other.id)
    assert.equal(await intentState(), 'halted', 'the other expansion\'s intent keeps its own state')
  })

  // --- resume: as expand -----------------------------------------------------

  it('resume: a disk the halted expansion approved becomes another pool\'s vdev between the confirm and the job — refused, halted again', async () => {
    await writeIntent('tank', { ...mkIntent('halted'), approvedDisks: [X, Y, Z, W] }, { dir })
    const { id, release } = await confirmBehindFullQueue(RESUME)
    assert.equal(await intentState(), 'running', 'the route flipped it to running for the job')
    wBecomesAZfsVdev()
    await refusedInJob(id, release, 'CONFLICT', new RegExp(`disk '${W}' is no longer available`))
    assert.equal(await intentState(), 'halted')
  })

  it('resume: the pool re-created under its name between the confirm and the job — IDENTITY_MISMATCH, nothing written', async () => {
    await writeIntent('tank', { ...mkIntent('halted'), approvedDisks: [X, Y, Z, W] }, { dir })
    const { id, release } = await confirmBehindFullQueue(RESUME)
    tankRecreated()
    await refusedInJob(id, release, 'IDENTITY_MISMATCH', /AHR pool 'tank'/)
  })

  // --- replace: composability of the new disk --------------------------------

  it('replace: the replacement disk becomes another pool\'s vdev between the confirm and the job — refused, nothing written, the intent halted', async () => {
    const { id, release } = await confirmBehindFullQueue(REPLACE)
    wBecomesAZfsVdev()
    await refusedInJob(id, release, 'CONFLICT', new RegExp(`disk '${W}' is no longer available`))
    assert.equal(await intentState(), 'halted')
  })

  // --- replace: a band of the outgoing disk short of another member (cr5.rg) --

  /** A halted replace of X by W, as the route writes it. */
  const replaceIntent = (): AhrExpansionIntent => ({ ...mkIntent('halted'), trigger: 'replace-disk', approvedDisks: [W, Y, Z], replacedDisk: X, replacementDisk: W })
  const bandShortWhileQueued = (mdstat: string) => executor.prependFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: mdstat, stderr: '', exitCode: 0 } })

  it('cr5.rg replace: another member of band 1 leaves between the confirm and the job (R1) — refused before any act, the intent halted', async () => {
    const { id, release } = await confirmBehindFullQueue(REPLACE)
    bandShortWhileQueued(tankWith('mdstat-replace-degraded-other-idle-raid5.txt', 'md127', R1_ON_TANK))
    const job = await refusedInJob(id, release, 'CONFLICT', /^Cannot replace /)
    assert.equal(job.error?.message, `Cannot replace ${X} by ${W}: tank-r1 is short of a member other than ${X} (2 of 3 members in sync), and md lists no failed member in it, so that member's disk is gone. md takes a disk added to tank-r1 into the missing member's place at once, so ANAS cannot copy ${X} onto ${W} there. Attach a new disk with Add spare first (md rebuilds tank-r1 onto it at once); once tank-r1 is whole, Resume the replace. This refusal has no confirm bypass.`)
    assert.equal(await intentState(), 'halted')
  })

  it('cr5.rg replace: no partial ops in the job — Y\'s band 2 starts rebuilding while the job waits (R3): refused before the partition step', async () => {
    const { id, release } = await confirmBehindFullQueue({ url: `/v1/ahr/tank/disk/${Y}/replace`, payload: { newDiskId: W } })
    bandShortWhileQueued(tankWith('mdstat-replace-degraded-added-raid1.txt', 'md126', { loop0: 'sdr2', loop2: 'sdh2' }))
    await refusedInJob(id, release, 'CONFLICT', new RegExp(`^Cannot replace ${Y} by ${W}: md is rebuilding tank-r2 \\(1\\.0% done\\)`))
    assert.ok(!executor.calls.some(c => c.command === '/usr/bin/lsblk' && c.args.join(' ') === diskLsblkArgs(`/dev/disk/by-id/${W}`).join(' ')), 'the partition step never ran')
    assert.equal(await intentState(), 'halted')
  })

  it('cr5.rg resume of a replace: md took W into the missing place and another disk as X\'s replacement (R1 after the mark) — refused, never "copying"', async () => {
    await writeIntent('tank', replaceIntent(), { dir })
    const { id, release } = await confirmBehindFullQueue(RESUME)
    bandShortWhileQueued(tankWith('mdstat-replace-degraded-other-mark-taken-raid5.txt', 'md127', { ...R1_ON_TANK, loop3: 'sdt1', loop4: 'sdh1' }))
    await refusedInJob(id, release, 'CONFLICT', new RegExp(`^Cannot replace ${X} by ${W}: md is rebuilding tank-r1 \\(0\\.5% done\\), and tank-r1 is short of a member other than ${X} \\(2 of 3 members in sync\\)\\. Wait for md to finish the rebuild \\(the Hybrid RAID view shows its progress\\); once tank-r1 is whole, Resume the replace\\.`))
    assert.equal(await intentState(), 'halted')
  })

  for (const [what, mdstat] of [
    ['md copies X onto W (case A, W listed (R)): this replace\'s own work', tankWith('mdstat-replace-running-raid5.txt', 'md127', { 'dm-0': 'sdq1', 'dm-1': 'sdr1', 'dm-2': 'sds1', 'dm-3': 'sdt1' })],
    ['X dropped from the band, md listing it faulty (R1 after the syncs)', tankWith('mdstat-replace-degraded-other-dropped-raid5.txt', 'md127', { ...R1_ON_TANK, loop3: 'sdt1', loop4: 'sdh1' })],
    // DERIVED, not captured: case A's running block with Z's slice (dm-2) cut
    // and the counts made [3/2] [UU_]: W's copy in flight on a band that also
    // lost Z. The copy onto W is this replace's own work (oracle 3).
    ['md copies X onto W (W listed (R)) on a band that is also short of Z', tankWith('mdstat-replace-running-raid5.txt', 'md127', { 'dm-0': 'sdq1', 'dm-1': 'sdr1', 'dm-3': 'sdt1' }).replace(' dm-2[2]', '').replace('[3/3] [UUU]', '[3/2] [UU_]')],
  ] as const) {
    it(`cr5.rg resume of a replace, NOT refused: ${what}`, async () => {
      await writeIntent('tank', replaceIntent(), { dir })
      const { id, release } = await confirmBehindFullQueue(RESUME)
      bandShortWhileQueued(mdstat)
      release()
      const job = await waitForJob(jobQueue, id)
      assert.ok(!(job.error?.message ?? '').startsWith('Cannot replace'), JSON.stringify(job.error))
    })
  }

  // --- readd: the intent -----------------------------------------------------

  it('readd: an expansion intent written between the confirm and the job refuses the re-add — no mdadm', async () => {
    const { id, release } = await confirmBehindFullQueue(READD)
    await writeIntent('tank', { ...mkIntent('running'), arrayUuids: ['aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa'] }, { dir })
    await refusedInJob(id, release, 'CONFLICT', /Pool 'tank' has an expansion intent \(state 'running'\) — Resume or Abandon it first/)
  })

  it('readd: a confirm signs the disk — a resend for another disk is challenged again, nothing submitted', async () => {
    const first = await server.inject({ method: 'POST', url: READD.url, headers: IDENTITY_HEADERS })
    const other = await server.inject({ method: 'POST', url: `/v1/ahr/tank/disk/${Y}/readd`, headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(other.statusCode, 409, other.body)
    // The disk is an ADDRESS field (the path names it): another disk is another
    // object, so the code is no code for it — a fresh challenge, not a run.
    assert.equal(other.json().error.code, 'CONFIRMATION_REQUIRED', other.body)
    assert.equal(jobQueue.list().length, 0)
  })

  // --- the locks ---------------------------------------------------------------

  it('the expansion job holds the pool\'s key and every disk it may partition, in the long lane', async () => {
    const { id, release } = await confirmBehindFullQueue(EXPAND)
    // The harness's `vgs` carries no vg_uuid column, so the pool is locked by
    // its name key (§4.2's fallback) — plus every approved disk.
    const record = (jobQueue as unknown as { jobs: Map<string, { claims: { key: string, mode: string }[], lane: string }> }).jobs.get(id)!
    assert.deepEqual(record.claims.map(c => `${c.key} ${c.mode}`).sort(), ['ahrname:tank exclusive', `disk:${W} exclusive`, `disk:${X} exclusive`, `disk:${Y} exclusive`, `disk:${Z} exclusive`])
    assert.equal(record.lane, 'long')
    release()
    await waitForJob(jobQueue, id)
  })

  it('the re-add confirm signs the whole request — no presentation-only fields', () => {
    assert.deepEqual(AHR_READD_PRESENTATION_ONLY, {})
  })
})

/**
 * Story cr.63 (review L21) — the expand, replace and resume confirms leave the
 * legacy `confirmGate` for `guardConfirm`: the code is bound to the pool's
 * IDENTITY (its band array UUIDs and its VG UUID, the family's `poolView` id)
 * and signs the whole validated request, so a same-name pool destroyed and
 * re-created inside the TTL is 409 IDENTITY_MISMATCH and a resend with any
 * body field changed is 409 CONFIRM_SCOPE_CHANGED naming it — each with a
 * fresh code and nothing submitted. Fixtures: this file's synthetic `tank`;
 * the flips are md127/md126 answering new array UUIDs (re-created) and the
 * harness's `vgs` answer carrying a `vg_uuid` that changes (a new VG under
 * the same name, arrays unchanged).
 */
describe('cr.63 L21 — the expand, replace and resume confirms are bound', () => {
  let dir: string
  let executor: MockExecutor
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cr63-l21-'))
    executor = buildExecutor()
    jobQueue = new JobQueue()
    server = Fastify({ logger: false })
    await server.register(ahrExpansionRoutes, { prefix: '/v1', executor, jobQueue, confirmStore: new ConfirmStore(), diskIdentityCache: new DiskIdentityCache(executor), intentDir: dir })
  })
  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(jobQueue)
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  })

  function post(url: string, payload?: Record<string, unknown>, code?: string) {
    return server.inject({ method: 'POST', url, headers: code ? { ...IDENTITY_HEADERS, 'x-anas-confirm': code } : IDENTITY_HEADERS, ...(payload ? { payload } : {}) })
  }

  /** Challenge `url`/`payload`; returns the minted code. */
  async function challenge(url: string, payload?: Record<string, unknown>): Promise<string> {
    const first = await post(url, payload)
    assert.equal(first.statusCode, 409, first.body)
    assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED', first.body)
    return first.headers['x-anas-confirm-code'] as string
  }

  /** The resend was answered `code`, with a fresh code, and nothing was submitted or persisted. */
  async function refusedResend(res: Awaited<ReturnType<typeof post>>, code: string): Promise<void> {
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, code, res.body)
    assert.ok(res.headers['x-anas-confirm-code'], 'a fresh code')
    assert.deepEqual(jobQueue.list(), [], 'no job')
  }

  /** `tank` destroyed and re-created under its name: both band arrays answer new UUIDs. */
  function tankRecreated(): void {
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: { stdout: exportFor('tank-r1', 'raid5', 3, 'dddddddd:dddddddd:dddddddd:dddddddd'), stderr: '', exitCode: 0 } })
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md126'], result: { stdout: exportFor('tank-r2', 'raid1', 2, 'eeeeeeee:eeeeeeee:eeeeeeee:eeeeeeee'), stderr: '', exitCode: 0 } })
  }

  /** The harness's `vgs` answer, with `tank`'s VG carrying `uuid`. */
  function tankVgUuid(uuid: string): void {
    executor.prependFixture({ command: '/usr/sbin/vgs', args: [...VGS_ARGS], result: { stdout: JSON.stringify({ report: [{ vg: [{ vg_name: 'tank', vg_uuid: uuid, pv_count: '2', lv_count: '1', vg_size: String(LV_SIZE), vg_free: '0' }, { vg_name: 'quad', pv_count: '1', lv_count: '1', vg_size: String(LV_QUAD_SIZE), vg_free: '0' }] }] }), stderr: '', exitCode: 0 } })
  }

  const EXPAND_URL = '/v1/ahr/tank/expand'
  const REPLACE_URL = `/v1/ahr/tank/disk/${X}/replace`
  const RESUME_URL = '/v1/ahr/tank/expand/resume'

  it('expand: a resend with another disk set is 409 CONFIRM_SCOPE_CHANGED naming `addDisks` — nothing submitted', async () => {
    const code = await challenge(EXPAND_URL, { addDisks: [S] })
    const res = await post(EXPAND_URL, { addDisks: [W] }, code)
    await refusedResend(res, 'CONFIRM_SCOPE_CHANGED')
    assert.deepEqual(res.json().error.changed, ['addDisks'])
    assert.equal(res.json().error.message, `You confirmed with addDisks ["${S}"]; this request has addDisks ["${W}"] — confirm again`)
    assert.equal(await readIntent('tank', dir), null, 'no intent persisted')
  })

  it('expand: a resend that adds a declared replacement is 409 CONFIRM_SCOPE_CHANGED naming `replace`', async () => {
    const code = await challenge(EXPAND_URL, { addDisks: [W] })
    const res = await post(EXPAND_URL, { addDisks: [W], replace: { oldDiskId: X, newDiskId: E } }, code)
    await refusedResend(res, 'CONFIRM_SCOPE_CHANGED')
    assert.deepEqual(res.json().error.changed, ['replace'])
  })

  it('expand: the pool destroyed and re-created under its name between the challenge and the resend is 409 IDENTITY_MISMATCH — the code is no code for it', async () => {
    const code = await challenge(EXPAND_URL, { addDisks: [S] })
    tankRecreated()
    await refusedResend(await post(EXPAND_URL, { addDisks: [S] }, code), 'IDENTITY_MISMATCH')
    assert.equal(await readIntent('tank', dir), null, 'no intent persisted')
  })

  it('expand: a NEW volume group under the same name (the VG UUID alone moved) is 409 IDENTITY_MISMATCH', async () => {
    tankVgUuid('aaaaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaaaa')
    const code = await challenge(EXPAND_URL, { addDisks: [S] })
    tankVgUuid('bbbbbb-bbbb-bbbb-bbbb-bbbb-bbbb-bbbbbb')
    const res = await post(EXPAND_URL, { addDisks: [S] }, code)
    await refusedResend(res, 'IDENTITY_MISMATCH')
    assert.equal(res.json().error.confirmed.vgUuid, 'aaaaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaaaa')
    assert.equal(res.json().error.current.vgUuid, 'bbbbbb-bbbb-bbbb-bbbb-bbbb-bbbb-bbbbbb')
  })

  it('expand: control — the unchanged resend is accepted (202)', async () => {
    tankVgUuid('aaaaaa-aaaa-aaaa-aaaa-aaaa-aaaa-aaaaaa')
    const code = await challenge(EXPAND_URL, { addDisks: [S] })
    const res = await post(EXPAND_URL, { addDisks: [S] }, code)
    assert.equal(res.statusCode, 202, res.body)
    await waitForJob(jobQueue, res.json().job.id)
  })

  it('replace: a resend naming another incoming disk is 409 CONFIRM_SCOPE_CHANGED naming `newDiskId`', async () => {
    const code = await challenge(REPLACE_URL, { newDiskId: W })
    const res = await post(REPLACE_URL, { newDiskId: E }, code)
    await refusedResend(res, 'CONFIRM_SCOPE_CHANGED')
    assert.deepEqual(res.json().error.changed, ['newDiskId'])
    assert.equal(res.json().error.message, `You confirmed with newDiskId "${W}"; this request has newDiskId "${E}" — confirm again`)
  })

  it('replace: the pool re-created under its name between the challenge and the resend is 409 IDENTITY_MISMATCH', async () => {
    const code = await challenge(REPLACE_URL, { newDiskId: W })
    tankRecreated()
    await refusedResend(await post(REPLACE_URL, { newDiskId: W }, code), 'IDENTITY_MISMATCH')
  })

  it('replace: another OUTGOING disk (the path) is another object — a fresh challenge, not a run', async () => {
    const code = await challenge(REPLACE_URL, { newDiskId: W })
    await refusedResend(await post(`/v1/ahr/tank/disk/${Y}/replace`, { newDiskId: W }, code), 'CONFIRMATION_REQUIRED')
  })

  it('resume: the halted intent replaced by another expansion\'s between the challenge and the resend is 409 STATE_CHANGED — the other intent untouched', async () => {
    await writeIntent('tank', mkIntent('halted'), { dir })
    const code = await challenge(RESUME_URL)
    const other = mkIntent('halted')
    await writeIntent('tank', other, { dir })
    await refusedResend(await post(RESUME_URL, undefined, code), 'STATE_CHANGED')
    assert.equal((await readIntent('tank', dir))?.id, other.id)
    assert.equal((await readIntent('tank', dir))?.state, 'halted', 'nothing flipped it to running')
  })

  it('resume: the pool re-created under its name between the challenge and the resend is 409 IDENTITY_MISMATCH', async () => {
    await writeIntent('tank', mkIntent('halted'), { dir })
    const code = await challenge(RESUME_URL)
    tankRecreated()
    await refusedResend(await post(RESUME_URL, undefined, code), 'IDENTITY_MISMATCH')
    assert.equal((await readIntent('tank', dir))?.state, 'halted')
  })

  it('none of the three confirms leaves a request field out of the signature', () => {
    assert.deepEqual(AHR_EXPAND_PRESENTATION_ONLY, {})
    assert.deepEqual(AHR_REPLACE_PRESENTATION_ONLY, {})
    assert.deepEqual(AHR_EXPAND_RESUME_PRESENTATION_ONLY, {})
  })
})

/**
 * cr5.rp: Abandon of a guided replace whose incoming disk failed. The replace
 * job clears what the failed slice leaves when it fails; Abandon clears it too
 * (a restart, or a cleanup that did not finish, can leave it), before the
 * intent goes, and keeps the intent when it cannot. md127's member list is the
 * captured failed shape of case A (fixtures/ahr/mdstat-replace-incoming-failed-raid5.txt)
 * on tank's devices: dm-0 → sdq1 (X, the outgoing), dm-1/dm-2 → sdr1/sds1,
 * dm-3 → sdt1 (W, the incoming).
 */
describe('cr5.rp — Abandon of a replace whose incoming disk failed', () => {
  const W_PART = `/dev/disk/by-id/${W}-part1`
  const captured = readFileSync(join(import.meta.dirname, '../../fixtures/ahr/mdstat-replace-incoming-failed-raid5.txt'), 'utf-8').split('\n')[0].replace('dm-0[', 'sdq1[').replace('dm-1[', 'sdr1[').replace('dm-2[', 'sds1[').replace('dm-3[', 'sdt1[')
  const MDSTAT_FAILED_INCOMING = MDSTAT_BASE.replace('md127 : active raid5 sds1[2] sdr1[1] sdq1[0]', captured)
  /** Case F (mdstat-replace-spare-taken-over-raid5.txt), the band's own spare dm-4 → sdx1: md copies onto it by itself. */
  const takenOver = readFileSync(join(import.meta.dirname, '../../fixtures/ahr/mdstat-replace-spare-taken-over-raid5.txt'), 'utf-8').split('\n').slice(0, 3)
  const MDSTAT_TAKEN_OVER = MDSTAT_BASE.replace(
    /md127 : active raid5 sds1\[2\] sdr1\[1\] sdq1\[0\]\n.*\n/,
    `${takenOver[0].replace('dm-0[', 'sdq1[').replace('dm-1[', 'sdr1[').replace('dm-2[', 'sds1[').replace('dm-3[', 'sdt1[').replace('dm-4[', 'sdx1[')}\n      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]\n${takenOver[2]}\n`,
  )
  let dir: string
  let sys: string
  let executor: MockExecutor
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>

  /**
   * `afterRemove`: what mdstat shows once an mdadm --remove succeeded (the
   * slice gone from the list, as case A's capture shows after its remove).
   * `wNoSlice`: W is present but its band slice cannot be identified (node
   * proof item c: its GPT was zapped by hand).
   */
  async function build(mdstat: string, opts: { wGone?: boolean, wNoSlice?: boolean, afterRemove?: string } = {}): Promise<void> {
    executor = buildExecutor({ mdstat })
    executor.prependFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs(`/dev/disk/by-id/${X}`), result: { stdout: diskTreeJson('sdq', SIZE_2G, [{ name: 'sdq1', size: B1_CLAMPED_2G, label: 'tank-d1-b1' }]), stderr: '', exitCode: 0 } })
    executor.prependFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs(`/dev/disk/by-id/${W}`), result: opts.wGone
      ? { stdout: '', stderr: `lsblk: /dev/disk/by-id/${W}: not a block device`, exitCode: 32 }
      : { stdout: diskTreeJson('sdt', SIZE_4G, opts.wNoSlice ? [] : [{ name: 'sdt1', size: B1_INTERIOR, label: 'tank-d4-b1' }]), stderr: '', exitCode: 0 } })
    // Y and Z answer their trees: the Abandon reads every disk of the pool before it removes a slice no disk carries.
    for (const d of DISKS.filter(x => x.id === Y || x.id === Z))
      executor.prependFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs(`/dev/disk/by-id/${d.id}`), result: { stdout: diskTreeJson(d.kernel, d.size, d.parts.map(p => ({ name: p.name, size: p.size, label: p.label }))), stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/sbin/mdadm', result: { stdout: '', stderr: '', exitCode: 0 } })
    if (opts.afterRemove !== undefined) {
      const after = opts.afterRemove
      const exec = executor.exec.bind(executor)
      let removed = false
      executor.exec = async (command, args, o) => {
        if (removed && command === '/usr/bin/cat' && args.join(' ') === MDSTAT_CAT_ARGS.join(' ')) {
          executor.calls.push({ command, args })
          return { stdout: after, stderr: '', exitCode: 0 }
        }
        const r = await exec(command, args, o)
        if (command === '/usr/sbin/mdadm' && args[1] === '--remove' && r.exitCode === 0)
          removed = true
        return r
      }
    }
    jobQueue = new JobQueue()
    server = Fastify({ logger: false })
    await server.register(ahrExpansionRoutes, { prefix: '/v1', executor, jobQueue, confirmStore: new ConfirmStore(), diskIdentityCache: new DiskIdentityCache(executor), intentDir: dir })
  }

  beforeEach(async () => {
    assert.notEqual(MDSTAT_FAILED_INCOMING, MDSTAT_BASE)
    assert.notEqual(MDSTAT_TAKEN_OVER, MDSTAT_BASE)
    dir = await mkdtemp(join(tmpdir(), 'anas-rp-abandon-'))
    sys = await mkdtemp(join(tmpdir(), 'anas-rp-sys-'))
    process.env.ANAS_SELFHEAL_KERNEL_ROOT = sys
  })
  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(jobQueue)
    await server?.close()
    delete process.env.ANAS_SELFHEAL_KERNEL_ROOT
    await rm(dir, { recursive: true, force: true })
    await rm(sys, { recursive: true, force: true })
  })

  const replaceIntent = (): AhrExpansionIntent => ({ ...mkIntent('halted'), trigger: 'replace-disk', approvedDisks: [W, Y, Z], replacedDisk: X, replacementDisk: W })
  const markFile = () => join(sys, 'sys/block/md127/md/dev-sdq1/state')

  async function abandon(): Promise<Job> {
    const first = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/abandon', headers: IDENTITY_HEADERS })
    assert.equal(first.statusCode, 409, first.body)
    const warnings: string[] = first.json().error.warnings
    assert.ok(warnings.includes(`For the replace of ${X} by ${W}: ANAS removes a failed slice of ${W} that a band still lists, where it can name the slice, and clears md's replacement mark on the slices of ${X} unless md is copying onto another slice; the job says what it did and what it left. ANAS does not fail, remove or wipe ${X} itself.`), warnings.join(' | '))
    const second = await server.inject({ method: 'POST', url: '/v1/ahr/tank/expand/abandon', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(second.statusCode, 202, second.body)
    return waitForJob(jobQueue, second.json().job.id)
  }

  it('removes the failed incoming slice, then clears the mark on the outgoing member, then clears the intent; the outgoing member is not touched', async () => {
    await build(MDSTAT_FAILED_INCOMING)
    await mkdir(join(sys, 'sys/block/md127/md/dev-sdq1'), { recursive: true })
    await writeFile(markFile(), 'in_sync,want_replacement\n')
    await writeIntent('tank', replaceIntent(), { dir })
    const job = await abandon()
    assert.equal(job.status, 'completed', JSON.stringify(job))
    assert.deepEqual(mutatingCalls(executor).map(c => c.args.join(' ')), [`/dev/md127 --remove ${W_PART}`])
    assert.equal(await readFile(markFile(), 'utf-8'), '-want_replacement')
    assert.equal(await readIntent('tank', dir), null)
  })

  it('a mark it cannot read keeps the intent and says what to run', async () => {
    await build(MDSTAT_FAILED_INCOMING)
    // The state attribute is a directory here: the read fails (EISDIR).
    await mkdir(markFile(), { recursive: true })
    const intent = replaceIntent()
    await writeIntent('tank', intent, { dir })
    const job = await abandon()
    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.match(job.error!.message, new RegExp(`^ANAS did not abandon the replace of ${X} by ${W}: ANAS removed the failed slice of ${W} from tank-r1\\. ANAS could not read whether the slice of ${X} still carries md's replacement mark \\(EISDIR`))
    assert.ok(job.error!.message.endsWith('ANAS kept the expansion intent; Abandon again after that.'), job.error!.message)
    assert.equal((await readIntent('tank', dir))?.id, intent.id, 'the intent is kept')
  })

  it('case F: md copying onto the band\'s own spare does not trap the Abandon: the failed slice goes, the mark stays, the intent goes, a warning says what md is doing', async () => {
    await build(MDSTAT_TAKEN_OVER, { afterRemove: MDSTAT_TAKEN_OVER.replace('sdt1[4](F) ', '') })
    await mkdir(join(sys, 'sys/block/md127/md/dev-sdq1'), { recursive: true })
    await writeFile(markFile(), 'in_sync,want_replacement\n')
    await writeIntent('tank', replaceIntent(), { dir })
    const job = await abandon()
    assert.equal(job.status, 'completed', JSON.stringify(job))
    assert.deepEqual(mutatingCalls(executor).map(c => c.args.join(' ')), [`/dev/md127 --remove ${W_PART}`])
    assert.equal(await readFile(markFile(), 'utf-8'), 'in_sync,want_replacement\n', 'the mark is not touched while md holds a replacement')
    assert.equal(await readIntent('tank', dir), null)
    assert.deepEqual((job.result as { warnings?: string[] }).warnings, [
      // sdx1 is on no disk the pool lists (review 2, POSSIBLE 4): named by the kernel, no hot-spare claim.
      `md is copying the slice of ${X} onto sdx1 by itself: sdx1 was a spare in tank-r1, and md took it as the replacement when the new disk ${W} failed or left tank-r1. When the copy finishes, md marks the slice of ${X} faulty and leaves it listed in tank-r1 and tank-r1 has its full redundancy on sdx1. ANAS left md's replacement mark on the slice of ${X} in place.`,
    ])
  })

  it('fold 2 point 4, the incoming disk present but its band slice not identifiable (node proof item c): every disk of the pool read, none carries it, so it is removed by the name mdstat lists and said', async () => {
    await build(MDSTAT_FAILED_INCOMING, { wNoSlice: true, afterRemove: MDSTAT_BASE })
    await mkdir(join(sys, 'sys/block/md127/md/dev-sdq1'), { recursive: true })
    await writeFile(markFile(), 'in_sync,want_replacement\n')
    await writeIntent('tank', replaceIntent(), { dir })
    const job = await abandon()
    assert.equal(job.status, 'completed', JSON.stringify(job))
    assert.deepEqual(mutatingCalls(executor).map(c => c.args.join(' ')), ['/dev/md127 --remove sdt1'])
    assert.equal(await readFile(markFile(), 'utf-8'), '-want_replacement')
    assert.deepEqual((job.result as { warnings?: string[] }).warnings, [
      `ANAS removed the failed slice sdt1 from tank-r1: ANAS could not match it to ${W}, it is not the slice of ${X}, and no other disk of the pool carries it.`,
    ])
  })

  it('review 3 finding 6/7: the incoming disk gone (a disk of the pool that cannot be read): the failed slice is NOT removed, and the warning says why', async () => {
    await build(MDSTAT_FAILED_INCOMING, { wGone: true })
    await mkdir(join(sys, 'sys/block/md127/md/dev-sdq1'), { recursive: true })
    await writeFile(markFile(), 'in_sync,want_replacement\n')
    await writeIntent('tank', replaceIntent(), { dir })
    const job = await abandon()
    assert.equal(job.status, 'completed', JSON.stringify(job))
    assert.deepEqual(mutatingCalls(executor), [])
    assert.equal(await readFile(markFile(), 'utf-8'), '-want_replacement')
    assert.deepEqual((job.result as { warnings?: string[] }).warnings, [
      `tank-r1 still lists the failed slice sdt1; ANAS did not remove it, because it could not read every disk of the pool (${W}), and 'mdadm --detail /dev/md/tank-r1' shows it.`,
    ])
  })

  it('fold 2 point 4: a failed slice still listed after the Abandon\'s acts is named in a warning', async () => {
    await build(MDSTAT_FAILED_INCOMING, { wNoSlice: true })
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: ['/dev/md127', '--remove', 'sdt1'], result: { stdout: '', stderr: 'mdadm: hot remove failed for sdt1: No such device or address\n', exitCode: 1 } })
    await mkdir(join(sys, 'sys/block/md127/md/dev-sdq1'), { recursive: true })
    await writeFile(markFile(), 'in_sync\n')
    await writeIntent('tank', replaceIntent(), { dir })
    const job = await abandon()
    assert.equal(job.status, 'completed', JSON.stringify(job))
    assert.deepEqual((job.result as { warnings?: string[] }).warnings, [
      `ANAS could not remove the failed slice sdt1 from tank-r1 (mdadm: hot remove failed for sdt1: No such device or address); remove it by hand with 'mdadm /dev/md127 --remove sdt1'.`,
    ])
  })
})
