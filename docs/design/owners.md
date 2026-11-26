# Owner register

## Owner register

Each fact has one owner (Principle 16). This section lists the owners that exist. An area that is not listed has no owner yet.

### /etc/fstab

| Question | Who answers it |
|---|---|
| Which file is it, and what does it mean when it cannot be read? | `services/fstab-file.ts` |
| What does the text say, which line belongs to a mountpoint, and how is the text changed? | `parsers/fstab.ts` |
| How is a config file written safely? | `editConfig` in `services/config-writer.ts` |
| Where is the writer's backup of the file? | `fstabBackupPath` in `services/fstab-file.ts` (the suffix is the writer's `backupPath`) |
| Which line is an AHR pool's? | `ahrPoolActiveLine`, `ahrPoolLine` and `ahrPoolLineAt` in `services/ahr-fstab.ts`: three questions, three functions |
| Are `/mnt/x` and `/mnt/x/` the same path? | `sameConfigPath` in the shared package |

Rules for everything else in the daemon:

- Read the file through the file owner, never directly.
- Ask about the text, and change it, only through the parser.
- Write only through `editConfig`. The writer reads the file itself before it writes, to detect a change under it. That read is the writer's own question (a missing file is an empty one to it) and does not go through the file owner.
- A line is added through `addNewMount` when the mountpoint must not have one yet; the sentence for one that has is `mountAlreadyInFstab`.
- A caller keeps its own sentences, and may keep its own answer for a missing file. AHR does: it treats a missing fstab as unreadable, so a pool is never remounted on defaults.

Enforced by `fstab-owners.test.ts`, which fails the suite when code outside an owner reads the file, picks its path, scans it for a line, or rewrites it. It also fails on a write that does not go through the config writer. It cannot see a question composed on the parser's result outside the parser, or the file reached through a variable whose name does not say fstab; those are found by review.

The config writer, for every file it writes: `editConfig` backs the existing file up to `backupPath(path)` before it replaces it, and refuses the edit with `ConfigBackupError` when that copy cannot be written (only a file that does not exist yet is written without one). It answers whether it wrote; a caller that reloads a service does so only on a write.

### /etc/samba/smb.conf

| Question | Who answers it |
|---|---|
| Which file is it, and what does it mean when it is missing or cannot be read? | `services/smb-conf-file.ts` (`resolvedSmbConfPath`, `configuredSmbConfPath`, `readSmbConf`: the text, absent, or unreadable with the path and the reason) |
| Where is the writer's backup of the file? | `smbConfBackupPath` in `services/smb-conf-file.ts` (the suffix is the writer's `backupPath`) |
| What does the text say, and how is the text changed? | `parsers/smb-conf.ts` |
| Is a candidate text safe for Samba to load? | `assertSmbConfLoads` in `services/smb-conf-file.ts` (`testparm -s` on a private temp beside the file) |
| What does the file load besides itself? | `smbOtherConfiguration` in `parsers/smb-conf.ts` (reported, never followed) |
| What is a section name: a managed share, a section without a path, or nothing? | `smbSection` in `parsers/smb-conf.ts` |
| How is a config file written safely? | `editConfig` in `services/config-writer.ts` |

Rules for everything else in the daemon:

- Read the file through `readSmbConf` (three answers) or `readSmbConfAbsentAsEmpty` (an absent file reads as empty; an unreadable one throws `SmbConfUnreadableError`, which a door answers as 503 with its sentence).
- Pick its path only through the owner's resolver. The daemon and the recycle timer share it.
- An absent file is an empty one: a node without Samba configures no shares. Only a file that is there and cannot be read is a failed read. The recycle timer purges nothing and succeeds on an absent file, and fails on an unreadable one.
- Write only through `editConfig`. The writer's own read of the file before it writes is the writer's question and does not go through the file owner.
- The owner reads the main file only. What Samba loads through `include` is not read (own.5 (b) says so on the screen; `docs/design/shares.md`).

Enforced by `smb-conf-owners.test.ts`, which fails the suite when production code outside the owner names the node's path, reads `SMB_CONF_PATH`, or hands a variable named for the smb.conf path to a bare `readFile`, `readFileSync` or `readConfig`. It cannot see the file reached through a differently named variable, a read call split across lines, a path built by joining pieces, or a question composed on the parser's result; those are found by review.
