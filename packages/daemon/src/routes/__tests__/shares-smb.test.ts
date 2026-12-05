import type { Job, JobAccepted, SmbGlobalConfig, SmbOtherConfiguration, SmbShare, SmbShareDetail } from '@anas/shared'
import type { MockExecutor } from '../../executor/mock.js'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { mockFixtures } from '../../fixtures/loader.js'
import { createServer } from '../../server.js'
import { readAhrPools } from '../../services/ahr-topology.js'
import { sharePathProbeArgs } from '../../services/share-path.js'
import { settleJobs } from './settle-jobs.js'

const IDENTITY_HEADERS = {
  'x-anas-user': 'root@pam',
  'x-anas-user-uid': '0',
  'x-anas-privileges': 'Sys.Audit,Sys.Modify',
  'x-anas-request-id': randomUUID(),
}

/** The `zfs list` argv services/source-guard.ts reads its mount facts with. */
const ZFS_MOUNT_FACT_ARGS = ['list', '-H', '-p', '-t', 'filesystem', '-o', 'name,mountpoint,canmount,mounted']

/** cr5.sp: the sentence for a path on a configured ZFS dataset that is not mounted. */
const NOT_MOUNTED_SENTENCE = '/tank/media is the mountpoint of ZFS dataset tank/media but not mounted. Clients are served what is at the path now, not this storage, and anything written through the share lands there instead. The share is right again once its storage is mounted there.'

const SAMPLE_CONF = [
  '# test smb.conf',
  '',
  '[global]',
  '\tworkgroup = WORKGROUP',
  '\tserver string = ANAS Storage',
  '\tinterfaces = lo eth0',
  '\tbind interfaces only = yes',
  '\tlog level = 1',
  '',
  '[media]',
  '\tcomment = Media library',
  '\tpath = /tank/media',
  '\tbrowseable = yes',
  '\tread only = no',
  '\tvalid users = media @smbusers',
  '',
  '[archive]',
  '\tpath = /tank/archive',
  '\tread only = yes',
  '',
].join('\n')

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

describe('SMB share routes', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string | undefined
  let confPath: string | undefined

  function startServer(conf = SAMPLE_CONF): ReturnType<typeof createServer> {
    dir = mkdtempSync(join(tmpdir(), 'anas-smb-test-'))
    confPath = join(dir, 'smb.conf')
    writeFileSync(confPath, conf, 'utf8')
    server = createServer({ mock: true, logger: false, smbConfPath: confPath })
    return server
  }

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = undefined
      confPath = undefined
    }
  })

  // --- GET list ----------------------------------------------------------
  describe('GET /v1/shares/smb', () => {
    it('lists ALL shares (Principle 11), excluding [global]', async () => {
      const s = startServer()
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: SmbShare[] }
      assert.deepEqual(data.map(d => d.name).sort(), ['archive', 'media'])
      const media = data.find(d => d.name === 'media')!
      assert.equal(media.path, '/tank/media')
      assert.equal(media.readOnly, false)
      assert.deepEqual(media.validUsers, ['media', '@smbusers'])
    })

    it('answers 503 with the owner\'s sentence when smb.conf is there and unreadable', async () => {
      const s = startServer()
      // A directory where the file was: EISDIR, an unreadable file — never zero shares.
      rmSync(confPath!)
      mkdirSync(confPath!)
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb' })
      assert.equal(res.statusCode, 503)
      const body = res.json() as { error: { code: string, message: string } }
      assert.equal(body.error.code, 'UNAVAILABLE')
      assert.equal(body.error.message, `${confPath} could not be read (EISDIR). Check the file, then try again.`)
    })

    it('reports each share\'s path check: exists, missing (stale), not answering (a hung mount) — through the executor', async () => {
      // cr.35: the check is `timeout -k 1 2 stat -f` through the executor (a
      // statSync on a dead hard NFS mount froze the daemon's event loop). The
      // answers are the captured `timeout 2 stat -f` cases (mounts/stat-f-exit-codes.txt).
      dir = mkdtempSync(join(tmpdir(), 'anas-smb-test-'))
      const livePath = join(dir, 'live')
      const missingPath = join(dir, 'gone')
      const hungPath = '/mnt/anas-nfs/media'
      confPath = join(dir, 'smb.conf')
      writeFileSync(confPath, [
        '[global]',
        '\tworkgroup = WORKGROUP',
        '',
        '[live]',
        `\tpath = ${livePath}`,
        '',
        '[stale]',
        `\tpath = ${missingPath}`,
        '',
        '[hung]',
        `\tpath = ${hungPath}`,
        '',
      ].join('\n'), 'utf8')
      server = createServer({ mock: true, logger: false, smbConfPath: confPath })
      const mock = (server as unknown as { executor: MockExecutor }).executor
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs(livePath), result: mockFixtures.statF('ext4 root (healthy local)') })
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs(missingPath), result: mockFixtures.statF('nonexistent path') })
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs(hungPath), result: mockFixtures.statF('nfs-server STOPPED; hard mount -> stat hangs -> timeout kills it') })
      const res = await server.inject({ method: 'GET', url: '/v1/shares/smb' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: SmbShare[] }
      const live = data.find(d => d.name === 'live')!
      const stale = data.find(d => d.name === 'stale')!
      const hung = data.find(d => d.name === 'hung')!
      assert.deepEqual([live.pathState, live.pathExists], ['exists', true])
      assert.deepEqual([stale.pathState, stale.pathExists], ['missing', false])
      // Not answering is neither "exists" nor "missing": pathExists stays unset.
      assert.deepEqual([hung.pathState, hung.pathExists], ['not-answering', undefined])
      // Every check went through the executor, under C locale. (The live
      // path's answer also sends the mount-facts read for a bounded realpath
      // — cr5.sp — so this counts the stat probes alone.)
      const probes = mock.calls.filter(c => c.command === '/usr/bin/timeout' && c.args.includes('/usr/bin/stat'))
      assert.deepEqual(probes.map(c => c.args.at(-1)).sort(), [hungPath, livePath, missingPath].sort())
    })

    it('a share on a ZFS dataset that is not mounted is not-mounted, with the sentence (cr5.sp)', async () => {
      // The path answers the stat, but it sits on a configured dataset the
      // system does not have mounted: the directory below it is what clients
      // are served. The mount facts decide it (services/source-guard.ts).
      const s = startServer(['[global]', '\tworkgroup = WORKGROUP', '', '[media]', '\tpath = /tank/media', ''].join('\n'))
      const mock = (s as unknown as { executor: MockExecutor }).executor
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs('/tank/media'), result: mockFixtures.statF('ext4 root (healthy local)') })
      mock.addFixture({ command: '/usr/sbin/zfs', args: ZFS_MOUNT_FACT_ARGS, result: { stdout: 'tank\t/tank\ton\tyes\ntank/media\t/tank/media\ton\tno\n', stderr: '', exitCode: 0 } })
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb' })
      assert.equal(res.statusCode, 200)
      const media = (res.json() as { data: SmbShare[] }).data.find(d => d.name === 'media')!
      assert.equal(media.pathState, 'not-mounted')
      assert.equal(media.pathExists, undefined, 'the directory is there: not a missing path')
      assert.equal(media.pathDetail, NOT_MOUNTED_SENTENCE)
    })

    it('reports an smb.conf that loads nothing else as one file, no entries (own.5)', async () => {
      const s = startServer()
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb' })
      assert.equal(res.statusCode, 200)
      const { otherConfiguration } = res.json() as { otherConfiguration: SmbOtherConfiguration }
      assert.deepEqual(otherConfiguration, { file: confPath, entries: [] })
    })

    it('reports each include in [global] and in a share, with its line (own.5)', async () => {
      const s = startServer([
        '[global]',
        '\tworkgroup = WORKGROUP',
        '\tinclude = /srv/extra.conf',
        '',
        '[media]',
        '\tpath = /tank/media',
        '\tinclude = /srv/media.conf',
        '',
      ].join('\n'))
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb' })
      assert.equal(res.statusCode, 200)
      const { otherConfiguration } = res.json() as { otherConfiguration: SmbOtherConfiguration }
      assert.equal(otherConfiguration.file, confPath)
      assert.deepEqual(otherConfiguration.entries, [
        { kind: 'include', value: '/srv/extra.conf', line: 3 },
        { kind: 'include', value: '/srv/media.conf', line: 7 },
      ])
    })

    it('leaves the share list itself unchanged when the file loads more (own.5)', async () => {
      const plain = startServer()
      const plainRes = await plain.inject({ method: 'GET', url: '/v1/shares/smb' })
      const plainData = (plainRes.json() as { data: SmbShare[] }).data
      await plain.close()
      server = undefined
      rmSync(dir!, { recursive: true, force: true })
      dir = undefined
      confPath = undefined

      const withIncludes = SAMPLE_CONF.replace('\tlog level = 1\n', '\tlog level = 1\n\tinclude = /srv/extra.conf\n')
      const s = startServer(withIncludes)
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb' })
      const body = res.json() as { data: SmbShare[], otherConfiguration: SmbOtherConfiguration }
      assert.deepEqual(body.data, plainData)
      assert.deepEqual(body.otherConfiguration.entries, [{ kind: 'include', value: '/srv/extra.conf', line: 9 }])
    })

    it('returns an empty list when smb.conf is missing', async () => {
      dir = mkdtempSync(join(tmpdir(), 'anas-smb-test-'))
      confPath = join(dir, 'does-not-exist.conf')
      server = createServer({ mock: true, logger: false, smbConfPath: confPath })
      const res = await server.inject({ method: 'GET', url: '/v1/shares/smb' })
      assert.equal(res.statusCode, 200)
      assert.deepEqual((res.json() as { data: SmbShare[] }).data, [])
    })
  })

  // --- GET global --------------------------------------------------------
  describe('GET /v1/shares/smb/global', () => {
    it('returns the parsed [global] config', async () => {
      const s = startServer()
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb/global' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: SmbGlobalConfig }
      assert.equal(data.workgroup, 'WORKGROUP')
      assert.equal(data.serverString, 'ANAS Storage')
      assert.deepEqual(data.interfaces, ['lo', 'eth0'])
      assert.equal(data.bindInterfacesOnly, true)
    })
  })

  // --- PUT global --------------------------------------------------------
  describe('PUT /v1/shares/smb/global', () => {
    it('202 and surgically updates only the changed key', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/global',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ workgroup: 'ANASDOM' }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')
      const written = readFileSync(confPath!, 'utf8')
      assert.ok(written.includes('\tworkgroup = ANASDOM'))
      // Only that value changed; the unknown directive and shares survive.
      assert.ok(written.includes('\tlog level = 1'))
      assert.ok(written.includes('[media]'))
      assert.equal(written.split('\n').length, SAMPLE_CONF.split('\n').length)
    })

    it('rejects without identity headers', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/global',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ workgroup: 'X' }),
      })
      assert.equal(res.statusCode, 401)
    })

    it('409 CONFIRMATION_REQUIRED when the interface binding changes with live connections', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/global',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        // current interfaces = "lo eth0"; this drops eth0 → a real binding change.
        payload: JSON.stringify({ interfaces: ['lo'] }),
      })
      assert.equal(res.statusCode, 409)
      assert.equal((res.json() as { error: { code: string } }).error.code, 'CONFIRMATION_REQUIRED')
      assert.ok(res.headers['x-anas-confirm-code'])
      const warnings = (res.json() as { error: { warnings: string[] } }).error.warnings
      assert.ok(warnings.some(w => w.includes('active SMB connection')))
      // The file was NOT touched — the change is still pending confirmation.
      assert.ok(readFileSync(confPath!, 'utf8').includes('\tinterfaces = lo eth0'))
    })

    it('applies the interface change once confirmed', async () => {
      const s = startServer()
      const first = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/global',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ interfaces: ['lo'] }),
      })
      assert.equal(first.statusCode, 409)
      const code = first.headers['x-anas-confirm-code'] as string
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/global',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json', 'x-anas-confirm': code },
        payload: JSON.stringify({ interfaces: ['lo'] }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')
      assert.ok(readFileSync(confPath!, 'utf8').includes('\tinterfaces = lo'))
    })

    // The SMB Settings dialog always sends all four fields. On a stock config
    // that names neither, blanks must NOT become empty directives (issue #42).
    it('a blank workgroup / server string writes no empty directives', async () => {
      const stock = [
        '[global]',
        '\tlog level = 1',
        '',
        '[media]',
        '\tpath = /tank/media',
        '',
      ].join('\n')
      const s = startServer(stock)
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/global',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({
          workgroup: '',
          serverString: '',
          interfaces: [],
          bindInterfacesOnly: false,
        }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')
      const written = readFileSync(confPath!, 'utf8')
      assert.ok(!written.includes('workgroup'), 'no empty workgroup directive')
      assert.ok(!written.includes('server string'), 'no empty server string directive')
      assert.equal(written, stock, 'an untouched settings save changes nothing')
    })

    it('clears an existing workgroup rather than blanking it', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/global',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ workgroup: '' }),
      })
      assert.equal(res.statusCode, 202)
      await waitForJob(s, (res.json() as JobAccepted).job.id)
      const written = readFileSync(confPath!, 'utf8')
      assert.ok(!written.includes('workgroup'), 'the directive is gone, not left empty')
      assert.ok(written.includes('\tserver string = ANAS Storage'), 'siblings untouched')
    })

    it('does NOT gate a reorder-only interfaces change (functionally a no-op)', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/global',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        // same set as current ("lo eth0"), just reordered → not a binding change.
        payload: JSON.stringify({ interfaces: ['eth0', 'lo'] }),
      })
      assert.equal(res.statusCode, 202)
    })
  })

  // --- GET detail --------------------------------------------------------
  describe('GET /v1/shares/smb/:name', () => {
    it('returns the share plus live connections from smbstatus', async () => {
      const s = startServer()
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: SmbShareDetail }
      assert.equal(data.name, 'media')
      assert.deepEqual(data.connections, [{ user: 'media', machine: '10.0.0.50' }])
      // The dev mock answers every `timeout … stat -f` with a healthy stat.
      assert.equal(data.pathExists, true)
      assert.equal(data.pathState, 'exists')
    })

    it('the detail carries the not-mounted state and its sentence (cr5.sp)', async () => {
      const s = startServer(['[global]', '\tworkgroup = WORKGROUP', '', '[media]', '\tpath = /tank/media', ''].join('\n'))
      const mock = (s as unknown as { executor: MockExecutor }).executor
      mock.prependFixture({ command: '/usr/bin/timeout', args: sharePathProbeArgs('/tank/media'), result: mockFixtures.statF('ext4 root (healthy local)') })
      mock.addFixture({ command: '/usr/sbin/zfs', args: ZFS_MOUNT_FACT_ARGS, result: { stdout: 'tank\t/tank\ton\tyes\ntank/media\t/tank/media\ton\tno\n', stderr: '', exitCode: 0 } })
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
      assert.equal(res.statusCode, 200)
      const { data } = res.json() as { data: SmbShareDetail }
      assert.equal(data.pathState, 'not-mounted')
      assert.equal(data.pathExists, undefined)
      assert.equal(data.pathDetail, NOT_MOUNTED_SENTENCE)
    })

    it('returns [] connections for a share with none', async () => {
      const s = startServer()
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb/archive' })
      assert.equal(res.statusCode, 200)
      assert.deepEqual((res.json() as { data: SmbShareDetail }).data.connections, [])
    })

    it('404 for an unknown share', async () => {
      const s = startServer()
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb/nope' })
      assert.equal(res.statusCode, 404)
      assert.equal(res.json().error.code, 'NOT_FOUND')
    })
  })

  // --- own.5 c: a section without a path is unmanaged, not absent ---------
  describe('a pathless section answers its doors (own.5 c)', () => {
    // The defect input: Debian's default smb.conf holds `[homes]` and
    // `[printers]` — sections Samba serves that ANAS must not manage.
    const pathlessConf = (name: string): string => [
      '[global]',
      '\tworkgroup = W',
      '',
      `[${name}]`,
      '\tprintable = yes',
      '',
    ].join('\n')
    const noPath = (name: string): string =>
      `smb.conf has a section '[${name}]' without a path; ANAS does not manage it. Edit the file to change it.`
    const nameTaken = (name: string): string =>
      `smb.conf already has a section '[${name}]'. It has no path, so ANAS does not list it; choose another name.`

    const json = (payload: unknown): { headers: Record<string, string>, payload: string } => ({
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    })

    // The create door is proven under `scanner`, not the brief's `printers`:
    // `printers`/`homes`/`global` are reserved names and a POST of one is
    // refused by the request schema (400) before any gate reads the file.
    it('POST names the section as taken, in its own sentence', async () => {
      const s = startServer(pathlessConf('scanner'))
      const res = await s.inject({ method: 'POST', url: '/v1/shares/smb', ...json({ name: 'scanner', path: '/tank/scanner' }) })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
      assert.equal(res.json().error.message, nameTaken('scanner'))
    })

    it('GET detail answers unmanaged, not not-found', async () => {
      const s = startServer(pathlessConf('printers'))
      const res = await s.inject({ method: 'GET', url: '/v1/shares/smb/printers' })
      assert.equal(res.statusCode, 404)
      assert.equal(res.json().error.code, 'NOT_FOUND')
      assert.equal(res.json().error.message, noPath('printers'))
    })

    it('GET and PUT access answer unmanaged too', async () => {
      const s = startServer(pathlessConf('printers'))
      const get = await s.inject({ method: 'GET', url: '/v1/shares/smb/printers/access' })
      assert.equal(get.statusCode, 404)
      assert.equal(get.json().error.message, noPath('printers'))
      const put = await s.inject({ method: 'PUT', url: '/v1/shares/smb/printers/access', ...json({}) })
      assert.equal(put.statusCode, 404)
      assert.equal(put.json().error.message, noPath('printers'))
    })

    it('PUT update and DELETE answer unmanaged', async () => {
      const s = startServer(pathlessConf('printers'))
      const put = await s.inject({ method: 'PUT', url: '/v1/shares/smb/printers', ...json({ readOnly: true }) })
      assert.equal(put.statusCode, 404, 'an edit must not write into a section ANAS does not manage')
      assert.equal(put.json().error.code, 'NOT_FOUND')
      assert.equal(put.json().error.message, noPath('printers'))
      const del = await s.inject({ method: 'DELETE', url: '/v1/shares/smb/printers', headers: IDENTITY_HEADERS })
      assert.equal(del.statusCode, 404)
      assert.equal(del.json().error.message, noPath('printers'))
    })

    it('a managed share and an absent name keep their sentences', async () => {
      const s = startServer()
      assert.equal((await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })).statusCode, 200)
      for (const method of ['GET', 'PUT', 'DELETE'] as const) {
        const res = await s.inject({
          method,
          url: '/v1/shares/smb/nope',
          ...(method === 'PUT' ? json({ readOnly: true }) : { headers: IDENTITY_HEADERS }),
        })
        assert.equal(res.statusCode, 404, `${method} /v1/shares/smb/nope`)
        assert.equal(res.json().error.message, `SMB share 'nope' not found`, `${method} /v1/shares/smb/nope`)
      }
      const dup = await s.inject({ method: 'POST', url: '/v1/shares/smb', ...json({ name: 'media', path: '/tank/media2' }) })
      assert.equal(dup.statusCode, 409)
      assert.equal(dup.json().error.message, `SMB share 'media' already exists`)
      // The reserved-name 400 still answers a POST of a name the schema
      // refuses, whatever the file holds (audit #23, unchanged).
      const reserved = await s.inject({ method: 'POST', url: '/v1/shares/smb', ...json({ name: 'printers', path: '/tank/printers' }) })
      assert.equal(reserved.statusCode, 400)
      assert.match(reserved.json().error.message, /reserved Samba section name/)
    })
  })

  // --- POST create -------------------------------------------------------
  describe('POST /v1/shares/smb', () => {
    it('202, appends the stanza, and leaves prior content byte-identical', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'POST',
        url: '/v1/shares/smb',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ name: 'photos', path: '/tank/photos', comment: 'Photos' }),
      })
      assert.equal(res.statusCode, 202)
      const body = res.json() as JobAccepted
      assert.equal(body.job.operation, 'smb.share.add')
      const job = await waitForJob(s, body.job.id)
      assert.equal(job.status, 'completed')
      const written = readFileSync(confPath!, 'utf8')
      assert.ok(written.startsWith(SAMPLE_CONF), 'existing content preserved verbatim')
      assert.ok(written.includes('[photos]'))
      assert.ok(written.includes('\tpath = /tank/photos'))
    })

    it('409 when the share already exists', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'POST',
        url: '/v1/shares/smb',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ name: 'media', path: '/tank/media' }),
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFLICT')
    })

    it('400 on an invalid share name', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'POST',
        url: '/v1/shares/smb',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ name: 'bad/name', path: '/tank/x' }),
      })
      assert.equal(res.statusCode, 400)
    })
  })

  // --- PUT update --------------------------------------------------------
  describe('PUT /v1/shares/smb/:name', () => {
    it('202 and changes only the targeted key', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ readOnly: true }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')
      const written = readFileSync(confPath!, 'utf8')
      assert.ok(written.includes('\tread only = yes'))
      // media's other keys and the archive share are intact.
      assert.ok(written.includes('\tvalid users = media @smbusers'))
      assert.ok(written.includes('[archive]'))
    })

    it('404 for an unknown share', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/nope',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ readOnly: true }),
      })
      assert.equal(res.statusCode, 404)
    })

    // The edit dialog always sends the FULL field set, so a save is normally a
    // removal (cleared list / blank comment) AND an insert in one request —
    // the shape that used to write into the NEXT stanza (issue #36).
    it('keeps a full-field-set save inside the edited stanza (issue #36)', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({
          path: '/tank/media',
          comment: '',
          browseable: true,
          readOnly: false,
          guestOk: true, // absent in [media] → an insert
          validUsers: [], // present in [media] → a removal
          hostsAllow: [],
          hostsDeny: [],
        }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')

      const list = await s.inject({ method: 'GET', url: '/v1/shares/smb' })
      const shares = (list.json() as { data: SmbShare[] }).data
      const media = shares.find(x => x.name === 'media')!
      const archive = shares.find(x => x.name === 'archive')!
      assert.equal(media.guestOk, true)
      assert.deepEqual(media.validUsers, [])
      // The neighbouring stanza did NOT inherit the guest access.
      assert.equal(archive.guestOk, false)
      assert.equal(archive.readOnly, true)
      // [archive] is byte-identical, and no empty comment was injected.
      const written = readFileSync(confPath!, 'utf8')
      assert.ok(written.includes('[archive]\n\tpath = /tank/archive\n\tread only = yes\n'))
      assert.ok(!written.includes('comment = \n'), 'no empty comment directive')
    })

    it('a save that changes nothing leaves smb.conf byte-identical', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({
          path: '/tank/media',
          comment: 'Media library',
          browseable: true,
          readOnly: false,
          guestOk: false,
          validUsers: ['media', '@smbusers'],
          hostsAllow: [],
          hostsDeny: [],
        }),
      })
      assert.equal(res.statusCode, 202)
      await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(readFileSync(confPath!, 'utf8'), SAMPLE_CONF)
    })
  })

  // own.5 c part two (operator decision 2026-11-26): a `valid users` written
  // with quotes (Samba's way to keep a space, e.g. a Windows domain group) is
  // NOT edited by ANAS — the read model shows fragments, and re-joining edited
  // fragments would silently change who the account list admits. One refusal,
  // from the update guard; everything else on the share stays editable.
  describe('PUT /v1/shares/smb/:name — a quoted account list is not edited (own.5 c)', () => {
    const QUOTED_LINE = '\tvalid users = "@DOMAIN\\Domain Users", "vuser"'
    const QUOTED_CONF = [
      '[global]',
      '\tworkgroup = WORKGROUP',
      '',
      '[domain]',
      '\tpath = /tank/domain',
      QUOTED_LINE,
      '',
      '[plain]',
      '\tpath = /tank/plain',
      '\tvalid users = alice bob',
      '',
    ].join('\n')
    /** The three fragments the read model shows; what the panel sends back. */
    const FRAGMENTS = ['"@DOMAIN\\Domain', 'Users"', '"vuser"']

    /** The refusal's sentence — pinned as the operator approved it. */
    function quotedListSentence(name: string): string {
      return `The account list of share '${name}' uses quoted names, which ANAS does not edit. Change \`valid users\` in smb.conf directly; the other settings of this share can still be changed here.`
    }

    function put(name: string, body: unknown) {
      const s = startServer(QUOTED_CONF)
      return s.inject({
        method: 'PUT',
        url: `/v1/shares/smb/${name}`,
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify(body),
      })
    }

    it('today: the schema accepts quote-bearing fragments, and an unchanged send writes nothing', async () => {
      // Owns TODAY's behaviour and keeps it: isSmbConfListEntry refuses spaces
      // and separators, NOT double quotes, so the fragments parse; the writer
      // skips a list whose parseList equals the file's, so smb.conf stands.
      const s = startServer(QUOTED_CONF)
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/domain',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ validUsers: FRAGMENTS }),
      })
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.equal(readFileSync(confPath!, 'utf8'), QUOTED_CONF, 'byte-identical')
    })

    it('a PUT that changes only the comment is accepted; the quoted valid users line stands byte-identical', async () => {
      const s = startServer(QUOTED_CONF)
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/domain',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ comment: 'Fileserver home' }),
      })
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const written = readFileSync(confPath!, 'utf8')
      assert.ok(written.includes('\tcomment = Fileserver home'), written)
      assert.ok(written.includes(QUOTED_LINE), 'the quoted list is untouched')
    })

    it('a PUT that changes the valid users of a quoted list is refused 400 VALIDATION_ERROR with the sentence, writing nothing', async () => {
      const res = await put('domain', { validUsers: [...FRAGMENTS, 'intruder'] })
      assert.equal(res.statusCode, 400, res.body)
      assert.equal(res.json().error.code, 'VALIDATION_ERROR')
      assert.equal(res.json().error.message, quotedListSentence('domain'))
      assert.equal(readFileSync(confPath!, 'utf8'), QUOTED_CONF, 'the door refused before any job — smb.conf stands')
    })

    it('an unquoted list edits as before', async () => {
      const s = startServer(QUOTED_CONF)
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/plain',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ validUsers: ['alice'] }),
      })
      assert.equal(res.statusCode, 202, res.body)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const written = readFileSync(confPath!, 'utf8')
      assert.ok(written.includes('\tvalid users = alice'), written)
      assert.ok(written.includes(QUOTED_LINE), 'the other share stands')
    })
  })

  // --- DELETE ------------------------------------------------------------
  describe('DELETE /v1/shares/smb/:name', () => {
    it('409 CONFIRMATION_REQUIRED with a code, warning about active connections', async () => {
      const s = startServer()
      const res = await s.inject({ method: 'DELETE', url: '/v1/shares/smb/media', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 409)
      assert.equal(res.json().error.code, 'CONFIRMATION_REQUIRED')
      assert.ok(res.headers['x-anas-confirm-code'])
      const warnings = res.json().error.warnings as string[]
      assert.ok(warnings.some(w => w.includes('active connection')))
    })

    it('proceeds to 202 and removes only the stanza when confirmed', async () => {
      const s = startServer()
      const first = await s.inject({ method: 'DELETE', url: '/v1/shares/smb/archive', headers: IDENTITY_HEADERS })
      assert.equal(first.statusCode, 409)
      const code = first.headers['x-anas-confirm-code'] as string
      const res = await s.inject({
        method: 'DELETE',
        url: '/v1/shares/smb/archive',
        headers: { ...IDENTITY_HEADERS, 'x-anas-confirm': code },
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed')
      const written = readFileSync(confPath!, 'utf8')
      assert.ok(!written.includes('[archive]'))
      // media + global untouched.
      assert.ok(written.includes('[media]'))
      assert.ok(written.includes('[global]'))
    })

    it('404 for an unknown share', async () => {
      const s = startServer()
      const res = await s.inject({ method: 'DELETE', url: '/v1/shares/smb/nope', headers: IDENTITY_HEADERS })
      assert.equal(res.statusCode, 404)
    })
  })

  // own.5 d: an edit that changes nothing reloads nothing. The reload is the
  // side effect of a WRITE; the recorded exec calls answer whether smbd was
  // reloaded at all.
  describe('an edit that changes nothing reloads nothing (own.5 d)', () => {
    /** How many `systemctl reload smbd` calls the recorded executor saw. */
    function reloadCount(s: ReturnType<typeof createServer>): number {
      const mock = (s as unknown as { executor: MockExecutor }).executor
      return mock.calls.filter(c => c.command === '/usr/bin/systemctl' && c.args.join(' ') === 'reload smbd').length
    }

    it('a PUT of a share that sends its current values completes without a reload', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        // [media]'s own comment, sent back — the byte-identical panel save.
        payload: JSON.stringify({ comment: 'Media library' }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.equal(readFileSync(confPath!, 'utf8'), SAMPLE_CONF, 'smb.conf is byte-identical')
      assert.equal(reloadCount(s), 0, 'smbd was never reloaded for a no-op edit')
    })

    it('a PUT that changes the comment reloads smbd exactly once', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ comment: 'Renamed library' }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.ok(readFileSync(confPath!, 'utf8').includes('\tcomment = Renamed library'))
      assert.equal(reloadCount(s), 1, 'one reload for one write')
    })

    it('a global-settings PUT with the current values does not reload', async () => {
      const s = startServer()
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/global',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        // The four fields as SAMPLE_CONF's [global] holds them (the dialog
        // always sends all four).
        payload: JSON.stringify({
          workgroup: 'WORKGROUP',
          serverString: 'ANAS Storage',
          interfaces: ['lo', 'eth0'],
          bindInterfacesOnly: true,
        }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.equal(readFileSync(confPath!, 'utf8'), SAMPLE_CONF, 'smb.conf is byte-identical')
      assert.equal(reloadCount(s), 0, 'smbd was never reloaded for a no-op save')
    })
  })
})

// --- pvepool.1 review fixes: the share-path backstop -----------------------
//
// A share's `path` resolves onto the ZFS dataset whose mountpoint hosts it
// (longest prefix), and an OWNED dataset is no share target: the create (and
// an edit that MOVES the path) refuse 400 with the ownership reason. A path
// on the sibling dataset's mountpoint, or on no ZFS dataset at all, passes.
describe('SMB share path vs the PVE footprint (pvepool.1 review fixes)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string | undefined
  let prevCfg: string | undefined

  const CLAIM = 'zfspool: local-zfs\n\tpool testpool\n\tcontent images,rootdir\n\n'
  // testpool is the storage ROOT (mountpoint /testpool, owned) and
  // testpool/media the sibling this story exists to unlock (/testpool/media).
  const MOUNTPOINTS = 'testpool\t/testpool\ntestpool/media\t/testpool/media\n'
  // The findmnt table behind those mountpoints (see startServer for why).
  const TESTPOOL_MOUNT_TABLE = JSON.stringify({
    filesystems: [
      { target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw' },
      { target: '/testpool', source: 'testpool', fstype: 'zfs', options: 'rw' },
      { target: '/testpool/media', source: 'testpool/media', fstype: 'zfs', options: 'rw' },
    ],
  })

  function startServer(conf = SAMPLE_CONF): ReturnType<typeof createServer> {
    dir = mkdtempSync(join(tmpdir(), 'anas-smb-pve-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    const cfg = join(dir, 'storage.cfg')
    writeFileSync(cfg, CLAIM, 'utf8')
    process.env.ANAS_STORAGE_CFG = cfg
    const confPath = join(dir, 'smb.conf')
    writeFileSync(confPath, conf, 'utf8')
    server = createServer({ mock: true, logger: false, smbConfPath: confPath })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    // The footprint's reads: the mountpoint table (datasetOfPath's input),
    // the boot probe (readable, no bootfs — the system rule stays inactive),
    // and systemctl for the smbd reload the accepted creates end with.
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: MOUNTPOINTS, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['get', '-H', '-o', 'name,value', 'bootfs'], result: { stdout: 'testpool\t-\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/findmnt', args: ['-n', '-o', 'SOURCE,FSTYPE', '/'], result: { stdout: '/dev/sda1\text4\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/systemctl', result: { stdout: '', stderr: '', exitCode: 0 } })
    // A findmnt table that AGREES with that `zfs list` (#85): the dataset
    // answer is now gated on the SERVING filesystem, and the server's default
    // sample tree (no testpool mounts) would READ "no zfs serves /testpool"
    // and contradict the node this describe models. Wrapped, not
    // re-registered — the first exact fixture wins, and the server registers
    // its own `findmnt --json` before this describe runs.
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/bin/findmnt' && args.join(' ') === '--json')
        return { stdout: TESTPOOL_MOUNT_TABLE, stderr: '', exitCode: 0 }
      return orig(command, args)
    }
    return server
  }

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
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = undefined
    }
  })

  it('a share on an OWNED mountpoint is refused 409 PVE_MANAGED with the ownership reason', async () => {
    const s = startServer()
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'pve-root', path: '/testpool' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    // The sentence names the resolved dataset AND the owning storage.
    assert.match(res.json().error.message, /'\/testpool'/)
    assert.match(res.json().error.message, /'testpool'/)
    assert.match(res.json().error.message, /local-zfs/)
    assert.match(res.json().error.message, /storage root/)
    // Nothing was written to smb.conf.
    assert.ok(!readFileSync(join(dir!, 'smb.conf'), 'utf8').includes('[pve-root]'))
  })

  it('a share on the SIBLING dataset\'s mountpoint passes the backstop', async () => {
    const s = startServer()
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'media2', path: '/testpool/media' }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.ok(readFileSync(join(dir!, 'smb.conf'), 'utf8').includes('[media2]'))
  })

  it('a share on a NON-ZFS path is untouched by the backstop', async () => {
    const s = startServer()
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'scratch', path: '/srv/other' }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })

  it('an edit that MOVES the path onto an owned mountpoint is refused; one that keeps it is not', async () => {
    const s = startServer()
    // The move.
    const moved = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ path: '/testpool' }),
    })
    assert.equal(moved.statusCode, 409)
    assert.equal(moved.json().error.code, 'PVE_MANAGED')
    assert.match(moved.json().error.message, /storage root/)
    // The untouched edit — no `path` in the body — never asks the footprint
    // for a move and succeeds.
    const kept = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ comment: 'still the media library' }),
    })
    assert.equal(kept.statusCode, 202)
    const job = await waitForJob(s, (kept.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
  })

  // pvepool.1 review fix 5, narrowed by the 2026-09-22 caveat-emptor ruling
  // (EPICS §2): a `dir` storage on a `legacy` dataset — its `zfs list`
  // mountpoint is a marker, not a path. Mounted, the path resolves onto the
  // DATASET (findmnt says where) and the dir storage owns it. Unmounted, the
  // dir keeps its CONFIGURED path and the backstop refuses against that path
  // — but ONLY while the path is (or may be) on ZFS: a readable findmnt table
  // that answers ext4 DROPS the dir and the share is allowed; an UNAVAILABLE
  // table keeps the tightening.
  const LEGACY_DIR_CFG = 'dir: dump\n\tpath /srv/dump\n\tcontent backup,iso\n'

  /**
   * A server whose storage.cfg is the legacy dir storage, whose `zfs list`
   * says `tank/dump legacy`, and whose `findmnt --json` answers `findmntJson`
   * with `findmntExit` (the server's default fixture is overridden by wrap,
   * not re-registered). The systemctl fixture backs the reload an ACCEPTED
   * create ends with.
   */
  function legacyServer(findmntJson: string, findmntExit = 0): ReturnType<typeof createServer> {
    dir = mkdtempSync(join(tmpdir(), 'anas-smb-pve-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    const cfg = join(dir, 'storage.cfg')
    writeFileSync(cfg, LEGACY_DIR_CFG, 'utf8')
    process.env.ANAS_STORAGE_CFG = cfg
    const confPath = join(dir, 'smb.conf')
    writeFileSync(confPath, SAMPLE_CONF, 'utf8')
    const s = createServer({ mock: true, logger: false, smbConfPath: confPath })
    const mock = (s as unknown as { executor: MockExecutor }).executor
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: 'tank/dump\tlegacy\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/systemctl', result: { stdout: '', stderr: '', exitCode: 0 } })
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/bin/findmnt' && args.join(' ') === '--json')
        return { stdout: findmntJson, stderr: '', exitCode: findmntExit }
      return orig(command, args)
    }
    return s
  }

  it('a share on a MOUNTED legacy dataset is refused with the dir-storage claim (review fix 5)', async () => {
    // findmnt knows where the `legacy` dataset actually sits: /srv/dump.
    const s = legacyServer(JSON.stringify({
      filesystems: [
        { target: '/srv/dump', source: 'tank/dump', fstype: 'zfs', options: 'rw' },
        { target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw' },
      ],
    }))
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'dump-share', path: '/srv/dump' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    // The path resolved onto the DATASET (via findmnt) and the dataset is the
    // dir storage — the dataset claim quotes the ownership reason.
    assert.match(res.json().error.message, /'\/srv\/dump'/)
    assert.match(res.json().error.message, /'tank\/dump'/)
    assert.match(res.json().error.message, /directory storage/)
    // Nothing was written to smb.conf.
    assert.ok(!readFileSync(join(dir!, 'smb.conf'), 'utf8').includes('[dump-share]'))
  })

  it('a share on an UNMOUNTED legacy dataset with an UNAVAILABLE mount table is refused against the dir path', async () => {
    // findmnt --json FAILS to read: whether /srv/dump sits on ZFS is UNKNOWN,
    // and missing facts may only tighten — the dir keeps its CONFIGURED path
    // and the backstop refuses against it (the same path rule mounts and
    // restore use).
    const s = legacyServer('', 1)
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'dump-share', path: '/srv/dump' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    // The path-rule sentence names the storage and its configured path.
    assert.match(res.json().error.message, /'\/srv\/dump'/)
    assert.match(res.json().error.message, /PVE storage 'dump' claims/)
    assert.match(res.json().error.message, /shares cannot serve PVE territory/)
    assert.ok(!readFileSync(join(dir!, 'smb.conf'), 'utf8').includes('[dump-share]'))
  })

  it('a share on a dir-storage path findmnt READS as ext4 is ALLOWED (caveat-emptor ruling)', async () => {
    // The ruling (EPICS §2, 2026-09-22): the path rule claims only what a ZFS
    // filesystem serves. The legacy dataset is NOT mounted (no zfs mount in
    // the readable table), so /srv/dump is ext4 territory — a share there is
    // the operator's call.
    const s = legacyServer(JSON.stringify({
      filesystems: [{ target: '/', source: '/dev/sda1', fstype: 'ext4', options: 'rw' }],
    }))
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'dump-share', path: '/srv/dump/sub' }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.ok(readFileSync(join(dir!, 'smb.conf'), 'utf8').includes('[dump-share]'))
  })
})

// --- #85: the captured ZFS-root node at the create door ----------------------
//
// The SMB twin of the NFS proof: byte-identical captures of a ZFS-root node
// (ZFS-root stunt node, PVE 9.2.2, 2026-11-13), where `rpool/ROOT/pve-1` is
// mounted at `/` and the pre-#85 mountpoint-only resolution claimed the boot
// dataset for EVERY path the `zfs list` did not cover more specifically —
// PVE's own ext4 dir storage at `/mnt/pve/virtssd` included, refused 409
// PVE_MANAGED with the wrong dataset in the sentence. `/root/onboot` must
// keep being refused for real.
describe('SMB share path vs the PVE footprint on the captured ZFS-root node (#85)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string | undefined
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

  function startServer(): ReturnType<typeof createServer> {
    dir = mkdtempSync(join(tmpdir(), 'anas-smb-zfsroot-'))
    prevCfg = process.env.ANAS_STORAGE_CFG
    const cfg = join(dir, 'storage.cfg')
    writeFileSync(cfg, CAPTURED_CFG, 'utf8')
    process.env.ANAS_STORAGE_CFG = cfg
    const confPath = join(dir, 'smb.conf')
    writeFileSync(confPath, SAMPLE_CONF, 'utf8')
    server = createServer({ mock: true, logger: false, smbConfPath: confPath })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: ZFS_ROOT_LIST, stderr: '', exitCode: 0 } })
    // The captured boot facts: the pool's bootfs IS the dataset mounted at `/`.
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['get', '-H', '-o', 'name,value', 'bootfs'], result: { stdout: 'rpool\trpool/ROOT/pve-1\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/findmnt', args: ['-n', '-o', 'SOURCE,FSTYPE', '/'], result: { stdout: 'rpool/ROOT/pve-1\tzfs\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/systemctl', result: { stdout: '', stderr: '', exitCode: 0 } })
    // The captured mount table REPLACES the server's default sample tree
    // (wrapped, not re-registered — the first exact fixture wins).
    const orig = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[]) => {
      if (command === '/usr/bin/findmnt' && args.join(' ') === '--json')
        return { stdout: ZFS_ROOT_TABLE, stderr: '', exitCode: 0 }
      return orig(command, args)
    }
    return server
  }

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
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = undefined
    }
  })

  it('a share on the captured ext4 dir storage is NOT refused PVE_MANAGED (#85)', async () => {
    // `/mnt/pve/virtssd` is ext4 in the captured table: no dataset serves it,
    // the footprint claim is silent (caveat-emptor), and the create reaches
    // the job like any other non-ZFS path. Pre-#85 this was a 409 PVE_MANAGED
    // naming `rpool/ROOT/pve-1` for a path that is not on ZFS at all.
    const s = startServer()
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'virtshare', path: '/mnt/pve/virtssd' }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    assert.ok(readFileSync(join(dir!, 'smb.conf'), 'utf8').includes('[virtshare]'))
  })

  it('a share under the boot dataset is STILL refused 409 PVE_MANAGED naming the boot dataset (#85)', async () => {
    // `/root` has no mount of its own — the serving filesystem is the ZFS `/`,
    // so the gate answers "ZFS", the match resolves `rpool/ROOT/pve-1`, and
    // the boot facts make it PVE's system tree. The gate opens only what the
    // table PROVES non-ZFS; the true refusal stands exactly as strict.
    const s = startServer()
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'bootshare', path: '/root/onboot' }),
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.json().error.code, 'PVE_MANAGED')
    assert.match(res.json().error.message, /rpool\/ROOT\/pve-1/)
    // Nothing was written to smb.conf.
    assert.ok(!readFileSync(join(dir!, 'smb.conf'), 'utf8').includes('[bootshare]'))
  })
})

// ============================================================================
// Self-service on SMB shares — slice 1 (smbsvc.1): Previous Versions enable /
// disable round-trips on a mock ZFS share and a mock AHR share, the refusals,
// and the testparm-gated byte-identical rollback.
// ============================================================================

const TESTPARM = '/usr/bin/testparm'
const MOUNT_BIN = '/usr/bin/mount'

/**
 * The dev-mock pre-registers ground-truth AHR fixtures for pool `ahr0` (flat
 * layout, mountpoint `/mnt/anas-ahr/ahr0`) and they win first-match, so a
 * second pool's fixtures would never match. Instead of re-registering, wrap
 * `exec` and override ONLY the mount-table read that decides `subvolLayout` —
 * every other AHR read falls through to the dev fixtures (pool `ahr0`).
 */
function wrapAhrFindmnt(mock: MockExecutor, opts: { subvol?: string } = {}): void {
  const subvol = opts.subvol ?? 'subvolid=256,subvol=/@data'
  const orig = mock.exec.bind(mock)
  mock.exec = async (command: string, args: string[], opts?: Parameters<MockExecutor['exec']>[2]) => {
    if (command === '/usr/bin/findmnt' && args[0] === '--json' && args[1] === '--real') {
      return { stdout: JSON.stringify({ filesystems: [{
        target: '/',
        source: '/dev/sda1',
        fstype: 'ext4',
        options: 'rw,relatime,errors=remount-ro',
      }, {
        target: '/mnt/anas-ahr/ahr0',
        source: '/dev/mapper/ahr0-ahr0--vol',
        fstype: 'btrfs',
        options: `rw,relatime,space_cache=v2,${subvol}`,
      }] }), stderr: '', exitCode: 0 }
    }
    // The options ride through (cr.52s-a: a mount's inherited fd is recorded from them).
    return orig(command, args, opts)
  }
}

describe('SMB self-service (smbsvc.1 slice 1)', () => {
  let server: ReturnType<typeof createServer> | undefined
  let dir: string | undefined
  let confPath: string | undefined
  let fstabPath: string | undefined
  let schedDir: string | undefined
  let savedEnv: { systemd?: string, fstab?: string, snapBase?: string } = {}
  /** The pool's `@snapshots` mountpoint — a REAL directory under the tempdir (cr.52s-a: the mount opens it). */
  let snapMp = ''

  const ZFS_SHARE_CONF = [
    '[global]',
    '\tworkgroup = WORKGROUP',
    '',
    '[media]',
    '\tpath = /testpool/media',
    '\tread only = no',
    '',
  ].join('\n')

  const AHR_SHARE_CONF = [
    '[global]',
    '\tworkgroup = WORKGROUP',
    '',
    '[media]',
    '\tpath = /mnt/anas-ahr/ahr0/media',
    '\tread only = no',
    '',
  ].join('\n')

  /**
   * A server with the footprint reads fixture-registered. `zfsTable` decides
   * whether the share's path resolves onto a ZFS dataset (empty = fall
   * through to AHR, where `wrapAhrFindmnt` steers the pool's layout).
   */
  function startSelfService(
    conf: string,
    opts: { zfsTable?: string, ahr?: { subvol?: string }, systemdUnits?: { id: string, cadence: string, dataset: string }[], availableBytes?: number } = {},
  ): ReturnType<typeof createServer> {
    dir = mkdtempSync(join(tmpdir(), 'anas-smb-selfsvc-'))
    fstabPath = join(dir, 'fstab')
    writeFileSync(fstabPath, '# test fstab\n', 'utf8')
    schedDir = join(dir, 'units')
    mkdirSync(schedDir)
    for (const u of opts.systemdUnits ?? []) {
      writeFileSync(join(schedDir, `anas-snap-${u.id}.service`), [
        '[Unit]',
        `# X-ANAS-Schedule=${JSON.stringify({
          id: u.id,
          name: u.id,
          target: { kind: 'zfs', dataset: u.dataset },
          cadence: u.cadence,
          retention: { daily: 7 },
          enabled: true,
        })}`,
        '',
        '[Service]',
        'Type=oneshot',
        '',
      ].join('\n'), 'utf8')
    }
    savedEnv = { systemd: process.env.ANAS_SYSTEMD_DIR, fstab: process.env.ANAS_FSTAB_PATH, snapBase: process.env.ANAS_AHR_SNAPSHOTS_MOUNT_BASE }
    process.env.ANAS_SYSTEMD_DIR = schedDir
    process.env.ANAS_FSTAB_PATH = fstabPath
    // cr.52s-a (review P3): the `@snapshots` mount runs through a directory the
    // daemon OPENS, so its base is a real tempdir (the mkdir is a mocked command).
    process.env.ANAS_AHR_SNAPSHOTS_MOUNT_BASE = join(dir, 'snaps')
    snapMp = join(dir, 'snaps', 'ahr0')
    mkdirSync(snapMp, { recursive: true })
    confPath = join(dir, 'smb.conf')
    writeFileSync(confPath, conf, 'utf8')
    server = createServer({ mock: true, logger: false, smbConfPath: confPath })
    const mock = (server as unknown as { executor: MockExecutor }).executor
    // The footprint reads (datasetOfPath): mountpoint table + boot probe.
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['list', '-H', '-o', 'name,mountpoint'], result: { stdout: opts.zfsTable ?? '', stderr: '', exitCode: 0 } })
    // The dataset's free space (smbsvc.3): the capacity read the detail serves.
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['get', '-Hp', '-o', 'value', 'available', '--', 'testpool/media'], result: { stdout: `${opts.availableBytes ?? 1_099_511_627_776}\n`, stderr: '', exitCode: 0 } })
    // #85: the resolver now asks the SERVING filesystem from `findmnt --json`,
    // and the mock server seeds its OWN default table at createServer — the
    // first exact fixture wins, so a later addFixture can never override it.
    // Wrap exec with a table that AGREES with this test's `zfs list` instead:
    // every dataset mount there appears as a zfs mount, and the empty table
    // (the AHR/plain shares) reads "no ZFS here" — exactly what those tests
    // want. (A readable table that contradicts the dataset it is asked about
    // would resolve the path onto NO dataset and fail the enable.)
    const selfSvcMountTable = JSON.stringify({
      filesystems: (opts.zfsTable ?? '').split('\n').filter(Boolean).map((line) => {
        const [name, target] = line.split('\t')
        return { target, source: name, fstype: 'zfs', options: 'rw' }
      }),
    })
    const origExec = mock.exec.bind(mock)
    mock.exec = async (command: string, args: string[], execOpts?: Parameters<MockExecutor['exec']>[2]) => {
      if (command === '/usr/bin/findmnt' && args.length === 1 && args[0] === '--json')
        return { stdout: selfSvcMountTable, stderr: '', exitCode: 0 }
      return origExec(command, args, execOpts)
    }
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['get', '-H', '-o', 'name,value', 'bootfs'], result: { stdout: 'testpool\t-\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/findmnt', args: ['-n', '-o', 'SOURCE,FSTYPE', '/'], result: { stdout: '/dev/sda1\text4\n', stderr: '', exitCode: 0 } })
    // testparm gate + reload.
    mock.addFixture({ command: TESTPARM, result: { stdout: 'Loaded services file OK.', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/systemctl', result: { stdout: '', stderr: '', exitCode: 0 } })
    // The AHR `@snapshots` mount probe (not mounted yet → dir + mount run).
    mock.addFixture({ command: '/usr/bin/findmnt', args: ['-n', '-o', 'TARGET', snapMp], result: { stdout: '', stderr: '', exitCode: 1 } })
    mock.addFixture({ command: '/usr/bin/mkdir', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: MOUNT_BIN, result: { stdout: '', stderr: '', exitCode: 0 } })
    if (opts.ahr)
      wrapAhrFindmnt(mock, opts.ahr)
    return server
  }

  afterEach(async () => {
    // server.close() waits for nothing, and a running job writes into the dir
    // this teardown removes: let this file's jobs settle before it (settle-jobs.ts).
    await settleJobs(server)
    await server?.close()
    server = undefined
    if (savedEnv.systemd === undefined)
      delete process.env.ANAS_SYSTEMD_DIR
    else
      process.env.ANAS_SYSTEMD_DIR = savedEnv.systemd
    if (savedEnv.fstab === undefined)
      delete process.env.ANAS_FSTAB_PATH
    else
      process.env.ANAS_FSTAB_PATH = savedEnv.fstab
    if (savedEnv.snapBase === undefined)
      delete process.env.ANAS_AHR_SNAPSHOTS_MOUNT_BASE
    else
      process.env.ANAS_AHR_SNAPSHOTS_MOUNT_BASE = savedEnv.snapBase
    savedEnv = {}
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = undefined
      confPath = undefined
      fstabPath = undefined
      schedDir = undefined
    }
  })

  // --- ZFS share -----------------------------------------------------------
  it('enable on a ZFS share writes the composed stanza; the detail derives the bucket', async () => {
    const s = startSelfService(ZFS_SHARE_CONF, { zfsTable: 'testpool\t/testpool\ntestpool/media\t/testpool/media\n' })
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))

    const written = readFileSync(confPath!, 'utf8')
    const stanza = written.slice(written.indexOf('[media]'))
    assert.ok(stanza.includes('\tvfs objects = shadow_copy2\n'), written)
    assert.ok(stanza.includes('\tshadow:format = anas-daily-%Y-%m-%dT%H%M%SZ\n'), written)
    assert.ok(stanza.includes('\tshadow:snapdir = .zfs/snapshot\n'), written)
    assert.ok(stanza.includes('\tshadow:snapdirseverywhere = yes\n'), written)
    assert.ok(stanza.includes('\tshadow:localtime = no\n'), written)
    assert.ok(stanza.includes('\tshadow:sort = desc\n'), written)
    // No schedule exists → `daily` is the honest fallback, never a refusal.
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    assert.deepEqual((detail.json() as { data: SmbShare }).data.previousVersions, { bucket: 'daily' })
  })

  it('the bucket is the FINEST enabled schedule on the dataset, read from the unit store', async () => {
    const s = startSelfService(ZFS_SHARE_CONF, {
      zfsTable: 'testpool\t/testpool\ntestpool/media\t/testpool/media\n',
      systemdUnits: [
        { id: 'nightly', cadence: 'daily', dataset: 'testpool/media' },
        { id: 'hourly', cadence: 'hourly', dataset: 'testpool/media' },
        { id: 'other', cadence: 'frequently', dataset: 'testpool/other' },
      ],
    })
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 202)
    await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.ok(readFileSync(confPath!, 'utf8').includes('\tshadow:format = anas-hourly-%Y-%m-%dT%H%M%SZ\n'))
  })

  it('re-enabling with the same request leaves smb.conf byte-identical (testparm-gated no-op)', async () => {
    const s = startSelfService(ZFS_SHARE_CONF, { zfsTable: 'testpool\t/testpool\ntestpool/media\t/testpool/media\n' })
    const payload = JSON.stringify({ previousVersions: { enabled: true } })
    const first = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload })
    await waitForJob(s, (first.json() as JobAccepted).job.id)
    const afterFirst = readFileSync(confPath!, 'utf8')
    const second = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload })
    await waitForJob(s, (second.json() as JobAccepted).job.id)
    assert.equal(readFileSync(confPath!, 'utf8'), afterFirst)
  })

  it('disable removes the shadow keys and the composed line; the read model follows', async () => {
    const s = startSelfService(ZFS_SHARE_CONF, { zfsTable: 'testpool\t/testpool\ntestpool/media\t/testpool/media\n' })
    const enable = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload: JSON.stringify({ previousVersions: { enabled: true } }) })
    await waitForJob(s, (enable.json() as JobAccepted).job.id)
    const disable = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload: JSON.stringify({ previousVersions: null }) })
    assert.equal(disable.statusCode, 202)
    await waitForJob(s, (disable.json() as JobAccepted).job.id)
    const written = readFileSync(confPath!, 'utf8')
    assert.equal(written, ZFS_SHARE_CONF, 'disable restores the original bytes exactly')
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    assert.equal((detail.json() as { data: SmbShare }).data.previousVersions, undefined)
  })

  // --- AHR share -----------------------------------------------------------
  it('enable on an AHR share writes the absolute snapdir and the ONE @snapshots fstab mount', async () => {
    const s = startSelfService(AHR_SHARE_CONF, { ahr: {} })
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))

    const written = readFileSync(confPath!, 'utf8')
    const stanza = written.slice(written.indexOf('[media]'))
    assert.ok(stanza.includes('\tvfs objects = shadow_copy2\n'), written)
    assert.ok(stanza.includes(`\tshadow:snapdir = ${snapMp}\n`), written)
    assert.ok(stanza.includes('\tshadow:snapdirseverywhere = no\n'), written)
    // The ONE fstab line, read-only, nofail, subvol=@snapshots — and the mount NOW.
    const fstab = readFileSync(fstabPath!, 'utf8')
    assert.equal(fstab.split('\n').filter(l => l.includes(snapMp)).length, 1, fstab)
    assert.ok(fstab.split('\n').includes(`/dev/ahr0/ahr0-vol ${snapMp} btrfs ro,nofail,subvol=@snapshots 0 0`), fstab)
    // cr.52s-a (review P3): mounted DIRECTLY from the line through the opened directory.
    // cr.52s-e: the argv carries the line's KERNEL options only — the `nofail`
    // the line above keeps is userspace-only and never reaches the mount.
    const snapMount = (s as unknown as { executor: MockExecutor }).executor.calls.find(c => c.command === MOUNT_BIN && c.fdPaths?.[0] === snapMp)
    assert.deepEqual(snapMount?.args, ['-c', '-t', 'btrfs', '-o', 'ro,subvol=@snapshots', '--', '/dev/ahr0/ahr0-vol', '/proc/self/fd/3/.'])
  })

  it('a second enable on the same AHR pool writes NO second fstab line and does not mount again', async () => {
    const s = startSelfService(AHR_SHARE_CONF, { ahr: {} })
    const payload = JSON.stringify({ previousVersions: { enabled: true } })
    for (let i = 0; i < 2; i++) {
      const res = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
    }
    const fstab = readFileSync(fstabPath!, 'utf8')
    assert.equal(fstab.split('\n').filter(l => l.includes(snapMp)).length, 1, fstab)
    const mock = (s as unknown as { executor: MockExecutor }).executor
    // The probe fixture answers "not mounted" (exit 1) — matched twice max.
    const mountCalls = mock.calls.filter(c => c.command === MOUNT_BIN && c.fdPaths?.[0] === snapMp)
    assert.ok(mountCalls.length >= 1, 'the first enable mounts the snapshots subvolume')
    assert.ok(mountCalls.length <= 2, 'no mount storm on repeat enables')
  })

  it('a daemon-reload that fails after the @snapshots line is written is a job WARNING, never a failed job (ruling 2026-11-27)', async () => {
    const s = startSelfService(AHR_SHARE_CONF, { ahr: {} })
    const mock = (s as unknown as { executor: MockExecutor }).executor
    // Registered AHEAD of the harness's blanket daemon-reload success: the
    // fstab owner's own reload (the @snapshots line) is the one that fails.
    mock.prependFixture({ command: '/usr/bin/systemctl', args: ['daemon-reload'], result: { stdout: '', stderr: 'injected reload failure', exitCode: 1 } })
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    // The line is in fstab and the mount went ahead — the operator ruling.
    const fstab = readFileSync(fstabPath!, 'utf8')
    assert.ok(fstab.split('\n').includes(`/dev/ahr0/ahr0-vol ${snapMp} btrfs ro,nofail,subvol=@snapshots 0 0`), fstab)
    assert.ok(mock.calls.some(c => c.command === MOUNT_BIN && c.fdPaths?.[0] === snapMp), 'the snapshots mount still ran')
    // The warning reaches the job result — the channel the job already has.
    assert.deepEqual((job.result as { warnings?: string[] }).warnings, [
      `The Previous Versions snapshots mount at '${snapMp}' is mounted and its line is written in ${fstabPath}, but systemd did not reload (injected reload failure) — run 'systemctl daemon-reload'`,
    ], JSON.stringify(job.result))
  })

  it(`enable on a FLAT-layout AHR pool is refused: "pool 'ahr0' predates the snapshot layout…"`, async () => {
    const s = startSelfService(AHR_SHARE_CONF, { ahr: { subvol: 'subvolid=5,subvol=/' } })
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /pool 'ahr0' predates the snapshot layout — Previous Versions needs @snapshots/)
    assert.ok(!readFileSync(confPath!, 'utf8').includes('shadow:'), 'nothing was written')
  })

  // --- Refusals ------------------------------------------------------------
  it(`enable on a share with a custom vfs objects line is refused with the share named`, async () => {
    const custom = ZFS_SHARE_CONF.replace('\tread only = no\n', '\tread only = no\n\tvfs objects = vfs_fruit_extras\n')
    const s = startSelfService(custom, { zfsTable: 'testpool\t/testpool\ntestpool/media\t/testpool/media\n' })
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /share 'media' has a custom vfs objects line — remove it before enabling self-service features/)
    // The list/detail still flags the share as custom for the dialog to grey.
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    const share = (detail.json() as { data: SmbShare }).data
    assert.deepEqual(share.vfsObjects, ['vfs_fruit_extras'])
    // Clearing on a custom share is NOT refused — and changes nothing.
    const clear = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload: JSON.stringify({ previousVersions: null }) })
    assert.equal(clear.statusCode, 202)
    await waitForJob(s, (clear.json() as JobAccepted).job.id)
    assert.equal(readFileSync(confPath!, 'utf8'), custom)
  })

  it(`enable on a path that is neither ZFS nor AHR is refused: "…no snapshots to expose"`, async () => {
    const scratch = ZFS_SHARE_CONF.replace('/testpool/media', '/srv/scratch')
    const s = startSelfService(scratch)
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /'\/srv\/scratch' is not on a ZFS dataset or an AHR pool — there are no snapshots to expose/)
  })

  it('a create that enables Previous Versions writes the stanza (and AHR mounts nothing until enable)', async () => {
    const s = startSelfService(ZFS_SHARE_CONF, { zfsTable: 'testpool\t/testpool\ntestpool/media\t/testpool/media\n' })
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'photos', path: '/testpool/media', previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    const written = readFileSync(confPath!, 'utf8')
    assert.ok(written.includes('[photos]'))
    assert.ok(written.includes('\tvfs objects = shadow_copy2\n'))
    assert.ok(written.includes('\tshadow:format = anas-daily-%Y-%m-%dT%H%M%SZ\n'))
  })

  it('a create enabling Previous Versions on a non-snapshot path is refused 400', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'scratch', path: '/srv/scratch', previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /no snapshots to expose/)
    assert.ok(!readFileSync(confPath!, 'utf8').includes('[scratch]'))
  })

  // --- Time Machine target (smbsvc.3, BETA) -----------------------------------
  it('enable writes the fruit keys with the unit cap and the composed modules; the detail derives the cap', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ timeMachine: { maxSize: 536_870_912_000 } }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))

    const written = readFileSync(confPath!, 'utf8')
    const stanza = written.slice(written.indexOf('[media]'))
    assert.ok(stanza.includes('\tvfs objects = catia fruit streams_xattr\n'), written)
    assert.ok(stanza.includes('\tfruit:time machine = yes\n'), written)
    assert.ok(stanza.includes('\tfruit:time machine max size = 500G\n'), written)
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    assert.deepEqual((detail.json() as { data: SmbShare }).data.timeMachine, { maxSize: 536_870_912_000 })
  })

  it('cap units round-trip: the parse-back reads the stanza form to bytes', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    for (const [bytes, want] of [[5 * 1024 ** 3, '5G'], [250 * 1024 ** 2, '250M'], [2 * 1024 ** 4, '2T']] as const) {
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ timeMachine: { maxSize: bytes } }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      assert.ok(readFileSync(confPath!, 'utf8').includes(`fruit:time machine max size = ${want}\n`), `stanza for ${bytes}`)
      const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
      assert.deepEqual((detail.json() as { data: SmbShare }).data.timeMachine, { maxSize: bytes })
    }
  })

  it('a cap that is missing, zero or negative is refused 400 by the schema (the cap is REQUIRED)', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    for (const payload of [{ timeMachine: {} }, { timeMachine: { maxSize: 0 } }, { timeMachine: { maxSize: -5 } }, { timeMachine: { maxSize: 1.5 } }]) {
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify(payload),
      })
      assert.equal(res.statusCode, 400, JSON.stringify(payload))
      assert.equal((res.json() as { error: { code: string } }).error.code, 'VALIDATION_ERROR')
    }
    assert.ok(!readFileSync(confPath!, 'utf8').includes('fruit:'), 'nothing was written')
  })

  it('clear removes the fruit keys and the composed line byte-identically', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    const enable = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload: JSON.stringify({ timeMachine: { maxSize: 536_870_912_000 } }) })
    await waitForJob(s, (enable.json() as JobAccepted).job.id)
    const disable = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload: JSON.stringify({ timeMachine: null }) })
    assert.equal(disable.statusCode, 202)
    await waitForJob(s, (disable.json() as JobAccepted).job.id)
    assert.equal(readFileSync(confPath!, 'utf8'), ZFS_SHARE_CONF, 'disable restores the original bytes exactly')
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    assert.equal((detail.json() as { data: SmbShare }).data.timeMachine, undefined)
  })

  it(`a create with the Time Machine target writes the full stanza in one go`, async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'timemachine', path: '/srv/tm', timeMachine: { maxSize: 536_870_912_000 } }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    const written = readFileSync(confPath!, 'utf8')
    assert.ok(written.includes('[timemachine]'))
    assert.ok(written.includes('\tvfs objects = catia fruit streams_xattr\n'), written)
    assert.ok(written.includes('\tfruit:time machine max size = 500G\n'), written)
  })

  it(`Time Machine enable on a share with a custom vfs objects line is refused 400 with the share named`, async () => {
    const custom = ZFS_SHARE_CONF.replace('\tread only = no\n', '\tread only = no\n\tvfs objects = vfs_fruit_extras\n')
    const s = startSelfService(custom)
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ timeMachine: { maxSize: 536_870_912_000 } }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /share 'media' has a custom vfs objects line — remove it before enabling self-service features/)
    assert.ok(!readFileSync(confPath!, 'utf8').includes('fruit:'), 'nothing was written')
  })

  // --- Capacity on the detail (smbsvc.3: the cap suggestion's input) ---------
  it('the ZFS detail carries the dataset available as capacity.availableBytes', async () => {
    const s = startSelfService(ZFS_SHARE_CONF, { zfsTable: 'testpool\t/testpool\ntestpool/media\t/testpool/media\n', availableBytes: 1_099_511_627_776 })
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    assert.equal(detail.statusCode, 200)
    const data = (detail.json() as { data: SmbShareDetail }).data
    assert.deepEqual(data.capacity, { availableBytes: 1_099_511_627_776 })
  })

  it('the AHR detail carries the pool freeBytes as capacity.availableBytes', async () => {
    const s = startSelfService(AHR_SHARE_CONF, { ahr: {} })
    const mock = (s as unknown as { executor: MockExecutor }).executor
    const pools = await readAhrPools(mock)
    const pool = pools.find(p => p.name === 'ahr0')!
    assert.ok(pool.capacity.freeBytes !== null && pool.capacity.freeBytes > 0, 'the fixture pool has free bytes')
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    const data = (detail.json() as { data: SmbShareDetail }).data
    assert.deepEqual(data.capacity, { availableBytes: pool.capacity.freeBytes })
  })

  it('a plain-directory share carries NO capacity (neither ZFS nor AHR underneath)', async () => {
    const scratch = ZFS_SHARE_CONF.replace('/testpool/media', '/srv/scratch')
    const s = startSelfService(scratch)
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    const data = (detail.json() as { data: SmbShareDetail }).data
    assert.equal(data.capacity, undefined)
  })

  // --- Recycle bin (smbsvc.2) -----------------------------------------------
  it('enable writes the recycle keys, the marker, and the composed module; the detail derives purgeDays', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ recycle: { purgeDays: 30 } }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))

    const written = readFileSync(confPath!, 'utf8')
    const stanza = written.slice(written.indexOf('[media]'))
    assert.ok(stanza.includes('\tvfs objects = recycle\n'), written)
    assert.ok(stanza.includes('\trecycle:repository = #recycle\n'), written)
    assert.ok(stanza.includes('\trecycle:keeptree = yes\n'), written)
    assert.ok(stanza.includes('\trecycle:versions = yes\n'), written)
    assert.ok(stanza.includes('\trecycle:touch = yes\n'), written)
    assert.ok(stanza.includes('\t# anas:recycle-purge-days = 30\n'), written)
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    assert.deepEqual((detail.json() as { data: SmbShare }).data.recycle, { purgeDays: 30 })
  })

  it('every purge age round-trips: 7 / 14 / 90 and `null` (never) land in the marker and the read model', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    for (const purgeDays of [7, 14, 90, null] as const) {
      const res = await s.inject({
        method: 'PUT',
        url: '/v1/shares/smb/media',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        payload: JSON.stringify({ recycle: { purgeDays } }),
      })
      assert.equal(res.statusCode, 202)
      const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
      assert.equal(job.status, 'completed', JSON.stringify(job.error))
      const stanza = readFileSync(confPath!, 'utf8').slice(readFileSync(confPath!, 'utf8').indexOf('[media]'))
      assert.ok(stanza.includes(`\t# anas:recycle-purge-days = ${purgeDays === null ? 'never' : purgeDays}\n`), `marker for ${purgeDays}: ${stanza}`)
      const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
      assert.deepEqual((detail.json() as { data: SmbShare }).data.recycle, { purgeDays })
    }
  })

  it('a purge-age change rewrites ONLY the marker line — every other byte stands', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    const first = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ recycle: { purgeDays: 30 } }),
    })
    await waitForJob(s, (first.json() as JobAccepted).job.id)
    const before = readFileSync(confPath!, 'utf8')
    const second = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ recycle: { purgeDays: 90 } }),
    })
    await waitForJob(s, (second.json() as JobAccepted).job.id)
    const after = readFileSync(confPath!, 'utf8')
    assert.equal(after.replace('anas:recycle-purge-days = 90', 'anas:recycle-purge-days = 30'), before)
  })

  it('re-enabling with the same purge age is a byte-identical no-op', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    const payload = JSON.stringify({ recycle: { purgeDays: 14 } })
    const first = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload })
    await waitForJob(s, (first.json() as JobAccepted).job.id)
    const afterFirst = readFileSync(confPath!, 'utf8')
    const second = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload })
    await waitForJob(s, (second.json() as JobAccepted).job.id)
    assert.equal(readFileSync(confPath!, 'utf8'), afterFirst)
  })

  it('disable removes the recycle keys and the marker, byte-identically; #recycle is a filesystem fact ANAS never touches', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    const enable = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload: JSON.stringify({ recycle: { purgeDays: 30 } }) })
    await waitForJob(s, (enable.json() as JobAccepted).job.id)
    const disable = await s.inject({ method: 'PUT', url: '/v1/shares/smb/media', headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' }, payload: JSON.stringify({ recycle: null }) })
    assert.equal(disable.statusCode, 202)
    await waitForJob(s, (disable.json() as JobAccepted).job.id)
    assert.equal(readFileSync(confPath!, 'utf8'), ZFS_SHARE_CONF, 'disable restores the original bytes exactly')
    const detail = await s.inject({ method: 'GET', url: '/v1/shares/smb/media' })
    assert.equal((detail.json() as { data: SmbShare }).data.recycle, undefined)
  })

  it(`recycle enable on a share with a custom vfs objects line is refused 400 with the share named`, async () => {
    const custom = ZFS_SHARE_CONF.replace('\tread only = no\n', '\tread only = no\n\tvfs objects = vfs_fruit_extras\n')
    const s = startSelfService(custom)
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ recycle: { purgeDays: 30 } }),
    })
    assert.equal(res.statusCode, 400)
    assert.match(res.json().error.message, /share 'media' has a custom vfs objects line — remove it before enabling self-service features/)
    assert.ok(!readFileSync(confPath!, 'utf8').includes('recycle:'), 'nothing was written')
  })

  it('a create with recycle enabled writes the full stanza (module, keys, marker) in one go', async () => {
    const s = startSelfService(ZFS_SHARE_CONF)
    const res = await s.inject({
      method: 'POST',
      url: '/v1/shares/smb',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'photos', path: '/srv/photos', recycle: { purgeDays: 14 } }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'completed', JSON.stringify(job.error))
    const written = readFileSync(confPath!, 'utf8')
    assert.ok(written.includes('[photos]'))
    assert.ok(written.includes('\tvfs objects = recycle\n'), written)
    assert.ok(written.includes('\t# anas:recycle-purge-days = 14\n'), written)
  })

  it('a failing testparm rolls the write back byte-identically and fails the job with the sentence', async () => {
    const s = startSelfService(ZFS_SHARE_CONF, { zfsTable: 'testpool\t/testpool\ntestpool/media\t/testpool/media\n' })
    const mock = (s as unknown as { executor: MockExecutor }).executor
    // The gate runs BEFORE the candidate /usr/bin/testparm fixture: register a
    // failure for the candidate temp file specifically. The temp is the config
    // writer's private name (own.5 d): match it by its directory (the config's
    // own) and the writer's temp pattern, not by a fixed name.
    const orig = mock.exec.bind(mock)
    const seen: string[] = []
    mock.exec = async (command: string, args: string[]) => {
      seen.push(command)
      if (command === TESTPARM && args[0] === '-s' && args[1]?.startsWith(join(dir!, '.smb.conf.tmp-')))
        return { stdout: '', stderr: 'Unknown parameter encountered: "vfs objects"', exitCode: 1 }
      return orig(command, args)
    }
    const before = readFileSync(confPath!, 'utf8')
    const res = await s.inject({
      method: 'PUT',
      url: '/v1/shares/smb/media',
      headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
      payload: JSON.stringify({ previousVersions: { enabled: true } }),
    })
    assert.equal(res.statusCode, 202)
    const job = await waitForJob(s, (res.json() as JobAccepted).job.id)
    assert.equal(job.status, 'failed')
    assert.match((job.error as { message: string }).message, /smb.conf failed testparm validation — the change was not applied/)
    assert.equal(readFileSync(confPath!, 'utf8'), before, 'the file stands byte-identical')
    assert.ok(!seen.includes('/usr/bin/systemctl'), 'a rejected candidate never reaches the reload')
  })
})
