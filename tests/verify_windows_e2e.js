/**
 * Kiểm thử End-to-End (E2E) các tác vụ người dùng thật qua HTTP API của server:
 *   1. Tải video thật (Bilibili v1.3 DASH/WBI + kiểm tra phân tích MangoTV & CapCut)
 *   2. Chọn video nguồn khác (ngoài downloads/, đường dẫn tiếng Việt Unicode + PowerShell UTF-8 trên Windows)
 *   3. OCR phụ đề in sẵn trong video (PP-OCRv4 qua /api/ocr/preview & /api/editor/ocr-detect + cache)
 *   4. Dịch phụ đề thật qua /api/dubbing/retranslate (Qwen Local trên Windows) & kiểm tra mặc định dịch đám mây BẬT
 *   5. Lồng tiếng trọn gói từ video nguồn ngoài qua /api/dubbing/start (VieNeu-TTS / Piper + FFmpeg volumedetect)
 *   6. Biên tập phụ đề + Smart Blur + xem thử + xuất SRT & MP4 qua /api/editor/*
 *   7. Chuyển đổi định dạng video nguồn ngoài qua /api/convert
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn_e2e_tasks_'));
process.env.CN_STORAGE_CONFIG_FILE = path.join(tmpDir, 'storage_settings.json');
process.env.CN_DEFAULT_DOWNLOAD_DIR = path.join(tmpDir, 'downloads');
process.env.CN_AI_CONFIG_DIR = path.join(tmpDir, 'config');
process.env.CN_SKIP_QWEN_HOME = '1';

const { createServer } = require('../src/server');
const { getFfmpegPath } = require('../src/extractors');
const { encodePowerShellScript } = require('../src/storage_config');
const { getStatus: getLocalLlmStatus, stop: stopLocalLlm } = require('../src/local_llm_service');

const IS_WIN = process.platform === 'win32';
const IS_CI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true';

let passed = 0;
let failed = 0;
let skipped = 0;

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`  ✅ PASS [${sec}s]: ${name}${info ? ` — ${info}` : ''}`);
    passed++;
  } catch (err) {
    if (err && err.isSkip) {
      console.log(`  ⏭️ SKIP: ${name} — ${err.message}`);
      skipped++;
      return;
    }
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    console.error(`  ❌ FAIL [${sec}s]: ${name} — ${err.message}`);
    failed++;
  }
}

function findCjkFont() {
  const candidates = IS_WIN
    ? [
        'C:\\Windows\\Fonts\\msyh.ttc',
        'C:\\Windows\\Fonts\\simhei.ttf',
        'C:\\Windows\\Fonts\\simsun.ttc',
        'C:\\Windows\\Fonts\\arial.ttf'
      ]
    : [
        '/System/Library/Fonts/PingFang.ttc',
        '/System/Library/Fonts/STHeiti Medium.ttc',
        '/System/Library/Fonts/Hiragino Sans GB.ttc',
        '/Library/Fonts/Arial Unicode.ttf',
        '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
      ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function probeMedia(filePath) {
  const ff = getFfmpegPath();
  const r = spawnSync(ff, ['-hide_banner', '-i', filePath], { encoding: 'utf8', windowsHide: true });
  const stderr = r.stderr || '';
  const dm = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 0;
  const vm = stderr.match(/Stream #[^\n]*Video:\s*([a-zA-Z0-9_]+)/);
  const am = stderr.match(/Stream #[^\n]*Audio:\s*([a-zA-Z0-9_]+)/);
  return {
    exists: fs.existsSync(filePath),
    sizeBytes: fs.existsSync(filePath) ? fs.statSync(filePath).size : 0,
    duration,
    vcodec: vm ? vm[1] : null,
    acodec: am ? am[1] : null
  };
}

function measureMeanVolumeDb(filePath) {
  const ff = getFfmpegPath();
  const r = spawnSync(ff, ['-hide_banner', '-i', filePath, '-af', 'volumedetect', '-f', 'null', '-'], {
    encoding: 'utf8',
    windowsHide: true
  });
  const m = (r.stderr || '').match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
  return m ? Number(m[1]) : -91;
}

function createExternalChineseSubVideo(outPath) {
  const ff = getFfmpegPath();
  const font = findCjkFont();
  assert(font, 'Không tìm thấy font chữ Trung/Unicode trên hệ điều hành để dựng video thử OCR');

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const workDir = fs.mkdtempSync(path.join(tmpDir, 'fixture_'));
  const fontLocal = `font${path.extname(font) || '.ttf'}`;
  fs.copyFileSync(font, path.join(workDir, fontLocal));

  // Tạo phụ đề chữ Trung rõ nét ở đáy khung hình (giống video thực tế để PaddleOCR nhận diện chuẩn)
  const txt1 = 't1.txt';
  const txt2 = 't2.txt';
  fs.writeFileSync(path.join(workDir, txt1), '你好欢迎来到我的频道', 'utf8');
  fs.writeFileSync(path.join(workDir, txt2), '今天我们来测试字幕识别', 'utf8');

  const vf = [
    `drawtext=fontfile=${fontLocal}:textfile=${txt1}:fontsize=34:fontcolor=white:box=1:boxcolor=black@0.85:boxborderw=10:x=(w-text_w)/2:y=h-76:enable='between(t,0.5,3.8)'`,
    `drawtext=fontfile=${fontLocal}:textfile=${txt2}:fontsize=34:fontcolor=white:box=1:boxcolor=black@0.85:boxborderw=10:x=(w-text_w)/2:y=h-76:enable='between(t,4.5,8.2)'`
  ].join(',');

  const r = spawnSync(
    ff,
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=#243447:s=640x360:d=9:r=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330:duration=9',
      '-vf',
      vf,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-shortest',
      outPath
    ],
    { cwd: workDir, encoding: 'utf8', windowsHide: true }
  );
  if (r.status !== 0) {
    throw new Error(`Không dựng được video thử OCR: ${r.stderr}`);
  }
}

async function api(baseUrl, urlPath, options = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { status: res.status, headers: res.headers, text, json };
}

async function pollUntil(fn, { timeoutMs = 180000, intervalMs = 1500, label = 'tác vụ' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last && last.done) return last.value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Hết thời gian chờ ${label} (${Math.round(timeoutMs / 1000)}s). Trạng thái cuối: ${JSON.stringify(last)}`);
}

(async () => {
  console.log('========================================================================');
  console.log(`🧪 KIỂM THỬ NGHIỆP VỤ THỰC TẾ E2E TRÊN ${process.platform.toUpperCase()} (QUA HTTP SERVER THẬT)`);
  console.log(`📂 Thư mục cô lập: ${tmpDir}`);
  console.log('========================================================================\n');

  const app = createServer();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Chuẩn bị video nguồn ngoài (tên thư mục & tệp tiếng Việt có dấu, nằm hoàn toàn ngoài downloads/)
  const externalSourceDir = path.join(tmpDir, 'Thư mục nguồn ngoài');
  const externalVideoPath = path.join(externalSourceDir, 'Video thử tiếng Việt.mp4');
  createExternalChineseSubVideo(externalVideoPath);

  let ocrDetectedRegions = [];
  let ocrDetectedSegments = [];
  let translatedSegments = [];

  try {
    // -------------------------------------------------------------------------
    // 1. TẢI VIDEO THẬT QUA HTTP API (/api/analyze → /api/download → /api/play-local + /api/thumb)
    // -------------------------------------------------------------------------
    await step('Tải video Bilibili thật (v1.3 WBI + DASH/FFmpeg) qua API, phát Range 206 & tạo thumbnail', async () => {
      const targetUrl = 'https://www.bilibili.com/video/BV17x411w7KC?p=1';
      const an = await api(baseUrl, '/api/analyze', {
        method: 'POST',
        body: JSON.stringify({ rawInput: targetUrl, method: 'auto' })
      });
      assert.strictEqual(an.status, 200, `analyze status=${an.status} body=${an.text.slice(0, 300)}`);
      assert(an.json && an.json.success && an.json.data, `analyze thất bại: ${an.json && an.json.error}`);
      const d = an.json.data;
      assert(Array.isArray(d.formats) && d.formats.length > 0, 'Không tìm thấy định dạng Bilibili nào');

      // Chọn bản nhẹ nhất (480P hoặc 360P DASH/MP4) để tải nhanh và ổn định trên CI
      const formats = d.formats;
      const chosen =
        formats.find((f) => /480P/i.test(f.label || '') && f.biliStream) ||
        formats.find((f) => /360P/i.test(f.label || '') && f.biliStream) ||
        formats[formats.length - 1];

      const dl = await api(baseUrl, '/api/download', {
        method: 'POST',
        body: JSON.stringify({
          platform: an.json.platform,
          title: d.title,
          videoId: d.videoId,
          directVideoUrl: chosen.url || '',
          targetUrl: (an.json.synthesizedLinks && an.json.synthesizedLinks.cleanUrl) || targetUrl,
          formatId: chosen.formatId,
          hasAudio: chosen.hasAudio !== false,
          requiresYtDlpMerge: Boolean(chosen.requiresYtDlpMerge),
          outputFormat: 'mp4',
          headers: d.headers || {},
          biliStream: chosen.biliStream || null,
          biliAudioStream: d.biliAudioStream || null,
          biliAccessInfo: d.accessInfo || null,
          duration: d.duration || 0
        })
      });
      assert.strictEqual(dl.status, 200, `download status=${dl.status} body=${dl.text.slice(0, 300)}`);
      const jobId = dl.json.jobId || (dl.json.job && dl.json.job.jobId);
      assert(jobId, `Không nhận được jobId từ /api/download: ${dl.text.slice(0, 200)}`);

      const completed = await pollUntil(
        async () => {
          const list = await api(baseUrl, '/api/downloads');
          const jobs = (list.json && list.json.activeJobs) || [];
          const job = jobs.find((j) => j.jobId === jobId);
          if (!job) return { done: false, state: 'missing' };
          if (job.status === 'failed' || job.status === 'cancelled') {
            throw new Error(`Tải Bilibili thất bại (${job.status}): ${job.error || 'không rõ'}`);
          }
          if (job.status === 'completed') return { done: true, value: job };
          return { done: false, state: `${job.status} ${job.progress || 0}%` };
        },
        { timeoutMs: 180000, intervalMs: 1500, label: 'tải Bilibili thật' }
      );

      const outFile = completed.outputPath || completed.filePath;
      assert(outFile && fs.existsSync(outFile), `File tải về không tồn tại trên ổ đĩa: ${outFile}`);
      const media = probeMedia(outFile);
      assert(media.vcodec, 'File tải về thiếu track video');
      assert(media.acodec, 'File tải về thiếu track âm thanh');
      assert(media.duration > 30, `Thời lượng video quá ngắn: ${media.duration}s`);

      const playRes = await fetch(`${baseUrl}/api/play-local?path=${encodeURIComponent(outFile)}`, {
        headers: { Range: 'bytes=0-1023' }
      });
      assert.strictEqual(playRes.status, 206, `play-local không trả HTTP 206: ${playRes.status}`);

      const thumbRes = await fetch(`${baseUrl}/api/thumb?path=${encodeURIComponent(outFile)}`);
      assert.strictEqual(thumbRes.status, 200, `thumb status=${thumbRes.status}`);
      const thumbBuf = Buffer.from(await thumbRes.arrayBuffer());
      assert(thumbBuf.length > 500 && thumbBuf[0] === 0xff && thumbBuf[1] === 0xd8, 'Thumbnail không phải ảnh JPEG hợp lệ');

      return `${chosen.quality || chosen.formatId || 'MP4'} • ${(media.sizeBytes / 1024 / 1024).toFixed(2)} MB • ${Math.round(media.duration)}s • ${media.vcodec}+${media.acodec} • HTTP 206 + JPEG ${thumbBuf.length}B`;
    });

    await step('Phân tích link thật MangoTV (HLS) & CapCut (SSR) qua /api/analyze', async () => {
      const mg = await api(baseUrl, '/api/analyze', {
        method: 'POST',
        body: JSON.stringify({ rawInput: 'https://www.mgtv.com/b/919355/24753501.html', method: 'auto' })
      });
      assert.strictEqual(mg.status, 200, `MangoTV HTTP ${mg.status}`);
      const mgFormats = (mg.json && mg.json.data && mg.json.data.formats) || [];
      assert(mg.json && mg.json.success && mgFormats.length > 0, `MangoTV không lấy được luồng: ${mg.text.slice(0, 200)}`);
      assert(mgFormats.some((f) => String(f.url || '').includes('.m3u8')), 'MangoTV thiếu luồng HLS .m3u8');

      const cc = await api(baseUrl, '/api/analyze', {
        method: 'POST',
        body: JSON.stringify({ rawInput: 'https://www.capcut.com/template-detail/7702251086861667604', method: 'auto' })
      });
      assert.strictEqual(cc.status, 200, `CapCut HTTP ${cc.status}`);
      const ccFormats = (cc.json && cc.json.data && cc.json.data.formats) || [];
      assert(cc.json && cc.json.success && ccFormats.length > 0, `CapCut không lấy được luồng: ${cc.text.slice(0, 200)}`);

      return `MangoTV=${mgFormats.length} luồng HLS • CapCut=${ccFormats.length} luồng`;
    });

    // -------------------------------------------------------------------------
    // 2. CHỌN VIDEO NGUỒN KHÁC (NGOÀI downloads/, TÊN TIẾNG VIỆT UNICODE)
    // -------------------------------------------------------------------------
    await step('Chọn video nguồn ngoài (đường dẫn tiếng Việt có dấu) + kiểm tra PowerShell UTF-8 trên Windows', async () => {
      if (IS_WIN) {
        const ps = `[Console]::Out.Write('${externalVideoPath.replace(/'/g, "''")}')`;
        const r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encodePowerShellScript(ps)], {
          encoding: 'utf8',
          windowsHide: true
        });
        assert.strictEqual(r.status, 0, `PowerShell lỗi mã ${r.status}: ${r.stderr}`);
        assert.strictEqual(r.stdout.trim(), externalVideoPath, `PowerShell làm vỡ dấu tiếng Việt: got="${r.stdout.trim()}"`);
      }

      const reg = await api(baseUrl, '/api/editor/register-upload', {
        method: 'POST',
        body: JSON.stringify({ videoPath: externalVideoPath })
      });
      assert.strictEqual(reg.status, 200, `register-upload status=${reg.status} body=${reg.text}`);
      assert(reg.json && reg.json.success, 'register-upload thất bại');

      const ctx = await api(baseUrl, '/api/editor/load-context', {
        method: 'POST',
        body: JSON.stringify({ videoPath: externalVideoPath, registerAsUploaded: true })
      });
      assert.strictEqual(ctx.status, 200, `load-context status=${ctx.status} body=${ctx.text}`);
      assert(ctx.json && ctx.json.ok, 'load-context không trả ok=true');

      const pr = await api(baseUrl, '/api/editor/probe', {
        method: 'POST',
        body: JSON.stringify({ videoPath: externalVideoPath })
      });
      assert.strictEqual(pr.status, 200, `probe status=${pr.status}`);
      assert(pr.json.video.width === 640 && pr.json.video.height === 360, `Sai độ phân giải: ${JSON.stringify(pr.json.video)}`);

      const playExt = await fetch(`${baseUrl}/api/play-local?path=${encodeURIComponent(externalVideoPath)}`, {
        headers: { Range: 'bytes=0-511' }
      });
      assert.strictEqual(playExt.status, 206, `Video nguồn ngoài không phát được qua /api/play-local: ${playExt.status}`);

      const thumbExt = await fetch(`${baseUrl}/api/thumb?path=${encodeURIComponent(externalVideoPath)}`);
      assert.strictEqual(thumbExt.status, 200, `Video nguồn ngoài không tạo được thumbnail: ${thumbExt.status}`);

      return `${path.basename(externalSourceDir)}/${path.basename(externalVideoPath)} (${pr.json.video.width}x${pr.json.video.height}) • phát HTTP 206 & thumb OK${IS_WIN ? ' • PowerShell UTF-8 khớp 100%' : ''}`;
    });

    // -------------------------------------------------------------------------
    // 3. OCR PHỤ ĐỀ IN SẴN QUA HTTP API (/api/ocr/preview & /api/editor/ocr-detect)
    // -------------------------------------------------------------------------
    await step('OCR phụ đề chữ Trung thật qua /api/ocr/preview & /api/editor/ocr-detect (có cache)', async () => {
      const prev = await api(baseUrl, '/api/ocr/preview', {
        method: 'POST',
        body: JSON.stringify({ videoPath: externalVideoPath, at: 2.0, subLang: 'zh' })
      });
      assert.strictEqual(prev.status, 200, `ocr/preview status=${prev.status} body=${prev.text.slice(0, 300)}`);
      const allLines = (prev.json && prev.json.preview && prev.json.preview.lines) || [];
      const keptLines = allLines.filter((x) => x && x.keep);
      const previewJoined = keptLines.map((x) => x.text || '').join(' ');
      assert(keptLines.length >= 1, `ocr/preview không nhận được dòng phụ đề nào: ${prev.text.slice(0, 300)}`);
      assert(/[你好欢迎来到我的频道]/.test(previewJoined), `ocr/preview đọc sai chữ Trung: "${previewJoined}"`);

      const det = await api(baseUrl, '/api/editor/ocr-detect', {
        method: 'POST',
        body: JSON.stringify({ videoPath: externalVideoPath, subLang: 'zh', forceRefresh: true })
      });
      assert.strictEqual(det.status, 200, `editor/ocr-detect status=${det.status} body=${det.text.slice(0, 300)}`);
      assert(Array.isArray(det.json.regions) && det.json.regions.length >= 1, 'Không phát hiện được vùng Smart Blur từ OCR');
      assert(Array.isArray(det.json.segments) && det.json.segments.length >= 2, `OCR chỉ nhận được ${(det.json.segments || []).length} câu (cần >= 2)`);

      ocrDetectedRegions = det.json.regions;
      ocrDetectedSegments = det.json.segments;

      // Gọi lại không forceRefresh → phải lấy từ cache tức thì
      const detCached = await api(baseUrl, '/api/editor/ocr-detect', {
        method: 'POST',
        body: JSON.stringify({ videoPath: externalVideoPath, subLang: 'zh', forceRefresh: false })
      });
      assert.strictEqual(detCached.status, 200);
      assert.strictEqual(detCached.json.fromCache, true, 'Lần gọi thứ 2 không dùng lại cache OCR');

      return `preview="${previewJoined.trim()}" • detect=${ocrDetectedSegments.length} câu, ${ocrDetectedRegions.length} vùng blur • cache HIT`;
    });

    // -------------------------------------------------------------------------
    // 4. DỊCH PHỤ ĐỀ THẬT QUA HTTP API (/api/dubbing/retranslate) & MẶC ĐỊNH CLOUD ON
    // -------------------------------------------------------------------------
    await step('Dịch phụ đề thật qua /api/dubbing/retranslate & kiểm tra nút dịch đám mây mặc định BẬT', async () => {
      const ui = await api(baseUrl, '/');
      assert.strictEqual(ui.status, 200);
      assert(/id="dubCloudConsentCheck"\s+checked\b/.test(ui.text), 'Nút dịch đám mây phải mặc định checked trên giao diện');

      // Kiểm tra chốt chặn bảo mật Cloud khi cloudConsent=false
      const blockedCloud = await api(baseUrl, '/api/dubbing/retranslate', {
        method: 'POST',
        body: JSON.stringify({
          segments: ocrDetectedSegments,
          sourceLang: 'zh',
          targetLang: 'vi',
          cloudConsent: false,
          translationProvider: 'cloud_gemini'
        })
      });
      assert.strictEqual(blockedCloud.status, 400, 'Phải chặn Cloud khi cloudConsent=false');

      const llmSt = getLocalLlmStatus();
      const llmReady = Boolean(llmSt && llmSt.runtimeInstalled && Array.isArray(llmSt.models) && llmSt.models.some((m) => m.installed));
      if (!llmReady) {
        if (IS_WIN && IS_CI) {
          throw new Error(`Qwen Local phải đã được cài trên Windows CI nhưng status=${JSON.stringify(llmSt)}`);
        }
        translatedSegments = ocrDetectedSegments.map((s, idx) => ({
          ...s,
          id: idx + 1,
          translatedText:
            idx === 0
              ? 'Xin chào, chào mừng đến với kênh của tôi'
              : 'Hôm nay chúng ta sẽ kiểm tra nhận diện phụ đề'
        }));
        const skipErr = new Error('Máy cục bộ chưa cài Qwen Local (trên Windows CI đã cài và chạy thật)');
        skipErr.isSkip = true;
        throw skipErr;
      }

      const tr = await api(baseUrl, '/api/dubbing/retranslate', {
        method: 'POST',
        body: JSON.stringify({
          segments: ocrDetectedSegments,
          sourceLang: 'zh',
          targetLang: 'vi',
          cloudConsent: false,
          translationProvider: 'local',
          translationStyle: 'natural'
        })
      });
      assert.strictEqual(tr.status, 200, `retranslate status=${tr.status} body=${tr.text.slice(0, 400)}`);
      const segs = tr.json && tr.json.segments;
      assert(Array.isArray(segs) && segs.length === ocrDetectedSegments.length, 'Số lượng câu dịch không khớp');
      for (const s of segs) {
        const text = String(s.translatedText || '').trim();
        assert(text.length >= 4, `Câu dịch trống hoặc quá ngắn: ${JSON.stringify(s)}`);
        assert(!/[\u4e00-\u9fff]/.test(text), `Bản dịch còn sót chữ Hán: "${text}"`);
      }
      translatedSegments = segs;
      return `${segs.length} câu (Qwen Local) → "${segs[0].translatedText}" | "${segs[1].translatedText}"`;
    });

    // -------------------------------------------------------------------------
    // 5. LỒNG TIẾNG TRỌN GÓI TỪ VIDEO NGUỒN NGOÀI QUA HTTP API (/api/dubbing/start)
    // -------------------------------------------------------------------------
    await step('Lồng tiếng trọn gói video nguồn ngoài qua /api/dubbing/start (TTS + ghép tiếng + xuất MP4)', async () => {
      const cfg = await api(baseUrl, '/api/dubbing/config?targetLang=vi');
      assert.strictEqual(cfg.status, 200);
      const voices = (cfg.json && cfg.json.voices) || [];
      const defaultVoice = voices.find((v) => v.isDefault || v.recommended) || voices[0];
      assert(defaultVoice && defaultVoice.id, 'Không có giọng lồng tiếng tiếng Việt khả dụng');

      const dubOutDir = path.join(tmpDir, 'Thư mục xuất lồng tiếng');
      const start = await api(baseUrl, '/api/dubbing/start', {
        method: 'POST',
        body: JSON.stringify({
          videoPath: externalVideoPath,
          source: 'user',
          outputDir: dubOutDir,
          targetLang: 'vi',
          voiceId: defaultVoice.id,
          originalVolume: 0.2,
          dubVolume: 1.0,
          autoDucking: true,
          customSegments: translatedSegments,
          sourceLang: 'zh',
          exportSrt: true
        })
      });
      assert.strictEqual(start.status, 200, `dubbing/start status=${start.status} body=${start.text.slice(0, 300)}`);
      const jobId = start.json.job && start.json.job.jobId;
      assert(jobId, 'Không nhận được jobId lồng tiếng');

      const doneJob = await pollUntil(
        async () => {
          const st = await api(baseUrl, `/api/dubbing/status?jobId=${encodeURIComponent(jobId)}`);
          const job = st.json && st.json.job;
          if (!job) return { done: false, state: 'missing' };
          if (job.status === 'failed' || job.status === 'error' || job.status === 'cancelled') {
            throw new Error(`Lồng tiếng thất bại (${job.status}): ${job.error || 'không rõ'}`);
          }
          if (job.status === 'completed') return { done: true, value: job };
          return { done: false, state: `${job.status} ${job.progress || 0}% ${job.currentStep || ''}` };
        },
        { timeoutMs: 240000, intervalMs: 1500, label: 'lồng tiếng video' }
      );

      const outVideo = doneJob.outputPath || doneJob.outputVideoPath;
      assert(outVideo && fs.existsSync(outVideo), `File lồng tiếng không tồn tại: ${outVideo}`);
      assert(path.resolve(outVideo).startsWith(path.resolve(dubOutDir)), 'File không lưu đúng thư mục xuất ngoài');
      const media = probeMedia(outVideo);
      assert(media.vcodec && media.acodec, `File lồng tiếng thiếu stream: ${JSON.stringify(media)}`);
      assert(media.duration >= 8, `Thời lượng file lồng tiếng quá ngắn: ${media.duration}s`);
      const meanDb = measureMeanVolumeDb(outVideo);
      assert(meanDb > -45, `Âm thanh file lồng tiếng quá nhỏ/im lặng: ${meanDb} dB`);

      const playDub = await fetch(`${baseUrl}/api/play-local?path=${encodeURIComponent(outVideo)}`, {
        headers: { Range: 'bytes=0-1023' }
      });
      assert.strictEqual(playDub.status, 206, `Không phát được video lồng tiếng qua /api/play-local: ${playDub.status}`);

      return `giọng="${defaultVoice.name}" • ${(media.sizeBytes / 1024).toFixed(0)} KB • ${media.duration.toFixed(1)}s • âm lượng ${meanDb} dB • HTTP 206`;
    });

    // -------------------------------------------------------------------------
    // 6. BIÊN TẬP PHỤ ĐỀ + SMART BLUR + XEM THỬ + XUẤT SRT & VIDEO MP4 QUA API
    // -------------------------------------------------------------------------
    await step('Biên tập phụ đề + Smart Blur (xem thử, xuất SRT & xuất MP4 đốt phụ đề + làm mờ)', async () => {
      const blurRegions = ocrDetectedRegions.map((r, i) => ({
        ...r,
        id: r.id || `ocr_blur_${i + 1}`,
        enabled: true,
        type: 'gaussian',
        intensity: 65,
        feather: 12
      }));
      const subtitleStyle = {
        fontFamily: 'Arial',
        fontSize: 32,
        textColor: '#FFFFFF',
        outlineColor: '#000000',
        outlineWidth: 2,
        posX: 50,
        posY: 88,
        textMode: 'translated'
      };

      const save = await api(baseUrl, '/api/editor/save-context', {
        method: 'POST',
        body: JSON.stringify({
          videoPath: externalVideoPath,
          blurRegions,
          segments: translatedSegments,
          subtitleStyle
        })
      });
      assert.strictEqual(save.status, 200, `save-context status=${save.status}`);
      assert(save.json && save.json.success, 'save-context thất bại');

      const preview = await api(baseUrl, '/api/editor/preview-clip', {
        method: 'POST',
        body: JSON.stringify({
          videoPath: externalVideoPath,
          atSec: 1.0,
          durationSec: 2.5,
          blurRegions,
          segments: translatedSegments,
          subtitleStyle
        })
      });
      assert.strictEqual(preview.status, 200, `preview-clip status=${preview.status} body=${preview.text.slice(0, 300)}`);
      assert(preview.json && preview.json.previewPath && fs.existsSync(preview.json.previewPath), 'Không tạo được clip xem thử');
      const playPrev = await fetch(`${baseUrl}${preview.json.previewUrl}`, { headers: { Range: 'bytes=0-511' } });
      assert.strictEqual(playPrev.status, 206, `Clip xem thử không phát được: ${playPrev.status}`);

      const srtOutDir = path.join(tmpDir, 'Thư mục xuất phụ đề');
      fs.mkdirSync(srtOutDir, { recursive: true });
      const srtPath = path.join(srtOutDir, 'phu_de_tieng_viet.srt');
      const srt = await api(baseUrl, '/api/editor/export-srt', {
        method: 'POST',
        body: JSON.stringify({
          videoPath: externalVideoPath,
          outputPath: srtPath,
          format: 'srt',
          textMode: 'translated',
          segments: translatedSegments,
          subtitleStyle
        })
      });
      assert.strictEqual(srt.status, 200, `export-srt status=${srt.status} body=${srt.text}`);
      assert(fs.existsSync(srtPath), 'Không tạo được file SRT');
      const srtContent = fs.readFileSync(srtPath, 'utf8');
      assert(srtContent.includes('-->') && srtContent.includes(translatedSegments[0].translatedText.slice(0, 8)), 'Nội dung SRT thiếu phụ đề tiếng Việt');

      const exp = await api(baseUrl, '/api/editor/export-video', {
        method: 'POST',
        body: JSON.stringify({
          videoPath: externalVideoPath,
          outputDir: srtOutDir,
          outputFileName: 'Video_SmartBlur_PhuDe_VI.mp4',
          blurRegions,
          segments: translatedSegments,
          subtitleStyle,
          burnSubtitles: true,
          exportSrtSidecar: true,
          forceReExport: true
        })
      });
      assert.strictEqual(exp.status, 200, `export-video status=${exp.status} body=${exp.text.slice(0, 300)}`);
      const jobId = exp.json.job && exp.json.job.jobId;
      assert(jobId, 'Không nhận được jobId xuất video phụ đề');

      const doneExp = await pollUntil(
        async () => {
          const st = await api(baseUrl, `/api/editor/export-status?jobId=${encodeURIComponent(jobId)}`);
          const job = st.json && st.json.job;
          if (!job) return { done: false, state: 'missing' };
          if (job.status === 'failed' || job.status === 'error' || job.status === 'cancelled') {
            throw new Error(`Xuất video phụ đề thất bại: ${job.error || 'không rõ'}`);
          }
          if (job.status === 'completed') return { done: true, value: job };
          return { done: false, state: `${job.status} ${job.progress || 0}%` };
        },
        { timeoutMs: 180000, intervalMs: 1200, label: 'xuất video phụ đề + Smart Blur' }
      );

      assert(doneExp.outputPath && fs.existsSync(doneExp.outputPath), 'Không thấy file MP4 sau khi xuất phụ đề + blur');
      const media = probeMedia(doneExp.outputPath);
      assert(media.vcodec && media.acodec && media.sizeBytes > 20000, `File xuất phụ đề không hợp lệ: ${JSON.stringify(media)}`);
      const playExp = await fetch(`${baseUrl}/api/play-local?path=${encodeURIComponent(doneExp.outputPath)}`, {
        headers: { Range: 'bytes=0-1023' }
      });
      assert.strictEqual(playExp.status, 206, `Không phát được video xuất phụ đề: ${playExp.status}`);

      return `preview OK • SRT=${srtContent.length} chars • MP4 ${(media.sizeBytes / 1024).toFixed(0)} KB (${media.vcodec}+${media.acodec}) • HTTP 206`;
    });

    // -------------------------------------------------------------------------
    // 7. CHUYỂN ĐỔI ĐỊNH DẠNG VIDEO NGUỒN NGOÀI QUA HTTP API (/api/convert)
    // -------------------------------------------------------------------------
    await step('Chuyển đổi định dạng video nguồn ngoài sang .MOV qua /api/convert', async () => {
      const convDir = path.join(tmpDir, 'Thư mục chuyển đổi');
      fs.mkdirSync(convDir, { recursive: true });
      const start = await api(baseUrl, '/api/convert', {
        method: 'POST',
        body: JSON.stringify({
          inputPath: externalVideoPath,
          targetFormat: 'mov',
          quality: 'high',
          outputDir: convDir
        })
      });
      assert.strictEqual(start.status, 200, `convert status=${start.status} body=${start.text}`);
      const jobId = start.json.job && start.json.job.jobId;
      assert(jobId, 'Không nhận được jobId chuyển đổi');

      const doneConv = await pollUntil(
        async () => {
          const list = await api(baseUrl, '/api/conversions');
          const jobs = (list.json && list.json.jobs) || [];
          const job = jobs.find((j) => j.jobId === jobId);
          if (!job) return { done: false, state: 'missing' };
          if (job.status === 'failed' || job.status === 'cancelled') {
            throw new Error(`Chuyển đổi thất bại: ${job.error || 'không rõ'}`);
          }
          if (job.status === 'completed') return { done: true, value: job };
          return { done: false, state: `${job.status} ${job.progress || 0}%` };
        },
        { timeoutMs: 60000, intervalMs: 1000, label: 'chuyển đổi MOV' }
      );

      assert(doneConv.outputPath && fs.existsSync(doneConv.outputPath), 'Không thấy file .mov đầu ra');
      const media = probeMedia(doneConv.outputPath);
      assert(media.vcodec && media.acodec, `File .mov thiếu stream: ${JSON.stringify(media)}`);
      return `${path.basename(doneConv.outputPath)} (${(media.sizeBytes / 1024).toFixed(0)} KB, ${media.vcodec}+${media.acodec})`;
    });
  } finally {
    try { await Promise.resolve(stopLocalLlm()); } catch (_) {}
    server.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  }

  console.log('\n========================================================================');
  console.log(`📊 KẾT QUẢ KIỂM THỬ TÁC VỤ THỰC TẾ E2E: ${passed} PASS / ${failed} FAIL / ${skipped} SKIP`);
  console.log('========================================================================');
  process.exit(failed > 0 ? 1 : 0);
})();
