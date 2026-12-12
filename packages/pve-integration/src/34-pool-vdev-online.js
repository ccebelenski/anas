/*
 * ANAS — Online disk action (cr5.zv), the Remove vdev dialog's twin.
 *
 * One toolbar action on the Pools grid ("Online disk…") opens a small window
 * listing the selected pool's leaves ZFS has taken out of the pool — OFFLINE,
 * REMOVED or UNAVAIL — and brings the picked one back through
 * POST /pools/:name/vdevs/online. A plain job: nothing is destroyed.
 *
 * Data:
 *   GET  /pools/:name               → { data: PoolDetail }  (vdevGroups)
 *   POST /pools/:name/vdevs/online  → 202 { job }           (VdevRequest)
 *
 * The daemon is the authority (Principle 14): it refuses a leaf that is ONLINE
 * or FAULTED with one sentence and a spare with another, and its read-back
 * decides success. This picker only keeps the leaves it may act on in front of
 * the operator. It works on every pool (the operator's ruling: no topology
 * changes), so it is NOT behind the PVE hands-off rule.
 *
 * The window plumbing is shared with src/34-pool-vdev-remove.js through
 * ANAS.pools.openVdevActionWindow (30-pools.js).
 *
 * ES5, no build step. Fail open: guarded so a standalone load never throws.
 */
(function () {
    'use strict';

    // Guard: only wire up when the Pools action registry is present.
    if (typeof window === 'undefined' || !window.ANAS || !window.ANAS.pools) {
        return;
    }

    var ANAS = window.ANAS;

    function t(str) {
        return ANAS.t ? ANAS.t(str) : str;
    }

    // The three states Online may bring back. ONLINE is a no-op, FAULTED is
    // Clear errors' job, and a spare is not a member ZFS took offline — the
    // daemon refuses each, so none of them reaches the picker.
    var ONLINE_STATES = { OFFLINE: 1, REMOVED: 1, UNAVAIL: 1 };

    /**
     * The pickable rows of a PoolDetail: one per leaf in OFFLINE, REMOVED or
     * UNAVAIL, in topology order, deduplicated by device (an active spare is
     * listed in two places but is ONE device). `id` is the full device path the
     * operator sees (never truncated); `device` is the leaf name the request
     * sends — the one spelling that names exactly one leaf (00-core.js, shared
     * with the Remove dialog).
     */
    function onlineRows(detail) {
        var rows = [];
        var seen = {};
        var groups = (detail && detail.vdevGroups) || [];
        for (var g = 0; g < groups.length; g++) {
            var group = groups[g] || {};
            var vdevs = group.vdevs || [];
            for (var v = 0; v < vdevs.length; v++) {
                var vdev = vdevs[v] || {};
                var disks = vdev.disks || [];
                for (var d = 0; d < disks.length; d++) {
                    var disk = disks[d] || {};
                    var state = ('' + (disk.state || '')).toUpperCase();
                    if (!ONLINE_STATES[state]) {
                        continue;
                    }
                    var device = ANAS.vdevLeafName(disk);
                    if (!device || seen[device]) {
                        continue;
                    }
                    seen[device] = 1;
                    rows.push({
                        id: disk.path || disk.id || device,
                        device: device,
                        state: state,
                    });
                }
            }
        }
        return rows;
    }

    function closeWin(win) {
        if (win && !win.destroyed && !win.destroying) {
            win.close();
        }
    }

    function submit(win, node, grid, poolName, row) {
        var device = row.get('device');
        var shownId = row.get('id') || device;
        ANAS.runJob({
            node: node,
            method: 'post',
            path: '/pools/' + encodeURIComponent(poolName) + '/vdevs/online',
            body: { vdev: device },
            // The POLL view is the grid, not this window: the window closes on
            // acceptance and a dead view would silence the failure alert.
            view: grid,
            failTitle: 'Online disk failed',
            what: t('Online disk'),
            onComplete: function (job) {
                var result = job && job.result;
                var msg = t('Disk') + ' ' + shownId + ' ' + t('is online in pool')
                    + ' ' + poolName + '.';
                if (result && result.resilver) {
                    msg += ' ' + t('ZFS is resilvering it.');
                }
                ANAS.toast(msg);
                closeWin(win);
                ANAS.pools.refreshViews(node, grid, poolName);
            },
            onFailed: function () {
                closeWin(win);
                // A refusal still moves the ground under the view: reload on
                // failure too, so the screen is never stale on a refusal.
                ANAS.pools.refreshViews(node, grid, poolName);
            },
        });
    }

    function openOnlineWindow(node, grid, poolName) {
        ANAS.pools.openVdevActionWindow(node, grid, poolName, {
            cls: 'anas-win-vdev-online',
            title: 'Online disk',
            gridItemId: 'onlineVdevs',
            gridCls: 'anas-grid-vdev-online',
            emptyText: 'No disk of this pool is offline, removed or unavailable.',
            noteItemId: 'vdevOnlineNote',
            noteCls: 'anas-note anas-note-vdev-online',
            note: 'Online brings back a disk ZFS took out of the pool. '
                + 'Use Clear errors on a faulted disk; ZFS activates a spare '
                + 'itself.',
            submitText: 'Online',
            submitCls: 'anas-btn-vdev-online-submit',
            fields: ['id', 'device', 'state'],
            columns: [
                {
                    text: t('Device'),
                    dataIndex: 'id',
                    flex: 1,
                    renderer: Ext.String.htmlEncode,
                },
                {
                    text: t('State'),
                    dataIndex: 'state',
                    width: 110,
                    renderer: ANAS.renderState || Ext.String.htmlEncode,
                },
            ],
            rows: onlineRows,
            onPick: function (win, node2, grid2, poolName2) {
                var vgrid = win.down('#onlineVdevs');
                var sel = vgrid ? (vgrid.getSelection() || []) : [];
                if (!sel.length) {
                    ANAS.alertMsg('Invalid input', 'Select a disk to bring online.');
                    return;
                }
                submit(win, node2, grid2, poolName2, sel[0]);
            },
        });
    }

    // cr5.zv seam for the harness: the picker's rows, without an ExtJS window.
    ANAS.pools.onlineRows = onlineRows;

    // Works on every pool → itemId is NOT in 30-pools' PVE_HANDS_OFF.
    ANAS.pools.registerAction({
        itemId: 'onlineDisk',
        text: 'Online disk…',
        cls: 'anas-btn-vdev-online',
        iconCls: 'fa fa-plug',
        needsSelection: true,
        disableWhileScanning: false,
        handler: function (node, grid, poolName) {
            if (!poolName) {
                return;
            }
            openOnlineWindow(node, grid, poolName);
        },
    });
})();
