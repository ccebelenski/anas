/*
 * ANAS — gateway API helper (ANAS.api).
 *
 * The browser talks to the ANAS gateway through PVE's own front door: every
 * call goes to the same :8006 origin that serves the PVE UI, under the `/anas`
 * base path (story 12.2 — docs/PROXY-TRANSPORT-DESIGN.md). pveproxy's additive
 * hook strips `/anas` and forwards to the loopback gateway. Same origin means
 * PVEAuthCookie flows on its own (credentials: 'include'), no CORS, and no
 * separate cert exception. The <node> path segment lets the gateway
 * route/forward per-node server-side; the browser never contacts another node.
 *
 *   /anas/api/nodes/<node>/v1<path>   (resolved against the :8006 UI origin)
 *
 * All calls return a Promise. Non-2xx rejects with an Error carrying `.status`
 * and `.body` (the parsed ApiError body when available). 202 is 2xx, so it
 * resolves with the parsed body ({ job }).
 */
(function () {
    'use strict';

    var ANAS = window.ANAS || (window.ANAS = {});

    // Single base prefix for every gateway call. Relative, so it resolves
    // against the current (:8006) origin; pveproxy proxies /anas to the
    // loopback gateway, which strips the prefix — its route table is unchanged.
    var API_BASE = '/anas';

    function nodeBase(node) {
        return API_BASE + '/api/nodes/' + encodeURIComponent(node) + '/v1';
    }

    // The current PVE CSRF token, or null when the PVE global does not carry one
    // (not yet logged in, or a page outside the PVE UI). Never throws.
    function csrfToken() {
        var pve = window.Proxmox;
        var token = pve && pve.CSRFPreventionToken;
        return (typeof token === 'string' && token.length > 0) ? token : null;
    }

    // Low-level fetch → Promise. Parses JSON when the response advertises it,
    // otherwise text. Resolves on 2xx (incl. 202), rejects otherwise with an
    // Error carrying .status, .body, and (for 409 confirmation) .confirmCode /
    // .confirmExpires read from the X-Anas-Confirm-* response headers.
    // `opts` may carry { confirmCode } — resent as the X-Anas-Confirm header to
    // proceed through a dangerous operation's confirmation gate.
    function doFetch(method, url, body, opts) {
        opts = opts || {};
        return new Promise(function (resolve, reject) {
            if (typeof fetch !== 'function') {
                var noFetch = new Error('fetch API unavailable');
                noFetch.status = 0;
                reject(noFetch);
                return;
            }

            var fetchOpts = {
                method: method,
                credentials: 'include',
                headers: { Accept: 'application/json' },
            };
            if (body !== undefined && body !== null) {
                fetchOpts.headers['Content-Type'] = 'application/json';
                fetchOpts.body = JSON.stringify(body);
            }
            if (opts.confirmCode) {
                fetchOpts.headers['X-Anas-Confirm'] = opts.confirmCode;
            }
            // PVE's CSRF token (cr.25a, docs/WAVE2-DESIGN.md §3), sent on every
            // request. Read from the PVE global at CALL time, never cached: PVE
            // replaces it on every ticket renewal and a kept copy expires after
            // 2 h. Absent global → header omitted, the request goes out as before.
            var csrf = csrfToken();
            if (csrf) {
                fetchOpts.headers.CSRFPreventionToken = csrf;
            }

            fetch(url, fetchOpts).then(function (res) {
                // Version-skew visibility (12.1): the gateway stamps every
                // response with its own version. Remember the latest sighting;
                // the health probe compares it against the UI build and the
                // node's daemon version.
                try {
                    var gwVersion = res.headers.get('x-anas-version');
                    if (gwVersion) {
                        ANAS.gatewayVersion = gwVersion;
                    }
                } catch (hv) {
                    // header unreadable — skew check simply has less to compare
                }
                // Read as text, then attempt JSON — the gateway always speaks
                // JSON, but reading text first keeps error bodies intact even
                // when a proxy strips or mangles the Content-Type header.
                res.text().then(function (text) {
                    var data = text;
                    if (text) {
                        try {
                            data = JSON.parse(text);
                        } catch (e) {
                            // leave as raw text if not JSON
                        }
                    }
                    if (res.status >= 200 && res.status < 300) {
                        resolve(data);
                        return;
                    }
                    var msg = 'HTTP ' + res.status;
                    if (data && data.error && data.error.message) {
                        msg = data.error.message;
                    } else if (res.statusText) {
                        msg = res.statusText;
                    }
                    var err = new Error(msg);
                    err.status = res.status;
                    err.body = data;
                    // Confirmation contract (409): surface the code + expiry so
                    // callers can prompt and resend. Headers are exposed via CORS.
                    try {
                        err.confirmCode = res.headers.get('x-anas-confirm-code') || null;
                        err.confirmExpires = res.headers.get('x-anas-confirm-expires') || null;
                    } catch (he) {
                        // headers unreadable — leave undefined
                    }
                    reject(err);
                }, function (bodyErr) {
                    var e2 = new Error('failed to read response body: ' + (bodyErr && bodyErr.message));
                    e2.status = res.status;
                    reject(e2);
                });
            }, function (networkErr) {
                // Connection refused / TLS / DNS — treated as "not reachable".
                var e = new Error((networkErr && networkErr.message) || 'network error');
                e.status = 0;
                reject(e);
            });
        });
    }

    var api = {};

    // Per-node request. `path` is relative to /v1 and must start with '/'.
    // `opts` (optional) may carry { confirmCode } for the confirmation flow.
    api.request = function (method, node, path, body, opts) {
        return doFetch(method, nodeBase(node) + path, body, opts);
    };

    api.get = function (node, path) {
        return api.request('GET', node, path);
    };
    api.post = function (node, path, body, opts) {
        return api.request('POST', node, path, body, opts);
    };
    api.put = function (node, path, body, opts) {
        return api.request('PUT', node, path, body, opts);
    };
    api.del = function (node, path, opts) {
        return api.request('DELETE', node, path, undefined, opts);
    };

    // Per-NODE availability probe (cluster-correct). Hits the node-scoped daemon
    // health through the gateway proxy: on the local node (or a peer that also
    // runs ANAS) the daemon answers 200 and the view renders; on a node WITHOUT
    // ANAS the gateway can't reach its peer and returns 502 (or the peer's :8006
    // 404s /anas), so this rejects and the caller shows the clean "not installed
    // on this node" panel.
    // (A LOCAL /api/health probe would always pass when connected through an
    // ANAS node — views on ANAS-less peers would render, then error raw.)
    api.health = function (node) {
        return doFetch('GET', nodeBase(node) + '/health');
    };

    ANAS.api = api;

    // ---- Shared mutation helpers ----
    //
    // Every ANAS mutation is a job (202 + { job }). runJob submits the mutation
    // and polls the job to completion, so views don't each re-implement polling.
    //
    // opts:
    //   node, method ('post'|'put'|'del'), path, body, confirmCode
    //   view       — a component; polling stops if it is destroyed
    //   maxMs      — the attention window (default 15000): past it a still-
    //                running job announces itself once (cr.45), polling continues
    //   what       — short noun phrase for the still-running / lost sentences;
    //                falls back to 'The job' (the daemon's operation id is an
    //                internal key, never shown to the operator)
    //   successMsg — toast on completion
    //   failTitle  — alert title on failure (default 'Operation failed')
    //   onComplete(job) / onFailed(job) / onConfirm(err) — callbacks.
    //                onComplete fires ONLY on `completed` (cr.45); a job whose
    //                outcome is unknown (the daemon lost it, contact lost) goes
    //                to onLost(err) if given, else onFailed(null) — the reload
    //                every panel's onFailed already does.
    //   onCancelled(job) — the job ended `cancelled` (rclone.5); without it a
    //                toast carries the daemon's reason
    //   onStillRunning(job) — once, when the job is still running past maxMs;
    //                without it a default toast points at Recent activity
    // onConfirm receives the rejected 409 Error (with .confirmCode) so callers
    // can prompt and retry with { confirmCode }. If absent, ANAS.confirmAndRun
    // wraps this for the standard prompt flow.
    ANAS.runJob = function (opts) {
        var node = opts.node;
        var method = (opts.method || 'post').toLowerCase();
        var reqOpts = opts.confirmCode ? { confirmCode: opts.confirmCode } : undefined;
        var call;
        if (method === 'put') {
            call = api.put(node, opts.path, opts.body, reqOpts);
        } else if (method === 'del' || method === 'delete') {
            call = api.del(node, opts.path, reqOpts);
        } else {
            call = api.post(node, opts.path, opts.body, reqOpts);
        }
        return call.then(function (res) {
            var job = res && res.job;
            if (!job || !job.id) {
                if (opts.onComplete) { opts.onComplete(null); }
                return;
            }
            // Fires the moment the daemon ACCEPTS the job (202) — long-job
            // dialogs close/disable here; onComplete still fires at the end.
            if (opts.onSubmitted) {
                try { opts.onSubmitted(job); } catch (eSub) { ANAS.warn('onSubmitted failed: ' + ANAS.errText(eSub)); }
            }
            ANAS.pollJob(node, job.id, opts);
        }, function (err) {
            if (err && err.status === 409 && err.confirmCode && opts.onConfirm) {
                opts.onConfirm(err);
                return;
            }
            jobRejected(opts, err);
        });
    };

    // A mutation the daemon refused outright: the failure alert carrying the
    // daemon's own sentence FIRST, and onFailed rides the alert's dismiss
    // callback (cr.48g, D14). Ext.Msg is ONE singleton box: raising the reload
    // first let a failing reload's own alert replace the refusal ~0.1 s later
    // and the operator never read why the save was refused. The callback form
    // is the only ordering Ext.Msg honours — the refusal is up, and the reload
    // (and any alert it fails with) starts only after the operator dismisses.
    function jobRejected(opts, err) {
        function reload() {
            if (opts.onFailed) { opts.onFailed(null); }
        }
        try {
            // Encoded: daemon text can carry remote-controlled stderr (review M5).
            Ext.Msg.alert(ANAS.t(opts.failTitle || 'Operation failed'), ANAS.enc(ANAS.errText(err)), reload);
        } catch (e) {
            // No box could be raised; the recovery still runs, exactly once.
            ANAS.warn(ANAS.errText(err));
            reload();
        }
    }

    // pollJob's own boxes, ONE at a time (cr5.jw review F1). Ext.Msg is one
    // singleton: a second alert REPLACES the first and the first call's
    // callback is never called, so two jobs ending close together lost the
    // first door's onComplete for ever (no reload, no window close). A box
    // raised here waits for the one before it; its callback runs once, on its
    // dismiss. A box something ELSE replaced (a door's own alert) cannot be
    // dismissed any more: where Ext.Msg can say whether it is showing, a
    // check once a second runs the callback when the box is gone, so the
    // door still gets its onComplete (the replaced text is lost; the door is
    // not left stuck).
    var boxQueue = [];
    var boxUp = false;
    function nextBox() {
        if (boxUp || !boxQueue.length) { return; }
        var box = boxQueue.shift();
        var finished = false;
        boxUp = true;
        function finish() {
            if (finished) { return; }
            finished = true;
            boxUp = false;
            try {
                if (box.fn) { box.fn(); }
            } finally {
                nextBox();
            }
        }
        function watch() {
            if (finished) { return; }
            var showing = true;
            try { showing = Ext.Msg.isVisible(); } catch (e) { showing = true; }
            if (!showing) { finish(); return; }
            setTimeout(watch, 1000);
        }
        try {
            Ext.Msg.alert(box.title, box.html, finish);
        } catch (e) {
            ANAS.warn(box.plain);
            finish();
            return;
        }
        if (!finished && typeof Ext.Msg.isVisible === 'function') { setTimeout(watch, 1000); }
    }
    // title and html are final (translated, encoded); plain is the console
    // fallback when no box can be raised; fn (optional) runs once.
    function queueBox(title, html, plain, fn) {
        boxQueue.push({ title: title, html: html, plain: plain, fn: fn });
        nextBox();
    }

    // A job the daemon COMPLETED (cr5.jw): its result may carry operator
    // warnings — the ONE place that shows them, so every door gets them and
    // no door can forget. Order mirrors jobRejected's Ext.Msg-singleton rule:
    // the success toast is already up (pollJob raised it), the warnings box
    // follows, and onComplete rides the box's DISMISS callback — the reload a
    // door does starts only after the operator has read the warnings, and a
    // reload's own alert cannot bury them. With no warnings this is exactly
    // today's branch: onComplete at once. If the box cannot be raised the
    // joined warnings go to the console and onComplete still runs, once.
    function jobCompleted(opts, job) {
        function done() {
            // The box can stay up for as long as the operator likes: a view
            // that went away meanwhile gets no callback, as a view that goes
            // away mid-poll gets none.
            var view = opts.view;
            if (view && (view.destroyed || view.destroying)) { return; }
            if (opts.onComplete) { opts.onComplete(job); }
        }
        // Two opt-outs, both existing concepts: alerts === false (a dialog
        // that shows the job's outcome INLINE — ANAS.readJob) shows no box;
        // warnings === false means the door renders the warnings itself in a
        // richer way (the backup run's prune/warnings/notices merge).
        if (opts.alerts === false || opts.warnings === false) {
            done();
            return;
        }
        var warnings = ANAS.jobWarnings(job);
        if (!warnings.length) {
            done();
            return;
        }
        // warningsHtml encodes each item (daemon text can carry
        // remote-controlled stderr, review M5). Through the queue: one box at
        // a time, done() once.
        queueBox(opts.warningsTitle || ANAS.t('Completed with warnings'),
            ANAS.warningsHtml(warnings), warnings.join(' '), done);
    }

    // Poll one job to its end (cr.45, docs/WAVE3-DESIGN.md §7.2).
    //
    // Cadence: every 0.5 s for the first 5 s, then every 2 s. A job still
    // running past maxMs (the attention window) fires onStillRunning once —
    // default: a toast pointing at the Dashboard's Recent activity — and the
    // poll slows to every 5 s while the view lives. onComplete fires ONLY on
    // `completed`; the old "still running at the end of the budget → treat as
    // done" was the F9 defect (a completion reload while md was still working,
    // and a later failure never alerted).
    //
    // Poll errors: a 404 means the daemon restarted and the job is gone —
    // terminal "lost". Anything else (network, 502/503/504 from the proxy)
    // retries after 1, 2, 4, 8, 10, 10 … s; the first success resumes normal
    // polling. 60 s without any successful poll is terminal "lost contact".
    // Both terminals alert, then call onLost(err) if given, else onFailed(null)
    // — every panel's onFailed reloads/re-enables what onSubmitted disabled,
    // which is the right recovery when the outcome is unknown (jobRejected
    // already calls onFailed(null) the same way).
    //
    // Both windows are WALL-CLOCK (cr.45 review): elapsed() runs from the
    // moment polling began and sinceOk() from the last SUCCESSFUL poll's
    // arrival — a request that takes a long time to answer counts as time the
    // job was being watched / contact was missing, not just the scheduled
    // delays. Date.now() drives them, so a fake clock in a harness can too.
    //
    // cr.48, two additive options for a dialog that shows a job's outcome
    // INLINE (ANAS.readJob): `alerts: false` drops the failed / lost modals
    // (the callbacks still fire, with the same arguments), and
    // `onRunning(job)` fires on every poll that finds the job not yet ended —
    // its progress line is on it.
    //
    // cr5.jw, the completion rule: when a `completed` job's result carries
    // operator warnings (ANAS.jobWarnings), pollJob itself shows them —
    // every door, whether or not its onComplete remembers to. Order: the
    // success toast first (as ever), then the box; onComplete fires from the
    // box's dismiss callback exactly once (the same Ext.Msg-singleton rule
    // as jobRejected). `warningsTitle` replaces the default 'Completed with
    // warnings' title with one the DOOR translated; `warnings: false` opts a
    // door out because it renders them itself, richer (the backup run).
    // `alerts: false` skips the box too — an inline-outcome dialog.
    ANAS.pollJob = function (node, jobId, opts) {
        var maxMs = opts.maxMs || 15000;
        var view = opts.view;
        var beganAt = Date.now();   // wall clock when the poll loop started
        var lastOkAt = beganAt;     // wall clock of the last SUCCESSFUL poll
        var retryIdx = 0;
        var announced = false;
        var subject = opts.what || '';
        var RETRY_MS = [1000, 2000, 4000, 8000, 10000]; // then 10000 forever
        var LOST_CONTACT_MS = 60000;
        function dead() {
            return view && (view.destroyed || view.destroying);
        }
        // The "<what>" of the still-running / lost-contact sentences: the
        // caller's label, else a generic noun.
        function what() {
            return subject || ANAS.t('The job');
        }
        // Terminal "lost": alert, then onLost(err) or onFailed(null).
        function lost(err, title, body) {
            if (opts.alerts !== false) {
                try {
                    Ext.Msg.alert(title, body);
                } catch (e) {
                    ANAS.warn(ANAS.errText(err));
                }
            }
            if (opts.onLost) { opts.onLost(err); }
            else if (opts.onFailed) { opts.onFailed(null); }
        }
        // Wall time since polling began — drives the cadence and maxMs
        // still-running announcement (a request in flight is time on it).
        function elapsed() {
            return Date.now() - beganAt;
        }
        // Wall time since the last SUCCESSFUL poll — drives lost-contact
        // (before the first success, since the loop began).
        function sinceOk() {
            return Date.now() - lastOkAt;
        }
        function nextDelay() {
            if (announced) { return 5000; }
            return elapsed() >= 5000 ? 2000 : 500;
        }
        function schedule(ms) {
            setTimeout(function () {
                if (dead()) { return; }
                tick();
            }, ms);
        }
        function tick() {
            if (dead()) { return; }
            api.get(node, '/jobs/' + encodeURIComponent(jobId)).then(function (res) {
                if (dead()) { return; }
                lastOkAt = Date.now();
                retryIdx = 0;
                var job = res && res.job;
                var status = job && job.status;
                if (status === 'completed') {
                    if (opts.successMsg) { ANAS.toast(opts.successMsg); }
                    jobCompleted(opts, job);
                    return;
                }
                // rclone.5: a job an operator cancelled. Not a failure (no
                // modal) and not a completion (no success toast) — its own
                // callback when the caller has one, else one toast carrying
                // the daemon's "cancelled by <user> at <time>".
                if (status === 'cancelled') {
                    if (opts.onCancelled) {
                        opts.onCancelled(job);
                    } else {
                        var why = job && job.result && job.result.reason;
                        ANAS.toast(ANAS.t('Cancelled') + (why ? ': ' + why : ''));
                    }
                    return;
                }
                if (status === 'failed') {
                    var msg = (job && job.error && job.error.message) || ANAS.t('unknown error');
                    if (opts.alerts !== false) {
                        // Encoded: the job's error is daemon text (review M5).
                        // Through the queue (cr5.jw): a failure must not
                        // replace another job's warnings box, nor be replaced.
                        queueBox(ANAS.t(opts.failTitle || 'Operation failed'), ANAS.enc(msg), msg);
                    }
                    if (opts.onFailed) { opts.onFailed(job); }
                    return;
                }
                if (opts.onRunning) {
                    try {
                        opts.onRunning(job);
                    } catch (eRun) {
                        ANAS.warn('onRunning failed: ' + ANAS.errText(eRun));
                    }
                }
                if (!announced && elapsed() >= maxMs) {
                    announced = true;
                    if (opts.onStillRunning) {
                        opts.onStillRunning(job);
                    } else {
                        // ANAS.toast encodes its body; the subject rides inside it.
                        ANAS.toast(what() + ' '
                            + ANAS.t('is still running — the Dashboard\'s Recent activity shows when it ends'));
                    }
                }
                schedule(nextDelay());
            }, function (err) {
                if (dead()) { return; }
                if (err && err.status === 404) {
                    // Jobs live in the daemon's memory: a 404 means it
                    // restarted and this job's outcome is unknowable here.
                    lost(err, ANAS.t('Job lost'),
                        ANAS.t('The node no longer knows this job (the ANAS daemon restarted). Check the object before retrying.'));
                    return;
                }
                ANAS.warn('job poll failed: ' + ANAS.errText(err));
                if (sinceOk() >= LOST_CONTACT_MS) {
                    // D6: the <what> (a caller's label, or the capitalised
                    // default "The job") leads its OWN sentence — never "while
                    // The job was running" with the capitalised subject dropped
                    // mid-sentence. opts.what is NOT lowercased.
                    lost(err, ANAS.t('Lost contact'),
                        ANAS.t('Lost contact with the node') + '. ' + ANAS.enc(what()) + ' '
                        + ANAS.t('was still running when contact was lost; it may still be running. Refresh to see the result.'));
                    return;
                }
                schedule(RETRY_MS[Math.min(retryIdx++, RETRY_MS.length - 1)]);
            });
        }
        schedule(500);
    };

    // ---- Slow READS as cancellable jobs (cr.48) ----
    //
    // The cloud sync preview, the rclone remote Test and the PBS catalog
    // listing answer 202 + a job whose operation starts `read.` (operator
    // ruling 2026-10-15): the dialog shows progress while it waits, and its
    // Cancel goes through the ONE job-cancel door, which stops a read without
    // a confirm (nothing a stopped read leaves behind needs one). This helper
    // is the whole client side, so the three dialogs cannot drift:
    //
    //   opts: node, path, body, view (polling stops when it is destroyed),
    //         what (noun phrase for the lost-contact case)
    //   Exactly ONE of these ends every request:
    //     onResult(result, job) — completed; `job.result` is the answer. A
    //                             daemon that predates cr.48 answers the read
    //                             with 200 + `data` — handed over the same way
    //                             (job null).
    //     onError(message, errOrJob) — refused at the door (400/404/503…) or
    //                             the job failed. `message` is the daemon's
    //                             own text, RAW — the caller encodes it.
    //     onCancelled(job)      — the job ended cancelled.
    //     onLost(message, err)  — the outcome is unknown (the daemon restarted
    //                             and forgot the job, or contact was lost).
    //   And along the way: onSubmitted(job) at the 202, onProgress(text, job)
    //   on every poll while it runs (the job's progress line, '' when none),
    //   onCancelling() once a cancel is under way, onCancelFailed(message) when
    //   the daemon could not stop it (the read goes on; the poll still ends it).
    //
    // Returns a handle: cancel() asks to stop it (false when it has already
    // ended or a cancel is already under way); cancel({ quiet: true }) is for a
    // dialog that is closing or superseding its own request — no callbacks,
    // errors ignored, sent even after the view is gone so the read never runs
    // on for nobody.
    ANAS.readJob = function (opts) {
        var state = { jobId: null, wanted: false, quiet: false, retry: false, done: false, quietTries: 0 };
        function dead() {
            var v = opts.view;
            return !!(v && (v.destroyed || v.destroying));
        }
        function call(name) {
            if (state.quiet || typeof opts[name] !== 'function') { return; }
            var args = Array.prototype.slice.call(arguments, 1);
            try {
                opts[name].apply(null, args);
            } catch (e) {
                ANAS.warn('readJob ' + name + ' failed: ' + ANAS.errText(e));
            }
        }
        // Each terminal outcome reaches its callback exactly once.
        function end(name) {
            if (state.done) { return; }
            state.done = true;
            call.apply(null, arguments);
        }
        function errorCode(err) {
            return err && err.body && err.body.error && err.body.error.code;
        }
        function sendCancel() {
            if (state.done || !state.jobId) { return; }
            state.retry = false;
            ANAS.api.post(opts.node, '/jobs/' + encodeURIComponent(state.jobId) + '/cancel', {}).then(function () {
                // Accepted: the poll reports the cancelled job.
            }, function (err) {
                if (state.done) { return; }
                var code = errorCode(err);
                if (state.quiet) {
                    // Nobody is watching: a QUEUED read whose dialog closed is
                    // asked again every 2 s for two minutes, so it does not
                    // start and run for nobody. Everything else is dropped.
                    if (err && err.status === 409 && code === 'NOT_CANCELLABLE' && state.quietTries < 60) {
                        state.quietTries++;
                        setTimeout(sendCancel, 2000);
                    }
                    return;
                }
                // It ended on its own meanwhile, is already being cancelled,
                // or the daemon forgot it: the poll says what happened.
                if (err && (err.status === 404 || (err.status === 409 && code === 'CONFLICT'))) { return; }
                // Still QUEUED: a job registers its stop when it starts. Ask
                // again on the first poll that finds it running.
                if (err && err.status === 409 && code === 'NOT_CANCELLABLE') {
                    state.retry = true;
                    return;
                }
                state.wanted = false;
                call('onCancelFailed', ANAS.errText(err));
            });
        }
        var handle = {
            cancel: function (o) {
                var quiet = !!(o && o.quiet);
                if (state.done) { return false; }
                if (quiet) {
                    state.quiet = true;
                } else if (state.wanted) {
                    return false;
                }
                var first = !state.wanted;
                state.wanted = true;
                if (!quiet) { call('onCancelling'); }
                if (first && state.jobId) { sendCancel(); }
                return true;
            },
            // The job id once the daemon accepted it (null before the 202).
            jobId: function () { return state.jobId; },
        };
        ANAS.api.post(opts.node, opts.path, opts.body).then(function (res) {
            var job = res && res.job;
            if (!job || !job.id) {
                // A daemon that predates cr.48 answers the read synchronously.
                if (res && res.data !== undefined) {
                    end('onResult', res.data, null);
                } else {
                    end('onError', ANAS.t('The node answered without a result.'), null);
                }
                return;
            }
            state.jobId = job.id;
            if (state.wanted) {
                // Cancelled (or closed) before the 202 arrived.
                sendCancel();
            }
            if (state.quiet || dead()) {
                if (!state.wanted) {
                    state.wanted = true;
                    state.quiet = true;
                    sendCancel();
                }
                return;
            }
            call('onSubmitted', job);
            ANAS.pollJob(opts.node, job.id, {
                view: opts.view,
                what: opts.what,
                alerts: false,
                // The dialog IS the progress display: no "still running" toast.
                onStillRunning: function () {},
                onRunning: function (j) {
                    if (state.done) { return; }
                    if (state.retry && j && j.status === 'running') { sendCancel(); }
                    call('onProgress', '' + ((j && j.progress) || ''), j);
                },
                onComplete: function (j) { end('onResult', j ? j.result : null, j); },
                onFailed: function (j) {
                    end('onError', (j && j.error && j.error.message) || ANAS.t('unknown error'), j);
                },
                onCancelled: function (j) { end('onCancelled', j); },
                onLost: function (err) {
                    end('onLost', err && err.status === 404
                        ? ANAS.t('The node no longer knows this request (the ANAS daemon restarted). Try again.')
                        : ANAS.t('Lost contact with the node while waiting for the answer. Try again.'), err);
                },
            });
        }, function (err) {
            end('onError', ANAS.errText(err), err);
        });
        return handle;
    };

    // The completed job's operator warnings — the ONE reader of that result
    // field (cr5.jw). `job.result.warnings` when it is an array, keeping only
    // its non-empty string items; anything else (absent, null, a string, an
    // object) means no warnings. Used by the completed branch above, and by
    // any door that renders the list itself (warnings: false).
    ANAS.jobWarnings = function (job) {
        var result = (job && job.result) || {};
        var warnings = result.warnings;
        if (!Array.isArray(warnings)) { return []; }
        var out = [];
        for (var i = 0; i < warnings.length; i++) {
            if (typeof warnings[i] === 'string' && warnings[i]) { out.push(warnings[i]); }
        }
        return out;
    };

    // Server-warnings → HTML bullet list. Single source for the
    // '<ul><li>…</li></ul>' builder that confirmAndRun and every hand-rolled
    // destructive-confirm window used to copy. Empty/absent → '' (no stray list).
    ANAS.warningsHtml = function (warnings) {
        warnings = warnings || [];
        if (!warnings.length) { return ''; }
        return '<ul><li>' + warnings.map(function (w) {
            return ANAS.enc(w);
        }).join('</li><li>') + '</li></ul>';
    };

    // Shallow-copy an opts object (own enumerable keys only).
    function shallowCopy(o) {
        var out = {};
        var k;
        for (k in o) { if (o.hasOwnProperty(k)) { out[k] = o[k]; } }
        return out;
    }

    // Build the confirmed-resend runJob opts from the original opts + the 409's
    // confirm code, folding in an optional { pathSuffix, bodyPatch } from a
    // widget dialog's mapConfirm.
    function buildRetry(opts, err, extra) {
        var retry = shallowCopy(opts);
        retry.confirmCode = err.confirmCode;
        extra = extra || {};
        if (extra.pathSuffix) {
            // A path that already carries a query (a bound option, cr.44)
            // takes the suffix's parameters after `&`, never a second `?`.
            var suffix = extra.pathSuffix;
            if (suffix.charAt(0) === '?' && opts.path.indexOf('?') >= 0) { suffix = '&' + suffix.slice(1); }
            retry.path = opts.path + suffix;
        }
        if (extra.bodyPatch) {
            var body = shallowCopy(opts.body || {});
            var pk;
            for (pk in extra.bodyPatch) {
                if (extra.bodyPatch.hasOwnProperty(pk)) { body[pk] = extra.bodyPatch[pk]; }
            }
            retry.body = body;
        }
        return retry;
    }

    // ---- Bound options (cr.44, docs/WAVE3-DESIGN.md §5.3) -------------------
    //
    // An option that changes WHAT a confirmed request destroys (pool destroy
    // `cleanup`, dataset destroy `recursive`, rollback `force`) is part of the
    // request the code confirms, not a flag added to the resend after the
    // challenge. An extraItems entry declares that with
    //   confirmBind: { query: 'cleanup' }   (or { body: 'key' })
    // and then:
    //   * the FIRST, unconfirmed request already carries the option at the
    //     item's default, explicitly (`?cleanup=false`);
    //   * changing it in the confirm window disables OK, re-sends the
    //     UNCONFIRMED request with the new value, and swaps the daemon's new
    //     warnings and code into the same window — so the operator reads the
    //     wipe warning before confirming, and the code always matches what is
    //     shown;
    //   * the confirmed resend is that request plus the code.
    // Safe only because these verbs' daemon confirm is unconditional: an
    // unconfirmed request never acts (pinned per route by
    // packages/daemon/src/routes/__tests__/confirm-bound-options.test.ts).
    // The key is `confirmBind`, not `bind`: `bind` is ExtJS's own ViewModel
    // binding config, and a component created with it would look for one.
    // `mapConfirm` stays for an option that is NOT bound (none of the shipped flows since cr.40).

    var CHECKBOX_XTYPES = { checkbox: true, checkboxfield: true };

    function boundItems(opts) {
        var out = [];
        var extra = opts.extraItems || [];
        for (var i = 0; i < extra.length; i++) {
            var b = extra[i] && extra[i].confirmBind;
            if (b && (b.query || b.body) && extra[i].itemId) { out.push(extra[i]); }
        }
        return out;
    }

    function boundDefault(item) {
        if (CHECKBOX_XTYPES[item.xtype]) { return !!item.checked; }
        return (item.value === undefined) ? null : item.value;
    }

    // { itemId: value } for every bound item: the values a re-prompt carried
    // over from the request it re-asks about, else the items' defaults.
    function boundValues(opts) {
        var given = opts.boundValues || {};
        var items = boundItems(opts);
        var vals = {};
        for (var i = 0; i < items.length; i++) {
            var id = items[i].itemId;
            vals[id] = given.hasOwnProperty(id) ? given[id] : boundDefault(items[i]);
        }
        return vals;
    }

    // The request the bound values describe: opts with the query flags on the
    // path and the body keys on the body. No bound items → an unchanged copy.
    function boundRequest(opts, vals) {
        var req = shallowCopy(opts);
        var items = boundItems(opts);
        var qs = [];
        var body = null;
        for (var i = 0; i < items.length; i++) {
            var b = items[i].confirmBind;
            var v = vals[items[i].itemId];
            if (b.query) {
                qs.push(encodeURIComponent(b.query) + '=' + encodeURIComponent(String(v)));
            } else {
                body = body || shallowCopy(opts.body || {});
                body[b.body] = v;
            }
        }
        if (qs.length) {
            req.path = opts.path + (opts.path.indexOf('?') >= 0 ? '&' : '?') + qs.join('&');
        }
        if (body) { req.body = body; }
        return req;
    }

    // The opts a re-prompt is built from: the caller's, carrying the bound
    // values of the request that was just sent (its fresh code was minted for
    // THOSE values, so the next window must open on them, not the defaults).
    function withBoundValues(opts, vals) {
        var o = shallowCopy(opts);
        o.boundValues = vals;
        return o;
    }

    // An unconfirmed (no X-Anas-Confirm) request, as runJob would send it.
    function sendUnconfirmed(req) {
        var method = (req.method || 'post').toLowerCase();
        if (method === 'put') { return api.put(req.node, req.path, req.body); }
        if (method === 'del' || method === 'delete') { return api.del(req.node, req.path); }
        return api.post(req.node, req.path, req.body);
    }

    function confirmBodyHtml(opts, err, depth) {
        return confirmIntroFor(opts, err, depth) + ANAS.warningsHtml(confirmWarnings(err));
    }

    // Read the bound fields of THIS window (win.down, never a global query —
    // several confirm windows can be open).
    function readBound(win, opts) {
        var items = boundItems(opts);
        var vals = {};
        for (var i = 0; i < items.length; i++) {
            var cmp = win.down('#' + items[i].itemId);
            var v = cmp ? cmp.getValue() : boundDefault(items[i]);
            vals[items[i].itemId] = CHECKBOX_XTYPES[items[i].xtype] ? !!v : v;
        }
        return vals;
    }

    // The window's busy/error line under the warnings. text '' hides it.
    function confirmStatus(win, html) {
        var st = win.down('#anasConfirmStatus');
        if (!st) { return; }
        st.setHtml(html || '');
        st.setHidden(!html);
    }

    // A bound option changed: re-challenge with the unconfirmed request. Only
    // the newest re-challenge may write the window (a box ticked and
    // un-ticked again leaves the first answer stale); OK is live again only
    // when a 409 with a code has been swapped in.
    function rechallenge(win, opts, state, depth) {
        var seq = (win._confirmSeq = (win._confirmSeq || 0) + 1);
        var vals = readBound(win, opts);
        var ok = win.down('#anasConfirmOkBtn');
        function stale() {
            return win.destroyed || win.destroying || win._confirmSeq !== seq;
        }
        function failed(text) {
            // OK stays disabled: the window holds no code for what it shows.
            confirmStatus(win, '<div class="anas-confirm-error" style="color:var(--anas-danger,#c23b2c);">'
                + ANAS.enc(text) + '</div>');
        }
        if (ok) { ok.setDisabled(true); }
        confirmStatus(win, '<i>' + ANAS.enc(ANAS.t('Checking what this changes…')) + '</i>');
        sendUnconfirmed(boundRequest(opts, vals)).then(function () {
            if (stale()) { return; }
            failed(ANAS.t('The server did not ask to confirm this change, so it cannot be confirmed here. Close this window and check the task log.'));
        }, function (e) {
            if (stale()) { return; }
            if (e && e.status === 409 && e.confirmCode) {
                state.vals = vals;
                state.err = e;
                var bodyCmp = win.down('#anasConfirmBody');
                if (bodyCmp) { bodyCmp.setHtml(confirmBodyHtml(opts, e, depth)); }
                confirmStatus(win, '');
                if (ok) { ok.setDisabled(false); }
                return;
            }
            failed(ANAS.errText(e));
        });
    }

    // Widget-hosting confirm window: an Ext.window.Window (Ext.Msg.confirm cannot
    // host a checkbox) with the warnings + any extraItems, a normal (non-flat)
    // primary button, and Cancel as the default (Enter = the safe choice for a
    // destructive op). On confirm, mapConfirm(win) may return
    // { pathSuffix, bodyPatch } folded into the resend; bound items
    // (`confirmBind`, above) re-challenge in place instead.
    function confirmWindow(opts, err, depth) {
        // The request the window currently holds a code for.
        var state = { vals: boundValues(opts), err: err };
        // Set by OK: every other way the window closes (Cancel, the close
        // tool, Esc) is the operator answering No (onCancel, cr3).
        var answered = false;
        var items = [{
            xtype: 'component',
            itemId: 'anasConfirmBody',
            html: confirmBodyHtml(opts, err, depth),
            margin: '0 0 8 0',
        }];
        var extra = opts.extraItems || [];
        var bound = boundItems(opts);
        for (var i = 0; i < extra.length; i++) {
            var it = extra[i];
            if (bound.indexOf(it) >= 0) {
                // A copy opened on the value the held code was minted for,
                // without the marker key.
                it = shallowCopy(it);
                delete it.confirmBind;
                if (CHECKBOX_XTYPES[it.xtype]) {
                    it.checked = !!state.vals[it.itemId];
                } else {
                    it.value = state.vals[it.itemId];
                }
            }
            items.push(it);
        }
        if (bound.length) {
            items.push({
                xtype: 'component',
                itemId: 'anasConfirmStatus',
                hidden: true,
                margin: '8 0 0 0',
                html: '',
            });
        }
        var win = Ext.create('Ext.window.Window', {
            title: ANAS.t(opts.confirmTitle || 'Confirm'),
            cls: opts.confirmCls || 'anas-win-confirm',
            modal: true,
            width: opts.confirmWidth || 460,
            bodyPadding: 12,
            layout: 'anchor',
            items: items,
            defaultButton: 'anasConfirmCancelBtn',
            buttons: [{
                // `cancelButtonText` renames the safe choice where "Cancel"
                // would read as the verb itself (rclone.5: "Keep running"
                // beside "Cancel run").
                text: ANAS.t(opts.cancelButtonText || 'Cancel'),
                itemId: 'anasConfirmCancelBtn',
                handler: function () { win.close(); },
            }, {
                text: ANAS.t(opts.confirmButtonText || 'OK'),
                itemId: 'anasConfirmOkBtn',
                cls: opts.confirmButtonCls,
                handler: function (btn) {
                    if (btn && btn.disabled) { return; }
                    var extraOut = (typeof opts.mapConfirm === 'function')
                        ? (opts.mapConfirm(win) || {}) : {};
                    answered = true;
                    win.close();
                    ANAS.runJob(withReprompt(
                        buildRetry(boundRequest(opts, state.vals), state.err, extraOut),
                        withBoundValues(opts, state.vals), depth));
                },
            }],
            listeners: {
                close: function () {
                    if (!answered) { declined(opts); }
                },
            },
        });
        for (var j = 0; j < bound.length; j++) {
            var cmp = win.down('#' + bound[j].itemId);
            if (cmp) {
                cmp.on('change', function () { rechallenge(win, opts, state, depth); });
            }
        }
        win.show();
    }

    // Dangerous-operation wrapper (Principle 14): run a mutation; on a 409 with a
    // confirm code, show the server's warnings and, if the user confirms, resend
    // with the code. `opts` is a runJob opts object; `confirmTitle`/`confirmIntro`
    // customise the dialog, and `confirmHeadline: true` leads it with the
    // 409's own `error.message` instead of an intro.
    //
    // Two presentations:
    //   * default — Ext.Msg.confirm (Yes/No) for a plain confirmation.
    //   * widget window — set confirmWindow:true to render an Ext.window.Window
    //     that can host extraItems:[checkboxCfg,…]; mapConfirm(win) → optional
    //     { pathSuffix, bodyPatch } folds the widget values into the resend. Also
    //     honours confirmCls / confirmButtonText / confirmButtonCls / confirmWidth
    //     / cancelButtonText.
    //
    // Bound options (`confirmBind` on an extraItems entry, cr.44) ride the
    // FIRST request at their defaults and re-challenge in the window; see
    // "Bound options" above.
    //
    // `onCancel()` (optional, cr3): called exactly once when the operator
    // answers No to the prompt or a re-prompt (No, Cancel, the window's close
    // tool, Esc); no request is sent then. It is never called for a job that
    // ran or was refused.
    ANAS.confirmAndRun = function (opts) {
        var vals = boundValues(opts);
        var base = boundRequest(opts, vals);
        base.onConfirm = function (err) { promptConfirm(withBoundValues(opts, vals), err, 0); };
        ANAS.runJob(base);
    };

    // A confirmed resend can itself answer 409 with a FRESH code: the object
    // changed between the challenge and the resend (IDENTITY_MISMATCH — the
    // message names both ids, story ident.1), or the code was stale
    // (CONFIRMATION_REQUIRED again). That is a new question for the user, not a
    // failure: prompt again with the daemon's new message. Capped so a daemon
    // that keeps answering 409 can never loop the user. CONFIRM_SCOPE_CHANGED
    // (WAVE3-DESIGN §5.2 rule 3, cr.32): the resend's bound options differ
    // from the ones the code was minted for — the same kind of new question.
    // A daemon that never sends it leaves this entry inert.
    var MAX_REPROMPTS = 2;
    var REPROMPT_CODES = { CONFIRMATION_REQUIRED: true, IDENTITY_MISMATCH: true, CONFIRM_SCOPE_CHANGED: true };

    function repromptable(err) {
        var code = err && err.body && err.body.error && err.body.error.code;
        return !!(err && err.status === 409 && err.confirmCode && REPROMPT_CODES[code]);
    }

    // The resend's runJob opts: a fresh-code 409 re-prompts while under the
    // cap; anything else is the ordinary failure alert.
    function withReprompt(retry, opts, depth) {
        retry.onConfirm = function (err) {
            if (depth < MAX_REPROMPTS && repromptable(err)) {
                promptConfirm(opts, err, depth + 1);
                return;
            }
            jobRejected(retry, err);
        };
        return retry;
    }

    // The 409's own sentence (`error.message`), or '' when it carries none.
    function confirmMessage(err) {
        var msg = err && err.body && err.body.error && err.body.error.message;
        return (typeof msg === 'string') ? msg : '';
    }

    // The 409's warnings, without one that only repeats its headline (shown
    // above them since cr3.core).
    function confirmWarnings(err) {
        var warnings = (err && err.body && err.body.error && err.body.error.warnings) || [];
        var msg = confirmMessage(err);
        var out = [];
        for (var i = 0; i < warnings.length; i++) {
            if (!msg || String(warnings[i]) !== msg) { out.push(warnings[i]); }
        }
        return out;
    }

    // The first prompt leads with the caller's intro; a re-prompt leads with
    // the daemon's own sentence (it says what changed), then the warnings.
    // `confirmHeadline: true` makes the FIRST prompt lead with the daemon's
    // sentence too — the 409's headline, verbatim, in bold — for a flow whose
    // every word the daemon owns (the recursive permissions apply).
    //
    // Every other first prompt carries the headline too (cr3.core, EPICS §3
    // "Confirm dialog carries the 409's headline"): before it the dialog showed
    // the intro and the warnings and never `error.message`, so a headline such
    // as the AHR expansion's "This plan adds no usable capacity: ..." reached
    // the wizard but not the dialog that executes it. It goes under the intro,
    // in bold, unless the intro already says it word for word.
    function confirmIntroFor(opts, err, depth) {
        var msg = confirmMessage(err);
        if (depth > 0 && msg) { return ANAS.enc(msg); }
        if (opts.confirmHeadline && msg) { return '<b>' + ANAS.enc(msg) + '</b>'; }
        var intro = opts.confirmIntro || ANAS.t('This operation requires confirmation:');
        if (!msg || intro.indexOf(ANAS.enc(msg)) >= 0) { return intro; }
        return intro + '<div class="anas-confirm-headline" style="margin:6px 0;"><b>'
            + ANAS.enc(msg) + '</b></div>';
    }

    // The operator answered No (any answer but Yes/OK, on the first prompt or
    // a re-prompt): the caller's optional `onCancel()` is told, once, and no
    // request is sent (cr3, additive). Never called when the job runs or is
    // rejected: those go to onComplete / onFailed / onLost / onCancelled.
    function declined(opts) {
        if (typeof opts.onCancel !== 'function') { return; }
        try {
            opts.onCancel();
        } catch (e) {
            ANAS.warn('onCancel failed: ' + ANAS.errText(e));
        }
    }

    function promptConfirm(opts, err, depth) {
        try {
            if (opts.confirmWindow) {
                confirmWindow(opts, err, depth);
                return;
            }
            var msg = confirmIntroFor(opts, err, depth) + ANAS.warningsHtml(confirmWarnings(err));
            Ext.Msg.confirm(ANAS.t(opts.confirmTitle || 'Confirm'), msg, function (btn) {
                if (btn === 'yes') {
                    ANAS.runJob(withReprompt(buildRetry(boundRequest(opts, boundValues(opts)), err), opts, depth));
                    return;
                }
                declined(opts);
            });
        } catch (e) {
            ANAS.warn('confirm dialog failed: ' + ANAS.errText(e));
        }
    }

    // CAS-aware mutation: POST/PUT/DELETE returning a 202 job. Success polls the
    // job; a 409 whose error code is 'CONFLICT' (the registry moved under us) is
    // routed to onConflict for a reload-and-retry — but any OTHER 409 (e.g.
    // IN_USE: a repo still referenced by tasks) is a refusal whose message must
    // surface, so it falls through to onError/alert and is never swallowed.
    // Distinct from runJob/confirmAndRun: the registry 409 is a stale-version
    // conflict, not an X-Anas-Confirm-Code challenge.
    //   o: node, method('post'|'put'|'del'), path, body, view, successMsg,
    //      failTitle, warningsTitle, warnings, onComplete, onFailed,
    //      onConflict(err), onError(err)
    ANAS.casWrite = function (o) {
        var call;
        if (o.method === 'put') {
            call = api.put(o.node, o.path, o.body);
        } else if (o.method === 'del') {
            call = api.del(o.node, o.path);
        } else {
            call = api.post(o.node, o.path, o.body);
        }
        call.then(function (res) {
            var job = res && res.job;
            if (!job || !job.id) {
                if (o.successMsg) { ANAS.toast(o.successMsg); }
                if (o.onComplete) { o.onComplete(); }
                return;
            }
            // The warnings fields ride (cr5.jw): the box is raised by
            // pollJob, this door needs nothing else forwarded.
            ANAS.pollJob(o.node, job.id, {
                view: o.view,
                successMsg: o.successMsg,
                failTitle: o.failTitle,
                warningsTitle: o.warningsTitle,
                warnings: o.warnings,
                onComplete: function () { if (o.onComplete) { o.onComplete(); } },
                onFailed: o.onFailed,
            });
        }, function (err) {
            if (err && err.status === 409) {
                var code = err.body && err.body.error && err.body.error.code;
                if (code === 'CONFLICT' && o.onConflict) {
                    o.onConflict(err);
                    return;
                }
            }
            if (o.onError) {
                o.onError(err);
                return;
            }
            ANAS.alertMsg(o.failTitle || 'Operation failed', ANAS.errText(err));
        });
    };

    // Change-mountpoint flow (shared by Pools and AHR): prompt for a new
    // mountpoint prefilled with the current path, guard the value-unchanged case,
    // then confirmAndRun the PUT (the daemon validates + confirm-gates the
    // remount). Callers differ only in resourcePath, label, current, and onDone.
    //   o: node, resourcePath (e.g. '/pools/tank' — '/mountpoint' is appended),
    //      label (display name), current (prefill), view, onDone()
    ANAS.changeMountpointFlow = function (o) {
        var current = o.current || '';
        try {
            Ext.Msg.prompt(ANAS.t('Change mount'),
                ANAS.t('New mountpoint for') + ' <b>' + ANAS.enc(o.label) + '</b>:',
                function (btn, value) {
                    if (btn !== 'ok' || !value || value === current) {
                        return;
                    }
                    ANAS.confirmAndRun({
                        node: o.node,
                        method: 'put',
                        path: o.resourcePath + '/mountpoint',
                        body: { mountpoint: value },
                        view: o.view,
                        confirmTitle: 'Change mount',
                        confirmIntro: ANAS.t('Moving') + ' <b>' + ANAS.enc(o.label) + '</b> '
                            + ANAS.t('to') + ' <b>' + ANAS.enc(value) + '</b>:',
                        failTitle: 'Change mount failed',
                        successMsg: ANAS.t('Mountpoint changed') + ': ' + value,
                        onComplete: function () { if (o.onDone) { o.onDone(); } },
                    });
                }, null, false, current);
        } catch (e) {
            ANAS.warn('changeMountpointFlow failed: ' + ANAS.errText(e));
        }
    };

    // ---- Shared edit guard (save gate) -------------------------------------
    //
    // An edit dialog NEVER substitutes stored identity: when a stored pool or
    // target location is missing from freshly-loaded inventory (a pool
    // exported, a remote de-registered, an endpoint that answered with an
    // empty list), falling back to the first row silently rewrites where the
    // task reads from or writes to. So the stored value stays on screen marked
    // "(unavailable)" and Save is BLOCKED with a named reason until the
    // operator decides — and the daemon refuses an unflagged retarget
    // regardless. One rule, shared by the replication task dialog
    // (65-replication.js, #39) and the snapshot schedule dialog
    // (69-snapshots.js, #40).
    //
    // State lives on the window: win._saveBlocks = { key: reason }. reason()
    // reports the first live block (or '' when the gate is open); refresh()
    // mirrors it onto the #submit button and the #guardNote component (noteCfg
    // is that component's config); block/unblock update the map and re-run
    // refresh().
    //
    // A guarded LOAD also takes a token: block() bumps the key's counter on the
    // window and returns it. Two reads of the same key can be in flight at once
    // (the operator switches the pool before the first listing answers); the
    // late answer of the SUPERSEDED read must change nothing — not open the
    // gate the newer read still owns, and not put its rows or value on screen
    // under the newer pool's name. latest(win, key, token) says whether the
    // caller still owns the key, and unblock(win, key, token) refuses a token
    // that no longer does. A block used as a plain on/off gate passes no token
    // and is never superseded.
    ANAS.editGuard = {
        reason: function (win) {
            var blocks = win._saveBlocks || {};
            var keys = Object.keys(blocks);
            for (var i = 0; i < keys.length; i++) {
                if (blocks[keys[i]]) {
                    return blocks[keys[i]];
                }
            }
            return '';
        },
        // Disable Save and show WHY, in the dialog, in the operator's words.
        refresh: function (win) {
            var reason = ANAS.editGuard.reason(win);
            try {
                var btn = win.down('#submit');
                if (btn) {
                    btn.setDisabled(!!reason);
                }
                var note = win.down('#guardNote');
                if (note) {
                    note.setHidden(!reason);
                    note.setHtml(reason
                        ? '<div style="color:var(--anas-danger,#c23b2c);font-size:12px;">' + ANAS.enc(reason) + '</div>'
                        : '');
                }
            } catch (e) {
                // Cosmetic only — the dialog's submit handler re-checks the
                // gate before it sends.
            }
        },
        block: function (win, key, reason) {
            win._saveBlocks = win._saveBlocks || {};
            win._saveSeq = win._saveSeq || {};
            win._saveSeq[key] = (win._saveSeq[key] || 0) + 1;
            win._saveBlocks[key] = reason;
            ANAS.editGuard.refresh(win);
            return win._saveSeq[key];
        },
        // Is `token` still the latest block taken on win+key? A caller that
        // passed no token is asking about no load, so it is always current.
        // The counter only grows (unblock leaves it), so a token from an
        // earlier cycle can never match a later block by number.
        latest: function (win, key, token) {
            if (token === undefined || token === null || !win || !win._saveSeq) {
                return true;
            }
            return win._saveSeq[key] === token;
        },
        unblock: function (win, key, token) {
            if (!ANAS.editGuard.latest(win, key, token)) {
                return;
            }
            if (win._saveBlocks) {
                delete win._saveBlocks[key];
            }
            ANAS.editGuard.refresh(win);
        },
        // The note the gate writes into, placed at the top of a dialog's form.
        noteCfg: function () {
            return {
                xtype: 'component',
                itemId: 'guardNote',
                cls: 'anas-edit-guard',
                hidden: true,
                margin: '0 0 8 0',
                html: '',
            };
        },
    };

    // ---- Shared PVE-footprint ownership helper (pvepool.2, U0) ------------
    //
    // The ONE client-side ownership helper. The daemon stamps each dataset
    // node with a per-node `pve` verdict (PveOwnership: { kind, storage?,
    // reason }); a dataset with NO verdict is outside PVE's footprint and ANAS
    // may manage it. Six UI files used to each carry their own `isPveManaged`
    // copy — they all delegate to this (DESIGN.md "PVE footprint ownership").
    //
    // Version skew (fail-safe direction — DESIGN §2 ruling): an OLD daemon
    // omits the per-node `pve` field entirely. A new UI that sees
    // `pveStorages[]` non-empty on the pool AND no per-node field keeps
    // TODAY'S whole-pool rule (the pool is PVE's). Skew may only ever TIGHTEN
    // a hands-off gate, never loosen it. `perNodeAvailable` tells the helper
    // which side of the skew we are on:
    //   true  — the payload came from a daemon that stamps `pve`; a missing
    //           `node.pve` then means NOT owned.
    //   false — old daemon (no per-node field); fall back to the whole-pool
    //           rule via `pool.pveStorages`.
    // The CALLER decides perNodeAvailable. The simplest reliable signal for a
    // dataset tree is whether the daemon returned the `pve` key on ANY node of
    // that payload (owned or not). A pool ROW (the Pools grid) carries no
    // per-node field by construction, so it is always passed `false` and rides
    // the whole-pool rule.

    // Read a field off an ExtJS record (.get) or a plain tree node, never
    // throwing — pool rows are records, dataset tree nodes are plain objects.
    function pveField(rec, name) {
        try {
            if (rec && typeof rec.get === 'function') {
                return rec.get(name);
            }
        } catch (e) {
            // getter threw — fall through to a property read
        }
        return rec ? rec[name] : undefined;
    }

    // The pool's PVE storages as a plain array (never null). Non-array /
    // malformed ⇒ []. Exported as ANAS.pve.storagesOf — the ONE copy.
    function pveStoragesList(pool) {
        try {
            var v = pveField(pool, 'pveStorages');
            if (v && Object.prototype.toString.call(v) === '[object Array]' && v.length) {
                return v;
            }
        } catch (e) {
            // malformed field — ANAS-managed (fail-open, never block)
        }
        return [];
    }

    // The per-kind badge label drawn beside a dataset name (the Datasets
    // tree). Raw (un-encoded) — the badge renderer encodes it. `<id>` is the
    // owning storage id; `system` carries no storage id. Unknown kinds (a
    // daemon newer than this UI) still read as hands-off — forward
    // compatibility, never a crash and never a row that looks manageable.
    function pveKindLabel(o) {
        var s = (o && o.storage) ? o.storage : '';
        switch (o && o.kind) {
            case 'storage-root':
                return ANAS.t('PVE storage root') + ': ' + s;
            case 'guest-volume':
                return ANAS.t('PVE guest volume') + ' (' + s + ')';
            case 'dir-storage':
                return ANAS.t('PVE storage') + ' (' + s + ')';
            case 'system':
                return ANAS.t('System pool') + ': ' + ANAS.t('boot filesystem');
            case 'config-unreadable':
                // storage.cfg could not be read — the daemon stamps EVERY
                // dataset on EVERY pool with it; the reason names storage.cfg.
                return ANAS.t('PVE config unreadable — hands-off');
            default:
                return ANAS.t('PVE — hands-off');
        }
    }

    ANAS.pve = {
        // The guest-volume name contract, verbatim from ZFSPoolPlugin.pm
        // `zfs_parse_zvol_list` (PVE 9.2.20). The ONE permitted duplicate —
        // the browser bundle cannot import @anas/shared; the source of truth
        // is packages/shared/src/pve-footprint.ts (PVE_GUEST_VOLUME_RE).
        GUEST_NAME_RE: /^(vm|base|subvol|basevol)-\d+-\S+$/,

        // ownership(node, pool, perNodeAvailable) → the PveOwnership object for
        // `node`, or null when ANAS may manage it.
        //   node   — the dataset record/row (may carry pve: { kind, storage?,
        //     reason } stamped by the daemon; kinds: 'storage-root' |
        //     'guest-volume' | 'dir-storage' | 'system').
        //   pool   — the pool record/summary (carries pveStorages: [PveStorageRef]).
        //   perNodeAvailable — see the section note above.
        ownership: function (node, pool, perNodeAvailable) {
            var pve = pveField(node, 'pve');
            if (pve && typeof pve === 'object') {
                return pve;
            }
            if (!perNodeAvailable) {
                // Old daemon — no per-node field. Whole-pool rule: a pool PVE
                // names is PVE's (tightens the gate, never loosens it).
                var storages = pveStoragesList(pool);
                if (storages.length) {
                    var first = storages[0] || {};
                    var id = first.storage || first.dataset || '';
                    var poolName = pveField(pool, 'name') || '';
                    return {
                        kind: 'storage-root',
                        storage: id,
                        reason: "PVE storage '" + id + "' manages pool '" + poolName
                            + "' (older daemon — per-dataset ownership unavailable)",
                    };
                }
            }
            // perNodeAvailable=true with no `pve`, or an empty pveStorages:
            // outside PVE's footprint — ANAS may manage it.
            return null;
        },

        // isOwned(node, pool, perNodeAvailable) → boolean convenience.
        isOwned: function (node, pool, perNodeAvailable) {
            return !!ANAS.pve.ownership(node, pool, perNodeAvailable);
        },

        // fieldOf(rec, name) → the field off an ExtJS record (.get) or a plain
        // node (.name), never throwing — pveField above, the ONE guarded
        // accessor, exported so the screens stop re-deriving it per file.
        fieldOf: pveField,

        // storagesOf(pool) → the pool's PVE storages as a plain array (never
        // null; non-array / malformed ⇒ []). The ONE copy — 30-pools and
        // 60-datasets each used to carry their own (pveStoragesOf /
        // poolPveStorages), and identical field-shape rules in two places
        // drift.
        storagesOf: function (pool) {
            return pveStoragesList(pool);
        },

        // badge(ownership) → { html, tip } for a dataset's PVE badge. `html`
        // is the INNER badge (gfx.badge when the gfx layer is up, a plain
        // .anas-gfx-badge span otherwise) so the look matches 30-pools.js's
        // existing PVE tag exactly; `tip` = ownership.reason (the tooltip).
        // The caller wraps `html` in its own outer span (e.g. .anas-ds-pve-
        // badge / .anas-pool-pve-badge) so each screen keeps its hook class.
        badge: function (ownership) {
            if (!ownership || typeof ownership !== 'object') {
                return { html: '', tip: '' };
            }
            var tip = ownership.reason || '';
            var label = pveKindLabel(ownership);
            var html = '';
            try {
                var gfx = ANAS.gfx;
                if (gfx && typeof gfx.badge === 'function') {
                    html = gfx.badge(label, { title: tip }) || '';
                }
            } catch (e) {
                // gfx unavailable — fall back to a plain badge (never break the row)
                html = '';
            }
            if (!html) {
                html = '<span class="anas-gfx-badge" title="' + ANAS.enc(tip)
                    + '">' + ANAS.enc(label) + '</span>';
            }
            return { html: html, tip: tip };
        },

        // wouldBeClaimed(parentName, baseName, pool) → { storage } or null: the
        // naming guard, client side. Non-null when PVE would inventory a new
        // dataset on its next `zfs list -d1` — its parent (parentName) IS a
        // zfspool storage's configured path (storage.dataset, falling back to
        // the pool name) AND baseName matches the guest-volume regex. Only the
        // zfspool DIRECT-child shape counts: a dir storage inventories plain
        // files, and deeper nesting is never listed. Mirrors the daemon's
        // wouldBeClaimedByPve (packages/shared/src/pve-footprint.ts).
        wouldBeClaimed: function (parentName, baseName, pool) {
            parentName = '' + (parentName || '');
            baseName = '' + (baseName || '');
            if (!baseName || !ANAS.pve.GUEST_NAME_RE.test(baseName)) {
                return null;
            }
            var storages = pveStoragesList(pool);
            var poolName = '' + (pveField(pool, 'name') || '');
            for (var i = 0; i < storages.length; i++) {
                var s = storages[i] || {};
                if (s.type !== 'zfspool') {
                    continue;
                }
                var path = s.dataset || poolName;
                if (path && path === parentName) {
                    return { storage: s.storage };
                }
            }
            return null;
        },
    };

    // ---- Shared Exclude picker (snapx.1, rrep.3) ----------------------------
    //
    // A recursive snapshot schedule (69-snapshots.js) and a recursive
    // replication task (65-replication.js, rrep R10/R11) skip the same thing
    // the same way: child datasets of the root, each with everything beneath
    // it. The picker is ONE helper so the two dialogs cannot drift:
    //   rowsOf    — the rows it can offer: every dataset of a pool listing
    //               below the pool root as { name, own }, PVE-owned ones KEPT
    //               with their ownership (for the badge) — excluding guest
    //               volumes from a recursive sweep is what the list is for;
    //   fieldCfg  — the tag field ('#exclude'); hintCfg — its hint
    //               ('#excludeHint'), the shared sentences plus the dialog's own;
    //   create    — the controller: setRows() after each listing, refresh()
    //               with the root picked right now. The options are the root's
    //               STRICT descendants; a pick that is no longer one is
    //               dropped; on edit the stored list seeds the selection once,
    //               and a stored entry the listing did not return stays
    //               selected and marked "(unavailable)" (the daemon accepts an
    //               entry the object already carried);
    //   labelHtml — the grid's "(-r)" / "(-r, N excluded)" marker, the names
    //               in its tooltip.
    // It lives here, beside ANAS.pve (which it calls) and ANAS.editGuard
    // (shared by the same two dialogs), because this file loads before both
    // consumers and every harness that drives them loads it for real.
    // Fail-open: a malformed row is skipped, never a thrown dialog.

    function pickT(str) {
        return ANAS.t ? ANAS.t(str) : str;
    }

    ANAS.excludePicker = {
        // rowsOf(list, pool, poolSummary) → [{ name, own }] for every dataset
        // of a `/pools/:pool/datasets` listing except the pool root. `own` is
        // the PVE ownership (null when ANAS may manage the dataset); a row
        // whose verdict cannot be read degrades to OWNED (the tightening
        // answer), as the target pickers do.
        rowsOf: function (list, pool, poolSummary) {
            list = list || [];
            // Did the daemon stamp per-node ownership on any row of this
            // payload? (Unowned rows carry no `pve` key.)
            var perNode = false;
            for (var k = 0; k < list.length; k++) {
                var row = list[k];
                if (row && row.pve && typeof row.pve === 'object') {
                    perNode = true;
                    break;
                }
            }
            var rows = [];
            for (var i = 0; i < list.length; i++) {
                var ds = list[i] || {};
                var owned;
                var own = null;
                try {
                    own = ANAS.pve.ownership(ds, poolSummary, perNode);
                    owned = !!own;
                } catch (eRow) {
                    owned = perNode
                        || ANAS.pve.storagesOf(poolSummary).length > 0;
                }
                if (ds.name && ds.name !== pool) {
                    rows.push({ name: ds.name, own: owned ? (own || { reason: '' }) : null });
                }
            }
            return rows;
        },

        // fieldCfg({ cls, store, hidden }) → the tag field. The store's
        // fields are name / label / badge (create() fills it).
        fieldCfg: function (o) {
            o = o || {};
            return {
                xtype: 'tagfield',
                itemId: 'exclude',
                cls: o.cls,
                fieldLabel: pickT('Exclude datasets'),
                store: o.store,
                valueField: 'name',
                displayField: 'label',
                queryMode: 'local',
                anyMatch: true,
                filterPickList: true,
                forceSelection: true,
                createNewOnEnter: false,
                createNewOnBlur: false,
                emptyText: pickT('(none)'),
                listConfig: {
                    tpl: '<tpl for="."><div class="x-boundlist-item">'
                        + '{label:htmlEncode}{badge}</div></tpl>'
                },
                hidden: !!o.hidden,
                value: []
            };
        },

        // hintCfg({ hidden, extra }) → the hint under the field: the two
        // shared sentences, then `extra` (already translated) — what an
        // exclusion does to what the dialog's own object already made.
        hintCfg: function (o) {
            o = o || {};
            return {
                xtype: 'component',
                itemId: 'excludeHint',
                style: 'color:var(--anas-muted,gray);font-size:11px;margin:-4px 0 8px 152px;',
                hidden: !!o.hidden,
                html: ANAS.enc(pickT('Each excluded dataset is skipped together with everything beneath it. '
                    + 'Datasets PVE owns are listed so they can be excluded.')
                    + (o.extra ? ' ' + o.extra : ''))
            };
        },

        // create({ win, store, seed, badgeCls }) → { setRows(rows), refresh(rootFull, pool) }.
        // `seed` is the stored list (edit) or []; `badgeCls` is the screen's
        // hook class on the span around a PVE badge.
        create: function (o) {
            o = o || {};
            var win = o.win;
            var store = o.store;
            var seed = (o.seed || []).slice();
            var badgeCls = o.badgeCls || 'anas-exclude-pve';
            var rows = [];
            var loaded = false;
            var seeded = false;
            var relOf = function (name, pool) {
                if (!name || name === pool) {
                    return '';
                }
                var p = pool + '/';
                return name.indexOf(p) === 0 ? name.substring(p.length) : name;
            };
            return {
                setRows: function (r) {
                    rows = r || [];
                    loaded = true;
                },
                refresh: function (rootFull, pool) {
                    var fld = win.down('#exclude');
                    if (!fld || !loaded) {
                        return;
                    }
                    var prefix = rootFull + '/';
                    var data = [];
                    var have = {};
                    if (rootFull) {
                        for (var i = 0; i < rows.length; i++) {
                            var row = rows[i];
                            if (row.name.indexOf(prefix) !== 0 || have[row.name]) {
                                continue;
                            }
                            var badge = '';
                            if (row.own) {
                                try {
                                    badge = ' <span class="' + badgeCls + '">'
                                        + (ANAS.pve.badge(row.own).html || '') + '</span>';
                                } catch (eBadge) {
                                    badge = '';
                                }
                            }
                            data.push({ name: row.name, label: relOf(row.name, pool), badge: badge });
                            have[row.name] = true;
                        }
                    }
                    var keep = seeded ? (fld.getValue() || []) : seed;
                    // A kept name the listing does not return can only be a
                    // stored entry (every pick comes from this store): keep
                    // it, marked.
                    if (rootFull) {
                        for (var k = 0; k < keep.length; k++) {
                            var name = keep[k];
                            if (!have[name] && name.indexOf(prefix) === 0) {
                                data.push({ name: name, label: relOf(name, pool) + ' ' + pickT('(unavailable)'), badge: '' });
                                have[name] = true;
                            }
                        }
                    }
                    seeded = true;
                    data.sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
                    store.loadData(data);
                    fld.setValue(keep.filter(function (n) { return have[n]; }));
                }
            };
        },

        // labelHtml(exclude, cls) → ' <span class=cls title=...>(-r...)</span>'.
        // `tip` is the caller's own first sentence when "-r" is not what it
        // does: a snapshot schedule really runs `zfs snapshot -r`; a recursive
        // replication sends each dataset on its own and never `zfs send -R`.
        labelHtml: function (exclude, cls, tip) {
            var excl = exclude || [];
            tip = tip || pickT('recursive (-r): includes child datasets');
            var label = '(-r)';
            if (excl.length) {
                tip += '; ' + pickT('excluded') + ': ' + excl.join(', ');
                label = '(-r, ' + excl.length + ' ' + pickT('excluded') + ')';
            }
            return ' <span class="' + cls + '" title="' + ANAS.enc(tip) + '"'
                + ' style="color:var(--anas-muted,gray);font-size:0.85em;">' + ANAS.enc(label) + '</span>';
        }
    };

    // ---- Shared dialog viewport cap (snaptime.2, rrep.3) --------------------
    //
    // A dialog whose optional rows are all shown can be taller than a 720px
    // browser window, and its button bar then falls below the view (the
    // schedule dialog's exclude proof could not click Save). A dialog using
    // this stops short of the viewport — maxHeight() is its `maxHeight`, its
    // form is `scrollable: true` and takes the overflow, the button bar stays
    // docked — and `resize` is its window's resize listener: a window
    // centred while SHORT grows downward when a row appears, so it is moved
    // back up whenever its bottom edge would leave the view.
    ANAS.dialogFit = {
        maxHeight: function () {
            var E = (typeof Ext !== 'undefined') ? Ext.Element : null;
            return Math.max(360, ((E && E.getViewportHeight) ? E.getViewportHeight() : 720) - 40);
        },
        resize: function (w) {
            var E = (typeof Ext !== 'undefined') ? Ext.Element : null;
            if (!(E && E.getViewportHeight) || !w.getY || !w.setY) {
                return;
            }
            var vh = E.getViewportHeight();
            var over = w.getY() + w.getHeight() - (vh - 10);
            if (over > 0) {
                w.setY(Math.max(0, w.getY() - over));
            }
        }
    };

    // ---- Shared SMB self-service rule (smbsvc.1) ---------------------------
    //
    // The browser bundle cannot import @anas/shared, so the custom-`vfs objects`
    // rule the daemon refuses on (packages/daemon/src/parsers/smb-conf.ts,
    // `hasCustomVfsObjects` + `composeVfsObjects`) is duplicated here — the same
    // ONE-permitted-duplicate situation as `GUEST_NAME_RE` above. It is pure over
    // the SmbShare read-model (the module list plus the feature states derived
    // from the stanza), so the dialog's greyed row and the daemon's 400 can
    // never disagree about WHICH shares carry a hand-made line.

    ANAS.smb = {
        // The `vfs objects` module list the composer writes for a feature set —
        // the ground-truthed order on Samba 4.22, mirrored from the daemon.
        // `null` = no feature on → the line is removed, never left empty.
        composeVfsObjects: function (features) {
            var modules = [];
            if (features.timeMachine) { modules.push('catia', 'fruit', 'streams_xattr'); }
            if (features.previousVersions) { modules.push('shadow_copy2'); }
            if (features.recycle) { modules.push('recycle'); }
            return modules.length > 0 ? modules.join(' ') : null;
        },

        // Is this share's `vfs objects` line CUSTOM — i.e. not composed the way
        // ANAS writes it, so no self-service feature may be enabled on the
        // share? A share with no such line is never custom. A line that is
        // exactly the composer's output for the features that read as on is
        // ANAS's (enabling another feature onto it is fine).
        hasCustomVfsObjects: function (share) {
            share = share || {};
            var vfs = share.vfsObjects;
            if (!vfs || !vfs.length) { return false; }
            var composed = ANAS.smb.composeVfsObjects({
                previousVersions: share.previousVersions != null,
                recycle: share.recycle != null,
                timeMachine: share.timeMachine != null,
            });
            if (composed === null) { return true; }
            return vfs.join(' ') !== composed;
        },
    };
})();
