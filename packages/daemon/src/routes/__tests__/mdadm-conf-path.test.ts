import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createServer } from '../../server.js'
import { mdadmFile } from '../../services/mdadm-conf-file.js'

/**
 * One mdadm.conf per process (own.11 review 1, R-1/R-9): under the server
 * EVERY door that reads the conf passes the server's ONE resolved path. In
 * mock mode with ANAS_MDADM_CONF unset that path is the throwaway copy, never
 * the node's `/etc/mdadm/mdadm.conf` — a door that leaves the path out reads
 * a different file than the door beside it, and a mock/test sees two truths.
 *
 * The second half is the Mounts AHR gate with the env unset: a pinned pool is
 * refused with the existing AHR sentence, an unreadable conf with its own
 * sentence and the fstab untouched, and an absent conf reads as empty.
 */

const H = { 'x-anas-user': 'root@pam', 'x-anas-user-uid': '0', 'x-anas-privileges': 'Sys.Audit,Sys.Modify', 'x-anas-request-id': '11111111-2222-4333-8444-555555555555' }
const enc = encodeURIComponent
const FIX = join(import.meta.dirname, '../../fixtures/mounts/storage.cfg')
const FSTAB = '/dev/tank/tank-vol /srv/tank-data btrfs nofail,subvol=@data 0 0\n/dev/foo/foo-vol /mnt/foo btrfs nofail 0 0\n'
const AHR = `Mount '/srv/tank-data' is an ANAS Hybrid RAID (AHR) pool — manage it from the Hybrid RAID view, not the Mounts feature`

/** The conf path every door must name — the server's own mock resolution, env unset. */
const MOCK_CONF = join(tmpdir(), `anas-mock-mdadm-${process.pid}.conf`)

describe('one mdadm.conf path under the server (R-1)', () => {
  const origRead = mdadmFile.read
  let seen: string[]
  let server: ReturnType<typeof createServer>

  beforeEach(async () => {
    await rm(MOCK_CONF, { recursive: true, force: true })
    delete process.env.ANAS_MDADM_CONF
    seen = []
    const read = origRead
    ;(mdadmFile as { read: typeof origRead }).read = async (p: string) => {
      seen.push(p)
      return read(p)
    }
    server = createServer({ mock: true, logger: false })
    await server.ready()
  })

  afterEach(async () => {
    ;(mdadmFile as { read: typeof origRead }).read = origRead
    await server.close()
    await rm(MOCK_CONF, { recursive: true, force: true })
    delete process.env.ANAS_MDADM_CONF
  })

  async function door(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object): Promise<string[]> {
    seen.length = 0
    await server.inject({ method, url, headers: H, ...(payload ? { payload } : {}) })
    return [...new Set(seen)]
  }

  it('every door reads the server\'s one path, env unset', async () => {
    const paths = [
      ...await door('GET', '/v1/mounts'),
      ...await door('DELETE', `/v1/mounts/${enc('/mnt/foo')}`),
      ...await door('GET', '/v1/status'),
      ...await door('GET', '/v1/ahr'),
      ...await door('POST', '/v1/ahr/tank/expand/plan', { addDisks: [] }),
      ...await door('POST', '/v1/ahr/tank/spare', { diskId: 'x' }),
      ...await door('POST', '/v1/ahr', { name: 'zz', disks: [] }),
      ...await door('DELETE', '/v1/ahr/tank'),
    ]
    assert.deepEqual([...new Set(paths)], [MOCK_CONF], `one file per process, saw ${[...new Set(paths)].join(' | ')}`)
  })

  // own.11 review 2, F-4: the share detail's free-space read resolves the
  // share's path onto an AHR pool. The door must ANSWER (a door refused before
  // it reads anything proves nothing) and must read the one path.
  it('the SMB share detail of a share on an AHR pool reads the one path', async () => {
    await server.close()
    const dir = await mkdtemp(join(tmpdir(), 'anas-md1-smb-'))
    try {
      process.env.ANAS_FSTAB_PATH = join(dir, 'fstab')
      await writeFile(join(dir, 'fstab'), '/dev/ahr0/ahr0-vol /mnt/anas-ahr/ahr0 btrfs nofail,subvol=@data 0 0\n')
      process.env.SMB_CONF_PATH = join(dir, 'smb.conf')
      await writeFile(join(dir, 'smb.conf'), '[global]\n   workgroup = WORKGROUP\n\n[ahrshare]\n   path = /mnt/anas-ahr/ahr0\n   read only = no\n')
      server = createServer({ mock: true, logger: false })
      await server.ready()
      seen.length = 0
      const res = await server.inject({ method: 'GET', url: '/v1/shares/smb/ahrshare', headers: H })
      assert.equal(res.statusCode, 200)
      assert.deepEqual([...new Set(seen)], [MOCK_CONF], `saw ${[...new Set(seen)].join(' | ')}`)
    }
    finally {
      delete process.env.ANAS_FSTAB_PATH
      delete process.env.SMB_CONF_PATH
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('the Mounts AHR gate with the env unset (R-9)', () => {
  let dir: string
  let fstab: string
  let server: ReturnType<typeof createServer>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-md1-gate-'))
    fstab = join(dir, 'fstab')
    await writeFile(fstab, FSTAB)
    process.env.ANAS_FSTAB_PATH = fstab
    process.env.ANAS_CREDS_DIR = join(dir, 'creds')
    process.env.ANAS_STORAGE_CFG = FIX
    delete process.env.ANAS_MDADM_CONF
    await rm(MOCK_CONF, { recursive: true, force: true })
    server = createServer({ mock: true, logger: false })
    await server.ready()
  })

  afterEach(async () => {
    await server.close()
    await rm(dir, { recursive: true, force: true })
    await rm(MOCK_CONF, { recursive: true, force: true })
    delete process.env.ANAS_FSTAB_PATH
    delete process.env.ANAS_CREDS_DIR
    delete process.env.ANAS_STORAGE_CFG
    delete process.env.ANAS_MDADM_CONF
  })

  const msg = (r: { json: () => unknown }) => (r.json() as { error: { message: string } }).error.message

  it('a pinned pool: DELETE / PUT / unmount / disable refused with the AHR sentence', async () => {
    await writeFile(MOCK_CONF, 'ARRAY /dev/md/tank-r1 metadata=1.2 UUID=aaaaaaaa:bbbbbbbb:cccccccc:dddddddd\n')
    for (const [method, url, payload] of [
      ['DELETE', `/v1/mounts/${enc('/srv/tank-data')}`, undefined],
      ['PUT', `/v1/mounts/${enc('/srv/tank-data')}`, { options: { ro: true } }],
      ['POST', `/v1/mounts/${enc('/srv/tank-data')}/state`, { action: 'unmount' }],
      ['POST', `/v1/mounts/${enc('/srv/tank-data')}/state`, { action: 'disable' }],
    ] as const) {
      const headers = payload === undefined ? H : { ...H, 'content-type': 'application/json' }
      const r = await server.inject({ method, url, headers, ...(payload ? { payload } : {}) })
      assert.equal(r.statusCode, 400)
      assert.equal(msg(r), AHR)
    }
    assert.equal(await readFile(fstab, 'utf8'), FSTAB)
  })

  it('an unreadable conf: its own sentence, fstab byte-identical', async () => {
    await mkdir(MOCK_CONF)
    const r = await server.inject({ method: 'DELETE', url: `/v1/mounts/${enc('/srv/tank-data')}`, headers: H })
    assert.equal(r.statusCode, 400)
    assert.equal(msg(r), `mdadm.conf is unreadable (${MOCK_CONF}) — '/srv/tank-data' cannot be checked against the Hybrid RAID pools, so the change is refused until it can be read`)
    assert.equal(await readFile(fstab, 'utf8'), FSTAB)
    const list = await server.inject({ method: 'GET', url: '/v1/mounts' })
    assert.equal(list.statusCode, 200)
  })

  it('an absent conf reads as empty', async () => {
    const r = await server.inject({ method: 'DELETE', url: `/v1/mounts/${enc('/srv/tank-data')}`, headers: H })
    await writeFile(MOCK_CONF, '')
    const r2 = await server.inject({ method: 'DELETE', url: `/v1/mounts/${enc('/srv/tank-data')}`, headers: H })
    assert.equal(msg(r), msg(r2))
    assert.equal(await readFile(fstab, 'utf8'), FSTAB)
  })

  it('production resolution (no mock, env unset) is the node default', () => {
    assert.equal(mdadmFile.resolvedPath({ mockPath: undefined }), '/etc/mdadm/mdadm.conf')
  })
})
