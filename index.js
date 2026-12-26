const express = require("express");
const axios = require("axios");
const CryptoJS = require("crypto-js");
const NodeCache = require("node-cache");
const https = require("https");

let puppeteer = null;
try { puppeteer = require("puppeteer"); console.log("[Puppeteer] ✅"); }
catch (e) { console.log("[Puppeteer] ⚠️"); }

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const SSL_AGENT = new https.Agent({ rejectUnauthorized: false, keepAlive: true });
const appCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
const masterCache = new NodeCache({ stdTTL: 60, checkperiod: 20 });
const activeRequests = new Map();

async function fetchWithCache(key, fn, ttl) {
    if (appCache.has(key)) {
        const c = appCache.get(key);
        if (c != null) return c;
        appCache.del(key);
    }
    if (activeRequests.has(key)) return await activeRequests.get(key);
    const p = (async () => {
        try {
            const d = await fn();
            if (d != null) ttl ? appCache.set(key, d, ttl) : appCache.set(key, d);
            return d;
        } finally { activeRequests.delete(key); }
    })();
    activeRequests.set(key, p);
    return await p;
}

// AES
const KEY = CryptoJS.enc.Utf8.parse("0123456789abcdef");
const IV = CryptoJS.enc.Utf8.parse("fedcba9876543210");
function encryptAES(d) {
    const e = CryptoJS.AES.encrypt(d, KEY, { iv: IV, mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7 });
    return e.toString() + ":" + CryptoJS.enc.Base64.stringify(IV);
}
function decryptAES(t) {
    t = t.trim();
    const i = t.lastIndexOf(":");
    return CryptoJS.AES.decrypt(t.substring(0, i), KEY, {
        iv: CryptoJS.enc.Base64.parse(t.substring(i + 1)),
        mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7
    }).toString(CryptoJS.enc.Utf8);
}

// اجلب التصنيفات مباشرة من API بدلاً من قائمة ثابتة داخل الملف.
async function getAllTopics() {
    return await fetchWithCache("api_all_topics", async () => {
        const payload = {
            "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
            "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
            "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
            "isPremium": false, "isCoupon_active": false, "hideAds": false, "appCount": "{}",
            "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv"
        };
        const encrypted = encryptAES(JSON.stringify(payload));
        const response = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getliveTopics", encrypted, {
            headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com" },
            timeout: 20000, responseType: "arraybuffer"
        });
        const raw = Buffer.from(response.data).toString("utf-8").trim();
        let decoded;
        try { decoded = JSON.parse(decryptAES(raw)); }
        catch (_) { decoded = JSON.parse(raw); }
        const list = Array.isArray(decoded) ? decoded :
            (decoded.live_topics || decoded.topics || decoded.categories || decoded.data || decoded.live || []);
        const topics = list.map(t => ({
            id_topic: String(t.id_topic || t.topic_id || t.topicId || t.id || t.topic || "").trim(),
            name_topic: String(t.name_topic || t.topic_name || t.topicName || t.name || t.title || t.topic || "").trim(),
            img_url_topic: String(t.img_url_topic || t.img_url || t.image || "").trim()
        })).filter(t => t.id_topic);
        if (!topics.length) throw new Error("getAllTopics returned no topics; check the upstream endpoint/response format");
        return topics;
    }, 300);
}

const DEFAULT_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const DEFAULT_HEADERS = { "User-Agent": DEFAULT_AGENT };

function isOk(status) { return status >= 200 && status < 300; }

function cleanHeaders(h) {
    const out = {};
    if (!h) return out;
    if (Array.isArray(h)) {
        for (const it of h) {
            if (it && it.name != null && it.value != null) out[String(it.name)] = String(it.value);
        }
        return out;
    }
    if (typeof h === "object") {
        for (const k of Object.keys(h)) {
            if (h[k] == null) continue;
            out[String(k)] = String(h[k]);
        }
    }
    return out;
}

function hasHeader(h, name) {
    const n = String(name).toLowerCase();
    return Object.keys(h || {}).some(k => k.toLowerCase() === n);
}

function mergeHeaders(base, extra) {
    const out = cleanHeaders(base);
    const ex = cleanHeaders(extra);
    for (const k of Object.keys(ex)) {
        if (!hasHeader(out, k)) out[k] = ex[k];
    }
    return out;
}

function withReferer(headers, referer) {
    const out = cleanHeaders(headers);
    if (!hasHeader(out, "referer") && referer) out["Referer"] = referer;
    return out;
}

function agentToUA(agent) {
    if (!agent) return DEFAULT_AGENT;
    const a = String(agent).trim();
    if (!a || ["redirect", "double_redirect", "advanced", "stop", "all_streams_redirect"].includes(a)) return DEFAULT_AGENT;
    return a;
}

function encodeHeadersParam(headers) {
    try {
        return Buffer.from(JSON.stringify(cleanHeaders(headers)), "utf8").toString("base64")
            .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    } catch (e) { return ""; }
}

function decodeHeadersParam(s) {
    try {
        if (!s) return {};
        const b64 = String(s).replace(/-/g, "+").replace(/_/g, "/");
        const obj = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
        return cleanHeaders(obj);
    } catch (e) { return {}; }
}

function proxyHeadersFromQuery(req) {
    const h = decodeHeadersParam(req.query.h);
    if (!hasHeader(h, "referer") && req.query.referer) h["Referer"] = String(req.query.referer);
    if (!hasHeader(h, "user-agent")) h["User-Agent"] = String(req.query.ua || DEFAULT_AGENT);
    if (!hasHeader(h, "accept")) h["Accept"] = "*/*";
    if (!hasHeader(h, "accept-language")) h["Accept-Language"] = "en-US,en;q=0.9";
    return h;
}

// ===== كشف HLS من المحتوى فقط (بدون الاعتماد على الامتداد) =====
function looksLikePlaylist(s) {
    return typeof s === "string" && (s.includes("#EXTM3U") || s.includes("#EXTINF") || s.includes("#EXT-X-"));
}

function stripToPlaylist(s) {
    if (!s) return null;
    const i = s.indexOf("#EXTM3U");
    if (i >= 0) return s.slice(i);
    const j = s.search(/#EXT(?:INF|-X-)/);
    if (j >= 0) return "#EXTM3U\n" + s.slice(j);
    return null;
}

function tryPlaylistText(t) {
    if (!t) return null;
    if (t.includes("\\n") || t.includes("\\r")) {
        const un = t.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\\r/g, "\n");
        if (looksLikePlaylist(un)) return stripToPlaylist(un);
    }
    if (looksLikePlaylist(t)) return stripToPlaylist(t);
    return null;
}

function normalizePlaylist(input) {
    if (input == null) return null;
    let s = Buffer.isBuffer(input) ? input.toString("utf8") : String(input);
    s = s.replace(/^\uFEFF/, "").trim();
    if (!s) return null;

    // أسطر مقسومة بـ \n حرفية
    const direct = tryPlaylistText(s);
    if (direct) return direct;

    // مُرمّز URL-encode
    if (s.includes("%23EXT") || s.includes("%23")) {
        try {
            const d = decodeURIComponent(s);
            const r = tryPlaylistText(d);
            if (r) return r;
        } catch (e) {}
    }

    // base64
    if (/^[A-Za-z0-9+/=\s_-]+$/.test(s) && s.length > 12) {
        try {
            const d = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
            const r = tryPlaylistText(d);
            if (r) return r;
        } catch (e) {}
    }

    // JSON يلف قائمة أو رابطاً
    if (s.startsWith("{") || s.startsWith("[")) {
        try {
            const j = JSON.parse(s);
            const found = findPlaylistInJson(j);
            if (found?.text) return tryPlaylistText(found.text);
        } catch (e) {}
    }
    return null;
}

function findPlaylistInJson(j, depth = 0) {
    if (depth > 5 || j == null) return null;
    if (typeof j === "string") {
        const t = j.replace(/^\uFEFF/, "").trim();
        if (looksLikePlaylist(t)) return { text: t };
        if (/^[A-Za-z0-9+/=]{16,}$/.test(t)) {
            try {
                const d = Buffer.from(t, "base64").toString("utf8");
                if (looksLikePlaylist(d)) return { text: d };
            } catch (e) {}
        }
        return null;
    }
    if (Array.isArray(j)) {
        for (const v of j) { const r = findPlaylistInJson(v, depth + 1); if (r) return r; }
        return null;
    }
    if (typeof j === "object") {
        for (const k of ["playlist", "m3u8", "content", "data", "text", "body", "result", "url", "link", "stream"]) {
            if (k in j) { const r = findPlaylistInJson(j[k], depth + 1); if (r) return r; }
        }
        for (const k of Object.keys(j)) {
            const r = findPlaylistInJson(j[k], depth + 1);
            if (r) return r;
        }
    }
    return null;
}

function findUrlInJson(j, depth = 0) {
    if (depth > 5 || j == null) return null;
    if (typeof j === "string") {
        const t = j.trim();
        return /^https?:\/\//i.test(t) ? t : null;
    }
    if (Array.isArray(j)) {
        for (const v of j) { const r = findUrlInJson(v, depth + 1); if (r) return r; }
        return null;
    }
    if (typeof j === "object") {
        for (const k of ["url", "link", "stream", "src", "file", "playlist", "m3u8", "data", "result"]) {
            if (k in j) { const r = findUrlInJson(j[k], depth + 1); if (r) return r; }
        }
    }
    return null;
}

function extractUrlFromJsonBody(body, baseUrl) {
    const s = String(body || "").trim();
    if (!s.startsWith("{") && !s.startsWith("[")) return null;
    try {
        const j = JSON.parse(s);
        const u = findUrlInJson(j);
        if (!u) return null;
        return new URL(u, baseUrl).href;
    } catch (e) { return null; }
}

// إعادة كتابة قائمة HLS: كل URI يمر عبر البروكسي حاملاً كل الهيدرات
function rewritePlaylist(text, baseUrl, headers, srv) {
    const hq = encodeHeadersParam(headers);
    const abs = (u) => {
        const t = String(u || "").trim();
        if (!t) return t;
        if (/^(https?:|data:|skd:)/i.test(t)) return t;
        try { return new URL(t, baseUrl).href; } catch (e) { return t; }
    };
    const wrap = (endpoint, u) => {
        const full = abs(u);
        if (!full) return full;
        if (/^(data:|skd:)/i.test(full)) return full;
        return `${srv}${endpoint}?url=${encodeURIComponent(full)}&h=${hq}`;
    };

    const lines = String(text || "").split(/\r?\n/);
    const out = [];
    let nextIsPlaylist = false;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) { out.push(raw); continue; }
        if (line.startsWith("#")) {
            let newLine = line;
            if (/URI="/i.test(line)) {
                newLine = line.replace(/URI="([^"]*)"/gi, (m, uri) => {
                    if (!uri) return m;
                    if (/^#EXT-X-(KEY|SESSION-KEY)/i.test(line)) return `URI="${wrap("/proxy/key", uri)}"`;
                    if (/^#EXT-X-(MAP|PART|PRELOAD-HINT)/i.test(line)) return `URI="${wrap("/proxy/segment", uri)}"`;
                    if (/^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT)/i.test(line)) return `URI="${wrap("/proxy/playlist", uri)}"`;
                    return `URI="${wrap("/proxy/segment", uri)}"`;
                });
            }
            if (/^#EXT-X-STREAM-INF/i.test(line)) nextIsPlaylist = true;
            out.push(newLine);
            continue;
        }
        out.push(wrap(nextIsPlaylist ? "/proxy/playlist" : "/proxy/segment", line));
        nextIsPlaylist = false;
    }
    return out.join("\n");
}

function sniffSegmentContentType(buf) {
    if (!buf || !buf.length) return null;
    if (buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) return "video/mp2t";
    const head = Buffer.from(buf.slice(0, 64)).toString("latin1");
    if (/(ftyp|styp|moof|sidx|moov)/.test(head)) return "video/mp4";
    return null;
}

function parseDataUrl(dataUrl, fallbackAgent) {
    try {
        const obj = (typeof dataUrl === "string") ? JSON.parse(dataUrl) : (dataUrl || {});
        const url = obj.url || obj.link || "";
        const agent = obj.agent || fallbackAgent || DEFAULT_AGENT;
        const headers = cleanHeaders(obj.headers || {});
        const cookie = obj.cookie || obj.cookies;
        if (cookie && !hasHeader(headers, "cookie")) headers["Cookie"] = String(cookie);
        if (obj.referer && !hasHeader(headers, "referer")) headers["Referer"] = String(obj.referer);
        if (obj.origin && !hasHeader(headers, "origin")) headers["Origin"] = String(obj.origin);
        if (!hasHeader(headers, "user-agent")) headers["User-Agent"] = agentToUA(agent);
        return {
            url, agent, headers,
            drm: obj.drm || null, mediatype: obj.mediatype || null, iframe: obj.iframe || null,
            description: obj.description || "", acceptSSL: obj.acceptSSL, swap: obj.swap || null
        };
    } catch (e) {
        return { url: (typeof dataUrl === "string") ? dataUrl : "", agent: fallbackAgent || DEFAULT_AGENT, headers: { ...DEFAULT_HEADERS }, drm: null, mediatype: null, iframe: null, description: "" };
    }
}

async function sendRequest(channelId, urlData, agent, encryptedRawData = "", endpoint = "getLiveByRedirect") {
    const postData = {
        "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
        "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
        "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
        "isPremium": false, "isCoupon_active": false, "hideAds": false,
        "appCount": "{\"adsFailed\":73,\"adsLoaded\":56,\"adsShowed\":17,\"runCount\":8}",
        "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
        "id": channelId, "url": urlData, "agent": agent, "raw_data": encryptedRawData
    };
    const encryptedBody = encryptAES(JSON.stringify(postData));
    const response = await axios.post(`http://redirect.1spbgmu.com/redirect/${endpoint}`, encryptedBody, {
        headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "redirect.1spbgmu.com", "Connection": "Keep-Alive", "Accept-Encoding": "gzip" },
        timeout: 15000, responseType: "arraybuffer"
    });
    const enc = Buffer.from(response.data).toString("utf-8");
    return { encrypted_response: enc, decrypted_response: JSON.parse(decryptAES(enc)) };
}

async function resolveRedirectUrl(channelId, fakeUrl) {
    let currentUrl = fakeUrl, currentAgent = "redirect", encryptedRawData = "";
    let maxSteps = 6, lastData = null;

    while (maxSteps-- > 0) {
        const endpoint = currentAgent === "double_redirect" ? "getLiveByDoubleRedirect" : "getLiveByRedirect";
        let result = null;
        try { result = await sendRequest(channelId, currentUrl, currentAgent, encryptedRawData, endpoint); }
        catch (e) { return null; }

        if (!result?.decrypted_response?.data) return null;
        const data = result.decrypted_response.data;
        if (!data.url) return null;

        const newAgent = data.agent || "stop";
        const parsed = parseDataUrl(data.url, null);
        lastData = parsed;

        if (newAgent === "advanced" || newAgent === "stop") {
            if (parsed.url?.includes(".LS.V2") && result.encrypted_response && !encryptedRawData) {
                encryptedRawData = result.encrypted_response.trim();
                currentUrl = data.url; currentAgent = "double_redirect"; continue;
            }
            if (parsed.url?.startsWith("http")) return parsed;
            break;
        }
        if (newAgent === "redirect" || newAgent === "double_redirect") {
            currentUrl = data.url; currentAgent = newAgent; encryptedRawData = ""; continue;
        }
        break;
    }
    return lastData?.url?.startsWith("http") ? lastData : null;
}

// Puppeteer
let _browser = null, _bp = null;
async function getBrowser() {
    if (!puppeteer) return null;
    if (_browser && _browser.isConnected()) return _browser;
    if (_bp) return await _bp;
    _bp = (async () => {
        try {
            _browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--ignore-certificate-errors"] });
            _browser.on('disconnected', () => { _browser = null; _bp = null; });
            return _browser;
        } catch (e) { _bp = null; return null; } finally { _bp = null; }
    })();
    return await _bp;
}

async function puppeteerCapture(pageUrl, headers = {}, waitMs = 6000) {
    const browser = await getBrowser();
    if (!browser) return null;
    let page = null;
    try {
        page = await browser.newPage();
        await page.setUserAgent(headers["User-Agent"] || DEFAULT_AGENT);
        await page.setExtraHTTPHeaders({ ...headers });
        await page.evaluateOnNewDocument(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
        const m3u8s = new Set();
        page.on("response", (res) => {
            try {
                const u = res.url();
                const ct = (res.headers()['content-type'] || '').toLowerCase();
                if (u.includes(".m3u8") || ct.includes("mpegurl")) m3u8s.add(u);
            } catch (e) {}
        });
        await page.goto(pageUrl, { waitUntil: "networkidle2", timeout: 25000 }).catch(() => {});
        await new Promise(r => setTimeout(r, waitMs));
        const html = await page.content().catch(() => "");
        return { html, m3u8s: [...m3u8s] };
    } catch (e) { return null; }
    finally { if (page) await page.close().catch(() => {}); }
}

async function puppeteerFetch(url, headers = {}) {
    const browser = await getBrowser();
    if (!browser) return null;
    let page = null;
    try {
        page = await browser.newPage();
        await page.setUserAgent(headers["User-Agent"] || DEFAULT_AGENT);
        await page.setExtraHTTPHeaders({ ...headers });
        const result = await page.evaluate(async (u, h) => {
            try {
                const r = await fetch(u, { headers: h, credentials: 'include' });
                const buf = await r.arrayBuffer();
                return { status: r.status, ct: r.headers.get('content-type') || '', bytes: Array.from(new Uint8Array(buf)) };
            } catch (e) { return { status: 0, error: e.message }; }
        }, url, headers);
        if (result.status === 0) return null;
        return { status: result.status, data: Buffer.from(result.bytes), contentType: result.ct };
    } finally { if (page) await page.close().catch(() => {}); }
}

async function axiosGetRaw(url, headers = {}, timeout = 15000, maxHops = 8) {
    let cur = url;
    const h = { "Accept": "*/*", "Accept-Language": "en-US,en;q=0.9", ...headers };
    for (let hop = 0; hop < maxHops; hop++) {
        const res = await axios.get(cur, {
            headers: h, timeout, httpsAgent: SSL_AGENT, maxRedirects: 0,
            validateStatus: () => true, responseType: "arraybuffer", decompress: true
        });
        const loc = res.headers && res.headers.location;
        if ([301, 302, 303, 307, 308].includes(res.status) && loc) {
            cur = new URL(String(loc), cur).href;
            continue;
        }
        return {
            status: res.status,
            data: res.data,
            contentType: String(res.headers["content-type"] || "").toLowerCase(),
            headers: res.headers || {},
            finalUrl: cur,
            engine: "axios"
        };
    }
    return { status: 0, error: "too many redirects" };
}

async function stealthFetch(url, headers = {}, timeout = 15000) {
    try {
        const res = await axiosGetRaw(url, headers, timeout);
        if (isOk(res.status)) return res;
    } catch (e) {}

    const p = await puppeteerFetch(url, headers);
    if (p && isOk(p.status)) {
        return { status: p.status, data: p.data, contentType: (p.contentType || '').toLowerCase(), engine: 'puppeteer', finalUrl: url };
    }
    return { status: 0, error: "both engines failed" };
}

// ===== جلب مع بدائل هيدرات: بعض السيرفرات (مثل edgenext) ترفض الطلب 403 إذا وصلها Referer/Origin =====
function stripHeaderNames(h, names) {
    const out = cleanHeaders(h);
    const low = names.map(n => String(n).toLowerCase());
    for (const k of Object.keys(out)) {
        if (low.includes(k.toLowerCase())) delete out[k];
    }
    return out;
}

function setHeaderCI(h, name, value) {
    const low = String(name).toLowerCase();
    const key = Object.keys(h).find(k => k.toLowerCase() === low);
    if (key) h[key] = value; else h[name] = value;
    return h;
}

function buildHeaderVariants(headers, url = "") {
    const base = cleanHeaders(headers);
    const list = [base];

    // 1) بدون Referer / Origin
    const noRef = stripHeaderNames(base, ["referer", "origin"]);
    list.push(noRef);

    // 2) بدون Referer + User-Agent متصفح كامل
    const browserUa = { ...noRef };
    setHeaderCI(browserUa, "User-Agent", DEFAULT_AGENT);
    list.push(browserUa);

    // 3) إذا ما كان فيه Referer: جرّب إرسال Origin/Referer للمصدر نفسه (مواقع تطلب hotlink protection)
    if (!hasHeader(base, "referer") && url) {
        try {
            const origin = new URL(url).origin + "/";
            const withRef = { ...browserUa };
            setHeaderCI(withRef, "Referer", origin);
            list.push(withRef);
        } catch (e) {}
    }

    const seen = new Set();
    const out = [];
    for (const h of list) {
        const key = JSON.stringify(Object.keys(h).map(k => k.toLowerCase()).sort().map(k => {
            const real = Object.keys(h).find(x => x.toLowerCase() === k) || k;
            return [k, String(h[real])];
        }));
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(h);
    }
    return out;
}

// يجرب الهيدرات كما هي، ثم بدون Referer/Origin، ثم بـ UA متصفح — ويرجّع الهيدرات التي نجحت فعلاً
async function upstreamFetch(url, headers = {}, timeout = 15000) {
    const variants = buildHeaderVariants(headers, url);
    let last = { status: 0, error: "fetch failed" };

    for (const h of variants) {
        let res = null;
        try {
            res = await axiosGetRaw(url, h, timeout);
        } catch (e) {
            res = { status: 0, error: e.message };
        }
        if (isOk(res.status)) {
            res.usedHeaders = h;
            return res;
        }
        last = res || last;
        if (!res || res.status === 0) break; // مشكلة شبكة/مهلة — لا نعيد المحاولة
    }

    if (puppeteer) {
        for (const h of variants) {
            try {
                const p = await puppeteerFetch(url, h);
                if (p && isOk(p.status)) {
                    return {
                        status: p.status, data: p.data,
                        contentType: (p.contentType || "").toLowerCase(),
                        engine: "puppeteer", finalUrl: url, usedHeaders: h
                    };
                }
            } catch (e) {}
        }
    }
    return { ...last, usedHeaders: cleanHeaders(headers) };
}

function extractM3u8FromHtml(html, baseUrl) {
    const set = new Set();
    for (const m of html.matchAll(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/gi)) set.add(m[1]);
    for (const m of html.matchAll(/(?:url|source|file|src|stream|playlist|hls|video|m3u8|link)\s*[:=]\s*["']([^"']+)["']/gi)) {
        let u = m[1];
        if (u.startsWith('http') || u.startsWith('/')) {
            try { set.add(new URL(u, baseUrl).href); } catch (e) {}
        }
    }
    for (const m of html.matchAll(/["'](\/[^"'\s<>]+\.m3u8[^"'\s<>]*)["']/gi)) {
        try { set.add(new URL(m[1], baseUrl).href); } catch (e) {}
    }
    for (const m of html.matchAll(/atob\s*\(\s*['"]([A-Za-z0-9+/=]{20,})['"]\s*\)/g)) {
        try {
            const d = Buffer.from(m[1], 'base64').toString('utf-8');
            if (d.startsWith('http')) set.add(d);
        } catch (e) {}
    }
    return [...set];
}

// ==========================================
// 🎯 resolveOne — نفس منطق السكربت العامل
// ==========================================
async function resolveOne(id_live, c, timeout = 12000) {
    try {
        const cHeaders = cleanHeaders(c.headers || {});
        let info = null;
        if (c.agent === "redirect" || c.agent === "double_redirect") {
            info = await resolveRedirectUrl(id_live, c.url);
        } else {
            const raw = c.url.startsWith("{") ? c.url : JSON.stringify({ url: c.url, agent: c.agent });
            info = parseDataUrl(raw, c.agent);
        }
        if (!info || !info.url) return { success: false, error: "redirect failed" };

        // ادمج هيدرات المصدر كاملة مع هيدرات نتيجة التوجيه
        info.headers = mergeHeaders(info.headers, cHeaders);
        if (!Object.keys(info.headers).length) info.headers = { ...DEFAULT_HEADERS };
        if (!info.description && c.description) info.description = c.description;

        let targetUrl = info.url;
        let targetHeaders = cleanHeaders(info.headers);

        for (let hop = 0; hop < 4; hop++) {
            const fetched = await upstreamFetch(targetUrl, targetHeaders, timeout);
            const okHeaders = cleanHeaders(fetched.usedHeaders || targetHeaders);

            if (!isOk(fetched.status)) {
                if (puppeteer) {
                    const captured = await puppeteerCapture(targetUrl, targetHeaders, 6000);
                    if (captured?.m3u8s?.length) {
                        for (const mu of captured.m3u8s) {
                            const r = await upstreamFetch(mu, okHeaders, 12000);
                            if (isOk(r.status)) {
                                const tb = normalizePlaylist(Buffer.from(r.data).toString('utf-8'));
                                if (tb) return { success: true, m3u8: tb, finalUrl: r.finalUrl || mu, headers: cleanHeaders(r.usedHeaders || okHeaders), description: info.description };
                            }
                        }
                    }
                }
                return { success: false, error: `fetch ${fetched.error || fetched.status}` };
            }

            const body = Buffer.from(fetched.data).toString('utf-8');
            const finalUrl = fetched.finalUrl || targetUrl;

            // 1) HLS من المحتوى فقط — مهما كان الامتداد (m3u8 / html / js / بلا امتداد / مموّه)
            const pl = normalizePlaylist(body);
            if (pl) {
                return { success: true, m3u8: pl, finalUrl, headers: okHeaders, description: info.description };
            }

            // 2) جسم JSON يلف رابط بث
            const wrappedUrl = extractUrlFromJsonBody(body, finalUrl);
            if (wrappedUrl && wrappedUrl !== targetUrl) {
                const parsed = parseDataUrl(wrappedUrl.startsWith("{") ? wrappedUrl : JSON.stringify({ url: wrappedUrl }), null);
                targetHeaders = mergeHeaders(parsed.headers, okHeaders);
                targetUrl = parsed.url || wrappedUrl;
                continue;
            }

            // 3) صفحة HTML فيها رابط بث
            for (const su of extractM3u8FromHtml(body, finalUrl)) {
                const r = await upstreamFetch(su, okHeaders, 12000);
                if (isOk(r.status)) {
                    const tb = normalizePlaylist(Buffer.from(r.data).toString('utf-8'));
                    if (tb) return { success: true, m3u8: tb, finalUrl: r.finalUrl || su, headers: cleanHeaders(r.usedHeaders || okHeaders), description: info.description };
                }
            }

            // 4) Puppeteer dynamic
            if (puppeteer) {
                const captured = await puppeteerCapture(targetUrl, targetHeaders, 7000);
                if (captured?.m3u8s?.length) {
                    for (const mu of captured.m3u8s) {
                        const r = await upstreamFetch(mu, okHeaders, 15000);
                        if (isOk(r.status)) {
                            const tb = normalizePlaylist(Buffer.from(r.data).toString('utf-8'));
                            if (tb) return { success: true, m3u8: tb, finalUrl: r.finalUrl || mu, headers: cleanHeaders(r.usedHeaders || okHeaders), description: info.description };
                        }
                    }
                }
            }

            return { success: false, error: "no m3u8 found" };
        }
        return { success: false, error: "too many hops" };
    } catch (e) { return { success: false, error: e.message }; }
}

async function getLiveData(id_live) {
    return await fetchWithCache(`livedata_${id_live}`, async () => {
        const postData = {
            "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
            "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
            "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
            "isPremium": false, "isCoupon_active": false, "hideAds": false,
            "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
            "type": "tv", "id_live": id_live, "id": id_live, "live_id": id_live, "channel_id": id_live
        };
        const enc = encryptAES(JSON.stringify(postData));
        const res = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveAllStreamsById", enc, {
            headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)" },
            httpsAgent: SSL_AGENT, responseType: "arraybuffer", timeout: 15000
        });
        return JSON.parse(decryptAES(Buffer.from(res.data).toString("utf-8"))).live || null;
    }, 120);
}

function buildCandidates(ld) {
    const out = [];
    const pushCandidate = (rawUrl, rawAgent, description) => {
        let raw = (typeof rawUrl === "string") ? rawUrl.trim() : "";
        if (!raw || raw === "empty") return;
        let agent = rawAgent || "";
        let url = raw;

        if (raw.startsWith("{")) {
            try {
                const obj = JSON.parse(raw);
                if (obj && (obj.url || obj.link)) {
                    url = obj.url || obj.link;
                    agent = obj.agent || agent;
                }
            } catch (e) { /* ليس JSON كاملاً */ }
        }
        if (!url || url === "empty") return;

        let info;
        if (raw.startsWith("{")) {
            info = parseDataUrl(raw, agent || DEFAULT_AGENT);
            if (!info.url) info = parseDataUrl(JSON.stringify({ url, agent: agent || DEFAULT_AGENT }), agent || DEFAULT_AGENT);
        } else {
            info = parseDataUrl(JSON.stringify({ url, agent: agent || DEFAULT_AGENT }), agent || DEFAULT_AGENT);
        }
        if (!info.url || info.url === "empty" || info.url.startsWith("{")) return;

        if (!info.description && description) info.description = description;
        if (!info.description) {
            const dl = info.url.match(/description_([^_]+)_/i);
            if (dl) info.description = dl[1];
        }

        out.push({
            url: info.url,
            agent: agent || info.agent || DEFAULT_AGENT,
            headers: info.headers,
            drm: info.drm,
            mediatype: info.mediatype,
            iframe: info.iframe,
            description: info.description,
            idx: out.length + 1
        });
    };

    if (ld.url && ld.url !== "empty") pushCandidate(ld.url, ld.agent || "", ld.description || "");

    if (ld.backup) {
        for (const part of String(ld.backup).split("-;-")) {
            const t = part.trim();
            if (!t) continue;

            // إدخال JSON كامل بدون لاحقة agent
            if (t.startsWith("{")) {
                try {
                    const obj = JSON.parse(t);
                    if (obj && (obj.url || obj.link)) {
                        pushCandidate(t, obj.agent || ld.agent || "", obj.description || "");
                        continue;
                    }
                } catch (e) { /* قد يكون JSON وبعده -- agent */ }
            }

            const sp = t.split("--");
            let u = t, a = "";
            if (sp.length > 1) {
                a = sp.pop().trim();
                u = sp.join("--").trim();
            }
            if (!u || u === "empty") continue;
            let desc = "";
            const dl = u.match(/description_([^_]+)_/i);
            if (dl) desc = dl[1];
            pushCandidate(u, a || ld.agent || "", desc);
        }
    }
    return out;
}

const LADDER = [
    { label: "240",  bw: 400000,   avg: 350000,   res: "426x240" },
    { label: "360",  bw: 800000,   avg: 700000,   res: "640x360" },
    { label: "480",  bw: 1200000,  avg: 1000000,  res: "854x480" },
    { label: "720",  bw: 2500000,  avg: 2200000,  res: "1280x720" },
    { label: "1080", bw: 5000000,  avg: 4500000,  res: "1920x1080" },
    { label: "4K",   bw: 12000000, avg: 11000000, res: "3840x2160" }
];

// ==========================================
// 🎬 MASTER
// ==========================================
// تفكيك ماستر متداخل: نأخذ EXT-X-MEDIA + EXT-X-STREAM-INF بعد إعادة كتابتها عبر البروكسي
// ==========================================
function flattenMasterInto(m3u8, finalUrl, headers, srv, suffix = "") {
    const txt = rewritePlaylist(m3u8, finalUrl, cleanHeaders(headers), srv);
    const lines = txt.split(/\r?\n/);
    const media = [];
    const blocks = [];
    for (let i = 0; i < lines.length; i++) {
        const l = lines[i].trim();
        if (!l) continue;
        if (/^#EXT-X-MEDIA:/i.test(l)) { media.push(l); continue; }
        if (/^#EXT-X-STREAM-INF/i.test(l)) {
            let j = i + 1;
            while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith("#"))) j++;
            const uri = (lines[j] || "").trim();
            if (uri) blocks.push(l + "\n" + uri);
            i = j;
        }
    }
    const ns = (s) => suffix ? s.replace(/(GROUP-ID|AUDIO)="([^"]*)"/g, (m, a, val) => `${a}="${val}${suffix}"`) : s;
    return { media: media.map(ns), blocks: blocks.map(ns) };
}

app.get("/play/:id.m3u8", async (req, res) => {
    try {
        const id_live = req.params.id;
        const cacheKey = `master_${id_live}`;
        let state = masterCache.get(cacheKey);

        if (!state) {
            const ld = await getLiveData(id_live);
            if (!ld) return res.status(404).type("text/plain").send("#EXTM3U\n# Channel not found");

            const candidates = buildCandidates(ld);
            if (!candidates.length) return res.status(404).type("text/plain").send("#EXTM3U\n# No URLs");

            console.log(`[play] ${id_live}: resolving ${candidates.length} sources...`);

            const results = await Promise.all(candidates.map(async (c) => {
                const t0 = Date.now();
                const r = await Promise.race([
                    resolveOne(id_live, c, 8000),
                    new Promise(res => setTimeout(() => res({ success: false, error: "timeout" }), 8500))
                ]);
                console.log(`[play] #${c.idx}: ${r.success ? "✅" : "❌"} ${r.success ? `(${Date.now() - t0}ms)` : r.error}`);
                return { idx: c.idx, resolved: r, latency: Date.now() - t0 };
            }));

            const success = results.filter(v => v.resolved.success);
            // توزيع ladder حسب latency (الأسرع = أدنى جودة)
            success.sort((a, b) => a.latency - b.latency);
            const variants = success.map((v, i) => {
                const pos = success.length === 1 ? 3 : Math.floor((i / (success.length - 1)) * (LADDER.length - 1));
                const q = LADDER[Math.min(pos, LADDER.length - 1)];
                return { idx: v.idx, resolved: v.resolved, quality: q, latency: v.latency };
            });
            variants.sort((a, b) => a.quality.bw - b.quality.bw);

            state = { variants };
            masterCache.set(cacheKey, state, 60);
            console.log(`[play] ${id_live}: ${success.length}/${candidates.length} works`);
        }

        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        let master = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-START:TIME-OFFSET=-2.0\n";

        if (!state.variants.length) {
            master += `#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,NAME="جرب المصدر 1"\n${srv}/play/${id_live}/v/1.m3u8\n`;
        } else {
            const mediaLines = [];
            const streamBlocks = [];
            state.variants.forEach(v => {
                const r = v.resolved || {};
                // إذا كان المصدر نفسه ماستر متعدد الجودات → نفكّه وندخله مباشرةً (Exo لا يقبل ماستر داخل variant)
                if (r.m3u8 && /#EXT-X-STREAM-INF/i.test(r.m3u8)) {
                    const f = flattenMasterInto(r.m3u8, r.finalUrl, r.headers || DEFAULT_HEADERS, srv, `-s${v.idx}`);
                    for (const l of f.media) if (!mediaLines.includes(l)) mediaLines.push(l);
                    for (const b of f.blocks) streamBlocks.push(b);
                } else {
                    streamBlocks.push(`#EXT-X-STREAM-INF:BANDWIDTH=${v.quality.bw},AVERAGE-BANDWIDTH=${v.quality.avg},RESOLUTION=${v.quality.res},NAME="سيرفر ${v.idx} - ${v.quality.label}"\n${srv}/play/${id_live}/v/${v.idx}.m3u8`);
                }
            });
            if (mediaLines.length) master += mediaLines.join("\n") + "\n";
            master += streamBlocks.join("\n") + "\n";
        }

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "public, max-age=60");
        return res.send(master);
    } catch (e) {
        return res.status(500).type("text/plain").send(`#EXTM3U\n# Error: ${e.message}`);
    }
});

// ==========================================
// 🎬 VARIANT — نفس السكربت العامل + إعادة حل
// ==========================================
app.get("/play/:id/v/:idx.m3u8", async (req, res) => {
    try {
        const id_live = req.params.id;
        const idx = parseInt(req.params.idx);

        const ld = await getLiveData(id_live);
        if (!ld) return res.status(404).type("text/plain").send("#EXTM3U\n# Not found");

        const c = buildCandidates(ld).find(x => x.idx === idx);
        if (!c) return res.status(404).type("text/plain").send("#EXTM3U\n# Variant not found");

        const r = await resolveOne(id_live, c, 15000);
        if (!r.success) {
            return res.status(502).type("text/plain").send(
                `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n# المصدر ${idx}: ${r.error}`
            );
        }

        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        // يُمرَّر المصدر كاملاً بكل هيدراته (الهيدرات التي نجحت فعلاً مع المصدر)، والمحتوى يُعامل كـ HLS مهما كان الامتداد
        const headers = cleanHeaders(r.headers || { ...DEFAULT_HEADERS });
        const processed = rewritePlaylist(r.m3u8, r.finalUrl, headers, srv);

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        return res.send(processed);
    } catch (e) {
        return res.status(500).type("text/plain").send(`#EXTM3U\n# Error: ${e.message}`);
    }
});

// ==========================================
// 🔑 Proxy key
// ==========================================
app.get("/proxy/key", async (req, res) => {
    try {
        const url = req.query.url;
        if (!url) return res.status(400).send("url required");
        const r = await upstreamFetch(url, proxyHeadersFromQuery(req), 20000);
        if (!isOk(r.status)) return res.status(502).send("key fail");
        res.set("Content-Type", r.contentType || "application/octet-stream");
        res.set("Access-Control-Allow-Origin", "*");
        return res.send(r.data);
    } catch (e) { res.status(500).send(e.message); }
});

// ==========================================
// 📦 Proxy segment — يمرر الخام مع كل الهيدرات
// ==========================================
app.get("/proxy/segment", async (req, res) => {
    try {
        const url = req.query.url;
        if (!url) return res.status(400).send("url required");
        const headers = proxyHeadersFromQuery(req);
        if (req.headers.range && !hasHeader(headers, "range")) headers["Range"] = req.headers.range;
        const r = await upstreamFetch(url, headers, 25000);
        if (!isOk(r.status)) return res.status(502).send("seg fail");

        // القطع المموّهة (مثل .js) قد تأتي بـ content-type غير فيديو — نفحص البايتات
        const sniffed = sniffSegmentContentType(r.data);
        const upCt = String(r.contentType || "");
        const isVideoCt = /video\/|mp2t|mp4|mpegurl/i.test(upCt);
        const ct = sniffed || (isVideoCt ? upCt : "video/mp2t");
        res.set("Content-Type", ct);
        res.set("Access-Control-Allow-Origin", "*");
        res.set("Cache-Control", "no-cache");
        if (r.headers && r.headers["content-range"]) res.set("Content-Range", r.headers["content-range"]);
        if (r.headers && r.headers["accept-ranges"]) res.set("Accept-Ranges", r.headers["accept-ranges"]);
        return res.send(r.data);
    } catch (e) { res.status(500).send(e.message); }
});

// ==========================================
// 📜 Proxy playlist — قوائم متداخلة (master/variant/renditions) تُعاد كتابتها
// ==========================================
app.get("/proxy/playlist", async (req, res) => {
    try {
        const url = req.query.url;
        if (!url) return res.status(400).send("#EXTM3U\n# url required");
        const headers = proxyHeadersFromQuery(req);
        const r = await upstreamFetch(url, headers, 20000);
        if (!isOk(r.status)) return res.status(502).type("text/plain").send("#EXTM3U\n# playlist fail");

        const body = Buffer.from(r.data).toString("utf-8");
        const pl = normalizePlaylist(body);
        const finalUrl = r.finalUrl || url;
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        if (pl) {
            const h2 = cleanHeaders(r.usedHeaders || headers);
            const out = rewritePlaylist(pl, finalUrl, h2, srv);
            res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
            res.setHeader("Access-Control-Allow-Origin", "*");
            res.setHeader("Cache-Control", "no-cache");
            return res.send(out);
        }

        // ليس قائمة HLS → مرّره خاماً (قطع/مفاتيح مموّهة)
        res.set("Content-Type", r.contentType || "application/octet-stream");
        res.set("Access-Control-Allow-Origin", "*");
        return res.send(r.data);
    } catch (e) { res.status(500).send(e.message); }
});

// ==========================================
// باقي المسارات
// ==========================================
app.get("/channels", async (req, res) => {
    try {
        // بلا topic أو مع topic=all: اجلب قنوات كل التصنيفات الموجودة في /get-all-topics.
        // إذا أُرسل topic محدد، اجلب ذلك التصنيف فقط كما كان سابقاً.
        const requestedTopic = (req.query.topic || "all").trim();
        const availableTopics = await getAllTopics();
        const topics = requestedTopic.toLowerCase() === "all"
            ? availableTopics
            : availableTopics.filter(t => t.id_topic === requestedTopic);

        if (!topics.length) {
            return res.status(400).json({ error: true, message: "Unknown topic" });
        }

        const cacheKey = requestedTopic.toLowerCase() === "all"
            ? "channels_all_topics"
            : `channels_${requestedTopic}`;

        const data = await fetchWithCache(cacheKey, async () => {
            const results = await Promise.all(topics.map(async ({ id_topic: topic }) => {
                const p = {
                    "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                    "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                    "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                    "isPremium": false, "isCoupon_active": false, "hideAds": false,
                    "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": topic
                };
                const e = encryptAES(JSON.stringify(p));
                const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", e, {
                    headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com" }, timeout: 30000
                });
                const j = JSON.parse(decryptAES(r.data));
                const arr = Array.isArray(j) ? j : (j.channels || j.live || []);
                return arr.map(ch => ({
                    type: ch.type || "tv", id_live: ch.id_live || "", name: ch.name || "",
                    url: ch.url || "", agent: ch.agent || "", backup: ch.backup || "",
                    img_url: ch.img_url || "", id_topic: ch.id_topic || topic
                }));
            }));

            // احذف التكرارات إذا ظهر نفس id_live ضمن أكثر من تصنيف.
            const unique = new Map();
            for (const channel of results.flat()) {
                const key = channel.id_live || `${channel.id_topic}:${channel.name}`;
                if (!unique.has(key)) unique.set(key, channel);
            }
            return [...unique.values()];
        });

        res.json(data);
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

app.get("/stream", async (req, res) => {
    try {
        const id_live = req.query.id_live;
        if (!id_live) return res.status(400).json({ error: true, message: "id_live required" });

        const candidates = await fetchWithCache(`streams_${id_live}`, async () => {
            const p = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                "isPremium": false, "isCoupon_active": false, "hideAds": false,
                "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                "type": "tv", "id_live": id_live, "id": id_live, "live_id": id_live, "channel_id": id_live
            };
            const e = encryptAES(JSON.stringify(p));
            const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveAllStreamsById", e, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com" },
                timeout: 15000, responseType: "arraybuffer"
            });
            const liveData = JSON.parse(decryptAES(Buffer.from(r.data).toString("utf-8"))).live || {};
            return buildCandidates(liveData).map(c => ({
                idx: c.idx, url: c.url, agent: c.agent, headers: c.headers, description: c.description
            }));
        });

        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        const data = candidates.map((c, i) => {
            // كل مصدر يُمرَّر عبر سيرفرنا: يمرّر كل هيدراته ويُعامل كمحتوى HLS مهما كان الامتداد
            const playUrl = `${srv}/play/${encodeURIComponent(id_live)}/v/${c.idx}.m3u8`;
            const inner = JSON.stringify({ url: playUrl, agent: DEFAULT_AGENT, acceptSSL: "1", headers: { "User-Agent": DEFAULT_AGENT } });
            return { "result": 0, "message": { "en": "ok", "ar": "تم" }, "data": { "url": inner, "agent": "advanced", "name": `سيرفر ${i + 1}` }, "name": `سيرفر ${i + 1}` };
        });
        res.json(data);
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

app.get('/', (req, res) => res.json([]));

app.get("/get-all-topics", async (req, res) => {
    try { res.json(await getAllTopics()); }
    catch (e) { res.status(502).json({ error: true, message: e.message }); }
});

function randPick(a, n) {
    const s = [...a];
    let i = s.length, m = i - n, t, j;
    while (i-- > m && i >= 0) { j = Math.floor((i + 1) * Math.random()); t = s[j]; s[j] = s[i]; s[i] = t; }
    return s.slice(m);
}
function chunk(a, sz) { const r = []; for (let i = 0; i < a.length; i += sz) r.push(a.slice(i, i + sz)); return r; }

app.get("/search", async (req, res) => {
    try {
        const q = (req.query.q || "").trim();
        const all = await fetchWithCache("srch", async () => {
            let out = [];
            const topics = await getAllTopics();
            for (const b of chunk(topics, 5)) {
                const rs = await Promise.all(b.map(t => fetchWithCache(`channels_${t.id_topic}`, async () => {
                    const p = {
                        "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                        "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                        "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                        "isPremium": false, "isCoupon_active": false, "hideAds": false,
                        "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": t.id_topic
                    };
                    const e = encryptAES(JSON.stringify(p));
                    const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", e, {
                        headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com" }, timeout: 15000
                    });
                    const j = JSON.parse(decryptAES(r.data));
                    const arr = Array.isArray(j) ? j : (j.channels || j.live || []);
                    return arr.map(ch => ({ id_live: ch.id_live || "", name: ch.name || "", img_url: ch.img_url || "", id_topic: t.id_topic }));
                }).catch(() => [])));
                out.push(...rs.flat());
            }
            return out;
        });
        if (!q) return res.json(randPick(all, Math.min(100, all.length)));
        res.json(all.filter(c => c.name?.toLowerCase().includes(q.toLowerCase())));
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

app.get("/mach", async (req, res) => {
    try {
        const data = await fetchWithCache("mach", async () => {
            const p = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul", "device_type": "phone",
                "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv"
            };
            const e = encryptAES(JSON.stringify(p));
            const r = await axios.post("http://sport.1spbgmu.com/sport/getMatches", e, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "sport.1spbgmu.com" }, timeout: 30000, responseType: "arraybuffer"
            });
            const j = JSON.parse(decryptAES(Buffer.from(r.data).toString("utf-8")));
            const arr = Array.isArray(j) ? j : (j.matches || j.data || []);
            return arr.map(m => ({
                title: m.title || "", league: m.topic || "", team1: m.firstTeam || "", team2: m.secondtTeam || "",
                team1_logo: m.firstTeamImage || "", team2_logo: m.secondtTeamImage || "", time: m.date || "",
                status: (m.date || "").includes("انتهت") ? "انتهت" : "لم تبدأ", score: m.firstTeamScore || "", id_live: m.channel || ""
            }));
        });
        res.json(data);
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

app.get("/playlist.m3u", async (req, res) => {
    try {
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;
        const topics = await getAllTopics();
        let lines = ["#EXTM3U"];
        for (const tObj of topics) {
            const tid = tObj.id_topic;
            const grp = tObj.name_topic || tid;
            const chs = await fetchWithCache(`channels_${tid}`, async () => {
                const p = {
                    "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                    "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                    "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                    "isPremium": false, "isCoupon_active": false, "hideAds": false,
                    "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": tid
                };
                const e = encryptAES(JSON.stringify(p));
                const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", e, {
                    headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com" }, timeout: 15000
                });
                const j = JSON.parse(decryptAES(r.data));
                return Array.isArray(j) ? j : (j.channels || j.live || []);
            }).catch(() => []);
            for (const ch of chs) {
                if (!ch.id_live) continue;
                lines.push(`#EXTINF:-1 tvg-id="${ch.id_live}" tvg-logo="${ch.img_url || ""}" group-title="${grp}",${ch.name}`);
                lines.push(`${srv}/play/${ch.id_live}.m3u8`);
            }
        }
        res.setHeader("Content-Type", "audio/x-mpegurl; charset=utf-8");
        return res.send(lines.join("\n"));
    } catch (e) { return res.status(500).send("#EXTM3U\n# Error"); }
});

if (require.main === module) {
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => console.log(`[server] listening on ${PORT}`));
}

module.exports = app;
