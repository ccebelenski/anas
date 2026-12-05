import type { CloudProvider, CloudRemotesResponse, Job, JobAccepted } from '@anas/shared'
import type { FastifyInstance } from 'fastify'
import type { ExecOptions, ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { MockExecutor } from '../../executor/mock.js'
import { JobQueue } from '../../jobs/queue.js'
import { listSections, parseRcloneConf } from '../../parsers/rclone-conf.js'
import { createServer } from '../../server.js'
import { OAUTH_TOKEN_ERROR, RCLONE, rcloneBaseArgs } from '../../services/rclone-config.js'
import { PROBE_REMOTE_NAME, probeArgs } from '../../services/rclone-probe.js'
import { cloudRoutes, RCLONE_CONFIG_CHANGED, RCLONE_NOT_INSTALLED } from '../cloud.js'
import { settleJobs } from './settle-jobs.js'

/**
 * A READABLE mount table for every cloud test world (the cr3 backup hand-off):
 * the source guard refuses a source whose mount table could not be read, so a
 * world that answers no `findmnt` would refuse every run and preview. A
 * command-only fixture: a test's own exact `findmnt --json` fixture still wins.
 */
const READABLE_MOUNT_TABLE = JSON.stringify({ filesystems: [{ target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw' }] })

// The REAL 1.60.1 provider capture — the `config providers` fixture returns
// the raw bytes verbatim (the route trims them, like the real binary's output).
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/rclone/providers-1.60.1.json')
const PROVIDERS_STDOUT = await readFile(FIXTURE, 'utf-8')
/** rclone's own encrypted rclone.conf (fixtures/rclone/config-encrypted-1.75.2.conf; cr3 CLOUD-L12). */
const ENCRYPTED_CONF = await readFile(join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/rclone/config-encrypted-1.75.2.conf'), 'utf-8')

// The shared own-client vectors, read straight from the shared package — the
// three consumers (this suite, the shared unit test, the dialog-contracts
// harness) cannot drift.
const OWN_CLIENT_CASES: { name: string, backend: string, options: Record<string, string>, ok: boolean, message?: string }[] = JSON.parse(
  await readFile(join(dirname(fileURLToPath(import.meta.url)), '../../../../shared/test-vectors/own-client.json'), 'utf-8'),
)

const IDENTITY = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY, 'content-type': 'application/json' }

/** A saved sftp remote exactly as ANAS would have written it. */
const GT_SECTION = '[gt]\ntype = sftp\nhost = 127.0.0.1\nuser = rclonegt\npass = mock-obscured\n'

/** The captured 1.60.1 failure line (auth bucket) — stderr verbatim. */
const AUTH_STDERR = '2026/09/23 22:25:27 Failed to create file system for "gt:": NewFs: couldn\'t connect SSH: '
  + 'ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain\n'
const UNREACHABLE_STDERR = '2026/09/23 22:26:19 Failed to create file system for "gt:": NewFs: couldn\'t connect SSH: '
  + 'dial tcp 192.0.2.1:22: i/o timeout\n'
const NOT_FOUND_STDERR = '2026/09/23 22:25:03 Failed to lsjson with 2 errors: last error was: error in ListJSON: directory not found\n'
const UNKNOWN_REMOTE_STDERR = '2026/09/23 22:26:39 Failed to create file system for "nosuch:": didn\'t find section in config file\n'

function mockOf(server: ReturnType<typeof createServer>): MockExecutor {
  return (server as unknown as { executor: MockExecutor }).executor
}

async function waitForJob(server: ReturnType<typeof createServer> | FastifyInstance, id: string): Promise<Job> {
  for (let i = 0; i < 50; i++) {
    const res = await server.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY })
    const { job } = res.json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed')
      return job
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`Job ${id} did not finish`)
}

/**
 * cr.48 — the remote Test is a READ job: 202 with `read.cloud.remote.test`,
 * the verdict in `job.result`. Answers the settled job (completed or failed).
 */
async function testJob(server: ReturnType<typeof createServer> | FastifyInstance, payload: unknown): Promise<Job> {
  const res = await server.inject({ method: 'POST', url: '/v1/cloud/remotes/test', headers: JSON_HEADERS, payload: JSON.stringify(payload) })
  assert.equal(res.statusCode, 202, res.body)
  const accepted = (res.json() as { job: { id: string, operation: string } }).job
  // Review of cr3 (C1 depth): only the SAVED arm is the read job; the unsaved
  // dialog is its own Sys.Modify operation.
  const unsaved = typeof payload === 'object' && payload !== null && 'remote' in payload
  assert.equal(accepted.operation, unsaved ? 'cloud.remote.test' : 'read.cloud.remote.test')
  return waitForJob(server, accepted.id)
}

/** Make one command REJECT the way execFile does when its binary is missing (issue #6). */
function failToSpawn(server: ReturnType<typeof createServer>, command: string): void {
  const mock = mockOf(server)
  const orig = mock.exec.bind(mock)
  mock.exec = async (cmd: string, args: string[], execOpts?: ExecOptions): Promise<ExecResult> => {
    if (cmd === command) {
      const err = new Error(`spawn ${command} ENOENT`) as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }
    return orig(cmd, args, execOpts)
  }
}

/**
 * The rclone fixtures every cloud test runs against: the real provider
 * catalogue (the dialog's option facts), the version line, `obscure` — and
 * `config dump` DYNAMIC, re-parsing the file ANAS just wrote (the same
 * contract as the dev block in server.ts: the post-write gate behaves like
 * production, not like a canned answer).
 */
function installRcloneFixtures(mock: MockExecutor, configFile: string): void {
  mock.clearFixtures()
  mock.addFixture({ command: '/usr/bin/findmnt', result: { stdout: READABLE_MOUNT_TABLE, stderr: '', exitCode: 0 } })
  const base = rcloneBaseArgs(configFile)
  mock.addFixture({ command: RCLONE, args: ['version'], result: { stdout: 'rclone v1.60.1-DEV\n', stderr: '', exitCode: 0 } })
  mock.addFixture({ command: RCLONE, args: [...base, 'config', 'providers'], result: { stdout: PROVIDERS_STDOUT, stderr: '', exitCode: 0 } })
  mock.addFixture({ command: RCLONE, args: [...base, 'obscure', '-'], result: { stdout: 'mock-obscured\n', stderr: '', exitCode: 0 } })
  const orig = mock.exec.bind(mock)
  mock.exec = async (command, args, execOpts) => {
    if (command === RCLONE && args.at(-2) === 'config' && args.at(-1) === 'dump') {
      let text = ''
      try {
        text = await readFile(configFile, 'utf-8')
      }
      catch { /* absent file → no sections, like the real binary */ }
      const dump: Record<string, Record<string, string>> = {}
      for (const section of listSections(parseRcloneConf(text)))
        dump[section.name] = { ...section.values }
      return { stdout: JSON.stringify(dump), stderr: '', exitCode: 0 }
    }
    return orig(command, args, execOpts)
  }
}

describe('cloud remotes routes (rclone.1)', () => {
  let server: ReturnType<typeof createServer>
  let dir: string
  let configFile: string
  const saved: Record<string, string | undefined> = {}

  function setEnv(k: string, v: string) {
    saved[k] = process.env[k]
    process.env[k] = v
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cloudroutes-'))
    configFile = join(dir, 'rclone.conf')
    setEnv('ANAS_RCLONE_CONFIG', configFile)
    server = createServer({ mock: true, logger: false })
    installRcloneFixtures(mockOf(server), configFile)
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server.close()
    // A route's job can still be writing into the dir when the test resolves
    // (seen as ENOTEMPTY on CI and locally); rm retries on ENOTEMPTY/EBUSY.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined)
        delete process.env[k]
      else
        process.env[k] = v
    }
  })

  // --- GET /cloud/providers ---------------------------------------------------
  describe('GET /v1/cloud/providers', () => {
    it('returns the trimmed catalogue with the option facts intact', async () => {
      const res = await server.inject({ method: 'GET', url: '/v1/cloud/providers', headers: IDENTITY })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: CloudProvider[] }
      const sftp = data.find(p => p.name === 'sftp')
      assert.ok(sftp, 'sftp in the catalogue')
      const pass = sftp!.options.find(o => o.name === 'pass')
      assert.deepEqual(
        { secret: pass!.secret, password: pass!.password },
        { secret: true, password: true },
        'sftp pass is secret AND password-typed (obscured in the file)',
      )
      const s3 = data.find(p => p.name === 's3')
      const secretKey = s3!.options.find(o => o.name === 'secret_access_key')
      assert.deepEqual(
        { secret: secretKey!.secret, password: secretKey!.password },
        { secret: true, password: false },
        's3 secret_access_key is secret by NAME but not password-typed (stored plain)',
      )
    })
  })

  // --- GET /cloud/remotes -----------------------------------------------------
  describe('GET /v1/cloud/remotes', () => {
    it('absent file → empty remotes, unencrypted, the version and config path', async () => {
      const res = await server.inject({ method: 'GET', url: '/v1/cloud/remotes', headers: IDENTITY })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: CloudRemotesResponse }
      assert.deepEqual(data, {
        rclone: { version: '1.60.1', configFile, encrypted: false },
        remotes: [],
      })
    })

    it('secrets never come back: the value stays in the file, only secretsSet names the key', async () => {
      await writeFile(configFile, GT_SECTION, 'utf-8')
      const res = await server.inject({ method: 'GET', url: '/v1/cloud/remotes', headers: IDENTITY })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: CloudRemotesResponse }
      assert.deepEqual(data.remotes, [{
        name: 'gt',
        type: 'sftp',
        options: { host: '127.0.0.1', user: 'rclonegt' },
        secretsSet: ['pass'],
      }])
      assert.ok(!res.payload.includes('mock-obscured'), 'no secret value in the body')
    })

    it('a password-protected file → encrypted fact, empty remotes', async () => {
      // cr3 CLOUD-L12: the file IS encrypted (rclone's own marker); the
      // dump error's wording no longer decides.
      await writeFile(configFile, ENCRYPTED_CONF, 'utf-8')
      const mock = mockOf(server)
      const orig = mock.exec.bind(mock)
      mock.exec = async (command, args, execOpts) => {
        if (command === RCLONE && args.at(-2) === 'config' && args.at(-1) === 'dump')
          return { stdout: '', stderr: 'rclone: This configuration file is encrypted, please enter the password to decrypt it.\n', exitCode: 1 }
        return orig(command, args, execOpts)
      }
      const res = await server.inject({ method: 'GET', url: '/v1/cloud/remotes', headers: IDENTITY })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: CloudRemotesResponse }
      assert.equal(data.rclone.encrypted, true)
      assert.deepEqual(data.remotes, [])
    })
  })

  // --- POST /cloud/remotes ----------------------------------------------------
  describe('POST /v1/cloud/remotes', () => {
    it('create → 202 job; the file holds the OBSCURED value, the API only secretsSet', async () => {
      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes',
        headers: JSON_HEADERS,
        payload: JSON.stringify({
          name: 'gt',
          type: 'sftp',
          options: { host: '127.0.0.1', user: 'rclonegt', pass: 'gtpass' },
        }),
      })
      assert.equal(res.statusCode, 202)
      const { job } = res.json() as JobAccepted
      const done = await waitForJob(server, job.id)
      assert.equal(done.status, 'completed', done.error?.message)

      const text = await readFile(configFile, 'utf-8')
      assert.ok(text.includes('pass = mock-obscured'), 'the password-typed value went in obscured')
      assert.ok(!text.includes('gtpass'), 'the plain value never touched the file')
      const { mode } = await stat(configFile)
      assert.equal(mode & 0o777, 0o600, 'the file is 0600')

      const get = await server.inject({ method: 'GET', url: '/v1/cloud/remotes', headers: IDENTITY })
      const { data } = get.json() as { data: CloudRemotesResponse }
      assert.deepEqual(data.remotes, [{
        name: 'gt',
        type: 'sftp',
        options: { host: '127.0.0.1', user: 'rclonegt' },
        secretsSet: ['pass'],
      }])
      assert.ok(!get.payload.includes('gtpass'), 'no secret value in any response')
    })

    it('cr.64b2-iii (M): azureblob sas_url — the reply masks it, the value never rides an argv', async () => {
      // sas_url is the whole credential (a signed container URL) but is
      // `IsPassword: false` in the capture and matches no name suffix —
      // the explicit name set (SECRET_NAMES) is what makes it secret.
      const SAS = 'https://gtacct.blob.core.windows.net/container?sv=2021-08-06&sig=dummy-signature-value'
      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'az', type: 'azureblob', options: { account: 'gtacct', sas_url: SAS } }),
      })
      assert.equal(res.statusCode, 202, res.body)
      const { job } = res.json() as JobAccepted
      const done = await waitForJob(server, job.id)
      assert.equal(done.status, 'completed', done.error?.message)

      // The module's EXISTING handling for a name-rule secret that is not
      // IsPassword: stored PLAIN, never obscured (azureblob `sas_url` is
      // IsPassword false in providers-1.60.1.json — `rclone obscure -`
      // rides only the password-typed keys).
      const text = await readFile(configFile, 'utf-8')
      assert.ok(text.includes(`sas_url = ${SAS}`), 'stored plain, like every name-rule secret')

      // The reply masks it: the value never comes back, only the NAME.
      const get = await server.inject({ method: 'GET', url: '/v1/cloud/remotes', headers: IDENTITY })
      const { data } = get.json() as { data: CloudRemotesResponse }
      assert.deepEqual(data.remotes, [{
        name: 'az',
        type: 'azureblob',
        options: { account: 'gtacct' },
        secretsSet: ['sas_url'],
      }])
      assert.ok(!get.payload.includes(SAS), 'no secret value in any response')

      // The argv rule treats it as secret: the write's secret-value set
      // carries it, so it never rides a spawned argv — no call, in any
      // position, contains it.
      for (const c of mockOf(server).calls)
        assert.ok(!c.args.some(a => a.includes(SAS)), `sas_url value rode the argv of ${c.command} ${c.args.join(' ')}`)
    })

    it('a duplicate name → 409, no job', async () => {
      await writeFile(configFile, GT_SECTION, 'utf-8')
      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'gt', type: 'sftp', options: {} }),
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
      assert.match(res.json().error.message, /already exists/)
    })

    it('an encrypted file → 409 config-encrypted', async () => {
      // cr3 CLOUD-L12: the file IS encrypted (rclone's own marker).
      await writeFile(configFile, ENCRYPTED_CONF, 'utf-8')
      const mock = mockOf(server)
      const orig = mock.exec.bind(mock)
      mock.exec = async (command, args, execOpts) => {
        if (command === RCLONE && args.at(-2) === 'config' && args.at(-1) === 'dump')
          return { stdout: '', stderr: 'rclone: This configuration file is encrypted, please enter the password to decrypt it.\n', exitCode: 1 }
        return orig(command, args, execOpts)
      }
      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'gt', type: 'sftp', options: {} }),
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
      assert.match(res.json().error.message, /password-protected/)
    })

    it('no identity → 401; an invalid name → 400', async () => {
      const noId = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ name: 'gt', type: 'sftp', options: {} }),
      })
      assert.equal(noId.statusCode, 401)
      const badName = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'bad name', type: 'sftp', options: {} }),
      })
      assert.equal(badName.statusCode, 400)
    })
  })

  // --- PUT /cloud/remotes/:name ------------------------------------------------
  describe('PUT /v1/cloud/remotes/:name', () => {
    it('`type` in the body → 400, checked before the schema', async () => {
      await writeFile(configFile, GT_SECTION, 'utf-8')
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/cloud/remotes/gt',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ type: 's3', options: {} }),
      })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR')
      assert.match(res.json().error.message, /type is immutable/)
    })

    it('a JSON-primitive body ("x" — Fastify parses it) → 400, not a 500', async () => {
      await writeFile(configFile, GT_SECTION, 'utf-8')
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/cloud/remotes/gt',
        headers: JSON_HEADERS,
        payload: JSON.stringify('x'),
      })
      assert.equal(res.statusCode, 400)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR')
      assert.match(res.json().error.message, /Invalid remote update/)
    })

    it('an options update → 202 job; the untouched obscured line keeps its exact spelling', async () => {
      await writeFile(configFile, GT_SECTION, 'utf-8')
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/cloud/remotes/gt',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ options: { host: '10.0.0.9' } }),
      })
      assert.equal(res.statusCode, 202)
      const { job } = res.json() as JobAccepted
      const done = await waitForJob(server, job.id)
      assert.equal(done.status, 'completed', done.error?.message)

      const text = await readFile(configFile, 'utf-8')
      assert.ok(text.includes('host = 10.0.0.9'))
      assert.ok(text.includes('pass = mock-obscured'), 'the obscured value was never read back, never rewritten')
    })

    it('a missing remote → 404', async () => {
      const res = await server.inject({
        method: 'PUT',
        url: '/v1/cloud/remotes/nosuch',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ options: {} }),
      })
      assert.equal(res.statusCode, 404)
    })
  })

  // --- DELETE /cloud/remotes/:name ---------------------------------------------
  describe('DELETE /v1/cloud/remotes/:name', () => {
    it('remove → 202 job; the section is gone', async () => {
      await writeFile(configFile, GT_SECTION, 'utf-8')
      const res = await server.inject({ method: 'DELETE', url: '/v1/cloud/remotes/gt', headers: IDENTITY })
      assert.equal(res.statusCode, 202)
      const { job } = res.json() as JobAccepted
      const done = await waitForJob(server, job.id)
      assert.equal(done.status, 'completed', done.error?.message)
      const text = await readFile(configFile, 'utf-8')
      assert.ok(!text.includes('[gt]'))
    })

    it('a missing remote → 404', async () => {
      const res = await server.inject({ method: 'DELETE', url: '/v1/cloud/remotes/nosuch', headers: IDENTITY })
      assert.equal(res.statusCode, 404)
    })

    it('a remote another remote wraps → 409 until the wrapper is removed first (cloudproof.2 finding 4)', async () => {
      await writeFile(configFile, `${GT_SECTION}
[gtcrypt]
type = crypt
remote = gt:crypt-base
password = mock-obscured
`, 'utf-8')
      const refused = await server.inject({ method: 'DELETE', url: '/v1/cloud/remotes/gt', headers: IDENTITY })
      assert.equal(refused.statusCode, 409)
      assert.match(refused.json().error.message, /referenced by remote\(s\): gtcrypt/)

      // The wrapper removed first, the wrapped remote then deletes cleanly.
      const first = await server.inject({ method: 'DELETE', url: '/v1/cloud/remotes/gtcrypt', headers: IDENTITY })
      assert.equal(first.statusCode, 202)
      const doneFirst = await waitForJob(server, (first.json() as JobAccepted).job.id)
      assert.equal(doneFirst.status, 'completed', doneFirst.error?.message)
      const second = await server.inject({ method: 'DELETE', url: '/v1/cloud/remotes/gt', headers: IDENTITY })
      assert.equal(second.statusCode, 202)
      const doneSecond = await waitForJob(server, (second.json() as JobAccepted).job.id)
      assert.equal(doneSecond.status, 'completed', doneSecond.error?.message)
      const text = await readFile(configFile, 'utf-8')
      assert.ok(!text.includes('[gt]') && !text.includes('[gtcrypt]'))
    })
  })

  // --- the rclone write race (cr.16) -------------------------------------------
  describe('a rclone rewrite between ANAS\'s read and ANAS\'s write (cr.16)', () => {
    it('the create job fails with the reload-and-retry sentence; the file keeps rclone\'s bytes', async () => {
      await writeFile(configFile, GT_SECTION, 'utf-8')
      // Stage the race where it happens in production: rclone refreshes its
      // own token (rewriting the whole file) after ANAS read the bytes but
      // before ANAS renamed over them. The job's `config dump` is the first
      // rclone call after that read — readConfig is readFile, then dump —
      // so the rewrite lands inside the window. (The POST's own precheck
      // readConfig is dump #1; the job's is dump #2.)
      const refreshed = `${GT_SECTION}token = {"access_token":"FRESH"}\n`
      const mock = mockOf(server)
      const orig = mock.exec.bind(mock)
      let dumps = 0
      mock.exec = async (command: string, args: string[], execOpts?: ExecOptions): Promise<ExecResult> => {
        if (command === RCLONE && args.at(-2) === 'config' && args.at(-1) === 'dump') {
          dumps++
          if (dumps === 2)
            await writeFile(configFile, refreshed, 'utf-8')
        }
        return orig(command, args, execOpts)
      }

      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'late', type: 'sftp', options: { host: '10.9.9.9' } }),
      })
      assert.equal(res.statusCode, 202)
      const { job } = res.json() as JobAccepted
      const done = await waitForJob(server, job.id)
      assert.equal(done.status, 'failed')
      assert.equal(done.error?.message, RCLONE_CONFIG_CHANGED)
      // ANAS's edit never landed: the file is rclone's rewrite, byte for byte.
      assert.equal(await readFile(configFile, 'utf-8'), refreshed)
    })
  })

  // --- The OAuth token paste (human-pass finding 2026-09-25) -------------------
  // `rclone authorize` prints the marker lines around the JSON block, and a
  // paste of the whole output (or of the block wrapped in quotes) failed
  // inside rclone with a Go unmarshal error. Every door that accepts remote
  // options normalises the `token` option the same way the dialog's field
  // does, and refuses anything that is not a JSON object with the one
  // sentence — 400 at the door, never rclone's own error from inside the
  // write or the probe.
  describe('the OAuth token paste is normalised at every door', () => {
    const TOKEN = '{"access_token":"ya29.x","token_type":"Bearer","refresh_token":"1//rt","expiry":"2026-09-25T00:00:00Z"}'
    const MARKER_PASTE = `Paste the following into your remote machine --->\n${
      TOKEN}\n<---End paste`
    const QUOTED = `"${TOKEN.replace(/"/g, '\\"')}"`
    const DRIVE_SECTION = '[gd]\ntype = drive\nscope = drive\n'

    it('POST /cloud/remotes: a bad paste → 400 with the sentence, no job; a marker paste → the bare object written', async () => {
      const refused = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'gd', type: 'drive', options: { token: 'gibberish' } }),
      })
      assert.equal(refused.statusCode, 400)
      assert.equal(refused.json().error.code, 'VALIDATION_ERROR')
      assert.equal(refused.json().error.message, OAUTH_TOKEN_ERROR)
      await assert.rejects(readFile(configFile, 'utf-8'), 'nothing was written')

      const res = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'gd', type: 'drive', options: { token: MARKER_PASTE } }),
      })
      assert.equal(res.statusCode, 202)
      const { job } = res.json() as JobAccepted
      const done = await waitForJob(server, job.id)
      assert.equal(done.status, 'completed', done.error?.message)
      const text = await readFile(configFile, 'utf-8')
      // `token` is secret only by the NAME rule — stored PLAIN, the marker
      // lines stripped, exactly the JSON block rclone authorize printed.
      assert.ok(text.includes(`token = ${TOKEN}\n`), text)
      assert.ok(!text.includes('Paste the following') && !text.includes('End paste'), text)
      const get = await server.inject({ method: 'GET', url: '/v1/cloud/remotes', headers: IDENTITY })
      assert.ok(get.payload.includes('"token"'), 'the API names the key (secretsSet), never the value')
      assert.ok(!get.payload.includes('ya29.x'), 'the token value is never returned')
    })

    it('PUT /cloud/remotes/:name: a bad paste → 400 with the sentence, no job; a quoted paste → the bare object written', async () => {
      await writeFile(configFile, DRIVE_SECTION, 'utf-8')
      const refused = await server.inject({
        method: 'PUT',
        url: '/v1/cloud/remotes/gd',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ options: { token: 'gibberish' } }),
      })
      assert.equal(refused.statusCode, 400)
      assert.equal(refused.json().error.message, OAUTH_TOKEN_ERROR)
      const untouched = await readFile(configFile, 'utf-8')
      assert.ok(!untouched.includes('token'), 'the refusal wrote nothing')

      const res = await server.inject({
        method: 'PUT',
        url: '/v1/cloud/remotes/gd',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ options: { token: QUOTED } }),
      })
      assert.equal(res.statusCode, 202)
      const { job } = res.json() as JobAccepted
      const done = await waitForJob(server, job.id)
      assert.equal(done.status, 'completed', done.error?.message)
      const text = await readFile(configFile, 'utf-8')
      assert.ok(text.includes(`token = ${TOKEN}\n`), text)
      assert.ok(text.includes('scope = drive'), 'the untouched line survived')
    })

    it('POST /cloud/remotes/test: a bad paste → 400 with the sentence, no probe; a marker paste → the probe is served the bare object', async () => {
      mockOf(server).addFixture({ command: '/usr/bin/timeout', result: { stdout: '[]', stderr: '', exitCode: 0 } })
      const refused = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes/test',
        headers: JSON_HEADERS,
        payload: JSON.stringify({
          remote: { name: 'draft', type: 'drive', options: { token: 'gibberish' } },
        }),
      })
      assert.equal(refused.statusCode, 400)
      assert.equal(refused.json().error.message, OAUTH_TOKEN_ERROR)
      assert.equal(mockOf(server).calls.some(c => c.command === '/usr/bin/timeout'), false, 'the refusal never reached the probe')

      const probeEnvs: (Record<string, string> | undefined)[] = []
      const mock = mockOf(server)
      const orig = mock.exec.bind(mock)
      mock.exec = async (command, args, execOpts) => {
        if (command === '/usr/bin/timeout')
          probeEnvs.push(execOpts?.env as Record<string, string> | undefined)
        return orig(command, args, execOpts)
      }
      const job = await testJob(server, { remote: { name: 'draft', type: 'drive', options: { token: MARKER_PASTE } } })
      assert.deepEqual(job.result, { verdict: 'ok', message: '' })
      const env = probeEnvs[0] ?? {}
      // The env-defined remote carries the NORMALISED text — the same bytes a
      // save would write.
      assert.equal(env.RCLONE_CONFIG_ANASTEST_TOKEN, TOKEN)
    })
  })

  // --- The own-OAuth-client fields (rclone.4 rider, human-pass finding) -------
  // A made-up `client_id` (the operator's remote carried the word `gdrive`)
  // silently overrides rclone's built-in client, and a refresh token issued
  // by the built-in one can never be refreshed under it — the Test verdict
  // cannot catch that. Every door that accepts remote options therefore runs
  // the SHARED rule (`validateOwnClient`), over the SAME vectors the UI port
  // is pinned to, answering 400 with the sentence before anything is written
  // or probed.
  describe('the own-OAuth-client fields are validated at every door', () => {
    /** The config file's text ('' when it was never written). */
    async function fileText(): Promise<string> {
      try {
        return await readFile(configFile, 'utf-8')
      }
      catch {
        return ''
      }
    }

    it('POST /cloud/remotes: a refusal vector → 400 with the sentence, nothing written; a valid vector → 202', async () => {
      for (const [i, c] of OWN_CLIENT_CASES.entries()) {
        const name = `oc${i}`
        const res = await server.inject({
          method: 'POST',
          url: '/v1/cloud/remotes',
          headers: JSON_HEADERS,
          payload: JSON.stringify({ name, type: c.backend, options: c.options }),
        })
        if (!c.ok) {
          assert.equal(res.statusCode, 400, c.name)
          assert.equal(res.json().error.code, 'VALIDATION_ERROR')
          assert.equal(res.json().error.message, c.message, c.name)
          // Earlier valid vectors may have written their own sections — THIS
          // one must not be among them.
          assert.ok(!(await fileText()).includes(`[${name}]`), `the refusal wrote nothing (${c.name})`)
        }
        else {
          assert.equal(res.statusCode, 202, c.name)
          // The accepted write runs as a job; let it finish before the next
          // vector (and before afterEach removes the dir under it).
          await waitForJob(server, (res.json() as { job: { id: string } }).job.id)
        }
      }
    })

    it('PUT /cloud/remotes/:name: a refusal vector → 400 with the sentence, nothing written; a valid vector → 202', async () => {
      for (const [i, c] of OWN_CLIENT_CASES.entries()) {
        const name = `pu${i}`
        await writeFile(configFile, `[${name}]\ntype = ${c.backend}\n`, 'utf-8')
        const res = await server.inject({
          method: 'PUT',
          url: `/v1/cloud/remotes/${name}`,
          headers: JSON_HEADERS,
          payload: JSON.stringify({ options: c.options }),
        })
        if (!c.ok) {
          assert.equal(res.statusCode, 400, c.name)
          assert.equal(res.json().error.message, c.message, c.name)
          assert.ok(!(await fileText()).includes(`client_id =`), `the refusal wrote nothing (${c.name})`)
        }
        else {
          assert.equal(res.statusCode, 202, c.name)
          await waitForJob(server, (res.json() as { job: { id: string } }).job.id)
        }
      }
    })

    it('POST /cloud/remotes/test: a refusal vector → 400 with the sentence, the probe never runs; a valid vector → 202 (a read job)', async () => {
      mockOf(server).addFixture({ command: '/usr/bin/timeout', result: { stdout: '[]', stderr: '', exitCode: 0 } })
      for (const c of OWN_CLIENT_CASES) {
        const res = await server.inject({
          method: 'POST',
          url: '/v1/cloud/remotes/test',
          headers: JSON_HEADERS,
          payload: JSON.stringify({ remote: { name: 'draft', type: c.backend, options: c.options } }),
        })
        if (!c.ok) {
          assert.equal(res.statusCode, 400, c.name)
          assert.equal(res.json().error.message, c.message, c.name)
        }
        else {
          assert.equal(res.statusCode, 202, c.name)
          await waitForJob(server, (res.json() as { job: { id: string } }).job.id)
        }
      }
      // The refusals never reached the probe: one probe call per VALID vector.
      assert.equal(
        mockOf(server).calls.filter(c => c.command === '/usr/bin/timeout').length,
        OWN_CLIENT_CASES.filter(c => c.ok).length,
      )
    })
  })

  // --- POST /cloud/remotes/test (the bounded lsjson probe) ---------------------
  describe('POST /v1/cloud/remotes/test', () => {
    it('a SAVED target → 202 read job, ok, the exact timeout-wrapped argv, nothing else spawned', async () => {
      mockOf(server).addFixture({ command: '/usr/bin/timeout', result: { stdout: '[]', stderr: '', exitCode: 0 } })
      const job = await testJob(server, { name: 'gt' })
      assert.equal(job.status, 'completed')
      assert.deepEqual(job.result, { verdict: 'ok', message: '' })
      const calls = mockOf(server).calls
      const probe = calls.find(c => c.command === '/usr/bin/timeout')
      assert.deepEqual(probe?.args, probeArgs(configFile, 'gt:'))
      // Only the probe ran — no config write, no obscure (the file holds the values).
      assert.equal(calls.filter(c => c.command === '/usr/bin/timeout').length, 1)
      assert.ok(!calls.some(c => c.args.includes('obscure')))
    })

    it('a SAVED target with a path lists that path', async () => {
      mockOf(server).addFixture({ command: '/usr/bin/timeout', result: { stdout: '[]', stderr: '', exitCode: 0 } })
      assert.equal((await testJob(server, { name: 'gt', path: 'dst/sub' })).status, 'completed')
      const probe = mockOf(server).calls.find(c => c.command === '/usr/bin/timeout')
      assert.deepEqual(probe?.args, probeArgs(configFile, 'gt:dst/sub'))
    })

    it('an UNSAVED dialog → the password-typed value is obscured via stdin, then the env-defined remote is probed', async () => {
      mockOf(server).addFixture({ command: '/usr/bin/timeout', result: { stdout: '[]', stderr: '', exitCode: 0 } })
      const job = await testJob(server, {
        remote: { name: 'draft', type: 'sftp', options: { host: '127.0.0.1', user: 'rclonegt', pass: 'gtpass' } },
        path: 'dst',
      })
      assert.deepEqual(job.result, { verdict: 'ok', message: '' })

      const calls = mockOf(server).calls
      const obscure = calls.find(c => c.command === RCLONE && c.args.includes('obscure'))
      assert.ok(obscure, 'the password value went through `rclone obscure -`')
      assert.deepEqual(obscure?.args, [...rcloneBaseArgs(configFile), 'obscure', '-'])
      const probe = calls.find(c => c.command === '/usr/bin/timeout')
      // The listing runs against a PRIVATE copy of the store, never ANAS's own
      // file: rclone persists its sftp shell detection as an [anastest]
      // section into whatever --config it is handed (GT 2026-09-24), and an
      // unsaved dialog must leave no trace. The copy's directory is gone by
      // the time the job has settled.
      const probeConfig = probe!.args[3]!
      assert.notEqual(probeConfig, configFile)
      assert.deepEqual(probe?.args, probeArgs(probeConfig, `${PROBE_REMOTE_NAME}:dst`))
      assert.equal(existsSync(dirname(probeConfig)), false, 'the probe\'s private temp directory is removed')
      for (const c of calls)
        assert.ok(!c.args.some(a => a.includes('gtpass')), 'the plain password is on no argv')
      // Nothing was written: the dialog is not saved by a Test.
      await assert.rejects(readFile(configFile, 'utf-8'))
    })

    it('the verdicts ride the job result: auth, unreachable, not-found, error', async () => {
      const cases: { stderr: string, exitCode: number, verdict: string }[] = [
        { stderr: AUTH_STDERR, exitCode: 1, verdict: 'auth' },
        { stderr: UNREACHABLE_STDERR, exitCode: 1, verdict: 'unreachable' },
        { stderr: NOT_FOUND_STDERR, exitCode: 3, verdict: 'not-found' },
        { stderr: '2026/09/23 22:00:00 Failed: something new\n', exitCode: 1, verdict: 'error' },
      ]
      for (const c of cases) {
        const mock = mockOf(server)
        mock.clearFixtures()
        mock.addFixture({ command: '/usr/bin/findmnt', result: { stdout: READABLE_MOUNT_TABLE, stderr: '', exitCode: 0 } })
        installRcloneFixtures(mock, configFile)
        mock.addFixture({ command: '/usr/bin/timeout', result: { stdout: '', stderr: c.stderr, exitCode: c.exitCode } })
        const job = await testJob(server, { name: 'gt' })
        assert.equal(job.status, 'completed', `${c.verdict}: ${JSON.stringify(job.error)}`)
        const data = job.result as { verdict: string, message: string }
        assert.equal(data.verdict, c.verdict)
        assert.equal(data.message, c.stderr.trimEnd().split('\n').at(-1), `${c.verdict}: one line, verbatim`)
      }
    })

    it('a name the config file does not carry → the job FAILS with the not-found sentence (a local fact, not a verdict)', async () => {
      mockOf(server).addFixture({
        command: '/usr/bin/timeout',
        result: { stdout: '', stderr: UNKNOWN_REMOTE_STDERR, exitCode: 1 },
      })
      const job = await testJob(server, { name: 'nosuch' })
      assert.equal(job.status, 'failed')
      assert.equal(job.result, null, 'no verdict rides a failed Test')
      assert.match(job.error?.message ?? '', /nosuch/)
    })

    it('a timeout-wrapped run that never returns → the wrapper\'s 124 → unreachable', async () => {
      mockOf(server).addFixture({ command: '/usr/bin/timeout', result: { stdout: '', stderr: '', exitCode: 124 } })
      const job = await testJob(server, { name: 'gt' })
      assert.deepEqual(job.result, { verdict: 'unreachable', message: '' })
    })

    it('neither name nor remote → 400; both → 400; no identity → 401', async () => {
      const neither = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes/test',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ path: 'dst' }),
      })
      assert.equal(neither.statusCode, 400)
      const both = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes/test',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'gt', remote: { name: 'd', type: 'sftp', options: {} } }),
      })
      assert.equal(both.statusCode, 400)
      const noId = await server.inject({
        method: 'POST',
        url: '/v1/cloud/remotes/test',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ name: 'gt' }),
      })
      assert.equal(noId.statusCode, 401)
    })

    it('a missing `timeout` binary (after the 202) → the job fails with the install sentence', async () => {
      failToSpawn(server, '/usr/bin/timeout')
      const job = await testJob(server, { name: 'gt' })
      assert.equal(job.status, 'failed')
      assert.equal(job.error?.message, RCLONE_NOT_INSTALLED)
    })

    it('the Test job IS the audit record: one job, the read-only operation, the remote and path in its params', async () => {
      mockOf(server).addFixture({ command: '/usr/bin/timeout', result: { stdout: '[]', stderr: '', exitCode: 0 } })
      const before = ((await server.inject({ method: 'GET', url: '/v1/jobs', headers: IDENTITY })).json() as { data: Job[] }).data.length
      await testJob(server, { name: 'gt' })
      const { data } = (await server.inject({ method: 'GET', url: '/v1/jobs', headers: IDENTITY })).json() as { data: Job[] }
      assert.equal(data.length, before + 1, 'no stand-in audit job beside the read job')
      assert.ok(!data.some(j => j.operation === 'cloud.remote.test'), 'the pre-cr.48 stand-in is gone')
    })
  })

  // --- The 503 door + the delete refusal (routes wired directly) ----------------
  //
  // The dev-mock server always answers "rclone installed" (it never really
  // spawns anything), and server.ts does not wire the rclone.2 task store —
  // so the availability probe and the referencingTasks hook get their own
  // wiring, the share-identity "samba missing" pattern.
  describe('wired directly (no rclone / referenced remote)', () => {
    let app: FastifyInstance
    let executor: MockExecutor
    let bareDir: string
    let bareFile: string
    let bareQueue: JobQueue

    async function bare(opts: { rcloneAvailable?: () => Promise<boolean>, referencingTasks?: (name: string) => Promise<string[]>, concurrency?: number } = {}): Promise<void> {
      bareDir = await mkdtemp(join(tmpdir(), 'anas-cloudbare-'))
      bareFile = join(bareDir, 'rclone.conf')
      executor = new MockExecutor()
      installRcloneFixtures(executor, bareFile)
      app = Fastify({ logger: false })
      bareQueue = new JobQueue(opts.concurrency ? { concurrency: opts.concurrency } : undefined)
      await app.register(cloudRoutes, {
        prefix: '/v1',
        executor,
        jobQueue: bareQueue,
        paths: { configFile: bareFile },
        rcloneAvailable: opts.rcloneAvailable ?? (async () => true),
        ...(opts.referencingTasks ? { referencingTasks: opts.referencingTasks } : {}),
      })
    }

    afterEach(async () => {
      // server.close() waits for nothing, and a running job writes into the dir
      // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
      await settleJobs(bareQueue)
      await app.close()
      if (bareDir)
        await rm(bareDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    it('the mutation, test and PREVIEW doors consult the availability probe → 503 with the install sentence', async () => {
      await bare({ rcloneAvailable: async () => false })
      for (const req of [
        { method: 'POST', url: '/v1/cloud/remotes/test', headers: JSON_HEADERS, payload: JSON.stringify({ name: 'gt' }) },
        { method: 'POST', url: '/v1/cloud/remotes', headers: JSON_HEADERS, payload: JSON.stringify({ name: 'gt', type: 'sftp', options: {} }) },
        { method: 'DELETE', url: '/v1/cloud/remotes/gt', headers: IDENTITY },
        // The dry-run preview is rclone's own binary too: a node without it
        // has a broken install, not a preview that quietly reports nothing.
        { method: 'POST', url: '/v1/cloud/tasks/preview', headers: JSON_HEADERS, payload: JSON.stringify({ source: '/tank/pictures', remote: 'gt' }) },
      ] as const) {
        const res = await app.inject(req)
        assert.equal(res.statusCode, 503, req.url)
        assert.equal(res.json().error.code, 'UNAVAILABLE', req.url)
        assert.equal(res.json().error.message, RCLONE_NOT_INSTALLED, req.url)
      }
    })

    it('the read doors reach the same 503 when the spawn ENOENTs (the real executor rejects)', async () => {
      await bare()
      const orig = executor.exec.bind(executor)
      executor.exec = async (cmd: string, args: string[], execOpts?: ExecOptions): Promise<ExecResult> => {
        if (cmd === RCLONE) {
          const err = new Error(`spawn ${RCLONE} ENOENT`) as NodeJS.ErrnoException
          err.code = 'ENOENT'
          throw err
        }
        return orig(cmd, args, execOpts)
      }
      for (const url of ['/v1/cloud/providers', '/v1/cloud/remotes']) {
        const res = await app.inject({ method: 'GET', url, headers: IDENTITY })
        assert.equal(res.statusCode, 503, url)
        assert.equal(res.json().error.code, 'UNAVAILABLE', url)
        assert.equal(res.json().error.message, RCLONE_NOT_INSTALLED, url)
      }
    })

    it('the tasks GRID read is behind the same door — a node without rclone has a broken install, not an empty list', async () => {
      await bare({ rcloneAvailable: async () => false })
      const res = await app.inject({ method: 'GET', url: '/v1/cloud/tasks', headers: IDENTITY })
      assert.equal(res.statusCode, 503)
      assert.equal(res.json().error.code, 'UNAVAILABLE')
      assert.equal(res.json().error.message, RCLONE_NOT_INSTALLED)
    })

    it('deleting a remote a task still names → 409 naming the task(s)', async () => {
      await bare({ referencingTasks: async name => (name === 'gt' ? ['nightly'] : []) })
      await writeFile(bareFile, GT_SECTION, 'utf-8')
      const res = await app.inject({ method: 'DELETE', url: '/v1/cloud/remotes/gt', headers: IDENTITY })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
      assert.match(res.json().error.message, /nightly/)
    })

    // ident.4 (b), audit #15: a PUT that changes where the remote points
    // re-points every task syncing through it — 409 + confirm naming them.
    describe('PUT that re-points tasks (ident.4 (b))', () => {
      /** The bare app has no job routes: the job is done once the file carries `text`. */
      async function untilFileHas(text: string): Promise<void> {
        for (let i = 0; i < 200; i++) {
          if ((await readFile(bareFile, 'utf-8')).includes(text))
            return
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        throw new Error(`rclone.conf never gained '${text}'`)
      }

      async function put(options: Record<string, string>, confirm?: string) {
        return app.inject({
          method: 'PUT',
          url: '/v1/cloud/remotes/gt',
          headers: { ...JSON_HEADERS, ...(confirm ? { 'x-anas-confirm': confirm } : {}) },
          payload: JSON.stringify({ options }),
        })
      }

      it('a host change on a remote a task uses → 409 + confirm code naming the task and the change; the code goes through', async () => {
        await bare({ referencingTasks: async name => (name === 'gt' ? ['nightly'] : []) })
        await writeFile(bareFile, GT_SECTION, 'utf-8')
        const res = await put({ host: '10.0.0.99' })
        assert.equal(res.statusCode, 409)
        assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
        assert.match(res.json().error.message, /re-points cloud sync task\(s\): nightly/)
        assert.ok(res.json().error.warnings.includes('host: 127.0.0.1 -> 10.0.0.99'), JSON.stringify(res.json().error.warnings))
        const code = res.headers['x-anas-confirm-code'] as string
        assert.ok(code)
        // The file is untouched until the confirmed resend.
        assert.ok((await readFile(bareFile, 'utf-8')).includes('host = 127.0.0.1'))

        // The confirmed resend is accepted as the update job (this bare app
        // has no job routes to poll; the write itself is the update path the
        // tests above already prove).
        const ok = await put({ host: '10.0.0.99' }, code)
        assert.equal(ok.statusCode, 202, ok.payload)
        assert.equal((ok.json() as JobAccepted).job.operation, 'cloud.remote.update')
        await untilFileHas('host = 10.0.0.99')
      })

      it('cr.64c: the code is bound to the exact change — a replay with different changes is 409 CONFIRM_SCOPE_CHANGED naming the field', async () => {
        // Was CONFIRMATION_REQUIRED (the legacy gate could not tell a changed
        // request from an unknown code); guardConfirm explains the mismatch.
        await bare({ referencingTasks: async name => (name === 'gt' ? ['nightly'] : []) })
        await writeFile(bareFile, GT_SECTION, 'utf-8')
        const code = (await put({ host: '10.0.0.99' })).headers['x-anas-confirm-code'] as string
        assert.ok(code)
        const other = await put({ host: '10.0.0.77' }, code)
        assert.equal(other.statusCode, 409)
        assert.equal(other.json().error.code, 'CONFIRM_SCOPE_CHANGED')
        assert.deepEqual(other.json().error.changed, ['changes'])
        assert.match(other.json().error.message, /You confirmed with changes .*10\.0\.0\.99.*; this request has changes .*10\.0\.0\.77.* — confirm again/)
      })

      it('cr.64c: the code is bound to the remote identity — a section re-created inside the TTL is 409 IDENTITY_MISMATCH', async () => {
        // The legacy gate signed only {remote, changes}: delete the remote and
        // re-create it under the same name, and the old code carried the update
        // onto the NEW remote. The code now also binds the section's own lines.
        await bare({ referencingTasks: async name => (name === 'gt' ? ['nightly'] : []) })
        await writeFile(bareFile, GT_SECTION, 'utf-8')
        const code = (await put({ host: '10.0.0.99' })).headers['x-anas-confirm-code'] as string
        assert.ok(code)
        // Same name, different section (a re-created remote, another host base).
        await writeFile(bareFile, '[gt]\ntype = sftp\nhost = 198.51.100.7\nuser = rclonegt\npass = mock-obscured\n', 'utf-8')
        const replay = await put({ host: '10.0.0.99' }, code)
        assert.equal(replay.statusCode, 409)
        assert.equal(replay.json().error.code, 'IDENTITY_MISMATCH')
        // Nothing was written: the new section still holds its own host.
        assert.ok((await readFile(bareFile, 'utf-8')).includes('host = 198.51.100.7'))
        assert.equal((await readFile(bareFile, 'utf-8')).includes('host = 10.0.0.99'), false)
      })

      // cr.64cr — the review of cr.64c: an S3 remote, whose `secret_access_key`
      // rclone stores in PLAIN text (it is not IsPassword) — the shape that
      // made cr.64c's sha256-over-the-section-lines an offline secret oracle.
      describe('cr.64cr: the bound identity carries nothing derivable from a secret, and the job re-gates it', () => {
        const S3_LINES = (secret: string, over: Partial<Record<'type' | 'provider' | 'endpoint', string>> = {}): string[] => [
          '[s3a]',
          `type = ${over.type ?? 's3'}`,
          `provider = ${over.provider ?? 'Minio'}`,
          'access_key_id = AKIAEXAMPLE',
          `secret_access_key = ${secret}`,
          `endpoint = ${over.endpoint ?? 'http://10.0.0.5:9000'}`,
        ]
        const s3 = (secret: string, over: Partial<Record<'type' | 'provider' | 'endpoint', string>> = {}): string => `${S3_LINES(secret, over).join('\n')}\n`
        const putS3 = async (options: Record<string, string>, confirm?: string) => app.inject({
          method: 'PUT',
          url: '/v1/cloud/remotes/s3a',
          headers: { ...JSON_HEADERS, ...(confirm ? { 'x-anas-confirm': confirm } : {}) },
          payload: JSON.stringify({ options }),
        })
        const usedByNightly = { referencingTasks: async (name: string) => (name === 's3a' ? ['nightly'] : []) }
        async function mint(): Promise<string> {
          const res = await putS3({ endpoint: 'http://10.0.0.9:9000' })
          assert.equal(res.statusCode, 409, res.payload)
          const code = res.headers['x-anas-confirm-code'] as string
          assert.ok(code)
          return code
        }
        async function finished(id: string): Promise<Job> {
          for (let i = 0; i < 400; i++) {
            const job = bareQueue.get(id)
            if (job && (job.status === 'completed' || job.status === 'failed'))
              return job
            await new Promise(resolve => setTimeout(resolve, 5))
          }
          throw new Error('job did not finish')
        }

        it('the IDENTITY_MISMATCH reply carries no digest a dictionary of secrets can hit (review C2 / probe-hash)', async () => {
          await bare(usedByNightly)
          await writeFile(bareFile, s3('minioadmin'), 'utf-8')
          const code = await mint()
          // The remote re-created under the same name: another endpoint, and a weak secret.
          const recreated = s3('hunter2', { endpoint: 'http://10.0.0.6:9000' })
          await writeFile(bareFile, recreated, 'utf-8')
          const replay = await putS3({ endpoint: 'http://10.0.0.9:9000' }, code)
          assert.equal(replay.statusCode, 409)
          assert.equal(replay.json().error.code, 'IDENTITY_MISMATCH')
          const body = replay.payload
          assert.equal(body.includes('hunter2'), false)
          // The attacker knows every other line (they are readable through the
          // API) and tries a dictionary — over the exact lines (cr.64c's
          // formula), over the whole section text, and over the non-secret
          // lines alone. The real secret is in the dictionary.
          const digests = new Set(body.match(/[0-9a-f]{64}/g) ?? [])
          assert.ok(digests.size > 0, 'the reply still names both identities')
          for (const guess of ['password', 'changeme', 'minioadmin', 'hunter2']) {
            const lines = S3_LINES(guess, { endpoint: 'http://10.0.0.6:9000' })
            for (const candidate of [lines.join('\n'), `${lines.join('\n')}\n`, lines.filter(l => !l.startsWith('secret_access_key')).join('\n')]) {
              const h = createHash('sha256').update(candidate).digest('hex')
              assert.equal(digests.has(h), false, `offline dictionary hit: ${guess}`)
            }
          }
        })

        it('a secret ROTATION alone is the same remote — the confirmed code still carries the retarget (review POSSIBLE 2)', async () => {
          await bare(usedByNightly)
          await writeFile(bareFile, s3('minioadmin'), 'utf-8')
          const code = await mint()
          await writeFile(bareFile, s3('rotated-secret-value'), 'utf-8')
          const ok = await putS3({ endpoint: 'http://10.0.0.9:9000' }, code)
          assert.equal(ok.statusCode, 202, ok.payload)
          const job = await finished((ok.json() as JobAccepted).job.id)
          assert.equal(job.status, 'completed', JSON.stringify(job.error))
          const text = await readFile(bareFile, 'utf-8')
          assert.ok(text.includes('endpoint = http://10.0.0.9:9000'), text)
          assert.ok(text.includes('secret_access_key = rotated-secret-value'), 'the rotated secret is kept as written')
        })

        for (const [what, over] of [
          ['provider', { provider: 'AWS' }],
          ['endpoint', { endpoint: 'http://10.0.0.6:9000' }],
          ['type', { type: 'sftp' }],
        ] as const) {
          it(`a changed ${what} (same secret) reads as a different remote — 409 IDENTITY_MISMATCH, nothing written`, async () => {
            await bare(usedByNightly)
            await writeFile(bareFile, s3('minioadmin'), 'utf-8')
            const code = await mint()
            const changed = s3('minioadmin', over)
            await writeFile(bareFile, changed, 'utf-8')
            const replay = await putS3({ endpoint: 'http://10.0.0.9:9000' }, code)
            assert.equal(replay.statusCode, 409, replay.payload)
            assert.equal(replay.json().error.code, 'IDENTITY_MISMATCH')
            assert.equal(await readFile(bareFile, 'utf-8'), changed)
          })
        }

        /** Hold the bare app's single job slot until the returned release is called. */
        function holdTheQueue(): () => void {
          let release!: () => void
          const held = new Promise<void>((resolve) => {
            release = resolve
          })
          bareQueue.submit('test.hold', { user: 'test', uid: 0 }, () => held)
          return release
        }

        it('ruling (j): a section RE-CREATED while the confirmed job waits fails IDENTITY_MISMATCH at the job\'s turn — no write (review C5)', async () => {
          await bare({ ...usedByNightly, concurrency: 1 })
          await writeFile(bareFile, s3('minioadmin'), 'utf-8')
          const code = await mint()
          const release = holdTheQueue()
          const accepted = await putS3({ endpoint: 'http://10.0.0.9:9000' }, code)
          assert.equal(accepted.statusCode, 202, accepted.payload)
          const recreated = '[s3a]\ntype = s3\nprovider = AWS\naccess_key_id = AKIAOTHER\nsecret_access_key = other\nregion = us-east-1\n'
          await writeFile(bareFile, recreated, 'utf-8')
          release()
          const job = await finished((accepted.json() as JobAccepted).job.id)
          assert.equal(job.status, 'failed')
          assert.equal(job.error!.code, 'IDENTITY_MISMATCH')
          assert.match(job.error!.message, /^remote 's3a' is not the one that was confirmed .* — nothing was done; confirm again$/)
          assert.equal(await readFile(bareFile, 'utf-8'), recreated, 'the re-created remote is untouched')
        })

        it('ruling (j): the section DELETED while the confirmed job waits is IDENTITY_MISMATCH too (the guard\'s re-read), not a write', async () => {
          await bare({ ...usedByNightly, concurrency: 1 })
          await writeFile(bareFile, `${s3('minioadmin')}\n${GT_SECTION}`, 'utf-8')
          const code = await mint()
          const release = holdTheQueue()
          const accepted = await putS3({ endpoint: 'http://10.0.0.9:9000' }, code)
          assert.equal(accepted.statusCode, 202, accepted.payload)
          await writeFile(bareFile, GT_SECTION, 'utf-8')
          release()
          const job = await finished((accepted.json() as JobAccepted).job.id)
          assert.equal(job.status, 'failed')
          assert.equal(job.error!.code, 'IDENTITY_MISMATCH')
          assert.equal(await readFile(bareFile, 'utf-8'), GT_SECTION)
        })

        // cr.66 — the OPERATOR ruling 2026-10-17 (§2 Safety altitudes): a
        // confirm signs the NAME of every field it writes and never a secret
        // value. The retarget confirm's `validated` now carries `optionKeys`
        // (sorted, names only) next to `remote` and `changes`, so a replay
        // inside the TTL that adds/removes/renames an option answers 409
        // CONFIRM_SCOPE_CHANGED naming the field, while the VALUES stay
        // unsigned — a secret rotation with the same keys is the same request,
        // and no reply or recorded line ever carries a secret value.
        it('cr.66: a replay inside the TTL with ONE MORE option key is 409 CONFIRM_SCOPE_CHANGED naming the field — nothing written, no secret in the reply', async () => {
          await bare({ ...usedByNightly })
          const secret = 'cr66-sekrit-minio'
          await writeFile(bareFile, s3(secret), 'utf-8')
          const code = await mint()
          assert.ok(code)
          // The SAME destination change, one MORE option (s3's non-destination
          // `upload_concurrency`) — the update would now write it.
          const replay = await putS3({ endpoint: 'http://10.0.0.9:9000', upload_concurrency: '4' }, code)
          assert.equal(replay.statusCode, 409)
          assert.equal(replay.json().error.code, 'CONFIRM_SCOPE_CHANGED')
          assert.deepEqual(replay.json().error.changed, ['optionKeys'])
          assert.match(replay.json().error.message, /You confirmed with optionKeys \["endpoint"\]; this request has optionKeys \["endpoint","upload_concurrency"\] — confirm again/, replay.json().error.message)
          // The rclone.conf write never happened: the file is still its pre-confirm bytes.
          assert.equal(await readFile(bareFile, 'utf-8'), s3(secret))
          // The 409 names the option KEYS, never a value — and no exec the
          // harness recorded carries the secret either.
          assert.equal(replay.payload.includes(secret), false, replay.payload)
          for (const call of executor.calls)
            assert.equal(JSON.stringify(call).includes(secret), false, JSON.stringify(call))
        })

        it('cr.66: a secret VALUE rotation with the same keys is the same request — it passes, no reply or job record carries the value, and the written file is byte-identical', async () => {
          await bare({ ...usedByNightly })
          const before = 'cr66-sekrit-before'
          await writeFile(bareFile, s3(before), 'utf-8')
          const code = await mint()
          assert.ok(code)
          const rotated = 'cr66-sekrit-after'
          await writeFile(bareFile, s3(rotated), 'utf-8')
          const ok = await putS3({ endpoint: 'http://10.0.0.9:9000' }, code)
          assert.equal(ok.statusCode, 202, ok.payload)
          const job = await finished((ok.json() as JobAccepted).job.id)
          assert.equal(job.status, 'completed', JSON.stringify(job.error))
          // The happy path pinned byte-for-byte, like the suite's other
          // section writes: the same section re-rendered with exactly the new
          // endpoint, the rotated secret kept as written.
          assert.equal(await readFile(bareFile, 'utf-8'), s3(rotated, { endpoint: 'http://10.0.0.9:9000' }))
          // Values are not signed: the 202 reply, the job record and every
          // recorded exec argv carry neither the minted nor the rotated value.
          for (const [label, text] of [['payload', ok.payload], ['job', JSON.stringify(job)], ...executor.calls.map((c, i) => [`exec ${i}`, JSON.stringify(c)])] as const)
            assert.equal(text.includes(before) || text.includes(rotated), false, `${label} carried a secret value`)
        })
      })

      // cr.66r (1) — the cr.66 review reproduced the one pre-existing hole:
      // azureblob `sas_url` is SECRET by name (cr.64b2-iii's list) and
      // DESTINATION by its `_url` suffix, and cr.64c's `changes` half excluded
      // a secret only when `stored.secretsSet` already carried it — so an
      // update that SETS sas_url on a section without one rode the whole
      // credential into the 409 warning, the confirm store and the replay.
      // destinationChanges now skips every key the secret rule names; a
      // secret's NAME rides the confirm only inside `optionKeys`.
      describe('cr.66r (1): azureblob sas_url never rides changes', () => {
        const SAS = 'sv=2021-08-06&ss=b&srt=sco&sig=cr66r-distinctive-sas-value-9f3a'
        const az = (over: Partial<Record<'account', string>> = {}): string =>
          `[az]\ntype = azureblob\naccount = ${over.account ?? 'gtacct'}\n`
        const putAz = async (options: Record<string, string>, confirm?: string) => app.inject({
          method: 'PUT',
          url: '/v1/cloud/remotes/az',
          headers: { ...JSON_HEADERS, ...(confirm ? { 'x-anas-confirm': confirm } : {}) },
          payload: JSON.stringify({ options }),
        })
        const usedByNightlyAz = { referencingTasks: async (name: string) => (name === 'az' ? ['nightly'] : []) }
        async function finished(id: string): Promise<Job> {
          for (let i = 0; i < 400; i++) {
            const job = bareQueue.get(id)
            if (job && (job.status === 'completed' || job.status === 'failed'))
              return job
            await new Promise(resolve => setTimeout(resolve, 5))
          }
          throw new Error('job did not finish')
        }

        it('a sas_url SET on a section without one: the 409 and its CONFIRM_SCOPE_CHANGED replays name optionKeys and account only, never the value', async () => {
          await bare(usedByNightlyAz)
          await writeFile(bareFile, az(), 'utf-8')
          // One non-secret destination change (account) carries the request
          // into the retarget confirm; sas_url is written alongside it.
          const first = await putAz({ sas_url: SAS, account: 'acct-new' })
          assert.equal(first.statusCode, 409, first.payload)
          assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED')
          assert.ok(first.json().error.warnings.includes('account: gtacct -> acct-new'), JSON.stringify(first.json().error.warnings))
          // The whole credential: absent from the challenge body (warning,
          // message and headers) — before the fix it rode `sas_url: (unset)
          // -> <value>` straight through here.
          assert.equal(first.payload.includes(SAS), false, first.payload)
          const code = first.headers['x-anas-confirm-code'] as string
          assert.ok(code)

          // A replay that adds an option: optionKeys names it; the names both
          // sides print include sas_url (a NAME, signed by optionKeys) — the
          // value appears nowhere in the reply.
          const scope = await putAz({ sas_url: SAS, account: 'acct-new', upload_concurrency: '4' }, code)
          assert.equal(scope.statusCode, 409, scope.payload)
          assert.equal(scope.json().error.code, 'CONFIRM_SCOPE_CHANGED')
          assert.deepEqual(scope.json().error.changed, ['optionKeys'])
          assert.match(scope.json().error.message, /You confirmed with optionKeys \["account","sas_url"\]; this request has optionKeys \["account","sas_url","upload_concurrency"\] — confirm again/, scope.json().error.message)
          assert.equal(scope.payload.includes(SAS), false, scope.payload)

          // A replay of a changed destination VALUE (a fresh mint — the code
          // a CONFIRM_SCOPE_CHANGED consumes is spent, cr.32 §5.2): changes
          // names `account` (non-secret, described as always); the sas_url
          // value stays out.
          const code2 = (await putAz({ sas_url: SAS, account: 'acct-new' })).headers['x-anas-confirm-code'] as string
          assert.ok(code2)
          const again = await putAz({ sas_url: SAS, account: 'acct-other' }, code2)
          assert.equal(again.statusCode, 409, again.payload)
          assert.equal(again.json().error.code, 'CONFIRM_SCOPE_CHANGED')
          assert.deepEqual(again.json().error.changed, ['changes'])
          assert.equal(again.payload.includes(SAS), false, again.payload)

          // Nothing was ever written, and no recorded exec carries the value.
          assert.equal(await readFile(bareFile, 'utf-8'), az())
          for (const call of executor.calls)
            assert.equal(JSON.stringify(call).includes(SAS), false, JSON.stringify(call))
        })

        it('sas_url as the ONLY change is NOT a destination change: no retarget confirm at all, 202 straight to the job, which writes it', async () => {
          await bare(usedByNightlyAz)
          await writeFile(bareFile, az(), 'utf-8')
          const res = await putAz({ sas_url: SAS })
          // The task reaches the remote, but no destination option changed —
          // the confirm door never opens (a secret is not a destination we
          // can describe by value; its name was signed by nothing here, and
          // no retarget is claimed).
          assert.equal(res.statusCode, 202, res.payload)
          assert.equal((res.json() as JobAccepted).job.operation, 'cloud.remote.update')
          const job = await finished((res.json() as JobAccepted).job.id)
          assert.equal(job.status, 'completed', JSON.stringify(job.error))
          // The job writes it — rclone stores sas_url in plain text, and this
          // is the operator's own credential in the operator's own config.
          // The section re-rendered byte-for-byte: the two lines kept, the
          // secret appended plain (rclone stores azureblob sas_url plain).
          assert.equal(await readFile(bareFile, 'utf-8'), `[az]\ntype = azureblob\naccount = gtacct\nsas_url = ${SAS}\n`)
        })
      })

      // cr.64b2-ii step 4 — the NON-retarget update path (no destination
      // change, no confirm) re-gates the same identity in its job: the route
      // binds name + remoteSectionIdentity, `guarded` re-reads and compares
      // before writeRemote, which compares once more under the per-file lock.
      describe('cr.64b2-ii step 4: the plain update job re-gates the remote identity too', () => {
        const s3 = (secret: string, over: Partial<Record<'type' | 'provider', string>> = {}): string =>
          `${[
            '[s3a]',
            `type = ${over.type ?? 's3'}`,
            `provider = ${over.provider ?? 'Minio'}`,
            'access_key_id = AKIAEXAMPLE',
            `secret_access_key = ${secret}`,
            'endpoint = http://10.0.0.5:9000',
          ].join('\n')}\n`
        const putS3 = async (options: Record<string, string>) => app.inject({
          method: 'PUT',
          url: '/v1/cloud/remotes/s3a',
          headers: JSON_HEADERS,
          payload: JSON.stringify({ options }),
        })
        async function finished(id: string): Promise<Job> {
          for (let i = 0; i < 400; i++) {
            const job = bareQueue.get(id)
            if (job && (job.status === 'completed' || job.status === 'failed'))
              return job
            await new Promise(resolve => setTimeout(resolve, 5))
          }
          throw new Error('job did not finish')
        }
        function holdTheQueue(): () => void {
          let release!: () => void
          const held = new Promise<void>((resolve) => {
            release = resolve
          })
          bareQueue.submit('test.hold', { user: 'test', uid: 0 }, () => held)
          return release
        }

        it('an options-only update with the section UNCHANGED completes and writes (the expectSection the plain path now carries)', async () => {
          await bare()
          await writeFile(bareFile, s3('minioadmin'), 'utf-8')
          const accepted = await putS3({ upload_concurrency: '4' })
          assert.equal(accepted.statusCode, 202, accepted.payload)
          assert.equal((accepted.json() as JobAccepted).job.operation, 'cloud.remote.update')
          const job = await finished((accepted.json() as JobAccepted).job.id)
          assert.equal(job.status, 'completed', JSON.stringify(job.error))
          assert.ok((await readFile(bareFile, 'utf-8')).includes('upload_concurrency = 4'))
        })

        it('a remote RE-CREATED (type changed) while the plain job waits fails IDENTITY_MISMATCH at the job\'s turn — no write', async () => {
          await bare({ concurrency: 1 })
          await writeFile(bareFile, s3('minioadmin'), 'utf-8')
          const release = holdTheQueue()
          const accepted = await putS3({ upload_concurrency: '4' })
          assert.equal(accepted.statusCode, 202, accepted.payload)
          // Same name, re-created as another type while the job waits.
          const recreated = s3('minioadmin', { type: 'sftp' })
          await writeFile(bareFile, recreated, 'utf-8')
          release()
          const job = await finished((accepted.json() as JobAccepted).job.id)
          assert.equal(job.status, 'failed')
          assert.equal(job.error!.code, 'IDENTITY_MISMATCH')
          const text = await readFile(bareFile, 'utf-8')
          assert.equal(text, recreated, 'the re-created remote is untouched — no upload_concurrency landed on it')
          assert.equal(text.includes('upload_concurrency'), false)
        })

        it('the section DELETED while the plain job waits is IDENTITY_MISMATCH too — no write, no re-create', async () => {
          await bare({ concurrency: 1 })
          await writeFile(bareFile, `${s3('minioadmin')}\n${GT_SECTION}`, 'utf-8')
          const release = holdTheQueue()
          const accepted = await putS3({ upload_concurrency: '4' })
          assert.equal(accepted.statusCode, 202, accepted.payload)
          await writeFile(bareFile, GT_SECTION, 'utf-8')
          release()
          const job = await finished((accepted.json() as JobAccepted).job.id)
          assert.equal(job.status, 'failed')
          assert.equal(job.error!.code, 'IDENTITY_MISMATCH')
          assert.equal(await readFile(bareFile, 'utf-8'), GT_SECTION, 'the deleted remote was not written back into existence')
        })
      })

      it('a task reaching the remote THROUGH a wrapper is named, with the wrapper', async () => {
        await bare({ referencingTasks: async name => (name === 'gtcrypt' ? ['offsite'] : []) })
        await writeFile(bareFile, `${GT_SECTION}
[gtcrypt]
type = crypt
remote = gt:crypt-base
password = mock-obscured
`, 'utf-8')
        const res = await put({ host: '10.0.0.99' })
        assert.equal(res.statusCode, 409)
        assert.match(res.json().error.message, /offsite \(through gtcrypt\)/)
      })

      it('no confirm when nothing re-points: an unchanged value, a non-destination option, or no task', async () => {
        await bare({ referencingTasks: async name => (name === 'gt' ? ['nightly'] : []) })
        await writeFile(bareFile, GT_SECTION, 'utf-8')
        // The same host (the dialog sends rendered fields) and a non-destination
        // option. (cr3 CLOUD-M7: `user` is a destination now — the login's
        // home is where relative sftp paths resolve — so the non-destination
        // option here is sftp's `md5sum_command`.)
        const res = await put({ host: '127.0.0.1', md5sum_command: 'md5sum' })
        assert.equal(res.statusCode, 202, res.payload)
        await untilFileHas('md5sum_command = md5sum')
      })

      it('cr3 CLOUD-M7: changing an sftp LOGIN re-points the tasks (relative paths resolve under its home) → 409 + confirm', async () => {
        await bare({ referencingTasks: async name => (name === 'gt' ? ['nightly'] : []) })
        await writeFile(bareFile, GT_SECTION, 'utf-8')
        const res = await put({ user: 'otheruser' })
        assert.equal(res.statusCode, 409, res.payload)
        assert.match(res.json().error.message, /re-points cloud sync task\(s\): nightly/)
        assert.ok(res.headers['x-anas-confirm-code'], 'a confirm code rides the 409')
        assert.equal(await readFile(bareFile, 'utf-8'), GT_SECTION, 'nothing written before the confirm')
      })

      it('a destination change on a remote NO task uses → 202 straight away', async () => {
        await bare({ referencingTasks: async () => [] })
        await writeFile(bareFile, GT_SECTION, 'utf-8')
        const res = await put({ host: '10.0.0.99' })
        assert.equal(res.statusCode, 202, res.payload)
        await untilFileHas('host = 10.0.0.99')
      })
    })

    it('deleting a remote another remote wraps → 409 naming the referencing remotes (cloudproof.2 finding 4)', async () => {
      await bare()
      await writeFile(bareFile, `${GT_SECTION}
[gtcrypt]
type = crypt
remote = gt:crypt-base
password = mock-obscured
`, 'utf-8')
      const res = await app.inject({ method: 'DELETE', url: '/v1/cloud/remotes/gt', headers: IDENTITY })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
      assert.match(res.json().error.message, /referenced by remote\(s\): gtcrypt/)
      assert.match(res.json().error.message, /Remove them first\. This refusal has no confirm bypass\./)
    })
  })
})
