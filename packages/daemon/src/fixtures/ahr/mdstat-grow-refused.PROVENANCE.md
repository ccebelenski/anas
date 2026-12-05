# mdstat-grow-*, mdadm-grow-busy.stderr.txt, mdadm-grow-need-spare.stderr.txt

Captured 2026-11-30 on the stunt node (kernel 7.0.14-30-pve, mdadm 4.4, Debian 4.4-11+deb13u1) on standalone loop
arrays named `gtg`, for story cr5.gr (gr1): what md does with an expansion's grow on a band that is busy or degraded.
The files hold the capture's `/proc/mdstat` array blocks verbatim except for device names, renamed to the shapes the
executor tests use: `md127` stays `md127` (raid5, cases G1 to G3); case G4's raid1 `md127` is `md126`; the loop
members are `loop0`->`sdq1`, `loop1`->`sdr1`, `loop2`->`sds1`, the hot spare `s` (`loop3` in G1)->`sde1`, the new
slice `w` (`loop4` in G1)->`sdt1`; in G4 `loop0`->`sdr2`, `loop1`->`sds2`; mdadm's `/dev/md/gtg` is
`/dev/md/tank-r1`.

- Case G1, raid5 `[3/3]` with hot spare `s` attached and a `check` running:
  `mdstat-grow-check-spare-raid5.txt` (the check running, `s` attached).
  `--add w` rc 0, `--remove s` rc 0, then `--grow --raid-devices=4` rc 1 with `mdadm-grow-busy.stderr.txt`.
  `mdstat-grow-refused-check-raid5.txt`: after the refused grow nothing changed, `w` stays `(S)`, `s` stays out.
  `--add s` afterwards rc 0 while the check still runs: `mdstat-grow-refused-reattached-raid5.txt`.
  After the check was stopped: `mdstat-grow-two-spares-idle-raid5.txt` (`w` and `s` both `(S)`, idle); the grow then
  ran (with `s` removed first) and md reshaped onto `w`: `mdstat-grow-reshape-running-raid5.txt` (`[4/4]`, a
  reshape line). A second `--grow` while that reshape ran: rc 1 with
  `mdadm-grow-need-spare.stderr.txt`.
- Case G2, raid5 `[3/2]` with the last member recovering: `mdstat-grow-degraded-recovering-raid5.txt`. `--add w` rc 0
  and `--grow --raid-devices=4` rc 0: md ACCEPTED the grow and reshaped the degraded band (`[4/3] [UU_U]`).
- Case G3, raid5 `[3/2]` idle, a member removed, no spare: `mdstat-grow-degraded-idle-raid5.txt`. `--grow` rc 1 with
  `mdadm-grow-need-spare.stderr.txt`; a slice added afterwards was taken into the missing slot at once and recovery
  started, and a grow during that recovery was accepted (rc 0).
- Case G4, raid1 `[2/2]` with a `check` running: `mdstat-grow-check-raid1.txt`. `--add w` rc 0, `--grow
  --raid-devices=3` rc 1 with the same words as `mdadm-grow-busy.stderr.txt`; `w` stays `(S)`.

So md protects a band it is checking (G1, G4) and does not protect one that is degraded (G2, G3): only ANAS's own
check before the first act does.
