/**
 * Kiểm thử nâng cấp Bilibili (từ BiliDownloader), mặc định dịch đám mây ON và phiên bản v1.3 (Offline-safe).
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn_bili_v13_test_'));
process.env.CN_STORAGE_CONFIG_FILE = path.join(tmpDir, 'storage.json');
process.env.CN_DEFAULT_DOWNLOAD_DIR = path.join(tmpDir, 'downloads');
process.env.CN_AI_CONFIG_DIR = path.join(tmpDir, 'config');
process.env.OFFLINE_TEST_MODE = '1';

const bili = require('../src/extractors/bilibili_engine');
const { PLATFORMS, extractUrlFromText, extractVideoId, transformUrlByMethod } = require('../src/extractors/platforms');
const { sanitizeMetadataForDisk, getFfmpegPath } = require('../src/extractors');
const { isCookieAllowedForUrl } = require('../src/account_scanner');
const { createServer } = require('../src/server');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name} — ${err.message}`);
    failed++;
  }
}

function makeMedia(outPath, args) {
  const ff = getFfmpegPath();
  const r = spawnSync(ff, ['-y', '-hide_banner', '-loglevel', 'error', ...args, outPath], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg fixture failed: ${r.stderr}`);
}

(async () => {
  console.log('🧪 Kiểm thử nâng cấp Bilibili + Cloud Default + v1.3\n');

  await check('URL parser & transformUrlByMethod (BV/AV/?p=2/Bangumi/bilibili.tv)', async () => {
    assert.strictEqual(extractUrlFromText('BV1uv411q7Mv'), 'https://www.bilibili.com/video/BV1uv411q7Mv');
    assert.strictEqual(extractUrlFromText('av170001'), 'https://www.bilibili.com/video/av170001');
    assert.strictEqual(extractVideoId('bilibili', 'https://www.bilibili.com/bangumi/play/ep12345'), 'ep12345');

    const mp = transformUrlByMethod('https://www.bilibili.com/video/BV17x411w7KC?p=2&spm_id_from=333', PLATFORMS.bilibili, 'auto');
    assert.strictEqual(mp.cleanUrl, 'https://www.bilibili.com/video/BV17x411w7KC?p=2');
    assert(mp.embedUrl.includes('p=2'));

    const tv = transformUrlByMethod('https://www.bilibili.tv/en/play/123456/789012', PLATFORMS.bilibili, 'auto');
    assert.strictEqual(tv.cleanUrl, 'https://www.bilibili.tv/en/play/123456/789012');

    const pgc = transformUrlByMethod('https://www.bilibili.com/bangumi/play/ep999?from=share', PLATFORMS.bilibili, 'auto');
    assert.strictEqual(pgc.cleanUrl, 'https://www.bilibili.com/bangumi/play/ep999');

    assert.strictEqual(bili.classifyBilibiliUrl('https://bili2233.cn/abc').contentType, 'shortlink');
    assert.strictEqual(bili.classifyBilibiliUrl('https://space.bilibili.com/946974/lists/123?type=season').contentType, 'collection');
    assert.strictEqual(bili.classifyBilibiliUrl('https://www.bilibili.com/list/ml456').contentType, 'medialist');
  });

  await check('Cookie parser, cách ly miền & redaction không lộ bí mật', async () => {
    assert.strictEqual(bili.validateAndNormalizeCookie('SESSDATA=sec123; bili_jct=jct456').hasSessData, true);
    assert.strictEqual(bili.validateAndNormalizeCookie("curl 'https://api.bilibili.com' -H 'cookie: SESSDATA=abc; DedeUserID=42'").dedeUserId, '42');
    assert.strictEqual(bili.validateAndNormalizeCookie('[{"name":"SESSDATA","value":"tok","domain":".bilibili.com"},{"name":"evil","value":"1","domain":".evil.com"}]').cookieCount, 1);

    assert.strictEqual(bili.isBilibiliCookieAllowedUrl('https://upos-sz-mirror.bilivideo.cn/v.m4s'), true);
    assert.strictEqual(bili.isBilibiliCookieAllowedUrl('https://evil.example.com/v.m4s'), false);
    assert.strictEqual(isCookieAllowedForUrl('https://cn-gd.bilivideo.cn/test.m4s', 'bilibili'), true);

    const red = bili.redactBiliSecrets('(SESSDATA=secret_val, has=true, SESSDATA=true)');
    assert(!red.includes('secret_val'));
    assert(red.includes('SESSDATA=true)'));

    const meta = sanitizeMetadataForDisk({
      sessdata: 'hide_me',
      DedeUserID: '123',
      url: 'https://upos.bilivideo.com/a.m4s?upsig=xyz&auth_key=abc&ok=1'
    });
    assert.strictEqual(meta.sessdata, undefined);
    assert.strictEqual(meta.DedeUserID, undefined);
    assert(!meta.url.includes('xyz') && !meta.url.includes('abc') && meta.url.includes('ok=1'));
  });

  await check('WBI signing tạo w_rid MD5 ổn định', async () => {
    const imgKey = '7cd084941338484aae1ad9425b84077c';
    const subKey = '4932caff0ff746eab6f01bf08b70ac45';
    assert.strictEqual(bili.getMixinKey(imgKey + subKey), 'ea1db124af3c7062474693fa704f4ff8');
    const signed = bili.signWbiParams({ foo: '114', bar: '514', baz: 1919810 }, imgKey, subKey, 1702204169);
    assert(signed.includes('w_rid=6149fdadf571698ca7e6a567265cd0ee'), `got: ${signed}`);
  });

  await check('normalizePlayUrlStreams giữ đủ durl[] đa đoạn & không báo nhầm lockedQualities', async () => {
    const norm = bili.normalizePlayUrlStreams({
      quality: 64,
      accept_quality: [64, 32, 16],
      support_formats: [{ quality: 80, new_description: '1080P' }, { quality: 64, new_description: '720P' }, { quality: 32, new_description: '480P' }],
      durl: [
        { order: 1, length: 10000, size: 1000, url: 'https://a/1.mp4' },
        { order: 2, length: 10000, size: 1200, url: 'https://a/2.mp4' },
        { order: 3, length: 10000, size: 1300, url: 'https://a/3.mp4' }
      ]
    }, 30);
    assert.strictEqual(norm.progressiveStreams[0].segmentCount, 3);
    assert.strictEqual(norm.progressiveStreams[0].exactBytes, 3500);
    assert.deepStrictEqual(norm.lockedQualities.map((x) => x.qn), [80]);
  });

  await check('buildAccessInfo phân loại chính xác 5 trạng thái quyền truy cập', async () => {
    assert.strictEqual(
      bili.buildAccessInfo({ streams: { apiDiagnostics: { pgcPlayCode: -10403, pgcPlayMsg: 'area limit' } } }).reasonCode,
      'REGION_BLOCKED'
    );
    const up = bili.buildAccessInfo({
      viewData: { is_upower_exclusive: true, is_upower_play: false, is_upower_preview: true, owner: { name: 'UP' } },
      streams: { videoStreams: [], progressiveStreams: [{ streamDurationSec: 505, isPreview: true }] },
      expectedDurationSec: 2013
    });
    assert.strictEqual(up.status, 'preview_only');
    assert.strictEqual(up.reasonCode, 'UPOWER_EXCLUSIVE');
    assert.strictEqual(
      bili.buildAccessInfo({ viewData: { rights: { pay: 1 } }, streams: { videoStreams: [], progressiveStreams: [] }, expectedDurationSec: 100 }).reasonCode,
      'PAID_CONTENT'
    );
    assert.strictEqual(
      bili.buildAccessInfo({ pgcEpisode: { status: 13, badge: '会员' }, streams: { videoStreams: [], progressiveStreams: [{ streamDurationSec: 300 }] }, expectedDurationSec: 1400 }).reasonCode,
      'VIP_REQUIRED'
    );
    assert.strictEqual(
      bili.buildAccessInfo({ streams: { videoStreams: [{ streamDurationSec: 120 }], progressiveStreams: [] }, expectedDurationSec: 120 }).status,
      'full'
    );
  });

  // Fixtures FFmpeg + mock HTTP server (Range 206 windowing, 403 mirror fallback, HTML error rejection)
  const vOnly = path.join(tmpDir, 'v.mp4');
  const aOnly = path.join(tmpDir, 'a.m4a');
  const seg1 = path.join(tmpDir, 's1.mp4');
  const seg2 = path.join(tmpDir, 's2.mp4');
  makeMedia(vOnly, ['-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x180:rate=15', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
  makeMedia(aOnly, ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-vn', '-c:a', 'aac', '-b:a', '96k']);
  makeMedia(seg1, ['-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
  makeMedia(seg2, ['-f', 'lavfi', '-i', 'color=c=green:size=320x180:duration=3:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);

  const files = { '/v.m4s': fs.readFileSync(vOnly), '/a.m4s': fs.readFileSync(aOnly), '/s1.mp4': fs.readFileSync(seg1), '/s2.mp4': fs.readFileSync(seg2) };
  const server = http.createServer((req, res) => {
    if (req.url === '/forbidden') { res.writeHead(403); return res.end('expired'); }
    if (req.url === '/html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>error</html>'); }
    const buf = files[req.url];
    if (!buf) { res.writeHead(404); return res.end(); }
    // Cố tình trả 206 từng cửa sổ nhỏ 32KB cho /v.m4s để kiểm tra vòng lặp Range windowing
    const range = req.headers.range;
    if (req.url === '/v.m4s') {
      const m = String(range || '').match(/bytes=(\d+)-/);
      const start = m ? parseInt(m[1], 10) : 0;
      const end = Math.min(buf.length - 1, start + 32767);
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end}/${buf.length}`,
        'Content-Length': end - start + 1
      });
      return res.end(buf.subarray(start, end + 1));
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': buf.length });
    res.end(buf);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await check('DASH mux lossless + 403 mirror fallback + 206 Range windowing -> COMPLETE', async () => {
      const out = path.join(tmpDir, 'dash_out.mp4');
      const r = await bili.downloadBilibiliJob({
        videoStream: { streamKind: 'dash_video', codecKey: 'avc', url: `${baseUrl}/forbidden`, backupUrls: [`${baseUrl}/v.m4s`] },
        audioStream: { streamKind: 'dash_audio', ext: 'm4a', url: `${baseUrl}/a.m4s`, backupUrls: [] },
        duration: 4,
        outputPath: out,
        outputFormat: 'mp4'
      });
      assert.strictEqual(r.verdict, 'COMPLETE');
      assert.strictEqual(r.vcodec, 'h264');
      assert.strictEqual(r.hasAudio, true);
    });

    await check('Multi-segment durl[] (2 đoạn) -> FFmpeg concat lossless (~6s) COMPLETE', async () => {
      const out = path.join(tmpDir, 'concat_out.mp4');
      const r = await bili.downloadBilibiliJob({
        videoStream: {
          streamKind: 'progressive_mp4',
          codecKey: 'avc',
          url: `${baseUrl}/s1.mp4`,
          segments: [
            { order: 1, size: files['/s1.mp4'].length, url: `${baseUrl}/s1.mp4`, backupUrls: [] },
            { order: 2, size: files['/s2.mp4'].length, url: `${baseUrl}/s2.mp4`, backupUrls: [] }
          ]
        },
        duration: 6,
        outputPath: out,
        outputFormat: 'mp4'
      });
      assert.strictEqual(r.verdict, 'COMPLETE');
      assert(r.duration >= 5.5 && r.duration <= 6.5, `duration=${r.duration}`);
    });

    await check('Progressive MP4 -> MKV giữ nguyên âm thanh', async () => {
      const out = path.join(tmpDir, 'remux_out.mkv');
      const r = await bili.downloadBilibiliJob({
        videoStream: { streamKind: 'progressive_mp4', codecKey: 'avc', url: `${baseUrl}/s1.mp4`, exactBytes: files['/s1.mp4'].length },
        duration: 3,
        outputPath: out,
        outputFormat: 'mkv'
      });
      assert.strictEqual(r.verdict, 'COMPLETE');
      assert.strictEqual(r.hasAudio, true);
    });

    await check('Chặn CDN trả 200 OK text/html giả media', async () => {
      const out = path.join(tmpDir, 'html_out.mp4');
      await assert.rejects(
        () => bili.downloadSingleResource({ urls: [`${baseUrl}/html`], partPath: `${out}.part`, maxRetries: 0 }),
        /Content-Type/i
      );
    });

    await check('Video thường bị cắt ngắn -> INCOMPLETE (không báo hoàn thành giả); UPOWER -> PREVIEW_ONLY', async () => {
      const outInc = path.join(tmpDir, 'inc_out.mp4');
      await assert.rejects(
        () => bili.downloadBilibiliJob({
          videoStream: { streamKind: 'progressive_mp4', codecKey: 'avc', url: `${baseUrl}/s1.mp4` },
          duration: 120,
          outputPath: outInc,
          outputFormat: 'mp4'
        }),
        /INCOMPLETE/
      );
      const outPrev = path.join(tmpDir, 'prev_out.mp4');
      const rPrev = await bili.downloadBilibiliJob({
        videoStream: { streamKind: 'progressive_mp4', codecKey: 'avc', url: `${baseUrl}/s1.mp4`, isPreview: true },
        accessInfo: { isPreviewOnly: true, userMessage: 'Chỉ xem thử UPOWER' },
        duration: 120,
        outputPath: outPrev,
        outputFormat: 'mp4'
      });
      assert.strictEqual(rPrev.verdict, 'PREVIEW_ONLY');
      assert(rPrev.warning.includes('UPOWER'));
    });
  } finally {
    server.close();
  }

  await check('10 nền tảng: bảo toàn token/path (xsec_token, rednote, clipId, cid, CapCut) & lọc tracking', async () => {
    const { detectPlatform } = require('../src/extractors/platforms');
    const { isPlaceholderMediaUrl, extractMediaUrlsFromSniffEvents } = require('../src/extractors/custom_parsers');

    // Xiaohongshu / RedNote giữ xsec_token & nhận diện rednote.com
    assert.strictEqual(detectPlatform('https://www.rednote.com/explore/650000000000000000000001')?.id, 'xiaohongshu');
    assert.strictEqual(isCookieAllowedForUrl('https://www.rednote.com/explore/abc', 'xiaohongshu'), true);
    const xhs = transformUrlByMethod(
      'https://www.xiaohongshu.com/explore/650000000000000000000001?xsec_token=TOK123&xsec_source=pc_share&extra=1',
      PLATFORMS.xiaohongshu,
      'auto'
    );
    assert(xhs.cleanUrl.includes('xsec_token=TOK123'), `cleanUrl mất xsec_token: ${xhs.cleanUrl}`);
    assert(xhs.embedUrl.includes('xsec_token=TOK123'), `embedUrl mất xsec_token: ${xhs.embedUrl}`);
    assert.strictEqual(
      extractVideoId('xiaohongshu', 'https://www.xiaohongshu.com/user/profile/12345/abcdef0123456789abcdef01'),
      'abcdef0123456789abcdef01'
    );

    // MangoTV giữ clipId và embedTemplate là trang HTML (không phải JSON API)
    const mg = transformUrlByMethod('https://www.mgtv.com/b/919355/24753501.html?fpa=se', PLATFORMS.mangotv, 'auto');
    assert.strictEqual(mg.videoId, '24753501');
    assert(mg.cleanUrl.includes('/b/919355/24753501.html'), `mất clipId: ${mg.cleanUrl}`);
    assert(!PLATFORMS.mangotv.embedTemplate('24753501').includes('pcweb.api.mgtv.com'));
    assert.strictEqual(extractVideoId('mangotv', 'https://www.mgtv.com/s/24753501.html'), '24753501');

    // Pipixia embedTemplate là trang HTML
    assert(!PLATFORMS.pipixia.embedTemplate('1234567890').includes('/bds/webapi/'));

    // Tencent cover-only không biến cid thành vid
    assert.strictEqual(extractVideoId('tencent', 'https://v.qq.com/x/cover/mzc00200twnytas.html'), null);
    assert.strictEqual(extractVideoId('tencent', 'https://v.qq.com/x/cover/mzc002001bk7moh/k41039bztkm.html'), 'k41039bztkm');

    // WeTV giữ nguyên cid/vid
    const wt = transformUrlByMethod('https://wetv.vip/vi/play/qjw2nif9f1sfbwb/k4103vnfigt', PLATFORMS.wetv, 'auto');
    assert(wt.cleanUrl.includes('/qjw2nif9f1sfbwb/k4103vnfigt'), `WeTV mất cid: ${wt.cleanUrl}`);

    // Jianying / CapCut nhận diện template-detail & giữ nguyên domain gốc
    assert.strictEqual(extractVideoId('jianying', 'https://www.capcut.com/template-detail/7702251086861667604'), '7702251086861667604');
    const cc = transformUrlByMethod('https://www.capcut.com/template-detail/7702251086861667604', PLATFORMS.jianying, 'auto');
    assert.strictEqual(cc.cleanUrl, 'https://www.capcut.com/template-detail/7702251086861667604');

    // iQIYI nhận /w_ và giữ nguyên path
    assert.strictEqual(extractVideoId('iqiyi', 'https://www.iqiyi.com/w_19rr12345.html'), '19rr12345');
    assert.strictEqual(
      transformUrlByMethod('https://www.iqiyi.com/w_19rr12345.html', PLATFORMS.iqiyi, 'auto').cleanUrl,
      'https://www.iqiyi.com/w_19rr12345.html'
    );

    // Chặn link tracking WeTV/QQ & lọc trích xuất .m3u8 từ XHR
    assert.strictEqual(isPlaceholderMediaUrl('https://h.trace.qq.com/bosskv?url=test.mp4'), true);
    assert.strictEqual(isPlaceholderMediaUrl('https://htrace.wetvinfo.com/kv?x=a.m3u8'), true);
    assert.strictEqual(isPlaceholderMediaUrl('https://v19-vod.capcutvod.com/abc/video/tos/alisg/ok123'), false);
    assert.strictEqual(isPlaceholderMediaUrl('https://pcvideoaliyun.titan.mgtv.com/c1/test.m3u8?a=1'), false);
    const extracted = extractMediaUrlsFromSniffEvents([
      { type: 'resource_stream', data: { src: 'https://htrace.wetvinfo.com/kv?x=1.mp4' } },
      { type: 'xhr', data: { body: '{"url":"https:\\/\\/cdn.example.com\\/live\\/master.m3u8?tok=1"}' } }
    ]);
    assert.deepStrictEqual(extracted, ['https://cdn.example.com/live/master.m3u8?tok=1']);
  });

  await check('Mặc định bật dịch đám mây (#dubCloudConsentCheck checked) & phiên bản v1.3', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    assert(/id="dubCloudConsentCheck"\s+checked\b/.test(html), 'dubCloudConsentCheck phải mặc định checked');
    assert(html.includes('v1.3'), 'public/index.html phải hiển thị v1.3');

    const appJs = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
    new vm.Script(appJs);
    assert(appJs.includes('cn_dub_cloud_consent'));

    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
    assert.strictEqual(pkg.version, '1.3.0');

    const plist = fs.readFileSync(path.join(__dirname, '../CNVideoScraperPro.app/Contents/Info.plist'), 'utf8');
    assert(plist.includes('<string>1.3.0</string>'));

    const app = createServer();
    const apiSrv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
      const h = await (await fetch(`http://127.0.0.1:${apiSrv.address().port}/api/health`)).json();
      assert.strictEqual(h.version, '1.3.0');
      const vc = await (await fetch(`http://127.0.0.1:${apiSrv.address().port}/api/bilibili/verify-cookie`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookie: '' })
      })).json();
      assert.strictEqual(vc.success, true);
      assert.strictEqual(vc.authState, 'none');
      assert.strictEqual(vc.headerString, undefined);
    } finally {
      apiSrv.close();
    }
  });

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(`\n📊 Kết quả: ${passed} PASS, ${failed} FAIL`);
  if (failed > 0) process.exit(1);
})();
