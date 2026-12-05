import type { CloudSyncTask } from '@anas/shared'
import type { ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CloudSyncTask as CloudSyncTaskSchema } from '@anas/shared'
import { MockExecutor } from '../../executor/mock.js'
import { cloudPreviewDeps, previewCloudSync } from '../cloud-preview.js'
import { liveSyncRefusal, runCloudSync } from '../cloud-runner.js'
import { RCLONE } from '../rclone-config.js'
import { buildSourceGuardFacts, unmountedMountFor, unmountedMountsBelow, ZFS_MOUNT_FACTS_ARGS } from '../source-guard.js'
import { passThroughRealpath } from './cloud-realpath-passthrough.js'

/**
 * cr5.cs (whole-codebase review, repl-cloud 1): a `sync` whose run reads the
 * source LIVE refuses to run while anything the system's own configuration
 * mounts below the source is not mounted there now — an fstab line, or a ZFS
 * dataset with `canmount=on` (a locked encrypted one included). rclone would
 * read the empty mountpoint and delete the destination's copy. A read that
 * could not see refuses too. Copy mode and snapshot-mode runs are unchanged.
 *
 * The mount tables and the fstabs are the captures in fixtures/mounts (see
 * its NOTES.md), joined or extended with the scratch tree's own rows.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/mounts')
const FINDMNT = '/usr/bin/findmnt'
const ZFS = '/usr/sbin/zfs'
const ZPOOL = '/usr/sbin/zpool'
const TIMEOUT = '/usr/bin/timeout'
const NOW = new Date(1_700_000_000_000)

interface FindmntRow { target: string, source: string, fstype: string, options?: string }

/** The `filesystems` rows of a captured `findmnt --json`. */
function captured(file: string): FindmntRow[] {
  return (JSON.parse(readFileSync(join(FIXTURES, file), 'utf-8')) as { filesystems: FindmntRow[] }).filesystems
}

/** A mount table: the captured rows, then the scratch tree's own. */
function table(rows: FindmntRow[]): string {
  return JSON.stringify({ filesystems: rows.map(r => ({ options: 'rw', ...r })) })
}

const ROOT_ROWS = captured('findmnt-root.json')
const FSTAB_STOCK = readFileSync(join(FIXTURES, 'fstab-stock'), 'utf-8')
const FSTAB_ANAS = readFileSync(join(FIXTURES, 'fstab-anas-managed'), 'utf-8')

const FINAL_STATS = JSON.stringify({
  level: 'info',
  msg: 'Transferred',
  stats: { bytes: 0, checks: 1, deletes: 0, elapsedTime: 1, errors: 0, eta: null, fatalError: false, speed: 0, totalBytes: 0, totalChecks: 1, totalTransfers: 0, transferTime: 0, transfers: 0 },
  time: '2026-09-24T02:00:30.001+00:00',
})

function task(source: string, mode: 'sync' | 'copy'): CloudSyncTask {
  return CloudSyncTaskSchema.parse({
    name: 'offsite',
    source,
    remote: 'backblaze',
    path: 'pve1/media',
    schedule: 'Tue *-*-* 02:00:00',
    mode,
  })
}

interface World {
  dir: string
  source: string
  fstab: string
  storageCfg: string
  mock: MockExecutor
  cleanup: () => Promise<void>
}

/**
 * A scratch source with `docs/a.txt` and the empty directories `empty` names,
 * a mount table, an fstab and the ZFS mount facts. Every other zfs verb (the
 * PVE footprint's read) answers empty; rclone answers a clean run.
 */
async function world(opts: {
  name: string
  empty: string[]
  fstab: (source: string) => string
  findmnt: (source: string) => string | ExecResult
  /** The ZFS mount facts read: an answer, or the Error its spawn rejects with. */
  zfs: (source: string) => ExecResult | Error
  storageCfg?: string
  /** `zpool get -H -o name,value bootfs` (the PVE footprint's boot probe); absent = no pool imported. */
  bootfs?: string
}): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), 'anas-cr5cs-'))
  const source = join(dir, opts.name)
  await mkdir(join(source, 'docs'), { recursive: true })
  await writeFile(join(source, 'docs', 'a.txt'), 'x', 'utf-8')
  for (const e of opts.empty)
    await mkdir(join(source, e), { recursive: true })
  const fstab = join(dir, 'fstab')
  await writeFile(fstab, opts.fstab(source), 'utf-8')
  const storageCfg = join(dir, 'storage.cfg')
  if (opts.storageCfg !== undefined)
    await writeFile(storageCfg, opts.storageCfg, 'utf-8')
  const mock = new MockExecutor()
  const fm = opts.findmnt(source)
  mock.addFixture({ command: FINDMNT, args: ['--json'], result: typeof fm === 'string' ? { stdout: fm, stderr: '', exitCode: 0 } : fm })
  const zfs = opts.zfs(source)
  mock.addFixture(zfs instanceof Error ? { command: ZFS, args: [...ZFS_MOUNT_FACTS_ARGS], throws: zfs } : { command: ZFS, args: [...ZFS_MOUNT_FACTS_ARGS], result: zfs })
  mock.addFixture({ command: ZFS, result: { stdout: '', stderr: '', exitCode: 0 } })
  mock.addFixture({ command: ZPOOL, args: ['get', '-H', '-o', 'name,value', 'bootfs'], result: { stdout: opts.bootfs ?? '', stderr: '', exitCode: 0 } })
  mock.addFixture({ command: RCLONE, result: { stdout: '', stderr: `${FINAL_STATS}\n`, exitCode: 0 } })
  // The preview runs rclone under its `timeout` ceiling.
  mock.addFixture({ command: TIMEOUT, argsMatch: args => args.includes(RCLONE), result: { stdout: '', stderr: `${FINAL_STATS}\n`, exitCode: 0 } })
  passThroughRealpath(mock)
  return { dir, source, fstab, storageCfg, mock, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

function runDeps(w: World, mode: 'sync' | 'copy') {
  return {
    task: task(w.source, mode),
    paths: { configFile: join(w.dir, 'rclone.conf') },
    fstabPath: w.fstab,
    consistencyOptions: { pveStorageCfg: w.storageCfg },
    now: NOW,
  }
}

function previewDeps(w: World, mode: 'sync' | 'copy') {
  return cloudPreviewDeps(task(w.source, mode), { configFile: join(w.dir, 'rclone.conf') }, w.fstab, { pveStorageCfg: w.storageCfg })
}

/** Every rclone invocation, the run's own and the preview's under `timeout` (argv from rclone's verb on). */
function rcloneCalls(w: World): string[][] {
  return w.mock.calls
    .filter(c => c.command === RCLONE || (c.command === TIMEOUT && c.args.includes(RCLONE)))
    .map(c => (c.command === RCLONE ? c.args : c.args.slice(c.args.indexOf(RCLONE) + 1)))
}

/** The run's whole argv, as main builds it: pinned so the story changes nothing for a source that is whole. */
function pinnedArgv(w: World, mode: 'sync' | 'copy'): string[] {
  return [
    mode,
    w.source,
    'backblaze:pve1/media',
    '--config',
    join(w.dir, 'rclone.conf'),
    '--ask-password=false',
    '--use-json-log',
    '-v',
    '--stats',
    '5s',
    '--stats-log-level',
    'NOTICE',
  ]
}

const NO_POOLS: ExecResult = { stdout: '', stderr: 'no datasets available\n', exitCode: 0 }

// ---------------------------------------------------------------------------
//  Scenario A: a plain directory on the root filesystem, an fstab nofail USB
//  disk below it that did not mount after a reboot.
// ---------------------------------------------------------------------------

function scenarioA(opts: { diskMounted?: boolean | FindmntRow, zfs?: ExecResult | Error, findmnt?: ExecResult } = {}) {
  return world({
    name: 'media',
    empty: ['disk2'],
    fstab: source => `${FSTAB_STOCK}UUID=4b1d0c2e-usb\t${source}/disk2\text4\tdefaults,nofail\t0\t2\n`,
    findmnt: source => opts.findmnt ?? table([
      ...ROOT_ROWS,
      ...(opts.diskMounted === true ? [{ target: `${source}/disk2`, source: '/dev/sdb1', fstype: 'ext4' }] : opts.diskMounted ? [{ ...opts.diskMounted, target: `${source}/disk2` }] : []),
    ]),
    zfs: () => opts.zfs ?? NO_POOLS,
  })
}

describe('cr5.cs scenario A: an fstab nofail disk below a live sync source is not mounted', () => {
  it('the sync fails before rclone starts, naming the mountpoint and why', async () => {
    const w = await scenarioA()
    try {
      const err = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {}).then(() => null, (e: Error) => e)
      assert.ok(err, 'the run must fail')
      assert.equal(
        err.message,
        `${w.source} is read live and this task syncs, but ${w.source}/disk2 is configured in /etc/fstab but not mounted. `
        + `rclone would read that directory as empty and delete its copy at the destination, so ANAS refused the run before starting rclone. `
        + `Mount it and run the task again, or switch the task to copy mode, which deletes nothing.`,
      )
      assert.deepEqual(rcloneCalls(w), [], 'rclone never ran')
    }
    finally {
      await w.cleanup()
    }
  })

  it('copy mode is unchanged: it runs (it deletes nothing)', async () => {
    const w = await scenarioA()
    try {
      const result = await runCloudSync(w.mock, runDeps(w, 'copy'), () => {})
      assert.equal(result.status, 'success')
      assert.deepEqual(rcloneCalls(w), [pinnedArgv(w, 'copy')])
    }
    finally {
      await w.cleanup()
    }
  })

  it('with the disk mounted the sync runs exactly as before (argv pinned)', async () => {
    const w = await scenarioA({ diskMounted: true })
    try {
      const result = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {})
      assert.equal(result.status, 'success')
      assert.equal(result.consistency.consistency, 'live')
      assert.deepEqual(rcloneCalls(w), [pinnedArgv(w, 'sync')])
    }
    finally {
      await w.cleanup()
    }
  })

  it('the preview says the same refusal as the run, and runs no rclone', async () => {
    const w = await scenarioA()
    try {
      const run = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {}).then(() => null, (e: Error) => e)
      const look = await previewCloudSync(w.mock, previewDeps(w, 'sync')).then(() => null, (e: Error) => e)
      assert.ok(run && look)
      assert.equal(look.message, run.message)
      assert.deepEqual(rcloneCalls(w), [])
    }
    finally {
      await w.cleanup()
    }
  })

  it('a copy preview still looks', async () => {
    const w = await scenarioA()
    try {
      await previewCloudSync(w.mock, previewDeps(w, 'copy'))
      const calls = rcloneCalls(w)
      assert.equal(calls.length, 1)
      assert.ok(calls[0].includes('--dry-run'))
    }
    finally {
      await w.cleanup()
    }
  })
})

// ---------------------------------------------------------------------------
//  Scenario B: a sync from a ZFS dataset that reads live because a PVE-owned
//  dataset is below it; an encrypted child came up locked after a reboot.
// ---------------------------------------------------------------------------

const PVE_OWNS_VMDATA = 'zfspool: local-zfs\n\tpool tank/vmdata\n\tcontent images,rootdir\n\tsparse 1\n'

function scenarioB(opts: { photos?: 'locked' | 'mounted' | 'noauto', zfs?: (source: string) => ExecResult | Error } = {}) {
  const photos = opts.photos ?? 'locked'
  return world({
    name: 'tank',
    empty: ['photos', 'vmdata'],
    fstab: () => FSTAB_STOCK,
    storageCfg: PVE_OWNS_VMDATA,
    bootfs: 'tank\t-\n',
    findmnt: source => table([
      ...ROOT_ROWS,
      { target: source, source: 'tank', fstype: 'zfs' },
      { target: `${source}/vmdata`, source: 'tank/vmdata', fstype: 'zfs' },
      ...(photos === 'mounted' ? [{ target: `${source}/photos`, source: 'tank/photos', fstype: 'zfs' }] : []),
    ]),
    zfs: source => opts.zfs?.(source) ?? ({
      stdout: [
        `tank\t${source}\ton\tyes`,
        `tank/photos\t${source}/photos\t${photos === 'noauto' ? 'noauto' : 'on'}\t${photos === 'mounted' ? 'yes' : 'no'}`,
        `tank/vmdata\t${source}/vmdata\ton\tyes`,
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    }),
  })
}

describe('cr5.cs scenario B: a locked encrypted dataset below a live sync source', () => {
  it('the sync fails before rclone starts, naming the dataset and the key', async () => {
    const w = await scenarioB()
    try {
      const err = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {}).then(() => null, (e: Error) => e)
      assert.ok(err, 'the run must fail')
      assert.equal(
        err.message,
        `${w.source} is read live and this task syncs, but ${w.source}/photos is the mountpoint of ZFS dataset tank/photos but not mounted. `
        + `rclone would read that directory as empty and delete its copy at the destination, so ANAS refused the run before starting rclone. `
        + `Mount it (for an encrypted ZFS dataset, load its key with zfs load-key first) and run the task again, or switch the task to copy mode, which deletes nothing.`,
      )
      assert.deepEqual(rcloneCalls(w), [])
    }
    finally {
      await w.cleanup()
    }
  })

  it('the source reads live because of the PVE-owned dataset (the scenario holds)', async () => {
    const w = await scenarioB({ photos: 'mounted' })
    try {
      const result = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {})
      assert.equal(result.consistency.consistency, 'live')
      assert.match(result.consistency.reason, /tank\/vmdata/)
      assert.deepEqual(rcloneCalls(w), [pinnedArgv(w, 'sync')])
    }
    finally {
      await w.cleanup()
    }
  })

  it('a canmount=noauto dataset below the source is not counted: ZFS would not mount it either', async () => {
    const w = await scenarioB({ photos: 'noauto' })
    try {
      await runCloudSync(w.mock, runDeps(w, 'sync'), () => {})
      assert.deepEqual(rcloneCalls(w), [pinnedArgv(w, 'sync')])
    }
    finally {
      await w.cleanup()
    }
  })

  it('the preview says the same refusal as the run', async () => {
    const w = await scenarioB()
    try {
      const run = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {}).then(() => null, (e: Error) => e)
      const look = await previewCloudSync(w.mock, previewDeps(w, 'sync')).then(() => null, (e: Error) => e)
      assert.ok(run && look)
      assert.equal(look.message, run.message)
      assert.deepEqual(rcloneCalls(w), [])
    }
    finally {
      await w.cleanup()
    }
  })
})

// ---------------------------------------------------------------------------
//  A read that could not see refuses, naming what could not be read.
// ---------------------------------------------------------------------------

describe('cr5.cs: a live sync whose guard reads failed is refused', () => {
  it('zfs list failed: refused, named; copy still runs', async () => {
    const zfs: ExecResult = { stdout: '', stderr: 'The ZFS modules cannot be auto-loaded.\n', exitCode: 1 }
    const w = await scenarioA({ diskMounted: true, zfs })
    try {
      const err = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {}).then(() => null, (e: Error) => e)
      assert.ok(err)
      assert.equal(
        err.message,
        `${w.source} is read live and this task syncs, but the ZFS mount facts could not be read (zfs list exited 1: The ZFS modules cannot be auto-loaded.), `
        + `so ANAS cannot tell whether a mount configured below ${w.source} is missing. `
        + `rclone would delete the destination's copy of a missing one, so ANAS refused the run before starting rclone. `
        + `Run the task again once that read works, or switch the task to copy mode, which deletes nothing.`,
      )
      assert.deepEqual(rcloneCalls(w), [])
      const copy = await runCloudSync(w.mock, runDeps(w, 'copy'), () => {})
      assert.equal(copy.status, 'success')
    }
    finally {
      await w.cleanup()
    }
  })

  it('/etc/fstab unreadable: refused, named', async () => {
    const w = await scenarioA({ diskMounted: true })
    try {
      // A directory where the file should be: the read fails (EISDIR).
      await rm(w.fstab)
      await mkdir(w.fstab)
      await assert.rejects(runCloudSync(w.mock, runDeps(w, 'sync'), () => {}), /\/etc\/fstab could not be read/)
      assert.deepEqual(rcloneCalls(w), [])
    }
    finally {
      await w.cleanup()
    }
  })

  it('the mount table unreadable: refused, named', async () => {
    const w = await scenarioA({ findmnt: { stdout: '', stderr: 'findmnt: cannot open /proc/self/mountinfo\n', exitCode: 1 } })
    try {
      await assert.rejects(runCloudSync(w.mock, runDeps(w, 'sync'), () => {}), /the mount table could not be read \(findmnt\)/)
      assert.deepEqual(rcloneCalls(w), [])
    }
    finally {
      await w.cleanup()
    }
  })
})

// ---------------------------------------------------------------------------
//  The owner: services/source-guard.ts unmountedMountsBelow, over captures.
// ---------------------------------------------------------------------------

describe('cr5.cs: unmountedMountsBelow (the configured-but-not-mounted owner, below a path)', () => {
  // fstab-anas-managed configures /mnt/anas-nfs, /mnt/anas-cifs and the
  // automount /mnt/anas-auto; each capture is one of them mounted.
  const NFS = captured('findmnt-nfs.json')
  const CIFS = captured('findmnt-cifs.json')
  const ARMED = captured('findmnt-automount-armed.json')

  it('every configured mount below the path is there (an armed automount counts): all-there', () => {
    const facts = buildSourceGuardFacts(FSTAB_ANAS, table([...ROOT_ROWS, ...NFS, ...CIFS, ...ARMED]), '')
    assert.deepEqual(unmountedMountsBelow('/mnt', facts), { code: 'all-there' })
  })

  it('a configured mount below the path that is not mounted: named', () => {
    const facts = buildSourceGuardFacts(FSTAB_ANAS, table([...ROOT_ROWS, ...NFS, ...ARMED]), '')
    const v = unmountedMountsBelow('/mnt', facts)
    assert.equal(v.code, 'not-there')
    assert.deepEqual(v.code === 'not-there' && v.mounts.map(m => m.mountpoint), ['/mnt/anas-cifs'])
  })

  it('a mount AT the path is not below it (the source guard answers for that one)', () => {
    const facts = buildSourceGuardFacts(FSTAB_ANAS, table([...ROOT_ROWS, ...NFS, ...ARMED]), '')
    assert.deepEqual(unmountedMountsBelow('/mnt/anas-cifs', facts), { code: 'all-there' })
  })

  it('a different filesystem at the configured mountpoint is not there, and says what is', () => {
    const facts = buildSourceGuardFacts(FSTAB_ANAS, table([...ROOT_ROWS, ...NFS, ...ARMED, { ...CIFS[0], source: '//other/share' }]), '')
    const v = unmountedMountsBelow('/mnt', facts)
    assert.equal(v.code, 'not-there')
    assert.equal(v.code === 'not-there' && v.mounts[0].mountedSource, '//other/share')
  })

  it('a noauto fstab line below the path is not counted; a disabled one is (it stays configured)', () => {
    const fstab = `${FSTAB_STOCK}/dev/sdc1 /mnt/later ext4 defaults,noauto 0 0\n/dev/sdd1 /mnt/off ext4 defaults,nofail,noauto,x-anas.disabled 0 0\n`
    const facts = buildSourceGuardFacts(fstab, table(ROOT_ROWS), '')
    const v = unmountedMountsBelow('/mnt', facts)
    assert.equal(v.code, 'not-there')
    assert.deepEqual(v.code === 'not-there' && v.mounts.map(m => [m.mountpoint, m.disabled]), [['/mnt/off', true]])
  })

  it('ZFS: only canmount=on counts below the path; noauto and off do not', () => {
    const zfs = 'tank\t/tank\ton\tyes\ntank/a\t/tank/a\ton\tno\ntank/b\t/tank/b\tnoauto\tno\ntank/c\t/tank/c\toff\tno\n'
    const facts = buildSourceGuardFacts(FSTAB_STOCK, table([...ROOT_ROWS, { target: '/tank', source: 'tank', fstype: 'zfs' }]), zfs)
    const v = unmountedMountsBelow('/tank', facts)
    assert.equal(v.code, 'not-there')
    assert.deepEqual(v.code === 'not-there' && v.mounts.map(m => m.source), ['tank/a'])
  })

  it('the path is judged as written and as it resolves', () => {
    const facts = buildSourceGuardFacts(FSTAB_ANAS, table([...ROOT_ROWS, ...NFS, ...ARMED]), '', new Map([['/srv/link', '/mnt']]))
    const v = unmountedMountsBelow('/srv/link', facts)
    assert.equal(v.code, 'not-there')
    assert.deepEqual(v.code === 'not-there' && v.mounts.map(m => m.mountpoint), ['/mnt/anas-cifs'])
  })

  it('a read that could not see answers unreadable, naming the read', () => {
    const all = table([...ROOT_ROWS, ...NFS, ...CIFS, ...ARMED])
    assert.deepEqual(unmountedMountsBelow('/mnt', buildSourceGuardFacts(FSTAB_ANAS, all, null)), { code: 'unreadable', what: 'the ZFS mount facts could not be read (zfs list failed)' })
    assert.deepEqual(unmountedMountsBelow('/mnt', buildSourceGuardFacts('', all, '', new Map(), 'EACCES')), { code: 'unreadable', what: '/etc/fstab could not be read (EACCES)' })
    assert.deepEqual(unmountedMountsBelow('/mnt', buildSourceGuardFacts(FSTAB_ANAS, table([]), '')), { code: 'unreadable', what: 'the mount table could not be read (findmnt)' })
  })
})

// ---------------------------------------------------------------------------
//  Fold 1 (two cross-model reviews): a partial ZFS answer is a failed read;
//  a node without the zfs command has no datasets; a different filesystem at
//  the mountpoint gets a true consequence and remedy.
// ---------------------------------------------------------------------------

describe('cr5.cs fold 1: a zfs list that exits 0 with a row that does not parse is a failed read', () => {
  // deepseek probe 2 #6 (a tab inside the mountpoint makes five columns) and
  // hy4 probe 1 S18 / probe 2 P2-05 (a row cut to three columns): before the
  // fold the row was skipped, the verdict was all-there and rclone ran.
  for (const [label, row] of [
    ['a row cut to three columns', (src: string) => `tank/photos\t${src}/photos\ton`],
    ['a mountpoint holding a tab (five columns)', (src: string) => `tank/photos\t${src}/ph\totos\ton\tno`],
  ] as const) {
    it(`${label}: the live sync is refused, naming the row; rclone never runs`, async () => {
      const w = await scenarioB({
        zfs: src => ({ stdout: `tank\t${src}\ton\tyes\n${row(src)}\ntank/vmdata\t${src}/vmdata\ton\tyes\n`, stderr: '', exitCode: 0 }),
      })
      try {
        const err = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {}).then(() => null, (e: Error) => e)
        assert.ok(err, 'the run must fail')
        assert.equal(
          err.message,
          `${w.source} is read live and this task syncs, but the ZFS mount facts could not be read (zfs list answered a row that does not parse: ${JSON.stringify(row(w.source))}), `
          + `so ANAS cannot tell whether a mount configured below ${w.source} is missing. `
          + `rclone would delete the destination's copy of a missing one, so ANAS refused the run before starting rclone. `
          + `Run the task again once that read works, or switch the task to copy mode, which deletes nothing.`,
        )
        assert.deepEqual(rcloneCalls(w), [])
      }
      finally {
        await w.cleanup()
      }
    })
  }

  it('legacy and none mountpoints are real rows: the facts stay readable', () => {
    const zfs = 'tank\t/tank\ton\tyes\ntank/legacy\tlegacy\ton\tno\ntank/none\tnone\toff\tno\ntank/a\t/tank/a\ton\tyes\n'
    const facts = buildSourceGuardFacts(FSTAB_STOCK, table([...ROOT_ROWS, { target: '/tank', source: 'tank', fstype: 'zfs' }, { target: '/tank/a', source: 'tank/a', fstype: 'zfs' }]), zfs)
    assert.equal(facts.zfsFactsUnavailable, false)
    assert.deepEqual(facts.configured.filter(c => c.origin === 'zfs').map(c => c.source), ['tank', 'tank/a'])
    assert.deepEqual(unmountedMountsBelow('/tank', facts), { code: 'all-there' })
  })

  it('the other consumers see a partial answer as the failed read they already handle (the containing-mount question)', () => {
    const live = table([...ROOT_ROWS, { target: '/tank', source: 'tank', fstype: 'zfs' }])
    const partial = buildSourceGuardFacts(FSTAB_STOCK, live, 'tank\t/tank\ton\tyes\ntank/x\t/tank/x\ton\n')
    const failed = buildSourceGuardFacts(FSTAB_STOCK, live, null)
    assert.equal(partial.zfsFactsUnavailable, true)
    assert.deepEqual(unmountedMountFor('/tank/x', partial), unmountedMountFor('/tank/x', failed))
  })
})

describe('cr5.cs fold 1: a node without the zfs command has no datasets', () => {
  const enoent = (): Error => Object.assign(new Error('spawn /usr/sbin/zfs ENOENT'), { code: 'ENOENT' })

  it('zfs absent (ENOENT), every configured mount there: the sync runs as before (hy4 probe 3 R3-1)', async () => {
    const w = await scenarioA({ diskMounted: true, zfs: enoent() })
    try {
      const result = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {})
      assert.equal(result.status, 'success')
      assert.deepEqual(rcloneCalls(w), [pinnedArgv(w, 'sync')])
    }
    finally {
      await w.cleanup()
    }
  })

  it('zfs absent, the fstab disk not mounted: still refused for the disk', async () => {
    const w = await scenarioA({ zfs: enoent() })
    try {
      await assert.rejects(runCloudSync(w.mock, runDeps(w, 'sync'), () => {}), /disk2 is configured in \/etc\/fstab but not mounted\./)
      assert.deepEqual(rcloneCalls(w), [])
    }
    finally {
      await w.cleanup()
    }
  })

  it('any other spawn failure (EACCES) is a failed read: refused, named', async () => {
    const eacces = Object.assign(new Error('spawn /usr/sbin/zfs EACCES'), { code: 'EACCES' })
    const w = await scenarioA({ diskMounted: true, zfs: eacces })
    try {
      await assert.rejects(runCloudSync(w.mock, runDeps(w, 'sync'), () => {}), /the ZFS mount facts could not be read \(zfs list could not run: spawn \/usr\/sbin\/zfs EACCES\)/)
      assert.deepEqual(rcloneCalls(w), [])
    }
    finally {
      await w.cleanup()
    }
  })

  it('zfs absent while the mount table shows ZFS mounted is not "no ZFS": refused, named', async () => {
    const w = await scenarioB({ photos: 'mounted', zfs: () => enoent() })
    try {
      await assert.rejects(runCloudSync(w.mock, runDeps(w, 'sync'), () => {}), /the ZFS mount facts could not be read \(\/usr\/sbin\/zfs is missing while the mount table shows ZFS filesystems mounted\)/)
      assert.deepEqual(rcloneCalls(w), [])
    }
    finally {
      await w.cleanup()
    }
  })

  it('the containing-mount question answers as it did before the fold, with and without a live ZFS mount', () => {
    for (const rows of [[...ROOT_ROWS], [...ROOT_ROWS, { target: '/tank', source: 'tank', fstype: 'zfs' }]]) {
      const before = buildSourceGuardFacts(FSTAB_ANAS, table(rows), null)
      const absent = buildSourceGuardFacts(FSTAB_ANAS, table(rows), { code: 'absent' })
      for (const path of ['/tank/x', '/mnt/anas-cifs/x', '/srv'])
        assert.deepEqual(unmountedMountFor(path, absent), unmountedMountFor(path, before), `${path} over ${rows.length} rows`)
    }
  })
})

describe('cr5.cs fold 1: a different filesystem at the mountpoint', () => {
  it('the sentence says rclone reads that filesystem, and to unmount it first (deepseek finding 5)', async () => {
    const w = await scenarioA({ diskMounted: { target: '', source: 'tmpfs', fstype: 'tmpfs' } })
    try {
      const err = await runCloudSync(w.mock, runDeps(w, 'sync'), () => {}).then(() => null, (e: Error) => e)
      assert.ok(err, 'the run must fail')
      assert.equal(
        err.message,
        `${w.source} is read live and this task syncs, but ${w.source}/disk2 is configured in /etc/fstab but has tmpfs (tmpfs) mounted instead. `
        + `rclone would read the filesystem mounted there instead and delete at the destination each file of the copy that it does not hold, so ANAS refused the run before starting rclone. `
        + `Unmount what is mounted at ${w.source}/disk2 and mount the configured filesystem there (or correct the configuration to name what is mounted) and run the task again, or switch the task to copy mode, which deletes nothing.`,
      )
      assert.deepEqual(rcloneCalls(w), [])
    }
    finally {
      await w.cleanup()
    }
  })

  it('one missing and one replaced: each gets its own remedy in one sentence', () => {
    const fstab = `${FSTAB_STOCK}/dev/sdb1 /srv/m/a ext4 defaults,nofail 0 2\n/dev/sdc1 /srv/m/b ext4 defaults,nofail 0 2\n`
    const facts = buildSourceGuardFacts(fstab, table([...ROOT_ROWS, { target: '/srv/m/b', source: 'tmpfs', fstype: 'tmpfs' }]), '')
    assert.equal(
      liveSyncRefusal('/srv/m', unmountedMountsBelow('/srv/m', facts)),
      '/srv/m is read live and this task syncs, but /srv/m/a is configured in /etc/fstab but not mounted; /srv/m/b is configured in /etc/fstab but has tmpfs (tmpfs) mounted instead. '
      + 'rclone would read each of those directories as it is now, empty or holding another filesystem, and delete at the destination each file of the copies that it does not find there, so ANAS refused the run before starting rclone. '
      + 'Unmount what is mounted at /srv/m/b and mount the configured filesystem there (or correct the configuration to name what is mounted); mount /srv/m/a; then run the task again, or switch the task to copy mode, which deletes nothing.',
    )
  })
})
