import type { CreateSmbShareRequest, SmbGlobalConfig, SmbShare, UpdateSmbGlobalConfigRequest, UpdateSmbShareRequest } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { SelfServiceKeys, SmbSection } from '../parsers/smb-conf.js'
import { addMissingGrantParams, addShare, findIdentityReferences, getShare, parseSmbConf, quotedValidUsersEditRefused, recyclePurgeTargets, removeShare, serviceLineRanges, smbOtherConfiguration, smbSection, updateGlobal, updateShare } from '../parsers/smb-conf.js'
import { applyConfigChange } from './config-change.js'
import { readDerived, readItem } from './config-file-owner.js'
import { sha256 } from './config-writer.js'
import { why } from './error-word.js'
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
 *  - ONE revision for a stanza (`text.revision`, `text.globalRevision`): the
 *    route's doors and the owner's own `changed` check hash the very same
 *    lines, so the value a confirm was minted on is the value the write is
 *    checked against — under the writer's lock, on the text the writer holds;
 *  - reads that answer a precise code: `absent` is a state, and a section
 *    Samba knows but ANAS does not manage answers with its own `section`,
 *    never as gone;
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
 * What the change IS arrives as data (own.14 b): `create` takes the request
 * fields with the self-service keys the route resolved, `patch` takes them
 * with the route's grant predicate, `patchGlobal` the `[global]` fields. The
 * owner composes the bytes under the writer's lock after its own checks —
 * the quoted-list refusal answers `quoted-list` (the door says the sentence)
 * and the grant's companion lines follow `grantParams`. WHICH edits run a
 * grant stays the route's policy; how smb.conf says it is the owner's.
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

/** One section by name. `ok` can carry a pathless section; `absent` is the file holding no such section. */
export type ShareGet
  = | { code: 'ok', item: ShareItem }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

/** The shares a file holds, from ONE read: ok / absent / unreadable. No revisions: a change binds to `text.revision`. */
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

/**
 * What a create is asked to land: the validated request fields and the
 * self-service keys the route resolved (omitted or `null` per feature: not
 * written). The owner renders the stanza.
 */
export interface ShareCreate { fields: CreateSmbShareRequest, selfService?: SelfServiceKeys }

/** Does this edit run the share-path grant? The route's policy, as a predicate over the share before and after the change (null: the text holds no managed share to compare). */
export type GrantRuns = (before: SmbShare | null, after: SmbShare | null) => boolean

/**
 * What a patch is asked to land: the validated request fields, the
 * self-service keys the route resolved, and the route's grant predicate —
 * when it answers true the owner also writes the companion lines
 * (`inherit acls`, `create mask`, `directory mask`) the stanza lacks
 * (live proof 0.4.3 F2, re-proof RF1). Omitted predicate: no grant runs.
 */
export interface SharePatch { fields: UpdateSmbShareRequest, selfService?: SelfServiceKeys, grantParams?: GrantRuns }

/**
 * What a share change answered: one precise code. `before` is the item the
 * file held when the change applied (null for a create); `after` is the
 * owner's own read of the name after the write and reload — never the bytes
 * this job sent. The `[global]` verb answers its own union,
 * {@link GlobalChange}: nothing about `[global]` pretends to be a share item.
 */
export type ShareChange
  = | { code: 'written', before: ShareItem | null, after: ShareGet, reload: ReloadReport }
  /** The change produced the file's own text: nothing was written, no gate ran, nothing reloaded (own.5 d). */
    | { code: 'unchanged', item: ShareItem | null }
  /** create: the name slot is taken — the item's section says whether it is a share or a pathless section. */
    | { code: 'exists', item: ShareItem }
  /** patch/remove: no managed share under this name — `section` says which of absent or no-path the file holds, so the door can choose its sentence. */
    | { code: 'absent', section: Exclude<SmbSection, { code: 'share' }> }
  /** The revision the change was computed from is not the file's; nothing was written and the item is the file's own now. */
    | { code: 'changed', item: ShareItem }
  /** patch: the stanza's `valid users` is quoted and this change edits the list (own.5 c); nothing was written — the door says the sentence. */
    | { code: 'quoted-list' }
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
export type GlobalChange
  = | { code: 'written', reload: ReloadReport }
  /** The change produced the file's own text: nothing was written, no gate ran, nothing reloaded (own.5 d). */
    | { code: 'unchanged' }
  /** The revision the change was computed from is not the file's; nothing was written and `revision` is the `[global]` revision the file holds now. */
    | { code: 'changed', revision: string }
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
 * What the sequence itself can answer, as facts only: testparm's rejection,
 * the writer's own failures, the no-write (`unchanged`, `before` is what the
 * change would have replaced), and the landed write with what the reload
 * said. Each verb dresses these in its own shape — `written` and `unchanged`
 * differ between the share and the `[global]` union, everything else is the
 * same.
 */
type Fact
  = | { code: 'invalid', reason: string }
    | { code: 'unchanged', before: ShareItem | null }
    | { code: 'written', before: ShareItem | null, reload: ReloadReport }
    | { code: 'conflict' }
    | { code: 'backup-failed', backup: string, reason: string }
    | { code: 'write-failed', reason: string }

/**
 * What the transform decided on the text the writer handed it: the candidate
 * (with what it replaces), a {@link Fact} (unchanged, with nothing written),
 * or the verb's own answer (the slot facts `exists` / `absent`, `quoted-list`,
 * the `[global]` verb's `changed`) with nothing written.
 */
type Step<A>
  = | { text: string, before: ShareItem | null }
    | { fact: Fact }
    | { answer: A }

/**
 * The change sequence. `decide` runs on the text the config writer read under
 * its lock, so the owner's last-moment checks (taken, gone, moved) and its own
 * composition apply to the real current file; the `testparm -s` gate reads
 * the candidate BEFORE the writer commits it, so a rejection leaves the file's
 * bytes untouched. A change whose bytes would not move is `unchanged`:
 * nothing written, no gate, no reload (own.5 d). The reload runs ONLY when
 * the writer wrote; when it fails, the written text STAYS (the ruling at the
 * top) and `written.reload` carries the failed report. The sequence answers
 * {@link Fact}s; `settle` dresses the final fact in the verb's own union —
 * the share verbs read the name back, `[global]` has no slot to read back.
 */
async function writeAndReload<A>(
  executor: CommandExecutor,
  path: string,
  opts: ChangeOptions,
  decide: (current: string) => Step<A>,
  settle: (fact: Fact) => A | Promise<A>,
): Promise<A> {
  opts.onStep?.('writing')
  const applied = await applyConfigChange<ShareItem | null, A>(path, async (current) => {
    const step = decide(current)
    if ('answer' in step)
      return step
    if ('fact' in step)
      return { answer: await settle(step.fact) }
    const gate = await smbConfCandidateLoads(executor, path, step.text)
    if (!gate.ok)
      return { answer: await settle({ code: 'invalid', reason: gate.reason }) }
    return { text: step.text, carry: step.before }
  })
  // Any failure of the writer or of the gate's own workings (the file turned
  // into a directory, the parent went away, testparm could not be started, its
  // temp copy could not be written) answers itself through the shared catch:
  // nothing was written by an attempt that could not reach the rename, and
  // Samba never saw the text — so this is `write-failed`, never `invalid`.
  if (applied.code === 'answered')
    return applied.answer
  if (applied.code === 'same')
    return await settle({ code: 'unchanged', before: applied.carry })
  if (applied.code === 'wrote') {
    opts.onStep?.('reloading')
    // The text STAYS whether or not smbd took it (the ruling at the top): the
    // route says what survived from `written` with a not-ok reload.
    return await settle({ code: 'written', before: applied.carry, reload: await reload(executor) })
  }
  return await settle(applied)
}

/** The share verbs' settle: the fact dressed as a {@link ShareChange}, `written` carrying the owner's own read-back of the name. */
async function shareSettle(path: string, name: string, fact: Fact): Promise<ShareChange> {
  if (fact.code === 'written')
    return { code: 'written', before: fact.before, after: await get(path, name), reload: fact.reload }
  if (fact.code === 'unchanged')
    return { code: 'unchanged', item: fact.before }
  return fact
}

/** `[global]`'s settle: the fact dressed as a {@link GlobalChange} — `written` carries only the reload, `unchanged` carries nothing. */
function globalSettle(fact: Fact): GlobalChange {
  if (fact.code === 'written')
    return { code: 'written', reload: fact.reload }
  if (fact.code === 'unchanged')
    return { code: 'unchanged' }
  return fact
}

/**
 * The managed share as this text would hold it once the fields are laid over
 * it, read back without writing (own.14 b). One derivation: `preview` and
 * `patch` both go through the same `updateShare` composition.
 */
function preview(text: string, name: string, fields: UpdateSmbShareRequest): SmbShare | null {
  return getShare(updateShare(text, name, fields), name)
}

/** The shares this text holds — the same list GET /shares/smb answers from; a pathless section is not a share. */
const sharesIn = (text: string): SmbShare[] => parseSmbConf(text).shares

/** The `[global]` read-model of this text. */
const global = (text: string): SmbGlobalConfig => parseSmbConf(text).global

/** The shares the file holds, from ONE read (the exports `pathsOf` shape): ok / absent / unreadable, no revisions. */
async function sharesOf(path: string): Promise<SharesRead> {
  return readDerived(smbConfFile, path, text => ({ shares: sharesIn(text) }))
}

/**
 * One section by name (Samba's own lookup). `ok` answers the section as
 * `smbSection` answered it — a managed share, or a pathless section ANAS
 * does not manage (the file HOLDS that name; the read never says gone) —
 * with the revision a change binds to.
 */
async function get(path: string, name: string): Promise<ShareGet> {
  return readItem(smbConfFile, path, text => itemFor(text, name))
}

/** Add a share — the owner renders the stanza from the request fields and the resolved keys. `exists` when the name slot (a share OR a pathless section) is taken. */
async function create(
  executor: CommandExecutor,
  path: string,
  share: ShareCreate,
  opts: ChangeOptions = {},
): Promise<ShareChange> {
  const name = share.fields.name
  const found = await get(path, name)
  if (found.code === 'unreadable')
    return found
  if (found.code === 'ok')
    return { code: 'exists', item: found.item }
  return writeAndReload<ShareChange>(executor, path, opts, (current) => {
    // The last-moment backstop: a section for the name appeared while the
    // change waited — the file keeps its bytes.
    const now = itemFor(current, name)
    if (now !== null)
      return { answer: { code: 'exists', item: now } }
    return { text: addShare(current, share.fields, share.selfService), before: null }
  }, fact => shareSettle(path, name, fact))
}

/**
 * Change a managed share (own.14 b). Under the writer's lock and after the
 * owner's own checks, the owner runs what the route's callback ran before: the
 * quoted-list refusal on the current text (own.5 c — the door says the
 * sentence), the field and self-service composition, and the grant's companion
 * lines when `grantParams` says the edit runs a grant. `ifRevision` is checked
 * twice: on the first read and again under the config writer's lock, on the
 * text the writer actually holds — a stanza that moved while the change
 * waited answers `changed` with the item in the file now, and nothing is
 * written. "There" is a MANAGED share (own.5 c): a pathless section answers
 * `absent` with its section, the same fact the route's last-moment backstop
 * answered before this owner existed.
 */
async function patch(
  executor: CommandExecutor,
  path: string,
  name: string,
  change: SharePatch,
  opts: ChangeOptions = {},
): Promise<ShareChange> {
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
  return writeAndReload<ShareChange>(executor, path, opts, (current) => {
    const now = itemFor(current, name)
    if (now === null)
      return { answer: { code: 'absent', section: { code: 'absent' } } }
    if (now.section.code !== 'share')
      return { answer: { code: 'absent', section: now.section } }
    const late = changedUnless(now.revision, now, opts.ifRevision)
    if (late !== null)
      return { answer: late }
    // The quoted-list gate's last-moment twin: a list hand-quoted after the
    // route's recheck is refused here, on the text about to be rewritten,
    // never overwritten by the request's list.
    if (quotedValidUsersEditRefused(current, name, change.fields.validUsers))
      return { answer: { code: 'quoted-list' } }
    const next = updateShare(current, name, change.fields, change.selfService)
    // Which edits run a grant is the route's policy (`grantParams`); how
    // smb.conf says it is here: `inherit acls`, `create mask` and
    // `directory mask`, each only when the stanza does not set it under any
    // spelling (an operator's value stands).
    const composed = change.grantParams?.(getShare(current, name), getShare(next, name))
      ? addMissingGrantParams(next, name)
      : next
    if (composed === current)
      return { fact: { code: 'unchanged', before: now } }
    return { text: composed, before: now }
  }, fact => shareSettle(path, name, fact))
}

/**
 * Remove a managed share (`removeShare` — every section Samba merges into
 * the service). The same "there" and the same double revision check as
 * `patch`; no edit: the stanza goes as the parser removes it.
 */
async function remove(
  executor: CommandExecutor,
  path: string,
  name: string,
  opts: ChangeOptions = {},
): Promise<ShareChange> {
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
  return writeAndReload<ShareChange>(executor, path, opts, (current) => {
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
 * Change the `[global]` stanza (own.14 b: the owner composes the fields).
 * Its object is the stanza Samba merges under `[global]`, or its absence;
 * `ifRevision` is `globalRevision` of the text the confirm was bound to,
 * checked again under the writer's lock — a `changed` answer names the
 * `[global]` revision the file holds now. The verb answers
 * {@link GlobalChange}: No ShareItem spells `[global]`, so no answer carries
 * one, and a write is reported by its reload alone.
 */
async function patchGlobal(
  executor: CommandExecutor,
  path: string,
  fields: UpdateSmbGlobalConfigRequest,
  opts: ChangeOptions = {},
): Promise<GlobalChange> {
  const read = await smbConfFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const revision = globalRevision(text)
  if (!revisionHolds(revision, opts.ifRevision))
    return { code: 'changed', revision }
  return writeAndReload<GlobalChange>(executor, path, opts, (current) => {
    const late = globalRevision(current)
    if (!revisionHolds(late, opts.ifRevision))
      return { answer: { code: 'changed', revision: late } }
    const next = updateGlobal(current, fields)
    if (next === current)
      return { fact: { code: 'unchanged', before: null } }
    return { text: next, before: null }
  }, globalSettle)
}

/**
 * PURE views over text the caller already holds (own.14 b): what a text means,
 * answered on the text alone — no file, no lock, no side effect.
 * `revision`/`globalRevision` are the ONE derivations the route's doors bind
 * through, so a confirm and the owner's `changed` check never hash different
 * lines. A name that only forwards is the parser function itself (own.12 b).
 */
const textViews = {
  /** The shares this text holds, one per service Samba serves. */
  shares: sharesIn,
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
  /** The revision a share change binds to — the stanza's own lines, or null when the text holds no such share slot. */
  revision: stanzaRevision,
  /** The revision a `[global]` change binds to. */
  globalRevision,
  /** Must this edit be refused because the stanza's `valid users` list is quoted? */
  quotedListRefused: quotedValidUsersEditRefused,
  /** The share as this text would hold it after the fields are laid over it — what the grant will answer to, without writing. */
  preview,
}

/**
 * The smb.conf operations: the one read (`sharesOf`) and the four changes.
 * What a text MEANS is asked through {@link textViews}; what one share NAME or
 * RECORD answers lives with the record (services/smb-share.ts). The changes
 * take data, not callbacks: the owner composes the bytes under the writer's
 * lock, after its own checks, in the one sequence.
 */
export const smbShares = {
  /** The shares the file holds, from one read: ok / absent / unreadable. */
  sharesOf,
  /** Add a share: the request fields and the resolved self-service keys in, the owner renders the stanza. */
  create,
  /** Change a managed share: the request fields, the resolved keys and the route's grant predicate. */
  patch,
  /** Remove a managed share: the stanza goes as the parser removes it. */
  remove,
  /** Change the `[global]` stanza. */
  patchGlobal,
  /** The PURE views over text the caller already holds. */
  text: textViews,
}
