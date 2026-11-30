# mdstat-replace-*, mdstat-rebuild-*, md-member-state-replace.txt, mdadm-replace-with-faulty.stderr.txt

Captured 2026-11-30 on the stunt node (kernel 7.0.14-30-pve, mdadm 4.4, Debian 4.4-11+deb13u1) on a standalone
array of device-mapper slices (`dm-0`..`dm-5`, named `gtr-a`, `gtr-n`, ... by the capture script), for story
cr5.rp: a Hybrid RAID replace whose incoming disk fails. The script printed `/proc/mdstat` and, per member,
`state=$(cat dev-<member>/state) slot=$(cat dev-<member>/slot)`; the files hold those lines verbatim.

- Case A, raid5 `[3/3]`, `mdadm --replace a --with n`, the incoming `n` failed with `mdadm --fail` mid-copy:
  `mdstat-replace-running-raid5.txt` (the copy running, `dm-3[3](R)` with a recovery line),
  `mdstat-replace-incoming-failed-raid5.txt` (+3 s: `dm-3[3](F)`, `[3/3] [UUU]`, no recovery line; the same at +13 s),
  `mdstat-replace-incoming-removed-raid5.txt` (after `mdadm --remove` of the faulty incoming).
- Case B, the same with real I/O errors on the incoming (dm error target):
  `mdstat-replace-incoming-io-failed-raid5.txt` (byte-identical to case A's failed shape).
- Case C, raid5 already degraded `[3/2]` (the outgoing dead and removed), `n` added and rebuilding, `n` dies:
  `mdstat-rebuild-running-raid5.txt` (the rebuilding member prints NO flag: `dm-3[3]`),
  `mdstat-rebuild-incoming-failed-raid5.txt` (`dm-3[3](F)`, `[3/2] [_UU]`, idle).
- Case D, raid1 `[2/2]`, the incoming dies mid-copy: `mdstat-replace-running-raid1.txt`,
  `mdstat-replace-incoming-failed-raid1.txt`.
- Case E, the mark the outgoing member keeps: `mdstat-replace-mark-left-spare-taken.txt` (a plain `--add` of a new
  spare while the outgoing member still carries `want_replacement`: md takes it as the replacement at once,
  `dm-4[3](R)` with a recovery line), `mdstat-replace-mark-cleared-spare-stays.txt` (after
  `echo -want_replacement > dev-dm-0/state`, rc 0: a spare added stays `(S)`).
- `md-member-state-replace.txt`: every per-member `state=` line of cases A to E, under the capture's own `=====`
  and `---` headers.
- `mdadm-replace-with-faulty.stderr.txt`: case E, a second `mdadm --replace a --with n` with `n` faulty: rc 1, and
  mdadm still marks `a` for replacement.

Cases F to J, the same node and versions (F to I on dm slices; J on real QEMU SCSI disks inside the stunt VM):

- Case F, the band has its own hot spare `s` (`dm-4`) attached: `mdstat-replace-spare-attached-raid5.txt`,
  `mdstat-replace-spare-running-raid5.txt` (the copy onto `n`, `s` still `(S)`),
  `mdstat-replace-spare-taken-over-raid5.txt` (`n` dies: md takes `s` as the replacement AT ONCE and keeps copying,
  `dm-3[4](F) dm-4[3](R)` with a recovery line), `mdstat-replace-spare-copying-after-remove-raid5.txt` (after
  `--remove` of `n` and the write of `-want_replacement`, rc 0: the word leaves the state file, the copy onto `s`
  goes on).
- Case G: the clear written with no trailing newline works; with a stale mark a plain `--add` of `s` is taken as
  the replacement at once (`mdstat-replace-stale-mark-add-taken-raid5.txt`), and `--replace a --with s` then
  answers `mdadm-replace-with-active.stderr.txt`, rc 1, while the copy goes on
  (`mdstat-replace-stale-mark-after-refused-raid5.txt`).
- Case H, a live replace run to completion: `mdstat-replace-landed-raid5.txt` (`dm-3[3] ... dm-0[0](F)`, idle;
  sysfs: incoming `in_sync`, outgoing `faulty`), `mdstat-replace-landed-outgoing-removed-raid5.txt`.
- Case I, case F run to completion: `mdstat-replace-spare-taken-over-short-raid5.txt` (copying onto the spare),
  `mdstat-replace-spare-finished-raid5.txt` (`dm-3[4](F) dm-4[3] ... dm-0[0](F)`, `[3/3]`, idle: the outgoing
  marked faulty by md, the spare in sync), `mdstat-replace-spare-finished-removed-raid5.txt` (after `--remove` of
  each faulty slice, rc 0 both).
- Case J, the incoming disk hot-unplugged mid-copy (by-id partitions `sdb1`..`sde1`, `sde1` incoming):
  `mdstat-replace-hotunplug-running-raid5.txt`, `mdstat-replace-hotunplug-gone-raid5.txt` (the slice VANISHES:
  `active (auto-read-only) raid5 sdd1[2] sdc1[1] sdb1[0]`, `[3/3]`, no recovery line; the outgoing keeps
  `in_sync,want_replacement`; the incoming's by-id path no longer exists). Case J's state lines print the words
  without `state=` and `slot=`.

Case K, on a real ANAS pool (raid1, stunt node, same versions): the hot-unplugged incoming disk RETURNS.
`mdstat-replace-returned-raid1.txt`: after the disk was re-attached and an ANAS Resume ran, the slice is listed
`sdd1[2](S)(R)` (spare AND replacement), md idle, and the outgoing member carries NO mark (`in_sync`);
`mdadm --replace <outgoing> --with <that slice>` returns rc 0 and the copy starts
(`mdstat-replace-returned-copying-raid1.txt`). `md-member-state-returned.txt` holds the state lines of both samples
(printed as `md127/dev-<member>: <words>`).

In every failed shape nothing retried: the state held at the second sample, and `mdadm --wait` returned at once.
