import type { CommandExecutor } from './executor/types.js'
import type { JobQueue } from './jobs/queue.js'
import type { DiskIdentityCache } from './services/disk-identity-cache.js'
import type { IscsiPaths } from './services/iscsi.js'
import { chmodSync, existsSync, statSync, unlinkSync } from 'node:fs'
import { CommandBudgetExecutor } from './executor/command-budgets.js'
import { CommandTimeoutError, runInLane } from './executor/deadline.js'
import { createServer } from './server.js'
import { ahrBootScan } from './services/ahr-boot-scan.js'
import { BACKUP_UNIT_KIND } from './services/backup-units.js'
import { CLOUD_UNIT_KIND } from './services/cloud-units.js'
import { iscsiStubBootScan } from './services/iscsi-quarantine.js'
import { mdadmFile } from './services/mdadm-conf-file.js'
import { sweepStaleMountProbes } from './services/mounts.js'
import { PROBE_TMP_BASE, sweepStaleProbeDirs } from './services/rclone-probe.js'
import { syncDriftCheckUnits } from './services/replication-check-units.js'
import { REPLICATION_UNIT_PREFIX, replicationTasks } from './services/replication-units.js'
import { reconcileSelfhealState, reconcileWasQuiet } from './services/selfheal-reconcile.js'
import { DEFAULT_SYSTEMD_DIR, SNAPSHOT_UNIT_PREFIX, snapshotSchedules } from './services/snapshot-schedule-units.js'
import { sweepOrphanTaskStamps } from './services/task-units.js'

// Default to the same socket the gateway expects (/run/anas/anasd.sock). A
// no-env manual launch must NOT land the trust-boundary socket in world-writable
// /tmp. Production sets ANASD_SOCKET via systemd; `npm run dev` sets it too.
const SOCKET_PATH = process.env.ANASD_SOCKET ?? '/run/anas/anasd.sock'
const MOCK = process.argv.includes('--mock')

async function main() {
  // Clean up stale socket from a previous crash
  if (existsSync(SOCKET_PATH)) {
    unlinkSync(SOCKET_PATH)
  }

  const server = createServer({ mock: MOCK })

  // Clean shutdown on SIGTERM (systemd) and SIGINT (ctrl-c)
  const shutdown = async () => {
    server.log.info('Shutting down...')
    await server.close()
    // Socket file is cleaned up by Fastify on close
    process.exit(0)
  }

  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  // cr.34: a command past its deadline REJECTS (CommandTimeoutError) where it
  // used to hang. A fire-and-forget caller that never expected a rejection
  // (`void clearCancelledRunFailedState(…)` in the cloud and backup cancel
  // routes) must not turn a hung `systemctl` into a dead daemon: log it and
  // carry on. Any other unhandled rejection keeps Node's default — it is
  // rethrown and ends the process.
  process.on('unhandledRejection', (reason) => {
    if (reason instanceof CommandTimeoutError) {
      server.log.warn(`unhandled command timeout: ${reason.message}`)
      return
    }
    throw reason
  })

  try {
    // cr3.mounts: leftover mount-probe directories of a killed earlier run are
    // swept BEFORE the socket opens, so no request's probe can exist yet (the
    // sweep unmounts a leftover probe mount and removes its scratch
    // credentials). It never throws.
    if (!MOCK) {
      const probeSweep = await sweepStaleMountProbes(new CommandBudgetExecutor((server as unknown as { executor: CommandExecutor }).executor))
      for (const name of probeSweep.removed)
        server.log.warn(`mount probe sweep: removed leftover probe dir ${name}`)
      for (const f of probeSweep.failures)
        server.log.warn(`mount probe sweep: ${f}`)
    }
    await server.listen({ path: SOCKET_PATH })
    // The socket IS the trust boundary (Principle 9): anasd trusts the X-Anas-*
    // identity headers precisely because only local root can reach the socket.
    // Don't leave that resting on the default umask — lock it to root-only
    // (0600) explicitly. Guard to the unix-socket case (a future TCP mode has no
    // filesystem path to chmod) and never let a chmod hiccup take the daemon down.
    try {
      if (existsSync(SOCKET_PATH) && statSync(SOCKET_PATH).isSocket())
        chmodSync(SOCKET_PATH, 0o600)
    }
    catch (err) {
      server.log.warn(`could not chmod anasd socket to 0600: ${(err as Error).message}`)
    }
    server.log.info(`anasd listening on ${SOCKET_PATH}${MOCK ? ' (mock mode)' : ''}`)

    // AHR boot scan (AHR-DESIGN §5.1/§5.3/§8, GT-8): recover inactive-assembled
    // arrays via the verified ladder; RE-ATTACH to an orphaned 'running'
    // expansion when the array is healthy (a reshape interrupted only by a
    // daemon restart/upgrade — the kernel reshape never stopped, issue #1), else
    // flip it to 'halted' (operator must Resume — degraded/GT-8 cases); and
    // re-attach observation of kernel-owned reshapes. Non-blocking; failures are
    // logged, never fatal. Skipped in mock mode — there is no real md state.
    // cr.34: the boot work runs in the background lane (300 s per command by
    // default). No store would mean background too; saying it is the point.
    if (!MOCK) {
      runInLane({ lane: 'background' }, () => {
        const decorated = server as unknown as { executor: CommandExecutor, jobQueue: JobQueue, diskIdentityCache: DiskIdentityCache, ahrIntentDir: string, fstabPath: string, iscsiPaths: IscsiPaths }
        // cr.35: the boot work gets the same per-command budgets as the routes.
        const bootExecutor = new CommandBudgetExecutor(decorated.executor)
        void ahrBootScan(bootExecutor, {
          intentDir: decorated.ahrIntentDir,
          jobQueue: decorated.jobQueue,
          diskCache: decorated.diskIdentityCache,
          fstabPath: decorated.fstabPath,
          mdadmConfPath: mdadmFile.configuredPath(),
        }).then((report) => {
          if (report.recovered.length || report.cacheRecovered.length || report.haltedIntents.length || report.reattached.length || report.observedReshapes.length)
            server.log.info(`ahr boot scan: recovered=[${report.recovered.join(',')}] cacheRecovered=[${report.cacheRecovered.join(',')}] reattached=[${report.reattached.join(',')}] haltedIntents=[${report.haltedIntents.join(',')}] observedReshapes=[${report.observedReshapes.join(',')}]`)
        }).catch((err) => {
          server.log.warn(`ahr boot scan failed: ${err instanceof Error ? err.message : String(err)}`)
        }).then(() => reconcileSelfhealState(bootExecutor, {
        // The socket is already listening (it has to be — the boot scan above
        // takes minutes on a real node), so a Repair or a Rewrite parity can
        // be in flight by the time this runs. Its md knobs and its transient
        // snapshot are in USE; reconciling over them sweeps the pin and widens
        // the window under a live run (sixth pass, N9).
          activeJob: pool => decorated.jobQueue.findActive(
            ['ahr.repair', 'ahr.parity-rewrite', 'ahr.mirror-reconcile', 'ahr.scrub'],
            pool,
          ) ?? null,
          // The mdcheck-ownership note (the preset ruling, F7) reads the node's
          // unit directory — the same one the scrub toggle writes.
          systemdDir: DEFAULT_SYSTEMD_DIR,
          // The live pool read asks the same mdadm.conf the boot scan above did.
          mdadmConfPath: mdadmFile.configuredPath(),
        })).then((report) => {
          if (reconcileWasQuiet(report))
            return
          for (const line of report.notes)
            server.log.warn(`selfheal reconcile: ${line}`)
          for (const line of report.restored)
            server.log.warn(`selfheal reconcile: ${line}`)
          for (const line of report.snapshots)
            server.log.warn(`selfheal reconcile: swept transient snapshot ${line}`)
          for (const line of report.skipped)
            server.log.info(`selfheal reconcile: ${line}`)
          for (const line of report.errors)
            server.log.warn(`selfheal reconcile: ${line}`)
        }).catch((err) => {
          server.log.warn(`selfheal reconcile failed: ${err instanceof Error ? err.message : String(err)}`)
        })

        // iSCSI stub quarantine (story `iscsi.8`, live-proof F2): `targetctl
        // restore` CREATES a missing fileio backing file at its recorded size
        // whenever the mountpoint directory exists, so a filesystem that failed to
        // mount — or is still mounting — leaves a LUN activated, the right size,
        // the right serial, and full of zeros. It runs long before anasd and
        // reports success. The first useful thing anasd can do about iSCSI is take
        // that empty disk off the network; the saved record is left alone so
        // Repair puts the LUN back once the filesystem is there. Non-blocking,
        // fail-open, and skipped in mock mode (no real LIO tree).
        void iscsiStubBootScan(bootExecutor, {
          ...decorated.iscsiPaths,
          log: (line: string) => server.log.warn(line),
        }).then((outcomes) => {
          if (outcomes.length > 0)
            server.log.warn(`iscsi stub quarantine: ${outcomes.length} placeholder LUN(s) taken offline — repair them from the iSCSI screen once the filesystem is mounted`)
        }).catch((err) => {
        // cr.34: a hung targetcli now REJECTS at its deadline instead of
        // hanging; that is a logged failure, never a dead daemon.
          server.log.warn(`iscsi stub quarantine failed: ${err instanceof Error ? err.message : String(err)}`)
        })

        // Stale probe configs (story rclone.1): a daemon killed mid-probe leaves
        // /run/anas/anas-rclone-probe-*/ holding a full copy of the rclone store
        // (its 0700/0600 modes are right, but the copy should never outlive the
        // probe). One sweep at start — exact prefix, any age; this process has
        // no probe of its own in flight yet. Non-blocking, fail-open.
        void sweepStaleProbeDirs().then((swept) => {
          if (swept.length > 0)
            server.log.warn(`rclone probe sweep: removed ${swept.length} stale probe config dir(s) from ${PROBE_TMP_BASE} (${swept.join(', ')})`)
        }).catch((err) => {
          server.log.warn(`rclone probe sweep failed: ${err instanceof Error ? err.message : String(err)}`)
        })

        // Orphan timer stamps (SCHEDULES-GT-17/18, operator ruling 2026-09-25):
        // a removed task/schedule used to leave systemd's Persistent stamp
        // behind, and re-creating one under that name fired at once — the stamp
        // read as a missed run. Every store's removal deletes its stamp now
        // (backup/cloud since 63532c8, replication/snapshot since this fix);
        // this sweep clears the orphans already on a node (GT-18 counted 30-odd)
        // for ALL our unit-store prefixes. Exact prefixes from the stores' own
        // constants, never literals; a stamp whose task still exists is the
        // missed-run heal and stays, and a stamp written during this boot is
        // skipped (possibly a create in flight). Non-blocking, fail-open.
        // Unparseable schedule units (cr.51r / review possible 1): an
        // `anas-snap-*.service` whose X-ANAS-Schedule marker is missing,
        // malformed, or names an id the file contradicts is invisible to the
        // Schedules view while its timer keeps firing as root — a unit written
        // by a vulnerable build or a hand edit. The dashboard cards each one;
        // this names them in the journal at start too, where an operator sees
        // them without opening the UI. One store read, non-blocking, fail-open.
        void snapshotSchedules(DEFAULT_SYSTEMD_DIR).readScheduleList().then(({ unparseable }) => {
          for (const u of unparseable)
            server.log.warn(`schedule unit ${u.file} could not be read (${u.reason}); its timer may still fire — delete it from the Schedules view or by hand`)
        }).catch((err) => {
          server.log.warn(`schedule unit scan failed: ${err instanceof Error ? err.message : String(err)}`)
        })

        // repl.drift, ruling 3: a node that had replication tasks before the
        // daily target check existed gets its timer here (and a node whose
        // last task went while the daemon was down loses it). Non-blocking,
        // fail-open. Daemon start has no server route above it, so the sync
        // builds its own store on the unit directory — the store carries the
        // directory the pair is written in (own.13 4).
        void syncDriftCheckUnits(bootExecutor, replicationTasks(DEFAULT_SYSTEMD_DIR)).then((r) => {
          if (r !== 'unchanged')
            server.log.info(`replication daily check units: ${r}`)
        }).catch((err) => {
          server.log.warn(`replication daily check units could not be synced: ${err instanceof Error ? err.message : String(err)}`)
        })

        void sweepOrphanTaskStamps([
          BACKUP_UNIT_KIND,
          CLOUD_UNIT_KIND,
          { prefix: REPLICATION_UNIT_PREFIX },
          { prefix: SNAPSHOT_UNIT_PREFIX },
        ]).then((swept) => {
          for (const file of swept)
            server.log.info(`task stamp sweep: removed orphan stamp ${file} — its task no longer exists`)
        }).catch((err) => {
          server.log.warn(`task stamp sweep failed: ${err instanceof Error ? err.message : String(err)}`)
        })

      // No periodic-scrub adoption here (review F1/F4, design reversal
      // 2026-09-13): mdcheck's timers are enabled by default on a stock node, so
      // their presence is not an opt-in. A node that has never enabled the ANAS
      // scrub keeps its OS parity check exactly as it is; the legacy state is
      // only REPORTED by GET /v1/scrub (mechanism 'mdcheck-timer' + note).
      })
    }
  }
  catch (err) {
    server.log.error(err)
    process.exit(1)
  }
}

main()
