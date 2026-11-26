import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  configuredSmbConfPath,
  readSmbConf,
  readSmbConfAbsentAsEmpty,
  resolvedSmbConfPath,
  smbConfBackupPath,
  SmbConfUnreadableError,
} from '../smb-conf-file.js'

/**
 * The contract of the /etc/samba/smb.conf file owner: one read of a file says
 * its text, that the file is absent (ENOENT, ENOTDIR), or that it is there and
 * could not be read (path + reason); a missing file reads as an empty one;
 * and the path is SMB_CONF_PATH when set, else /etc/samba/smb.conf.
 */

let dir: string

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'anas-smb-conf-file-'))
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('readSmbConf', () => {
  it('returns the exact text of a file with two stanzas', async () => {
    const path = join(dir, 'two-stanza-smb.conf')
    const text = '[global]\n\tworkgroup = WORKGROUP\n\n[media]\n\tpath = /tank/media\n'
    await writeFile(path, text)
    assert.deepEqual(await readSmbConf(path), { code: 'ok', text })
  })

  it('reads an empty file as the text ""', async () => {
    const path = join(dir, 'empty-smb.conf')
    await writeFile(path, '')
    assert.deepEqual(await readSmbConf(path), { code: 'ok', text: '' })
  })

  it('says absent for a path that does not exist', async () => {
    assert.deepEqual(await readSmbConf(join(dir, 'no-such-smb.conf')), { code: 'absent' })
  })

  it('says absent for a path under a regular file (ENOTDIR)', async () => {
    const plain = join(dir, 'afile')
    await writeFile(plain, 'not a directory\n')
    assert.deepEqual(await readSmbConf(join(plain, 'smb.conf')), { code: 'absent' })
  })

  it('says unreadable with the path and EISDIR for a directory at the path', async () => {
    const path = join(dir, 'a-directory')
    await mkdir(path)
    assert.deepEqual(await readSmbConf(path), { code: 'unreadable', path, reason: 'EISDIR' })
  })
})

describe('readSmbConfAbsentAsEmpty', () => {
  it('returns the text of a file', async () => {
    const path = join(dir, 'present-smb.conf')
    const text = '[global]\n\tworkgroup = WORKGROUP\n'
    await writeFile(path, text)
    assert.equal(await readSmbConfAbsentAsEmpty(path), text)
  })

  it('returns "" for a missing path', async () => {
    assert.equal(await readSmbConfAbsentAsEmpty(join(dir, 'no-such-smb-2.conf')), '')
  })

  it('rejects with SmbConfUnreadableError for a directory at the path', async () => {
    const path = join(dir, 'unreadable-dir')
    await mkdir(path)
    await assert.rejects(readSmbConfAbsentAsEmpty(path), (err: unknown) => {
      assert.ok(err instanceof SmbConfUnreadableError)
      assert.equal(err.name, 'SmbConfUnreadableError')
      assert.equal(err.path, path)
      assert.equal(err.reason, 'EISDIR')
      assert.equal(err.message, `${path} could not be read (EISDIR). Check the file, then try again.`)
      return true
    })
  })
})

describe('configuredSmbConfPath', () => {
  it('returns SMB_CONF_PATH when set and /etc/samba/smb.conf when not', async () => {
    const saved = process.env.SMB_CONF_PATH
    try {
      process.env.SMB_CONF_PATH = join(dir, 'configured-smb.conf')
      assert.equal(configuredSmbConfPath(), join(dir, 'configured-smb.conf'))
      delete process.env.SMB_CONF_PATH
      assert.equal(configuredSmbConfPath(), '/etc/samba/smb.conf')
    }
    finally {
      if (saved === undefined)
        delete process.env.SMB_CONF_PATH
      else
        process.env.SMB_CONF_PATH = saved
    }
  })
})

describe('resolvedSmbConfPath', () => {
  it('an explicit path wins over the env, the env over a mock copy, the mock copy over the default', async () => {
    const saved = process.env.SMB_CONF_PATH
    try {
      process.env.SMB_CONF_PATH = join(dir, 'from-env.conf')
      assert.equal(resolvedSmbConfPath({ explicit: '/given.conf', mockPath: () => join(dir, 'mock.conf') }), '/given.conf')
      assert.equal(resolvedSmbConfPath({ mockPath: () => join(dir, 'mock.conf') }), join(dir, 'from-env.conf'))
      delete process.env.SMB_CONF_PATH
      assert.equal(resolvedSmbConfPath({ mockPath: () => join(dir, 'mock.conf') }), join(dir, 'mock.conf'))
      assert.equal(resolvedSmbConfPath(), '/etc/samba/smb.conf')
    }
    finally {
      if (saved === undefined)
        delete process.env.SMB_CONF_PATH
      else
        process.env.SMB_CONF_PATH = saved
    }
  })

  it('does not ask for a mock copy when the env already answers', () => {
    const saved = process.env.SMB_CONF_PATH
    let asked = 0
    try {
      process.env.SMB_CONF_PATH = join(dir, 'from-env.conf')
      resolvedSmbConfPath({ mockPath: () => {
        asked++
        return join(dir, 'mock.conf')
      } })
      assert.equal(asked, 0)
    }
    finally {
      if (saved === undefined)
        delete process.env.SMB_CONF_PATH
      else
        process.env.SMB_CONF_PATH = saved
    }
  })
})

describe('smbConfBackupPath', () => {
  it('names the config writer\'s backup copy beside the given smb.conf', () => {
    assert.equal(smbConfBackupPath('/etc/samba/smb.conf'), '/etc/samba/smb.conf.bak')
    assert.equal(smbConfBackupPath(join(dir, 'smb.conf')), join(dir, 'smb.conf.bak'))
  })
})
