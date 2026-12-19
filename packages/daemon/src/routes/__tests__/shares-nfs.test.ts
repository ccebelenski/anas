import type { Job, JobAccepted, NfsExport } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { mockFixtures } from '../../fixtures/loader.js'
import { createServer } from '../../server.js'
import { sharePathProbeArgs } from '../../services/share-path.js'
import { settleJobs } from './settle-jobs.js'

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

const FIXTURE = [
  '# ANAS-managed NFS exports',
  '',
  '/srv/nfs/media    192.168.1.0/24(rw,sync,no_subtree_check) 10.0.0.5(ro,sync)',
  '/srv/nfs/backups  *(ro,sync,no_subtree_check,root_squash)',
  '',
  '# hand-maintained — leave alone',
  '/export/legacy\t\tnfsclient.example.com(rw,async,no_root_squash)',
  '',
].join('\n')

/** The `zfs list` argv services/source-guard.ts reads its mount facts with. */
const ZFS_MOUNT_FACT_ARGS = ['list', '-H', '-p', '-t', 'filesystem', '-o', 'name,mountpoint,canmount,mounted']

/** cr5.sp: the sentence for a path on a configured ZFS dataset that is not mounted. */
const NOT_MOUNTED_SENTENCE = '/tank/media is the mountpoint of ZFS dataset tank/media but not mounted. Clients are served what is at the path now, not this storage, and anything written through the share lands there instead. The share is right again once its storage is mounted there.'

/** %2F-encode a path so it rides in a single URL segment. */
function enc(path: string): string {
  return encodeURIComponent(path)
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

describe('nfs export routes', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string
  let exportsPath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-nfs-'))
    exportsPath = join(dir, 'exports')
    await writeFile(exportsPath, FIXTURE)
    process.env.ANAS_EXPORTS_PATH = exportsPath
    server = createServer({ mock: true, logger: false })
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    delete process.env.ANAS_EXPORTS_PATH
    await rm(dir, { recursive: true, force: true })
  })

  // --- GET list ----------------------------------------------------------
  describe('GET /v1/shares/nfs', () => {
    it('lists all exports in the file (incl. hand-maintained ones)', async () => {
      const res = await server!.inject({ method: 'GET', url: '/v1/shares/nfs' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: NfsExport[] }
      assert.deepEqual(data.map(e => e.path), ['/srv/nfs/media', '/srv/nfs/backups', '/export/legacy'])
    })

    it('reports each export\'s path check through the executor: exists, missing, not answering (cr.35)', async () => {
      // The answers are the captured `timeout 2 stat -f` cases
      // (mounts/stat-f-exit-codes.txt); before cr.35 this was a statSync on
      // the daemon's event loop, which a dead hard NFS mount froze.
      const livePath = join(dir, 'live')
      const hungPath = '/mnt/anas-nfs/export'
      await writeFile(exportsPath, [
        `${livePath} 10.0.0.0/24(rw,sync)`,
        '/does/not/exist *(ro,sync)',
        `${hungPath} *(ro,sync)`,
        '',
      ].join('\n'))
      const mock = (server as unknown as { executor: MockExecutor }).executor
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs(livePath), result: mockFixtures.statF('ext4 root (healthy local)') })
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs('/does/not/exist'), result: mockFixtures.statF('nonexistent path') })
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs(hungPath), result: mockFixtures.statF('nfs-server STOPPED; hard mount -> stat hangs -> timeout kills it') })
      const res = await server!.inject({ method: 'GET', url: '/v1/shares/nfs' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: NfsExport[] }
      const at = (p: string): [unknown, unknown] => {
        const e = data.find(x => x.path === p)!
        return [e.pathState, e.pathExists]
      }
      assert.deepEqual(at(livePath), ['exists', true])
      assert.deepEqual(at('/does/not/exist'), ['missing', false])
      assert.deepEqual(at(hungPath), ['not-answering', undefined])
    })

    it('the detail carries the same check (a hung path is not-answering, never a guess)', async () => {
      const mock = (server as unknown as { executor: MockExecutor }).executor
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs('/srv/nfs/media'), timesOut: { abandoned: true } })
      const res = await server!.inject({ method: 'GET', url: `/v1/shares/nfs/${encodeURIComponent('/srv/nfs/media')}` })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: NfsExport }
      assert.equal(data.pathState, 'not-answering')
      assert.equal(data.pathExists, undefined)
    })

    it('an export on a ZFS dataset that is not mounted is not-mounted, with the sentence (cr5.sp)', async () => {
      await writeFile(exportsPath, '/tank/media 10.0.0.0/24(rw,sync)\n')
      const mock = (server as unknown as { executor: MockExecutor }).executor
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs('/tank/media'), result: mockFixtures.statF('ext4 root (healthy local)') })
      mock.addFixture({ command: '/usr/sbin/zfs', args: ZFS_MOUNT_FACT_ARGS, result: { stdout: 'tank\t/tank\ton\tyes\ntank/media\t/tank/media\ton\tno\n', stderr: '', exitCode: 0 } })
      const res = await server!.inject({ method: 'GET', url: '/v1/shares/nfs' })
      assert.equal(res.statusCode, 200)
      const media = (res.json() as { data: NfsExport[] }).data.find(e => e.path === '/tank/media')!
      assert.equal(media.pathState, 'not-mounted')
      assert.equal(media.pathExists, undefined, 'the directory is there: not a missing path')
      assert.equal(media.pathDetail, NOT_MOUNTED_SENTENCE)
    })

    it('returns an empty list when the file is missing', async () => {
      await rm(exportsPath)
      const res = await server!.inject({ method: 'GET', url: '/v1/shares/nfs' })
      assert.equal(res.statusCode, 200)
      assert.deepEqual(res.json().data, [])
    })
  })

  // --- GET detail --------------------------------------------------------
  describe('GET /v1/shares/nfs/:path', () => {
    it('returns the export for a URL-encoded path', async () => {
      const res = await server!.inject({ method: 'GET', url: `/v1/shares/nfs/${enc('/srv/nfs/media')}` })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: NfsExport }
      assert.equal(data.path, '/srv/nfs/media')
      assert.deepEqual(data.clients[0], { spec: '192.168.1.0/24', options: ['rw', 'sync', 'no_subtree_check'] })
    })

    it('the detail carries the not-mounted state and its sentence (cr5.sp)', async () => {
      await writeFile(exportsPath, '/tank/media 10.0.0.0/24(rw,sync)\n')
      const mock = (server as unknown as { executor: MockExecutor }).executor
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs('/tank/media'), result: mockFixtures.statF('ext4 root (healthy local)') })
      mock.addFixture({ command: '/usr/sbin/zfs', args: ZFS_MOUNT_FACT_ARGS, result: { stdout: 'tank\t/tank\ton\tyes\ntank/media\t/tank/media\ton\tno\n', stderr: '', exitCode: 0 } })
      const res = await server!.inject({ method: 'GET', url: `/v1/shares/nfs/${enc('/tank/media')}` })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: NfsExport }
      assert.equal(data.pathState, 'not-mounted')
      assert.equal(data.pathExists, undefined)
      assert.equal(data.pathDetail, NOT_MOUNTED_SENTENCE)
    })

    it('returns 404 for a path that is not exported', async () => {
      const res = await server!.inject({ method: 'GET', url: `/v1/shares/nfs/${enc('/nope')}` })
      assert.equal(res.statusCode, 404)
      assert.equal(res.json().error.code, 'NOT_FOUND')
    })
  })

  // A file that is there and could not be read is never an empty one: every
  // NFS door answers 503 with the owner's sentence (services/exports-file.ts),
  // where it used to be a bare 500.
  describe('an unreadable /etc/exports is 503 with the owner\'s sentence', () => {
    const OWNER_SENTENCE = (path: string) => `${path} could not be read (EISDIR). Check the file, then try again.`

    it('the list door', async () => {
      await rm(exportsPath)
      await mkdir(exportsPath)
      const res = await server!.inject({ method: 'GET', url: '/v1/shares/nfs' })
      assert.equal(res.statusCode, 503)
      const body = res.json() as { error: { code: string, message: string } }
      assert.equal(body.error.code, 'UNAVAILABLE')
      assert.equal(body.error.message, OWNER_SENTENCE(exportsPath))
    })

    it('a mutating door (create)', async () => {
      await rm(exportsPath)
      await mkdir(exportsPath)
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/new', clients: [{ spec: '10.1.0.0/16', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 503)
      const body = res.json() as { error: { code: string, message: string } }
      assert.equal(body.error.code, 'UNAVAILABLE')
      assert.equal(body.error.message, OWNER_SENTENCE(exportsPath))
    })
  })

  // --- POST create -------------------------------------------------------
  describe('POST /v1/shares/nfs', () => {
    it('creates an export: 202, appends one line, leaves the rest byte-identical', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/new', clients: [{ spec: '10.1.0.0/16', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const body = res.json() as JobAccepted
      assert.equal(body.job.operation, 'nfs.export.add')
      const job = await waitForJob(server!, body.job.id)
      assert.equal(job.status, 'completed')

      const after = await readFile(exportsPath, 'utf8')
      assert.ok(after.startsWith(before), 'existing lines preserved verbatim')
      assert.equal(after.slice(before.length), '/srv/nfs/new 10.1.0.0/16(rw,sync)\n')
    })

    it('returns 409 when the path is already exported', async () => {
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/media', clients: [{ spec: '*', options: ['rw'] }] }),
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
    })

    // cr.36r: the path is canonicalised ONCE at the door (the lock key's own
    // normaliser), so the exists-gate, the PVE-territory claim, the lock and
    // the written line all see one spelling.
    it('the `/srv//nfs/media` spelling of an exported directory meets the 409 — the file keeps its bytes', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv//nfs/media', clients: [{ spec: '*', options: ['rw'] }] }),
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
      // The refusal names the directory as the file spells it, not the raw body.
      assert.equal(res.json().error.message, `Export '/srv/nfs/media' already exists`)
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'no second line for a directory already exported')
    })

    it('the written exports line carries the canonical spelling — `/srv//nfs/new/` lands as `/srv/nfs/new`', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv//nfs/new/', clients: [{ spec: '10.1.0.0/16', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')
      const after = await readFile(exportsPath, 'utf8')
      assert.ok(after.startsWith(before), 'existing lines preserved verbatim')
      assert.equal(after.slice(before.length), '/srv/nfs/new 10.1.0.0/16(rw,sync)\n')
    })

    it('rejects an export with no clients (schema min 1)', async () => {
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/x', clients: [] }),
      })
      assert.equal(res.statusCode, 400)
    })

    it('rejects requests without identity headers', async () => {
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/x', clients: [{ spec: '*', options: ['rw'] }] }),
      })
      assert.equal(res.statusCode, 401)
    })

    it('refuses a hostile client spec at the schema — a space would add a client (review H3b)', async () => {
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/x', clients: [{ spec: '10.0.0.0/24 rw', options: [] }] }),
      })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR')
      assert.ok(!(await readFile(exportsPath, 'utf8')).includes('/srv/nfs/x'))
    })

    it('a FAILED exportfs -ra rolls the file back byte-identically and fails the job (review H3b)', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      let exportfsCalls = 0
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs') {
          exportfsCalls++
          // The pre-edit baseline reload is clean; the change is what fails.
          if (exportfsCalls === 1)
            return { stdout: '', stderr: '', exitCode: 0 }
          return { stdout: '', stderr: 'exportfs: bogus fs type', exitCode: 1 }
        }
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/rollback', clients: [{ spec: '*', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed')
      assert.match(job.error!.message, /exportfs/)
      // The write was applied and then rolled back — the file is the SAME bytes.
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the failed write must not survive')
      assert.ok(!(await readFile(exportsPath, 'utf8')).includes('/srv/nfs/rollback'))
      // The restored file is reloaded so the kernel's table matches it again.
      assert.equal(exportfsCalls, 3, 'baseline, the failing reload, and a reload of the restored file')
    })

    it('a reload of the restored file that cannot RUN is said in the job, never dropped', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      let exportfsCalls = 0
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs') {
          exportfsCalls++
          if (exportfsCalls === 1)
            return { stdout: '', stderr: '', exitCode: 0 }
          if (exportfsCalls === 2)
            return { stdout: '', stderr: 'exportfs: bogus fs type', exitCode: 1 }
          // The reload of the restored file does not run at all.
          throw new Error('spawn /usr/sbin/exportfs EAGAIN')
        }
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/rollback2', clients: [{ spec: '*', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed')
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the file is restored')
      assert.equal(exportfsCalls, 3)
      // The kernel's table may still hold part of the rejected file: the operator is told, with the reason.
      assert.match(job.progress ?? '', /\/etc\/exports was restored, but reloading it failed .* spawn \/usr\/sbin\/exportfs EAGAIN/)
    })

    // A reload that could not RUN is an answer, never a throw (own.8 follow-up):
    // at the baseline nothing has been written, so the job fails with the exec
    // failure's own message and the file keeps its bytes.
    it('a baseline reload that cannot run fails the job with the exec failure and writes nothing', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs')
          throw new Error('spawn /usr/sbin/exportfs EAGAIN')
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/nowrite', clients: [{ spec: '*', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed')
      assert.equal(job.error?.message, 'spawn /usr/sbin/exportfs EAGAIN')
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the file keeps its bytes')
      assert.equal(existsSync(`${exportsPath}.bak`), false, 'no write was attempted')
    })

    // fold2 step 2 (reviewer R4): a write that fails for a reason of its own
    // (here the file becomes a directory during the baseline) is a code from
    // the owner, and the job fails with the SAME text the thrown error used to
    // carry — the operator reads what they read before.
    it('a write that fails for another reason fails the job with the error\'s own text', async () => {
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs') {
          await rm(exportsPath)
          await mkdir(exportsPath)
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/writefail', clients: [{ spec: '*', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed')
      assert.equal(job.error?.code, 'JOB_FAILED')
      // Node's own text: newer Node releases (22.23 and later, 24) leave the path out of it.
      const own = 'EISDIR: illegal operation on a directory, read'
      assert.ok(job.error?.message === own || job.error?.message === `${own} '${exportsPath}'`, job.error?.message)
    })

    // After the write the reload is inside the restore branch: a reload that
    // could not run is treated exactly as a refused change — the previous
    // bytes go back, the restore's own reload runs, and the job fails with the
    // exec failure's message, the restore sentence said as for a non-zero exit.
    it('a reload after the write that cannot run fails the job with the exec failure, puts the file back and says the restore', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      let exportfsCalls = 0
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs') {
          exportfsCalls++
          // The baseline runs; the change's reload and the reload of the
          // restored file both fail to start — the restored file is unproven,
          // so the operator is told, exactly as for a non-zero exit.
          if (exportfsCalls === 1)
            return { stdout: '', stderr: '', exitCode: 0 }
          throw new Error('spawn /usr/sbin/exportfs EAGAIN')
        }
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/spawnfail', clients: [{ spec: '*', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed')
      assert.equal(job.error?.message, 'spawn /usr/sbin/exportfs EAGAIN')
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the failed write does not survive')
      assert.equal(exportfsCalls, 3, 'baseline, the failed reload, and a reload of the restored file')
      assert.match(job.progress ?? '', /\/etc\/exports was restored, but reloading it failed .*EAGAIN/)
    })

    it('an export elsewhere that already fails the reload does not roll back a good change (node pass R3-D1)', async () => {
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      const stale = 'exportfs: Failed to stat /testpool/share1: No such file or directory'
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs')
          return { stdout: '', stderr: `${stale}\n`, exitCode: 1 }
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/fine', clients: [{ spec: '*', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')
      assert.ok((await readFile(exportsPath, 'utf8')).includes('/srv/nfs/fine'), 'the change stays applied')
    })

    // cr4.conf D-3(a): the R3-D1 waiver needs the error line to NAME an export
    // (a path exportfs choked on). A line that names no export — "duplicated
    // export entries" carries no path at all — says nothing about WHICH export
    // fails, so it counts against this change even when the baseline printed
    // the very same text. Before this rule one path-less baseline line waived
    // every identical error and a failed change read as done.
    it('a reload error that names no export counts against the change even when the baseline printed it (cr4.conf D-3)', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      let exportfsCalls = 0
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs') {
          exportfsCalls++
          // EVERY call — baseline included — fails with the same path-less line.
          return { stdout: '', stderr: 'exportfs: duplicated export entries\n', exitCode: 1 }
        }
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'POST',
        url: '/v1/shares/nfs',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ path: '/srv/nfs/unnamed', clients: [{ spec: '*', options: ['rw', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed', 'the path-less line is not waived by a baseline that printed it')
      assert.match(job.error!.message, /duplicated export entries/)
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the rejected change was rolled back')
      assert.equal(exportfsCalls, 3, 'baseline, the failing reload, and a reload of the restored file')
    })
  })

  // --- PUT update --------------------------------------------------------
  describe('PUT /v1/shares/nfs/:path', () => {
    it('replaces ONLY the target export line', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const res = await server!.inject({
        method: 'PUT',
        url: `/v1/shares/nfs/${enc('/srv/nfs/media')}`,
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ clients: [{ spec: '172.16.0.0/12', options: ['rw', 'async'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const body = res.json() as JobAccepted
      assert.equal(body.job.operation, 'nfs.export.set')
      const job = await waitForJob(server!, body.job.id)
      assert.equal(job.status, 'completed')

      const after = await readFile(exportsPath, 'utf8')
      const beforeLines = before.split('\n')
      const afterLines = after.split('\n')
      assert.equal(beforeLines.length, afterLines.length)
      for (let i = 0; i < beforeLines.length; i++) {
        if (beforeLines[i].startsWith('/srv/nfs/media'))
          assert.equal(afterLines[i], '/srv/nfs/media 172.16.0.0/12(rw,async)')
        else
          assert.equal(afterLines[i], beforeLines[i])
      }
    })

    // cr4.conf D-3(b): `restored` was the hope that the second editConfig
    // wrote, not a read of the bytes. A hand-edit landing between the write
    // and the reload makes the restore leave the file alone — the change is
    // STILL in the file. The job then says that plainly, with the line,
    // instead of rolling back a file it never rolled back.
    it('a hand-edit during the reload leaves the change standing and the job says it was not undone (cr4.conf D-3)', async () => {
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      let exportfsCalls = 0
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs') {
          exportfsCalls++
          if (exportfsCalls === 1)
            return { stdout: '', stderr: '', exitCode: 0 }
          if (exportfsCalls === 2) {
            // The admin edits the file after ANAS wrote its line.
            await writeFile(exportsPath, `${await readFile(exportsPath, 'utf8')}# admin hand edit\n`)
            return { stdout: '', stderr: '/srv/nfs/backups: bad option\n', exitCode: 1 }
          }
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'PUT',
        url: `/v1/shares/nfs/${enc('/srv/nfs/backups')}`,
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ clients: [{ spec: '10.0.0.0/8', options: ['ro', 'sync'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed')
      assert.match(job.error!.message, /\/srv\/nfs\/backups: bad option/, 'the fresh error names the changed path')
      const after = await readFile(exportsPath, 'utf8')
      assert.ok(after.includes('/srv/nfs/backups 10.0.0.0/8(ro,sync)'), 'the change is still in the file')
      assert.ok(after.includes('# admin hand edit'), 'the hand edit survives')
      // The progress line says what the read established: the bytes differ,
      // and the exact line the job wrote is still there, at its number.
      assert.match(job.progress ?? '', /\/etc\/exports changed while ANAS was reloading it, so ANAS did not put its earlier contents back\./)
      assert.match(job.progress ?? '', /The line this job wrote is still there: line 4\./)
      // Nothing was restored, so the reload of the restored file never runs.
      assert.equal(exportfsCalls, 2, 'baseline and the failing reload only')
    })

    // cr4.conf D-3(a): the waiver compares the path exportfs names as a WHOLE
    // token. `/srv/nfs/media/files` has `/srv/nfs/media` as a prefix, so the
    // old raw substring test counted the other export's error as this
    // change's and rolled a good change back.
    it('an error on an export whose path has the changed path as a prefix does not count (cr4.conf D-3)', async () => {
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      const stale = 'exportfs: Failed to stat /srv/nfs/media/files: No such file or directory'
      mock.exec = async (command: string, args: string[]) =>
        (command === '/usr/sbin/exportfs'
          ? { stdout: '', stderr: `${stale}\n`, exitCode: 1 }
          : orig(command, args))
      const res = await server!.inject({
        method: 'PUT',
        url: `/v1/shares/nfs/${enc('/srv/nfs/media')}`,
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ clients: [{ spec: '10.0.0.0/8', options: ['rw'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', job.progress ?? '')
      assert.ok((await readFile(exportsPath, 'utf8')).includes('/srv/nfs/media 10.0.0.0/8(rw)'), 'the good change stays')
    })

    it('a hand-edit that also removes the job\'s line is reported as gone (cr4.conf D-3)', async () => {
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      let exportfsCalls = 0
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs') {
          exportfsCalls++
          if (exportfsCalls === 1)
            return { stdout: '', stderr: '', exitCode: 0 }
          if (exportfsCalls === 2) {
            const text = await readFile(exportsPath, 'utf8')
            await writeFile(exportsPath, text.split('\n').filter(line => !line.startsWith('/srv/nfs/media ')).join('\n'))
            return { stdout: '', stderr: '/srv/nfs/media: bad option\n', exitCode: 1 }
          }
          return { stdout: '', stderr: '', exitCode: 0 }
        }
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'PUT',
        url: `/v1/shares/nfs/${enc('/srv/nfs/media')}`,
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ clients: [{ spec: '10.0.0.0/8', options: ['rw'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed')
      assert.match(job.progress ?? '', /The line this job wrote is no longer there\./)
      assert.doesNotMatch(job.progress ?? '', /is still there/)
    })

    it('returns 404 for a path that is not exported', async () => {
      const res = await server!.inject({
        method: 'PUT',
        url: `/v1/shares/nfs/${enc('/nope')}`,
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ clients: [{ spec: '*', options: ['rw'] }] }),
      })
      assert.equal(res.statusCode, 404)
    })

    // own.8: an unchanged save is no edit — the write would change no byte, so
    // neither the baseline nor the reload has anything to do. Before the owner
    // the route ran `exportfs -ra` twice for it.
    it('a PUT carrying the clients the line already has completes with NO exportfs call and byte-identical file (own.8)', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const mock = (server! as unknown as { executor: MockExecutor }).executor
      const orig = mock.exec.bind(mock)
      let exportfsCalls = 0
      mock.exec = async (command: string, args: string[]) => {
        if (command === '/usr/sbin/exportfs')
          exportfsCalls++
        return orig(command, args)
      }
      const res = await server!.inject({
        method: 'PUT',
        url: `/v1/shares/nfs/${enc('/srv/nfs/media')}`,
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({
          clients: [
            { spec: '192.168.1.0/24', options: ['rw', 'sync', 'no_subtree_check'] },
            { spec: '10.0.0.5', options: ['ro', 'sync'] },
          ],
        }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', job.error?.message ?? '')
      assert.equal(exportfsCalls, 0, 'an unchanged save reloads nothing')
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the bytes stay as they are')
    })

    // fold2 step 1 (reviewer R5): the PUT rewrites the client list only. Before
    // the owner was handed the line's own spelling, a `/srv/a/` line addressed
    // as `/srv/a` came back as `/srv/a ...` — the name moved without an ask.
    it('a PUT changes the client list only: the name stays as the line spells it', async () => {
      await writeFile(exportsPath, '/srv/nfs/media/ 10.0.0.5(ro)\n/srv/nfs/backups *(ro)\n')
      const res = await server!.inject({
        method: 'PUT',
        url: `/v1/shares/nfs/${enc('/srv/nfs/media')}`,
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ clients: [{ spec: '10.1.1.1', options: ['rw'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', job.error?.message ?? '')
      assert.equal(await readFile(exportsPath, 'utf8'), '/srv/nfs/media/ 10.1.1.1(rw)\n/srv/nfs/backups *(ro)\n')
    })

    it('refuses a URL path the export-path rule refuses, before any lookup (cr.13 review)', async () => {
      for (const bad of ['/srv/a"b', '/srv/a\\b', '/srv/a#b']) {
        const res = await server!.inject({
          method: 'PUT',
          url: `/v1/shares/nfs/${enc(bad)}`,
          headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
          payload: JSON.stringify({ clients: [{ spec: '*', options: ['rw'] }] }),
        })
        assert.equal(res.statusCode, 400, bad)
      }
    })
  })

  // --- DELETE (confirmation-gated) --------------------------------------
  describe('DELETE /v1/shares/nfs/:path', () => {
    it('returns 409 CONFIRMATION_REQUIRED with a confirm code when unconfirmed', async () => {
      const res = await server!.inject({
        method: 'DELETE',
        url: `/v1/shares/nfs/${enc('/srv/nfs/backups')}`,
        headers: IDENTITY_HEADERS,
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
      assert.ok(res.headers['x-anas-confirm-code'])
    })

    it('removes ONLY the target line when resent with a valid code', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const first = await server!.inject({
        method: 'DELETE',
        url: `/v1/shares/nfs/${enc('/srv/nfs/backups')}`,
        headers: IDENTITY_HEADERS,
      })
      assert.equal(first.statusCode, 409)
      const code = first.headers['x-anas-confirm-code'] as string

      const res = await server!.inject({
        method: 'DELETE',
        url: `/v1/shares/nfs/${enc('/srv/nfs/backups')}`,
        headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code },
      })
      assert.equal(res.statusCode, 202)
      const body = res.json() as JobAccepted
      assert.equal(body.job.operation, 'nfs.export.remove')
      const job = await waitForJob(server!, body.job.id)
      assert.equal(job.status, 'completed')

      const after = await readFile(exportsPath, 'utf8')
      const expected = before.split('\n').filter(l => !l.startsWith('/srv/nfs/backups')).join('\n')
      assert.equal(after, expected)
    })

    // fold2 step 4 (reviewer R2): the DELETE is bound to the revision of every
    // line it would remove. A hand edit between the confirmation and the
    // resend answers STATE_CHANGED and removes nothing.
    it('a DELETE whose line was edited after the confirmation answers STATE_CHANGED and removes nothing', async () => {
      const before = await readFile(exportsPath, 'utf8')
      const first = await server!.inject({
        method: 'DELETE',
        url: `/v1/shares/nfs/${enc('/srv/nfs/backups')}`,
        headers: IDENTITY_HEADERS,
      })
      assert.equal(first.statusCode, 409)
      const code = first.headers['x-anas-confirm-code'] as string
      const edited = before.replace('*(ro,sync,no_subtree_check,root_squash)', '*(rw,sync,no_subtree_check,root_squash)')
      assert.notEqual(edited, before, 'the fixture line was edited')
      await writeFile(exportsPath, edited)
      const res = await server!.inject({
        method: 'DELETE',
        url: `/v1/shares/nfs/${enc('/srv/nfs/backups')}`,
        headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code },
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'STATE_CHANGED')
      assert.match(res.json().error.message, /changed since you confirmed/)
      assert.equal(await readFile(exportsPath, 'utf8'), edited, 'the edited file is untouched')
    })

    it('returns 404 for a path that is not exported', async () => {
      const res = await server!.inject({
        method: 'DELETE',
        url: `/v1/shares/nfs/${enc('/nope')}`,
        headers: IDENTITY_HEADERS,
      })
      assert.equal(res.statusCode, 404)
    })
  })

  // own.8: one key finds an export's entry, so a line written `/srv/nfs/slash/`
  // is the export `/srv/nfs/slash`. The revision lookup used to compare the
  // path as an exact string, so the PUT answered a bare 500 "not found".
  describe('a trailing-slash line is the same export as its bare spelling', () => {
    const SLASH_LINE = '/srv/nfs/slash/ *(rw,sync)'

    beforeEach(async () => {
      await writeFile(exportsPath, `${await readFile(exportsPath, 'utf8')}${SLASH_LINE}\n`)
    })

    it('a PUT addressed without the slash is accepted and its job completes', async () => {
      const res = await server!.inject({
        method: 'PUT',
        url: `/v1/shares/nfs/${enc('/srv/nfs/slash')}`,
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ clients: [{ spec: '172.16.0.0/12', options: ['rw', 'async'] }] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', job.error?.message ?? '')
      const after = await readFile(exportsPath, 'utf8')
      // fold2 step 1: the line keeps its own spelling; only the clients move.
      assert.ok(after.includes('/srv/nfs/slash/ 172.16.0.0/12(rw,async)\n'), after)
      assert.ok(!after.includes(SLASH_LINE), 'the entry was replaced, not duplicated')
    })

    it('a DELETE addressed the same way removes the line', async () => {
      const first = await server!.inject({
        method: 'DELETE',
        url: `/v1/shares/nfs/${enc('/srv/nfs/slash')}`,
        headers: IDENTITY_HEADERS,
      })
      assert.equal(first.statusCode, 409)
      const code = first.headers['x-anas-confirm-code'] as string
      const res = await server!.inject({
        method: 'DELETE',
        url: `/v1/shares/nfs/${enc('/srv/nfs/slash')}`,
        headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code },
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', job.error?.message ?? '')
      assert.ok(!(await readFile(exportsPath, 'utf8')).includes('/srv/nfs/slash'), 'the line is gone')
    })
  })
})

// --- pvepool.1 review fixes: the share-path backstop -----------------------
//
// The SAME longest-prefix resolution + ownership ask the SMB create makes:
// an export whose path resolves onto a PVE-OWNED dataset refuses 400 with
// the ownership reason. A path on the sibling dataset's mountpoint, or on
// no ZFS dataset at all, is unaffected. The PUT cannot move the path (it is
// the URL identity), so create is the one door.
describe('NFS export path vs the PVE footprint (pvepool.1 review fixes)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string
  let prevCfg: string | undefined

  const CLAIM = 'zfspool: local-zfs\n\tpool testpool\n\tcontent images,rootdir\n\n'
  const MOUNTPOINTS = 'testpool\t/testpool\ntestpool/media\t/testpool/media\n'
  // A findmnt table that AGREES with that `zfs list` (#85): since the resolver
  // gates the dataset answer on the SERVING filesystem, the server's default
  // sample tree (no testpool mounts at all) would READ "no zfs serves
  // /testpool" and contradict the node this describe models. Wrapped, not
  // re-registered — the first exact fixture wins, and the server registers
  // its own `findmnt --json` before this describe runs.
  const TESTPOOL_MOUNT_TABLE = JSON.stringify({
    filesystems: [
      { target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw' },
      { target: '/testpool', source: 'testpool', fstype: 'zfs', options: 'rw' },
      { target: '/testpool/media', source: 'testpool/media', fstype: 'zfs', options: 'rw' },
    ],
  })

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-nfs-pve-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    const cfg = join(dir, 'storage.cfg')
    await writeFile(cfg, CLAIM, 'utf8')
    process.env.ANAS_STORAGE_CFG = cfg
    await writeFile(join(dir, 'exports'), FIXTURE, 'utf8')
    process.env.ANAS_EXPORTS_PATH = join(dir, 'exports')
    server = createServer({ mock: true, logger: false })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: MOUNTPOINTS, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['get', '-H', '-o', 'name,value', 'bootfs'], result: { stdout: 'testpool\t-\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/findmnt', args: ['-n', '-o', 'SOURCE,FSTYPE', '/'], result: { stdout: '/dev/sda1\text4\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/exportfs', result: { stdout: '', stderr: '', exitCode: 0 } })
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/bin/findmnt' && args.join(' ') === '--json')
        return { stdout: TESTPOOL_MOUNT_TABLE, stderr: '', exitCode: 0 }
      return orig(command, args)
    }
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    if (prevCfg === undefined)
      delete process.env.ANAS_STORAGE_CFG
    else
      process.env.ANAS_STORAGE_CFG = prevCfg
    delete process.env.ANAS_EXPORTS_PATH
    await rm(dir, { recursive: true, force: true })
  })

  it('an export on an OWNED mountpoint is refused 409 PVE_MANAGED with the ownership reason', async () => {
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/shares/nfs',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: '/testpool', clients: [{ spec: '192.168.1.0/24', options: ['rw', 'sync'] }] }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /'\/testpool'/)
    assert.match(res.json().error.message, /'testpool'/)
    assert.match(res.json().error.message, /local-zfs/)
    assert.match(res.json().error.message, /storage root/)
    // Nothing was appended to /etc/exports.
    assert.ok(!(await readFile(join(dir, 'exports'), 'utf8')).includes('/testpool '))
  })

  it('an export on the SIBLING dataset\'s mountpoint passes the backstop', async () => {
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/shares/nfs',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: '/testpool/media', clients: [{ spec: '*', options: ['ro', 'sync'] }] }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })

  it('an export on a NON-ZFS path is untouched by the backstop', async () => {
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/shares/nfs',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: '/srv/elsewhere', clients: [{ spec: '*', options: ['ro', 'sync'] }] }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })

  it('an export on a dir storage with an UNAVAILABLE mount table is refused against the dir path (review fix 5)', async () => {
    // A `dir` storage on a `legacy` dataset with no live mount, and the
    // findmnt table itself FAILS to read — whether the path sits on ZFS is
    // UNKNOWN, and missing facts may only tighten: the backstop's path rule
    // refuses the export against the storage's CONFIGURED path — the SAME
    // claim the SMB create refuses through (one sharePathClaim answerer for
    // both).
    await writeFile(join(dir, 'storage.cfg'), 'dir: dump\n\tpath /srv/dump\n\tcontent backup,iso\n', 'utf8')
    const mock = (server! as unknown as { executor: MockExecutor }).executor
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/sbin/zfs' && args.join(' ') === 'list -H -o name,mountpoint')
        return { stdout: 'tank/dump\tlegacy\n', stderr: '', exitCode: 0 }
      if (command === '/usr/bin/findmnt' && args.join(' ') === '--json')
        return { stdout: '', stderr: 'findmnt: cannot read', exitCode: 1 }
      return orig(command, args)
    }
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/shares/nfs',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: '/srv/dump', clients: [{ spec: '*', options: ['ro', 'sync'] }] }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    // The path-rule sentence names the storage and its configured path.
    assert.match(res.json().error.message, /'\/srv\/dump'/)
    assert.match(res.json().error.message, /PVE storage 'dump' claims/)
    assert.match(res.json().error.message, /exports cannot serve PVE territory/)
    // Nothing was appended to /etc/exports.
    assert.ok(!(await readFile(join(dir, 'exports'), 'utf8')).includes('/srv/dump '))
  })

  it('an export on a dir-storage path findmnt READS as ext4 is ALLOWED (caveat-emptor ruling)', async () => {
    // The ruling (EPICS §2, 2026-09-22): the path rule claims only what a ZFS
    // filesystem serves. /var/lib/vz is PVE's `local` dir storage, but the
    // readable findmnt table answers ext4 for it — caveat emptor, the export
    // goes through.
    await writeFile(join(dir, 'storage.cfg'), 'dir: local\n\tpath /var/lib/vz\n\tcontent backup,iso\n', 'utf8')
    const mock = (server! as unknown as { executor: MockExecutor }).executor
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/sbin/zfs' && args.join(' ') === 'list -H -o name,mountpoint')
        return { stdout: '', stderr: '', exitCode: 0 }
      if (command === '/usr/bin/findmnt' && args.join(' ') === '--json')
        return { stdout: JSON.stringify({ filesystems: [{ target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw' }] }), stderr: '', exitCode: 0 }
      return orig(command, args)
    }
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/shares/nfs',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: '/var/lib/vz/dump', clients: [{ spec: '*', options: ['ro', 'sync'] }] }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.ok((await readFile(join(dir, 'exports'), 'utf8')).includes('/var/lib/vz/dump '))
  })
})

// --- #85: the captured ZFS-root node at the create door ----------------------
//
// The SAME backstop on byte-identical captures of a ZFS-root node (ZFS-root
// stunt node, PVE 9.2.2, 2026-11-13): `rpool/ROOT/pve-1` is mounted at `/`,
// so before #85 the mountpoint-only resolution claimed the boot dataset for
// EVERY export path the `zfs list` did not cover more specifically — PVE's own
// ext4 dir storage at `/mnt/pve/virtssd` included — and refused the export
// 409 PVE_MANAGED with the wrong dataset in the sentence. `/root/onboot` must
// keep being refused for real.
describe('NFS export path vs the PVE footprint on the captured ZFS-root node (#85)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string
  let prevCfg: string | undefined

  // The captured node's `zfs list -H -o name,mountpoint`, byte-identical.
  const ZFS_ROOT_LIST = 'rpool\t/rpool\nrpool/ROOT\t/rpool/ROOT\nrpool/ROOT/pve-1\t/\nrpool/data\t/rpool/data\nrpool/var-lib-vz\t/var/lib/vz\n'
  // The captured `storage.cfg`, minus its node-list line (node-specific, and
  // the storage parser does not read it).
  const CAPTURED_CFG = [
    'dir: local',
    '\tpath /var/lib/vz',
    '\tcontent import,iso,backup,vztmpl',
    '',
    'zfspool: local-zfs',
    '\tpool rpool/data',
    '\tcontent rootdir,images',
    '\tsparse 1',
    '',
    'dir: virtssd',
    '\tpath /mnt/pve/virtssd',
    '\tcontent images,backup,iso,snippets,vztmpl,rootdir',
    '\tis_mountpoint 1',
    '',
  ].join('\n')
  // The captured `findmnt --json` — the committed byte-identical fixture.
  const ZFS_ROOT_TABLE = readFileSync(new URL('../../fixtures/mounts/findmnt-zfs-root.json', import.meta.url), 'utf-8')

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-nfs-zfsroot-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    const cfg = join(dir, 'storage.cfg')
    await writeFile(cfg, CAPTURED_CFG, 'utf8')
    process.env.ANAS_STORAGE_CFG = cfg
    await writeFile(join(dir, 'exports'), FIXTURE, 'utf8')
    process.env.ANAS_EXPORTS_PATH = join(dir, 'exports')
    server = createServer({ mock: true, logger: false })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: ZFS_ROOT_LIST, stderr: '', exitCode: 0 } })
    // The captured boot facts: the pool's bootfs IS the dataset mounted at `/`.
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['get', '-H', '-o', 'name,value', 'bootfs'], result: { stdout: 'rpool\trpool/ROOT/pve-1\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/findmnt', args: ['-n', '-o', 'SOURCE,FSTYPE', '/'], result: { stdout: 'rpool/ROOT/pve-1\tzfs\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/exportfs', result: { stdout: '', stderr: '', exitCode: 0 } })
    // The captured mount table REPLACES the server's default sample tree
    // (wrapped, not re-registered — the first exact fixture wins).
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/bin/findmnt' && args.join(' ') === '--json')
        return { stdout: ZFS_ROOT_TABLE, stderr: '', exitCode: 0 }
      return orig(command, args)
    }
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    if (prevCfg === undefined)
      delete process.env.ANAS_STORAGE_CFG
    else
      process.env.ANAS_STORAGE_CFG = prevCfg
    delete process.env.ANAS_EXPORTS_PATH
    await rm(dir, { recursive: true, force: true })
  })

  it('an export on the captured ext4 dir storage is NOT refused PVE_MANAGED (#85)', async () => {
    // `/mnt/pve/virtssd` is ext4 in the captured table: no dataset serves it,
    // the footprint claim is silent (caveat-emptor), and the create reaches
    // the job like any other non-ZFS path. Pre-#85 this was a 409 PVE_MANAGED
    // naming `rpool/ROOT/pve-1` for a path that is not on ZFS at all.
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/shares/nfs',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: '/mnt/pve/virtssd', clients: [{ spec: '*', options: ['ro', 'sync'] }] }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(server!, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.ok((await readFile(join(dir, 'exports'), 'utf8')).includes('/mnt/pve/virtssd '))
  })

  it('an export under the boot dataset is STILL refused 409 PVE_MANAGED naming the boot dataset (#85)', async () => {
    // `/root` has no mount of its own — the serving filesystem is the ZFS `/`,
    // so the gate answers "ZFS", the match resolves `rpool/ROOT/pve-1`, and
    // the boot facts make it PVE's system tree. The gate opens only what the
    // table PROVES non-ZFS; the true refusal stands exactly as strict.
    const res = await server!.inject({
      method: 'POST',
      url: '/v1/shares/nfs',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: '/root/onboot', clients: [{ spec: '*', options: ['ro', 'sync'] }] }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /rpool\/ROOT\/pve-1/)
    // Nothing was appended to /etc/exports.
    assert.ok(!(await readFile(join(dir, 'exports'), 'utf8')).includes('/root/onboot '))
  })
})
