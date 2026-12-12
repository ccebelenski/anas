import type { Snapshot } from '@anas/shared'
import type { CommandExecutor, ExecResult } from '../executor/types.js'
import { parseSnapshotList, ZFS_DATASET_ABSENT_RE, zfsSnapshotDetailArgs } from '../parsers/zfs-list.js'
import { isTransientRunSnapshot } from './snapshot-naming.js'

/**
 * The snapshot READS replication decides on (cr3), local and remote, each
 * answering one of three things: the dataset's snapshots, "the dataset does
 * not exist", or "could not read". Before, both listings answered `[]` on any
 * failure, so a listing that failed read as "nothing replicated" — every
 * source snapshot "behind" on the task grid (REPLICATION-L6, INVENTED-STATE-M5)
 * and, in a run, a target "diverged — remove the target dataset" (the EPICS
 * bug candidate): an operator told to destroy a replica because a read failed.
 *
 * "Does not exist" is ZFS's own sentence — `cannot open '<ds>': dataset does
 * not exist` — the one fact a non-zero `zfs list` exit can carry that is not a
 * failure (the datasets routes read it the same way, `ZFS_DATASET_ABSENT_RE`). Any
 * other non-zero exit, a thrown spawn, an ssh failure (exit 255) or output the
 * parser refuses is "could not read".
 *
 * ORDER (cr3, from the datasets review): "newer than" in the base search,
 * the newest-common search and the task lag means "taken later", i.e. by
 * `createtxg` — the transaction group the snapshot was taken in, which only
 * grows — never the `creation` TIME a stepped clock or a received snapshot
 * makes disagree with it. `parseSnapshotList` itself orders by `createtxg`
 * (cr3 DATASETS-SCHEDULES-H1; cr3.followup: this paragraph used to say it
 * ordered by creation time), and the local read here re-orders by it again
 * whenever every row carries one.
 */

/** ssh's exit status for its own failures (never the remote command's answer). */
const SSH_OWN_EXIT = 255

/** Every C0 control character and DEL. */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1F\x7F]/g

/** The longest failure line a sentence carries. */
const LINE_MAX = 300

export type SnapshotRead<T>
  = | { ok: true, exists: true, snapshots: T[] }
    | { ok: true, exists: false }
    | { ok: false, error: string }

/**
 * cr5.rg: a snapshot as replication compares it, its name and its ZFS `guid`.
 * ZFS keeps the guid through a send and a receive (the replica's snapshot has
 * its source snapshot's guid) and gives every other snapshot its own, so two
 * snapshots of one name taken on two datasets differ (ground truth
 * `fixtures/zfs/replication-identity/README.md`). `null`: ZFS gave no guid
 * ANAS could read for this snapshot (never equal, never different).
 */
export interface SnapshotIdentity {
  name: string
  guid: string | null
}

/** A local listing's snapshot with its identity (cr5.rg). */
export type ListedSnapshot = Snapshot & { guid: string | null }

/** A guid as ZFS prints it: decimal digits. */
const GUID_RE = /^\d+$/

/** A guid column or value ANAS can compare, else null. */
export function readableGuid(value: unknown): string | null {
  return typeof value === 'string' && GUID_RE.test(value) ? value : null
}

/** The names of an identity list, in its order. */
export function snapshotNames(list: SnapshotIdentity[]): string[] {
  return list.map(s => s.name)
}

/** A listed snapshot's identity. */
export function identityOf(s: ListedSnapshot): SnapshotIdentity {
  return { name: s.snapshotName, guid: s.guid }
}

/** A name both sides list whose guid one side could not give: what it is and where. */
export interface UncheckedIdentity {
  ok: false
  name: string
  side: 'source' | 'target'
}

export type SharedSnapshots
  = | { ok: true, shared: ReadonlySet<string>, foreign: string[] }
    | UncheckedIdentity

/**
 * THE identity rule of replication (cr5.rg), the one place a source snapshot
 * is matched to a target's: the decision of a run (`decideBase`), the base the
 * next incremental starts from (`nextIncrementalBase`) and a task's lag all
 * ask it. A source snapshot and the target's snapshot of the same name are the
 * same snapshot only when their guids are equal (`shared`, the source's
 * names). The same name with another guid is another snapshot (`foreign`, in
 * the source's order): it is never "already replicated" and never a base. A
 * name both sides list whose guid either side could not give answers
 * `ok: false` naming it: a read that could not see never says "the same" and
 * never says "another".
 *
 * Snapshots are paired by name first: ANAS sends, holds and rolls back by
 * name on both sides, so a snapshot renamed on one side (its guid unchanged)
 * is not a snapshot the two sides share for replication.
 */
export function sharedSnapshots(source: SnapshotIdentity[], target: SnapshotIdentity[]): SharedSnapshots {
  const onTarget = new Map(target.map(s => [s.name, s.guid]))
  const shared = new Set<string>()
  const foreign: string[] = []
  for (const s of source) {
    if (!onTarget.has(s.name))
      continue
    const guid = onTarget.get(s.name)!
    if (s.guid === null)
      return { ok: false, name: s.name, side: 'source' }
    if (guid === null)
      return { ok: false, name: s.name, side: 'target' }
    if (s.guid === guid)
      shared.add(s.name)
    else
      foreign.push(s.name)
  }
  return { ok: true, shared, foreign }
}

/** One line of a failed command's stderr for a sentence (control characters stripped, cut). */
function failureLine(r: ExecResult, lastLine: boolean): string {
  const lines = r.stderr.split('\n').map(l => l.replace(CONTROL_RE, ' ').trim()).filter(Boolean)
  const line = lastLine ? lines.at(-1) : lines[0]
  if (line === undefined)
    return `exit ${r.exitCode}`
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}...` : line
}

/**
 * A `zfs list -j` snapshot answer as {@link ListedSnapshot}s: newest first by
 * `createtxg` (taken-later first) when every row carries one, otherwise the
 * parser's order; each with its guid (`properties.guid.value`, a decimal
 * string, captured), null when the row carries none ANAS can read.
 */
export function listedSnapshots(stdout: string): ListedSnapshot[] {
  const snaps = parseSnapshotList(stdout)
  let datasets: Record<string, { createtxg?: unknown, properties?: { guid?: { value?: unknown } } }> = {}
  try {
    const parsed = JSON.parse(stdout) as { datasets?: typeof datasets }
    datasets = parsed.datasets ?? {}
  }
  catch {
    datasets = {}
  }
  const txg = new Map<string, number>()
  for (const [name, row] of Object.entries(datasets)) {
    const n = typeof row?.createtxg === 'string' || typeof row?.createtxg === 'number' ? Number(row.createtxg) : Number.NaN
    if (Number.isFinite(n))
      txg.set(name, n)
  }
  const listed = snaps.map(s => ({ ...s, guid: readableGuid(datasets[s.name]?.properties?.guid?.value) }))
  if (!listed.every(s => txg.has(s.name)))
    return listed
  return listed.sort((a, b) => txg.get(b.name)! - txg.get(a.name)!)
}

/** A LOCAL dataset's snapshots (newest first by createtxg, each with its guid), absent, or unreadable. */
export async function readLocalSnapshots(executor: CommandExecutor, dataset: string): Promise<SnapshotRead<ListedSnapshot>> {
  let r: ExecResult
  try {
    r = await executor.exec('/usr/sbin/zfs', zfsSnapshotDetailArgs(dataset))
  }
  catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  if (r.exitCode !== 0) {
    if (ZFS_DATASET_ABSENT_RE.test(r.stderr))
      return { ok: true, exists: false }
    return { ok: false, error: failureLine(r, false) }
  }
  if (!r.stdout.trim())
    return { ok: true, exists: true, snapshots: [] }
  try {
    // `Snapshot.name` is the full `<ds>@<snap>`, the key `zfs list -j` uses.
    return { ok: true, exists: true, snapshots: listedSnapshots(r.stdout) }
  }
  catch (err) {
    return { ok: false, error: `unreadable snapshot listing: ${err instanceof Error ? err.message : String(err)}` }
  }
}

/** How a remote command is run: the transport's own `sshExec` (the argv is the transport's). */
export type RemoteExec = (cmd: string[]) => Promise<ExecResult>

/**
 * A PEER/REMOTE dataset's snapshots with their guids (the target's own order
 * matters: the base rule asks for its newest), absent, or unreadable, NEWEST
 * first. Two commands: `zfs list -H -o name -- <ds>` (does it exist), then
 * `zfs list -H -t snapshot -o name,creation,guid -s createtxg -- <ds>` (review
 * of cr3: `-s createtxg` added, the order ZFS took them in, never the clock;
 * cr5.rg: `guid` added, the third tab-separated column, decimal, captured as
 * `fixtures/zfs/replication-identity/remote-tgt-snaps-guid.txt`). A ZFS that
 * does not know `guid` fails the whole listing (exit 2, `bad property list`),
 * which is "could not read". ssh's own failure (exit 255) is never "absent".
 */
export async function readRemoteSnapshots(sshExec: RemoteExec, dataset: string, opts: { afterReceive?: boolean } = {}): Promise<SnapshotRead<SnapshotIdentity>> {
  // `afterReceive`: the re-read after a receive into the dataset, which has
  // only ever been the snapshot listing — the existence question was answered
  // by the receive itself.
  if (opts.afterReceive !== true) {
    let exists: ExecResult
    try {
      exists = await sshExec(['zfs', 'list', '-H', '-o', 'name', '--', dataset])
    }
    catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    if (exists.exitCode !== 0) {
      if (exists.exitCode !== SSH_OWN_EXIT && ZFS_DATASET_ABSENT_RE.test(exists.stderr))
        return { ok: true, exists: false }
      return { ok: false, error: failureLine(exists, exists.exitCode === SSH_OWN_EXIT) }
    }
  }
  let r: ExecResult
  try {
    r = await sshExec(['zfs', 'list', '-H', '-t', 'snapshot', '-o', 'name,creation,guid', '-s', 'createtxg', '--', dataset])
  }
  catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  if (r.exitCode !== 0)
    return { ok: false, error: failureLine(r, r.exitCode === SSH_OWN_EXIT) }
  // A line is a snapshot row only when it names THIS dataset
  // (`<dataset>@<name>`). Other lines (a login banner on stdout) are
  // skipped, but an answer that HAS lines and not one row of this dataset is
  // not "no snapshots" (review of cr3: it read as "diverged — remove the
  // target dataset"): it is a listing this reader could not read.
  // cr5.rg: a row's guid column that is not a guid is kept as null (could
  // not check), never dropped and never compared.
  const prefix = `${dataset}@`
  const snaps: SnapshotIdentity[] = []
  let contentLines = 0
  let firstOther = ''
  for (const line of r.stdout.split('\n')) {
    if (!line.trim())
      continue
    contentLines++
    const fields = line.split('\t')
    const full = fields[0]
    if (full.startsWith(prefix) && full.length > prefix.length)
      snaps.push({ name: full.slice(prefix.length), guid: fields.length === 3 ? readableGuid(fields[2]) : null })
    else if (!firstOther)
      firstOther = line.replace(CONTROL_RE, ' ').trim()
  }
  if (contentLines > 0 && snaps.length === 0) {
    const shown = firstOther.length > LINE_MAX ? `${firstOther.slice(0, LINE_MAX)}...` : firstOther
    return { ok: false, error: `unreadable snapshot listing (no row of '${dataset}'): '${shown}'` }
  }
  // `-s createtxg` lists oldest first; every reader of this list wants the
  // order ZFS took the snapshots in, NEWEST first (review of cr3: the base
  // rule asks for the target's newest snapshot).
  snaps.reverse()
  return { ok: true, exists: true, snapshots: snaps }
}

/**
 * The snapshot a run sends when none is named: the source's newest that is
 * not a backup or cloud run's transient (`anas-backup-*`, `anas-cloud-*`).
 * Before (the EPICS bug candidate at `routes/replication.ts` ~:432) it was the
 * newest of all — a transient taken by a backup run in flight was sent, then
 * held on both sides under the chain's tag, so the backup run's own cleanup
 * could not destroy it. The recursive run's S has always been filtered (R4).
 */
export function newestReplicable(snaps: Snapshot[]): Snapshot | undefined {
  return snaps.find(s => !isTransientRunSnapshot(s.snapshotName))
}
