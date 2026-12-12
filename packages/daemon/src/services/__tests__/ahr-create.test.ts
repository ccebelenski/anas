import type { MockFixture } from '../../executor/mock.js'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import fsp, { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MockExecutor } from '../../executor/mock.js'
import { addMount, getMount, parseFstab, removeMount } from '../../parsers/fstab.js'
import { VGS_ARGS } from '../../parsers/lvm-report.js'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { ROLLED_BACK_MARKER } from '../ahr-create-status.js'
import { AHR_ISCSI_DEVICE_TIMEOUT_OPTION, AHR_ISCSI_ORDERING_OPTION, changeAhrMountpoint, createAhrPool, ensureAhrTargetOrdering, remountAhrPool } from '../ahr-create.js'
import { LVM_MIXED_BLOCK_ARGS } from '../ahr-exec.js'
import { AHR_FINDMNT_ARGS } from '../ahr-topology.js'

/**
 * AHR create — exact command-sequence (argv) regression against the small
 * 2-disk AHR-1 pool, plus the 3-disk multi-band shape. The sgdisk geometry
 * triplets, the explicit --data-offset on every mdadm --create, the
 * pin-then-initramfs ordering, and the fstab round-trip are all locked here.
 */

const GIB = 1024 ** 3
const SMALL = 'ata-ANAS_SMALL_2G'
const BIG = 'ata-ANAS_BIG_3G'
const MID = 'ata-ANAS_MID_3G'
const UUID_R1 = 'aaaaaaaa:bbbbbbbb:cccccccc:dddddddd'
const UUID_R2 = '11111111:22222222:33333333:44444444'

const FSTAB_SEED = [
  '# static file system information',
  'UUID=abc / ext4 errors=remount-ro 0 1',
  '',
].join('\n')

function okOnly(executor: MockExecutor, commands: string[]): void {
  for (const command of commands)
    executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
}

describe('createAhrPool (Epic 11 + AHR)', () => {
  let dir: string
  let fstabPath: string
  let confPath: string
  let mountBase: string
  const progress: string[] = []

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ahr-create-'))
    fstabPath = join(dir, 'fstab')
    confPath = join(dir, 'mdadm.conf')
    mountBase = join(dir, 'mnt')
    // cr.52s-f F6: the create makes the mountpoint THROUGH ITS OPENED PARENT and
    // never chains — the base exists up front, as /mnt/anas-ahr does on a node.
    await mkdir(mountBase)
    await writeFile(fstabPath, FSTAB_SEED)
    progress.length = 0
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /**
   * `priority` fixtures are registered FIRST so they win: the mock resolves a
   * command-only fixture by first registration, so a failure injected after the
   * blanket success list would simply never match.
   */
  function creationExecutor(priority: MockFixture[] = []): MockExecutor {
    const executor = new MockExecutor()
    for (const fixture of priority)
      executor.addFixture(fixture)
    // H6: the name-occupancy check reads /proc/mdstat, the partition labels and
    // LVM volume groups — a real node always answers these. Empty mdstat (no
    // live arrays), no labels, no VG of the new name.
    executor.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: { stdout: 'Personalities : []\nunused devices: <none>\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/lsblk', args: ['-J', '-o', 'NAME,PARTLABEL'], result: { stdout: JSON.stringify({ blockdevices: [] }), stderr: '', exitCode: 0 } })
    // cr3 AHR-CORE-H1: the rollback's teardown reads the mount table STRICTLY
    // (an unreadable one stops it) — a real node always answers; nothing is
    // mounted in these worlds.
    executor.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: { stdout: JSON.stringify({ filesystems: [] }), stderr: '', exitCode: 0 } })
    okOnly(executor, [
      '/usr/sbin/wipefs',
      '/usr/sbin/sgdisk',
      '/usr/bin/udevadm',
      '/usr/sbin/pvcreate',
      '/usr/sbin/vgcreate',
      '/usr/sbin/lvcreate',
      '/usr/sbin/mkfs.btrfs',
      '/usr/bin/btrfs', // subvolume create @data / @snapshots (§12)
      '/usr/sbin/update-initramfs',
      '/usr/bin/systemctl',
      '/usr/bin/mount',
      '/usr/bin/umount', // top-level unmount after carving the subvolumes
      '/usr/bin/perl',
      '/usr/sbin/mdadm', // --create / fallback
      '/usr/sbin/vgs', // the occupancy check (empty report = no VG)
      '/usr/sbin/pvs', // the rollback teardown's gate (empty report)
      // The rollback teardown's LV read — a real `lvs` lists every LV on the
      // host and answers 0 even with no VGs, and since cr.31b an unreadable
      // one STOPS the destroy (fail closed) instead of reading as "no LVs".
      '/usr/sbin/lvs',
    ])
    return executor
  }

  /** Nothing destructive ran before a refusal — the rule every pre-wipe check keeps. */
  const refusesBeforeWiping = (executor: MockExecutor): void => {
    for (const command of ['/usr/sbin/wipefs', '/usr/sbin/sgdisk'])
      assert.ok(!executor.calls.some(c => c.command === command), `${command} must not run before the refusal`)
    assert.ok(!executor.calls.some(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--create'), 'no mdadm --create before the refusal')
  }

  it('2-disk AHR-1: the exact end-to-end argv sequence', async () => {
    const executor = creationExecutor()
    executor.addFixture({
      command: '/usr/sbin/mdadm',
      args: ['--detail', '--export', '/dev/md/t2-r1'],
      result: { stdout: `MD_NAME=t2-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 },
    })
    // Ghost-clearing pass: partitions resolve to kernel names with no md holders.
    executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${SMALL}-part1`], result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${BIG}-part1`], result: { stdout: '/dev/sdy1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })

    const result = await createAhrPool(
      executor,
      // Deliberately unsorted input — the service orders ascending by size.
      { name: 't2', tier: 'ahr1', disks: [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }] },
      m => progress.push(m),
      { fstabPath, mdadmConfPath: confPath, mountBase },
    )

    assert.deepEqual(result, { created: 't2', mountpoint: join(mountBase, 't2'), arrays: ['t2-r1'] })
    // The two MOUNT calls additionally carry the inherited pin fd —
    // O_RDONLY|O_DIRECTORY|O_NOFOLLOW, not O_PATH (cr.52r D3; cr.52s-f F4:
    // fs.constants.O_PATH is undefined on node 22 and 26) — compare
    // command+args here, and pin the fd's resolved path below.
    assert.deepEqual(executor.calls.map(c => ({ command: c.command, args: c.args })), [
      // Job-time name re-check (ident.3, H6): no live `t2-r<N>` array, no pin,
      // no `t2-*` partition label, no VG named `t2` — read before the first
      // destructive command.
      { command: '/usr/bin/cat', args: ['/proc/mdstat'] },
      { command: '/usr/bin/lsblk', args: ['-J', '-o', 'NAME,PARTLABEL'] },
      { command: '/usr/sbin/vgs', args: VGS_ARGS },
      // wipe + partition, ascending size order (§2.1); only the protected
      // band gets a slice (§2.6) — BIG's 2–3 GiB region stays raw.
      { command: '/usr/sbin/wipefs', args: ['-a', `/dev/disk/by-id/${SMALL}`] },
      { command: '/usr/sbin/sgdisk', args: ['--zap-all', `/dev/disk/by-id/${SMALL}`] },
      // SMALL's slice reaches its end → clamps to last-usable (end token 0, GT-4).
      { command: '/usr/sbin/sgdisk', args: ['-n', '1:1M:0', '-t', '1:FD00', '-c', '1:t2-d1-b1', `/dev/disk/by-id/${SMALL}`] },
      { command: '/usr/sbin/wipefs', args: ['-a', `/dev/disk/by-id/${BIG}`] },
      { command: '/usr/sbin/sgdisk', args: ['--zap-all', `/dev/disk/by-id/${BIG}`] },
      // BIG's slice ends below its usable size → exact +size (2048M − 1M start).
      { command: '/usr/sbin/sgdisk', args: ['-n', '1:1M:+2047M', '-t', '1:FD00', '-c', '1:t2-d2-b1', `/dev/disk/by-id/${BIG}`] },
      { command: '/usr/bin/udevadm', args: ['settle', '--timeout=60'] },
      // Ghost-clearing (11.8 live-proof catch): old superblocks INSIDE the new
      // partitions can be resurrected by udev incremental assembly — resolve
      // each partition, check holders, wipe partition signatures, resettle.
      { command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${SMALL}-part1`] },
      { command: '/usr/bin/ls', args: ['/sys/class/block/sdx1/holders'] },
      { command: '/usr/sbin/wipefs', args: ['-a', `/dev/disk/by-id/${SMALL}-part1`] },
      { command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${BIG}-part1`] },
      { command: '/usr/bin/ls', args: ['/sys/class/block/sdy1/holders'] },
      { command: '/usr/sbin/wipefs', args: ['-a', `/dev/disk/by-id/${BIG}-part1`] },
      { command: '/usr/bin/udevadm', args: ['settle', '--timeout=60'] },
      // One array, explicit data offset (4 MiB = 8192 sectors for a <512 GiB member).
      { command: '/usr/sbin/mdadm', args: [
        '--create',
        '/dev/md/t2-r1',
        '--level=raid1',
        '--raid-devices=2',
        '--metadata=1.2',
        '--name=t2-r1',
        '--data-offset=8192s',
        '--bitmap=internal',
        '--run',
        `/dev/disk/by-id/${SMALL}-part1`,
        `/dev/disk/by-id/${BIG}-part1`,
      ] },
      // The array's identity, read at once from the device just created
      // (ident.3) — a rollback before the pin still knows which array is ours.
      { command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t2-r1'] },
      // The fresh array is wiped before ANYTHING ELSE reads it (issue #17):
      // stale LVM PV labels sit at the md data offset, INSIDE the members.
      { command: '/usr/sbin/wipefs', args: ['-a', '/dev/md/t2-r1'] },
      // Pin + hook in one write, then the reloads the movement earns: the
      // initramfs, then the monitor restart (own.11, PROGRAM line changed).
      { command: '/usr/sbin/update-initramfs', args: ['-u'] },
      { command: '/usr/bin/systemctl', args: ['try-restart', 'mdmonitor.service'] },
      // Every LVM call carries allow_mixed_block_sizes (issue #8): AHR bands
      // legitimately differ in logical block size on mixed media, and LVM
      // refuses that by default — after the disks are already wiped.
      { command: '/usr/sbin/pvcreate', args: [...LVM_MIXED_BLOCK_ARGS, '/dev/md/t2-r1'] },
      { command: '/usr/sbin/vgcreate', args: [...LVM_MIXED_BLOCK_ARGS, 't2', '/dev/md/t2-r1'] },
      { command: '/usr/sbin/lvcreate', args: [...LVM_MIXED_BLOCK_ARGS, '-y', '-l', '100%FREE', '-n', 't2-vol', 't2'] },
      // btrfs is always single-data/dup-metadata — never btrfs-RAID — and its
      // sector size is EXPLICIT, not inherited from the CPU page size (it is
      // what keeps a mixed-block-size LV mountable).
      { command: '/usr/sbin/mkfs.btrfs', args: ['-L', 't2', '-d', 'single', '-m', 'dup', '--sectorsize', '4096', '/dev/t2/t2-vol'] },
      // §12 subvolume layout: mount the top-level, carve @data + @snapshots,
      // unmount — then the pool mounts subvol=@data. cr.52r D3: both mounts go
      // through the daemon-OPENED directory (target /proc/self/fd/3, `-c`), with
      // the child inheriting the pin fd (O_RDONLY|O_DIRECTORY|O_NOFOLLOW, not
      // O_PATH — cr.52s-f F4: fs.constants.O_PATH is undefined on node 22/26).
      { command: '/usr/bin/mount', args: ['-c', '-t', 'btrfs', '-o', 'subvolid=5', '--', '/dev/t2/t2-vol', '/proc/self/fd/3/.'] },
      { command: '/usr/bin/btrfs', args: ['subvolume', 'create', join(mountBase, 't2', '@data')] },
      { command: '/usr/bin/btrfs', args: ['subvolume', 'create', join(mountBase, 't2', '@snapshots')] },
      { command: '/usr/bin/umount', args: ['--', join(mountBase, 't2')] },
      { command: '/usr/bin/systemctl', args: ['daemon-reload'] },
      // cr.52s-e: the ANAS-default LINE (asserted below) carries `nofail` and
      // the iSCSI ordering pair; the direct mount's `-o` carries only `subvol=@data`.
      { command: '/usr/bin/mount', args: ['-c', '-t', 'btrfs', '-o', 'subvol=@data', '--', '/dev/t2/t2-vol', '/proc/self/fd/3/.'] },
      executor.calls.at(-1)!, // perl notify — argv asserted below
    ])
    // cr.52r D3: the inherited fd of BOTH mounts resolves to the pool's
    // mountpoint directory (the kernel target /proc/self/fd/3 is that dir).
    for (const m of executor.calls.filter(c => c.command === '/usr/bin/mount'))
      assert.equal(m.fdPaths?.[0], join(mountBase, 't2'), 'mount fd resolves to the pool mountpoint')
    const notify = executor.calls.at(-1)!
    assert.equal(notify.command, '/usr/bin/perl')
    assert.equal(notify.args[2], 'info')
    assert.equal(notify.args[3], 'AHR pool created')

    // fstab round-trip: seed preserved byte-for-byte, one appended line, nofail.
    const fstab = await readFile(fstabPath, 'utf8')
    assert.ok(fstab.startsWith(FSTAB_SEED.trimEnd()))
    // fstab carries subvol=@data (§12) so the mountpoint mounts the data subvolume.
    // The line carries the LIO boot-ordering option from `iscsi.8`: an AHR
    // pool's `nofail` mount has no static anchor a drop-in can name, and losing
    // that race makes LIO create a 0-byte placeholder at an image LUN's path.
    // It also carries the O3 device-timeout so a pool that never assembles gives
    // up its `.device` job instead of holding the boot for the 90 s default.
    assert.ok(fstab.includes(`/dev/t2/t2-vol ${join(mountBase, 't2')} btrfs nofail,subvol=@data,x-systemd.before=rtslib-fb-targetctl.service,x-systemd.device-timeout=45s 0 0`), fstab)

    // mdadm.conf gained the ARRAY pin + the monitor PROGRAM hook.
    const conf = await readFile(confPath, 'utf8')
    assert.ok(conf.includes('/dev/md/t2-r1'))
    assert.ok(conf.includes(UUID_R1))
    assert.ok(conf.includes('PROGRAM /usr/local/bin/anas-md-event'))

    // The mountpoint directory was created.
    assert.ok((await stat(join(mountBase, 't2'))).isDirectory())

    assert.ok(progress.length >= 8, `progress updates at each stage (got ${progress.length})`)
  })

  it('3-disk AHR-1 (2+3+4 GiB): multi-band geometry, per-band arrays, both pins', async () => {
    const executor = creationExecutor()
    executor.addFixture({
      command: '/usr/sbin/mdadm',
      args: ['--detail', '--export', '/dev/md/t3-r1'],
      result: { stdout: `MD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 },
    })
    executor.addFixture({
      command: '/usr/sbin/mdadm',
      args: ['--detail', '--export', '/dev/md/t3-r2'],
      result: { stdout: `MD_UUID=${UUID_R2}\n`, stderr: '', exitCode: 0 },
    })

    const result = await createAhrPool(
      executor,
      { name: 't3', tier: 'ahr1', disks: [
        { id: SMALL, usableBytes: 2 * GIB },
        { id: MID, usableBytes: 3 * GIB },
        { id: BIG, usableBytes: 4 * GIB },
      ] },
      m => progress.push(m),
      { fstabPath, mdadmConfPath: confPath, mountBase },
    )
    assert.deepEqual(result.arrays, ['t3-r1', 't3-r2'])

    const sgdisk = executor.calls.filter(c => c.command === '/usr/sbin/sgdisk' && c.args[0] === '-n')
    assert.deepEqual(sgdisk.map(c => c.args), [
      // d1 (2 GiB): band-1 slice clamps to its end.
      ['-n', '1:1M:0', '-t', '1:FD00', '-c', '1:t3-d1-b1', `/dev/disk/by-id/${SMALL}`],
      // d2 (3 GiB): band-1 exact, band-2 clamps (its topmost slice reaches its end).
      ['-n', '1:1M:+2047M', '-t', '1:FD00', '-c', '1:t3-d2-b1', '-n', '2:2048M:0', '-t', '2:FD00', '-c', '2:t3-d2-b2', `/dev/disk/by-id/${MID}`],
      // d3 (4 GiB): band-1 + band-2 exact; the 3–4 GiB wasted top band gets
      // NO partition (§2.6 — stays raw for future re-banding).
      ['-n', '1:1M:+2047M', '-t', '1:FD00', '-c', '1:t3-d3-b1', '-n', '2:2048M:+1024M', '-t', '2:FD00', '-c', '2:t3-d3-b2', `/dev/disk/by-id/${BIG}`],
    ])

    const creates = executor.calls.filter(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--create')
    assert.deepEqual(creates.map(c => c.args), [
      ['--create', '/dev/md/t3-r1', '--level=raid5', '--raid-devices=3', '--metadata=1.2', '--name=t3-r1', '--data-offset=8192s', '--bitmap=internal', '--run', `/dev/disk/by-id/${SMALL}-part1`, `/dev/disk/by-id/${MID}-part1`, `/dev/disk/by-id/${BIG}-part1`],
      ['--create', '/dev/md/t3-r2', '--level=raid1', '--raid-devices=2', '--metadata=1.2', '--name=t3-r2', '--data-offset=8192s', '--bitmap=internal', '--run', `/dev/disk/by-id/${MID}-part2`, `/dev/disk/by-id/${BIG}-part2`],
    ])
    // Every --create carries an explicit --data-offset (GT-5).
    assert.ok(creates.every(c => c.args.some(a => a.startsWith('--data-offset='))))

    const vgcreate = executor.calls.find(c => c.command === '/usr/sbin/vgcreate')!
    assert.deepEqual(vgcreate.args, [...LVM_MIXED_BLOCK_ARGS, 't3', '/dev/md/t3-r1', '/dev/md/t3-r2'])

    const conf = await readFile(confPath, 'utf8')
    assert.ok(conf.includes(UUID_R1))
    assert.ok(conf.includes(UUID_R2))
  })

  // Issue #8: the multi-band shape above is exactly the one that breaks when a
  // 4Kn disk is in the mix — band 1 becomes a 4096-block array and band 2 a
  // 512-block one, and vgcreate refuses AFTER the wipe and the mdadm --create.
  // The flag is not decoration on one call; every LVM verb must carry it.
  it('EVERY LVM call carries allow_mixed_block_sizes (issue #8)', async () => {
    const executor = creationExecutor()
    executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t3-r1'], result: { stdout: `MD_NAME=t3-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t3-r2'], result: { stdout: `MD_NAME=t3-r2\nMD_UUID=${UUID_R2}\n`, stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })

    await createAhrPool(
      executor,
      {
        name: 't3',
        tier: 'ahr1',
        // A genuinely mixed selection: the 4 GiB disk reports 4Kn.
        disks: [
          { id: SMALL, usableBytes: 2 * GIB },
          { id: MID, usableBytes: 3 * GIB },
          { id: BIG, usableBytes: 4 * GIB, logicalSectorSize: 4096 },
        ],
      },
      m => progress.push(m),
      { fstabPath, mdadmConfPath: confPath, mountBase },
    )

    for (const command of ['/usr/sbin/pvcreate', '/usr/sbin/vgcreate', '/usr/sbin/lvcreate']) {
      const calls = executor.calls.filter(c => c.command === command)
      assert.ok(calls.length > 0, `${command} was never called`)
      for (const call of calls) {
        assert.deepEqual(
          call.args.slice(0, LVM_MIXED_BLOCK_ARGS.length),
          LVM_MIXED_BLOCK_ARGS,
          `${command} must lead with ${LVM_MIXED_BLOCK_ARGS.join(' ')}`,
        )
      }
    }

    // btrfs states its sector size rather than inheriting the CPU page size —
    // 4096 is what satisfies the 4Kn band's logical block size.
    const mkfs = executor.calls.find(c => c.command === '/usr/sbin/mkfs.btrfs')!
    assert.deepEqual(mkfs.args.slice(-3), ['--sectorsize', '4096', '/dev/t3/t3-vol'])
  })

  // Issue #17 (pve5, 2026-08-09): recreating a just-destroyed pool with the same
  // deterministic geometry died at `pvcreate` — "Can't initialize physical volume
  // "/dev/md126" of volume group "chiaahr2" without -ff". The dead pool's PV
  // label + VG metadata sit at the md DATA OFFSET, inside the member partitions,
  // which no partition- or disk-level wipe reaches and which destroy's `pvremove`
  // could not see (its arrays were dead, so LVM never listed those PVs at all).
  // Wiping each fresh md device closes the whole resurrection class.
  it('wipes every fresh md device BEFORE pvcreate (issue #17)', async () => {
    const executor = creationExecutor()
    executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t3-r1'], result: { stdout: `MD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t3-r2'], result: { stdout: `MD_UUID=${UUID_R2}\n`, stderr: '', exitCode: 0 } })

    await createAhrPool(
      executor,
      { name: 't3', tier: 'ahr1', disks: [
        { id: SMALL, usableBytes: 2 * GIB },
        { id: MID, usableBytes: 3 * GIB },
        { id: BIG, usableBytes: 4 * GIB },
      ] },
      m => progress.push(m),
      { fstabPath, mdadmConfPath: confPath, mountBase },
    )

    // Per band: created → wiped → handed to LVM, in that order.
    for (const mdDev of ['/dev/md/t3-r1', '/dev/md/t3-r2']) {
      const created = executor.calls.findIndex(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--create' && c.args[1] === mdDev)
      const wiped = executor.calls.findIndex(c => c.command === '/usr/sbin/wipefs' && c.args.at(-1) === mdDev)
      const pvcreate = executor.calls.findIndex(c => c.command === '/usr/sbin/pvcreate' && c.args.at(-1) === mdDev)
      assert.ok(created >= 0, `${mdDev} was created`)
      assert.ok(wiped >= 0, `${mdDev} was wiped — a fresh array can hold only residue`)
      assert.ok(pvcreate >= 0, `${mdDev} became a PV`)
      assert.ok(created < wiped, `${mdDev}: the wipe follows the array creation`)
      assert.ok(wiped < pvcreate, `${mdDev}: the wipe precedes pvcreate — after it, LVM has already found the old VG`)
    }
    // Unconditional by design: nothing probes first (a device ANAS created one
    // command ago can hold nothing but stale residue), so there is no dry-run
    // inspection pass to make the wipe conditional on.
    assert.ok(!executor.calls.some(c => c.command === '/usr/sbin/wipefs' && c.args.includes('-n')))
  })

  it('refuses when no protected band is possible', async () => {
    const executor = creationExecutor()
    await assert.rejects(
      createAhrPool(
        executor,
        { name: 'bad', tier: 'ahr2', disks: [{ id: SMALL, usableBytes: 2 * GIB }, { id: BIG, usableBytes: 3 * GIB }] },
        () => {},
        { fstabPath, mdadmConfPath: confPath, mountBase },
      ),
      /no protected band/,
    )
    assert.equal(executor.calls.length, 0) // nothing was touched
  })

  // own.11 (b): the pre-wipe mdadm.conf check asks the OWNER what the write
  // target can take. Before lane (a) a conf path under a regular file read as
  // ABSENT (so the check passed) and the write then failed AFTER the wipe; the
  // owner's writableConfPath answers `unreadable` for it, so the check now
  // refuses before the first destructive command, as a dangling symlink does.
  describe('the pre-wipe mdadm.conf check (own.11)', () => {
    function refuseWorld(): MockExecutor {
      const executor = creationExecutor()
      executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t2-r1'], result: { stdout: `MD_NAME=t2-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })
      return executor
    }

    it('a conf path under a regular file refuses the create before any command that wipes', async () => {
      const blocker = join(dir, 'blocker')
      await writeFile(blocker, 'not a directory')
      const under = join(blocker, 'mdadm.conf')
      const executor = refuseWorld()
      await assert.rejects(
        createAhrPool(
          executor,
          { name: 't2', tier: 'ahr1', disks: [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }] },
          m => progress.push(m),
          { fstabPath, mdadmConfPath: under, mountBase },
        ),
        { message: `cannot read mdadm.conf (ENOTDIR) — refusing to create a pool whose monitor hook could not be checked` },
      )
      refusesBeforeWiping(executor)
    })

    it('a dangling symlink at the conf path refuses with the new sentence, before any command that wipes', async () => {
      const target = join(dir, 'missing.conf')
      const link = join(dir, 'link-mdadm.conf')
      await symlink(target, link)
      const executor = refuseWorld()
      await assert.rejects(
        createAhrPool(
          executor,
          { name: 't2', tier: 'ahr1', disks: [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }] },
          m => progress.push(m),
          { fstabPath, mdadmConfPath: link, mountBase },
        ),
        { message: `${link} is a symbolic link whose target cannot be resolved (ENOENT) — an AHR pool cannot be created here until mdadm.conf can be written; nothing was touched` },
      )
      refusesBeforeWiping(executor)
    })
  })

  // Operator ruling 2026-11-28: a reload that fails AFTER mdadm.conf was
  // written leaves the text and finishes the pool; the job fails with a
  // survivors sentence and nothing is rolled back. This replaces "a failed
  // update-initramfs tears the new pool down".
  describe('a failed mdadm.conf reload finishes the pool and fails the job (own.11)', () => {
    const DISKS = [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }]
    const create = (executor: MockExecutor) => createAhrPool(
      executor,
      { name: 't2', tier: 'ahr1', disks: DISKS },
      m => progress.push(m),
      { fstabPath, mdadmConfPath: confPath, mountBase },
    )
    /** The argv sequence of a create that runs to the mount. */
    function completingWorld(priority: MockFixture[] = []): MockExecutor {
      const executor = creationExecutor(priority)
      executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t2-r1'], result: { stdout: `MD_NAME=t2-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${SMALL}-part1`], result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${BIG}-part1`], result: { stdout: '/dev/sdy1\n', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })
      return executor
    }
    /** The pool is FINISHED: the stack below the failed reload ran, and nothing was torn down. */
    function finishedNotRolledBack(executor: MockExecutor): void {
      assert.ok(executor.calls.some(c => c.command === '/usr/sbin/pvcreate'), 'LVM ran after the failed initramfs')
      assert.ok(executor.calls.some(c => c.command === '/usr/sbin/vgcreate'))
      assert.ok(executor.calls.some(c => c.command === '/usr/sbin/mkfs.btrfs'))
      assert.ok(executor.calls.some(c => c.command === '/usr/bin/mount'), 'the pool was mounted')
      assert.ok(!progress.some(m => m.startsWith('Rollback:')), 'no rollback ran')
      for (const never of ['/usr/sbin/lvremove', '/usr/sbin/vgremove', '/usr/sbin/pvremove'])
        assert.ok(!executor.calls.some(c => c.command === never), `${never} must not run`)
      assert.ok(!executor.calls.some(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--stop'), 'no array was stopped')
    }

    it('update-initramfs fails: the pool is finished, nothing rolled back, the job rejects with the survivors sentence, the pins stay', async () => {
      const executor = completingWorld([{ command: '/usr/sbin/update-initramfs', result: { stdout: '', stderr: 'boom', exitCode: 1 } }])
      await assert.rejects(create(executor), {
        message: `AHR pool create 't2' failed — boom; the pool is created and mounted at '${join(mountBase, 't2')}'; its arrays are pinned in ${confPath}; the initramfs was not refreshed, so the next boot may assemble the arrays under other names — run 'update-initramfs -u'; nothing was rolled back`,
      })
      finishedNotRolledBack(executor)
      assert.ok((await readFile(confPath, 'utf8')).includes(UUID_R1), 'the pins stay after the failed initramfs')
      assert.equal(executor.calls.filter(c => c.command === '/usr/bin/perl').at(-1)!.args[3], 'AHR pool created; the initramfs was not refreshed')
    })

    it('mdmonitor restart fails: the pool is finished, nothing rolled back, the job rejects with the monitor survivors sentence', async () => {
      const executor = completingWorld([{ command: '/usr/bin/systemctl', args: ['try-restart', 'mdmonitor.service'], result: { stdout: '', stderr: 'boom', exitCode: 1 } }])
      await assert.rejects(create(executor), {
        message: `AHR pool create 't2' failed — boom; the pool is created and mounted at '${join(mountBase, 't2')}'; the monitor hook is written in ${confPath}; mdmonitor was not restarted, so array events do not reach ANAS until it restarts — run 'systemctl restart mdmonitor.service'; nothing was rolled back`,
      })
      finishedNotRolledBack(executor)
      assert.ok((await readFile(confPath, 'utf8')).includes(UUID_R1), 'the pins and hook stay after the failed monitor restart')
      assert.equal(executor.calls.filter(c => c.command === '/usr/bin/perl').at(-1)!.args[3], 'AHR pool created; mdmonitor was not restarted')
    })

    it('both the initramfs and the fstab reload fail: ONE job error with both sentences joined by " | ", one notification each', async () => {
      const executor = completingWorld([
        { command: '/usr/sbin/update-initramfs', result: { stdout: '', stderr: 'boom', exitCode: 1 } },
        { command: '/usr/bin/systemctl', args: ['daemon-reload'], result: { stdout: '', stderr: 'fstab boom', exitCode: 1 } },
      ])
      const fstabSentence = `AHR pool create 't2' failed — fstab boom; the pool is created and mounted at '${join(mountBase, 't2')}'; its line is written in ${fstabPath}; systemd's units are stale — run 'systemctl daemon-reload'; nothing was rolled back`
      const initramfsSentence = `AHR pool create 't2' failed — boom; the pool is created and mounted at '${join(mountBase, 't2')}'; its arrays are pinned in ${confPath}; the initramfs was not refreshed, so the next boot may assemble the arrays under other names — run 'update-initramfs -u'; nothing was rolled back`
      await assert.rejects(create(executor), { message: `${fstabSentence} | ${initramfsSentence}` })
      finishedNotRolledBack(executor)
      const warnings = executor.calls.filter(c => c.command === '/usr/bin/perl' && c.args[2] === 'warning').map(c => c.args[3])
      assert.deepEqual(warnings, ['AHR pool created; systemd did not reload', 'AHR pool created; the initramfs was not refreshed'])
    })
  })

  // --- Automatic rollback of a failed create (issue #11) --------------------
  // Create WIPES the selected disks as its first destructive act, so from that
  // instant the disks hold only what this attempt built — which is what makes
  // tearing it down automatically safe. Every failure below leaves the disks
  // blank and the create retryable.
  describe('rollback on failure', () => {
    const T3_DISKS = [
      { id: SMALL, usableBytes: 2 * GIB },
      { id: MID, usableBytes: 3 * GIB },
      { id: BIG, usableBytes: 4 * GIB },
    ]

    /**
     * The 3-disk/2-band world, with both band UUIDs readable for pinning.
     * `priority` fixtures are injected ahead of the blanket success list.
     */
    function t3Executor(priority: MockFixture[] = []): MockExecutor {
      const executor = creationExecutor(priority)
      executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t3-r1'], result: { stdout: `MD_NAME=t3-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t3-r2'], result: { stdout: `MD_NAME=t3-r2\nMD_UUID=${UUID_R2}\n`, stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })
      return executor
    }

    const create = (executor: MockExecutor) => createAhrPool(
      executor,
      { name: 't3', tier: 'ahr1', disks: T3_DISKS },
      m => progress.push(m),
      { fstabPath, mdadmConfPath: confPath, mountBase },
    )

    /**
     * Progress lines the ROLLBACK emitted. Keyed off the 'Rollback: ' prefix
     * rather than argv, because create's own wipe also runs `sgdisk --zap-all` —
     * counting raw calls cannot tell the two apart.
     */
    function rollbackSteps(): string[] {
      return progress.filter(m => m.startsWith('Rollback: ')).map(m => m.slice('Rollback: '.length))
    }

    // The real-world case: issue #8's vgcreate refusal, one minute in, with the
    // arrays already pinned and their initial sync already running.
    it('THE CASE: failure at the LVM step rolls back, and the SAME create then succeeds', async () => {
      const executor = t3Executor([{
        command: '/usr/sbin/vgcreate',
        result: { stdout: '', stderr: 'Devices have inconsistent logical block sizes (4096 and 512).', exitCode: 5 },
      }])

      await assert.rejects(create(executor), (err: Error) => {
        // The ORIGINAL diagnosis leads — the annotation only says what became
        // of the partial pool.
        assert.match(err.message, /^Devices have inconsistent logical block sizes/)
        assert.match(err.message, /partial pool was rolled back; disks are blank and create can be retried/)
        return true
      })

      // The system is clean: every disk zapped by the ROLLBACK (not just by the
      // create's own wipe), and no ANAS pins left behind.
      const steps = rollbackSteps()
      assert.deepEqual(
        steps.filter(m => m.startsWith('Zapping partition table on')),
        [`Zapping partition table on ${SMALL}`, `Zapping partition table on ${MID}`, `Zapping partition table on ${BIG}`],
      )
      assert.ok(steps.includes('Zeroing md superblocks'))
      assert.ok(steps.includes('Unpinning arrays from mdadm.conf'))
      const afterRollback = await readFile(confPath, 'utf8')
      assert.ok(!afterRollback.includes(UUID_R1), 'band 1 pin must be gone')
      assert.ok(!afterRollback.includes(UUID_R2), 'band 2 pin must be gone')
      // The pin removal must reach early boot too.
      assert.ok(steps.includes('Updating initramfs (mdadm.conf changed)'))
      // fstab is untouched — the failure came long before the mount stage.
      assert.equal(await readFile(fstabPath, 'utf8'), FSTAB_SEED)
      // The operator is told through PVE's own channel, not just job history.
      const notify = executor.calls.filter(c => c.command === '/usr/bin/perl')
      assert.equal(notify.at(-1)!.args[2], 'warning')
      assert.equal(notify.at(-1)!.args[3], 'AHR pool creation failed')

      // IDEMPOTENCY: the same call, same params, against the rolled-back system.
      progress.length = 0
      const result = await create(t3Executor())
      assert.deepEqual(result, { created: 't3', mountpoint: join(mountBase, 't3'), arrays: ['t3-r1', 't3-r2'] })
      assert.deepEqual(rollbackSteps(), [], 'the retry must not roll anything back')
      const afterRetry = await readFile(confPath, 'utf8')
      assert.ok(afterRetry.includes(UUID_R1) && afterRetry.includes(UUID_R2), 'the retry re-pins both bands')
    })

    it('failure MID-BAND-CREATION rolls back the bands already built', async () => {
      // Band 1 is created; band 2's mdadm --create fails.
      const executor = t3Executor([{
        command: '/usr/sbin/mdadm',
        args: [
          '--create',
          '/dev/md/t3-r2',
          '--level=raid1',
          '--raid-devices=2',
          '--metadata=1.2',
          '--name=t3-r2',
          '--data-offset=8192s',
          '--bitmap=internal',
          '--run',
          `/dev/disk/by-id/${MID}-part2`,
          `/dev/disk/by-id/${BIG}-part2`,
        ],
        result: { stdout: '', stderr: 'mdadm: cannot open /dev/disk/by-id/x: Device or resource busy', exitCode: 1 },
      }])

      await assert.rejects(create(executor), /Device or resource busy[\s\S]*rolled back/)

      const steps = rollbackSteps()
      // Nothing was pinned yet (the pins are written after ALL bands), so the
      // unpin + initramfs step must correctly NO-OP rather than fail.
      assert.equal(await readFile(confPath, 'utf8').catch(() => ''), '')
      assert.ok(!steps.includes('Unpinning arrays from mdadm.conf'))
      // The disks are still scrubbed — partitions and the one built band.
      assert.equal(steps.filter(m => m.startsWith('Zapping partition table on')).length, 3)
      assert.ok(steps.includes('Zeroing md superblocks'))
    })

    it('failure at mkfs rolls back the whole stack including LVM', async () => {
      const EMPTY_MDSTAT = 'Personalities : []\nunused devices: <none>\n'
      const LIVE_MDSTAT = 'Personalities : [raid1]\nmd127 : active raid1 sdx1[1] sdy1[0]\n      1047552 blocks super 1.2 [2/2] [UU]\n\nmd126 : active raid1 sdy2[1] sdz2[0]\n      1047552 blocks super 1.2 [2/2] [UU]\n\nunused devices: <none>\n'
      const executor = t3Executor([
        // mdstat answers EMPTY for the create's own name check (the arrays do
        // not exist yet) and LIVE for the rollback — the gate proves the VG's
        // PVs (/dev/md/t3-r1/r2) are the pool's arrays via the ident.3 read.
        { command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, results: [
          { stdout: EMPTY_MDSTAT, stderr: '', exitCode: 0 },
          { stdout: LIVE_MDSTAT, stderr: '', exitCode: 0 },
        ] },
        { command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md127'], result: { stdout: `MD_NAME=t3-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 } },
        { command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md126'], result: { stdout: `MD_NAME=t3-r2\nMD_UUID=${UUID_R2}\n`, stderr: '', exitCode: 0 } },
        { command: '/usr/sbin/mkfs.btrfs', result: { stdout: '', stderr: 'mkfs.btrfs: unable to open /dev/t3/t3-vol', exitCode: 1 } },
        // The LVM layer now EXISTS, so destroy must find and remove it. vgs
        // answers EMPTY to the create's OWN name check (no VG yet) and the VG
        // to the rollback (the pool's own, built after the name check).
        { command: '/usr/sbin/vgs', results: [
          { stdout: JSON.stringify({ report: [{ vg: [] }] }), stderr: '', exitCode: 0 },
          { stdout: JSON.stringify({ report: [{ vg: [{ vg_name: 't3', vg_size: '5.00g', vg_free: '0 ' }] }] }), stderr: '', exitCode: 0 },
        ] },
        { command: '/usr/sbin/lvs', result: { stdout: JSON.stringify({ report: [{ lv: [{ lv_name: 't3-vol', vg_name: 't3', lv_size: '5.00g' }] }] }), stderr: '', exitCode: 0 } },
        { command: '/usr/sbin/pvs', result: { stdout: JSON.stringify({ report: [{ pv: [{ pv_name: '/dev/md/t3-r1', vg_name: 't3' }, { pv_name: '/dev/md/t3-r2', vg_name: 't3' }] }] }), stderr: '', exitCode: 0 } },
        { command: '/usr/sbin/lvremove', result: { stdout: '', stderr: '', exitCode: 0 } },
        { command: '/usr/sbin/vgremove', result: { stdout: '', stderr: '', exitCode: 0 } },
        { command: '/usr/sbin/pvremove', result: { stdout: '', stderr: '', exitCode: 0 } },
      ])

      await assert.rejects(create(executor), /unable to open[\s\S]*rolled back/)

      // Top-down teardown: LV, then VG, then both PVs.
      assert.ok(executor.calls.some(c => c.command === '/usr/sbin/lvremove' && c.args.includes('t3/t3-vol')))
      assert.ok(executor.calls.some(c => c.command === '/usr/sbin/vgremove' && c.args.includes('t3')))
      assert.equal(executor.calls.filter(c => c.command === '/usr/sbin/pvremove').length, 2)
      // Pins existed by this stage, so they must be removed.
      assert.ok(rollbackSteps().includes('Unpinning arrays from mdadm.conf'))
      assert.ok(!(await readFile(confPath, 'utf8')).includes(UUID_R1))
    })

    it('failure during PARTITIONING still rolls back — including the half-done disk', async () => {
      // The first disk is zapped, then its partitioning fails.
      const executor = t3Executor([{
        command: '/usr/sbin/sgdisk',
        results: [
          { stdout: '', stderr: '', exitCode: 0 }, // --zap-all on disk 1
          { stdout: '', stderr: 'sgdisk: could not create partition', exitCode: 4 },
          { stdout: '', stderr: '', exitCode: 0 }, // everything after (the rollback's zaps)
        ],
      }])

      await assert.rejects(create(executor), /could not create partition[\s\S]*rolled back/)

      // The disk whose partitioning failed is recorded and zapped — a disk left
      // half-touched is exactly what must not survive.
      assert.ok(rollbackSteps().includes(`Zapping partition table on ${SMALL}`))
      // Only the disk reached so far is in the ledger; the untouched two are not.
      assert.equal(rollbackSteps().filter(m => m.startsWith('Zapping partition table on')).length, 1)
      // No arrays were ever made, so no --stop was attempted.
      assert.ok(!executor.calls.some(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--stop'))
    })

    it('a failure BEFORE anything destructive is NOT annotated — there was nothing to undo', async () => {
      const executor = creationExecutor()
      await assert.rejects(
        createAhrPool(
          executor,
          { name: 'bad', tier: 'ahr2', disks: [{ id: SMALL, usableBytes: 2 * GIB }, { id: BIG, usableBytes: 3 * GIB }] },
          () => {},
          { fstabPath, mdadmConfPath: confPath, mountBase },
        ),
        (err: Error) => {
          assert.match(err.message, /no protected band/)
          assert.ok(!err.message.includes('rolled back'), 'no rollback claim when nothing was touched')
          return true
        },
      )
      assert.equal(executor.calls.length, 0)
    })

    it('when the ROLLBACK also fails, both errors surface — original first', async () => {
      const executor = t3Executor([
        { command: '/usr/sbin/vgcreate', result: { stdout: '', stderr: 'vgcreate exploded', exitCode: 5 } },
        // Create's own six sgdisk calls succeed; the rollback's first zap does not.
        { command: '/usr/sbin/sgdisk', results: [
          { stdout: '', stderr: '', exitCode: 0 },
          { stdout: '', stderr: '', exitCode: 0 },
          { stdout: '', stderr: '', exitCode: 0 },
          { stdout: '', stderr: '', exitCode: 0 },
          { stdout: '', stderr: '', exitCode: 0 },
          { stdout: '', stderr: '', exitCode: 0 },
          { stdout: '', stderr: 'sgdisk: device is busy', exitCode: 2 },
        ] },
      ])

      await assert.rejects(create(executor), (err: Error) => {
        // The original diagnosis is still the headline — it is what went wrong.
        assert.match(err.message, /^vgcreate exploded/)
        assert.match(err.message, /rollback ALSO FAILED: sgdisk: device is busy/)
        assert.match(err.message, /must be destroyed manually before retrying/)
        assert.ok(!err.message.includes('disks are blank'), 'must never claim blank disks it could not blank')
        return true
      })
      const notify = executor.calls.filter(c => c.command === '/usr/bin/perl')
      assert.equal(notify.at(-1)!.args[2], 'warning')
    })

    // Code review H6: the rollback reuses destroyAhrPool, and destroy must not
    // tear down a volume group whose PVs are not the pool's. The failure below
    // happens BEFORE vgcreate — the pool's OWN LVM stack was never built — and
    // a FOREIGN VG of the same name (appearing after the create's name check,
    // the race this gate exists for) must survive untouched.
    it('a failure BEFORE vgcreate with a pre-existing FOREIGN VG of the same name: no LVM teardown of it (H6)', async () => {
      const EMPTY_VGS = JSON.stringify({ report: [{ vg: [] }] })
      const FOREIGN_VGS = JSON.stringify({ report: [{ vg: [{ vg_name: 't3' }] }] })
      const FOREIGN_PVS = JSON.stringify({ report: [{ pv: [
        { pv_name: '/dev/sdz3', vg_name: 't3', vg_size: '1g' },
        { pv_name: '/dev/sdz4', vg_name: 't3', vg_size: '1g' },
      ] }] })
      const executor = t3Executor([
        // pvcreate fails AFTER the wipe + arrays + pins, BEFORE vgcreate (own.11:
        // a failed update-initramfs no longer rolls back, so this case drives the
        // rollback from the LVM step instead).
        { command: '/usr/sbin/pvcreate', result: { stdout: '', stderr: 'pvcreate: failure', exitCode: 1 } },
        // vgs answers EMPTY to the create's OWN name check (the VG appears
        // after it), then FOREIGN to the rollback.
        { command: '/usr/sbin/vgs', results: [
          { stdout: EMPTY_VGS, stderr: '', exitCode: 0 },
          { stdout: FOREIGN_VGS, stderr: '', exitCode: 0 },
        ] },
        { command: '/usr/sbin/pvs', result: { stdout: FOREIGN_PVS, stderr: '', exitCode: 0 } },
      ])

      await assert.rejects(create(executor), (err: Error) => {
        assert.match(err.message, /^pvcreate: failure/)
        // The rollback REFUSED, naming the VG and the foreign PV — not silent.
        assert.match(err.message, /rollback ALSO FAILED: volume group 't3' contains physical volumes? \/dev\/sdz3, \/dev\/sdz4/)
        return true
      })
      // No LVM teardown ran — and no md stop either: destroy tears down LVM
      // BEFORE md, and the refused LVM layer aborts the whole teardown.
      for (const never of ['/usr/sbin/lvremove', '/usr/sbin/vgremove', '/usr/sbin/pvremove', '/usr/sbin/lvconvert'])
        assert.ok(!executor.calls.some(c => c.command === never), `${never} must not touch the foreign VG`)
      assert.ok(!executor.calls.some(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--stop'))
    })

    // cr3 AHR-CORE-H1 (review probe p1): another pool `bar` was moved to this
    // create's DEFAULT path — mounted there, its line in fstab. The create
    // reaches its fstab step and refuses (hasMount); the rollback used to
    // unmount whatever was at the path and remove EVERY line there — bar's. It
    // now unmounts only a filesystem whose source is this pool's LV and removes
    // only the lines this job wrote: bar's mount and line survive.
    it('H1: a rollback never unmounts or un-fstabs ANOTHER pool at the default path', async () => {
      const mp = join(mountBase, 't3')
      await mkdir(mp)
      const barLine = `/dev/bar/bar-vol ${mp} btrfs subvol=@data,nofail 0 0`
      await writeFile(fstabPath, `${FSTAB_SEED}${barLine}\n`)
      const executor = t3Executor([
        { command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: { stdout: JSON.stringify({ filesystems: [{ target: mp, source: '/dev/mapper/bar-bar--vol[/@data]', fstype: 'btrfs', options: 'rw' }] }), stderr: '', exitCode: 0 } },
        // cr3 review 6: the rollback resolves both device paths — bar's LV and
        // this pool's are different dm nodes.
        { command: '/usr/bin/realpath', args: ['-e', '--', '/dev/mapper/bar-bar--vol'], result: { stdout: '/dev/dm-1\n', stderr: '', exitCode: 0 } },
        { command: '/usr/bin/realpath', args: ['-e', '--', '/dev/t3/t3-vol'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } },
      ])

      await assert.rejects(create(executor), /already in \/etc\/fstab[\s\S]*rolled back/)

      // The create's own top-level mount was taken off by the create itself
      // (`umount -- <mp>` in its finally); the ROLLBACK unmounted nothing.
      assert.ok(!rollbackSteps().some(m => m.startsWith('Unmounting')), `rollback unmounted: ${rollbackSteps().join(' | ')}`)
      assert.ok(rollbackSteps().some(m => m.includes(`Leaving the mount at ${mp} alone`)))
      assert.equal(executor.calls.filter(c => c.command === '/usr/bin/umount').length, 1)
      assert.equal(await readFile(fstabPath, 'utf8'), `${FSTAB_SEED}${barLine}\n`, 'bar\'s line survives byte for byte')
    })

    it('H1: a rollback after its own fstab write removes exactly that line, never a stale line of the same LV', async () => {
      // A stale line for the same LV spec at ANOTHER path (left by hand from an
      // earlier pool of this name) is not this job's: only the line written
      // by this attempt goes.
      const stale = `/dev/t3/t3-vol /srv/old-t3 btrfs nofail 0 0`
      await writeFile(fstabPath, `${FSTAB_SEED}${stale}\n`)
      const executor = t3Executor([
        // The final pool mount (after the fstab write) fails; the top-level
        // carve mount before it succeeds.
        { command: '/usr/bin/mount', results: [
          { stdout: '', stderr: '', exitCode: 0 },
          { stdout: '', stderr: 'mount: wrong fs type', exitCode: 32 },
        ] },
      ])

      await assert.rejects(create(executor), /wrong fs type[\s\S]*rolled back/)
      const after = await readFile(fstabPath, 'utf8')
      assert.ok(after.includes(stale), 'the stale line is not this job\'s and stays')
      assert.ok(!after.includes(join(mountBase, 't3')), 'the line this job wrote is gone')
      assert.ok(rollbackSteps().includes(`Removing the /etc/fstab entry this job wrote for ${join(mountBase, 't3')}`))
    })

    it('H1: the rollback unmounts the pool when the mount on top of the path IS its own LV', async () => {
      const mp = join(mountBase, 't3')
      const executor = t3Executor([
        // The final pool mount (after the fstab write) answers an error.
        { command: '/usr/bin/mount', results: [
          { stdout: '', stderr: '', exitCode: 0 },
          { stdout: '', stderr: 'mount: timed out', exitCode: 32 },
        ] },
        // The kernel did mount it despite the error exit: the source is the
        // pool's own LV, so the rollback takes it off.
        { command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: { stdout: JSON.stringify({ filesystems: [{ target: mp, source: '/dev/t3/t3-vol[/@data]', fstype: 'btrfs', options: 'rw' }] }), stderr: '', exitCode: 0 } },
      ])
      await assert.rejects(create(executor), /timed out[\s\S]*rolled back/)
      assert.ok(rollbackSteps().includes(`Unmounting ${mp}`))
      assert.deepEqual(executor.calls.filter(c => c.command === '/usr/bin/umount').at(-1)!.args, ['--', mp])
    })

    // own.11: a pvcreate failure drives the rollback AFTER the pins and the hook
    // were written. What the rollback's own unpin of mdadm.conf leaves behind is
    // said EXACTLY: pins it could not remove (and the pool name they keep
    // claimed for a retry), or a reload that failed after the removal.
    describe('the rollback\'s own unpin of mdadm.conf', () => {
      const STOCK = '# mdadm.conf\nHOMEHOST <system>\nMAILADDR root\n'

      /** The 2-disk/1-band world; `priority` fixtures win, as in creationExecutor. */
      function t2World(priority: MockFixture[] = []): MockExecutor {
        const executor = creationExecutor(priority)
        executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t2-r1'], result: { stdout: `MD_NAME=t2-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 } })
        executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
        executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })
        return executor
      }

      const createT2 = (executor: MockExecutor) => createAhrPool(
        executor,
        { name: 't2', tier: 'ahr1', disks: [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }] },
        m => progress.push(m),
        { fstabPath, mdadmConfPath: confPath, mountBase },
      )

      /** Runs `hook` ONCE, just before the first call of `command`; everything else answers through `inner`. */
      function withHook(inner: MockExecutor, command: string, hook: () => Promise<void>): MockExecutor {
        let fired = false
        const wrapped = Object.create(inner) as MockExecutor
        wrapped.exec = async (cmd, args, opts) => {
          if (cmd === command && !fired) {
            fired = true
            await hook()
          }
          return inner.exec(cmd, args, opts)
        }
        return wrapped
      }

      it('the rollback\'s unpin answers backup-failed: the pins survive, the error names them and the name they keep claimed, and the retry is refused', async () => {
        await writeFile(confPath, STOCK)
        const inner = t2World([{ command: '/usr/sbin/pvcreate', result: { stdout: '', stderr: 'pvcreate: failure', exitCode: 1 } }])
        // Between the create's pin and the LVM step the backup path becomes a
        // DIRECTORY: the rollback's unpin then cannot write its recovery copy.
        const executor = withHook(inner, '/usr/sbin/pvcreate', async () => {
          await unlink(`${confPath}.bak`)
          await mkdir(`${confPath}.bak`)
        })
        const stalePins = `AHR pool 't2' is destroyed, but its ARRAY pins could not be removed from ${confPath} (Could not write the backup ${confPath}.bak of ${confPath} (EISDIR). Nothing was changed.) — remove the pool's ARRAY lines by hand, then run 'update-initramfs -u'`
        await assert.rejects(createT2(executor), {
          message: `pvcreate: failure${ROLLED_BACK_MARKER}; ${stalePins}; the name 't2' stays in use until those lines are removed`,
        })
        assert.ok((await readFile(confPath, 'utf8')).includes(UUID_R1), 'the ARRAY lines survived the failed unpin')

        // The marker's "create can be retried" is NOT true while those lines
        // stand: the name check reads mdadm.conf and refuses the same create,
        // before anything wipes — exactly what the added note tells the operator.
        await rm(`${confPath}.bak`, { recursive: true })
        progress.length = 0
        const retry = t2World()
        await assert.rejects(createT2(retry), {
          message: `the pool name 't2' is already in use on this node — nothing was touched: mdadm.conf already pins arrays named 't2-r<N>'`,
        })
        refusesBeforeWiping(retry)
      })

      it('the rollback\'s unpin writes and its own update-initramfs fails: the operator bytes are kept, the error says the initramfs is stale', async () => {
        await writeFile(confPath, STOCK)
        const executor = t2World([
          { command: '/usr/sbin/pvcreate', result: { stdout: '', stderr: 'pvcreate: failure', exitCode: 1 } },
          // The create's own refresh (the pin) succeeds; the rollback's fails.
          { command: '/usr/sbin/update-initramfs', results: [{ stdout: '', stderr: '', exitCode: 0 }, { stdout: '', stderr: 'rb-boom', exitCode: 1 }] },
        ])
        await assert.rejects(createT2(executor), (err: Error) => {
          assert.ok(!/ALSO FAILED/.test(err.message), 'the rollback itself did not fail')
          assert.match(err.message, /its ARRAY pins are removed from .*mdadm\.conf, but the initramfs was not refreshed \(rb-boom\) — run 'update-initramfs -u'/)
          assert.ok(!err.message.includes('stays in use'), 'the pins are gone — the name is not claimed')
          return true
        })
        assert.equal(await readFile(confPath, 'utf8'), STOCK, 'pins and hook are removed, the operator bytes kept')
      })

      it('a pin that wrote NOTHING at the create (backup-failed before one byte): the reason leads the error and no unpin note follows', async () => {
        await writeFile(confPath, STOCK)
        await mkdir(`${confPath}.bak`)
        const executor = t2World()
        await assert.rejects(createT2(executor), {
          message: `Could not write the backup ${confPath}.bak of ${confPath} (EISDIR). Nothing was changed.${ROLLED_BACK_MARKER}`,
        })
      })
    })
  })

  // cr3 AHR-CORE-M4 (review probe p3): a foreign PROGRAM line in mdadm.conf
  // made every create fail at the hook install — AFTER the disks were wiped
  // and the arrays built. The job now reads it before the first wipe.
  it('M4: a foreign mdadm PROGRAM hook refuses the create before ANY disk is touched', async () => {
    await writeFile(confPath, 'MAILADDR root\nPROGRAM /usr/local/sbin/site-raid-alert\n')
    const executor = creationExecutor()
    await assert.rejects(
      createAhrPool(executor, { name: 't2', tier: 'ahr1', disks: [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }] }, m => progress.push(m), { fstabPath, mdadmConfPath: confPath, mountBase }),
      (err: Error) => {
        assert.match(err.message, /PROGRAM line pointing at '\/usr\/local\/sbin\/site-raid-alert'.*nothing was touched/)
        assert.ok(!err.message.includes('rolled back'), 'nothing to roll back')
        return true
      },
    )
    for (const never of ['/usr/sbin/wipefs', '/usr/sbin/sgdisk', '/usr/sbin/mdadm'])
      assert.ok(!executor.calls.some(c => c.command === never), `${never} must not run`)
    assert.equal(await readFile(confPath, 'utf8'), 'MAILADDR root\nPROGRAM /usr/local/sbin/site-raid-alert\n')
  })

  it('M4: ANAS\'s own PROGRAM hook already in place is no refusal', async () => {
    await writeFile(confPath, 'PROGRAM /usr/local/bin/anas-md-event\n')
    const executor = creationExecutor()
    executor.addFixture({ command: '/usr/sbin/mdadm', args: ['--detail', '--export', '/dev/md/t2-r1'], result: { stdout: `MD_NAME=t2-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })
    const result = await createAhrPool(executor, { name: 't2', tier: 'ahr1', disks: [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }] }, m => progress.push(m), { fstabPath, mdadmConfPath: confPath, mountBase })
    assert.equal(result.created, 't2')
  })

  // cr.52s-f F6: the service-side half of the no-chain rule (the route gate is
  // the first door; this is the second — the same `createMountpointThrough-
  // OpenedParent` the remote create uses, through the opened parent fd).
  it('refuses a mountpoint whose PARENT is missing — never a mkdir chain (cr.52s-f F6)', async () => {
    const executor = creationExecutor()
    executor.addFixture({
      command: '/usr/sbin/mdadm',
      args: ['--detail', '--export', '/dev/md/t2-r1'],
      result: { stdout: `MD_NAME=t2-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 },
    })
    executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${SMALL}-part1`], result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${BIG}-part1`], result: { stdout: '/dev/sdy1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })
    const missingBase = join(dir, 'no-base')
    await assert.rejects(
      createAhrPool(
        executor,
        { name: 't2', tier: 'ahr1', disks: [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }] },
        m => progress.push(m),
        { fstabPath, mdadmConfPath: confPath, mountBase: missingBase },
      ),
      /parent '.*no-base' does not exist/,
    )
    // The refusal is the whole point: NO chain of directories was made (the
    // `mkdir(recursive)` this call replaced would have built `no-base` and the
    // leaf — through any symlink someone had planted at `no-base`).
    assert.equal(await stat(missingBase).then(() => true, () => false), false, 'no chain was created')
    assert.equal(executor.calls.some(c => c.command === '/usr/bin/mount'), false, 'nothing was ever mounted at the refused path')
  })

  it('an EXISTING leaf directory is success, not a re-create (cr.52s-f F6)', async () => {
    const executor = creationExecutor()
    executor.addFixture({
      command: '/usr/sbin/mdadm',
      args: ['--detail', '--export', '/dev/md/t2-r1'],
      result: { stdout: `MD_NAME=t2-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 },
    })
    executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${SMALL}-part1`], result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${BIG}-part1`], result: { stdout: '/dev/sdy1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })
    await mkdir(join(mountBase, 't2')) // an empty leaf the operator (or an old attempt) left
    const result = await createAhrPool(
      executor,
      { name: 't2', tier: 'ahr1', disks: [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }] },
      m => progress.push(m),
      { fstabPath, mdadmConfPath: confPath, mountBase },
    )
    assert.equal(result.mountpoint, join(mountBase, 't2'), 'the create proceeds at an existing directory leaf')
  })

  // Ruling 2026-11-27: a failed `systemctl daemon-reload` after the line was
  // written rolls NOTHING back. The pool and its line stay, the mount goes
  // ahead, the job says what survived and what to run.
  it('a failed daemon-reload after the line: the pool and line STAY, the mount runs, the job error says what to run', async () => {
    const executor = creationExecutor([
      { command: '/usr/bin/systemctl', args: ['daemon-reload'], result: { stdout: '', stderr: 'injected reload failure', exitCode: 1 } },
    ])
    executor.addFixture({
      command: '/usr/sbin/mdadm',
      args: ['--detail', '--export', '/dev/md/t2-r1'],
      result: { stdout: `MD_NAME=t2-r1\nMD_UUID=${UUID_R1}\n`, stderr: '', exitCode: 0 },
    })
    executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${SMALL}-part1`], result: { stdout: '/dev/sdx1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: [`/dev/disk/by-id/${BIG}-part1`], result: { stdout: '/dev/sdy1\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/ls', result: { stdout: '', stderr: '', exitCode: 0 } })

    const mp = join(mountBase, 't2')
    await assert.rejects(
      createAhrPool(
        executor,
        { name: 't2', tier: 'ahr1', disks: [{ id: BIG, usableBytes: 3 * GIB }, { id: SMALL, usableBytes: 2 * GIB }] },
        m => progress.push(m),
        { fstabPath, mdadmConfPath: confPath, mountBase },
      ),
      (err: Error) => err.message === `AHR pool create 't2' failed — injected reload failure; the pool is created and mounted at '${mp}'; its line is written in ${fstabPath}; systemd's units are stale — run 'systemctl daemon-reload'; nothing was rolled back`,
    )
    // NO teardown verb ran — this is not a rollback.
    for (const never of ['/usr/sbin/lvremove', '/usr/sbin/vgremove', '/usr/sbin/pvremove'])
      assert.ok(!executor.calls.some(c => c.command === never), `${never} must not run`)
    assert.ok(!executor.calls.some(c => c.command === '/usr/sbin/mdadm' && c.args[0] === '--stop'), 'no array was stopped')
    for (const step of progress) assert.ok(!step.startsWith('Zapping partition table on'), 'no disk was zapped by this path')
    // What survived: the line, the mounted pool, a warning through PVE's channel.
    const fstab = await readFile(fstabPath, 'utf8')
    assert.ok(fstab.includes(`/dev/t2/t2-vol ${mp} btrfs`), fstab)
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/mount' && c.fdPaths?.[0] === mp), 'the pool mounted')
    const notify = executor.calls.filter(c => c.command === '/usr/bin/perl').at(-1)!
    assert.equal(notify.args[2], 'warning')
    assert.equal(notify.args[3], 'AHR pool created; systemd did not reload')
  })
})

/**
 * Story `iscsi.8` point 3: the boot-ordering option on an EXISTING pool's line,
 * added the moment an image LUN is placed on it and never before.
 *
 * The migration is deliberately not a sweep: a pool that will never hold a LUN
 * is left exactly as the operator (or an older ANAS) wrote it. ANAS is a guest
 * in /etc/fstab.
 */
describe('ensureAhrTargetOrdering - the surgical add for a pool that predates iscsi.8', () => {
  let dir: string
  let fstabPath: string
  let executor: MockExecutor

  const OLD_LINE = '/dev/lpahr/lpahr-vol /mnt/anas-ahr/lpahr btrfs nofail,subvol=@data 0 0'
  const SEED = [
    '# static file system information',
    'UUID=abc / ext4 errors=remount-ro 0 1',
    OLD_LINE,
    '/dev/other/other-vol /mnt/anas-ahr/other btrfs nofail,subvol=@data 0 0',
    '',
  ].join('\n')

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ahr-ordering-'))
    fstabPath = join(dir, 'fstab')
    await writeFile(fstabPath, SEED)
    executor = new MockExecutor()
    executor.addFixture({ command: '/usr/bin/systemctl', result: { stdout: '', stderr: '', exitCode: 0 } })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('adds the option to that pool line only, and reloads the generator', async () => {
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    assert.deepEqual(ordering, { code: 'added' })
    const after = await readFile(fstabPath, 'utf8')
    assert.ok(after.includes(`/mnt/anas-ahr/lpahr btrfs nofail,subvol=@data,${AHR_ISCSI_ORDERING_OPTION},${AHR_ISCSI_DEVICE_TIMEOUT_OPTION} 0 0`), after)
    // The OTHER AHR pool has no LUN, so its line is byte-identical.
    assert.ok(after.includes('/dev/other/other-vol /mnt/anas-ahr/other btrfs nofail,subvol=@data 0 0'), after)
    assert.ok(after.includes('UUID=abc / ext4 errors=remount-ro 0 1'), after)
    assert.ok(executor.calls.some(c => c.args.includes('daemon-reload')), 'the mount unit is regenerated')
  })

  it('P-8: with the pool\'s line in ANAS\'s spelling the ordering question costs ZERO realpath — whatever else the file holds', async () => {
    // SEED carries the pool's spelled line, another ANAS pool and a root UUID.
    // Fixtures that would answer a resolve — none may be spent.
    executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/dm-9\n', stderr: '', exitCode: 0 } })
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    assert.deepEqual(ordering, { code: 'added' })
    assert.deepEqual(executor.calls.filter(c => c.command === '/usr/bin/realpath'), [], 'the spelling alone stands for the pool')
  })

  // Live-proof O3: a pool whose device never appears held rtslib-fb-targetctl and
  // multi-user.target for the 90 s DefaultTimeoutStartSec. The `.device` job is
  // what waits, so the bound rides on the SAME line as the ordering edge — and it
  // is added surgically, next to `before=`, with the rest of the line untouched.
  it('carries the O3 device-timeout alongside the ordering edge, surgically', async () => {
    await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    const after = await readFile(fstabPath, 'utf8')
    const line = after.split('\n').find(l => l.includes('/mnt/anas-ahr/lpahr'))
    assert.ok(line, 'the pool line is present')
    assert.ok(line.includes(AHR_ISCSI_DEVICE_TIMEOUT_OPTION), `device-timeout is on the line: ${line}`)
    assert.equal(AHR_ISCSI_DEVICE_TIMEOUT_OPTION, 'x-systemd.device-timeout=45s')
    // Surgical: the pre-existing options and the LV spec/columns are preserved,
    // the two ANAS tokens are appended in create-time order, and nothing else on
    // the line moved.
    assert.equal(
      line,
      `${OLD_LINE.replace('nofail,subvol=@data', `nofail,subvol=@data,${AHR_ISCSI_ORDERING_OPTION},${AHR_ISCSI_DEVICE_TIMEOUT_OPTION}`)}`,
    )
  })

  it('is a byte-identical no-op on the second LUN', async () => {
    await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    const once = await readFile(fstabPath, 'utf8')
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    assert.deepEqual(ordering, { code: 'present' })
    assert.equal(await readFile(fstabPath, 'utf8'), once)
  })

  it('finds the line by LV spec when the pool is mounted somewhere else', async () => {
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/somewhere/else' })
    assert.deepEqual(ordering, { code: 'added' })
    assert.ok((await readFile(fstabPath, 'utf8')).includes(AHR_ISCSI_ORDERING_OPTION))
  })

  it('a pool with no fstab line changes nothing and never throws', async () => {
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'ghost', mountpoint: '/mnt/anas-ahr/ghost' })
    assert.deepEqual(ordering, { code: 'no-line' })
    assert.equal(await readFile(fstabPath, 'utf8'), SEED)
  })

  it('an unreadable fstab is not fatal - adding a LUN must not fail over ordering', async () => {
    const ordering = await ensureAhrTargetOrdering(executor, join(dir, 'no-such-file'), { name: 'lpahr', mountpoint: '/x' })
    // An ABSENT file is an honest empty one (nothing to order), not a failure.
    assert.deepEqual(ordering, { code: 'no-line' })
  })

  it('a write that cannot happen answers failed with the reason - never a silent "nothing needed"', async () => {
    // `.bak` a DIRECTORY: the writer's recovery copy cannot be written, so the
    // edit is refused before a byte changes (the config writer's own rule).
    await mkdir(`${fstabPath}.bak`)
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    assert.equal(ordering.code, 'failed')
    assert.match(ordering.code === 'failed' ? ordering.reason : '', /backup .*\.bak could not be written/)
    assert.equal(await readFile(fstabPath, 'utf8'), SEED, 'the file kept its bytes')
  })

  it('a mountpoint on two lines answers failed (the tokens would land on the FOREIGN line)', async () => {
    // `/mnt/anas-ahr/lpahr/` (trailing slash) BEFORE the pool's own line: the
    // reviewer reproduced main writing the tokens onto the FOREIGN line.
    const doubled = [
      '# static file system information',
      'UUID=abc / ext4 errors=remount-ro 0 1',
      '/dev/other/other-vol /mnt/anas-ahr/lpahr/ btrfs nofail 0 0',
      OLD_LINE,
      '',
    ].join('\n')
    await writeFile(fstabPath, doubled)
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    assert.equal(ordering.code, 'failed')
    assert.match(ordering.code === 'failed' ? ordering.reason : '', /more than one \/etc\/fstab line/)
    assert.equal(await readFile(fstabPath, 'utf8'), doubled, 'the file kept its bytes')
  })

  it('a line at the pool mountpoint that is NOT the pool\'s never gets the ordering options — failed names it (ruling 2026-11-28)', async () => {
    // No line of the pool's own; the line at its mountpoint is ANOTHER device's.
    const foreign = 'UUID=abcd /mnt/anas-ahr/lpahr ext4 defaults 0 0\n'
    await writeFile(fstabPath, foreign)
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/lpahr/lpahr-vol'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-uuid/abcd'], result: { stdout: '/dev/sdz1\n', stderr: '', exitCode: 0 } })
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    assert.deepEqual(ordering, { code: 'failed', reason: `the line for /mnt/anas-ahr/lpahr in ${fstabPath} names UUID=abcd, not the volume of pool 'lpahr'` })
    assert.equal(await readFile(fstabPath, 'utf8'), foreign, 'nothing was written')
    assert.equal(executor.calls.some(c => c.args.includes('daemon-reload')), false, 'no reload')
  })

  it('a BTRFS line at the pool mountpoint that cannot be resolved is failed too — and the reason says it could NOT be resolved, never that it is not the volume (ruling 2026-11-28)', async () => {
    const foreign = 'UUID=abcd /mnt/anas-ahr/lpahr btrfs defaults 0 0\n'
    await writeFile(fstabPath, foreign)
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/lpahr/lpahr-vol'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-uuid/abcd'], result: { stdout: '', stderr: 'realpath: no such file', exitCode: 1 } })
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    assert.deepEqual(ordering, { code: 'failed', reason: `ANAS cannot tell whether the line for /mnt/anas-ahr/lpahr in ${fstabPath}, which names UUID=abcd, is the line of pool 'lpahr' (/dev/disk/by-uuid/abcd could not be resolved)` })
    assert.equal(await readFile(fstabPath, 'utf8'), foreign, 'nothing was written')
    assert.deepEqual(executor.calls.filter(c => c.command === '/usr/bin/realpath').map(c => c.args[2]), ['/dev/lpahr/lpahr-vol', '/dev/disk/by-uuid/abcd'], 'the ext4 word does not excuse the line from the resolve')
  })

  it('a daemon-reload that fails after the write answers reload-failed, and the line STAYS', async () => {
    executor = new MockExecutor()
    executor.prependFixture({ command: '/usr/bin/systemctl', args: ['daemon-reload'], result: { stdout: '', stderr: 'injected reload failure', exitCode: 1 } })
    const ordering = await ensureAhrTargetOrdering(executor, fstabPath, { name: 'lpahr', mountpoint: '/mnt/anas-ahr/lpahr' })
    assert.deepEqual(ordering, { code: 'reload-failed', reason: 'injected reload failure' })
    assert.ok((await readFile(fstabPath, 'utf8')).includes(AHR_ISCSI_ORDERING_OPTION), 'the line was written and stays')
  })
})

describe('changeAhrMountpoint — the move never chains a missing parent (cr.52s-f F6)', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ahr-move-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('refuses a new mountpoint whose parent is missing — no chain, and it never mounts at one', async () => {
    const moveFstab = join(dir, 'fstab')
    await writeFile(moveFstab, '/dev/tank/tank-vol /mnt/old-here btrfs nofail 0 0\n')
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        join(dir, 'no-parent', 'moved'),
        () => {},
        { fstabPath: moveFstab },
      ),
      /parent '.*no-parent' does not exist/,
    )
    // The old `mkdir(recursive)` built the whole chain (through a planted
    // symlink at `no-parent` as root); the opened-parent rule builds none of it.
    assert.equal(await stat(join(dir, 'no-parent')).then(() => true, () => false), false, 'no chain was created')
    assert.equal(executor.calls.some(c => c.command === '/usr/bin/mount'), false, 'the refused move never mounted at a path it could not make')
  })

  it('a foreign line spelling the pool mountpoint makes the move refuse — the FOREIGN line is never carried or removed (reviewer-reproduced)', async () => {
    const moveFstab = join(dir, 'fstab')
    // `/mnt/old-here/` (a FOREIGN spec) BEFORE the pool's own line at
    // `/mnt/old-here`: main removed the foreign line and moved the pool onto
    // it. The owner's duplicate check refuses the whole move instead.
    const seed = `/dev/other/other-vol /mnt/old-here/ btrfs nofail 0 0\n/dev/tank/tank-vol /mnt/old-here btrfs nofail 0 0\n`
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: false, subvolLayout: true },
        '/mnt/new-here',
        () => {},
        { fstabPath: moveFstab },
      ),
      /\/mnt\/old-here is on lines 1 and 2 of \/etc\/fstab/,
    )
    assert.equal(await readFile(moveFstab, 'utf8'), seed, 'the file kept its bytes')
    assert.equal(executor.calls.some(c => c.command === '/usr/bin/mount'), false, 'nothing was mounted')
  })

  it('a failed daemon-reload after the move: the pool is mounted at the new path, and the returned fact says what is stale (ruling 2026-11-27)', async () => {
    const moveFstab = join(dir, 'fstab')
    await writeFile(moveFstab, '/dev/tank/tank-vol /mnt/old-here btrfs nofail 0 0\n')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.prependFixture({ command: '/usr/bin/systemctl', args: ['daemon-reload'], result: { stdout: '', stderr: 'injected reload failure', exitCode: 1 } })
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    // The move COMPLETES; the reload fact goes back to the route, which turns
    // it into the job's warning (nothing is rolled back).
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: false, message: 'injected reload failure' } })
    const fstab = await readFile(moveFstab, 'utf8')
    assert.ok(fstab.includes(`/dev/tank/tank-vol ${newMp} btrfs nofail 0 0`), fstab)
    assert.ok(!fstab.includes('/mnt/old-here'), fstab)
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/mount' && c.fdPaths?.[0] === newMp), 'the pool mounted at the new path')
  })

  it('a DISABLED own line is replaced by ANAS\'s default line at the new path (main\'s bytes) — one line for the volume, never two', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    await writeFile(moveFstab, `UUID=abc / ext4 errors=remount-ro 0 1\n/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data,noauto,x-anas.disabled 0 0\n# tail comment\n`)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    // The disabled line is gone and ANAS's default line takes its place: the
    // volume is on ONE line.
    assert.equal(
      await readFile(moveFstab, 'utf8'),
      `UUID=abc / ext4 errors=remount-ro 0 1\n# tail comment\n/dev/tank/tank-vol ${newMp} btrfs nofail,subvol=@data,x-systemd.before=rtslib-fb-targetctl.service,x-systemd.device-timeout=45s 0 0\n`,
    )
  })

  it('a pool whose mountpoint is on more than one line is refused BEFORE the unmount — zero executor calls (reviewer-reproduced)', async () => {
    const moveFstab = join(dir, 'fstab')
    // `/mnt/old-here/` (FOREIGN) before the pool's own line at `/mnt/old-here`:
    // the move used to unmount the pool and only then meet the duplicate refusal.
    const seed = `/dev/other/other-vol /mnt/old-here/ btrfs nofail 0 0\n/dev/tank/tank-vol /mnt/old-here btrfs nofail 0 0\n`
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        join(dir, 'new-here'),
        () => {},
        { fstabPath: moveFstab },
      ),
      /\/mnt\/old-here is on lines 1 and 2 of \/etc\/fstab/,
    )
    assert.deepEqual(executor.calls, [], 'nothing ran — not even the unmount')
    assert.equal(await readFile(moveFstab, 'utf8'), seed, 'the file kept its bytes')
  })

  it('a foreign line at the pool mountpoint ABOVE the pool\'s own line: refused BEFORE the unmount, zero executor calls (review3 T2 A8)', async () => {
    const moveFstab = join(dir, 'fstab')
    const seed = `/dev/other/other-vol /mnt/old-here ext4 defaults 0 0\n/dev/tank/tank-vol /mnt/old-here btrfs nofail,subvol=@data 0 0\n`
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        join(dir, 'new-here'),
        () => {},
        { fstabPath: moveFstab },
      ),
      /\/mnt\/old-here is on lines 1 and 2 of \/etc\/fstab/,
    )
    assert.deepEqual(executor.calls, [], 'nothing ran — not even the unmount')
    assert.equal(await readFile(moveFstab, 'utf8'), seed, 'the file kept its bytes')
  })

  it('the pool mountpoint is on two FOREIGN lines and the own line elsewhere: refused BEFORE the unmount, whoever owns the first line (review3 T2)', async () => {
    const moveFstab = join(dir, 'fstab')
    const seed = `/dev/other/a /mnt/old-here ext4 defaults 0 0\n/dev/other/b /mnt/old-here ext4 defaults 0 0\n/dev/tank/tank-vol /mnt/elsewhere btrfs nofail,subvol=@data 0 0\n`
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        join(dir, 'new-here'),
        () => {},
        { fstabPath: moveFstab },
      ),
      /\/mnt\/old-here is on lines 1 and 2 of \/etc\/fstab/,
    )
    assert.deepEqual(executor.calls, [], 'nothing ran — not even the unmount')
    assert.equal(await readFile(moveFstab, 'utf8'), seed, 'the file kept its bytes')
  })

  it('a foreign line at the pool mountpoint and the pool\'s own line elsewhere: the own line moves, the foreign line stays (review3 T2 A10)', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    await writeFile(moveFstab, `/dev/other/other-vol /mnt/old-here ext4 defaults 0 0\n/dev/tank/tank-vol /mnt/elsewhere btrfs nofail,subvol=@data 0 0\n`)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    const text = await readFile(moveFstab, 'utf8')
    assert.ok(text.includes('/dev/other/other-vol /mnt/old-here ext4 defaults 0 0'), text)
    assert.ok(text.includes(`/dev/tank/tank-vol ${newMp} btrfs nofail,subvol=@data 0 0`), text)
    assert.ok(!text.includes('/mnt/elsewhere'), text)
    assert.equal(text.split('/mnt/old-here').length - 1, 1, 'the foreign line is the only line left at the old mountpoint')
    assert.equal(text.split(newMp).length - 1, 1, 'the own line is on one line at the new mountpoint')
  })

  it('a UUID line at the pool mountpoint that RESOLVES to the pool\'s volume stands for the pool — it MOVES AS STORED, spec and options kept (operator ruling 2026-11-28)', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    // No line of the pool's own; the line at its mountpoint is the same
    // filesystem under another name (`UUID=`), and it resolves to the pool's
    // own node. It stands for the pool and is carried AS STORED: its spec and
    // the operator's options stay, only the mountpoint changes. Leaving it
    // behind would mount one volume twice after a reboot; writing ANAS's
    // defaults over it loses the operator's options.
    const seed = 'UUID=1234-abcd /mnt/old-here btrfs noatime,compress=zstd,subvol=@data 0 0\n'
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/tank/tank-vol'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-uuid/1234-abcd'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    const text = await readFile(moveFstab, 'utf8')
    // One volume, one line: the operator's line with ONLY its mountpoint changed.
    const movedEntry = parseFstab(seed)[0]
    assert.equal(text, addMount(removeMount(seed, '/mnt/old-here'), { ...movedEntry, mountpoint: newMp }))
    assert.equal(text, `UUID=1234-abcd ${newMp} btrfs noatime,compress=zstd,subvol=@data 0 0\n`)
    assert.ok(!text.includes('/mnt/old-here'), text)
    const mount = executor.calls.find(c => c.command === '/usr/bin/mount')!
    // The source is the pool's volume by its own path: `mount -c` does not evaluate a UUID= tag (ground truth 2026-11-28).
    assert.deepEqual(mount.args, ['-c', '-t', 'btrfs', '-o', 'noatime,compress=zstd,subvol=@data', '--', '/dev/tank/tank-vol', '/proc/self/fd/3/.'])
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/mount' && c.fdPaths?.[0] === newMp), 'the pool mounted at the new path')
  })

  it('the pool\'s own device spelled UUID= with fstype ext4 at its mountpoint MOVES (no false refusal) — the filesystem word is not part of the question (operator ruling 2026-11-28)', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    const seed = 'UUID=1234-abcd /mnt/old-here ext4 noatime 0 0\n'
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/tank/tank-vol'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-uuid/1234-abcd'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    const text = await readFile(moveFstab, 'utf8')
    assert.ok(!text.includes('/mnt/old-here'), text)
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/mount' && c.fdPaths?.[0] === newMp), 'the pool mounted at the new path')
  })

  it('P-8: the move of a pool whose line is in ANAS\'s spelling costs ZERO realpath — another pool\'s LV and a UUID btrfs root in the file', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    const seed = [
      'UUID=rootuuid / btrfs subvol=root 0 0',
      '/dev/tank/tank-vol /mnt/old-here btrfs nofail,subvol=@data 0 0',
      '/dev/other/other-vol /mnt/anas-ahr/other btrfs nofail,subvol=@data 0 0',
      '',
    ].join('\n')
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    // Fixtures that would answer a resolve — the move must spend none.
    executor.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/dm-9\n', stderr: '', exitCode: 0 } })
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    assert.deepEqual(executor.calls.filter(c => c.command === '/usr/bin/realpath'), [], 'the spelling alone stands for the pool')
  })

  it('a UUID line at the pool mountpoint that resolves to ANOTHER device is REFUSED with the other-device sentence — zero umount/mount, the file untouched (ruling 2026-11-28)', async () => {
    const moveFstab = join(dir, 'fstab')
    const seed = 'UUID=1234-abcd /mnt/old-here btrfs defaults 0 0\n'
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/tank/tank-vol'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-uuid/1234-abcd'], result: { stdout: '/dev/sdz1\n', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        join(dir, 'new-here'),
        () => {},
        { fstabPath: moveFstab },
      ),
      (err: Error) => err.message === `${moveFstab} has a line for /mnt/old-here with the spec UUID=1234-abcd, which is /dev/sdz1, not the volume of pool 'tank' (/dev/tank/tank-vol) — nothing was changed. Remove that line or give it another mountpoint, then retry`,
    )
    assert.equal(executor.calls.some(c => c.command === '/usr/bin/umount' || c.command === '/usr/bin/mount'), false, 'nothing was unmounted or mounted')
    assert.equal(await readFile(moveFstab, 'utf8'), seed, 'the file kept its bytes')
  })

  it('a UUID line at the pool mountpoint that cannot be resolved is REFUSED with the "cannot be told" sentence (ruling 2026-11-28)', async () => {
    const moveFstab = join(dir, 'fstab')
    const seed = 'UUID=1234-abcd /mnt/old-here btrfs defaults 0 0\n'
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/tank/tank-vol'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-uuid/1234-abcd'], result: { stdout: '', stderr: 'realpath: /dev/disk/by-uuid/1234-abcd: No such file or directory', exitCode: 1 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        join(dir, 'new-here'),
        () => {},
        { fstabPath: moveFstab },
      ),
      (err: Error) => err.message === `${moveFstab} has a line for /mnt/old-here with the spec UUID=1234-abcd, not the volume of pool 'tank' (/dev/tank/tank-vol) — it cannot be told whether that line is this pool's or another filesystem's, so nothing was changed. Point the pool's line at /dev/tank/tank-vol (or remove the other line) and retry`,
    )
    assert.equal(executor.calls.some(c => c.command === '/usr/bin/umount' || c.command === '/usr/bin/mount'), false, 'nothing was unmounted or mounted')
    assert.equal(await readFile(moveFstab, 'utf8'), seed, 'the file kept its bytes')
  })

  it('a spec that is not a block device at the pool mountpoint (an NFS line) is refused without a doubled "which is <spec>" clause', async () => {
    const moveFstab = join(dir, 'fstab')
    const seed = 'host:/export /mnt/old-here nfs defaults 0 0\n'
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        join(dir, 'new-here'),
        () => {},
        { fstabPath: moveFstab },
      ),
      (err: Error) => err.message === `${moveFstab} has a line for /mnt/old-here with the spec host:/export, not the volume of pool 'tank' (/dev/tank/tank-vol) — nothing was changed. Remove that line or give it another mountpoint, then retry`,
    )
    assert.deepEqual(executor.calls, [], 'a spec that is not a device names another device by definition — no command')
    assert.equal(await readFile(moveFstab, 'utf8'), seed)
  })

  it('a new spec at the mountpoint while the pool is unmounted is REFUSED under the lock, naming the unmount (ruling 2026-11-28)', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    // The first read holds a `UUID=` line that resolves to the pool, so the
    // early decision passes and the pool is unmounted. During the unmount the
    // operator replaces it with a spec the resolve never saw; the map has no
    // verdict for it, so the lock's decision refuses rather than take a line it
    // never resolved. Nothing is written over the operator's edit, and the pool
    // is left unmounted (the existing refusal-under-the-lock clause says so).
    const seed = 'UUID=1234-abcd /mnt/old-here btrfs noatime 0 0\n'
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/tank/tank-vol'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-uuid/1234-abcd'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
    whenUnmounted(executor, () => writeFile(moveFstab, 'LABEL=other /mnt/old-here ext4 defaults 0 0\n'))
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        newMp,
        () => {},
        { fstabPath: moveFstab },
      ),
      (err: Error) => err.message === `${moveFstab} has a line for /mnt/old-here with the spec LABEL=other, not the volume of pool 'tank' (/dev/tank/tank-vol) — it cannot be told whether that line is this pool's or another filesystem's, so the line was not moved. Point the pool's line at /dev/tank/tank-vol (or remove the other line) and retry; pool 'tank' was already unmounted by this job and stays unmounted (mountpoint '/mnt/old-here'). Use Bring online in the Hybrid RAID view`,
    )
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/umount'), 'the pool was unmounted by the job')
    assert.equal(executor.calls.some(c => c.command === '/usr/bin/mount'), false, 'nothing was mounted')
    assert.equal(await readFile(moveFstab, 'utf8'), 'LABEL=other /mnt/old-here ext4 defaults 0 0\n', 'the lock wrote nothing over the operator\'s edit')
  })

  // D-B / P-2 (fold 3, review probe q7): under the lock the pool is already
  // unmounted, so an OTHER-DEVICE refusal must say "the line was not moved",
  // never "nothing was changed". A spec that is not a block device needs no
  // command to be judged `other`, even one the lock's text added after the
  // resolve — it is never "cannot be told".
  const underLockRefusal = (tail: string): string =>
    `${join(dir, 'fstab')} has a line for /mnt/old-here ${tail}, not the volume of pool 'tank' (/dev/tank/tank-vol) — the line was not moved. Remove that line or give it another mountpoint, then retry; pool 'tank' was already unmounted by this job and stays unmounted (mountpoint '/mnt/old-here'). Use Bring online in the Hybrid RAID view`

  for (const [label, first, during, tail] of [
    ['D-B: an OTHER-DEVICE line under the lock (resolved at the first read, moved to the mountpoint during the unmount)', 'UUID=5678 /mnt/usb ext4 defaults 0 0\n', 'UUID=5678 /mnt/old-here ext4 defaults 0 0\n', 'with the spec UUID=5678, which is /dev/sdz1'],
    ['D-B: an NFS line under the lock (in the first read, at the mountpoint under the lock)', 'host:/x /mnt/nfs nfs defaults 0 0\n', 'host:/x /mnt/old-here nfs defaults 0 0\n', 'with the spec host:/x'],
    ['D-B: an NFS line under the lock, NOT in the first read — judged `other` without a command', '', 'host:/x /mnt/old-here nfs defaults 0 0\n', 'with the spec host:/x'],
  ] as const) {
    it(label, async () => {
      const moveFstab = join(dir, 'fstab')
      const newMp = join(dir, 'new-here')
      await mkdir(newMp)
      await writeFile(moveFstab, `UUID=1234-abcd /mnt/old-here btrfs noatime,subvol=@data 0 0\n${first}`)
      const executor = new MockExecutor()
      for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
        executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/tank/tank-vol'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-uuid/1234-abcd'], result: { stdout: '/dev/dm-0\n', stderr: '', exitCode: 0 } })
      executor.addFixture({ command: '/usr/bin/realpath', args: ['-e', '--', '/dev/disk/by-uuid/5678'], result: { stdout: '/dev/sdz1\n', stderr: '', exitCode: 0 } })
      whenUnmounted(executor, () => writeFile(moveFstab, during))
      await assert.rejects(
        changeAhrMountpoint(
          executor,
          { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
          newMp,
          () => {},
          { fstabPath: moveFstab },
        ),
        (err: Error) => err.message === underLockRefusal(tail),
      )
      assert.ok(executor.calls.some(c => c.command === '/usr/bin/umount'), 'the pool was unmounted by the job')
      assert.equal(executor.calls.some(c => c.command === '/usr/bin/mount'), false, 'nothing was mounted')
      assert.equal(await readFile(moveFstab, 'utf8'), during, 'the lock wrote nothing over the operator\'s edit')
    })
  }

  it('the pre-check refuses a DISABLED own line on a layout that could not be read, before the unmount — the disabled branch\'s layout throw is unreachable', async () => {
    const moveFstab = join(dir, 'fstab')
    const seed = `/dev/tank/tank-vol /mnt/old-here btrfs nofail,subvol=@data,noauto,x-anas.disabled 0 0\n`
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: null },
        join(dir, 'new-here'),
        () => {},
        { fstabPath: moveFstab },
      ),
      (err: Error) => err.message === `pool 'tank' is not mounted, so ANAS cannot read its layout, and it has no line of its own in ${moveFstab} to carry — nothing was unmounted. Write the pool's line back into ${moveFstab} (its device is '/dev/tank/tank-vol'), then try again`,
    )
    assert.deepEqual(executor.calls, [], 'nothing ran — not even the unmount')
    assert.equal(await readFile(moveFstab, 'utf8'), seed, 'the file kept its bytes')
  })

  /** Run `act` once, when the move's own umount has returned (review3's edit window). */
  function whenUnmounted(executor: MockExecutor, act: () => void | Promise<void>): void {
    const exec = executor as unknown as { exec: (c: string, a: string[], o?: unknown) => Promise<unknown> }
    const real = exec.exec.bind(executor)
    exec.exec = async (c: string, a: string[], o?: unknown) => {
      const r = await real(c, a, o)
      if (c === '/usr/bin/umount')
        await act()
      return r
    }
  }

  /** Rewrite the file AFTER its `nth` read, once — a window when the pool is not unmounted (the fsp seam). */
  function editAfterReads(path: string, nth: number, edit: (text: string) => string): () => void {
    const real = fsp.readFile
    let seen = 0
    const faked = async (...args: unknown[]): Promise<unknown> => {
      const out = await (real as (...a: unknown[]) => Promise<unknown>)(...args)
      seen += 1
      if (args[0] === path && seen === nth)
        await writeFile(path, edit(String(out)))
      return out
    }
    ;(fsp as unknown as { readFile: unknown }).readFile = faked
    syncBuiltinESMExports()
    return () => {
      ;(fsp as unknown as { readFile: unknown }).readFile = real
      syncBuiltinESMExports()
    }
  }

  it('W7: a line appears at the new mountpoint while the pool is unmounted — exists names the new path and the unmount (review3 W7)', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    await writeFile(moveFstab, '# tail comment\n')
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    whenUnmounted(executor, () => writeFile(moveFstab, `/dev/other/y ${newMp} ext4 defaults 0 0\n# tail comment\n`))
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        newMp,
        () => {},
        { fstabPath: moveFstab },
      ),
      (err: Error) => err.message === `Mount '${newMp}' is already in /etc/fstab; pool 'tank' was already unmounted by this job and stays unmounted (mountpoint '/mnt/old-here'). Use Bring online in the Hybrid RAID view`,
    )
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/umount'), 'the pool was unmounted')
    assert.equal(executor.calls.some(c => c.command === '/usr/bin/mount'), false, 'nothing was mounted')
  })

  it('W6: a line appears at the new mountpoint while the own line is being moved — the move refuses, naming the new path and the unmount (review3 W6)', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    await writeFile(moveFstab, `/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data 0 0\n`)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    whenUnmounted(executor, () => writeFile(moveFstab, `/dev/other/y ${newMp} ext4 defaults 0 0\n/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data 0 0\n`))
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        newMp,
        () => {},
        { fstabPath: moveFstab },
      ),
      (err: Error) => err.message === `Mount '${newMp}' is already in /etc/fstab; pool 'tank' was already unmounted by this job and stays unmounted (mountpoint '/mnt/old-here'). Use Bring online in the Hybrid RAID view`,
    )
    assert.equal(executor.calls.some(c => c.command === '/usr/bin/mount'), false, 'nothing was mounted')
  })

  it('W8: the operator moves the line to the new mountpoint during the unmount — the line at the target IS the one being moved, so the job carries it and mounts (main)', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    await writeFile(moveFstab, `# head\n/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data 0 0\n# tail comment\n`)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    whenUnmounted(executor, () => writeFile(moveFstab, `# head\n/dev/tank/tank-vol ${newMp} btrfs noatime,nofail,subvol=@data 0 0\n# tail comment\n`))
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    const text = await readFile(moveFstab, 'utf8')
    assert.equal(text.split('/dev/tank/tank-vol').length - 1, 1, `the volume is on ONE line: ${text}`)
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/mount' && c.fdPaths?.[0] === newMp), 'the pool mounted at the new path')
  })

  it('the operator moves the pool\'s ONLY line to the new mountpoint during the unmount — the file already says it: nothing is written, no reload, the pool mounts', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    await writeFile(moveFstab, `/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data 0 0\n`)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    const byHand = `/dev/tank/tank-vol ${newMp} btrfs noatime,nofail,subvol=@data 0 0\n`
    whenUnmounted(executor, () => writeFile(moveFstab, byHand))
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    assert.equal(await readFile(moveFstab, 'utf8'), byHand, 'the file keeps the operator\'s bytes')
    assert.ok(!executor.calls.some(c => c.command === '/usr/bin/systemctl'), 'nothing was written, so no reload ran')
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/mount' && c.fdPaths?.[0] === newMp), 'the pool mounted at the new path')
  })

  it('W1: an option added to the pool\'s line between the first read and the lock (UNMOUNTED pool) is CARRIED — the decision runs under the lock', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    await writeFile(moveFstab, `UUID=abc / ext4 errors=remount-ro 0 1\n/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data 0 0\n# tail comment\n`)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    const undo = editAfterReads(moveFstab, 1, text => text.replace('noatime,nofail', 'noatime,compress=zstd,nofail'))
    try {
      const result = await changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: false, subvolLayout: true },
        newMp,
        () => {},
        { fstabPath: moveFstab },
      )
      assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    }
    finally {
      undo()
    }
    const text = await readFile(moveFstab, 'utf8')
    const carried = text.split('\n').find(line => line.includes('/dev/tank/tank-vol') && line.includes(newMp))
    assert.ok(carried !== undefined && carried.includes('compress=zstd'), `the operator's option is CARRIED: ${text}`)
    assert.ok(!text.includes('/mnt/old-here'), text)
  })

  it('a base sentence that ends with a full stop keeps one punctuation mark before the unmount clause', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    await writeFile(moveFstab, `/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data 0 0\n`)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    // The backup path becomes a directory during the unmount: the writer answers
    // backup-failed, whose sentence ends with "Nothing was changed."
    whenUnmounted(executor, () => mkdirSync(`${moveFstab}.bak`))
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        newMp,
        () => {},
        { fstabPath: moveFstab },
      ),
      (err: Error) => err.message === `Could not write the backup ${moveFstab}.bak of ${moveFstab} (EISDIR). Nothing was changed; pool 'tank' was already unmounted by this job and stays unmounted (mountpoint '/mnt/old-here'). Use Bring online in the Hybrid RAID view`,
    )
  })

  it('a line the operator edits during the unmount is CARRIED to the new mountpoint — the decision runs under the lock (main\'s behaviour), never a stale overwrite', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    const seed = `UUID=abc / ext4 errors=remount-ro 0 1\n/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data 0 0\n`
    const edited = `UUID=abc / ext4 errors=remount-ro 0 1\n/dev/tank/tank-vol /mnt/old-here btrfs noatime,compress=zstd,nofail,subvol=@data 0 0\n`
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    // The operator's edit lands AFTER the first read, while the umount runs.
    whenUnmounted(executor, () => writeFile(moveFstab, edited))
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    const text = await readFile(moveFstab, 'utf8')
    const carried = text.split('\n').find(line => line.includes('/dev/tank/tank-vol') && line.includes(newMp))
    assert.ok(carried !== undefined && carried.includes('compress=zstd'), `the operator's option is CARRIED: ${text}`)
    assert.ok(!text.includes('/mnt/old-here'), text)
    assert.ok(executor.calls.some(c => c.command === '/usr/bin/mount' && c.fdPaths?.[0] === newMp), 'the pool mounted at the new path')
  })

  it('W10: the operator re-points the pool\'s own line to a third path during the unmount — ONE line for the volume, at the new mountpoint, exactly as main', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    await mkdir(newMp)
    const head = 'UUID=abc / ext4 errors=remount-ro 0 1\n'
    const tail = '# tail comment\n'
    await writeFile(moveFstab, `${head}/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data 0 0\n${tail}`)
    const third = `${head}/dev/tank/tank-vol /mnt/third btrfs noatime,nofail,subvol=@data 0 0\n${tail}`
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    whenUnmounted(executor, () => writeFile(moveFstab, third))
    const result = await changeAhrMountpoint(
      executor,
      { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
      newMp,
      () => {},
      { fstabPath: moveFstab },
    )
    assert.deepEqual(result, { mountpoint: newMp, reload: { ok: true } })
    // main's transform, on the same input: it decides under its lock from the
    // line it FINDS (now at /mnt/third) and moves that one line to the new path.
    const found = getMount(third, '/mnt/third')
    if (found === undefined)
      throw new Error('the fixture must parse the third-path line')
    const expected = addMount(removeMount(third, '/mnt/third'), { ...found, mountpoint: newMp })
    const text = await readFile(moveFstab, 'utf8')
    assert.equal(text, expected, 'the bytes are main\'s transform on the same input')
    assert.equal(text.split('/dev/tank/tank-vol').length - 1, 1, 'the volume is on ONE line')
    assert.ok(!text.includes('/mnt/third'), text)
  })

  it('A15: a line already at the new mountpoint at the first read refuses BEFORE the unmount — zero executor calls', async () => {
    const moveFstab = join(dir, 'fstab')
    const newMp = join(dir, 'new-here')
    const seed = `UUID=abc / ext4 errors=remount-ro 0 1\n/dev/tank/tank-vol /mnt/old-here btrfs noatime,nofail,subvol=@data 0 0\n/dev/other/y ${newMp} ext4 defaults 0 0\n`
    await writeFile(moveFstab, seed)
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: true },
        newMp,
        () => {},
        { fstabPath: moveFstab },
      ),
      (err: Error) => err.message === `Mount '${newMp}' is already in /etc/fstab`,
    )
    assert.deepEqual(executor.calls, [], 'nothing ran — not even the unmount')
    assert.equal(await readFile(moveFstab, 'utf8'), seed, 'the file kept its bytes')
  })

  it('a move of a pool whose layout could not be read refuses on an unreadable fstab, naming EISDIR, before anything is unmounted', async () => {
    const fstabDir = join(dir, 'fstab-dir')
    await mkdir(fstabDir) // a directory where the fstab should be: the read fails EISDIR
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount', '/usr/bin/systemctl'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    await assert.rejects(
      changeAhrMountpoint(
        executor,
        // mounted, so a refusal that came after the unmount would show as a umount call
        { name: 'tank', mountpoint: '/mnt/old-here', mounted: true, subvolLayout: null },
        join(dir, 'moved'),
        () => {},
        { fstabPath: fstabDir },
      ),
      /\(EISDIR\).*nothing was unmounted/,
    )
    assert.equal(executor.calls.some(c => c.command === '/usr/bin/umount'), false, 'no umount was run')
  })
})

describe('remountAhrPool — the result is VERIFIED, never assumed (cr.52s-f F7)', () => {
  // The umount/mount pair can SUCCEED and still land read-only (the fault is
  // still there); until now nothing in the suite pinned either half of that
  // check — the exact fault-attributed sentence, or the clean rw resolution.
  let dir: string
  let mp: string
  let fstabPath: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-remount-verify-'))
    // The remount mounts through the daemon-opened directory — a real dir.
    mp = join(dir, 'mnt')
    await mkdir(mp)
    // A file that READS and holds no line for the pool (an unreadable fstab
    // would refuse before the unmount — that half is pinned in ahr-own-line).
    fstabPath = join(dir, 'fstab')
    await writeFile(fstabPath, '# nothing for tank\n')
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** A verb that works (umount/mount exit 0) and a mount table answering with `options`. */
  function verifyExecutor(options: string): MockExecutor {
    const executor = new MockExecutor()
    for (const command of ['/usr/bin/umount', '/usr/bin/mount'])
      executor.addFixture({ command, result: { stdout: '', stderr: '', exitCode: 0 } })
    executor.addFixture({
      command: '/usr/bin/findmnt',
      args: [...AHR_FINDMNT_ARGS],
      result: { stdout: JSON.stringify({ filesystems: [{ target: mp, source: '/dev/tank/tank-vol', fstype: 'btrfs', options }] }), stderr: '', exitCode: 0 },
    })
    return executor
  }

  it('the remount that lands read-only again fails with the exact STILL-read-only sentence', async () => {
    const executor = verifyExecutor('ro,relatime,space_cache=v2,subvol=/@data')
    await assert.rejects(
      remountAhrPool(executor, { name: 'tank', mountpoint: mp, subvolLayout: true }, () => {}, { fstabPath }),
      (err: Error) => {
        assert.equal(
          err.message,
          'pool \'tank\' mounted again but is STILL read-only. btrfs re-applies the flag when the fault that caused it is still present — check the pool\'s read cache and its band arrays in the Hybrid RAID view, and `dmesg` for the BTRFS error that names the device',
          err.message,
        )
        return true
      },
    )
  })

  it('the remount that lands read-write resolves readOnly: false', async () => {
    const executor = verifyExecutor('rw,relatime,space_cache=v2,subvol=/@data')
    const result = await remountAhrPool(executor, { name: 'tank', mountpoint: mp, subvolLayout: true }, () => {}, { fstabPath })
    assert.deepEqual(result, { mountpoint: mp, readOnly: false })
    // The pair it ran: the umount, then the direct mount of the pool's LV.
    assert.deepEqual(executor.calls.filter(c => c.command === '/usr/bin/umount' || c.command === '/usr/bin/mount').map(c => c.command), ['/usr/bin/umount', '/usr/bin/mount'])
  })
})
