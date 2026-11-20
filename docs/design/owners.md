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
