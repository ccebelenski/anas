import type { Job, JobAccepted } from '@anas/shared'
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
import { POOL_DETACH_PRESENTATION_ONLY } from '../pools.js'
import { servePoolGuardReads } from './pool-guard-reads.js'
import { settleJobs } from './settle-jobs.js'

/**
 * cr5.zv (b) — POST /v1/pools/:name/vdevs/detach, the whole way through the
 * route, the guard, the confirm, the parser and the mock executor, over the
 * CAPTURED `zpool status -jv` documents of the Detach ground-truth run (PVE
 * 9.3 / zfs-2.4.4-pve1, 2026-12-12). The status reads are scripted in call
 * order: the first POST's guard read, the resend's guard read, the job's
 * re-read, then the read-back after `zpool detach`.
 */

const ZPOOL = '/usr/sbin/zpool'
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/zfs')
const H = 'scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT'
const dev = (n: number): string => `/dev/disk/by-id/${H}${n}-part1`

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY_HEADERS, 'content-type': 'application/json' }

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', exitCode: 0 })
const captured = (file: string): ExecResult => ok(readFileSync(join(FIXTURES, file), 'utf-8'))
const UNREADABLE: ExecResult = { stdout: '', stderr: 'cannot open pool: I/O error', exitCode: 1 }

/** A captured document with one leaf's state changed: the pool moving under a confirmed request. */
function withLeafState(file: string, pool: string, leaf: string, state: string): ExecResult {
  const doc = JSON.parse(readFileSync(join(FIXTURES, file), 'utf-8'))
  const walk = (v: Record<string, any>): void => {
    for (const child of Object.values(v.vdevs ?? {}) as Record<string, any>[]) {
      if (child.name === leaf)
        child.state = state
      walk(child)
    }
  }
  walk(doc.pools[pool])
  return ok(JSON.stringify(doc))
}

function makeServer(pool: string, statuses: ExecResult[], command?: ExecResult): { server: ReturnType<typeof createServer>, calls: MockExecutor['calls'] } {
  const server = createServer({ mock: true, logger: false })
  const mock = (server as unknown as { executor: MockExecutor }).executor
  mock.clearFixtures()
  mock.addFixture({ command: ZPOOL, args: ['list', '-j'], result: ok(JSON.stringify({ pools: { [pool]: { name: pool, state: 'ONLINE', properties: {} } } })) })
  mock.addFixture({ command: ZPOOL, args: ['status', '-jv'], results: statuses })
  servePoolGuardReads(mock, pool)
  mock.addFixture({ command: ZPOOL, args: undefined, result: command ?? ok('') })
  return { server, calls: mock.calls }
}

async function waitForJob(server: ReturnType<typeof createServer>, id: string): Promise<Job> {
  for (let i = 0; i < 200; i++) {
    const { job } = (await server.inject({ method: 'GET', url: `/v1/jobs/${id}`, headers: IDENTITY_HEADERS })).json() as { job: Job }
    if (job.status === 'completed' || job.status === 'failed')
      return job
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Job ${id} did not finish`)
}

const detachCall = (calls: MockExecutor['calls']): string[] | undefined => calls.find(c => c.command === ZPOOL && c.args[0] === 'detach')?.args

describe('Detach — POST /v1/pools/:name/vdevs/detach', () => {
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

  async function post(pool: string, vdev: string, code?: string) {
    return server!.inject({
      method: 'POST',
      url: `/v1/pools/${pool}/vdevs/detach`,
      headers: { ...JSON_HEADERS, ...(code ? { 'x-anas-confirm': code } : {}) },
      payload: JSON.stringify({ vdev }),
    })
  }

  /** The 409 challenge, then the resend with its code: the job's id. */
  async function confirmed(pool: string, vdev: string): Promise<string> {
    const first = await post(pool, vdev)
    assert.equal(first.statusCode, 409, first.body)
    const res = await post(pool, vdev, first.headers['x-anas-confirm-code'] as string)
    assert.equal(res.statusCode, 202, res.body)
    return (res.json() as JobAccepted).job.id
  }

  it('the confirm says what is detached and what redundancy remains; the resend runs `zpool detach` on ZFS\'s path and proves the single disk left', async () => {
    const before = captured('zpool-status-mirror-offline-2.4.4.json')
    const h = makeServer('zt5', [before, before, before, captured('zpool-status-mirror-detached-to-disk-2.4.4.json')])
    server = h.server

    const first = await post('zt5', `${H}22`)
    assert.equal(first.statusCode, 409, first.body)
    assert.ok(first.headers['x-anas-confirm-code'])
    assert.deepEqual(first.json().error, {
      code: 'CONFIRMATION_REQUIRED',
      message: `Detaching '${H}22' takes the OFFLINE disk out of mirror-0 of pool 'zt5' for good`,
      warnings: [`Afterwards mirror-0 becomes the single disk '${H}21', with no redundancy.`],
    })
    assert.equal(detachCall(h.calls), undefined, 'nothing runs before the confirm')

    const res = await post('zt5', `${H}22`, first.headers['x-anas-confirm-code'] as string)
    assert.equal(res.statusCode, 202, res.body)
    const accepted = res.json() as JobAccepted
    assert.equal(accepted.job.operation, 'zpool.detach')
    const job = await waitForJob(server, accepted.job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(detachCall(h.calls), ['detach', '--', 'zt5', dev(22)])
    assert.deepEqual(job.result, {
      pool: 'zt5',
      vdev: `${H}22`,
      outcome: 'failed-leg',
      detached: dev(22),
      now: { name: `${H}21`, type: 'disk', state: 'ONLINE', disks: [{ device: dev(21), state: 'ONLINE' }] },
    })
  })

  it('return-spare: the spare goes back to the spare list, read back AVAIL', async () => {
    const before = captured('zpool-status-spare-inuse-online-2.4.4.json')
    const h = makeServer('zt2', [before, before, before, captured('zpool-status-spare-returned-2.4.4.json')])
    server = h.server

    const job = await waitForJob(server, await confirmed('zt2', `${H}24`))
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.deepEqual(detachCall(h.calls), ['detach', '--', 'zt2', dev(24)])
    assert.deepEqual((job.result as { spare: unknown }).spare, { device: dev(24), now: 'available' })
  })

  it('refuses a working leg with no confirm step and runs nothing', async () => {
    const h = makeServer('zt3', [captured('zpool-status-mirror3-offline-2.4.4.json')])
    server = h.server

    const res = await post('zt3', `${H}21`)
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.headers['x-anas-confirm-code'], undefined)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(res.json().error.reason, 'leg-in-service')
    assert.equal(detachCall(h.calls), undefined)
  })

  it('refuses during a resilver: 409 reason busy', async () => {
    const h = makeServer('zt4', [captured('zpool-status-resilver-attach-2.4.4.json')])
    server = h.server

    const res = await post('zt4', `${H}22`)
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.reason, 'busy')
    assert.match(res.json().error.message, /try again when it finishes\.$/)
  })

  it('a spare the pool has not put to work is a 400 pointing at Remove', async () => {
    const h = makeServer('zt2', [captured('zpool-status-spare-returned-2.4.4.json')])
    server = h.server

    const res = await post('zt2', `${H}24`)
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error.reason, 'standby-spare')
  })

  it('an unreadable status at the door is 409 unreadable and nothing runs', async () => {
    const h = makeServer('zt5', [UNREADABLE])
    server = h.server

    const res = await post('zt5', `${H}22`)
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.reason, 'unreadable')
    assert.equal(res.json().error.message, `pool zt5's status could not be read (cannot open pool: I/O error); refusing to detach a device it cannot identify`)
  })

  it('follows Replace\'s pool rule: refused on a pool PVE manages, no confirm bypass', async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-detach-pve-'))
    const cfg = join(dir, 'storage.cfg')
    await writeFile(cfg, `zfspool: local-zfs\n\tpool zt5\n\tcontent images,rootdir\n`)
    process.env.ANAS_STORAGE_CFG = cfg
    const h = makeServer('zt5', [captured('zpool-status-mirror-offline-2.4.4.json')])
    server = h.server

    const res = await post('zt5', `${H}22`)
    assert.equal(res.statusCode, 409, res.body)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.equal(res.headers['x-anas-confirm-code'], undefined)
  })

  it('a resend after the pool changed what remains is 409 CONFIRM_SCOPE_CHANGED with a fresh code', async () => {
    const before = captured('zpool-status-mirror3-offline-2.4.4.json')
    const moved = withLeafState('zpool-status-mirror3-offline-2.4.4.json', 'zt3', `${H}22`, 'OFFLINE')
    const h = makeServer('zt3', [before, moved])
    server = h.server

    const first = await post('zt3', `${H}23`)
    const res = await post('zt3', `${H}23`, first.headers['x-anas-confirm-code'] as string)
    assert.equal(res.statusCode, 409, res.body)
    assert.ok(res.headers['x-anas-confirm-code'])
    assert.equal(res.json().error.code, 'CONFIRM_SCOPE_CHANGED')
    assert.deepEqual(res.json().error.changed, ['outcome'])
    assert.equal(
      res.json().error.message,
      `what happens changed since you confirmed (was: Afterwards mirror-0 is a 2-way mirror with 2 healthy legs.; now: Afterwards mirror-0 is a 2-way mirror with one healthy leg, and no redundancy until you bring back or replace the other.) — confirm again`,
    )
    assert.equal(detachCall(h.calls), undefined)
  })

  it('the job re-read refuses a pool that changed after the confirm, and runs nothing', async () => {
    const before = captured('zpool-status-mirror3-offline-2.4.4.json')
    const moved = withLeafState('zpool-status-mirror3-offline-2.4.4.json', 'zt3', `${H}22`, 'OFFLINE')
    const h = makeServer('zt3', [before, before, moved])
    server = h.server

    const job = await waitForJob(server, await confirmed('zt3', `${H}23`))
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.code, 'STATE_CHANGED')
    assert.equal(
      job.error!.message,
      `Pool 'zt3' changed since you confirmed (was: the disk: ${dev(23)}; what happens: Afterwards mirror-0 is a 2-way mirror with 2 healthy legs.; now: the disk: ${dev(23)}; what happens: Afterwards mirror-0 is a 2-way mirror with one healthy leg, and no redundancy until you bring back or replace the other.) — nothing was done; confirm again`,
    )
    assert.equal(detachCall(h.calls), undefined)
  })

  it('the job re-read refuses when the confirmed detach became a refused one (the original came back)', async () => {
    const before = captured('zpool-status-spare-inuse-offline-2.4.4.json')
    const h = makeServer('zt2', [before, before, captured('zpool-status-spare-inuse-online-2.4.4.json')])
    server = h.server

    const job = await waitForJob(server, await confirmed('zt2', `${H}22`))
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.code, 'STATE_CHANGED')
    assert.match(job.error!.message, new RegExp(`; now: '${H}22' is ONLINE again in mirror-0 of pool 'zt2', with the spare '${H}24' beside it\\. Detach the spare`))
    assert.equal(detachCall(h.calls), undefined)
  })

  it('a `zpool detach` that exits non-zero fails with ZFS\'s words and the way out', async () => {
    const before = captured('zpool-status-mirror-offline-2.4.4.json')
    const h = makeServer('zt5', [before], { stdout: '', stderr: `cannot detach ${dev(22)}: no valid replicas`, exitCode: 255 })
    server = h.server

    const job = await waitForJob(server, await confirmed('zt5', `${H}22`))
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.message, `ZFS did not detach '${H}22' from pool 'zt5': cannot detach ${dev(22)}: no valid replicas. Check the pool's status, then use Detach again.`)
  })

  it('a read-back that cannot be read fails the job, never a false success', async () => {
    const before = captured('zpool-status-mirror-offline-2.4.4.json')
    const h = makeServer('zt5', [before, before, before, UNREADABLE])
    server = h.server

    const job = await waitForJob(server, await confirmed('zt5', `${H}22`))
    assert.equal(job.status, 'failed')
    assert.equal(job.error!.message, `ZFS accepted the detach of '${H}22' from pool 'zt5', and then the pool's status could not be read back (cannot open pool: I/O error). Check the pool's status.`)
    assert.ok(detachCall(h.calls), 'the command ran; the read-back is the verdict')
  })

  it('a read-back that still lists the leaf fails, naming it', async () => {
    const before = captured('zpool-status-mirror-offline-2.4.4.json')
    const h = makeServer('zt5', [before])
    server = h.server

    const job = await waitForJob(server, await confirmed('zt5', `${H}22`))
    assert.equal(job.status, 'failed')
    assert.match(job.error!.message, /is still part of pool 'zt5'/)
  })

  it('signs every request field: nothing is presentation-only', () => {
    assert.deepEqual(POOL_DETACH_PRESENTATION_ONLY, {})
  })
})
