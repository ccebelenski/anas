import type { Job, JobAccepted } from '@anas/shared'
import type { ExecOptions, ExecResult } from '../../executor/types.js'
import type { JobQueue } from '../../jobs/queue.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { SMB_SHARE_PATH_MSG } from '@anas/shared'
import { ProdExecutor } from '../../executor/prod.js'
import { createServer } from '../../server.js'
import { settleJobs } from './settle-jobs.js'

/**
 * Story cr5.sl (operator ruling 2026-11-29): ANAS does not create a share or
 * an export, and does not change an SMB share's path, on a path reached
 * through a symbolic link — a link as the final component or anywhere above
 * it in the part of the path that exists. Where that could not be checked the
 * door refuses too. Each door (SMB create, SMB path change, NFS create) is
 * proven at the route (409) and in the job (the gate re-run after the path
 * became a link between the doors).
 *
 * The filesystem is REAL: every test stands on a temp tree with real
 * symbolic links, and the doors' bounded probes (`timeout 10 stat -c %F`,
 * `timeout -s KILL 5 realpath -e`) run through the real executor against it.
 * The one injected answer is the could-not-check case, and its shape is GNU
 * stat's own failure line (`stat: cannot statx '<path>': <strerror>`, exit 1,
 * captured on this tree for ENOENT/ELOOP/ENOTDIR) or `timeout`'s exit 124.
 */

const TIMEOUT = '/usr/bin/timeout'
const STAT = '/usr/bin/stat'
const REALPATH = '/usr/bin/realpath'
const SYSTEMCTL = '/usr/bin/systemctl'
const EXPORTFS = '/usr/sbin/exportfs'

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY_HEADERS, 'content-type': 'application/json' }

const ENV_KEYS = ['SMB_CONF_PATH', 'ANAS_FSTAB_PATH', 'ANAS_SYSTEMD_DIR', 'ANAS_STORAGE_CFG', 'ANAS_EXPORTS_PATH'] as const

/** Is this one of the link walk's bounded probes (`stat -c %F` or `realpath -e`, under `timeout`)? */
function isLinkProbe(command: string, args: string[]): boolean {
  return command === TIMEOUT && ((args[1] === STAT && args[2] === '-c' && args[3] === '%F') || args[3] === REALPATH)
}

/** The probed path: the last argument of both probes. */
function probedPath(args: string[]): string {
  return args.at(-1)!
}

/** GNU stat's failure line for a component it could not read (exit 1). */
function statFailure(path: string, strerror: string): ExecResult {
  return { stdout: '', stderr: `stat: cannot statx '${path}': ${strerror}\n`, exitCode: 1 }
}

/** `timeout` killed the stat (a dead hard mount). */
const STAT_TIMED_OUT: ExecResult = { stdout: '', stderr: '', exitCode: 124 }

interface Req { method: 'POST' | 'PUT', url: string, payload: unknown }

describe('cr5.sl — a share path reached through a symbolic link is refused at the three doors', () => {
  let dir: string
  /** The temp tree's root, resolved (the host's tmpdir may itself be reached through a link). */
  let R: string
  let paths: { smb: string, fstab: string, systemd: string, exports: string }
  let server: ReturnType<typeof createServer> | undefined
  let calls: { command: string, args: string[] }[] = []
  /** Injected answers for a probed path (the could-not-check case). */
  const faults = new Map<string, ExecResult>()
  const real = new ProdExecutor()
  const saved: Partial<Record<typeof ENV_KEYS[number], string | undefined>> = {}

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'anas-sl-')))
    R = join(dir, 'fs')
    // The tree: a real dataset-like directory, a link above it, a link as a
    // final component, and a plain directory for the spelling cases.
    await mkdir(join(R, 'tank', 'media'), { recursive: true })
    await mkdir(join(R, 'tank', 'plain', 'x'), { recursive: true })
    await mkdir(join(R, 'swap', 'media'), { recursive: true })
    await symlink(join(R, 'tank'), join(R, 'srv'))
    await symlink(join(R, 'tank', 'media'), join(R, 'tank', 'films'))
    paths = { smb: join(dir, 'smb.conf'), fstab: join(dir, 'fstab'), systemd: join(dir, 'units'), exports: join(dir, 'exports') }
    for (const key of ENV_KEYS)
      saved[key] = process.env[key]
    faults.clear()
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    await rm(dir, { recursive: true, force: true })
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined)
        delete process.env[key]
      else
        process.env[key] = saved[key]
    }
  })

  /** smb.conf: a plain share, one already on a symlinked path, one templated. */
  function smbConf(): string {
    return [
      '[global]',
      '\tworkgroup = WORKGROUP',
      '',
      '[media]',
      `\tpath = ${R}/tank/media`,
      '\tread only = no',
      '',
      '[linked]',
      `\tpath = ${R}/srv/media`,
      '\tread only = no',
      '',
      '[perhome]',
      `\tpath = ${R}/home/%U`,
      '\tread only = no',
      '',
    ].join('\n')
  }

  async function serve(): Promise<void> {
    await writeFile(paths.smb, smbConf())
    await writeFile(paths.exports, '/srv/nfs/media    192.168.1.0/24(rw,sync,no_subtree_check)\n')
    await mkdir(paths.systemd, { recursive: true })
    process.env.SMB_CONF_PATH = paths.smb
    process.env.ANAS_FSTAB_PATH = paths.fstab
    process.env.ANAS_SYSTEMD_DIR = paths.systemd
    process.env.ANAS_EXPORTS_PATH = paths.exports
    // Hermetic: a node without PVE storage — the footprint must never come from this host.
    process.env.ANAS_STORAGE_CFG = join(dir, 'storage.cfg')
    server = createServer({ mock: true, logger: false })
    const mock = (server as unknown as { executor: { exec: (c: string, a: string[], o?: ExecOptions) => Promise<ExecResult> } }).executor
    const orig = mock.exec.bind(mock)
    calls = []
    mock.exec = async (command, args, opts) => {
      calls.push({ command, args })
      if (isLinkProbe(command, args)) {
        const fault = faults.get(probedPath(args))
        if (fault && args[1] === STAT)
          return fault
        return real.exec(command, args, opts)
      }
      return orig(command, args, opts)
    }
    await server.ready()
  }

  function queue(): JobQueue {
    return (server as unknown as { jobQueue: JobQueue }).jobQueue
  }

  /** Fill the four slots; the next accepted job waits `queued` until the release. */
  function holdSlots(): () => void {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    for (let i = 0; i < 4; i++)
      queue().submit('test.hold', { user: 'test', uid: 0 }, () => held)
    return release
  }

  function send(req: Req) {
    return server!.inject({ method: req.method, url: req.url, headers: JSON_HEADERS, payload: JSON.stringify(req.payload) })
  }

  async function finished(id: string): Promise<Job> {
    for (let i = 0; i < 1000; i++) {
      const job = queue().get(id)
      if (job && (job.status === 'completed' || job.status === 'failed'))
        return job
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error(`job ${id} did not finish`)
  }

  /** Accepted (202) and the job ran to completion. */
  async function acceptedAndCompleted(req: Req): Promise<void> {
    const res = await send(req)
    assert.equal(res.statusCode, 202, res.body)
    const job = await finished((res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  }

  /** Accept the request while the four slots are held: it waits `queued`. */
  async function acceptedBehindFullQueue(req: Req): Promise<{ id: string, release: () => void }> {
    const release = holdSlots()
    const res = await send(req)
    assert.equal(res.statusCode, 202, res.body)
    const id = (res.json() as JobAccepted).job.id
    assert.equal(queue().get(id)?.status, 'queued', 'the accepted job waits behind the held slots')
    return { id, release }
  }

  /** Did a verb act on the node (a reload of smbd or the exports)? */
  function acted(): boolean {
    return calls.some(c => c.command === SYSTEMCTL || c.command === EXPORTFS)
  }

  interface Door {
    label: string
    /** The request that sets `path` at this door. */
    req: (path: string) => Req
    /** What the sentences call the object. */
    noun: string
    /** What the could-not-check sentence says was not done. */
    notDone: string
    /** The config file the door writes. */
    file: () => string
  }

  const doors: Door[] = [
    {
      label: 'SMB create',
      req: path => ({ method: 'POST', url: '/v1/shares/smb', payload: { name: 'newshare', path } }),
      noun: 'share',
      notDone: 'the share was not created',
      file: () => paths.smb,
    },
    {
      label: 'SMB path change',
      req: path => ({ method: 'PUT', url: '/v1/shares/smb/media', payload: { path } }),
      noun: 'share',
      notDone: 'the share\'s path was not changed',
      file: () => paths.smb,
    },
    {
      label: 'NFS create',
      req: path => ({ method: 'POST', url: '/v1/shares/nfs', payload: { path, clients: [{ spec: '192.168.1.0/24', options: ['rw'] }] } }),
      noun: 'export',
      notDone: 'the export was not created',
      file: () => paths.exports,
    },
  ]

  const linkSentence = (door: Door, typed: string, realPath: string): string =>
    `'${typed}' is reached through a symbolic link; its real path is '${realPath}'. Use the real path for the ${door.noun}.`
  const uncheckedSentence = (door: Door, typed: string, why: string): string =>
    `The real path of '${typed}' could not be read (${why}), so ${door.notDone}. Check the path on the node with \`namei -l '${typed}'\`, then try again.`

  /** The route refuses 409 with exactly this sentence, and nothing is written or reloaded. */
  async function refusedAtRoute(door: Door, path: string, reason: string, message: string): Promise<void> {
    const before = await readFile(door.file(), 'utf8')
    const res = await send(door.req(path))
    assert.equal(res.statusCode, 409, res.body)
    const body = res.json() as { error: { code: string, message: string, reason?: string } }
    assert.equal(body.error.code, 'CONFLICT')
    assert.equal(body.error.reason, reason)
    assert.equal(body.error.message, message)
    assert.equal(acted(), false, 'nothing reloaded')
    assert.equal(await readFile(door.file(), 'utf8'), before, 'the config file keeps its bytes')
  }

  /**
   * The job, accepted on a plain path, refuses after `flip` changed it —
   * nothing written or reloaded. A job error carries the code and the
   * sentence (the reason is the route's).
   */
  async function refusedInJob(door: Door, path: string, flip: () => Promise<void>, message: string): Promise<void> {
    const before = await readFile(door.file(), 'utf8')
    const { id, release } = await acceptedBehindFullQueue(door.req(path))
    await flip()
    release()
    const job = await finished(id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error?.code, 'CONFLICT', JSON.stringify(job.error))
    assert.equal(job.error?.message, message)
    assert.equal(acted(), false, 'nothing reloaded')
    assert.equal(await readFile(door.file(), 'utf8'), before, 'the config file keeps its bytes')
  }

  /** `<R>/swap` becomes a link to `<R>/tank` (the real directory moved aside). */
  async function swapForLink(): Promise<void> {
    await rename(join(R, 'swap'), join(R, 'swap-old'))
    await symlink(join(R, 'tank'), join(R, 'swap'))
  }

  for (const door of doors) {
    describe(door.label, () => {
      it('route: a symbolic link as the final component refuses 409 with the real path', async () => {
        await serve()
        const path = `${R}/tank/films`
        await refusedAtRoute(door, path, 'path-through-symlink', linkSentence(door, path, `${R}/tank/media`))
      })

      it('job: a final component that became a symbolic link after the route refuses in the job', async () => {
        await serve()
        const path = `${R}/tank/later`
        await refusedInJob(door, path, async () => symlink(join(R, 'tank', 'media'), path), linkSentence(door, path, `${R}/tank/media`))
      })

      it('route: a symbolic link above an existing leaf refuses 409 with the real path', async () => {
        await serve()
        const path = `${R}/srv/media`
        await refusedAtRoute(door, path, 'path-through-symlink', linkSentence(door, path, `${R}/tank/media`))
      })

      it('job: a parent that became a symbolic link above an existing leaf refuses in the job', async () => {
        await serve()
        const path = `${R}/swap/media`
        await refusedInJob(door, path, swapForLink, linkSentence(door, path, `${R}/tank/media`))
      })

      it('route: a symbolic link above a leaf that does not exist yet refuses 409, the missing tail appended to the real path', async () => {
        await serve()
        const path = `${R}/srv/new/deeper`
        await refusedAtRoute(door, path, 'path-through-symlink', linkSentence(door, path, `${R}/tank/new/deeper`))
      })

      it('job: a parent that became a symbolic link above a leaf that does not exist yet refuses in the job', async () => {
        await serve()
        const path = `${R}/swap/new/deeper`
        await refusedInJob(door, path, swapForLink, linkSentence(door, path, `${R}/tank/new/deeper`))
      })

      it('route and job: a doubled slash and a trailing slash with no link are accepted as today', async () => {
        await serve()
        await acceptedAndCompleted(door.req(`${R}/tank/plain//x`))
        await server!.close()
        await serve()
        await acceptedAndCompleted(door.req(`${R}/tank/plain/x/`))
      })

      it('route: a component that could not be read refuses 409 with the could-not-check sentence', async () => {
        await serve()
        const path = `${R}/tank/plain/x`
        faults.set(`${R}/tank/plain`, statFailure(`${R}/tank/plain`, 'Input/output error'))
        await refusedAtRoute(door, path, 'path-link-unchecked', uncheckedSentence(door, path, `stat: cannot statx '${R}/tank/plain': Input/output error`))
      })

      it('route: a probe that did not answer (a hung mount) refuses 409 with the could-not-check sentence', async () => {
        await serve()
        const path = `${R}/tank/plain/x`
        faults.set(path, STAT_TIMED_OUT)
        await refusedAtRoute(door, path, 'path-link-unchecked', uncheckedSentence(door, path, `stat of '${path}' did not answer within 10 s`))
      })

      it('job: a component that could not be read when the job starts refuses in the job', async () => {
        await serve()
        const path = `${R}/tank/plain/x`
        const flip = async (): Promise<void> => {
          faults.set(`${R}/tank/plain`, statFailure(`${R}/tank/plain`, 'Input/output error'))
        }
        await refusedInJob(door, path, flip, uncheckedSentence(door, path, `stat: cannot statx '${R}/tank/plain': Input/output error`))
      })
    })
  }

  describe('SMB edit: what is left alone', () => {
    it('route and job: an edit that sends the stored symlinked path back unchanged is accepted and not checked', async () => {
      await serve()
      await acceptedAndCompleted({ method: 'PUT', url: '/v1/shares/smb/linked', payload: { path: `${R}/srv/media`, readOnly: true } })
      assert.equal(calls.some(c => isLinkProbe(c.command, c.args)), false, 'no link probe ran for a path that does not move')
      assert.match(await readFile(paths.smb, 'utf8'), new RegExp(`path = ${R}/srv/media`))
    })

    it('route and job: an edit that sends a templated stored path back unchanged is accepted and not checked', async () => {
      await serve()
      await acceptedAndCompleted({ method: 'PUT', url: '/v1/shares/smb/perhome', payload: { path: `${R}/home/%U`, readOnly: true } })
      assert.equal(calls.some(c => isLinkProbe(c.command, c.args)), false, 'no link probe ran for a templated path')
    })

    it('route: a NEW templated path below a link answers the path 400, never a symbolic-link sentence', async () => {
      await serve()
      const res = await send({ method: 'PUT', url: '/v1/shares/smb/media', payload: { path: `${R}/srv/%U` } })
      assert.equal(res.statusCode, 400, res.body)
      assert.equal((res.json() as { error: { message: string } }).error.message, `Invalid update share request: ${SMB_SHARE_PATH_MSG}`)
      assert.equal(calls.some(c => isLinkProbe(c.command, c.args)), false, 'a templated path is never probed for links')
    })
  })
})
