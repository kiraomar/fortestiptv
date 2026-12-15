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

function parseDataUrl(dataUrl, fallbackAgent) {
    try {
        const obj = JSON.parse(dataUrl);
        const url = obj.url || "";
        const agent = obj.agent || fallbackAgent || DEFAULT_AGENT;
        const headers = obj.headers || {};
        if (!headers["User-Agent"] && !headers["user-agent"]) headers["User-Agent"] = agent;
        return { url, agent, headers, drm: obj.drm || null, mediatype: obj.mediatype || null, iframe: obj.iframe || null, description: obj.description || "" };
    } catch (e) {
        return { url: dataUrl, agent: fallbackAgent || DEFAULT_AGENT, headers: { ...DEFAULT_HEADERS }, drm: null, mediatype: null, iframe: null, description: "" };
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

async function stealthFetch(url, headers = {}, timeout = 15000) {
    try {
        const res = await axios.get(url, {
            headers: { "Accept": "*/*", "Accept-Language": "en-US,en;q=0.9", ...headers },
            timeout, httpsAgent: SSL_AGENT, maxRedirects: 10,
            validateStatus: () => true, responseType: 'arraybuffer', decompress: true
        });
        if (res.status === 200) {
            return { status: 200, data: res.data, contentType: (res.headers['content-type'] || '').toLowerCase(), engine: 'axios' };
        }
    } catch (e) {}

    const p = await puppeteerFetch(url, headers);
    if (p && p.status === 200) {
        return { status: 200, data: p.data, contentType: (p.contentType || '').toLowerCase(), engine: 'puppeteer' };
    }
    return { status: 0, error: "both engines failed" };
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
        let info = null;
        if (c.agent === "redirect" || c.agent === "double_redirect") {
            info = await resolveRedirectUrl(id_live, c.url);
        } else {
            info = parseDataUrl(c.url.startsWith("{") ? c.url : JSON.stringify({ url: c.url, agent: c.agent }), c.agent);
        }
        if (!info || !info.url) return { success: false, error: "redirect failed" };

        if (!info.description && c.description) info.description = c.description;

        const fetched = await stealthFetch(info.url, info.headers || DEFAULT_HEADERS, timeout);
        if (fetched.status !== 200) {
            if (puppeteer && !info.url.includes(".m3u8")) {
                const captured = await puppeteerCapture(info.url, info.headers || DEFAULT_HEADERS, 6000);
                if (captured?.m3u8s?.length) {
                    for (const mu of captured.m3u8s) {
                        const r = await stealthFetch(mu, { ...info.headers, "Referer": info.url }, 12000);
                        if (r.status === 200) {
                            const tb = Buffer.from(r.data).toString('utf-8');
                            if (tb.trim().startsWith('#EXTM3U')) {
                                return { success: true, m3u8: tb, finalUrl: mu, headers: { ...info.headers, "Referer": info.url }, description: info.description };
                            }
                        }
                    }
                }
            }
            return { success: false, error: `fetch ${fetched.error || fetched.status}` };
        }

        const body = Buffer.from(fetched.data).toString('utf-8');
        const isM3u8 = body.trim().startsWith('#EXTM3U') || fetched.contentType.includes('mpegurl') || fetched.contentType.includes('m3u8');

        if (isM3u8) {
            // master playlist → اختر أول variant
            if (body.includes('#EXT-X-STREAM-INF')) {
                const lines = body.split('\n');
                for (let i = 0; i < lines.length; i++) {
                    if (lines[i].trim().startsWith('#EXT-X-STREAM-INF')) {
                        const next = lines[i + 1]?.trim();
                        if (next && !next.startsWith('#')) {
                            const subUrl = next.startsWith('http') ? next : new URL(next, info.url).href;
                            const subRes = await stealthFetch(subUrl, { ...info.headers, "Referer": info.url }, 12000);
                            if (subRes.status === 200) {
                                const subBody = Buffer.from(subRes.data).toString('utf-8');
                                if (subBody.trim().startsWith('#EXTM3U')) {
                                    return { success: true, m3u8: subBody, finalUrl: subUrl, headers: { ...info.headers, "Referer": info.url }, description: info.description };
                                }
                            }
                        }
                        break;
                    }
                }
            }
            return { success: true, m3u8: body, finalUrl: info.url, headers: info.headers, description: info.description };
        }

        // HTML → استخراج ثابت
        for (const su of extractM3u8FromHtml(body, info.url)) {
            const r = await stealthFetch(su, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 12000);
            if (r.status === 200) {
                const tb = Buffer.from(r.data).toString('utf-8');
                if (tb.trim().startsWith('#EXTM3U')) {
                    return { success: true, m3u8: tb, finalUrl: su, headers: { ...info.headers, "Referer": info.url }, description: info.description };
                }
            }
        }

        // Puppeteer dynamic
        if (puppeteer) {
            const captured = await puppeteerCapture(info.url, info.headers || DEFAULT_HEADERS, 7000);
            if (captured?.m3u8s?.length) {
                for (const mu of captured.m3u8s) {
                    const r = await stealthFetch(mu, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 15000);
                    if (r.status === 200) {
                        const tb = Buffer.from(r.data).toString('utf-8');
                        if (tb.trim().startsWith('#EXTM3U')) {
                            return { success: true, m3u8: tb, finalUrl: mu, headers: { ...info.headers, "Referer": info.url }, description: info.description };
                        }
                    }
                }
            }
        }

        return { success: false, error: "no m3u8 found" };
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
            state.variants.forEach(v => {
                master += `#EXT-X-STREAM-INF:BANDWIDTH=${v.quality.bw},AVERAGE-BANDWIDTH=${v.quality.avg},RESOLUTION=${v.quality.res},NAME="${v.quality.label}"\n`;
                master += `${srv}/play/${id_live}/v/${v.idx}.m3u8\n`;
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

        const r = await resolveOne(id_live, c, 12000);
        if (!r.success) {
            return res.status(502).type("text/plain").send(
                `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n# المصدر ${idx}: ${r.error}`
            );
        }

        // إعادة كتابة القطع والمفاتيح
        const baseUrl = r.finalUrl.substring(0, r.finalUrl.lastIndexOf("/") + 1);
        const referer = r.headers?.Referer || r.finalUrl;
        const ua = r.headers?.["User-Agent"] || DEFAULT_AGENT;
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        let processed = r.m3u8;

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
// 🔑 Proxy key
// ==========================================
app.get("/proxy/key", async (req, res) => {
    try {
        const r = await stealthFetch(req.query.url, {
            "Referer": req.query.referer || "",
            "User-Agent": req.query.ua || DEFAULT_AGENT,
            "Accept": "*/*"
        });
        if (r.status !== 200) return res.status(502).send("key fail");
        res.set("Content-Type", "application/octet-stream");
        res.set("Access-Control-Allow-Origin", "*");
        return res.send(r.data);
    } catch (e) { res.status(500).send(e.message); }
});

// ==========================================
// 📦 Proxy segment — يمرر الخام (مثل السكربت العامل)
// ==========================================
app.get("/proxy/segment", async (req, res) => {
    try {
        const r = await stealthFetch(req.query.url, {
            "Referer": req.query.referer || "",
            "User-Agent": req.query.ua || DEFAULT_AGENT,
            "Accept": "*/*"
        }, 20000);
        if (r.status !== 200) return res.status(502).send("seg fail");
        // 🔑 نمرر الـ Content-Type الأصلي — مهم جداً للقطع
        res.set("Content-Type", r.contentType || "video/mp2t");
        res.set("Access-Control-Allow-Origin", "*");
        res.set("Cache-Control", "no-cache");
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
        const data = await fetchWithCache(`stream_${id_live}`, async () => {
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
            let streams = [];
            if (liveData.url && liveData.url !== "empty") streams.push({ url: liveData.url, agent: liveData.agent || "" });
            if (liveData.backup) {
                for (const p of liveData.backup.split("-;-")) {
                    const t = p.trim();
                    if (!t) continue;
                    const sp = t.split("--");
                    const u = sp[0]?.trim() || "", a = sp[1]?.trim() || "";
                    if (u && u !== "empty") streams.push({ url: u, agent: a });
                }
            }
            return streams.map((s, i) => {
                const inner = s.url.startsWith("{") ? s.url : JSON.stringify({ url: s.url, agent: s.agent || DEFAULT_AGENT, acceptSSL: "1", headers: { "User-Agent": s.agent || DEFAULT_AGENT } });
                return { "result": 0, "message": { "en": "ok", "ar": "تم" }, "data": { "url": inner, "agent": "advanced", "name": `سيرفر ${i + 1}` }, "name": `سيرفر ${i + 1}` };
            });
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

module.exports = app;
