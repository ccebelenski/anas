# Owner register

## Owner register

Each fact has one owner (Principle 16). This section lists the owners that exist. An area that is not listed has no owner yet.

### The boundary

Only an owner reaches a file. `resource-boundary.test.ts` parses every production source of the daemon and reads what it imports through the three doors to a file on disk: the filesystem module, the config writer's operations and the per-file lock. A source may import them only when it is an owner, or when the name is on the test's exceptions list. That list is generated from the tree, holds every file that still reaches a resource itself, and only shrinks: an import that is not on it fails the suite, and so does an entry whose file no longer needs it. The count of entries, by family, is the work that remains.

The test reads TypeScript only (the Perl helper `services/anas-acl-walk.pl` is outside it) and says nothing about commands: no boundary constrains which commands the executor runs.

### The standard config-file owner

A file ANAS writes through the config writer has an owner, and every owner is an instance of one interface, `ConfigFileOwner` in `services/config-file-owner.ts`, made by `configFileOwner({ label, env, defaultPath })`:

| It answers | With |
|---|---|
| Which file is it? | `resolvedPath({ explicit, mockPath })`: an explicit path, else the env override, else a mock copy, else the node's default; `configuredPath()` with nothing handed in |
| What does the file hold, and what does a failed read mean? | `read(path)`: `{ code: 'ok', text }`, `{ code: 'absent' }` (the file is not there: ENOENT, ENOTDIR), or `{ code: 'unreadable', path, reason }` |
| The text, for a caller to whom a missing file is an empty one | `readAbsentAsEmpty(path)`; it throws `ConfigFileUnreadableError` when the file is there and cannot be read, and the server answers that as 503 with its sentence |

The instances: `fstabFile` (`services/fstab-file.ts`), `smbConfFile` (`services/smb-conf-file.ts`, which adds `smbConfCandidateLoads`), `exportsFile` (`services/exports-file.ts`), `mdadmFile` (`services/mdadm-conf-file.ts`). The read rule, the result's vocabulary and the unreadable sentence are written once, in the standard owner. A caller asks the file's own instance and works on what it returns; it never reads the file itself. One table-driven test, `config-file-owners.test.ts`, holds a row of rules per owner.

The parser of each file is imported only by that file's operations owner (`fstab-owner.ts`, `smb-conf-owner.ts`, `exports-owner.ts`, `mdadm-conf-owner.ts`); the same test fails on any other import of it, static, type-only, dynamic or re-exported (own.12). A caller that wants what the file holds asks the operations owner (`fstabMounts.read`, `smbShares.sharesOf`, `nfsExports.pathsOf`, `mdadmConf.read`) and branches on ok, absent and unreadable itself. A caller that holds text a guard read and bound a confirmation to asks the owner's text functions about that text. The owner object is the list of allowed operations; an entry that only forwards is the parser function itself.

The config writer (`services/config-writer.ts`) holds the one rule for a symlinked file: the link is resolved, its target is edited in the target's own directory, lock and backup follow the target, and a link that cannot be resolved is never written (`writableConfPath`, `backupPathFor`).

Not yet covered, known: the owners are not bound to their files, so every operation still takes the path from its caller.

### /etc/fstab

| Question | Who answers it |
|---|---|
| Which file is it, and what does it mean when it cannot be read? | `fstabFile` in `services/fstab-file.ts` (the standard owner) |
| What does the text say, which line belongs to a mountpoint, and how is the text changed? | `parsers/fstab.ts` |
| How is a config file written safely? | `editConfig` in `services/config-writer.ts` |
| Where is the writer's backup of the file? | `fstabFile.backupPath` |
| Which line is an AHR pool's? | `services/ahr-fstab.ts`, two questions. Which ONE line stands for the pool: `ahrPoolLineAt` (asked through `ahrPoolLineFor`, `readAhrPoolLine`, `ahrPoolLineForRemount`, `ahrConfiguredLine`). ALL the pool's lines, for destroy: `ahrPoolLines`. A line is the pool's when it is written in ANAS's spelling or when its device resolves to the pool's volume (`UUID=`, `LABEL=`, a `by-uuid` or `mapper` path); a pool with an active line in ANAS's spelling is answered without running a command |
| How is a pool mounted from its line? | `mountAhrPool` in `services/ahr-fstab.ts`: by the volume's own device path, with the line's type and options (`mount -c`, which the directory-handle mount needs, does not look up `UUID=` or `LABEL=`) |
| Which mounts does the file hold, which lines is a mountpoint on, and what revision is a change bound to? | `fstabMounts.read` (the file: its text and every entry line), and the pure views `fstabMounts.text.item`, `entries`, `linesFor`, `getMount`, `mountLine`, `displayLine` over text the caller holds, in `services/fstab-owner.ts` |
| Who adds, replaces, enables, disables or removes a line, adds options to one, reloads systemd afterwards and clears a password out of the writer's backup? | `fstabMounts.create`, `replace`, `enable`, `disable`, `remove`, `addOptions`, `scrubBackup` in `services/fstab-owner.ts` |
| Who writes a change that is the caller's own decision about several lines (which line stands for an AHR pool when its mountpoint moves)? | `fstabMounts.edit`: the caller's decision runs on the text the writer holds under its lock and answers data (the line to drop, the entry to append) or a refusal; the owner composes the bytes |
| Which error and sentence does an owner's answer become in a job? | `mountChangeError` in `services/mount-change-error.ts` |
| Are `/mnt/x` and `/mnt/x/` the same path? | `sameConfigPath` in the shared package |

Rules for everything else in the daemon:

- Read the file through the file owner, never directly.
- Ask about the text, and change it, only through the parser.
- Change the file only through `fstabMounts` (the one caller of `editConfig` for this file). A change writes, then runs `systemctl daemon-reload`, and answers one code (`written` with the line before, the line as re-read and the reload's report; `unchanged`; `exists`; `absent`; `duplicated`; `changed`; `conflict`; `backup-failed`; `write-failed`; `unreadable`). The owner never throws and never builds a sentence.
- The owner's whole surface is one read of the file (`read`), its changes (`create`, `replace`, `enable`, `disable`, `remove`, `addOptions`, `edit`, `scrubBackup`), `backupPathFor`, and one group of pure views over text the caller already holds (`fstabMounts.text`); a test pins that list, so a new name is a deliberate edit. What is a function of one entry (`isCifs`, `isNfs`, the option tokens, the direct mount arguments, the CIFS auth token, the inline-secret question, the line's serialisation, the `#ANAS` marker, the already-in-fstab sentence) lives beside the record in `services/fstab-entry.ts` and never takes the text or asks the owner. Views that answer "the line for this mountpoint" follow one of two rules: `getMount`, `mountLine` and `hasMount` take the first entry line, disabled lines and the legacy `#ANAS` line included; `displayLine` takes the first line that is not a comment. They differ only when one mountpoint sits on two lines, which the changes refuse to write. A consumer picks the view its question needs. Operator 2026-12-10: the views stay as they are; no per-line record list.
- A reload that fails after the write keeps the line: nothing is restored, and the job tells the operator what was written and to run `systemctl daemon-reload` (ruling 2026-11-27). A change that would move no bytes is a success: nothing is written and nothing is reloaded.
- A change carries the revision it was computed from (the sha256 of the text of every line the mountpoint is on); it is checked again under the writer's lock. Edit, enable, disable and remove are bound to it.
- What a job does around the line stays in the job, after the owner's write and reload: stopping an automount unit, clearing the backup, removing a credentials file, mounting. A refusal that comes after the job has unmounted something says so.
- The writer reads the file itself before it writes, to detect a change under it. That read is the writer's own question (a missing file is an empty one to it) and does not go through the file owner.
- A line is added through `addNewMount` when the mountpoint must not have one yet; the sentence for one that has is `mountAlreadyInFstab`.
- A caller keeps its own sentences, and may keep its own answer for a missing file. AHR does: it treats a missing fstab as unreadable, so a pool is never remounted on defaults.

Enforced by the fstab row of `config-file-owners.test.ts`, which fails the suite when code outside an owner reads the file, picks its path, scans it for a line, or rewrites it. It also fails on a write that does not go through the config writer. It cannot see a question composed on the parser's result outside the parser, or the file reached through a variable whose name does not say fstab; those are found by review.

The config writer, for every file it writes: `editConfig` backs the existing file up to `backupPath(path)` before it replaces it, and refuses the edit with `ConfigBackupError` when that copy cannot be written (only a file that does not exist yet is written without one). It answers whether it wrote; a caller that reloads a service does so only on a write. The four owners do not call `editConfig` for a change themselves: each hands its decision to `applyConfigChange` in `services/config-change.ts`, which runs it once on the text the writer holds under its lock and is the one place the writer's failures (`conflict`, `backup-failed`, `write-failed`) are caught. Baselines, gates, reloads and restores stay in each owner, around that call; the `exportfs` reload and its error-line reading live in `services/exportfs-reload.ts`. A tripwire test names the only other caller (the exports restore).

### /etc/samba/smb.conf

| Question | Who answers it |
|---|---|
| Which file is it, and what does it mean when it is missing or cannot be read? | `smbConfFile` in `services/smb-conf-file.ts` (the standard owner) |
| Where is the writer's backup of the file? | `smbConfFile.backupPath` |
| What does the text say, and how is the text changed? | `parsers/smb-conf.ts` |
| Is a candidate text safe for Samba to load? | `smbConfCandidateLoads` in `services/smb-conf-file.ts` (`testparm -s` on a private temp beside the file; it answers, it does not throw) |
| Which shares does the file hold, and what revision is a change to a section bound to? | `smbShares.sharesOf` (the file), and the pure views `smbShares.text.shares`, `share`, `section`, `revision`, `globalRevision` over text the caller holds, in `services/smb-conf-owner.ts` |
| Who adds, changes or removes a share, changes `[global]`, checks the candidate with `testparm` and reloads `smbd`? | `smbShares.create`, `patch`, `remove`, `patchGlobal` in `services/smb-conf-owner.ts` |
| What does the file load besides itself? | `smbOtherConfiguration` in `parsers/smb-conf.ts` (reported, never followed) |
| What is a section name: a managed share, a section without a path, or nothing? | `smbSection` in `parsers/smb-conf.ts` |
| How is a config file written safely? | `editConfig` in `services/config-writer.ts` |

Rules for everything else in the daemon:

- Read the file through `smbConfFile.read` (three answers) or `smbConfFile.readAbsentAsEmpty` (an absent file reads as empty; an unreadable one throws `ConfigFileUnreadableError`, which a door answers as 503 with its sentence).
- Pick its path only through the owner's resolver. The daemon and the recycle timer share it.
- An absent file is an empty one: a node without Samba configures no shares. Only a file that is there and cannot be read is a failed read. The recycle timer purges nothing and succeeds on an absent file, and fails on an unreadable one.
- Change the file only through `smbShares`. Its whole surface is one read of the file (`sharesOf`), four changes (`create`, `patch`, `remove`, `patchGlobal`) and one group of pure views over text the caller already holds (`smbShares.text`); a test pins that list, so a new name is a deliberate edit. The route says WHICH fields change and hands over the resolved self-service keys and one yes/no question (does this edit run an access grant: the route's policy); the owner composes the stanza's bytes on the text the writer holds under its lock, after its own checks (the name is free, the section is there, the revision matches, a hand-quoted `valid users` list is not overwritten). The owner then checks the candidate with `testparm`, writes, reloads `smbd`, and answers one code (`written`, `unchanged`, `exists`, `absent`, `changed`, `quoted-list`, `invalid`, `conflict`, `backup-failed`, `write-failed`, `unreadable`); `[global]` has its own answer with no share item in it. The owner never throws and builds no sentence. What is a function of one share record or one name (the section key, the custom `vfs objects` question, the sentences about a share) lives beside the record in `services/smb-share.ts` and never reads the file or asks the owner; a record a consumer holds can be stale, and knowing that is the consumer's business.
- A candidate `testparm` rejects is never written. A change that would move no bytes is a success: no `testparm`, no write, no reload. A reload of `smbd` that fails after the write keeps the text; the job says what was written and to run `systemctl reload smbd`.
- An update, a remove and a `[global]` change are bound to the section's revision, checked again under the writer's lock.
- The writer's own read of the file before it writes is the writer's question and does not go through the file owner.
- The owner reads the main file only. What Samba loads through `include` is not read (own.5 (b) says so on the screen; `docs/design/shares.md`).

Enforced by the smb.conf row of `config-file-owners.test.ts`, which fails the suite when production code outside the owner names the node's path, reads `SMB_CONF_PATH`, or hands a variable named for the smb.conf path to a bare `readFile`, `readFileSync` or `readConfig`. It cannot see the file reached through a differently named variable, a read call split across lines, a path built by joining pieces, or a question composed on the parser's result; those are found by review.

### /etc/exports

| Question | Who answers it |
|---|---|
| Which file is it, and what does it mean when it is missing or cannot be read? | `exportsFile` in `services/exports-file.ts` (the standard owner) |
| Where is the writer's backup of the file? | `exportsFile.backupPath` |
| What does the text say, and how is the text changed? | `parsers/exports.ts` |
| Which exports does the file hold, which lines is one on, and what revision is a change bound to? | `nfsExports.list` and `nfsExports.get` in `services/exports-owner.ts` |
| Who adds, replaces or removes an export, reloads the kernel's table and puts the file back when `exportfs` rejects the change? | `nfsExports.create`, `replace`, `remove` in `services/exports-owner.ts` |
| How is a config file written safely? | `editConfig` in `services/config-writer.ts` |
| Which file does `exportfs -ra` re-read, so its own name is not taken for an export in its error lines? | `EXPORTS_FILE` in `services/exports-owner.ts`: a fixed fact about the host, not the path ANAS was configured with |

Rules for everything else in the daemon:

- Read the file through `exportsFile.read` or `exportsFile.readAbsentAsEmpty`. An absent file is an empty one: a node that exports nothing. An unreadable one answers 503 at the NFS doors and the dataset detail; the dashboard, the dataset list, the file browser and the reference confirms keep their own answers and never read it as empty.
- Pick its path only through the owner's resolver.
- Write only through `nfsExports` (the one caller of `editConfig` for this file).
- The owner reads the main file only. `exportfs` also loads `/etc/exports.d/*.exports`; ANAS does not read that directory (ground truth 2026-11-26: an export there is served and not listed).

- A change goes through `nfsExports` and nothing else: it runs the `exportfs -ra` baseline, writes through the config writer, reloads, and on a rejected reload restores the previous bytes, proves the restore by reading the file, and reloads again. It answers one code (`written`, `unchanged`, `exists`, `absent`, `duplicated`, `changed`, `reload-unavailable`, `rejected` with what the restore did, `conflict`, `backup-failed`, `write-failed`, `unreadable`) and never throws; the route turns the code into its sentence.
- A change carries the revision it was computed from: the sha256 of the text of every line the export is on. It is checked again on the text the writer holds under its lock; a different one answers `changed` with the current item and writes nothing. An edit and a delete are both bound to it.
- `/srv/a` and `/srv/a/` are one export at every door, and a replace changes the client list only: the name stays as the line spells it.
- The NFS route imports neither the config writer, `exportsFile` nor the parser's finders.

Enforced by the exports row of `config-file-owners.test.ts` and by `resource-boundary.test.ts`.

### /etc/mdadm/mdadm.conf

| Question | Who answers it |
|---|---|
| Which file is it, and what does it mean when it is missing or cannot be read? | `mdadmFile` in `services/mdadm-conf-file.ts` (the standard owner) |
| What does the text say, and how is the text changed? | `parsers/mdadm-conf.ts` |
| What does the file hold, as a parsed document? | `mdadmConf.read` in `services/mdadm-conf-owner.ts`: the document, absent, or unreadable |
| Can the file take a new pool's lines? | `mdadmConf.canTakePool`: the write target resolves, the file can be read, and no PROGRAM line that is not ANAS's is in it |
| Who pins and unpins a pool's arrays and installs the monitor hook? | `mdadmConf.pin`, `unpin`, `installHook`, `pinAndInstallHook` in `services/mdadm-conf-owner.ts` |
| Which pool does an ARRAY line belong to? | `ahrArrayLinePool` in `services/mdadm-conf-owner.ts`: the device `/dev/md/<pool>-r<N>` first, then a `name=` token |
| Which file does an edit write when the path is a symbolic link? | `writableConfPath` in `services/mdadm-conf-owner.ts`: the link's target, so the link stays a link; a link that does not resolve is never written |
| What do the AHR jobs say about a change? | `services/ahr-mdadm-conf.ts`: sentences and progress lines only |
| How is one reload command run and reported? | `runReload` in `services/service-reload.ts`, shared with the fstab owner |
| What is said, and refused, while the file exists and cannot be read? | The sentences: `services/ahr-conf-unreadable.ts`, one function each. The refusal of every Hybrid RAID change: `confGate` and `ahrConfUnreadableRefusal` in `services/ahr-guard.ts`. The notification for a held-off automatic cache recovery: `notifyCacheHeldByConf` in `services/ahr-cache.ts` |

Rules for everything else in the daemon:

- The server resolves the path once and hands it to every route and job. Mock mode gets its own copy; no call under the server falls back to the node's file.
- Read the file through `mdadmConf.read`. Each reader keeps its own answer for a missing or unreadable file: the name check, the create check, the destroy pre-flight and the Mounts gate refuse on an unreadable file; the pool identity and the boot ladder read it as no pins, which makes them act on fewer arrays; the Mounts lists show no AHR tags.
- Change the file only through `mdadmConf` (the one caller of `editConfig` for this file). What moved in the file decides what runs afterwards: an ARRAY line that changed, appeared or went runs `update-initramfs -u`, because early boot assembles from the copy in the initramfs; ANAS's PROGRAM line appearing or going runs `systemctl try-restart mdmonitor.service`, because the monitor reads that line only when it starts (ground truth 2026-11-28: the monitor starts when the node's first array appears, before the line is written). A save that changes nothing runs neither and writes no backup.
- A change answers one code (`written` with the count of ARRAY lines moved, what happened to the PROGRAM line and each reload's report; `unchanged`; `foreign`; `invalid`; `link-unresolved`; `conflict`; `backup-failed`; `write-failed`; `unreadable`). The owner never throws and never builds a sentence.
- A reload that fails after the write leaves the text in place and is reported (ruling 2026-11-28). Nothing is rolled back over it.
- A PROGRAM line that is not ANAS's is never replaced, and a pool is not created on a node that has one.
- The monitor is never signalled: SIGHUP ends `mdadm --monitor` and nothing restarts it (ground truth 2026-11-28).
- The owner reads the main file only. mdadm also loads `/etc/mdadm/mdadm.conf.d`; ANAS does not read that directory.

Enforced by `resource-boundary.test.ts` and the owner's contract test, `services/__tests__/mdadm-conf-owner.test.ts`.

### ANAS's systemd units

Two owners on one plumbing (own.13, 2026-12-09). Nothing else reads, lists, writes or removes a file in the unit directory or the timers stamp directory, or runs `systemctl` or `journalctl` for one of ANAS's units; `resource-boundary.test.ts` fails on an import of the plumbing from anywhere else, on a re-export of it, and on a listed reader that imports one of its acts.

- **The plumbing**: `services/systemd-unit-store.ts` (unit files, stamps, `systemctl`) and `services/unit-run-status.ts` (the unit's birth, `systemctl show`, `journalctl`).
- **The task store** (`services/task-units.ts`): one factory, `taskStore(spec, dir)`, built once per kind with its directory. The four kinds supply their prefix, marker, label, parse, render and key: backup tasks (`backup-units.ts`, `anas-backup-<name>`), cloud sync tasks (`cloud-units.ts`, `anas-cloud-<name>`), replication tasks (`replication-units.ts`, `anas-repl-<name>`, whose parse is lenient: a record that fails the strict schema is still a task, flagged `invalid`) and snapshot schedules (`snapshot-schedule-units.ts`, `anas-snap-<id>`).
- **The node pairs**: the scrub schedule (`scrub-schedule-units.ts`) and the daily replication check (`replication-check-units.ts`). Fixed names, no record of their own, their own rules for which files are theirs; they act through the plumbing and are otherwise unchanged.

What the task store answers, the same for every kind (the operator's rule: ANAS is a tenant, so it stops and says why when something it did not create is broken):

- **The list** is `ok` with the items and one row per unit it could not use (the file could not be read, the marked JSON does not parse, or the stored name contradicts the file name), or `unlistable`. A unit directory that is missing or cannot be read is `unlistable`, never an empty store: a read that could not see never says "there are none". The four list doors (`GET /v1/backup/tasks`, `/v1/cloud/tasks`, `/v1/replication/tasks`, `/v1/schedules`) answer `503` for `unlistable` and carry the rows as the additive `unreadableTasks` (`unreadableSchedules` for schedules), each `{ name, reason }`, absent when there are none; the four panels show them in one notice above the grid.
- **The name rule**: a unit whose stored name (a schedule's id) contradicts its file name is not adopted by any kind. It is a row in the list and unreadable at every other door.
- **A unit that is there and cannot be used**: create answers `409` naming the file and writes nothing (`A unit file for <kind> '<name>' already exists at <path> and could not be read (<reason>). ANAS will not overwrite it. Fix or remove that file, then try again.`); detail, edit and run-now answer `503` with the same fact; delete still works, on the raw texts.
- **A write** is atomic for both files and puts back the previous texts and the timer's enablement when a later step fails.
- **A delete** removes nothing when ANAS cannot tell that the timer stopped (`ANAS could not stop <timer> (<reason>) and it is still active, so ANAS removed nothing. Run 'systemctl stop <timer>', then delete the task again.`; when the state cannot be read: `... and could not read whether it is still running, so ANAS removed nothing. Run 'systemctl status <timer>', stop it if it is running, then delete the task again.`), and never reports removed what is still there (`ANAS could not remove <path> (<reason>). Remove it by hand to finish deleting the task.`: the rest of the unit is already gone, so there is nothing left to delete again). A schedule's sentences say "the schedule".
- **When a unit was created**: the store writes `createdAt` into the unit's marked JSON beside the record (it is the store's field: no task schema and no API reply carries it, though the detail's verbatim unit text shows it). A new unit gets now; a write over an existing unit keeps its value, or takes the file's birth time when the unit has none; a value in the future is not believed. Every journal read for the unit (list, detail, dashboard, run-now) is bounded by that instant, so an edit keeps the unit's run history and a delete then create of the same name does not inherit its predecessor's.

The store's surface (own.14 b, 2026-12-10): `units` (`dir`, `name`, `path`), `list`, `readAllTasks` (the fail-open list, for an advisory only), `get` (the task, absent, or unreadable; never a throw), `entry` (one read of the pair: both texts as stored, the revision, the parsed task or why it is not one), `put`, `remove`, `says` (the three operator sentences, one definition each), then the run and status members under their old names. A door that must answer 503 for an unreadable unit passes the answer to `taskOrThrow` or `taskEntryOrThrow`; both take the answer and never read. A test pins each store's member list. Left as they are (operator 2026-12-10): status and journal take the name and read the unit again, one small file read beside a `journalctl` call; each kind's delete door checks for an active run itself, because which job counts as the run differs by kind; `readScheduleList` stays as a third list shape because its stderr lines would otherwise repeat at five callers. The dashboard describes an unreadable unit three ways (a schedule gets one card per unit; one unreadable backup or cloud unit makes the whole section unavailable).

