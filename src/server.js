const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const {
  PLATFORMS,
  analyzeVideo,
  startRealDownload,
  cancelDownloadJob,
  removeDownloadItem,
  getDownloadsList,
  getFfmpegPath,
  verifyBilibiliCookieSession,
  clearBilibiliWbiCache
} = require('./extractors');
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version || '1.3.0';
  } catch (_) {
    return '1.3.0';
  }
})();
const { DESKTOP_UA } = require('./extractors/custom_parsers');
const {
  DEFAULT_ROOT_DIR,
  getStorageOverview,
  saveSettings,
  getPlatformDownloadDir,
  pickNativeFolderDialog,
  pickNativeFileDialog,
  openInSystemExplorer
} = require('./storage_config');
const {
  SUPPORTED_FORMATS,
  startConversionJob,
  cancelConversionJob,
  getConversionsList
} = require('./converter_engine');
const {
  CAP_STATUS,
  getSystemCapabilities,
  getCapabilitiesSnapshot,
  triggerBackgroundCapabilitiesCheck
} = require('./capabilities');
const {
  getInstallableToolsCatalog,
  startToolInstallJob,
  getToolInstallJob,
  getUninstallPlan,
  uninstallTool
} = require('./tool_installer');
const {
  ACCOUNT_SCAN_SUPPORT,
  previewAccountTarget,
  startAccountScanJob,
  getAccountScanStatus,
  cancelAccountScanJob,
  enqueueBatchDownloads,
  clearPendingBatchQueue,
  getBatchQueueInfo,
  startMultiAccountScan,
  getMultiAccountScanStatus,
  cancelMultiAccountScan
} = require('./account_scanner');
const { startLinkBatch, getLinkBatch, cancelLinkBatch } = require('./link_batch');

// Windows: chuyển bản Qwen cũ (nếu có) sang thư mục dùng chung %USERPROFILE%\QwenLocal, ghi file mô tả & lối tắt — chạy nền
if (process.platform === 'win32' && !process.env.CN_SKIP_QWEN_HOME) {
  setImmediate(() => {
    require('./qwen_shared_home')
      .ensureSharedHome((m) => console.log(`[Qwen Local] ${m}`))
      .catch(() => {});
  });
}
const {
  VOICE_CATALOG,
  LOCAL_MODELS_CATALOG,
  TRANSLATION_PROVIDERS_CATALOG,
  TRANSLATION_STYLES,
  previewOcrFrame,
  LANGUAGE_INFO,
  DUBBING_PIPELINE_STEPS,
  getSupportedVoices,
  getLocalModelsCatalogStatus,
  retranslateSegments,
  extractAndPrepareSegments,
  generateVoicePreviewAudio,
  startDubbingJob,
  getDubbingJob,
  getAllDubbingJobs,
  cancelDubbingJob,
  startExtractTask,
  resumeExtractTask,
  getExtractTask,
  cancelExtractTask,
  resumeDubbingJob
} = require('./dubbing_engine');
const {
  getPublicAiConfig,
  saveAiConfig,
  testProviderConnection,
  getAiLogs,
  redactSecrets
} = require('./ai/ai_provider_manager');
const {
  SUPPORTED_SUBTITLE_FONTS,
  DEFAULT_SUBTITLE_STYLE,
  PREVIEW_CACHE_DIR,
  probeVideoDetails,
  sanitizeBlurRegions,
  sanitizeSubtitleStyle,
  wrapSubtitleText,
  generateAssContent,
  detectBlurRegionsWithOcr,
  trackBlurRegionOpticalFlow,
  renderPreviewClip,
  exportSubtitleFile,
  registerUploadedEditorVideo,
  getEligibleSubtitleEditorVideos,
  loadVideoProjectContext,
  saveVideoProjectContext,
  startExportVideoJob,
  getExportVideoJob,
  getAllExportVideoJobs,
  cancelExportVideoJob
} = require('./subtitle_blur_engine');

const editorAllowedVideos = new Set();
function normalizeAllowedVideoKey(filePath) {
  const real = fs.realpathSync(filePath);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
function allowExternalMediaFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return;
  try {
    const real = fs.realpathSync(filePath);
    if (MEDIA_EXTS.has(path.extname(real).toLowerCase())) {
      editorAllowedVideos.add(process.platform === 'win32' ? real.toLowerCase() : real);
    }
  } catch (_) {}
}

const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Chỉ cho phép giao diện của chính ứng dụng (cùng origin 127.0.0.1/localhost) gọi API.
 * Chặn website bên ngoài gọi API cục bộ (CSRF / đọc file qua /api/play-local) và DNS rebinding.
 */
function localOriginGuard(req, res, next) {
  const hostHeader = String(req.headers.host || '');
  const hostName = hostHeader.replace(/:\d+$/, '');
  if (!LOCAL_HOSTNAMES.has(hostName)) {
    return res.status(403).json({ success: false, error: 'Host không hợp lệ (chỉ chấp nhận 127.0.0.1/localhost).' });
  }
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    try {
      const o = new URL(origin);
      if (!LOCAL_HOSTNAMES.has(o.hostname) || o.host !== hostHeader) {
        return res.status(403).json({ success: false, error: 'Origin không được phép truy cập API cục bộ.' });
      }
    } catch (_) {
      return res.status(403).json({ success: false, error: 'Origin không hợp lệ.' });
    }
  } else if (origin === 'null') {
    return res.status(403).json({ success: false, error: 'Origin không được phép truy cập API cục bộ.' });
  }
  const site = req.headers['sec-fetch-site'];
  if (site && site === 'cross-site') {
    return res.status(403).json({ success: false, error: 'Yêu cầu cross-site bị chặn.' });
  }
  next();
}

const MEDIA_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.flv', '.mp3', '.wav', '.m4a', '.flac', '.aac', '.gif']);

/** Chỉ phục vụ file media nằm trong thư mục lưu của ứng dụng hoặc thư mục nghe thử tạm. */
const THUMB_DIR = path.join(process.env.CN_AI_CONFIG_DIR || path.join(__dirname, '..', 'config'), 'thumbs');
const thumbJobs = new Map();
let thumbRunning = 0;
const thumbWaiters = [];
let lastThumbError = '';
function getVideoThumbnail(filePath) {
  const st = fs.statSync(filePath);
  const key = require('crypto').createHash('sha1').update(`${path.resolve(filePath)}|${st.size}|${st.mtimeMs}`).digest('hex');
  const out = path.join(THUMB_DIR, `${key}.jpg`);
  if (fs.existsSync(out) && fs.statSync(out).size > 0) return Promise.resolve(out);
  if (thumbJobs.has(key)) return thumbJobs.get(key);
  const run = async () => {
    if (thumbRunning >= 2) await new Promise((r) => thumbWaiters.push(r));
    thumbRunning++;
    try {
      fs.mkdirSync(THUMB_DIR, { recursive: true });
      const ff = getFfmpegPath();
      const tmp = `${out}.part.jpg`;
      for (const at of ['1', '0']) {
        const ok = await new Promise((resolve) => {
          const p = spawn(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', at, '-i', filePath, '-frames:v', '1', '-vf', 'scale=240:-2', '-q:v', '6', tmp], { windowsHide: true });
          let errTxt = '';
          p.stderr.on('data', (d) => (errTxt = (errTxt + d).slice(-300)));
          const t = setTimeout(() => p.kill('SIGKILL'), 20000);
          p.on('error', (e) => {
            lastThumbError = `không chạy được ffmpeg (${ff}): ${e.message}`;
            resolve(false);
          });
          p.on('close', (code) => {
            clearTimeout(t);
            const ok = code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0;
            if (!ok) lastThumbError = `ffmpeg mã ${code}: ${errTxt.trim()}`;
            resolve(ok);
          });
        });
        if (ok) {
          fs.renameSync(tmp, out);
          return out;
        }
      }
      return null;
    } finally {
      thumbRunning--;
      const next = thumbWaiters.shift();
      if (next) next();
      thumbJobs.delete(key);
    }
  };
  const pr = run();
  thumbJobs.set(key, pr);
  return pr;
}

function isServableMediaPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch (_) {
    return false;
  }
  if (!MEDIA_EXTS.has(path.extname(real).toLowerCase())) return false;
  const roots = [];
  try {
    const ov = getStorageOverview();
    if (ov && ov.rootDir) roots.push(ov.rootDir);
    for (const d of Object.values((ov && ov.platforms) || {})) if (d && (d.effectiveDir || d.customDir)) roots.push(d.effectiveDir || d.customDir);
  } catch (_) {}
  roots.push(path.join(os.tmpdir(), 'cn_video_scraper_voice_previews'));
  roots.push(PREVIEW_CACHE_DIR);
  const realKey = process.platform === 'win32' ? real.toLowerCase() : real;
  if (editorAllowedVideos.has(realKey)) return true;
  // File đầu ra do chính tác vụ lồng tiếng hoặc xuất phụ đề/blur tạo (kể cả khi người dùng chọn thư mục đầu ra bên ngoài) — khớp đúng từng file
  try {
    for (const j of getAllDubbingJobs()) {
      const out = j && j.status === 'completed' && (j.outputPath || j.outputVideoPath);
      if (out && fs.existsSync(out) && normalizeAllowedVideoKey(out) === realKey) return true;
    }
    for (const j of getAllExportVideoJobs()) {
      const out = j && j.status === 'completed' && j.outputPath;
      if (out && fs.existsSync(out) && normalizeAllowedVideoKey(out) === realKey) return true;
    }
  } catch (_) {}
  return roots.some((r) => {
    try {
      const rr = fs.realpathSync(r);
      const rel = path.relative(rr, real);
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    } catch (_) {
      return false;
    }
  });
}

const MEDIA_MIME = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.gif': 'image/gif'
};

/**
 * Phục vụ file media có hỗ trợ HTTP Range (206 Partial Content).
 * WebKit/Safari (giao diện ứng dụng macOS dùng WKWebView) BẮT BUỘC có Range + Content-Length để phát audio/video.
 */
function sendMediaFile(req, res, filePath) {
  const contentType = MEDIA_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const total = fs.statSync(filePath).size;
  const range = req.headers.range;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  if (range) {
    const parts = String(range).replace(/bytes=/, '').split('-');
    let start = parseInt(parts[0], 10);
    let end = parts[1] ? parseInt(parts[1], 10) : total - 1;
    if (!Number.isFinite(start) && Number.isFinite(end)) {
      start = Math.max(0, total - end);
      end = total - 1;
    }
    if (!Number.isFinite(start) || start < 0 || start >= total || !Number.isFinite(end) || end < start) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    end = Math.min(end, total - 1);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
      'Content-Type': contentType
    });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Length': total, 'Content-Type': contentType });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).pipe(res);
}

function createServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(localOriginGuard);
  app.use(express.json({ limit: '20mb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // Endpoint kiểm tra sức khỏe tức thì (0ms) cho macOS App / Launcher
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, status: 'ok', health: true, version: APP_VERSION, uptime: process.uptime(), pid: process.pid });
  });

  // Trạng thái thực tế của công cụ & binary (hỗ trợ snapshot tức thì để UI mở ngay, không bị block)
  app.get('/api/status', async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === '1';
      let caps;
      if (forceRefresh) {
        caps = await getSystemCapabilities(true);
      } else {
        caps = getCapabilitiesSnapshot();
      }

      const storage = getStorageOverview();
      res.json({
        ok: true,
        version: APP_VERSION,
        checking: Boolean(caps.checking),
        probeState: caps.probeState || 'ready',
        os: caps.os,
        osName: caps.osName,
        arch: caps.arch,
        downloadDir: storage.rootDir,
        storage,
        engines: {
          customNative: Boolean(caps.tools?.webkitSniffer?.ready),
          ytdlp: Boolean(caps.tools?.ytdlp?.ready),
          ffmpeg: Boolean(caps.tools?.ffmpeg?.ready),
          localAsr: Boolean(caps.tools?.localAsr?.ready),
          localTts: Boolean(caps.tools?.localTts?.ready),
          localNmt: Boolean(caps.tools?.localNmt?.ready),
          systemTts: Boolean(caps.tools?.systemTts?.ready),
          nativeDialog: Boolean(caps.tools?.nativeDialog?.ready)
        },
        tools: caps.tools,
        missingTools: caps.missingTools || [],
        platformMatrix: caps.platformMatrix,
        summary: caps.summary,
        accountScanSupport: ACCOUNT_SCAN_SUPPORT,
        supportedFormats: SUPPORTED_FORMATS,
        platforms: Object.values(PLATFORMS)
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/capabilities', async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === '1';
      let caps;
      if (forceRefresh) {
        caps = await getSystemCapabilities(true);
      } else {
        caps = getCapabilitiesSnapshot();
      }
      res.json({ success: true, ...caps });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // --- CÔNG CỤ CÒN THIẾU & TẢI CÀI ĐẶT ---
  app.get('/api/tools/catalog', (req, res) => {
    try {
      res.json({ success: true, tools: getInstallableToolsCatalog() });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/api/tools/install', (req, res) => {
    try {
      const { toolId, userConfirmed, qwenLocation } = req.body || {};
      const job = startToolInstallJob({ toolId, userConfirmed, qwenLocation });
      res.json({ success: true, job });
    } catch (err) {
      res.status(err.code === 'QWEN_LOCATION_REQUIRED' ? 409 : 400).json({ success: false, error: err.message, code: err.code || null, details: err.details || null });
    }
  });

  // Tinh chỉnh OCR phụ đề: đọc / lưu / đặt lại tham số, xem thử 1 khung hình
  app.get('/api/ocr/settings', (req, res) => {
    const o = require('./ocr_settings');
    res.json({ success: true, settings: o.loadOcrSettings(), defaults: o.OCR_DEFAULTS, limits: o.OCR_LIMITS });
  });
  app.post('/api/ocr/settings', (req, res) => {
    const o = require('./ocr_settings');
    const body = req.body || {};
    const settings = body.reset ? o.resetOcrSettings() : o.saveOcrSettings(body.settings || {});
    res.json({ success: true, settings });
  });
  app.post('/api/ocr/preview', async (req, res) => {
    try {
      const { videoPath, at, settings, subLang } = req.body || {};
      const r = await previewOcrFrame(String(videoPath || ''), Number(at) || 0, settings || null, subLang === 'en' ? 'en' : 'zh');
      res.json({ success: true, preview: r });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // --- SUBTITLE EDITOR + SMART BLUR ---
  app.get('/api/editor/config', (req, res) => {
    const o = require('./ocr_settings');
    const eligibleVideos = getEligibleSubtitleEditorVideos();
    for (const ev of eligibleVideos) {
      allowExternalMediaFile(ev.videoPath);
    }
    res.json({
      success: true,
      fonts: SUPPORTED_SUBTITLE_FONTS,
      defaultStyle: DEFAULT_SUBTITLE_STYLE,
      ocrSettings: o.loadOcrSettings(),
      ocrDefaults: o.OCR_DEFAULTS,
      ocrLimits: o.OCR_LIMITS,
      eligibleVideos,
      jobs: getAllExportVideoJobs()
    });
  });

  app.post('/api/editor/load-context', async (req, res) => {
    try {
      const { videoPath, registerAsUploaded } = req.body || {};
      const ctx = await loadVideoProjectContext({
        videoPath: String(videoPath || ''),
        registerAsUploaded: Boolean(registerAsUploaded)
      });
      if (!ctx.ok) {
        return res.status(400).json(ctx);
      }
      allowExternalMediaFile(ctx.videoPath);
      res.json({
        ...ctx,
        eligibleVideos: getEligibleSubtitleEditorVideos()
      });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/editor/save-context', (req, res) => {
    try {
      const saved = saveVideoProjectContext(req.body || {});
      res.json({ success: Boolean(saved), context: saved });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/editor/register-upload', (req, res) => {
    try {
      const { videoPath } = req.body || {};
      const entry = registerUploadedEditorVideo(String(videoPath || ''));
      if (!entry) {
        return res.status(400).json({ success: false, error: 'Không tìm thấy file video tải lên.' });
      }
      allowExternalMediaFile(entry.videoPath);
      res.json({
        success: true,
        entry,
        eligibleVideos: getEligibleSubtitleEditorVideos()
      });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/editor/probe', async (req, res) => {
    try {
      const { videoPath } = req.body || {};
      const info = await probeVideoDetails(String(videoPath || ''));
      if (!info.ok) {
        return res.status(400).json({ success: false, error: info.error || 'Không đọc được thông tin video.' });
      }
      allowExternalMediaFile(videoPath);
      res.json({ success: true, video: info });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/editor/ocr-detect', async (req, res) => {
    try {
      const { videoPath, subLang, padX, padY, fps, forceRefresh } = req.body || {};
      const out = await detectBlurRegionsWithOcr({
        videoPath: String(videoPath || ''),
        subLang: subLang === 'en' ? 'en' : 'zh',
        padX: padX !== undefined ? Number(padX) : 0.025,
        padY: padY !== undefined ? Number(padY) : 0.014,
        fps: fps ? Number(fps) : null,
        forceRefresh: Boolean(forceRefresh)
      });
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/editor/track-region', async (req, res) => {
    try {
      const { videoPath, region, fps } = req.body || {};
      const out = await trackBlurRegionOpticalFlow({
        videoPath: String(videoPath || ''),
        region: region || {},
        fps: Number(fps) || 8.0
      });
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/editor/preview-clip', async (req, res) => {
    try {
      const { videoPath, atSec, durationSec, blurRegions, segments, subtitleStyle } = req.body || {};
      const out = await renderPreviewClip({
        videoPath: String(videoPath || ''),
        atSec: Number(atSec) || 0,
        durationSec: Number(durationSec) || 3.5,
        blurRegions: Array.isArray(blurRegions) ? blurRegions : [],
        segments: Array.isArray(segments) ? segments : [],
        subtitleStyle: subtitleStyle || {}
      });
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/editor/export-srt', (req, res) => {
    try {
      const out = exportSubtitleFile(req.body || {});
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/editor/export-video', (req, res) => {
    try {
      const job = startExportVideoJob(req.body || {});
      res.json({ success: true, job });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/editor/export-status', (req, res) => {
    const job = getExportVideoJob(String(req.query.jobId || ''));
    if (!job) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tác vụ xuất video.' });
    }
    res.json({ success: true, job });
  });

  app.post('/api/editor/export-cancel', (req, res) => {
    const { jobId } = req.body || {};
    res.json(cancelExportVideoJob(String(jobId || '')));
  });

  // Gỡ cài đặt công cụ / model để giải phóng dung lượng (người dùng xác nhận trong app)
  app.get('/api/tools/uninstall-plan', (req, res) => {
    const plan = getUninstallPlan(String(req.query.toolId || ''));
    if (!plan.ok) return res.status(400).json({ success: false, error: plan.error });
    res.json({ success: true, plan });
  });
  app.post('/api/tools/uninstall', (req, res) => {
    try {
      const { toolId, confirmCritical } = req.body || {};
      const result = uninstallTool(String(toolId || ''), { confirmCritical: confirmCritical === true });
      res.json({ success: true, result });
    } catch (err) {
      res.status(err.code === 'CRITICAL_CONFIRM_REQUIRED' ? 409 : 400).json({ success: false, error: err.message, code: err.code || null });
    }
  });

  app.get('/api/tools/install-status', (req, res) => {
    const jobId = req.query.jobId;
    const job = getToolInstallJob(jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tác vụ cài đặt.' });
    }
    res.json({ success: true, job });
  });

  app.get('/api/storage', (req, res) => {
    res.json({ success: true, storage: getStorageOverview() });
  });

  app.post('/api/storage', (req, res) => {
    try {
      const updated = saveSettings(req.body || {});
      res.json({ success: true, storage: updated });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/pick-folder', async (req, res) => {
    try {
      const { promptText } = req.body || {};
      const chosen = await pickNativeFolderDialog(promptText || 'Chọn thư mục lưu video');
      res.json({ success: true, path: chosen });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/pick-file', async (req, res) => {
    try {
      const { promptText } = req.body || {};
      const chosen = await pickNativeFileDialog(promptText || 'Chọn file video cần xử lý');
      if (chosen) allowExternalMediaFile(chosen);
      res.json({ success: true, path: chosen });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // --- CHUYỂN ĐỔI ĐỊNH DẠNG VIDEO ---
  app.get('/api/conversions', (req, res) => {
    res.json({ success: true, ...getConversionsList() });
  });

  app.post('/api/convert', async (req, res) => {
    try {
      const job = await startConversionJob(req.body || {});
      res.json({ success: true, job });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/convert/cancel', (req, res) => {
    const { jobId } = req.body || {};
    res.json(cancelConversionJob(jobId));
  });

  // --- QUÉT TÀI KHOẢN & TẢI HÀNG LOẠT ---
  app.post('/api/account/preview', async (req, res) => {
    try {
      const out = await previewAccountTarget(req.body || {});
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/account/scan', async (req, res) => {
    try {
      const scan = await startAccountScanJob(req.body || {});
      res.json({ success: true, scan });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/account/scan/status', (req, res) => {
    const scanId = req.query.scanId;
    const scan = getAccountScanStatus(scanId);
    res.json({
      success: true,
      scan,
      batchQueue: getBatchQueueInfo()
    });
  });

  app.post('/api/account/scan/cancel', (req, res) => {
    const { scanId } = req.body || {};
    res.json(cancelAccountScanJob(scanId));
  });

  app.post('/api/account/scan-multi', (req, res) => {
    try {
      res.json({ success: true, batch: startMultiAccountScan(req.body || {}) });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/account/scan-multi/status', (req, res) => {
    const batch = getMultiAccountScanStatus(req.query.batchId);
    if (!batch) return res.status(404).json({ success: false, error: 'Không tìm thấy lượt quét.' });
    res.json({ success: true, batch });
  });

  app.post('/api/account/scan-multi/cancel', (req, res) => {
    res.json(cancelMultiAccountScan((req.body || {}).batchId));
  });

  app.post('/api/account/batch-download', async (req, res) => {
    try {
      const out = enqueueBatchDownloads(req.body || {});
      res.json(out);
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/account/batch-clear', (req, res) => {
    res.json(clearPendingBatchQueue());
  });

  // --- TÍCH HỢP AI (AI PROVIDER MANAGER) ---
  app.get('/api/ai/config', (req, res) => {
    try {
      res.json({ success: true, ...getPublicAiConfig() });
    } catch (err) {
      res.status(500).json({ success: false, error: redactSecrets(err.message) });
    }
  });

  app.post('/api/ai/config', (req, res) => {
    try {
      res.json({ success: true, ...saveAiConfig(req.body || {}) });
    } catch (err) {
      res.status(400).json({ success: false, error: redactSecrets(err.message) });
    }
  });

  app.get('/api/ai/logs', (req, res) => {
    res.json({ success: true, logs: getAiLogs(Math.min(300, Number(req.query.limit) || 80)) });
  });

  app.post('/api/ai/test', async (req, res) => {
    try {
      const { providerId } = req.body || {};
      const out = await testProviderConnection(String(providerId || ''));
      res.json({ success: true, ...out, config: getPublicAiConfig() });
    } catch (err) {
      res.status(400).json({ success: false, error: redactSecrets(err.message) });
    }
  });

  // --- LỒNG TIẾNG VIDEO (DUBBING PIPELINE 5 BƯỚC) ---
  app.get('/api/dubbing/config', (req, res) => {
    try {
      const targetLang = req.query.targetLang || null;
      res.json({
        success: true,
        voices: getSupportedVoices(targetLang),
        localModels: getLocalModelsCatalogStatus(),
        translationProviders: TRANSLATION_PROVIDERS_CATALOG,
        translationStyles: TRANSLATION_STYLES,
        pipelineSteps: DUBBING_PIPELINE_STEPS,
        languages: Object.values(LANGUAGE_INFO),
        jobs: getAllDubbingJobs(),
        activeJob: req.query.jobId ? getDubbingJob(req.query.jobId) : null
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/dubbing/status', (req, res) => {
    const jobId = req.query.jobId;
    const job = getDubbingJob(jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tác vụ lồng tiếng.' });
    }
    res.json({ success: true, job });
  });

  app.post('/api/dubbing/extract-script', async (req, res) => {
    try {
      const { videoPath, targetLang, customSegments, cloudConsent, translationProvider, translationStyle, aiModel, autoDiarize, numSpeakers, inputLang, transcriptSource } =
        req.body || {};
      const out = await extractAndPrepareSegments(videoPath, targetLang || 'vi', customSegments, {
        cloudConsent: Boolean(cloudConsent),
        translationProvider,
        translationStyle,
        aiModel,
        autoDiarize: autoDiarize === true,
        numSpeakers,
        inputLang,
        transcriptSource
      });
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(400).json({ success: false, error: redactSecrets(err.message), code: err.code || null });
    }
  });

  app.post('/api/dubbing/extract-task/start', (req, res) => {
    try {
      res.json({ success: true, task: startExtractTask(req.body || {}) });
    } catch (err) {
      res.status(400).json({ success: false, error: redactSecrets(err.message) });
    }
  });

  app.get('/api/dubbing/extract-task/status', (req, res) => {
    const task = getExtractTask(req.query.taskId);
    if (!task) return res.status(404).json({ success: false, error: 'Không tìm thấy tác vụ phân đoạn.' });
    res.json({ success: true, task });
  });

  app.post('/api/dubbing/extract-task/resume', (req, res) => {
    try {
      const { taskId, ...overrides } = req.body || {};
      res.json({ success: true, task: resumeExtractTask(taskId, overrides) });
    } catch (err) {
      res.status(400).json({ success: false, error: redactSecrets(err.message) });
    }
  });

  app.post('/api/dubbing/extract-task/cancel', (req, res) => {
    res.json(cancelExtractTask((req.body || {}).taskId));
  });

  app.post('/api/dubbing/retranslate', async (req, res) => {
    try {
      const out = await retranslateSegments(req.body || {});
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(400).json({ success: false, error: redactSecrets(err.message), code: err.code || null });
    }
  });

  app.post('/api/dubbing/preview-voice', async (req, res) => {
    try {
      const { voiceId, targetLang, sampleText, text, cloudConsent } = req.body || {};
      const out = await generateVoicePreviewAudio({
        voiceId,
        targetLang: targetLang || 'vi',
        text: sampleText || text,
        cloudConsent: Boolean(cloudConsent)
      });
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get('/api/dubbing/preview-audio', (req, res) => {
    const audioPath = req.query.path;
    if (!audioPath || !fs.existsSync(audioPath) || !isServableMediaPath(audioPath)) {
      return res.status(404).send('Audio preview not found');
    }
    sendMediaFile(req, res, audioPath);
  });

  app.post('/api/dubbing/start', async (req, res) => {
    try {
      const rawJob = startDubbingJob(req.body || {});
      res.json({ success: true, job: getDubbingJob(rawJob.jobId) || rawJob });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/open-external-url', (req, res) => {
    try {
      const rawUrl = String((req.body && req.body.url) || '').trim();
      const parsed = new URL(rawUrl);
      if (!['https:', 'http:'].includes(parsed.protocol)) {
        return res.status(400).json({ success: false, error: 'Chỉ hỗ trợ mở địa chỉ HTTP/HTTPS hợp lệ.' });
      }
      if (process.platform === 'darwin') {
        spawn('open', [parsed.toString()], { detached: true, stdio: 'ignore' }).unref();
      } else if (process.platform === 'win32') {
        spawn('explorer.exe', [parsed.toString()], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('xdg-open', [parsed.toString()], { detached: true, stdio: 'ignore' }).unref();
      }
      res.json({ success: true, opened: true });
    } catch (err) {
      res.status(400).json({ success: false, error: 'Đường dẫn URL không hợp lệ.' });
    }
  });

  app.post('/api/dubbing/resume', (req, res) => {
    try {
      const job = resumeDubbingJob((req.body || {}).jobId);
      res.json({ success: true, job: getDubbingJob(job.jobId) });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/dubbing/cancel', (req, res) => {
    const { jobId } = req.body || {};
    const cancelRes = cancelDubbingJob(jobId);
    res.json({ success: Boolean(cancelRes.success), cancelled: Boolean(cancelRes.cancelled), ...cancelRes });
  });

  // --- TẢI NHIỀU LINK VIDEO RIÊNG LẺ ---
  app.post('/api/link-batch/start', (req, res) => {
    try {
      const { text, links, outputFormat, concurrency, cookie } = req.body || {};
      res.json({ success: true, batch: startLinkBatch({ text, links, outputFormat, concurrency, cookie }) });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  app.get('/api/link-batch/status', (req, res) => {
    const batch = getLinkBatch(req.query.batchId);
    if (!batch) return res.status(404).json({ success: false, error: 'Không tìm thấy lô tải.' });
    res.json({ success: true, batch });
  });
  app.post('/api/link-batch/cancel', (req, res) => {
    res.json(cancelLinkBatch((req.body || {}).batchId));
  });

  // --- PHÂN TÍCH & TẢI VIDEO ĐƠN ---
  app.post('/api/bilibili/verify-cookie', async (req, res) => {
    try {
      const { cookie = '' } = req.body || {};
      clearBilibiliWbiCache();
      const result = await verifyBilibiliCookieSession(String(cookie || ''));
      // Tuyệt đối không trả lại chuỗi header/pairs cookie thô ra API
      const { headerString: _h, pairs: _p, ...safeResult } = result;
      res.json({ success: true, ...safeResult });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/analyze', async (req, res) => {
    try {
      const data = await analyzeVideo(req.body || {});
      res.json(data);
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/download', async (req, res) => {
    try {
      const out = await startRealDownload(req.body || {});
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.post('/api/download/cancel', (req, res) => {
    const { jobId } = req.body || {};
    const out = cancelDownloadJob(jobId);
    res.json(out);
  });

  app.post('/api/download/remove', (req, res) => {
    const out = removeDownloadItem(req.body || {});
    res.json(out);
  });

  app.get('/api/downloads', (req, res) => {
    res.json({
      success: true,
      ...getDownloadsList(),
      batchQueue: getBatchQueueInfo()
    });
  });

  app.get('/api/play-local', (req, res) => {
    const filePath = req.query.path;
    if (!filePath || !fs.existsSync(filePath) || !isServableMediaPath(filePath)) {
      return res.status(404).send('File not found');
    }
    sendMediaFile(req, res, filePath);
  });

  // Ảnh thu nhỏ của video đã tải (cắt 1 khung hình bằng FFmpeg, lưu đệm ở config/thumbs, tối đa 2 lệnh cắt cùng lúc)
  app.get('/api/thumb', async (req, res) => {
    // Lỗi trả kèm lý do (JSON) để chẩn đoán; thẻ <img> vẫn tự đổi sang biểu tượng 🎞️
    const filePath = req.query.path;
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).json({ reason: 'không thấy file' });
    if (!isServableMediaPath(filePath)) return res.status(404).json({ reason: 'file nằm ngoài thư mục lưu' });
    if (!/\.(mp4|mov|mkv|webm|avi|flv|m4v|ts)$/i.test(filePath)) return res.status(404).json({ reason: 'không phải video' });
    try {
      const out = await getVideoThumbnail(filePath);
      if (!out) return res.status(404).json({ reason: lastThumbError || 'không tạo được ảnh' });
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.type('jpg');
      fs.createReadStream(out).pipe(res);
    } catch (e) {
      res.status(404).json({ reason: e.message });
    }
  });

  app.get('/api/proxy-media', async (req, res) => {
    const mediaUrl = req.query.url;
    const referer = req.query.referer || 'https://www.bilibili.com/';
    if (!mediaUrl || !mediaUrl.startsWith('http')) {
      return res.status(400).send('Invalid media URL');
    }
    try {
      const reqHeaders = { 'User-Agent': DESKTOP_UA, Referer: referer };
      if (/bilivideo\.(com|cn)|hdslb\.com/i.test(mediaUrl)) {
        reqHeaders.Origin = /bilibili\.tv/i.test(referer) ? 'https://www.bilibili.tv' : 'https://www.bilibili.com';
      }
      if (req.headers.range) reqHeaders.Range = req.headers.range;

      const upstream = await fetch(mediaUrl, {
        headers: reqHeaders,
        redirect: 'follow',
        signal: AbortSignal.timeout(30000)
      });
      if (!upstream.ok && upstream.status !== 206) {
        return res.status(upstream.status).send('Upstream error');
      }
      res.status(upstream.status);
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      Readable.fromWeb(upstream.body).pipe(res);
    } catch (err) {
      if (!res.headersSent) res.status(502).send(err.message);
    }
  });

  app.post('/api/open-folder', (req, res) => {
    const { filePath, platformId } = req.body || {};
    let target = filePath;
    if (!target || !fs.existsSync(target)) {
      target = platformId ? getPlatformDownloadDir(platformId) : getStorageOverview().rootDir;
    }
    openInSystemExplorer(target);
    res.json({ success: true, opened: target });
  });

  app.post('/api/shutdown', (req, res) => {
    res.json({ ok: true });
    setTimeout(() => process.exit(0), 100);
  });

  return app;
}

if (require.main === module) {
  const PORT = process.env.PORT || 3889;
  const app = createServer();
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`[CN Video Downloader] Server running at http://127.0.0.1:${PORT}`);
  });
}

module.exports = { createServer, DEFAULT_ROOT_DIR };
