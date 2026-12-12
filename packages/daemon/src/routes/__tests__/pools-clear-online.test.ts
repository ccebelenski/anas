import type { Job, JobAccepted, VdevState } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import type { ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from '../../server.js'
import { clearFailedMessage, clearReadBackMessage, clearStillListsMessage } from '../../services/zfs-pool-clear.js'
import { unknownVdevMessage } from '../../services/zfs-vdev-leaf.js'
import { onlineFailedMessage, onlineLeafRefusal, onlineReadBackMessage, onlineStillNotMessage, resilverAfterOnline } from '../../services/zfs-vdev-online.js'
import { servePoolGuardReads } from './pool-guard-reads.js'
import { settleJobs } from './settle-jobs.js'

/**
 * cr5.zv — POST /v1/pools/:name/clear and POST /v1/pools/:name/vdevs/online.
 *
 * Route cases go the whole way through the route, the guard, the parser and
 * the mock executor, over the CAPTURED `zpool status -jv` fixtures the
 * ground-truth run took on PVE 9.3 / zfs-2.4.4-pve1 (2026-12-12):
 *  - `zpool-status-checksum-errors.json` — ONLINE, repaired checksum errors;
 *  - `zpool-status-permanent-errors.json` — ONLINE, a 297-count error list;
 *  - `zpool-status-suspended-2.4.4.json` — SUSPENDED, errlist unavailable;
 *  - `zpool-status-faulted-external.json` — a FAULTED mirror leg;
 *  - `zpool-status-degraded-removed.json` — a REMOVED (yanked) mirror leg.
 *
 * The status reads are SCRIPTED in call order: the route's guard read, the
 * job's guard re-read, then the post-command read-back. A test that changes
 * the pool between the two doors scripts the two answers.
 */

const ZPOOL = '/usr/sbin/zpool'
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/zfs')

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY_HEADERS, 'content-type': 'application/json' }

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', exitCode: 0 })

interface StatusDoc {
  pools: Record<string, any>
}

function capturedDoc(name: string): StatusDoc {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf-8')) as StatusDoc
}

function listDoc(names: string[]): ExecResult {
  return ok(JSON.stringify({ pools: Object.fromEntries(names.map(n => [n, { name: n, state: 'ONLINE', properties: {} }])) }))
}

/** The captured doc with every vdev counter zeroed — what a clear leaves behind. */
function withZeroedCounters(doc: StatusDoc): StatusDoc {
  const zero = (v: Record<string, any>): void => {
    for (const k of ['read_errors', 'write_errors', 'checksum_errors']) {
      if (k in v)
        v[k] = '0'
    }
    for (const child of Object.values(v.vdevs ?? {}))
      zero(child as Record<string, any>)
  }
  for (const pool of Object.values(doc.pools)) {
    for (const v of Object.values(pool.vdevs ?? {}))
      zero(v as Record<string, any>)
    for (const section of ['logs', 'l2cache', 'spares', 'special', 'dedup']) {
      for (const v of Object.values(pool[section] ?? {}))
        zero(v as Record<string, any>)
    }
  }
  return doc
}

/**
 * The captured doc with one leaf set to a new state, its ancestors (mirror and
 * pool) brought back ONLINE — what a successful Online leaves behind. Walks the
 * vdev tree, because the fixture nests the leaves under `<pool>` → `mirror-0`.
 */
function setLeafState(doc: StatusDoc, poolName: string, leafName: string, state: string): StatusDoc {
  const pool = doc.pools[poolName]
  const walk = (v: Record<string, any>): boolean => {
    let hit = false
    for (const child of Object.values(v.vdevs ?? {}) as Record<string, any>[]) {
      if (child.name === leafName && child.vdev_type === 'disk') {
        child.state = state
        hit = true
      }
      else if (walk(child)) {
        child.state = 'ONLINE'
        hit = true
      }
    }
    return hit
  }
  if (walk(pool)) {
    for (const v of Object.values(pool.vdevs ?? {}) as Record<string, any>[])
      v.state = 'ONLINE'
    pool.state = 'ONLINE'
  }
  return doc
}

function askStatus(mock: MockExecutor, statuses: ExecResult[]): void {
  mock.addFixture({ command: ZPOOL, args: ['status', '-jv'], results: statuses })
}

interface Harness {
  server: ReturnType<typeof createServer>
  mock: MockExecutor
  lines: string[]
  calls: { command: string, args: string[] }[]
}

function makeServer(opts: { poolNames: string[], list?: ExecResult, statuses: ExecResult[], command?: ExecResult, logLines?: string[] }): Harness {
  const lines = opts.logLines ?? []
  const server = createServer({
    mock: true,
    logger: opts.logLines ? { level: 'info', stream: { write: (line: string) => opts.logLines!.push(line) } } : false,
  })
  const mock = (server as unknown as { executor: MockExecutor }).executor
  mock.clearFixtures()
  mock.addFixture({ command: ZPOOL, args: ['list', '-j'], result: opts.list ?? listDoc(opts.poolNames) })
  askStatus(mock, opts.statuses)
  // Readable boot facts with no bootfs: the system-pool rule stays inactive.
  mock.addFixture({ command: ZPOOL, args: ['get', '-H', '-o', 'name,value', 'bootfs'], result: ok(`${opts.poolNames[0]}\t-\n`) })
  servePoolGuardReads(mock, opts.poolNames[0])
  // The verb itself (clear / online) — the generic answer unless a test says otherwise.
  mock.addFixture({ command: ZPOOL, args: undefined, result: opts.command ?? ok('') })
  return { server, mock, lines, calls: mock.calls }
}

async function waitForJob(server: ReturnType<typeof createServer>, id: string): Promise<Job> {
  for (let i = 0; i < 200; i++) {
    const res = await server.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY_HEADERS })
    const { job } = res.json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed')
      return job
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Job ${id} did not finish`)
}

function verbCalls(calls: { command: string, args: string[] }[], verb: string): string[] | undefined {
  return calls.find(c => c.command === ZPOOL && c.args[0] === verb)?.args
}

const CHECKSUM_POOL = 'zt1'
const PERMANENT_POOL = 'zt2'
const SUSPENDED_POOL = 'gtvdev'
const DEGRADED_POOL = 'testpool'

/** The one captured checksum-errors leaf that carries a counter. */
const CHECKSUM_LEAF_PATH = '/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT22-part1'
const PERMANENT_LEAF_PATH = '/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT23-part1'
const REMOVED_LEAF = 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT2'
const REMOVED_LEAF_PATH = '/dev/disk/by-id/scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT2-part1'

describe('Clear errors — POST /v1/pools/:name/clear', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string | undefined

  afterEach(async () => {
    await settleJobs(server)
    await server?.close()
    server = undefined
    delete process.env.ANAS_STORAGE_CFG
    if (dir) {
      await rm(dir, { recursive: true, force: true })
      dir = undefined
    }
  })

  async function post(pool: string) {
    return server!.inject({ method: 'POST', url: `/v1/pools/${pool}/clear`, headers: IDENTITY_HEADERS })
  }

  it('a plain 202 job; the result names the counters it reset and reads the pool back clean', async () => {
    const before = ok(JSON.stringify(capturedDoc('zpool-status-checksum-errors.json')))
    const after = ok(JSON.stringify(withZeroedCounters(capturedDoc('zpool-status-checksum-errors.json'))))
    const h = makeServer({ poolNames: [CHECKSUM_POOL], statuses: [before, before, after] })
    server = h.server

    const res = await post(CHECKSUM_POOL)
    assert.equal(res.statusCode, 202, res.body)
    const accepted = res.json() as JobAccepted
    assert.equal(accepted.job.operation, 'zpool.clear')
    assert.equal(res.headers['x-anas-confirm-code'], undefined, 'no confirm step')

    const job = await waitForJob(server, accepted.job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(job.result, {
      pool: CHECKSUM_POOL,
      stateBefore: 'ONLINE',
      stateAfter: 'ONLINE',
      cleared: [{ device: CHECKSUM_LEAF_PATH, readErrors: 0, writeErrors: 0, checksumErrors: 392 }],
      permanentErrors: 0,
      files: [],
    })
    assert.deepEqual(verbCalls(h.calls, 'clear'), ['clear', '--', CHECKSUM_POOL])
  })

  it('journals the counters and the FULL file list before the clear, and warns that ZFS keeps it', async () => {
    const before = ok(JSON.stringify(capturedDoc('zpool-status-permanent-errors.json')))
    const after = ok(JSON.stringify(withZeroedCounters(capturedDoc('zpool-status-permanent-errors.json'))))
    const lines: string[] = []
    const h = makeServer({ poolNames: [PERMANENT_POOL], statuses: [before, before, after], logLines: lines })
    server = h.server

    const res = await post(PERMANENT_POOL)
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(job.result, {
      pool: PERMANENT_POOL,
      stateBefore: 'ONLINE',
      stateAfter: 'ONLINE',
      cleared: [{ device: PERMANENT_LEAF_PATH, readErrors: 0, writeErrors: 0, checksumErrors: 642 }],
      permanentErrors: 297,
      files: ['/zt2/victim1', 'zt2@s1:/victim1'],
      warnings: [clearStillListsMessage(PERMANENT_POOL, 297)],
    })

    // ONE journal line, carrying what the clear reset and the damaged files it
    // will NOT forget (journald is the audit log).
    const journal = lines.map(l => JSON.parse(l) as Record<string, any>).find(l => l.event === 'zpool.clear')
    assert.ok(journal, 'the zpool.clear journal line is present')
    assert.equal(journal.pool, PERMANENT_POOL)
    assert.equal(journal.state, 'ONLINE')
    assert.equal(journal.errorCount, 297)
    assert.deepEqual(journal.cleared, [{ device: PERMANENT_LEAF_PATH, readErrors: 0, writeErrors: 0, checksumErrors: 642 }])
    assert.deepEqual(journal.files, ['/zt2/victim1', 'zt2@s1:/victim1'])
  })

  it('a pool with nothing to clear reports an empty counter list (rc 0, repeatable)', async () => {
    const clean = ok(JSON.stringify(capturedDoc('zpool-status-online.json')))
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [clean, clean, clean] })
    server = h.server

    const res = await post(DEGRADED_POOL)
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(job.result, {
      pool: DEGRADED_POOL,
      stateBefore: 'ONLINE',
      stateAfter: 'ONLINE',
      cleared: [],
      permanentErrors: 0,
      files: [],
    })
  })

  it('a SUSPENDED pool whose clear fails names the disk and the way to reconnect it', async () => {
    const before = ok(readFileSync(join(FIXTURES, 'zpool-status-suspended-2.4.4.json'), 'utf-8'))
    const h = makeServer({
      poolNames: [SUSPENDED_POOL],
      statuses: [before, before],
      command: { stdout: '', stderr: `cannot clear errors for ${SUSPENDED_POOL}: I/O error`, exitCode: 1 },
    })
    server = h.server

    const res = await post(SUSPENDED_POOL)
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(
      job.error!.message,
      `ZFS did not clear pool '${SUSPENDED_POOL}': cannot clear errors for ${SUSPENDED_POOL}: I/O error.`
      + ' A disk of the pool is not connected. Reconnect it, then use Clear errors again.',
    )
    assert.deepEqual(verbCalls(h.calls, 'clear'), ['clear', '--', SUSPENDED_POOL])
  })

  it('an ONLINE pool whose clear fails gets the generic way out', async () => {
    const before = ok(JSON.stringify(capturedDoc('zpool-status-checksum-errors.json')))
    const h = makeServer({
      poolNames: [CHECKSUM_POOL],
      statuses: [before, before],
      command: { stdout: '', stderr: 'cannot clear errors: pool is busy', exitCode: 1 },
    })
    server = h.server

    const job = await waitForJob(server, ((await post(CHECKSUM_POOL)).json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.message, clearFailedMessage(CHECKSUM_POOL, 'ONLINE', 'cannot clear errors: pool is busy'))
    assert.match(job.error!.message, / Check the pool's status and try again\.$/)
  })

  it('a failed read-back fails the job: the clear ran, the pool could not be read', async () => {
    const before = ok(JSON.stringify(capturedDoc('zpool-status-checksum-errors.json')))
    const h = makeServer({
      poolNames: [CHECKSUM_POOL],
      statuses: [before, before, { stdout: '', stderr: 'cannot open pool: I/O error', exitCode: 1 }],
    })
    server = h.server

    const job = await waitForJob(server, ((await post(CHECKSUM_POOL)).json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.message, clearReadBackMessage(CHECKSUM_POOL, 'cannot open pool: I/O error'))
    assert.match(job.error!.message, /^ZFS cleared pool 'zt1', and then the pool's status could not be read back/)
  })

  it('the status read-back answering without the pool is a failure too', async () => {
    const before = ok(JSON.stringify(capturedDoc('zpool-status-checksum-errors.json')))
    const h = makeServer({ poolNames: [CHECKSUM_POOL], statuses: [before, before, ok(JSON.stringify({ pools: {} }))] })
    server = h.server

    const job = await waitForJob(server, ((await post(CHECKSUM_POOL)).json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.match(job.error!.message, /no longer reports the pool/)
  })

  it('an unreadable status at the door is 409 and nothing runs (clear)', async () => {
    const h = makeServer({ poolNames: [CHECKSUM_POOL], statuses: [{ stdout: '', stderr: 'cannot open pool: I/O error', exitCode: 1 }] })
    server = h.server

    const res = await post(CHECKSUM_POOL)
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.match(res.json().error.message, /refusing to clear errors it cannot list/)
    assert.equal(verbCalls(h.calls, 'clear'), undefined)
  })

  it('the job re-read refuses when the status became unreadable while the job waited', async () => {
    const before = ok(JSON.stringify(capturedDoc('zpool-status-checksum-errors.json')))
    const h = makeServer({
      poolNames: [CHECKSUM_POOL],
      statuses: [before, { stdout: '', stderr: 'cannot open pool: I/O error', exitCode: 1 }],
    })
    server = h.server

    const res = await post(CHECKSUM_POOL)
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.code, 'CONFLICT')
    assert.match(job.error!.message, /refusing to clear errors it cannot list/)
    assert.equal(verbCalls(h.calls, 'clear'), undefined, 'the job door refused before acting')
  })

  it('works on a PVE-managed pool — Clear errors carries no topology gate', async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-clear-pve-'))
    const cfg = join(dir, 'storage.cfg')
    await writeFile(cfg, `zfspool: local-zfs\n\tpool ${CHECKSUM_POOL}\n\tcontent images,rootdir\n`)
    process.env.ANAS_STORAGE_CFG = cfg
    const before = ok(JSON.stringify(capturedDoc('zpool-status-checksum-errors.json')))
    const after = ok(JSON.stringify(withZeroedCounters(capturedDoc('zpool-status-checksum-errors.json'))))
    const h = makeServer({ poolNames: [CHECKSUM_POOL], statuses: [before, before, after] })
    server = h.server

    const res = await post(CHECKSUM_POOL)
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })

  it('404s for a pool that does not exist', async () => {
    const before = ok(JSON.stringify(capturedDoc('zpool-status-checksum-errors.json')))
    const h = makeServer({ poolNames: [CHECKSUM_POOL], statuses: [before] })
    server = h.server

    const res = await post('nosuchpool')
    assert.equal(res.statusCode, 404, res.body)
    assert.equal(res.json().error.code, 'NOT_FOUND')
  })
})

describe('Online — POST /v1/pools/:name/vdevs/online', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string | undefined

  afterEach(async () => {
    await settleJobs(server)
    await server?.close()
    server = undefined
    delete process.env.ANAS_STORAGE_CFG
    if (dir) {
      await rm(dir, { recursive: true, force: true })
      dir = undefined
    }
  })

  async function post(pool: string, vdev: unknown) {
    return server!.inject({
      method: 'POST',
      url: `/v1/pools/${pool}/vdevs/online`,
      headers: JSON_HEADERS,
      payload: JSON.stringify({ vdev }),
    })
  }

  /** The REMOVED-leg capture, and the same pool after Online put the leg back (RESILVER scanning). */
  function removedAndBack(): { before: ExecResult, after: ExecResult } {
    const beforeDoc = capturedDoc('zpool-status-degraded-removed.json')
    const afterDoc = setLeafState(capturedDoc('zpool-status-degraded-removed.json'), DEGRADED_POOL, REMOVED_LEAF, 'ONLINE')
    afterDoc.pools[DEGRADED_POOL].scan_stats = { ...afterDoc.pools[DEGRADED_POOL].scan_stats, function: 'RESILVER', state: 'SCANNING', end_time: '-' }
    return { before: ok(JSON.stringify(beforeDoc)), after: ok(JSON.stringify(afterDoc)) }
  }

  it('onlines a REMOVED leg: the argv carries ZFS\'s own path, and the result says a resilver started', async () => {
    const { before, after } = removedAndBack()
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [before, before, after] })
    server = h.server

    const res = await post(DEGRADED_POOL, REMOVED_LEAF)
    assert.equal(res.statusCode, 202, res.body)
    const accepted = res.json() as JobAccepted
    assert.equal(accepted.job.operation, 'zpool.online')
    assert.equal(res.headers['x-anas-confirm-code'], undefined, 'no confirm step')

    const job = await waitForJob(server, accepted.job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(job.result, {
      pool: DEGRADED_POOL,
      vdev: REMOVED_LEAF,
      state: 'ONLINE',
      resilver: true,
    })
    assert.deepEqual(verbCalls(h.calls, 'online'), ['online', '--', DEGRADED_POOL, REMOVED_LEAF_PATH])
  })

  it('resolves a leaf named by its device-path basename to the same argv', async () => {
    const { before, after } = removedAndBack()
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [before, before, after] })
    server = h.server

    const res = await post(DEGRADED_POOL, `${REMOVED_LEAF}-part1`)
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(verbCalls(h.calls, 'online'), ['online', '--', DEGRADED_POOL, REMOVED_LEAF_PATH])
  })

  it('409s an ONLINE leaf with the exact sentence, and runs nothing', async () => {
    const online = ok(JSON.stringify(capturedDoc('zpool-status-online.json')))
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [online] })
    server = h.server

    const res = await post(DEGRADED_POOL, 'ata-WDC_WD2003FZEX-00SRLA0_WD-12345678')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(res.json().error.message, `'ata-WDC_WD2003FZEX-00SRLA0_WD-12345678' is already online in pool '${DEGRADED_POOL}'.`)
    assert.equal(verbCalls(h.calls, 'online'), undefined)
  })

  it('409s a FAULTED leg, naming Clear errors and Replace — `zpool online` cannot clear it', async () => {
    const faulted = ok(JSON.stringify(capturedDoc('zpool-status-faulted-external.json')))
    const h = makeServer({ poolNames: [CHECKSUM_POOL], statuses: [faulted] })
    server = h.server

    const res = await post(CHECKSUM_POOL, 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT22')
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(
      res.json().error.message,
      `ZFS has faulted 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT22'. Use Clear errors to tell ZFS the device is repaired, or Replace to swap it.`,
    )
    assert.equal(verbCalls(h.calls, 'online'), undefined)
  })

  it('400s a standby spare with a sentence (a spare is not a member taken offline)', async () => {
    const online = ok(JSON.stringify(capturedDoc('zpool-status-online.json')))
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [online] })
    server = h.server

    const res = await post(DEGRADED_POOL, 'ata-WDC_WD2003FZEX-00SRLA0_WD-56789012')
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error.code, 'VALIDATION_ERROR')
    assert.equal(
      res.json().error.message,
      `'ata-WDC_WD2003FZEX-00SRLA0_WD-56789012' is a spare in pool '${DEGRADED_POOL}'. Online brings back a member ZFS has taken offline; a spare is not a member until ZFS activates it.`,
    )
    assert.equal(verbCalls(h.calls, 'online'), undefined)
  })

  it('400s a spare ZFS has put to work with the spare sentence, never "already online" (cr5.zv (b), captured spare-1)', async () => {
    const inUse = ok(readFileSync(join(FIXTURES, 'zpool-status-spare-inuse-faulted-2.4.4.json'), 'utf-8'))
    const h = makeServer({ poolNames: ['zt1'], statuses: [inUse] })
    server = h.server

    const res = await post('zt1', 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT24')
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error.message, onlineLeafRefusal('zt1', 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT24', 'INUSE')!.message)
    assert.equal(verbCalls(h.calls, 'online'), undefined)
  })

  it('400s a name that is not a leaf (a vdev name)', async () => {
    const { before } = removedAndBack()
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [before] })
    server = h.server

    const res = await post(DEGRADED_POOL, 'mirror-0')
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error.message, unknownVdevMessage(DEGRADED_POOL, 'mirror-0'))
    assert.equal(verbCalls(h.calls, 'online'), undefined)
  })

  it('an unreadable status at the door is 409 and nothing runs (online)', async () => {
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [{ stdout: '', stderr: 'cannot open pool: I/O error', exitCode: 1 }] })
    server = h.server

    const res = await post(DEGRADED_POOL, REMOVED_LEAF)
    assert.equal(res.statusCode, 409, res.body)
    assert.match(res.json().error.message, /refusing to online a device it cannot identify/)
    assert.equal(verbCalls(h.calls, 'online'), undefined)
  })

  it('the job re-read refuses when the leg came back ONLINE while the job waited', async () => {
    const before = ok(JSON.stringify(capturedDoc('zpool-status-degraded-removed.json')))
    const back = removedAndBack().after
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [before, back] })
    server = h.server

    const res = await post(DEGRADED_POOL, REMOVED_LEAF)
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.code, 'CONFLICT')
    assert.equal(job.error!.message, `'${REMOVED_LEAF}' is already online in pool '${DEGRADED_POOL}'.`)
    assert.equal(verbCalls(h.calls, 'online'), undefined, 'the route accepted; the job door refused before acting')
  })

  it('a non-zero exit fails with ZFS\'s stderr and the way out', async () => {
    const { before } = removedAndBack()
    const h = makeServer({
      poolNames: [DEGRADED_POOL],
      statuses: [before, before],
      command: { stdout: '', stderr: `couldn't find device '${REMOVED_LEAF}' in pool '${DEGRADED_POOL}'`, exitCode: 1 },
    })
    server = h.server

    const job = await waitForJob(server, ((await post(DEGRADED_POOL, REMOVED_LEAF)).json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.message, onlineFailedMessage(DEGRADED_POOL, REMOVED_LEAF, `couldn't find device '${REMOVED_LEAF}' in pool '${DEGRADED_POOL}'`))
    assert.match(job.error!.message, /then use Online again; use Replace if the disk is gone\.$/)
  })

  it('a command that exits 0 but leaves the leaf OFFLINE fails from the read-back', async () => {
    const { before } = removedAndBack()
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [before, before, before] })
    server = h.server

    const job = await waitForJob(server, ((await post(DEGRADED_POOL, REMOVED_LEAF)).json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.message, onlineStillNotMessage(DEGRADED_POOL, REMOVED_LEAF, 'REMOVED'))
    assert.deepEqual(verbCalls(h.calls, 'online'), ['online', '--', DEGRADED_POOL, REMOVED_LEAF_PATH], 'the command did run; the read-back is the verdict')
  })

  it('a failed read-back after the command fails, never a false success', async () => {
    const { before } = removedAndBack()
    const h = makeServer({
      poolNames: [DEGRADED_POOL],
      statuses: [before, before, { stdout: '', stderr: 'cannot open pool: I/O error', exitCode: 1 }],
    })
    server = h.server

    const job = await waitForJob(server, ((await post(DEGRADED_POOL, REMOVED_LEAF)).json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.message, onlineReadBackMessage(DEGRADED_POOL, 'cannot open pool: I/O error'))
  })

  it('works on a PVE-managed pool — Online carries no topology gate', async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-online-pve-'))
    const cfg = join(dir, 'storage.cfg')
    await writeFile(cfg, `zfspool: local-zfs\n\tpool ${DEGRADED_POOL}\n\tcontent images,rootdir\n`)
    process.env.ANAS_STORAGE_CFG = cfg
    const { before, after } = removedAndBack()
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [before, before, after] })
    server = h.server

    const res = await post(DEGRADED_POOL, REMOVED_LEAF)
    assert.equal(res.statusCode, 202, res.body)
    const job = await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })

  it('400s on a body without a vdev', async () => {
    const { before } = removedAndBack()
    const h = makeServer({ poolNames: [DEGRADED_POOL], statuses: [before] })
    server = h.server

    const res = await server.inject({ method: 'POST', url: `/v1/pools/${DEGRADED_POOL}/vdevs/online`, headers: JSON_HEADERS, payload: '{}' })
    assert.equal(res.statusCode, 400)
    assert.equal(res.json().error.code, 'VALIDATION_ERROR')
  })
})

describe('cr5.zv — Online\'s refusal table by leaf state', () => {
  const ALL: VdevState[] = ['ONLINE', 'DEGRADED', 'FAULTED', 'OFFLINE', 'REMOVED', 'UNAVAIL', 'AVAIL', 'INUSE']
  it('refuses only ONLINE (409), FAULTED (409) and a spare AVAIL/INUSE (400); the rest pass', () => {
    const expected: Record<VdevState, number | null> = {
      ONLINE: 409,
      DEGRADED: null,
      FAULTED: 409,
      OFFLINE: null,
      REMOVED: null,
      UNAVAIL: null,
      AVAIL: 400,
      INUSE: 400,
    }
    for (const state of ALL) {
      const refusal = onlineLeafRefusal('tank', 'sdb', state)
      assert.equal(refusal?.status ?? null, expected[state], state)
      if (refusal)
        assert.equal(refusal.message.startsWith(`'sdb'`) || refusal.message.startsWith('ZFS has faulted'), true, `${state}: ${refusal.message}`)
    }
  })
})

describe('cr5.zv — the resilver fact is the scan record, not a guess', () => {
  const scan = (function_: 'RESILVER' | 'SCRUB', state: 'SCANNING' | 'FINISHED', finishedAt: string | null) => ({
    function: function_,
    state,
    startedAt: '2026-12-12T17:00:00.000Z',
    finishedAt,
    totalBytes: 0,
    examinedBytes: 0,
    processedBytes: 0,
    errors: 0,
    percentComplete: 0,
  }) as Parameters<typeof resilverAfterOnline>[0]

  it('a RESILVER scanning or finished after the job started counts; an older one, a scrub or none does not', () => {
    const started = Date.parse('2026-12-12T17:00:00.000Z')
    assert.equal(resilverAfterOnline(scan('RESILVER', 'SCANNING', null), started), true)
    assert.equal(resilverAfterOnline(scan('RESILVER', 'FINISHED', '2026-12-12T17:00:05.000Z'), started), true)
    assert.equal(resilverAfterOnline(scan('RESILVER', 'FINISHED', '2026-12-12T16:00:00.000Z'), started), false)
    assert.equal(resilverAfterOnline(scan('SCRUB', 'SCANNING', null), started), false)
    assert.equal(resilverAfterOnline(null, started), false)
  })
})
