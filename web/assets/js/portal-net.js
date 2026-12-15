/* portal-net.js - raw HTTP GET with caller-chosen headers, for the direct Stalker client.
 *
 * A web page cannot send Cookie, Referer or User-Agent, which a MAG portal expects. Where the platform
 * can do it for us, this module is the one place that knows how:
 *   Android: AndroidBridge.portalFetch (PortalHttp.kt), answers arrive as PortalNative.onEvent events.
 *   webOS:   the packaged JS service com.xtivio.iptv.service (webos-service/), called over Luna with a subscription;
 *            its replies are turned into the same events. available() turns true once the service has answered a ping.
 *   Tizen:   the helper service XtivioIPTV.PortalService (tizen-service/), a Node service the app launches; it listens on
 *            127.0.0.1 (ports 8765-8769) and the page talks to it over HTTP (POST /fetch, answers as JSON lines), which
 *            are turned into the same events. available() turns true once the service has answered a ping.
 *   Windows: the .NET shell (windows/PortalHttp.cs) over WebView2 messages: the page posts {t:'portalFetch'|'portalCancel', ...}
 *            and the shell answers {t:'portal', id, type, data}, which become the same events. The shell sets window.XtivioWindows.
 * Everywhere else available() is false and callers use the pairing server instead.
 *
 * get(url, headers, opts)            -> Promise { status, body }          (whole body as text)
 * stream(url, headers, onChunk, opts) -> Promise { status }               (body handed over in pieces)
 *   opts: timeoutMs (idle time allowed between pieces, default 12000), maxBytes (default 8 MB for get,
 *         none for stream), deadlineMs (stream only: whole-transfer limit).
 *   onChunk(text) may return false or throw to stop the transfer (the promise then rejects).
 * Rejections are { status: 0, err: 'network' | 'timeout' | 'too-large' | 'stopped' }.
 * An HTTP error status is NOT a rejection: the caller reads status and body. */
var PortalNet = (function () {
    'use strict';

    var seq = 0;
    var pending = {};
    var GET_MAX = 8 * 1024 * 1024;

    /* ---- webOS: the Luna service ---- */
    var LUNA = 'luna://com.xtivio.iptv.service/';
    var luna = { ok: false, calls: {}, pingTimer: null, pings: 0, busy: false, last: 0, startup: true };
    var READY_STEP_MS = 250;
    var PING_TIMEOUT_MS = 4000;
    var PING_GAP_MS = [1500, 3000, 6000, 12000, 20000, 30000, 30000, 30000];

    function hasPalm() {
        try { return typeof PalmServiceBridge !== 'undefined'; } catch (e) { return false; }
    }
    /* One Luna call with one answer. A call the platform drops silently (the page is still starting up) must not
     * hang for good: it ends with null after timeoutMs. */
    function lunaOnce(command, payload, cb, timeoutMs) {
        var got = false, b, t = null;
        function end(o) {
            if (got) return;
            got = true;
            if (t) clearTimeout(t);
            try { if (b) b.cancel(); } catch (e3) { /* ignore */ }
            cb(o);
        }
        try { b = new PalmServiceBridge(); } catch (e) { got = true; cb(null); return; }
        b.onservicecallback = function (m) {
            var o = null;
            try { o = JSON.parse(m); } catch (e2) { /* bad reply */ }
            end(o);
        };
        if (timeoutMs) t = setTimeout(function () { end(null); }, timeoutMs);
        try { b.call(LUNA + command, JSON.stringify(payload || {})); } catch (e4) { end(null); }
    }
    function lunaPing() {
        luna.pingTimer = null;
        if (luna.busy || luna.ok) return;
        luna.busy = true;
        luna.last = Date.now();
        luna.pings++;
        lunaOnce('ping', {}, function (o) {
            luna.busy = false;
            if (o && o.returnValue === true) { luna.ok = true; luna.startup = false; return; }
            luna.ok = false;
            // The service starts on its first call, which can be slow on a cold TV, and calls made while the page
            // is still loading can be lost: ask again, a little later each time.
            var gap = PING_GAP_MS[luna.pings - 1];
            if (gap && !luna.pingTimer) luna.pingTimer = setTimeout(lunaPing, gap);
            if (luna.pings >= 5) luna.startup = false;
        }, PING_TIMEOUT_MS);
    }
    function lunaLost() {
        if (!luna.ok) return;
        luna.ok = false;
        luna.pings = 4;
        if (!luna.pingTimer) luna.pingTimer = setTimeout(lunaPing, 30000);
    }
    function lunaClose(id) {
        var b = luna.calls[id];
        if (!b) return;
        delete luna.calls[id];
        try { b.cancel(); } catch (e) { /* ignore */ }
    }
    function lunaFetch(id, url, headersJson, idleMs, maxBytes) {
        var b = new PalmServiceBridge();
        var headers = {};
        try { headers = JSON.parse(headersJson) || {}; } catch (e) { headers = {}; }
        luna.calls[id] = b;
        b.onservicecallback = function (m) {
            var o = null;
            try { o = JSON.parse(m); } catch (e2) { /* bad reply */ }
            if (!o || o.returnValue === false) {
                lunaClose(id);
                lunaLost();
                onEvent(id, 'done', { status: 0, err: 'network' });
                return;
            }
            if (o.type === 'chunk') { onEvent(id, 'chunk', o.data || ''); return; }
            if (o.type === 'done') {
                lunaClose(id);
                onEvent(id, 'done', { status: o.status, err: o.err });
            }
        };
        b.call(LUNA + 'fetch', JSON.stringify({ reqId: id, url: url, headers: headers, timeoutMs: idleMs, maxBytes: maxBytes, subscribe: true }));
    }
    function lunaCancel(id) {
        lunaClose(id);
        lunaOnce('cancel', { reqId: id }, function () { /* nothing to do */ }, 5000);
    }

    /* ---- Tizen: the helper service on 127.0.0.1 ---- */
    var TZ_SERVICE_ID = 'XtivioIPTV.PortalService';
    var TZ_PORTS = [8765, 8766, 8767, 8768, 8769];
    var TZ_POLL_MS = 1000, TZ_POLL_TRIES = 15;
    var TZ_RETRY_GAP_MS = [8000, 20000, 30000];
    var tz = { ok: false, port: 0, busy: false, pings: 0, last: 0, startup: true, timer: null, calls: {}, noFetch: false };

    function hasTizenSvc() {
        try { return typeof tizen !== 'undefined' && !!tizen.application && typeof tizen.application.launch === 'function'; } catch (e) { return false; }
    }
    /* One small request to the service with the answer as text. cb(status, text) or cb(0, null) when nothing answers. */
    function tzXhr(port, method, path, body, timeoutMs, cb) {
        var x, fin = false;
        function end(st, tx) { if (fin) return; fin = true; cb(st, tx); }
        try {
            x = new XMLHttpRequest();
            x.open(method, 'http://127.0.0.1:' + port + path, true);
            x.setRequestHeader('X-Xtivio-Svc', '1');
            if (body) x.setRequestHeader('Content-Type', 'application/json');
            x.timeout = timeoutMs;
            x.onload = function () { end(x.status, x.responseText); };
            x.onerror = function () { end(0, null); };
            x.ontimeout = function () { end(0, null); };
            x.send(body || null);
        } catch (e) { end(0, null); }
    }
    function tzPingPorts(cb) {
        var i = 0;
        (function next() {
            if (i >= TZ_PORTS.length) { cb(0); return; }
            var p = TZ_PORTS[i++];
            tzXhr(p, 'GET', '/ping', null, 2500, function (st, tx) {
                var j = null;
                try { j = JSON.parse(tx); } catch (e) { j = null; }
                if (st === 200 && j && j.ok === true && j.svc === 'xtivio-portal') cb(p); else next();
            });
        })();
    }
    function tzGotIt(port) {
        tz.busy = false; tz.ok = true; tz.port = port; tz.startup = false;
    }
    function tzGiveUp() {
        tz.busy = false; tz.ok = false;
        if (tz.pings >= 2) tz.startup = false;
        var gap = TZ_RETRY_GAP_MS[tz.pings - 1];
        if (gap && !tz.timer) tz.timer = setTimeout(tzPing, gap);
    }
    /* Is the service up? If not, launch it (a launch of a running service is harmless) and poll for up to 15 s. */
    function tzPing() {
        tz.timer = null;
        if (tz.busy || tz.ok || !hasTizenSvc()) return;
        tz.busy = true; tz.last = Date.now(); tz.pings++;
        tzPingPorts(function (p0) {
            if (p0) { tzGotIt(p0); return; }
            var tries = 0;
            function poll() {
                tzPingPorts(function (p) {
                    if (p) { tzGotIt(p); return; }
                    if (++tries >= TZ_POLL_TRIES) { tzGiveUp(); return; }
                    setTimeout(poll, TZ_POLL_MS);
                });
            }
            try {
                tizen.application.launch(TZ_SERVICE_ID, function () { setTimeout(poll, 500); }, function () { tzGiveUp(); });
            } catch (e) { tzGiveUp(); }
        });
    }
    function tzLost() {
        if (!tz.ok) return;
        tz.ok = false;
        tz.pings = 0;
        if (!tz.timer) tz.timer = setTimeout(tzPing, 1500);
    }
    function tzClose(id) {
        var c = tz.calls[id];
        if (!c) return;
        delete tz.calls[id];
        c.stopped = true;
        try { if (c.xhr) c.xhr.abort(); } catch (e) { /* ignore */ }
        try { if (c.ctl) c.ctl.abort(); } catch (e2) { /* ignore */ }
    }
    function tzCancel(id) { tzClose(id); }
    /* Lines of the service's answer: { t: 'c', d } pieces, then { t: 'done', status[, err] }. Returns true after 'done'. */
    function tzLines(id, c, text) {
        c.buf += text;
        var nl;
        while ((nl = c.buf.indexOf('\n')) >= 0) {
            var line = c.buf.slice(0, nl);
            c.buf = c.buf.slice(nl + 1);
            if (!line) continue;
            var o = null;
            try { o = JSON.parse(line); } catch (e) { o = null; }
            if (!o) continue;
            if (o.t === 'c') { onEvent(id, 'chunk', o.d || ''); if (!pending[id]) { tzClose(id); return true; } }
            else if (o.t === 'done') { c.done = true; tzClose(id); onEvent(id, 'done', { status: o.status, err: o.err }); return true; }
        }
        return false;
    }
    function tzFailed(id, c) {
        if (c.stopped) return;
        tzClose(id);
        tzLost();
        onEvent(id, 'done', { status: 0, err: 'network' });
    }
    function tzFetchXhr(id, c, body) {
        var x = new XMLHttpRequest(), seen = 0;
        c.xhr = x;
        x.open('POST', 'http://127.0.0.1:' + tz.port + '/fetch', true);
        x.setRequestHeader('X-Xtivio-Svc', '1');
        x.setRequestHeader('Content-Type', 'application/json');
        x.onprogress = function () {
            if (c.stopped) return;
            var t = x.responseText || '';
            if (t.length > seen) { var part = t.slice(seen); seen = t.length; tzLines(id, c, part); }
        };
        x.onload = function () {
            if (c.stopped) return;
            var t = x.responseText || '';
            if (t.length > seen) { var part = t.slice(seen); seen = t.length; if (tzLines(id, c, part)) return; }
            if (!c.done) tzFailed(id, c);
        };
        x.onerror = function () { tzFailed(id, c); };
        x.send(body);
    }
    /* Streaming read (no copy of the whole answer kept in memory). Used when the page can do it; if the first request
     * fails while the service itself still answers a ping, this page may not be allowed to use fetch() towards the
     * service: remember that and use XMLHttpRequest from then on (it is the one proven on a Samsung TV). */
    function tzFetchStream(id, c, body) {
        var ctl = new AbortController(), dec = new TextDecoder('utf-8'), got = false;
        c.ctl = ctl;
        fetch('http://127.0.0.1:' + tz.port + '/fetch', {
            method: 'POST', body: body, signal: ctl.signal, cache: 'no-store',
            headers: { 'X-Xtivio-Svc': '1', 'Content-Type': 'application/json' }
        }).then(function (res) {
            var rd = res.body.getReader();
            function pump() {
                return rd.read().then(function (r) {
                    if (c.stopped) return;
                    if (r.done) {
                        if (!c.done) tzFailed(id, c);
                        return;
                    }
                    got = true;
                    if (tzLines(id, c, dec.decode(r.value, { stream: true }))) return;
                    return pump();
                });
            }
            return pump();
        }).then(null, function () {
            if (c.stopped) return;
            if (got) { tzFailed(id, c); return; }
            tzPingPorts(function (p) {
                if (c.stopped) return;
                if (p) {
                    tz.noFetch = true;
                    c.ctl = null;
                    try { tzFetchXhr(id, c, body); } catch (e) { tzFailed(id, c); }
                } else {
                    tzFailed(id, c);
                }
            });
        });
    }
    function tzFetch(id, url, headersJson, idleMs, maxBytes) {
        var headers = {};
        try { headers = JSON.parse(headersJson) || {}; } catch (e) { headers = {}; }
        var c = { buf: '', done: false, stopped: false, xhr: null, ctl: null };
        tz.calls[id] = c;
        var body = JSON.stringify({ url: url, headers: headers, timeoutMs: idleMs, maxBytes: maxBytes });
        var canStream = !tz.noFetch && typeof fetch === 'function' && typeof AbortController !== 'undefined' && typeof TextDecoder !== 'undefined';
        try {
            if (canStream) tzFetchStream(id, c, body); else tzFetchXhr(id, c, body);
        } catch (e2) { tzFailed(id, c); }
    }

    /* ---- Windows: the .NET shell over WebView2 messages ---- */
    var winListening = false;
    function hasWin() {
        try { return !!(window.XtivioWindows && window.chrome && window.chrome.webview && window.chrome.webview.postMessage); } catch (e) { return false; }
    }
    function winListen() {
        if (winListening) return;
        winListening = true;
        window.chrome.webview.addEventListener('message', function (e) {
            var m = e && e.data;
            if (m && m.t === 'portal') onEvent(m.id, m.type, m.data);
        });
    }
    var winBridge = {
        fetch: function (id, url, hj, idle, max) {
            window.chrome.webview.postMessage({ t: 'portalFetch', id: id, url: url, headers: hj, idleMs: idle, maxBytes: max });
        },
        cancel: function (id) { window.chrome.webview.postMessage({ t: 'portalCancel', id: id }); }
    };

    /* The transport in use: { fetch, cancel } or null. */
    function bridge() {
        try {
            var b = window.AndroidBridge;
            if (b && typeof b.portalFetch === 'function') {
                return {
                    fetch: function (id, url, hj, idle, max) { b.portalFetch(id, url, hj, idle, max); },
                    cancel: function (id) { if (typeof b.portalCancel === 'function') b.portalCancel(id); }
                };
            }
        } catch (e) { /* no bridge */ }
        if (hasWin()) { winListen(); return winBridge; }
        if (luna.ok && hasPalm()) return { fetch: lunaFetch, cancel: lunaCancel };
        if (tz.ok && hasTizenSvc()) return { fetch: tzFetch, cancel: tzCancel };
        return null;
    }

    function available() {
        var ok = !!bridge();
        // Still no answer from the service: ask again now and then (the answer comes later; callers use the server meanwhile).
        if (!ok && hasPalm() && !luna.busy && !luna.ok && Date.now() - luna.last > 8000) lunaPing();
        if (!ok && hasTizenSvc() && !tz.busy && !tz.ok && !tz.timer && Date.now() - tz.last > 8000) tzPing();
        return ok;
    }

    /* True while the webOS or Tizen service is still starting up and has not answered yet (the first seconds after the app
     * opens, longer on a cold TV). Once it has answered, or it has not for a good while, this stays false. */
    function starting() {
        return (hasPalm() && !luna.ok && luna.startup) || (hasTizenSvc() && !tz.ok && tz.startup);
    }
    /* Resolves true as soon as the service answers, or false after maxMs (default 10 s) or at once when it is not
     * coming. Calls that arrive in the start-up window wait here instead of going to the pairing server. */
    function whenReady(maxMs) {
        return new Promise(function (resolve) {
            if (available()) { resolve(true); return; }
            if (!starting()) { resolve(false); return; }
            var waited = 0, limit = maxMs || 10000;
            (function tick() {
                if (available()) { resolve(true); return; }
                if (!starting()) { resolve(false); return; }
                waited += READY_STEP_MS;
                if (waited >= limit) { luna.startup = false; resolve(false); return; }
                setTimeout(tick, READY_STEP_MS);
            })();
        });
    }

    function nextId() {
        seq++;
        return 'p' + Date.now().toString(36) + '_' + seq;
    }

    function finish(id, fn, value) {
        var p = pending[id];
        if (!p) return;
        delete pending[id];
        if (p.timer) clearTimeout(p.timer);
        if (p.deadline) clearTimeout(p.deadline);
        fn(p, value);
    }

    function cancelNative(id) {
        try { var b = bridge(); if (b) b.cancel(id); } catch (e) { /* ignore */ }
    }

    function failWith(id, err) {
        if (!pending[id]) return;
        cancelNative(id);
        finish(id, function (p, v) { p.reject({ status: 0, err: v }); }, err);
    }

    function arm(id) {
        var p = pending[id];
        if (!p) return;
        if (p.timer) clearTimeout(p.timer);
        // The native side has its own read timeout; this one only covers an answer that never arrives.
        p.timer = setTimeout(function () { failWith(id, 'timeout'); }, p.idleMs + 6000);
    }

    /* Called by PortalHttp.kt through evaluateJavascript. The name must not start with an underscore: the release
     * minify step renames such properties, and it cannot see the Kotlin side when it runs on the web folder alone. */
    function onEvent(id, type, data) {
        var p = pending[id];
        if (!p) return;
        if (type === 'chunk') {
            p.bytes += data.length;
            if (p.maxBytes && p.bytes > p.maxBytes) { failWith(id, 'too-large'); return; }
            arm(id);
            var keep;
            try { keep = p.onChunk(data); } catch (e) { keep = false; }
            if (keep === false) failWith(id, 'stopped');
            return;
        }
        if (type === 'done') {
            if (data && data.status > 0) {
                finish(id, function (q, v) { q.resolve({ status: v }); }, data.status);
            } else {
                finish(id, function (q, v) { q.reject({ status: 0, err: v }); }, (data && data.err) || 'network');
            }
        }
    }

    function start(url, headers, onChunk, opts) {
        opts = opts || {};
        return new Promise(function (resolve, reject) {
            var b = bridge();
            if (!b) { reject({ status: 0, err: 'network' }); return; }
            var id = nextId();
            var idleMs = opts.timeoutMs || 12000;
            pending[id] = {
                resolve: resolve, reject: reject, onChunk: onChunk,
                bytes: 0, maxBytes: opts.maxBytes || 0, idleMs: idleMs, timer: null, deadline: null
            };
            if (opts.deadlineMs) {
                pending[id].deadline = setTimeout(function () { failWith(id, 'timeout'); }, opts.deadlineMs);
            }
            arm(id);
            try {
                b.fetch(id, url, JSON.stringify(headers || {}), idleMs, opts.maxBytes || 0);
            } catch (e) {
                failWith(id, 'network');
            }
        });
    }

    function get(url, headers, opts) {
        opts = opts || {};
        var parts = [];
        return start(url, headers, function (t) { parts.push(t); return true; }, {
            timeoutMs: opts.timeoutMs,
            maxBytes: opts.maxBytes || GET_MAX
        }).then(function (r) { return { status: r.status, body: parts.join('') }; });
    }

    function stream(url, headers, onChunk, opts) {
        return start(url, headers, onChunk, opts);
    }

    window.PortalNative = { onEvent: onEvent };
    if (hasPalm()) lunaPing();
    if (hasTizenSvc()) tzPing();

    return { available: available, starting: starting, whenReady: whenReady, get: get, stream: stream };
})();
