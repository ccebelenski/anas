import type { MockExecutor } from '../../executor/mock.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { createServer } from '../../server.js'

/**
 * ahr.ro step 3: the two lists CARRY the fact (additive `ahrConfUnreadable`
 * on the GET /v1/ahr and GET /v1/mounts responses) — the rows the read could
 * produce are unchanged, no per-row field; an absent conf adds no field.
 */

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

describe('ahr.ro — GET /ahr and GET /mounts carry ahrConfUnreadable', () => {
  let dir: string
  let conf: string
  let server: ReturnType<typeof createServer> | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ro-lists-'))
    conf = join(dir, 'mdadm.conf')
    process.env.ANAS_MDADM_CONF = conf
    process.env.ANAS_FSTAB_PATH = join(dir, 'fstab')
    process.env.ANAS_AHR_MOUNT_BASE = join(dir, 'mnt')
    await mkdir(join(dir, 'mnt'))
    await writeFile(join(dir, 'fstab'), '# empty\n')
    server = createServer({ mock: true, logger: false })
    await server.ready()
  })

  afterEach(async () => {
    await server?.close()
    server = undefined
    delete process.env.ANAS_MDADM_CONF
    delete process.env.ANAS_FSTAB_PATH
    delete process.env.ANAS_AHR_MOUNT_BASE
    await rm(dir, { recursive: true, force: true })
  })

  it('GET /ahr: directory at the conf path → 200, the pools it could read, and the field with the path and EISDIR', async () => {
    await mkdir(conf)
    const res = await server!.inject({ method: 'GET', url: '/v1/ahr', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json() as { data: { name: string }[], ahrConfUnreadable?: { path: string, reason: string } }
    assert.ok(body.data.some(p => p.name === 'ahr0'), 'the pool the read could still build is listed')
    assert.deepEqual(body.ahrConfUnreadable, { path: conf, reason: 'EISDIR' })
  })

  it('GET /ahr: absent conf → no field', async () => {
    const res = await server!.inject({ method: 'GET', url: '/v1/ahr', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json() as { ahrConfUnreadable?: unknown }
    assert.equal(body.ahrConfUnreadable, undefined)
  })

  it('GET /ahr: a THROWING topology read answers its existing 503 — the field changes nothing', async () => {
    await mkdir(conf)
    const mock = (server as unknown as { executor: MockExecutor }).executor
    mock.prependFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: { stdout: '', stderr: 'injected mdstat failure', exitCode: 1 } })
    const res = await server!.inject({ method: 'GET', url: '/v1/ahr', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 503, res.body)
    const body = res.json() as { error: { code: string }, ahrConfUnreadable?: unknown }
    assert.equal(body.error.code, 'UNAVAILABLE')
    assert.equal(body.ahrConfUnreadable, undefined, 'the 503 answer is unchanged')
  })

  it('GET /mounts: directory at the conf path → 200, the rows it could read, and the field with the path and EISDIR', async () => {
    await mkdir(conf)
    const res = await server!.inject({ method: 'GET', url: '/v1/mounts', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json() as { data: unknown[], tableUnreadable?: boolean, ahrConfUnreadable?: { path: string, reason: string } }
    assert.ok(Array.isArray(body.data), 'the rows come back')
    assert.ok(body.data.every((row: any) => row.ahrConfUnreadable === undefined), 'no per-row field')
    assert.deepEqual(body.ahrConfUnreadable, { path: conf, reason: 'EISDIR' })
  })

  it('GET /mounts: absent conf → no field', async () => {
    const res = await server!.inject({ method: 'GET', url: '/v1/mounts', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json() as { ahrConfUnreadable?: unknown }
    assert.equal(body.ahrConfUnreadable, undefined)
  })

  // own.12d e: the DETAIL carries the same fact the list does.
  it('GET /mounts/:mountpoint: directory at the conf path → the detail carries the field', async () => {
    await writeFile(join(dir, 'fstab'), '10.0.0.1:/export /mnt/x nfs defaults 0 0\n')
    await mkdir(conf)
    const res = await server!.inject({ method: 'GET', url: `/v1/mounts/${encodeURIComponent('/mnt/x')}`, headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json() as { data: { mountpoint: string, ahrConfUnreadable?: { path: string, reason: string } } }
    assert.equal(body.data.mountpoint, '/mnt/x')
    assert.deepEqual(body.data.ahrConfUnreadable, { path: conf, reason: 'EISDIR' })
  })

  it('GET /mounts/:mountpoint: absent conf → no field', async () => {
    await writeFile(join(dir, 'fstab'), '10.0.0.1:/export /mnt/x nfs defaults 0 0\n')
    const res = await server!.inject({ method: 'GET', url: `/v1/mounts/${encodeURIComponent('/mnt/x')}`, headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json() as { data: { ahrConfUnreadable?: unknown } }
    assert.equal(body.data.ahrConfUnreadable, undefined)
  })
})
