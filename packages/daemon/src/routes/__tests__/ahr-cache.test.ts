import type { AhrExpansionIntent, Job } from '@anas/shared'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isComposableDisk } from '@anas/shared'
import Fastify from 'fastify'
import { MockExecutor } from '../../executor/mock.js'
import { JobQueue } from '../../jobs/queue.js'
import { dmsetupStatusArgs } from '../../parsers/dmsetup.js'
import { LSBLK_ARGS } from '../../parsers/lsblk.js'
import { LVS_ARGS, PVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { ConfirmStore } from '../../safety/confirm.js'
import { AHR_CACHE_LSBLK_ARGS } from '../../services/ahr-cache.js'
import { diskLsblkArgs } from '../../services/ahr-expand-exec.js'
import { writeIntent } from '../../services/ahr-intent.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS, readAhrPools } from '../../services/ahr-topology.js'
import { DiskIdentityCache } from '../../services/disk-identity-cache.js'
import { ahrCacheRoutes } from '../ahr-cache.js'
import { ahrMutationRoutes } from '../ahr-mutate.js'
import { collectDisks } from '../disks.js'
import { jobRoutes } from '../jobs.js'
import { settleJobs } from './settle-jobs.js'

/**
 * AHR read-cache routes (story ahrcache.1, AHR-DESIGN §13/§4) over a synthetic
 * one-band pool `tank` (md127 across members X and Y), an available SSD `C`,
 * an available spinning disk `R` and a foreign, in-use disk `U`.
 *
 * Six worlds, because the routes' answers turn on what `dmsetup status` says
 * about the pool LV and on whether the volume is assembled at all:
 *   'none'       no cache            → attach proceeds, detach 409s
 *   'healthy'    a live cache        → attach 409s, detach proceeds
 *   'failed'     a dead device       → the pool reads degraded, detach is the recovery
 *   'leftover'   a slice, no cache   → the died-and-returned device (§13): BOTH
 *                                      verbs accept it — attach reuses the slice,
 *                                      detach deletes it and hands the disk back
 *   'offline'    cache, inactive LV  → both refuse; uncache needs a live volume;
 *                                      the cache reads `inactive`, never `failed`
 *   'poolfailed' no LV at all        → attach refuses, nothing to cache
 *   'unreadable' cache, ACTIVE LV, dmsetup fails → `unknown` (cr4 D-28: a
 *                health that was not read is not a verdict)
 *   'foreignpv'  'healthy' + a PV the operator added to the VG by hand on
 *                `U`'s partition → not a pool disk, an advisory
 */

const GIB = 1024 ** 3
const MIB = 1024 ** 2

const X = 'ata-TANK_X' // band member → sdq
const Y = 'ata-TANK_Y' // band member → sdr
const C = 'ata-TANK_C' // available SSD, the cache pick → sds
const R = 'ata-TANK_R' // available SPINNING disk → sdt
const U = 'ata-TANK_U' // someone else's disk: an ext4 partition → sdu

const DISK_SIZE = 2 * GIB + 8 * MIB
const BAND_SIZE = 2 * GIB - MIB
const LV_SIZE = 2143289344
const CACHE_SLICE_SIZE = 4 * GIB
const CACHE_PV_SIZE = CACHE_SLICE_SIZE - 3 * MIB
const CACHE_DISK_SIZE = 4 * GIB + 8 * MIB

const MDSTAT = `Personalities : [raid1]
md127 : active raid1 sdr1[1] sdq1[0]
      2096128 blocks super 1.2 [2/2] [UU]

unused devices: <none>
`

const MD_EXPORT = `MD_LEVEL=raid1\nMD_DEVICES=2\nMD_METADATA=1.2\nMD_UUID=aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa\nMD_DEVNAME=tank-r1\nMD_NAME=anas-test:tank-r1\n`

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

const CAP = {
  rawBytes: 0,
  usableBytes: 0,
  usedBytes: 0,
  freeBytes: 0,
  redundancyOverheadBytes: 0,
  unprotectedWastedBytes: 0,
  pendingBytes: 0,
}

function mkIntent(state: AhrExpansionIntent['state']): AhrExpansionIntent {
  return { id: randomUUID(), trigger: 'add-disk', approvedDisks: [X, Y], before: CAP, after: CAP, state }
}

function ok(stdout: string) {
  return { stdout, stderr: '', exitCode: 0 }
}

type World = 'none' | 'healthy' | 'failed' | 'leftover' | 'offline' | 'poolfailed' | 'unreadable' | 'foreignpv'

/** The pool LV is a dm-cache TARGET in this world. */
function cacheTarget(world: World): boolean {
  return world === 'healthy' || world === 'failed' || world === 'offline' || world === 'unreadable' || world === 'foreignpv'
}
/** A `tank-cache1` GPT slice sits on the cache disk. */
function sliceOnDisk(world: World): boolean {
  return world === 'healthy' || world === 'leftover' || world === 'offline' || world === 'unreadable' || world === 'foreignpv'
}
/** The cache disk is attached at all (a FAILED device is simply gone). */
function cacheDiskPresent(world: World): boolean {
  return world !== 'failed'
}

/** The pool LV's dm status, verbatim in shape from the live captures. */
const DM_STATUS: Record<World, string> = {
  none: '0 4186624 linear \n',
  leftover: '0 4186624 linear \n',
  poolfailed: '',
  healthy: '0 4186624 cache 8 24/2048 128 8/8000 152 28 0 0 0 8 0 2 metadata2 writethrough 2 migration_threshold 2048 mq 10 random_threshold 0 sequential_threshold 0 discard_promote_adjustment 0 read_promote_adjustment 0 write_promote_adjustment 0 rw - \n',
  failed: '0 4186624 cache Fail\n',
  // An INACTIVE LV is not in the device-mapper table at all: dmsetup would
  // exit non-zero with prose — so the reader does not ask (ahrcache.1 review).
  offline: 'Device does not exist.\n',
  // An ACTIVE cache target whose dm answer cannot be read: reads `unknown`,
  // never `absent` and never `failed` (cr4 D-28).
  unreadable: 'Device does not exist.\n',
  foreignpv: '0 4186624 cache 8 24/2048 128 8/8000 152 28 0 0 0 8 0 2 metadata2 writethrough 2 migration_threshold 2048 mq 10 random_threshold 0 sequential_threshold 0 discard_promote_adjustment 0 read_promote_adjustment 0 write_promote_adjustment 0 rw - \n',
}

/** The AHR stack lsblk tree: two band members, plus the cache slice when cached. */
function ahrLsblkJson(world: World): string {
  const lvmNode = { name: 'tank-tank--vol', type: 'lvm', size: LV_SIZE, fstype: 'btrfs', mountpoint: '/mnt/anas-ahr/tank', partlabel: null }
  const member = (kernel: string, id: string, n: number) => ({
    name: kernel,
    type: 'disk',
    size: DISK_SIZE,
    fstype: null,
    mountpoint: null,
    partlabel: null,
    model: 'SYNTH DISK',
    serial: id,
    children: [{
      name: `${kernel}1`,
      type: 'part',
      size: BAND_SIZE,
      fstype: 'linux_raid_member',
      mountpoint: null,
      partlabel: `tank-d${n}-b1`,
      children: [{ name: 'md127', type: 'raid1', size: 2096128 * 1024, fstype: 'LVM2_member', mountpoint: null, partlabel: null, children: [lvmNode] }],
    }],
  })
  const cacheDisk = {
    name: 'sds',
    type: 'disk',
    size: CACHE_DISK_SIZE,
    fstype: null,
    mountpoint: null,
    partlabel: null,
    model: 'SYNTH SSD',
    serial: C,
    children: sliceOnDisk(world)
      ? [{ name: 'sds1', type: 'part', size: CACHE_SLICE_SIZE, fstype: 'LVM2_member', mountpoint: null, partlabel: 'tank-cache1' }]
      : [],
  }
  const spinner = { name: 'sdt', type: 'disk', size: CACHE_DISK_SIZE, fstype: null, mountpoint: null, partlabel: null, model: 'SYNTH HDD', serial: R, children: [] }
  // A FAILED cache device is GONE — lsblk no longer sees the disk at all.
  const disks: unknown[] = [member('sdq', X, 1), member('sdr', Y, 2), spinner]
  if (cacheDiskPresent(world))
    disks.splice(2, 0, cacheDisk)
  // The operator's hand-added PV: a partition with no GPT name at all.
  if (world === 'foreignpv')
    disks.push({ name: 'sdu', type: 'disk', size: CACHE_DISK_SIZE, fstype: null, mountpoint: null, partlabel: null, model: 'FOREIGN DISK', serial: U, children: [{ name: 'sdu1', type: 'part', size: CACHE_DISK_SIZE - MIB, fstype: 'LVM2_member', mountpoint: null, partlabel: null }] })
  return JSON.stringify({ blockdevices: disks })
}

/** The flat /v1/disks lsblk view. */
function inventoryLsblkJson(world: World): string {
  const flat = (kernel: string, id: string, size: number, rota: boolean, parts: object[], model: string) => ({
    'name': kernel,
    'type': 'disk',
    'size': size,
    'model': model,
    'serial': id,
    'tran': 'sata',
    'fstype': null,
    'mountpoint': null,
    'rota': rota,
    'phy-sec': 512,
    'log-sec': 512,
    'children': parts,
  })
  const part = (name: string, size: number, fstype: string) => ({ name, type: 'part', size, fstype, mountpoint: null })
  const disks = [
    flat('sdq', X, DISK_SIZE, true, [part('sdq1', BAND_SIZE, 'linux_raid_member')], 'SYNTH DISK'),
    flat('sdr', Y, DISK_SIZE, true, [part('sdr1', BAND_SIZE, 'linux_raid_member')], 'SYNTH DISK'),
    flat('sdt', R, CACHE_DISK_SIZE, true, [], 'SYNTH HDD'),
    // Someone else's disk, in every world: an ext4 partition ANAS did not put
    // there. Never `available`, never reclaimable — the plain refusal branch.
    flat('sdu', U, CACHE_DISK_SIZE, true, [part('sdu1', CACHE_DISK_SIZE - MIB, 'ext4')], 'FOREIGN DISK'),
  ]
  if (cacheDiskPresent(world)) {
    disks.splice(2, 0, flat('sds', C, CACHE_DISK_SIZE, false, sliceOnDisk(world) ? [part('sds1', CACHE_SLICE_SIZE, 'LVM2_member')] : [], 'SYNTH SSD'))
  }
  return JSON.stringify({ blockdevices: disks })
}

function pvsJson(world: World): string {
  const rows: Record<string, string>[] = [
    { pv_name: '/dev/md127', vg_name: 'tank', pv_size: String(LV_SIZE), pv_free: '0', dev_size: String(LV_SIZE + 2 * MIB) },
  ]
  if (world === 'healthy' || world === 'offline' || world === 'unreadable' || world === 'foreignpv')
    rows.push({ pv_name: '/dev/sds1', vg_name: 'tank', pv_size: String(CACHE_PV_SIZE), pv_free: '0', dev_size: String(CACHE_SLICE_SIZE) })
  if (world === 'foreignpv')
    rows.push({ pv_name: '/dev/sdu1', vg_name: 'tank', pv_size: String(CACHE_DISK_SIZE - 4 * MIB), pv_free: String(CACHE_DISK_SIZE - 4 * MIB), dev_size: String(CACHE_DISK_SIZE - MIB) })
  if (world === 'failed')
    rows.push({ pv_name: '[unknown]', vg_name: 'tank', pv_size: String(CACHE_PV_SIZE), pv_free: '0', dev_size: '0' })
  return JSON.stringify({ report: [{ pv: rows }] })
}

function lvsJson(world: World): string {
  // The LVM layer is GONE: no volume, so there is nothing to put a cache in
  // front of and the pool reads `failed`.
  if (world === 'poolfailed')
    return JSON.stringify({ report: [{ lv: [] }] })
  const cached = cacheTarget(world)
  // Attribute field 5 is the activation state: `a` active, `-` not. An
  // offline pool's volume is not assembled.
  const attr = cached
    ? (world === 'failed' ? 'Cwi-aoC-p-' : world === 'offline' ? 'Cwi---C---' : 'Cwi-aoC---')
    : '-wi-ao----'
  return JSON.stringify({
    report: [{
      lv: [{
        lv_name: 'tank-vol',
        vg_name: 'tank',
        lv_attr: attr,
        lv_size: String(LV_SIZE),
        ...(cached
          ? {
              cache_mode: 'writethrough',
              cache_policy: 'smq',
              cache_total_blocks: '8000',
              cache_used_blocks: '1036',
              cache_read_hits: '795',
              cache_read_misses: '3585',
              cache_dirty_blocks: '0',
            }
          : {}),
      }],
    }],
  })
}

const BTRFS_USAGE = [
  'Overall:',
  `    Device size:\t\t${LV_SIZE}`,
  '    Used:\t\t1048576',
  `    Free (estimated):\t\t${LV_SIZE - 2 * MIB}\t(min: ${LV_SIZE - 4 * MIB})`,
  '',
].join('\n')

/** The by-id listing; the failed world's cache disk is simply absent. */
function byIdListing(world: World): string {
  const lines = [
    `lrwxrwxrwx 1 root root 9 Sep 24 20:00 ${X} -> ../../sdq`,
    `lrwxrwxrwx 1 root root 10 Sep 24 20:00 ${X}-part1 -> ../../sdq1`,
    `lrwxrwxrwx 1 root root 9 Sep 24 20:00 ${Y} -> ../../sdr`,
    `lrwxrwxrwx 1 root root 10 Sep 24 20:00 ${Y}-part1 -> ../../sdr1`,
    `lrwxrwxrwx 1 root root 9 Sep 24 20:00 ${R} -> ../../sdt`,
    `lrwxrwxrwx 1 root root 9 Sep 24 20:00 ${U} -> ../../sdu`,
    `lrwxrwxrwx 1 root root 10 Sep 24 20:00 ${U}-part1 -> ../../sdu1`,
  ]
  if (cacheDiskPresent(world)) {
    lines.push(`lrwxrwxrwx 1 root root 9 Sep 24 20:00 ${C} -> ../../sds`)
    if (sliceOnDisk(world))
      lines.push(`lrwxrwxrwx 1 root root 10 Sep 24 20:00 ${C}-part1 -> ../../sds1`)
  }
  return `${lines.join('\n')}\n`
}

/** One disk's own `lsblk` tree: empty. */
function blankDisk(kernel: string): string {
  return JSON.stringify({ blockdevices: [{ name: kernel, type: 'disk', size: CACHE_DISK_SIZE, partlabel: null, children: [] }] })
}

/** The same disk once its `tank-cache1` slice is cut. */
function carvedDisk(kernel: string): string {
  return JSON.stringify({ blockdevices: [{ name: kernel, type: 'disk', size: CACHE_DISK_SIZE, partlabel: null, children: [{ name: `${kernel}1`, type: 'part', size: CACHE_SLICE_SIZE, partlabel: 'tank-cache1' }] }] })
}

function buildExecutor(world: World): MockExecutor {
  const executor = new MockExecutor()
  executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: ok(MDSTAT) })
  executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: ok(MD_EXPORT) })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...AHR_LSBLK_ARGS], result: ok(ahrLsblkJson(world)) })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...LSBLK_ARGS], result: ok(inventoryLsblkJson(world)) })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...AHR_CACHE_LSBLK_ARGS], result: ok(ahrLsblkJson(world)) })
  // The cache disk's own tree: on an unsliced disk, blank on the first read
  // (the step's detect), carrying the slice on every read after it (what
  // sgdisk just wrote). On a sliced one: carved on the read that finds it
  // (attach's detect), and blank from the read after — which for detach is the
  // cr.50 check after `sgdisk -d`: the kernel kept the table once, the
  // partx-healed re-read clears it, so this file proves the heal path through
  // the real route and job wiring (the adopted-on-first-check shape, with the
  // busy-partx retries, is the service test's model node).
  executor.addFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs(`/dev/disk/by-id/${C}`), results: sliceOnDisk(world) ? [ok(carvedDisk('sds')), ok(blankDisk('sds'))] : [ok(blankDisk('sds')), ok(carvedDisk('sds'))] })
  executor.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok(byIdListing(world)) })
  executor.addFixture({ command: '/usr/sbin/vgs', args: [...VGS_ARGS], result: ok(JSON.stringify({ report: [{ vg: [{ vg_name: 'tank', pv_count: cacheTarget(world) ? '2' : '1', lv_count: '1', vg_size: String(LV_SIZE), vg_free: '0' }] }] })) })
  executor.addFixture({ command: '/usr/sbin/lvs', args: [...LVS_ARGS], result: ok(lvsJson(world)) })
  executor.addFixture({ command: '/usr/sbin/lvs', args: ['--reportformat', 'json', '--units', 'b', '--nosuffix'], result: ok(lvsJson(world)) })
  executor.addFixture({ command: '/usr/sbin/pvs', args: [...PVS_ARGS], result: ok(pvsJson(world)) })
  // An inactive LV is not in the dm table: dmsetup exits NON-ZERO with prose.
  executor.addFixture({ command: '/usr/sbin/dmsetup', args: dmsetupStatusArgs('tank-tank--vol'), result: world === 'offline' || world === 'unreadable'
    ? { stdout: '', stderr: DM_STATUS[world], exitCode: 1 }
    : ok(DM_STATUS[world]) })
  executor.addFixture({ command: '/usr/bin/findmnt', args: [...AHR_FINDMNT_ARGS], result: ok(JSON.stringify({ filesystems: [{ target: '/mnt/anas-ahr/tank', source: '/dev/mapper/tank-tank--vol', fstype: 'btrfs', options: 'rw,relatime' }] })) })
  executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: ok(BTRFS_USAGE) })
  // No ZFS pools, in the shape OpenZFS 2.4.x prints it: `zpool_do_status`
  // (cmd/zpool/zpool_main.c) with -j answers exit 0 and an empty `pools` object.
  executor.addFixture({ command: '/usr/sbin/zpool', args: ['status', '-jv'], result: { stdout: '{"output_version":{"command":"zpool status","vers_major":0,"vers_minor":1},"pools":{}}\n', stderr: '', exitCode: 0 } })
  executor.addFixture({ command: '/usr/bin/perl', result: ok('') })
  // cr.38: the attach's signature probe. A blank disk is `blkid -p`'s captured
  // "nothing found": exit 2, no output (docs/BACKUP-RESTORE-GROUND-TRUTH.md).
  // cr3 review 4: the leftover cache SLICE as blkid reads it — a partition
  // carrying the outdated PV label (the live-PV line captured on PVE 9 / LVM
  // 2.03.31). Exit 2 on a partition is a device blkid could not see.
  executor.addFixture({ command: '/usr/sbin/blkid', args: ['-p', `/dev/disk/by-id/${C}-part1`], result: ok(`/dev/disk/by-id/${C}-part1: ${readFileSync(join(fileURLToPath(new URL('../../fixtures/ahr/', import.meta.url)), 'blkid-p-lvm-pv.txt'), 'utf8')}`) })
  executor.addFixture({ command: '/usr/sbin/blkid', result: { stdout: '', stderr: '', exitCode: 2 } })
  // Mutation plumbing — quiet success; the tests assert the ARGV, not effects.
  executor.addFixture({ command: '/usr/sbin/wipefs', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/sgdisk', result: ok('') })
  executor.addFixture({ command: '/usr/bin/partx', result: ok('') })
  executor.addFixture({ command: '/usr/bin/udevadm', result: ok('') })
  executor.addFixture({ command: '/usr/bin/realpath', result: ok('/dev/sds1\n') })
  executor.addFixture({ command: '/usr/sbin/pvcreate', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/pvremove', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/vgextend', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/vgreduce', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/lvcreate', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/lvremove', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/lvconvert', result: ok('') })
  return executor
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

/**
 * Stand-ins for forever: these tests park a job that never finishes so a
 * route refuses "already in flight". The release goes on `parked` and the
 * teardown pulls it BEFORE the settle wait — iscsi-mutate's parked-lock
 * pattern, in handler form — a stand-in left parked would hang the wait.
 */
const parked: { release: () => void }[] = []

/** A job handler that waits until the teardown releases it. */
function parkForever(): () => Promise<void> {
  let release!: () => void
  const untilRelease = new Promise<void>((resolve) => {
    release = resolve
  })
  parked.push({ release })
  return () => untilRelease
}

describe('AHR read-cache routes (story ahrcache.1)', () => {
  let dir: string
  let executor: MockExecutor
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>

  async function build(world: World = 'none') {
    executor = buildExecutor(world)
    jobQueue = new JobQueue()
    server = Fastify({ logger: false })
    await server.register(jobRoutes, { prefix: '/v1', jobQueue })
    await server.register(ahrCacheRoutes, {
      prefix: '/v1',
      executor,
      jobQueue,
      diskIdentityCache: new DiskIdentityCache(executor),
      intentDir: dir,
    })
    // DESTROY lives on the mutation routes, and the cache is one of its
    // consequences — registered here because this file owns the cached world.
    await server.register(ahrMutationRoutes, {
      prefix: '/v1',
      executor,
      jobQueue,
      confirmStore: new ConfirmStore(),
      diskIdentityCache: new DiskIdentityCache(executor),
      fstabPath: join(dir, 'fstab'),
      mdadmConfPath: join(dir, 'mdadm.conf'),
      mountBase: join(dir, 'mnt'),
      // Nothing iSCSI on this synthetic node: point every read at the temp
      // dir so the claims check reads an absent config rather than the host's.
      iscsiPaths: { configfsRoot: join(dir, 'configfs'), saveconfigPath: join(dir, 'saveconfig.json'), pveStorageCfg: join(dir, 'storage.cfg') },
    })
  }

  /** Commands that would MUTATE the system — a refusal must issue NONE. */
  function destructiveCalls(): { command: string, args: string[] }[] {
    return executor.calls.filter(c => [
      '/usr/sbin/wipefs',
      '/usr/sbin/sgdisk',
      '/usr/sbin/pvcreate',
      '/usr/sbin/pvremove',
      '/usr/sbin/vgextend',
      '/usr/sbin/vgreduce',
      '/usr/sbin/lvcreate',
      '/usr/sbin/lvremove',
      '/usr/sbin/lvconvert',
    ].includes(c.command))
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ahr-cache-routes-'))
  })
  afterEach(async () => {
    // A parked stand-in settles only after its release, so the release comes first.
    for (const h of parked.splice(0))
      h.release()
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  })

  describe('the pool read — dmsetup status is the health, lvs is not (GT-19/GT-23)', () => {
    it('no cache: the block reads absent with no devices and no counters', async () => {
      await build('none')
      const pool = (await readAhrPools(executor)).find(p => p.name === 'tank')!
      assert.equal(pool.state, 'healthy')
      assert.equal(pool.cache?.state, 'absent')
      assert.deepEqual(pool.cache?.devices, [])
      assert.equal(pool.cache?.hits, undefined)
    })

    it('healthy cache: devices, size from the PV, policy from lvs, counters present', async () => {
      await build('healthy')
      const pool = (await readAhrPools(executor)).find(p => p.name === 'tank')!
      assert.equal(pool.state, 'healthy')
      assert.equal(pool.cache?.state, 'healthy')
      assert.deepEqual(pool.cache?.devices, [C])
      assert.equal(pool.cache?.sizeBytes, CACHE_PV_SIZE)
      assert.equal(pool.cache?.mode, 'writethrough')
      assert.equal(pool.cache?.policy, 'smq')
      assert.equal(pool.cache?.hits, 795)
      assert.equal(pool.cache?.dirtyBlocks, 0)
      // Capacity comes from the LV, never the VG — the VG carries the cache
      // slice too (GT-23), so a consumer reading vg.sizeBytes as pool size
      // inherits the flash.
      assert.equal(pool.capacity.usableBytes, LV_SIZE)
      assert.equal(pool.lv.sizeBytes, LV_SIZE)
    })

    it('failed cache: the pool degrades, the counters are GATED OFF, and it advises', async () => {
      await build('failed')
      const pool = (await readAhrPools(executor)).find(p => p.name === 'tank')!
      assert.equal(pool.cache?.state, 'failed')
      // lvs was still answering with numbers; none of them reach the wire.
      assert.equal(pool.cache?.hits, undefined)
      assert.equal(pool.cache?.totalBlocks, undefined)
      // Not `failed` or `offline`: the data is all there and one command
      // restores service. But not healthy either — GT-23's whole point.
      assert.equal(pool.state, 'degraded')
      assert.ok(pool.advisories.some(a => a.includes('cache device failed')))
      // The band array itself is clean — the degradation is the cache alone.
      assert.equal(pool.arrays[0].state, 'clean')
    })

    it('LEFTOVER slice, no cache target: absent, but the disk is still ours (§13)', async () => {
      await build('leftover')
      const pool = (await readAhrPools(executor)).find(p => p.name === 'tank')!
      // The state a died-and-returned cache device comes back in: our GPT
      // label, an outdated PV label LVM ignores, no cache anywhere.
      assert.equal(pool.state, 'healthy')
      assert.equal(pool.cache?.state, 'absent')
      assert.deepEqual(pool.cache?.devices, [C], 'the LABEL still attributes the disk to the pool')
      assert.equal(pool.disks.find(d => d.id === C)?.role, 'cache')
    })

    it('an ACTIVE cache target with NO legible dm answer reads UNKNOWN, never absent and never failed', async () => {
      // `absent` would claim there is no cache at all — the GT-23 mis-reading
      // in a different coat. `failed` would claim evidence the read did not
      // supply, and the unattended rungs act on it (cr4 D-28).
      await build('unreadable')
      const pool = (await readAhrPools(executor)).find(p => p.name === 'tank')!
      assert.equal(pool.cache?.state, 'unknown')
      assert.equal(pool.cache?.hits, undefined, 'and no counter rides an unread cache')
      assert.ok(!pool.advisories.some(a => a.includes('cache device failed')), JSON.stringify(pool.advisories))
    })

    it('an INACTIVE cache target reads `inactive` — no dm question, no `failed` verdict (review)', async () => {
      // The volume is not active, so it has no dm table; "Device does not
      // exist" would say nothing about the cache, which here is healthy and
      // present. Reading it `failed` sent the boot rung to uncache a partial VG.
      await build('offline')
      const pool = (await readAhrPools(executor)).find(p => p.name === 'tank')!
      assert.equal(pool.cache?.state, 'inactive')
      assert.equal(pool.cache?.deviceMissing, undefined)
      assert.equal(pool.cache?.hits, undefined, 'and no counter rides an unread cache')
      assert.deepEqual(pool.cache?.devices, [C])
      assert.equal(pool.state, 'offline')
      assert.ok(!pool.advisories.some(a => a.includes('cache device failed')), JSON.stringify(pool.advisories))
      assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/dmsetup').length, 0)
    })

    it('a FOREIGN PV in the pool VG is not a pool disk (so not on destroy\'s wipe list) and is advised', async () => {
      await build('foreignpv')
      const pool = (await readAhrPools(executor)).find(p => p.name === 'tank')!
      assert.equal(pool.cache?.state, 'healthy')
      // pool.disks is what destroyAhrPool zaps (`sgdisk --zap-all` per present
      // disk). The operator's disk must not be on it.
      assert.deepEqual(pool.disks.map(d => d.id).sort(), [C, X, Y].sort())
      assert.deepEqual(pool.cache?.devices, [C])
      assert.equal(pool.cache?.sizeBytes, CACHE_PV_SIZE, 'the foreign PV is not counted as cache flash')
      assert.ok(
        pool.advisories.some(a => a.includes('/dev/sdu1') && a.includes('neither a band array nor one of this pool\'s cache slices')),
        JSON.stringify(pool.advisories),
      )
    })
  })

  describe('the disks inventory — the cache disk is attributed to its pool (GT-22)', () => {
    it('no cache: the SSD is plain `available`', async () => {
      await build('none')
      const disks = await collectDisks(executor, new DiskIdentityCache(executor))
      const ssd = disks.find(d => d.id === C)!
      assert.equal(ssd.status, 'available')
      assert.equal(ssd.poolName, null)
      assert.equal(ssd.ahrArray, null)
    })

    it('cached: in use, role `cache`, named to its pool — not an unrelated `other`', async () => {
      await build('healthy')
      const disks = await collectDisks(executor, new DiskIdentityCache(executor))
      const ssd = disks.find(d => d.id === C)!
      assert.equal(ssd.status, 'ahr_member')
      assert.equal(ssd.poolName, 'tank')
      assert.equal(ssd.ahrArray, 'cache')
      // Band members keep their band label — the cache does not blur them.
      assert.equal(disks.find(d => d.id === X)!.ahrArray, 'r1')
    })

    it('LEFTOVER slice: still `ahr_member` of its pool, so it needs a product path back', async () => {
      await build('leftover')
      const disks = await collectDisks(executor, new DiskIdentityCache(executor))
      const ssd = disks.find(d => d.id === C)!
      assert.equal(ssd.status, 'ahr_member')
      assert.equal(ssd.poolName, 'tank')
      // `isComposableDisk` refuses it and the operator cannot pick it anywhere
      // else — which is why BOTH cache verbs accept it below.
      assert.equal(isComposableDisk(ssd), false)
    })
  })

  describe('POST /v1/ahr/:name/cache', () => {
    it('401 without identity headers', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', payload: { disks: [C] } })
      assert.equal(res.statusCode, 401)
    })

    it('404 for an unknown pool', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/nope/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
      assert.equal(res.statusCode, 404)
      assert.equal(res.json().error.code, 'NOT_FOUND')
    })

    it('400 for an empty disk list', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [] } })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR')
    })

    it('409 when the pool already has a cache — and nothing is touched', async () => {
      await build('healthy')
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [R] } })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /already has a read cache/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('400 when a picked disk is a band member of the pool', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [X] } })
      assert.equal(res.statusCode, 400)
      assert.match(res.json().error.message, /already part of pool 'tank' \(role: member\)/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('400 when a picked disk is not in the inventory', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: ['ata-GHOST'] } })
      assert.equal(res.statusCode, 400)
      assert.match(res.json().error.message, /not found in the inventory/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('409 while an expansion intent exists — the VG shape is in flight', async () => {
      await build()
      await writeIntent('tank', mkIntent('running'), { dir })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /expansion intent/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('202 + the job argv sequence — NO confirm code is ever minted', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
      assert.equal(res.statusCode, 202)
      // Nothing is destroyed that holds an only copy, so no confirm gate.
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
      const { job } = res.json()
      assert.equal(job.operation, 'ahr.cache.attach')
      const done = await waitForJob(jobQueue, job.id)
      assert.equal(done.status, 'completed', done.error?.message)

      const MIXED = ['--config', 'devices/allow_mixed_block_sizes=1']
      const dev = `/dev/disk/by-id/${C}`
      assert.deepEqual(
        destructiveCalls().map(c => [c.command, ...c.args]),
        [
          ['/usr/sbin/sgdisk', '-n', '1:1M:0', '-t', '1:8E00', '-c', '1:tank-cache1', dev],
          ['/usr/sbin/wipefs', '-a', `${dev}-part1`],
          ['/usr/sbin/pvcreate', ...MIXED, `${dev}-part1`],
          ['/usr/sbin/vgextend', ...MIXED, 'tank', `${dev}-part1`],
          ['/usr/sbin/lvcreate', ...MIXED, '-y', '-n', 'tank-cache', '-l', '100%PVS', 'tank', `${dev}-part1`],
          ['/usr/sbin/lvconvert', ...MIXED, '-y', '--type', 'cache', '--cachevol', 'tank-cache', '--cachemode', 'writethrough', 'tank/tank-vol'],
        ],
      )
    })

    it('400 when the same disk is listed twice', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C, C] } })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR')
      assert.match(res.json().error.message, /listed more than once/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('400 when a picked disk is in use by something else (the plain refusal)', async () => {
      await build()
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [U] } })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR')
      assert.ok(res.json().error.message.includes(`'${U}'`), 'names the disk, untruncated')
      assert.deepEqual(destructiveCalls(), [])
    })

    it('409 on an OFFLINE pool — nothing assembled to put a cache in front of', async () => {
      await build('offline')
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [R] } })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /is offline/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('409 on a FAILED pool — the LVM layer is gone', async () => {
      await build('poolfailed')
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /is failed/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('409 while another cache job is in flight on the pool', async () => {
      await build()
      // The queue runs four jobs at a time and there is no per-pool AHR lock:
      // a second attach would decide its delta from the first one's half-built
      // state, and its rollback would uncache the first one's live cache.
      jobQueue.submit(
        'ahr.cache.attach',
        { user: 'root@pam', uid: 0, requestId: randomUUID(), params: { pool: 'tank' } },
        parkForever(),
      )
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /cache attach is already in flight/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('a LEFTOVER slice is ACCEPTED and REUSED — no new partition is cut (§13)', async () => {
      await build('leftover')
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
      // The disk reads `ahr_member`/`cache` because of OUR own leftover slice,
      // so both the already-in-the-pool test and `isComposableDisk` would
      // refuse it — and the operator would have no way back to a disk ANAS
      // itself marked.
      assert.equal(res.statusCode, 202, await Promise.resolve(res.body))
      const done = await waitForJob(jobQueue, res.json().job.id)
      assert.equal(done.status, 'completed', done.error?.message)

      const MIXED = ['--config', 'devices/allow_mixed_block_sizes=1']
      const dev = `/dev/disk/by-id/${C}`
      assert.deepEqual(
        destructiveCalls().map(c => [c.command, ...c.args]),
        [
          // `wipefs -a` first: the returning disk carries an OUTDATED PV label,
          // and a stale signature aborts `pvcreate` non-interactively (GT-18).
          ['/usr/sbin/wipefs', '-a', `${dev}-part1`],
          ['/usr/sbin/pvcreate', ...MIXED, `${dev}-part1`],
          ['/usr/sbin/vgextend', ...MIXED, 'tank', `${dev}-part1`],
          ['/usr/sbin/lvcreate', ...MIXED, '-y', '-n', 'tank-cache', '-l', '100%PVS', 'tank', `${dev}-part1`],
          ['/usr/sbin/lvconvert', ...MIXED, '-y', '--type', 'cache', '--cachevol', 'tank-cache', '--cachemode', 'writethrough', 'tank/tank-vol'],
        ],
      )
      assert.equal(
        destructiveCalls().some(c => c.command === '/usr/sbin/sgdisk' && c.args[0] === '-n'),
        false,
        'the slice that is already there is REUSED, never re-cut',
      )
    })

    it('a SPINNING cache disk is accepted, with the advisory in the job result', async () => {
      await build()
      // The spinning disk has no per-disk lsblk fixture of its own; give it the
      // same blank-then-carved pair so the job can run.
      executor.addFixture({ command: '/usr/bin/lsblk', args: diskLsblkArgs(`/dev/disk/by-id/${R}`), results: [ok(blankDisk('sdt')), ok(carvedDisk('sdt'))] })
      const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [R] } })
      assert.equal(res.statusCode, 202, 'a rotating cache is the operator\'s call, not ours to refuse')
      const done = await waitForJob(jobQueue, res.json().job.id)
      assert.equal(done.status, 'completed', done.error?.message)
      const result = done.result as { warnings?: string[] }
      assert.deepEqual(result.warnings, [`${R} is a rotating disk: a rotating cache adds a seek, not speed`])
    })
  })

  describe('DELETE /v1/ahr/:name — the cache is a consequence of destroy', () => {
    it('the confirm warnings name the cache disks and what becomes of them', async () => {
      await build('healthy')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
      const warnings = res.json().error.warnings as string[]
      // The cache disks are not the disks the operator picked when they built
      // the pool, and nothing else on the confirm screen names them.
      const cacheWarning = warnings.find(w => w.includes('read cache'))
      assert.ok(cacheWarning, `no cache warning in ${JSON.stringify(warnings)}`)
      assert.ok(cacheWarning!.includes(C), 'names the cache disk, untruncated')
      assert.ok(cacheWarning!.includes('available'), 'and says the disk comes back')
    })

    it('the destroy confirm never names a foreign PV\'s disk as a cache disk', async () => {
      await build('foreignpv')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      const warnings = res.json().error.warnings as string[]
      const cacheWarning = warnings.find(w => w.includes('read cache'))!
      assert.ok(cacheWarning.includes(C))
      assert.ok(!cacheWarning.includes(U), cacheWarning)
    })

    it('an UNCACHED pool says nothing about a cache', async () => {
      await build('none')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      assert.equal((res.json().error.warnings as string[]).some(w => w.includes('read cache')), false)
    })
  })

  describe('DELETE /v1/ahr/:name/cache', () => {
    it('401 without identity headers', async () => {
      await build('healthy')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank/cache' })
      assert.equal(res.statusCode, 401)
    })

    it('404 for an unknown pool', async () => {
      await build('healthy')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/nope/cache', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 404)
    })

    it('409 when there is no cache — and nothing is touched', async () => {
      await build('none')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /has no read cache to detach/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('409 while an expansion intent exists', async () => {
      await build('healthy')
      await writeIntent('tank', mkIntent('halted'), { dir })
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('202 + the job argv sequence, ending at DELETING the slice (GT-22)', async () => {
      await build('healthy')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 202)
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
      const { job } = res.json()
      assert.equal(job.operation, 'ahr.cache.detach')
      const done = await waitForJob(jobQueue, job.id)
      assert.equal(done.status, 'completed', done.error?.message)

      const MIXED = ['--config', 'devices/allow_mixed_block_sizes=1']
      const dev = `/dev/disk/by-id/${C}`
      assert.deepEqual(
        destructiveCalls().map(c => [c.command, ...c.args]),
        [
          ['/usr/sbin/lvconvert', ...MIXED, '-y', '--uncache', 'tank/tank-vol'],
          ['/usr/sbin/vgreduce', ...MIXED, 'tank', '/dev/sds1'],
          ['/usr/sbin/pvremove', ...MIXED, '-y', `${dev}-part1`],
          ['/usr/sbin/wipefs', '-a', `${dev}-part1`],
          ['/usr/sbin/sgdisk', '-d', '1', dev],
        ],
      )
    })

    it('409 while another cache job is in flight on the pool', async () => {
      await build('healthy')
      jobQueue.submit(
        'ahr.cache.detach',
        { user: 'root@pam', uid: 0, requestId: randomUUID(), params: { pool: 'tank' } },
        parkForever(),
      )
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      assert.match(res.json().error.message, /cache detach is already in flight/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('409 on an OFFLINE pool — uncache needs an active volume', async () => {
      await build('offline')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      // Said as a sentence the operator can act on, rather than letting the job
      // fail later on raw LVM stderr with the progress line already claiming it
      // was removing the cache.
      assert.match(res.json().error.message, /bring the pool online first/)
      assert.deepEqual(destructiveCalls(), [])
    })

    it('a LEFTOVER slice is RECLAIMED: the disk is handed back (GT-22)', async () => {
      await build('leftover')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 202)
      const done = await waitForJob(jobQueue, res.json().job.id)
      assert.equal(done.status, 'completed', done.error?.message)
      assert.deepEqual((done.result as { released: string[] }).released, [C])

      const dev = `/dev/disk/by-id/${C}`
      assert.deepEqual(
        destructiveCalls().map(c => [c.command, ...c.args]),
        [
          // Nothing to uncache and nothing of ours in the VG — just the slice.
          ['/usr/sbin/wipefs', '-a', `${dev}-part1`],
          ['/usr/sbin/sgdisk', '-d', '1', dev],
        ],
      )
    })

    it('a FAILED cache is detachable — that IS the recovery (GT-20)', async () => {
      await build('failed')
      const res = await server.inject({ method: 'DELETE', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 202)
      const done = await waitForJob(jobQueue, res.json().job.id)
      assert.equal(done.status, 'completed', done.error?.message)
      const MIXED = ['--config', 'devices/allow_mixed_block_sizes=1']
      assert.deepEqual(
        destructiveCalls().map(c => [c.command, ...c.args]),
        [
          ['/usr/sbin/lvconvert', ...MIXED, '-y', '--uncache', 'tank/tank-vol'],
          // A PV whose device is gone has no name to give vgreduce.
          ['/usr/sbin/vgreduce', ...MIXED, '--removemissing', 'tank'],
        ],
      )
    })
  })
})

/**
 * Story cr.38 session A — the cache verbs on the guard (WAVE3-DESIGN §2.3
 * "cache attach": eligibility, `requirePoolVg` before `vgextend`, intent and
 * state request-time only; "cache detach / event": intent). The job is held
 * behind four placeholder jobs, the node's state changes, the slots are
 * released: the job refuses and nothing mutates.
 *
 * FIXTURES (ruling (l)): the signature `blkid -p` finds is the captured ext4
 * probe line (fixtures/backup/img-restore-and-map.txt, `blkid -p /dev/loop0`)
 * re-pointed at the picked disk's by-id path; "no signature" is the captured
 * exit 2 with no output; the other worlds are this suite's own.
 */
describe('cr.38 — the AHR cache verbs re-gate in the job (ruling (j))', () => {
  const CAPTURE = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), '../../fixtures/backup/img-restore-and-map.txt'), 'utf-8').split('\n')
  const PROBE_LINE = CAPTURE[CAPTURE.indexOf('### $ blkid -p /dev/loop0') + 1]
  const EXT4_ON_C = `${PROBE_LINE.replace('/dev/loop0:', `/dev/disk/by-id/${C}:`)}\n`

  let dir: string
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>
  /** The executor every call goes to now (a test swaps worlds while a job waits). */
  let world: MockExecutor
  let calls: { command: string, args: string[] }[]
  /** `blkid -p` on the cache pick: null = the captured "nothing found". */
  let blkid: { stdout: string, exitCode: number } | null = null
  /** `pvs` unreadable from now on (fail-closed VG proof). */
  let pvsBroken = false

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cr38-cache-'))
    blkid = null
    pvsBroken = false
  })
  afterEach(async () => {
    // A parked stand-in settles only after its release, so the release comes first.
    for (const h of parked.splice(0))
      h.release()
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  })

  async function build(initial: World) {
    world = buildExecutor(initial)
    calls = []
    const executor = new MockExecutor()
    executor.exec = async (command, args, opts) => {
      calls.push({ command, args })
      if (command === '/usr/sbin/blkid' && blkid !== null)
        return { stdout: blkid.stdout, stderr: '', exitCode: blkid.exitCode }
      if (command === '/usr/sbin/pvs' && pvsBroken)
        return { stdout: '', stderr: '  Failed to read physical volumes.\n', exitCode: 5 }
      return world.exec(command, args, opts)
    }
    jobQueue = new JobQueue()
    server = Fastify({ logger: false })
    await server.register(jobRoutes, { prefix: '/v1', jobQueue })
    await server.register(ahrCacheRoutes, { prefix: '/v1', executor, jobQueue, diskIdentityCache: new DiskIdentityCache(executor), intentDir: dir })
  }

  function mutations(): { command: string, args: string[] }[] {
    return calls.filter(c => ['/usr/sbin/wipefs', '/usr/sbin/sgdisk', '/usr/sbin/pvcreate', '/usr/sbin/pvremove', '/usr/sbin/vgextend', '/usr/sbin/vgreduce', '/usr/sbin/lvcreate', '/usr/sbin/lvremove', '/usr/sbin/lvconvert'].includes(c.command))
  }

  /** Hold the four slots, send the request, return the queued job. */
  async function queued(method: 'POST' | 'DELETE', url: string, payload?: object): Promise<{ id: string, release: () => void }> {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    // The release is registered BEFORE the slots are taken and before any
    // assertion: a red test that throws below — even at the 202 check — still
    // leaves the teardown a handle on the slots, so its settle wait ends in
    // seconds, not at the full bound.
    parked.push({ release })
    for (let i = 0; i < 4; i++)
      jobQueue.submit('test.hold', { user: 'test', uid: 0 }, () => held)
    const res = await server.inject({ method, url, headers: IDENTITY_HEADERS, ...(payload ? { payload } : {}) })
    assert.equal(res.statusCode, 202, res.body)
    const id = res.json().job.id as string
    assert.equal(jobQueue.get(id)?.status, 'queued')
    return { id, release }
  }

  async function refused(id: string, release: () => void, code: string, message: RegExp): Promise<void> {
    release()
    const job = await waitForJob(jobQueue, id)
    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error?.code, code, JSON.stringify(job.error))
    assert.match(job.error!.message, message)
    assert.deepEqual(mutations(), [], 'no mutating argv')
  }

  it('the captured probe line is what the signature fixture serves', () => {
    assert.match(EXT4_ON_C, /^\/dev\/disk\/by-id\/ata-TANK_C: LABEL="GTIMGFS" .* TYPE="ext4" USAGE="filesystem"\n$/)
  })

  it('attach: a disk with a signature the inventory did not show is refused at the route — nothing touched', async () => {
    await build('none')
    blkid = { stdout: EXT4_ON_C, exitCode: 0 }
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
    assert.equal(res.statusCode, 400, res.body)
    assert.match(res.json().error.message, /disk 'ata-TANK_C' carries a signature \(TYPE=ext4, USAGE=filesystem\)/)
    assert.ok(calls.some(c => c.command === '/usr/sbin/blkid' && c.args.join(' ') === `-p /dev/disk/by-id/${C}`), 'probed the device itself')
    assert.deepEqual(mutations(), [])
  })

  // SYNTHETIC until captured: no `blkid -p` of a disk carrying only an empty
  // GPT is checked in. The line follows the captured probe's format with the
  // two partition-table keys blkid prints for a GPT disk; the node pass owes
  // the real line (`blkid -p` on the cache SSD right after a detach).
  it('attach: a bare partition table (what a detach leaves, GT-22) is not a refusing signature', async () => {
    await build('none')
    blkid = { stdout: `/dev/disk/by-id/${C}: PTUUID="00000000-0000-0000-0000-000000000000" PTTYPE="gpt"\n`, exitCode: 0 }
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })

  it('attach: an unreadable probe fails closed (409 unreadable) — nothing touched', async () => {
    await build('none')
    blkid = { stdout: '', exitCode: 4 }
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.reason, 'unreadable')
    assert.deepEqual(mutations(), [])
  })

  it('attach: a signature written to the disk while the job waits refuses the job — no mutating argv', async () => {
    await build('none')
    const { id, release } = await queued('POST', '/v1/ahr/tank/cache', { disks: [C] })
    blkid = { stdout: EXT4_ON_C, exitCode: 0 }
    await refused(id, release, 'VALIDATION_ERROR', /carries a signature \(TYPE=ext4/)
  })

  it('attach: an expansion intent that appears while the job waits refuses it — no mutating argv', async () => {
    await build('none')
    const { id, release } = await queued('POST', '/v1/ahr/tank/cache', { disks: [C] })
    await writeIntent('tank', mkIntent('halted'), { dir })
    await refused(id, release, 'CONFLICT', /has an expansion intent \(state 'halted'\)/)
  })

  it('attach: a VG that can no longer be proven the pool\'s refuses BEFORE any slice or vgextend (requirePoolVg, fail closed)', async () => {
    await build('none')
    const { id, release } = await queued('POST', '/v1/ahr/tank/cache', { disks: [C] })
    pvsBroken = true
    release()
    const job = await waitForJob(jobQueue, id)
    assert.equal(job.status, 'failed', JSON.stringify(job))
    // cr3 AHR-CORE-M5: an unreadable pvs now makes the pool READ itself
    // unavailable (the topology raises the unreadable error), one read before
    // requirePoolVg's own refusal — the job still changes nothing.
    assert.match(job.error!.message, /the AHR topology could not be read \(pvs exited 5/, JSON.stringify(job.error))
    assert.deepEqual(mutations(), [], 'no slice, no pvcreate, no vgextend')
  })

  // cr3 (handed, 12c): an attach changes the VG — refused on a pool whose
  // state is unknown (the mount table could not be read).
  it('cr3 12c: attach on a pool in the UNKNOWN state is refused 409 before a job exists', async () => {
    await build('none')
    world.prependFixture({ command: '/usr/bin/findmnt', args: [...AHR_FINDMNT_ARGS], result: { stdout: '', stderr: 'findmnt: timeout', exitCode: 1 } })
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.reason, 'unreadable')
    assert.match(res.json().error.message, /is in an unknown state/)
    assert.equal(jobQueue.list().length, 0)
    assert.deepEqual(mutations(), [])
  })

  it('attach: requirePoolVg is a gate at the route too — an unreadable PV view refuses before a job exists', async () => {
    await build('none')
    pvsBroken = true
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
    // cr3 AHR-CORE-M5: refused one read earlier — the pool's topology read
    // raises the unreadable error (503 UNAVAILABLE through the daemon's error
    // handler; this bare test server answers it 500). No job, nothing changed.
    assert.notEqual(res.statusCode, 202, res.body)
    assert.match(res.body, /the AHR topology could not be read \(pvs exited 5/)
    assert.equal(jobQueue.list().length, 0)
    assert.deepEqual(mutations(), [])
  })

  it('attach holds the pool key and the cache disk\'s key', async () => {
    await build('none')
    let seen: string[] = []
    const orig = world.exec.bind(world)
    world.exec = async (command, args, opts) => {
      if (command === '/usr/sbin/sgdisk')
        seen = jobQueue.heldLocks().map(l => l.key)
      return orig(command, args, opts)
    }
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache', headers: IDENTITY_HEADERS, payload: { disks: [C] } })
    assert.equal(res.statusCode, 202, res.body)
    await waitForJob(jobQueue, res.json().job.id)
    seen.sort()
    assert.deepEqual(seen, ['ahrname:tank', `disk:${C}`])
  })

  it('detach: an expansion intent that appears while the job waits refuses it — no mutating argv', async () => {
    await build('healthy')
    const { id, release } = await queued('DELETE', '/v1/ahr/tank/cache')
    await writeIntent('tank', mkIntent('halted'), { dir })
    await refused(id, release, 'CONFLICT', /has an expansion intent/)
  })

  it('event: an expansion intent that appears while the recovery job waits refuses it — no mutating argv', async () => {
    await build('failed')
    const { id, release } = await queued('POST', '/v1/ahr/tank/cache/event', { event: 'device-removed', slice: 'tank-cache1' })
    await writeIntent('tank', mkIntent('running'), { dir })
    await refused(id, release, 'CONFLICT', /automatic cache recovery is skipped/)
  })

  it('event: a cache detached by the operator while the recovery job waited is not touched again — recovered:false, no mutating argv', async () => {
    await build('failed')
    const { id, release } = await queued('POST', '/v1/ahr/tank/cache/event', { event: 'device-removed', slice: 'tank-cache1' })
    world = buildExecutor('none')
    release()
    const job = await waitForJob(jobQueue, id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.equal((job.result as { recovered: boolean }).recovered, false)
    assert.deepEqual(mutations(), [])
  })

  it('event: the recovery job holds the pool\'s key', async () => {
    await build('failed')
    let seen: string[] = []
    const orig = world.exec.bind(world)
    world.exec = async (command, args, opts) => {
      if (command === '/usr/sbin/lvconvert')
        seen = jobQueue.heldLocks().map(l => `${l.key} ${l.mode}`)
      return orig(command, args, opts)
    }
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache/event', headers: IDENTITY_HEADERS, payload: { event: 'device-removed', slice: 'tank-cache1' } })
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(seen, ['ahrname:tank exclusive'])
  })
})
