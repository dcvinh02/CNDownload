/**
 * Module Subtitle Editor + Smart Blur Engine (src/subtitle_blur_engine.js)
 * Tích hợp trực tiếp vào kiến trúc hiện tại của CN Video Scraper Pro:
 * - Tận dụng OCR PP-OCRv4 hiện tại (src/subtitle_ocr.py qua src/local_ai_worker.py) + Cache kết quả OCR/Bounding Box.
 * - Quản lý nhiều vùng Smart Blur độc lập (OCR Auto-Detect, Kéo chuột thủ công, Watermark):
 *   + Hiệu ứng Gaussian Blur & Mosaic Blur (Pixelate).
 *   + Điều chỉnh vị trí (x, y, w, h chuẩn hóa 0..1), cường độ riêng (intensity 1..100), thời gian (startSec, endSec), bật/tắt từng vùng.
 *   + Optical Flow tracking (OpenCV / Lucas-Kanade NumPy) có thể bật/tắt riêng từng vùng và tự động fallback an toàn khi mất tracking.
 * - Thiết kế & tùy chỉnh phụ đề mới (Subtitle Styling B1..B13):
 *   + Giữ nguyên tuyệt đối ID, nội dung và timestamp gốc.
 *   + Hỗ trợ chọn font chữ tiếng Việt đầy đủ dấu, cỡ chữ, màu chữ, viền chữ, shadow, hộp nền (background + độ trong suốt),
 *     vị trí, căn lề (trái/giữa/phải), khoảng cách dòng, giới hạn ký tự mỗi dòng và tự động chia dòng không cắt giữa từ.
 *   + Kết xuất ASS (libass) 2 lớp (Background Box + Outline/Shadow Text) chuẩn xác 100% qua FFmpeg.
 * - Preview & Export:
 *   + Cache preview clip ngắn để phản hồi nhanh mà không render lại toàn bộ video.
 *   + Xuất file SRT / ASS chuẩn UTF-8.
 *   + Xuất video ghép cứng phụ đề (Hardsub) + Smart Blur trong 1 lần encode duy nhất, giữ nguyên âm thanh gốc, độ phân giải, FPS và thời lượng.
 *   + Hỗ trợ hiển thị tiến trình %, hủy render tức thì, dọn sạch file tạm và giải phóng tài nguyên.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { getFfmpegPath } = require('./extractors/ytdlp_engine');
const { getExecutablePath, isFileExecutable } = require('./capabilities');
const { loadOcrSettings } = require('./ocr_settings');
const {
  sanitizeSegments,
  verifyPlayableOutputVideo,
  getAllDubbingJobs,
  getExtractTaskForVideo,
  _internals: dubInternals
} = require('./dubbing_engine');

function formatSrtTimestamp(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

const PROJECT_ROOT = path.resolve(__dirname, '..');
function getConfigDir() {
  return process.env.CN_AI_CONFIG_DIR || path.join(PROJECT_ROOT, 'config');
}
function getOcrBlurCacheDir() {
  return path.join(getConfigDir(), 'ocr_blur_cache');
}
function getProjectContextCacheDir() {
  return path.join(getConfigDir(), 'video_project_cache');
}
function getUploadedEditorVideosFile() {
  return path.join(getConfigDir(), 'subtitle_editor_uploads.json');
}
const PREVIEW_CACHE_DIR = path.join(os.tmpdir(), 'cn_video_scraper_editor_previews');
const OCR_MODELS_DIR = path.join(PROJECT_ROOT, 'bin', 'models', 'ocr');

const SUPPORTED_SUBTITLE_FONTS = [
  { id: 'Arial', family: 'Arial', label: 'Arial (Chuẩn đa nền tảng — Đề xuất)', name: 'Arial (Chuẩn đa nền tảng — Đề xuất)' },
  { id: 'Helvetica Neue', family: 'Helvetica Neue', label: 'Helvetica Neue (Hiện đại, rõ nét)', name: 'Helvetica Neue (Hiện đại, rõ nét)' },
  { id: 'Tahoma', family: 'Tahoma', label: 'Tahoma (Đậm nét, dễ đọc trên điện thoại)', name: 'Tahoma (Đậm nét, dễ đọc trên điện thoại)' },
  { id: 'Segoe UI', family: 'Segoe UI', label: 'Segoe UI (Chuẩn giao diện hiện đại)', name: 'Segoe UI (Chuẩn giao diện hiện đại)' },
  { id: 'Verdana', family: 'Verdana', label: 'Verdana (Chữ rộng, thoáng mắt)', name: 'Verdana (Chữ rộng, thoáng mắt)' },
  { id: 'Trebuchet MS', family: 'Trebuchet MS', label: 'Trebuchet MS (Mềm mại, phụ đề vlog)', name: 'Trebuchet MS (Mềm mại, phụ đề vlog)' },
  { id: 'Times New Roman', family: 'Times New Roman', label: 'Times New Roman (Cổ điển, phim tài liệu)', name: 'Times New Roman (Cổ điển, phim tài liệu)' },
  { id: 'Georgia', family: 'Georgia', label: 'Georgia (Trang trọng, kể chuyện)', name: 'Georgia (Trang trọng, kể chuyện)' },
  { id: 'Impact', family: 'Impact', label: 'Impact (Tiêu đề nổi bật, hài/short)', name: 'Impact (Tiêu đề nổi bật, hài/short)' },
  { id: 'Courier New', family: 'Courier New', label: 'Courier New (Đơn cách / Máy chữ)', name: 'Courier New (Đơn cách / Máy chữ)' }
];

const DEFAULT_SUBTITLE_STYLE = {
  enabled: true,
  textMode: 'translated', // 'translated' | 'source' | 'bilingual'
  fontFamily: 'Arial',
  fontSize: 46, // Chuẩn hóa theo chiều cao PlayResY = 1080
  bold: true,
  italic: false,
  textColor: '#FFFFFF',
  textOpacity: 1.0,
  outlineEnabled: true,
  outlineColor: '#000000',
  outlineWidth: 3.0,
  shadowEnabled: true,
  shadowColor: '#000000',
  shadowOpacity: 0.75,
  shadowDistance: 2.0,
  shadowBlur: 2.0,
  bgEnabled: false,
  bgColor: '#000000',
  bgOpacity: 0.65,
  bgPadding: 10,
  position: 'bottom', // 'bottom' | 'middle' | 'top' | 'custom'
  alignment: 'center', // 'left' | 'center' | 'right'
  marginH: 40, // Lề ngang trên chuẩn 1080p
  posX: 50, // Vị trí trục X (0..100%)
  posY: 88, // Vị trí trục Y (0..100%)
  customX: 0.5, // Tọa độ tâm X (0..1)
  customY: 0.88, // Tọa độ tâm Y (0..1)
  lineSpacing: 6, // Khoảng cách dòng (px trên chuẩn 1080p)
  maxCharsPerLine: 42, // Giới hạn ký tự mỗi dòng
  maxWidthPct: 86, // Giới hạn độ rộng mỗi dòng (% khung hình)
  autoWrap: true // Tự động chia dòng hợp lý không cắt giữa từ
};

function getFfmpegBin() {
  const p = getFfmpegPath();
  if (p && isFileExecutable(p)) return p;
  const localBin = getExecutablePath('ffmpeg');
  if (isFileExecutable(localBin)) return localBin;
  return 'ffmpeg';
}

function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeHexColor(hex, fallback = '#FFFFFF') {
  const s = String(hex || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toUpperCase();
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return (
      '#' +
      s[1] + s[1] +
      s[2] + s[2] +
      s[3] + s[3]
    ).toUpperCase();
  }
  return fallback;
}

/**
 * Chuyển mã màu #RRGGBB và độ mờ (opacity 0..1, 1 = đặc, 0 = trong suốt) sang chuẩn ASS &HAABBGGRR
 * Lưu ý: Trong ASS, AA = 00 là đặc hoàn toàn (opaque), AA = FF là trong suốt hoàn toàn (transparent).
 */
function hexToAssColor(hex, opacity = 1.0) {
  const clean = normalizeHexColor(hex, '#FFFFFF').slice(1);
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  const alpha = Math.round((1 - clamp(opacity, 0, 1, 1)) * 255);
  const aa = alpha.toString(16).toUpperCase().padStart(2, '0');
  return `&H${aa}${b}${g}${r}`;
}

/**
 * Đọc thông tin chi tiết của video (độ phân giải thực tế sau khi xoay, FPS, thời lượng, codec, luồng tiếng).
 */
function probeVideoDetails(videoPath) {
  return new Promise((resolve) => {
    if (!videoPath || !fs.existsSync(videoPath)) {
      return resolve({ ok: false, error: 'Không tìm thấy file video trên ổ đĩa.' });
    }
    const ffmpegBin = getFfmpegBin();
    const proc = spawn(ffmpegBin, ['-hide_banner', '-i', videoPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    proc.on('error', (err) => {
      resolve({ ok: false, error: `Không thể chạy FFmpeg: ${err.message}` });
    });
    proc.on('close', () => {
      let duration = 0;
      const mDur = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}\.\d+)/);
      if (mDur) {
        duration = parseInt(mDur[1], 10) * 3600 + parseInt(mDur[2], 10) * 60 + parseFloat(mDur[3]);
      }
      const vLine = (stderr.match(/Stream\s+#\d+:\d+[^\n]*Video:[^\n]*/i) || [''])[0];
      const aLine = (stderr.match(/Stream\s+#\d+:\d+[^\n]*Audio:[^\n]*/i) || [''])[0];
      const mRes = vLine.match(/,\s*(\d{2,5})x(\d{2,5})/);
      let width = mRes ? parseInt(mRes[1], 10) : 0;
      let height = mRes ? parseInt(mRes[2], 10) : 0;

      const mRot = stderr.match(/rotate\s*:\s*(-?\d+)|displaymatrix:\s*rotation\s+of\s+(-?[\d.]+)/i);
      if (mRot) {
        const ang = Math.abs(Math.round(parseFloat(mRot[1] || mRot[2] || '0'))) % 180;
        if (ang === 90) {
          const tmp = width;
          width = height;
          height = tmp;
        }
      }

      let fps = 25;
      const mFps = vLine.match(/(\d+(?:\.\d+)?)\s*fps/i) || vLine.match(/(\d+(?:\.\d+)?)\s*tbr/i);
      if (mFps) {
        const parsedFps = parseFloat(mFps[1]);
        if (parsedFps >= 1 && parsedFps <= 240) fps = Number(parsedFps.toFixed(3));
      }

      const mVcodec = vLine.match(/Video:\s*([a-zA-Z0-9_]+)/i);
      const mAcodec = aLine.match(/Audio:\s*([a-zA-Z0-9_]+)/i);

      resolve({
        ok: Boolean(vLine) && width > 0 && height > 0 && duration > 0,
        videoPath,
        duration: Number(duration.toFixed(3)),
        width,
        height,
        fps,
        hasVideo: Boolean(vLine),
        hasAudio: Boolean(aLine),
        vcodec: mVcodec ? mVcodec[1].toLowerCase() : '',
        acodec: mAcodec ? mAcodec[1].toLowerCase() : ''
      });
    });
  });
}

/**
 * Chuẩn hóa danh sách vùng Smart Blur (A2..A8, A10).
 * Tọa độ (x, y, w, h) luôn lưu ở dạng tỉ lệ chuẩn hóa 0..1 theo khung hình video gốc để đồng nhất giữa Preview và Export.
 */
function sanitizeBlurRegions(regions, totalDuration = 0) {
  const maxDur = totalDuration > 0 ? totalDuration : 36000;
  return (Array.isArray(regions) ? regions : []).map((r, idx) => {
    const x = clamp(r?.x, 0, 0.98, 0.1);
    const y = clamp(r?.y, 0, 0.98, 0.78);
    const w = clamp(r?.w, 0.02, 1 - x, Math.min(0.8, 1 - x));
    const h = clamp(r?.h, 0.02, 1 - y, Math.min(0.12, 1 - y));
    const startSec = clamp(r?.startSec, 0, Math.max(0, maxDur - 0.05), 0);
    const rawEnd = r?.endSec !== undefined && r?.endSec !== null && r?.endSec !== '' ? Number(r.endSec) : (totalDuration > 0 ? totalDuration : startSec + 5);
    const endSec = clamp(rawEnd, startSec + 0.05, maxDur, Math.max(startSec + 0.5, totalDuration || 10));
    const keyframes = Array.isArray(r?.keyframes)
      ? r.keyframes
          .map((kf) => ({
            t: Number(clamp(kf?.t, 0, maxDur, startSec).toFixed(3)),
            x: Number(clamp(kf?.x, 0, 1 - w, x).toFixed(4)),
            y: Number(clamp(kf?.y, 0, 1 - h, y).toFixed(4)),
            w: Number(clamp(kf?.w, 0.02, 1, w).toFixed(4)),
            h: Number(clamp(kf?.h, 0.02, 1, h).toFixed(4)),
            conf: Number(clamp(kf?.conf, 0, 1, 1).toFixed(2)),
            tracked: kf?.tracked !== false
          }))
          .sort((a, b) => a.t - b.t)
      : [];

    const labelStr = String(r?.label || r?.name || `Vùng làm mờ #${idx + 1}`).trim().slice(0, 80);
    const strengthVal = Math.round(clamp(r?.strength ?? r?.intensity, 1, 100, 60));
    const featherVal = Math.round(clamp(r?.feather, 0, 50, 12));
    const cat = r?.category || (r?.type === 'watermark' ? 'static_watermark' : r?.type === 'ocr' ? 'subtitle' : 'manual');
    const typ = r?.type || (cat === 'static_watermark' ? 'watermark' : cat === 'subtitle' ? 'ocr' : 'manual');

    return {
      id: String(r?.id || `blur_${idx + 1}`).trim() || `blur_${idx + 1}`,
      name: labelStr,
      label: labelStr,
      type: ['ocr', 'manual', 'watermark'].includes(typ) ? typ : 'manual',
      category: cat,
      source: r?.source || (typ === 'ocr' ? 'ocr' : 'manual'),
      enabled: r?.enabled !== false,
      effect: r?.effect === 'mosaic' ? 'mosaic' : 'gaussian',
      intensity: strengthVal,
      strength: strengthVal,
      feather: featherVal,
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      w: Number(w.toFixed(4)),
      h: Number(h.toFixed(4)),
      startSec: Number(startSec.toFixed(2)),
      endSec: Number(endSec.toFixed(2)),
      trackMoving: Boolean(r?.trackMoving),
      keyframes
    };
  });
}

/**
 * Chuẩn hóa cấu hình Subtitle Style (B1..B13).
 */
function sanitizeSubtitleStyle(input = {}) {
  const s = { ...DEFAULT_SUBTITLE_STYLE, ...(input || {}) };
  const fontAllowed = SUPPORTED_SUBTITLE_FONTS.some((f) => f.id === s.fontFamily || f.family === s.fontFamily);
  let resolvedTextMode = s.textMode;
  if (s.textField === 'sourceText') resolvedTextMode = 'source';
  else if (s.textField === 'bilingual') resolvedTextMode = 'bilingual';
  else if (s.textField === 'translatedText') resolvedTextMode = 'translated';
  const textMode = ['translated', 'source', 'bilingual'].includes(resolvedTextMode) ? resolvedTextMode : 'translated';
  const textField = textMode === 'source' ? 'sourceText' : textMode === 'bilingual' ? 'bilingual' : 'translatedText';

  const hasExplicitPosX = input?.posX !== undefined && (input?.customX === undefined || Number(input.posX) !== Number(DEFAULT_SUBTITLE_STYLE.posX));
  const hasExplicitPosY = input?.posY !== undefined && (input?.customY === undefined || Number(input.posY) !== Number(DEFAULT_SUBTITLE_STYLE.posY));

  const resolvedPosX = Number(
    clamp(
      hasExplicitPosX
        ? input.posX
        : input?.customX !== undefined
        ? Number(input.customX) * 100
        : input?.posX !== undefined
        ? input.posX
        : DEFAULT_SUBTITLE_STYLE.posX,
      2,
      98,
      50
    ).toFixed(1)
  );
  const resolvedPosY = Number(
    clamp(
      hasExplicitPosY
        ? input.posY
        : input?.customY !== undefined
        ? Number(input.customY) * 100
        : input?.posY !== undefined
        ? input.posY
        : s.position === 'top'
        ? 12
        : s.position === 'middle'
        ? 50
        : 88,
      2,
      98,
      88
    ).toFixed(1)
  );

  return {
    enabled: s.enabled !== false,
    textMode,
    textField,
    fontFamily: fontAllowed ? s.fontFamily : DEFAULT_SUBTITLE_STYLE.fontFamily,
    fontSize: Math.round(clamp(s.fontSize, 16, 110, DEFAULT_SUBTITLE_STYLE.fontSize)),
    bold: Boolean(s.bold),
    italic: Boolean(s.italic),
    textColor: normalizeHexColor(s.textColor, DEFAULT_SUBTITLE_STYLE.textColor),
    textOpacity: Number(clamp(s.textOpacity, 0.1, 1.0, 1.0).toFixed(2)),
    outlineEnabled: Boolean(s.outlineEnabled),
    outlineColor: normalizeHexColor(s.outlineColor, DEFAULT_SUBTITLE_STYLE.outlineColor),
    outlineWidth: Number(clamp(s.outlineWidth, 0, 12, DEFAULT_SUBTITLE_STYLE.outlineWidth).toFixed(1)),
    shadowEnabled: Boolean(s.shadowEnabled),
    shadowColor: normalizeHexColor(s.shadowColor, DEFAULT_SUBTITLE_STYLE.shadowColor),
    shadowOpacity: Number(clamp(s.shadowOpacity, 0, 1.0, DEFAULT_SUBTITLE_STYLE.shadowOpacity).toFixed(2)),
    shadowDistance: Number(clamp(s.shadowDistance, 0, 12, DEFAULT_SUBTITLE_STYLE.shadowDistance).toFixed(1)),
    shadowBlur: Number(clamp(s.shadowBlur, 0, 12, DEFAULT_SUBTITLE_STYLE.shadowBlur).toFixed(1)),
    bgEnabled: Boolean(s.bgEnabled),
    bgColor: normalizeHexColor(s.bgColor, DEFAULT_SUBTITLE_STYLE.bgColor),
    bgOpacity: Number(clamp(s.bgOpacity, 0.05, 1.0, DEFAULT_SUBTITLE_STYLE.bgOpacity).toFixed(2)),
    bgPadding: Math.round(clamp(s.bgPadding, 2, 32, DEFAULT_SUBTITLE_STYLE.bgPadding)),
    position: ['bottom', 'middle', 'top', 'custom'].includes(s.position) ? s.position : 'bottom',
    alignment: ['left', 'center', 'right'].includes(s.alignment) ? s.alignment : 'center',
    marginH: Math.round(clamp(s.marginH, 0, 300, DEFAULT_SUBTITLE_STYLE.marginH)),
    posX: resolvedPosX,
    posY: resolvedPosY,
    customX: Number((resolvedPosX / 100).toFixed(4)),
    customY: Number((resolvedPosY / 100).toFixed(4)),
    lineSpacing: Math.round(clamp(s.lineSpacing, -4, 40, DEFAULT_SUBTITLE_STYLE.lineSpacing)),
    maxCharsPerLine: Math.round(clamp(s.maxCharsPerLine, 12, 100, DEFAULT_SUBTITLE_STYLE.maxCharsPerLine)),
    maxWidthPct: Math.round(clamp(s.maxWidthPct, 40, 98, DEFAULT_SUBTITLE_STYLE.maxWidthPct)),
    autoWrap: s.autoWrap !== false
  };
}

/**
 * B11 & B12: Tự động chia dòng phụ đề hợp lý, cân bằng độ dài các dòng, KHÔNG cắt giữa từ.
 * Trả về mảng các dòng đã chia.
 */
function wrapSubtitleText(rawText, maxCharsPerLine = 42, autoWrap = true) {
  const clean = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const limit = Math.max(10, Number(maxCharsPerLine) || 42);
  const manualParagraphs = clean.split('\n').map((p) => p.trim()).filter(Boolean);
  if (!autoWrap) return manualParagraphs;

  const outLines = [];
  for (const para of manualParagraphs) {
    if (para.length <= limit) {
      outLines.push(para);
      continue;
    }

    // Kiểm tra văn bản có khoảng trắng giữa các từ (Tiếng Việt / Tiếng Anh) hay CJK liền mạch
    const hasSpaces = /\s/.test(para);
    if (hasSpaces) {
      const words = para.split(/\s+/).filter(Boolean);
      if (words.length <= 1) {
        outLines.push(para);
        continue;
      }
      // Tính số dòng mục tiêu để các dòng cân bằng nhau (ví dụ câu 50 ký tự, limit 42 -> chia làm 2 dòng ~25 ký tự thay vì 41 + 9)
      const numLines = Math.ceil(para.length / limit);
      const targetLen = Math.ceil(para.length / numLines);
      let currentLine = '';
      let remainingWords = [...words];

      while (remainingWords.length > 0) {
        const w = remainingWords.shift();
        if (!currentLine) {
          currentLine = w;
        } else if (currentLine.length + 1 + w.length <= limit) {
          const candidate = `${currentLine} ${w}`;
          // Nếu đã đạt độ dài cân bằng và phần còn lại đủ tạo dòng mới hợp lý -> ngắt dòng tại ranh giới từ
          const restLen = remainingWords.join(' ').length;
          if (candidate.length >= targetLen && restLen > 0 && currentLine.length >= Math.min(limit * 0.55, targetLen - 4)) {
            if (Math.abs(candidate.length - targetLen) <= Math.abs(currentLine.length - targetLen) || candidate.length <= limit) {
              currentLine = candidate;
              if (remainingWords.length > 0 && currentLine.length >= targetLen) {
                outLines.push(currentLine);
                currentLine = '';
              }
            } else {
              outLines.push(currentLine);
              currentLine = w;
            }
          } else {
            currentLine = candidate;
          }
        } else {
          outLines.push(currentLine);
          currentLine = w;
        }
      }
      if (currentLine) outLines.push(currentLine);
    } else {
      // Văn bản CJK không khoảng trắng: ưu tiên ngắt ở dấu câu hoặc chia đều
      const numLines = Math.ceil(para.length / limit);
      const target = Math.ceil(para.length / numLines);
      let pos = 0;
      while (pos < para.length) {
        if (para.length - pos <= limit) {
          outLines.push(para.slice(pos));
          break;
        }
        let cut = Math.min(para.length, pos + target);
        // Tìm dấu câu gần vị trí target
        for (let d = 0; d <= 5; d++) {
          for (const idx of [cut + d, cut - d]) {
            if (idx > pos + 2 && idx <= pos + limit && /[，、。！？；：,.!?]/.test(para[idx - 1])) {
              cut = idx;
              d = 99;
              break;
            }
          }
        }
        outLines.push(para.slice(pos, cut));
        pos = cut;
      }
    }
  }
  return outLines;
}

/**
 * Lấy nội dung văn bản hiển thị của 1 phân đoạn theo chế độ textMode ('translated' | 'source' | 'bilingual'),
 * KHÔNG làm thay đổi dữ liệu gốc của segment.
 */
function getSegmentDisplayLines(seg, style) {
  const st = sanitizeSubtitleStyle(style);
  const src = String(seg?.sourceText || '').trim();
  const tr = String(seg?.translatedText || '').trim();
  const effectiveMaxChars = Math.max(
    10,
    Math.round(st.maxCharsPerLine * (st.maxWidthPct / 86))
  );

  if (st.textMode === 'source') {
    return wrapSubtitleText(src || tr, effectiveMaxChars, st.autoWrap);
  }
  if (st.textMode === 'bilingual') {
    const topLines = wrapSubtitleText(tr || src, effectiveMaxChars, st.autoWrap);
    const botLines = src && src !== tr ? wrapSubtitleText(src, Math.round(effectiveMaxChars * 1.1), st.autoWrap) : [];
    return [...topLines, ...botLines];
  }
  return wrapSubtitleText(tr || src, effectiveMaxChars, st.autoWrap);
}

function formatAssTimestamp(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const cs = Math.min(99, Math.round((safe - Math.floor(safe)) * 100));
  return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '｛')
    .replace(/\}/g, '｝');
}

/**
 * Rút trích danh sách phân đoạn không trùng lặp, giữ nguyên ID và timestamp gốc.
 */
function deduplicateAndCleanSegments(segments) {
  const list = sanitizeSegments(segments);
  const out = [];
  for (const seg of list) {
    const text = String(seg.translatedText || seg.sourceText || '').trim();
    if (!text) continue;
    const prev = out[out.length - 1];
    if (
      prev &&
      Math.abs(prev.startSec - seg.startSec) < 0.02 &&
      Math.abs(prev.endSec - seg.endSec) < 0.02 &&
      (prev.translatedText || prev.sourceText) === text
    ) {
      continue;
    }
    out.push(seg);
  }
  return out;
}

/**
 * Tạo nội dung file phụ đề .ASS (Advanced SubStation Alpha v4+) chuẩn libass:
 * - Tương thích 100% tiếng Việt Unicode đầy đủ dấu.
 * - Hỗ trợ đồng thời Background Box + Outline + Drop Shadow bằng kỹ thuật 2-Layer ASS (BgBox ở Layer 0 + MainText ở Layer 1).
 * - Tự động quy đổi cỡ chữ, viền, shadow, lề theo độ phân giải thực của video (PlayResX x PlayResY).
 */
function generateAssContent(segmentsOrOpts, rawStyle = {}, videoWidth = 1920, videoHeight = 1080) {
  let segments = segmentsOrOpts;
  if (segmentsOrOpts && !Array.isArray(segmentsOrOpts) && typeof segmentsOrOpts === 'object') {
    segments = segmentsOrOpts.segments || [];
    rawStyle = segmentsOrOpts.style || segmentsOrOpts.subtitleStyle || rawStyle;
    videoWidth = segmentsOrOpts.videoWidth || videoWidth;
    videoHeight = segmentsOrOpts.videoHeight || videoHeight;
  }
  const style = sanitizeSubtitleStyle(rawStyle);
  const playW = Math.max(320, Math.round(Number(videoWidth) || 1920));
  const playH = Math.max(240, Math.round(Number(videoHeight) || 1080));
  // Quy chuẩn kích thước chữ theo cạnh ngắn đối với video dọc để chữ không bị quá to tràn màn hình 9:16
  const refDim = playW < playH ? playW * (1080 / 608) : playH;
  const scale = refDim / 1080;

  const fontSize = Math.max(14, Math.round(style.fontSize * scale));
  const outlineW = style.outlineEnabled ? Number((style.outlineWidth * scale).toFixed(2)) : 0;
  const shadowDist = style.shadowEnabled ? Number((style.shadowDistance * scale).toFixed(2)) : 0;
  const bgPad = style.bgEnabled ? Math.max(2, Math.round(style.bgPadding * scale)) : 0;
  const marginH = Math.max(12, Math.round(style.marginH * scale));

  // ASS Alignment (Numpad layout):
  // Bottom: 1 (left), 2 (center), 3 (right)
  // Middle: 4 (left), 5 (center), 6 (right)
  // Top:    7 (left), 8 (center), 9 (right)
  const colIdx = style.alignment === 'left' ? 1 : style.alignment === 'right' ? 3 : 2;
  const rowBase = style.position === 'top' ? 6 : style.position === 'middle' ? 3 : 0;
  const assAlignment = rowBase + colIdx;

  const primaryCol = hexToAssColor(style.textColor, style.textOpacity);
  const outlineCol = hexToAssColor(style.outlineColor, style.outlineEnabled ? 1.0 : 0.0);
  const shadowCol = hexToAssColor(style.shadowColor, style.shadowEnabled ? style.shadowOpacity : 0.0);
  const bgCol = hexToAssColor(style.bgColor, style.bgOpacity);
  const transparentCol = '&HFF000000';

  const boldFlag = style.bold ? -1 : 0;
  const italicFlag = style.italic ? -1 : 0;

  const header = [
    '[Script Info]',
    '; Generated by CN Video Scraper Pro Subtitle Editor',
    'ScriptType: v4.00+',
    `PlayResX: ${playW}`,
    `PlayResY: ${playH}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: MainText,${style.fontFamily},${fontSize},${primaryCol},${primaryCol},${outlineCol},${shadowCol},${boldFlag},${italicFlag},0,0,100,100,0,0,1,${outlineW},${shadowDist},${assAlignment},${marginH},${marginH},0,1`
  ];

  if (style.bgEnabled) {
    header.push(
      `Style: BgBox,${style.fontFamily},${fontSize},${transparentCol},${transparentCol},${bgCol},${transparentCol},${boldFlag},${italicFlag},0,0,100,100,0,0,3,${bgPad},0,${assAlignment},${marginH},${marginH},0,1`
    );
  }

  header.push('', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text');

  const cleanSegs = deduplicateAndCleanSegments(segments);
  const events = [];

  const px = Math.round(style.customX * playW);
  const py = Math.round(style.customY * playH);
  const customAn = style.alignment === 'left' ? 4 : style.alignment === 'right' ? 6 : 5;
  const posTag = `\\an${customAn}\\pos(${px},${py})`;

  for (const seg of cleanSegs) {
    const lines = getSegmentDisplayLines(seg, style);
    if (lines.length === 0) continue;
    const startStr = formatAssTimestamp(seg.startSec);
    const endStr = formatAssTimestamp(seg.endSec);

    let overrideTags = posTag;
    if (style.shadowEnabled && style.shadowBlur > 0) {
      overrideTags += `\\blur${Number((style.shadowBlur * scale * 0.6).toFixed(1))}`;
    }

    const joinedAssText = lines.map(escapeAssText).join('\\N');
    const tagPrefix = `{${overrideTags}}`;

    if (style.bgEnabled) {
      const bgTagPrefix = `{${posTag}}`;
      events.push(`Dialogue: 0,${startStr},${endStr},BgBox,,0,0,0,,${bgTagPrefix}${joinedAssText}`);
    }
    events.push(`Dialogue: 1,${startStr},${endStr},MainText,,0,0,0,,${tagPrefix}${joinedAssText}`);
  }

  return header.concat(events).join('\n') + '\n';
}

/**
 * Xây dựng biểu thức nội suy tuyến tính theo thời gian t cho FFmpeg (dùng khi vùng Blur có bật Optical Flow tracking).
 */
function buildKeyframePiecewiseExpr(keyframes, prop, scalePx, minPx, maxPx, fallbackPx) {
  if (!Array.isArray(keyframes) || keyframes.length < 2) {
    return String(fallbackPx);
  }
  // Giới hạn tối đa 28 điểm gãy để biểu thức FFmpeg luôn siêu nhanh
  let pts = keyframes;
  if (pts.length > 28) {
    const step = (pts.length - 1) / 27;
    pts = Array.from({ length: 28 }, (_, i) => keyframes[Math.min(keyframes.length - 1, Math.round(i * step))]);
  }
  const pxAt = (kf) => Math.max(minPx, Math.min(maxPx, Math.round(Number(kf[prop] || 0) * scalePx)));
  let expr = String(pxAt(pts[pts.length - 1]));
  for (let i = pts.length - 2; i >= 0; i--) {
    const t0 = Number(pts[i].t.toFixed(3));
    const t1 = Number(pts[i + 1].t.toFixed(3));
    const v0 = pxAt(pts[i]);
    const v1 = pxAt(pts[i + 1]);
    if (t1 <= t0 + 0.001 || v0 === v1) {
      expr = `if(lte(t,${t1}),${v0},${expr})`;
    } else {
      const slope = Number(((v1 - v0) / (t1 - t0)).toFixed(2));
      expr = `if(lte(t,${t1}),${v0}+${slope}*(t-${t0}),${expr})`;
    }
  }
  return `clip(${expr},${minPx},${maxPx})`;
}

/**
 * Xây dựng chuỗi filter_complex của FFmpeg kết hợp:
 * 1. Nhiều vùng Smart Blur độc lập (Gaussian Blur & Mosaic Blur + Thời gian riêng + Optical Flow tọa độ động).
 * 2. Phụ đề mới bằng libass (ass=subtitles.ass).
 * Trả về { filterComplex, outputPad } hoặc null nếu không có filter nào cần chạy.
 */
function buildBlurAndSubtitleFilterGraph({
  blurRegions = [],
  videoWidth = 1280,
  videoHeight = 720,
  totalDuration = 0,
  assFileName = null
}) {
  const W = Math.max(16, Math.floor(Number(videoWidth) / 2) * 2);
  const H = Math.max(16, Math.floor(Number(videoHeight) / 2) * 2);
  const activeRegions = sanitizeBlurRegions(blurRegions, totalDuration).filter((r) => r.enabled);

  const chains = [];
  let currentPad = '0:v:0';

  activeRegions.forEach((r, idx) => {
    const bw = Math.max(8, Math.min(W, Math.round((r.w * W) / 2) * 2));
    const bh = Math.max(8, Math.min(H, Math.round((r.h * H) / 2) * 2));
    const bx = Math.max(0, Math.min(W - bw, Math.round(r.x * W)));
    const by = Math.max(0, Math.min(H - bh, Math.round(r.y * H)));

    const useTracking = r.trackMoving && Array.isArray(r.keyframes) && r.keyframes.length >= 2;
    const xExpr = useTracking ? buildKeyframePiecewiseExpr(r.keyframes, 'x', W, 0, W - bw, bx) : String(bx);
    const yExpr = useTracking ? buildKeyframePiecewiseExpr(r.keyframes, 'y', H, 0, H - bh, by) : String(by);

    let blurFilter;
    if (r.effect === 'mosaic') {
      // Mosaic Pixelate: thu nhỏ theo cường độ rồi phóng lại bằng neighbor interpolation
      const blockSize = Math.max(4, Math.round(4 + (r.intensity / 100) * 32));
      const mw = Math.max(2, Math.round(bw / blockSize));
      const mh = Math.max(2, Math.round(bh / blockSize));
      blurFilter = `scale=${mw}:${mh}:flags=area,scale=${bw}:${bh}:flags=neighbor`;
    } else {
      // Gaussian Blur: sigma tỉ lệ với cường độ (1..100)
      const sigma = Number((2 + (r.intensity / 100) * 38).toFixed(1));
      blurFilter = `gblur=sigma=${sigma}:steps=2`;
    }

    const blurFilterRaw = blurFilter;
    const basePad = `vbase_${idx}`;
    const cropPad = `vcrop_${idx}`;
    const blurPad = `vblur_${idx}`;
    const outPad = `vout_${idx}`;
    const t0 = Number(r.startSec.toFixed(3));
    const t1 = Number(r.endSec.toFixed(3));

    // Độ mềm viền Blur (Feather: 0..50) áp dụng cho cả Gaussian Blur và Mosaic Blur
    const featherPct = clamp(r.feather, 0, 50, 12);
    const maxFeatherPx = Math.max(0, Math.floor(Math.min(bw, bh) / 2) - 2);
    const fPx = featherPct > 0 && maxFeatherPx >= 2
      ? Math.max(2, Math.min(maxFeatherPx, Math.round(Math.min(bw, bh) * (featherPct / 100) * 0.85)))
      : 0;

    chains.push(`[${currentPad}]split=2[${basePad}][${cropPad}]`);
    if (fPx >= 2) {
      const blurRawPad = `vblur_raw_${idx}`;
      const maskPad = `vmask_${idx}`;
      const iw = Math.max(2, bw - 2 * fPx);
      const ih = Math.max(2, bh - 2 * fPx);
      const fSigma = Number(Math.max(1.2, fPx / 1.85).toFixed(1));
      chains.push(`[${cropPad}]crop=${bw}:${bh}:'${xExpr}':'${yExpr}',${blurFilterRaw}[${blurRawPad}]`);
      chains.push(
        `color=white:s=${iw}x${ih}:r=1,format=gray,pad=${bw}:${bh}:${fPx}:${fPx}:black,gblur=sigma=${fSigma}:steps=2,trim=end_frame=1,loop=-1:size=1:start=0[${maskPad}]`
      );
      chains.push(`[${blurRawPad}][${maskPad}]alphamerge[${blurPad}]`);
      chains.push(`[${basePad}][${blurPad}]overlay='${xExpr}':'${yExpr}':enable='between(t,${t0},${t1})':eof_action=pass:shortest=1[${outPad}]`);
    } else {
      chains.push(`[${cropPad}]crop=${bw}:${bh}:'${xExpr}':'${yExpr}',${blurFilterRaw}[${blurPad}]`);
      chains.push(`[${basePad}][${blurPad}]overlay='${xExpr}':'${yExpr}':enable='between(t,${t0},${t1})'[${outPad}]`);
    }
    currentPad = outPad;
  });

  if (assFileName) {
    const finalPad = 'vfinal_ass';
    chains.push(`[${currentPad}]ass=${assFileName}[${finalPad}]`);
    currentPad = finalPad;
  }

  if (chains.length === 0) {
    return null;
  }

  return {
    filterComplex: chains.join(';'),
    outputPad: `[${currentPad}]`
  };
}

/* --------------------- Cache & Tác vụ OCR Auto-Detect --------------------- */

function getOcrBlurCacheKey(videoPath, subLang = 'zh', ocrParams = {}, padX = 0.025, padY = 0.014) {
  const real = fs.realpathSync(videoPath);
  const st = fs.statSync(real);
  const payload = JSON.stringify({
    v: 'ocr-blur-v1',
    real,
    size: st.size,
    mtime: Math.round(st.mtimeMs),
    subLang: subLang === 'en' ? 'en' : 'zh',
    ocrParams,
    padX: Number(Number(padX).toFixed(3)),
    padY: Number(Number(padY).toFixed(3))
  });
  return crypto.createHash('sha1').update(payload).digest('hex');
}

function readOcrBlurCache(key) {
  try {
    const file = path.join(getOcrBlurCacheDir(), `${key}.json`);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeOcrBlurCache(key, data) {
  try {
    const dir = getOcrBlurCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(data, null, 2), 'utf8');
  } catch (_) {}
}

/**
 * Tìm cache OCR hợp lệ cho 1 đường dẫn video (quét thử key mặc định hoặc các file trong ocr_blur_cache khớp realpath + size + mtime).
 */
function findAnyValidOcrCacheForVideo(videoPath, preferredSubLang = '') {
  if (!videoPath || !fs.existsSync(videoPath)) return null;
  try {
    const real = fs.realpathSync(videoPath);
    const st = fs.statSync(real);
    const ocrParams = loadOcrSettings();
    const langs = preferredSubLang ? [preferredSubLang === 'en' ? 'en' : 'zh'] : ['zh', 'en'];
    for (const lg of langs) {
      const k = getOcrBlurCacheKey(videoPath, lg, { ...ocrParams, fps: Number(ocrParams.fps) }, 0.025, 0.014);
      const hit = readOcrBlurCache(k);
      if (hit && hit.ok && Array.isArray(hit.regions)) return hit;
    }
    // Quét thêm các tham số padding/fps khác trong thư mục cache nếu file trùng realpath + size
    const dir = getOcrBlurCacheDir();
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    for (const f of files) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (
          parsed &&
          parsed.ok &&
          Array.isArray(parsed.regions) &&
          parsed.sourceRealPath === real &&
          parsed.sourceSize === st.size
        ) {
          return parsed;
        }
      } catch (_) {}
    }
  } catch (_) {}
  return null;
}

/**
 * Đọc file sidecar .dubbing.metadata.json của video đã lồng tiếng (nếu có).
 */
function readDubbingSidecarMeta(videoPath) {
  if (!videoPath) return { meta: null, metaPath: '', corrupted: false };
  const metaPath = `${videoPath}.dubbing.metadata.json`;
  if (!fs.existsSync(metaPath)) return { meta: null, metaPath, corrupted: false };
  try {
    const raw = fs.readFileSync(metaPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { meta: null, metaPath, corrupted: true };
    }
    return { meta: parsed, metaPath, corrupted: false };
  } catch (_) {
    return { meta: null, metaPath, corrupted: true };
  }
}

/**
 * Phát hiện vùng phụ đề cũ bằng OCR (có cache kết quả OCR và bounding box để không quét lại khi chưa đổi).
 * Nếu video đầu vào là bản đã lồng tiếng (có sourceVideo gốc), ưu tiên lấy hoặc quét OCR trên sourceVideo gốc.
 */
async function detectBlurRegionsWithOcr({
  videoPath,
  subLang = 'zh',
  padX = 0.025,
  padY = 0.014,
  fps = null,
  forceRefresh = false,
  trackProc = null,
  onProgress = null
} = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error('Không tìm thấy file video để nhận diện vùng phụ đề.');
  }
  const { meta } = readDubbingSidecarMeta(videoPath);
  const scanTargetPath =
    meta && meta.sourceVideo && fs.existsSync(meta.sourceVideo) ? meta.sourceVideo : videoPath;

  const lang = subLang === 'en' ? 'en' : 'zh';
  const ocrParams = loadOcrSettings();
  const effectiveFps = fps ? Number(fps) : ocrParams.fps;
  const cacheKeyTarget = getOcrBlurCacheKey(scanTargetPath, lang, { ...ocrParams, fps: effectiveFps }, padX, padY);
  const cacheKeySelf =
    scanTargetPath !== videoPath
      ? getOcrBlurCacheKey(videoPath, lang, { ...ocrParams, fps: effectiveFps }, padX, padY)
      : cacheKeyTarget;

  if (!forceRefresh) {
    const cached =
      readOcrBlurCache(cacheKeyTarget) ||
      readOcrBlurCache(cacheKeySelf) ||
      findAnyValidOcrCacheForVideo(scanTargetPath, lang) ||
      findAnyValidOcrCacheForVideo(videoPath, lang);
    if (cached && cached.ok && Array.isArray(cached.regions)) {
      if (typeof onProgress === 'function') onProgress(cached.totalDuration || 1, cached.totalDuration || 1);
      return { ...cached, success: true, fromCache: true, cached: true };
    }
    if (meta && Array.isArray(meta.ocrRegions) && meta.ocrRegions.length > 0) {
      const info = await probeVideoDetails(videoPath);
      const fromMeta = {
        ok: true,
        videoWidth: info.width || 1280,
        videoHeight: info.height || 720,
        totalDuration: info.duration || 0,
        framesRead: 0,
        regions: sanitizeBlurRegions(meta.ocrRegions, info.duration),
        segments: sanitizeSegments(meta.segments || [])
      };
      writeOcrBlurCache(cacheKeyTarget, fromMeta);
      if (cacheKeySelf !== cacheKeyTarget) writeOcrBlurCache(cacheKeySelf, fromMeta);
      return { ...fromMeta, success: true, fromCache: true, cached: true };
    }
  }

  const info = await probeVideoDetails(scanTargetPath);
  const timeoutMs = Math.max(240000, Math.round((info.duration || 60) * 2000) + 120000);
  const workerArgs = [
    'ocr_subtitles',
    '--video',
    scanTargetPath,
    '--models',
    OCR_MODELS_DIR,
    '--ffmpeg',
    getFfmpegBin(),
    '--mode',
    'detect_blur',
    '--params',
    JSON.stringify(ocrParams),
    '--sub-lang',
    lang,
    '--pad-x',
    String(padX),
    '--pad-y',
    String(padY)
  ];
  if (effectiveFps) workerArgs.push('--fps', String(effectiveFps));

  const res = await dubInternals.runLocalAiWorker(workerArgs, trackProc, timeoutMs, null, (p) => {
    if (p && p.stage === 'ocr_blur' && typeof onProgress === 'function') {
      onProgress(p.pos, p.total);
    }
  });

  if (!res || !res.ok) {
    throw new Error((res && res.error) || 'OCR không nhận diện được vùng phụ đề trong video.');
  }

  let realTarget = scanTargetPath;
  let targetSize = 0;
  try {
    realTarget = fs.realpathSync(scanTargetPath);
    targetSize = fs.statSync(realTarget).size;
  } catch (_) {}

  const cleanResult = {
    ok: true,
    sourceRealPath: realTarget,
    sourceSize: targetSize,
    videoWidth: res.videoWidth || info.width || 1280,
    videoHeight: res.videoHeight || info.height || 720,
    totalDuration: res.totalDuration || info.duration || 0,
    framesRead: res.framesRead || 0,
    regions: sanitizeBlurRegions(res.regions, res.totalDuration || info.duration),
    segments: (res.segments || []).map((s, idx) => ({
      index: idx + 1,
      id: s.id ?? idx + 1,
      speakerId: s.speakerId || 'speaker_1',
      startSec: Number(Number(s.startSec || 0).toFixed(2)),
      endSec: Number(Number(s.endSec || 0).toFixed(2)),
      sourceText: String(s.sourceText || '').trim(),
      translatedText: String(s.translatedText || '').trim(),
      bbox: s.bbox || null
    })),
    cachedAt: new Date().toISOString()
  };

  writeOcrBlurCache(cacheKeyTarget, cleanResult);
  if (cacheKeySelf !== cacheKeyTarget) writeOcrBlurCache(cacheKeySelf, cleanResult);
  return { ...cleanResult, success: true, fromCache: false, cached: false };
}

/**
 * A10: Chạy Optical Flow tracking cho 1 vùng blur.
 */
async function trackBlurRegionOpticalFlow({
  videoPath,
  region,
  fps = 8.0,
  trackProc = null,
  onProgress = null
} = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error('Không tìm thấy file video để theo dõi chuyển động (Optical Flow).');
  }
  const cleanReg = sanitizeBlurRegions([region])[0];
  if (!cleanReg) {
    throw new Error('Dữ liệu vùng blur không hợp lệ.');
  }
  const dur = Math.max(1, cleanReg.endSec - cleanReg.startSec);
  const timeoutMs = Math.max(120000, Math.round(dur * 3000) + 60000);
  const res = await dubInternals.runLocalAiWorker(
    [
      'track_blur',
      '--video',
      videoPath,
      '--ffmpeg',
      getFfmpegBin(),
      '--region',
      JSON.stringify(cleanReg),
      '--fps',
      String(clamp(fps, 2, 15, 8))
    ],
    trackProc,
    timeoutMs,
    null,
    (p) => {
      if (p && p.stage === 'track_blur' && typeof onProgress === 'function') {
        onProgress(p.pos, p.total);
      }
    }
  );
  if (!res || !res.ok) {
    // Xử lý an toàn khi lỗi: giữ nguyên vùng tĩnh ban đầu, không làm crash quy trình
    return {
      ok: true,
      success: true,
      engine: 'fallback-static',
      framesProcessed: 0,
      lostFrames: 0,
      fallbackSafe: true,
      fallbackUsed: true,
      warning: (res && res.error) || 'Không thể theo dõi chuyển động, đã giữ vùng làm mờ cố định an toàn.',
      keyframes: [],
      region: { ...cleanReg, keyframes: [] }
    };
  }
  return {
    ok: true,
    success: true,
    engine: res.engine,
    framesProcessed: res.framesProcessed,
    lostFrames: res.lostFrames,
    fallbackSafe: Boolean(res.fallbackSafe),
    fallbackUsed: Boolean(res.fallbackUsed || res.fallbackSafe),
    keyframes: res.keyframes || [],
    region: {
      ...cleanReg,
      trackMoving: true,
      keyframes: res.keyframes || []
    }
  };
}

/* ----------------------- Preview Clip Ngắn Có Cache ----------------------- */

/**
 * Render một đoạn video ngắn (mặc định 3.5 giây) tại thời điểm `atSec` với đầy đủ Smart Blur + Subtitle Styling,
 * có lưu cache để người dùng kiểm tra chất lượng FFmpeg thực tế tức thì mà không phải render cả video.
 */
async function renderPreviewClip({
  videoPath,
  atSec = 0,
  durationSec = 3.5,
  blurRegions = [],
  segments = [],
  subtitleStyle = {}
} = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error('Không tìm thấy file video nguồn.');
  }
  const info = await probeVideoDetails(videoPath);
  if (!info.ok) {
    throw new Error(info.error || 'Video nguồn không hợp lệ.');
  }
  const clipDur = clamp(durationSec, 1.5, 8.0, 3.5);
  const startSec = clamp(atSec, 0, Math.max(0, info.duration - 0.5), 0);
  const endSec = Math.min(info.duration, startSec + clipDur);

  const cleanRegions = sanitizeBlurRegions(blurRegions, info.duration)
    .filter((r) => r.enabled && r.endSec >= startSec && r.startSec <= endSec)
    .map((r) => ({
      ...r,
      startSec: Math.max(0, Number((r.startSec - startSec).toFixed(3))),
      endSec: Math.max(0.05, Number((r.endSec - startSec).toFixed(3))),
      keyframes: (r.keyframes || [])
        .filter((k) => k.t >= startSec - 0.5 && k.t <= endSec + 0.5)
        .map((k) => ({ ...k, t: Math.max(0, Number((k.t - startSec).toFixed(3))) }))
    }));

  const cleanStyle = sanitizeSubtitleStyle(subtitleStyle);
  const windowSegs = deduplicateAndCleanSegments(segments)
    .filter((s) => s.endSec > startSec && s.startSec < endSec)
    .map((s) => ({
      ...s,
      startSec: Math.max(0, Number((s.startSec - startSec).toFixed(3))),
      endSec: Math.max(0.1, Number((Math.min(endSec, s.endSec) - startSec).toFixed(3)))
    }));

  const st = fs.statSync(videoPath);
  const hashKey = crypto
    .createHash('sha1')
    .update(
      JSON.stringify({
        v: 'preview-v1',
        videoPath: path.resolve(videoPath),
        size: st.size,
        mtime: Math.round(st.mtimeMs),
        startSec: Number(startSec.toFixed(2)),
        clipDur: Number((endSec - startSec).toFixed(2)),
        cleanRegions,
        cleanStyle,
        windowSegs
      })
    )
    .digest('hex');

  fs.mkdirSync(PREVIEW_CACHE_DIR, { recursive: true });
  const cachedMp4 = path.join(PREVIEW_CACHE_DIR, `preview_clip_${hashKey}.mp4`);
  if (fs.existsSync(cachedMp4) && fs.statSync(cachedMp4).size > 1024) {
    return {
      ok: true,
      success: true,
      fromCache: true,
      cached: true,
      startSec,
      durationSec: Number((endSec - startSec).toFixed(2)),
      previewPath: cachedMp4,
      clipPath: cachedMp4,
      previewUrl: `/api/play-local?path=${encodeURIComponent(cachedMp4)}`
    };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn_sub_preview_'));
  const tmpOut = path.join(tempDir, 'out_preview.mp4');
  try {
    let assFileName = null;
    if (cleanStyle.enabled && windowSegs.length > 0) {
      assFileName = 'subtitles.ass';
      const assContent = generateAssContent(windowSegs, cleanStyle, info.width, info.height);
      fs.writeFileSync(path.join(tempDir, assFileName), assContent, 'utf8');
    }

    const fg = buildBlurAndSubtitleFilterGraph({
      blurRegions: cleanRegions,
      videoWidth: info.width,
      videoHeight: info.height,
      totalDuration: endSec - startSec,
      assFileName
    });

    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-ss',
      startSec.toFixed(3),
      '-t',
      (endSec - startSec).toFixed(3),
      '-i',
      path.resolve(videoPath)
    ];

    if (fg) {
      args.push('-filter_complex', fg.filterComplex, '-map', fg.outputPad);
    } else {
      args.push('-map', '0:v:0');
    }
    if (info.hasAudio) {
      args.push('-map', '0:a:0?', '-c:a', 'aac', '-b:a', '128k');
    }
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmpOut);

    await new Promise((resolve, reject) => {
      const proc = spawn(getFfmpegBin(), args, { cwd: tempDir, windowsHide: true });
      let err = '';
      proc.stderr.on('data', (d) => {
        err = (err + d.toString()).slice(-1500);
      });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0 && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 512) resolve();
        else reject(new Error(`Render preview lỗi (mã ${code}): ${err.trim()}`));
      });
    });

    fs.copyFileSync(tmpOut, cachedMp4);
    return {
      ok: true,
      success: true,
      fromCache: false,
      cached: false,
      startSec,
      durationSec: Number((endSec - startSec).toFixed(2)),
      previewPath: cachedMp4,
      clipPath: cachedMp4,
      previewUrl: `/api/play-local?path=${encodeURIComponent(cachedMp4)}`
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  }
}

/* --------------------- Xuất File SRT / ASS & Video (D1..D9) --------------------- */

/**
 * D1: Xuất file SRT (hoặc ASS) vào đường dẫn chỉ định hoặc cạnh video gốc.
 */
function exportSubtitleFile({
  videoPath = '',
  outputPath = '',
  format = 'srt', // 'srt' | 'ass'
  textMode = 'translated', // 'translated' | 'source' | 'bilingual'
  segments = [],
  subtitleStyle = {},
  videoWidth = 1920,
  videoHeight = 1080
} = {}) {
  const cleanSegs = deduplicateAndCleanSegments(segments);
  if (cleanSegs.length === 0) {
    throw new Error('Danh sách phụ đề đang trống. Hãy nhận diện hoặc thêm ít nhất 1 câu phụ đề trước khi xuất.');
  }

  const fmt = String(format || 'srt').toLowerCase() === 'ass' ? 'ass' : 'srt';
  let targetPath = outputPath ? String(outputPath).trim() : '';
  if (!targetPath) {
    if (videoPath && fs.existsSync(videoPath)) {
      const parsed = path.parse(videoPath);
      const subDir = path.join(parsed.dir, 'Subtitled');
      fs.mkdirSync(subDir, { recursive: true });
      targetPath = path.join(subDir, `${parsed.name}.${fmt}`);
    } else {
      const fallbackDir = path.join(PROJECT_ROOT, 'downloads', 'Subtitled');
      fs.mkdirSync(fallbackDir, { recursive: true });
      targetPath = path.join(fallbackDir, `subtitles_${Date.now()}.${fmt}`);
    }
  } else {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }

  const st = sanitizeSubtitleStyle({ ...subtitleStyle, textMode });
  if (fmt === 'ass') {
    const assText = generateAssContent(cleanSegs, st, videoWidth, videoHeight);
    fs.writeFileSync(targetPath, assText, 'utf8');
  } else {
    const lines = [];
    cleanSegs.forEach((seg, idx) => {
      const wrapped = getSegmentDisplayLines(seg, st);
      if (wrapped.length === 0) return;
      lines.push(`${idx + 1}`);
      lines.push(`${formatSrtTimestamp(seg.startSec)} --> ${formatSrtTimestamp(seg.endSec)}`);
      lines.push(wrapped.join('\n'));
      lines.push('');
    });
    fs.writeFileSync(targetPath, lines.join('\n'), 'utf8');
  }

  return {
    ok: true,
    success: true,
    format: fmt,
    outputPath: targetPath,
    fileName: path.basename(targetPath),
    segmentCount: cleanSegs.length,
    count: cleanSegs.length,
    sizeBytes: fs.statSync(targetPath).size
  };
}

const activeExportJobs = new Map();

function serializeExportJob(job) {
  if (!job) return null;
  const { procs, abortCtrl, ...pub } = job;
  return pub;
}

/* --------------------- Quản lý Danh sách Video Hợp lệ & Project Context Cache --------------------- */

function getProjectContextCacheFile(videoPath) {
  const resolved = path.resolve(String(videoPath || ''));
  const hash = crypto.createHash('sha1').update(resolved).digest('hex');
  return path.join(getProjectContextCacheDir(), `${hash}.json`);
}

function readUploadedEditorVideosList() {
  try {
    const f = getUploadedEditorVideosFile();
    if (!fs.existsSync(f)) return [];
    const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!Array.isArray(arr)) return [];
    return arr.filter((item) => item && item.videoPath && fs.existsSync(item.videoPath));
  } catch (_) {
    return [];
  }
}

/**
 * Ghi nhận 1 file video do người dùng chủ động tải/chọn riêng từ máy lên tab Phụ đề & Smart Blur.
 */
function registerUploadedEditorVideo(videoPath) {
  if (!videoPath || !fs.existsSync(videoPath)) return null;
  const resolved = path.resolve(String(videoPath));
  const st = fs.statSync(resolved);
  const list = readUploadedEditorVideosList().filter((x) => path.resolve(x.videoPath) !== resolved);
  const entry = {
    videoPath: resolved,
    fileName: path.basename(resolved),
    fileSize: st.size,
    addedAt: new Date().toISOString()
  };
  list.unshift(entry);
  try {
    const f = getUploadedEditorVideosFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(list.slice(0, 50), null, 2), 'utf8');
  } catch (_) {}
  return entry;
}

/**
 * Mục 2: Trong tab Phụ đề & Smart Blur, CHỈ hiển thị:
 * 1. Video đã hoàn thành quá trình lồng tiếng.
 * 2. Video người dùng chủ động tải riêng từ tệp lên để xử lý phụ đề & Smart Blur.
 */
function getEligibleSubtitleEditorVideos() {
  const eligible = [];
  const seenPaths = new Set();

  // 1. Các video đã hoàn thành quá trình lồng tiếng
  const dubJobs = typeof getAllDubbingJobs === 'function' ? getAllDubbingJobs() : [];
  for (const j of dubJobs) {
    if (j.status !== 'completed') continue;
    const outPath = j.outputPath || j.outputVideoPath;
    if (!outPath || !fs.existsSync(outPath)) continue;
    const resolved = path.resolve(outPath);
    if (seenPaths.has(resolved)) continue;
    seenPaths.add(resolved);

    const st = fs.statSync(resolved);
    const { meta } = readDubbingSidecarMeta(resolved);
    const srcPath = (meta && meta.sourceVideo) || j.videoPath || '';
    const hasOcr =
      (meta && Array.isArray(meta.ocrRegions) && meta.ocrRegions.length > 0) ||
      Boolean(findAnyValidOcrCacheForVideo(srcPath || resolved));
    const hasSegs =
      (meta && Array.isArray(meta.segments) && meta.segments.length > 0) ||
      (Array.isArray(j.segments) && j.segments.length > 0);

    eligible.push({
      videoPath: resolved,
      fileName: path.basename(resolved),
      origin: 'dubbed',
      originLabel: 'Đã lồng tiếng',
      sourceVideoPath: srcPath,
      jobId: j.jobId,
      targetLangName: j.targetLangName || 'Tiếng Việt',
      voiceName: j.voiceName || '',
      fileSize: st.size,
      hasCachedOcr: hasOcr,
      hasCachedSegments: hasSegs,
      hasCompletedSubBlur: Boolean(meta && meta.hasSubBlurBurned),
      createdAt: j.createdAt || st.mtimeMs
    });
  }

  // 2. Các video người dùng chủ động tải riêng từ tệp lên
  const uploads = readUploadedEditorVideosList();
  for (const u of uploads) {
    const resolved = path.resolve(u.videoPath);
    if (seenPaths.has(resolved)) continue;
    seenPaths.add(resolved);
    const st = fs.statSync(resolved);
    const hasOcr = Boolean(findAnyValidOcrCacheForVideo(resolved));
    let hasSegs = false;
    try {
      const pFile = getProjectContextCacheFile(resolved);
      if (fs.existsSync(pFile)) {
        const pc = JSON.parse(fs.readFileSync(pFile, 'utf8'));
        if (pc && pc.fileSize === st.size && Array.isArray(pc.segments) && pc.segments.length > 0) {
          hasSegs = true;
        }
      }
    } catch (_) {}

    eligible.push({
      videoPath: resolved,
      fileName: path.basename(resolved),
      origin: 'uploaded',
      originLabel: 'Tệp tải riêng',
      sourceVideoPath: resolved,
      jobId: null,
      targetLangName: '',
      voiceName: '',
      fileSize: st.size,
      hasCachedOcr: hasOcr,
      hasCachedSegments: hasSegs,
      hasCompletedSubBlur: false,
      createdAt: u.addedAt ? new Date(u.addedAt).getTime() : st.mtimeMs
    });
  }

  return eligible;
}

/**
 * Mục 5: Đối chiếu dữ liệu giữa Timestamp phụ đề đã dịch (nguồn đáng tin cậy từ quy trình lồng tiếng/ASR/dịch)
 * và kết quả OCR (vị trí bounding box & khu vực cần che):
 * - Giữ nguyên tuyệt đối timestamp và nội dung của phụ đề đã dịch (không tự ý ghi đè bằng timestamp thô của OCR).
 * - Gắn kèm thông tin bounding box từ câu OCR tương ứng (nếu khớp khoảng thời gian) và mở rộng biên thời gian
 *   của vùng Smart Blur để che kín hoàn toàn cả phụ đề gốc lẫn khoảng hiển thị câu dịch.
 */
function reconcileSegmentsWithOcr(authoritativeSegments = [], ocrSegments = [], ocrRegions = [], totalDuration = 0) {
  const authList = sanitizeSegments(authoritativeSegments);
  const ocrList = sanitizeSegments(ocrSegments);
  const cleanRegions = sanitizeBlurRegions(ocrRegions, totalDuration);

  // Trường hợp chưa có phụ đề đã dịch nhưng đã có kết quả OCR (Mục 9.4: Video đã có OCR nhưng chưa có phụ đề mới)
  if (authList.length === 0 && ocrList.length > 0) {
    return {
      segments: ocrList.map((s, idx) => ({
        ...s,
        id: s.id ?? idx + 1,
        index: idx + 1,
        bbox: ocrSegments[idx]?.bbox || s.bbox || null
      })),
      blurRegions: cleanRegions,
      reconciliation: {
        mode: 'ocr_only_pending_translation',
        authoritativeCount: 0,
        ocrCount: ocrList.length,
        matchedBboxCount: ocrList.length,
        timeAdjustedRegions: 0,
        note: 'Đã nạp câu gốc & vùng che từ Cache OCR. Có thể dịch hoặc nhập phụ đề mới ngay mà không cần chạy lại OCR.'
      }
    };
  }

  let matchedBboxCount = 0;
  const reconciledSegments = authList.map((seg, idx) => {
    const origAuth = authoritativeSegments[idx] || seg;
    let bestOcr = null;
    let bestOverlap = 0;
    for (const o of ocrSegments) {
      const oStart = Number(o.startSec || 0);
      const oEnd = Number(o.endSec || 0);
      const ov = Math.min(seg.endSec, oEnd) - Math.max(seg.startSec, oStart);
      if (ov > bestOverlap) {
        bestOverlap = ov;
        bestOcr = o;
      }
    }
    if (bestOcr && bestOverlap >= 0.1) {
      matchedBboxCount++;
    }
    return {
      ...origAuth,
      ...seg,
      id: origAuth.id !== undefined && origAuth.id !== null ? origAuth.id : seg.id,
      startSec: seg.startSec,
      endSec: seg.endSec,
      sourceText: seg.sourceText || (bestOcr ? String(bestOcr.sourceText || '').trim() : ''),
      translatedText: seg.translatedText,
      bbox: origAuth.bbox || (bestOcr && bestOcr.bbox) || null
    };
  });

  // Mở rộng dải thời gian của vùng blur phụ đề OCR để bao phủ toàn bộ khoảng thời gian xuất hiện phụ đề
  let timeAdjustedRegions = 0;
  if (reconciledSegments.length > 0 && cleanRegions.length > 0) {
    const minSubStart = Math.max(0, Math.min(...reconciledSegments.map((s) => s.startSec)) - 0.08);
    const maxSubEnd = Math.max(...reconciledSegments.map((s) => s.endSec)) + 0.08;
    cleanRegions.forEach((r) => {
      if (r.enabled && (r.type === 'ocr' || r.category === 'subtitle')) {
        const newStart = Number(Math.min(r.startSec, minSubStart).toFixed(2));
        const newEnd = Number(Math.max(r.endSec, totalDuration > 0 ? Math.min(totalDuration, maxSubEnd) : maxSubEnd).toFixed(2));
        if (newStart !== r.startSec || newEnd !== r.endSec) {
          r.startSec = newStart;
          r.endSec = newEnd;
          timeAdjustedRegions++;
        }
      }
    });
  }

  return {
    segments: reconciledSegments,
    blurRegions: cleanRegions,
    reconciliation: {
      mode: 'authoritative_timestamps_with_ocr_boxes',
      authoritativeCount: reconciledSegments.length,
      ocrCount: ocrList.length,
      matchedBboxCount,
      timeAdjustedRegions,
      note: 'Đã giữ nguyên timestamp & bản dịch từ quy trình lồng tiếng và đối chiếu khớp với vùng che OCR.'
    }
  };
}

/**
 * Lưu trạng thái dự án Phụ đề & Smart Blur của 1 video xuống đĩa (để khi chuyển tab hoặc đóng/mở lại ứng dụng vẫn khôi phục 100%).
 */
function saveVideoProjectContext({
  videoPath,
  sourceVideoPath = '',
  blurRegions = null,
  segments = null,
  subtitleStyle = null,
  exportedVideoPath = '',
  exportSignature = ''
} = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) return null;
  const resolved = path.resolve(String(videoPath));
  const st = fs.statSync(resolved);
  const cacheFile = getProjectContextCacheFile(resolved);

  let existing = {};
  try {
    if (fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && parsed.videoPath === resolved) {
        existing = parsed;
      }
    }
  } catch (_) {}

  const payload = {
    v: 'project-ctx-v1',
    videoPath: resolved,
    sourceVideoPath: sourceVideoPath || existing.sourceVideoPath || resolved,
    fileSize: st.size,
    fileMtimeMs: Math.round(st.mtimeMs),
    blurRegions: Array.isArray(blurRegions) ? sanitizeBlurRegions(blurRegions) : existing.blurRegions || [],
    segments: Array.isArray(segments) ? sanitizeSegments(segments) : existing.segments || [],
    subtitleStyle: subtitleStyle ? sanitizeSubtitleStyle(subtitleStyle) : existing.subtitleStyle || DEFAULT_SUBTITLE_STYLE,
    exportedVideoPath: exportedVideoPath || existing.exportedVideoPath || '',
    exportSignature: exportSignature || existing.exportSignature || '',
    updatedAt: new Date().toISOString()
  };

  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(payload, null, 2), 'utf8');
  } catch (_) {}

  // Nếu là video đã lồng tiếng có file .dubbing.metadata.json thì đồng bộ luôn vào sidecar
  const { meta, metaPath } = readDubbingSidecarMeta(resolved);
  if (meta && metaPath) {
    try {
      if (Array.isArray(blurRegions)) meta.ocrRegions = payload.blurRegions;
      if (Array.isArray(segments) && segments.length > 0) meta.segments = payload.segments;
      if (subtitleStyle) meta.subtitleStyle = payload.subtitleStyle;
      if (exportSignature) meta.exportSignature = exportSignature;
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
    } catch (_) {}
  }

  return payload;
}

/**
 * Mục 4 & 5: Nạp toàn bộ ngữ cảnh, cache OCR, bounding box, timestamp đã dịch và kiểm tra file trung gian của video.
 * Tuyệt đối KHÔNG chạy lại OCR, ASR hay dịch thuật khi chuyển tab.
 */
async function loadVideoProjectContext({ videoPath, registerAsUploaded = false } = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    return {
      ok: false,
      success: false,
      cacheStatus: 'missing_video',
      error: 'Không tìm thấy file video trên ổ đĩa (file đã bị xóa hoặc di chuyển).'
    };
  }

  const resolved = path.resolve(String(videoPath));
  const st = fs.statSync(resolved);
  const info = await probeVideoDetails(resolved);
  if (!info.ok) {
    return {
      ok: false,
      success: false,
      cacheStatus: 'corrupt_video',
      error: info.error || 'File video không hợp lệ hoặc bị hỏng.'
    };
  }

  const cacheWarnings = [];
  const { meta, metaPath, corrupted: metaCorrupted } = readDubbingSidecarMeta(resolved);
  if (metaCorrupted) {
    cacheWarnings.push('File metadata lồng tiếng (.dubbing.metadata.json) bị lỗi định dạng, đã tự động bỏ qua.');
  }

  // Tìm xem video này có thuộc tác vụ lồng tiếng nào trong bộ nhớ / đĩa không
  const dubJobs = typeof getAllDubbingJobs === 'function' ? getAllDubbingJobs() : [];
  const matchingDubJob = dubJobs.find(
    (j) =>
      (j.outputPath && path.resolve(j.outputPath) === resolved) ||
      (j.videoPath && path.resolve(j.videoPath) === resolved && j.status === 'completed')
  );

  const isDubbed = Boolean(meta) || Boolean(matchingDubJob && matchingDubJob.outputPath && path.resolve(matchingDubJob.outputPath) === resolved) || /[\\/]Dubbed[\\/]|_Dubbed_/i.test(resolved);
  if (!isDubbed && registerAsUploaded) {
    registerUploadedEditorVideo(resolved);
  }

  const sourceVideoPath =
    (meta && meta.sourceVideo && fs.existsSync(meta.sourceVideo) ? path.resolve(meta.sourceVideo) : '') ||
    (matchingDubJob && matchingDubJob.videoPath && fs.existsSync(matchingDubJob.videoPath) ? path.resolve(matchingDubJob.videoPath) : '') ||
    resolved;

  // 1. Đọc Project Context Cache (kiểm tra fingerprint fileSize để chống dùng nhầm cache khi file bị ghi đè bằng video khác)
  let projectCache = null;
  const cacheFile = getProjectContextCacheFile(resolved);
  if (fs.existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && parsed.videoPath === resolved) {
        if (parsed.fileSize === st.size) {
          projectCache = parsed;
        } else {
          cacheWarnings.push('File video đã thay đổi dung lượng so với cache cũ — đã làm mới cache dự án để tránh lệch dữ liệu.');
        }
      }
    } catch (_) {
      cacheWarnings.push('File cache dự án bị lỗi JSON — đã tự động bỏ qua để khôi phục an toàn.');
    }
  }

  // 2. Thu thập Authoritative Segments (Timestamp & bản dịch từ quy trình Lồng tiếng / Project Cache / Extract Task)
  let authSegments = [];
  let segmentsSource = 'none';
  if (projectCache && Array.isArray(projectCache.segments) && projectCache.segments.length > 0) {
    authSegments = projectCache.segments;
    segmentsSource = 'project_cache';
  } else if (meta && Array.isArray(meta.segments) && meta.segments.length > 0) {
    authSegments = meta.segments;
    segmentsSource = 'dubbing_metadata';
  } else if (matchingDubJob && Array.isArray(matchingDubJob.segments) && matchingDubJob.segments.length > 0) {
    authSegments = matchingDubJob.segments;
    segmentsSource = 'dubbing_job';
  } else if (typeof getExtractTaskForVideo === 'function') {
    const exTask = getExtractTaskForVideo(resolved) || (sourceVideoPath !== resolved ? getExtractTaskForVideo(sourceVideoPath) : null);
    if (exTask && exTask.result && Array.isArray(exTask.result.segments) && exTask.result.segments.length > 0) {
      authSegments = exTask.result.segments;
      segmentsSource = 'extract_task';
    }
  }

  // Nếu vẫn chưa có segments trong JSON nhưng có file .srt cạnh video lồng tiếng (meta.outputSrt hoặc <video>.vi.srt), đọc từ file SRT
  if (authSegments.length === 0) {
    const candSrts = [
      meta && meta.outputSrt,
      resolved.replace(/\.mp4$/i, '.vi.srt'),
      resolved.replace(/\.mp4$/i, '.srt')
    ].filter(Boolean);
    for (const srtP of candSrts) {
      if (fs.existsSync(srtP)) {
        const parsedSrt = parseSrtFileToSegments(srtP);
        if (parsedSrt.length > 0) {
          authSegments = parsedSrt;
          segmentsSource = 'sidecar_srt';
          break;
        }
      }
    }
  }

  // 3. Thu thập Cache OCR & Bounding Box (từ Project Cache -> Dubbing Metadata -> Shared OCR Cache của sourceVideo/videoPath)
  let ocrRegions = [];
  let ocrSegments = [];
  let ocrSource = 'none';

  const sharedOcr =
    findAnyValidOcrCacheForVideo(sourceVideoPath) ||
    (sourceVideoPath !== resolved ? findAnyValidOcrCacheForVideo(resolved) : null);

  if (sharedOcr && Array.isArray(sharedOcr.regions)) {
    ocrRegions = sharedOcr.regions;
    ocrSegments = Array.isArray(sharedOcr.segments) ? sharedOcr.segments : [];
    ocrSource = 'ocr_blur_cache';
  }
  if (projectCache && Array.isArray(projectCache.blurRegions) && projectCache.blurRegions.length > 0) {
    ocrRegions = projectCache.blurRegions;
    ocrSource = 'project_cache';
  } else if (ocrRegions.length === 0 && meta && Array.isArray(meta.ocrRegions) && meta.ocrRegions.length > 0) {
    ocrRegions = meta.ocrRegions;
    ocrSource = 'dubbing_metadata';
  }

  // 4. Đối chiếu Timestamp đã dịch với kết quả OCR (Mục 5)
  const reconciled = reconcileSegmentsWithOcr(authSegments, ocrSegments, ocrRegions, info.duration);
  const finalSegments = reconciled.segments;
  const finalRegions = reconciled.blurRegions;
  const finalStyle = sanitizeSubtitleStyle(
    (projectCache && projectCache.subtitleStyle) || (meta && meta.subtitleStyle) || DEFAULT_SUBTITLE_STYLE
  );

  // 5. Kiểm tra các file trung gian chưa hoàn thành (.part_*) hoặc file xuất đã hoàn thành (Mục 4 & 9.5)
  const dirOfVideo = path.dirname(resolved);
  const subDir = path.join(dirOfVideo, 'Subtitled');
  const incompleteFiles = [];
  for (const d of [dirOfVideo, subDir]) {
    if (!fs.existsSync(d)) continue;
    try {
      for (const f of fs.readdirSync(d)) {
        if (f.startsWith('.part_') && f.endsWith('.mp4')) {
          incompleteFiles.push(path.join(d, f));
        }
      }
    } catch (_) {}
  }

  const interruptedDubJob = dubJobs.find(
    (j) =>
      j.status === 'interrupted' &&
      ((j.videoPath && path.resolve(j.videoPath) === resolved) ||
        (j.videoPath && path.resolve(j.videoPath) === sourceVideoPath))
  );
  const exTask =
    typeof getExtractTaskForVideo === 'function'
      ? getExtractTaskForVideo(resolved) || getExtractTaskForVideo(sourceVideoPath)
      : null;
  const resumableExtractTask = exTask && exTask.resumable ? exTask : null;

  let completedExportPath = '';
  if (projectCache && projectCache.exportedVideoPath && fs.existsSync(projectCache.exportedVideoPath)) {
    const vCheck = await verifyPlayableOutputVideo(projectCache.exportedVideoPath, info.hasAudio);
    if (vCheck.ok) completedExportPath = projectCache.exportedVideoPath;
  } else if (meta && meta.hasSubBlurBurned) {
    completedExportPath = resolved;
  }

  // Lưu lại context đã đồng bộ để lần sau đọc tức thì
  if (finalSegments.length > 0 || finalRegions.length > 0) {
    saveVideoProjectContext({
      videoPath: resolved,
      sourceVideoPath,
      blurRegions: finalRegions,
      segments: finalSegments,
      subtitleStyle: finalStyle,
      exportedVideoPath: completedExportPath
    });
  }

  const hasUntranslatedSegments =
    finalSegments.length > 0 &&
    finalSegments.some((s) => String(s.sourceText || '').trim() && !String(s.translatedText || '').trim());

  return {
    ok: true,
    success: true,
    videoPath: resolved,
    sourceVideoPath,
    isDubbed,
    origin: isDubbed ? 'dubbed' : 'uploaded',
    video: info,
    segments: finalSegments,
    blurRegions: finalRegions,
    subtitleStyle: finalStyle,
    cacheInfo: {
      fromCache: segmentsSource !== 'none' || ocrSource !== 'none',
      segmentsSource,
      ocrSource,
      hasCachedOcr: ocrSource !== 'none',
      hasCachedSegments: finalSegments.length > 0,
      needsTranslationOnly: ocrSource !== 'none' && hasUntranslatedSegments,
      reconciliation: reconciled.reconciliation,
      warnings: cacheWarnings
    },
    fileState: {
      completedExportPath,
      hasCompletedExport: Boolean(completedExportPath),
      hasIncompletePartFiles: incompleteFiles.length > 0,
      incompletePartFiles: incompleteFiles,
      resumableDubJobId: interruptedDubJob ? interruptedDubJob.jobId : null,
      resumableExtractTaskId: resumableExtractTask ? resumableExtractTask.taskId : null
    }
  };
}

function parseSrtFileToSegments(srtPath) {
  try {
    const raw = fs.readFileSync(srtPath, 'utf8').replace(/\r\n/g, '\n');
    const blocks = raw.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
    const segs = [];
    const parseTs = (ts) => {
      const m = String(ts || '').trim().match(/(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/);
      if (!m) return 0;
      return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10) + parseInt(m[4].padEnd(3, '0'), 10) / 1000;
    };
    blocks.forEach((blk, idx) => {
      const lines = blk.split('\n').map((l) => l.trim()).filter(Boolean);
      const timeIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeIdx < 0) return;
      const [sStr, eStr] = lines[timeIdx].split('-->');
      const startSec = parseTs(sStr);
      const endSec = parseTs(eStr);
      const text = lines.slice(timeIdx + 1).join(' ').trim();
      if (text && endSec > startSec) {
        segs.push({
          id: idx + 1,
          index: idx + 1,
          speakerId: 'speaker_1',
          startSec: Number(startSec.toFixed(3)),
          endSec: Number(endSec.toFixed(3)),
          sourceText: '',
          translatedText: text
        });
      }
    });
    return segs;
  } catch (_) {
    return [];
  }
}

function computeExportSignature({ videoPath, sourceVideoPath, cleanRegions, cleanSegs, cleanStyle, burnSubtitles }) {
  return crypto
    .createHash('sha1')
    .update(
      JSON.stringify({
        v: 'exp-sig-v1',
        videoPath: path.resolve(String(videoPath || '')),
        sourceVideoPath: path.resolve(String(sourceVideoPath || videoPath || '')),
        cleanRegions,
        cleanSegs: cleanSegs.map((s) => ({
          id: s.id,
          startSec: s.startSec,
          endSec: s.endSec,
          sourceText: s.sourceText,
          translatedText: s.translatedText
        })),
        cleanStyle,
        burnSubtitles: Boolean(burnSubtitles)
      })
    )
    .digest('hex');
}

/**
 * D3, D8, D9 & Mục 4, 8: Xuất video hoàn chỉnh kết hợp Smart Blur + Ghép cứng phụ đề (Hardsub ASS)
 * - Giữ nguyên âm thanh lồng tiếng / âm thanh gốc, độ phân giải, FPS và thời lượng.
 * - Tái sử dụng file đã hoàn thành nếu chữ ký dữ liệu (exportSignature) không đổi, tránh render lại thừa.
 * - Khi xuất trên video đã lồng tiếng (và không chỉ định outputPath riêng), mặc định hoàn thiện trực tiếp lên bản video lồng tiếng
 *   (lấy luồng hình sạch từ sourceVideo + luồng tiếng đã lồng từ videoPath) để KHÔNG sinh thêm file video trung gian gây rối!
 */
function startExportVideoJob({
  videoPath,
  outputPath = '',
  outputDir = '',
  outputFileName = '',
  blurRegions = [],
  segments = [],
  subtitleStyle = {},
  burnSubtitles = true,
  exportSrtSidecar = true,
  inPlaceForDubbed = true,
  reuseIfCompleted = true,
  forceReExport = false
} = {}) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error('Không tìm thấy file video nguồn để xuất.');
  }

  const jobId = `subexp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const abortCtrl = new AbortController();
  const job = {
    jobId,
    status: 'running', // running | completed | error | cancelled
    progress: 1,
    step: 'Đang kiểm tra thông số video và cache...',
    statusText: 'Đang kiểm tra thông số video và cache...',
    speedText: '',
    videoPath,
    inputFileName: path.basename(videoPath),
    outputPath: null,
    outputFileName: '',
    outputSrtPath: null,
    totalBytes: 0,
    videoInfo: null,
    reusedExistingFile: false,
    inPlaceUpdated: false,
    error: null,
    createdAt: Date.now(),
    finishedAt: null
  };
  Object.defineProperty(job, 'procs', { value: new Set(), enumerable: false, writable: true });
  Object.defineProperty(job, 'abortCtrl', { value: abortCtrl, enumerable: false, writable: true });
  activeExportJobs.set(jobId, job);

  const trackProc = (p) => {
    if (p) {
      job.procs.add(p);
      p.on('close', () => job.procs.delete(p));
    }
  };
  const isCancelled = () => job.status === 'cancelled' || abortCtrl.signal.aborted;

  (async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `cn_sub_export_${jobId}_`));
    let partVideoPath = null;
    try {
      const resolvedVideoPath = path.resolve(String(videoPath));
      const { meta, metaPath } = readDubbingSidecarMeta(resolvedVideoPath);
      const isDubbed = Boolean(meta) || /[\\/]Dubbed[\\/]|_Dubbed_/i.test(resolvedVideoPath);
      const canonicalSourcePath =
        meta && meta.sourceVideo && fs.existsSync(meta.sourceVideo)
          ? path.resolve(meta.sourceVideo)
          : resolvedVideoPath;
      const cleanVideoSource =
        meta && meta.hasSubBlurBurned && meta.sourceVideo && fs.existsSync(meta.sourceVideo)
          ? path.resolve(meta.sourceVideo)
          : resolvedVideoPath;

      const info = await probeVideoDetails(resolvedVideoPath);
      if (!info.ok) {
        throw new Error(info.error || 'File video nguồn không hợp lệ hoặc không đọc được.');
      }
      job.videoInfo = info;

      const cleanRegions = sanitizeBlurRegions(blurRegions, info.duration);
      const cleanStyle = sanitizeSubtitleStyle({
        ...subtitleStyle,
        enabled: burnSubtitles !== false && subtitleStyle?.enabled !== false
      });
      const cleanSegs = deduplicateAndCleanSegments(segments);
      const exportSig = computeExportSignature({
        videoPath: resolvedVideoPath,
        sourceVideoPath: canonicalSourcePath,
        cleanRegions,
        cleanSegs,
        cleanStyle,
        burnSubtitles
      });

      // Xác định đường dẫn file đích:
      // - Nếu có outputPath chỉ định: dùng outputPath.
      // - Nếu là video đã lồng tiếng và inPlaceForDubbed = true: hoàn thiện trực tiếp vào chính file lồng tiếng (không đẻ thêm file trung gian).
      // - Nếu là tệp tải riêng: lưu vào Subtitled/<name>_SubBlur.mp4 (tên ổn định, không sinh hàng loạt hậu tố ngẫu nhiên).
      const parsedIn = path.parse(resolvedVideoPath);
      let finalOutPath;
      let targetFolder;
      if (outputPath && String(outputPath).trim()) {
        finalOutPath = path.resolve(String(outputPath).trim());
        targetFolder = path.dirname(finalOutPath);
        fs.mkdirSync(targetFolder, { recursive: true });
      } else if (isDubbed && inPlaceForDubbed !== false && !outputDir && !outputFileName) {
        finalOutPath = resolvedVideoPath;
        targetFolder = parsedIn.dir;
        job.inPlaceUpdated = true;
      } else {
        targetFolder = outputDir ? path.resolve(outputDir) : path.join(parsedIn.dir, 'Subtitled');
        fs.mkdirSync(targetFolder, { recursive: true });
        const safeBase = String(outputFileName || parsedIn.name)
          .replace(/\.mp4$/i, '')
          .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
          .slice(0, 110);
        const suffix = outputFileName ? '' : '_SubBlur';
        finalOutPath = path.join(targetFolder, `${safeBase}${suffix}.mp4`);
      }

      // Kiểm tra xem đã có file hoàn thành hợp lệ với cùng chữ ký dữ liệu chưa (Mục 4: Nếu file đã tạo và hoàn thành hợp lệ -> sử dụng lại)
      if (reuseIfCompleted !== false && !forceReExport) {
        let prevSig = '';
        let prevOut = '';
        try {
          const pFile = getProjectContextCacheFile(resolvedVideoPath);
          if (fs.existsSync(pFile)) {
            const pc = JSON.parse(fs.readFileSync(pFile, 'utf8'));
            prevSig = pc?.exportSignature || '';
            prevOut = pc?.exportedVideoPath || '';
          }
        } catch (_) {}
        if (!prevSig && meta && meta.exportSignature) {
          prevSig = meta.exportSignature;
          prevOut = resolvedVideoPath;
        }
        const candReuse = prevOut && fs.existsSync(prevOut) ? prevOut : fs.existsSync(finalOutPath) ? finalOutPath : '';
        if (prevSig === exportSig && candReuse && fs.existsSync(candReuse)) {
          const verifyExisting = await verifyPlayableOutputVideo(candReuse, info.hasAudio);
          if (verifyExisting.ok) {
            job.outputPath = candReuse;
            job.outputFileName = path.basename(candReuse);
            job.totalBytes = fs.statSync(candReuse).size;
            job.reusedExistingFile = true;
            job.progress = 100;
            job.status = 'completed';
            job.finishedAt = Date.now();
            job.step = 'Đã tái sử dụng file video hoàn chỉnh có sẵn (không cần render lại)!';
            job.statusText = job.step;
            return;
          }
        }
      }

      // Dọn các file tạm .part_ bị bỏ dở từ phiên lỗi trước (nếu có) trước khi render mới
      try {
        for (const f of fs.readdirSync(targetFolder)) {
          if (f.startsWith('.part_') && f.endsWith('.mp4')) {
            try {
              fs.unlinkSync(path.join(targetFolder, f));
            } catch (_) {}
          }
        }
      } catch (_) {}

      // Bước 1: Nếu có vùng blur bật Optical Flow nhưng chưa có keyframes, tự động tính Optical Flow trước khi render
      const regionsNeedingTrack = cleanRegions.filter(
        (r) => r.enabled && r.trackMoving && (!Array.isArray(r.keyframes) || r.keyframes.length < 2)
      );
      if (regionsNeedingTrack.length > 0) {
        for (let i = 0; i < regionsNeedingTrack.length; i++) {
          if (isCancelled()) return;
          const r = regionsNeedingTrack[i];
          job.step = `Đang phân tích chuyển động Optical Flow cho "${r.name}" (${i + 1}/${regionsNeedingTrack.length})...`;
          job.statusText = job.step;
          const trk = await trackBlurRegionOpticalFlow({
            videoPath: cleanVideoSource,
            region: r,
            fps: 8.0,
            trackProc,
            onProgress: (pos, total) => {
              const frac = total > 0 ? Math.min(1, pos / total) : 0;
              job.progress = 2 + Math.round(((i + frac) / regionsNeedingTrack.length) * 12);
            }
          });
          r.keyframes = trk.keyframes || [];
        }
      }

      if (isCancelled()) return;

      partVideoPath = path.join(targetFolder, `.part_${jobId}.mp4`);

      // Bước 3: Tạo file phụ đề ASS trong tempDir nếu có phụ đề
      let assFileName = null;
      if (cleanStyle.enabled && cleanSegs.length > 0) {
        assFileName = 'subtitles.ass';
        const assContent = generateAssContent(cleanSegs, cleanStyle, info.width, info.height);
        fs.writeFileSync(path.join(tempDir, assFileName), assContent, 'utf8');
      }

      const fg = buildBlurAndSubtitleFilterGraph({
        blurRegions: cleanRegions,
        videoWidth: info.width,
        videoHeight: info.height,
        totalDuration: info.duration,
        assFileName
      });

      job.progress = 15;
      job.step = 'Đang render video (Smart Blur + Phụ đề)...';
      job.statusText = job.step;

      const useSeparateCleanVideo = cleanVideoSource !== resolvedVideoPath && fs.existsSync(cleanVideoSource);
      const ffArgs = ['-hide_banner', '-y', '-i', cleanVideoSource];
      if (useSeparateCleanVideo) {
        ffArgs.push('-i', resolvedVideoPath);
      }

      if (fg) {
        ffArgs.push('-filter_complex', fg.filterComplex, '-map', fg.outputPad);
        // BẮT BUỘC: Khi sử dụng video filters, phải encode lại bằng libx264, tuyệt đối không dùng -c:v copy
        ffArgs.push(
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          '-pix_fmt',
          'yuv420p',
          '-r',
          String(info.fps || 25)
        );
      } else {
        ffArgs.push('-map', '0:v:0', '-c:v', 'copy');
      }

      if (info.hasAudio) {
        // Giữ nguyên âm thanh lồng tiếng / âm thanh gốc (copy nếu đã là AAC/MP3 hợp lệ trong MP4)
        const audioInputIdx = useSeparateCleanVideo ? '1:a:0?' : '0:a:0?';
        const canCopyAudio = ['aac', 'mp3'].includes(info.acodec);
        ffArgs.push('-map', audioInputIdx, '-c:a', canCopyAudio ? 'copy' : 'aac');
        if (!canCopyAudio) ffArgs.push('-b:a', '192k');
      }

      ffArgs.push('-movflags', '+faststart', partVideoPath);

      await new Promise((resolve, reject) => {
        const proc = spawn(getFfmpegBin(), ffArgs, {
          cwd: tempDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });
        trackProc(proc);

        let stderrTail = '';
        proc.stderr.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          stderrTail = (stderrTail + text).slice(-3000);
          const mTime = text.match(/time=\s*(\d{2}):(\d{2}):(\d{2}\.\d+)/);
          const mSpeed = text.match(/speed=\s*([\d.]+x)/);
          if (mSpeed) job.speedText = mSpeed[1];
          if (mTime && info.duration > 0) {
            const curSec = parseInt(mTime[1], 10) * 3600 + parseInt(mTime[2], 10) * 60 + parseFloat(mTime[3]);
            const ratio = Math.max(0, Math.min(1, curSec / info.duration));
            job.progress = Math.min(95, 15 + Math.round(ratio * 80));
            job.step = `Đang render video: ${Math.round(ratio * 100)}% (${curSec.toFixed(1)}s / ${info.duration.toFixed(1)}s)${job.speedText ? ` • ${job.speedText}` : ''}`;
            job.statusText = job.step;
          }
        });

        proc.on('error', (err) => reject(new Error(`Không chạy được FFmpeg: ${err.message}`)));
        proc.on('close', (code) => {
          if (isCancelled()) return resolve();
          if (code === 0 && fs.existsSync(partVideoPath) && fs.statSync(partVideoPath).size > 1024) {
            resolve();
          } else {
            reject(new Error(`Render video thất bại (mã ${code}): ${stderrTail.slice(-350).trim()}`));
          }
        });
      });

      if (isCancelled()) return;

      job.progress = 96;
      job.step = 'Đang xác minh chất lượng video đầu ra...';
      job.statusText = job.step;

      const verify = await verifyPlayableOutputVideo(partVideoPath, info.hasAudio);
      if (!verify.ok) {
        throw new Error(verify.reason || 'File video xuất ra không vượt qua bước kiểm tra media.');
      }
      const outInfo = await probeVideoDetails(partVideoPath);
      if (outInfo.ok && Math.abs(outInfo.duration - info.duration) > 0.6) {
        throw new Error(`Thời lượng video xuất ra (${outInfo.duration}s) bị lệch so với video gốc (${info.duration}s).`);
      }

      fs.renameSync(partVideoPath, finalOutPath);
      partVideoPath = null;

      if (exportSrtSidecar && cleanSegs.length > 0) {
        const srtOut = finalOutPath.replace(/\.mp4$/i, '.srt');
        exportSubtitleFile({
          outputPath: srtOut,
          format: 'srt',
          textMode: cleanStyle.textMode,
          segments: cleanSegs,
          subtitleStyle: cleanStyle,
          videoWidth: info.width,
          videoHeight: info.height
        });
        job.outputSrtPath = srtOut;
      }

      if (meta && metaPath) {
        try {
          meta.hasSubBlurBurned = Boolean(fg);
          meta.exportSignature = exportSig;
          meta.ocrRegions = cleanRegions;
          meta.segments = cleanSegs;
          meta.subtitleStyle = cleanStyle;
          meta.updatedAt = new Date().toISOString();
          fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
        } catch (_) {}
      }

      saveVideoProjectContext({
        videoPath: resolvedVideoPath,
        sourceVideoPath: cleanVideoSource,
        blurRegions: cleanRegions,
        segments: cleanSegs,
        subtitleStyle: cleanStyle,
        exportedVideoPath: finalOutPath,
        exportSignature: exportSig
      });

      job.outputPath = finalOutPath;
      job.outputFileName = path.basename(finalOutPath);
      job.totalBytes = fs.statSync(finalOutPath).size;
      job.progress = 100;
      job.status = 'completed';
      job.finishedAt = Date.now();
      job.step = `Hoàn tất xuất video (${((job.finishedAt - job.createdAt) / 1000).toFixed(1)}s)!`;
      job.statusText = job.step;
    } catch (err) {
      if (!isCancelled()) {
        job.status = 'error';
        job.finishedAt = Date.now();
        job.error = err.message || 'Lỗi không xác định khi xuất video.';
        job.step = `Lỗi: ${job.error}`;
        job.statusText = job.step;
      }
    } finally {
      if (partVideoPath && fs.existsSync(partVideoPath)) {
        try {
          fs.unlinkSync(partVideoPath);
        } catch (_) {}
      }
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (_) {}
    }
  })();

  return job;
}

function getExportVideoJob(jobId) {
  return serializeExportJob(activeExportJobs.get(jobId));
}

function getAllExportVideoJobs() {
  return Array.from(activeExportJobs.values())
    .map(serializeExportJob)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function cancelExportVideoJob(jobId) {
  const job = activeExportJobs.get(jobId);
  if (!job) {
    return { success: false, cancelled: false, error: 'Không tìm thấy tác vụ xuất video.' };
  }
  if (job.status !== 'running') {
    return { success: false, cancelled: false, error: 'Tác vụ đã kết thúc.' };
  }
  job.status = 'cancelled';
  job.finishedAt = Date.now();
  job.step = 'Đã hủy xuất video và dọn sạch file tạm.';
  job.statusText = job.step;
  try {
    job.abortCtrl.abort();
  } catch (_) {}
  for (const p of job.procs) {
    try {
      p.kill('SIGKILL');
    } catch (_) {}
  }
  job.procs.clear();
  return { success: true, cancelled: true, job: serializeExportJob(job) };
}

module.exports = {
  SUPPORTED_SUBTITLE_FONTS,
  DEFAULT_SUBTITLE_STYLE,
  PREVIEW_CACHE_DIR,
  probeVideoDetails,
  sanitizeBlurRegions,
  sanitizeSubtitleStyle,
  wrapSubtitleText,
  getSegmentDisplayLines,
  generateAssContent,
  buildBlurAndSubtitleFilterGraph,
  detectBlurRegionsWithOcr,
  trackBlurRegionOpticalFlow,
  renderPreviewClip,
  exportSubtitleFile,
  registerUploadedEditorVideo,
  getEligibleSubtitleEditorVideos,
  reconcileSegmentsWithOcr,
  loadVideoProjectContext,
  saveVideoProjectContext,
  startExportVideoJob,
  getExportVideoJob,
  getAllExportVideoJobs,
  cancelExportVideoJob
};
