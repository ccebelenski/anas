import type { CommandExecutor } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { smbConfCandidateLoads, smbConfFile } from '../smb-conf-file.js'

/**
 * What the smb.conf owner has of its own beside the contract every config-file
 * owner shares (services/config-file-owner.ts, proved once in
 * config-file-owner.test.ts): SMB_CONF_PATH names its file and
 * /etc/samba/smb.conf is the node's default, and it owns the load gate —
 * is a candidate text safe for Samba to read. own.10 turned the gate from a
 * thrower into an answerer (`{ ok: true } | { ok: false, reason }`): the
 * temp-file behaviour below is what it always had, now answered instead of
 * raised, because the smb.conf owner holds this gate and never throws.
 */

let dir: string

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'anas-smb-conf-file-'))
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('configuredPath', () => {
  it('returns SMB_CONF_PATH when set and /etc/samba/smb.conf when not', () => {
    const saved = process.env.SMB_CONF_PATH
    try {
      process.env.SMB_CONF_PATH = join(dir, 'configured-smb.conf')
      assert.equal(smbConfFile.configuredPath(), join(dir, 'configured-smb.conf'))
      delete process.env.SMB_CONF_PATH
      assert.equal(smbConfFile.configuredPath(), '/etc/samba/smb.conf')
    }
    finally {
      if (saved === undefined)
        delete process.env.SMB_CONF_PATH
      else
        process.env.SMB_CONF_PATH = saved
    }
  })
})

describe('smbConfCandidateLoads', () => {
  /**
   * A recording executor double: when testparm is called it first reads the
   * candidate temp it was handed, so the test sees what the file held and
   * with which mode AT the moment testparm ran.
   */
  function gateDouble(result: { stdout: string, stderr: string, exitCode: number }): {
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
    assert.deepEqual(await smbConfCandidateLoads(executor, path, CANDIDATE), { ok: true })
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
    await smbConfCandidateLoads(executor, path, CANDIDATE)
    await smbConfCandidateLoads(executor, path, CANDIDATE)
    assert.equal(temps.length, 2)
    assert.notEqual(temps[0]!.path, temps[1]!.path, 'never the same temp twice')
  })

  it('the temp is gone after a success', async () => {
    const path = join(dir, 'gate-ok-smb.conf')
    const { executor, temps } = gateDouble(OK)
    await smbConfCandidateLoads(executor, path, CANDIDATE)
    await assert.rejects(stat(temps[0]!.path))
  })

  it('a non-zero exit answers its reason, trimmed, and the temp is gone', async () => {
    const path = join(dir, 'gate-bad-smb.conf')
    const { executor, temps } = gateDouble({ stdout: '', stderr: '  Unknown parameter encountered at line 4  ', exitCode: 1 })
    // own.10: the gate answers Samba\'s own output; the caller builds the
    // sentence (`smb.conf failed testparm validation — the change was not applied: <reason>`).
    assert.deepEqual(
      await smbConfCandidateLoads(executor, path, CANDIDATE),
      { ok: false, reason: 'Unknown parameter encountered at line 4' },
    )
    await assert.rejects(stat(temps[0]!.path), 'the temp is removed after a failing testparm too')
  })

  it('an empty stderr names the exit code in the reason', async () => {
    const path = join(dir, 'gate-bare-smb.conf')
    const { executor } = gateDouble({ stdout: '', stderr: '', exitCode: 2 })
    assert.deepEqual(
      await smbConfCandidateLoads(executor, path, CANDIDATE),
      { ok: false, reason: 'testparm exited with code 2' },
    )
  })
})
