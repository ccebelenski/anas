import type { DatasetAccess, Job, JobAccepted, ShareAccessGrantResult } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import type { ExecResult } from '../../executor/types.js'
import type { WalkRun } from './real-path-echo.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { materializeConfigfsManifest } from '../../fixtures/configfs-manifest.js'
import { mockFixtures } from '../../fixtures/loader.js'
import { zfsListArgs } from '../../parsers/zfs-list.js'
import { createServer as createDevServer } from '../../server.js'
import { createAccessService, PINNED_DIR, sharePrincipals } from '../../services/access.js'
import { sharePathProbeArgs } from '../../services/share-path.js'
import { grantRelevantChange } from '../shares-smb.js'
import { echoRealPaths, pinnedPaths, walkRuns } from './real-path-echo.js'
import { settleJobs } from './settle-jobs.js'

/** cr3.shares H2: the dev server, with `realpath -e` naming each plain test directory as itself. */
const createServer = (...a: Parameters<typeof createDevServer>): ReturnType<typeof createDevServer> => echoRealPaths(createDevServer(...a))

/**
 * access.1 (GitHub #75) — creating or editing an SMB share grants the selected
 * principals access on the share path through the SAME writer the
 * Permissions editor runs. Expected argv are derived by hand from the rule:
 * each `valid users` principal → a named entry at rwx (r-x on a read-only
 * share), guest → Everyone at the same level, owner/group untouched, every
 * existing named entry kept and never lowered, access AND default ACL.
 */

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY_HEADERS, 'content-type': 'application/json' }

const MP = '/testpool/media'

/**
 * cr3.shares, fourth review: a recursive apply is ONE run of the walk helper
 * (anas-acl-walk) — the dev mock answers it and these tests read the job the
 * writer sent (walkRuns()).
 */
function walkJob(): WalkRun['job'] {
  const runs = walkRuns()
  assert.equal(runs.length, 1, `one walk: ${JSON.stringify(runs)}`)
  return runs[0].job
}

/** The dev mock's AHR pool mount (a fresh btrfs directory). */
const AHR_MP = '/mnt/anas-ahr/ahr0'
const ISCSI_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/iscsi')
const ACLTYPE_MEDIA = ['get', '-Hp', '-o', 'value', 'acltype', '--', 'testpool/media']
/** The mountpoint table the path resolver reads (the default mock has none). */
const MOUNTPOINTS = 'testpool\t/testpool\ntestpool/media\t/testpool/media\ntestpool/x\t/testpool/x\ntestpool/x/data\t/testpool/x/data\n'

/**
 * #85: `resolveShareTarget` (the share's home) now asks the SERVING filesystem
 * from `findmnt --json` — the SAME read the recursive walk takes (the dev
 * mock's default tree has nothing at or under /testpool, so a readable table
 * answers "no ZFS" and every testpool path resolves onto NO dataset). Merge
 * ONE agreeing row — the pool's own mount, `/testpool` (the shape of every
 * findmnt entry) — into the default tree: the gate opens for everything below
 * it, and no walk scope changes (a walk rooted under /testpool/media still
 * finds no mount at or under its own root; its longest containing mount is
 * `/testpool`, not a mount of its own, so no `.zfs` prune and no new roots).
 */
const TESTPOOL_ROW = { target: '/testpool', source: 'testpool', fstype: 'zfs', options: 'rw' }

const BASE_CONF = [
  '[global]',
  '\tworkgroup = WORKGROUP',
  '',
].join('\n')

interface Call { command: string, args: string[] }
interface Stub { command: string, args?: string[], result: ExecResult }

function ok(stdout = ''): ExecResult {
  return { stdout, stderr: '', exitCode: 0 }
}

function find(calls: Call[], command: string, pred: (a: string[]) => boolean): string[] | undefined {
  return calls.find(c => c.command === command && pred(c.args))?.args
}

function datasetRow(name: string, type: 'FILESYSTEM' | 'VOLUME'): [string, unknown] {
  return [name, {
    name,
    type,
    pool: 'testpool',
    properties: {
      used: { value: '1M', source: { type: 'NONE', data: '-' } },
      available: { value: '1G', source: { type: 'NONE', data: '-' } },
      referenced: { value: '1M', source: { type: 'NONE', data: '-' } },
      mountpoint: { value: `/${name}`, source: { type: 'DEFAULT', data: '-' } },
      type: { value: type.toLowerCase(), source: { type: 'NONE', data: '-' } },
    },
  }]
}

describe('access.1 — the share-path grant', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string | undefined
  let confPath: string
  const savedStorage = process.env.ANAS_STORAGE_CFG

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    if (dir)
      rmSync(dir, { recursive: true, force: true })
    dir = undefined
    if (savedStorage === undefined)
      delete process.env.ANAS_STORAGE_CFG
    else
      process.env.ANAS_STORAGE_CFG = savedStorage
  })

  /** A mock server over a temp smb.conf, recording every command; stubs answer first. */
  function start(stubs: Stub[] = [], conf = BASE_CONF, storageCfg?: string): { calls: Call[], mock: MockExecutor } {
    dir = mkdtempSync(join(tmpdir(), 'anas-share-grant-'))
    confPath = join(dir, 'smb.conf')
    writeFileSync(confPath, conf, 'utf8')
    if (storageCfg !== undefined) {
      writeFileSync(join(dir, 'storage.cfg'), storageCfg, 'utf8')
      process.env.ANAS_STORAGE_CFG = join(dir, 'storage.cfg')
    }
    else {
      process.env.ANAS_STORAGE_CFG = join(dir, 'absent-storage.cfg')
    }
    server = createServer({ mock: true, logger: false, smbConfPath: confPath })
    const mock = (server as any).executor as MockExecutor
    const calls: Call[] = []
    const orig = mock.exec.bind(mock)
    const all: Stub[] = [...stubs, { command: '/usr/sbin/zfs', args: ['list', '-H', '-o', 'name,mountpoint'], result: ok(MOUNTPOINTS) }]
    mock.exec = async (command: string, args: string[], opts?: Parameters<MockExecutor['exec']>[2]): Promise<ExecResult> => {
      calls.push({ command, args })
      const stub = all.find(s => s.command === command
        && (s.args === undefined || (s.args.length === args.length && s.args.every((a, i) => a === args[i]))))
      if (stub)
        return stub.result
      // The #85 row MERGED into (never replacing) the default mount table —
      // the walk's scope must keep reading the real mock mounts.
      if (command === '/usr/bin/findmnt' && args.length === 1 && args[0] === '--json') {
        const base = await orig(command, args, opts)
        if (base.exitCode !== 0)
          return base
        const table = JSON.parse(base.stdout) as { filesystems?: unknown[] }
        if (!Array.isArray(table.filesystems))
          return base
        return { ...base, stdout: JSON.stringify({ ...table, filesystems: [...table.filesystems, TESTPOOL_ROW] }) }
      }
      return orig(command, args, opts)
    }
    return { calls, mock }
  }

  async function waitForJob(id: string): Promise<Job> {
    for (let i = 0; i < 100; i++) {
      const res = await server!.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY_HEADERS })
      const { job } = res.json() as { job: Job }
      if (job.status === 'completed' || job.status === 'failed')
        return job
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`Job ${id} did not finish`)
  }

  async function create(body: Record<string, unknown>): Promise<Job> {
    const res = await server!.inject({ method: 'POST', url: '/v1/shares/smb', headers: JSON_HEADERS, payload: JSON.stringify(body) })
    assert.equal(res.statusCode, 202, res.body)
    return waitForJob((res.json() as JobAccepted).job.id)
  }

  async function update(name: string, body: Record<string, unknown>): Promise<Job> {
    const res = await server!.inject({ method: 'PUT', url: `/v1/shares/smb/${name}`, headers: JSON_HEADERS, payload: JSON.stringify(body) })
    assert.equal(res.statusCode, 202, res.body)
    return waitForJob((res.json() as JobAccepted).job.id)
  }

  /**
   * Operator ruling 2026-10-11: "apply to existing files" is the editor's
   * recursive apply and answers 409 + X-Anas-Confirm-Code first (asserted
   * here, nothing written yet); the resend with the code runs the job.
   */
  async function confirmedJob(method: 'POST' | 'PUT', url: string, body: Record<string, unknown>): Promise<Job> {
    const before = readFileSync(confPath, 'utf8')
    const first = await server!.inject({ method, url, headers: JSON_HEADERS, payload: JSON.stringify(body) })
    assert.equal(first.statusCode, 409, first.body)
    assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED')
    const code = first.headers['x-anas-confirm-code']
    assert.ok(typeof code === 'string' && code.length > 0, 'the 409 carries X-Anas-Confirm-Code')
    assert.equal(readFileSync(confPath, 'utf8'), before, 'nothing written before the confirm')
    const res = await server!.inject({ method, url, headers: { ...JSON_HEADERS, 'x-anas-confirm': code }, payload: JSON.stringify(body) })
    assert.equal(res.statusCode, 202, res.body)
    return waitForJob((res.json() as JobAccepted).job.id)
  }

  const createConfirmed = (body: Record<string, unknown>) => confirmedJob('POST', '/v1/shares/smb', body)
  const updateConfirmed = (name: string, body: Record<string, unknown>) => confirmedJob('PUT', `/v1/shares/smb/${name}`, body)

  const grantOf = (job: Job) => (job.result as { grant?: ShareAccessGrantResult }).grant

  // --- create ------------------------------------------------------------------
  it('share create grants a named user Read-Write: access + default ACL, acltype enabled on the dataset', async () => {
    const { calls } = start()
    const job = await create({ name: 'media', path: MP, validUsers: ['media'], grantAccess: {} })
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [MP], 'cr3: the writer pinned exactly the planned directory')
    const grant = grantOf(job)!
    assert.equal(grant.status, 'applied', grant.message)
    assert.deepEqual(grant.granted, [{ kind: 'user', name: 'media', level: 'read-write' }])
    // Owner/group untouched (no chown); base levels restated from the mode (755).
    assert.equal(find(calls, '/usr/bin/chown', () => true), undefined)
    const spec = 'u::rwx,g::r-x,o::r-x,u:media:rwx,m::rwx'
    assert.deepEqual(find(calls, '/usr/sbin/zfs', a => a[0] === 'set'), ['set', '--', 'acltype=posixacl', 'xattr=sa', 'testpool/media'])
    assert.deepEqual(find(calls, '/usr/bin/setfacl', a => a[0] === '--set'), ['--set', spec, '--', PINNED_DIR])
    // cr3.shares M3: the default ACL gains only the principal granted (`-d -m`;
    // a default created here carries the managed `m::rwx`), nothing restated.
    assert.deepEqual(find(calls, '/usr/bin/setfacl', a => a[0] === '-d'), ['-d', '-m', 'u:media:rwx,m::rwx', '--', PINNED_DIR])
    // The share itself is written first.
    assert.ok(readFileSync(confPath, 'utf8').includes('[media]'))
  })

  it('share create on a read-only share grants Read (r-x), never write', async () => {
    const { calls } = start()
    const job = await create({ name: 'media', path: MP, readOnly: true, validUsers: ['media', '@smbusers'], grantAccess: {} })
    assert.equal(grantOf(job)!.status, 'applied')
    assert.deepEqual(find(calls, '/usr/bin/setfacl', a => a[0] === '--set'), ['--set', 'u::rwx,g::r-x,o::r-x,u:media:r-x,g:smbusers:r-x,m::rwx', '--', PINNED_DIR])
  })

  it('share create with guest access gives Everyone the share\'s level (mode bits, no named rows)', async () => {
    const { calls } = start()
    const job = await create({ name: 'pub', path: MP, guestOk: true, grantAccess: {} })
    const grant = grantOf(job)!
    assert.equal(grant.status, 'applied')
    assert.deepEqual(grant.granted, [{ kind: 'everyone', level: 'read-write' }])
    // 755 → owner rw, group r, everyone rw: a single chmod, no ACL commands.
    assert.deepEqual(find(calls, '/usr/bin/chmod', () => true), ['757', '--', PINNED_DIR])
    assert.equal(find(calls, '/usr/bin/setfacl', () => true), undefined)
  })

  // Operator ruling 2026-10-11: Samba admits NO guest on a share whose
  // `valid users` list is non-empty (the list is checked against the guest
  // account too), so there Everyone is not granted and the result says so.
  const GUEST_NOTE = 'Guest access was not granted on the folder: the share lists valid users, so no guest can connect to it.'

  it('share create with guest access AND a valid users list: Everyone is not granted, the named user is, and the note says why', async () => {
    const { calls } = start()
    const job = await create({ name: 'pub', path: MP, guestOk: true, validUsers: ['alice'], grantAccess: {} })
    const grant = grantOf(job)!
    assert.equal(grant.status, 'applied', grant.message)
    // The spec is the plain named grant: alice at rwx, and `o::` stays at the
    // level the folder had (755 → r-x) — compare the guest-only test, where
    // Everyone goes to rwx via chmod 757.
    assert.deepEqual(find(calls, '/usr/bin/setfacl', a => a[0] === '--set'), ['--set', 'u::rwx,g::r-x,o::r-x,u:alice:rwx,m::rwx', '--', PINNED_DIR])
    assert.equal(find(calls, '/usr/bin/chmod', a => a[0] === '757'), undefined, 'Everyone was not raised (no 757 chmod)')
    assert.deepEqual(grant.granted, [{ kind: 'user', name: 'alice', level: 'read-write' }])
    assert.equal(grant.guestNote, GUEST_NOTE)
  })

  it('share create with guest access and NO valid users still grants Everyone and carries no note (pin)', async () => {
    const { calls } = start()
    const job = await create({ name: 'pub', path: MP, guestOk: true, validUsers: [], grantAccess: {} })
    const grant = grantOf(job)!
    assert.equal(grant.status, 'applied')
    assert.deepEqual(grant.granted, [{ kind: 'everyone', level: 'read-write' }])
    assert.deepEqual(find(calls, '/usr/bin/chmod', () => true), ['757', '--', PINNED_DIR])
    assert.equal(grant.guestNote, undefined)
  })

  it('share grant keeps existing named entries and never lowers one (alice stays rwx on a read-only share)', async () => {
    const { calls } = start([{ command: '/usr/sbin/zfs', args: ACLTYPE_MEDIA, result: ok('posixacl\n') }])
    const job = await create({ name: 'media', path: MP, readOnly: true, validUsers: ['alice', 'media'], grantAccess: {} })
    assert.equal(grantOf(job)!.status, 'applied')
    // Live ACL (server fixture): u::rwx, u:alice:rwx, g::r-x, o::---.
    assert.deepEqual(find(calls, '/usr/bin/setfacl', a => a[0] === '--set'), ['--set', 'u::rwx,g::r-x,o::---,u:alice:rwx,u:media:r-x,m::rwx', '--', PINNED_DIR])
    // Already posixacl: no switch flipped.
    assert.equal(find(calls, '/usr/sbin/zfs', a => a[0] === 'set'), undefined)
  })

  it('share grant keeps a custom row it does not raise at its live bits: u:4242:--x stays --x (cr3.shares, fourth review D-D)', async () => {
    const live = '/testpool/media\nuser::rwx\nuser:4242:--x\nuser:alice:r--\ngroup::r-x\nmask::rwx\nother::---\n'
    const { calls } = start([
      { command: '/usr/sbin/zfs', args: ACLTYPE_MEDIA, result: ok('posixacl\n') },
      { command: '/usr/bin/getfacl', args: ['-pcE', MP], result: ok(live) },
    ])
    // Read-only share: alice is asked Read and already reads (r-- is Read) —
    // not raised, so her custom bits stay too; media is new at Read.
    const job = await create({ name: 'media', path: MP, readOnly: true, validUsers: ['alice', 'media'], grantAccess: {} })
    assert.equal(grantOf(job)!.status, 'applied', grantOf(job)!.message)
    const spec = find(calls, '/usr/bin/setfacl', a => a[0] === '--set')?.[1] ?? ''
    assert.ok(spec.includes('u:4242:--x'), `the traverse-only row keeps --x: ${spec}`)
    assert.ok(spec.includes('u:alice:r--'), `alice keeps r-- (Read, not raised): ${spec}`)
    assert.ok(spec.includes('u:media:r-x'), spec)
  })

  it('share grant that RAISES a custom row writes it at the new level (cr3.shares, fourth review D-D)', async () => {
    const live = '/testpool/media\nuser::rwx\nuser:alice:r--\ngroup::r-x\nmask::rwx\nother::---\n'
    const { calls } = start([
      { command: '/usr/sbin/zfs', args: ACLTYPE_MEDIA, result: ok('posixacl\n') },
      { command: '/usr/bin/getfacl', args: ['-pcE', MP], result: ok(live) },
    ])
    const job = await create({ name: 'media', path: MP, validUsers: ['alice'], grantAccess: {} })
    assert.equal(grantOf(job)!.status, 'applied', grantOf(job)!.message)
    const spec = find(calls, '/usr/bin/setfacl', a => a[0] === '--set')?.[1] ?? ''
    assert.ok(spec.includes('u:alice:rwx'), `alice raised to read-write: ${spec}`)
  })

  it('share grant result reports the level each principal ends with, not the requested one (live proof 0.4.3 F5)', async () => {
    const { calls } = start([{ command: '/usr/sbin/zfs', args: ACLTYPE_MEDIA, result: ok('posixacl\n') }])
    // Live ACL (server fixture): u:alice:rwx. A read-only share asks Read for
    // alice and media; alice keeps read-write (never lowered) and says so.
    const job = await create({ name: 'media', path: MP, readOnly: true, validUsers: ['alice', 'media'], grantAccess: {} })
    const grant = grantOf(job)!
    assert.equal(grant.status, 'applied')
    assert.deepEqual(grant.granted, [
      { kind: 'user', name: 'alice', level: 'read-write' },
      { kind: 'user', name: 'media', level: 'read' },
    ])
    assert.ok(find(calls, '/usr/bin/setfacl', a => a[0] === '--set' && a[1].includes('u:alice:rwx')), 'alice kept rwx on disk')
  })

  it('a read-only guest share keeps Everyone at read-write when the path already gives it, and reports read-write', async () => {
    const { calls } = start([{ command: '/usr/bin/stat', args: ['-c', '%U %G %a', MP], result: ok('root root 757\n') }])
    const job = await create({ name: 'pub', path: MP, readOnly: true, guestOk: true, grantAccess: {} })
    const grant = grantOf(job)!
    assert.equal(grant.status, 'applied')
    assert.deepEqual(grant.granted, [{ kind: 'everyone', level: 'read-write' }])
    assert.equal(find(calls, '/usr/bin/chmod', a => a.includes('755')), undefined, 'everyone was not lowered')
  })

  it('share grant applyToExisting is off by default: no command carries -R, no walk runs', async () => {
    const { calls } = start()
    const job = await create({ name: 'media', path: MP, validUsers: ['media'], grantAccess: {} })
    assert.equal(grantOf(job)!.applyToExisting, false)
    assert.equal(calls.some(c => ['/usr/bin/setfacl', '/usr/bin/chmod', '/usr/bin/chown', '/usr/bin/find'].includes(c.command) && c.args.includes('-R')), false)
    assert.deepEqual(walkRuns(), [], 'no walk')
  })

  it('share grant with applyToExisting runs the editor\'s recursive job (the bounded walk, capital X)', async () => {
    const { calls } = start()
    const job = await createConfirmed({ name: 'media', path: MP, readOnly: true, validUsers: ['media'], grantAccess: { applyToExisting: true } })
    assert.equal(grantOf(job)!.status, 'applied')
    const walked = walkJob()
    assert.equal(walked.acl, 'u::rwX,g::r-X,o::r-X,u:media:r-X,m::rwX')
    assert.equal(walked.defaultAcl, 'u::rwx,g::r-x,o::r-x,u:media:r-x,m::rwx')
    assert.equal(walked.setgid, true)
    // The #85 row mounts the pool at /testpool: /testpool/media is a
    // directory on it, not a dataset root (no `.zfs` skip).
    assert.deepEqual(walked.roots.map(r => [r.fd, r.path, r.zfs]), [[3, MP, false]])
    assert.equal(calls.some(c => ['/usr/bin/setfacl', '/usr/bin/chmod', '/usr/bin/chown', '/usr/bin/find'].includes(c.command) && c.args.includes('-R')), false)
  })

  it('share grant applyToExisting on ZFS switches ACLs on for a child dataset under the path first, and lists it (ruling 2026-10-11)', async () => {
    const { calls } = start([{
      command: '/usr/sbin/zfs',
      args: ['list', '-r', '-H', '-o', 'name,mountpoint,acltype', '--', 'testpool/media'],
      result: ok('testpool/media\t/testpool/media\toff\ntestpool/media/kids\t/testpool/media/kids\toff\n'),
    }])
    const job = await createConfirmed({ name: 'media', path: MP, validUsers: ['media'], grantAccess: { applyToExisting: true } })
    const grant = grantOf(job)!
    assert.equal(grant.status, 'applied', grant.message)
    assert.deepEqual(grant.childAclEnabled, ['testpool/media/kids'])
    const enable = calls.findIndex(c => c.command === '/usr/sbin/zfs' && c.args.join(' ') === 'set -- acltype=posixacl xattr=sa testpool/media/kids')
    const walk = calls.findIndex(c => c.command === '/usr/bin/perl')
    assert.ok(enable >= 0 && walk > enable, `child enabled (#${enable}) before the walk (#${walk})`)
  })

  it('share create without grantAccess runs no permission command and the result is unchanged', async () => {
    const { calls } = start()
    const job = await create({ name: 'media', path: MP, validUsers: ['media'] })
    assert.deepEqual(job.result, { created: 'media' })
    assert.equal(find(calls, '/usr/bin/setfacl', () => true), undefined)
    assert.equal(find(calls, '/usr/bin/chmod', () => true), undefined)
  })

  it('share grant skips a principal that does not resolve and a %-macro, and says so', async () => {
    const { calls } = start([{ command: '/usr/bin/getent', args: ['passwd', 'ghost'], result: { stdout: '', stderr: '', exitCode: 2 } }])
    const job = await create({ name: 'media', path: MP, validUsers: ['media', 'ghost', '%U'], grantAccess: {} })
    const grant = grantOf(job)!
    assert.equal(grant.status, 'applied')
    assert.deepEqual(grant.skipped.sort(), ['%U', 'ghost'])
    const spec = find(calls, '/usr/bin/setfacl', a => a[0] === '--set')![1]
    assert.ok(!spec.includes('ghost'), spec)
  })

  // --- PVE territory: the share is created, the grant is refused --------------------
  it('share on an AHR mount PVE uses as dir storage → share created, grant refused with the reason', async () => {
    const { calls } = start([], BASE_CONF, 'dir: ahrstore\n\tpath /mnt/anas-ahr/ahr0\n\tcontent backup\n')
    const job = await create({ name: 'bk', path: '/mnt/anas-ahr/ahr0', validUsers: ['media'], grantAccess: {} })
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [], 'cr3: the writer pinned exactly the planned directory')
    assert.ok(readFileSync(confPath, 'utf8').includes('[bk]'), 'the share exists')
    const grant = grantOf(job)!
    assert.equal(grant.status, 'refused')
    assert.match(grant.message!, /PVE storage 'ahrstore'/)
    assert.equal(find(calls, '/usr/bin/setfacl', () => true), undefined)
  })

  it('a refused grant on a guest share with valid users still carries the note (the disclosure rides every outcome)', async () => {
    start([], BASE_CONF, 'dir: ahrstore\n\tpath /mnt/anas-ahr/ahr0\n\tcontent backup\n')
    const job = await create({ name: 'bk', path: '/mnt/anas-ahr/ahr0', guestOk: true, validUsers: ['media'], grantAccess: {} })
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [], 'cr3: the writer pinned exactly the planned directory')
    const grant = grantOf(job)!
    assert.equal(grant.status, 'refused')
    assert.match(grant.message!, /PVE storage 'ahrstore'/)
    assert.equal(grant.guestNote, GUEST_NOTE)
  })

  it('share grant on an AHR pool that holds an iSCSI LUN image is applied (ruling 2026-10-11: no held-by-LUN refusal)', async () => {
    const saved = {
      configfs: process.env.ANAS_ISCSI_CONFIGFS,
      block: process.env.ANAS_ISCSI_SYS_BLOCK,
      saveconfig: process.env.ANAS_ISCSI_SAVECONFIG,
    }
    // The iSCSI paths are read when the server is built, so the LIO tree
    // goes in its own temp dir before start().
    const lio = mkdtempSync(join(tmpdir(), 'anas-share-grant-lio-'))
    try {
      // The real LIO capture, with its fileio LUN's image moved onto ahr0.
      const manifest = readFileSync(join(ISCSI_FIXTURES, 'configfs-live.manifest'), 'utf-8')
        .split('/gtiscsi/images/lun2.raw')
        .join(`${AHR_MP}/images/block1.raw`)
      const root = join(lio, 'target')
      await materializeConfigfsManifest(manifest, root)
      process.env.ANAS_ISCSI_CONFIGFS = root
      process.env.ANAS_ISCSI_SAVECONFIG = join(lio, 'absent-saveconfig.json')
      process.env.ANAS_ISCSI_SYS_BLOCK = join(lio, 'absent-block')
      const { calls } = start()
      // The pool really is held: its row says so.
      const pools = await server!.inject({ method: 'GET', url: '/v1/ahr', headers: IDENTITY_HEADERS })
      const row = (pools.json() as { data: { name: string, heldByLun?: { targetIqn: string } }[] }).data.find(p => p.name === 'ahr0')
      assert.ok(row?.heldByLun?.targetIqn, JSON.stringify(row))

      const job = await create({ name: 'ahrshare', path: AHR_MP, validUsers: ['media'], grantAccess: {} })
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.deepEqual(pinnedPaths(), [AHR_MP], 'cr3: the writer pinned exactly the planned directory')
      const grant = grantOf(job)!
      assert.equal(grant.status, 'applied', grant.message)
      assert.deepEqual(grant.granted, [{ kind: 'user', name: 'media', level: 'read-write' }])
      // btrfs: native ACLs — the grant is written with no acltype step.
      assert.ok(find(calls, '/usr/bin/setfacl', a => a[0] === '--set' && a.at(-1) === PINNED_DIR), 'the ACL was written through the pinned descriptor')
      assert.deepEqual(pinnedPaths(), [AHR_MP], 'the pinned descriptor is the pool mount')
      assert.equal(find(calls, '/usr/sbin/zfs', a => a[0] === 'set'), undefined)
    }
    finally {
      for (const [key, value] of [['ANAS_ISCSI_CONFIGFS', saved.configfs], ['ANAS_ISCSI_SYS_BLOCK', saved.block], ['ANAS_ISCSI_SAVECONFIG', saved.saveconfig]] as const) {
        if (value === undefined)
          delete process.env[key]
        else
          process.env[key] = value
      }
      rmSync(lio, { recursive: true, force: true })
    }
  })

  it('share grant applyToExisting over a PVE-owned descendant → no confirm asked, share created, grant refused naming it (live proof 0.4.3 F3)', async () => {
    const nested = JSON.stringify({
      output_version: { command: 'zfs list', vers_major: 0, vers_minor: 1 },
      datasets: Object.fromEntries([
        datasetRow('testpool', 'FILESYSTEM'),
        datasetRow('testpool/x', 'FILESYSTEM'),
        datasetRow('testpool/x/data', 'FILESYSTEM'),
      ]),
    })
    const { calls } = start(
      [{ command: '/usr/sbin/zfs', args: zfsListArgs('testpool'), result: ok(nested) }],
      BASE_CONF,
      'zfspool: local-zfs\n\tpool testpool/x/data\n\tcontent images,rootdir\n',
    )
    // The refusal is evaluated before the confirm: a plain create, no 409.
    const job = await create({ name: 'x', path: '/testpool/x', validUsers: ['media'], grantAccess: { applyToExisting: true } })
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [], 'cr3: the writer pinned exactly the planned directory')
    assert.ok(readFileSync(confPath, 'utf8').includes('[x]'))
    const grant = grantOf(job)!
    assert.equal(grant.status, 'refused')
    assert.match(grant.message!, /Recursive permission change of 'testpool\/x' would include testpool\/x\/data/)
    assert.equal(calls.some(c => ['/usr/bin/setfacl', '/usr/bin/chmod', '/usr/bin/chown', '/usr/bin/find'].includes(c.command)), false)
  })

  it('share create with applyToExisting on a path holding PVE storage gets no 409; the job reports the grant refused with the gate\'s sentence (live proof 0.4.3 F3)', async () => {
    // The §6c shape: a non-ZFS directory with a `dir` storage inside it.
    const { calls } = start([], BASE_CONF, 'dir: inner\n\tpath /mnt/anas-ahr/ahr0/store\n\tcontent backup\n')
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ name: 'bk', path: '/mnt/anas-ahr/ahr0', validUsers: ['media'], grantAccess: { applyToExisting: true } }),
    })
    assert.equal(res.statusCode, 202, res.body)
    assert.equal(res.headers['x-anas-confirm-code'], undefined, 'no confirm code')
    const job = await waitForJob((res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [], 'cr3: the writer pinned exactly the planned directory')
    assert.ok(readFileSync(confPath, 'utf8').includes('[bk]'), 'the share is created')
    const grant = grantOf(job)!
    assert.equal(grant.status, 'refused')
    assert.equal(grant.message, 'Recursive permission change of \'/mnt/anas-ahr/ahr0\' would include /mnt/anas-ahr/ahr0/store — the path of PVE storage \'inner\'')
    assert.equal(calls.some(c => ['/usr/bin/setfacl', '/usr/bin/chmod', '/usr/bin/chown', '/usr/bin/find'].includes(c.command)), false, 'nothing written')
  })

  it('share edit with applyToExisting on a path holding PVE storage gets no 409; the edit is saved and the grant refused (live proof 0.4.3 F3)', async () => {
    const conf = `${BASE_CONF}\n[bk]\n\tpath = /mnt/anas-ahr/ahr0\n\tread only = no\n\tvalid users = media\n`
    const { calls } = start([], conf, 'dir: inner\n\tpath /mnt/anas-ahr/ahr0/store\n\tcontent backup\n')
    const res = await server!.inject({
      method: 'PUT',
      url: '/v1/shares/smb/bk',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ comment: 'Backups', grantAccess: { applyToExisting: true } }),
    })
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob((res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [], 'cr3: the writer pinned exactly the planned directory')
    assert.ok(readFileSync(confPath, 'utf8').includes('comment = Backups'), 'the edit is saved')
    const grant = grantOf(job)!
    assert.equal(grant.status, 'refused')
    assert.match(grant.message!, /would include \/mnt\/anas-ahr\/ahr0\/store/)
    assert.equal(calls.some(c => ['/usr/bin/setfacl', '/usr/bin/chmod', '/usr/bin/chown', '/usr/bin/find'].includes(c.command)), false, 'nothing written')
  })

  it('a share job never runs a recursive apply the request did not confirm (the path changed after the check)', async () => {
    const { calls } = start()
    // cr5.spg: the SAME fstab the server's own access service reads (the mock
    // seeds a copy) — a service built here must not fall back to the host's.
    const access = createAccessService({ executor: (server as any).executor, fstabPath: (server as any).fstabPath })
    const grant = await access.grantOnSharePath(MP, { validUsers: ['media'], guestOk: false, readOnly: false }, true, () => {}, { recursiveConfirmed: false })
    assert.equal(grant.status, 'refused')
    assert.match(grant.message!, /was not confirmed/)
    assert.equal(calls.some(c => ['/usr/bin/setfacl', '/usr/bin/chmod', '/usr/bin/chown', '/usr/bin/find'].includes(c.command)), false, 'nothing written')
    assert.equal(find(calls, '/usr/sbin/zfs', a => a[0] === 'set'), undefined, 'no ACL switch flipped')
  })

  // --- edit: grant on change, nothing revoked ---------------------------------------
  const MEDIA_SHARE = `${BASE_CONF}\n[media]\n\tpath = ${MP}\n\tread only = no\n\tguest ok = no\n\tvalid users = alice media\n`
  const GUEST_SHARE = `${BASE_CONF}\n[pub]\n\tpath = ${MP}\n\tread only = no\n\tguest ok = yes\n`

  it('share edit that adds the first valid user to a guest share runs the grant without raising Everyone, and carries the note (ruling 2026-10-11)', async () => {
    const { calls } = start([], GUEST_SHARE)
    const job = await update('pub', { validUsers: ['alice'], grantAccess: {} })
    const grant = grantOf(job)!
    // The grant RUNS (the principal set changed) — but as a plain named grant.
    assert.equal(grant.status, 'applied', grant.message)
    assert.deepEqual(find(calls, '/usr/bin/setfacl', a => a[0] === '--set'), ['--set', 'u::rwx,g::r-x,o::r-x,u:alice:rwx,m::rwx', '--', PINNED_DIR])
    assert.ok(!grant.granted.some(e => e.kind === 'everyone'), JSON.stringify(grant.granted))
    assert.equal(grant.guestNote, GUEST_NOTE)
  })

  it('share edit that changes no principal runs no grant ("nothing")', async () => {
    const { calls } = start([], MEDIA_SHARE)
    const job = await update('media', { comment: 'Media', grantAccess: {} })
    assert.equal(grantOf(job)!.status, 'nothing')
    assert.equal(find(calls, '/usr/bin/setfacl', () => true), undefined)
  })

  it('share edit with no principal change but an explicit applyToExisting runs the recursive grant', async () => {
    start([], MEDIA_SHARE)
    const job = await updateConfirmed('media', { grantAccess: { applyToExisting: true } })
    assert.equal(grantOf(job)!.status, 'applied')
    assert.ok(walkJob().acl, 'the walk ran')
  })

  it('share edit that removes a principal revokes nothing: the live entry is restated, never stripped', async () => {
    const { calls } = start([{ command: '/usr/sbin/zfs', args: ACLTYPE_MEDIA, result: ok('posixacl\n') }], MEDIA_SHARE)
    const job = await update('media', { validUsers: ['media'], grantAccess: {} })
    assert.equal(grantOf(job)!.status, 'applied')
    // alice is no longer selected but keeps her live rwx entry.
    assert.deepEqual(find(calls, '/usr/bin/setfacl', a => a[0] === '--set'), ['--set', 'u::rwx,g::r-x,o::---,u:alice:rwx,u:media:rwx,m::rwx', '--', PINNED_DIR])
    assert.equal(find(calls, '/usr/bin/setfacl', a => a.includes('-b') || a.includes('-x')), undefined)
  })

  it('share delete never touches the path\'s permissions', async () => {
    const { calls } = start([], MEDIA_SHARE)
    const first = await server!.inject({ method: 'DELETE', url: '/v1/shares/smb/media', headers: IDENTITY_HEADERS })
    assert.equal(first.statusCode, 409)
    const res = await server!.inject({ method: 'DELETE', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob((res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed')
    assert.deepEqual(pinnedPaths(), [], 'cr3: the writer pinned exactly the planned directory')
    assert.equal(calls.some(c => ['/usr/bin/setfacl', '/usr/bin/chmod', '/usr/bin/chown', '/usr/bin/find'].includes(c.command)), false)
  })

  // --- the share row's Permissions editor ----------------------------------------------
  it('share access GET reads the share path through the editor (backing zfs)', async () => {
    start([], MEDIA_SHARE)
    const res = await server!.inject({ method: 'GET', url: '/v1/shares/smb/media/access', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200)
    const { data } = res.json() as { data: DatasetAccess }
    assert.equal(data.backing, 'zfs')
    assert.equal(data.entries.length, 3)
    const missing = await server!.inject({ method: 'GET', url: '/v1/shares/smb/nope/access', headers: IDENTITY_HEADERS })
    assert.equal(missing.statusCode, 404)
  })

  it('every share door that can carry applyToExisting answers 409 + X-Anas-Confirm-Code with the rewrite headline (ruling 2026-10-11)', async () => {
    const savedExports = process.env.ANAS_EXPORTS_PATH
    const exportsDir = mkdtempSync(join(tmpdir(), 'anas-share-grant-nfs-'))
    const exportsPath = join(exportsDir, 'exports')
    writeFileSync(exportsPath, `${MP} 10.0.0.0/24(rw,sync,no_subtree_check)\n`, 'utf8')
    process.env.ANAS_EXPORTS_PATH = exportsPath
    try {
      const { calls } = start([], MEDIA_SHARE)
      const headline = `Applying to existing files rewrites the permissions of every file and directory under '${MP}'`
      const doors: { method: 'POST' | 'PUT', url: string, body: Record<string, unknown> }[] = [
        { method: 'POST', url: '/v1/shares/smb', body: { name: 'media2', path: MP, validUsers: ['media'], grantAccess: { applyToExisting: true } } },
        { method: 'PUT', url: '/v1/shares/smb/media', body: { grantAccess: { applyToExisting: true } } },
        { method: 'PUT', url: '/v1/shares/smb/media/access', body: { owner: 'media', applyToExisting: true } },
        { method: 'PUT', url: `/v1/shares/nfs/${encodeURIComponent(MP)}/access`, body: { owner: 'media', applyToExisting: true } },
      ]
      for (const door of doors) {
        const res = await server!.inject({ method: door.method, url: door.url, headers: JSON_HEADERS, payload: JSON.stringify(door.body) })
        assert.equal(res.statusCode, 409, `${door.method} ${door.url}: ${res.body}`)
        assert.ok(res.headers['x-anas-confirm-code'], `${door.method} ${door.url}: confirm code`)
        assert.equal(res.json().error.message, headline, `${door.method} ${door.url}`)
        assert.ok((res.json().error.warnings as string[]).some(w => /cannot be undone/.test(w)))
      }
      // Nothing was written or run behind any 409.
      assert.ok(!readFileSync(confPath, 'utf8').includes('[media2]'), 'the create did not happen')
      assert.equal(calls.some(c => ['/usr/bin/setfacl', '/usr/bin/chmod', '/usr/bin/chown', '/usr/bin/find'].includes(c.command)), false)
      // The same doors without applyToExisting are not gated.
      const flat = await server!.inject({ method: 'PUT', url: '/v1/shares/smb/media/access', headers: JSON_HEADERS, payload: JSON.stringify({ owner: 'media' }) })
      assert.equal(flat.statusCode, 202)
      // Finish its job here (its pin must not land in the next test).
      await waitForJob((flat.json() as JobAccepted).job.id)
    }
    finally {
      if (savedExports === undefined)
        delete process.env.ANAS_EXPORTS_PATH
      else
        process.env.ANAS_EXPORTS_PATH = savedExports
      rmSync(exportsDir, { recursive: true, force: true })
    }
  })

  it('share access PUT runs fs.setAccess on the share path', async () => {
    const { calls } = start([], MEDIA_SHARE)
    const res = await server!.inject({ method: 'PUT', url: '/v1/shares/smb/media/access', headers: JSON_HEADERS, payload: JSON.stringify({ entries: [{ kind: 'everyone', level: 'none' }] }) })
    assert.equal(res.statusCode, 202)
    assert.equal((res.json() as JobAccepted).job.operation, 'fs.setAccess')
    const job = await waitForJob((res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [MP], 'cr3: the writer pinned exactly the planned directory')
    assert.deepEqual(find(calls, '/usr/bin/chmod', () => true), ['750', '--', PINNED_DIR])
  })

  // --- cr5.spg: the doors refuse a share whose storage is not mounted ------------------
  //
  // The doors run the SAME check the share lists run (`checkSharePaths`), so
  // the editor refuses on exactly the state the Shares panel shows. Nothing
  // here may touch the directory underneath: no `stat` of it, no ACL read, no
  // writer — the owner, mode and ACL of the empty mountpoint directory are not
  // this share's, and reading them is what made the editor report success on
  // changes that vanished when the storage mounted.

  /** The mount facts read the source guard asks (services/source-guard.ts). */
  const MOUNT_FACTS = ['list', '-H', '-p', '-t', 'filesystem', '-o', 'name,mountpoint,canmount,mounted']
  /** Every command that would read or change the share directory itself. */
  const PATH_TOOLS = new Set(['/usr/bin/stat', '/usr/bin/getfacl', '/usr/bin/setfacl', '/usr/bin/chmod', '/usr/bin/chown'])
  const touchedPath = (calls: Call[]): boolean => calls.some(c => PATH_TOOLS.has(c.command))
  /** The refusal, pinned word for word: a dataset not mounted with the share path AT it. */
  const S_NOT_MOUNTED = '/testpool/media is the mountpoint of ZFS dataset testpool/media but not mounted - what is at the path now is not this share\'s storage, so its permissions were not read or changed. Mount it, then try again.'
  /** The refusal when the mount facts could not be read at all (the sealed fstab is a directory: EISDIR). */
  const S_NOT_CHECKED = 'Whether \'/testpool/media\' is on its storage could not be checked (/etc/fstab could not be read (EISDIR)) - its permissions were not read or changed. Try again once that can be read.'
  /** The dataset away: the fact read names testpool/media unmounted, and nothing is mounted there. */
  const DATASET_AWAY: Stub[] = [{ command: '/usr/sbin/zfs', args: MOUNT_FACTS, result: ok('testpool/media\t/testpool/media\ton\tno\n') }]

  it('access GET and PUT refuse a share whose dataset is not mounted, naming the mount, and touch nothing (cr5.spg)', async () => {
    const { calls } = start(DATASET_AWAY, MEDIA_SHARE)
    const get = await server!.inject({ method: 'GET', url: '/v1/shares/smb/media/access', headers: IDENTITY_HEADERS })
    assert.equal(get.statusCode, 409, get.body)
    assert.equal(get.json().error.code, 'CONFLICT')
    assert.equal(get.json().error.message, S_NOT_MOUNTED)
    const put = await server!.inject({ method: 'PUT', url: '/v1/shares/smb/media/access', headers: JSON_HEADERS, payload: JSON.stringify({ owner: 'media' }) })
    assert.equal(put.statusCode, 409, put.body)
    assert.equal(put.json().error.code, 'CONFLICT')
    assert.equal(put.json().error.message, S_NOT_MOUNTED)
    assert.equal(touchedPath(calls), false, 'no stat, no ACL read and no writer reached the executor')
  })

  it('the share create still saves the share and reports the grant refused with the same sentence (cr5.spg)', async () => {
    const { calls } = start(DATASET_AWAY)
    const job = await create({ name: 'media', path: MP, validUsers: ['media'], grantAccess: {} })
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.ok(readFileSync(confPath, 'utf8').includes('[media]'), 'the share definition is written whatever the grant decides')
    const grant = grantOf(job)!
    assert.equal(grant.status, 'refused')
    assert.equal(grant.message, S_NOT_MOUNTED)
    assert.equal(touchedPath(calls), false, 'the grant refused before reading the directory underneath')
  })

  it('access GET and PUT refuse when whether the path is on its storage could not be checked (cr5.spg)', async () => {
    const savedFstab = process.env.ANAS_FSTAB_PATH
    const fstabDir = mkdtempSync(join(tmpdir(), 'anas-share-grant-fstab-'))
    const fstabPath = join(fstabDir, 'fstab')
    // cr5.spg fold 1: an unreadable fstab is a DIRECTORY at its path, never a
    // mode-000 file — root reads a mode-000 file as if nothing happened, so the
    // refusal would never fire when the suite runs as root. A directory cannot
    // be read as a file (EISDIR), whatever the uid.
    mkdirSync(fstabPath)
    process.env.ANAS_FSTAB_PATH = fstabPath
    try {
      const { calls } = start([], MEDIA_SHARE)
      const get = await server!.inject({ method: 'GET', url: '/v1/shares/smb/media/access', headers: IDENTITY_HEADERS })
      assert.equal(get.statusCode, 409, get.body)
      assert.equal(get.json().error.message, S_NOT_CHECKED)
      const put = await server!.inject({ method: 'PUT', url: '/v1/shares/smb/media/access', headers: JSON_HEADERS, payload: JSON.stringify({ owner: 'media' }) })
      assert.equal(put.statusCode, 409, put.body)
      assert.equal(put.json().error.message, S_NOT_CHECKED)
      assert.equal(touchedPath(calls), false, 'unknown is never treated as mounted')
    }
    finally {
      rmSync(fstabDir, { recursive: true, force: true })
      if (savedFstab === undefined)
        delete process.env.ANAS_FSTAB_PATH
      else
        process.env.ANAS_FSTAB_PATH = savedFstab
    }
  })

  it('cr5.spg fold 1 (D1): a share whose subdir is ABSENT below an unmounted fstab mount refuses 409, not 404 (the usual dead-mount shape)', async () => {
    const savedFstab = process.env.ANAS_FSTAB_PATH
    const fstabDir = mkdtempSync(join(tmpdir(), 'anas-share-grant-fstab-'))
    const fstabPath = join(fstabDir, 'fstab')
    // `/mnt/nas` is configured but the node does not have it right now, and the
    // share is BELOW it — so the share directory is simply not there underneath.
    writeFileSync(fstabPath, 'server:/export  /mnt/nas  nfs4  nofail  0  0\n', 'utf8')
    process.env.ANAS_FSTAB_PATH = fstabPath
    try {
      const conf = `${BASE_CONF}\n[nas]\n\tpath = /mnt/nas/films\n\tread only = no\n\tguest ok = no\n\tvalid users = alice\n`
      const { calls } = start(
        // The stat says ENOENT: the directory does not exist on the filesystem underneath.
        [{ command: '/usr/bin/timeout', args: sharePathProbeArgs('/mnt/nas/films'), result: mockFixtures.statF('nonexistent path') }],
        conf,
      )
      const get = await server!.inject({ method: 'GET', url: '/v1/shares/smb/nas/access', headers: IDENTITY_HEADERS })
      assert.equal(get.statusCode, 409, get.body)
      assert.equal(get.json().error.code, 'CONFLICT')
      assert.equal(get.json().error.message, '/mnt/nas/films is under /mnt/nas, which is configured in /etc/fstab but not mounted - nothing is at the path now, so there were no permissions to read or change. Mount it, then try again.')
      assert.equal(touchedPath(calls), false, 'an absent path below a dead mount never reads the mountpoint directory as the share')
    }
    finally {
      rmSync(fstabDir, { recursive: true, force: true })
      if (savedFstab === undefined)
        delete process.env.ANAS_FSTAB_PATH
      else
        process.env.ANAS_FSTAB_PATH = savedFstab
    }
  })

  it('cr5.spg fold 1 (D4a): a refused GET does not resolve the home — no mdadm / lvs / btrfs / zfs get ran', async () => {
    // Both doors refuse first on a storage refusal, so which dataset / AHR pool
    // backs the path is never read. resolveSelfServiceTarget would otherwise run
    // ~13 mount commands for a non-ZFS path on a request already decided.
    const savedFstab = process.env.ANAS_FSTAB_PATH
    const fstabDir = mkdtempSync(join(tmpdir(), 'anas-share-grant-fstab-'))
    const fstabPath = join(fstabDir, 'fstab')
    // A plain (non-ZFS) share below an unmounted fstab mount: the storage
    // refusal is set, and this is the path whose home probe would fan out.
    writeFileSync(fstabPath, 'server:/export  /mnt/nas  nfs4  nofail  0  0\n', 'utf8')
    process.env.ANAS_FSTAB_PATH = fstabPath
    try {
      const conf = `${BASE_CONF}\n[nas]\n\tpath = /mnt/nas/films\n\tread only = no\n\tguest ok = no\n\tvalid users = alice\n`
      const { calls } = start([], conf)
      const get = await server!.inject({ method: 'GET', url: '/v1/shares/smb/nas/access', headers: IDENTITY_HEADERS })
      assert.equal(get.statusCode, 409, get.body)
      const selfService = calls.filter(c => /mdadm|lvs|btrfs/.test(c.command) || (c.command === '/usr/sbin/zfs' && c.args[0] === 'get'))
      assert.deepEqual(selfService, [], `a refused GET still ran the home probe: ${JSON.stringify(selfService)}`)
    }
    finally {
      rmSync(fstabDir, { recursive: true, force: true })
      if (savedFstab === undefined)
        delete process.env.ANAS_FSTAB_PATH
      else
        process.env.ANAS_FSTAB_PATH = savedFstab
    }
  })

  it('control: a share whose dataset IS mounted reads, and a PUT still runs the writer (cr5.spg)', async () => {
    const { calls, mock } = start(
      [{ command: '/usr/sbin/zfs', args: MOUNT_FACTS, result: ok('testpool\t/testpool\ton\tyes\ntestpool/media\t/testpool/media\ton\tyes\n') }],
      MEDIA_SHARE,
    )
    // The kernel table now has the dataset at the path — the one fact that says
    // "mounted" (findmnt is the live authority, not `zfs list`).
    mock.prependFixture({ command: '/usr/bin/findmnt', args: ['--json'], result: ok(JSON.stringify({
      filesystems: [
        { target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw' },
        { target: '/testpool', source: 'testpool', fstype: 'zfs', options: 'rw' },
        { target: '/testpool/media', source: 'testpool/media', fstype: 'zfs', options: 'rw' },
      ],
    })) })
    const get = await server!.inject({ method: 'GET', url: '/v1/shares/smb/media/access', headers: IDENTITY_HEADERS })
    assert.equal(get.statusCode, 200, get.body)
    const put = await server!.inject({ method: 'PUT', url: '/v1/shares/smb/media/access', headers: JSON_HEADERS, payload: JSON.stringify({ entries: [{ kind: 'everyone', level: 'none' }] }) })
    assert.equal(put.statusCode, 202, put.body)
    const job = await waitForJob((put.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.ok(calls.some(c => c.command === '/usr/bin/chmod'), 'the writer ran on the mounted share')
  })

  it('nfs export access GET/PUT open the editor on the export path; unknown export → 404', async () => {
    const savedExports = process.env.ANAS_EXPORTS_PATH
    const exportsDir = mkdtempSync(join(tmpdir(), 'anas-share-grant-nfs-'))
    const exportsPath = join(exportsDir, 'exports')
    writeFileSync(exportsPath, `${MP} 10.0.0.0/24(rw,sync,no_subtree_check)\n`, 'utf8')
    process.env.ANAS_EXPORTS_PATH = exportsPath
    try {
      const { calls } = start()
      const enc = encodeURIComponent(MP)
      const res = await server!.inject({ method: 'GET', url: `/v1/shares/nfs/${enc}/access`, headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 200, res.body)
      assert.equal((res.json() as { data: DatasetAccess }).data.backing, 'zfs')
      const put = await server!.inject({ method: 'PUT', url: `/v1/shares/nfs/${enc}/access`, headers: JSON_HEADERS, payload: JSON.stringify({ owner: 'media' }) })
      assert.equal(put.statusCode, 202)
      const job = await waitForJob((put.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.deepEqual(pinnedPaths(), [MP], 'cr3: the writer pinned exactly the planned directory')
      assert.deepEqual(find(calls, '/usr/bin/chown', () => true), ['media', '--', PINNED_DIR])
      const missing = await server!.inject({ method: 'GET', url: `/v1/shares/nfs/${encodeURIComponent('/nope')}/access`, headers: IDENTITY_HEADERS })
      assert.equal(missing.statusCode, 404)
    }
    finally {
      if (savedExports === undefined)
        delete process.env.ANAS_EXPORTS_PATH
      else
        process.env.ANAS_EXPORTS_PATH = savedExports
      rmSync(exportsDir, { recursive: true, force: true })
    }
  })

  // --- pure helpers ------------------------------------------------------------------
  it('sharePrincipals reads @/+/& as groups, bare names as users, and skips %-macros', () => {
    assert.deepEqual(sharePrincipals(['alice', '@staff', '+ops', '&nis', '+&both', '%U', 'alice']), {
      principals: [
        { kind: 'user', name: 'alice' },
        { kind: 'group', name: 'staff' },
        { kind: 'group', name: 'ops' },
        { kind: 'group', name: 'nis' },
        { kind: 'group', name: 'both' },
      ],
      skipped: ['%U'],
    })
  })

  // --- the grant parameters (live proof 0.4.3 F2, re-proof RF1) ----------------
  const stanzaOf = (name: string): string[] => {
    const lines = readFileSync(confPath, 'utf8').split('\n')
    const at = lines.indexOf(`[${name}]`)
    const end = lines.findIndex((l, i) => i > at && l.startsWith('['))
    return lines.slice(at, end === -1 ? undefined : end)
  }
  const GRANT_LINES = ['\tinherit acls = yes', '\tcreate mask = 0664', '\tdirectory mask = 0775']

  it('grant parameters: a share create writes inherit acls, create mask and directory mask', async () => {
    start()
    const job = await create({ name: 'media', path: MP, validUsers: ['media'], grantAccess: {} })
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [MP], 'cr3: the writer pinned exactly the planned directory')
    for (const line of GRANT_LINES)
      assert.ok(stanzaOf('media').includes(line), `${line}: ${stanzaOf('media').join('\n')}`)
  })

  it('grant parameters: an edit that runs a grant adds all three to a stanza that lacks them', async () => {
    start([], MEDIA_SHARE)
    const job = await update('media', { validUsers: ['alice', 'media', 'bob'], grantAccess: {} })
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [MP], 'cr3: the writer pinned exactly the planned directory')
    assert.notEqual(grantOf(job)!.status, 'nothing')
    assert.deepEqual(stanzaOf('media').slice(-4, -1), GRANT_LINES, stanzaOf('media').join('\n'))
  })

  it('grant parameters: an edit that runs a grant leaves inherit acls = no and create mode alone, adding only directory mask', async () => {
    start([], `${MEDIA_SHARE}\tinherit acls = no\n\tcreate mode = 0700\n`)
    const job = await update('media', { validUsers: ['alice', 'media', 'bob'], grantAccess: {} })
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [MP], 'cr3: the writer pinned exactly the planned directory')
    const stanza = stanzaOf('media')
    assert.ok(stanza.includes('\tinherit acls = no'), stanza.join('\n'))
    assert.ok(stanza.includes('\tcreate mode = 0700'), stanza.join('\n'))
    assert.ok(stanza.includes('\tdirectory mask = 0775'), stanza.join('\n'))
    assert.equal(stanza.filter(l => /inherit acls/i.test(l)).length, 1, 'no second inherit acls line')
    assert.equal(stanza.filter(l => /create (?:mask|mode)/i.test(l)).length, 1, 'no second create mask line')
  })

  it('grant parameters: an edit with no grant, or a grant that does not run, leaves the stanza byte-identical', async () => {
    start([], MEDIA_SHARE)
    // No grantAccess at all: an untouched save.
    let job = await update('media', { path: MP, readOnly: false, guestOk: false, validUsers: ['alice', 'media'] })
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(pinnedPaths(), [], 'cr3: the writer pinned exactly the planned directory')
    assert.equal(readFileSync(confPath, 'utf8'), MEDIA_SHARE)
    // grantAccess on an untouched save: the grant does not run ("nothing"), so no line either.
    job = await update('media', { path: MP, readOnly: false, guestOk: false, validUsers: ['alice', 'media'], grantAccess: {} })
    assert.equal(grantOf(job)!.status, 'nothing')
    assert.equal(readFileSync(confPath, 'utf8'), MEDIA_SHARE)
  })

  it('grantRelevantChange: principal set, guest, read-only and path count; order and comment do not', () => {
    const base = { name: 's', path: '/p', comment: null, browseable: true, readOnly: false, guestOk: false, validUsers: ['a', 'b'], hostsAllow: [], hostsDeny: [] }
    assert.equal(grantRelevantChange(base, { ...base, validUsers: ['b', 'a'], comment: 'x' }), false)
    assert.equal(grantRelevantChange(base, { ...base, validUsers: ['a'] }), true)
    assert.equal(grantRelevantChange(base, { ...base, guestOk: true }), true)
    assert.equal(grantRelevantChange(base, { ...base, readOnly: true }), true)
    assert.equal(grantRelevantChange(base, { ...base, path: '/q' }), true)
  })
})
