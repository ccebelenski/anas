import type { MountEntry } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { ReloadReport } from './service-reload.js'
import { sameConfigPath } from '@anas/shared'
import { addMount, addMountOption, addNewMount, ANAS_MARKER, carriesAutomount, carriesInlineSecret, cifsAuthToken, cifsCredentialTokenScan, directMountOptionArgs, disableMount, enableMount, getMount, hasExactLine, hasExactMountLine, hasMount, isCifs, isNfs, linesFor, mountAlreadyInFstab, mountLine, mountLines, mountOptionTokens, parseFstab, referencesPath, removeExactLine, removeExactMountLine, removeMount, removeMountLinesBySpec, replaceExactLine, replaceMount, serializeMountLine } from '../parsers/fstab.js'
import { backupPath, backupPathFor, ConfigBackupError, ConfigConflictError, editConfig, sha256, writableConfPath, writeFileAtomic } from './config-writer.js'
import { withFileLock } from './file-lock.js'
import { fstabFile } from './fstab-file.js'
import { runReload, SYSTEMCTL } from './service-reload.js'

/** Types a consumer's answers and inputs carry, re-exported so no consumer imports the parser for a type (own.12 c). */
export type { CifsCredentialTokens } from '../parsers/fstab.js'

export type { ReloadReport } from './service-reload.js'

/**
 * The /etc/fstab OWNER's operations (own.9, the second owned config file after
 * /etc/exports): the one place a caller asks what the file holds for a
 * mountpoint and the one place a change to its lines is made.
 *
 *  - ONE finder answers the item: the mountpoint's first line, that line's
 *    raw text, every 1-based line the mountpoint is on, and the revision a
 *    change is bound to (`mountItemFor`, built from the parser's own
 *    `mountLines`). `/mnt/a` and `/mnt/a/` are one mountpoint at every door,
 *    because the finder is the parser's.
 *  - a read, list and get that answer a precise code (`absent` is a state, an
 *    unreadable file is never an empty one).
 *  - the whole change sequence: the surgical write through the config writer
 *    (the last-moment existence, duplicate and revision checks run inside its
 *    lock), then the `systemctl daemon-reload` that makes systemd read the
 *    new line, then the item re-read from the file — never the bytes this
 *    job sent.
 *
 * The reload is the operator's ruling (2026-11-27): a reload that fails AFTER
 * the line was written leaves the line in place — the config is the state —
 * and answers `reload.ok: false`; nothing is restored and nothing is raised.
 * There is no baseline reload (daemon-reload validates nothing) and no way to
 * skip the reload on a write: writing and reloading are one act.
 *
 * Every operation answers a discriminated union on `code` and returns FACTS:
 * never an operator sentence (the route keeps those), never an exception for
 * an expected outcome. The writer's failures keep their own codes (conflict,
 * a backup that could not be written, a write that failed for any other
 * reason).
 */

/** One mountpoint as the file holds it, with the revision a change is bound to. */
export interface MountItem {
  /** The entry as the parser reads it, from the FIRST line for the mountpoint. */
  mount: MountEntry
  /** That first line's exact text. */
  raw: string
  /**
   * sha256 of every line the mountpoint is on, in file order, joined by `\n`.
   * A mountpoint on one line is its own text (`sha256(raw)`, the value
   * `fstabLineRevision` always gave); a mountpoint on several lines covers all
   * of them, so a change bound to it is bound to every one of them.
   */
  revision: string
  /** 1-based line number of every entry for the mountpoint; more than one means it is duplicated. */
  lines: number[]
}

/** Every mountpoint in the file. An absent file is `ok` with no items. */
export type MountsList
  = | { code: 'ok', items: MountItem[] }
    | { code: 'unreadable', path: string, reason: string }

/** One mountpoint, by path. */
export type MountGet
  = | { code: 'ok', item: MountItem }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

/**
 * A whole-file read: the text and every entry line in it (file order, a
 * mountpoint on several lines once per line); absent; or there and unreadable.
 * Distinct from {@link list}, which is one item per MOUNTPOINT: the readers
 * that need EVERY line ask this. Never throws.
 */
export type FstabRead
  = | { code: 'ok', text: string, entries: MountEntry[] }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

/** What a change answered: one precise code, and the mountpoint as the file holds it. */
export type MountChange
  = | {
    code: 'written'
    /**
     * The item as the writer held it under its lock just before the change;
     * null when there was none (a create) and for a remove by `spec` or `line`
     * (those targets remove what their own rule matches, which need not be the
     * mountpoint's first line — `before` is one line, not a rule's set).
     */
    before: MountItem | null
    /** The item re-read from the file after the write and the reload — never the bytes this job sent. */
    after: MountGet
    reload: ReloadReport
    /** How many lines the change took out: a remove's count, a move's old line, 0 for the others. */
    removedLines: number
  }
  | { code: 'unchanged', item: MountItem }
  | { code: 'exists', item: MountItem }
  | { code: 'absent' }
  | { code: 'duplicated', lines: number[] }
  | { code: 'changed', item: MountItem }
  | { code: 'conflict' }
  | { code: 'backup-failed', backup: string, reason: string }
  /** The writer failed for a reason of its own: nothing was written; `reason` is the error's message. */
  | { code: 'write-failed', reason: string }
  | { code: 'unreadable', path: string, reason: string }

/** The sequence's steps, told as NAMES — a caller says its own sentences. */
export type ChangeStep = 'writing' | 'reloading'

export interface ChangeOptions {
  /** The revision the change was computed from; a different one in the file answers `changed`. Omitted: not checked. */
  ifRevision?: string
  /** Told as the sequence advances: the write, then the reload. */
  onStep?: (step: ChangeStep) => void
}

/** Which lines a remove takes out: one mountpoint, one device at one path, or one exact line. */
export type RemoveTarget
  = | { by: 'mountpoint', mountpoint: string }
    | { by: 'spec', spec: string, mountpoint: string }
    | { by: 'line', entry: MountEntry }

/** What a backup scrub answered. */
export type ScrubResult
  = | { code: 'clean' }
    | { code: 'no-backup' }
    | { code: 'still-holds', reason: string }

/** A message from an error value, the way the sequence always reported one. */
function why(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** One `systemctl daemon-reload`: what it said (services/service-reload.ts). */
function reload(executor: CommandExecutor): Promise<ReloadReport> {
  return runReload(executor, SYSTEMCTL, ['daemon-reload'])
}

/**
 * The mountpoint's item, found ONCE by the parser's own finder (`mountLines`:
 * every entry line for the path, its number and its exact text). Null when no
 * line names it.
 */
export function mountItemFor(text: string, mountpoint: string): MountItem | null {
  const found = mountLines(text, mountpoint)
  const first = found[0]
  if (first === undefined)
    return null
  return {
    mount: first.entry,
    raw: first.raw,
    revision: sha256(found.map(line => line.raw).join('\n')),
    lines: found.map(line => line.line),
  }
}

/**
 * The `changed` answer when the revision the change was computed from is not
 * the item's: nothing is written and the caller gets the item the file holds
 * NOW. Null when the change may proceed (no revision was given, or it matches).
 */
function changedUnless(item: MountItem, ifRevision: string | undefined): MountChange | null {
  return ifRevision === undefined || ifRevision === item.revision ? null : { code: 'changed', item }
}

/** The `duplicated` answer when the mountpoint is on more than one line; null when it is on one. */
function duplicatedUnless(item: MountItem): MountChange | null {
  return item.lines.length > 1 ? { code: 'duplicated', lines: item.lines } : null
}

/** What the caller's decision on one text said: the text to write, or a value that refuses the change with nothing written. */
export type FstabDecision<R> = { text: string } | { refuse: R }

/** What one `edit` answered: fact codes only, the refusal carrying the caller's own value. */
export type FstabEdit<R>
  = | { code: 'written', reload: ReloadReport }
    | { code: 'unchanged' }
    | { code: 'refused', refusal: R }
    | { code: 'conflict' }
    | { code: 'backup-failed', backup: string, reason: string }
    | { code: 'write-failed', reason: string }
    | { code: 'unreadable', path: string, reason: string }

/** What the transform decided on the file it was handed: the new text, or an answer with nothing written. */
type Decision = { text: string } | { answer: MountChange }

/** Which items the change reports, and how many lines it took out. */
interface Scope {
  /** The mountpoint whose item `written.before` reports; null when no one line is "the one before" (a remove by spec or line). */
  before: string | null
  /** The mountpoint whose item `written.after` (and the `unchanged` item) reports. */
  after: string
  /** How many lines went, from the text before and after the edit. */
  removedLines: (before: string, after: string) => number
}

/** The lines removed between two documents: both editors only delete whole lines, so a line count is exact. */
function removedLineCount(before: string, after: string): number {
  return before.split('\n').length - after.split('\n').length
}

/**
 * What the lock-held attempt answered: `decided` is the caller's own answer for
 * a transform that wrote nothing; `nochange` is a transform whose text equals
 * the file's (the writer wrote nothing, no reload); `written` is a change on
 * disk and its one reload.
 */
type Attempt<R>
  = | { code: 'written', from: string, to: string, reload: ReloadReport }
    | { code: 'decided', outcome: R }
    | { code: 'nochange', text: string }
    | { code: 'conflict' }
    | { code: 'backup-failed', backup: string, reason: string }
    | { code: 'write-failed', reason: string }

/**
 * The one lock-held sequence every verb runs: `decide` receives the text the
 * config writer read under its lock, then the write and the one
 * `systemctl daemon-reload`. A transform that returns the file's own text wrote
 * nothing and is not reloaded. A `decide` that throws is the caller's bug: it
 * answers `write-failed` with the error's message, and nothing was written (the
 * transform threw before the writer could reach the rename).
 */
async function attempt<R>(
  executor: CommandExecutor,
  path: string,
  onStep: ((step: ChangeStep) => void) | undefined,
  decide: (current: string) => { text: string } | { outcome: R },
): Promise<Attempt<R>> {
  onStep?.('writing')
  let from = ''
  let to = ''
  let decided: R | null = null
  let wrote = false
  try {
    wrote = await editConfig(path, (current) => {
      const decision = decide(current)
      if ('outcome' in decision) {
        decided = decision.outcome
        return current
      }
      from = current
      to = decision.text
      return decision.text
    })
  }
  catch (err) {
    if (err instanceof ConfigConflictError)
      return { code: 'conflict' }
    if (err instanceof ConfigBackupError)
      return { code: 'backup-failed', backup: err.backup, reason: err.reason }
    // Any other failure of the writer (the file turned into a directory, the
    // parent went away or is not a directory) answers itself; nothing was
    // written by an attempt that could not reach the rename.
    return { code: 'write-failed', reason: why(err) }
  }
  // `decided` is assigned inside the transform above, which the compiler's
  // flow analysis does not follow across that call — re-assert its declared type.
  const outcome = decided as R | null
  if (outcome !== null)
    return { code: 'decided', outcome }
  if (!wrote)
    return { code: 'nochange', text: to }
  onStep?.('reloading')
  return { code: 'written', from, to, reload: await reload(executor) }
}

/**
 * The change sequence for a verb that edits ONE mountpoint's line. `decide`
 * runs on the text the config writer read under its lock, so the last-moment
 * checks and the edit itself apply to the real current file. Bytes that would
 * not move are `unchanged`: nothing written, no reload (own.9).
 */
async function writeAndReload(
  executor: CommandExecutor,
  path: string,
  scope: Scope,
  opts: ChangeOptions,
  decide: (current: string) => Decision,
): Promise<MountChange> {
  let before: MountItem | null = null
  const outcome = await attempt(executor, path, opts.onStep, (current): { text: string } | { outcome: MountChange } => {
    const decision = decide(current)
    if ('answer' in decision)
      return { outcome: decision.answer }
    before = scope.before === null ? null : mountItemFor(current, scope.before)
    return { text: decision.text }
  })
  switch (outcome.code) {
    case 'decided':
      return outcome.outcome
    case 'conflict':
    case 'backup-failed':
    case 'write-failed':
      return outcome
    case 'nochange': {
      // The transform ran, so its text is the text the writer compared; it
      // wrote only when that text was not the file's. The item is that text's own.
      const item = mountItemFor(outcome.text, scope.after)
      return item === null ? { code: 'absent' } : { code: 'unchanged', item }
    }
    case 'written':
      return {
        code: 'written',
        before,
        after: await get(path, scope.after),
        reload: outcome.reload,
        removedLines: scope.removedLines(outcome.from, outcome.to),
      }
  }
}

/**
 * Run the CALLER's decision on the text the config writer read under its lock,
 * then write it and reload. The verb for a change whose CONTENT is the
 * caller's own decision about several lines at once (which line stands for an
 * AHR pool); the single-mountpoint verbs (`create`, `replace`, ...) stay for
 * everything else. `refuse` writes nothing and hands the caller its own value
 * back; a text equal to the file's is `unchanged` with no reload.
 */
async function edit<R>(
  executor: CommandExecutor,
  path: string,
  decide: (current: string) => FstabDecision<R>,
  opts: { onStep?: (step: ChangeStep) => void } = {},
): Promise<FstabEdit<R>> {
  const read = await fstabFile.read(path)
  if (read.code === 'unreadable')
    return read
  const outcome = await attempt(executor, path, opts.onStep, (current): { text: string } | { outcome: R } => {
    const decision = decide(current)
    if ('refuse' in decision)
      return { outcome: decision.refuse }
    return { text: decision.text }
  })
  switch (outcome.code) {
    case 'decided':
      return { code: 'refused', refusal: outcome.outcome }
    case 'nochange':
      return { code: 'unchanged' }
    case 'written':
      return { code: 'written', reload: outcome.reload }
    case 'conflict':
    case 'backup-failed':
    case 'write-failed':
      return outcome
  }
}

/** Read `path` once: its text and every entry line in it; absent; or there and unreadable. Never throws. */
async function read(path: string): Promise<FstabRead> {
  const r = await fstabFile.read(path)
  if (r.code !== 'ok')
    return r
  return { code: 'ok', text: r.text, entries: parseFstab(r.text) }
}

/**
 * The exact line a mount is DISPLAYED from: the first entry line for
 * `mountpoint` that is not a `#` comment line (a legacy `#ANAS ` line is a
 * comment to every other reader of this file), or undefined. Built on the ONE
 * mountpoint scan, so it never derives a second time.
 */
function displayLine(text: string, mountpoint: string): string | undefined {
  return mountLines(text, mountpoint).find(found => !found.raw.startsWith('#'))?.raw
}

/** Every mountpoint in the file, one item per mountpoint, in file order. */
async function list(path: string): Promise<MountsList> {
  const read = await fstabFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const items: MountItem[] = []
  for (const entry of parseFstab(text)) {
    if (items.some(item => sameConfigPath(item.mount.mountpoint, entry.mountpoint)))
      continue
    const item = mountItemFor(text, entry.mountpoint)
    if (item !== null)
      items.push(item)
  }
  return { code: 'ok', items }
}

/** One mountpoint by path, every line it is on, and the revision a change binds to. */
async function get(path: string, mountpoint: string): Promise<MountGet> {
  const read = await fstabFile.read(path)
  if (read.code === 'unreadable')
    return read
  const item = mountItemFor(read.code === 'ok' ? read.text : '', mountpoint)
  return item === null ? { code: 'absent' } : { code: 'ok', item }
}

/** Add a mount: `exists` when the mountpoint already has a line. */
async function create(executor: CommandExecutor, path: string, entry: MountEntry, opts: ChangeOptions = {}): Promise<MountChange> {
  const read = await fstabFile.read(path)
  if (read.code === 'unreadable')
    return read
  const existing = mountItemFor(read.code === 'ok' ? read.text : '', entry.mountpoint)
  if (existing !== null)
    return { code: 'exists', item: existing }
  return writeAndReload(executor, path, { before: entry.mountpoint, after: entry.mountpoint, removedLines: () => 0 }, opts, (current) => {
    // The last-moment backstop: a line for the mountpoint appeared while the
    // change waited — the file keeps its bytes.
    const present = mountItemFor(current, entry.mountpoint)
    if (present !== null)
      return { answer: { code: 'exists', item: present } }
    return { text: addNewMount(current, entry) }
  })
}

/** What a change answers when its editor would leave the file's bytes alone. */
type NoChangeCode = 'unchanged' | 'absent'

/** The scope of a change that keeps the mountpoint on one line: the same item before and after, nothing taken out. */
function oneLine(mountpoint: string): Scope {
  return { before: mountpoint, after: mountpoint, removedLines: () => 0 }
}

/**
 * The change sequence shared by every verb that edits ONE mountpoint's line:
 * the file's first read, the item, the duplicate and revision checks, the
 * pre-write test that the editor would move any bytes, the same checks again
 * under the writer's lock, then the write and the reload. `key` is the
 * mountpoint the checks and the item are about; `edit` is the text surgery;
 * `noChange` says what "the editor moved nothing" means for this verb (a
 * remove's goal state is the line gone, so `absent`).
 */
async function editMountpoint(
  executor: CommandExecutor,
  path: string,
  key: string,
  scope: Scope,
  opts: ChangeOptions,
  noChange: NoChangeCode,
  edit: (text: string) => string,
): Promise<MountChange> {
  const read = await fstabFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const item = mountItemFor(text, key)
  if (item === null)
    return { code: 'absent' }
  const duplicated = duplicatedUnless(item)
  if (duplicated !== null)
    return duplicated
  const changed = changedUnless(item, opts.ifRevision)
  if (changed !== null)
    return changed
  if (edit(text) === text)
    return noChange === 'unchanged' ? { code: 'unchanged', item } : { code: 'absent' }
  return writeAndReload(executor, path, scope, opts, (current) => {
    const now = mountItemFor(current, key)
    if (now === null)
      return { answer: { code: 'absent' } }
    const dup = duplicatedUnless(now)
    if (dup !== null)
      return { answer: dup }
    const moved = changedUnless(now, opts.ifRevision)
    if (moved !== null)
      return { answer: moved }
    const next = edit(current)
    if (next === current)
      return { answer: noChange === 'unchanged' ? { code: 'unchanged', item: now } : { code: 'absent' } }
    return { text: next }
  })
}

/** Replace one mountpoint's line. */
function replace(executor: CommandExecutor, path: string, mountpoint: string, entry: MountEntry, opts: ChangeOptions = {}): Promise<MountChange> {
  return editMountpoint(executor, path, mountpoint, oneLine(mountpoint), opts, 'unchanged', text => replaceMount(text, mountpoint, entry))
}

/** Token surgery shared by enable and disable: the parser's editor, plus the answers every token verb gives first. */
function tokenChange(
  editor: (text: string, mountpoint: string) => string,
  executor: CommandExecutor,
  path: string,
  mountpoint: string,
  opts: ChangeOptions,
): Promise<MountChange> {
  return editMountpoint(executor, path, mountpoint, oneLine(mountpoint), opts, 'unchanged', text => editor(text, mountpoint))
}

/** Remove exactly what disable added. */
function enable(executor: CommandExecutor, path: string, mountpoint: string, opts: ChangeOptions = {}): Promise<MountChange> {
  return tokenChange(enableMount, executor, path, mountpoint, opts)
}

/** Append the disable tokens and park the automount. */
function disable(executor: CommandExecutor, path: string, mountpoint: string, opts: ChangeOptions = {}): Promise<MountChange> {
  return tokenChange(disableMount, executor, path, mountpoint, opts)
}

/** The parser's editor for one remove target — each keeps its own matching rule. */
function removeText(text: string, target: RemoveTarget): string {
  if (target.by === 'mountpoint')
    return removeMount(text, target.mountpoint)
  if (target.by === 'spec')
    return removeMountLinesBySpec(text, target.spec, target.mountpoint)
  return removeExactMountLine(text, target.entry)
}

/** The mountpoint a remove target is answered about. */
function targetMountpoint(target: RemoveTarget): string {
  return target.by === 'line' ? target.entry.mountpoint : target.mountpoint
}

/**
 * Remove lines by one of the parser's three identities. The mountpoint target
 * refuses a mountpoint on more than one line (its first-match editor would
 * leave the other line mounting it at boot) and removes that line. The spec
 * target removes EVERY line its own rule matches; the line target removes the
 * FIRST exact active match only (`removeExactMountLine`), so it may leave
 * another line for the mountpoint. A target that matches nothing is `absent`.
 */
async function remove(executor: CommandExecutor, path: string, target: RemoveTarget, opts: ChangeOptions = {}): Promise<MountChange> {
  if (target.by === 'mountpoint')
    return editMountpoint(executor, path, target.mountpoint, { before: target.mountpoint, after: target.mountpoint, removedLines: removedLineCount }, opts, 'absent', text => removeMount(text, target.mountpoint))
  const read = await fstabFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const mountpoint = targetMountpoint(target)
  if (removeText(text, target) === text)
    return { code: 'absent' }
  const item = mountItemFor(text, mountpoint)
  if (item === null)
    return { code: 'absent' }
  const changed = changedUnless(item, opts.ifRevision)
  if (changed !== null)
    return changed
  // No one line is "the one before" here: the spec/line rule decides, and its
  // first match may not be the mountpoint's first line.
  return writeAndReload(executor, path, { before: null, after: mountpoint, removedLines: removedLineCount }, opts, (current) => {
    const now = mountItemFor(current, mountpoint)
    if (now !== null) {
      const moved = changedUnless(now, opts.ifRevision)
      if (moved !== null)
        return { answer: moved }
    }
    const next = removeText(current, target)
    return next === current ? { answer: { code: 'absent' } } : { text: next }
  })
}

/** Add option tokens to the mountpoint's line; every token already there is `unchanged`. */
function addOptions(executor: CommandExecutor, path: string, mountpoint: string, tokens: string[], opts: ChangeOptions = {}): Promise<MountChange> {
  return editMountpoint(executor, path, mountpoint, oneLine(mountpoint), opts, 'unchanged', text => withTokens(text, mountpoint, tokens))
}

/** Every token applied in order; `addMountOption` leaves the text alone for one already present. */
function withTokens(text: string, mountpoint: string, tokens: string[]): string {
  return tokens.reduce((current, token) => addMountOption(current, mountpoint, token), text)
}

/**
 * Clear an inline secret out of the config writer's backup of the file
 * (beside the file's WRITE TARGET, the file as it was before the last edit).
 * When the backup still holds the line's old bytes or one of `secrets`, the
 * old line is replaced by `newRaw` (or dropped when null) through the writer's
 * own atomic helper; every other byte of the backup stays. The backup is the
 * writer's copy of this file, so the scrub holds the writer's own per-file
 * lock — the same write target, resolved by the one symlink rule.
 */
async function scrubBackup(path: string, oldRaw: string, newRaw: string | null, secrets: readonly string[]): Promise<ScrubResult> {
  // The backup and the lock are the WRITE TARGET's (the shared symlink rule):
  // a linked fstab's copy lives beside the file the writer edits.
  const target = await writableConfPath(path)
  if (target.code !== 'writable')
    return { code: 'still-holds', reason: `${path} could not be resolved to its write target (${target.reason})` }
  const bak = backupPath(target.path)
  return withFileLock(target.path, async (): Promise<ScrubResult> => {
    const read = await fstabFile.read(bak)
    if (read.code === 'absent')
      return { code: 'no-backup' }
    if (read.code === 'unreadable')
      return { code: 'still-holds', reason: read.reason }
    const holds = (t: string): boolean => hasExactLine(t, oldRaw) || secrets.some(secret => t.includes(secret))
    if (!holds(read.text))
      return { code: 'clean' }
    const next = newRaw === null ? removeExactLine(read.text, oldRaw) : replaceExactLine(read.text, oldRaw, newRaw)
    if (holds(next))
      return { code: 'still-holds', reason: `${bak} still holds the line or a secret of this edit after the replace` }
    try {
      await writeFileAtomic(bak, next)
    }
    catch (err) {
      return { code: 'still-holds', reason: why(err) }
    }
    return { code: 'clean' }
  })
}

/**
 * The /etc/fstab operations. Every one takes the file's path (the owner is not
 * yet bound to it: a later step binds every owner at once).
 *
 * The text questions and edits are reached here, not by importing the parser
 * (own.12 c): a name that only forwards is the parser function itself. The
 * entry helpers take a returned `MountEntry`; the text questions take text a
 * guard or this owner handed out.
 */
export const fstabMounts = {
  /** Read the whole file: its text and every entry line; absent; or unreadable. */
  read,
  list,
  get,
  /** Every entry line in this text, in file order (a mountpoint on several lines once per line). */
  entries: parseFstab,
  /** The entry for this mountpoint (the first line that names it), or undefined. */
  getMount,
  /** Is this mountpoint present in the text as an entry line? */
  hasMount,
  /** The first entry line for this mountpoint (raw text, entry, disabled flag), or undefined. */
  mountLine,
  /** Every 1-based line number the mountpoint is on — a disabled line counts too. */
  linesFor,
  /** The exact line a mount is DISPLAYED from: the first non-comment entry line for the mountpoint. */
  displayLine,
  /** Where a CIFS line's credential tokens sit, and which spellings mount.cifs does not honour. */
  cifsCredentialTokenScan,
  /** Does this text carry a live or parked automount on the mountpoint's line? */
  carriesAutomount,
  /** Does this text still reference the path (a credentials file another line names)? */
  referencesPath,
  /** Does this text hold an ACTIVE entry line whose serialized form is exactly `entry`'s? */
  hasExactMountLine,
  /** Is this an NFS fstype? */
  isNfs,
  /** Is this a CIFS fstype (`cifs`, `smb3`)? */
  isCifs,
  /** The `-o` argv fragment for a direct mount, or nothing when every token is userspace-only. */
  directMountOptionArgs,
  /** The option string for a direct mount of an entry. */
  mountOptionTokens,
  /** Does the entry carry a secret on its line? */
  carriesInlineSecret,
  /** The auth token a CIFS entry's option list carries (file, else lifted username, else `guest`). */
  cifsAuthToken,
  /** The canonical serialized line for an entry. */
  serializeMountLine,
  /** The `#ANAS ` legacy disable marker. */
  ANAS_MARKER,
  /** The sentence for a mountpoint that already has a line. */
  mountAlreadyInFstab,
  /** Append a new entry line, keeping every other byte. */
  addMount,
  /** Remove the mountpoint's line, keeping every other byte. */
  removeMount,
  create,
  replace,
  enable,
  disable,
  remove,
  addOptions,
  edit,
  scrubBackup,
  /** Where the writer's recovery copy for an edit of this path lives (the symlink rule's target). */
  backupPathFor,
}
