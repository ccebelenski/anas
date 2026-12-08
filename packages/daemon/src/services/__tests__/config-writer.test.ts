import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { ConfigBackupError, ConfigConflictError, editConfig, readConfig } from '../config-writer.js'

describe('config-writer', () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-cfg-'))
    file = join(dir, 'smb.conf')
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('reads a missing file as empty', async () => {
    assert.equal(await readConfig(file), '')
  })

  it('writes the transformed content', async () => {
    await writeFile(file, '[global]\n')
    await editConfig(file, cur => `${cur}[media]\n  path = /x\n`)
    assert.equal(await readFile(file, 'utf8'), '[global]\n[media]\n  path = /x\n')
  })

  it('backs up the previous content to .bak before overwriting', async () => {
    await writeFile(file, 'ORIGINAL\n')
    await editConfig(file, () => 'NEW\n')
    assert.equal(await readFile(`${file}.bak`, 'utf8'), 'ORIGINAL\n')
    assert.equal(await readFile(file, 'utf8'), 'NEW\n')
  })

  it('does not write (or back up) on a no-op transform', async () => {
    await writeFile(file, 'SAME\n')
    await editConfig(file, cur => cur)
    assert.equal(await readFile(file, 'utf8'), 'SAME\n')
    await assert.rejects(readFile(`${file}.bak`, 'utf8')) // no backup created
  })

  it('aborts with ConfigConflictError if the file changes under us', async () => {
    await writeFile(file, 'v1\n')
    await assert.rejects(
      editConfig(file, async () => {
        // Simulate an external hand-edit landing during our transform.
        await writeFile(file, 'external-edit\n')
        return 'our-change\n'
      }),
      ConfigConflictError,
    )
    // Our change was NOT applied — the external edit stands.
    assert.equal(await readFile(file, 'utf8'), 'external-edit\n')
  })

  it('refuses the edit with ConfigBackupError when a directory sits at the .bak path — bytes unchanged, no temp left', async () => {
    // own.5 d: the backup is written or the edit is refused. A DIRECTORY at
    // `<path>.bak` blocks the copy (chmod would not, tests may run as root).
    await writeFile(file, 'ORIGINAL\n')
    await mkdir(`${file}.bak`)
    await assert.rejects(
      editConfig(file, () => 'NEW\n'),
      (err: unknown) => {
        assert.ok(err instanceof ConfigBackupError)
        assert.equal(err.name, 'ConfigBackupError')
        assert.equal(err.path, file)
        assert.equal(err.backup, `${file}.bak`)
        assert.equal(err.reason, 'EISDIR')
        assert.equal(err.message, `Could not write the backup ${file}.bak of ${file} (EISDIR). Nothing was changed.`)
        return true
      },
    )
    assert.equal(await readFile(file, 'utf8'), 'ORIGINAL\n', 'the config file keeps its bytes')
    const names = await readdir(dir)
    assert.deepEqual(names.filter(n => n.includes('.tmp-')), [], 'no .tmp- file left in the directory')
  })

  it('a first write to a missing file proceeds with no backup (nothing to back up)', async () => {
    await assert.doesNotReject(editConfig(file, () => 'NEW\n'))
    assert.equal(await readFile(file, 'utf8'), 'NEW\n')
    await assert.rejects(readFile(`${file}.bak`, 'utf8')) // no backup created
    const names = await readdir(dir)
    assert.deepEqual(names, ['smb.conf'], 'only the file itself was left behind')
  })

  it('backup: false writes without touching the existing recovery copy (own.12d b)', async () => {
    await writeFile(file, 'ORIGINAL\n')
    await editConfig(file, () => 'REJECTED\n')
    assert.equal(await readFile(`${file}.bak`, 'utf8'), 'ORIGINAL\n', 'the first write backed up the accepted text')
    await editConfig(file, () => 'RESTORED\n', { backup: false })
    assert.equal(await readFile(file, 'utf8'), 'RESTORED\n', 'the file was written')
    assert.equal(await readFile(`${file}.bak`, 'utf8'), 'ORIGINAL\n', 'the recovery copy keeps the accepted text')
  })

  it('returns false for a no-op and true after a write (own.5 d)', async () => {
    await writeFile(file, 'SAME\n')
    assert.equal(await editConfig(file, cur => cur), false, 'a no-op says it wrote nothing')
    assert.equal(await editConfig(file, () => 'CHANGED\n'), true, 'a real write says so')
  })

  it('serializes concurrent edits — no lost update', async () => {
    await writeFile(file, '')
    // Fire two appends concurrently; the per-file lock must serialize them so
    // both land (a naive read-modify-write would lose one).
    await Promise.all([
      editConfig(file, cur => `${cur}A\n`),
      editConfig(file, cur => `${cur}B\n`),
    ])
    const out = await readFile(file, 'utf8')
    assert.ok(out.includes('A\n') && out.includes('B\n'), `expected both appends, got: ${JSON.stringify(out)}`)
  })
})
