import type { CommandExecutor, ExecResult } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { foreignProgramLinkUnresolved, foreignProgramRefusal, foreignProgramUnreadable, mdadmChangeRefusal } from '../ahr-mdadm-conf.js'
import { mdadmConf, UPDATE_INITRAMFS } from '../mdadm-conf-owner.js'

/**
 * The /etc/mdadm/mdadm.conf owner's contract (own.11), on real files in a temp
 * directory and a recording executor double. Every code of `MdadmChange` is
 * reached and the file's BYTES are asserted after each change: a code that
 * leaves the file wrong is worse than a missing code. What moved decides the
 * reloads — `unchanged` runs the executor ZERO times.
 */

const __dirname = dirname(fileURLToPath(import.meta.url))

/** A CAPTURED Debian mdadm.conf (the parser tests' own fixture) — never typed here. */
const FIXTURE = readFileSync(join(__dirname, '../../fixtures/ahr/mdadm-conf-debian-sample'), 'utf8')

const HOOK = 'PROGRAM /usr/local/bin/anas-md-event'
const UPDATES = [UPDATE_INITRAMFS, '-u']
const RESTART = ['/usr/bin/systemctl', 'try-restart', 'mdmonitor.service']
const BUDGET_MS = 600_000

const P1 = { name: 'tank-r1', uuid: '9f3c1a2b:4d5e6f70:8192a3b4:c5d6e7f8' }
const P2 = { name: 'tank-r2', uuid: '01234567:89abcdef:01234567:89abcdef' }
const STOCK = `# keep me\nARRAY /dev/md0 metadata=1.2 name=oldbox:0 UUID=11111111:22222222:33333333:44444444\nMAILADDR root\n`

const OK: ExecResult = { stdout: '', stderr: '', exitCode: 0 }
const fails = (stderr: string): ExecResult => ({ stdout: '', stderr, exitCode: 1 })

interface Call { command: string, args: string[], timeoutMs?: number }
type Answer = ExecResult | ((call: Call) => Promise<ExecResult>)

/** The executor the tests script, recording every call and answering by call number. */
function recorder(plan: Answer[] = []): { executor: CommandExecutor, calls: Call[] } {
  const calls: Call[] = []
  const executor: CommandExecutor = {
    async exec(command, args, opts) {
      const call: Call = { command, args, ...(typeof opts?.timeoutMs === 'number' ? { timeoutMs: opts.timeoutMs } : {}) }
      calls.push(call)
      const answer = plan[calls.length - 1]
      if (answer === undefined)
        return OK
      return typeof answer === 'function' ? answer(call) : answer
    },
    pipeline: async () => {
      throw new Error('the mdadm.conf owner runs no pipeline')
    },
    execToStream: async () => {
      throw new Error('the mdadm.conf owner streams nothing')
    },
  }
  return { executor, calls }
}

/** Every recorded call as `[command, ...args]`. */
const argv = (run: { calls: Call[] }): string[][] => run.calls.map(c => [c.command, ...c.args])

describe('the /etc/mdadm/mdadm.conf owner', () => {
  let dir: string
  let conf: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'anas-mdadm-owner-'))
    conf = join(dir, 'mdadm.conf')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('pin', () => {
    it('writes one canonical ARRAY line per array, refreshes the initramfs once, and never restarts the monitor', async () => {
      await writeFile(conf, STOCK)
      const run = recorder()
      const result = await mdadmConf.pin(run.executor, conf, [P1, P2])
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.arrays, 2)
      assert.equal(result.program, 'left')
      assert.equal(result.initramfs?.ok, true)
      assert.equal(result.monitor, null)
      assert.deepEqual(argv(run), [UPDATES])
      assert.equal(run.calls[0].timeoutMs, BUDGET_MS, 'the initramfs rebuild gets its own budget')
      assert.equal(await readFile(conf, 'utf8'), `${STOCK}ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${P1.uuid}\nARRAY /dev/md/tank-r2 metadata=1.2 UUID=${P2.uuid}\n`)
      assert.equal(await readFile(`${conf}.bak`, 'utf8'), STOCK, 'one recovery copy, the file before the edit')
    })

    it('answers unchanged, runs the executor ZERO times, and leaves the bytes alone for a pin already there', async () => {
      await mdadmConf.pin(recorder().executor, conf, [P1])
      const before = await readFile(conf, 'utf8')
      const run = recorder()
      const result = await mdadmConf.pin(run.executor, conf, [P1])
      assert.deepEqual(result, { code: 'unchanged' })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(conf, 'utf8'), before)
    })

    it('creates a missing conf (a first write has no backup) and refreshes once', async () => {
      const run = recorder()
      const result = await mdadmConf.pin(run.executor, conf, [P1])
      assert.equal(result.code, 'written')
      assert.deepEqual(argv(run), [UPDATES])
      assert.equal(await readFile(conf, 'utf8'), `ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${P1.uuid}\n`)
      assert.equal(existsSync(`${conf}.bak`), false, 'nothing to back up on a first write')
    })

    it('an empty list is unchanged and runs nothing', async () => {
      const run = recorder()
      assert.deepEqual(await mdadmConf.pin(run.executor, conf, []), { code: 'unchanged' })
      assert.deepEqual(run.calls, [])
      assert.equal(existsSync(conf), false)
    })

    it('a duplicated pin: rewriting one of two lines for the UUID still refreshes the initramfs', async () => {
      const text = `ARRAY /dev/md/old-name metadata=1.2 UUID=${P1.uuid}\nARRAY /dev/md/tank-r1 metadata=1.2 UUID=${P1.uuid}\n${HOOK}\n`
      await writeFile(conf, text)
      const run = recorder()
      const result = await mdadmConf.pin(run.executor, conf, [P1])
      assert.equal(result.code, 'written')
      assert.notEqual(await readFile(conf, 'utf8'), text, 'bytes moved')
      assert.deepEqual(argv(run), [UPDATES], 'an ARRAY line text moved = exactly one update-initramfs')
    })
  })

  describe('unpin', () => {
    it('removes the ARRAY line and refreshes the initramfs while another AHR pin is left', async () => {
      await mdadmConf.pin(recorder().executor, conf, [P1, P2])
      const run = recorder()
      const result = await mdadmConf.unpin(run.executor, conf, [P1.uuid])
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.arrays, 1)
      assert.equal(result.program, 'left')
      assert.equal(result.monitor, null)
      assert.deepEqual(argv(run), [UPDATES])
      assert.equal(await readFile(conf, 'utf8'), `ARRAY /dev/md/tank-r2 metadata=1.2 UUID=${P2.uuid}\n`)
    })

    it('the last AHR pin going retires ANAS\'s PROGRAM line: initramfs then monitor', async () => {
      await mdadmConf.pinAndInstallHook(recorder().executor, conf, [P1])
      const run = recorder()
      const result = await mdadmConf.unpin(run.executor, conf, [P1.uuid])
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.arrays, 1)
      assert.equal(result.program, 'retired')
      assert.equal(result.initramfs?.ok, true)
      assert.equal(result.monitor?.ok, true)
      assert.deepEqual(argv(run), [UPDATES, RESTART], 'the initramfs first, then the monitor')
      assert.equal(await readFile(conf, 'utf8'), '')
    })

    it('an operator\'s own PROGRAM line survives the last unpin', async () => {
      const operator = `${STOCK}PROGRAM /usr/sbin/handle-mdadm-events\n`
      await writeFile(conf, STOCK)
      await mdadmConf.pin(recorder().executor, conf, [P1])
      const withOperator = await readFile(conf, 'utf8')
      await writeFile(conf, `${withOperator}PROGRAM /usr/sbin/handle-mdadm-events\n`)
      const run = recorder()
      const result = await mdadmConf.unpin(run.executor, conf, [P1.uuid])
      assert.equal(result.code, 'written')
      if (result.code === 'written') {
        assert.equal(result.program, 'left')
        assert.equal(result.monitor, null)
      }
      assert.equal(await readFile(conf, 'utf8'), operator)
    })

    it('answers unchanged and runs nothing for a UUID the file does not pin', async () => {
      await writeFile(conf, STOCK)
      const run = recorder()
      assert.deepEqual(await mdadmConf.unpin(run.executor, conf, [P1.uuid]), { code: 'unchanged' })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(conf, 'utf8'), STOCK)
    })

    // own.12d a: a retried destroy whose pins are already gone still applies
    // the retire rule — ANAS's hook must not be left behind by an empty list.
    it('with NO UUIDs still retires ANAS\'s hook when no AHR pin is left', async () => {
      await writeFile(conf, `${STOCK}${HOOK}\n`)
      const run = recorder()
      const result = await mdadmConf.unpin(run.executor, conf, [])
      assert.equal(result.code, 'written')
      if (result.code === 'written') {
        assert.equal(result.arrays, 0)
        assert.equal(result.program, 'retired')
        assert.equal(result.initramfs, null, 'no ARRAY line moved, so no initramfs refresh')
        assert.equal(result.monitor?.ok, true, 'the monitor restarts for the retired hook')
      }
      assert.deepEqual(argv(run), [RESTART])
      assert.equal(await readFile(conf, 'utf8'), STOCK)
    })

    it('with no UUIDs and nothing to retire is unchanged: no write, no backup, no command', async () => {
      await writeFile(conf, STOCK)
      const run = recorder()
      assert.deepEqual(await mdadmConf.unpin(run.executor, conf, []), { code: 'unchanged' })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(conf, 'utf8'), STOCK)
      assert.equal(existsSync(`${conf}.bak`), false, 'an edit that changes no byte takes no backup')
    })

    it('removes EVERY line carrying the UUID: two duplicated pins count as two, one initramfs', async () => {
      const text = `ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${P1.uuid}\nARRAY /dev/md/tank-r1 metadata=1.2 UUID=${P1.uuid}\nARRAY /dev/md/tank-r2 metadata=1.2 UUID=${P2.uuid}\n${HOOK}\n`
      await writeFile(conf, text)
      const run = recorder()
      const result = await mdadmConf.unpin(run.executor, conf, [P1.uuid])
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.arrays, 2)
      assert.equal(result.program, 'left')
      assert.deepEqual(argv(run), [UPDATES])
      assert.equal(await readFile(conf, 'utf8'), `ARRAY /dev/md/tank-r2 metadata=1.2 UUID=${P2.uuid}\n${HOOK}\n`)
    })

    it('a duplicated pin: the text moved by the unpin still refreshes the initramfs', async () => {
      const text = `ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${P1.uuid}\nARRAY /dev/md/tank-r1 metadata=1.2 UUID=${P1.uuid}\nARRAY /dev/md/tank-r2 metadata=1.2 UUID=${P2.uuid}\n`
      await writeFile(conf, text)
      const run = recorder()
      const result = await mdadmConf.unpin(run.executor, conf, [P1.uuid])
      assert.equal(result.code, 'written')
      assert.notEqual(await readFile(conf, 'utf8'), text)
      assert.deepEqual(argv(run), [UPDATES])
    })

    it('the hook stays while ANOTHER pool is still pinned, and retires with the last of its own', async () => {
      const R2POOL = { name: 'data-r1', uuid: 'deadbeef:00000000:00000000:00000001' }
      await writeFile(conf, STOCK)
      await mdadmConf.pin(recorder().executor, conf, [P1, R2POOL])
      await mdadmConf.installHook(recorder().executor, conf)

      await mdadmConf.unpin(recorder().executor, conf, [P1.uuid])
      const mid = await readFile(conf, 'utf8')
      assert.ok(!mid.includes(P1.uuid))
      assert.ok(mid.includes(`ARRAY /dev/md/${R2POOL.name} metadata=1.2 UUID=${R2POOL.uuid}`))
      assert.ok(mid.includes(HOOK), 'the hook stays while another pool is pinned')

      await mdadmConf.unpin(recorder().executor, conf, [R2POOL.uuid])
      assert.equal(await readFile(conf, 'utf8'), STOCK)
    })

    it('with BOTH the operator\'s PROGRAM line and ANAS\'s hook present, the last unpin removes ONLY the ANAS line', async () => {
      const both = `${STOCK}PROGRAM /usr/sbin/handle-mdadm-events\n${HOOK}\n`
      await writeFile(conf, both)
      await mdadmConf.pin(recorder().executor, conf, [P1])
      await mdadmConf.unpin(recorder().executor, conf, [P1.uuid])
      const out = await readFile(conf, 'utf8')
      assert.ok(!out.includes(HOOK), 'ANAS\'s own hook retires')
      assert.ok(out.includes('PROGRAM /usr/sbin/handle-mdadm-events'), 'the operator\'s hook survives')
      assert.ok(!out.includes(P1.uuid), 'the pin is gone')
    })

    it('a pinned array ANAS did not write (hand-built, AHR-shaped name) keeps the hook', async () => {
      const handBuilt = `${STOCK}ARRAY /dev/md/handy-r1 metadata=1.2 UUID=cafe0000:00000000:00000000:00000001\n`
      await writeFile(conf, handBuilt)
      await mdadmConf.pin(recorder().executor, conf, [P1])
      await mdadmConf.installHook(recorder().executor, conf)
      await mdadmConf.unpin(recorder().executor, conf, [P1.uuid])
      const out = await readFile(conf, 'utf8')
      assert.ok(out.includes(HOOK))
      assert.ok(!out.includes(P1.uuid))
    })
  })

  // The ONE mapping from the owner's refusal codes to the words every job says
  // (own.11): conflict and backup-failed keep the config writer's own messages,
  // the symlink and unreadable refusals name the path, the rest carry a reason.
  describe('mdadmChangeRefusal', () => {
    const target = '/etc/mdadm/mdadm.conf'
    it('foreign is the refusal sentence; link-unresolved and unreadable name the path and what was not written', () => {
      assert.equal(mdadmChangeRefusal({ code: 'foreign', program: '/opt/mine' }, target), foreignProgramRefusal('/opt/mine'))
      assert.equal(
        mdadmChangeRefusal({ code: 'link-unresolved', path: '/etc/mdadm/mdadm.conf', reason: 'ENOENT' }, target),
        '/etc/mdadm/mdadm.conf is a symbolic link whose target cannot be resolved (ENOENT) — mdadm.conf was not written',
      )
      assert.equal(
        mdadmChangeRefusal({ code: 'unreadable', path: target, reason: 'ENOTDIR' }, target),
        `${target} could not be checked before the write (ENOTDIR) — mdadm.conf was not written`,
      )
    })

    it('conflict and backup-failed keep the config writer\'s own messages; write-failed and invalid carry their reason', () => {
      assert.equal(mdadmChangeRefusal({ code: 'conflict' }, target), `Config file '${target}' changed on disk during the operation — retry against the current state`)
      assert.equal(mdadmChangeRefusal({ code: 'backup-failed', backup: `${target}.bak`, reason: 'EISDIR' }, target), `Could not write the backup ${target}.bak of ${target} (EISDIR). Nothing was changed.`)
      assert.equal(mdadmChangeRefusal({ code: 'write-failed', reason: 'ENOENT' }, target), 'ENOENT')
      assert.equal(mdadmChangeRefusal({ code: 'invalid', reason: 'invalid md array name' }, target), 'invalid md array name')
    })
  })

  describe('installHook', () => {
    it('installs ANAS\'s PROGRAM line and restarts mdmonitor ONCE, never the initramfs', async () => {
      await writeFile(conf, STOCK)
      const run = recorder()
      const result = await mdadmConf.installHook(run.executor, conf)
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.arrays, 0)
      assert.equal(result.program, 'installed')
      assert.equal(result.initramfs, null)
      assert.equal(result.monitor?.ok, true)
      assert.deepEqual(argv(run), [RESTART])
      assert.equal(await readFile(conf, 'utf8'), `${STOCK}${HOOK}\n`)
    })

    it('answers unchanged, with ZERO executor calls, when ANAS\'s line is already there', async () => {
      await writeFile(conf, `${STOCK}${HOOK}\n`)
      const run = recorder()
      assert.deepEqual(await mdadmConf.installHook(run.executor, conf), { code: 'unchanged' })
      assert.deepEqual(run.calls, [])
    })

    it('answers foreign for another PROGRAM line, writing nothing', async () => {
      const foreign = `${STOCK}PROGRAM /usr/sbin/handle-mdadm-events\n`
      await writeFile(conf, foreign)
      const run = recorder()
      assert.deepEqual(await mdadmConf.installHook(run.executor, conf), { code: 'foreign', program: '/usr/sbin/handle-mdadm-events' })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(conf, 'utf8'), foreign)
    })
  })

  describe('pinAndInstallHook', () => {
    it('on a CAPTURED mdadm.conf: both reloads in order, ONE backup, every foreign byte kept', async () => {
      await writeFile(conf, FIXTURE)
      const run = recorder()
      const result = await mdadmConf.pinAndInstallHook(run.executor, conf, [P1])
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.arrays, 1)
      assert.equal(result.program, 'installed')
      assert.deepEqual(argv(run), [UPDATES, RESTART])
      assert.equal(
        await readFile(conf, 'utf8'),
        `${FIXTURE}ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${P1.uuid}\n${HOOK}\n`,
        'comments, MAILADDR, HOMEHOST and the foreign ARRAY lines survive byte-for-byte',
      )
      assert.equal(await readFile(`${conf}.bak`, 'utf8'), FIXTURE, 'one recovery copy of the captured file')
    })

    it('a foreign PROGRAM line writes NOTHING, the pins included', async () => {
      const foreign = `${STOCK}PROGRAM /usr/sbin/handle-mdadm-events\n`
      await writeFile(conf, foreign)
      const run = recorder()
      assert.deepEqual(await mdadmConf.pinAndInstallHook(run.executor, conf, [P1]), { code: 'foreign', program: '/usr/sbin/handle-mdadm-events' })
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(conf, 'utf8'), foreign, 'not one pin was written')
      assert.equal(existsSync(`${conf}.bak`), false, 'nothing was backed up either')
    })
  })

  // The operator's ruling (2026-11-28): a reload that fails AFTER the file was
  // written leaves the written text. It is a fact on `written`, never a restore
  // and never a raise; and the second reload still runs.
  describe('a reload that fails after the text is written', () => {
    it('keeps the pins and reports the stderr', async () => {
      await writeFile(conf, STOCK)
      const result = await mdadmConf.pin(recorder([fails('update-initramfs: boom\n')]).executor, conf, [P1])
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.deepEqual(result.initramfs, { ran: true, ok: false, message: 'update-initramfs: boom' })
      assert.ok((await readFile(conf, 'utf8')).includes(P1.uuid), 'the ARRAY line stays')
    })

    it('reports the command and exit code when stderr is blank', async () => {
      await writeFile(conf, STOCK)
      const result = await mdadmConf.pin(recorder([fails('')]).executor, conf, [P1])
      assert.equal(result.code, 'written')
      if (result.code === 'written')
        assert.deepEqual(result.initramfs, { ran: true, ok: false, message: 'update-initramfs -u exited 1' })
    })

    it('reports ran false with the reason when the command cannot run', async () => {
      await writeFile(conf, STOCK)
      const run = recorder([async () => {
        throw new Error('spawn update-initramfs EAGAIN')
      }])
      const result = await mdadmConf.pin(run.executor, conf, [P1])
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.initramfs?.ran, false)
      assert.equal(result.initramfs?.ok, false)
      assert.match(result.initramfs?.message ?? '', /EAGAIN/)
      assert.ok((await readFile(conf, 'utf8')).includes(P1.uuid))
    })

    it('the monitor still runs when the initramfs failed first', async () => {
      await writeFile(conf, STOCK)
      const run = recorder([fails('initramfs failed')])
      const result = await mdadmConf.pinAndInstallHook(run.executor, conf, [P1])
      assert.equal(result.code, 'written')
      if (result.code !== 'written')
        return
      assert.equal(result.initramfs?.ok, false)
      assert.equal(result.monitor?.ok, true)
      assert.deepEqual(argv(run), [UPDATES, RESTART])
    })
  })

  describe('the symlink rule', () => {
    it('edits through the link and the link stays a link', async () => {
      await mkdir(join(dir, 'real'))
      const target = join(dir, 'real', 'mdadm.conf')
      await writeFile(target, STOCK)
      await symlink(target, conf)
      const result = await mdadmConf.pin(recorder().executor, conf, [P1])
      assert.equal(result.code, 'written')
      assert.equal((await lstat(conf)).isSymbolicLink(), true, 'the link was not replaced by a regular file')
      assert.ok((await readFile(target, 'utf8')).includes(P1.uuid), 'the target was edited')
    })

    it('a RELATIVE link target: pin, installHook and unpin edit the target, the link stays a link', async () => {
      await mkdir(join(dir, 'real'))
      const target = join(dir, 'real', 'mdadm.conf')
      await writeFile(target, STOCK)
      await symlink('real/mdadm.conf', conf)
      const run = recorder()
      assert.equal((await mdadmConf.pin(run.executor, conf, [P1])).code, 'written')
      assert.equal((await mdadmConf.installHook(run.executor, conf)).code, 'written')
      assert.equal(await readlink(conf), 'real/mdadm.conf', 'the link still points at the same relative target')
      assert.equal(await readFile(target, 'utf8'), `${STOCK}ARRAY /dev/md/tank-r1 metadata=1.2 UUID=${P1.uuid}\n${HOOK}\n`)
      assert.equal((await mdadmConf.unpin(run.executor, conf, [P1.uuid])).code, 'written')
      assert.ok((await lstat(conf)).isSymbolicLink(), 'the link was never replaced by a regular file')
      assert.equal(await readFile(target, 'utf8'), STOCK)
    })

    it('a dangling link is never written', async () => {
      await mkdir(join(dir, 'real'))
      const target = join(dir, 'real', 'missing.conf')
      await symlink(target, conf)
      const run = recorder()
      const result = await mdadmConf.pin(run.executor, conf, [P1])
      assert.equal(result.code, 'link-unresolved')
      if (result.code === 'link-unresolved') {
        assert.equal(result.path, conf)
        assert.notEqual(result.reason, '')
      }
      assert.deepEqual(run.calls, [])
      assert.equal(existsSync(target), false, 'nothing appeared at the link target')
    })
  })

  describe('the obstacle matrix', () => {
    it('answers unreadable when the path is a directory', async () => {
      await mkdir(conf)
      const result = await mdadmConf.pin(recorder().executor, conf, [P1])
      assert.equal(result.code, 'unreadable')
      if (result.code === 'unreadable')
        assert.equal(result.path, conf)
    })

    it('a path UNDER a regular file answers unreadable (ENOTDIR) for pin, unpin and installHook: zero commands, bytes unchanged', async () => {
      await writeFile(conf, STOCK)
      const under = join(conf, 'mdadm.conf')
      const run = recorder()
      const pinResult = await mdadmConf.pin(run.executor, under, [P1])
      const unpinResult = await mdadmConf.unpin(run.executor, under, [P1.uuid])
      const hookResult = await mdadmConf.installHook(run.executor, under)
      for (const [verb, result] of [['pin', pinResult], ['unpin', unpinResult], ['installHook', hookResult]] as const) {
        assert.equal(result.code, 'unreadable', verb)
        if (result.code === 'unreadable') {
          assert.equal(result.reason, 'ENOTDIR', verb)
          assert.equal(result.path, under, verb)
        }
      }
      assert.deepEqual(run.calls, [], 'not one command ran')
      assert.equal(await readFile(conf, 'utf8'), STOCK, 'the regular file is byte-for-byte untouched')
    })

    it('answers invalid for a pin the conf cannot carry: nothing written, zero commands', async () => {
      await writeFile(conf, STOCK)
      const run = recorder()
      const result = await mdadmConf.pin(run.executor, conf, [{ name: 'bad name', uuid: P1.uuid }])
      assert.equal(result.code, 'invalid')
      if (result.code === 'invalid')
        assert.match(result.reason, /invalid md array name/)
      assert.deepEqual(run.calls, [])
      assert.equal(await readFile(conf, 'utf8'), STOCK)
      assert.equal(existsSync(`${conf}.bak`), false)
    })

    it('answers write-failed when the parent directory is missing', async () => {
      const path = join(dir, 'gone', 'mdadm.conf')
      const result = await mdadmConf.pin(recorder().executor, path, [P1])
      assert.equal(result.code, 'write-failed')
      if (result.code === 'write-failed')
        assert.match(result.reason, /ENOENT/)
      assert.equal(existsSync(join(dir, 'gone')), false, 'the missing parent was not created')
      assert.equal(existsSync(path), false)
    })

    it('answers backup-failed and refuses the edit when the recovery copy cannot be written', async () => {
      await writeFile(conf, STOCK)
      await mkdir(`${conf}.bak`)
      const result = await mdadmConf.pin(recorder().executor, conf, [P1])
      assert.equal(result.code, 'backup-failed')
      if (result.code === 'backup-failed') {
        assert.equal(result.backup, `${conf}.bak`)
        assert.notEqual(result.reason, '')
      }
      assert.equal(await readFile(conf, 'utf8'), STOCK, 'nothing was changed')
    })

    it('answers conflict when the file changes under the writer', async () => {
      await symlink('/proc/sys/kernel/random/uuid', conf)
      const result = await mdadmConf.pin(recorder().executor, conf, [P1])
      assert.equal(result.code, 'conflict')
    })
  })

  // own.11 (b): the pre-wipe check answers a code, never a sentence — the
  // route and the job say the words (foreignProgramRefusal / Unreadable /
  // LinkUnresolved). The write target is resolved first, so a path that cannot
  // be written is caught HERE, before the first destructive command.
  describe('canTakePool', () => {
    it('absent is takeable; ANAS\'s own line is takeable; a foreign line is named', async () => {
      assert.deepEqual(await mdadmConf.canTakePool(conf), { code: 'ok' })
      await writeFile(conf, `${HOOK}\n`)
      assert.deepEqual(await mdadmConf.canTakePool(conf), { code: 'ok' })
      await writeFile(conf, 'PROGRAM /usr/sbin/site-alert\n')
      assert.deepEqual(await mdadmConf.canTakePool(conf), { code: 'foreign', program: '/usr/sbin/site-alert' })
    })

    it('a symlinked conf whose target exists is takeable (the link is resolved, nothing written)', async () => {
      await mkdir(join(dir, 'real'))
      const target = join(dir, 'real', 'mdadm.conf')
      await writeFile(target, `${STOCK}`)
      await symlink(target, conf)
      assert.deepEqual(await mdadmConf.canTakePool(conf), { code: 'ok' })
      assert.equal((await lstat(conf)).isSymbolicLink(), true, 'nothing was written through the link')
    })

    it('a directory at the conf path answers unreadable, and the words are foreignProgramUnreadable', async () => {
      await mkdir(conf)
      const answer = await mdadmConf.canTakePool(conf)
      assert.deepEqual(answer, { code: 'unreadable', path: conf, reason: 'EISDIR' })
      assert.equal(
        foreignProgramUnreadable(answer.code === 'unreadable' ? answer.reason : ''),
        `cannot read mdadm.conf (EISDIR) — refusing to create a pool whose monitor hook could not be checked`,
      )
    })

    it('a path UNDER a regular file answers unreadable (ENOTDIR) — the case a plain read called absent', async () => {
      await writeFile(conf, STOCK)
      const under = join(conf, 'mdadm.conf')
      const answer = await mdadmConf.canTakePool(under)
      assert.deepEqual(answer, { code: 'unreadable', path: under, reason: 'ENOTDIR' })
    })

    it('a dangling link answers link-unresolved, and the words carry the pre-wipe fact', async () => {
      await mkdir(join(dir, 'real'))
      const target = join(dir, 'real', 'missing.conf')
      await symlink(target, conf)
      const answer = await mdadmConf.canTakePool(conf)
      assert.equal(answer.code, 'link-unresolved')
      if (answer.code === 'link-unresolved') {
        assert.equal(answer.path, conf)
        assert.notEqual(answer.reason, '')
        assert.equal(
          foreignProgramLinkUnresolved(answer.path, answer.reason),
          `${conf} is a symbolic link whose target cannot be resolved (${answer.reason}) — an AHR pool cannot be created here until mdadm.conf can be written; nothing was touched`,
        )
      }
    })
  })

  describe('the steps and the read', () => {
    it('tells writing, then the initramfs, then the monitor, in that order', async () => {
      await writeFile(conf, STOCK)
      const steps: string[] = []
      const result = await mdadmConf.pinAndInstallHook(recorder().executor, conf, [P1], { onStep: step => steps.push(step) })
      assert.equal(result.code, 'written')
      assert.deepEqual(steps, ['writing', 'refreshing-initramfs', 'restarting-monitor'])
    })

    it('read answers the text, its pins and its PROGRAM line, absent, or unreadable — never throws', async () => {
      const absent = await mdadmConf.read(conf)
      assert.deepEqual(absent, { code: 'absent' })
      await writeFile(conf, STOCK)
      const ok = await mdadmConf.read(conf)
      assert.equal(ok.code, 'ok')
      if (ok.code === 'ok') {
        assert.equal(ok.text, STOCK, 'the text comes with the facts, from the ONE read')
        assert.deepEqual(ok.pins, [{ device: '/dev/md0', uuid: '11111111:22222222:33333333:44444444', name: 'oldbox:0' }])
        assert.equal(ok.program, undefined, 'no PROGRAM line in the stock conf')
      }
      await rm(conf)
      await mkdir(conf)
      const bad = await mdadmConf.read(conf)
      assert.equal(bad.code, 'unreadable')
      if (bad.code === 'unreadable')
        assert.equal(bad.path, conf)
    })

    it('read names ANAS\'s hook, a foreign PROGRAM line, and none for a commented one', async () => {
      await writeFile(conf, `${STOCK}${HOOK}\n`)
      const ours = await mdadmConf.read(conf)
      assert.equal(ours.code === 'ok' ? ours.program : null, '/usr/local/bin/anas-md-event')

      await writeFile(conf, `${STOCK}PROGRAM /usr/sbin/foreign-monitor\n`)
      const foreign = await mdadmConf.read(conf)
      assert.equal(foreign.code === 'ok' ? foreign.program : null, '/usr/sbin/foreign-monitor')

      await writeFile(conf, `${STOCK}# ${HOOK}\n`)
      const commented = await mdadmConf.read(conf)
      assert.equal(commented.code === 'ok' ? commented.program : null, undefined, 'a commented PROGRAM line is not a hook')
      assert.equal(commented.code === 'ok' ? commented.pins.length : null, 1, 'the pins are still read beside it')
    })
  })
})
