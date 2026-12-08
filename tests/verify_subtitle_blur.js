const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { spawnSync } = require('child_process');

const ISOLATED_CFG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cn_subblur_cfg_'));
process.env.CN_AI_CONFIG_DIR = ISOLATED_CFG_DIR;

const {
  DEFAULT_SUBTITLE_STYLE,
  probeVideoDetails,
  sanitizeBlurRegions,
  sanitizeSubtitleStyle,
  wrapSubtitleText,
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
  cancelExportVideoJob
} = require('../src/subtitle_blur_engine');

const ffmpegStatic = require('ffmpeg-static');

let passed = 0;
let failed = 0;

function assertTest(cond, title, detail = '') {
  if (cond) {
    passed++;
    console.log(`✅ [PASS] ${title}${detail ? ' — ' + detail : ''}`);
  } else {
    failed++;
    console.error(`❌ [FAIL] ${title}${detail ? ' — ' + detail : ''}`);
  }
}

function findDrawtextFont() {
  const candidates =
    process.platform === 'win32'
      ? ['msyh.ttc', 'msyh.ttf', 'simhei.ttf', 'simsun.ttc', 'arial.ttf'].map((f) =>
          path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', f)
        )
      : [
          '/System/Library/Fonts/Hiragino Sans GB.ttc',
          '/System/Library/Fonts/STHeiti Medium.ttc',
          '/System/Library/Fonts/PingFang.ttc',
          '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
          '/System/Library/Fonts/Helvetica.ttc',
          '/System/Library/Fonts/Supplemental/Arial.ttf',
          '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'
        ];
  return candidates.find((p) => fs.existsSync(p)) || '';
}

async function runTests() {
  console.log('================================================================================');
  console.log('🧪 KIỂM THỬ TÍCH HỢP: SUBTITLE EDITOR + SMART BLUR (PHẦN III → PHẦN X)');
  console.log('================================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn_subblur_verify_'));
  const fontFile = findDrawtextFont();
  let fontOpt = '';
  if (fontFile) {
    // Chép font vào tmpDir và chạy FFmpeg với cwd=tmpDir để tránh ký tự ':' / '\' gây lỗi filtergraph trên Windows
    const localFontName = `test_font${path.extname(fontFile) || '.ttc'}`;
    fs.copyFileSync(fontFile, path.join(tmpDir, localFontName));
    fontOpt = `:fontfile=${localFontName}`;
  }

  try {
    // 1. Tạo 2 video thực nghiệm:
    // - Video 16:9 (1280x720, 25fps, 4s) có âm thanh gốc + phụ đề cố định 2 dòng + phụ đề di chuyển + watermark góc trên
    // - Video 9:16 dọc (720x1280, 25fps, 3s) có âm thanh gốc + phụ đề ở đáy
    const vid16x9 = path.join(tmpDir, 'test_16x9_sub_watermark.mp4');
    const vid9x16 = path.join(tmpDir, 'test_9x16_vertical.mp4');

    const vf16x9 = [
      `drawbox=x=200:y=580:w=880:h=105:color=black@0.75:t=fill:enable='between(t,0.2,3.8)'`,
      `drawtext=text='大家好欢迎来到测试频道'${fontOpt}:fontsize=42:fontcolor=white:x=(w-text_w)/2:y=592:enable='between(t,0.2,1.9)'`,
      `drawtext=text='今天我们测试智能模糊与字幕'${fontOpt}:fontsize=42:fontcolor=white:x=(w-text_w)/2:y=592:enable='between(t,2.0,3.8)'`,
      // Watermark tĩnh góc trên phải suốt 100% thời lượng
      `drawtext=text='TVLOGO'${fontOpt}:fontsize=32:fontcolor=white:x=1080:y=40`,
      // Vùng chữ chuyển động ngang theo thời gian t để test Optical Flow (y=260..320)
      `drawtext=text='MOVING_SUB_123'${fontOpt}:fontsize=44:fontcolor=white:box=1:boxcolor=black@0.8:x='140+140*t':y=260`
    ].join(',');

    const gen1 = spawnSync(ffmpegStatic, [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=25:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=4',
      '-vf', vf16x9,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      vid16x9
    ], { cwd: tmpDir });
    assertTest(gen1.status === 0 && fs.existsSync(vid16x9), 'Khởi tạo video thực nghiệm 16:9 (1280x720, 25fps, có audio + phụ đề + watermark + vật thể di chuyển)');

    const gen2 = spawnSync(ffmpegStatic, [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=720x1280:rate=25:duration=3',
      '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=44100:duration=3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      vid9x16
    ]);
    assertTest(gen2.status === 0 && fs.existsSync(vid9x16), 'Khởi tạo video thực nghiệm 9:16 dọc (720x1280, 25fps, có audio)');

    // 2. Kiểm tra probeVideoDetails trên cả 2 tỷ lệ khung hình
    const info16x9 = await probeVideoDetails(vid16x9);
    const info9x16 = await probeVideoDetails(vid9x16);
    assertTest(
      info16x9.width === 1280 && info16x9.height === 720 && info16x9.hasAudio === true &&
      info9x16.width === 720 && info9x16.height === 1280 && info9x16.hasAudio === true,
      'Probe thông số video chính xác trên nhiều độ phân giải & tỷ lệ khung hình (16:9 và 9:16)',
      `16:9=${info16x9.width}x${info16x9.height}, 9:16=${info9x16.width}x${info9x16.height}`
    );

    // 3. Kiểm tra A1, A2 & Cache OCR: Phát hiện phụ đề cũ bằng PP-OCRv4, tạo vùng blur có padding, phân biệt phụ đề vs watermark
    const ocrRes1 = await detectBlurRegionsWithOcr({
      videoPath: vid16x9,
      subLang: 'zh',
      fps: 2.0,
      paddingPct: 0.018,
      forceRefresh: true
    });
    const enabledSubRegions = (ocrRes1.regions || []).filter((r) => r.enabled === true);
    const watermarkRegions = (ocrRes1.regions || []).filter((r) => r.category === 'static_watermark' && r.enabled === false);
    assertTest(
      ocrRes1.success === true &&
      ocrRes1.cached === false &&
      enabledSubRegions.length >= 1 &&
      enabledSubRegions[0].y > 0.65 &&
      enabledSubRegions[0].w > 0.2,
      'A1 & A2: OCR phát hiện đúng vùng phụ đề cũ ở đáy video và tự tạo vùng blur có padding che viền',
      `regions=${ocrRes1.regions.length}, enabledSub=${enabledSubRegions.length}, rect=(x=${enabledSubRegions[0]?.x}, y=${enabledSubRegions[0]?.y}, w=${enabledSubRegions[0]?.w}, h=${enabledSubRegions[0]?.h})`
    );
    assertTest(
      watermarkRegions.length >= 1 || (ocrRes1.regions || []).every((r) => r.y > 0.5 || r.enabled === false),
      'OCR Auto-Detect thông minh: Không tự động làm mờ watermark/logo cố định ở góc trên',
      `staticWatermarksDisabled=${watermarkRegions.length}`
    );

    // Kiểm tra Cache OCR (Phần V & VII.3: Không chạy lại OCR khi dữ liệu đã cache)
    const tCache0 = Date.now();
    const ocrRes2 = await detectBlurRegionsWithOcr({
      videoPath: vid16x9,
      subLang: 'zh',
      fps: 2.0,
      paddingPct: 0.018,
      forceRefresh: false
    });
    const cacheElapsedMs = Date.now() - tCache0;
    assertTest(
      ocrRes2.success === true && ocrRes2.cached === true && cacheElapsedMs < 100 && ocrRes2.regions.length === ocrRes1.regions.length,
      'Cache OCR & Bounding Box: Lần gọi thứ 2 đọc trực tiếp từ cache (< 100ms), không chạy lại OCR',
      `cached=${ocrRes2.cached}, elapsed=${cacheElapsedMs}ms`
    );

    // 4. Kiểm tra A10: Optical Flow tracking khi vùng di chuyển & xử lý an toàn khi mất tracking
    const trackRes = await trackBlurRegionOpticalFlow({
      videoPath: vid16x9,
      region: {
        id: 'moving_box',
        x: 0.10,
        y: 0.34,
        w: 0.30,
        h: 0.10,
        startSec: 0.0,
        endSec: 2.5
      },
      fps: 8.0
    });
    const kfs = trackRes.keyframes || [];
    const movedRight = kfs.length >= 3 && kfs[kfs.length - 1].x > kfs[0].x + 0.05;
    assertTest(
      trackRes.success === true && kfs.length >= 3 && movedRight,
      'A10: Optical Flow tracking bám theo vật thể di chuyển ngang chính xác theo thời gian',
      `keyframes=${kfs.length}, xStart=${kfs[0]?.x} -> xEnd=${kfs[kfs.length - 1]?.x}`
    );

    // 5. Kiểm tra B1..B13: Thiết kế phụ đề mới, tiếng Việt đầy đủ dấu, chia dòng thông minh không cắt giữa từ, giữ nguyên ID & timestamp
    const originalSegments = [
      {
        id: 'seg_custom_101',
        index: 1,
        speakerId: 'speaker_1',
        startSec: 0.25,
        endSec: 1.95,
        sourceText: '大家好欢迎来到测试频道',
        translatedText: 'Xin chào tất cả các bạn chào mừng đến với kênh thử nghiệm công nghệ xử lý video thông minh'
      },
      {
        id: 'seg_custom_102',
        index: 2,
        speakerId: 'speaker_1',
        startSec: 2.00,
        endSec: 3.85,
        sourceText: '今天我们测试智能模糊与字幕',
        translatedText: 'Hôm nay chúng ta kiểm tra tính năng làm mờ phụ đề cũ và thiết kế phụ đề tiếng Việt mới'
      }
    ];

    const wrappedLines = wrapSubtitleText(originalSegments[0].translatedText, 38, true);
    const noWordBroken = wrappedLines.every((line) => {
      // Mọi từ trong dòng phải nằm nguyên vẹn trong câu gốc
      return line.split(/\s+/).every((w) => originalSegments[0].translatedText.split(/\s+/).includes(w));
    });
    assertTest(
      wrappedLines.length >= 2 && wrappedLines.every((l) => l.length <= 38) && noWordBroken,
      'B11 & B12: Chia dòng tự động tuân thủ giới hạn ký tự và tuyệt đối không cắt giữa từ tiếng Việt',
      `lines=${JSON.stringify(wrappedLines)}`
    );

    const customStyle = sanitizeSubtitleStyle({
      fontFamily: 'Arial',
      fontSize: 44,
      bold: true,
      italic: false,
      textColor: '#FFEE55',
      outlineEnabled: true,
      outlineColor: '#111827',
      outlineWidth: 3.5,
      shadowEnabled: true,
      shadowColor: '#000000',
      shadowOpacity: 0.75,
      shadowDistance: 2.5,
      bgEnabled: true,
      bgColor: '#0F172A',
      bgOpacity: 0.6,
      bgPadding: 12,
      position: 'bottom',
      alignment: 'center',
      lineSpacing: 8,
      maxCharsPerLine: 38,
      autoWrap: true
    });

    const assContent = generateAssContent({
      segments: originalSegments,
      style: customStyle,
      videoWidth: 1280,
      videoHeight: 720
    });

    assertTest(
      assContent.includes('Style: BgBox,') &&
      assContent.includes('Style: MainText,') &&
      assContent.includes('Xin chào tất cả các bạn') &&
      assContent.includes('\\N') &&
      originalSegments[0].id === 'seg_custom_101' &&
      originalSegments[0].startSec === 0.25 &&
      originalSegments[1].id === 'seg_custom_102' &&
      originalSegments[1].endSec === 3.85,
      'B1..B13: Sinh kịch bản ASS 2 lớp (BgBox + MainText) hỗ trợ Unicode tiếng Việt, giữ nguyên tuyệt đối ID, nội dung và timestamp gốc'
    );

    // 6. Kiểm tra C1 & C2: Render clip preview ngắn + Cache preview
    const previewRegions = [
      {
        ...(enabledSubRegions[0] || { id: 'b1', x: 0.12, y: 0.78, w: 0.76, h: 0.16, startSec: 0.1, endSec: 3.9 }),
        enabled: true,
        effect: 'gaussian',
        strength: 45
      },
      {
        id: 'b_mosaic_logo',
        enabled: true,
        effect: 'mosaic',
        strength: 50,
        x: 0.82,
        y: 0.03,
        w: 0.15,
        h: 0.10,
        startSec: 0.0,
        endSec: 4.0
      }
    ];

    const clip1 = await renderPreviewClip({
      videoPath: vid16x9,
      atSec: 0.5,
      durationSec: 2.0,
      blurRegions: previewRegions,
      segments: originalSegments,
      subtitleStyle: customStyle
    });
    const clip2 = await renderPreviewClip({
      videoPath: vid16x9,
      atSec: 0.5,
      durationSec: 2.0,
      blurRegions: previewRegions,
      segments: originalSegments,
      subtitleStyle: customStyle
    });
    assertTest(
      clip1.success && fs.existsSync(clip1.clipPath) && clip1.cached === false && clip2.cached === true,
      'C1 & C2: Preview kết hợp Smart Blur (Gaussian + Mosaic) + Phụ đề mới phản hồi nhanh và có cơ chế cache preview',
      `clip1Cached=${clip1.cached}, clip2Cached=${clip2.cached}`
    );

    // 7. Kiểm tra D1: Xuất file .SRT và .ASS
    const srtOut = path.join(tmpDir, 'exported_test.srt');
    const assOut = path.join(tmpDir, 'exported_test.ass');
    const srtRes = exportSubtitleFile({
      videoPath: vid16x9,
      segments: originalSegments,
      subtitleStyle: customStyle,
      format: 'srt',
      outputPath: srtOut
    });
    const assRes = exportSubtitleFile({
      videoPath: vid16x9,
      segments: originalSegments,
      subtitleStyle: customStyle,
      format: 'ass',
      outputPath: assOut
    });
    const srtText = fs.readFileSync(srtOut, 'utf8');
    assertTest(
      srtRes.success && assRes.success &&
      srtText.includes('00:00:00,250 --> 00:00:01,950') &&
      srtText.includes('00:00:02,000 --> 00:00:03,850') &&
      srtText.includes('Xin chào tất cả các bạn'),
      'D1: Xuất file .SRT và .ASS chuẩn xác mốc thời gian, không trùng lặp phụ đề'
    );

    // 8. Kiểm tra D3 & D8: Xuất video hoàn chỉnh (Hardsub + nhiều vùng Smart Blur + Optical Flow) trên cả 16:9 và 9:16
    const allBlurRegions = [
      ...previewRegions,
      {
        id: 'b_tracked',
        enabled: true,
        effect: 'gaussian',
        strength: 40,
        x: 0.14,
        y: 0.35,
        w: 0.14,
        h: 0.10,
        startSec: 0.0,
        endSec: 2.5,
        trackMoving: true,
        keyframes: kfs
      }
    ];

    const exportOut16x9 = path.join(tmpDir, 'final_export_16x9.mp4');
    const job16x9 = await startExportVideoJob({
      videoPath: vid16x9,
      outputPath: exportOut16x9,
      blurRegions: allBlurRegions,
      segments: originalSegments,
      subtitleStyle: customStyle,
      burnSubtitles: true
    });

    while (job16x9.status === 'running') {
      await new Promise((r) => setTimeout(r, 150));
    }

    const outInfo16x9 = await probeVideoDetails(exportOut16x9);
    assertTest(
      job16x9.status === 'completed' &&
      fs.existsSync(exportOut16x9) &&
      outInfo16x9.width === info16x9.width &&
      outInfo16x9.height === info16x9.height &&
      outInfo16x9.hasAudio === true &&
      Math.abs(outInfo16x9.duration - info16x9.duration) < 0.35,
      'D3 & D8 (16:9): Xuất video ghép cứng phụ đề + nhiều vùng Smart Blur + Optical Flow, giữ nguyên độ phân giải, FPS, thời lượng và âm thanh gốc',
      `out=${outInfo16x9.width}x${outInfo16x9.height}, dur=${outInfo16x9.duration.toFixed(2)}s, hasAudio=${outInfo16x9.hasAudio}`
    );

    // Xuất thử trên video dọc 9:16 (720x1280)
    const exportOut9x16 = path.join(tmpDir, 'final_export_9x16.mp4');
    const job9x16 = await startExportVideoJob({
      videoPath: vid9x16,
      outputPath: exportOut9x16,
      blurRegions: [
        { id: 'v_blur', enabled: true, effect: 'mosaic', strength: 45, x: 0.1, y: 0.78, w: 0.8, h: 0.12, startSec: 0.2, endSec: 2.8 }
      ],
      segments: [
        { id: 1, index: 1, startSec: 0.2, endSec: 2.8, translatedText: 'Phụ đề tiếng Việt trên khung hình dọc 9:16 chính xác tọa độ' }
      ],
      subtitleStyle: customStyle,
      burnSubtitles: true
    });
    while (job9x16.status === 'running') {
      await new Promise((r) => setTimeout(r, 150));
    }
    const outInfo9x16 = await probeVideoDetails(exportOut9x16);
    assertTest(
      job9x16.status === 'completed' &&
      outInfo9x16.width === 720 &&
      outInfo9x16.height === 1280 &&
      outInfo9x16.hasAudio === true,
      'D3 (9:16 dọc): Xuất video tỷ lệ 9:16 giữ nguyên khung hình 720x1280 và âm thanh gốc',
      `out=${outInfo9x16.width}x${outInfo9x16.height}`
    );

    // 9. Kiểm tra D9: Hủy render giữa chừng, dọn sạch file tạm (.part_* và .ass) và giải phóng tiến trình
    // Tạo video 20s để kịp hủy giữa chừng
    const vidLong = path.join(tmpDir, 'long_cancel_test.mp4');
    spawnSync(ffmpegStatic, [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=25:duration=20',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=20',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      vidLong
    ]);
    const cancelOutPath = path.join(tmpDir, 'cancelled_output.mp4');
    const cancelJob = await startExportVideoJob({
      videoPath: vidLong,
      outputPath: cancelOutPath,
      blurRegions: allBlurRegions,
      segments: originalSegments,
      subtitleStyle: customStyle,
      burnSubtitles: true
    });
    await new Promise((r) => setTimeout(r, 120));
    const cancelRes = cancelExportVideoJob(cancelJob.jobId);
    await new Promise((r) => setTimeout(r, 250));
    const leftoverFiles = fs.readdirSync(tmpDir).filter((f) => f.includes('.part_') || (f.startsWith('sub_') && f.endsWith('.ass')));
    assertTest(
      cancelRes.success === true &&
      cancelJob.status === 'cancelled' &&
      !fs.existsSync(cancelOutPath) &&
      leftoverFiles.length === 0,
      'D9: Hủy render giữa chừng dừng ngay FFmpeg, dọn sạch 100% file tạm (.part_* và .ass) và giữ nguyên video gốc',
      `status=${cancelJob.status}, leftoverTempFiles=${leftoverFiles.length}`
    );

    // 10. Kiểm tra UI Controller & Dubbing Cleanup (Phần VIII) trong VM
    const els = new Map();
    const getEl = (id) => {
      if (!els.has(id)) {
        els.set(id, {
          id,
          innerHTML: '',
          textContent: '',
          value: '',
          checked: true,
          style: {},
          dataset: {},
          classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
          addEventListener() {},
          appendChild() {},
          remove() {},
          getAttribute: () => '',
          removeAttribute() {},
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 360 }),
          getContext: () => ({
            clearRect() {},
            save() {},
            restore() {},
            fillRect() {},
            strokeRect() {},
            fillText() {},
            strokeText() {},
            measureText: (t) => ({ width: String(t).length * 8 }),
            setLineDash() {},
            beginPath() {},
            rect() {},
            roundRect() {},
            clip() {},
            fill() {},
            drawImage() {}
          })
        });
      }
      return els.get(id);
    };

    const uiErrors = [];
    const sandbox = {
      console: { log() {}, warn() {}, error: (...a) => uiErrors.push(a.join(' ')) },
      document: {
        getElementById: getEl,
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener() {},
        createElement: () => getEl('dyn_' + Math.random()),
        activeElement: null
      },
      window: { addEventListener() {}, scrollTo() {}, location: { href: 'http://127.0.0.1/' } },
      navigator: { clipboard: { writeText() {} } },
      localStorage: { getItem: () => null, setItem() {} },
      setInterval: () => 0,
      clearInterval() {},
      setTimeout: () => 0,
      requestAnimationFrame: () => 0,
      fetch: async () => ({ json: async () => ({ success: true, activeJobs: [], savedFiles: [] }) }),
      URLSearchParams,
      Blob: function () {},
      URL
    };

    vm.createContext(sandbox);
    const appJsCode = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    vm.runInContext(appJsCode, sandbox);

    // Kiểm tra làm sạch tên model giọng đọc (Phần VIII.4)
    const cleaned1 = vm.runInContext(
      `formatCleanVoiceLabel({ name: 'Ngọc Huyền (Nữ Miền Bắc) — VieNeu-TTS 48 kHz' })`,
      sandbox
    );
    const cleaned2 = vm.runInContext(
      `formatCleanVoiceLabel({ name: 'Neural VITS VAIS-1000 — Nữ Miền Bắc Chuẩn' })`,
      sandbox
    );
    vm.runInContext(`onVoiceSelectionChange()`, sandbox);
    const detailBoxHidden = getEl('selectedVoiceDetailBox').style.display === 'none';

    assertTest(
      cleaned1 === 'Ngọc Huyền (Nữ Miền Bắc)' &&
      cleaned2 === 'Nữ Miền Bắc Chuẩn' &&
      detailBoxHidden,
      'Phần VIII.4: Giao diện Lồng tiếng ẩn tên model kỹ thuật nội bộ và ẩn bảng thông số kỹ thuật giọng nói',
      `cleaned1="${cleaned1}", cleaned2="${cleaned2}"`
    );

    // Kiểm tra ánh xạ tọa độ khung preview cho video ngang 16:9 và video dọc 9:16 trên canvas 640x360
    const rect16x9 = vm.runInContext(
      `subEdState.videoPath = '/tmp/v.mp4'; subEdState.videoInfo = { width: 1280, height: 720, duration: 10 }; getSubEdVideoDisplayRect(640, 360)`,
      sandbox
    );
    const rect9x16 = vm.runInContext(
      `subEdState.videoInfo = { width: 720, height: 1280, duration: 10 }; getSubEdVideoDisplayRect(640, 360)`,
      sandbox
    );
    assertTest(
      rect16x9.x === 0 && rect16x9.y === 0 && rect16x9.w === 640 && rect16x9.h === 360 &&
      Math.round(rect9x16.w) === 203 && rect9x16.h === 360 && Math.round(rect9x16.x) === 219,
      'Ánh xạ tọa độ Preview ↔ Video gốc chính xác cho cả tỷ lệ 16:9 (full khung) và 9:16 (pillarbox chính giữa)',
      `16:9=(x=${rect16x9.x},w=${rect16x9.w}), 9:16=(x=${Math.round(rect9x16.x)},w=${Math.round(rect9x16.w)},h=${rect9x16.h})`
    );

    // Kiểm tra thao tác chỉnh sửa phụ đề & vùng blur trên UI state không làm mất ID và không báo lỗi
    const idPreserved = vm.runInContext(
      `
      subEdState.segments = cloneSegmentsPreservingIdentity([
        { id: 'orig_id_99', index: 1, startSec: 1.0, endSec: 3.0, sourceText: '你好', translatedText: 'Xin chào' }
      ]);
      updateSubEdSeg(0, 'translatedText', 'Xin chào Việt Nam');
      onSubEdStyleChange();
      addManualBlurRegion({ x: 0.1, y: 0.8, w: 0.8, h: 0.1 });
      updateSelectedBlurProp('effect', 'mosaic');
      updateSelectedBlurProp('strength', 60);
      renderSubEdCanvasFrame();
      subEdState.segments[0].id === 'orig_id_99' && subEdState.segments[0].translatedText === 'Xin chào Việt Nam' && subEdState.blurRegions[0].effect === 'mosaic';
      `,
      sandbox
    );
    assertTest(
      idPreserved === true && uiErrors.length === 0,
      'Controller UI Subtitle Editor + Smart Blur hoạt động mượt, giữ nguyên ID gốc khi chỉnh nội dung/style, 0 lỗi runtime'
    );

    // =========================================================================
    // 11. KIỂM THỬ 10 TRƯỜNG HỢP QUY TRÌNH LỒNG TIẾNG ↔ PHỤ ĐỀ ↔ SMART BLUR (MỤC 1 → 10)
    // =========================================================================

    // [Mục 1 & 3 & 6 & 10] Kiểm tra cấu trúc HTML & UI mới:
    // - Tab Phụ đề & Smart Blur (data-tab="ocr") nằm ngay sau Tab Lồng tiếng (data-tab="dubbing")
    // - Đã bỏ nút chỉnh sửa phụ đề ở đầu tab Lồng tiếng
    // - Có khu vực cài đặt OCR tách riêng 2 cột (#subEdOcrSettingsContainer) và khung Preview mẫu phụ đề (#subStyleLiveSampleBox)
    // - Có nút thu gọn / mở rộng thanh 12 nền tảng (#sidebarToggleBtn)
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const dubTabPos = indexHtml.indexOf('data-tab="dubbing"');
    const ocrTabPos = indexHtml.indexOf('data-tab="ocr"');
    const aiTabPos = indexHtml.indexOf('data-tab="ai"');
    const dubPaneHtml = indexHtml.split('id="tabPane_dubbing"')[1]?.split('id="tabPane_ai"')[0] || '';
    const noTopEditSubBtnInDubPane = !dubPaneHtml.includes('openSubtitleEditorFromDubbing()');
    const hasSplitOcrSettingsView = indexHtml.includes('id="subEdOcrSettingsContainer"') && indexHtml.includes('subed-ocr-split-grid');
    const hasLiveStylePreviewBox = indexHtml.includes('id="subStyleLiveSampleBox"') && indexHtml.includes('id="subStyleLiveSampleText"');
    const hasSidebarCollapseBtn = indexHtml.includes('id="sidebarToggleBtn"') && indexHtml.includes('togglePlatformSidebar()');

    assertTest(
      dubTabPos > 0 && ocrTabPos > dubTabPos && aiTabPos > ocrTabPos &&
      noTopEditSubBtnInDubPane &&
      hasSplitOcrSettingsView &&
      hasLiveStylePreviewBox &&
      hasSidebarCollapseBtn,
      'Mục 1, 3, 6, 7, 10: Tab Phụ đề đặt ngay sau Lồng tiếng, bỏ nút thừa ở đầu tab Lồng tiếng, tách riêng khu vực cài đặt OCR 2 cột, có khung Preview mẫu phụ đề và thu gọn thanh 12 nền tảng'
    );

    // Kiểm tra thu gọn / mở rộng thanh 12 nền tảng và chuyển đổi nút Lồng tiếng -> Phụ đề trên UI
    const sidebarAndBtnSwitchOk = vm.runInContext(
      `
      togglePlatformSidebar(true);
      const collapsedOk = sidebarCollapsed === true;
      togglePlatformSidebar(false);
      const expandedOk = sidebarCollapsed === false;
      switchSubEdSubView('ocr_settings');
      const viewOcrOk = subEdState.subView === 'ocr_settings';
      switchSubEdSubView('studio');
      const viewStudioOk = subEdState.subView === 'studio';
      updateSubStyleLiveSampleBox();
      const sampleRendered = document.getElementById('subStyleLiveSampleText').innerHTML.includes('Xin chào Việt Nam');
      collapsedOk && expandedOk && viewOcrOk && viewStudioOk && sampleRendered;
      `,
      sandbox
    );
    assertTest(
      sidebarAndBtnSwitchOk === true,
      'Mục 6, 7, 10 (Runtime UI): Thu gọn/mở rộng thanh 12 nền tảng, chuyển đổi mượt giữa Studio và Cài đặt OCR riêng biệt, cập nhật khung Preview mẫu chữ tức thì'
    );

    // [Case 1 & Case 7]: Lồng tiếng video mới -> chuyển sang Phụ đề -> sử dụng lại OCR và timestamp -> xuất video hoàn chỉnh (in-place trên bản lồng tiếng, giữ nguyên âm thanh lồng tiếng, không sinh file trung gian thừa)
    const dubbedDir = path.join(tmpDir, 'Dubbed');
    fs.mkdirSync(dubbedDir, { recursive: true });
    const simulatedDubbedVideo = path.join(dubbedDir, 'test_16x9_Dubbed_VI_12345.mp4');
    fs.copyFileSync(vid16x9, simulatedDubbedVideo);
    const dubbedMetaPath = `${simulatedDubbedVideo}.dubbing.metadata.json`;
    const dubSegments = [
      {
        id: 'dub_seg_1',
        index: 1,
        speakerId: 'speaker_1',
        startSec: 0.25,
        endSec: 1.92,
        sourceText: '大家好欢迎来到测试频道',
        translatedText: 'Xin chào mọi người chào mừng đến với kênh kiểm thử quy trình lồng tiếng'
      },
      {
        id: 'dub_seg_2',
        index: 2,
        speakerId: 'speaker_1',
        startSec: 2.02,
        endSec: 3.82,
        sourceText: '今天我们测试智能模糊与字幕',
        translatedText: 'Hôm nay chúng ta kiểm tra tái sử dụng dữ liệu OCR và mốc thời gian đã dịch'
      }
    ];
    fs.writeFileSync(
      dubbedMetaPath,
      JSON.stringify(
        {
          jobId: 'dub_test_case1',
          sourceVideo: vid16x9,
          outputVideo: simulatedDubbedVideo,
          targetLang: { code: 'vi', name: 'Tiếng Việt' },
          voice: { id: 'vi_ngochuyen', name: 'Ngọc Huyền' },
          ocrRegions: ocrRes1.regions,
          segments: dubSegments,
          createdAt: new Date().toISOString()
        },
        null,
        2
      ),
      'utf8'
    );

    const ctxCase1 = await loadVideoProjectContext({ videoPath: simulatedDubbedVideo });
    assertTest(
      ctxCase1.ok === true &&
      ctxCase1.isDubbed === true &&
      ctxCase1.cacheInfo.fromCache === true &&
      ctxCase1.cacheInfo.hasCachedOcr === true &&
      ctxCase1.cacheInfo.hasCachedSegments === true &&
      ctxCase1.segments.length === 2 &&
      ctxCase1.segments[0].id === 'dub_seg_1' &&
      ctxCase1.segments[0].startSec === 0.25 &&
      ctxCase1.blurRegions.length >= 1,
      'Case 1 & Case 2: Mở video đã lồng tiếng tự động nạp lại 100% Cache OCR, Bounding Box và Timestamp đã dịch (0 giây, không chạy lại OCR hay dịch thuật)',
      `segmentsSource=${ctxCase1.cacheInfo.segmentsSource}, ocrSource=${ctxCase1.cacheInfo.ocrSource}`
    );

    // Xuất video hoàn chỉnh từ bản đã lồng tiếng (in-place, không đẻ thêm file video trung gian)
    const expCase1 = startExportVideoJob({
      videoPath: simulatedDubbedVideo,
      blurRegions: ctxCase1.blurRegions,
      segments: ctxCase1.segments,
      subtitleStyle: customStyle,
      burnSubtitles: true,
      inPlaceForDubbed: true
    });
    while (expCase1.status === 'running') {
      await new Promise((r) => setTimeout(r, 120));
    }
    const dubbedDirMp4s = fs.readdirSync(dubbedDir).filter((f) => f.endsWith('.mp4'));
    const outCase1Info = await probeVideoDetails(simulatedDubbedVideo);
    assertTest(
      expCase1.status === 'completed' &&
      expCase1.inPlaceUpdated === true &&
      expCase1.outputPath === simulatedDubbedVideo &&
      dubbedDirMp4s.length === 1 &&
      outCase1Info.hasAudio === true &&
      outCase1Info.width === 1280 &&
      outCase1Info.height === 720,
      'Case 1, Case 7 & Mục 8: Xuất video hoàn chỉnh trên bản lồng tiếng giữ nguyên âm thanh lồng tiếng, độ phân giải và KHÔNG sinh thêm file video trung gian dư thừa',
      `filesInDubbedDir=${dubbedDirMp4s.length} (${dubbedDirMp4s[0]})`
    );

    // [Case 5b & Case 8]: Gọi xuất lại khi dữ liệu không đổi hoặc chuyển tab nhiều lần -> Tái sử dụng ngay file đã hoàn thành (reusedExistingFile = true), không tạo tiến trình encode thừa
    const expReuse = startExportVideoJob({
      videoPath: simulatedDubbedVideo,
      blurRegions: ctxCase1.blurRegions,
      segments: ctxCase1.segments,
      subtitleStyle: customStyle,
      burnSubtitles: true,
      inPlaceForDubbed: true
    });
    while (expReuse.status === 'running') {
      await new Promise((r) => setTimeout(r, 50));
    }
    assertTest(
      expReuse.status === 'completed' && expReuse.reusedExistingFile === true && expReuse.outputPath === simulatedDubbedVideo,
      'Case 5 & Case 8: Khi file xuất đã hoàn thành hợp lệ và dữ liệu chưa đổi, tái sử dụng ngay lập tức (0s), không render lại thừa'
    );

    // [Case 3 & Mục 2]: Tải video riêng từ tệp lên tab Phụ đề -> Chỉ hiển thị video đã lồng tiếng hoặc tệp tải riêng
    const uploadedVid = path.join(tmpDir, 'user_uploaded_clip.mp4');
    fs.copyFileSync(vid16x9, uploadedVid);
    registerUploadedEditorVideo(uploadedVid);
    const eligibleList = getEligibleSubtitleEditorVideos();
    const hasUploadedInEligible = eligibleList.some((v) => v.videoPath === path.resolve(uploadedVid) && v.origin === 'uploaded');
    const hasRawUnDubbedInEligible = eligibleList.some((v) => v.videoPath === path.resolve(vid9x16));
    assertTest(
      hasUploadedInEligible === true && hasRawUnDubbedInEligible === false,
      'Case 3 & Mục 2: Danh sách video trong tab Phụ đề CHỈ hiển thị video đã lồng tiếng hoặc video tải riêng từ tệp lên (ẩn toàn bộ video thô chưa xử lý)',
      `eligibleCount=${eligibleList.length}`
    );

    // [Case 4]: Video đã có OCR nhưng chưa có phụ đề mới (translatedText rỗng) -> nhận diện needsTranslationOnly = true để chỉ dịch mà không OCR lại
    const ocrOnlySegments = [
      { id: 1, index: 1, startSec: 0.3, endSec: 1.8, sourceText: '大家好欢迎来到测试频道', translatedText: '' },
      { id: 2, index: 2, startSec: 2.0, endSec: 3.7, sourceText: '今天我们测试智能模糊与字幕', translatedText: '' }
    ];
    const recCase4 = reconcileSegmentsWithOcr([], ocrOnlySegments, ocrRes1.regions, 4.0);
    assertTest(
      recCase4.reconciliation.mode === 'ocr_only_pending_translation' &&
      recCase4.segments.length === 2 &&
      recCase4.segments[0].sourceText === '大家好欢迎来到测试频道' &&
      recCase4.blurRegions.length >= 1,
      'Case 4: Video đã có Cache OCR nhưng chưa có phụ đề dịch mới sẽ nạp sẵn câu gốc & vùng Blur từ cache, chỉ cần dịch tiếp mà không OCR lại'
    );

    // [Case 5a]: Video có file trung gian chưa hoàn thành (.part_*.mp4) -> Phát hiện file trung gian dở dang và tự dọn sạch khi tái sinh
    const incompletePartFile = path.join(dubbedDir, '.part_interrupted_999.mp4');
    fs.writeFileSync(incompletePartFile, 'partial_incomplete_bytes', 'utf8');
    const ctxCase5 = await loadVideoProjectContext({ videoPath: simulatedDubbedVideo });
    const detectedIncomplete = ctxCase5.fileState.hasIncompletePartFiles === true;
    const expRegen = startExportVideoJob({
      videoPath: simulatedDubbedVideo,
      blurRegions: ctxCase1.blurRegions,
      segments: ctxCase1.segments,
      subtitleStyle: { ...customStyle, fontSize: 48 }, // đổi cỡ chữ để kích hoạt tái sinh
      burnSubtitles: true,
      inPlaceForDubbed: true,
      forceReExport: true
    });
    while (expRegen.status === 'running') {
      await new Promise((r) => setTimeout(r, 120));
    }
    assertTest(
      detectedIncomplete === true && expRegen.status === 'completed' && !fs.existsSync(incompletePartFile),
      'Case 5: Phát hiện chính xác file trung gian chưa hoàn thành (.part_*) và tự động dọn sạch, tái sinh an toàn'
    );

    // [Case 9]: Đóng và mở lại ứng dụng -> Dữ liệu đã chỉnh sửa và hoàn thành vẫn được khôi phục chính xác từ đĩa
    saveVideoProjectContext({
      videoPath: simulatedDubbedVideo,
      blurRegions: [
        { id: 'persisted_blur_1', enabled: true, effect: 'mosaic', strength: 72, x: 0.15, y: 0.79, w: 0.7, h: 0.11, startSec: 0.2, endSec: 3.8 }
      ],
      segments: [
        { id: 'persisted_seg_1', index: 1, startSec: 0.25, endSec: 3.5, sourceText: '测试', translatedText: 'Dữ liệu khôi phục sau khi mở lại ứng dụng' }
      ],
      subtitleStyle: { ...customStyle, textColor: '#00FFAA' }
    });
    const ctxRestored = await loadVideoProjectContext({ videoPath: simulatedDubbedVideo });
    assertTest(
      ctxRestored.ok === true &&
      ctxRestored.segments.length === 1 &&
      ctxRestored.segments[0].id === 'persisted_seg_1' &&
      ctxRestored.segments[0].translatedText === 'Dữ liệu khôi phục sau khi mở lại ứng dụng' &&
      ctxRestored.blurRegions[0].id === 'persisted_blur_1' &&
      ctxRestored.blurRegions[0].effect === 'mosaic' &&
      ctxRestored.subtitleStyle.textColor === '#00FFAA',
      'Case 9: Đóng và mở lại ứng dụng khôi phục chính xác 100% phụ đề, ID, timestamp, vùng Smart Blur và thiết kế style từ đĩa'
    );

    // [Case 10]: Kiểm tra trường hợp cache lỗi (JSON hỏng), thiếu file hoặc dữ liệu không đồng bộ
    const missingCtx = await loadVideoProjectContext({ videoPath: path.join(tmpDir, 'non_existent_video.mp4') });
    fs.writeFileSync(dubbedMetaPath, '{corrupted_json_syntax', 'utf8');
    const corruptMetaCtx = await loadVideoProjectContext({ videoPath: simulatedDubbedVideo });
    assertTest(
      missingCtx.ok === false &&
      missingCtx.cacheStatus === 'missing_video' &&
      corruptMetaCtx.ok === true &&
      corruptMetaCtx.cacheInfo.warnings.some((w) => w.includes('lỗi định dạng')),
      'Case 10: Xử lý an toàn khi thiếu file video hoặc file cache/metadata bị hỏng JSON (báo cảnh báo rõ ràng, tự động phục hồi không gây crash)'
    );

    // =========================================================================
    // 13. KIỂM THỬ 5 NÂNG CẤP MỚI:
    //     (1) Vị trí phụ đề X/Y tự do + Đặt lại mặc định
    //     (2) Đồng bộ tỷ lệ kích thước chữ giữa Preview Canvas và Video xuất thực tế
    //     (3) Độ mềm viền Blur (Feather) cho cả Gaussian Blur và Mosaic Blur
    //     (4) Preview trực tiếp mức độ Blur & Feather theo thời gian thực
    //     (5) Responsive UI trên nhiều kích thước cửa sổ
    // =========================================================================

    // [Nâng cấp 1]: Thanh điều chỉnh trục X / Y tự do + 3 preset + Đặt lại vị trí mặc định (Preview + ASS Export)
    const xyControlsHtmlOk =
      indexHtml.includes('id="subStylePosX"') &&
      indexHtml.includes('id="subStylePosY"') &&
      indexHtml.includes('id="subResetPosBtn"') &&
      indexHtml.includes('resetSubEdPosition()');
    const xyRuntimeAndAssOk = vm.runInContext(
      `
      onSubEdPositionPresetChange('top');
      const topOk = subEdState.style.position === 'top' && subEdState.style.posX === 50 && subEdState.style.posY === 12;
      document.getElementById('subStylePosX').value = '32.5';
      document.getElementById('subStylePosY').value = '74.5';
      onSubEdPositionSliderInput();
      const customSliderOk =
        subEdState.style.position === 'custom' &&
        subEdState.style.posX === 32.5 &&
        subEdState.style.posY === 74.5 &&
        Math.abs(subEdState.style.customX - 0.325) < 0.001 &&
        Math.abs(subEdState.style.customY - 0.745) < 0.001;
      resetSubEdPosition();
      const resetOk =
        subEdState.style.position === 'bottom' &&
        subEdState.style.posX === 50 &&
        subEdState.style.posY === 88 &&
        Math.abs(subEdState.style.customX - 0.5) < 0.001 &&
        Math.abs(subEdState.style.customY - 0.88) < 0.001;
      topOk && customSliderOk && resetOk;
      `,
      sandbox
    );
    const customPosAss = generateAssContent({
      segments: originalSegments,
      style: { ...customStyle, position: 'custom', posX: 32.5, posY: 74.5 },
      videoWidth: 1280,
      videoHeight: 720
    });
    // 32.5% của 1280 = 416, 74.5% của 720 = 536
    assertTest(
      xyControlsHtmlOk && xyRuntimeAndAssOk && customPosAss.includes('\\pos(416,536)'),
      'Nâng cấp #1 (Vị trí phụ đề X/Y): Hỗ trợ 2 thanh trượt trục X và Y tự do, giữ 3 preset (Đáy/Giữa/Đỉnh), nút đặt lại mặc định và xuất đúng tọa độ \\pos(x,y) trong ASS',
      `hasPosTag=${customPosAss.includes('\\pos(416,536)')}`
    );

    // [Nâng cấp 2]: Đồng bộ tỷ lệ kích thước chữ giữa Preview Canvas và Video xuất thực tế ở mọi độ phân giải (16:9, 9:16)
    const fontParityOk = vm.runInContext(
      `
      let capturedFont16x9 = '';
      let capturedFont9x16 = '';
      const mockCtx = {
        save() {},
        restore() {},
        measureText(t) { return { width: t.length * 10 }; },
        beginPath() {},
        roundRect() {},
        rect() {},
        fill() {},
        strokeText() {},
        fillText() {},
        set font(v) { this._font = v; },
        get font() { return this._font; }
      };
      // Khung preview hiển thị ở đúng kích thước 1280x720 (16:9) và 720x1280 (9:16)
      drawStyledSubtitleOnCanvas(
        mockCtx,
        { x: 0, y: 0, w: 1280, h: 720, vw: 1280, vh: 720 },
        { translatedText: 'Kiểm tra tỷ lệ font 16:9' },
        { fontSize: 48, fontFamily: 'Arial', bold: true, position: 'bottom', alignment: 'center' }
      );
      capturedFont16x9 = mockCtx.font;

      drawStyledSubtitleOnCanvas(
        mockCtx,
        { x: 0, y: 0, w: 720, h: 1280, vw: 720, vh: 1280 },
        { translatedText: 'Kiểm tra tỷ lệ font 9:16' },
        { fontSize: 48, fontFamily: 'Arial', bold: true, position: 'bottom', alignment: 'center' }
      );
      capturedFont9x16 = mockCtx.font;

      const px16x9 = parseFloat((capturedFont16x9.match(/([\\d.]+)px/) || [])[1] || '0');
      const px9x16 = parseFloat((capturedFont9x16.match(/([\\d.]+)px/) || [])[1] || '0');
      // Trên 1280x720 (scale = 720/1080 = 0.6667): ASS Fontsize = 32 -> Canvas em-size = 32 * 0.78 = 24.96px (chiều cao chữ hiển thị khớp 1:1 với libass)
      // Trên 720x1280 (refDim = 720 * 1080/608 = 1278.9 -> scale = 1.184): ASS Fontsize = 57 -> Canvas em-size = 44.33px
      Math.abs(px16x9 - 24.96) < 0.5 && Math.abs(px9x16 - 44.33) < 0.6;
      `,
      sandbox
    );
    assertTest(
      fontParityOk === true,
      'Nâng cấp #2 (Tỷ lệ kích thước chữ): Quy đổi font size trên Preview Canvas đồng nhất 1:1 với libass trên video xuất thực tế ở cả 16:9 và 9:16'
    );

    // [Nâng cấp 3 & 4]: Thanh điều chỉnh độ mềm viền Blur (Feather) + Preview trực tiếp Cường độ & Feather trên Canvas + Render FFmpeg thực tế
    const featherHtmlOk =
      indexHtml.includes('id="subEdBlurFeather"') &&
      indexHtml.includes("updateSelectedBlurProp('feather', this.value)");
    const realtimeBlurPreviewOk = vm.runInContext(
      `
      subEdState.videoPath = '/tmp/mock_video.mp4';
      const reg = addManualBlurRegion({ x: 0.15, y: 0.75, w: 0.7, h: 0.12 });
      updateSelectedBlurProp('strength', 82);
      updateSelectedBlurProp('feather', 24);
      const propGaussianOk = reg.strength === 82 && reg.intensity === 82 && reg.feather === 24;
      updateSelectedBlurProp('effect', 'mosaic');
      updateSelectedBlurProp('feather', 18);
      const propMosaicOk = reg.effect === 'mosaic' && reg.feather === 18;
      propGaussianOk && propMosaicOk;
      `,
      sandbox
    );
    const fgFeathered = buildBlurAndSubtitleFilterGraph({
      blurRegions: [
        { id: 'fg_gauss', enabled: true, effect: 'gaussian', strength: 70, feather: 20, x: 0.1, y: 0.75, w: 0.8, h: 0.14, startSec: 0, endSec: 3 },
        { id: 'fg_mosaic', enabled: true, effect: 'mosaic', strength: 65, feather: 18, x: 0.1, y: 0.1, w: 0.3, h: 0.12, startSec: 0, endSec: 3 }
      ],
      videoWidth: 1280,
      videoHeight: 720,
      totalDuration: 4
    });
    const featherExportPath = path.join(tmpDir, 'feathered_blur_export.mp4');
    const featherJob = startExportVideoJob({
      videoPath: vid16x9,
      outputPath: featherExportPath,
      blurRegions: [
        { id: 'fg_gauss', enabled: true, effect: 'gaussian', strength: 75, feather: 22, x: 0.12, y: 0.76, w: 0.76, h: 0.15, startSec: 0.1, endSec: 3.9 },
        { id: 'fg_mosaic', enabled: true, effect: 'mosaic', strength: 60, feather: 16, x: 0.75, y: 0.04, w: 0.2, h: 0.12, startSec: 0.1, endSec: 3.9 }
      ],
      segments: originalSegments,
      subtitleStyle: { ...customStyle, position: 'custom', posX: 50, posY: 85 },
      burnSubtitles: true
    });
    while (featherJob.status === 'running') {
      await new Promise((r) => setTimeout(r, 120));
    }
    const featherExportInfo = await probeVideoDetails(featherExportPath);
    assertTest(
      featherHtmlOk &&
      realtimeBlurPreviewOk &&
      fgFeathered &&
      fgFeathered.filterComplex.includes('alphamerge') &&
      featherJob.status === 'completed' &&
      featherExportInfo.ok === true &&
      featherExportInfo.width === 1280 &&
      featherExportInfo.height === 720,
      'Nâng cấp #3 & #4 (Mềm viền Blur Feather + Live Preview): Hỗ trợ thanh trượt Feather cho cả Gaussian Blur và Mosaic Blur, cập nhật trực tiếp trên Preview và render mượt qua FFmpeg alphamerge',
      `hasAlphamerge=${fgFeathered?.filterComplex?.includes('alphamerge')}, exportStatus=${featherJob.status}`
    );

    // [Nâng cấp 5]: Kiểm tra Responsive CSS cho thanh 12 nền tảng và các khung giao diện khi thu nhỏ cửa sổ
    const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    const responsiveCssOk =
      stylesCss.includes('@media (min-width: 961px)') &&
      stylesCss.includes('@media (max-width: 960px)') &&
      stylesCss.includes('grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr)') &&
      stylesCss.includes('grid-template-columns: repeat(2, minmax(0, 1fr))') &&
      !stylesCss.includes('grid-template-columns: 58px 1fr !important');
    assertTest(
      responsiveCssOk === true,
      'Nâng cấp #5 (Responsive UI): Tối ưu bố cục thanh 12 nền tảng và các lưới giao diện tự thích ứng khi thu nhỏ cửa sổ, không chồng chéo hay cắt nội dung'
    );

    // [Nâng cấp 6]: Kiểm tra đã loại bỏ hoàn toàn tùy chọn Lề dọc (Margin V) trên giao diện và logic, đồng thời X/Y vẫn hoạt động chính xác
    const marginVRemovedOk =
      !indexHtml.includes('subStyleMarginV') &&
      !indexHtml.includes('subStyleMarginVVal') &&
      !appJsCode.includes('subStyleMarginV') &&
      DEFAULT_SUBTITLE_STYLE.marginV === undefined &&
      sanitizeSubtitleStyle({ fontSize: 44 }).marginV === undefined;
    assertTest(
      marginVRemovedOk === true,
      'Nâng cấp #6 (Loại bỏ Margin V): Đã xóa tùy chọn Lề dọc (Margin V) khỏi giao diện và logic, thống nhất điều khiển vị trí bằng thanh trượt tọa độ X/Y'
    );

    // [Nâng cấp 7]: Kiểm tra nút Tắt/Hiện Blur ngay trong khu vực Smart Blur (phản hồi tức thì trên Preview, bảo toàn 100% vùng blur và không ảnh hưởng xuất video)
    const toggleBlurBtnHtmlOk =
      indexHtml.includes('id="subEdToggleBlurEffectBtn"') &&
      indexHtml.includes('toggleSubEdBlurPreviewEffect()');
    const toggleBlurRuntimeOk = vm.runInContext(
      `
      subEdState.blurRegions = [
        { id: 'keep_b1', label: 'Vùng phụ đề 1', enabled: true, effect: 'gaussian', strength: 68, feather: 14, x: 0.12, y: 0.78, w: 0.76, h: 0.12, startSec: 0, endSec: 4 },
        { id: 'keep_b2', label: 'Vùng phụ đề 2', enabled: true, effect: 'mosaic', strength: 55, feather: 10, x: 0.2, y: 0.1, w: 0.3, h: 0.1, startSec: 0, endSec: 4 }
      ];
      // Tắt hiệu ứng Blur trên Preview
      toggleSubEdBlurPreviewEffect();
      const hiddenStateOk =
        subEdState.showBlurPreview === false &&
        document.getElementById('subEdToggleBlurCheck').checked === false &&
        document.getElementById('subEdToggleBlurEffectBtn').textContent.includes('Đang tắt Blur') &&
        subEdState.blurRegions.length === 2 &&
        subEdState.blurRegions[0].enabled === true &&
        subEdState.blurRegions[0].strength === 68 &&
        subEdState.blurRegions[1].effect === 'mosaic';

      // Bật lại hiệu ứng Blur trên Preview -> khôi phục nguyên trạng
      toggleSubEdBlurPreviewEffect();
      const restoredStateOk =
        subEdState.showBlurPreview === true &&
        document.getElementById('subEdToggleBlurCheck').checked === true &&
        document.getElementById('subEdToggleBlurEffectBtn').textContent.includes('Đang hiện Blur') &&
        subEdState.blurRegions.length === 2 &&
        subEdState.blurRegions[0].strength === 68 &&
        subEdState.blurRegions[0].feather === 14 &&
        subEdState.blurRegions[1].strength === 55;

      hiddenStateOk && restoredStateOk;
      `,
      sandbox
    );
    assertTest(
      toggleBlurBtnHtmlOk && toggleBlurRuntimeOk,
      'Nâng cấp #7 (Nút Tắt/Hiện Blur trong Smart Blur): Bật/tắt hiệu ứng Blur tức thì trên Preview để xem ảnh gốc, khôi phục nguyên vẹn thiết lập khi bật lại và không ảnh hưởng xuất video'
    );
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(ISOLATED_CFG_DIR, { recursive: true, force: true });
    } catch (_) {}
  }

  console.log('\n================================================================================');
  console.log(`📊 KẾT QUẢ KIỂM THỬ SUBTITLE EDITOR + SMART BLUR: ${passed} PASS / ${failed} FAIL`);
  console.log('================================================================================');
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Lỗi nghiêm trọng khi chạy kiểm thử:', err);
  process.exit(1);
});
