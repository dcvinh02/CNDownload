/**
 * Bộ Custom Parsers chuyên biệt cho 12 nền tảng Video Trung Quốc
 * Tích hợp Smart Auto-Discovery:
 *  - Tự động chuyển đổi mọi link thường sang Mobile H5 UTM / Open Player / oEmbed
 *  - Kết hợp Native WebKitSniffer (macOS) + SSR State (INIT_STATE, __APOLLO_STATE__, __INITIAL_STATE__, _ROUTER_DATA)
 */

const cheerio = require('cheerio');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { PLATFORMS, extractVideoId } = require('./platforms');

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function isPlaceholderMediaUrl(src = '') {
  const u = String(src || '').trim();
  if (!u || /^blob:/i.test(u) || !/^https?:\/\//i.test(u)) return true;
  if (/\/(?:error|loading|placeholder|default)[-_]?\w{0,8}\.mp4(?:[?#]|$)/i.test(u) || /hdslb\.com\/bfs\/static\/player\/media\//i.test(u)) return true;
  let parsed;
  try {
    parsed = new URL(u);
  } catch (_) {
    return true;
  }
  const h = parsed.hostname.toLowerCase();
  const pn = parsed.pathname.toLowerCase();
  if (/static/i.test(h) || /\/(static|assets?)\//i.test(pn)) return true;
  if (/(^|\.)(trace|htrace|beacon|log|logs|stat|stats|report|analytics|mcs|adsmind|gdtimg|vgdt)\./i.test(h) || /bosskv|ads_svp_video|\/(?:kv|beacon|report|log)(?:$|\/)/i.test(pn)) return true;
  if (/\.(jpg|jpeg|png|webp|avif|gif|svg|js|css|woff2?|ico|html?|json)$/i.test(pn)) return true;
  const l = u.toLowerCase();
  const mediaPath = /\.(mp4|m3u8|flv|m4s|ts|mov|webm)(?:$|\b)/i.test(pn);
  return !(
    mediaPath ||
    l.includes('mime_type=video') ||
    l.includes('aweme/v1/play') ||
    l.includes('capcutvod.com/') ||
    (l.includes('xhscdn.com') && l.includes('stream'))
  );
}

/** Rút mọi URL .m3u8 / .mp4 hợp lệ từ events của WebKit/Chromium sniffer (kể cả trong XHR/fetch JSON của trình phát MSE). */
function extractMediaUrlsFromSniffEvents(events = []) {
  const urls = [];
  const seen = new Set();
  const push = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const clean = raw.replace(/\\u002F/gi, '/').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').trim();
    if (!clean.startsWith('http') || seen.has(clean) || isPlaceholderMediaUrl(clean)) return;
    seen.add(clean);
    urls.push(clean);
  };
  for (const ev of events || []) {
    if ((ev.type === 'video_dom' || ev.type === 'resource_stream') && ev.data?.src) {
      push(ev.data.src);
    } else if ((ev.type === 'xhr' || ev.type === 'fetch') && ev.data?.body) {
      const normalized = String(ev.data.body)
        .replace(/\\u002F/gi, '/')
        .replace(/\\u0026/gi, '&')
        .replace(/\\\//g, '/');
      const matches = normalized.match(/https?:\/\/[^"'\\\s<>]+\.(?:m3u8|mp4)(?:\?[^"'\\\s<>]*)?/gi) || [];
      for (const m of matches.slice(0, 20)) push(m);
    }
  }
  // Ưu tiên .m3u8 hoặc mp4 thật (tránh ưu tiên clip .ts lẻ khi đã có playlist .m3u8)
  urls.sort((a, b) => {
    const score = (u) => (/\.m3u8(?:[?#]|$)/i.test(u) ? 3 : /\.mp4(?:[?#]|$)|mime_type=video|capcutvod/i.test(u) ? 2 : 1);
    return score(b) - score(a);
  });
  return urls;
}

/**
 * Chạy binary macOS WebKitSniffer để thực thi JS bảo mật (webmssdk / a_bogus / Kuaishou H5 INIT_STATE / XHS)
 * và bắt trực tiếp gói tin JSON XHR/Fetch + Window SSR State + thẻ <video src="...">
 */
async function fallbackHttpSsrSniffer(targetUrl, userAgent = DESKTOP_UA, timeoutMs = 6000, snifferOptions = {}) {
  const events = [];
  let finalInfo = null;
  try {
    const reqHeaders = {
      'User-Agent': userAgent,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
    };
    if (snifferOptions && snifferOptions.cookie) {
      reqHeaders.Cookie = snifferOptions.cookie;
    }
    const res = await fetch(targetUrl, {
      headers: reqHeaders,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs)
    });
    const html = await res.text();
    const $ = cheerio.load(html);
    const hasCaptcha =
      html.includes('验证码') || html.includes('请完成验证') || html.includes('captcha_container');
    const hasLoginWall =
      html.includes('登录后即可') || html.includes('请先登录') || html.includes('扫码登录');
    let renderDataSnippet = '';
    const renderDataRaw = $('#RENDER_DATA').html() || '';
    if (renderDataRaw) {
      try {
        renderDataSnippet = decodeURIComponent(renderDataRaw).slice(0, 120000);
      } catch (_) {
        renderDataSnippet = renderDataRaw.slice(0, 120000);
      }
    }
    finalInfo = {
      title: ($('title').first().text() || '').trim(),
      href: res.url || targetUrl,
      hasCaptcha,
      hasLoginWall,
      renderDataSnippet
    };

    const videoSrc = $('video').attr('src') || $('video source').attr('src');
    if (videoSrc && videoSrc.startsWith('http')) {
      events.push({ type: 'video_dom', url: res.url || targetUrl, data: { src: videoSrc, title: finalInfo.title } });
    }

    const keyMap = {
      INIT_STATE: 'initState',
      __INITIAL_STATE__: 'initialState',
      _ROUTER_DATA: 'routerData',
      __APOLLO_STATE__: 'apollo',
      _SSR_HYDRATED_DATA: 'ssrHydrated'
    };
    const scripts = $('script').map((_, el) => $(el).html() || '').get();
    for (const sc of scripts) {
      for (const [key, ssrField] of Object.entries(keyMap)) {
        const idx = sc.indexOf(`window.${key}`);
        if (idx !== -1) {
          const eqIdx = sc.indexOf('=', idx);
          if (eqIdx !== -1) {
            const rawJson = sc.slice(eqIdx + 1).trim().replace(/;\s*$/, '').replace(/:\s*undefined\b/g, ': null');
            try {
              const parsed = JSON.parse(rawJson);
              events.push({ type: 'window_state', key, url: res.url || targetUrl, data: { ssr: { [ssrField]: parsed }, raw: parsed } });
            } catch {}
          }
        }
      }
    }
  } catch {}
  return {
    events,
    finalInfo,
    usedFallback: true,
    unsupportedReason:
      process.platform !== 'darwin'
        ? 'WebKitSniffer chỉ chạy trên macOS; đã dùng bộ trích xuất SSR HTTP thay thế trên hệ điều hành hiện tại.'
        : 'Không tìm thấy binary WebKitSniffer; đã dùng bộ trích xuất SSR HTTP thay thế.'
  };
}

/**
 * Windows / máy không có WebKitSniffer: dùng Edge/Chrome chạy ẩn (chromium_sniffer.js) — cùng định dạng kết quả.
 * Không có trình duyệt Chromium hoặc trình duyệt lỗi → trích xuất SSR qua HTTP như trước.
 */
async function runChromiumOrSsr(targetUrl, userAgent, timeoutMs, snifferOptions) {
  const chromium = require('./chromium_sniffer');
  if (chromium.isAvailable()) {
    const r = await chromium.runChromiumSniffer(targetUrl, userAgent, timeoutMs, snifferOptions || {});
    if ((r.events && r.events.length) || r.finalInfo) return r;
  }
  return fallbackHttpSsrSniffer(targetUrl, userAgent, Math.min(timeoutMs, 6000), snifferOptions);
}

function runWebKitSniffer(targetUrl, userAgent = DESKTOP_UA, timeoutMs = 8000, snifferOptions = {}) {
  return new Promise((resolve) => {
    const snifferBin = path.join(__dirname, '..', '..', 'bin', 'WebKitSniffer');
    if (process.platform !== 'darwin' || !fs.existsSync(snifferBin) || process.env.CN_FORCE_CHROMIUM_SNIFFER === '1') {
      runChromiumOrSsr(targetUrl, userAgent, timeoutMs, snifferOptions).then(resolve);
      return;
    }

    try {
      fs.accessSync(snifferBin, fs.constants.X_OK);
    } catch {
      fallbackHttpSsrSniffer(targetUrl, userAgent, Math.min(timeoutMs, 6000), snifferOptions).then(resolve);
      return;
    }

    const childEnv = { ...process.env };
    if (snifferOptions && snifferOptions.cookie) {
      childEnv.SNIFFER_COOKIE = String(snifferOptions.cookie);
    }
    if (snifferOptions && snifferOptions.profileMode) {
      childEnv.SNIFFER_PROFILE_MODE = '1';
    }
    if (snifferOptions && typeof snifferOptions.scrollCount === 'number') {
      childEnv.SNIFFER_SCROLL_COUNT = String(snifferOptions.scrollCount);
    }
    if (timeoutMs > 0) {
      childEnv.SNIFFER_TIMEOUT_SEC = String(Math.max(4, Math.min(25, Math.ceil(timeoutMs / 1000))));
    }

    let proc;
    try {
      proc = spawn(snifferBin, [targetUrl, userAgent], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: childEnv
      });
      if (snifferOptions && typeof snifferOptions.onProc === 'function') {
        snifferOptions.onProc(proc);
      }
    } catch {
      fallbackHttpSsrSniffer(targetUrl, userAgent, Math.min(timeoutMs, 6000), snifferOptions).then(resolve);
      return;
    }

    let stdout = '';
    const events = [];
    let finalInfo = null;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      finish({ events, finalInfo });
    }, timeoutMs);

    const processLine = (line) => {
      if (line.startsWith('SNIFF_EVENT:')) {
        try {
          events.push(JSON.parse(line.slice('SNIFF_EVENT:'.length)));
        } catch {}
      } else if (line.startsWith('SNIFF_FINAL:')) {
        try {
          finalInfo = JSON.parse(line.slice('SNIFF_FINAL:'.length));
        } catch {}
      }
    };

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const lines = stdout.split('\n');
      stdout = lines.pop() || '';
      for (const line of lines) {
        processLine(line);
      }
    });

    proc.on('error', () => {
      fallbackHttpSsrSniffer(targetUrl, userAgent, 4000).then(finish);
    });

    proc.on('close', () => {
      if (stdout) processLine(stdout);
      finish({ events, finalInfo });
    });
  });
}

/**
 * Theo dõi chuỗi Redirect (301/302) nhanh với timeout ngắn (3.5s) để không bị treo nếu IP chặn
 */
async function resolveRedirect(initialUrl, options = {}) {
  const ua = options.mobile ? MOBILE_UA : DESKTOP_UA;
  const headers = {
    'User-Agent': ua,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,vi;q=0.7',
    ...(options.headers || {})
  };
  if (options.cookie) {
    headers.Cookie = options.cookie;
  }

  let currentUrl = initialUrl;
  const redirectChain = [currentUrl];
  const collectedCookies = [];

  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(7000)
      });

      const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      for (const c of setCookie) {
        const pair = c.split(';')[0];
        if (pair && !collectedCookies.includes(pair)) collectedCookies.push(pair);
      }

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) break;
        currentUrl = new URL(loc, currentUrl).toString();
        redirectChain.push(currentUrl);
        if (collectedCookies.length > 0 && !options.cookie) {
          headers.Cookie = collectedCookies.join('; ');
        }
        continue;
      }

      const html = await res.text();
      return {
        finalUrl: currentUrl,
        redirectChain,
        status: res.status,
        html,
        cookies: collectedCookies.join('; ')
      };
    } catch (err) {
      return {
        finalUrl: currentUrl,
        redirectChain,
        status: 0,
        html: '',
        cookies: collectedCookies.join('; '),
        error: err.message
      };
    }
  }

  return {
    finalUrl: currentUrl,
    redirectChain,
    status: 200,
    html: '',
    cookies: collectedCookies.join('; ')
  };
}

/**
 * 1. Parser cho Bilibili (哔哩哔哩) — ủy quyền sang bilibili_engine.js (nâng cấp từ BiliDownloader/core)
 */
const { parseBilibili } = require('./bilibili_engine');

/**
 * 2. Parser cho Pipixia (皮皮虾)
 * Thử WebAPI chính + tham số app H5 (xử lý an toàn khi server trả thân rỗng 0 byte) và fallback WebKit/Chromium Sniffer.
 */
async function parsePipixia(urlInfo, options = {}) {
  let itemId = urlInfo.videoId;
  if (!itemId) {
    const m =
      urlInfo.resolvedUrl.match(/\/item\/(\d+)/) ||
      urlInfo.resolvedUrl.match(/item_id=(\d+)/) ||
      urlInfo.resolvedUrl.match(/cell_id=(\d+)/);
    if (m) itemId = m[1];
  }

  // Nếu là link rút gọn h5.pipix.com/s/ chưa giải mã được, dùng Sniffer để lấy URL đích (có truyền cookie)
  if (!itemId) {
    const sniff = await runWebKitSniffer(urlInfo.inputUrl, MOBILE_UA, 8000, { cookie: options.cookie });
    const finalHref = sniff.finalInfo?.href || '';
    itemId = extractVideoId('pipixia', finalHref);
  }

  if (!itemId) {
    throw new Error('Không tách được item_id từ link Pipixia (皮皮虾).');
  }

  const itemPageUrl = `https://h5.pipix.com/item/${itemId}?source=share`;
  const headers = {
    'User-Agent': MOBILE_UA,
    Accept: 'application/json, text/plain, */*',
    Referer: itemPageUrl
  };
  if (options.cookie) headers.Cookie = options.cookie;

  let item = null;
  const apiCandidates = [
    `https://h5.pipix.com/bds/webapi/item/detail/?item_id=${itemId}&source=share`,
    `https://h5.pipix.com/bds/webapi/item/detail/?item_id=${itemId}&aid=1319&app_name=super`
  ];
  for (const apiUrl of apiCandidates) {
    try {
      const res = await fetch(apiUrl, { headers, signal: AbortSignal.timeout(8000) });
      const text = (await res.text()).trim();
      if (!text || text.startsWith('<')) continue;
      const json = JSON.parse(text);
      const found = json?.data?.item || json?.data?.data?.item;
      if (found) {
        item = found;
        break;
      }
    } catch (_) {}
  }

  const buildFromItem = (it, engineName) => {
    const videoObj =
      it.origin_video_download ||
      it.video?.video_download ||
      it.video?.video_high ||
      it.video?.video_fallback;
    const urlList = (videoObj?.url_list || []).filter((u) => u?.url && /^https?:/i.test(u.url));
    if (urlList.length === 0) return null;
    const formats = urlList.map((u, idx) => ({
      formatId: `ppx-hd-${idx + 1}`,
      quality: `${videoObj.width || 720}×${videoObj.height || 1280} HD (Mirror ${idx + 1})`,
      ext: 'mp4',
      url: u.url,
      hasAudio: true,
      noWatermark: true,
      headers: { 'User-Agent': MOBILE_UA, Referer: 'https://h5.pipix.com/' }
    }));
    return {
      platform: 'pipixia',
      platformName: PLATFORMS.pipixia.name,
      videoId: itemId,
      title: it.content || it.share?.title || `Pipixia Video ${itemId}`,
      description: it.content || '',
      author: it.author?.name || 'Pipixia Creator',
      authorAvatar: it.author?.avatar?.url_list?.[0]?.url || '',
      cover: videoObj?.cover_image?.url_list?.[0]?.url || it.cover?.url_list?.[0]?.url || '',
      duration: Math.round(videoObj?.duration || 0),
      stats: {
        views: it.stats?.play_count || 0,
        likes: it.stats?.like_count || 0,
        comments: it.stats?.comment_count || 0,
        shares: it.stats?.share_count || 0
      },
      embedUrl: itemPageUrl,
      directVideoUrl: formats[0].url,
      formats,
      downloadHeaders: { 'User-Agent': MOBILE_UA, Referer: 'https://h5.pipix.com/' },
      engine: engineName
    };
  };

  if (item) {
    const built = buildFromItem(item, 'Native Pipixia H5 WebAPI (No-Watermark)');
    if (built) return built;
  }

  // Fallback: mở trang H5 bằng Sniffer để vượt cookie JS (gfkadpd) và bắt XHR item/detail hoặc thẻ <video>
  const sniff = await runWebKitSniffer(itemPageUrl, MOBILE_UA, 10000, { cookie: options.cookie });
  for (const ev of sniff.events || []) {
    if (ev.type === 'window_state' && ev.data?.ssr?.ppxItemDetail) {
      const built = buildFromItem(ev.data.ssr.ppxItemDetail, 'Native Pipixia WebKit State Extractor');
      if (built) return built;
    }
    if ((ev.type === 'xhr' || ev.type === 'fetch') && ev.data?.body) {
      try {
        const j = JSON.parse(ev.data.body);
        const found = j?.data?.item || j?.data?.data?.item;
        if (found) {
          const built = buildFromItem(found, 'Native Pipixia WebKit API Extractor');
          if (built) return built;
        }
      } catch (_) {}
    }
  }
  const sniffUrls = extractMediaUrlsFromSniffEvents(sniff.events || []);
  if (sniffUrls.length > 0) {
    return {
      platform: 'pipixia',
      platformName: PLATFORMS.pipixia.name,
      videoId: itemId,
      title: sniff.finalInfo?.title || `Pipixia Video ${itemId}`,
      description: '',
      author: 'Pipixia Creator',
      cover: '',
      duration: 0,
      stats: {},
      embedUrl: itemPageUrl,
      directVideoUrl: sniffUrls[0],
      formats: sniffUrls.slice(0, 4).map((u, i) => ({
        formatId: `ppx-sniff-${i + 1}`,
        quality: `HD MP4 Stream ${i + 1}`,
        ext: /\.m3u8/i.test(u) ? 'm3u8' : 'mp4',
        url: u,
        hasAudio: true,
        noWatermark: true,
        headers: { 'User-Agent': MOBILE_UA, Referer: 'https://h5.pipix.com/' }
      })),
      downloadHeaders: { 'User-Agent': MOBILE_UA, Referer: 'https://h5.pipix.com/' },
      engine: 'Native Pipixia WebKit Stream Extractor'
    };
  }

  throw new Error('Pipixia trả phản hồi rỗng (API đã khóa truy cập ẩn danh hoặc video không tồn tại). Hãy thử link chia sẻ mới hoặc dán Cookie.');
}

/**
 * 3. Parser cho Douyin (抖音)
 * Tự động giải mã mọi link Douyin (jingxuan?modal_id=..., v.douyin.com/..., douyin.com/video/...)
 * và ký a_bogus qua WebKit Open Player
 */
async function parseDouyin(urlInfo, options = {}) {
  let videoId = urlInfo.videoId;
  if (!videoId) {
    const m =
      urlInfo.resolvedUrl.match(/\/(?:video|note)\/(\d{15,22})/) ||
      urlInfo.resolvedUrl.match(/modal_id=(\d{15,22})/) ||
      urlInfo.resolvedUrl.match(/vid=(\d{15,22})/);
    if (m) videoId = m[1];
  }

  // Nếu người dùng dán link rút gọn v.douyin.com mà chưa giải mã được ID, dùng WebKitSniffer để lấy URL đích
  if (!videoId) {
    const preSniff = await runWebKitSniffer(urlInfo.inputUrl, MOBILE_UA, 6500, { cookie: options.cookie });
    const href = preSniff.finalInfo?.href || '';
    videoId = extractVideoId('douyin', href);
  }

  if (!videoId) {
    throw new Error('Không tìm thấy mã Video ID (aweme_id / modal_id) trong link Douyin.');
  }

  const playerUrl = `https://open.douyin.com/player/video?vid=${videoId}&autoplay=1`;
  const iframeApiUrl = `https://open.douyin.com/api/douyin/v1/video/get_iframe_by_video?video_id=${videoId}`;

  const [iframeInfo, sniffRes] = await Promise.all([
    fetch(iframeApiUrl, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(7000) })
      .then((r) => r.json())
      .catch(() => null),
    runWebKitSniffer(playerUrl, DESKTOP_UA, 8500, { cookie: options.cookie })
  ]);

  let awemeDetail = null;
  let domVideoSrc = null;

  for (const ev of sniffRes.events || []) {
    if ((ev.type === 'xhr' || ev.type === 'fetch') && ev.data?.body) {
      try {
        const parsed = JSON.parse(ev.data.body);
        if (parsed.aweme_detail) {
          awemeDetail = parsed.aweme_detail;
        } else if (parsed.item_list && parsed.item_list[0]) {
          awemeDetail = parsed.item_list[0];
        }
      } catch {}
    } else if ((ev.type === 'video_dom' || ev.type === 'resource_stream') && ev.data?.src) {
      if (!domVideoSrc) domVideoSrc = ev.data.src;
    }
  }

  const dlHeaders = {
    'User-Agent': DESKTOP_UA,
    Referer: 'https://open.douyin.com/'
  };

  if (awemeDetail) {
    const video = awemeDetail.video || {};
    const formats = [];
    const seenUrls = new Set();

    const h264Urls = video.play_addr_h264?.url_list || [];
    for (const u of h264Urls) {
      if (u && u.startsWith('http') && !u.includes('douyin.com/aweme/v1/play') && !seenUrls.has(u)) {
        seenUrls.add(u);
        const sizeMB = video.play_addr_h264.data_size
          ? ` • ${(video.play_addr_h264.data_size / 1024 / 1024).toFixed(1)} MB`
          : '';
        formats.push({
          formatId: 'douyin-h264-1080p',
          quality: `1080P Full HD (${video.play_addr_h264.width || 1920}×${video.play_addr_h264.height || 1080} • H.264${sizeMB})`,
          ext: 'mp4',
          size: video.play_addr_h264.data_size || null,
          url: u,
          hasAudio: true,
          noWatermark: true,
          headers: dlHeaders
        });
        break;
      }
    }

    const bitRates = Array.isArray(video.bit_rate) ? [...video.bit_rate] : [];
    bitRates.sort((a, b) => (a.is_h265 || 0) - (b.is_h265 || 0));

    for (const br of bitRates) {
      const playAddr = br.play_addr;
      const u = (playAddr?.url_list || []).find((link) => link && !link.includes('douyin.com/aweme/v1/play'));
      if (u && !seenUrls.has(u)) {
        seenUrls.add(u);
        const codecLabel = br.is_h265 ? 'H.265' : 'H.264';
        const sizeMB = playAddr.data_size ? ` • ${(playAddr.data_size / 1024 / 1024).toFixed(1)} MB` : '';
        formats.push({
          formatId: `dy-${br.gear_name || 'stream'}`,
          quality: `${playAddr.height || 720}P (${playAddr.width || 1280}×${playAddr.height || 720} • ${codecLabel}${sizeMB})`,
          ext: 'mp4',
          size: playAddr.data_size || null,
          url: u,
          hasAudio: true,
          noWatermark: true,
          headers: dlHeaders
        });
      }
    }

    const fallbackUrl =
      domVideoSrc ||
      (video.play_addr?.url_list || []).find((u) => u && !u.includes('douyin.com/aweme/v1/play')) ||
      video.play_addr?.url_list?.[0];

    if (fallbackUrl && !seenUrls.has(fallbackUrl)) {
      formats.push({
        formatId: 'douyin-default-nowm',
        quality: `Original Stream (${video.width || 1920}×${video.height || 1080})`,
        ext: 'mp4',
        size: video.play_addr?.data_size || null,
        url: fallbackUrl,
        hasAudio: true,
        noWatermark: true,
        headers: dlHeaders
      });
    }

    const directVideoUrl = (formats[0] && formats[0].url) || domVideoSrc;
    const coverUrl =
      video.origin_cover?.url_list?.[0] ||
      video.cover?.url_list?.[0] ||
      video.dynamic_cover?.url_list?.[0] ||
      '';

    return {
      platform: 'douyin',
      platformName: PLATFORMS.douyin.name,
      videoId,
      title: awemeDetail.desc || iframeInfo?.data?.video_title || `Douyin Video ${videoId}`,
      description: awemeDetail.desc || '',
      author: awemeDetail.author?.nickname || 'Douyin Creator',
      authorAvatar: awemeDetail.author?.avatar_thumb?.url_list?.[0] || '',
      cover: coverUrl,
      duration: Math.round((video.duration || 0) / 1000),
      width: video.width || iframeInfo?.data?.video_width || 1920,
      height: video.height || iframeInfo?.data?.video_height || 1080,
      stats: {
        likes: awemeDetail.statistics?.digg_count || 0,
        comments: awemeDetail.statistics?.comment_count || 0,
        shares: awemeDetail.statistics?.share_count || 0,
        favorites: awemeDetail.statistics?.collect_count || 0
      },
      embedUrl: `https://open.douyin.com/player/video?vid=${videoId}&autoplay=0`,
      directVideoUrl,
      formats,
      downloadHeaders: dlHeaders,
      engine: 'Native Douyin WebKit a_bogus Signer + Open Player'
    };
  }

  if (domVideoSrc) {
    return {
      platform: 'douyin',
      platformName: PLATFORMS.douyin.name,
      videoId,
      title: iframeInfo?.data?.video_title || `Douyin Video ${videoId}`,
      description: iframeInfo?.data?.video_title || '',
      author: 'Douyin Creator',
      cover: '',
      duration: 0,
      width: iframeInfo?.data?.video_width || 1920,
      height: iframeInfo?.data?.video_height || 1080,
      stats: {},
      embedUrl: `https://open.douyin.com/player/video?vid=${videoId}&autoplay=0`,
      directVideoUrl: domVideoSrc,
      formats: [
        {
          formatId: 'douyin-dom-stream',
          quality: 'HD MP4 Stream (No Watermark)',
          ext: 'mp4',
          url: domVideoSrc,
          hasAudio: true,
          noWatermark: true,
          headers: dlHeaders
        }
      ],
      downloadHeaders: dlHeaders,
      engine: 'Native Douyin WebKit DOM Stream Extractor'
    };
  }

  throw new Error('Không bắt được luồng video từ Douyin Open Player.');
}

/**
 * 4. Parser cho Kuaishou (快手) - KHÔNG CẦN NGƯỜI DÙNG TỰ LẤY LINK UTM!
 * Người dùng chỉ cần dán bất kỳ link nào (kuaishou.com/short-video/..., v.kuaishou.com/..., kuaishou.com/f/...),
 * hệ thống tự động chuyển đổi sang Mobile H5 UTM (c.kuaishou.com/fw/photo/{id}?fid=1234&cc=share_copylink)
 * và trích xuất mainMvUrls + video_dom qua WebKitSniffer không dính Captcha!
 */
async function parseKuaishou(urlInfo, options = {}) {
  let photoId = urlInfo.videoId;

  // Giữ nguyên tham số chia sẻ thật (fid, shareToken, shareId, cc...) nếu link gốc đã có
  let sniffTargetUrl = urlInfo.resolvedUrl || urlInfo.inputUrl;
  if (photoId) {
    const h5 = new URL(`https://c.kuaishou.com/fw/photo/${photoId}`);
    try {
      const origSp = new URL(urlInfo.resolvedUrl || urlInfo.inputUrl).searchParams;
      for (const k of ['fid', 'cc', 'shareToken', 'shareObjectId', 'shareId', 'shareMethod', 'utm_source']) {
        if (origSp.get(k)) h5.searchParams.set(k, origSp.get(k));
      }
    } catch (_) {}
    if (!h5.searchParams.has('cc')) h5.searchParams.set('cc', 'share_copylink');
    if (!h5.searchParams.has('utm_source')) h5.searchParams.set('utm_source', 'app_share');
    sniffTargetUrl = h5.toString();
  }

  const sniffRes = await runWebKitSniffer(sniffTargetUrl, MOBILE_UA, 9500, { cookie: options.cookie });

  let photoObj = null;
  let domVideoSrc = null;
  const formats = [];
  const seenUrls = new Set();
  const dlHeaders = {
    'User-Agent': MOBILE_UA,
    Referer: 'https://c.kuaishou.com/'
  };

  const addKsFormat = (u, idPrefix, qualityLabel) => {
    if (!u || typeof u !== 'string' || !u.startsWith('http') || seenUrls.has(u) || isPlaceholderMediaUrl(u)) return;
    seenUrls.add(u);
    if (!domVideoSrc) domVideoSrc = u;
    formats.push({
      formatId: `${idPrefix}-${formats.length + 1}`,
      quality: qualityLabel,
      ext: /\.m3u8(?:[?#]|$)/i.test(u) ? 'm3u8' : 'mp4',
      url: u,
      hasAudio: true,
      noWatermark: true,
      headers: dlHeaders
    });
  };

  for (const ev of sniffRes.events || []) {
    if (ev.type === 'window_state') {
      const init = ev.data?.ssr?.initState || (ev.key === 'INIT_STATE' ? ev.data?.raw : null);
      if (init && typeof init === 'object') {
        for (const val of Object.values(init)) {
          if (val && typeof val === 'object' && val.photo && (val.photo.mainMvUrls || val.photo.caption || val.photo.manifest)) {
            photoObj = val.photo;
            break;
          }
        }
      }
      const apollo = ev.data?.ssr?.apollo;
      if (!photoObj && apollo && typeof apollo === 'object') {
        for (const val of Object.values(apollo)) {
          if (val && typeof val === 'object' && (val.photoUrl || val.manifest?.adaptationSet)) {
            photoObj = val;
            if (val.photoUrl) addKsFormat(val.photoUrl, 'ks-apollo', 'HD MP4 (Apollo SSR)');
            break;
          }
        }
      }
    } else if ((ev.type === 'xhr' || ev.type === 'fetch') && ev.data?.body) {
      try {
        const j = JSON.parse(ev.data.body);
        const detail = j?.data?.visionVideoDetail?.photo || j?.photo;
        if (detail && typeof detail === 'object') {
          if (!photoObj) photoObj = detail;
          if (detail.photoUrl) addKsFormat(detail.photoUrl, 'ks-gql', 'HD MP4 (GraphQL)');
          const reps = detail.manifest?.adaptationSet?.[0]?.representation || [];
          reps.sort((a, b) => (b.height || 0) - (a.height || 0));
          for (const rep of reps) {
            if (rep?.url) addKsFormat(rep.url, 'ks-rep', `${rep.height || 720}P MP4 (${rep.qualityLabel || 'Adaptive'})`);
          }
        }
      } catch (_) {}
    } else if ((ev.type === 'video_dom' || ev.type === 'resource_stream') && ev.data?.src) {
      const s = ev.data.src;
      addKsFormat(s, 'ks-hd', s.includes('hd15') ? '1080P Full HD (Kuaishou Direct MP4)' : 'HD MP4 Stream (No Watermark)');
    }
  }

  if (photoObj) {
    if (!photoId) {
      photoId = photoObj.photoId || photoObj.id || extractVideoId('kuaishou', sniffRes.finalInfo?.href || '');
    }
    const mvUrls = photoObj.mainMvUrls || photoObj.ext_params?.video?.mainMvUrls || [];
    for (let i = 0; i < mvUrls.length; i++) {
      addKsFormat(mvUrls[i]?.url, 'ks-mainmv', `Original Mobile MP4 (CDN ${i + 1} • Không Watermark)`);
    }
    const reps = photoObj.manifest?.adaptationSet?.[0]?.representation || [];
    for (const rep of reps) {
      if (rep?.url) addKsFormat(rep.url, 'ks-manifest', `${rep.height || 720}P MP4 (${rep.qualityLabel || 'Manifest'})`);
    }

    const coverUrl =
      photoObj.coverUrls?.[0]?.url ||
      photoObj.headUrls?.[0]?.url ||
      '';

    if (domVideoSrc || formats.length > 0) {
      return {
        platform: 'kuaishou',
        platformName: PLATFORMS.kuaishou.name,
        videoId: photoId || 'ks_video',
        title: photoObj.caption || `Kuaishou Video ${photoId || ''}`,
        description: photoObj.caption || '',
        author: photoObj.userName || 'Kuaishou Creator',
        authorAvatar: photoObj.headUrl || photoObj.headUrls?.[0]?.url || '',
        cover: coverUrl,
        duration: Math.round((photoObj.duration || 0) / 1000),
        width: photoObj.width || 1080,
        height: photoObj.height || 1920,
        stats: {
          likes: photoObj.likeCount || photoObj.realLikeCount || 0,
          views: photoObj.viewCount || 0,
          comments: photoObj.commentCount || 0,
          shares: photoObj.shareCount || 0
        },
        embedUrl: `https://c.kuaishou.com/fw/photo/${photoId || ''}?fid=1234&cc=share_copylink`,
        directVideoUrl: formats[0]?.url || domVideoSrc,
        formats,
        downloadHeaders: dlHeaders,
        engine: 'Native Kuaishou Auto-UTM H5 + WebKit Extractor (No-Watermark)'
      };
    }
  }

  if (domVideoSrc) {
    return {
      platform: 'kuaishou',
      platformName: PLATFORMS.kuaishou.name,
      videoId: photoId || 'ks_video',
      title: sniffRes.finalInfo?.title || `Kuaishou Video ${photoId || ''}`,
      description: '',
      author: 'Kuaishou Creator',
      cover: '',
      duration: 0,
      stats: {},
      embedUrl: sniffTargetUrl,
      directVideoUrl: domVideoSrc,
      formats,
      downloadHeaders: dlHeaders,
      engine: 'Native Kuaishou WebKit Stream Extractor'
    };
  }

  if (sniffRes.finalInfo?.hasCaptcha) {
    throw new Error('Kuaishou yêu cầu xác minh CAPTCHA trên mạng này. Hãy mở link trong trình duyệt, xác minh rồi dán Cookie vào khung "Cookie phiên".');
  }

  throw new Error('Không tìm thấy luồng video Kuaishou (Hãy kiểm tra lại đường dẫn video hoặc dán link chia sẻ kèm Cookie).');
}

/**
 * 5. Parser cho Xiaohongshu / RedNote (小红书)
 * Hỗ trợ cả xiaohongshu.com và rednote.com, giữ xsec_token, ưu tiên stream.h264[].masterUrl đã ký trước originKey.
 */
async function parseXiaohongshu(urlInfo, options = {}) {
  const extractNoteFromState = (st) => {
    if (!st || typeof st !== 'object') return { noteId: urlInfo.videoId, note: null };
    const nid =
      urlInfo.videoId ||
      st.note?.firstNoteId ||
      Object.keys(st.note?.noteDetailMap || {})[0];
    const n =
      st.note?.noteDetailMap?.[nid]?.note ||
      st.noteData?.data?.noteData ||
      st.note?.noteData ||
      null;
    return { noteId: nid, note: n };
  };

  let stateJson = null;
  const html = urlInfo.html || '';
  const stateMatch = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
  if (stateMatch) {
    try {
      stateJson = JSON.parse(stateMatch[1].replace(/:\s*undefined\b/g, ': null'));
    } catch {}
  }

  // Nếu HTML SSR là trang vỏ rỗng / 404 (chưa có note.video), vẫn chạy Sniffer trên URL có giữ xsec_token
  let { noteId, note } = extractNoteFromState(stateJson);
  let hasNoteVideo = Boolean(note?.video?.media?.stream?.h264?.length || note?.video?.media?.stream?.h265?.length || note?.video?.consumer?.originVideoKey || note?.video?.consumer?.origin_video_key);
  let domVideoSrc = null;
  let finalHref = urlInfo.resolvedUrl || urlInfo.inputUrl;

  if (!hasNoteVideo) {
    const targetSniff = (urlInfo.resolvedUrl && !/\/404\//.test(urlInfo.resolvedUrl)) ? urlInfo.resolvedUrl : urlInfo.inputUrl;
    const sniff = await runWebKitSniffer(targetSniff, DESKTOP_UA, 10000, { cookie: options.cookie });
    if (sniff.finalInfo?.href) finalHref = sniff.finalInfo.href;
    for (const ev of sniff.events || []) {
      if (ev.type === 'window_state' && (ev.data?.ssr?.initialState || ev.data?.raw)) {
        const cand = ev.data?.ssr?.initialState || ev.data?.raw;
        const ex = extractNoteFromState(cand);
        if (ex.note) {
          stateJson = cand;
          noteId = ex.noteId;
          note = ex.note;
        }
      } else if ((ev.type === 'video_dom' || ev.type === 'resource_stream') && ev.data?.src && !isPlaceholderMediaUrl(ev.data.src)) {
        if (!domVideoSrc) domVideoSrc = ev.data.src;
      }
    }
    if (!domVideoSrc) {
      domVideoSrc = extractMediaUrlsFromSniffEvents(sniff.events || [])[0] || null;
    }
  }

  const refererHost = /rednote\.com/i.test(finalHref) ? 'https://www.rednote.com/' : 'https://www.xiaohongshu.com/';
  const dlHeaders = {
    'User-Agent': DESKTOP_UA,
    Referer: refererHost
  };

  if (note) {
    const originKey = note.video?.consumer?.originVideoKey || note.video?.consumer?.origin_video_key;
    const h264Streams = note.video?.media?.stream?.h264 || [];
    const h265Streams = note.video?.media?.stream?.h265 || [];

    const formats = [];
    const seen = new Set();
    const pushFmt = (fmt) => {
      if (!fmt.url || seen.has(fmt.url)) return;
      seen.add(fmt.url);
      formats.push(fmt);
    };

    // Ưu tiên masterUrl đã ký (ít lỗi 403/404 hơn sns-video-bd/{originKey})
    for (const s of [...h264Streams, ...h265Streams]) {
      const streamUrl = s.masterUrl || s.master_url || s.backupUrls?.[0];
      if (streamUrl) {
        pushFmt({
          formatId: `xhs-${(s.streamDesc || 'stream').replace(/\s+/g, '_')}`,
          quality: `${s.width || 1080}×${s.height || 1920} (${s.streamDesc || 'H.264'})`,
          ext: 'mp4',
          url: streamUrl,
          hasAudio: true,
          noWatermark: true,
          headers: dlHeaders
        });
      }
    }

    if (originKey) {
      pushFmt({
        formatId: 'xhs-origin-nowm',
        quality: 'Original Master MP4 (No Watermark)',
        ext: 'mp4',
        url: `https://sns-video-bd.xhscdn.com/${originKey}`,
        hasAudio: true,
        noWatermark: true,
        headers: dlHeaders
      });
    }

    if (domVideoSrc) {
      pushFmt({
        formatId: 'xhs-dom-stream',
        quality: 'HD MP4 Stream (WebKit)',
        ext: 'mp4',
        url: domVideoSrc,
        hasAudio: true,
        noWatermark: true,
        headers: dlHeaders
      });
    }

    if (formats.length > 0) {
      return {
        platform: 'xiaohongshu',
        platformName: PLATFORMS.xiaohongshu.name,
        videoId: noteId || 'xhs_note',
        title: note.title || note.desc || `Xiaohongshu Note ${noteId}`,
        description: note.desc || '',
        author: note.user?.nickname || 'Xiaohongshu Creator',
        authorAvatar: note.user?.avatar || '',
        cover: note.imageList?.[0]?.urlDefault || '',
        duration: Math.round(note.video?.capa?.duration || 0),
        stats: {
          likes: parseInt(note.interactInfo?.likedCount || '0', 10) || 0,
          favorites: parseInt(note.interactInfo?.collectedCount || '0', 10) || 0,
          comments: parseInt(note.interactInfo?.commentCount || '0', 10) || 0,
          shares: parseInt(note.interactInfo?.shareCount || '0', 10) || 0
        },
        embedUrl: urlInfo.resolvedUrl,
        directVideoUrl: formats[0].url,
        formats,
        downloadHeaders: dlHeaders,
        engine: 'Native Xiaohongshu / RedNote Auto-State & Stream Extractor'
      };
    }
  }

  if (domVideoSrc) {
    return {
      platform: 'xiaohongshu',
      platformName: PLATFORMS.xiaohongshu.name,
      videoId: urlInfo.videoId || 'xhs_note',
      title: `Xiaohongshu Video ${urlInfo.videoId || ''}`,
      description: '',
      author: 'Xiaohongshu Creator',
      cover: '',
      duration: 0,
      stats: {},
      embedUrl: urlInfo.resolvedUrl,
      directVideoUrl: domVideoSrc,
      formats: [
        {
          formatId: 'xhs-webkit-stream',
          quality: 'HD MP4 Stream',
          ext: 'mp4',
          url: domVideoSrc,
          hasAudio: true,
          noWatermark: true,
          headers: dlHeaders
        }
      ],
      downloadHeaders: dlHeaders,
      engine: 'Native Xiaohongshu / RedNote WebKit Stream Extractor'
    };
  }

  const missingToken = !/xsec_token=/i.test(urlInfo.inputUrl || '') && !/xsec_token=/i.test(urlInfo.resolvedUrl || '');
  if (/\/404\/sec_|error_code=300031/i.test(finalHref) || missingToken) {
    throw new Error('Xiaohongshu/RedNote từ chối truy cập (thiếu xsec_token hoặc bài viết yêu cầu đăng nhập). Hãy copy nguyên link từ nút Chia sẻ (có xsec_token / xhslink.com) hoặc dán Cookie.');
  }
  throw new Error('Không tìm thấy luồng video trong liên kết Tiểu Hồng Thư / RedNote này (có thể là bài đăng ảnh).');
}

/**
 * 6. Parser cho Jianying / CapCut (剪映 / capcut.com)
 */
async function parseJianying(urlInfo, options = {}) {
  const html = urlInfo.html || '';
  const templateId = urlInfo.videoId;
  const pageUrl = urlInfo.resolvedUrl || urlInfo.inputUrl;
  const isCapCut = /capcut\.com/i.test(pageUrl);
  const dlHeaders = {
    'User-Agent': isCapCut ? DESKTOP_UA : MOBILE_UA,
    Referer: isCapCut ? 'https://www.capcut.com/' : 'https://www.jianying.com/'
  };

  const videoUrlMatch =
    html.match(/"(?:video_url|videoUrl|playUrl|play_url)"\s*:\s*"(https?:(?:\\\/|\/){2}[^"]+)"/) ||
    html.match(/"play_addr"\s*:\s*\{[^}]*"url_list"\s*:\s*\[\s*"(https?:[^"]+)"/) ||
    html.match(/(https?:\/\/[^"'\s\\]*capcutvod\.com\/[^"'\s\\]+)/);

  if (videoUrlMatch) {
    let rawUrl = videoUrlMatch[1];
    try { rawUrl = JSON.parse(`"${rawUrl}"`); } catch (_) { rawUrl = rawUrl.replace(/\\\//g, '/').replace(/\\u0026/gi, '&'); }
    if (!isPlaceholderMediaUrl(rawUrl)) {
      const $ = cheerio.load(html);
      const title =
        $('meta[property="og:title"]').attr('content') ||
        $('title').text() ||
        `Jianying Template ${templateId || ''}`;
      const cover = $('meta[property="og:image"]').attr('content') || '';

      return {
        platform: 'jianying',
        platformName: PLATFORMS.jianying.name,
        videoId: templateId || 'jy_template',
        title: title.trim(),
        description: $('meta[name="description"]').attr('content') || '',
        author: isCapCut ? 'CapCut Creator' : 'Jianying Creator',
        cover,
        duration: 0,
        embedUrl: pageUrl,
        directVideoUrl: rawUrl,
        formats: [
          {
            formatId: 'jianying-template-hd',
            quality: 'Original Template Video (No Watermark)',
            ext: /\.m3u8/i.test(rawUrl) ? 'm3u8' : 'mp4',
            url: rawUrl,
            hasAudio: true,
            noWatermark: true,
            headers: dlHeaders
          }
        ],
        downloadHeaders: dlHeaders,
        engine: 'Native Jianying / CapCut SSR Template Extractor'
      };
    }
  }

  const sniff = await runWebKitSniffer(pageUrl, isCapCut ? DESKTOP_UA : MOBILE_UA, 10000, { cookie: options.cookie });
  const sniffUrls = extractMediaUrlsFromSniffEvents(sniff.events || []);
  if (sniffUrls.length > 0) {
    return {
      platform: 'jianying',
      platformName: PLATFORMS.jianying.name,
      videoId: templateId || 'jy_template',
      title: sniff.finalInfo?.title || `Jianying Video ${templateId || ''}`,
      description: '',
      author: isCapCut ? 'CapCut Creator' : 'Jianying Creator',
      cover: '',
      duration: 0,
      embedUrl: pageUrl,
      directVideoUrl: sniffUrls[0],
      formats: sniffUrls.slice(0, 4).map((u, i) => ({
        formatId: `jianying-webkit-${i + 1}`,
        quality: `HD Template Stream ${i + 1} (No Watermark)`,
        ext: /\.m3u8/i.test(u) ? 'm3u8' : 'mp4',
        url: u,
        hasAudio: true,
        noWatermark: true,
        headers: dlHeaders
      })),
      downloadHeaders: dlHeaders,
      engine: 'Native Jianying / CapCut WebKit Stream Extractor'
    };
  }

  throw new Error('Không tìm thấy video mẫu trong link Jianying/CapCut này (hãy dùng link capcut.com/template-detail/... hoặc link chia sẻ trực tiếp từ app).');
}

/**
 * 7. Parser đầy đủ cho MangoTV (芒果TV) — dùng API player/video + getSource chính thức (tk2 + pm2 -> HLS .m3u8)
 */
async function parseMangoTv(urlInfo, options = {}) {
  const vid = urlInfo.videoId;
  if (!vid) throw new Error('Không tách được video_id từ link MangoTV.');

  const did = crypto.randomUUID ? crypto.randomUUID() : '12345678-1234-4123-8123-1234567890ab';
  const tk2Raw = `did=${did}|pno=1030|ver=0.3.0301|clit=${Math.floor(Date.now() / 1000)}`;
  const tk2 = Buffer.from(tk2Raw)
    .toString('base64')
    .replace(/\+/g, '_')
    .replace(/\//g, '~')
    .replace(/=/g, '-')
    .split('')
    .reverse()
    .join('');

  const headers = {
    'User-Agent': DESKTOP_UA,
    Referer: 'https://www.mgtv.com/',
    Origin: 'https://www.mgtv.com',
    ...(options.cookie ? { Cookie: options.cookie } : {})
  };

  const pvUrl = `https://pcweb.api.mgtv.com/player/video?did=${encodeURIComponent(did)}&suuid=${encodeURIComponent(did)}&cxid=&tk2=${encodeURIComponent(tk2)}&video_id=${encodeURIComponent(vid)}&type=pch5&src=&abroad=`;
  const pvRes = await fetch(pvUrl, { headers, signal: AbortSignal.timeout(9000) });
  const pvJson = await pvRes.json();
  if (pvJson?.code !== 200 || !pvJson?.data?.atc?.pm2) {
    throw new Error(`MangoTV API từ chối (${pvJson?.code ?? pvRes.status}): ${pvJson?.msg || 'Video không tồn tại hoặc bị giới hạn khu vực.'}`);
  }

  const info = pvJson.data.info || {};
  const pm2 = pvJson.data.atc.pm2;
  const duration = parseInt(info.duration || info.time || '0', 10) || 0;
  const trialSec = parseInt(info.trialtime || '0', 10) || 0;
  const isDrm = String(info.drmFlag || '0') === '1';

  const gsUrl = `https://pcweb.api.mgtv.com/player/getSource?tk2=${encodeURIComponent(tk2)}&pm2=${encodeURIComponent(pm2)}&video_id=${encodeURIComponent(vid)}&type=pch5&src=int`;
  const gsRes = await fetch(gsUrl, { headers, signal: AbortSignal.timeout(9000) });
  const gsJson = await gsRes.json();
  const domains = Array.isArray(gsJson?.data?.stream_domain) ? gsJson.data.stream_domain : [];
  const rawStreams = (Array.isArray(gsJson?.data?.stream) ? gsJson.data.stream : []).filter((s) => s && s.url);

  if (domains.length === 0 || rawStreams.length === 0) {
    throw new Error(isDrm ? 'Video MangoTV này được bảo vệ DRM.' : 'MangoTV không trả về luồng phát khả dụng (có thể yêu cầu Cookie VIP).');
  }

  const isPreviewDomain = domains.some((d) => /preview-disp/i.test(String(d)));
  const isVipPreview = Boolean(isPreviewDomain || (String(info.paymark) === '1' && trialSec > 0 && duration > trialSec * 1.5));

  // Giải mã tối đa 4 chất lượng cao nhất song song qua dispatch domain
  const qualityRank = { 蓝光: 5, '4K': 6, 超清: 4, 高清: 3, 标清: 2, 流畅: 1 };
  rawStreams.sort((a, b) => (qualityRank[b.name] || Number(b.def) || 0) - (qualityRank[a.name] || Number(a.def) || 0));

  const formats = [];
  await Promise.all(
    rawStreams.slice(0, 4).map(async (st, idx) => {
      const baseDom = String(domains[0]).replace(/^http:\/\//i, 'https://');
      const tryUrls = [`${baseDom}${st.url}`, `${domains[0]}${st.url}`];
      for (const dispUrl of [...new Set(tryUrls)]) {
        try {
          const dRes = await fetch(dispUrl, { headers, signal: AbortSignal.timeout(7000) });
          const dJson = await dRes.json();
          if (dJson?.info && /^https?:\/\//i.test(dJson.info)) {
            formats.push({
              rank: qualityRank[st.name] || 4 - idx,
              formatId: `mgtv-hls-${st.def || idx + 1}`,
              quality: `${st.name || 'HD'} • HLS .m3u8${isVipPreview ? ` (Xem thử ${trialSec || 30}s VIP)` : ''}`,
              ext: 'm3u8',
              url: dJson.info,
              hasAudio: true,
              noWatermark: true,
              isPreview: isVipPreview,
              headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://www.mgtv.com/' }
            });
            break;
          }
        } catch (_) {}
      }
    })
  );
  formats.sort((a, b) => b.rank - a.rank);
  for (const f of formats) delete f.rank;

  if (formats.length === 0) {
    throw new Error('Không giải mã được link HLS (.m3u8) từ máy chủ MangoTV.');
  }

  const accessInfo = isVipPreview
    ? {
        status: 'preview_only',
        reasonCode: 'VIP_REQUIRED',
        isPreviewOnly: true,
        expectedDurationSec: duration,
        availableDurationSec: trialSec || 0,
        userMessage: `Tập MangoTV này là nội dung VIP (${info.tips?.preview_tips || `chỉ cho xem thử ${trialSec || 30}s`}). Dán Cookie tài khoản VIP MangoTV vào ô "Cookie phiên" để tải trọn tập.`
      }
    : { status: 'full', reasonCode: 'FREE', isPreviewOnly: false, expectedDurationSec: duration, availableDurationSec: duration, userMessage: '' };

  return {
    platform: 'mangotv',
    platformName: PLATFORMS.mangotv.name,
    videoId: vid,
    title: info.partName || `${info.title || ''} ${info.series || ''}`.trim() || `MangoTV ${vid}`,
    description: info.desc || '',
    author: info.collection_name || 'MangoTV (芒果TV)',
    cover: info.thumb ? String(info.thumb).replace(/^http:/, 'https:') : '',
    duration,
    stats: {},
    accessInfo,
    embedUrl: `https://www.mgtv.com/s/${vid}.html`,
    directVideoUrl: formats[0].url,
    formats,
    downloadHeaders: { 'User-Agent': DESKTOP_UA, Referer: 'https://www.mgtv.com/' },
    engine: 'Native MangoTV WebPlayer API (HLS)'
  };
}

/**
 * 8. Giải mã `vid` cho link Tencent Video chỉ có mã cover (/x/cover/{cid}.html)
 */
async function resolveTencentCoverVid(urlInfo, options = {}) {
  let html = urlInfo.html || '';
  if (!html && urlInfo.resolvedUrl) {
    try {
      const res = await fetch(urlInfo.resolvedUrl, {
        headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://v.qq.com/', ...(options.cookie ? { Cookie: options.cookie } : {}) },
        signal: AbortSignal.timeout(7000)
      });
      html = await res.text();
    } catch (_) {}
  }
  if (!html) return null;
  const m =
    html.match(/rel=["']canonical["'][^>]*href=["'][^"']*\/([a-z0-9]{11})\.html/i) ||
    html.match(/"vid"\s*:\s*"([a-z0-9]{11})"/i) ||
    html.match(/\/x\/cover\/[a-z0-9]+\/([a-z0-9]{11})\.html/i);
  return m ? m[1] : null;
}

/**
 * 9. Parser cho Xigua Video (西瓜视频) — chạy Sniffer vượt trang chờ JS ttwid & giải mã _SSR_HYDRATED_DATA base64 main_url
 */
async function parseXigua(urlInfo, options = {}) {
  const vid = urlInfo.videoId;
  const targetUrl = urlInfo.resolvedUrl || (vid ? `https://www.ixigua.com/${vid}` : urlInfo.inputUrl);
  const sniff = await runWebKitSniffer(targetUrl, DESKTOP_UA, 12000, { cookie: options.cookie });

  const formats = [];
  const seen = new Set();
  const dlHeaders = { 'User-Agent': DESKTOP_UA, Referer: 'https://www.ixigua.com/' };
  const decodeMaybeBase64 = (s) => {
    if (!s || typeof s !== 'string') return '';
    if (/^https?:\/\//i.test(s)) return s;
    try {
      const dec = Buffer.from(s, 'base64').toString('utf8');
      if (/^https?:\/\//i.test(dec)) return dec;
    } catch (_) {}
    return '';
  };

  let metaTitle = sniff.finalInfo?.title || `Xigua Video ${vid || ''}`;
  let metaAuthor = 'Xigua Creator';
  let metaCover = '';
  let metaDur = 0;

  for (const ev of sniff.events || []) {
    const ssr = ev.type === 'window_state' ? ev.data?.ssr?.ssrHydrated || ev.data?.raw : null;
    if (ssr && typeof ssr === 'object') {
      const packer = ssr?.anyVideo?.gidInformation?.packerData?.video || ssr?.video;
      if (packer) {
        if (packer.title) metaTitle = packer.title;
        if (packer.user_info?.name) metaAuthor = packer.user_info.name;
        if (packer.poster_url) metaCover = packer.poster_url;
        if (packer.video_duration) metaDur = Math.round(Number(packer.video_duration) || 0);
        const vList = packer.videoResource?.normal?.video_list || {};
        const entries = Object.values(vList).filter(Boolean).sort((a, b) => (b.vheight || 0) - (a.vheight || 0));
        for (const item of entries) {
          const u = decodeMaybeBase64(item.main_url) || decodeMaybeBase64(item.backup_url_1);
          if (u && !seen.has(u)) {
            seen.add(u);
            formats.push({
              formatId: `xigua-${item.definition || formats.length + 1}`,
              quality: `${item.definition || (item.vheight ? `${item.vheight}P` : 'HD')} • MP4 (${item.codec_type || 'H.264'})`,
              ext: 'mp4',
              width: item.vwidth || null,
              height: item.vheight || null,
              size: item.size || null,
              url: u,
              hasAudio: true,
              noWatermark: true,
              headers: dlHeaders
            });
          }
        }
      }
    }
  }

  for (const u of extractMediaUrlsFromSniffEvents(sniff.events || [])) {
    if (!seen.has(u)) {
      seen.add(u);
      formats.push({
        formatId: `xigua-sniff-${formats.length + 1}`,
        quality: /\.m3u8/i.test(u) ? 'HD HLS Stream' : 'HD MP4 Stream',
        ext: /\.m3u8/i.test(u) ? 'm3u8' : 'mp4',
        url: u,
        hasAudio: true,
        noWatermark: true,
        headers: dlHeaders
      });
    }
  }

  if (formats.length > 0) {
    return {
      platform: 'xigua',
      platformName: PLATFORMS.xigua.name,
      videoId: vid || 'xigua_video',
      title: metaTitle,
      description: '',
      author: metaAuthor,
      cover: metaCover,
      duration: metaDur,
      stats: {},
      embedUrl: vid ? `https://www.ixigua.com/iframe/${vid}?autoplay=1` : targetUrl,
      directVideoUrl: formats[0].url,
      formats,
      downloadHeaders: dlHeaders,
      engine: 'Native Xigua WebKit + SSR Base64 Extractor'
    };
  }
  throw new Error('Xigua Video yêu cầu Cookie ttwid / phiên trình duyệt (dán Cookie ixigua.com vào khung "Cookie phiên").');
}

/**
 * 10. Parser cho WeTV (wetv.vip) — bắt luồng HLS .m3u8 thật sau khi lọc bỏ URL tracking h.trace.qq.com / htrace.wetvinfo.com
 */
async function parseWeTv(urlInfo, options = {}) {
  const targetUrl = urlInfo.resolvedUrl || urlInfo.inputUrl;
  const sniff = await runWebKitSniffer(targetUrl, DESKTOP_UA, 12000, { cookie: options.cookie });
  const finalHref = sniff.finalInfo?.href || targetUrl;
  const dlHeaders = { 'User-Agent': DESKTOP_UA, Referer: finalHref };

  const urls = extractMediaUrlsFromSniffEvents(sniff.events || []);
  // Bóc thêm URL từ phản hồi JSON proxyhttp/getvinfo của WeTV nếu có
  for (const ev of sniff.events || []) {
    if ((ev.type === 'xhr' || ev.type === 'fetch') && ev.data?.body && /vinfo|vl|ul/i.test(ev.data.body)) {
      try {
        const j = JSON.parse(ev.data.body);
        const vinfo = typeof j?.vinfo === 'string' ? JSON.parse(j.vinfo) : j?.vinfo || j;
        const viList = vinfo?.vl?.vi || [];
        for (const vi of viList) {
          for (const ui of vi?.ul?.ui || []) {
            if (ui?.url && /^https?:\/\//i.test(ui.url)) {
              const full = ui.url.includes('.m3u8') || ui.url.includes('.mp4') ? ui.url : (ui.hls?.pt ? `${ui.url}${ui.hls.pt}` : '');
              if (full && !isPlaceholderMediaUrl(full) && !urls.includes(full)) urls.unshift(full);
            }
          }
        }
      } catch (_) {}
    }
  }

  if (urls.length > 0) {
    const resolvedVid = extractVideoId('wetv', finalHref) || urlInfo.videoId || 'wetv_video';
    return {
      platform: 'wetv',
      platformName: PLATFORMS.wetv.name,
      videoId: resolvedVid,
      title: sniff.finalInfo?.title || `WeTV ${resolvedVid}`,
      description: '',
      author: 'WeTV',
      cover: '',
      duration: 0,
      stats: {},
      embedUrl: finalHref,
      directVideoUrl: urls[0],
      formats: urls.slice(0, 6).map((u, i) => ({
        formatId: `wetv-hls-${i + 1}`,
        quality: /\.m3u8/i.test(u) ? `HD HLS Stream ${i + 1} (WeTV)` : `HD MP4 Stream ${i + 1} (WeTV)`,
        ext: /\.m3u8/i.test(u) ? 'm3u8' : 'mp4',
        url: u,
        hasAudio: true,
        noWatermark: true,
        headers: dlHeaders
      })),
      downloadHeaders: dlHeaders,
      engine: 'Native WeTV WebKit HLS Extractor'
    };
  }
  throw new Error('Chưa bắt được luồng HLS từ WeTV (tập phim có thể yêu cầu VIP/DRM hoặc đăng nhập Cookie wetv.vip).');
}

/**
 * Fallback metadata cho MangoTV (芒果TV)
 */
async function parseMangoTvMetadata(urlInfo) {
  const vid = urlInfo.videoId;
  if (!vid) return null;
  try {
    const infoUrl = `https://pcweb.api.mgtv.com/video/info?vid=${vid}`;
    const res = await fetch(infoUrl, {
      headers: { 'User-Agent': DESKTOP_UA, Referer: 'https://www.mgtv.com/' },
      signal: AbortSignal.timeout(7000)
    });
    const json = await res.json();
    if (json?.code === 200 && json?.data?.info) {
      const info = json.data.info;
      return {
        title: `${info.title || ''} ${info.desc || ''}`.trim() || `MangoTV ${vid}`,
        description: info.story || info.desc || '',
        cover: info.img || '',
        duration: parseInt(info.time || '0', 10) || 0,
        author: info.RootName || 'MangoTV (芒果TV)'
      };
    }
  } catch {}
  return null;
}

function extractHtmlPageMetadata(html, fallbackTitle = 'Video') {
  if (!html) return { title: fallbackTitle, description: '', cover: '' };
  const $ = cheerio.load(html);
  const title =
    $('meta[property="og:title"]').attr('content') ||
    $('meta[name="title"]').attr('content') ||
    $('title').first().text() ||
    fallbackTitle;
  const description =
    $('meta[property="og:description"]').attr('content') ||
    $('meta[name="description"]').attr('content') ||
    '';
  let cover =
    $('meta[property="og:image"]').attr('content') ||
    $('meta[itemprop="image"]').attr('content') ||
    '';
  if (cover.startsWith('//')) cover = 'https:' + cover;

  return {
    title: title.trim(),
    description: description.trim(),
    cover: cover.trim()
  };
}

module.exports = {
  MOBILE_UA,
  DESKTOP_UA,
  isPlaceholderMediaUrl,
  extractMediaUrlsFromSniffEvents,
  runWebKitSniffer,
  resolveRedirect,
  parseBilibili,
  parsePipixia,
  parseDouyin,
  parseXiaohongshu,
  parseKuaishou,
  parseJianying,
  parseMangoTv,
  resolveTencentCoverVid,
  parseXigua,
  parseWeTv,
  parseMangoTvMetadata,
  extractHtmlPageMetadata
};
