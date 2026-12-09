import type { CloudSyncTaskDetail, CloudSyncTaskView, Job, JobAccepted } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import type { ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { TASK_RUNNER_USER } from '../../runner-poll.js'
import { createServer } from '../../server.js'
import { passThroughRealpath } from '../../services/__tests__/cloud-realpath-passthrough.js'
import { PREVIEW_TIMEOUT_S } from '../../services/cloud-preview.js'
import { RCLONE, rcloneBaseArgs } from '../../services/rclone-config.js'
import { sharePathProbeArgs } from '../../services/share-path.js'
import { ZFS_MOUNT_FACTS_ARGS } from '../../services/source-guard.js'
import { settleJobs } from './settle-jobs.js'

/**
 * A READABLE mount table for every cloud test world (the cr3 backup hand-off):
 * the source guard refuses a source whose mount table could not be read, so a
 * world that answers no `findmnt` would refuse every run and preview. A
 * command-only fixture: a test's own exact `findmnt --json` fixture still wins.
 */
const READABLE_MOUNT_TABLE = JSON.stringify({ filesystems: [{ target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw' }] })

/**
 * The cloud sync TASK routes (rclone.2). The store is the unit files in a temp
 * systemd dir; every systemd call is the mock's. What is proved here is the
 * doors: validation, the remote-must-exist refusal, the schedule check through
 * `systemd-analyze`, the 202 jobs, and the remotes DELETE 409 now that the real
 * task store answers it.
 */

const SYSTEMCTL = '/usr/bin/systemctl'
const SYSTEMD_ANALYZE = '/usr/bin/systemd-analyze'
const FINDMNT = '/usr/bin/findmnt'
const TIMEOUT = '/usr/bin/timeout'

/**
 * A `timeout`-wrapped rclone / boundary-scan child — not the source guard's
 * bounded `realpath` (ident.4 (c)), which is a `timeout` child too.
 */
function isRcloneOrScan(c: { command: string, args: string[] }): boolean {
  return c.command === TIMEOUT && !c.args.includes('/usr/bin/realpath') && !c.args.includes('/usr/bin/stat')
}

/** The captured sync-after-deletion dry-run log — one would-be delete (b.bin). */
const DRY_RUN_DELETE_LOG
  = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/rclone/dry-run-sync-delete-1.60.1.log')

const IDENTITY = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY, 'content-type': 'application/json' }
/** The task runner's own identity (cr.56): the only one a `direct:true` run is taken from. */
const RUNNER_HEADERS = { ...JSON_HEADERS, 'x-anas-user': TASK_RUNNER_USER }

/** A saved sftp remote exactly as ANAS would have written it. */
const GT_SECTION = '[gt]\ntype = sftp\nhost = 127.0.0.1\nuser = rclonegt\npass = obscured\n'

function mockOf(server: ReturnType<typeof createServer>): MockExecutor {
  return (server as unknown as { executor: MockExecutor }).executor
}

async function waitForJob(server: ReturnType<typeof createServer>, id: string, attempts = 50): Promise<Job> {
  for (let i = 0; i < attempts; i++) {
    const res = await server.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY })
    const { job } = res.json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled')
      return job
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`Job ${id} did not finish`)
}

/** Preview result fields the route tests read. */
interface PreviewData { transfers: number, bytes: number, checks: number, deletes: number, deletedFiles: string[], deletedTotal: number, errors: string[], truncated: boolean }

/**
 * cr.48 — POST a preview: 202 + a READ job (`read.cloud.preview`), waited
 * for. Answers the settled job; `data` is its result.
 */
async function previewJob(server: ReturnType<typeof createServer>, payload: Record<string, unknown>): Promise<{ job: Job, data: PreviewData }> {
  const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/preview', headers: JSON_HEADERS, payload })
  assert.equal(res.statusCode, 202, res.body)
  const accepted = (res.json() as JobAccepted).job
  // cr3 (second review): a SAVED task's preview is the read job; an INLINE
  // form is its own Sys.Modify operation.
  const inlineForm = 'source' in payload
  assert.equal(accepted.operation, inlineForm ? 'cloud.task.preview' : 'read.cloud.preview')
  const job = await waitForJob(server, accepted.id)
  return { job, data: job.result as PreviewData }
}

function taskBody(over: Record<string, unknown> = {}) {
  return {
    name: 'offsite',
    source: '/tank/pictures',
    remote: 'gt',
    path: 'pve1/pictures',
    schedule: 'Tue *-*-* 02:00:00',
    ...over,
  }
}

describe('cloud sync task routes (rclone.2)', () => {
  let server: ReturnType<typeof createServer>
  let dir: string
  let systemdDir: string
  let configFile: string
  /** The fstab the preview's source guard reads (a temp file, content per test). */
  let fstab: string
  /** A REAL directory: the preview requires its source to be a directory. */
  let srcDir: string
  const saved: Record<string, string | undefined> = {}

  function setEnv(k: string, v: string) {
    saved[k] = process.env[k]
    process.env[k] = v
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cloudtasks-'))
    systemdDir = await mkdtemp(join(dir, 'systemd-'))
    configFile = join(dir, 'rclone.conf')
    await writeFile(configFile, GT_SECTION, 'utf-8')
    setEnv('ANAS_RCLONE_CONFIG', configFile)
    setEnv('ANAS_SYSTEMD_DIR', systemdDir)
    // The preview's source guard reads THIS file (content per test) — and the
    // source it will be pointed at has to exist on this host for the door's
    // directory check.
    fstab = join(dir, 'fstab')
    await writeFile(fstab, 'UUID=deadbeef / ext4 defaults 0 1\n', 'utf-8')
    setEnv('ANAS_FSTAB_PATH', fstab)
    srcDir = join(dir, 'src')
    await mkdir(srcDir, { recursive: true })
    server = createServer({ mock: true, logger: false })

    const mock = mockOf(server)
    mock.clearFixtures()
    mock.addFixture({ command: '/usr/bin/findmnt', result: { stdout: READABLE_MOUNT_TABLE, stderr: '', exitCode: 0 } })
    // cr5.cs: a live-mode sync refuses when the source guard's ZFS mount
    // facts could not be read; this node has no pool (`zfs list` exit 0).
    mock.addFixture({ command: '/usr/sbin/zfs', args: [...ZFS_MOUNT_FACTS_ARGS], result: { stdout: '', stderr: '', exitCode: 0 } })
    passThroughRealpath(mock)
    const base = rcloneBaseArgs(configFile)
    // `config dump` reads the file ANAS holds, like the real binary.
    mock.addFixture({
      command: RCLONE,
      args: [...base, 'config', 'dump'],
      result: { stdout: JSON.stringify({ gt: { type: 'sftp', host: '127.0.0.1', user: 'rclonegt', pass: 'obscured' } }), stderr: '', exitCode: 0 },
    })
    mock.addFixture({ command: RCLONE, args: ['version'], result: { stdout: 'rclone v1.60.1\n', stderr: '', exitCode: 0 } })
    // systemd accepts the schedules these tests use, and every systemctl succeeds.
    mock.addFixture({ command: SYSTEMD_ANALYZE, result: { stdout: 'Normalized form: Tue *-*-* 02:00:00\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server.close()
    await rm(dir, { recursive: true, force: true })
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined)
        delete process.env[k]
      else
        process.env[k] = v
    }
  })

  async function createTask(over: Record<string, unknown> = {}): Promise<Job> {
    const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks', headers: JSON_HEADERS, payload: taskBody(over) })
    assert.equal(res.statusCode, 202, res.body)
    const { job } = res.json() as JobAccepted
    return waitForJob(server, job.id)
  }

  describe('POST /v1/cloud/tasks', () => {
    it('writes the unit pair and enables the timer', async () => {
      const job = await createTask()
      assert.equal(job.status, 'completed', JSON.stringify(job.error))

      const unit = await readFile(join(systemdDir, 'anas-cloud-offsite.service'), 'utf-8')
      assert.match(unit, /^# X-ANAS-Task=\{.*"remote":"gt".*\}$/m)
      assert.match(unit, /ExecStart=.*cloud-task\.js --name offsite/)
      const timer = await readFile(join(systemdDir, 'anas-cloud-offsite.timer'), 'utf-8')
      assert.match(timer, /^OnCalendar=Tue \*-\*-\* 02:00:00$/m)

      const argv = mockOf(server).calls.filter(c => c.command === SYSTEMCTL).map(c => c.args.join(' '))
      assert.ok(argv.includes('enable --now anas-cloud-offsite.timer'), argv.join(' | '))
    })

    it('400s on a remote the config file does not carry, naming it and the fix', async () => {
      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/tasks',
        headers: JSON_HEADERS,
        payload: taskBody({ remote: 'nosuch' }),
      })
      assert.equal(res.statusCode, 400)
      assert.match((res.json() as { error: { message: string } }).error.message, /remote 'nosuch' is not configured — add it under Remotes first/)
    })

    it('400s on an EMPTY path under an smb remote — the first path component is the share name (cloudproof.1 finding 4)', async () => {
      // An smb remote takes gt's place: the mock is cleared and re-registered
      // (the gt dump fixture would otherwise win the exact match).
      await writeFile(configFile, '[gtsmb]\ntype = smb\nhost = 127.0.0.1\nuser = gtuser\npass = obscured\n', 'utf-8')
      const mock = mockOf(server)
      mock.clearFixtures()
      mock.addFixture({ command: '/usr/bin/findmnt', result: { stdout: READABLE_MOUNT_TABLE, stderr: '', exitCode: 0 } })
      passThroughRealpath(mock)
      const base = rcloneBaseArgs(configFile)
      mock.addFixture({
        command: RCLONE,
        args: [...base, 'config', 'dump'],
        result: {
          stdout: JSON.stringify({ gtsmb: { type: 'smb', host: '127.0.0.1', user: 'gtuser', pass: 'obscured' } }),
          stderr: '',
          exitCode: 0,
        },
      })
      mock.addFixture({ command: RCLONE, args: ['version'], result: { stdout: 'rclone v1.60.1\n', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: SYSTEMD_ANALYZE, result: { stdout: 'Normalized form: Tue *-*-* 02:00:00\n', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })

      // An explicit empty path AND an absent one (the schema's default) both
      // refuse with the share-name sentence; a real path sails through.
      for (const payload of [taskBody({ remote: 'gtsmb', path: '' }), taskBody({ remote: 'gtsmb', path: undefined })]) {
        const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks', headers: JSON_HEADERS, payload })
        assert.equal(res.statusCode, 400, res.body)
        assert.match(
          (res.json() as { error: { message: string } }).error.message,
          /An SMB remote needs a path that starts with the share name \(share\/folder\)\./,
        )
      }
      const ok = await server.inject({
        method: 'POST',
        url: '/v1/cloud/tasks',
        headers: JSON_HEADERS,
        payload: taskBody({ remote: 'gtsmb', path: 'share/folder' }),
      })
      assert.equal(ok.statusCode, 202, ok.body)
      assert.equal((await waitForJob(server, (ok.json() as JobAccepted).job.id)).status, 'completed')
    })

    it('the smb empty-path refusal rides the UPDATE door too', async () => {
      await writeFile(configFile, '[gtsmb]\ntype = smb\nhost = 127.0.0.1\nuser = gtuser\npass = obscured\n', 'utf-8')
      const mock = mockOf(server)
      mock.clearFixtures()
      mock.addFixture({ command: '/usr/bin/findmnt', result: { stdout: READABLE_MOUNT_TABLE, stderr: '', exitCode: 0 } })
      passThroughRealpath(mock)
      const base = rcloneBaseArgs(configFile)
      mock.addFixture({
        command: RCLONE,
        args: [...base, 'config', 'dump'],
        result: {
          stdout: JSON.stringify({ gtsmb: { type: 'smb', host: '127.0.0.1', user: 'gtuser', pass: 'obscured' } }),
          stderr: '',
          exitCode: 0,
        },
      })
      mock.addFixture({ command: RCLONE, args: ['version'], result: { stdout: 'rclone v1.60.1\n', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: SYSTEMD_ANALYZE, result: { stdout: 'Normalized form: Tue *-*-* 02:00:00\n', stderr: '', exitCode: 0 } })
      mock.addFixture({ command: SYSTEMCTL, result: { stdout: '', stderr: '', exitCode: 0 } })

      await createTask({ remote: 'gtsmb', path: 'share/folder' })
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/cloud/tasks/offsite',
        headers: JSON_HEADERS,
        payload: taskBody({ remote: 'gtsmb', path: '' }),
      })
      assert.equal(res.statusCode, 400, res.body)
      assert.match((res.json() as { error: { message: string } }).error.message, /An SMB remote needs a path/)
    })

    it('400s on a schedule systemd refuses, quoting systemd', async () => {
      mockOf(server).addFixture({
        command: SYSTEMD_ANALYZE,
        args: ['calendar', 'every other tuesday'],
        result: { stdout: '', stderr: 'Failed to parse calendar specification: Invalid argument', exitCode: 1 },
      })
      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/tasks',
        headers: JSON_HEADERS,
        payload: taskBody({ schedule: 'every other tuesday' }),
      })
      assert.equal(res.statusCode, 400)
      assert.match((res.json() as { error: { message: string } }).error.message, /Failed to parse calendar specification/)
    })

    it('a cadence GENERATES the schedule, and that is what systemd is asked about', async () => {
      const analyze: string[][] = []
      const mock = mockOf(server)
      const orig = mock.exec.bind(mock)
      mock.exec = async (command, args, o): Promise<ExecResult> => {
        if (command === SYSTEMD_ANALYZE)
          analyze.push(args)
        return orig(command, args, o)
      }
      const job = await createTask({ cadence: { kind: 'weekly', days: ['Thu', 'Tue'], time: '03:30' }, schedule: 'Mon *-*-* 09:00:00' })
      assert.equal(job.status, 'completed')
      assert.deepEqual(analyze.at(-1), ['calendar', 'Tue,Thu 03:30'])
      const timer = await readFile(join(systemdDir, 'anas-cloud-offsite.timer'), 'utf-8')
      assert.match(timer, /^OnCalendar=Tue,Thu 03:30$/m)
    })

    it('409s on a duplicate name', async () => {
      await createTask()
      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks', headers: JSON_HEADERS, payload: taskBody() })
      assert.equal(res.statusCode, 409)
      assert.match((res.json() as { error: { message: string } }).error.message, /already exists/)
    })

    it('400s on a bad body: a relative source, a bogus bwlimit, an illegal name', async () => {
      for (const payload of [
        taskBody({ source: 'relative/path' }),
        taskBody({ bwlimit: 'fast' }),
        taskBody({ name: 'Not Valid' }),
        taskBody({ mode: 'two-way' }),
      ]) {
        const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks', headers: JSON_HEADERS, payload })
        assert.equal(res.statusCode, 400, JSON.stringify(payload))
      }
    })

    it('401s without identity', async () => {
      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks', headers: { 'content-type': 'application/json' }, payload: taskBody() })
      assert.equal(res.statusCode, 401)
    })
  })

  describe('GET /v1/cloud/tasks', () => {
    it('is an empty grid with no units, and carries the derived status once there is one', async () => {
      const empty = await server.inject({ method: 'GET', url: '/v1/cloud/tasks', headers: IDENTITY })
      assert.equal(empty.statusCode, 200)
      assert.deepEqual((empty.json() as { data: CloudSyncTaskView[] }).data, [])

      await createTask()
      const res = await server.inject({ method: 'GET', url: '/v1/cloud/tasks', headers: IDENTITY })
      const rows = (res.json() as { data: CloudSyncTaskView[] }).data
      assert.equal(rows.length, 1)
      assert.equal(rows[0].name, 'offsite')
      assert.equal(rows[0].remote, 'gt')
      assert.equal(rows[0].mode, 'copy', 'copy is the default mode')
      assert.equal(rows[0].notify, 'always', 'backup parity')
      assert.ok('lastRunResult' in rows[0] && 'nextRunAt' in rows[0] && 'overdue' in rows[0])
    })

    it('carries runningProgress only while a run actually executes (additive, absent otherwise)', async () => {
      await createTask()
      const res = await server.inject({ method: 'GET', url: '/v1/cloud/tasks', headers: IDENTITY })
      const rows = (res.json() as { data: CloudSyncTaskView[] }).data
      assert.equal(rows[0].runningProgress, undefined)
    })

    it('own.13 fold: a unit directory that cannot be listed answers 503, not an empty grid', async () => {
      // A FILE where the unit directory should be: the store cannot list it.
      await rm(systemdDir, { recursive: true, force: true })
      await writeFile(systemdDir, 'not a directory', 'utf-8')
      const res = await server.inject({ method: 'GET', url: '/v1/cloud/tasks', headers: IDENTITY })
      assert.equal(res.statusCode, 503, res.body)
      assert.equal((res.json() as { error: { code: string } }).error.code, 'UNAVAILABLE')
      assert.match((res.json() as { error: { message: string } }).error.message, /could not be listed/)
    })

    it('own.13 change 5: names the units it could not read, and omits the field when it could read them all', async () => {
      await createTask()
      const clean = await server.inject({ method: 'GET', url: '/v1/cloud/tasks', headers: IDENTITY })
      assert.equal((clean.json() as { unreadableTasks?: unknown }).unreadableTasks, undefined)

      await writeFile(join(systemdDir, 'anas-cloud-broken.service'), '[Unit]\nDescription=broken\n')
      const res = await server.inject({ method: 'GET', url: '/v1/cloud/tasks', headers: IDENTITY })
      const body = res.json() as { data: CloudSyncTaskView[], unreadableTasks?: { name: string, reason: string }[] }
      assert.equal(body.data.length, 1, 'the readable task still lists')
      assert.deepEqual(body.unreadableTasks?.map(u => u.name), ['broken'])
      assert.match(body.unreadableTasks![0]!.reason, /no valid X-ANAS-Task JSON/)
    })
  })

  describe('GET /v1/cloud/tasks/:name', () => {
    it('404s for an unknown task and 400s for an illegal name', async () => {
      const missing = await server.inject({ method: 'GET', url: '/v1/cloud/tasks/nosuch', headers: IDENTITY })
      assert.equal(missing.statusCode, 404)
      const bad = await server.inject({ method: 'GET', url: '/v1/cloud/tasks/NOT%20VALID', headers: IDENTITY })
      assert.equal(bad.statusCode, 400)
    })

    it('returns the units as written plus the derived facts', async () => {
      await createTask()
      const res = await server.inject({ method: 'GET', url: '/v1/cloud/tasks/offsite', headers: IDENTITY })
      assert.equal(res.statusCode, 200)
      const detail = (res.json() as { data: CloudSyncTaskDetail }).data
      assert.equal(detail.task.name, 'offsite')
      assert.match(detail.unit, /X-ANAS-Task=/)
      assert.match(detail.timer, /OnCalendar=/)
      // The consistency derivation fails OPEN on a mock node with no findmnt —
      // absent or `live`, never a snapshot claim it cannot back up.
      assert.ok(detail.consistency === undefined || detail.consistency.consistency === 'live')
    })
  })

  describe('PUT /v1/cloud/tasks/:name', () => {
    it('rewrites the units', async () => {
      await createTask()
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/cloud/tasks/offsite',
        headers: JSON_HEADERS,
        payload: taskBody({ mode: 'sync', excludes: ['*.tmp'], enabled: false }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const unit = await readFile(join(systemdDir, 'anas-cloud-offsite.service'), 'utf-8')
      assert.match(unit, /"mode":"sync"/)
      assert.match(unit, /"excludes":\["\*\.tmp"\]/)
      const argv = mockOf(server).calls.filter(c => c.command === SYSTEMCTL).map(c => c.args.join(' '))
      assert.ok(argv.includes('disable --now anas-cloud-offsite.timer'))
    })

    it('404s for a task that does not exist, 400s on a name mismatch', async () => {
      const missing = await server.inject({ method: 'PUT', url: '/v1/cloud/tasks/nosuch', headers: JSON_HEADERS, payload: taskBody({ name: 'nosuch' }) })
      assert.equal(missing.statusCode, 404)

      await createTask()
      const mismatch = await server.inject({ method: 'PUT', url: '/v1/cloud/tasks/offsite', headers: JSON_HEADERS, payload: taskBody({ name: 'other' }) })
      assert.equal(mismatch.statusCode, 400)
      assert.match((mismatch.json() as { error: { message: string } }).error.message, /does not match URL/)
    })

    it('still refuses an unknown remote on an update', async () => {
      await createTask()
      const res = await server.inject({ method: 'PUT', url: '/v1/cloud/tasks/offsite', headers: JSON_HEADERS, payload: taskBody({ remote: 'nosuch' }) })
      assert.equal(res.statusCode, 400)
    })
  })

  describe('DELETE /v1/cloud/tasks/:name', () => {
    it('removes both units and touches nothing at the remote', async () => {
      await createTask()
      const res = await server.inject({ method: 'DELETE', url: '/v1/cloud/tasks/offsite', headers: IDENTITY })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')

      const grid = await server.inject({ method: 'GET', url: '/v1/cloud/tasks', headers: IDENTITY })
      assert.deepEqual((grid.json() as { data: CloudSyncTaskView[] }).data, [])
      // No rclone verb ran: deleting a schedule is not deleting data.
      assert.ok(!mockOf(server).calls.some(c => c.command === RCLONE && (c.args.includes('purge') || c.args.includes('delete'))))
    })

    it('404s for an unknown task', async () => {
      const res = await server.inject({ method: 'DELETE', url: '/v1/cloud/tasks/nosuch', headers: IDENTITY })
      assert.equal(res.statusCode, 404)
    })
  })

  describe('POST /v1/cloud/tasks/:name/run', () => {
    it('404s for an unknown task, 400s on a bad body', async () => {
      const missing = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/nosuch/run', headers: JSON_HEADERS, payload: {} })
      assert.equal(missing.statusCode, 404)

      await createTask()
      const bad = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/offsite/run', headers: JSON_HEADERS, payload: { direct: 'yes' } })
      assert.equal(bad.statusCode, 400)
    })

    it('own.13 2a fold C4: run-now of a present unit ANAS cannot use answers 503 naming the file', async () => {
      const path = join(systemdDir, 'anas-cloud-offsite.service')
      for (const [state, reason] of [
        ['unparseable', /no valid X-ANAS-Task JSON/],
        ['unreadable', /\(EISDIR\)/],
        ['name-mismatch', /names the task 'original', not 'offsite'/],
      ] as const) {
        await createTask()
        if (state === 'unreadable') {
          await rm(path, { force: true })
          await mkdir(path)
        }
        else if (state === 'name-mismatch') {
          const text = await readFile(path, 'utf-8')
          await writeFile(path, text.replace(/"name":"offsite"/, '"name":"original"'))
        }
        else {
          await writeFile(path, '[Unit]\nDescription=broken\n')
        }
        const mock = mockOf(server)
        mock.calls.length = 0
        const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/offsite/run', headers: JSON_HEADERS, payload: {} })
        assert.equal(res.statusCode, 503, `${state}: ${res.body}`)
        assert.equal((res.json() as { error: { code: string } }).error.code, 'UNAVAILABLE', state)
        const message = (res.json() as { error: { message: string } }).error.message
        assert.match(message, new RegExp(`A unit file for cloud sync task 'offsite' already exists at ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), state)
        assert.match(message, reason, state)
        assert.match(message, /Fix or remove that file, then try again\./, state)
        assert.ok(!mock.calls.some(c => c.command === SYSTEMCTL && c.args[0] === 'start'), `${state}: systemctl start never ran`)
        await rm(path, { recursive: true, force: true })
      }
    })

    it('a Run-Now on a run already in flight answers 409 naming the run, and submits no job (rclone.3 human-pass finding 1)', async () => {
      await createTask()
      // The unit is mid-run as systemd reports it, started at this timestamp.
      mockOf(server).addFixture({
        command: SYSTEMCTL,
        args: ['show', 'anas-cloud-offsite.service', '-p', 'ActiveState,InactiveExitTimestamp'],
        result: {
          stdout: `ActiveState=active\nInactiveExitTimestamp=${Date.parse('2026-09-25T10:00:00Z') * 1000}\n`,
          stderr: '',
          exitCode: 0,
        },
      })
      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/offsite/run', headers: JSON_HEADERS, payload: {} })
      assert.equal(res.statusCode, 409)
      const message = (res.json() as { error: { code: string, message: string } }).error
      assert.equal(message.code, 'CONFLICT')
      assert.match(
        message.message,
        /Cloud sync task 'offsite' is already running since 2026-09-25T10:00:00\.000Z; it continues under systemd — wait for it to finish/,
      )
      // Nothing was submitted: no supervising job sits "waiting" in the list.
      const jobs = await server.inject({ method: 'GET', url: '/v1/jobs', headers: IDENTITY })
      assert.ok(!((jobs.json() as { data: { operation: string }[] }).data ?? []).some(j => j.operation === 'cloud.task.run'))
    })

    it('a DIRECT run bypasses the running gate — the recursion guard only ever starts work', async () => {
      await createTask()
      mockOf(server).addFixture({
        command: SYSTEMCTL,
        args: ['show', 'anas-cloud-offsite.service', '-p', 'ActiveState,InactiveExitTimestamp'],
        result: {
          stdout: `ActiveState=active\nInactiveExitTimestamp=${Date.parse('2026-09-25T10:00:00Z') * 1000}\n`,
          stderr: '',
          exitCode: 0,
        },
      })
      // The direct path never asks the gate (and this test's task has no
      // source on disk, so the run fails at its own guard — the 202 is the
      // point, not the outcome).
      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/offsite/run', headers: RUNNER_HEADERS, payload: { direct: true } })
      assert.equal(res.statusCode, 202)
      await waitForJob(server, (res.json() as JobAccepted).job.id)
    })

    it('cr.56 (review L10): a DIRECT run from a CLIENT is refused 403 naming the flag — with the unit mid-run, no job is submitted and rclone never runs', async () => {
      await createTask()
      const mock = mockOf(server)
      mock.addFixture({
        command: SYSTEMCTL,
        args: ['show', 'anas-cloud-offsite.service', '-p', 'ActiveState,InactiveExitTimestamp'],
        result: {
          stdout: `ActiveState=active\nInactiveExitTimestamp=${Date.parse('2026-09-25T10:00:00Z') * 1000}\n`,
          stderr: '',
          exitCode: 0,
        },
      })
      mock.calls.length = 0
      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/offsite/run', headers: JSON_HEADERS, payload: { direct: true } })
      assert.equal(res.statusCode, 403)
      const { error } = res.json() as { error: { code: string, message: string } }
      assert.equal(error.code, 'FORBIDDEN')
      assert.match(error.message, /^Cloud sync task 'offsite': 'direct' is the task runner's own flag .* and is refused from a client — run the task with Run Now, without 'direct', which starts that unit$/)
      const jobs = await server.inject({ method: 'GET', url: '/v1/jobs', headers: IDENTITY })
      assert.ok(!((jobs.json() as { data: { operation: string }[] }).data ?? []).some(j => j.operation === 'cloud.task.run'))
      assert.equal(mock.calls.some(c => c.command === RCLONE), false)
    })

    it('a UI Run-Now (no direct) starts and supervises the task\'s own unit', async () => {
      await createTask()
      const mock = mockOf(server)
      // The supervised run as systemd reports it: idle, then a fresh invocation
      // that goes terminal with a success.
      mock.addFixture({
        command: SYSTEMCTL,
        args: ['show', 'anas-cloud-offsite.service', '-p', 'ActiveState,Result,ExecMainStatus,InvocationID'],
        results: [
          { stdout: 'ActiveState=inactive\nResult=success\nInvocationID=OLD\n', stderr: '', exitCode: 0 },
          { stdout: 'ActiveState=activating\nResult=success\nInvocationID=NEW\n', stderr: '', exitCode: 0 },
          { stdout: 'ActiveState=inactive\nResult=success\nExecMainStatus=0\nInvocationID=NEW\n', stderr: '', exitCode: 0 },
        ],
      })
      mock.addFixture({
        command: '/usr/bin/journalctl',
        result: {
          stdout: '2026-09-24T02:00:07+0000 pve1 anas-cloud-offsite[9]: '
            + '{"task":"offsite","result":{"status":"success","mode":"copy","bytes":4096,"transfers":1}}',
          stderr: '',
          exitCode: 0,
        },
      })

      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/offsite/run', headers: JSON_HEADERS, payload: {} })
      assert.equal(res.statusCode, 202)
      // Supervision polls systemd every 2s, so this takes a few seconds.
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id, 2000)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const argv = mock.calls.filter(c => c.command === SYSTEMCTL).map(c => c.args.join(' '))
      assert.ok(argv.includes('start --no-block anas-cloud-offsite.service'), argv.join(' | '))
      // rclone's counters travel back from the runner's journal result.
      assert.deepEqual(
        (job.result as { status: string, run?: { bytes?: number } }),
        { status: 'success', alreadyRunning: false, run: { status: 'success', mode: 'copy', bytes: 4096, transfers: 1 } } as never,
      )
    })

    it('rclone.5: Cancel run through the API — 409 headline, SIGINT on the replay, the run ends `cancelled`, no notification', async () => {
      await writeFile(join(srcDir, 'a.jpg'), 'x', 'utf-8')
      await createTask({ source: srcDir, notify: 'always' })
      const mock = mockOf(server)
      mock.addFixture({ command: '/usr/bin/perl', result: { stdout: '', stderr: '', exitCode: 0 } })
      // rclone as a LIVE child: its progress so far, then it runs until SIGINT.
      mock.addFixture({
        command: RCLONE,
        result: { stdout: '', stderr: `${JSON.stringify({ level: 'info', msg: 'stats', stats: { bytes: 1203, totalBytes: 9800, transfers: 3, checks: 0, deletes: 0, errors: 0, elapsedTime: 30, eta: 60 } })}\n`, exitCode: 0 },
        live: { onSignal: { stdout: '', stderr: '', exitCode: 1, signal: 'SIGINT' } },
      })
      // The unit is mid-run, so the grid names the job to cancel.
      mock.addFixture({
        command: SYSTEMCTL,
        args: ['show', 'anas-cloud-offsite.service', '-p', 'ActiveState,Result,ExecMainStatus,ExecMainExitTimestamp,InactiveEnterTimestamp'],
        result: { stdout: 'ActiveState=active\n', stderr: '', exitCode: 0 },
      })
      // The settle after the cancel (0.4.1): the runner exits 130 at its next
      // poll, the unit goes terminal failed, and the daemon reset-faileds it
      // so it never sits in `systemctl --failed`.
      mock.addFixture({
        command: SYSTEMCTL,
        args: ['show', 'anas-cloud-offsite.service', '-p', 'ActiveState,Result,ExecMainStatus,InvocationID'],
        results: [
          { stdout: 'ActiveState=activating\nResult=success\n', stderr: '', exitCode: 0 },
          { stdout: 'ActiveState=failed\nResult=exit-code\nExecMainStatus=130\n', stderr: '', exitCode: 0 },
        ],
      })
      mock.calls.length = 0

      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/offsite/run', headers: RUNNER_HEADERS, payload: { direct: true } })
      const runId = (res.json() as JobAccepted).job.id
      for (let i = 0; i < 200 && !mock.calls.some(c => c.command === RCLONE && (c.args[0] === 'copy' || c.args[0] === 'sync')); i++)
        await new Promise(r => setTimeout(r, 5))

      const list = await server.inject({ method: 'GET', url: '/v1/cloud/tasks', headers: IDENTITY })
      const row = (list.json() as { data: CloudSyncTaskView[] }).data.find(t => t.name === 'offsite')
      assert.equal(row?.runningJobId, runId, 'the grid names the direct job Cancel run targets')
      assert.match(row?.runningProgress ?? '', /1203 of 9800 bytes/)

      const first = await server.inject({ method: 'POST', url: `/v1/jobs/${runId}/cancel`, headers: IDENTITY })
      assert.equal(first.statusCode, 409)
      const err = (first.json() as { error: { message: string, warnings: string[] } }).error
      assert.match(err.message, /^Cloud sync task 'offsite' has been running for \d+ s — copy: 1203 of 9800 bytes, 3 transferred, 0 checked, 0 deleted, 0 errors, ETA 60s; cancelling stops it here$/)
      assert.equal(err.warnings[1], 'Files already copied stay at the destination. A sync run stopped part-way leaves the destination between two states until the next run completes.')
      assert.equal(mock.signals.length, 0, 'nothing signalled before the confirmation')

      const confirm = await server.inject({
        method: 'POST',
        url: `/v1/jobs/${runId}/cancel`,
        headers: { ...IDENTITY, 'x-anas-request-id': randomUUID(), 'x-anas-confirm': String(first.headers['x-anas-confirm-code']) },
      })
      assert.equal(confirm.statusCode, 202, confirm.body)
      assert.equal((await waitForJob(server, (confirm.json() as JobAccepted).job.id)).status, 'completed')

      let run: Job | undefined
      for (let i = 0; i < 100; i++) {
        run = ((await server.inject({ method: 'GET', url: `/v1/jobs/${runId}`, headers: IDENTITY })).json() as { job: Job }).job
        if (run.status !== 'running')
          break
        await new Promise(r => setTimeout(r, 5))
      }
      assert.equal(run?.status, 'cancelled')
      assert.match((run?.result as { reason: string }).reason, /^cancelled by root@pam at /)
      assert.deepEqual(mock.signals.map(s => s.signal), ['SIGINT'])
      assert.equal(mock.calls.filter(c => c.command === '/usr/bin/perl').length, 0, 'a cancel never notifies')
      // The settle (0.4.1): once the unit read terminal-failed with the cancel
      // exit, exactly one reset-failed of the task's unit was issued — the
      // unit leaves systemd's failed list while the row keeps reading
      // cancelled.
      for (let i = 0; i < 1000 && !mock.calls.some(c => c.command === SYSTEMCTL && c.args[0] === 'reset-failed'); i++)
        await new Promise(r => setTimeout(r, 5))
      assert.deepEqual(
        mock.calls.filter(c => c.command === SYSTEMCTL && c.args[0] === 'reset-failed').map(c => c.args.join(' ')),
        ['reset-failed anas-cloud-offsite.service'],
      )
    })

    it('rclone.5 review: a cancel accepted MID-PRE-FLIGHT ends the run cancelled at the next boundary — no snapshot, no exec', async () => {
      await writeFile(join(srcDir, 'a.jpg'), 'x', 'utf-8')
      await createTask({ source: srcDir, notify: 'always' })
      const mock = mockOf(server)
      mock.addFixture({ command: '/usr/bin/perl', result: { stdout: '', stderr: '', exitCode: 0 } })
      // The boundary scan as a live child: the body BLOCKS in its pre-flight
      // (the guard, the stat and the listing are behind it), so the test can
      // accept a cancel before the run's first mutation.
      mock.addFixture({ command: TIMEOUT, live: { signalsToExit: Number.POSITIVE_INFINITY } })
      // The source guard's bounded `realpath` (ident.4 (c)) is a `timeout`
      // child too — answered at once, so the scan is still the blocker.
      mock.addFixture({ command: TIMEOUT, args: ['-s', 'KILL', '5', '/usr/bin/realpath', '-e', '--', srcDir], result: { stdout: `${srcDir}\n`, stderr: '', exitCode: 0 } })
      // cr3 CLOUD-M6: so is the source's liveness probe (`timeout 2 stat -f`).
      mock.addFixture({ command: TIMEOUT, args: sharePathProbeArgs(srcDir), result: { stdout: '2fc12fc1\n', stderr: '', exitCode: 0 } })
      mock.calls.length = 0

      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/offsite/run', headers: RUNNER_HEADERS, payload: { direct: true } })
      const runId = (res.json() as JobAccepted).job.id
      for (let i = 0; i < 200 && !mock.calls.some(c => isRcloneOrScan(c)); i++)
        await new Promise(r => setTimeout(r, 5))

      const first = await server.inject({ method: 'POST', url: `/v1/jobs/${runId}/cancel`, headers: IDENTITY })
      assert.equal(first.statusCode, 409)
      const confirm = await server.inject({
        method: 'POST',
        url: `/v1/jobs/${runId}/cancel`,
        headers: { ...IDENTITY, 'x-anas-request-id': randomUUID(), 'x-anas-confirm': String(first.headers['x-anas-confirm-code']) },
      })
      assert.equal(confirm.statusCode, 202, confirm.body)
      assert.equal(
        (await waitForJob(server, (confirm.json() as JobAccepted).job.id)).status,
        'completed',
        'the cancel is accepted at once: the run has no child to signal',
      )

      mock.finishLive() // release the blocked scan; the body walks into the next boundary
      let run: Job | undefined
      for (let i = 0; i < 200; i++) {
        run = (await server.inject({ method: 'GET', url: `/v1/jobs/${runId}`, headers: IDENTITY }).then(r => r.json() as { job: Job })).job
        if (run.status !== 'running')
          break
        await new Promise(r => setTimeout(r, 5))
      }
      assert.equal(run?.status, 'cancelled', JSON.stringify(run?.error))
      assert.match((run.result as { reason: string }).reason, /^cancelled by root@pam at /)
      assert.equal(mock.signals.length, 0, 'nothing was ever signalled')
      assert.equal(mock.calls.filter(c => c.command === RCLONE).length, 0, 'the exec never happened')
      assert.equal(mock.calls.filter(c => c.command === '/usr/bin/perl').length, 0, 'a cancel never notifies')
    })

    it('a DIRECT run never re-enters systemctl — the recursion guard', async () => {
      await createTask({ source: '/nonexistent/source' })
      const before = mockOf(server).calls.filter(c => c.command === SYSTEMCTL).length
      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/offsite/run', headers: RUNNER_HEADERS, payload: { direct: true } })
      assert.equal(res.statusCode, 202)
      // The source does not exist, so the run FAILS at the guard — which is
      // exactly what proves the direct path ran the work rather than the unit.
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'failed')
      assert.match(job.error?.message ?? '', /does not exist or is not a directory/)
      const after = mockOf(server).calls.filter(c => c.command === SYSTEMCTL && c.args[0] === 'start')
      assert.deepEqual(after, [], 'no systemctl start from the direct path')
      assert.ok(before >= 0)
    })
  })

  describe('the remotes DELETE refusal now reads the real task store', () => {
    it('409s naming every task that references the remote', async () => {
      await createTask({ name: 'zeta' })
      await createTask({ name: 'alpha' })
      const res = await server.inject({ method: 'DELETE', url: '/v1/cloud/remotes/gt', headers: IDENTITY })
      assert.equal(res.statusCode, 409)
      const message = (res.json() as { error: { message: string } }).error.message
      assert.match(message, /remote 'gt' is used by cloud sync task\(s\): alpha, zeta/)
      assert.match(message, /remove or retarget them first/)
      // The section is still in the file.
      assert.match(await readFile(configFile, 'utf-8'), /^\[gt\]$/m)
    })

    it('lets the delete through once no task names the remote', async () => {
      await createTask()
      const removeTask = await server.inject({ method: 'DELETE', url: '/v1/cloud/tasks/offsite', headers: IDENTITY })
      await waitForJob(server, (removeTask.json() as JobAccepted).job.id)

      const res = await server.inject({ method: 'DELETE', url: '/v1/cloud/remotes/gt', headers: IDENTITY })
      assert.equal(res.statusCode, 202, res.body)
      // Let the section removal finish before the fixture directory goes away.
      const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.ok(!(await readFile(configFile, 'utf-8')).includes('[gt]'))
    })
  })

  describe('POST /v1/cloud/tasks/preview (rclone.2 addendum)', () => {
    /** Replay one captured dry-run log for whatever `timeout` wraps. */
    async function replayDryRun(stderrFile: string, exitCode = 0) {
      mockOf(server).addFixture({
        command: TIMEOUT,
        // cr3 CLOUD-M6: the rclone child only, never the source's liveness probe.
        argsMatch: args => args.includes(RCLONE),
        result: { stdout: '', stderr: await readFile(stderrFile, 'utf-8'), exitCode },
      })
    }

    it('previews a SAVED task by name and lists its would-be deletes — a READ job (cr.48), the counters in its result', async () => {
      await createTask({ source: srcDir })
      await replayDryRun(DRY_RUN_DELETE_LOG)

      const { job, data } = await previewJob(server, { name: 'offsite' })
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const body = { data }
      // The counters are rclone's final stats object from the captured log.
      assert.deepEqual(
        { transfers: body.data.transfers, bytes: body.data.bytes, checks: body.data.checks, deletes: body.data.deletes },
        { transfers: 0, bytes: 0, checks: 3, deletes: 1 },
      )
      assert.deepEqual(body.data.deletedFiles, ['b.bin'])
      assert.equal(body.data.deletedTotal, 1)
      assert.deepEqual(body.data.errors, [])
      assert.equal(body.data.truncated, false)
    })

    it('previews the INLINE form and issues the run\'s own argv plus --dry-run', async () => {
      await replayDryRun(DRY_RUN_DELETE_LOG)

      const { data } = await previewJob(server, { source: srcDir, remote: 'gt', path: 'dst/preview', mode: 'sync' })
      assert.deepEqual(data.deletedFiles, ['b.bin'])

      // The argv is the run's command, the live source, --dry-run.
      const call = mockOf(server).calls.find(c => isRcloneOrScan(c))
      assert.ok(call, 'the preview runs through the timeout ceiling')
      assert.deepEqual(call!.args.slice(0, 5), [String(PREVIEW_TIMEOUT_S), RCLONE, 'sync', srcDir, 'gt:dst/preview'])
      assert.equal(call!.args.at(-1), '--dry-run')
      // And it read the LIVE tree: no snapshot machinery ran at all.
      // cr3 CLOUD-H3: the look derives the consistency now (the run's reads —
      // `zfs list`/`get`, never a snapshot listing); still no snapshot.
      assert.ok(mockOf(server).calls.filter(c => c.command === '/usr/sbin/zfs').every(c => (c.args[0] === 'list' || c.args[0] === 'get') && !c.args.includes('snapshot')), 'no zfs call but read-only facts — a preview takes no snapshot')
    })

    it('404s for an unknown task name', async () => {
      const res = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/preview', headers: JSON_HEADERS, payload: { name: 'nosuch' } })
      assert.equal(res.statusCode, 404)
      assert.match((res.json() as { error: { message: string } }).error.message, /Cloud sync task 'nosuch' not found/)
    })

    it('400s on a bad body, naming the field', async () => {
      // Neither arm: no name, no task.
      const empty = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/preview', headers: JSON_HEADERS, payload: {} })
      assert.equal(empty.statusCode, 400)
      assert.match((empty.json() as { error: { message: string } }).error.message, /source/)

      // The inline arm with a bad field: the field is named, as on the other doors.
      const bad = await server.inject({
        method: 'POST',
        url: '/v1/cloud/tasks/preview',
        headers: JSON_HEADERS,
        payload: { source: 'relative/path', remote: 'gt' },
      })
      assert.equal(bad.statusCode, 400)
      assert.match((bad.json() as { error: { message: string } }).error.message, /source/)

      // The name arm with a bad name.
      const badName = await server.inject({ method: 'POST', url: '/v1/cloud/tasks/preview', headers: JSON_HEADERS, payload: { name: 'Not Valid' } })
      assert.equal(badName.statusCode, 400)
      assert.match((badName.json() as { error: { message: string } }).error.message, /name/)
    })

    it('refuses an unmounted-mount source with 400, naming the mount — and never issues the dry run', async () => {
      // The boot-race shape the guard exists for: an fstab CIFS entry that is
      // not in the mount table.
      await writeFile(fstab, 'UUID=deadbeef / ext4 defaults 0 1\n//nas/pictures /mnt/pictures cifs nofail 0 0\n', 'utf-8')
      mockOf(server).addFixture({
        command: FINDMNT,
        args: ['--json'],
        result: { stdout: JSON.stringify({ filesystems: [{ target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw' }] }), stderr: '', exitCode: 0 },
      })

      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/tasks/preview',
        headers: JSON_HEADERS,
        payload: { source: '/mnt/pictures', remote: 'gt' },
      })
      assert.equal(res.statusCode, 400)
      const message = (res.json() as { error: { message: string } }).error.message
      assert.match(message, /\/mnt\/pictures is a mount defined in \/etc\/fstab but not mounted right now/)
      assert.match(message, /Mount \/mnt\/pictures and run it again\./)
      assert.ok(!mockOf(server).calls.some(c => isRcloneOrScan(c)), 'the dry run is never issued')
    })

    it('401s without identity', async () => {
      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/tasks/preview',
        headers: { 'content-type': 'application/json' },
        payload: { source: srcDir, remote: 'gt' },
      })
      assert.equal(res.statusCode, 401)
    })

    it('identity is checked BEFORE the store read: an unknown task without identity is 401, not 404', async () => {
      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/tasks/preview',
        headers: { 'content-type': 'application/json' },
        payload: { name: 'nosuch' },
      })
      assert.equal(res.statusCode, 401, 'the door\'s own order: who, then what')
    })

    it('a body carrying BOTH `name` and an inline form previews the INLINE one — no store read, no 404', async () => {
      // The wizard previewing unsaved edits to a task that IS saved: the
      // numbers must be the EDITS'. `name` alone is the saved-task arm.
      await createTask({ source: srcDir, path: 'dst/saved' })
      await replayDryRun(DRY_RUN_DELETE_LOG)

      assert.equal((await previewJob(server, { name: 'offsite', source: srcDir, remote: 'gt', path: 'dst/inline', mode: 'sync' })).job.status, 'completed')
      const call = mockOf(server).calls.find(c => isRcloneOrScan(c))
      assert.ok(call, 'the dry run was issued')
      assert.deepEqual(call!.args.slice(2, 5), ['sync', srcDir, 'gt:dst/inline'], 'the INLINE destination and mode, not the saved task\'s')

      // And a name that is NOT saved rides along with an inline form just the
      // same — the inline arm never touches the store, so there is no 404.
      await replayDryRun(DRY_RUN_DELETE_LOG)
      const unsaved = await previewJob(server, { name: 'nosuch', source: srcDir, remote: 'gt', path: 'dst/inline', mode: 'copy' })
      assert.equal(unsaved.job.status, 'completed')
    })

    it('an INTERNAL fault inside the dry run FAILS the read job with its own message — never a 400 dressed up as the operator\'s mistake', async () => {
      // Only the typed guard refusal is the operator's to fix. A broken
      // executor answered 400 would send them looking at their own input.
      const mock = mockOf(server)
      const orig = mock.exec.bind(mock)
      mock.exec = async (cmd: string, args: string[], opts?: Parameters<typeof orig>[2]): Promise<ExecResult> => {
        // The DRY RUN's child (cr3, second review: the door's checked
        // `timeout ... realpath` is a `timeout` child too, and must answer).
        if (cmd === TIMEOUT && args.includes(RCLONE))
          throw new Error('boom')
        return orig(cmd, args, opts)
      }

      const { job } = await previewJob(server, { source: srcDir, remote: 'gt' })
      assert.equal(job.status, 'failed')
      assert.equal(job.error?.code, 'JOB_FAILED')
      assert.equal(job.error?.message, 'boom')
    })
  })
})
