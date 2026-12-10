import type { DashboardWarning, Job, TaskCadence, UnreadableUnitRow } from '@anas/shared'
import type { ZodType } from 'zod'
import type { CommandExecutor } from '../executor/types.js'
import type { JobQueue } from '../jobs/queue.js'
import type { Refusal } from '../safety/guard.js'
import type { CadenceGateDecision, TaskTrigger } from './backup-cadence.js'
import type { UnitFileRead } from './systemd-unit-store.js'
import type { TaskHelperResult, UnitRunResult } from './unit-run-status.js'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { BACKUP_SKIP_EXIT_CODE, BACKUP_SKIPPED_OFF_WEEK, cadenceToOnCalendar, TASK_CANCELLED_EXIT_CODE } from '@anas/shared'
import { z } from 'zod'
import { JobCancelledError } from '../jobs/queue.js'
import { decideCadenceRun, isTaskOverdue, overdueWindowMs } from './backup-cadence.js'
import { errorWord } from './error-word.js'
import { deriveRunResult as deriveSystemdRunResult, parseSystemdTimestamp } from './systemd-status.js'
import {
  execSystemctl,
  parseMarkedJson,
  readDirNames,
  readUnitFile,
  readUnitFileOutcome,
  readUnitFilePrior,
  removeUnitFile,
  removeUnitFileOutcome,
  runSystemctl,
  runSystemctlBestEffort,
  startUnitNoBlock,
  systemdTimersStampDir,
  unitFileMtimeMs,
  unlinkQuiet,
  writeUnitFileAtomic,
} from './systemd-unit-store.js'
import {
  deriveUnitRunStatus,
  isRunActive,
  lastSuccessFromJournal,
  messageFromJournalLine,
  parseHelperResult,
  readOnce,
  readUnitFileBirth,
  readUnitJournal,
  showUnitActiveStateValue,
  showUnitProps,
  showUnitPropsStrict,
  TRIGGER_SLACK_MS,
} from './unit-run-status.js'

/**
 * The scheduled-TASK generics — everything a units-are-the-store task kind does
 * that is generic in all but its unit prefix (rclone.2 slice 1).
 *
 * `backup-units.ts` grew these first (Epic 16); cloud sync (`cloud-units.ts`)
 * needs the identical status derivation, journald reads, cadence gate, Run-Now
 * supervision and dashboard warnings. Copies diverge into bugs (single source of
 * truth), and DESIGN "Cloud sync — rclone" says it plainly: *"Extraction, not a
 * copy"*. So the generic half lives HERE and each store passes its
 * {@link TaskUnitKind} descriptor; the per-store half — unit RENDERING, the
 * canonical-JSON parse (each store has its own zod schema) and what a write
 * means — stays in the store, because those genuinely differ.
 *
 * **Shape: the generics take a descriptor, the store binds it once.** Every
 * entry point here takes `kind` explicitly (the pure ones — {@link classifyTrigger},
 * {@link runFailed}, {@link validateSchedule}, {@link effectiveSchedule} — take
 * none at all; the journal/systemd primitives are unit-run-status.ts's), so a
 * stack trace names the real function and the generics stay callable by the
 * stores that are not this one yet. A kind's module builds {@link taskStore}
 * once with its descriptor, schema and unit directory, and every consumer of
 * the kind asks that object (own.13).
 *
 * This module is the systemd/journald half only: no store semantics, no
 * rendering, and (as everywhere in the unit stores) every derivation fails OPEN
 * so one unreadable source never blanks a view.
 */

/** Just the `enabled` of a stored task's marked JSON (cr3 review: the rollback's prior enablement). */
const PRIOR_ENABLED_SCHEMA = z.object({ enabled: z.boolean().default(true) })
/** Just the `createdAt` of a stored task's marked JSON (own.13 0b: the store's own field, not the task's). */
const TASK_CREATED_AT_SCHEMA = z.object({ createdAt: z.string() })
const SYSTEMD_ANALYZE = '/usr/bin/systemd-analyze'
/** Trailing `=` of a marker token — trimmed for the skip warning's prose. */
const MARKER_EQUALS_RE = /=$/
/** A failure-ish message line. */
const FAILED_MSG_RE = /failed/i
/** Supervision poll cadence. */
const SUPERVISE_POLL_MS = 2000
/** Generous ceiling — a real run can run long; mirrors the UI's 600s budget. */
const SUPERVISE_TIMEOUT_MS = 600000

/** Default systemd unit directory; overridable (env/dep) for tests. */
export const DEFAULT_SYSTEMD_DIR = process.env.ANAS_SYSTEMD_DIR ?? '/etc/systemd/system'

/**
 * What distinguishes one task kind from another. Everything else in this module
 * is identical between them — which is the whole point of the descriptor.
 *
 * ⚠ PREFIXES MUST BE DISJOINT. The store reads itself by listing
 * `<prefix>*.service` (see {@link listTaskUnits}), so a prefix that is a
 * prefix of another kind's would make one store adopt the other's units — and
 * then rewrite them through its own schema. `anas-backup-` and `anas-cloud-`
 * are disjoint; any kind added later must be checked against every existing
 * one, not just the newest.
 */
export interface TaskUnitKind {
  /** Unit-name prefix, e.g. `anas-backup-` / `anas-cloud-`. MUST be disjoint from every other kind's. */
  prefix: string
  /** The service-file line carrying the canonical task JSON, e.g. `X-ANAS-Task=`. */
  marker: string
  /** The compiled runner the timer executes (used by the store's renderer). */
  runnerScript: string
  /** Dashboard warning category for this kind's failures/overdue. */
  warningCategory: DashboardWarning['category']
  /** Lowercase noun for prose: `<label> task 'x' is already running`. */
  label: string
  /** Sentence-case noun for a warning: `<title> task 'x' last run failed`. */
  title: string
  /** The UI view a warning points at: `check the <view> view`. */
  view: string
  /** The journald prefix this store's own warnings carry, e.g. `[backup]`. */
  logTag: string
  /**
   * Extra journal lines that are a REAL cause, preferred over systemd's generic
   * trailer the way a runner's own `Error:` line is (backup: the runner's
   * owner-coupling message). Optional — most kinds need none.
   */
  causeHints?: readonly RegExp[]
  /**
   * How this kind's sentence for a unit it could not use reads (own.13 1b).
   * Absent = the generic wording every named-task kind has always used. The
   * snapshot store names its own reasons (`its X-ANAS-Schedule JSON ...`) and
   * needs the file's content to tell "no marker" from "JSON invalid" — the
   * content is the one already read, never a second read of the file.
   */
  reasonFor?: (facts: TaskUnitUnreadableFacts) => string
  /**
   * The noun a delete refusal uses for the object to delete again (own.13 2a):
   * `delete the <objectLabel> again`. Absent = `task` (backup, cloud,
   * replication); the snapshot store says `schedule`. Never derived from a
   * kind's name — the descriptor states it. A kind that has one also names its
   * objects by `label` alone in the unreadable-unit fact (own.13 2b, so the
   * schedule reads `snapshot schedule 'x'`, not `snapshot schedule task 'x'`).
   */
  objectLabel?: string
}

export function serviceUnitName(kind: TaskUnitKind, name: string): string {
  return `${kind.prefix}${name}.service`
}
export function timerUnitName(kind: TaskUnitKind, name: string): string {
  return `${kind.prefix}${name}.timer`
}

// --- Store plumbing that is byte-identical modulo the prefix -----------------
//
// Unit RENDERING stays per store — a `.service` body carries the store's own
// description, its own `ExecStart` and (backup) its own `LimitNOFILE=`, and
// there is nothing generic left once those are removed. Everything else here
// was byte-identical between the two stores modulo the prefix, the zod schema
// and the log tag (rclone.2 slice 2, on the slice-1 review's suggestion): the
// schema arrives as a PARAMETER (a descriptor field cannot carry a generic
// type), the tag as `kind.logTag`, and the write takes the two rendered texts.

/** The verbatim `.service` + `.timer` unit text for a task ('' when absent). */
export async function readUnitTexts(
  kind: TaskUnitKind,
  dir: string,
  name: string,
): Promise<{ unit: string, timer: string }> {
  const [unit, timer] = await Promise.all([
    readUnitFile(dir, serviceUnitName(kind, name)),
    readUnitFile(dir, timerUnitName(kind, name)),
  ])
  return { unit: unit ?? '', timer: timer ?? '' }
}

/**
 * Parse a store's canonical task JSON out of a `.service` unit body via its
 * `X-ANAS-Task=` line, zod-validated against the store's OWN schema. Null when
 * the marker is absent or the JSON does not validate — a unit we did not write
 * (or cannot read back) is never adopted.
 */
export function parseTaskUnit<T>(kind: TaskUnitKind, content: string, schema: ZodType<T>): T | null {
  return parseMarkedJson(content, kind.marker, schema)
}

/**
 * One task kind's WHOLE list answer (own.13 0b) — the one shape every reader of
 * a task store asks, so the list cannot mean different things at different
 * doors. A directory that could not be listed — gone, a file where it should
 * be, or any other read error — is `unlistable`: a read that could not see
 * never says "there are none" (own.13 2a). A row says whether it was there and
 * unreadable, unparseable, or names a task its own file name contradicts.
 */
export type TaskUnitUnreadableWhy = 'read' | 'parsed' | 'name-mismatch'

/** A unit file of a kind that is THERE but is not a task (cr3, own.13 0b). */
export interface TaskUnitUnreadableRow {
  /** The task name the file name carries (`<prefix><name>.service`). */
  name: string
  /** The unit file's own name, `<prefix><name>.service`. */
  file: string
  /** Why it is not a task: could not be read, has no valid task JSON, or names another task. */
  why: TaskUnitUnreadableWhy
  /** The operator sentence for the row (the kind's `reasonFor`, else the generic wording). */
  reason: string
}

/**
 * What a kind's `reasonFor` is told about a unit it could not use (own.13 1b):
 * the facts the reader already holds, so a kind's sentence never needs a second
 * read of the file.
 */
export interface TaskUnitUnreadableFacts {
  why: TaskUnitUnreadableWhy
  /** The task name the file name carries. */
  name: string
  /** The unit file's own name. */
  file: string
  /** The file's text when it was read; null when the read itself failed. */
  content: string | null
  /** The read error, for `why: 'read'`. */
  error?: unknown
  /** The key the parsed record names, for `why: 'name-mismatch'`. */
  storedKey?: string
}

/** One kind's list answer: the tasks it holds and what it could not use. */
export type TaskUnitList<T>
  = | { code: 'ok', items: T[], unreadable: TaskUnitUnreadableRow[] }
    | { code: 'unlistable', reason: string }

/**
 * The list reply's rows for the units the store could not use (own.13 change
 * 5): the shared {@link UnreadableUnitRow} shape, so the four list doors
 * (backup, cloud sync, replication, snapshot schedules) name what they could
 * not read the same way. The store's own row carries more than a reply needs
 * (the file name, the why code); only the name and the sentence travel.
 */
export function unreadableUnitRows(rows: TaskUnitUnreadableRow[]): UnreadableUnitRow[] {
  return rows.map(u => ({ name: u.name, reason: u.reason }))
}

/**
 * The fail-closed reading of one list answer (own.13 1a): true when the
 * directory was read AND every unit it holds is a task this store can use. A
 * door whose decision depends on what the OTHER units are — a remote delete,
 * a hold release, the daily check's exit code — asks this rather than reading
 * "unreadable" as "no other task". A directory that could not be listed is
 * never complete (own.13 2a): it holds who knows what.
 */
export function listIsComplete(list: TaskUnitList<unknown>): boolean {
  return list.code === 'ok' && list.unreadable.length === 0
}

/**
 * Every task of this kind, with what could not be read said by name (cr3
 * INVENTED-STATE-H1, own.13 0b's ONE list answer). A unit file that exists and
 * cannot be read (EACCES, EIO), whose marked JSON does not parse, or whose
 * marked JSON names a task its own file name contradicts (the snapshot store's
 * rule, own.13 behaviour change 6) is LISTED as an unreadable row — the
 * operator can see it and delete it (cr.41b's delete reads the unit as stored)
 * — never left out as if the task did not exist. A unit DIRECTORY that cannot
 * be listed — including one that does not exist — is `unlistable` (own.13 2a:
 * a read that could not see never says "there are none").
 */
export async function listTaskUnits<T extends object>(
  kind: TaskUnitKind,
  dir: string,
  parse: (content: string) => T | null,
  keyOf: (task: T) => string,
): Promise<TaskUnitList<T>> {
  const listing = await readDirNames(dir)
  if (listing.code === 'unreadable') {
    // own.13 2a: a directory that does not exist is not an empty store. A
    // read that could not see must never say "there are none" — the prune's
    // legacy convergence reads a complete-and-empty list as "no other
    // schedule" and would destroy the pre-stamp snapshots it is meant to keep.
    const why = (listing.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'the directory does not exist' : errorWord(listing.error)
    return { code: 'unlistable', reason: `the ${kind.title.toLowerCase()} task units in ${dir} could not be listed (${why})` }
  }
  const files = listing.names.filter(f => f.startsWith(kind.prefix) && f.endsWith('.service'))
  const items: T[] = []
  const unreadable: TaskUnitUnreadableRow[] = []
  for (const file of files.sort()) {
    const name = file.slice(kind.prefix.length, -'.service'.length)
    const read = await readUnitFileOutcome(join(dir, file))
    if (read.state === 'error') {
      unreadable.push({ name, file, why: 'read', reason: unreadableReason(kind, { why: 'read', name, file, content: null, error: read.error }) })
      continue
    }
    const content = read.text
    const task = parse(content)
    if (!task) {
      unreadable.push({ name, file, why: 'parsed', reason: unreadableReason(kind, { why: 'parsed', name, file, content }) })
      continue
    }
    // own.13 behaviour change 6 (the snapshot store's rule, applied to every
    // kind): a unit whose stored key contradicts its file name belongs to
    // neither — adopting it would let a delete-by-name and the list disagree
    // about which task the file is.
    const storedKey = keyOf(task)
    if (storedKey !== name) {
      unreadable.push({ name, file, why: 'name-mismatch', reason: unreadableReason(kind, { why: 'name-mismatch', name, file, content, storedKey }) })
      continue
    }
    items.push(task)
  }
  return { code: 'ok', items, unreadable }
}

/**
 * The operator sentence for an unreadable unit (own.13 1b): the kind's own
 * `reasonFor` when it has one, else the generic wording every named-task kind
 * has always printed.
 */
function unreadableReason(kind: TaskUnitKind, facts: TaskUnitUnreadableFacts): string {
  if (kind.reasonFor)
    return kind.reasonFor(facts)
  const marker = kind.marker.replace(MARKER_EQUALS_RE, '')
  switch (facts.why) {
    case 'read':
      return `its unit file ${facts.file} could not be read (${errorWord(facts.error)})`
    case 'parsed':
      return `its unit file ${facts.file} carries no valid ${marker} JSON`
    case 'name-mismatch':
      return `its unit file ${facts.file} names the task '${facts.storedKey}', not '${facts.name}'`
  }
}

/** The fail-open warning a skipped row prints — the parsed case keeps its old wording exactly. */
function skippedUnitWarning(kind: TaskUnitKind, row: TaskUnitUnreadableRow): string {
  // A kind with its own reasons (own.13 1b) prints them for every row; the
  // generic kinds keep the terse `parsed` wording they have always used.
  return row.why === 'parsed' && !kind.reasonFor
    ? `${kind.logTag} skipping ${row.file}: no valid ${kind.marker.replace(MARKER_EQUALS_RE, '')} JSON`
    : `${kind.logTag} skipping ${row.file}: ${row.reason}`
}

/**
 * One task read by name (cr4 D-20): the task, ABSENT (only when the file is
 * not there — ENOENT/ENOTDIR), or there and unreadable with the file's path
 * and the reason. Missing, unreadable and unparseable are three different
 * facts: a caller that treats the last two as absent overwrites a unit it
 * promised not to, or says "not found" about a file the operator can see.
 */
export type TaskUnitRead<T>
  = | { state: 'task', task: T }
    | { state: 'absent' }
    | { state: 'unreadable', path: string, reason: string }

/**
 * {@link TaskUnitRead} over an ALREADY-READ `.service` file: the one
 * three-valued rule (the absent line, the reason sentences, the name rule) the
 * single read and {@link readTaskEntry} share, so neither is a second
 * derivation of it.
 */
function taskUnitFromRead<T extends object>(
  kind: TaskUnitKind,
  name: string,
  path: string,
  read: UnitFileRead,
  parse: (content: string) => T | null,
  keyOf: (task: T) => string,
): TaskUnitRead<T> {
  if (read.state === 'error') {
    const code = (read.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return { state: 'absent' }
    const reason = kind.reasonFor
      ? unreadableReason(kind, { why: 'read', name, file: serviceUnitName(kind, name), content: null, error: read.error })
      : errorWord(read.error)
    return { state: 'unreadable', path, reason }
  }
  const content = read.text
  const task = parse(content)
  if (!task) {
    const reason = kind.reasonFor
      ? unreadableReason(kind, { why: 'parsed', name, file: serviceUnitName(kind, name), content })
      : `no valid ${kind.marker.replace(MARKER_EQUALS_RE, '')} JSON`
    return { state: 'unreadable', path, reason }
  }
  // own.13 behaviour change 6: the same name rule as the list — a unit whose
  // stored key contradicts its file name is not this task.
  const storedKey = keyOf(task)
  if (storedKey !== name) {
    const reason = unreadableReason(kind, { why: 'name-mismatch', name, file: serviceUnitName(kind, name), content, storedKey })
    return { state: 'unreadable', path, reason }
  }
  return { state: 'task', task }
}

/** One task by name, three-valued: the task, absent, or there and unreadable. */
async function readTaskUnit<T extends object>(
  kind: TaskUnitKind,
  dir: string,
  name: string,
  parse: (content: string) => T | null,
  keyOf: (task: T) => string,
): Promise<TaskUnitRead<T>> {
  const path = join(dir, serviceUnitName(kind, name))
  return taskUnitFromRead(kind, name, path, await readUnitFileOutcome(path), parse, keyOf)
}

/**
 * How a kind names one of its objects in prose: the task kinds are named
 * `<label> task 'x'`; a kind whose own `objectLabel` already names it (the
 * snapshot store's `snapshot schedule 'x'`) does not append `task` (own.13 2b).
 */
function kindObjectNoun(kind: TaskUnitKind): string {
  return kind.objectLabel === undefined ? `${kind.label} task` : kind.label
}

/**
 * The fact every door says about a unit file that is there and could not be
 * read (cr4 D-20): where it is, and why it could not be read.
 */
function unitFileUnreadableFact(
  kind: TaskUnitKind,
  name: string,
  read: { path: string, reason: string },
): string {
  return `A unit file for ${kindObjectNoun(kind)} '${name}' already exists at ${read.path} and could not be read (${read.reason}).`
}

/**
 * The CREATE gate's refusal over that fact: ANAS will not overwrite a unit it
 * could not read, so the 409 says so and names the file to fix or remove.
 */
export function unreadableTaskUnitRefusal(
  kind: TaskUnitKind,
  name: string,
  read: { path: string, reason: string },
): Refusal {
  return {
    status: 409,
    code: 'CONFLICT',
    message: `${unitFileUnreadableFact(kind, name, read)} ANAS will not overwrite it. Fix or remove that file, then try again.`,
  }
}

/** A single-task read's 503 sentence over the same fact. */
export function unreadableTaskUnitMessage(
  kind: TaskUnitKind,
  name: string,
  read: { path: string, reason: string },
): string {
  return `${unitFileUnreadableFact(kind, name, read)} Fix or remove that file, then try again.`
}

/**
 * A single-task read that found a unit file it could not read (cr4 D-20). The
 * server's error handler answers it 503 UNAVAILABLE with this sentence, so a
 * door that reads one task never answers the 404 "not found" a failed read
 * would fake. A job that reads it fails with the same sentence.
 */
export class TaskUnitUnreadableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TaskUnitUnreadableError'
  }
}

/**
 * A single-unit read that must have the task or nothing: the task, null when
 * ABSENT, and a THROWN {@link TaskUnitUnreadableError} with the door's own
 * sentence when the unit is there and unreadable. Takes the read's answer and
 * the sentence builder, never the store or the file the answer names, so every
 * door that formerly asked one throwing read keeps the same answer and the same
 * error.
 */
export function taskOrThrow<T>(
  read: TaskUnitRead<T>,
  unreadableMessage: (read: { path: string, reason: string }) => string,
): T | null {
  if (read.state === 'unreadable')
    throw new TaskUnitUnreadableError(unreadableMessage(read))
  return read.state === 'task' ? read.task : null
}

/**
 * When a task's unit came into being, in epoch ms — the marked JSON's
 * `createdAt` (the STORE's own field, own.13 0b) when the unit carries one,
 * else the file's birth time (a unit written before the field existed, so its
 * visible history does not change at its first save). `absent` only when there
 * is no unit file. This is the ONE answer the write and the journal bound both
 * ask: the store writes a unit by atomic rename, so the FILE's birth moves on
 * every edit and cannot bound the task's own history by itself.
 */
export type TaskUnitCreatedAt = { state: 'created', ms: number } | { state: 'absent' }

export async function taskUnitCreatedAtMs(kind: TaskUnitKind, dir: string, name: string): Promise<TaskUnitCreatedAt> {
  const content = await readUnitFile(dir, serviceUnitName(kind, name))
  if (content !== null) {
    const marked = parseMarkedJson(content, kind.marker, TASK_CREATED_AT_SCHEMA)
    const ms = marked === null ? Number.NaN : Date.parse(marked.createdAt)
    // own.13 1a: a createdAt LATER than now is not believed. Believed, it
    // would bound every journal read past the task's own history (a hand edit,
    // a clock that moved back, a unit copied from another node) and hide the
    // runs the operator needs to see. It falls back to the file's birth
    // exactly as a missing or unparseable field does.
    if (!Number.isNaN(ms) && ms <= Date.now())
      return { state: 'created', ms }
  }
  const birth = await readUnitFileBirth(serviceUnitName(kind, name), dir)
  return birth === null ? { state: 'absent' } : { state: 'created', ms: birth }
}

/**
 * Write (or rewrite) a task's service+timer from the texts its store RENDERED,
 * reload systemd, then bring the timer to match `enabled`. Throws on any
 * systemctl failure so the mutation surfaces it.
 */
export async function writeTaskUnitFiles(
  kind: TaskUnitKind,
  executor: CommandExecutor,
  dir: string,
  task: { name: string, enabled: boolean },
  units: { service: string, timer: string },
  /** Test seam (cr3 review): the atomic writer. Absent = {@link writeUnitFileAtomic}. */
  seams: { write?: (path: string, data: string) => Promise<void> } = {},
): Promise<void> {
  const write = seams.write ?? writeUnitFileAtomic
  // The kind's object noun for the rollback sentence (own.13 fold): the task
  // kinds read "the task's previous units"; a snapshot schedule reads "the
  // schedule's". `objectLabel` is the store's word when it has one.
  const object = kind.objectLabel ?? 'task'
  const servicePath = join(dir, serviceUnitName(kind, task.name))
  const timerPath = join(dir, timerUnitName(kind, task.name))
  const timer = timerUnitName(kind, task.name)
  // cr3.backup L10: what was there BEFORE is read first — the two unit texts
  // (null = no file) and whether the timer was ENABLED — so a failure after
  // any act puts back exactly what this write changed. The units ARE the task
  // store: a failed `daemon-reload` or enable/disable used to fail the job
  // while the new task stayed stored, read back as saved.
  const [priorService, priorTimer] = await Promise.all([readUnitFilePrior(servicePath), readUnitFilePrior(timerPath)])
  // The prior ENABLEMENT is the stored task's own `enabled` (the unit's marked
  // JSON) — the store's word, read with no extra systemd call; null when there
  // was no prior unit or it does not parse (then the rollback leaves the
  // enablement alone rather than guess).
  const priorEnabled = priorService === null ? null : priorTaskEnabled(kind, priorService)
  let enablementTouched = false
  try {
    // Atomic (temp + rename): a crash or a full disk never leaves a truncated
    // unit. cr3 review (4): BOTH writes are inside the rollback — a failed
    // timer write must not leave the new service beside the old timer.
    await write(servicePath, units.service)
    await write(timerPath, units.timer)
    await runSystemctl(executor, ['daemon-reload'])
    enablementTouched = true
    if (task.enabled)
      await runSystemctl(executor, ['enable', '--now', timer])
    else
      await runSystemctl(executor, ['disable', '--now', timer])
  }
  catch (err) {
    // cr3 review (4): `enable --now` can ENABLE and then fail to START; the
    // enablement is systemd state this write changed, so it goes back too —
    // to what it was (a create had none: disabled) — FIRST, while the unit
    // file it names is still there.
    const enablementBack = enablementTouched
      ? await restoreEnablement(executor, timer, priorTimer === null ? false : priorEnabled, task.enabled)
      : true
    const restored = await restorePrior([[servicePath, priorService], [timerPath, priorTimer]], write)
    await runSystemctlBestEffort(executor, ['daemon-reload'])
    if (restored && enablementBack && err instanceof Error) {
      err.message = `${err.message} - the ${object}'s previous units were put back, so nothing was changed`
    }
    else if (err instanceof Error) {
      err.message = `${err.message} - and the previous state could not all be put back; the ${object}'s unit files `
        + `in ${dir} or its timer's enablement may hold the new configuration`
    }
    throw err
  }
}

/** The stored task's `enabled` in a unit's marked JSON, or null when it does not say. */
function priorTaskEnabled(kind: TaskUnitKind, serviceText: string): boolean | null {
  const parsed = parseMarkedJson(serviceText, kind.marker, PRIOR_ENABLED_SCHEMA)
  return parsed === null ? null : parsed.enabled
}

/** Put the timer's enablement back when this write may have changed it. True when nothing is left changed. */
async function restoreEnablement(executor: CommandExecutor, timer: string, prior: boolean | null, attempted: boolean): Promise<boolean> {
  // cr3 review2 (8): a prior enablement ANAS could not read (an unparseable
  // prior unit) is never claimed unchanged — the enable/disable that ran may
  // have changed it, and nothing here knows what to put back.
  if (prior === null)
    return false
  if (prior === attempted)
    return true
  try {
    await runSystemctl(executor, prior ? ['enable', '--now', timer] : ['disable', '--now', timer])
    return true
  }
  catch {
    return false
  }
}

/** Put each file back as it was (rewrite it, or remove the one this write created). True when all went back. */
async function restorePrior(files: [string, string | null][], write: (path: string, data: string) => Promise<void>): Promise<boolean> {
  let ok = true
  for (const [path, prior] of files) {
    try {
      if (prior === null)
        await removeUnitFile(path)
      else
        await write(path, prior)
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
        ok = false
    }
  }
  return ok
}

/**
 * Where systemd records a Persistent timer's last fire for ONE task: the
 * timers stamp dir (shared {@link systemdTimersStampDir}) + `stamp-<timer>` —
 * e.g. `/var/lib/systemd/timers/stamp-anas-backup-<name>.timer`. A stamp a
 * removed task left behind makes the task's re-creation fire at once (the
 * stamp reads as a missed run — SCHEDULES-GT-17), so removal deletes it.
 */
export function taskStampPath(kind: TaskUnitKind, name: string): string {
  return `${systemdTimersStampDir()}/stamp-${timerUnitName(kind, name)}`
}

/**
 * Remove a task: stop+disable the timer, delete both unit files AND the
 * timer's Persistent stamp, reset the units' failed state, reload systemd.
 * Deliberately touches NOTHING the task WROTE — snapshots already on a PBS
 * server, files already at a cloud remote, are left exactly as they are
 * (deleting a schedule is not deleting a backup).
 *
 * ANAS never reports removed what is still there (own.13 fold): each unit
 * file's unlink answers removed / already absent / could not be removed, and a
 * failure fails the job with the path and the reason — a directory a hand put
 * at the path, a read-only directory. The timer is stopped and the
 * reset-failed/daemon-reload bookkeeping still runs first, so the job leaves
 * the units stopped and names exactly what it could not delete.
 *
 * The stamp and the failed state are systemd's OWN bookkeeping about the task,
 * and leaving either behind poisons the task's NEXT life: a leftover stamp
 * makes the re-created timer fire immediately (`Persistent=true` reads the
 * stamp as a missed run — SCHEDULES-GT-17), and a removed oneshot that failed
 * stays in the failed state as a `not-found` ghost. The stamp unlink is the
 * scrub store's pattern (review R10); the `reset-failed` is new here (review
 * R2). It is issued as TWO calls — service first, then timer — each with its
 * exit IGNORED: one combined call is unproven against real systemd (whether a
 * not-loaded first unit short-circuits the rest of the argv), and a reset of
 * nothing must never fail the removal anyway.
 */
export async function removeTaskUnits(
  kind: TaskUnitKind,
  executor: CommandExecutor,
  dir: string,
  name: string,
): Promise<void> {
  const timer = timerUnitName(kind, name)
  const disabled = await execSystemctl(executor, ['disable', '--now', timer])
  // cr3.backup L10: a failed `disable --now` was ignored, and the files were
  // removed under a timer that might still be armed. It may fail harmlessly
  // (a unit file a hand already removed), so the ANSWER is asked: the timer
  // must read inactive before anything is deleted; an active timer, or a state
  // that cannot be read, refuses with nothing removed.
  if (disabled.exitCode !== 0) {
    const active = await showUnitActiveStateValue(executor, timer)
    if (active === null || active === 'active' || active === 'activating' || active === 'reloading') {
      // own.13 2a step 4: the refusal names ANAS as the actor and gives the way
      // out. A state that could not be READ is its own sentence: it is not
      // evidence the timer stopped, so the operator is told to look.
      const reason = disabled.stderr.trim() || `systemctl disable exited with code ${disabled.exitCode}`
      const noun = kind.objectLabel ?? 'task'
      throw new Error(active
        ? `ANAS could not stop ${timer} (${reason}) and it is still ${active}, so ANAS removed nothing. Run 'systemctl stop ${timer}', then delete the ${noun} again.`
        : `ANAS could not stop ${timer} (${reason}) and could not read whether it is still running, so ANAS removed nothing. Run 'systemctl status ${timer}', stop it if it is running, then delete the ${noun} again.`)
    }
  }
  const servicePath = join(dir, serviceUnitName(kind, name))
  const timerPath = join(dir, timerUnitName(kind, name))
  const [service, timerFile] = await Promise.all([removeUnitFileOutcome(servicePath), removeUnitFileOutcome(timerPath)])
  // The stamp stays best-effort: it is systemd's own bookkeeping, not a unit.
  await unlinkQuiet(taskStampPath(kind, name))
  // Best-effort: not failed / already gone is exactly the goal state.
  await runSystemctlBestEffort(executor, ['reset-failed', serviceUnitName(kind, name)])
  await runSystemctlBestEffort(executor, ['reset-failed', timerUnitName(kind, name)])
  await runSystemctl(executor, ['daemon-reload'])
  const noun = kind.objectLabel ?? 'task'
  const failed: string[] = []
  for (const [path, outcome] of [[servicePath, service], [timerPath, timerFile]] as const) {
    if (outcome.state === 'failed')
      failed.push(`ANAS could not remove ${path} (${removalReason(outcome.error)}). Remove it by hand to finish deleting the ${noun}.`)
  }
  if (failed.length > 0)
    throw new Error(failed.join(' '))
}

/** Why a unit file could not be removed: its errno code, or the message when there is none. */
function removalReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code ?? (error instanceof Error ? error.message : String(error))
}

// --- The guard objects (story cr.41, docs/WAVE3-DESIGN.md §3.3 Unit-store row)
//
// The unit-store verbs (task create/update/delete, schedule create/update/
// delete) share one object shape: the parsed task (or schedule) plus the
// `.service` unit text it was stored in. id is the name/id (the unit's own
// namespace identity), revision is the sha256 of the service text — an edit is
// bound to the exact unit the request was computed from (F4: an update can
// resurrect a deleted task; a hand-edited unit refuses STATE_CHANGED). A unit
// that is ABSENT reads null → the guard answers "gone"; a unit that is there
// and cannot be parsed throws the 503 naming it (TaskUnitUnreadableError).

/** sha256 of a unit store's `.service` text — the revision the update verbs bind. */
function serviceUnitRevision(unit: string): string {
  return createHash('sha256').update(unit).digest('hex')
}

/**
 * A unit-store pair read ONCE (own.14 b): the `.service` and `.timer` texts as
 * stored, the revision the update guard binds (sha256 of the service text),
 * and the parsed payload when the service parses and names this unit. One read
 * answers all three former readers' facts:
 *
 * - the texts (`''` for an absent or unreadable file), never a throw — the
 *   delete door reads a unit AS STORED whether or not it parses;
 * - `state: 'present'` iff either file is there (the delete door's existence —
 *   a `.service` on disk is present even when its marked JSON no longer reads);
 * - `unreadable` is the single read's 503 fact (the same {path, reason} that
 *   `get` answers), so an UPDATE door that must refuse bytes it cannot parse
 *   still throws the same error, and a door that only needs the texts ignores it.
 */
export interface TaskUnitEntry<T> {
  /** Either unit file is there (the delete door's existence). */
  state: 'absent' | 'present'
  /** The `.service` text as stored (`''` when the file is absent or unreadable). */
  unit: string
  /** The `.timer` text as stored (`''` when the file is absent or unreadable). */
  timer: string
  /** sha256 of `unit` — the update guard's revision, never recomputed by a caller. */
  revision: string
  /** The parsed payload when `unit` parses AND names this unit; else null. */
  task: T | null
  /** Why a present `.service` is not this task (the 503 fact); null when it parsed or is absent. */
  unreadable: { path: string, reason: string } | null
}

/** The entry a guard's update view holds: parsed, with the revision it binds. */
export type TaskUnitEntryTask<T> = TaskUnitEntry<T> & { task: T }

/**
 * Read a unit's pair ONCE: the service file's outcome carries both the text and
 * the unreadable fact, the timer is the one other read, and
 * {@link taskUnitFromRead} gives the shared three-valued answer.
 */
async function readTaskEntry<T extends object>(
  kind: TaskUnitKind,
  dir: string,
  name: string,
  parse: (content: string) => T | null,
  keyOf: (task: T) => string,
): Promise<TaskUnitEntry<T>> {
  const path = join(dir, serviceUnitName(kind, name))
  const [service, timer] = await Promise.all([
    readUnitFileOutcome(path),
    readUnitFile(dir, timerUnitName(kind, name)),
  ])
  const unit = service.state === 'text' ? service.text : ''
  const timerText = timer ?? ''
  const read = taskUnitFromRead(kind, name, path, service, parse, keyOf)
  return {
    state: unit !== '' || timerText !== '' ? 'present' : 'absent',
    unit,
    timer: timerText,
    revision: serviceUnitRevision(unit),
    task: read.state === 'task' ? read.task : null,
    unreadable: read.state === 'unreadable' ? { path: read.path, reason: read.reason } : null,
  }
}

/**
 * A guard's UPDATE view over an entry: the parsed task with the revision it
 * binds, null when the unit is ABSENT, and a THROWN
 * {@link TaskUnitUnreadableError} when the service is there and cannot be read
 * or parsed (cr4 D-20: an edit cannot be bound to bytes that do not parse).
 * Takes the answer, never the store or the file the answer names.
 */
export function taskEntryOrThrow<T>(
  entry: TaskUnitEntry<T>,
  unreadableMessage: (read: { path: string, reason: string }) => string,
): TaskUnitEntryTask<T> | null {
  if (entry.unreadable)
    throw new TaskUnitUnreadableError(unreadableMessage(entry.unreadable))
  return entry.task ? { ...entry, task: entry.task } : null
}

/** What a Q1 refusal names as "the run": the direct job, or the systemd unit. */
export interface TaskRunInFlight {
  /** The direct run job in this daemon's queue (what Cancel run targets). */
  job?: Job
  /** The unit systemd reports in a still-running state, with its service name. */
  unit?: { service: string, since: string | null }
}

/**
 * Is a task's run in flight RIGHT NOW (cr.41 Q1)? Two sources, both read
 * fresh: the DIRECT run job in this daemon's queue (named — it is what a
 * Cancel run cancels), and the unit systemd reports active (a timer fire — or
 * a run this daemon restarted out from under — executes under the unit).
 *
 * cr.41b: the DELETE gates are this function's only callers, so its systemd
 * read FAILS CLOSED — {@link showUnitPropsStrict} throws when systemd cannot
 * answer, and the gate answers the {@link runStateUnreadableRefusal}: an
 * unreadable run state is not evidence the run is over, and a guard fails
 * loud (never a delete over a fact it could not see). The direct-job lookup
 * is in-process and cannot fail; a found job short-circuits the unit read,
 * because the job is the run and names it better than a unit anyway.
 */
export async function taskRunInFlight(
  jobQueue: JobQueue,
  runOperation: string,
  executor: CommandExecutor,
  kind: TaskUnitKind,
  name: string,
): Promise<TaskRunInFlight> {
  const job = runningDirectJob(jobQueue, runOperation, name)
  if (job)
    return { job }
  const props = await showUnitPropsStrict(executor, serviceUnitName(kind, name), 'ActiveState,InactiveExitTimestamp')
  const active = isRunActive(props)
  return active
    ? { unit: { service: serviceUnitName(kind, name), since: parseSystemdTimestamp(props.InactiveExitTimestamp) } }
    : {}
}

/**
 * The fail-closed refusal when a delete's active-run gate could not READ the
 * run state (cr.41b): a `systemctl show` that cannot answer is not evidence
 * the run is over, so the delete refuses with a sentence saying the state
 * could not be read and nothing was deleted. The status/dashboard readers
 * keep their fail-open reads — only a mutation on the guard fails this way.
 */
export function runStateUnreadableRefusal(what: string): Refusal {
  return {
    status: 409,
    code: 'CONFLICT',
    reason: 'run-state-unreadable',
    message: `Could not read ${what} run state from systemd — refusing to delete; nothing was deleted`,
  }
}

/**
 * The Q1 delete refusal (operator ruling 2026-10-15, EPICS cr.41): deleting a
 * task or schedule whose run is active is refused with 409 until the run ends
 * or the operator cancels it. The sentence names the run — the job id (what a
 * Cancel run targets) or the unit — and says how to cancel it.
 */
export function activeRunDeleteRefusal(what: string, run: TaskRunInFlight): Refusal {
  const named = run.job
    ? `job ${run.job.id}`
    : run.unit
      ? run.unit.service
      : 'unknown'
  return {
    status: 409,
    code: 'CONFLICT',
    message: `${what} is still running (${named}) — wait for it to end, or cancel it with Cancel run; nothing was deleted`,
  }
}

/** The `stamp-` prefix systemd gives every Persistent timer's stamp file. */
const STAMP_FILE_PREFIX = 'stamp-'

/**
 * What the stamp sweep needs from a unit store: just its unit-name prefix.
 * The backup and cloud stores pass their full {@link TaskUnitKind} descriptors
 * (which satisfy this structurally); replication and snapshot schedules pass
 * a prefix constant (replication's descriptor carries the same one).
 */
export interface TaskStampSource {
  /** Unit-name prefix, e.g. `anas-backup-` / `anas-repl-`. MUST be disjoint from every other source's. */
  prefix: string
}

/**
 * This process's start time — the default {@link startedAt}: stamps at or
 * after it are skipped, never swept. `uptime()` is measured from the real
 * process start, so this is exact no matter when the module loads.
 */
const PROCESS_START_MS = Date.now() - process.uptime() * 1000

/**
 * The `.service` file NAMES in a unit dir, as a set — the unit stores' own
 * definition of "this task exists". A not-listed service means the task is
 * gone.
 *
 * Deliberately not the plumbing's fail-open list: that helper answers [] on
 * ANY error, which here would read "every task is gone" and WIDEN the delete
 * (review N2). An unreadable unit dir is not evidence of absence — so only
 * ENOENT (no unit dir at all: nothing exists) is quiet, and any other read
 * error throws to the boot caller, which logs it and starts anyway.
 */
async function listServiceUnitNames(unitDir: string): Promise<Set<string>> {
  const listing = await readDirNames(unitDir)
  if (listing.code === 'unreadable') {
    if ((listing.error as NodeJS.ErrnoException).code === 'ENOENT')
      return new Set()
    throw listing.error
  }
  return new Set(listing.names.filter(f => f.endsWith('.service')))
}

/**
 * Sweep the stamp files of tasks that NO LONGER EXIST (SCHEDULES-GT-18): a
 * removed task used to leave its Persistent stamp behind, and re-creating a
 * task under that name inherited the stale last-trigger and fired at once
 * (SCHEDULES-GT-17). Every store's removal deletes its stamp now — the task
 * stores since 63532c8, the replication and snapshot-schedule stores since
 * this fix — and this sweep, one pass at daemon start, clears the orphans
 * already on a node (GT-18 counted 30-odd, the oldest from July). Runs in the
 * boot path next to the stale-probe sweep, and never in a mutation: at start
 * this process has no removal of its own in flight.
 *
 * Scope is tight, all four ways. (1) Only stamps whose timer name sits under
 * one of `sources`' prefixes are considered — the caller passes the unit
 * stores' own constants (task kinds and the bare prefix constants), never a
 * hard-coded list, so a store added later is swept the day it is passed and a
 * foreign `stamp-*.timer` (systemd ships some, other software may too) is
 * never touched. (2) A stamp FRESHER than the process start is skipped
 * (review R1): the sweep reads the dir listing and unlinks a beat later, and
 * a task created in that window writes its stamp at `enable --now` — deleting
 * it would hand a fresh task the immediate-fire it exists to prevent. (3) A
 * stamp whose task STILL EXISTS is the missed-run heal — `Persistent=true`
 * firing a catch-up run across a reboot is the point — so it is kept. The
 * existence test is the store's own: the task's `.service` unit lists in the
 * unit dir (review R3). A timer-only remnant of a half-removal is therefore
 * swept (its service is gone, the stamp can only fire a service systemd
 * cannot find) and a service-only remnant is kept (its task still runs).
 *
 * Returns the swept file names (the caller logs one line each). A missing
 * stamp dir is quiet (no stamps, nothing to sweep); an unreadable one THROWS —
 * the boot caller logs it and starts anyway, and per N2 an unreadable UNIT dir
 * throws too rather than reading as an empty store. One stubborn file is left
 * for the next boot rather than stopping the sweep.
 */
export async function sweepOrphanTaskStamps(
  sources: readonly TaskStampSource[],
  unitDir: string = DEFAULT_SYSTEMD_DIR,
  stampDir: string = systemdTimersStampDir(),
  startedAt: number = PROCESS_START_MS,
): Promise<string[]> {
  const listing = await readDirNames(stampDir)
  if (listing.code === 'unreadable') {
    if ((listing.error as NodeJS.ErrnoException).code === 'ENOENT')
      return []
    throw listing.error
  }
  const services = await listServiceUnitNames(unitDir)
  const swept: string[] = []
  for (const file of listing.names) {
    if (!file.startsWith(STAMP_FILE_PREFIX) || !file.endsWith('.timer'))
      continue
    const unit = file.slice(STAMP_FILE_PREFIX.length, -'.timer'.length)
    if (!sources.some(source => unit.startsWith(source.prefix)))
      continue
    // Fresh stamp — possibly a create in flight; never ours to delete. A stamp
    // that vanished or cannot be stat'd is not provably an orphan either.
    const mtimeMs = await unitFileMtimeMs(join(stampDir, file))
    if (mtimeMs === null || mtimeMs >= startedAt)
      continue
    if (services.has(`${unit}.service`))
      continue
    // Left for the next boot if a stubborn stamp cannot be removed.
    if (await unlinkQuiet(join(stampDir, file)))
      swept.push(file)
  }
  return swept
}

/**
 * Validate a schedule with `systemd-analyze calendar <expr>` — systemd is the
 * authority on OnCalendar syntax. Returns its stderr on failure so the caller
 * can 400 with it. Kind-independent: an OnCalendar expression is an OnCalendar
 * expression.
 */
export async function validateSchedule(
  executor: CommandExecutor,
  schedule: string,
): Promise<{ ok: true } | { ok: false, error: string }> {
  try {
    const r = await executor.exec(SYSTEMD_ANALYZE, ['calendar', schedule])
    if (r.exitCode === 0)
      return { ok: true }
    return { ok: false, error: r.stderr.trim() || r.stdout.trim() || `invalid OnCalendar expression '${schedule}'` }
  }
  catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** A task's schedule as the unit stores it: a raw expression, or a cadence. */
export interface ScheduledTask {
  /** The raw `OnCalendar=` expression (what a pre-cadence task carries). */
  schedule: string
  /** The structured cadence, when the task has one — then it is authoritative. */
  cadence?: TaskCadence
}

/**
 * The OnCalendar expression a task's timer actually gets. A structured cadence
 * GENERATES it (the cadence is authoritative — a hand-edited unit can never make
 * the timer disagree with the cadence it claims); a raw-schedule task keeps the
 * expression it was given verbatim. Note a BIWEEKLY cadence generates a WEEKLY
 * expression on purpose: systemd fires every week and the parity gate skips the
 * off ones (see backup-cadence.ts).
 */
export function effectiveSchedule(task: ScheduledTask): string {
  return (task.cadence ? cadenceToOnCalendar(task.cadence) : null) ?? task.schedule
}

// --- Status derivation ------------------------------------------------------
//
// The `systemctl show` parsing, systemd's timestamp forms, and the base
// ActiveState/Result → run-result map are the SHARED helpers in
// systemd-status.ts (one implementation across replication / backup / snapshot
// schedules / cloud). This layer adds the one thing those cannot know: a run
// that exited with the runner's deliberate-skip code.

/** A run's outcome: systemd's map plus the runners' deliberate skip and cancel exits. */
export type TaskRunResult = UnitRunResult

/**
 * Map a service's systemd state to a task run result — the shared oneshot map
 * plus the deliberate-skip code every ANAS task runner uses (75, EX_TEMPFAIL).
 * The unit declares that code as `SuccessExitStatus=`, so systemd reports
 * success (correctly — nothing went wrong) and `ExecMainStatus` is what
 * distinguishes "skipped on purpose" from "ran". No journal read, no second
 * state source.
 *
 * `enabled` is passed through to the shared map so a DISABLED task whose run
 * history systemd has garbage-collected reads `disabled` rather than the
 * default-valued `Result=success` (live-proof F9). A disabled unit that DID run
 * recently enough to still be loaded keeps its real result, skip code included.
 */
export function deriveTaskRunResult(
  props: Record<string, string>,
  ctx: { enabled?: boolean } = {},
): TaskRunResult {
  const base = deriveSystemdRunResult(props, ctx)
  if (base === 'success' && props.ExecMainStatus === String(BACKUP_SKIP_EXIT_CODE))
    return 'skipped'
  // rclone.5: the runner exits TASK_CANCELLED_EXIT_CODE when the daemon job it
  // polled ended `cancelled`. The unit does not declare that code a success, so
  // systemd reads the run as failed (ActiveState=failed, Result=exit-code) —
  // but a cancel is what the operator asked for, and the row must never read
  // failed. A unit that DOES declare it (a future unit revision) reads
  // Result=success; both land here.
  if ((base === 'failure' || base === 'success') && isCancelledExit(props))
    return 'cancelled'
  return base
}

/** Did the last run exit with the runners' cancel code? (`ExecMainStatus`, one `systemctl show`). */
export function isCancelledExit(props: Record<string, string>): boolean {
  return props.ExecMainStatus === String(TASK_CANCELLED_EXIT_CODE)
}

/**
 * How long {@link clearCancelledRunFailedState} waits for the unit to go
 * terminal. The runner learns of the cancel by polling its job (10 s cadence,
 * runner-poll.ts) and systemd needs its own moment, so the unit can hold
 * `activating` for one runner poll plus shutdown — 40 s is four polls with
 * slack, and far below anything a real run needs.
 */
const CANCEL_SETTLE_TIMEOUT_MS = 40_000
/** Settle poll cadence — short, because the wait is bounded and cheap (`systemctl show`). */
const CANCEL_SETTLE_POLL_MS = 2000

/** Options for {@link clearCancelledRunFailedState} (tests inject all three). */
export interface CancelledRunSettleOptions {
  /** Poll interval in ms (default 2000). */
  pollIntervalMs?: number
  /** Ceiling in ms before giving up without a reset (default 40000). */
  timeoutMs?: number
  /** Injectable sleep (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>
}

/**
 * After a CANCELLED run, keep the task's unit out of systemd's failed list
 * (0.4.1 known issue, both task kinds).
 *
 * The runner ends a cancelled run with the cancel exit (130,
 * {@link TASK_CANCELLED_EXIT_CODE}), which the unit does not declare a success
 * — so systemd records `Result=exit-code` and the unit sits in
 * `systemctl --failed` until the task's next run, while every ANAS surface
 * already calls the run cancelled (rclone.5). This settles systemd's own
 * bookkeeping at the source: wait (bounded) for the unit to go terminal, and
 * when its exit was the cancel code, `systemctl reset-failed` it. A run that
 * ended any other way — a real failure, or the no-child-to-stop cancel that
 * fails honestly (`JobFailedDespiteCancelError`) — is left alone: its failed
 * state is true.
 *
 * The reset does not disturb the row: `reset-failed` clears the failed flag
 * and resets `Result` to `success` but leaves `ExecMainStatus` at 130, and
 * {@link deriveTaskRunResult} answers `cancelled` from the exit code whatever
 * `Result` says (pinned in task-units.test.ts). One journald line is logged by
 * the CALLER when this returns true.
 *
 * **Detached by contract.** The natural caller is the direct run body's
 * cancelled branch — the one place that knows both the unit name and that the
 * run ended cancelled — and it MUST NOT await this: the unit cannot go
 * terminal until the job's `cancelled` verdict is visible to the runner, and
 * the body returning is what makes it visible. Awaiting here would hold the
 * job `running` for the whole ceiling while the runner waits for the verdict.
 * Best-effort throughout: an unreadable unit or a failed reset returns false
 * and leaves the state systemd has.
 */
export async function clearCancelledRunFailedState(
  kind: TaskUnitKind,
  executor: CommandExecutor,
  name: string,
  opts: CancelledRunSettleOptions = {},
): Promise<boolean> {
  const pollIntervalMs = opts.pollIntervalMs ?? CANCEL_SETTLE_POLL_MS
  const timeoutMs = opts.timeoutMs ?? CANCEL_SETTLE_TIMEOUT_MS
  const sleep = opts.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)))
  const deadline = Date.now() + timeoutMs
  let props: Record<string, string> = {}
  while (Date.now() < deadline) {
    props = await showRunProps(kind, executor, name)
    if (!isRunActive(props))
      break
    await sleep(pollIntervalMs)
  }
  // Never terminal within the budget (still running, or systemd unreadable):
  // no reset — a failed state we cannot see is not ours to clear.
  if (isRunActive(props) || !isCancelledExit(props))
    return false
  // Best-effort: not failed / already gone is exactly the goal state
  // (removeTaskUnits' pattern — a reset of nothing must not throw).
  return runSystemctlBestEffort(executor, ['reset-failed', serviceUnitName(kind, name)])
}

/** The minimum a status derivation needs to know about a task. */
export interface TaskStatusSubject extends ScheduledTask {
  name: string
  enabled: boolean
}

export interface TaskStatus {
  /**
   * cr3 (INVENTED-STATE-H1): `systemctl show` of the service could not be
   * read at all (a running systemd always answers the asked properties, even
   * for a unit it does not know), so the row's result is not a finding, it is
   * a failed read. Absent when the read answered.
   */
  statusUnreadable?: true
  lastRunResult: TaskRunResult
  lastRunAt: string | null
  nextRunAt: string | null
  overdue: boolean
  /**
   * When the task last completed real work (ISO), or null when there is no
   * record. Cheap when the last run itself succeeded; otherwise read from the
   * journal, and only for a cadence whose period makes staleness meaningful.
   */
  lastSuccessAt: string | null
  /**
   * Is the unit's service in a still-running state RIGHT NOW? Free — the same
   * `systemctl show` snapshot {@link deriveTaskStatus} already read (the
   * shared supervision's {@link isRunActive} on it). The status routes use it
   * to decide whether a running direct job's progress text belongs on the
   * payload (rclone.3 human-pass finding 2).
   */
  runActive: boolean
  /**
   * The last run's own one-line account when its result needs one:
   * `cancelled` → "cancelled by <user> at <time>", from the runner's result
   * line in the unit journal (absent when the journal no longer holds it,
   * rclone.5); `unknown` after a reboot with only the timer's stamp left →
   * "ran at <time>; result not retained across the reboot" (taskstatus.1).
   */
  lastRunNote?: string
}

/**
 * Derive one task's LOCAL-ONLY status: the last run, verdict and next run from
 * the shared derivation (unit-run-status.ts — live service props, else the
 * journal's result line, else the timer's stamp), with the task kinds' own
 * result map (skip code, cancel exit) and cadence-aware overdue layered on.
 * Fail-open to unknown/nulls per source.
 *
 * Overdue is CADENCE-AWARE (16.10): the timer-never-caught-up rule still applies
 * to every task, and a task with a structured cadence is additionally overdue
 * once a full period has passed with no successful run — measured against the
 * cadence's own period, so a biweekly off-week skip (a healthy no-op on a weekly
 * timer) never reads as overdue. `now` is injectable so tests need no wall clock.
 */
export async function deriveTaskStatus(
  kind: TaskUnitKind,
  dir: string,
  executor: CommandExecutor,
  task: TaskStatusSubject,
  now: number = Date.now(),
): Promise<TaskStatus> {
  // taskstatus.1: the shared run-status derivation (unit-run-status.ts) —
  // live service props, else the journal's last result line, else the timer's
  // last trigger. The task map (skip code, cancel exit) is this kind's own.
  // ONE journal read per row, shared by the derivation's rungs and the
  // last-success lookup below (whichever needs it first pays for it).
  const readJournal = readOnce(() => readRecentJournal(kind, dir, executor, task.name))
  const { lastRunResult, lastRunAt, lastRunNote, nextRunAt, runActive, statusUnreadable } = await deriveUnitRunStatus(executor, {
    serviceUnit: serviceUnitName(kind, task.name),
    timerUnit: timerUnitName(kind, task.name),
    enabled: task.enabled,
    mapLive: deriveTaskRunResult,
    readJournal,
  })

  // A successful last run IS the last success — systemd already told us when.
  // Only when it wasn't (a skip, a failure, nothing yet) do we need the journal,
  // and only when a cadence period makes the answer matter at all.
  let lastSuccessAt = lastRunResult === 'success' ? lastRunAt : null
  if (lastSuccessAt === null && overdueWindowMs(task.cadence) !== undefined)
    lastSuccessAt = await readLastSuccessAt(kind, dir, executor, task.name, readJournal)

  const overdue = isTaskOverdue({
    enabled: task.enabled,
    cadence: task.cadence,
    nextRunAt,
    lastSuccessAt,
    now,
  })

  return {
    lastRunResult,
    lastRunAt,
    nextRunAt,
    overdue,
    lastSuccessAt,
    runActive,
    ...(lastRunNote ? { lastRunNote } : {}),
    ...(statusUnreadable ? { statusUnreadable: true as const } : {}),
  }
}

/**
 * Recent journald output for a task's service, as a raw text blob (labeled
 * recent-only forensics — it rotates, older history simply ages out). Fail-open
 * to '' so a journald hiccup never breaks the detail view. The UI renders this
 * verbatim.
 *
 * The read starts when the UNIT was created ({@link taskUnitCreatedAtMs}) —
 * not when its file was, which the store's atomic-rename write moves on every
 * edit (own.13 behaviour change 7). A unit that is gone reads unbounded, as
 * before.
 */
export async function readRecentJournal(
  kind: TaskUnitKind,
  dir: string,
  executor: CommandExecutor,
  name: string,
): Promise<string> {
  const created = await taskUnitCreatedAtMs(kind, dir, name)
  return readUnitJournal(
    executor,
    serviceUnitName(kind, name),
    created.state === 'created' ? { from: 'instant', ms: created.ms } : { from: 'none' },
    dir,
  )
}

// --- Cadence gate inputs: last success + who triggered this run (16.10) ------

/**
 * When the task last completed REAL work, from the unit's own journal — the only
 * local record of a success that an off-week skip or a later failure has since
 * overwritten in systemd's last-result. Every ANAS task runner prints its result
 * JSON on completion, so the newest line whose result is `success` is the answer.
 *
 * LOCAL-ONLY by operator ruling: ANAS never asks a remote (a PBS server, a cloud
 * remote) when it last received data. The journal rotates, so null genuinely
 * means "no record" — and every caller treats that as "fail toward running / do
 * not cry overdue", never as evidence of a missed run. Fail-open to null.
 *
 * The line scan is unit-run-status.ts's ONE scanner and status rule
 * ({@link lastSuccessFromJournal}). `readJournal` lets a status derivation that
 * already read (or will read) the unit journal share that one read.
 */
export async function readLastSuccessAt(
  kind: TaskUnitKind,
  dir: string,
  executor: CommandExecutor,
  name: string,
  readJournal: () => Promise<string> = () => readRecentJournal(kind, dir, executor, name),
): Promise<string | null> {
  return lastSuccessFromJournal(await readJournal())
}

/**
 * Which trigger started the run currently executing.
 *
 * The `direct` flag on POST /run does NOT answer this: BOTH a timer fire and a
 * UI Run-Now reach the daemon as `direct:true`, because Run-Now deliberately goes
 * through the task's own unit (16.5 Fix 1) and the unit's ExecStart is the same
 * either way. systemd itself is the authority instead — a timer stamps
 * `LastTriggerUSec` on the TIMER when it elapses, and a `systemctl start` by hand
 * does not. So: this run was scheduled iff the timer's last trigger is not older
 * than this invocation's start.
 *
 * Unknowable (never-fired timer, unreadable props) → 'manual', which leaves the
 * gate open: a redundant run is safe, a missed one is not.
 */
export function classifyTrigger(
  timerProps: Record<string, string>,
  serviceProps: Record<string, string>,
): TaskTrigger {
  const trigger = parseSystemdTimestamp(timerProps.LastTriggerUSec)
  const started = parseSystemdTimestamp(serviceProps.InactiveExitTimestamp)
  if (!trigger || !started)
    return 'manual'
  return Date.parse(trigger) + TRIGGER_SLACK_MS >= Date.parse(started) ? 'scheduled' : 'manual'
}

/** Read the two systemd props {@link classifyTrigger} needs (fail-open to manual). */
export async function deriveTriggerSource(
  kind: TaskUnitKind,
  executor: CommandExecutor,
  name: string,
): Promise<TaskTrigger> {
  const [timerProps, serviceProps] = await Promise.all([
    showUnitProps(executor, timerUnitName(kind, name), 'LastTriggerUSec'),
    showUnitProps(executor, serviceUnitName(kind, name), 'InactiveExitTimestamp'),
  ])
  return classifyTrigger(timerProps, serviceProps)
}

/**
 * Decide whether this fire of a task should actually do its work: the pure
 * cadence decision (backup-cadence.ts — reused verbatim, cadence logic has ONE
 * home) plus the two LOCAL reads it needs: who triggered the run, and when the
 * task last succeeded. The last-success lookup is done only when the decision
 * can still turn on it (an off-week biweekly fire), so an ordinary run costs
 * nothing extra.
 *
 * The kind's `label` rides along as the decision's NOUN, so a cloud sync's skip
 * journals "last successful cloud sync" and a backup's still journals "last
 * successful backup" — one decision, each kind's own words.
 */
export async function gateRun(
  kind: TaskUnitKind,
  dir: string,
  executor: CommandExecutor,
  task: { name: string, cadence?: TaskCadence },
  now: Date = new Date(),
): Promise<CadenceGateDecision> {
  const label = kind.label
  // Nothing but a biweekly cadence is gated, so nothing else pays for the two
  // systemd reads the trigger check costs.
  if (!task.cadence || task.cadence.kind !== 'biweekly')
    return decideCadenceRun({ cadence: task.cadence, trigger: 'scheduled', now, lastSuccessAt: null, label })

  const trigger = await deriveTriggerSource(kind, executor, task.name)
  // Cheap pre-check: on the task's own week (or a manual run) the last-success
  // time cannot change the answer, so it is never read.
  const cheap = decideCadenceRun({ cadence: task.cadence, trigger, now, lastSuccessAt: null, label })
  if (cheap.reason !== 'no-record')
    return cheap
  return decideCadenceRun({
    cadence: task.cadence,
    trigger,
    now,
    lastSuccessAt: await readLastSuccessAt(kind, dir, executor, task.name),
    label,
  })
}

// --- Run-Now supervision (LOCAL-ONLY: systemd + journald) --------------------
//
// A manual Run-Now starts the task's OWN systemd unit (`systemctl start`) and
// supervises it to completion, so the run lands in systemd's last-result and the
// unit journal exactly like a scheduled one — one code path, one history. The
// supervision reads only systemd (`systemctl show`) + journald; it never
// contacts whatever the task talks to (the runner INSIDE the unit is the sole
// contact). The unit's own execution POSTs `/run` with `direct:true`, which runs
// the work in the daemon and NEVER re-enters systemctl — the recursion guard.

export interface SuperviseRunOptions {
  /** Poll interval in ms (default 2000). */
  pollIntervalMs?: number
  /** Ceiling in ms before reporting still-running (default 600000). */
  timeoutMs?: number
  /** Injectable sleep (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>
  /** Injectable clock (tests advance it). */
  now?: () => number
  /** Job-progress callback (never carries a secret). */
  onProgress?: (message: string) => void
}

/** The fields every task runner's result JSON carries. Each kind adds its own. */
/**
 * A supervised run's KIND-INDEPENDENT outcome. The store maps it to its own
 * result shape: `helper` is the runner's result JSON exactly as the journal
 * carried it, so per-kind stats need no second parse and no callback here.
 */
export interface SupervisedRun<H extends TaskHelperResult = TaskHelperResult> {
  /** 'success' | 'skipped' (deliberate no-op) | 'running' (hit the ceiling). */
  status: 'success' | 'skipped' | 'running'
  /** True when the service was ALREADY running when Run-Now fired (no fresh start). */
  alreadyRunning: boolean
  /** Set ONLY on the ceiling: why we stopped watching (the run continues). */
  reason?: string
  /** The runner's own result JSON from the journal (null when there is none). */
  helper: H | null
}

/** The answer {@link readRunActive} gives the Run-Now doors. */
export interface RunActiveState {
  /** The unit's service is in a still-running state. */
  active: boolean
  /**
   * When the current invocation started (ISO), or null when systemd could not
   * say. Meaningful only when {@link RunActiveState.active} — a terminal run's
   * InactiveExitTimestamp is when it ENDED.
   */
  since: string | null
}

/**
 * Is this task's run executing right now, and since when? The one read the
 * Run-Now doors make BEFORE submitting the supervising job (rclone.3
 * human-pass finding 1): an already-running unit gets a 409 that names the run
 * instead of a second supervisor attaching to it. One `systemctl show` of the
 * two props the answer needs, fail-open to not-running — a systemd hiccup must
 * not wedge the button (and a redundant run was safe before this gate; it
 * still is, the supervision keeps its attach behaviour for the timer race).
 */
export async function readRunActive(
  executor: CommandExecutor,
  kind: TaskUnitKind,
  name: string,
): Promise<RunActiveState> {
  const props = await showUnitProps(executor, serviceUnitName(kind, name), 'ActiveState,InactiveExitTimestamp')
  const active = isRunActive(props)
  return { active, since: active ? parseSystemdTimestamp(props.InactiveExitTimestamp) : null }
}

/**
 * The in-flight DIRECT run job for a task — the unit's own execution, whose
 * `updateProgress` carries the tool's live stats text (rclone's "copy: … of …
 * bytes, …, ETA …"). ONE lookup for the status routes (the payload's
 * `runningProgress`) and the Run-Now 409 (which quotes it, so the operator
 * sees what the running run is doing at the door). `undefined` when the queue
 * holds no such job — a supervised Run-Now or a timer fire already ended, the
 * daemon restarted (the queue is in-process state), or the run is being
 * supervised but has not reached the tool.
 *
 * `withParams` on {@link JobQueue.findActive} does the filtering: `direct` is
 * the recursion-guard flag the runner POSTs and a UI Run-Now omits, so it is
 * exactly what separates the job that does the work from the job that watches.
 */
function runningDirectJob(
  jobQueue: JobQueue,
  operation: string,
  name: string,
): Job | undefined {
  return jobQueue.findActive(operation, name, 'task', { direct: true })
}

/**
 * The status payload's two running-run fields from ONE lookup (rclone.5): the
 * direct job's live progress text (rclone.3's `runningProgress`) and its id
 * (`runningJobId` — what the toolbar's Cancel run targets). Empty when no
 * direct job is in flight; each field is present only when it has a value.
 */
export function runningDirectJobFields(
  jobQueue: JobQueue,
  operation: string,
  name: string,
): { runningProgress?: string, runningJobId?: string } {
  const job = runningDirectJob(jobQueue, operation, name)
  if (!job)
    return {}
  const progress = typeof job.progress === 'string' && job.progress.length > 0 ? job.progress : null
  return { ...(progress ? { runningProgress: progress } : {}), runningJobId: job.id }
}

/**
 * The running direct job's progress text, or null (no job, or nothing yet).
 * The non-empty-progress rule lives ONCE, in {@link runningDirectJobFields} —
 * this is its progress-only projection.
 */
export function runningDirectJobProgress(
  jobQueue: JobQueue,
  operation: string,
  name: string,
): string | null {
  return runningDirectJobFields(jobQueue, operation, name).runningProgress ?? null
}

/**
 * The Run-Now refusal for a run already in flight (rclone.3 human-pass finding
 * 1): it names the run and when it started, and says what continues it — the
 * supervising job that a second click would have submitted adds nothing. When
 * the task's own direct run is executing, its live progress rides after an
 * em-dash, so the refusal answers "it IS doing something" at the door.
 */
export function runningRunConflictMessage(
  kind: TaskUnitKind,
  name: string,
  run: RunActiveState,
  progress?: string | null,
): string {
  const since = run.since ? ` since ${run.since}` : ''
  const suffix = progress ? ` — ${progress}` : ''
  return `${kind.title} task '${name}' is already running${since}; `
    + `it continues under systemd — wait for it to finish${suffix}`
}

/**
 * Did a TERMINAL run fail? A oneshot's failure shows as ActiveState=failed, or a
 * non-success Result, or a non-zero ExecMainStatus (NOTES §7 confirms these
 * props). A benign no-op that exits 0 → NOT a failure here (Result=success), and
 * neither is the runner's deliberate-skip code, which the unit declares as
 * `SuccessExitStatus=` — a Run-Now that lands on an in-flight off-week fire must
 * report a skip, not a failure.
 */
export function runFailed(props: Record<string, string>): boolean {
  if (props.ActiveState === 'failed')
    return true
  if (props.Result && props.Result !== 'success')
    return true
  if (props.ExecMainStatus === String(BACKUP_SKIP_EXIT_CODE))
    return false
  if (props.ExecMainStatus && props.ExecMainStatus !== '0')
    return true
  return false
}

/**
 * systemd's OWN lines about one of this kind's services — anything that names
 * `<prefix><task>.service`. systemd writes them in two shapes and BOTH are
 * boilerplate: the trailer it prefixes with the unit
 * (`anas-cloud-x.service: Failed with result 'exit-code'.`) and the sentence it
 * puts the unit INSIDE (`Failed to start anas-cloud-x.service - ANAS cloud sync
 * task x.`). Matching only the first shape let the second one win the failure
 * detail, so a guard refusal — whose own sentence says nothing about "failing"
 * — reached the operator as "Failed to start anas-cloud-x.service", the bare
 * failure DESIGN forbids (live proof rclone.2 slice 3). The unit's own output
 * is always the better answer; systemd is only the supervisor.
 */
const UNIT_LINE_RE_CACHE = new Map<string, RegExp>()
const REGEX_METACHARS = /[.*+?^${}()|[\]\\]/g
function unitLineRegex(prefix: string): RegExp {
  let re = UNIT_LINE_RE_CACHE.get(prefix)
  if (!re) {
    re = new RegExp(`${prefix.replace(REGEX_METACHARS, '\\$&')}\\S*\\.service`)
    UNIT_LINE_RE_CACHE.set(prefix, re)
  }
  return re
}

/**
 * The client-safe failure detail from the unit journal: prefer the command's
 * verbatim `Error:` line (or one of the kind's own cause hints), then a
 * failure-ish line, and finally the last line the UNIT itself printed. systemd's
 * own lines about the unit are skipped at every step — they say a run failed,
 * never why. Carries no RAW secret because the only tool output that reaches a
 * task unit's journal is the runner's own, already masked at its boundary
 * (cr.48b–f: a backend CAN echo the credential it was handed; the runners
 * mask before printing, and secrets never reach an argv) — this reader holds
 * no secret and is not a mask door.
 */
export function failureDetailFromJournal(kind: TaskUnitKind, journal: string): string | null {
  const msgs = journal.split('\n').map(messageFromJournalLine).filter(Boolean)
  const hints = kind.causeHints ?? []
  // Prefer the command's / the runner's own verbatim `Error:` line (the real
  // cause) over systemd's generic "Failed with result …" trailer.
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].startsWith('Error:') || hints.some(re => re.test(msgs[i])))
      return msgs[i]
  }
  // Next, any failure-ish line that is NOT systemd's boilerplate.
  const boilerplate = unitLineRegex(kind.prefix)
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (FAILED_MSG_RE.test(msgs[i]) && !boilerplate.test(msgs[i]))
      return msgs[i]
  }
  // Last resort: the last message line that is neither the result JSON nor
  // systemd's own boilerplate — i.e. the last thing the UNIT itself said. A
  // refusal sentence carries no "failed" anywhere in it, so this is the branch
  // every guard refusal lands in.
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (!msgs[i].startsWith('{') && !boilerplate.test(msgs[i]))
      return msgs[i]
  }
  return null
}

/** `systemctl show` the run props supervision keys on (fail-open to {}). */
function showRunProps(
  kind: TaskUnitKind,
  executor: CommandExecutor,
  name: string,
): Promise<Record<string, string>> {
  return showUnitProps(executor, serviceUnitName(kind, name), 'ActiveState,Result,ExecMainStatus,InvocationID')
}

/**
 * A terminal (stopped) run → its outcome. Reads the unit journal for the detail:
 * THROWS with the journal's error line on failure (so the job fails and the UI
 * shows why); returns success/skipped otherwise, carrying the runner's result
 * JSON for the store to map.
 */
async function classifyTerminalRun<H extends TaskHelperResult>(
  kind: TaskUnitKind,
  dir: string,
  executor: CommandExecutor,
  name: string,
  props: Record<string, string>,
  alreadyRunning: boolean,
): Promise<SupervisedRun<H>> {
  const journal = await readRecentJournal(kind, dir, executor, name)
  // rclone.5: the run this Run-Now was watching was CANCELLED (the runner's
  // cancel exit). The supervising job ends `cancelled` too, carrying the
  // runner's own "cancelled by <user> at <time>" — never a failure.
  if (isCancelledExit(props)) {
    throw new JobCancelledError(
      parseHelperResult(journal)?.reason ?? `${kind.label} task '${name}' was cancelled`,
    )
  }
  if (runFailed(props)) {
    throw new Error(
      failureDetailFromJournal(kind, journal) ?? `${kind.label} task '${name}' failed (see the recent journal)`,
    )
  }
  const helper = parseHelperResult<H>(journal)
  // Both skip flavours report as 'skipped' to the caller — a benign collision and
  // a gated off-week fire (which a Run-Now can only meet by landing on one
  // already in flight). The runner's own `reason` says which.
  const skipped = helper?.status === 'skipped' || helper?.status === BACKUP_SKIPPED_OFF_WEEK
  return { status: skipped ? 'skipped' : 'success', alreadyRunning, helper }
}

/**
 * Run a task NOW through its own systemd unit and supervise to completion. Starts
 * the service with `systemctl start --no-block` (so we own the timeout ceiling,
 * never hanging on a long run) then polls `systemctl show` until the run we care
 * about goes terminal, and reads the unit journal for the result detail.
 *
 * - A DISABLED task runs fine: `systemctl start` acts on the service regardless
 *   of the timer's enabled state (a manual run of a disabled task is legitimate).
 * - ALREADY RUNNING: we do NOT queue a second run — we supervise the in-flight
 *   one and flag `alreadyRunning` so the caller can say so plainly.
 * - CEILING: on timeout we report `status:'running'` truthfully (NOT a failure) —
 *   systemd carries the run on; the operator checks back later.
 * - FAILURE: throws (so the job fails) with the journal's client-safe error line.
 */
export async function superviseTaskRun<H extends TaskHelperResult = TaskHelperResult>(
  kind: TaskUnitKind,
  dir: string,
  executor: CommandExecutor,
  name: string,
  opts: SuperviseRunOptions = {},
): Promise<SupervisedRun<H>> {
  const pollIntervalMs = opts.pollIntervalMs ?? SUPERVISE_POLL_MS
  const timeoutMs = opts.timeoutMs ?? SUPERVISE_TIMEOUT_MS
  const sleep = opts.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)))
  const now = opts.now ?? Date.now
  const progress = opts.onProgress ?? (() => {})
  const service = serviceUnitName(kind, name)

  // Pre-check: capture the current invocation + running state. If it is already
  // running, supervise THAT run rather than starting a second one.
  const pre = await showRunProps(kind, executor, name)
  const baseInvocation = pre.InvocationID ?? ''
  const alreadyRunning = isRunActive(pre)

  if (alreadyRunning) {
    progress(`${kind.label} task '${name}' is already running — waiting for it to finish`)
  }
  else {
    await startUnitNoBlock(executor, service)
    progress(`started ${kind.label} task '${name}'`)
  }

  const deadline = now() + timeoutMs
  let seenActive = alreadyRunning
  while (now() < deadline) {
    await sleep(pollIntervalMs)
    const props = await showRunProps(kind, executor, name)
    const active = isRunActive(props)
    if (active)
      seenActive = true
    // A fresh invocation that came and went (a fast finish we never caught active)
    // is also terminal — so a sub-poll skip is classified correctly. An
    // absent/empty InvocationID never counts as a change (a never-run unit).
    const inv = props.InvocationID ?? ''
    const invocationChanged = inv !== '' && inv !== baseInvocation
    if (!active && (seenActive || invocationChanged))
      return classifyTerminalRun<H>(kind, dir, executor, name, props, alreadyRunning)
  }

  // Ceiling — the run is legitimately still going. Truthful, not a failure.
  // The sentence points at the row: the task status carries the running direct
  // job's live progress now (rclone.3 human-pass finding 2), so "check the
  // task again" names where the run actually shows.
  return {
    status: 'running',
    alreadyRunning,
    reason: `still running after ${Math.round(timeoutMs / 1000)}s — systemd continues it; the task row shows its progress until it ends`,
    helper: null,
  }
}

// --- Dashboard warnings -----------------------------------------------------

/** A minimal task-status shape the dashboard warning builder needs. */
export interface TaskWarningInput {
  name: string
  enabled: boolean
  lastRunResult: TaskRunResult
  overdue: boolean
}

/**
 * Dashboard warnings for failing/overdue tasks, in the kind's own category.
 * Warns ONLY on an ENABLED task whose last run failed OR which is silently
 * overdue — a benign no-op (a 'success' oneshot result) and disabled tasks never
 * warn (the replication policy). One warning per task; the ref is the task name.
 */
export function buildTaskWarnings(kind: TaskUnitKind, inputs: TaskWarningInput[]): DashboardWarning[] {
  const warnings: DashboardWarning[] = []
  for (const s of inputs) {
    if (!s.enabled)
      continue
    if (s.lastRunResult === 'failure') {
      warnings.push({
        level: 'warning',
        category: kind.warningCategory,
        message: `${kind.title} task '${s.name}' last run failed — check the ${kind.view} view`,
        ref: s.name,
      })
    }
    else if (s.overdue) {
      warnings.push({
        level: 'warning',
        category: kind.warningCategory,
        message: `${kind.title} task '${s.name}' is overdue — check the ${kind.view} view`,
        ref: s.name,
      })
    }
  }
  return warnings
}

/**
 * Collect a kind's dashboard warnings from its task store. `list` is the
 * store's ONE list answer ({@link listTaskUnits}); every status read after
 * that is this module's. Mirrors how replication/mount warnings are wired into
 * GET /v1/status.
 *
 * cr3 (INVENTED-STATE-H1): a read that FAILED THROWS, so the dashboard's
 * `readDashboardSection` marks the section unavailable. It used to catch
 * everything and return `[]` — a successful read of "no task needs
 * attention" — and an unreadable unit directory showed as all clear. An
 * `unlistable` directory is that failure; a single unit that is not a task (a
 * hand edit, a name its file contradicts) is not a read failure (the store
 * lists it as unreadable and the section says what it could not see), and a
 * task whose status cannot be derived reads `unknown`, which the derivation
 * already says per row.
 */
export async function collectTaskWarnings(
  kind: TaskUnitKind,
  executor: CommandExecutor,
  dir: string,
  list: TaskUnitList<TaskStatusSubject>,
  /**
   * cr3: the dashboard's partial-read callback (the pools branch's section
   * reader passes it). With it, a section where SOME rows could not be read
   * keeps its readable warnings and says what it could not see. Without it,
   * any unread row fails the whole section (never "all clear").
   */
  incomplete?: (reason: string) => void,
): Promise<DashboardWarning[]> {
  if (list.code === 'unlistable')
    throw new Error(list.reason)
  const tasks = list.items
  const statuses = await Promise.all(tasks.map(async task => ({ task, st: await deriveTaskStatus(kind, dir, executor, task) })))
  // cr3 (INVENTED-STATE-H1): a row whose status could not be read derives
  // `unknown`, which warns about nothing — the section would read all clear.
  const unreadRows = statuses.filter(r => r.st.statusUnreadable).map(r => r.task.name)
  const unseen = [
    ...list.unreadable.map(u => `${kind.title} task '${u.name}': ${u.reason}`),
    ...(unreadRows.length ? [`systemd could not be asked about ${kind.title.toLowerCase()} task${unreadRows.length === 1 ? '' : 's'} ${unreadRows.map(n => `'${n}'`).join(', ')}`] : []),
  ]
  const readable = statuses.filter(r => !r.st.statusUnreadable)
  if (unseen.length && (readable.length === 0 || !incomplete))
    throw new Error(unseen.join('; '))
  if (unseen.length && incomplete)
    incomplete(unseen.join('; '))
  const inputs: TaskWarningInput[] = readable.map(({ task, st }) => ({ name: task.name, enabled: task.enabled, lastRunResult: st.lastRunResult, overdue: st.overdue }))
  return buildTaskWarnings(kind, inputs)
}

// --- The store object (own.13) ---------------------------------------------

/**
 * One task kind's store, bound ONCE: every generic operation above with its
 * `kind`, its parse, its key accessor and its unit directory filled in. A
 * consumer (a route, the dashboard, a reference reader) asks the store and
 * never repeats any of them; the directory reaches the journal bound too, so
 * the unit file that decides where a journal read starts is the one the store
 * reads and writes — never a second module-load copy.
 *
 * `render` is the store's own unit rendering (each kind's `.service` and
 * `.timer`), so `writeTaskUnits` writes what its store renders and nothing
 * else. A kind's module builds this object (`backupTasks(dir)`,
 * `cloudTasks(dir)`, `snapshotSchedules(dir)`) and adds the few members that
 * map its own result vocabulary on top.
 */
export function taskStore<T extends { enabled: boolean }>(
  spec: {
    kind: TaskUnitKind
    /**
     * The store's OWN parse of its marked JSON: the task, or null when the
     * marker is absent or the JSON is not a task this store can read. Most
     * kinds pass {@link parseTaskUnit} over their zod schema; replication
     * passes its LENIENT parse, whose record still carries an `invalid` flag
     * rather than vanishing (own.13 1a).
     */
    parse: (content: string) => T | null
    /**
     * The record's unit KEY (own.13 1b): the instance name its unit files
     * carry. The task kinds key on `task.name`; a snapshot schedule keys on
     * `schedule.id` (its `name` is the display label). Read by the one list
     * answer's name rule, the single read's, and the write's journal bound —
     * nowhere else.
     */
    keyOf: (task: T) => string
    /**
     * The store's unit rendering. `createdAt` is the instant the unit came
     * into being (ISO 8601, UTC) — the STORE's field, written into the marked
     * JSON beside the task's own, so an edit (which renames a fresh file into
     * place) keeps the task's journal history.
     */
    render: (task: T, createdAt: string) => { service: string, timer: string }
    runOperation: string
  },
  dir: string,
) {
  const { kind, parse, keyOf, render, runOperation } = spec
  const serviceName = (name: string) => serviceUnitName(kind, name)
  return {
    // The directory and unit names this store was built on (own.13 4): a
    // caller that must touch the same files the store reads (the daily
    // replication check's unit pair) asks it here instead of carrying a second
    // copy that agrees with the store only by convention.
    units: {
      dir,
      name: serviceName,
      path: (name: string) => join(dir, serviceName(name)),
    },
    list: () => listTaskUnits(kind, dir, parse, keyOf),
    // The one journal note a list door prints for each unit it could not use
    // (own.13 fold): the door reads the store ONCE and hands the rows back here,
    // so the line is written once per request, never twice.
    warnSkippedUnits: (rows: TaskUnitUnreadableRow[]) => {
      for (const row of rows)
        console.warn(skippedUnitWarning(kind, row))
    },
    // The FAIL-OPEN list, for a caller whose answer is only an advisory: an
    // unlistable directory reads as no tasks and every skipped unit is named
    // in the journal. A door that refuses or deletes on this answer asks `list`.
    readAllTasks: async () => {
      const list = await listTaskUnits(kind, dir, parse, keyOf)
      if (list.code === 'unlistable') {
        console.warn(`${kind.logTag} ${list.reason}, so this is read as no tasks`)
        return []
      }
      for (const row of list.unreadable)
        console.warn(skippedUnitWarning(kind, row))
      return list.items
    },
    // The one single-unit read every door asks: the task, absent, or there and
    // unreadable. Never a collapsed null, never a throw.
    get: (name: string) => readTaskUnit(kind, dir, name, parse, keyOf),
    // The pair, read ONCE, for the guard objects and the details: the texts as
    // stored, the revision, the parsed payload, and the unreadable fact.
    entry: (name: string) => readTaskEntry(kind, dir, name, parse, keyOf),
    // `async` so a renderer's refusal (cr.51r) is a REJECTION, exactly as the
    // store's old standalone writer answered it — never a synchronous throw at
    // the call expression.
    put: async (executor: CommandExecutor, task: T) => {
      // own.13 behaviour change 7: a NEW unit starts its history now; an EDIT
      // keeps the instant the unit was created (the marked JSON's `createdAt`,
      // or the current file's birth for a unit written before the field). The
      // atomic rename that writes it gives the FILE a new birth, so without
      // this every edit would hide the task's own runs.
      const key = keyOf(task)
      const created = await taskUnitCreatedAtMs(kind, dir, key)
      const createdAt = new Date(created.state === 'created' ? created.ms : Date.now()).toISOString()
      await writeTaskUnitFiles(kind, executor, dir, { name: key, enabled: task.enabled }, render(task, createdAt))
    },
    remove: (executor: CommandExecutor, name: string) => removeTaskUnits(kind, executor, dir, name),
    // The kind's operator sentences, defined ONCE (they take the kind inside
    // this module) and grouped here so a door reads them from the store it
    // already holds.
    says: {
      unreadableRefusal: (name: string, read: { path: string, reason: string }) => unreadableTaskUnitRefusal(kind, name, read),
      // The single-task read's 503 sentence (own.13 2a), so a door that asked
      // {@link get} answers with the exact text the edit door's
      // TaskUnitUnreadableError carries.
      unreadableMessage: (name: string, read: { path: string, reason: string }) => unreadableTaskUnitMessage(kind, name, read),
      runConflict: (name: string, run: RunActiveState, progress?: string | null) => runningRunConflictMessage(kind, name, run, progress),
    },
    // The shared status derivation is the NAMED-TASK contract (it keys on
    // `name` and reads a TaskCadence): a kind whose record is not a named task
    // — the snapshot schedule, keyed on `id` — does not ask it, and its own
    // status derivation owns that answer.
    deriveTaskStatus: (executor: CommandExecutor, task: T & TaskStatusSubject, now?: number) => deriveTaskStatus(kind, dir, executor, task, now),
    readRecentJournal: (executor: CommandExecutor, name: string) => readRecentJournal(kind, dir, executor, name),
    gateRun: (executor: CommandExecutor, task: { name: string, cadence?: TaskCadence }, now?: Date) => gateRun(kind, dir, executor, task, now),
    readRunActive: (executor: CommandExecutor, name: string) => readRunActive(executor, kind, name),
    // The ONE way a door starts a task's service without supervising it (the
    // replication Run-Now): the store owns the act, so the route never imports
    // the plumbing for it (own.13 fold, step 1b).
    startService: (executor: CommandExecutor, name: string) => startUnitNoBlock(executor, serviceName(name)),
    taskRunInFlight: (jobQueue: JobQueue, executor: CommandExecutor, name: string) => taskRunInFlight(jobQueue, runOperation, executor, kind, name),
    runningDirectJobFields: (jobQueue: JobQueue, name: string) => runningDirectJobFields(jobQueue, runOperation, name),
    clearCancelledRunFailedState: (executor: CommandExecutor, name: string) => clearCancelledRunFailedState(kind, executor, name),
  }
}
