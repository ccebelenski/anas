/*
 * ANAS — iSCSI view (story iscsi.4: the iSCSI menu and every mutation).
 *
 * A native ExtJS grid over the node's iSCSI targets plus a toolbar (Create,
 * Edit, Enable/Disable, Delete, LUNs…, Repair) and a LUNs detail window that is
 * DISPLAY plus its own LUN toolbar (Add LUN, Resize, Back up…, Restore from
 * backup…, Delete). One menu per
 * feature; no row-icon action columns.
 *
 * `Repair` (story iscsi.5) is the node-level door out of a boot-restore hole.
 *
 * ANAS is the TARGET side only. PVE and guests are ordinary initiators; nothing
 * here writes storage.cfg or offers a pvesm snippet.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS SCREEN HAS TO SAY OUT LOUD, because LIO will not
 *
 *  - **A portal on a non-existent address looks healthy.** LIO binds it, reports
 *    it OK, keeps it across a service restart and never logs a word. The daemon
 *    diffs the configured addresses against the node's own; the grid shows the
 *    result and the Create/Edit dialog offers only addresses this node carries.
 *  - **`Disable` does not close the door.** It refuses NEW logins and hides the
 *    target from discovery, but the portal socket stays open and an established
 *    session keeps running. The button says so.
 *  - **Removing an initiator ACL drops its session instantly** and destroys its
 *    CHAP credentials. That is a confirm-gated change, not a metadata edit.
 *  - **A target is deletable only when it is empty.** A live session → the
 *    delete is refused (no confirm bypass): the sessions drop and the devices
 *    go stale with no kernel message. Any LUN → the delete is refused (no
 *    confirm bypass): the LUNs go through their own door, where destroyBacking
 *    is the per-LUN choice about the data. The Delete button is dead with the
 *    reason while either is true; what is left — deleting an empty target — is
 *    not data-destroying, so it is a plain confirm, never a confirm code.
 *  - **A target with no initiator ACLs is invisible to EVERYONE.** ANAS closes
 *    discovery (demo mode is never enabled), so a target nobody is listed on
 *    does not appear in `iscsiadm -m discovery` or in PVE's storage scan — and
 *    nothing on the node says why. A create with an empty list is refused with
 *    that sentence (Save stays dead until an initiator is listed); "Add this
 *    node" inserts this node's own IQN, the one an operator is most likely to
 *    mean; an edit that removes the LAST ACL is allowed — mid-reconfigure — and
 *    the same sentence rides the job result as a warning.
 *  - **An image-file LUN cannot be resized in place.** Its size is fixed at
 *    creation, so a grow deletes and recreates the backstore, replaying the SAME
 *    unit serial and the SAME attributes and re-mapping at the same index. The
 *    Resize dialog states this rather than hiding it.
 *  - **PVE's `iscsi:` storage plugin has no CHAP field.** A CHAP-protected target
 *    cannot be consumed by a PVE storage without hand-editing
 *    /etc/iscsi/iscsid.conf on every PVE node. The auth section says so the
 *    moment auth is not "none".
 *  - **Thin reclaim on an image file depends on the initiator.** ANAS sets the
 *    correct target-side attributes; Linux's default discard path is rejected by
 *    LIO for fileio. The Add LUN summary says it plainly instead of promising
 *    "thin".
 *  - **A boot restore with a missing backing device reports SUCCESS.** systemd
 *    logs `Result=success` while the LUN silently vanishes; with a whole pool
 *    late the target comes up enabled with zero LUNs and an initiator logs in
 *    happily and sees nothing. `Repair` is fed by the saveconfig ⟷ configfs diff
 *    and is live only for a hole the daemon's verdict calls ready — the
 *    tooltip names every other hole with the daemon's own sentence. The replay
 *    carries the stored serial and attributes, so a repaired LUN is the same
 *    disk.
 *  - **"Not on this node right now" is not "somebody else's".** A LUN whose pool
 *    is exported reads `Unresolved`, not `Foreign`, and its target stays ANAS's —
 *    otherwise the hands-off badge would take away the very tools that fix it.
 *  - **A backup image that is not EXACTLY the size of the LUN is destructive.**
 *    Nothing below ANAS checks it: a larger image writes until the device is
 *    full and leaves the LUN half-overwritten, a smaller one succeeds and leaves
 *    stale bytes past its end. `Restore from backup…` shows both numbers and
 *    keeps the button dead until they are equal (story backup2.7).
 *  - **A restore takes the WHOLE TARGET offline, not one LUN.** LIO's enable
 *    flag lives on the target portal group, so every other LUN on that target is
 *    unreachable for the duration too. The confirm text says so — and if the
 *    restore fails part-way the target stays disabled, because serving half an
 *    image is worse than serving nothing.
 *
 * ---------------------------------------------------------------------------
 * DAEMON CONTRACT (docs/DESIGN.md "iSCSI — block storage")
 *
 *   GET  /v1/iscsi/targets  → { data: { installed, configfsPresent,
 *        saveconfigPresent, reason?, nodeInitiatorIqn?, targets: [ { iqn, name, ownership,
 *        ownershipReason, ownershipDetail, tpgTag, enabled, portals[], lunCount,
 *        aclCount, sessionCount, security{authentication, generateNodeAcls,
 *        demoModeDiscovery}, present, persisted, missingLunCount,
 *        portalsWithoutInterfaceCount } ] } }
 *   GET  /v1/iscsi/targets/:iqn → the same plus luns[], acls[], sessions[]
 *   POST /v1/iscsi/targets           { name, portals[], auth, acls[] } → 202
 *   PUT  /v1/iscsi/targets/:iqn      { portals?, acls?, auth? }        → 202
 *   POST /v1/iscsi/targets/:iqn/state { action:'enable'|'disable' }    → 202
 *   DELETE /v1/iscsi/targets/:iqn                                      → 202/409
 *   POST /v1/iscsi/targets/:iqn/luns { name, kind, backing, size?, blockSize? }
 *   PUT  /v1/iscsi/targets/:iqn/luns/:n { size?, writeBack? }          → 202/409
 *   DELETE /v1/iscsi/targets/:iqn/luns/:n[?destroyBacking=true]        → 202/409
 *   GET  /v1/iscsi/health   → { …envelope, missingLuns[], targetsServingNothing[],
 *        portalsWithoutInterface[], foreignChanges[], degraded, interfacesUnknown }
 *   POST /v1/iscsi/health/repair                                       → 202/409
 *        (cr.62: the GET is a pure read — a placeholder LUN is REPORTED in
 *        stubLuns[] and still served; Repair takes it offline before it plans)
 *
 *   backup2.7 — the whole-image restore lives on the LUN toolbar, because the
 *   LUN is the thing being restored:
 *   GET  /v1/backup/repos                → the two repository tiers
 *   GET  /v1/backup/repos/:name/groups?ns= → { groups: [ { group, snapshots: [
 *        { snapshot, backupTime, files: [ { filename, size } ] } ] } ] }
 *   POST /v1/backup/restore { kind:'image', repo, ns?, snapshot, archive,
 *        lun:{targetIqn, index} }                                     → 202/409
 *   The `snapshot` is ALWAYS the full `<type>/<id>/<RFC3339>`: a bare group path
 *   is not an error to the backup client, it silently restores the latest.
 *
 *   The LUN toolbar is BACKUP-AWARE on backup2.4's archive record:
 *   GET  /v1/backup/tasks          → { data: [ { task{ archives[{ name, path,
 *        kind?, lun? }], backupId }, lastRunResult, lastRunAt } ] } — read
 *   ONCE when the window opens (coverage is config, not volatile state; the
 *   session poll re-applies the badges from the cached answer). A task COVERS
 *   a LUN when an archive records its lun { targetIqn, index } — or, for a
 *   task written before backup2.4, when it is kind 'img' of the LUN's backing
 *   path — or (backup2.9) when its backup-id IS the LUN's identity:
 *   `lun-<this LUN's unit serial>`, the group the wizard derives for every new
 *   block task, durable across a rename or a re-point.
 *   FAIL-OPEN: a failed read shows no badge and gates nothing. The doors are
 *   the Backup menu's own (ANAS.backup.runTaskNow / .openEditTask /
 *   .openNewTask in 68-backup.js); "Create backup task…" opens the new-task
 *   wizard with the BLOCK panel already chosen and this LUN pre-selected
 *   (backup2.9 — the kind choice is skipped) — the same body a manual block
 *   pick in that same wizard sends.
 *
 *   THE CLEAR CONTRACT: on an ACL, every credential field means set / clear /
 *   keep by value / null / OMITTED. A blank password box sends NO key, so the
 *   stored secret stands (the mounts precedent). An untouched target edit sends
 *   an empty body and rewrites nothing.
 *
 *   Secrets are WRITE-ONLY. A response never carries one; the dialog shows
 *   "credentials set" state and an empty box.
 * ---------------------------------------------------------------------------
 *
 * Test hooks: view 'anas-view anas-view-iscsi'; grid 'anas-grid-iscsi'; toolbar
 * 'anas-btn-iscsi-refresh' / '-create' / '-edit' / '-toggle' / '-delete' /
 * '-luns' / '-repair'; target dialog 'anas-win-iscsi-target' with submit
 * 'anas-btn-iscsi-target-submit' (itemId 'submit', gated by the shared
 * ANAS.editGuard of 10-api.js whose note is '#guardNote'); its ACL editor is
 * '#aclsContainer' with '#aclAdd', '#aclAddNode' (inserts this node's own IQN,
 * disabled with a tooltip when the daemon reports none or predates the field),
 * per-row '#aclIqn' / '#aclRemove', and the empty-list note '#aclEmptyNote'; LUNs window 'anas-win-iscsi-luns' with
 * 'anas-btn-lun-add' / 'anas-btn-lun-resize' / 'anas-btn-lun-backup' /
 * 'anas-btn-lun-restore' /
 * 'anas-btn-lun-delete'; Add LUN dialog 'anas-win-iscsi-lun' with
 * the growth note '#lunKindNote' and 'anas-btn-iscsi-lun-submit'; Resize dialog
 * 'anas-win-iscsi-lun-resize' with
 * 'anas-btn-iscsi-lun-resize-submit'; Restore dialog 'anas-win-lun-restore' with
 * 'anas-fld-restore-repo' / '-ns' / '-group' / '-snapshot' / '-archive',
 * 'anas-btn-restore-load' and 'anas-btn-lun-restore-submit'.
 *
 * Plain ES5 to match PVE's compiled ExtJS bundle — no build step, no deps.
 * Fail-open everywhere: a broken view renders an error panel, never breaks PVE.
 */
(function () {
    'use strict';

    if (typeof window === 'undefined' || !window.ANAS || !window.ANAS.views) {
        return;
    }

    var ANAS = window.ANAS;

    // Sessions are the one live thing on this screen, and they only matter while
    // the LUNs window is open — so the poll is scoped to that window and gated on
    // visibility, never a background timer on the grid.
    var SESSION_POLL_MS = 5000;

    var SIZE_UNITS = [
        { value: 1048576, label: 'MiB' },
        { value: 1073741824, label: 'GiB' },
        { value: 1099511627776, label: 'TiB' }
    ];

    // The block sizes LIO accepts. The blank row means "send nothing" and LIO
    // applies its own 512 — and the choice is CREATE-ONLY: once the LUN is
    // mapped, `set attribute block_size=` is refused by the kernel.
    var BLOCK_SIZES = [
        { value: '', label: '512 bytes (LIO default)' },
        { value: 512, label: '512 bytes' },
        { value: 1024, label: '1 KiB' },
        { value: 2048, label: '2 KiB' },
        { value: 4096, label: '4 KiB' }
    ];

    var CHAP_MIN = 12;
    var CHAP_MAX = 16;

    function t(str) {
        return ANAS.t ? ANAS.t(str) : str;
    }

    function enc(s) {
        return ANAS.enc(s);
    }

    // cr3: the default ExtJS BoundList renders a row's displayField as RAW
    // HTML (settled in a browser on PVE 9.2), so every combo whose rows carry
    // pool, dataset, address or interface text from the node encodes its list.
    // A fresh object per combo: ExtJS merges listConfig into the list it makes.
    function encodedList() {
        return {
            tpl: '<tpl for="."><div class="x-boundlist-item">{label:htmlEncode}</div></tpl>'
        };
    }

    function fmtBytes(v) {
        try {
            return ANAS.formatBytes(v);
        } catch (e) {
            return '' + v;
        }
    }

    // A target is keyed by its IQN, URL-encoded into a single path segment.
    function encIqn(iqn) {
        return encodeURIComponent('' + (iqn == null ? '' : iqn));
    }

    function valOf(win, sel) {
        try {
            var f = win.down(sel);
            return f ? f.getValue() : undefined;
        } catch (e) {
            return undefined;
        }
    }

    function textOf(win, sel) {
        var v = valOf(win, sel);
        return ('' + (v === undefined || v === null ? '' : v)).trim();
    }

    // The change-independent read for a text field: what is IN THE BOX, not
    // whatever the field's committed value happens to hold. A paste writes the
    // box; whether the field's value pipeline has caught up is the field's
    // business, and a submit must not depend on it — the operator sees the box,
    // and the box is what gets sent. getRawValue() is the box in ExtJS;
    // getValue() is the fallback (for a plain textfield it is the same live
    // DOM read, so this is behaviour-neutral where the field is in sync and
    // box-faithful where it is not).
    function boxText(field) {
        try {
            if (field && typeof field.getRawValue === 'function') {
                return '' + (field.getRawValue() || '');
            }
        } catch (e) {
            // fall through to the committed value
        }
        try {
            return field ? ('' + (field.getValue() || '')) : '';
        } catch (e) {
            return '';
        }
    }

    // UTF-8 byte length — the CHAP range the daemon enforces is in BYTES, and a
    // 16-character non-ASCII secret is longer than an initiator's 16-byte field.
    function byteLength(s) {
        try {
            return unescape(encodeURIComponent('' + s)).length;
        } catch (e) {
            return ('' + s).length;
        }
    }

    function isArray(v) {
        try {
            return Object.prototype.toString.call(v) === '[object Array]';
        } catch (e) {
            return false;
        }
    }

    function getf(rec, key) {
        try {
            if (rec && typeof rec.get === 'function') {
                return rec.get(key);
            }
            return rec ? rec[key] : undefined;
        } catch (e) {
            return undefined;
        }
    }

    // ---- Renderers ---------------------------------------------------------

    function pill(cls, label, color, title) {
        return '<span class="' + enc(cls) + '" title="' + enc(title || '') + '"'
            + ' style="display:inline-block;padding:1px 9px;border-radius:9px;font-size:0.85em;'
            + 'color:' + color + ';background:color-mix(in srgb,' + color + ' 15%,transparent);">'
            + enc(label) + '</span>';
    }

    // The IQN is an identifier: never truncated, never decorated.
    function renderIqn(v) {
        var s = '' + (v == null ? '' : v);
        if (!s) {
            return '<span style="color:gray;">&mdash;</span>';
        }
        return '<span title="' + enc(s) + '" style="font-family:monospace;font-size:0.9em;">'
            + enc(s) + '</span>';
    }

    function renderName(v, meta, rec) {
        var s = '' + (v == null ? '' : v);
        if (!s) {
            // A foreign target has no ANAS name — say so rather than inventing one.
            return '<span style="color:gray;" title="'
                + enc(t('This target was not created by ANAS, so it has no ANAS name')) + '">&mdash;</span>';
        }
        return enc(s);
    }

    // Portals: address:port each, plus the honest "no interface carries this"
    // marker — the one thing LIO will never tell anyone.
    function renderPortals(v, meta, rec) {
        var list = isArray(v) ? v : [];
        if (!list.length) {
            return pill('anas-iscsi-portal-none', t('none'), 'var(--anas-warn,#b06a12)',
                t('A target with no portal listens nowhere'));
        }
        var parts = [];
        for (var i = 0; i < list.length; i++) {
            var p = list[i] || {};
            var addr = (p.family === 'inet6' ? '[' + p.address + ']' : p.address) + ':' + p.port;
            if (p.carriedByInterface === false) {
                parts.push('<span class="anas-iscsi-portal-orphan" title="'
                    + enc(t('No interface on this node carries this address. LIO binds it anyway, '
                        + 'reports it healthy, and will never tell you otherwise.'))
                    + '" style="color:var(--anas-warn,#b06a12);">'
                    + enc(addr) + ' <i class="fa fa-exclamation-triangle"></i></span>');
            } else {
                parts.push('<span class="anas-iscsi-portal">' + enc(addr) + '</span>');
            }
        }
        return parts.join(', ');
    }

    // A number with labeled context, never a bare digit in a column.
    function renderLunCount(v, meta, rec) {
        var n = Number(v) || 0;
        var missing = Number(getf(rec, 'missingLunCount')) || 0;
        var text = n + ' ' + (n === 1 ? t('LUN') : t('LUNs'));
        if (!missing) {
            return '<span class="anas-iscsi-luncount">' + enc(text) + '</span>';
        }
        return '<span class="anas-iscsi-luncount anas-iscsi-luncount-hole" style="color:var(--anas-danger,#c23b2c);" title="'
            + enc(t('The saved configuration has ' + missing + ' LUN(s) the kernel does not — a boot restore '
                + 'whose backing device was missing reports success and silently drops the LUN. '
                + 'Until that is healed, ANAS refuses every mutation on this node.'))
            + '">' + enc(text) + ' <i class="fa fa-exclamation-circle"></i> '
            + enc(missing + ' ' + t('missing')) + '</span>';
    }

    function renderSessions(v, meta, rec) {
        var n = Number(v) || 0;
        // cr3: a session the daemon could not read is UNKNOWN, never "0".
        if (getf(rec, 'sessionsUnknown') === true) {
            return pill('anas-iscsi-sessions anas-iscsi-sessions-unknown',
                (n ? n + '+ ' : '') + t('sessions — unknown'), 'var(--anas-warning,#b8860b)',
                t('The session state of an initiator could not be read; ANAS refuses changes that would drop a session until it reads back'));
        }
        if (!n) {
            return '<span style="color:gray;" title="' + enc(t('No initiator is logged in')) + '">'
                + enc('0 ' + t('sessions')) + '</span>';
        }
        return pill('anas-iscsi-sessions', n + ' ' + (n === 1 ? t('session') : t('sessions')),
            'var(--anas-accent,#3468c0)', t('Initiators logged in right now'));
    }

    // ---- cr3.lunrestore: the restore mark (the breadcrumb on the volume) ------
    //
    // The daemon's health read names every LUN whose volume carries a restore
    // mark (restoreMarks[]): a restore running onto it, one that did not
    // finish (a partial image), one whose size was not verified, or a mark that
    // could not be read. The rows say which; the sentence is the daemon's.

    // The states this page can render, ranked most telling first. Its OWN
    // keys double as the "known to this page" set (ANAS.knownEnum,
    // cr4.panels2 D-27): a cluster upgrades the panel in the browser and the
    // daemon on the node independently, so a state outside this list is a
    // newer daemon's value and renders as unknown, never as a known pill.
    var MARK_RANK = { 'in-progress': 4, interrupted: 3, unverified: 2, unreadable: 1 };

    /** The most telling mark row for a target (or one LUN of it), or null. */
    function restoreMarkFor(health, iqn, index) {
        var rows = (health && isArray(health.restoreMarks)) ? health.restoreMarks : [];
        var best = null;
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i] || {};
            if (r.targetIqn !== iqn || (index !== undefined && r.lunIndex !== index)) {
                continue;
            }
            if (!best || (MARK_RANK[r.state] || 0) > (MARK_RANK[best.state] || 0)) {
                best = r;
            }
        }
        return best;
    }

    /** The pill a mark renders as — label by state, the daemon's sentence as the tip. */
    function restoreMarkPill(m) {
        if (!m) {
            return '';
        }
        var detail = '' + (m.detail || '');
        // cr4.panels2 D-27: a state this page does not know (or does not
        // carry at all) renders as unknown — neutral, with the daemon's own
        // sentence as the tip — never as the red "Partial image" of a state
        // it does know.
        var state = ANAS.knownEnum(m.state, MARK_RANK);
        if (state === null) {
            return pill('anas-iscsi-restore anas-iscsi-restore-state-unknown', t('Unknown state'), 'var(--anas-muted,gray)', detail);
        }
        if (state === 'in-progress') {
            return pill('anas-iscsi-restore anas-iscsi-restore-running', t('Restore running'), 'var(--anas-accent,#3468c0)', detail);
        }
        if (state === 'unreadable') {
            return pill('anas-iscsi-restore anas-iscsi-restore-unknown', t('Restore mark unreadable'), 'var(--anas-warn,#c9820b)', detail);
        }
        if (state === 'unverified') {
            return pill('anas-iscsi-restore anas-iscsi-restore-unverified', t('Image not verified'), 'var(--anas-warn,#c9820b)', detail);
        }
        // 'interrupted' — the only state the ranking still holds.
        return pill('anas-iscsi-restore anas-iscsi-restore-partial', t('Partial image'), 'var(--anas-bad,#c62828)', detail);
    }

    /** Stamp each target row with its mark from the health read (both load orders). */
    function markTargetRows(grid) {
        var health = grid && grid.anasHealth;
        try {
            grid.getStore().each(function (r) {
                var m = restoreMarkFor(health, r.get('iqn'));
                if (m !== (r.get('restoreMark') || null)) {
                    r.set('restoreMark', m);
                    r.commit();
                }
            });
        } catch (e) {
            // a decoration must never break the grid
        }
        // The toolbar reads the mark too (Enable while a restore runs). A
        // decoration never breaks the caller: a grid that cannot answer is left.
        try {
            updateButtons(grid);
        } catch (e2) {
            // non-fatal
        }
    }

    // review2 (8): the State column shows BOTH facts — whether the target is
    // serving and what the restore mark says — because the critical case is
    // the two together: an ENABLED target whose LUN holds an image no restore
    // proved is serving it now.
    function renderEnabled(v, meta, rec) {
        var mark = rec && rec.get ? rec.get('restoreMark') : null;
        var state = v === true
            ? pill('anas-iscsi-state anas-iscsi-state-enabled', t('Enabled'), 'var(--anas-ok,#1f9c56)',
                t('Accepting logins'))
            : pill('anas-iscsi-state anas-iscsi-state-disabled', t('Disabled'), 'var(--anas-muted,gray)',
                t('Refusing new logins and hidden from discovery. The portal socket stays open and '
                    + 'an established session keeps running.'));
        return mark ? state + ' ' + restoreMarkPill(mark) : state;
    }

    function renderAuth(v, meta, rec) {
        var sec = getf(rec, 'security') || {};
        if (sec.authentication) {
            return pill('anas-iscsi-auth anas-iscsi-auth-chap', t('CHAP'), 'var(--anas-ok,#1f9c56)',
                t('CHAP is enforced; credentials live on each initiator ACL'));
        }
        return pill('anas-iscsi-auth anas-iscsi-auth-acl', t('ACL only'), 'var(--anas-muted,gray)',
            t('No CHAP. Only the listed initiator IQNs may log in — an IQN is asserted by the '
                + 'client, so this is a boundary, not proof of identity.'));
    }

    // The hands-off badge, the same idiom PVE-managed pools and mounts wear.
    function renderOwnership(v, meta, rec) {
        if (v === 'anas') {
            return '<span class="anas-iscsi-owner anas-iscsi-owner-anas">'
                + pill('anas-iscsi-owner-pill', 'ANAS', 'var(--anas-series-2,#7a3fb0)',
                    t('Created and managed by ANAS')) + '</span>';
        }
        var tip = ('' + (getf(rec, 'ownershipDetail') || t('Not managed by ANAS')));
        var badge = '';
        try {
            if (ANAS.gfx && typeof ANAS.gfx.badge === 'function') {
                badge = ANAS.gfx.badge('FOREIGN', { title: tip }) || '';
            }
        } catch (e) {
            badge = '';
        }
        if (!badge) {
            badge = '<span class="anas-gfx-badge" title="' + enc(tip) + '">' + enc('FOREIGN') + '</span>';
        }
        return '<span class="anas-iscsi-owner anas-iscsi-owner-foreign" title="' + enc(tip) + '">'
            + badge + '</span>';
    }

    // ---- Grid load ---------------------------------------------------------

    function gridOf(view) {
        try {
            return view ? view.down('#iscsiGrid') : null;
        } catch (e) {
            return null;
        }
    }

    function selectedTarget(grid) {
        var sel = grid ? grid.getSelection() : [];
        return (sel && sel.length) ? sel[0] : null;
    }

    function targetRow(tg) {
        tg = tg || {};
        return {
            iqn: tg.iqn,
            name: tg.name === undefined ? null : tg.name,
            ownership: tg.ownership || 'foreign',
            ownershipReason: tg.ownershipReason || '',
            ownershipDetail: tg.ownershipDetail || '',
            tpgTag: tg.tpgTag,
            enabled: tg.enabled === true,
            portals: isArray(tg.portals) ? tg.portals : [],
            lunCount: Number(tg.lunCount) || 0,
            aclCount: Number(tg.aclCount) || 0,
            sessionCount: Number(tg.sessionCount) || 0,
            sessionsUnknown: tg.sessionsUnknown === true,
            security: tg.security || {},
            present: tg.present !== false,
            persisted: tg.persisted !== false,
            missingLunCount: Number(tg.missingLunCount) || 0,
            portalsWithoutInterfaceCount: Number(tg.portalsWithoutInterfaceCount) || 0,
            raw: tg
        };
    }

    // "LIO is not installed" is a first-class state, not an error: most PVE nodes
    // serve no block storage. The panel renders the envelope's own reason and the
    // toolbar goes flat — installing the packages belongs to another story, so
    // this says what is missing and stops.
    function applyEnvelope(view, env) {
        var banner = view ? view.down('#iscsiEnvelope') : null;
        var grid = gridOf(view);
        var installed = !!(env && env.installed);
        try {
            if (banner) {
                if (installed) {
                    banner.setHidden(true);
                } else {
                    banner.setHidden(false);
                    banner.update('<div class="anas-iscsi-notinstalled" style="padding:6px 2px;">'
                        + '<i class="fa fa-info-circle"></i> '
                        + enc((env && env.reason) || t('The LIO iSCSI target stack is not present on this node.'))
                        + '</div>');
                }
            }
        } catch (e) {
            // non-fatal
        }
        if (!grid) {
            return;
        }
        var ids = ['iscsiCreate', 'iscsiEdit', 'iscsiToggle', 'iscsiDelete', 'iscsiLuns', 'iscsiRepair'];
        for (var i = 0; i < ids.length; i++) {
            setDisabled(grid, ids[i], true);
        }
        if (installed) {
            setDisabled(grid, 'iscsiCreate', false);
            btnSetTip(grid, 'iscsiCreate', '');
        } else {
            btnSetTip(grid, 'iscsiCreate', t('Install targetcli-fb and python3-rtslib-fb on this node first'));
        }
        grid.anasInstalled = installed;
    }

    // ---- Restore holes: the health read behind the Repair button -----------
    //
    // A boot restore whose backing device was missing exits 0 and systemd calls
    // it a success, so the ONLY way anyone learns a LUN vanished is this diff of
    // the saved configuration against what the kernel actually has. Whether
    // Repair can put a hole back — and if not, why — is the daemon's one
    // decision (`repair` on the hole); this page only reads it.

    // The states holeRepairVerdict decides (services/iscsi-hole.ts). Its keys
    // are also the "known to this page" set (ANAS.knownEnum): the daemon and
    // the panel upgrade independently, so a state outside them is a newer
    // daemon's value and is never read as ready.
    var REPAIR_STATES = {
        ready: 1,
        'foreign-target': 1,
        'target-hands-off': 1,
        'record-incomplete': 1,
        placeholder: 1,
        'backing-absent': 1,
        'backing-unreadable': 1,
        'backstore-live': 1,
        'device-served-elsewhere': 1,
        'restore-mark': 1
    };

    // Repair is offered only for the holes the daemon's verdict calls ready.
    // A hole it refuses is named with the daemon's own sentence in the
    // tooltip, never offered: an enabled button is a claim about the system.
    function repairableHoles(health) {
        var missing = (health && isArray(health.missingLuns)) ? health.missingLuns : [];
        var out = [];
        for (var i = 0; i < missing.length; i++) {
            var repair = missing[i] && missing[i].repair;
            if (repair && ANAS.knownEnum(repair.state, REPAIR_STATES) === 'ready') {
                out.push(missing[i]);
            }
        }
        return out;
    }

    // cr.62 (review L9): the health read no longer takes a placeholder LUN
    // offline — no GET acts. An ANAS-owned stub the read reports as still
    // served is Repair's to take down (the POST quarantines before it plans),
    // so it makes the button live on its own. A foreign target's stub is never
    // ANAS's to touch and does not count.
    function servedStubs(health) {
        var stubs = (health && isArray(health.stubLuns)) ? health.stubLuns : [];
        var out = [];
        for (var i = 0; i < stubs.length; i++) {
            // Only a placeholder the daemon says is zero-size is Repair's to
            // take offline. A full-size image on an unexpected mount is
            // reported only, and a size the read could not take is not known
            // to be zero — neither is an offer.
            if (stubs[i] && stubs[i].ownership === 'anas' && stubs[i].quarantined !== true && stubs[i].zeroSized === true) {
                out.push(stubs[i]);
            }
        }
        return out;
    }

    function applyHealth(view, health, readError) {
        var grid = gridOf(view);
        if (!grid) {
            return;
        }
        grid.anasHealth = health || null;
        markTargetRows(grid);
        if (grid.anasInstalled === false) {
            return;
        }
        var missing = (health && isArray(health.missingLuns)) ? health.missingLuns : [];
        var ready = repairableHoles(health);
        var stubs = servedStubs(health);
        setDisabled(grid, 'iscsiRepair', ready.length === 0 && stubs.length === 0);
        var tip;
        if (!health) {
            // cr3: a health read that FAILED is unknown — never "nothing to
            // repair, the live configuration matches the saved one".
            tip = t('The iSCSI health could not be read') + (readError ? ' (' + readError + ')' : '')
                + t(' — refresh to try again.');
        } else if (health.saveconfigUnreadable) {
            // cr3 (ISCSI-L15): the saved configuration itself is unreadable.
            tip = t('The saved iSCSI configuration cannot be read: ') + health.saveconfigUnreadable
                + t('. Restore the file (targetcli keeps copies in /etc/rtslib-fb-target/backup/); Repair has nothing to replay until then.');
        } else if (stubs.length) {
            tip = stubs.length + ' ' + (stubs.length === 1 ? t('LUN is') : t('LUNs are'))
                + ' ' + t('serving a placeholder, not your data. Repair takes it offline first (the saved record is kept), '
                    + 'then puts back whatever LUN has its storage again.');
        } else if (!missing.length) {
            tip = t('Nothing to repair — the live configuration matches the saved one.');
        } else {
            // Every hole Repair will not touch, in the daemon's own words: the
            // state it decided and the sentence that says what to do about it.
            var refused = [];
            for (var j = 0; j < missing.length; j++) {
                if (ready.indexOf(missing[j]) !== -1) {
                    continue;
                }
                var hole = missing[j] || {};
                var repair = hole.repair;
                var advice = (repair && repair.advice)
                    ? '' + repair.advice
                    : t('this node did not say whether Repair can put it back.');
                // The backing path is named beside the LUN: several of the
                // daemon's sentences speak of "that path".
                refused.push('LUN ' + hole.lunIndex + ' ' + t('of') + ' ' + hole.targetIqn
                    + (hole.backingPath ? ' (' + hole.backingPath + ')' : '') + ': ' + advice);
            }
            var refusedList = refused.join(' ');
            var readySentence = ready.length + ' ' + (ready.length === 1 ? t('LUN') : t('LUNs'))
                + ' ' + t('can be put back now.');
            if (!ready.length) {
                tip = (missing.length === 1
                    ? t('Repair cannot put back the missing LUN. ')
                    : t('Repair cannot put back any of the ') + missing.length + t(' missing LUNs. '))
                    + refusedList;
            } else if (!refused.length) {
                tip = readySentence;
            } else {
                tip = readySentence + ' ' + refused.length + ' '
                    + (refused.length === 1 ? t('other cannot be put back: ') : t('others cannot be put back: '))
                    + refusedList;
            }
        }
        btnSetTip(grid, 'iscsiRepair', tip);
    }

    function loadHealth(view, node) {
        var grid = gridOf(view);
        if (!grid || grid.destroyed || grid.destroying) {
            return;
        }
        ANAS.api.get(node, '/iscsi/health').then(function (res) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            applyHealth(view, (res && res.data) || null);
        }, function (err) {
            // Fail-open: no health read means no Repair button, never a broken
            // screen — and the button's tip says the read failed (cr3).
            if (!grid.destroyed && !grid.destroying) {
                applyHealth(view, null, ANAS.errText(err));
            }
        });
    }

    function repairHoles(view, node) {
        var grid = gridOf(view);
        var ready = repairableHoles(grid && grid.anasHealth);
        var stubs = servedStubs(grid && grid.anasHealth);
        if (!ready.length && !stubs.length) {
            return;
        }
        ANAS.runJob({
            node: node,
            method: 'post',
            path: '/iscsi/health/repair',
            body: {},
            view: view,
            failTitle: 'Repair failed',
            // What was put back is the task's own report; counting here would
            // claim an outcome before the job has run.
            successMsg: t('Repair finished'),
            onComplete: function () {
                loadTargets(view, node);
            },
            // cr.62: a refusal can follow a placeholder Repair DID take offline
            // (its storage is still absent), so the view re-reads either way.
            onFailed: function () {
                loadTargets(view, node);
            }
        });
    }

    function loadTargets(view, node, quiet, onDone) {
        var grid = gridOf(view);
        if (!grid || grid.destroyed || grid.destroying) {
            return;
        }
        // The view just (re)read the live config — any address cached for this
        // node may predate a portal/VIP created since, so the next dialog opens
        // on a fresh read instead (remediation U5).
        invalidateNodeAddresses(node);
        if (!quiet) {
            try {
                grid.setLoading(true);
            } catch (e) {
                // non-fatal
            }
        }
        var priorSel = selectedTarget(grid);
        var priorIqn = priorSel ? priorSel.get('iqn') : null;

        ANAS.api.get(node, '/iscsi/targets').then(function (res) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            if (!quiet) {
                try {
                    grid.setLoading(false);
                } catch (e) {
                    // non-fatal
                }
            }
            var env = (res && res.data) || {};
            var list = isArray(env.targets) ? env.targets : [];
            var rows = [];
            for (var i = 0; i < list.length; i++) {
                rows.push(targetRow(list[i]));
            }
            grid.anasReloading = true;
            try {
                grid.getStore().loadData(rows);
            } catch (e2) {
                ANAS.warn('iscsi grid load failed: ' + ANAS.errText(e2));
            }
            markTargetRows(grid);
            applyEnvelope(view, env);
            // This node's own initiator IQN for the target dialog's "Add this
            // node" button. `undefined` (an older daemon that does not send the
            // field) and `null` (open-iscsi not installed, file unreadable) are
            // kept distinct: both leave the button dead, and the button's
            // tooltip says which (version-skew ruling: absent field ⇒ today's
            // dialog, no error).
            grid.anasNodeInitiator = env.nodeInitiatorIqn === undefined ? undefined : (env.nodeInitiatorIqn || null);
            if (priorIqn) {
                try {
                    var idx = grid.getStore().findExact('iqn', priorIqn);
                    if (idx >= 0) {
                        grid.getSelectionModel().select(idx, false, true);
                    }
                } catch (eSel) {
                    // non-fatal
                }
            }
            grid.anasReloading = false;
            updateButtons(grid);
            // The saveconfig ⟷ configfs diff behind the Repair button. A second
            // read, deliberately: it is the only source for a hole systemd
            // reported as a success, and it must never delay or break the grid.
            if (env.installed) {
                loadHealth(view, node);
            }
            if (onDone) {
                onDone(env);
            }
        }, function (err) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            grid.anasReloading = false;
            if (!quiet) {
                try {
                    grid.setLoading(false);
                } catch (e) {
                    // non-fatal
                }
            }
            ANAS.warn('iscsi load failed: ' + ANAS.errText(err));
        });
    }

    ANAS.iscsi = ANAS.iscsi || {};
    ANAS.iscsi.reload = loadTargets;
    // Story iscsi.6 — pure helpers, exposed so the dialog-contract harness can
    // assert on them directly rather than through a rendered cell.
    ANAS.iscsi.portalAddressWarning = portalAddressWarning;
    ANAS.iscsi.backingOwner = backingOwner;
    // The UNIFIED restore dialog (68-backup.js) restores a new LUN onto the
    // SAME backing pickers the add-LUN door uses — a pool for a zvol, a dataset
    // or AHR pool for an image. One implementation, two doors.
    ANAS.iscsi.loadBackingChoices = loadBackingChoices;
    // THE in-place restore verdict (backup2.10 fix-up 2026-08-29): the dialog
    // applies it to the LUN it resolves, for EVERY door — the toolbar keeps
    // using this same function on its grid record. One source of truth.
    ANAS.iscsi.lunInPlace = lunInPlace;
    // cr3: the session renderers and the LUN window's backup menu, exposed for
    // the cr3 harness (pure: a value or a window stub in, HTML or items out).
    ANAS.iscsi.renderSessions = renderSessions;
    ANAS.iscsi.renderLunSessions = renderLunSessions;
    ANAS.iscsi.lunBackupMenuItems = lunBackupMenuItems;
    ANAS.iscsi.applyHealth = applyHealth;
    ANAS.iscsi.restoreMarkFor = restoreMarkFor;
    ANAS.iscsi.restoreMarkPill = restoreMarkPill;
    ANAS.iscsi.renderEnabled = renderEnabled;
    ANAS.iscsi.renderLunName = renderLunName;
    ANAS.iscsi.toggleTarget = toggleTarget;
    ANAS.iscsi.updateButtons = updateButtons;

    // ---- Toolbar state -----------------------------------------------------

    function setDisabled(grid, itemId, disabled) {
        try {
            var btn = grid.down('#' + itemId);
            if (btn) {
                btn.setDisabled(!!disabled);
            }
        } catch (e) {
            // non-fatal
        }
    }

    function btnSetTip(grid, itemId, msg) {
        try {
            var btn = grid.down('#' + itemId);
            if (btn) {
                // cr3: a tooltip is rendered as HTML by the QuickTip, and these
                // carry data (an ownership derivation names paths and IQNs).
                var tip = msg ? enc(msg) : '';
                btn.tooltip = tip;
                if (typeof btn.setTooltip === 'function') {
                    btn.setTooltip(tip);
                }
            }
        } catch (e) {
            // non-fatal
        }
    }

    // A foreign target is hands-off, exactly like a PVE-managed pool — and every
    // disabled control explains ITSELF, because a greyed button with no reason
    // reads as a bug rather than as a rule.
    function updateButtons(grid) {
        if (!grid) {
            return;
        }
        if (grid.anasInstalled === false) {
            return;
        }
        var rec = selectedTarget(grid);
        var has = !!rec;
        var foreign = has && rec.get('ownership') !== 'anas';
        var mutable = has && !foreign;

        // A target is deletable only when it is EMPTY and QUIET: the daemon
        // refuses a delete with live sessions (they drop, and the devices go
        // stale with no kernel message) and with any LUN (delete the LUNs
        // first, where destroyBacking is the per-LUN choice), both with no
        // confirm bypass — so the button says which to clear first instead of
        // promising a delete it would get refused for.
        var sess = has ? (Number(rec.get('sessionCount')) || 0) : 0;
        var luns = has ? (Number(rec.get('lunCount')) || 0) : 0;
        var sessUnknown = has && rec.get('sessionsUnknown') === true;
        var deleteWhy = sessUnknown
            ? t('The session state could not be read — refresh before deleting')
            : sess > 0
            ? (sess + (sess === 1 ? ' initiator connected' : ' initiators connected')
                + t(' — log them out first'))
            : (luns > 0
                ? t('Delete its ') + luns + (luns === 1 ? t(' LUN') : t(' LUNs')) + t(' first')
                : '');

        // review2 D (4a): a whole-image restore writing a LUN of a DISABLED
        // target — an image file's too — makes the daemon refuse Enable until
        // it ends; the button does not invite it. The daemon stays the
        // authority (its 409 says the same); this only says it first.
        var mark = has ? rec.get('restoreMark') : null;
        var markState = mark ? ANAS.knownEnum(mark.state, MARK_RANK) : null;
        var restoring = has && rec.get('enabled') !== true && markState === 'in-progress';
        // cr4.panels2 D-27: a mark in a state this page does not know gates
        // Enable exactly like an in-progress one — the page cannot tell what
        // that state allows, so it offers no verb and says to reload the page
        // and read the mark again. Only Enable: a target already enabled
        // keeps its Disable.
        var markUnknown = has && rec.get('enabled') !== true && !!mark && markState === null;
        setDisabled(grid, 'iscsiEdit', !mutable);
        setDisabled(grid, 'iscsiToggle', !mutable || restoring || markUnknown);
        setDisabled(grid, 'iscsiDelete', !mutable || deleteWhy !== '');
        // Looking at a foreign target's LUNs is READ — always allowed.
        setDisabled(grid, 'iscsiLuns', !has);

        var foreignTip = foreign
            ? (t('View only — ') + ('' + (rec.get('ownershipDetail') || t('this target is not managed by ANAS'))))
            : '';
        btnSetTip(grid, 'iscsiEdit', foreignTip);
        btnSetTip(grid, 'iscsiToggle', foreign ? foreignTip
            : (restoring
                ? t('A whole-image restore is writing a LUN of this target; Enable is refused until the restore ends')
                : (markUnknown
                    ? t('This restore mark carries a state') + ' (' + ('' + mark.state) + ') '
                        + t('this page does not know. Reload the page to read it.')
                    : '')));
        btnSetTip(grid, 'iscsiDelete', foreign ? foreignTip : deleteWhy);
        btnSetTip(grid, 'iscsiLuns', foreign ? t('Read-only: this target is not managed by ANAS') : '');

        try {
            var toggle = grid.down('#iscsiToggle');
            if (toggle) {
                var enabled = has && rec.get('enabled') === true;
                toggle.setText(enabled ? t('Disable') : t('Enable'));
                toggle.setIconCls(enabled ? 'fa fa-ban' : 'fa fa-check-circle-o');
            }
        } catch (e) {
            // non-fatal
        }
    }

    // ---- Node addresses (PVE's own API — Don't Build Undifferentiated Code) --
    //
    // The portal picker needs the addresses this node actually carries. PVE
    // already publishes them at /nodes/<node>/network on the same origin and the
    // same session, which is exactly where the SMB Details "how to connect"
    // strings get theirs — so this reads the same endpoint rather than adding a
    // second one. Cached per node, successes only: a failure is never cached
    // (one API blip must not silence the picker for the whole session), and the
    // entry is dropped on every iSCSI view reload (loadTargets) so a dialog
    // opened after a VIP is created reads the addresses that exist NOW, not the
    // ones that existed at page load (remediation U5).

    var netCache = {};

    function invalidateNodeAddresses(node) {
        try {
            delete netCache[node];
        } catch (e) {
            // non-fatal
        }
    }

    function summarizeAddresses(list) {
        var out = [];
        var seen = {};
        for (var i = 0; i < (list || []).length; i++) {
            var n = list[i] || {};
            if (n.address && n.active && !seen[n.address]) {
                seen[n.address] = 1;
                out.push({ address: n.address, iface: n.iface || '' });
            }
            if (n.address6 && n.active && !seen[n.address6]) {
                seen[n.address6] = 1;
                out.push({ address: n.address6, iface: n.iface || '' });
            }
        }
        return out;
    }

    function loadNodeAddresses(node, cb) {
        if (netCache[node]) {
            cb(netCache[node]);
            return;
        }
        try {
            Ext.Ajax.request({
                url: '/api2/json/nodes/' + encodeURIComponent(node) + '/network',
                method: 'GET',
                timeout: 8000,
                success: function (resp) {
                    var info = [];
                    try {
                        var body = Ext.decode(resp.responseText);
                        info = summarizeAddresses(body && body.data);
                    } catch (e) {
                        info = [];
                    }
                    netCache[node] = info;
                    cb(info);
                },
                failure: function () {
                    // NOT cached: a failed read degrades this one dialog to a
                    // free-text field, and the next dialog tries again.
                    cb([]);
                }
            });
        } catch (e) {
            cb([]);
        }
    }

    // ---- Create / Edit Target dialog ---------------------------------------

    // Row ids come from a monotonically increasing counter, NOT the row's
    // position: ExtJS container `items` is an ItemCollection keyed by itemId,
    // so a second row reusing a key silently REPLACES the first entry in the
    // collection while the first stays rendered in the DOM — the dialog shows
    // two rows and submits one (the fleet bug of 2026-08-28). A removed row
    // must not free its id for reuse either, which is why it is a counter and
    // not the (reusable) index.
    var aclRowSeq = 0;
    var portalRowSeq = 0;

    // The ACL editor is a small list of rows; each row carries an initiator IQN
    // and its four credential fields, plus the "credentials set" state the read
    // layer reports (a secret is never returned, so the box is always empty and
    // the LABEL is what tells the operator one is stored — or, when the read
    // itself failed (own.4(e)), that nothing about them is known).
    function aclRow(acl, index) {
        acl = acl || {};
        aclRowSeq += 1;
        return {
            xtype: 'fieldset',
            itemId: 'aclRow-' + aclRowSeq,
            cls: 'anas-iscsi-acl-row',
            anasRowKind: 'acl',
            title: t('Initiator') + ' ' + (index + 1),
            collapsible: false,
            margin: '0 0 6 0',
            padding: '6 8 6 8',
            layout: 'anchor',
            defaults: { anchor: '100%', labelWidth: 180 },
            anasStored: acl,
            items: [
                {
                    xtype: 'textfield',
                    itemId: 'aclIqn',
                    cls: 'anas-fld-acl-iqn',
                    fieldLabel: t('Initiator IQN'),
                    emptyText: 'iqn.1993-08.org.debian:01:0123456789ab',
                    value: acl.initiatorIqn || '',
                    listeners: {
                        // The create save-gate counts rows with an IQN, so it
                        // must re-evaluate as they gain and lose one.
                        change: function () {
                            try {
                                var form = this.up('#form');
                                var w = form && form.up ? form.up() : null;
                                if (w) {
                                    refreshAclsGate(w);
                                }
                            } catch (e) {
                                // non-fatal
                            }
                        }
                    }
                },
                {
                    xtype: 'textfield',
                    itemId: 'aclUserid',
                    cls: 'anas-fld-acl-userid',
                    fieldLabel: t('CHAP username'),
                    inputAttrTpl: ANAS.noAutofill.user.inputAttrTpl,
                    value: acl.chapUserid || ''
                },
                {
                    xtype: 'textfield',
                    itemId: 'aclSecret',
                    cls: 'anas-fld-acl-secret',
                    inputType: 'password',
                    inputAttrTpl: ANAS.noAutofill.secret.inputAttrTpl,
                    // own.4(e): `chapCredentialsSet: false` has two meanings
                    // now — nothing is set, or nothing could be READ. The
                    // second must never read as the first: the label says the
                    // value is unknown, not absent, and "leave blank to keep"
                    // stays the truth the submit honours (a blank box sends no
                    // key; the daemon keeps the stored value it could not read
                    // either, and refuses any edit that leans on it).
                    fieldLabel: acl.authUnreadable
                        ? t('CHAP secret (could not be read; leave blank to keep)')
                        : acl.chapCredentialsSet
                            ? t('CHAP secret (stored — leave blank to keep)')
                            : t('CHAP secret'),
                    emptyText: acl.chapCredentialsSet ? t('unchanged') : ''
                },
                {
                    xtype: 'textfield',
                    itemId: 'aclMutualUserid',
                    cls: 'anas-fld-acl-mutual-userid',
                    fieldLabel: t('Mutual CHAP username'),
                    inputAttrTpl: ANAS.noAutofill.user.inputAttrTpl,
                    value: acl.mutualUserid || ''
                },
                {
                    xtype: 'textfield',
                    itemId: 'aclMutualSecret',
                    cls: 'anas-fld-acl-mutual-secret',
                    inputType: 'password',
                    inputAttrTpl: ANAS.noAutofill.secret.inputAttrTpl,
                    fieldLabel: acl.authUnreadable
                        ? t('Mutual CHAP secret (could not be read; leave blank to keep)')
                        : acl.mutualCredentialsSet
                            ? t('Mutual CHAP secret (stored — leave blank to keep)')
                            : t('Mutual CHAP secret'),
                    emptyText: acl.mutualCredentialsSet ? t('unchanged') : ''
                },
                {
                    xtype: 'button',
                    itemId: 'aclRemove',
                    cls: 'anas-btn-acl-remove',
                    text: t('Remove this initiator'),
                    iconCls: 'fa fa-trash',
                    margin: '4 0 0 0',
                    handler: function (btn) {
                        try {
                            // By the ROW MARKER, not an itemId: the ids are
                            // unique per row and must never be what a handler
                            // resolves by (first match would be the first row).
                            var row = btn.up('[anasRowKind=acl]');
                            var cont = row && row.up('#aclsContainer');
                            if (cont && row) {
                                cont.remove(row);
                            }
                            var form = row ? row.up('#form') : null;
                            var w = form && form.up ? form.up() : null;
                            if (w) {
                                refreshAclsGate(w);
                            }
                        } catch (e) {
                            ANAS.warn('acl row remove failed: ' + ANAS.errText(e));
                        }
                    }
                }
            ]
        };
    }

    function portalRow(portal) {
        portal = portal || {};
        portalRowSeq += 1;
        return {
            xtype: 'fieldcontainer',
            itemId: 'portalRow-' + portalRowSeq,
            cls: 'anas-iscsi-portal-row',
            anasRowKind: 'portal',
            layout: 'hbox',
            margin: '0 0 4 0',
            items: [
                {
                    xtype: 'combobox',
                    itemId: 'portalAddress',
                    cls: 'anas-fld-portal-address',
                    flex: 1,
                    fieldLabel: t('Address'),
                    labelWidth: 120,
                    // Editable on purpose: an address that is about to exist is a
                    // legitimate thing to configure, and the store may be empty
                    // when PVE's network API could not be read.
                    editable: true,
                    queryMode: 'local',
                    displayField: 'label',
                    valueField: 'address',
                    listConfig: encodedList(),
                    value: portal.address || ''
                },
                {
                    xtype: 'numberfield',
                    itemId: 'portalPort',
                    cls: 'anas-fld-portal-port',
                    width: 150,
                    margin: '0 0 0 8',
                    fieldLabel: t('Port'),
                    labelWidth: 40,
                    minValue: 1,
                    maxValue: 65535,
                    value: portal.port || 3260
                },
                {
                    xtype: 'button',
                    itemId: 'portalRemove',
                    cls: 'anas-btn-portal-remove',
                    text: t('Remove'),
                    iconCls: 'fa fa-trash',
                    margin: '0 0 0 8',
                    handler: function (btn) {
                        try {
                            var row = btn.up('[anasRowKind=portal]');
                            var cont = row && row.up('#portalsContainer');
                            if (cont && row) {
                                cont.remove(row);
                            }
                        } catch (e) {
                            ANAS.warn('portal row remove failed: ' + ANAS.errText(e));
                        }
                    }
                }
            ]
        };
    }

    /**
     * The rows of one container: its items filtered by the row marker
     * (anasRowKind). The read is by marker, never by itemId — row ids are
     * unique per row and must stay unresolvable by name (the first-match
     * hazard), and a stray non-row component in the container can never be
     * read as a row.
     */
    function rowsOf(win, containerId, kind) {
        try {
            var cont = win.down('#' + containerId);
            if (!cont) {
                return [];
            }
            var all = cont.items.getRange();
            var out = [];
            for (var i = 0; i < all.length; i++) {
                if (all[i].anasRowKind === kind) {
                    out.push(all[i]);
                }
            }
            return out;
        } catch (e) {
            return [];
        }
    }

    /**
     * Open the Create / Edit Target dialog.
     *
     * `detail` is the FULL target detail (from GET /iscsi/targets/:iqn) on an
     * edit, or null on a create. Pre-fill reflects the entry exactly, never field
     * defaults: that is what makes an untouched edit send nothing.
     */
    function openTargetDialog(view, node, detail) {
        var isEdit = !!detail;
        var win;
        // This node's own initiator IQN, cached on the grid by the last list
        // read. `undefined` (an older daemon that does not send the field) and
        // `null` (open-iscsi not installed, file unreadable) both leave the
        // button dead — with a tooltip saying which.
        var grid0 = gridOf(view);
        var nodeIqnRaw = grid0 ? grid0.anasNodeInitiator : undefined;
        var nodeIqn = nodeIqnRaw || null;
        var storedAcls = (detail && isArray(detail.acls)) ? detail.acls : [];
        var storedPortals = (detail && isArray(detail.portals)) ? detail.portals : [];
        var storedAuth = detail
            ? (detail.security && detail.security.authentication
                ? (storedAcls.some(function (a) { return a.mutualCredentialsSet; }) ? 'mutual-chap' : 'chap')
                : 'none')
            : 'none';

        var portalItems = [];
        var i;
        if (isEdit) {
            for (i = 0; i < storedPortals.length; i++) {
                portalItems.push(portalRow(storedPortals[i]));
            }
        } else {
            portalItems.push(portalRow({}));
        }
        var aclItems = [];
        for (i = 0; i < storedAcls.length; i++) {
            aclItems.push(aclRow(storedAcls[i], i));
        }

        try {
            win = Ext.create('Ext.window.Window', {
                cls: 'anas-win-iscsi-target',
                // cr3: a window title is HTML — every data value in it is encoded.
                title: isEdit ? (t('Edit iSCSI Target') + ': ' + enc(detail.name || detail.iqn)) : t('Create iSCSI Target'),
                modal: true,
                width: 720,
                maxHeight: 720,
                scrollable: true,
                layout: 'fit',
                anasEdit: isEdit,
                anasDetail: detail || null,
                items: [{
                    xtype: 'form',
                    itemId: 'form',
                    bodyPadding: 12,
                    border: false,
                    scrollable: true,
                    defaults: { anchor: '100%', labelWidth: 180 },
                    items: [
                        // The shared save gate's note (10-api.js): a create
                        // with zero ACLs blocks Save here, in the operator's
                        // words.
                        ANAS.editGuard.noteCfg(),
                        // --- identity -----------------------------------------
                        (isEdit
                            ? {
                                xtype: 'displayfield',
                                itemId: 'iqn',
                                cls: 'anas-fld-iscsi-iqn',
                                fieldLabel: t('IQN'),
                                value: enc(detail.iqn)
                            }
                            : {
                                xtype: 'textfield',
                                itemId: 'name',
                                cls: 'anas-fld-iscsi-name',
                                fieldLabel: t('Target name'),
                                allowBlank: false,
                                emptyText: 'vmstore',
                                value: ''
                            }),
                        {
                            xtype: 'component',
                            margin: '0 0 8 0',
                            style: 'color:gray;font-size:11px;',
                            html: enc(isEdit
                                ? t('The IQN is this target\'s identity for life. LIO has no rename — '
                                    + 'a different name means a different target, and every initiator '
                                    + 'configured against this one would have to be repointed.')
                                : t('ANAS generates the IQN from this name. It cannot be changed afterwards: '
                                    + 'LIO has no rename, so a "rename" is a new target.'))
                        },

                        // --- portals ------------------------------------------
                        {
                            xtype: 'fieldset',
                            title: t('Portals'),
                            padding: '6 8 6 8',
                            layout: 'anchor',
                            defaults: { anchor: '100%' },
                            items: [
                                {
                                    xtype: 'container',
                                    itemId: 'portalsContainer',
                                    layout: 'anchor',
                                    defaults: { anchor: '100%' },
                                    items: portalItems
                                },
                                {
                                    xtype: 'button',
                                    itemId: 'portalAdd',
                                    cls: 'anas-btn-portal-add',
                                    text: t('Add portal'),
                                    iconCls: 'fa fa-plus',
                                    margin: '4 0 0 0',
                                    handler: function (btn) {
                                        try {
                                            var cont = btn.up('#form').down('#portalsContainer');
                                            var added = cont.add(portalRow({}));
                                            applyAddressStore(btn.up('#form').up(), added);
                                        } catch (e) {
                                            ANAS.warn('portal add failed: ' + ANAS.errText(e));
                                        }
                                    }
                                },
                                {
                                    xtype: 'component',
                                    itemId: 'portalHint',
                                    margin: '4 0 0 0',
                                    style: 'color:gray;font-size:11px;',
                                    html: enc(t('A portal binds one address on this node. The wildcard is refused '
                                        + 'on purpose — an iSCSI target reachable on every interface is exposure '
                                        + 'nobody asked for. LIO will happily bind an address no interface carries, '
                                        + 'report it healthy and never say otherwise, so pick from the list where you can.'))
                                }
                            ]
                        },

                        // --- auth ---------------------------------------------
                        {
                            xtype: 'fieldset',
                            title: t('Authentication'),
                            padding: '6 8 6 8',
                            layout: 'anchor',
                            defaults: { anchor: '100%', labelWidth: 180 },
                            items: [
                                {
                                    xtype: 'radiogroup',
                                    itemId: 'authGroup',
                                    cls: 'anas-fld-iscsi-auth',
                                    fieldLabel: t('Mode'),
                                    columns: 1,
                                    vertical: true,
                                    items: [
                                        { boxLabel: t('ACL only (no CHAP)'), name: 'authMode', inputValue: 'none', checked: storedAuth === 'none' },
                                        { boxLabel: t('CHAP — the initiator proves itself to the target'), name: 'authMode', inputValue: 'chap', checked: storedAuth === 'chap' },
                                        { boxLabel: t('Mutual CHAP — both directions'), name: 'authMode', inputValue: 'mutual-chap', checked: storedAuth === 'mutual-chap' }
                                    ],
                                    listeners: {
                                        change: function (grp) {
                                            try {
                                                updateAuthNotes(grp.up('#form'));
                                            } catch (e) {
                                                // non-fatal
                                            }
                                        }
                                    }
                                },
                                {
                                    xtype: 'component',
                                    itemId: 'pveChapNote',
                                    cls: 'anas-iscsi-pve-chap-note',
                                    hidden: storedAuth === 'none',
                                    margin: '4 0 0 0',
                                    style: 'color:var(--anas-warn,#b06a12);font-size:11px;',
                                    html: enc(t('PVE\'s iscsi: storage plugin has no CHAP field. A PVE host that should '
                                        + 'consume this target needs /etc/iscsi/iscsid.conf hand-edited on every node — '
                                        + 'or leave this on "ACL only" and let the initiator IQN list be the boundary.'))
                                },
                                {
                                    xtype: 'component',
                                    itemId: 'chapLengthNote',
                                    hidden: storedAuth === 'none',
                                    margin: '4 0 0 0',
                                    style: 'color:gray;font-size:11px;',
                                    html: enc(t('A CHAP secret must be ' + CHAP_MIN + '–' + CHAP_MAX + ' bytes. LIO itself accepts '
                                        + 'a one-character secret without complaint; initiators do not, and a rejected '
                                        + 'login looks identical to a wrong password.'))
                                }
                            ]
                        },

                        // --- ACLs ---------------------------------------------
                        {
                            xtype: 'fieldset',
                            title: t('Initiator ACLs'),
                            padding: '6 8 6 8',
                            layout: 'anchor',
                            defaults: { anchor: '100%' },
                            items: [
                                {
                                    xtype: 'container',
                                    itemId: 'aclsContainer',
                                    layout: 'anchor',
                                    defaults: { anchor: '100%' },
                                    items: aclItems
                                },
                                {
                                    xtype: 'button',
                                    itemId: 'aclAdd',
                                    cls: 'anas-btn-acl-add',
                                    text: t('Add initiator'),
                                    iconCls: 'fa fa-plus',
                                    margin: '4 0 0 0',
                                    handler: function (btn) {
                                        try {
                                            var form = btn.up('#form');
                                            var cont = form.down('#aclsContainer');
                                            cont.add(aclRow({}, cont.items.getCount()));
                                            var w = form.up ? form.up() : null;
                                            if (w) {
                                                refreshAclsGate(w);
                                            }
                                        } catch (e) {
                                            ANAS.warn('acl add failed: ' + ANAS.errText(e));
                                        }
                                    }
                                },
                                {
                                    // This node is an ordinary initiator, and its
                                    // own IQN is the one an operator is most
                                    // likely to mean. Dead (not hidden — a greyed
                                    // control that explains itself reads as a
                                    // rule) when the daemon reports no value or
                                    // predates the field; the tooltip says which.
                                    xtype: 'button',
                                    itemId: 'aclAddNode',
                                    cls: 'anas-btn-acl-add-node',
                                    text: t('Add this node'),
                                    iconCls: 'fa fa-server',
                                    margin: '4 0 0 0',
                                    disabled: !nodeIqn,
                                    tooltip: nodeIqn
                                        ? ''
                                        : (nodeIqnRaw === undefined
                                            ? t('This daemon does not report this node\'s own initiator IQN (it predates the field) — use Add initiator and type it in')
                                            : t('This node\'s own initiator IQN could not be read (/etc/iscsi/initiatorname.iscsi is missing or unreadable) — use Add initiator and type it in')),
                                    handler: function (btn) {
                                        try {
                                            var form = btn.up('#form');
                                            var cont = form.down('#aclsContainer');
                                            cont.add(aclRow({ initiatorIqn: nodeIqn }, cont.items.getCount()));
                                            var w = form.up ? form.up() : null;
                                            if (w) {
                                                refreshAclsGate(w);
                                            }
                                        } catch (e) {
                                            ANAS.warn('acl add-node failed: ' + ANAS.errText(e));
                                        }
                                    }
                                },
                                {
                                    // The two sentences the operator asked to be
                                    // said near the buttons: the list is the door
                                    // (discovery is closed to everyone else), and
                                    // the key is not per-LUN (a listed initiator
                                    // sees the whole target, not a subset).
                                    xtype: 'component',
                                    margin: '4 0 0 0',
                                    style: 'color:gray;font-size:11px;',
                                    html: enc(t('Initiators must be listed here before they can discover this target — '
                                        + 'discovery is closed to unknown initiators.'))
                                },
                                {
                                    xtype: 'component',
                                    margin: '0 0 0 0',
                                    style: 'color:gray;font-size:11px;',
                                    html: enc(t('Every initiator listed sees all of this target\'s LUNs.'))
                                },
                                {
                                    // Shown whenever the list is empty (create OR
                                    // an edit of a target that already has none):
                                    // the same sentence the daemon says.
                                    xtype: 'component',
                                    itemId: 'aclEmptyNote',
                                    cls: 'anas-iscsi-acl-empty-note',
                                    hidden: aclItems.length > 0,
                                    margin: '4 0 0 0',
                                    style: 'color:var(--anas-warn,#b06a12);font-size:11px;',
                                    html: ''
                                },
                                {
                                    xtype: 'component',
                                    margin: '4 0 0 0',
                                    style: 'color:gray;font-size:11px;',
                                    html: enc(t('Only the listed initiators may log in — LIO\'s demo mode, which would '
                                        + 'generate an ACL for anyone who asks, is never enabled. Removing an initiator '
                                        + 'drops its session immediately and destroys its CHAP credentials.'))
                                }
                            ]
                        }
                    ]
                }],
                buttons: [
                    {
                        text: t('Cancel'),
                        handler: function () {
                            win.close();
                        }
                    },
                    {
                        text: isEdit ? t('Save') : t('Create'),
                        cls: 'anas-btn-iscsi-target-submit',
                        // itemId 'submit': the shared ANAS.editGuard (10-api.js)
                        // mirrors its block state onto this button and the
                        // #guardNote above it.
                        itemId: 'submit',
                        handler: function () {
                            try {
                                submitTarget(win, view, node, detail);
                            } catch (e) {
                                ANAS.warn('iscsi target submit failed: ' + ANAS.errText(e));
                            }
                        }
                    }
                ]
            });
        } catch (e) {
            ANAS.warn('iscsi target window failed: ' + ANAS.errText(e));
            return;
        }

        // The address picker is filled asynchronously; the field works either way.
        loadNodeAddresses(node, function (addresses) {
            if (win.destroyed || win.destroying) {
                return;
            }
            win.anasAddresses = addresses;
            var rows = rowsOf(win, 'portalsContainer', 'portal');
            for (var k = 0; k < rows.length; k++) {
                applyAddressStore(win, rows[k]);
            }
        });

        // The "Add this node" value and the ACL editor's starting state (a
        // create opens empty, so the gate and the note start in their empty
        // state; an edit opens on whatever is stored).
        win.anasNodeInitiator = nodeIqn;
        refreshAclsGate(win);

        win.show();
        return win;
    }

    /**
     * Story iscsi.6 — the picker warns when the chosen address is not one this
     * node currently carries.
     *
     * LIO binds a portal to an address that does not exist, reports [OK], keeps
     * it across an interface deletion AND a service restart, and never writes a
     * single log line (GT-24). Nothing downstream will ever tell the operator.
     * The picker is the first and cheapest place to say it.
     *
     * A WARNING, never a block, for two reasons: an address that is about to
     * exist (a VLAN being built, a VIP that fails over) is a legitimate thing to
     * configure, and an EMPTY address list means PVE's network API could not be
     * read — in which case saying "no interface carries this" would be a lie.
     * Empty list ⇒ silence.
     *
     * Returns the warning sentence, or '' when there is nothing to say. Pure, so
     * the dialog-contract harness can assert on it directly.
     */
    function portalAddressWarning(addresses, address) {
        var addr = ('' + (address == null ? '' : address)).trim();
        var list = isArray(addresses) ? addresses : [];
        if (!addr || list.length === 0) {
            return '';
        }
        for (var i = 0; i < list.length; i++) {
            var known = '' + ((list[i] && list[i].address) || list[i] || '');
            if (known.toLowerCase() === addr.toLowerCase()) {
                return '';
            }
        }
        return t('No interface on this node currently carries ') + addr
            + t('. LIO will bind the portal anyway, report it as healthy, and never '
                + 'tell you it is unreachable — check the address, or create it first.');
    }

    // Attach the warning to one portal-address field (and evaluate it now).
    // Fail-open at every step: an explanation must never break a dialog.
    function applyPortalAddressWarning(win, field) {
        try {
            if (!field) {
                return;
            }
            var msg = portalAddressWarning((win && win.anasAddresses) || [],
                typeof field.getValue === 'function' ? field.getValue() : '');
            field.anasAddressWarning = msg;
            if (typeof field.setTooltip === 'function') {
                // cr3: the message carries the typed address — encoded for the tip.
                field.setTooltip(msg ? enc(msg) : '');
            }
            if (typeof field.setFieldStyle === 'function') {
                field.setFieldStyle(msg ? 'background-color:#fff8e1;' : '');
            }
        } catch (e) {
            // non-fatal
        }
    }

    function applyAddressStore(win, row) {
        try {
            var list = (win && win.anasAddresses) || [];
            var field = row && row.down ? row.down('#portalAddress') : null;
            if (!field || typeof field.setStore !== 'function') {
                return;
            }
            var data = [];
            for (var i = 0; i < list.length; i++) {
                data.push({
                    address: list[i].address,
                    label: list[i].address + (list[i].iface ? ' (' + list[i].iface + ')' : '')
                });
            }
            field.setStore(Ext.create('Ext.data.Store', { fields: ['address', 'label'], data: data }));
            // Story iscsi.6: evaluate the "no interface carries this" warning
            // now (a pre-filled edit) and on every later change.
            applyPortalAddressWarning(win, field);
            try {
                if (typeof field.on === 'function' && !field.anasAddressWarningWired) {
                    field.anasAddressWarningWired = true;
                    field.on('change', function () {
                        applyPortalAddressWarning(win, field);
                    });
                }
            } catch (eW) {
                // non-fatal
            }
        } catch (e) {
            // non-fatal — the field stays free-text
        }
    }

    function updateAuthNotes(form) {
        var mode = authModeOf(form);
        try {
            form.down('#pveChapNote').setHidden(mode === 'none');
            form.down('#chapLengthNote').setHidden(mode === 'none');
        } catch (e) {
            // non-fatal
        }
    }

    // The radiogroup is the ONE source of truth for the auth mode — a hidden
    // mirror is a Text-class field, so a mirrored value comes back as a string
    // and every save reads the same mode.
    function authModeOf(scope) {
        try {
            var g = scope.down('#authGroup');
            var v = g && g.getValue();
            var mode = v && v.authMode;
            return (mode === 'chap' || mode === 'mutual-chap') ? mode : 'none';
        } catch (e) {
            return 'none';
        }
    }

    /** Read the portal rows into the request array. */
    function readPortals(win) {
        var rows = rowsOf(win, 'portalsContainer', 'portal');
        var out = [];
        for (var i = 0; i < rows.length; i++) {
            var address = ('' + (rows[i].down('#portalAddress').getValue() || '')).trim();
            if (!address) {
                continue;
            }
            var port = parseInt(rows[i].down('#portalPort').getValue(), 10);
            out.push({ address: address, port: (isNaN(port) || port < 1) ? 3260 : port });
        }
        return out;
    }

    /**
     * Read the ACL rows under the clear contract.
     *
     * A credential field that the operator LEFT BLANK on an ACL that already has
     * one sends NO key at all: omitted means keep, and that is what lets an edit
     * touch a portal without re-typing every secret. A field that was blanked on
     * an ACL that HAD a value sends null, which clears it.
     */
    function readAcls(win) {
        var rows = rowsOf(win, 'aclsContainer', 'acl');
        var out = [];
        for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            // boxText, not getValue: the row is visible in the dialog, and what
            // is in its boxes is what gets sent — the submit must not depend on
            // the field's committed state having caught up with the paste.
            var iqn = boxText(row.down('#aclIqn')).trim();
            if (!iqn) {
                continue;
            }
            var stored = row.anasStored || {};
            var acl = { initiatorIqn: iqn };

            applyClearContract(acl, 'chapUserid',
                boxText(row.down('#aclUserid')).trim(), stored.chapUserid || '');
            applyClearContract(acl, 'mutualUserid',
                boxText(row.down('#aclMutualUserid')).trim(), stored.mutualUserid || '');

            // A secret is WRITE-ONLY, so the box is always empty when the dialog
            // opens. Blank therefore cannot mean "clear" — it means "keep", the
            // mounts precedent. Clearing a stored secret is done by clearing its
            // USERNAME, which the daemon reads as "this ACL has no CHAP".
            var secret = boxText(row.down('#aclSecret'));
            if (secret) {
                acl.chapSecret = secret;
            } else if (stored.chapCredentialsSet && !acl.chapUserid && acl.chapUserid !== undefined) {
                acl.chapSecret = null;
            }
            var mutual = boxText(row.down('#aclMutualSecret'));
            if (mutual) {
                acl.mutualSecret = mutual;
            } else if (stored.mutualCredentialsSet && !acl.mutualUserid && acl.mutualUserid !== undefined) {
                acl.mutualSecret = null;
            }
            out.push(acl);
        }
        return out;
    }

    // value / null / omitted = set / clear / keep, for one text field.
    function applyClearContract(target, key, current, stored) {
        if (current === stored) {
            return; // untouched — omit, so the daemon keeps what it has
        }
        target[key] = current === '' ? null : current;
    }

    // The 12–16 byte rule, said EARLY. The daemon enforces it too (Principle 14
    // — the API is the authority); this is the same refusal said before the
    // round trip, because LIO itself accepts a one-character secret and the
    // resulting login failure is indistinguishable from a wrong password.
    function validateAcls(acls) {
        for (var i = 0; i < acls.length; i++) {
            var a = acls[i];
            if (a.chapSecret && (byteLength(a.chapSecret) < CHAP_MIN || byteLength(a.chapSecret) > CHAP_MAX)) {
                return t('The CHAP secret for') + ' ' + a.initiatorIqn + ' ' + t('must be')
                    + ' ' + CHAP_MIN + '–' + CHAP_MAX + ' ' + t('bytes.');
            }
            if (a.mutualSecret && (byteLength(a.mutualSecret) < CHAP_MIN || byteLength(a.mutualSecret) > CHAP_MAX)) {
                return t('The mutual CHAP secret for') + ' ' + a.initiatorIqn + ' ' + t('must be')
                    + ' ' + CHAP_MIN + '–' + CHAP_MAX + ' ' + t('bytes.');
            }
        }
        return null;
    }

    // The sentence the daemon says when a target has no initiator ACLs — the
    // UI carries the same words in two places (the static note under the ACL
    // editor and the shared save gate) because "guide, don't just warn":
    // discovery is closed to anyone not listed, so an unlisted target is
    // invisible to everyone, including this node itself.
    function emptyAclsNote(nodeIqn) {
        var s = t('A target needs at least one initiator ACL — discovery is closed to initiators not listed here (demo mode is off), ')
            + t('so a target with no ACLs is invisible to everyone; add the initiator IQN of each host that should see it');
        if (nodeIqn) {
            s += t(' (this node\'s own is ') + enc(nodeIqn) + t(')');
        }
        return s;
    }

    // The static note under the ACL editor: the same sentence, shown whenever
    // the list is empty — on a create AND on an edit of a target that already
    // has no ACLs (a state worth saying out loud in its own right).
    function updateAclsNote(win, n) {
        try {
            var note = win.down('#aclEmptyNote');
            if (!note) {
                return;
            }
            note.setHidden(n > 0);
            note.setHtml(n > 0 ? '' : '<span style="color:var(--anas-warn,#b06a12);font-size:11px;">'
                + enc(emptyAclsNote(win.anasNodeInitiator || null)) + '</span>');
        } catch (e) {
            // non-fatal — a note must never break the dialog
        }
    }

    /**
     * The ONE evaluator for the ACL editor's state: how many rows carry an
     * IQN, the static note's visibility, and — on a CREATE only — the shared
     * save gate (ANAS.editGuard in 10-api.js). The gate is create-only: an edit
     * may legitimately end up with zero ACLs (the operator is mid-reconfigure)
     * and the daemon carries the sentence as a warning on the job result
     * instead of refusing.
     */
    function refreshAclsGate(win) {
        if (!win || win.destroyed || !ANAS.editGuard) {
            return;
        }
        var rows = rowsOf(win, 'aclsContainer', 'acl');
        var n = 0;
        for (var i = 0; i < rows.length; i++) {
            try {
                // boxText: the gate must count what is in the box, by the same
                // change-independent read the submit uses — or the button could
                // say "ready" for a row the submit would drop (or vice versa).
                var f = rows[i].down('#aclIqn');
                if (f && boxText(f).trim()) {
                    n++;
                }
            } catch (e) {
                // non-fatal
            }
        }
        updateAclsNote(win, n);
        if (win.anasEdit) {
            ANAS.editGuard.unblock(win, 'acls');
            return;
        }
        if (n === 0) {
            ANAS.editGuard.block(win, 'acls', emptyAclsNote(win.anasNodeInitiator || null));
        } else {
            ANAS.editGuard.unblock(win, 'acls');
        }
    }

    function submitTarget(win, view, node, detail) {
        var isEdit = !!detail;
        var portals = readPortals(win);
        if (!portals.length) {
            ANAS.alertMsg('Invalid input', t('A target needs at least one portal.'));
            return;
        }
        var mode = authModeOf(win);
        var acls = readAcls(win);
        // A create with no initiator listed is refused by the daemon with the
        // discovery sentence; the dialog says it up front and keeps the button
        // dead until an ACL exists. The handler re-checks because the button's
        // disabled state is cosmetic, not contractual.
        if (!isEdit) {
            if (acls.length === 0) {
                ANAS.editGuard.block(win, 'acls', emptyAclsNote(win.anasNodeInitiator || null));
                return;
            }
            ANAS.editGuard.unblock(win, 'acls');
        }
        var problem = validateAcls(acls);
        if (problem) {
            ANAS.alertMsg('Invalid input', problem);
            return;
        }

        if (!isEdit) {
            var name = textOf(win, '#name');
            if (!name) {
                ANAS.alertMsg('Invalid input', t('Enter a target name.'));
                return;
            }
            ANAS.runJob({
                node: node,
                method: 'post',
                path: '/iscsi/targets',
                body: { name: name, portals: portals, auth: mode, acls: acls },
                view: win,
                failTitle: 'Create failed',
                successMsg: t('iSCSI target created') + ': ' + name,
                onComplete: function () {
                    if (!win.destroyed && !win.destroying) {
                        win.close();
                    }
                    loadTargets(view, node);
                }
            });
            return;
        }

        // An EDIT sends only what changed. An untouched dialog therefore sends an
        // empty body and rewrites nothing — the dialog↔daemon contract.
        var body = {};
        if (mode !== storedAuthOf(detail)) {
            body.auth = mode;
        }
        if (portalsChanged(portals, detail.portals)) {
            body.portals = portals;
        }
        if (aclsChanged(acls, detail.acls)) {
            body.acls = acls;
        }
        if (!body.auth && !body.portals && !body.acls) {
            ANAS.toast(t('No changes to save'));
            win.close();
            return;
        }

        ANAS.confirmAndRun({
            node: node,
            method: 'put',
            path: '/iscsi/targets/' + encIqn(detail.iqn),
            body: body,
            view: win,
            confirmTitle: 'Confirm target change',
            confirmIntro: t('This change drops live sessions:'),
            failTitle: 'Save failed',
            successMsg: t('iSCSI target saved') + ': ' + (detail.name || detail.iqn),
            onComplete: function () {
                if (!win.destroyed && !win.destroying) {
                    win.close();
                }
                loadTargets(view, node);
            }
        });
    }

    function storedAuthOf(detail) {
        if (!detail || !detail.security || !detail.security.authentication) {
            return 'none';
        }
        var acls = isArray(detail.acls) ? detail.acls : [];
        for (var i = 0; i < acls.length; i++) {
            if (acls[i].mutualCredentialsSet) {
                return 'mutual-chap';
            }
        }
        return 'chap';
    }

    function portalsChanged(next, stored) {
        // Compare as SORTED key sequences, element-wise — multiplicity counts.
        // A set-compare (has-any-key) would call [A,B] → [A,A] unchanged and the
        // dialog would close with the duplicate-portal edit silently dropped;
        // sending the body is what lets the daemon's own duplicate refusal reach
        // the operator (remediation U8).
        var key = function (p) { return ('' + p.address).toLowerCase() + ':' + p.port; };
        var a = (isArray(next) ? next : []).map(key).sort();
        var b = (isArray(stored) ? stored : []).map(key).sort();
        var i;
        if (a.length !== b.length) {
            return true;
        }
        for (i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) {
                return true;
            }
        }
        return false;
    }

    function aclsChanged(next, stored) {
        var have = isArray(stored) ? stored : [];
        if (next.length !== have.length) {
            return true;
        }
        var byIqn = {};
        var i;
        for (i = 0; i < have.length; i++) {
            byIqn[have[i].initiatorIqn] = have[i];
        }
        for (i = 0; i < next.length; i++) {
            var a = next[i];
            if (!byIqn[a.initiatorIqn]) {
                return true;
            }
            // Any key beyond the IQN means something was set or cleared.
            for (var k in a) {
                if (a.hasOwnProperty(k) && k !== 'initiatorIqn') {
                    return true;
                }
            }
        }
        return false;
    }

    // ---- Enable / Disable / Delete -----------------------------------------

    function toggleTarget(view, node, rec) {
        if (!rec) {
            return;
        }
        var enabled = rec.get('enabled') === true;
        var action = enabled ? 'disable' : 'enable';
        // cr3.lunrestore: Enable can answer with a confirm — a LUN of the
        // target holds an image a restore did not prove: one that did not
        // finish, or one whose size was not verified (review2 F3: the title
        // says only what is true of both). The daemon's sentences are the
        // question.
        var opts = {
            node: node,
            method: 'post',
            path: '/iscsi/targets/' + encIqn(rec.get('iqn')) + '/state',
            body: { action: action },
            view: view,
            confirmTitle: 'Enable a target whose LUN image is not proven complete',
            confirmIntro: t('Enabling this target serves every LUN on it to its initiators:'),
            failTitle: 'State change failed',
            successMsg: t('Target') + ' ' + (enabled ? t('disabled') : t('enabled')) + ': '
                + (rec.get('name') || rec.get('iqn')),
            onComplete: function () {
                loadTargets(view, node);
            },
            // A refusal (a restore running, a mark that cannot be read) or a
            // failed job: the rows re-read either way.
            onFailed: function () {
                loadTargets(view, node);
            }
        };
        if (enabled) {
            ANAS.runJob(opts);
        } else {
            ANAS.confirmAndRun(opts);
        }
    }

    function deleteTarget(view, node, rec) {
        if (!rec) {
            return;
        }
        // Only an EMPTY, session-free target can reach here: the button is dead
        // with a reason while the row shows sessions or LUNs, and the daemon
        // refuses the same two states again — with no confirm bypass. So the
        // plain confirm below is the whole ceremony: deleting an empty target
        // destroys no data (the backing zvols/images went with the LUN deletes,
        // where the operator chose per LUN), which is exactly what a confirm
        // code is NOT for.
        var msg = enc(t('Delete empty target') + ' "' + (rec.get('name') || rec.get('iqn')) + '"? ')
            + enc(t('The IQN goes with it — any initiator configured against it must be repointed.'));
        try {
            Ext.Msg.confirm(t('Delete iSCSI target'), msg, function (btn) {
                if (btn === 'yes') {
                    ANAS.runJob({
                        node: node,
                        method: 'del',
                        path: '/iscsi/targets/' + encIqn(rec.get('iqn')),
                        view: view,
                        failTitle: 'Delete failed',
                        successMsg: t('iSCSI target deleted') + ': ' + (rec.get('name') || rec.get('iqn')),
                        onComplete: function () {
                            loadTargets(view, node);
                        }
                    });
                }
            });
        } catch (e) {
            ANAS.warn('iscsi target delete confirm failed: ' + ANAS.errText(e));
        }
    }

    // ---- LUNs window (display + its own toolbar) ---------------------------

    function renderLunKind(v) {
        var s = '' + (v == null ? '' : v);
        if (s === 'zvol') {
            return pill('anas-lun-kind anas-lun-kind-zvol', t('ZFS volume'), 'var(--anas-series-3,#147d68)',
                t('A zvol. Grows live; the initiator sees the bigger disk after a rescan.'));
        }
        if (s === 'file') {
            return pill('anas-lun-kind anas-lun-kind-file', t('Image file'), 'var(--anas-series-5,#2f6f8f)',
                t('A raw image on a dataset or an AHR pool. Its size is fixed at creation, so a grow '
                    + 'recreates the backstore with the same identity.'));
        }
        // `unresolved` is NOT `foreign` (story iscsi.5): the backing is not on
        // this node right now — an exported pool, a renamed dataset, a missing
        // image — which says nothing about who owns it. It is a hole to repair,
        // and the target stays ANAS's.
        if (s === 'unresolved') {
            return pill('anas-lun-kind anas-lun-kind-unresolved', t('Unresolved'), 'var(--anas-warn,#b7791f)',
                t('The backing object is not on this node right now — the pool is not imported, the '
                    + 'dataset is gone, or the image file is missing. This is a restore hole, not a '
                    + 'foreign disk: bring the storage back and use Repair.'));
        }
        return pill('anas-lun-kind anas-lun-kind-foreign', t('Foreign'), 'var(--anas-muted,gray)',
            t('Backed by something ANAS does not manage'));
    }

    // The serial is the whole identity contract — every initiator, ESXi, Windows
    // and every PVE volid keys on it. Never truncated.
    function renderSerial(v) {
        var s = '' + (v == null ? '' : v);
        if (!s) {
            return '<span style="color:gray;" title="'
                + enc(t('The unit serial could not be read')) + '">&mdash;</span>';
        }
        // The value itself leads the title — a squeezed column clips the cell,
        // and the never-truncate-ids rule means the tooltip must carry what the
        // cell would have shown, not only a description of it (remediation U7).
        return '<span title="' + enc(s + ' — '
            + t('SCSI unit serial — initiators and PVE volids identify this LUN by it'))
            + '" style="font-family:monospace;font-size:0.88em;">' + enc(s) + '</span>';
    }

    /**
     * Which ANAS screen owns a LUN's backing object, and what it is called
     * there (story iscsi.6).
     *
     * NAME ONLY — no navigation machinery, no cross-view router, no deep link.
     * The point is that an operator looking at a LUN can see where the thing it
     * serves lives, and go there by hand. Everything below is derived from what
     * the read layer already classified; nothing is guessed:
     *
     *   zvol, or a file on a ZFS dataset  → Datasets, by dataset name
     *   a file on an AHR pool (no dataset) → Hybrid RAID, by pool name
     *   any other resolvable file          → Mounts, by its directory
     *   a foreign/unresolved backing       → nothing (no ANAS screen owns it)
     */
    function backingOwner(rec) {
        try {
            var kind = getf(rec, 'kind');
            var pool = getf(rec, 'pool');
            var dataset = getf(rec, 'dataset');
            var path = '' + (getf(rec, 'backingPath') || '');
            if (kind === 'zvol') {
                return dataset ? { screen: t('Datasets'), name: dataset } : null;
            }
            if (kind !== 'file') {
                return null;
            }
            if (dataset) {
                return { screen: t('Datasets'), name: dataset };
            }
            if (pool) {
                return { screen: t('Hybrid RAID'), name: pool };
            }
            var cut = path.lastIndexOf('/');
            return cut > 0 ? { screen: t('Mounts'), name: path.substring(0, cut) } : null;
        } catch (e) {
            return null;
        }
    }

    function backingOwnerHtml(rec) {
        var owner = backingOwner(rec);
        if (!owner) {
            return '';
        }
        var tip = t('This object lives on the ') + owner.screen + t(' screen, as ') + owner.name;
        return ' <span class="anas-lun-owner" title="' + enc(tip) + '" style="color:gray;font-size:0.85em;">'
            + enc('→ ' + owner.screen + ': ' + owner.name) + '</span>';
    }

    function renderBacking(v, meta, rec) {
        var s = '' + (v == null ? '' : v);
        if (!s) {
            return '<span style="color:gray;">&mdash;</span>';
        }
        var exists = getf(rec, 'backingExists');
        if (exists === false) {
            return '<span class="anas-lun-backing anas-lun-backing-broken" style="color:var(--anas-danger,#c23b2c);" title="'
                + enc(t('This path does not resolve on this node. A rename under a live LUN succeeds '
                    + 'silently in ZFS and leaves exactly this — the LUN keeps serving from the open '
                    + 'device, and the next boot restore drops it.'))
                + '"><i class="fa fa-exclamation-circle"></i> ' + enc(s) + '</span>';
        }
        return '<span class="anas-lun-backing" title="' + enc(s)
            + '" style="font-family:monospace;font-size:0.88em;">' + enc(s) + '</span>'
            + backingOwnerHtml(rec);
    }

    function renderLunSessions(v, meta, rec) {
        var list = isArray(v) ? v : [];
        // cr3: an unreadable session is unknown, never "none".
        if (getf(rec, 'connectedInitiatorsUnknown') === true) {
            return '<span class="anas-lun-connected-unknown" style="color:var(--anas-warning,#b8860b);">'
                + enc(t('unknown')) + '</span>';
        }
        if (!list.length) {
            return '<span style="color:gray;">' + enc(t('none')) + '</span>';
        }
        return '<span class="anas-lun-connected" title="' + enc(list.join(', ')) + '">'
            + enc(list.length + ' ' + (list.length === 1 ? t('initiator') : t('initiators'))) + '</span>';
    }

    // ---- Backup coverage (the LUN toolbar's only read of the backup side) ---
    //
    // backup2.4 made every block-image archive record the LUN it was picked
    // at (kind 'img' + lun { targetIqn, index }); the LUN toolbar reads the
    // task list once when its window opens and asks which tasks cover each
    // LUN:
    //
    //   an archive records THIS LUN's lun { targetIqn, index } — the truth; or
    //   (a task written before backup2.4, which carries no record) an archive
    //   that is kind 'img' of the LUN's backing PATH; or
    //   (backup2.9) the task's backup-id IS the LUN's identity — `lun-<this
    //   LUN's unit serial>`: the group the wizard derives for every new block
    //   task, durable across a rename or a re-point, readable out of the task
    //   list without resolving the LUN at all.
    //
    // Read ONCE per window: coverage is config, not volatile state, and the
    // session poll re-applies the badges from the cached answer instead of
    // re-reading the list every tick. FAIL-OPEN (the version-skew ruling): a
    // failed or absent read shows no badge and gates nothing — and "unknown"
    // and "not backed up" are different states, which the row field keeps
    // different: absent means the read did not answer, an empty list means it
    // answered and no task covers the LUN.

    /**
     * The tasks covering one LUN. `entries` are the `GET /backup/tasks`
     * records ({ task, lastRunResult, lastRunAt, … }); the result carries each
     * covering task's last-run result for the badge. A task counts once no
     * matter how many of its archives match. `serial` is the LUN's unit
     * serial (backup2.9) — the backup-id match needs it, and a null/unknown
     * serial simply makes that match impossible (never a guess).
     */
    function backupTaskByName(entries, name) {
        if (!isArray(entries)) {
            return null;
        }
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i] || {};
            if (e.task && e.task.name === name) {
                return e.task;
            }
        }
        return null;
    }

    function coveringTasks(entries, iqn, index, backingPath, serial) {
        var out = [];
        if (!isArray(entries)) {
            return out;
        }
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i] || {};
            var task = e.task || {};
            if (!task.name) {
                continue;
            }
            var archives = isArray(task.archives) ? task.archives : [];
            var covers = false;
            for (var a = 0; a < archives.length; a++) {
                var arch = archives[a] || {};
                var lun = arch.lun;
                if (lun && lun.targetIqn === iqn && Number(lun.index) === Number(index)) {
                    covers = true;
                    break;
                }
                // Absent `kind` means pxar (read it the way the wizard does),
                // so this is the block-image test, not a truthiness guess.
                if (arch.kind === 'img' && arch.path === backingPath) {
                    covers = true;
                    break;
                }
            }
            if (!covers && serial && task.backupId === 'lun-' + serial) {
                covers = true;
            }
            if (covers) {
                out.push({
                    name: task.name,
                    lastRunResult: e.lastRunResult || 'unknown',
                    lastRunAt: e.lastRunAt
                });
            }
        }
        return out;
    }

    /** The stored task object behind a list entry — what Edit pre-fills from. */
    function backupResultText(result) {
        switch (result) {
            case 'success': return t('success');
            case 'failure': return t('failure');
            case 'running': return t('running');
            case 'skipped': return t('skipped');
            case 'disabled': return t('disabled');
            case 'never-run': return t('never run');
            default: return t('unknown');
        }
    }

    // Which tasks cover the LUN and how their last runs ended — or the muted
    // "not backed up" when the read answered and none does. Empty (nothing) is
    // the not-answered state: a failed read is not "not backed up".
    function renderBackupBy(v) {
        if (v === undefined || v === null) {
            return '';
        }
        if (!isArray(v) || !v.length) {
            return '<span class="anas-lun-not-backup" style="color:gray;">'
                + enc(t('not backed up')) + '</span>';
        }
        var bits = [];
        for (var i = 0; i < v.length; i++) {
            var e = v[i] || {};
            bits.push('<span class="anas-lun-backup" title="'
                + enc(t('Backed up by task ') + e.name)
                + '">' + enc(e.name)
                + (e.lastRunResult
                    ? ' <span style="color:gray;">(' + enc(backupResultText(e.lastRunResult)) + ')</span>'
                    : '')
                + '</span>');
        }
        return bits.join(' ');
    }

    function loadBackupCoverage(win, node) {
        ANAS.api.get(node, '/backup/tasks').then(function (res) {
            if (win.destroyed || win.destroying) {
                return;
            }
            var data = res && res.data;
            win.anasBackupTasks = isArray(data) ? data : null;
            applyBackupBadges(win);
            // The coverage answer is the menu's other input — a fresh answer
            // (e.g. after a task was just saved through the wizard) rebuilds
            // the menu that was built on the stale one (U2 + U4).
            rebuildLunBackupMenu(win);
        }, function () {
            if (win.destroyed || win.destroying) {
                return;
            }
            win.anasBackupTasks = null; // no badge, nothing gated — fail-open
            rebuildLunBackupMenu(win);
        });
    }

    // U2: the onDone handed to the backup wizard's task doors. The wizard is
    // 68-backup.js's own; older builds ignore the trailing callback entirely,
    // in which case coverage simply stays as stale as it was before this
    // existed (fail-open). Newer builds fire it after a successful save — the
    // LUNs window re-reads coverage so "not backed up" cannot outlive the task
    // that just started covering it.
    function afterBackupTaskSaved(win) {
        return function () {
            if (win && !win.destroyed && !win.destroying && win.anasNode) {
                loadBackupCoverage(win, win.anasNode);
            }
        };
    }

    function applyBackupBadges(win) {
        var grid = lunsGridOf(win);
        if (!grid || grid.destroyed || grid.destroying) {
            return;
        }
        var entries = win.anasBackupTasks;
        if (!isArray(entries)) {
            return; // the read has not answered (or failed) — say nothing
        }
        var iqn = win.anasIqn;
        try {
            grid.getStore().each(function (rec) {
                rec.set('backupBy', coveringTasks(entries, iqn, rec.get('index'), rec.get('backingPath'), rec.get('serial')));
            });
        } catch (e) {
            // non-fatal
        }
    }

    // The "Back up…" button's menu, rebuilt on every selection: the covering
    // tasks' Run/Edit — the Backup menu's own doors, nothing re-implemented
    // here — or the wizard door when nothing covers the LUN (and when the read
    // failed: fail-open).
    function lunBackupMenuItems(win) {
        var rec = selectedLun(win);
        var entries = win.anasBackupTasks;
        var covering = (rec && isArray(entries))
            ? coveringTasks(entries, win.anasIqn, rec.get('index'), rec.get('backingPath'), rec.get('serial'))
            : null;
        // `[]` is the "known and none" answer — it must take the wizard door,
        // and an empty array is truthy in JS, so length decides, not the list.
        if (covering && covering.length) {
            var items = [];
            for (var i = 0; i < covering.length; i++) {
                (function (entry) {
                    items.push({
                        // cr3: a menu item's text is HTML; the task name is data.
                        text: t('Run task ') + enc(entry.name) + t(' now'),
                        cls: 'anas-lun-backup-run',
                        handler: function () {
                            if (ANAS.backup && ANAS.backup.runTaskNow) {
                                ANAS.backup.runTaskNow(win.anasNode, entry.name, win);
                            }
                        }
                    });
                    items.push({
                        text: t('Edit task ') + enc(entry.name) + t('…'),
                        cls: 'anas-lun-backup-edit',
                        handler: function () {
                            var task = backupTaskByName(entries, entry.name);
                            if (ANAS.backup && ANAS.backup.openEditTask && task) {
                                // The task object as this window read it; the
                                // backup dialog re-reads the STORED task by its
                                // name when it opens (cr3, backup panel), so an
                                // edit made elsewhere since is not overwritten.
                                // U2: trailing onDone (contract added in
                                // 68-backup.js) — a saved edit re-reads coverage.
                                ANAS.backup.openEditTask(win.anasView, win.anasNode, task,
                                    afterBackupTaskSaved(win));
                            }
                        }
                    });
                })(covering[i]);
            }
            return items;
        }
        return [{
            text: t('Create backup task…'),
            cls: 'anas-lun-backup-create',
            handler: function () {
                // Resolved at CLICK time, not at menu-build time: the menu is
                // no longer rebuilt on every poll tick (remediation U4), so a
                // captured record could be a store-detached leftover of an
                // earlier loadData while another row is selected now.
                openBackupTaskForLun(win, win.anasView, win.anasNode, win.anasIqn, selectedLun(win));
            }
        }];
    }

    // (Re)build the "Back up…" button's menu. Deliberately NOT on the 5 s
    // session poll: `setMenu` destroys the current menu, and a poll-tick
    // rebuild would demolish an OPEN menu under the cursor. It runs when the
    // menu's two inputs change — the selection (selectionchange) and the
    // coverage answer (every loadBackupCoverage, including the U2 re-read) —
    // and skips the rebuild while the menu is visible, so even a coverage
    // read landing mid-open cannot close it; a menu shown across a coverage
    // change is one close/reopen cycle stale, nothing worse.
    function rebuildLunBackupMenu(win) {
        try {
            if (win.destroyed || win.destroying) {
                return;
            }
            var grid = lunsGridOf(win);
            if (!grid || grid.destroyed || grid.destroying) {
                return;
            }
            var backupBtn = grid.down('#lunBackup');
            if (!backupBtn || typeof backupBtn.setMenu !== 'function') {
                return;
            }
            var menu = typeof backupBtn.getMenu === 'function' ? backupBtn.getMenu() : null;
            if (menu && typeof menu.isVisible === 'function' && menu.isVisible()) {
                return;
            }
            backupBtn.setMenu({ items: lunBackupMenuItems(win) });
        } catch (eMenu) {
            // non-fatal
        }
    }

    // The "Create backup task…" door (backup2.9): the Backup menu's new-task
    // wizard with the BLOCK panel already chosen — the kind choice is skipped
    // (the LUN toolbar already said block) — and its LUN pre-selected: the
    // record, the backing path and the unit serial this row carries. The body
    // the wizard sends is the same one a manual block pick in that same
    // wizard sends: one `disk` image archive, the `lun-<serial>` id.
    function openBackupTaskForLun(win, view, node, iqn, rec) {
        if (!rec || !ANAS.backup || !ANAS.backup.openNewTask) {
            return;
        }
        // Double guard — the button is already dead in these states: a foreign
        // or unresolved backing is something ANAS cannot say a backup would
        // capture, and an absent backing has nothing to read.
        var kind = rec.get('kind');
        if (kind === 'foreign' || kind === 'unresolved'
            || rec.get('backingExists') === false || !rec.get('backingPath')) {
            return;
        }
        ANAS.backup.openNewTask(view, node, null, {
            kind: 'block',
            lun: {
                targetIqn: iqn,
                index: rec.get('index'),
                path: '' + rec.get('backingPath'),
                serial: (rec.get('serial') == null) ? null : ('' + rec.get('serial')),
                name: '' + (rec.get('name') || ''),
            },
        }, afterBackupTaskSaved(win));
    }

    // The attribute summary an operator can act on, in words rather than flags.
    function lunAttributesHtml(attrs) {
        attrs = attrs || {};
        var bits = [];
        bits.push(t('Block size') + ': ' + (attrs.blockSize || 512) + ' ' + t('bytes')
            + ' (' + t('create-only') + ')');
        bits.push(t('Thin reclaim') + ': ' + (attrs.emulateTpu ? t('on') : t('off')));
        bits.push(t('Write cache') + ': '
            + (attrs.writeBack ? t('write-back — a crash loses acknowledged writes') : t('write-through')));
        if (attrs.maxUnmapLbaCount) {
            bits.push(t('Max UNMAP') + ': ' + attrs.maxUnmapLbaCount + ' ' + t('blocks'));
        }
        return enc(bits.join(' · '));
    }

    /** A LUN's name, with its restore-mark pill when its volume carries one (cr3.lunrestore). */
    function renderLunName(v, meta, rec) {
        var mark = rec && rec.get ? rec.get('restoreMark') : null;
        return enc(v == null ? '' : v) + (mark ? ' ' + restoreMarkPill(mark) : '');
    }

    function lunRow(l) {
        l = l || {};
        return {
            index: l.index,
            name: l.name,
            kind: l.kind,
            plugin: l.plugin,
            backingPath: l.backingPath,
            size: l.size,
            serial: l.serial,
            attributes: l.attributes || {},
            connectedInitiators: isArray(l.connectedInitiators) ? l.connectedInitiators : [],
            connectedInitiatorsUnknown: l.connectedInitiatorsUnknown === true,
            present: l.present !== false,
            backingExists: l.backingExists,
            pool: l.pool,
            dataset: l.dataset,
            raw: l
        };
    }

    function lunsGridOf(win) {
        try {
            return win ? win.down('#lunsGrid') : null;
        } catch (e) {
            return null;
        }
    }

    function selectedLun(win) {
        var grid = lunsGridOf(win);
        var sel = grid ? grid.getSelection() : [];
        return (sel && sel.length) ? sel[0] : null;
    }

    /**
     * Might an initiator be using this LUN right now? The panel's ONE ask of
     * the daemon's rule (heldWithSessions, iscsi-held.ts): a known session,
     * OR one that could not be read (cr3: an unreadable session counts as
     * one, fail closed). `get` is the record's own key accessor, so every
     * gate asks in this one place.
     */
    function lunMaybeInUse(get) {
        return (get('connectedInitiators') || []).length > 0
            || get('connectedInitiatorsUnknown') === true;
    }

    /**
     * THE in-place restore verdict — one computation for EVERY door
     * (backup2.10 fix-up 2026-08-29). The toolbar applies it to its grid
     * record; the unified restore dialog (68-backup.js) applies it to the LUN
     * record IT resolves from its own targets read, for whichever door opened
     * it (toolbar, task grid, task Details, repository) — so every door says
     * the refusal before the daemon's 409 does. Record-shape agnostic: an Ext
     * record (`.get`) or a plain API LUN object, normalised once.
     *
     * The toolbar itself gates only `has && !foreign` — a NEW-LUN restore
     * touches nothing that is live or absent or unmanaged, so the door stays
     * open under a session (the zvol-resize ruling: two doors disagreeing
     * about a safe operation reads as "it cannot be done"). Only the in-place
     * destination carries the preconditions the whole-image overwrite needs
     * (backup2.7): no session on the LUN, a backing ANAS manages and that is
     * actually there, and a size to prove equality on — the equality IS the
     * guard (nothing below ANAS checks it).
     */
    function lunInPlace(lun) {
        if (!lun) {
            return { allowed: false, reason: '' };
        }
        var get = typeof lun.get === 'function'
            ? function (k) { return lun.get(k); }
            : function (k) { return lun[k]; };
        var kind = '' + (get('kind') || '');
        var kindOk = kind !== 'foreign' && kind !== 'unresolved';
        var live = lunMaybeInUse(get);
        if (live) {
            return {
                allowed: false,
                reason: t('An initiator is logged in. A whole-image restore overwrites the block '
                    + 'device under a mounted filesystem, and neither LIO nor the initiator would be told. '
                    + 'Log the initiator out first.')
            };
        }
        if (get('backingExists') === false) {
            return {
                allowed: false,
                reason: t('The backing object is not on this node right now — bring the storage back, '
                    + 'then Repair, before restoring onto it.')
            };
        }
        if (!kindOk) {
            return { allowed: false, reason: t('The backing object is not storage ANAS manages') };
        }
        if (!(Number(get('size')) > 0)) {
            return {
                allowed: false,
                reason: t('This LUN\'s size is unknown, so ANAS cannot prove a backup image is exactly '
                    + 'its size — and a mismatch is silently destructive.')
            };
        }
        return { allowed: true, reason: '' };
    }

    function updateLunButtons(win) {
        var grid = lunsGridOf(win);
        if (!grid) {
            return;
        }
        var foreign = win.anasForeign === true;
        var rec = selectedLun(win);
        var has = !!rec;
        var live = has && lunMaybeInUse(function (k) { return rec.get(k); });
        // A resize needs a backing object ANAS manages AND one that is actually
        // there: an `unresolved` LUN's zvol or image is not on this node right
        // now, so there is nothing to grow (story iscsi.5).
        var kind = has ? rec.get('kind') : '';
        var unresolved = kind === 'unresolved';
        var kindOk = has && kind !== 'foreign' && !unresolved;

        // A ZVOL grows live under a session — the volume resizes, the initiator
        // sees the new size after a rescan (story iscsi.3, live-proof F13). The
        // Datasets door has always allowed it on the same held volume; this one
        // used to refuse, and two doors disagreeing about one safe operation
        // reads as "it cannot be done". A FILE-backed LUN is still refused: its
        // size is fixed at creation, so a resize is a backstore recreate under
        // the initiator's feet.
        var zvol = kind === 'zvol';
        setDisabled(grid, 'lunAdd', foreign);
        setDisabled(grid, 'lunResize', foreign || !has || (live && !zvol) || !kindOk);
        // The DOOR is not the gate (backup2.10 fix-up 2026-08-29): a new-LUN
        // restore touches nothing live, absent, or unmanaged, so it stays open
        // under a session — the DIALOG applies the shared `lunInPlace` verdict
        // to the LUN it resolves and refuses THAT destination with the reason,
        // for every door alike. A foreign target stays hands-off.
        setDisabled(grid, 'lunRestore', foreign || !has);
        setDisabled(grid, 'lunDelete', foreign || !has || live);

        var foreignTip = t('This target is not managed by ANAS — hands-off');
        var liveTip = t('An initiator is logged in. Resizing or deleting a LUN under a live session is '
            + 'refused: LIO would do it anyway and leave a stale device on the other host with no '
            + 'kernel message. Log the initiator out first.');
        btnSetTip(grid, 'lunRestore', foreign ? foreignTip : '');
        btnSetTip(grid, 'lunAdd', foreign ? foreignTip : '');
        var resizeLiveTip = t('An initiator is logged in. A file-backed LUN\'s size is fixed at creation, so '
            + 'resizing it deletes and recreates the backstore under the initiator\'s feet, with no kernel '
            + 'message either side. Log the initiator out first. (A zvol-backed LUN grows live.)');
        btnSetTip(grid, 'lunResize', foreign ? foreignTip
            : (live && !zvol
                ? resizeLiveTip
                : (unresolved
                    ? t('The backing object is not on this node right now — bring the storage back, '
                        + 'then Repair, before resizing.')
                    : (has && !kindOk ? t('The backing object is not storage ANAS manages') : ''))));
        btnSetTip(grid, 'lunDelete', foreign ? foreignTip : (live ? liveTip : ''));

        // Back up… — a door into the backup side, so it needs what a restore
        // needs minus the size (nothing is written onto it): a backing ANAS
        // manages and one that is on this node right now. The coverage answer
        // does NOT gate it — fail-open: a failed read still leaves the wizard
        // door open, because a LUN nobody backs up is exactly the one that
        // needs it.
        var backupable = has && kind !== 'foreign' && kind !== 'unresolved'
            && rec.get('backingExists') !== false && !!rec.get('backingPath');
        setDisabled(grid, 'lunBackup', !has || foreign || !backupable);
        btnSetTip(grid, 'lunBackup', foreign ? foreignTip
            : (!has ? ''
                : (kind === 'foreign'
                    ? t('The backing object is not storage ANAS manages')
                    : ((kind === 'unresolved' || rec.get('backingExists') === false)
                        ? t('The backing object is not on this node right now — bring the storage '
                            + 'back, then Repair, before it can be backed up.')
                        : (!rec.get('backingPath')
                            ? t('The backing path could not be read, so nothing can be backed up from it.')
                            : '')))));
        // The menu is rebuilt where its inputs change — selectionchange and
        // loadBackupCoverage (rebuildLunBackupMenu) — never here:
        // updateLunButtons runs on every 5 s poll tick, and a setMenu here
        // would destroy an OPEN "Back up…" menu under the cursor (U4).
    }

    function loadLuns(win, node, iqn, quiet) {
        var grid = lunsGridOf(win);
        if (!grid || grid.destroyed || grid.destroying) {
            return;
        }
        if (!quiet) {
            try {
                grid.setLoading(true);
            } catch (e) {
                // non-fatal
            }
        }
        ANAS.api.get(node, '/iscsi/targets/' + encIqn(iqn)).then(function (res) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            if (!quiet) {
                try {
                    grid.setLoading(false);
                } catch (e) {
                    // non-fatal
                }
            }
            var detail = (res && res.data) || {};
            win.anasDetail = detail;
            win.anasForeign = detail.ownership !== 'anas';
            var list = isArray(detail.luns) ? detail.luns : [];
            var rows = [];
            var mainGrid = gridOf(win.anasView);
            for (var i = 0; i < list.length; i++) {
                var row = lunRow(list[i]);
                row.restoreMark = restoreMarkFor(mainGrid && mainGrid.anasHealth, iqn, row.index);
                rows.push(row);
            }
            var priorIdx = selectedLun(win);
            var priorN = priorIdx ? priorIdx.get('index') : null;
            try {
                grid.getStore().loadData(rows);
                if (priorN !== null) {
                    var at = grid.getStore().findExact('index', priorN);
                    if (at >= 0) {
                        grid.getSelectionModel().select(at, false, true);
                    }
                }
            } catch (e2) {
                ANAS.warn('luns load failed: ' + ANAS.errText(e2));
            }
            renderSessionPanel(win, detail);
            renderFirewallAdvisory(win, detail);
            updateLunButtons(win);
            // The poll re-loaded the rows; re-apply the badges from the cached
            // coverage answer (no second read of the task list per tick).
            applyBackupBadges(win);
        }, function (err) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            if (!quiet) {
                try {
                    grid.setLoading(false);
                } catch (e) {
                    // non-fatal
                }
            }
            ANAS.warn('luns load failed: ' + ANAS.errText(err));
        });
    }

    /**
     * The PVE-firewall advisory (story iscsi.6).
     *
     * A portal can bind, listen, and be counted healthy everywhere in ANAS while
     * `pve-firewall` quietly drops every SYN to 3260. The daemon reads the
     * firewall (read-only, never a write) and hands over one sentence; this
     * shows it and nothing more.
     *
     * Shown ONLY on a positive verdict. The daemon nulls `advisory` when the
     * firewall is off, when it could not tell, and when a rule does admit the
     * port — and an older daemon sends no `firewall` object at all, in which case
     * this is silent too (version-skew ruling).
     */
    function renderFirewallAdvisory(win, detail) {
        var panel = win.down ? win.down('#lunFirewall') : null;
        if (!panel) {
            return;
        }
        var advisory = '';
        try {
            advisory = '' + ((detail && detail.firewall && detail.firewall.advisory) || '');
        } catch (e) {
            advisory = '';
        }
        try {
            if (!advisory) {
                panel.setHidden(true);
                panel.update('');
                return;
            }
            panel.update('<span class="anas-iscsi-firewall-advisory" style="color:var(--anas-warning,#b8860b);">'
                + '<i class="fa fa-exclamation-triangle"></i> ' + enc(advisory) + '</span>');
            panel.setHidden(false);
        } catch (e2) {
            // non-fatal — an advisory must never break the detail window
        }
    }

    // Sessions are the live half of the detail window: who is logged in, from
    // where, onto which LUNs. `(NOT AUTHENTICATED)` from targetcli is deliberately
    // never surfaced anywhere — it reflects mutual CHAP, not whether the
    // initiator authenticated, and a one-way-CHAP session prints it.
    function renderSessionPanel(win, detail) {
        var panel = win.down('#lunSessions');
        if (!panel) {
            return;
        }
        var sessions = isArray(detail && detail.sessions) ? detail.sessions : [];
        var html;
        if (!sessions.length) {
            html = '<div style="color:gray;padding:6px 2px;">'
                + enc(t('No initiator is logged in right now.')) + '</div>';
        } else {
            var rows = [];
            for (var i = 0; i < sessions.length; i++) {
                var s = sessions[i] || {};
                var conns = isArray(s.connections) ? s.connections : [];
                var addrs = [];
                for (var c = 0; c < conns.length; c++) {
                    if (conns[c].address) {
                        addrs.push(conns[c].address);
                    }
                }
                rows.push('<div class="anas-iscsi-session" style="padding:3px 2px;">'
                    + '<span style="font-family:monospace;font-size:0.88em;">' + enc(s.initiatorIqn) + '</span>'
                    + (s.initiatorAlias ? ' <span style="color:gray;">(' + enc(s.initiatorAlias) + ')</span>' : '')
                    + (addrs.length ? ' &mdash; ' + enc(addrs.join(', ')) : '')
                    + ' &mdash; ' + enc(t('LUNs') + ': ' + (isArray(s.mappedLuns) ? s.mappedLuns.join(', ') : ''))
                    + '</div>');
            }
            html = rows.join('');
        }
        try {
            panel.update('<div style="padding:4px 2px;"><b>' + enc(t('Live sessions')) + '</b></div>' + html);
        } catch (e) {
            // non-fatal
        }
    }

    function startSessionPoll(win, node, iqn) {
        stopSessionPoll(win);
        try {
            win._anasTimer = setInterval(function () {
                try {
                    if (win.destroyed || win.destroying) {
                        stopSessionPoll(win);
                        return;
                    }
                    if (typeof document !== 'undefined' && document.hidden) {
                        return;
                    }
                    if (typeof win.isVisible === 'function' && !win.isVisible()) {
                        return;
                    }
                    loadLuns(win, node, iqn, true);
                } catch (tickErr) {
                    ANAS.warn('iscsi session poll failed: ' + ANAS.errText(tickErr));
                }
            }, SESSION_POLL_MS);
        } catch (e) {
            ANAS.warn('iscsi session poll start failed: ' + ANAS.errText(e));
        }
    }

    function stopSessionPoll(win) {
        try {
            if (win && win._anasTimer) {
                clearInterval(win._anasTimer);
                win._anasTimer = null;
            }
        } catch (e) {
            // non-fatal
        }
    }

    function openLunsWindow(view, node, rec) {
        if (!rec) {
            return;
        }
        var iqn = rec.get('iqn');
        var label = rec.get('name') || iqn;
        var store = Ext.create('Ext.data.Store', {
            fields: [
                { name: 'index', type: 'auto' },
                'name', 'kind', 'plugin', 'backingPath',
                { name: 'size', type: 'auto' },
                'serial',
                { name: 'attributes', type: 'auto' },
                { name: 'connectedInitiators', type: 'auto' },
                { name: 'connectedInitiatorsUnknown', type: 'auto' },
                { name: 'present', type: 'auto' },
                { name: 'backingExists', type: 'auto' },
                { name: 'backupBy', type: 'auto' },
                'pool', 'dataset',
                { name: 'restoreMark', type: 'auto' },
                { name: 'raw', type: 'auto' }
            ],
            data: [],
            sorters: [{ property: 'index', direction: 'ASC' }]
        });

        var win;
        try {
            win = Ext.create('Ext.window.Window', {
                cls: 'anas-win-iscsi-luns',
                title: t('LUNs') + ': ' + enc(label),
                modal: true,
                width: 1000,
                height: 560,
                layout: { type: 'vbox', align: 'stretch' },
                anasIqn: iqn,
                anasView: view,
                anasNode: node,
                items: [
                    {
                        xtype: 'gridpanel',
                        itemId: 'lunsGrid',
                        cls: 'anas-grid-iscsi-luns',
                        flex: 1,
                        border: false,
                        store: store,
                        selModel: { mode: 'SINGLE' },
                        emptyText: t('This target has no LUNs'),
                        columns: [
                            { text: t('LUN'), dataIndex: 'index', width: 70, align: 'right' },
                            { text: t('Name (SCSI model)'), dataIndex: 'name', flex: 1, minWidth: 150, renderer: renderLunName },
                            { text: t('Kind'), dataIndex: 'kind', width: 130, align: 'center', renderer: renderLunKind },
                            { text: t('Backing'), dataIndex: 'backingPath', flex: 2, minWidth: 220, sortable: false, renderer: renderBacking },
                            { text: t('Backed up by'), dataIndex: 'backupBy', width: 170, sortable: false, menuDisabled: true, renderer: renderBackupBy },
                            {
                                text: t('Size'), dataIndex: 'size', width: 110, align: 'right',
                                renderer: function (v) {
                                    return v === null || v === undefined
                                        ? '<span style="color:gray;">&mdash;</span>'
                                        : enc(fmtBytes(v));
                                }
                            },
                            { text: t('Serial'), dataIndex: 'serial', flex: 2, minWidth: 260, sortable: false, renderer: renderSerial },
                            { text: t('Connected now'), dataIndex: 'connectedInitiators', width: 140, align: 'center', sortable: false, renderer: renderLunSessions }
                        ],
                        tbar: ANAS.tbar([
                            {
                                text: t('Add LUN…'),
                                itemId: 'lunAdd',
                                cls: 'anas-btn-lun-add',
                                iconCls: 'fa fa-plus',
                                handler: function (btn) {
                                    openAddLunDialog(btn.up('#lunsGrid').up(), view, node, iqn);
                                }
                            },
                            {
                                text: t('Resize…'),
                                itemId: 'lunResize',
                                cls: 'anas-btn-lun-resize',
                                iconCls: 'fa fa-arrows-h',
                                disabled: true,
                                handler: function (btn) {
                                    var w = btn.up('#lunsGrid').up();
                                    openResizeLunDialog(w, view, node, iqn, selectedLun(w));
                                }
                            },
                            {
                                text: t('Back up…'),
                                itemId: 'lunBackup',
                                cls: 'anas-btn-lun-backup',
                                iconCls: 'fa fa-cloud-upload',
                                disabled: true,
                                menu: { items: [] },
                                handler: function (btn) {
                                    try {
                                        // The whole button opens the menu; the
                                        // arrow does it natively.
                                        if (typeof btn.showMenu === 'function') {
                                            btn.showMenu();
                                        }
                                    } catch (e) {
                                        // non-fatal
                                    }
                                }
                            },
                            {
                                // The LUN door into the ONE restore dialog
                                // (backup2.7): pre-filled with this LUN's identity,
                                // source collapsed to a summary line, destination
                                // defaulting to This LUN — or to a new LUN when the
                                // dialog's shared in-place verdict (lunInPlace)
                                // refuses (a live session). The second-door ruling —
                                // the dialog asks only what the selection does not
                                // already know.
                                text: t('Restore from backup…'),
                                itemId: 'lunRestore',
                                cls: 'anas-btn-lun-restore',
                                iconCls: 'fa fa-undo',
                                disabled: true,
                                handler: function (btn) {
                                    var w = btn.up('#lunsGrid').up();
                                    var rec = selectedLun(w);
                                    if (!rec || !ANAS.backup || !ANAS.backup.openRestoreDialog) {
                                        return;
                                    }
                                    // The prefill carries the LUN's IDENTITY only. The
                                    // in-place verdict is computed by the DIALOG —
                                    // `ANAS.iscsi.lunInPlace` on the LUN it resolves,
                                    // for every door alike — one source of truth.
                                    ANAS.backup.openRestoreDialog(view, node, {
                                        lun: {
                                            targetIqn: iqn,
                                            index: rec.get('index'),
                                            serial: (rec.get('serial') == null) ? '' : ('' + rec.get('serial')),
                                            name: '' + (rec.get('name') || ''),
                                        },
                                        // Refresh the LUNs window and the view when
                                        // the job lands (or falls) — the restore
                                        // dialog lives in the backup side and the
                                        // iscsi screen is still here to repaint.
                                        onDone: function () {
                                            try {
                                                loadLuns(w, node, iqn);
                                            } catch (e) {
                                                // non-fatal
                                            }
                                            try {
                                                loadTargets(view, node, true);
                                            } catch (e2) {
                                                // non-fatal
                                            }
                                        },
                                    });
                                }
                            },
                            {
                                text: t('Delete'),
                                itemId: 'lunDelete',
                                cls: 'anas-btn-lun-delete',
                                iconCls: 'fa fa-trash',
                                disabled: true,
                                handler: function (btn) {
                                    var w = btn.up('#lunsGrid').up();
                                    deleteLun(w, view, node, iqn, selectedLun(w));
                                }
                            }
                        ]),
                        listeners: {
                            selectionchange: function (selModel, selected) {
                                var w = this.up();
                                updateLunButtons(w);
                                // The menu's other input is the selection: rebuild
                                // here, never on the poll tick (U4).
                                rebuildLunBackupMenu(w);
                                try {
                                    var rec2 = (selected && selected.length) ? selected[0] : null;
                                    var attrs = w.down('#lunAttributes');
                                    if (attrs) {
                                        attrs.update(rec2
                                            ? '<div style="padding:4px 2px;"><b>' + enc(t('LUN')) + ' ' + enc(rec2.get('index'))
                                                + '</b> &mdash; ' + lunAttributesHtml(rec2.get('attributes')) + '</div>'
                                            : '');
                                    }
                                } catch (e) {
                                    // non-fatal
                                }
                            }
                        }
                    },
                    {
                        xtype: 'component',
                        itemId: 'lunAttributes',
                        cls: 'anas-iscsi-lun-attrs',
                        html: ''
                    },
                    {
                        // Story iscsi.6: the PVE-firewall advisory. One line,
                        // hidden unless the daemon positively reports "enabled
                        // and nothing admits 3260/tcp".
                        xtype: 'component',
                        itemId: 'lunFirewall',
                        cls: 'anas-iscsi-firewall-note',
                        hidden: true,
                        style: 'border-top:1px solid var(--anas-line,#dfe3e8);padding:5px 4px;',
                        html: ''
                    },
                    {
                        xtype: 'component',
                        itemId: 'lunSessions',
                        cls: 'anas-iscsi-lun-sessions',
                        height: 110,
                        scrollable: true,
                        style: 'border-top:1px solid var(--anas-line,#dfe3e8);',
                        html: ''
                    }
                ],
                buttons: [{
                    text: t('Close'),
                    handler: function () {
                        win.close();
                    }
                }],
                listeners: {
                    close: function (w) {
                        stopSessionPoll(w);
                        loadTargets(view, node, true);
                    },
                    destroy: function (w) {
                        stopSessionPoll(w);
                    }
                }
            });
        } catch (e) {
            ANAS.warn('iscsi LUNs window failed: ' + ANAS.errText(e));
            return;
        }

        win.show();
        loadLuns(win, node, iqn);
        loadBackupCoverage(win, node);
        startSessionPoll(win, node, iqn);
        return win;
    }

    // ---- Add LUN dialog ----------------------------------------------------

    function openAddLunDialog(lunsWin, view, node, iqn) {
        var win;
        try {
            win = Ext.create('Ext.window.Window', {
                cls: 'anas-win-iscsi-lun',
                title: t('Add LUN'),
                modal: true,
                width: 640,
                layout: 'fit',
                items: [{
                    xtype: 'form',
                    itemId: 'form',
                    bodyPadding: 12,
                    border: false,
                    defaults: { anchor: '100%', labelWidth: 190 },
                    items: [
                        {
                            xtype: 'textfield',
                            itemId: 'lunName',
                            cls: 'anas-fld-lun-name',
                            fieldLabel: t('LUN name'),
                            allowBlank: false,
                            emptyText: 'vmdisk1'
                        },
                        {
                            xtype: 'component',
                            margin: '0 0 8 0',
                            style: 'color:gray;font-size:11px;',
                            html: enc(t('This name is the SCSI model string the initiator sees — it shows up as '
                                + 'lsblk MODEL on the other host and is part of the disk\'s VPD identity. '
                                + 'A standard INQUIRY shows the first 16 characters. Pick something a person '
                                + 'reading it on the initiator would recognise.'))
                        },
                        {
                            xtype: 'radiogroup',
                            itemId: 'kindGroup',
                            cls: 'anas-fld-lun-kind',
                            fieldLabel: t('Backed by'),
                            columns: 1,
                            vertical: true,
                            items: [
                                { boxLabel: t('An existing ZFS volume (zvol)'), name: 'lunKind', inputValue: 'zvol', checked: true },
                                { boxLabel: t('A new raw image file on a dataset or AHR pool'), name: 'lunKind', inputValue: 'file' }
                            ],
                            listeners: {
                                change: function (grp) {
                                    try {
                                        applyKind(grp.up('#form'));
                                    } catch (e) {
                                        // non-fatal
                                    }
                                }
                            }
                        },
                        {
                            // The one choice that is expensive to get wrong,
                            // said BEFORE the LUN exists: a zvol grow is live
                            // even under a connected initiator, an image-file
                            // grow is a backstore recreate LIO refuses while an
                            // initiator is logged in.
                            xtype: 'component',
                            itemId: 'lunKindNote',
                            cls: 'anas-fld-lun-kind-note',
                            margin: '0 0 8 0',
                            style: 'color:gray;font-size:11px;',
                            html: enc(t('Volumes (zvol) grow live, even while an initiator is connected. '
                                + 'Image files have a fixed size in LIO - growing one recreates its '
                                + 'backstore, which is refused while any initiator is logged in to the '
                                + 'target (with Proxmox storage that means disabling the storage first). '
                                + 'Choose a volume for anything you expect to grow; an image file for AHR '
                                + 'pools or for things sized once.'))
                        },
                        {
                            xtype: 'combobox',
                            itemId: 'zvolPicker',
                            cls: 'anas-fld-lun-zvol',
                            fieldLabel: t('ZFS volume'),
                            queryMode: 'local',
                            editable: true,
                            displayField: 'label',
                            valueField: 'name',
                            listConfig: encodedList(),
                            store: Ext.create('Ext.data.Store', { fields: ['name', 'label'], data: [] }),
                            emptyText: t('pool/volume')
                        },
                        {
                            xtype: 'combobox',
                            itemId: 'filePicker',
                            cls: 'anas-fld-lun-dataset',
                            fieldLabel: t('Dataset or AHR pool'),
                            hidden: true,
                            disabled: true,
                            queryMode: 'local',
                            editable: true,
                            displayField: 'label',
                            valueField: 'name',
                            listConfig: encodedList(),
                            store: Ext.create('Ext.data.Store', { fields: ['name', 'label'], data: [] }),
                            emptyText: t('pool/dataset')
                        },
                        {
                            // cr3: a failed read of the choices is said here,
                            // with its reason (showBackingProblems).
                            xtype: 'component',
                            itemId: 'backingChoicesNote',
                            cls: 'anas-iscsi-backing-choices-note',
                            hidden: true,
                            style: 'color:var(--anas-warning,#b8860b);margin:0 0 6px 0;'
                        },
                        {
                            xtype: 'numberfield',
                            itemId: 'size',
                            cls: 'anas-fld-lun-size',
                            fieldLabel: t('Image size'),
                            hidden: true,
                            disabled: true,
                            minValue: 1,
                            value: 32
                        },
                        {
                            xtype: 'combobox',
                            itemId: 'unit',
                            cls: 'anas-fld-lun-unit',
                            fieldLabel: t('Size unit'),
                            hidden: true,
                            disabled: true,
                            store: Ext.create('Ext.data.Store', { fields: ['value', 'label'], data: SIZE_UNITS.slice() }),
                            valueField: 'value',
                            displayField: 'label',
                            queryMode: 'local',
                            editable: false,
                            forceSelection: true,
                            value: 1073741824
                        },
                        {
                            xtype: 'combobox',
                            itemId: 'blockSize',
                            cls: 'anas-fld-lun-blocksize',
                            fieldLabel: t('Logical block size'),
                            store: Ext.create('Ext.data.Store', { fields: ['value', 'label'], data: BLOCK_SIZES.slice() }),
                            valueField: 'value',
                            displayField: 'label',
                            queryMode: 'local',
                            editable: false,
                            forceSelection: true,
                            value: ''
                        },
                        {
                            xtype: 'component',
                            itemId: 'lunAttrSummary',
                            margin: '8 0 0 0',
                            style: 'color:gray;font-size:11px;',
                            html: ''
                        }
                    ]
                }],
                buttons: [
                    {
                        text: t('Cancel'),
                        handler: function () {
                            win.close();
                        }
                    },
                    {
                        text: t('Add LUN'),
                        cls: 'anas-btn-iscsi-lun-submit',
                        handler: function () {
                            try {
                                submitAddLun(win, lunsWin, view, node, iqn);
                            } catch (e) {
                                ANAS.warn('add LUN submit failed: ' + ANAS.errText(e));
                            }
                        }
                    }
                ]
            });
        } catch (e) {
            ANAS.warn('add LUN window failed: ' + ANAS.errText(e));
            return;
        }

        applyKind(win.down('#form'));
        loadBackingChoices(node, win);
        win.show();
        return win;
    }

    // Show only the fields the chosen kind uses, and DISABLE the hidden ones so a
    // stale value cannot be read back on submit.
    function applyKind(form) {
        var kind = kindOf(form);
        var file = kind === 'file';
        var set = function (sel, visible) {
            var f = form.down(sel);
            if (!f) {
                return;
            }
            f.setHidden(!visible);
            f.setDisabled(!visible);
        };
        set('#zvolPicker', !file);
        set('#filePicker', file);
        set('#size', file);
        set('#unit', file);
        try {
            form.down('#lunAttrSummary').update(attrSummaryHtml(file));
        } catch (e) {
            // non-fatal
        }
    }

    function kindOf(scope) {
        try {
            var g = scope.down('#kindGroup');
            var v = g && g.getValue();
            return (v && v.lunKind === 'file') ? 'file' : 'zvol';
        } catch (e) {
            return 'zvol';
        }
    }

    // The attributes ANAS sets, stated rather than hidden — including the one
    // honest caveat about image-file reclaim.
    function attrSummaryHtml(isFile) {
        var lines = [
            t('ANAS sets on every LUN it creates:'),
            '• ' + t('Thin reclaim on (emulate_tpu, emulate_tpws) with a raised UNMAP limit — LIO ships both off.'),
            '• ' + t('Write-through, not write-back. LIO ships an image file write-back, which loses '
                + 'acknowledged writes on a crash.'),
            '• ' + t('A generated unit serial that survives every recreate — initiators and PVE volids key on it.')
        ];
        if (isFile) {
            lines.push('• ' + t('An image file only reclaims when the initiator issues a real UNMAP. '
                + 'Linux\'s default discard path is rejected by LIO for this backend, so plain blkdiscard '
                + 'will fail. A zvol reclaims out of the box.'));
            lines.push('• ' + t('The image size is fixed at creation: growing it later recreates the '
                + 'backstore with the same identity.'));
        }
        return enc(lines.join('\n')).replace(/\n/g, '<br>');
    }

    /**
     * Fill the two backing pickers.
     *
     * zvols come from `/v1/pools/:name/datasets` filtered to `type: volume` —
     * PVE pools are candidates too (pvepool.2), but the rows PVE OWNS (any
     * kind, per the shared ANAS.pve helper in 10-api.js — the ONE predicate;
     * the daemon stamps `pve` on the owned ones) are never candidates, and its
     * named refusal is the backstop. The dataset/AHR list is the same read,
     * filesystems only, plus the AHR pools (a file on the btrfs volume is
     * AHR's only block object).
     */
    // The image-file picker must know WHICH phrase the daemon wants in the new
    // LUN's backing (backup2.10): an image on `tank/images` is a `dataset`, one
    // on AHR storage is an `ahrPool` — exactly one of the two, and guessing
    // wrong would hand the daemon a name it resolves to nobody's storage.
    function applyBackingStores(win, zvols, dirs, pools) {
        var apply = function (sel, data, extraFields) {
            try {
                var f = win.down(sel);
                if (!f) {
                    return; // a dialog that does not have the field is unaffected
                }
                f.setStore(Ext.create('Ext.data.Store', {
                    fields: ['name', 'label'].concat(extraFields || []),
                    data: data || []
                }));
            } catch (e) {
                // non-fatal — the field stays free-text
            }
        };
        apply('#zvolPicker', zvols);
        apply('#filePicker', dirs, ['source']);
        // The new-LUN restore door backs a zvol with a POOL (the volume is
        // created at the image's size, named after the LUN) — a different pick
        // than the add-LUN dialog's existing-volume list, so it is its own list.
        apply('#newLunPool', pools);
    }

    // cr3: a backing read that FAILED is said in the dialog, with its reason —
    // an empty picker used to be all the operator saw (the failure only went
    // to the console), which reads as "there is nothing to pick". The note is
    // this file's add-LUN dialog's own component; every picker present in the
    // window (the backup dialog's new-LUN pickers too) shows it as its empty
    // text, so a dialog without the note still says it.
    function showBackingProblems(win, problems) {
        if (!problems.length || win.destroyed || win.destroying) {
            return;
        }
        var text = t('Some choices could not be read, so the lists below may be incomplete') + ': '
            + problems.join('; ');
        try {
            var note = win.down('#backingChoicesNote');
            if (note) {
                note.update(enc(text));
                note.setHidden(false);
            }
        } catch (e) {
            // non-fatal
        }
        var ids = ['#zvolPicker', '#filePicker', '#newLunPool'];
        for (var i = 0; i < ids.length; i++) {
            try {
                var f = win.down(ids[i]);
                if (f && typeof f.setEmptyText === 'function') {
                    f.setEmptyText(t('could not read the choices — type the name'));
                } else if (f) {
                    f.emptyText = t('could not read the choices — type the name');
                    if (typeof f.applyEmptyText === 'function') {
                        f.applyEmptyText();
                    }
                }
            } catch (e2) {
                // non-fatal
            }
        }
    }

    function loadBackingChoices(node, win) {
        var problems = [];
        var finish = function (zvols, dirs, anasPools) {
            applyBackingStores(win, zvols, dirs, anasPools);
            showBackingProblems(win, problems);
        };
        ANAS.api.get(node, '/pools').then(function (res) {
            if (win.destroyed || win.destroying) {
                return;
            }
            var pools = (res && res.data) || [];
            var pending = 0;
            var zvols = [];
            var dirs = [];
            var anasPools = [];
            var ahrDone = false;
            var i;
            var maybeFinish = function () {
                if (pending <= 0 && ahrDone) {
                    finish(zvols, dirs, anasPools);
                }
            };
            for (i = 0; i < pools.length; i++) {
                var p = pools[i] || {};
                // pvepool.2: PVE pools are candidates for the ZVOL and image
                // pickers — collectFromPool keeps out only the rows PVE owns
                // (the shared ANAS.pve predicate), and the daemon's named
                // refusal is the backstop. The NEW-LUN pool picker is a
                // different door: it creates a volume at the pool ROOT, so the
                // pool is a candidate only when that root may take a child
                // (newLunPoolAllowed).
                if (newLunPoolAllowed(p)) {
                    anasPools.push({ name: p.name, label: p.name });
                }
                pending++;
                collectFromPool(node, win, p, zvols, dirs, function (problem) {
                    pending--;
                    if (problem) {
                        problems.push(problem);
                    }
                    maybeFinish();
                });
            }
            // AHR pools are a second, independent source for the image-file list
            // (GET /ahr — the same read the AHR menu makes; the daemon has no
            // /ahr/pools). Only MOUNTED pools are offered: the image directory
            // IS the mountpoint, and an unmounted pool has no directory to hold
            // one in (the daemon refuses the name with its own guiding 400).
            ANAS.api.get(node, '/ahr').then(function (ares) {
                if (win.destroyed || win.destroying) {
                    return;
                }
                var apools = (ares && ares.data) || [];
                for (var k = 0; k < apools.length; k++) {
                    var a = apools[k] || {};
                    if (a.name && a.mounted) {
                        dirs.push({ name: a.name, label: a.name + ' (' + t('AHR pool') + ')', source: 'ahr' });
                    }
                }
                ahrDone = true;
                maybeFinish();
            }, function (aerr) {
                problems.push(t('AHR pools') + ' (' + ANAS.errText(aerr) + ')');
                ahrDone = true;
                maybeFinish();
            });
        }, function (err) {
            ANAS.warn('iscsi backing choices failed: ' + ANAS.errText(err));
            if (win.destroyed || win.destroying) {
                return;
            }
            problems.push(t('pools') + ' (' + ANAS.errText(err) + ')');
            finish([], [], []);
        });
    }

    // The new-LUN restore door creates its volume at the pool ROOT — the pool
    // is a candidate only when that root may take a child: unowned, or the
    // root's own `childrenManageable` answer (the daemon's `pve` verdict,
    // stamped on the pool summary; the root row carries the same one). The
    // fallback, for a verdict that predates the field: unowned or a storage
    // root. Under skew — no `pve` anywhere, pveStorages non-empty — the
    // whole-pool rule withholds the pool: skew may only ever tighten, never
    // loosen.
    function newLunPoolAllowed(pool) {
        var pve = pool && pool.pve;
        if (pve && typeof pve === 'object') {
            if (typeof pve.childrenManageable === 'boolean') {
                return pve.childrenManageable === true;
            }
            return pve.kind === 'storage-root';
        }
        return ANAS.pve.storagesOf(pool).length === 0;
    }

    // The dataset read behind both pickers, one pool at a time. `pool` is the
    // pool SUMMARY (its pveStorages feed the skew fallback when the daemon
    // stamped no per-node field). Rows PVE owns — any kind, the shared
    // ANAS.pve predicate — never reach a picker; siblings do.
    function collectFromPool(node, win, pool, zvols, dirs, done) {
        if (!pool || !pool.name) {
            done();
            return;
        }
        ANAS.api.get(node, '/pools/' + encodeURIComponent(pool.name) + '/datasets').then(function (res) {
            if (win.destroyed || win.destroying) {
                done();
                return;
            }
            var list = (res && res.data) || [];
            // Did the daemon stamp per-node ownership on any row of this
            // payload? (Unowned rows carry no `pve` key — that is the
            // contract ANAS.pve.ownership is called with.)
            var perNode = false;
            for (var k = 0; k < list.length; k++) {
                var row = list[k];
                if (row && row.pve && typeof row.pve === 'object') {
                    perNode = true;
                    break;
                }
            }
            for (var i = 0; i < list.length; i++) {
                var d = list[i] || {};
                var owned;
                try {
                    owned = ANAS.pve.isOwned(d, pool, perNode);
                } catch (eRow) {
                    // A throw in the helper would REJECT this promise silently
                    // (no catch further down the chain). Degrade the one row
                    // toward the TIGHTENING answer and keep looping: the
                    // whole-pool rule when the payload predates the per-node
                    // stamps, OWNED (the row is omitted) when it carries them —
                    // a row whose verdict cannot be read must never be offered.
                    owned = perNode || ANAS.pve.storagesOf(pool).length > 0;
                }
                if (owned) {
                    continue; // owned by PVE — never a candidate
                }
                if (d.type === 'volume') {
                    zvols.push({
                        name: d.name,
                        label: d.name + (d.volsize ? ' (' + fmtBytes(d.volsize) + ')' : '')
                    });
                } else if (d.mountpoint && d.mountpoint !== 'none' && d.mountpoint !== '-') {
                    dirs.push({ name: d.name, label: d.name + ' → ' + d.mountpoint, source: 'dataset' });
                }
            }
            done();
        }, function (err) {
            done(t('datasets of pool') + ' ' + pool.name + ' (' + ANAS.errText(err) + ')');
        });
    }

    function submitAddLun(win, lunsWin, view, node, iqn) {
        var name = textOf(win, '#lunName');
        if (!name) {
            ANAS.alertMsg('Invalid input', t('Enter a LUN name.'));
            return;
        }
        var kind = kindOf(win);
        var body = { name: name, kind: kind };

        if (kind === 'zvol') {
            var vol = textOf(win, '#zvolPicker');
            if (!vol) {
                ANAS.alertMsg('Invalid input', t('Pick the ZFS volume to export.'));
                return;
            }
            body.backing = vol;
        } else {
            var where = textOf(win, '#filePicker');
            if (!where) {
                ANAS.alertMsg('Invalid input', t('Pick the dataset or AHR pool the image will live on.'));
                return;
            }
            var amount = Number(valOf(win, '#size'));
            var unit = Number(valOf(win, '#unit')) || SIZE_UNITS[0].value;
            if (!amount || isNaN(amount) || amount <= 0) {
                ANAS.alertMsg('Invalid input', t('Enter the image size.'));
                return;
            }
            body.backing = where;
            body.size = Math.round(amount * unit);
        }

        // A blank block size sends NO key — LIO then applies its own 512, which
        // is the honest choice for a create-only property.
        var bs = valOf(win, '#blockSize');
        if (bs !== '' && bs !== undefined && bs !== null) {
            body.blockSize = Number(bs);
        }

        ANAS.runJob({
            node: node,
            method: 'post',
            path: '/iscsi/targets/' + encIqn(iqn) + '/luns',
            body: body,
            view: win,
            failTitle: 'Add LUN failed',
            successMsg: t('LUN added') + ': ' + name,
            onComplete: function () {
                if (!win.destroyed && !win.destroying) {
                    win.close();
                }
                loadLuns(lunsWin, node, iqn);
                loadTargets(view, node, true);
            }
        });
    }

    // ---- Resize LUN dialog -------------------------------------------------

    function splitSize(bytes) {
        var n = Number(bytes) || 0;
        for (var i = SIZE_UNITS.length - 1; i >= 0; i--) {
            var u = SIZE_UNITS[i].value;
            if (n >= u && n % u === 0) {
                return { amount: n / u, unit: u };
            }
        }
        return { amount: n / SIZE_UNITS[0].value, unit: SIZE_UNITS[0].value };
    }

    function openResizeLunDialog(lunsWin, view, node, iqn, rec) {
        if (!rec) {
            return;
        }
        var current = Number(rec.get('size')) || 0;
        if (!current) {
            ANAS.alertMsg('Cannot resize', t('This LUN\'s current size is unknown, so a grow cannot be checked against it.'));
            return;
        }
        var isFile = rec.get('kind') === 'file';
        // The note tells the three states of the session read apart (known
        // sessions, none, not readable), so it reads both facts; the boolean
        // gate rule itself lives in lunMaybeInUse, not here.
        var liveNow = (rec.get('connectedInitiators') || []).length;
        var sessionsUnknown = rec.get('connectedInitiatorsUnknown') === true;
        var split = splitSize(current);
        var win;
        try {
            win = Ext.create('Ext.window.Window', {
                cls: 'anas-win-iscsi-lun-resize',
                title: t('Resize LUN') + ': ' + enc(rec.get('name')),
                modal: true,
                width: 560,
                layout: 'fit',
                items: [{
                    xtype: 'form',
                    itemId: 'form',
                    bodyPadding: 12,
                    border: false,
                    defaults: { anchor: '100%', labelWidth: 180 },
                    items: [
                        {
                            xtype: 'displayfield',
                            itemId: 'currentSize',
                            fieldLabel: t('Current size'),
                            value: enc(fmtBytes(current))
                        },
                        {
                            xtype: 'displayfield',
                            itemId: 'currentSerial',
                            fieldLabel: t('Unit serial'),
                            value: enc(rec.get('serial') || t('(unknown)'))
                        },
                        {
                            xtype: 'numberfield',
                            itemId: 'size',
                            cls: 'anas-fld-lun-resize-size',
                            fieldLabel: t('New size'),
                            minValue: 0,
                            value: split.amount
                        },
                        {
                            xtype: 'combobox',
                            itemId: 'unit',
                            cls: 'anas-fld-lun-resize-unit',
                            fieldLabel: t('Size unit'),
                            store: Ext.create('Ext.data.Store', { fields: ['value', 'label'], data: SIZE_UNITS.slice() }),
                            valueField: 'value',
                            displayField: 'label',
                            queryMode: 'local',
                            editable: false,
                            forceSelection: true,
                            value: split.unit
                        },
                        {
                            xtype: 'component',
                            itemId: 'resizeNote',
                            margin: '6 0 0 0',
                            style: 'color:gray;font-size:11px;',
                            html: enc(isFile
                                ? t('An image-file LUN can only grow, and it cannot grow in place: its size is '
                                    + 'fixed at creation. ANAS deletes the backstore, grows the file and recreates '
                                    + 'it with the SAME unit serial and the SAME attributes, re-mapped at the same '
                                    + 'LUN number — so the initiator sees the same disk, larger. Without that '
                                    + 'replay it would see a different disk.')
                                : t('A ZFS volume grows live: nothing on the iSCSI side changes and the initiator '
                                    + 'sees the new size after a rescan. Shrinking is refused — ZFS truncates '
                                    + 'silently, even under a live session.')
                                + (sessionsUnknown
                                    ? ' ' + t('Whether an initiator is logged in could not be read: the grow is '
                                        + 'allowed and safe, but an initiator that is logged in keeps showing the '
                                        + 'OLD size until it rescans (open-iscsi: iscsiadm -m node -R), and the '
                                        + 'filesystem on top has to be grown separately.')
                                    : (liveNow
                                        ? ' ' + t('' + liveNow + (liveNow === 1 ? ' initiator is' : ' initiators are')
                                            + ' logged in now: the grow is allowed and safe, but each one keeps '
                                            + 'showing the OLD size until it rescans (open-iscsi: iscsiadm -m node -R), '
                                            + 'and the filesystem on top has to be grown separately.')
                                        : '')))
                        }
                    ]
                }],
                buttons: [
                    {
                        text: t('Cancel'),
                        handler: function () {
                            win.close();
                        }
                    },
                    {
                        text: t('Resize'),
                        cls: 'anas-btn-iscsi-lun-resize-submit',
                        handler: function () {
                            try {
                                submitResizeLun(win, lunsWin, view, node, iqn, rec, current);
                            } catch (e) {
                                ANAS.warn('resize LUN submit failed: ' + ANAS.errText(e));
                            }
                        }
                    }
                ]
            });
        } catch (e) {
            ANAS.warn('resize LUN window failed: ' + ANAS.errText(e));
            return;
        }
        win.show();
        return win;
    }

    function submitResizeLun(win, lunsWin, view, node, iqn, rec, current) {
        var amount = Number(valOf(win, '#size'));
        var unit = Number(valOf(win, '#unit')) || SIZE_UNITS[0].value;
        if (!amount || isNaN(amount) || amount <= 0) {
            ANAS.alertMsg('Invalid input', t('Enter a new size.'));
            return;
        }
        var next = Math.round(amount * unit);
        // An UNTOUCHED edit sends nothing and does not reach the daemon.
        if (next === current) {
            ANAS.toast(t('No changes to save'));
            win.close();
            return;
        }
        if (next < current) {
            ANAS.alertMsg('Cannot shrink', t('A LUN can only grow.') + ' '
                + rec.get('name') + ' ' + t('is') + ' ' + fmtBytes(current) + '; '
                + fmtBytes(next) + ' ' + t('is smaller — anything written past the new end would be gone, '
                    + 'and neither ZFS nor LIO would warn.'));
            return;
        }

        ANAS.runJob({
            node: node,
            method: 'put',
            path: '/iscsi/targets/' + encIqn(iqn) + '/luns/' + encodeURIComponent(rec.get('index')),
            body: { size: next },
            view: win,
            failTitle: 'Resize failed',
            successMsg: t('LUN resized') + ': ' + rec.get('name') + ' → ' + fmtBytes(next),
            onComplete: function (job) {
                if (!win.destroyed && !win.destroying) {
                    win.close();
                }
                // The same guidance the Datasets door's grow of this volume
                // carries — the daemon's one sentence, both doors. Surface it,
                // never as a failure (the backup-run pattern).
                var warnings = [];
                try {
                    var result = (job && job.result) || {};
                    if (result.warnings && result.warnings.length) {
                        warnings = result.warnings;
                    }
                } catch (e) {
                    // best-effort summary
                }
                if (warnings.length) {
                    try {
                        Ext.Msg.alert(t('LUN resized with a warning'), ANAS.warningsHtml(warnings));
                    } catch (eMsg) {
                        ANAS.warn(warnings.join(' '));
                    }
                }
                loadLuns(lunsWin, node, iqn);
                loadTargets(view, node, true);
            }
        });
    }

    // ---- Delete LUN --------------------------------------------------------

    function deleteLun(lunsWin, view, node, iqn, rec) {
        if (!rec) {
            return;
        }
        var backing = rec.get('backingPath');
        var kind = rec.get('kind');
        ANAS.confirmAndRun({
            node: node,
            method: 'del',
            path: '/iscsi/targets/' + encIqn(iqn) + '/luns/' + encodeURIComponent(rec.get('index')),
            view: lunsWin,
            confirmWindow: true,
            confirmTitle: 'Delete LUN',
            confirmIntro: t('Unmapping LUN') + ' ' + enc(rec.get('index')) + ' (' + enc(rec.get('name')) + '). '
                + t('The backing object is kept unless you tick the box:'),
            confirmButtonText: t('Delete'),
            // The destructive half is a deliberate second choice, not a default.
            // It is BOUND (cr.40, cr.44's confirmBind): the first request
            // spells `?destroyBacking=false` out, and ticking the box re-sends
            // the unconfirmed request with `?destroyBacking=true`, so the
            // daemon's "WILL be destroyed" warning and a code for exactly that
            // request replace the window's before OK can be pressed.
            // The volume ONLY: the daemon refuses a zvol that still has
            // snapshots (M5) and never sweeps them.
            extraItems: [{
                xtype: 'checkbox',
                itemId: 'destroyBacking',
                cls: 'anas-chk-destroy-backing',
                boxLabel: t('Also destroy') + ' ' + enc(backing || '')
                    + (kind === 'zvol' ? ' (' + t('the volume only; a volume with snapshots is refused') + ')' : ''),
                checked: false,
                confirmBind: { query: 'destroyBacking' }
            }],
            failTitle: 'Delete failed',
            successMsg: t('LUN deleted') + ': ' + rec.get('name'),
            onComplete: function () {
                loadLuns(lunsWin, node, iqn);
                loadTargets(view, node, true);
            }
        });
    }

    // ---- Target edit entry (needs the FULL detail) -------------------------

    function openTargetEdit(view, node, rec) {
        if (!rec) {
            return;
        }
        // Pre-fill must reflect the ENTRY exactly, so the edit dialog opens on
        // the detail read, never on the grid row's summary.
        ANAS.api.get(node, '/iscsi/targets/' + encIqn(rec.get('iqn'))).then(function (res) {
            var detail = res && res.data;
            if (!detail) {
                ANAS.alertMsg('Edit failed', t('Could not read this target.'));
                return;
            }
            openTargetDialog(view, node, detail);
        }, function (err) {
            // A dialog that cannot read what it is editing must not open on
            // defaults and then save them over the real entry.
            ANAS.alertMsg('Edit failed', ANAS.errText(err));
        });
    }

    // ---- View --------------------------------------------------------------

    function iscsiView(node) {
        var store = Ext.create('Ext.data.Store', {
            fields: [
                'iqn', 'name', 'ownership', 'ownershipReason', 'ownershipDetail',
                { name: 'tpgTag', type: 'auto' },
                { name: 'enabled', type: 'auto' },
                { name: 'portals', type: 'auto' },
                { name: 'lunCount', type: 'auto' },
                { name: 'aclCount', type: 'auto' },
                { name: 'sessionCount', type: 'auto' },
                { name: 'sessionsUnknown', type: 'auto' },
                { name: 'security', type: 'auto' },
                { name: 'present', type: 'auto' },
                { name: 'persisted', type: 'auto' },
                { name: 'missingLunCount', type: 'auto' },
                { name: 'portalsWithoutInterfaceCount', type: 'auto' },
                { name: 'restoreMark', type: 'auto' },
                { name: 'raw', type: 'auto' }
            ],
            data: [],
            sorters: [{ property: 'iqn', direction: 'ASC' }]
        });

        var tbar = [
            {
                text: t('Reload'),
                cls: 'anas-btn-refresh anas-btn-iscsi-refresh',
                iconCls: 'fa fa-refresh',
                handler: function (btn) {
                    loadTargets(btn.up('#iscsiView'), node);
                }
            },
            {
                text: t('Create Target…'),
                itemId: 'iscsiCreate',
                cls: 'anas-btn-iscsi-create',
                iconCls: 'fa fa-plus',
                handler: function (btn) {
                    openTargetDialog(btn.up('#iscsiView'), node, null);
                }
            },
            '-',
            {
                text: t('Edit'),
                itemId: 'iscsiEdit',
                cls: 'anas-btn-iscsi-edit',
                iconCls: 'fa fa-pencil',
                disabled: true,
                handler: function (btn) {
                    var view = btn.up('#iscsiView');
                    openTargetEdit(view, node, selectedTarget(gridOf(view)));
                }
            },
            {
                text: t('Disable'),
                itemId: 'iscsiToggle',
                cls: 'anas-btn-iscsi-toggle',
                iconCls: 'fa fa-ban',
                disabled: true,
                handler: function (btn) {
                    var view = btn.up('#iscsiView');
                    toggleTarget(view, node, selectedTarget(gridOf(view)));
                }
            },
            {
                text: t('LUNs…'),
                itemId: 'iscsiLuns',
                cls: 'anas-btn-iscsi-luns',
                iconCls: 'fa fa-hdd-o',
                disabled: true,
                handler: function (btn) {
                    var view = btn.up('#iscsiView');
                    openLunsWindow(view, node, selectedTarget(gridOf(view)));
                }
            },
            {
                text: t('Delete'),
                itemId: 'iscsiDelete',
                cls: 'anas-btn-iscsi-delete',
                iconCls: 'fa fa-trash',
                disabled: true,
                handler: function (btn) {
                    var view = btn.up('#iscsiView');
                    deleteTarget(view, node, selectedTarget(gridOf(view)));
                }
            },
            '->',
            {
                // Node-level, not per-target: a restore hole is a property of
                // the boot, and one repair puts back every LUN whose backing
                // object is available again. Disabled — with the reason in the
                // tooltip — whenever there is nothing to do or the storage is
                // still missing.
                text: t('Repair'),
                itemId: 'iscsiRepair',
                cls: 'anas-btn-iscsi-repair',
                iconCls: 'fa fa-wrench',
                disabled: true,
                handler: function (btn) {
                    var view = btn.up('#iscsiView');
                    repairHoles(view, node);
                }
            }
        ];

        return {
            xtype: 'panel',
            itemId: 'iscsiView',
            cls: 'anas-view anas-view-iscsi',
            title: t('iSCSI'),
            layout: { type: 'vbox', align: 'stretch' },
            border: false,
            items: [
                {
                    xtype: 'component',
                    itemId: 'iscsiEnvelope',
                    cls: 'anas-iscsi-envelope',
                    hidden: true,
                    html: ''
                },
                {
                    xtype: 'gridpanel',
                    itemId: 'iscsiGrid',
                    cls: 'anas-grid-iscsi',
                    flex: 1,
                    border: false,
                    store: store,
                    selModel: { mode: 'SINGLE' },
                    emptyText: t('No iSCSI targets on this node'),
                    viewConfig: {
                        getRowClass: function (record) {
                            try {
                                return record.get('ownership') === 'anas' ? '' : 'anas-iscsi-foreign-row';
                            } catch (e) {
                                return '';
                            }
                        }
                    },
                    columns: [
                        { text: t('Name'), dataIndex: 'name', width: 150, renderer: renderName },
                        { text: t('IQN'), dataIndex: 'iqn', flex: 2, minWidth: 260, renderer: renderIqn },
                        { text: t('Portals'), dataIndex: 'portals', flex: 1, minWidth: 170, sortable: false, menuDisabled: true, renderer: renderPortals },
                        { text: t('LUNs'), dataIndex: 'lunCount', width: 130, align: 'center', renderer: renderLunCount },
                        { text: t('Sessions'), dataIndex: 'sessionCount', width: 110, align: 'center', renderer: renderSessions },
                        { text: t('Auth'), dataIndex: 'security', width: 100, align: 'center', sortable: false, menuDisabled: true, renderer: renderAuth },
                        { text: t('State'), dataIndex: 'enabled', width: 110, align: 'center', renderer: renderEnabled },
                        { text: t('Managed by'), dataIndex: 'ownership', width: 110, align: 'center', menuDisabled: true, renderer: renderOwnership }
                    ],
                    tbar: ANAS.tbar(tbar),
                    listeners: {
                        selectionchange: function (selModel, selected) {
                            var grid = this;
                            if (grid.anasReloading && !(selected && selected.length)) {
                                return;
                            }
                            updateButtons(grid);
                        },
                        itemdblclick: function (grid, rec) {
                            if (!rec || rec.get('ownership') !== 'anas') {
                                return;
                            }
                            openTargetEdit(grid.up('#iscsiView'), node, rec);
                        }
                    }
                }
            ],
            listeners: {
                afterrender: function (view) {
                    loadTargets(view, node);
                },
                activate: function (view) {
                    loadTargets(view, node, true);
                }
            }
        };
    }

    // ---- View registration -------------------------------------------------

    ANAS.views['iscsi'] = {
        itemId: 'anas-iscsi',
        text: t('iSCSI'),
        iconCls: 'fa fa-hdd-o',
        factory: function (node) {
            try {
                return iscsiView(node);
            } catch (e) {
                ANAS.warn('iscsi view failed: ' + ANAS.errText(e));
                return ANAS.errorPanel(ANAS.errText(e));
            }
        }
    };
})();
