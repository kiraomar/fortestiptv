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
const generalCache = new NodeCache({ stdTTL: 120, checkperiod: 30 });
const liveM3u8Cache = new NodeCache({ stdTTL: 2, checkperiod: 1 });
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
        return { url: o.url || "", agent: o.agent || fb || DEFAULT_AGENT, headers: h, drm: o.drm || null, mediatype: o.mediatype || null, iframe: o.iframe || null };
    } catch (e) {
        return { url: d, agent: fb || DEFAULT_AGENT, headers: { ...DEFAULT_HEADERS }, drm: null, mediatype: null, iframe: null };
    }
}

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
        timeout: 15000, responseType: "arraybuffer"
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
                return { url: cur, agent, headers: { ...DEFAULT_HEADERS, ...baseH }, drm: o.drm || null, mediatype: o.mediatype || null, iframe };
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

async function stealthFetch(url, headers = {}, timeout = 12000) {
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
            httpsAgent: SSL_AGENT, responseType: "arraybuffer", timeout: 15000
        });
        return JSON.parse(decryptAES(Buffer.from(r.data).toString("utf-8"))).live || null;
    }, generalCache, 120);
}

function buildCandidates(ld) {
    const out = [];
    if (ld.url && ld.url !== "empty") out.push({ url: ld.url, agent: ld.agent || "", idx: 1 });
    if (ld.backup) {
        for (const p of ld.backup.split("-;-")) {
            const t = p.trim();
            if (!t) continue;
            const sp = t.split("--");
            const u = sp[0]?.trim() || "", a = sp[1]?.trim() || "";
            if (u && u !== "empty") out.push({ url: u, agent: a, idx: out.length + 1 });
        }
    }
    return out;
}

async function resolveOne(id, c, timeout = 8000) {
    try {
        let info;
        if (c.agent === "redirect" || c.agent === "double_redirect") info = await resolveRedirect(id, c.url);
        else info = parseDataUrl(c.url.startsWith("{") ? c.url : JSON.stringify({ url: c.url, agent: c.agent }), c.agent);
        if (!info?.url) return { success: false, error: "redirect failed" };

        const f = await stealthFetch(info.url, info.headers || DEFAULT_HEADERS, timeout);
        if (f.status !== 200) {
            if (puppeteer && !info.url.includes(".m3u8")) {
                const cap = await puppeteerCapture(info.url, info.headers || DEFAULT_HEADERS, 4000);
                if (cap?.m3u8s?.length) {
                    for (const mu of cap.m3u8s) {
                        const rr = await stealthFetch(mu, { ...info.headers, "Referer": info.url }, 10000);
                        if (rr.status === 200) {
                            const tb = Buffer.from(rr.data).toString('utf-8');
                            if (tb.trim().startsWith('#EXTM3U')) return { success: true, m3u8: tb, finalUrl: mu, headers: { ...info.headers, "Referer": info.url } };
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
                        const sr = await stealthFetch(sub, { ...info.headers, "Referer": info.url }, 10000);
                        if (sr.status === 200) {
                            const sb = Buffer.from(sr.data).toString('utf-8');
                            if (sb.trim().startsWith('#EXTM3U')) return { success: true, m3u8: sb, finalUrl: sub, headers: { ...info.headers, "Referer": info.url } };
                        }
                    }
                    break;
                }
            }
        }
        if (isM) return { success: true, m3u8: body, finalUrl: info.url, headers: info.headers };

        for (const su of extractM3u8FromHtml(body, info.url)) {
            const rr = await stealthFetch(su, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 10000);
            if (rr.status === 200) {
                const tb = Buffer.from(rr.data).toString('utf-8');
                if (tb.trim().startsWith('#EXTM3U')) return { success: true, m3u8: tb, finalUrl: su, headers: { ...info.headers, "Referer": info.url } };
            }
        }
        if (puppeteer) {
            const cap = await puppeteerCapture(info.url, info.headers || DEFAULT_HEADERS, 5000);
            if (cap?.m3u8s?.length) {
                for (const mu of cap.m3u8s) {
                    const rr = await stealthFetch(mu, { ...(info.headers || DEFAULT_HEADERS), "Referer": info.url }, 10000);
                    if (rr.status === 200) {
                        const tb = Buffer.from(rr.data).toString('utf-8');
                        if (tb.trim().startsWith('#EXTM3U')) return { success: true, m3u8: tb, finalUrl: mu, headers: { ...info.headers, "Referer": info.url } };
                    }
                }
            }
        }
        return { success: false, error: "no m3u8" };
    } catch (e) { return { success: false, error: e.message }; }
}

function encodeVariant(v) {
    return Buffer.from(JSON.stringify({ u: v.resolved.finalUrl, h: v.resolved.headers || {} })).toString('base64url');
}
function decodeVariant(d) {
    try { return JSON.parse(Buffer.from(d, 'base64url').toString('utf-8')); }
    catch (e) { return null; }
}

// 🎬 MASTER — قائمة موحدة بكل المصادر مع bitrates فريدة
app.get("/play/:id.m3u8", async (req, res) => {
    try {
        const id = req.params.id;
        const cacheKey = `master_v8_${id}`;
        let variants = generalCache.get(cacheKey);

        if (!variants) {
            const ld = await getLiveData(id);
            if (!ld) return res.status(404).type("text/plain").send("#EXTM3U\n# Channel not found");

            const candidates = buildCandidates(ld);
            if (!candidates.length) return res.status(404).type("text/plain").send("#EXTM3U\n# No URLs");

            // حل بالتوازي — timeout صارم للـ Vercel 10s limit
            const results = await Promise.all(candidates.map(async (c) => {
                const t0 = Date.now();
                const r = await Promise.race([
                    resolveOne(id, c, 6000),
                    new Promise(r2 => setTimeout(() => r2({ success: false, error: "timeout" }), 6500))
                ]);
                return { c, resolved: r, latency: Date.now() - t0 };
            }));

            // 🎯 كل المصادر (ناجحة + فاشلة) مع bitrates فريدة
            // الناجحة: bitrate حقيقي + إزاحة صغيرة
            // الفاشلة: bitrate وهمي عالٍ (ExoPlayer يتجنبها إلا إذا اختارها المستخدم)
            const success = results.filter(r => r.resolved.success).sort((a, b) => a.latency - b.latency);
            const failed = results.filter(r => !r.resolved.success);

            const all = [];
            // الناجحة بترتيب latency
            success.forEach((v, i) => {
                all.push({
                    idx: v.c.idx, resolved: v.resolved, success: true,
                    displayBw: 800000 + (i * 400000),          // 800K, 1200K, 1600K, 2000K...
                    displayRes: i === 0 ? "426x240" : i === 1 ? "640x360" : i === 2 ? "854x480" : i === 3 ? "1280x720" : "1920x1080",
                    label: `سيرفر ${v.c.idx} • ${["منخفضة", "متوسطة", "عالية", "ع.عالية", "4K"][Math.min(i, 4)]}`
                });
            });
            // الفاشلة: bitrates عالية جداً + marks
            failed.forEach((v, i) => {
                all.push({
                    idx: v.c.idx, resolved: null, success: false,
                    displayBw: 9000000 + (i * 100000),
                    displayRes: "1920x1080",
                    label: `سيرفر ${v.c.idx} ⚠️ معطل`,
                    error: v.resolved.error
                });
            });

            variants = all;
            generalCache.set(cacheKey, variants, 60);

            console.log(`[play] ${id}: ${success.length} ✅, ${failed.length} ⚠️`);
            all.forEach(v => console.log(`  ${v.success ? "✅" : "⚠️"} #${v.idx}: ${Math.round(v.displayBw/1000)}K ${v.success ? "" : "(" + v.error + ")"}`));
        }

        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        let master = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n";
        variants.forEach(v => {
            const encoded = v.success ? encodeVariant(v) : "";
            const qs = encoded ? `?d=${encoded}` : "";
            master += `#EXT-X-STREAM-INF:BANDWIDTH=${v.displayBw},RESOLUTION=${v.displayRes},NAME="${v.label}"\n`;
            master += `${srv}/play/${id}/v/${v.idx}.m3u8${qs}\n`;
        });

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "public, max-age=60");
        return res.send(master);
    } catch (e) {
        return res.status(500).type("text/plain").send(`#EXTM3U\n# Error: ${e.message}`);
    }
});

// 🎬 VARIANT — إعادة الحل تلقائياً عند انتهاء التوكن
app.get("/play/:id/v/:idx.m3u8", async (req, res) => {
    try {
        const id = req.params.id;
        const idx = parseInt(req.params.idx);
        const { d } = req.query;

        let finalUrl = null, headers = DEFAULT_HEADERS;

        // 1) من base64 (سريع)
        if (d) {
            const dec = decodeVariant(d);
            if (dec?.u) { finalUrl = dec.u; headers = dec.h || DEFAULT_HEADERS; }
        }

        // 2) جلب m3u8 (كاش 2 ثانية)
        const liveKey = `live_${id}_${idx}_${finalUrl ? Buffer.from(finalUrl).toString('base64').slice(0, 15) : "fresh"}`;
        let m3u8 = liveM3u8Cache.get(liveKey);

        if (!m3u8) {
            // جرب الجلب من الرابط الحالي
            if (finalUrl) {
                const f = await stealthFetch(finalUrl, headers, 8000);
                if (f.status === 200) {
                    const body = Buffer.from(f.data).toString('utf-8');
                    if (body.trim().startsWith('#EXTM3U')) {
                        m3u8 = body;
                        liveM3u8Cache.set(liveKey, m3u8, 2);
                    }
                }
            }

            // 3) فشل → أعد حل المصدر من الأصل (توكن جديد)
            if (!m3u8) {
                console.log(`[/v/${idx}] stale, re-resolving...`);
                const ld = await getLiveData(id);
                if (ld) {
                    const c = buildCandidates(ld).find(x => x.idx === idx);
                    if (c) {
                        const r = await resolveOne(id, c, 8000);
                        if (r.success) {
                            finalUrl = r.finalUrl;
                            headers = r.headers;
                            m3u8 = r.m3u8;
                            liveM3u8Cache.set(liveKey, m3u8, 2);
                        }
                    }
                }
            }

            if (!m3u8) {
                return res.status(502).type("text/plain").send(
                    `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n` +
                    `# المصدر ${idx} غير متاح\n# أعد المحاولة بعد قليل`
                );
            }
        }

        // 4) إعادة كتابة القطع والمفاتيح
        const baseUrl = finalUrl.substring(0, finalUrl.lastIndexOf("/") + 1);
        const referer = headers?.Referer || finalUrl;
        const ua = headers?.["User-Agent"] || DEFAULT_AGENT;
        const proto = req.headers["x-forwarded-proto"] || req.protocol;
        const srv = `${proto}://${req.get("host")}`;

        let processed = m3u8;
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

// Proxy key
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

// Proxy segment — محاولات متعددة لتجاوز حظر Cloudflare
app.get("/proxy/segment", async (req, res) => {
    try {
        const url = req.query.url, referer = req.query.referer || "", ua = req.query.ua || DEFAULT_AGENT;
        const origin = (() => { try { return new URL(referer || url).origin + "/"; } catch (e) { return ""; } })();

        const headersList = [
            { "Referer": referer, "User-Agent": ua, "Accept": "*/*" },
            { "Referer": origin, "User-Agent": ua, "Accept": "*/*" },
            { "User-Agent": ua, "Accept": "*/*" },
            { "Referer": referer, "Origin": origin, "User-Agent": ua, "Accept": "*/*", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "cross-site" }
        ];

        for (const h of headersList) {
            try {
                const r = await axios.get(url, {
                    headers: h, httpsAgent: SSL_AGENT,
                    responseType: "arraybuffer", timeout: 12000,
                    validateStatus: () => true, maxRedirects: 5, decompress: false
                });
                if (r.status === 200 || r.status === 206) {
                    res.set("Content-Type", r.headers['content-type'] || "video/mp2t");
                    res.set("Access-Control-Allow-Origin", "*");
                    res.set("Cache-Control", "no-cache");
                    return res.send(r.data);
                }
            } catch (e) {}
        }
        return res.status(502).send("segment fail");
    } catch (e) { return res.status(500).send(e.message); }
});

// باقي المسارات كما هي...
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

function randPick(a, n) { const s = [...a]; let i = s.length, m = i - n, t, j; while (i-- > m && i >= 0) { j = Math.floor((i + 1) * Math.random()); t = s[j]; s[j] = s[i]; s[i] = t; } return s.slice(m); }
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
