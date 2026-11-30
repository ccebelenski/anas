import type { FastifyInstance, FastifyReply } from 'fastify'
import type { CommandExecutor } from '../executor/types.js'
import type { JobQueue } from '../jobs/queue.js'
import type { ConfirmStore } from '../safety/confirm.js'
import type { GuardSpec, ObjectView, Refusal } from '../safety/guard.js'
import type { AccessService } from '../services/access.js'
import type { ChangeStep, ExportChange, ExportItem, RestoreReport } from '../services/exports-owner.js'
import { AbsolutePath, CreateNfsExportRequest, EXPORT_PATH_MSG, isExportPath, UpdateNfsExportRequest } from '@anas/shared'
import { serializeClients } from '../parsers/exports.js'
import { guardCheck, guardConfirm, guarded, GuardRefusalError, nfsShareClaim, revisionChangedRefusal, sendRefusal } from '../safety/guard.js'
import { createAccessService } from '../services/access.js'
import { duplicateKeyRefusal, duplicateKeyWarning, EXPORT_DUPLICATE } from '../services/config-duplicates.js'
import { ConfigFileUnreadableError } from '../services/config-file-owner.js'
import { ConfigBackupError, ConfigConflictError } from '../services/config-writer.js'
import { nfsExports } from '../services/exports-owner.js'
import { normalizeMountpointPath } from '../services/mounts.js'
import { loadPveFootprint } from '../services/pve-footprint.js'
import { checkSharePaths, sharePathFields, sharePathLinkRefusal, sharePathVerdictRefusal } from '../services/share-path.js'
import { requireIdentity } from './identity.js'
import { shareAccessHandlers } from './share-access.js'

/**
 * The honest restore report (cr4.conf D-3b): a hand-edit landed while
 * `exportfs -ra` ran, the change-detecting restore left the file alone, and
 * the read-back proves the pre-edit bytes did NOT go back. Says what the read
 * established — the bytes differ, so the earlier contents were not put back —
 * then whether the exact line this job wrote is still in the file, by its
 * bytes and line number. A delete wrote no line, so it reports the lines the
 * path has now, without claiming they are the job's. The owner reports the
 * facts (own.8); the sentence is the route's.
 */
function notUndoneSentence(restore: Extract<RestoreReport, { code: 'not-restored' }>): string {
  let what: string
  if (restore.wrote) {
    what = restore.wroteLine !== null
      ? `The line this job wrote is still there: line ${restore.wroteLine}.`
      : 'The line this job wrote is no longer there.'
  }
  else {
    what = restore.lines.length > 0
      ? `A line for this path is in /etc/exports: line ${restore.lines.join(' and ')}.`
      : 'No line for this path is in /etc/exports.'
  }
  return `/etc/exports changed while ANAS was reloading it, so ANAS did not put its earlier contents back. ${what} Check the file, then run: exportfs -ra.`
}

/**
 * NFS export management (Epic 7). Exports are keyed by PATH — one line per path
 * in /etc/exports (see exports(5)). ANAS lists and manages EVERY export in the
 * file, whether it or an admin created it (Principle 11), and edits the file
 * surgically, preserving unrelated lines byte-for-byte (Principle 12).
 *
 * The reload (`exportfs -ra`) is a side effect of each mutation, run inside the
 * same job after the surgical write (DESIGN §5b), never a separate API call.
 */
export async function nfsExportRoutes(
  server: FastifyInstance,
  opts: { executor: CommandExecutor, jobQueue: JobQueue, confirmStore: ConfirmStore, exportsPath: string, fstabPath: string, accessService?: AccessService },
) {
  const { executor, jobQueue, confirmStore, exportsPath, fstabPath } = opts
  const shareAccess = shareAccessHandlers({ access: opts.accessService ?? createAccessService({ executor, fstabPath }), jobQueue, confirmStore: opts.confirmStore })

  // --- The export guard specs (story cr.43, WAVE3-DESIGN §2.5/§3.3, ruling (j))
  //
  // One spec per verb, both doors: the route answers a refusal in the request,
  // the job re-reads /etc/exports (through the exports owner, once per door)
  // and refuses again before it writes — item 1 (vanished export) included.
  // The reads never return null: absence lives in the per-verb existence gate
  // carrying the routes' existing sentence. A vanished export fails the JOB
  // with NOT_FOUND through the revision — reverify checks the revision before
  // the gates, and a throwing revision getter is the settled mechanism (the
  // route door never reaches it: guardCheck runs the gates first). Both specs
  // share ONE revision getter (fold2 step 4).
  //
  // Item 3 needs nothing here beyond submitting with `{ locks: pre.locks }`:
  // the whole job body — the cr.13 `exportfs -ra` baseline included, and its
  // semantics are untouched — now runs while the export's lock is held.

  /** The export-path SLOT: the owner's item, or null when the file does not export it. */
  interface NfsExportObject { path: string, item: ExportItem | null }

  const exportNotFound = (path: string): Refusal =>
    ({ status: 404, code: 'NOT_FOUND', message: `Export '${path}' not found` })

  /**
   * cr4.conf D-2: an edit of a path on more than one line has no single line
   * to rewrite — the first-match editor would change one line and report
   * success while the other still exports the path with the old clients.
   * Refused at the door and again in the job; the reads show the same
   * sentence. A DELETE is not refused: it removes every line (see
   * `removeExport`), which is the whole export.
   */
  const exportDuplicated = (path: string, item: ExportItem): Refusal | null => {
    const lines = item.entries.map(entry => entry.line)
    return lines.length > 1 ? duplicateKeyRefusal(path, lines, '/etc/exports', EXPORT_DUPLICATE) : null
  }

  /**
   * The export as the owner reads it — ONE read per guard run, shared by every
   * check that needs it (`reads.once`). An absent file is an empty slot; a
   * file that is there and cannot be read throws the owner's error, which the
   * server answers 503 (the same answer as every NFS door).
   */
  function nfsExportView(path: string): ObjectView<NfsExportObject> {
    return {
      what: `NFS export ${path}`,
      read: async reads => ({
        path,
        item: await reads.once('exports', async () => {
          const found = await nfsExports.get(exportsPath, path)
          if (found.code === 'unreadable')
            throw new ConfigFileUnreadableError(found.path, found.reason)
          return found.code === 'ok' ? found.item : null
        }),
      }),
      id: async () => ({ path }),
      unbound: part => part === 'revision'
        ? `Could not read the /etc/exports line of '${path}' — refusing an edit that cannot be bound to it`
        : `Could not read NFS export ${path} — refusing`,
    }
  }

  /**
   * The revision a change is bound to, from the owner's ONE finder (the shared
   * path key): the sha256 of every line the path is on. ONE function for both
   * verbs — an edit and a delete are bound to the same text, so the confirm
   * sheet's every line is protected. It is read from the object the guard
   * already read, never with a second read.
   */
  const nfsExportRevision = (path: string) => async (object: NfsExportObject): Promise<string> => {
    if (object.item !== null)
      return object.item.revision
    // Vanished between confirmation and job: the job fails with the same
    // NOT_FOUND the route answers, not STATE_CHANGED for a line the request
    // was never computed from.
    throw new GuardRefusalError(exportNotFound(path))
  }

  function nfsUpdateGuardSpec(path: string): GuardSpec<NfsExportObject> {
    return {
      operation: 'nfs.export.set',
      object: { ...nfsExportView(path), revision: nfsExportRevision(path) },
      gates: [
        async o => (o.item === null ? exportNotFound(path) : null),
        async o => (o.item === null ? null : exportDuplicated(path, o.item)),
      ],
      // The §4.2 key is the NORMALISED path, so `/tank//x/` cannot slip a
      // second writer past the lock on a spelling of the same export.
      locks: async () => [nfsShareClaim(normalizeMountpointPath(path))],
    }
  }

  function nfsRemoveGuardSpec(path: string): GuardSpec<NfsExportObject> {
    return {
      operation: 'nfs.export.remove',
      // fold2 step 4: the delete is bound to the same revision the edit is —
      // every line the export is on, which is every line the delete removes.
      // The gate still re-answers the 404; the revision getter throws NOT_FOUND
      // for a vanished export before the gates are reached.
      object: { ...nfsExportView(path), revision: nfsExportRevision(path) },
      gates: [
        async o => (o.item === null ? exportNotFound(path) : null),
      ],
      locks: async () => [nfsShareClaim(normalizeMountpointPath(path))],
    }
  }

  const exportExists = (path: string): Refusal =>
    ({ status: 409, code: 'CONFLICT', message: `Export '${path}' already exists` })

  /**
   * Why an export path is refused, or null: first a path reached through a
   * symbolic link, or one where that could not be checked (cr5.sl: the
   * footprint judges the path as typed, so a link would carry the export
   * past it); then the PVE claim (cr3.shares M4: only a positive "no claim"
   * passes). The route and the job ask this one gate.
   */
  async function exportPathRefusal(path: string): Promise<Refusal | null> {
    return (await sharePathLinkRefusal(executor, path, 'nfs-create'))
      ?? sharePathVerdictRefusal((await loadPveFootprint(executor)).sharePathVerdict(path), 'Export path', path, 'exports')
  }

  function nfsCreateGuardSpec(path: string): GuardSpec<NfsExportObject> {
    return {
      operation: 'nfs.export.add',
      // The object is the export-path SLOT (the mounts create precedent): a
      // line there answers CONFLICT at the route, and item 2 runs the same
      // gate again inside the job under the export's lock — a line added
      // while the create waits refuses there, before its reload touches
      // `exportfs` at all (no baseline runs for a create that never writes).
      object: nfsExportView(path),
      gates: [
        async o => (o.item !== null ? exportExists(path) : null),
        // cr3.shares L7 (ruling (j)): the PVE claim re-asked in the job too,
        // and the symbolic-link refusal before it (cr5.sl).
        async () => exportPathRefusal(path),
      ],
      locks: async () => [nfsShareClaim(normalizeMountpointPath(path))],
    }
  }

  /** The progress sentence said at each point of the sequence (the write and the restore said none). */
  function stepProgress(progress: (message: string) => void): (step: ChangeStep) => void {
    return (step) => {
      if (step === 'baseline')
        progress('Checking the current NFS exports (exportfs -ra)')
      else if (step === 'reloading')
        progress('Reloading NFS exports (exportfs -ra)')
    }
  }

  /**
   * What the job says after the owner answered a change (own.8): the progress
   * lines main printed at the same points, then the error that fails the job.
   * Every sentence here is today's, built from the owner's facts — the owner
   * answers codes, never a sentence.
   */
  function settleChange(result: ExportChange, path: string, confirmed: boolean, progress: (message: string) => void): Error | null {
    switch (result.code) {
      case 'written':
        // A reload that still fails only on errors the baseline already
        // printed is not this change's failure: the change stands and the job
        // says so (node pass R3-D1, cr4.conf D-3a).
        if (!result.reload.ok)
          progress(`exportfs -ra reports errors that predate this change and were left as they are: ${result.reload.message}`)
        return null
      case 'unchanged':
        return null
      // The baseline could not run: nothing was written, and the job fails with
      // the exec failure's own text (the sentence it always failed with).
      case 'reload-unavailable':
        return new Error(result.reload.message)
      case 'rejected': {
        const restore = result.restore
        if (restore.code === 'not-restored')
          progress(notUndoneSentence(restore))
        else if (restore.code === 'restore-failed')
          progress(`Could not restore /etc/exports after the failed reload — the rejected change is still in the file: ${restore.reason}`)
        // A non-zero exit with no stderr names no export, so it says its note
        // too (cr4.conf D-3a). A reload that could not RUN at all is the same
        // fact with its own reason: it is said, never dropped.
        else if (!restore.reload.ok && (restore.reload.errors.length === 0 || restore.reload.against.length > 0))
          progress(`/etc/exports was restored, but reloading it failed — the kernel's export table may not match the file: ${restore.reload.message}`)
        return new Error(result.against.length > 0 ? result.against.join('\n') : result.reload.message)
      }
      case 'exists':
        return new GuardRefusalError(exportExists(path))
      case 'absent':
        return new GuardRefusalError(exportNotFound(path))
      case 'duplicated':
        return new GuardRefusalError(duplicateKeyRefusal(path, result.lines, '/etc/exports', EXPORT_DUPLICATE))
      case 'changed':
        return new GuardRefusalError(revisionChangedRefusal(`NFS export ${path}`, confirmed))
      case 'conflict':
        return new ConfigConflictError(exportsPath)
      case 'backup-failed':
        return new ConfigBackupError(exportsPath, result.backup, result.reason)
      // fold2 step 2: the writer failed for its own reason; the job says that
      // reason's own text (it is the message the thrown error carried before).
      case 'write-failed':
        return new Error(result.reason)
      case 'unreadable':
        return new ConfigFileUnreadableError(result.path, result.reason)
    }
  }

  // --- GET /shares/nfs — list ALL exports --------------------------------
  server.get('/shares/nfs', async () => {
    // cr4.conf D-2: one row per path, carrying the clients of every line for
    // it — /etc/exports allows the same path on several lines for different
    // clients. A path on more than one line cannot be edited, so its row says
    // so with the line numbers. The owner answers the whole list; a file that
    // cannot be read is the owner's 503, never an empty list.
    const listed = await nfsExports.list(exportsPath)
    if (listed.code === 'unreadable')
      throw new ConfigFileUnreadableError(listed.path, listed.reason)
    // Check each export's path at read time: missing = a stale line, not
    // answering = a hung mount under it (cr.35, through the executor).
    const { probes } = await checkSharePaths(executor, fstabPath, listed.items.map(item => item.export.path))
    const exports = listed.items.map(item => ({
      ...item.export,
      ...sharePathFields(probes.get(item.export.path)!),
      ...duplicateKeyWarning(item.export.path, item.entries.map(entry => entry.line), '/etc/exports', EXPORT_DUPLICATE),
    }))
    return { data: exports }
  })

  // --- GET /shares/nfs/:path — export detail (path is URL-encoded) --------
  server.get<{ Params: { path: string } }>('/shares/nfs/:path', async (request, reply) => {
    const pathParsed = AbsolutePath.safeParse(request.params.path)
    if (!pathParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid export path: ${pathParsed.error.issues[0]?.message}` } }
    }
    const path = pathParsed.data

    const found = await nfsExports.get(exportsPath, path)
    if (found.code === 'unreadable')
      throw new ConfigFileUnreadableError(found.path, found.reason)
    if (found.code !== 'ok') {
      reply.code(404)
      return { error: { code: 'NOT_FOUND', message: `Export '${path}' not found` } }
    }
    return {
      data: {
        ...found.item.export,
        ...sharePathFields((await checkSharePaths(executor, fstabPath, [found.item.export.path])).probes.get(found.item.export.path)!),
        // cr4.conf D-2: the same line-number warning the list carries.
        ...duplicateKeyWarning(path, found.item.entries.map(entry => entry.line), '/etc/exports', EXPORT_DUPLICATE),
      },
    }
  })

  // --- POST /shares/nfs — create an export -------------------------------
  server.post('/shares/nfs', async (request, reply) => {
    const bodyParsed = CreateNfsExportRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid create export request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    // cr.36r: the export path is canonicalised ONCE at the door with the lock
    // key's own normaliser (mirroring 0ef1284e): `/srv//x` and `/srv/x` are one
    // directory, so the PVE-territory claim, the exists-gate, the last-moment
    // backstop, the lock key and the written exports line all carry one
    // spelling — `/srv//x` can no longer slip past the `l.path === path`
    // compare and write a second line for a directory already exported.
    const exp = { ...bodyParsed.data, path: normalizeMountpointPath(bodyParsed.data.path) }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Share-path backstop (pvepool.1 review fixes): a path that is PVE's is
    // refused 409 PVE_MANAGED (cr.47b) — the SAME sharePathClaim answer the
    // SMB create refuses through: an export onto an OWNED dataset's
    // mountpoint, or under a `dir`
    // storage's configured path on a ZFS filesystem whose dataset could not be
    // resolved (review fix 5; a non-ZFS dir path such as /var/lib/vz is
    // allowed — caveat emptor, EPICS §2, ruled 2026-09-22). A path on a
    // sibling dataset's mountpoint, or on no PVE claim at all, passes. The PUT
    // below cannot move the path (it is the URL identity, only the client list
    // is replaced), so create is the one door to guard.
    // cr3.shares M4: only a positive "no claim" opens the door — a
    // footprint that could not see refuses (sharePathVerdictRefusal).
    // cr5.sl: a path reached through a symbolic link is refused first.
    const pathRefusal = await exportPathRefusal(exp.path)
    if (pathRefusal)
      return sendRefusal(reply, pathRefusal)

    // Story cr.43 item 2: existence answers 409 CONFLICT at the route, and
    // the same gate runs again in the job under the export's lock — a line
    // that appears while the create waits refuses there, so no duplicate
    // export line is ever written and a refused create never runs exportfs.
    const spec = nfsCreateGuardSpec(exp.path)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      'nfs.export.add',
      { ...identity, params: { path: exp.path } },
      // Ruling (j): the slot gate runs again here and the whole job holds the
      // export's lock — a line that appeared while the create waited arrives
      // as CONFLICT, before `exportfs -ra` runs even as the cr.13 baseline.
      guarded(spec, pre, async (_export, { updateProgress, bound }) => {
        updateProgress(`Adding NFS export ${exp.path}`)
        // The last-moment backstop (the mounts pattern) lives in the owner: a
        // line for the path that appeared while the change waited answers
        // `exists`, the create refuses with the CONFLICT sentence, and the
        // file keeps its bytes.
        const result = await nfsExports.create(executor, exportsPath, exp, { onStep: stepProgress(updateProgress) })
        const failed = settleChange(result, exp.path, bound.confirmed === true, updateProgress)
        if (failed !== null)
          throw failed
        return { created: exp.path }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- GET/PUT /shares/nfs/:path/access — the export row's Permissions ----
  // (access.1) An export carries no principal list, so there is no automatic
  // grant; this is the shared editor opened on the export's path, after the
  // fact. The export must exist in /etc/exports (the file is the truth).
  async function exportPathOr404(raw: string, reply: FastifyReply): Promise<string | null> {
    const pathParsed = AbsolutePath.safeParse(raw)
    if (!pathParsed.success) {
      reply.code(400)
      reply.send({ error: { code: 'VALIDATION_ERROR', message: `Invalid export path: ${pathParsed.error.issues[0]?.message}` } })
      return null
    }
    const found = await nfsExports.get(exportsPath, pathParsed.data)
    if (found.code === 'unreadable')
      throw new ConfigFileUnreadableError(found.path, found.reason)
    if (found.code !== 'ok') {
      reply.code(404)
      reply.send({ error: { code: 'NOT_FOUND', message: `Export '${pathParsed.data}' not found` } })
      return null
    }
    return pathParsed.data
  }

  server.get<{ Params: { path: string } }>('/shares/nfs/:path/access', async (request, reply) => {
    const path = await exportPathOr404(request.params.path, reply)
    if (!path)
      return reply
    return shareAccess.get(path, reply)
  })

  server.put<{ Params: { path: string } }>('/shares/nfs/:path/access', async (request, reply) => {
    const path = await exportPathOr404(request.params.path, reply)
    if (!path)
      return reply
    return shareAccess.put(path, { export: path }, request, reply)
  })

  // --- PUT /shares/nfs/:path — replace the client list -------------------
  server.put<{ Params: { path: string } }>('/shares/nfs/:path', async (request, reply) => {
    // The same export-path rule as the create door (cr.13 review): this path
    // is re-serialized into /etc/exports by replaceExport.
    const pathParsed = AbsolutePath.refine(isExportPath, EXPORT_PATH_MSG).safeParse(request.params.path)
    if (!pathParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid export path: ${pathParsed.error.issues[0]?.message}` } }
    }
    const path = pathParsed.data

    const bodyParsed = UpdateNfsExportRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid update export request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const exp = { path, clients: bodyParsed.data.clients }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.43: the line's existence answers 404 at the route, and the
    // route's edit is bound to the line's revision — the job writes a merge
    // of THIS line or refuses (NOT_FOUND when it vanished, STATE_CHANGED when
    // a hand edit moved it under the request).
    const spec = nfsUpdateGuardSpec(path)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      'nfs.export.set',
      { ...identity, params: { path } },
      // Ruling (j): id, the line's revision and the existence gate run again
      // here, and the whole job — the baseline reload included — holds the
      // export's lock.
      guarded(spec, pre, async (_exp, { updateProgress, bound }) => {
        updateProgress(`Updating NFS export ${path}`)
        // The owner's last-moment backstops answer `absent` and `duplicated`
        // (cr4.conf D-2) with the same refusals, and the change is bound to
        // the revision the guard confirmed (own.8 change 3).
        const result = await nfsExports.replace(executor, exportsPath, path, exp, {
          ifRevision: bound.revision,
          onStep: stepProgress(updateProgress),
        })
        const failed = settleChange(result, path, bound.confirmed === true, updateProgress)
        if (failed !== null)
          throw failed
        return { updated: path }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- DELETE /shares/nfs/:path — remove an export (confirmation-gated) --
  server.delete<{ Params: { path: string } }>('/shares/nfs/:path', async (request, reply) => {
    const pathParsed = AbsolutePath.safeParse(request.params.path)
    if (!pathParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid export path: ${pathParsed.error.issues[0]?.message}` } }
    }
    const path = pathParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.43: the gate answers the 404 at the route; the job re-runs it
    // under the export's lock, so removing an export that vanished while the
    // job waited fails NOT_FOUND instead of reporting success.
    const spec = nfsRemoveGuardSpec(path)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    // Removing an export is a live change: connected clients lose access on the
    // next `exportfs -ra`. Gate it behind a confirmation code (Principle 14).
    // The confirm names every line the delete removes, with that line's
    // clients (the owner's own entries): a path on several lines is one export
    // and the delete takes all of them.
    const confirmedItem = pre.object.item
    if (confirmedItem === null)
      return sendRefusal(reply, exportNotFound(path))
    if (!guardConfirm(confirmStore, request, reply, spec, pre, {
      validated: { path },
      address: ['path'],
      message: `Removing NFS export '${path}' revokes access for its clients`,
      warnings: [
        `Export '${path}' will be removed from /etc/exports and unexported immediately.`,
        `Any clients currently mounting '${path}' will lose access on the next access.`,
        ...confirmedItem.entries.map(entry => `Line ${entry.line}: ${serializeClients(entry.clients) || 'no clients'}`),
      ],
    })) {
      return reply
    }

    const job = jobQueue.submit(
      'nfs.export.remove',
      { ...identity, params: { path } },
      guarded(spec, pre, async (_exp, { updateProgress, bound }) => {
        updateProgress(`Removing NFS export ${path}`)
        // The owner removes every line for the path (cr4.conf D-2: the lines
        // differ only in clients, and one left behind would keep exporting
        // the path) and reports how many it took out; a path gone since the
        // reverify read answers `absent` with the 404 sentence.
        const result = await nfsExports.remove(executor, exportsPath, path, {
          ifRevision: bound.revision,
          onStep: stepProgress(updateProgress),
        })
        const failed = settleChange(result, path, bound.confirmed === true, updateProgress)
        if (failed !== null)
          throw failed
        return { removed: path, lines: result.code === 'written' ? result.removedLines : 0 }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })
}
