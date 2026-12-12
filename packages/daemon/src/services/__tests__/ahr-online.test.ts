import type { ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { LVS_ARGS, PVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { mdadmDetailExportArgs, mdadmExamineArgs, mdadmExamineExportArgs } from '../../parsers/mdadm-detail.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { answerLinkProbes, STAT_TIMED_OUT } from '../../routes/__tests__/link-probes.js'
import { AhrOnlineError, bringAhrPoolOnline, spareBandMembersClause, staleBandMembersClause } from '../ahr-online.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS } from '../ahr-topology.js'
import { UDEVADM, udevSettleArgs } from '../udev-settle.js'

/**
 * cr5.on (c) — the ACT `bringAhrPoolOnline`, against a fake executor that
 * answers from the 2026-12-10 stunt-node captures (t/cr5/captures). Every
 * mdstat block and every `mdadm --detail --export` block below is COPIED from
 * those captures and the section is named; the ARRAY pins are the lines ANAS
 * writes for the same pool (the captures do not include mdadm.conf itself).
 */

const UUID_R1 = 'ecb89235:d80cb00c:cbafbee6:23e0aeba'
const UUID_R2 = '596b55ba:985b6124:24a87fad:a40a78cb'
const LV_PATH = '/dev/gtonline/gtonline-vol'

function ok(stdout: string): ExecResult {
  return { stdout, stderr: '', exitCode: 0 }
}

function fail(stderr: string, exitCode = 1): ExecResult {
  return { stdout: '', stderr, exitCode }
}

// ---- mdstat blocks (t/cr5/captures) ---------------------------------------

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

/** n5, section "R2": after `--run` the band starts BROKEN (auto-read-only). */
const MDSTAT_N5_R2_BROKEN = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk

md127 : broken (auto-read-only) raid5 sdc1[1](F) sdd1[4] sde1[2]
      6274560 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/2] [__UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk

unused devices: <none>
`

/** n5 R1's r1 line ALONE (a cut of that captured block): the pool has one array listed, inactive. */
const MDSTAT_ONLY_R1_INACTIVE = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md127 : inactive sdc1[1](S) sdd1[4](S) sde1[2](S)
      6276079 blocks super 1.2

unused devices: <none>
`

/** n5, section "R2b fresh ... 2 of 4": r1 assembled from 2 of its 4 members; r2's active block from n5 R1 (this run keeps r2). */
const MDSTAT_N5_R2B = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk

md127 : inactive sde1[2](S) sdd1[4](S)
      4184064 blocks super 1.2

unused devices: <none>
`

/**
 * n5, section "R2" — the member line `sdc1[1](F) sdd1[4] sde1[2]` of the broken
 * array, written in the INACTIVE shape the act must refuse (members not all
 * spares). The capture itself shows it as `broken (auto-read-only)`.
 */
const MDSTAT_INACTIVE_NOT_SPARE = `md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk
md127 : inactive sdc1[1](F) sdd1[4] sde1[2]
      6276079 blocks super 1.2
`

/**
 * n1's active r1 written with the `(auto-read-only)` marker GT-9 records as the
 * normal post-assembly state (n5 R2 carries the marker itself).
 */
const MDSTAT_ACTIVE_AUTO_RO = `md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk
md127 : active (auto-read-only) raid5 sdb1[0] sdd1[4] sde1[2] sdc1[1]
      6274560 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/4] [UUUU]
      bitmap: 0/1 pages [0KB], 65536KB chunk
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

// ---- --detail --export blocks (t/cr5/captures) ----------------------------

/** An ACTIVE band's export (n5 R0 gives level, count, UUID and name for both bands). */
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

/** n5 R2b: r1 assembled from 2 drives, not started. */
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

/** n5 R0's `--examine --export` shape: the FULL slot count and level live in a member's superblock. */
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

// ---- LVM / mount-table reads (values from n1's N0/N2 blocks) --------------

const VGS_JSON = JSON.stringify({
  report: [{ vg: [{ vg_name: 'gtonline', vg_uuid: '2n2FVi-5ZT7-MOdl-rW8s-UUOo-zMYE-KxsAMq', pv_count: '2', lv_count: '1', vg_size: '8560574464', vg_free: '0' }] }],
})

function lvsJson(attr: string): string {
  return JSON.stringify({
    report: [{ lv: [{ lv_name: 'gtonline-vol', vg_name: 'gtonline', lv_attr: attr, lv_size: '8560574464' }] }],
  })
}
/** n1 N0: `-wi-ao----` (active). n1 N2: `-wi-------` (the VG inactive). */
const LVS_ACTIVE = lvsJson('-wi-ao----')
const LVS_INACTIVE = lvsJson('-wi-------')
/** `lvs` answering no logical volume at all. */
const LVS_NONE = JSON.stringify({ report: [{ lv: [] }] })

/**
 * n7f's active fstab lines beside the pool's line commented out (n7b.txt "W7":
 * the pool's line, then this node's root and ESP by PARTUUID).
 */
const FSTAB_N7B = `PARTUUID=72b15c20-a4f1-4a48-a54e-bb8aa2c7a129 / ext4 rw,discard,errors=remount-ro,x-systemd.growfs 0 1
PARTUUID=b472bf42-11d9-4d54-8279-96e3c24e2c18 /boot/efi vfat defaults,umask=077 0 2
#/dev/gtonline/gtonline-vol /mnt/gtonline btrfs nofail,subvol=@data,x-systemd.before=rtslib-fb-targetctl.service,x-systemd.device-timeout=45s 0 0
`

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

// ---- the fake executor -----------------------------------------------------

interface World {
  /** One entry per `cat /proc/mdstat` in the order the act reads it; the last repeats. */
  mdstat: (string | ExecResult)[]
  details?: Record<string, string>
  /** An examine's answer, or its failure (a member md lists whose superblock cannot be read). */
  examines?: Record<string, string | ExecResult>
  /** A member's plain `mdadm --examine` role line, or its failure; default `Active device <index>` (cr5.on G1). */
  roles?: Record<string, string | ExecResult>
  lvs?: string[]
  findmnt?: string[]
  assemble?: Record<string, ExecResult>
  run?: Record<string, ExecResult>
  readwrite?: Record<string, ExecResult>
  settle?: ExecResult
  vgchange?: ExecResult
  mount?: ExecResult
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
  for (const [kernel, result] of Object.entries(w.readwrite ?? {}))
    executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--readwrite', `/dev/${kernel}`], result })
  executor.addFixture({ command: UDEVADM, args: udevSettleArgs(), result: w.settle ?? ok('') })
  executor.addFixture({ command: '/usr/sbin/vgchange', args: ['-ay', 'gtonline'], result: w.vgchange ?? ok('') })
  executor.addFixture({ command: '/usr/bin/mount', result: w.mount ?? ok('') })
  executor.addFixture({ command: '/usr/bin/lsblk', args: [...AHR_LSBLK_ARGS], result: ok(lsblkTree()) })
  executor.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok(byIdListing()) })
  executor.addFixture({ command: '/usr/sbin/vgs', args: [...VGS_ARGS], result: ok(VGS_JSON) })
  executor.addFixture({ command: '/usr/sbin/lvs', args: [...LVS_ARGS], results: (w.lvs ?? [LVS_INACTIVE]).map(ok) })
  executor.addFixture({ command: '/usr/sbin/pvs', args: [...PVS_ARGS], result: ok(PVS_JSON) })
  executor.addFixture({ command: '/usr/bin/findmnt', args: [...AHR_FINDMNT_ARGS], results: (w.findmnt ?? [FINDMNT_EMPTY]).map(ok) })
  // cr5.mt rule 1: the Bring-online door's bounded path walk reads the REAL tmpdir
  // the pool's mountpoint stands on (link-probes.ts), not the mock.
  answerLinkProbes(executor, 'real')
  return executor
}

/** The calls that CHANGE something, in order — reads (detail, examine) are left out. */
function acts(executor: MockExecutor): string[][] {
  return executor.calls
    .filter(c => (c.command === '/usr/sbin/mdadm' && ['--assemble', '--run', '--readwrite'].includes(c.args[0] ?? ''))
      || c.command === UDEVADM
      || c.command === '/usr/sbin/vgchange'
      || c.command === '/usr/bin/mount')
    .map(c => [c.command, ...c.args])
}

const SETTLE_CALL = [UDEVADM, ...udevSettleArgs()]

describe('bringAhrPoolOnline (cr5.on (c))', () => {
  let dir: string
  let mp: string
  let fstabPath: string
  let confPath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ahr-online-'))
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
    await rm(dir, { recursive: true, force: true })
  })

  function opts(startShort: { uuid: string, members: number }[] = []) {
    return { fstabPath, mdadmConfPath: confPath, startShort }
  }

  const MOUNT_CALL = ['/usr/bin/mount', '-c', '-t', 'btrfs', '-o', 'subvol=@data', '--', LV_PATH, '/proc/self/fd/3/.']

  it('(a) n1 N1 — unmounted only: the mount is the only act', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY, findmntMounted(mp)],
    })
    const said: string[] = []
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts(), m => said.push(m))
    assert.deepEqual(result, { code: 'online', did: [`mount:${mp}`], state: 'healthy', mountpoint: mp })
    assert.deepEqual(acts(executor), [MOUNT_CALL])
    assert.deepEqual(said, [`Mounting '${mp}'`])
  })

  it('(b) n1 N2 — the volume inactive: vgchange, then the mount', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_INACTIVE, LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY, findmntMounted(mp)],
    })
    const said: string[] = []
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts(), m => said.push(m))
    assert.deepEqual(result, { code: 'online', did: ['vgchange:gtonline', `mount:${mp}`], state: 'healthy', mountpoint: mp })
    assert.deepEqual(acts(executor), [
      ['/usr/sbin/vgchange', '-ay', 'gtonline'],
      MOUNT_CALL,
    ])
    assert.deepEqual(said, ['Activating the volume', `Mounting '${mp}'`])
  })

  it('(c) n1 N3b + G5 — both bands absent, every member present: assemble r1, assemble r2, settle, vgchange, mount', async () => {
    const executor = world({
      // S0 sees no array (G4); the fresh read after the assembles sees both up
      // (n1 "N3b assemble both": "has been started with 4/2 drives").
      mdstat: [MDSTAT_NONE, MDSTAT_ACTIVE, MDSTAT_ACTIVE, MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_INACTIVE, LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY, findmntMounted(mp)],
      assemble: {
        '/dev/md/gtonline-r1': ok('mdadm: /dev/md/gtonline-r1 has been started with 4 drives.\n'),
        '/dev/md/gtonline-r2': ok('mdadm: /dev/md/gtonline-r2 has been started with 2 drives.\n'),
      },
    })
    const said: string[] = []
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts(), m => said.push(m))
    assert.deepEqual(result, {
      code: 'online',
      did: ['assemble:gtonline-r1', 'assemble:gtonline-r2', 'vgchange:gtonline', `mount:${mp}`],
      state: 'healthy',
      mountpoint: mp,
    })
    assert.deepEqual(acts(executor), [
      ['/usr/sbin/mdadm', '--assemble', '--scan', '--no-degraded', '/dev/md/gtonline-r1'],
      ['/usr/sbin/mdadm', '--assemble', '--scan', '--no-degraded', '/dev/md/gtonline-r2'],
      SETTLE_CALL,
      ['/usr/sbin/vgchange', '-ay', 'gtonline'],
      MOUNT_CALL,
    ])
    assert.deepEqual(said, [
      'Assembling band \'gtonline-r1\'',
      'Assembling band \'gtonline-r2\'',
      'Activating the volume',
      `Mounting '${mp}'`,
    ])
  })

  it('(c) G5 — an assemble that exits 2 on an array the fresh read shows ACTIVE counts as done', async () => {
    const executor = world({
      mdstat: [MDSTAT_NONE, MDSTAT_ACTIVE, MDSTAT_ACTIVE, MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_INACTIVE, LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY, findmntMounted(mp)],
      assemble: {
        '/dev/md/gtonline-r1': { stdout: '', stderr: '', exitCode: 2 },
        '/dev/md/gtonline-r2': ok('mdadm: /dev/md/gtonline-r2 has been started with 2 drives.\n'),
      },
    })
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts())
    assert.equal(result.code, 'online')
    // The G5 assemble exited non-zero and changed nothing: it is NOT in `did` (fold F2).
    assert.ok(result.code === 'online' && !result.did.includes('assemble:gtonline-r1'))
    assert.ok(result.code === 'online' && result.did.includes('assemble:gtonline-r2'))
  })

  it('(d) n5 R1 — one band short, FIRST press: checks r1 (3 of 4, need 3) and starts nothing', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
    })
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts())
    assert.deepEqual(result, {
      code: 'needs-confirm',
      did: [],
      bands: [{ band: 1, uuid: UUID_R1, level: 'raid5', devices: 4, need: 3, members: ['/dev/sdc1', '/dev/sdd1', '/dev/sde1'], stale: [], spares: [], kernelName: 'md127' }],
    })
    assert.deepEqual(acts(executor), [SETTLE_CALL], 'no --run, no vgchange, no mount')
    const exams = executor.calls.filter(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--examine' && c.args[1] === '--export').map(c => c.args[2])
    assert.deepEqual(exams, ['/dev/sdc1', '/dev/sdd1', '/dev/sde1'])
  })

  it('(e) n5 R1 confirmed at its member count: --run, a fresh read, vgchange, mount', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1, MDSTAT_ACTIVE, MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE, LVS_INACTIVE, LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY, FINDMNT_EMPTY, findmntMounted(mp)],
      run: { md127: ok('mdadm: started array /dev/md/gtonline-r1\n') },
    })
    const said: string[] = []
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }]), m => said.push(m))
    assert.deepEqual(result, {
      code: 'online',
      did: ['run:gtonline-r1', 'vgchange:gtonline', `mount:${mp}`],
      state: 'healthy',
      mountpoint: mp,
    })
    // Fold F14: a settle and ONE read follow the --run; the healthy band md
    // shows is not auto-read-only, so no --readwrite runs.
    assert.deepEqual(acts(executor), [
      SETTLE_CALL,
      ['/usr/sbin/mdadm', '--run', '/dev/md127'],
      SETTLE_CALL,
      ['/usr/sbin/vgchange', '-ay', 'gtonline'],
      MOUNT_CALL,
    ])
    assert.deepEqual(said, [
      'Starting band \'gtonline-r1\'',
      'Activating the volume',
      `Mounting '${mp}'`,
    ])
  })

  it('(F14) a band md starts BROKEN after --run refuses band-failed, and gets no --readwrite', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1, MDSTAT_N5_R2_BROKEN],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE, LVS_INACTIVE],
      run: { md127: ok('mdadm: started array /dev/md/gtonline-r1\n') },
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-failed')
        assert.match(err.message, /^ANAS started band 'gtonline-r1'\. Cannot bring this pool online: array gtonline-r1 has failed\. Recover the array first\./)
        return true
      },
    )
    assert.deepEqual(acts(executor), [
      SETTLE_CALL,
      ['/usr/sbin/mdadm', '--run', '/dev/md127'],
      SETTLE_CALL,
    ], 'no --readwrite, no vgchange, no mount')
  })

  it('(F15) a confirmed member count that changed asks again with the fresh numbers, and starts nothing', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
    })
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 4 }]))
    assert.deepEqual(result, {
      code: 'needs-confirm',
      did: [],
      bands: [{ band: 1, uuid: UUID_R1, level: 'raid5', devices: 4, need: 3, members: ['/dev/sdc1', '/dev/sdd1', '/dev/sde1'], stale: [], spares: [], kernelName: 'md127' }],
    })
    assert.deepEqual(acts(executor), [SETTLE_CALL], 'no --run')
  })

  it('(f) n5 R2b — 2 of 4 and confirmed: the too-few failure, no --run even when confirmed', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R2B],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_2 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-too-few')
        assert.match(err.message, /^ANAS changed nothing\. md lists 2 devices for band 'gtonline-r1', and 2 of the band's 4 members hold its current state; a raid5 band needs 3 to run\. Reconnect the missing disks\. If they are connected already, stop the partial array with 'mdadm --stop \/dev\/md127' and use Bring online again, so that ANAS assembles the band from all of them\.$/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [SETTLE_CALL])
  })

  it('(H6) a member behind the band\'s event count is stale: never counted, named in the too-few sentence', async () => {
    // n7c W8: md lists the band's three members, and one (brought back late)
    // holds Events 29 while the others hold 32 — md will not start the band
    // from the older one.
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: {
        ...EXAMINE,
        '/dev/sdc1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sdd1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sde1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 29),
      },
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-too-few')
        assert.match(err.message, /^ANAS changed nothing\. md lists 3 devices for band 'gtonline-r1', and 2 of the band's 4 members hold its current state; a raid5 band needs 3 to run\. md lists '\/dev\/sde1' for this band, and it holds an older state of the band \(md will not start the band from it\)\. Reconnect the missing disks\. If they are connected already, stop the partial array with 'mdadm --stop \/dev\/md127' and use Bring online again, so that ANAS assembles the band from all of them\.$/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [SETTLE_CALL], 'no --run on a stale member count')
  })

  it('(H6) a member one event behind the freshest is current, as md itself counts it', async () => {
    // md's rule (kernel md.c super_1_validate, and mdadm): an event count one
    // behind the freshest still starts with the band. So 32/32/31 is three
    // present members: enough to run, and the press is asked to confirm.
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: {
        ...EXAMINE,
        '/dev/sdc1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sdd1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 32),
        '/dev/sde1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4, 31),
      },
      lvs: [LVS_INACTIVE],
    })
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts())
    assert.equal(result.code, 'needs-confirm')
    if (result.code === 'needs-confirm') {
      assert.deepEqual(result.bands[0].members, ['/dev/sdc1', '/dev/sdd1', '/dev/sde1'])
      assert.deepEqual(result.bands[0].stale, [])
    }
  })

  it('(H6) the stale clause names one member or several, and says nothing when there is none', () => {
    assert.equal(staleBandMembersClause([]), '')
    assert.equal(staleBandMembersClause(['/dev/sde1']), 'md lists \'/dev/sde1\' for this band, and it holds an older state of the band (md will not start the band from it)')
    assert.equal(staleBandMembersClause(['/dev/sdc1', '/dev/sde1']), 'md lists \'/dev/sdc1\' and \'/dev/sde1\' for this band, and they hold an older state of the band (md will not start the band from it)')
  })

  it('(H7) a member md lists whose examine fails is unreadable, never "no member"', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: {
        ...EXAMINE,
        '/dev/sdd1': { stdout: '', stderr: 'mdadm: No md superblock detected on /dev/sdd1.', exitCode: 1 },
      },
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'member-unreadable')
        assert.match(err.message, /^ANAS changed nothing\. ANAS could not read the md superblock of '\/dev\/sdd1', which md lists as a member of band 'gtonline-r1' \(mdadm: No md superblock detected on \/dev\/sdd1\)\. Check the disk \('mdadm --examine \/dev\/sdd1'\), then use Bring online again\.$/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [SETTLE_CALL], 'no --run when a member cannot be read')
  })

  it('(G1) a hot spare is never counted as a member: 2 data + spare of 4 is too few, no --run', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      roles: { '/dev/sde1': '   Device Role : spare\n' },
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-too-few')
        assert.match(err.message, /md lists 3 devices for band 'gtonline-r1', and 2 of the band's 4 members hold its current state; a raid5 band needs 3 to run\. md also lists the band's hot spare '\/dev\/sde1', which holds no data\./)
        return true
      },
    )
    assert.deepEqual(acts(executor), [SETTLE_CALL], 'no --run on the spare-inflated count')
  })

  it('(G1) 3 data + the band\'s spare of 4: the confirm counts 3 and names the spare', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1_ALL_FOUR],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      roles: { '/dev/sde1': '   Device Role : spare\n' },
      lvs: [LVS_INACTIVE],
    })
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts())
    assert.deepEqual(result, {
      code: 'needs-confirm',
      did: [],
      bands: [{ band: 1, uuid: UUID_R1, level: 'raid5', devices: 4, need: 3, members: ['/dev/sdb1', '/dev/sdc1', '/dev/sdd1'], stale: [], spares: ['/dev/sde1'], kernelName: 'md127' }],
    })
  })

  it('(G1) 4 data + a spare md lists (five devices): all 4 members, never "5 of the 4"', async () => {
    const executor = world({
      mdstat: [MDSTAT_FIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: {
        ...EXAMINE,
        '/dev/sdf1': examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', 4),
      },
      roles: { '/dev/sdf1': '   Device Role : spare\n' },
      lvs: [LVS_INACTIVE],
    })
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts())
    assert.equal(result.code, 'needs-confirm')
    if (result.code === 'needs-confirm') {
      assert.equal(result.bands[0].members.length, 4)
      assert.deepEqual(result.bands[0].spares, ['/dev/sdf1'])
    }
  })

  it('two current devices that claim one place, or a place the band does not have, refuse before any --run', async () => {
    for (const [role, said] of [
      ['   Device Role : Active device 0\n', /'\/dev\/sdd1' claims place 0 of band 'gtonline-r1', which another device md lists claims too, so ANAS does not count the band's members\./],
      ['   Device Role : Active device 9\n', /'\/dev\/sdd1' claims place 9 of band 'gtonline-r1', which has 4 places, so ANAS does not count the band's members\./],
    ] as const) {
      const executor = world({
        mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1],
        details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
        examines: EXAMINE,
        roles: { '/dev/sdc1': '   Device Role : Active device 0\n', '/dev/sdd1': role },
        lvs: [LVS_INACTIVE],
      })
      await assert.rejects(
        bringAhrPoolOnline(executor, 'gtonline', opts()),
        (err: unknown) => {
          assert.ok(err instanceof AhrOnlineError)
          assert.equal(err.code, 'band-hand-recovery')
          assert.match(err.message, said)
          return true
        },
      )
      assert.ok(!executor.calls.some(c => c.args.includes('--run')), 'no --run')
    }
  })

  it('(G1) a member whose role is neither active nor spare refuses member-unreadable, naming the role', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      roles: { '/dev/sdd1': '   Device Role : Replacement device 1\n' },
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'member-unreadable')
        assert.match(err.message, /^ANAS changed nothing\. ANAS could not tell what '\/dev\/sdd1' is in band 'gtonline-r1' \(mdadm --examine says: Replacement device 1\)\. Check the disk \('mdadm --examine \/dev\/sdd1'\), then use Bring online again\.$/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [SETTLE_CALL])
  })

  it('(G1) a role read that fails refuses member-unreadable, quoting what failed', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      roles: { '/dev/sdd1': fail('mdadm: cannot open /dev/sdd1: Input/output error', 1) },
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'member-unreadable')
        assert.match(err.message, /could not tell what '\/dev\/sdd1' is in band 'gtonline-r1' \(mdadm --examine says: mdadm: cannot open \/dev\/sdd1: Input\/output error\)/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [SETTLE_CALL])
  })

  it('(G1) the spare clause names one spare or several, and says nothing when there is none', () => {
    assert.equal(spareBandMembersClause([]), '')
    assert.equal(spareBandMembersClause(['/dev/sdf1']), 'md also lists the band\'s hot spare \'/dev/sdf1\', which holds no data')
    assert.equal(spareBandMembersClause(['/dev/sdd1', '/dev/sdf1']), 'md also lists the band\'s hot spares \'/dev/sdd1\' and \'/dev/sdf1\', which hold no data')
  })

  it('(H8) an assemble that exits 0 but leaves the band absent is not claimed as "ANAS assembled"', async () => {
    const executor = world({
      mdstat: [MDSTAT_ONLY_R1_INACTIVE, MDSTAT_ONLY_R1_INACTIVE],
      details: { md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      assemble: { '/dev/md/gtonline-r2': ok('mdadm: /dev/md/gtonline-r2 has been started with 2 drives.\n') },
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-absent')
        assert.match(err.message, /^ANAS changed nothing\. md found no member of band 'gtonline-r2'\./)
        assert.ok(!err.message.includes('assemble'), 'the exit-0 assemble that assembled nothing is not claimed')
        return true
      },
    )
  })

  it('(g) an inactive band whose members are not all spares: hand recovery, nothing started', async () => {
    const executor = world({
      mdstat: [MDSTAT_INACTIVE_NOT_SPARE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-hand-recovery')
        assert.match(err.message, /md does not list every member of it as a spare \(md lists: sdc1, sdd1, sde1\)/)
        // Fold F3 + H9: the way out names the commands, never the view's steps.
        assert.match(err.message, /ANAS starts only a band md lists with every member as a spare\. Look at it with 'mdadm --detail \/dev\/md127' and 'mdadm --examine \/dev\/sdc1'\. To have ANAS assemble it again from its disks, stop it with 'mdadm --stop \/dev\/md127', then use Bring online again\.$/)
        assert.ok(!err.message.includes('ANAS does not start this band'))
        assert.ok(!err.message.includes('the Hybrid RAID view names the steps'))
        return true
      },
    )
    assert.deepEqual(acts(executor), [SETTLE_CALL])
  })

  it('cr5.mt: a mountpoint that does not answer is "could not check" (an unreadable state), never a refused path; nothing is mounted', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
    })
    answerLinkProbes(executor, 'real', new Map([[mp, STAT_TIMED_OUT]]))
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'mount-unreadable')
        assert.match(err.message, /^ANAS changed nothing\. ANAS could not check mountpoint '.*gtonline': /)
        assert.match(err.message, /check the mounts on that path, then try again\.$/)
        assert.ok(!err.message.includes('system or protected path'))
        return true
      },
    )
    assert.deepEqual(acts(executor), [])
  })

  it('(h) no fstab line of the pool\'s own: bands and volume are up, the failure says so and names the copy', async () => {
    await writeFile(fstabPath, '# nothing for any AHR pool\n')
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'fstab-no-line')
        assert.match(err.message, /^ANAS changed nothing\. '.*' has no active line for the pool, and ANAS never invents a mount\. /)
        assert.match(err.message, /Write the pool's line back by hand \(its device is '\/dev\/gtonline\/gtonline-vol'\), then use Bring online again\.$/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [], 'no mount ran')
  })

  it('(h) when the writer\'s copy exists, the sentence names it', async () => {
    await writeFile(fstabPath, '# nothing for any AHR pool\n')
    await writeFile(`${fstabPath}.bak`, `${LV_PATH} ${mp} btrfs nofail,subvol=@data 0 0\n`)
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        // backupPathFor resolves the symlink rule's target (a realpath of the
        // temp path), so the copy's exact directory is not the literal test
        // path — the sentence's shape and the `.bak` suffix are the point.
        assert.match(err.message, /ANAS's previous copy of the file, '.*\.bak', holds the pool's line; copy it back, then use Bring online again\.$/)
        return true
      },
    )
  })

  it('(H10) a backup that reads but holds no line for the pool: write the line by hand, never "recover it from" the copy', async () => {
    // n7a: the backup was readable, and the sentence still claimed the line
    // could be recovered from it.
    await writeFile(fstabPath, '# nothing for any AHR pool\n')
    await writeFile(`${fstabPath}.bak`, '# a comment only\n')
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'fstab-no-line')
        assert.match(err.message, /Write the pool's line back by hand \(its device is '\/dev\/gtonline\/gtonline-vol'\), then use Bring online again\.$/)
        assert.ok(!err.message.includes('recovered from'))
        return true
      },
    )
  })

  it('(i) already online: `already-online` and no command other than reads', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      findmnt: [findmntMounted(mp)],
    })
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts())
    assert.deepEqual(result, { code: 'already-online' })
    assert.deepEqual(acts(executor), [])
  })

  it('(j) mdadm.conf unreadable: the refusal runs nothing', async () => {
    await rm(confPath)
    await mkdir(confPath) // EISDIR on read
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'conf-unreadable')
        assert.match(err.message, /^ANAS changed nothing\. ANAS could not read '.*' \(EISDIR\), so it cannot tell which bands pool 'gtonline' owns\. Fix that file, then use Bring online again\.$/)
        return true
      },
    )
    assert.deepEqual(executor.calls, [])
  })

  it('(k) a settle that fails stops the act before any --run', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
      settle: fail('udevadm: settle timed out', 1),
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'settle-failed')
        return true
      },
    )
    assert.deepEqual(acts(executor), [SETTLE_CALL])
  })

  it('(k) a re-read that cannot see stops the act before any --run', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1, fail('cat: /proc/mdstat: Input/output error', 1)],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'reread-failed')
        return true
      },
    )
    assert.deepEqual(acts(executor), [SETTLE_CALL])
  })

  it('an ACTIVE band md left (auto-read-only) is set read-write before the volume step', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE_AUTO_RO],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_INACTIVE, LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY, findmntMounted(mp)],
      readwrite: { md127: ok('') },
    })
    const result = await bringAhrPoolOnline(executor, 'gtonline', opts())
    assert.deepEqual(result, {
      code: 'online',
      did: ['readwrite:gtonline-r1', 'vgchange:gtonline', `mount:${mp}`],
      state: 'healthy',
      mountpoint: mp,
    })
    assert.deepEqual(acts(executor), [
      ['/usr/sbin/mdadm', '--readwrite', '/dev/md127'],
      ['/usr/sbin/vgchange', '-ay', 'gtonline'],
      MOUNT_CALL,
    ])
  })

  it('a pool with no pin and no row is not found, with nothing run', async () => {
    await writeFile(confPath, '')
    const executor = world({ mdstat: [MDSTAT_NONE] })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'not-found')
        return true
      },
    )
    assert.deepEqual(acts(executor), [])
  })

  it('(F11) no fstab line refuses before the first act', async () => {
    await writeFile(fstabPath, '# nothing for any AHR pool\n')
    const executor = world({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'fstab-no-line')
        assert.match(err.message, /^ANAS changed nothing\. '.*' has no active line for the pool, and ANAS never invents a mount\. /)
        return true
      },
    )
    assert.deepEqual(acts(executor), [], 'no assemble, no settle, no mount')
  })

  it('(F12) a band the row marks failed refuses at S0, before any assemble', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R2_BROKEN],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-failed')
        assert.match(err.message, /^ANAS changed nothing\. Cannot bring this pool online: array gtonline-r1 has failed\. Recover the array first\./)
        return true
      },
    )
    assert.deepEqual(acts(executor), [], 'no assemble, no settle, no vgchange')
  })

  it('(H3) bands running and no logical volume: volume-missing refuses at S0, before any --readwrite', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE_AUTO_RO],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_NONE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'volume-missing')
        assert.match(err.message, /^ANAS changed nothing\. LVM shows no logical volume 'gtonline-vol' in volume group 'gtonline', so there is no volume to activate\. Check 'lvs' in 'gtonline' on the node, then use Bring online again\.$/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [], 'no --readwrite, no vgchange, no mount')
  })

  it('(H4) with the volume inactive, a fstab holding only other devices\' lines refuses fstab-no-line before any act', async () => {
    await writeFile(fstabPath, FSTAB_N7B)
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_INACTIVE],
    })
    // The volume is down, so its own path does not resolve; the node's root
    // and ESP do, and neither is the pool's volume (t/cr5/captures/n7f.txt).
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', LV_PATH], result: fail('realpath: /dev/gtonline/gtonline-vol: No such file or directory') })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-partuuid/72b15c20-a4f1-4a48-a54e-bb8aa2c7a129'], result: ok('/dev/sda1\n') })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-partuuid/b472bf42-11d9-4d54-8279-96e3c24e2c18'], result: ok('/dev/sda2\n') })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'fstab-no-line')
        assert.match(err.message, /^ANAS changed nothing\. '.*' has no active line for the pool/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [], 'no vgchange, no mount')
  })

  it('(F13) no pin and no row is not-found, whatever md lists', async () => {
    await writeFile(confPath, '')
    const executor = world({ mdstat: [MDSTAT_ONLY_R1_INACTIVE], details: { md127: EXPORT_R1_INACTIVE_3 } })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'not-found')
        assert.match(err.message, /^ANAS changed nothing\. ANAS finds no Hybrid RAID pool 'gtonline': no pool has that name and '.*' pins no band of it\. Check the name\.$/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [])
  })

  it('(G6) a --run that fails on the only band: the clause says ANAS tried to start it, never "changed nothing"', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
      run: { md127: fail('mdadm: /dev/md127: cannot continue array operation: device or resource busy', 1) },
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'run-failed')
        assert.match(err.message, /^ANAS tried to start band 'gtonline-r1'\. 'mdadm --run \/dev\/md127' failed for band 'gtonline-r1': /)
        // H9 (n7d/n7e): the way on is to stop the array, then let ANAS assemble it from all its disks.
        assert.match(err.message, /stop it with 'mdadm --stop \/dev\/md127', then use Bring online again\.$/)
        return true
      },
    )
  })

  /** The n5 R1 inactive band with every member's examine answered by `text`. */
  function reasonWorld(text: string) {
    return world({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: {
        '/dev/sdc1': text,
        '/dev/sdd1': text,
        '/dev/sde1': text,
      },
      lvs: [LVS_INACTIVE],
    })
  }

  it('(F4) band-need-unknown reason: no member answered with this band\'s UUID', async () => {
    const executor = reasonWorld(examineOf('other:x-r1', 'aaaaaaaa:bbbbbbbb:cccccccc:dddddddd', 'raid5', 4))
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-need-unknown')
        assert.match(err.message, /\(no member md lists answered 'mdadm --examine' with this band's UUID\)/)
        return true
      },
    )
  })

  it('(F4) band-need-unknown reason: the level is one ANAS does not start', async () => {
    const executor = reasonWorld(examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid10', 4))
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-need-unknown')
        assert.match(err.message, /\(the level is 'raid10', which ANAS does not start\)/)
        return true
      },
    )
  })

  it('(F4) band-need-unknown reason: a member\'s superblock gave no device count', async () => {
    const executor = reasonWorld(examineOf('anas-pve:gtonline-r1', UUID_R1, 'raid5', null))
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-need-unknown')
        assert.match(err.message, /\(a member's superblock gave no device count\)/)
        return true
      },
    )
  })

  it('(G7) a member with no event count says the need IS known and names that device in the way out', async () => {
    const noEvents = `MD_LEVEL=raid5
MD_DEVICES=4
MD_NAME=anas-pve:gtonline-r1
MD_UUID=${UUID_R1}
`
    const executor = world({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: { ...EXAMINE, '/dev/sde1': noEvents },
      lvs: [LVS_INACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'band-need-unknown')
        assert.match(err.message, /^ANAS changed nothing\. A member's superblock gave no event count \('\/dev\/sde1'\), so ANAS cannot tell which members of band 'gtonline-r1' are current\. Look at it with 'mdadm --detail \/dev\/md127' and 'mdadm --examine \/dev\/sde1'\./)
        return true
      },
    )
  })

  it('(F6) mount fails "already mounted": the sentence never says the pool is not mounted', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      mount: fail(`mount: ${mp}: /dev/gtonline/gtonline-vol already mounted on ${mp}.`, 32),
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'mount-failed')
        assert.match(err.message, /^ANAS changed nothing\. mount could not mount the pool at '.*': .*already mounted on .*\. Look at the pool's line in '.*' and at 'findmnt .*', then use Bring online again\.$/)
        assert.ok(!err.message.includes('..'), 'never a doubled period')
        assert.ok(!err.message.includes('the pool is not mounted'))
        return true
      },
    )
  })

  it('(F7) no line and an unreadable backup: the sentence says to write the line by hand', async () => {
    await writeFile(fstabPath, '# nothing for any AHR pool\n')
    await mkdir(`${fstabPath}.bak`)
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
    })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'fstab-no-line')
        assert.match(err.message, /Write the pool's line back by hand \(its device is '\/dev\/gtonline\/gtonline-vol'\), then use Bring online again\.$/)
        return true
      },
    )
  })

  it('(F9) an md array unread on the S5 read: final-read-failed, after the mount', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY, findmntMounted(mp)],
    })
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), results: [ok(EXPORT_R1_ACTIVE), fail('mdadm: cannot open /dev/md127: Device or resource busy', 1)] })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'final-read-failed')
        assert.match(err.message, /^ANAS mounted the pool at '.*'\. ANAS could not read the pool again to confirm its state \('mdadm --detail' could not read \/dev\/md127\)\. Look at the Hybrid RAID view before relying on it\.$/)
        return true
      },
    )
    assert.deepEqual(acts(executor), [MOUNT_CALL], 'the mount was the only act')
  })

  it('(F17) an assemble whose process rejects answers command-unanswered', async () => {
    const executor = world({ mdstat: [MDSTAT_NONE] })
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: ['--assemble', '--scan', '--no-degraded', '/dev/md/gtonline-r1'], throws: new Error('spawn EACCES') })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'command-unanswered')
        assert.match(err.message, /^ANAS ran 'mdadm --assemble --scan --no-degraded \/dev\/md\/gtonline-r1' and got no answer \(spawn EACCES\), so ANAS does not know whether it took effect\. Look at the Hybrid RAID view, then use Bring online again\.$/)
        return true
      },
    )
  })

  it('(F17) a --run whose process rejects answers command-unanswered', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1, MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
    })
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: ['--run', '/dev/md127'], throws: new Error('deadline exceeded after 30000ms') })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts([{ uuid: UUID_R1, members: 3 }])),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'command-unanswered')
        assert.match(err.message, /ANAS ran 'mdadm --run \/dev\/md127' and got no answer/)
        return true
      },
    )
  })

  it('(F17) a --readwrite whose process rejects answers command-unanswered', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE_AUTO_RO],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_INACTIVE],
    })
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: ['--readwrite', '/dev/md127'], throws: new Error('spawn EIO') })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'command-unanswered')
        assert.match(err.message, /ANAS ran 'mdadm --readwrite \/dev\/md127' and got no answer/)
        return true
      },
    )
  })

  it('(F17) a vgchange whose process rejects answers command-unanswered', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_INACTIVE],
    })
    executor.prependFixture({ command: '/usr/sbin/vgchange', args: ['-ay', 'gtonline'], throws: new Error('spawn EACCES') })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'command-unanswered')
        assert.match(err.message, /ANAS ran 'vgchange -ay gtonline' and got no answer/)
        return true
      },
    )
  })

  it('(F17) an examine whose process rejects answers command-unanswered', async () => {
    const executor = world({
      mdstat: [MDSTAT_N5_R1],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_INACTIVE_3 },
      examines: EXAMINE,
      lvs: [LVS_INACTIVE],
    })
    executor.prependFixture({ command: '/usr/sbin/mdadm', args: mdadmExamineExportArgs('/dev/sdc1'), throws: new Error('spawn EIO') })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'command-unanswered')
        assert.match(err.message, /ANAS ran 'mdadm --examine --export \/dev\/sdc1' and got no answer/)
        return true
      },
    )
  })

  it('(F9) the S5 topology read fails after the mount: final-read-failed, naming the mount', async () => {
    const executor = world({
      mdstat: [MDSTAT_ACTIVE],
      details: { md126: EXPORT_R2_ACTIVE, md127: EXPORT_R1_ACTIVE },
      lvs: [LVS_ACTIVE],
      findmnt: [FINDMNT_EMPTY, findmntMounted(mp)],
    })
    executor.prependFixture({ command: '/usr/sbin/vgs', args: [...VGS_ARGS], results: [ok(VGS_JSON), fail('  Volume group "gtonline" not found', 5)] })
    await assert.rejects(
      bringAhrPoolOnline(executor, 'gtonline', opts()),
      (err: unknown) => {
        assert.ok(err instanceof AhrOnlineError)
        assert.equal(err.code, 'final-read-failed')
        assert.match(err.message, /^ANAS mounted the pool at '.*'\. ANAS could not read the pool again to confirm its state \(vgs exited 5: .*\)\. Look at the Hybrid RAID view before relying on it\.$/)
        return true
      },
    )
  })
})
