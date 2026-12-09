const express = require("express");
const axios = require("axios");
const CryptoJS = require("crypto-js");
const NodeCache = require("node-cache");
const https = require("https");
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ==========================================
// 🆕 SSL Agent متسامح مع الشهادات (تجاوز فحص SSL)
// ==========================================
const SSL_AGENT = new https.Agent({
    rejectUnauthorized: false,
    keepAlive: true,
    servername: undefined
});

// ==========================================
// 🆕 نظام الكاش الذكي (لا يخزّن null)
// ==========================================
const appCache = new NodeCache({ stdTTL: 300, checkperiod: 60 });
const activeRequests = new Map();

async function fetchWithCache(cacheKey, fetchFunction) {
    if (appCache.has(cacheKey)) {
        const cached = appCache.get(cacheKey);
        if (cached !== null && cached !== undefined) return cached;
        appCache.del(cacheKey); // لا تحتفظ بـ null — أعد المحاولة
    }
    if (activeRequests.has(cacheKey)) return await activeRequests.get(cacheKey);

    const requestPromise = (async () => {
        try {
            const data = await fetchFunction();
            if (data !== null && data !== undefined) appCache.set(cacheKey, data);
            return data;
        } catch (error) {
            throw error;
        } finally {
            activeRequests.delete(cacheKey);
        }
    })();

    activeRequests.set(cacheKey, requestPromise);
    return await requestPromise;
}

// ==========================================
// 🔐 تشفير / فك تشفير AES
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
// 🔗 تحويل الروابط الوهمية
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
            url: streamUrl, agent: agent, headers: headers, drm: obj.drm || null,
            mediatype: mediatype, iframe: obj.iframe || null, acceptSSL: obj.acceptSSL || null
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
// 🔍 جلب وسيط (تجاوز SSL)
// ==========================================
async function fetchIntermediateUrl(url, headers = {}, agent = null) {
    try {
        const requestHeaders = {
            "User-Agent": agent || DEFAULT_AGENT, "Accept": "*/*",
            "Accept-Language": "en-US,en;q=0.9", "Connection": "keep-alive", ...headers
        };
        const response = await axios.get(url, {
            headers: requestHeaders, timeout: 15000, maxRedirects: 10,
            httpsAgent: SSL_AGENT, validateStatus: s => s < 500
        });
        const html = typeof response.data === "string" ? response.data : JSON.stringify(response.data);

        let streamUrl = null;
        const m3u8Match = html.match(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/i);
        if (m3u8Match) streamUrl = m3u8Match[1];
        if (!streamUrl) {
            const mpdMatch = html.match(/(https?:\/\/[^\s"'<>]+\.mpd[^\s"'<>]*)/i);
            if (mpdMatch) streamUrl = mpdMatch[1];
        }
        if (!streamUrl) {
            const srcMatch = html.match(/source\s+src=["']([^"']+)["']/i) || html.match(/iframe\s+src=["']([^"']+)["']/i);
            if (srcMatch) streamUrl = srcMatch[1];
        }
        if (!streamUrl) {
            const b64 = html.match(/atob\s*\(\s*['"]([A-Za-z0-9+/=]+)['"]\s*\)/);
            if (b64) {
                try { const d = Buffer.from(b64[1], 'base64').toString('utf-8'); if (d.startsWith("http")) streamUrl = d; } catch(e) {}
            }
        }
        return streamUrl ? { success: true, url: streamUrl, agent: agent || DEFAULT_AGENT, headers: headers || {}, mediatype: streamUrl.includes(".mpd") ? "dash" : "hls" } : { success: false };
    } catch (e) { return { success: false, error: e.message }; }
}

// ==========================================
// 📡 إرسال طلبات redirect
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
        if (currentUrl.includes(".LS.V2") && currentUrl.endsWith("/s")) { urlToSend = convertFakeUrlToRealUrl(currentUrl, channelId); }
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
                const fetchResult = await fetchIntermediateUrl(parsed.url, parsed.headers, parsed.agent);
                if (fetchResult.success) {
                    return { url: fetchResult.url, agent: parsed.agent, headers: parsed.headers, drm: parsed.drm, mediatype: fetchResult.mediatype };
                }
                if (parsed.iframe && parsed.iframe.startsWith("http")) {
                    const iframeResult = await fetchIntermediateUrl(parsed.iframe, parsed.headers, parsed.agent);
                    if (iframeResult.success) { return { url: iframeResult.url, agent: parsed.agent, headers: parsed.headers, drm: parsed.drm, mediatype: iframeResult.mediatype }; }
                }
                if (result.encrypted_response && !encryptedRawData) {
                    encryptedRawData = result.encrypted_response.trim(); currentUrl = data.url; currentAgent = "double_redirect"; continue;
                }
                break;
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
// 🔍 استخراج m3u8 من HTML (يتجاهل اللاحقة المتخفية)
// ==========================================
async function extractStreamFromHtml(html, baseUrl, headers = {}) {
    const candidates = new Set();

    // 1) أي رابط بـ .m3u8 ظاهر
    for (const m of html.matchAll(/(https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*)/gi)) {
        candidates.add(m[1]);
    }

    // 2) روابط في إعدادات JS/JSON (كل الصيغ الشائعة)
    const configPatterns = [
        /(?:url|source|file|src|stream|playlist|hls|video)\s*[:=]\s*["']([^"']+)["']/gi,
        /["'](https?:\/\/[^\s"'<>]+\.(?:png|jpg|jpeg|gif|webp|php|html|ts|txt))[^\s"'<>]*["']/gi,
        /["'](https?:\/\/[^\s"'<>]*\/(?:live|stream|hls|play|m3u|index|manifest)[^\s"'<>]*)["']/gi
    ];
    for (const pat of configPatterns) {
        for (const m of html.matchAll(pat)) {
            let u = m[1] || m[0];
            try { u = new URL(u, baseUrl).href; } catch (e) { continue; }
            candidates.add(u);
        }
    }

    // 3) روابط base64 مختومة
    for (const m of html.matchAll(/atob\s*\(\s*['"]([A-Za-z0-9+/=]{20,})['"]\s*\)/g)) {
        try {
            const decoded = Buffer.from(m[1], 'base64').toString('utf-8');
            if (decoded.startsWith('http')) candidates.add(decoded);
        } catch (e) {}
    }

    const skip = ['.css', '.js', '.woff', '.ttf', '.svg', '.ico', '.webmanifest', 'googleapis', 'gstatic'];

    // 4) نجرب كل رابط ونفحص محتواه
    for (const url of candidates) {
        const low = url.toLowerCase();
        if (skip.some(s => low.includes(s))) continue;
        if (url === baseUrl) continue;

        try {
            const testRes = await axios.get(url, {
                headers: { ...headers, "Referer": baseUrl, "Accept": "*/*", "Origin": new URL(baseUrl).origin },
                httpsAgent: SSL_AGENT, timeout: 5000,
                validateStatus: () => true, responseType: 'arraybuffer',
                maxRedirects: 5, decompress: true
            });
            if (testRes.status !== 200) continue;

            const ct = (testRes.headers['content-type'] || '').toLowerCase();
            if (ct.includes('mpegurl') || ct.includes('m3u8') || ct.includes('x-mpegurl')) {
                console.log('[Extractor] ✅ m3u8 via Content-Type:', url);
                return url;
            }
            const text = Buffer.from(testRes.data).toString('utf-8').trim().substring(0, 200);
            if (text.startsWith('#EXTM3U')) {
                console.log('[Extractor] ✅ m3u8 via content:', url);
                return url;
            }
        } catch (e) { continue; }
    }
    return null;
}

// ==========================================
// 1. مسار جلب القنوات
// ==========================================
app.get("/channels", async (req, res) => {
    try {
        const topic = req.query.topic || "arabic_sport";
        const cacheKey = `channels_${topic}`;
        const data = await fetchWithCache(cacheKey, async () => {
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

async function getOrFetchStreams(id_live, baseUrl) {
    const cacheKey = `stream_full_${id_live}`;
    return fetchWithCache(cacheKey, async () => {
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
        let allServerResults = [];
        for (const item of rawStreams) {
            if (item.agent === "redirect") {
                try {
                    const redirectPayload = {
                        "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                        "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                        "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                        "isPremium": false, "isCoupon_active": false, "hideAds": false,
                        "appCount": "{\"adsFailed\":468,\"adsLoaded\":240,\"adsShowed\":116,\"runCount\":54}",
                        "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                        "id": id_live, "url": item.url, "agent": "redirect"
                    };
                    const encryptedRedirectBody = encryptAES(JSON.stringify(redirectPayload));
                    const redirectRes = await axios.post("http://redirect.1spbgmu.com/redirect/getLiveByRedirect", encryptedRedirectBody, {
                        headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "redirect.1spbgmu.com", "Connection": "Keep-Alive" },
                        timeout: 15000, responseType: "arraybuffer"
                    });
                    const decryptedStr = decryptAES(Buffer.from(redirectRes.data).toString("utf-8"));
                    const parsedRedirect = JSON.parse(decryptedStr);
                    if (parsedRedirect && parsedRedirect.data && parsedRedirect.data.agent === "double_redirect") {
                        const originalUrlString = parsedRedirect.data.url;
                        parsedRedirect.original_raw_url = originalUrlString;
                        const serverIndex = allServerResults.length;
                        let innerObj = {};
                        try { innerObj = JSON.parse(originalUrlString); } catch (e) { innerObj = { url: originalUrlString }; }
                        innerObj.url = `${baseUrl}/double_redirect?id_live=${encodeURIComponent(id_live)}&s=${serverIndex}`;
                        parsedRedirect.data.url = JSON.stringify(innerObj);
                    }
                    allServerResults.push(parsedRedirect);
                } catch (err) {}
            } else {
                let innerUrlString = item.url;
                if (!innerUrlString.startsWith("{")) {
                    innerUrlString = JSON.stringify({ "url": item.url, "agent": item.agent || DEFAULT_AGENT, "acceptSSL": "1", "headers": { "User-Agent": item.agent || DEFAULT_AGENT } });
                }
                allServerResults.push({ "result": 0, "message": { "en": "operation succeeded", "ar": "تمت العملية بنجاح" }, "data": { "url": innerUrlString, "agent": "advanced" } });
            }
        }
        return allServerResults;
    });
}

const DEFAULT_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

app.get("/stream", async (req, res) => {
    try {
        const id_live = req.query.id_live;
        if (!id_live) return res.status(400).json({ error: true, message: "يرجى إرسال id_live" });
        const cacheKey = `stream_full_array_${id_live}`;
        const data = await fetchWithCache(cacheKey, async () => {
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
                let serverPayload = null;
                if (item.agent === "redirect" || item.agent === "double_redirect") {
                    try {
                        let currentAgent = item.agent; let currentUrl = item.url; let rawData = "";
                        if (currentAgent === "redirect") {
                            const redirectPayload = {
                                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                                "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                                "isPremium": false, "isCoupon_active": false, "hideAds": false,
                                "appCount": "{\"adsFailed\":468,\"adsLoaded\":240,\"adsShowed\":116,\"runCount\":54}",
                                "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                                "id": id_live, "url": currentUrl, "agent": "redirect"
                            };
                            const encryptedRedirectBody = encryptAES(JSON.stringify(redirectPayload));
                            const redirectRes = await axios.post("http://redirect.1spbgmu.com/redirect/getLiveByRedirect", encryptedRedirectBody, {
                                headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "redirect.1spbgmu.com", "Connection": "Keep-Alive" },
                                timeout: 15000, responseType: "arraybuffer"
                            });
                            const decryptedStr = decryptAES(Buffer.from(redirectRes.data).toString("utf-8"));
                            serverPayload = JSON.parse(decryptedStr);
                            if (serverPayload && serverPayload.data && serverPayload.data.agent === "double_redirect") {
                                currentAgent = "double_redirect"; currentUrl = serverPayload.data.url;
                            }
                        }
                        if (currentAgent === "double_redirect") {
                            try {
                                let parsedObj = JSON.parse(currentUrl);
                                let fetchHeaders = parsedObj.headers || {};
                                let resHtml = await axios.get(parsedObj.url, { headers: fetchHeaders, timeout: 10000, httpsAgent: SSL_AGENT });
                                rawData = typeof resHtml.data === 'string' ? resHtml.data : JSON.stringify(resHtml.data);
                            } catch (e) {
                                try {
                                    let resHtml = await axios.get(currentUrl, { timeout: 10000, httpsAgent: SSL_AGENT });
                                    rawData = typeof resHtml.data === 'string' ? resHtml.data : JSON.stringify(resHtml.data);
                                } catch (err) {}
                            }
                            const doubleRedirectPayload = {
                                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3", "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                                "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                                "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                                "isPremium": false, "isCoupon_active": false, "hideAds": false,
                                "appCount": "{\"adsFailed\":496,\"adsLoaded\":251,\"adsShowed\":121,\"runCount\":58}",
                                "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                                "id": id_live, "url": currentUrl, "agent": "double_redirect", "raw_data": rawData
                            };
                            const encryptedDoubleBody = encryptAES(JSON.stringify(doubleRedirectPayload));
                            const doubleRes = await axios.post("http://redirect.1spbgmu.com/redirect/getLiveByDoubleRedirect", encryptedDoubleBody, {
                                headers: { "Content-Type": "application/json; charset=utf-8", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)", "Host": "redirect.1spbgmu.com", "Connection": "Keep-Alive", "Accept-Encoding": "gzip" },
                                timeout: 15000, responseType: "arraybuffer"
                            });
                            const decryptedDoubleStr = decryptAES(Buffer.from(doubleRes.data).toString("utf-8"));
                            serverPayload = JSON.parse(decryptedDoubleStr);
                        }
                    } catch (err) { continue; }
                } else {
                    let innerUrlString = item.url;
                    if (!innerUrlString.startsWith("{")) {
                        innerUrlString = JSON.stringify({ "url": item.url, "agent": item.agent || DEFAULT_USER_AGENT, "acceptSSL": "1", "headers": { "User-Agent": item.agent || DEFAULT_USER_AGENT } });
                    }
                    serverPayload = { "result": 0, "message": { "en": "operation succeeded", "ar": "تمت العملية بنجاح" }, "data": { "url": innerUrlString, "agent": "advanced" } };
                }
                if (serverPayload) {
                    serverPayload.name = `سيرفر ${serverCounter}`;
                    if(serverPayload.data) { serverPayload.data.name = `سيرفر ${serverCounter}`; }
                    finalStreamsArray.push(serverPayload);
                    serverCounter++;
                }
            }
            return finalStreamsArray;
        });
        res.json(data);
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

app.get('/', (req, res) => { res.json([]); });

// ==========================================
// 🔍 مسار البحث
// ==========================================
function getRandomChannels(arr, num) {
    const shuffled = [...arr];
    let i = arr.length;
    let min = i - num;
    let temp, index;
    while (i-- > min && i >= 0) {
        index = Math.floor((i + 1) * Math.random());
        temp = shuffled[index];
        shuffled[index] = shuffled[i];
        shuffled[i] = temp;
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
        const cacheKey = `search_all_channels`;
        const allChannels = await fetchWithCache(cacheKey, async () => {
            let aggregatedChannels = [];
            const batches = chunkArray(allTopics, 5);
            for (const batch of batches) {
                const batchPromises = batch.map(topicObj => {
                    const topic = topicObj.id_topic;
                    const topicCacheKey = `channels_${topic}`;
                    return fetchWithCache(topicCacheKey, async () => {
                        const postData = {
                            "user_id": "_82668_1785761367217_notloggedin.com_dramalive3",
                            "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                            "device_api": "28", "version_name": "187", "language": "ar", "timezone": "Europe/Istanbul",
                            "device_type": "phone", "KEY_ACTIVATED_TYPE": "232425", "store": "direct", "isStoreVersion": false,
                            "isPremium": false, "isCoupon_active": false, "hideAds": false,
                            "appCount": "{\"adsFailed\":73,\"adsLoaded\":56,\"adsShowed\":17,\"runCount\":8}",
                            "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                            "type": "tv", "topic": topic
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
                    }).catch(err => []);
                });
                const batchResults = await Promise.all(batchPromises);
                aggregatedChannels.push(...batchResults.flat());
            }
            return aggregatedChannels;
        });
        if (!query) {
            const random100 = getRandomChannels(allChannels, Math.min(100, allChannels.length));
            return res.json(random100);
        }
        const lowerQuery = query.toLowerCase();
        const searchResults = allChannels.filter(ch => ch.name && ch.name.toLowerCase().includes(lowerQuery));
        res.json(searchResults);
    } catch (error) {
        res.status(500).json({ error: true, message: "حدث خطأ أثناء البحث: " + error.message });
    }
});

app.post("/get-redirect-data", async (req, res) => {
    try {
        const id_live = req.body.id_live; let url = req.body.url; const agent = req.body.agent || "redirect";
        if (!id_live) return res.status(400).json({ error: true, message: "يرجى إرسال id_live في الـ Body" });
        const cacheKey = `redirect_post_${id_live}_${url || 'nourl'}`;
        const data = await fetchWithCache(cacheKey, async () => {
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
                const decryptedStreamRes = decryptAES(Buffer.from(streamRes.data).toString("utf-8"));
                const streamJson = JSON.parse(decryptedStreamRes);
                url = streamJson.live?.url;
                if (!url || url === "empty") throw new Error("لم يتم العثور على رابط أساسي لهذه القناة لإرساله");
            }
            let result = await sendRequest(id_live, url, agent, "", "getLiveByRedirect");
            let responseData = result.decrypted_response;
            let returnedUrl = responseData?.data?.url || "";
            let isDirectStream = false; let actualUrlObj = {}; let actualUrl = returnedUrl; let actualHeaders = {};
            try { actualUrlObj = JSON.parse(returnedUrl); actualUrl = actualUrlObj.url || returnedUrl; actualHeaders = actualUrlObj.headers || {}; } catch(e) {}
            const isGateway = actualUrl.includes("token.") || actualUrl.includes("?url=") || actualUrl.includes(".LS.V2");
            const hasStreamExt = actualUrl.includes(".m3u8") || actualUrl.includes(".mpd");
            if (hasStreamExt && !isGateway && returnedUrl !== "1") isDirectStream = true;
            if (!isDirectStream && returnedUrl !== "1") {
                let rawData = "";
                if (actualUrl.includes("token.easybroadcast.io")) {
                    try {
                        const tokenRes = await axios.get(actualUrl, { headers: actualHeaders, httpsAgent: SSL_AGENT });
                        if (tokenRes.data && typeof tokenRes.data === 'object') {
                            rawData = Object.keys(tokenRes.data).map(key => `${encodeURIComponent(key)}=${encodeURIComponent(tokenRes.data[key])}`).join('&');
                        } else if (typeof tokenRes.data === 'string') { rawData = tokenRes.data; }
                    } catch (err) {}
                } else if (result.encrypted_response) { rawData = result.encrypted_response.trim(); }
                result = await sendRequest(id_live, returnedUrl, "double_redirect", rawData, "getLiveByDoubleRedirect");
            }
            return result.decrypted_response;
        });
        res.json(data);
    } catch (error) { res.status(error.message.includes("لم يتم العثور") ? 404 : 500).json({ error: true, message: error.message }); }
});

app.get("/get-redirect-data", async (req, res) => {
    try {
        const id_live = req.query.id_live;
        if (!id_live) return res.status(400).json({ error: true, message: "يرجى إرسال id_live في الرابط" });
        const cacheKey = `redirect_get_${id_live}`;
        const data = await fetchWithCache(cacheKey, async () => {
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
            const decryptedStreamRes = decryptAES(Buffer.from(streamRes.data).toString("utf-8"));
            const streamJson = JSON.parse(decryptedStreamRes);
            const url = streamJson.live?.url;
            if (!url || url === "empty") throw new Error("لم يتم العثور على رابط أساسي لهذه القناة");
            let result = await sendRequest(id_live, url, "redirect", "", "getLiveByRedirect");
            let responseData = result.decrypted_response;
            let returnedUrl = responseData?.data?.url || "";
            let isDirectStream = false; let actualUrlObj = {}; let actualUrl = returnedUrl; let actualHeaders = {};
            try { actualUrlObj = JSON.parse(returnedUrl); actualUrl = actualUrlObj.url || returnedUrl; actualHeaders = actualUrlObj.headers || {}; } catch(e) {}
            const isGateway = actualUrl.includes("token.") || actualUrl.includes("?url=") || actualUrl.includes(".LS.V2");
            const hasStreamExt = actualUrl.includes(".m3u8") || actualUrl.includes(".mpd");
            if (hasStreamExt && !isGateway && returnedUrl !== "1") isDirectStream = true;
            if (!isDirectStream && returnedUrl !== "1") {
                let rawData = "";
                if (actualUrl.includes("token.easybroadcast.io")) {
                    try {
                        const tokenRes = await axios.get(actualUrl, { headers: actualHeaders, httpsAgent: SSL_AGENT });
                        if (tokenRes.data && typeof tokenRes.data === 'object') {
                            rawData = Object.keys(tokenRes.data).map(key => `${encodeURIComponent(key)}=${encodeURIComponent(tokenRes.data[key])}`).join('&');
                        } else if (typeof tokenRes.data === 'string') { rawData = tokenRes.data; }
                    } catch (err) {}
                } else if (result.encrypted_response) { rawData = result.encrypted_response.trim(); }
                result = await sendRequest(id_live, returnedUrl, "double_redirect", rawData, "getLiveByDoubleRedirect");
            }
            return result.decrypted_response;
        });
        res.json(data);
    } catch (error) { res.status(error.message.includes("لم يتم العثور") ? 404 : 500).json({ error: true, message: error.message }); }
});

app.get("/live_id/:id", async (req, res) => {
    try {
        const id_live = req.params.id;
        if (!id_live) return res.status(400).json({ error: true, message: "يرجى إرسال id في الرابط" });
        const cacheKey = `smart_live_${id_live}`;
        const data = await fetchWithCache(cacheKey, async () => {
const localBaseUrl = `http://localhost:${PORT}/yacintv`;
            try {
                const redirectResponse = await axios.get(`${localBaseUrl}/get-redirect-data?id_live=${id_live}`);
                const redirectData = redirectResponse.data;
                const returnedUrl = redirectData?.data?.url || "";
                if (returnedUrl && returnedUrl !== "1" && returnedUrl !== "empty") { return redirectData; }
            } catch (err) {}
            const streamResponse = await axios.get(`${localBaseUrl}/stream?id_live=${id_live}`);
            const streamData = streamResponse.data;
            let hasValidStreams = false;
            if (streamData && Array.isArray(streamData.streams)) {
                hasValidStreams = streamData.streams.some(server => server.url && server.url.trim() !== "");
            }
            if (hasValidStreams) { return streamData; }
            try {
                const lastResponse = await axios.get(`${localBaseUrl}/last/${id_live}`);
                return lastResponse.data;
            } catch (lastErr) { return streamData; }
        });
        res.json(data);
    } catch (error) { res.status(500).json({ error: true, message: "حدث خطأ أثناء معالجة المسار الذكي: " + error.message }); }
});

app.get("/last/:id_live", async (req, res) => {
    try {
        const id_live = req.params.id_live;
        if (!id_live) return res.status(400).json({ error: true, message: "يرجى إرسال id_live في المسار" });
        const cacheKey = `last_${id_live}`;
        const data = await fetchWithCache(cacheKey, async () => {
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
            const decryptedStreamRes = decryptAES(Buffer.from(streamRes.data).toString("utf-8"));
            const streamJson = JSON.parse(decryptedStreamRes);
            const liveData = streamJson.live || {};
            const url = liveData.url;
            if (!url || url === "empty") throw new Error("لم يتم العثور على رابط أساسي لهذه القناة");
            const redirectResult = await sendRequest(id_live, url, "redirect", "", "getLiveByRedirect");
            let redirectData = redirectResult.decrypted_response;
            if (redirectData && redirectData.data && redirectData.data.agent === "double_redirect") {
                const currentUrl = redirectData.data.url;
                let rawData = "";
                try {
                    let parsedObj = JSON.parse(currentUrl);
                    let fetchHeaders = parsedObj.headers || {};
                    let resHtml = await axios.get(parsedObj.url, { headers: fetchHeaders, timeout: 10000, httpsAgent: SSL_AGENT });
                    rawData = typeof resHtml.data === 'string' ? resHtml.data : JSON.stringify(resHtml.data);
                } catch (e) {
                    try {
                        let resHtml = await axios.get(currentUrl, { timeout: 10000, httpsAgent: SSL_AGENT });
                        rawData = typeof resHtml.data === 'string' ? resHtml.data : JSON.stringify(resHtml.data);
                    } catch (err) {}
                }
                const doubleResult = await sendRequest(id_live, currentUrl, "double_redirect", rawData, "getLiveByDoubleRedirect");
                redirectData = doubleResult.decrypted_response;
            }
            let urlVal = "";
            if (redirectData && redirectData.data && redirectData.data.url) urlVal = redirectData.data.url.trim();
            if (urlVal !== "1" && urlVal !== "" && urlVal !== "empty") { return redirectData; }
            else {
                let parsedStreams = [];
                const mainUrl = liveData.url || ""; const mainAgent = liveData.agent || "";
                if (mainUrl && mainUrl !== "empty") {
                    const server = await processServer(id_live, "السيرفر الأساسي", mainUrl, mainAgent);
                    parsedStreams.push(server);
                }
                const backupStr = liveData.backup || "";
                if (backupStr) {
                    const backupParts = backupStr.split("-;-");
                    for (let i = 0; i < backupParts.length; i++) {
                        const part = backupParts[i].trim();
                        if (!part) continue;
                        const subParts = part.split("--");
                        const linkData = subParts[0] ? subParts[0].trim() : "";
                        const agentData = subParts[1] ? subParts[1].trim() : "";
                        if (!linkData || linkData === "empty") continue;
                        const server = await processServer(id_live, `سيرفر ${parsedStreams.length + 1}`, linkData, agentData);
                        parsedStreams.push(server);
                    }
                }
                return { id_live: liveData.id_live || id_live, name: liveData.name || "", img_url: liveData.img_url || "", streams: parsedStreams };
            }
        });
        res.json(data);
    } catch (error) { res.status(error.message.includes("لم يتم العثور") ? 404 : 500).json({ error: true, message: error.message }); }
});

app.get("/mach", async (req, res) => {
    try {
        const cacheKey = `matches_data`;
        const data = await fetchWithCache(cacheKey, async () => {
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
            const encryptedResponse = Buffer.from(response.data).toString("utf-8");
            const decryptedResponse = decryptAES(encryptedResponse);
            const jsonResponse = JSON.parse(decryptedResponse);
            let rawMatches = Array.isArray(jsonResponse) ? jsonResponse : (jsonResponse.matches || jsonResponse.data || []);
            return rawMatches.map(match => {
                let matchTime = ""; let matchStatus = "لم تبدأ"; let dateVal = match.date || "";
                if (dateVal.includes("انتهت")) { matchStatus = "انتهت"; matchTime = "انتهت"; }
                else {
                    const timeMatch = dateVal.match(/\d{2}:\d{2}/);
                    if (timeMatch) matchTime = timeMatch[0]; else matchTime = dateVal;
                }
                let finalScore = "";
                if (match.firstTeamScore && match.firstTeamScore !== "-") finalScore = match.firstTeamScore;
                return {
                    title: match.title || "", league: match.topic || "", team1: match.firstTeam || "", team2: match.secondtTeam || "",
                    team1_logo: match.firstTeamImage || "", team2_logo: match.secondtTeamImage || "", time: matchTime,
                    date: dateVal, status: matchStatus, score: finalScore, channel: match.channel || "", id_live: match.channel || ""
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
        if (!targetUrl) return res.status(400).json({ error: true, message: "يرجى إرسال الرابط (url)" });
        const result = await resolveRedirectUrl(channelId, targetUrl);
        res.json(result ? { success: true, ...result } : { error: true, message: "فشل" });
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

app.get("/extract", async (req, res) => {
    try {
        const targetUrl = req.query.url;
        const channelId = req.query.id_live || "test";
        if (!targetUrl) return res.status(400).json({ error: true, message: "يرجى إرسال الرابط (url)" });
        const result = await resolveRedirectUrl(channelId, targetUrl);
        res.json({ success: result ? true : false, result: result });
    } catch (error) { res.status(500).json({ error: true, message: error.message }); }
});

const allTopics = [
    {"id_topic":"hot_now","name_topic":"الأكثر مشاهدة","img_url_topic":"http://logo.twoapistack.work/img/topics/hot_now.png","code":""},
    {"id_topic":"alwan","name_topic":"الوان","img_url_topic":"http://logo.twoapistack.work/img/topics/alwan.jpg","code":""},
    {"id_topic":"shahid","name_topic":"شاهد","img_url_topic":"http://logo.twoapistack.work/img/topics/shahid.jpg","code":""},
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
    {"id_topic":"roya","name_topic":"رؤيا","img_url_topic":"https://backend.roya-tv.com/imagechanger/Size01Q40R11/images/channels/iMoPuU3u5qnqMsL.png","code":""},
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
// 🔑 Proxy للمفتاح (يمرر Referer + UA)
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
// 📦 Proxy للقطع (يعمل مع أي لاحقة: .ts / .png / بدون)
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
// 🎬 /play — يجرّب كل المرشحين (أساسي + احتياطي)
// ==========================================
app.get("/play/:id.m3u8", async (req, res) => {
    try {
        const id_live = req.params.id;

        // ========== 1) جلب بيانات القناة من API ==========
        const liveData = await fetchWithCache(`livedata_${id_live}`, async () => {
            const streamsPostData = {
                "user_id": "_82668_1785761367217_notloggedin.com_dramalive3",
                "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                "device_api": "28", "version_name": "187", "language": "ar",
                "timezone": "Europe/Istanbul", "device_type": "phone",
                "KEY_ACTIVATED_TYPE": "232425", "store": "direct",
                "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                "type": "tv", "id_live": id_live, "id": id_live, "live_id": id_live, "channel_id": id_live
            };
            const encryptedBody = encryptAES(JSON.stringify(streamsPostData));
            const streamRes = await axios.post(
                "http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveAllStreamsById",
                encryptedBody,
                {
                    headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)" },
                    httpsAgent: SSL_AGENT, responseType: "arraybuffer", timeout: 15000
                }
            );
            const decrypted = JSON.parse(decryptAES(Buffer.from(streamRes.data).toString("utf-8")));
            const data = decrypted.live || null;
            if (!data) console.error("[/play] API returned no .live for", id_live);
            return data;
        });

        if (!liveData) {
            return res.status(404).type("text/plain").send(
                `#EXTM3U\n# Channel not found in API\n# id_live: ${id_live}`
            );
        }

        // ========== 2) بناء قائمة المرشحين (أساسي + احتياطي) ==========
        const candidates = [];
        if (liveData.url && liveData.url !== "empty") {
            candidates.push({ url: liveData.url, agent: liveData.agent || "" });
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
                    candidates.push({ url: linkData, agent: agentData });
                }
            }
        }

        if (candidates.length === 0) {
            return res.status(404).type("text/plain").send(
                `#EXTM3U\n# No URLs in main or backup\n# liveData keys: ${Object.keys(liveData).join(",")}`
            );
        }

        console.log(`[/play] ${id_live}: ${candidates.length} candidate(s)`);

        // ========== 3) جرّب كل مرشح ==========
        let m3u8Content = null;
        let finalUrl = null;
        let finalHeaders = {};
        const attempts = [];

        for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            console.log(`[/play] [${i + 1}/${candidates.length}] agent=${c.agent} url=${c.url.substring(0, 80)}`);

            try {
                // أ) حل المرشح إلى URL نهائي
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
                    attempts.push({ i: i + 1, url: c.url.substring(0, 80), error: "resolution empty" });
                    continue;
                }

                // ب) جلب المحتوى
                let urlToFetch = resolvedInfo.url;
                let headersToUse = resolvedInfo.headers || DEFAULT_HEADERS;

                let fetched;
                try {
                    fetched = await axios.get(urlToFetch, {
                        headers: headersToUse,
                        timeout: 20000,
                        httpsAgent: SSL_AGENT,
                        maxRedirects: 10,
                        validateStatus: () => true,
                        responseType: "arraybuffer",
                        decompress: true
                    });
                } catch (fetchErr) {
                    attempts.push({ i: i + 1, url: urlToFetch.substring(0, 80), error: "network: " + fetchErr.message });
                    continue;
                }

                if (fetched.status >= 400) {
                    attempts.push({ i: i + 1, url: urlToFetch.substring(0, 80), error: `HTTP ${fetched.status}` });
                    continue;
                }

                let content = Buffer.from(fetched.data).toString('utf-8');
                const ct = (fetched.headers['content-type'] || '').toLowerCase();
                const isM3u8 = content.trim().startsWith('#EXTM3U') ||
                               ct.includes('mpegurl') || ct.includes('m3u8') || ct.includes('x-mpegurl');

                // ج) إذا HTML → استخرج m3u8
                if (!isM3u8) {
                    console.log(`[/play]   not m3u8 (ct=${ct}), extracting...`);
                    const foundUrl = await extractStreamFromHtml(content, urlToFetch, headersToUse);
                    if (!foundUrl) {
                        attempts.push({ i: i + 1, url: urlToFetch.substring(0, 80), error: `no m3u8 in HTML (ct=${ct})` });
                        continue;
                    }
                    console.log(`[/play]   ✅ extracted: ${foundUrl.substring(0, 100)}`);

                    let extracted;
                    try {
                        extracted = await axios.get(foundUrl, {
                            headers: { ...headersToUse, "Referer": urlToFetch },
                            timeout: 20000, httpsAgent: SSL_AGENT,
                            maxRedirects: 10, validateStatus: () => true,
                            responseType: "arraybuffer", decompress: true
                        });
                    } catch (exErr) {
                        attempts.push({ i: i + 1, url: foundUrl.substring(0, 80), error: "extracted network: " + exErr.message });
                        continue;
                    }

                    if (extracted.status >= 400) {
                        attempts.push({ i: i + 1, url: foundUrl.substring(0, 80), error: `extracted HTTP ${extracted.status}` });
                        continue;
                    }

                    content = Buffer.from(extracted.data).toString('utf-8');
                    if (!content.trim().startsWith('#EXTM3U')) {
                        attempts.push({ i: i + 1, url: foundUrl.substring(0, 80), error: "extracted not m3u8" });
                        continue;
                    }

                    urlToFetch = foundUrl;
                    headersToUse = { ...headersToUse, "Referer": urlToFetch };
                }

                // ✅ نجح
                m3u8Content = content;
                finalUrl = urlToFetch;
                finalHeaders = headersToUse;
                console.log(`[/play] ✅ Candidate ${i + 1} succeeded`);
                break;

            } catch (e) {
                attempts.push({ i: i + 1, url: c.url.substring(0, 80), error: e.message });
            }
        }

        // ========== 4) كل المرشحين فشلوا ==========
        if (!m3u8Content) {
            const summary = attempts.map(a => `# [${a.i}] ${a.url} → ${a.error}`).join("\n");
            return res.status(502).type("text/plain").send(
                `#EXTM3U\n# All ${candidates.length} candidate(s) failed\n${summary}`
            );
        }

        // ========== 5) تحويل m3u8 (تمرير المفاتيح والقطع عبر proxy) ==========
        const baseUrl = finalUrl.substring(0, finalUrl.lastIndexOf("/") + 1);
        const referer = finalHeaders.Referer || finalUrl;
        const userAgent = finalHeaders["User-Agent"] || DEFAULT_AGENT;
        const protocol = req.headers["x-forwarded-proto"] || req.protocol;
        const host = req.get("host");
        const serverBase = `${protocol}://${host}`;

        // المفاتيح
        m3u8Content = m3u8Content.replace(
            /#EXT-X-KEY:([^,\n]+)(?:,URI="([^"]+)")?/g,
            (match, method, keyUrl) => {
                if (!keyUrl) return match;
                const fullKeyUrl = keyUrl.startsWith("http") ? keyUrl : baseUrl + keyUrl;
                const proxyKeyUrl = `${serverBase}/proxy/key?url=${encodeURIComponent(fullKeyUrl)}&referer=${encodeURIComponent(referer)}&ua=${encodeURIComponent(userAgent)}`;
                return match.replace(keyUrl, proxyKeyUrl);
            }
        );

        // القطع
        m3u8Content = m3u8Content.split("\n").map(line => {
            const trimmed = line.trim();
            if (trimmed && !trimmed.startsWith("#")) {
                const fullUrl = trimmed.startsWith("http") ? trimmed : baseUrl + trimmed;
                return `${serverBase}/proxy/segment?url=${encodeURIComponent(fullUrl)}&referer=${encodeURIComponent(referer)}&ua=${encodeURIComponent(userAgent)}`;
            }
            return line;
        }).join("\n");

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Access-Control-Allow-Origin", "*");
        return res.send(m3u8Content);

    } catch (error) {
        console.error("[/play] Outer error:", error.message);
        return res.status(500).type("text/plain").send(
            `#EXTM3U\n# Unexpected Error: ${error.message}`
        );
    }
});

// ==========================================
// 📋 /playlist.m3u
// ==========================================
app.get("/playlist.m3u", async (req, res) => {
    try {
        const protocol = req.headers["x-forwarded-proto"] || req.protocol;
        const host = req.get("host");
        const serverBase = `${protocol}://${host}`;
        const selectedTopics = ["arabic_sport", "bein_sport", "shahid", "mbc", "rotana", "osn", "ar_1", "ar_2", "ar_3"];
        let m3uLines = ["#EXTM3U"];
        for (const topicId of selectedTopics) {
            const topicObj = allTopics.find(t => t.id_topic === topicId);
            const groupName = topicObj ? topicObj.name_topic : topicId;
            const channels = await fetchWithCache(`channels_${topicId}`, async () => {
                const postData = {
                    "user_id": "_82668_1785761367217_notloggedin.com_dramalive3",
                    "device_id": "e603540e-ed93-47a3-bec6-a15f7f056604",
                    "device_api": "28", "version_name": "187", "language": "ar",
                    "timezone": "Europe/Istanbul", "device_type": "phone",
                    "KEY_ACTIVATED_TYPE": "232425", "store": "direct",
                    "mainServer": "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
                    "type": "tv", "topic": topicId
                };
                const encryptedBody = encryptAES(JSON.stringify(postData));
                const response = await axios.post("http://live.1spbgmu.com/api/live/livedrama/v13.0.0/getLiveByTopic", encryptedBody, {
                    headers: { "Content-Type": "text/plain", "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)" },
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
