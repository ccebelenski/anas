import type { StatusSummary } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { MDSTAT_CAT_ARGS } from '../../parsers/mdstat.js'
import { createServer } from '../../server.js'
import { ahrConfDashboardMessage } from '../../services/ahr-conf-unreadable.js'

/**
 * ahr.ro step 2: when mdadm.conf EXISTS but cannot be read, the dashboard
 * carries ONE critical 'ahr' warning — S-dash — whatever the rest of the
 * section could read, and it survives even a throwing topology read (the
 * readSection that reports the throw must not swallow it). An ABSENT conf
 * adds nothing.
 */

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

describe('ahr.ro — the dashboard says the mdadm.conf problem', () => {
  let dir: string
  let conf: string
  let server: ReturnType<typeof createServer> | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-ro-dash-'))
    conf = join(dir, 'mdadm.conf')
    process.env.ANAS_MDADM_CONF = conf
    process.env.ANAS_FSTAB_PATH = join(dir, 'fstab')
    process.env.ANAS_AHR_MOUNT_BASE = join(dir, 'mnt')
    await mkdir(join(dir, 'mnt'))
    await writeFile(join(dir, 'fstab'), '# empty\n')
  })

  afterEach(async () => {
    await server?.close()
    server = undefined
    delete process.env.ANAS_MDADM_CONF
    delete process.env.ANAS_FSTAB_PATH
    delete process.env.ANAS_AHR_MOUNT_BASE
    await rm(dir, { recursive: true, force: true })
  })

  async function fetchStatus(): Promise<StatusSummary> {
    const res = await server!.inject({ method: 'GET', url: '/v1/status', headers: IDENTITY_HEADERS })
    assert.equal(res.statusCode, 200, res.body)
    return (res.json() as { data: StatusSummary }).data
  }

  it('directory at the conf path → the warnings carry exactly one entry with S-dash (critical, ahr)', async () => {
    await mkdir(conf)
    server = createServer({ mock: true, logger: false })
    await server.ready()
    const summary = await fetchStatus()
    const dash = ahrConfDashboardMessage(conf, 'EISDIR')
    const hits = summary.warnings.filter(w => w.message === dash)
    assert.equal(hits.length, 1, JSON.stringify(summary.warnings))
    assert.equal(hits[0].level, 'critical')
    assert.equal(hits[0].category, 'ahr')
  })

  it('the S-dash warning survives a throwing topology read (it is not lost with the unavailable section)', async () => {
    await mkdir(conf)
    server = createServer({ mock: true, logger: false })
    // Break the md read too: the 'ahr' readSection THROWS and reports the
    // section unavailable — the conf warning must still be there.
    const mock = (server as unknown as { executor: MockExecutor }).executor
    mock.prependFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: { stdout: '', stderr: 'injected mdstat failure', exitCode: 1 } })
    await server.ready()
    const summary = await fetchStatus()
    const dash = ahrConfDashboardMessage(conf, 'EISDIR')
    const hits = summary.warnings.filter(w => w.message === dash)
    assert.equal(hits.length, 1, JSON.stringify(summary.warnings))
    assert.ok((summary.unavailable ?? []).includes('ahr'), 'the section itself reads as unavailable as ever')
  })

  it('absent conf → no S-dash warning (a node with no array has no file)', async () => {
    server = createServer({ mock: true, logger: false })
    await server.ready()
    const summary = await fetchStatus()
    const dash = ahrConfDashboardMessage(conf, 'EISDIR')
    assert.equal(summary.warnings.filter(w => w.message === dash).length, 0, JSON.stringify(summary.warnings))
    assert.equal(summary.warnings.some(w => w.category === 'ahr' && w.message.includes('mdadm.conf')), false)
  })
})
