import type { SmbGlobalConfig, SmbShare } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { SmbSection } from '../parsers/smb-conf.js'
import { addMissingGrantParams, addShare, customVfsRefusal, findIdentityReferences, getShare, hasCustomVfsObjects, parseSmbConf, quotedValidUsersEditRefused, quotedValidUsersMessage, recyclePurgeTargets, removeShare, serviceLineRanges, smbOtherConfiguration, smbSection, smbSectionKey, smbSectionNameTakenMessage, smbSectionNoPathMessage, updateGlobal, updateShare } from '../parsers/smb-conf.js'
import { ConfigBackupError, ConfigConflictError, editConfig, sha256 } from './config-writer.js'
import { smbConfCandidateLoads, smbConfFile } from './smb-conf-file.js'

/** Types a consumer's answers and inputs carry, re-exported so no consumer imports the parser for a type (own.12 b). */
export type { IdentityRefHit, RecyclePurgeTarget, SelfServiceKeys, SmbSection } from '../parsers/smb-conf.js'

/** The sentence every destructive door says when smb.conf loads other configuration (own.5); operator-approved — do not reword. */
export { SMB_OTHER_CONFIG_WARNING } from '../parsers/smb-conf.js'

/**
 * The smb.conf OWNER's operations (own.10: the owner contract of own.8's
 * /etc/exports pilot, applied to Samba's config). routes/shares-smb.ts did
 * these by hand: it ran `editConfig` itself, the testparm gate inside its
 * transform, and `systemctl reload smbd` at four sites. The owner answers the
 * questions and performs the acts as one:
 *
 *  - ONE revision for a stanza (`revision`, `globalRevision`): the route's
 *    doors and the owner's own `changed` check hash the very same lines, so
 *    the value a confirm was minted on is the value the write is checked
 *    against — under the writer's lock, on the text the writer holds;
 *  - a read, list and get that answer a precise code: `absent` is a state,
 *    and a section Samba knows but ANAS does not manage answers with its own
 *    `section`, never as gone;
 *  - the whole change sequence: the surgical write through the config writer
 *    with the `testparm -s` gate on the candidate, the reload ONLY when the
 *    writer wrote, and `after` = the owner's own read of the stanza as the
 *    file now holds it.
 *
 * Ruled 2026-11-27 (made for /etc/fstab; this file follows it): when the
 * reload fails AFTER the write, the written text STAYS — nothing is
 * restored — and the answer carries the failed reload report, so the route
 * can surface what survived and the command to run. A save that changes
 * nothing writes nothing and reloads nothing (own.5 d).
 *
 * What the CONTENT of a share is stays with the caller: `edit` is the
 * route's pure text edit built from the owner's text edits and questions,
 * run under the writer's lock AFTER the owner's own checks.
 *
 * Every operation answers a discriminated union on `code` and returns FACTS:
 * never an operator sentence (the route keeps those; the testparm text the
 * owner carries is Samba's own output, passed on), never an exception for an
 * expected outcome — the owner does not throw. The writer's failures keep
 * their own codes; and a testparm that could not be STARTED, or a temp copy
 * that could not be written, is not Samba rejecting the text: it answers
 * `write-failed`, never `invalid`.
 */

/** `systemctl reload smbd` re-reads smb.conf (side effect of the write). */
const SYSTEMCTL = '/usr/bin/systemctl'

/**
 * What `globalRevision` hashes when the file holds no `[global]` section —
 * the spelling the route's global door has always bound, moved here unchanged
 * so one derivation answers everywhere (own.10).
 */
const NO_GLOBAL = '<no [global]>'

/**
 * One section as the file holds it, with the revision a change is bound to.
 * `section` is what `smbSection` answers for the name: a managed share, or a
 * section Samba knows that ANAS does not manage. `[global]` has no ShareItem
 * — SmbSection spells only share-addressed slots — so the `[global]` verb
 * answers its own union, {@link GlobalChange}.
 */
export interface ShareItem {
  section: SmbSection
  /** sha256 of the section's own raw text in the file (every merged section Samba reads under the name, in file order). */
  revision: string
}

/** Every share in the file. An absent file is `ok` with no items. */
export type SharesList
  = | { code: 'ok', items: ShareItem[] }
    | { code: 'unreadable', path: string, reason: string }

/** One section by name. `ok` can carry a pathless section; `absent` is the file holding no such section. */
export type ShareGet
  = | { code: 'ok', item: ShareItem }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

/** The shares a file holds, from ONE read: ok / absent / unreadable. Distinct from {@link SharesList}: no revisions. */
export type SharesRead
  = | { code: 'ok', shares: SmbShare[] }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

/** What `systemctl reload smbd` said. */
export interface ReloadReport {
  /** False when the command could not be started; `message` carries why. */
  ran: boolean
  /** The command's exit code was 0. */
  ok: boolean
  /** '' when it ran and exited 0; else its stderr trimmed, else the exit code's own note, else why it could not be started. */
  message: string
}

/** What the caller's edit decided on the text the writer holds: the new text, or its own last-moment refusal. */
export type Decision<R>
  = | { text: string }
    | { refuse: R }

/** The caller's pure text edit, run under the writer's lock after the owner's checks. */
export type ShareEdit<R> = (current: string, item: ShareItem | null) => Decision<R>

/**
 * What a share change answered: one precise code. `before` is the item the
 * file held when the edit applied (null for a create); `after` is the
 * owner's own read of the name after the write and reload — never the bytes
 * this job sent. The `[global]` verb answers its own union,
 * {@link GlobalChange}: nothing about `[global]` pretends to be a share item.
 */
export type ShareChange<R>
  = | { code: 'written', before: ShareItem | null, after: ShareGet, reload: ReloadReport }
  /** The edit produced the file's own text: nothing was written, no gate ran, nothing reloaded (own.5 d). */
    | { code: 'unchanged', item: ShareItem | null }
  /** create: the name slot is taken — the item's section says whether it is a share or a pathless section. */
    | { code: 'exists', item: ShareItem }
  /** replace/remove: no managed share under this name — `section` says which of absent or no-path the file holds, so the door can choose its sentence. */
    | { code: 'absent', section: Exclude<SmbSection, { code: 'share' }> }
  /** The revision the change was computed from is not the file's; nothing was written and the item is the file's own now. */
    | { code: 'changed', item: ShareItem }
  /** The caller's own last-moment check said no; nothing was written. */
    | { code: 'refused', refusal: R }
  /** testparm rejected the candidate; nothing was written; `reason` is Samba's own output. */
    | { code: 'invalid', reason: string }
    | { code: 'conflict' }
    | { code: 'backup-failed', backup: string, reason: string }
  /** The writer, the gate's temp copy or testparm itself failed to run: nothing was written; `reason` is the error's message — never Samba's rejection. */
    | { code: 'write-failed', reason: string }
    | { code: 'unreadable', path: string, reason: string }

/**
 * What the `[global]` verb answered: the same codes and the same facts a
 * share change carries where they exist, and no item field that could not be
 * filled. `[global]` has no ShareItem and is never absent (its absence from
 * the file is a state the verb accepts, bound through {@link globalRevision}
 * — {@link ShareChange}'s `absent` and `exists` are share-slot facts), so
 * `written` carries only the reload and `unchanged` carries nothing. `absent`
 * and null must never stand for "not modelled".
 */
export type GlobalChange<R>
  = | { code: 'written', reload: ReloadReport }
  /** The edit produced the file's own text: nothing was written, no gate ran, nothing reloaded (own.5 d). */
    | { code: 'unchanged' }
  /** The revision the change was computed from is not the file's; nothing was written and `revision` is the `[global]` revision the file holds now. */
    | { code: 'changed', revision: string }
  /** The caller's own last-moment check said no; nothing was written. */
    | { code: 'refused', refusal: R }
  /** testparm rejected the candidate; nothing was written; `reason` is Samba's own output. */
    | { code: 'invalid', reason: string }
    | { code: 'conflict' }
    | { code: 'backup-failed', backup: string, reason: string }
  /** The writer, the gate's temp copy or testparm itself failed to run: nothing was written; `reason` is the error's message — never Samba's rejection. */
    | { code: 'write-failed', reason: string }
    | { code: 'unreadable', path: string, reason: string }

export interface ChangeOptions {
  /** The revision the change was computed from; a different one in the file answers `changed`. Omitted: not checked. */
  ifRevision?: string
  /** Told as the sequence advances: the write (the gate runs within it) and the reload. */
  onStep?: (step: 'writing' | 'reloading') => void
}

/** A message from an error value, the way the sequence always reported one. */
function why(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** One `systemctl reload smbd`: what it said. A command that cannot run is answered, never raised. */
async function reload(executor: CommandExecutor): Promise<ReloadReport> {
  try {
    const r = await executor.exec(SYSTEMCTL, ['reload', 'smbd'])
    return {
      ran: true,
      ok: r.exitCode === 0,
      message: r.exitCode === 0 ? '' : r.stderr.trim() || `systemctl reload smbd exited with code ${r.exitCode}`,
    }
  }
  catch (err) {
    return { ran: false, ok: false, message: why(err) }
  }
}

/** sha256 over the lines of every span a section group occupies, each span joined and the spans joined in file order. */
function stanzaHash(text: string, ranges: { start: number, end: number }[]): string {
  const lines = text.split('\n')
  return sha256(ranges.map(r => lines.slice(r.start, r.end).join('\n')).join('\n'))
}

/**
 * The revision of a share-addressed slot: sha256 of the stanza's own lines
 * (header through one-before-next) — every section Samba reads under the
 * name, merged or left unavailable (H1) — or null when the file holds no
 * such share slot. `[global]` answers null here: the global service is not a
 * share (the same guard `smbSection` draws), and the `[global]` verb binds
 * `globalRevision` instead.
 */
function stanzaRevision(text: string, name: string): string | null {
  if (name.toLowerCase() === 'global')
    return null
  const ranges = serviceLineRanges(text, name)
  return ranges === null ? null : stanzaHash(text, ranges)
}

/**
 * The revision of the `[global]` stanza — every section Samba merges into it,
 * or, when the file holds no `[global]` section at all, the hash of
 * {@link NO_GLOBAL}: a confirm bound to a file without `[global]` refuses
 * (as `changed`) when one appears while the job waits, exactly as a stanza
 * edit refuses a hand edit.
 */
function globalRevision(text: string): string {
  const ranges = serviceLineRanges(text, 'global')
  return ranges === null ? sha256(NO_GLOBAL) : stanzaHash(text, ranges)
}

/** The section `name` addresses, with its revision; null when the file holds no such section. */
function itemFor(text: string, name: string): ShareItem | null {
  const section = smbSection(text, name)
  if (section.code === 'absent')
    return null
  const ranges = serviceLineRanges(text, name)
  if (ranges === null)
    return null
  return { section, revision: stanzaHash(text, ranges) }
}

/** Does the revision the change was computed from still match the file's own? */
function revisionHolds(revision: string, ifRevision: string | undefined): boolean {
  return ifRevision === undefined || ifRevision === revision
}

/**
 * The `changed` answer when the revision the change was computed from is not
 * the current one: nothing is written and the caller gets the item the file
 * holds NOW. Null when the change may proceed (no revision was given, or it
 * still matches).
 */
function changedUnless(revision: string, item: ShareItem, ifRevision: string | undefined): { code: 'changed', item: ShareItem } | null {
  return revisionHolds(revision, ifRevision) ? null : { code: 'changed', item }
}

/**
 * What the sequence itself can answer, as facts only: the caller's refusal
 * (identical in both change unions), testparm's rejection, the writer's own
 * failures, the no-write (`unchanged`, `before` is what the edit would have
 * replaced), and the landed write with what the reload said. Each verb dresses
 * these in its own shape — `written` and `unchanged` differ between the share
 * and the `[global]` union, everything else is the same.
 */
type Fact<R>
  = | { code: 'refused', refusal: R }
    | { code: 'invalid', reason: string }
    | { code: 'unchanged', before: ShareItem | null }
    | { code: 'written', before: ShareItem | null, reload: ReloadReport }
    | { code: 'conflict' }
    | { code: 'backup-failed', backup: string, reason: string }
    | { code: 'write-failed', reason: string }

/**
 * What the transform decided on the text the writer handed it: the candidate
 * (with what it replaces), a {@link Fact} (refused / unchanged, with nothing
 * written), or the verb's own answer (the slot facts `exists` / `absent`, the
 * `[global]` verb's `changed`) with nothing written.
 */
type Step<R, A>
  = | { text: string, before: ShareItem | null }
    | { fact: Fact<R> }
    | { answer: A }

/**
 * The change sequence. `decide` runs on the text the config writer read under
 * its lock, so the owner's last-moment checks (taken, gone, moved) and the
 * caller's edit apply to the real current file; the `testparm -s` gate reads
 * the candidate BEFORE the writer commits it, so a rejection leaves the file's
 * bytes untouched. A change whose bytes would not move is `unchanged`:
 * nothing written, no gate, no reload (own.5 d). The reload runs ONLY when
 * the writer wrote; when it fails, the written text STAYS (the ruling at the
 * top) and `written.reload` carries the failed report. The sequence answers
 * {@link Fact}s; `settle` dresses the final fact in the verb's own union —
 * the share verbs read the name back, `[global]` has no slot to read back.
 */
async function writeAndReload<R, A>(
  executor: CommandExecutor,
  path: string,
  opts: ChangeOptions,
  decide: (current: string) => Step<R, A>,
  settle: (fact: Fact<R>) => A | Promise<A>,
): Promise<A> {
  opts.onStep?.('writing')
  let before: ShareItem | null = null
  let fact: Fact<R> | null = null
  let answer: A | null = null
  let wrote = false
  try {
    wrote = await editConfig(path, async (current) => {
      const step = decide(current)
      if ('answer' in step) {
        answer = step.answer
        return current
      }
      if ('fact' in step) {
        fact = step.fact
        return current
      }
      const gate = await smbConfCandidateLoads(executor, path, step.text)
      if (!gate.ok) {
        fact = { code: 'invalid', reason: gate.reason }
        return current
      }
      before = step.before
      return step.text
    })
  }
  catch (err) {
    if (err instanceof ConfigConflictError)
      return await settle({ code: 'conflict' })
    if (err instanceof ConfigBackupError)
      return await settle({ code: 'backup-failed', backup: err.backup, reason: err.reason })
    // Any other failure of the writer or of the gate's own workings (the file
    // turned into a directory, the parent went away, testparm could not be
    // started, its temp copy could not be written) answers itself; nothing
    // was written by an attempt that could not reach the rename, and Samba
    // never saw the text — so this is `write-failed`, never `invalid`.
    return await settle({ code: 'write-failed', reason: why(err) })
  }
  if (answer !== null)
    return answer
  if (fact !== null)
    return await settle(fact)
  // The transform ran and answered nothing, so the candidate differed from
  // the file's text; a `false` here means the writer still wrote nothing.
  if (!wrote)
    return await settle({ code: 'unchanged', before })

  opts.onStep?.('reloading')
  const report = await reload(executor)
  // The text STAYS whether or not smbd took it (the ruling at the top): the
  // route says what survived from `written` with a not-ok reload.
  return await settle({ code: 'written', before, reload: report })
}

/** The share verbs' settle: the fact dressed as a {@link ShareChange}, `written` carrying the owner's own read-back of the name. */
async function shareSettle<R>(path: string, name: string, fact: Fact<R>): Promise<ShareChange<R>> {
  if (fact.code === 'written')
    return { code: 'written', before: fact.before, after: await get(path, name), reload: fact.reload }
  if (fact.code === 'unchanged')
    return { code: 'unchanged', item: fact.before }
  return fact
}

/** `[global]`'s settle: the fact dressed as a {@link GlobalChange} — `written` carries only the reload, `unchanged` carries nothing. */
function globalSettle<R>(fact: Fact<R>): GlobalChange<R> {
  if (fact.code === 'written')
    return { code: 'written', reload: fact.reload }
  if (fact.code === 'unchanged')
    return { code: 'unchanged' }
  return fact
}

/** The shares this text holds — the same list GET /shares/smb answers from; a pathless section is not a share. */
const sharesIn = (text: string): SmbShare[] => parseSmbConf(text).shares

/** The `[global]` read-model of this text. */
const global = (text: string): SmbGlobalConfig => parseSmbConf(text).global

/** The shares the file holds, from ONE read (the exports `pathsOf` shape); ask this rather than {@link list}, whose items carry revisions. */
async function sharesOf(path: string): Promise<SharesRead> {
  const read = await smbConfFile.read(path)
  if (read.code === 'unreadable')
    return read
  if (read.code === 'absent')
    return { code: 'absent' }
  return { code: 'ok', shares: sharesIn(read.text) }
}

/**
 * Every share in the file, one item per share, in file order. The lister is
 * the owner's own `sharesIn` — the very list GET /shares/smb answers from — so
 * the owner's list and the route's list can never disagree; a pathless section
 * is not a share and is not listed (doors that address it by name ask `get`,
 * which answers its section).
 */
async function list(path: string): Promise<SharesList> {
  const read = await smbConfFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const items: ShareItem[] = []
  for (const share of sharesIn(text)) {
    const item = itemFor(text, share.name)
    if (item !== null)
      items.push(item)
  }
  return { code: 'ok', items }
}

/**
 * One section by name (Samba's own lookup). `ok` answers the section as
 * `smbSection` answered it — a managed share, or a pathless section ANAS
 * does not manage (the file HOLDS that name; the read never says gone) —
 * with the revision a change binds to.
 */
async function get(path: string, name: string): Promise<ShareGet> {
  const read = await smbConfFile.read(path)
  if (read.code === 'unreadable')
    return read
  const item = itemFor(read.code === 'ok' ? read.text : '', name)
  return item === null ? { code: 'absent' } : { code: 'ok', item }
}

/** Add a share: `exists` when the name slot (a share OR a pathless section) is taken. */
async function create<R>(
  executor: CommandExecutor,
  path: string,
  name: string,
  edit: ShareEdit<R>,
  opts: ChangeOptions = {},
): Promise<ShareChange<R>> {
  const found = await get(path, name)
  if (found.code === 'unreadable')
    return found
  if (found.code === 'ok')
    return { code: 'exists', item: found.item }
  return writeAndReload<R, ShareChange<R>>(executor, path, opts, (current) => {
    // The last-moment backstop: a section for the name appeared while the
    // change waited — the file keeps its bytes.
    const now = itemFor(current, name)
    if (now !== null)
      return { answer: { code: 'exists', item: now } }
    const decision = edit(current, null)
    if ('refuse' in decision)
      return { fact: { code: 'refused', refusal: decision.refuse } }
    if (decision.text === current)
      return { fact: { code: 'unchanged', before: null } }
    return { text: decision.text, before: null }
  }, fact => shareSettle(path, name, fact))
}

/**
 * Replace a managed share with the caller's edit. `ifRevision` is checked
 * twice: on the first read and again under the config writer's lock, on the
 * text the writer actually holds — a stanza that moved while the change
 * waited answers `changed` with the item in the file now, and nothing is
 * written. "There" is a MANAGED share (own.5 c): a pathless section answers
 * `absent` with its section, the same fact the route's last-moment backstop
 * answered before this owner existed.
 */
async function replace<R>(
  executor: CommandExecutor,
  path: string,
  name: string,
  edit: ShareEdit<R>,
  opts: ChangeOptions = {},
): Promise<ShareChange<R>> {
  const read = await smbConfFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const found = itemFor(text, name)
  if (found === null)
    return { code: 'absent', section: { code: 'absent' } }
  if (found.section.code !== 'share')
    return { code: 'absent', section: found.section }
  const moved = changedUnless(found.revision, found, opts.ifRevision)
  if (moved !== null)
    return moved
  return writeAndReload<R, ShareChange<R>>(executor, path, opts, (current) => {
    const now = itemFor(current, name)
    if (now === null)
      return { answer: { code: 'absent', section: { code: 'absent' } } }
    if (now.section.code !== 'share')
      return { answer: { code: 'absent', section: now.section } }
    const late = changedUnless(now.revision, now, opts.ifRevision)
    if (late !== null)
      return { answer: late }
    const decision = edit(current, now)
    if ('refuse' in decision)
      return { fact: { code: 'refused', refusal: decision.refuse } }
    if (decision.text === current)
      return { fact: { code: 'unchanged', before: now } }
    return { text: decision.text, before: now }
  }, fact => shareSettle(path, name, fact))
}

/**
 * Remove a managed share (`removeShare` — every section Samba merges into
 * the service). The same "there" and the same double revision check as
 * `replace`; no edit: the stanza goes as the parser removes it.
 */
async function remove(
  executor: CommandExecutor,
  path: string,
  name: string,
  opts: ChangeOptions = {},
): Promise<ShareChange<never>> {
  const read = await smbConfFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const found = itemFor(text, name)
  if (found === null)
    return { code: 'absent', section: { code: 'absent' } }
  if (found.section.code !== 'share')
    return { code: 'absent', section: found.section }
  const moved = changedUnless(found.revision, found, opts.ifRevision)
  if (moved !== null)
    return moved
  return writeAndReload<never, ShareChange<never>>(executor, path, opts, (current) => {
    const now = itemFor(current, name)
    if (now === null)
      return { answer: { code: 'absent', section: { code: 'absent' } } }
    if (now.section.code !== 'share')
      return { answer: { code: 'absent', section: now.section } }
    const late = changedUnless(now.revision, now, opts.ifRevision)
    if (late !== null)
      return { answer: late }
    return { text: removeShare(current, name), before: now }
  }, fact => shareSettle(path, name, fact))
}

/**
 * Replace the `[global]` stanza with the caller's edit. Its object is the
 * stanza Samba merges under `[global]`, or its absence; `ifRevision` is
 * `globalRevision` of the text the confirm was bound to, checked again under
 * the writer's lock — a `changed` answer names the `[global]` revision the
 * file holds now. The verb answers {@link GlobalChange}: No ShareItem spells
 * `[global]`, so no answer carries one, and a write is reported by its reload
 * alone.
 */
async function replaceGlobal<R>(
  executor: CommandExecutor,
  path: string,
  edit: ShareEdit<R>,
  opts: ChangeOptions = {},
): Promise<GlobalChange<R>> {
  const read = await smbConfFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const revision = globalRevision(text)
  if (!revisionHolds(revision, opts.ifRevision))
    return { code: 'changed', revision }
  return writeAndReload<R, GlobalChange<R>>(executor, path, opts, (current) => {
    const late = globalRevision(current)
    if (!revisionHolds(late, opts.ifRevision))
      return { answer: { code: 'changed', revision: late } }
    const decision = edit(current, null)
    if ('refuse' in decision)
      return { fact: { code: 'refused', refusal: decision.refuse } }
    if (decision.text === current)
      return { fact: { code: 'unchanged', before: null } }
    return { text: decision.text, before: null }
  }, globalSettle)
}

/**
 * The smb.conf operations. `revision`/`globalRevision` are the ONE derivations
 * the route's doors bind through, so a confirm and the owner's `changed` check
 * never hash different lines. Text questions and edits are reached here, not
 * by importing the parser (own.12 b): a name that only forwards is the parser
 * function itself.
 */
export const smbShares = {
  revision: stanzaRevision,
  globalRevision,
  list,
  get,
  /** The shares the file holds, from one read: ok / absent / unreadable. */
  sharesOf,
  /** The shares this text holds, one per service Samba serves. */
  sharesIn,
  /** What this text holds under this name: a managed share, a pathless section, or nothing. */
  section: smbSection,
  /** The managed share this text holds under this name, or null. */
  share: getShare,
  /** The `[global]` read-model of this text. */
  global,
  /** The directives in this text that make Samba load configuration ANAS does not read. */
  otherConfiguration: smbOtherConfiguration,
  /** Every (share, parameter) pair in this text that names the account. */
  identityReferences: findIdentityReferences,
  /** Every recycle-purge candidate this text holds. */
  recycleTargets: recyclePurgeTargets,
  sectionKey: smbSectionKey,
  hasCustomVfsObjects,
  /** The custom-`vfs objects` refusal sentence. */
  customVfsRefusal,
  /** Must this edit be refused because the stanza's `valid users` list is quoted? */
  quotedListRefused: quotedValidUsersEditRefused,
  /** The quoted-account-list refusal sentence. */
  quotedListMessage: quotedValidUsersMessage,
  /** The sentence for a section of this name that has no path. */
  noPathMessage: smbSectionNoPathMessage,
  /** The sentence for a create onto a name a pathless section holds. */
  nameTakenMessage: smbSectionNameTakenMessage,
  addShare,
  updateShare,
  addMissingGrantParams,
  updateGlobal,
  create,
  replace,
  remove,
  replaceGlobal,
}
