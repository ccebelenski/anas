import type { AhrPool, SnapshotSchedule } from '@anas/shared'
import type { SelfServiceTarget } from '../share-selfservice.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MockExecutor } from '../../executor/mock.js'
import { parseFindmntTable } from '../../parsers/findmnt.js'
import { LVS_ARGS, VGS_ARGS } from '../../parsers/lvm-report.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS } from '../../services/ahr-topology.js'
import { readAhrPools } from '../ahr-topology.js'
import {
  ahrSnapshotsMountpoint,
  ensureAhrSnapshotsMount,
  pickBucket,
  resolveSelfService,
  resolveSelfServiceTarget,
  shareAvailableBytes,
  touchesSelfService,
} from '../share-selfservice.js'

// ============================================================================
// share-selfservice — the DECISIONS behind the SMB self-service features
// (smbsvc.1): target resolution (ZFS dataset vs AHR pool), the bucket pick,
// the refusal sentences, and the AHR `@snapshots` mount.
// ============================================================================

function schedule(partial: Partial<SnapshotSchedule>): SnapshotSchedule {
  return {
    id: 's',
    name: 'S',
    target: { kind: 'zfs', dataset: 'testpool/media' },
    cadence: 'daily',
    retention: { daily: 7 },
    notify: 'on-failure',
    enabled: true,
    ...partial,
  }
}

describe('pickBucket — the finest enabled cadence on the target (smbsvc.1)', () => {
  const ZFS = { kind: 'zfs' as const, dataset: 'testpool/media' }

  it('picks the FINEST among several schedules on the dataset', () => {
    const schedules = [
      schedule({ id: 'd', cadence: 'daily', target: ZFS }),
      schedule({ id: 'h', cadence: 'hourly', target: ZFS }),
      schedule({ id: 'w', cadence: 'weekly', target: ZFS }),
    ]
    assert.equal(pickBucket(schedules, ZFS), 'hourly')
  })

  it('`daily` when no schedule targets the dataset', () => {
    assert.equal(pickBucket([], ZFS), 'daily')
    assert.equal(
      pickBucket([schedule({ target: { kind: 'zfs', dataset: 'other/x' } })], ZFS),
      'daily',
    )
  })

  it('a DISABLED schedule exposes nothing (it takes no snapshots)', () => {
    const schedules = [
      schedule({ id: 'h', cadence: 'hourly', enabled: false, target: ZFS }),
      schedule({ id: 'd', cadence: 'daily', target: ZFS }),
    ]
    assert.equal(pickBucket(schedules, ZFS), 'daily')
  })

  it('an AHR target matches only pool schedules, finest first', () => {
    // pickBucket reads the pool NAME only; the record stand-in carries nothing.
    const AHR: SelfServiceTarget = { kind: 'ahr', pool: 'tank', poolRecord: {} as AhrPool }
    const schedules = [
      schedule({ id: 'm', cadence: 'monthly', target: AHR }),
      schedule({ id: 'h', cadence: 'hourly', target: { kind: 'zfs', dataset: 'testpool/media' } }),
    ]
    assert.equal(pickBucket(schedules, AHR), 'monthly')
  })
})

describe('touchesSelfService', () => {
  it('true when any feature field is present (set or clear), false for a plain edit', () => {
    assert.equal(touchesSelfService({}), false)
    assert.equal(touchesSelfService({ readOnly: true }), false)
    assert.equal(touchesSelfService({ previousVersions: { enabled: true } }), true)
    assert.equal(touchesSelfService({ previousVersions: null }), true)
    assert.equal(touchesSelfService({ recycle: null }), true)
    assert.equal(touchesSelfService({ timeMachine: null }), true)
  })
})

// --- Executor fixtures --------------------------------------------------------

const ZFS = '/usr/sbin/zfs'
const FINDMNT = '/usr/bin/findmnt'

/**
 * The reads the mountpoint resolver needs: the `zfs list` table + findmnt (for
 * legacy/none targets). Since #85 the findmnt table is DERIVED from the ZFS
 * table so the two always agree: the resolver asks the SERVING filesystem, and
 * a readable table missing a dataset's mount would read "not ZFS there" and
 * open the very gate the datasets are supposed to hold.
 */
function addZfsFootprintFixtures(mock: MockExecutor, table: string): void {
  mock.addFixture({ command: ZFS, args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: table, stderr: '', exitCode: 0 } })
  mock.addFixture({ command: FINDMNT, args: ['--json'], result: { stdout: JSON.stringify({
    filesystems: table.split('\n').filter(Boolean).map((line) => {
      const [name, target] = line.split('\t')
      return { target, source: name, fstype: 'zfs', options: 'rw' }
    }),
  }), stderr: '', exitCode: 0 } })
}

// The single-band raid5×3 pool "tank" recipe (mirrors ahr-snapshots.test.ts):
// mounted subvol=@data, so subvolLayout reads true.
const GIB = 1024 ** 3
const X = 'ata-TANK_X'
const Y = 'ata-TANK_Y'
const Z = 'ata-TANK_Z'
const LV_SIZE = 4 * GIB

const AHR_MDSTAT = `Personalities : [raid5]
md127 : active raid5 sds1[2] sdr1[1] sdq1[0]
      4190208 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/3] [UUU]

unused devices: <none>
`

function ahrLsblkJson(): string {
  const lvmNode = { name: 'tank-tank--vol', type: 'lvm', size: LV_SIZE, fstype: 'btrfs', mountpoint: '/mnt/anas-ahr/tank', partlabel: null }
  return JSON.stringify({ blockdevices: [X, Y, Z].map(kernel => ({
    name: kernel.replace('ata-TANK_', 'sd').toLowerCase().replace('x', 'q').replace('y', 'r').replace('z', 's'),
    type: 'disk',
    size: 2 * GIB,
    fstype: null,
    mountpoint: null,
    partlabel: null,
    model: 'SYNTH',
    serial: kernel,
    children: [{
      name: `${kernel.replace('ata-TANK_', 'sd').toLowerCase()}-part1`,
      type: 'part',
      size: 2 * GIB - 1024 ** 2,
      fstype: 'linux_raid_member',
      mountpoint: null,
      partlabel: 'tank-d1-b1',
      children: [{ name: 'md127', type: 'raid5', size: 4190208 * 1024, fstype: 'LVM2_member', mountpoint: null, partlabel: null, children: [lvmNode] }],
    }],
  })) })
}

/** Add the full readAhrPools fixture set; `subvol` decides subvolLayout. */
function addAhrPoolFixtures(mock: MockExecutor, opts: { subvol?: string, lvAttr?: string } = {}): void {
  const subvol = opts.subvol ?? 'subvolid=256,subvol=/@data'
  mock.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: AHR_MDSTAT, stderr: '', exitCode: 0 } })
  mock.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: { stdout: 'MD_LEVEL=raid5\nMD_DEVICES=3\nMD_METADATA=1.2\nMD_UUID=aaaa:aaaa:aaaa:aaaa\nMD_DEVNAME=tank-r1\nMD_NAME=anas-test:tank-r1\n', stderr: '', exitCode: 0 } })
  mock.addFixture({ command: '/usr/bin/lsblk', args: [...AHR_LSBLK_ARGS], result: { stdout: ahrLsblkJson(), stderr: '', exitCode: 0 } })
  mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: { stdout: `${[X, Y, Z].map(id => `lrwxrwxrwx 1 root root 9 Jul 23 10:00 ${id} -> ../../sd${id.slice(-1) === 'X' ? 'q' : id.slice(-1) === 'Y' ? 'r' : 's'}`).join('\n')}\n`, stderr: '', exitCode: 0 } })
  mock.addFixture({ command: '/usr/sbin/vgs', args: [...VGS_ARGS], result: { stdout: JSON.stringify({ report: [{ vg: [{ vg_name: 'tank', pv_count: '1', lv_count: '1', vg_size: String(LV_SIZE), vg_free: '0' }] }] }), stderr: '', exitCode: 0 } })
  // cr3 AHR-CORE-M5: pvs answers (no rows, what an unanswered pvs used to read as) — an unanswered one now makes the AHR topology unreadable.
  mock.addFixture({ command: '/usr/sbin/pvs', result: { stdout: JSON.stringify({ report: [{ pv: [] }] }), stderr: '', exitCode: 0 } })
  mock.addFixture({ command: '/usr/sbin/lvs', args: [...LVS_ARGS], result: { stdout: JSON.stringify({ report: [{ lv: [{ lv_name: 'tank-vol', vg_name: 'tank', lv_attr: opts.lvAttr ?? '-wi-ao----', lv_size: String(LV_SIZE) }] }] }), stderr: '', exitCode: 0 } })
  mock.addFixture({ command: FINDMNT, args: [...AHR_FINDMNT_ARGS], result: { stdout: JSON.stringify({ filesystems: [{
    target: '/mnt/anas-ahr/tank',
    source: '/dev/mapper/tank-tank--vol',
    fstype: 'btrfs',
    options: `rw,relatime,space_cache=v2,${subvol}`,
  }] }), stderr: '', exitCode: 0 } })
  // cr3: the pool's usage answers in its real shape — a usage read that says
  // nothing is unknown free space (null), no longer a placeholder 0.
  mock.addFixture({ command: '/usr/bin/btrfs', args: ['filesystem', 'usage', '-b', '/mnt/anas-ahr/tank'], result: { stdout: `Overall:\n    Device size:\t\t${LV_SIZE}\n    Used:\t\t1048576\n    Free (estimated):\t\t${LV_SIZE - 2 * 1048576}\t(min: ${LV_SIZE - 4 * 1048576})\n`, stderr: '', exitCode: 0 } })
  mock.addFixture({ command: '/usr/bin/btrfs', result: { stdout: '', stderr: '', exitCode: 0 } })
}

// The captured ZFS-root node (ZFS-root stunt node, PVE 9.2.2, 2026-11-13) —
// #85's shape: `/` IS a ZFS dataset mount (the boot dataset), so an ungated
// mountpoint match claimed every path below it. Exact capture bytes:
// fixtures/mounts/findmnt-zfs-root.json + the node's `zfs list`.
const __dirname = dirname(fileURLToPath(import.meta.url))
const ZFS_ROOT_LIST = 'rpool\t/rpool\nrpool/ROOT\t/rpool/ROOT\nrpool/ROOT/pve-1\t/\nrpool/data\t/rpool/data\nrpool/var-lib-vz\t/var/lib/vz\n'
const ZFS_ROOT_TABLE = readFileSync(join(__dirname, '../../fixtures/mounts/findmnt-zfs-root.json'), 'utf-8')

describe('resolveSelfServiceTarget (smbsvc.1)', () => {
  it('a share path under a ZFS dataset mountpoint resolves to that dataset', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, 'testpool\t/testpool\ntestpool/media\t/testpool/media\n')
    assert.deepEqual(await resolveSelfServiceTarget(mock, '/testpool/media/sub'), { kind: 'zfs', dataset: 'testpool/media' })
  })

  it('a share path under an AHR pool mountpoint resolves to that pool', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, '') // no ZFS datasets at all
    addAhrPoolFixtures(mock)
    const tank = (await readAhrPools(mock)).find(p => p.name === 'tank')!
    assert.deepEqual(await resolveSelfServiceTarget(mock, '/mnt/anas-ahr/tank/media'), { kind: 'ahr', pool: 'tank', poolRecord: tank })
  })

  it('a path on neither stack resolves to null', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, '')
    // A READABLE-empty AHR topology (mdstat answers, no arrays) — a node with
    // no AHR pools at all. An UNREADABLE topology is not this: it must fail
    // loud (D12), never claim the path is off both stacks.
    mock.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: 'Personalities : [raid1]\nunused devices: <none>\n', stderr: '', exitCode: 0 } })
    assert.equal(await resolveSelfServiceTarget(mock, '/srv/scratch'), null)
  })

  it('a ZFS-root node: an AHR pool path resolves to the POOL, not the boot dataset (#85)', async () => {
    const mock = new MockExecutor()
    // The captured node exactly: its `zfs list` (the boot dataset mounts at
    // `/`) and its real mount table. Ungated, the boot dataset matched
    // '/mnt/anas-ahr/tank/media' (the root mount is a prefix of everything)
    // and the AHR branch below was unreachable — an AHR share on a ZFS-root
    // node resolved to the WRONG stack (#85's consequence).
    mock.addFixture({ command: ZFS, args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: ZFS_ROOT_LIST, stderr: '', exitCode: 0 } })
    // The capture is from a node with no AHR pool, so the table lacks the
    // pool's mount row. That ONE btrfs node is built by copying the shape of
    // the captured ext4 entry (`/mnt/extra`: target/source/fstype/options);
    // a real ZFS-root node hosting a pool carries exactly such a row, and it
    // is the serving-filesystem fact the #85 gate reads.
    const nodes = parseFindmntTable(ZFS_ROOT_TABLE)!
    nodes.push({ target: '/mnt/anas-ahr/tank', source: '/dev/mapper/tank-tank--vol', fstype: 'btrfs', options: 'rw,relatime' })
    mock.addFixture({ command: FINDMNT, args: ['--json'], result: { stdout: JSON.stringify({ filesystems: nodes }), stderr: '', exitCode: 0 } })
    addAhrPoolFixtures(mock)
    const tank = (await readAhrPools(mock)).find(p => p.name === 'tank')!
    assert.deepEqual(
      await resolveSelfServiceTarget(mock, '/mnt/anas-ahr/tank/media'),
      { kind: 'ahr', pool: 'tank', poolRecord: tank },
    )
  })
})

describe('resolveSelfService — keys, shapes, refusals (smbsvc.1)', () => {
  it('a request touching no feature resolves to undefined', async () => {
    const mock = new MockExecutor()
    assert.equal(await resolveSelfService(mock, '/x', {}, { systemdDir: '/tmp' }), undefined)
    assert.equal(await resolveSelfService(mock, '/x', { readOnly: true }, { systemdDir: '/tmp' }), undefined)
  })

  it('the ZFS shape: relative snapdir + snapdirseverywhere, bucket picked from the schedules', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, 'testpool\t/testpool\ntestpool/media\t/testpool/media\n')
    const dir = await mkdtemp(join(tmpdir(), 'anas-ss-sched-'))
    // One HOURLY schedule on the share's dataset → the finest bucket.
    await writeFile(join(dir, 'anas-snap-hourly.service'), [
      '[Unit]',
      `# X-ANAS-Schedule=${JSON.stringify(schedule({ id: 'hourly', cadence: 'hourly', enabled: true }))}`,
      '',
      '[Service]',
      'Type=oneshot',
      '',
    ].join('\n'), 'utf8')
    const res = await resolveSelfService(mock, '/testpool/media/sub', { previousVersions: { enabled: true } }, { systemdDir: dir })
    assert.deepEqual(res?.keys, { previousVersions: { bucket: 'hourly', snapdir: '.zfs/snapshot', snapdirseverywhere: true } })
    assert.equal(res?.ahrPool, undefined)
    await rm(dir, { recursive: true, force: true })
  })

  it('the AHR shape: absolute snapdir into the pool\'s @snapshots mount, ahrPool named', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, '')
    addAhrPoolFixtures(mock)
    const res = await resolveSelfService(mock, '/mnt/anas-ahr/tank/media', { previousVersions: { enabled: true } }, { systemdDir: '/nonexistent-units' })
    assert.deepEqual(res?.keys, { previousVersions: { bucket: 'daily', snapdir: ahrSnapshotsMountpoint('tank'), snapdirseverywhere: false } })
    assert.equal(res?.ahrPool, 'tank')
  })

  it(`refuses a path on neither stack: "…no snapshots to expose"`, async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, '')
    // A READABLE-empty AHR topology — the honest "no AHR pools" world (D12:
    // an unreadable one must fail loud, not read as "neither stack").
    mock.addFixture({ command: '/usr/bin/cat', args: [...MDSTAT_CAT_ARGS], result: { stdout: 'Personalities : [raid1]\nunused devices: <none>\n', stderr: '', exitCode: 0 } })
    await assert.rejects(
      resolveSelfService(mock, '/srv/scratch', { previousVersions: { enabled: true } }, { systemdDir: '/tmp' }),
      (err: Error) => err.message === `'/srv/scratch' is not on a ZFS dataset or an AHR pool — there are no snapshots to expose`,
    )
  })

  it(`refuses a FLAT-layout AHR pool: "pool 'tank' predates the snapshot layout…"`, async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, '')
    // subvol=/ (no @data) → subvolLayout false; the pool still resolves.
    addAhrPoolFixtures(mock, { subvol: 'subvolid=5,subvol=/' })
    await assert.rejects(
      resolveSelfService(mock, '/mnt/anas-ahr/tank/media', { previousVersions: { enabled: true } }, { systemdDir: '/nonexistent-units' }),
      (err: Error) => err.message === `pool 'tank' predates the snapshot layout — Previous Versions needs @snapshots`,
    )
  })

  it('resolves a SET timeMachine with no system reads — the fruit cap is the quota on BOTH stacks (smbsvc.3)', async () => {
    const mock = new MockExecutor()
    const resolved = await resolveSelfService(mock, '/srv/plain-disk/tm', { timeMachine: { maxSize: 536_870_912_000 } }, { systemdDir: '/tmp' })
    assert.deepEqual(resolved?.keys, { timeMachine: { maxSize: 536_870_912_000 } })
    assert.equal(resolved?.ahrPool, undefined)
    // Like recycle, the decision needs no executor traffic — no bucket, no mount.
    assert.equal(mock.calls.length, 0)
  })

  it('timeMachine rides alongside a Previous Versions enable (both keys resolved together)', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, 'testpool\t/testpool\ntestpool/media\t/testpool/media\n')
    const resolved = await resolveSelfService(mock, '/testpool/media', { previousVersions: { enabled: true }, timeMachine: { maxSize: 536_870_912_000 } }, { systemdDir: '/nonexistent-units' })
    assert.equal(resolved?.keys.previousVersions?.bucket, 'daily')
    assert.deepEqual(resolved?.keys.timeMachine, { maxSize: 536_870_912_000 })
  })

  it('resolves a SET recycle with no system reads at all — the bin lives on the share\'s own filesystem', async () => {
    const mock = new MockExecutor()
    for (const purgeDays of [7, 14, 30, 90, null] as const) {
      const resolved = await resolveSelfService(mock, '/srv/plain-disk/media', { recycle: { purgeDays } }, { systemdDir: '/tmp' })
      assert.deepEqual(resolved?.keys, { recycle: { purgeDays } }, `purgeDays ${purgeDays}`)
      assert.equal(resolved?.ahrPool, undefined)
    }
    // The decision needs no executor traffic: not even one command was run.
    assert.equal(mock.calls.length, 0)
  })

  it('recycle rides alongside a Previous Versions enable (both keys resolved together)', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, 'testpool\t/testpool\ntestpool/media\t/testpool/media\n')
    const resolved = await resolveSelfService(mock, '/testpool/media', { previousVersions: { enabled: true }, recycle: { purgeDays: 30 } }, { systemdDir: '/nonexistent-units' })
    assert.equal(resolved?.keys.recycle?.purgeDays, 30)
    assert.equal(resolved?.keys.previousVersions?.bucket, 'daily')
  })

  it('clearing stays a permitted no-op shape (previousVersions/recycle/timeMachine = null)', async () => {
    const mock = new MockExecutor()
    const pv = await resolveSelfService(mock, '/x', { previousVersions: null }, { systemdDir: '/tmp' })
    assert.deepEqual(pv?.keys, { previousVersions: null })
    const clearAll = await resolveSelfService(mock, '/x', { previousVersions: { enabled: false }, recycle: null, timeMachine: null }, { systemdDir: '/tmp' })
    assert.deepEqual(clearAll?.keys, { previousVersions: null, recycle: null, timeMachine: null })
  })
})

describe('shareAvailableBytes — the cap suggestion\'s input (smbsvc.3)', () => {
  it('the ZFS dataset\'s `available`, read with -Hp', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, 'testpool\t/testpool\ntestpool/media\t/testpool/media\n')
    mock.addFixture({ command: ZFS, args: ['get', '-Hp', '-o', 'value', 'available', '--', 'testpool/media'], result: { stdout: '1099511627776\n', stderr: '', exitCode: 0 } })
    assert.equal(await shareAvailableBytes(mock, '/testpool/media/sub'), 1_099_511_627_776)
  })

  it('the AHR pool\'s free bytes, from the SAME pool read everything else uses', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, '') // no ZFS datasets
    addAhrPoolFixtures(mock)
    const pools = await readAhrPools(mock)
    const pool = pools.find(p => p.name === 'tank')!
    assert.equal(await shareAvailableBytes(mock, '/mnt/anas-ahr/tank/media'), pool.capacity.freeBytes)
  })

  it('FAIL-OPEN undefined: a plain dir, a failed read, an unparseable value', async () => {
    const mock = new MockExecutor()
    addZfsFootprintFixtures(mock, '')
    assert.equal(await shareAvailableBytes(mock, '/srv/scratch'), undefined, 'neither stack → undefined')

    const failRead = new MockExecutor()
    addZfsFootprintFixtures(failRead, 'testpool\t/testpool\ntestpool/media\t/testpool/media\n')
    failRead.addFixture({ command: ZFS, args: ['get', '-Hp', '-o', 'value', 'available', '--', 'testpool/media'], result: { stdout: '', stderr: 'dataset gone', exitCode: 1 } })
    assert.equal(await shareAvailableBytes(failRead, '/testpool/media'), undefined, 'failed read → undefined')

    const garbage = new MockExecutor()
    addZfsFootprintFixtures(garbage, 'testpool\t/testpool\ntestpool/media\t/testpool/media\n')
    garbage.addFixture({ command: ZFS, args: ['get', '-Hp', '-o', 'value', 'available', '--', 'testpool/media'], result: { stdout: 'not-a-number\n', stderr: '', exitCode: 0 } })
    assert.equal(await shareAvailableBytes(garbage, '/testpool/media'), undefined, 'unparseable → undefined')
  })
})

describe('ensureAhrSnapshotsMount — ONE fstab line, mounted once (smbsvc.1)', () => {
  let dir: string
  let fstabPath: string

  let savedBase: string | undefined
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ss-fstab-'))
    fstabPath = join(dir, 'fstab')
    await writeFile(fstabPath, '# anas test fstab\n', 'utf8')
    // cr.52s-a: the mount runs through a directory the daemon OPENS (fd pin),
    // so the snapshots base is a real directory under the tempdir — the mkdir
    // itself is a mocked command, so the test makes the directory.
    savedBase = process.env.ANAS_AHR_SNAPSHOTS_MOUNT_BASE
    process.env.ANAS_AHR_SNAPSHOTS_MOUNT_BASE = join(dir, 'snaps')
  })
  afterEach(async () => {
    if (savedBase === undefined)
      delete process.env.ANAS_AHR_SNAPSHOTS_MOUNT_BASE
    else
      process.env.ANAS_AHR_SNAPSHOTS_MOUNT_BASE = savedBase
    await rm(dir, { recursive: true, force: true })
  })

  it('writes the read-only @snapshots line, makes the mountpoint dir, and mounts it now — through the opened directory (cr.52s-a P3)', async () => {
    const mp = ahrSnapshotsMountpoint('tank')
    await mkdir(mp, { recursive: true })
    const mock = new MockExecutor()
    mock.addFixture({ command: FINDMNT, args: ['-n', '-o', 'TARGET', mp], result: { stdout: '', stderr: '', exitCode: 1 } })
    mock.addFixture({ command: '/usr/bin/mkdir', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/mount', result: { stdout: '', stderr: '', exitCode: 0 } })
    await ensureAhrSnapshotsMount(mock, fstabPath, 'tank')
    const fstab = await readFile(fstabPath, 'utf8')
    const line = fstab.split('\n').find(l => l.includes(mp))
    assert.ok(line, 'the @snapshots mount line exists')
    assert.equal(line, `/dev/tank/tank-vol ${mp} btrfs ro,nofail,subvol=@snapshots 0 0`)
    // The mountpoint directory was made (mount does not create it — the live
    // proof caught the silent failure this was) and the mount happened NOW,
    // DIRECTLY from the line through the daemon-opened directory (cr.52s-a:
    // `mount <mountpoint>` resolved the path string instead).
    assert.deepEqual(mock.calls.find(c => c.command === '/usr/bin/mkdir'), { command: '/usr/bin/mkdir', args: ['-p', mp] })
    const mountCall = mock.calls.find(c => c.command === '/usr/bin/mount')!
    // cr.52s-e: the LINE above keeps `nofail`; the direct mount's `-o` does not.
    assert.deepEqual(mountCall.args, ['-c', '-t', 'btrfs', '-o', 'ro,subvol=@snapshots', '--', '/dev/tank/tank-vol', '/proc/self/fd/3/.'])
    assert.deepEqual(mountCall.fdPaths, [mp])
  })

  it('an EXISTING line is mounted as stored (an operator\'s edit of it is the configuration)', async () => {
    const mp = ahrSnapshotsMountpoint('tank')
    await mkdir(mp, { recursive: true })
    await writeFile(fstabPath, `/dev/tank/tank-vol ${mp} btrfs ro,noatime,nofail,subvol=@snapshots 0 0\n`)
    const mock = new MockExecutor()
    mock.addFixture({ command: FINDMNT, args: ['-n', '-o', 'TARGET', mp], result: { stdout: '', stderr: '', exitCode: 1 } })
    mock.addFixture({ command: '/usr/bin/mkdir', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/mount', result: { stdout: '', stderr: '', exitCode: 0 } })
    await ensureAhrSnapshotsMount(mock, fstabPath, 'tank')
    const mountCall = mock.calls.find(c => c.command === '/usr/bin/mount')!
    // cr.52s-e: mounted from the line's KERNEL options — `noatime` and the
    // subvol ride the argv, the line's userspace `nofail` does not.
    assert.equal(mountCall.args[mountCall.args.indexOf('-o') + 1], 'ro,noatime,subvol=@snapshots')
  })

  it('a mountpoint that is a SYMLINK when the mount runs fails with the sentence — nothing mounted through it', async () => {
    const mp = ahrSnapshotsMountpoint('tank')
    await mkdir(join(dir, 'snaps'), { recursive: true })
    await symlink(join(dir, 'elsewhere'), mp)
    await mkdir(join(dir, 'elsewhere'))
    const mock = new MockExecutor()
    mock.addFixture({ command: FINDMNT, args: ['-n', '-o', 'TARGET', mp], result: { stdout: '', stderr: '', exitCode: 1 } })
    mock.addFixture({ command: '/usr/bin/mkdir', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/mount', result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      ensureAhrSnapshotsMount(mock, fstabPath, 'tank'),
      (err: Error) => err.message.includes(`'${mp}' failed to mount`) && err.message.includes('symlink'),
    )
    assert.ok(!mock.calls.some(c => c.command === '/usr/bin/mount'), 'no mount argv')
  })

  it('a FAILED mount after a FAILED reload says BOTH — the mount error and the stale systemd (2026-11-27)', async () => {
    const mp = ahrSnapshotsMountpoint('tank')
    await mkdir(mp, { recursive: true })
    const mock = new MockExecutor()
    mock.addFixture({ command: FINDMNT, args: ['-n', '-o', 'TARGET', mp], result: { stdout: '', stderr: '', exitCode: 1 } })
    mock.addFixture({ command: '/usr/bin/mkdir', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/mount', result: { stdout: '', stderr: 'mount point does not exist', exitCode: 2 } })
    mock.addFixture({ command: '/usr/bin/systemctl', args: ['daemon-reload'], result: { stdout: '', stderr: 'injected reload failure', exitCode: 1 } })
    await assert.rejects(
      ensureAhrSnapshotsMount(mock, fstabPath, 'tank'),
      (err: Error) => err.message === `the Previous Versions snapshots mount at '${mp}' failed to mount: mount point does not exist; systemd also did not reload after its line was written in ${fstabPath} (injected reload failure) — run 'systemctl daemon-reload'`,
    )
  })

  it('a FAILED mount fails loudly with the sentence (never a completed job over a missing mount)', async () => {
    // The live-proof finding: `mount` says "mount point does not exist" and the
    // old code completed the job anyway — the feature enabled against a snapdir
    // that was never mounted. The mount's stderr must surface.
    await mkdir(ahrSnapshotsMountpoint('tank'), { recursive: true })
    const mock = new MockExecutor()
    mock.addFixture({ command: FINDMNT, args: ['-n', '-o', 'TARGET', ahrSnapshotsMountpoint('tank')], result: { stdout: '', stderr: '', exitCode: 1 } })
    mock.addFixture({ command: '/usr/bin/mkdir', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/mount', result: { stdout: '', stderr: 'mount point does not exist', exitCode: 2 } })
    await assert.rejects(
      ensureAhrSnapshotsMount(mock, fstabPath, 'tank'),
      (err: Error) => err.message.includes(`'${ahrSnapshotsMountpoint('tank')}' failed to mount`)
        && err.message.includes('mount point does not exist'),
    )
  })

  it('a second ensure rewrites nothing and does not mount again (idempotent)', async () => {
    const mock = new MockExecutor()
    mock.addFixture({ command: FINDMNT, result: { stdout: `${ahrSnapshotsMountpoint('tank')}\n`, stderr: '', exitCode: 0 } })
    await ensureAhrSnapshotsMount(mock, fstabPath, 'tank')
    // The line is added; findmnt says it is mounted → no mount command.
    const once = await readFile(fstabPath, 'utf8')
    assert.ok(once.includes(ahrSnapshotsMountpoint('tank')), once)
    assert.equal(mock.calls.filter(c => c.command === '/usr/bin/mount').length, 0)

    await ensureAhrSnapshotsMount(mock, fstabPath, 'tank')
    const twice = await readFile(fstabPath, 'utf8')
    assert.equal(twice, once, 'the fstab line is written ONCE')
  })

  it('the mount STAYS when the feature is later turned off (nothing removes it)', async () => {
    // By design the disable path never calls this service — the assertion is
    // the contract statement: there is no removal verb here to call.
    const mock = new MockExecutor()
    mock.addFixture({ command: FINDMNT, result: { stdout: `${ahrSnapshotsMountpoint('tank')}\n`, stderr: '', exitCode: 0 } })
    await ensureAhrSnapshotsMount(mock, fstabPath, 'tank')
    const after = await readFile(fstabPath, 'utf8')
    assert.ok(after.includes(ahrSnapshotsMountpoint('tank')), after)
  })

  it('a daemon-reload that fails after the line was written: the line stays, the mount still runs, and the outcome says so (ruling 2026-11-27)', async () => {
    const mp = ahrSnapshotsMountpoint('tank')
    await mkdir(mp, { recursive: true })
    const mock = new MockExecutor()
    mock.addFixture({ command: FINDMNT, args: ['-n', '-o', 'TARGET', mp], result: { stdout: '', stderr: '', exitCode: 1 } })
    mock.addFixture({ command: '/usr/bin/mkdir', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/mount', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/systemctl', args: ['daemon-reload'], result: { stdout: '', stderr: 'injected reload failure', exitCode: 1 } })

    const outcome = await ensureAhrSnapshotsMount(mock, fstabPath, 'tank')

    // The line is written and STAYS — the config is the state.
    const line = (await readFile(fstabPath, 'utf8')).split('\n').find(l => l.includes(mp))
    assert.equal(line, `/dev/tank/tank-vol ${mp} btrfs ro,nofail,subvol=@snapshots 0 0`)
    // The mount went ahead anyway.
    assert.ok(mock.calls.some(c => c.command === '/usr/bin/mount'))
    // And the caller is told what systemd missed.
    assert.deepEqual(outcome, { mountpoint: mp, wrote: true, reload: { ran: true, ok: false, message: 'injected reload failure' } })
  })

  it('a line already stored writes nothing and this call owes no reload', async () => {
    const mp = ahrSnapshotsMountpoint('tank')
    await writeFile(fstabPath, `/dev/tank/tank-vol ${mp} btrfs ro,noatime,nofail,subvol=@snapshots 0 0\n`)
    const mock = new MockExecutor()
    mock.addFixture({ command: FINDMNT, result: { stdout: `${mp}\n`, stderr: '', exitCode: 0 } })
    const outcome = await ensureAhrSnapshotsMount(mock, fstabPath, 'tank')
    assert.deepEqual(outcome, { mountpoint: mp, wrote: false })
    assert.ok(!mock.calls.some(c => c.command === '/usr/bin/systemctl'), 'no write, no reload')
  })
})
