import type { CommandExecutor } from './executor/types.js'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RESTORE_MARK_PROPERTY } from '@anas/shared'
import Fastify from 'fastify'
import { AuditLogger } from './audit/logger.js'
import { CommandBudgetExecutor } from './executor/command-budgets.js'
import { CommandTimeoutError, runInLane } from './executor/deadline.js'
import { MockExecutor } from './executor/mock.js'
import { ProdExecutor } from './executor/prod.js'
import { mockFixtures } from './fixtures/loader.js'
import { decodeRequestUser, JobForbiddenError, readRequestAuthority, runAsRequest } from './jobs/authority.js'
import { JobQueue } from './jobs/queue.js'
import { btrfsUsageArgs } from './parsers/btrfs-usage.js'
import { LSBLK_ARGS } from './parsers/lsblk.js'
import { LVS_ARGS, PVS_ARGS, VGS_ARGS } from './parsers/lvm-report.js'
import { mdadmDetailExportArgs, mdadmExamineExportArgs } from './parsers/mdadm-detail.js'
import { MDSTAT_CAT_ARGS } from './parsers/mdstat.js'
import { listSections, parseRcloneConf } from './parsers/rclone-conf.js'
import { zfsListArgs, zfsSnapshotDetailArgs } from './parsers/zfs-list.js'
import { ahrAccessRoutes } from './routes/ahr-access.js'
import { ahrCacheRoutes } from './routes/ahr-cache.js'
import { ahrExpansionRoutes } from './routes/ahr-expand.js'
import { ahrMutationRoutes } from './routes/ahr-mutate.js'
import { ahrSnapshotRoutes } from './routes/ahr-snapshots.js'
import { ahrSpareRoutes } from './routes/ahr-spare.js'
import { ahrRoutes } from './routes/ahr.js'
import { backupRoutes } from './routes/backup.js'
import { cloudRoutes } from './routes/cloud.js'
import { dashboardRoutes } from './routes/dashboard.js'
import { datasetRoutes } from './routes/datasets.js'
import { DiskInventoryUnreadableError, diskRoutes, inventoryUnreadableRefusal } from './routes/disks.js'
import { fsRoutes } from './routes/fs.js'
import { healthRoutes } from './routes/health.js'
import { iscsiMutationRoutes } from './routes/iscsi-mutate.js'
import { iscsiRoutes } from './routes/iscsi.js'
import { jobRoutes } from './routes/jobs.js'
import { mountsRoutes } from './routes/mounts.js'
import { poolRoutes } from './routes/pools.js'
import { replicationRemotesRoutes } from './routes/replication-remotes.js'
import { replicationTaskRoutes } from './routes/replication-tasks.js'
import { scheduleRoutes } from './routes/schedules.js'
import { scrubRoutes } from './routes/scrub.js'
import { shareIdentityRoutes } from './routes/share-identity.js'
import { nfsExportRoutes } from './routes/shares-nfs.js'
import { smbShareRoutes } from './routes/shares-smb.js'
import { ConfirmStore } from './safety/confirm.js'
import { createAccessService } from './services/access.js'
import { ahrMountBase as resolveAhrMountBase } from './services/ahr-paths.js'
import { AHR_FINDMNT_ARGS, AHR_LSBLK_ARGS, AhrTopologyUnreadableError } from './services/ahr-topology.js'
import { defaultBackupReposPaths } from './services/backup-repos.js'
import { backupTasks } from './services/backup-units.js'
import { cloudTasks } from './services/cloud-units.js'
import { ConfigFileUnreadableError } from './services/config-file-owner.js'
import { DiskIdentityCache } from './services/disk-identity-cache.js'
import { exportsFile } from './services/exports-file.js'
import { fstabFile } from './services/fstab-file.js'
import { deviceStatSeamFromEnv } from './services/iscsi-served.js'
import { mdadmFile } from './services/mdadm-conf-file.js'
import { defaultRcloneConfigPaths, RCLONE, rcloneBaseArgs } from './services/rclone-config.js'
import { defaultRemotesPaths } from './services/replication-remotes.js'
import { createTransport, defaultMembersFile } from './services/replication-transport.js'
import { replicationTasks } from './services/replication-units.js'
import { imageRestorePin } from './services/restore-mark.js'
import { smbConfFile } from './services/smb-conf-file.js'
import { snapshotSchedules } from './services/snapshot-schedule-units.js'
import { TaskUnitUnreadableError } from './services/task-units.js'

/** Methods that change state — the cr.26 JSON-only rule applies to these. */
const MUTATING_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH'])

export interface ServerOptions {
  /** Use mock executor instead of real commands. Default: false. */
  mock?: boolean
  /**
   * Enable request logging. Default: true. Disable in unit tests, or hand a
   * stream to read the lines (the gateway's shape; cr.28 tests the refusal logs).
   */
  logger?: boolean | { level?: string, stream: { write: (line: string) => void } }
  /**
   * Path to smb.conf (config IS the API — Principle 13). Defaults to
   * $SMB_CONF_PATH, else a throwaway temp copy of the dev fixture in mock mode,
   * else /etc/samba/smb.conf.
   */
  smbConfPath?: string
}

/** Longest path param a route accepts: PATH_MAX (4096), percent-encoded. */
export const PATH_PARAM_MAX = 3 * 4096

/** A partition device path in the mock world: by-id `-partN`, `sdXN`, or an nvme `…nNpN`. */
const MOCK_PARTITION_RE = /(?:-part\d+|\/[sv]d[a-z]+\d+|n\d+p\d+)$/

/**
 * The "a list could not be read" errors the datasets routes throw
 * (`DatasetListUnreadableError`, `SnapshotListUnreadableError`, cr3.datasets),
 * a `zfs` that could not be started (`ZfsCommandUnavailableError`,
 * routes/pools.ts, cr3.followup) and a disk list that could not be read
 * (`DiskListUnreadableError`, routes/disks.ts, cr3.followup), recognised by name so the server does not
 * import the route.
 */
const UNREADABLE_LIST_ERRORS: ReadonlySet<string> = new Set(['DatasetListUnreadableError', 'SnapshotListUnreadableError', 'ZfsCommandUnavailableError', 'DiskListUnreadableError'])

function isUnreadableListError(error: unknown): error is Error {
  return error instanceof Error && UNREADABLE_LIST_ERRORS.has(error.name)
}

/** `a` is exactly `b`, element by element (a mock seed's low-priority match). */
function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/**
 * `lsblk -Jbno NAME,DISC-GRAN` for the dev mock: the seeded lsblk tree's
 * device names, each with a discard granularity of 0 (the mock disks do not
 * discard). An unparseable seed yields an empty device list.
 */
function mockDiscardGranularity(lsblkJson: string): { stdout: string, stderr: string, exitCode: number } {
  interface Dev { name?: unknown, children?: Dev[] }
  const map = (d: Dev): Record<string, unknown> => ({
    'name': d.name,
    'disc-gran': 0,
    ...(Array.isArray(d.children) ? { children: d.children.map(map) } : {}),
  })
  let devices: Dev[] = []
  try {
    const parsed = JSON.parse(lsblkJson) as { blockdevices?: Dev[] }
    devices = Array.isArray(parsed.blockdevices) ? parsed.blockdevices : []
  }
  catch {
    devices = []
  }
  return { stdout: `${JSON.stringify({ blockdevices: devices.map(map) })}\n`, stderr: '', exitCode: 0 }
}

/** The request's headers with an encoded user id decoded in place (CORE-M3). */
function decodedHeaders<T extends Record<string, string | string[] | undefined>>(headers: T): T {
  decodeRequestUser(headers)
  return headers
}

export function createServer(opts?: ServerOptions) {
  const server = Fastify({
    logger: opts?.logger ?? true,
    // A path param carries a URL-encoded object id — a mountpoint, an NFS
    // export path — and Fastify's default cap (100 characters) silently
    // turns a longer one into a route-not-found 404 (found by cr.39). PATH_MAX
    // is 4096, and percent-encoding can triple it.
    routerOptions: { maxParamLength: PATH_PARAM_MAX },
  })

  // cr.26 (review H1, third bullet; WAVE2-DESIGN §3, "the daemon refuses
  // non-JSON bodies"): "for POST/PUT/DELETE/PATCH, a Content-Type that is
  // present and not `application/json` is a 415 naming the type, with or
  // without a body, and a body without a Content-Type is a 415; the
  // `text/plain` parser is removed." Defence in depth — the CSRF token is
  // the fix; this closes the shape a plain HTML form could otherwise drive:
  // Fastify registers `text/plain` by default, so a form POST arrived with
  // `body: undefined` and body-less mutation POSTs executed. Removing the
  // parser alone would leave Fastify's own 415 (FST_ERR_CTP_*) on the
  // surface; the onRequest hook below refuses first, so the reply carries
  // the ANAS error envelope naming the type (§8 row 14).
  server.removeContentTypeParser('text/plain')

  // cr.34 (WAVE3-DESIGN §6.2 "Lanes"): a command a request runs gets the
  // request lane's budget (10 s). Entered first thing in onRequest, in the
  // callback form so the rest of the lifecycle runs inside the store. Fastify
  // carries the store across body parsing (a body arriving on later socket
  // events still reaches the handler in this lane — executor-lanes.test.ts
  // proves it over a real socket), so no second entry point is needed.
  server.addHook('onRequest', (_request, _reply, done) => runInLane({ lane: 'request' }, done))

  // cr.28 (WAVE2-DESIGN A3.1, the job-queue backstop): every request — through
  // the gateway or straight onto the socket — carries what it may submit,
  // read here from `x-anas-privileges` before any handler runs, in the same
  // callback form as the lane so it rides the whole lifecycle. `submit` asks
  // this store, never the submitter object a route builds, so no code an HTTP
  // request reaches can submit as the daemon's own work (jobs/authority.ts).
  // CORE-M3: a user id the gateway sent percent-encoded is decoded first, so
  // every reader below (the authority store, requireIdentity, the audit line)
  // sees the real UTF-8 name.
  server.addHook('onRequest', (request, _reply, done) => runAsRequest(readRequestAuthority(decodedHeaders(request.headers)), done))

  server.addHook('onRequest', async (request, reply) => {
    if (!MUTATING_METHODS.has(request.method))
      return
    const contentType = request.headers['content-type']
    if (contentType !== undefined) {
      // Parameters and case are not part of the media type.
      if (contentType.split(';', 1)[0].trim().toLowerCase() === 'application/json')
        return
      return reply.code(415).send({
        error: {
          code: 'UNSUPPORTED_MEDIA_TYPE',
          message: `Unsupported Content-Type "${contentType}" — the daemon accepts application/json bodies only`,
          details: { method: request.method, path: request.url, contentType },
        },
      })
    }
    // No Content-Type header at all: legal with no body (the design keeps a
    // body-less POST "as today"), a 415 with one. Fastify would catch the
    // typed-body-without-type case too, but with its own error shape.
    const contentLength = Number.parseInt(request.headers['content-length'] ?? '', 10)
    if (request.headers['transfer-encoding'] !== undefined
      || (Number.isFinite(contentLength) && contentLength > 0)) {
      return reply.code(415).send({
        error: {
          code: 'UNSUPPORTED_MEDIA_TYPE',
          message: 'Request body sent without a Content-Type — the daemon accepts application/json bodies only',
          details: { method: request.method, path: request.url, contentType: '(missing)' },
        },
      })
    }
  })

  // cr.34 (WAVE3-DESIGN §6.2 "Reject, not resolve"): a command past its
  // deadline rejects with CommandTimeoutError. A route that does not catch it
  // answers 503 TIMEOUT naming the command and the budget — never the bare
  // 500 an unknown error gets, and never the "no pools" an exit code would
  // have read as. Every other error goes on to Fastify's default handler,
  // exactly as before there was a handler here.
  //
  // cr.28: a submit the requester's privileges do not cover (JobForbiddenError,
  // already logged by the queue's audit line) is the gateway's 403 — the same
  // code and sentence (WAVE2-DESIGN §5 row 11), naming the privilege.
  //
  // cr.64c (cr.63 (g)): an AHR MUTATION route whose guard-gate topology read
  // fails throws AhrTopologyUnreadableError out of `guardCheck` — the reads
  // (routes/ahr.ts, routes/scrub.ts) already answer that read 503 UNAVAILABLE
  // with its sentence; a mutation that cannot see the arrays says the same
  // thing at the same code, never a bare 500.
  server.setErrorHandler((error, request, reply) => {
    if (error instanceof JobForbiddenError) {
      return reply.code(403).send({
        error: { code: 'FORBIDDEN', message: error.message },
      })
    }
    if (error instanceof AhrTopologyUnreadableError) {
      request.log.warn(`AHR topology unreadable on ${request.method} ${request.url}: ${error.message}`)
      return reply.code(503).send({
        error: { code: 'UNAVAILABLE', message: error.message },
      })
    }
    // cr3.followup 9(c): a composability check whose inventory could not be
    // read (routes/disks.ts `collectComposableInventory`) is the ZFS doors'
    // 409 `unreadable` with its sentence, as disks.ts documents — never a
    // bare 500.
    if (error instanceof DiskInventoryUnreadableError) {
      const refusal = inventoryUnreadableRefusal(error.reason)
      return reply.code(refusal.status).send({ error: { code: refusal.code, reason: refusal.reason, message: refusal.message } })
    }
    // cr3 (handed by cr3.datasets): a dataset or snapshot list that could not
    // be READ is the same fact as an unreadable topology: 503 UNAVAILABLE with
    // its sentence, never a bare 500 and never an empty list. Matched by the
    // error's name, so this file needs no import from the route that throws.
    if (isUnreadableListError(error)) {
      request.log.warn(`${error.name} on ${request.method} ${request.url}: ${error.message}`)
      return reply.code(503).send({
        error: { code: 'UNAVAILABLE', message: error.message },
      })
    }
    // cr4 (D-20): a single-task read that found a unit file it could not read
    // throws TaskUnitUnreadableError (services/task-units.ts). The route must
    // answer the same fact the create gate's 409 states — never the 404 "not
    // found" a failed read would fake.
    if (error instanceof TaskUnitUnreadableError) {
      request.log.warn(`task unit unreadable on ${request.method} ${request.url}: ${error.message}`)
      return reply.code(503).send({
        error: { code: 'UNAVAILABLE', message: error.message },
      })
    }
    // A read of a config file ANAS owns (fstab, smb.conf, exports) that found
    // a file it could not read throws ConfigFileUnreadableError
    // (services/config-file-owner.ts); the door answers 503 with its sentence,
    // which names the file.
    if (error instanceof ConfigFileUnreadableError) {
      request.log.warn(`config file unreadable on ${request.method} ${request.url}: ${error.message}`)
      return reply.code(503).send({
        error: { code: 'UNAVAILABLE', message: error.message },
      })
    }
    if (!(error instanceof CommandTimeoutError))
      throw error
    request.log.warn(`command timeout on ${request.method} ${request.url}: ${error.message}`)
    return reply.code(503).send({
      error: {
        code: 'TIMEOUT',
        message: `${error.message}. The request was not completed.`,
        details: { command: error.label, budgetMs: error.budgetMs, abandoned: error.abandoned },
      },
    })
  })

  const audit = new AuditLogger(server.log)
  const jobQueue = new JobQueue({ audit })
  // cr3.lunrestore (review3 1): a failed restore onto an image file is, for
  // that file, the only record that it holds an image not proven whole — kept
  // past the queue's eviction while it stands (bounded: `maxPinned`).
  jobQueue.pinWhile(imageRestorePin(jobQueue))
  const baseExecutor: CommandExecutor = opts?.mock
    ? new MockExecutor()
    : new ProdExecutor()
  // cr.35: every route, service and job the daemon wires below runs its
  // commands through the §6.3 per-command budgets (executor/command-budgets.ts).
  // The decorated `executor` stays the bare one (tests reach the mock through
  // it); index.ts wraps it the same way for the boot work.
  const executor: CommandExecutor = new CommandBudgetExecutor(baseExecutor)

  // /etc/exports location (Epic 7). The owner resolves it (services/exports-file.ts):
  // an explicit option, else ANAS_EXPORTS_PATH, else (mock only) a writable copy of
  // the fixture seeded now so reads show sample data and writes never touch the
  // host, else /etc/exports.
  const exportsPath = exportsFile.resolvedPath({
    mockPath: opts?.mock ? createMockExports : undefined,
  })

  // systemd unit directory — the store for recurring tasks (Epic 5.5.3 etc).
  // The units ARE the config; override via ANAS_SYSTEMD_DIR (tests point it at a
  // temp dir). Mock mode keeps an empty writable temp dir so a mock route never
  // reads (or worse, treats as populated) the real host's units — the cr.24
  // pool-reference helper reads these stores as "what references the pool".
  const systemdDir = process.env.ANAS_SYSTEMD_DIR
    ?? (opts?.mock ? join(tmpdir(), `anas-mock-systemd-${process.pid}`) : '/etc/systemd/system')
  // own.13: each task kind's store, built ONCE on that directory and handed to
  // the routes that ask it — the journal bound it carries uses the same dir.
  const backupStore = backupTasks(systemdDir)
  const cloudStore = cloudTasks(systemdDir)
  const replicationStore = replicationTasks(systemdDir)
  const scheduleStore = snapshotSchedules(systemdDir)

  // /proc root for the fuser holder-name reads that follow an absent lsof (D3).
  // Override via ANAS_PROC_ROOT (a test points fuser's `<pid>/comm` reads at a
  // fake proc tree); unset = the real /proc.
  const procRoot = process.env.ANAS_PROC_ROOT

  // /etc/fstab location (Epic 18). Config IS the API — surgical round-trip edits.
  // Override via ANAS_FSTAB_PATH (tests point it at a temp file; dev mock seeds a
  // writable copy of the sample fstab below). Credentials live in ANAS_CREDS_DIR
  // (per-mount 0600 root-only files); dev mock uses a throwaway temp dir. PVE
  // storage.cfg is parsed READ-ONLY for hands-off tagging.
  const envFstabPath = process.env.ANAS_FSTAB_PATH
  let fstabPath = fstabFile.configuredPath()

  // AHR mutation-layer paths (Epic 11 + AHR): mdadm.conf (surgical ARRAY-pin
  // edits) and the pool mount base. Env-overridable for tests/stunt; dev mock
  // uses throwaway temps so a stray write never touches the host.
  const mdadmConfPath = mdadmFile.resolvedPath({
    mockPath: opts?.mock ? () => join(tmpdir(), `anas-mock-mdadm-${process.pid}.conf`) : undefined,
  })
  const ahrMountBase = process.env.ANAS_AHR_MOUNT_BASE
    ?? (opts?.mock ? join(tmpdir(), `anas-mock-ahr-${process.pid}`) : undefined)
  // cr.52s-f F6 made the AHR create door refuse a mountpoint whose parent does
  // not exist (a mountpoint is made inside an existing parent, never as a
  // recursive chain a user could re-point), so the DEFAULT base must exist
  // before the first pool is created on a fresh node: the daemon makes it at
  // startup — ONE level, never a chain (`/mnt` is the distribution's; a
  // missing one is logged, not made). Root-owned 0755 under a root-owned
  // parent, which is what the swap-stage rule asks of an ancestor.
  try {
    mkdirSync(resolveAhrMountBase(ahrMountBase))
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EEXIST')
      server.log.warn(`AHR mount base '${resolveAhrMountBase(ahrMountBase)}' could not be created (${code ?? String(err)}) — the first AHR pool create will refuse until its parent exists`)
  }
  const credsDir = process.env.ANAS_CREDS_DIR
    ?? (opts?.mock ? join(tmpdir(), `anas-mock-creds-${process.pid}`) : '/etc/anas/creds')
  // The node's storage.cfg for EVERY reader wired below (mounts tagging, the
  // pool PVE-ownership gate, the iSCSI read layer, the access service).
  // Prod: undefined = each consumer's /etc/pve/storage.cfg default. Mock: the
  // fixture below, so no mock server reads the host's file (cr.32r).
  let mountsStoragePath = process.env.ANAS_STORAGE_CFG

  // Stage-3 remote replication (Epic 5.5.2): the corosync-store paths (registry /
  // keypair / known_hosts, all env-overridable) and the SSH transport bound to
  // them + the cluster members file. The transport resolves peer/remote targets
  // and runs the remote-side zfs ops for plan/run.
  // In dev mock mode (no explicit env), keep the corosync-store off the real
  // /etc/pve so a stray ensureKeypair / registry write never touches the host.
  const remotesPaths = (opts?.mock && !process.env.ANAS_REMOTES_FILE)
    ? {
        registryFile: join(tmpdir(), `anas-mock-remotes-${process.pid}.json`),
        keyPath: join(tmpdir(), `anas-mock-replkey-${process.pid}`),
        knownHostsFile: join(tmpdir(), `anas-mock-known_hosts-${process.pid}`),
      }
    : defaultRemotesPaths()
  const membersFile = (opts?.mock && !process.env.ANAS_PVE_MEMBERS)
    ? join(tmpdir(), `anas-mock-members-${process.pid}.json`)
    : defaultMembersFile()
  const transport = createTransport(executor, { paths: remotesPaths, membersFile })

  // PBS backup repositories registry + per-repo secret files (Epic 16.2). Same
  // shape as the remotes store; in dev mock (no explicit env) keep the registry
  // and creds off the real /etc/pve and /etc/anas so a stray write never touches
  // the host.
  const backupReposPaths = (opts?.mock && !process.env.ANAS_BACKUP_REPOS_FILE)
    ? {
        registryFile: join(tmpdir(), `anas-mock-backup-repos-${process.pid}.json`),
        credsDir: join(tmpdir(), `anas-mock-backup-creds-${process.pid}`),
        // Tier-1 PVE repos: read-only. In mock, point at non-existent temp paths
        // so detection fail-opens to empty and never touches the host's /etc/pve.
        pveStorageCfg: join(tmpdir(), `anas-mock-storage-${process.pid}.cfg`),
        pvePrivStorageDir: join(tmpdir(), `anas-mock-priv-storage-${process.pid}`),
      }
    : defaultBackupReposPaths()

  // Cloud sync — remotes (rclone.1): ANAS's own rclone.conf (0600 root). The
  // dev mock keeps it in a throwaway temp file so mock writes never touch the
  // host (the same pattern as the creds dir and the AHR intent store).
  const rclonePaths = (opts?.mock && !process.env.ANAS_RCLONE_CONFIG)
    ? { configFile: join(tmpdir(), `anas-mock-rclone-${process.pid}.conf`) }
    : defaultRcloneConfigPaths()

  // Register mock fixtures for dev mode
  if (opts?.mock) {
    const mock = baseExecutor as MockExecutor
    // The mock systemd unit dir is created EMPTY so unit-store reads (the cr.24
    // pool-reference helper among them) see nothing without touching the host.
    try {
      mkdirSync(systemdDir, { recursive: true })
    }
    catch { /* best-effort — an unreadable store is disclosed, never fatal */ }
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['list', '-j'], result: mockFixtures.zpoolList() })
    // cr3.lunrestore: a dev node's volumes carry no restore mark (`zfs get
    // anas:restore` prints the unset value) — the realistic default; a test
    // that wants a mark registers an exact-args fixture, which wins.
    mock.addFixture({
      command: '/usr/sbin/zfs',
      argsMatch: a => a[0] === 'get' && a.includes(RESTORE_MARK_PROPERTY) && !a.includes('name,value,source'),
      result: { stdout: '-\t-\n', stderr: '', exitCode: 0 },
    })
    // The batched form (`-o name,value,source -- <volumes>`): one row per
    // volume asked, named (seam review 2: the single-volume answer above read
    // as "names no volume" for two or more).
    const mockMarkExec = mock.exec.bind(mock)
    mock.exec = async (command, args, execOpts) => {
      if (command === '/usr/sbin/zfs' && args[0] === 'get' && args.includes(RESTORE_MARK_PROPERTY) && args.includes('name,value,source')) {
        mock.calls.push({ command, args })
        return { stdout: args.slice(args.indexOf('--') + 1).map(v => `${v}\t-\t-\n`).join(''), stderr: '', exitCode: 0 }
      }
      return mockMarkExec(command, args, execOpts)
    }
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['status', '-jv'], result: mockFixtures.zpoolStatus() })
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['get', 'all', '-j'], result: mockFixtures.zpoolGetAll('testpool') })
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['scrub', '--', 'testpool'], result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['scrub', '-s', '--', 'testpool'], result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/lsblk', args: LSBLK_ARGS, result: mockFixtures.lsblk() })
    mock.addFixture({ command: '/usr/bin/ls', args: ['-la', '/dev/disk/by-id/'], result: mockFixtures.diskByIdListing() })
    mock.addFixture({ command: '/usr/sbin/smartctl', result: mockFixtures.smartctl() })
    // Identity + health call used by DiskIdentityCache (smartctl -n standby -iH)
    const wdIdentity = { model_family: 'Western Digital Black', model_name: 'WDC WD2003FZEX-00SRLA0', form_factor: { name: '3.5 inches' }, firmware_version: '81.00A81', sata_version: { string: 'SATA 3.1, 6.0 Gb/s' }, smart_status: { passed: true } }
    mock.addFixture({ command: '/usr/sbin/smartctl', args: ['-n', 'standby', '-iH', '--json', '/dev/sda'], result: {
      stdout: JSON.stringify({ model_family: 'Samsung 870 EVO', model_name: 'Samsung SSD 870 EVO 250GB', form_factor: { name: '2.5 inches' }, firmware_version: 'SVT02B6Q', sata_version: { string: 'SATA 3.2, 6.0 Gb/s' }, trim: { supported: true }, smart_status: { passed: true } }),
      stderr: '',
      exitCode: 0,
    } })
    for (const dev of ['/dev/sdb', '/dev/sdc', '/dev/sdd', '/dev/sde', '/dev/sdf']) {
      mock.addFixture({ command: '/usr/sbin/smartctl', args: ['-n', 'standby', '-iH', '--json', dev], result: {
        stdout: JSON.stringify(wdIdentity),
        stderr: '',
        exitCode: 0,
      } })
    }
    // zpool set <prop>=<value> testpool — pool property updates (story 3.9)
    for (const kv of ['autoexpand=on', 'autoexpand=off', 'autoreplace=on', 'autoreplace=off', 'autotrim=on', 'autotrim=off', 'failmode=wait', 'failmode=continue', 'failmode=panic']) {
      mock.addFixture({ command: '/usr/sbin/zpool', args: ['set', kv, 'testpool'], result: { stdout: '', stderr: '', exitCode: 0 } })
    }
    // Export / destroy (stories 3.13/3.14)
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['export', '--', 'testpool'], result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['export', '-f', '--', 'testpool'], result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['destroy', '--', 'testpool'], result: { stdout: '', stderr: '', exitCode: 0 } })
    // Disk cleanup after destroy (story 3.14 cleanup option) — wipefs any device.
    mock.addFixture({ command: '/usr/sbin/wipefs', result: { stdout: '', stderr: '', exitCode: 0 } })
    // Story ident.1: the pool's guid (bound into the destroy/export confirm and
    // re-read in the job), and the ZFS label every member leaf carries — `blkid
    // -p` reports a zfs_member's pool guid as UUID; the cleanup wipes a leaf
    // only when it matches.
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['get', '-H', '-o', 'value', 'guid', '--', 'testpool'], result: { stdout: '5823146802312415237\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/blkid', result: { stdout: '5823146802312415237\n', stderr: '', exitCode: 0 } })
    // `blkid -p <partition>` (the retire/destroy classifiers, cr.57): a blank
    // SLICE answers exit 0 with only its PART_ENTRY_* keys — the captured shape
    // (fixtures/zfs/NOTES.md). Since cr.64b2-iii (K) exit 2 with no output on a
    // partition reads as a device that could not be read (foreign, table kept),
    // so the mock world answers the real blank line here. Registered before the
    // whole-disk answer below: the first matching fixture wins.
    mock.addFixture({ command: '/usr/sbin/blkid', argsMatch: a => a.length === 2 && a[0] === '-p' && MOCK_PARTITION_RE.test(a[1]!), result: mockFixtures.blkidPBlankPartition() })
    // The AHR cache attach's signature probe (`blkid -p <dev>`, cr.38): a blank
    // WHOLE DISK answers exit 2 with no output (captured semantics, fixtures/ahr/
    // NOTES.md), so mock mode can attach a cache — the command-only answer above
    // would read as a signature.
    mock.addFixture({ command: '/usr/sbin/blkid', argsMatch: a => a.length === 2 && a[0] === '-p', result: { stdout: '', stderr: '', exitCode: 2 } })
    // Import scan (story 3.7): `zpool import` with no args lists one pool.
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['import'], result: {
      stdout: [
        '   pool: oldtank',
        '     id: 9876543210987654321',
        '  state: ONLINE',
        ' action: The pool can be imported using its name or numeric identifier.',
        ' config:',
        '',
        '\toldtank     ONLINE',
        '\t  mirror-0  ONLINE',
        '\t    sdg     ONLINE',
        '\t    sdh     ONLINE',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    } })
    // Dynamic-arg mutations (create, import-by-name, add-vdev, attach/replace)
    // take disk/target args, so a command-only fallback lets them succeed in dev
    // mock. Exact fixtures above still take priority (MockExecutor: exact first).
    mock.addFixture({ command: '/usr/sbin/zpool', result: { stdout: '', stderr: '', exitCode: 0 } })

    // --- Epic 4: ZFS datasets --------------------------------------------
    // Reads need real JSON, so register them exactly (they take priority over
    // the command-only fallback below).
    mock.addFixture({ command: '/usr/sbin/zfs', args: zfsListArgs('testpool'), result: mockFixtures.zfsList() })
    // Local OpenZFS version (story 3.31 — gates raidz expansion at ≥ 2.3.0).
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['version'], result: { stdout: 'zfs-2.3.1-1\nzfs-kmod-2.3.1-1\n', stderr: '', exitCode: 0 } })
    // Pool root mountpoint + mounted flag (story 3.27 — the grid's Mount column).
    // cr5.dr: the dataset row too — the same read answers "what paths does a
    // dataset scope own" for the destroy confirm, and the mock's own dataset
    // listing already attests media is mounted at /testpool/media.
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['list', '-H', '-o', 'name,mountpoint,mounted'], result: { stdout: 'testpool\t/testpool\tyes\ntestpool/media\t/testpool/media\tyes\n', stderr: '', exitCode: 0 } })
    // cr3 (handed by the area builders): the reads this wave adds, so the dev
    // `--mock` server keeps answering them. The two-column mountpoint read
    // (parsers/pve-storage.ts) and the discard-granularity read (routes/pools.ts
    // LSBLK_DISCARD_ARGS), the latter derived from the seeded lsblk disks: the
    // mock disks report no discard support. Registered as `argsMatch`, which
    // ranks BELOW exact args: a test that seeds its own answer for the same
    // command after createServer still wins (an exact-args seed here shadowed
    // eight tests' own fixtures).
    mock.addFixture({ command: '/usr/sbin/zfs', argsMatch: a => sameArgs(a, ['list', '-H', '-o', 'name,mountpoint']), result: { stdout: 'testpool\t/testpool\ntestpool/media\t/testpool/media\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/lsblk', argsMatch: a => sameArgs(a, ['-Jbno', 'NAME,DISC-GRAN']), result: mockDiscardGranularity(mockFixtures.lsblk().stdout) })
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['get', '-j', 'all', '--', 'testpool/media'], result: mockFixtures.zfsGetMedia() })
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['get', '-j', 'all', '--', 'testpool'], result: mockFixtures.zfsGetAll() })
    // cr.12: the route reads moved to `get -j all -- <name>`; the access
    // service's own read (services/access.ts) keeps its shape — serve both.
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['get', '-j', 'all', 'testpool/media'], result: mockFixtures.zfsGetMedia() })
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['get', '-j', 'all', 'testpool'], result: mockFixtures.zfsGetAll() })
    // Mountpoint stat for the media dataset's permissions.
    mock.addFixture({ command: '/usr/bin/stat', args: ['-c', '%U %G %a', '/testpool/media'], result: { stdout: 'root root 755\n', stderr: '', exitCode: 0 } })
    // --- Epic 5: snapshots — testpool/media has two (snap1 older, snap2 newer).
    // Reads need real JSON; snapshot/rename/rollback/destroy mutations succeed
    // via the command-only `/usr/sbin/zfs` fallback registered below.
    mock.addFixture({ command: '/usr/sbin/zfs', args: zfsSnapshotDetailArgs('testpool/media'), result: mockFixtures.zfsSnapshotsMedia() })
    // Story ident.1: dataset guids (bound into the destroy confirm) and the
    // snapshot createtxgs a rollback confirm binds (snap1 120, snap2 240 — the
    // same txgs the detail fixture above carries).
    for (const [ds, guid] of [['testpool', '5823146802312415237'], ['testpool/media', '11406370120451780214'], ['testpool/vm-100-disk-0', '2907345152280611930']]) {
      mock.addFixture({ command: '/usr/sbin/zfs', args: ['get', '-H', '-o', 'value', 'guid', '--', ds], result: { stdout: `${guid}\n`, stderr: '', exitCode: 0 } })
    }
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['list', '-t', 'snapshot', '-Hp', '-o', 'name,createtxg', '-d', '1', '--', 'testpool/media'], result: {
      stdout: 'testpool/media@snap1\t120\ntestpool/media@snap2\t240\n',
      stderr: '',
      exitCode: 0,
    } })
    // chown / chmod succeed for any target in dev mock.
    mock.addFixture({ command: '/usr/bin/chown', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/chmod', result: { stdout: '', stderr: '', exitCode: 0 } })
    // The access writer's recursive setgid walk (`find <dir> -type d -exec chmod g+s {} +`).
    mock.addFixture({ command: '/usr/bin/find', result: { stdout: '', stderr: '', exitCode: 0 } })

    // --- Epic 4.7.2: layered access / POSIX ACLs -------------------------
    // Feature-detect: the acl package is present (getfacl/setfacl available).
    mock.addFixture({ command: '/usr/bin/getfacl', args: ['--version'], result: {
      stdout: 'getfacl 2.3.1\n',
      stderr: '',
      exitCode: 0,
    } })
    // testpool/media starts with acltype=off so the GET reports mode-only and a
    // named grant exercises the auto-enable path (zfs set acltype=posixacl).
    mock.addFixture({ command: '/usr/sbin/zfs', args: ['get', '-Hp', '-o', 'value', 'acltype', 'testpool/media'], result: {
      stdout: 'off\n',
      stderr: '',
      exitCode: 0,
    } })
    // A representative ACL for /testpool/media (used when acltype is posixacl):
    // owner rwx, owning-group r-x, everyone ---, one named user (alice rwx),
    // managed mask, and a matching default ACL for inheritance.
    const getfaclMedia = [
      'user::rwx',
      'user:alice:rwx',
      'group::r-x',
      'mask::rwx',
      'other::---',
      'default:user::rwx',
      'default:user:alice:rwx',
      'default:group::r-x',
      'default:mask::rwx',
      'default:other::---',
      '',
    ].join('\n')
    mock.addFixture({ command: '/usr/bin/getfacl', args: ['-pcE', '/testpool/media'], result: {
      stdout: getfaclMedia,
      stderr: '',
      exitCode: 0,
    } })
    // Raw variant (keeps the `# file:/owner:/group:` header) for the Advanced panel.
    mock.addFixture({ command: '/usr/bin/getfacl', args: ['-pE', '/testpool/media'], result: {
      stdout: [
        '# file: /testpool/media',
        '# owner: root',
        '# group: root',
        getfaclMedia,
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    } })
    // access.2: the dev mock's AHR pool `ahr0` is a fresh btrfs mount — mode
    // 755, root-owned, POSIX ACLs native (no acltype switch) and no extended
    // entries yet, which is exactly what getfacl prints for such a directory.
    const getfaclAhr0 = 'user::rwx\ngroup::r-x\nother::r-x\n'
    mock.addFixture({ command: '/usr/bin/stat', args: ['-c', '%U %G %a', '/mnt/anas-ahr/ahr0'], result: { stdout: 'root root 755\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/getfacl', args: ['-pcE', '/mnt/anas-ahr/ahr0'], result: { stdout: getfaclAhr0, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/getfacl', args: ['-pE', '/mnt/anas-ahr/ahr0'], result: {
      stdout: `# file: /mnt/anas-ahr/ahr0\n# owner: root\n# group: root\n${getfaclAhr0}`,
      stderr: '',
      exitCode: 0,
    } })
    // setfacl mutations (--set access, -d default, -b -k clear) succeed for any
    // target in dev mock; command-only fallback covers the dynamic specs.
    mock.addFixture({ command: '/usr/bin/setfacl', result: { stdout: '', stderr: '', exitCode: 0 } })
    // acltype read for other datasets falls through to the command-only zfs
    // fallback below (empty stdout → not posixacl), which is the correct default.
    // --- Epic 8: identity (getent-backed, source-agnostic via nsswitch) ---
    // Representative sample: root (0), a local SMB-enabled share user (media,
    // uid 1000), a filtered service account (backup-svc keeps uid 1001 so it
    // stays share-relevant; sub-1000 daemon/bin/www-data are filtered out), and
    // a group with members (smbusers). In dev mock every user/group is "local".
    const getentPasswd = [
      'root:x:0:0:root:/root:/bin/bash',
      'daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin',
      'bin:x:2:2:bin:/bin:/usr/sbin/nologin',
      'www-data:x:33:33:www-data:/var/www:/usr/sbin/nologin',
      'media:x:1000:1000:Media User:/home/media:/usr/sbin/nologin',
      'backup-svc:x:1001:1001::/home/backup-svc:/usr/sbin/nologin',
      '',
    ].join('\n')
    const getentGroup = [
      'root:x:0:',
      'daemon:x:1:',
      'users:x:100:',
      'media:x:1000:media',
      'smbusers:x:1001:media,backup-svc',
      '',
    ].join('\n')
    mock.addFixture({ command: '/usr/bin/getent', args: ['passwd'], result: { stdout: getentPasswd, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/getent', args: ['group'], result: { stdout: getentGroup, stderr: '', exitCode: 0 } })
    // `-s files` = only the LOCAL DB (marks a user/group manageable vs directory).
    mock.addFixture({ command: '/usr/bin/getent', args: ['-s', 'files', 'passwd'], result: { stdout: getentPasswd, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/getent', args: ['-s', 'files', 'group'], result: { stdout: getentGroup, stderr: '', exitCode: 0 } })
    // getent shadow — expiry drives the `locked` flag; backup-svc is expired.
    mock.addFixture({ command: '/usr/bin/getent', args: ['shadow'], result: {
      stdout: [
        'root:!:19000:0:99999:7:::',
        'media:!:19000:0:99999:7:::',
        'backup-svc:!:19000:0:99999:7::1:',
        '',
      ].join('\n'),
      stderr: '',
      exitCode: 0,
    } })
    // pdbedit -L — which users have a Samba passdb entry (SMB-enabled). Only media.
    mock.addFixture({ command: '/usr/bin/pdbedit', args: ['-L'], result: {
      stdout: 'media:1000:Media User\n',
      stderr: '',
      exitCode: 0,
    } })
    // Single-name getent lookups used by the detail GET + mutation existence
    // checks. Command-only fallbacks below return exit 0 for any other name,
    // which the routes read as "resolves / is local" — fine for dev mutations.
    mock.addFixture({ command: '/usr/bin/getent', args: ['passwd', 'media'], result: { stdout: 'media:x:1000:1000:Media User:/home/media:/usr/sbin/nologin\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/getent', args: ['group', 'smbusers'], result: { stdout: 'smbusers:x:1001:media,backup-svc\n', stderr: '', exitCode: 0 } })
    // cr.29: a create looks its uid/gid up BY NUMBER (`getent passwd 1002`);
    // the sample's in-band ids are 1000/1001, so any number from 1002 is free
    // (exit 2, as getent(1) documents for a key the database does not hold).
    mock.addFixture({ command: '/usr/bin/getent', argsMatch: a => a.length === 2 && (a[0] === 'passwd' || a[0] === 'group') && Number(a[1]) >= 1002, result: { stdout: '', stderr: '', exitCode: 2 } })
    // Identity mutations (useradd/usermod/groupadd/gpasswd/smbpasswd) — dynamic
    // args, so command-only fallbacks let dev-mode mutations succeed.
    mock.addFixture({ command: '/usr/sbin/useradd', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/usermod', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/userdel', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/groupadd', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/groupdel', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/gpasswd', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/smbpasswd', result: { stdout: '', stderr: '', exitCode: 0 } })
    // Command-only getent fallback (exit 0, non-parseable stdout). Registered
    // AFTER the exact fixtures so those still win. It makes the LOCAL check
    // (`getent -s files <db> <name>`, which only tests exit 0) pass for the
    // sample users/groups, so their mutations don't 409-as-directory in dev. It
    // does NOT resolve as a valid passwd/group line, so `resolveUser`/`resolveGroup`
    // still return null for unknown names → the 404/409 paths behave correctly.
    mock.addFixture({ command: '/usr/bin/getent', result: { stdout: 'x\n', stderr: '', exitCode: 0 } })
    // The import gate's stored-mountpoint read for the importable sample pool
    // (cr.52r D4 / cr.52s-b (5)): the root's two rows, at a safe mountpoint.
    // cr.70 (b) refuses an exit-0 read that names no root mountpoint, so the
    // command-only zfs fallback below (empty stdout) would otherwise make every
    // dev-mode import refuse. Registered BEFORE the fallback so it wins.
    mock.addFixture({
      command: '/usr/sbin/zfs',
      args: ['get', '-H', '-r', '-o', 'name,property,value', 'mountpoint,canmount', '--', 'oldtank'],
      result: { stdout: 'oldtank\tmountpoint\t/mnt/anas-oldtank\noldtank\tcanmount\ton\n', stderr: '', exitCode: 0 },
    })
    // Dynamic-arg zfs mutations (create/set/destroy) — command-only fallback,
    // taking effect only when no exact read fixture above matches.
    mock.addFixture({ command: '/usr/sbin/zfs', result: { stdout: '', stderr: '', exitCode: 0 } })

    // --- Epic 6: SMB shares ----------------------------------------------
    // smbstatus --json: one live connection to the [media] share.
    mock.addFixture({ command: '/usr/bin/smbstatus', args: ['--json'], result: {
      stdout: JSON.stringify({
        sessions: {
          3410950666: { username: 'media', remote_machine: '10.0.0.50', hostname: 'ipv4:10.0.0.50:49610' },
        },
        tcons: {
          3813605233: { service: 'media', session_id: '3410950666', machine: '10.0.0.50' },
        },
      }),
      stderr: '',
      exitCode: 0,
    } })
    // smbstatus -S text fallback (unused when --json is available).
    mock.addFixture({ command: '/usr/bin/smbstatus', args: ['-S'], result: { stdout: '', stderr: '', exitCode: 0 } })
    // systemctl reload smbd — config-change side effect.
    mock.addFixture({ command: '/usr/bin/systemctl', args: ['reload', 'smbd'], result: { stdout: '', stderr: '', exitCode: 0 } })
    // testparm — the smb.conf write gate (smbsvc.1); dev candidates validate OK.
    mock.addFixture({ command: '/usr/bin/testparm', result: { stdout: 'Loaded services file OK.', stderr: '', exitCode: 0 } })

    // --- Epic 2: Dashboard -----------------------------------------------
    // Service-active probes for the share status panel (GET /v1/status).
    mock.addFixture({ command: '/usr/bin/systemctl', args: ['is-active', 'smbd'], result: { stdout: 'active\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/systemctl', args: ['is-active', 'nfs-server'], result: { stdout: 'active\n', stderr: '', exitCode: 0 } })
    // Live per-pool/disk I/O sample for GET /v1/telemetry (two-sample window).
    mock.addFixture({ command: '/usr/sbin/zpool', args: ['iostat', '-plv', '--', 'testpool', '1', '2'], result: mockFixtures.zpoolIostat() })

    // --- Epic 7: NFS exports ---------------------------------------------
    // `exportfs -ra` reloads the kernel export table after each mutation.
    mock.addFixture({ command: '/usr/sbin/exportfs', args: ['-ra'], result: { stdout: '', stderr: '', exitCode: 0 } })
    // --- Epic 18: Mounts -------------------------------------------------
    // Seed a writable temp /etc/fstab from the sample, point storage.cfg at the
    // read-only fixture, and register findmnt + mount lifecycle command mocks so
    // dev reads real sample mounts and writes never touch the host.
    const mountsFixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/mounts')
    if (!envFstabPath) {
      fstabPath = join(tmpdir(), `anas-mock-fstab-${process.pid}`)
      try {
        copyFileSync(join(mountsFixtures, 'fstab-anas-managed'), fstabPath)
      }
      catch { /* best-effort seed */ }
    }
    if (!mountsStoragePath) {
      // cr.32r: the mock's ONE storage.cfg — the read-only fixture, always
      // (the old comment here claimed "only when the real file is absent",
      // which the code never checked). Every mock reader wired below — the
      // mounts routes and the pool/iSCSI/access gates alike — answers from
      // this file, so a mock test never reads the host's /etc/pve/storage.cfg.
      mountsStoragePath = join(mountsFixtures, 'storage.cfg')
    }
    // findmnt --json → the full sample mount tree.
    try {
      mock.addFixture({ command: '/usr/bin/findmnt', args: ['--json'], result: {
        stdout: readFileSync(join(mountsFixtures, 'findmnt-full.json'), 'utf8'),
        stderr: '',
        exitCode: 0,
      } })
    }
    catch { /* fixture missing — GET /mounts still fail-opens to fstab-only */ }
    // `timeout 2 stat -f` health probe — a healthy answer with capacity.
    mock.addFixture({ command: '/usr/bin/timeout', result: { stdout: '4096 8203953 6637110 6291265\n', stderr: '', exitCode: 0 } })
    // Mount lifecycle side effects (daemon-reload / mount / umount) succeed.
    mock.addFixture({ command: '/usr/bin/systemctl', args: ['daemon-reload'], result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/mount', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/umount', result: { stdout: '', stderr: '', exitCode: 0 } })
    // lsof (busy-unmount holder list) — nothing holding by default.
    mock.addFixture({ command: '/usr/bin/lsof', result: { stdout: '', stderr: '', exitCode: 1 } })

    // --- Epic 11 + AHR: hybrid-RAID read layer ---------------------------
    // Replays the stage-0 pool `ahr0` (raid5×3 + raid1×2 → LVM → btrfs,
    // healthy, mounted) from the genuine ground-truth captures. See
    // fixtures/ahr/NOTES.md for provenance (incl. which files are
    // reconstructed/synthetic).
    mock.addFixture({ command: '/usr/bin/cat', args: MDSTAT_CAT_ARGS, result: mockFixtures.ahrMdstat() })
    // Both bands' parity counters, readable and zero — the healthy pool this
    // mock replays. A counter that cannot be READ is not coverage (sixth pass,
    // N12): the band lands in `bandsSkipped`, not `bandsChecked`, so the dev
    // mock has to answer with a number or its scrub reports nothing checked.
    for (const kernel of ['md127', 'md126']) {
      mock.addFixture({
        command: '/usr/bin/cat',
        args: [`/sys/block/${kernel}/md/mismatch_cnt`],
        result: { stdout: '0\n', stderr: '', exitCode: 0 },
      })
    }
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md127'), result: mockFixtures.ahrMdadmExportR1() })
    mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmDetailExportArgs('/dev/md126'), result: mockFixtures.ahrMdadmExportR2() })
    // ident.3: the md identity INSIDE each ahr0 member partition — what destroy
    // reads before it zeroes or zaps anything (band 1 = r1's UUID, band 2 = r2's).
    for (const [part, exp] of [
      ['ata-WDC_WD2003FZEX-00SRLA0_WD-12345678-part1', mockFixtures.ahrMdadmExportR1()],
      ['ata-WDC_WD2003FZEX-00SRLA0_WD-23456789-part1', mockFixtures.ahrMdadmExportR1()],
      ['ata-WDC_WD2003FZEX-00SRLA0_WD-34567890-part1', mockFixtures.ahrMdadmExportR1()],
      ['ata-WDC_WD2003FZEX-00SRLA0_WD-23456789-part2', mockFixtures.ahrMdadmExportR2()],
      ['ata-WDC_WD2003FZEX-00SRLA0_WD-34567890-part2', mockFixtures.ahrMdadmExportR2()],
    ] as const)
      mock.addFixture({ command: '/usr/sbin/mdadm', args: mdadmExamineExportArgs(`/dev/disk/by-id/${part}`), result: exp })
    // sdd3 is the unprotected band-3 slice: labelled, empty, no superblock.
    mock.addFixture({
      command: '/usr/sbin/mdadm',
      args: mdadmExamineExportArgs('/dev/disk/by-id/ata-WDC_WD2003FZEX-00SRLA0_WD-34567890-part3'),
      result: { stdout: '', stderr: 'mdadm: No md superblock detected', exitCode: 1 },
    })
    mock.addFixture({ command: '/usr/bin/lsblk', args: AHR_LSBLK_ARGS, result: mockFixtures.ahrLsblk() })
    // The create-name OCCUPANCY check reads partition labels with a lighter
    // lsblk call (`-o NAME,PARTLABEL`); the dev pool's labels are nothing a
    // fresh create name collides with.
    mock.addFixture({ command: '/usr/bin/lsblk', args: ['-J', '-o', 'NAME,PARTLABEL'], result: { stdout: JSON.stringify({ blockdevices: [] }), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/vgs', args: VGS_ARGS, result: mockFixtures.ahrVgs() })
    mock.addFixture({ command: '/usr/sbin/lvs', args: LVS_ARGS, result: mockFixtures.ahrLvs() })
    mock.addFixture({ command: '/usr/bin/findmnt', args: AHR_FINDMNT_ARGS, result: mockFixtures.ahrFindmnt() })
    mock.addFixture({ command: '/usr/bin/btrfs', args: btrfsUsageArgs('/mnt/anas-ahr/ahr0'), result: mockFixtures.ahrBtrfsUsage() })
    // --- Epic 11 + AHR: mutation layer (create/destroy/scrub) -------------
    // pvs backs the destroy teardown's checks-then-acts PV pass.
    mock.addFixture({ command: '/usr/sbin/pvs', args: PVS_ARGS, result: mockFixtures.ahrPvs() })
    // Dynamic-arg mutation commands succeed via command-only fallbacks. The
    // mdadm fallback carries a generic MD_UUID so create's pin step can read
    // an identity for ANY pool name (the exact md127/md126 export fixtures
    // above still win for the ahr0 read layer); every command that ignores
    // stdout (--create/--stop/--zero-superblock/--action=check) is unaffected.
    mock.addFixture({ command: '/usr/sbin/mdadm', result: { stdout: 'MD_UUID=aaaaaaaa:bbbbbbbb:cccccccc:dddddddd\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/sgdisk', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/udevadm', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/pvcreate', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/vgcreate', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/lvcreate', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/lvremove', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/vgremove', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/pvremove', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/mkfs.btrfs', result: { stdout: '', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/sbin/update-initramfs', result: { stdout: '', stderr: '', exitCode: 0 } })
    // own.11: the mdadm.conf owner restarts the monitor after a PROGRAM line change.
    mock.addFixture({ command: '/usr/bin/systemctl', args: ['try-restart', 'mdmonitor.service'], result: { stdout: '', stderr: '', exitCode: 0 } })
    // Scrub: `btrfs scrub status` answers a FINISHED, clean pass — since cr3
    // (ahr-heal review item 7) a status with no `Status:` line is a pass with
    // no verdict, never "clean", so the dev pool's scrub says what a real one
    // does (no `Scrub started:` stamp: a fixed one would read as an earlier
    // pass). Every other btrfs verb keeps the command-only fallback; the exact
    // `filesystem usage` fixture above still wins. realpath resolves the
    // /dev/md/<name> symlink for the check-wait; perl is the PVE notifier.
    mock.addFixture({
      command: '/usr/bin/btrfs',
      argsMatch: args => args[0] === 'scrub' && args[1] === 'status',
      result: { stdout: 'UUID:             00000000-0000-0000-0000-000000000000\nStatus:           finished\nDuration:         0:00:01\nError summary:    no errors found\n', stderr: '', exitCode: 0 },
    })
    mock.addFixture({ command: '/usr/bin/btrfs', result: { stdout: '', stderr: '', exitCode: 0 } })
    // cr3 (handed): `realpath -e -- <mountpoint>` (the wave's mountpoint checks)
    // resolves the two seeded mountpoints to themselves, ahead of the
    // catch-all below that answers every other realpath with the md device.
    // argsMatch, like the two reads above, so a test's own exact answer wins.
    for (const mp of ['/testpool/media', '/mnt/anas-ahr/ahr0'])
      mock.addFixture({ command: '/usr/bin/realpath', argsMatch: a => sameArgs(a, ['-e', '--', mp]), result: { stdout: `${mp}\n`, stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/realpath', result: { stdout: '/dev/md127\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: '/usr/bin/perl', result: { stdout: '', stderr: '', exitCode: 0 } })

    // --- Cloud sync (rclone.1): rclone + the config verbs the remotes routes
    // read. `config dump` is DYNAMIC — it re-parses the file ANAS just wrote,
    // the way the real binary reads it back, so the post-write gate (the dump
    // must list the section) behaves like production in the dev mock too.
    const mockRcloneBase = rcloneBaseArgs(rclonePaths.configFile)
    mock.addFixture({ command: RCLONE, args: ['version'], result: { stdout: 'rclone v1.60.1\n', stderr: '', exitCode: 0 } })
    mock.addFixture({ command: RCLONE, args: [...mockRcloneBase, 'config', 'providers'], result: { stdout: JSON.stringify([]), stderr: '', exitCode: 0 } })
    mock.addFixture({ command: RCLONE, args: [...mockRcloneBase, 'obscure', '-'], result: { stdout: 'mock-obscured\n', stderr: '', exitCode: 0 } })
    const mockRcloneExec = mock.exec.bind(mock)
    mock.exec = async (command, args, execOpts) => {
      // The verb rides AFTER the base args (--config <file> --ask-password=false).
      if (command === RCLONE && args.at(-2) === 'config' && args.at(-1) === 'dump') {
        let text = ''
        try {
          text = await readFile(rclonePaths.configFile, 'utf-8')
        }
        catch { /* absent file → no sections, like the real binary */ }
        const dump: Record<string, Record<string, string>> = {}
        for (const section of listSections(parseRcloneConf(text)))
          dump[section.name] = { ...section.values }
        return { stdout: JSON.stringify(dump), stderr: '', exitCode: 0 }
      }
      return mockRcloneExec(command, args, execOpts)
    }
  }

  const confirmStore = new ConfirmStore()

  // Resolve the smb.conf path: explicit option > env > (mock: throwaway temp
  // copy of the dev fixture so mock writes never clobber the repo) > default.
  // The order and the env name are the owner's (services/smb-conf-file.ts).
  const smbConfPath = smbConfFile.resolvedPath({
    explicit: opts?.smbConfPath,
    mockPath: opts?.mock ? createMockSmbConf : undefined,
  })

  server.register(healthRoutes, { prefix: '/v1' })
  // Read-only filesystem browse (Epic 16.9) — backs the directory picker and
  // gentle path validation. No mutation; node fs only. Its registration (below)
  // takes the executor and the share/export paths since cr.62: a reader without
  // Sys.Modify is bounded to the shares, exports and dataset mountpoints.
  // iSCSI read-layer path overrides, declared ONCE and shared by every route
  // that has to ask "is a LUN holding this?" (story iscsi.6) as well as by the
  // iSCSI routes themselves. Defaults live in the service (the real host
  // locations); one env points them all at a materialised capture so no test
  // ever reads the kernel.
  //
  // `backingExists` is a TEST SEAM (story backup2.7): no test host has a
  // `/dev/zvol/...` to stat, so without an override every LUN in every test
  // reads `backingExists: false` and nothing that needs a PRESENT backing — the
  // image restore above all — could be exercised through the routes at all.
  // `ANAS_ISCSI_BACKING_PRESENT` is a colon-separated list of paths to report
  // as present; anything else still gets the real `stat`.
  const backingPresent = (process.env.ANAS_ISCSI_BACKING_PRESENT ?? '')
    .split(':')
    .filter(p => p.startsWith('/'))
  const iscsiDeviceStat = deviceStatSeamFromEnv(process.env.ANAS_ISCSI_DEVICE_STAT)
  const iscsiPaths = {
    // The same resolved mdadm.conf every other route reads: the iSCSI context's
    // AHR ownership read must never fall back to the node default under a mock.
    mdadmConfPath,
    configfsRoot: process.env.ANAS_ISCSI_CONFIGFS,
    blockRoot: process.env.ANAS_ISCSI_SYS_BLOCK,
    saveconfigPath: process.env.ANAS_ISCSI_SAVECONFIG,
    // cr.32r: the SAME resolved path the mounts routes use — mock mode gets
    // the fixture, so the held-by-LUN/PVE tagging never reads the host.
    pveStorageCfg: mountsStoragePath,
    // The node's own initiator IQN (the "Add this node" door). A test host has
    // no open-iscsi state to read; the default fail-opens to null on its own,
    // and the env points the read at a temp file when a test wants a value.
    initiatorNamePath: process.env.ANAS_ISCSI_INITIATOR_NAME,
    ...(backingPresent.length > 0
      ? { backingExists: async (path: string): Promise<boolean | null> => (backingPresent.includes(path) ? true : null) }
      : {}),
    // ident.2: the served-device comparison's stat, seamed the same way.
    ...(iscsiDeviceStat ? { deviceStat: iscsiDeviceStat } : {}),
  }
  server.register(fsRoutes, { prefix: '/v1', executor, smbConfPath, exportsPath })
  // rclone.5: POST /jobs/:id/cancel is confirm-gated, so the job routes take the store.
  server.register(jobRoutes, { prefix: '/v1', jobQueue, confirmStore })
  // fstabPath + pveStoragePath feed the story 3.27 mountpoint flow: fstab
  // collision checks and the story 3.25 PVE-managed hands-off guard. Both
  // default inside the route to the real host paths; the env overrides make the
  // guard and collisions testable (and keep mock reads off the host).
  // ONE DiskIdentityCache for every consumer of the disk inventory: the Disks
  // screen and the pool composability pre-flight (D4) must read the same
  // identities, not re-derive them per route.
  const diskIdentityCache = new DiskIdentityCache(executor)
  // vdevRemoveSettleMs (story vdevs.2): how long a vdev-remove job waits for the
  // vdev to leave `zpool status`. Defaults inside the route to 10 s; the env
  // override keeps the "still there afterwards" failure path testable.
  const vdevRemoveSettleMs = Number.parseInt(process.env.ANAS_VDEV_REMOVE_SETTLE_MS ?? '', 10)
  server.register(poolRoutes, {
    prefix: '/v1',
    executor,
    jobQueue,
    confirmStore,
    fstabPath,
    // cr.24 — the Export/Destroy confirms list what references the pool (SMB
    // shares, NFS exports, backup/cloud/replication tasks, schedules, mounts).
    // Same paths the share/backup/schedule routes edit, so ONE env override
    // points every reader at a materialised capture in a test.
    smbConfPath,
    exportsPath,
    systemdDir,
    stores: { backup: backupStore, cloud: cloudStore, replication: replicationStore, schedule: scheduleStore },
    // cr.32r: was `process.env.ANAS_STORAGE_CFG` un-defaulted — with the env
    // unset the pool gates read the REAL /etc/pve/storage.cfg on a PVE host.
    // Now the same resolved path as the mounts routes: env, then (mock only)
    // the fixture, then undefined = the route's real-path default.
    pveStoragePath: mountsStoragePath,
    iscsiPaths,
    diskIdentityCache,
    mdadmConfPath,
    ...(Number.isFinite(vdevRemoveSettleMs) && vdevRemoveSettleMs >= 0 ? { vdevRemoveSettleMs } : {}),
  })
  // The ONE permissions writer (access.1/access.2): the datasets editor, the
  // AHR editor and the share grant all run through this instance.
  // cr.32r: the access service takes the resolved path too — without it its
  // directory-storage lookup falls back to env → the real /etc/pve on a mock.
  // cr5.spg: the permissions door checks a share path against the SAME fstab
  // the share lists and the Mounts view read.
  const accessService = createAccessService({ executor, iscsiPaths, pveStorageCfg: mountsStoragePath, mdadmConfPath, fstabPath })
  // datasetRoutes also reads the share configs to report associated shares
  // (Epic 4.4) and the reference sources to warn on destroy (cr5.dr) — same
  // paths the share routes edit, fstab included.
  server.register(datasetRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, smbConfPath, exportsPath, fstabPath, transport, iscsiPaths, accessService, systemdDir, replicationStore, stores: { backup: backupStore, cloud: cloudStore, replication: replicationStore, schedule: scheduleStore }, membersFile })
  server.register(smbShareRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, smbConfPath, fstabPath, systemdDir, scheduleStore, accessService, mdadmConfPath })
  server.register(nfsExportRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, exportsPath, fstabPath, accessService })
  server.register(shareIdentityRoutes, {
    prefix: '/v1',
    executor,
    jobQueue,
    confirmStore,
    // The delete routes read it to refuse an identity a share still names in
    // `valid users` — the SAME path the share routes edit.
    smbConfPath,
    // A create reads the share and export paths as the roots a picked
    // uid/gid must own nothing under (cr.29) — the SAME file the NFS routes edit.
    exportsPath,
    // The dev mock never spawns anything, so probing the real /usr/bin/smbpasswd
    // would make the SMB paths untestable on a machine without samba.
    // cr.29d: the user delete reads USERGROUPS_ENAB from the node's
    // login.defs; the mock leaves it unset (PVE's `yes`, never the host's file).
    ...(opts?.mock ? { smbpasswdAvailable: async () => true } : { loginDefsPath: '/etc/login.defs' }),
    // The id gate's AHR pool read — the same file every other route reads.
    mdadmConfPath,
  })
  // Recurring replication tasks (Epic 5.5.3) — units-as-store CRUD + status.
  server.register(replicationTaskRoutes, { prefix: '/v1', executor, jobQueue, store: replicationStore, transport })
  // Stage-3 remotes registry (Epic 5.5.2) — corosync-store CRUD + diagnostics.
  server.register(replicationRemotesRoutes, { prefix: '/v1', executor, jobQueue, paths: remotesPaths, transport, store: replicationStore })
  // PBS file backup (Epic 16) — repositories registry (CAS + creds + test) and
  // the systemd units-as-store task CRUD + LOCAL-ONLY status + Run-Now.
  // The iSCSI read layer's paths ride along for backup2.4's LUN-source picker —
  // the SAME overrides the iSCSI routes take below, so one env points both at a
  // materialised capture and neither ever reads the kernel in a test.
  server.register(backupRoutes, {
    prefix: '/v1',
    executor,
    jobQueue,
    // backup2.6/2.7 — a whole-image LUN restore and an in-place file restore
    // over live data both ride the same 409 + X-Anas-Confirm-Code gate every
    // other data-destroying op does.
    confirmStore,
    paths: backupReposPaths,
    store: backupStore,
    iscsiPaths,
    mdadmConfPath,
    // backup2.10 — a file-backed new LUN on an AHR pool takes its boot ordering
    // from the SAME fstab (and mock override) the iSCSI add-LUN route uses.
    fstabPath,
  })
  // Cloud sync — remotes (rclone.1) and tasks (rclone.2): ANAS's own
  // rclone.conf (0600), the provider catalogue, the remote CRUD and the bounded
  // lsjson Test, plus the `anas-cloud-*` unit store, its Run-Now and its run
  // job. The task store now answers the remotes DELETE refusal (the default
  // `referencingTasks`). The run's source guard reads the SAME fstab the Mounts
  // routes do, and its consistency derivation the same storage.cfg — one env
  // override points all of them at a materialised capture in a test.
  server.register(cloudRoutes, {
    prefix: '/v1',
    executor,
    jobQueue,
    paths: rclonePaths,
    store: cloudStore,
    fstabPath,
    mdadmConfPath,
    // ident.4 (b): a remote PUT that re-points tasks is a 409 + confirm.
    confirmStore,
    ...(mountsStoragePath ? { storagePath: mountsStoragePath } : {}),
    // The dev mock never spawns anything, so probing the real /usr/bin/rclone
    // would make the cloud paths untestable on a machine without rclone.
    ...(opts?.mock ? { rcloneAvailable: async () => true } : {}),
  })
  // Uniform snapshot schedules (Epic 17.3/17.4) — units-as-store CRUD + status +
  // fire (take + prune). AHR targets mount @data on demand at subvolRuntimeDir.
  const subvolRuntimeDir = process.env.ANAS_AHR_SUBVOL_RUNTIME_DIR
    ?? (opts?.mock ? join(tmpdir(), `anas-mock-ahr-subvol-${process.pid}`) : undefined)
  server.register(scheduleRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, store: scheduleStore, subvolRuntimeDir, mdadmConfPath })
  // Periodic scrub (Epic 17.5 + selfheal.4) — uniform on/off surface; ZFS
  // property + the node-level anas-scrub timer (same unit dir as schedules).
  server.register(scrubRoutes, { prefix: '/v1', executor, jobQueue, systemdDir, mdadmConfPath })
  // Mounts (Epic 18) — external & local storage. fstab round-trip + findmnt
  // inventory + PVE-tagged hands-off + guarded status probe.
  server.register(mountsRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, fstabPath, credsDir, storagePath: mountsStoragePath, mdadmConfPath, iscsiPaths, smbConfPath, exportsPath, systemdDir, stores: { backup: backupStore, cloud: cloudStore, replication: replicationStore, schedule: scheduleStore }, procRoot })
  // iSCSI reads (iscsi epic, story iscsi.2) — LIO's persisted saveconfig.json
  // joined against live configfs. Read-only; every mutation is iscsi.4's. The
  // paths default inside the service to the real host locations and are
  // overridable so tests (and a dev box with no LIO) never read the kernel.
  server.register(iscsiRoutes, { prefix: '/v1', executor, jobQueue, ...iscsiPaths })
  // iSCSI mutations (story iscsi.4) — targets, portals, ACL/CHAP and LUNs. Every
  // one is a job, every sequence runs under the one daemon-wide LIO mutex, and
  // each ends in `targetcli saveconfig` — never over a degraded restore (GT-22).
  server.register(iscsiMutationRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, fstabPath, ...iscsiPaths })
  server.register(diskRoutes, { prefix: '/v1', executor, diskIdentityCache, iscsiPaths, mdadmConfPath })
  // AHR hybrid RAID (Epic 11 + AHR). The per-pool AhrExpansionIntent store
  // (§5.3 — the ONLY persisted expansion state) lives under /etc/anas/ahr;
  // dev mock keeps it in a throwaway temp dir so nothing touches the host.
  const ahrIntentDir = process.env.ANAS_AHR_INTENT_DIR
    ?? (opts?.mock ? join(tmpdir(), `anas-mock-ahr-intent-${process.pid}`) : '/etc/anas/ahr')
  // READ layer (list/detail/preview) — detail carries the live intent (§6.2).
  server.register(ahrRoutes, { prefix: '/v1', executor, diskIdentityCache, intentDir: ahrIntentDir, jobQueue, iscsiPaths, mdadmConfPath })
  // AHR mutations: create/destroy/scrub (routes/ahr-mutate.ts).
  server.register(ahrMutationRoutes, {
    prefix: '/v1',
    executor,
    jobQueue,
    confirmStore,
    diskIdentityCache,
    fstabPath,
    // cr.24 — the AHR destroy confirm lists what references the pool, read
    // through the same paths the share/backup/schedule routes use.
    smbConfPath,
    exportsPath,
    systemdDir,
    stores: { backup: backupStore, cloud: cloudStore, replication: replicationStore, schedule: scheduleStore },
    mdadmConfPath,
    mountBase: ahrMountBase,
    iscsiPaths,
    intentDir: ahrIntentDir,
  })
  // AHR expansion engine (Epic 11.6, AHR-DESIGN §5) — plan/expand/resume/
  // abandon + guided replace.
  server.register(ahrExpansionRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, diskIdentityCache, intentDir: ahrIntentDir, mdadmConfPath })
  // AHR hot spares (story 11.11, AHR-DESIGN §11) — attach/remove, both
  // confirm-gated; md owns failover after attach.
  server.register(ahrSpareRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, diskIdentityCache, intentDir: ahrIntentDir, mdadmConfPath })
  // AHR read cache (story ahrcache.1, AHR-DESIGN §13) — lvmcache writethrough
  // attach/detach. No confirm gate: nothing that holds an only copy is
  // destroyed (writethrough never holds one).
  server.register(ahrCacheRoutes, { prefix: '/v1', executor, jobQueue, diskIdentityCache, intentDir: ahrIntentDir, mdadmConfPath })
  // AHR btrfs snapshots (story 11.12, AHR-DESIGN §12) — list/create/delete/
  // rollback over the @data/@snapshots subvolume layout; delete/rollback
  // confirm-gated. Refused on flat-layout pools (no migration verb).
  server.register(ahrSnapshotRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, intentDir: ahrIntentDir, fstabPath, mdadmConfPath })
  // AHR permissions editor (story access.2) — the datasets editor's writer on
  // the pool's mount, through the shared access service.
  server.register(ahrAccessRoutes, { prefix: '/v1', executor, jobQueue, confirmStore, iscsiPaths, accessService, mdadmConfPath })
  // Dashboard aggregate + live telemetry (Epic 2). Read-only; composes the pool,
  // disk, share, job, and AHR (11.10) sources above, plus on-demand
  // ARC/iostat/net sampling.
  // The dashboard takes the SAME injectable iSCSI paths the read routes do, so
  // the `iscsi` warning category (story iscsi.5) reads the fixture tree in tests
  // and the real one in production, and never a mix of the two.
  server.register(dashboardRoutes, { prefix: '/v1', executor, jobQueue, diskIdentityCache, smbConfPath, exportsPath, systemdDir, backupStore, cloudStore, replicationStore, scheduleStore, fstabPath, storagePath: mountsStoragePath, mdadmConfPath, ahrIntentDir, iscsiPaths })

  server.decorate('jobQueue', jobQueue)
  server.decorate('executor', baseExecutor)
  // Exposed for the AHR daemon-start boot scan (index.ts): the shared §5.3
  // resume core needs the disk-identity cache + the intent store dir to
  // re-attach an interrupted expansion after a restart (issue #1).
  server.decorate('diskIdentityCache', diskIdentityCache)
  server.decorate('ahrIntentDir', ahrIntentDir)
  // Exposed for the boot scan's cache-recover re-attach: an unmounted pool's
  // real configured mountpoint lives in the pool's OWN fstab line (cr.52r
  // D3/P2) — the same injectable path every mounts route uses.
  server.decorate('fstabPath', fstabPath)
  // Exposed for the iSCSI stub quarantine at daemon start (index.ts): the same
  // injectable paths every iSCSI route uses, so the boot pass reads the fixture
  // tree under test and the real one in production — never a mix (story
  // `iscsi.8`).
  server.decorate('iscsiPaths', iscsiPaths)

  return server
}

/**
 * Copy the dev smb.conf fixture to a throwaway temp file and return its path.
 * Mock-mode share mutations then edit this copy (surgical, atomic) instead of a
 * real system file or the repo fixture.
 */
function createMockSmbConf(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const fixture = join(here, 'fixtures/samba/smb.conf')
  const dest = join(tmpdir(), `anas-mock-smb-${process.pid}.conf`)
  copyFileSync(fixture, dest)
  return dest
}

/**
 * The dev-mock exports file: a writable temp copy seeded from the fixture, so
 * mock reads show sample exports and mock writes never touch the host. The seed
 * is best-effort — an absent file reads as no exports, exactly as the owner says.
 */
function createMockExports(): string {
  const dest = join(tmpdir(), `anas-mock-exports-${process.pid}`)
  try {
    writeFileSync(dest, mockFixtures.nfsExportsText())
  }
  catch {
    // best-effort seed — a missing file reads as no exports (empty list)
  }
  return dest
}
