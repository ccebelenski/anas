import type { Job, JobAccepted } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import type { JobQueue } from '../../jobs/queue.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createServer } from '../../server.js'
import { ahrConfChangeRefusalMessage } from '../../services/ahr-conf-unreadable.js'
import { echoRealPaths } from './real-path-echo.js'
import { settleJobs } from './settle-jobs.js'

/**
 * The 2026-11-28 ruling: when mdadm.conf EXISTS but cannot be read, Hybrid
 * RAID is read-only — every operation that CHANGES a pool is refused with
 * S-refuse (503 UNAVAILABLE), the reads keep showing what they can, and the
 * node SAYS the problem. An ABSENT conf is NOT this case: a node with no
 * array has no file, and every verb behaves exactly as today.
 *
 * The conf is made unreadable the way the config-writer tests do it: a
 * DIRECTORY where the file should be — `readFile` answers EISDIR and the
 * owner reports `{ code: 'unreadable', path, reason: 'EISDIR' }`.
 */

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY_HEADERS, 'content-type': 'application/json' }

/** A disk id the stock dev mock's inventory does not carry (schema-valid). */
const UNKNOWN_DISK = 'ata-ANAS_TEST_CONF_GATE_DISK'

interface Verb {
  name: string
  method: 'POST' | 'PUT' | 'DELETE'
  url: string
  headers: Record<string, string>
  payload?: string
  /** The answer with an ABSENT mdadm.conf — today's behavior, asserted unchanged. */
  absent: { status: number, code: string }
}

const VERBS: Verb[] = [
  { name: 'destroy', method: 'DELETE', url: '/v1/ahr/ahr0', headers: IDENTITY_HEADERS, absent: { status: 409, code: 'CONFIRMATION_REQUIRED' } },
  { name: 'expansion', method: 'POST', url: '/v1/ahr/ahr0/expand', headers: JSON_HEADERS, payload: JSON.stringify({ addDisks: [UNKNOWN_DISK] }), absent: { status: 400, code: 'VALIDATION_ERROR' } },
  { name: 'spare add', method: 'POST', url: '/v1/ahr/ahr0/spare', headers: JSON_HEADERS, payload: JSON.stringify({ diskId: UNKNOWN_DISK }), absent: { status: 400, code: 'VALIDATION_ERROR' } },
  { name: 'cache attach', method: 'POST', url: '/v1/ahr/ahr0/cache', headers: JSON_HEADERS, payload: JSON.stringify({ disks: [UNKNOWN_DISK] }), absent: { status: 400, code: 'VALIDATION_ERROR' } },
  { name: 'snapshot create', method: 'POST', url: '/v1/ahr/ahr0/snapshots', headers: JSON_HEADERS, payload: JSON.stringify({}), absent: { status: 409, code: 'CONFLICT' } },
  { name: 'remount', method: 'POST', url: '/v1/ahr/ahr0/remount', headers: IDENTITY_HEADERS, absent: { status: 409, code: 'CONFLICT' } },
  { name: 'create', method: 'POST', url: '/v1/ahr', headers: JSON_HEADERS, payload: JSON.stringify({ name: 'newpool', tier: 'ahr1', disks: [UNKNOWN_DISK] }), absent: { status: 400, code: 'VALIDATION_ERROR' } },
]

/** Commands that change a disk, an array, the VG/LV stack, a mount or a subvolume. */
const MUTATING = new Set([
  'umount',
  'mount',
  'lvremove',
  'vgremove',
  'pvremove',
  'lvconvert',
  'lvcreate',
  'lvextend',
  'vgextend',
  'vgreduce',
  'vgcreate',
  'pvcreate',
  'sgdisk',
  'wipefs',
  'partx',
  'mkfs.btrfs',
  'mv',
])
/** mdadm reads; every other mdadm argv acts. */
const MDADM_READS = new Set(['--detail', '--examine', '-D', '-E', '--query'])

function isAhrMutation(c: { command: string, args: string[] }): boolean {
  const cmd = basename(c.command)
  if (MUTATING.has(cmd))
    return true
  if (cmd === 'mdadm')
    return !MDADM_READS.has(c.args[0] ?? '')
  if (cmd === 'btrfs')
    return c.args[0] === 'subvolume' && ['snapshot', 'delete', 'create'].includes(c.args[1] ?? '')
  if (cmd === 'systemctl')
    return c.args[0] === 'daemon-reload'
  return false
}

describe('ahr.ro — an unreadable mdadm.conf makes every AHR change refuse with S-refuse', () => {
  let dir: string
  let conf: string
  let server: ReturnType<typeof createServer> | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ro-conf-'))
    conf = join(dir, 'mdadm.conf')
    process.env.ANAS_MDADM_CONF = conf
    process.env.ANAS_FSTAB_PATH = join(dir, 'fstab')
    process.env.ANAS_AHR_INTENT_DIR = join(dir, 'intent')
    process.env.ANAS_AHR_MOUNT_BASE = join(dir, 'mnt')
    await mkdir(join(dir, 'mnt'))
    await writeFile(join(dir, 'fstab'), '# empty\n')
  })

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    delete process.env.ANAS_MDADM_CONF
    delete process.env.ANAS_FSTAB_PATH
    delete process.env.ANAS_AHR_INTENT_DIR
    delete process.env.ANAS_AHR_MOUNT_BASE
    await rm(dir, { recursive: true, force: true })
  })

  async function serve(): Promise<ReturnType<typeof createServer>> {
    server = createServer({ mock: true, logger: false })
    await server.ready()
    return server
  }

  function mock(): MockExecutor {
    return (server as unknown as { executor: MockExecutor }).executor
  }

  it('every AHR change verb answers 503 with S-refuse and runs ZERO mutating commands while mdadm.conf is unreadable', async () => {
    await serve()
    // A directory where the file should be: EISDIR.
    await mkdir(conf)
    const sentence = ahrConfChangeRefusalMessage(conf, 'EISDIR')
    for (const verb of VERBS) {
      mock().calls.length = 0
      const res = await server!.inject({ method: verb.method, url: verb.url, headers: verb.headers, payload: verb.payload })
      assert.equal(res.statusCode, 503, `${verb.name}: ${res.body}`)
      assert.equal(res.json().error.code, 'UNAVAILABLE', `${verb.name}: ${res.body}`)
      assert.equal(res.json().error.message, sentence, verb.name)
      assert.deepEqual(mock().calls.filter(isAhrMutation), [], `${verb.name}: no mutating argv`)
    }
  })

  it('with the conf ABSENT every verb behaves exactly as today (the node has no array, nothing is refused)', async () => {
    await serve()
    for (const verb of VERBS) {
      const res = await server!.inject({ method: verb.method, url: verb.url, headers: verb.headers, payload: verb.payload })
      assert.equal(res.statusCode, verb.absent.status, `${verb.name}: ${res.body}`)
      if (verb.absent.code !== '')
        assert.equal(res.json().error.code, verb.absent.code, `${verb.name}: ${res.body}`)
    }
  })

  it('the conf refusal wins over "pool not found": a destroy of an unknown pool answers S-refuse, not 404', async () => {
    await serve()
    await mkdir(conf)
    const res = await server!.inject({ method: 'DELETE', url: '/v1/ahr/nosuchpool', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 503, res.body)
    assert.equal(res.json().error.code, 'UNAVAILABLE', res.body)
    assert.equal(res.json().error.message, ahrConfChangeRefusalMessage(conf, 'EISDIR'))
  })

  it('a confirmed destroy whose mdadm.conf goes unreadable while it waits for a slot fails the job with S-refuse and acts on nothing', async () => {
    const app = await serve()
    const queue = (app as unknown as { jobQueue: JobQueue }).jobQueue
    const first = await app.inject({ method: 'DELETE', url: '/v1/ahr/ahr0', headers: IDENTITY_HEADERS })
    assert.equal(first.statusCode, 409, first.body)
    assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED', first.body)
    // Hold the four slots, get the confirmed destroy accepted behind them.
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    for (let i = 0; i < 4; i++)
      queue.submit('test.hold', { user: 'test', uid: 0 }, () => held)
    const second = await app.inject({ method: 'DELETE', url: '/v1/ahr/ahr0', headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string } })
    assert.equal(second.statusCode, 202, second.body)
    const id = (second.json() as JobAccepted).job.id
    // The node breaks while the job waits: a directory takes the conf's place.
    await mkdir(conf)
    release()
    let job!: Job
    for (let i = 0; i < 400 && !(job && (job.status === 'completed' || job.status === 'failed')); i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
      job = queue.get(id)!
    }
    assert.equal(job.status, 'failed', JSON.stringify(job))
    assert.equal(job.error?.code, 'UNAVAILABLE', JSON.stringify(job.error))
    assert.equal(job.error?.message, ahrConfChangeRefusalMessage(conf, 'EISDIR'))
    assert.deepEqual(mock().calls.filter(isAhrMutation), [], 'the job never acted')
  })

  // Review (O-2): the access write resolves the pool itself, so its JOB door
  // needs the same gate — accepted while the conf could be read, it must not
  // change an owner after the conf became unreadable.
  it('an access write whose mdadm.conf goes unreadable while it waits for a slot fails the job with S-refuse and changes nothing', async () => {
    process.env.ANAS_STORAGE_CFG = join(dir, 'absent-storage.cfg')
    try {
      server = echoRealPaths(createServer({ mock: true, logger: false }))
      await server.ready()
      const app = server
      const queue = (app as unknown as { jobQueue: JobQueue }).jobQueue
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      for (let i = 0; i < 4; i++)
        queue.submit('test.hold', { user: 'test', uid: 0 }, () => held)
      const accepted = await app.inject({ method: 'PUT', url: '/v1/ahr/ahr0/access', headers: JSON_HEADERS, payload: JSON.stringify({ owner: 'nobody' }) })
      assert.equal(accepted.statusCode, 202, accepted.body)
      const id = (accepted.json() as JobAccepted).job.id
      mock().calls.length = 0
      await mkdir(conf)
      release()
      let job!: Job
      for (let i = 0; i < 400 && !(job && (job.status === 'completed' || job.status === 'failed')); i++) {
        await new Promise(resolve => setTimeout(resolve, 5))
        job = queue.get(id)!
      }
      assert.equal(job.status, 'failed', JSON.stringify(job))
      assert.equal(job.error?.code, 'UNAVAILABLE', JSON.stringify(job.error))
      assert.equal(job.error?.message, ahrConfChangeRefusalMessage(conf, 'EISDIR'))
      assert.deepEqual(mock().calls.filter(c => ['chown', 'chmod', 'setfacl'].includes(basename(c.command))).map(c => basename(c.command)), [], 'nothing was changed')
    }
    finally {
      delete process.env.ANAS_STORAGE_CFG
    }
  })
})
