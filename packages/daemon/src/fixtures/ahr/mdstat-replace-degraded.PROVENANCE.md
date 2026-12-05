# mdstat-replace-degraded-*

Captured 2026-11-30 on the stunt node (kernel 7.0.14-30-pve, mdadm 4.4, Debian 4.4-11+deb13u1) on standalone loop
arrays named `gtd` (`/dev/md/gtd`, md127), for story cr5.rg (rg1): what md does with a replace of a healthy member
`a` by `n` on a band that another member `c` has already left. The capture script printed `/proc/mdstat` and, per
member, `state=$(cat dev-<member>/state) slot=$(cat dev-<member>/slot)`. The files hold the capture's md127 block
verbatim (loop names kept); the tests rename the loop members onto their own synthetic pools.

- Case R1, raid5 `[3/2]`, `c` (`loop2`) failed and hot-removed; `a`=`loop0`, `b`=`loop1`, `n`=`loop3`, `m`=`loop4`:
  `mdstat-replace-degraded-other-idle-raid5.txt` (degraded by `c`, idle). `mdadm --add n` rc 0: md took `n` into the
  missing slot at once and started a recovery (`mdstat-replace-degraded-other-added-raid5.txt`; `n` prints no flag,
  sysfs `state=spare slot=2`). `mdadm --replace a --with n` then answered `mdadm: Marked /dev/loop0 (device 0 in
  /dev/md/gtd) for replacement` and `mdadm: /dev/loop3 is active and cannot be a replacement`, rc 1, and left `a`
  with `state=in_sync,want_replacement`. With that mark left, `--add m` rc 0 was taken as `a`'s replacement at once
  (`mdstat-replace-degraded-other-mark-taken-raid5.txt`, `loop4[4](R)` beside the rebuild onto `n`). When both
  syncs had run, md listed `a` faulty and `[3/3]`: `mdstat-replace-degraded-other-dropped-raid5.txt`
  (`loop0[0](F)`; sysfs `loop0` `state=faulty slot=none`, `loop4` `state=in_sync slot=0`).
- Case R2, raid5 `[3/2]`, `c` failed and still listed: `mdstat-replace-degraded-faulty-idle-raid5.txt`
  (`loop2[2](F)`, idle). `--add n` and `--replace a --with n` answered as in R1 (n taken into the slot, rc 1, `a`
  marked).
- Case R3, raid1 `[2/1]`, `b` (`loop1`) failed and hot-removed, `n`=`loop2`: after `--add n`,
  `mdstat-replace-degraded-added-raid1.txt` (`n` taken into the missing slot, recovery running). `--replace a --with
  n` answered as in R1.

So on a band short of a member other than the outgoing one, the replace as asked cannot be done, and the attempt
leaves a mark that later takes the next disk added as the replacement.
