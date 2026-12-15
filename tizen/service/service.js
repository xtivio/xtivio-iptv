/* Xtivio portal helper (Tizen service). ES5, Node core modules only, nothing to install.
 *
 * A web page cannot send Cookie, Referer or User-Agent, which a MAG / Stalker portal expects. This service makes the
 * request for the page, with exactly the headers it is given, and hands the answer back in pieces. It listens on the
 * loopback address of the TV only. Same behaviour as PortalHttp.kt (Android) and the webOS service.
 *
 *   GET  /ping    -> { ok: true, svc: 'xtivio-portal', v: 1, node: 'v12.16.3', port: 8765 }
 *   POST /fetch   body: { url, headers, timeoutMs, maxBytes }
 *          The answer is one JSON object per line (newline separated), in order:
 *            { "t": "c", "d": "<text>" } ...                       pieces of the body (UTF-8, about 64 KB each)
 *            { "t": "done", "status": 200 }                       or { "t": "done", "status": 0, "err": "network" | "timeout" | "too-large" }
 *          An HTTP error status (403, 404, ...) is a normal 'done' with that status; the page decides what it means.
 *          The page stops a transfer by closing the connection (XMLHttpRequest.abort()).
 *
 * Who may call it: every request must carry the header X-Xtivio-Svc: 1 and must not come from a web page
 * (an Origin of http or https is refused), so a site opened in the TV's browser cannot make the TV fetch addresses.
 * The answers carry no CORS headers; the Tizen app page is allowed to read them by its widget access rules. */
"use strict";
var http = require("http");
var https = require("https");
var zlib = require("zlib");
var urlmod = require("url");

var PORTS = [8765, 8766, 8767, 8768, 8769];
var VERSION = 1;
var CHUNK_CHARS = 65536;
var MAX_REDIRECTS = 5;
var MAX_BODY = 65536;        // request body from the page (url + headers)
var BACKSTOP_MS = 15 * 60 * 1000;
var boundPort = 0;

function clamp(n, lo, hi, dflt) {
    n = parseInt(n, 10);
    if (!isFinite(n)) return dflt;
    return Math.max(lo, Math.min(hi, n));
}
function json(res, code, obj) {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(obj));
}
function originAllowed(req) {
    var o = req.headers.origin;
    if (!o) return true;
    return !/^https?:/i.test(String(o));
}
function allowed(req) {
    return originAllowed(req) && req.headers["x-xtivio-svc"] === "1";
}

function doFetch(p, res) {
    var finished = false, upstream = null, timer = null, received = 0;
    var idleMs = clamp(p.timeoutMs, 2000, 120000, 12000);
    var maxBytes = clamp(p.maxBytes, 0, 1 << 30, 0);
    var headers = {};
    var hin = p.headers || {};
    for (var k in hin) if (Object.prototype.hasOwnProperty.call(hin, k) && typeof hin[k] === "string") headers[k] = hin[k];

    function send(o) {
        if (finished && o.t !== "done") return false;
        try { res.write(JSON.stringify(o) + "\n"); return true; } catch (e) { return false; }
    }
    function end() {
        if (timer) clearTimeout(timer);
        try { res.end(); } catch (e) { /* gone */ }
    }
    function done(status, err) {
        if (finished) return;
        finished = true;
        var o = { t: "done", status: status };
        if (status <= 0) { o.status = 0; o.err = err || "network"; }
        send(o);
        end();
    }
    function stop(reason) {
        if (finished) return;
        try { if (upstream) upstream.abort(); } catch (e) { /* ignore */ }
        if (reason === "cancel") { finished = true; if (timer) clearTimeout(timer); return; }   // the page left: nothing to answer
        done(0, reason);
    }

    var target;
    try { target = urlmod.parse(String(p.url || "")); } catch (e0) { target = null; }
    if (!target || !/^https?:$/.test(target.protocol || "") || !target.hostname) { res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }); done(0, "network"); return; }

    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.on("close", function () { stop("cancel"); });
    timer = setTimeout(function () { stop("timeout"); }, BACKSTOP_MS);

    function go(urlStr, hops) {
        var u = urlmod.parse(urlStr);
        var lib = u.protocol === "https:" ? https : http;
        var opt = { hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80), path: u.path, method: "GET", headers: headers, agent: false };
        upstream = lib.request(opt, function (r) {
            var sc = r.statusCode || 0;
            if (sc >= 300 && sc < 400 && r.headers.location && hops < MAX_REDIRECTS) {
                r.resume();
                go(urlmod.resolve(urlStr, String(r.headers.location)), hops + 1);
                return;
            }
            var enc = String(r.headers["content-encoding"] || "").toLowerCase();
            var src = r;
            if (enc === "gzip" || enc === "x-gzip") { src = r.pipe(zlib.createGunzip()); src.on("error", function () { stop("network"); }); }
            else if (enc === "deflate") { src = r.pipe(zlib.createInflate()); src.on("error", function () { stop("network"); }); }
            src.setEncoding("utf8");
            var buf = "";
            src.on("data", function (c) {
                if (finished) return;
                received += c.length;
                if (maxBytes && received > maxBytes) { stop("too-large"); return; }
                buf += c;
                while (buf.length >= CHUNK_CHARS) {
                    if (!send({ t: "c", d: buf.slice(0, CHUNK_CHARS) })) { stop("cancel"); return; }
                    buf = buf.slice(CHUNK_CHARS);
                }
            });
            src.on("end", function () {
                if (finished) return;
                if (buf && !send({ t: "c", d: buf })) { stop("cancel"); return; }
                done(sc, null);
            });
            r.on("aborted", function () { stop("network"); });
            r.on("error", function () { stop("network"); });
            r.setTimeout(idleMs, function () { stop("timeout"); });
        });
        upstream.on("error", function () { stop("network"); });
        upstream.setTimeout(idleMs, function () { stop("timeout"); });
        upstream.end();
    }
    try { go(String(p.url), 0); } catch (e2) { stop("network"); }
}

function handler(req, res) {
    var path = String(req.url || "").split("?")[0];
    if (req.method === "OPTIONS") { res.writeHead(403); res.end(); return; }   // never answers a browser preflight
    if (!allowed(req)) { res.writeHead(403, { "Content-Type": "text/plain" }); res.end("forbidden"); return; }
    if (req.method === "GET" && path === "/ping") { json(res, 200, { ok: true, svc: "xtivio-portal", v: VERSION, node: process.version, port: boundPort }); return; }
    if (req.method === "POST" && path === "/fetch") {
        var chunks = [], n = 0, bad = false;
        req.on("data", function (c) {
            n += c.length;
            if (n > MAX_BODY) { bad = true; try { req.destroy(); } catch (e) { /* ignore */ } return; }
            chunks.push(c);
        });
        req.on("end", function () {
            if (bad) return;
            var p = null;
            try { p = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) { p = null; }
            if (!p || typeof p !== "object") { json(res, 400, { error: "bad request" }); return; }
            doFetch(p, res);
        });
        return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" }); res.end("not found");
}

/* Take the first free port. When another copy of this service already answers on one, this one stops: one is enough.
 * Starting twice (onStart, then onRequest on every launch of the service) does nothing the second time. */
var server = null;
function listen(i) {
    if (i >= PORTS.length) { server = null; return; }
    var srv = http.createServer(handler);
    srv.on("error", function (e) {
        if (e && e.code === "EADDRINUSE") { listen(i + 1); } else { server = null; }
    });
    srv.listen(PORTS[i], "127.0.0.1", function () { boundPort = PORTS[i]; server = srv; });
    server = srv;
}
function start() { if (!server) listen(0); }

module.exports.onStart = function () { start(); };
module.exports.onRequest = function () { start(); };
module.exports.onExit = function () { try { if (server) server.close(); } catch (e) { /* ignore */ } server = null; boundPort = 0; };
if (require.main === module) { start(); }
