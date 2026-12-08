import type { NfsClient } from '@anas/shared'
import type { CommandExecutor, ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { nfsExports } from '../exports-owner.js'

/**
 * The /etc/exports owner's contract (own.8), on real files in a temp
 * directory and a recording executor double. Every code of
 * `ExportChange` and of `RestoreReport` is reached, and the file's bytes are
 * asserted after each change: a code that leaves the file wrong is worse than
 * a missing code.
 */

const EXPORTFS = '/usr/sbin/exportfs'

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
      throw new Error('the exports owner runs no pipeline')
    },
    execToStream: async () => {
      throw new Error('the exports owner streams nothing')
    },
  }
  return { executor, calls }
}

const client = (spec: string, options: string[]): NfsClient => ({ spec, options })

describe('the /etc/exports owner', () => {
  let dir: string
  let exportsPath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-exports-owner-'))
    exportsPath = join(dir, 'exports')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('list and get', () => {
    it('list on an absent file is ok with no items', async () => {
      assert.deepEqual(await nfsExports.list(exportsPath), { code: 'ok', items: [] })
    })

    it('list carries one item per path, every line, and one revision', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n/srv/b 10.0.0.1(ro)\n/srv/a 10.0.0.2(rw)\n')
      const listed = await nfsExports.list(exportsPath)
      assert.equal(listed.code, 'ok')
      if (listed.code !== 'ok')
        return
      assert.deepEqual(listed.items.map(item => item.export.path), ['/srv/a', '/srv/b'])
      assert.deepEqual(listed.items[0].entries, [
        { line: 1, clients: [client('*', ['rw'])] },
        { line: 3, clients: [client('10.0.0.2', ['rw'])] },
      ])
      assert.deepEqual(listed.items[0].export.clients, [client('*', ['rw']), client('10.0.0.2', ['rw'])])
      assert.match(listed.items[0].revision, /^[0-9a-f]{64}$/)
    })

    it('an unreadable file is a code on list and get, never an empty one', async () => {
      await mkdir(exportsPath)
      const listed = await nfsExports.list(exportsPath)
      assert.equal(listed.code, 'unreadable')
      const got = await nfsExports.get(exportsPath, '/srv/a')
      assert.equal(got.code, 'unreadable')
    })

    it('get answers absent for a path the file does not export', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      assert.deepEqual(await nfsExports.get(exportsPath, '/srv/elsewhere'), { code: 'absent' })
    })

    it('a line written `/srv/a/` is found, read, replaced and removed as `/srv/a` and as `/srv/a/`, with ONE revision', async () => {
      await writeFile(exportsPath, '/srv/a/ *(rw,sync)\n')
      const bare = await nfsExports.get(exportsPath, '/srv/a')
      const slash = await nfsExports.get(exportsPath, '/srv/a/')
      assert.equal(bare.code, 'ok')
      assert.equal(slash.code, 'ok')
      if (bare.code !== 'ok' || slash.code !== 'ok')
        return
      assert.deepEqual(bare.item.entries.map(entry => entry.line), [1])
      assert.deepEqual(slash.item.entries.map(entry => entry.line), [1])
      assert.equal(bare.item.revision, slash.item.revision, 'one export, one revision')

      const replaced = await nfsExports.replace(recorder().executor, exportsPath, '/srv/a', {
        path: '/srv/a',
        clients: [client('10.0.0.0/8', ['rw'])],
      })
      assert.equal(replaced.code, 'written')
      // fold2 step 1: a replace changes the client list only — the line keeps
      // the name it spells, never the URL's spelling.
      assert.equal(await readFile(exportsPath, 'utf8'), '/srv/a/ 10.0.0.0/8(rw)\n')

      const afterReplace = await nfsExports.get(exportsPath, '/srv/a/')
      assert.equal(afterReplace.code, 'ok')

      const removed = await nfsExports.remove(recorder().executor, exportsPath, '/srv/a/')
      assert.equal(removed.code, 'written')
      if (removed.code === 'written')
        assert.deepEqual(removed.after, { code: 'absent' })
      assert.equal(await readFile(exportsPath, 'utf8'), '')
    })
  })

  describe('create', () => {
    it('writes the line after the baseline, reloads, and answers the export it wrote', async () => {
      const before = '# keep me\n/srv/a *(rw)\n'
      await writeFile(exportsPath, before)
      const run = recorder()
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('10.0.0.0/8', ['ro'])] })
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(run.calls.map(call => [call.command, ...call.args]), [[EXPORTFS, '-ra'], [EXPORTFS, '-ra']])
      assert.equal(result.reload.ran, true)
      assert.equal(result.reload.ok, true)
      assert.equal(result.after.code, 'ok')
      if (result.after.code !== 'ok')
        return
      assert.deepEqual(result.after.item.entries.map(entry => entry.line), [3])
      assert.deepEqual(result.after.item.export, { path: '/srv/b', clients: [client('10.0.0.0/8', ['ro'])] })
      assert.equal(await readFile(exportsPath, 'utf8'), `${before}/srv/b 10.0.0.0/8(ro)\n`)
    })

    it('answers exists for a path the file already exports, and writes nothing', async () => {
      const before = '/srv/a/ *(rw)\n'
      await writeFile(exportsPath, before)
      const run = recorder()
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/a', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'exists')
      if (result.code === 'exists')
        assert.deepEqual(result.item.entries.map(entry => entry.line), [1])
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(exportsPath, 'utf8'), before)
    })

    it('answers unreadable for a file that is there and cannot be read', async () => {
      await mkdir(exportsPath)
      const result = await nfsExports.create(recorder().executor, exportsPath, { path: '/srv/a', clients: [client('*', ['rw'])] })
      assert.equal(result.code, 'unreadable')
      if (result.code === 'unreadable')
        assert.equal(result.path, exportsPath)
    })

    it('answers backup-failed and refuses the edit when the recovery copy cannot be written', async () => {
      const before = '/srv/a *(rw)\n'
      await writeFile(exportsPath, before)
      await mkdir(`${exportsPath}.bak`)
      const result = await nfsExports.create(recorder().executor, exportsPath, { path: '/srv/b', clients: [client('*', ['rw'])] })
      assert.equal(result.code, 'backup-failed')
      if (result.code === 'backup-failed') {
        assert.equal(result.backup, `${exportsPath}.bak`)
        assert.notEqual(result.reason, '')
      }
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'nothing was changed')
    })

    // The config writer hashes the file before and after the transform and
    // refuses when they differ. A symlink whose target yields a fresh UUID on
    // every read makes that second look at the file differ by construction.
    it('answers conflict when the file changes under the writer, and writes nothing', async () => {
      await symlink('/proc/sys/kernel/random/uuid', exportsPath)
      const result = await nfsExports.create(recorder().executor, exportsPath, { path: '/srv/a', clients: [client('*', ['rw'])] })
      assert.equal(result.code, 'conflict')
      assert.equal(await readlink(exportsPath), '/proc/sys/kernel/random/uuid', 'the file was not written over')
      assert.equal(existsSync(`${exportsPath}.bak`), false)
    })
  })

  describe('replace', () => {
    it('answers unchanged, runs the executor ZERO times and leaves the bytes alone when the clients are the entry\'s own', async () => {
      const before = '# note\n/srv/a 10.0.0.0/8(rw,sync) # trailing\n'
      await writeFile(exportsPath, before)
      const run = recorder()
      const result = await nfsExports.replace(run.executor, exportsPath, '/srv/a', {
        path: '/srv/a',
        clients: [client('10.0.0.0/8', ['rw', 'sync'])],
      })
      assert.equal(result.code, 'unchanged')
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(exportsPath, 'utf8'), before)
    })

    it('answers absent for a path the file does not export', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      const result = await nfsExports.replace(recorder().executor, exportsPath, '/srv/b', { path: '/srv/b', clients: [client('*', ['rw'])] })
      assert.equal(result.code, 'absent')
    })

    it('answers duplicated with every line, and writes nothing, for a path on more than one line', async () => {
      const before = '/srv/a *(rw)\n/srv/b *(ro)\n/srv/a/ 10.0.0.1(ro)\n'
      await writeFile(exportsPath, before)
      const run = recorder()
      const result = await nfsExports.replace(run.executor, exportsPath, '/srv/a', { path: '/srv/a', clients: [client('*', ['rw'])] })
      assert.equal(result.code, 'duplicated')
      if (result.code === 'duplicated')
        assert.deepEqual(result.lines, [1, 3])
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(exportsPath, 'utf8'), before)
    })

    it('answers changed with the current export, and writes nothing, when the revision is not the file\'s', async () => {
      await writeFile(exportsPath, '/srv/a 10.0.0.1(rw)\n')
      const first = await nfsExports.get(exportsPath, '/srv/a')
      if (first.code !== 'ok')
        throw new Error('the fixture must export /srv/a')
      // Someone else moves the entry on before the change is applied.
      const now = '/srv/a 10.0.0.9(ro)\n'
      await writeFile(exportsPath, now)
      const run = recorder()
      const result = await nfsExports.replace(run.executor, exportsPath, '/srv/a', { path: '/srv/a', clients: [client('*', ['rw'])] }, { ifRevision: first.item.revision })
      assert.equal(result.code, 'changed')
      if (result.code === 'changed') {
        assert.deepEqual(result.item?.export, { path: '/srv/a', clients: [client('10.0.0.9', ['ro'])] })
        assert.notEqual(result.item?.revision, first.item.revision)
      }
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(exportsPath, 'utf8'), now)
    })

    // The first read is a snapshot; the WRITE happens later, under the config
    // writer's lock. A change that lands between them (while the baseline
    // reload runs) is checked against the file the writer actually holds.
    it('a replace whose entry moves while the baseline reloads answers changed with the item now in the file, writing nothing', async () => {
      await writeFile(exportsPath, '/srv/a 10.0.0.1(rw)\n')
      const first = await nfsExports.get(exportsPath, '/srv/a')
      if (first.code !== 'ok')
        throw new Error('the fixture must export /srv/a')
      const moved = '/srv/a/ 10.0.0.9(ro)\n'
      const run = recorder()
      const result = await nfsExports.replace(run.executor, exportsPath, '/srv/a', { path: '/srv/a', clients: [client('*', ['rw'])] }, {
        ifRevision: first.item.revision,
        onStep: (step) => {
          if (step === 'baseline')
            writeFileSync(exportsPath, moved)
        },
      })
      assert.equal(result.code, 'changed')
      if (result.code === 'changed') {
        assert.deepEqual(result.item?.export, { path: '/srv/a/', clients: [client('10.0.0.9', ['ro'])] })
        assert.notEqual(result.item?.revision, first.item.revision)
      }
      assert.deepEqual(run.calls, [{ command: EXPORTFS, args: ['-ra'] }], 'the baseline only: nothing was written or reloaded')
      assert.equal(await readFile(exportsPath, 'utf8'), moved, 'the bytes the test left are the bytes on disk')
    })

    // fold2 step 1 (reviewer R5): a replace changes the client list ONLY. The
    // name stays as the line spells it — `/srv/a/` is not rewritten to the
    // URL's `/srv/a`, and `/srv/a` is not rewritten to a URL's `/srv/a/`.
    it('keeps the trailing-slash spelling the line has when addressed without it', async () => {
      await writeFile(exportsPath, '/srv/a/ 10.0.0.1(rw)\n/srv/b *(ro)\n')
      const result = await nfsExports.replace(recorder().executor, exportsPath, '/srv/a', {
        path: '/srv/a',
        clients: [client('10.1.1.1', ['rw'])],
      })
      assert.equal(result.code, 'written')
      assert.equal(await readFile(exportsPath, 'utf8'), '/srv/a/ 10.1.1.1(rw)\n/srv/b *(ro)\n')
    })

    it('keeps the bare spelling the line has when addressed with a trailing slash', async () => {
      await writeFile(exportsPath, '/srv/a 10.0.0.1(rw)\n/srv/b *(ro)\n')
      const result = await nfsExports.replace(recorder().executor, exportsPath, '/srv/a/', {
        path: '/srv/a/',
        clients: [client('10.1.1.1', ['rw'])],
      })
      assert.equal(result.code, 'written')
      assert.equal(await readFile(exportsPath, 'utf8'), '/srv/a 10.1.1.1(rw)\n/srv/b *(ro)\n')
    })
  })

  // fold2 step 4 (reviewer R2): the revision is the text of EVERY line the
  // export is on, in file order. A path on one line keeps the value it always
  // had (`sha256(raw)`), pinned literally here.
  describe('the revision a change is bound to', () => {
    it('is the sha256 of a one-line export\'s text', async () => {
      await writeFile(exportsPath, '/srv/a 10.0.0.1(rw)\n/srv/b *(ro)\n')
      const found = await nfsExports.get(exportsPath, '/srv/a')
      assert.equal(found.code, 'ok')
      if (found.code === 'ok')
        assert.equal(found.item.revision, 'b2773f8ea9c879618585e2dfa23f58c4d0e11fe1f6d6c6c125ece2f0df3615d1')
    })

    it('is the sha256 of every line the export is on, joined in file order', async () => {
      await writeFile(exportsPath, '/srv/a 10.0.0.1(rw)\n/srv/a/ 10.0.0.2(ro)\n')
      const found = await nfsExports.get(exportsPath, '/srv/a')
      assert.equal(found.code, 'ok')
      if (found.code === 'ok')
        assert.equal(found.item.revision, '5843ec6a8d8c67b46094c2c3438becfa8fcd64d30ef8b12b70d65ef30d3e4ef6')
    })
  })

  // fold2 step 3 (reviewer R4): what the file holds after a write is a READ,
  // never the bytes this job sent. `written.after` is the owner's own get:
  // ok with the item re-read, absent when the file no longer exports it, and
  // unreadable — with the path and reason — when the read-back could not see.
  describe('the read that follows a write', () => {
    it('answers written with the export re-read from the file', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      const result = await nfsExports.create(recorder().executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'written')
      if (result.code !== 'written' || result.after.code !== 'ok')
        throw new Error(`expected written + ok, got ${JSON.stringify(result)}`)
      assert.deepEqual(result.after.item.export, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.deepEqual(result.after.item.entries.map(entry => entry.line), [2])
    })

    it('answers written with after unreadable when the file cannot be read back — never the bytes it sent', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      const run = recorder([
        OK,
        async () => {
          await rm(exportsPath)
          await mkdir(exportsPath)
          return OK
        },
      ])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.after.code, 'unreadable')
      if (result.after.code === 'unreadable') {
        assert.equal(result.after.path, exportsPath)
        assert.match(result.after.reason, /EISDIR/)
      }
    })

    it('answers written with after absent when the file is gone after a remove', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      const result = await nfsExports.remove(recorder().executor, exportsPath, '/srv/a')
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.deepEqual(result.after, { code: 'absent' })
    })
  })

  describe('remove', () => {
    it('removes every line for the path and answers written with no item', async () => {
      await writeFile(exportsPath, '# head\n/srv/a *(rw)\n/srv/a/ 10.0.0.1(ro)\n/srv/b *(ro)\n')
      const result = await nfsExports.remove(recorder().executor, exportsPath, '/srv/a')
      assert.equal(result.code, 'written')
      if (result.code === 'written') {
        assert.deepEqual(result.after, { code: 'absent' })
        assert.equal(result.removedLines, 2)
      }
      assert.equal(await readFile(exportsPath, 'utf8'), '# head\n/srv/b *(ro)\n')
    })

    it('answers absent for a path the file does not export', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      assert.deepEqual(await nfsExports.remove(recorder().executor, exportsPath, '/srv/b'), { code: 'absent' })
    })

    // fold2 step 4 (reviewer R2): the confirm sheet prints every line; an edit
    // to ANY of them between the confirmation and the job removes nothing.
    it('a remove bound to a revision computed before the SECOND line was edited answers changed', async () => {
      await writeFile(exportsPath, '/srv/a 10.0.0.1(rw)\n/srv/a/ 10.0.0.2(ro)\n')
      const first = await nfsExports.get(exportsPath, '/srv/a')
      if (first.code !== 'ok')
        throw new Error('the fixture must export /srv/a')
      const edited = '/srv/a 10.0.0.1(rw)\n/srv/a/ 10.9.9.9(rw)\n'
      await writeFile(exportsPath, edited)
      const run = recorder()
      const result = await nfsExports.remove(run.executor, exportsPath, '/srv/a', { ifRevision: first.item.revision })
      assert.equal(result.code, 'changed')
      assert.deepEqual(run.calls, [], 'nothing ran: not even the baseline')
      assert.equal(await readFile(exportsPath, 'utf8'), edited, 'both lines are untouched')
    })

    it('a remove whose entry moves while the baseline reloads answers changed with the item now in the file, writing nothing', async () => {
      await writeFile(exportsPath, '/srv/a 10.0.0.1(rw)\n')
      const first = await nfsExports.get(exportsPath, '/srv/a')
      if (first.code !== 'ok')
        throw new Error('the fixture must export /srv/a')
      const moved = '/srv/a 10.0.0.9(ro)\n'
      const run = recorder()
      const result = await nfsExports.remove(run.executor, exportsPath, '/srv/a', {
        ifRevision: first.item.revision,
        onStep: (step) => {
          if (step === 'baseline')
            writeFileSync(exportsPath, moved)
        },
      })
      assert.equal(result.code, 'changed')
      if (result.code === 'changed') {
        assert.deepEqual(result.item?.export, { path: '/srv/a', clients: [client('10.0.0.9', ['ro'])] })
        assert.notEqual(result.item?.revision, first.item.revision)
      }
      assert.deepEqual(run.calls, [{ command: EXPORTFS, args: ['-ra'] }], 'the baseline only: nothing was written or reloaded')
      assert.equal(await readFile(exportsPath, 'utf8'), moved, 'the export survives as the operator left it')
    })
  })

  // fold2 step 2 (reviewer R4): the config writer can fail for reasons that are
  // neither a conflict nor a missing backup — the file turned into a directory,
  // the parent went away, the parent is a regular file. The owner answers one
  // more code rather than throwing, and NOTHING was written: the directory
  // listing after each failure shows no temp file and no new bytes.
  describe('a write that fails for a reason of its own', () => {
    it('answers write-failed when the file becomes a directory during the baseline, leaving no temp file', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      const run = recorder([async () => {
        await rm(exportsPath)
        await mkdir(exportsPath)
        return OK
      }])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.match(result.reason, /EISDIR/)
      const left = (await readdir(dir)).filter(name => name.startsWith('.exports.tmp'))
      assert.deepEqual(left, [], 'the writer left no temp file behind')
      assert.equal(existsSync(`${exportsPath}.bak`), false, 'nothing was backed up or written')
    })

    it('answers write-failed when the parent directory is missing (ENOENT on the temp file)', async () => {
      const parent = join(dir, 'gone')
      const path = join(parent, 'exports')
      const result = await nfsExports.create(recorder().executor, path, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.match(result.reason, /ENOENT/)
      assert.equal(existsSync(parent), false, 'the missing parent was not created')
      assert.equal(existsSync(path), false, 'no file appeared where the target would be')
    })

    it('answers write-failed when the parent is a regular file (ENOTDIR)', async () => {
      const plain = join(dir, 'plainfile')
      await writeFile(plain, 'x')
      const path = join(plain, 'exports')
      const result = await nfsExports.create(recorder().executor, path, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.match(result.reason, /ENOTDIR/)
      assert.equal(await readFile(plain, 'utf8'), 'x', 'the regular file keeps its bytes')
      assert.deepEqual((await readdir(dir)).filter(name => name.startsWith('.plainfile.tmp')), [], 'no temp file beside it')
    })
  })

  describe('the sequence around a rejected change', () => {
    it('a baseline reload that cannot run is answered reload-unavailable, and nothing is written', async () => {
      const before = '/srv/a *(rw)\n'
      await writeFile(exportsPath, before)
      const run = recorder([async () => {
        throw new Error('spawn /usr/sbin/exportfs EAGAIN')
      }])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'reload-unavailable')
      if (result.code === 'reload-unavailable') {
        assert.equal(result.reload.ran, false)
        assert.equal(result.reload.ok, false)
        assert.match(result.reload.message, /EAGAIN/)
      }
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the file keeps its bytes')
      assert.equal(existsSync(`${exportsPath}.bak`), false, 'no write was attempted')
    })

    it('a reload after the write that cannot run is a rejected change: the file goes back and the reason is carried', async () => {
      const before = '/srv/a *(rw)\n'
      await writeFile(exportsPath, before)
      const run = recorder([
        OK,
        async () => {
          throw new Error('spawn /usr/sbin/exportfs EAGAIN')
        },
      ])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'rejected')
      if (result.code !== 'rejected')
        return
      assert.equal(result.reload.ran, false)
      assert.equal(result.reload.ok, false)
      assert.match(result.reload.message, /EAGAIN/)
      assert.equal(result.restore.code, 'restored')
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the restore put the previous bytes back')
    })

    it('a reload that fails only on errors the baseline already printed leaves the change standing', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      const stale = 'exportfs: Failed to stat /other/export: No such file or directory\n'
      const run = recorder([fails(stale), fails(stale)])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'written')
      if (result.code === 'written') {
        assert.equal(result.reload.ok, false)
        assert.deepEqual(result.reload.against, [])
      }
      assert.ok((await readFile(exportsPath, 'utf8')).includes('/srv/b *(ro)'))
    })

    // own.12d b: the restore write must not copy the text exportfs rejected
    // over the recovery copy — the backup keeps the accepted bytes.
    it('a restore leaves the backup holding the previous accepted bytes, never the rejected text', async () => {
      const before = '/srv/a *(rw)\n'
      await writeFile(exportsPath, before)
      const run = recorder([OK, fails('/srv/b: bad option\n'), OK])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'rejected')
      if (result.code === 'rejected')
        assert.equal(result.restore.code, 'restored')
      const backup = await readFile(`${exportsPath}.bak`, 'utf8')
      assert.equal(backup, before, 'the recovery copy still holds the accepted text')
      assert.ok(!backup.includes('/srv/b'), 'the rejected text never reached the backup')
    })

    it('a rejected change is rolled back byte-identically and the restored file is reloaded', async () => {
      const before = '# head\n/srv/a *(rw)\n'
      await writeFile(exportsPath, before)
      const run = recorder([OK, fails('/srv/b: bad option\n'), OK])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'rejected')
      if (result.code !== 'rejected')
        return
      assert.deepEqual(result.against, ['/srv/b: bad option'])
      assert.equal(result.restore.code, 'restored')
      if (result.restore.code === 'restored') {
        assert.equal(result.restore.reload.ran, true)
        assert.equal(result.restore.reload.ok, true)
      }
      assert.equal(run.calls.length, 3, 'baseline, the failing reload, and a reload of the restored file')
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the failed write must not survive')
    })

    it('the rejected change\'s job error text is the error lines, or the reload message when it printed none', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      const result = await nfsExports.create(recorder([OK, fails('')]).executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'rejected')
      if (result.code === 'rejected') {
        assert.deepEqual(result.against, [])
        assert.equal(result.reload.message, 'exportfs -ra exited with code 1')
      }
    })

    it('a hand edit during the reload is left alone: not-restored, with the line this job wrote still there', async () => {
      const before = '/srv/a *(rw)\n'
      await writeFile(exportsPath, before)
      const run = recorder([
        OK,
        async () => {
          await writeFile(exportsPath, `${await readFile(exportsPath, 'utf8')}# admin hand edit\n`)
          return fails('/srv/b: bad option\n')
        },
      ])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'rejected')
      if (result.code !== 'rejected' || result.restore.code !== 'not-restored')
        throw new Error(`expected rejected + not-restored, got ${JSON.stringify(result)}`)
      assert.equal(result.restore.wrote, true)
      const after = await readFile(exportsPath, 'utf8')
      const at = after.split('\n').findIndex(line => line.startsWith('/srv/b ')) + 1
      assert.equal(result.restore.wroteLine, at, 'the line the job wrote, at its number')
      assert.ok(after.includes('/srv/b *(ro)'), 'the change is still in the file')
      assert.ok(after.includes('# admin hand edit'), 'the hand edit survives')
      assert.equal(run.calls.length, 2, 'nothing was restored, so nothing was reloaded again')
    })

    it('a hand edit that also removes the line this job wrote answers not-restored with wroteLine null', async () => {
      const before = '/srv/a *(rw)\n'
      await writeFile(exportsPath, before)
      const run = recorder([
        OK,
        async () => {
          // The hand edit drops this job's line AND leaves different bytes,
          // so the read-back proves the previous contents are not back.
          await writeFile(exportsPath, `${before}# hand edit\n`)
          return fails('/srv/b: bad option\n')
        },
      ])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'rejected')
      if (result.code === 'rejected' && result.restore.code === 'not-restored') {
        assert.equal(result.restore.wrote, true)
        assert.equal(result.restore.wroteLine, null)
      }
      else {
        throw new Error(`expected not-restored, got ${JSON.stringify(result)}`)
      }
    })

    it('a remove that cannot be undone reports wrote false and the path\'s current lines', async () => {
      await writeFile(exportsPath, '/srv/gone *(rw)\n/srv/kept *(ro)\n')
      const run = recorder([
        OK,
        async () => {
          await writeFile(exportsPath, `${await readFile(exportsPath, 'utf8')}# hand edit\n`)
          return fails('/srv/gone: bad option\n')
        },
      ])
      const result = await nfsExports.remove(run.executor, exportsPath, '/srv/gone')
      assert.equal(result.code, 'rejected')
      if (result.code === 'rejected' && result.restore.code === 'not-restored') {
        assert.equal(result.restore.wrote, false)
        assert.deepEqual(result.restore.lines, [])
      }
      else {
        throw new Error(`expected not-restored, got ${JSON.stringify(result)}`)
      }
    })

    it('answers restore-failed when the restore itself cannot be written', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n')
      const run = recorder([
        OK,
        async () => {
          await rm(exportsPath)
          await mkdir(exportsPath)
          return fails('/srv/b: bad option\n')
        },
      ])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'rejected')
      if (result.code === 'rejected') {
        assert.equal(result.restore.code, 'restore-failed')
        if (result.restore.code === 'restore-failed')
          assert.match(result.restore.reason, /EISDIR/)
      }
    })

    it('a reload of the restored file that cannot RUN is reported with ran false and its reason', async () => {
      const before = '/srv/a *(rw)\n'
      await writeFile(exportsPath, before)
      const run = recorder([
        OK,
        fails('/srv/b: bad option\n'),
        async () => {
          throw new Error('spawn /usr/sbin/exportfs EAGAIN')
        },
      ])
      const result = await nfsExports.create(run.executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'rejected')
      if (result.code !== 'rejected' || result.restore.code !== 'restored')
        throw new Error(`expected restored, got ${JSON.stringify(result)}`)
      assert.equal(result.restore.reload.ran, false)
      assert.equal(result.restore.reload.ok, false)
      assert.match(result.restore.reload.message, /EAGAIN/)
      assert.equal(await readFile(exportsPath, 'utf8'), before, 'the file is restored')
    })
  })

  describe('pathsOf, pathsIn and clientsText — the questions the lines feed', () => {
    it('pathsOf is absent for a file that is not there, and unreadable for a directory at the path', async () => {
      assert.deepEqual(await nfsExports.pathsOf(exportsPath), { code: 'absent' })
      await mkdir(exportsPath)
      const unreadable = await nfsExports.pathsOf(exportsPath)
      assert.equal(unreadable.code, 'unreadable')
      if (unreadable.code === 'unreadable')
        assert.equal(unreadable.path, exportsPath)
    })

    it('pathsOf answers every LINE, so a path named on two lines appears twice', async () => {
      await writeFile(exportsPath, '/srv/a *(rw)\n/srv/b 10.0.0.1(ro)\n/srv/a 10.0.0.2(rw)\n')
      assert.deepEqual(await nfsExports.pathsOf(exportsPath), { code: 'ok', paths: ['/srv/a', '/srv/b', '/srv/a'] })
    })

    it('pathsIn reads held text the same way, without touching a file', () => {
      assert.deepEqual(nfsExports.pathsIn('# comment\n/srv/a *(rw)\n/srv/a 10.0.0.9(ro)\n'), ['/srv/a', '/srv/a'])
      assert.deepEqual(nfsExports.pathsIn(''), [])
    })

    it('clientsText spells a held item\'s clients as the file does, empty for no clients', () => {
      assert.equal(nfsExports.clientsText([client('*', ['rw', 'sync']), client('10.0.0.1', [])]), '*(rw,sync) 10.0.0.1')
      assert.equal(nfsExports.clientsText([]), '')
    })
  })

  // own.12d c: the config writer's symlink rule is every file's rule.
  describe('the symlink rule', () => {
    it('edits a link to a file in another directory: the link stays a link, the target holds the new export', async () => {
      const real = join(dir, 'real')
      await mkdir(real)
      const target = join(real, 'exports')
      await writeFile(target, '/srv/a *(rw)\n')
      await symlink(target, exportsPath)
      const result = await nfsExports.create(recorder().executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'written')
      assert.equal((await lstat(exportsPath)).isSymbolicLink(), true, 'the link was not replaced by a regular file')
      assert.equal(await readFile(target, 'utf8'), '/srv/a *(rw)\n/srv/b *(ro)\n', 'the target was edited')
      assert.equal(existsSync(`${exportsPath}.bak`), false, 'the backup sits beside the target, not beside the link')
      assert.equal(await readFile(`${target}.bak`, 'utf8'), '/srv/a *(rw)\n', 'the recovery copy is the target\'s')
    })

    it('a dangling link is never written, and the answer names the link', async () => {
      const real = join(dir, 'real')
      await mkdir(real)
      const target = join(real, 'missing')
      await symlink(target, exportsPath)
      const result = await nfsExports.create(recorder().executor, exportsPath, { path: '/srv/b', clients: [client('*', ['ro'])] })
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.ok(result.reason.includes(exportsPath), `the reason names the link (got ${result.reason})`)
      assert.equal(existsSync(target), false, 'nothing appeared at the link target')
    })
  })
})
