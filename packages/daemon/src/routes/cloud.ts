import type {
  CloudProvider,
  CloudRemote,
  CloudRemoteTestResult,
  CloudRemoteWrite,
  CloudSyncPreviewResult,
  CloudSyncPreviewTask,
  CloudSyncTask,
  CloudSyncTaskDetail,
  CloudSyncTaskView,
} from '@anas/shared'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { CommandExecutor } from '../executor/types.js'
import type { JobQueue } from '../jobs/queue.js'
import type { GuardPass, GuardReads, GuardSpec, ObjectView, Refusal } from '../safety/guard.js'
import type { CloudTaskStore } from '../services/cloud-units.js'
import type { RcloneConfigPaths, RcloneConfigRead } from '../services/rclone-config.js'
import type { TaskUnitEntryTask, TaskUnitRead } from '../services/task-units.js'
import { access, constants } from 'node:fs/promises'
import {
  BACKUP_SKIPPED_OFF_WEEK,
  BackupName,
  CloudRemoteName,
  CloudRemoteTestRequest as CloudRemoteTestRequestSchema,
  CloudRemoteUpdate as CloudRemoteUpdateSchema,
  CloudRemoteWrite as CloudRemoteWriteSchema,
  CloudSyncPreviewTask as CloudSyncPreviewTaskSchema,
  CloudSyncRunRequest,
  CloudSyncTaskRequest,
  CloudSyncTaskUpdateFields,
  cloudTaskUpdateBody,
  forbiddenMessage,
  mergeCloudSyncTaskUpdate,
  privilegeSatisfied,
  validateOwnClient,
  validateOwnClientUpdate,
} from '@anas/shared'
import { currentRequestAuthority, JobForbiddenError } from '../jobs/authority.js'
import { assertRunNotCancelled, ChildCancel } from '../jobs/child-cancel.js'
import { JobCancelledError, JobFailedDespiteCancelError } from '../jobs/queue.js'
import { READ_JOB_OPERATIONS, readJobCancel } from '../jobs/read-jobs.js'
import { listSections, parseRcloneConf } from '../parsers/rclone-conf.js'
import { directFromClientRefusal, TASK_RUNNER_USER } from '../runner-poll.js'
import { ConfirmStore } from '../safety/confirm.js'
import { guardCheck, guardConfirm, guarded, GuardRefusalError, sendRefusal, sourcePathsMoved, taskClaim, unheldClaimsRefusal } from '../safety/guard.js'
import { readAhrTopology } from '../services/ahr-topology.js'
import { notifyCloudRun } from '../services/cloud-notify.js'
import { checkPreviewSource, cloudPreviewDeps, PreviewRefusal, runPreview } from '../services/cloud-preview.js'
import { describeChange, describeTasks, destinationChanges, tasksReachingRemote } from '../services/cloud-retarget.js'
import { readCloudSourceView, runCloudSync } from '../services/cloud-runner.js'
import { cloudTasks, DEFAULT_SYSTEMD_DIR, DISABLED_HISTORY_NOTE, TaskStoreUnreadableError, validateSchedule } from '../services/cloud-units.js'
import { ConfigConflictError } from '../services/config-writer.js'
import { fstabFile } from '../services/fstab-file.js'
import { carriesViewMarker, normalizeOAuthToken, OAUTH_TOKEN_ERROR, RCLONE, rcloneBaseArgs, rcloneVersion, readConfig, remoteSectionIdentity, remotesReferencing, remotesWithHiddenReferences, removeRemote, trimProviders, viewMarkerRefusal, whitespaceSecretRefusal, writeRemote } from '../services/rclone-config.js'
import { testRemote } from '../services/rclone-probe.js'
import { pathSourceClaims, unlockedSourcesLine } from '../services/source-claims.js'
import { readSourceGuardFacts } from '../services/source-guard.js'
import { activeRunDeleteRefusal, effectiveSchedule, runStateUnreadableRefusal, taskEntryOrThrow, taskOrThrow, TaskUnitUnreadableError, unreadableUnitRows } from '../services/task-units.js'
import { zodIssue } from '../validation.js'
import { requireIdentity } from './identity.js'

/**
 * Cloud sync — remotes (story rclone.1) and TASKS (story rclone.2), DESIGN
 * "Cloud sync — rclone".
 *
 *   GET    /v1/cloud/providers        → rclone's backend catalogue, trimmed
 *   GET    /v1/cloud/remotes          → { rclone: {version, configFile, encrypted}, remotes }
 *   POST   /v1/cloud/remotes          → 202 job (surgical INI write + gate)
 *   PUT    /v1/cloud/remotes/:name    → 202 job (type immutable; 409 + confirm when it re-points tasks)
 *   DELETE /v1/cloud/remotes/:name    → 202 job (409 while a task references it)
 *   POST   /v1/cloud/remotes/test     → 202 read job → result { verdict, message } (bounded lsjson; cr.48)
 *   GET    /v1/cloud/tasks            → the grid: task + LOCAL-ONLY systemd status
 *   POST   /v1/cloud/tasks            → 202 job (remote must exist; schedule validated)
 *   POST   /v1/cloud/tasks/preview    → 202 read job → the dry run on the LIVE source (no notify; cr.48)
 *   GET    /v1/cloud/tasks/:name      → detail: consistency, nested, unit+timer, journal
 *   PUT    /v1/cloud/tasks/:name      → 202 job (update / enable / disable)
 *   DELETE /v1/cloud/tasks/:name      → 202 job (units only; the remote is untouched)
 *   POST   /v1/cloud/tasks/:name/run  → 202 job (guards → snapshot → rclone → notify)
 *
 * Two stores, one prefix. REMOTES live in ANAS's own rclone.conf — the service
 * layer (rclone-config.ts) owns the file, the secrets and the gate. TASKS are
 * the systemd units themselves (cloud-units.ts) — no second config source and
 * no scheduler of ANAS's own; every derivation behind them is local (systemd +
 * journald + the mount table).
 *
 * These routes are the doors:
 * identity via {@link requireIdentity}, mutations as jobs
 * answering 202 with the job ref, refusals as the standard error envelope
 * (`{ error: { code, message } }` — the code is what the gateway's
 * cross-node classifier keys on, the message names the thing: the duplicate,
 * the encrypted file, the referencing tasks), and one 503 when the node has
 * no rclone at all.
 * Secret option values arrive in plain text on the write body and are never
 * echoed back — reads carry `secretsSet` only.
 */

/** The one "no rclone on this node" sentence — names the fix in one verb. */
export const RCLONE_NOT_INSTALLED
  = 'rclone is not installed on this node — re-run install.sh, which installs it'

/**
 * The lost-race sentence (cr.16): rclone rewrote its own config file between
 * ANAS's read and ANAS's write (a token refresh), so the write was refused
 * rather than revert rclone's newer bytes. Carried by the failed job — the
 * retry reloads the current file and applies the edit again.
 */
export const RCLONE_CONFIG_CHANGED
  = 'rclone changed its config file while ANAS was editing it — reload and retry'

/**
 * What cancelling a cloud sync run leaves behind — the confirm dialog's
 * consequence sentence, verbatim from the rclone.5 story.
 */
export const CLOUD_CANCEL_CONSEQUENCE = 'Files already copied stay at the destination. A sync run stopped '
  + 'part-way leaves the destination between two states until the next run completes.'

/**
 * The empty-path refusal for an SMB remote (cloudproof.1 finding 4, 0.4.1):
 * rclone's smb backend names the SHARE as the first path component, so an
 * empty path addresses the share LIST — and the Test door probes the remote
 * root, which cannot catch it. Only a real run would fail. The wizard carries
 * the same fact as a hint; the save refuses it outright.
 */
export const SMB_PATH_REQUIRED_ERROR
  = 'An SMB remote needs a path that starts with the share name (share/folder).'

/** The encrypted-config refusal (DESIGN: ANAS neither prompts nor stores the passphrase). */
const CONFIG_ENCRYPTED_ERROR = 'rclone\'s configuration file is password-protected; ANAS manages it only unencrypted'

/** The "rclone is missing" sentinel — the availability probe, or a spawn ENOENT. */
class RcloneNotInstalledError extends Error {
  constructor() {
    super(RCLONE_NOT_INSTALLED)
    this.name = 'RcloneNotInstalledError'
  }
}

/**
 * The remote update door's object view (cr.64c, cr.63 (j); cr.64cr;
 * cr.64b2-ii step 4): the remote as rclone.conf holds it NOW, bound by its
 * name + {@link remoteSectionIdentity} (a keyed digest of the section's
 * non-secret facts — nothing derivable from a secret, and a secret rotation
 * is the same remote). Both the confirmed retarget and the plain options-only
 * update read through it: the route binds what it read, and the job —
 * `guarded`, ruling (j) — re-reads and compares before it writes, so a
 * section deleted and re-created while the job waited is IDENTITY_MISMATCH
 * and nothing is written.
 */
function remoteView(name: string, readCurrent: () => Promise<RcloneConfigRead>): ObjectView<CloudRemote> {
  const current = (reads: GuardReads): Promise<RcloneConfigRead> => reads.once('rclone.conf', readCurrent)
  return {
    what: `remote '${name}'`,
    read: async (reads) => {
      const now = await current(reads)
      if (now.encrypted)
        throw new Error(CONFIG_ENCRYPTED_ERROR)
      return now.remotes.find(r => r.name === name) ?? null
    },
    id: async (_remote, reads) => {
      const section = remoteSectionIdentity((await current(reads)).text, name)
      return section === null ? null : { remote: name, section }
    },
    unbound: () => `remote '${name}' could not be bound to its section in rclone.conf — refusing the update`,
  }
}

/**
 * Third review: a remote whose reference option the views HIDE may point at
 * `name` — that cannot be read, so a delete is refused, naming each such
 * remote and option. Null when there is none.
 */
function hiddenReferenceRefusal(remotes: CloudRemote[], name: string): string | null {
  const hidden = remotesWithHiddenReferences(remotes, name)
  if (hidden.length === 0)
    return null
  return `whether remote '${name}' is referenced cannot be told: ${hidden.map(h => `remote '${h.remote}' option '${h.key}'`).join(', ')} carries inline settings, which are hidden - `
    + 'rewrite it as plain remote:path references, or remove it first. This refusal has no confirm bypass.'
}

/**
 * The INLINE (unsaved form) task preview's job operation (cr3, coordinator's
 * decision on the second review): not a `read.` operation, so the queue's
 * backstop and the cancel door hold it to Sys.Modify. A saved task's preview
 * stays the read job `read.cloud.preview`.
 */
export const INLINE_PREVIEW_OPERATION = 'cloud.task.preview'

/**
 * The UNSAVED remote Test's job operation (review of cr3, C1 depth): not a
 * `read.` operation — options a requester typed can act on the node — so
 * the queue's backstop and the cancel door hold it to Sys.Modify.
 */
export const UNSAVED_TEST_OPERATION = 'cloud.remote.test'

/**
 * cr3 CLOUD-C1: the refusal of an UNSAVED remote Test for a request without
 * `Sys.Modify` on `/`, or null when it may proceed. The same error (and so the
 * same 403 FORBIDDEN sentence, naming `Sys.Modify`) the job queue answers for
 * any non-read job: the server's error handler turns it into the reply.
 * `null` authority is the daemon's own work — no HTTP request reached here.
 */
function unsavedTestRefusal(fallbackUser: string): JobForbiddenError | null {
  const authority = currentRequestAuthority()
  if (authority === null)
    return null
  if (authority.privileges !== null && privilegeSatisfied(authority.privileges, 'Sys.Modify'))
    return null
  const held = authority.privileges === null
    ? (authority.problem ?? 'no privileges')
    : `holds ${authority.privileges.length > 0 ? authority.privileges.join(',') : 'no privilege'} on /`
  return new JobForbiddenError(authority.user ?? fallbackUser, 'Sys.Modify', UNSAVED_TEST_OPERATION, `an unsaved remote's options can act on the node (${held})`)
}

/**
 * Default availability probe: is the whitelisted binary there and executable?
 * Stateless — asked fresh every time, never cached (Principle 11). The dev
 * mock overrides it (nothing is ever really spawned there), and the tests do
 * too (a test host may or may not carry /usr/bin/rclone).
 */
async function rcloneIsInstalled(): Promise<boolean> {
  try {
    await access(RCLONE, constants.X_OK)
    return true
  }
  catch {
    return false
  }
}

export interface CloudRouteOptions {
  executor: CommandExecutor
  jobQueue: JobQueue
  /** The rclone config store paths (`defaultRcloneConfigPaths()` in prod). */
  paths: RcloneConfigPaths
  /**
   * The cloud task store (the `anas-cloud-*` units ARE it). The server builds it
   * once on its resolved unit dir; a plugin registered alone keeps the default
   * store on the same directory the old `systemdDir` default named.
   */
  store?: CloudTaskStore
  /** The fstab the run's source guard reads (Mounts' path; overridable for tests). */
  fstabPath?: string
  /** PVE storage.cfg for the consistency derivation (env/default when absent). */
  storagePath?: string
  /** The server's resolved mdadm.conf path — the AHR reads ask the same file. */
  mdadmConfPath?: string
  /**
   * The cloud sync task names referencing `name` (the delete refusal's hard
   * 409 names them). Defaults to the REAL task store (rclone.2); the override
   * exists so a test can drive the refusal without writing unit files.
   */
  referencingTasks?: (name: string) => Promise<string[]>
  /**
   * Is the rclone binary present and executable? Defaults to a real
   * `access(X_OK)` probe. The dev mock overrides it to `true`, and tests
   * override it to `false` to prove the 503 door.
   */
  rcloneAvailable?: () => Promise<boolean>
  /**
   * The daemon's ONE confirm store (story ident.4 (b): a remote PUT that
   * re-points tasks is a 409 + confirm). Optional so a test that registers the
   * plugin alone still works; absent, the plugin keeps its own store.
   */
  confirmStore?: ConfirmStore
}

export async function cloudRoutes(server: FastifyInstance, opts: CloudRouteOptions) {
  const { executor, jobQueue, paths, mdadmConfPath } = opts
  const available = opts.rcloneAvailable ?? rcloneIsInstalled
  const store = opts.store ?? cloudTasks(DEFAULT_SYSTEMD_DIR)
  const fstabPath = opts.fstabPath ?? fstabFile.configuredPath()
  // The real store answers the remotes DELETE refusal now that it exists
  // (rclone.1 shipped the hook against an empty store).
  const referencingTasks = opts.referencingTasks ?? (name => store.tasksReferencingRemote(name))
  const confirmStore = opts.confirmStore ?? new ConfirmStore()

  /**
   * cr3 CORE-L9: is this request bounded as a READER (no Sys.Modify)? Null
   * authority is the daemon's own work.
   */
  function boundedReader(): { user: string | undefined } | null {
    const authority = currentRequestAuthority()
    if (authority === null || (authority.privileges !== null && privilegeSatisfied(authority.privileges, 'Sys.Modify')))
      return null
    return { user: authority.user }
  }

  /** Refuse before the call: the availability probe (no binary → the sentinel). */
  async function requireRclone(): Promise<void> {
    if (!(await available()))
      throw new RcloneNotInstalledError()
  }

  /**
   * The one OAuth-token normalisation at this boundary: a `token` option is
   * the pasted `rclone authorize` output, and the daemon accepts exactly the
   * text the dialog's field accepts — marker lines and one layer of quotes
   * stripped, a JSON object required ({@link OAUTH_TOKEN_ERROR} is the field's
   * own inline sentence). Empty stays empty (the dialog's "(unchanged)" and
   * the update route's keep-as-stored marker). Returns the options with the
   * normalised token in place — the value that reaches the file and the probe
   * — or null when the paste is not a JSON object and the door answers the
   * 400 instead of letting rclone fail with a Go unmarshal error. `token` is
   * secret only by the NAME rule (rclone does not type it IsPassword): the
   * obscure/secret handling is untouched.
   */
  function normalizeTokenOption(options: Record<string, string>): Record<string, string> | null {
    if (!Object.hasOwn(options, 'token'))
      return options
    const res = normalizeOAuthToken(options.token)
    if (!res.ok)
      return null
    return res.value === options.token ? options : { ...options, token: res.value }
  }

  /**
   * The 503 door every endpoint shares. A missing binary surfaces two ways:
   * the availability probe before the call (the test endpoint's `timeout`
   * wrapper would otherwise hide the spawn failure behind an exit 127), and
   * the executor's spawn ENOENT on a direct `rclone` exec (prod rejects on
   * ENOENT instead of returning an exit code — issue #6). Both become the
   * one install sentence, never Node's raw `spawn /usr/bin/rclone ENOENT`.
   */
  async function guard503<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn()
    }
    catch (err) {
      if (err instanceof RcloneNotInstalledError || (err as NodeJS.ErrnoException).code === 'ENOENT') {
        reply.code(503)
        await reply.send({ error: { code: 'UNAVAILABLE', message: RCLONE_NOT_INSTALLED } })
        return undefined
      }
      // cr3 CLOUD-L8: which tasks use a remote could not be read — the
      // delete refusal and the retarget confirm fail closed, naming why.
      if (err instanceof TaskStoreUnreadableError) {
        reply.code(503)
        await reply.send({ error: { code: 'UNAVAILABLE', message: err.message } })
        return undefined
      }
      throw err
    }
  }

  /**
   * Wrap a job body: a binary that vanished after the 202 fails the job with
   * the sentence. cr.16 — a config write that found the file changed under it
   * (rclone refreshed a token between ANAS's read and write) fails the job
   * with the reload-and-retry sentence: the remote mutations are 202 jobs, so
   * like shares-smb's `asJobError` for `editConfig`'s ConfigConflictError, the
   * answer the client gets is the failed job carrying this message, not a
   * synchronous 409 — the 409-shaped conflicts on these doors (duplicate,
   * encrypted, referenced) are all prechecks that answer before the 202.
   */
  function rcloneJob<T>(fn: () => Promise<T>): Promise<T> {
    return (async () => {
      try {
        return await fn()
      }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT')
          throw new Error(RCLONE_NOT_INSTALLED)
        if (err instanceof ConfigConflictError)
          throw new Error(RCLONE_CONFIG_CHANGED)
        throw err
      }
    })()
  }

  /** rclone's last non-empty output line (stderr first — its log lines live there). */
  function lastLine(result: { stdout: string, stderr: string, exitCode: number }): string {
    const lines = `${result.stderr}\n${result.stdout}`.split('\n').map(l => l.trim()).filter(l => l !== '')
    return lines.at(-1) ?? ''
  }

  /** The trimmed provider catalogue — `config providers`, read per request (no cache). */
  async function providers(): Promise<CloudProvider[]> {
    const result = await executor.exec(RCLONE, [...rcloneBaseArgs(paths.configFile), 'config', 'providers'])
    if (result.exitCode !== 0)
      throw new Error(`rclone config providers failed: ${lastLine(result) || `exit ${result.exitCode}`}`)
    return trimProviders(JSON.parse(result.stdout))
  }

  /**
   * The save-time own-OAuth-client guard (rclone.4 rider, human-pass finding
   * 2026-09-26): a non-empty `client_id` silently overrides rclone's built-in
   * client, and a refresh token issued by the built-in one can never be
   * refreshed under a made-up one — the Test verdict cannot catch it (it does
   * not refresh). The shared rule answers the sentence; the door answers 400
   * with it, before anything is written or probed.
   */
  function ownClientRefusal(backend: string, options: Record<string, string>): string | null {
    const verdict = validateOwnClient(backend, options)
    return verdict.ok ? null : verdict.message
  }

  /**
   * The encrypted-file refusal, the same sentence on every mutation door.
   * Sends and voids: a precheck that refuses has already replied, and the
   * `null` it returns is the "already refused" sentinel the handlers check —
   * a refusal object must never be mistaken for the precheck's data.
   */
  function refuseEncrypted(reply: FastifyReply): void {
    reply.code(409).send({ error: { code: 'CONFLICT', message: CONFIG_ENCRYPTED_ERROR } })
  }

  // --- GET /cloud/providers — the backend catalogue -------------------------
  server.get('/cloud/providers', async (request, reply) => {
    const data = await guard503(reply, providers)
    if (data === undefined)
      return undefined
    return { data }
  })

  // --- GET /cloud/remotes — the remotes of the node's own rclone.conf -------
  server.get('/cloud/remotes', async (request, reply) => {
    const data = await guard503(reply, async () => {
      const [version, provs] = await Promise.all([rcloneVersion(executor), providers()])
      // The providers ride along so `secretsSet` uses rclone's own IsPassword
      // fact, not the name rule alone.
      const read = await readConfig(paths, executor, provs)
      return {
        rclone: { version, configFile: paths.configFile, encrypted: read.encrypted },
        remotes: read.remotes,
      }
    })
    if (data === undefined)
      return undefined
    return { data }
  })

  // --- POST /cloud/remotes — add a remote (202 job) -------------------------
  server.post('/cloud/remotes', async (request, reply) => {
    const parsed = CloudRemoteWriteSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid remote: ${zodIssue(parsed.error)}` } }
    }
    const input = parsed.data
    const normalized = normalizeTokenOption(input.options)
    if (normalized === null) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: OAUTH_TOKEN_ERROR } }
    }
    input.options = normalized
    const ownClient = ownClientRefusal(input.type, input.options)
    if (ownClient !== null) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: ownClient } }
    }
    // Second review of cr3: a whitespace-only secret, and the redaction
    // marker on a NEW remote (nothing stored to keep), are refused here.
    const createRefusal = whitespaceSecretRefusal(input.options, input.type)
      ?? (Object.values(input.options).some(v => carriesViewMarker(v)) ? `an option carries the marker a hidden or redacted view shows - a new remote has no stored value to keep; type the value` : null)
    if (createRefusal !== null) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: createRefusal } }
    }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    const provs = await guard503(reply, async (): Promise<CloudProvider[] | null> => {
      await requireRclone()
      const catalog = await providers()
      const current = await readConfig(paths, executor, catalog)
      if (current.encrypted) {
        refuseEncrypted(reply)
        return null
      }
      if (current.remotes.some(r => r.name === input.name)) {
        reply.code(409).send({ error: { code: 'CONFLICT', message: `remote '${input.name}' already exists` } })
        return null
      }
      return catalog
    })
    if (provs === undefined || provs === null)
      return undefined

    const job = jobQueue.submit(
      'cloud.remote.create',
      { ...identity, params: { remote: input.name, type: input.type } },
      async () => rcloneJob(() => writeRemote(paths, executor, input, { providers: provs, mode: 'create' })),
    )
    reply.code(202)
    return { job }
  })

  // --- PUT /cloud/remotes/:name — update options (202 job) ------------------
  server.put<{ Params: { name: string } }>('/cloud/remotes/:name', async (request, reply) => {
    const nameParsed = CloudRemoteName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid remote name: ${zodIssue(nameParsed.error)}` } }
    }
    const name = nameParsed.data

    // Fastify parses a JSON primitive ("x") happily — it is not an object,
    // and `'type' in body` would throw on it. Treat it as no body at all: the
    // schema below answers the 400, naming the field it wanted.
    const body = typeof request.body === 'object' && request.body !== null
      ? request.body as Record<string, unknown>
      : {}
    if ('type' in body) {
      // Checked BEFORE the schema (zod would strip the key and the retype
      // would sail through as an options-only update).
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: 'type is immutable — create a new remote' } }
    }
    const parsed = CloudRemoteUpdateSchema.safeParse(body)
    if (!parsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid remote update: ${zodIssue(parsed.error)}` } }
    }
    // cr3 (operator ruling 2026-11-14): `null` CLEARS an option, a stored
    // secret included. The values to write and the keys to clear are split
    // here; the token normalisation reads only what is written.
    const cleared = Object.entries(parsed.data.options).filter(([, v]) => v === null).map(([k]) => k).sort()
    const setOptions: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.data.options)) {
      if (v !== null)
        setOptions[k] = v
    }
    const normalized = normalizeTokenOption(setOptions)
    if (normalized === null) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: OAUTH_TOKEN_ERROR } }
    }
    {
      const blank = whitespaceSecretRefusal(normalized, '')
      if (blank !== null) {
        reply.code(400)
        return { error: { code: 'VALIDATION_ERROR', message: blank } }
      }
    }
    /** The update as judged: the values written, `null` for each key cleared. */
    const input: { options: Record<string, string | null> } = {
      options: { ...normalized, ...Object.fromEntries(cleared.map(k => [k, null])) },
    }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    interface UpdateDoor { spec: GuardSpec<CloudRemote>, pass: GuardPass<CloudRemote>, section: string }
    const precheck = await guard503(reply, async (): Promise<{ catalog: CloudProvider[], type: string, door: UpdateDoor } | null> => {
      await requireRclone()
      const catalog = await providers()
      const current = await readConfig(paths, executor, catalog)
      if (current.encrypted) {
        refuseEncrypted(reply)
        return null
      }
      const existing = current.remotes.find(r => r.name === name)
      if (!existing) {
        reply.code(404).send({ error: { code: 'NOT_FOUND', message: `remote '${name}' does not exist` } })
        return null
      }
      // The update door judges the fields against the STORED backend's type —
      // and (cr3 CLOUD-M5) the pair the update LEAVES: the body is the
      // dialog's diff, so an unchanged client_id is absent and a stored
      // client_secret is named only in secretsSet. Judging the diff alone
      // refused every secret rotation of a remote with its own client.
      const ownVerdict = validateOwnClientUpdate(existing.type, input.options, existing)
      const ownClient = ownVerdict.ok ? null : ownVerdict.message
      if (ownClient !== null) {
        reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: ownClient } })
        return null
      }
      // cr.64b2-ii step 4: EVERY update job — retarget or plain — is bound to
      // the section the route read: name + remoteSectionIdentity. The route
      // binds it, the job's `guarded` re-reads and compares before it writes,
      // and writeRemote compares once more under the per-file lock
      // (expectSection) — a section deleted or re-created while the job waits
      // is IDENTITY_MISMATCH with nothing written, never an update of a
      // namesake. (cr.64cr covered the confirmed retarget half; the plain
      // options-only path re-checked nothing and could land its options on a
      // re-created remote of another type.)
      const section = remoteSectionIdentity(current.text, name)
      if (section === null) {
        reply.code(409).send({ error: { code: 'CONFLICT', message: `remote '${name}' could not be bound to its section in rclone.conf — refusing the update` } })
        return null
      }
      // Third review: a value sent back from a HIDDEN or redacted view is kept
      // only when it is that view unchanged; anything else is refused HERE,
      // before a job exists ("re-enter the whole value").
      const storedRaw = listSections(parseRcloneConf(current.text)).find(sec => sec.name === name)?.values ?? {}
      for (const [key, value] of Object.entries(normalized)) {
        const refusal = viewMarkerRefusal(key, value, storedRaw[key])
        if (refusal !== null) {
          reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: refusal } })
          return null
        }
      }
      // Story ident.4 (b), audit #15: an update that changes WHERE the remote
      // points re-points every task syncing through it — directly or through
      // a wrapper — so it is a 409 + confirm naming them. cr.64c (cr.63 (j)):
      // the legacy confirmGate signed only {remote, changes} — a same-name
      // remote deleted and re-created inside the TTL replayed the code onto a
      // different remote. The code now rides guardConfirm, bound to the
      // remote's identity: its name plus remoteSectionIdentity — cr.64cr: a
      // keyed digest of the section's NON-secret facts, never a hash over
      // its plaintext secrets (cr.64c's sha256 was an offline oracle in the
      // IDENTITY_MISMATCH reply), and a secret rotation is the same remote —
      // so a re-created section (another type, provider or endpoint) is 409
      // IDENTITY_MISMATCH, and a replay with different changes is 409
      // CONFIRM_SCOPE_CHANGED naming the field. The job re-gates the bound
      // identity (guarded, and again under writeRemote's file lock). A confirm
      // signs the NAME of every field it writes, never a value (operator
      // ruling 2026-10-17, §2 Safety altitudes): `optionKeys` signs the sorted
      // names of the options this update will write — a replay inside the TTL
      // that adds, removes or renames an option answers 409 CONFIRM_SCOPE_CHANGED
      // naming the field, and describeField prints only the NAMES
      // (`optionKeys ["endpoint"]`), never a value. The VALUES are not signed:
      // `changes` keeps the destination half (by the retarget rule its values
      // stay non-secret), the rest of the option values would be secrets, and
      // signing one would echo it into the 409 — so a secret rotation with the
      // same keys is the same request.
      // A cleared destination option is a removal ('' in the change list).
      // Judged on the STORED values (a hidden view reads one marker whatever
      // it holds); a value kept from its view is no change.
      const asWritten = Object.fromEntries(Object.entries(normalized).map(([k, v]) => [k, carriesViewMarker(v) ? (storedRaw[k] ?? v) : v]))
      const changes = destinationChanges(existing, { ...asWritten, ...Object.fromEntries(cleared.map(k => [k, ''])) }, catalog, storedRaw)
      const pass: GuardPass<CloudRemote> = {
        object: existing,
        bound: { id: { remote: name, section } },
        advisories: [],
        locks: [],
      }
      let retargetSpec: GuardSpec<CloudRemote> | null = null
      if (changes.length > 0) {
        const tasks = await tasksReachingRemote(current.remotes, name, referencingTasks)
        if (tasks.length > 0) {
          retargetSpec = {
            operation: 'cloud.remote.retarget',
            object: remoteView(name, () => readConfig(paths, executor, catalog)),
            gates: [],
          }
          if (!guardConfirm(confirmStore, request, reply, retargetSpec, pass, {
            validated: {
              remote: name,
              changes: changes.map(c => [c.key, c.to]),
              // The options the update will write, NAMES only, sorted — the
              // values stay unsigned by the ruling (cr.66).
              optionKeys: Object.keys(input.options).sort(),
            },
            address: ['remote'],
            message: `Changing where remote '${name}' points re-points cloud sync task(s): ${describeTasks(tasks)}`,
            warnings: [
              `Tasks that sync through it: ${describeTasks(tasks)}`,
              ...changes.map(describeChange),
              `Every listed task will sync to the new destination on its next run; a sync task makes that destination match its source, deleting what is there and not in the source.`,
            ],
          })) {
            return null
          }
        }
      }
      const door: UpdateDoor = {
        spec: retargetSpec ?? {
          operation: 'cloud.remote.update',
          object: remoteView(name, () => readConfig(paths, executor, catalog)),
          gates: [],
        },
        pass,
        section,
      }
      return { catalog, type: existing.type, door }
    })
    if (precheck === undefined || precheck === null)
      return undefined

    // The write needs a CloudRemoteWrite: the name + the EXISTING type (the
    // service re-checks it under the lock — a drift cannot slip through).
    const write: CloudRemoteWrite = { name, type: precheck.type, options: normalized }
    const { door } = precheck
    const update = (): Promise<CloudRemote> => writeRemote(paths, executor, write, {
      providers: precheck.catalog,
      mode: 'update',
      expectSection: door.section,
      ...(cleared.length ? { clear: cleared } : {}),
    })
    // cr.64cr item 5 (ruling (j)) and cr.64b2-ii step 4: the job re-reads the
    // remote and re-gates the bound identity before it writes (`guarded`), and
    // writeRemote compares it once more under the per-file lock — the job can
    // wait behind a delete + re-create of the same name for the queue or for
    // that lock. The confirmed retarget rode this door since cr.64cr; the
    // plain options-only update rides it too now, without a confirm (it is
    // not a dangerous op — only the identity binding is shared).
    const job = jobQueue.submit(
      'cloud.remote.update',
      { ...identity, params: { remote: name } },
      async (updateProgress, ctx) => rcloneJob(() => guarded(door.spec, door.pass, async () => update())(updateProgress, ctx)),
    )
    reply.code(202)
    return { job }
  })

  // --- DELETE /cloud/remotes/:name — remove the section (202 job) -----------
  server.delete<{ Params: { name: string } }>('/cloud/remotes/:name', async (request, reply) => {
    const nameParsed = CloudRemoteName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid remote name: ${zodIssue(nameParsed.error)}` } }
    }
    const name = nameParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    const precheck = await guard503(reply, async (): Promise<{ existing: CloudRemote, section: string } | null> => {
      await requireRclone()
      const current = await readConfig(paths, executor)
      if (current.encrypted) {
        refuseEncrypted(reply)
        return null
      }
      const existing = current.remotes.find(r => r.name === name)
      if (!existing) {
        reply.code(404).send({ error: { code: 'NOT_FOUND', message: `remote '${name}' does not exist` } })
        return null
      }
      // cr3 CLOUD-L9: the delete is bound to the section the route read —
      // name + remoteSectionIdentity, as the update door is (cr.64b2-ii).
      const section = remoteSectionIdentity(current.text, name)
      if (section === null) {
        reply.code(409).send({ error: { code: 'CONFLICT', message: `remote '${name}' could not be bound to its section in rclone.conf — refusing the removal` } })
        return null
      }
      // The hard refusal (rclone.2 wires the real store behind the hook):
      // deleting a remote a task still names would strand the task's units.
      const refs = await referencingTasks(name)
      if (refs.length > 0) {
        reply.code(409).send({
          error: { code: 'CONFLICT', message: `remote '${name}' is used by cloud sync task(s): ${refs.join(', ')} — remove or retarget them first` },
        })
        return null
      }
      // The same refusal for remote-to-remote references (cloudproof.2
      // finding 4): deleting the remote a crypt/alias/union/… wrapper still
      // names strands the wrapper — every later use fails with rclone's
      // "didn't find section in config file".
      const wrappedBy = remotesReferencing(current.remotes, name)
      if (wrappedBy.length > 0) {
        reply.code(409).send({
          error: { code: 'CONFLICT', message: `remote '${name}' is referenced by remote(s): ${wrappedBy.join(', ')}. Remove them first. This refusal has no confirm bypass.` },
        })
        return null
      }
      const unknownRefs = hiddenReferenceRefusal(current.remotes, name)
      if (unknownRefs !== null) {
        reply.code(409).send({ error: { code: 'CONFLICT', message: unknownRefs } })
        return null
      }
      return { existing, section }
    })
    if (precheck === undefined || precheck === null)
      return undefined

    // cr3 CLOUD-L9: the job re-reads the remote and re-gates the bound
    // identity before it removes (`guarded`), and removeRemote compares once
    // more under the per-file lock: DELETE#1 queued, the remote removed and
    // RE-CREATED meanwhile — DELETE#1 is IDENTITY_MISMATCH, the new remote
    // stays.
    const removeSpec: GuardSpec<CloudRemote> = {
      operation: 'cloud.remote.remove',
      object: remoteView(name, () => readConfig(paths, executor)),
      gates: [],
    }
    const removePass: GuardPass<CloudRemote> = {
      object: precheck.existing,
      bound: { id: { remote: name, section: precheck.section } },
      advisories: [],
      locks: [],
    }
    const job = jobQueue.submit(
      'cloud.remote.remove',
      { ...identity, params: { remote: name } },
      async (removeProgress, ctx) => rcloneJob(() => guarded(removeSpec, removePass, async () => {
        // cr.41: the reference checks RE-RUN in the job — a task or a wrapper
        // remote created after the route's check must not be stranded on a
        // removed section. The 409s carry the route's codes so the UI reads a
        // job refusal like the 409 it would have got.
        const current = await readConfig(paths, executor)
        const refs = await referencingTasks(name)
        if (refs.length > 0) {
          throw new GuardRefusalError({
            status: 409,
            code: 'CONFLICT',
            message: `remote '${name}' is used by cloud sync task(s): ${refs.join(', ')} — remove or retarget them first`,
          })
        }
        const wrappedBy = remotesReferencing(current.remotes, name)
        if (wrappedBy.length > 0) {
          throw new GuardRefusalError({
            status: 409,
            code: 'CONFLICT',
            message: `remote '${name}' is referenced by remote(s): ${wrappedBy.join(', ')}. Remove them first.`,
          })
        }
        const unknownRefs = hiddenReferenceRefusal(current.remotes, name)
        if (unknownRefs !== null)
          throw new GuardRefusalError({ status: 409, code: 'CONFLICT', message: unknownRefs })
        await removeRemote(paths, executor, name, { expectSection: precheck.section })
        return { removed: name }
      })(removeProgress, ctx)),
    )
    reply.code(202)
    return { job }
  })

  // --- POST /cloud/remotes/test — bounded lsjson, a READ job (cr.48) --------
  // 202 + a job whose result is the verdict: a slow remote is waited for (up
  // to PROBE_TIMEOUT_S) and the dialog's Cancel stops the probe's process
  // group. The validation and the 503 door answer before the 202; a remote
  // the config file does not carry fails the JOB with the not-found sentence
  // (that fact comes from rclone's own answer, inside the job).
  server.post('/cloud/remotes/test', async (request, reply) => {
    const parsed = CloudRemoteTestRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid test request: ${zodIssue(parsed.error)}` } }
    }
    const req = parsed.data
    // The unsaved dialog's token paste is normalised here too — the probe is
    // served the same text the save would write.
    if (req.remote) {
      const normalized = normalizeTokenOption(req.remote.options)
      if (normalized === null) {
        reply.code(400)
        return { error: { code: 'VALIDATION_ERROR', message: OAUTH_TOKEN_ERROR } }
      }
      req.remote.options = normalized
      const blank = whitespaceSecretRefusal(req.remote.options, req.remote.type)
      if (blank !== null) {
        reply.code(400)
        return { error: { code: 'VALIDATION_ERROR', message: blank } }
      }
      // An edit's Test (cr3 CLOUD-L11) is judged with the stored secret in
      // the precheck below, once the stored remote has been read.
      const ownClient = req.keepStoredSecrets === true ? null : ownClientRefusal(req.remote.type, req.remote.options)
      if (ownClient !== null) {
        reply.code(400)
        return { error: { code: 'VALIDATION_ERROR', message: ownClient } }
      }
    }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // cr3 CLOUD-C1: the UNSAVED arm hands rclone options the requester typed,
    // and rclone acts on some of them as root before it lists anything
    // (webdav `bearer_token_command` runs a command; cache `chunk_path` /
    // `db_path` create directories). That is not a read, so it needs what a
    // save of the same options needs: Sys.Modify. Only the `{name}` arm stays
    // the read job Sys.Audit may start — it can use only remotes a Sys.Modify
    // user already saved. The gateway admits the path on Sys.Audit (it
    // classifies read jobs by path only), so the daemon, which has the
    // request's privileges, refuses here with the job queue's own sentence.
    if (req.remote) {
      const refusal = unsavedTestRefusal(identity.user)
      if (refusal) {
        request.log.warn(`[authz] cloud.remote.test refused: ${refusal.user} (${refusal.reason}) asked to test an unsaved remote of type '${req.remote.type}'`)
        reply.code(403)
        return { error: { code: 'FORBIDDEN', message: refusal.message } }
      }
    }

    const ready = await guard503(reply, async (): Promise<true | null> => {
      await requireRclone()
      // cr3 CLOUD-L11: an edit's Test borrows the stored secrets of the saved
      // remote it edits — which must exist, be of the dialog's type, and leave
      // the own-client pair whole (CLOUD-M5's rule: a blank client_secret is
      // the stored one).
      if (req.remote && req.keepStoredSecrets === true) {
        const current = await readConfig(paths, executor, await providers())
        if (current.encrypted) {
          refuseEncrypted(reply)
          return null
        }
        const stored = current.remotes.find(r => r.name === req.remote!.name)
        if (!stored) {
          reply.code(404).send({ error: { code: 'NOT_FOUND', message: `remote '${req.remote.name}' does not exist` } })
          return null
        }
        if (stored.type !== req.remote.type) {
          reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: `remote '${stored.name}' is saved as type '${stored.type}', not '${req.remote.type}'` } })
          return null
        }
        const typedSecret = (req.remote.options.client_secret ?? '') !== ''
        const pair = {
          ...req.remote.options,
          client_secret: typedSecret
            ? req.remote.options.client_secret!
            : (stored.secretsSet.includes('client_secret') && !(req.clearedSecrets ?? []).includes('client_secret') ? 'stored' : ''),
        }
        const ownClient = ownClientRefusal(req.remote.type, pair)
        if (ownClient !== null) {
          reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: ownClient } })
          return null
        }
      }
      return true
    })
    if (ready === undefined || ready === null)
      return undefined

    const label = req.name ?? req.remote?.name ?? ''
    // Review of cr3 (C1 depth): only the SAVED arm is a read job. The UNSAVED
    // arm is its own non-read operation, so the job queue's privilege
    // backstop (jobs/authority.ts) holds it to Sys.Modify as well, and its
    // cancel needs Sys.Modify — a reader cannot stop a Modify user's Test.
    const job = jobQueue.submit(
      req.remote ? UNSAVED_TEST_OPERATION : READ_JOB_OPERATIONS.cloudRemoteTest,
      // The job IS the audit record now (submitted + finished lines); before
      // cr.48 a stand-in job carried the verdict in its params.
      { ...identity, params: { remote: req.name ?? req.remote?.type, path: req.path ?? '' } },
      async (_progress, ctx): Promise<CloudRemoteTestResult> => {
        // FIRST, so a running Test always has its hook (the cancel route
        // never answers "not cancellable" for one).
        const cancel = readJobCancel(ctx, 'rclone lsjson', `Test of remote '${label}'`)
        return rcloneJob(async () => {
          // The catalogue is needed only for the UNSAVED target (it decides
          // which option values are password-typed and go in obscured on the
          // env).
          const provs = req.remote ? await providers() : undefined
          return testRemote(executor, paths, {
            name: req.name,
            remote: req.remote,
            ...(req.keepStoredSecrets === true ? { keepStoredSecrets: true, clearedSecrets: req.clearedSecrets ?? [] } : {}),
          }, {
            path: req.path,
            providers: provs,
            onSpawn: cancel.onSpawn,
            checkpoint: cancel.checkpoint,
          })
        })
      },
    )
    reply.code(202)
    return { job }
  })

  // =========================================================================
  //  Tasks (rclone.2) — the units ARE the store
  // =========================================================================

  /** Parse + validate a task name from the URL, replying 400 itself on failure. */
  function taskName(raw: string, reply: FastifyReply): string | null {
    const parsed = BackupName.safeParse(raw)
    if (parsed.success)
      return parsed.data
    reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: `Invalid task name: ${zodIssue(parsed.error)}` } })
    return null
  }

  /**
   * The save-time checks a task must pass, in the order that makes the
   * refusal most useful: the remote has to exist (a task naming a remote the
   * file does not carry can only ever fail at run time), then the path has to
   * suit that remote's backend, then the schedule has to be one systemd will
   * accept — `systemd-analyze calendar` is the authority, never a regex of
   * ours. Replies itself and returns false on a refusal.
   */
  async function guardTask(task: CloudSyncTask, reply: FastifyReply): Promise<boolean> {
    const stored = await guard503(reply, async () => {
      await requireRclone()
      const current = await readConfig(paths, executor)
      if (current.encrypted) {
        refuseEncrypted(reply)
        return null
      }
      return current.remotes
    })
    if (stored === undefined || stored === null)
      return false
    const remote = stored.find(r => r.name === task.remote)
    if (!remote) {
      reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: `remote '${task.remote}' is not configured — add it under Remotes first`,
        },
      })
      return false
    }
    // An SMB remote's path IS the share name first (cloudproof.1 finding 4):
    // the empty remote root is the share list, and the Test door cannot see
    // the mistake. Refused at the save, with the share-name shape named.
    if (remote.type === 'smb' && task.path === '') {
      reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: SMB_PATH_REQUIRED_ERROR,
        },
      })
      return false
    }
    const schedule = effectiveSchedule(task)
    const valid = await validateSchedule(executor, schedule)
    if (!valid.ok) {
      reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: `Invalid schedule '${schedule}': ${valid.error}` },
      })
      return false
    }
    return true
  }

  // --- GET /cloud/tasks — the grid (LOCAL-ONLY status) ----------------------
  // Behind the same 503 door as every other cloud read. `install.sh` installs
  // rclone as a hard dependency, so a node without it has a broken install,
  // and the grid that fronts the whole feature must say the install sentence
  // rather than render an empty list as though nothing were configured.
  server.get('/cloud/tasks', async (request, reply) => {
    const read = await guard503(reply, async () => {
      await requireRclone()
      // own.13 change 5: the grid keeps listing the tasks it CAN read and the
      // reply names those units too, as the backup grid's does. own.13 fold:
      // the store is read ONCE; the rows come from its `items`, the unreadable
      // note from its `unreadable`, and its skip line is written once here. A
      // directory that could not be listed is a 503 with the list's sentence —
      // a read that could not see never says "there are none".
      const list = await store.list()
      if (list.code === 'unlistable')
        throw new TaskUnitUnreadableError(list.reason)
      store.warnSkippedUnits(list.unreadable)
      const data = await Promise.all(
        list.items.map(async (task): Promise<CloudSyncTaskView> => {
          const st = await store.deriveTaskStatus(executor, task)
          // rclone.3 human-pass finding 2: while the run actually executes,
          // the running DIRECT job's rclone stats text rides on the row — the
          // run outliving the Run-Now supervisor's ceiling keeps reading as
          // alive instead of a bare running pill. Absent otherwise.
          // rclone.5: the same lookup hands over the job's id, which is what
          // the toolbar's Cancel run targets.
          return {
            ...task,
            lastRunResult: st.lastRunResult,
            lastRunAt: st.lastRunAt,
            nextRunAt: st.nextRunAt,
            overdue: st.overdue,
            ...(st.runActive ? store.runningDirectJobFields(jobQueue, task.name) : {}),
            ...(st.lastRunNote ? { lastRunNote: st.lastRunNote } : {}),
          }
        }),
      )
      return { data, unreadable: list.unreadable }
    })
    if (read === undefined)
      return undefined
    return { data: read.data, ...(read.unreadable.length ? { unreadableTasks: unreadableUnitRows(read.unreadable) } : {}) }
  })

  // --- The cloud-task guard specs (story cr.41, WAVE3-DESIGN §3.3 Unit-store
  // row + the operator's Q1 ruling) ------------------------------------------
  //
  // One spec per verb, both doors: the route answers a refusal in the request,
  // the job re-reads the unit store and refuses again before it writes or
  // removes. Locks are `task:cloud:<name>` — exclusive for create, update and
  // delete, SHARED for the DIRECT run (§4.2) — so a delete queued during a run
  // waits for the run and re-gates, and a create cannot race a delete or an
  // earlier create of the same name.

  const cloudTaskView = (name: string): ObjectView<TaskUnitEntryTask<CloudSyncTask>> => ({
    what: `Cloud sync task '${name}'`,
    read: async () => taskEntryOrThrow(await store.entry(name), r => store.says.unreadableMessage(name, r)),
    id: async o => ({ task: o.task.name }),
    notFound: () => ({ status: 404, code: 'NOT_FOUND', message: `Cloud sync task '${name}' not found` }),
    unbound: () => `Could not read cloud sync task '${name}' — refusing`,
  })

  /**
   * The Q1 active-run gate: the direct run job, or the unit systemd reports
   * active. cr.41b: the read FAILS CLOSED — a `systemctl show` that cannot
   * answer refuses rather than reading "not running", because an unreadable run
   * state is not evidence the run is over and a delete must not remove a unit
   * whose run it could not see (guards fail loud).
   */
  async function cloudTaskActiveRunGate(name: string): Promise<Refusal | null> {
    try {
      const inFlight = await store.taskRunInFlight(jobQueue, executor, name)
      return inFlight.job || inFlight.unit ? activeRunDeleteRefusal(`Cloud sync task '${name}'`, inFlight) : null
    }
    catch {
      return runStateUnreadableRefusal(`Cloud sync task '${name}'`)
    }
  }

  /**
   * A create's object is the name SLOT: existence is a gate, re-run in the job
   * under the name key. cr4 (D-20): the read is three-valued — a unit file
   * that is THERE and could not be read refuses the create (409, naming the
   * file) instead of passing as absent and being overwritten.
   */
  function cloudTaskCreateSpec(name: string): GuardSpec<{ existing: TaskUnitRead<CloudSyncTask> }> {
    return {
      operation: 'cloud.task.create',
      object: {
        what: `Cloud sync task '${name}'`,
        read: async () => ({ existing: await store.get(name) }),
        id: async () => ({ task: name }),
        unbound: () => `Could not read cloud sync tasks — refusing`,
      },
      gates: [async (o) => {
        if (o.existing.state === 'unreadable')
          return store.says.unreadableRefusal(name, o.existing)
        return o.existing.state === 'task'
          ? { status: 409, code: 'CONFLICT', message: `Cloud sync task '${name}' already exists` }
          : null
      }],
      locks: async () => [taskClaim('cloud', name, 'exclusive')],
    }
  }

  function cloudTaskUpdateSpec(name: string): GuardSpec<TaskUnitEntryTask<CloudSyncTask>> {
    return {
      operation: 'cloud.task.update',
      object: { ...cloudTaskView(name), revision: async o => o.revision },
      gates: [],
      locks: async () => [taskClaim('cloud', name, 'exclusive')],
    }
  }

  function cloudTaskDeleteSpec(name: string): GuardSpec<{ unit: string, timer: string }> {
    return {
      operation: 'cloud.task.remove',
      // cr.41b: the delete's object is the unit AS STORED — the stores' own
      // existence (a `.service` on disk), never the parsed task. A unit whose
      // X-ANAS-Task no longer parses (a hand edit; a task an older ANAS wrote)
      // is skipped by the list AND by a parsed-object read, which would answer
      // 404 on exactly the unit the operator needs to remove — this read makes
      // it deletable. The UPDATE spec above stays bound to the parsed object:
      // an edit cannot be bound to bytes that do not parse — cr4 (D-20), that
      // read answers 503 naming the file, never a 404 saying it is not there.
      object: {
        what: `Cloud sync task '${name}'`,
        read: () => store.entry(name).then(e => e.state === 'present' ? e : null),
        id: async () => ({ task: name }),
        notFound: () => ({ status: 404, code: 'NOT_FOUND', message: `Cloud sync task '${name}' not found` }),
        unbound: () => `Could not read cloud sync task '${name}' — refusing`,
      },
      gates: [async () => cloudTaskActiveRunGate(name)],
      locks: async () => [taskClaim('cloud', name, 'exclusive')],
    }
  }

  // --- POST /cloud/tasks — create ------------------------------------------
  server.post('/cloud/tasks', async (request, reply) => {
    const parsed = CloudSyncTaskRequest.safeParse(request.body ?? {})
    if (!parsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid cloud sync task: ${zodIssue(parsed.error)}` } }
    }
    const task = parsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.41: the create's existence gate runs here AND again in the job
    // under the `task:cloud:<name>` name key — two creates of one name cannot
    // both pass a check made before either wrote.
    const spec = cloudTaskCreateSpec(task.name)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    if (!(await guardTask(task, reply)))
      return reply

    const job = jobQueue.submit(
      'cloud.task.create',
      { ...identity, params: { task: task.name, remote: task.remote } },
      guarded(spec, pre, async () => {
        await store.put(executor, task)
        return { created: task.name }
      }),
      { locks: pre.locks },
    )
    reply.code(202)
    return { job }
  })

  // --- POST /cloud/tasks/preview — the dry run (rclone.2 addendum) -----------
  // A USER-INITIATED READ, registered BEFORE any /cloud/tasks/:name door so
  // the literal segment is never read as a task name. cr.48: a READ job (202,
  // rclone's own counters in `job.result`, its periodic stats as the job's
  // progress line) with a ten-minute ceiling and a Cancel — NO notification.
  // The unmounted-mount guard refuses at the door (400, the run's sentence)
  // before any job exists; the empty-source guard does NOT — a sync preview
  // that shows it would delete everything is the point.
  server.post('/cloud/tasks/preview', async (request, reply) => {
    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Fastify parses a JSON primitive ("x") happily — it is not an object,
    // and `'name' in body` would throw on it. Treat it as no body at all.
    const body = typeof request.body === 'object' && request.body !== null
      ? request.body as Record<string, unknown>
      : {}

    // The two arms of the shared request, parsed separately on purpose: a
    // union failure collapses to a root "Invalid input", and a 400 that cannot
    // name the field the operator mistyped is half an answer (the task doors'
    // refusals all name the thing).
    //
    // The INLINE arm wins whenever the body carries a `source`: a wizard that
    // previews its unsaved form while a task of that name is already saved
    // would otherwise be shown the SAVED task's numbers under the edits it is
    // looking at. The saved-task arm is `name` and nothing else.
    let task: CloudSyncTask | CloudSyncPreviewTask
    let inline = false
    if ('name' in body && !('source' in body)) {
      const nameParsed = BackupName.safeParse(body.name)
      if (!nameParsed.success) {
        reply.code(400)
        return { error: { code: 'VALIDATION_ERROR', message: `Invalid preview request: name — ${zodIssue(nameParsed.error)}` } }
      }
      const stored = taskOrThrow(await store.get(nameParsed.data), r => store.says.unreadableMessage(nameParsed.data, r))
      if (!stored) {
        reply.code(404)
        return { error: { code: 'NOT_FOUND', message: `Cloud sync task '${nameParsed.data}' not found` } }
      }
      task = stored
    }
    else {
      const parsed = CloudSyncPreviewTaskSchema.safeParse(body)
      if (!parsed.success) {
        reply.code(400)
        return { error: { code: 'VALIDATION_ERROR', message: `Invalid preview request: ${zodIssue(parsed.error)}` } }
      }
      task = parsed.data
      inline = true
      // cr3 CORE-L9 (coordinator's decision on the second review): an INLINE
      // preview is part of COMPOSING a task — any source, any remote and
      // path, run as root — so it needs what saving that task needs:
      // Sys.Modify. A reader previews SAVED tasks only (by name: it runs only
      // what an admin saved). Decided here and again at the job queue's own
      // privilege check (the inline arm is its own non-read operation).
      if (boundedReader() !== null) {
        const user = currentRequestAuthority()?.user ?? identity.user
        request.log.warn(`[authz] cloud.preview refused: ${user} (no Sys.Modify) asked for an inline preview of ${task.source}`)
        reply.code(403)
        return { error: { code: 'FORBIDDEN', message: `${forbiddenMessage(user, 'Sys.Modify')} Without it, a cloud sync preview is of a saved task only: previewing an unsaved form is part of creating or editing a task.` } }
      }
    }

    // cr.55 (W5): the ONE builder the unit tests use too; the secret list the
    // answer is masked with is read by the service itself at the boundary.
    const deps = cloudPreviewDeps(task, paths, fstabPath, (opts.storagePath || mdadmConfPath) ? { ...(opts.storagePath ? { pveStorageCfg: opts.storagePath } : {}), ...(mdadmConfPath ? { mdadmConfPath } : {}) } : undefined)
    let ready: string | undefined
    try {
      ready = await guard503(reply, async () => {
        await requireRclone()
        // The real path the look judges consistency on (cr3 CLOUD-M4).
        return checkPreviewSource(executor, deps)
      })
    }
    catch (err) {
      // ONLY a guard refusal: the unmounted mount, the missing source — the
      // run's own sentence, answered 400 at the door (the run throws it into
      // a job). Anything else is an internal fault and must reach Fastify's
      // 500; a broken executor dressed up as "invalid request" would send the
      // operator looking at their own input for a bug that is ours.
      if (!(err instanceof PreviewRefusal))
        throw err
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: err.message } }
    }
    if (ready === undefined)
      return undefined
    const subject = 'name' in task ? `Preview of cloud sync task '${task.name}'` : 'Cloud sync preview'
    const job = jobQueue.submit(
      inline ? INLINE_PREVIEW_OPERATION : READ_JOB_OPERATIONS.cloudPreview,
      { ...identity, params: { source: task.source, remote: task.remote, path: task.path, mode: task.mode } },
      async (updateProgress, ctx): Promise<CloudSyncPreviewResult> => {
        const cancel = readJobCancel(ctx, 'rclone dry run', subject)
        // Every look reads the REAL path the door resolved, re-resolved in the
        // job first (a symlink swapped in between is refused, never followed).
        return rcloneJob(() => runPreview(executor, { ...deps, realSource: ready, pinRealSource: true }, {
          onSpawn: cancel.onSpawn,
          checkpoint: cancel.checkpoint,
          updateProgress,
        }))
      },
    )
    reply.code(202)
    return { job }
  })

  // --- GET /cloud/tasks/:name — detail --------------------------------------
  server.get<{ Params: { name: string } }>('/cloud/tasks/:name', async (request, reply) => {
    const name = taskName(request.params.name, reply)
    if (name === null)
      return reply

    // The pair read ONCE: the task, the texts the detail shows and the
    // revision, from the same read. An unreadable unit answers the 503 the old
    // single read threw; absent answers 404.
    const entry = await store.entry(name)
    if (entry.unreadable)
      throw new TaskUnitUnreadableError(store.says.unreadableMessage(name, entry.unreadable))
    const task = entry.task
    if (!task) {
      reply.code(404)
      return { error: { code: 'NOT_FOUND', message: `Cloud sync task '${name}' not found` } }
    }

    const [st, journal, view] = await Promise.all([
      store.deriveTaskStatus(executor, task),
      store.readRecentJournal(executor, name),
      // The DERIVED consistency and what a snapshot will NOT contain, from the
      // same reads the run makes — on the source's REAL path (cr3 CLOUD-M4:
      // the source guard's bounded `realpath -e`), printed with the configured
      // one. Both fail open, so this never blanks the window.
      readSourceGuardFacts(executor, fstabPath, [task.source])
        .then(facts => readCloudSourceView(executor, task.source, facts.realpaths.get(task.source) ?? task.source, { ...(opts.storagePath ? { pveStorageCfg: opts.storagePath } : {}), ...(mdadmConfPath ? { mdadmConfPath } : {}) }))
        .catch(() => undefined),
    ])
    const consistency = view?.consistency
    const nested = view?.nested ?? []

    const detail: CloudSyncTaskDetail = {
      task: {
        ...task,
        lastRunResult: st.lastRunResult,
        lastRunAt: st.lastRunAt,
        nextRunAt: st.nextRunAt,
        overdue: st.overdue,
        ...(st.runActive ? store.runningDirectJobFields(jobQueue, name) : {}),
        ...(st.lastRunNote ? { lastRunNote: st.lastRunNote } : {}),
      },
      ...(consistency ? { consistency } : {}),
      ...(nested.length ? { nested } : {}),
      unit: entry.unit,
      timer: entry.timer,
      ...(journal ? { journal } : {}),
      // A disabled task's run history is garbage-collected by systemd; say so
      // on the one screen with room for the sentence.
      ...(st.lastRunResult === 'disabled' ? { statusNote: DISABLED_HISTORY_NOTE } : {}),
    }
    return { data: detail }
  })

  // --- PUT /cloud/tasks/:name — update / enable / disable -------------------
  server.put<{ Params: { name: string } }>('/cloud/tasks/:name', async (request, reply) => {
    const name = taskName(request.params.name, reply)
    if (name === null)
      return reply

    // cr3 CLOUD-L10 (§2 dialog contract): value = set, null = clear, omitted
    // = keep. The body is checked field by field here (no defaults), merged
    // over the STORED task once that is read, and the merge is what is
    // validated and written.
    if (typeof request.body !== 'object' || request.body === null || Array.isArray(request.body)) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: 'Invalid cloud sync task: the body must be a JSON object' } }
    }
    // Review of cr3, fix 7: `bwlimit: ''` (a cleared field) is a clear.
    const body = cloudTaskUpdateBody(request.body as Record<string, unknown>)
    const fields = CloudSyncTaskUpdateFields.safeParse(Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null)))
    if (!fields.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid cloud sync task: ${zodIssue(fields.error)}` } }
    }
    if (Object.hasOwn(body, 'name') && body.name !== name) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Task name in body ('${String(body.name)}') does not match URL ('${name}')` } }
    }

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Story cr.41: the update is BOUND to the stored task's revision — an edit
    // whose unit changed meanwhile refuses STATE_CHANGED, and one whose task
    // was deleted refuses not-found, so an update can never resurrect a deleted
    // cloud sync task. The merge base is that same bound read.
    const spec = cloudTaskUpdateSpec(name)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    const parsed = CloudSyncTaskRequest.safeParse(mergeCloudSyncTaskUpdate(pre.object.task, body))
    if (!parsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid cloud sync task: ${zodIssue(parsed.error)}` } }
    }
    const task = parsed.data
    if (!(await guardTask(task, reply)))
      return reply

    const job = jobQueue.submit(
      'cloud.task.update',
      { ...identity, params: { task: name, remote: task.remote } },
      guarded(spec, pre, async () => {
        await store.put(executor, task)
        return { updated: name }
      }),
      { locks: pre.locks },
    )
    reply.code(202)
    return { job }
  })

  // --- DELETE /cloud/tasks/:name — remove the units -------------------------
  // Nothing at the remote is touched: deleting a schedule is not deleting data.
  server.delete<{ Params: { name: string } }>('/cloud/tasks/:name', async (request, reply) => {
    const name = taskName(request.params.name, reply)
    if (name === null)
      return reply

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // Q1 (cr.41): a delete during an ACTIVE run refuses at the route AND again
    // in the job — a run that started while the delete waited is seen and
    // refused, not removed under. The sentence names the run and how to cancel.
    const spec = cloudTaskDeleteSpec(name)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      'cloud.task.remove',
      { ...identity, params: { task: name } },
      guarded(spec, pre, async () => {
        await store.remove(executor, name)
        return { removed: name }
      }),
      { locks: pre.locks },
    )
    reply.code(202)
    return { job }
  })

  // --- POST /cloud/tasks/:name/run — Run Now --------------------------------
  // TWO paths, one endpoint (the recursion guard is the `direct` flag), exactly
  // as the backup run route works:
  //   • UI Run-Now (no `direct`): the job STARTS the task's own systemd unit and
  //     supervises it, so a manual run lands in systemd's last-result and the
  //     unit journal exactly like a scheduled one — one history.
  //   • The unit's OWN execution (`direct:true`, from the cloud-task runner the
  //     timer / `systemctl start` fires): runs rclone IN the daemon and NEVER
  //     re-enters systemctl.
  server.post<{ Params: { name: string } }>('/cloud/tasks/:name/run', async (request, reply) => {
    const name = taskName(request.params.name, reply)
    if (name === null)
      return reply

    const parsed = CloudSyncRunRequest.safeParse(request.body ?? {})
    if (!parsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid run request: ${zodIssue(parsed.error)}` } }
    }
    const direct = parsed.data.direct === true

    const identity = requireIdentity(request, reply)
    if (!identity)
      return
    // cr.56 (review L10): `direct` is the runner's flag — it skips the
    // in-flight refusal below and runs the work without the task's unit — so
    // it is taken only from the runner's own identity, which no request
    // through the gateway can carry (runner-poll.ts TASK_RUNNER_USER).
    if (direct && identity.user !== TASK_RUNNER_USER)
      return sendRefusal(reply, directFromClientRefusal(`Cloud sync task '${name}'`))

    // own.13 2a (C4): Run-Now reads the task as the edit door does. Absent
    // still answers 404; a unit that is present and cannot be read, does not
    // parse or names another task answers the edit door's 503 naming the file
    // (TaskUnitUnreadableError), so a task ANAS cannot read never starts.
    const read = await store.get(name)
    if (read.state === 'absent') {
      reply.code(404)
      return { error: { code: 'NOT_FOUND', message: `Cloud sync task '${name}' not found` } }
    }
    if (read.state === 'unreadable')
      throw new TaskUnitUnreadableError(store.says.unreadableMessage(name, read))

    // rclone.3 human-pass finding 1: a run already in flight refuses the door
    // with the run named — the supervising job a second click would submit
    // adds nothing but a "waiting" line in the job list. The supervision's own
    // attach behaviour stays (the timer-vs-manual race still needs it); this
    // gate is for the USER who can see the row. When the task's direct run is
    // executing, its live progress quotes in the sentence.
    if (!direct) {
      const run = await store.readRunActive(executor, name)
      if (run.active) {
        reply.code(409)
        return {
          error: {
            code: 'CONFLICT',
            message: store.says.runConflict(name, run, store.runningDirectJobFields(jobQueue, name).runningProgress ?? null),
          },
        }
      }
    }

    // cr.33b (§4.3): the DIRECT run — the one that reads the source — holds
    // SHARED claims on the filesystem every source path lives on (the zfs:
    // dataset, ahr: pool and mount: keys the destructive verbs take, resolved
    // the way the consistency derivation resolves a path), so a destroy,
    // rename, rollback or unmount of a source accepted meanwhile waits for
    // the run and re-gates after it. The Run-Now SUPERVISOR takes none: it
    // waits for the direct run its unit submits, so a destroy queued between
    // the two (per-key FIFO) would wait for the supervisor while the direct
    // run waited for the destroy. The task is read here for its paths; the
    // body reads it again and — cr.56 (review M2) — recomputes the claims from
    // ITS read and refuses STATE_CHANGED when it needs one the job does not
    // hold (the source edited onto another filesystem while the run waited).
    const sourceTask = direct ? taskOrThrow(await store.get(name), r => store.says.unreadableMessage(name, r)) : null
    const source = sourceTask
      ? await pathSourceClaims(executor, [sourceTask.source], readAhrTopology, mdadmConfPath)
      : { claims: [], unlocked: [], unread: [], resolved: new Map() }
    // cr.41 (§4.2 task key, cr.33b constraint): ONLY the DIRECT run holds the
    // task's key — shared — because it is the one that reads the task and does
    // the work. The Run-Now SUPERVISOR holds NO task key (and no source claim).
    const runClaims = [...source.claims, ...(direct ? [taskClaim('cloud', name, 'shared')] : [])]

    const job = jobQueue.submit(
      'cloud.task.run',
      { ...identity, params: { task: name, ...(direct ? { direct: true } : {}) } },
      async (updateProgress, ctx) => {
        if (!direct) {
          // The manual/UI path: run through the task's own unit and supervise it.
          return store.superviseRun(executor, name, { onProgress: updateProgress })
        }
        const unlocked = unlockedSourcesLine(source.unlocked)
        if (unlocked)
          updateProgress(`cloud sync task '${name}': ${unlocked}`)
        // rclone.5: the direct run is cancellable from its first line — the
        // hook SIGINTs the rclone child (the shared ladder in child-cancel.ts);
        // the transient snapshot is still destroyed in runCloudSync's finally.
        const cancel = new ChildCancel(ctx, 'rclone', {
          subject: `Cloud sync task '${name}'`,
          consequence: CLOUD_CANCEL_CONSEQUENCE,
        })
        // rclone.5 review: an accepted cancel ends the run at the NEXT
        // pre-flight boundary, not after it — the guard, the transient
        // snapshot and the exec each get one (the service takes them through
        // `checkCancel`; `assertRunNotCancelled` is the one shared check).
        const task = taskOrThrow(await store.get(name), r => store.says.unreadableMessage(name, r))
        if (!task)
          throw new Error(`Cloud sync task '${name}' not found`)

        // This branch is the ONE place every real run converges (a timer fire
        // and a UI Run Now both arrive here through the task's own unit), so it
        // is also the one place a run notification is emitted.
        const startedAt = Date.now()
        try {
          assertRunNotCancelled(cancel, 'the cadence gate')
          // Cadence gate: a biweekly task runs on a WEEKLY timer because
          // OnCalendar cannot say "every other week", so an off-week SCHEDULED
          // fire stops here as a first-class, visible skip. A Run Now is never
          // gated (explicit intent), and a skip NEVER notifies.
          const gate = await store.gateRun(executor, task)
          if (!gate.run) {
            updateProgress(`cloud sync task '${name}': ${gate.detail}`)
            return { status: BACKUP_SKIPPED_OFF_WEEK, reason: gate.detail }
          }
          if (gate.reason === 'heal' || gate.reason === 'no-record')
            updateProgress(`cloud sync task '${name}': ${gate.detail}`)

          // cr.56 (review M2): the claim-bearing field is the SOURCE path
          // (resolved to the filesystem it lives on). Every key the run needs
          // by THIS read must be among the ones the queue granted from the
          // route's read — recomputed, not bound as a revision, because the
          // keys also move when the filesystem under an unchanged path moves.
          //
          // cr.64b1 (B): a path the ROUTE could not resolve because a read
          // failed (`source.unread`) was never locked — the run said so in its
          // progress line, cr.33b's fail-open — so it is left out of the
          // recompute: a read that succeeds now is not that path having moved.
          // An EDITED path is another path, and still recomputed.
          const routeUnread = new Set(source.unread)
          const needed = await pathSourceClaims(executor, [task.source].filter(p => !routeUnread.has(p)), readAhrTopology, mdadmConfPath)
          const moved = unheldClaimsRefusal(
            `Cloud sync task '${name}'`,
            sourcePathsMoved({ name: 'source', plural: false }, sourceTask ? [sourceTask.source] : [], [task.source]),
            source.claims,
            needed.claims,
          )
          if (moved)
            throw new GuardRefusalError(moved)

          const result = await runCloudSync(
            executor,
            {
              task,
              paths,
              fstabPath,
              ...((opts.storagePath || mdadmConfPath) ? { consistencyOptions: { ...(opts.storagePath ? { pveStorageCfg: opts.storagePath } : {}), ...(mdadmConfPath ? { mdadmConfPath } : {}) } } : {}),
              onSpawn: cancel.onSpawn,
              checkCancel: next => assertRunNotCancelled(cancel, next),
              // rclone.6: the run's live detail rides on the job itself, beside
              // the text progress — `GET /v1/jobs/:id` carries both.
              onDetail: ctx.updateDetail,
            },
            updateProgress,
          )
          // A cancel never notifies (rclone.5): the operator stopped it and the
          // row says so. One journald line records that nothing was sent.
          if (cancel.requested())
            return logCancelledRun(name)
          // Best-effort by contract: notifyCloudRun never throws, so a broken
          // mail target cannot turn a good sync into a failed job.
          await notifyCloudRun(executor, { task, result, elapsedMs: Date.now() - startedAt })
          return result
        }
        catch (err) {
          // The boundary check's throw IS the cancellation, and so is a run
          // that had a child to be stopped (rclone.5 review): the queue's own
          // settle awaits the hook, so the verdict is `cancelled` whatever
          // microtask order the child's death arrived in.
          if (err instanceof JobCancelledError || (cancel.requested() && cancel.stoppedOnPurpose()))
            return logCancelledRun(name)
          const message = err instanceof Error ? err.message : String(err)
          await notifyCloudRun(executor, { task, error: message, elapsedMs: Date.now() - startedAt })
          // An accepted cancel with nothing that could take a signal (rclone.5
          // review): the child never spawned — the exec rejected before
          // anything ran — so the honest verdict is this failure, marked for
          // the queue to end the job `failed` with the cancel in the reason.
          if (cancel.requested())
            throw new JobFailedDespiteCancelError(message)
          throw err
        }
      },
      // cr.33 (§4.3): the direct run is a data mover and rides the long lane
      // (at most 3 of the 4 slots). cr.49: the Run-Now supervisor only watches
      // the unit, so it rides the watch lane (its own slots, no claims) and its
      // direct run never waits behind it. cr.41: the task key rides the DIRECT
      // run only (runClaims is empty for the supervisor), so a queued delete
      // cannot deadlock the pair under per-key FIFO.
      { lane: direct ? 'long' : 'watch', locks: runClaims },
    )
    reply.code(202)
    return { job }
  })

  /**
   * The one journald line a cancelled run leaves instead of a notification
   * (rclone.5). The queue ends the job `cancelled` whatever the body returns
   * once the cancel was accepted, so the value is only a placeholder.
   *
   * This is also the one place that knows both the task's unit name and that
   * the run ended cancelled, so it settles systemd's failed state here
   * (0.4.1): the runner exits 130 at its next poll, the unit does not declare
   * that a success, and without a `reset-failed` the unit sits in
   * `systemctl --failed` until the task's next run. DETACHED on purpose: the
   * unit cannot go terminal until THIS body returns — the runner learns of
   * the cancel by polling the job — so awaiting it would hold the job for the
   * whole settle ceiling.
   */
  function logCancelledRun(name: string): null {
    server.log.info(`cloud sync task '${name}' cancelled — no notification sent`)
    void store.clearCancelledRunFailedState(executor, name)
      .then((reset) => {
        if (reset)
          server.log.info(`cloud sync task '${name}': ${store.units.name(name)} left systemd's failed list after its cancelled run`)
      })
      .catch(() => undefined)
    return null
  }

  /**
   * Fire-and-forget audit job for a Test (journald record — the same shape
   * replication-remotes' auditTest carries). The params are the remote's NAME
   * or the dialog's TYPE, the path and the verdict — never an option value.
   */
}
