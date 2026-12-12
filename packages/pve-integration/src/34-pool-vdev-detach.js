/*
 * ANAS — Detach disk action (cr5.zv), the Online disk dialog's twin.
 *
 * One toolbar action on the Pools grid ("Detach disk…") opens a small window
 * listing the selected pool's leaves ANAS may detach — a failed mirror leg, or
 * the two leaves of a spare slot a hot spare is part of — and detaches the
 * picked one through POST /pools/:name/vdevs/detach. The daemon confirm-gates
 * the request (409 + X-Anas-Confirm-Code + its warnings), so the submission
 * goes through ANAS.confirmAndRun: the operator reads the daemon's message and
 * what redundancy remains, then the request is resent with the code.
 *
 * Data:
 *   GET  /pools/:name                → { data: PoolDetail }  (vdevGroups, slot)
 *   POST /pools/:name/vdevs/detach   → 409 confirm, then 202 { job } (VdevRequest)
 *
 * The daemon is the authority (Principle 14): it decides whether a detach is
 * allowed and writes the confirm text and its warnings; the panel keeps only
 * the leaves that could be a candidate in front of the operator, sends the
 * request, and shows the daemon's words verbatim. It refuses everything else
 * and refuses a pool PVE manages, so this action is behind the PVE hands-off
 * rule (30-pools.js PVE_HANDS_OFF).
 *
 * The window plumbing is shared with the Online and Remove dialogs through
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

    // The four states of a mirror leg ANAS may detach (the daemon's ruling:
    // DEGRADED still serves). ONLINE is never listed.
    var DETACHABLE_STATES = { FAULTED: 1, REMOVED: 1, UNAVAIL: 1, OFFLINE: 1 };

    /**
     * Why this leaf could be detached, or '' when it is not a candidate.
     * A leaf in a spare slot is named by its role there; a replacing slot is
     * never listed (the daemon refuses it while the replace runs), and only a
     * FAILED direct leg of a mirror is listed — a working leg stays a hand act.
     */
    function detachReason(vdev, disk) {
        var slot = disk.slot;
        if (slot) {
            if (slot.type === 'spare') {
                return slot.hotSpare
                    ? t('hot spare at work')
                    : t('disk the spare stands in for');
            }
            return '';
        }
        var state = ('' + (disk.state || '')).toUpperCase();
        if (vdev.type === 'mirror' && DETACHABLE_STATES[state]) {
            return t('failed mirror leg');
        }
        return '';
    }

    /**
     * The pickable rows of a PoolDetail, in topology order, deduplicated by
     * device (a hot spare at work can be listed in two places but is ONE
     * device). `id` is the full device path the operator sees (never
     * truncated); `device` is the leaf name the request sends (00-core.js,
     * shared with the Online and Remove dialogs); `reason` is the short
     * column that says what the leaf is.
     */
    function detachRows(detail) {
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
                    var reason = detachReason(vdev, disk);
                    if (!reason) {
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
                        state: ('' + (disk.state || '')).toUpperCase(),
                        reason: reason,
                    });
                }
            }
        }
        return rows;
    }

    /**
     * The sentence the completed job's result earns. The daemon's own
     * `outcome` picks it; `detached` and `pool` come from the read-back, and
     * fall back to what the operator picked only when the result is silent.
     */
    function detachSentence(result, fallbackId, fallbackPool) {
        var r = result || {};
        var pool = r.pool || fallbackPool || '';
        var detached = r.detached || fallbackId || '';
        var spare = (r.spare && r.spare.device) || '';
        if (r.outcome === 'return-spare') {
            return t('Detached the spare') + ' ' + detached + ' ' + t('from pool')
                + ' ' + pool + '. ' + t('It is back on the spare list.');
        }
        if (r.outcome === 'keep-spare') {
            return t('Detached') + ' ' + detached + ' ' + t('from pool') + ' ' + pool
                + '. ' + t('The spare') + ' ' + spare + ' ' + t('is now a permanent member.');
        }
        return t('Detached') + ' ' + detached + ' ' + t('from pool') + ' ' + pool + '.';
    }

    function closeWin(win) {
        if (win && !win.destroyed && !win.destroying) {
            win.close();
        }
    }

    function submit(win, node, grid, poolName, row) {
        var device = row.get('device');
        var shownId = row.get('id') || device;
        ANAS.confirmAndRun({
            node: node,
            method: 'post',
            path: '/pools/' + encodeURIComponent(poolName) + '/vdevs/detach',
            body: { vdev: device },
            // The POLL view is the grid, not this window: the window closes on
            // the job's end and a dead view would silence the failure alert.
            view: grid,
            failTitle: 'Detach disk failed',
            what: t('Detach disk'),
            maxMs: 30000,
            onComplete: function (job) {
                ANAS.toast(detachSentence(job && job.result, shownId, poolName));
                closeWin(win);
                ANAS.pools.refreshViews(node, grid, poolName);
            },
            onFailed: function () {
                closeWin(win);
                // A refusal still moves the ground under the view: reload on
                // failure too, so the screen is never stale on a refusal.
                ANAS.pools.refreshViews(node, grid, poolName);
            },
            // ANAS.confirmAndRun shows the 409's own message and its warnings
            // (what redundancy remains, written by the daemon) and resends with
            // the code on confirm. The window is the destructive verbs' one.
            confirmWindow: true,
            confirmTitle: 'Detach disk',
            confirmIntro: '<b>' + ANAS.enc(t('Detach') + ' ' + shownId
                + ' ' + t('from pool') + ' ' + poolName + '?') + '</b>',
            confirmButtonText: 'Detach',
            confirmCls: 'anas-win-vdev-detach-confirm',
            confirmButtonCls: 'anas-btn-vdev-detach-confirm',
        });
    }

    function openDetachWindow(node, grid, poolName) {
        ANAS.pools.openVdevActionWindow(node, grid, poolName, {
            cls: 'anas-win-vdev-detach',
            title: 'Detach disk',
            gridItemId: 'detachableVdevs',
            gridCls: 'anas-grid-vdev-detach',
            emptyText: 'No disk of this pool can be detached. ANAS detaches a '
                + 'failed mirror leg, or settles a hot spare that is at work.',
            noteItemId: 'vdevDetachNote',
            noteCls: 'anas-note anas-note-vdev-detach',
            note: 'Detach takes a disk out of its mirror for good. To swap a '
                + 'failed disk for a new one, use Replace instead.',
            submitText: 'Detach',
            submitCls: 'anas-btn-vdev-detach-submit',
            fields: ['id', 'device', 'state', 'reason'],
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
                {
                    text: t('Reason'),
                    dataIndex: 'reason',
                    width: 190,
                    renderer: Ext.String.htmlEncode,
                },
            ],
            rows: detachRows,
            onPick: function (win, node2, grid2, poolName2) {
                var vgrid = win.down('#detachableVdevs');
                var sel = vgrid ? (vgrid.getSelection() || []) : [];
                if (!sel.length) {
                    ANAS.alertMsg('Invalid input', 'Select a disk to detach.');
                    return;
                }
                submit(win, node2, grid2, poolName2, sel[0]);
            },
        });
    }

    // cr5.zv seams for the harness: the picker's rows, the submission and the
    // result sentence, without an ExtJS window.
    ANAS.pools.detachRows = detachRows;
    ANAS.pools.detachSubmit = submit;
    ANAS.pools.detachSentence = detachSentence;

    // PVE-managed pools must not be reshaped → itemId is in 30-pools' PVE_HANDS_OFF.
    ANAS.pools.registerAction({
        itemId: 'detachDisk',
        text: 'Detach disk…',
        cls: 'anas-btn-vdev-detach',
        iconCls: 'fa fa-unlink',
        needsSelection: true,
        disableWhileScanning: false,
        handler: function (node, grid, poolName) {
            if (!poolName) {
                return;
            }
            openDetachWindow(node, grid, poolName);
        },
    });
})();
