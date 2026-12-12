import type { MockExecutor } from '../../executor/mock.js'
import type { ExecOptions, ExecResult } from '../../executor/types.js'
import { ProdExecutor } from '../../executor/prod.js'

const TIMEOUT = '/usr/bin/timeout'
const STAT = '/usr/bin/stat'
const REALPATH = '/usr/bin/realpath'

/** GNU stat's failure line for a path it could not read (exit 1), as captured for cr5.sl. */
export function statFailure(path: string, strerror: string): ExecResult {
  return { stdout: '', stderr: `stat: cannot statx '${path}': ${strerror}\n`, exitCode: 1 }
}

/** `timeout` killed the stat: a dead hard mount. */
export const STAT_TIMED_OUT: ExecResult = { stdout: '', stderr: '', exitCode: 124 }

/**
 * cr5.mt: the path walk of the mount and share doors reads through bounded
 * children (`timeout 10 stat -c %F`, `timeout -s KILL 5 realpath -e`,
 * services/path-link-probe), never in-process. This answers those probes on a
 * mock executor, ahead of its fixtures: the dev server's catch-all `timeout`
 * fixture (the capacity health probe) would answer a file type with capacity
 * numbers, and a bare mock answers 127, which the door refuses (503).
 *
 *  - `real`: the probes run for real against the test's own temp tree (its
 *    planted symbolic links included), as the share-door tests do.
 *  - `plain`: every path is an existing directory that is not a link and is its
 *    own real path, read from nothing. For a test that is not about the path.
 *
 * `faults` answers the `stat` of one path with the given result (a dead mount:
 * {@link STAT_TIMED_OUT}, or {@link statFailure}). The returned array lists
 * every path probed, in order, so a test can prove a path was never read.
 */
export function answerLinkProbes(mock: MockExecutor, fs: 'real' | 'plain', faults?: ReadonlyMap<string, ExecResult>): string[] {
  const real = new ProdExecutor()
  const probed: string[] = []
  const orig = mock.exec.bind(mock)
  mock.exec = async (command: string, args: string[], opts?: ExecOptions): Promise<ExecResult> => {
    const stat = command === TIMEOUT && args[1] === STAT && args[2] === '-c' && args[3] === '%F'
    if (!stat && !(command === TIMEOUT && args[3] === REALPATH))
      return orig(command, args, opts)
    const path = args.at(-1)!
    probed.push(path)
    const fault = stat ? faults?.get(path) : undefined
    if (fault)
      return fault
    if (fs === 'real')
      return real.exec(command, args, opts)
    return { stdout: stat ? 'directory\n' : `${path}\n`, stderr: '', exitCode: 0 }
  }
  return probed
}
