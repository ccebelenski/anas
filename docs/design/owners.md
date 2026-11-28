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
| Where is the writer's backup? | `backupPath(path)` (the suffix is the writer's) |
| What does the file hold, and what does a failed read mean? | `read(path)`: `{ code: 'ok', text }`, `{ code: 'absent' }` (the file is not there: ENOENT, ENOTDIR), or `{ code: 'unreadable', path, reason }` |
| The text, for a caller to whom a missing file is an empty one | `readAbsentAsEmpty(path)`; it throws `ConfigFileUnreadableError` when the file is there and cannot be read, and the server answers that as 503 with its sentence |

The instances: `fstabFile` (`services/fstab-file.ts`), `smbConfFile` (`services/smb-conf-file.ts`, which adds `smbConfCandidateLoads`), `exportsFile` (`services/exports-file.ts`). The read rule, the result's vocabulary and the unreadable sentence are written once, in the standard owner. A caller asks the file's own instance and works on what it returns; it never reads the file itself. One table-driven test, `config-file-owners.test.ts`, holds a row of rules per owner.

Not yet covered, known: `/etc/mdadm/mdadm.conf` is written through the config writer and has no owner yet; several callers still read the fstab and exports text through the file owner and ask the parser themselves.

### /etc/fstab

| Question | Who answers it |
|---|---|
| Which file is it, and what does it mean when it cannot be read? | `fstabFile` in `services/fstab-file.ts` (the standard owner) |
| What does the text say, which line belongs to a mountpoint, and how is the text changed? | `parsers/fstab.ts` |
| How is a config file written safely? | `editConfig` in `services/config-writer.ts` |
| Where is the writer's backup of the file? | `fstabFile.backupPath` |
| Which line is an AHR pool's? | `ahrPoolActiveLine`, `ahrPoolLine` and `ahrPoolLineAt` in `services/ahr-fstab.ts`: three questions, three functions |
| Which mounts does the file hold, which lines is a mountpoint on, and what revision is a change bound to? | `fstabMounts.list` and `fstabMounts.get` in `services/fstab-owner.ts` |
| Who adds, replaces, enables, disables or removes a line, adds options to one, reloads systemd afterwards and clears a password out of the writer's backup? | `fstabMounts.create`, `replace`, `enable`, `disable`, `remove`, `addOptions`, `scrubBackup` in `services/fstab-owner.ts` |
| Who writes a change that is the caller's own decision about several lines (which line stands for an AHR pool when its mountpoint moves)? | `fstabMounts.edit`, which runs the caller's decision on the text the writer holds under its lock |
| Which error and sentence does an owner's answer become in a job? | `mountChangeError` in `services/mount-change-error.ts` |
| Are `/mnt/x` and `/mnt/x/` the same path? | `sameConfigPath` in the shared package |

Rules for everything else in the daemon:

- Read the file through the file owner, never directly.
- Ask about the text, and change it, only through the parser.
- Change the file only through `fstabMounts` (the one caller of `editConfig` for this file). A change writes, then runs `systemctl daemon-reload`, and answers one code (`written` with the line before, the line as re-read and the reload's report; `unchanged`; `exists`; `absent`; `duplicated`; `changed`; `conflict`; `backup-failed`; `write-failed`; `unreadable`). The owner never throws and never builds a sentence.
- A reload that fails after the write keeps the line: nothing is restored, and the job tells the operator what was written and to run `systemctl daemon-reload` (ruling 2026-11-27). A change that would move no bytes is a success: nothing is written and nothing is reloaded.
- A change carries the revision it was computed from (the sha256 of the text of every line the mountpoint is on); it is checked again under the writer's lock. Edit, enable, disable and remove are bound to it.
- What a job does around the line stays in the job, after the owner's write and reload: stopping an automount unit, clearing the backup, removing a credentials file, mounting. A refusal that comes after the job has unmounted something says so.
- The writer reads the file itself before it writes, to detect a change under it. That read is the writer's own question (a missing file is an empty one to it) and does not go through the file owner.
- A line is added through `addNewMount` when the mountpoint must not have one yet; the sentence for one that has is `mountAlreadyInFstab`.
- A caller keeps its own sentences, and may keep its own answer for a missing file. AHR does: it treats a missing fstab as unreadable, so a pool is never remounted on defaults.

Enforced by the fstab row of `config-file-owners.test.ts`, which fails the suite when code outside an owner reads the file, picks its path, scans it for a line, or rewrites it. It also fails on a write that does not go through the config writer. It cannot see a question composed on the parser's result outside the parser, or the file reached through a variable whose name does not say fstab; those are found by review.

The config writer, for every file it writes: `editConfig` backs the existing file up to `backupPath(path)` before it replaces it, and refuses the edit with `ConfigBackupError` when that copy cannot be written (only a file that does not exist yet is written without one). It answers whether it wrote; a caller that reloads a service does so only on a write.

### /etc/samba/smb.conf

| Question | Who answers it |
|---|---|
| Which file is it, and what does it mean when it is missing or cannot be read? | `smbConfFile` in `services/smb-conf-file.ts` (the standard owner) |
| Where is the writer's backup of the file? | `smbConfFile.backupPath` |
| What does the text say, and how is the text changed? | `parsers/smb-conf.ts` |
| Is a candidate text safe for Samba to load? | `smbConfCandidateLoads` in `services/smb-conf-file.ts` (`testparm -s` on a private temp beside the file; it answers, it does not throw) |
| Which shares does the file hold, and what revision is a change to a section bound to? | `smbShares.list`, `get`, `revision` and `globalRevision` in `services/smb-conf-owner.ts` |
| Who adds, replaces or removes a share, changes `[global]`, checks the candidate with `testparm` and reloads `smbd`? | `smbShares.create`, `replace`, `remove`, `replaceGlobal` in `services/smb-conf-owner.ts` |
| What does the file load besides itself? | `smbOtherConfiguration` in `parsers/smb-conf.ts` (reported, never followed) |
| What is a section name: a managed share, a section without a path, or nothing? | `smbSection` in `parsers/smb-conf.ts` |
| How is a config file written safely? | `editConfig` in `services/config-writer.ts` |

Rules for everything else in the daemon:

- Read the file through `smbConfFile.read` (three answers) or `smbConfFile.readAbsentAsEmpty` (an absent file reads as empty; an unreadable one throws `ConfigFileUnreadableError`, which a door answers as 503 with its sentence).
- Pick its path only through the owner's resolver. The daemon and the recycle timer share it.
- An absent file is an empty one: a node without Samba configures no shares. Only a file that is there and cannot be read is a failed read. The recycle timer purges nothing and succeeds on an absent file, and fails on an unreadable one.
- Change the file only through `smbShares` (the one caller of `editConfig` for this file). What a share's stanza contains is the route's own text edit (self-service keys, grant parameters, the quoted-list refusal), handed to the owner and run on the text the writer holds under its lock, after the owner's own checks (the name is free, the section is there, the revision matches). The owner then checks the candidate with `testparm`, writes, reloads `smbd`, and answers one code (`written`, `unchanged`, `exists`, `absent`, `changed`, `refused`, `invalid`, `conflict`, `backup-failed`, `write-failed`, `unreadable`); `[global]` has its own answer with no share item in it. The owner never throws.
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
