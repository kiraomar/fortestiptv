const express = require("express");
const axios = require("axios");
const CryptoJS = require("crypto-js");
const NodeCache = require("node-cache");
const https = require("https");

let puppeteer = null;
try { puppeteer = require("puppeteer"); console.log("[Puppeteer] ✅ available"); }
catch (e) { console.log("[Puppeteer] ⚠️ not installed"); }

const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const SSL_AGENT = new https.Agent({ rejectUnauthorized: false, keepAlive: true });
const appCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
// كاش قصير جداً لـ m3u8 الحي (5 ثواني) - يحافظ على البث الحي
const variantDataCache = new NodeCache({ stdTTL: 5, checkperiod: 2 });
const activeRequests = new Map();

async function fetchWithCache(key, fn, ttl) {
    if (appCache.has(key)) {
        const c = appCache.get(key);
        if (c !== null && c !== undefined) return c;
        appCache.del(key);
    }
    if (activeRequests.has(key)) return await activeRequests.get(key);
    const p = (async () => {
        try {
            const d = await fn();
            if (d !== null && d !== undefined) ttl ? appCache.set(key, d, ttl) : appCache.set(key, d);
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
function encryptAES(data) {
    const e = CryptoJS.AES.encrypt(data, KEY, { iv: IV, mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7 });
    return e.toString() + ":" + CryptoJS.enc.Base64.stringify(IV);
}
function decryptAES(text) {
    text = text.trim();
    const i = text.lastIndexOf(":");
    return CryptoJS.AES.decrypt(text.substring(0, i), KEY, {
        iv: CryptoJS.enc.Base64.parse(text.substring(i + 1)),
        mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7
    }).toString(CryptoJS.enc.Utf8);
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
        return { url, agent, headers, drm: obj.drm || null, mediatype: obj.mediatype || null, iframe: obj.iframe || null };
    } catch (e) {
        return { url: dataUrl, agent: fallbackAgent || DEFAULT_AGENT, headers: { ...DEFAULT_HEADERS }, drm: null, mediatype: null, iframe: null };
    }
}

// ==========================================
// sendRequest / resolveRedirectUrl
// ==========================================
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
    const enc = encryptAES(JSON.stringify(postData));
    const response = await axios.post(`http://redirect.1spbgmu.com/redirect/${endpoint}`, enc, {
        headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "redirect.1spbgmu.com", "Connection": "Keep-Alive", "Accept-Encoding": "gzip" },
        timeout: 15000, responseType: "arraybuffer"
    });
    const encStr = Buffer.from(response.data).toString("utf-8");
    return { encrypted_response: encStr, decrypted_response: JSON.parse(decryptAES(encStr)) };
}

async function resolveRedirectUrl(channelId, fakeUrl) {
    let currentUrl = fakeUrl, currentAgent = "redirect", encryptedRawData = "";
    let maxSteps = 6, lastData = null;

    while (maxSteps-- > 0) {
        const endpoint = currentAgent === "double_redirect" ? "getLiveByDoubleRedirect" : "getLiveByRedirect";
        let result = null;
        try { result = await sendRequest(channelId, currentUrl, currentAgent, encryptedRawData, endpoint); }
        catch (e) { return null; }

        if (!result || !result.decrypted_response?.data) return null;
        const data = result.decrypted_response.data;
        if (!data.url) return null;

        const newAgent = data.agent || "stop";
        const parsed = parseDataUrl(data.url, null);
        lastData = parsed;

        if (newAgent === "advanced" || newAgent === "stop") {
            if (parsed.url && parsed.url.includes(".LS.V2") && result.encrypted_response && !encryptedRawData) {
                encryptedRawData = result.encrypted_response.trim();
                currentUrl = data.url; currentAgent = "double_redirect"; continue;
            }
            if (parsed.url && parsed.url.startsWith("http")) return parsed;
            break;
        }
        if (newAgent === "redirect" || newAgent === "double_redirect") {
            currentUrl = data.url; currentAgent = newAgent; encryptedRawData = ""; continue;
        }
        break;
    }
    return lastData?.url?.startsWith("http") ? lastData : null;
}

// ==========================================
// Puppeteer (اختياري)
// ==========================================
let _browser = null, _browserPromise = null;
async function getBrowser() {
    if (!puppeteer) return null;
    if (_browser && _browser.isConnected()) return _browser;
    if (_browserPromise) return await _browserPromise;
    _browserPromise = (async () => {
        try {
            _browser = await puppeteer.launch({
                headless: "new",
                args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
                    "--ignore-certificate-errors", "--disable-blink-features=AutomationControlled"]
            });
            _browser.on('disconnected', () => { _browser = null; _browserPromise = null; });
            return _browser;
        } catch (e) { _browserPromise = null; return null; }
        finally { _browserPromise = null; }
    })();
    return await _browserPromise;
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
        const r = await page.evaluate(async (u, h) => {
            try {
                const res = await fetch(u, { headers: h, credentials: 'include' });
                const buf = await res.arrayBuffer();
                return { status: res.status, ct: res.headers.get('content-type') || '', bytes: Array.from(new Uint8Array(buf)) };
            } catch (e) { return { status: 0, error: e.message }; }
        }, url, headers);
        if (r.status === 0) return null;
        return { status: r.status, data: Buffer.from(r.bytes), contentType: r.ct };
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
// 🎯 Helpers للـ Play
// ==========================================
async function getLiveData(id_live) {
    return await fetchWithCache(`livedata_v7_${id_live}`, async () => {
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

function buildCandidates(liveData) {
    const out = [];
    if (liveData.url && liveData.url !== "empty") out.push({ url: liveData.url, agent: liveData.agent || "", idx: 1 });
    if (liveData.backup) {
        for (const part of liveData.backup.split("-;-")) {
            const t = part.trim();
            if (!t) continue;
            const sp = t.split("--");
            const u = sp[0]?.trim() || "";
            const a = sp[1]?.trim() || "";
            if (u && u !== "empty") out.push({ url: u, agent: a, idx: out.length + 1 });
        }
    }
    return out;
}

// حل مرشح واحد
async function resolveOneCandidate(id_live, c, timeout = 15000) {
    try {
        let info = null;
        if (c.agent === "redirect" || c.agent === "double_redirect") {
            info = await resolveRedirectUrl(id_live, c.url);
        } else {
            info = parseDataUrl(c.url.startsWith("{") ? c.url : JSON.stringify({ url: c.url, agent: c.agent }), c.agent);
        }
        if (!info || !info.url) return { success: false, error: "redirect resolution failed" };

        const fetched = await stealthFetch(info.url, info.headers || DEFAULT_HEADERS, timeout);
        if (fetched.status !== 200) return { success: false, error: `fetch ${fetched.error || fetched.status}` };

        const body = Buffer.from(fetched.data).toString('utf-8');
        const isM3u8 = body.trim().startsWith('#EXTM3U') || fetched.contentType.includes('mpegurl') || fetched.contentType.includes('m3u8');

        // إذا كان master playlist، اختر أول variant منه
        if (isM3u8 && body.includes('#EXT-X-STREAM-INF')) {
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
                                return { success: true, m3u8: subBody, finalUrl: subUrl, headers: { ...info.headers, "Referer": info.url } };
                            }
                        }
                    }
                    break;
                }
            }
        }

        if (isM3u8) return { success: true, m3u8: body, finalUrl: info.url, headers: info.headers };

        // HTML → استخراج
        for (const su of extractM3u8FromHtml(body, info.url)) {
            const r = await stealthFetch(su, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 12000);
            if (r.status === 200) {
                const tb = Buffer.from(r.data).toString('utf-8');
                if (tb.trim().startsWith('#EXTM3U')) {
                    return { success: true, m3u8: tb, finalUrl: su, headers: { ...info.headers, "Referer": info.url } };
                }
            }
        }

        // Puppeteer dynamic
        if (puppeteer) {
            const captured = await puppeteerCapture(info.url, info.headers || DEFAULT_HEADERS, 6000);
            if (captured && captured.m3u8s.length) {
                for (const mu of captured.m3u8s) {
                    const r = await stealthFetch(mu, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 15000);
                    if (r.status === 200) {
                        const tb = Buffer.from(r.data).toString('utf-8');
                        if (tb.trim().startsWith('#EXTM3U')) {
                            return { success: true, m3u8: tb, finalUrl: mu, headers: { ...info.headers, "Referer": info.url } };
                        }
                    }
                }
            }
        }
        return { success: false, error: "no m3u8 found" };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

// قياس bitrate الحقيقي للمصدر (من أول قطعة)
async function measureBitrate(m3u8, finalUrl, headers) {
    try {
        const lines = m3u8.split('\n');
        let dur = null, seg = null;
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].trim().startsWith('#EXTINF:')) {
                dur = parseFloat(lines[i].replace('#EXTINF:', '').split(',')[0]);
                for (let j = i + 1; j < lines.length; j++) {
                    const s = lines[j].trim();
                    if (s && !s.startsWith('#')) { seg = s; break; }
                }
                if (seg) break;
            }
        }
        if (!seg || !dur || dur === 0) return null;
        const baseUrl = finalUrl.substring(0, finalUrl.lastIndexOf("/") + 1);
        const fullUrl = seg.startsWith('http') ? seg : baseUrl + seg;

        // HEAD أولاً
        try {
            const head = await axios.head(fullUrl, {
                headers: { ...headers, "Accept": "*/*" },
                httpsAgent: SSL_AGENT, timeout: 4000, validateStatus: () => true
            });
            const cl = parseInt(head.headers['content-length'] || '0');
            if (cl > 0) return Math.round((cl * 8) / dur);
        } catch (e) {}

        // GET مع Range صغير
        try {
            const get = await axios.get(fullUrl, {
                headers: { ...headers, "Accept": "*/*", "Range": "bytes=0-65535" },
                httpsAgent: SSL_AGENT, timeout: 4000, responseType: 'arraybuffer', validateStatus: () => true
            });
            const cl = parseInt(get.headers['content-length'] || '0');
            if (cl > 0) {
                // تقريب: إذا حصلنا على 64KB من أصل أكبر، نفترض أن الحجم الكلي أكبر
                const total = parseInt(get.headers['content-range']?.split('/')[1] || '0');
                const realSize = total > 0 ? total : cl;
                return Math.round((realSize * 8) / dur);
            }
        } catch (e) {}
        return null;
    } catch (e) { return null; }
}

// ==========================================
// 🎬 MASTER PLAYER — كل المصادر كجودات
// ==========================================
app.get("/play/:id.m3u8", async (req, res) => {
    try {
        const id_live = req.params.id;
        const masterKey = `master_v7_${id_live}`;
        let variants = appCache.get(masterKey);

        if (!variants) {
            const liveData = await getLiveData(id_live);
            if (!liveData) return res.status(404).type("text/plain").send("#EXTM3U\n# Channel not found");

            const candidates = buildCandidates(liveData);
            if (!candidates.length) return res.status(404).type("text/plain").send("#EXTM3U\n# No URLs");

            // حل كل المرشحين بالتوازي
            const results = await Promise.allSettled(
                candidates.map(async (c) => {
                    const t0 = Date.now();
                    const resolved = await resolveOneCandidate(id_live, c, 18000);
                    return {
                        c,
                        resolved,
                        latency: Date.now() - t0,
                        success: resolved?.success === true
                    };
                })
            );

            const successful = results
                .filter(r => r.status === 'fulfilled' && r.value.success)
                .map(r => r.value);

            if (!successful.length) {
                const errors = results
                    .map((r, i) => {
                        if (r.status === 'fulfilled') {
                            return `# [${r.value.c.idx}] ${r.value.c.url.substring(0, 80)} → ${r.value.resolved?.error || 'unknown'}`;
                        }
                        return `# [${i + 1}] ${r.reason?.message || 'rejected'}`;
                    })
                    .join("\n");
                return res.status(502).type("text/plain").send(`#EXTM3U\n# All ${candidates.length} sources failed\n${errors}`);
            }

            // قياس bitrate لكل variant (بالتوازي)
            console.log(`[play] ${successful.length}/${candidates.length} succeeded, measuring bitrates...`);
            await Promise.allSettled(successful.map(async (v) => {
                const br = await measureBitrate(v.resolved.m3u8, v.resolved.finalUrl, v.resolved.headers || DEFAULT_HEADERS);
                v.bitrate = br || (1500000); // افتراضي 1.5 Mbps
            }));

            // ترتيب حسب bitrate تصاعدياً (الأقل أولاً = الأأمن لنت ضعيف)
            successful.sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));

            variants = successful;
            appCache.set(masterKey, variants, 120);

            console.log(`[play] master built with ${variants.length} variants:`);
            variants.forEach(v => console.log(`  - سيرفر ${v.c.idx}: ${Math.round(v.bitrate / 1000)} Kbps (latency ${v.latency}ms)`));
        }

        // بناء الـ Master Playlist
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        // Presets: RESOLUTION و BANDWIDTH من bitrate الحقيقي
        function resFromBitrate(br) {
            if (br < 600000) return "426x240";
            if (br < 1000000) return "640x360";
            if (br < 1800000) return "854x480";
            if (br < 3000000) return "1280x720";
            return "1920x1080";
        }

        let master = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n";

        variants.forEach((v) => {
            const bw = Math.round(v.bitrate || 1500000);
            const res = resFromBitrate(bw);
            const name = `سيرفر ${v.c.idx} (${Math.round(bw / 1000)}K)`;

            master += `#EXT-X-STREAM-INF:BANDWIDTH=${bw},RESOLUTION=${res},NAME="${name}"\n`;
            master += `${srv}/play/${id_live}/v/${v.c.idx}.m3u8\n`;

            // تخزين بيانات الـ variant
            variantDataCache.set(`v_${id_live}_${v.c.idx}`, v.resolved, 30);
        });

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "no-cache");
        return res.send(master);

    } catch (e) {
        console.error("[/play] error:", e.message);
        return res.status(500).type("text/plain").send(`#EXTM3U\n# Error: ${e.message}`);
    }
});

// ==========================================
// 🎬 VARIANT — Playlist فردي لكل مصدر
// ==========================================
app.get("/play/:id/v/:idx.m3u8", async (req, res) => {
    try {
        const id_live = req.params.id;
        const idx = parseInt(req.params.idx);
        const vKey = `v_${id_live}_${idx}`;

        let resolved = variantDataCache.get(vKey);

        if (!resolved) {
            // إعادة حل المرشح
            const liveData = await getLiveData(id_live);
            if (!liveData) return res.status(404).type("text/plain").send("#EXTM3U\n# Not found");

            const candidates = buildCandidates(liveData);
            const c = candidates.find(x => x.idx === idx);
            if (!c) return res.status(404).type("text/plain").send("#EXTM3U\n# Variant not found");

            const r = await resolveOneCandidate(id_live, c, 15000);
            if (!r.success) {
                return res.status(502).type("text/plain").send(`#EXTM3U\n# Variant ${idx} failed: ${r.error}`);
            }
            resolved = r;
            variantDataCache.set(vKey, resolved, 30);
        }

        // إعادة كتابة القطع والمفاتيح
        const baseUrl = resolved.finalUrl.substring(0, resolved.finalUrl.lastIndexOf("/") + 1);
        const referer = resolved.headers?.Referer || resolved.finalUrl;
        const ua = resolved.headers?.["User-Agent"] || DEFAULT_AGENT;
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        let m3u8 = resolved.m3u8;

        // المفاتيح
        m3u8 = m3u8.replace(/#EXT-X-KEY:([^,\n]+)(?:,URI="([^"]+)")?/g, (m, _, ku) => {
            if (!ku) return m;
            const full = ku.startsWith("http") ? ku : baseUrl + ku;
            return m.replace(ku, `${srv}/proxy/key?url=${encodeURIComponent(full)}&referer=${encodeURIComponent(referer)}&ua=${encodeURIComponent(ua)}`);
        });

        // القطع
        m3u8 = m3u8.split("\n").map(line => {
            const t = line.trim();
            if (t && !t.startsWith("#")) {
                const full = t.startsWith("http") ? t : baseUrl + t;
                return `${srv}/proxy/segment?url=${encodeURIComponent(full)}&referer=${encodeURIComponent(referer)}&ua=${encodeURIComponent(ua)}`;
            }
            return line;
        }).join("\n");

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "no-cache");
        return res.send(m3u8);

    } catch (e) {
        return res.status(500).type("text/plain").send(`#EXTM3U\n# Error: ${e.message}`);
    }
});

// ==========================================
// Proxy key/segment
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

app.get("/proxy/segment", async (req, res) => {
    try {
        const r = await stealthFetch(req.query.url, {
            "Referer": req.query.referer || "",
            "User-Agent": req.query.ua || DEFAULT_AGENT,
            "Accept": "*/*"
        }, 20000);
        if (r.status !== 200) return res.status(502).send("seg fail");
        res.set("Content-Type", r.contentType || "video/mp2t");
        res.set("Access-Control-Allow-Origin", "*");
        return res.send(r.data);
    } catch (e) { res.status(500).send(e.message); }
});

// ==========================================
// /channels
// ==========================================
app.get("/channels", async (req, res) => {
    try {
        const topic = req.query.topic || "arabic_sport";
        const data = await fetchWithCache(`channels_${topic}`, async () => {
            const postData = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                "isPremium": false, "isCoupon_active": false, "hideAds": false,
                "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": topic
            };
            const enc = encryptAES(JSON.stringify(postData));
            const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", enc, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com" },
                timeout: 30000
            });
            const j = JSON.parse(decryptAES(r.data));
            let arr = Array.isArray(j) ? j : (j.channels || j.live || []);
            return arr.map(ch => ({
                type: ch.type || "tv", id_live: ch.id_live || "", name: ch.name || "",
                url: ch.url || "", agent: ch.agent || "", backup: ch.backup || "",
                img_url: ch.img_url || "", id_topic: ch.id_topic || topic
            }));
        });
        res.json(data);
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

// ==========================================
// /stream
// ==========================================
app.get("/stream", async (req, res) => {
    try {
        const id_live = req.query.id_live;
        if (!id_live) return res.status(400).json({ error: true, message: "id_live required" });
        const data = await fetchWithCache(`stream_${id_live}`, async () => {
            const liveData = await getLiveData(id_live);
            if (!liveData) throw new Error("not found");
            const candidates = buildCandidates(liveData);
            return candidates.map((s, i) => {
                const inner = s.url.startsWith("{") ? s.url : JSON.stringify({
                    url: s.url, agent: s.agent || DEFAULT_AGENT, acceptSSL: "1",
                    headers: { "User-Agent": s.agent || DEFAULT_AGENT }
                });
                return {
                    result: 0, message: { en: "ok", ar: "تم" },
                    data: { url: inner, agent: "advanced", name: `سيرفر ${i + 1}` },
                    name: `سيرفر ${i + 1}`
                };
            });
        });
        res.json(data);
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

app.get('/', (req, res) => res.json([]));

// ==========================================
// Topics + Search
// ==========================================
const allTopics = [
    { id_topic: "hot_now", name_topic: "الأكثر مشاهدة" },
    { id_topic: "arabic_sport", name_topic: "رياضة" },
    { id_topic: "ar_1", name_topic: "ترفيه عربي" },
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

function randPick(arr, n) {
    const s = [...arr];
    let i = s.length, min = i - n, t, j;
    while (i-- > min && i >= 0) { j = Math.floor((i + 1) * Math.random()); t = s[j]; s[j] = s[i]; s[i] = t; }
    return s.slice(min);
}
function chunk(a, sz) { const r = []; for (let i = 0; i < a.length; i += sz) r.push(a.slice(i, i + sz)); return r; }

app.get("/search", async (req, res) => {
    try {
        const q = req.query.q ? req.query.q.trim() : "";
        const all = await fetchWithCache("search_all_v2", async () => {
            let out = [];
            for (const b of chunk(allTopics, 5)) {
                const rs = await Promise.all(b.map(t => fetchWithCache(`channels_${t.id_topic}`, async () => {
                    const postData = {
                        "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                        "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                        "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                        "isPremium": false, "isCoupon_active": false, "hideAds": false,
                        "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": t.id_topic
                    };
                    const enc = encryptAES(JSON.stringify(postData));
                    const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", enc, {
                        headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com" }, timeout: 15000
                    });
                    const j = JSON.parse(decryptAES(r.data));
                    let arr = Array.isArray(j) ? j : (j.channels || j.live || []);
                    return arr.map(ch => ({ id_live: ch.id_live || "", name: ch.name || "", img_url: ch.img_url || "", id_topic: t.id_topic }));
                }).catch(() => [])));
                out.push(...rs.flat());
            }
            return out;
        });
        if (!q) return res.json(randPick(all, Math.min(100, all.length)));
        res.json(all.filter(c => c.name && c.name.toLowerCase().includes(q.toLowerCase())));
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

// ==========================================
// /mach
// ==========================================
app.get("/mach", async (req, res) => {
    try {
        const data = await fetchWithCache("mach", async () => {
            const postData = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul", "device_type": "phone",
                "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv"
            };
            const enc = encryptAES(JSON.stringify(postData));
            const r = await axios.post("http://sport.1spbgmu.com/sport/getMatches", enc, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "sport.1spbgmu.com" },
                timeout: 30000, responseType: "arraybuffer"
            });
            const j = JSON.parse(decryptAES(Buffer.from(r.data).toString("utf-8")));
            let arr = Array.isArray(j) ? j : (j.matches || j.data || []);
            return arr.map(m => ({
                title: m.title || "", league: m.topic || "", team1: m.firstTeam || "", team2: m.secondtTeam || "",
                team1_logo: m.firstTeamImage || "", team2_logo: m.secondtTeamImage || "", time: m.date || "",
                status: (m.date || "").includes("انتهت") ? "انتهت" : "لم تبدأ", score: m.firstTeamScore || "",
                id_live: m.channel || ""
            }));
        });
        res.json(data);
    } catch (e) { res.status(500).json({ error: true, message: e.message }); }
});

// ==========================================
// playlist
// ==========================================
app.get("/playlist.m3u", async (req, res) => {
    try {
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;
        const topics = ["arabic_sport", "bein_sport", "ar_1", "ar_2"];
        let lines = ["#EXTM3U"];
        for (const tid of topics) {
            const tObj = allTopics.find(t => t.id_topic === tid);
            const group = tObj ? tObj.name_topic : tid;
            const chs = await fetchWithCache(`channels_${tid}`, async () => {
                const postData = {
                    "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                    "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                    "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                    "isPremium": false, "isCoupon_active": false, "hideAds": false,
                    "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": tid
                };
                const enc = encryptAES(JSON.stringify(postData));
                const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", enc, {
                    headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com" }, timeout: 15000
                });
                const j = JSON.parse(decryptAES(r.data));
                return Array.isArray(j) ? j : (j.channels || j.live || []);
            }).catch(() => []);
            for (const ch of chs) {
                if (!ch.id_live) continue;
                lines.push(`#EXTINF:-1 tvg-id="${ch.id_live}" tvg-logo="${ch.img_url || ""}" group-title="${group}",${ch.name}`);
                lines.push(`${srv}/play/${ch.id_live}.m3u8`);
            }
        }
        res.setHeader("Content-Type", "audio/x-mpegurl; charset=utf-8");
        return res.send(lines.join("\n"));
    } catch (e) { return res.status(500).send("#EXTM3U\n# Error"); }
});

module.exports = app;
