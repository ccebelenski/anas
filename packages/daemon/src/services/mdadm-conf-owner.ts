import type { CommandExecutor } from '../executor/types.js'
import type { MdadmArrayPin, MdadmConfDoc } from '../parsers/mdadm-conf.js'
import type { AhrArrayName } from '../parsers/mdadm-detail.js'
import type { ReloadReport } from './service-reload.js'
import { getArrays, getProgram, MdadmConfValueError, parseMdadmConfDoc, removeArray, removeProgram, serializeMdadmConfDoc, upsertArray, upsertProgram } from '../parsers/mdadm-conf.js'
import { matchAhrArrayName } from '../parsers/mdadm-detail.js'
import { applyConfigChange } from './config-change.js'
import { writableConfPath } from './config-writer.js'
import { mdadmFile } from './mdadm-conf-file.js'
import { runReload, SYSTEMCTL, UPDATE_INITRAMFS_BUDGET_MS } from './service-reload.js'

/** A pin's value to write (the caller's request): the superblock name and the UUID it pins. */
export type { MdadmArrayPin } from '../parsers/mdadm-conf.js'

/**
 * The /etc/mdadm/mdadm.conf OWNER's operations (own.11, the fourth owned config
 * file after /etc/exports, /etc/fstab and smb.conf): the one place a caller
 * asks what the file holds and the one place a change to its ARRAY pins and its
 * PROGRAM hook is made.
 *
 *  - the path written follows the symlink rule (`writableConfPath`): a link is
 *    resolved and its target edited, so an operator's version-controlled file
 *    keeps being read; a link whose target cannot be resolved is never written.
 *  - every change goes through the config writer's lock and round-trip parser,
 *    so foreign ARRAY lines, MAILADDR, comments and everything ANAS does not
 *    manage survive byte-for-byte.
 *  - what MOVED decides what runs, never which verb was called: an ARRAY line
 *    moved refreshes the initramfs (`update-initramfs -u`), a PROGRAM line
 *    moved restarts mdmonitor (`systemctl try-restart mdmonitor.service`). A
 *    change that would not move a byte is `unchanged` and runs NOTHING.
 *  - a reload that fails AFTER the write leaves the text in place — the config
 *    is the state — and is a fact on `written`; nothing is restored and nothing
 *    is raised (the fstab ruling, 2026-11-28).
 *
 * Every operation answers a discriminated union on `code` and returns FACTS:
 * never an operator sentence (the route/job keeps those), never an exception
 * for an expected outcome.
 */

/** `update-initramfs -u` — the boot copy of mdadm.conf after an ARRAY line moved. Every writer of this file's ARRAY lines runs it. */
export const UPDATE_INITRAMFS = '/usr/sbin/update-initramfs'

/** Where the installer places the md-event hook (packaging/anas-md-event.sh). */
export const ANAS_MD_EVENT_HOOK = '/usr/local/bin/anas-md-event'

/** The device form of the ARRAY line ANAS writes: `ARRAY /dev/md/<pool>-r<N>`. */
const PIN_DEVICE_RE = /^\/dev\/md\/(.+)$/

/**
 * The AHR array an ARRAY line names — device `/dev/md/<pool>-r<N>` (the form
 * ANAS pins), falling back to a `name=` token (homehost-tolerant) — or null
 * when the line is not AHR-shaped at all. ONE derivation of the pool and band
 * an ARRAY line names; {@link ahrArrayLinePool} is its pool half.
 */
export function ahrArrayLineName(a: { device: string, name?: string }): AhrArrayName | null {
  const byDevice = a.device.match(PIN_DEVICE_RE)
  return (byDevice !== null ? matchAhrArrayName(byDevice[1]) : null) ?? (a.name !== undefined ? matchAhrArrayName(a.name) : null)
}

/**
 * The AHR pool an ARRAY line names. Purely a naming-convention test,
 * deliberately conservative for the hook-retirement check: any line still
 * wearing an AHR array name keeps ANAS's monitor hook in place.
 */
export function ahrArrayLinePool(a: { device: string, name?: string }): string | null {
  return ahrArrayLineName(a)?.pool ?? null
}

/** What the ARRAY lines did in one change: how many moved, and what the PROGRAM line did. */
export type ProgramState = 'installed' | 'retired' | 'left'

/** What a change answered. One precise code; `written` carries the facts and the reload reports. */
export type MdadmChange
  = | {
    code: 'written'
    /** ARRAY lines added, updated or removed by this change. */
    arrays: number
    /** What this change did to ANAS's PROGRAM line. */
    program: ProgramState
    /** null = no ARRAY line moved, so the initramfs was not refreshed. */
    initramfs: ReloadReport | null
    /** null = the PROGRAM line did not move, so mdmonitor was not restarted. */
    monitor: ReloadReport | null
  }
  | { code: 'unchanged' }
  | { code: 'foreign', program: string }
  | { code: 'link-unresolved', path: string, reason: string }
  | { code: 'conflict' }
  | { code: 'backup-failed', backup: string, reason: string }
  | { code: 'invalid', reason: string }
  | { code: 'write-failed', reason: string }
  | { code: 'unreadable', path: string, reason: string }

/**
 * One ARRAY line as the file holds it: the device it names, its UUID and its
 * superblock name, as far as it carries them. Distinct from {@link MdadmArrayPin}:
 * a write names both (name and uuid), a read carries only what the line has —
 * neither shape truthfully answers the other, so both stay.
 */
export interface MdadmPin {
  device: string
  uuid?: string
  name?: string
}

/**
 * One mdadm.conf read: the text, its ARRAY pins and its PROGRAM line; absent;
 * or there and unreadable. Never throws. The parsed document does not leave
 * the owner: a caller asks for the facts it needs.
 */
export type MdadmDocRead
  = | { code: 'ok', text: string, pins: MdadmPin[], program: string | undefined }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

/** The sequence's steps, told as NAMES — a caller says its own sentences. */
export type MdadmStep = 'writing' | 'refreshing-initramfs' | 'restarting-monitor'

export interface ChangeOptions {
  /** Told as the sequence advances: the write, then each reload that actually runs. */
  onStep?: (step: MdadmStep) => void
}

/**
 * What the pre-wipe check answers a job that is about to wipe disks: the file
 * CAN take a pool (ok), a foreign PROGRAM line refuses it, or the write target
 * cannot be resolved/read — the three cases that must be known BEFORE the first
 * destructive command (the write would fail afterwards). The write target is
 * the config writer's OWN symlink rule ({@link writableConfPath}, shared by
 * every config file since own.12d c), asked here first.
 */
export type CanTakePool
  = | { code: 'ok' }
    | { code: 'foreign', program: string }
    | { code: 'unreadable', path: string, reason: string }
    | { code: 'link-unresolved', path: string, reason: string }

/** How many times each ARRAY line's raw text occurs in a document, in file order. */
function arrayLineCounts(doc: MdadmConfDoc): Map<string, number> {
  const out = new Map<string, number>()
  for (const line of doc) {
    if (line.kind === 'array')
      out.set(line.raw, (out.get(line.raw) ?? 0) + 1)
  }
  return out
}

/**
 * How many ARRAY lines this change added, updated or removed. The raw texts
 * are compared as a multiset, not keyed by UUID: a UUID can legitimately pin
 * two lines (a hand-run `mdadm --detail --scan >> mdadm.conf`), and a Map
 * keyed by UUID let the last line hide the first, so a line that moved counted
 * 0. A line that went plus a line that arrived is one update in place (the
 * pin/unpin rewrites a line), so the count is the larger of the two sides.
 */
function arraysMoved(before: MdadmConfDoc, after: MdadmConfDoc): number {
  const from = arrayLineCounts(before)
  const to = arrayLineCounts(after)
  let removed = 0
  let added = 0
  for (const [raw, count] of from) {
    const left = to.get(raw) ?? 0
    if (left < count)
      removed += count - left
  }
  for (const [raw, count] of to) {
    const had = from.get(raw) ?? 0
    if (had < count)
      added += count - had
  }
  return Math.max(removed, added)
}

/** What the PROGRAM line did: ANAS's hook installed, retired, or left alone. */
function programState(before: string | undefined, after: string | undefined): ProgramState {
  if (after === ANAS_MD_EVENT_HOOK && before !== ANAS_MD_EVENT_HOOK)
    return 'installed'
  if (before === ANAS_MD_EVENT_HOOK && after !== ANAS_MD_EVENT_HOOK)
    return 'retired'
  return 'left'
}

/** The transform's answer: the new text (with its facts), nothing to write, or a foreign hook. */
type Outcome
  = | { code: 'write', text: string, arrays: number, program: ProgramState }
    | { code: 'unchanged' }
    | { code: 'foreign', program: string }

/** What a mutation decided on the document it was handed: applied, or a foreign hook that writes nothing. */
type Mutation = { code: 'ok' } | { code: 'foreign', program: string }

/**
 * Apply `mutate` to a fresh parse and compare it with the file's own text
 * INSIDE the writer's lock: bytes that would not move are `unchanged`, and what
 * moved (the ARRAY lines' text, `getProgram`) decides the reloads.
 */
function editDoc(current: string, mutate: (doc: MdadmConfDoc) => Mutation): Outcome {
  const before = parseMdadmConfDoc(current)
  const after = parseMdadmConfDoc(current)
  const mutation = mutate(after)
  if (mutation.code === 'foreign')
    return mutation
  const text = serializeMdadmConfDoc(after)
  if (text === current)
    return { code: 'unchanged' }
  return { code: 'write', text, arrays: arraysMoved(before, after), program: programState(getProgram(before), getProgram(after)) }
}

/** The two reloads, in the order a change runs them: the initramfs, then the monitor. */
async function runReloads(executor: CommandExecutor, outcome: { arrays: number, program: ProgramState }, onStep: ((step: MdadmStep) => void) | undefined): Promise<{ initramfs: ReloadReport | null, monitor: ReloadReport | null }> {
  let initramfs: ReloadReport | null = null
  let monitor: ReloadReport | null = null
  if (outcome.arrays > 0) {
    onStep?.('refreshing-initramfs')
    initramfs = await runReload(executor, UPDATE_INITRAMFS, ['-u'], UPDATE_INITRAMFS_BUDGET_MS)
  }
  if (outcome.program !== 'left') {
    onStep?.('restarting-monitor')
    monitor = await runReload(executor, SYSTEMCTL, ['try-restart', 'mdmonitor.service'])
  }
  return { initramfs, monitor }
}

/** The transform's write branch: the candidate and the facts a landed write reports. */
type WriteOutcome = Extract<Outcome, { code: 'write' }>

/** ANAS's own value error answers `invalid`; every other error is the shared mapping's. */
function mdadmFailure(err: unknown): MdadmChange | null {
  return err instanceof MdadmConfValueError ? { code: 'invalid', reason: err.message } : null
}

/**
 * The one change sequence every verb runs: the symlink rule, the pre-read, the
 * transform under the writer's lock, then the reloads the movement earns. The
 * text stays when a reload fails; nothing is restored.
 */
async function change(executor: CommandExecutor, path: string, opts: ChangeOptions, transform: (current: string) => Outcome): Promise<MdadmChange> {
  const target = await writableConfPath(path)
  if (target.code !== 'writable')
    return target
  const read = await mdadmFile.read(target.path)
  if (read.code === 'unreadable')
    return read
  const applied = await applyConfigChange<WriteOutcome, MdadmChange>(target.path, (current) => {
    const outcome = transform(current)
    if (outcome.code !== 'write')
      return { answer: outcome }
    // Told as the write starts, INSIDE the lock: an edit that changes no
    // byte (an empty unpin, a pin already there) tells no step — a job
    // never reads "writing" for a file it did not touch (own.12d a).
    opts.onStep?.('writing')
    return { text: outcome.text, carry: outcome }
  }, { failure: mdadmFailure })
  if (applied.code === 'answered')
    return applied.answer
  if (applied.code === 'same')
    return { code: 'unchanged' }
  if (applied.code === 'wrote') {
    const { initramfs, monitor } = await runReloads(executor, applied.carry, opts.onStep)
    return { code: 'written', arrays: applied.carry.arrays, program: applied.carry.program, initramfs, monitor }
  }
  return applied
}

/** Read `path` once and parse it: its text, pins and PROGRAM line; absent; or there and unreadable. Never throws. */
async function read(path: string): Promise<MdadmDocRead> {
  const r = await mdadmFile.read(path)
  if (r.code !== 'ok')
    return r
  const doc = parseMdadmConfDoc(r.text)
  return { code: 'ok', text: r.text, pins: getArrays(doc), program: getProgram(doc) }
}

/**
 * Can this file take a pool, asked BEFORE the first wipe: the write target is
 * resolved by the symlink rule (a target that cannot be resolved or read is
 * that code), then read (an absent file is honestly takeable), then its PROGRAM
 * line (a foreign hook refuses). It writes nothing and runs nothing — the same
 * facts the write would discover, discovered before the disks are touched.
 */
async function canTakePool(path: string): Promise<CanTakePool> {
  const target = await writableConfPath(path)
  if (target.code !== 'writable')
    return target
  const document = await read(target.path)
  if (document.code === 'unreadable')
    return document
  if (document.code === 'absent')
    return { code: 'ok' }
  const program = document.program
  return program !== undefined && program !== ANAS_MD_EVENT_HOOK ? { code: 'foreign', program } : { code: 'ok' }
}

/** Add-or-update one canonical ARRAY line per pin, keyed by UUID. An empty list is `unchanged`. */
function pin(executor: CommandExecutor, path: string, arrays: MdadmArrayPin[], opts: ChangeOptions = {}): Promise<MdadmChange> {
  if (arrays.length === 0)
    return Promise.resolve({ code: 'unchanged' })
  return change(executor, path, opts, current => editDoc(current, (doc) => {
    for (const array of arrays)
      upsertArray(doc, array)
    return { code: 'ok' }
  }))
}

/**
 * Remove the ARRAY lines for the given UUIDs; when the last AHR-shaped line is
 * gone, ANAS's own PROGRAM line retires with it (an operator's line survives
 * every unpin). The retire rule runs even with no UUIDs — a retried destroy
 * asks again after its pins are already gone, and the hook must not outlive
 * the last pool. With nothing to unpin and nothing to retire the edit changes
 * no byte: `unchanged`, nothing written, no backup, no command.
 */
function unpin(executor: CommandExecutor, path: string, uuids: string[], opts: ChangeOptions = {}): Promise<MdadmChange> {
  return change(executor, path, opts, current => editDoc(current, (doc) => {
    for (const uuid of uuids)
      removeArray(doc, uuid)
    if (!getArrays(doc).some(a => ahrArrayLinePool(a) !== null))
      removeProgram(doc, ANAS_MD_EVENT_HOOK)
    return { code: 'ok' }
  }))
}

/** Point mdadm --monitor's PROGRAM at ANAS's hook; a foreign line answers `foreign` and nothing is written. */
function installHook(executor: CommandExecutor, path: string, opts: ChangeOptions = {}): Promise<MdadmChange> {
  return change(executor, path, opts, current => editDoc(current, installMutation))
}

/**
 * Both upserts in ONE transform, one backup and one write (create's pair today
 * is two edits). The ARRAY lines go first so the file ends the way the two
 * separate edits always left it: pins, then the hook.
 */
function pinAndInstallHook(executor: CommandExecutor, path: string, arrays: MdadmArrayPin[], opts: ChangeOptions = {}): Promise<MdadmChange> {
  return change(executor, path, opts, current => editDoc(current, (doc) => {
    const foreign = foreignProgram(doc)
    if (foreign !== undefined)
      return { code: 'foreign', program: foreign }
    for (const array of arrays)
      upsertArray(doc, array)
    upsertProgram(doc, ANAS_MD_EVENT_HOOK)
    return { code: 'ok' }
  }))
}

/** The PROGRAM path the document carries, when it is one ANAS must never overwrite. */
function foreignProgram(doc: MdadmConfDoc): string | undefined {
  const existing = getProgram(doc)
  return existing !== undefined && existing !== ANAS_MD_EVENT_HOOK ? existing : undefined
}

/** The PROGRAM step for `installHook`: never overwrite a foreign hook. */
function installMutation(doc: MdadmConfDoc): Mutation {
  const foreign = foreignProgram(doc)
  if (foreign !== undefined)
    return { code: 'foreign', program: foreign }
  upsertProgram(doc, ANAS_MD_EVENT_HOOK)
  return { code: 'ok' }
}

/** The mdadm.conf operations. Every one takes the file's path; the owner never says an operator sentence. */
export interface MdadmConfOwner {
  read: (path: string) => Promise<MdadmDocRead>
  canTakePool: (path: string) => Promise<CanTakePool>
  pin: (executor: CommandExecutor, path: string, arrays: MdadmArrayPin[], opts?: ChangeOptions) => Promise<MdadmChange>
  unpin: (executor: CommandExecutor, path: string, uuids: string[], opts?: ChangeOptions) => Promise<MdadmChange>
  installHook: (executor: CommandExecutor, path: string, opts?: ChangeOptions) => Promise<MdadmChange>
  pinAndInstallHook: (executor: CommandExecutor, path: string, arrays: MdadmArrayPin[], opts?: ChangeOptions) => Promise<MdadmChange>
}

export const mdadmConf: MdadmConfOwner = { read, canTakePool, pin, unpin, installHook, pinAndInstallHook }
