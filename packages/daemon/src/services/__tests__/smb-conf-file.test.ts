import type { CommandExecutor, ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  assertSmbConfLoads,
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
 * and the path is SMB_CONF_PATH when set, else /etc/samba/smb.conf. Since
 * own.5 d it also owns the load gate: is a candidate text safe for Samba to
 * read (assertSmbConfLoads).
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

describe('assertSmbConfLoads', () => {
  /**
   * A recording executor double: when testparm is called it first reads the
   * candidate temp it was handed, so the test sees what the file held and
   * with which mode AT the moment testparm ran.
   */
  function gateDouble(result: ExecResult): {
    executor: CommandExecutor
    calls: Array<{ command: string, args: string[] }>
    temps: Array<{ path: string, text: string, mode: number }>
  } {
    const calls: Array<{ command: string, args: string[] }> = []
    const temps: Array<{ path: string, text: string, mode: number }> = []
    const executor = {
      exec: async (command: string, args: string[]) => {
        calls.push({ command, args })
        const tmp = args[1] ?? ''
        temps.push({ path: tmp, text: await readFile(tmp, 'utf8'), mode: (await stat(tmp)).mode & 0o777 })
        return result
      },
    } as unknown as CommandExecutor
    return { executor, calls, temps }
  }

  const OK = { stdout: 'Loaded services file OK.', stderr: '', exitCode: 0 }
  const CANDIDATE = '[global]\n\tworkgroup = WORKGROUP\n\n[media]\n\tpath = /tank/media\n'

  it('testparm reads the candidate from a private temp in the config\'s own directory', async () => {
    const sub = join(dir, 'gate1')
    await mkdir(sub)
    const path = join(sub, 'smb.conf')
    await writeFile(path, CANDIDATE)
    const { executor, calls, temps } = gateDouble(OK)
    await assertSmbConfLoads(executor, path, CANDIDATE)
    assert.deepEqual(calls.map(c => [c.command, c.args[0]]), [['/usr/bin/testparm', '-s']], 'one testparm -s call')
    assert.equal(temps.length, 1)
    const tmp = temps[0]!
    assert.equal(tmp.text, CANDIDATE, 'the temp holds the candidate text when testparm runs')
    assert.equal(dirname(tmp.path), dirname(path), 'the temp sits in the config\'s own directory')
    assert.ok(!tmp.path.endsWith('.anas-testparm.tmp'), 'not the old fixed name')
    assert.match(basename(tmp.path), /^\.smb\.conf\.tmp-\d+-[0-9a-f]+$/, 'the config writer\'s unpredictable temp name')
    assert.equal(tmp.mode, 0o600, 'private from the first byte (mode 0600)')
  })

  it('two calls use two different temp names', async () => {
    const path = join(dir, 'gate-two-smb.conf')
    const { executor, temps } = gateDouble(OK)
    await assertSmbConfLoads(executor, path, CANDIDATE)
    await assertSmbConfLoads(executor, path, CANDIDATE)
    assert.equal(temps.length, 2)
    assert.notEqual(temps[0]!.path, temps[1]!.path, 'never the same temp twice')
  })

  it('the temp is gone after a success', async () => {
    const path = join(dir, 'gate-ok-smb.conf')
    const { executor, temps } = gateDouble(OK)
    await assertSmbConfLoads(executor, path, CANDIDATE)
    await assert.rejects(stat(temps[0]!.path))
  })

  it('a non-zero exit throws the sentence with testparm\'s stderr, and the temp is gone', async () => {
    const path = join(dir, 'gate-bad-smb.conf')
    const { executor, temps } = gateDouble({ stdout: '', stderr: '  Unknown parameter encountered at line 4  ', exitCode: 1 })
    await assert.rejects(
      assertSmbConfLoads(executor, path, CANDIDATE),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal(err.message, 'smb.conf failed testparm validation — the change was not applied: Unknown parameter encountered at line 4')
        return true
      },
    )
    await assert.rejects(stat(temps[0]!.path), 'the temp is removed after a failing testparm too')
  })

  it('an empty stderr names the exit code in the sentence', async () => {
    const path = join(dir, 'gate-bare-smb.conf')
    const { executor } = gateDouble({ stdout: '', stderr: '', exitCode: 2 })
    await assert.rejects(
      assertSmbConfLoads(executor, path, CANDIDATE),
      /smb\.conf failed testparm validation — the change was not applied: testparm exited with code 2$/,
    )
  })
})

describe('smbConfBackupPath', () => {
  it('names the config writer\'s backup copy beside the given smb.conf', () => {
    assert.equal(smbConfBackupPath('/etc/samba/smb.conf'), '/etc/samba/smb.conf.bak')
    assert.equal(smbConfBackupPath(join(dir, 'smb.conf')), join(dir, 'smb.conf.bak'))
  })
})
