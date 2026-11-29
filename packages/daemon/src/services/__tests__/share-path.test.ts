import type { StatusSummary } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import type { CommandExecutor, ExecOptions, ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CommandTimeoutError, runInLane } from '../../executor/deadline.js'
import { MockExecutor as Mock } from '../../executor/mock.js'
import { mockFixtures } from '../../fixtures/loader.js'
import { sharePathWarnings } from '../../routes/dashboard.js'
import { createServer } from '../../server.js'
import {
  accessNotCheckedSentence,
  accessNotMountedSentence,
  checkSharePaths,
  probeSharePath,
  probeSharePaths,
  sharePathFields,
  sharePathProbeArgs,
  storageRefusalState,
} from '../share-path.js'

/**
 * cr.35 (WAVE3-DESIGN §6.1 gap 1): a share's path is checked by a child
 * process under `timeout`, through the executor — never by a `statSync` on
 * the daemon's event loop, which a dead hard NFS mount blocks in the kernel
 * (and every request on the node with it). Every stat answer below is a case
 * of the captured `timeout 2 stat -f` matrix (fixtures/mounts/stat-f-exit-codes.txt).
 */

const __dirname = dirname(fileURLToPath(import.meta.url))
const TIMEOUT = '/usr/bin/timeout'

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

/** An executor that answers one result and records the options it was given. */
function recording(result: ExecResult | Error): { exec: CommandExecutor, seen: Array<{ command: string, args: string[], opts?: ExecOptions }> } {
  const seen: Array<{ command: string, args: string[], opts?: ExecOptions }> = []
  const exec = {
    exec: async (command: string, args: string[], opts?: ExecOptions) => {
      seen.push({ command, args, opts })
      if (result instanceof Error)
        throw result
      return result
    },
  } as unknown as CommandExecutor
  return { exec, seen }
}

describe('cr.35 probeSharePath: four outcomes, none of them a guess', () => {
  it('runs `timeout -k 1 2 stat -f -c %t -- <path>` under the C locale', async () => {
    const { exec, seen } = recording(mockFixtures.statF('ext4 root (healthy local)'))
    assert.deepEqual(await probeSharePath(exec, '/tank/media'), { state: 'exists' })
    assert.deepEqual(seen, [{
      command: TIMEOUT,
      args: ['-k', '1', '2', '/usr/bin/stat', '-f', '-c', '%t', '--', '/tank/media'],
      opts: { env: { LC_ALL: 'C' } },
    }])
  })

  it('a missing path (exit 1, "No such file or directory") is `missing`', async () => {
    const { exec } = recording(mockFixtures.statF('nonexistent path'))
    assert.deepEqual(await probeSharePath(exec, '/gone'), { state: 'missing' })
  })

  it('a dead hard NFS mount (timeout\'s 124 after 2 s) is `not-answering`, never `missing`', async () => {
    const { exec } = recording(mockFixtures.statF('nfs-server STOPPED; hard mount -> stat hangs -> timeout kills it'))
    const probe = await probeSharePath(exec, '/mnt/anas-nfs')
    assert.equal(probe.state, 'not-answering')
    assert.match(probe.detail ?? '', /did not return within 2 s/)
  })

  it('a stat stuck past `timeout` itself (the executor gave up on it) is `not-answering` too', async () => {
    const stuck = new CommandTimeoutError(TIMEOUT, sharePathProbeArgs('/mnt/x'), 'request', 8_000, true)
    const { exec } = recording(stuck)
    const probe = await probeSharePath(exec, '/mnt/x')
    assert.equal(probe.state, 'not-answering')
    assert.match(probe.detail ?? '', /stuck in the kernel after 8 s/)
  })

  it('ESTALE (exit 1, another error) is `unreadable` with stat\'s own words — not missing, not fine', async () => {
    const { exec } = recording(mockFixtures.statF('ESTALE: held CWD in a subdir whose server-side inode was removed'))
    assert.deepEqual(await probeSharePath(exec, '/mnt/anas-nfs/x'), {
      state: 'unreadable',
      detail: 'stat: cannot read file system information for \'.\': Stale file handle',
    })
  })

  it('a stat that could not start is `unreadable`, and the probe never throws', async () => {
    const { exec } = recording(Object.assign(new Error('spawn /usr/bin/timeout ENOENT'), { code: 'ENOENT' }))
    assert.deepEqual(await probeSharePath(exec, '/x'), { state: 'unreadable', detail: 'spawn /usr/bin/timeout ENOENT' })
  })

  it('the wire fields: pathExists only where it is a fact', () => {
    assert.deepEqual(sharePathFields({ state: 'exists' }), { pathState: 'exists', pathExists: true })
    assert.deepEqual(sharePathFields({ state: 'missing' }), { pathState: 'missing', pathExists: false })
    assert.deepEqual(sharePathFields({ state: 'not-answering', detail: 'x' }), { pathState: 'not-answering' })
    assert.deepEqual(sharePathFields({ state: 'unreadable', detail: 'x' }), { pathState: 'unreadable' })
  })

  it('many paths: each checked once, in parallel, under the request lane\'s wrapper budget', async () => {
    const mock = new Mock().addFixture({ command: TIMEOUT, result: mockFixtures.statF('ext4 root (healthy local)') })
    const out = await runInLane({ lane: 'request' }, () => probeSharePaths(mock, ['/a', '/b', '/a']))
    assert.deepEqual([...out.keys()], ['/a', '/b'])
    assert.equal(mock.calls.length, 2)
    // `timeout -k 1 2` → the executor's deadline is the wrapper's 3 s + 5 s.
    assert.deepEqual(mock.deadlines.map(d => [d.budgetMs, d.source]), [[8_000, 'wrapper'], [8_000, 'wrapper']])
  })

  it('no share route stats a path on the event loop any more', () => {
    for (const rel of ['routes/shares-smb.ts', 'routes/shares-nfs.ts', 'routes/dashboard.ts']) {
      const text = readFileSync(join(__dirname, '..', '..', rel), 'utf-8')
      assert.doesNotMatch(text, /\bstatSync\b|\blstatSync\b/, rel)
    }
  })
})

describe('cr.35 how the callers present a path that does not answer', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string | undefined

  afterEach(async () => {
    await server?.close()
    server = undefined
    if (dir)
      rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('the dashboard: a `share` warning card that says the path is not answering (a hung mount), one that says missing for a stale share', async () => {
    dir = mkdtempSync(join(tmpdir(), 'anas-sharepath-'))
    const smbConfPath = join(dir, 'smb.conf')
    writeFileSync(smbConfPath, ['[global]', '\tworkgroup = WORKGROUP', '', '[media]', '\tpath = /mnt/anas-nfs/media', '', '[old]', '\tpath = /tank/old', ''].join('\n'))
    server = createServer({ mock: true, logger: false, smbConfPath })
    await server.ready()
    const mock = (server as unknown as { executor: MockExecutor }).executor
    mock.prependFixture({ command: TIMEOUT, args: sharePathProbeArgs('/mnt/anas-nfs/media'), result: mockFixtures.statF('nfs-server STOPPED; hard mount -> stat hangs -> timeout kills it') })
    mock.prependFixture({ command: TIMEOUT, args: sharePathProbeArgs('/tank/old'), result: mockFixtures.statF('nonexistent path') })
    const res = await server.inject({ method: 'GET', url: '/v1/status', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200)
    const summary = (res.json() as { data: StatusSummary }).data
    const cards = summary.warnings.filter(w => w.category === 'share')
    assert.deepEqual(cards.map(c => c.ref).sort(), ['media', 'old'])
    assert.match(cards.find(c => c.ref === 'media')!.message, /^SMB share 'media': the path \/mnt\/anas-nfs\/media is not answering \(the stat did not return within 2 s\)/)
    assert.equal(cards.find(c => c.ref === 'old')!.message, 'SMB share \'old\' points to a missing path /tank/old')
    // The share count is unaffected by the checks.
    assert.equal(summary.shares.smbCount, 2)
  })

  it('the card wording per outcome (NFS exports name the path)', () => {
    assert.deepEqual(sharePathWarnings('nfs', '/srv/a', '/srv/a', { state: 'exists' }), [])
    assert.equal(sharePathWarnings('nfs', '/srv/a', '/srv/a', { state: 'missing' })[0].message, 'NFS export path /srv/a no longer exists')
    assert.match(sharePathWarnings('nfs', '/srv/a', '/srv/a', { state: 'unreadable', detail: 'stat: … Stale file handle' })[0].message, /^NFS export \/srv\/a: the path \/srv\/a could not be checked \(stat: … Stale file handle\)$/)
  })

  it('the card wording for a path whose storage is not mounted (cr5.sp)', () => {
    const mount = { mountpoint: '/tank/media', source: 'tank/media', fstype: 'zfs', origin: 'zfs' as const, canmount: 'on' }
    const detail = '/tank/media is the mountpoint of ZFS dataset tank/media but not mounted. Clients are served what is at the path now, not this storage, and anything written through the share lands there instead. The share is right again once its storage is mounted there.'
    assert.deepEqual(sharePathWarnings('smb', 'media', '/tank/media', { state: 'not-mounted', mount, detail }), [{
      level: 'warning',
      category: 'share',
      message: `SMB share 'media': ${detail}`,
      ref: 'media',
    }])
    assert.equal(sharePathWarnings('nfs', '/tank/media', '/tank/media', { state: 'not-mounted', mount, detail })[0].message, `NFS export /tank/media: ${detail}`)
    // The whole facts read failed: the section states it once (incomplete), no per-share card.
    assert.deepEqual(sharePathWarnings('smb', 'media', '/tank/media', { state: 'unreadable', cause: 'mount-facts', detail: '/etc/fstab could not be read (EACCES), so whether this path is on its storage is not known.' }), [])
    // The ZFS facts could not prove ONE path: the section states it once
    // (mountFactsUnreadable), so it cards no per-share warning either.
    const unproved = { mountpoint: '/tank', source: 'tank', fstype: 'zfs', origin: 'zfs' as const, zfsFactsUnavailable: true }
    assert.deepEqual(sharePathWarnings('smb', 'media', '/tank/media', { state: 'unreadable', cause: 'mount-facts', mount: unproved, detail: 'not provable' }), [])
  })
})

// ---------------------------------------------------------------------------
// cr5.sp: the share readers' check. The fact worlds are the mock executor
// shape source-guard.test.ts reads its facts from (`findmnt --json`, `zfs
// list`, `realpath` through `timeout`) — never hand-typed command output.
// ---------------------------------------------------------------------------

const FINDMNT_ARGS = ['--json']
const ZFS_ARGS = ['list', '-H', '-p', '-t', 'filesystem', '-o', 'name,mountpoint,canmount,mounted']
const DEFAULT_MOUNTED: Record<string, { source: string, fstype: string }> = { '/': { source: '/dev/sda1', fstype: 'ext4' } }

/** The live table as `findmnt --json` reports it, built from a target → row map. */
function findmntJson(targets: Record<string, { source: string, fstype: string }>): string {
  return JSON.stringify({
    filesystems: Object.entries(targets).map(([target, live]) => ({ target, ...live, options: 'rw' })),
  })
}

/** A mock executor for one fact world: every path answers a healthy stat unless `stats` says otherwise. */
function mountWorld(opts: {
  mounted?: Record<string, { source: string, fstype: string }>
  /** `zfs list` output; null = the read FAILED (not "no datasets"). */
  zfs?: string | null
  stats?: Record<string, ExecResult>
}): MockExecutor {
  const mock = new Mock()
  mock.addFixture({ command: TIMEOUT, argsMatch: args => args.includes('/usr/bin/stat'), result: mockFixtures.statF('ext4 root (healthy local)') })
  for (const [path, result] of Object.entries(opts.stats ?? {}))
    mock.prependFixture({ command: TIMEOUT, args: sharePathProbeArgs(path), result })
  mock.addFixture({ command: '/usr/bin/findmnt', args: FINDMNT_ARGS, result: { stdout: findmntJson(opts.mounted ?? DEFAULT_MOUNTED), stderr: '', exitCode: 0 } })
  const zfs = opts.zfs === undefined ? '' : opts.zfs
  mock.addFixture({
    command: '/usr/sbin/zfs',
    args: ZFS_ARGS,
    result: zfs === null ? { stdout: '', stderr: 'internal error: Input/output error', exitCode: 1 } : { stdout: zfs, stderr: '', exitCode: 0 },
  })
  return mock
}

function callsFor(mock: MockExecutor, predicate: (word: string) => boolean): number {
  return mock.calls.filter(c => predicate(c.command) || c.args.some(predicate)).length
}

describe('cr5.sp checkSharePaths: a path whose storage is not mounted says so', () => {
  let dir: string | undefined
  afterEach(() => {
    if (dir)
      rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })
  function fstabFile(text: string): string {
    dir = mkdtempSync(join(tmpdir(), 'anas-sharepath-'))
    const p = join(dir, 'fstab')
    writeFileSync(p, text, 'utf8')
    return p
  }
  const ROOT_LINE = 'UUID=deadbeef  /  ext4  errors=remount-ro  0  1'

  it('a ZFS dataset not mounted, the path AT the mountpoint: not-mounted, sentence word for word', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { '/': { source: '/dev/sda1', fstype: 'ext4' }, '/tank': { source: 'tank', fstype: 'zfs' } },
      zfs: 'tank\t/tank\ton\tyes\ntank/media\t/tank/media\ton\tno\n',
    })
    const { probes, mountFactsUnreadable } = await checkSharePaths(mock, fstabPath, ['/tank/media'])
    const probe = probes.get('/tank/media')!
    assert.equal(probe.state, 'not-mounted')
    assert.equal(probe.mount?.source, 'tank/media')
    assert.equal(probe.detail, '/tank/media is the mountpoint of ZFS dataset tank/media but not mounted. Clients are served what is at the path now, not this storage, and anything written through the share lands there instead. The share is right again once its storage is mounted there.')
    assert.equal(mountFactsUnreadable, null)
    // The wire fields: the sentence, and no pathExists — the directory IS there.
    assert.deepEqual(sharePathFields(probe), { pathState: 'not-mounted', pathDetail: probe.detail })
  })

  it('a ZFS dataset not mounted, the path BELOW it', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { '/': { source: '/dev/sda1', fstype: 'ext4' }, '/tank': { source: 'tank', fstype: 'zfs' } },
      zfs: 'tank\t/tank\ton\tyes\ntank/media\t/tank/media\ton\tno\n',
    })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/tank/media/films'])
    const probe = probes.get('/tank/media/films')!
    assert.equal(probe.state, 'not-mounted')
    assert.equal(probe.mount?.mountpoint, '/tank/media')
    assert.equal(probe.detail, '/tank/media/films is under /tank/media, which is the mountpoint of ZFS dataset tank/media but not mounted. Clients are served what is at the path now, not this storage, and anything written through the share lands there instead. The share is right again once its storage is mounted there.')
  })

  it('an fstab line not mounted: not-mounted, sentence word for word', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\nserver:/export  /mnt/nas  nfs4  nofail  0  0\n`)
    const mock = mountWorld({ mounted: DEFAULT_MOUNTED })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/mnt/nas/films'])
    const probe = probes.get('/mnt/nas/films')!
    assert.equal(probe.state, 'not-mounted')
    assert.equal(probe.mount?.mountpoint, '/mnt/nas')
    assert.equal(probe.detail, '/mnt/nas/films is under /mnt/nas, which is configured in /etc/fstab but not mounted. Clients are served what is at the path now, not this storage, and anything written through the share lands there instead. The share is right again once its storage is mounted there.')
  })

  it('something other than the configured mount is there: not-mounted, naming what is mounted instead', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n//nas/pictures  /mnt/pictures  cifs  nofail  0  0\n`)
    const mock = mountWorld({ mounted: { ...DEFAULT_MOUNTED, '/mnt/pictures': { source: '/dev/sdb1', fstype: 'ext4' } } })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/mnt/pictures'])
    const probe = probes.get('/mnt/pictures')!
    assert.equal(probe.state, 'not-mounted')
    assert.match(probe.detail ?? '', /^\/mnt\/pictures is configured in \/etc\/fstab but has \/dev\/sdb1 \(ext4\) mounted instead\./)
  })

  it('a dataset with canmount=off is a deliberate container: the share path is exists, at and below it', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { ...DEFAULT_MOUNTED, '/tank': { source: 'tank', fstype: 'zfs' }, '/tank/off/child': { source: 'tank/off/child', fstype: 'zfs' } },
      zfs: 'tank\t/tank\ton\tyes\ntank/off\t/tank/off\toff\tno\ntank/off/child\t/tank/off/child\ton\tyes\n',
    })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/tank/off', '/tank/off/storage'])
    assert.deepEqual(probes.get('/tank/off'), { state: 'exists' })
    assert.deepEqual(probes.get('/tank/off/storage'), { state: 'exists' })
    // while a dataset whose canmount is on and is unmounted is still refused.
    const unmounted = mountWorld({
      mounted: { ...DEFAULT_MOUNTED, '/tank': { source: 'tank', fstype: 'zfs' } },
      zfs: 'tank\t/tank\ton\tyes\ntank/media\t/tank/media\ton\tno\n',
    })
    const refused = await checkSharePaths(unmounted, fstabPath, ['/tank/media'])
    assert.equal(refused.probes.get('/tank/media')!.state, 'not-mounted')
  })

  it('a LOCKED pool: the container and a plain directory under it are not-mounted, naming the pool root (C4c)', async () => {
    // The directory under a canmount=off container physically lives on the
    // pool root, which is itself unmounted here: reading `exists` would serve
    // the root filesystem.
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      zfs: 'tank\t/tank\ton\tno\ntank/shares\t/tank/shares\toff\tno\ntank/shares/alice\t/tank/shares/alice\ton\tno\n',
    })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/tank/shares', '/tank/shares/top-level-dir', '/tank/shares/alice'])
    for (const p of ['/tank/shares', '/tank/shares/top-level-dir']) {
      const probe = probes.get(p)!
      assert.equal(probe.state, 'not-mounted', p)
      assert.equal(probe.mount?.source, 'tank', p)
    }
    assert.equal(probes.get('/tank/shares/alice')!.state, 'not-mounted')
    assert.equal(probes.get('/tank/shares/alice')!.mount?.source, 'tank/shares/alice')
  })

  it('a container on an unmounted fstab disk: not-mounted, naming the fstab line (C4d)', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\nUUID=3333  /srv/data  ext4  defaults,nofail  0  2\n`)
    const mock = mountWorld({ zfs: 'tank/shares\t/srv/data/shares\toff\tno\n' })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/srv/data/shares'])
    const probe = probes.get('/srv/data/shares')!
    assert.equal(probe.state, 'not-mounted')
    assert.equal(probe.mount?.mountpoint, '/srv/data')
    assert.equal(probe.mount?.source, 'UUID=3333')
    assert.match(probe.detail ?? '', /^\/srv\/data\/shares is under \/srv\/data, which is configured in \/etc\/fstab but not mounted\./)
  })

  it('an ext4 disk mounted by hand at the container\'s mountpoint: the path is on the disk, exists (C1)', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { ...DEFAULT_MOUNTED, '/tank': { source: 'tank', fstype: 'zfs' }, '/tank/shares': { source: '/dev/sdc1', fstype: 'ext4' } },
      zfs: 'tank\t/tank\ton\tyes\ntank/shares\t/tank/shares\toff\tno\n',
    })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/tank/shares', '/tank/shares/x'])
    assert.deepEqual(probes.get('/tank/shares'), { state: 'exists' })
    assert.deepEqual(probes.get('/tank/shares/x'), { state: 'exists' })
  })

  it('a child dataset unmounted below the container: not-mounted, naming the child (C4)', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { ...DEFAULT_MOUNTED, '/tank': { source: 'tank', fstype: 'zfs' } },
      zfs: 'tank\t/tank\ton\tyes\ntank/shares\t/tank/shares\toff\tno\ntank/shares/bob\t/tank/shares/bob\ton\tno\n',
    })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/tank/shares/bob/docs'])
    const probe = probes.get('/tank/shares/bob/docs')!
    assert.equal(probe.state, 'not-mounted')
    assert.equal(probe.mount?.source, 'tank/shares/bob')
  })

  it('a share under a mounted ntfs-3g line is exists (the kernel reports fuseblk)', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\nUUID=A1B2C3D4  /mnt/usb  ntfs-3g  defaults,nofail  0  0\n`)
    // Captured shape: an ntfs-3g mount reports `fuseblk`, not the fstab type
    // (fixtures/mounts/findmnt-fuseblk-ntfs3g.json).
    const mock = mountWorld({ mounted: { ...DEFAULT_MOUNTED, '/mnt/usb': { source: '/dev/sdd1', fstype: 'fuseblk' } } })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/mnt/usb/photos'])
    assert.deepEqual(probes.get('/mnt/usb/photos'), { state: 'exists' })
  })

  it('a plain directory on no configured mount is exists', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({})
    const { probes } = await checkSharePaths(mock, fstabPath, ['/srv/plain'])
    assert.deepEqual(probes.get('/srv/plain'), { state: 'exists' })
    assert.deepEqual(sharePathFields({ state: 'exists' }), { pathState: 'exists', pathExists: true })
  })

  it('a path under a MOUNTED dataset is exists', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { ...DEFAULT_MOUNTED, '/tank': { source: 'tank', fstype: 'zfs' } },
      zfs: 'tank\t/tank\ton\tyes\n',
    })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/tank/media/x'])
    assert.deepEqual(probes.get('/tank/media/x'), { state: 'exists' })
  })

  it('a not-answering path never reads the mount facts', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      stats: {
        '/mnt/hung': mockFixtures.statF('nfs-server STOPPED; hard mount -> stat hangs -> timeout kills it'),
      },
    })
    const { probes, mountFactsUnreadable } = await checkSharePaths(mock, fstabPath, ['/mnt/hung'])
    assert.equal(probes.get('/mnt/hung')!.state, 'not-answering')
    assert.equal(mountFactsUnreadable, null)
    assert.equal(callsFor(mock, a => a === '/usr/bin/findmnt'), 0, 'no findmnt')
    assert.equal(callsFor(mock, a => a === '/usr/sbin/zfs'), 0, 'no zfs list')
    assert.equal(callsFor(mock, a => a === '/usr/bin/realpath'), 0, 'no realpath')
  })

  // cr5.spg fold 1 (D1): the common shape of an unmounted network mount is a
  // share BELOW the mountpoint, so the share directory is absent underneath and
  // the stat says `missing`. That state is judged against the mount facts too
  // (as written, no realpath) — a dead mount must read `not-mounted`, never
  // "missing" / "owns nothing".
  it('a share BELOW an unmounted fstab mount, the subdir absent underneath: not-mounted (D1)', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\nserver:/export  /mnt/nas  nfs4  nofail  0  0\n`)
    const mock = mountWorld({ stats: { '/mnt/nas/films': mockFixtures.statF('nonexistent path') } })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/mnt/nas/films'])
    const probe = probes.get('/mnt/nas/films')!
    assert.equal(probe.state, 'not-mounted')
    assert.equal(probe.mount?.mountpoint, '/mnt/nas')
    // Second review (N1): nothing is served from an absent path, so the
    // sentence must not say clients are served what is there.
    assert.equal(probe.absent, true)
    assert.equal(probe.detail, '/mnt/nas/films is under /mnt/nas, which is configured in /etc/fstab but not mounted. Nothing is at the path now, so clients cannot use the share. The share is right again once its storage is mounted there.')
    assert.deepEqual(sharePathFields(probe), { pathState: 'not-mounted', pathExists: false, pathDetail: probe.detail })
  })

  it('a share BELOW an unmounted ZFS dataset, the subdir absent underneath: not-mounted (D1)', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { '/': { source: '/dev/sda1', fstype: 'ext4' }, '/mnttest': { source: 'mnttest', fstype: 'zfs' } },
      zfs: 'mnttest\t/mnttest\ton\tyes\nmnttest/media\t/mnttest/media\ton\tno\n',
      stats: { '/mnttest/media/films': mockFixtures.statF('nonexistent path') },
    })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/mnttest/media/films'])
    const probe = probes.get('/mnttest/media/films')!
    assert.equal(probe.state, 'not-mounted')
    assert.equal(probe.mount?.source, 'mnttest/media')
  })

  it('a missing path on no configured mount stays missing', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({ stats: { '/gone': mockFixtures.statF('nonexistent path') } })
    const { probes, mountFactsUnreadable } = await checkSharePaths(mock, fstabPath, ['/gone'])
    assert.deepEqual(probes.get('/gone'), { state: 'missing' })
    assert.equal(mountFactsUnreadable, null)
  })

  it('a missing path with an unreadable /etc/fstab: unreadable with the mount-facts cause', async () => {
    fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({ stats: { '/gone': mockFixtures.statF('nonexistent path') } })
    // A DIRECTORY cannot be read as a file: EISDIR, an unreadable fstab.
    const { probes, mountFactsUnreadable } = await checkSharePaths(mock, dir!, ['/gone'])
    const probe = probes.get('/gone')!
    assert.equal(probe.state, 'unreadable')
    assert.equal(probe.cause, 'mount-facts')
    assert.equal(probe.detail, '/etc/fstab could not be read (EISDIR), so whether this path is on its storage is not known.')
    assert.equal(mountFactsUnreadable, '/etc/fstab could not be read (EISDIR)')
  })

  it('a missing path spawns no realpath child', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({ stats: { '/gone': mockFixtures.statF('nonexistent path') } })
    await checkSharePaths(mock, fstabPath, ['/gone'])
    // The facts ARE read for a missing path (findmnt / zfs list), but ENOENT is
    // an answer, so no realpath runs for it.
    assert.equal(callsFor(mock, a => a === '/usr/bin/findmnt'), 1)
    assert.equal(callsFor(mock, a => a === '/usr/bin/realpath'), 0, 'a missing path is judged as written')
  })

  it('an unreadable /etc/fstab: unreadable with the mount-facts cause, the S-unknown sentence, and the section reason set', async () => {
    fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({})
    // A DIRECTORY cannot be read as a file: EISDIR, an unreadable fstab.
    const { probes, mountFactsUnreadable } = await checkSharePaths(mock, dir!, ['/srv/plain'])
    const probe = probes.get('/srv/plain')!
    assert.equal(probe.state, 'unreadable')
    assert.equal(probe.cause, 'mount-facts')
    assert.equal(probe.detail, '/etc/fstab could not be read (EISDIR), so whether this path is on its storage is not known.')
    assert.equal(mountFactsUnreadable, '/etc/fstab could not be read (EISDIR)')
    assert.deepEqual(sharePathFields(probe), { pathState: 'unreadable', pathDetail: probe.detail })
  })

  it('a failed `zfs list` with the path below a live ZFS mount: unreadable, the S-unproved sentence, and the section reason named once (C-a)', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { ...DEFAULT_MOUNTED, '/tank': { source: 'tank', fstype: 'zfs' } },
      zfs: null,
    })
    const { probes, mountFactsUnreadable } = await checkSharePaths(mock, fstabPath, ['/tank/media'])
    const probe = probes.get('/tank/media')!
    assert.equal(probe.state, 'unreadable')
    assert.equal(probe.cause, 'mount-facts')
    assert.equal(probe.detail, '/tank/media is under /tank, which is a ZFS dataset whose mount facts could not be read (zfs list failed), so the path cannot be proved to be mounted.')
    assert.equal(mountFactsUnreadable, 'the ZFS mount facts could not be read (zfs list failed)', 'a path could not be proved, so the section states why once')
  })

  it('a failed `zfs list` with every path ON (or off) ZFS: no section reason, the paths are judged', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { ...DEFAULT_MOUNTED, '/tank': { source: 'tank', fstype: 'zfs' } },
      zfs: null,
    })
    const { probes, mountFactsUnreadable } = await checkSharePaths(mock, fstabPath, ['/tank', '/srv/plain'])
    assert.deepEqual(probes.get('/tank'), { state: 'exists' })
    assert.deepEqual(probes.get('/srv/plain'), { state: 'exists' })
    assert.equal(mountFactsUnreadable, null, 'nothing needed the ZFS facts')
  })

  it('two shares on one path cost one stat and one fact read', async () => {
    const fstabPath = fstabFile(`${ROOT_LINE}\n`)
    const mock = mountWorld({
      mounted: { ...DEFAULT_MOUNTED, '/tank': { source: 'tank', fstype: 'zfs' } },
      zfs: 'tank\t/tank\ton\tyes\ntank/media\t/tank/media\ton\tno\n',
    })
    const { probes } = await checkSharePaths(mock, fstabPath, ['/tank/media', '/tank/media'])
    assert.equal(probes.size, 1)
    assert.equal(probes.get('/tank/media')!.state, 'not-mounted')
    assert.equal(callsFor(mock, a => a === '/usr/bin/stat'), 1)
    assert.equal(callsFor(mock, a => a === '/usr/bin/findmnt'), 1)
  })
})

// ---------------------------------------------------------------------------
// cr5.spg: the sentences the two doors refuse with, and the ONE state they
// branch on. The mount objects are the ones checkSharePaths hands out in the
// worlds above (a dataset not mounted with the path AT the mountpoint, an
// fstab line with the path BELOW it), so each pin is the word the operator
// reads at the door.
// ---------------------------------------------------------------------------

/** A ZFS dataset not mounted, the path AT its mountpoint (the world of the first cr5.sp case). */
const ZFS_UNMOUNTED = { mountpoint: '/tank/media', source: 'tank/media', fstype: 'zfs', origin: 'zfs' as const, canmount: 'on' }
/** An fstab line not mounted, the path BELOW its mountpoint. */
const FSTAB_UNMOUNTED = { mountpoint: '/mnt/nas', source: 'server:/export', fstype: 'nfs4' }
/** The ONE reason checkSharePaths reports when the guard's fstab read fails. */
const REASON = '/etc/fstab could not be read (EACCES)'

describe('cr5.spg the two doors\' refusals for a path whose storage is away or unchecked', () => {
  it('permissions door, a dataset not mounted at the path: the sentence word for word', () => {
    assert.equal(
      accessNotMountedSentence('/tank/media', ZFS_UNMOUNTED),
      '/tank/media is the mountpoint of ZFS dataset tank/media but not mounted - what is at the path now is not this share\'s storage, so its permissions were not read or changed. Mount it, then try again.',
    )
  })

  it('permissions door, an fstab mount below the path: the same sentence, the mount named below', () => {
    assert.equal(
      accessNotMountedSentence('/mnt/nas/films', FSTAB_UNMOUNTED),
      '/mnt/nas/films is under /mnt/nas, which is configured in /etc/fstab but not mounted - what is at the path now is not this share\'s storage, so its permissions were not read or changed. Mount it, then try again.',
    )
  })

  it('permissions door, whether the path is on its storage could not be checked: the sentence word for word', () => {
    assert.equal(
      accessNotCheckedSentence('/tank/media', REASON),
      'Whether \'/tank/media\' is on its storage could not be checked (/etc/fstab could not be read (EACCES)) - its permissions were not read or changed. Try again once that can be read.',
    )
  })

  it('storageRefusalState: the two states refuse, every other probe answer does not', () => {
    assert.equal(storageRefusalState({ state: 'not-mounted', mount: ZFS_UNMOUNTED }), 'not-mounted')
    assert.equal(storageRefusalState({ state: 'unreadable', cause: 'mount-facts', detail: 'x' }), 'unknown')
    // The stat's own answers are not this question (the doors keep their handling).
    assert.equal(storageRefusalState({ state: 'exists' }), null)
    assert.equal(storageRefusalState({ state: 'missing' }), null)
    assert.equal(storageRefusalState({ state: 'not-answering', detail: 'the stat did not return within 2 s' }), null)
    assert.equal(storageRefusalState({ state: 'unreadable', detail: 'stat: Stale file handle' }), null)
  })
})
