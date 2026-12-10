import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { applyConfigChange } from '../config-change.js'

/**
 * The one lock-held sequence the four config-file owners share (own.14 a), on
 * REAL files through the real config writer in a temp directory: every code of
 * `Applied` is reached, and the file's bytes and its recovery copy are asserted
 * next to each answer — the helper that replaced four copies of the sequence
 * must behave exactly like every one of them.
 */

/** An owner's own value class, like mdadm's MdadmConfValueError. */
class OwnerValueError extends Error {
}

describe('applyConfigChange', () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-config-change-'))
    file = join(dir, 'conf')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('wrote: the candidate lands, the bytes before and after and the carry come back, the recovery copy holds the old text', async () => {
    await writeFile(file, 'v1\n')
    const applied = await applyConfigChange(file, current => ({ text: `${current}added\n`, carry: { moved: 1 } }))
    assert.deepEqual(applied, { code: 'wrote', from: 'v1\n', to: 'v1\nadded\n', carry: { moved: 1 } })
    assert.equal(await readFile(file, 'utf8'), 'v1\nadded\n')
    assert.equal(await readFile(`${file}.bak`, 'utf8'), 'v1\n')
  })

  it('same: a candidate equal to the file is answered, nothing is written or backed up', async () => {
    await writeFile(file, 'same\n')
    const applied = await applyConfigChange(file, current => ({ text: current, carry: null }))
    assert.deepEqual(applied, { code: 'same', to: 'same\n', carry: null })
    assert.equal(await readFile(file, 'utf8'), 'same\n')
    await assert.rejects(readFile(`${file}.bak`, 'utf8'))
  })

  it('answered: the owner\'s answer comes back, nothing is written or backed up', async () => {
    await writeFile(file, 'keep\n')
    const applied = await applyConfigChange(file, () => ({ answer: 'refused' }))
    assert.deepEqual(applied, { code: 'answered', answer: 'refused' })
    assert.equal(await readFile(file, 'utf8'), 'keep\n')
    await assert.rejects(readFile(`${file}.bak`, 'utf8'))
  })

  it('answered with null: an answer whose value IS null is still an answer, not a candidate', async () => {
    await writeFile(file, 'keep\n')
    const applied = await applyConfigChange(file, () => ({ answer: null }))
    assert.deepEqual(applied, { code: 'answered', answer: null })
    assert.equal(await readFile(file, 'utf8'), 'keep\n')
    await assert.rejects(readFile(`${file}.bak`, 'utf8'))
  })

  it('decide runs EXACTLY ONCE, on the text the writer read under its lock', async () => {
    await writeFile(file, 'once\n')
    let runs = 0
    const applied = await applyConfigChange(file, (current) => {
      runs++
      return { text: `${current}x\n`, carry: current }
    })
    assert.equal(runs, 1)
    assert.deepEqual(applied, { code: 'wrote', from: 'once\n', to: 'once\nx\n', carry: 'once\n' })
  })

  it('conflict: a hand edit landing while decide runs answers conflict and writes nothing', async () => {
    await writeFile(file, 'v1\n')
    const applied = await applyConfigChange(file, async () => {
      await writeFile(file, 'external\n')
      return { text: 'ours\n', carry: null }
    })
    assert.deepEqual(applied, { code: 'conflict' })
    assert.equal(await readFile(file, 'utf8'), 'external\n', 'the external edit stands')
  })

  it('an answer stands even when a hand edit lands while decide runs: writing nothing takes the writer\'s no-op short cut, before its conflict re-check (today\'s behavior)', async () => {
    await writeFile(file, 'v1\n')
    const applied = await applyConfigChange(file, async () => {
      await writeFile(file, 'external\n')
      return { answer: 'no' }
    })
    assert.deepEqual(applied, { code: 'answered', answer: 'no' })
    assert.equal(await readFile(file, 'utf8'), 'external\n', 'the external edit stands')
  })

  it('backup-failed: a directory at the recovery-copy path refuses the edit with its path and reason', async () => {
    await writeFile(file, 'v1\n')
    await mkdir(`${file}.bak`)
    const applied = await applyConfigChange(file, () => ({ text: 'v2\n', carry: null }))
    assert.equal(applied.code, 'backup-failed')
    if (applied.code !== 'backup-failed')
      return
    assert.equal(applied.backup, `${file}.bak`)
    assert.equal(applied.reason, 'EISDIR')
    assert.equal(await readFile(file, 'utf8'), 'v1\n', 'nothing was changed')
  })

  it('write-failed: a path the writer cannot read answers write-failed with the error message', async () => {
    await mkdir(file)
    const applied = await applyConfigChange(file, () => ({ text: 'v2\n', carry: null }))
    assert.equal(applied.code, 'write-failed')
    if (applied.code !== 'write-failed')
      return
    assert.match(applied.reason, /EISDIR/, 'the message, not the bare errno word — why(), not errorWord()')
  })

  it('failure mapping: the owner\'s own error class is answered as its own; the mapping sees the error before the shared checks', async () => {
    await writeFile(file, 'v1\n')
    const applied = await applyConfigChange(
      file,
      () => {
        throw new OwnerValueError('bad value')
      },
      { failure: err => (err instanceof OwnerValueError ? { code: 'invalid', reason: err.message } : null) },
    )
    assert.deepEqual(applied, { code: 'answered', answer: { code: 'invalid', reason: 'bad value' } })
    assert.equal(await readFile(file, 'utf8'), 'v1\n')
  })

  it('failure mapping answering null leaves the shared answers intact: a writer conflict still answers conflict', async () => {
    await writeFile(file, 'v1\n')
    const applied = await applyConfigChange(
      file,
      async () => {
        await writeFile(file, 'external\n')
        return { text: 'ours\n', carry: null }
      },
      { failure: () => null },
    )
    assert.deepEqual(applied, { code: 'conflict' })
  })

  it('a throwing decide without a mapping answers write-failed with the message', async () => {
    await writeFile(file, 'v1\n')
    const applied = await applyConfigChange(file, () => {
      throw new Error('caller bug')
    })
    assert.deepEqual(applied, { code: 'write-failed', reason: 'caller bug' })
    assert.equal(await readFile(file, 'utf8'), 'v1\n')
  })

  it('an async decide writes through the same sequence', async () => {
    await writeFile(file, 'v1\n')
    const applied = await applyConfigChange(file, async (current) => {
      await Promise.resolve()
      return { text: `${current}async\n`, carry: 'carried' }
    })
    assert.deepEqual(applied, { code: 'wrote', from: 'v1\n', to: 'v1\nasync\n', carry: 'carried' })
    assert.equal(await readFile(file, 'utf8'), 'v1\nasync\n')
  })

  it('a first write to an absent file writes it with no backup, like the writer', async () => {
    const applied = await applyConfigChange(file, () => ({ text: 'new\n', carry: null }))
    assert.deepEqual(applied, { code: 'wrote', from: '', to: 'new\n', carry: null })
    assert.equal(await readFile(file, 'utf8'), 'new\n')
    await assert.rejects(readFile(`${file}.bak`, 'utf8'))
  })
})
