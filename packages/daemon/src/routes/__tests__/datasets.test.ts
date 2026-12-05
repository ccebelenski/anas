import type { Dataset, DatasetDetail, Job, JobAccepted } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import type { ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { zfsListArgs, zfsSnapshotDetailArgs } from '../../parsers/zfs-list.js'
import { createServer as createDevServer } from '../../server.js'
import { echoRealPaths } from './real-path-echo.js'
import { settleJobs } from './settle-jobs.js'

/** cr3.shares H2: the dev server, with `realpath -e` naming each plain test directory as itself. */
const createServer = (...a: Parameters<typeof createDevServer>): ReturnType<typeof createDevServer> => echoRealPaths(createDevServer(...a))

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

async function waitForJob(server: ReturnType<typeof createServer>, id: string): Promise<Job> {
  for (let i = 0; i < 50; i++) {
    const res = await server.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY_HEADERS })
    const { job } = res.json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed')
      return job
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Job ${id} did not finish`)
}

/**
 * Record every command the route issues, optionally overriding results. Lets a
 * test assert the exact argument arrays (e.g. that ONE `zfs set` carries the
 * whole property edit) and pose a command as failing.
 */
interface Call { command: string, args: string[] }
function recordCalls(
  server: ReturnType<typeof createServer>,
  override?: (command: string, args: string[]) => ExecResult | undefined,
): Call[] {
  const mock = (server as unknown as { executor: MockExecutor }).executor
  const calls: Call[] = []
  const orig = mock.exec.bind(mock)
  mock.exec = async (command: string, args: string[]): Promise<ExecResult> => {
    calls.push({ command, args })
    return override?.(command, args) ?? orig(command, args)
  }
  return calls
}

// smb.conf + /etc/exports whose share paths match testpool/media's mountpoint
// (/testpool/media). `[archive]` and /srv/other are decoys on other paths.
const MEDIA_MOUNTPOINT = '/testpool/media'
const SMB_CONF = [
  '[global]',
  '\tworkgroup = WORKGROUP',
  '',
  '[media]',
  `\tpath = ${MEDIA_MOUNTPOINT}`,
  '\tread only = no',
  '',
  '[archive]',
  '\tpath = /testpool/archive',
  '',
].join('\n')
const EXPORTS = [
  `${MEDIA_MOUNTPOINT}  192.168.1.0/24(rw,sync,no_subtree_check)`,
  '/srv/other  *(ro,sync)',
  '',
].join('\n')

// own.5 c: the same directory spelled with a trailing slash, and a share one
// level BELOW the mountpoint — these two doors ask "exactly this path".
const SMB_CONF_SPELLINGS = [
  '[global]',
  '\tworkgroup = WORKGROUP',
  '',
  '[slashy]',
  `\tpath = ${MEDIA_MOUNTPOINT}/`,
  '',
  '[below]',
  `\tpath = ${MEDIA_MOUNTPOINT}/sub`,
  '',
].join('\n')

// A recursive name-only snapshot listing for the whole pool: testpool has one
// root snapshot, testpool/media has two, and the zvol has none. This is what
// the enriched flat feed tallies into `snapshotCount`.
const SNAPSHOTS_RECURSIVE = JSON.stringify({
  output_version: { command: 'zfs list', vers_major: 0, vers_minor: 1 },
  datasets: {
    'testpool@rootsnap': { name: 'testpool@rootsnap', type: 'SNAPSHOT', pool: 'testpool', properties: {} },
    'testpool/media@snap1': { name: 'testpool/media@snap1', type: 'SNAPSHOT', pool: 'testpool', properties: {} },
    'testpool/media@snap2': { name: 'testpool/media@snap2', type: 'SNAPSHOT', pool: 'testpool', properties: {} },
  },
})

/** The recursive snapshot-count command the enriched flat list issues. */
const SNAPSHOT_COUNT_ARGS = ['list', '-j', '-o', 'name', '-t', 'snapshot', '-r', '--', 'testpool']

describe('datasets routes', () => {
  let server: ReturnType<typeof createServer> | undefined
  let shareDir: string | undefined

  /**
   * Start a mock server wired to a temp smb.conf + /etc/exports whose share
   * paths point at testpool/media's mountpoint, so associatedShares resolves.
   */
  function startServerWithShares(): ReturnType<typeof createServer> {
    shareDir = mkdtempSync(join(tmpdir(), 'anas-ds-shares-'))
    const smbConfPath = join(shareDir, 'smb.conf')
    const exportsPath = join(shareDir, 'exports')
    writeFileSync(smbConfPath, SMB_CONF, 'utf8')
    writeFileSync(exportsPath, EXPORTS, 'utf8')
    process.env.ANAS_EXPORTS_PATH = exportsPath
    server = createServer({ mock: true, logger: false, smbConfPath })
    return server
  }

  /**
   * A server with this smb.conf and no exports file of its own (the seeded
   * mock exports share no testpool mountpoint).
   */
  function startServerWithSmbConf(smbConf: string): ReturnType<typeof createServer> {
    shareDir = mkdtempSync(join(tmpdir(), 'anas-ds-shares-'))
    const smbConfPath = join(shareDir, 'smb.conf')
    writeFileSync(smbConfPath, smbConf, 'utf8')
    server = createServer({ mock: true, logger: false, smbConfPath })
    return server
  }

  afterEach(async () => {
    await server?.close()
    server = undefined
    delete process.env.ANAS_EXPORTS_PATH
    if (shareDir) {
      rmSync(shareDir, { recursive: true, force: true })
      shareDir = undefined
    }
  })

  // --- GET list ----------------------------------------------------------
  describe('GET /v1/pools/:name/datasets', () => {
    it('returns the flat dataset list (filesystems + volumes)', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: Dataset[] }
      const names = data.map(d => d.name).sort()
      assert.deepEqual(names, ['testpool', 'testpool/media', 'testpool/vm-100-disk-0'])
    })

    it('returns 404 for a pool that does not exist', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({ method: 'GET', url: '/v1/pools/nosuchpool/datasets' })
      assert.equal(res.statusCode, 404)
      assert.equal(res.json().error.code, 'NOT_FOUND')
    })

    it('enriches each dataset with a snapshotCount from ONE recursive pass', async () => {
      server = createServer({ mock: true, logger: false })
      // Register the whole-pool recursive snapshot listing (exact-args fixtures
      // win over the command-only zfs fallback).
      const mock = (server as unknown as { executor: MockExecutor }).executor
      mock.addFixture({ command: '/usr/sbin/zfs', args: SNAPSHOT_COUNT_ARGS, result: { stdout: SNAPSHOTS_RECURSIVE, stderr: '', exitCode: 0 } })

      const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: Dataset[] }
      const byName = Object.fromEntries(data.map(d => [d.name, d]))
      assert.equal(byName['testpool/media'].snapshotCount, 2)
      assert.equal(byName.testpool.snapshotCount, 1)
      // A dataset with no snapshots simply omits the field (undefined).
      assert.equal(byName['testpool/vm-100-disk-0'].snapshotCount, undefined)
    })

    it('enriches datasets with sharedOver from the SMB/NFS share config (gathered once)', async () => {
      server = startServerWithShares()
      const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: Dataset[] }
      const byName = Object.fromEntries(data.map(d => [d.name, d]))
      // testpool/media is shared over both protocols (smb.conf [media] + exports).
      assert.deepEqual(byName['testpool/media'].sharedOver, ['smb', 'nfs'])
      // Unshared datasets omit the field entirely.
      assert.equal(byName.testpool.sharedOver, undefined)
      assert.equal(byName['testpool/vm-100-disk-0'].sharedOver, undefined)
    })

    // own.5 c: the list asks "serves EXACTLY this path" through
    // configPathKey — a trailing slash is spelling, not a second path, and a
    // share BELOW the mountpoint belongs to no row.
    it('lights sharedOver for a share written with a trailing slash, and a below share lights no row (own.5 c)', async () => {
      server = startServerWithSmbConf(SMB_CONF_SPELLINGS)
      const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: Dataset[] }
      const byName = Object.fromEntries(data.map(d => [d.name, d]))
      assert.deepEqual(byName['testpool/media'].sharedOver, ['smb'])
      for (const d of data) {
        if (d.name !== 'testpool/media')
          assert.equal(d.sharedOver, undefined, `${d.name} shares nothing on these paths`)
      }
    })

    it('omits enrichment fields when nothing matches (no snapshots, no shares on these paths)', async () => {
      // Default mock: the command-only zfs fallback returns empty for the
      // recursive snapshot listing, and the seeded smb.conf/exports share other
      // paths (/tank/*, /srv/nfs/*), none of them a testpool mountpoint — so
      // both optional fields stay absent.
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: Dataset[] }
      for (const d of data) {
        assert.equal(d.snapshotCount, undefined)
        assert.equal(d.sharedOver, undefined)
      }
    })

    it('leaves the share enrichment off the whole list when smb.conf is unreadable (an omitted field means unknown)', async () => {
      const s = startServerWithShares()
      // A directory where the file was: EISDIR. The list is fail-open, never a 503.
      await rm(join(shareDir!, 'smb.conf'))
      await mkdir(join(shareDir!, 'smb.conf'))
      const res = await s.inject({ method: 'GET', url: '/v1/pools/testpool/datasets' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: Dataset[] }
      for (const d of data)
        assert.equal(d.sharedOver, undefined, d.name)
    })
  })

  // --- GET detail --------------------------------------------------------
  describe('GET /v1/pools/:name/datasets/*path', () => {
    it('returns full detail with properties and mountpoint permissions', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/media' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: DatasetDetail }
      assert.equal(data.name, 'testpool/media')
      assert.equal(data.properties.compression, 'zstd')
      assert.equal(data.properties.recordsize, 128 * 1024)
      assert.deepEqual(data.permissions, { owner: 'root', group: 'root', mode: '755' })
      assert.deepEqual(data.associatedShares, [])
    })

    it('returns 404 for an unknown dataset', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/nope' })
      assert.equal(res.statusCode, 404)
      assert.equal(res.json().error.code, 'NOT_FOUND')
    })

    it('rejects a hostile pool name with 400 before any command (cr.12)', async () => {
      server = createServer({ mock: true, logger: false })
      const calls = recordCalls(server)
      const res = await server.inject({ method: 'GET', url: '/v1/pools/-x/datasets/media' })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR')
      assert.deepEqual(calls, [], 'an invalid pool name never reaches zfs')
    })

    it('lists SMB and NFS shares serving the dataset mountpoint (Epic 4.4)', async () => {
      server = startServerWithShares()
      const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/media' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: DatasetDetail }
      // Only shares on /testpool/media — [archive] and /srv/other are excluded.
      assert.deepEqual(data.associatedShares, [
        { protocol: 'smb', name: 'media' },
        { protocol: 'nfs', name: MEDIA_MOUNTPOINT },
      ])
    })

    // own.5 c: exact through sameConfigPath — `[slashy]` on
    // `/testpool/media/` IS this dataset's share; `[below]` one level under
    // it is not (this door asks "exactly"; the destroy door asks "at or under").
    it('associates a share written with a trailing slash and not one below (own.5 c)', async () => {
      server = startServerWithSmbConf(SMB_CONF_SPELLINGS)
      const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/media' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: DatasetDetail }
      assert.deepEqual(data.associatedShares, [{ protocol: 'smb', name: 'slashy' }])
    })

    it('answers 503 with the owner\'s sentence when smb.conf is there and unreadable', async () => {
      const s = startServerWithShares()
      // A directory where the file was: EISDIR. The detail's share list cannot guess.
      await rm(join(shareDir!, 'smb.conf'))
      await mkdir(join(shareDir!, 'smb.conf'))
      const res = await s.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/media' })
      assert.equal(res.statusCode, 503)
      const body = res.json() as { error: { code: string, message: string } }
      assert.equal(body.error.code, 'UNAVAILABLE')
      assert.match(body.error.message, /smb\.conf could not be read \(EISDIR\)\. Check the file, then try again\.$/)
    })

    it('answers 503 with the owner\'s sentence when /etc/exports is there and unreadable', async () => {
      const s = startServerWithShares()
      // A directory where the file was: EISDIR. The detail's share list cannot guess.
      await rm(join(shareDir!, 'exports'))
      await mkdir(join(shareDir!, 'exports'))
      const res = await s.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/media' })
      assert.equal(res.statusCode, 503)
      const body = res.json() as { error: { code: string, message: string } }
      assert.equal(body.error.code, 'UNAVAILABLE')
      assert.match(body.error.message, /\/exports could not be read \(EISDIR\)\. Check the file, then try again\.$/)
    })
  })

  // --- POST create -------------------------------------------------------
  describe('POST /v1/pools/:name/datasets', () => {
    it('returns 202 and completes for a new dataset', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'POST',
        url: '/v1/pools/testpool/datasets',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: 'projects', properties: { compression: 'lz4', quota: 1073741824 } }),
      })
      assert.equal(res.statusCode, 202)
      const body = res.json() as JobAccepted
      assert.equal(body.job.operation, 'zfs.create')
      const job = await waitForJob(server, body.job.id)
      assert.equal(job.status, 'completed')
    })

    it('returns 409 when the dataset already exists', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'POST',
        url: '/v1/pools/testpool/datasets',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: 'media' }),
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
    })

    it('rejects requests without identity headers', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'POST',
        url: '/v1/pools/testpool/datasets',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ path: 'projects' }),
      })
      assert.equal(res.statusCode, 401)
    })
  })

  // --- PUT update properties --------------------------------------------
  describe('PUT /v1/pools/:name/datasets/*path', () => {
    it('returns 202 and applies property changes', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/pools/testpool/datasets/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ properties: { compression: 'zstd', atime: false, quota: 0 } }),
      })
      assert.equal(res.statusCode, 202)
      const body = res.json() as JobAccepted
      assert.equal(body.job.operation, 'zfs.set')
      const job = await waitForJob(server, body.job.id)
      assert.equal(job.status, 'completed')
      const result = job.result as { applied: string[] }
      assert.ok(result.applied.includes('quota=none'))
      assert.ok(result.applied.includes('atime=off'))
    })

    it('returns 404 for an unknown dataset', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/pools/testpool/datasets/nope',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ properties: { compression: 'lz4' } }),
      })
      assert.equal(res.statusCode, 404)
    })

    it('rejects an empty property set', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/pools/testpool/datasets/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ properties: {} }),
      })
      assert.equal(res.statusCode, 400)
    })
  })

  // --- #43: a property edit is all-or-nothing ----------------------------
  //
  // The bug: a blanked "Record size" field sent recordsize=0, ZFS rejected it,
  // and because properties were applied one `zfs set` at a time the failure
  // landed AFTER the earlier properties were already written — a half-applied
  // edit the operator never asked for. Two guards: the value is refused at the
  // API boundary, and the apply is a single command either way.
  describe('PUT /v1/pools/:name/datasets/*path — all-or-nothing apply (#43)', () => {
    it('applies every property in ONE zfs set (no per-property sequence to fail halfway)', async () => {
      server = createServer({ mock: true, logger: false })
      const calls = recordCalls(server)

      const res = await server.inject({
        method: 'PUT',
        url: '/v1/pools/testpool/datasets/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ properties: { compression: 'zstd', recordsize: 1048576, atime: false, quota: 0 } }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')

      const sets = calls.filter(c => c.command === '/usr/sbin/zfs' && c.args[0] === 'set')
      assert.equal(sets.length, 1, 'exactly one zfs set carries the whole edit')
      assert.deepEqual(sets[0].args, [
        'set',
        '--',
        'compression=zstd',
        'recordsize=1048576',
        'quota=none',
        'atime=off',
        'testpool/media',
      ])
    })

    it('a rejected zfs set writes nothing — the job fails after a single attempt', async () => {
      server = createServer({ mock: true, logger: false })
      const calls = recordCalls(server, (command, args) =>
        command === '/usr/sbin/zfs' && args[0] === 'set'
          ? { stdout: '', stderr: 'cannot set property for \'testpool/media\': invalid property value', exitCode: 1 }
          : undefined)

      const res = await server.inject({
        method: 'PUT',
        url: '/v1/pools/testpool/datasets/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ properties: { compression: 'zstd', atime: false } }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed')
      assert.match(job.error!.message, /invalid property value/)
      assert.equal(calls.filter(c => c.command === '/usr/sbin/zfs' && c.args[0] === 'set').length, 1)
    })

    it('rejects a blanked record size (recordsize=0) at the boundary — nothing is applied', async () => {
      server = createServer({ mock: true, logger: false })
      const calls = recordCalls(server)

      const res = await server.inject({
        method: 'PUT',
        url: '/v1/pools/testpool/datasets/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ properties: { compression: 'zstd', recordsize: 0 } }),
      })
      assert.equal(res.statusCode, 400)
      assert.match(res.json().error.message, /recordsize/)
      // The 400 lands before the job exists, so the compression change that
      // would have gone first never happens.
      assert.equal(calls.filter(c => c.command === '/usr/sbin/zfs' && c.args[0] === 'set').length, 0)
    })

    it('rejects a recordsize that is not a power of two, and one out of range', async () => {
      server = createServer({ mock: true, logger: false })
      const put = (recordsize: number) => server!.inject({
        method: 'PUT',
        url: '/v1/pools/testpool/datasets/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ properties: { recordsize } }),
      })
      assert.equal((await put(100000)).statusCode, 400) // not a power of two
      assert.equal((await put(256)).statusCode, 400) // below the 512 floor
      assert.equal((await put(32 * 1024 * 1024)).statusCode, 400) // above the 16M ceiling
      assert.equal((await put(131072)).statusCode, 202) // 128K is fine
    })

    it('rejects recordsize=0 on create too (same shared constraint)', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'POST',
        url: '/v1/pools/testpool/datasets',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: 'projects', properties: { recordsize: 0 } }),
      })
      assert.equal(res.statusCode, 400)
    })
  })
  // --- DELETE destroy ----------------------------------------------------
  describe('DELETE /v1/pools/:name/datasets/*path', () => {
    it('returns 409 CONFIRMATION_REQUIRED with a confirm code when unconfirmed', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'DELETE',
        url: '/v1/pools/testpool/datasets/media',
        headers: IDENTITY_HEADERS,
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
      assert.ok(res.headers['x-anas-confirm-code'])
    })

    it('cr.37: recursive IS in the signature — a code minted without it is 409 CONFIRM_SCOPE_CHANGED naming it; the matching code proceeds', async () => {
      server = createServer({ mock: true, logger: false })
      // Challenge WITHOUT recursive...
      const first = await server.inject({
        method: 'DELETE',
        url: '/v1/pools/testpool/datasets/media',
        headers: IDENTITY_HEADERS,
      })
      assert.equal(first.statusCode, 409)
      const code = first.headers['x-anas-confirm-code'] as string
      // ...then resend WITH recursive=true: the code was minted for another
      // request (the confirm window re-challenges in place instead, cr.44).
      const res = await server.inject({
        method: 'DELETE',
        url: '/v1/pools/testpool/datasets/media?recursive=true',
        headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code },
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFIRM_SCOPE_CHANGED')
      assert.deepEqual(res.json().error.changed, ['recursive'])
      assert.equal(res.json().error.message, 'You confirmed with recursive off; this request has recursive on — confirm again')
      // The fresh code it carries confirms exactly that request.
      const again = await server.inject({
        method: 'DELETE',
        url: '/v1/pools/testpool/datasets/media?recursive=true',
        headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': res.headers['x-anas-confirm-code'] as string },
      })
      assert.equal(again.statusCode, 202, again.body)
      const body = again.json() as JobAccepted
      assert.equal(body.job.operation, 'zfs.destroy')
      const job = await waitForJob(server, body.job.id)
      assert.equal(job.status, 'completed')
    })

    it('returns 404 for a dataset that does not exist', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'DELETE',
        url: '/v1/pools/testpool/datasets/nope',
        headers: IDENTITY_HEADERS,
      })
      assert.equal(res.statusCode, 404)
    })

    it('warns that associated shares will break (Epic 4.4) — as reference advisories since cr5.dr', async () => {
      server = startServerWithShares()
      const res = await server.inject({
        method: 'DELETE',
        url: '/v1/pools/testpool/datasets/media',
        headers: IDENTITY_HEADERS,
      })
      assert.equal(res.statusCode, 409)
      const warnings = res.json().error.warnings as string[]
      // The old line (`2 share(s) serve this dataset ('smb:media', ...)`)
      // is gone: the share and the export now arrive as the SAME reference
      // advisories the pool door says, with "this dataset".
      assert.ok(warnings.includes(`SMB share 'media' serves '${MEDIA_MOUNTPOINT}', which is a path on this dataset, and will stop working`), warnings.join(' | '))
      assert.ok(warnings.includes(`NFS export '${MEDIA_MOUNTPOINT}' serves a path on this dataset and will stop working`), warnings.join(' | '))
      assert.ok(!warnings.some(w => w.includes('serve this dataset')), `the old sentence is gone: ${warnings.join(' | ')}`)
    })
  })

  // --- POST clone (plain 202, no confirmation) — Epic 5.7 ----------------
  describe('POST …/snapshots/:snap/clone', () => {
    it('returns 202 and issues zfs clone testpool/media@snap1 <target>', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'POST',
        url: '/v1/pools/testpool/datasets/media/snapshots/snap1/clone',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ target: 'testpool/restored' }),
      })
      assert.equal(res.statusCode, 202)
      assert.equal(res.headers['x-anas-confirm-code'], undefined)
      const body = res.json() as JobAccepted
      assert.equal(body.job.operation, 'zfs.clone')
      const job = await waitForJob(server, body.job.id)
      assert.equal(job.status, 'completed')
      const result = job.result as { cloned: string, target: string }
      assert.equal(result.cloned, 'testpool/media@snap1')
      assert.equal(result.target, 'testpool/restored')
    })

    it('returns 404 for an unknown snapshot', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'POST',
        url: '/v1/pools/testpool/datasets/media/snapshots/nope/clone',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ target: 'testpool/restored' }),
      })
      assert.equal(res.statusCode, 404)
      assert.equal(res.json().error.code, 'NOT_FOUND')
    })

    it('returns 409 when the target dataset already exists', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'POST',
        url: '/v1/pools/testpool/datasets/media/snapshots/snap1/clone',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ target: 'testpool/media' }),
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
    })

    it('returns 400 for an invalid target name', async () => {
      server = createServer({ mock: true, logger: false })
      const res = await server.inject({
        method: 'POST',
        url: '/v1/pools/testpool/datasets/media/snapshots/snap1/clone',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ target: '/bad//name' }),
      })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR')
    })
  })
})

// --- PVE footprint ownership (story pvepool.1) ---------------------------
// The fixture set: a BARE zfspool storage on `testpool` (the pool root is the
// storage root), so `testpool` itself and `testpool/vm-100-disk-0` are owned
// (storage-root / guest-volume) and `testpool/media` is the sibling this story
// exists to unlock.
describe('PVE footprint ownership (pvepool.1)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string
  let prevCfg: string | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ds-pve-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    await writeFile(join(dir, 'storage.cfg'), 'zfspool: local-zfs\n\tpool testpool\n\tcontent images,rootdir\n\n', 'utf8')
    process.env.ANAS_STORAGE_CFG = join(dir, 'storage.cfg')
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    await rm(dir, { recursive: true, force: true })
    if (prevCfg === undefined)
      delete process.env.ANAS_STORAGE_CFG
    else
      process.env.ANAS_STORAGE_CFG = prevCfg
  })

  it('GET list stamps `pve` on OWNED rows only — the sibling carries no field', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets' })
    assert.equal(res.statusCode, 200)
    const { data } = res.json() as { data: Dataset[] }
    const byName = new Map(data.map(d => [d.name, d]))
    assert.equal(byName.get('testpool')?.pve?.kind, 'storage-root')
    assert.match(byName.get('testpool')?.pve?.reason ?? '', /local-zfs/)
    assert.match(byName.get('testpool')?.pve?.reason ?? '', /testpool/)
    assert.equal(byName.get('testpool/vm-100-disk-0')?.pve?.kind, 'guest-volume')
    // The sibling this story exists to unlock: NO field means manageable.
    assert.equal(byName.get('testpool/media')?.pve, undefined)
  })

  // pvepool.1 review fix 3: OWNED rows also carry `childrenManageable` —
  // whether ANAS may still create/manage DIRECT children of the owned dataset.
  it('OWNED rows carry childrenManageable — true on the storage root, false inside a guest volume', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets' })
    assert.equal(res.statusCode, 200)
    const { data } = res.json() as { data: Dataset[] }
    const byName = new Map(data.map(d => [d.name, d]))
    // Bare-pool storage root: a non-guest child of it sits OUTSIDE the footprint.
    assert.equal(byName.get('testpool')?.pve?.childrenManageable, true)
    // A guest volume's children are guest volumes too (subtree inheritance).
    assert.equal(byName.get('testpool/vm-100-disk-0')?.pve?.childrenManageable, false)
    // The UNOWNED sibling carries no `pve` — and so no childrenManageable.
    assert.equal(byName.get('testpool/media')?.pve?.childrenManageable, undefined)
  })

  it('the naming guard refuses a guest-named child of the storage root (400, backstop)', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: 'vm-101-disk-1' }),
    })
    assert.equal(res.statusCode, 400)
    // The sentence names the storage AND the dataset.
    assert.match(res.json().error.message, /local-zfs/)
    assert.match(res.json().error.message, /testpool\/vm-101-disk-1/)
    assert.match(res.json().error.message, /guest disk/)
  })

  it('a plain child of the storage root IS created — the whole point of the story', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: 'media2' }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })

  it('creating INSIDE a guest volume is refused with the ownership reason', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: 'vm-100-disk-0/inner' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /owns testpool\/vm-100-disk-0\/inner/)
  })

  it('properties on an OWNED dataset are refused with the ownership reason', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/datasets/vm-100-disk-0',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ properties: { compression: 'lz4' } }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /guest volume/)
  })

  it('destroying an OWNED dataset is refused before the confirm gate', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'DELETE',
      url: '/v1/pools/testpool/datasets/vm-100-disk-0',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /guest volume/)
  })

  // pvepool.1 review fixes: chown/chmod -R and setfacl -R are exactly as much
  // PVE's territory as a destroy — an OWNED dataset is view-only for the
  // permissions and access writers too. Asked BEFORE the dataset read (an
  // owned VOLUME would otherwise come back 409 "no mountpoint" / 404 "not a
  // mounted filesystem", not the ownership reason).
  // Ownership-guard tests for setPermissions are covered by the equivalent
  // setAccess tests below; see 'setAccess on an OWNED dataset is refused…' and
  // 'setAccess on the sibling proceeds past the guard'.

  it('setAccess on an OWNED dataset is refused with the ownership reason', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/datasets/vm-100-disk-0/access',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ entries: [{ kind: 'owner', level: 'read-write' }] }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.equal(res.json().error.reason, 'pve-managed')
    assert.match(res.json().error.message, /local-zfs/)
    assert.match(res.json().error.message, /testpool\/vm-100-disk-0/)
    assert.match(res.json().error.message, /guest volume/)
  })

  it('setAccess on the sibling proceeds past the guard', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/datasets/media/access',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({
        entries: [
          { kind: 'owner', level: 'read-write' },
          { kind: 'owning-group', level: 'read' },
          { kind: 'everyone', level: 'none' },
        ],
      }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })

  // Snapshot verbs under an OWNED dataset. The default mock knows no snapshots
  // under the guest volume, so each case below registers the one it needs.
  const GUEST_SNAP = JSON.stringify({
    datasets: {
      'testpool/vm-100-disk-0@vm-snap': {
        name: 'testpool/vm-100-disk-0@vm-snap',
        type: 'SNAPSHOT',
        pool: 'testpool',
        properties: {},
      },
    },
  })

  function guestVolumeWithSnapshot(): void {
    server = createServer({ mock: true, logger: false })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    mock.addFixture({ command: '/usr/sbin/zfs', args: zfsSnapshotDetailArgs('testpool/vm-100-disk-0'), result: { stdout: GUEST_SNAP, stderr: '', exitCode: 0 } })
  }

  // pvepool.1 review fixes (the missing unit test): snapshot CREATE is a
  // mutation like every other verb — an OWNED dataset refuses with the reason,
  // before the 409 already-exists check has anything to say about it.
  it('creating a snapshot on an OWNED dataset is refused with the ownership reason', async () => {
    guestVolumeWithSnapshot()
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets/vm-100-disk-0/snapshots',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'pre-upgrade' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /local-zfs/)
    assert.match(res.json().error.message, /testpool\/vm-100-disk-0/)
    assert.match(res.json().error.message, /guest volume/)
  })

  it('renaming a snapshot of an OWNED dataset is refused with the ownership reason', async () => {
    guestVolumeWithSnapshot()
    const res = await server!.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/datasets/vm-100-disk-0/snapshots/vm-snap',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ newName: 'renamed' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /guest volume/)
  })

  it('rolling back an OWNED dataset is refused before the confirm gate (409 PVE_MANAGED, cr.47b)', async () => {
    guestVolumeWithSnapshot()
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets/vm-100-disk-0/snapshots/vm-snap/rollback',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /guest volume/)
    assert.equal(res.headers['x-anas-confirm-code'], undefined)
  })

  it('destroying a snapshot of an OWNED dataset is refused with the ownership reason', async () => {
    guestVolumeWithSnapshot()
    const res = await server!.inject({
      method: 'DELETE',
      url: '/v1/pools/testpool/datasets/vm-100-disk-0/snapshots/vm-snap',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /guest volume/)
  })

  it('cloning OUT of an OWNED dataset is refused with the ownership reason', async () => {
    guestVolumeWithSnapshot()
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets/vm-100-disk-0/snapshots/vm-snap/clone',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ target: 'testpool/restored' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /guest volume/)
  })

  it('the same snapshot verbs on the sibling pass the guard — rename', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/datasets/media/snapshots/snap1',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ newName: 'renamed' }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed')
    assert.equal((job.result as { to: string }).to, 'testpool/media@renamed')
  })

  it('the same snapshot verbs on the sibling pass the guard — rollback (challenge, then 202)', async () => {
    server = createServer({ mock: true, logger: false })
    const first = await server.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets/media/snapshots/snap1/rollback',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(first.statusCode, 409)
    assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED')
    const code = first.headers['x-anas-confirm-code'] as string
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets/media/snapshots/snap1/rollback',
      headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code },
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed')
  })

  it('the same snapshot verbs on the sibling pass the guard — destroy (plain 202)', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'DELETE',
      url: '/v1/pools/testpool/datasets/media/snapshots/snap1',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(res.statusCode, 202)
    assert.equal(res.headers['x-anas-confirm-code'], undefined)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed')
    assert.equal((job.result as { destroyed: string }).destroyed, 'testpool/media@snap1')
  })
})

// --- pvepool.1 review fix 2: recursive verbs vs a NESTED PVE storage -------

/** One `zfs list -j` dataset row — minimal, but everything parseZfsList reads. */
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

// The nested-storage shape: the zfspool storage is registered on
// `testpool/x/data`, so `testpool/x` itself is NOT owned — but a recursive
// verb on it would sweep the storage root and its guest disk.
const NESTED_LIST = JSON.stringify({
  output_version: { command: 'zfs list', vers_major: 0, vers_minor: 1 },
  datasets: Object.fromEntries([
    datasetRow('testpool', 'FILESYSTEM'),
    datasetRow('testpool/x', 'FILESYSTEM'),
    datasetRow('testpool/x/data', 'FILESYSTEM'),
    datasetRow('testpool/x/data/vm-100-disk-0', 'VOLUME'),
    datasetRow('testpool/x/media', 'FILESYSTEM'),
  ]),
})

describe('recursive verbs over a NESTED PVE storage (review fix 2)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string
  let prevCfg: string | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ds-nested-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    await writeFile(join(dir, 'storage.cfg'), 'zfspool: local-zfs\n\tpool testpool/x/data\n\tcontent images,rootdir\n\n', 'utf8')
    process.env.ANAS_STORAGE_CFG = join(dir, 'storage.cfg')
    server = createServer({ mock: true, logger: false })
    // Answer ONLY the pool dataset list with the nested fixture — the
    // first-registered exact fixture (the default zfsList) would otherwise win.
    const mock = (server as unknown as { executor: MockExecutor }).executor
    const listArgs = zfsListArgs('testpool').join(' ')
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/sbin/zfs' && args.join(' ') === listArgs)
        return { stdout: NESTED_LIST, stderr: '', exitCode: 0 }
      // ident.1: every dataset here has a guid (the destroy confirm binds it).
      if (command === '/usr/sbin/zfs' && args.slice(0, 5).join(' ') === 'get -H -o value guid')
        return { stdout: `${guidOf(args.at(-1)!)}\n`, stderr: '', exitCode: 0 }
      return orig(command, args)
    }
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    await rm(dir, { recursive: true, force: true })
    if (prevCfg === undefined)
      delete process.env.ANAS_STORAGE_CFG
    else
      process.env.ANAS_STORAGE_CFG = prevCfg
  })

  it('non-recursive destroy of the unowned parent behaves as before (confirm gate, not the ownership refusal)', async () => {
    const res = await server!.inject({
      method: 'DELETE',
      url: '/v1/pools/testpool/datasets/x',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
  })

  it('recursive destroy of the unowned parent is refused, naming the owned descendant', async () => {
    const res = await server!.inject({
      method: 'DELETE',
      url: '/v1/pools/testpool/datasets/x?recursive=true',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(res.statusCode, 409)
    const { error } = res.json() as { error: { code: string, message: string } }
    assert.equal(error.code, 'PVE_MANAGED')
    assert.match(error.message, /Destroy of 'testpool\/x' would include testpool\/x\/data/)
    assert.match(error.message, /local-zfs/)
  })

  it('recursive destroy of the sibling passes the guard (confirm gate)', async () => {
    const res = await server!.inject({
      method: 'DELETE',
      url: '/v1/pools/testpool/datasets/x/media?recursive=true',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
  })

  it('a recursive snapshot of the unowned parent is refused, naming the owned descendant', async () => {
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets/x/snapshots',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'snap1', recursive: true }),
    })
    assert.equal(res.statusCode, 409)
    const { error } = res.json() as { error: { code: string, message: string } }
    assert.equal(error.code, 'PVE_MANAGED')
    assert.match(error.message, /Recursive snapshot of 'testpool\/x' would include testpool\/x\/data/)
  })

  it('a recursive snapshot of the sibling passes the guard (202)', async () => {
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets/x/media/snapshots',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'snap1', recursive: true }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })
})

// --- pvepool.1 review fix 4: a FAILED pool list probe refuses the recursive
// verb instead of reading as "no descendants" --------------------------------

describe('recursive verbs with a FAILED pool list probe (review fix 4)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string
  let prevCfg: string | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ds-failprobe-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    // storage.cfg ABSENT (fail-open): the probe failure is the only question —
    // no ownership verdict is even reachable behind it.
    process.env.ANAS_STORAGE_CFG = join(dir, 'absent-storage.cfg')
    server = createServer({ mock: true, logger: false })
    // The pool list RAN and failed: a recursive verb must refuse with the
    // unlisted-descendants sentence, not 404 into a guess.
    recordCalls(server, (command, args) => {
      if (command === '/usr/sbin/zfs' && args.join(' ') === zfsListArgs('testpool').join(' '))
        return { stdout: '', stderr: 'zfs list: cannot open pool: No such pool', exitCode: 1 }
      return undefined
    })
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    await rm(dir, { recursive: true, force: true })
    if (prevCfg === undefined)
      delete process.env.ANAS_STORAGE_CFG
    else
      process.env.ANAS_STORAGE_CFG = prevCfg
  })

  it('a recursive destroy is refused with the unlisted-descendants sentence', async () => {
    const res = await server!.inject({
      method: 'DELETE',
      url: '/v1/pools/testpool/datasets/x?recursive=true',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(res.statusCode, 400)
    const { error } = res.json() as { error: { code: string, message: string } }
    assert.equal(error.code, 'VALIDATION_ERROR')
    assert.match(error.message, /Could not list descendants of 'testpool\/x'/)
    assert.match(error.message, /refusing the recursive destroy/)
  })

  it('a NON-recursive destroy keeps its vanished-target 404 (unchanged behaviour)', async () => {
    const res = await server!.inject({
      method: 'DELETE',
      url: '/v1/pools/testpool/datasets/x',
      headers: IDENTITY_HEADERS,
    })
    assert.equal(res.statusCode, 404)
    assert.equal(res.json().error.code, 'NOT_FOUND')
  })

  it('a recursive snapshot is refused with the unlisted-descendants sentence', async () => {
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets/x/snapshots',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'snap1', recursive: true }),
    })
    assert.equal(res.statusCode, 400)
    const { error } = res.json() as { error: { code: string, message: string } }
    assert.equal(error.code, 'VALIDATION_ERROR')
    assert.match(error.message, /Could not list descendants of 'testpool\/x'/)
    assert.match(error.message, /refusing the recursive snapshot/)
  })

  it('a NON-recursive snapshot keeps its vanished-target 404 (unchanged behaviour)', async () => {
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets/x/snapshots',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'snap1' }),
    })
    assert.equal(res.statusCode, 404)
    assert.equal(res.json().error.code, 'NOT_FOUND')
  })
})

// --- pvepool.1 review fix 1: unreadable storage.cfg fails CLOSED ------------

describe('unreadable storage.cfg fails closed (review fix 1)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string
  let prevCfg: string | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ds-eisdir-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    // The env override points at a DIRECTORY: readFile rejects with EISDIR —
    // any non-ENOENT failure stands in for pmxcfs (/etc/pve) being down.
    process.env.ANAS_STORAGE_CFG = dir
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    await rm(dir, { recursive: true, force: true })
    if (prevCfg === undefined)
      delete process.env.ANAS_STORAGE_CFG
    else
      process.env.ANAS_STORAGE_CFG = prevCfg
  })

  it('a dataset create is refused with the unreadable reason (400 VALIDATION_ERROR)', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: 'media2' }),
    })
    assert.equal(res.statusCode, 400)
    const { error } = res.json() as { error: { code: string, message: string } }
    assert.equal(error.code, 'VALIDATION_ERROR')
    assert.match(error.message, /PVE storage configuration is unreadable/)
    assert.match(error.message, /pool 'testpool' is treated as PVE's until it can be read/)
  })

  it('the tree stamps `pve` on EVERY node with the unreadable reason — reads work, mutations refuse', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({ method: 'GET', url: '/v1/pools/testpool/datasets' })
    assert.equal(res.statusCode, 200)
    const { data } = res.json() as { data: Dataset[] }
    assert.ok(data.length > 0)
    for (const d of data) {
      assert.equal(d.pve?.kind, 'config-unreadable', d.name)
      assert.match(d.pve?.reason ?? '', /unreadable/)
      // Nothing can be judged, so no node's children are manageable either.
      assert.equal(d.pve?.childrenManageable, false, d.name)
    }
  })
})

/** A stable fake guid per dataset name (ident.1 harnesses). */
function guidOf(name: string): string {
  let h = 7n
  for (const ch of name)
    h = (h * 131n + BigInt(ch.charCodeAt(0))) % 18446744073709551557n
  return h.toString()
}

describe('ident.1 — recursive permission changes stop at PVE descendants (audit #20)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string
  let prevCfg: string | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ds-ident1-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    await writeFile(join(dir, 'storage.cfg'), 'zfspool: local-zfs\n\tpool testpool/x/data\n\tcontent images,rootdir\n\n', 'utf8')
    process.env.ANAS_STORAGE_CFG = join(dir, 'storage.cfg')
    server = createServer({ mock: true, logger: false })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    const listArgs = zfsListArgs('testpool').join(' ')
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/sbin/zfs' && args.join(' ') === listArgs)
        return { stdout: NESTED_LIST, stderr: '', exitCode: 0 }
      return orig(command, args)
    }
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    await rm(dir, { recursive: true, force: true })
    if (prevCfg === undefined)
      delete process.env.ANAS_STORAGE_CFG
    else
      process.env.ANAS_STORAGE_CFG = prevCfg
  })

  const put = (url: string, body: unknown) => server!.inject({
    method: 'PUT',
    url,
    headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  })

  it('a recursive access change (applyToExisting) over the same tree → 409 PVE_MANAGED naming it (cr.47b)', async () => {
    const res = await put('/v1/pools/testpool/datasets/x/access', { owner: 'root', applyToExisting: true })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /would include testpool\/x\/data/)
  })
})

describe('ident.1 — reserved segments, the router\'s dataset-first reading, and stable-id confirms', () => {
  let server: ReturnType<typeof createServer> | undefined
  let calls: { command: string, args: string[] }[] = []
  /** Per-test overrides: argv (space-joined) → a sequence of results (the last repeats). */
  let answers: Map<string, ExecResult[]>

  const LEGACY = 'testpool/snapshots/x'
  const LEGACY_LIST = JSON.stringify({
    output_version: { command: 'zfs list', vers_major: 0, vers_minor: 1 },
    datasets: Object.fromEntries([
      datasetRow('testpool', 'FILESYSTEM'),
      datasetRow('testpool/media', 'FILESYSTEM'),
      datasetRow('testpool/snapshots', 'FILESYSTEM'),
      datasetRow(LEGACY, 'FILESYSTEM'),
    ]),
  })
  const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', exitCode: 0 })

  beforeEach(() => {
    server = createServer({ mock: true, logger: false })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    const orig = mock.exec.bind(mock)
    calls = []
    answers = new Map([
      [zfsListArgs('testpool').join(' '), [ok(LEGACY_LIST)]],
      [`list -H -o name -t filesystem,volume -- ${LEGACY}`, [ok(`${LEGACY}\n`)]],
      [`list -H -o name -t filesystem,volume -- testpool/snapshots`, [ok('testpool/snapshots\n')]],
      [`get -H -o value guid -- ${LEGACY}`, [ok('31337\n')]],
    ])
    mock.exec = async (command: string, args: string[]) => {
      calls.push({ command, args })
      const seq = command === '/usr/sbin/zfs' ? answers.get(args.join(' ')) : undefined
      if (seq)
        return seq.length > 1 ? seq.shift()! : seq[0]
      return orig(command, args)
    }
  })

  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  it('DELETE of an EXISTING dataset named <pool>/snapshots/x destroys the dataset (confirm-gated), never a snapshot', async () => {
    const first = await server!.inject({ method: 'DELETE', url: '/v1/pools/testpool/datasets/snapshots/x', headers: IDENTITY_HEADERS })
    assert.equal(first.statusCode, 409)
    assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED')
    const res = await server!.inject({ method: 'DELETE', url: '/v1/pools/testpool/datasets/snapshots/x', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    const destroys = calls.filter(c => c.command === '/usr/sbin/zfs' && c.args[0] === 'destroy').map(c => c.args.join(' '))
    assert.deepEqual(destroys, [`destroy -- ${LEGACY}`])
    assert.ok(!destroys.some(d => d.includes('@')), 'no snapshot destroyed')
  })

  it('GET of that dataset reads the dataset; a path naming NO dataset is still the snapshot route', async () => {
    const detail = await server!.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/snapshots/x', headers: IDENTITY_HEADERS })
    assert.ok(calls.some(c => c.args.join(' ') === `get -j all -- ${LEGACY}`), 'read as the dataset')
    assert.notEqual(detail.statusCode, 500)
    calls = []
    await server!.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/media/snapshots', headers: IDENTITY_HEADERS })
    assert.ok(calls.some(c => c.args.join(' ') === zfsSnapshotDetailArgs('testpool/media').join(' ')), 'the snapshot list of testpool/media')
  })

  it('a snapshot route on a legacy dataset resolves to the split whose dataset exists', async () => {
    answers.set(zfsSnapshotDetailArgs(LEGACY).join(' '), [ok(JSON.stringify({ output_version: { command: 'zfs list', vers_major: 0, vers_minor: 1 }, datasets: {} }))])
    const res = await server!.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/snapshots/x/snapshots', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200, res.body)
    assert.ok(calls.some(c => c.args.join(' ') === zfsSnapshotDetailArgs(LEGACY).join(' ')))
  })

  it('create refuses a reserved segment (400), names it', async () => {
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/pools/testpool/datasets',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: 'media/snapshots' }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /'snapshots' is reserved/)
  })

  it('rollback: a snapshot taken after the challenge → the resend is 409 IDENTITY_MISMATCH and nothing rolls back', async () => {
    const ids = 'list -t snapshot -Hp -o name,createtxg -d 1 -- testpool/media'
    answers.set(ids, [
      ok('testpool/media@snap1\t120\ntestpool/media@snap2\t240\n'),
      ok('testpool/media@snap1\t120\ntestpool/media@snap2\t240\ntestpool/media@late\t300\n'),
    ])
    const url = '/v1/pools/testpool/datasets/media/snapshots/snap1/rollback'
    const first = await server!.inject({ method: 'POST', url, headers: IDENTITY_HEADERS })
    assert.equal(first.statusCode, 409)
    const res = await server!.inject({ method: 'POST', url, headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'IDENTITY_MISMATCH')
    assert.match(res.json().error.message, /snapshot createtxg 120, newest snapshot createtxg 240 at the confirmation, snapshot createtxg 120, newest snapshot createtxg 300 now/)
    assert.ok(res.headers['x-anas-confirm-code'])
    assert.equal(calls.find(c => c.args[0] === 'rollback'), undefined)
  })

  it('DELETE <pool>/snapshots/old: ZFS says the dataset does not exist → the snapshot route (destroys <pool>@old)', async () => {
    answers.set('list -H -o name -t filesystem,volume -- testpool/snapshots/old', [{ stdout: '', stderr: 'cannot open \'testpool/snapshots/old\': dataset does not exist\n', exitCode: 1 }])
    const res = await server!.inject({ method: 'DELETE', url: '/v1/pools/testpool/datasets/snapshots/old', headers: IDENTITY_HEADERS })
    // The snapshot route answered (the mock pool has no such snapshot).
    assert.equal(res.statusCode, 404, res.body)
    assert.match(res.json().error.message, /Snapshot 'testpool@old' not found/)
  })

  it('DELETE <pool>/snapshots/old: a FAILED lookup (not "does not exist") → 503, never the snapshot route', async () => {
    answers.set('list -H -o name -t filesystem,volume -- testpool/snapshots/old', [{ stdout: '', stderr: 'internal error: Input/output error\n', exitCode: 1 }])
    const res = await server!.inject({ method: 'DELETE', url: '/v1/pools/testpool/datasets/snapshots/old', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 503)
    assert.equal(res.json().error.code, 'UNAVAILABLE')
    assert.match(res.json().error.message, /Could not resolve the path 'testpool\/snapshots\/old'.*Input\/output error/)
    assert.equal(calls.find(c => c.args[0] === 'destroy'), undefined, 'nothing destroyed')
  })

  it('GET/PUT/POST on a path whose lookup fails → 503, no fall-through', async () => {
    const suspended: ExecResult = { stdout: '', stderr: 'pool I/O is currently suspended\n', exitCode: 1 }
    answers.set('list -H -o name -t filesystem,volume -- testpool/snapshots/old', [suspended])
    answers.set('list -H -o name -t filesystem,volume -- testpool/snapshots/old/rollback', [suspended])
    const get = await server!.inject({ method: 'GET', url: '/v1/pools/testpool/datasets/snapshots/old', headers: IDENTITY_HEADERS })
    assert.equal(get.statusCode, 503, get.body)
    const put = await server!.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/datasets/snapshots/old',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'renamed' }),
    })
    assert.equal(put.statusCode, 503, put.body)
    const post = await server!.inject({ method: 'POST', url: '/v1/pools/testpool/datasets/snapshots/old/rollback', headers: IDENTITY_HEADERS })
    assert.equal(post.statusCode, 503, post.body)
    assert.equal(calls.find(c => c.args[0] === 'rename' || c.args[0] === 'rollback'), undefined)
  })

  it('dataset destroy: the guid cannot be read at the gate → 409 CONFLICT, no confirm code, nothing destroyed', async () => {
    answers.set(`get -H -o value guid -- ${LEGACY}`, [{ stdout: '', stderr: 'internal error: Input/output error', exitCode: 1 }])
    const res = await server!.inject({ method: 'DELETE', url: '/v1/pools/testpool/datasets/snapshots/x', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.match(res.json().error.message, /Could not read the guid of dataset 'testpool\/snapshots\/x' — refusing a destroy that cannot be bound to it/)
    assert.equal(res.headers['x-anas-confirm-code'], undefined)
    assert.equal(calls.find(c => c.args[0] === 'destroy'), undefined)
  })

  it('dataset destroy: the guid cannot be read when the job runs → job fails IDENTITY_MISMATCH (unreadable), nothing destroyed', async () => {
    answers.set(`get -H -o value guid -- ${LEGACY}`, [ok('7\n'), ok('7\n'), { stdout: '', stderr: 'cannot open: dataset does not exist', exitCode: 1 }])
    const first = await server!.inject({ method: 'DELETE', url: '/v1/pools/testpool/datasets/snapshots/x', headers: IDENTITY_HEADERS })
    const res = await server!.inject({ method: 'DELETE', url: '/v1/pools/testpool/datasets/snapshots/x', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error?.code, 'IDENTITY_MISMATCH')
    assert.match(job.error?.message ?? '', /guid 7 at the confirmation, unreadable now/)
    assert.equal(calls.find(c => c.args[0] === 'destroy'), undefined)
  })

  it('dataset destroy: the guid changed while the job was queued → job fails IDENTITY_MISMATCH, nothing destroyed', async () => {
    answers.set(`get -H -o value guid -- ${LEGACY}`, [ok('1\n'), ok('1\n'), ok('2\n')])
    const first = await server!.inject({ method: 'DELETE', url: '/v1/pools/testpool/datasets/snapshots/x', headers: IDENTITY_HEADERS })
    const res = await server!.inject({ method: 'DELETE', url: '/v1/pools/testpool/datasets/snapshots/x', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error?.code, 'IDENTITY_MISMATCH')
    assert.equal(calls.find(c => c.args[0] === 'destroy'), undefined)
  })
})
