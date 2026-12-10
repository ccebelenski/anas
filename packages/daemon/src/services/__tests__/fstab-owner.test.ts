import type { MountEntry } from '@anas/shared'
import type { CommandExecutor, ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { getMount } from '../../parsers/fstab.js'
import { fstabMounts } from '../fstab-owner.js'

/**
 * The /etc/fstab owner's contract (own.9), on real files in a temp directory
 * and a recording executor double. Every code of `MountChange` and of
 * `ScrubResult` is reached, and the file's bytes are asserted after each
 * change: a code that leaves the file wrong is worse than a missing code.
 */

const SYSTEMCTL = '/usr/bin/systemctl'

const OK = { stdout: '', stderr: '', exitCode: 0 }
const fails = (stderr: string): ExecResult => ({ stdout: '', stderr, exitCode: 1 })

interface Call { command: string, args: string[] }

/** One scripted answer: a result, or a function that may act (edit the file) and answer or throw. */
type Answer = ExecResult | ((call: Call) => Promise<ExecResult>)

/** The executor the tests script, recording every call and answering by call number. */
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
      throw new Error('the fstab owner runs no pipeline')
    },
    execToStream: async () => {
      throw new Error('the fstab owner streams nothing')
    },
  }
  return { executor, calls }
}

/** The entry a one-line fixture parses to: the real parser builds the fixture's input. */
function parsedEntry(text: string, mountpoint: string): MountEntry {
  const entry = getMount(text, mountpoint)
  if (entry === undefined)
    throw new Error(`the fixture must parse a line for ${mountpoint}`)
  return entry
}

const ACTIVE = '10.0.0.1:/export /mnt/a nfs defaults 0 0\n'
const DISABLED = '10.0.0.1:/export /mnt/a nfs defaults,noauto,x-anas.disabled 0 0\n'

/**
 * `get` left the owner's surface (own.14 b: no consumer asks the file for one
 * item without changing it); the tests keep asking the same question through
 * the read and the item view, with the same three answers.
 */
async function get(path: string, mountpoint: string) {
  const read = await fstabMounts.read(path)
  if (read.code === 'unreadable')
    return read
  if (read.code === 'absent')
    return { code: 'absent' as const }
  const item = fstabMounts.text.item(read.text, mountpoint)
  return item === null ? { code: 'absent' as const } : { code: 'ok' as const, item }
}

describe('the /etc/fstab owner', () => {
  let dir: string
  let fstabPath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-fstab-owner-'))
    fstabPath = join(dir, 'fstab')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('read and get', () => {
    // `list` (one item per MOUNTPOINT, file order) left the surface with its
    // two tests (own.14 b): no production caller ever asked it (the consumer
    // map, FSTAB-SURFACE-MAP-2026-12-09 §1.1), and the item it built is
    // `text.item` — covered by the trailing-slash test below and by every
    // change answer's `after`.
    it('an unreadable file is a code on get, never an empty one', async () => {
      await mkdir(fstabPath)
      const got = await get(fstabPath, '/mnt/a')
      assert.equal(got.code, 'unreadable')
    })

    it('get answers absent for a mountpoint the file does not mount', async () => {
      await writeFile(fstabPath, ACTIVE)
      assert.deepEqual(await get(fstabPath, '/mnt/elsewhere'), { code: 'absent' })
    })

    describe('read — the whole file, three answers', () => {
      it('an absent file is absent, never an empty one', async () => {
        assert.deepEqual(await fstabMounts.read(fstabPath), { code: 'absent' })
      })

      it('a directory at the path is unreadable, with the path and the reason', async () => {
        await mkdir(fstabPath)
        const found = await fstabMounts.read(fstabPath)
        assert.equal(found.code, 'unreadable')
        if (found.code === 'unreadable') {
          assert.equal(found.path, fstabPath)
          assert.notEqual(found.reason, '')
        }
      })

      it('every line is an entry, so a mountpoint on two lines comes back twice, in file order', async () => {
        const text = `${ACTIVE}10.0.0.2:/export /mnt/a/ nfs defaults 0 0\n`
        await writeFile(fstabPath, text)
        const found = await fstabMounts.read(fstabPath)
        assert.equal(found.code, 'ok')
        if (found.code !== 'ok')
          return
        assert.equal(found.text, text)
        assert.deepEqual(found.entries.map(e => e.mountpoint), ['/mnt/a', '/mnt/a/'])
        assert.deepEqual(found.entries.map(e => e.spec), ['10.0.0.1:/export', '10.0.0.2:/export'])
      })

      it('an option-form disabled line and a legacy #ANAS line both come back disabled, in file order', async () => {
        const text = `${DISABLED}#ANAS 10.0.0.3:/export /mnt/c nfs defaults 0 0\n`
        await writeFile(fstabPath, text)
        const found = await fstabMounts.read(fstabPath)
        assert.equal(found.code, 'ok')
        if (found.code !== 'ok')
          return
        assert.deepEqual(found.entries.map(e => e.mountpoint), ['/mnt/a', '/mnt/c'])
        assert.deepEqual(found.entries.map(e => e.disabled), [true, true])
      })
    })

    // The parser's own sameConfigPath key: a line written `/mnt/a/` is found,
    // read, replaced and removed as `/mnt/a` and as `/mnt/a/`, with ONE revision.
    it('a line written `/mnt/a/` is one mountpoint at every door, with one revision', async () => {
      await writeFile(fstabPath, '10.0.0.1:/export /mnt/a/ nfs defaults 0 0\n')
      const bare = await get(fstabPath, '/mnt/a')
      const slash = await get(fstabPath, '/mnt/a/')
      assert.equal(bare.code, 'ok')
      assert.equal(slash.code, 'ok')
      if (bare.code !== 'ok' || slash.code !== 'ok')
        return
      assert.deepEqual(bare.item.lines, [1])
      assert.deepEqual(slash.item.lines, [1])
      assert.equal(bare.item.revision, slash.item.revision, 'one mountpoint, one revision')
    })
  })

  // The revision is the text of EVERY line the mountpoint is on, in file
  // order. A mountpoint on one line keeps the value `fstabLineRevision` always
  // gave (`sha256(raw)`), pinned literally here.
  describe('the revision a change is bound to', () => {
    it('is the sha256 of a one-line mountpoint\'s text', async () => {
      await writeFile(fstabPath, ACTIVE)
      const found = await get(fstabPath, '/mnt/a')
      assert.equal(found.code, 'ok')
      if (found.code === 'ok')
        assert.equal(found.item.revision, '046a17c6650fbe71147a763345fd9b5c250ed0d89f2d665cc90315db7289e1c7')
    })

    it('is the sha256 of every line the mountpoint is on, joined in file order', async () => {
      await writeFile(fstabPath, `${ACTIVE}10.0.0.2:/export /mnt/a/ nfs defaults 0 0\n`)
      const found = await get(fstabPath, '/mnt/a')
      assert.equal(found.code, 'ok')
      if (found.code === 'ok')
        assert.equal(found.item.revision, 'd7f56cf4a64660c744ac2897878bae0caa54ebf03a4a92d861b4c70724cc781d')
    })
  })

  describe('create', () => {
    it('writes the line, reloads ONCE, and answers the mountpoint re-read from the file', async () => {
      const before = '# keep me\n10.0.0.1:/export /mnt/a nfs defaults 0 0\n'
      await writeFile(fstabPath, before)
      const run = recorder()
      const entry = parsedEntry('10.0.0.9:/export /mnt/b nfs ro 0 0\n', '/mnt/b')
      const result = await fstabMounts.create(run.executor, fstabPath, entry)
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(run.calls.map(call => [call.command, ...call.args]), [[SYSTEMCTL, 'daemon-reload']])
      assert.equal(result.before, null, 'a create had no line before')
      assert.equal(result.reload.ran, true)
      assert.equal(result.reload.ok, true)
      assert.equal(result.removedLines, 0)
      assert.equal(result.after.code, 'ok')
      if (result.after.code === 'ok') {
        assert.equal(result.after.item.mount.spec, '10.0.0.9:/export')
        assert.deepEqual(result.after.item.lines, [3])
      }
      assert.equal(await readFile(fstabPath, 'utf8'), `${before}10.0.0.9:/export /mnt/b nfs ro 0 0\n`)
    })

    it('a reload that ran and exited 0 carries no message', async () => {
      await writeFile(fstabPath, '')
      const result = await fstabMounts.create(recorder().executor, fstabPath, parsedEntry('10.0.0.9:/export /mnt/b nfs ro 0 0\n', '/mnt/b'))
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.deepEqual(result.reload, { ran: true, ok: true, message: '' })
    })

    it('answers exists for a mountpoint the file already mounts, and writes nothing', async () => {
      const before = '10.0.0.1:/export /mnt/a/ nfs defaults 0 0\n'
      await writeFile(fstabPath, before)
      const run = recorder()
      const result = await fstabMounts.create(run.executor, fstabPath, parsedEntry(ACTIVE, '/mnt/a'))
      assert.equal(result.code, 'exists')
      if (result.code === 'exists')
        assert.deepEqual(result.item.lines, [1])
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), before)
    })

    it('answers unreadable for a file that is there and cannot be read', async () => {
      await mkdir(fstabPath)
      const result = await fstabMounts.create(recorder().executor, fstabPath, parsedEntry(ACTIVE, '/mnt/a'))
      assert.equal(result.code, 'unreadable')
      if (result.code === 'unreadable')
        assert.equal(result.path, fstabPath)
    })

    it('answers backup-failed and refuses the edit when the recovery copy cannot be written', async () => {
      const before = ACTIVE
      await writeFile(fstabPath, before)
      await mkdir(`${fstabPath}.bak`)
      const result = await fstabMounts.create(recorder().executor, fstabPath, parsedEntry('10.0.0.9:/export /mnt/b nfs ro 0 0\n', '/mnt/b'))
      assert.equal(result.code, 'backup-failed')
      if (result.code === 'backup-failed') {
        assert.equal(result.backup, `${fstabPath}.bak`)
        assert.notEqual(result.reason, '')
      }
      assert.equal(await readFile(fstabPath, 'utf8'), before, 'nothing was changed')
    })

    // The config writer hashes the file before and after the transform and
    // refuses when they differ. A symlink whose target yields a fresh UUID on
    // every read makes that second look at the file differ by construction.
    it('answers conflict when the file changes under the writer, and writes nothing', async () => {
      await symlink('/proc/sys/kernel/random/uuid', fstabPath)
      const result = await fstabMounts.create(recorder().executor, fstabPath, parsedEntry(ACTIVE, '/mnt/a'))
      assert.equal(result.code, 'conflict')
      assert.equal(existsSync(`${fstabPath}.bak`), false)
    })
  })

  // The operator's ruling (2026-11-27): a reload that fails AFTER the line was
  // written leaves the line in place. It is a fact on the `written` answer,
  // never a restore and never a raise.
  describe('a reload that fails after the line is written', () => {
    it('keeps the line and reports the stderr, with the line still in the file', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder([fails('Failed to load /etc/fstab\n')])
      const result = await fstabMounts.create(run.executor, fstabPath, parsedEntry('10.0.0.9:/export /mnt/b nfs ro 0 0\n', '/mnt/b'))
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(result.reload, { ran: true, ok: false, message: 'Failed to load /etc/fstab' })
      assert.equal(result.after.code, 'ok')
      assert.ok((await readFile(fstabPath, 'utf8')).includes('10.0.0.9:/export /mnt/b nfs ro 0 0'))
    })

    it('reports the exit code when stderr is blank, and the line still stays', async () => {
      await writeFile(fstabPath, ACTIVE)
      const result = await fstabMounts.create(recorder([fails('')]).executor, fstabPath, parsedEntry('10.0.0.9:/export /mnt/b nfs ro 0 0\n', '/mnt/b'))
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.deepEqual(result.reload, { ran: true, ok: false, message: 'systemctl daemon-reload exited 1' })
      assert.ok((await readFile(fstabPath, 'utf8')).includes('/mnt/b'))
    })

    it('reports ran false with the reason when the command cannot run, and the line still stays', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder([async () => {
        throw new Error('spawn /usr/bin/systemctl EAGAIN')
      }])
      const result = await fstabMounts.create(run.executor, fstabPath, parsedEntry('10.0.0.9:/export /mnt/b nfs ro 0 0\n', '/mnt/b'))
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.reload.ran, false)
      assert.equal(result.reload.ok, false)
      assert.match(result.reload.message, /EAGAIN/)
      assert.ok((await readFile(fstabPath, 'utf8')).includes('/mnt/b'))
    })

    it('tells the steps as writing then reloading, and only when the writer wrote', async () => {
      await writeFile(fstabPath, ACTIVE)
      const steps: string[] = []
      const result = await fstabMounts.create(recorder().executor, fstabPath, parsedEntry('10.0.0.9:/export /mnt/b nfs ro 0 0\n', '/mnt/b'), {
        onStep: step => steps.push(step),
      })
      assert.equal(result.code, 'written')
      assert.deepEqual(steps, ['writing', 'reloading'])

      const untouched: string[] = []
      const exists = await fstabMounts.create(recorder().executor, fstabPath, parsedEntry(ACTIVE, '/mnt/a'), {
        onStep: step => untouched.push(step),
      })
      assert.equal(exists.code, 'exists')
      assert.deepEqual(untouched, [], 'an answer that needs no write tells no step')
    })
  })

  describe('replace', () => {
    it('answers unchanged, runs the executor ZERO times and leaves the bytes alone for the entry\'s own line', async () => {
      const before = '# note\n10.0.0.1:/export /mnt/a nfs defaults 0 0\n'
      await writeFile(fstabPath, before)
      const run = recorder()
      const result = await fstabMounts.replace(run.executor, fstabPath, '/mnt/a', parsedEntry(ACTIVE, '/mnt/a'))
      assert.equal(result.code, 'unchanged')
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), before)
    })

    it('answers absent for a mountpoint the file does not mount', async () => {
      await writeFile(fstabPath, ACTIVE)
      const result = await fstabMounts.replace(recorder().executor, fstabPath, '/mnt/b', parsedEntry('10.0.0.1:/export /mnt/b nfs defaults 0 0\n', '/mnt/b'))
      assert.equal(result.code, 'absent')
    })

    it('answers duplicated with every line, and writes nothing, for a mountpoint on more than one line', async () => {
      const before = `${ACTIVE}10.0.0.2:/export /mnt/b nfs defaults 0 0\n10.0.0.3:/export /mnt/a/ nfs defaults 0 0\n`
      await writeFile(fstabPath, before)
      const run = recorder()
      const result = await fstabMounts.replace(run.executor, fstabPath, '/mnt/a', parsedEntry(ACTIVE, '/mnt/a'))
      assert.equal(result.code, 'duplicated')
      if (result.code === 'duplicated')
        assert.deepEqual(result.lines, [1, 3])
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), before)
    })

    it('answers changed with the current item, and writes nothing, when the revision is not the file\'s', async () => {
      await writeFile(fstabPath, ACTIVE)
      const first = await get(fstabPath, '/mnt/a')
      if (first.code !== 'ok')
        throw new Error('the fixture must mount /mnt/a')
      const now = '10.0.0.1:/export /mnt/a nfs ro 0 0\n'
      await writeFile(fstabPath, now)
      const run = recorder()
      const result = await fstabMounts.replace(run.executor, fstabPath, '/mnt/a', parsedEntry(ACTIVE, '/mnt/a'), { ifRevision: first.item.revision })
      assert.equal(result.code, 'changed')
      if (result.code === 'changed') {
        assert.equal(result.item.raw, '10.0.0.1:/export /mnt/a nfs ro 0 0')
        assert.notEqual(result.item.revision, first.item.revision)
      }
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), now)
    })

    // The first read is a snapshot; the WRITE happens later, under the config
    // writer's lock. A change that lands between them (told as the `writing`
    // step, before the writer reads) is checked against the file it holds.
    it('a replace whose line moves before the writer reads answers changed, writing nothing', async () => {
      await writeFile(fstabPath, ACTIVE)
      const first = await get(fstabPath, '/mnt/a')
      if (first.code !== 'ok')
        throw new Error('the fixture must mount /mnt/a')
      const moved = '10.0.0.1:/export /mnt/a/ nfs ro 0 0\n'
      // A change that DIFFERS from the line (so the first read cannot answer
      // `unchanged`), which then meets the test's rewrite under the step.
      const next = parsedEntry('10.9.9.9:/export /mnt/a nfs ro 0 0\n', '/mnt/a')
      const run = recorder()
      const result = await fstabMounts.replace(run.executor, fstabPath, '/mnt/a', next, {
        ifRevision: first.item.revision,
        onStep: (step) => {
          if (step === 'writing')
            writeFileSync(fstabPath, moved)
        },
      })
      assert.equal(result.code, 'changed')
      if (result.code === 'changed') {
        assert.equal(result.item.raw, '10.0.0.1:/export /mnt/a/ nfs ro 0 0')
        assert.notEqual(result.item.revision, first.item.revision)
      }
      assert.deepEqual(run.calls, [], 'nothing was written or reloaded')
      assert.equal(await readFile(fstabPath, 'utf8'), moved, 'the bytes the test left are the bytes on disk')
    })

    it('writes the new line, reloads ONCE, and reports the items before and after', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder()
      const entry = parsedEntry('10.9.9.9:/export /mnt/a nfs ro 0 0\n', '/mnt/a')
      const result = await fstabMounts.replace(run.executor, fstabPath, '/mnt/a', entry)
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.before?.raw, '10.0.0.1:/export /mnt/a nfs defaults 0 0')
      assert.equal(result.after.code, 'ok')
      if (result.after.code === 'ok')
        assert.equal(result.after.item.mount.spec, '10.9.9.9:/export')
      assert.deepEqual(run.calls.map(call => [call.command, ...call.args]), [[SYSTEMCTL, 'daemon-reload']])
      assert.equal(await readFile(fstabPath, 'utf8'), '10.9.9.9:/export /mnt/a nfs ro 0 0\n')
    })
  })

  describe('enable and disable', () => {
    it('enable of an enabled line answers unchanged and runs the executor ZERO times', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder()
      const result = await fstabMounts.enable(run.executor, fstabPath, '/mnt/a')
      assert.equal(result.code, 'unchanged')
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), ACTIVE)
    })

    it('enable of a disabled line restores it byte-identically and reloads once', async () => {
      await writeFile(fstabPath, DISABLED)
      const run = recorder()
      const result = await fstabMounts.enable(run.executor, fstabPath, '/mnt/a')
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.equal(result.before?.raw, '10.0.0.1:/export /mnt/a nfs defaults,noauto,x-anas.disabled 0 0')
      assert.deepEqual(run.calls.map(call => [call.command, ...call.args]), [[SYSTEMCTL, 'daemon-reload']])
      assert.equal(await readFile(fstabPath, 'utf8'), ACTIVE)
    })

    it('disable writes the disable tokens, reloads once, and reports the line before the change', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder()
      const result = await fstabMounts.disable(run.executor, fstabPath, '/mnt/a')
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.before?.raw, '10.0.0.1:/export /mnt/a nfs defaults 0 0')
      assert.deepEqual(run.calls.map(call => [call.command, ...call.args]), [[SYSTEMCTL, 'daemon-reload']])
      assert.equal(await readFile(fstabPath, 'utf8'), '10.0.0.1:/export /mnt/a nfs defaults,noauto,x-anas.disabled 0 0\n')
    })

    it('disable of an already-disabled option-form line answers unchanged and runs nothing', async () => {
      const before = '10.0.0.1:/export /mnt/a nfs noauto,x-anas.disabled 0 0\n'
      await writeFile(fstabPath, before)
      const run = recorder()
      const result = await fstabMounts.disable(run.executor, fstabPath, '/mnt/a')
      assert.equal(result.code, 'unchanged')
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), before)
    })

    it('answers absent and duplicated without running anything', async () => {
      await writeFile(fstabPath, ACTIVE)
      assert.deepEqual(await fstabMounts.enable(recorder().executor, fstabPath, '/mnt/b'), { code: 'absent' })
      await writeFile(fstabPath, `${DISABLED}10.0.0.2:/export /mnt/a/ nfs defaults 0 0\n`)
      const run = recorder()
      const result = await fstabMounts.enable(run.executor, fstabPath, '/mnt/a')
      assert.equal(result.code, 'duplicated')
      if (result.code === 'duplicated')
        assert.deepEqual(result.lines, [1, 2])
      assert.deepEqual(run.calls, [])
    })

    it('an enable whose reload fails keeps the enabled line in the file', async () => {
      await writeFile(fstabPath, DISABLED)
      const result = await fstabMounts.enable(recorder([fails('Failed to load')]).executor, fstabPath, '/mnt/a')
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.equal(result.reload.ok, false)
      assert.equal(await readFile(fstabPath, 'utf8'), ACTIVE)
    })
  })

  describe('remove', () => {
    it('by mountpoint removes its line, reloads once, and answers after absent', async () => {
      await writeFile(fstabPath, `# head\n${ACTIVE}10.0.0.2:/export /mnt/b nfs defaults 0 0\n`)
      const run = recorder()
      const result = await fstabMounts.remove(run.executor, fstabPath, { by: 'mountpoint', mountpoint: '/mnt/a' })
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(result.after, { code: 'absent' })
      assert.equal(result.removedLines, 1)
      assert.deepEqual(run.calls.map(call => [call.command, ...call.args]), [[SYSTEMCTL, 'daemon-reload']])
      assert.equal(await readFile(fstabPath, 'utf8'), '# head\n10.0.0.2:/export /mnt/b nfs defaults 0 0\n')
    })

    it('by mountpoint refuses a mountpoint on more than one line, writing nothing', async () => {
      const before = `${ACTIVE}10.0.0.2:/export /mnt/a/ nfs defaults 0 0\n`
      await writeFile(fstabPath, before)
      const run = recorder()
      const result = await fstabMounts.remove(run.executor, fstabPath, { by: 'mountpoint', mountpoint: '/mnt/a' })
      assert.equal(result.code, 'duplicated')
      if (result.code === 'duplicated')
        assert.deepEqual(result.lines, [1, 2])
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), before)
    })

    it('by spec removes exactly the lines with that spec and spelling, leaving the pool\'s other line', async () => {
      const before = '10.0.0.1:/export /mnt/a nfs defaults 0 0\n10.0.0.1:/export /mnt/snap nfs ro,subvol=@snapshots 0 0\n'
      await writeFile(fstabPath, before)
      const result = await fstabMounts.remove(recorder().executor, fstabPath, { by: 'spec', spec: '10.0.0.1:/export', mountpoint: '/mnt/a' })
      assert.equal(result.code, 'written')
      if (result.code === 'written') {
        assert.deepEqual(result.after, { code: 'absent' })
        assert.equal(result.removedLines, 1)
      }
      assert.equal(await readFile(fstabPath, 'utf8'), '10.0.0.1:/export /mnt/snap nfs ro,subvol=@snapshots 0 0\n')
    })

    it('by spec removes EVERY line with that spec and spelling, and counts them', async () => {
      const before = '10.0.0.1:/export /mnt/a nfs defaults 0 0\n10.0.0.1:/export /mnt/a nfs ro 0 0\n'
      await writeFile(fstabPath, before)
      const result = await fstabMounts.remove(recorder().executor, fstabPath, { by: 'spec', spec: '10.0.0.1:/export', mountpoint: '/mnt/a' })
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.equal(result.removedLines, 2)
      assert.equal(await readFile(fstabPath, 'utf8'), '')
    })

    it('by line removes the exact active line this job wrote, and nothing else', async () => {
      const before = '10.0.0.1:/export /mnt/a nfs defaults 0 0\n10.0.0.2:/export /mnt/b nfs defaults 0 0\n'
      await writeFile(fstabPath, before)
      const result = await fstabMounts.remove(recorder().executor, fstabPath, { by: 'line', entry: parsedEntry(ACTIVE, '/mnt/a') })
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.equal(result.removedLines, 1)
      assert.equal(await readFile(fstabPath, 'utf8'), '10.0.0.2:/export /mnt/b nfs defaults 0 0\n')
    })

    it('by spec reports no before item: its own rule, not the mountpoint\'s first line, decides', async () => {
      // The mountpoint's FIRST line is another device's; the spec target removes
      // the tank line behind it, so no single line is "the one before".
      const before = '/dev/other/vol /mnt/anas-ahr/tank ext4 defaults 0 0\n/dev/tank/tank-vol /mnt/anas-ahr/tank btrfs nofail,subvol=@data 0 0\n'
      await writeFile(fstabPath, before)
      const result = await fstabMounts.remove(recorder().executor, fstabPath, { by: 'spec', spec: '/dev/tank/tank-vol', mountpoint: '/mnt/anas-ahr/tank' })
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.before, null)
      assert.equal(result.removedLines, 1)
      // `after` is still the owner's read of the mountpoint: the other line stays.
      if (result.after.code === 'ok')
        assert.equal(result.after.item.raw, '/dev/other/vol /mnt/anas-ahr/tank ext4 defaults 0 0')
      assert.equal(await readFile(fstabPath, 'utf8'), '/dev/other/vol /mnt/anas-ahr/tank ext4 defaults 0 0\n')
    })

    it('by line reports no before item: it removes the first exact active match, not the mountpoint\'s first line', async () => {
      const before = '10.0.0.1:/export /mnt/a nfs defaults,noauto,x-anas.disabled 0 0\n10.0.0.1:/export /mnt/a nfs defaults 0 0\n'
      await writeFile(fstabPath, before)
      const result = await fstabMounts.remove(recorder().executor, fstabPath, { by: 'line', entry: parsedEntry('10.0.0.1:/export /mnt/a nfs defaults 0 0\n', '/mnt/a') })
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.before, null)
      assert.equal(result.removedLines, 1)
      assert.equal(await readFile(fstabPath, 'utf8'), '10.0.0.1:/export /mnt/a nfs defaults,noauto,x-anas.disabled 0 0\n')
    })

    it('answers absent for a target that matches nothing', async () => {
      await writeFile(fstabPath, ACTIVE)
      assert.deepEqual(await fstabMounts.remove(recorder().executor, fstabPath, { by: 'mountpoint', mountpoint: '/mnt/b' }), { code: 'absent' })
      assert.deepEqual(await fstabMounts.remove(recorder().executor, fstabPath, { by: 'spec', spec: '10.0.0.1:/export', mountpoint: '/mnt/b' }), { code: 'absent' })
      assert.deepEqual(await fstabMounts.remove(recorder().executor, fstabPath, { by: 'line', entry: parsedEntry('10.0.0.9:/export /mnt/z nfs defaults 0 0\n', '/mnt/z') }), { code: 'absent' })
    })

    it('answers changed for a stale revision, writing nothing', async () => {
      await writeFile(fstabPath, ACTIVE)
      const first = await get(fstabPath, '/mnt/a')
      if (first.code !== 'ok')
        throw new Error('the fixture must mount /mnt/a')
      const edited = '10.0.0.1:/export /mnt/a nfs ro 0 0\n'
      await writeFile(fstabPath, edited)
      const run = recorder()
      const result = await fstabMounts.remove(run.executor, fstabPath, { by: 'mountpoint', mountpoint: '/mnt/a' }, { ifRevision: first.item.revision })
      assert.equal(result.code, 'changed')
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), edited)
    })
  })

  describe('addOptions', () => {
    it('appends the token, reloads once, and reports the new line', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder()
      const result = await fstabMounts.addOptions(run.executor, fstabPath, '/mnt/a', ['noatime'])
      assert.equal(result.code, 'written')
      if (result.code === 'written' && result.after.code === 'ok')
        assert.equal(result.after.item.raw, '10.0.0.1:/export /mnt/a nfs defaults,noatime 0 0')
      assert.deepEqual(run.calls.map(call => [call.command, ...call.args]), [[SYSTEMCTL, 'daemon-reload']])
      assert.equal(await readFile(fstabPath, 'utf8'), '10.0.0.1:/export /mnt/a nfs defaults,noatime 0 0\n')
    })

    it('answers unchanged, with ZERO executor calls, when every token is already there', async () => {
      await writeFile(fstabPath, '10.0.0.1:/export /mnt/a nfs rw,noatime 0 0\n')
      const run = recorder()
      const result = await fstabMounts.addOptions(run.executor, fstabPath, '/mnt/a', ['noatime'])
      assert.equal(result.code, 'unchanged')
      assert.deepEqual(run.calls, [])
    })

    it('answers absent and duplicated without writing', async () => {
      await writeFile(fstabPath, ACTIVE)
      assert.deepEqual(await fstabMounts.addOptions(recorder().executor, fstabPath, '/mnt/b', ['noatime']), { code: 'absent' })
      await writeFile(fstabPath, `${ACTIVE}10.0.0.2:/export /mnt/a/ nfs defaults 0 0\n`)
      const run = recorder()
      const result = await fstabMounts.addOptions(run.executor, fstabPath, '/mnt/a', ['noatime'])
      assert.equal(result.code, 'duplicated')
      assert.deepEqual(run.calls, [])
    })
  })

  // `edit` is the verb for a caller's own decision about several lines at
  // once (an AHR move: which line stands for the pool). The decision runs on
  // the text the config writer read UNDER ITS LOCK and hands back DATA — the
  // line to drop and the entry to append; the owner composes the bytes, remove
  // first then append. The contract below is the one every verb gives — a code
  // per outcome, the caller's own value for a refusal, the line kept when a
  // reload fails, and no sentence from the owner.
  describe('edit', () => {
    it('writes the composed text in ONE write, reloads once, and answers written with the reload report', async () => {
      const before = `# head\n${ACTIVE}`
      await writeFile(fstabPath, before)
      const run = recorder()
      const result = await fstabMounts.edit(run.executor, fstabPath, () => ({ from: null, entry: parsedEntry('10.0.0.2:/export /mnt/b nfs defaults 0 0\n', '/mnt/b') }))
      assert.deepEqual(result, { code: 'written', reload: { ran: true, ok: true, message: '' } })
      assert.deepEqual(run.calls.map(call => [call.command, ...call.args]), [[SYSTEMCTL, 'daemon-reload']])
      assert.equal(await readFile(fstabPath, 'utf8'), `${before}10.0.0.2:/export /mnt/b nfs defaults 0 0\n`)
    })

    it('answers unchanged, runs the executor ZERO times, and leaves the bytes alone when the composed text is the file\'s own', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder()
      // The move that changes nothing: the file's only line dropped and the
      // same entry appended — the composed bytes equal the file's.
      const result = await fstabMounts.edit(run.executor, fstabPath, () => ({ from: '/mnt/a', entry: parsedEntry(ACTIVE, '/mnt/a') }))
      assert.deepEqual(result, { code: 'unchanged' })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), ACTIVE)
    })

    it('answers refused carrying the caller\'s own value, runs nothing, and leaves the bytes alone', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder()
      const refusal: { why: string } = { why: 'the caller says no' }
      const result = await fstabMounts.edit<{ why: string }>(run.executor, fstabPath, () => ({ refuse: refusal }))
      assert.deepEqual(result, { code: 'refused', refusal })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(fstabPath, 'utf8'), ACTIVE)
    })

    it('a reload that fails after the write keeps the appended line and reports it on written', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder([fails('Failed to load /etc/fstab\n')])
      const result = await fstabMounts.edit(run.executor, fstabPath, () => ({ from: null, entry: parsedEntry('10.0.0.2:/export /mnt/b nfs defaults 0 0\n', '/mnt/b') }))
      assert.deepEqual(result, { code: 'written', reload: { ran: true, ok: false, message: 'Failed to load /etc/fstab' } })
      assert.equal(await readFile(fstabPath, 'utf8'), `${ACTIVE}10.0.0.2:/export /mnt/b nfs defaults 0 0\n`, 'the line stays — the config is the state')
    })

    it('answers unreadable for a file that is there and cannot be read, and never runs the decision', async () => {
      await mkdir(fstabPath)
      const seen: string[] = []
      const result = await fstabMounts.edit(recorder().executor, fstabPath, (current) => {
        seen.push(current)
        return { from: null, entry: parsedEntry(ACTIVE, '/mnt/a') }
      })
      assert.equal(result.code, 'unreadable')
      if (result.code === 'unreadable')
        assert.equal(result.path, fstabPath)
      assert.deepEqual(seen, [], 'an unreadable file is answered before any decision')
    })

    it('answers write-failed when the parent directory is missing (ENOENT on the temp file)', async () => {
      const parent = join(dir, 'gone-edit')
      const result = await fstabMounts.edit(recorder().executor, join(parent, 'fstab'), () => ({ from: null, entry: parsedEntry(ACTIVE, '/mnt/a') }))
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.match(result.reason, /ENOENT/)
      assert.equal(existsSync(parent), false, 'the missing parent was not created')
    })

    it('answers backup-failed and refuses the edit when the recovery copy cannot be written', async () => {
      await writeFile(fstabPath, ACTIVE)
      await mkdir(`${fstabPath}.bak`)
      const result = await fstabMounts.edit(recorder().executor, fstabPath, () => ({ from: null, entry: parsedEntry(ACTIVE, '/mnt/a') }))
      assert.equal(result.code, 'backup-failed')
      if (result.code === 'backup-failed') {
        assert.equal(result.backup, `${fstabPath}.bak`)
        assert.notEqual(result.reason, '')
      }
      assert.equal(await readFile(fstabPath, 'utf8'), ACTIVE, 'nothing was changed')
    })

    it('answers conflict when the file changes under the writer, and writes nothing', async () => {
      await symlink('/proc/sys/kernel/random/uuid', fstabPath)
      const result = await fstabMounts.edit(recorder().executor, fstabPath, () => ({ from: null, entry: parsedEntry(ACTIVE, '/mnt/a') }))
      assert.equal(result.code, 'conflict')
      assert.equal(existsSync(`${fstabPath}.bak`), false)
    })

    it('a decision that throws answers write-failed with the error\'s message and writes nothing (the caller\'s bug)', async () => {
      await writeFile(fstabPath, ACTIVE)
      const run = recorder()
      const result = await fstabMounts.edit(run.executor, fstabPath, () => {
        throw new Error('the decision blew up')
      })
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.equal(result.reason, 'the decision blew up')
      assert.deepEqual(run.calls, [], 'nothing was reloaded')
      assert.equal(await readFile(fstabPath, 'utf8'), ACTIVE)
      assert.equal(existsSync(`${fstabPath}.bak`), false, 'nothing was even backed up')
    })
  })

  describe('scrubBackup', () => {
    // own.12d c: the writer's copy of a linked file sits beside its TARGET,
    // so the scrub asks there — the link's own name has no backup.
    it('a linked fstab: scrubs the TARGET\'s backup, beside the file the writer edits', async () => {
      const real = join(dir, 'real')
      await mkdir(real)
      const target = join(real, 'fstab')
      await writeFile(target, ACTIVE)
      await symlink(target, fstabPath)
      await writeFile(`${target}.bak`, '//host/share /mnt/a cifs user=bob,password=hunter2 0 0\n')
      const result = await fstabMounts.scrubBackup(fstabPath, '//host/share /mnt/a cifs user=bob,password=hunter2 0 0', null, ['hunter2'])
      assert.deepEqual(result, { code: 'clean' })
      assert.equal(await readFile(`${target}.bak`, 'utf8'), '', 'the secret left the target\'s recovery copy')
      assert.equal(existsSync(`${fstabPath}.bak`), false, 'no copy was invented beside the link')
    })

    it('answers no-backup when there is no backup copy', async () => {
      await writeFile(fstabPath, ACTIVE)
      assert.deepEqual(await fstabMounts.scrubBackup(fstabPath, 'old line', null, []), { code: 'no-backup' })
    })

    it('answers clean when the backup holds neither the old line nor a secret', async () => {
      await writeFile(fstabPath, ACTIVE)
      await writeFile(`${fstabPath}.bak`, '# another file\n')
      assert.deepEqual(await fstabMounts.scrubBackup(fstabPath, 'old line', null, ['hunter2']), { code: 'clean' })
      assert.equal(await readFile(`${fstabPath}.bak`, 'utf8'), '# another file\n')
    })

    it('replaces the old line in the backup and proves the secret gone', async () => {
      await writeFile(fstabPath, ACTIVE)
      await writeFile(`${fstabPath}.bak`, '//host/share /mnt/a cifs user=bob,password=hunter2 0 0\n')
      const result = await fstabMounts.scrubBackup(fstabPath, '//host/share /mnt/a cifs user=bob,password=hunter2 0 0', '//host/share /mnt/a cifs credentials=/etc/anas/bob.cred 0 0', ['hunter2'])
      assert.deepEqual(result, { code: 'clean' })
      assert.equal(await readFile(`${fstabPath}.bak`, 'utf8'), '//host/share /mnt/a cifs credentials=/etc/anas/bob.cred 0 0\n')
    })

    it('drops the old line when newRaw is null and proves the secret gone', async () => {
      await writeFile(fstabPath, ACTIVE)
      await writeFile(`${fstabPath}.bak`, '# head\n//host/share /mnt/a cifs user=bob,password=hunter2 0 0\n')
      const result = await fstabMounts.scrubBackup(fstabPath, '//host/share /mnt/a cifs user=bob,password=hunter2 0 0', null, ['hunter2'])
      assert.deepEqual(result, { code: 'clean' })
      assert.equal(await readFile(`${fstabPath}.bak`, 'utf8'), '# head\n')
    })

    it('answers still-holds when another line of the backup still carries the secret', async () => {
      await writeFile(fstabPath, ACTIVE)
      const other = '//host/other /mnt/b cifs user=bob,password=hunter2 0 0'
      await writeFile(`${fstabPath}.bak`, `${other}\n//host/share /mnt/a cifs user=bob,password=hunter2 0 0\n`)
      const result = await fstabMounts.scrubBackup(fstabPath, '//host/share /mnt/a cifs user=bob,password=hunter2 0 0', null, ['hunter2'])
      assert.equal(result.code, 'still-holds')
      if (result.code === 'still-holds')
        assert.notEqual(result.reason, '')
      // A backup still holding the secret is left as it was: the scrub writes
      // nothing it cannot prove clean.
      assert.equal(await readFile(`${fstabPath}.bak`, 'utf8'), `${other}\n//host/share /mnt/a cifs user=bob,password=hunter2 0 0\n`)
    })
  })

  // The writer can fail for reasons that are neither a conflict nor a missing
  // backup — the file turned into a directory, the parent went away, the parent
  // is a regular file. The owner answers a code rather than raising.
  describe('the obstacle matrix', () => {
    it('answers unreadable when the fstab path is a directory', async () => {
      await mkdir(fstabPath)
      const result = await fstabMounts.create(recorder().executor, fstabPath, parsedEntry(ACTIVE, '/mnt/a'))
      assert.equal(result.code, 'unreadable')
    })

    it('answers write-failed when the parent directory is missing (ENOENT on the temp file)', async () => {
      const parent = join(dir, 'gone')
      const path = join(parent, 'fstab')
      const result = await fstabMounts.create(recorder().executor, path, parsedEntry(ACTIVE, '/mnt/a'))
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.match(result.reason, /ENOENT/)
      assert.equal(existsSync(parent), false, 'the missing parent was not created')
      assert.equal(existsSync(path), false, 'no file appeared where the target would be')
    })

    it('answers write-failed when the parent is a regular file (ENOTDIR)', async () => {
      const plain = join(dir, 'plainfile')
      await writeFile(plain, 'x')
      const result = await fstabMounts.create(recorder().executor, join(plain, 'fstab'), parsedEntry(ACTIVE, '/mnt/a'))
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.match(result.reason, /ENOTDIR/)
      assert.equal(await readFile(plain, 'utf8'), 'x', 'the regular file keeps its bytes')
    })
  })

  // own.12d c: the config writer's symlink rule is every file's rule.
  describe('the symlink rule', () => {
    it('edits a link to a file in another directory: the link stays a link, the target holds the new text', async () => {
      const real = join(dir, 'real')
      await mkdir(real)
      const target = join(real, 'fstab')
      await writeFile(target, ACTIVE)
      await symlink(target, fstabPath)
      const result = await fstabMounts.create(recorder().executor, fstabPath, parsedEntry('10.0.0.9:/export /mnt/b nfs ro 0 0\n', '/mnt/b'))
      assert.equal(result.code, 'written')
      assert.equal((await lstat(fstabPath)).isSymbolicLink(), true, 'the link was not replaced by a regular file')
      assert.equal(await readFile(target, 'utf8'), `${ACTIVE}10.0.0.9:/export /mnt/b nfs ro 0 0\n`, 'the target was edited')
      assert.equal(existsSync(`${fstabPath}.bak`), false, 'the backup sits beside the target, not beside the link')
      assert.equal(await readFile(`${target}.bak`, 'utf8'), ACTIVE, 'the recovery copy is the target\'s')
    })

    it('a dangling link is never written, and the answer names the link', async () => {
      const real = join(dir, 'real')
      await mkdir(real)
      const target = join(real, 'missing')
      await symlink(target, fstabPath)
      const result = await fstabMounts.create(recorder().executor, fstabPath, parsedEntry(ACTIVE, '/mnt/a'))
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.ok(result.reason.includes(fstabPath), `the reason names the link (got ${result.reason})`)
      assert.equal(existsSync(target), false, 'nothing appeared at the link target')
    })
  })
})
