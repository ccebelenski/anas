import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { configFileOwner, ConfigFileUnreadableError } from '../config-file-owner.js'

/**
 * The contract of a config-file owner, proved ONCE on an owner made here, so
 * the fstab, smb.conf and exports owners are three instances of tested
 * behaviour rather than three copies of it:
 *
 *  - one read of a file says its text, that the file is absent (ENOENT,
 *    ENOTDIR), or that it is there and could not be read (path + reason);
 *  - a missing file reads as an empty one; an unreadable one throws the one
 *    error, whose fields, name and sentence are asserted here;
 *  - the path is an explicit path, else the env override, else a lazily asked
 *    mock copy, else the node's default;
 *  - the backup path is the config writer's own suffix.
 */

const ENV = 'ANAS_TEST_CONFIG_PATH'
const DEFAULT = '/etc/anas-test.conf'
const owner = configFileOwner({ label: 'test', env: ENV, defaultPath: DEFAULT })

let dir: string

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'anas-config-file-owner-'))
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** Run `fn` with the env override unset, then restore it. */
async function withoutEnv(fn: () => void | Promise<void>): Promise<void> {
  const saved = process.env[ENV]
  try {
    delete process.env[ENV]
    await fn()
  }
  finally {
    if (saved === undefined)
      delete process.env[ENV]
    else
      process.env[ENV] = saved
  }
}

describe('read', () => {
  it('returns the exact text of a file', async () => {
    const path = join(dir, 'two-line.conf')
    const text = 'alpha = 1\nbeta = 2\n'
    await writeFile(path, text)
    assert.deepEqual(await owner.read(path), { code: 'ok', text })
  })

  it('reads an empty file as the text ""', async () => {
    const path = join(dir, 'empty.conf')
    await writeFile(path, '')
    assert.deepEqual(await owner.read(path), { code: 'ok', text: '' })
  })

  it('says absent for a path that does not exist', async () => {
    assert.deepEqual(await owner.read(join(dir, 'no-such.conf')), { code: 'absent' })
  })

  it('says absent for a path under a regular file (ENOTDIR)', async () => {
    const plain = join(dir, 'afile')
    await writeFile(plain, 'not a directory\n')
    assert.deepEqual(await owner.read(join(plain, 'conf')), { code: 'absent' })
  })

  it('says unreadable with the path and EISDIR for a directory at the path', async () => {
    const path = join(dir, 'a-directory')
    await mkdir(path)
    assert.deepEqual(await owner.read(path), { code: 'unreadable', path, reason: 'EISDIR' })
  })
})

describe('readAbsentAsEmpty', () => {
  it('returns the text of a file', async () => {
    const path = join(dir, 'present.conf')
    const text = 'gamma = 3\n'
    await writeFile(path, text)
    assert.equal(await owner.readAbsentAsEmpty(path), text)
  })

  it('returns "" for a missing path', async () => {
    assert.equal(await owner.readAbsentAsEmpty(join(dir, 'no-such-2.conf')), '')
  })

  it('rejects with ConfigFileUnreadableError for a directory at the path', async () => {
    const path = join(dir, 'unreadable-dir')
    await mkdir(path)
    await assert.rejects(owner.readAbsentAsEmpty(path), (err: unknown) => {
      assert.ok(err instanceof ConfigFileUnreadableError)
      assert.equal(err.name, 'ConfigFileUnreadableError')
      assert.equal(err.path, path)
      assert.equal(err.reason, 'EISDIR')
      assert.equal(err.message, `${path} could not be read (EISDIR). Check the file, then try again.`)
      return true
    })
  })
})

describe('the path', () => {
  it('names its label and its configured path defaults to its own default', async () => {
    await withoutEnv(() => {
      assert.equal(owner.label, 'test')
      assert.equal(owner.configuredPath(), DEFAULT)
      assert.equal(owner.resolvedPath(), DEFAULT)
    })
  })

  it('an explicit path wins over the env, the env over a mock copy, the mock copy over the default', async () => {
    const saved = process.env[ENV]
    try {
      process.env[ENV] = join(dir, 'from-env.conf')
      assert.equal(owner.resolvedPath({ explicit: '/given.conf', mockPath: () => join(dir, 'mock.conf') }), '/given.conf')
      assert.equal(owner.resolvedPath({ mockPath: () => join(dir, 'mock.conf') }), join(dir, 'from-env.conf'))
      delete process.env[ENV]
      assert.equal(owner.resolvedPath({ mockPath: () => join(dir, 'mock.conf') }), join(dir, 'mock.conf'))
      assert.equal(owner.resolvedPath(), DEFAULT)
    }
    finally {
      if (saved === undefined)
        delete process.env[ENV]
      else
        process.env[ENV] = saved
    }
  })

  it('does not ask for a mock copy when the env already answers', () => {
    const saved = process.env[ENV]
    let asked = 0
    try {
      process.env[ENV] = join(dir, 'from-env.conf')
      owner.resolvedPath({ mockPath: () => {
        asked++
        return join(dir, 'mock.conf')
      } })
      assert.equal(asked, 0)
    }
    finally {
      if (saved === undefined)
        delete process.env[ENV]
      else
        process.env[ENV] = saved
    }
  })
})

describe('backupPath', () => {
  it('names the config writer\'s backup copy beside the given file', () => {
    assert.equal(owner.backupPath('/etc/anas-test.conf'), '/etc/anas-test.conf.bak')
    assert.equal(owner.backupPath(join(dir, 'conf')), join(dir, 'conf.bak'))
  })
})
