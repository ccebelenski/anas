import type { CommandExecutor } from '../executor/types.js'
import type { PathLinkDeps } from './mounts.js'
import { longestExistingAncestorBy } from './mounts.js'
import { boundedRealpathRun } from './source-guard.js'

/**
 * The bounded reads of a path (cr5.mt): the kind probe and the filesystem the
 * path walk reads through, shared by the share doors (services/share-path) and
 * the mount doors (`mountTargetRefusal`). Every read is a child process with a
 * bound, never an in-process lstat or realpath: a share or mount path is often
 * on a network mount, and on a dead hard mount an in-process read never
 * returns and holds a libuv thread for ever.
 *
 * Its own module because of the import graph: the kind probe used to live in
 * backup-restore-files, which reaches ahr-fstab (backup-runner, ahr-topology),
 * and ahr-fstab asks the mount door, so a probe there would close a cycle.
 */

const TIMEOUT = '/usr/bin/timeout'
const STAT = '/usr/bin/stat'
/** Seconds the kind probe may take before the path is "could not tell" (a dead mount). */
const PATH_KIND_PROBE_S = 10
/** GNU `timeout`'s exit when it killed the child (124). */
const TIMEOUT_EXIT = 124

/**
 * GNU stat's own sentence for a missing path, in the C locale the probe forces.
 * Anchored to the END of the line: stat quotes the path before the reason, so
 * a path whose own name holds these words must not read as absent (cr5.sl
 * review: ENOTDIR under a file so named was "absent").
 */
const STAT_ENOENT_RE = /(?:^|: )No such file or directory$/

/** What {@link probePathKind} found: a kind, provably nothing, or no answer. */
export type PathKindProbe = { kind: string } | { absent: true } | { unknown: string }

/**
 * cr3.backup L8: a path's file type with "absent" and "could not tell" apart. A
 * path is ABSENT only when `stat` itself answered with ENOENT (in `LC_ALL=C`,
 * so the sentence is stat's own); a timeout (a dead mount), a killed probe,
 * ESTALE, EIO or any other failure is UNKNOWN — and a caller that would treat
 * absence as "this restore creates it" must not treat unknown that way.
 */
export async function probePathKind(executor: CommandExecutor, path: string): Promise<PathKindProbe> {
  let r
  try {
    r = await executor.exec(TIMEOUT, [String(PATH_KIND_PROBE_S), STAT, '-c', '%F', '--', path], { env: { LC_ALL: 'C' } })
  }
  catch (err) {
    return { unknown: err instanceof Error ? err.message : String(err) }
  }
  if (r.exitCode === 0) {
    const kind = r.stdout.trim()
    return kind ? { kind } : { unknown: 'stat printed no file type' }
  }
  if (r.exitCode === 1 && STAT_ENOENT_RE.test(r.stderr.trimEnd()))
    return { absent: true }
  if (r.exitCode === TIMEOUT_EXIT)
    return { unknown: `stat of '${path}' did not answer within ${PATH_KIND_PROBE_S} s` }
  return { unknown: r.stderr.trim() || `stat exited with code ${r.exitCode}` }
}

/** A bounded read that could not answer: why, in one phrase. */
export interface LinkUnchecked { unchecked: string }

/** `stat -c %F`'s word for a symbolic link (C locale, captured with GNU coreutils stat). */
const STAT_SYMLINK_KIND = 'symbolic link'

/**
 * THE bounded filesystem for `findPathLink` (cr5.sl; the mount doors too since
 * cr5.mt). The lstat is {@link probePathKind} (`timeout 10 stat -c %F`: absent
 * only on stat's own ENOENT, every other failure unknown), the resolve
 * `boundedRealpathRun` (`timeout -s KILL 5 realpath -e`).
 */
export function boundedPathLinkDeps(executor: CommandExecutor): PathLinkDeps<LinkUnchecked> {
  const kindOf = async (path: string): Promise<{ kind: string } | { absent: true } | LinkUnchecked> => {
    const probe = await probePathKind(executor, path)
    return 'unknown' in probe ? { unchecked: probe.unknown } : probe
  }
  return {
    longestExistingAncestor: async path => longestExistingAncestorBy(path, async (p) => {
      const kind = await kindOf(p)
      return 'unchecked' in kind ? kind : 'kind' in kind
    }),
    async pathIsSymlink(path) {
      const kind = await kindOf(path)
      return 'unchecked' in kind ? kind : 'kind' in kind && kind.kind === STAT_SYMLINK_KIND
    },
    async realpath(path) {
      const r = await boundedRealpathRun(executor, path, 'existing')
      if (r.path !== undefined)
        return r.path
      return r.answered ? null : { unchecked: `resolving '${path}' did not answer` }
    },
  }
}
