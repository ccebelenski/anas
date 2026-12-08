import type { CommandExecutor, ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { smbShares } from '../smb-conf-owner.js'

/**
 * The smb.conf owner's contract (own.10), on real files in a temp directory
 * and a recording executor double. Every code of `ShareChange` is reached on
 * a verb that can answer it, and the file's bytes are asserted after each
 * change: a code that leaves the file wrong is worse than a missing code.
 * The ruled shape (2026-11-27, from /etc/fstab): the owner writes and reloads
 * as one act, and a reload that fails AFTER the write leaves the text in the
 * file — nothing is restored — with the failure carried on `written.reload`.
 */

const TESTPARM = '/usr/bin/testparm'
const SYSTEMCTL = '/usr/bin/systemctl'

const OK = { stdout: '', stderr: '', exitCode: 0 }
const fails = (stderr: string): ExecResult => ({ stdout: '', stderr, exitCode: 1 })

interface Call { command: string, args: string[] }

/** One scripted answer: a result, or a function that may act (edit the file) and answer or throw. */
type Answer = ExecResult | ((call: Call) => Promise<ExecResult>)

/** The executor the route tests script, recording every call and answering by call number. */
function recorder(plan: Answer[] = []): { executor: CommandExecutor, calls: Call[] } {
  const calls: Call[] = []
  const executor: CommandExecutor = {
    async exec(command, args) {
      const call = { command, args }
      calls.push(call)
      const answer = plan[calls.length - 1]
      if (answer === undefined)
        return OK
      return typeof answer === 'function' ? answer(call) : answer
    },
    pipeline: async () => {
      throw new Error('the smb.conf owner runs no pipeline')
    },
    execToStream: async () => {
      throw new Error('the smb.conf owner streams nothing')
    },
  }
  return { executor, calls }
}

/**
 * A share file with one managed share — and one the file holds under a name
 * Samba knows but ANAS does not manage (no `path` line).
 */
const CONF = [
  '[global]',
  '   workgroup = WORKGROUP',
  '',
  '[media]',
  '   path = /tank/media',
  '   read only = no',
  '',
].join('\n')

/** `CONF` with a `[scanner]` section that has no path. */
const CONF_SCANNER = `${CONF}[scanner]\n   comment = an operator keeps this\n`

/** The caller's create-edit: append a stanza (the content is the route's own business). */
const addPhotos = (current: string) => ({ text: `${current}\n[photos]\n   path = /tank/photos\n` })

/** The caller's replace-edit: flip the one flag. */
const setReadOnly = (current: string) => ({ text: current.replace('read only = no', 'read only = yes') })

/** The caller's global-edit: add a comment key to the existing [global]. */
const addGlobalComment = (current: string) => ({ text: current.replace('   workgroup = WORKGROUP', '   workgroup = WORKGROUP\n   comment = anas') })

/** The names the writer or the gate may leave beside the config: none may survive. */
async function tmpFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name.includes('.tmp-'))
}

describe('the smb.conf owner', () => {
  let dir: string
  let confPath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-smb-conf-owner-'))
    confPath = join(dir, 'smb.conf')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  // own.10 moved the revision derivation out of routes/shares-smb.ts
  // (`stanzaRevision` and the [global] spec's own getter). These hashes were
  // computed against main's derivations BEFORE the move, over these exact
  // texts: the owner must answer the same values the route answered before.
  describe('the revision a change is bound to', () => {
    const MERGED = [
      '[media]',
      '   comment = first',
      '',
      '[other]',
      '   path = /tank/other',
      '',
      '[media]',
      '   path = /tank/media',
    ].join('\n')

    const WITH_GLOBAL = [
      '[global]',
      '   workgroup = WORKGROUP',
      '',
      '[media]',
      '   path = /tank/media',
    ].join('\n')

    const NO_GLOBAL = [
      '[media]',
      '   path = /tank/media',
    ].join('\n')

    it('is the stanza\'s own text: pinned for a one-span share, and the item carries the same value', async () => {
      assert.equal(smbShares.revision(CONF, 'media'), '3fd6937a4fe09922e412fe7e9b7e29e2d5806c7a20b921e2ce0455ac12384774')
      await writeFile(confPath, CONF)
      const got = await smbShares.get(confPath, 'media')
      assert.equal(got.code, 'ok')
      if (got.code === 'ok')
        assert.equal(got.item.revision, '3fd6937a4fe09922e412fe7e9b7e29e2d5806c7a20b921e2ce0455ac12384774')
    })

    it('covers EVERY merged section Samba reads under the name, in file order', async () => {
      assert.equal(smbShares.revision(MERGED, 'media'), '0695216e517103c01dccbc60fe12cfb211b56bfe232d6e53ce14fd7622698a7c')
    })

    it('answers null for a gone stanza and for [global] (not a share slot)', async () => {
      assert.equal(smbShares.revision(CONF, 'photos'), null)
      assert.equal(smbShares.revision(CONF, 'global'), null)
      assert.equal(smbShares.revision(CONF, 'GLOBAL'), null)
    })

    it('pins the [global] hash with the section present and absent (the route\'s own fallback, moved)', async () => {
      assert.equal(smbShares.globalRevision(WITH_GLOBAL), '1f31e4865243787329d28520f7c5c9397ad474fd19f6bdc4397a5f2d590778db')
      assert.equal(smbShares.globalRevision(NO_GLOBAL), '67a21744b44bd577e44ce1c0898732d12f7bd6078e98e38e8d5f8dcac40a9146')
    })
  })

  describe('list and get', () => {
    it('list on an absent file is ok with no items', async () => {
      assert.deepEqual(await smbShares.list(confPath), { code: 'ok', items: [] })
    })

    it('lists every share with its revision, from the parser\'s own lister; a pathless section is not a share', async () => {
      await writeFile(confPath, CONF_SCANNER)
      const listed = await smbShares.list(confPath)
      assert.equal(listed.code, 'ok')
      if (listed.code !== 'ok')
        return
      assert.deepEqual(listed.items.map(item => item.section.code === 'share' ? item.section.share.name : '?'), ['media'])
      assert.match(listed.items[0].revision, /^[0-9a-f]{64}$/)
    })

    it('an unreadable file is a code on list and get, never an empty one', async () => {
      await mkdir(confPath)
      const listed = await smbShares.list(confPath)
      assert.equal(listed.code, 'unreadable')
      const got = await smbShares.get(confPath, 'media')
      assert.equal(got.code, 'unreadable')
      if (got.code === 'unreadable') {
        assert.equal(got.path, confPath)
        assert.match(got.reason, /EISDIR/)
      }
    })

    it('get answers absent for a name the file holds no section under', async () => {
      await writeFile(confPath, CONF)
      assert.deepEqual(await smbShares.get(confPath, 'photos'), { code: 'absent' })
    })

    it('get answers a managed share with its section', async () => {
      await writeFile(confPath, CONF)
      const got = await smbShares.get(confPath, 'media')
      assert.equal(got.code, 'ok')
      if (got.code === 'ok' && got.item.section.code === 'share')
        assert.equal(got.item.section.share.path, '/tank/media')
      else
        throw new Error(`expected a share, got ${JSON.stringify(got)}`)
    })

    it('get answers a pathless section as the section it is — never as gone', async () => {
      await writeFile(confPath, CONF_SCANNER)
      const got = await smbShares.get(confPath, 'scanner')
      assert.equal(got.code, 'ok')
      if (got.code !== 'ok')
        throw new Error(`expected ok, got ${JSON.stringify(got)}`)
      assert.deepEqual(got.item.section, { code: 'no-path', name: 'scanner' })
      assert.match(got.item.revision, /^[0-9a-f]{64}$/)
    })
  })

  describe('create', () => {
    it('writes the stanza, runs the gate then the reload, and answers the share it wrote', async () => {
      await writeFile(confPath, CONF)
      const run = recorder()
      const result = await smbShares.create(run.executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(run.calls.map(call => call.command), [TESTPARM, SYSTEMCTL])
      assert.deepEqual(run.calls[1].args, ['reload', 'smbd'])
      assert.deepEqual(result.reload, { ran: true, ok: true, message: '' })
      assert.equal(result.before, null, 'a create replaced nothing')
      assert.equal(result.after.code, 'ok')
      if (result.after.code === 'ok' && result.after.item.section.code === 'share')
        assert.equal(result.after.item.section.share.path, '/tank/photos')
      else
        throw new Error(`expected the new share back, got ${JSON.stringify(result.after)}`)
      assert.equal(await readFile(confPath, 'utf8'), `${CONF}\n[photos]\n   path = /tank/photos\n`)
    })

    it('answers exists for a name the file already shares, and writes nothing', async () => {
      await writeFile(confPath, CONF)
      const run = recorder()
      const result = await smbShares.create(run.executor, confPath, 'media', addPhotos)
      assert.equal(result.code, 'exists')
      if (result.code === 'exists')
        assert.equal(result.item.section.code, 'share')
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), CONF)
    })

    it('answers exists for a name a pathless section holds, and the item says which', async () => {
      await writeFile(confPath, CONF_SCANNER)
      const run = recorder()
      const result = await smbShares.create(run.executor, confPath, 'scanner', addPhotos)
      assert.equal(result.code, 'exists')
      if (result.code === 'exists')
        assert.deepEqual(result.item.section, { code: 'no-path', name: 'scanner' })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), CONF_SCANNER)
    })

    it('answers unchanged, running nothing, when the caller\'s edit produces the file\'s own text', async () => {
      await writeFile(confPath, CONF)
      const run = recorder()
      const result = await smbShares.create(run.executor, confPath, 'photos', current => ({ text: current }))
      assert.deepEqual(result, { code: 'unchanged', item: null })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), CONF)
    })

    it('answers refused with the caller\'s own value and writes nothing', async () => {
      await writeFile(confPath, CONF)
      const refusal = { status: 400, message: 'the account list is quoted' }
      const run = recorder()
      const result = await smbShares.create(run.executor, confPath, 'photos', () => ({ refuse: refusal }))
      assert.deepEqual(result, { code: 'refused', refusal })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), CONF)
    })

    it('testparm rejecting the candidate answers invalid, leaves the bytes, runs no reload and leaves no temp file', async () => {
      await writeFile(confPath, CONF)
      const run = recorder([fails('Unknown parameter encountered: "vfs objects"\n')])
      const result = await smbShares.create(run.executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'invalid')
      if (result.code === 'invalid')
        assert.equal(result.reason, 'Unknown parameter encountered: "vfs objects"')
      assert.deepEqual(run.calls.map(call => call.command), [TESTPARM], 'no systemctl ran')
      assert.equal(await readFile(confPath, 'utf8'), CONF)
      assert.deepEqual(await tmpFiles(dir), [], 'the gate left no temp file')
      assert.equal(existsSync(`${confPath}.bak`), false, 'nothing was backed up or written')
    })

    it('an empty testparm stderr names the exit code', async () => {
      await writeFile(confPath, CONF)
      const result = await smbShares.create(recorder([fails('')]).executor, confPath, 'photos', addPhotos)
      assert.deepEqual(result, { code: 'invalid', reason: 'testparm exited with code 1' })
    })

    it('a reload that exits 1 leaves the written text in the file and carries the reason', async () => {
      await writeFile(confPath, CONF)
      const run = recorder([OK, fails('Job for smbd.service failed.\n')])
      const result = await smbShares.create(run.executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(result.reload, { ran: true, ok: false, message: 'Job for smbd.service failed.' })
      assert.ok((await readFile(confPath, 'utf8')).includes('[photos]'), 'the written text STAYS')
    })

    it('a reload that exits 1 with no stderr names the exit code', async () => {
      await writeFile(confPath, CONF)
      const result = await smbShares.create(recorder([OK, fails('')]).executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.equal(result.reload.message, 'systemctl reload smbd exited with code 1')
    })

    it('a reload that cannot be started is answered, not raised — the text still stays', async () => {
      await writeFile(confPath, CONF)
      const run = recorder([OK, async () => {
        throw new Error('spawn /usr/bin/systemctl EAGAIN')
      }])
      const result = await smbShares.create(run.executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(result.reload, { ran: false, ok: false, message: 'spawn /usr/bin/systemctl EAGAIN' })
      assert.ok((await readFile(confPath, 'utf8')).includes('[photos]'), 'the written text STAYS')
    })

    it('a testparm that cannot be STARTED is write-failed, never invalid', async () => {
      await writeFile(confPath, CONF)
      const run = recorder([async () => {
        throw new Error('spawn /usr/bin/testparm ENOENT')
      }])
      const result = await smbShares.create(run.executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.equal(result.reason, 'spawn /usr/bin/testparm ENOENT')
      assert.deepEqual(run.calls.map(call => call.command), [TESTPARM], 'no reload for a gate that never answered')
      assert.equal(await readFile(confPath, 'utf8'), CONF)
      assert.deepEqual(await tmpFiles(dir), [], 'the gate left no temp file')
      assert.equal(existsSync(`${confPath}.bak`), false, 'nothing was backed up or written')
    })

    it('answers write-failed when the gate\'s temp copy cannot be written (parent a regular file), leaving nothing', async () => {
      const plain = join(dir, 'plainfile')
      await writeFile(plain, 'x')
      const result = await smbShares.create(recorder().executor, join(plain, 'smb.conf'), 'photos', addPhotos)
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.match(result.reason, /ENOTDIR/)
      assert.equal(await readFile(plain, 'utf8'), 'x', 'the regular file keeps its bytes')
      assert.deepEqual(await tmpFiles(dir), [], 'no temp file beside it')
    })

    it('answers write-failed when the parent directory is missing, and does not create it', async () => {
      const parent = join(dir, 'gone')
      const result = await smbShares.create(recorder().executor, join(parent, 'smb.conf'), 'photos', addPhotos)
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.match(result.reason, /ENOENT/)
      assert.equal(existsSync(parent), false, 'the missing parent was not created')
    })

    it('answers backup-failed and refuses the edit when the recovery copy cannot be written', async () => {
      await writeFile(confPath, CONF)
      await mkdir(`${confPath}.bak`)
      const result = await smbShares.create(recorder().executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'backup-failed')
      if (result.code === 'backup-failed') {
        assert.equal(result.backup, `${confPath}.bak`)
        assert.notEqual(result.reason, '')
      }
      assert.equal(await readFile(confPath, 'utf8'), CONF, 'nothing was changed')
    })

    // The config writer hashes the file before and after the transform and
    // refuses when they differ. A symlink whose target yields a fresh UUID on
    // every read makes that second look at the file differ by construction.
    it('answers conflict when the file changes under the writer, and writes nothing', async () => {
      await symlink('/proc/sys/kernel/random/uuid', confPath)
      const result = await smbShares.create(recorder().executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'conflict')
      assert.equal(await readlink(confPath), '/proc/sys/kernel/random/uuid', 'the file was not written over')
      assert.equal(existsSync(`${confPath}.bak`), false)
      assert.deepEqual(await tmpFiles(dir), [], 'the gate left no temp file')
    })

    it('answers unreadable for a file that is there and cannot be read', async () => {
      await mkdir(confPath)
      const result = await smbShares.create(recorder().executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'unreadable')
      if (result.code === 'unreadable')
        assert.equal(result.path, confPath)
    })
  })

  describe('replace', () => {
    it('applies the caller\'s edit between the gate and the reload, and answers before and after', async () => {
      await writeFile(confPath, CONF)
      const first = await smbShares.get(confPath, 'media')
      if (first.code !== 'ok')
        throw new Error('the fixture must share media')
      const run = recorder()
      const result = await smbShares.replace(run.executor, confPath, 'media', setReadOnly)
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(run.calls.map(call => call.command), [TESTPARM, SYSTEMCTL])
      assert.equal(result.before?.revision, first.item.revision, 'before is the stanza the edit replaced')
      assert.equal(result.after.code, 'ok')
      if (result.after.code === 'ok' && result.after.item.section.code === 'share') {
        assert.equal(result.after.item.section.share.readOnly, true)
        assert.notEqual(result.after.item.revision, first.item.revision)
      }
      else {
        throw new Error(`expected the share back, got ${JSON.stringify(result.after)}`)
      }
      assert.equal(await readFile(confPath, 'utf8'), CONF.replace('read only = no', 'read only = yes'))
    })

    it('answers unchanged, running the executor ZERO times, when the edit moves nothing', async () => {
      await writeFile(confPath, CONF)
      const run = recorder()
      const result = await smbShares.replace(run.executor, confPath, 'media', current => ({ text: current }))
      assert.equal(result.code, 'unchanged')
      if (result.code === 'unchanged' && result.item?.section.code !== 'share')
        throw new Error('the unchanged item must be the share')
      assert.deepEqual(run.calls, [], 'no gate, no reload: a save that changes nothing does nothing')
      assert.equal(await readFile(confPath, 'utf8'), CONF)
    })

    it('answers absent for a name the file holds no section under', async () => {
      await writeFile(confPath, CONF)
      const result = await smbShares.replace(recorder().executor, confPath, 'photos', setReadOnly)
      assert.deepEqual(result, { code: 'absent', section: { code: 'absent' } })
    })

    it('answers absent WITH the pathless section for a section ANAS does not manage', async () => {
      await writeFile(confPath, CONF_SCANNER)
      const run = recorder()
      const result = await smbShares.replace(run.executor, confPath, 'scanner', setReadOnly)
      assert.deepEqual(result, { code: 'absent', section: { code: 'no-path', name: 'scanner' } })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), CONF_SCANNER)
    })

    it('answers changed with the current item, and writes nothing, when the revision is not the file\'s', async () => {
      await writeFile(confPath, CONF)
      const first = await smbShares.get(confPath, 'media')
      if (first.code !== 'ok')
        throw new Error('the fixture must share media')
      const now = CONF.replace('read only = no', 'browseable = yes')
      await writeFile(confPath, now)
      const run = recorder()
      const result = await smbShares.replace(run.executor, confPath, 'media', setReadOnly, { ifRevision: first.item.revision })
      assert.equal(result.code, 'changed')
      if (result.code === 'changed') {
        assert.notEqual(result.item?.revision, first.item.revision)
        assert.equal(result.item?.revision, smbShares.revision(now, 'media'))
      }
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), now)
    })

    // The first read is a snapshot; the WRITE happens later, under the config
    // writer's lock. A change that lands between them is checked against the
    // file the writer actually holds.
    it('a replace whose stanza moves while the write waits answers changed with the item now in the file', async () => {
      await writeFile(confPath, CONF)
      const first = await smbShares.get(confPath, 'media')
      if (first.code !== 'ok')
        throw new Error('the fixture must share media')
      const moved = CONF.replace('   path = /tank/media', '   path = /tank/media\n   comment = hand edit')
      const run = recorder()
      const result = await smbShares.replace(run.executor, confPath, 'media', setReadOnly, {
        ifRevision: first.item.revision,
        onStep: (step) => {
          if (step === 'writing')
            writeFileSync(confPath, moved)
        },
      })
      assert.equal(result.code, 'changed')
      if (result.code === 'changed')
        assert.notEqual(result.item?.revision, first.item.revision)
      assert.deepEqual(run.calls, [], 'nothing ran: the gate never saw a candidate')
      assert.equal(await readFile(confPath, 'utf8'), moved, 'the bytes the test left are the bytes on disk')
    })

    it('answers refused with the caller\'s value — the quoted-list twin of the route gate', async () => {
      await writeFile(confPath, CONF)
      const refusal = { status: 400, message: 'ANAS does not edit a quoted valid users line' }
      const run = recorder()
      const result = await smbShares.replace(run.executor, confPath, 'media', () => ({ refuse: refusal }))
      assert.deepEqual(result, { code: 'refused', refusal })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), CONF)
    })

    it('testparm rejecting the candidate leaves the bytes and runs no reload', async () => {
      await writeFile(confPath, CONF)
      const run = recorder([fails('Load failed!\n')])
      const result = await smbShares.replace(run.executor, confPath, 'media', setReadOnly)
      assert.deepEqual(result, { code: 'invalid', reason: 'Load failed!' })
      assert.deepEqual(run.calls.map(call => call.command), [TESTPARM])
      assert.equal(await readFile(confPath, 'utf8'), CONF)
      assert.deepEqual(await tmpFiles(dir), [])
    })

    it('a reload that fails after the write leaves the written text in the file', async () => {
      await writeFile(confPath, CONF)
      const run = recorder([OK, fails('Job for smbd.service failed.\n')])
      const result = await smbShares.replace(run.executor, confPath, 'media', setReadOnly)
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.reload.ok, false)
      assert.equal(await readFile(confPath, 'utf8'), CONF.replace('read only = no', 'read only = yes'))
    })
  })

  describe('remove', () => {
    it('removes the stanza, reloads, and answers the gone slot with the removed item as before', async () => {
      await writeFile(confPath, CONF)
      const first = await smbShares.get(confPath, 'media')
      if (first.code !== 'ok')
        throw new Error('the fixture must share media')
      const run = recorder()
      const result = await smbShares.remove(run.executor, confPath, 'media')
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(run.calls.map(call => call.command), [TESTPARM, SYSTEMCTL])
      assert.equal(result.before?.revision, first.item.revision)
      assert.deepEqual(result.after, { code: 'absent' })
      const left = await readFile(confPath, 'utf8')
      assert.ok(!left.includes('[media]'), 'the stanza is gone')
      assert.ok(left.includes('workgroup = WORKGROUP'), 'the rest of the file stands')
    })

    it('answers absent for a name the file holds no section under', async () => {
      await writeFile(confPath, CONF)
      assert.deepEqual(await smbShares.remove(recorder().executor, confPath, 'photos'), { code: 'absent', section: { code: 'absent' } })
    })

    it('answers absent WITH the pathless section: an unmanaged section is nothing to remove', async () => {
      await writeFile(confPath, CONF_SCANNER)
      const run = recorder()
      const result = await smbShares.remove(run.executor, confPath, 'scanner')
      assert.deepEqual(result, { code: 'absent', section: { code: 'no-path', name: 'scanner' } })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), CONF_SCANNER)
    })

    it('answers changed, and removes nothing, when the revision is not the file\'s', async () => {
      await writeFile(confPath, CONF)
      const first = await smbShares.get(confPath, 'media')
      if (first.code !== 'ok')
        throw new Error('the fixture must share media')
      const edited = CONF.replace('   read only = no', '   read only = no\n   comment = hand edit')
      await writeFile(confPath, edited)
      const run = recorder()
      const result = await smbShares.remove(run.executor, confPath, 'media', { ifRevision: first.item.revision })
      assert.equal(result.code, 'changed')
      assert.deepEqual(run.calls, [], 'nothing ran')
      assert.equal(await readFile(confPath, 'utf8'), edited, 'the stanza survives as the operator left it')
    })

    it('a remove whose stanza moves while the write waits answers changed with the item now in the file', async () => {
      await writeFile(confPath, CONF)
      const first = await smbShares.get(confPath, 'media')
      if (first.code !== 'ok')
        throw new Error('the fixture must share media')
      const moved = CONF.replace('   path = /tank/media', '   path = /tank/moved')
      const run = recorder()
      const result = await smbShares.remove(run.executor, confPath, 'media', {
        ifRevision: first.item.revision,
        onStep: (step) => {
          if (step === 'writing')
            writeFileSync(confPath, moved)
        },
      })
      assert.equal(result.code, 'changed')
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), moved)
    })

    it('a reload that fails after the remove leaves the removal in the file', async () => {
      await writeFile(confPath, CONF)
      const run = recorder([OK, fails('Job for smbd.service failed.\n')])
      const result = await smbShares.remove(run.executor, confPath, 'media')
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.equal(result.reload.ok, false)
      assert.ok(!(await readFile(confPath, 'utf8')).includes('[media]'), 'the remove STAYS')
    })
  })

  describe('replaceGlobal', () => {
    it('applies the caller\'s edit to [global], gated and reloaded', async () => {
      await writeFile(confPath, CONF)
      const run = recorder()
      const result = await smbShares.replaceGlobal(run.executor, confPath, addGlobalComment)
      // `written` carries only the reload: no ShareItem spells `[global]`, so
      // no answer carries one, and a write of the stanza is reported by its
      // reload alone — the global facts read back through `globalRevision`
      // on the text, never as a share slot (`get` answers `absent` for
      // `[global]` even though the stanza is there).
      assert.deepEqual(result, { code: 'written', reload: { ran: true, ok: true, message: '' } })
      assert.deepEqual(run.calls.map(call => call.command), [TESTPARM, SYSTEMCTL])
      assert.equal(await readFile(confPath, 'utf8'), CONF.replace('   workgroup = WORKGROUP', '   workgroup = WORKGROUP\n   comment = anas'))
    })

    it('answers unchanged, running nothing, when the edit moves nothing', async () => {
      await writeFile(confPath, CONF)
      const run = recorder()
      assert.deepEqual(await smbShares.replaceGlobal(run.executor, confPath, current => ({ text: current })), { code: 'unchanged' })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), CONF)
    })

    it('answers unchanged for a file that holds no [global] section', async () => {
      const NO_GLOBAL = '[media]\n   path = /tank/media\n'
      await writeFile(confPath, NO_GLOBAL)
      const run = recorder()
      assert.deepEqual(await smbShares.replaceGlobal(run.executor, confPath, current => ({ text: current })), { code: 'unchanged' })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), NO_GLOBAL)
    })

    it('answers changed with the [global] revision the file holds now when the bound revision moved', async () => {
      await writeFile(confPath, CONF)
      const bound = smbShares.globalRevision(CONF)
      const now = CONF.replace('   workgroup = WORKGROUP', '   workgroup = OTHER')
      await writeFile(confPath, now)
      const run = recorder()
      const result = await smbShares.replaceGlobal(run.executor, confPath, addGlobalComment, { ifRevision: bound })
      assert.deepEqual(result, { code: 'changed', revision: smbShares.globalRevision(now) })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(confPath, 'utf8'), now)
    })

    it('a [global] section that appears while the write waits answers changed against a revision bound to its absence', async () => {
      const NO_GLOBAL = '[media]\n   path = /tank/media\n'
      await writeFile(confPath, NO_GLOBAL)
      const bound = smbShares.globalRevision(NO_GLOBAL)
      const run = recorder()
      const result = await smbShares.replaceGlobal(run.executor, confPath, current => ({ text: `${current}\n[global]\n   workgroup = late\n` }), {
        ifRevision: bound,
        onStep: (step) => {
          if (step === 'writing')
            writeFileSync(confPath, `${NO_GLOBAL}\n[global]\n   workgroup = hand\n`)
        },
      })
      assert.deepEqual(result, { code: 'changed', revision: smbShares.globalRevision(`${NO_GLOBAL}\n[global]\n   workgroup = hand\n`) })
      assert.deepEqual(run.calls, [])
      assert.ok((await readFile(confPath, 'utf8')).includes('workgroup = hand'))
    })

    it('testparm rejecting the candidate leaves the bytes and runs no reload', async () => {
      await writeFile(confPath, CONF)
      const run = recorder([fails('Load failed!\n')])
      assert.deepEqual(await smbShares.replaceGlobal(run.executor, confPath, addGlobalComment), { code: 'invalid', reason: 'Load failed!' })
      assert.deepEqual(run.calls.map(call => call.command), [TESTPARM])
      assert.equal(await readFile(confPath, 'utf8'), CONF)
      assert.deepEqual(await tmpFiles(dir), [])
    })

    it('a reload that fails after the write leaves the written text in the file', async () => {
      await writeFile(confPath, CONF)
      const run = recorder([OK, fails('Job for smbd.service failed.\n')])
      const result = await smbShares.replaceGlobal(run.executor, confPath, addGlobalComment)
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.equal(result.reload.ok, false)
      assert.ok((await readFile(confPath, 'utf8')).includes('comment = anas'), 'the written text STAYS')
    })
  })

  // own.12d c: the config writer's symlink rule is every file's rule.
  describe('the symlink rule', () => {
    it('edits a link to a file in another directory: the link stays a link, the target holds the new stanza', async () => {
      const real = join(dir, 'real')
      await mkdir(real)
      const target = join(real, 'smb.conf')
      await writeFile(target, CONF)
      await symlink(target, confPath)
      const result = await smbShares.create(recorder().executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'written')
      assert.equal((await lstat(confPath)).isSymbolicLink(), true, 'the link was not replaced by a regular file')
      assert.ok((await readFile(target, 'utf8')).includes('[photos]'), 'the target was edited')
      assert.equal(existsSync(`${confPath}.bak`), false, 'the backup sits beside the target, not beside the link')
      assert.equal(await readFile(`${target}.bak`, 'utf8'), CONF, 'the recovery copy is the target\'s')
      assert.deepEqual(await tmpFiles(dir), [])
    })

    it('a dangling link is never written, and the answer names the link', async () => {
      const real = join(dir, 'real')
      await mkdir(real)
      const target = join(real, 'missing')
      await symlink(target, confPath)
      const result = await smbShares.create(recorder().executor, confPath, 'photos', addPhotos)
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.ok(result.reason.includes(confPath), `the reason names the link (got ${result.reason})`)
      assert.equal(existsSync(target), false, 'nothing appeared at the link target')
      assert.deepEqual(await tmpFiles(dir), [])
    })
  })
})
