const express = require("express");
const axios = require("axios");
const CryptoJS = require("crypto-js");
const NodeCache = require("node-cache");
const https = require("https");
const app = express();
const PORT = process.env.PORT || 3000;

// Puppeteer اختياري (يُستخدم فقط للصفحات التي تبني m3u8 بالجافاسكربت)
let puppeteer = null;
try {
    puppeteer = require("puppeteer");
    console.log("[Puppeteer] ✅ available");
} catch (e) {
    console.log("[Puppeteer] ⚠️ not installed — static extraction only");
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ==========================================
// SSL Agent (تجاوز الشهادات)
// ==========================================
const SSL_AGENT = new https.Agent({
    rejectUnauthorized: false,
    keepAlive: true,
    servername: undefined
});

// ==========================================
// كاش ذكي (لا يخزن null)
// ==========================================
const appCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
const activeRequests = new Map();

async function fetchWithCache(cacheKey, fetchFunction, ttl) {
    if (appCache.has(cacheKey)) {
        const cached = appCache.get(cacheKey);
        if (cached !== null && cached !== undefined) return cached;
        appCache.del(cacheKey);
    }
    if (activeRequests.has(cacheKey)) return await activeRequests.get(cacheKey);

    const requestPromise = (async () => {
        try {
            const data = await fetchFunction();
            if (data !== null && data !== undefined) {
                if (ttl) appCache.set(cacheKey, data, ttl);
                else appCache.set(cacheKey, data);
            }
            return data;
        } finally {
            activeRequests.delete(cacheKey);
        }
    })();

    activeRequests.set(cacheKey, requestPromise);
    return await requestPromise;
}

// ==========================================
// AES
// ==========================================
const KEY = CryptoJS.enc.Utf8.parse("0123456789abcdef");
const IV = CryptoJS.enc.Utf8.parse("fedcba9876543210");

function encryptAES(data) {
    const encrypted = CryptoJS.AES.encrypt(data, KEY, {
        iv: IV, mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7
    });
    return encrypted.toString() + ":" + CryptoJS.enc.Base64.stringify(IV);
}

function decryptAES(encryptedText) {
    encryptedText = encryptedText.trim();
    const lastColon = encryptedText.lastIndexOf(":");
    const encryptedData = encryptedText.substring(0, lastColon);
    const ivBase64 = encryptedText.substring(lastColon + 1);
    const decrypted = CryptoJS.AES.decrypt(encryptedData, KEY, {
        iv: CryptoJS.enc.Base64.parse(ivBase64),
        mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7
    });
    return decrypted.toString(CryptoJS.enc.Utf8);
}

// ==========================================
// تحويل الروابط الوهمية
// ==========================================
function convertFakeUrlToRealUrl(fakeUrl, channelId) {
    const match = fakeUrl.match(/\.LS\.V2(.+?)\/s$/);
    if (!match) return fakeUrl;
    const extractedPart = match[1];
    let realUrl = "";
    if (extractedPart.includes("LOAD_BALANCER")) {
        const cleanId = extractedPart.replace("LOAD_BALANCER", "");
        realUrl = `{"url":"http://.LS.V2LOAD_BALANCER${cleanId}/s","data":"","acceptSSL":"1","iframe":"","headers":{}}`;
    } else if (extractedPart.includes("custom_handler")) {
        realUrl = `{"url":"${fakeUrl}","data":"","acceptSSL":"1","iframe":"","headers":{}}`;
    } else if (extractedPart.includes("daddy_")) {
        const daddyId = extractedPart.replace("daddy_", "");
        realUrl = `{"url":"https://hamis.romponalis.st/premiumtv/daddy4.php?id=${daddyId}","data":"","acceptSSL":"1","iframe":"https://daddylive.mov/embed/embed.php?id=${daddyId}&player=1&source=tv.json","headers":{"Referer":"https://dlhd.pk/","Origin":"https://dlhd.pk","Accept":"*/*","Sec-Fetch-Dest":"empty","Sec-Fetch-Mode":"cors","Sec-Fetch-Site":"cross-site"}}`;
    } else {
        realUrl = `{"url":"${fakeUrl}","data":"","acceptSSL":"1","iframe":"","headers":{}}`;
    }
    return realUrl;
}

const DEFAULT_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const DEFAULT_HEADERS = { "User-Agent": DEFAULT_AGENT };

function parseDataUrl(dataUrl, fallbackAgent) {
    try {
        const obj = JSON.parse(dataUrl);
        const streamUrl = obj.url || "";
        const agent = obj.agent || fallbackAgent || DEFAULT_AGENT;
        const mediatype = obj.mediatype || (streamUrl.includes(".mpd") ? "dash" : streamUrl.includes(".m3u8") ? "hls" : null);
        const headers = obj.headers || {};
        if (!headers["User-Agent"] && !headers["user-agent"]) headers["User-Agent"] = agent;
        return {
            url: streamUrl, agent, headers, drm: obj.drm || null,
            mediatype, iframe: obj.iframe || null, acceptSSL: obj.acceptSSL || null
        };
    } catch (e) {
        return {
            url: dataUrl, agent: fallbackAgent || DEFAULT_AGENT, headers: { ...DEFAULT_HEADERS },
            drm: null, mediatype: null, iframe: null, acceptSSL: null
        };
    }
}

function createServerObject(serverName, url, agent, headers, drm, mediatype) {
    return {
        server_name: serverName, url: url || "", agent: agent || DEFAULT_AGENT,
        drm: drm || null,
        headers: (headers && Object.keys(headers).length > 0) ? headers : { ...DEFAULT_HEADERS },
        mediatype: mediatype || null
    };
}

// ==========================================
// 📡 fetch مع تجربة عدة Referers تلقائياً (يحل 403)
// ==========================================
async function fetchWithRetries(url, baseHeaders = {}, extraReferers = []) {
    const variations = [];
    let origin = "";
    try { origin = new URL(url).origin; } catch (e) {}

    // 1) origin + referer
    if (origin) {
        variations.push({ ...baseHeaders, "Referer": origin + "/", "Origin": origin });
    }
    // 2) base headers فقط (قد تحتوي Referer صحيح مسبقاً)
    variations.push({ ...baseHeaders });
    // 3) referers إضافية (من الاستدعاء)
    for (const r of extraReferers) {
        variations.push({ ...baseHeaders, "Referer": r, "Origin": origin || "" });
    }
    // 4) referers عامة
    variations.push({ ...baseHeaders, "Referer": "https://www.google.com/" });
    variations.push({ ...baseHeaders, "Referer": "https://www.youtube.com/" });
    // 5) بدون referer تماماً (بعض السيرفرات تحظر مع referer)
    const noRef = { ...baseHeaders };
    delete noRef["Referer"];
    delete noRef["referer"];
    delete noRef["Origin"];
    variations.push(noRef);

    let lastError = "unknown";
    for (let i = 0; i < variations.length; i++) {
        try {
            const res = await axios.get(url, {
                headers: variations[i],
                timeout: 15000,
                httpsAgent: SSL_AGENT,
                maxRedirects: 10,
                validateStatus: () => true,
                responseType: "arraybuffer",
                decompress: true
            });
            if (res.status === 200) {
                return {
                    status: 200,
                    data: res.data,
                    contentType: (res.headers['content-type'] || '').toLowerCase(),
                    headers: variations[i],
                    usedVariation: i + 1
                };
            }
            lastError = `HTTP ${res.status}`;
        } catch (e) {
            lastError = e.message;
        }
    }
    return { status: 0, error: lastError };
}

// ==========================================
// 📡 sendRequest للـ redirect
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
    const encryptedResponse = Buffer.from(response.data).toString("utf-8");
    const decryptedResponse = decryptAES(encryptedResponse);
    return { encrypted_response: encryptedResponse, decrypted_response: JSON.parse(decryptedResponse) };
}

async function resolveRedirectUrl(channelId, fakeUrl) {
    let currentUrl = fakeUrl; let currentAgent = "redirect"; let encryptedRawData = "";
    let maxSteps = 5; let lastParsedData = null;

    while (maxSteps > 0) {
        maxSteps--;
        let urlToSend = currentUrl;
        if (currentUrl.includes(".LS.V2") && currentUrl.endsWith("/s")) {
            urlToSend = convertFakeUrlToRealUrl(currentUrl, channelId);
        }
        let endpoint = (currentAgent === "double_redirect") ? "getLiveByDoubleRedirect" : "getLiveByRedirect";
        const result = await sendRequest(channelId, urlToSend, currentAgent, encryptedRawData, endpoint);
        const data = result.decrypted_response.data;
        if (!data || !data.url) return null;
        const newAgent = data.agent || "stop";
        const parsed = parseDataUrl(data.url, null);
        lastParsedData = parsed;

        if (newAgent === "advanced" || newAgent === "stop") {
            if (parsed.url && parsed.url.includes(".LS.V2")) {
                if (result.encrypted_response && !encryptedRawData) {
                    encryptedRawData = result.encrypted_response.trim();
                    currentUrl = data.url; currentAgent = "double_redirect"; continue;
                }
                break;
            }
            if (parsed.url && (parsed.url.includes(".m3u8") || parsed.url.includes(".mpd"))) { return parsed; }
            if (parsed.url && parsed.url.startsWith("http")) {
                return parsed;
            }
            if (result.encrypted_response && !encryptedRawData) {
                encryptedRawData = result.encrypted_response.trim(); currentUrl = data.url; currentAgent = "double_redirect"; continue;
            }
            break;
        }
        if (newAgent === "redirect" || newAgent === "double_redirect") {
            currentUrl = data.url; currentAgent = newAgent; encryptedRawData = ""; continue;
        }
        break;
    }
    if (lastParsedData && lastParsedData.url && lastParsedData.url.startsWith("http")) { return lastParsedData; }
    return null;
}

async function processServer(id_live, serverName, urlData, agentData) {
    if (urlData && urlData.startsWith("{")) {
        let parsed;
        try {
            const obj = JSON.parse(urlData);
            parsed = { url: obj.url || "", agent: obj.agent || agentData, headers: obj.headers || {}, drm: obj.drm || null, mediatype: obj.mediatype || null };
        } catch(e) { parsed = { url: urlData, agent: agentData, headers: {}, drm: null, mediatype: null }; }

        const isRedirect = (parsed.agent === "redirect" || agentData === "redirect");
        if (isRedirect && parsed.url) {
            const resolved = await resolveRedirectUrl(id_live, parsed.url);
            if (resolved && resolved.url && (resolved.url.includes(".m3u8") || resolved.url.includes(".mpd"))) { return createServerObject(serverName + " ", resolved.url, resolved.agent, resolved.headers, resolved.drm || parsed.drm, resolved.mediatype); }
            else if (resolved && resolved.url) { return createServerObject(serverName + " ⚠️", resolved.url, resolved.agent, resolved.headers, resolved.drm || parsed.drm, resolved.mediatype); }
            else { return createServerObject(serverName + "", parsed.url, parsed.agent, parsed.headers, parsed.drm, parsed.mediatype); }
        } else { return createServerObject(serverName, parsed.url, parsed.agent, parsed.headers, parsed.drm, parsed.mediatype); }
    }
    const isRedirect = (agentData === "redirect");
    if (isRedirect) {
        const resolved = await resolveRedirectUrl(id_live, urlData);
        if (resolved && resolved.url && (resolved.url.includes(".m3u8") || resolved.url.includes(".mpd"))) { return createServerObject(serverName + "", resolved.url, resolved.agent, resolved.headers, resolved.drm, resolved.mediatype); }
        else if (resolved && resolved.url) { return createServerObject(serverName + " ", resolved.url, resolved.agent || DEFAULT_AGENT, resolved.headers || DEFAULT_HEADERS, resolved.drm, resolved.mediatype); }
        else { return createServerObject(serverName + " ", "", DEFAULT_AGENT, DEFAULT_HEADERS, null, null); }
    }
    return createServerObject(serverName, urlData, agentData, {}, null, null);
}

// ==========================================
// 🔍 استخراج m3u8 من HTML (ثابت)
// ==========================================
function extractM3u8Static(html, baseUrl) {
    const candidates = new Set();

    // .m3u8 صريح
    for (const m of html.matchAll(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/gi)) {
        candidates.add(m[1]);
    }

    // إعدادات JS/JSON
    const patterns = [
        /(?:url|source|file|src|stream|playlist|hls|video|m3u8)\s*[:=]\s*["']([^"']+)["']/gi,
        /["'](https?:\/\/[^\s"'<>]+\.(?:png|jpg|jpeg|gif|webp|php|html|ts|txt|mp4))[^\s"'<>]*["']/gi,
        /["'](https?:\/\/[^\s"'<>]*\/(?:live|stream|hls|play|m3u|index|manifest|master)[^\s"'<>]*)["']/gi
    ];
    for (const pat of patterns) {
        for (const m of html.matchAll(pat)) {
            let u = m[1] || m[0];
            try { u = new URL(u, baseUrl).href; } catch (e) { continue; }
            candidates.add(u);
        }
    }

    // atob base64
    for (const m of html.matchAll(/atob\s*\(\s*['"]([A-Za-z0-9+/=]{20,})['"]\s*\)/g)) {
        try {
            const d = Buffer.from(m[1], 'base64').toString('utf-8');
            if (d.startsWith('http')) candidates.add(d);
        } catch (e) {}
    }

    // مسارات نسبية
    for (const m of html.matchAll(/["'](\/[^"'\s<>]+\.m3u8[^"'\s<>]*)["']/gi)) {
        try { candidates.add(new URL(m[1], baseUrl).href); } catch (e) {}
    }

    return [...candidates];
}

// ==========================================
// 🔍 استخراج m3u8 من HTML (ديناميكي عبر Puppeteer)
// ==========================================
async function extractM3u8Puppeteer(pageUrl, headers = {}) {
    if (!puppeteer) return null;
    let browser;
    try {
        browser = await puppeteer.launch({
            headless: "new",
            args: ["--no-sandbox", "--disable-setuid-sandbox", "--ignore-certificate-errors", "--disable-dev-shm-usage"]
        });
        const page = await browser.newPage();
        if (headers["User-Agent"]) await page.setUserAgent(headers["User-Agent"]);
        if (headers["Referer"]) await page.setExtraHTTPHeaders({ "Referer": headers["Referer"] });

        let m3u8Url = null;
        page.on("request", (req) => {
            const u = req.url();
            if (u.includes(".m3u8") && !m3u8Url) m3u8Url = u;
        });
        page.on("response", async (res) => {
            if (m3u8Url) return;
            const u = res.url();
            const ct = (res.headers()['content-type'] || '').toLowerCase();
            if (ct.includes('mpegurl') || u.includes('.m3u8')) {
                m3u8Url = u;
            }
        });

        await page.goto(pageUrl, { waitUntil: "networkidle2", timeout: 25000 }).catch(() => {});
        // انتظار إضافي لاكتشاف الطلبات الديناميكية
        await new Promise(r => setTimeout(r, 6000));
        return m3u8Url;
    } catch (e) {
        console.log("[Puppeteer] error:", e.message);
        return null;
    } finally {
        if (browser) await browser.close().catch(() => {});
    }
}

// ==========================================
// 🎯 حل قناة إلى m3u8 حقيقي (المحرك الرئيسي)
// ==========================================
async function resolveChannelToM3u8(id_live) {
    // 1) جلب liveData
    const liveData = await fetchWithCache(`livedata_v2_${id_live}`, async () => {
        const postData = {
            "user_id": "_82668_1785761367217_notloggedin.com_dramalive3",
            "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
            "device_api": "28", "version_name": "187", "language": "ar",
            "timezone": "Europe/Istanbul", "device_type": "phone",
            "KEY_ACTIVATED_TYPE": "232425", "store": "direct",
            "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
            "type": "tv", "id_live": id_live, "id": id_live, "live_id": id_live, "channel_id": id_live
        };
        const encryptedBody = encryptAES(JSON.stringify(postData));
        const streamRes = await axios.post(
            "http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveAllStreamsById",
            encryptedBody,
            {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)" },
                httpsAgent: SSL_AGENT, responseType: "arraybuffer", timeout: 15000
            }
        );
        const decrypted = JSON.parse(decryptAES(Buffer.from(streamRes.data).toString("utf-8")));
        return decrypted.live || null;
    }, 120);

    if (!liveData) return { success: false, error: "Channel not found in API" };

    // 2) بناء المرشحين
    const candidates = [];
    if (liveData.url && liveData.url !== "empty") {
        candidates.push({ url: liveData.url, agent: liveData.agent || "", index: 1 });
    }
    if (liveData.backup) {
        const parts = liveData.backup.split("-;-");
        for (const part of parts) {
            const trimmed = part.trim();
            if (!trimmed) continue;
            const subParts = trimmed.split("--");
            const linkData = subParts[0]?.trim() || "";
            const agentData = subParts[1]?.trim() || "";
            if (linkData && linkData !== "empty") {
                candidates.push({ url: linkData, agent: agentData, index: candidates.length + 1 });
            }
        }
    }
    if (candidates.length === 0) return { success: false, error: "No URLs in main or backup" };

    // 3) تجربة كل مرشح
    const attempts = [];
    for (const c of candidates) {
        const attempt = { index: c.index, url: c.url.substring(0, 100), agent: c.agent };

        try {
            // أ) حل redirect إن لزم
            let resolvedInfo = null;
            if (c.agent === "redirect" || c.agent === "double_redirect") {
                resolvedInfo = await resolveRedirectUrl(id_live, c.url);
            } else {
                resolvedInfo = parseDataUrl(
                    c.url.startsWith("{") ? c.url : JSON.stringify({ url: c.url, agent: c.agent }),
                    c.agent
                );
            }

            if (!resolvedInfo || !resolvedInfo.url) {
                attempt.error = "redirect resolution failed";
                attempts.push(attempt);
                continue;
            }
            attempt.resolvedUrl = resolvedInfo.url.substring(0, 120);

            // ب) جلب مع تجربة عدة Referers
            const extraRefs = [];
            if (resolvedInfo.iframe && resolvedInfo.iframe !== resolvedInfo.url) extraRefs.push(resolvedInfo.iframe);
            const fetched = await fetchWithRetries(resolvedInfo.url, resolvedInfo.headers || DEFAULT_HEADERS, extraRefs);

            if (fetched.status !== 200) {
                attempt.error = `fetch failed: ${fetched.error || fetched.status}`;
                attempts.push(attempt);
                continue;
            }

            // ج) هل هو m3u8؟
            const bodyStr = Buffer.from(fetched.data).toString('utf-8');
            const isM3u8 = bodyStr.trim().startsWith('#EXTM3U') ||
                          fetched.contentType.includes('mpegurl') || fetched.contentType.includes('m3u8');

            if (isM3u8) {
                console.log(`[/play] ✅ candidate ${c.index} direct m3u8`);
                return {
                    success: true,
                    m3u8: bodyStr,
                    finalUrl: resolvedInfo.url,
                    headers: fetched.headers,
                    sourceIndex: c.index
                };
            }

            // د) ليس m3u8 → HTML؟ جرّب استخراج ثابت
            attempt.contentType = fetched.contentType;
            const staticCandidates = extractM3u8Static(bodyStr, resolvedInfo.url);

            for (const candidateUrl of staticCandidates) {
                const testRes = await fetchWithRetries(
                    candidateUrl,
                    { ...(resolvedInfo.headers || DEFAULT_HEADERS), "Referer": resolvedInfo.url },
                    [resolvedInfo.url]
                );
                if (testRes.status === 200) {
                    const testBody = Buffer.from(testRes.data).toString('utf-8');
                    if (testBody.trim().startsWith('#EXTM3U') ||
                        testRes.contentType.includes('mpegurl') ||
                        testRes.contentType.includes('m3u8')) {
                        console.log(`[/play] ✅ candidate ${c.index} → static extract ${candidateUrl.substring(0, 60)}`);
                        return {
                            success: true,
                            m3u8: testBody,
                            finalUrl: candidateUrl,
                            headers: { ...testRes.headers, "Referer": resolvedInfo.url },
                            sourceIndex: c.index
                        };
                    }
                }
            }

            // هـ) جرّب Puppeteer (يحتاج تثبيت puppeteer)
            if (puppeteer) {
                console.log(`[/play]   candidate ${c.index}: static failed, trying puppeteer...`);
                const puppUrl = await extractM3u8Puppeteer(resolvedInfo.url, resolvedInfo.headers || DEFAULT_HEADERS);
                if (puppUrl) {
                    const puppRes = await fetchWithRetries(
                        puppUrl,
                        { ...(resolvedInfo.headers || DEFAULT_HEADERS), "Referer": resolvedInfo.url },
                        [resolvedInfo.url]
                    );
                    if (puppRes.status === 200) {
                        const puppBody = Buffer.from(puppRes.data).toString('utf-8');
                        if (puppBody.trim().startsWith('#EXTM3U')) {
                            console.log(`[/play] ✅ candidate ${c.index} → puppeteer extract`);
                            return {
                                success: true,
                                m3u8: puppBody,
                                finalUrl: puppUrl,
                                headers: { ...puppRes.headers, "Referer": resolvedInfo.url },
                                sourceIndex: c.index
                            };
                        }
                    }
                }
            }

            attempt.error = `no m3u8 found (ct=${fetched.contentType})`;
            attempts.push(attempt);
        } catch (e) {
            attempt.error = "exception: " + e.message;
            attempts.push(attempt);
        }
    }

    return { success: false, error: `All ${candidates.length} candidates failed`, attempts };
}

// ==========================================
// 🎬 /play — نقطة الدخول الرئيسية
// ==========================================
app.get("/play/:id.m3u8", async (req, res) => {
    try {
        const id_live = req.params.id;

        // كاش لمدة 60 ثانية فقط (حتى يتبدل المصدر تلقائياً إذا مات)
        const cacheKey = `play_resolved_v3_${id_live}`;
        let result = appCache.get(cacheKey);

        if (!result) {
            result = await resolveChannelToM3u8(id_live);
            if (result.success) {
                appCache.set(cacheKey, result, 60); // 60 ثانية فقط
            }
        }

        if (!result.success) {
            const summary = (result.attempts || [])
                .map(a => `# [${a.index}] ${a.url} → ${a.error}`)
                .join("\n");
            return res.status(502).type("text/plain").send(
                `#EXTM3U\n# ${result.error}\n${summary}`
            );
        }

        // إعادة كتابة المفاتيح والقطع عبر proxy (مع الهيدرات الصحيحة)
        const baseUrl = result.finalUrl.substring(0, result.finalUrl.lastIndexOf("/") + 1);
        const referer = result.headers.Referer || result.finalUrl;
        const userAgent = result.headers["User-Agent"] || DEFAULT_AGENT;
        const protocol = req.headers["x-forwarded-proto"] || req.protocol;
        const host = req.get("host");
        const serverBase = `${protocol}://${host}`;

        let m3u8 = result.m3u8;

        // المفاتيح
        m3u8 = m3u8.replace(
            /#EXT-X-KEY:([^,\n]+)(?:,URI="([^"]+)")?/g,
            (match, method, keyUrl) => {
                if (!keyUrl) return match;
                const fullKeyUrl = keyUrl.startsWith("http") ? keyUrl : baseUrl + keyUrl;
                const proxyKeyUrl = `${serverBase}/proxy/key?url=${encodeURIComponent(fullKeyUrl)}&referer=${encodeURIComponent(referer)}&ua=${encodeURIComponent(userAgent)}`;
                return match.replace(keyUrl, proxyKeyUrl);
            }
        );

        // القطع
        m3u8 = m3u8.split("\n").map(line => {
            const trimmed = line.trim();
            if (trimmed && !trimmed.startsWith("#")) {
                const fullUrl = trimmed.startsWith("http") ? trimmed : baseUrl + trimmed;
                return `${serverBase}/proxy/segment?url=${encodeURIComponent(fullUrl)}&referer=${encodeURIComponent(referer)}&ua=${encodeURIComponent(userAgent)}`;
            }
            return line;
        }).join("\n");

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Access-Control-Allow-Origin", "*");
        return res.send(m3u8);

    } catch (error) {
        console.error("[/play] Outer:", error.message);
        return res.status(500).type("text/plain").send(`#EXTM3U\n# Unexpected Error: ${error.message}`);
    }
});

// ==========================================
// 🔑 Proxy للمفتاح
// ==========================================
app.get("/proxy/key", async (req, res) => {
    try {
        const keyUrl = req.query.url;
        const referer = req.query.referer || "";
        const ua = req.query.ua || DEFAULT_AGENT;
        const keyRes = await axios.get(keyUrl, {
            headers: { "Referer": referer, "User-Agent": ua, "Accept": "*/*" },
            httpsAgent: SSL_AGENT, responseType: "arraybuffer", timeout: 15000
        });
        res.set("Content-Type", "application/octet-stream");
        res.set("Access-Control-Allow-Origin", "*");
        return res.send(keyRes.data);
    } catch (e) { return res.status(500).send("key fetch failed: " + e.message); }
});

// ==========================================
// 📦 Proxy للقطع
// ==========================================
app.get("/proxy/segment", async (req, res) => {
    try {
        const segUrl = req.query.url;
        const referer = req.query.referer || "";
        const ua = req.query.ua || DEFAULT_AGENT;
        const segRes = await axios.get(segUrl, {
            headers: { "Referer": referer, "User-Agent": ua, "Accept": "*/*" },
            httpsAgent: SSL_AGENT, responseType: "arraybuffer", timeout: 20000
        });
        const ct = segRes.headers['content-type'] || 'video/mp2t';
        res.set("Content-Type", ct);
        res.set("Access-Control-Allow-Origin", "*");
        return res.send(segRes.data);
    } catch (e) { return res.status(500).send("segment fetch failed: " + e.message); }
});

// ==========================================
// 1. القنوات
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
                "appCount": "{\"adsFailed\":73,\"adsLoaded\":56,\"adsShowed\":17,\"runCount\":8}",
                "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": topic
            };
            const encryptedBody = encryptAES(JSON.stringify(postData));
            const response = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", encryptedBody, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com", "Connection": "Keep-Alive" },
                timeout: 30000
            });
            const jsonResponse = JSON.parse(decryptAES(response.data));
            let rawChannels = Array.isArray(jsonResponse) ? jsonResponse : (jsonResponse.channels || jsonResponse.live || []);
            return rawChannels.map(ch => ({
                type: ch.type || "tv", id_live: ch.id_live || "", name: ch.name || "",
                url: ch.url || "", agent: ch.agent || "", backup: ch.backup || "",
                img_url: ch.img_url || "", id_topic: ch.id_topic || topic
            }));
        });
        res.json(data);
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

app.get("/stream", async (req, res) => {
    try {
        const id_live = req.query.id_live;
        if (!id_live) return res.status(400).json({ error: true, message: "يرجى إرسال id_live" });
        const data = await fetchWithCache(`stream_full_array_${id_live}`, async () => {
            const postData = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                "isPremium": false, "isCoupon_active": false, "hideAds": false,
                "appCount": "{\"adsFailed\":468,\"adsLoaded\":240,\"adsShowed\":116,\"runCount\":54}",
                "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                "type": "tv", "id_live": id_live, "id": id_live, "live_id": id_live, "channel_id": id_live
            };
            const encryptedBody = encryptAES(JSON.stringify(postData));
            const response = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveAllStreamsById", encryptedBody, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com", "Connection": "Keep-Alive" },
                timeout: 15000, responseType: "arraybuffer"
            });
            const decryptedResponse = decryptAES(Buffer.from(response.data).toString("utf-8"));
            const rawJson = JSON.parse(decryptedResponse);
            const liveData = rawJson.live || {};
            let rawStreams = [];
            if (liveData.url && liveData.url !== "empty") rawStreams.push({ url: liveData.url, agent: liveData.agent || "" });
            if (liveData.backup) {
                const backupParts = liveData.backup.split("-;-");
                for (const part of backupParts) {
                    const trimmedPart = part.trim();
                    if (!trimmedPart) continue;
                    const subParts = trimmedPart.split("--");
                    const linkData = subParts[0] ? subParts[0].trim() : "";
                    const agentData = subParts[1] ? subParts[1].trim() : "";
                    if (linkData && linkData !== "empty") rawStreams.push({ url: linkData, agent: agentData });
                }
            }
            let finalStreamsArray = [];
            let serverCounter = 1;
            for (const item of rawStreams) {
                let innerUrlString = item.url;
                if (!innerUrlString.startsWith("{")) {
                    innerUrlString = JSON.stringify({ "url": item.url, "agent": item.agent || DEFAULT_AGENT, "acceptSSL": "1", "headers": { "User-Agent": item.agent || DEFAULT_AGENT } });
                }
                finalStreamsArray.push({
                    "result": 0,
                    "message": { "en": "operation succeeded", "ar": "تمت العملية بنجاح" },
                    "data": { "url": innerUrlString, "agent": "advanced", "name": `سيرفر ${serverCounter}` },
                    "name": `سيرفر ${serverCounter}`
                });
                serverCounter++;
            }
            return finalStreamsArray;
        });
        res.json(data);
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

app.get('/', (req, res) => { res.json([]); });

// ==========================================
// البحث
// ==========================================
function getRandomChannels(arr, num) {
    const shuffled = [...arr];
    let i = arr.length; let min = i - num; let temp, index;
    while (i-- > min && i >= 0) {
        index = Math.floor((i + 1) * Math.random());
        temp = shuffled[index]; shuffled[index] = shuffled[i]; shuffled[i] = temp;
    }
    return shuffled.slice(min);
}

function chunkArray(array, size) {
    const result = [];
    for (let i = 0; i < array.length; i += size) result.push(array.slice(i, i + size));
    return result;
}

app.get("/search", async (req, res) => {
    try {
        const query = req.query.q ? req.query.q.trim() : "";
        const allChannels = await fetchWithCache(`search_all_channels`, async () => {
            let aggregatedChannels = [];
            const batches = chunkArray(allTopics, 5);
            for (const batch of batches) {
                const batchPromises = batch.map(topicObj => {
                    const topic = topicObj.id_topic;
                    return fetchWithCache(`channels_${topic}`, async () => {
                        const postData = {
                            "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                            "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                            "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                            "isPremium": false, "isCoupon_active": false, "hideAds": false,
                            "appCount": "{\"adsFailed\":73,\"adsLoaded\":56,\"adsShowed\":17,\"runCount\":8}",
                            "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": topic
                        };
                        const encryptedBody = encryptAES(JSON.stringify(postData));
                        const response = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", encryptedBody, {
                            headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com", "Connection": "Keep-Alive" },
                            timeout: 15000
                        });
                        const jsonResponse = JSON.parse(decryptAES(response.data));
                        let rawChannels = Array.isArray(jsonResponse) ? jsonResponse : (jsonResponse.channels || jsonResponse.live || []);
                        return rawChannels.map(ch => ({
                            type: ch.type || "tv", id_live: ch.id_live || "", name: ch.name || "",
                            url: ch.url || "", agent: ch.agent || "", backup: ch.backup || "",
                            img_url: ch.img_url || "", id_topic: ch.id_topic || topic
                        }));
                    }).catch(() => []);
                });
                const batchResults = await Promise.all(batchPromises);
                aggregatedChannels.push(...batchResults.flat());
            }
            return aggregatedChannels;
        });
        if (!query) return res.json(getRandomChannels(allChannels, Math.min(100, allChannels.length)));
        const lowerQuery = query.toLowerCase();
        res.json(allChannels.filter(ch => ch.name && ch.name.toLowerCase().includes(lowerQuery)));
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

// ==========================================
// آخر المسارات
// ==========================================
app.post("/get-redirect-data", async (req, res) => {
    try {
        const id_live = req.body.id_live; let url = req.body.url; const agent = req.body.agent || "redirect";
        if (!id_live) return res.status(400).json({ error: true, message: "يرجى إرسال id_live في الـ Body" });
        const data = await fetchWithCache(`redirect_post_${id_live}_${url || 'nourl'}`, async () => {
            if (!url) {
                const streamsPostData = {
                    "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                    "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul", "device_type": "phone",
                    "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                    "type": "tv", "id_live": id_live, "id": id_live, "live_id": id_live, "channel_id": id_live
                };
                const encryptedStreamBody = encryptAES(JSON.stringify(streamsPostData));
                const streamRes = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveAllStreamsById", encryptedStreamBody, {
                    headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com", "Connection": "Keep-Alive" },
                    responseType: "arraybuffer", timeout: 15000
                });
                url = JSON.parse(decryptAES(Buffer.from(streamRes.data).toString("utf-8"))).live?.url;
                if (!url || url === "empty") throw new Error("لم يتم العثور على رابط أساسي");
            }
            let result = await sendRequest(id_live, url, agent, "", "getLiveByRedirect");
            return result.decrypted_response;
        });
        res.json(data);
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

app.get("/get-redirect-data", async (req, res) => {
    try {
        const id_live = req.query.id_live;
        if (!id_live) return res.status(400).json({ error: true, message: "يرجى إرسال id_live" });
        const data = await fetchWithCache(`redirect_get_${id_live}`, async () => {
            const streamsPostData = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul", "device_type": "phone",
                "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                "type": "tv", "id_live": id_live, "id": id_live, "live_id": id_live, "channel_id": id_live
            };
            const encryptedStreamBody = encryptAES(JSON.stringify(streamsPostData));
            const streamRes = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveAllStreamsById", encryptedStreamBody, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com", "Connection": "Keep-Alive" },
                responseType: "arraybuffer", timeout: 15000
            });
            const url = JSON.parse(decryptAES(Buffer.from(streamRes.data).toString("utf-8"))).live?.url;
            if (!url || url === "empty") throw new Error("لم يتم العثور على رابط أساسي");
            const result = await sendRequest(id_live, url, "redirect", "", "getLiveByRedirect");
            return result.decrypted_response;
        });
        res.json(data);
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

app.get("/mach", async (req, res) => {
    try {
        const data = await fetchWithCache(`matches_data`, async () => {
            const postData = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul", "device_type": "phone",
                "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                "type": "tv"
            };
            const encryptedBody = encryptAES(JSON.stringify(postData));
            const response = await axios.post("http://sport.1spbgmu.com/sport/getMatches", encryptedBody, {
                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "sport.1spbgmu.com", "Connection": "Keep-Alive" },
                timeout: 30000, responseType: "arraybuffer"
            });
            const jsonResponse = JSON.parse(decryptAES(Buffer.from(response.data).toString("utf-8")));
            let rawMatches = Array.isArray(jsonResponse) ? jsonResponse : (jsonResponse.matches || jsonResponse.data || []);
            return rawMatches.map(m => {
                let matchTime = ""; let matchStatus = "لم تبدأ"; let dateVal = m.date || "";
                if (dateVal.includes("انتهت")) { matchStatus = "انتهت"; matchTime = "انتهت"; }
                else {
                    const tm = dateVal.match(/\d{2}:\d{2}/);
                    matchTime = tm ? tm[0] : dateVal;
                }
                return {
                    title: m.title || "", league: m.topic || "", team1: m.firstTeam || "", team2: m.secondtTeam || "",
                    team1_logo: m.firstTeamImage || "", team2_logo: m.secondtTeamImage || "", time: matchTime,
                    date: dateVal, status: matchStatus, score: m.firstTeamScore || "", channel: m.channel || "", id_live: m.channel || ""
                };
            });
        });
        res.json(data);
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

app.all("/resolve", async (req, res) => {
    try {
        const targetUrl = req.query.url || req.body.url;
        const channelId = req.query.id_live || req.body.id_live || "test";
        if (!targetUrl) return res.status(400).json({ error: true, message: "يرجى إرسال url" });
        const result = await resolveRedirectUrl(channelId, targetUrl);
        res.json(result ? { success: true, ...result } : { error: true, message: "فشل" });
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

const allTopics = [
    {"id_topic":"hot_now","name_topic":"الأكثر مشاهدة","img_url_topic":"http://logo.twoapistack.work/img/topics/hot_now.png","code":""},
    {"id_topic":"arabic_sport","name_topic":"رياضة","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_basketball_red.png","code":""},
    {"id_topic":"ar_1","name_topic":"ترفيه عربي","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_featured_ar.png","code":""},
    {"id_topic":"ar_2","name_topic":"أخبار","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_newspaper.png","code":""},
    {"id_topic":"ar_3","name_topic":"أطفال","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_kids.jpg","code":""},
    {"id_topic":"ar_5","name_topic":"وثائقي","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_documantry.png","code":""},
    {"id_topic":"ar_6","name_topic":"ديني","img_url_topic":"http://logo.twoapistack.work/img/topics/ic__mosque.png","code":""},
    {"id_topic":"ar_7","name_topic":"أفلام","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_film.png","code":""},
    {"id_topic":"ar_8","name_topic":"موسيقى","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_music.jpg","code":""},
    {"id_topic":"art","name_topic":"ART","img_url_topic":"http://logo.twoapistack.work/img/topics/art.png","code":""},
    {"id_topic":"osn","name_topic":"OSN","img_url_topic":"http://logo.twoapistack.work/img/topics/osn_logo.png","code":""},
    {"id_topic":"netflix","name_topic":"NETFLIX","img_url_topic":"http://logo.twoapistack.work/img/topics/netflix.jpg","code":""},
    {"id_topic":"mbc","name_topic":"MBC","img_url_topic":"http://logo.twoapistack.work/img/topics/mpc.jpg","code":""},
    {"id_topic":"rotana","name_topic":"روتانا","img_url_topic":"http://logo.twoapistack.work/img/topics/rotana.jpg","code":""},
    {"id_topic":"cook","name_topic":"الطبخ","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_chef.png","code":""},
    {"id_topic":"weyyak","name_topic":"وياك","img_url_topic":"http://logo.twoapistack.work/img/topics/weyyak.jpg","code":""},
    {"id_topic":"bein_entir","name_topic":"بي ان ترفيه","img_url_topic":"http://logo.twoapistack.work/img/topics/bein_enter.jpg","code":""},
    {"id_topic":"bein_sport","name_topic":"بي ان سبورت","img_url_topic":"http://logo.twoapistack.work/img/topics/bein_sport.png","code":""},
    {"id_topic":"science","name_topic":"علوم","img_url_topic":"http://logo.twoapistack.work/img/topics/science.png","code":""},
    {"id_topic":"anime","name_topic":"انيمي","img_url_topic":"http://logo.twoapistack.work/img/topics/anime.jpg","code":""},
    {"id_topic":"963","name_topic":"سوريا","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_sy.png","code":"sy"},
    {"id_topic":"961","name_topic":"لبنان","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_lb.png","code":"lb"},
    {"id_topic":"966","name_topic":"السعودية","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_sa.png","code":"sa"},
    {"id_topic":"20","name_topic":"مصر","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_eg.png","code":"eg"},
    {"id_topic":"971","name_topic":"الإمارات العربية المتحدة","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_ae.png","code":"ae"},
    {"id_topic":"962","name_topic":"الأردن","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_jo.png","code":"jo"},
    {"id_topic":"974","name_topic":"قطر","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_qa.png","code":"qa"},
    {"id_topic":"964","name_topic":"العراق","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_iq.png","code":"iq"},
    {"id_topic":"965","name_topic":"الكويت","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_kw.png","code":"kw"},
    {"id_topic":"968","name_topic":"عُمان","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_om.png","code":"om"},
    {"id_topic":"967","name_topic":"اليمن","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_ye.png","code":"ye"},
    {"id_topic":"973","name_topic":"البحرين","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_bh.png","code":"bh"},
    {"id_topic":"970","name_topic":"فلسطين","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_ps.png","code":"ps"},
    {"id_topic":"249","name_topic":"السودان","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_sd.png","code":""},
    {"id_topic":"216","name_topic":"تونس","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_tn.png","code":""},
    {"id_topic":"212","name_topic":"المغرب","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_ma.png","code":""},
    {"id_topic":"213","name_topic":"الجزائر","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_dz.png","code":""},
    {"id_topic":"218","name_topic":"ليبيا","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_ly.png","code":""},
    {"id_topic":"252","name_topic":"الصومال","img_url_topic":"http://logo.twoapistack.work/img/topics/ic_flag_so.png","code":""}
];

app.get("/get-all-topics", (req, res) => { res.json(allTopics); });

// ==========================================
// 📋 playlist
// ==========================================
app.get("/playlist.m3u", async (req, res) => {
    try {
        const protocol = req.headers["x-forwarded-proto"] || req.protocol;
        const host = req.get("host");
        const serverBase = `${protocol}://${host}`;
        const selectedTopics = ["arabic_sport", "bein_sport", "ar_1", "ar_2", "ar_3"];
        let m3uLines = ["#EXTM3U"];
        for (const topicId of selectedTopics) {
            const topicObj = allTopics.find(t => t.id_topic === topicId);
            const groupName = topicObj ? topicObj.name_topic : topicId;
            const channels = await fetchWithCache(`channels_${topicId}`, async () => {
                const postData = {
                    "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                    "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                    "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                    "isPremium": false, "isCoupon_active": false, "hideAds": false,
                    "appCount": "{\"adsFailed\":73,\"adsLoaded\":56,\"adsShowed\":17,\"runCount\":8}",
                    "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/", "type": "tv", "topic": topicId
                };
                const encryptedBody = encryptAES(JSON.stringify(postData));
                const response = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", encryptedBody, {
                    headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "live.1spbgmu.com", "Connection": "Keep-Alive" },
                    timeout: 15000
                });
                const jsonRes = JSON.parse(decryptAES(response.data));
                return Array.isArray(jsonRes) ? jsonRes : (jsonRes.channels || jsonRes.live || []);
            }).catch(() => []);
            for (const ch of channels) {
                if (!ch.id_live) continue;
                m3uLines.push(`#EXTINF:-1 tvg-id="${ch.id_live}" tvg-logo="${ch.img_url || ""}" group-title="${groupName}",${ch.name}`);
                m3uLines.push(`${serverBase}/play/${ch.id_live}.m3u8`);
            }
        }
        res.setHeader("Content-Type", "audio/x-mpegurl; charset=utf-8");
        return res.send(m3uLines.join("\n"));
    } catch (error) {
        return res.status(500).send("#EXTM3U\n# Error generating playlist");
    }
});

module.exports = app;
