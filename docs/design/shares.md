# SMB shares and NFS exports

## SMB Shares

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/v1/shares/smb` | List all SMB shares (including non-ANAS) | `200` |
| `POST` | `/v1/shares/smb` | Create a share | `202` with job |
| `GET` | `/v1/shares/smb/global` | SMB global config | `200` |
| `PUT` | `/v1/shares/smb/global` | Update global config | `202` with job |
| `GET` | `/v1/shares/smb/:name` | Share detail (config + active connections) | `200` |
| `PUT` | `/v1/shares/smb/:name` | Update share config | `202` with job |
| `DELETE` | `/v1/shares/smb/:name` | Remove a share | `202`/`409` |
| `GET` | `/v1/shares/smb/:name/access` | The Permissions editor on the share's path (access.1) — `DatasetAccess` + `backing` | `200` |
| `PUT` | `/v1/shares/smb/:name/access` | Set it — `SetAccessRequest`, the same `fs.setAccess` job | `202` with job / `400`/`409` |

**Share-path grant (access.1, GitHub #75).** `POST`/`PUT /v1/shares/smb` take an optional `grantAccess: {applyToExisting?}`; present, the share job — after the `smb.conf` write and reload — runs the Permissions editor's writer on the share path with the form pre-filled: each `valid users` principal (`@`/`+`/`&` = group; `%` macros and names `getent` cannot resolve are skipped and listed) gets a named entry at Read-Write, Read on a read-only share; guest access gives Everyone the same level; owner/group untouched; every existing named entry kept and never lowered; access + default ACL. On an edit it runs only when the principal set, guest flag, read-only flag or path changed (or `applyToExisting` asks). `applyToExisting: true` is confirm-gated on the create/edit itself — `409` + `X-Anas-Confirm-Code` before anything is written, the same confirm the editor's recursive PUT carries (operator ruling 2026-10-11). The share is created or updated whatever the grant answers: its outcome (`ShareAccessGrantResult`: applied / refused with the gate's sentence / failed / nothing) rides on the job result as `grant`. Nothing is ever revoked — removing a principal or deleting the share leaves the path's ACL as it is (the filesystem carries no record of who wrote an entry).

### smb.conf and the files it includes (own.5 (b), built 2026-11-26)

Samba loads `/etc/samba/smb.conf` and every file it includes. ANAS reads and manages the main file only. When the main file pulls in anything else, ANAS says so: it never presents the main file's shares as the whole configuration.

What Samba does, captured on the stunt node with Samba 4.22.11 (scratch files, `testparm -s`):

| Case | Result |
|---|---|
| `include = /abs/file` | Loaded at that position. Nesting works. |
| Parameters after an include line | They belong to the last section the included file opened: inclusion is textual. |
| A share defined in two files | Merged per parameter; the later one loaded wins each parameter. |
| An include inside a share section | The file's parameters are added to that share. |
| A missing file, a directory | Ignored, exit 0, no message. |
| A relative path | Resolved against the process's working directory, not the config directory. |
| `%m` and other variables | Expanded per connection; empty under `testparm`, so the file is not found. |
| A loop | "Maximum include depth (100) exceeded", exit 1. |
| `include = registry` | Turns on registry shares. |
| `config file = <other>` | Not followed by `testparm`. What smbd does was not captured. |

Rules:

- The parser reports every `include`, every `config file =` and a registry include in the main file, with its line. Debian's default file has only a commented example and reports none.
- When there is at least one, the share list carries a note naming each and saying that ANAS reads and manages only the main file.
- A destructive confirm that asks which shares would break says that shares may be defined where ANAS does not read. It never answers "no references" for such a configuration.
- ANAS does not edit, create, remove or rearrange included files.

`GET /v1/shares/smb` answers `{ data, otherConfiguration: { file, entries } }`; each entry is `{ kind: include | registry | config-file, value, line }`, and `entries` is empty when the file loads nothing else. The screen's note: "This smb.conf loads other configuration (include = /etc/samba/extra.conf, line 12). ANAS reads and manages only /etc/samba/smb.conf; shares defined elsewhere are not shown here. Run testparm -s to see everything Samba serves." The confirms' sentence, one constant (`SMB_OTHER_CONFIG_WARNING`): "smb.conf loads other configuration that ANAS does not read. A share defined there may depend on this; check with `testparm -s`."

Set aside 2026-11-26: a compound owner that edits a share in its own file, validates through a temporary copy of the include chain and lets the operator choose a file. The table above is why it is costly: the meaning of a line depends on what an included file opened before it. A separate candidate story (own.6, not authorized): show the entries of the included files ANAS can read, read-only under their file, and let the safety doors count them.

### What ANAS does not edit in a stanza (own.5 (c), 2026-11-26)

- **A section without a `path`** (Debian's default `[homes]` is one; a hand-written `[scanner]` with `printable = yes` is another) is not a share ANAS manages. It is not listed. Detail, access, update and delete answer 404: "smb.conf has a section '[scanner]' without a path; ANAS does not manage it. Edit the file to change it." A create of that name answers 409: "smb.conf already has a section '[scanner]'. It has no path, so ANAS does not list it; choose another name." The reserved names (`homes`, `printers`, `global`) are refused at the request before that.
- **A `valid users` written with quoted names** (`"DOMAIN\Domain Users"`: names with a space come from a Windows domain; a local Linux name cannot hold one). The read model splits the value on blanks and commas, so the panel shows fragments; that split is what writes an untouched list back byte-identically. A changed list is refused with 400: "The account list of share 'eng' uses quoted names, which ANAS does not edit. Change `valid users` in smb.conf directly; the other settings of this share can still be changed here." Ground truth (Samba 4.22.11): `testparm -s` accepts a broken quoted list with exit 0 and reads it as different accounts, so nothing else would catch the edit.
- Section names match the way Samba matches them: case folds and a run of blanks collapses to one, and a blank is part of the name (`[pub lic]` is not `public`).

## NFS Exports

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/v1/shares/nfs` | List all NFS exports (including non-ANAS) | `200` |
| `POST` | `/v1/shares/nfs` | Create an export | `202` with job |
| `GET` | `/v1/shares/nfs/:path` | Export detail (path is URL-encoded) | `200` |
| `PUT` | `/v1/shares/nfs/:path` | Update export config | `202` with job |
| `DELETE` | `/v1/shares/nfs/:path` | Remove an export | `202`/`409` |
| `GET` | `/v1/shares/nfs/:path/access` | The Permissions editor on the export's path (access.1). An export has no principal list, so there is no automatic grant — this is the after-the-fact editor | `200` |
| `PUT` | `/v1/shares/nfs/:path/access` | Set it — `SetAccessRequest`, the same `fs.setAccess` job | `202` with job / `400`/`409` |

## The path check on a share (cr.35, cr5.sp, cr5.spg 2026-11-29)

Every share and export read (list, detail, dashboard) carries `pathState`, decided by one function, `checkSharePaths` in `services/share-path.ts`:

1. A bounded `stat -f` decides first: `not-answering` (a hung mount) and `unreadable` are the stat's own answers, and nothing more is read for those paths.
2. For the paths that answered, the mount facts are read once per list through the owner backup and cloud already ask (`services/source-guard.ts`: `/etc/fstab`, `findmnt`, the ZFS mount facts, a bounded realpath per path, all in parallel). A path on a configured mount that is not there (an unmounted dataset, an fstab line that did not mount, a Hybrid RAID pool whose line did not mount, something else mounted in its place) is `not-mounted`, with `pathDetail` naming the mount. Before this, such a share read `exists`, because the empty mountpoint directory answers the stat while clients are served the filesystem underneath.
3. A `missing` path is judged against the same facts as written, with no realpath (cr5.spg): the usual shape of a failed network mount is a share on a subdirectory that is simply absent while the mount is down. Under a configured mount that is not there it is `not-mounted` with `pathExists: false`, and the sentence says nothing is at the path now; otherwise it stays `missing`. Before this the panel advised removing such a share.
4. A path whose storage could not be checked never reads `exists`: unreadable facts make it `unreadable` with the reason in `pathDetail`, and the dashboard says so once for the section.

A `canmount=off` dataset is a container that is never mounted, so a share there is judged on the next configured mount up (`unmountedMountFor`'s `skipNeverMounted`); backup and cloud keep refusing a container as a source.

Limits, stated: only configured mounts are visible. A pool that was never imported, storage PVE mounts itself with no fstab line, and a filesystem mounted by hand and later unmounted leave no record to check against. The fstab type and the kernel's type are compared by family; the one FUSE pairing accepted is an `ntfs`-family line reported as `fuseblk` (captured), so other FUSE line styles read as "something else mounted there" until captured. The check reports; it does not stop Samba or NFS serving the path.

The Permissions editor asks the same check (cr5.spg, ruled 2026-11-29 "Refusal please - unknown state"): `GET` and `PUT` on a share's or export's `/access` answer `409` when the path is `not-mounted` or its storage could not be checked, before anything on the directory underneath is read or changed. The id pick at user and group create is NOT refused in those states (ruled the same day: a down link must not block creating a user); it reads what is at the path, as before.

## A share path reached through a symbolic link (cr5.sl, ruled 2026-11-29)

ANAS refuses to create an SMB share or an NFS export, and to change an SMB share's path, when the path is reached through a symbolic link: a link as the last component, or anywhere above it in the part of the path that exists. The path need not exist yet. The answer is `409` with "'<typed>' is reached through a symbolic link; its real path is '<real>'. Use the real path for the share." (an NFS export says "export"). The walk is the mount door's own (`findPathLink` in `services/mounts.ts`); the share doors run it through bounded children (`stat -c %F`, `realpath -e`, under `timeout`), in the route and again in the job. When the walk could not answer (a component that is neither there nor absent, a probe that hung, a link that does not resolve, including a loop) the door refuses too: "The real path of '<typed>' could not be read (<why>), so the share was not created. Check the path on the node with `namei -l '<typed>'`, then try again." A doubled or trailing slash is not a link. Left alone: a share or export already written on such a path is listed, served and editable as before; an SMB edit that sends the stored path back unchanged is not checked; a templated (`%U`) path is never called a link (a new one is refused as a path Samba would read differently).
