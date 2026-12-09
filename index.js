const express = require("express");
const axios = require("axios");
const CryptoJS = require("crypto-js");
const NodeCache = require("node-cache");
const https = require("https");

let puppeteer = null;
try {
    puppeteer = require("puppeteer");
    console.log("[Puppeteer] ✅ available");
} catch (e) {
    console.log("[Puppeteer] ⚠️ not installed — HTML pages will fail");
}

const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const SSL_AGENT = new https.Agent({ rejectUnauthorized: false, keepAlive: true });
const appCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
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
// 🆕 sendRequest — بديل مطابق لما يفعله /stream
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
    const encryptedBody = encryptAES(JSON.stringify(postData));
    const response = await axios.post(`http://redirect.1spbgmu.com/redirect/${endpoint}`, encryptedBody, {
        headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "redirect.1spbgmu.com", "Connection": "Keep-Alive", "Accept-Encoding": "gzip" },
        timeout: 15000, responseType: "arraybuffer"
    });
    const enc = Buffer.from(response.data).toString("utf-8");
    return { encrypted_response: enc, decrypted_response: JSON.parse(decryptAES(enc)) };
}

// ==========================================
// 🔧 الإصلاح الجوهري: resolveRedirectUrl يرسل الرابط الخام مثل /stream
// ==========================================
async function resolveRedirectUrl(channelId, fakeUrl) {
    let currentUrl = fakeUrl;
    let currentAgent = "redirect";
    let encryptedRawData = "";
    let maxSteps = 6;
    let lastData = null;

    while (maxSteps-- > 0) {
        const endpoint = currentAgent === "double_redirect" ? "getLiveByDoubleRedirect" : "getLiveByRedirect";
        
        // 🎯 نرسل الرابط الخام كما هو (بدون تغليف JSON) - تماماً مثل /stream الناجح
        let result = null;
        try {
            result = await sendRequest(channelId, currentUrl, currentAgent, encryptedRawData, endpoint);
        } catch (e) {
            console.log(`[resolve] raw send failed: ${e.message}`);
        }

        // إذا لم نجد نتيجة، جرب التغليف (لبعض الحالات الخاصة)
        if (!result || !result.decrypted_response || !result.decrypted_response.data || !result.decrypted_response.data.url) {
            if (currentUrl.includes(".LS.V2") && currentUrl.endsWith("/s") && currentAgent === "redirect") {
                const wrapped = wrapForSpecialCase(currentUrl);
                if (wrapped && wrapped !== currentUrl) {
                    try {
                        result = await sendRequest(channelId, wrapped, currentAgent, encryptedRawData, endpoint);
                    } catch (e) {}
                }
            }
        }

        if (!result || !result.decrypted_response || !result.decrypted_response.data) return null;
        
        const data = result.decrypted_response.data;
        if (!data.url) return null;

        const newAgent = data.agent || "stop";
        const parsed = parseDataUrl(data.url, null);
        lastData = parsed;

        // توقف أو متقدم = نهاية السلسلة
        if (newAgent === "advanced" || newAgent === "stop") {
            // إذا كان الرابط ما زال LS.V2 وليس لدينا raw_data بعد
            if (parsed.url && parsed.url.includes(".LS.V2") && result.encrypted_response && !encryptedRawData) {
                encryptedRawData = result.encrypted_response.trim();
                currentUrl = data.url;
                currentAgent = "double_redirect";
                continue;
            }
            // رابط حقيقي (http/https)
            if (parsed.url && parsed.url.startsWith("http")) return parsed;
            break;
        }

        if (newAgent === "redirect" || newAgent === "double_redirect") {
            currentUrl = data.url;
            currentAgent = newAgent;
            encryptedRawData = "";
            continue;
        }
        break;
    }

    return lastData && lastData.url && lastData.url.startsWith("http") ? lastData : null;
}

// تغليف خاص فقط لحالات daddy (وليس LOAD_BALANCER!)
function wrapForSpecialCase(fakeUrl) {
    const match = fakeUrl.match(/\.LS\.V2(.+?)\/s$/);
    if (!match) return null;
    const part = match[1];
    if (part.includes("daddy_")) {
        const id = part.replace("daddy_", "");
        return `{"url":"https://hamis.romponalis.st/premiumtv/daddy4.php?id=${id}","data":"","acceptSSL":"1","iframe":"https://daddylive.mov/embed/embed.php?id=${id}&player=1&source=tv.json","headers":{"Referer":"https://dlhd.pk/","Origin":"https://dlhd.pk","Accept":"*/*"}}`;
    }
    return null;
}

// ==========================================
// 🕵️ Puppeteer Pool + fetchers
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
                args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage",
                    "--disable-gpu", "--ignore-certificate-errors", "--disable-blink-features=AutomationControlled"]
            });
            _browser.on('disconnected', () => { _browser = null; _browserPromise = null; });
            return _browser;
        } catch (e) {
            console.error("[Puppeteer]", e.message);
            _browserPromise = null;
            return null;
        } finally {
            _browserPromise = null;
        }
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
        await page.setViewport({ width: 1366, height: 768 });
        await page.evaluateOnNewDocument(() => {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
        });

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
        const cookies = await page.cookies().catch(() => []);
        return { html, m3u8s: [...m3u8s], cookies };
    } catch (e) {
        return null;
    } finally {
        if (page) await page.close().catch(() => {});
    }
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
    } finally {
        if (page) await page.close().catch(() => {});
    }
}

// ==========================================
// stealthFetch: axios → puppeteer
// ==========================================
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

// ==========================================
// استخراج m3u8 من HTML
// ==========================================
function extractM3u8FromHtml(html, baseUrl) {
    const set = new Set();
    // m3u8 مباشر
    for (const m of html.matchAll(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/gi)) set.add(m[1]);
    // إعدادات JS
    for (const m of html.matchAll(/(?:url|source|file|src|stream|playlist|hls|video|m3u8|link)\s*[:=]\s*["']([^"']+)["']/gi)) {
        let u = m[1];
        if (u.startsWith('http') || u.startsWith('/')) {
            try { set.add(new URL(u, baseUrl).href); } catch (e) {}
        }
    }
    // مسارات نسبية
    for (const m of html.matchAll(/["'](\/[^"'\s<>]+\.m3u8[^"'\s<>]*)["']/gi)) {
        try { set.add(new URL(m[1], baseUrl).href); } catch (e) {}
    }
    // base64
    for (const m of html.matchAll(/atob\s*\(\s*['"]([A-Za-z0-9+/=]{20,})['"]\s*\)/g)) {
        try {
            const d = Buffer.from(m[1], 'base64').toString('utf-8');
            if (d.startsWith('http')) set.add(d);
        } catch (e) {}
    }
    // base64 داخل سكربتات
    for (const m of html.matchAll(/['"]([A-Za-z0-9+/=]{50,})['"]/g)) {
        try {
            const d = Buffer.from(m[1], 'base64').toString('utf-8');
            if (d.startsWith('http') && (d.includes('.m3u8') || d.includes('m3u8'))) set.add(d);
        } catch (e) {}
    }
    return [...set];
}

// ==========================================
// 🎯 المحرك الرئيسي
// ==========================================
async function resolveChannelToM3u8(id_live) {
    const liveData = await fetchWithCache(`livedata_v5_${id_live}`, async () => {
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

    if (!liveData) return { success: false, error: "Channel not found in API" };

    const candidates = [];
    if (liveData.url && liveData.url !== "empty") candidates.push({ url: liveData.url, agent: liveData.agent || "", idx: 1 });
    if (liveData.backup) {
        for (const part of liveData.backup.split("-;-")) {
            const t = part.trim();
            if (!t) continue;
            const sp = t.split("--");
            const u = sp[0]?.trim() || "";
            const a = sp[1]?.trim() || "";
            if (u && u !== "empty") candidates.push({ url: u, agent: a, idx: candidates.length + 1 });
        }
    }
    if (!candidates.length) return { success: false, error: "No URLs" };

    const attempts = [];
    for (const c of candidates) {
        const at = { idx: c.idx, url: c.url.substring(0, 100), agent: c.agent };
        try {
            // 1) حل redirect
            let info = null;
            if (c.agent === "redirect" || c.agent === "double_redirect") {
                info = await resolveRedirectUrl(id_live, c.url);
            } else {
                info = parseDataUrl(c.url.startsWith("{") ? c.url : JSON.stringify({ url: c.url, agent: c.agent }), c.agent);
            }
            if (!info || !info.url) { at.error = "redirect resolution failed"; attempts.push(at); continue; }

            // 2) جلب عبر stealthFetch
            const fetched = await stealthFetch(info.url, info.headers || DEFAULT_HEADERS, 15000);
            if (fetched.status !== 200) { at.error = `fetch failed: ${fetched.error || fetched.status}`; attempts.push(at); continue; }

            const body = Buffer.from(fetched.data).toString('utf-8');
            const isM3u8 = body.trim().startsWith('#EXTM3U') || fetched.contentType.includes('mpegurl') || fetched.contentType.includes('m3u8');
            if (isM3u8) {
                console.log(`[/play] ✅ #${c.idx} (${fetched.engine}) direct m3u8`);
                return { success: true, m3u8: body, finalUrl: info.url, headers: info.headers, idx: c.idx };
            }

            // 3) HTML → استخراج ثابت
            const statics = extractM3u8FromHtml(body, info.url);
            for (const su of statics) {
                const r = await stealthFetch(su, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 12000);
                if (r.status === 200) {
                    const tb = Buffer.from(r.data).toString('utf-8');
                    if (tb.trim().startsWith('#EXTM3U')) {
                        console.log(`[/play] ✅ #${c.idx} static-extract`);
                        return { success: true, m3u8: tb, finalUrl: su, headers: { ...info.headers, "Referer": info.url }, idx: c.idx };
                    }
                }
            }

            // 4) Puppeteer dynamic
            if (puppeteer) {
                console.log(`[/play]   #${c.idx}: puppeteer dynamic...`);
                const captured = await puppeteerCapture(info.url, info.headers || DEFAULT_HEADERS, 7000);
                if (captured && captured.m3u8s.length) {
                    for (const mu of captured.m3u8s) {
                        const r = await stealthFetch(mu, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 15000);
                        if (r.status === 200) {
                            const tb = Buffer.from(r.data).toString('utf-8');
                            if (tb.trim().startsWith('#EXTM3U')) {
                                console.log(`[/play] ✅ #${c.idx} puppeteer-capture: ${mu.substring(0, 60)}`);
                                return { success: true, m3u8: tb, finalUrl: mu, headers: { ...info.headers, "Referer": info.url }, idx: c.idx };
                            }
                        }
                    }
                }
                if (captured && captured.html) {
                    for (const su of extractM3u8FromHtml(captured.html, info.url)) {
                        const r = await stealthFetch(su, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 12000);
                        if (r.status === 200) {
                            const tb = Buffer.from(r.data).toString('utf-8');
                            if (tb.trim().startsWith('#EXTM3U')) {
                                console.log(`[/play] ✅ #${c.idx} puppeteer-html-extract`);
                                return { success: true, m3u8: tb, finalUrl: su, headers: { ...info.headers, "Referer": info.url }, idx: c.idx };
                            }
                        }
                    }
                }
            }

            at.error = `no m3u8 in HTML (ct=${fetched.contentType})`;
            attempts.push(at);
        } catch (e) {
            at.error = "ex: " + e.message;
            attempts.push(at);
        }
    }

    return { success: false, error: `All ${candidates.length} failed`, attempts };
}

// ==========================================
// /play
// ==========================================
app.get("/play/:id.m3u8", async (req, res) => {
    try {
        const id_live = req.params.id;
        let result = appCache.get(`play_v5_${id_live}`);
        if (!result) {
            result = await resolveChannelToM3u8(id_live);
            if (result.success) appCache.set(`play_v5_${id_live}`, result, 60);
        }
        if (!result.success) {
            const sum = (result.attempts || []).map(a => `# [${a.idx}] ${a.url} → ${a.error}`).join("\n");
            return res.status(502).type("text/plain").send(`#EXTM3U\n# ${result.error}\n${sum}`);
        }

        const baseUrl = result.finalUrl.substring(0, result.finalUrl.lastIndexOf("/") + 1);
        const referer = result.headers.Referer || result.finalUrl;
        const ua = result.headers["User-Agent"] || DEFAULT_AGENT;
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const host = req.get("host");
        const srv = `${proto}://${host}`;

        let m3u8 = result.m3u8;
        m3u8 = m3u8.replace(/#EXT-X-KEY:([^,\n]+)(?:,URI="([^"]+)")?/g, (m, _, ku) => {
            if (!ku) return m;
            const full = ku.startsWith("http") ? ku : baseUrl + ku;
            return m.replace(ku, `${srv}/proxy/key?url=${encodeURIComponent(full)}&referer=${encodeURIComponent(referer)}&ua=${encodeURIComponent(ua)}`);
        });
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
        return res.send(m3u8);
    } catch (e) {
        return res.status(500).type("text/plain").send(`#EXTM3U\n# Error: ${e.message}`);
    }
});

// ==========================================
// proxy key/segment
// ==========================================
app.get("/proxy/key", async (req, res) => {
    try {
        const r = await stealthFetch(req.query.url, { "Referer": req.query.referer || "", "User-Agent": req.query.ua || DEFAULT_AGENT, "Accept": "*/*" });
        if (r.status !== 200) return res.status(502).send("key fail");
        res.set("Content-Type", "application/octet-stream");
        res.set("Access-Control-Allow-Origin", "*");
        return res.send(r.data);
    } catch (e) { res.status(500).send(e.message); }
});

app.get("/proxy/segment", async (req, res) => {
    try {
        const r = await stealthFetch(req.query.url, { "Referer": req.query.referer || "", "User-Agent": req.query.ua || DEFAULT_AGENT, "Accept": "*/*" }, 20000);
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
            const postData = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                "isPremium": false, "isCoupon_active": false, "hideAds": false,
                "appCount": "{}", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                "type": "tv", "id_live": id_live, "id": id_live, "live_id": id_live, "channel_id": id_live
            };
            const enc = encryptAES(JSON.stringify(postData));
            const r = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveAllStreamsById", enc, {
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

// ==========================================
// Topics
// ==========================================
const allTopics = [
    {"id_topic":"hot_now","name_topic":"الأكثر مشاهدة"},
    {"id_topic":"arabic_sport","name_topic":"رياضة"},
    {"id_topic":"ar_1","name_topic":"ترفيه عربي"},
    {"id_topic":"ar_2","name_topic":"أخبار"},
    {"id_topic":"ar_3","name_topic":"أطفال"},
    {"id_topic":"ar_5","name_topic":"وثائقي"},
    {"id_topic":"ar_6","name_topic":"ديني"},
    {"id_topic":"ar_7","name_topic":"أفلام"},
    {"id_topic":"ar_8","name_topic":"موسيقى"},
    {"id_topic":"mbc","name_topic":"MBC"},
    {"id_topic":"rotana","name_topic":"روتانا"},
    {"id_topic":"bein_sport","name_topic":"بي ان سبورت"},
    {"id_topic":"osn","name_topic":"OSN"},
    {"id_topic":"netflix","name_topic":"NETFLIX"}
];
app.get("/get-all-topics", (req, res) => res.json(allTopics));

// ==========================================
// Search
// ==========================================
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
        const all = await fetchWithCache("search_all", async () => {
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
