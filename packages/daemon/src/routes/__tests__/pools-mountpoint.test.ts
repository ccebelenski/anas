import type { Job, JobAccepted } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import type { ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { mockFixtures } from '../../fixtures/loader.js'
import { createServer } from '../../server.js'
import { serveBlankInventoryDisks } from './inventory-stub.js'
import { settleJobs } from './settle-jobs.js'

// cr.12: the composer refuses disk ids the inventory does not know, so the
// invented d1/d2 these create pins use are served as blank, available disks.
const DISK_IDS = ['d1', 'd2']

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}
const JSON_HEADERS = { ...IDENTITY_HEADERS, 'content-type': 'application/json' }

/** Poll a job until it reaches a terminal state. */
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

/** Record every command/args pair the mock executor issues. */
function spyExecutor(server: ReturnType<typeof createServer>): Array<{ command: string, args: string[] }> {
  const mock = (server as unknown as { executor: MockExecutor }).executor
  const calls: Array<{ command: string, args: string[] }> = []
  const orig = mock.exec.bind(mock)
  mock.exec = async (command: string, args: string[]): Promise<ExecResult> => {
    calls.push({ command, args })
    return orig(command, args)
  }
  return calls
}

/**
 * The live mount at `/mnt/anas-ahr/ahr0`: the AHR capture
 * (`ahr/findmnt-ahr0.json`) served as `findmnt --json` — the one table the
 * collision gate reads since cr.60 (it read `--json --real` before, which
 * the mock answered with that same capture).
 */
function serveLiveAhr0(server: ReturnType<typeof createServer>): void {
  const mock = (server as unknown as { executor: MockExecutor }).executor
  mock.prependFixture({ command: '/usr/bin/findmnt', args: ['--json'], result: mockFixtures.ahrFindmnt() })
}

function createCall(calls: Array<{ command: string, args: string[] }>): string[] | undefined {
  return calls.find(c => c.command === '/usr/sbin/zpool' && c.args[0] === 'create')?.args
}

// --- Create-time mountpoint override (story 3.27) --------------------------
describe('create pool: mountpoint override (3.27)', () => {
  let server: ReturnType<typeof createServer> | undefined

  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  it('passes -m <mountpoint> to zpool create when overridden', async () => {
    server = createServer({ mock: true, logger: false })
    serveBlankInventoryDisks(server, DISK_IDS)
    const calls = spyExecutor(server)
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools',
      headers: JSON_HEADERS,
      payload: JSON.stringify({
        name: 'newpool',
        dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }],
        mountpoint: '/srv/tank',
      }),
    })
    assert.equal(res.statusCode, 202)
    await waitForJob(server, (res.json() as JobAccepted).job.id)
    assert.deepEqual(createCall(calls), [
      'create',
      // Story 3.31a: autoexpand=on default precedes the mountpoint flag.
      '-o',
      'autoexpand=on',
      '-m',
      '/srv/tank',
      '--',
      'newpool',
      'mirror',
      '/dev/disk/by-id/d1',
      '/dev/disk/by-id/d2',
    ])
  })

  it('omits -m entirely when no mountpoint is given (ZFS default /<pool>)', async () => {
    server = createServer({ mock: true, logger: false })
    serveBlankInventoryDisks(server, DISK_IDS)
    const calls = spyExecutor(server)
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ name: 'newpool', dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }] }),
    })
    assert.equal(res.statusCode, 202)
    await waitForJob(server, (res.json() as JobAccepted).job.id)
    const args = createCall(calls)!
    assert.ok(!args.includes('-m'), 'no -m flag')
  })

  it('rejects a /mnt/pve mountpoint with the ONE shared 409 — never creates (cr.52r)', async () => {
    server = createServer({ mock: true, logger: false })
    const calls = spyExecutor(server)
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ name: 'newpool', dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }], mountpoint: '/mnt/pve/foo' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(res.json().error.reason, 'system-mount-target')
    assert.match(res.json().error.message, /PVE territory/)
    assert.equal(createCall(calls), undefined)
  })

  it('rejects a relative / legacy / none mountpoint at the schema boundary (400)', async () => {
    const s = createServer({ mock: true, logger: false })
    server = s
    for (const mountpoint of ['not/absolute', 'legacy', 'none']) {
      const res = await s.inject({
        method: 'POST',
        url: '/v1/pools',
        headers: JSON_HEADERS,
        payload: JSON.stringify({ name: 'newpool', dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }], mountpoint }),
      })
      assert.equal(res.statusCode, 400, mountpoint)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR', mountpoint)
    }
  })

  it('rejects a mountpoint already serving a live mount with 409', async () => {
    server = createServer({ mock: true, logger: false })
    serveLiveAhr0(server)
    const calls = spyExecutor(server)
    // The AHR findmnt fixture mounts /mnt/anas-ahr/ahr0 — a live-mount collision.
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ name: 'newpool', dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }], mountpoint: '/mnt/anas-ahr/ahr0' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(createCall(calls), undefined)
  })

  // cr.36r: the mountpoint is canonicalised once at the door (the lock key's
  // own normaliser), so every check below it sees one spelling.
  it('rejects the `/mnt//pve` spelling of the reserved namespace with the ONE shared 409 — never creates (cr.52r)', async () => {
    server = createServer({ mock: true, logger: false })
    // Composable disks: the ONLY thing that may refuse this request is the
    // reserved check (without the inventory stub the disk gate 400s for a
    // different reason and masks it).
    serveBlankInventoryDisks(server, DISK_IDS)
    const calls = spyExecutor(server)
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ name: 'newpool', dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }], mountpoint: '/mnt//pve' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(res.json().error.reason, 'system-mount-target')
    assert.match(res.json().error.message, /PVE territory/)
    assert.equal(createCall(calls), undefined)
  })

  it('`-m` carries the canonical spelling — `/srv//tank/` reaches zpool create as `/srv/tank`', async () => {
    server = createServer({ mock: true, logger: false })
    serveBlankInventoryDisks(server, DISK_IDS)
    const calls = spyExecutor(server)
    const res = await server.inject({
      method: 'POST',
      url: '/v1/pools',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ name: 'newpool', dataVdevs: [{ type: 'mirror', disks: ['d1', 'd2'] }], mountpoint: '/srv//tank/' }),
    })
    assert.equal(res.statusCode, 202)
    await waitForJob(server, (res.json() as JobAccepted).job.id)
    const args = createCall(calls)!
    const mIdx = args.indexOf('-m')
    assert.ok(mIdx >= 0, '-m passed')
    assert.equal(args[mIdx + 1], '/srv/tank')
  })
})

// --- Change mountpoint (PUT /v1/pools/:name/mountpoint) --------------------
describe('change pool mountpoint: PUT /v1/pools/:name/mountpoint (3.27)', () => {
  let server: ReturnType<typeof createServer> | undefined

  afterEach(async () => {
    await server?.close()
    server = undefined
  })

  it('401 without identity headers', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ mountpoint: '/srv/newhome' }),
    })
    assert.equal(res.statusCode, 401)
  })

  it('404 for an unknown pool', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/nosuch/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint: '/srv/newhome' }),
    })
    assert.equal(res.statusCode, 404)
    assert.equal(res.json().error.code, 'NOT_FOUND')
  })

  it('the ONE shared 409 for a reserved /mnt/pve mountpoint (cr.52r)', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint: '/mnt/pve/x' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(res.json().error.reason, 'system-mount-target')
    assert.match(res.json().error.message, /PVE territory/)
  })

  // cr.36r: the mountpoint is canonicalised once at the door (the lock key's
  // own normaliser), so every check below it sees one spelling.
  it('the `/mnt//pve` spelling of the reserved namespace answers the ONE shared 409', async () => {
    server = createServer({ mock: true, logger: false })
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint: '/mnt//pve' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.equal(res.json().error.reason, 'system-mount-target')
    assert.match(res.json().error.message, /PVE territory/)
  })

  it('`/mnt/anas-ahr//ahr0` meets the live mount at `/mnt/anas-ahr/ahr0` — 409, never a zfs set', async () => {
    server = createServer({ mock: true, logger: false })
    serveLiveAhr0(server)
    const calls = spyExecutor(server)
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint: '/mnt/anas-ahr//ahr0' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFLICT')
    assert.ok(!calls.some(c => c.command === '/usr/sbin/zfs' && c.args[0] === 'set'), 'never runs zfs set')
  })

  it('the `zfs set` argv carries the canonical spelling — `/srv//newhome/` moves the pool to `/srv/newhome`', async () => {
    server = createServer({ mock: true, logger: false })
    const calls = spyExecutor(server)
    const first = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint: '/srv//newhome/' }),
    })
    assert.equal(first.statusCode, 409)
    assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED')
    const second = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: { ...JSON_HEADERS, 'x-anas-confirm': first.headers['x-anas-confirm-code'] as string },
      payload: JSON.stringify({ mountpoint: '/srv//newhome/' }),
    })
    assert.equal(second.statusCode, 202)
    const job = await waitForJob(server, (second.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed')
    const setCall = calls.find(c => c.command === '/usr/sbin/zfs' && c.args[0] === 'set')
    assert.deepEqual(setCall?.args, ['set', '--', 'mountpoint=/srv/newhome', 'testpool'])
  })

  it('400 when the target equals the pool current mountpoint', async () => {
    server = createServer({ mock: true, logger: false })
    // The mock reports testpool mounted at /testpool.
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint: '/testpool' }),
    })
    assert.equal(res.statusCode, 400)
    assert.equal(res.json().error.code, 'VALIDATION_ERROR')
  })

  it('409 when the target collides with a live mount', async () => {
    server = createServer({ mock: true, logger: false })
    serveLiveAhr0(server)
    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint: '/mnt/anas-ahr/ahr0' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'CONFLICT')
  })

  it('409 confirm (with child-inherit + explicit-child warnings), then 202 → zfs set mountpoint', async () => {
    server = createServer({ mock: true, logger: false })
    // A child dataset with its OWN explicit mountpoint (source local) — the
    // confirm text must state it stays put while inheriting children move.
    const mock = (server as unknown as { executor: MockExecutor }).executor
    mock.addFixture({
      command: '/usr/sbin/zfs',
      args: ['get', '-Hp', '-r', '-o', 'name,value,source', 'mountpoint', '--', 'testpool'],
      result: { stdout: 'testpool\t/testpool\tdefault\ntestpool/media\t/mnt/media\tlocal\n', stderr: '', exitCode: 0 },
    })
    const calls = spyExecutor(server)

    const first = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint: '/srv/newhome' }),
    })
    assert.equal(first.statusCode, 409)
    assert.equal(first.json().error.code, 'CONFIRMATION_REQUIRED')
    const code = first.headers['x-anas-confirm-code'] as string
    assert.ok(code, 'a confirm code is issued')
    const warnings: string[] = first.json().error.warnings
    // Inheriting children move with the pool root.
    assert.ok(warnings.some(w => /inherit/i.test(w) && /move with the pool root/i.test(w)), 'inherit-move warning present')
    // A child with its own explicit mountpoint stays put.
    assert.ok(warnings.some(w => /explicit mountpoint/i.test(w) && /stay where they are/i.test(w) && w.includes('testpool/media')), 'explicit-child stays-put warning present')
    // Nothing executed at the 409 stage.
    assert.ok(!calls.some(c => c.command === '/usr/sbin/zfs' && c.args[0] === 'set'), 'no zfs set before confirm')

    const second = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: { ...JSON_HEADERS, 'x-anas-confirm': code },
      payload: JSON.stringify({ mountpoint: '/srv/newhome' }),
    })
    assert.equal(second.statusCode, 202)
    const job = await waitForJob(server, (second.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed')
    assert.equal(job.operation, 'zpool.mountpoint')
    // The mechanic is ZFS-native — a single `zfs set mountpoint=<path> <pool>`.
    const setCall = calls.find(c => c.command === '/usr/sbin/zfs' && c.args[0] === 'set')
    assert.deepEqual(setCall?.args, ['set', '--', 'mountpoint=/srv/newhome', 'testpool'])
  })
})

// --- PVE-managed hands-off (story 3.25 scope guard) ------------------------
describe('change pool mountpoint: PVE-managed pools are hands-off (3.27 / 3.25)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string | undefined

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    delete process.env.ANAS_STORAGE_CFG
    if (dir)
      await rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('409 PVE_MANAGED for a pool PVE manages (storage.cfg zfspool entry names it)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-pools-3-27-'))
    const cfg = join(dir, 'storage.cfg')
    await writeFile(cfg, 'zfspool: local-zfs\n\tpool testpool\n\tcontent images,rootdir\n')
    process.env.ANAS_STORAGE_CFG = cfg
    server = createServer({ mock: true, logger: false })
    const calls = spyExecutor(server)

    const res = await server.inject({
      method: 'PUT',
      url: '/v1/pools/testpool/mountpoint',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ mountpoint: '/srv/newhome' }),
    })
    // cr.36: one fact, one answer — the PVE refusal every pool verb gives (a
    // 400 VALIDATION_ERROR on this route before; export/destroy's 409 since cr.32).
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.equal(res.json().error.reason, 'pve-managed')
    assert.equal(res.headers['x-anas-confirm-code'], undefined, 'no confirm bypass')
    assert.match(res.json().error.message, /PVE/)
    assert.ok(!calls.some(c => c.command === '/usr/sbin/zfs' && c.args[0] === 'set'), 'never runs zfs set')
  })
})
