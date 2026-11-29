# Whole-codebase review, 2026-11-28

**Status.** Read-only review at main `5bb12d50a`, ordered by the operator. Nothing here is fixed by this
document; it is the evidence for the stories cut from it. Thirteen reviewers, one per area plus one that
looked only across areas. The brief put gaps first: cases no story named, doors off the rule their
siblings follow, failures the operator is never told about. Each finding names the lane that filed it; the lane reports are kept with the project's working records.

**Evidence levels.** **[P]** the reviewer constructed a probe against the test doubles and it reproduced.
**[C]** the coordinator re-read the cited code after the finding was raised and it says what the finding
says. **[R]** reported with file:line by the lane, not independently re-read. **(node)** the scenario's
last step depends on how a real tool behaves and has not been captured on a node. A probe proves the
code path, never the tool.

**Trust boundary (operator, 2026-11-28, restating EPICS §2 of 2026-10-16).** `Sys.Modify` is inside the
root trust boundary: "anything holding Sys.Modify must be treated as part of the root trust boundary."
Stock PVE's `Sys.Modify` is already a root escape, host backup and host restore need any-path reach, and
`Sys.Audit` listing archive file names is accepted. The review brief wrongly named the privilege check as
the adversary boundary, so one finding filed as critical (a file restore into a system tree) is withdrawn
and section 2.1 is judged as accident protection only. A root-equivalent web privilege makes the browser
part of the boundary: the panel encoding sweep stays a standing gate.

**Counts.** 1 critical (2 as filed, one withdrawn), about 35 distinct high after merging what several lanes found independently,
about 45 medium, the rest low or noticed. Several findings were reached by two or more lanes from
different sides; the lanes are named on each and those are the strongest signal in the document.

**What held.** The privilege boundary between Sys.Audit and Sys.Modify; the proxy hook as an attack
surface; HTML encoding in the panels (swept mechanically, nothing found); secrets in the mounts area
(seven hand-written spellings probed, none leaked); the self-heal write path; ZFS snapshot retention
against holds, transients and clones; the guard framework (107 changing routes, the off rows are about
confirm parity, not missing gates).

---

## 1. Critical

**C1. Re-add erases a slice's md superblock on any failed `--re-add`. [P][C] (node)** (ahr-change 1)
`services/ahr-expand-exec.ts:1787-1793`: a non-zero exit goes to `--zero-superblock` then `--add`, with
no check that the band can rebuild the slice. A controller reset that drops two of three RAID5 members:
Re-add destroys the metadata `mdadm --assemble --force` needs. What real mdadm answers to a re-add on a
failed array is not captured.

---

## 2. High, by theme

### 2.1 Accident protection at doors a Sys.Modify holder may open (not privilege findings)
- **A cloud destination is never checked** [C] (repl-cloud 2): the rclone `local`, `alias`, `union`
  backends are not filtered; a `sync` into `local:/` deletes as root with no confirm, no PVE-territory
  rule. Also: `copy` to an unmounted USB path fills the root filesystem; two tasks with overlapping
  destination paths delete each other's data.
- Accepted earlier and still true: any www-data process on the node can read the proxy key (CORE-L8).

### 2.2 Storage that is not there, served and reported as fine (five lanes)
- **A share on an unmounted dataset, pool or remote mount serves the empty directory underneath**
  [C] (shares 5, zfs 3, mounts b, ahr-life b, iscsi 6): `share-path.ts:70` runs `stat -f -c %t`, which
  prints the filesystem type, and reads only the exit code. Clients write into the root filesystem;
  the files vanish when the storage mounts. `source-guard.ts` already owns "configured but not
  mounted"; only backup and cloud ask it.
- **An AHR pool with no mounted filesystem reads `healthy`** [P] (ahr-life 2), with no card and no
  notification.
- **There is no verb to mount or bring an AHR pool online**, and at least eight sentences tell the
  operator to "mount it from the Hybrid RAID view" [R] (ahr-life 3). The boot ladder activates the
  volume group and does not mount (ahr-life 4), while the cache rung in the same file does both.
- **A pool whose arrays are all absent vanishes without a word** [P] (ahr-life 5): the mdadm.conf pins
  are never used to say "a pinned pool is not present".

### 2.3 Hybrid RAID failure states and the md verbs
- **A band past its redundancy reads "degraded, replace the failed disk before a second failure"**
  [P][C] (ahr-life 1, ahr-change b): `arrayState` (`ahr-topology.ts:528`) never returns `failed`; a
  RAID5 at `[3/1]` is a warning-level card. (node: no capture of a band failed beyond redundancy.)
- **A replace whose incoming disk fails never ends** [P][C] (ahr-change 2):
  `waitForReplaceDone` never reads the new slice's state, has no timeout and no cancel; Resume and
  Abandon both refuse the running intent. Related: with the outgoing disk dead, the job reports
  "expansion complete" on a still-degraded band.
- **A grow that md refuses leaves the hot spare detached** and the new slice as an unrequested spare
  [P] (ahr-change 3); the spare is never re-attached.
- **The no-bypass degraded refusal is skipped on Resume and on the boot re-attach** [C], and the gate
  itself passes pools that are rebuilding, building or scrubbing [P][C] (ahr-change 4,
  `ahr-guard.ts:103`, `ahr-expand-resume.ts:340`).
- **An expansion that halts at pv-create or vg-extend can never be resumed** [P] (ahr-change 5); at
  small scale it "completes" and strands the band.
- **Replace on a band degraded by a different member** strands or hangs [R] (node) (ahr-change 6).
- **A dead disk that md no longer lists cannot be chosen in Replace** [R] (ahr-life 6); the only path
  that works (Add spare) is not guided and its confirm says the rebuild starts "when a member fails".

### 2.4 Long, hung and interrupted work (four lanes)
- **A run longer than 24 hours is declared failed while it still runs, and a second run of the same
  task starts beside it** [P for the lock][C] (backup 4, repl-cloud 4, core 3): `runner-poll.ts:25`.
  The second run's sweep targets the first run's live transient snapshot.
- **A run on a dead remote source hangs forever and cannot be stopped** [R] (node) (backup 3): pbc
  with no deadline, cancel is SIGINT only; three such jobs block every long job on the node.
- **Restores and replications cannot be cancelled; a queued job cannot be withdrawn** [P][R]
  (backup 9, repl-cloud 8, core 4). A confirmed pool export queued behind a two-day replication fires
  days later.
- **A restart or upgrade kills every in-flight job; nobody is warned and nothing records it** [R]
  (core 1, install): the installer and uninstaller stop anasd without asking for running jobs.
- **Timer runs that cannot reach the daemon fail without a notification** [C] (core 2, backup 11,
  repl-cloud 7): no `After=`/`Wants=anasd.service` on any task unit, one submit with no retry, all
  notifications live inside the daemon. A missed nightly run caught up at boot races the daemon's
  start and is lost.

### 2.5 Cloud sync and replication losing or not making copies
- **A live-mode `sync` deletes the destination copy of any nested filesystem that is not mounted**
  [C] (repl-cloud 1): the nested-filesystem refusal exists for snapshot mode only
  (`cloud-runner.ts:483`). A locked encrypted child, or a `nofail` disk that did not mount: the
  offsite copy is deleted when the primary is unavailable.
- **Changing a cloud task's destination or mode needs no confirm** [R] (repl-cloud 3); the
  replication task and the cloud remote both gate the same change.
- **Replication picks the common base snapshot by name only** [P][C] (repl-cloud 5,
  `replication-tree.ts:189`): two tasks into one target report "up to date" for ever while one source
  is never sent; the guid is read and discarded.
- **A stale replica is never reported** [R] (repl-cloud 6): no overdue or lag warning, unlike backup,
  cloud and snapshot schedules.

### 2.6 What references an object (three lanes)
- **Dataset destroy names only shares at exactly its mountpoint** [C] (seams 1, zfs 5, shares 11):
  `datasets.ts:1547`. Child shares, backup, cloud and replication tasks, schedules and mounts beneath
  are not named, and the job re-reads none of it. `readPoolReferences` already answers the whole
  question and is called only by pool export/destroy, AHR destroy/remount and mount removal.
- **AHR destroy, mountpoint change and rollback never read PVE's `storage.cfg`** [R] (seams 2); ZFS
  refuses a pool PVE uses.
- **A PVE storage below an ANAS mount is invisible to every mount verb** [P] (seams 3, mounts);
  removing the mount sends PVE's backups to the root filesystem.
- **Destroying an AHR pool strands the node scrub timer and leaves mdadm's own checks disabled** for
  every non-ANAS array [C] (seams 4): no door can undo it.

### 2.7 ZFS import
- **Import never checks stored mountpoints against live mounts, fstab or other datasets** [P][C]
  (zfs 1, `pools.ts:2673`): create and mountpoint-change do. An imported pool overlay-mounts on a live
  share path.
- **An altroot import is enabled for boot without its altroot** [R] (zfs 2): at the next reboot the
  pool mounts at its real stored paths, which were never gated.
- **Permanent data errors on a pool that stays ONLINE never reach the dashboard** [R] (zfs 4).

### 2.8 Mounts
- **A dead hard-NFS server can freeze the daemon through Edit** [P for the stat][R] (node) (mounts 1,
  also iscsi 9, core noticed): the gate `lstat`s the live mountpoint in-process; four such calls take
  every libuv thread. The area's own ruling forbids exactly this.
- **Edit writes the line first and mounts last** [R] (mounts 2): a failed remount leaves the share
  down, the job does not say so, and a retry answers "nothing changed".

### 2.9 smb.conf and the recycle bin
- **An `include` after the last share is swallowed by that share** [P] (shares 1): an edit lands in
  the included file's share (a different share becomes guest-accessible); a delete removes the include.
- **`[global]` per-share defaults are ignored on read and write** [P] (shares 2): the panel shows
  read-only where Samba serves writable; enabling Recycle replaces a global `vfs objects` stack.
- **Recycle on a share spanning child datasets permanently deletes files from the children** [R]
  (node) (shares 3); the bin directory is created by the first user and later users' deletes may be
  purged (shares 4, uncertain).
- **The automatic uid pick protects file ownership on ZFS everywhere but on AHR only under current
  shares** [R] (shares 6): a deleted user's id can be handed to a new user who then owns the files.

### 2.10 iSCSI
- **A placeholder hidden by a later mount is served for ever, and the refusal sentence tells the
  operator to cause that** [R] (iscsi 1): the dashboard card gives the safe order, the refusal the
  opposite.
- **The boot quarantine can run before the restore it cleans up** [C] (iscsi 2): `anasd.service` has
  no ordering against `rtslib-fb-targetctl`.
- **A LUN whose storage is gone for good freezes every iSCSI change on the node** [P] (iscsi 3): the
  dead LUN cannot be deleted, Repair refuses, the pool side says "put the LUN back first".
- **A live LUN whose backing was renamed or deleted gets no warning and its claim guards the wrong
  dataset** [P] (iscsi 5).

### 2.11 Install and upgrade
- **An upgrade stopped by a signal leaves ANAS down with the old install in an unnamed backup** [R]
  (install 1): rollback hangs on ERR only; the re-run can refuse with advice that points away from
  the fix; timers keep firing a missing runner.
- **The health check never reaches the daemon, and passing it deletes the only backup** [P][C]
  (install 2, `install.sh:1455`): a gateway 401 counts as healthy.

### 2.12 Panels
- **Most doors drop the warnings on a completed job** [C] (panels-b 1): AHR destroy ("remove the
  ARRAY lines by hand"), iSCSI disable ("N sessions stay connected"), mount edit ("the backup still
  holds the password") and eight more show a green toast. No other screen shows them, the audit line
  does not carry them, jobs live in memory.
- **A retention preset on a non-daily schedule keeps exactly one snapshot while the grid shows
  "36h / 30d / 12m"** [P][C] (panels-a 1): the presets never set the cadence's own bucket and
  `effectiveRetention` makes an absent one zero.

---

## 3. Medium (one line each; the lane file has the scenario)

**core:** the config writer replaces a symlinked smb.conf, exports or fstab with a regular file
[P][C] (only mdadm.conf writes through); a request the gateway reports "stopped" keeps running in the
daemon [P]; the gateway runs `id` on every `@pam` request (Principle 1).
**zfs:** dataset create with an inherited mountpoint and clone run no system-path or collision check;
pool mountpoint change names no references and has no LUN gate; a snapshot schedule can sweep an
incoming replication target; periodic-scrub "enabled" is true for values Debian's script skips [P];
no `zpool clear`, `detach`, `offline`; PVE guest configs (LXC bind mounts, disk passthrough) are never
consulted; an import whose mount stage fails leaves the pool imported.
**ahr-life:** btrfs forced read-only is never notified; md notifications name kernel devices only;
rollback onto a transient or nested-subvolume snapshot is refused only in the panel; manual snapshot
and rollback ignore nested subvolumes; cache recovery that does nothing is journal-only; "fully
allocated" btrfs is never surfaced.
**ahr-change:** a corrupt intent file hides the expansion everywhere and no verb can clear it; a boot
re-attach mid-replace re-issues `--replace` (uncertain).
**shares:** Previous Versions bucket frozen at enable time [P]; `/etc/exports.d` invisible with no
disclosure; `anonuid=` not read by identity delete; smbd or nfs-server not running is never part of a
share change's answer.
**mounts:** Edit ignores the automount unit; PVE territory decided by exact path where restore uses
"inside" [P]; a create above a ZFS dataset or AHR pool hides it at every boot; no path to take down
the mount of a dead server; NFS v3 offered while the fstype is always `nfs4` (node).
**iscsi:** Repair calls holes of a target that is not live "ready" and loops [P]; LUN images and
shares do not know about each other; "live but not saved" is computed and never shown; PVE "ZFS over
iSCSI" storages are not recognised as PVE territory; image-path I/O has no deadline; a CHAP rotation
under live sessions gets no warning.
**repl-cloud:** deleting or retargeting a replication task leaves holds on both sides with no way in
the product to release them (seams 8: retention then warns on every fire); the peer tier has never
been proven positive (uncertain).
**backup:** a repository edit can merge two tasks' PBS groups so each prunes the other's; a block task
is never re-bound to its LUN at run time; `snapdev=visible` stays set after a daemon death mid-run; in
a cluster the repository list is shared but the in-use check and secrets are per node [high in a
cluster].
**install:** every install rewrites `/etc/default/anas` whole [P][C]; `--prefix` is honoured by the
static units only, six unit writers hard-code `/opt/anas` [C]; a port change never reaches pveproxy's
workers; the rollback reports "node unchanged" when it could not put the UI integration back; the ZFS
floor disagrees between installer and README; the Node gate checks PATH's `node`, the units run
`/usr/bin/node`; uninstall names nothing it leaves behind (holds, keys, snapshots).
**panels:** Snapshots and Scrubs hide a failed reload and keep stale rows with live verbs; an unknown
run status is drawn as "never run"; import never offers force; the AHR rollback's corrupt-block
warning is computed in the browser from in-memory job history; replication and cloud toggles rebuild
the whole task from a stale row with no revision; the mounts poll can re-select another row under the
operator's click.
**seams:** `readonly=on` on a dataset does not ask whether a LUN holds it; removing an NFS export
never looks for a PVE storage that mounts it; confirm-code parity between ZFS and AHR for equivalent
acts; two mutations run outside any job (`/iscsi/health/repair` quarantine, `/mounts/test`).

Low and noticed items (about 60) are in the lane files only.

---

## 4. Decisions this needs from the operator

1. ANSWERED 2026-11-28: see the trust-boundary paragraph at the top. What stays from 2.1 is a confirm
   for a cloud `sync` into a destination that is not the task's own.
2. **Daemon restart with work in flight** (2.4): refuse or confirm at the installer; whether any more
   job families get a breadcrumb.
3. **An AHR "bring online / mount" verb** (2.2): new surface, so a design list first.
4. **Recovery verbs for ZFS** (`clear`, `detach`, `offline`) and **"forget a dead LUN"**: new surface.
5. **Order of work (accepted 2026-11-28).** C1 first, after a node capture of what mdadm answers; then the theme with the widest reach per line
   changed (2.2 the share probe, 2.6 one reference owner, 2.12 one helper for job warnings); then the
   md failure paths (2.3), which need node ground truth before any fix.

## 5. Not reached (so the gap is known)

Each lane lists its unread files. The larger holes: the body of `selfheal-repair.ts` and the
self-heal map/btree/csum/io modules; `services/access.ts` beyond the grant and the ACL walk;
`backup-restore.ts` (image restore, new-LUN create); `rclone-config.ts`; `iscsi-configfs.ts`;
`task-units.ts` status derivation; about 85% of the panel lines (read by flow, not whole); every
test file (none audited as a suite); the shell and Perl tests.
