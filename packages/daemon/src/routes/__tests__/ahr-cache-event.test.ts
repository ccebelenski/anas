import type { Job } from '@anas/shared'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import Fastify from 'fastify'
import { MockExecutor } from '../../executor/mock.js'
import { JobQueue } from '../../jobs/queue.js'
import { dmsetupStatusArgs } from '../../parsers/dmsetup.js'
import { optionsReadOnly } from '../../parsers/findmnt.js'
import { LSBLK_ARGS } from '../../parsers/lsblk.js'
import { LVS_ARGS, PVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { cacheRecoveryNotification, poolOfCacheLabel } from '../../services/ahr-cache-state.js'
import { AHR_CACHE_LSBLK_ARGS, CACHE_PV_IDENTITY_ARGS } from '../../services/ahr-cache.js'
import { writeIntent } from '../../services/ahr-intent.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS } from '../../services/ahr-topology.js'
import { DiskIdentityCache } from '../../services/disk-identity-cache.js'
import { ahrCacheRoutes } from '../ahr-cache.js'
import { jobRoutes } from '../jobs.js'
import { settleJobs } from './settle-jobs.js'

/**
 * The udev auto-uncache rung — `POST /v1/ahr/:name/cache/event` (story
 * ahrcache.1 slice 2, AHR-DESIGN §13 "Resolved 2026-09-24").
 *
 * The endpoint the shipped udev rule's hook calls when a disk carrying a
 * `<pool>-cache<n>` slice is removed. It exists because dm-cache does NOT fall
 * through to the origin (GT-19): the instant the cache device goes, every read
 * on the pool returns EIO within the second, promoted or not. `lvconvert
 * --uncache` is the whole repair, it works with the device absent and the pool
 * mounted, and it takes under a third of a second (GT-20) — so it runs
 * unattended, through an event rather than a poller.
 *
 * Four worlds over a synthetic one-band pool `tank` (md127 across X and Y):
 *   'failed'    a dead cache device: dm says `cache Fail`, `pvs` shows the
 *               band's md PV plus one `[unknown]` → the recovery runs
 *   'absent'    no cache target at all → a no-op 200, whatever the body says
 *   'bandsdown' a dead cache AND an unassembled band: `pvs` shows TWO
 *               `[unknown]` rows → the VG gate refuses (cr.22: no named PV
 *               of the pool's proves the VG), nothing runs
 *   'readonly'  'failed', plus btrfs already forced read-only by a write that
 *               met the dead cache → the notification says writes are stopped
 *
 * And four from the ahrcache.1 review (the IDLE pull — a removal with no I/O
 * in flight, so dm-cache has not entered Fail when the event arrives):
 *   'idlepull'  dm still prints HEALTHY counters, `pvs` shows the cache PV
 *               `[unknown]` → the missing device is the evidence; recovery runs
 *   'lvmstale'  dm healthy AND `pvs` still names the cache PV, but no disk
 *               carries a `tank-cache<n>` slice any more → the label sweep is
 *               the evidence; recovery runs
 *   'healthy'   dm healthy, the SSD and its slice still there → a spurious or
 *               replayed event is a 200 no-op
 *   'sweepfail' 'lvmstale' with the label sweep's lsblk failing → no evidence,
 *               a 200 (the boot rung re-checks at the next start)
 */

const GIB = 1024 ** 3
const MIB = 1024 ** 2

const X = 'ata-TANK_X' // band member → sdq
const Y = 'ata-TANK_Y' // band member → sdr
const C = 'ata-TANK_C' // the cache SSD → sds (present only in 'healthy')

const DISK_SIZE = 2 * GIB + 8 * MIB
const BAND_SIZE = 2 * GIB - MIB
const LV_SIZE = 2143289344
const CACHE_PV_SIZE = 4 * GIB - 3 * MIB

const MOUNTPOINT = '/mnt/anas-ahr/tank'
const DM_NAME = 'tank-tank--vol'

const MDSTAT = `Personalities : [raid1]
md127 : active raid1 sdr1[1] sdq1[0]
      2096128 blocks super 1.2 [2/2] [UU]

unused devices: <none>
`
const MD_EXPORT = `MD_LEVEL=raid1\nMD_DEVICES=2\nMD_METADATA=1.2\nMD_UUID=aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa\nMD_DEVNAME=tank-r1\nMD_NAME=anas-test:tank-r1\n`

const IDENTITY_HEADERS = {
  'x-anas-user': 'system:udev-cache-event',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

/**
 * The mount options btrfs leaves behind after an I/O error aborts a metadata
 * transaction, copied from the shape `/proc/mounts` prints (field 4 of the
 * line, which is the same comma list `findmnt --json` returns as `options`):
 *
 *   /dev/mapper/tank-tank--vol /mnt/anas-ahr/tank btrfs \
 *     ro,relatime,space_cache=v2,subvolid=256,subvol=/@data 0 0
 *
 * `ro` leads the list, which is exactly why the test is on the PARSE and not on
 * a substring: `space_cache` contains no `ro`, but `errors=remount-ro` would,
 * and a naive `.includes('ro')` reads a read-WRITE mount as read-only.
 */
const RO_OPTIONS = 'ro,relatime,space_cache=v2,subvolid=256,subvol=/@data'
const RW_OPTIONS = 'rw,relatime,space_cache=v2,subvolid=256,subvol=/@data'

function ok(stdout: string) {
  return { stdout, stderr: '', exitCode: 0 }
}

/** The cache PV's LVM UUID, as `pvs -o pv_uuid` and `blkid -p` print it. */
const CACHE_PV_UUID = 'Kc8Wd2-Xq1Y-0bZr-Hn3T-p9Lm-Qs4V-Ue7Rfa'

type World = 'failed' | 'absent' | 'bandsdown' | 'readonly' | 'idlepull' | 'lvmstale' | 'healthy' | 'sweepfail'

/** A dead cache device is GONE — the LV is a cache target, dm says so. */
function cacheTarget(world: World): boolean {
  return world !== 'absent'
}

/** The cache SSD and its `tank-cache1` slice are still attached. */
function cacheDiskPresent(world: World): boolean {
  return world === 'healthy'
}

/** `pvs` still NAMES the cache PV (`/dev/sds1`) rather than `[unknown]`. */
function cachePvNamed(world: World): boolean {
  return world === 'healthy' || world === 'lvmstale' || world === 'sweepfail'
}

/** The dm-cache status line of a working cache, in the captured shape. */
const DM_HEALTHY = '0 4186624 cache 8 24/2048 128 8/8000 152 28 0 0 0 8 0 2 metadata2 writethrough 2 migration_threshold 2048 mq 10 random_threshold 0 sequential_threshold 0 discard_promote_adjustment 0 read_promote_adjustment 0 write_promote_adjustment 0 rw - \n'

/** The pool LV's dm status, verbatim in shape from the live captures. */
const DM_STATUS: Record<World, string> = {
  absent: '0 4186624 linear \n',
  // Pulling the cache device under a pure READ load gives `Fail`; `Error` comes
  // from the generic target-error path after a write aborted the metadata
  // transaction. Both are failure words; the parser's test is structural.
  failed: '0 4186624 cache Fail\n',
  bandsdown: '0 4186624 cache Fail\n',
  readonly: '0 4186624 cache Error\n',
  // No I/O has reached the dead device yet, so dm-cache has not entered Fail.
  idlepull: DM_HEALTHY,
  lvmstale: DM_HEALTHY,
  healthy: DM_HEALTHY,
  sweepfail: DM_HEALTHY,
}

function ahrLsblkJson(world: World): string {
  const lvmNode = { name: DM_NAME, type: 'lvm', size: LV_SIZE, fstype: 'btrfs', mountpoint: MOUNTPOINT, partlabel: null }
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
  // The cache disk is simply not in the tree — it was removed, which is the
  // whole event. Its `tank-cache1` slice went with it.
  const disks: unknown[] = [member('sdq', X, 1), member('sdr', Y, 2)]
  if (cacheDiskPresent(world)) {
    disks.push({
      name: 'sds',
      type: 'disk',
      size: CACHE_PV_SIZE + 8 * MIB,
      fstype: null,
      mountpoint: null,
      partlabel: null,
      model: 'SYNTH SSD',
      serial: C,
      children: [{ name: 'sds1', type: 'part', size: CACHE_PV_SIZE + 3 * MIB, fstype: 'LVM2_member', mountpoint: null, partlabel: 'tank-cache1' }],
    })
  }
  return JSON.stringify({ blockdevices: disks })
}

function inventoryLsblkJson(): string {
  const flat = (kernel: string, id: string) => ({
    'name': kernel,
    'type': 'disk',
    'size': DISK_SIZE,
    'model': 'SYNTH DISK',
    'serial': id,
    'tran': 'sata',
    'fstype': null,
    'mountpoint': null,
    'rota': true,
    'phy-sec': 512,
    'log-sec': 512,
    'children': [{ name: `${kernel}1`, type: 'part', size: BAND_SIZE, fstype: 'linux_raid_member', mountpoint: null }],
  })
  return JSON.stringify({ blockdevices: [flat('sdq', X), flat('sdr', Y)] })
}

function pvsJson(world: World): string {
  const rows: Record<string, string>[] = []
  // GT-19's exact trap: a STOPPED band array reads `[unknown]` in `pvs`
  // exactly as a dead cache device does. In 'bandsdown' the band's own named
  // md PV is missing, so `--removemissing` would drop the band's PV with the
  // cache's — and the guard must refuse.
  if (world !== 'bandsdown')
    rows.push({ pv_name: '/dev/md127', vg_name: 'tank', pv_size: String(LV_SIZE), pv_free: '0', dev_size: String(LV_SIZE + 2 * MIB) })
  else
    rows.push({ pv_name: '[unknown]', vg_name: 'tank', pv_size: String(LV_SIZE), pv_free: '0', dev_size: '0' })
  if (cachePvNamed(world))
    rows.push({ pv_name: '/dev/sds1', vg_name: 'tank', pv_size: String(CACHE_PV_SIZE), pv_free: '0', dev_size: String(CACHE_PV_SIZE + 3 * MIB) })
  else if (cacheTarget(world))
    rows.push({ pv_name: '[unknown]', vg_name: 'tank', pv_size: String(CACHE_PV_SIZE), pv_free: '0', dev_size: '0' })
  return JSON.stringify({ report: [{ pv: rows }] })
}

function lvsJson(world: World): string {
  const cached = cacheTarget(world)
  return JSON.stringify({
    report: [{
      lv: [{
        lv_name: 'tank-vol',
        vg_name: 'tank',
        // `p` in the last attribute field = partial: a PV of this LV is missing.
        lv_attr: cached ? (cachePvNamed(world) ? 'Cwi-aoC---' : 'Cwi-aoC-p-') : '-wi-ao----',
        lv_size: String(LV_SIZE),
        ...(cached
          ? {
              cache_mode: 'writethrough',
              cache_policy: 'smq',
              // STALE, not absent — the GT-23 reading the state gate exists for.
              cache_total_blocks: '8000',
              cache_used_blocks: '3881',
              cache_read_hits: '25632',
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

function byIdListing(world: World): string {
  const lines = [
    `lrwxrwxrwx 1 root root 9 Sep 24 20:00 ${X} -> ../../sdq`,
    `lrwxrwxrwx 1 root root 10 Sep 24 20:00 ${X}-part1 -> ../../sdq1`,
    `lrwxrwxrwx 1 root root 9 Sep 24 20:00 ${Y} -> ../../sdr`,
    `lrwxrwxrwx 1 root root 10 Sep 24 20:00 ${Y}-part1 -> ../../sdr1`,
  ]
  if (cacheDiskPresent(world)) {
    lines.push(`lrwxrwxrwx 1 root root 9 Sep 24 20:00 ${C} -> ../../sds`)
    lines.push(`lrwxrwxrwx 1 root root 10 Sep 24 20:00 ${C}-part1 -> ../../sds1`)
  }
  return `${lines.join('\n')}\n`
}

function buildExecutor(world: World, opts: { lvconvertFails?: boolean } = {}): MockExecutor {
  const executor = new MockExecutor()
  executor.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: ok(MDSTAT) })
  executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: ok(MD_EXPORT) })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...AHR_LSBLK_ARGS], result: ok(ahrLsblkJson(world)) })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...LSBLK_ARGS], result: ok(inventoryLsblkJson()) })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...AHR_CACHE_LSBLK_ARGS], result: world === 'sweepfail'
    ? { stdout: '', stderr: 'lsblk: failed to access sysfs directory: /sys/dev/block', exitCode: 32 }
    : ok(ahrLsblkJson(world)) })
  executor.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok(byIdListing(world)) })
  executor.addFixture({ command: '/usr/sbin/vgs', args: [...VGS_ARGS], result: ok(JSON.stringify({ report: [{ vg: [{ vg_name: 'tank', pv_count: '2', lv_count: '1', vg_size: String(LV_SIZE), vg_free: '0' }] }] })) })
  executor.addFixture({ command: '/usr/sbin/lvs', args: [...LVS_ARGS], result: ok(lvsJson(world)) })
  executor.addFixture({ command: '/usr/sbin/lvs', args: ['--reportformat', 'json', '--units', 'b', '--nosuffix'], result: ok(lvsJson(world)) })
  executor.addFixture({ command: '/usr/sbin/pvs', args: [...PVS_ARGS], result: ok(pvsJson(world)) })
  // cr3 (cache-event): the cache PVs' own identity — pvs with pv_uuid, then
  // blkid -p on the named device. 'sweepfail' is now "the identity read is
  // unreadable": no evidence either way.
  executor.addFixture({ command: '/usr/sbin/pvs', args: [...CACHE_PV_IDENTITY_ARGS], result: world === 'sweepfail'
    ? { stdout: '', stderr: '  Global lock failed', exitCode: 5 }
    : ok(JSON.stringify({ report: [{ pv: (JSON.parse(pvsJson(world)) as { report: [{ pv: { pv_name: string, vg_name: string }[] }] }).report[0].pv.map(r => ({ pv_name: r.pv_name, vg_name: r.vg_name, pv_uuid: r.pv_name === '/dev/sds1' ? CACHE_PV_UUID : 'MdPv00-0000-0000-0000-0000-0000-000000' })) }] })) })
  executor.addFixture({ command: '/usr/sbin/blkid', args: ['-p', '/dev/sds1'], result: cacheDiskPresent(world)
    ? ok(`/dev/sds1: UUID="${CACHE_PV_UUID}" VERSION="LVM2 001" TYPE="LVM2_member" USAGE="raid" PART_ENTRY_NAME="tank-cache1"\n`)
    : { stdout: '', stderr: '', exitCode: 2 } })
  executor.addFixture({ command: '/usr/sbin/dmsetup', args: dmsetupStatusArgs(DM_NAME), result: ok(DM_STATUS[world]) })
  executor.addFixture({ command: '/usr/bin/findmnt', args: [...AHR_FINDMNT_ARGS], result: ok(JSON.stringify({
    filesystems: [{ target: MOUNTPOINT, source: `/dev/mapper/${DM_NAME}`, fstype: 'btrfs', options: world === 'readonly' ? RO_OPTIONS : RW_OPTIONS }],
  })) })
  executor.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', MOUNTPOINT], result: ok(BTRFS_USAGE) })
  executor.addFixture({ command: '/usr/sbin/zpool', args: ['status', '-jv'], result: { stdout: '', stderr: '', exitCode: 1 } })
  executor.addFixture({ command: '/usr/bin/perl', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/lvconvert', result: opts.lvconvertFails
    ? { stdout: '', stderr: '  Failed to uncache tank/tank-vol.', exitCode: 5 }
    : ok('') })
  executor.addFixture({ command: '/usr/sbin/vgreduce', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/lvremove', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/pvremove', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/wipefs', result: ok('') })
  executor.addFixture({ command: '/usr/sbin/sgdisk', result: ok('') })
  executor.addFixture({ command: '/usr/bin/udevadm', result: ok('') })
  return executor
}

async function waitForJob(jobQueue: JobQueue, id: string): Promise<Job> {
  for (let i = 0; i < 400; i++) {
    const job = jobQueue.get(id)
    if (job && (job.status === 'completed' || job.status === 'failed'))
      return job
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`job ${id} did not finish`)
}

describe('AHR cache removal event (ahrcache.1 slice 2)', () => {
  let dir: string
  let executor: MockExecutor
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>

  async function build(world: World, opts: { lvconvertFails?: boolean } = {}) {
    executor = buildExecutor(world, opts)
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
    await server.ready()
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cache-event-'))
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  })

  /** Post one removal event, as the shipped hook posts it. */
  async function postEvent(body: unknown = { event: 'device-removed', slice: 'tank-cache1', kernel: 'sdd1' }, headers = IDENTITY_HEADERS) {
    return server.inject({ method: 'POST', url: '/v1/ahr/tank/cache/event', headers, payload: body })
  }

  // ---- authentication ------------------------------------------------------

  it('401s without identity headers — the socket proves root, the headers name the rung', async () => {
    await build('failed')
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/tank/cache/event', payload: { event: 'device-removed' } })
    assert.equal(res.statusCode, 401)
    assert.equal(res.json().error.code, 'UNAUTHORIZED')
    // NOTHING ran: an unauthenticated caller must not even cost a pool read.
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/lvconvert').length, 0)
  })

  it('400s on a body that is not a removal report', async () => {
    await build('failed')
    const res = await postEvent({ event: 'device-added' })
    assert.equal(res.statusCode, 400)
    assert.equal(res.json().error.code, 'VALIDATION_ERROR')
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/lvconvert').length, 0)
  })

  it('404s for a pool this node does not have', async () => {
    await build('failed')
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/nosuch/cache/event', headers: IDENTITY_HEADERS, payload: { event: 'device-removed' } })
    assert.equal(res.statusCode, 404)
  })

  // ---- idempotency ---------------------------------------------------------

  it('is a no-op on a pool with no cache — a replayed event costs nothing', async () => {
    await build('absent')
    const res = await postEvent()
    assert.equal(res.statusCode, 200)
    const data = res.json().data
    assert.equal(data.recovered, false)
    assert.equal(data.cacheState, 'absent')
    assert.match(data.detail, /nothing to recover/)
    // udev re-runs rules and one disk can raise several removal events.
    // Neither may cost the pool a second `lvconvert --uncache`.
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/lvconvert').length, 0)
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/vgreduce').length, 0)
  })

  it('the SECOND event, after the recovery, is the same no-op', async () => {
    // Pass 1: the failure, repaired.
    await build('failed')
    const first = await postEvent()
    assert.equal(first.statusCode, 202)
    const firstJob = await waitForJob(jobQueue, first.json().job.id)
    assert.equal(firstJob.status, 'completed', JSON.stringify(firstJob.error))
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/lvconvert').length, 1)
    await server.close()

    // Pass 2: the node as the repair left it — the LV is no longer a cache
    // target, dm reports a plain linear volume, the ghost PV is gone. udev
    // re-runs rules and one disk can raise several removal events, so this is
    // the ordinary case, not an edge one.
    await build('absent')
    const second = await postEvent()
    assert.equal(second.statusCode, 200)
    assert.equal(second.json().data.recovered, false)
    assert.equal(second.json().data.cacheState, 'absent')
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/lvconvert').length, 0)
    assert.equal(executor.calls.filter(c => c.command === '/usr/bin/perl').length, 0, 'a no-op event notifies nobody')
  })

  // ---- the recovery itself -------------------------------------------------

  it('runs uncache then the guarded --removemissing, in that order', async () => {
    await build('failed')
    const res = await postEvent()
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))

    const lvm = executor.calls.filter(c => c.command === '/usr/sbin/lvconvert' || c.command === '/usr/sbin/vgreduce')
    assert.deepEqual(lvm, [
      // No `--force`, and no unmount first: `--uncache` is live with the device
      // absent, and writethrough guarantees there is nothing to flush (GT-20).
      { command: '/usr/sbin/lvconvert', args: ['--config', 'devices/allow_mixed_block_sizes=1', '-y', '--uncache', 'tank/tank-vol'] },
      { command: '/usr/sbin/vgreduce', args: ['--config', 'devices/allow_mixed_block_sizes=1', '--removemissing', 'tank'] },
    ])
  })

  it('LEAVES the slice alone — the disk keeps its mark for the UI to reclaim', async () => {
    await build('failed')
    const res = await postEvent()
    await waitForJob(jobQueue, res.json().job.id)
    // The recovery is deliberately narrower than Detach: a device that comes
    // back carries its `<pool>-cache<n>` slice, and that slice is what keeps
    // the disk attributed to its pool instead of reading as a foreign disk.
    // Deleting a partition is a destructive step, and no machine takes it here.
    for (const cmd of ['/usr/sbin/sgdisk', '/usr/sbin/wipefs', '/usr/sbin/pvremove'])
      assert.equal(executor.calls.filter(c => c.command === cmd).length, 0, cmd)
  })

  it('REFUSES to touch a VG whose every PV is `[unknown]` — nothing proves it is the pool\'s (cr.22)', async () => {
    await build('bandsdown')
    const res = await postEvent()
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'failed')
    // This one-band pool's band PV AND cache PV both read `[unknown]`: the VG
    // shows no device of the pool's at all, which is exactly what a FOREIGN VG
    // with dead devices looks like beside a same-named array (code review H6,
    // cr.22). The unattended rung refuses before the uncache. (Real LVM lists a
    // VG only through a PV it can read, so on a node this VG would not be
    // listed; the multi-band shape, where `--removemissing` itself is held
    // back by the band guard, is covered in services/ahr-cache.test.ts.)
    assert.match(job.error!.message, /volume group 'tank' has no physical volume that is this pool's own array or cache slice/)
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/vgreduce').length, 0)
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/lvconvert').length, 0)
  })

  it('announces the failed auto-recovery with the boot rung\'s error notification', async () => {
    // This rung runs with nobody at a keyboard — a silent failure leaves the
    // pool serving I/O errors with no trace outside the job list. Parallel
    // construction with ahr-boot-scan: same severity, same title, same body.
    await build('bandsdown')
    const res = await postEvent()
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'failed')
    const perlCalls = executor.calls.filter(c => c.command === '/usr/bin/perl')
    // EXACTLY one: the recovery's own success notification never ran (the job
    // failed before it), so the failure announcement is the only one.
    assert.equal(perlCalls.length, 1)
    const [, , severity, title, body] = perlCalls[0]!.args
    assert.equal(severity, 'error')
    assert.equal(title, 'AHR read cache recovery FAILED: tank')
    // NOT "whose device is missing": with a band PV also `[unknown]` nothing
    // proves which nameless PV is the cache's, so the body says what IS known —
    // dm reported the cache failed (ahrcache.1 review).
    assert.match(body, /Pool 'tank' has a read cache that has failed/)
    // The reason, verbatim from the gate that refused the recovery (cr.22).
    assert.match(body, /volume group 'tank' has no physical volume that is this pool's own array or cache slice/)
  })

  it('ahr.ro: mdadm.conf unreadable — the recovery is refused, nothing runs, and the operator is told once', async () => {
    await build('failed')
    const confDir = join(dir, 'conf-as-dir')
    await mkdir(confDir)
    process.env.ANAS_MDADM_CONF = confDir
    try {
      const res = await postEvent()
      assert.equal(res.statusCode, 503, res.body)
      assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/lvconvert' || c.command === '/usr/sbin/vgreduce').length, 0)
      const told = executor.calls.filter(c => c.command === '/usr/bin/perl')
      assert.equal(told.length, 1, 'one notification')
      assert.equal(told[0].args[2], 'warning')
      assert.equal(told[0].args[3], 'AHR read cache not checked: tank')
      assert.equal(told[0].args[4], `A read cache device of 'tank' was reported removed, and mdadm.conf cannot be read (${confDir}: EISDIR), so ANAS did not check whether that cache has failed; the automatic recovery of a failed or missing cache device did not run. If 'tank' is an AHR pool whose cache device has failed, every read on the pool returns an I/O error until the cache is removed. Make the file readable, then check the pool in the Hybrid RAID view and Detach the cache there if it reads failed.`)
    }
    finally {
      delete process.env.ANAS_MDADM_CONF
    }
  })

  it('refuses while a cache job is already in flight on the pool', async () => {
    await build('failed')
    let release = (): void => {}
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    jobQueue.submit('ahr.cache.detach', { user: 'root@pam', uid: 0, params: { pool: 'tank' } }, async () => {
      await blocked
      return {}
    })
    const res = await postEvent()
    assert.equal(res.statusCode, 409)
    assert.match(res.json().error.message, /already in flight on AHR pool 'tank'/)
    release()
  })

  it('refuses while an expansion intent exists — the rung comes round again on its own', async () => {
    // The same gate attach and detach apply: the VG's shape is in flight and
    // the recovery's `vgreduce --removemissing` must not run under it.
    await writeIntent('tank', {
      id: randomUUID(),
      trigger: 'add-disk',
      approvedDisks: [X, Y],
      before: { rawBytes: 2 * GIB, usableBytes: 2 * GIB, usedBytes: 0, freeBytes: 2 * GIB, redundancyOverheadBytes: 0, unprotectedWastedBytes: 0, pendingBytes: 0 },
      after: { rawBytes: 3 * GIB, usableBytes: 3 * GIB, usedBytes: 0, freeBytes: 3 * GIB, redundancyOverheadBytes: 0, unprotectedWastedBytes: 0, pendingBytes: 0 },
      state: 'running',
    }, { dir })
    await build('failed')
    const res = await postEvent()
    assert.equal(res.statusCode, 409)
    assert.match(res.json().error.message, /expansion intent/)
    // And it runs NOTHING: the recovery is skipped, not queued — udev
    // re-raises the event and the boot rung re-runs it at the next start.
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/lvconvert').length, 0)
    assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/vgreduce').length, 0)
    assert.equal(executor.calls.filter(c => c.command === '/usr/bin/perl').length, 0)
  })

  // ---- what the operator is told -------------------------------------------

  it('notifies with the device named and the no-data-lost fact', async () => {
    await build('failed')
    const res = await postEvent()
    await waitForJob(jobQueue, res.json().job.id)
    const perl = executor.calls.find(c => c.command === '/usr/bin/perl')
    assert.ok(perl, 'a notification was emitted')
    const [, , severity, title, body] = perl!.args
    assert.equal(severity, 'warning')
    assert.equal(title, 'AHR read cache failed: tank')
    // The disk is GONE, so its by-id cannot be recovered — the slice label udev
    // reported is the honest name for it.
    assert.match(body, /Cache device tank-cache1 failed on pool 'tank'/)
    assert.match(body, /reads are restored uncached and no data was lost/)
    // Read-WRITE in this world: the pool never took a write during the window,
    // so the Remount sentence must NOT appear (it would send the operator to
    // break every open handle for nothing).
    assert.ok(!body.includes('READ-ONLY'), body)
    assert.ok(!body.includes('Remount'), body)
  })

  it('adds the writes-are-stopped sentence when btrfs went read-only', async () => {
    await build('readonly')
    const res = await postEvent()
    await waitForJob(jobQueue, res.json().job.id)
    const body = executor.calls.find(c => c.command === '/usr/bin/perl')!.args[4]
    // GT-20: `--uncache` restores reads in the same second but cannot undo
    // btrfs's forced-readonly flag, and `remount,rw` is refused after an error.
    assert.match(body, /forced READ-ONLY/)
    assert.match(body, /writes are stopped until the pool is remounted/)
    assert.match(body, /breaks open share handles/)
  })

  it('reads the read-only flag from the mount table, after the uncache', async () => {
    await build('readonly')
    const res = await postEvent()
    await waitForJob(jobQueue, res.json().job.id)
    // btrfs flips read-only on the first WRITE after the cache dies, which can
    // land between the request and the repair — so the flag is re-read rather
    // than taken from the pool record the route loaded.
    const findmntCalls = executor.calls.filter(c => c.command === '/usr/bin/findmnt').length
    const uncacheAt = executor.calls.findIndex(c => c.command === '/usr/sbin/lvconvert')
    const lastFindmnt = executor.calls.map(c => c.command).lastIndexOf('/usr/bin/findmnt')
    assert.ok(findmntCalls >= 2, 'the mount table is read again for the verdict')
    assert.ok(lastFindmnt > uncacheAt, 'the read-only verdict is taken AFTER the uncache')
  })
})

describe('the udev rung — the IDLE pull (ahrcache.1 review)', () => {
  // dm-cache enters Fail only after an I/O on the cache device fails. A pull
  // on an idle pool therefore arrives while `dmsetup status` still prints
  // healthy counters; nothing re-raises the event, and the pool returns EIO
  // from its first read. GT-19 measured the removal under a running read
  // load only — the stunt-node evaluation covers this shape live.
  let dir: string
  let executor: MockExecutor
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>

  async function build(world: World, opts: { lvconvertFails?: boolean } = {}) {
    executor = buildExecutor(world, opts)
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
    await server.ready()
  }

  async function postEvent() {
    return server.inject({ method: 'POST', url: '/v1/ahr/tank/cache/event', headers: IDENTITY_HEADERS, payload: { event: 'device-removed', slice: 'tank-cache1', kernel: 'sds1' } })
  }

  const lvconverts = () => executor.calls.filter(c => c.command === '/usr/sbin/lvconvert')

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cache-event-idle-'))
  })
  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('dm still HEALTHY, cache PV `[unknown]`: the missing device is the evidence — recovery runs', async () => {
    await build('idlepull')
    const res = await postEvent()
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(
      executor.calls.filter(c => c.command === '/usr/sbin/lvconvert' || c.command === '/usr/sbin/vgreduce').map(c => c.args.slice(-2)),
      [['--uncache', 'tank/tank-vol'], ['--removemissing', 'tank']],
    )
  })

  // cr3 review2 3 (the coordinator's ruling — the unattended rungs act only
  // on what ANAS made): was "the sweep is the evidence", a 202 and an uncache.
  // A NAMED PV whose device is gone cannot be read for its label, so it cannot
  // be proven the cache — it could be an operator's own PV, and the recovery
  // runs `vgreduce --removemissing`. A logged 200 no-op; LVM reports the gone
  // device as [unknown] (ground truth, LVM 2.03.31), which IS the evidence.
  it('dm HEALTHY and LVM still NAMES a gone PV: its label cannot be read, so nothing runs unattended — a 200 saying so', async () => {
    await build('lvmstale')
    const res = await postEvent()
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().data.recovered, false)
    assert.match(res.json().data.detail, /could not be read \(\/dev\/sds1 is gone/)
    assert.equal(lvconverts().length, 0)
    assert.ok(executor.calls.some(c => c.command === '/usr/sbin/blkid' && c.args.join(' ') === '-p /dev/sds1'))
  })

  it('a spurious event over a HEALTHY cache whose slice is still there is a 200 no-op', async () => {
    await build('healthy')
    const res = await postEvent()
    assert.equal(res.statusCode, 200)
    assert.equal(res.json().data.recovered, false)
    assert.equal(res.json().data.cacheState, 'healthy')
    assert.equal(lvconverts().length, 0)
    assert.equal(executor.calls.filter(c => c.command === '/usr/bin/perl').length, 0)
  })

  it('an unreadable cache-identity read is no evidence: a 200, nothing run (cr3: was the label sweep)', async () => {
    await build('sweepfail')
    const res = await postEvent()
    assert.equal(res.statusCode, 200)
    assert.equal(res.json().data.recovered, false)
    assert.equal(lvconverts().length, 0)
  })

  // cr3 (core review, the cache-event door): ANY disk with a `<pool>-cache<n>`
  // label going away fires the event. A `failed` cache state that rests only
  // on a dmsetup status that could not be READ (the GT-23 asymmetry) is no
  // evidence: the event re-asks dm and acts only on its failure word, or on
  // the sweep finding the cache slice gone.
  it('cr3: an UNREADABLE dmsetup over a cache whose slice is still there is a 200 no-op — never an uncache', async () => {
    await build('healthy')
    executor.prependFixture({ command: '/usr/sbin/dmsetup', args: dmsetupStatusArgs(DM_NAME), result: { stdout: '', stderr: 'Command failed.', exitCode: 1 } })
    const res = await postEvent()
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().data.recovered, false)
    assert.equal(lvconverts().length, 0)
  })

  it('cr3: an unreadable dmsetup with the cache device GONE ([unknown]) still recovers — its absence is the evidence', async () => {
    await build('idlepull')
    executor.prependFixture({ command: '/usr/sbin/dmsetup', args: dmsetupStatusArgs(DM_NAME), result: { stdout: '', stderr: 'Command failed.', exitCode: 1 } })
    const res = await postEvent()
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.equal(lvconverts().length, 1)
  })

  // ---- the cache status itself could not be read (`unknown`, cr4 D-28) ------
  // An `unknown` status is exactly when the device's identity is the only
  // evidence left: every other read named the cache PV. Recovery acts only on
  // the identity probe's own `missing` verdict, never on the unknown status.
  it('cache status unknown + the device probes as ANOTHER PV: the identity probe recovers', async () => {
    await build('healthy')
    // `dmsetup status` does not answer: the pool's cache state is `unknown`,
    // the cache PV is still named.
    executor.prependFixture({ command: '/usr/sbin/dmsetup', args: dmsetupStatusArgs(DM_NAME), result: { stdout: '', stderr: 'Command failed.', exitCode: 1 } })
    // The named device now carries another PV's UUID: the cache device is gone.
    executor.prependFixture({ command: '/usr/sbin/blkid', args: ['-p', '/dev/sds1'], result: ok('/dev/sds1: UUID="Other0-0000-0000-0000-0000-0000-000000" VERSION="LVM2 001" TYPE="LVM2_member" USAGE="raid" PART_ENTRY_NAME="tank-cache1"\n') })
    const res = await postEvent()
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.equal(lvconverts().length, 1)
  })

  it('cache status unknown + the device still probes as itself: nothing runs', async () => {
    await build('healthy')
    executor.prependFixture({ command: '/usr/sbin/dmsetup', args: dmsetupStatusArgs(DM_NAME), result: { stdout: '', stderr: 'Command failed.', exitCode: 1 } })
    const res = await postEvent()
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().data.recovered, false)
    assert.equal(res.json().data.cacheState, 'unknown')
    assert.equal(lvconverts().length, 0)
    // The probe WAS asked (it is the only evidence left), and its `present`
    // verdict is what stopped the recovery.
    assert.ok(executor.calls.some(c => c.command === '/usr/sbin/blkid' && c.args.join(' ') === '-p /dev/sds1'))
  })

  it('cache status unknown + the device identity could not be read either: nothing runs', async () => {
    await build('lvmstale')
    // 'lvmstale' names the cache PV while no disk carries the slice, so
    // `blkid -p /dev/sds1` cannot answer. Nothing proves the device gone.
    executor.prependFixture({ command: '/usr/sbin/dmsetup', args: dmsetupStatusArgs(DM_NAME), result: { stdout: '', stderr: 'Command failed.', exitCode: 1 } })
    const res = await postEvent()
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().data.recovered, false)
    assert.equal(res.json().data.cacheState, 'unknown')
    assert.match(res.json().data.detail, /could not be read/)
    assert.equal(lvconverts().length, 0)
  })

  it('cr3: a STALE `tank-cache1` slice on another disk never hides the loss of the live cache device', async () => {
    // cr3 review2 3: the live device's loss in LVM's own shape ([unknown]).
    await build('idlepull')
    // An earlier cache disk (detach keeps its slice) is still attached as sdz
    // and carries the same GPT label: the label sweep found it and answered
    // "the cache is here". The identity probe asks the live PV's device.
    const tree = JSON.parse(ahrLsblkJson('idlepull')) as { blockdevices: object[] }
    tree.blockdevices.push({ name: 'sdz', type: 'disk', size: 2 * GIB, fstype: null, mountpoint: null, partlabel: null, children: [
      { name: 'sdz1', type: 'part', size: GIB, fstype: 'LVM2_member', mountpoint: null, partlabel: 'tank-cache1' },
    ] })
    executor.prependFixture({ command: '/usr/bin/lsblk', args: [...AHR_CACHE_LSBLK_ARGS], result: ok(JSON.stringify(tree)) })
    executor.prependFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok(`${byIdListing('idlepull')}lrwxrwxrwx 1 root root 9 Sep 24 20:00 ata-STALE_SSD -> ../../sdz\n`) })
    const res = await postEvent()
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.equal(lvconverts().length, 1)
  })

  it('cr3: a cache PV whose name now probes as ANOTHER PV on a slice labelled for this pool\'s cache is gone', async () => {
    await build('healthy')
    executor.prependFixture({ command: '/usr/sbin/blkid', args: ['-p', '/dev/sds1'], result: ok('/dev/sds1: UUID="Other0-0000-0000-0000-0000-0000-000000" TYPE="LVM2_member" PART_ENTRY_NAME="tank-cache1"\n') })
    const res = await postEvent()
    assert.equal(res.statusCode, 202, res.body)
  })

  // cr3 review2 3 (the coordinator's ruling, pinned): an operator's own PV in
  // the pool's VG whose device vanished reads [unknown] beside the healthy
  // cache. The recovery's `vgreduce --removemissing` would drop the
  // operator's PV record with nobody present: no argv at all.
  it('cr3 review2 3: an OPERATOR\'s extra PV in the VG whose device vanished — no argv', async () => {
    await build('healthy')
    const rows = [
      { pv_name: '/dev/md127', vg_name: 'tank', pv_size: String(LV_SIZE), pv_free: '0', dev_size: String(LV_SIZE + 2 * MIB), pv_uuid: 'MdPv00-0000-0000-0000-0000-0000-000000' },
      { pv_name: '/dev/sds1', vg_name: 'tank', pv_size: String(CACHE_PV_SIZE), pv_free: '0', dev_size: String(CACHE_PV_SIZE + 3 * MIB), pv_uuid: CACHE_PV_UUID },
      { pv_name: '[unknown]', vg_name: 'tank', pv_size: String(GIB), pv_free: String(GIB), dev_size: '0', pv_uuid: 'OpPv00-0000-0000-0000-0000-0000-000000' },
    ]
    executor.prependFixture({ command: '/usr/sbin/pvs', args: [...PVS_ARGS], result: ok(JSON.stringify({ report: [{ pv: rows }] })) })
    executor.prependFixture({ command: '/usr/sbin/pvs', args: [...CACHE_PV_IDENTITY_ARGS], result: ok(JSON.stringify({ report: [{ pv: rows.map(r => ({ pv_name: r.pv_name, vg_name: r.vg_name, pv_uuid: r.pv_uuid })) }] })) })
    const res = await postEvent()
    if (res.statusCode === 202)
      await waitForJob(jobQueue, res.json().job.id)
    assert.equal(res.statusCode, 200, res.body)
    for (const never of ['/usr/sbin/lvconvert', '/usr/sbin/vgreduce'])
      assert.ok(!executor.calls.some(c => c.command === never), `${never} must not run`)
  })

  // cr3 review defect 1 (probe `cache-event-probe.test.ts`): a BAND's PV
  // reading [unknown] was counted as the missing cache; with the cache SSD
  // present and healthy a stale-slice event ran an unattended uncache.
  it('cr3 review 1: a two-band pool with band 2 [unknown] and the cache present — no uncache', async () => {
    await build('healthy')
    const MDSTAT2 = `Personalities : [raid1]\nmd127 : active raid1 sdr1[1] sdq1[0]\n      2096128 blocks super 1.2 [2/2] [UU]\n\nmd126 : active raid1 sdr2[1] sdq2[0]\n      2096128 blocks super 1.2 [2/2] [UU]\n\nunused devices: <none>\n`
    const pvRows = [
      { pv_name: '/dev/md127', vg_name: 'tank', pv_size: String(LV_SIZE), pv_free: '0', dev_size: String(LV_SIZE + 2 * MIB), pv_uuid: 'MdPv00-0000-0000-0000-0000-0000-000000' },
      { pv_name: '[unknown]', vg_name: 'tank', pv_size: String(LV_SIZE), pv_free: '0', dev_size: '0', pv_uuid: 'MdPv11-1111-1111-1111-1111-1111-111111' },
      { pv_name: '/dev/sds1', vg_name: 'tank', pv_size: String(CACHE_PV_SIZE), pv_free: '0', dev_size: String(CACHE_PV_SIZE + 3 * MIB), pv_uuid: CACHE_PV_UUID },
    ]
    executor.prependFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: ok(MDSTAT2) })
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md126'], result: ok(MD_EXPORT.replace('tank-r1', 'tank-r2').replace('MD_UUID=aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa', 'MD_UUID=bbbbbbbb:bbbbbbbb:bbbbbbbb:bbbbbbbb')) })
    executor.prependFixture({ command: '/usr/sbin/pvs', args: [...PVS_ARGS], result: ok(JSON.stringify({ report: [{ pv: pvRows }] })) })
    executor.prependFixture({ command: '/usr/sbin/pvs', args: [...CACHE_PV_IDENTITY_ARGS], result: ok(JSON.stringify({ report: [{ pv: pvRows.map(r => ({ pv_name: r.pv_name, vg_name: r.vg_name, pv_uuid: r.pv_uuid })) }] })) })
    // Both bands pinned, as ANAS pins every array it builds — band 2 is the
    // pool's own even though its PV reads [unknown].
    const conf = join(dir, 'mdadm.conf')
    await writeFile(conf, 'ARRAY /dev/md/tank-r1 metadata=1.2 UUID=aaaaaaaa:aaaaaaaa:aaaaaaaa:aaaaaaaa\nARRAY /dev/md/tank-r2 metadata=1.2 UUID=bbbbbbbb:bbbbbbbb:bbbbbbbb:bbbbbbbb\n')
    process.env.ANAS_MDADM_CONF = conf
    try {
      const res = await postEvent()
      if (res.statusCode === 202)
        await waitForJob(jobQueue, res.json().job.id)
      assert.equal(res.statusCode, 200, res.body)
      assert.equal(lvconverts().length, 0)
    }
    finally {
      delete process.env.ANAS_MDADM_CONF
    }
  })

  // cr3 review defect 2: a blkid that COULD NOT SEE (the captured exit 2 +
  // `Permission denied` line, exit 8) or that timed out read as "missing".
  for (const [label, fixture] of [
    ['exit 2 with Permission denied (captured shape)', { result: { stdout: '', stderr: 'blkid: error: /dev/sds1: Permission denied\n', exitCode: 2 } }],
    ['exit 8 (ambivalent)', { result: { stdout: '', stderr: '', exitCode: 8 } }],
    ['a timeout', { timesOut: {} }],
  ] as const) {
    it(`cr3 review 2: a present cache whose blkid probe gives ${label} — a 200 no-op, never an uncache or a 500`, async () => {
      await build('healthy')
      executor.prependFixture({ command: '/usr/sbin/blkid', args: ['-p', '/dev/sds1'], ...fixture })
      const res = await postEvent()
      assert.equal(res.statusCode, 200, res.body)
      assert.equal(lvconverts().length, 0)
    })
  }

  it('cr3 review 2: a pvs identity read that times out — a 200 no-op', async () => {
    await build('healthy')
    executor.prependFixture({ command: '/usr/sbin/pvs', args: [...CACHE_PV_IDENTITY_ARGS], timesOut: {} })
    const res = await postEvent()
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(lvconverts().length, 0)
  })

  it('a FAILED recovery after an idle pull names the device as missing — the evidence said so', async () => {
    await build('idlepull', { lvconvertFails: true })
    const res = await postEvent()
    const job = await waitForJob(jobQueue, res.json().job.id)
    assert.equal(job.status, 'failed')
    const perl = executor.calls.filter(c => c.command === '/usr/bin/perl')
    assert.equal(perl.length, 1)
    assert.equal(perl[0]!.args[2], 'error')
    assert.match(perl[0]!.args[4], /Pool 'tank' has a read cache whose device is missing/)
    assert.match(perl[0]!.args[4], /Failed to uncache tank\/tank-vol\./)
  })
})

describe('read-only detection over the real mount-options string', () => {
  it('reads `ro` as read-only and `rw` as not, on a btrfs subvol mount', () => {
    // The captured shape, from /proc/mounts (field 4) — identical to what
    // `findmnt --json` returns as `options`:
    //   /dev/mapper/gtcache-gtcache--vol /mnt/anas-ahr/gtcache btrfs \
    //     ro,relatime,space_cache=v2,subvolid=256,subvol=/@data 0 0
    assert.equal(optionsReadOnly(RO_OPTIONS), true)
    assert.equal(optionsReadOnly(RW_OPTIONS), false)
  })

  it('is not fooled by an option that merely CONTAINS `ro`', () => {
    // `errors=remount-ro` is the ext-family default and appears on plenty of
    // read-WRITE mounts; a substring test would call every one of them broken.
    assert.equal(optionsReadOnly('rw,relatime,errors=remount-ro'), false)
    assert.equal(optionsReadOnly('rw,nosuid,nodev,prjquota'), false)
  })
})

describe('the cache-slice label the udev hook hands back', () => {
  it('resolves a cache slice to its pool', () => {
    assert.equal(poolOfCacheLabel('gtcache-cache1'), 'gtcache')
    assert.equal(poolOfCacheLabel('tank-cache12'), 'tank')
    // A pool name may contain a dash of its own; the TAIL is what decides.
    assert.equal(poolOfCacheLabel('my-pool-cache2'), 'my-pool')
  })

  it('resolves a BAND member slice to nothing — md owns those', () => {
    for (const label of ['tank-d1-b1', 'tank-d12-b3', 'tank-cache', 'tank-cacheX', 'cache1', ''])
      assert.equal(poolOfCacheLabel(label), null, label)
  })
})

describe('the recovery notification body (one home, three surfaces)', () => {
  it('names the disk by its by-id when the daemon still knows it', () => {
    const { title, body } = cacheRecoveryNotification({ pool: 'tank', device: 'ata-SSD_1', readOnly: false, reason: 'failed' })
    assert.equal(title, 'AHR read cache failed: tank')
    assert.match(body, /^Cache device ata-SSD_1 failed on pool 'tank'\./)
  })

  it('says "The cache device" rather than inventing an id it does not have', () => {
    const { body } = cacheRecoveryNotification({ pool: 'tank', device: null, readOnly: false, reason: 'failed' })
    assert.match(body, /^The cache device failed on pool 'tank'\./)
  })

  it('has its own wording for the boot rung — missing, not failed', () => {
    const { title, body } = cacheRecoveryNotification({ pool: 'tank', device: null, readOnly: false, reason: 'missing' })
    assert.equal(title, 'AHR read cache missing: tank')
    assert.match(body, /was missing when pool 'tank' was activated/)
  })

  it('cr3: a read-only flag that could not be read is SAID, never left out as "writable"', () => {
    const { body } = cacheRecoveryNotification({ pool: 'tank', device: null, readOnly: null, reason: 'failed' })
    assert.match(body, /Whether the I\/O error forced the filesystem READ-ONLY could not be read/)
    assert.ok(!body.includes('writes are stopped'))
  })
})
