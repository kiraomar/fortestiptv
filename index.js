const express = require("express");
const axios = require("axios");
const CryptoJS = require("crypto-js");
const NodeCache = require("node-cache");
const https = require("https");

let puppeteer = null;
try { puppeteer = require("puppeteer"); console.log("[Puppeteer] ✅"); }
catch (e) { console.log("[Puppeteer] ⚠️ not installed"); }

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const SSL_AGENT = new https.Agent({ rejectUnauthorized: false, keepAlive: true });
const masterCache = new NodeCache({ stdTTL: 60, checkperiod: 20 });
const variantCache = new NodeCache({ stdTTL: 5, checkperiod: 2 });
const keyCache = new NodeCache({ stdTTL: 300, checkperiod: 30 });
const generalCache = new NodeCache({ stdTTL: 120, checkperiod: 30 });
const activeRequests = new Map();

async function cached(key, fn, cache, ttl) {
    if (cache.has(key)) {
        const c = cache.get(key);
        if (c != null) return c;
        cache.del(key);
    }
    if (activeRequests.has(key)) return await activeRequests.get(key);
    const p = (async () => {
        try {
            const d = await fn();
            if (d != null) ttl ? cache.set(key, d, ttl) : cache.set(key, d);
            return d;
        } finally { activeRequests.delete(key); }
    })();
    activeRequests.set(key, p);
    return await p;
}

// ==========================================
// AES
// ==========================================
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

const DEFAULT_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const DEFAULT_HEADERS = { "User-Agent": DEFAULT_AGENT };

function parseDataUrl(d, fb) {
    try {
        const o = JSON.parse(d);
        const h = o.headers || {};
        if (!h["User-Agent"]) h["User-Agent"] = o.agent || fb || DEFAULT_AGENT;
        return { url: o.url || "", agent: o.agent || fb || DEFAULT_AGENT, headers: h, drm: o.drm || null, mediatype: o.mediatype || null, iframe: o.iframe || null, description: o.description || "" };
    } catch (e) {
        return { url: d, agent: fb || DEFAULT_AGENT, headers: { ...DEFAULT_HEADERS }, drm: null, mediatype: null, iframe: null, description: "" };
    }
}

// ==========================================
// API
// ==========================================
async function sendRequest(id, url, agent, raw = "", ep = "getLiveByRedirect") {
    const postData = {
        "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
        "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
        "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
        "isPremium": false, "isCoupon_active": false, "hideAds": false,
        "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
        "id": id, "url": url, "agent": agent, "raw_data": raw
    };
    const enc = encryptAES(JSON.stringify(postData));
    const r = await axios.post(`http://redirect.1spbgmu.com/redirect/${ep}`, enc, {
        headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "redirect.1spbgmu.com" },
        timeout: 12000, responseType: "arraybuffer"
    });
    const s = Buffer.from(r.data).toString("utf-8");
    return { encrypted_response: s, decrypted_response: JSON.parse(decryptAES(s)) };
}

async function resolveRedirect(id, wrapped) {
    let cur = wrapped, agent = "redirect", baseH = {}, iframe = null;
    if (wrapped.startsWith("{")) {
        try {
            const o = JSON.parse(wrapped);
            cur = o.url || wrapped;
            agent = o.agent || "redirect";
            baseH = o.headers || {};
            iframe = o.iframe || null;
            if (agent !== "redirect" && agent !== "double_redirect") {
                return { url: cur, agent, headers: { ...DEFAULT_HEADERS, ...baseH }, drm: o.drm || null, mediatype: o.mediatype || null, iframe, description: o.description || "" };
            }
        } catch (e) {}
    }
    let raw = "", max = 6, last = null;
    while (max-- > 0) {
        const ep = agent === "double_redirect" ? "getLiveByDoubleRedirect" : "getLiveByRedirect";
        let r;
        try { r = await sendRequest(id, cur, agent, raw, ep); } catch (e) { return null; }
        if (!r?.decrypted_response?.data?.url) return null;
        const d = r.decrypted_response.data;
        const newAgent = d.agent || "stop";
        const parsed = parseDataUrl(d.url, null);
        last = parsed;
        if (newAgent === "advanced" || newAgent === "stop") {
            if (parsed.url?.includes(".LS.V2") && r.encrypted_response && !raw) {
                raw = r.encrypted_response.trim();
                cur = d.url; agent = "double_redirect"; continue;
            }
            if (parsed.url?.startsWith("http")) {
                parsed.headers = { ...DEFAULT_HEADERS, ...baseH, ...(parsed.headers || {}) };
                if (iframe && !parsed.iframe) parsed.iframe = iframe;
                return parsed;
            }
            break;
        }
        if (newAgent === "redirect" || newAgent === "double_redirect") {
            cur = d.url; agent = newAgent; raw = ""; continue;
        }
        break;
    }
    if (last?.url?.startsWith("http")) {
        last.headers = { ...DEFAULT_HEADERS, ...baseH, ...(last.headers || {}) };
        return last;
    }
    return null;
}

// ==========================================
// Puppeteer
// ==========================================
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

async function puppeteerCapture(url, headers = {}, waitMs = 4000) {
    const b = await getBrowser();
    if (!b) return null;
    let page = null;
    try {
        page = await b.newPage();
        await page.setUserAgent(headers["User-Agent"] || DEFAULT_AGENT);
        await page.setExtraHTTPHeaders(headers);
        await page.evaluateOnNewDocument(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
        const m3u8s = new Set();
        page.on("response", r => {
            try {
                const u = r.url(), ct = (r.headers()['content-type'] || '').toLowerCase();
                if (u.includes(".m3u8") || ct.includes("mpegurl")) m3u8s.add(u);
            } catch (e) {}
        });
        await page.goto(url, { waitUntil: "networkidle2", timeout: 18000 }).catch(() => {});
        await new Promise(r => setTimeout(r, waitMs));
        const html = await page.content().catch(() => "");
        return { html, m3u8s: [...m3u8s] };
    } catch (e) { return null; }
    finally { if (page) await page.close().catch(() => {}); }
}

async function stealthFetch(url, headers = {}, timeout = 10000) {
    try {
        const r = await axios.get(url, {
            headers: { "Accept": "*/*", "Accept-Language": "en-US,en;q=0.9", ...headers },
            timeout, httpsAgent: SSL_AGENT, maxRedirects: 10,
            validateStatus: () => true, responseType: 'arraybuffer', decompress: true
        });
        if (r.status === 200) return { status: 200, data: r.data, contentType: (r.headers['content-type'] || '').toLowerCase() };
        return { status: r.status, error: `HTTP ${r.status}` };
    } catch (e) { return { status: 0, error: e.message }; }
}

function extractM3u8FromHtml(html, baseUrl) {
    const s = new Set();
    for (const m of html.matchAll(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/gi)) s.add(m[1]);
    for (const m of html.matchAll(/(?:url|source|file|src|stream|playlist|hls|video|m3u8|link)\s*[:=]\s*["']([^"']+)["']/gi)) {
        if (m[1].startsWith('http') || m[1].startsWith('/')) {
            try { s.add(new URL(m[1], baseUrl).href); } catch (e) {}
        }
    }
    for (const m of html.matchAll(/["'](\/[^"'\s<>]+\.m3u8[^"'\s<>]*)["']/gi)) {
        try { s.add(new URL(m[1], baseUrl).href); } catch (e) {}
    }
    return [...s];
}

async function getLiveData(id) {
    return await cached(`ld_${id}`, async () => {
        const postData = {
            "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
            "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
            "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
            "isPremium": false, "isCoupon_active": false, "hideAds": false,
            "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
            "type": "tv", "id_live": id, "id": id, "live_id": id, "channel_id": id
        };
        const enc = encryptAES(JSON.stringify(postData));
        const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveAllStreamsById", enc, {
            headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)" },
            httpsAgent: SSL_AGENT, responseType: "arraybuffer", timeout: 12000
        });
        return JSON.parse(decryptAES(Buffer.from(r.data).toString("utf-8"))).live || null;
    }, generalCache, 120);
}

function buildCandidates(ld) {
    const out = [];
    if (ld.url && ld.url !== "empty") out.push({ url: ld.url, agent: ld.agent || "", idx: 1, description: ld.description || "" });
    if (ld.backup) {
        for (const p of ld.backup.split("-;-")) {
            const t = p.trim();
            if (!t) continue;
            const sp = t.split("--");
            const u = sp[0]?.trim() || "", a = sp[1]?.trim() || "";
            if (u && u !== "empty") {
                let desc = "";
                const dl = u.match(/description_([^_]+)_/i);
                if (dl) desc = dl[1];
                out.push({ url: u, agent: a, idx: out.length + 1, description: desc });
            }
        }
    }
    return out;
}

async function resolveOne(id, c, timeout = 6000) {
    try {
        let info;
        if (c.agent === "redirect" || c.agent === "double_redirect") info = await resolveRedirect(id, c.url);
        else info = parseDataUrl(c.url.startsWith("{") ? c.url : JSON.stringify({ url: c.url, agent: c.agent }), c.agent);
        if (!info?.url) return { success: false, error: "redirect failed" };

        if (!info.description && c.description) info.description = c.description;

        const f = await stealthFetch(info.url, info.headers || DEFAULT_HEADERS, timeout);
        if (f.status !== 200) {
            if (puppeteer && !info.url.includes(".m3u8")) {
                const cap = await puppeteerCapture(info.url, info.headers || DEFAULT_HEADERS, 4000);
                if (cap?.m3u8s?.length) {
                    for (const mu of cap.m3u8s) {
                        const rr = await stealthFetch(mu, { ...info.headers, "Referer": info.url }, 8000);
                        if (rr.status === 200) {
                            const tb = Buffer.from(rr.data).toString('utf-8');
                            if (tb.trim().startsWith('#EXTM3U')) return { success: true, m3u8: tb, finalUrl: mu, headers: { ...info.headers, "Referer": info.url }, description: info.description };
                        }
                    }
                }
            }
            return { success: false, error: `fetch ${f.error || f.status}` };
        }

        const body = Buffer.from(f.data).toString('utf-8');
        const isM = body.trim().startsWith('#EXTM3U') || f.contentType.includes('mpegurl') || f.contentType.includes('m3u8');

        if (isM && body.includes('#EXT-X-STREAM-INF')) {
            const lines = body.split('\n');
            for (let i = 0; i < lines.length; i++) {
                if (lines[i].trim().startsWith('#EXT-X-STREAM-INF')) {
                    const next = lines[i + 1]?.trim();
                    if (next && !next.startsWith('#')) {
                        const sub = next.startsWith('http') ? next : new URL(next, info.url).href;
                        const sr = await stealthFetch(sub, { ...info.headers, "Referer": info.url }, 8000);
                        if (sr.status === 200) {
                            const sb = Buffer.from(sr.data).toString('utf-8');
                            if (sb.trim().startsWith('#EXTM3U')) return { success: true, m3u8: sb, finalUrl: sub, headers: { ...info.headers, "Referer": info.url }, description: info.description };
                        }
                    }
                    break;
                }
            }
        }
        if (isM) return { success: true, m3u8: body, finalUrl: info.url, headers: info.headers, description: info.description };

        for (const su of extractM3u8FromHtml(body, info.url)) {
            const rr = await stealthFetch(su, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 8000);
            if (rr.status === 200) {
                const tb = Buffer.from(rr.data).toString('utf-8');
                if (tb.trim().startsWith('#EXTM3U')) return { success: true, m3u8: tb, finalUrl: su, headers: { ...info.headers, "Referer": info.url }, description: info.description };
            }
        }
        if (puppeteer) {
            const cap = await puppeteerCapture(info.url, info.headers || DEFAULT_HEADERS, 5000);
            if (cap?.m3u8s?.length) {
                for (const mu of cap.m3u8s) {
                    const rr = await stealthFetch(mu, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 8000);
                    if (rr.status === 200) {
                        const tb = Buffer.from(rr.data).toString('utf-8');
                        if (tb.trim().startsWith('#EXTM3U')) return { success: true, m3u8: tb, finalUrl: mu, headers: { ...info.headers, "Referer": info.url }, description: info.description };
                    }
                }
            }
        }
        return { success: false, error: "no m3u8" };
    } catch (e) { return { success: false, error: e.message }; }
}

// ==========================================
// measureBitrate
// ==========================================
async function getSegmentSize(url, headers) {
    try {
        const h = await axios.head(url, {
            headers: { ...headers, "Accept": "*/*" },
            httpsAgent: SSL_AGENT, timeout: 2000, validateStatus: () => true
        });
        const cl = parseInt(h.headers['content-length'] || '0');
        if (cl > 0) return cl;
    } catch (e) {}
    try {
        const r = await axios.get(url, {
            headers: { ...headers, "Accept": "*/*", "Range": "bytes=0-32767" },
            httpsAgent: SSL_AGENT, timeout: 2500, responseType: 'arraybuffer', validateStatus: () => true
        });
        const cr = r.headers['content-range'];
        if (cr) {
            const total = parseInt(cr.split('/')[1] || '0');
            if (total > 0) return total;
        }
    } catch (e) {}
    return null;
}

async function measureBitrate(m3u8, finalUrl, headers) {
    try {
        const lines = m3u8.split('\n');
        const segments = [];
        let currentDur = null;
        for (const line of lines) {
            const t = line.trim();
            if (t.startsWith('#EXTINF:')) currentDur = parseFloat(t.replace('#EXTINF:', '').split(',')[0]);
            else if (t && !t.startsWith('#') && currentDur) {
                segments.push({ url: t, dur: currentDur });
                currentDur = null;
                if (segments.length >= 3) break;
            }
        }
        if (!segments.length) return null;

        const baseUrl = finalUrl.substring(0, finalUrl.lastIndexOf("/") + 1);
        let totalBits = 0, totalDur = 0;

        for (const seg of segments) {
            const fullUrl = seg.url.startsWith('http') ? seg.url : baseUrl + seg.url;
            const size = await getSegmentSize(fullUrl, headers);
            if (size && seg.dur > 0) {
                totalBits += size * 8;
                totalDur += seg.dur;
            }
        }
        if (totalDur === 0) return null;
        return Math.round(totalBits / totalDur);
    } catch (e) { return null; }
}

// ==========================================
// Ladder
// ==========================================
const LADDER = [
    { label: "240",  bw: 400000,   avg: 350000,   res: "426x240" },
    { label: "360",  bw: 800000,   avg: 700000,   res: "640x360" },
    { label: "480",  bw: 1200000,  avg: 1000000,  res: "854x480" },
    { label: "720",  bw: 2500000,  avg: 2200000,  res: "1280x720" },
    { label: "1080", bw: 5000000,  avg: 4500000,  res: "1920x1080" },
    { label: "4K",   bw: 12000000, avg: 11000000, res: "3840x2160" }
];

function assignQualities(successList) {
    const sorted = [...successList].sort((a, b) => a.latency - b.latency);
    return sorted.map((s, i) => {
        const pos = sorted.length === 1 ? 3 : Math.floor((i / (sorted.length - 1)) * (LADDER.length - 1));
        const q = LADDER[Math.min(pos, LADDER.length - 1)];
        return { ...s, quality: q };
    });
}

// ==========================================
// 🔓 فك تشفير k9x — 10 طرق
// ==========================================
function validateTS(buf) {
    if (!buf || buf.length < 400) return { offset: -1, valid: false, hits: 0 };
    for (let i = 0; i < Math.min(buf.length, 2000); i++) {
        if (buf[i] === 0x47) {
            if (i + 376 < buf.length && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
                return { offset: i, valid: true, hits: 3 };
            }
        }
    }
    let hits = 0;
    for (let i = 0; i < Math.min(buf.length, 400); i++) if (buf[i] === 0x47) hits++;
    return { offset: hits > 2 ? 0 : -1, valid: false, hits };
}

function tryDecodings(raw, filename) {
    const results = [];
    let id1 = 0, id2 = 0, seed = 0;
    const m = filename.match(/k9x_(\d+)-(\d+)/);
    if (m) {
        id1 = parseInt(m[1]);
        id2 = parseInt(m[2]);
        seed = (id2 - id1) >>> 0;
    }
    const data = Buffer.from(raw);

    // 1) TS أصلاً
    const direct = validateTS(data);
    if (direct.valid) results.push({ name: "direct-ts", data: data.slice(direct.offset), score: 100, isTS: true });

    // 2) skip header
    if (!direct.valid && direct.offset > 0) {
        results.push({ name: `skip-${direct.offset}`, data: data.slice(direct.offset), score: 50, isTS: validateTS(data.slice(direct.offset)).valid });
    }

    // 3) XOR مفتاح واحد
    for (const key of [0x0F, 0x1F, 0x3F, 0x7F, 0xAA, 0x55, 0xCC, 0x33, 0x5A, 0xA5, 0xFF, 0xE0, 0x0A, 0x80, 0x40]) {
        const t = Buffer.from(data);
        for (let i = 0; i < t.length; i++) t[i] ^= key;
        const v = validateTS(t);
        if (v.valid) results.push({ name: `xor-${key.toString(16)}`, data: t.slice(v.offset), score: 90, isTS: true });
    }

    // 4) XOR بـ seed (LE 4 bytes)
    if (seed > 0) {
        const seedBuf = Buffer.alloc(4);
        seedBuf.writeUInt32LE(seed, 0);
        const t = Buffer.from(data);
        for (let i = 0; i < t.length; i++) t[i] ^= seedBuf[i % 4];
        const v = validateTS(t);
        if (v.valid) results.push({ name: "xor-seed-le4", data: t.slice(v.offset), score: 95, isTS: true });

        // BE
        const seedBufBE = Buffer.alloc(4);
        seedBufBE.writeUInt32BE(seed, 0);
        const t2 = Buffer.from(data);
        for (let i = 0; i < t2.length; i++) t2[i] ^= seedBufBE[i % 4];
        const v2 = validateTS(t2);
        if (v2.valid) results.push({ name: "xor-seed-be4", data: t2.slice(v2.offset), score: 95, isTS: true });
    }

    // 5) XOR bytes of seed
    if (seed > 0) {
        const k1 = seed & 0xFF, k2 = (seed >> 8) & 0xFF, k3 = (seed >> 16) & 0xFF, k4 = (seed >> 24) & 0xFF;
        const keys = [k1, k2, k3, k4];
        const t = Buffer.from(data);
        for (let i = 0; i < t.length; i++) t[i] ^= keys[i % 4];
        const v = validateTS(t);
        if (v.valid) results.push({ name: "xor-seed-bytes", data: t.slice(v.offset), score: 94, isTS: true });
    }

    // 6) reverse كل 188 chunk
    {
        const t = Buffer.from(data);
        for (let start = 0; start + 188 <= t.length; start += 188) {
            for (let i = 0; i < 94; i++) {
                const tmp = t[start + i];
                t[start + i] = t[start + 187 - i];
                t[start + 187 - i] = tmp;
            }
        }
        const v = validateTS(t);
        if (v.valid) results.push({ name: "reverse-188", data: t.slice(v.offset), score: 85, isTS: true });
    }

    // 7) add/subtract delta
    for (const delta of [1, -1, 2, -2, 0x80]) {
        const t = Buffer.from(data);
        for (let i = 0; i < t.length; i++) t[i] = (t[i] + delta) & 0xFF;
        const v = validateTS(t);
        if (v.valid) results.push({ name: `add-${delta}`, data: t.slice(v.offset), score: 80, isTS: true });
    }

    // 8) swap first N
    for (const size of [16, 32, 64, 128, 256, 512, 1024]) {
        if (data.length < size) continue;
        const t = Buffer.from(data);
        for (let i = 0; i < size / 2; i++) {
            const tmp = t[i];
            t[i] = t[size - 1 - i];
            t[size - 1 - i] = tmp;
        }
        const v = validateTS(t);
        if (v.valid) results.push({ name: `swap-${size}`, data: t.slice(v.offset), score: 75, isTS: true });
    }

    // 9) base64 ثم XOR
    try {
        const str = data.toString('utf-8').trim();
        if (/^[A-Za-z0-9+/=\s]{100,}$/.test(str)) {
            const dec = Buffer.from(str.replace(/\s/g, ''), 'base64');
            const v = validateTS(dec);
            if (v.valid) results.push({ name: "base64", data: dec.slice(v.offset), score: 70, isTS: true });
            for (const key of [0xAA, 0x55, 0xFF]) {
                const t2 = Buffer.from(dec);
                for (let i = 0; i < t2.length; i++) t2[i] ^= key;
                const v2 = validateTS(t2);
                if (v2.valid) results.push({ name: `b64-xor-${key}`, data: t2.slice(v2.offset), score: 88, isTS: true });
            }
        }
    } catch (e) {}

    // 10) reverse الكل
    {
        const t = Buffer.from(data).reverse();
        const v = validateTS(t);
        if (v.valid) results.push({ name: "full-reverse", data: t.slice(v.offset), score: 60, isTS: true });
    }

    return results.sort((a, b) => b.score - a.score);
}

// ==========================================
// 🎬 MASTER — URL قصير
// ==========================================
app.get("/play/:id.m3u8", async (req, res) => {
    try {
        const id = req.params.id;
        const cacheKey = `master_v12_${id}`;
        let state = masterCache.get(cacheKey);

        if (!state) {
            const ld = await getLiveData(id);
            if (!ld) return res.status(404).type("text/plain").send("#EXTM3U\n# Channel not found");

            const candidates = buildCandidates(ld);
            if (!candidates.length) return res.status(404).type("text/plain").send("#EXTM3U\n# No URLs");

            console.log(`[play] ${id}: resolving ${candidates.length} candidates...`);

            const results = await Promise.all(candidates.map(async (c) => {
                const t0 = Date.now();
                const r = await Promise.race([
                    resolveOne(id, c, 4500),
                    new Promise(res => setTimeout(() => res({ success: false, error: "timeout" }), 5000))
                ]);
                let bitrate = null;
                if (r.success) {
                    bitrate = await measureBitrate(r.m3u8, r.finalUrl, r.headers || DEFAULT_HEADERS);
                }
                const lat = Date.now() - t0;
                console.log(`[play] #${c.idx}: ${r.success ? "✅" : "❌"} ${r.success ? `(${bitrate ? Math.round(bitrate/1000)+"K" : "?"}, ${lat}ms)` : r.error}`);
                return { idx: c.idx, resolved: r, latency: lat, bitrate };
            }));

            const success = results.filter(v => v.resolved.success);
            const withQuality = assignQualities(success);
            withQuality.sort((a, b) => a.quality.bw - b.quality.bw);

            state = { variants: withQuality };
            masterCache.set(cacheKey, state, 60);

            console.log(`[play] ${id}: ${success.length}/${candidates.length} works`);
        }

        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        let master = "#EXTM3U\n";
        master += "#EXT-X-VERSION:3\n";
        master += "#EXT-X-INDEPENDENT-SEGMENTS\n";
        master += "#EXT-X-START:TIME-OFFSET=-2.0\n";

        if (!state.variants.length) {
            master += `#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,NAME="جرب المصدر 1"\n`;
            master += `${srv}/play/${id}/v/1.m3u8\n`;
        } else {
            state.variants.forEach(v => {
                master += `#EXT-X-STREAM-INF:BANDWIDTH=${v.quality.bw},AVERAGE-BANDWIDTH=${v.quality.avg},RESOLUTION=${v.quality.res},NAME="${v.quality.label}"\n`;
                master += `${srv}/play/${id}/v/${v.idx}.m3u8\n`;
            });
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
// 🎬 VARIANT
// ==========================================
app.get("/play/:id/v/:idx.m3u8", async (req, res) => {
    try {
        const id = req.params.id;
        const idx = parseInt(req.params.idx);

        const vKey = `v_${id}_${idx}`;
        let cached_v = variantCache.get(vKey);

        if (!cached_v) {
            const ld = await getLiveData(id);
            if (!ld) return res.status(404).type("text/plain").send("#EXTM3U\n# Channel not found");
            const c = buildCandidates(ld).find(x => x.idx === idx);
            if (!c) return res.status(404).type("text/plain").send("#EXTM3U\n# Variant not found");
            const r = await resolveOne(id, c, 8000);
            if (!r.success) {
                return res.status(502).type("text/plain").send(
                    `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n# المصدر ${idx}: ${r.error}`
                );
            }
            cached_v = r;
            variantCache.set(vKey, cached_v, 5);
            console.log(`[/v/${idx}] fresh resolved`);
        } else {
            const f = await stealthFetch(cached_v.finalUrl, cached_v.headers, 8000);
            if (f.status === 200) {
                const b = Buffer.from(f.data).toString('utf-8');
                if (b.trim().startsWith('#EXTM3U')) {
                    cached_v = { ...cached_v, m3u8: b };
                } else {
                    variantCache.del(vKey);
                    return res.redirect(`/play/${id}/v/${idx}.m3u8`);
                }
            } else {
                variantCache.del(vKey);
                return res.redirect(`/play/${id}/v/${idx}.m3u8`);
            }
        }

        const finalUrl = cached_v.finalUrl;
        const baseUrl = finalUrl.substring(0, finalUrl.lastIndexOf("/") + 1);
        const referer = cached_v.headers?.Referer || finalUrl;
        const ua = cached_v.headers?.["User-Agent"] || DEFAULT_AGENT;
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        let processed = cached_v.m3u8;

        processed = processed.replace(/#EXT-X-KEY:([^,\n]+)(?:,URI="([^"]+)")?/g, (m, _, ku) => {
            if (!ku) return m;
            const full = ku.startsWith("http") ? ku : baseUrl + ku;
            return m.replace(ku, `${srv}/proxy/key?url=${encodeURIComponent(full)}&referer=${encodeURIComponent(referer)}&ua=${encodeURIComponent(ua)}`);
        });

        processed = processed.split("\n").map(line => {
            const t = line.trim();
            if (t && !t.startsWith("#")) {
                const full = t.startsWith("http") ? t : baseUrl + t;
                return `${srv}/proxy/segment?url=${encodeURIComponent(full)}&referer=${encodeURIComponent(referer)}&ua=${encodeURIComponent(ua)}`;
            }
            return line;
        }).join("\n");

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        return res.send(processed);
    } catch (e) {
        return res.status(500).type("text/plain").send(`#EXTM3U\n# Error: ${e.message}`);
    }
});

// ==========================================
// 📦 proxy/segment — مع فك تشفير k9x
// ==========================================
app.get("/proxy/segment", async (req, res) => {
    try {
        const url = req.query.url, referer = req.query.referer || "", ua = req.query.ua || DEFAULT_AGENT;
        const origin = (() => { try { return new URL(referer || url).origin + "/"; } catch (e) { return ""; } })();

        const headersList = [
            { "Referer": referer, "User-Agent": ua, "Accept": "*/*" },
            { "Referer": origin, "User-Agent": ua, "Accept": "*/*" },
            { "User-Agent": ua, "Accept": "*/*" }
        ];

        let rawData = null;

        for (const h of headersList) {
            try {
                const r = await axios.get(url, {
                    headers: h, httpsAgent: SSL_AGENT,
                    responseType: "arraybuffer", timeout: 12000,
                    validateStatus: () => true, maxRedirects: 5, decompress: false
                });
                if (r.status === 200 || r.status === 206) {
                    rawData = r.data;
                    break;
                }
            } catch (e) {}
        }

        if (!rawData) return res.status(502).send("segment fail");

        const filename = url.split('/').pop() || '';
        const decodings = tryDecodings(rawData, filename);

        let finalData = rawData;
        if (decodings.length > 0) {
            finalData = decodings[0].data;
            console.log(`[/seg] ${filename.substring(0, 40)} → ${decodings[0].name} (${rawData.length}→${finalData.length}b) TS:${decodings[0].isTS}`);
        } else {
            console.log(`[/seg] ${filename.substring(0, 40)} NO-DECODE (${rawData.length}b)`);
        }

        res.set("Content-Type", "video/mp2t");
        res.set("Access-Control-Allow-Origin", "*");
        res.set("Cache-Control", "no-cache");
        return res.send(finalData);
    } catch (e) { return res.status(500).send(e.message); }
});

// ==========================================
// 📦 proxy/key
// ==========================================
app.get("/proxy/key", async (req, res) => {
    try {
        const r = await axios.get(req.query.url, {
            headers: { "Referer": req.query.referer || "", "User-Agent": req.query.ua || DEFAULT_AGENT, "Accept": "*/*" },
            httpsAgent: SSL_AGENT, responseType: "arraybuffer", timeout: 8000, validateStatus: () => true, maxRedirects: 5
        });
        if (r.status !== 200) return res.status(502).send("key fail");
        res.set("Content-Type", "application/octet-stream");
        res.set("Access-Control-Allow-Origin", "*");
        return res.send(r.data);
    } catch (e) { res.status(500).send(e.message); }
});

// ==========================================
// 🔍 DEBUG — تشخيص فك التشفير
// ==========================================
app.get("/debug/segment", async (req, res) => {
    try {
        const url = req.query.url, referer = req.query.referer || "";
        if (!url) return res.status(400).json({ error: "url required" });

        const r = await axios.get(url, {
            headers: { "Referer": referer, "User-Agent": DEFAULT_AGENT, "Accept": "*/*" },
            httpsAgent: SSL_AGENT, responseType: "arraybuffer", timeout: 12000,
            validateStatus: () => true, maxRedirects: 5
        });

        if (r.status !== 200 && r.status !== 206) {
            return res.json({ error: `HTTP ${r.status}` });
        }

        const raw = r.data;
        const filename = url.split('/').pop() || '';
        const decodings = tryDecodings(raw, filename);
        const direct = validateTS(raw);

        res.json({
            filename,
            size: raw.length,
            httpStatus: r.status,
            contentType: r.headers['content-type'],
            first32_hex: raw.slice(0, 32).toString('hex'),
            first32_ascii: raw.slice(0, 32).toString('ascii'),
            directTS: { valid: direct.valid, offset: direct.offset, hits: direct.hits },
            attempts: decodings.map(d => ({
                method: d.name,
                score: d.score,
                size: d.data.length,
                isTS: d.isTS,
                first16_hex: d.data.slice(0, 16).toString('hex')
            })),
            recommendation: decodings.length > 0 && decodings[0].isTS
                ? `✅ فك ناجح: ${decodings[0].name}`
                : direct.valid
                ? "✅ TS أصلي — لا تشفير"
                : "❌ لم يُفك — المفتاح ديناميكي (يحتاج Puppeteer)"
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ==========================================
// باقي المسارات
// ==========================================
app.get("/channels", async (req, res) => {
    try {
        const topic = req.query.topic || "arabic_sport";
        const data = await cached(`ch_${topic}`, async () => {
            const p = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                "isPremium": false, "isCoupon_active": false, "hideAds": false,
                "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": topic
            };
            const e = encryptAES(JSON.stringify(p));
            const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", e, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)" }, timeout: 25000
            });
            const j = JSON.parse(decryptAES(r.data));
            const arr = Array.isArray(j) ? j : (j.channels || j.live || []);
            return arr.map(ch => ({
                type: ch.type || "tv", id_live: ch.id_live || "", name: ch.name || "",
                url: ch.url || "", agent: ch.agent || "", backup: ch.backup || "",
                img_url: ch.img_url || "", id_topic: ch.id_topic || topic
            }));
        }, generalCache, 300);
        res.json(data);
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

app.get("/stream", async (req, res) => {
    try {
        const id = req.query.id_live;
        if (!id) return res.status(400).json({ error: true, message: "id required" });
        const ld = await getLiveData(id);
        if (!ld) return res.status(404).json({ error: true, message: "not found" });
        const cs = buildCandidates(ld);
        res.json(cs.map((s, i) => {
            const inner = s.url.startsWith("{") ? s.url : JSON.stringify({ url: s.url, agent: s.agent || DEFAULT_AGENT, acceptSSL: "1", headers: { "User-Agent": s.agent || DEFAULT_AGENT } });
            return { result: 0, message: { en: "ok", ar: "تم" }, data: { url: inner, agent: "advanced", name: `سيرفر ${i + 1}` }, name: `سيرفر ${i + 1}` };
        }));
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

app.get('/', (req, res) => res.json([]));

const allTopics = [
    { id_topic: "hot_now", name_topic: "الأكثر مشاهدة" },
    { id_topic: "arabic_sport", name_topic: "رياضة" },
    { id_topic: "ar_1", name_topic: "ترفيه" },
    { id_topic: "ar_2", name_topic: "أخبار" },
    { id_topic: "ar_3", name_topic: "أطفال" },
    { id_topic: "ar_5", name_topic: "وثائقي" },
    { id_topic: "ar_6", name_topic: "ديني" },
    { id_topic: "ar_7", name_topic: "أفلام" },
    { id_topic: "ar_8", name_topic: "موسيقى" },
    { id_topic: "mbc", name_topic: "MBC" },
    { id_topic: "rotana", name_topic: "روتانا" },
    { id_topic: "bein_sport", name_topic: "بي ان سبورت" },
    { id_topic: "osn", name_topic: "OSN" },
    { id_topic: "netflix", name_topic: "NETFLIX" }
];
app.get("/get-all-topics", (req, res) => res.json(allTopics));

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
        const all = await cached("srch", async () => {
            let out = [];
            for (const b of chunk(allTopics, 5)) {
                const rs = await Promise.all(b.map(t => cached(`ch_${t.id_topic}`, async () => {
                    const p = {
                        "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                        "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                        "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                        "isPremium": false, "isCoupon_active": false, "hideAds": false,
                        "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": t.id_topic
                    };
                    const e = encryptAES(JSON.stringify(p));
                    const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", e, {
                        headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)" }, timeout: 15000
                    });
                    const j = JSON.parse(decryptAES(r.data));
                    const arr = Array.isArray(j) ? j : (j.channels || j.live || []);
                    return arr.map(ch => ({ id_live: ch.id_live || "", name: ch.name || "", img_url: ch.img_url || "", id_topic: t.id_topic }));
                }, generalCache, 300).catch(() => [])));
                out.push(...rs.flat());
            }
            return out;
        }, generalCache, 300);
        if (!q) return res.json(randPick(all, Math.min(100, all.length)));
        res.json(all.filter(c => c.name?.toLowerCase().includes(q.toLowerCase())));
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

app.get("/mach", async (req, res) => {
    try {
        const data = await cached("m", async () => {
            const p = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul", "device_type": "phone",
                "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv"
            };
            const e = encryptAES(JSON.stringify(p));
            const r = await axios.post("http://sport.1spbgmu.com/sport/getMatches", e, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)" }, timeout: 25000, responseType: "arraybuffer"
            });
            const j = JSON.parse(decryptAES(Buffer.from(r.data).toString("utf-8")));
            const arr = Array.isArray(j) ? j : (j.matches || j.data || []);
            return arr.map(m => ({
                title: m.title || "", league: m.topic || "", team1: m.firstTeam || "", team2: m.secondtTeam || "",
                team1_logo: m.firstTeamImage || "", team2_logo: m.secondtTeamImage || "", time: m.date || "",
                status: (m.date || "").includes("انتهت") ? "انتهت" : "لم تبدأ", score: m.firstTeamScore || "", id_live: m.channel || ""
            }));
        }, generalCache, 300);
        res.json(data);
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

app.get("/playlist.m3u", async (req, res) => {
    try {
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;
        const topics = ["arabic_sport", "bein_sport", "ar_1", "ar_2"];
        let lines = ["#EXTM3U"];
        for (const tid of topics) {
            const tObj = allTopics.find(t => t.id_topic === tid);
            const grp = tObj?.name_topic || tid;
            const chs = await cached(`ch_${tid}`, async () => {
                const p = {
                    "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                    "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                    "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                    "isPremium": false, "isCoupon_active": false, "hideAds": false,
                    "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": tid
                };
                const e = encryptAES(JSON.stringify(p));
                const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", e, {
                    headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)" }, timeout: 15000
                });
                const j = JSON.parse(decryptAES(r.data));
                return Array.isArray(j) ? j : (j.channels || j.live || []);
            }, generalCache, 300).catch(() => []);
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

module.exports = app;
