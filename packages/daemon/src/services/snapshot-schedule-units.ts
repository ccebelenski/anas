import type { DashboardWarning, SnapshotCadence, SnapshotFireShape, SnapshotSchedule, SnapshotScheduleDetail, SnapshotScheduleStatus } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { KeepsSiblings } from './snapshot-retention.js'
import type { TaskUnitKind, TaskUnitList, TaskUnitUnreadableFacts } from './task-units.js'
import { SNAPSHOT_FIRE_DEFAULTS, SnapshotDayOfMonth, snapshotFireShapeIssues, SnapshotMonth, SnapshotSchedule as SnapshotScheduleSchema, TaskTimeOfDay, TaskWeekday } from '@anas/shared'
import { scheduleKeeps } from './snapshot-retention.js'
import { DISABLED_HISTORY_NOTE } from './systemd-status.js'
// The unit-store plumbing (marker parse, the ExecStart quoting, the control-
// character refusal) is the ONE shared copy in systemd-unit-store.ts — snapshot
// was its second hand-copy; the write and remove are the task store's (2b).
import {
  markerRegex,
  parseMarkedJson,
  quoteExecArg,
  refuseControlChars,
} from './systemd-unit-store.js'
import { DEFAULT_SYSTEMD_DIR, taskStore } from './task-units.js'
import { deriveUnitRunStatus, readOnce, toSystemdRunResult } from './unit-run-status.js'

export { DEFAULT_SYSTEMD_DIR }

/**
 * Snapshot SCHEDULES (Epic 17.3/17.4/17.5) — the systemd units ARE the store,
 * the Epic 5.5 replication task-store pattern reapplied (see
 * services/replication-units.ts and services/backup-units.ts — this is the same
 * shape a third time, so the helpers are shared where they were duplicated).
 *
 * Each schedule is an `anas-snap-<id>.service` + `.timer` pair. There is NO
 * second config source and NO custom scheduler (the standing scheduling ruling):
 * CRUD writes/rewrites/removes the two unit files and drives `systemctl` to
 * reload + enable/disable the timer. The canonical SnapshotSchedule JSON is
 * embedded in the service file as an `X-ANAS-Schedule=` comment and is the SINGLE
 * source of truth parsed back — we never reverse-engineer it from ExecStart.
 *
 * The .service fires the compiled runner (dist/snapshot-task.js), which POSTs the
 * schedule's fire endpoint (take + prune) over the daemon socket — one code path
 * for the timer AND a manual Run-Now, exactly like replication/backup. `cadence`
 * (a retention bucket) is translated to `OnCalendar=` here; `Persistent=true`
 * catches runs missed across a reboot (a NAS reboots; a daily snapshot due while
 * off fires on next boot — cron can't). Status is DERIVED from systemd, never
 * stored (Principle 7), and every derivation fails open to nulls/'unknown'.
 */

/** The timer executes this compiled runner (ships in dist — see snapshot-task.ts). */
const RUNNER_NODE = '/usr/bin/node'
const RUNNER_SCRIPT = '/opt/anas/packages/daemon/dist/snapshot-task.js'
const UNIT_PREFIX = 'anas-snap-'
/**
 * This store's unit-name prefix, exported for the boot sweep of orphan timer
 * stamps ({@link sweepOrphanTaskStamps} takes bare prefixes too). Same constant
 * as `UNIT_PREFIX` — one home, two names, because the sweep needs the prefix
 * and nothing else about this store.
 */
export const SNAPSHOT_UNIT_PREFIX = UNIT_PREFIX
/** The service-file line that carries the canonical schedule JSON (as a comment). */
const SCHEDULE_MARKER = 'X-ANAS-Schedule='

/**
 * The schedule store's descriptor — the ONE place this store's identity is
 * written down (own.13 1b), the same shape every task kind has. The key is the
 * schedule's `id` (its `name` is the display label the unit's Description
 * carries), so `keyOf` reads `id` rather than the task stores' `name`. The
 * `reasonFor` keeps the schedule doors' own sentences: they name the file, tell
 * "no marker" from "JSON invalid" from the content already in hand, and call an
 * id/file disagreement what it is — a schedule unit the file name contradicts.
 */
const SNAPSHOT_UNIT_KIND: TaskUnitKind = {
  prefix: UNIT_PREFIX,
  marker: SCHEDULE_MARKER,
  runnerScript: RUNNER_SCRIPT,
  warningCategory: 'schedule',
  label: 'snapshot schedule',
  title: 'Snapshot schedule',
  view: 'Snapshots',
  logTag: '[schedules]',
  objectLabel: 'schedule',
  reasonFor: (facts: TaskUnitUnreadableFacts) => {
    switch (facts.why) {
      case 'read':
        return facts.error instanceof Error ? facts.error.message : String(facts.error)
      case 'parsed':
        return facts.content !== null && hasMarkerLine(facts.content)
          ? 'its X-ANAS-Schedule JSON does not parse or validate'
          : 'no X-ANAS-Schedule marker'
      case 'name-mismatch':
        return `its X-ANAS-Schedule id '${facts.storedKey}' does not match the file name`
    }
  },
}

/** Every `%` in a unit value (systemd expands `%n`, `%H`, ... as specifiers). */
const PERCENT_RE = /%/g
/** The run of backslashes a value ends with. */
const TRAILING_BACKSLASHES_RE = /\\+$/

/**
 * The schedule name as a unit-file `Description=` value (cr3
 * DATASETS-SCHEDULES-L8): systemd expands `%` specifiers there (`100%n`
 * rendered as `100anas-snap-<id>.service`), so `%` is written `%%`; and a
 * line that ends in an odd number of backslashes CONTINUES onto the next
 * line (the marker comment below it was swallowed into the description), so
 * one more backslash is added — an even run is not a continuation (checked
 * with `systemd-analyze verify`, systemd 262). The JSON marker keeps the name
 * exactly as typed; only the human description is escaped.
 */
export function unitDescriptionText(name: string): string {
  const escaped = name.replace(PERCENT_RE, '%%')
  const run = escaped.match(TRAILING_BACKSLASHES_RE)?.[0].length ?? 0
  return run % 2 === 1 ? `${escaped}\\` : escaped
}

export function serviceUnitName(id: string): string {
  return `${UNIT_PREFIX}${id}.service`
}
export function timerUnitName(id: string): string {
  return `${UNIT_PREFIX}${id}.timer`
}

// --- Cadence → OnCalendar ----------------------------------------------------

/**
 * Translate a schedule's `cadence` (a retention bucket) into a systemd
 * `OnCalendar=` expression. The bucket that fires the snapshot is also the bucket
 * it is retained in (`anas-<bucket>-<utc>`), so cadence and retention stay
 * aligned by construction. Every value is a systemd calendar SHORTCUT except
 * `frequently`, which has no shortcut and maps to a 15-minute interval (sanoid's
 * default frequent period). All six were verified against `systemd-analyze
 * calendar` on the stunt node (systemd 257).
 */
const CADENCE_ONCALENDAR: Record<SnapshotCadence, string> = {
  frequently: '*:0/15', // every 15 minutes — normalized `*-*-* *:00/15:00`
  hourly: 'hourly', //     *-*-* *:00:00
  daily: 'daily', //       *-*-* 00:00:00
  weekly: 'weekly', //     Mon *-*-* 00:00:00
  monthly: 'monthly', //   *-*-01 00:00:00
  yearly: 'yearly', //     *-01-01 00:00:00
}

/**
 * The one calendar fact ANAS holds: the length of each month in a common year
 * (index 0 = January, 11 = December). Its ONLY job is choosing between the two
 * spellings of a day that a month may lack — `*-MM-DD` when the month always
 * has the day, `*-MM~01` (that month's last day) when it may not. February's 28
 * is why the 29th is always the last-day form, leap years included. No date is
 * ever computed here (no `Date`, no arithmetic on a calendar): systemd is the
 * calendar, and these twelve numbers are all the code needs to pick its form.
 */
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/** A day or month as the two-digit `OnCalendar=` field (`1` → `01`). */
function twoDigit(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * The `OnCalendar=` lines a MONTHLY schedule gets (story snaptime.1, #83): one
 * line for a day every month has, two for a day February lacks, and the
 * last-day form alone for the 31st. Each was checked with `systemd-analyze
 * calendar` on the test node (2026-11-13, systemd 257):
 *
 *   day 1-28  `*-*-DD HH:MM:00`
 *   day 29-30 `*-*-DD HH:MM:00` AND `*-02~01 HH:MM:00` (February's last day)
 *   day 31    `*-*~01 HH:MM:00` (the last day of EVERY month)
 *
 * `*-*-31` is never written: systemd SKIPS a month that lacks the day, so asked
 * in November it would next elapse on 31 December. `*-*~01` does what the field
 * means — a month shorter than the day fires on its last day.
 */
function monthlyOnCalendar(dayOfMonth: number, time: string): string[] {
  const day = twoDigit(dayOfMonth)
  if (dayOfMonth >= 31)
    return [`*-*~01 ${time}:00`]
  const line = `*-*-${day} ${time}:00`
  // 29 and 30 exist in every month but February, whose last day is a second
  // expression: on a leap year's 29 February the two lines name the same
  // instant and its timer fires once.
  return dayOfMonth >= 29 ? [line, `*-02~01 ${time}:00`] : [line]
}

/**
 * The `OnCalendar=` expression a YEARLY schedule gets (story snaptime.1, #83):
 * `*-MM-DD HH:MM:00` when that month always has the day, and that month's
 * last-day form `*-MM~01 HH:MM:00` when it may not (29-31 February, 31 in a
 * 30-day month) — checked with `systemd-analyze calendar` on the test node
 * (2026-11-13): `*-06-17` normalises to itself and `*-04~01` elapses 30 April.
 */
function yearlyOnCalendar(month: number, dayOfMonth: number, time: string): string {
  const mm = twoDigit(month)
  if (dayOfMonth <= MONTH_LENGTHS[month - 1])
    return `*-${mm}-${twoDigit(dayOfMonth)} ${time}:00`
  return `*-${mm}~01 ${time}:00`
}

/** The four fire fields with their schema fences — the generator's last gate re-asks each one. */
const FIRE_FIELD_FENCES = {
  time: TaskTimeOfDay,
  weekday: TaskWeekday,
  dayOfMonth: SnapshotDayOfMonth,
  month: SnapshotMonth,
} as const
type FireFieldName = keyof typeof FIRE_FIELD_FENCES
const FIRE_FIELD_NAMES = Object.keys(FIRE_FIELD_FENCES) as FireFieldName[]

/**
 * The fire fields that actually move the schedule off its default instant:
 * set, valid, and not equal to the default (a `null` clear and an explicit
 * `00:00` / `Mon` / 1 / January are all the schedule that has no field).
 *
 * THE RENDERER IS A HARD BOUNDARY (cr.51; review of snaptime.1): every value
 * that would reach an `OnCalendar=` line is parsed HERE by the same schema
 * fence the API boundaries hold, so a corrupt in-memory schedule — a string
 * where a number belongs, a newline, `NaN`, 1.5, day 0, month 13, `99:99` —
 * throws before anything is rendered. Nothing but `HH:MM`, a weekday
 * abbreviation and two bounded integers can come out of this function.
 */
function effectiveFireFields(schedule: SnapshotFireShape): { time?: string, weekday?: string, dayOfMonth?: number, month?: number } {
  const out: Record<string, string | number> = {}
  for (const field of FIRE_FIELD_NAMES) {
    const value = schedule[field]
    if (value == null)
      continue
    const parsed = FIRE_FIELD_FENCES[field].safeParse(value)
    if (!parsed.success)
      throw new Error(`Snapshot schedule cannot fire: invalid ${field}`)
    if (parsed.data !== SNAPSHOT_FIRE_DEFAULTS[field])
      out[field] = parsed.data
  }
  return out
}

/**
 * The `OnCalendar=` LINES a schedule's timer gets — the ONE generator for both
 * the shortcut words and the field-bearing forms (story snaptime.1, #83). One
 * element for every schedule but a monthly one whose day is the 29th or 30th,
 * which carries two (the day, and February's last day).
 *
 * A schedule with NONE of `time`/`weekday`/`dayOfMonth`/`month` set renders
 * today's shortcut word BYTE-IDENTICALLY, so an upgrade rewrites no existing
 * timer. With any of them set, the long form is spelled with absent parts at
 * their defaults (time `00:00`, weekday `Mon`, day 1, month January) — every
 * expression below was checked with `systemd-analyze calendar` on the test node
 * (2026-11-13), and each normalises to itself:
 *
 *   daily    `*-*-* HH:MM:00`        weekly   `<Day> *-*-* HH:MM:00`
 *   monthly  see {@link monthlyOnCalendar}
 *   yearly   `*-MM-DD HH:MM:00`, or `*-MM~01 HH:MM:00` for a day the month lacks
 *
 * Fail loud on anything the writer must never hand systemd (the cr.51r
 * argument below): a cadence outside the enum, or a field the cadence refuses
 * — a corrupt in-memory schedule. `OnCalendar=undefined` would write a timer
 * systemd rejects at every daemon-reload, silently never firing; the writer
 * refuses BEFORE the first write instead.
 */
export function cadenceToOnCalendar(schedule: SnapshotFireShape): string[] {
  const { cadence } = schedule
  const expr: string | undefined = CADENCE_ONCALENDAR[cadence]
  if (expr === undefined)
    throw new Error(`Unknown snapshot cadence: ${String(cadence)}`)
  const issues = snapshotFireShapeIssues(schedule)
  if (issues.length > 0)
    throw new Error(`Snapshot schedule cannot fire: ${issues[0].message}`)
  // Validate, and drop what equals its default: a schedule whose fields all
  // sit at their defaults IS the shortcut word's schedule, byte for byte.
  const fire = effectiveFireFields(schedule)
  // frequently/hourly carry no time of day (the shape check above refused any
  // field they had), so they always keep their shortcut word.
  if (Object.keys(fire).length === 0 || cadence === 'frequently' || cadence === 'hourly')
    return [expr]
  const time = fire.time ?? SNAPSHOT_FIRE_DEFAULTS.time
  switch (cadence) {
    case 'daily':
      return [`*-*-* ${time}:00`]
    case 'weekly':
      return [`${fire.weekday ?? SNAPSHOT_FIRE_DEFAULTS.weekday} *-*-* ${time}:00`]
    case 'monthly':
      return monthlyOnCalendar(fire.dayOfMonth ?? SNAPSHOT_FIRE_DEFAULTS.dayOfMonth, time)
    case 'yearly':
      return [yearlyOnCalendar(fire.month ?? SNAPSHOT_FIRE_DEFAULTS.month, fire.dayOfMonth ?? SNAPSHOT_FIRE_DEFAULTS.dayOfMonth, time)]
  }
}

// --- Runner argv -------------------------------------------------------------

/** The argv the timer passes to the runner (which POSTs the fire job + polls it). */
export function runnerArgs(schedule: SnapshotSchedule): string[] {
  return ['--id', schedule.id]
}

// --- Unit rendering ----------------------------------------------------------

/**
 * Drop every CLEARED fire field (`null`) from a schedule bound for the store
 * (story snaptime.1, #83). A PUT clears a stored
 * `time`/`weekday`/`dayOfMonth`/`month` by sending `null`; the store holds
 * ABSENCE, never a null, so a stored
 * schedule parses back to a shape indistinguishable from one saved before the
 * field existed. Applied by {@link renderServiceUnit} — the one place the
 * stored JSON is made — so both the mutation and every reader get it.
 */
function withoutClearedFireFields(schedule: SnapshotSchedule): SnapshotSchedule {
  const { time, weekday, dayOfMonth, month, ...rest } = schedule
  // A cleared field (`null`) and a field at its default are both stored as
  // ABSENCE: the same schedule has one stored form, so a dialog saved
  // unchanged rewrites neither unit.
  const set = <T>(value: T | null | undefined, fallback: T): value is T => value != null && value !== fallback
  return {
    ...rest,
    ...(set(time, SNAPSHOT_FIRE_DEFAULTS.time) ? { time } : {}),
    ...(set(weekday, SNAPSHOT_FIRE_DEFAULTS.weekday) ? { weekday } : {}),
    ...(set(dayOfMonth, SNAPSHOT_FIRE_DEFAULTS.dayOfMonth) ? { dayOfMonth } : {}),
    ...(set(month, SNAPSHOT_FIRE_DEFAULTS.month) ? { month } : {}),
  }
}

/**
 * Render the `.service` unit. The `X-ANAS-Schedule=` comment embeds the canonical
 * schedule JSON (single line) — the ONLY thing the parser reads back. ExecStart
 * is for systemd to actually run; it is never parsed by us. `Environment=TZ=UTC`
 * matches the snapshot naming's UTC stamp so a fire's clock is unambiguous.
 *
 * Injection refusal (cr.51 / review C1): every interpolated value is asked
 * before anything is rendered. `name` lands in `Description=` (systemd merges
 * repeated sections, so a newline there forges a directive — the C1 proof ran
 * `ExecStartPre=` as root); `id` lands in ExecStart via {@link quoteExecArg}.
 * The marker JSON is safe by construction (`JSON.stringify` escapes every
 * control character onto its one line). `cadence` is a closed enum mapped to
 * fixed calendar strings, and the fire fields (snaptime.1) are validated by
 * the shared schema at both boundaries and refused for control characters by
 * {@link cadenceToOnCalendar} — no free text reaches `OnCalendar=`.
 *
 * `createdAt` (own.13 2b, the store's own field) is when the unit came into
 * being, ISO 8601 UTC; the store writes it beside the schedule's fields so an
 * edit (an atomic rename that gives the file a new birth) keeps the schedule's
 * journal history. A caller rendering for a parse proof may omit it, and no
 * schedule schema ever sees it (zod strips it on the way back in).
 */
export function renderServiceUnit(schedule: SnapshotSchedule, createdAt?: string): string {
  refuseControlChars(schedule.name, 'schedule name')
  const execStart = [RUNNER_NODE, RUNNER_SCRIPT, ...runnerArgs(schedule).map(quoteExecArg)].join(' ')
  // A `null` fire field is a PUT's CLEAR instruction, never a stored value
  // (snaptime.1): dropped here, the ONE place the stored JSON is made, so a
  // schedule and every API reply that reads it back carry the field ABSENT —
  // exactly what a schedule saved before the field existed carries.
  const normalized = withoutClearedFireFields(schedule)
  // An EMPTY exclude list is the plain `-r` and is stored as no list at all, so
  // a recursive schedule saved by a UI that always sends the key (`[]` when
  // none) keeps a unit byte-identical to one that never had the field.
  const { exclude, ...withoutExclude } = normalized
  const stored = exclude && exclude.length > 0 ? normalized : withoutExclude
  const marked = createdAt === undefined ? stored : { ...stored, createdAt }
  return [
    '[Unit]',
    `Description=ANAS snapshot schedule ${unitDescriptionText(schedule.name)}`,
    `# ${SCHEDULE_MARKER}${JSON.stringify(marked)}`,
    '',
    '[Service]',
    'Type=oneshot',
    'Environment=TZ=UTC',
    `ExecStart=${execStart}`,
    '',
  ].join('\n')
}

/**
 * Render the `.timer` unit for a schedule's cadence (same name refusal —
 * cr.51). One `OnCalendar=` directive per generated line, in the generator's
 * order: a monthly 29th or 30th carries two (the day, and February's last day),
 * everything else one, so a schedule written before the day existed keeps a
 * timer byte-identical to today's.
 */
export function renderTimerUnit(schedule: SnapshotSchedule): string {
  refuseControlChars(schedule.name, 'schedule name')
  return [
    '[Unit]',
    `Description=ANAS snapshot timer ${unitDescriptionText(schedule.name)}`,
    '',
    '[Timer]',
    ...cadenceToOnCalendar(schedule).map(line => `OnCalendar=${line}`),
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n')
}

/**
 * Parse the canonical SnapshotSchedule out of a `.service` unit's body via its
 * `X-ANAS-Schedule=` line (with or without the leading `# `), zod-validated.
 * Returns null when the marker is absent or the JSON is invalid — the caller
 * skips (and warns about) such files, fail-open.
 */
export function parseServiceUnit(content: string): SnapshotSchedule | null {
  return parseMarkedJson(content, SCHEDULE_MARKER, SnapshotScheduleSchema)
}

// --- Store: read ------------------------------------------------------------

/**
 * An `anas-snap-*.service` file the store could NOT read back (cr.51r / review
 * possible 1): no marker, a marker whose JSON does not parse or validate, a
 * marker naming an id that does not match the file, or a file that could not
 * be read. Such a unit is invisible to the parsed list while its timer keeps
 * firing (the C1 proof's poisoned unit did exactly this) — so it is COLLECTED
 * and surfaced, never silently skipped (the cr.35 unreadable-is-never-empty
 * convention).
 */
export interface UnparseableScheduleUnit {
  /** The unit file's NAME, as listed in the unit dir. */
  file: string
  /** Why it could not be read back — one clause, fits the card and the journal line. */
  reason: string
}

/**
 * The schedule store as read, with whether the read was COMPLETE: false when
 * the unit dir could not be listed or any `anas-snap-*.service` file could not
 * be read or parsed. `schedules` holds every valid one either way, and
 * `unparseable` names every file that did not parse back, with its reason.
 */
export interface ScheduleListRead {
  schedules: SnapshotSchedule[]
  complete: boolean
  unparseable: UnparseableScheduleUnit[]
}

/** Does the content carry a marker line at all (the reason text says which half failed)? */
function hasMarkerLine(content: string): boolean {
  const re = markerRegex(SCHEDULE_MARKER)
  return content.split('\n').some(line => re.test(line))
}

/**
 * Shape the store's ONE list answer the way the schedule doors have always
 * read it (snapprune.1 review): every valid schedule, whether the list is
 * whole, and every file that did not parse back with the kind's own sentence.
 * The skipped files still get their stderr note (cr.51r), and every one is also
 * RETURNED as an `unparseable` entry so the dashboard and the daemon-start
 * journal can name it — a unit we cannot read is never silently empty.
 */
function scheduleListRead(list: TaskUnitList<SnapshotSchedule>): ScheduleListRead {
  if (list.code === 'unlistable')
    return { schedules: [], complete: false, unparseable: [] }
  const unparseable: UnparseableScheduleUnit[] = list.unreadable.map(u => ({ file: u.file, reason: u.reason }))
  for (const u of unparseable)
    process.stderr.write(`[schedules] skipping ${u.file}: ${u.reason}\n`)
  return { schedules: list.items, complete: unparseable.length === 0, unparseable }
}

// --- The store object (own.13 1b) -------------------------------------------

/** The schedule store as a consumer sees it (the factory's object, one kind, plus this store's members). */
export type SnapshotScheduleStore = ReturnType<typeof snapshotSchedules>

/**
 * The schedule store (own.13 1b/2b): the factory's members a SCHEDULE can use,
 * with SNAPSHOT_UNIT_KIND, parseServiceUnit, the schedule's `id` key, the unit
 * rendering and the directory bound ONCE, plus this store's own members — the
 * list shape the schedule doors read, the status/detail derivations and the
 * dashboard collector, each over the same store, and each asking the store's
 * own `readRecentJournal` for the journal (so the list, the dashboard and the
 * detail bound a schedule's history at one instant: its created `createdAt` in
 * the store's directory). Reads, writes and removes are all the store's (2b:
 * the module's private writer and remover are gone).
 *
 * It takes only the members it needs rather than spreading the factory (own.13
 * 2b): `deriveTaskStatus` and `gateRun` are the NAMED-TASK contract (they look
 * a unit up by `task.name`, and a schedule's `name` is its display label, not
 * its key), and no schedule door asks them — the schedule's own status
 * derivation owns that answer. The other three kinds still expose them.
 */
export function snapshotSchedules(dir: string) {
  const {
    list,
    readAllTasks,
    readTask,
    readTaskChecked,
    readUnitTexts,
    readUnitTaskObject,
    readUnitStoreEntry,
    readRecentJournal,
    writeTaskUnits,
    removeTaskUnits,
    unreadableTaskUnitRefusal,
    unreadableTaskUnitMessage,
  } = taskStore<SnapshotSchedule>({
    kind: SNAPSHOT_UNIT_KIND,
    parse: parseServiceUnit,
    keyOf: schedule => schedule.id,
    render: (schedule, createdAt) => ({ service: renderServiceUnit(schedule, createdAt), timer: renderTimerUnit(schedule) }),
    runOperation: 'schedule.run',
  }, dir)

  /** Every schedule and whether the list is whole; a directory that could not be listed (a missing one included) is not complete. */
  const readScheduleList = async (): Promise<ScheduleListRead> => scheduleListRead(await list())
  /** What every status derivation below asks for the journal: this store's own bounded read. */
  const statusReads = { readRecentJournal }

  return {
    // The store's ONE list answer (own.13 change 5): the list reply names the
    // schedule units it could not read from `unreadable` here, the same rows
    // the dashboard cards are built from (`readScheduleList`).
    list,
    readAllTasks,
    readTask,
    readTaskChecked,
    readUnitTexts,
    readUnitTaskObject,
    readUnitStoreEntry,
    readRecentJournal,
    writeTaskUnits,
    removeTaskUnits,
    unreadableTaskUnitRefusal,
    unreadableTaskUnitMessage,
    readScheduleList,
    deriveStatus: (executor: CommandExecutor, schedule: SnapshotSchedule, siblings?: KeepsSiblings) =>
      deriveScheduleStatus(statusReads, executor, schedule, siblings),
    deriveDetail: (executor: CommandExecutor, schedule: SnapshotSchedule) =>
      deriveScheduleDetail({ readScheduleList, readUnitTexts, readRecentJournal }, executor, schedule),
    /**
     * Every schedule's status over a list answer the caller already read (the
     * list door reads the store ONCE for its own rows, own.13 fold), with the
     * store's one skip line written here, not a second time in the route.
     */
    collectStatuses: async (executor: CommandExecutor, listed: TaskUnitList<SnapshotSchedule>) => {
      const read = scheduleListRead(listed)
      return Promise.all(read.schedules.map(s => deriveScheduleStatus(statusReads, executor, s, read)))
    },
    /**
     * The dashboard's 'schedule' warnings: the failed/overdue cards over the
     * parsed schedules and one card per unparseable unit file (cr.51r). A
     * directory that cannot be listed THROWS (the section is unavailable, never
     * "all clear") — a missing one included (own.13 2a). A row whose status
     * cannot be read is reported through `incomplete` when the caller takes it.
     */
    collectWarnings: async (executor: CommandExecutor, incomplete?: (reason: string) => void) => {
      const listed = await list()
      if (listed.code === 'unlistable')
        throw new Error(`the schedule unit directory ${dir} could not be listed`)
      const read = scheduleListRead(listed)
      const statuses = await Promise.all(read.schedules.map(s => deriveScheduleStatus(statusReads, executor, s)))
      const unread = statuses.filter(s => s.statusUnreadable).map(s => s.schedule.name)
      const readable = statuses.filter(s => !s.statusUnreadable)
      if (unread.length) {
        const reason = `systemd could not be asked about snapshot schedule${unread.length === 1 ? '' : 's'} ${unread.map(n => `'${n}'`).join(', ')}`
        if (readable.length === 0 || !incomplete)
          throw new Error(reason)
        incomplete(reason)
      }
      return [...buildScheduleWarnings(readable), ...buildUnparseableScheduleWarnings(read.unparseable)]
    },
  }
}

// --- Status derivation ------------------------------------------------------

/**
 * Compute one schedule's status (and the last run's exit code) from the shared
 * run-status derivation (unit-run-status.ts, taskstatus.1). The list (status)
 * and the detail (status + exit code + units + journal) derive from this ONE
 * implementation. What is the schedule's own, layered on top:
 *
 * - `overdue` = enabled AND the next elapse is in the past (a Persistent timer
 *   that never caught up).
 * - The exit code is systemd's `ExecMainStatus`, meaningful only when THIS
 *   boot's service properties answered the last run — after a reboot the
 *   property reads its default 0, which is no evidence of anything, so a last
 *   run recovered from the journal or the timer stamp carries none.
 */
async function computeStatus(
  executor: CommandExecutor,
  schedule: SnapshotSchedule,
  readJournal: () => Promise<string>,
  siblings?: KeepsSiblings,
): Promise<{ status: SnapshotScheduleStatus, lastRunExitCode: number | null }> {
  // `enabled` is passed to the shared map so a DISABLED schedule whose run
  // history systemd garbage-collected reads `disabled`, not the default-valued
  // `Result=success` (live-proof F9 — same hole, same fix, all three stores).
  const run = await deriveUnitRunStatus(executor, {
    serviceUnit: serviceUnitName(schedule.id),
    timerUnit: timerUnitName(schedule.id),
    enabled: schedule.enabled,
    readJournal,
  })
  const lastRunResult = toSystemdRunResult(run.lastRunResult)
  const { lastRunAt, nextRunAt } = run

  let overdue = false
  if (schedule.enabled && nextRunAt) {
    const next = Date.parse(nextRunAt)
    if (!Number.isNaN(next) && next < Date.now())
      overdue = true
  }

  // `ExecMainStatus` reads 0 before the unit has ever run — only surface it once
  // there is evidence of a run (a recorded exit time or a settled result).
  const ranAtLeastOnce = lastRunAt !== null || lastRunResult === 'success' || lastRunResult === 'failure'
  const lastRunExitCode = run.source === 'live' && ranAtLeastOnce ? parseExecMainStatus(run.serviceProps) : null

  return {
    status: {
      schedule,
      lastRunResult,
      lastRunAt,
      nextRunAt,
      overdue,
      ...(run.lastRunNote ? { lastRunNote: run.lastRunNote } : {}),
      // cr3.followup: a `systemctl show` that could not answer is a failed
      // read, never the `unknown` result it derives to.
      ...(run.statusUnreadable ? { statusUnreadable: true as const } : {}),
      // cr5.rt: the grid's Retention column, from the retention owner (fold
      // 1: a Hybrid RAID row also hears about the pool's other schedules).
      keeps: scheduleKeeps(schedule, siblings),
    },
    lastRunExitCode,
  }
}

/** Parse a service's `ExecMainStatus` (the last run's exit code) → number or null. */
function parseExecMainStatus(props: Record<string, string>): number | null {
  const raw = props.ExecMainStatus
  if (raw === undefined || raw === '')
    return null
  const n = Number(raw)
  return Number.isInteger(n) ? n : null
}

/**
 * Derive one schedule's status from persistent systemd state (see
 * {@link computeStatus}). Fail-open per source — one broken source never
 * blanks the row. The journal comes from the STORE whose units the schedule
 * lives in (own.13 fold): its bound is the created instant in the store's own
 * directory, the same one the detail reads with.
 */
export async function deriveScheduleStatus(
  store: Pick<SnapshotScheduleReads, 'readRecentJournal'>,
  executor: CommandExecutor,
  schedule: SnapshotSchedule,
  siblings?: KeepsSiblings,
): Promise<SnapshotScheduleStatus> {
  // The store's read, started at most once and only if a rung asks for it.
  const journalRead = readOnce(() => store.readRecentJournal(executor, schedule.id))
  return (await computeStatus(executor, schedule, journalRead, siblings)).status
}

/**
 * The reads a schedule's detail asks of its store (own.13 1b): the list (a
 * Hybrid RAID row's siblings), the unit texts and the journal — the journal
 * bounded by the store's directory and the unit's created instant, exactly the
 * store's own member.
 */
export interface SnapshotScheduleReads {
  readScheduleList: () => Promise<ScheduleListRead>
  readUnitTexts: (id: string) => Promise<{ unit: string, timer: string }>
  readRecentJournal: (executor: CommandExecutor, id: string) => Promise<string>
}

/**
 * Derive one schedule's DETAIL — the status plus the last run's exit code, the
 * unit files as written, and a recent journald blob. Mirrors the backup task
 * detail (routes/backup.ts + services/backup-units.ts): the SAME last-run
 * logs + exit-status surface for a snapshot schedule as for a backup task.
 * Fail-open per source (units/journal degrade to '' — never throws). The
 * journal is read once and shared with the status derivation.
 */
export async function deriveScheduleDetail(
  store: SnapshotScheduleReads,
  executor: CommandExecutor,
  schedule: SnapshotSchedule,
): Promise<SnapshotScheduleDetail> {
  const journalRead = store.readRecentJournal(executor, schedule.id)
  // cr5.rt fold 1: a Hybrid RAID row's `keeps` asks about the pool's other
  // schedules, so the detail reads the store whole. That read never throws:
  // what it could not read makes it incomplete, and the row then says so.
  const siblings = schedule.target.kind === 'ahr' ? await store.readScheduleList() : undefined
  const [{ status, lastRunExitCode }, units, journal] = await Promise.all([
    computeStatus(executor, schedule, () => journalRead, siblings),
    store.readUnitTexts(schedule.id),
    journalRead,
  ])
  return {
    ...status,
    lastRunExitCode,
    unit: units.unit,
    timer: units.timer,
    ...(journal ? { journal } : {}),
    // F9 — say WHY there is no result to show, on the one screen that has room
    // for the sentence. The journald tail below it is the only history a
    // disabled schedule has left, and it is already labelled recent-only.
    ...(status.lastRunResult === 'disabled' ? { statusNote: DISABLED_HISTORY_NOTE } : {}),
  }
}

// --- Dashboard warnings (17.7) ----------------------------------------------

/**
 * Dashboard warnings for failing/overdue snapshot schedules (category
 * 'schedule'). Warns ONLY on an ENABLED schedule whose last run failed OR which
 * is silently overdue — healthy/idle and disabled schedules never warn (the
 * replication/backup policy). One warning per schedule; the ref is the id.
 */
export function buildScheduleWarnings(statuses: SnapshotScheduleStatus[]): DashboardWarning[] {
  const warnings: DashboardWarning[] = []
  for (const s of statuses) {
    if (!s.schedule.enabled)
      continue
    if (s.lastRunResult === 'failure') {
      warnings.push({
        level: 'warning',
        category: 'schedule',
        message: `Snapshot schedule '${s.schedule.name}' last run failed — check the Snapshots view`,
        ref: s.schedule.id,
      })
    }
    else if (s.overdue) {
      warnings.push({
        level: 'warning',
        category: 'schedule',
        message: `Snapshot schedule '${s.schedule.name}' is overdue — check the Snapshots view`,
        ref: s.schedule.id,
      })
    }
  }
  return warnings
}

/**
 * cr.51r (review possible 1): one card per `anas-snap-*.service` the store
 * could not read back. The unit is invisible to the Schedules view (it does
 * not parse) while its timer keeps firing — the card names the FILE (the only
 * handle the operator has) and says how to get rid of it. `DELETE
 * /schedules/:id` still removes such a unit (cr.41b binds the delete to the
 * unit on disk, not the parsed schedule), so the Schedules view's delete can
 * reach it when the id is readable; "or by hand" covers the rest.
 */
export function buildUnparseableScheduleWarnings(units: UnparseableScheduleUnit[]): DashboardWarning[] {
  return units.map(u => ({
    level: 'warning',
    category: 'schedule',
    message: `Schedule unit ${u.file} could not be read (${u.reason}); its timer may still fire. Delete it from the Schedules view or by hand`,
    ref: u.file,
  }))
}
