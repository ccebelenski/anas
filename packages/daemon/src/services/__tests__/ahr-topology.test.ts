import type { AhrPool } from '@anas/shared'
import type { AhrTopology, AhrUnreadablePool } from '../ahr-topology.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { btrfsUsageArgs } from '../../parsers/btrfs-usage.js'
import { dmsetupStatusArgs } from '../../parsers/dmsetup.js'
import { LVS_ARGS, PVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { mdadmDetailExportArgs } from '../../parsers/mdadm-detail.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { isPvUnderSized, PV_UNDERSIZE_MARGIN_BYTES } from '../ahr-layout.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS, ahrPoolHolding, ahrPoolNamed, AhrPoolUnreadableError, ahrTopologyPoolHolding, ahrTopologyPoolMountedAt, AhrTopologyUnreadableError, allAhrPools, buildAhrPoolBriefs, buildAhrWarnings, notMountedAdvisory, readAhrPools, readAhrTopology, withExpansionIntent } from '../ahr-topology.js'
import { detailFails, healthyExecutor, loadFixture, noAhrArrayExecutor, ok, rawRows, TWO_POOL_CONF, TWO_POOL_INJECTED, twoPoolExecutor, twoPoolFindmnt } from './ahr-test-support.js'

const HOT1 = 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT1'
const HOT2 = 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT2'
const HOT3 = 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT3'

// ---- Hot-spare world (§11): ahr0 + a 2 GiB spare disk sde (HOT4) -----------

const HOT4 = 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT4'

/** lsblk-ahr0.json + the spare disk sde with its two labeled band slices. */
function lsblkWithSpare(): string {
  const tree = JSON.parse(loadFixture('lsblk-ahr0.json')) as { blockdevices: unknown[] }
  tree.blockdevices.push({
    name: 'sde',
    size: 2147483648,
    type: 'disk',
    fstype: null,
    mountpoint: null,
    partlabel: null,
    model: 'QEMU HARDDISK',
    serial: 'ANAS_HOT4',
    children: [
      { name: 'sde1', size: 1072693248, type: 'part', fstype: 'linux_raid_member', mountpoint: null, partlabel: 'ahr0-d4-b1' },
      { name: 'sde2', size: 536854016, type: 'part', fstype: 'linux_raid_member', mountpoint: null, partlabel: 'ahr0-d4-b2' },
    ],
  })
  return JSON.stringify(tree)
}

const BY_ID_WITH_SPARE = `${loadFixture('disk-by-id-ahr.txt').trimEnd()}
lrwxrwxrwx 1 root root   9 Jul 23 10:00 ${HOT4} -> ../../sde
lrwxrwxrwx 1 root root  10 Jul 23 10:00 ${HOT4}-part1 -> ../../sde1
lrwxrwxrwx 1 root root  10 Jul 23 10:00 ${HOT4}-part2 -> ../../sde2
`

/** mdstat-clean with sde's slices attached as (S) spares to both arrays. */
const MDSTAT_WITH_SPARE = [
  'Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear] ',
  'md126 : active raid1 sde2[2](S) sdd2[1] sdc2[0]',
  '      523200 blocks super 1.2 [2/2] [UU]',
  '',
  'md127 : active raid5 sde1[4](S) sdd1[3] sdc1[1] sdb1[0]',
  '      2089984 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]',
  '',
  'unused devices: <none>',
].join('\n')

/** The consumed-spare shape (§11): sde1 rebuilt IN, sdb1 still attached (F). */
const MDSTAT_SPARE_CONSUMED = [
  'Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear] ',
  'md126 : active raid1 sde2[2](S) sdd2[1] sdc2[0]',
  '      523200 blocks super 1.2 [2/2] [UU]',
  '',
  'md127 : active raid5 sde1[4] sdd1[3] sdc1[1] sdb1[0](F)',
  '      2089984 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]',
  '',
  'unused devices: <none>',
].join('\n')

/** Mid-failover: md is rebuilding onto the spare, the faulty slot remains. */
const MDSTAT_SPARE_REBUILDING = [
  'Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear] ',
  'md126 : active raid1 sde2[2](S) sdd2[1] sdc2[0]',
  '      523200 blocks super 1.2 [2/2] [UU]',
  '',
  'md127 : active raid5 sde1[4] sdd1[3] sdc1[1] sdb1[0](F)',
  '      2089984 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/2] [_UU]',
  '      [>....................]  recovery =  1.9% (20472/1044992) finish=0.8min speed=20472K/sec',
  '',
  'unused devices: <none>',
].join('\n')

// ---- The pve5 world: two real pools in one mdstat ---------------------------
// The LIVE pve5 capture behind two failure stories — the mixed-media first
// build (issues #7/#9) and the post-lockup multi-tier failure (issue #18).
// ONE fixture world, so the two cannot describe the same node differently.
// lsblk/by-id are deliberately EMPTY here: this world exercises md + LVM state
// fusion, and the reader must survive disks it cannot resolve.

/** Band index → kernel array, exactly as captured (r1 is the TALLEST band). */
const PVE5_ARRAYS: Record<string, string> = {
  '/dev/md126': 'chiaahr2-r1',
  '/dev/md125': 'chiaahr2-r2',
  '/dev/md124': 'chiaahr2-r3',
  '/dev/md127': 'chiaahr-r1',
}

/** vgs carrying BOTH real pools; `partial` marks chiaahr2's VG missing PVs. */
function pve5Vgs(partial = false): string {
  return JSON.stringify({
    report: [{ vg: [
      { vg_name: 'chiaahr2', pv_count: '3', lv_count: '1', snap_count: '0', vg_attr: partial ? 'wz-pn-' : 'wz--n-', vg_size: '55.00t', vg_free: '0 ' },
      { vg_name: 'chiaahr', pv_count: '1', lv_count: '1', snap_count: '0', vg_attr: 'wz--n-', vg_size: '80.04t', vg_free: '0 ' },
    ] }],
    log: [],
  })
}

/**
 * lvs for both pools. `chiaahr2Attr` is the load-bearing knob: `-wi-a-----` is
 * the healthy form (state field = `a`), `-wi-----p-` is what an LV over a
 * partial VG reports — NOT active (field 5 = `-`) and flagged partial (`p`).
 */
function pve5Lvs(chiaahr2Attr = '-wi-a-----'): string {
  return JSON.stringify({
    report: [{ lv: [
      { lv_name: 'chiaahr2-vol', vg_name: 'chiaahr2', lv_attr: chiaahr2Attr, lv_size: '55.00t' },
      { lv_name: 'chiaahr-vol', vg_name: 'chiaahr', lv_attr: '-wi-a-----', lv_size: '80.04t' },
    ] }],
    log: [],
  })
}

/**
 * A canonical md superblock UUID (mdadm's 8:8:8:8 hex form) derived from the
 * kernel number, so an mdadm.conf ARRAY pin can actually name one of these
 * arrays — the conf parser only accepts the canonical shape.
 */
function pve5Uuid(dev: string): string {
  const hextet = `${dev.slice(-3)}00000`
  return [hextet, hextet, hextet, hextet].join(':')
}

function pve5Executor(overrides?: { mdstat?: string, vgs?: string, lvs?: string }): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({
    command: '/usr/bin/cat',
    args: MDSTAT_CAT_ARGS,
    result: ok(overrides?.mdstat ?? loadFixture('mdstat-initial-recovery-delayed-raid5.txt')),
  })
  for (const [dev, name] of Object.entries(PVE5_ARRAYS)) {
    mock.addFixture({
      command: '/usr/sbin/mdadm',
      args: mdadmDetailExportArgs(dev),
      result: ok(`MD_LEVEL=raid5\nMD_METADATA=1.2\nMD_UUID=${pve5Uuid(dev)}\nMD_NAME=pve5:${name}\n`),
    })
  }
  mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: ok('{"blockdevices":[]}') })
  mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok('') })
  mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: ok(overrides?.vgs ?? pve5Vgs()) })
  // cr3 AHR-CORE-M5: pvs answers (no rows, what an unanswered pvs used to read as) — an unanswered one now makes the AHR topology unreadable.
  mock.addFixture({ command: '/usr/sbin/pvs', result: { stdout: JSON.stringify({ report: [{ pv: [] }] }), stderr: '', exitCode: 0 } })
  mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: ok(overrides?.lvs ?? pve5Lvs()) })
  // The captured shape of "nothing ANAS mounts is mounted": findmnt answers
  // with an empty table. (An empty STDOUT is what an UNREADABLE answer looks
  // like — cr4: that now reads the pool's state as `unknown`, which is not
  // what these worlds mean.)
  mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: ok('{"filesystems":[]}') })
  return mock
}

/** The `chiaahr2` pool as this world's fixtures describe it. */
async function pve5Pool(overrides?: { mdstat?: string, vgs?: string, lvs?: string }) {
  const pools = await readAhrPools(pve5Executor(overrides))
  const pool = pools.find(p => p.name === 'chiaahr2')
  assert.ok(pool, 'the pool must be reported')
  return pool
}

describe('readAhrPools', () => {
  it('reconstructs the healthy stage-0 pool end to end', async () => {
    const pools = await readAhrPools(healthyExecutor())
    assert.equal(pools.length, 1)
    const pool = pools[0]

    assert.equal(pool.name, 'ahr0')
    assert.equal(pool.ahrType, 'ahr1')
    assert.equal(pool.state, 'healthy')
    assert.equal(pool.mountpoint, '/mnt/anas-ahr/ahr0')
    assert.deepEqual(pool.advisories, [])

    // Arrays: deterministic names, bands ascending, levels from --export.
    assert.equal(pool.arrays.length, 2)
    const [r1, r2] = pool.arrays
    assert.equal(r1.device, '/dev/md/ahr0-r1')
    assert.equal(r1.band, 1)
    assert.equal(r1.level, 'raid5')
    assert.equal(r1.state, 'clean')
    assert.equal(r1.members.length, 3)
    assert.ok(r1.members.every(m => m.memberState === 'in_sync'))
    assert.equal(r1.heightBytes, 1072676352) // MIN member slice (md semantics) — the clamped member is larger
    assert.equal(r2.device, '/dev/md/ahr0-r2')
    assert.equal(r2.level, 'raid1')
    assert.equal(r2.members.length, 2)

    // Everything keyed by by-id, never kernel names (GT-2).
    assert.deepEqual(pool.disks.map(d => d.id), [HOT1, HOT2, HOT3])
    const d2 = pool.disks.find(d => d.id === HOT2)!
    assert.equal(d2.sizeBytes, 1610612736)
    assert.equal(d2.usableBytes, 1024 ** 3) // §2.5 floor-to-GiB
    assert.equal(d2.role, 'member')
    assert.deepEqual(d2.partitions.map(p => p.band), [1, 2])
    assert.equal(d2.partitions[0].device, `/dev/disk/by-id/${HOT2}-part1`)
    // sdd3 was partitioned but has no array yet — banded via its partlabel.
    const d3 = pool.disks.find(d => d.id === HOT3)!
    assert.deepEqual(d3.partitions.map(p => p.band), [1, 2, 3])

    // VG/LV from the lvm reports.
    assert.equal(pool.vg.name, 'ahr0')
    assert.equal(pool.vg.sizeBytes, Math.round(2.49 * 1024 ** 3))
    assert.equal(pool.lv.name, 'ahr0-vol')

    // Capacity: raw on rounded sizes; used/free READ from btrfs (GT-14).
    assert.equal(pool.capacity.rawBytes, 4 * 1024 ** 3)
    assert.equal(pool.capacity.usableBytes, Math.round(2.49 * 1024 ** 3))
    assert.equal(pool.capacity.usedBytes, 294912)
    assert.equal(pool.capacity.freeBytes, 2387869696)
    assert.equal(pool.capacity.pendingBytes, 0)
    assert.ok(pool.capacity.redundancyOverheadBytes > 0)
  })

  it('reports the drilled degraded-reshape state (phase C1)', async () => {
    // md125 is a third array that is NOT part of ahr0 — its detail answers
    // (exit 0) and names no AHR pool, so it stays "not ours" (D12: only a
    // FAILED read is unreadable; a readable foreign detail is tolerated).
    const mock = healthyExecutor({ mdstat: loadFixture('mdstat-reshape-degraded.txt') })
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md125'), result: ok('MD_LEVEL=raid1\nMD_DEVICES=2\nMD_DEVNAME=backup256\nMD_NAME=otherhost:backup256\n') })
    const pools = await readAhrPools(mock)
    assert.equal(pools.length, 1)
    const pool = pools[0]
    const r1 = pool.arrays.find(a => a.band === 1)!

    // Degraded wins the single-state slot; sync still carries the reshape.
    assert.equal(r1.state, 'degraded')
    assert.ok(r1.sync)
    assert.equal(r1.sync.action, 'reshape')
    assert.equal(r1.sync.percent, 0.4)
    assert.equal(r1.sync.speedBytesSec, 1024 * 1024)
    assert.equal(r1.sync.etaSeconds, 16.7 * 60)
    const faulty = r1.members.filter(m => m.memberState === 'faulty')
    assert.equal(faulty.length, 1)
    assert.equal(pool.state, 'degraded')
    assert.ok(pool.advisories.some(a => a.includes('degraded')))
  })

  it('surfaces the GT-8 inactive-all-spares state as an OFFLINE pool + advisory', async () => {
    const mock = healthyExecutor({ mdstat: loadFixture('mdstat-inactive-spares.txt') })
    const pools = await readAhrPools(mock)
    const pool = pools[0]
    const r1 = pool.arrays[0]
    // The BAND says what mdstat says: it cannot start. This assertion USED to
    // read 'degraded' — the #18 follow-up: a band down a member still serves
    // its stripe, a band that cannot start serves nothing, and flattening the
    // two into one amber word hid which bands the recovery ladder must address.
    assert.equal(r1.state, 'inactive')
    assert.ok(r1.members.every(m => m.memberState === 'spare'))
    assert.ok(pool.advisories.some(a => a.includes('INACTIVE')))
    // …but the POOL is offline, not degraded (issue #18): a band that cannot
    // start takes its PV with it, so the concatenated volume serves nothing.
    assert.equal(pool.state, 'offline')
    // Only md127 is in this mdstat, so md IS the whole membership story: one
    // band, and it cannot start.
    assert.ok(pool.advisories[0].includes('1 of 1 band array cannot start (ahr0-r1)'), pool.advisories[0])
    // An inactive array lists EVERY member as (S) — that must never relabel
    // real members as pool-level hot spares (§11 role fusion).
    assert.ok(pool.disks.every(d => d.role === 'member'))
  })

  describe('hot spares (§11)', () => {
    function spareExecutor(mdstat: string): MockExecutor {
      return healthyExecutor({ mdstat, lsblk: lsblkWithSpare(), byId: BY_ID_WITH_SPARE })
    }

    it('reports the spare disk as role spare with its slices, EXCLUDED from rawBytes', async () => {
      const pools = await readAhrPools(spareExecutor(MDSTAT_WITH_SPARE))
      assert.equal(pools.length, 1)
      const pool = pools[0]
      assert.equal(pool.state, 'healthy')

      const spare = pool.disks.find(d => d.id === HOT4)!
      assert.equal(spare.role, 'spare')
      assert.deepEqual(spare.partitions.map(p => p.band), [1, 2])
      assert.deepEqual(pool.disks.filter(d => d.role === 'member').map(d => d.id), [HOT1, HOT2, HOT3])

      // Spare capacity contributes NO usable bytes: rawBytes is exactly the
      // healthy-world value (member disks only, §2.5-rounded).
      assert.equal(pool.capacity.rawBytes, 4 * 1024 ** 3)
      // (S) members are reported as such on the arrays.
      const r1 = pool.arrays.find(a => a.band === 1)!
      assert.equal(r1.members.filter(m => m.memberState === 'spare').length, 1)
      assert.deepEqual(pool.advisories, [])
    })

    it('after failover the consumed spare yields the §11 advisory — and does NOT read degraded', async () => {
      const pools = await readAhrPools(spareExecutor(MDSTAT_SPARE_CONSUMED))
      const pool = pools[0]
      const r1 = pool.arrays.find(a => a.band === 1)!
      // Every raid slot is back in sync — redundancy is intact; the lingering
      // faulty device is bookkeeping, not degradation (dashboard must not card).
      assert.equal(r1.state, 'clean')
      assert.equal(pool.state, 'healthy')
      const advisory = pool.advisories.find(a => a.includes('spare consumed'))
      assert.ok(advisory, JSON.stringify(pool.advisories))
      assert.match(advisory!, /spare consumed by band 1/)
      assert.match(advisory!, /add a new spare/)
      assert.match(advisory!, /remove\/replace the failed disk/)
      assert.ok(advisory!.includes(HOT1), 'names the failed disk')
    })

    it('mid-failover (rebuilding onto the spare) is recovering — NOT degraded — with the consumed advisory', async () => {
      // md auto-failover rebuild: redundancy is being restored with no operator
      // in the loop (§11, story 11.11), so the band reads `recovering` and the
      // pool `rebuilding` — it must NOT card as a degraded failure (§10). The
      // consumed-spare advisory carries the eventual "replace the failed disk".
      const pools = await readAhrPools(spareExecutor(MDSTAT_SPARE_REBUILDING))
      const pool = pools[0]
      const r1 = pool.arrays.find(a => a.band === 1)!
      assert.equal(r1.state, 'recovering')
      assert.ok(r1.sync)
      assert.equal(r1.sync.action, 'recover')
      assert.equal(pool.state, 'rebuilding')
      assert.ok(pool.advisories.some(a => a.includes('spare consumed by band 1')))
      // The consumed advisory REPLACES the generic degraded one for this band.
      assert.ok(!pool.advisories.some(a => a.includes('is degraded')))
      // A rebuilding pool contributes NO dashboard card (only failures card).
      assert.deepEqual(buildAhrWarnings([pool]), [])
    })
  })

  it('treats auto-read-only as healthy (GT-9)', async () => {
    const mdstat = [
      'Personalities : [raid1] [raid5]',
      'md127 : active (auto-read-only) raid5 sdd1[3] sdc1[1] sdb1[0]',
      '      2089984 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]',
      '',
      'md126 : active (auto-read-only) raid1 sdd2[1] sdc2[0]',
      '      523200 blocks super 1.2 [2/2] [UU]',
      '',
      'unused devices: <none>',
    ].join('\n')
    const pools = await readAhrPools(healthyExecutor({ mdstat }))
    assert.equal(pools[0].state, 'healthy')
    assert.ok(pools[0].arrays.every(a => a.state === 'clean'))
  })

  it('reports a read-only btrfs mount as pool state readonly', async () => {
    const findmnt = JSON.stringify({
      filesystems: [{
        target: '/mnt/anas-ahr/ahr0',
        source: '/dev/mapper/ahr0-ahr0--vol',
        fstype: 'btrfs',
        options: 'ro,relatime,space_cache=v2,subvolid=5,subvol=/',
      }],
    })
    const pools = await readAhrPools(healthyExecutor({ findmnt }))
    assert.equal(pools[0].state, 'readonly')
    assert.ok(pools[0].advisories.some(a => a.includes('READ-ONLY')))
  })

  it('finds the pool mount under the LV path a daemon-run `mount -c` records (not only the mapper name)', async () => {
    // Stunt node 2026-10-17: the fd-pinned direct mount (`mount -c … -- /dev/<vg>/<lv>
    // /proc/self/fd/3/.`) does not canonicalise the source, so findmnt reports
    // `/dev/ahr0/ahr0-vol[/@data]`; a mapper-only match read the pool flat and
    // read-write, refusing snapshots and Remount.
    const findmnt = JSON.stringify({
      filesystems: [{
        target: '/mnt/anas-ahr/ahr0',
        source: '/dev/ahr0/ahr0-vol[/@data]',
        fstype: 'btrfs',
        options: 'ro,relatime,space_cache=v2,subvolid=256,subvol=/@data',
      }],
    })
    const pools = await readAhrPools(healthyExecutor({ findmnt }))
    assert.equal(pools[0].subvolLayout, true)
    assert.equal(pools[0].state, 'readonly')
    assert.equal(pools[0].mountedReadOnly, true)
  })

  it('subvolLayout follows the mount subvol= option (§12)', async () => {
    // The stage-0 fixture is FLAT (subvol=/): pre-§12, snapshots unavailable.
    const flat = await readAhrPools(healthyExecutor())
    assert.equal(flat[0].subvolLayout, false)

    // A pool mounted subvol=@data carries the §12 subvolume layout. The source
    // MUST carry findmnt's real `[/@data]` subvolume suffix (live-captured
    // 2026-07-23): the exact-match mount lookup has to strip it, or the pool
    // falls through to the options-less lsblk fallback and reads as flat.
    const findmnt = JSON.stringify({
      filesystems: [{
        target: '/mnt/anas-ahr/ahr0',
        source: '/dev/mapper/ahr0-ahr0--vol[/@data]',
        fstype: 'btrfs',
        options: 'rw,relatime,space_cache=v2,subvolid=256,subvol=/@data',
      }],
    })
    const subvol = await readAhrPools(healthyExecutor({ findmnt }))
    assert.equal(subvol[0].subvolLayout, true)
    assert.equal(subvol[0].state, 'healthy')
  })

  it('falls back to the lsblk mountpoint when findmnt yields nothing', async () => {
    const pools = await readAhrPools(healthyExecutor({ findmnt: '' }))
    assert.equal(pools[0].mountpoint, '/mnt/anas-ahr/ahr0')
    assert.equal(pools[0].capacity.usedBytes, 294912)
  })

  it('a FAILED mdstat read is UNREADABLE, not empty — the topology cannot be enumerated (D12)', async () => {
    const noMd = new MockExecutor()
    noMd.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: { stdout: '', stderr: 'No such file', exitCode: 1 } })
    await assert.rejects(
      readAhrPools(noMd),
      (err: unknown) => err instanceof AhrTopologyUnreadableError
        && /cat \/proc\/mdstat/.test((err as AhrTopologyUnreadableError).command)
        && /could not be read/.test((err as Error).message),
    )
  })

  it('an ABSENT /proc/mdstat (coreutils cat ENOENT, exit 1) is honestly no arrays, not unreadable (F1)', async () => {
    // cat prints `cat: /proc/mdstat: No such file or directory` for a missing
    // /proc/mdstat — the node has no md stack. PVE kernels build md in and the
    // file exists (reads exit 0 with "unused devices: <none>" when there are no
    // arrays), so this is belt-and-braces; a guest with no md reports none.
    const noMd = new MockExecutor()
    noMd.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: { stdout: '', stderr: 'cat: /proc/mdstat: No such file or directory', exitCode: 1 } })
    assert.deepEqual(await readAhrPools(noMd), [])
  })

  it('an EACCES-style mdstat read (Permission denied, exit 1) is UNREADABLE — only the absent-file shape is empty (F1)', async () => {
    // The file EXISTS but could not be read: that is a failed read, not an
    // absent md — "no pools" is a lie the topology cannot back.
    const denied = new MockExecutor()
    denied.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: { stdout: '', stderr: 'cat: /proc/mdstat: Permission denied', exitCode: 1 } })
    await assert.rejects(
      readAhrPools(denied),
      (err: unknown) => err instanceof AhrTopologyUnreadableError
        && /cat \/proc\/mdstat/.test((err as AhrTopologyUnreadableError).command)
        && (err as AhrTopologyUnreadableError).exitCode === 1
        && /Permission denied/.test((err as Error).message),
    )
  })

  it('returns [] when the mdstat read answers and no array carries an AHR name (foreign, not ours)', async () => {
    const foreign = new MockExecutor()
    foreign.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: ok(loadFixture('mdstat-clean.txt')) })
    // Every detail EXITS 0 but names no AHR pool — a READABLE topology that is
    // simply not ANAS's. A non-zero detail exit is unreadable (D12), not this.
    foreign.addFixture({ command: '/usr/sbin/mdadm', result: ok('MD_LEVEL=raid1\nMD_DEVNAME=foreign0\nMD_NAME=otherhost:foreign0\n') })
    assert.deepEqual(await readAhrPools(foreign), [])
  })

  it('a non-zero `mdadm --detail --export` exit for ONE of two arrays is an unreadable topology (D12 mode A)', async () => {
    // mirror the node: md126's detail answers, md127's EXITS 1 with empty
    // stdout — a LIVE pool must read "unreadable", never "no AHR pools".
    const mock = new MockExecutor()
    mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: ok(loadFixture('mdstat-clean.txt')) })
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: ok(loadFixture('mdadm-export-r2.txt')) })
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: { stdout: '', stderr: 'mdadm: cannot open /dev/md127: injected by the w2b node pass', exitCode: 1 } })
    await assert.rejects(
      readAhrPools(mock),
      (err: unknown) => err instanceof AhrTopologyUnreadableError
        && (err as AhrTopologyUnreadableError).exitCode === 1
        && /mdadm --detail --export \/dev\/md127/.test((err as AhrTopologyUnreadableError).command)
        && /injected/.test((err as Error).message),
    )
  })

  it('a DETAIL that is READABLE but names no AHR array beside the ANAS pools stays "not ours" (D12 regression pin)', async () => {
    const mock = healthyExecutor({
      mdstat: loadFixture('mdstat-clean.txt').replace('unused devices: <none>', [
        'md40 : active raid1 sdy1[1] sdx1[0]',
        '      1047552 blocks super 1.2 [2/2] [UU]',
        '',
        'unused devices: <none>',
      ].join('\n')),
    })
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md40'), result: ok('MD_LEVEL=raid1\nMD_DEVICES=2\nMD_DEVNAME=foreign0\nMD_NAME=otherhost:foreign0\n') })
    const pools = await readAhrPools(mock)
    assert.deepEqual(pools.map(p => p.name), ['ahr0'])
  })

  // Bug #2 (code review): a `<pool>-r<N>`-NAMED bare md array (e.g. a hand-built
  // `media-r1`) must NOT be claimed as an AHR pool unless there is evidence
  // ANAS built it — the matching LVM VG, or an ANAS-authored mdadm.conf pin.
  // Otherwise it cards critical and DELETE offers to zero its superblocks.
  describe('foreign name-collision ownership gate', () => {
    const MEDIA_UUID = 'dddddddd:dddddddd:dddddddd:dddddddd'
    // A bare `media-r1` array — NO `media` VG in the vgs fixture (only ahr0).
    const MEDIA_MDSTAT = `Personalities : [raid1]
md40 : active raid1 sdy1[1] sdx1[0]
      1047552 blocks super 1.2 [2/2] [UU]

unused devices: <none>
`
    const MEDIA_EXPORT = `MD_LEVEL=raid1\nMD_DEVICES=2\nMD_METADATA=1.2\nMD_UUID=${MEDIA_UUID}\nMD_DEVNAME=media-r1\nMD_NAME=anas-pve:media-r1\n`

    function foreignExecutor(): MockExecutor {
      const mock = new MockExecutor()
      mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: ok(MEDIA_MDSTAT) })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md40'), result: ok(MEDIA_EXPORT) })
      mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: ok('{"blockdevices":[]}') })
      mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok('') })
      // vgs/lvs have ONLY ahr0 — no `media` VG or LV.
      mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: ok(loadFixture('lvm-vgs.json')) })
      // cr3 AHR-CORE-M5: pvs answers (no rows, what an unanswered pvs used to read as) — an unanswered one now makes the AHR topology unreadable.
      mock.addFixture({ command: '/usr/sbin/pvs', result: { stdout: JSON.stringify({ report: [{ pv: [] }] }), stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: ok(loadFixture('lvm-lvs.json')) })
      mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: ok('') })
      return mock
    }

    let confDir: string
    beforeEach(async () => {
      confDir = await mkdtemp(join(tmpdir(), 'ahr-conf-'))
    })
    afterEach(async () => {
      await rm(confDir, { recursive: true, force: true })
    })

    it('does NOT report a VG-less, unpinned name-collision array', async () => {
      const confPath = join(confDir, 'mdadm.conf')
      await writeFile(confPath, '# nothing ANAS pinned here\nMAILADDR root\n')
      const pools = await readAhrPools(foreignExecutor(), confPath)
      assert.deepEqual(pools, [], 'a bare foreign media-r1 is never claimed as pool "media"')
    })

    it('STILL reports a failed pool whose VG is gone but whose array is pinned', async () => {
      // The ANAS-authored marker: an ARRAY pin by the array's UUID. VG is gone
      // (not in the vgs fixture) → the pool is genuinely FAILED, which is
      // exactly what must stay visible/reportable.
      const confPath = join(confDir, 'mdadm.conf')
      await writeFile(confPath, `ARRAY /dev/md/media-r1 metadata=1.2 UUID=${MEDIA_UUID}\n`)
      const pools = await readAhrPools(foreignExecutor(), confPath)
      assert.equal(pools.length, 1)
      assert.equal(pools[0].name, 'media')
      assert.equal(pools[0].state, 'failed', 'pinned-but-VG-gone reports as failed, not hidden')
    })

    it('a PINNED pool never absorbs a same-named foreign array — no second band 1 (ident.3, audit #4)', async () => {
      // Two live `media-r1` arrays: ours (pinned, md40) and a foreign one
      // moved in from another node (md41, its own UUID, nothing pins it).
      const FOREIGN_UUID = 'eeeeeeee:eeeeeeee:eeeeeeee:eeeeeeee'
      const mock = new MockExecutor()
      mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: ok(`Personalities : [raid1]
md40 : active raid1 sdy1[1] sdx1[0]
      1047552 blocks super 1.2 [2/2] [UU]

md41 : active raid1 sdw1[1] sdv1[0]
      1047552 blocks super 1.2 [2/2] [UU]

unused devices: <none>
`) })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md40'), result: ok(MEDIA_EXPORT) })
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md41'), result: ok(MEDIA_EXPORT.replace(MEDIA_UUID, FOREIGN_UUID).replace('anas-pve:', 'otherbox:')) })
      mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: ok('{"blockdevices":[]}') })
      mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok('') })
      mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: ok(loadFixture('lvm-vgs.json')) })
      // cr3 AHR-CORE-M5: pvs answers (no rows, what an unanswered pvs used to read as) — an unanswered one now makes the AHR topology unreadable.
      mock.addFixture({ command: '/usr/sbin/pvs', result: { stdout: JSON.stringify({ report: [{ pv: [] }] }), stderr: '', exitCode: 0 } })
      mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: ok(loadFixture('lvm-lvs.json')) })
      mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: ok('') })
      const confPath = join(confDir, 'mdadm.conf')
      await writeFile(confPath, `ARRAY /dev/md/media-r1 metadata=1.2 UUID=${MEDIA_UUID}\n`)

      const pools = await readAhrPools(mock, confPath)
      assert.equal(pools.length, 1)
      assert.deepEqual(pools[0].arrays.map(a => [a.kernelName, a.uuid]), [['md40', MEDIA_UUID]])
      assert.ok(!pools[0].disks.some(d => d.id === 'sdv' || d.id === 'sdw'), 'the foreign members are not pool disks (not destroy\'s to zap)')
    })
  })

  // --- What the UI pill tone leans on --------------------------------------
  // Both AHR surfaces neutral-tone a `recovering` band when the POOL reads
  // `building` (11.19). These lock which side of that line each real situation
  // falls on — the amber cases are load-bearing.
  describe('pool `building` vs a genuine post-failure rebuild', () => {
    it('a rebuild onto a spare with the DEAD DISK STILL ATTACHED stays amber', async () => {
      // The (F) member is what gives it away: isBuildingMembership sees a
      // faulty member, so the pool is `rebuilding`, and the UI keeps amber.
      const pool = (await readAhrPools(healthyExecutor({ mdstat: MDSTAT_SPARE_REBUILDING })))[0]
      assert.equal(pool.arrays.find(a => a.band === 1)!.state, 'recovering')
      assert.notEqual(pool.state, 'building', 'a post-failure rebuild must NOT read as a build')
      assert.equal(pool.state, 'rebuilding')
    })

    it('KNOWN LIMIT: a PULLED disk rebuilding onto a spare is indistinguishable', async () => {
      // mdstat cannot separate these two situations:
      //   fresh build   md127 : active raid5 sdd1[3] sdc1[1] sdb1[0]  [3/2] [UU_]
      //   pulled+spare  md127 : active raid5 sde1[4] sdd1[3] sdc1[1]  [3/2] [_UU]
      // Same device count, same slot count, NO (F) in either — md simply stops
      // listing a disk that is gone, and readAhrPools never emits memberState
      // 'missing'. So when EVERY band is in this shape the pool reads
      // `building` and the UI shows a neutral pill for what is really a
      // degraded rebuild. Asserted here so the limitation is visible and
      // locked rather than discovered later.
      //
      // Issue #15 is what the ADVISORY does about it: it can only report the
      // observation ("syncing onto <disk> — no fault recorded"), never the old
      // "building redundancy — no action needed", which was a confident verdict
      // on the one question the kernel cannot answer — and the exactly wrong one
      // for this shape.
      const pulled = [
        'Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear] ',
        'md126 : active raid1 sde2[2] sdd2[1]',
        '      523200 blocks super 1.2 [2/1] [_U]',
        '      \tresync=DELAYED',
        '',
        'md127 : active raid5 sde1[4] sdd1[3] sdc1[1]',
        '      2089984 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/2] [_UU]',
        '      [>....................]  recovery =  1.9% (20472/1044992) finish=0.8min speed=20472K/sec',
        '',
        'unused devices: <none>',
      ].join('\n')
      const pool = (await readAhrPools(healthyExecutor({ mdstat: pulled })))[0]
      assert.equal(pool.state, 'building', 'documents the limit — NOT an endorsement')

      // The wording is what has to hold up in BOTH readings of this mdstat.
      const r1 = pool.advisories.find(a => a.includes('ahr0-r1'))
      assert.ok(r1, JSON.stringify(pool.advisories))
      assert.match(r1!, /syncing onto sde — no fault recorded$/)
      const r2 = pool.advisories.find(a => a.includes('ahr0-r2'))
      assert.ok(r2, JSON.stringify(pool.advisories))
      assert.match(r2!, /sync queued behind another band — no fault recorded$/)
      for (const advisory of pool.advisories) {
        assert.ok(!advisory.includes('no action needed'), `over-claims: ${advisory}`)
        assert.ok(!advisory.includes('building redundancy'), `over-claims: ${advisory}`)
      }
    })
  })

  // --- Reporting nits from the live stage halt (issue #13) -------------------
  describe('stranded-capacity reporting (issue #13)', () => {
    /** ahr0 with the given PV rows. */
    function pvExecutor(rows: { name: string, size: number, devSize: number }[]): MockExecutor {
      const mock = healthyExecutor()
      // Ahead of the world's default (empty) pvs answer.
      mock.prependFixture({
        command: '/usr/sbin/pvs',
        result: ok(JSON.stringify({ report: [{ pv: rows.map(r => ({
          pv_name: r.name,
          vg_name: 'ahr0',
          pv_size: String(r.size),
          pv_free: '0',
          dev_size: String(r.devSize),
        })) }] })),
      })
      return mock
    }

    /** md127's PV covers only half its (grown) array — genuinely stranded. */
    function stalePvExecutor(): MockExecutor {
      return pvExecutor([
        { name: '/dev/md127', size: 1000000 * 1024, devSize: 2089984 * 1024 },
        { name: '/dev/md126', size: 523200 * 1024, devSize: 523200 * 1024 },
      ])
    }

    it('capacity inside the arrays but below LVM is PENDING, not unprotected waste', async () => {
      const pool = (await readAhrPools(stalePvExecutor()))[0]
      // It sits under full RAID5 redundancy — calling it "unprotected" was a lie.
      assert.ok(pool.capacity.pendingBytes > 0, 'the stranded capacity must be reported as pending')
      assert.ok(
        pool.advisories.some(a => a.includes('not yet handed up to LVM') && a.includes('the capacity is protected')),
        `expected a below-LVM advisory, got: ${JSON.stringify(pool.advisories)}`,
      )
    })

    it('a pool whose PVs cover their arrays reports no stranded capacity', async () => {
      const pool = (await readAhrPools(healthyExecutor()))[0]
      assert.ok(!pool.advisories.some(a => a.includes('not yet handed up to LVM')))
    })

    // A healthy, fully-resized PV is ALWAYS a few MiB under its device (LVM
    // metadata area + physical-extent rounding). A bare `pv_size < dev_size`
    // read that as stranded capacity and produced, on a brand-new pool with no
    // expansion at all, the nonsensical advisory "0 GiB is grown into the RAID
    // arrays but not yet handed up to LVM — resume or re-run the expansion".
    // Real pve5 numbers, 2026-08-09, all four PVs healthy and fully sized.
    it('the few-MiB metadata delta of a HEALTHY PV is not stranded capacity', async () => {
      const pool = (await readAhrPools(pvExecutor([
        // Δ ~4.0 MiB — the largest of the four observed.
        { name: '/dev/md127', size: 32005014159360, devSize: 32005018353664 },
        // Δ ~3.0 MiB.
        { name: '/dev/md126', size: 11999597559808, devSize: 11999600705536 },
      ])))[0]

      assert.equal(pool.capacity.pendingBytes, 0, 'a metadata sliver is not pending capacity')
      assert.ok(
        !pool.advisories.some(a => a.includes('not yet handed up to LVM')),
        `a healthy pool must stay quiet, got: ${JSON.stringify(pool.advisories)}`,
      )
    })

    it('every observed pve5 delta stays below the margin', async () => {
      // The full live set, including the unrelated healthy pool chiaahr.
      const observed: [number, number][] = [
        [11999597559808, 11999600705536], // md124 chiaahr2  Δ ~3.0 MiB
        [17996177211392, 17996179832832], // md125 chiaahr2  Δ ~2.5 MiB
        [32005014159360, 32005018353664], // md126 chiaahr2  Δ ~4.0 MiB
        [88002797764608, 88002799861760], // md127 chiaahr   Δ ~2.0 MiB
      ]
      for (const [size, devSize] of observed) {
        assert.ok(devSize - size < PV_UNDERSIZE_MARGIN_BYTES, `Δ ${devSize - size} must be under the margin`)
        assert.equal(isPvUnderSized(size, devSize), false)
      }
      // …and the margin is an order of magnitude clear of the worst of them.
      assert.ok(PV_UNDERSIZE_MARGIN_BYTES > 10 * (32005018353664 - 32005014159360))
    })

    it('a multi-GiB delta IS stranded, and says so with real numbers', async () => {
      const pool = (await readAhrPools(pvExecutor([
        // The stage-test shape: 2 GiB stranded below LVM on one band.
        { name: '/dev/md127', size: 4 * 1024 ** 3, devSize: 6 * 1024 ** 3 },
        { name: '/dev/md126', size: 11999597559808, devSize: 11999600705536 },
      ])))[0]

      assert.equal(pool.capacity.pendingBytes, 2 * 1024 ** 3)
      const advisory = pool.advisories.find(a => a.includes('not yet handed up to LVM'))
      assert.ok(advisory, 'a genuine stranded state must still be reported')
      // Never the "0 GiB" that started this.
      assert.match(advisory, /^2 GiB is grown into the RAID arrays/)
    })
  })

  // --- A halted expansion says so on the POOL, not only on the dashboard -----
  describe('halted-expansion advisory mirrors the card (issue #13)', () => {
    const intent = {
      id: '11111111-2222-3333-4444-555555555555',
      trigger: 'add-disk' as const,
      approvedDisks: ['ata-A', 'ata-B'],
      before: { rawBytes: 0, usableBytes: 0, usedBytes: 0, freeBytes: 0, redundancyOverheadBytes: 0, unprotectedWastedBytes: 0, pendingBytes: 0 },
      after: { rawBytes: 0, usableBytes: 0, usedBytes: 0, freeBytes: 0, redundancyOverheadBytes: 0, unprotectedWastedBytes: 0, pendingBytes: 0 },
    }

    it('a HALTED intent adds a pool advisory alongside the dashboard card', async () => {
      const pool = (await readAhrPools(healthyExecutor()))[0]
      assert.deepEqual(pool.advisories, [], 'the base pool is quiet')

      const halted = withExpansionIntent(pool, { ...intent, state: 'halted' })
      // The card existed while advisories[] came back EMPTY — the Hybrid RAID
      // view showed a stalled expansion with nothing to say about it.
      assert.ok(halted.advisories.some(a => a.includes('expansion is HALTED') && a.includes('Resume') && a.includes('Abandon')))
      assert.equal(buildAhrWarnings([halted]).length, 1, 'and the card is still raised')
    })

    it('a RUNNING intent attaches but does not advise (it rides the jobs strip)', async () => {
      const pool = (await readAhrPools(healthyExecutor()))[0]
      const running = withExpansionIntent(pool, { ...intent, state: 'running' })
      assert.equal(running.expansion?.state, 'running')
      assert.deepEqual(running.advisories, [])
      assert.deepEqual(buildAhrWarnings([running]), [])
    })

    it('no intent leaves the pool untouched', async () => {
      const pool = (await readAhrPools(healthyExecutor()))[0]
      assert.equal(withExpansionIntent(pool, null), pool)
    })
  })

  // --- The mixed-media first build (issues #7 + #9) --------------------------
  // Driven by the LIVE pve5 capture: three `chiaahr2` bands building at once,
  // md126 running the recovery and md124/md125 QUEUED behind it. A queued sync
  // prints no progress line, so those two sit at `[3/2]`/`[4/3]` — which used
  // to read as degraded arrays with failed disks on a pool minutes old.
  describe('mixed-media first build (issues #7, #9)', () => {
    it('a QUEUED band is recovering, not degraded — no failed disk is claimed', async () => {
      const pool = await pve5Pool()
      const byBand = new Map(pool.arrays.map(a => [a.band, a]))

      // The running one: md has a progress line, and always did read right.
      assert.equal(byBand.get(1)!.state, 'recovering')
      assert.equal(byBand.get(1)!.sync?.action, 'recover')

      // The queued ones: `[4/3]` and `[3/2]` with NO progress line. This is the
      // regression — both used to be 'degraded'.
      assert.equal(byBand.get(2)!.state, 'recovering', 'band 2 is queued, not faulted')
      assert.equal(byBand.get(3)!.state, 'recovering', 'band 3 is queued, not faulted')
      // A queued band has no sync{} to report — there is no progress to show.
      assert.equal(byBand.get(2)!.sync, undefined)

      // No member is faulty anywhere: nothing failed, nothing to replace.
      assert.ok(pool.arrays.every(a => a.members.every(m => m.memberState !== 'faulty')))
    })

    it('the queued bands advise what md is doing, never "replace the failed disk"', async () => {
      const pool = await pve5Pool()
      assert.ok(
        !pool.advisories.some(a => a.includes('replace the failed disk')),
        'a pool with no fault recorded must never be told to replace a disk',
      )
      for (const band of [2, 3]) {
        assert.ok(
          pool.advisories.some(a => a.includes(`chiaahr2-r${band}`) && a.includes('sync queued behind another band') && a.includes('no fault recorded')),
          `band ${band} must be described as queued, stating only what is known`,
        )
      }
    })

    // Issue #15: the advisory may state the OBSERVATION and nothing more. mdstat
    // cannot tell a first build from a rebuild onto a spare whose dead disk was
    // PULLED, so "building redundancy — no action needed" was a confident claim
    // the system has no evidence for — and exactly wrong for the pulled case.
    it('a syncing band states the observation — never "no action needed"', async () => {
      const pool = await pve5Pool()
      const running = pool.advisories.find(a => a.includes('chiaahr2-r1'))
      assert.ok(running, JSON.stringify(pool.advisories))
      assert.match(running!, /syncing onto sdd — no fault recorded$/)
      for (const advisory of pool.advisories) {
        assert.ok(!advisory.includes('no action needed'), `over-claims: ${advisory}`)
        assert.ok(!advisory.includes('building redundancy'), `over-claims: ${advisory}`)
      }
    })

    it('the pool fuses to BUILDING — the build itself never cards', async () => {
      const pool = await pve5Pool()
      assert.equal(pool.state, 'building')

      // Activity, not fault: the build adds no card. This world mounts
      // nothing, so the pool's not-mounted WARNING (cr5.on R6) is the one
      // card — and it says nothing about the build.
      const cards = buildAhrWarnings([pool])
      assert.equal(cards.length, 1)
      assert.equal(cards[0].level, 'warning')
      assert.match(cards[0].message, /is not mounted, so it serves nothing/)
      assert.doesNotMatch(cards[0].message, /building|syncing|resync/)
    })

    it('an UNMOUNTED pool reads its layout as UNKNOWN, never the flat one (cr4 D-30)', async () => {
      // Nothing is mounted in this world: findmnt answered with an empty
      // table. A flat pool and an unmounted one are indistinguishable without
      // a mount, and `false` here told a snapshot create to advise destroying
      // a pool whose subvolumes nobody had looked at.
      const pool = await pve5Pool()
      assert.equal(pool.mounted, false)
      assert.equal(pool.subvolLayout, null)
    })

    it('the unrelated clean pool in the same mdstat is not coloured by the build', async () => {
      // The pve5 world mounts nothing, so the clean pool is `unmounted`
      // (cr5.on R1); what matters here is that it is not `building`.
      const pools = await readAhrPools(pve5Executor())
      const other = pools.find(p => p.name === 'chiaahr')
      assert.ok(other)
      assert.equal(other.state, 'unmounted', 'one pool building must not colour another')
    })

    it('a GENUINE fault still reads degraded, with the replace-disk advisory', async () => {
      // Same capture, but band 2 now carries a faulted member — the shape a
      // real disk failure makes. The queued marker must NOT launder it.
      const withFault = loadFixture('mdstat-initial-recovery-delayed-raid5.txt')
        .replace('sdd2[4] sdl2[2] sdb2[1] sdo2[0]', 'sdd2[4] sdl2[2] sdb2[1](F) sdo2[0]')
      const pool = await pve5Pool({ mdstat: withFault })
      const band2 = pool.arrays.find(a => a.band === 2)!

      assert.equal(band2.state, 'degraded')
      assert.ok(band2.members.some(m => m.memberState === 'faulty'))
      assert.ok(pool.advisories.some(a => a.includes('chiaahr2-r2') && a.includes('replace the failed disk')))
      // One faulted band is enough to deny the whole pool the building label.
      assert.equal(pool.state, 'degraded')
      assert.equal(buildAhrWarnings([pool])[0]?.level, 'warning')
    })

    it('a MISSING member still reads degraded — fewer members than raid slots', async () => {
      // The other real-fault shape: the disk is gone entirely, so there is no
      // `(F)` to find. Slot count is the only evidence, and it must still bite.
      const withMissing = loadFixture('mdstat-initial-recovery-delayed-raid5.txt')
        .replace('sdd2[4] sdl2[2] sdb2[1] sdo2[0]', 'sdd2[4] sdl2[2] sdo2[0]')
      const pool = await pve5Pool({ mdstat: withMissing })

      assert.equal(pool.arrays.find(a => a.band === 2)!.state, 'degraded')
      assert.equal(pool.state, 'degraded')
      assert.ok(buildAhrWarnings([pool])[0]?.message.includes('is missing a member'))
      // ahr-life 6: no failed member is listed, so Replace has nothing to pick;
      // the advice names the door that works. (The card's degraded clause now
      // carries the not-mounted clause after it — cr5.on R6 — so the advice is
      // inside the message, not at its end.)
      const advice = 'md lists no failed member, so the disk is gone: attach a new disk with Add spare before a second failure (md starts rebuilding onto it at once)'
      assert.ok(buildAhrWarnings([pool])[0]?.message.includes(advice), buildAhrWarnings([pool])[0]?.message)
      assert.ok(pool.advisories.some(a => a.includes('-r2 is degraded') && a.endsWith(advice)), pool.advisories.join(' | '))
      assert.ok(!pool.advisories.some(a => a.includes('replace the failed disk')))
    })
  })

  // --- The post-lockup multi-tier failure (issue #18) ------------------------
  // The pve5 incident of 2026-08-09: after a node lockup chiaahr2 came up with
  // band r1 active but down a member, bands r2 and r3 INACTIVE ("active,
  // FAILED, Not Started"), the VG partial and the LV not active — the volume
  // was OFFLINE and its data unreachable, while the badge said "degraded".
  describe('post-lockup multi-tier failure (issue #18)', () => {
    /** The incident, exactly: 1 band degraded + 2 bands unstartable + LV down. */
    function incident() {
      return pve5Pool({
        mdstat: loadFixture('mdstat-inactive-bands-post-lockup.txt'),
        vgs: pve5Vgs(true),
        lvs: pve5Lvs('-wi-----p-'),
      })
    }

    it('the pool reads OFFLINE, never degraded', async () => {
      const pool = await incident()
      // THE REGRESSION: this pool used to report 'degraded', which reads as
      // reduced-redundancy-but-functioning. Nothing was being served at all.
      assert.equal(pool.state, 'offline')
      // The bands still describe themselves truthfully at their own level
      // (11.19), and they do NOT all say the same thing: r1 really is up and
      // down a member, r2/r3 really cannot start. Painting all three the same
      // colour — either amber, or red because the POOL is offline — would erase
      // the one fact recovery turns on, so each band keeps its own verdict.
      const byBand = new Map(pool.arrays.map(a => [a.band, a]))
      assert.equal(byBand.get(1)!.state, 'degraded')
      for (const band of [2, 3]) {
        assert.equal(byBand.get(band)!.state, 'inactive', `band ${band} cannot start`)
        assert.ok(byBand.get(band)!.members.every(m => m.memberState === 'spare'), `band ${band} is inactive (all members (S))`)
      }
    })

    it('a band that cannot start is never counted as merely degraded', async () => {
      const pool = await incident()
      // The band state and the pool verdict read the SAME mdstat flag, so they
      // cannot drift: every 'inactive' band implies an offline pool, and no
      // unstartable band hides inside the degraded count that feeds the amber
      // pool badge. If a future edit reorders the fusion, this is what bites.
      assert.deepEqual(pool.arrays.filter(a => a.state === 'inactive').map(a => a.band), [2, 3])
      assert.deepEqual(pool.arrays.filter(a => a.state === 'degraded').map(a => a.band), [1])
      assert.equal(pool.state, 'offline')
      // The degraded card's detail describes only bands that ARE degraded — the
      // unstartable ones are named by the offline advisory instead, once each.
      const card = buildAhrWarnings([pool])[0]
      assert.equal(card.level, 'critical')
      assert.ok(!card.message.includes('missing a member'), card.message)
    })

    it('the advisory names WHICH bands cannot start, and says the data is unavailable', async () => {
      const pool = await incident()
      const advisory = pool.advisories[0]
      assert.ok(advisory.startsWith(`pool 'chiaahr2' is OFFLINE — `), `the verdict leads the list, got: ${advisory}`)
      // Counted AND named — bands ascending, ids never truncated.
      assert.ok(advisory.includes('2 of 3 band arrays cannot start (chiaahr2-r2, chiaahr2-r3)'), advisory)
      // The other half of the evidence: the volume itself is down.
      assert.ok(advisory.includes(`the logical volume 'chiaahr2-vol' is not active`), advisory)
      assert.ok(advisory.includes('the filesystem is not mounted and its data is unavailable. Use Bring online in the Hybrid RAID view'), advisory)
      // A cause we have NOT earned is never invented: an inactive array can be
      // the recoverable GT-8 all-spares assembly, and the per-array advisories
      // are what carry the recovery ladder.
      assert.ok(!advisory.includes('missing members'), advisory)
      for (const band of [2, 3])
        assert.ok(pool.advisories.some(a => a.includes(`chiaahr2-r${band}`) && a.includes('INACTIVE')), `band ${band} keeps its own INACTIVE advisory`)
    })

    it('the dashboard cards it CRITICAL, with the same sentence the view shows', async () => {
      const pool = await incident()
      const warnings = buildAhrWarnings([pool])
      assert.equal(warnings.length, 1, 'ONE card per pool')
      const w = warnings[0]
      assert.equal(w.level, 'critical', 'total unavailability is not a warning')
      assert.equal(w.category, 'ahr')
      assert.equal(w.ref, 'chiaahr2')
      // One wording, two altitudes: the card is the pool's own advisory with the
      // subject supplied by the card, so headline and detail cannot disagree.
      assert.equal(
        w.message,
        `AHR pool 'chiaahr2' ${pool.advisories[0].slice(`pool 'chiaahr2' `.length)}`,
      )
    })

    it('an offline pool does not colour the pool beside it', async () => {
      const pools = await readAhrPools(pve5Executor({
        mdstat: loadFixture('mdstat-inactive-bands-post-lockup.txt'),
        vgs: pve5Vgs(true),
        lvs: pve5Lvs('-wi-----p-'),
      }))
      const other = pools.find(p => p.name === 'chiaahr')
      assert.ok(other)
      // The pve5 world mounts nothing: the clean pool is `unmounted` (cr5.on
      // R1), not forced to the offline pool's verdict. It now cards its own
      // not-mounted warning (R6); the offline pool keeps the critical card.
      assert.equal(other.state, 'unmounted')
      const cards = buildAhrWarnings(pools)
      assert.deepEqual(cards.map(c => [c.ref, c.level]), [['chiaahr', 'warning'], ['chiaahr2', 'critical']])
      assert.ok(!cards.find(c => c.ref === 'chiaahr')!.message.includes('OFFLINE'), 'the clean pool is not coloured')
    })

    describe('precedence: offline outranks every state below it', () => {
      it('beats degraded — one unstartable band is enough, LV or no LV', async () => {
        // Band r1 down a member and r3 unstartable, but the LV still reads
        // active: the md evidence ALONE must carry the offline verdict.
        const pool = await pve5Pool({ mdstat: loadFixture('mdstat-inactive-bands-post-lockup.txt') })
        assert.equal(pool.arrays.find(a => a.band === 1)!.state, 'degraded')
        assert.equal(pool.state, 'offline')
        const advisory = pool.advisories[0]
        assert.ok(advisory.includes('2 of 3 band arrays cannot start'), advisory)
        assert.ok(!advisory.includes('logical volume'), 'an active LV is not claimed as evidence')
      })

      it('beats building — the whole first build is moot if the volume is down', async () => {
        // The unmodified issue #7 capture: all three bands building, which fuses
        // to 'building' and cards NOTHING. Flip ONLY the LV to inactive and the
        // pool is offline — a build that cannot be reached is not "activity".
        assert.equal((await pve5Pool()).state, 'building')
        const pool = await pve5Pool({ lvs: pve5Lvs('-wi-----p-') })
        assert.equal(pool.state, 'offline')
        assert.equal(buildAhrWarnings([pool])[0]?.level, 'critical')
      })

      it('is outranked only by `failed` — a missing LVM layer has no volume to call offline', async () => {
        // The VG is gone entirely, so there is nothing left to be offline: the
        // pool is `failed`, and its missing-layer advisories already say why.
        // (Kept visible by the ANAS-authored mdadm.conf pin on band r1.)
        const confDir = await mkdtemp(join(tmpdir(), 'ahr-conf-'))
        try {
          const confPath = join(confDir, 'mdadm.conf')
          await writeFile(confPath, `ARRAY /dev/md/chiaahr2-r1 metadata=1.2 UUID=${pve5Uuid('/dev/md126')}\n`)
          const pools = await readAhrPools(pve5Executor({
            mdstat: loadFixture('mdstat-inactive-bands-post-lockup.txt'),
            vgs: JSON.stringify({ report: [{ vg: [] }], log: [] }),
            lvs: JSON.stringify({ report: [{ lv: [] }], log: [] }),
          }), confPath)
          const pool = pools.find(p => p.name === 'chiaahr2')
          assert.ok(pool, 'a pinned pool stays visible even with its VG gone')
          assert.equal(pool.state, 'failed')
          assert.ok(!pool.advisories.some(a => a.includes('is OFFLINE')), 'no offline verdict without a volume')
        }
        finally {
          await rm(confDir, { recursive: true, force: true })
        }
      })
    })
  })
})

/**
 * cr3 (2026-11-14 review): AHR-CORE-M5 / INVENTED-STATE-M4 (probe p2 and
 * `invented-state/ahr-reads.mts`), INVENTED-STATE-H3, the invented-state
 * table rows (vg/lv sizes, capacity used/free/usable) and the AHR-panel
 * hand-offs (btrfs scrub running, md's slot count). A read that failed never
 * reads as absent, healthy, idle or zero.
 */
describe('cr3: a failed read is unknown, never invented', () => {
  const LOCK = { stdout: '', stderr: '  Global lock failed: check global lockspace is started', exitCode: 5 }
  let dir: string
  let confPath: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-topology-cr3-'))
    confPath = join(dir, 'mdadm.conf')
    const uuid = (n: string) => /MD_UUID=(\S+)/.exec(loadFixture(n))![1]
    await writeFile(confPath, `ARRAY /dev/md/ahr0-r1 metadata=1.2 UUID=${uuid('mdadm-export-r1.txt')}\nARRAY /dev/md/ahr0-r2 metadata=1.2 UUID=${uuid('mdadm-export-r2.txt')}\n`)
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  for (const [read, command, args] of [
    ['vgs', '/usr/sbin/vgs', VGS_ARGS],
    ['lvs', '/usr/sbin/lvs', LVS_ARGS],
    ['pvs', '/usr/sbin/pvs', undefined],
    ['lsblk', '/usr/bin/lsblk', AHR_LSBLK_ARGS],
    ['ls -la /dev/disk/by-id/', '/usr/bin/ls', ['-la', '/dev/disk/by-id/']],
  ] as const) {
    it(`M5: a failed ${read} raises the unreadable error — never "failed", "not found", kernel names or zero partitions`, async () => {
      for (const conf of [confPath, join(dir, 'no-pins.conf')]) {
        const mock = healthyExecutor()
        mock.prependFixture({ command, ...(args ? { args: [...args] } : {}), result: LOCK })
        await assert.rejects(readAhrPools(mock, conf), (err: Error) => {
          assert.ok(err instanceof AhrTopologyUnreadableError, String(err))
          assert.match(err.message, new RegExp(`\\(${read.replaceAll('/', '\\/')}.* exited 5`))
          return true
        })
      }
    })
  }

  it('cr3 review 10: a by-id listing that fails ONCE (a link vanished mid-listing) is retried after a short settle', async () => {
    const mock = healthyExecutor()
    mock.prependFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], results: [
      { stdout: '', stderr: 'ls: cannot access \'/dev/disk/by-id/wwn-0x1-part2\': No such file or directory', exitCode: 1 },
      ok(loadFixture('disk-by-id-ahr.txt')),
    ] })
    mock.addFixture({ command: '/usr/bin/udevadm', result: ok('') })
    const [pool] = await readAhrPools(mock, confPath)
    assert.equal(pool.state, 'healthy')
    assert.ok(mock.calls.some(c => c.command === '/usr/bin/udevadm' && c.args.join(' ') === 'settle --timeout=5'))
    assert.equal(mock.calls.filter(c => c.command === '/usr/bin/ls').length, 2)
  })

  it('M5: an lvm report that answers exit 0 in the wrong shape is unreadable too, never "no VG"', async () => {
    const mock = healthyExecutor()
    mock.prependFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: ok('  WARNING: something\n') })
    await assert.rejects(readAhrPools(mock, confPath), AhrTopologyUnreadableError)
  })

  it('H3: a failed findmnt on a pool btrfs put READ-ONLY: state unknown, mountedReadOnly absent, an advisory — never healthy', async () => {
    const mock = healthyExecutor()
    mock.prependFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: { stdout: '', stderr: 'findmnt: timeout', exitCode: 1 } })
    const [pool] = await readAhrPools(mock, confPath)
    assert.equal(pool.state, 'unknown')
    assert.equal('mountedReadOnly' in pool, false)
    assert.ok(pool.advisories.some(a => a.includes('the kernel mount table could not be read') && a.includes('read-only is unknown')), JSON.stringify(pool.advisories))
    // The mount itself is still known (lsblk's MOUNTPOINT column) — its
    // subvolume layout is not (cr3 review 3: never invented as flat).
    assert.equal(pool.mounted, true)
    assert.equal(pool.subvolLayout, null)
    // ...and the dashboard cards it rather than reading it as fine.
    const [card] = buildAhrWarnings([pool])
    assert.equal(card.level, 'warning')
    assert.match(card.message, /is in an unknown state — the kernel mount table could not be read/)
  })

  it('H3: control — a readable table reports the read-only flag as before', async () => {
    const ro = loadFixture('findmnt-ahr0.json').replace('"rw,relatime,space_cache=v2,subvolid=5', '"ro,relatime,space_cache=v2,subvolid=5')
    const [pool] = await readAhrPools(healthyExecutor({ findmnt: ro }), confPath)
    assert.equal(pool.state, 'readonly')
    assert.equal(pool.mountedReadOnly, true)
  })

  it('table: a MOUNTED pool whose usage read failed reports used/free null and says so — never 0', async () => {
    const mock = healthyExecutor()
    mock.prependFixture({ command: '/usr/bin/btrfs', args: btrfsUsageArgs('/mnt/anas-ahr/ahr0'), result: { stdout: '', stderr: 'ERROR: cannot access', exitCode: 1 } })
    const [pool] = await readAhrPools(mock, confPath)
    assert.equal(pool.capacity.usedBytes, null)
    assert.equal(pool.capacity.freeBytes, null)
    assert.ok(pool.capacity.usableBytes !== null && pool.capacity.usableBytes > 0, 'usable comes from the LV')
    assert.ok(pool.advisories.some(a => a.includes('used and free space are unknown')))
  })

  it('table: an UNMOUNTED pool reports used/free null (no filesystem to read), its usable from the LV', async () => {
    const lsblk = loadFixture('lsblk-ahr0.json').replaceAll('"mountpoint": "/mnt/anas-ahr/ahr0"', '"mountpoint": null')
    const findmnt = JSON.stringify({ filesystems: [] })
    const [pool] = await readAhrPools(healthyExecutor({ lsblk, findmnt }), confPath)
    assert.equal(pool.mounted, false)
    assert.equal(pool.capacity.usedBytes, null)
    assert.equal(pool.capacity.freeBytes, null)
    assert.equal(pool.btrfsScrubRunning, false, 'no filesystem mounted, no scrub')
  })

  it('table: a pool whose VG is gone reports vg/lv sizes and usable null — never placeholder 0', async () => {
    const mock = healthyExecutor()
    mock.prependFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: ok(JSON.stringify({ report: [{ vg: [] }] })) })
    mock.prependFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: ok(JSON.stringify({ report: [{ lv: [] }] })) })
    mock.prependFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: ok(JSON.stringify({ filesystems: [] })) })
    mock.prependFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: ok(loadFixture('lsblk-ahr0.json').replaceAll('"mountpoint": "/mnt/anas-ahr/ahr0"', '"mountpoint": null')) })
    const [pool] = await readAhrPools(mock, confPath)
    assert.equal(pool.state, 'failed')
    assert.equal(pool.vg.sizeBytes, null)
    assert.equal(pool.vg.freeBytes, null)
    assert.equal(pool.lv.sizeBytes, null)
    assert.equal(pool.capacity.usableBytes, null)
  })

  it('panel M3: a RUNNING btrfs scrub fuses the pool to scrubbing; the field says true', async () => {
    const mock = healthyExecutor()
    mock.addFixture({ command: '/usr/bin/btrfs', args: ['scrub', 'status', '/mnt/anas-ahr/ahr0'], result: ok('UUID:             8a0c\nScrub started:    Sat Nov 14 10:00:00 2026\nStatus:           running\nDuration:         0:01:00\n') })
    const [pool] = await readAhrPools(mock, confPath)
    assert.equal(pool.btrfsScrubRunning, true)
    assert.equal(pool.state, 'scrubbing')
  })

  it('panel M3: a finished / never-run scrub is false, and the pool reads healthy', async () => {
    for (const out of ['Status:           finished\n', 'UUID: 8a0c\n\tno stats available\n']) {
      const mock = healthyExecutor()
      mock.addFixture({ command: '/usr/bin/btrfs', args: ['scrub', 'status', '/mnt/anas-ahr/ahr0'], result: ok(out) })
      const [pool] = await readAhrPools(mock, confPath)
      assert.equal(pool.btrfsScrubRunning, false)
      assert.equal(pool.state, 'healthy')
    }
  })

  it('panel M3: a scrub-status read that FAILED is null (unknown), never false', async () => {
    const mock = healthyExecutor()
    mock.addFixture({ command: '/usr/bin/btrfs', args: ['scrub', 'status', '/mnt/anas-ahr/ahr0'], result: { stdout: '', stderr: 'ERROR: cannot access', exitCode: 1 } })
    const [pool] = await readAhrPools(mock, confPath)
    assert.equal(pool.btrfsScrubRunning, null)
  })

  it('panel hand-off: each array carries md\'s own slot count; mid-failover the rows outnumber it', async () => {
    const mock = healthyExecutor({ mdstat: MDSTAT_SPARE_REBUILDING, lsblk: lsblkWithSpare(), byId: BY_ID_WITH_SPARE })
    const [pool] = await readAhrPools(mock, confPath)
    const r1 = pool.arrays.find(a => a.band === 1)!
    assert.equal(r1.raidDevices, 3)
    // The failed row and the row being rebuilt onto are both listed (and the
    // rebuild target carries no marker): four non-spare rows for three slots.
    assert.equal(r1.members.filter(m => m.memberState !== 'spare').length, 4)
    const brief = buildAhrPoolBriefs([pool])[0].bands.find(b => b.band === 1)!
    assert.equal(brief.memberCount, 3, 'the dashboard reads md\'s count, never the row count')
  })
})

// The ONE answer to "which AHR pool's mountpoint holds this path" (the rule:
// the deepest mountpoint wins when pools nest — see ahrPoolHolding).
describe('ahrPoolHolding — the deepest mountpoint holds', () => {
  const OUTER = { name: 'pool-a', mountpoint: '/mnt/a' }
  const INNER = { name: 'pool-b', mountpoint: '/mnt/a/b' }

  it('the deeper mountpoint holds a path under it, in either list order', () => {
    assert.equal(ahrPoolHolding('/mnt/a/b/img.raw', [OUTER, INNER]), INNER)
    assert.equal(ahrPoolHolding('/mnt/a/b/img.raw', [INNER, OUTER]), INNER)
  })

  it('a path only the shallower mountpoint covers belongs to it, in either list order', () => {
    assert.equal(ahrPoolHolding('/mnt/a/x.raw', [OUTER, INNER]), OUTER)
    assert.equal(ahrPoolHolding('/mnt/a/x.raw', [INNER, OUTER]), OUTER)
  })

  it('a sibling directory of a mountpoint is held by nobody', () => {
    assert.equal(ahrPoolHolding('/mnt/ab/x.raw', [OUTER, INNER]), null)
  })

  it('a path equal to a mountpoint is held by that pool', () => {
    assert.equal(ahrPoolHolding('/mnt/a/b', [OUTER, INNER]), INNER)
  })

  it('a trailing slash on a mountpoint is spelling, not path', () => {
    const spelled = { name: 'pool-a', mountpoint: '/mnt/a/' }
    assert.equal(ahrPoolHolding('/mnt/a/x.raw', [spelled]), spelled)
  })

  it('an empty mountpoint and a / mountpoint hold nothing', () => {
    const unmounted = { name: 'no-mount', mountpoint: '' }
    const root = { name: 'root', mountpoint: '/' }
    assert.equal(ahrPoolHolding('/mnt/a/x.raw', [unmounted, root]), null)
    // A real holder still answers when a non-holder is listed first.
    assert.equal(ahrPoolHolding('/mnt/a/x.raw', [root, OUTER]), OUTER)
  })

  it('two pools on one mountpoint — the first in the list holds', () => {
    const first = { name: 'first', mountpoint: '/mnt/a' }
    const second = { name: 'second', mountpoint: '/mnt/a' }
    assert.equal(ahrPoolHolding('/mnt/a/x.raw', [first, second]), first)
  })

  it('returns the pool object it was given, unchanged', () => {
    const pool = { name: 'pool-a', mountpoint: '/mnt/a', extra: true }
    assert.equal(ahrPoolHolding('/mnt/a/x.raw', [pool]), pool)
  })
})

describe('ahrTopologyPoolHolding — the pool holding a path, or that it cannot be told (step 3, D2)', () => {
  const pool = (name: string, mountpoint: string): AhrPool => ({ name, mountpoint } as AhrPool)
  const record = (name: string, mountpoint: string | null): AhrUnreadablePool => ({ name, mountpoint } as unknown as AhrUnreadablePool)
  const topology = (pools: AhrPool[], unreadable: AhrUnreadablePool[], mountsKnown = true): AhrTopology => ({ pools, unreadable, strays: [], mountsKnown, notAssembled: [] })

  it('a readable pool holds a path under its mount', () => {
    const t = topology([pool('ahr0', '/mnt/anas-ahr/ahr0')], [])
    assert.deepEqual(ahrTopologyPoolHolding('/mnt/anas-ahr/ahr0/x', t), { kind: 'pool', pool: t.pools[0] })
  })

  it('a record NESTED below a readable pool is the deepest holder — unknown, never the ancestor', () => {
    const t = topology([pool('ahr0', '/mnt/anas-ahr/ahr0')], [record('bulk', '/mnt/anas-ahr/ahr0/bulk')])
    assert.deepEqual(ahrTopologyPoolHolding('/mnt/anas-ahr/ahr0/bulk/x', t), { kind: 'unknown' })
    // A path the record does not cover is still the readable pool's.
    assert.deepEqual(ahrTopologyPoolHolding('/mnt/anas-ahr/ahr0/x', t), { kind: 'pool', pool: t.pools[0] })
  })

  it('a path on no pool is unknown while anything is unreadable, and none only when nothing is', () => {
    assert.deepEqual(ahrTopologyPoolHolding('/srv/x', topology([], [record('bulk', '/mnt/anas-ahr/bulk')])), { kind: 'unknown' })
    assert.deepEqual(ahrTopologyPoolHolding('/srv/x', topology([], [])), { kind: 'none' })
  })

  it('an unread mount table leaves a record without a mountpoint able to be anywhere — unknown', () => {
    const t = topology([pool('ahr0', '/mnt/anas-ahr/ahr0')], [record('bulk', null)], false)
    assert.deepEqual(ahrTopologyPoolHolding('/mnt/anas-ahr/ahr0/x', t), { kind: 'unknown' })
  })
})

// ---- ahr.r1 step 5 — readAhrTopology, the per-pool door ---------------------
// Two ANAS pools in one mdstat: healthyExecutor's `ahr0` plus a second pool
// `bulk` (one band md125 = bulk-r1, one PV, one LV, mounted) and a foreign
// md40 beside them. Built as a CHILD of healthyExecutor — the parent's
// fixtures are never redefined; the child prepends the rows its own world
// adds. A conf pin names `bulk`, so its unread band is a KNOWN pool's.

describe('readAhrTopology — the per-pool door (ahr.r1 step 5)', () => {
  let confDir: string
  let confPath: string
  beforeEach(async () => {
    confDir = await mkdtemp(join(tmpdir(), 'ahrr1-step5-'))
    confPath = join(confDir, 'mdadm.conf')
    // ANAS's own record says `bulk` has a band. The pin alone would be
    // row 9's `pin` hold; case A's PV row makes it the stronger `pv` hold.
    await writeFile(confPath, TWO_POOL_CONF)
  })
  afterEach(async () => {
    await rm(confDir, { recursive: true, force: true })
  })

  it('nothing unread: both pools read, nothing held, nothing stray', async () => {
    const t = await readAhrTopology(twoPoolExecutor(''), confPath)
    assert.deepEqual(t.pools.map(p => p.name), ['ahr0', 'bulk'])
    assert.deepEqual(t.unreadable, [])
    assert.deepEqual(t.strays, [])
    assert.equal(allAhrPools(t), t.pools)
  })

  it('bulk unread by PV: ahr0 is still read, bulk is held with cause pv and known', async () => {
    const t = await readAhrTopology(twoPoolExecutor('md125'), confPath)
    assert.deepEqual(t.pools.map(p => p.name), ['ahr0'])
    assert.equal(t.unreadable.length, 1)
    const bulk = t.unreadable[0]
    assert.equal(bulk.name, 'bulk')
    assert.equal(bulk.cause, 'pv')
    assert.equal(bulk.known, true)
    assert.deepEqual(bulk.unread.map(u => u.mdstat.kernelName), ['md125'])
    // The mount comes from the SAME location rule the builder uses (step 4).
    assert.equal(bulk.mountpoint, '/mnt/anas-ahr/bulk')
    assert.deepEqual(t.strays, [])
  })

  it('the per-pool sentence, verbatim, for cause pv', async () => {
    const t = await readAhrTopology(twoPoolExecutor('md125'), confPath)
    const err = t.unreadable[0].error
    assert.ok(err instanceof AhrPoolUnreadableError)
    assert.ok(err instanceof AhrTopologyUnreadableError, 'the base class keeps every existing 503')
    assert.equal(err.pool, 'bulk')
    assert.equal(
      err.message,
      'AHR pool \'bulk\' could not be read: mdadm --detail --export /dev/md125 exited 1 (mdadm: cannot open /dev/md125: injected by the w2b node pass), and /dev/md125 is in its volume group. Every AHR pool that is listed was read in full. Run mdadm --detail /dev/md125 on the node to see the array, then refresh.',
    )
    // The SAME builders' shorter form: the list's tail is absent, nothing
    // else differs (ahr.r1 step 3).
    assert.equal(
      err.summary,
      'AHR pool \'bulk\' could not be read: mdadm --detail --export /dev/md125 exited 1 (mdadm: cannot open /dev/md125: injected by the w2b node pass), and /dev/md125 is in its volume group.',
    )
    assert.ok(err.message.startsWith(err.summary))
  })

  it('a plain topology-wide error\'s summary IS its message — there is no list tail to drop', () => {
    const err = new AhrTopologyUnreadableError('cat /proc/mdstat', 1, 'cat: /proc/mdstat: EACCES')
    assert.equal(err.summary, err.message)
  })

  it('the sentence for cause unknown-pv: a PV of its VG that no read accounts for', async () => {
    const mock = twoPoolExecutor('md125')
    const rows = rawRows('lvm-pvs.json', 'pv')
    mock.prependFixture({
      command: '/usr/sbin/pvs',
      args: [...PVS_ARGS],
      result: ok(JSON.stringify({ report: [{ pv: [...rows, { ...rows[0], pv_name: '[unknown]', vg_name: 'bulk' }] }], log: [] })),
    })
    const t = await readAhrTopology(mock, confPath)
    assert.equal(t.unreadable[0].cause, 'unknown-pv')
    assert.equal(
      t.unreadable[0].error.message,
      'AHR pool \'bulk\' could not be read: mdadm --detail --export /dev/md125 exited 1 (mdadm: cannot open /dev/md125: injected by the w2b node pass), and its volume group has a physical volume that no array ANAS could read accounts for. Every AHR pool that is listed was read in full. Run mdadm --detail /dev/md125 on the node to see the array, then refresh.',
    )
  })

  it('the sentence for cause no-pv: a VG with no PV rows at all', async () => {
    const mock = twoPoolExecutor('md125')
    mock.prependFixture({
      command: '/usr/sbin/pvs',
      args: [...PVS_ARGS],
      result: ok(JSON.stringify({ report: [{ pv: rawRows('lvm-pvs.json', 'pv') }], log: [] })),
    })
    const t = await readAhrTopology(mock, confPath)
    assert.equal(t.unreadable[0].cause, 'no-pv')
    assert.equal(
      t.unreadable[0].error.message,
      'AHR pool \'bulk\' could not be read: mdadm --detail --export /dev/md125 exited 1 (mdadm: cannot open /dev/md125: injected by the w2b node pass), and LVM lists no physical volume for its volume group. Every AHR pool that is listed was read in full. Run mdadm --detail /dev/md125 on the node to see the array, then refresh.',
    )
  })

  it('the sentence for cause pin: a pinned array this read did not find', async () => {
    const mediaConf = join(confDir, 'media.conf')
    await writeFile(mediaConf, 'ARRAY /dev/md/media-r1 metadata=1.2 UUID=aaaaaaaa:bbbbbbbb:cccccccc:dddddddd\n')
    const t = await readAhrTopology(noAhrArrayExecutor(), mediaConf)
    assert.equal(t.unreadable[0].cause, 'pin')
    assert.equal(
      t.unreadable[0].error.message,
      'AHR pool \'media\' could not be read: mdadm --detail --export /dev/md40 exited 1 (mdadm: cannot open /dev/md40: injected by the w2b node pass), and mdadm.conf pins an array for it that this read did not find. Every AHR pool that is listed was read in full. Run mdadm --detail /dev/md40 on the node to see the array, then refresh.',
    )
  })

  it('the sentence for known:false names the volume group and never calls it an AHR pool', async () => {
    const mock = healthyExecutor({
      mdstat: loadFixture('mdstat-clean.txt').replace('unused devices: <none>', 'md0 : active raid1 sda2[1] sdb2[0]\n      1048576 blocks super 1.2 [2/2] [UU]\n\nunused devices: <none>'),
    })
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md0'), result: detailFails('md0') })
    const vg = rawRows('lvm-vgs.json', 'vg')[0]
    const pv = rawRows('lvm-pvs.json', 'pv')[0]
    mock.prependFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: ok(JSON.stringify({ report: [{ vg: [...rawRows('lvm-vgs.json', 'vg'), { ...vg, vg_name: 'pve' }] }], log: [] })) })
    mock.prependFixture({ command: '/usr/sbin/pvs', args: [...PVS_ARGS], result: ok(JSON.stringify({ report: [{ pv: [...rawRows('lvm-pvs.json', 'pv'), { ...pv, pv_name: '/dev/md0', vg_name: 'pve' }] }], log: [] })) })
    const emptyConf = join(confDir, 'empty.conf')
    await writeFile(emptyConf, '')
    const t = await readAhrTopology(mock, emptyConf)
    assert.equal(t.unreadable[0].name, 'pve')
    assert.equal(t.unreadable[0].known, false)
    assert.equal(
      t.unreadable[0].error.message,
      'The volume group \'pve\' may be an AHR pool that could not be read: mdadm --detail --export /dev/md0 exited 1 (mdadm: cannot open /dev/md0: injected by the w2b node pass), and /dev/md0 is in its volume group. Every AHR pool that is listed was read in full. Run mdadm --detail /dev/md0 on the node to see the array, then refresh.',
    )
  })

  it('the sentence for several unread arrays names them all, stderr of the first', async () => {
    const mock = twoPoolExecutor('md125')
    // md40 also fails its detail; bulk's PV row is [unknown], so the cause
    // is not pv and the several-arrays form is the one used.
    mock.prependFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md40'), result: detailFails('md40') })
    const rows = rawRows('lvm-pvs.json', 'pv')
    mock.prependFixture({
      command: '/usr/sbin/pvs',
      args: [...PVS_ARGS],
      result: ok(JSON.stringify({ report: [{ pv: [...rows, { ...rows[0], pv_name: '[unknown]', vg_name: 'bulk' }] }], log: [] })),
    })
    const t = await readAhrTopology(mock, confPath)
    assert.equal(t.unreadable[0].cause, 'unknown-pv')
    assert.deepEqual(t.unreadable[0].unread.map(u => u.mdstat.kernelName), ['md125', 'md40'])
    assert.equal(
      t.unreadable[0].error.message,
      'AHR pool \'bulk\' could not be read: mdadm --detail --export exited non-zero for /dev/md125, /dev/md40 (mdadm: cannot open /dev/md125: injected by the w2b node pass), and its volume group has a physical volume that no array ANAS could read accounts for. Every AHR pool that is listed was read in full. Run mdadm --detail /dev/md125 on the node to see the array, then refresh.',
    )
  })

  it('readAhrPools keeps today’s throw, byte for byte: plain class, first unread array', async () => {
    await assert.rejects(
      readAhrPools(twoPoolExecutor('md125'), confPath),
      (err: unknown) => {
        assert.ok(err instanceof AhrTopologyUnreadableError)
        assert.equal(err instanceof AhrPoolUnreadableError, false, 'the strict door never reports the per-pool subclass')
        assert.equal(err.command, 'mdadm --detail --export /dev/md125')
        assert.equal(err.exitCode, 1)
        assert.equal(
          err.message,
          'the AHR topology could not be read (mdadm --detail --export /dev/md125 exited 1: mdadm: cannot open /dev/md125: injected by the w2b node pass)',
        )
        return true
      },
    )
  })

  it('an unread array no pool name explains is a stray: every pool is still read, allAhrPools stays strict', async () => {
    const t = await readAhrTopology(twoPoolExecutor('md40'), confPath)
    assert.deepEqual(t.pools.map(p => p.name), ['ahr0', 'bulk'])
    assert.deepEqual(t.unreadable, [])
    assert.deepEqual(t.strays.map(s => s.mdstat.kernelName), ['md40'])
    assert.throws(
      () => allAhrPools(t),
      (err: unknown) => {
        assert.ok(err instanceof AhrTopologyUnreadableError)
        assert.equal(err instanceof AhrPoolUnreadableError, false)
        assert.match(err.command, /\/dev\/md40/)
        return true
      },
    )
  })

  it('ahrPoolNamed: the read pool answers, the held pool throws its own error, an unknown name is null', async () => {
    const t = await readAhrTopology(twoPoolExecutor('md125'), confPath)
    assert.equal(ahrPoolNamed(t, 'ahr0'), t.pools[0])
    assert.throws(() => ahrPoolNamed(t, 'bulk'), (err: unknown) => {
      assert.ok(err instanceof AhrPoolUnreadableError)
      assert.equal(err.pool, 'bulk')
      return true
    })
    assert.equal(ahrPoolNamed(t, 'nope'), null)
  })

  it('ahrTopologyPoolMountedAt: a held pool mounted here throws instead of answering null', async () => {
    const t = await readAhrTopology(twoPoolExecutor('md125'), confPath)
    assert.equal(ahrTopologyPoolMountedAt(t, { target: '/mnt/anas-ahr/ahr0', source: '/dev/mapper/ahr0-ahr0--vol' }), t.pools[0])
    assert.throws(() => ahrTopologyPoolMountedAt(t, { target: '/mnt/anas-ahr/bulk', source: '/dev/mapper/bulk-bulk--vol' }), AhrPoolUnreadableError)
    assert.equal(ahrTopologyPoolMountedAt(t, { target: '/mnt/elsewhere', source: '/dev/sdz9' }), null)
  })

  // ---- ahr.r1 step 2 — the helpers' fail-closed edges (probe 2's cases) ----

  it('D3: a stray is not "proven absent" — a name neither built nor held throws the stray’s error', async () => {
    const t = await readAhrTopology(twoPoolExecutor('md40'), confPath)
    assert.deepEqual(t.pools.map(p => p.name), ['ahr0', 'bulk'])
    assert.deepEqual(t.strays.map(s => s.mdstat.kernelName), ['md40'])
    // The built pools still answer by name.
    assert.equal(ahrPoolNamed(t, 'ahr0'), t.pools[0])
    assert.equal(ahrPoolNamed(t, 'bulk'), t.pools[1])
    // An unread array no pool name explains could be ANY unproven name.
    assert.throws(() => ahrPoolNamed(t, 'tank'), (err: unknown) => {
      assert.ok(err instanceof AhrTopologyUnreadableError)
      assert.equal(err instanceof AhrPoolUnreadableError, false)
      assert.equal(err.command, 'mdadm --detail --export /dev/md40')
      // The stray's SUMMARY is its first sentence; the message adds the list's tail.
      assert.equal(err.summary, 'The md array /dev/md40 could not be read: mdadm --detail --export /dev/md40 exited 1 (mdadm: cannot open /dev/md40: injected by the w2b node pass).')
      assert.ok(err.message.startsWith(err.summary))
      return true
    })
  })

  it('a stray is not "nothing mounted here" either — a built pool\'s mount answers, any other mount throws the stray\'s error', async () => {
    const t = await readAhrTopology(twoPoolExecutor('md40'), confPath)
    assert.equal(ahrTopologyPoolMountedAt(t, { target: t.pools[0]!.mountpoint, source: '/dev/mapper/ahr0-ahr0--vol' }), t.pools[0])
    assert.throws(() => ahrTopologyPoolMountedAt(t, { target: '/mnt/anas-ahr/tank', source: '/dev/sdz9' }), (err: unknown) => {
      assert.ok(err instanceof AhrTopologyUnreadableError)
      assert.equal(err.command, 'mdadm --detail --export /dev/md40')
      return true
    })
  })

  it('D4: mount spelling is configPathKey — a trailing slash names the same mount', async () => {
    const t = await readAhrTopology(twoPoolExecutor('md125'), confPath)
    assert.throws(() => ahrTopologyPoolMountedAt(t, { target: '/mnt/anas-ahr/bulk/', source: '/dev/mapper/bulk-bulk--vol' }), AhrPoolUnreadableError)
    assert.equal(ahrTopologyPoolMountedAt(t, { target: '/mnt/anas-ahr/ahr0/', source: '/dev/mapper/ahr0-ahr0--vol' }), t.pools[0])
  })

  it('D5: a mount table that could not be read is UNKNOWN, not "not mounted" — every mount refuses', async () => {
    const mock = twoPoolExecutor('md125')
    mock.prependFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: { stdout: '', stderr: 'findmnt: failed', exitCode: 1 } })
    const t = await readAhrTopology(mock, confPath)
    assert.equal(t.mountsKnown, false)
    assert.equal(t.unreadable[0].mountpoint, null)
    // The held pool's mount is unknown, so no mount can be called clear of it.
    assert.throws(() => ahrTopologyPoolMountedAt(t, { target: '/mnt/anas-ahr/bulk', source: '/dev/mapper/bulk-bulk--vol' }), AhrPoolUnreadableError)
    assert.throws(() => ahrTopologyPoolMountedAt(t, { target: '/mnt/somewhere-else', source: '/dev/sdz9' }), AhrPoolUnreadableError)
    // A readable pool's own mount still answers while the table was read.
    const readable = await readAhrTopology(twoPoolExecutor(''), confPath)
    assert.equal(readable.mountsKnown, true)
    assert.equal(ahrTopologyPoolMountedAt(readable, { target: '/mnt/anas-ahr/bulk', source: '/dev/mapper/bulk-bulk--vol' }), readable.pools[1])
  })

  // ---- ahr.r1 step 3 (D1) — a mount belongs to the pool whose VOLUME it is --

  /** The two-pool table with a mount of bulk's volume at another target (W8/W9). */
  function withBind(first: boolean): string {
    const table = JSON.parse(twoPoolFindmnt()) as { filesystems: Record<string, unknown>[] }
    const bind = { target: '/srv/bulkbind', source: '/dev/mapper/bulk-bulk--vol[/share]', fstype: 'btrfs', options: 'rw,subvol=/' }
    const own = { target: '/mnt/anas-ahr/bulk', source: '/dev/mapper/bulk-bulk--vol', fstype: 'btrfs', options: 'rw,subvol=/' }
    table.filesystems = table.filesystems.filter(f => f.target !== '/mnt/anas-ahr/bulk')
    table.filesystems.push(...(first ? [bind, own] : [own, bind]))
    return JSON.stringify(table)
  }

  it('W8: a bind mount of an unreadable pool\'s volume is that pool\'s, whatever its target', async () => {
    const mock = twoPoolExecutor('md125')
    mock.prependFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: ok(withBind(false)) })
    const t = await readAhrTopology(mock, confPath)
    assert.equal(t.unreadable[0]!.name, 'bulk')
    assert.equal(t.unreadable[0]!.mountpoint, '/mnt/anas-ahr/bulk')
    // The target names no unreadable pool; the SOURCE does.
    assert.throws(() => ahrTopologyPoolMountedAt(t, { target: '/srv/bulkbind', source: '/dev/mapper/bulk-bulk--vol[/share]' }), AhrPoolUnreadableError)
    // A mount whose source is no record's volume and whose target no record
    // holds is still provably clear.
    assert.equal(ahrTopologyPoolMountedAt(t, { target: '/srv/bulkbind', source: '/dev/sdz9' }), null)
  })

  it('W9: a bind mount listed BEFORE the pool mount — both the bind and the pool\'s own mount refuse', async () => {
    const mock = twoPoolExecutor('md125')
    mock.prependFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: ok(withBind(true)) })
    const t = await readAhrTopology(mock, confPath)
    // The FIRST mount of the volume is the recorded mountpoint...
    assert.equal(t.unreadable[0]!.mountpoint, '/srv/bulkbind')
    // ...but the pool's OWN mount is still recognised by its source.
    assert.throws(() => ahrTopologyPoolMountedAt(t, { target: '/mnt/anas-ahr/bulk', source: '/dev/mapper/bulk-bulk--vol' }), AhrPoolUnreadableError)
    assert.throws(() => ahrTopologyPoolMountedAt(t, { target: '/srv/bulkbind', source: '/dev/mapper/bulk-bulk--vol[/share]' }), AhrPoolUnreadableError)
  })

  it('no readable AHR array and one unread: the per-pool door reaches the shared reads', async () => {
    // Rows 6-9 need vgs/pvs/conf — the early `return []` for "no AHR names"
    // must not fire while an array is unread (a `media` pool pinned in the
    // conf is exactly the pool this world can still name).
    const mediaConf = join(confDir, 'media.conf')
    await writeFile(mediaConf, 'ARRAY /dev/md/media-r1 metadata=1.2 UUID=aaaaaaaa:bbbbbbbb:cccccccc:dddddddd\n')
    const mock = noAhrArrayExecutor()
    const t = await readAhrTopology(mock, mediaConf)
    // The proof is in the calls: the door reached the shared batch instead
    // of answering `[]` from the early return.
    assert.equal(mock.calls.some(c => c.command === '/usr/sbin/vgs'), true)
    assert.equal(mock.calls.some(c => c.command === '/usr/sbin/pvs'), true)
    assert.deepEqual(t.pools, [])
    // The conf's pin is the one name this world can answer: media holds the
    // unread md40 (row 9), so the array is not a stray.
    assert.deepEqual(t.unreadable.map(u => [u.name, u.cause, u.known]), [['media', 'pin', true]])
    assert.deepEqual(t.strays, [])
  })

  // ---- ahr.r1 step 1 — the strict door throws the unread array's own error
  // BEFORE any later read (probe 1's five failing cases, D1 + D2). A failing
  // disk is exactly when a second read hangs, so the door must not spend a
  // batch read (or hit a spawn failure) on an answer it will discard.

  const md125Error = (err: unknown): true => {
    assert.ok(err instanceof AhrTopologyUnreadableError)
    assert.equal(err instanceof AhrPoolUnreadableError, false, 'the strict door never reports the per-pool subclass')
    assert.equal(err.command, 'mdadm --detail --export /dev/md125')
    assert.equal(err.exitCode, 1)
    assert.equal(err.stderr, `mdadm: cannot open /dev/md125: ${TWO_POOL_INJECTED}`)
    return true
  }
  const md40Error = (err: unknown): true => {
    assert.ok(err instanceof AhrTopologyUnreadableError)
    assert.equal(err.command, 'mdadm --detail --export /dev/md40')
    assert.equal(err.exitCode, 1)
    return true
  }
  /** The batch reads the strict door must not make while an array is unread. */
  const BATCH = ['/usr/bin/lsblk', '/usr/sbin/vgs', '/usr/sbin/lvs', '/usr/sbin/pvs', '/usr/bin/findmnt', '/usr/bin/btrfs']

  it('D1: detail fails AND the conf exists but is unreadable → still the detail error, no batch read', async () => {
    const mock = twoPoolExecutor('md125')
    await assert.rejects(readAhrPools(mock, confDir), md125Error)
    assert.deepEqual(mock.calls.filter(c => BATCH.includes(c.command)), [])
  })

  it('D2: a foreign unread array only AND the conf unreadable → still the detail error, no batch read', async () => {
    const mock = noAhrArrayExecutor()
    await assert.rejects(readAhrPools(mock, confDir), md40Error)
    assert.deepEqual(mock.calls.filter(c => BATCH.includes(c.command)), [])
  })

  it('D1: detail fails AND lsblk times out → still the detail error, never the lsblk timeout', async () => {
    const mock = twoPoolExecutor('md125')
    mock.prependFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, timesOut: {} })
    await assert.rejects(readAhrPools(mock, confPath), md125Error)
    assert.equal(mock.calls.some(c => c.command === '/usr/bin/lsblk'), false)
  })

  it('D1: detail fails AND the vgs spawn throws → still the detail error, never the spawn error', async () => {
    const mock = twoPoolExecutor('md125')
    mock.prependFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, throws: new Error('spawn /usr/sbin/vgs EACCES') })
    await assert.rejects(readAhrPools(mock, confPath), md125Error)
    assert.equal(mock.calls.some(c => c.command === '/usr/sbin/vgs'), false)
  })

  it('D1: bulk detail fails AND a READABLE pool’s btrfs usage spawn throws → still the detail error', async () => {
    const mock = twoPoolExecutor('md125')
    mock.prependFixture({ command: '/usr/bin/btrfs', throws: new Error('spawn /usr/bin/btrfs EACCES') })
    await assert.rejects(readAhrPools(mock, confPath), md125Error)
    assert.equal(mock.calls.some(c => c.command === '/usr/bin/btrfs'), false)
  })

  it('row 5: an unreadable mdadm.conf while an array is unread quotes the real file read, not a command exit', async () => {
    // confDir is a DIRECTORY: the conf exists but cannot be read — the one
    // strict-read null. "No pins" here would let a held pool vanish, so
    // while an array is unread the read itself is the failure (fail closed).
    await assert.rejects(
      readAhrTopology(twoPoolExecutor('md125'), confDir),
      (err: unknown) => {
        assert.ok(err instanceof AhrTopologyUnreadableError)
        assert.equal(err instanceof AhrPoolUnreadableError, false)
        // The command carries the GROUNDED PATH to what could not be read
        // (here the override as given), and the sentence quotes the file
        // read's own failure — no command ran, so it never says "exited".
        assert.equal(err.command, `read ${confDir}`)
        assert.equal(err.exitCode, 0, 'no command ran; nothing reads this field')
        assert.match(err.message, /EISDIR/)
        assert.ok(err.message.includes(confDir))
        assert.match(err.message, /\/dev\/md125/)
        assert.doesNotMatch(err.message, /exited/)
        return true
      },
    )
  })
})

// ---- cr5.on (a) — `unmounted` and `notAssembled` (decisions A and B) --------
// Every mdstat block and every `--detail --export` block below is COPIED from
// the 2026-12-10 stunt-node captures (t/cr5/captures); the ARRAY pins are the
// lines ANAS writes for the same pool (the captures carry no mdadm.conf).

const GTONLINE_UUID_R1 = 'ecb89235:d80cb00c:cbafbee6:23e0aeba'
const GTONLINE_UUID_R2 = '596b55ba:985b6124:24a87fad:a40a78cb'

/** n5 R1: HOT7 gone — r1 assembled from 3 of 4 and not started, r2 started. */
const GTONLINE_MDSTAT_N5_R1 = `Personalities : [raid0] [raid1] [raid4] [raid5] [raid6] [raid10] [linear]
md126 : active raid1 sde2[0] sdd2[1]
      2092992 blocks super 1.2 [2/2] [UU]
      bitmap: 0/1 pages [0KB], 65536KB chunk

md127 : inactive sdc1[1](S) sdd1[4](S) sde1[2](S)
      6276079 blocks super 1.2

unused devices: <none>
`

/** n5 R1's `mdadm --detail --export /dev/md127` (the inactive band). */
const GTONLINE_EXPORT_N5_R1 = `MD_DEVICES=3
MD_METADATA=1.2
MD_UUID=${GTONLINE_UUID_R1}
MD_DEVNAME=gtonline-r1
MD_NAME=anas-pve:gtonline-r1
MD_DEVICE_dev_sde1_ROLE=spare
MD_DEVICE_dev_sde1_DEV=/dev/sde1
MD_DEVICE_dev_sdd1_ROLE=spare
MD_DEVICE_dev_sdd1_DEV=/dev/sdd1
MD_DEVICE_dev_sdc1_ROLE=spare
MD_DEVICE_dev_sdc1_DEV=/dev/sdc1
`

/** n4's `mdadm --detail --export /dev/md126` — the same array in its inactive form; n5 R1 carries no export block for the running md126. */
const GTONLINE_EXPORT_N4_R2 = `MD_DEVICES=1
MD_METADATA=1.2
MD_UUID=${GTONLINE_UUID_R2}
MD_DEVNAME=gtonline-r2
MD_NAME=anas-pve:gtonline-r2
MD_DEVICE_dev_sdd2_ROLE=spare
MD_DEVICE_dev_sdd2_DEV=/dev/sdd2
`

const GTONLINE_PINS = `ARRAY /dev/md/gtonline-r1 metadata=1.2 UUID=${GTONLINE_UUID_R1}
ARRAY /dev/md/gtonline-r2 metadata=1.2 UUID=${GTONLINE_UUID_R2}
`

/**
 * The n5 R1 world: one band inactive beside a running one, the VG still
 * present but its LV not active (n1 N2's captured `lvs` attr for the same
 * pool), nothing mounted.
 */
function gtonlineN5R1Executor(): MockExecutor {
  const mock = new MockExecutor()
  mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: ok(GTONLINE_MDSTAT_N5_R1) })
  mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: ok(GTONLINE_EXPORT_N4_R2) })
  mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: ok(GTONLINE_EXPORT_N5_R1) })
  mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: ok('{"blockdevices":[]}') })
  mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: ok('') })
  mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: ok(JSON.stringify({ report: [{ vg: [{ vg_name: 'gtonline', pv_count: '2', lv_count: '1', snap_count: '0', vg_attr: 'wz-pn-', vg_size: '<7.97g', vg_free: '0 ' }] }], log: [] })) })
  mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: ok(JSON.stringify({ report: [{ lv: [{ lv_name: 'gtonline-vol', vg_name: 'gtonline', lv_attr: '-wi-------', lv_size: '<7.97g' }] }], log: [] })) })
  mock.addFixture({ command: '/usr/sbin/pvs', args: PVS_ARGS, result: ok(JSON.stringify({ report: [{ pv: [
    { pv_name: '/dev/md126', vg_name: 'gtonline', pv_fmt: 'lvm2', pv_attr: 'a--', pv_size: '1.99g', pv_free: '0 ' },
    { pv_name: '[unknown]', vg_name: 'gtonline', pv_fmt: 'lvm2', pv_attr: 'a-m', pv_size: '5.98g', pv_free: '0 ' },
  ] }], log: [] })) })
  mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: ok('{"filesystems":[]}') })
  return mock
}

describe('cr5.on (a) — the read says `unmounted`/`notAssembled` (decisions A and B)', () => {
  let dir: string
  let confPath: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-on-a-'))
    confPath = join(dir, 'mdadm.conf')
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('G1: assembled, active, nothing mounted → `unmounted`, with the not-mounted advisory', async () => {
    // t/cr5/captures/n1.txt, "N1 umount": the read said healthy before this
    // story; every band runs and the LV is active, but findmnt has no entry.
    const lsblk = loadFixture('lsblk-ahr0.json').replaceAll('"mountpoint": "/mnt/anas-ahr/ahr0"', '"mountpoint": null')
    const [pool] = await readAhrPools(healthyExecutor({ findmnt: '{"filesystems":[]}', lsblk }), confPath)
    assert.equal(pool.mounted, false)
    assert.equal(pool.state, 'unmounted')
    assert.ok(pool.advisories.includes(notMountedAdvisory('ahr0')), 'the advisory still rides')
    assert.equal(pool.subvolLayout, null, 'an unmounted pool cannot advertise the layout')
  })

  it('degraded + unmounted keeps DEGRADED and the advisory — unmounted takes only healthy\'s rung', async () => {
    const lsblk = loadFixture('lsblk-ahr0.json').replaceAll('"mountpoint": "/mnt/anas-ahr/ahr0"', '"mountpoint": null')
    const mock = healthyExecutor({ mdstat: loadFixture('mdstat-reshape-degraded.txt'), findmnt: '{"filesystems":[]}', lsblk })
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md125'), result: ok('MD_LEVEL=raid1\nMD_DEVICES=2\nMD_DEVNAME=backup256\nMD_NAME=otherhost:backup256\n') })
    const [pool] = await readAhrPools(mock, confPath)
    assert.equal(pool.state, 'degraded')
    assert.equal(pool.mounted, false)
    assert.ok(pool.advisories.includes(notMountedAdvisory('ahr0')))
  })

  it('a mount table that could not be read is UNKNOWN, never unmounted', async () => {
    const mock = healthyExecutor()
    mock.prependFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: { stdout: '', stderr: 'findmnt: timeout', exitCode: 1 } })
    const [pool] = await readAhrPools(mock, confPath)
    assert.equal(pool.state, 'unknown')
  })

  it('every band stopped with pins present → no pool row, one absent-only `notAssembled` entry (n1 N3b)', async () => {
    // `mdadm --stop` of both bands leaves the mdstat empty (G4: `{"data":[]}`);
    // the pins remain, so the pool is named instead of vanishing.
    await writeFile(confPath, GTONLINE_PINS)
    const mock = new MockExecutor()
    mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: ok('unused devices: <none>\n') })
    const topology = await readAhrTopology(mock, confPath)
    assert.deepEqual(topology.pools, [], 'never a pool row')
    assert.deepEqual(topology.notAssembled, [{
      name: 'gtonline',
      bands: [
        { band: 1, device: '/dev/md/gtonline-r1', uuid: GTONLINE_UUID_R1, shape: 'absent', members: [] },
        { band: 2, device: '/dev/md/gtonline-r2', uuid: GTONLINE_UUID_R2, shape: 'absent', members: [] },
      ],
    }])
    assert.deepEqual(await readAhrPools(mock, confPath), [], 'the strict door sees exactly the empty list it saw before')
  })

  it('a healthy pool with one stale extra pin keeps its state and never lands in `notAssembled`', async () => {
    const uuid = (n: string) => /MD_UUID=(\S+)/.exec(loadFixture(n))![1]
    await writeFile(confPath, `ARRAY /dev/md/ahr0-r1 metadata=1.2 UUID=${uuid('mdadm-export-r1.txt')}\n`
    + `ARRAY /dev/md/ahr0-r2 metadata=1.2 UUID=${uuid('mdadm-export-r2.txt')}\n`
    + 'ARRAY /dev/md/ahr0-r9 metadata=1.2 UUID=aaaaaaaa:bbbbbbbb:cccccccc:dddddddd\n')
    const topology = await readAhrTopology(healthyExecutor(), confPath)
    const pool = topology.pools.find(p => p.name === 'ahr0')!
    assert.equal(pool.state, 'healthy', 'a stale pin never takes a healthy pool offline')
    assert.deepEqual(topology.notAssembled, [], 'and never makes it a not-assembled entry')
  })

  it('a pool named in `unreadable` is NOT also listed in `notAssembled`, even with a band seen inactive', async () => {
    // The read sees r2 inactive (a real "not running" claim) but cannot read
    // r1's detail. The pool goes to `unreadable` — the read could not see all
    // of it — and the not-assembled list must not speak for it.
    const mock = gtonlineN5R1Executor()
    mock.prependFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: { stdout: '', stderr: 'mdadm: cannot open /dev/md126: injected', exitCode: 1 } })
    // md127's detail names the band r2 (the pinned UUID it carries).
    mock.prependFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: ok(GTONLINE_EXPORT_N4_R2) })
    await writeFile(confPath, GTONLINE_PINS)
    const topology = await readAhrTopology(mock, confPath)
    assert.deepEqual(topology.pools, [], 'the held pool gets no row')
    assert.deepEqual(topology.unreadable.map(u => u.name), ['gtonline'])
    assert.deepEqual(topology.notAssembled, [], 'the unreadable list is the only claim about this pool')
  })

  it('n5 R1: one inactive band beside a running one → offline, and the advisory names r1', async () => {
    await writeFile(confPath, GTONLINE_PINS)
    const topology = await readAhrTopology(gtonlineN5R1Executor(), confPath)
    const pool = topology.pools.find(p => p.name === 'gtonline')!
    assert.equal(pool.state, 'offline')
    const advisory = pool.advisories[0]!
    assert.ok(advisory.startsWith('pool \'gtonline\' is OFFLINE — '), advisory)
    assert.ok(advisory.includes('the logical volume \'gtonline-vol\' is not active'), advisory)
    assert.ok(advisory.includes('md assembled band \'gtonline-r1\' from 3 members and did not start it'), advisory)
    assert.deepEqual(topology.notAssembled, [], 'the pool HAS a row — the bands ride the advisory, not the list')
  })
})

describe('cr5.on (d) — the offline advisory names Bring online only where a press can work', () => {
  it('an offline pool whose read cache is failed gets no door clause: Bring online refuses until the cache is detached', async () => {
    const mdstat = loadFixture('mdstat-clean.txt').replace(
      'md126 : active raid1 sdd2[1] sdc2[0]\n      523200 blocks super 1.2 [2/2] [UU]',
      'md126 : inactive sdd2[1](S) sdc2[0](S)\n      523200 blocks super 1.2',
    )
    const lvs = JSON.stringify({ report: [{ lv: [{ lv_name: 'ahr0-vol', vg_name: 'ahr0', lv_attr: 'Cwi-aoC-p-', lv_size: '2670198784', cache_mode: 'writethrough', cache_policy: 'smq' }] }], log: [] })
    const executor = healthyExecutor({ mdstat, findmnt: '{"filesystems":[]}' })
    executor.prependFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: ok(lvs) })
    executor.addFixture({ command: '/usr/sbin/dmsetup', args: dmsetupStatusArgs('ahr0-ahr0--vol'), result: ok('0 5215744 cache Fail\n') })
    const pool = (await readAhrPools(executor)).find(p => p.name === 'ahr0')!
    assert.equal(pool.state, 'offline')
    assert.equal(pool.cache?.state, 'failed')
    assert.ok(pool.advisories[0].endsWith('the filesystem is not mounted and its data is unavailable'), pool.advisories[0])
    assert.ok(!buildAhrWarnings([pool]).some(w => w.message.includes('Use Bring online')), 'the card names no door either')
  })
})
