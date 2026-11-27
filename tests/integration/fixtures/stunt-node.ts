import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { test } from '@playwright/test'
import { STUNT_HOST } from './target'

const execFileAsync = promisify(execFile)

const SSH_OPTS = [
  '-o',
  'StrictHostKeyChecking=no',
  '-o',
  'UserKnownHostsFile=/dev/null',
  '-o',
  'ConnectTimeout=5',
]
const VM_USER = 'root'
const VM_IP = STUNT_HOST

/**
 * Execute a command on the stunt node via SSH.
 * Returns stdout.
 */
export async function sshExec(command: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'ssh',
    [...SSH_OPTS, `${VM_USER}@${VM_IP}`, command],
    { timeout: 30_000 },
  )
  return stdout.trim()
}

/** One journal entry of the two units a notification's outcome is logged under. */
interface NotifyJournalEntry { unit: string, message: string }

const NOTIFY_SUBMITTED_RE = /submitted notification (\S+) to notification queue/
const NOTIFY_HANDLING_RE = /^handling notification (\S+)/
const NOTIFY_SENT = 'notified via target'
const NOTIFY_FAILED = 'could not notify'

async function notifyJournalSince(cursor: string): Promise<NotifyJournalEntry[]> {
  const out = await sshExec(`journalctl -u anasd -u pve-notify-worker --after-cursor='${cursor}' --no-pager -o json --output-fields=MESSAGE,_SYSTEMD_UNIT`)
  return out.split('\n').filter(Boolean).map((line) => {
    const entry = JSON.parse(line) as { MESSAGE?: unknown, _SYSTEMD_UNIT?: unknown }
    return {
      unit: typeof entry._SYSTEMD_UNIT === 'string' ? entry._SYSTEMD_UNIT : '',
      message: typeof entry.MESSAGE === 'string' ? entry.MESSAGE : '',
    }
  })
}

/**
 * The PVE notifications anasd emitted since `cursor`: how many reached a
 * target and how many failed (a missing template pair fails to render).
 *
 * Ground truth for the two shapes PVE logs the outcome in:
 *  - PVE 9.2 (captured 2026-09-24): `PVE::Notify` delivers inside the perl
 *    child, which runs in anasd's cgroup, so "notified via target `<t>`" or
 *    "could not notify via target ..." is filed under `anasd.service`.
 *  - PVE 9.3 (captured 2026-11-25): the perl child only queues, logging
 *    "submitted notification <id> to notification queue" under `anasd.service`;
 *    `pve-notify-worker.service` then logs "handling notification <id>"
 *    followed by the same outcome lines. Delivery is asynchronous, so this
 *    waits until every notification anasd queued has its outcome.
 *
 * Only anasd's own notifications count: the worker also handles other
 * senders' (the mail forwarder re-queues every mail to root), and those are
 * left out by the id.
 */
export async function notificationsSince(cursor: string): Promise<{ sent: number, renderFailures: number }> {
  const deadline = Date.now() + 30_000
  for (;;) {
    const entries = await notifyJournalSince(cursor)
    const queued = new Set<string>()
    const outcomes = new Map<string, string[]>()
    let sent = 0
    let renderFailures = 0
    let handling = ''
    for (const { unit, message } of entries) {
      if (unit === 'anasd.service') {
        const id = NOTIFY_SUBMITTED_RE.exec(message)?.[1]
        if (id)
          queued.add(id)
        if (message.includes(NOTIFY_SENT))
          sent++
        if (message.includes(NOTIFY_FAILED))
          renderFailures++
        continue
      }
      handling = NOTIFY_HANDLING_RE.exec(message)?.[1] ?? handling
      if (message.includes(NOTIFY_SENT) || message.includes(NOTIFY_FAILED))
        outcomes.set(handling, [...(outcomes.get(handling) ?? []), message])
    }
    const pending = [...queued].filter(id => !outcomes.has(id))
    if (pending.length === 0) {
      for (const id of queued) {
        for (const message of outcomes.get(id) ?? []) {
          if (message.includes(NOTIFY_FAILED))
            renderFailures++
          else
            sent++
        }
      }
      return { sent, renderFailures }
    }
    if (Date.now() > deadline)
      throw new Error(`pve-notify-worker logged no outcome for queued notification(s) ${pending.join(', ')} within 30 s`)
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
}

/**
 * Is this a proof run, where a missing fixture must FAIL rather than skip?
 * `test/stunt-node/run-tests.sh` sets `ANAS_REQUIRE_FIXTURES=1`.
 */
export function fixturesRequired(): boolean {
  return process.env.ANAS_REQUIRE_FIXTURES === '1'
}

/**
 * THE "fixture not present" guard — same arguments as `test.skip(condition,
 * reason)`. Ad hoc it skips; in a proof run (`ANAS_REQUIRE_FIXTURES=1`) it
 * THROWS, so a fixture that fell over can never turn a red proof into a quiet
 * skip. Use it for every guard whose cause a fixture script (or `add-disk.sh`)
 * provides; a node property no script provides (e.g. a ZFS root) stays a
 * plain `test.skip`.
 */
export function skipIfFixtureMissing(missing: boolean, reason: string): void {
  if (!missing)
    return
  if (fixturesRequired())
    throw new Error(`fixture required (ANAS_REQUIRE_FIXTURES=1): ${reason}`)
  test.skip(true, reason)
}

/**
 * Check if a ZFS pool exists.
 */
export async function poolExists(pool: string): Promise<boolean> {
  return existsOnNode(`zpool list ${pool}`)
}

/**
 * Run a probe on the node and read its verdict from stdout, so an ssh failure
 * (timeout, refused connection mid-reboot) THROWS instead of reading as
 * "absent" — a fixture guard that skipped on a dead ssh hid a real failure.
 */
async function existsOnNode(probe: string): Promise<boolean> {
  const out = await sshExec(`if ${probe} >/dev/null 2>&1; then echo yes; else echo no; fi`)
  if (out !== 'yes' && out !== 'no')
    throw new Error(`stunt-node probe answered '${out}' for: ${probe}`)
  return out === 'yes'
}

/**
 * Is the LIO iSCSI target stack installed on the node (`targetcli` on PATH,
 * the tool every ANAS iSCSI mutation drives)? Without it the daemon refuses
 * every target create 409 `lio-not-installed`. No fixture script installs it
 * (the ext4 stunt node is provisioned without it): `apt install targetcli-fb
 * python3-rtslib-fb` on the node is the operator's step.
 */
export async function lioInstalled(): Promise<boolean> {
  return existsOnNode('command -v targetcli')
}

/**
 * Check if a ZFS dataset exists.
 */
export async function datasetExists(dataset: string): Promise<boolean> {
  return existsOnNode(`zfs list ${dataset}`)
}

/**
 * Best-effort recursive teardown of a throwaway dataset, leaving the box clean
 * for reruns. Never throws — the dataset may already be gone. `-r` removes any
 * children a test staged under it.
 */
export async function destroyDataset(dataset: string): Promise<void> {
  await sshExec(`zfs destroy -r ${dataset}`).catch(() => {})
}

/**
 * Release EVERY hold on every snapshot of a dataset (fail-open). Replication
 * pins its incremental base with a `zfs hold` (tag anas-repl) on BOTH sides —
 * by design that blocks `zfs destroy`, including test cleanup. Specs that
 * replicate must release holds before destroying their throwaway snapshots.
 */
export async function releaseHolds(dataset: string): Promise<void> {
  const script = [
    `for s in $(zfs list -H -t snapshot -o name ${dataset} 2>/dev/null); do`,
    `  zfs holds -H "$s" 2>/dev/null | while read -r snap tag rest; do`,
    `    zfs release "$tag" "$snap" 2>/dev/null || true`,
    `  done`,
    `done`,
  ].join('\n')
  await sshExec(script).catch(() => {})
}

/**
 * Read a single ZFS property value from the real system (source of truth).
 * Uses `-H -o value` for a bare, scriptable scalar (Principle 13).
 */
export async function getDatasetProp(dataset: string, prop: string): Promise<string> {
  return (await sshExec(`zfs get -H -o value ${prop} ${dataset}`)).trim()
}

/**
 * Return a dataset's mountpoint on the real system (e.g. `/testpool/itest`).
 */
export async function getDatasetMountpoint(dataset: string): Promise<string> {
  return getDatasetProp(dataset, 'mountpoint')
}

/**
 * Return `stat -c '%U %G %a' <path>` for a filesystem path — the owner name,
 * group name, and octal mode. Used to verify POSIX permission mutations (4.7).
 */
export async function statOwnership(path: string): Promise<string> {
  return (await sshExec(`stat -c '%U %G %a' ${path}`)).trim()
}

/**
 * Return just the octal mode of a path (`stat -c '%a'`), e.g. `755` or `2755`.
 * The layered permissions editor (4.7.2) maps base levels to mode bits, so this
 * is the source-of-truth check for a base-only change.
 */
export async function getMode(path: string): Promise<string> {
  return (await sshExec(`stat -c '%a' ${path}`)).trim()
}

/**
 * Raw `getfacl -pcE` for a path — the POSIX ACL as the daemon reads it (no
 * header, no #effective comments). Best-effort; returns '' when unreadable so
 * callers can grep it without try/catch.
 */
export async function getfaclText(path: string): Promise<string> {
  try {
    return await sshExec(`getfacl -pcE ${path} 2>/dev/null`)
  }
  catch {
    return ''
  }
}

/**
 * Whether the access ACL of `path` carries a NAMED user entry for `user`
 * (`user:<name>:<perms>`). Skips the base `user::` owner line (empty qualifier)
 * and the inherited `default:user:<name>:` lines — only the live access-ACL
 * named grant counts. Source of truth behind the named-principal grid.
 */
export async function aclHasNamedUser(path: string, user: string): Promise<boolean> {
  const text = await getfaclText(path)
  return text.split('\n').some(l => l.trim().startsWith(`user:${user}:`))
}

/**
 * Reset a throwaway dataset's mountpoint to a pristine baseline for a rerun /
 * teardown: strip every ACL entry (`-b`) and the default ACL (`-k`) WHILE the
 * dataset is still posixacl, restore the default 755 mode, then revert acltype
 * to its inherited value (off). Order matters — setfacl needs posixacl in force,
 * so the `zfs inherit` comes last. Never throws.
 */
export async function resetDatasetAccess(dataset: string, path: string): Promise<void> {
  await sshExec(
    `setfacl -b -k ${path} 2>/dev/null; chmod 755 ${path} 2>/dev/null; `
    + `zfs inherit acltype ${dataset} 2>/dev/null; true`,
  ).catch(() => {})
}

/**
 * Create a throwaway share user on the real system (`useradd -M`, no home, a
 * nologin shell — it exists only to be an ACL principal). Not best-effort: the
 * caller pre-cleans with removeShareUser so this lands a fresh account whose
 * uid falls in the regular-user band and thus surfaces in /identity/users.
 */
export async function createShareUser(name: string): Promise<void> {
  await sshExec(`useradd -M -s /usr/sbin/nologin ${name}`)
}

/**
 * Create a ZFS snapshot directly on the real system (source of truth staging for
 * the snapshot specs — never for the create story itself, which goes through the
 * API). `dataset` is fully-qualified (e.g. 'testpool/share1'), `snap` the bare
 * snapshot name (e.g. 's1'). `-r` recurses into children when requested.
 */
export async function createSnapshot(dataset: string, snap: string, recursive = false): Promise<void> {
  await sshExec(`zfs snapshot ${recursive ? '-r ' : ''}${dataset}@${snap}`)
}

/**
 * Best-effort teardown of a single snapshot, leaving the box clean for reruns.
 * Never throws — the snapshot may already be gone. `-r` also removes the same
 * snapshot on any child datasets (mirrors a recursive create).
 */
export async function destroySnapshot(dataset: string, snap: string): Promise<void> {
  await sshExec(`zfs destroy -r ${dataset}@${snap}`).catch(() => {})
}

/**
 * List the bare snapshot names for a dataset on the real system, e.g. ['s1',
 * 's2']. Uses `-H -o name -t snapshot -d 1` for a bare, scriptable list scoped to
 * the dataset itself (not children). Returns [] when the dataset has none.
 */
export async function listSnapshots(dataset: string): Promise<string[]> {
  try {
    const out = await sshExec(`zfs list -H -o name -t snapshot -d 1 ${dataset}`)
    return out
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean)
      .map(fq => fq.split('@')[1])
      .filter(Boolean)
  }
  catch {
    return []
  }
}

/**
 * Check if a specific snapshot (`dataset@snap`) exists on the real system.
 */
export async function snapshotExists(dataset: string, snap: string): Promise<boolean> {
  try {
    await sshExec(`zfs list -t snapshot ${dataset}@${snap}`)
    return true
  }
  catch {
    return false
  }
}

/**
 * Check if an SMB share exists in smb.conf.
 */
export async function smbShareExists(share: string): Promise<boolean> {
  try {
    const output = await sshExec(`grep -c '\\[${share}\\]' /etc/samba/smb.conf`)
    return Number.parseInt(output, 10) > 0
  }
  catch {
    return false
  }
}

/**
 * Check if an NFS export exists.
 */
export async function nfsExportExists(exportPath: string): Promise<boolean> {
  try {
    const output = await sshExec(`grep -c '${exportPath}' /etc/exports`)
    return Number.parseInt(output, 10) > 0
  }
  catch {
    return false
  }
}

/**
 * Best-effort teardown of a throwaway SMB share, leaving smb.conf clean for
 * reruns. Surgically deletes the `[name]` stanza (and its indented body up to the
 * next section or EOF) directly on the real system, then reloads smbd. Never
 * throws — a GREEN create→remove test removes the stanza through the UI, so this
 * is a no-op safety net; it only bites when a test aborts mid-flight.
 */
export async function removeSmbShare(name: string): Promise<void> {
  const py = `import re; p='/etc/samba/smb.conf'; s=open(p).read(); s2=re.sub(r'(?ms)^\\[${name}\\].*?(?=^\\[|\\Z)','',s); open(p,'w').write(s2)`
  await sshExec(`python3 -c "${py}" && systemctl reload smbd 2>/dev/null || true`).catch(() => {})
}

/**
 * Best-effort teardown of a throwaway NFS export, leaving /etc/exports clean for
 * reruns. Deletes any line beginning with the export path, then re-syncs the
 * kernel export table (`exportfs -ra`). Never throws — a `#` sed delimiter keeps
 * the slash-heavy path readable.
 */
export async function removeNfsExport(exportPath: string): Promise<void> {
  await sshExec(`sed -i '\\#^${exportPath}[[:space:]]#d' /etc/exports && exportfs -ra 2>/dev/null || true`).catch(() => {})
}

/**
 * Create a directory on the real system (an NFS export path must exist before
 * `exportfs` will accept it). `-p` is idempotent. Best-effort; never throws.
 */
export async function makeDir(path: string): Promise<void> {
  await sshExec(`mkdir -p ${path}`).catch(() => {})
}

/**
 * Best-effort removal of a directory staged by makeDir. `rmdir` only removes it
 * when empty, so a mistakenly-populated path is left intact. Never throws.
 */
export async function removeDir(path: string): Promise<void> {
  await sshExec(`rmdir ${path}`).catch(() => {})
}

/**
 * Get the output of a command for verification.
 */
export async function getZpoolStatus(pool: string): Promise<string> {
  return sshExec(`zpool status ${pool}`)
}

// ---- Share identities (Epic 8) ------------------------------------------
//
// Source-of-truth probes + best-effort teardown for the Share Users specs.
// Users/groups are resolved via getent (source-agnostic, exactly like the
// daemon) — never by parsing /etc/passwd. Teardown mirrors the daemon's own
// commands in reverse (userdel + smbpasswd -x / groupdel) so a crashed UI run
// leaves no itest_* leftovers.

/**
 * Check whether a user is resolvable on the real system (getent passwd).
 */
export async function shareUserExists(name: string): Promise<boolean> {
  try {
    await sshExec(`getent passwd ${name}`)
    return true
  }
  catch {
    return false
  }
}

/**
 * Check whether a group is resolvable on the real system (getent group).
 */
export async function shareGroupExists(name: string): Promise<boolean> {
  try {
    await sshExec(`getent group ${name}`)
    return true
  }
  catch {
    return false
  }
}

/**
 * Check whether a user has a Samba passdb entry (pdbedit -L) — the source of
 * truth behind the grid's SMB ✓ column.
 */
export async function smbUserExists(name: string): Promise<boolean> {
  try {
    const out = await sshExec(`pdbedit -L 2>/dev/null | cut -d: -f1`)
    return out.split('\n').map(s => s.trim()).includes(name)
  }
  catch {
    return false
  }
}

/**
 * Best-effort teardown of a throwaway share user, leaving the box clean for
 * reruns. Drops the Samba passdb entry first (smbpasswd -x), then removes the
 * account (userdel). Never throws — a GREEN test removes the user through the
 * UI, so this is a no-op safety net that only bites on an aborted run.
 */
export async function removeShareUser(name: string): Promise<void> {
  await sshExec(`smbpasswd -x ${name} 2>/dev/null || true`).catch(() => {})
  await sshExec(`userdel ${name} 2>/dev/null || true`).catch(() => {})
}

/**
 * Best-effort teardown of a throwaway group (groupdel). Never throws.
 */
export async function removeShareGroup(name: string): Promise<void> {
  await sshExec(`groupdel ${name} 2>/dev/null || true`).catch(() => {})
}

/**
 * Whether a user is disabled on the real system. Mirrors the daemon's `locked`
 * derivation exactly: it reads the shadow account-expiry field (getent shadow,
 * 8th colon-field) and treats a past/day-1 value as expired. `disableUser`
 * sets `--expiredate 1`; `enableUser` clears it. Returns false when the field
 * is empty/-1 (never expires) or unreadable.
 */
export async function userDisabled(name: string): Promise<boolean> {
  try {
    const field = (await sshExec(`getent shadow ${name} | cut -d: -f8`)).trim()
    if (field === '' || field === '-1')
      return false
    const days = Number(field)
    if (!Number.isFinite(days) || days < 0)
      return false
    return days <= Math.floor(Date.now() / 86_400_000)
  }
  catch {
    return false
  }
}

/**
 * List the supplementary/primary groups a user belongs to on the real system
 * (`id -nG`), e.g. ['itest_usr', 'itest_grp']. Returns [] when unresolvable.
 */
export async function userGroups(name: string): Promise<string[]> {
  try {
    const out = await sshExec(`id -nG ${name}`)
    return out.split(/\s+/).map(s => s.trim()).filter(Boolean)
  }
  catch {
    return []
  }
}

/**
 * List by-id identifiers of spare (unused) test disks on the stunt node.
 *
 * Only the QEMU 'ANAS_HOT<n>' whole disks are considered — never the boot disk —
 * so an empty result is a safe "no spares" rather than a risk of grabbing rpool.
 * A disk is spare when its real device is NOT claimed by any imported pool, so a
 * disk freed by `destroyPool`/`zpool export` shows up again on the next call
 * (even with stale ZFS labels — `createTestPool` forces past those).
 *
 * Returns e.g. ['scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT3']. The spare-requiring specs
 * `test.skip` cleanly when this is empty — attach more disks with
 * test/stunt-node/add-disk.sh to enable them.
 */
export async function listSpareDisks(): Promise<string[]> {
  let ids: string[]
  try {
    const out = await sshExec('ls /dev/disk/by-id/ 2>/dev/null')
    ids = out
      .split('\n')
      .map(s => s.trim())
      .filter(id =>
        /^scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT\d+$/.test(id)
        || /^nvme-ANAS_HOT\d+$/.test(id),
      )
  }
  catch {
    return []
  }

  // Base device paths (partition suffix stripped) currently claimed by a pool.
  const inUse = new Set<string>()
  try {
    // -L resolves vdev names to real devices, -P prints their full paths.
    const status = await sshExec('zpool status -LP 2>/dev/null || true')
    for (const m of status.matchAll(/\/dev\/\S+/g))
      inUse.add(m[0].replace(/\d+$/, ''))
  }
  catch {
    // No pools / zpool unavailable — treat everything as free.
  }

  const spares: string[] = []
  for (const id of ids) {
    try {
      const dev = (await sshExec(`readlink -f /dev/disk/by-id/${id}`)).trim()
      if (dev && !inUse.has(dev))
        spares.push(id)
    }
    catch {
      // Skip disks we can't resolve.
    }
  }
  return spares
}

/**
 * Create a throwaway ZFS pool from the given by-id disks (a no-redundancy stripe).
 * `-f` forces past stale labels left by a previously destroyed/exported pool.
 * Used only to stage disposable pools for the Act specs — never for the create
 * story itself (that goes through the API).
 */
export async function createTestPool(name: string, diskIds: string[]): Promise<void> {
  const devs = diskIds.map(id => `/dev/disk/by-id/${id}`).join(' ')
  await sshExec(`zpool create -f ${name} ${devs}`)
}

/**
 * Best-effort teardown of a throwaway pool, leaving the box clean for reruns.
 * Handles both states an Act test can leave it in: still imported (destroy) or
 * exported by an export test (import, then destroy). Never throws.
 */
export async function destroyPool(name: string): Promise<void> {
  // Destroy a test pool AND wipe its freed disks back to blank so the suite is
  // idempotent. `zpool destroy` leaves ZFS labels, so freed disks would show as
  // 'other' (not 'available') and each create/destroy cycle would permanently
  // consume free disks. ZFS partitions each disk, so we must wipe the WHOLE
  // disk (resolved via lsblk PKNAME), not the partition the pool reported.
  const script = [
    `pool=${name}`,
    // Import first if the pool is only exported (a test may leave it that way) —
    // otherwise `zpool status` reports no members and the wipe below is skipped,
    // stranding the disks as 'other'.
    `zpool list "$pool" >/dev/null 2>&1 || zpool import -f "$pool" 2>/dev/null || true`,
    // Now capture member device paths (may be partitions), then destroy.
    `devs=$(zpool status -PL "$pool" 2>/dev/null | grep -oE '/dev/[^ ]+' || true)`,
    // A pool is briefly "busy" right after it was created or read (seen on the
    // node 2026-11-27: `zpool destroy -f` answered "pool is busy" and worked a
    // few seconds later), so the destroy is tried again before it is given up.
    `for i in 1 2 3 4 5 6 7 8 9 10; do zpool list "$pool" >/dev/null 2>&1 || break; zpool destroy -f "$pool" 2>/dev/null && break; sleep 2; done`,
    // A pool ANAS created or imported got its zfs-import@<pool>.service
    // enabled (issue #22); a raw destroy leaves that unit behind and it fails
    // at the next boot ("no such pool available"; cr3 node pass 2 found
    // zfs-import@anasactimport.service failed after pools-act-api's import test).
    `systemctl disable "zfs-import@$(systemd-escape "$pool").service" >/dev/null 2>&1 || true`,
    // Wipe each member's WHOLE disk (parent of the partition, else itself).
    `for d in $devs; do`,
    `  p=$(lsblk -no pkname "$d" 2>/dev/null | head -1)`,
    `  if [ -n "$p" ]; then tgt="/dev/$p"; else tgt="$d"; fi`,
    `  wipefs -a "$tgt" 2>/dev/null || true`,
    `done`,
  ].join('\n')
  try {
    await sshExec(script)
  }
  catch {
    // best-effort — a leftover label just means fewer available disks next run
  }
  // A pool that is still there is a leak into every spec that follows (its row
  // moved the dataset tree under pvepool-ui's click, 2026-11-26): say so here.
  if (await poolExists(name))
    throw new Error(`destroyPool: pool '${name}' is still imported on the stunt node after ten destroy attempts`)
}

/**
 * The pool holding this node's boot/root filesystem and HOW the fixture found
 * it, or null when neither probe names a ZFS pool (e.g. an ext4/LVM install
 * with no pool carrying bootfs).
 *
 *   via 'mount'  — `/` is a ZFS dataset (findmnt); the daemon's isRootPool
 *                  (safety/root-pool.ts, /proc/mounts) refuses it as
 *                  PROTECTED_RESOURCE.
 *   via 'bootfs' — `/` is not on ZFS but a pool carries bootfs (on the stunt
 *                  node: pvepool-fixture.sh's sysfix); isRootPool does not
 *                  know it unless it is named rpool/bpool, and the
 *                  system-pool guard (pvepool.1) refuses it as CONFLICT
 *                  reason 'system-pool'.
 *
 * Fails loud (ruling (c)): an ssh failure throws instead of reading as "no
 * ZFS root" and turning the destroy test into a skip.
 */
export async function getRootPool(): Promise<{ pool: string, via: 'mount' | 'bootfs' } | null> {
  const src = (await sshExec('findmnt -n -o SOURCE,FSTYPE / 2>/dev/null || true')).trim()
  const [source, fstype] = src.split(/\s+/)
  // ZFS root looks like 'rpool/ROOT/pve-1 zfs'; a block device starts with /dev/.
  if (fstype === 'zfs' && source)
    return { pool: source.split('/')[0], via: 'mount' }
  const bootfs = (await sshExec(
    'zpool get -H -o value bootfs 2>/dev/null | grep -v \'^-$\' | head -n1 || true',
  )).trim()
  if (bootfs && bootfs.includes('/'))
    return { pool: bootfs.split('/')[0], via: 'bootfs' }
  return null
}
