/**
 * Bilibili Native Engine (nâng cấp từ BiliDownloader/core)
 * - Auto guest buvid3/buvid4 (/x/frontend/finger/spi) tránh lỗi HTTP 412 cả khi không có Cookie hoặc Cookie thiếu buvid3.
 * - Ký WBI (w_rid/wts qua /x/web-interface/nav) + DASH fnval=4048&fourk=1 (360P → 8K, AVC/HEVC/AV1, Audio tách riêng)
 *   kèm fallback non-WBI DASH, HTML5 progressive MP4 (bảo toàn toàn bộ phân đoạn durl[]) và yt-dlp (bilibili.tv / Space).
 * - Hỗ trợ đầy đủ: Video BV/AV (kèm ?p= multi-part & pages[]), b23.tv/bili2233.cn shortlink, Bangumi/PGC (ep/ss/md),
 *   Collection/Series/Medialist, Space UP chủ (WBI /x/space/wbi/arc/search + fallback yt-dlp), và bilibili.tv.
 * - Xác thực Cookie thực tế qua /x/web-interface/nav (Header / Netscape / JSON / cURL) + cách ly miền nghiêm ngặt.
 * - Nhận diện quyền truy cập thật (UPOWER_EXCLUSIVE / PAID_CONTENT / VIP_REQUIRED / REGION_BLOCKED / TRUNCATED_PREVIEW / FULL).
 * - Bộ tải HTTP Range chuẩn (Origin, Accept-Encoding: identity, chặn Content-Type HTML/JSON, xác minh Content-Range,
 *   lặp 206 windowing, connect/stall timeout, đổi mirror & tự làm mới URL khi 403/410, nối đa đoạn durl[]).
 * - Ghép FFmpeg lossless stream copy (-fflags +genpts -c:v copy -c:a copy -movflags +faststart, -tag:v hvc1 cho HEVC).
 * - Download Integrity Checker bắt buộc (tỷ lệ dung lượng, đủ segment, đo riêng track Video/Audio, lệch A/V,
 *   giải mã đầu & cuối -sseof -2, phân biệt COMPLETE / PREVIEW_ONLY / INCOMPLETE / CORRUPT).
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { getYtDlpPath, getFfmpegPath } = require('./ytdlp_engine');

const BILI_DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BILIBILI_REFERER = 'https://www.bilibili.com/';
const BILIBILI_ORIGIN = 'https://www.bilibili.com';
const BILIBILI_HOSTS = ['bilibili.com', 'b23.tv', 'bilibili.tv', 'bili2233.cn'];
const ALLOWED_COOKIE_DOMAINS = ['bilibili.com', 'bilivideo.com', 'bilivideo.cn', 'b23.tv', 'hdslb.com', 'biliapi.net'];
const BILIBILI_AUTH_COOKIE_KEYS = ['SESSDATA', 'DedeUserID', 'DedeUserID__ckMd5', 'bili_jct'];
const DASH_FULL_FNVAL = 4048;

const ACCESS_STATUS = {
  FULL: 'full',
  PREVIEW_ONLY: 'preview_only',
  RESTRICTED: 'restricted',
  REGION_BLOCKED: 'region_blocked'
};

const QUALITY_MAP = {
  127: { label: '8K UHD', shortLabel: '8K', order: 127, requiresVip: true, requiresLogin: true },
  126: { label: 'Dolby Vision', shortLabel: 'Dolby', order: 126, requiresVip: true, requiresLogin: true },
  125: { label: 'HDR TrueColor', shortLabel: 'HDR', order: 125, requiresVip: true, requiresLogin: true },
  120: { label: '4K UHD', shortLabel: '4K', order: 120, requiresVip: true, requiresLogin: true },
  116: { label: '1080P60 High FPS', shortLabel: '1080P60', order: 116, requiresVip: true, requiresLogin: true },
  112: { label: '1080P+ High Bitrate', shortLabel: '1080P+', order: 112, requiresVip: true, requiresLogin: true },
  100: { label: '2K QHD', shortLabel: '2K', order: 100, requiresVip: true, requiresLogin: true },
  80: { label: '1080P Full HD', shortLabel: '1080P', order: 80, requiresVip: false, requiresLogin: true },
  74: { label: '720P60 High FPS', shortLabel: '720P60', order: 74, requiresVip: false, requiresLogin: true },
  64: { label: '720P HD', shortLabel: '720P', order: 64, requiresVip: false, requiresLogin: false },
  32: { label: '480P SD', shortLabel: '480P', order: 32, requiresVip: false, requiresLogin: false },
  16: { label: '360P Fast', shortLabel: '360P', order: 16, requiresVip: false, requiresLogin: false },
  6: { label: '240P', shortLabel: '240P', order: 6, requiresVip: false, requiresLogin: false }
};

const VIDEO_CODEC_MAP = {
  7: { key: 'avc', name: 'H.264 (AVC)' },
  12: { key: 'hevc', name: 'H.265 (HEVC)' },
  13: { key: 'av1', name: 'AV1' }
};

const AUDIO_QUALITY_MAP = {
  30251: { label: 'Hi-Res Lossless (FLAC)', kbps: 1411, ext: 'flac' },
  30250: { label: 'Dolby Atmos', kbps: 640, ext: 'm4a' },
  30280: { label: '192 Kbps AAC', kbps: 192, ext: 'm4a' },
  30232: { label: '132 Kbps AAC', kbps: 132, ext: 'm4a' },
  30216: { label: '64 Kbps AAC', kbps: 64, ext: 'm4a' }
};

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function normalizeHttps(url) {
  if (!url) return '';
  if (url.startsWith('//')) return `https:${url}`;
  return String(url).replace(/^http:\/\//i, 'https://');
}

function fmtMinSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return '0 KB/s';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / 1024 / 1024).toFixed(2)} MB/s`;
  return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

function formatSizeMb(bytes) {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/* ==================== BẢO MẬT & CHE BÍ MẬT ==================== */

function redactBiliSecrets(input) {
  if (input === null || input === undefined) return '';
  let text = String(input);
  text = text.replace(
    /\b(SESSDATA|bili_jct|DedeUserID|DedeUserID__ckMd5|ac_time_value|access_token|refresh_token|upsig|auth_key)=([^;\s&'",)\]}]+)/gi,
    (_m, k, v) => (/^(true|false|yes|no|0|1)$/i.test(v) ? `${k}=${v}` : `${k}=[REDACTED]`)
  );
  return text.replace(/(Cookie\s*:\s*)([^\r\n]+)/gi, '$1[REDACTED]');
}

function redactUrlSecrets(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return '';
  try {
    const u = new URL(urlStr);
    const sensitive = new Set([
      'sign', 'upsig', 'auth_key', 'key', 'token', 'access_key',
      'sessdata', 'bili_jct', 'w_rid', 'mid', 'uipk', 'trid', 'mcdnid'
    ]);
    for (const k of Array.from(u.searchParams.keys())) {
      if (sensitive.has(k.toLowerCase())) u.searchParams.set(k, '[REDACTED]');
    }
    return u.toString();
  } catch {
    return redactBiliSecrets(urlStr);
  }
}

/* ==================== COOKIE & GUEST BUVID3 ==================== */

function isBilibiliCookieAllowedUrl(targetUrl) {
  if (!targetUrl || typeof targetUrl !== 'string') return false;
  try {
    const host = new URL(targetUrl).hostname.toLowerCase();
    return ALLOWED_COOKIE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function parseCookiePairs(rawCookie) {
  const pairs = [];
  const seen = new Set();
  const raw = String(rawCookie || '').trim();
  if (!raw) return pairs;

  const pushPair = (name, value, domain = '.bilibili.com', httpOnly = false, expires = 0) => {
    const k = String(name || '').trim();
    const v = String(value ?? '').trim();
    if (!k || /[\r\n\t]/.test(k) || /[\r\n\t]/.test(v)) return;
    const kl = k.toLowerCase();
    if (seen.has(kl)) return;
    seen.add(kl);
    pairs.push({ name: k, value: v, domain, httpOnly, expires });
  };

  if ((raw.startsWith('[') && raw.endsWith(']')) || (raw.startsWith('{') && raw.endsWith('}'))) {
    try {
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.cookies) ? parsed.cookies : null;
      if (arr) {
        for (const item of arr) {
          if (!item || !item.name) continue;
          const dom = item.domain ? String(item.domain) : '.bilibili.com';
          if (dom && !dom.toLowerCase().includes('bilibili') && !dom.toLowerCase().includes('b23.tv')) continue;
          pushPair(item.name, item.value ?? '', dom.startsWith('.') ? dom : `.${dom}`, Boolean(item.httpOnly), Number(item.expirationDate) || 0);
        }
        return pairs;
      }
    } catch {}
  }

  if (raw.includes('# Netscape HTTP Cookie File') || raw.includes('\t')) {
    for (const ln of raw.split(/\r?\n/)) {
      const trimmed = ln.trim();
      if (!trimmed) continue;
      const isHttpOnly = trimmed.startsWith('#HttpOnly_');
      if (trimmed.startsWith('#') && !isHttpOnly) continue;
      const cols = (isHttpOnly ? trimmed.slice('#HttpOnly_'.length) : trimmed).split('\t');
      if (cols.length >= 7) {
        const dom = cols[0].trim();
        if (dom && !dom.toLowerCase().includes('bilibili') && !dom.toLowerCase().includes('b23.tv')) continue;
        pushPair(cols[5], cols[6], dom || '.bilibili.com', isHttpOnly, Number(cols[4]) || 0);
      }
    }
    if (pairs.length > 0) return pairs;
  }

  let headerBody = raw;
  const curlMatch =
    raw.match(/(?:-H|--header)\s+['"]cookie\s*:\s*([^'"]+)['"]/i) ||
    raw.match(/(?:-b|--cookie)\s+['"]([^'"]+)['"]/i);
  headerBody = curlMatch && curlMatch[1] ? curlMatch[1] : raw.replace(/^Cookie\s*:\s*/i, '');

  for (const part of headerBody.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) pushPair(k, v);
  }
  return pairs;
}

function validateAndNormalizeCookie(rawCookie) {
  const provided = Boolean(String(rawCookie || '').trim());
  const pairs = parseCookiePairs(rawCookie);
  if (pairs.length === 0) {
    return {
      provided,
      valid: false,
      headerString: '',
      cookieCount: 0,
      hasSessData: false,
      hasBiliJct: false,
      hasBuvid3: false,
      dedeUserId: '',
      keys: [],
      missingRecommendedKeys: [],
      pairs: [],
      message: provided
        ? 'Không nhận diện được trường Cookie Bilibili hợp lệ (hỗ trợ Header, Netscape cookies.txt, JSON, cURL).'
        : 'Chưa cấu hình Cookie (đang dùng chế độ khách).'
    };
  }

  const sessPair = pairs.find((p) => p.name === 'SESSDATA');
  const jctPair = pairs.find((p) => p.name === 'bili_jct');
  const uidPair = pairs.find((p) => p.name === 'DedeUserID');
  const buvidPair = pairs.find((p) => p.name === 'buvid3');
  const nowSec = Math.floor(Date.now() / 1000);
  const sessExpiredLocally = Boolean(sessPair && sessPair.expires > 0 && sessPair.expires < nowSec);

  const missingRecommendedKeys = [];
  if (!sessPair?.value) missingRecommendedKeys.push('SESSDATA');
  if (!jctPair?.value) missingRecommendedKeys.push('bili_jct');
  if (!uidPair?.value) missingRecommendedKeys.push('DedeUserID');
  if (!buvidPair?.value) missingRecommendedKeys.push('buvid3');

  return {
    provided: true,
    valid: true,
    headerString: pairs.map((p) => `${p.name}=${p.value}`).join('; '),
    cookieCount: pairs.length,
    hasSessData: Boolean(sessPair?.value),
    hasBiliJct: Boolean(jctPair?.value),
    hasBuvid3: Boolean(buvidPair?.value),
    sessExpiredLocally,
    hasAuthKeys: pairs.some((p) => BILIBILI_AUTH_COOKIE_KEYS.includes(p.name)),
    dedeUserId: uidPair ? uidPair.value : '',
    keys: pairs.map((p) => p.name),
    missingRecommendedKeys,
    pairs,
    message: sessExpiredLocally
      ? 'Cookie SESSDATA đã hết hạn theo thời gian lưu trong file cookie. Hãy lấy Cookie mới từ trình duyệt.'
      : sessPair?.value
      ? `Đã nạp ${pairs.length} trường Cookie (có SESSDATA${uidPair ? ` • UID ${uidPair.value}` : ''}).`
      : `Đã nạp ${pairs.length} trường Cookie (thiếu SESSDATA — chất lượng đăng nhập/VIP sẽ bị giới hạn).`
  };
}

function buildCookieHeaderForUrl(targetUrl, rawCookie) {
  if (!rawCookie || !isBilibiliCookieAllowedUrl(targetUrl)) return '';
  const norm = validateAndNormalizeCookie(rawCookie);
  return norm.valid ? norm.headerString : '';
}

function createTempNetscapeCookieFile(rawCookie) {
  const norm = validateAndNormalizeCookie(rawCookie);
  if (!norm.valid || !norm.pairs.length) return null;
  const tmpFile = path.join(
    os.tmpdir(),
    `cn_bili_ck_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.txt`
  );
  const expDefault = Math.floor(Date.now() / 1000) + 86400 * 30;
  const lines = ['# Netscape HTTP Cookie File', ''];
  for (const p of norm.pairs) {
    const dom = p.domain && p.domain.startsWith('.') ? p.domain : `.${p.domain || 'bilibili.com'}`;
    const prefix = p.httpOnly ? `#HttpOnly_${dom}` : dom;
    const exp = p.expires && p.expires > 0 ? Math.floor(p.expires) : expDefault;
    lines.push(`${prefix}\tTRUE\t/\tFALSE\t${exp}\t${p.name}\t${p.value}`);
  }
  fs.writeFileSync(tmpFile, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
  return tmpFile;
}

let cachedGuestBuvid = null;
let cachedGuestAt = 0;

/** Lấy buvid3/buvid4 công khai từ /x/frontend/finger/spi để tránh HTTP 412 khi thiếu buvid3. */
async function getGuestBuvidHeader() {
  if (cachedGuestBuvid && Date.now() - cachedGuestAt < 30 * 60 * 1000) {
    return cachedGuestBuvid;
  }
  try {
    const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'User-Agent': BILI_DESKTOP_UA, Referer: BILIBILI_REFERER },
      signal: AbortSignal.timeout(6000)
    });
    const j = await res.json();
    if (j?.code === 0 && j?.data?.b_3) {
      cachedGuestBuvid = `buvid3=${j.data.b_3}${j.data.b_4 ? `; buvid4=${j.data.b_4}` : ''}`;
      cachedGuestAt = Date.now();
      return cachedGuestBuvid;
    }
  } catch {}
  return '';
}

async function buildEffectiveBilibiliCookieHeader(targetUrl, rawCookie = '') {
  if (!isBilibiliCookieAllowedUrl(targetUrl)) return '';
  let ck = buildCookieHeaderForUrl(targetUrl, rawCookie);
  const isBiliDomain = /bilibili\.com/i.test(targetUrl);
  if (!ck && isBiliDomain) {
    ck = await getGuestBuvidHeader();
  } else if (ck && isBiliDomain && !/\bbuvid3=/i.test(ck)) {
    const guest = await getGuestBuvidHeader();
    if (guest) ck = `${ck}; ${guest}`;
  }
  return ck;
}

async function verifyCookieSession(rawCookie = '') {
  const norm = validateAndNormalizeCookie(rawCookie);
  if (!norm.provided) {
    return {
      ...norm,
      authState: 'none',
      verified: false,
      isLogin: false,
      isVip: false,
      uname: '',
      mid: null,
      level: 0,
      vipStatus: 0,
      vipLabel: '',
      verifyMessage: 'Chưa cấu hình Cookie — đang hoạt động ở chế độ khách (tự cấp buvid3).'
    };
  }
  if (!norm.valid) {
    return {
      ...norm,
      authState: 'invalid_format',
      verified: false,
      isLogin: false,
      isVip: false,
      uname: '',
      mid: null,
      level: 0,
      vipStatus: 0,
      vipLabel: '',
      verifyMessage: norm.message
    };
  }

  const navUrl = 'https://api.bilibili.com/x/web-interface/nav';
  const cookieHeader = await buildEffectiveBilibiliCookieHeader(navUrl, rawCookie);
  try {
    const res = await fetch(navUrl, {
      headers: {
        'User-Agent': BILI_DESKTOP_UA,
        Referer: BILIBILI_REFERER,
        ...(cookieHeader ? { Cookie: cookieHeader } : {})
      },
      signal: AbortSignal.timeout(8000)
    });
    const text = await res.text();
    if (res.status === 412 || /^\s*</.test(text)) {
      return {
        ...norm,
        authState: 'network_blocked',
        verified: false,
        isLogin: false,
        isVip: false,
        verifyMessage: `Bilibili tạm chặn kiểm tra phiên (HTTP ${res.status}). Hãy thử lại sau vài phút.`
      };
    }
    const json = JSON.parse(text);
    const data = json?.data || {};
    const isLogin = Boolean(json?.code === 0 && data.isLogin);
    if (!isLogin) {
      return {
        ...norm,
        authState: 'expired_or_invalid',
        verified: true,
        isLogin: false,
        isVip: false,
        uname: '',
        mid: null,
        level: 0,
        vipStatus: 0,
        vipLabel: '',
        verifyMessage: norm.hasSessData
          ? 'Cookie SESSDATA đã hết hạn hoặc bị Bilibili thu hồi (isLogin = false). Hãy đăng nhập lại và dán Cookie mới.'
          : 'Cookie không chứa SESSDATA hợp lệ nên chưa đăng nhập được vào tài khoản Bilibili.'
      };
    }

    const vipStatus = Number(data.vipStatus) || 0;
    const isVip = vipStatus === 1;
    const vipLabel = data.vip_label?.text || (isVip ? 'Big Member VIP' : 'Tài khoản thường (Không VIP)');
    const vipDueDate = Number(data.vipDueDate) || 0;
    const mid = data.mid ? String(data.mid) : norm.dedeUserId || null;
    const uname = data.uname || '';
    const level = Number(data.level_info?.current_level) || 0;
    const dueStr = vipDueDate > 0 ? ` (hạn ${new Date(vipDueDate).toLocaleDateString('vi-VN')})` : '';
    const noteMissing =
      norm.missingRecommendedKeys.length > 0
        ? ` • Thiếu khóa phụ (${norm.missingRecommendedKeys.join(', ')}), app tự bổ sung buvid3 khi cần.`
        : '';

    return {
      ...norm,
      dedeUserId: mid || norm.dedeUserId,
      authState: isVip ? 'logged_in_vip' : 'logged_in_standard',
      verified: true,
      isLogin: true,
      isVip,
      uname,
      mid,
      level,
      vipStatus,
      vipType: Number(data.vipType) || 0,
      vipLabel,
      vipDueDate,
      verifyMessage: isVip
        ? `Đã xác thực VIP: ${uname} (UID ${mid}, Lv.${level}) — ${vipLabel}${dueStr}. Tải được 1080P+/4K & Bangumi VIP.${noteMissing}`
        : `Đã xác thực tài khoản thường: ${uname} (UID ${mid}, Lv.${level}) — Không VIP. Tải được 1080P công khai; video VIP/Sạc pin UPOWER chỉ phát xem thử.${noteMissing}`
    };
  } catch (err) {
    return {
      ...norm,
      authState: 'verify_error',
      verified: false,
      isLogin: false,
      isVip: false,
      verifyMessage: `Không thể kết nối xác minh Cookie với Bilibili: ${redactBiliSecrets(err.message)}`
    };
  }
}

/* ==================== WBI SIGNER ==================== */

let cachedWbiKeys = null;
let cachedWbiAt = 0;
let cachedWbiCookieHash = '';
const WBI_CACHE_TTL_MS = 25 * 60 * 1000;

function extractKeyFromUrl(urlStr) {
  if (!urlStr) return '';
  const base = urlStr.slice(urlStr.lastIndexOf('/') + 1);
  const dotIdx = base.indexOf('.');
  return dotIdx > 0 ? base.slice(0, dotIdx) : base;
}

function getMixinKey(orig) {
  let out = '';
  for (let i = 0; i < MIXIN_KEY_ENC_TAB.length; i++) {
    const idx = MIXIN_KEY_ENC_TAB[i];
    if (idx < orig.length) out += orig[idx];
  }
  return out.slice(0, 32);
}

function signWbiParams(params, imgKey, subKey, wtsOverride = null) {
  const mixinKey = getMixinKey(imgKey + subKey);
  const wts = wtsOverride || Math.floor(Date.now() / 1000);
  const fullParams = { ...params, wts };
  const chrFilter = /[!'()*]/g;
  const query = Object.keys(fullParams)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(fullParams[k]).replace(chrFilter, ''))}`)
    .join('&');
  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

async function getWbiKeys(cookie = '') {
  const cookieHash = cookie ? crypto.createHash('sha1').update(cookie).digest('hex').slice(0, 10) : '';
  if (cachedWbiKeys && cachedWbiCookieHash === cookieHash && Date.now() - cachedWbiAt < WBI_CACHE_TTL_MS) {
    return cachedWbiKeys;
  }
  const navUrl = 'https://api.bilibili.com/x/web-interface/nav';
  const headers = { 'User-Agent': BILI_DESKTOP_UA, Referer: BILIBILI_REFERER };
  const ck = await buildEffectiveBilibiliCookieHeader(navUrl, cookie);
  if (ck) headers.Cookie = ck;

  try {
    const res = await fetch(navUrl, { headers, signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    if (/^\s*</.test(text)) return null;
    const json = JSON.parse(text);
    const wbiImg = json?.data?.wbi_img;
    if (!wbiImg?.img_url || !wbiImg?.sub_url) return null;
    cachedWbiKeys = {
      imgKey: extractKeyFromUrl(wbiImg.img_url),
      subKey: extractKeyFromUrl(wbiImg.sub_url),
      isLogin: Boolean(json?.data?.isLogin),
      uname: json?.data?.uname || '',
      mid: json?.data?.mid || null,
      vipStatus: json?.data?.vipStatus || 0
    };
    cachedWbiAt = Date.now();
    cachedWbiCookieHash = cookieHash;
    return cachedWbiKeys;
  } catch {
    return null;
  }
}

function clearWbiCache() {
  cachedWbiKeys = null;
  cachedWbiAt = 0;
  cachedWbiCookieHash = '';
}

/* ==================== URL PARSER ==================== */

function isBilibiliHost(hostname = '') {
  const h = String(hostname || '').toLowerCase();
  return BILIBILI_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
}

function extractUrlOrIdFromInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return '';
  const trimmed = rawInput.trim();
  if (!trimmed) return '';
  const iframeMatch = trimmed.match(/<iframe[^>]+src=["']([^"']+)["']/i);
  if (iframeMatch && iframeMatch[1]) {
    let src = iframeMatch[1].trim();
    if (src.startsWith('//')) src = `https:${src}`;
    return src;
  }
  const urlMatch = trimmed.match(/https?:\/\/[^\s"'<>\\，。！？；：）】》]+/i);
  if (urlMatch) return urlMatch[0].replace(/[.,;!?)\]}'"`]+$/, '');
  const directBv = trimmed.match(/^(BV[0-9A-Za-z]{10})$/i);
  if (directBv) return `https://www.bilibili.com/video/${directBv[1]}`;
  const directAv = trimmed.match(/^(av\d+)$/i);
  if (directAv) return `https://www.bilibili.com/video/${directAv[1].toLowerCase()}`;
  return trimmed;
}

async function resolveBilibiliRedirect(initialUrl, options = {}) {
  const maxHops = options.maxHops || 6;
  const timeoutMs = options.timeoutMs || 6000;
  let currentUrl = initialUrl;
  const redirectChain = [currentUrl];
  const collectedCookies = [];

  for (let i = 0; i < maxHops; i++) {
    const cookieHeader = options.cookie ? buildCookieHeaderForUrl(currentUrl, options.cookie) : '';
    const headers = {
      'User-Agent': BILI_DESKTOP_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,vi;q=0.7',
      Referer: BILIBILI_REFERER
    };
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    } else if (collectedCookies.length > 0 && isBilibiliHost(new URL(currentUrl).hostname)) {
      headers.Cookie = collectedCookies.join('; ');
    }

    try {
      const res = await fetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      });
      const setCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const c of setCookie) {
        const pair = c.split(';')[0];
        if (pair && !collectedCookies.includes(pair)) collectedCookies.push(pair);
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) break;
        currentUrl = new URL(loc, currentUrl).toString();
        redirectChain.push(currentUrl);
        continue;
      }
      return { finalUrl: currentUrl, redirectChain, status: res.status };
    } catch (err) {
      return { finalUrl: currentUrl, redirectChain, status: 0, error: err.message };
    }
  }
  return { finalUrl: currentUrl, redirectChain, status: 200 };
}

function classifyBilibiliUrl(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error('Đường dẫn URL Bilibili không hợp lệ.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Chỉ hỗ trợ giao thức HTTP/HTTPS.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!isBilibiliHost(host)) {
    throw new Error(`Không phải miền Bilibili hợp lệ: "${host}".`);
  }
  const pathname = parsed.pathname;
  const params = parsed.searchParams;

  if (host === 'bilibili.tv' || host.endsWith('.bilibili.tv')) {
    const mTv = pathname.match(/\/(?:video|play\/[^/]+)\/(\d{5,22})/i) || pathname.match(/\/play\/(\d{5,22})/i);
    return { contentType: 'bilibili_tv', host, videoId: mTv ? mTv[1] : null, cleanUrl: `${parsed.origin}${pathname}`, rawUrl: urlStr };
  }
  if (host === 'b23.tv' || host === 'bili2233.cn') {
    return { contentType: 'shortlink', host, cleanUrl: urlStr, rawUrl: urlStr };
  }
  if (host === 'space.bilibili.com') {
    const mid = pathname.match(/^\/(\d+)/)?.[1] || null;
    if (!mid) throw new Error('Không tìm thấy UID (mid) hợp lệ trong link Space Bilibili.');
    const sid = params.get('sid');
    const listMatch = pathname.match(/\/lists\/(\d+)/);
    const listType = params.get('type');
    if (pathname.includes('/channel/collectiondetail') || (listMatch && listType === 'season')) {
      const seasonId = sid || listMatch?.[1] || null;
      return { contentType: 'collection', collectionKind: 'season', mid, seasonId, cleanUrl: `https://space.bilibili.com/${mid}/lists/${seasonId}?type=season`, rawUrl: urlStr };
    }
    if (pathname.includes('/channel/seriesdetail') || (listMatch && listType === 'series')) {
      const seriesId = sid || listMatch?.[1] || null;
      return { contentType: 'collection', collectionKind: 'series', mid, seriesId, cleanUrl: `https://space.bilibili.com/${mid}/lists/${seriesId}?type=series`, rawUrl: urlStr };
    }
    return { contentType: 'space', mid, cleanUrl: `https://space.bilibili.com/${mid}/video`, rawUrl: urlStr };
  }

  const epMatch = pathname.match(/\/bangumi\/play\/ep(\d+)/i);
  if (epMatch) return { contentType: 'pgc', epId: epMatch[1], seasonId: null, mediaId: null, cleanUrl: `https://www.bilibili.com/bangumi/play/ep${epMatch[1]}`, rawUrl: urlStr };
  const ssMatch = pathname.match(/\/bangumi\/play\/ss(\d+)/i);
  if (ssMatch) return { contentType: 'pgc', epId: null, seasonId: ssMatch[1], mediaId: null, cleanUrl: `https://www.bilibili.com/bangumi/play/ss${ssMatch[1]}`, rawUrl: urlStr };
  const mdMatch = pathname.match(/\/bangumi\/media\/md(\d+)/i);
  if (mdMatch) return { contentType: 'pgc', epId: null, seasonId: null, mediaId: mdMatch[1], cleanUrl: `https://www.bilibili.com/bangumi/media/md${mdMatch[1]}`, rawUrl: urlStr };

  let bvid = params.get('bvid') || null;
  let aid = params.get('aid') || null;
  let pageNum = parseInt(params.get('p') || params.get('page') || '1', 10);
  if (!Number.isFinite(pageNum) || pageNum < 1) pageNum = 1;

  if (!bvid && !aid) bvid = pathname.match(/\/(BV[0-9A-Za-z]{10})\b/i)?.[1] || null;
  if (!bvid && !aid) aid = pathname.match(/\/av(\d+)\b/i)?.[1] || null;

  if (bvid || aid) {
    const videoId = bvid || `av${aid}`;
    const pSuffix = pageNum > 1 ? `?p=${pageNum}` : '';
    return {
      contentType: 'video',
      host,
      bvid,
      aid,
      videoId,
      pageNum,
      cidParam: params.get('cid') || null,
      cleanUrl: `https://www.bilibili.com/video/${videoId}${pSuffix}`,
      embedUrl: bvid
        ? `https://player.bilibili.com/player.html?bvid=${bvid}&p=${pageNum}&high_quality=1&danmaku=0`
        : `https://player.bilibili.com/player.html?aid=${aid}&p=${pageNum}&high_quality=1&danmaku=0`,
      mobileUrl: `https://m.bilibili.com/video/${videoId}${pSuffix}`,
      rawUrl: urlStr
    };
  }

  const listPageMatch = pathname.match(/\/list\/ml(\d+)/i);
  if (listPageMatch) {
    return { contentType: 'medialist', mediaListId: listPageMatch[1], cleanUrl: `https://www.bilibili.com/list/ml${listPageMatch[1]}`, rawUrl: urlStr };
  }

  throw new Error('Không tìm thấy mã BV/AV, tập Bangumi (ep/ss), hoặc danh sách Bilibili hợp lệ trong URL.');
}

async function parseBilibiliInput(rawInput, options = {}) {
  const extracted = extractUrlOrIdFromInput(rawInput);
  if (!extracted || !/^https?:\/\//i.test(extracted)) {
    throw new Error('Vui lòng nhập đường dẫn Bilibili hợp lệ hoặc mã BV/AV.');
  }
  const initialClass = classifyBilibiliUrl(extracted);
  let resolvedUrl = extracted;
  let redirectChain = [extracted];
  if (initialClass.contentType === 'shortlink') {
    const redir = await resolveBilibiliRedirect(extracted, options);
    resolvedUrl = redir.finalUrl || extracted;
    redirectChain = redir.redirectChain || [extracted];
  }
  const finalClass = classifyBilibiliUrl(resolvedUrl);
  if (finalClass.contentType === 'shortlink') {
    throw new Error('Không thể giải mã link rút gọn b23.tv (có thể link hỏng hoặc mạng bị chặn).');
  }
  return { inputRaw: rawInput, extractedUrl: extracted, resolvedUrl, redirectChain, ...finalClass };
}

/* ==================== BILIBILI WEB API & STREAMS ==================== */

async function fetchBilibiliJson(url, cookie = '', options = {}) {
  const retries = options.retries ?? 2;
  const timeoutMs = options.timeoutMs ?? 12000;
  const referer = options.referer || BILIBILI_REFERER;

  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const headers = {
      'User-Agent': BILI_DESKTOP_UA,
      Referer: referer,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
    };
    const ck = await buildEffectiveBilibiliCookieHeader(url, cookie);
    if (ck) headers.Cookie = ck;

    try {
      const res = await fetch(url, { headers, signal: options.signal || AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      if (res.status === 412 || /^\s*</.test(text)) {
        throw Object.assign(
          new Error(
            `Bilibili tạm giới hạn truy cập từ mạng này (HTTP ${res.status}). Hãy chờ vài phút rồi thử lại hoặc dán Cookie tài khoản Bilibili.`
          ),
          { fatal: true, status: res.status }
        );
      }
      if (res.status >= 500 && attempt < retries) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      try {
        return JSON.parse(text);
      } catch {
        throw Object.assign(new Error(`Bilibili trả dữ liệu không phải JSON hợp lệ (HTTP ${res.status}).`), {
          fatal: res.status < 500
        });
      }
    } catch (err) {
      lastErr = err;
      if (err.name === 'AbortError' || err.fatal || attempt >= retries) break;
      await sleep(450 * (attempt + 1));
    }
  }
  throw lastErr || new Error('Không thể kết nối tới API Bilibili.');
}

function parseFrameRate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (s.includes('/')) {
    const [num, den] = s.split('/').map(Number);
    if (num > 0 && den > 0) return Math.round((num / den) * 100) / 100;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function parseLengthStr(lenStr) {
  if (typeof lenStr === 'number') return lenStr;
  const parts = String(lenStr || '').split(':').map(Number);
  if (parts.length === 2 && parts.every(Number.isFinite)) return parts[0] * 60 + parts[1];
  if (parts.length === 3 && parts.every(Number.isFinite)) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function normalizePlayUrlStreams(playData, durationSec = 0) {
  const videoStreams = [];
  const audioStreams = [];
  const progressiveStreams = [];
  const supportFormats = Array.isArray(playData?.support_formats) ? playData.support_formats : [];
  const formatMetaMap = new Map();
  for (const sf of supportFormats) {
    if (sf && typeof sf.quality === 'number') formatMetaMap.set(sf.quality, sf);
  }

  const dash = playData?.dash;
  const isApiPreview = Number(playData?.is_preview) === 1;
  const dashDurationSec = Number(dash?.duration) || 0;

  if (dash && Array.isArray(dash.video)) {
    const effectiveDashDur = dashDurationSec > 0 ? dashDurationSec : durationSec;
    const isDashTruncated =
      isApiPreview ||
      (durationSec >= 30 && dashDurationSec > 0 && dashDurationSec < durationSec * 0.9 && durationSec - dashDurationSec > 10);

    for (const v of dash.video) {
      const url = v.baseUrl || v.base_url;
      if (!url) continue;
      const qn = Number(v.id);
      const qMeta = QUALITY_MAP[qn];
      const sfMeta = formatMetaMap.get(qn);
      const codecMeta = VIDEO_CODEC_MAP[v.codecid] || {
        key: String(v.codecs || 'video').split('.')[0].toLowerCase(),
        name: v.codecs || `Codec ${v.codecid || ''}`.trim()
      };
      const fps = parseFrameRate(v.frameRate || v.frame_rate);
      const bandwidth = Number(v.bandwidth) || 0;
      const estimatedBytes = bandwidth > 0 && effectiveDashDur > 0 ? Math.round((bandwidth * effectiveDashDur) / 8) : null;

      videoStreams.push({
        streamKey: `dash-v-${qn}-${v.codecid || 0}`,
        streamKind: 'dash_video',
        qn,
        qualityLabel: qMeta?.shortLabel || sfMeta?.new_description || sfMeta?.display_desc || `${v.height || qn}P`,
        qualityDetail: qMeta?.label || sfMeta?.new_description || '',
        width: Number(v.width) || null,
        height: Number(v.height) || null,
        fps,
        bandwidth,
        bitrateKbps: bandwidth > 0 ? Math.round(bandwidth / 1000) : null,
        codecid: Number(v.codecid) || null,
        codecKey: codecMeta.key,
        codecName: codecMeta.name,
        codecsRaw: v.codecs || '',
        mimeType: v.mimeType || v.mime_type || 'video/mp4',
        estimatedBytes,
        streamDurationSec: effectiveDashDur || null,
        isPreview: isDashTruncated,
        hasAudio: false,
        requiresMerge: true,
        url,
        backupUrls: (v.backupUrl || v.backup_url || []).filter(Boolean)
      });
    }

    videoStreams.sort((a, b) => {
      if (b.qn !== a.qn) return b.qn - a.qn;
      const codecOrder = { avc: 3, hevc: 2, av1: 1 };
      return (codecOrder[b.codecKey] || 0) - (codecOrder[a.codecKey] || 0);
    });
  }

  const rawAudioCandidates = [];
  if (dash && Array.isArray(dash.audio)) rawAudioCandidates.push(...dash.audio);
  if (dash?.dolby && Array.isArray(dash.dolby.audio)) rawAudioCandidates.push(...dash.dolby.audio);
  if (dash?.flac?.audio && (dash.flac.audio.baseUrl || dash.flac.audio.base_url)) rawAudioCandidates.push(dash.flac.audio);

  const seenAudio = new Set();
  for (const a of rawAudioCandidates) {
    const url = a.baseUrl || a.base_url;
    if (!url) continue;
    const aid = Number(a.id);
    if (seenAudio.has(aid)) continue;
    seenAudio.add(aid);
    const aMeta = AUDIO_QUALITY_MAP[aid];
    const bandwidth = Number(a.bandwidth) || 0;
    const effectiveAudDur = dashDurationSec > 0 ? dashDurationSec : durationSec;
    const bitrateKbps = bandwidth > 0 ? Math.round(bandwidth / 1000) : aMeta?.kbps || null;
    const estimatedBytes = bandwidth > 0 && effectiveAudDur > 0 ? Math.round((bandwidth * effectiveAudDur) / 8) : null;

    audioStreams.push({
      streamKey: `dash-a-${aid}`,
      streamKind: 'dash_audio',
      audioId: aid,
      label: aMeta?.label || `${bitrateKbps || '?'} Kbps`,
      bandwidth,
      bitrateKbps,
      codecsRaw: a.codecs || 'mp4a.40.2',
      mimeType: a.mimeType || a.mime_type || 'audio/mp4',
      ext: aMeta?.ext || 'm4a',
      estimatedBytes,
      streamDurationSec: effectiveAudDur || null,
      url,
      backupUrls: (a.backupUrl || a.backup_url || []).filter(Boolean)
    });
  }
  audioStreams.sort((a, b) => (b.bitrateKbps || 0) - (a.bitrateKbps || 0));

  // Bảo toàn toàn bộ phân đoạn durl[0..N-1]
  if (Array.isArray(playData?.durl) && playData.durl.length > 0) {
    const validSegs = playData.durl
      .filter((seg) => seg && seg.url)
      .map((seg, idx) => ({
        order: Number(seg.order) || idx + 1,
        lengthMs: Number(seg.length) || 0,
        size: Number(seg.size) || 0,
        url: seg.url,
        backupUrls: (seg.backup_url || []).filter(Boolean)
      }));

    if (validSegs.length > 0) {
      const qn = Number(playData.quality) || 64;
      const qMeta = QUALITY_MAP[qn];
      const totalSize = validSegs.reduce((acc, s) => acc + (s.size || 0), 0);
      const totalLengthMs = validSegs.reduce((acc, s) => acc + (s.lengthMs || 0), 0);
      const streamDurationSec = totalLengthMs > 0 ? Math.round(totalLengthMs / 1000) : durationSec || null;
      const isDurlTruncated =
        isApiPreview ||
        (durationSec >= 30 && streamDurationSec > 0 && streamDurationSec < durationSec * 0.9 && durationSec - streamDurationSec > 10);

      progressiveStreams.push({
        streamKey: `mp4-durl-${qn}`,
        streamKind: 'progressive_mp4',
        qn,
        qualityLabel: qMeta?.shortLabel || `${qn}`,
        qualityDetail: `${qMeta?.label || 'MP4'} (${validSegs.length > 1 ? `${validSegs.length} phân đoạn` : 'Ghép sẵn'}${isDurlTruncated ? ' • Xem thử' : ''})`,
        width: null,
        height: null,
        fps: null,
        bandwidth: null,
        bitrateKbps: null,
        codecid: 7,
        codecKey: 'avc',
        codecName: 'H.264 (AVC)',
        codecsRaw: 'avc1',
        mimeType: 'video/mp4',
        estimatedBytes: totalSize || null,
        exactBytes: totalSize || null,
        streamDurationSec,
        isPreview: isDurlTruncated,
        segmentCount: validSegs.length,
        segments: validSegs,
        hasAudio: true,
        requiresMerge: false,
        url: validSegs[0].url,
        backupUrls: validSegs[0].backupUrls
      });
    }
  }

  const unlockedQns = new Set([...videoStreams.map((v) => v.qn), ...progressiveStreams.map((p) => p.qn)]);
  const acceptSet = new Set(Array.isArray(playData?.accept_quality) ? playData.accept_quality.map(Number) : []);
  const hasDashStreams = videoStreams.length > 0;

  const lockedQualities = supportFormats
    .filter((sf) => {
      if (!sf) return false;
      const q = Number(sf.quality);
      if (unlockedQns.has(q)) return false;
      if (!hasDashStreams && acceptSet.has(q)) return false;
      return true;
    })
    .map((sf) => ({
      qn: Number(sf.quality),
      qualityLabel: QUALITY_MAP[sf.quality]?.shortLabel || sf.new_description || `${sf.quality}`,
      reason: QUALITY_MAP[sf.quality]?.requiresVip ? 'Cần Cookie tài khoản VIP Bilibili' : 'Cần Cookie đăng nhập Bilibili'
    }));

  return {
    videoStreams,
    audioStreams,
    progressiveStreams,
    lockedQualities,
    isApiPreview,
    actualQuality: Number(playData?.quality) || null,
    timelengthMs: Number(playData?.timelength) || null,
    durlSegmentCount: Array.isArray(playData?.durl) ? playData.durl.length : 0,
    acceptQuality: Array.isArray(playData?.accept_quality) ? playData.accept_quality : []
  };
}

function buildAccessInfo({ viewData = null, pgcEpisode = null, streams = null, expectedDurationSec = 0 }) {
  const diag = streams?.apiDiagnostics || {};
  const allVideoOpts = [...(streams?.videoStreams || []), ...(streams?.progressiveStreams || [])];
  const maxStreamDur = allVideoOpts.reduce((mx, s) => Math.max(mx, Number(s.streamDurationSec) || 0), 0);
  const anyStreamPreview = allVideoOpts.some((s) => Boolean(s.isPreview)) || Boolean(streams?.isApiPreview);
  const isTruncatedVsExpected =
    expectedDurationSec >= 30 && maxStreamDur > 0 && maxStreamDur < expectedDurationSec * 0.9 && expectedDurationSec - maxStreamDur > 10;

  if (diag.pgcPlayCode === -10403) {
    return {
      status: ACCESS_STATUS.REGION_BLOCKED,
      reasonCode: 'REGION_BLOCKED',
      isPreviewOnly: false,
      isUpowerExclusive: false,
      hasUpowerAccess: false,
      isVipContent: Boolean(pgcEpisode && (pgcEpisode.status === 13 || /会员|VIP/i.test(pgcEpisode.badge || ''))),
      expectedDurationSec,
      availableDurationSec: 0,
      userMessage: `Nội dung Bangumi/PGC bị Bilibili giới hạn khu vực địa lý (mã -10403: ${diag.pgcPlayMsg || 'Không khả dụng tại khu vực hiện tại'}).`
    };
  }

  const isUpowerExclusive = Boolean(viewData?.is_upower_exclusive);
  const hasUpowerAccess = Boolean(viewData?.is_upower_play);
  const isUpowerPreview = Boolean(viewData?.is_upower_preview);

  if (isUpowerExclusive && !hasUpowerAccess) {
    const availText =
      maxStreamDur > 0 && expectedDurationSec > 0
        ? ` (${fmtMinSec(maxStreamDur)} / ${fmtMinSec(expectedDurationSec)} — ${Math.round((maxStreamDur / expectedDurationSec) * 100)}%)`
        : '';
    return {
      status: allVideoOpts.length > 0 ? ACCESS_STATUS.PREVIEW_ONLY : ACCESS_STATUS.RESTRICTED,
      reasonCode: 'UPOWER_EXCLUSIVE',
      isPreviewOnly: isUpowerPreview || isTruncatedVsExpected || allVideoOpts.length > 0,
      isUpowerExclusive: true,
      hasUpowerAccess: false,
      isVipContent: false,
      expectedDurationSec,
      availableDurationSec: maxStreamDur || 0,
      userMessage: `Video thuộc nhóm Hội viên Sạc pin (充电 / UPOWER) của kênh "${viewData?.owner?.name || 'UP chủ'}". Tài khoản hiện tại chưa có quyền Sạc pin của kênh này nên Bilibili chỉ cấp đoạn xem thử${availText}.`
    };
  }

  const isUgcPaid = Boolean(
    viewData?.rights?.pay === 1 ||
      viewData?.rights?.ugc_pay === 1 ||
      viewData?.rights?.arc_pay === 1 ||
      viewData?.is_chargeable_season ||
      viewData?.ugc_season?.is_pay_season
  );
  if (isUgcPaid && (anyStreamPreview || isTruncatedVsExpected || allVideoOpts.length === 0)) {
    const availText = maxStreamDur > 0 && expectedDurationSec > 0 ? ` (${fmtMinSec(maxStreamDur)} / ${fmtMinSec(expectedDurationSec)})` : '';
    return {
      status: allVideoOpts.length > 0 ? ACCESS_STATUS.PREVIEW_ONLY : ACCESS_STATUS.RESTRICTED,
      reasonCode: 'PAID_CONTENT',
      isPreviewOnly: allVideoOpts.length > 0,
      isUpowerExclusive: false,
      hasUpowerAccess: false,
      isVipContent: false,
      expectedDurationSec,
      availableDurationSec: maxStreamDur || 0,
      userMessage: `Video thuộc nội dung trả phí trên Bilibili. Tài khoản hiện tại chỉ nhận được đoạn xem thử${availText} hoặc không có quyền xem toàn bộ.`
    };
  }

  const isPgcVip = Boolean(pgcEpisode && (pgcEpisode.status === 13 || /会员|VIP/i.test(pgcEpisode.badge || '')));
  if (isPgcVip && (anyStreamPreview || isTruncatedVsExpected || allVideoOpts.length === 0)) {
    const availText = maxStreamDur > 0 && expectedDurationSec > 0 ? ` (${fmtMinSec(maxStreamDur)} / ${fmtMinSec(expectedDurationSec)})` : '';
    return {
      status: allVideoOpts.length > 0 ? ACCESS_STATUS.PREVIEW_ONLY : ACCESS_STATUS.RESTRICTED,
      reasonCode: 'VIP_REQUIRED',
      isPreviewOnly: allVideoOpts.length > 0,
      isUpowerExclusive: false,
      hasUpowerAccess: false,
      isVipContent: true,
      expectedDurationSec,
      availableDurationSec: maxStreamDur || 0,
      userMessage: `Tập Bangumi này yêu cầu Big Member VIP Bilibili${pgcEpisode.badge ? ` (${pgcEpisode.badge})` : ''}. Tài khoản hiện tại chỉ nhận được bản xem thử${availText}.`
    };
  }

  if (anyStreamPreview || isTruncatedVsExpected) {
    const availText =
      maxStreamDur > 0 && expectedDurationSec > 0
        ? ` (${fmtMinSec(maxStreamDur)} / ${fmtMinSec(expectedDurationSec)} — ${Math.round((maxStreamDur / expectedDurationSec) * 100)}%)`
        : '';
    return {
      status: ACCESS_STATUS.PREVIEW_ONLY,
      reasonCode: 'TRUNCATED_PREVIEW',
      isPreviewOnly: true,
      isUpowerExclusive,
      hasUpowerAccess,
      isVipContent: isPgcVip,
      expectedDurationSec,
      availableDurationSec: maxStreamDur || 0,
      userMessage: `Bilibili chỉ trả về luồng xem thử${availText}, ngắn hơn thời lượng gốc. Hãy kiểm tra Cookie / quyền VIP hoặc Sạc pin UPOWER.`
    };
  }

  return {
    status: ACCESS_STATUS.FULL,
    reasonCode: 'FREE',
    isPreviewOnly: false,
    isUpowerExclusive,
    hasUpowerAccess,
    isVipContent: isPgcVip,
    expectedDurationSec,
    availableDurationSec: maxStreamDur || expectedDurationSec,
    userMessage: ''
  };
}

async function fetchPlayUrlQualities({ bvid = null, aid = null, cid, epId = null, durationSec = 0, cookie = '' }) {
  if (!cid) throw new Error('Thiếu CID để truy vấn chất lượng luồng phát Bilibili.');

  let dashData = null;
  let html5Data = null;
  const apiDiagnostics = {
    requestedQn: 127,
    wbiPlayCode: null,
    wbiPlayMsg: '',
    fallbackDashCode: null,
    html5PlayCode: null,
    pgcPlayCode: null,
    pgcPlayMsg: '',
    actualQuality: null,
    timelengthMs: null,
    isPreviewFlag: false,
    durlSegmentCount: 0
  };

  if (epId) {
    const pgcUrl = `https://api.bilibili.com/pgc/player/web/v2/playurl?ep_id=${encodeURIComponent(epId)}&cid=${encodeURIComponent(cid)}&qn=127&fnval=${DASH_FULL_FNVAL}&fnver=0&fourk=1`;
    const pgcJson = await fetchBilibiliJson(pgcUrl, cookie).catch((err) => ({ code: -1, message: err.message }));
    apiDiagnostics.pgcPlayCode = pgcJson?.code ?? null;
    apiDiagnostics.pgcPlayMsg = pgcJson?.message || '';
    if (pgcJson && pgcJson.code === 0) {
      dashData = pgcJson.result?.video_info || pgcJson.result || pgcJson.data || null;
    }
  } else {
    const baseParams = {
      ...(bvid ? { bvid } : { aid }),
      cid,
      qn: 127,
      fnval: DASH_FULL_FNVAL,
      fnver: 0,
      fourk: 1,
      otype: 'json'
    };
    if (!cookie) baseParams.try_look = 1;

    const wbiKeys = await getWbiKeys(cookie);
    if (wbiKeys) {
      const signedQuery = signWbiParams(baseParams, wbiKeys.imgKey, wbiKeys.subKey);
      const wbiJson = await fetchBilibiliJson(`https://api.bilibili.com/x/player/wbi/playurl?${signedQuery}`, cookie).catch((err) => ({
        code: -1,
        message: err.message
      }));
      apiDiagnostics.wbiPlayCode = wbiJson?.code ?? null;
      apiDiagnostics.wbiPlayMsg = wbiJson?.message || '';
      if (wbiJson && wbiJson.code === 0 && wbiJson.data) dashData = wbiJson.data;
    }

    if (!dashData) {
      const qs = new URLSearchParams(baseParams).toString();
      const dashJson = await fetchBilibiliJson(`https://api.bilibili.com/x/player/playurl?${qs}`, cookie).catch(() => null);
      apiDiagnostics.fallbackDashCode = dashJson?.code ?? null;
      if (dashJson && dashJson.code === 0 && dashJson.data) dashData = dashJson.data;
    }

    const idParam = bvid ? `bvid=${encodeURIComponent(bvid)}` : `aid=${encodeURIComponent(aid)}`;
    const html5UrlHd = `https://api.bilibili.com/x/player/playurl?${idParam}&cid=${encodeURIComponent(cid)}&qn=80&fnval=1&platform=html5&high_quality=1`;
    const html5UrlFast = `https://api.bilibili.com/x/player/playurl?${idParam}&cid=${encodeURIComponent(cid)}&qn=16&fnval=1&platform=html5&high_quality=0`;
    const [html5JsonHd, html5JsonFast] = await Promise.all([
      fetchBilibiliJson(html5UrlHd, cookie).catch(() => null),
      fetchBilibiliJson(html5UrlFast, cookie).catch(() => null)
    ]);
    apiDiagnostics.html5PlayCode = html5JsonHd?.code ?? null;
    html5Data = [html5JsonHd, html5JsonFast]
      .filter((x) => x && x.code === 0 && x.data)
      .map((x) => x.data);
  }

  const primaryNorm = dashData ? normalizePlayUrlStreams(dashData, durationSec) : null;
  const html5Norms = Array.isArray(html5Data) ? html5Data.map((hd) => normalizePlayUrlStreams(hd, durationSec)) : [];

  const videoStreams = primaryNorm?.videoStreams || [];
  const audioStreams = primaryNorm?.audioStreams || [];
  const progressiveStreams = [
    ...(primaryNorm?.progressiveStreams || []),
    ...html5Norms.flatMap((n) => n.progressiveStreams || [])
  ].filter((item, idx, arr) => arr.findIndex((x) => x.qn === item.qn || x.url === item.url) === idx);
  progressiveStreams.sort((a, b) => (b.qn || 0) - (a.qn || 0));

  const availableQns = new Set([...videoStreams.map((v) => v.qn), ...progressiveStreams.map((p) => p.qn)]);
  const lockedQualities = (primaryNorm?.lockedQualities || []).filter((lq) => !availableQns.has(lq.qn));

  apiDiagnostics.actualQuality = primaryNorm?.actualQuality ?? progressiveStreams[0]?.qn ?? null;
  apiDiagnostics.timelengthMs = primaryNorm?.timelengthMs ?? null;
  apiDiagnostics.isPreviewFlag = Boolean(primaryNorm?.isApiPreview);
  apiDiagnostics.durlSegmentCount = primaryNorm?.durlSegmentCount || progressiveStreams[0]?.segmentCount || 0;

  return {
    videoStreams,
    audioStreams,
    progressiveStreams,
    lockedQualities,
    isApiPreview: Boolean(primaryNorm?.isApiPreview),
    apiDiagnostics,
    hasDash: videoStreams.length > 0,
    hasProgressive: progressiveStreams.length > 0,
    engine: videoStreams.length > 0 ? 'Bilibili WBI DASH (fnval=4048) + HTML5 MP4' : 'Bilibili HTML5 Progressive MP4'
  };
}

async function fetchStandardVideoInfo(parsedUrl, cookie = '') {
  const queryParam = parsedUrl.bvid
    ? `bvid=${encodeURIComponent(parsedUrl.bvid)}`
    : `aid=${encodeURIComponent(parsedUrl.aid)}`;
  const viewJson = await fetchBilibiliJson(`https://api.bilibili.com/x/web-interface/view?${queryParam}`, cookie, {
    referer: parsedUrl.cleanUrl || BILIBILI_REFERER
  });

  if (viewJson.code !== 0 || !viewJson.data) {
    if (viewJson.code === -404 || viewJson.code === 62002) {
      throw new Error('Video Bilibili không tồn tại, đã bị xóa hoặc bị ẩn bởi tác giả.');
    }
    if (viewJson.code === -403) {
      throw new Error('Video bị giới hạn quyền truy cập (cần Cookie đăng nhập hoặc quyền thành viên).');
    }
    throw new Error(`Bilibili API trả lỗi (${viewJson.code}): ${viewJson.message || 'Không xác định'}`);
  }

  const d = viewJson.data;
  const pages = Array.isArray(d.pages)
    ? d.pages.map((p) => ({
        page: Number(p.page),
        cid: Number(p.cid),
        title: p.part || `Phần ${p.page}`,
        duration: Number(p.duration) || 0,
        dimension: p.dimension || null,
        url: `https://www.bilibili.com/video/${d.bvid}${p.page > 1 ? `?p=${p.page}` : ''}`
      }))
    : [];

  const targetPageNum = parsedUrl.pageNum || 1;
  const selectedPage =
    pages.find((p) => p.page === targetPageNum) ||
    pages[0] || { page: 1, cid: Number(d.cid), title: d.title, duration: Number(d.duration) || 0 };

  const cid = selectedPage.cid || Number(d.cid);
  const partDuration = selectedPage.duration || Number(d.duration) || 0;

  const streams = await fetchPlayUrlQualities({ bvid: d.bvid, aid: d.aid, cid, durationSec: partDuration, cookie });

  let playlist = null;
  if (d.ugc_season && Array.isArray(d.ugc_season.sections)) {
    const episodes = [];
    for (const sec of d.ugc_season.sections) {
      for (const ep of sec.episodes || []) {
        episodes.push({
          bvid: ep.bvid,
          aid: ep.aid,
          cid: ep.cid,
          title: ep.title || ep.arc?.title || ep.bvid,
          duration: Number(ep.arc?.duration || ep.page?.duration) || 0,
          cover: normalizeHttps(ep.arc?.pic || ''),
          url: `https://www.bilibili.com/video/${ep.bvid}`
        });
      }
    }
    if (episodes.length > 0) {
      playlist = {
        type: 'ugc_season',
        seasonId: d.ugc_season.id,
        title: d.ugc_season.title || 'Bộ sưu tập',
        cover: normalizeHttps(d.ugc_season.cover || ''),
        totalEpisodes: episodes.length,
        episodes
      };
    }
  }

  const accessInfo = buildAccessInfo({ viewData: d, streams, expectedDurationSec: partDuration });
  const partLabel = pages.length > 1 ? ` [P${selectedPage.page}: ${selectedPage.title}]` : '';

  return {
    contentType: 'video',
    bvid: d.bvid,
    aid: d.aid ? String(d.aid) : null,
    videoId: d.bvid,
    cid: String(cid),
    title: `${d.title}${partLabel}`,
    rawTitle: d.title,
    description: d.desc || '',
    tname: d.tname || '',
    pubdate: Number(d.pubdate) || null,
    pubdateText: d.pubdate ? new Date(d.pubdate * 1000).toLocaleString('vi-VN') : null,
    author: d.owner?.name || 'Bilibili User',
    authorMid: d.owner?.mid ? String(d.owner.mid) : null,
    authorAvatar: normalizeHttps(d.owner?.face || ''),
    cover: normalizeHttps(d.pic || ''),
    duration: partDuration,
    totalDuration: Number(d.duration) || partDuration,
    stats: {
      views: d.stat?.view ?? 0,
      likes: d.stat?.like ?? 0,
      coins: d.stat?.coin ?? 0,
      favorites: d.stat?.favorite ?? 0,
      shares: d.stat?.share ?? 0,
      comments: d.stat?.reply ?? 0,
      danmaku: d.stat?.danmaku ?? 0
    },
    pages,
    selectedPageNum: selectedPage.page,
    playlist,
    accessInfo,
    cleanUrl: `https://www.bilibili.com/video/${d.bvid}${selectedPage.page > 1 ? `?p=${selectedPage.page}` : ''}`,
    embedUrl: `https://player.bilibili.com/player.html?bvid=${d.bvid}&cid=${cid}&p=${selectedPage.page}&high_quality=1&danmaku=0`,
    streams
  };
}

async function fetchPgcInfo(parsedUrl, cookie = '') {
  let seasonId = parsedUrl.seasonId;
  const epId = parsedUrl.epId;
  if (!seasonId && !epId && parsedUrl.mediaId) {
    const mJson = await fetchBilibiliJson(
      `https://api.bilibili.com/pgc/review/user?media_id=${encodeURIComponent(parsedUrl.mediaId)}`,
      cookie
    );
    seasonId = mJson?.result?.media?.season_id ? String(mJson.result.media.season_id) : null;
  }
  const query = epId ? `ep_id=${encodeURIComponent(epId)}` : `season_id=${encodeURIComponent(seasonId)}`;
  const pgcJson = await fetchBilibiliJson(`https://api.bilibili.com/pgc/view/web/season?${query}`, cookie);
  if (pgcJson.code !== 0 || !pgcJson.result) {
    throw new Error(`Không lấy được thông tin Bangumi/PGC (${pgcJson.code}): ${pgcJson.message || 'Không tồn tại hoặc bị giới hạn khu vực.'}`);
  }
  const r = pgcJson.result;
  const episodes = (Array.isArray(r.episodes) ? r.episodes : []).map((ep, idx) => ({
    index: idx + 1,
    epId: String(ep.id || ep.ep_id),
    bvid: ep.bvid || '',
    aid: ep.aid ? String(ep.aid) : null,
    cid: ep.cid ? String(ep.cid) : null,
    title: ep.show_title || ep.long_title || ep.title || `Tập ${idx + 1}`,
    duration: ep.duration ? Math.round(ep.duration / 1000) : 0,
    cover: normalizeHttps(ep.cover || r.cover || ''),
    badge: ep.badge || '',
    status: Number(ep.status) || 0,
    url: `https://www.bilibili.com/bangumi/play/ep${ep.id || ep.ep_id}`
  }));

  const currentEp = (epId && episodes.find((e) => e.epId === String(epId))) || episodes[0];
  if (!currentEp || !currentEp.cid) {
    throw new Error('Không tìm thấy tập phim hợp lệ trong mùa Bangumi này.');
  }

  const streams = await fetchPlayUrlQualities({
    bvid: currentEp.bvid || null,
    aid: currentEp.aid || null,
    cid: currentEp.cid,
    epId: currentEp.epId,
    durationSec: currentEp.duration || 0,
    cookie
  });
  const accessInfo = buildAccessInfo({ pgcEpisode: currentEp, streams, expectedDurationSec: currentEp.duration || 0 });

  return {
    contentType: 'pgc',
    bvid: currentEp.bvid || null,
    aid: currentEp.aid || null,
    videoId: `ep${currentEp.epId}`,
    epId: currentEp.epId,
    seasonId: String(r.season_id || seasonId || ''),
    cid: currentEp.cid,
    title: `${r.season_title || r.title || 'Bangumi'} - ${currentEp.title}`,
    description: r.evaluate || '',
    pubdate: null,
    pubdateText: r.publish?.pub_time_show || null,
    author: r.up_info?.uname || 'Bilibili PGC',
    authorMid: r.up_info?.mid ? String(r.up_info.mid) : null,
    authorAvatar: normalizeHttps(r.up_info?.avatar || ''),
    cover: normalizeHttps(currentEp.cover || r.cover || ''),
    duration: currentEp.duration,
    stats: {
      views: r.stat?.views ?? 0,
      likes: r.stat?.likes ?? 0,
      coins: r.stat?.coins ?? 0,
      favorites: r.stat?.favorites ?? 0,
      shares: r.stat?.share ?? 0,
      comments: r.stat?.reply ?? 0,
      danmaku: r.stat?.danmakus ?? 0
    },
    pages: [],
    playlist: {
      type: 'pgc_season',
      seasonId: String(r.season_id || ''),
      title: r.season_title || r.title || 'Bangumi',
      cover: normalizeHttps(r.cover || ''),
      totalEpisodes: episodes.length,
      episodes
    },
    accessInfo,
    cleanUrl: currentEp.url,
    embedUrl: null,
    streams
  };
}

async function fetchCollectionInfo(parsedUrl, cookie = '') {
  let title = 'Danh sách phát Bilibili';
  let episodes = [];

  if (parsedUrl.collectionKind === 'season') {
    const j = await fetchBilibiliJson(
      `https://api.bilibili.com/x/polymer/web-space/seasons_archives_list?mid=${encodeURIComponent(parsedUrl.mid)}&season_id=${encodeURIComponent(parsedUrl.seasonId)}&sort_reverse=false&page_num=1&page_size=50`,
      cookie
    );
    if (j.code !== 0 || !j.data) throw new Error(`Không đọc được Collection (${j.code}): ${j.message || ''}`);
    title = j.data.meta?.name || title;
    episodes = (j.data.archives || []).map((a) => ({
      bvid: a.bvid, aid: String(a.aid), title: a.title, duration: Number(a.duration) || 0,
      cover: normalizeHttps(a.pic || ''), views: a.stat?.view ?? 0, url: `https://www.bilibili.com/video/${a.bvid}`
    }));
  } else if (parsedUrl.collectionKind === 'series') {
    const j = await fetchBilibiliJson(
      `https://api.bilibili.com/x/series/archives?mid=${encodeURIComponent(parsedUrl.mid)}&series_id=${encodeURIComponent(parsedUrl.seriesId)}&only_normal=true&sort=desc&pn=1&ps=50`,
      cookie
    );
    if (j.code !== 0 || !j.data) throw new Error(`Không đọc được Series (${j.code}): ${j.message || ''}`);
    episodes = (j.data.archives || []).map((a) => ({
      bvid: a.bvid, aid: String(a.aid), title: a.title, duration: Number(a.duration) || 0,
      cover: normalizeHttps(a.pic || ''), views: a.stat?.view ?? 0, url: `https://www.bilibili.com/video/${a.bvid}`
    }));
  } else if (parsedUrl.mediaListId) {
    const j = await fetchBilibiliJson(
      `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${encodeURIComponent(parsedUrl.mediaListId)}&pn=1&ps=40&platform=web`,
      cookie
    );
    if (j.code !== 0 || !j.data) throw new Error(`Không đọc được Medialist (${j.code}): ${j.message || ''}`);
    title = j.data.info?.title || title;
    episodes = (j.data.medias || []).map((m) => ({
      bvid: m.bvid, aid: String(m.id), title: m.title, duration: Number(m.duration) || 0,
      cover: normalizeHttps(m.cover || ''), views: m.cnt_info?.play ?? 0, url: `https://www.bilibili.com/video/${m.bvid}`
    }));
  }

  if (episodes.length === 0) {
    throw new Error('Danh sách phát không có video công khai hoặc yêu cầu Cookie đăng nhập.');
  }

  const firstParsed = await parseBilibiliInput(episodes[0].url, { cookie });
  const firstInfo = await fetchStandardVideoInfo(firstParsed, cookie);
  firstInfo.playlist = { type: parsedUrl.collectionKind || 'medialist', title, totalEpisodes: episodes.length, episodes };
  return firstInfo;
}

function extractViaYtDlpRaw(targetUrl, cookie = '') {
  return new Promise((resolve, reject) => {
    const bin = getYtDlpPath();
    const ffmpegPath = getFfmpegPath();
    const referer = /bilibili\.tv/i.test(targetUrl) ? 'https://www.bilibili.tv/' : BILIBILI_REFERER;
    const args = [
      '--dump-single-json', '--no-playlist', '--no-warnings', '--no-check-certificates',
      '--socket-timeout', '15', '--referer', referer, '--user-agent', BILI_DESKTOP_UA
    ];
    if (ffmpegPath) args.push('--ffmpeg-location', ffmpegPath);
    let tmpCookieFile = null;
    if (cookie && isBilibiliCookieAllowedUrl(targetUrl)) {
      tmpCookieFile = createTempNetscapeCookieFile(cookie);
      if (tmpCookieFile) args.push('--cookies', tmpCookieFile);
    }
    args.push(targetUrl);

    const cleanup = (timer) => {
      clearTimeout(timer);
      if (tmpCookieFile && fs.existsSync(tmpCookieFile)) {
        try { fs.unlinkSync(tmpCookieFile); } catch {}
      }
    };

    let proc;
    try {
      proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      cleanup(null);
      return reject(err);
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      cleanup(timer);
      reject(new Error('yt-dlp phân tích Bilibili quá thời gian chờ (25s).'));
    }, 25000);

    proc.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    proc.on('error', (err) => { cleanup(timer); reject(new Error(`Không chạy được yt-dlp: ${err.message}`)); });
    proc.on('close', (code) => {
      cleanup(timer);
      if (code !== 0 || !stdout.trim()) {
        return reject(new Error(redactBiliSecrets(stderr.trim() || `yt-dlp exited with code ${code}`)));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(new Error(`Lỗi đọc JSON từ yt-dlp: ${e.message}`));
      }
    });
  });
}

async function fetchBilibiliTvInfo(parsedUrl, cookie = '') {
  const info = await extractViaYtDlpRaw(parsedUrl.cleanUrl, cookie);
  const videoStreams = [];
  const audioStreams = [];
  const progressiveStreams = [];

  for (const f of Array.isArray(info.formats) ? info.formats : []) {
    if (!f.url) continue;
    const hasVideo = f.vcodec !== 'none' && (Boolean(f.vcodec) || Boolean(f.height) || Boolean(f.width));
    const hasAudio = Boolean(f.acodec && f.acodec !== 'none');
    const codecStr = String(f.vcodec || '');
    const codecKey = codecStr.startsWith('avc') ? 'avc' : codecStr.startsWith('hev') || codecStr.startsWith('hvc') ? 'hevc' : codecStr.startsWith('av01') ? 'av1' : 'other';

    if (hasVideo && hasAudio) {
      progressiveStreams.push({
        streamKey: `yt-prog-${f.format_id}`, streamKind: 'progressive_mp4', qn: f.height || 0,
        qualityLabel: f.height ? `${f.height}P` : f.format_note || 'HD',
        qualityDetail: `${f.format_note || ''} (Bilibili.tv)`.trim(),
        width: f.width || null, height: f.height || null, fps: f.fps || null,
        bitrateKbps: f.tbr ? Math.round(f.tbr) : null, codecKey, codecName: codecStr || 'MP4',
        codecsRaw: codecStr, estimatedBytes: f.filesize || f.filesize_approx || null,
        hasAudio: true, requiresMerge: false, url: f.url, backupUrls: []
      });
    } else if (hasVideo) {
      videoStreams.push({
        streamKey: `yt-v-${f.format_id}`, streamKind: 'dash_video', qn: f.height || 0,
        qualityLabel: f.height ? `${f.height}P` : f.format_note || 'Video',
        qualityDetail: f.format_note || '',
        width: f.width || null, height: f.height || null, fps: f.fps || null,
        bitrateKbps: f.vbr ? Math.round(f.vbr) : null, codecKey, codecName: codecKey === 'avc' ? 'H.264 (AVC)' : codecKey === 'hevc' ? 'H.265 (HEVC)' : codecStr || 'Video',
        codecsRaw: codecStr, estimatedBytes: f.filesize || f.filesize_approx || null,
        hasAudio: false, requiresMerge: true, url: f.url, backupUrls: []
      });
    } else if (hasAudio) {
      audioStreams.push({
        streamKey: `yt-a-${f.format_id}`, streamKind: 'dash_audio', audioId: f.format_id,
        label: f.abr ? `${Math.round(f.abr)} Kbps AAC` : f.format_note || 'Audio',
        bitrateKbps: f.abr ? Math.round(f.abr) : null, codecsRaw: f.acodec || 'aac',
        ext: f.ext || 'm4a', estimatedBytes: f.filesize || f.filesize_approx || null,
        url: f.url, backupUrls: []
      });
    }
  }
  videoStreams.sort((a, b) => {
    if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
    const order = { avc: 3, hevc: 2, av1: 1 };
    return (order[b.codecKey] || 0) - (order[a.codecKey] || 0);
  });
  audioStreams.sort((a, b) => (b.bitrateKbps || 0) - (a.bitrateKbps || 0));

  return {
    contentType: 'bilibili_tv',
    bvid: null,
    aid: null,
    videoId: String(info.id || parsedUrl.videoId || 'bilibili_tv'),
    cid: null,
    title: info.title || 'Bilibili.tv Video',
    description: info.description || '',
    pubdate: info.timestamp || null,
    author: info.uploader || info.channel || 'Bilibili.tv',
    authorAvatar: '',
    cover: normalizeHttps(info.thumbnail || ''),
    duration: Math.round(info.duration || 0),
    stats: { views: info.view_count ?? 0, likes: info.like_count ?? 0, comments: info.comment_count ?? 0 },
    pages: [],
    playlist: null,
    accessInfo: { status: ACCESS_STATUS.FULL, reasonCode: 'FREE', isPreviewOnly: false, expectedDurationSec: Math.round(info.duration || 0), availableDurationSec: Math.round(info.duration || 0), userMessage: '' },
    cleanUrl: parsedUrl.cleanUrl,
    embedUrl: null,
    streams: {
      videoStreams, audioStreams, progressiveStreams, lockedQualities: [],
      hasDash: videoStreams.length > 0, hasProgressive: progressiveStreams.length > 0,
      engine: 'Bilibili.tv yt-dlp + Range/FFmpeg Engine'
    }
  };
}

/** Quét danh sách video tải lên của 1 kênh UP chủ qua WBI Space API (/x/space/wbi/arc/search). */
async function fetchSpaceArcPageViaWbi({ mid, page = 1, pageSize = 20, cookie = '', signal = null }) {
  const wbiKeys = await getWbiKeys(cookie);
  if (!wbiKeys) return { ok: false, items: [], hasMore: false, total: null, code: null, message: 'Không lấy được khóa WBI.' };

  const query = signWbiParams({ mid, ps: pageSize, tid: 0, pn: page, order: 'pubdate', platform: 'web' }, wbiKeys.imgKey, wbiKeys.subKey);
  const arcUrl = `https://api.bilibili.com/x/space/wbi/arc/search?${query}`;
  try {
    const j = await fetchBilibiliJson(arcUrl, cookie, { referer: `https://space.bilibili.com/${mid}/video`, signal, retries: 1 });
    if (j && j.code === 0 && Array.isArray(j.data?.list?.vlist)) {
      const total = Number(j.data.page?.count) || null;
      const items = j.data.list.vlist.map((v) => ({
        videoId: v.bvid,
        bvid: v.bvid,
        aid: String(v.aid),
        title: v.title || `Bilibili ${v.bvid}`,
        cover: normalizeHttps(v.pic || ''),
        duration: parseLengthStr(v.length),
        views: Number(v.play) || 0,
        pubdate: Number(v.created) || 0,
        publishedAt: v.created ? new Date(v.created * 1000).toISOString().slice(0, 10) : '',
        url: `https://www.bilibili.com/video/${v.bvid}`,
        downloadable: true,
        statusNote: 'Video tải lên (WBI API)'
      }));
      return { ok: true, items, hasMore: total !== null ? page * pageSize < total : items.length >= pageSize, total };
    }
    return { ok: false, items: [], hasMore: false, total: null, code: j?.code ?? -1, message: j?.message || 'WBI Space API không trả vlist.' };
  } catch (err) {
    return { ok: false, items: [], hasMore: false, total: null, code: err.status || -1, message: redactBiliSecrets(err.message) };
  }
}

async function analyzeBilibiliUrl(rawInput, options = {}) {
  const cookie = options.cookie || '';
  const parsed = await parseBilibiliInput(rawInput, { cookie });
  if (parsed.contentType === 'space') {
    throw new Error(`Đây là link trang cá nhân UP chủ Bilibili (UID ${parsed.mid}). Hãy chuyển sang tab "👤 Quét Tài khoản" để quét và tải hàng loạt.`);
  }
  if (parsed.contentType === 'pgc') return { success: true, contentType: 'pgc', parsed, data: await fetchPgcInfo(parsed, cookie) };
  if (parsed.contentType === 'collection' || parsed.contentType === 'medialist') {
    return { success: true, contentType: 'collection', parsed, data: await fetchCollectionInfo(parsed, cookie) };
  }
  if (parsed.contentType === 'bilibili_tv') {
    return { success: true, contentType: 'bilibili_tv', parsed, data: await fetchBilibiliTvInfo(parsed, cookie) };
  }
  return { success: true, contentType: 'video', parsed, data: await fetchStandardVideoInfo(parsed, cookie) };
}

function pickBestCompatibleAudio(audioStreams = []) {
  if (!Array.isArray(audioStreams) || audioStreams.length === 0) return null;
  // Ưu tiên AAC (mp4a / m4a) để tương thích tối đa QuickTime, WKWebView, CapCut, Premiere và pipeline lồng tiếng
  const aac = audioStreams.find((a) => a.ext === 'm4a' && Number(a.audioId) !== 30250 && /mp4a|aac/i.test(a.codecsRaw || 'mp4a'));
  return aac || audioStreams[0];
}

function mapBilibiliAnalysisToCnResult(info, platformName = 'Bilibili (哔哩哔哩)') {
  const isBiliTv = info.contentType === 'bilibili_tv';
  const dlReferer = isBiliTv ? 'https://www.bilibili.tv/' : info.cleanUrl || BILIBILI_REFERER;
  const dlOrigin = isBiliTv ? 'https://www.bilibili.tv' : BILIBILI_ORIGIN;
  const dlHeaders = { 'User-Agent': BILI_DESKTOP_UA, Referer: dlReferer, Origin: dlOrigin };

  const streams = info.streams || { videoStreams: [], audioStreams: [], progressiveStreams: [], lockedQualities: [] };
  const bestAudio = pickBestCompatibleAudio(streams.audioStreams);
  const formats = [];

  for (const v of streams.videoStreams || []) {
    const estTotal = (Number(v.estimatedBytes) || 0) + (Number(bestAudio?.estimatedBytes) || 0);
    const fpsPart = v.fps ? ` • ${Math.round(v.fps)}fps` : '';
    const sizePart = estTotal > 0 ? ` • ~${formatSizeMb(estTotal)}` : '';
    const audPart = bestAudio ? ` (+ ${bestAudio.label})` : '';
    const previewPart = v.isPreview ? ' • Bản xem thử' : '';
    formats.push({
      formatId: v.streamKey,
      quality: `${v.qualityLabel} • ${v.codecName}${fpsPart}${sizePart}${audPart}${previewPart}`,
      ext: 'mp4',
      width: v.width,
      height: v.height,
      fps: v.fps,
      vcodec: v.codecsRaw || v.codecKey,
      acodec: bestAudio?.codecsRaw || '',
      size: estTotal || null,
      url: v.url,
      backupUrls: v.backupUrls || [],
      hasAudio: false,
      isDashM4s: true,
      isPreview: Boolean(v.isPreview),
      noWatermark: true,
      headers: dlHeaders,
      biliStream: v,
      biliAudioStream: bestAudio || null
    });
  }

  for (const p of streams.progressiveStreams || []) {
    const sizePart = p.exactBytes || p.estimatedBytes ? ` • ${formatSizeMb(p.exactBytes || p.estimatedBytes)}` : '';
    const segPart = p.segmentCount > 1 ? ` • ${p.segmentCount} phân đoạn` : ' • MP4 Ghép sẵn';
    const previewPart = p.isPreview ? ' • Bản xem thử' : '';
    formats.push({
      formatId: p.streamKey,
      quality: `${p.qualityLabel}${segPart}${sizePart}${previewPart}`,
      ext: 'mp4',
      width: p.width,
      height: p.height,
      vcodec: p.codecsRaw || 'avc1',
      acodec: 'mp4a.40.2',
      size: p.exactBytes || p.estimatedBytes || null,
      url: p.url,
      backupUrls: p.backupUrls || [],
      hasAudio: true,
      isDashM4s: false,
      isPreview: Boolean(p.isPreview),
      noWatermark: true,
      headers: dlHeaders,
      biliStream: p,
      biliAudioStream: null
    });
  }

  const locked = streams.lockedQualities || [];
  const accessInfo = info.accessInfo || { status: ACCESS_STATUS.FULL, isPreviewOnly: false, userMessage: '' };
  const isHardRestricted =
    formats.length === 0 && (accessInfo.status === ACCESS_STATUS.REGION_BLOCKED || accessInfo.status === ACCESS_STATUS.RESTRICTED);

  return {
    platform: 'bilibili',
    platformName,
    contentType: info.contentType || 'video',
    videoId: info.videoId || info.bvid || 'bilibili',
    bvid: info.bvid || null,
    aid: info.aid || null,
    cid: info.cid || null,
    epId: info.epId || null,
    seasonId: info.seasonId || null,
    title: info.title || 'Bilibili Video',
    description: info.description || '',
    tname: info.tname || '',
    pubdate: info.pubdate || null,
    pubdateText: info.pubdateText || null,
    author: info.author || 'Bilibili User',
    authorMid: info.authorMid || null,
    authorAvatar: info.authorAvatar || '',
    cover: info.cover || '',
    duration: Number(info.duration) || 0,
    totalDuration: Number(info.totalDuration) || Number(info.duration) || 0,
    stats: info.stats || {},
    pages: info.pages || [],
    selectedPageNum: info.selectedPageNum || 1,
    playlist: info.playlist || null,
    accessInfo,
    lockedQualities: locked,
    requiresAuthOrGeo: isHardRestricted,
    authHint: isHardRestricted ? accessInfo.userMessage : '',
    cleanUrl: info.cleanUrl || '',
    embedUrl: info.embedUrl || null,
    directVideoUrl: formats[0]?.url || null,
    previewUrl: streams.progressiveStreams?.[0]?.url || null,
    requiresYtDlpMerge: false,
    useNativeBilibiliDownloader: true,
    biliAudioStreams: streams.audioStreams || [],
    apiDiagnostics: streams.apiDiagnostics || null,
    formats,
    downloadHeaders: dlHeaders,
    engine: streams.engine || 'Bilibili WBI DASH + Range/FFmpeg'
  };
}

/** Hàm thay thế drop-in cho parseBilibili(urlInfo, options) của CNdownload. */
async function parseBilibili(urlInfo, options = {}) {
  const input = urlInfo?.resolvedUrl || urlInfo?.inputUrl || (typeof urlInfo === 'string' ? urlInfo : '');
  const cookie = options.cookie || urlInfo?.cookies || '';
  const res = await analyzeBilibiliUrl(input, { cookie });
  return mapBilibiliAnalysisToCnResult(res.data);
}

/* ==================== FFMPEG DEEP PROBE, MUX & CONCAT ==================== */

function parseTimeToSeconds(timeStr) {
  if (!timeStr) return 0;
  const parts = String(timeStr).trim().split(':');
  if (parts.length !== 3) return 0;
  return (parseFloat(parts[0]) || 0) * 3600 + (parseFloat(parts[1]) || 0) * 60 + (parseFloat(parts[2]) || 0);
}

function formatFfmpegError(stderrStr, exitCode) {
  const lower = String(stderrStr || '').toLowerCase();
  if (lower.includes('no space left on device') || lower.includes('enospc')) {
    return 'Ổ đĩa hết dung lượng trống (No space left on device).';
  }
  if (lower.includes('permission denied') || lower.includes('eacces')) {
    return 'Không có quyền ghi file vào thư mục lưu trữ (Permission denied).';
  }
  if (lower.includes('moov atom not found') || lower.includes('invalid data found')) {
    return 'File tải về chưa hoàn chỉnh hoặc bị hỏng cấu trúc (moov atom not found / invalid data).';
  }
  const lines = String(stderrStr || '').trim().split(/\r?\n/).filter(Boolean);
  return lines.slice(-3).join(' | ') || `FFmpeg dừng với mã lỗi ${exitCode}`;
}

function runFfmpegCapture(args, timeoutMs = 25000) {
  return new Promise((resolve) => {
    const ffmpeg = getFfmpegPath() || 'ffmpeg';
    let proc;
    try {
      proc = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (err) {
      return resolve({ code: -1, stderr: '', error: err.message });
    }
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    proc.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      if (stderr.length > 65536) stderr = stderr.slice(-48000);
    });
    proc.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stderr, error: err.message }); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? -2 : code, stderr, timedOut, error: timedOut ? `FFmpeg quá thời gian chờ (${timeoutMs}ms)` : null });
    });
  });
}

function extractLastProcessedTime(stderr) {
  const matches = String(stderr || '').match(/time=(\d{2}:\d{2}:\d{2}\.\d+)/g);
  if (!matches || matches.length === 0) return null;
  return parseTimeToSeconds(matches[matches.length - 1].replace('time=', ''));
}

async function probeBiliMedia(filePath, options = {}) {
  if (!filePath || !fs.existsSync(filePath)) return { valid: false, error: 'File không tồn tại để kiểm tra.' };
  const stat = fs.statSync(filePath);
  if (stat.size < 256) return { valid: false, error: 'File đầu ra rỗng hoặc quá nhỏ (< 256 bytes).' };

  const args = ['-hide_banner', '-i', filePath];
  if (options.verifyDecode) args.push('-c', 'copy', '-f', 'null', '-');
  const res = await runFfmpegCapture(args, 25000);
  if (res.error && res.code < 0) return { valid: false, error: `Không chạy được FFmpeg: ${res.error}` };

  const stderr = res.stderr || '';
  const durMatch = stderr.match(/Duration:\s*(\d{2}:\d{2}:\d{2}\.\d+)/);
  const duration = durMatch ? parseTimeToSeconds(durMatch[1]) : 0;
  const vMatch = stderr.match(/Stream\s+#\d+:\d+[^\n]*Video:\s*([a-zA-Z0-9_]+)(?:\s*\([^)]*\))?(?:\s*\(([a-zA-Z0-9_]+))?/);
  const vcodec = vMatch ? vMatch[1].toLowerCase() : '';
  const vtag = vMatch && vMatch[2] ? vMatch[2].toLowerCase() : '';
  const resMatch = stderr.match(/Stream\s+#\d+:\d+[^\n]*Video:[^\n]*,\s*(\d{2,5})x(\d{2,5})/);
  const aMatch = stderr.match(/Stream\s+#\d+:\d+[^\n]*Audio:\s*([a-zA-Z0-9_]+)/);
  const acodec = aMatch ? aMatch[1].toLowerCase() : '';

  const hasFatal =
    stderr.includes('moov atom not found') ||
    stderr.includes('Invalid data found when processing input') ||
    stderr.includes('partial file');
  let valid = Boolean(vcodec || acodec) && !hasFatal && (options.verifyDecode ? res.code === 0 : true);

  let videoTrackDurationSec = null;
  let audioTrackDurationSec = null;
  let avDriftSec = null;
  let headDecodeOk = null;
  let tailDecodeOk = null;
  const decodeErrors = [];

  if (valid && options.deepCheck) {
    if (vcodec) {
      const rv = await runFfmpegCapture(['-hide_banner', '-i', filePath, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-'], 25000);
      videoTrackDurationSec = extractLastProcessedTime(rv.stderr) ?? duration;
      if (rv.code !== 0) decodeErrors.push(`Demux Video lỗi (mã ${rv.code}): ${formatFfmpegError(rv.stderr, rv.code)}`);
    }
    if (acodec) {
      const ra = await runFfmpegCapture(['-hide_banner', '-i', filePath, '-map', '0:a:0', '-c', 'copy', '-f', 'null', '-'], 25000);
      audioTrackDurationSec = extractLastProcessedTime(ra.stderr) ?? duration;
      if (ra.code !== 0) decodeErrors.push(`Demux Audio lỗi (mã ${ra.code}): ${formatFfmpegError(ra.stderr, ra.code)}`);
    }
    if (videoTrackDurationSec !== null && audioTrackDurationSec !== null) {
      avDriftSec = Number(Math.abs(videoTrackDurationSec - audioTrackDurationSec).toFixed(2));
    }

    const rHead = await runFfmpegCapture(['-hide_banner', '-v', 'error', '-i', filePath, '-t', '2', '-f', 'null', '-'], 20000);
    headDecodeOk = rHead.code === 0 && !/error while decoding|invalid data|corrupt/i.test(rHead.stderr || '');
    if (!headDecodeOk) decodeErrors.push(`Giải mã đoạn đầu thất bại: ${formatFfmpegError(rHead.stderr, rHead.code)}`);

    if (duration > 3) {
      const rTail = await runFfmpegCapture(['-hide_banner', '-v', 'error', '-sseof', '-2', '-i', filePath, '-f', 'null', '-'], 20000);
      tailDecodeOk = rTail.code === 0 && !/error while decoding|invalid data|corrupt/i.test(rTail.stderr || '');
      if (!tailDecodeOk) decodeErrors.push(`Giải mã đoạn cuối thất bại (có thể bị cắt cụt): ${formatFfmpegError(rTail.stderr, rTail.code)}`);
    } else {
      tailDecodeOk = headDecodeOk;
    }

    if (decodeErrors.length > 0) valid = false;
  }

  return {
    valid,
    error: valid ? null : decodeErrors[0] || formatFfmpegError(stderr, res.code),
    fileSize: stat.size,
    duration,
    vcodec,
    vtag,
    acodec,
    width: resMatch ? parseInt(resMatch[1], 10) : null,
    height: resMatch ? parseInt(resMatch[2], 10) : null,
    hasVideo: Boolean(vcodec),
    hasAudio: Boolean(acodec),
    audioStatusText: acodec ? `Có âm thanh (${acodec.toUpperCase()})` : 'Không có luồng âm thanh',
    videoTrackDurationSec,
    audioTrackDurationSec,
    avDriftSec,
    headDecodeOk,
    tailDecodeOk,
    decodeErrors
  };
}

function runFfmpegCommand(args, { totalDuration = 0, onProgress = () => {}, cancelHandle = null } = {}) {
  return new Promise((resolve, reject) => {
    const ffmpeg = getFfmpegPath() || 'ffmpeg';
    const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    let isCancelled = false;

    if (cancelHandle) {
      cancelHandle.killProcess = () => {
        isCancelled = true;
        try {
          proc.kill('SIGTERM');
          setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 400);
        } catch {}
      };
    }

    proc.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderr = (stderr + s).slice(-10000);
      const tm = s.match(/time=(\d{2}:\d{2}:\d{2}\.\d+)/);
      if (tm && totalDuration > 0) {
        onProgress(Math.min(99, Math.round((parseTimeToSeconds(tm[1]) / totalDuration) * 100)));
      }
    });
    proc.on('error', (err) => reject(Object.assign(new Error(`Lỗi khởi chạy FFmpeg: ${err.message}`), { exitCode: -1, stderr })));
    proc.on('close', (code) => {
      if (isCancelled) return reject(new Error('USER_CANCELLED'));
      if (code !== 0) return reject(Object.assign(new Error(formatFfmpegError(stderr, code)), { exitCode: code, stderr }));
      resolve({ exitCode: 0, stderr });
    });
  });
}

async function concatSegments(segmentPaths, outputPath, options = {}) {
  if (!Array.isArray(segmentPaths) || segmentPaths.length === 0) {
    throw new Error('Danh sách phân đoạn cần nối bị rỗng.');
  }
  const fmt = String(options.outputFormat || 'mp4').toLowerCase();
  const listFile = `${outputPath}.concat.txt`;
  const tmpOut = `${outputPath}.concat.${fmt}`;
  const lines = segmentPaths.map((p) => `file '${String(p).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
  fs.writeFileSync(listFile, lines.join('\n') + '\n', 'utf8');

  const args = ['-y', '-hide_banner', '-fflags', '+genpts', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy'];
  if (fmt === 'mp4' || fmt === 'mov') args.push('-movflags', '+faststart');
  args.push(tmpOut);

  try {
    const runRes = await runFfmpegCommand(args, {
      totalDuration: options.duration || 0,
      onProgress: options.onProgress || (() => {}),
      cancelHandle: options.cancelHandle || null
    });
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    fs.renameSync(tmpOut, outputPath);
    return { exitCode: runRes.exitCode, outputPath };
  } catch (err) {
    if (fs.existsSync(tmpOut)) { try { fs.unlinkSync(tmpOut); } catch {} }
    throw err;
  } finally {
    if (fs.existsSync(listFile)) { try { fs.unlinkSync(listFile); } catch {} }
  }
}

async function muxBiliStreams({
  videoPath = null,
  audioPath = null,
  outputPath,
  outputFormat = 'mp4',
  mode = 'video_audio',
  videoCodecKey = 'avc',
  audioExt = 'm4a',
  duration = 0,
  onProgress = () => {},
  cancelHandle = null
}) {
  const fmt = String(outputFormat || 'mp4').toLowerCase();
  const tmpOut = `${outputPath}.muxing.${fmt}`;
  if (fs.existsSync(tmpOut)) { try { fs.unlinkSync(tmpOut); } catch {} }

  const args = ['-y', '-hide_banner'];
  if (mode === 'audio_only') {
    const src = audioPath || videoPath;
    if (!src || !fs.existsSync(src)) throw new Error('Không tìm thấy file luồng âm thanh nguồn.');
    args.push('-i', src, '-vn');
    if (fmt === 'mp3') args.push('-c:a', 'libmp3lame', '-b:a', '320k');
    else if (fmt === 'wav') args.push('-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2');
    else if (fmt === 'flac') args.push('-c:a', 'flac');
    else args.push('-c:a', 'copy');
    args.push(tmpOut);
  } else {
    if (!videoPath || !fs.existsSync(videoPath)) throw new Error('Không tìm thấy file luồng video nguồn.');
    args.push('-fflags', '+genpts', '-i', videoPath);
    if (audioPath && fs.existsSync(audioPath)) {
      args.push('-fflags', '+genpts', '-i', audioPath, '-map', '0:v:0', '-map', '1:a:0');
    }
    args.push('-c:v', 'copy', '-c:a', 'copy');
    if (fmt === 'mp4' && audioExt === 'flac') args.push('-strict', '-2');
    if ((fmt === 'mp4' || fmt === 'mov') && videoCodecKey === 'hevc') args.push('-tag:v', 'hvc1');
    if (fmt === 'mp4' || fmt === 'mov') args.push('-movflags', '+faststart');
    args.push(tmpOut);
  }

  try {
    const runRes = await runFfmpegCommand(args, { totalDuration: duration, onProgress, cancelHandle });
    const check = await probeBiliMedia(tmpOut, { verifyDecode: true, deepCheck: true });
    if (!check.valid) throw new Error(check.error || 'File đầu ra không vượt qua kiểm tra giải mã FFmpeg.');
    if (mode !== 'audio_only' && !check.hasVideo) throw new Error('File đầu ra bị thiếu luồng hình ảnh.');
    if (mode === 'audio_only' && !check.hasAudio) throw new Error('File âm thanh đầu ra bị thiếu luồng Audio.');
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    fs.renameSync(tmpOut, outputPath);
    return { ...check, ffmpegExitCode: runRes.exitCode };
  } catch (err) {
    if (fs.existsSync(tmpOut)) { try { fs.unlinkSync(tmpOut); } catch {} }
    throw err;
  }
}

/* ==================== DOWNLOAD INTEGRITY CHECKER ==================== */

async function verifyDownloadedMedia({
  filePath,
  mode = 'video_audio',
  expectedDurationSec = 0,
  expectedRawBytes = 0,
  segmentStats = { expected: 1, succeeded: 1, failed: 0 },
  expectAudioTrack = true,
  accessInfo = null,
  streamInfo = null,
  existingProbe = null
}) {
  const checks = [];
  const failReasons = [];
  const warnings = [];

  const exists = Boolean(filePath && fs.existsSync(filePath));
  const fileSize = exists ? fs.statSync(filePath).size : 0;
  const sizeOk = exists && fileSize >= 256;
  checks.push({ name: 'file_exists_and_size', passed: sizeOk, detail: exists ? `${fileSize} bytes` : 'Không tồn tại' });
  if (!sizeOk) {
    return { ok: false, verdict: 'CORRUPT', summary: 'File đầu ra không tồn tại hoặc quá nhỏ (< 256 bytes).', checks, failReasons: ['File đầu ra rỗng.'], warnings, probe: null };
  }

  if (expectedRawBytes > 10000 && mode !== 'audio_only') {
    const ratio = fileSize / expectedRawBytes;
    const rawRatioOk = ratio >= 0.90;
    checks.push({ name: 'output_vs_downloaded_bytes', passed: rawRatioOk, detail: `${fileSize}/${expectedRawBytes} (${Math.round(ratio * 100)}%)` });
    if (!rawRatioOk) {
      failReasons.push(`Dung lượng file xuất (${formatSizeMb(fileSize)}) thấp bất thường so với dữ liệu nguồn (${formatSizeMb(expectedRawBytes)} — ${Math.round(ratio * 100)}%).`);
    }
  }

  const segExpected = Number(segmentStats?.expected) || 1;
  const segSucceeded = Number(segmentStats?.succeeded) || 0;
  const segFailed = Number(segmentStats?.failed) || 0;
  const segmentsOk = segSucceeded >= segExpected && segFailed === 0;
  checks.push({ name: 'segments_complete', passed: segmentsOk, detail: `${segSucceeded}/${segExpected} OK, ${segFailed} lỗi` });
  if (!segmentsOk) failReasons.push(`Thiếu phân đoạn dữ liệu (${segSucceeded}/${segExpected} thành công, ${segFailed} lỗi).`);

  const probe = existingProbe && existingProbe.headDecodeOk !== null
    ? existingProbe
    : await probeBiliMedia(filePath, { verifyDecode: true, deepCheck: true });

  const containerOk = Boolean(probe.valid);
  checks.push({ name: 'decode_and_container', passed: containerOk, detail: containerOk ? `${probe.vcodec || 'none'}/${probe.acodec || 'none'}` : probe.error });
  if (!containerOk) failReasons.push(probe.error || 'File bị hỏng cấu trúc hoặc lỗi giải mã FFmpeg.');

  if (mode !== 'audio_only' && !probe.hasVideo) failReasons.push('File đầu ra bị thiếu luồng hình ảnh (Video stream).');
  if ((mode === 'audio_only' || (mode === 'video_audio' && expectAudioTrack)) && !probe.hasAudio) {
    failReasons.push('File đầu ra bị thiếu luồng âm thanh (Audio stream).');
  }

  if (mode === 'video_audio' && probe.videoTrackDurationSec > 0 && probe.audioTrackDurationSec > 0) {
    const drift = Math.abs(probe.videoTrackDurationSec - probe.audioTrackDurationSec);
    const maxAllowed = Math.max(3.5, Math.min(12.0, probe.duration * 0.03));
    const syncOk = drift <= maxAllowed;
    checks.push({ name: 'av_duration_sync', passed: syncOk, detail: `V=${probe.videoTrackDurationSec.toFixed(2)}s A=${probe.audioTrackDurationSec.toFixed(2)}s drift=${drift.toFixed(2)}s` });
    if (!syncOk) {
      failReasons.push(`Video (${probe.videoTrackDurationSec.toFixed(1)}s) và Audio (${probe.audioTrackDurationSec.toFixed(1)}s) lệch đồng bộ (${drift.toFixed(1)}s).`);
    }
  }

  const actualDurationSec = probe.duration || probe.videoTrackDurationSec || probe.audioTrackDurationSec || 0;
  let isPreviewTruncated = false;

  if (expectedDurationSec >= 30 && actualDurationSec > 0) {
    const durRatio = actualDurationSec / expectedDurationSec;
    const diffSec = expectedDurationSec - actualDurationSec;
    const durationComplete = durRatio >= 0.90 || diffSec <= 10;
    checks.push({ name: 'duration_completeness', passed: durationComplete, detail: `${fmtMinSec(actualDurationSec)} / ${fmtMinSec(expectedDurationSec)} (${Math.round(durRatio * 100)}%)` });

    if (!durationComplete) {
      if (accessInfo?.isPreviewOnly || streamInfo?.isPreview) {
        isPreviewTruncated = true;
        warnings.push(
          accessInfo?.userMessage ||
            `Bilibili chỉ cấp bản xem thử ${fmtMinSec(actualDurationSec)} / ${fmtMinSec(expectedDurationSec)} (${Math.round(durRatio * 100)}%) do giới hạn quyền VIP hoặc Sạc pin UPOWER.`
        );
      } else {
        failReasons.push(
          `Video bị cắt ngắn: thực tế ${fmtMinSec(actualDurationSec)} / dự kiến ${fmtMinSec(expectedDurationSec)} (${Math.round(durRatio * 100)}%).`
        );
      }
    }
  } else if (accessInfo?.isPreviewOnly || streamInfo?.isPreview) {
    isPreviewTruncated = true;
    warnings.push(accessInfo?.userMessage || 'Nguồn video là bản xem thử bị giới hạn quyền truy cập.');
  }

  if (failReasons.length > 0) {
    return { ok: false, verdict: !containerOk ? 'CORRUPT' : 'INCOMPLETE', summary: failReasons[0], checks, failReasons, warnings, probe };
  }
  if (isPreviewTruncated) {
    return { ok: false, verdict: 'PREVIEW_ONLY', summary: warnings[0], checks, failReasons: [], warnings, probe };
  }
  return {
    ok: true,
    verdict: 'COMPLETE',
    summary: `Đã xác minh toàn vẹn • ${fmtMinSec(actualDurationSec)} • ${formatSizeMb(fileSize)}`,
    checks,
    failReasons: [],
    warnings,
    probe
  };
}

/* ==================== HTTP RANGE DOWNLOADER ==================== */

function parseContentRange(headerVal) {
  if (!headerVal) return null;
  const m = String(headerVal).match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
  if (!m) return null;
  return { start: parseInt(m[1], 10), end: parseInt(m[2], 10), total: m[3] === '*' ? 0 : parseInt(m[3], 10) };
}

function isInvalidMediaContentType(contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  return Boolean(ct) && (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain') || ct.includes('application/xml') || ct.includes('text/xml'));
}

async function downloadSingleResource({
  urls,
  partPath,
  trackField = 'video',
  segmentIndex = 0,
  expectedKnownSize = 0,
  referer = BILIBILI_REFERER,
  origin = BILIBILI_ORIGIN,
  cookie = '',
  abortSignal = null,
  onBytes = null,
  onRefreshUrls = null,
  maxRetries = 3,
  connectTimeoutMs = 20000,
  stallTimeoutMs = 25000
}) {
  let urlList = (urls || []).filter(Boolean);
  if (urlList.length === 0) throw new Error(`Thiếu URL cho luồng ${trackField} (đoạn #${segmentIndex + 1}).`);

  const maxRangeChunks = 2000;
  const boundedChunkBytes = 4 * 1024 * 1024;
  let urlIdx = 0;
  let useBoundedRange = false;
  let knownTotalBytes = Number(expectedKnownSize) || 0;
  let attempt = 0;
  let rangeChunkCount = 0;

  while (attempt <= maxRetries) {
    if (abortSignal?.aborted) throw new Error('USER_CANCELLED');

    const currentUrl = urlList[Math.min(urlIdx, urlList.length - 1)];
    let existingBytes = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;

    if (knownTotalBytes > 0 && existingBytes === knownTotalBytes) {
      if (onBytes) onBytes(existingBytes, knownTotalBytes, 0);
      return { bytes: existingBytes, totalBytes: knownTotalBytes };
    }
    if (knownTotalBytes > 0 && existingBytes > knownTotalBytes) {
      try { fs.unlinkSync(partPath); } catch {}
      existingBytes = 0;
    }

    const headers = {
      'User-Agent': BILI_DESKTOP_UA,
      Referer: referer,
      Origin: origin,
      Accept: '*/*',
      'Accept-Encoding': 'identity'
    };
    const ck = buildCookieHeaderForUrl(currentUrl, cookie);
    if (ck) headers.Cookie = ck;
    // CDN Bilibili (bilivideo.com/akamaized.net) trả 567/403 nếu bỏ Range; luôn gửi Range như trình phát DASH web
    if (useBoundedRange) {
      const endByte = knownTotalBytes > 0 ? Math.min(knownTotalBytes - 1, existingBytes + boundedChunkBytes - 1) : existingBytes + boundedChunkBytes - 1;
      headers.Range = `bytes=${existingBytes}-${endByte}`;
    } else {
      headers.Range = `bytes=${existingBytes}-`;
    }

    const reqAbort = new AbortController();
    const onParentAbort = () => reqAbort.abort();
    abortSignal?.addEventListener('abort', onParentAbort, { once: true });
    const connectTimer = setTimeout(() => reqAbort.abort(new Error('CONNECT_TIMEOUT')), connectTimeoutMs);

    try {
      const res = await fetch(currentUrl, { headers, redirect: 'follow', signal: reqAbort.signal });
      clearTimeout(connectTimer);

      if ((res.status === 403 || res.status === 410 || res.status === 567) && attempt < maxRetries) {
        try { await res.body?.cancel(); } catch {}
        if (urlIdx + 1 < urlList.length) {
          urlIdx++;
          useBoundedRange = false;
        } else if (!useBoundedRange) {
          // Một số mirror Akamai chỉ cho Range có điểm cuối (bytes=start-end)
          urlIdx = 0;
          useBoundedRange = true;
        } else if (typeof onRefreshUrls === 'function') {
          const refreshed = await onRefreshUrls(trackField, segmentIndex).catch(() => null);
          if (Array.isArray(refreshed) && refreshed.length > 0) {
            urlList = refreshed;
            urlIdx = 0;
            useBoundedRange = false;
          }
        }
        attempt++;
        continue;
      }

      if (res.status === 416) {
        try { await res.body?.cancel(); } catch {}
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        existingBytes = 0;
        knownTotalBytes = 0;
        attempt++;
        continue;
      }

      if (!res.ok && res.status !== 206) {
        try { await res.body?.cancel(); } catch {}
        let host = 'CDN';
        try { host = new URL(currentUrl).hostname; } catch {}
        throw new Error(`HTTP ${res.status} khi tải dữ liệu Bilibili từ ${host}`);
      }

      const contentType = res.headers.get('content-type') || '';
      if (isInvalidMediaContentType(contentType)) {
        try { await res.body?.cancel(); } catch {}
        throw new Error(`CDN trả nội dung không phải media (Content-Type: ${contentType})`);
      }

      const isPartial = res.status === 206;
      const contentLen = parseInt(res.headers.get('content-length') || '0', 10);
      const parsedRange = parseContentRange(res.headers.get('content-range'));

      let writeFlags = 'w';
      let startOffset = 0;
      let expectedEnd = contentLen > 0 ? contentLen : 0;

      if (isPartial && existingBytes > 0) {
        if (
          !parsedRange ||
          parsedRange.start !== existingBytes ||
          (knownTotalBytes > 0 && parsedRange.total > 0 && parsedRange.total !== knownTotalBytes)
        ) {
          try { await res.body?.cancel(); } catch {}
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
          existingBytes = 0;
          knownTotalBytes = parsedRange?.total || 0;
          attempt++;
          continue;
        }
        writeFlags = 'a';
        startOffset = existingBytes;
        if (parsedRange.total > 0) knownTotalBytes = parsedRange.total;
        expectedEnd = parsedRange.end + 1;
      } else {
        writeFlags = 'w';
        startOffset = 0;
        if (parsedRange && parsedRange.total > 0) {
          knownTotalBytes = parsedRange.total;
          expectedEnd = parsedRange.end + 1;
        } else if (contentLen > 0) {
          knownTotalBytes = contentLen;
          expectedEnd = contentLen;
        }
      }

      let written = startOffset;
      await new Promise((resolveStream, rejectStream) => {
        const ws = fs.createWriteStream(partPath, { flags: writeFlags });
        const reader = res.body.getReader();
        let lastTime = Date.now();
        let lastBytes = written;
        let lastEmit = 0;
        let settled = false;
        let stallTimer = null;

        const clearStall = () => { if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; } };
        const safeReject = (err) => {
          if (settled) return;
          settled = true;
          clearStall();
          reqAbort.signal.removeEventListener('abort', onStreamAbort);
          rejectStream(err);
        };
        const resetStall = () => {
          clearStall();
          stallTimer = setTimeout(() => {
            reqAbort.abort(new Error('STALL_TIMEOUT'));
            Promise.resolve().then(() => reader.cancel()).catch(() => {});
            ws.end(() => safeReject(new Error(`Luồng tải bị đứng quá ${stallTimeoutMs / 1000}s không nhận dữ liệu`)));
          }, stallTimeoutMs);
        };
        const onStreamAbort = () => {
          clearStall();
          Promise.resolve().then(() => reader.cancel()).catch(() => {});
          ws.end(() => safeReject(abortSignal?.aborted ? new Error('USER_CANCELLED') : new Error('Kết nối bị gián đoạn')));
        };

        if (reqAbort.signal.aborted) return onStreamAbort();
        reqAbort.signal.addEventListener('abort', onStreamAbort, { once: true });
        ws.on('error', (err) => safeReject(err));
        resetStall();

        (async () => {
          try {
            while (!settled) {
              const { done, value } = await reader.read();
              if (done || settled) break;
              if (value && value.length > 0) {
                resetStall();
                if (!ws.write(Buffer.from(value))) {
                  await new Promise((r) => ws.once('drain', r));
                }
                written += value.length;
                const now = Date.now();
                if (onBytes && now - lastEmit >= 250) {
                  const dt = Math.max((now - lastTime) / 1000, 0.25);
                  const speed = (written - lastBytes) / dt;
                  lastTime = now;
                  lastBytes = written;
                  lastEmit = now;
                  onBytes(written, knownTotalBytes, speed);
                }
              }
            }
            if (!settled) {
              clearStall();
              ws.end(() => {
                settled = true;
                reqAbort.signal.removeEventListener('abort', onStreamAbort);
                resolveStream();
              });
            }
          } catch (err) {
            if (!settled) {
              ws.destroy();
              safeReject(err);
            }
          }
        })();
      });

      const finalPartSize = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
      if (expectedEnd > 0 && finalPartSize < expectedEnd) {
        throw new Error(`Phản hồi bị cắt giữa chừng (${finalPartSize}/${expectedEnd} bytes, tổng ${knownTotalBytes || '?'})`);
      }
      if (knownTotalBytes > 0 && finalPartSize < knownTotalBytes) {
        rangeChunkCount++;
        if (rangeChunkCount > maxRangeChunks) {
          throw new Error(`Vượt quá số lượt tải phân đoạn Range (${maxRangeChunks}).`);
        }
        continue;
      }

      if (onBytes) onBytes(finalPartSize, knownTotalBytes || finalPartSize, 0);
      return { bytes: finalPartSize, totalBytes: knownTotalBytes || finalPartSize };
    } catch (err) {
      clearTimeout(connectTimer);
      if (err.message === 'USER_CANCELLED' || abortSignal?.aborted) throw new Error('USER_CANCELLED');
      if (attempt >= maxRetries) throw err;
      if (urlIdx + 1 < urlList.length) urlIdx++;
      attempt++;
      await sleep(800 * attempt);
    } finally {
      clearTimeout(connectTimer);
      abortSignal?.removeEventListener('abort', onParentAbort);
    }
  }
  throw new Error(`Không tải hoàn chỉnh được luồng ${trackField} sau ${maxRetries + 1} lần thử.`);
}

/**
 * Tải hoàn chỉnh 1 video/audio Bilibili (DASH / progressive đơn & đa đoạn durl[]), ghép FFmpeg lossless,
 * và chạy Download Integrity Checker bắt buộc.
 */
async function downloadBilibiliJob({
  videoStream = null,
  audioStream = null,
  bvid = null,
  aid = null,
  cid = null,
  epId = null,
  sourceUrl = '',
  duration = 0,
  accessInfo = null,
  outputPath,
  outputFormat = 'mp4',
  cookie = '',
  abortSignal = null,
  cancelHandle = null,
  onProgress = () => {}
}) {
  const fmt = String(outputFormat || 'mp4').toLowerCase();
  const isAudioOnly = ['mp3', 'm4a', 'flac', 'wav'].includes(fmt);
  const mode = isAudioOnly ? 'audio_only' : 'video_audio';

  const isBiliTv = /bilibili\.tv/i.test(sourceUrl);
  const referer = isBiliTv ? 'https://www.bilibili.tv/' : sourceUrl || BILIBILI_REFERER;
  const origin = isBiliTv ? 'https://www.bilibili.tv' : BILIBILI_ORIGIN;

  let curVideo = videoStream;
  let curAudio = audioStream;

  const isProgressive = curVideo?.streamKind === 'progressive_mp4';
  const progressiveSegs = isProgressive && Array.isArray(curVideo.segments) && curVideo.segments.length > 0 ? curVideo.segments : null;
  const isMultiSegProgressive = Boolean(progressiveSegs && progressiveSegs.length > 1);
  const needVideo = !isAudioOnly || !curAudio?.url;
  const needAudio = isAudioOnly ? Boolean(curAudio?.url) : !isProgressive && Boolean(curAudio?.url);

  const videoPartPath = `${outputPath}.video.part`;
  const audioPartPath = `${outputPath}.audio.part`;
  const segPartPaths = isMultiSegProgressive ? progressiveSegs.map((_, i) => `${outputPath}.seg_${i}.part`) : [];

  const cleanupParts = () => {
    for (const p of [videoPartPath, audioPartPath, ...segPartPaths]) {
      if (p && fs.existsSync(p)) { try { fs.unlinkSync(p); } catch {} }
    }
  };

  let videoDownloaded = 0;
  let audioDownloaded = 0;
  let videoTotal = Number(curVideo?.exactBytes || curVideo?.estimatedBytes || 0);
  let audioTotal = Number(curAudio?.estimatedBytes || 0);

  const emitProg = (speedBps = 0, label = '') => {
    const dl = (needVideo ? videoDownloaded : 0) + (needAudio ? audioDownloaded : 0);
    const tot = (needVideo ? videoTotal : 0) + (needAudio ? audioTotal : 0);
    const pct = tot > 0 ? Math.min(95, Math.round((dl / Math.max(tot, dl)) * 95)) : 0;
    const speedStr = label || (speedBps > 0 ? formatSpeed(speedBps) : 'Đang tải...');
    onProgress({ progress: pct, downloadedBytes: dl, totalBytes: Math.max(tot, dl), speedText: speedStr });
  };

  const refreshUrls = async (trackField, segIdx) => {
    if (!cid || (!bvid && !aid && !epId)) return null;
    const fresh = await fetchPlayUrlQualities({ bvid, aid, cid, epId, durationSec: duration, cookie });
    if (curVideo) {
      if (curVideo.streamKind === 'progressive_mp4') {
        curVideo = fresh.progressiveStreams.find((p) => p.qn === curVideo.qn) || fresh.progressiveStreams[0] || curVideo;
      } else {
        curVideo =
          fresh.videoStreams.find((v) => v.qn === curVideo.qn && v.codecid === curVideo.codecid) ||
          fresh.videoStreams.find((v) => v.qn === curVideo.qn) ||
          fresh.videoStreams[0] ||
          curVideo;
      }
    }
    if (curAudio) {
      curAudio = fresh.audioStreams.find((a) => a.audioId === curAudio.audioId) || pickBestCompatibleAudio(fresh.audioStreams) || curAudio;
    }
    if (trackField === 'video') {
      const seg = curVideo?.segments?.[segIdx];
      return seg ? [seg.url, ...(seg.backupUrls || [])].filter(Boolean) : [curVideo?.url, ...(curVideo?.backupUrls || [])].filter(Boolean);
    }
    return [curAudio?.url, ...(curAudio?.backupUrls || [])].filter(Boolean);
  };

  const segmentStats = {
    expected: (needVideo ? (isMultiSegProgressive ? progressiveSegs.length : 1) : 0) + (needAudio ? 1 : 0),
    succeeded: 0,
    failed: 0
  };
  let totalRawDownloadedBytes = 0;

  try {
    if (needVideo) {
      if (isMultiSegProgressive) {
        let prevBytes = 0;
        const sumEst = progressiveSegs.reduce((acc, s) => acc + (s.size || 0), 0);
        if (sumEst > 0) videoTotal = sumEst;
        for (let i = 0; i < progressiveSegs.length; i++) {
          const seg = progressiveSegs[i];
          emitProg(0, `Đang tải phân đoạn ${i + 1}/${progressiveSegs.length}...`);
          try {
            const r = await downloadSingleResource({
              urls: [seg.url, ...(seg.backupUrls || [])],
              partPath: segPartPaths[i],
              trackField: 'video',
              segmentIndex: i,
              expectedKnownSize: seg.size || 0,
              referer,
              origin,
              cookie,
              abortSignal,
              onRefreshUrls: refreshUrls,
              onBytes: (cur, _tot, speed) => {
                videoDownloaded = prevBytes + cur;
                emitProg(speed, speed > 0 ? `${formatSpeed(speed)} • đoạn ${i + 1}/${progressiveSegs.length}` : '');
              }
            });
            prevBytes += r.bytes;
            totalRawDownloadedBytes += r.bytes;
            segmentStats.succeeded++;
          } catch (e) {
            segmentStats.failed++;
            throw e;
          }
        }
      } else {
        if (!curVideo?.url) throw new Error('Thiếu URL luồng video Bilibili hợp lệ.');
        emitProg(0, 'Đang tải luồng hình ảnh...');
        try {
          const r = await downloadSingleResource({
            urls: [curVideo.url, ...(curVideo.backupUrls || [])],
            partPath: videoPartPath,
            trackField: 'video',
            segmentIndex: 0,
            expectedKnownSize: curVideo.exactBytes || 0,
            referer,
            origin,
            cookie,
            abortSignal,
            onRefreshUrls: refreshUrls,
            onBytes: (cur, tot, speed) => {
              videoDownloaded = cur;
              if (tot > 0) videoTotal = tot;
              emitProg(speed, speed > 0 ? `${formatSpeed(speed)} • hình ảnh` : '');
            }
          });
          totalRawDownloadedBytes += r.bytes;
          segmentStats.succeeded++;
        } catch (e) {
          segmentStats.failed++;
          throw e;
        }
      }
    }

    if (needAudio) {
      if (!curAudio?.url) throw new Error('Thiếu URL luồng âm thanh Bilibili hợp lệ.');
      emitProg(0, 'Đang tải luồng âm thanh...');
      try {
        const r = await downloadSingleResource({
          urls: [curAudio.url, ...(curAudio.backupUrls || [])],
          partPath: audioPartPath,
          trackField: 'audio',
          segmentIndex: 0,
          expectedKnownSize: 0,
          referer,
          origin,
          cookie,
          abortSignal,
          onRefreshUrls: refreshUrls,
          onBytes: (cur, tot, speed) => {
            audioDownloaded = cur;
            if (tot > 0) audioTotal = tot;
            emitProg(speed, speed > 0 ? `${formatSpeed(speed)} • âm thanh` : '');
          }
        });
        totalRawDownloadedBytes += r.bytes;
        segmentStats.succeeded++;
      } catch (e) {
        segmentStats.failed++;
        throw e;
      }
    }

    if (abortSignal?.aborted) throw new Error('USER_CANCELLED');

    let muxProbe = null;
    onProgress({ progress: 96, speedText: isAudioOnly ? 'Đang đóng gói âm thanh (FFmpeg)...' : 'Đang ghép luồng không giảm chất lượng (FFmpeg)...' });

    if (isMultiSegProgressive) {
      const joinedPath = mode === 'video_audio' ? outputPath : `${outputPath}.joined.mp4`;
      await concatSegments(segPartPaths, joinedPath, {
        outputFormat: mode === 'video_audio' ? fmt : 'mp4',
        duration,
        cancelHandle
      });
      if (mode !== 'video_audio') {
        muxProbe = await muxBiliStreams({ videoPath: joinedPath, outputPath, outputFormat: fmt, mode, duration, cancelHandle });
        try { fs.unlinkSync(joinedPath); } catch {}
      }
      cleanupParts();
    } else if (isProgressive && mode === 'video_audio' && fmt === 'mp4') {
      if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
      fs.renameSync(videoPartPath, outputPath);
    } else {
      muxProbe = await muxBiliStreams({
        videoPath: needVideo ? videoPartPath : null,
        audioPath: needAudio ? audioPartPath : null,
        outputPath,
        outputFormat: fmt,
        mode,
        videoCodecKey: curVideo?.codecKey || 'avc',
        audioExt: curAudio?.ext || 'm4a',
        duration,
        onProgress: (pct) => onProgress({ progress: Math.max(96, Math.min(98, 96 + Math.round(pct * 0.02))), speedText: `Đang ghép FFmpeg (${pct}%)...` }),
        cancelHandle
      });
      cleanupParts();
    }

    onProgress({ progress: 99, speedText: 'Đang kiểm tra tính toàn vẹn file (Integrity Checker)...' });
    const expectAudioTrack = isAudioOnly || isProgressive || Boolean(curAudio?.url);
    const integrity = await verifyDownloadedMedia({
      filePath: outputPath,
      mode,
      expectedDurationSec: Number(duration) || 0,
      expectedRawBytes: totalRawDownloadedBytes,
      segmentStats,
      expectAudioTrack,
      accessInfo,
      streamInfo: curVideo,
      existingProbe: muxProbe
    });

    if (integrity.verdict === 'INCOMPLETE' || integrity.verdict === 'CORRUPT') {
      throw new Error(`Kiểm tra toàn vẹn không đạt (${integrity.verdict}): ${integrity.summary}`);
    }

    const p = integrity.probe || {};
    return {
      ok: true,
      verdict: integrity.verdict,
      summary: integrity.summary,
      warning: integrity.verdict === 'PREVIEW_ONLY' ? integrity.summary : null,
      filePath: outputPath,
      ext: fmt,
      duration: Number(p.duration) || 0,
      vcodec: p.vcodec || '',
      acodec: p.acodec || '',
      hasAudio: Boolean(p.hasAudio),
      avDriftSec: p.avDriftSec ?? null,
      audioStatusText: isAudioOnly
        ? `Âm thanh ${(p.acodec || fmt).toUpperCase()}`
        : `${p.vcodec ? p.vcodec.toUpperCase() : 'VIDEO'} • ${p.audioStatusText || 'Đã xác minh'}`,
      checks: integrity.checks
    };
  } catch (err) {
    cleanupParts();
    throw err;
  }
}

module.exports = {
  BILI_DESKTOP_UA,
  BILIBILI_REFERER,
  BILIBILI_ORIGIN,
  ALLOWED_COOKIE_DOMAINS,
  ACCESS_STATUS,
  QUALITY_MAP,
  VIDEO_CODEC_MAP,
  AUDIO_QUALITY_MAP,
  DASH_FULL_FNVAL,
  redactBiliSecrets,
  redactUrlSecrets,
  isBilibiliCookieAllowedUrl,
  parseCookiePairs,
  validateAndNormalizeCookie,
  buildCookieHeaderForUrl,
  createTempNetscapeCookieFile,
  getGuestBuvidHeader,
  buildEffectiveBilibiliCookieHeader,
  verifyCookieSession,
  getMixinKey,
  signWbiParams,
  getWbiKeys,
  clearWbiCache,
  isBilibiliHost,
  extractUrlOrIdFromInput,
  resolveBilibiliRedirect,
  classifyBilibiliUrl,
  parseBilibiliInput,
  normalizeHttps,
  fetchBilibiliJson,
  parseFrameRate,
  normalizePlayUrlStreams,
  buildAccessInfo,
  fetchPlayUrlQualities,
  fetchStandardVideoInfo,
  fetchPgcInfo,
  fetchCollectionInfo,
  fetchBilibiliTvInfo,
  fetchSpaceArcPageViaWbi,
  analyzeBilibiliUrl,
  pickBestCompatibleAudio,
  mapBilibiliAnalysisToCnResult,
  parseBilibili,
  probeBiliMedia,
  concatSegments,
  muxBiliStreams,
  verifyDownloadedMedia,
  parseContentRange,
  isInvalidMediaContentType,
  downloadSingleResource,
  downloadBilibiliJob
};
