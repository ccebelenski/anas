# mdstat-readd-*

Captured 2026-12-04 on the stunt node (kernel 7.0.14-30-pve, mdadm 4.4, Debian 4.4-11+deb13u1) on a standalone raid5
of three loop devices with an internal bitmap (`/dev/md/gtreadd`, `md127`), for story cr5.ra (ra1): what md shows when
a slice it took back with `--re-add` or `--add` fails during the rebuild. The files hold the capture's `/proc/mdstat`
array blocks verbatim except for device names, renamed to the shapes the executor tests use: `md127` stays `md127`;
`loop0`->`sdr1`, `loop1`->`sds1`, and the re-added slice `loop2`->`sdq1` (disk `ata-TANK_X`, band 1).

- `mdstat-readd-gone-raid5.txt` (Q5): the slice failed and was removed; md lists only the two survivors, `[3/2]
  [UU_]`, idle. The executor tests also use it as the band before the re-add (the capture removed the slice before
  each `--re-add`/`--add`).
- `mdstat-readd-spare-raid5.txt` (Q2): right after an accepted `--re-add` (rc 0, "re-added /dev/loop2"): the slice
  `(S)`, `[3/2] [UU_]`, NO progress line, while sysfs `sync_action` read `recover` (the recovery was throttled).
- `mdstat-readd-recovering-raid5.txt` (Q4, during): after `--zero-superblock` + `--add` (rc 0) the slice prints with
  NO flag on `[3/2]` with a `recovery =` line.
- `mdstat-readd-failed-raid5.txt` (Q3): `mdadm --fail` on the re-added slice mid-recovery: `(F)`, `[3/2] [UU_]`,
  sync_action idle, `--detail` State `clean, degraded` with the slice `faulty`. The Q4 block after its failure is
  byte-identical, so it has no file of its own.
- `mdstat-readd-rejoined-raid5.txt` (Q6): `--add` run to the end: `[3/3] [UUU]`, the slice with no flag, idle.
- `mdstat-readd-other-failed-raid5.txt`: the Q3 block with a different rename (`loop2`->`sdr1`, `loop0`->`sdq1`,
  `loop1`->`sds1`), so the faulty slice is ANOTHER member and the re-added `sdq1` is listed with no flag on `[3/2]`:
  the shape of a second, unrelated member failing during the re-add's rebuild (oracle point 4). md printed exactly
  this block; only which name stands for which loop device differs.

The executor tests build a second band (`md126`, `sdq2`/`sdr2`/`sds2`) from the same blocks by renaming `md127` and
the `1` partition suffixes; nothing else changes.
