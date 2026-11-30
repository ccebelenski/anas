import type { CommandExecutor } from '../../executor/types.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { ProdExecutor } from '../../executor/prod.js'
import { sharePathLinkRefusal } from '../share-path.js'

/**
 * cr5.sl: the share doors' link refusal at the predicate, on a REAL temp tree
 * through the real executor — the shapes the route suite does not stand on
 * (a loop, a dangling link, a file in the middle of the path), and the bound:
 * every read the refusal makes is a child under `timeout`, never an
 * in-process lstat or realpath (a dead hard mount must not pin the daemon).
 */
describe('sharePathLinkRefusal — loops, dangling links and the bound (cr5.sl)', () => {
  let dir: string
  const calls: { command: string, args: string[] }[] = []
  const real = new ProdExecutor()
  const executor: CommandExecutor = {
    ...real,
    exec: async (command, args, opts) => {
      calls.push({ command, args })
      return real.exec(command, args, opts)
    },
  } as CommandExecutor

  before(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'anas-sl-link-')))
    await mkdir(join(dir, 'real', 'sub'), { recursive: true })
    await symlink(join(dir, 'loop'), join(dir, 'loop'))
    await symlink(join(dir, 'gone'), join(dir, 'dangling'))
    await writeFile(join(dir, 'file'), '')
  })

  after(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const notChecked = (typed: string, why: string): string =>
    `The real path of '${typed}' could not be read (${why}), so the share was not created. Check the path on the node with \`namei -l '${typed}'\`, then try again.`

  it('a symlink loop as the final component is refused with the could-not-check sentence (no real path can be named)', async () => {
    const path = join(dir, 'loop')
    const refusal = await sharePathLinkRefusal(executor, path, 'smb-create')
    assert.equal(refusal?.status, 409)
    assert.equal(refusal?.reason, 'path-link-unchecked')
    assert.equal(refusal?.message, notChecked(path, `'${path}' is a symbolic link that does not resolve`))
  })

  it('a path below a symlink loop is refused with the could-not-check sentence, stat\'s own ELOOP line as the reason', async () => {
    const path = join(dir, 'loop', 'x')
    const refusal = await sharePathLinkRefusal(executor, path, 'smb-create')
    assert.equal(refusal?.reason, 'path-link-unchecked')
    assert.equal(refusal?.message, notChecked(path, `stat: cannot statx '${path}': Too many levels of symbolic links`))
  })

  it('a dangling symlink above a missing leaf is refused with the could-not-check sentence', async () => {
    const path = join(dir, 'dangling', 'new')
    const refusal = await sharePathLinkRefusal(executor, path, 'nfs-create')
    assert.equal(refusal?.reason, 'path-link-unchecked')
    assert.equal(refusal?.message, `The real path of '${path}' could not be read ('${join(dir, 'dangling')}' is a symbolic link that does not resolve), so the export was not created. Check the path on the node with \`namei -l '${path}'\`, then try again.`)
  })

  it('a path through a regular file is refused with the could-not-check sentence (stat answers ENOTDIR, not "absent")', async () => {
    const path = join(dir, 'file', 'x')
    const refusal = await sharePathLinkRefusal(executor, path, 'smb-path')
    assert.equal(refusal?.reason, 'path-link-unchecked')
    assert.equal(refusal?.message, `The real path of '${path}' could not be read (stat: cannot statx '${path}': Not a directory), so the share's path was not changed. Check the path on the node with \`namei -l '${path}'\`, then try again.`)
  })

  it('a path through a regular file whose NAME holds stat\'s "No such file or directory" is still refused, never read as absent (review probe)', async () => {
    const named = join(dir, 'No such file or directory')
    await writeFile(named, '')
    const refusal = await sharePathLinkRefusal(executor, join(named, 'x'), 'smb-create')
    assert.equal(refusal?.reason, 'path-link-unchecked')
    assert.match(refusal?.message ?? '', /Not a directory\), so the share was not created\./)
    // And a path that IS absent below a directory so named stays absent.
    await mkdir(join(dir, 'No such file or directory-dir'))
    assert.equal(await sharePathLinkRefusal(executor, join(dir, 'No such file or directory-dir', 'new'), 'smb-create'), null)
  })

  it('a plain path, a doubled slash, a trailing slash, a /./ segment and a missing leaf pass with no link', async () => {
    for (const path of [join(dir, 'real', 'sub'), `${dir}/real//sub`, `${dir}/real/sub/`, `${dir}/real/./sub`, join(dir, 'real', 'new', 'deeper')])
      assert.equal(await sharePathLinkRefusal(executor, path, 'smb-create'), null, path)
  })

  it('every read goes through the executor as a child under timeout', async () => {
    calls.length = 0
    await sharePathLinkRefusal(executor, join(dir, 'dangling', 'new'), 'smb-create')
    assert.ok(calls.length > 0)
    for (const c of calls)
      assert.equal(c.command, '/usr/bin/timeout', JSON.stringify(c))
  })
})
