import type { ReadMdArray, UnreadMdArray } from '../ahr-md.js'
import type { MdadmPin } from '../mdadm-conf-owner.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { mdadmExamineExportArgs, parseMdadmDetailExport } from '../../parsers/mdadm-detail.js'
import { parseMdstat } from '../../parsers/mdstat.js'
import { bandRunNeed, examineMember, pinnedBandsNotRunning, pinnedBandsState } from '../ahr-identity.js'
import { AhrTopologyUnreadableError } from '../ahr-md.js'

/**
 * cr5.on decision B — `pinnedBandsNotRunning`, the ONE owner of "which
 * mdadm.conf-pinned bands is md not running". Every mdstat block and every
 * `mdadm --detail --export` block below is COPIED from the 2026-12-10 stunt-node
 * captures (t/cr5/captures); the ARRAY pins are the lines ANAS writes for the
 * same pool, carrying the captured names and UUIDs (the captures do not include
 * mdadm.conf itself).
 */

const UUID_R1 = 'ecb89235:d80cb00c:cbafbee6:23e0aeba'
const UUID_R2 = '596b55ba:985b6124:24a87fad:a40a78cb'

const PINS: MdadmPin[] = [
  { device: '/dev/md/gtonline-r1', uuid: UUID_R1 },
  { device: '/dev/md/gtonline-r2', uuid: UUID_R2 },
]

/** The two `--detail --export` blocks of the pool's ACTIVE state — n4, "inactive all-spares: what the reads see". */
const EXPORT_N4_R1 = `MD_DEVICES=3
MD_METADATA=1.2
MD_UUID=${UUID_R1}
MD_DEVNAME=gtonline-r1
MD_NAME=anas-pve:gtonline-r1
MD_DEVICE_dev_sdd1_ROLE=spare
MD_DEVICE_dev_sdd1_DEV=/dev/sdd1
MD_DEVICE_dev_sdc1_ROLE=spare
MD_DEVICE_dev_sdc1_DEV=/dev/sdc1
MD_DEVICE_dev_sdb1_ROLE=spare
MD_DEVICE_dev_sdb1_DEV=/dev/sdb1
`
const EXPORT_N4_R2 = `MD_DEVICES=1
MD_METADATA=1.2
MD_UUID=${UUID_R2}
MD_DEVNAME=gtonline-r2
MD_NAME=anas-pve:gtonline-r2
MD_DEVICE_dev_sdd2_ROLE=spare
MD_DEVICE_dev_sdd2_DEV=/dev/sdd2
`

/** n5 R1: the pool with HOT7 gone — r1 assembled but not started, r2 started. */
const MDSTAT_N5_R1 = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk

md127 : inactive sdc1[1](S) sdd1[4](S) sde1[2](S)
      6276079 blocks super 1.2

unused devices: <none>
`

/** n5 R1's `mdadm --detail --export /dev/md127`. */
const EXPORT_N5_R1 = `MD_DEVICES=3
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

/** n4: both bands assembled from too few members and not started (every member a spare). */
const MDSTAT_N4 = `md126 : inactive sdd2[1](S)
      2093039 blocks super 1.2
md127 : inactive sdb1[0](S) sdd1[4](S) sdc1[1](S)
      6276063 blocks super 1.2
`

/** Pair the parsed mdstat entries with their parsed export blocks (kernel name → export text). */
function mdRead(mdstatText: string, exports: Record<string, string>): { read: ReadMdArray[], unread: UnreadMdArray[] } {
  return {
    read: parseMdstat(mdstatText).map(mdstat => ({ mdstat, detail: parseMdadmDetailExport(exports[mdstat.kernelName] ?? '') })),
    unread: [],
  }
}

describe('pinnedBandsNotRunning (cr5.on decision B)', () => {
  it('n5 R1: one band inactive beside a running one — only the inactive band is claimed', () => {
    // md126 (r2) is running: a read array with its UUID that mdstat says is
    // active makes no claim. md127 (r1) is assembled-not-started: the claim
    // carries the member devices its detail lists (n5 R1's export block).
    const claim = pinnedBandsNotRunning(PINS, mdRead(MDSTAT_N5_R1, {
      // n5 R1 carries no export block for md126; n4's block for the same
      // array supplies its UUID (the only field this rule reads from a
      // RUNNING band, which it then skips).
      md126: EXPORT_N4_R2,
      md127: EXPORT_N5_R1,
    }))
    assert.deepEqual(claim.get('gtonline'), [{
      band: 1,
      device: '/dev/md/gtonline-r1',
      uuid: UUID_R1,
      shape: 'inactive',
      members: ['/dev/sde1', '/dev/sdd1', '/dev/sdc1'],
    }])
  })

  it('n4: both bands inactive and all-spares — both are claimed, bands ascending', () => {
    const claim = pinnedBandsNotRunning(PINS, mdRead(MDSTAT_N4, { md126: EXPORT_N4_R2, md127: EXPORT_N4_R1 }))
    assert.deepEqual(claim.get('gtonline'), [
      { band: 1, device: '/dev/md/gtonline-r1', uuid: UUID_R1, shape: 'inactive', members: ['/dev/sdd1', '/dev/sdc1', '/dev/sdb1'] },
      { band: 2, device: '/dev/md/gtonline-r2', uuid: UUID_R2, shape: 'inactive', members: ['/dev/sdd2'] },
    ])
  })

  it('n1 N3b: both bands stopped (no array in mdstat) — both are claimed absent', () => {
    // `mdadm --stop` of both bands leaves no array block in /proc/mdstat (G4:
    // the list answers {"data":[]} while the pins remain).
    const claim = pinnedBandsNotRunning(PINS, { read: [], unread: [] })
    assert.deepEqual(claim.get('gtonline'), [
      { band: 1, device: '/dev/md/gtonline-r1', uuid: UUID_R1, shape: 'absent', members: [] },
      { band: 2, device: '/dev/md/gtonline-r2', uuid: UUID_R2, shape: 'absent', members: [] },
    ])
  })

  it('the same UUID live twice: an active array wins over an earlier inactive one', () => {
    // A stale superblock reassembly leaves two arrays carrying one UUID. R3:
    // a band is running when ANY read array with its UUID is active — the
    // first array seen must not decide it.
    const mdstat = (inactiveFirst: boolean) => inactiveFirst
      ? `md127 : inactive sdc1[1](S) sdd1[4](S) sde1[2](S)
      6276079 blocks super 1.2
md126 : active raid5 sdb1[0] sdd1[4] sde1[2] sdc1[1]
      6274560 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/4] [UUUU]
`
      : `md126 : active raid5 sdb1[0] sdd1[4] sde1[2] sdc1[1]
      6274560 blocks super 1.2 level 5, 512k chunk, algorithm 2 [4/4] [UUUU]
md127 : inactive sdc1[1](S) sdd1[4](S) sde1[2](S)
      6276079 blocks super 1.2
`
    for (const inactiveFirst of [true, false]) {
      const md = mdRead(mdstat(inactiveFirst), { md126: EXPORT_N5_R1, md127: EXPORT_N5_R1 })
      assert.equal(pinnedBandsNotRunning([PINS[0]!], md).get('gtonline'), undefined, `inactiveFirst=${inactiveFirst}`)
    }
  })

  it('a pin with no UUID (or a malformed one) makes no claim', () => {
    const claim = pinnedBandsNotRunning([
      { device: '/dev/md/gtonline-r1', uuid: UUID_R1 },
      { device: '/dev/md/gtonline-r2' },
      { device: '/dev/md/gtonline-r3', uuid: 'not-a-uuid' },
    ], { read: [], unread: [] })
    assert.deepEqual(claim.get('gtonline'), [
      { band: 1, device: '/dev/md/gtonline-r1', uuid: UUID_R1, shape: 'absent', members: [] },
    ])
  })

  it('an unread array silences an ABSENT claim, never an inactive one it saw', () => {
    const unread: UnreadMdArray[] = [{
      mdstat: { kernelName: 'md128', active: false } as UnreadMdArray['mdstat'],
      error: new AhrTopologyUnreadableError('mdadm --detail --export /dev/md128', 1, 'injected'),
    }]
    const read = mdRead(MDSTAT_N5_R1, { md126: EXPORT_N4_R2, md127: EXPORT_N5_R1 }).read
    // r1 is inactive in the read → still a claim. r2 (running) makes none.
    // A third pinned band r3 is nowhere in the read → no claim: md128, unread,
    // may be it.
    const pins: MdadmPin[] = [...PINS, { device: '/dev/md/gtonline-r3', uuid: '11111111:22222222:33333333:44444444' }]
    const claim = pinnedBandsNotRunning(pins, { read, unread })
    assert.deepEqual(claim.get('gtonline')?.map(b => b.band), [1])
  })

  it('an absent or unreadable conf (no pins) is an empty result; a duplicated pin claims once', () => {
    assert.equal(pinnedBandsNotRunning([], { read: [], unread: [] }).size, 0)
    const dup = pinnedBandsNotRunning([PINS[0]!, PINS[0]!], { read: [], unread: [] })
    assert.deepEqual(dup.get('gtonline')?.map(b => b.band), [1])
  })
})

describe('bandRunNeed (cr5.on A2)', () => {
  // n5 R0: `mdadm --examine --export` of a member of each band answered
  // MD_LEVEL=raid5, MD_DEVICES=4 and MD_LEVEL=raid1, MD_DEVICES=2 — the FULL
  // configured counts, which is what the rule reads.
  it('raid1 runs on 1, raid5 on n-1, raid6 on n-2; any other level or count is unknown', () => {
    assert.equal(bandRunNeed('raid1', 2), 1)
    assert.equal(bandRunNeed('raid5', 4), 3)
    assert.equal(bandRunNeed('raid6', 5), 3)
    assert.equal(bandRunNeed('raid0', 4), null)
    assert.equal(bandRunNeed('linear', 4), null)
    assert.equal(bandRunNeed(null, 4), null)
    assert.equal(bandRunNeed('raid5', null), null)
    assert.equal(bandRunNeed('raid5', 0), null)
  })

  it('n5 R0: examineMember carries MD_LEVEL and MD_DEVICES beside the identity', async () => {
    // Copied from t/cr5/captures/n5.txt, section "R0 examine of one member of
    // each band" (the raid5 member block, verbatim).
    const N5_R0_RAID5 = `MD_LEVEL=raid5
MD_DEVICES=4
MD_NAME=anas-pve:gtonline-r1
MD_ARRAY_SIZE=6.43GB
MD_UUID=${UUID_R1}
MD_UPDATE_TIME=1796950831
MD_DEV_UUID=a72ff432:a955d5a6:c97f5587:2de2134b
MD_EVENTS=29
`
    const executor = new MockExecutor()
    executor.addFixture({
      command: '/usr/sbin/mdadm',
      args: mdadmExamineExportArgs('/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT9-part1'),
      result: { stdout: N5_R0_RAID5, stderr: '', exitCode: 0 },
    })
    const member = await examineMember(executor, '/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT9-part1')
    assert.deepEqual(member, { outcome: 'answered', uuid: UUID_R1, name: 'anas-pve:gtonline-r1', level: 'raid5', devices: 4, events: 29 })
    assert.equal(member.outcome === 'answered' ? bandRunNeed(member.level, member.devices) : null, 3)
  })

  it('a member with no md superblock answers nulls, so the need stays unknown', async () => {
    const executor = new MockExecutor()
    executor.addFixture({ command: '/usr/sbin/mdadm', args: mdadmExamineExportArgs('/dev/sdz1'), result: { stdout: '', stderr: 'mdadm: No md superblock detected on /dev/sdz1.', exitCode: 1 } })
    const member = await examineMember(executor, '/dev/sdz1')
    assert.deepEqual(member, { outcome: 'failed', failure: { stderr: 'mdadm: No md superblock detected on /dev/sdz1.', exitCode: 1 } })
  })

  it('pinnedBandsState carries the live array row for an INACTIVE band (n5 R1), and the API projection never leaks it', () => {
    const md = mdRead(MDSTAT_N5_R1, { md126: EXPORT_N4_R2, md127: EXPORT_N5_R1 })
    const band = pinnedBandsState(PINS, md).get('gtonline')?.[0]
    assert.equal(band?.shape, 'inactive')
    assert.equal(band?.live?.mdstat.kernelName, 'md127', 'the kernel handle a --run names')
    assert.deepEqual(band?.live?.mdstat.members.map(m => m.spare), [true, true, true])
    assert.deepEqual(pinnedBandsNotRunning(PINS, md).get('gtonline')?.[0], {
      band: 1,
      device: '/dev/md/gtonline-r1',
      uuid: UUID_R1,
      shape: 'inactive',
      members: ['/dev/sde1', '/dev/sdd1', '/dev/sdc1'],
    })
  })
})
