import type { Job } from '@anas/shared'
import type { ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import Fastify from 'fastify'
import { MockExecutor } from '../../executor/mock.js'
import { materializeConfigfsManifest } from '../../fixtures/configfs-manifest.js'
import { JobQueue } from '../../jobs/queue.js'
import { LVS_ARGS, PVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { mdadmDetailExportArgs, mdadmExamineArgs, mdadmExamineExportArgs } from '../../parsers/mdadm-detail.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { ConfirmStore } from '../../safety/confirm.js'
import { writeIntent } from '../../services/ahr-intent.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS } from '../../services/ahr-topology.js'
import { DiskIdentityCache } from '../../services/disk-identity-cache.js'
import { UDEVADM, udevSettleArgs } from '../../services/udev-settle.js'
import { ahrMutationRoutes } from '../ahr-mutate.js'
import { jobRoutes } from '../jobs.js'
import { answerLinkProbes } from './link-probes.js'
import { settleJobs } from './settle-jobs.js'

/**
 * `POST /v1/ahr/:name/online` — the door (story cr5.on (c2a), ruling R2). The
 * act is proven in `services/__tests__/ahr-online.test.ts`; this file proves
 * the DOOR: the plan's refusals and their statuses, an already-online pool,
 * the 404, and the 202 + job result on a pool WITH a row and on a pool only
 * mdadm.conf pins (no row). The synthetic two-band pool `gtonline` and its
 * captures are the service suite's.
 */

const UUID_R1 = 'ecb89235:d80cb00c:cbafbee6:23e0aeba'
const UUID_R2 = '596b55ba:985b6124:24a87fad:a40a78cb'
const LV_PATH = '/dev/gtonline/gtonline-vol'

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

function ok(stdout: string): ExecResult {
  return { stdout, stderr: '', exitCode: 0 }
}

function fail(stderr: string, exitCode = 1): ExecResult {
  return { stdout: '', stderr, exitCode }
}

// ---- mdstat blocks (t/cr5/captures, copied from the service suite) ---------

/** n1, section "wait idle": both bands up and clean. */
const MDSTAT_ACTIVE = `md126 : active raid1 sdd2[1] sde2[0]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk
md127 : active raid5 sdd1[4] sde1[2] sdc1[1] sdb1[0]
      6274560 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/4] [UUUU]
      bitmap: 0/1 pages [0KB], 65536KB chunk
`

/** n1, section "N3b stop both": nothing of the pool is in /proc/mdstat (G4). */
const MDSTAT_NONE = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
unused devices: <none>
`

/** n5, section "R2b fresh ... 2 of 4": r1 assembled from 2 of its 4 members; r2 active. */
const MDSTAT_N5_R2B = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk

md127 : inactive sde1[2](S) sdd1[4](S)
      4184064 blocks super 1.2

unused devices: <none>
`

/** n5, section "R1 one band short (HOT7 gone), the other whole" — r1 assembled, not started, all members spares. */
const MDSTAT_N5_R1 = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk

md127 : inactive sdc1[1](S) sdd1[4](S) sde1[2](S)
      6276079 blocks super 1.2

unused devices: <none>
`

/** The same inactive r1, every one of its FOUR configured members present and a spare. */
const MDSTAT_N5_R1_ALL_FOUR = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk

md127 : inactive sdb1[0](S) sdc1[1](S) sdd1[4](S) sde1[2](S)
      6276079 blocks super 1.2

unused devices: <none>
`

/** n5 R1's r1 line ALONE (a cut of that captured block): r1 inactive on 3 spares, r2 absent. */
const MDSTAT_R1_ONLY = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md127 : inactive sdc1[1](S) sdd1[4](S) sde1[2](S)
      6276079 blocks super 1.2

unused devices: <none>
`

/** cr5.on G1: a raid5 of 4 with a hot spare, md listing FIVE devices (four data, one spare). */
const MDSTAT_FIVE = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk

md127 : inactive sdb1[0](S) sdc1[1](S) sdd1[4](S) sde1[2](S) sdf1[5](S)
      6276079 blocks super 1.2

unused devices: <none>
`

const EXPORT_R1_ACTIVE = `MD_LEVEL=raid5
MD_DEVICES=4
MD_METADATA=1.2
MD_UUID=${UUID_R1}
MD_DEVNAME=gtonline-r1
MD_NAME=anas-pve:gtonline-r1
MD_DEVICE_dev_sdb1_ROLE=0
MD_DEVICE_dev_sdb1_DEV=/dev/sdb1
MD_DEVICE_dev_sdc1_ROLE=1
MD_DEVICE_dev_sdc1_DEV=/dev/sdc1
MD_DEVICE_dev_sde1_ROLE=2
MD_DEVICE_dev_sde1_DEV=/dev/sde1
MD_DEVICE_dev_sdd1_ROLE=4
MD_DEVICE_dev_sdd1_DEV=/dev/sdd1
`

const EXPORT_R2_ACTIVE = `MD_LEVEL=raid1
MD_DEVICES=2
MD_METADATA=1.2
MD_UUID=${UUID_R2}
MD_DEVNAME=gtonline-r2
MD_NAME=anas-pve:gtonline-r2
MD_DEVICE_dev_sdd2_ROLE=1
MD_DEVICE_dev_sdd2_DEV=/dev/sdd2
MD_DEVICE_dev_sde2_ROLE=0
MD_DEVICE_dev_sde2_DEV=/dev/sde2
`

const EXPORT_R1_INACTIVE_2 = `MD_DEVICES=2
MD_METADATA=1.2
MD_UUID=${UUID_R1}
MD_DEVNAME=gtonline-r1
MD_NAME=anas-pve:gtonline-r1
MD_DEVICE_dev_sde1_ROLE=spare
MD_DEVICE_dev_sde1_DEV=/dev/sde1
MD_DEVICE_dev_sdd1_ROLE=spare
MD_DEVICE_dev_sdd1_DEV=/dev/sdd1
`

/** n5 R1, section "dashboard": r1 assembled from 3 drives, not started, no MD_LEVEL (G11). */
const EXPORT_R1_INACTIVE_3 = `MD_DEVICES=3
MD_METADATA=1.2
MD_UUID=${UUID_R1}
MD_DEVNAME=gtonline-r1
MD_NAME=anas-pve:gtonline-r1
MD_DEVICE_dev_sde1_ROLE=spare
MD_DEVICE_dev_sde1_DEV=/dev/sde1
MD_DEVICE_dev_sdd1_ROLE=spare
MD_DEVICE_dev_sdd1_DEV=/dev/sdd1
MD_DEVICE_dev_sdc1_ROLE=spare
MD_DEVICE_dev_sdc1_DEV=/dev/sdc1
`

function examineOf(name: string, uuid: string, level: string | null, devices: number | null, events = 29): string {
  return [
    level === null ? null : `MD_LEVEL=${level}`,
    devices === null ? null : `MD_DEVICES=${devices}`,
    `MD_NAME=${name}`,
    'MD_ARRAY_SIZE=6.43GB',
    `MD_UUID=${uuid}`,
    'MD_UPDATE_TIME=1796950831',
    'MD_DEV_UUID=a72ff432:a955d5a6:c97f5587:2de2134b',
    `MD_EVENTS=${events}`,
    '',
  ].filter(line => line !== null).join('\n')
}

const EXAMINE: Record<string, string> = {
  '/dev/sdb1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4),
  '/dev/sdc1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4),
  '/dev/sdd1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4),
  '/dev/sde1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4),
  '/dev/sdd2': examineOf('anas-pve:gtonline-r2', UUID_R2, 'raid1', 2),
  '/dev/sde2': examineOf('anas-pve:gtonline-r2', UUID_R2, 'raid1', 2),
}

// ---- LVM / mount-table reads ----------------------------------------------

const VGS_JSON = JSON.stringify({
  report: [{ vg: [{ vg_name: 'gtonline', vg_uuid: '2n2FVi-5ZT7-MOdl-rW8s-UUOo-zMYE-KxsAMq', pv_count: '2', lv_count: '1', vg_size: '8560574464', vg_free: '0' }] }],
})

function lvsJson(attr: string): string {
  return JSON.stringify({
    report: [{ lv: [{ lv_name: 'gtonline-vol', vg_name: 'gtonline', lv_attr: attr, lv_size: '8560574464' }] }],
  })
}
const LVS_ACTIVE = lvsJson('-wi-ao----')
const LVS_INACTIVE = lvsJson('-wi-------')

const PVS_JSON = JSON.stringify({
  report: [{
    pv: [
      { pv_name: '/dev/md126', vg_name: 'gtonline', pv_size: '2147466752', pv_free: '0', dev_size: '2147466752' },
      { pv_name: '/dev/md127', vg_name: 'gtonline', pv_size: '6276079616', pv_free: '0', dev_size: '6276079616' },
    ],
  }],
})

const FINDMNT_EMPTY = JSON.stringify({ filesystems: [] })
function findmntMounted(mp: string): string {
  return JSON.stringify({ filesystems: [{ target: mp, source: `${LV_PATH}[/@data]`, fstype: 'btrfs', options: 'rw,relatime,subvol=/@data' }] })
}

const DISK_SERIALS = ['HOT7', 'HOT8', 'HOT9', 'HOT10']
const DISK_KERNELS = ['sdb', 'sdc', 'sdd', 'sde']

function lsblkTree(): string {
  return JSON.stringify({
    blockdevices: DISK_KERNELS.map((kernel, i) => ({
      name: kernel,
      type: 'disk',
      size: 4294967296,
      fstype: null,
      mountpoint: null,
      partlabel: null,
      model: 'QEMU HARDDISK',
      serial: `ANAS_${DISK_SERIALS[i]}`,
      children: [1, 2].map(band => ({
        name: `${kernel}${band}`,
        type: 'part',
        size: 2146435072,
        fstype: 'linux_raid_member',
        mountpoint: null,
        partlabel: `gtonline-d${i + 1}-b${band}`,
        model: null,
        serial: null,
      })),
    })),
  })
}

function byIdListing(): string {
  return DISK_KERNELS.flatMap((kernel, i) => {
    const id = `scsi-0QEMU_QEMU_HARDDISK_ANAS_${DISK_SERIALS[i]}`
    return [
      `lrwxrwxrwx 1 root root 9 Dec 12 00:39 ${id} -> ../../${kernel}`,
      `lrwxrwxrwx 1 root root 10 Dec 12 00:39 ${id}-part1 -> ../../${kernel}1`,
      `lrwxrwxrwx 1 root root 10 Dec 12 00:39 ${id}-part2 -> ../../${kernel}2`,
    ]
  }).join('\n')
}

// ---- the iSCSI tree: one live, ANAS-owned fileio LUN -----------------------

/** An ANAS-generated IQN, so the target is ANAS's to act on. */
const PLACEHOLDER_IQN = 'iqn.2026-08.dev.anas-pve.anas:lp2'
const PLACEHOLDER_SIZE = 268435456

/** One live fileio LUN, in the ground-truth configfs manifest format (`Size:` is LIO's record, never the file's). */
function placeholderManifest(image: string): string {
  const tpg = `iscsi/${PLACEHOLDER_IQN}/tpgt_1`
  return [
    'D core',
    'D core/fileio_0',
    'D core/fileio_0/lun2',
    `F core/fileio_0/lun2/udev_path = ${image}`,
    'F core/fileio_0/lun2/enable = 1',
    `F core/fileio_0/lun2/info = Status: ACTIVATED  Max Queue Depth: 128  SectorSize: 512  HwMaxSectors: 16384\\n        TCM FILEIO ID: 0        File: ${image}  Size: ${PLACEHOLDER_SIZE}  Mode: O_DSYNC Async: 0`,
    'D core/fileio_0/lun2/attrib',
    'F core/fileio_0/lun2/attrib/emulate_tpu = 1',
    'F core/fileio_0/lun2/attrib/emulate_tpws = 1',
    'F core/fileio_0/lun2/attrib/block_size = 512',
    'F core/fileio_0/lun2/attrib/emulate_write_cache = 0',
    'D core/fileio_0/lun2/wwn',
    'F core/fileio_0/lun2/wwn/vpd_unit_serial = T10 VPD Unit Serial Number: 8157f977-1111-2222-3333-444455556666',
    'F core/fileio_0/lun2/wwn/product_id = lun2',
    'F core/fileio_0/lun2/wwn/vendor_id = LIO-ORG',
    'D iscsi',
    `D iscsi/${PLACEHOLDER_IQN}`,
    `D ${tpg}`,
    `F ${tpg}/enable = 1`,
    `D ${tpg}/attrib`,
    `F ${tpg}/attrib/authentication = 0`,
    `F ${tpg}/attrib/generate_node_acls = 0`,
    `F ${tpg}/attrib/demo_mode_discovery = 0`,
    `F ${tpg}/dynamic_sessions = `,
    `D ${tpg}/np`,
    `D ${tpg}/np/192.168.200.50:3260`,
    `D ${tpg}/lun`,
    `D ${tpg}/lun/lun_0`,
    `L ${tpg}/lun/lun_0/6847ded961 -> ../../../../../../target/core/fileio_0/lun2`,
    `D ${tpg}/acls`,
    '',
  ].join('\n')
}

/** The persisted half: the saved size the 0-byte file is measured against. */
function placeholderSaveconfig(image: string): string {
  return JSON.stringify({
    fabric_modules: [],
    storage_objects: [{
      name: 'lun2',
      plugin: 'fileio',
      dev: image,
      size: PLACEHOLDER_SIZE,
      wwn: '8157f977-1111-2222-3333-444455556666',
      readonly: false,
      write_back: false,
      attributes: {},
      alua_tpgs: [],
    }],
    targets: [{
      wwn: PLACEHOLDER_IQN,
      fabric: 'iscsi',
      parameters: {},
      tpgs: [{
        tag: 1,
        enable: true,
        attributes: { authentication: 0, generate_node_acls: 0, demo_mode_discovery: 0 },
        parameters: {},
        luns: [{ index: 0, storage_object: '/backstores/fileio/lun2', alias: '6847ded961' }],
        node_acls: [],
        portals: [{ ip_address: '192.168.200.50', port: 3260 }],
      }],
    }],
  })
}

// ---- the fake executor -----------------------------------------------------

interface World {
  /** One entry per `cat /proc/mdstat` in the order the reads ask; the last repeats. */
  mdstat: (string | ExecResult)[]
  details?: Record<string, string>
  /** An examine's answer, or its failure (a member md lists whose superblock cannot be read). */
  examines?: Record<string, string | ExecResult>
  /** A member's plain `mdadm --examine` role line, or its failure; default `Active device <index>` (cr5.on G1). */
  roles?: Record<string, string | ExecResult>
  lvs?: string[]
  findmnt?: string[]
  /** vgs override — a read that failed makes the topology unreadable. */
  vgs?: ExecResult
  assemble?: Record<string, ExecResult>
  run?: Record<string, ExecResult>
}

function world(w: World): MockExecutor {
  const executor = new MockExecutor()
  executor.addFixture({
    command: '/usr/bin/cat',
    args: [...MDSTAT_CAT_ARGS],
    results: w.mdstat.map(m => (typeof m === 'string' ? ok(m) : m)),
  })
  for (const [kernel, text] of Object.entries(w.details ?? {}))
    executor.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs(`/dev/${kernel}`), result: ok(text) })
  for (const [device, text] of Object.entries(w.examines ?? {}))
    executor.addFixture({ command: '/usr/sbin/mdadm', args: mdadmExamineExportArgs(device), result: typeof text === 'string' ? ok(text) : text })
  // cr5.on G1: every member's plain-text role read answers too; default is a
  // data member in its listed slot order.
  for (const [index, device] of Object.keys(w.examines ?? {}).entries()) {
    const role = w.roles?.[device] ?? `   Device Role : Active device ${index}\n`
    executor.addFixture({ command: '/usr/sbin/mdadm', args: mdadmExamineArgs(device), result: typeof role === 'string' ? ok(role) : role })
  }
  for (const [device, result] of Object.entries(w.assemble ?? {}))
    executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--assemble', '--scan', '--no-degraded', device], result })
  for (const [kernel, result] of Object.entries(w.run ?? {}))
    executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--run', `/dev/${kernel}`], result })
  executor.addFixture({ command: UDEVADM, args: udevSettleArgs(), result: ok('') })
  executor.addFixture({ command: '/usr/sbin/vgchange', args: ['-ay', 'gtonline'], result: ok('') })
  executor.addFixture({ command: '/usr/bin/mount', result: ok('') })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...AHR_LSBLK_ARGS], result: ok(lsblkTree()) })
  executor.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok(byIdListing()) })
  executor.addFixture({ command: '/usr/sbin/vgs', args: [...VGS_ARGS], result: w.vgs ?? ok(VGS_JSON) })
  executor.addFixture({ command: '/usr/sbin/lvs', args: [...LVS_ARGS], results: (w.lvs ?? [LVS_ACTIVE]).map(ok) })
  executor.addFixture({ command: '/usr/sbin/pvs', args: [...PVS_ARGS], result: ok(PVS_JSON) })
  executor.addFixture({ command: '/usr/bin/findmnt', args: [...AHR_FINDMNT_ARGS], results: (w.findmnt ?? [FINDMNT_EMPTY]).map(ok) })
  // cr5.mt rule 1: the Bring-online door's bounded path walk reads the REAL tmpdir
  // the pool's mountpoint stands on (link-probes.ts), not the mock.
  answerLinkProbes(executor, 'real')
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

describe('POST /v1/ahr/:name/online (cr5.on (c2a) door)', () => {
  let dir: string
  let mp: string
  let fstabPath: string
  let confPath: string
  let executor: MockExecutor
  let jobQueue: JobQueue
  let server: ReturnType<typeof Fastify>

  async function build(w: World) {
    executor = world(w)
    jobQueue = new JobQueue()
    server = Fastify({ logger: false })
    await server.register(jobRoutes, { prefix: '/v1', jobQueue })
    await server.register(ahrMutationRoutes, {
      prefix: '/v1',
      executor,
      jobQueue,
      confirmStore: new ConfirmStore(),
      diskIdentityCache: new DiskIdentityCache(executor),
      fstabPath,
      mdadmConfPath: confPath,
      mountBase: join(dir, 'mnt'),
      intentDir: join(dir, 'intents'),
      iscsiPaths: {
        saveconfigPath: join(dir, 'saveconfig.json'),
        configfsRoot: join(dir, 'configfs'),
        pveStorageCfg: join(dir, 'absent-storage.cfg'),
        blockRoot: join(dir, 'absent-block'),
      },
    })
    await server.ready()
  }

  /** The executing job's claims, in the order the queue holds them. */
  function claimsOf(id: string): string[] {
    const record = (jobQueue as unknown as { jobs: Map<string, { claims: { key: string, mode: string }[] }> }).jobs.get(id)
    return (record?.claims ?? []).map(c => `${c.key} ${c.mode}`)
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ahr-online-route-'))
    mp = join(dir, 'gtonline')
    await mkdir(mp, { recursive: true })
    fstabPath = join(dir, 'fstab')
    await writeFile(fstabPath, `${LV_PATH} ${mp} btrfs nofail,subvol=@data 0 0\n`)
    confPath = join(dir, 'mdadm.conf')
    await writeFile(confPath, [
      `ARRAY /dev/md/gtonline-r1 metadata=1.2 UUID=${UUID_R1}`,
      `ARRAY /dev/md/gtonline-r2 metadata=1.2 UUID=${UUID_R2}`,
      '',
    ].join('\n'))
  })

  afterEach(async () => {
    await settleJobs(jobQueue)
    await server?.close()
    await rm(dir, { recursive: true, force: true })
  })

  function post(name: string, headers: Record<string, string> = IDENTITY_HEADERS) {
    return server.inject({ method: 'POST', url: `/v1/ahr/${name}/online`, headers })
  }

  /** The unmounted pool with a row: both bands up, volume active, nothing mounted. */
  function unmounted(): World {
    return {
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      // route plan, route system gate, job plan, job system gate, body S0 — then the mount makes it mounted, and S5 reads that.
      findmnt: [FINDMNT_EMPTY, FINDMNT_EMPTY, FINDMNT_EMPTY, FINDMNT_EMPTY, FINDMNT_EMPTY, findmntMounted(mp)],
    }
  }

  it('404s for a pool the node does not have', async () => {
    await build(unmounted())
    const res = await post('nosuch')
    assert.equal(res.statusCode, 404, res.body)
    assert.equal(res.json().error.code, 'NOT_FOUND')
  })

  it('401s without identity headers', async () => {
    await build(unmounted())
    const res = await server.inject({ method: 'POST', url: '/v1/ahr/gtonline/online' })
    assert.equal(res.statusCode, 401)
  })

  it('503 when mdadm.conf cannot be read (a blind read is never a 404)', async () => {
    await build(unmounted())
    await rm(confPath)
    await mkdir(confPath) // EISDIR on read
    const res = await post('gtonline')
    assert.equal(res.statusCode, 503, res.body)
    assert.equal(res.json().error.code, 'UNAVAILABLE')
    assert.match(res.json().error.message, /could not read '.*' \(EISDIR\), so it cannot tell which bands pool 'gtonline' owns/)
  })

  it('503 when the md stack cannot be read', async () => {
    await build({ ...unmounted(), mdstat: [fail('cat: /proc/mdstat: Input/output error', 1)] })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 503, res.body)
    assert.equal(res.json().error.code, 'UNAVAILABLE')
    assert.match(res.json().error.message, /could not read the md stack for pool 'gtonline'/)
  })

  it('503 when the topology cannot be read', async () => {
    await build({ ...unmounted(), vgs: fail('  WARNING: locking failed', 5) })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 503, res.body)
    assert.equal(res.json().error.code, 'UNAVAILABLE')
    assert.match(res.json().error.message, /could not read the AHR topology/)
  })

  it('503 when the pool\'s fstab cannot be read', async () => {
    await build(unmounted())
    await rm(fstabPath)
    await mkdir(fstabPath) // EISDIR on read
    const res = await post('gtonline')
    assert.equal(res.statusCode, 503, res.body)
    assert.equal(res.json().error.code, 'UNAVAILABLE')
    assert.match(res.json().error.message, /could not read '.*' \(EISDIR\), so it cannot find the pool's mount line/)
  })

  it('409 when an inactive band has too few members to run (never a confirm)', async () => {
    await build({
      mdstat: [MDSTAT_N5_R2B],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_2 },
      examines: EXAMINE,
      lvs: [LVS_ACTIVE],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.match(res.json().error.message, /md lists 2 devices for band 'gtonline-r1', and 2 of the band's 4 members hold its current state; a raid5 band needs 3 to run/)
  })

  it('409 "already online" with the mountpoint, never a job', async () => {
    await build({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      findmnt: [findmntMounted(mp)],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(
      res.json().error.message,
      `AHR pool 'gtonline' is online: its bands run, its volume is active and it is mounted at '${mp}'. There is nothing to bring online.`,
    )
    assert.equal(jobQueue.list().length, 0)
  })

  it('202 on an unmounted pool with a row: the job mounts it and reports the state left', async () => {
    await build(unmounted())
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string, status: string } }
    assert.ok(job.id)
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))
    assert.deepEqual(done.result, { name: 'gtonline', did: [`mount:${mp}`], state: 'healthy', mountpoint: mp })
  })

  it('202 on a pool only mdadm.conf pins (no row): the job assembles both bands and reports no mount', async () => {
    await build({
      // route plan, job plan, body S0 see nothing in md; the assemble brings both bands up.
      mdstat: [MDSTAT_NONE, MDSTAT_NONE, MDSTAT_NONE, MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      findmnt: [findmntMounted(mp)],
      assemble: {
        '/dev/md/gtonline-r1': ok('mdadm: /dev/md/gtonline-r1 has been started with 4 drives.\n'),
        '/dev/md/gtonline-r2': ok('mdadm: /dev/md/gtonline-r2 has been started with 2 drives.\n'),
      },
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string, status: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))
    assert.deepEqual(done.result, {
      name: 'gtonline',
      did: ['assemble:gtonline-r1', 'assemble:gtonline-r2'],
      state: 'healthy',
      mountpoint: mp,
    })
  })

  // ---- H1: the identity binds the band UUIDs, never the VG UUID ------------

  it('H1: a no-row route whose pool the job finds ONLINE reports alreadyOnline, never an identity mismatch', async () => {
    await build({
      // route plan sees nothing in md; the job's re-plan and the act find the pool up.
      mdstat: [MDSTAT_NONE, MDSTAT_ACTIVE, MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      findmnt: [findmntMounted(mp)],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))
    assert.deepEqual(done.result, { name: 'gtonline', did: [], alreadyOnline: true })
  })

  it('H1: a row at the route and no row when the job runs is not an identity mismatch', async () => {
    await build({
      // route plan sees the row (both bands running); before the job every band
      // is stopped by hand, so the job's re-plan has no row and cannot read the
      // VG UUID its lock keys need. The identity must not claim another pool.
      mdstat: [MDSTAT_ACTIVE, MDSTAT_NONE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE, LVS_INACTIVE],
      findmnt: [FINDMNT_EMPTY, FINDMNT_EMPTY],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'failed')
    assert.notEqual(done.error?.code, 'IDENTITY_MISMATCH')
    // The lock re-read, not the identity, is what refuses it: fail closed.
    assert.equal(done.error?.code, 'UNAVAILABLE', JSON.stringify(done.error))
    assert.match(done.error?.message ?? '', /could not be read in the job/)
  })

  it('H7: a member md lists whose examine fails is a read that could not see — 503, not a conflict', async () => {
    await build({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: {
        ...EXAMINE,
        '/dev/sdd1': { stdout: '', stderr: 'mdadm: No md superblock detected on /dev/sdd1.', exitCode: 1 },
      },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 503, res.body)
    const body = res.json() as { error: { code: string, message: string } }
    assert.equal(body.error.code, 'UNAVAILABLE')
    assert.match(body.error.message, /could not read the md superblock of '\/dev\/sdd1', which md lists as a member of band 'gtonline-r1'/)
  })

  // ---- cr5.on G1: a hot spare is never counted as a member -----------------

  it('G1: 2 data + the band\'s hot spare of 4 refuses too-few, naming the spare, and starts nothing', async () => {
    await build({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      roles: { '/dev/sde1': '   Device Role : spare\n' },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    const body = res.json() as { error: { code: string, message: string } }
    assert.equal(body.error.code, 'CONFLICT')
    assert.match(body.error.message, /md lists 3 devices for band 'gtonline-r1', and 2 of the band's 4 members hold its current state; a raid5 band needs 3 to run\. md also lists the band's hot spare '\/dev\/sde1', which holds no data\./)
    assert.equal(jobQueue.list().length, 0)
  })

  it('G1: 3 data + the band\'s hot spare of 4 offers a confirm that says 3 of 4 and names the spare', async () => {
    await build({
      mdstat: [MDSTAT_N5_R1_ALL_FOUR],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      roles: { '/dev/sde1': '   Device Role : spare\n' },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
    assert.deepEqual(res.json().error.warnings, [
      `md found 3 of the 4 members of band 'gtonline-r1' (raid5) and did not start it. md also lists the band's hot spare '/dev/sde1', which holds no data. ANAS starts the band on those 3; it then has no redundancy left, and one more failed disk loses the band. Reconnect the missing disks first if you can.`,
    ])
  })

  it('G1: 4 data + a spare md lists (five devices) reads all 4 members, never "5 of the 4"', async () => {
    await build({
      mdstat: [MDSTAT_FIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: {
        ...EXAMINE,
        '/dev/sdf1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4),
      },
      roles: { '/dev/sdf1': '   Device Role : spare\n' },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.deepEqual(res.json().error.warnings, [
      `md found all 4 members of band 'gtonline-r1' and did not start it. md also lists the band's hot spare '/dev/sdf1', which holds no data. ANAS starts it as it is.`,
    ])
  })

  it('G1: a member whose role is neither active nor spare refuses 503, naming the role', async () => {
    await build({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      roles: { '/dev/sdd1': '   Device Role : Replacement device 1\n' },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 503, res.body)
    const body = res.json() as { error: { code: string, message: string } }
    assert.equal(body.error.code, 'UNAVAILABLE')
    assert.match(body.error.message, /could not tell what '\/dev\/sdd1' is in band 'gtonline-r1' \(mdadm --examine says: Replacement device 1\)/)
  })

  it('G1: a role read that fails refuses 503, quoting what failed', async () => {
    await build({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      roles: { '/dev/sdd1': fail('mdadm: cannot open /dev/sdd1: Input/output error', 1) },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 503, res.body)
    const body = res.json() as { error: { code: string, message: string } }
    assert.equal(body.error.code, 'UNAVAILABLE')
    assert.match(body.error.message, /could not tell what '\/dev\/sdd1' is in band 'gtonline-r1' \(mdadm --examine says: mdadm: cannot open \/dev\/sdd1: Input\/output error\)/)
  })

  // ---- the confirm (R3) ----------------------------------------------------

  /** The n5 R1 world: r1 assembled from 3 of its 4 members and not started. */
  function inactiveThree(): World {
    return {
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    }
  }

  it('the first press offers the confirm with a per-band warning and starts nothing', async () => {
    await build(inactiveThree())
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
    assert.ok(res.headers['x-anas-confirm-code'])
    assert.equal(res.json().error.message, `Bringing pool 'gtonline' online starts 1 band that md assembled and did not start`)
    assert.deepEqual(res.json().error.warnings, [
      `md found 3 of the 4 members of band 'gtonline-r1' (raid5) and did not start it. ANAS starts the band on those 3; it then has no redundancy left, and one more failed disk loses the band. Reconnect the missing disks first if you can.`,
    ])
    assert.equal(jobQueue.list().length, 0)
  })

  it('the confirmed press runs the band; the act starts it on the confirmed count', async () => {
    await build({
      // press 1 plan, press 2 route plan, job recheck, body S0, S1 fresh — then the array is up.
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1, MDSTAT_N5_R1, MDSTAT_N5_R1, MDSTAT_N5_R1, MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      // the VG is inactive until the act activates it, at S3.
      lvs: [LVS_INACTIVE, LVS_INACTIVE, LVS_INACTIVE, LVS_INACTIVE, LVS_INACTIVE, LVS_ACTIVE],
      // 2 route reads + 2 job/recheck reads + body S0 + after-run topology, then the mount, then S5.
      findmnt: [FINDMNT_EMPTY, FINDMNT_EMPTY, FINDMNT_EMPTY, FINDMNT_EMPTY, FINDMNT_EMPTY, FINDMNT_EMPTY, FINDMNT_EMPTY, FINDMNT_EMPTY, findmntMounted(mp)],
      run: { md127: ok('mdadm: started array /dev/md/gtonline-r1\n') },
    })
    const first = await post('gtonline')
    assert.equal(first.statusCode, 409, first.body)
    const code = first.headers['x-anas-confirm-code']
    assert.ok(code)

    const second = await post('gtonline', { ...IDENTITY_HEADERS, 'x-anas-confirm': String(code) })
    assert.equal(second.statusCode, 202, second.body)
    const { job } = second.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))
    assert.deepEqual(done.result, {
      name: 'gtonline',
      did: ['run:gtonline-r1', 'vgchange:gtonline', `mount:${mp}`],
      state: 'healthy',
      mountpoint: mp,
    })
    // The act started the band on the count the confirm signed.
    assert.ok(executor.calls.some(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--run' && c.args[1] === '/dev/md127'))
  })

  it('a member count that changes between the confirm and the resend answers CONFIRM_SCOPE_CHANGED', async () => {
    await build(inactiveThree())
    const first = await post('gtonline')
    assert.equal(first.statusCode, 409, first.body)
    const code = first.headers['x-anas-confirm-code']
    assert.ok(code)

    // The band is now assembled from all four of its members — a different count.
    executor.prependFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: ok(MDSTAT_N5_R1_ALL_FOUR) })

    const second = await post('gtonline', { ...IDENTITY_HEADERS, 'x-anas-confirm': String(code) })
    assert.equal(second.statusCode, 409, second.body)
    assert.equal(second.json().error.code, 'CONFIRM_SCOPE_CHANGED')
    assert.match(second.json().error.message, /\(was: 3; now: 4\)/)
    assert.equal(jobQueue.list().length, 0)
  })

  it('a band with all its members present reads "ANAS starts it as it is"', async () => {
    await build({
      mdstat: [MDSTAT_N5_R1_ALL_FOUR],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
    assert.deepEqual(res.json().error.warnings, [
      `md found all 4 members of band 'gtonline-r1' and did not start it. ANAS starts it as it is.`,
    ])
  })

  // ---- R4: the first press that ends in needs-confirm ----------------------

  it('a press with no confirm that ends in needs-confirm fails the job with the sentence', async () => {
    await build({
      // The plan sees both bands absent (no row), so no confirm is offered; the
      // assemble reveals r1 inactive on 3 of its 4 members after the job starts.
      mdstat: [MDSTAT_NONE, MDSTAT_NONE, MDSTAT_NONE, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      assemble: {
        '/dev/md/gtonline-r1': ok(''),
        '/dev/md/gtonline-r2': ok(''),
      },
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'failed')
    assert.equal(
      done.error?.message,
      `ANAS assembled band 'gtonline-r1' and assembled band 'gtonline-r2'. md found 3 of the 4 members of band 'gtonline-r1' (raid5) and did not start it. Reconnect the missing disks and use Bring online again; or use Bring online again as it is, and ANAS asks you to confirm starting the band on 3 members.`,
    )
  })

  it('a needs-confirm on a band with ALL its members present never says a disk is missing', async () => {
    await build({
      // The plan sees both bands absent (no row); the assemble reveals r1
      // inactive on all four members after the job starts.
      mdstat: [MDSTAT_NONE, MDSTAT_NONE, MDSTAT_NONE, MDSTAT_N5_R1_ALL_FOUR],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      assemble: {
        '/dev/md/gtonline-r1': ok(''),
        '/dev/md/gtonline-r2': ok(''),
      },
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'failed')
    assert.equal(
      done.error?.message,
      `ANAS assembled band 'gtonline-r1' and assembled band 'gtonline-r2'. md found all 4 members of band 'gtonline-r1' and did not start it. Use Bring online again, and ANAS asks you to confirm starting it.`,
    )
  })

  it('a "changed after you confirmed" sentence carries the did clause and says that band was not started', async () => {
    await build({
      // The press sees only r1 inactive (3 of 4) and r2 absent; the confirmed
      // job assembles r2, and r1 then shows all four — the confirmed count moved.
      mdstat: [MDSTAT_R1_ONLY, MDSTAT_R1_ONLY, MDSTAT_R1_ONLY, MDSTAT_R1_ONLY, MDSTAT_N5_R1_ALL_FOUR],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
      findmnt: [FINDMNT_EMPTY],
      assemble: { '/dev/md/gtonline-r2': ok('mdadm: /dev/md/gtonline-r2 has been started with 2 drives.\n') },
    })
    const first = await post('gtonline')
    assert.equal(first.statusCode, 409, first.body)
    const code = first.headers['x-anas-confirm-code']
    assert.ok(code)
    const second = await post('gtonline', { ...IDENTITY_HEADERS, 'x-anas-confirm': String(code) })
    assert.equal(second.statusCode, 202, second.body)
    const { job } = second.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'failed')
    assert.equal(
      done.error?.message,
      `ANAS assembled band 'gtonline-r2'. The members md found for band 'gtonline-r1' changed after you confirmed (3 then, 4 now), so ANAS did not start that band. Use Bring online again.`,
    )
  })

  it('a confirmed press whose member count moved before the job fails with the "changed after you confirmed" sentence', async () => {
    await build({
      // Both route plans see all four members (the confirm is signed at 4); the
      // job's re-read and the act find only 3 — a member went away after the confirm.
      mdstat: [MDSTAT_N5_R1_ALL_FOUR, MDSTAT_N5_R1_ALL_FOUR, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    const first = await post('gtonline')
    assert.equal(first.statusCode, 409, first.body)
    const code = first.headers['x-anas-confirm-code']
    assert.ok(code)

    const second = await post('gtonline', { ...IDENTITY_HEADERS, 'x-anas-confirm': String(code) })
    assert.equal(second.statusCode, 202, second.body)
    const { job } = second.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'failed')
    assert.equal(
      done.error?.message,
      `ANAS changed nothing. The members md found for band 'gtonline-r1' changed after you confirmed (4 then, 3 now), so ANAS did not start that band. Use Bring online again.`,
    )
    assert.ok(!executor.calls.some(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--run'), 'nothing was started')
  })

  // ---- cr5.on G4/G5: the count, stale and spare clauses are shared ----------

  it('G4: a listed stale member accounts for the gap, so the warning says how to include that disk, never "reconnect"', async () => {
    await build({
      mdstat: [MDSTAT_N5_R1_ALL_FOUR],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: {
        ...EXAMINE,
        '/dev/sdb1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sdc1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sdd1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sde1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 29),
      },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.deepEqual(res.json().error.warnings, [
      `md found 3 of the 4 members of band 'gtonline-r1' (raid5) and did not start it. md lists '/dev/sde1' for this band, and it holds an older state of the band (md will not start the band from it). ANAS starts the band on those 3; it then has no redundancy left, and one more failed disk loses the band. md leaves the older disk out when the band starts. Once the pool is up, use Re-add in the Hybrid RAID view to bring it back into the band.`,
    ])
  })

  it('G4/G5: a needs-confirm whose gap is a listed stale member carries the same clause and closing', async () => {
    await build({
      mdstat: [MDSTAT_NONE, MDSTAT_NONE, MDSTAT_NONE, MDSTAT_N5_R1_ALL_FOUR],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: {
        ...EXAMINE,
        '/dev/sdb1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sdc1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sdd1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sde1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 29),
      },
      assemble: {
        '/dev/md/gtonline-r1': ok(''),
        '/dev/md/gtonline-r2': ok(''),
      },
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'failed')
    assert.equal(
      done.error?.message,
      `ANAS assembled band 'gtonline-r1' and assembled band 'gtonline-r2'. md found 3 of the 4 members of band 'gtonline-r1' (raid5) and did not start it. md lists '/dev/sde1' for this band, and it holds an older state of the band (md will not start the band from it). md leaves the older disk out when the band starts. Once the pool is up, use Re-add in the Hybrid RAID view to bring it back into the band. Or use Bring online again as it is, and ANAS asks you to confirm starting the band on 3 members.`,
    )
  })

  it('G5: the needs-confirm sentence names the band\'s hot spare', async () => {
    await build({
      mdstat: [MDSTAT_NONE, MDSTAT_NONE, MDSTAT_NONE, MDSTAT_N5_R1_ALL_FOUR],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      roles: { '/dev/sde1': '   Device Role : spare\n' },
      assemble: {
        '/dev/md/gtonline-r1': ok(''),
        '/dev/md/gtonline-r2': ok(''),
      },
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'failed')
    assert.equal(
      done.error?.message,
      `ANAS assembled band 'gtonline-r1' and assembled band 'gtonline-r2'. md found 3 of the 4 members of band 'gtonline-r1' (raid5) and did not start it. md also lists the band's hot spare '/dev/sde1', which holds no data. Reconnect the missing disks and use Bring online again; or use Bring online again as it is, and ANAS asks you to confirm starting the band on 3 members.`,
    )
  })

  // ---- R2 gate 7: a placeholder LUN under the mountpoint -------------------

  /** Serve one live fileio LUN over a 0-byte file at `image`. */
  async function servePlaceholder(image: string): Promise<void> {
    await materializeConfigfsManifest(placeholderManifest(image), join(dir, 'configfs'))
    await writeFile(join(dir, 'saveconfig.json'), placeholderSaveconfig(image))
    await mkdir(dirname(image), { recursive: true })
    await writeFile(image, '')
  }

  it('409 when a placeholder iSCSI LUN is served from under the pool\'s mountpoint', async () => {
    await build(unmounted())
    await servePlaceholder(join(mp, 'images', 'lun2.raw'))
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(
      res.json().error.message,
      `A placeholder for iSCSI LUN 'lun2' is being served from under '${mp}'. Use Repair on the iSCSI screen to take it offline, then use Bring online again.`,
    )
    assert.equal(jobQueue.list().length, 0)
  })

  it('the same placeholder on ANOTHER filesystem does not refuse this pool', async () => {
    await build(unmounted())
    await servePlaceholder(join(dir, 'elsewhere', 'images', 'lun2.raw'))
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    const done = await waitForJob(jobQueue, job.id)
    assert.equal(done.status, 'completed', JSON.stringify(done.error))
  })

  it('H5: a line unresolved while the volume is down still names its mountpoint, so the placeholder gate refuses', async () => {
    await build({
      // The volume is down, so a /dev/mapper line cannot be resolved yet; the
      // plan still carries the mountpoint it names.
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_INACTIVE],
      findmnt: [FINDMNT_EMPTY],
    })
    await writeFile(fstabPath, `/dev/mapper/gtonline-gtonline--vol ${mp} btrfs nofail,subvol=@data 0 0\n`)
    await servePlaceholder(join(mp, 'images', 'lun2.raw'))
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(
      res.json().error.message,
      `A placeholder for iSCSI LUN 'lun2' is being served from under '${mp}'. Use Repair on the iSCSI screen to take it offline, then use Bring online again.`,
    )
    assert.equal(jobQueue.list().length, 0)
  })

  // ---- H11: an expansion being driven on a pool with NO row ----------------

  const CAP = { rawBytes: 0, usableBytes: 0, usedBytes: 0, freeBytes: 0, redundancyOverheadBytes: 0, unprotectedWastedBytes: 0, pendingBytes: 0 }

  function expansionIntent(arrayUuids: string[]) {
    return {
      id: randomUUID(),
      trigger: 'add-disk' as const,
      approvedDisks: ['ata-A'],
      before: CAP,
      after: { ...CAP, usableBytes: 1024 ** 3 },
      state: 'running' as const,
      arrayUuids,
      vgUuid: '2n2FVi-5ZT7-MOdl-rW8s-UUOo-zMYE-KxsAMq',
    }
  }

  it('H11: a running expansion intent on a pool with no row refuses (fail closed)', async () => {
    await build({ mdstat: [MDSTAT_NONE], lvs: [LVS_INACTIVE] })
    await writeIntent('gtonline', expansionIntent([UUID_R1, UUID_R2]), { dir: join(dir, 'intents') })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(res.json().error.message, `An expansion of pool 'gtonline' is running. Wait for it to finish or halt, then use Bring online again.`)
    assert.equal(jobQueue.list().length, 0)
  })

  it('H11: an intent that names another pool\'s arrays is not this pool\'s and does not refuse', async () => {
    await build({
      mdstat: [MDSTAT_NONE, MDSTAT_NONE, MDSTAT_NONE, MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      findmnt: [findmntMounted(mp)],
      assemble: {
        '/dev/md/gtonline-r1': ok('mdadm: /dev/md/gtonline-r1 has been started with 4 drives.\n'),
        '/dev/md/gtonline-r2': ok('mdadm: /dev/md/gtonline-r2 has been started with 2 drives.\n'),
      },
    })
    await writeIntent('gtonline', expansionIntent(['aaaaaaaa:bbbbbbbb:cccccccc:dddddddd']), { dir: join(dir, 'intents') })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    assert.equal((await waitForJob(jobQueue, job.id)).status, 'completed')
  })

  // ---- R4: the locks -------------------------------------------------------

  it('a pool with a row locks by its VG UUID exclusive, its name shared, and its mount', async () => {
    await build(unmounted())
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    assert.deepEqual(claimsOf(job.id), [
      'ahr:2n2FVi-5ZT7-MOdl-rW8s-UUOo-zMYE-KxsAMq exclusive',
      'ahrname:gtonline shared',
      `mount:${mp} exclusive`,
    ])
    await waitForJob(jobQueue, job.id)
  })

  it('a pool with no row locks by its name alone, exclusive, and its mount', async () => {
    await build({
      mdstat: [MDSTAT_NONE, MDSTAT_NONE, MDSTAT_NONE, MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      findmnt: [findmntMounted(mp)],
      assemble: {
        '/dev/md/gtonline-r1': ok('mdadm: /dev/md/gtonline-r1 has been started with 4 drives.\n'),
        '/dev/md/gtonline-r2': ok('mdadm: /dev/md/gtonline-r2 has been started with 2 drives.\n'),
      },
    })
    const res = await post('gtonline')
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as { job: { id: string } }
    assert.deepEqual(claimsOf(job.id), [
      'ahrname:gtonline exclusive',
      `mount:${mp} exclusive`,
    ])
    await waitForJob(jobQueue, job.id)
  })
})
