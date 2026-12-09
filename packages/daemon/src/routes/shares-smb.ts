import type { ShareAccessGrantRequest, ShareAccessGrantResult, SmbConnection, SmbGlobalConfig, SmbShare, SmbShareDetail } from '@anas/shared'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { CommandExecutor } from '../executor/types.js'
import type { JobContext, JobQueue } from '../jobs/queue.js'
import type { ConfirmStore } from '../safety/confirm.js'
import type { GuardPass, GuardSpec, ObjectView, Refusal } from '../safety/guard.js'
import type { AccessObject, AccessService, GrantShare } from '../services/access.js'
import type { SharePathDoor } from '../services/share-path.js'
import type { Decision, GlobalChange, SelfServiceKeys, ShareChange, SmbSection } from '../services/smb-conf-owner.js'
import type { SnapshotScheduleStore } from '../services/snapshot-schedule-units.js'
import { CreateSmbShareRequest, isSmbSharePath, ShareName, SMB_SHARE_PATH_MSG, UpdateSmbGlobalConfigRequest, UpdateSmbShareRequest } from '@anas/shared'
import { parseSmbStatusJson, parseSmbStatusText } from '../parsers/smbstatus.js'
import { guardCheck, guardConfirm, guarded, GuardRefusalError, reverify, revisionChangedRefusal, sendRefusal, smbShareClaim } from '../safety/guard.js'
import { createAccessService, SET_ACCESS_PRESENTATION_ONLY, signedAccessRequest } from '../services/access.js'
import { ConfigFileUnreadableError } from '../services/config-file-owner.js'
import { ConfigBackupError } from '../services/config-writer.js'
import { loadPveFootprint } from '../services/pve-footprint.js'
import { checkSharePaths, isSambaTemplatedPath, sharePathFields, sharePathLinkRefusal, sharePathVerdictRefusal } from '../services/share-path.js'
import { enablingSelfService, ensureAhrSnapshotsMount, resolveSelfService, shareAvailableBytes, touchesSelfService } from '../services/share-selfservice.js'
import { smbConfFile } from '../services/smb-conf-file.js'
import { smbShares } from '../services/smb-conf-owner.js'
import { requireIdentity } from './identity.js'
import { shareAccessHandlers } from './share-access.js'

const SMBSTATUS = '/usr/bin/smbstatus'

export interface SmbShareRouteOptions {
  executor: CommandExecutor
  jobQueue: JobQueue
  confirmStore: ConfirmStore
  /** Absolute path to smb.conf (config IS the API — Principle 13). */
  smbConfPath: string
  /** /etc/fstab — the AHR `@snapshots` mounts Previous Versions writes (smbsvc.1). */
  fstabPath: string
  /** systemd unit dir — the snapshot schedule store the bucket is picked from. */
  systemdDir: string
  /** The server's one snapshot schedule store (own.13 2a fold); absent (a test alone), built from `systemdDir`. */
  scheduleStore?: SnapshotScheduleStore
  /** The ONE permissions writer (access.1) — the share-path grant and the row's editor. */
  accessService?: AccessService
  /** The server's resolved mdadm.conf path — the self-service AHR read asks the same file. */
  mdadmConfPath?: string
}

/**
 * Did an edit change anything the share-path grant answers to (access.1)?
 * The principal SET (order is not a change), the guest flag, the read-only
 * flag (it sets the level), or the path itself.
 */
export function grantRelevantChange(before: SmbShare, after: SmbShare): boolean {
  const a = new Set(before.validUsers)
  const b = new Set(after.validUsers)
  const samePrincipals = a.size === b.size && [...a].every(v => b.has(v))
  return !samePrincipals
    || before.guestOk !== after.guestOk
    || before.readOnly !== after.readOnly
    || before.path !== after.path
}

/**
 * Does an edit run the share-path grant? Only when it asks for one, and then
 * only when something the grant answers to changed or "apply to existing
 * files" was asked for (an unreadable stanza before the write runs it). The
 * same rule decides the companion edit (`inherit acls`, `create mask`,
 * `directory mask`), so a stanza gains those lines exactly when a grant runs
 * on it.
 */
export function editRunsGrant(grant: ShareAccessGrantRequest | undefined, before: SmbShare | null, after: SmbShare | null): boolean {
  if (!grant)
    return false
  if (grant.applyToExisting === true || !before || !after)
    return true
  return grantRelevantChange(before, after)
}

export async function smbShareRoutes(
  server: FastifyInstance,
  opts: SmbShareRouteOptions,
) {
  const { executor, jobQueue, confirmStore, smbConfPath, fstabPath, systemdDir, scheduleStore, mdadmConfPath } = opts
  const access = opts.accessService ?? createAccessService({ executor, fstabPath, mdadmConfPath })
  const shareAccess = shareAccessHandlers({ access, jobQueue, confirmStore })

  /**
   * The share-path grant inside a share job (access.1): the editor with the
   * form pre-filled from the share's EFFECTIVE stanza (read back after the
   * write, so defaults are what smb.conf says, not what the request omitted).
   * Never fails the job — the outcome rides on the result.
   */
  async function grantFor(share: SmbShare, grant: ShareAccessGrantRequest, updateProgress: (msg: string) => void, recursiveConfirmed: boolean, ctx?: JobContext): Promise<ShareAccessGrantResult> {
    return access.grantOnSharePath(share.path, share, grant.applyToExisting === true, updateProgress, { recursiveConfirmed, ctx })
  }

  /**
   * A share grant bound (cr.43 step 5) to cr.37's revision-bound access spec:
   * the plan the job will run is prepared HERE, the spec carries the ACL
   * revision the composition read, the recursive confirm signs the whole
   * normalised grant request plus that revision (guardConfirm's bound
   * signature), and the job re-verifies it before its first write — a moved
   * ACL fails the job STATE_CHANGED with no setfacl, chown or chmod argv run.
   * The access spec's lock claims ride on the job beside the share's own.
   */
  interface BoundGrant {
    spec: GuardSpec<AccessObject>
    pass: GuardPass<AccessObject>
    /** The plan would rewrite the tree, and the recursive confirm passed. */
    recursive: boolean
  }

  /**
   * Bind the grant at the route: prepare it (the same gates, composition and
   * plan the job runs) and pass it through the access spec's route door.
   * The recursive confirm — when the plan rewrites the tree — is asked AFTER
   * every refusal, as on the editor's door: a grant that would be refused or
   * would do nothing has nothing to confirm. `sent` = the confirm's 409 went
   * out. `bound` is null when the grant is NOT bound to a revision: it will
   * not run (the preparation finished refused/nothing), or its door refused
   * in the instant after the prepare — either way the job's own re-prepare
   * carries that outcome on the share's result, because a grant refusal
   * never refuses the share (the share-door contract, access.1).
   */
  async function bindGrant(
    path: string,
    share: GrantShare,
    applyToExisting: boolean,
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{ sent: true } | { bound: BoundGrant | null }> {
    const prepared = await access.prepareShareGrant(path, share, applyToExisting)
    if ('done' in prepared)
      return { bound: null }
    const spec = access.setAccessGuardSpec({
      what: `Share path '${path}'`,
      address: { path },
      req: prepared.plan.req,
      resolve: async () => ({ ok: true, value: await access.resolveShareTarget(path) }),
    })
    const pass = await guardCheck(spec)
    if ('refusal' in pass)
      return { bound: null }
    if (prepared.plan.recursive) {
      const confirm = await access.recursiveConfirm(prepared.plan.target, { named: prepared.plan.hasNamed, walk: prepared.plan.walk })
      if (!guardConfirm(confirmStore, request, reply, spec, pass, {
        validated: { path, ...signedAccessRequest(prepared.plan.req) },
        address: ['path'],
        presentationOnly: SET_ACCESS_PRESENTATION_ONLY,
        message: confirm.message,
        warnings: confirm.warnings,
      })) {
        return { sent: true }
      }
    }
    return { bound: { spec, pass, recursive: prepared.plan.recursive } }
  }

  /** Read smb.conf fresh every time (P.11); the owner decides absent vs unreadable. */
  async function smbConfText(): Promise<string> {
    return smbConfFile.readAbsentAsEmpty(smbConfPath)
  }

  // --- The share guard specs (story cr.43, WAVE3-DESIGN §2.5/§3.3, ruling (j))
  //
  // One spec per verb, both doors: the route answers a refusal in the request,
  // the job re-reads smb.conf and refuses again before it writes — item 1
  // (vanished share) included. The reads never return null: what the name
  // addresses lives in the per-verb existence gate, which asks the owner's
  // `section` once (own.5 c) — PUT answers 404 when the stanza is gone and when a
  // pathless section cannot be edited into a share; DELETE answers 404 when
  // there is no managed stanza to remove.
  //
  // A vanished update fails the JOB with NOT_FOUND, not success and not a
  // false STATE_CHANGED: reverify checks the revision BEFORE the gates, and a
  // throwing revision getter is the settled mechanism — so the update and
  // remove specs' revision throws the gate's own NOT_FOUND when the stanza is
  // gone. (The route door never reaches it: guardCheck runs the gates first.)

  interface SmbShareObject { name: string, text: string }

  const shareNotFound = (name: string): Refusal =>
    ({ status: 404, code: 'NOT_FOUND', message: `SMB share '${name}' not found` })

  /**
   * The 404 of a door that addressed a share by name and found no managed
   * one (own.5 c): absence keeps the not-found sentence; a section without a
   * path names itself as unmanaged, with the name as it is written.
   */
  const shareMissingRefusal = (section: Exclude<SmbSection, { code: 'share' }>, name: string): Refusal =>
    section.code === 'no-path'
      ? ({ status: 404, code: 'NOT_FOUND', message: smbShares.noPathMessage(section.name) })
      : shareNotFound(name)

  /** How every message of this file names a share object (the view's own `what`). */
  const shareWhat = (name: string): string => `SMB share '${name}'`

  /**
   * The revision a share edit binds to (own.10): the OWNER's stanza hash —
   * one derivation, so a confirm and the owner's `changed` check can never
   * hash different lines — or the gate's own NOT_FOUND when the stanza is
   * gone. The update spec and the remove spec bind the same value: a remove
   * whose section was hand-edited between the confirm and the job answers
   * STATE_CHANGED and removes nothing (ruled with this job).
   */
  const smbBoundRevision = (name: string) => async (o: SmbShareObject): Promise<string> => {
    const revision = smbShares.revision(o.text, name)
    if (revision === null)
      throw new GuardRefusalError(shareNotFound(name))
    return revision
  }

  function smbShareView(name: string): ObjectView<SmbShareObject> {
    return {
      what: shareWhat(name),
      read: async reads => ({ name, text: await reads.once('smbConf', () => smbConfText()) }),
      id: async () => ({ share: name }),
      unbound: part => part === 'revision'
        ? `Could not read SMB share '${name}' from smb.conf — refusing an edit that cannot be bound to it`
        : `Could not read SMB share '${name}' — refusing`,
    }
  }

  /**
   * cr3.shares L7 (ruling (j)): the PVE share-path claim as a guard gate, so
   * the job asks it again before it writes — a storage that came to claim
   * the path while the job waited refuses there, not only at the route.
   */
  const sharePathGate = (path: string) => async (): Promise<Refusal | null> => sharePathRefusal(path, 'smb-create')

  /** The quoted-account-list refusal, one shape for the gate and the job's last-moment check. */
  const quotedListRefusal = (name: string): Refusal =>
    ({ status: 400, code: 'VALIDATION_ERROR', message: smbShares.quotedListMessage(name) })

  function smbUpdateGuardSpec(name: string, movedPath?: string, validUsers?: readonly string[]): GuardSpec<SmbShareObject> {
    return {
      operation: 'smb.config.set',
      object: {
        ...smbShareView(name),
        // Vanished between confirmation and job: the job fails with the same
        // NOT_FOUND the route answers, not with STATE_CHANGED for a line the
        // request was never computed from.
        revision: smbBoundRevision(name),
      },
      gates: [
        async (o) => {
          const section = smbShares.section(o.text, name)
          return section.code === 'share' ? null : shareMissingRefusal(section, name)
        },
        // own.5 c (operator decision 2026-11-26): a `valid users` written with
        // quotes is not edited — re-joining the read model's fragments would
        // silently change whom the list admits. The same status and code as
        // the custom-`vfs objects` refusal: both say "ANAS does not edit this
        // part of the stanza". No confirm rides past it.
        async o => (smbShares.quotedListRefused(o.text, name, validUsers) ? quotedListRefusal(name) : null),
        // An edit that MOVES the path re-asks the claim on the new one; the
        // stanza's own path sent back unchanged is no move (cr3.shares L6).
        ...(movedPath !== undefined
          ? [async (o: SmbShareObject) => (smbShares.share(o.text, name)?.path === movedPath ? null : sharePathRefusal(movedPath, 'smb-path'))]
          : []),
      ],
      locks: async () => [smbShareClaim(name)],
    }
  }

  function smbRemoveGuardSpec(name: string): GuardSpec<SmbShareObject> {
    return {
      operation: 'smb.share.remove',
      // own.10: the remove binds the SAME revision the edit does — the
      // stanza the confirm listed is the stanza that gets removed, and a
      // hand edit of it between the confirm and the job answers STATE_CHANGED
      // and removes nothing. The gate re-answers the 404; the getter says the
      // same NOT_FOUND when the stanza is gone (recheck order: gates first at
      // the route, revision first in the job).
      object: {
        ...smbShareView(name),
        revision: smbBoundRevision(name),
      },
      gates: [async (o) => {
        const section = smbShares.section(o.text, name)
        return section.code === 'share' ? null : shareMissingRefusal(section, name)
      }],
      locks: async () => [smbShareClaim(name)],
    }
  }

  const shareExists = (name: string): Refusal =>
    ({ status: 409, code: 'CONFLICT', message: `SMB share '${name}' already exists` })

  /**
   * Create's answer for a name slot a section already holds (own.5 c): a
   * managed share keeps the exists sentence; a pathless section names itself
   * as taken, with the name as it is written. Takes the plain `SmbSection`
   * because the owner's `exists` answers with the item's own section (own.10);
   * `absent` is only the type's shape there — it keeps the exists sentence.
   */
  const slotTakenRefusal = (section: SmbSection, name: string): Refusal =>
    section.code === 'no-path'
      ? ({ status: 409, code: 'CONFLICT', message: smbShares.nameTakenMessage(section.name) })
      : shareExists(name)

  function smbCreateGuardSpec(name: string, path: string): GuardSpec<SmbShareObject> {
    return {
      operation: 'smb.share.add',
      // The object is the share-name SLOT (the mounts create precedent): a
      // stanza there answers CONFLICT at the route, and item 2 runs the same
      // gate again inside the job under the share's lock — a stanza added
      // while the create waits refuses there, so no duplicate stanza is ever
      // written. The job's transform carries the last-moment backstop.
      object: smbShareView(name),
      gates: [async (o) => {
        const section = smbShares.section(o.text, name)
        return section.code === 'absent' ? null : slotTakenRefusal(section, name)
      }, sharePathGate(path)],
      locks: async () => [smbShareClaim(name)],
    }
  }

  /**
   * What the write job is settling: which verb ran (said in the reload
   * failure), the name it addressed, whether the request asked for an access
   * grant (said when it therefore did not run), and whether the door was
   * confirm-gated (the STATE_CHANGED sentence's shape).
   */
  interface SettleInfo {
    verb: 'create' | 'update' | 'remove' | 'global'
    name: string
    grant: boolean
    confirmed: boolean
  }

  /**
   * The job error when the write landed but smbd would not take it (own.10,
   * ruled): the written text STAYS, nothing is restored, and the operator is
   * told what survived and the command to run. Before this job these failed
   * with the raw `systemctl reload smbd` text.
   */
  function reloadFailure(info: SettleInfo, why: string): string {
    const head = info.verb === 'global'
      ? `SMB settings update failed — ${why}`
      : `SMB share ${info.verb} '${info.name}' failed — ${why}`
    const survived = info.verb === 'remove'
      ? `the share is removed from ${smbConfPath}`
      : `the change is written in ${smbConfPath}`
    return `${head}; ${survived}; smbd has not reloaded it — run 'systemctl reload smbd'; nothing was rolled back${info.grant ? '; the access grant was not applied' : ''}`
  }

  /**
   * What the job says after the smb.conf owner answered a change (own.10):
   * every sentence here is today's, built from the owner's facts — the owner
   * answers codes, never a sentence. `null` lets the job continue; the Error
   * fails it. One function settles both unions: every code a `[global]`
   * answer can carry (`GlobalChange`) is settled from the same facts here,
   * and `exists`/`absent` are share-slot facts the global verb never answers.
   */
  function settleChange(result: ShareChange<Refusal> | GlobalChange<Refusal>, info: SettleInfo): Error | null {
    switch (result.code) {
      case 'written':
        // The text stays (the ruling at `reloadFailure`); the steps after the
        // reload do not run, exactly as they did not run today.
        if (!result.reload.ok)
          return new Error(reloadFailure(info, result.reload.message))
        return null
      // own.5 d: an edit that changed nothing wrote nothing and reloaded nothing.
      case 'unchanged':
        return null
      // The last-moment backstop (the mounts pattern): a section that
      // appeared while the create waits answers CONFLICT — own.5 c: a
      // pathless one says its own sentence — and smb.conf keeps its bytes.
      case 'exists':
        return new GuardRefusalError(slotTakenRefusal(result.item.section, info.name))
      // Gone since the reverify read, or no longer a managed share (own.5 c):
      // the 404 sentence; the section says which the file holds.
      case 'absent':
        return new GuardRefusalError(shareMissingRefusal(result.section, info.name))
      // The quoted-list gate's last-moment twin (own.10: the owner runs the
      // caller's edit under the writer's lock after its own checks).
      case 'refused':
        return new GuardRefusalError(result.refusal)
      case 'changed':
        return new GuardRefusalError(revisionChangedRefusal(
          info.verb === 'global' ? 'SMB global configuration' : shareWhat(info.name),
          info.confirmed,
        ))
      // smbsvc.1's gate: testparm's own output, in the sentence it always said.
      case 'invalid':
        return new Error(`smb.conf failed testparm validation — the change was not applied: ${result.reason}`)
      case 'conflict':
        return new Error('smb.conf changed on disk during the operation — retry against the current state')
      case 'backup-failed':
        return new ConfigBackupError(smbConfPath, result.backup, result.reason)
      case 'unreadable':
        return new ConfigFileUnreadableError(result.path, result.reason)
      // The writer, the gate's temp copy or testparm itself could not run:
      // the job says that failure's own text, as the thrown error did.
      case 'write-failed':
        return new Error(result.reason)
    }
  }

  /**
   * A failed job's result carries no `warnings` field, so when the snapshots
   * mount warned and the change still failed (own.10 compose), the warning
   * is appended to the job error's text after `; ` — not lost. The error
   * keeps its type: a `GuardRefusalError` keeps its refusal code.
   */
  function carryWarnings(failed: Error, warnings: string[]): Error {
    if (warnings.length === 0)
      return failed
    failed.message = `${failed.message}; ${warnings.join('; ')}`
    return failed
  }

  /**
   * The share as the file holds it after the change, read from the owner's
   * answers only: `written.after` is the owner's own read-back (an
   * `unreadable` or `absent` after is null — today's grant result "could not
   * be read back after the write"), and an `unchanged` item is the stanza the
   * file kept under the lock.
   */
  function shareAfterChange(result: ShareChange<Refusal>): SmbShare | null {
    if (result.code === 'written') {
      if (result.after.code !== 'ok')
        return null
      return result.after.item.section.code === 'share' ? result.after.item.section.share : null
    }
    if (result.code === 'unchanged' && result.item !== null)
      return result.item.section.code === 'share' ? result.item.section.share : null
    return null
  }

  /**
   * Live connections keyed by share (service), from smbstatus (JSON first),
   * keyed the way Samba names a service (case- and whitespace-blind).
   *
   * Never throws. smbstatus ships in the `samba` package and execFile
   * REJECTS with ENOENT when the binary is missing — a node without samba
   * runs no smbd, so nothing is connected (issue #6: never a 500). Every
   * other failure — a non-zero exit, output neither parser reads, a timeout —
   * is UNKNOWN (cr3.shares L8 / INVENTED-STATE-M6): `null`, never "no
   * connections", so a binding change still confirms and a count reads
   * unknown, not 0.
   */
  async function connectionsByShare(): Promise<Map<string, SmbConnection[]> | null> {
    const keyed = (byService: Record<string, SmbConnection[]>): Map<string, SmbConnection[]> => {
      const out = new Map<string, SmbConnection[]>()
      for (const [service, conns] of Object.entries(byService)) {
        const key = smbShares.sectionKey(service)
        out.set(key, [...(out.get(key) ?? []), ...conns])
      }
      return out
    }
    try {
      const json = await executor.exec(SMBSTATUS, ['--json'])
      if (json.exitCode === 0 && json.stdout.trim().startsWith('{')) {
        try {
          return keyed(parseSmbStatusJson(json.stdout))
        }
        catch {
          // Fall through to the text parser below.
        }
      }
      const text = await executor.exec(SMBSTATUS, ['-S'])
      if (text.exitCode === 0)
        return keyed(parseSmbStatusText(text.stdout))
      return null
    }
    catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? new Map() : null
    }
  }

  /** Live connections for a given share, or null when smbstatus could not be read. */
  async function connectionsFor(shareName: string): Promise<SmbConnection[] | null> {
    const byShare = await connectionsByShare()
    return byShare === null ? null : byShare.get(smbShares.sectionKey(shareName)) ?? []
  }

  /** Every live connection across all shares, or null when unreadable. */
  async function allConnections(): Promise<SmbConnection[] | null> {
    const byShare = await connectionsByShare()
    return byShare === null ? null : [...byShare.values()].flat()
  }

  /** Order-insensitive equality for the interface list (a reorder is a no-op). */
  function sameStringList(a: string[], b: string[]): boolean {
    if (a.length !== b.length)
      return false
    const setB = new Set(b)
    return a.every(v => setB.has(v))
  }

  /** Does the edit change which interfaces smbd binds to (a reorder is not a change)? */
  function bindingChanges(current: SmbGlobalConfig, req: UpdateSmbGlobalConfigRequest): boolean {
    const interfacesChanged = req.interfaces !== undefined && !sameStringList(req.interfaces, current.interfaces)
    const bindChanged = req.bindInterfacesOnly !== undefined && req.bindInterfacesOnly !== current.bindInterfacesOnly
    return interfacesChanged || bindChanged
  }

  /** The binding confirm's warnings: the clients it may drop, or that nobody could see. */
  function bindingWarnings(conns: SmbConnection[] | null): string[] {
    if (conns === null)
      return ['Active SMB connections could not be read (smbstatus failed) — any connected client may be dropped when smbd rebinds to the new interface list.']
    const warnings = [`${conns.length} active SMB connection(s) may be dropped when smbd rebinds to the new interface list.`]
    const machines = [...new Set(conns.map(c => c.machine).filter(Boolean))]
    if (machines.length > 0)
      warnings.push(`Connected clients: ${machines.join(', ')}.`)
    return warnings
  }

  /**
   * The `[global]` guard spec (the last legacy confirmGate door, moved onto
   * the guard — EPICS §3 rider): the object is the `[global]` stanza (every
   * section Samba merges into it), its revision binds the confirm and the
   * job, and the job holds the section's lock.
   */
  function smbGlobalGuardSpec(): GuardSpec<SmbShareObject> {
    return {
      operation: 'smb.config.set',
      object: {
        ...smbShareView('global'),
        what: 'SMB global configuration',
        revision: async o => smbShares.globalRevision(o.text),
      },
      gates: [],
      locks: async () => [smbShareClaim('global')],
    }
  }

  /**
   * The self-service fast path (smbsvc.1): refuse 400 with the sentence when
   * the request cannot be honoured against the CURRENT state — a custom
   * `vfs objects` line on the share being enabled onto, a path that is
   * neither ZFS nor AHR, a flat-layout AHR pool. The JOB re-resolves (the
   * same fast-path + in-job re-check pattern the ownership guards use), so
   * this is the zero-cost UI-explained refusal, not the only gate.
   */
  async function refuseSelfService(
    name: string,
    path: string,
    req: CreateSmbShareRequest | UpdateSmbShareRequest,
    reply: FastifyReply,
  ): Promise<boolean> {
    if (!touchesSelfService(req))
      return false
    if (enablingSelfService(req)) {
      const share = smbShares.share(await smbConfText(), name)
      if (share && smbShares.hasCustomVfsObjects(share)) {
        reply.code(400)
        reply.send({ error: { code: 'VALIDATION_ERROR', message: smbShares.customVfsRefusal(name) } })
        return true
      }
    }
    try {
      await resolveSelfService(executor, path, req, { systemdDir, mdadmConfPath, ...(scheduleStore ? { scheduleStore } : {}) })
      return false
    }
    catch (err) {
      reply.code(400)
      reply.send({ error: { code: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) } })
      return true
    }
  }

  /**
   * Run the self-service side of a share mutation inside the job: resolve
   * against fresh state (a refusal here FAILS the job with the same
   * sentence), ensure the AHR `@snapshots` mount BEFORE the stanza lands
   * (a mount failure must not leave a stanza pointing at nothing), then run
   * the owner's change with the resolved keys (own.10 — exactly one owner
   * change runs per call, on one of the two branches). Returns the owner's
   * answer and the warnings the snapshots mount reported; `change` picks the
   * verb and its options.
   */
  async function applySelfServiceAndEdit(
    path: string,
    req: CreateSmbShareRequest | UpdateSmbShareRequest,
    edit: (current: string, keys: SelfServiceKeys | undefined) => Decision<Refusal>,
    change: (edit: (current: string) => Decision<Refusal>) => Promise<ShareChange<Refusal>>,
  ): Promise<{ change: ShareChange<Refusal>, warnings: string[] }> {
    const warnings: string[] = []
    if (!touchesSelfService(req))
      return { change: await change(current => edit(current, undefined)), warnings }
    const resolution = await resolveSelfService(executor, path, req, { systemdDir, mdadmConfPath, ...(scheduleStore ? { scheduleStore } : {}) })
    if (resolution?.ahrPool) {
      const snapshots = await ensureAhrSnapshotsMount(executor, fstabPath, resolution.ahrPool)
      // The mount goes ahead whatever systemd said (operator ruling 2026-11-27):
      // the line is written and mounted, and a reload that failed leaves
      // systemd's units stale for the operator to refresh himself.
      if (snapshots.wrote && !snapshots.reload.ok)
        warnings.push(`The Previous Versions snapshots mount at '${snapshots.mountpoint}' is mounted and its line is written in ${fstabPath}, but systemd did not reload (${snapshots.reload.message}) — run 'systemctl daemon-reload'`)
    }
    return { change: await change(current => edit(current, resolution?.keys)), warnings }
  }

  /**
   * The share-path backstop (pvepool.1 review fixes): refuse a share whose
   * `path` is PVE's. The ONE footprint service answers {@link sharePathClaim}:
   * the path resolves onto an OWNED dataset (a storage root, a guest volume,
   * a dir-storage tree or the boot tree — refused 409 PVE_MANAGED with the
   * reason (cr.47b), which names the storage AND the dataset), or it sits
   * under a `dir` storage's
   * CONFIGURED path on a ZFS filesystem whose dataset could not be resolved (a
   * `legacy`/`none` dataset with no live mount — refused against the path
   * itself, the same rule mounts and restore use; pvepool.1 review fix 5). A
   * dir-storage path on a NON-ZFS filesystem (e.g. `/var/lib/vz` on the ext4
   * root) is allowed — caveat emptor (EPICS §2, ruled 2026-09-22). A path on a
   * SIBLING dataset's mountpoint (or a subdirectory of one) is ordinary ANAS
   * storage and passes untouched.
   */
  async function refuseOwnedSharePath(path: string, door: SharePathDoor, reply: FastifyReply): Promise<boolean> {
    const refusal = await sharePathRefusal(path, door)
    if (!refusal)
      return false
    reply.send(sendRefusal(reply, refusal))
    return true
  }

  /**
   * Why a share path is refused at `door`, or null: first a path reached
   * through a symbolic link, or one where that could not be checked (cr5.sl,
   * `sharePathLinkRefusal`: the footprint judges the path as typed, so a link
   * would carry the share past it); then the footprint's answer, null for a
   * positive "no claim" only (cr.47b: the ownership fact is 409 PVE_MANAGED,
   * the config-unreadable verdict keeps its 400; cr3.shares M4: a footprint
   * that could not see refuses, never reads as no claim). A templated path
   * (`%U`) names no directory and is never called a link: the edit's guard
   * check runs this gate BEFORE the route's own 400 for such a path
   * (SMB_SHARE_PATH_MSG), which then answers it; a create never gets one past
   * its schema.
   */
  async function sharePathRefusal(path: string, door: SharePathDoor): Promise<Refusal | null> {
    const link = isSambaTemplatedPath(path) ? null : await sharePathLinkRefusal(executor, path, door)
    if (link)
      return link
    const pve = await loadPveFootprint(executor)
    return sharePathVerdictRefusal(pve.sharePathVerdict(path), 'Share path', path)
  }

  // --- GET /shares/smb — ALL shares (incl. admin-created, Principle 11) -----
  server.get('/shares/smb', async () => {
    const text = await smbConfText()
    // Check each share's path at read time (Principle 7 — nothing is cached):
    // a missing path is a stale definition, a path that does not answer is a
    // hung mount under the share (cr.35: through the executor, never a stat
    // on the event loop). Each share gets its own verdict.
    const parsed = smbShares.sharesIn(text)
    // cr3.shares L6: a path with a Samba `%` macro names no one directory —
    // never probed, no path state (unknown), never "missing".
    const [checked, byShare] = await Promise.all([
      checkSharePaths(executor, fstabPath, parsed.map(s => s.path).filter(p => !isSambaTemplatedPath(p))),
      // INVENTED-STATE-M6: ONE smbstatus read for the whole list; a failed
      // read is null for every row (unknown), never 0.
      connectionsByShare(),
    ])
    const shares = parsed.map(share => ({
      ...share,
      ...(isSambaTemplatedPath(share.path) ? {} : sharePathFields(checked.probes.get(share.path)!)),
      activeConnections: byShare === null ? null : (byShare.get(smbShares.sectionKey(share.name)) ?? []).length,
      // cr3.shares (review): a name ANAS cannot address is listed, not managed.
      ...(ShareName.safeParse(share.name).success ? {} : { unmanagedName: true }),
    }))
    // own.5: what this smb.conf loads besides itself. A sibling field beside
    // `data` (the datasets route carries `defaults` the same way), so a client
    // that reads only `res.data` works as before. Never followed: the named
    // files are not opened.
    return {
      data: shares,
      otherConfiguration: { file: smbConfPath, entries: smbShares.otherConfiguration(text) },
    }
  })

  // --- GET /shares/smb/global — SMB global config ---------------------------
  // Registered before the `:name` route; Fastify prioritises static paths anyway.
  server.get('/shares/smb/global', async () => {
    const text = await smbConfText()
    return { data: smbShares.global(text) }
  })

  // --- PUT /shares/smb/global — update [global] -----------------------------
  server.put('/shares/smb/global', async (request, reply) => {
    const bodyParsed = UpdateSmbGlobalConfigRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid global config update: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const req = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Guard only the disruptive change: retargeting which interfaces/addresses
    // smbd binds to can cut off clients when smbd rebinds on reload. Cosmetic
    // edits (workgroup, server string) reload without dropping sessions, so they
    // stay unguarded. Gate when the binding actually changes AND clients are
    // connected — or when nobody can tell (cr3.shares L8: a failed smbstatus
    // read is unknown, and unknown confirms).
    const spec = smbGlobalGuardSpec()
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    let confirmed = false
    if (bindingChanges(smbShares.global(pre.object.text), req)) {
      const conns = await allConnections()
      if (conns === null || conns.length > 0) {
        // The confirm signs every field the edit writes, values included
        // (EPICS §2, ruling 2026-10-17; none is secret): a code minted for
        // one interface list never confirms another (core review handoff).
        if (!guardConfirm(confirmStore, request, reply, spec, pre, {
          validated: { section: 'global', ...req },
          address: ['section'],
          message: `Changing the SMB interface binding reloads smbd and may disconnect active clients`,
          warnings: bindingWarnings(conns),
        })) {
          return reply
        }
        confirmed = true
      }
    }

    const job = jobQueue.submit(
      'smb.config.set',
      { ...identity, params: { section: 'global', config: req } },
      // Ruling (j): the [global] stanza's revision is re-read here, and a
      // binding change that went unconfirmed at the route asks the clients
      // gate again — clients that connected while the job waited (or a
      // smbstatus that no longer answers) refuse it rather than drop them.
      guarded(spec, pre, async (o, ctx) => {
        if (!confirmed && bindingChanges(smbShares.global(o.text), req)) {
          const conns = await allConnections()
          if (conns === null || conns.length > 0) {
            throw new GuardRefusalError({
              status: 409,
              code: 'STATE_CHANGED',
              message: conns === null
                ? 'Active SMB connections could not be read when the job ran — the interface binding change was not applied; send it again to confirm it'
                : `${conns.length} SMB client connection(s) appeared after the request was accepted — the interface binding change was not applied; send it again to confirm it`,
            })
          }
        }
        // The owner's sequence (own.10): the bound [global] revision is
        // re-checked under the writer's lock, the composer's text is the
        // caller's edit, and smbd reloads only when the writer wrote
        // (own.5 d: an edit that changed nothing reloads nothing).
        const result = await smbShares.replaceGlobal<Refusal>(
          executor,
          smbConfPath,
          current => ({ text: smbShares.updateGlobal(current, req) }),
          { ifRevision: ctx.bound.revision },
        )
        const failed = settleChange(result, { verb: 'global', name: 'global', grant: false, confirmed: ctx.bound.confirmed === true })
        if (failed !== null)
          throw failed
        return { updated: 'global' }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- GET /shares/smb/:name — share detail + active connections ------------
  server.get<{ Params: { name: string } }>('/shares/smb/:name', async (request, reply) => {
    const nameParsed = ShareName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid share name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const text = await smbConfText()
    const section = smbShares.section(text, name)
    if (section.code !== 'share') {
      reply.code(404)
      return { error: { code: 'NOT_FOUND', message: shareMissingRefusal(section, name).message } }
    }
    const share = section.share

    const connections = await connectionsFor(share.name)
    const detail: SmbShareDetail = {
      ...share,
      ...(isSambaTemplatedPath(share.path) ? {} : sharePathFields((await checkSharePaths(executor, fstabPath, [share.path])).probes.get(share.path)!)),
      connections: connections ?? [],
      ...(connections === null ? { connectionsUnknown: true } : {}),
      activeConnections: connections === null ? null : connections.length,
    }
    // The storage's free space (smbsvc.3, additive, fail-open): the input for
    // the Time Machine cap suggestion — present when the path resolves onto a
    // ZFS dataset or an AHR pool, absent otherwise.
    const availableBytes = await shareAvailableBytes(executor, share.path, mdadmConfPath)
    if (availableBytes !== undefined)
      detail.capacity = { availableBytes }
    return { data: detail }
  })

  // --- GET/PUT /shares/smb/:name/access — the share row's Permissions -------
  // (access.1) The shared editor on the share's path, resolved from smb.conf.
  async function sharePathOr404(raw: string, reply: FastifyReply): Promise<{ name: string, path: string } | null> {
    const nameParsed = ShareName.safeParse(raw)
    if (!nameParsed.success) {
      reply.code(400)
      reply.send({ error: { code: 'VALIDATION_ERROR', message: `Invalid share name: ${nameParsed.error.issues[0]?.message}` } })
      return null
    }
    const section = smbShares.section(await smbConfText(), nameParsed.data)
    if (section.code !== 'share') {
      reply.code(404)
      reply.send({ error: { code: 'NOT_FOUND', message: shareMissingRefusal(section, nameParsed.data).message } })
      return null
    }
    return { name: section.share.name, path: section.share.path }
  }

  server.get<{ Params: { name: string } }>('/shares/smb/:name/access', async (request, reply) => {
    const share = await sharePathOr404(request.params.name, reply)
    if (!share)
      return reply
    return shareAccess.get(share.path, reply)
  })

  server.put<{ Params: { name: string } }>('/shares/smb/:name/access', async (request, reply) => {
    const share = await sharePathOr404(request.params.name, reply)
    if (!share)
      return reply
    return shareAccess.put(share.path, { share: share.name }, request, reply)
  })

  // --- POST /shares/smb — create a share ------------------------------------
  server.post('/shares/smb', async (request, reply) => {
    const bodyParsed = CreateSmbShareRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid create share request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const req = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    if (await refuseOwnedSharePath(req.path, 'smb-create', reply))
      return reply

    // The self-service fast path (smbsvc.1): 400 with the sentence when the
    // features cannot be enabled on this path/state.
    if (await refuseSelfService(req.name, req.path, req, reply))
      return reply

    // Story cr.43 item 2: existence answers 409 CONFLICT at the route, and
    // the same gate runs again in the job under the share's lock — a stanza
    // that appears while the create waits refuses there, so no duplicate
    // stanza is ever written.
    const spec = smbCreateGuardSpec(req.name, req.path)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    // cr.43 step 5: the grant is prepared here and bound to its ACL revision
    // (cr.37's spec); the recursive confirm signs it. A grant that will not
    // run, or whose door refused just now, stays unbound and the job's own
    // re-prepare reports it on the result.
    let grantBinding: BoundGrant | null = null
    if (req.grantAccess) {
      const gate = await bindGrant(req.path, { validUsers: req.validUsers ?? [], guestOk: req.guestOk ?? false, readOnly: req.readOnly ?? false }, req.grantAccess.applyToExisting === true, request, reply)
      if ('sent' in gate)
        return reply
      grantBinding = gate.bound
    }

    const job = jobQueue.submit(
      'smb.share.add',
      { ...identity, params: { share: req.name, path: req.path } },
      // Ruling (j): the slot gate runs again here and the whole job holds the
      // share's lock — a stanza that appeared while the create waited arrives
      // as CONFLICT, before a line of smb.conf moves.
      guarded(spec, pre, async (_share, ctx) => {
        const { updateProgress } = ctx
        // cr.43 step 5: the grant's revision is re-verified FIRST — an ACL
        // that moved while this job waited fails STATE_CHANGED before a line
        // of smb.conf is written and before any setfacl, chown or chmod argv
        // runs ("nothing was done" means nothing).
        if (grantBinding)
          await reverify(grantBinding.spec, grantBinding.pass.bound)
        // The owner's sequence (own.10): its own slot check under the writer's
        // lock is the last-moment backstop (the mounts pattern) — a section
        // that appeared while the create waits answers `exists`, the job
        // refuses with the CONFLICT sentence (own.5 c: a pathless section
        // says its own), and smb.conf keeps its bytes. The edit composes the
        // stanza; the gate reads the candidate; smbd reloads when the writer
        // wrote — for a create, the stanza always moves, so it always reloads.
        const { change: result, warnings } = await applySelfServiceAndEdit(
          req.path,
          req,
          (current, keys) => ({ text: smbShares.addShare(current, req, keys) }),
          edit => smbShares.create(executor, smbConfPath, req.name, edit),
        )
        const failed = settleChange(result, { verb: 'create', name: req.name, grant: req.grantAccess !== undefined, confirmed: ctx.bound.confirmed === true })
        if (failed !== null)
          throw carryWarnings(failed, warnings)
        // access.1: the share exists now; the grant (when asked for) runs on
        // the stanza as written and reports its own outcome. The stanza is
        // the owner's own read-back (`written.after`), never this job's bytes;
        // a read-back that could not see is today's failed grant result.
        if (req.grantAccess) {
          const created = shareAfterChange(result)
          const grant = created
            ? await grantFor(created, req.grantAccess, updateProgress, grantBinding?.recursive === true, ctx)
            : { status: 'failed' as const, message: `SMB share '${req.name}' could not be read back after the write`, path: req.path, granted: [], skipped: [], applyToExisting: req.grantAccess.applyToExisting === true }
          return { created: req.name, grant, ...(warnings.length > 0 ? { warnings } : {}) }
        }
        return { created: req.name, ...(warnings.length > 0 ? { warnings } : {}) }
      }),
      // The share's lock still covers the whole job; the bound grant's access
      // claims (the dataset, its ancestors, the pool — cr.33) ride along.
      { locks: [...pre.locks, ...(grantBinding?.pass.locks ?? [])] },
    )

    reply.code(202)
    return { job }
  })

  // --- PUT /shares/smb/:name — update a share -------------------------------
  server.put<{ Params: { name: string } }>('/shares/smb/:name', async (request, reply) => {
    const nameParsed = ShareName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid share name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const bodyParsed = UpdateSmbShareRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid update share request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const req = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.43: the stanza's existence answers 404 at the route, and the
    // route's edit is bound to the stanza's revision — the job writes a merge
    // of THIS stanza or refuses (NOT_FOUND when it vanished, STATE_CHANGED
    // when a hand edit moved it under the request).
    const spec = smbUpdateGuardSpec(name, req.path, req.validUsers)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    const text = pre.object.text

    // The edit CAN move the path (UpdateSmbShareRequest carries an optional
    // one) — the same backstop as create applies when it does (pvepool.1
    // review fixes). An edit that leaves the path alone is untouched: the
    // stanza's own path sent back (the panel always sends it) is no move, and
    // is kept verbatim whatever it holds (cr3.shares L6, review). A path that
    // DOES move must be exactly what Samba serves.
    const pathMoves = req.path !== undefined && req.path !== smbShares.share(text, name)?.path
    if (pathMoves && !isSmbSharePath(req.path!)) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid update share request: ${SMB_SHARE_PATH_MSG}` } }
    }
    if (pathMoves && await refuseOwnedSharePath(req.path!, 'smb-path', reply))
      return reply

    // The self-service fast path (smbsvc.1) judges the EFFECTIVE path — the
    // moved one when the edit carries it, the stanza's own path otherwise.
    const currentShare = smbShares.share(text, name)
    if (currentShare && await refuseSelfService(name, req.path ?? currentShare.path, req, reply))
      return reply

    // The edit's fields laid over the stanza: what the grant will answer to.
    // cr.43 step 5: the grant is bound whenever it will RUN — the same rule
    // the job applies, and the stanza's revision is bound to the share's own
    // door, so the before/after the job compares are the ones predicted here.
    let grantBinding: BoundGrant | null = null
    if (req.grantAccess && currentShare && editRunsGrant(req.grantAccess, currentShare, smbShares.share(smbShares.updateShare(text, name, req), name))) {
      const gate = await bindGrant(req.path ?? currentShare.path, {
        validUsers: req.validUsers ?? currentShare.validUsers,
        guestOk: req.guestOk ?? currentShare.guestOk,
        readOnly: req.readOnly ?? currentShare.readOnly,
      }, req.grantAccess.applyToExisting === true, request, reply)
      if ('sent' in gate)
        return reply
      grantBinding = gate.bound
    }

    const job = jobQueue.submit(
      'smb.config.set',
      { ...identity, params: { share: name, config: req } },
      // Ruling (j): id, the stanza's revision and the existence gate run again
      // here, and the whole job holds the share's lock — a hand edit while the
      // job waited arrives as STATE_CHANGED, a vanished stanza as NOT_FOUND.
      guarded(spec, pre, async (_share, ctx) => {
        const { updateProgress, bound } = ctx
        // cr.43 step 5: the grant's revision is re-verified FIRST — an ACL
        // that moved while this job waited fails STATE_CHANGED before a line
        // of smb.conf is written and before any setfacl, chown or chmod argv
        // runs ("nothing was done" means nothing).
        if (grantBinding)
          await reverify(grantBinding.spec, grantBinding.pass.bound)
        // access.1: the stanza BEFORE the edit, so the grant runs only when
        // something it answers to actually changed.
        const before = req.grantAccess ? smbShares.share(await smbConfText(), name) : null
        // The owner's sequence (own.10): the bound revision and "is there a
        // managed share" are re-checked under the writer's lock — gone since
        // the reverify read answers `absent` with the 404 sentence, a section
        // that lost its path says its own, a hand edit answers `changed` —
        // and the caller's edit runs only after those checks.
        const { change: result, warnings } = await applySelfServiceAndEdit(
          // The effective path AGAIN, resolved in the job from fresh state.
          req.path ?? smbShares.share(await smbConfText(), name)?.path ?? '',
          req,
          (current, keys) => {
            // The quoted-list gate's last-moment twin: a list hand-quoted
            // after the job's recheck is refused here, on the text about to
            // be rewritten, never overwritten by the request's list.
            if (smbShares.quotedListRefused(current, name, req.validUsers))
              return { refuse: quotedListRefusal(name) }
            const next = smbShares.updateShare(current, name, req, keys)
            // live proof 0.4.3 F2, re-proof RF1: an edit that runs a grant
            // also writes `inherit acls`, `create mask` and `directory mask`,
            // each only when the stanza does not set it under any spelling
            // (an operator's value stands).
            return { text: editRunsGrant(req.grantAccess, smbShares.share(current, name), smbShares.share(next, name))
              ? smbShares.addMissingGrantParams(next, name)
              : next }
          },
          edit => smbShares.replace(executor, smbConfPath, name, edit, { ifRevision: bound.revision }),
        )
        const failed = settleChange(result, { verb: 'update', name, grant: req.grantAccess !== undefined, confirmed: bound.confirmed === true })
        if (failed !== null)
          throw carryWarnings(failed, warnings)
        if (req.grantAccess) {
          // The share as the file holds it now: the owner's own read-back of
          // a write, or the item an unchanged answer carried. A read that
          // could not see keeps today's failed grant result.
          const after = shareAfterChange(result)
          if (!after)
            return { updated: name, grant: { status: 'failed' as const, message: `SMB share '${name}' could not be read back after the write`, path: req.path ?? before?.path ?? '', granted: [], skipped: [], applyToExisting: req.grantAccess.applyToExisting === true }, ...(warnings.length > 0 ? { warnings } : {}) }
          // An explicit "apply to existing files" is its own reason to run.
          if (!editRunsGrant(req.grantAccess, before, after))
            return { updated: name, grant: { status: 'nothing' as const, path: after.path, granted: [], skipped: [], applyToExisting: false }, ...(warnings.length > 0 ? { warnings } : {}) }
          return { updated: name, grant: await grantFor(after, req.grantAccess, updateProgress, grantBinding?.recursive === true, ctx), ...(warnings.length > 0 ? { warnings } : {}) }
        }
        return { updated: name, ...(warnings.length > 0 ? { warnings } : {}) }
      }),
      // The share's lock still covers the whole job; the bound grant's access
      // claims (the dataset, its ancestors, the pool — cr.33) ride along.
      { locks: [...pre.locks, ...(grantBinding?.pass.locks ?? [])] },
    )

    reply.code(202)
    return { job }
  })

  // --- DELETE /shares/smb/:name — remove a share (confirmation-gated) -------
  server.delete<{ Params: { name: string } }>('/shares/smb/:name', async (request, reply) => {
    const nameParsed = ShareName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid share name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.43: the gate answers the 404 at the route; the job re-runs it
    // under the share's lock, so removing a share that vanished while the job
    // waited fails NOT_FOUND instead of reporting success. (The gate asks the
    // owner's `section`, own.5 c: a section with no path is unmanaged, nothing to
    // remove, and says so in its own sentence.)
    const spec = smbRemoveGuardSpec(name)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    const share = smbShares.share(pre.object.text, name)
    if (!share)
      return sendRefusal(reply, shareNotFound(name)) // the gate passed; TS narrowing

    const connections = await connectionsFor(share.name)

    const warnings = [
      `Removing SMB share '${name}' makes the shared path '${share.path}' inaccessible over SMB.`,
      ...pre.advisories.map(a => a.warning),
    ]
    if (connections === null)
      warnings.push(`Active connections to '${name}' could not be read (smbstatus failed) — any client connected now will be disconnected on reload.`)
    else if (connections.length > 0)
      warnings.push(`${connections.length} active connection(s) to '${name}' will be terminated on reload.`)

    if (!guardConfirm(confirmStore, request, reply, spec, pre, {
      validated: { name },
      address: ['name'],
      message: `Removing SMB share '${name}' stops sharing '${share.path}'`,
      warnings,
    })) {
      return reply
    }

    const job = jobQueue.submit(
      'smb.share.remove',
      { ...identity, params: { share: name } },
      guarded(spec, pre, async (_share, ctx) => {
        // The owner's sequence (own.10): its own stanza check under the
        // writer's lock is the last-moment backstop — gone since the
        // reverify read, or no longer a managed share (own.5 c), answers
        // `absent` with the 404 sentence and the file keeps its bytes — the
        // bound revision refuses a remove of a stanza that was hand-edited
        // after the confirm, and smbd reloads when the writer wrote.
        const result = await smbShares.remove(executor, smbConfPath, name, { ifRevision: ctx.bound.revision })
        const failed = settleChange(result, { verb: 'remove', name, grant: false, confirmed: ctx.bound.confirmed === true })
        if (failed !== null)
          throw failed
        return { removed: name }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })
}
