window.addEventListener('error', (event) => {
  console.error('[CN Video Scraper Client Error]', event.error || event.message);
});
window.addEventListener('unhandledrejection', (event) => {
  console.error('[CN Video Scraper Unhandled Rejection]', event.reason);
});

let platforms = [];
let storageConfig = null;
let systemCapabilities = null;
let selectedPlatformId = 'auto';
let selectedMethod = 'auto';
let currentWorkspaceTab = 'single';
let currentResult = null;
let selectedStreamIndex = 0;
let allSavedFilesCache = [];
let platformFileCounts = {};

// State cho Quét tài khoản
let currentAccountScan = null;
let selectedAccountVideoKeys = new Set();

// State cho Lồng tiếng Video (Dubbing)
let dubbingCatalog = {
  localModels: [],
  languages: [],
  voicesByLang: {},
  allVoices: [],
  jobs: []
};
let currentDubSegments = [];
let currentDubSourceLang = 'auto';
let dubResourcesUserExpanded = false;
let aiConfigCache = null;
let dubSpeakerVoiceMap = {};

const PLATFORM_COLORS = {
  douyin: '#111827',
  kuaishou: '#f97316',
  pipixia: '#ec4899',
  youku: '#2563eb',
  tencent: '#0ea5e9',
  iqiyi: '#10b981',
  mangotv: '#f59e0b',
  wetv: '#3b82f6',
  bilibili: '#06b6d4',
  xigua: '#ef4444',
  xiaohongshu: '#e11d48',
  jianying: '#6366f1'
};

function toast(msg, type = 'info') {
  const wrap = document.getElementById('toastWrap');
  if (!wrap) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.style.borderLeft =
    type === 'error' ? '4px solid #dc2626' : type === 'warn' ? '4px solid #d97706' : '4px solid #10b981';
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[m]));
}

function fmtNum(n) {
  if (!n || isNaN(n)) return '0';
  if (n >= 100000000) return (n / 100000000).toFixed(1) + ' ức';
  if (n >= 10000) return (n / 10000).toFixed(1) + ' vạn';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(n);
}

function fmtDur(sec) {
  if (!sec || isNaN(sec)) return '00:00';
  sec = Math.round(Number(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function fmtSizeMB(bytes) {
  if (!bytes || isNaN(bytes)) return '0.00';
  return (Number(bytes) / 1024 / 1024).toFixed(2);
}

function switchWorkspaceTab(tabId) {
  currentWorkspaceTab = tabId;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tabId);
  });
  document.querySelectorAll('.tab-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.id === `tabPane_${tabId}`);
  });
  // Bảng "Tiến trình tải & Video có sẵn" chỉ dùng cho các tab tải/lồng tiếng
  const dlSec = document.getElementById('downloadsSection');
  if (dlSec) dlSec.style.display = ['ai', 'capabilities', 'ocr'].includes(tabId) ? 'none' : '';
  // Chuyển tab luôn về đầu trang
  const main = document.querySelector('.main-area');
  if (main) main.scrollTop = 0;
  window.scrollTo(0, 0);

  if (tabId === 'dubbing') {
    loadDubbingConfig();
    populateDubVideoSelect();
  } else if (tabId === 'capabilities') {
    loadCapabilitiesMatrix(false);
  } else if (tabId === 'account') {
    pollAccountScanStatus();
  } else if (tabId === 'ai') {
    loadAiConfig();
  } else if (tabId === 'ocr') {
    loadOcrTab();
  }
}

async function init() {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();
    platforms = (data.platforms || []).map((p, i) => ({
      ...p,
      index: p.index || i + 1,
      color: p.color || PLATFORM_COLORS[p.id] || '#2563eb'
    }));
    storageConfig = data.storage || null;
    systemCapabilities = data;
    renderTopbarEngineStatus(data);
    renderCapabilitiesFromData(data);
    updateFolderLabels();
    renderPlatforms();
    await Promise.allSettled([
      loadDownloads(),
      loadDubbingConfig()
    ]);

    if (data.probeState === 'checking' || data.checking === true) {
      pollCapabilitiesUntilReady();
    }
  } catch (e) {
    toast('Lỗi kết nối máy chủ nội bộ: ' + e.message, 'error');
  }

  const urlInput = document.getElementById('urlInput');
  if (urlInput) {
    urlInput.addEventListener('input', (e) => {
      const val = e.target.value.trim();
      if (!val) return;
      for (const p of platforms) {
        if ((p.domains || []).some((d) => val.toLowerCase().includes(d))) {
          document.getElementById('detectedBadge').textContent = `Nhận diện: ${p.name}`;
          updateActivePlatformFolderDisplay(p.id);
          break;
        }
      }
    });

    urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') analyzeVideo();
    });
  }

  setInterval(() => {
    loadDownloads();
    if (document.getElementById('converterModal')?.classList.contains('open')) {
      loadConversions();
    }
    if (currentWorkspaceTab === 'account') {
      pollAccountScanStatus();
    }
    if (currentWorkspaceTab === 'dubbing') {
      loadDubbingConfig(true);
    }
    if (systemCapabilities?.probeState === 'checking' || systemCapabilities?.checking === true) {
      pollCapabilitiesUntilReady();
    }
  }, 1600);
}

let isPollingCapabilities = false;
async function pollCapabilitiesUntilReady() {
  if (isPollingCapabilities) return;
  isPollingCapabilities = true;
  try {
    for (let i = 0; i < 35; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const res = await fetch('/api/status');
      const data = await res.json();
      systemCapabilities = data;
      renderTopbarEngineStatus(data);
      renderCapabilitiesFromData(data);
      if (data.probeState === 'ready' || data.checking === false) {
        break;
      }
    }
  } catch (_) {}
  finally {
    isPollingCapabilities = false;
  }
}

function renderTopbarEngineStatus(data) {
  const badge = document.getElementById('engineStatusBadge');
  const dot = document.getElementById('engineStatusDot');
  const txt = document.getElementById('engineStatusText');
  const missingBtn = document.getElementById('missingToolsBtn');
  const missingCountEl = document.getElementById('missingToolsCount');
  if (!badge || !txt) return;

  const tools = data.tools || {};
  const readyTools = Object.values(tools).filter((t) => t && t.ready).length;
  const totalTools = Object.keys(tools).length || 5;
  const missingCritical = !tools.ytdlp?.ready || !tools.ffmpeg?.ready;
  const isChecking = data.probeState === 'checking' || data.checking === true;
  const missingTools = data.missingTools || [];

  if (missingTools.length > 0) {
    if (missingBtn) {
      missingBtn.style.display = 'inline-flex';
      if (missingCountEl) missingCountEl.textContent = String(missingTools.length);
    }
  } else if (missingBtn) {
    missingBtn.style.display = 'none';
  }

  if (isChecking && readyTools === 0) {
    badge.style.background = '#fefce8';
    badge.style.color = '#854d0e';
    badge.style.borderColor = '#fef08a';
    if (dot) dot.style.background = '#eab308';
    txt.textContent = `⏳ Đang kiểm tra công cụ nền...`;
    return;
  }

  if (missingCritical) {
    badge.style.background = '#fef2f2';
    badge.style.color = '#991b1b';
    badge.style.borderColor = '#fca5a5';
    if (dot) dot.style.background = '#dc2626';
    txt.textContent = `${data.osName || data.os}: Thiếu công cụ lõi (${readyTools}/${totalTools})`;
  } else {
    badge.style.background = '#ecfdf5';
    badge.style.color = '#047857';
    badge.style.borderColor = '#a7f3d0';
    if (dot) dot.style.background = '#10b981';
    const checkingSuffix = isChecking ? ' (Đang đồng bộ...)' : '';
    txt.textContent = `${data.osName || data.os}: ${readyTools}/${totalTools} công cụ sẵn sàng${checkingSuffix}`;
  }
}

function updateFolderLabels() {
  if (!storageConfig) return;
  const activeId = selectedPlatformId !== 'auto' ? selectedPlatformId : currentResult?.platform || null;
  updateActivePlatformFolderDisplay(activeId);
}

function updateActivePlatformFolderDisplay(platformId) {
  if (!storageConfig) return;
  const activeFolderPathEl = document.getElementById('activePlatformFolder');
  if (platformId && storageConfig.platforms && storageConfig.platforms[platformId]) {
    const pConf = storageConfig.platforms[platformId];
    if (activeFolderPathEl) activeFolderPathEl.textContent = pConf.effectiveDir;
  } else {
    if (activeFolderPathEl) activeFolderPathEl.textContent = `${storageConfig.rootDir}/<Thư_Mục_Từng_Nền_Tảng>`;
  }
}

let sidebarCollapsed = false;
try {
  sidebarCollapsed = localStorage.getItem('sidebarCollapsed') === '1';
} catch (_) {}

function applySidebarCollapsedState() {
  const ws = document.getElementById('appWorkspace') || document.querySelector('.workspace');
  const btn = document.getElementById('sidebarToggleBtn');
  if (ws && ws.classList) {
    ws.classList.toggle('sidebar-collapsed', Boolean(sidebarCollapsed));
  }
  if (btn) {
    btn.textContent = sidebarCollapsed ? '»' : '«';
    btn.title = sidebarCollapsed ? 'Mở rộng thanh 12 nền tảng' : 'Thu gọn thanh 12 nền tảng';
  }
}

function togglePlatformSidebar(force = null) {
  sidebarCollapsed = typeof force === 'boolean' ? force : !sidebarCollapsed;
  try {
    localStorage.setItem('sidebarCollapsed', sidebarCollapsed ? '1' : '0');
  } catch (_) {}
  applySidebarCollapsedState();
  setTimeout(() => {
    if (typeof renderSubEdCanvasFrame === 'function') renderSubEdCanvasFrame();
  }, 200);
}

function renderPlatforms() {
  applySidebarCollapsedState();
  const list = document.getElementById('platformList');
  if (!list) return;
  const totalFiles = Object.values(platformFileCounts).reduce((a, b) => a + b, 0);

  const autoHtml = `
    <div class="platform-item ${selectedPlatformId === 'auto' ? 'active' : ''}" onclick="selectPlatform('auto')" title="Tất cả nền tảng (${totalFiles} file đã lưu)">
      <span class="p-dot" style="background: #2563eb"></span>
      <div class="p-info">
        <div class="p-name">Tất cả nền tảng (Auto)</div>
        <div class="p-sub">Hiện toàn bộ (${totalFiles} file đã lưu)</div>
      </div>
      <span class="p-tag">ALL</span>
    </div>
  `;

  const itemsHtml = platforms
    .map((p) => {
      const folderName = storageConfig?.platforms?.[p.id]?.folderName || p.id;
      const isCustom = storageConfig?.platforms?.[p.id]?.isCustom;
      const count = platformFileCounts[p.id] || 0;
      return `
      <div class="platform-item ${selectedPlatformId === p.id ? 'active' : ''}" onclick="selectPlatform('${p.id}')" title="${escapeHtml(p.name)} — 📁 ${escapeHtml(folderName)} (${count} file)">
        <span class="p-dot" style="background: ${p.color}"></span>
        <div class="p-info">
          <div class="p-name">${escapeHtml(p.name)}</div>
          <div class="p-sub">📁 ${escapeHtml(folderName)}${isCustom ? '*' : ''} • ${count} file</div>
        </div>
        <span class="p-tag">${count > 0 ? count : '#' + p.index}</span>
      </div>
    `;
    })
    .join('');

  list.innerHTML = autoHtml + itemsHtml;
}

function selectPlatform(id) {
  selectedPlatformId = id;
  renderPlatforms();
  const p = platforms.find((x) => x.id === id);
  const badge = document.getElementById('detectedBadge');
  if (badge) {
    badge.textContent = p
      ? `Đang chọn & Lọc: ${p.name}`
      : 'Chế độ: Tất cả nền tảng (Tự động nhận diện)';
  }
  updateActivePlatformFolderDisplay(id === 'auto' ? null : id);
  loadDownloads();
}

function selectMethod(method, btn) {
  selectedMethod = method;
  document.querySelectorAll('.method-pill').forEach((el) => el.classList.remove('active'));
  btn.classList.add('active');
}

async function pasteClipboard() {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      const input = document.getElementById('urlInput');
      input.value = text;
      input.dispatchEvent(new Event('input'));
      toast('Đã dán link từ Clipboard');
    }
  } catch (e) {
    toast('Hãy nhấn Cmd+V / Ctrl+V vào ô nhập', 'warn');
  }
}

/* ---------- Tải nhiều link video riêng lẻ ---------- */
function extractAllLinksClient(text) {
  const found = String(text || '').match(/https?:\/\/[^\s"'<>，。！？、；：（）【】《》「」]+/gi) || [];
  return Array.from(new Set(found.map((u) => u.replace(/[),.;!?\]}>]+$/, '')).filter(Boolean)));
}
function updateMultiLinkCount() {
  const n = extractAllLinksClient(document.getElementById('multiLinkInput')?.value).length;
  const el = document.getElementById('multiLinkCount');
  if (el) el.textContent = `${n} link (đã bỏ trùng)`;
  const btn = document.getElementById('multiLinkStartBtn');
  if (btn) btn.textContent = n > 0 ? `🚀 Tải tất cả (${n})` : '🚀 Tải tất cả';
}
let activeLinkBatchId = null;
let linkBatchTimer = null;
function getSingleSessionCookie() {
  return (document.getElementById('singleCookieInput')?.value || '').trim();
}

function toggleSingleCookieVisibility() {
  const el = document.getElementById('singleCookieInput');
  if (el) el.classList.toggle('masked');
}

async function verifySingleBilibiliCookie() {
  const cookie = getSingleSessionCookie();
  const hint = document.getElementById('singleCookieStatusHint');
  const btn = document.getElementById('verifySingleBiliCookieBtn');
  if (!hint) return;
  if (!cookie) {
    hint.style.color = '#64748b';
    hint.textContent = 'Chưa nhập Cookie — đang dùng chế độ khách (tự cấp guest buvid3/buvid4 chống HTTP 412).';
    return;
  }
  if (btn) btn.disabled = true;
  hint.style.color = '#1d4ed8';
  hint.textContent = '⏳ Đang xác minh phiên đăng nhập & quyền VIP qua Bilibili API...';
  try {
    const res = await fetch('/api/bilibili/verify-cookie', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cookie })
    });
    const d = await res.json();
    if (!d.success) throw new Error(d.error || 'Xác minh thất bại');
    hint.style.color = d.isLogin ? '#047857' : d.authState === 'network_blocked' ? '#b45309' : '#b91c1c';
    hint.textContent = `${d.isVip ? '👑 ' : d.isLogin ? '✅ ' : '⚠️ '}${d.verifyMessage || d.message || ''}`;
  } catch (e) {
    hint.style.color = '#b91c1c';
    hint.textContent = `❌ Lỗi kiểm tra Cookie: ${e.message}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

function analyzeBilibiliPart(partUrl) {
  const input = document.getElementById('urlInput');
  if (input && partUrl) {
    input.value = partUrl;
    analyzeVideo();
  }
}

async function startMultiLinkDownload() {
  const text = document.getElementById('multiLinkInput')?.value || '';
  const links = extractAllLinksClient(text);
  if (links.length === 0) return toast('Chưa có link nào — dán mỗi dòng 1 link video.', 'warn');
  if (activeLinkBatchId) return toast('Đang có một lô tải chạy — hãy chờ hoặc bấm Dừng.', 'warn');
  try {
    const res = await fetch('/api/link-batch/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        links,
        outputFormat: document.getElementById('multiLinkFormat')?.value || 'mp4',
        concurrency: parseInt(document.getElementById('multiLinkConcurrency')?.value || '2', 10),
        cookie: getSingleSessionCookie()
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không bắt đầu được');
    activeLinkBatchId = data.batch.batchId;
    document.getElementById('multiLinkCancelBtn').style.display = 'inline-flex';
    renderLinkBatch(data.batch);
    toast(`📦 Đã đưa ${data.batch.total} link vào hàng tải (${data.batch.concurrency} link chạy cùng lúc).`);
    if (linkBatchTimer) clearInterval(linkBatchTimer);
    linkBatchTimer = setInterval(pollLinkBatch, 1200);
  } catch (e) {
    toast('Lỗi tải nhiều link: ' + e.message, 'error');
  }
}
async function pollLinkBatch() {
  if (!activeLinkBatchId) return;
  try {
    const d = await (await fetch(`/api/link-batch/status?batchId=${encodeURIComponent(activeLinkBatchId)}`)).json();
    if (!d.success) return;
    const prevDone = window.__lastLinkBatchDone || 0;
    renderLinkBatch(d.batch);
    if (d.batch.done !== prevDone) loadDownloads();
    window.__lastLinkBatchDone = d.batch.done;
    if (d.batch.status !== 'running') {
      clearInterval(linkBatchTimer);
      linkBatchTimer = null;
      activeLinkBatchId = null;
      window.__lastLinkBatchDone = 0;
      document.getElementById('multiLinkCancelBtn').style.display = 'none';
      const c = d.batch.counts || {};
      toast(`📦 Lô tải xong: ${c.completed || 0} thành công, ${c.failed || 0} lỗi${c.cancelled ? `, ${c.cancelled} đã hủy` : ''}.`, c.failed ? 'warn' : undefined);
      loadDownloads();
    }
  } catch (_) {}
}
async function cancelMultiLinkDownload() {
  if (!activeLinkBatchId) return;
  await fetch('/api/link-batch/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ batchId: activeLinkBatchId })
  });
  toast('🛑 Đang dừng lô tải...', 'warn');
  pollLinkBatch();
}
function renderLinkBatch(b) {
  const sum = document.getElementById('multiLinkSummary');
  const wrap = document.getElementById('multiLinkResults');
  if (!b || !wrap) return;
  const c = b.counts || {};
  if (sum) {
    sum.innerHTML = `<strong>${b.done}/${b.total}</strong> xong • ✅ ${c.completed || 0} thành công • ❌ ${c.failed || 0} lỗi • ⬇️ ${c.downloading || 0} đang tải • 🔍 ${c.analyzing || 0} đang phân tích • ⏳ ${c.pending || 0} chờ${c.cancelled ? ` • 🛑 ${c.cancelled} đã hủy` : ''}`;
  }
  const icon = { pending: '⏳', analyzing: '🔍', downloading: '⬇️', completed: '✅', failed: '❌', cancelled: '🛑' };
  wrap.innerHTML = b.items
    .map((it) => {
      const name = it.title || it.url;
      let sub = '';
      if (it.status === 'pending') sub = 'Đang chờ lượt';
      else if (it.status === 'analyzing') sub = 'Đang phân tích link...';
      else if (it.status === 'downloading') sub = `${it.progress || 0}% • ${escapeHtml(it.speedText || '')}${it.quality ? ` • ${escapeHtml(it.quality)}` : ''}`;
      else if (it.status === 'completed') sub = `Đã lưu: ${escapeHtml(it.outputPath || '')}${it.partialWarning ? `<br><span style="color:#d97706;">⚠️ ${escapeHtml(it.partialWarning)}</span>` : ''}`;
      else sub = `<span style="color:#b91c1c;">${escapeHtml(it.error || '')}</span>`;
      return `<div class="dl-item"><div class="dl-info">
          <div class="dl-name">${icon[it.status] || '•'} <span class="dl-platform-tag">${escapeHtml(it.platformName || '?')}</span> #${it.index} ${escapeHtml(name)}</div>
          <div class="dl-sub" style="word-break:break-all;">${sub}</div>
          ${it.status === 'downloading' ? `<div class="progress-bar"><div class="progress-fill" style="width:${it.progress || 3}%"></div></div>` : ''}
        </div></div>`;
    })
    .join('');
}

async function analyzeVideo() {
  const rawInput = document.getElementById('urlInput').value.trim();
  if (!rawInput) {
    toast('Vui lòng dán link hoặc văn bản chia sẻ video!', 'warn');
    return;
  }
  // Dán nhiều link vào ô đơn → chuyển sang tải hàng loạt
  const multi = extractAllLinksClient(rawInput);
  if (multi.length >= 2) {
    const panel = document.getElementById('multiLinkPanel');
    const ta = document.getElementById('multiLinkInput');
    if (panel) panel.open = true;
    if (ta) ta.value = multi.join('\n');
    updateMultiLinkCount();
    toast(`Phát hiện ${multi.length} link — chuyển sang "Tải nhiều link cùng lúc".`);
    return startMultiLinkDownload();
  }

  const btn = document.getElementById('analyzeBtn');
  const loader = document.getElementById('analyzeSpin');
  const text = document.getElementById('analyzeText');
  btn.disabled = true;
  loader.style.display = 'inline-block';
  text.textContent = 'Đang tự động bóc tách...';

  try {
    const res = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rawInput,
        method: selectedMethod,
        platformId: selectedPlatformId,
        cookie: getSingleSessionCookie()
      })
    });
    const payload = await res.json();
    if (!payload.success) throw new Error(payload.error || 'Phân tích thất bại');

    currentResult = payload;
    selectedStreamIndex = 0;
    if (payload.platform) {
      updateActivePlatformFolderDisplay(payload.platform);
    }
    renderResult(payload);
    const hasStream = Boolean((payload.data?.formats || []).length > 0 || payload.data?.directVideoUrl);
    if (!hasStream) {
      toast(`⚠️ Chưa lấy được luồng tải từ ${payload.platformName}. Xem lý do ở khung kết quả.`, 'warn');
    } else if (payload.data?.accessInfo?.isPreviewOnly) {
      toast(`⚠️ ${payload.platformName}: chỉ có bản xem thử (thiếu quyền VIP / Sạc pin UPOWER).`, 'warn');
    } else {
      toast(`Đã trích xuất thành công từ ${payload.platformName}!`);
    }
  } catch (e) {
    toast('Lỗi: ' + e.message, 'error');
  } finally {
    btn.disabled = false;
    loader.style.display = 'none';
    text.textContent = 'Trích xuất & Tải';
  }
}

function renderResult(payload) {
  document.getElementById('resultCard').classList.add('visible');
  const info = payload.data || {};
  const color = PLATFORM_COLORS[payload.platform] || '#2563eb';

  const pTag = document.getElementById('resPlatformTag');
  pTag.textContent = payload.platformName || payload.platform;
  pTag.style.background = color + '18';
  pTag.style.color = color;

  document.getElementById('resStrategyTag').textContent = `Engine: ${info.engine || 'Auto'}`;
  document.getElementById('resMethodTag').textContent = `Chế độ: ${(payload.selectedMethod || 'auto').toUpperCase()}`;
  document.getElementById('resIdTag').textContent = info.videoId ? `ID: ${info.videoId}` : '';

  document.getElementById('resTitle').textContent = info.title || 'Không có tiêu đề';

  const warnBox = document.getElementById('resAccessWarningBox');
  if (warnBox) {
    const warnMsg = info.accessInfo?.userMessage || (info.requiresAuthOrGeo && info.authHint ? `Không lấy được luồng video: ${info.authHint}` : '');
    if (warnMsg) {
      const isErr = info.accessInfo?.status === 'region_blocked' || info.accessInfo?.status === 'restricted' || info.requiresAuthOrGeo;
      warnBox.style.background = isErr ? '#fef2f2' : '#fffbeb';
      warnBox.style.borderColor = isErr ? '#fca5a5' : '#fcd34d';
      warnBox.style.color = isErr ? '#991b1b' : '#92400e';
      warnBox.textContent = `${isErr ? '🚫 ' : '⚠️ '}${warnMsg}`;
      warnBox.style.display = 'block';
    } else {
      warnBox.style.display = 'none';
    }
  }

  const partsWrap = document.getElementById('resBiliPartsWrap');
  const partsList = document.getElementById('resBiliPartsList');
  const partsCount = document.getElementById('resBiliPartsCount');
  if (partsWrap && partsList) {
    const pages = Array.isArray(info.pages) ? info.pages : [];
    if (payload.platform === 'bilibili' && pages.length > 1) {
      if (partsCount) partsCount.textContent = `${pages.length} phần • đang chọn P${info.selectedPageNum || 1}`;
      partsList.innerHTML = pages
        .map((pg) => {
          const active = Number(pg.page) === Number(info.selectedPageNum || 1);
          return `<button type="button" class="btn-sm" style="${active ? 'background:#06b6d4;color:#fff;border-color:#06b6d4;' : ''}" title="${escapeHtml(pg.title || '')}" onclick="analyzeBilibiliPart('${escapeHtml(pg.url || '')}')">P${pg.page}: ${escapeHtml(String(pg.title || '').slice(0, 22))}</button>`;
        })
        .join('');
      partsWrap.style.display = 'block';
    } else {
      partsWrap.style.display = 'none';
      partsList.innerHTML = '';
    }
  }
  document.getElementById('resAuthor').textContent = info.author || 'Unknown';
  document.getElementById('resDuration').textContent = fmtDur(info.duration);
  document.getElementById('resViews').textContent = fmtNum(info.stats?.views || info.stats?.playCount);
  document.getElementById('resLikes').textContent = fmtNum(info.stats?.likes || info.stats?.diggCount);
  document.getElementById('resComments').textContent = fmtNum(info.stats?.comments || info.stats?.commentCount);

  const saveDirEl = document.getElementById('resSaveFolder');
  if (saveDirEl) {
    saveDirEl.textContent = payload.saveDir || storageConfig?.platforms?.[payload.platform]?.effectiveDir || '';
  }

  const synthWrap = document.getElementById('synthesizedLinksBox');
  if (synthWrap && payload.synthesizedLinks) {
    const links = payload.synthesizedLinks;
    synthWrap.innerHTML = `
      <div class="synth-row">
        <span class="synth-badge">Clean Link</span>
        <input class="synth-input" readonly value="${escapeHtml(links.cleanUrl || '')}" />
        <button class="btn-mini" onclick="copyText('${escapeHtml(links.cleanUrl || '')}')">Copy</button>
      </div>
      <div class="synth-row">
        <span class="synth-badge utm">Auto-UTM</span>
        <input class="synth-input" readonly value="${escapeHtml(links.utmUrl || links.mobileUrl || '')}" />
        <button class="btn-mini" onclick="copyText('${escapeHtml(links.utmUrl || links.mobileUrl || '')}')">Copy</button>
      </div>
      ${
        links.embedUrl
          ? `
      <div class="synth-row">
        <span class="synth-badge embed">oEmbed</span>
        <input class="synth-input" readonly value="${escapeHtml(links.embedUrl)}" />
        <button class="btn-mini" onclick="copyText('${escapeHtml(links.embedUrl)}')">Copy</button>
      </div>`
          : ''
      }
    `;
  }

  renderPreviewStage(payload, selectedStreamIndex);

  const sList = document.getElementById('streamsList');
  const streams = info.formats || [];
  document.getElementById('streamCountLabel').textContent = `${streams.length} luồng khả dụng`;

  if (streams.length === 0) {
    const emptyReason = info.accessInfo?.userMessage || info.authHint;
    sList.innerHTML = emptyReason
      ? `<div class="empty-hint" style="color:#991b1b;">Không có luồng tải khả dụng. ${escapeHtml(emptyReason)}</div>`
      : `<div class="empty-hint">Hệ thống sẽ tự động tải qua yt-dlp / WebKit Sniffer khi bấm Tải Video.</div>`;
  } else {
    sList.innerHTML = streams
      .map((s, idx) => {
        const isDirect =
          s.url && !s.url.includes('bilibili.com/video') && !s.url.includes('youku.com/v_show') && !s.isDashM4s;
        return `
        <div class="stream-item ${idx === selectedStreamIndex ? 'selected' : ''}" onclick="selectStream(${idx})">
          <div>
            <span class="s-badge ${s.ext === 'm3u8' ? 'hls' : ''}">${escapeHtml((s.ext || 'mp4').toUpperCase())}</span>
            <span class="s-quality">${escapeHtml(s.quality || 'HD')}</span>
            <span class="s-meta">${s.width ? `${s.width}x${s.height}` : ''}</span>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            ${
              isDirect && s.ext !== 'm3u8'
                ? `<button class="btn-sm" onclick="event.stopPropagation(); previewStreamIndex(${idx})">▶ Xem thử</button>`
                : ''
            }
            <button class="btn-sm" onclick="event.stopPropagation(); copyStreamUrl(${idx})">📋 Copy URL</button>
          </div>
        </div>
      `;
      })
      .join('');
  }

  const lockedHint = document.getElementById('resLockedQualitiesHint');
  if (lockedHint) {
    const locked = Array.isArray(info.lockedQualities) ? info.lockedQualities : [];
    if (locked.length > 0) {
      lockedHint.textContent = `🔒 Chất lượng cao hơn cần Cookie đăng nhập / VIP Bilibili: ${locked.map((q) => q.qualityLabel).join(', ')}.`;
      lockedHint.style.display = 'block';
    } else {
      lockedHint.style.display = 'none';
    }
  }
}

function renderPreviewStage(payload, streamIdx = 0) {
  const stage = document.getElementById('previewStage');
  const info = payload.data || {};
  const streams = info.formats || [];
  const chosen = streams[streamIdx] || streams[0];
  const referer = info.downloadHeaders?.Referer || payload.resolvedUrl || '';
  const coverProxy = info.cover
    ? `/api/proxy-media?url=${encodeURIComponent(info.cover)}&referer=${encodeURIComponent(referer)}`
    : '';

  const playUrl = chosen?.url || info.directVideoUrl || '';
  const canPlayDirect =
    playUrl &&
    !chosen?.isDashM4s &&
    !playUrl.includes('.m4s') &&
    (playUrl.includes('.mp4') ||
      playUrl.includes('douyinvod') ||
      playUrl.includes('xhscdn') ||
      playUrl.includes('kwaicdn') ||
      playUrl.includes('kwimgs') ||
      playUrl.includes('ppx')) &&
    chosen?.ext !== 'm3u8';

  if (canPlayDirect) {
    const videoProxy = `/api/proxy-media?url=${encodeURIComponent(playUrl)}&referer=${encodeURIComponent(referer)}`;
    stage.innerHTML = `
      <video controls autoplay playsinline poster="${coverProxy}">
        <source src="${videoProxy}" type="video/mp4">
      </video>
      <div class="preview-toolbar">
        ${payload.embedUrl ? `<button class="preview-pill" onclick="switchToOembed()">🌐 Chuyển sang oEmbed Player</button>` : ''}
      </div>
    `;
  } else if (info.cover) {
    stage.innerHTML = `
      <img class="cover-img" src="${coverProxy}" alt="Cover" onerror="this.style.display='none'" />
      <div class="preview-toolbar">
        ${payload.embedUrl ? `<button class="preview-pill" onclick="switchToOembed()">▶ Mở oEmbed Player</button>` : ''}
      </div>
    `;
  } else if (payload.embedUrl) {
    switchToOembed();
  } else {
    stage.innerHTML = `<div style="color:#94a3b8;font-size:13px;padding:20px;text-align:center;">Nhấn "Tải về Thư mục Nền tảng" để tải và phát trực tiếp từ ổ cứng</div>`;
  }
}

function previewStreamIndex(idx) {
  if (!currentResult) return;
  selectedStreamIndex = idx;
  renderPreviewStage(currentResult, idx);
}

function switchToOembed() {
  if (!currentResult?.embedUrl) return;
  const stage = document.getElementById('previewStage');
  stage.innerHTML = `
    <iframe src="${currentResult.embedUrl}" allowfullscreen allow="autoplay; encrypted-media"></iframe>
    <div class="preview-toolbar">
      <button class="preview-pill" onclick="renderPreviewStage(currentResult, selectedStreamIndex)">🔙 Quay lại Preview gốc</button>
    </div>
  `;
}

function selectStream(idx) {
  selectedStreamIndex = idx;
  renderResult(currentResult);
}

function copyText(txt) {
  if (!txt) return;
  navigator.clipboard.writeText(txt);
  toast('Đã sao chép vào Clipboard!');
}

function copyStreamUrl(idx) {
  const s = currentResult?.data?.formats?.[idx];
  if (s?.url) {
    navigator.clipboard.writeText(s.url);
    toast('Đã sao chép URL luồng video!');
  }
}

function exportMetadataJson() {
  if (!currentResult) return;
  const blob = new Blob([JSON.stringify(currentResult, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${currentResult.platform}_${currentResult.data?.videoId || Date.now()}_metadata.json`;
  a.click();
  toast('Đã xuất file JSON Metadata!');
}

let isTriggeringDownload = false;
async function triggerDownload() {
  if (!currentResult || isTriggeringDownload) return;
  isTriggeringDownload = true;

  const dlBtn = document.getElementById('downloadMainBtn');
  if (dlBtn) dlBtn.disabled = true;

  const info = currentResult.data || {};
  const streams = info.formats || [];
  const chosen = streams[selectedStreamIndex] || streams[0] || null;
  const directUrl =
    chosen && chosen.ext !== 'm3u8' && !chosen.isDashM4s && chosen.url ? chosen.url : info.directVideoUrl || '';
  const outputFormat = document.getElementById('downloadFormatSelect')?.value || 'mp4';

  try {
    const res = await fetch('/api/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        platform: currentResult.platform || 'douyin',
        title: info.title || 'video',
        videoId: info.videoId || '',
        directVideoUrl: directUrl,
        targetUrl: currentResult.synthesizedLinks?.cleanUrl || currentResult.resolvedUrl,
        formatId: chosen?.formatId || '',
        hasAudio: chosen ? chosen.hasAudio : true,
        requiresYtDlpMerge: Boolean(info.requiresYtDlpMerge || chosen?.isDashM4s || chosen?.hasAudio === false),
        outputFormat,
        headers: chosen?.headers || info.downloadHeaders || {},
        cookie: getSingleSessionCookie(),
        biliStream: chosen?.biliStream || null,
        biliAudioStream: chosen?.biliAudioStream || null,
        metadata: currentResult
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể bắt đầu tải');

    if (data.alreadyDownloading) {
      toast('⚠️ Video này đang được tải xuống rồi! Bạn có thể nhấn "Dừng / Hủy tải" ở bên dưới.', 'warn');
    } else {
      const folderName =
        storageConfig?.platforms?.[currentResult.platform]?.folderName || currentResult.platformName || '';
      toast(`🚀 Đang tải & xác minh (.${outputFormat.toUpperCase()}) vào thư mục [${folderName}]...`);
    }
    loadDownloads();
  } catch (e) {
    toast('Lỗi khởi tạo tải: ' + e.message, 'error');
  } finally {
    setTimeout(() => {
      isTriggeringDownload = false;
      if (dlBtn) dlBtn.disabled = false;
    }, 500);
  }
}

async function cancelDownload(jobId) {
  try {
    const res = await fetch('/api/download/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId })
    });
    const data = await res.json();
    if (data.success) {
      toast('🛑 Đã dừng tác vụ tải/chuyển đổi.', 'warn');
      loadDownloads();
    } else {
      toast('Không thể hủy: ' + (data.message || ''), 'error');
    }
  } catch (e) {
    toast('Lỗi khi hủy tải: ' + e.message, 'error');
  }
}

async function removeDownload(jobId, filePath, deleteFromDisk = false) {
  try {
    await fetch('/api/download/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, filePath, deleteFromDisk })
    });
    loadDownloads();
  } catch (e) {
    toast('Lỗi xóa mục: ' + e.message, 'error');
  }
}

/**
 * Hiển thị danh sách Tiến trình tải & File có sẵn — Tự động LỌC RIÊNG theo nền tảng đang chọn ở Sidebar
 */
async function loadDownloads() {
  try {
    const res = await fetch('/api/downloads');
    const data = await res.json();
    const list = document.getElementById('downloadsList');
    const allJobs = data.activeJobs || [];
    const allFiles = data.savedFiles || [];
    allSavedFilesCache = allFiles;

    if (data.batchQueue) {
      const bq = data.batchQueue;
      const bqEl = document.getElementById('batchQueueBadge');
      if (bqEl) {
        bqEl.textContent = `Hàng đợi: ${bq.pendingCount || 0} chờ • ${bq.runningCount || 0} đang chạy (Tối đa ${bq.maxConcurrent || 2} luồng)`;
      }
    }

    const counts = {};
    for (const f of allFiles) {
      counts[f.platformId] = (counts[f.platformId] || 0) + 1;
    }
    const countsChanged = JSON.stringify(counts) !== JSON.stringify(platformFileCounts);
    platformFileCounts = counts;
    if (countsChanged) {
      renderPlatforms();
      if (currentWorkspaceTab === 'dubbing') {
        populateDubVideoSelect();
      }
    }

    const isFiltered = selectedPlatformId !== 'auto';
    const selectedPlatformObj = platforms.find((p) => p.id === selectedPlatformId);

    const jobs = isFiltered ? allJobs.filter((j) => j.platform === selectedPlatformId) : allJobs;
    const files = isFiltered ? allFiles.filter((f) => f.platformId === selectedPlatformId) : allFiles;

    const titleEl = document.getElementById('dlSectionTitle');
    const badgeEl = document.getElementById('dlFilterBadge');
    const showAllBtn = document.getElementById('showAllFilterBtn');

    if (isFiltered && selectedPlatformObj) {
      if (titleEl) titleEl.textContent = `Tiến trình tải & Video có sẵn của ${selectedPlatformObj.name}`;
      if (badgeEl) {
        badgeEl.textContent = `Đang lọc riêng: ${selectedPlatformObj.name}`;
        badgeEl.style.background = (selectedPlatformObj.color || '#2563eb') + '18';
        badgeEl.style.color = selectedPlatformObj.color || '#2563eb';
      }
      if (showAllBtn) showAllBtn.style.display = 'inline-flex';
    } else {
      if (titleEl) titleEl.textContent = 'Tiến trình tải & Video có sẵn (Tất cả 12 nền tảng)';
      if (badgeEl) {
        badgeEl.textContent = 'Đang hiện: Tất cả nền tảng';
        badgeEl.style.background = '';
        badgeEl.style.color = '';
      }
      if (showAllBtn) showAllBtn.style.display = 'none';
    }

    const runningCount = jobs.filter((j) => j.status === 'downloading').length;
    document.getElementById('dlStatLabel').textContent = `${runningCount} đang tải • ${files.length} file có sẵn`;

    if (jobs.length === 0 && files.length === 0) {
      list.innerHTML = isFiltered
        ? `<div class="empty-hint">Chưa có video nào được tải của nền tảng <strong>${escapeHtml(selectedPlatformObj?.name || selectedPlatformId)}</strong>.<br/><span style="font-size:12px;color:#64748b;">Hãy dán link ${escapeHtml(selectedPlatformObj?.name || '')} ở trên để tải, hoặc bấm "Hiện tất cả 12 nền tảng".</span></div>`
        : `<div class="empty-hint">Chưa có lịch sử tải xuống.</div>`;
      return;
    }

    const activeFileNames = new Set(jobs.map((j) => j.fileName));
    // Tra cứu nhanh các video đã hoàn thành lồng tiếng: video gốc -> đường dẫn bản lồng tiếng
    const completedDubBySource = new Map();
    for (const dj of dubbingCatalog.jobs || []) {
      if (dj.status === 'completed' && (dj.outputPath || dj.outputVideoPath)) {
        const outP = dj.outputPath || dj.outputVideoPath;
        if (dj.videoPath) completedDubBySource.set(dj.videoPath, outP);
        completedDubBySource.set(outP, outP);
      }
    }

    const jobsHtml = jobs
      .map((j) => {
        const pName = j.platformName || j.platform?.toUpperCase() || '';
        const isRunning = j.status === 'downloading';
        const isCancelled = j.status === 'cancelled';
        const isDone = j.status === 'completed';
        const isFailed = j.status === 'failed';
        const extUpper = (j.ext || j.desiredFormat || 'mp4').toUpperCase();
        const dubbedPathForJob = isDone && j.outputPath ? completedDubBySource.get(j.outputPath) || '' : '';

        return `
        <div class="dl-item">
          <div class="dl-info">
            <div class="dl-name">
              <span class="dl-platform-tag">${escapeHtml(pName)}</span>
              <span class="s-badge" style="margin-right:2px;">.${escapeHtml(extUpper)}</span>
              ${escapeHtml(j.title || j.fileName)}
            </div>
            <div class="dl-sub">
              ${isRunning ? `🔄 Đang xử lý (${j.progress || 0}% • ${escapeHtml(j.speedText || '')}) — Lưu tại: ${escapeHtml(j.saveDir || '')}` : ''}
              ${isDone ? (j.isPreviewOnly ? `⚠️ Chỉ tải được bản xem thử (${fmtSizeMB(j.totalBytes)} MB • ${escapeHtml(j.audioStatusText || '')}) — 📁 ${escapeHtml(j.outputPath || '')}` : `✅ Hoàn tất (${fmtSizeMB(j.totalBytes)} MB • ${escapeHtml(j.integritySummary || j.audioStatusText || 'Đã xác minh')}) — 📁 ${escapeHtml(j.outputPath || '')}`) : ''}
              ${isDone && j.partialWarning ? `<br><span style="color:var(--warn, #d97706);">⚠️ ${escapeHtml(j.partialWarning)}</span>` : ''}
              ${isCancelled ? `🛑 ${escapeHtml(j.error || j.speedText || 'Đã dừng / hủy tải theo yêu cầu')}` : ''}
              ${isFailed ? `❌ Lỗi: ${escapeHtml(j.error || 'Không xác định')}` : ''}
            </div>
          ${isRunning ? `<div class="progress-bar"><div class="progress-fill" style="width:${j.progress || 5}%"></div></div>` : ''}
          </div>
          <div class="dl-actions">
            ${
              isRunning
                ? `<button class="btn-danger-sm" onclick="cancelDownload('${escapeHtml(j.jobId)}')">⏹ Dừng / Hủy</button>`
                : ''
            }
            ${
              isDone && j.outputPath
                ? `
              <button class="btn-sm" onclick="playDownloadedVideo('${escapeHtml(j.outputPath)}', '${escapeHtml(j.title || j.fileName)}')">▶ Phát</button>
              ${
                dubbedPathForJob
                  ? `<button class="btn-sm" style="border-color:#c7d2fe;background:#eef2ff;color:#4338ca;" onclick="openSubtitleEditorForFile('${escapeHtml(dubbedPathForJob)}')">🎬 Phụ đề</button>`
                  : `<button class="btn-sm" style="border-color:#a7f3d0;color:#047857;" onclick="openDubbingForFile('${escapeHtml(j.outputPath)}')">🎙️ Lồng tiếng</button>`
              }
              <button class="btn-sm" onclick="openConverterForFile('${escapeHtml(j.outputPath)}')">🔄 Đổi định dạng</button>
              <button class="btn-sm" onclick="openFileInFinder('${escapeHtml(j.outputPath)}')">📂 Mở thư mục</button>
            `
                : ''
            }
            ${
              !isRunning
                ? `<button class="btn-icon-sm" title="Xóa khỏi danh sách hiển thị" onclick="removeDownload('${escapeHtml(j.jobId)}', '', false)">✕</button>`
                : ''
            }
          </div>
        </div>
      `;
      })
      .join('');

    const filesHtml = files
      .filter((f) => !activeFileNames.has(f.fileName))
      .map((f) => {
        const pName = f.platformName || f.folderName || f.platformId || 'Root';
        const extUpper = (f.ext || 'mp4').toUpperCase();
        const dubBadge = f.isDubbed
          ? `<span class="cap-pill verified" style="margin-right:4px;">🎙️ ${escapeHtml(f.audioStatusText || 'Bản Lồng Tiếng')}</span>`
          : f.audioStatusText
          ? `<span class="badge" style="font-size:10px;">${escapeHtml(f.audioStatusText)}</span>`
          : '';
        const isVideo = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'flv', 'm4v', 'ts'].includes(String(f.ext || '').toLowerCase());
        const thumbHtml = isVideo
          ? `<img class="dl-thumb" loading="lazy" alt="" src="/api/thumb?path=${encodeURIComponent(f.filePath)}" title="Bấm để phát" onclick="playDownloadedVideo('${escapeHtml(f.filePath)}', '${escapeHtml(f.fileName)}')" onerror="thumbFailed(this)" />`
          : `<div class="dl-thumb dl-thumb-empty">${f.ext === 'mp3' || f.ext === 'm4a' || f.ext === 'wav' ? '🎵' : '📄'}</div>`;
        // Tên dễ đọc: bỏ "douyin_7698977781489486566_" ở đầu, "_50301" và đuôi file ở cuối
        const displayTitle =
          f.title ||
          String(f.fileName || '')
            .replace(/\.[a-z0-9]{2,4}$/i, '')
            .replace(/^[a-z]+_[0-9A-Za-z=]{6,}_/, '')
            .replace(/(?:_\d{5})?_Dubbed_([A-Z]{2})_\d{5}$/, ' (lồng tiếng $1)')
            .replace(/_\d{5}$/, '')
            .trim() ||
          f.fileName;
        const canProcessVideo = f.ext === 'mp4' || f.ext === 'mov' || f.ext === 'mkv' || f.ext === 'webm';
        const dubbedTargetForFile = f.isDubbed ? f.filePath : completedDubBySource.get(f.filePath) || '';
        return `
          <div class="dl-item">
            ${thumbHtml}
            <div class="dl-info">
              <div class="dl-name">
                <span class="dl-platform-tag">${escapeHtml(pName)}</span>
                <span class="s-badge" style="margin-right:2px;">${escapeHtml(extUpper)}</span>
                ${dubBadge}
              </div>
              <div class="dl-title" title="${escapeHtml(f.fileName)}">${escapeHtml(displayTitle)}</div>
              <div class="dl-sub" title="${escapeHtml(f.filePath)}">📦 ${fmtSizeMB(f.fileSize)} MB • 📁 ${escapeHtml(f.folderName || '')}</div>
            </div>
            <div class="dl-actions">
              <button class="btn-sm" onclick="playDownloadedVideo('${escapeHtml(f.filePath)}', '${escapeHtml(f.fileName)}')">▶ Phát</button>
              ${
                canProcessVideo
                  ? dubbedTargetForFile
                    ? `<button class="btn-sm" style="border-color:#c7d2fe;background:#eef2ff;color:#4338ca;" onclick="openSubtitleEditorForFile('${escapeHtml(dubbedTargetForFile)}')" title="Video đã hoàn thành lồng tiếng — bấm để chuyển sang Phụ đề & Smart Blur (tự dùng lại Cache OCR & Timestamp đã dịch)">🎬 Phụ đề</button>`
                    : `<button class="btn-sm" style="border-color:#a7f3d0;color:#047857;" onclick="openDubbingForFile('${escapeHtml(f.filePath)}')">🎙️ Lồng tiếng</button>`
                  : ''
              }
              <button class="btn-sm" style="border-color:#93c5fd;color:#1d4ed8;" onclick="openConverterForFile('${escapeHtml(f.filePath)}')">🔄 Đổi định dạng</button>
              <button class="btn-sm" onclick="openFileInFinder('${escapeHtml(f.filePath)}')">📂 Hiện file</button>
              <button class="btn-icon-sm" title="Xóa file khỏi ổ cứng" onclick="if(confirm('Xóa file video này khỏi ổ cứng?')) removeDownload('', '${escapeHtml(f.filePath)}', true)">🗑</button>
            </div>
          </div>
        `;
      })
      .join('');

    list.innerHTML = jobsHtml + filesHtml;
  } catch (e) {
    console.error("[loadDownloads] Lỗi hiển thị danh sách tải:", e);
  }
}

function playDownloadedVideo(filePath, title) {
  switchWorkspaceTab('single');
  document.getElementById('resultCard').classList.add('visible');
  const stage = document.getElementById('previewStage');
  const ext = filePath.split('.').pop()?.toLowerCase();
  if (ext === 'gif') {
    stage.innerHTML = `<img class="cover-img" src="/api/play-local?path=${encodeURIComponent(filePath)}" />`;
  } else {
    stage.innerHTML = `
      <video controls autoplay playsinline src="/api/play-local?path=${encodeURIComponent(filePath)}"></video>
    `;
  }
  if (title) document.getElementById('resTitle').textContent = title;
  toast('Đang phát trực tiếp file từ ổ cứng!');
}

async function openDownloadsFolder(platformId = null) {
  try {
    const activePid =
      platformId || (selectedPlatformId !== 'auto' ? selectedPlatformId : currentResult?.platform || null);
    await fetch('/api/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platformId: activePid })
    });
  } catch (_) {}
}

async function openFileInFinder(filePath) {
  try {
    await fetch('/api/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath })
    });
  } catch (_) {}
}

// ================= TAB 2: QUÉT DANH SÁCH VIDEO TÀI KHOẢN & TẢI HÀNG LOẠT =================
function toggleAccountCookieBox() {
  const checked = document.getElementById('accConsentCookieCheck')?.checked;
  const wrap = document.getElementById('accCookieInputWrap');
  if (wrap) wrap.style.display = checked ? 'block' : 'none';
}

function toggleCookieVisibility() {
  const input = document.getElementById('accCookieInput');
  if (!input) return;
  if (input.tagName === 'TEXTAREA') {
    input.classList.toggle('masked');
  } else {
    input.type = input.type === 'password' ? 'text' : 'password';
  }
}

function validateCurrentCookieInput() {
  const cookie = (document.getElementById('accCookieInput')?.value || '').trim();
  const platformId = document.getElementById('accPlatformSelect')?.value || 'auto';
  const hint = document.getElementById('accCookieStatusHint');
  if (!hint) return;

  if (!cookie) {
    hint.innerHTML = '<span style="color:#b91c1c;font-weight:600;">Chưa có Cookie nào được nhập.</span>';
    return;
  }

  let format = 'Chuỗi Header tiêu chuẩn (key=val)';
  if ((cookie.startsWith('[') && cookie.endsWith(']')) || (cookie.startsWith('{') && cookie.endsWith('}'))) {
    format = 'JSON Cookie';
  } else if (/^curl\s+/i.test(cookie)) {
    format = 'Lệnh cURL (Tự tách Header Cookie)';
  } else if (cookie.includes('\t') || cookie.includes('#HttpOnly_') || cookie.includes('# Netscape') || cookie.includes('.douyin.com')) {
    format = 'Netscape cookies.txt (Giữ nguyên các dòng #HttpOnly_)';
  }

  const hasDouyinAuth = /(sessionid|sessionid_ss|sid_tt|uid_tt|ttwid)=/i.test(cookie) || /sessionid|sid_tt|ttwid/i.test(cookie);
  const hasDoubleQuotes = (cookie.startsWith('"') && cookie.endsWith('"')) || (cookie.startsWith("'") && cookie.endsWith("'"));
  hint.innerHTML = `
    <span style="color:#047857;font-weight:600;">✓ Định dạng nhận diện: ${format}</span>
    ${hasDouyinAuth ? ' • <span style="color:#047857;">✓ Phát hiện khóa phiên (sessionid/ttwid)</span>' : ''}
    ${hasDoubleQuotes ? ' • <span style="color:#d97706;">Lưu ý: Sẽ tự động loại bỏ cặp dấu nháy thừa ở 2 đầu.</span>' : ''}
    <div style="margin-top:3px;color:#475569;font-size:11px;">
      🔒 <strong>Bảo vệ an toàn:</strong> Cookie chỉ giữ trong bộ nhớ phiên, KHÔNG ghi vào file log hay metadata, và chỉ được đính kèm khi gửi request tới đúng miền của nền tảng <code>${escapeHtml(platformId.toUpperCase())}</code>.
    </div>
  `;
}

async function openUrlInExternalBrowser(url) {
  if (!url) return;
  try {
    const res = await fetch('/api/open-external-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể mở URL');
    toast('🌐 Đã mở trang trong trình duyệt mặc định để bạn tự xác minh, sau đó hãy dán Cookie mới vào đây.');
  } catch (e) {
    toast('Lỗi mở trình duyệt: ' + e.message, 'error');
  }
}

function renderAccountPreviewBox(data) {
  const box = document.getElementById('accPreviewBox');
  if (!box || !data) return;
  box.style.display = 'block';

  const statusMap = {
    verified: { code: 'verified', label: 'đã kiểm tra' },
    supported: { code: 'verified', label: 'đã kiểm tra' },
    conditional: { code: 'conditional', label: 'có điều kiện' },
    unsupported: { code: 'unsupported', label: 'chưa hỗ trợ quét tài khoản' },
    missing_tool: { code: 'missing_tool', label: 'thiếu công cụ' }
  };
  const st = statusMap[data.statusCode || data.supportStatus] || { code: 'conditional', label: data.supportLabel || 'có điều kiện' };

  const acc = data.account || {};
  const hasProfile = Boolean(data.profileIdentified ?? acc.profileIdentified);
  const profileUrl = data.profileUrl || acc.profileUrl || '';
  const avatarHtml = acc.avatar
    ? `<img src="/api/proxy-media?url=${encodeURIComponent(acc.avatar)}&referer=${encodeURIComponent(profileUrl)}" style="width:48px;height:48px;border-radius:50%;object-fit:cover;border:2px solid #e2e8f0;flex-shrink:0;" onerror="this.style.display='none'" />`
    : `<div style="width:48px;height:48px;border-radius:50%;background:#e2e8f0;display:flex;align-items:center;justify-content:center;font-size:20px;flex-shrink:0;">👤</div>`;

  const cookieHintHtml = data.cookieStatus?.provided
    ? `<div style="font-size:11.5px;color:${data.cookieStatus.valid ? (data.cookieStatus.verifiedAuth ? '#047857' : '#b45309') : '#b91c1c'};margin-top:3px;">
        🔐 Trạng thái Cookie: <strong>${data.cookieStatus.valid ? escapeHtml(data.cookieStatus.message || 'Hợp lệ & Đã áp dụng cho phiên này') : 'Không hợp lệ: ' + escapeHtml(data.cookieStatus.message || '')}</strong>
       </div>`
    : '';

  const profileStatusBadge = hasProfile
    ? `<span class="cap-pill verified" style="font-size:11px;">✓ Đã xác minh thông tin hồ sơ</span>`
    : `<span class="cap-pill conditional" style="font-size:11px;">⚠️ Chỉ phân tích URL mục tiêu (Chưa xác minh hồ sơ chi tiết)</span>`;

  const captchaBtnHtml =
    data.hasCaptcha && profileUrl
      ? `<button type="button" class="btn-outline" style="height:36px;padding:0 12px;" data-url="${escapeHtml(profileUrl)}" onclick="openUrlInExternalBrowser(this.dataset.url)">🌐 Mở trang trên Trình duyệt</button>`
      : '';

  const canScan = data.canStartScan !== false;
  box.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
      <div style="display:flex;align-items:center;gap:12px;min-width:0;flex:1 1 340px;">
        ${avatarHtml}
        <div style="min-width:0;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span style="font-size:14px;font-weight:700;color:#0f172a;">${escapeHtml(acc.accountName || data.displayHandle || 'Tài khoản')}</span>
            <span class="badge primary">${escapeHtml(data.platformName || '')}</span>
            ${renderCapPillHtml(st.code, data.supportLabel || st.label)}
            ${profileStatusBadge}
          </div>
          <div style="font-size:12px;color:#475569;margin-top:2px;">
            🆔 UID: <code>${escapeHtml(acc.accountId || data.accountId || 'Chưa rõ')}</code>
            ${acc.videoCount !== null && acc.videoCount !== undefined ? ` • 📹 ${fmtNum(acc.videoCount)} video` : ''}
            ${acc.followerCount !== null && acc.followerCount !== undefined ? ` • 👥 ${fmtNum(acc.followerCount)} người theo dõi` : ''}
          </div>
          <div style="font-size:11.5px;color:#64748b;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:550px;">
            🔗 <code>${escapeHtml(profileUrl)}</code>
          </div>
          ${cookieHintHtml}
          ${
            data.reason
              ? `<div style="font-size:11.5px;color:${canScan ? '#047857' : '#b91c1c'};margin-top:4px;font-weight:600;">ℹ️ ${escapeHtml(data.reason)}</div>`
              : ''
          }
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        ${captchaBtnHtml}
        ${
          canScan
            ? `<button class="btn-primary" style="height:38px;padding:0 18px;" onclick="startAccountScan(false)">🚀 Bắt đầu Quét Ngay</button>`
            : `<span class="cap-pill unsupported">Nền tảng này chỉ hỗ trợ tải video lẻ</span>`
        }
      </div>
    </div>
  `;
}

function renderCapPillHtml(statusCode, statusLabel) {
  const cls = ['verified', 'conditional', 'unsupported', 'missing_tool'].includes(statusCode)
    ? statusCode
    : 'conditional';
  return `<span class="cap-pill ${cls}">${escapeHtml(statusLabel || statusCode)}</span>`;
}

async function previewAccount() {
  const rawInput = document.getElementById('accInputUrl')?.value.trim();
  const platformId = document.getElementById('accPlatformSelect')?.value || 'auto';
  const userConsentedCookie = Boolean(document.getElementById('accConsentCookieCheck')?.checked);
  const cookie = userConsentedCookie ? (document.getElementById('accCookieInput')?.value || '').trim() : '';

  if (!rawInput) {
    toast('Vui lòng nhập URL trang tài khoản hoặc UID người dùng!', 'warn');
    return;
  }

  try {
    toast('🔍 Đang kiểm tra URL & thông tin hồ sơ tài khoản...');
    const res = await fetch('/api/account/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawInput, platformId, cookie, userConsentedCookie })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể nhận diện hồ sơ');
    renderAccountPreviewBox(data);
  } catch (e) {
    toast('Lỗi nhận diện tài khoản: ' + e.message, 'error');
  }
}

async function startAccountScan(refresh = false) {
  const rawInput = document.getElementById('accInputUrl')?.value.trim();
  const platformId = document.getElementById('accPlatformSelect')?.value || 'auto';
  const maxPages = parseInt(document.getElementById('accMaxPages')?.value || '2', 10);
  const userConsentedCookie = Boolean(document.getElementById('accConsentCookieCheck')?.checked);
  const cookie = userConsentedCookie ? (document.getElementById('accCookieInput')?.value || '').trim() : '';

  if (!rawInput) {
    toast('Vui lòng nhập URL trang tài khoản hoặc UID!', 'warn');
    return;
  }

  try {
    const res = await fetch('/api/account/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rawInput,
        platformId,
        maxPages,
        refresh,
        existingScanId: refresh ? null : currentAccountScan?.scanId || null,
        userConsentedCookie,
        cookie
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể quét tài khoản');

    const prevScanId = currentAccountScan?.scanId || null;
    currentAccountScan = data.scan;
    // Phiên quét mới (tài khoản khác hoặc Làm mới) → bỏ lựa chọn video của tài khoản trước
    if (refresh || currentAccountScan?.scanId !== prevScanId) selectedAccountVideoKeys.clear();
    renderAccountScanStatus(currentAccountScan);
    renderAccountVideos();
    toast('🚀 Đang mở trình duyệt nền & quét hồ sơ tài khoản...');
  } catch (e) {
    toast('Lỗi quét tài khoản: ' + e.message, 'error');
  }
}

async function continueAccountScan() {
  if (!currentAccountScan) {
    return startAccountScan(false);
  }
  const rawInput = currentAccountScan.profileUrl || document.getElementById('accInputUrl')?.value.trim();
  const maxPages = parseInt(document.getElementById('accMaxPages')?.value || '2', 10);
  const userConsentedCookie = Boolean(document.getElementById('accConsentCookieCheck')?.checked);
  const cookie = userConsentedCookie ? document.getElementById('accCookieInput')?.value.trim() || '' : '';

  try {
    const res = await fetch('/api/account/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rawInput,
        platformId: currentAccountScan.platformId,
        maxPages,
        refresh: false,
        existingScanId: currentAccountScan.scanId,
        userConsentedCookie,
        cookie
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể tiếp tục quét');
    currentAccountScan = data.scan;
    renderAccountScanStatus(currentAccountScan);
    toast('➕ Đang quét tiếp các trang tiếp theo...');
  } catch (e) {
    toast('Lỗi quét tiếp: ' + e.message, 'error');
  }
}

async function cancelAccountScan() {
  if (!currentAccountScan?.scanId) return;
  try {
    await fetch('/api/account/scan/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scanId: currentAccountScan.scanId })
    });
    toast('🛑 Đã dừng quét tài khoản.', 'warn');
    pollAccountScanStatus();
  } catch (e) {
    toast('Lỗi hủy quét: ' + e.message, 'error');
  }
}

async function pollAccountScanStatus() {
  try {
    const q = currentAccountScan?.scanId ? `?scanId=${encodeURIComponent(currentAccountScan.scanId)}` : '';
    const res = await fetch(`/api/account/scan/status${q}`);
    const data = await res.json();
    if (!data.success) return;

    if (data.batchQueue) {
      const bq = data.batchQueue;
      const bqEl = document.getElementById('batchQueueBadge');
      if (bqEl) {
        bqEl.textContent = `Hàng đợi: ${bq.pendingCount || 0} chờ • ${bq.runningCount || 0} đang chạy (Tối đa ${bq.maxConcurrent || 2} luồng)`;
      }
    }

    if (data.scan) {
      const prevCount = currentAccountScan?.videos?.length || 0;
      const prevStatus = currentAccountScan?.status || '';
      currentAccountScan = data.scan;
      renderAccountScanStatus(currentAccountScan);
      if ((currentAccountScan.videos?.length || 0) !== prevCount || currentAccountScan.status !== prevStatus) {
        renderAccountVideos();
      }
    }
  } catch (_) {}
}

function renderAccountScanStatus(scan) {
  const bar = document.getElementById('accScanStatusBar');
  if (!bar || !scan) return;
  bar.style.display = 'block';

  document.getElementById('accScanTitleText').textContent = `[${scan.platformName}] @${scan.accountName || scan.displayHandle} — ${scan.statusText || scan.status}`;
  document.getElementById('accScanSubText').textContent = `Đã thu thập: ${scan.totalFound || 0} video không trùng • Đã quét ${scan.scannedPages || 0} trang${scan.error ? ' • Lưu ý: ' + scan.error : ''}`;
  document.getElementById('accScanProgressFill').style.width = `${scan.progress || 0}%`;

  const cancelBtn = document.getElementById('accCancelScanBtn');
  if (cancelBtn) cancelBtn.style.display = scan.status === 'scanning' ? 'inline-flex' : 'none';
  bar.classList.toggle('scan-failed', scan.status === 'failed');

  const logBox = document.getElementById('accScanLogBox');
  if (logBox) {
    logBox.textContent = (scan.logs || [])
      .map((l) => `[${String(l.at || '').slice(11, 19)}] ${l.msg}`)
      .join('\n');
    logBox.scrollTop = logBox.scrollHeight;
  }
  const logDetails = document.getElementById('accScanLogDetails');
  if (logDetails && scan.status === 'failed') logDetails.open = true;

  // Cập nhật lại khung hồ sơ theo kết quả quét thực tế vừa lấy được từ WebKitSniffer
  if (scan.account || scan.hasCaptcha) {
    renderAccountPreviewBox({
      platformName: scan.platformName,
      statusCode: scan.hasCaptcha ? 'conditional' : scan.account?.profileIdentified ? 'verified' : 'conditional',
      supportLabel: scan.hasCaptcha ? 'yêu cầu CAPTCHA' : scan.account?.profileIdentified ? 'đã nhận diện' : 'đang phân tích',
      profileIdentified: Boolean(scan.account?.profileIdentified),
      hasCaptcha: Boolean(scan.hasCaptcha),
      canStartScan: true,
      profileUrl: scan.profileUrl || scan.account?.profileUrl || '',
      accountId: scan.account?.accountId || '',
      displayHandle: scan.displayHandle,
      cookieStatus: scan.cookieStatus,
      account: scan.account,
      reason: scan.statusText
    });
  }
}

function renderAccountVideos() {
  const wrap = document.getElementById('accVideosContainer');
  if (!wrap) return;
  const videos = currentAccountScan?.videos || [];

  const searchQ = (document.getElementById('accSearchInput')?.value || '').trim().toLowerCase();
  const statusFilter = document.getElementById('accFilterStatus')?.value || 'all';
  const sortBy = document.getElementById('accSortBy')?.value || 'newest';

  let filtered = videos.filter((v) => {
    if (searchQ && !String(v.title || '').toLowerCase().includes(searchQ) && !String(v.videoId || '').toLowerCase().includes(searchQ)) {
      return false;
    }
    if (statusFilter === 'downloadable' && !v.downloadable) return false;
    if (statusFilter === 'restricted' && v.downloadable) return false;
    return true;
  });

  filtered.sort((a, b) => {
    if (sortBy === 'views') return (b.views || 0) - (a.views || 0);
    if (sortBy === 'duration') return (b.duration || 0) - (a.duration || 0);
    return String(b.publishDate || '').localeCompare(String(a.publishDate || ''));
  });

  document.getElementById('accSelectedCountBadge').textContent = `Đã chọn: ${selectedAccountVideoKeys.size}`;

  if (filtered.length === 0) {
    wrap.innerHTML = `<div class="empty-hint">${
      currentAccountScan
        ? escapeHtml(currentAccountScan.error || 'Không có video nào khớp bộ lọc.')
        : 'Hãy nhập URL trang tài khoản ở trên và nhấn "Nhận diện Hồ sơ" hoặc "Quét Video".'
    }</div>`;
    return;
  }

  wrap.innerHTML = filtered
    .map((v) => {
      const checked = selectedAccountVideoKeys.has(v.uniqueKey) ? 'checked' : '';
      return `
      <div class="dl-item">
        <div style="display:flex;align-items:center;gap:12px;flex:1;min-width:0;">
          <input
            type="checkbox"
            ${checked}
            ${v.downloadable ? '' : 'disabled'}
            onchange="toggleSelectAccountVideo('${escapeHtml(v.uniqueKey)}', this.checked)"
            style="width:16px;height:16px;cursor:pointer;"
          />
          <div class="dl-info">
            <div class="dl-name">
              <span class="dl-platform-tag">${escapeHtml(v.platformId.toUpperCase())}</span>
              <span class="cap-pill ${v.downloadable ? 'verified' : 'unsupported'}">${escapeHtml(v.downloadStatusText || (v.downloadable ? 'Tải được' : 'Giới hạn'))}</span>
              ${escapeHtml(v.title)}
            </div>
            <div class="dl-sub">
              🆔 <code>${escapeHtml(v.videoId)}</code> • ⏱️ ${fmtDur(v.duration)} • 👁️ ${fmtNum(v.views)} lượt xem • 📅 ${escapeHtml(v.publishDate || 'N/A')}
            </div>
          </div>
        </div>
        <div class="dl-actions">
          <button class="btn-sm" onclick="downloadSingleFromAccount('${escapeHtml(v.uniqueKey)}')">⬇️ Tải ngay</button>
          <button class="btn-sm" onclick="copyText('${escapeHtml(v.url)}')">📋 Copy Link</button>
        </div>
      </div>
    `;
    })
    .join('');
}

function toggleSelectAccountVideo(uniqueKey, isChecked) {
  if (isChecked) selectedAccountVideoKeys.add(uniqueKey);
  else selectedAccountVideoKeys.delete(uniqueKey);
  document.getElementById('accSelectedCountBadge').textContent = `Đã chọn: ${selectedAccountVideoKeys.size}`;
}

function selectAllDownloadableAccountVideos() {
  const videos = currentAccountScan?.videos || [];
  for (const v of videos) {
    if (v.downloadable) selectedAccountVideoKeys.add(v.uniqueKey);
  }
  renderAccountVideos();
}

function deselectAllAccountVideos() {
  selectedAccountVideoKeys.clear();
  renderAccountVideos();
}

async function downloadSingleFromAccount(uniqueKey) {
  const v = (currentAccountScan?.videos || []).find((x) => x.uniqueKey === uniqueKey);
  if (!v) return;
  const outputFormat = document.getElementById('accBatchFormat')?.value || 'mp4';
  const maxConcurrent = parseInt(document.getElementById('accBatchConcurrency')?.value || '2', 10);
  const userConsentedCookie = Boolean(document.getElementById('accConsentCookieCheck')?.checked);
  const cookie = userConsentedCookie ? document.getElementById('accCookieInput')?.value.trim() || '' : '';

  try {
    const res = await fetch('/api/account/batch-download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videos: [v],
        outputFormat,
        maxConcurrent,
        userConsentedCookie,
        cookie
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    toast(`⬇️ Đã đưa "${v.title.slice(0, 35)}..." vào hàng đợi tải!`);
    loadDownloads();
  } catch (e) {
    toast('Lỗi tải video: ' + e.message, 'error');
  }
}

async function enqueueSelectedAccountVideos() {
  const videos = (currentAccountScan?.videos || []).filter((v) => selectedAccountVideoKeys.has(v.uniqueKey));
  if (videos.length === 0) {
    toast('Vui lòng tích chọn ít nhất 1 video tải được trong danh sách!', 'warn');
    return;
  }

  const outputFormat = document.getElementById('accBatchFormat')?.value || 'mp4';
  const maxConcurrent = parseInt(document.getElementById('accBatchConcurrency')?.value || '2', 10);
  const userConsentedCookie = Boolean(document.getElementById('accConsentCookieCheck')?.checked);
  const cookie = userConsentedCookie ? document.getElementById('accCookieInput')?.value.trim() || '' : '';

  try {
    const res = await fetch('/api/account/batch-download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videos,
        outputFormat,
        maxConcurrent,
        userConsentedCookie,
        cookie
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    toast(
      `📦 Đã thêm ${data.addedCount} video vào hàng đợi tải (Bỏ qua ${data.skippedDuplicateCount} trùng lặp, tối đa ${data.maxConcurrent} luồng đồng thời).`
    );
    loadDownloads();
    pollAccountScanStatus();
  } catch (e) {
    toast('Lỗi thêm hàng đợi: ' + e.message, 'error');
  }
}

async function clearBatchQueue() {
  try {
    await fetch('/api/account/batch-clear', { method: 'POST' });
    toast('🧹 Đã xóa các mục đang chờ trong hàng đợi.');
    pollAccountScanStatus();
  } catch (_) {}
}

// ================= TAB 3: LỒNG TIẾNG VIDEO ĐÃ TẢI (DUBBING PIPELINE) =================
let activeDubbingJobId = null;
let dubbingPollTimer = null;

async function loadDubbingConfig(silent = false) {
  try {
    const res = await fetch('/api/dubbing/config');
    const data = await res.json();
    if (!data.success) return;
    dubbingCatalog = {
      ...data,
      voices: data.voices || [],
      localModels: data.localModels || [],
      pipelineSteps: data.pipelineSteps || []
    };

    if (!silent) {
      renderLocalModelsGrid(data.localModels || []);
      onChangeDubLanguage();
    }
    renderDubJobsList(data.jobs || []);
  } catch (_) {}
}

function toggleDubResources(forceShow = null) {
  const body = document.getElementById('dubResourcesDetailBody');
  const btn = document.getElementById('dubToggleResourcesBtn');
  if (!body || !btn) return;
  const shouldShow = forceShow !== null ? Boolean(forceShow) : body.style.display === 'none';
  if (forceShow === null) {
    dubResourcesUserExpanded = shouldShow;
  }
  body.style.display = shouldShow ? 'block' : 'none';
  btn.textContent = shouldShow ? '🔼 Thu gọn' : '🔽 Xem tài nguyên';
}

function renderLocalModelsGrid(models) {
  const grid = document.getElementById('dubLocalModelsGrid');
  const summaryEl = document.getElementById('dubResourcesSummaryText');
  const installedCount = (models || []).filter((m) => Boolean(m.installed)).length;
  const totalCount = (models || []).length;
  const missingDefaults = (models || []).filter((m) => !m.installed && m.isDefault);

  if (summaryEl) {
    if (totalCount === 0) {
      summaryEl.textContent = '💻 Tài nguyên AI Local: Đang kiểm tra...';
    } else if (missingDefaults.length > 0) {
      summaryEl.innerHTML = `<span style="color:#b91c1c;">⚠️ Thiếu ${missingDefaults.length} mô hình AI Local cần thiết (${escapeHtml(missingDefaults.map((x) => x.name).join(', '))})</span>`;
    } else {
      summaryEl.innerHTML = `<span style="color:#047857;">💻 Tài nguyên AI Local: ${installedCount}/${totalCount} mô hình đã sẵn sàng trên máy</span>`;
    }
  }

  // Mặc định thu gọn bảng tài nguyên dài, CHỈ mở sẵn khi thiếu mô hình mặc định hoặc người dùng chủ động mở
  // Thiếu mô hình: chỉ tự mở 1 lần đầu; sau đó giữ theo lựa chọn của người dùng (dòng cảnh báo đỏ vẫn hiện)
  if (missingDefaults.length > 0 && !window.__dubResAutoOpened) {
    window.__dubResAutoOpened = true;
    dubResourcesUserExpanded = true;
    toggleDubResources(true);
  } else {
    toggleDubResources(Boolean(dubResourcesUserExpanded));
  }

  if (!grid) return;
  grid.innerHTML = (models || [])
    .map((m) => {
      const isInstalled = Boolean(m.installed);
      const sizeMB = m.sizeMB || m.modelSizeMB || 0;
      return `
      <div class="tool-probe-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <span style="font-size:12px;font-weight:700;color:#0f172a;">${escapeHtml(m.name)}</span>
          <span class="cap-pill ${isInstalled ? 'verified' : 'conditional'}">${isInstalled ? 'Đã cài sẵn Local' : 'Chưa cài (' + sizeMB + ' MB)'}</span>
        </div>
        <div style="font-size:11px;color:#475569;margin-top:2px;">
          📦 Dung lượng: <strong>${sizeMB} MB</strong> • 📜 Giấy phép: <strong>${escapeHtml(m.license || 'Open Source')}</strong>
        </div>
        <div style="font-size:11px;color:#475569;margin-top:2px;">
          ⚙️ Yêu cầu: ${escapeHtml(m.ramRequired || m.hardwareReq || 'RAM >= 450 MB')} (${escapeHtml(m.cpuGpuNote || 'CPU Int8')})
        </div>
        <div style="font-size:11px;color:#64748b;margin-top:2px;">
          🌐 Ngôn ngữ: ${escapeHtml(Array.isArray(m.supportedLanguages) ? m.supportedLanguages.join(', ') : m.language || 'Đa ngôn ngữ')}
        </div>
      </div>
    `;
    })
    .join('');
}

function onChangeTranslationProvider() {
  const provider = document.getElementById('dubTranslationProviderSelect')?.value || 'auto';
  const consent = Boolean(document.getElementById('dubCloudConsentCheck')?.checked);
  try {
    localStorage.setItem('cn_dub_cloud_consent', consent ? '1' : '0');
  } catch (_) {}
  populateDubAiModelSelect();
  renderDubAiStatusLine();
  if (providerNeedsCloud(provider) && !consent) {
    toast('ℹ️ Bộ dịch này gửi văn bản lên dịch vụ đám mây. Hãy tích ô "Cho phép sử dụng dịch vụ đám mây" ở trên khi muốn dùng.', 'warn');
  }
}

function renderDubAiStatusLine() {
  const provider = document.getElementById('dubTranslationProviderSelect')?.value || 'auto';
  const consent = Boolean(document.getElementById('dubCloudConsentCheck')?.checked);
  const line = document.getElementById('dubAiStatusLine');
  const isAi = provider === 'ai' || provider.startsWith('ai_');
  if (line) {
    if (isAi) {
      const providers = (aiConfigCache && aiConfigCache.providers) || [];
      const feat = ((aiConfigCache && aiConfigCache.features) || []).find((f) => f.id === 'translation') || {};
      const pid = provider === 'ai' ? feat.providerId || 'gemini' : provider.slice(3);
      const p = providers.find((x) => x.id === pid);
      const chosen = document.getElementById('dubAiModelSelect')?.value || '';
      const model = chosen || (provider === 'ai' && feat.model) || (p && p.defaultModel) || (p && p.recommendedModel) || '';
      if (!aiConfigCache) {
        line.innerHTML = '⏳ Đang kiểm tra cấu hình AI...';
      } else if (!p || !p.hasKey) {
        line.innerHTML =
          pid === 'local_qwen'
            ? `⚠️ Chưa cài AI Local (Qwen). <button type="button" class="btn-sm" onclick="openToolInstallerModal()">🧰 Mở trình cài</button>`
            : `⚠️ Chưa có API Key cho <strong>${escapeHtml(p ? p.name : pid)}</strong>. <button type="button" class="btn-sm" onclick="switchWorkspaceTab('ai')">Mở tab Tích hợp AI</button>`;
      } else {
        const test = p.lastTest ? (p.lastTest.ok ? '✅ đã kiểm tra kết nối' : `❌ lần kiểm tra gần nhất lỗi: ${escapeHtml(p.lastTest.error || '')}`) : 'chưa kiểm tra kết nối';
        line.innerHTML = `🤖 Dịch bằng <strong>${escapeHtml(p.name)}</strong> • model <code>${escapeHtml(model || '(chưa chọn)')}</code> • ${test}`;
      }
      line.style.display = 'block';
    } else if (provider === 'local' || (provider === 'auto' && !consent)) {
      const lq = ((aiConfigCache && aiConfigCache.providers) || []).find((x) => x.id === 'local_qwen');
      line.innerHTML =
        lq && lq.hasKey
          ? `🔒 Dịch Offline trên máy bằng AI Local (${escapeHtml((lq.cachedModels[0] || {}).id || 'Qwen')}) — không gửi dữ liệu ra ngoài. Nhanh hơn: bật Cloud và chọn Gemini.`
          : '🔒 Dịch Offline trên máy (Argos, chất lượng cơ bản). Nên cài "AI dịch Local (Qwen)" trong trình cài công cụ để dịch tốt hơn.';
      line.style.display = 'block';
    } else if (provider === 'auto' && consent) {
      const feat = ((aiConfigCache && aiConfigCache.features) || []).find((f) => f.id === 'translation') || {};
      const p = ((aiConfigCache && aiConfigCache.providers) || []).find((x) => x.id === feat.providerId);
      line.innerHTML =
        p && p.hasKey
          ? `☁️ Dịch đám mây đang <strong>BẬT</strong> (tự động dùng <strong>${escapeHtml(p.name)}</strong>). Bỏ chọn ô ở trên nếu muốn dịch ngoại tuyến.`
          : '☁️ Dịch đám mây đang <strong>BẬT</strong> (tự động dùng AI nếu có API key, hoặc Google Translate). Bỏ chọn ô ở trên nếu muốn dịch ngoại tuyến.';
      line.style.display = 'block';
    } else {
      line.style.display = 'none';
    }
  }
}

function getDubbingTranslationParams() {
  const cloudConsent = Boolean(document.getElementById('dubCloudConsentCheck')?.checked);
  const translationProvider = document.getElementById('dubTranslationProviderSelect')?.value || 'auto';
  const translationStyle = document.getElementById('dubTranslationStyleSelect')?.value || 'natural';
  const modelCol = document.getElementById('dubAiModelCol');
  const aiModel = modelCol && modelCol.style.display !== 'none' ? document.getElementById('dubAiModelSelect')?.value || '' : '';
  return { cloudConsent, translationProvider, translationStyle, aiModel };
}

function providerNeedsCloud(provider) {
  if (provider === 'ai_local_qwen') return false;
  return provider === 'cloud_google' || provider === 'ai' || String(provider || '').startsWith('ai_');
}

/** Ô chọn model: liệt kê TOÀN BỘ model khả dụng của nhà cung cấp đang chọn (lấy từ API thật / model đã cài). */
function populateDubAiModelSelect() {
  const provider = document.getElementById('dubTranslationProviderSelect')?.value || 'auto';
  const col = document.getElementById('dubAiModelCol');
  const sel = document.getElementById('dubAiModelSelect');
  if (!col || !sel) return;
  const isAi = provider === 'ai' || provider.startsWith('ai_');
  if (!isAi || !aiConfigCache) {
    col.style.display = 'none';
    return;
  }
  const feat = (aiConfigCache.features || []).find((f) => f.id === 'translation') || {};
  const pid = provider === 'ai' ? feat.providerId : provider.slice(3);
  const p = (aiConfigCache.providers || []).find((x) => x.id === pid);
  const prev = sel.dataset.provider === pid ? sel.value : '';
  const models = modelOptionsFor(p);
  const rec = (p && p.recommendedModel) || '';
  const configured = provider === 'ai' ? feat.model || (p && p.defaultModel) || '' : (p && p.defaultModel) || '';
  const dead = new Set((p && p.unavailableModels) || []);
  sel.innerHTML =
    `<option value="">Tự động${configured ? `: ${escapeHtml(configured)}` : rec ? ` (khuyến nghị: ${escapeHtml(rec)})` : ''}</option>` +
    models
      .map((m) => `<option value="${escapeHtml(m)}" ${m === prev ? 'selected' : ''}>${escapeHtml(m)}${m === rec ? ' ★' : ''}${dead.has(m) ? ' (không khả dụng)' : ''}</option>`)
      .join('');
  sel.dataset.provider = pid || '';
  col.style.display = 'block';
}

function populateDubVideoSelect(preselectPath = '') {
  const sel = document.getElementById('dubVideoSelect');
  if (!sel) return;
  const currentVal = preselectPath || sel.value;
  const videoFiles = allSavedFilesCache.filter(
    (f) => !f.isDubbed && ['mp4', 'mov', 'mkv', 'webm', 'avi'].includes((f.ext || '').toLowerCase())
  );

  const opts = ['<option value="">-- Chọn video đã tải cần lồng tiếng --</option>'];
  for (const f of videoFiles) {
    const selAttr = f.filePath === currentVal ? 'selected' : '';
    opts.push(
      `<option value="${escapeHtml(f.filePath)}" ${selAttr}>[${escapeHtml(f.platformName)}] ${escapeHtml(f.fileName)} (${fmtSizeMB(f.fileSize)} MB)</option>`
    );
  }
  sel.innerHTML = opts.join('');
}

function openDubbingForFile(filePath) {
  switchWorkspaceTab('dubbing');
  const known = allSavedFilesCache.some((f) => f.filePath === filePath);
  if (!known) {
    // Video ngoài (nguồn user) từ tác vụ trước
    toggleDubExternalSource(true);
    const inp = document.getElementById('dubExternalVideoPath');
    if (inp) inp.value = filePath;
    onDubSourceChosen();
    return;
  }
  toggleDubExternalSource(false);
  populateDubVideoSelect(filePath);
  const sel = document.getElementById('dubVideoSelect');
  if (sel) sel.value = filePath;
  onDubSourceChosen();
}

/**
 * Chọn video nguồn chỉ ĐƯA VIDEO VÀO NGUỒN — không tự phân đoạn/dịch.
 * Người dùng xem lại thiết lập (ngôn ngữ, nguồn lời thoại, bộ dịch, văn phong) rồi tự nhấn "Phân đoạn & Dịch".
 */
function onDubSourceChosen() {
  currentDubSegments = [];
  renderDubSegments();
  const btn = document.getElementById('dubExtractBtn');
  if (btn) {
    btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
    btn.classList.add('pulse-hint');
    setTimeout(() => btn.classList.remove('pulse-hint'), 2400);
  }
  toast('🎬 Đã chọn video nguồn. Kiểm tra thiết lập rồi nhấn "📝 Phân đoạn & Dịch" để bắt đầu.');
}

/* ---------- Nguồn video ngoài (người dùng chọn đường dẫn video + thư mục đầu ra) ---------- */
let dubExternalMode = false;
function toggleDubExternalSource(force) {
  dubExternalMode = typeof force === 'boolean' ? force : !dubExternalMode;
  const panel = document.getElementById('dubExternalSourcePanel');
  const sel = document.getElementById('dubVideoSelect');
  const btn = document.getElementById('dubExternalToggleBtn');
  if (panel) panel.style.display = dubExternalMode ? 'flex' : 'none';
  if (sel) sel.disabled = dubExternalMode;
  if (btn) btn.textContent = dubExternalMode ? '↩ Dùng video đã tải' : '📂 Thêm nguồn video ngoài';
}
/** Video đang chọn để phân đoạn / lồng tiếng: { videoPath, source: 'download' | 'user', outputDir } */
function getDubVideoSource() {
  if (dubExternalMode) {
    return {
      videoPath: (document.getElementById('dubExternalVideoPath')?.value || '').trim(),
      source: 'user',
      outputDir: (document.getElementById('dubExternalOutputDir')?.value || '').trim()
    };
  }
  return { videoPath: document.getElementById('dubVideoSelect')?.value || '', source: 'download', outputDir: '' };
}
async function pickDubExternalVideo() {
  try {
    const res = await fetch('/api/pick-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptText: 'Chọn video cần lồng tiếng' })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không mở được hộp thoại chọn file');
    if (!data.path) return toast('Chưa chọn file nào (hoặc hệ điều hành không hỗ trợ hộp thoại) — có thể dán đường dẫn vào ô.', 'warn');
    document.getElementById('dubExternalVideoPath').value = data.path;
    onDubSourceChosen();
  } catch (e) {
    toast('Lỗi chọn file: ' + e.message, 'error');
  }
}
async function pickDubExternalOutputDir() {
  try {
    const res = await fetch('/api/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptText: 'Chọn thư mục lưu video lồng tiếng' })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không mở được hộp thoại chọn thư mục');
    if (data.path) document.getElementById('dubExternalOutputDir').value = data.path;
  } catch (e) {
    toast('Lỗi chọn thư mục: ' + e.message, 'error');
  }
}

function onSelectDubVideo() {
  const val = document.getElementById('dubVideoSelect')?.value;
  if (val) onDubSourceChosen();
}

/** Làm sạch nhãn giọng đọc trên giao diện Lồng tiếng: ẩn tên model kỹ thuật nội bộ, chỉ giữ tên người đọc và giới tính/vùng miền */
function formatCleanVoiceLabel(v) {
  if (!v) return '';
  let label = String(v.name || v.id || '')
    .replace(/\s*—\s*VieNeu-TTS[^)]*$/i, '')
    .replace(/^Neural\s+VITS\s+(?:VAIS-1000|25Hours|VIVOS\s*#\d+)\s*—\s*/i, '')
    .replace(/^(?:Cloud\s+Neural|Local\s+OS|Sherpa\s+ONNX|Piper\s+VITS)\s*—\s*/i, '')
    .trim();
  if (!label) label = String(v.name || v.id || '');
  return label;
}

function onChangeDubLanguage() {
  const lang = document.getElementById('dubTargetLangSelect')?.value || 'vi';
  const voiceSel = document.getElementById('dubVoiceSelect');
  if (!voiceSel) return;

  const voices = (dubbingCatalog.voices || []).filter((v) => v.lang === lang);
  if (voices.length === 0) {
    voiceSel.innerHTML = `<option value="">Chưa có giọng đọc cho ngôn ngữ này</option>`;
    onVoiceSelectionChange();
    return;
  }

  const defaultVoice =
    voices.find((v) => v.isDefaultRecommended && v.installed !== false) || voices.find((v) => v.installed !== false) || voices[0];
  voiceSel.innerHTML = voices
    .map((v) => {
      const cleanName = formatCleanVoiceLabel(v);
      const recTag = v.isDefaultRecommended ? ' ★ [Mặc định]' : '';
      const isSelected = v.id === defaultVoice.id ? 'selected' : '';
      const missing = v.installed === false ? ' ⚠️ [chưa cài]' : '';
      const hasGenderInName = cleanName.includes('Nam') || cleanName.includes('Nữ');
      const genderSuffix = v.gender && !hasGenderInName ? ' — ' + escapeHtml(v.gender) : '';
      return `<option value="${escapeHtml(v.id)}" ${isSelected}>${escapeHtml(cleanName)}${genderSuffix}${recTag}${missing}</option>`;
    })
    .join('');

  onVoiceSelectionChange();
  renderSpeakerVoiceMapping();
}

function onVoiceSelectionChange() {
  const detailBox = document.getElementById('selectedVoiceDetailBox');
  if (detailBox) {
    detailBox.style.display = 'none';
    detailBox.innerHTML = '';
  }
}

async function previewSelectedVoice() {
  const voiceId = document.getElementById('dubVoiceSelect')?.value;
  const targetLang = document.getElementById('dubTargetLangSelect')?.value || 'vi';
  const cloudConsent = Boolean(document.getElementById('dubCloudConsentCheck')?.checked);

  if (!voiceId) {
    toast('Vui lòng chọn một giọng đọc!', 'warn');
    return;
  }
  try {
    const res = await fetch('/api/dubbing/preview-voice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voiceId, targetLang, cloudConsent })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể tạo âm thanh nghe thử');

    const audioEl = document.getElementById('voicePreviewAudio');
    audioEl.style.display = 'block';
    const previewSrc = data.audioUrl || `/api/dubbing/preview-audio?path=${encodeURIComponent(data.previewPath || data.audioFilePath)}&t=${Date.now()}`;
    audioEl.src = previewSrc;
    try {
      await audioEl.play();
      toast(`🔊 Đang phát thử giọng đọc: ${data.voice?.name || voiceId} (${data.duration || '?'} giây)`);
    } catch (playErr) {
      // Trình duyệt chặn tự phát hoặc không giải mã được: vẫn để thanh phát hiển thị để người dùng bấm ▶
      toast(`⚠️ Đã tạo âm thanh nghe thử nhưng trình duyệt không tự phát (${playErr.name}). Hãy bấm ▶ trên thanh phát.`, 'warn');
    }
  } catch (e) {
    toast('Lỗi nghe thử giọng: ' + e.message, 'error');
  }
}

let activeExtractTaskId = null;
let extractPollTimer = null;

async function extractScriptFromSelectedVideo() {
  const src = getDubVideoSource();
  const videoPath = src.videoPath;
  const targetLang = document.getElementById('dubTargetLangSelect')?.value || 'vi';
  const trParams = getDubbingTranslationParams();

  if (!videoPath) {
    toast(src.source === 'user' ? 'Vui lòng chọn hoặc dán đường dẫn video nguồn ngoài trước!' : 'Vui lòng chọn video đã tải ở mục 1 trước!', 'warn');
    return;
  }
  if (providerNeedsCloud(trParams.translationProvider) && !trParams.cloudConsent) {
    toast('Bạn đang chọn dịch vụ dịch Cloud/AI. Vui lòng tích chọn "Cho phép gửi văn bản lên dịch vụ đám mây" hoặc chọn bộ dịch Local Offline.', 'warn');
    return;
  }
  if (activeExtractTaskId) {
    toast('Đang có tác vụ phân đoạn & dịch chạy — hãy chờ hoặc bấm Hủy.', 'warn');
    return;
  }

  try {
    const res = await fetch('/api/dubbing/extract-task/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath,
        source: src.source,
        targetLang,
        inputLang: document.getElementById('dubInputLangSelect')?.value || 'auto',
        transcriptSource: document.getElementById('dubTranscriptSourceSelect')?.value || 'auto',
        autoDiarize: Boolean(document.getElementById('dubAutoDiarizeCheck')?.checked),
        numSpeakers: parseInt(document.getElementById('dubNumSpeakersInput')?.value || '0', 10) || 0,
        ...trParams
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể bắt đầu phân đoạn');
    return await followExtractTask(data.task);
  } catch (e) {
    activeExtractTaskId = null;
    toast('Lỗi phân đoạn lời nói: ' + e.message, 'error');
  }
}

let lastExtractTask = null;
/** Theo dõi tác vụ Phân đoạn & Dịch tới khi xong (dùng cho lần chạy đầu và "Chạy tiếp") */
async function followExtractTask(task) {
  activeExtractTaskId = task.taskId;
  lastExtractTask = task;
  renderExtractMonitor(task);
  {
    return await new Promise((resolve) => {
      if (extractPollTimer) clearInterval(extractPollTimer);
      extractPollTimer = setInterval(async () => {
        try {
          const r = await fetch(`/api/dubbing/extract-task/status?taskId=${encodeURIComponent(activeExtractTaskId)}`);
          const d = await r.json();
          if (!d.success) return;
          renderExtractMonitor(d.task);
          lastExtractTask = d.task;
          if (d.task.status !== 'running') {
            clearInterval(extractPollTimer);
            extractPollTimer = null;
            activeExtractTaskId = null;
            if (d.task.status === 'completed') applyExtractResult(d.task.result);
            else if (d.task.status === 'error')
              toast('Lỗi phân đoạn & dịch: ' + (d.task.errors[0] || '') + (d.task.resumable ? ' — có thể bấm "▶ Chạy tiếp từ bước lỗi".' : ''), 'error');
            else toast('🛑 Đã hủy phân đoạn & dịch.', 'warn');
            resolve(d.task);
          }
        } catch (_) {}
      }, 700);
    });
  }
}

async function resumeExtractTaskUi() {
  const t = lastExtractTask;
  if (!t || !t.taskId) return toast('Không có tác vụ để chạy tiếp.', 'warn');
  if (activeExtractTaskId) return toast('Tác vụ đang chạy.', 'warn');
  const trParams = getDubbingTranslationParams();
  if (providerNeedsCloud(trParams.translationProvider) && !trParams.cloudConsent) {
    toast('Bộ dịch Cloud/AI yêu cầu tích chọn "Cho phép gửi văn bản lên dịch vụ đám mây".', 'warn');
    return;
  }
  try {
    const res = await fetch('/api/dubbing/extract-task/resume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        taskId: t.taskId,
        targetLang: document.getElementById('dubTargetLangSelect')?.value || 'vi',
        inputLang: document.getElementById('dubInputLangSelect')?.value || 'auto',
        transcriptSource: document.getElementById('dubTranscriptSourceSelect')?.value || 'auto',
        ...trParams
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không chạy tiếp được');
    toast('▶ Đang chạy tiếp từ bước bị lỗi (dùng lại kết quả đã có)...');
    await followExtractTask(data.task);
  } catch (e) {
    toast('Lỗi chạy tiếp: ' + e.message, 'error');
  }
}

function fmtLogTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString('vi-VN', { hour12: false });
  } catch (_) {
    return '';
  }
}
function renderLogLines(logs) {
  return (logs || [])
    .map(
      (l) =>
        `<div class="lg-${escapeHtml(l.level || 'info')}"><span class="lg-time">${escapeHtml(fmtLogTime(l.at))}</span> <span class="lg-src">[${escapeHtml(l.source || 'download')}]</span> ${escapeHtml(l.msg || '')}</div>`
    )
    .join('');
}

/** 75.4 → "1:15" (đồng hồ phút:giây, dùng chung cho mọi bộ đếm để không lẫn đơn vị) */
function fmtClock(sec) {
  const t = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function renderExtractMonitor(task) {
  const box = document.getElementById('dubExtractMonitor');
  if (!box || !task) return;
  box.style.display = 'block';
  const icon = { pending: '⏳', running: '🔄', completed: '✅', error: '❌', skipped: '➖' };
  document.getElementById('dubExtractTitle').textContent = `📝 Phân đoạn & Dịch — ${task.inputFileName || ''}`;
  document.getElementById('dubExtractElapsed').textContent = `⏱ Đã chạy ${fmtClock(task.elapsedSec)}`;
  document.getElementById('dubExtractProgressFill').style.width = `${task.progress || 0}%`;
  document.getElementById('dubExtractMessage').textContent = task.message || '';
  document.getElementById('dubExtractCancelBtn').style.display = task.status === 'running' ? 'inline-flex' : 'none';
  document.getElementById('dubExtractStages').innerHTML = (task.stages || [])
    .map((st) => {
      const cnt = st.total > 0 ? ` • ${st.code === 'asr' ? `đã nghe ${fmtClock(st.done)} / ${fmtClock(st.total)}` : `${st.done}/${st.total}`}` : '';
      return `<div class="extract-stage ${st.state}">${icon[st.state] || '•'} ${escapeHtml(st.label)}${cnt}</div>`;
    })
    .join('');
  const errs = (task.errors || []).map((e) => `<div class="err">❌ ${escapeHtml(e)}</div>`).join('');
  const warns = (task.warnings || []).slice(0, 20).map((w) => `<div class="warn">⚠️ ${escapeHtml(w)}</div>`).join('');
  document.getElementById('dubExtractIssues').innerHTML = errs || warns ? `<div class="extract-issues">${errs}${warns}</div>` : '';
  const resumeRow = document.getElementById('dubExtractResumeRow');
  if (resumeRow) {
    resumeRow.style.display = task.resumable ? 'block' : 'none';
    const ci = task.checkpointInfo || {};
    const kept = [];
    if (ci.asrSegments) kept.push(`kết quả nhận dạng ${ci.asrSegments} đoạn`);
    else if (ci.audioReady) kept.push('âm thanh đã tách');
    if (ci.translatedSegments) kept.push(`${ci.translatedSegments} đoạn đã dịch`);
    document.getElementById('dubExtractResumeInfo').textContent = kept.length
      ? `Giữ lại: ${kept.join(', ')}. Có thể đổi bộ dịch/model ở trên trước khi chạy tiếp.`
      : 'Chạy lại từ đầu.';
  }
  const logEl = document.getElementById('dubExtractLog');
  if (logEl) {
    const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 30;
    logEl.innerHTML = renderLogLines(task.logs) || '<div class="lg-time">Chưa có nhật ký.</div>';
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;
    const cnt = document.getElementById('dubExtractLogCount');
    if (cnt) cnt.textContent = `(${(task.logs || []).length} dòng${task.attempts > 1 ? ` • lần chạy ${task.attempts}` : ''})`;
  }
}

function applyExtractResult(data) {
  if (!data) return;
  currentDubSegments = data.segments || [];
  currentDubSourceLang = data.detectedSourceLang || 'zh';
  dubSpeakerVoiceMap = {};
  autoAssignSpeakerVoices();
  const badge = document.getElementById('dubSourceLangBadge');
  if (badge) badge.textContent = `Ngôn ngữ nguồn: ${currentDubSourceLang.toUpperCase()} • ${data.translationNote || ''}`;
  renderDubSegments();
  if (typeof cloneSegmentsPreservingIdentity === 'function') {
    subEdState.segments = cloneSegmentsPreservingIdentity(currentDubSegments);
    renderSubEdSegmentsList();
    renderSubEdTimeline();
    renderSubEdCanvasFrame();
  }
  if ((data.speakerCount || 1) > 1) toast(`🗣️ Phát hiện ${data.speakerCount} người nói — đã gợi ý giọng riêng cho từng người (có thể đổi).`);
  const v = data.validation || { errors: [] };
  if (v.errors && v.errors.length) toast(`⚠️ ${v.errors.length} lỗi dữ liệu dịch cần sửa trước khi lồng tiếng (xem khung theo dõi).`, 'warn');
  else toast(`✅ Đã nhận diện ${currentDubSegments.length} phân đoạn thời gian thực tế!`);
}

async function cancelExtractTaskUi() {
  if (!activeExtractTaskId) return;
  await fetch('/api/dubbing/extract-task/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskId: activeExtractTaskId })
  });
}

async function retranslateCurrentSegments() {
  if (!currentDubSegments || currentDubSegments.length === 0) {
    toast('Chưa có câu thoại nào để dịch lại. Hãy nhấn "Phân đoạn & Dịch" trước!', 'warn');
    return;
  }
  const targetLang = document.getElementById('dubTargetLangSelect')?.value || 'vi';
  const trParams = getDubbingTranslationParams();
  if (providerNeedsCloud(trParams.translationProvider) && !trParams.cloudConsent) {
    toast('Bộ dịch Cloud yêu cầu tích ô cho phép gửi văn bản lên đám mây ở phía trên.', 'warn');
    return;
  }

  try {
    toast('🔄 Đang dịch lại toàn bộ kịch bản theo ngữ cảnh & văn phong đã chọn...');
    const res = await fetch('/api/dubbing/retranslate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segments: currentDubSegments,
        sourceLang: currentDubSourceLang || 'auto',
        targetLang,
        ...trParams
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể dịch lại lời thoại');

    currentDubSegments = data.segments || currentDubSegments;
    const badge = document.getElementById('dubSourceLangBadge');
    if (badge) {
      badge.textContent = `Ngôn ngữ nguồn: ${(data.detectedSourceLang || currentDubSourceLang || 'zh').toUpperCase()} • ${data.translationNote || ''}`;
    }
    renderDubSegments();
    toast(`✅ Đã dịch lại ${currentDubSegments.length} phân đoạn (${data.translationMode || ''})!`);
  } catch (e) {
    toast('Lỗi dịch lại lời thoại: ' + e.message, 'error');
  }
}

function renderDubSegments() {
  const wrap = document.getElementById('dubSegmentsWrap');
  if (!wrap) return;

  if (currentDubSegments.length === 0) {
    wrap.innerHTML = `<div class="empty-hint" style="padding:12px;">Chưa có phân đoạn nào. Nhấn "📝 Phân đoạn & Dịch" hoặc "➕ Thêm đoạn thoại".</div>`;
    renderSpeakerVoiceMapping();
    return;
  }

  wrap.innerHTML = currentDubSegments
    .map((seg, idx) => {
      const dur = Math.max(0.1, Number(seg.endSec || 0) - Number(seg.startSec || 0));
      const tooLong = seg.translatedText && String(seg.translatedText).trim().split(/\s+/).length > dur * 5 * 1.5 + 2;
      return `
      <div class="dub-seg-row" title="Phân đoạn #${seg.id ?? seg.index ?? idx + 1}">
        <input type="number" step="0.1" min="0" class="folder-input" value="${Number(seg.startSec || 0).toFixed(2)}" onchange="updateDubSeg(${idx}, 'startSec', this.value)" title="Giây bắt đầu" />
        <input type="number" step="0.1" min="0" class="folder-input" value="${Number(seg.endSec || 3).toFixed(2)}" onchange="updateDubSeg(${idx}, 'endSec', this.value)" title="Giây kết thúc" />
        <input type="text" class="folder-input" value="${escapeHtml(seg.speakerId || 'speaker_1')}" onchange="updateDubSeg(${idx}, 'speakerId', this.value)" title="Mã người nói — các đoạn cùng mã dùng cùng một giọng" />
        <input type="text" class="folder-input" value="${escapeHtml(seg.sourceText || '')}" oninput="updateDubSeg(${idx}, 'sourceText', this.value)" placeholder="Lời thoại gốc thực tế..." />
        <input type="text" class="folder-input${tooLong ? ' seg-too-long' : ''}" value="${escapeHtml(seg.translatedText || '')}" oninput="updateDubSeg(${idx}, 'translatedText', this.value)" placeholder="Lời dịch sẽ đọc lồng tiếng..." style="border-color:#93c5fd;background:#eff6ff;" title="${tooLong ? 'Câu dịch dài so với thời lượng — có thể phải đọc nhanh hoặc lùi thời điểm' : 'Lời dịch'}" />
        <button class="btn-icon-sm" onclick="removeDubSeg(${idx})" title="Xóa đoạn này">✕</button>
      </div>
    `;
    })
    .join('');
  renderSpeakerVoiceMapping();
}

function getDubSpeakers() {
  return Array.from(new Set(currentDubSegments.map((s) => String(s.speakerId || 'speaker_1').trim() || 'speaker_1')));
}

function renderSpeakerVoiceMapping() {
  const wrap = document.getElementById('dubSpeakerVoicesWrap');
  if (!wrap) return;
  const speakers = getDubSpeakers();
  if (speakers.length <= 1) {
    wrap.style.display = 'none';
    wrap.innerHTML = '';
    return;
  }
  const lang = document.getElementById('dubTargetLangSelect')?.value || 'vi';
  const voices = (dubbingCatalog.voices || []).filter((v) => v.lang === lang && v.installed !== false);
  const mainVoice = document.getElementById('dubVoiceSelect')?.value || '';
  wrap.style.display = 'block';
  wrap.innerHTML = `
    <div style="font-size:12px;font-weight:700;margin-bottom:6px;">🗣️ Giọng đọc cho từng người nói (${speakers.length} người):</div>
    <div class="dub-speaker-grid">
      ${speakers
        .map((spk) => {
          const cur = dubSpeakerVoiceMap[spk] || '';
          return `<label class="dub-speaker-item"><span><code>${escapeHtml(spk)}</code></span>
            <select class="folder-input" style="height:30px;" data-speaker="${escapeHtml(spk)}" onchange="dubSpeakerVoiceMap[this.dataset.speaker] = this.value">
              <option value="">(giọng chính: ${escapeHtml(formatCleanVoiceLabel(voices.find((v) => v.id === mainVoice)) || mainVoice || 'mặc định')})</option>
              ${voices.map((v) => `<option value="${escapeHtml(v.id)}" ${v.id === cur ? 'selected' : ''}>${escapeHtml(formatCleanVoiceLabel(v))}</option>`).join('')}
            </select></label>`;
        })
        .join('')}
    </div>`;
}

/** Gợi ý giọng khác nhau cho từng người nói (xen kẽ Nam/Nữ trong các giọng đã cài), người nói 1 dùng giọng chính. */
function autoAssignSpeakerVoices() {
  const speakers = getDubSpeakers();
  if (speakers.length <= 1) return;
  const lang = document.getElementById('dubTargetLangSelect')?.value || 'vi';
  const mainId = document.getElementById('dubVoiceSelect')?.value || '';
  const voices = (dubbingCatalog.voices || []).filter((v) => v.lang === lang && v.installed !== false && !v.requiresCloudConsent);
  const main = voices.find((v) => v.id === mainId);
  const sameEngine = voices.filter((v) => !main || v.engine === main.engine);
  const pool = (sameEngine.length > 1 ? sameEngine : voices).filter((v) => v.id !== mainId);
  const females = pool.filter((v) => v.gender === 'Nữ');
  const males = pool.filter((v) => v.gender === 'Nam');
  const others = pool.filter((v) => v.gender !== 'Nữ' && v.gender !== 'Nam');
  let preferFemale = !main || main.gender !== 'Nữ';
  let fi = 0;
  let mi = 0;
  let oi = 0;
  speakers.slice(1).forEach((spk) => {
    let pick = null;
    if (preferFemale && females[fi]) pick = females[fi++];
    else if (!preferFemale && males[mi]) pick = males[mi++];
    else pick = females[fi++] || males[mi++] || others[oi++] || null;
    if (pick) dubSpeakerVoiceMap[spk] = pick.id;
    preferFemale = !preferFemale;
  });
}

function updateDubSeg(idx, field, val) {
  if (!currentDubSegments[idx]) return;
  if (field === 'startSec' || field === 'endSec') {
    currentDubSegments[idx][field] = Math.max(0, parseFloat(val) || 0);
  } else if (field === 'speakerId') {
    currentDubSegments[idx][field] = String(val || '').trim() || 'speaker_1';
    renderSpeakerVoiceMapping();
  } else {
    currentDubSegments[idx][field] = val;
  }
}

function removeDubSeg(idx) {
  currentDubSegments.splice(idx, 1);
  renderDubSegments();
}

function addDubSegmentRow() {
  const last = currentDubSegments[currentDubSegments.length - 1];
  const lastEnd = last ? Number(last.endSec || 0) + 0.5 : 0.5;
  const nextId = currentDubSegments.reduce((m, s) => Math.max(m, Number(s.id ?? s.index) || 0), 0) + 1;
  currentDubSegments.push({
    index: currentDubSegments.length + 1,
    id: nextId,
    speakerId: last ? last.speakerId || 'speaker_1' : 'speaker_1',
    startSec: Number(lastEnd.toFixed(2)),
    endSec: Number((lastEnd + 3.0).toFixed(2)),
    sourceText: '',
    translatedText: ''
  });
  renderDubSegments();
}

function fmtPct(v) {
  return `${Math.round(Number(v) * 100)}%`;
}

function onDubVolumeInput() {
  const o = parseFloat(document.getElementById('dubOrigVolSlider')?.value ?? '0.2');
  const d = parseFloat(document.getElementById('dubVoiceVolSlider')?.value ?? '1');
  const duckOn = Boolean(document.getElementById('dubAutoDuckingCheck')?.checked);
  const duck = parseFloat(document.getElementById('dubDuckLevelSlider')?.value ?? '0.35');
  const set = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };
  set('dubOrigVolLabel', o === 0 ? 'Tắt' : fmtPct(o));
  set('dubVoiceVolLabel', d === 0 ? 'Tắt' : fmtPct(d));
  set('dubDuckLevelLabel', fmtPct(duck));
  const duckSlider = document.getElementById('dubDuckLevelSlider');
  if (duckSlider) duckSlider.disabled = !duckOn;
  const summary = document.getElementById('dubVolumeSummary');
  if (summary) {
    const during = duckOn ? o * duck : o;
    const removeVoice = Boolean(document.getElementById('dubRemoveVoiceCheck')?.checked);
    summary.innerHTML =
      `📤 File xuất sẽ có: ${removeVoice ? 'nhạc nền gốc (đã tách bỏ giọng nói gốc)' : 'tiếng gốc (cả giọng nói)'} <strong>${o === 0 ? 'tắt hẳn' : fmtPct(o)}</strong>` +
      (duckOn && o > 0 ? ` (lúc có lời lồng tiếng: <strong>${fmtPct(during)}</strong>)` : '') +
      ` • giọng lồng tiếng <strong>${d === 0 ? 'tắt hẳn' : fmtPct(d)}</strong> (100% = to ngang người nói gốc). ` +
      (o === 0 && d === 0 ? '<span style="color:#b91c1c;">⚠️ Cả hai đều tắt — video xuất sẽ không có tiếng.</span>' : '');
  }
}

function onRemoveVoiceToggle() {
  const on = Boolean(document.getElementById('dubRemoveVoiceCheck')?.checked);
  const title = document.getElementById('dubOrigVolTitle');
  if (title) title.textContent = on ? '🔉 Âm lượng nhạc nền gốc' : '🔉 Âm lượng tiếng gốc';
  // Mức gợi ý: khi đã tách bỏ giọng gốc thì giữ nhạc nền to hơn; khi giữ cả giọng gốc thì để nhỏ
  setDubVolume('orig', on ? 0.8 : 0.2);
}

function setDubVolume(which, value) {
  const el = document.getElementById(which === 'orig' ? 'dubOrigVolSlider' : 'dubVoiceVolSlider');
  if (el) el.value = String(value);
  onDubVolumeInput();
}

function renderDubbingStepsProgress(steps, activeStepIndex, currentMessage, isError = false) {
  const stepsList = document.getElementById('dubStepsList');
  if (!stepsList) return;

  const defaultSteps = [
    { index: 1, code: 'extract_audio', label: 'Bước 1/5: Tách track âm thanh gốc từ video (FFmpeg)' },
    { index: 2, code: 'asr_recognize', label: 'Bước 2/5: Lấy lời thoại (OCR phụ đề hoặc nghe bằng SenseVoice) & chia mốc thời gian' },
    { index: 3, code: 'translate_segments', label: 'Bước 3/5: Dịch từng đoạn thoại sang ngôn ngữ đích' },
    { index: 4, code: 'synthesize_tts', label: 'Bước 4/5: Tạo giọng đọc bản dịch & căn khớp thời gian (TTS & Time-Stretch)' },
    { index: 5, code: 'mux_and_verify', label: 'Bước 5/5: Ghép âm thanh vào video & xác minh có tiếng' }
  ];

  const actualSteps = Array.isArray(steps) && steps.length > 0 ? steps : defaultSteps;

  stepsList.innerHTML = actualSteps
    .map((s) => {
      let state = s.state || 'pending';
      if (!s.state) {
        if (isError && s.index === activeStepIndex) state = 'error';
        else if (s.index < activeStepIndex) state = 'completed';
        else if (s.index === activeStepIndex) state = 'running';
      }

      let icon = '⏳';
      let stateText = 'Đang chờ';
      if (state === 'completed') {
        icon = '✅';
        stateText = 'Hoàn tất';
      } else if (state === 'running') {
        icon = '🔄';
        stateText = 'Đang xử lý';
      } else if (state === 'error') {
        icon = '❌';
        stateText = 'Lỗi';
      }

      const isCurrent = s.index === activeStepIndex;
      const msg = isCurrent && currentMessage ? ` — <span style="font-weight:600;">${escapeHtml(currentMessage)}</span>` : '';

      return `
        <div class="dub-step-item ${state}">
          <div style="display:flex;align-items:center;gap:8px;">
            <span>${icon}</span>
            <span style="font-weight:600;">${escapeHtml(s.label)}</span>
            <span class="cap-pill ${state === 'completed' ? 'verified' : state === 'running' ? 'conditional' : state === 'error' ? 'unsupported' : ''}" style="font-size:10px;padding:1px 6px;">
              ${stateText}
            </span>
          </div>
          <div style="font-size:11.5px;color:#475569;margin-top:2px;padding-left:24px;">
            ${msg}
          </div>
        </div>
      `;
    })
    .join('');
}

let lastCompletedDubJob = null;

function openSubtitleEditorForCompletedDub() {
  const outPath = lastCompletedDubJob?.outputPath || lastCompletedDubJob?.outputVideoPath;
  if (!outPath) {
    toast('Chưa có video lồng tiếng hoàn tất để mở.', 'warn');
    return;
  }
  openSubtitleEditorForFile(outPath);
}

function exportOrOpenCompletedDubVideo() {
  const outPath = lastCompletedDubJob?.outputPath || lastCompletedDubJob?.outputVideoPath;
  if (!outPath) {
    toast('Chưa có video lồng tiếng hoàn tất.', 'warn');
    return;
  }
  openFileInFinder(outPath);
  toast(`📤 Đã mở thư mục chứa video lồng tiếng hoàn chỉnh: ${lastCompletedDubJob.outputFileName || ''}`);
}

function pollActiveDubbingJob(jobId) {
  if (dubbingPollTimer) clearInterval(dubbingPollTimer);
  const doneBar = document.getElementById('dubCompletedActionsBar');
  if (doneBar) doneBar.style.display = 'none';
  dubbingPollTimer = setInterval(async () => {
    try {
      const res = await fetch(`/api/dubbing/status?jobId=${encodeURIComponent(jobId)}`);
      const data = await res.json();
      if (!data.success || !data.job) {
        clearInterval(dubbingPollTimer);
        return;
      }
      const job = data.job;
      const progressFill = document.getElementById('dubJobProgressFill');
      if (progressFill) progressFill.style.width = `${job.progress || 0}%`;

      renderDubbingStepsProgress(job.steps, job.stepIndex || 1, job.step || '', job.status === 'failed' || job.status === 'error');

      if (job.status === 'completed') {
        clearInterval(dubbingPollTimer);
        lastCompletedDubJob = job;
        const cancelBtn = document.getElementById('dubCancelActiveBtn');
        if (cancelBtn) cancelBtn.style.display = 'none';
        if (doneBar) {
          doneBar.style.display = 'flex';
          const sumEl = document.getElementById('dubCompletedSummaryText');
          if (sumEl) sumEl.textContent = `✅ Hoàn tất lồng tiếng: ${job.outputFileName || ''} — Bấm "🎬 Phụ đề & Smart Blur" để chỉnh phụ đề & che chữ cũ bằng dữ liệu đã xử lý!`;
        }
        // Tự động mở danh sách bản đã lồng tiếng bên dưới để người dùng thấy ngay nút Phụ đề
        dubJobsExpanded = true;
        toast(`🎉 Lồng tiếng hoàn tất! Bạn có thể bấm "🎬 Phụ đề" để thiết kế phụ đề trên dữ liệu OCR & Timestamp có sẵn.`);
        loadDownloads();
        loadDubbingConfig(true);
      } else if (job.status === 'failed' || job.status === 'error') {
        clearInterval(dubbingPollTimer);
        const cancelBtn = document.getElementById('dubCancelActiveBtn');
        if (cancelBtn) cancelBtn.style.display = 'none';
        toast(`❌ Lồng tiếng thất bại: ${job.error || 'Lỗi không xác định'}`, 'error');
        loadDubbingConfig(true);
      } else if (job.status === 'cancelled') {
        clearInterval(dubbingPollTimer);
        const cancelBtn = document.getElementById('dubCancelActiveBtn');
        if (cancelBtn) cancelBtn.style.display = 'none';
        toast('🛑 Đã dừng lồng tiếng theo yêu cầu.', 'warn');
        loadDubbingConfig(true);
      }
    } catch (_) {}
  }, 750);
}

async function cancelActiveDubbingJob() {
  if (!activeDubbingJobId) return;
  try {
    await fetch('/api/dubbing/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: activeDubbingJobId })
    });
    toast('🛑 Đã gửi lệnh hủy lồng tiếng...', 'warn');
  } catch (e) {
    toast('Lỗi hủy lồng tiếng: ' + e.message, 'error');
  }
}

async function startDubbingProcess() {
  const dubSrc = getDubVideoSource();
  const videoPath = dubSrc.videoPath;
  const targetLang = document.getElementById('dubTargetLangSelect')?.value || 'vi';
  const voiceId = document.getElementById('dubVoiceSelect')?.value;
  const originalVolume = parseFloat(document.getElementById('dubOrigVolSlider')?.value ?? '0.8');
  const dubVolume = parseFloat(document.getElementById('dubVoiceVolSlider')?.value ?? '1.0');
  const autoDucking = Boolean(document.getElementById('dubAutoDuckingCheck')?.checked);
  const duckLevel = parseFloat(document.getElementById('dubDuckLevelSlider')?.value ?? '0.35');
  const maxTempo = parseFloat(document.getElementById('dubMaxTempoSelect')?.value ?? '1.3');
  const speakerVoices = {};
  for (const spk of getDubSpeakers()) {
    if (dubSpeakerVoiceMap[spk]) speakerVoices[spk] = dubSpeakerVoiceMap[spk];
  }
  const trParams = getDubbingTranslationParams();
  const cloudConsent = trParams.cloudConsent;

  if (!videoPath) {
    toast(dubSrc.source === 'user' ? 'Vui lòng chọn hoặc dán đường dẫn video nguồn ngoài!' : 'Vui lòng chọn video đã tải cần lồng tiếng!', 'warn');
    return;
  }
  if (!voiceId) {
    toast('Vui lòng chọn giọng đọc!', 'warn');
    return;
  }

  const selectedVoice = (dubbingCatalog.voices || []).find((v) => v.id === voiceId);
  if (selectedVoice?.requiresCloudConsent && !cloudConsent) {
    toast('Giọng đọc này yêu cầu dịch vụ Cloud. Vui lòng tích chọn "Cho phép gửi văn bản lên đám mây" hoặc chọn một giọng Local Offline.', 'warn');
    return;
  }
  if (providerNeedsCloud(trParams.translationProvider) && !cloudConsent && currentDubSegments.length === 0) {
    toast('Bộ dịch Cloud yêu cầu tích chọn "Cho phép gửi văn bản lên đám mây" trước khi chạy.', 'warn');
    return;
  }

  const stepsWrap = document.getElementById('dubPipelineStepsWrap');
  const cancelBtn = document.getElementById('dubCancelActiveBtn');
  if (stepsWrap) stepsWrap.style.display = 'block';
  if (cancelBtn) cancelBtn.style.display = 'inline-block';
  renderDubbingStepsProgress(null, 1, 'Đang gửi yêu cầu khởi tạo quy trình lồng tiếng 5 bước...');

  try {
    const res = await fetch('/api/dubbing/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath,
        source: dubSrc.source,
        inputLang: document.getElementById('dubInputLangSelect')?.value || 'auto',
        transcriptSource: document.getElementById('dubTranscriptSourceSelect')?.value || 'auto',
        outputDir: dubSrc.outputDir || undefined,
        targetLang,
        voiceId,
        originalVolume,
        dubVolume,
        autoDucking,
        duckLevel,
        maxTempo,
        speakerVoices,
        removeOriginalVoice: Boolean(document.getElementById('dubRemoveVoiceCheck')?.checked),
        sourceLang: currentDubSourceLang || '',
        ...trParams,
        customSegments: currentDubSegments.length > 0 ? currentDubSegments : null,
        burnSubtitles: Boolean(document.getElementById('dubApplySubBlurCheck')?.checked),
        blurRegions: Boolean(document.getElementById('dubApplySubBlurCheck')?.checked) ? subEdState.blurRegions : [],
        subtitleStyle: Boolean(document.getElementById('dubApplySubBlurCheck')?.checked) ? subEdState.style : null
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể bắt đầu lồng tiếng');

    activeDubbingJobId = data.job?.jobId;
    toast('🎙️ Đã khởi chạy quy trình lồng tiếng 5 bước trên máy tính...');
    pollActiveDubbingJob(activeDubbingJobId);
    loadDubbingConfig(true);
  } catch (e) {
    toast('Lỗi lồng tiếng: ' + e.message, 'error');
    if (cancelBtn) cancelBtn.style.display = 'none';
    renderDubbingStepsProgress(null, 1, 'Lỗi: ' + e.message, true);
  }
}

async function cancelDubbingProcess(jobId) {
  try {
    await fetch('/api/dubbing/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId })
    });
    toast('🛑 Đã hủy tác vụ lồng tiếng (File video gốc vẫn giữ nguyên).', 'warn');
    loadDubbingConfig(true);
  } catch (e) {
    toast('Lỗi hủy lồng tiếng: ' + e.message, 'error');
  }
}

/* Danh sách tác vụ lồng tiếng: mặc định THU GỌN (chỉ hiện số liệu), bấm để xem; khi mở chỉ hiện 10 tác vụ mới nhất */
const DUB_JOBS_PAGE = 10;
let dubJobsExpanded = false;
let dubJobsShown = DUB_JOBS_PAGE;
let lastDubJobs = [];
try {
  dubJobsExpanded = localStorage.getItem('dubJobsExpanded') === '1';
} catch (_) {}

function applyDubJobsToggleUi() {
  const wrap = document.getElementById('dubJobsList');
  const btn = document.getElementById('dubJobsToggleBtn');
  const caret = document.getElementById('dubJobsCaret');
  if (wrap) wrap.style.display = dubJobsExpanded ? '' : 'none';
  if (btn) btn.textContent = dubJobsExpanded ? 'Ẩn danh sách' : 'Hiện danh sách';
  if (caret) caret.textContent = dubJobsExpanded ? '▾' : '▸';
}

function toggleDubJobsList(force) {
  dubJobsExpanded = typeof force === 'boolean' ? force : !dubJobsExpanded;
  dubJobsShown = DUB_JOBS_PAGE;
  try {
    localStorage.setItem('dubJobsExpanded', dubJobsExpanded ? '1' : '0');
  } catch (_) {}
  applyDubJobsToggleUi();
  if (dubJobsExpanded) renderDubJobsList(lastDubJobs);
}

function showMoreDubJobs() {
  dubJobsShown += DUB_JOBS_PAGE;
  renderDubJobsList(lastDubJobs);
}

function renderDubJobsList(jobs) {
  const wrap = document.getElementById('dubJobsList');
  const stat = document.getElementById('dubJobsStatLabel');
  if (!wrap) return;
  const all = Array.isArray(jobs) ? jobs : [];
  lastDubJobs = all;
  const cnt = (f) => all.filter(f).length;
  const nRun = cnt((j) => j.status === 'processing' || j.status === 'running');
  const nDone = cnt((j) => j.status === 'completed');
  const nErr = cnt((j) => ['failed', 'error', 'interrupted'].includes(j.status));
  if (stat) stat.textContent = `${all.length} tác vụ${nRun ? ` • ${nRun} đang chạy` : ''} • ${nDone} hoàn tất${nErr ? ` • ${nErr} lỗi/gián đoạn` : ''}`;
  applyDubJobsToggleUi();
  if (!dubJobsExpanded) return; // thu gọn: không dựng danh sách dài
  const list = all.slice(0, dubJobsShown);

  if (list.length === 0) {
    wrap.innerHTML = `<div class="empty-hint">Chưa có tác vụ lồng tiếng nào.</div>`;
    return;
  }

  wrap.innerHTML = list
    .map((j) => {
      const isRunning = j.status === 'processing' || j.status === 'running';
      const isDone = j.status === 'completed';
      const isCancelled = j.status === 'cancelled';
      const isFailed = j.status === 'failed' || j.status === 'error';
      const isInterrupted = j.status === 'interrupted';
      const langLabel = j.targetLangName || (typeof j.targetLang === 'object' ? j.targetLang?.name : j.targetLang) || 'Tiếng Việt';
      const voiceLabel = j.voiceName || (typeof j.voice === 'object' ? j.voice?.name : j.voice) || 'Giọng mặc định';
      const origPct = Math.round((j.originalVolume ?? 0.2) * 100);
      const dubPct = Math.round((j.dubVolume ?? 1.0) * 100);
      const warnHtml = (j.warnings || []).length
        ? `<div class="dl-sub" style="color:#b45309;">⚠️ ${(j.warnings || []).map((w) => escapeHtml(w)).join('<br>⚠️ ')}</div>`
        : '';
      const outPath = j.outputPath || j.outputVideoPath || '';
      const outName = j.outputFileName || (outPath ? outPath.split(/[/\\]/).pop() : '') || j.inputFileName || 'Video lồng tiếng';
      const statusMsg = j.statusText || j.step || 'Đang xử lý...';
      const srcBadge = j.source === 'user' ? `<span class="badge" title="Video do người dùng chọn từ máy">Nguồn: user</span>` : '';
      const logHtml = (j.logs || []).length
        ? `<details class="extract-log-box"><summary>📜 Nhật ký (${j.logs.length} dòng)</summary><div class="extract-log">${renderLogLines(j.logs)}</div></details>`
        : '';

      return `
      <div class="dl-item">
        <div class="dl-info">
          <div class="dl-name">
            <span class="cap-pill verified">🎙️ ${escapeHtml(langLabel)} (${escapeHtml(voiceLabel)})</span>
            ${srcBadge}
            ${escapeHtml(outName)}
          </div>
          <div class="dl-sub">
            ${isRunning ? `🔄 ${escapeHtml(statusMsg)} (${j.progress || 0}%)` : ''}
            ${isDone ? `✅ Hoàn tất (${fmtSizeMB(j.totalBytes || 0)} MB • Tiếng gốc ${origPct}%, Tiếng lồng ${dubPct}%${j.autoDucking !== false ? ', Auto-Ducking' : ''}) — 📁 ${escapeHtml(outPath)}` : ''}
            ${isCancelled ? `🛑 ${escapeHtml(statusMsg || 'Đã hủy lồng tiếng')}` : ''}
            ${isFailed ? `❌ Lỗi: ${escapeHtml(j.error || statusMsg || '')}` : ''}
            ${isInterrupted ? `⚠️ ${escapeHtml(j.error || 'Tác vụ bị gián đoạn')}` : ''}
          </div>
          ${isDone ? warnHtml : ''}
          ${isRunning ? `<div class="progress-bar"><div class="progress-fill" style="width:${j.progress || 5}%"></div></div>` : ''}
          ${logHtml}
        </div>
        <div class="dl-actions">
          ${isRunning ? `<button class="btn-danger-sm" data-job="${escapeHtml(j.jobId)}" onclick="cancelDubbingProcess(this.dataset.job)">⏹ Hủy</button>` : ''}
          ${isInterrupted && j.resumable ? `<button class="btn-sm" data-job="${escapeHtml(j.jobId)}" onclick="resumeDubbingJobUi(this.dataset.job)">▶ Chạy tiếp</button>` : ''}
          ${
            isDone && outPath
              ? `
            <button class="btn-sm" style="border-color:#c7d2fe;background:#eef2ff;color:#4338ca;font-weight:700;" data-path="${escapeHtml(outPath)}" onclick="openSubtitleEditorForFile(this.dataset.path)">🎬 Phụ đề & Smart Blur</button>
            <button class="btn-sm" data-path="${escapeHtml(outPath)}" data-name="${escapeHtml(outName)}" onclick="playDownloadedVideo(this.dataset.path, this.dataset.name)">▶ Xem thử</button>
            <button class="btn-sm" data-path="${escapeHtml(outPath)}" onclick="openFileInFinder(this.dataset.path)">📤 Xuất / Mở file</button>
          `
              : ''
          }
          ${
            !isRunning && j.videoPath
              ? `<button class="btn-sm" data-path="${escapeHtml(j.videoPath)}" onclick="openDubbingForFile(this.dataset.path)">🔄 Chạy lại / Chỉnh âm lượng</button>`
              : ''
          }
        </div>
      </div>
    `;
    })
    .join('') +
    (all.length > list.length
      ? `<div style="text-align:center;padding:8px;"><button type="button" class="btn-sm" onclick="showMoreDubJobs()">Hiện thêm ${Math.min(DUB_JOBS_PAGE, all.length - list.length)} tác vụ (còn ${all.length - list.length})</button></div>`
      : '');
}

// ================= TAB 4: MA TRẬN KHẢ NĂNG & TRẠNG THÁI CÔNG CỤ (CAPABILITIES) =================
async function loadCapabilitiesMatrix(forceToast = false) {
  try {
    const res = await fetch('/api/capabilities');
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    systemCapabilities = data;
    renderTopbarEngineStatus(data);
    renderCapabilitiesFromData(data);
    if (forceToast) toast('✅ Đã kiểm tra lại thực tế toàn bộ Binary và quyền chạy trên hệ điều hành!');
  } catch (e) {
    toast('Lỗi kiểm tra khả năng hệ thống: ' + e.message, 'error');
  }
}

function renderCapabilitiesFromData(data) {
  const banner = document.getElementById('missingToolsBanner');
  const bannerText = document.getElementById('missingToolsBannerText');
  const missingTools = data.missingTools || [];
  if (banner) {
    if (missingTools.length > 0) {
      banner.style.display = 'block';
      if (bannerText) {
        bannerText.textContent = `Hệ thống phát hiện ${missingTools.length} thành phần chưa sẵn sàng: ${missingTools.map((m) => m.name).join(', ')}. Nhấn nút bên phải để tải và cài đặt từ nguồn chính thức.`;
      }
    } else {
      banner.style.display = 'none';
    }
  }

  const toolsGrid = document.getElementById('toolsProbeGrid');
  if (toolsGrid && data.tools) {
    toolsGrid.innerHTML = Object.values(data.tools)
      .map((t) => {
        return `
        <div class="tool-probe-card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <span style="font-size:13px;font-weight:700;color:#0f172a;">${escapeHtml(t.name)}</span>
            ${renderCapPillHtml(t.statusCode, t.statusLabel)}
          </div>
          <div style="font-size:11.5px;color:#334155;font-family:ui-monospace, monospace;word-break:break-all;">
            📍 Binary: ${escapeHtml(t.path || 'N/A')}
          </div>
          <div style="font-size:11.5px;color:#475569;">
            🔑 Quyền chạy (X_OK): <strong>${t.executable ? 'Có' : 'Không'}</strong> • Phiên bản: <strong>${escapeHtml(t.version || 'N/A')}</strong>
          </div>
          <div style="font-size:11px;color:${t.error ? '#b91c1c' : '#64748b'};">
            ${escapeHtml(t.error || t.fallbackNote || 'Hoạt động bình thường')}
          </div>
        </div>
      `;
      })
      .join('');
  }

  const sumWrap = document.getElementById('capSummaryBadges');
  if (sumWrap && data.summary) {
    sumWrap.innerHTML = `
      <span class="cap-pill verified">Đã kiểm tra: ${data.summary.verifiedCount || 0}</span>
      <span class="cap-pill conditional">Có điều kiện: ${data.summary.conditionalCount || 0}</span>
      <span class="cap-pill unsupported">Chưa hỗ trợ: ${data.summary.unsupportedCount || 0}</span>
      <span class="cap-pill missing_tool">Công cụ còn thiếu: ${data.summary.missingToolCount || 0}</span>
    `;
  }

  const tbody = document.getElementById('capMatrixRows');
  if (tbody && data.platformMatrix) {
    tbody.innerHTML = data.platformMatrix
      .map((row) => {
        return `
        <tr>
          <td style="font-weight:700;">${escapeHtml(row.name)}</td>
          <td>${renderCapPillHtml(row.currentOsStatus.code, row.currentOsStatus.label)}</td>
          <td>${renderCapPillHtml(row.macosStatus.code, row.macosStatus.label)}</td>
          <td>${renderCapPillHtml(row.windowsStatus.code, row.windowsStatus.label)}</td>
          <td>${renderCapPillHtml(row.singleVideoDownload.code, row.singleVideoDownload.label)}</td>
          <td>${renderCapPillHtml(row.accountVideoScan.code, row.accountVideoScan.label)}</td>
          <td style="font-size:11.5px;color:#475569;">
            <div>${escapeHtml(row.notes)}</div>
            <div style="color:#64748b;margin-top:2px;">Quét TK: ${escapeHtml(row.accountVideoScan.note)}</div>
          </td>
        </tr>
      `;
      })
      .join('');
  }
}

// ================= CÔNG CỤ CHUYỂN ĐỔI ĐỊNH DẠNG VIDEO / AUDIO (FFMPEG CONVERTER) =================
function populateConverterSavedFilesDropdown(preselectPath = '') {
  const sel = document.getElementById('convSavedFileSelect');
  if (!sel) return;
  const options = ['<option value="">-- Chọn nhanh từ các video đã tải về --</option>'];
  for (const f of allSavedFilesCache) {
    const selectedAttr = f.filePath === preselectPath ? 'selected' : '';
    options.push(
      `<option value="${escapeHtml(f.filePath)}" ${selectedAttr}>[${escapeHtml(f.platformName)}] ${escapeHtml(f.fileName)} (${fmtSizeMB(f.fileSize)} MB)</option>`
    );
  }
  sel.innerHTML = options.join('');
}

function openConverterModal(preselectPath = '') {
  populateConverterSavedFilesDropdown(preselectPath);
  if (preselectPath) {
    document.getElementById('convInputPath').value = preselectPath;
  }
  loadConversions();
  document.getElementById('converterModal').classList.add('open');
}

function openConverterForFile(filePath) {
  openConverterModal(filePath);
}

function closeConverterModal() {
  document.getElementById('converterModal').classList.remove('open');
}

function onSelectSavedFileForConvert(val) {
  if (val) {
    document.getElementById('convInputPath').value = val;
  }
}

async function browseFileForConvert() {
  try {
    const res = await fetch('/api/pick-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptText: 'Chọn file video/audio cần chuyển đổi định dạng' })
    });
    const data = await res.json();
    if (data.success && data.path) {
      document.getElementById('convInputPath').value = data.path;
    }
  } catch (e) {
    toast('Lỗi mở hộp thoại chọn file: ' + e.message, 'error');
  }
}

async function startConversion() {
  const inputPath = document.getElementById('convInputPath').value.trim();
  const targetFormat = document.getElementById('convTargetFormat').value;
  const quality = document.getElementById('convQuality').value;

  if (!inputPath) {
    toast('Vui lòng chọn file nguồn cần chuyển đổi!', 'warn');
    return;
  }

  try {
    const res = await fetch('/api/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputPath, targetFormat, quality })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể bắt đầu chuyển đổi');
    toast(`🔄 Đang chuyển đổi & xác minh định dạng .${targetFormat.toUpperCase()}...`);
    loadConversions();
  } catch (e) {
    toast('Lỗi chuyển đổi: ' + e.message, 'error');
  }
}

async function cancelConversion(jobId) {
  try {
    await fetch('/api/convert/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId })
    });
    toast('🛑 Đã dừng chuyển đổi định dạng (File nguồn vẫn được giữ nguyên).', 'warn');
    loadConversions();
  } catch (e) {
    toast('Lỗi hủy chuyển đổi: ' + e.message, 'error');
  }
}

async function loadConversions() {
  try {
    const res = await fetch('/api/conversions');
    const data = await res.json();
    const wrap = document.getElementById('conversionsList');
    const jobs = data.jobs || [];

    if (jobs.length === 0) {
      wrap.innerHTML = `<div class="empty-hint">Chưa có tác vụ chuyển đổi nào.</div>`;
      return;
    }

    wrap.innerHTML = jobs
      .map((j) => {
        const isRunning = j.status === 'converting';
        const isDone = j.status === 'completed';
        const isCancelled = j.status === 'cancelled';
        const isFailed = j.status === 'failed';

        return `
        <div class="dl-item">
          <div class="dl-info">
            <div class="dl-name">
              <span class="dl-platform-tag">-> .${escapeHtml(j.targetFormat.toUpperCase())}</span>
              ${escapeHtml(j.outputFileName)}
            </div>
            <div class="dl-sub">
              ${isRunning ? `🔄 ${escapeHtml(j.statusText || 'Đang chuyển đổi')} (${j.progress || 0}%)` : ''}
              ${isDone ? `✅ Hoàn tất (${fmtSizeMB(j.totalBytes)} MB • ${escapeHtml(j.audioStatusText || 'Đã xác minh')}) — 📁 ${escapeHtml(j.outputPath)}` : ''}
              ${isCancelled ? `🛑 ${escapeHtml(j.error || 'Đã hủy chuyển đổi (Giữ nguyên file gốc)')}` : ''}
              ${isFailed ? `❌ Lỗi: ${escapeHtml(j.error || '')}` : ''}
            </div>
            ${isRunning ? `<div class="progress-bar"><div class="progress-fill" style="width:${j.progress || 5}%"></div></div>` : ''}
          </div>
          <div class="dl-actions">
            ${isRunning ? `<button class="btn-danger-sm" onclick="cancelConversion('${escapeHtml(j.jobId)}')">⏹ Hủy</button>` : ''}
            ${
              isDone
                ? `
              <button class="btn-sm" onclick="closeConverterModal(); playDownloadedVideo('${escapeHtml(j.outputPath)}', '${escapeHtml(j.outputFileName)}')">▶ Phát</button>
              <button class="btn-sm" onclick="openFileInFinder('${escapeHtml(j.outputPath)}')">📂 Hiện file</button>
            `
                : ''
            }
          </div>
        </div>
      `;
      })
      .join('');
  } catch (_) {}
}

// ================= QUẢN LÝ THƯ MỤC LƯU TRỮ THEO NỀN TẢNG =================
async function openStorageModal() {
  try {
    const res = await fetch('/api/storage');
    const data = await res.json();
    if (data.success) {
      storageConfig = data.storage;
      renderStorageModal();
      document.getElementById('storageModal').classList.add('open');
    }
  } catch (e) {
    toast('Không thể tải cấu hình thư mục: ' + e.message, 'error');
  }
}

function closeStorageModal() {
  document.getElementById('storageModal').classList.remove('open');
}

function renderStorageModal() {
  if (!storageConfig) return;
  document.getElementById('rootDirInput').value = storageConfig.rootDir || '';

  const tbody = document.getElementById('platformStorageRows');
  tbody.innerHTML = platforms
    .map((p) => {
      const pConf = storageConfig.platforms?.[p.id] || {};
      return `
      <tr>
        <td>
          <div style="display:flex;align-items:center;gap:8px;font-weight:600;">
            <span class="p-dot" style="background:${p.color}"></span>
            ${escapeHtml(p.name)}
          </div>
        </td>
        <td>
          <input type="text" class="folder-input" id="dir_input_${p.id}" value="${escapeHtml(pConf.effectiveDir || '')}" />
        </td>
        <td>
          <div style="display:flex;gap:6px;justify-content:flex-end;">
            <button class="btn-sm" onclick="browsePlatformFolder('${p.id}')">📁 Chọn...</button>
            <button class="btn-sm" onclick="savePlatformFolder('${p.id}')">💾 Lưu</button>
            ${pConf.isCustom ? `<button class="btn-sm" onclick="resetPlatformFolder('${p.id}')">↺ Mặc định</button>` : ''}
            <button class="btn-sm" onclick="openDownloadsFolder('${p.id}')">↗ Mở</button>
          </div>
        </td>
      </tr>
    `;
    })
    .join('');
}

async function browseRootFolder() {
  try {
    const res = await fetch('/api/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptText: 'Chọn thư mục gốc lưu trữ mặc định cho tất cả nền tảng' })
    });
    const data = await res.json();
    if (data.success && data.path) {
      document.getElementById('rootDirInput').value = data.path;
      await saveRootFolder();
    }
  } catch (e) {
    toast('Lỗi mở hộp thoại chọn thư mục: ' + e.message, 'error');
  }
}

async function saveRootFolder() {
  const newRoot = document.getElementById('rootDirInput').value.trim();
  if (!newRoot) return;
  try {
    const res = await fetch('/api/storage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootDir: newRoot })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    storageConfig = data.storage;
    renderStorageModal();
    renderPlatforms();
    updateFolderLabels();
    toast('Đã cập nhật thư mục gốc mặc định!');
  } catch (e) {
    toast('Lỗi lưu thư mục gốc: ' + e.message, 'error');
  }
}

async function browsePlatformFolder(platformId) {
  try {
    const p = platforms.find((x) => x.id === platformId);
    const res = await fetch('/api/pick-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptText: `Chọn thư mục lưu riêng cho ${p ? p.name : platformId}` })
    });
    const data = await res.json();
    if (data.success && data.path) {
      document.getElementById(`dir_input_${platformId}`).value = data.path;
      await savePlatformFolder(platformId);
    }
  } catch (e) {
    toast('Lỗi chọn thư mục: ' + e.message, 'error');
  }
}

async function savePlatformFolder(platformId) {
  const val = document.getElementById(`dir_input_${platformId}`).value.trim();
  if (!val) return;
  try {
    const res = await fetch('/api/storage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customPlatformDirs: { [platformId]: val } })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    storageConfig = data.storage;
    renderStorageModal();
    renderPlatforms();
    updateFolderLabels();
    toast(`Đã lưu đường dẫn riêng cho ${platformId.toUpperCase()}!`);
  } catch (e) {
    toast('Lỗi lưu đường dẫn: ' + e.message, 'error');
  }
}

async function resetPlatformFolder(platformId) {
  try {
    const res = await fetch('/api/storage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customPlatformDirs: { [platformId]: '' } })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    storageConfig = data.storage;
    renderStorageModal();
    renderPlatforms();
    updateFolderLabels();
    toast(`Đã đặt lại thư mục mặc định cho ${platformId.toUpperCase()}`);
  } catch (e) {
    toast('Lỗi đặt lại: ' + e.message, 'error');
  }
}

// ================= MODAL 3: TẢI & CÀI ĐẶT CÔNG CỤ / MÔ HÌNH AI CÒN THIẾU =================
function openToolInstallerModal() {
  loadInstallableToolsCatalog();
  document.getElementById('toolInstallerModal')?.classList.add('open');
}

function closeToolInstallerModal() {
  document.getElementById('toolInstallerModal')?.classList.remove('open');
}

async function loadInstallableToolsCatalog() {
  const list = document.getElementById('installerToolsList');
  if (!list) return;
  list.innerHTML = `<div class="empty-hint">Đang tải danh mục công cụ và kiểm tra tính toàn vẹn...</div>`;

  try {
    const res = await fetch('/api/tools/catalog');
    const data = await res.json();
    if (!data.success) throw new Error(data.error);
    renderToolInstallerList(data.tools || []);
  } catch (e) {
    list.innerHTML = `<div class="empty-hint" style="color:#b91c1c;">Lỗi: ${escapeHtml(e.message)}</div>`;
  }
}

const REC_STYLE = {
  required: 'background:#ecfdf5;border-color:#a7f3d0;color:#047857;',
  recommended: 'background:#ecfdf5;border-color:#a7f3d0;color:#047857;',
  optional: 'background:#f1f5f9;border-color:#cbd5e1;color:#334155;',
  not_needed: 'background:#fff7ed;border-color:#fed7aa;color:#9a3412;'
};
function fmtComponentSize(mb) {
  if (mb === null || mb === undefined) return '?';
  if (mb >= 1000) return `${(mb / 1000).toFixed(1)} GB`;
  if (mb < 1) return '< 1 MB';
  return `${Math.round(mb)} MB`;
}
/** Nút trên thanh trên cùng: số thành phần đã cài / tổng */
async function refreshComponentsBadge() {
  try {
    const data = await (await fetch('/api/tools/catalog')).json();
    if (!data.success) return;
    const tools = data.tools || [];
    const n = tools.filter((t) => t.installed).length;
    const el = document.getElementById('componentsBadgeText');
    if (el) el.textContent = `${n}/${tools.length} đã cài`;
  } catch (_) {}
}

/** Xóa 1 công cụ / model để giải phóng dung lượng: hiện dung lượng, đường dẫn sẽ xóa, cảnh báo; công cụ bắt buộc phải xác nhận 2 lần. */
async function uninstallComponent(toolId) {
  try {
    const pr = await (await fetch(`/api/tools/uninstall-plan?toolId=${encodeURIComponent(toolId)}`)).json();
    if (!pr.success) return toast(pr.error || 'Không xóa được thành phần này.', 'error');
    const p = pr.plan;
    const size = fmtComponentSize(p.sizeBytes / 1048576);
    const warn = (p.warnings || []).map((w) => `⚠️ ${w}`).join('\n');
    const msg =
      `${p.critical ? '⛔ CÔNG CỤ BẮT BUỘC\n\n' : ''}Xóa "${p.name}"?\n\nGiải phóng: ${size}\nSẽ xóa:\n${p.paths.map((x) => '• ' + x).join('\n')}` +
      (warn ? `\n\n${warn}` : '') +
      '\n\nCó thể cài lại bất cứ lúc nào bằng nút "📦 Tải & Cài đặt".';
    if (!window.confirm(msg)) return;
    if (p.critical && !window.confirm(`⛔ ${p.warnings[0]}\n\nBạn CHẮC CHẮN vẫn muốn xóa công cụ bắt buộc này?`)) return;
    const res = await fetch('/api/tools/uninstall', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolId, confirmCritical: Boolean(p.critical) })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Xóa thất bại');
    toast(`🗑️ Đã xóa "${data.result.name}" — giải phóng ${fmtComponentSize(data.result.freedBytes / 1048576)}.`);
    loadInstallableToolsCatalog();
    refreshComponentsBadge();
  } catch (e) {
    toast('Lỗi xóa: ' + e.message, 'error');
  }
}

function renderToolInstallerList(tools) {
  const list = document.getElementById('installerToolsList');
  if (!list) return;

  const nInstalled = tools.filter((t) => t.installed).length;
  const missing = tools.filter((t) => !t.installed);
  const missingRec = missing.filter((t) => t.recommendation && ['required', 'recommended'].includes(t.recommendation.level));
  const sumEl = document.getElementById('installerSummary');
  if (sumEl) {
    sumEl.innerHTML =
      `Đã cài <strong>${nInstalled}/${tools.length}</strong> thành phần` +
      (missing.length ? ` • chưa cài ${missing.length} (tổng ~${fmtComponentSize(missing.reduce((m, t) => m + (t.diskSizeMB || 0), 0))})` : ' • đầy đủ') +
      (missingRec.length ? ` • <span style="color:#047857;">khuyến nghị cài: ${missingRec.map((t) => escapeHtml(t.name.split(' (')[0])).join(', ')}</span>` : '');
  }
  const badge = document.getElementById('componentsBadgeText');
  if (badge) badge.textContent = `${nInstalled}/${tools.length} đã cài`;

  if (tools.length === 0) {
    list.innerHTML = `<div class="empty-hint">Tất cả công cụ và mô hình AI đều đã sẵn sàng trên hệ thống!</div>`;
    return;
  }
  const order = { required: 0, recommended: 1, optional: 2, not_needed: 3 };
  tools = tools
    .slice()
    .sort((a, b) => Number(a.installed) - Number(b.installed) || (order[a.recommendation?.level] ?? 2) - (order[b.recommendation?.level] ?? 2));

  list.innerHTML = tools
    .map((t) => {
      const isInstalled = Boolean(t.installed);
      const sizeText = fmtComponentSize(t.diskSizeMB ?? t.estimatedSizeMB);
      const rec = t.recommendation || {};
      const recHtml = rec.label
        ? `<div style="margin-top:5px;font-size:12px;padding:5px 8px;border:1px solid;border-radius:6px;${REC_STYLE[rec.level] || ''}"><strong>Khuyến nghị: ${escapeHtml(rec.label)}</strong> — ${escapeHtml(rec.text || '')}</div>`
        : '';
      const depHtml = (t.requires || []).length && !isInstalled
        ? `<div style="font-size:11.5px;color:#64748b;margin-top:3px;">Cần có trước: ${(t.requires || []).map((d) => escapeHtml((tools.find((x) => x.id === d) || { name: d }).name.split(' (')[0])).join(', ')}</div>`
        : '';
      const declinedHtml = t.userDeclined ? `<span class="badge" title="Bạn đã chọn không cài lúc cài đặt">Đã chọn bỏ qua lúc cài</span>` : '';
      return `
        <div class="tool-install-item" id="toolCard_${escapeHtml(t.id)}">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:8px;">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span style="font-size:14px;font-weight:700;color:#0f172a;">${escapeHtml(t.name)}</span>
                <span class="badge primary">${escapeHtml(t.category || 'Công cụ')}</span>
                <span class="cap-pill ${isInstalled ? 'verified' : 'missing_tool'}">
                  ${isInstalled ? '✓ Đã cài' : '⬜ Chưa cài'}
                </span>
                ${declinedHtml}
              </div>
              <div style="font-size:12.5px;color:#0f172a;margin-top:4px;">
                <strong>Tác dụng:</strong> ${escapeHtml(t.purpose || t.description || '')}
              </div>
              ${recHtml}
              ${depHtml}
              <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:11.5px;color:#64748b;margin-top:4px;">
                <span>📦 Dung lượng: <strong>~${sizeText}</strong></span>
                <span>🌐 Nguồn chính thức: <strong>${escapeHtml(t.officialProvider || 'Official')}</strong></span>
                <span>📜 Giấy phép: <strong>${escapeHtml(t.license || 'Open Source')}</strong></span>
              </div>
            </div>

            <div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px;">
              ${
                !isInstalled
                  ? `
                <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:#334155;cursor:pointer;">
                  <input type="checkbox" id="toolConfirm_${escapeHtml(t.id)}" />
                  <span>Tôi xác nhận tải từ nguồn chính thức</span>
                </label>
                <button class="btn-primary" style="height:34px;padding:0 14px;" onclick="installTool('${escapeHtml(t.id)}')">
                  📦 Tải & Cài đặt
                </button>
              `
                  : `
                <button class="btn-sm" style="height:34px;background:#ecfdf5;border-color:#a7f3d0;color:#047857;" onclick="installTool('${escapeHtml(t.id)}', true)">
                  🔄 Tải & Cài lại
                </button>
                <button class="btn-sm" style="height:30px;${rec.level === 'required' ? 'background:#fef2f2;border-color:#fca5a5;color:#b91c1c;' : 'background:#fff;border-color:#fecaca;color:#b91c1c;'}" onclick="uninstallComponent('${escapeHtml(t.id)}')" title="${rec.level === 'required' ? 'Công cụ bắt buộc — không khuyến nghị xóa' : 'Xóa để giải phóng dung lượng (cài lại được bất cứ lúc nào)'}">
                  🗑️ Xóa${rec.level === 'required' ? ' (không khuyến nghị)' : ''}
                </button>
              `
              }
            </div>
          </div>

          <!-- Khu vực tiến độ tải & kết quả xác minh SHA-256 -->
          <div id="toolProgress_${escapeHtml(t.id)}" style="display:none;margin-top:10px;padding:8px 10px;background:#fff;border:1px solid #e2e8f0;border-radius:6px;">
            <div style="display:flex;justify-content:space-between;font-size:11.5px;color:#334155;">
              <span id="toolProgStep_${escapeHtml(t.id)}">Đang chuẩn bị...</span>
              <span id="toolProgPct_${escapeHtml(t.id)}">0%</span>
            </div>
            <div class="progress-bar" style="margin-top:6px;height:6px;">
              <div class="progress-fill" id="toolProgFill_${escapeHtml(t.id)}" style="width:0%"></div>
            </div>
          </div>

          <!-- Hướng dẫn khắc phục thủ công nếu tải thất bại -->
          ${
            Array.isArray(t.remediationSteps) && t.remediationSteps.length > 0
              ? `
            <details style="margin-top:8px;font-size:11px;color:#64748b;">
              <summary style="cursor:pointer;color:#2563eb;font-weight:600;">📖 Xem hướng dẫn cài đặt thủ công (khi máy không có mạng)</summary>
              <div style="margin-top:6px;padding:8px 10px;background:#f8fafc;border-radius:6px;border:1px solid #e2e8f0;line-height:1.5;">
                <ol style="margin:0;padding-left:18px;">
                  ${t.remediationSteps.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}
                </ol>
              </div>
            </details>
          `
              : ''
          }
        </div>
      `;
    })
    .join('');
}

async function installTool(toolId, isReinstall = false, qwenLocation = null) {
  const confirmCheck = document.getElementById(`toolConfirm_${toolId}`);
  if (!isReinstall && confirmCheck && !confirmCheck.checked) {
    toast('Vui lòng tích vào ô xác nhận đồng ý tải trước khi nhấn cài đặt!', 'warn');
    return;
  }

  const progWrap = document.getElementById(`toolProgress_${toolId}`);
  const progStep = document.getElementById(`toolProgStep_${toolId}`);
  const progFill = document.getElementById(`toolProgFill_${toolId}`);
  const progPct = document.getElementById(`toolProgPct_${toolId}`);

  if (progWrap) progWrap.style.display = 'block';
  if (progStep) progStep.textContent = 'Đang gửi yêu cầu cài đặt tới máy chủ nội bộ...';

  try {
    const res = await fetch('/api/tools/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolId, userConfirmed: true, ...(qwenLocation ? { qwenLocation } : {}) })
    });
    const data = await res.json();
    if (!data.success && data.code === 'QWEN_LOCATION_REQUIRED' && data.details) {
      // Ổ chứa thư mục người dùng (thường là C) ít chỗ → hỏi nơi cài Qwen
      const d = data.details;
      const gb = (b) => (typeof b === 'number' ? (b / 1e9).toFixed(1) : '?');
      const useApp = window.confirm(
        `Ổ ${d.userDrive} chỉ còn ${gb(d.userFree)} GB trống, AI dịch Local Qwen cần khoảng 6 GB.\n\n` +
          `• Bấm OK: cài vào thư mục ứng dụng\n   ${d.appHome}\n   (ổ ${d.appDrive}, còn ${gb(d.appFree)} GB)\n\n` +
          `• Bấm Hủy: chọn cài vào ổ ${d.userDrive} (thư mục dùng chung ${d.userHome})\n\n` +
          `Dù cài ở đâu, ứng dụng khác vẫn tìm được Qwen qua ${d.userHome}\\qwen-local.json.`
      );
      if (useApp) return installTool(toolId, true, 'app');
      const useUser = window.confirm(
        `Cài Qwen vào ổ ${d.userDrive} (${d.userHome})?${d.userTooSmall ? `\n\n⚠️ Ổ ${d.userDrive} có thể KHÔNG ĐỦ CHỖ (còn ${gb(d.userFree)} GB).` : ''}`
      );
      if (useUser) return installTool(toolId, true, 'user');
      if (progStep) progStep.textContent = 'Đã hủy cài đặt (chưa chọn nơi cài).';
      return;
    }
    if (!data.success) throw new Error(data.error);

    toast(`📦 Bắt đầu tải ${toolId}... Bạn có thể theo dõi tiến độ trực tiếp.`);
    pollToolInstallStatus(data.job?.jobId, toolId);
  } catch (e) {
    if (progStep) progStep.textContent = 'Lỗi: ' + e.message;
    toast('Lỗi cài đặt công cụ: ' + e.message, 'error');
  }
}

function pollToolInstallStatus(jobId, toolId) {
  const timer = setInterval(async () => {
    try {
      const res = await fetch(`/api/tools/install-status?jobId=${encodeURIComponent(jobId)}`);
      const data = await res.json();
      if (!data.success || !data.job) {
        clearInterval(timer);
        return;
      }
      const job = data.job;
      const progStep = document.getElementById(`toolProgStep_${toolId}`);
      const progFill = document.getElementById(`toolProgFill_${toolId}`);
      const progPct = document.getElementById(`toolProgPct_${toolId}`);

      if (progFill) progFill.style.width = `${job.progress || 0}%`;
      if (progPct) progPct.textContent = `${job.progress || 0}%`;
      if (progStep) progStep.textContent = `${job.step || 'Đang xử lý'} ${job.speedText ? '(' + job.speedText + ')' : ''}`;

      if (job.status === 'completed') {
        clearInterval(timer);
        if (progStep) progStep.innerHTML = `<span style="color:#047857;font-weight:700;">✅ Cài đặt & Xác minh Toàn vẹn (SHA-256) Thành công! Phiên bản: ${escapeHtml(job.version || '')}</span>`;
        toast(`✅ Đã cài đặt thành công ${job.toolName || toolId}!`);
        loadInstallableToolsCatalog();
        loadCapabilitiesMatrix(false);
      } else if (job.status === 'failed') {
        clearInterval(timer);
        if (progStep) progStep.innerHTML = `<span style="color:#b91c1c;font-weight:700;">❌ Thất bại: ${escapeHtml(job.error || '')}</span>`;
        toast(`❌ Không thể cài đặt ${toolId}: ${job.error || ''}`, 'error');
      }
    } catch (_) {}
  }, 750);
}

init();


// ================= TAB: TÍCH HỢP AI (AI PROVIDER MANAGER) =================
async function loadAiConfig(silent = false) {
  try {
    const res = await fetch('/api/ai/config');
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không đọc được cấu hình AI');
    aiConfigCache = data;
    if (!silent) renderAiConfig();
    populateDubAiModelSelect();
    renderDubAiStatusLine();
  } catch (e) {
    if (!silent) toast('Lỗi tải cấu hình AI: ' + e.message, 'error');
  }
}

function renderAiConfig() {
  const cfg = aiConfigCache;
  if (!cfg) return;
  const monthEl = document.getElementById('aiMonthLabel');
  if (monthEl) monthEl.textContent = `Thống kê sử dụng tháng ${cfg.month}`;

  const featWrap = document.getElementById('aiFeaturesWrap');
  if (featWrap) {
    featWrap.innerHTML = (cfg.features || [])
      .map((f) => {
        const providerOpts = cfg.providers
          .map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === f.providerId ? 'selected' : ''}>${escapeHtml(p.name)}${p.hasKey ? '' : ' (chưa có key)'}</option>`)
          .join('');
        const p = cfg.providers.find((x) => x.id === f.providerId) || cfg.providers[0];
        const models = modelOptionsFor(p);
        return `
        <div class="ai-feature-row">
          <div class="ai-feature-name">
            <strong>${escapeHtml(f.name)}</strong>
            <div style="font-size:11px;color:#64748b;">${escapeHtml(f.description || '')}</div>
          </div>
          <select class="folder-input" id="aiFeat_${escapeHtml(f.id)}_provider" style="height:32px;" onchange="onAiFeatureProviderChange('${escapeHtml(f.id)}')">${providerOpts}</select>
          ${modelSelectHtml(`aiFeat_${f.id}_model`, p, f.model || '')}
          <button type="button" class="btn-sm" onclick="saveAiFeature('${escapeHtml(f.id)}')">💾 Lưu</button>
          <div class="ai-chain-row">
            <label class="dub-check-label"><input type="checkbox" id="aiFeat_${escapeHtml(f.id)}_autofb" ${f.autoFallback !== false ? 'checked' : ''} onchange="saveAiFeature('${escapeHtml(f.id)}')" />
              <span>🔁 Tự động dự phòng khi lỗi (model khác cùng nhà cung cấp → AI Local)</span></label>
            <div style="font-size:11px;color:#475569;">Thứ tự sẽ thử: ${(f.chainPreview || []).map((t, i) => `${i + 1}. ${escapeHtml(t.providerId)}/${escapeHtml(t.model || 'tự động')}`).join(' → ') || '(chưa có nhà cung cấp sẵn sàng)'}</div>
          </div>
        </div>`;
      })
      .join('');
  }

  const grid = document.getElementById('aiProvidersGrid');
  if (!grid) return;
  grid.innerHTML = cfg.providers
    .map((p) => {
      const u = p.usageThisMonth || {};
      const lt = p.lastTest;
      const testHtml = lt
        ? lt.ok
          ? `<span class="cap-pill verified">✅ Kết nối OK • ${lt.modelCount ?? '?'} model • ${lt.latencyMs} ms</span>`
          : `<span class="cap-pill unsupported" title="${escapeHtml(lt.error || '')}">❌ ${escapeHtml(lt.code || 'Lỗi')}</span>`
        : '<span class="cap-pill">Chưa kiểm tra</span>';
      const keyHtml = p.isLocal
        ? p.hasKey
          ? `<span class="cap-pill verified">💻 Đã cài • ${(p.cachedModels || []).length} model</span>`
          : '<span class="cap-pill conditional">Chưa cài AI Local</span>'
        : p.hasKey
        ? `<span class="cap-pill verified">🔑 Đã có key ${escapeHtml(p.keyHint)}${p.keySource && p.keySource.startsWith('env') ? ' (biến môi trường)' : ''}</span>`
        : '<span class="cap-pill conditional">Chưa có API Key</span>';
      const models = modelOptionsFor(p);
      return `
      <div class="ai-provider-card" id="aiProv_${escapeHtml(p.id)}">
        <div class="ai-provider-head">
          <strong>${escapeHtml(p.name)}</strong>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">${keyHtml}${testHtml}</div>
        </div>
        ${lt && !lt.ok ? `<div class="ai-error-box">${escapeHtml(lt.error || '')}</div>` : ''}
        ${
          p.isLocal
            ? `<div style="font-size:11.5px;color:#334155;">Chạy Qwen3.5 9B ngay trên máy (Mac: Apple MLX • Windows: llama.cpp) — không cần API Key, không gửi dữ liệu ra ngoài. ${p.hasKey ? '' : '<button type="button" class="btn-sm" onclick="openToolInstallerModal()">🧰 Cài AI Local</button>'}</div>`
            : `        <label class="ai-field"><span>API Key ${p.keyHelpUrl ? `(<a href="#" onclick="openExternalUrl('${escapeHtml(p.keyHelpUrl)}');return false;">lấy key</a>)` : ''}</span>
          <input type="password" autocomplete="off" class="folder-input" id="aiKey_${escapeHtml(p.id)}" placeholder="${p.hasKey ? 'Để trống = giữ key hiện tại' : 'Dán API Key...'}" />
        </label>`
        }
        ${
          p.needsBaseUrl || p.id === 'openai'
            ? `<label class="ai-field"><span>Base URL${p.needsBaseUrl ? ' (bắt buộc, chuẩn OpenAI /v1)' : ''}</span>
                 <input type="text" class="folder-input" id="aiBase_${escapeHtml(p.id)}" value="${escapeHtml(p.baseUrl || '')}" placeholder="https://api.deepseek.com/v1 • Ollama: http://127.0.0.1:11434/v1 • LM Studio: http://127.0.0.1:1234/v1" /></label>
                 ${p.id === 'openai_compatible' ? '<div style="font-size:11px;color:#475569;">💻 Dùng Ollama/LM Studio trên máy (Windows/macOS): nhập Base URL 127.0.0.1, <strong>không cần API Key</strong>, dữ liệu không rời máy.</div>' : ''}`
            : ''
        }
        <label class="ai-field"><span>Model mặc định</span>
          ${modelSelectHtml(`aiModel_${p.id}`, p, p.defaultModel || '')}
        </label>
        <div class="ai-field-row">
          <label class="ai-field"><span>Hạn mức request/tháng (0 = không giới hạn)</span>
            <input type="number" min="0" class="folder-input" id="aiLimReq_${escapeHtml(p.id)}" value="${Number(p.limits?.monthlyRequestLimit || 0)}" /></label>
          <label class="ai-field"><span>Hạn mức token/tháng (0 = không giới hạn)</span>
            <input type="number" min="0" class="folder-input" id="aiLimTok_${escapeHtml(p.id)}" value="${Number(p.limits?.monthlyTokenLimit || 0)}" /></label>
        </div>
        <div class="ai-usage">📊 Tháng này: ${fmtNum(u.requests || 0)} request • ${fmtNum((u.inputTokens || 0) + (u.outputTokens || 0))} token (vào ${fmtNum(u.inputTokens || 0)} / ra ${fmtNum(u.outputTokens || 0)}) • ${fmtNum(u.errors || 0)} lỗi</div>
        <div class="ai-actions">
          <button type="button" class="btn-download" style="height:34px;padding:0 14px;" onclick="saveAiProvider('${escapeHtml(p.id)}')">💾 Lưu</button>
          <button type="button" class="btn-outline" style="height:34px;" onclick="testAiProvider('${escapeHtml(p.id)}')">🔌 Kiểm tra kết nối</button>
          ${p.hasKey && p.keySource === 'file' ? `<button type="button" class="btn-danger-sm" onclick="clearAiKey('${escapeHtml(p.id)}')">🗑️ Xóa key</button>` : ''}
        </div>
      </div>`;
    })
    .join('');
}

function modelSelectHtml(id, p, current) {
  const models = modelOptionsFor(p);
  const dead = new Set((p && p.unavailableModels) || []);
  const rec = (p && p.recommendedModel) || '';
  const list = current && !models.includes(current) ? [current, ...models] : models;
  return `<select class="folder-input" id="${escapeHtml(id)}" style="height:32px;">
    <option value="">Tự động${rec ? ` (khuyến nghị: ${escapeHtml(rec)})` : ''}</option>
    ${list.map((m) => `<option value="${escapeHtml(m)}" ${m === current ? 'selected' : ''}>${escapeHtml(m)}${m === rec ? ' ★' : ''}${dead.has(m) ? ' — không khả dụng' : ''}</option>`).join('')}
  </select>`;
}

async function loadAiLogs() {
  try {
    const r = await fetch('/api/ai/logs?limit=120');
    const d = await r.json();
    const box = document.getElementById('aiLogsBox');
    if (box) {
      box.textContent = (d.logs || []).length
        ? d.logs.map((l) => `[${String(l.at).replace('T', ' ').slice(0, 19)}] ${l.level || ''} ${l.providerId || ''}/${l.model || ''} ${l.code || ''}: ${l.message || ''}`).join('\n')
        : 'Chưa có sự kiện nào.';
    }
  } catch (_) {}
}

function modelOptionsFor(p) {
  if (!p) return [];
  const fromApi = (p.cachedModels || []).map((m) => m.id);
  return Array.from(new Set([...fromApi, ...(p.suggestedModels || [])])).filter(Boolean);
}

function onAiFeatureProviderChange(featureId) {
  const pid = document.getElementById(`aiFeat_${featureId}_provider`)?.value;
  const p = (aiConfigCache?.providers || []).find((x) => x.id === pid);
  const modelInput = document.getElementById(`aiFeat_${featureId}_model`);
  if (modelInput) modelInput.outerHTML = modelSelectHtml(`aiFeat_${featureId}_model`, p, '');
}

async function postAiConfig(body, okMsg) {
  const res = await fetch('/api/ai/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!data.success) throw new Error(data.error || 'Không lưu được cấu hình AI');
  aiConfigCache = data;
  renderAiConfig();
  if (okMsg) toast(okMsg);
  return data;
}

async function saveAiProvider(pid) {
  try {
    const patch = {};
    const keyEl = document.getElementById(`aiKey_${pid}`);
    if (keyEl && keyEl.value.trim()) patch.apiKey = keyEl.value.trim();
    const baseEl = document.getElementById(`aiBase_${pid}`);
    if (baseEl) patch.baseUrl = baseEl.value.trim();
    const modelEl = document.getElementById(`aiModel_${pid}`);
    if (modelEl) patch.defaultModel = modelEl.value.trim();
    const limits = {
      monthlyRequestLimit: Number(document.getElementById(`aiLimReq_${pid}`)?.value || 0),
      monthlyTokenLimit: Number(document.getElementById(`aiLimTok_${pid}`)?.value || 0)
    };
    await postAiConfig({ providers: { [pid]: patch }, limits: { [pid]: limits } }, '💾 Đã lưu cấu hình nhà cung cấp AI.');
    if (keyEl) keyEl.value = '';
  } catch (e) {
    toast('Lỗi lưu cấu hình AI: ' + e.message, 'error');
  }
}

async function clearAiKey(pid) {
  if (!confirm('Xóa API Key đã lưu của nhà cung cấp này khỏi máy?')) return;
  try {
    await postAiConfig({ providers: { [pid]: { clearKey: true } } }, '🗑️ Đã xóa API Key.');
  } catch (e) {
    toast('Lỗi xóa key: ' + e.message, 'error');
  }
}

async function testAiProvider(pid) {
  try {
    const keyEl = document.getElementById(`aiKey_${pid}`);
    if (keyEl && keyEl.value.trim()) await saveAiProvider(pid);
    toast('🔌 Đang kiểm tra kết nối tới nhà cung cấp AI...');
    const res = await fetch('/api/ai/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: pid })
    });
    const data = await res.json();
    if (data.config) {
      aiConfigCache = data.config;
      renderAiConfig();
    }
    if (data.ok) toast(`✅ Kết nối thành công (${data.latencyMs} ms, ${data.models.length} model).`);
    else toast(`❌ Kết nối thất bại: ${data.error || 'Lỗi không xác định'}`, 'error');
  } catch (e) {
    toast('Lỗi kiểm tra kết nối: ' + e.message, 'error');
  }
}

async function saveAiFeature(featureId) {
  try {
    const providerId = document.getElementById(`aiFeat_${featureId}_provider`)?.value;
    const model = document.getElementById(`aiFeat_${featureId}_model`)?.value.trim() || '';
    const autoFallback = Boolean(document.getElementById(`aiFeat_${featureId}_autofb`)?.checked);
    await postAiConfig({ features: { [featureId]: { providerId, model, autoFallback } } }, '💾 Đã lưu nhà cung cấp AI cho chức năng.');
  } catch (e) {
    toast('Lỗi lưu chức năng AI: ' + e.message, 'error');
  }
}

async function openExternalUrl(url) {
  try {
    await fetch('/api/open-external-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
  } catch (_) {}
}

document.addEventListener('DOMContentLoaded', () => {
  try {
    const cloudChk = document.getElementById('dubCloudConsentCheck');
    if (cloudChk) {
      const savedCloud = localStorage.getItem('cn_dub_cloud_consent');
      cloudChk.checked = savedCloud !== '0';
    }
  } catch (_) {}
  try {
    onDubVolumeInput();
  } catch (_) {}
  loadAiConfig(true);
  refreshComponentsBadge();
});


// ================= QUÉT NHIỀU TÀI KHOẢN =================
let activeMultiScanId = null;
let multiScanTimer = null;

async function startMultiAccountScanUi() {
  const inputs = (document.getElementById('accMultiInput')?.value || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (inputs.length === 0) {
    toast('Nhập ít nhất 1 tài khoản (mỗi dòng 1 link hoặc UID).', 'warn');
    return;
  }
  const platformId = document.getElementById('accPlatformSelect')?.value || 'auto';
  const maxPages = parseInt(document.getElementById('accMaxPages')?.value || '1', 10);
  const userConsentedCookie = Boolean(document.getElementById('accConsentCookieCheck')?.checked);
  const cookie = userConsentedCookie ? document.getElementById('accCookieInput')?.value.trim() || '' : '';
  try {
    const res = await fetch('/api/account/scan-multi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs, platformId, maxPages, userConsentedCookie, cookie })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể bắt đầu quét nhiều tài khoản');
    activeMultiScanId = data.batch.batchId;
    renderMultiScan(data.batch);
    toast(`👥 Bắt đầu quét ${data.batch.total} tài khoản (tuần tự).`);
    if (multiScanTimer) clearInterval(multiScanTimer);
    multiScanTimer = setInterval(pollMultiScan, 1500);
  } catch (e) {
    toast('Lỗi quét nhiều tài khoản: ' + e.message, 'error');
  }
}

async function pollMultiScan() {
  if (!activeMultiScanId) return;
  try {
    const res = await fetch(`/api/account/scan-multi/status?batchId=${encodeURIComponent(activeMultiScanId)}`);
    const data = await res.json();
    if (!data.success) return;
    renderMultiScan(data.batch);
    if (['completed', 'cancelled'].includes(data.batch.status)) {
      clearInterval(multiScanTimer);
      multiScanTimer = null;
      toast(`👥 Quét xong ${data.batch.done}/${data.batch.total} tài khoản — ${data.batch.totalVideos} video.`);
    }
  } catch (_) {}
}

async function cancelMultiAccountScanUi() {
  if (!activeMultiScanId) return;
  await fetch('/api/account/scan-multi/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ batchId: activeMultiScanId })
  });
  toast('🛑 Đã yêu cầu dừng quét nhiều tài khoản.', 'warn');
  pollMultiScan();
}

function renderMultiScan(batch) {
  const wrap = document.getElementById('accMultiResults');
  if (!wrap || !batch) return;
  const icon = { pending: '⏳', scanning: '🔄', completed: '✅', failed: '❌', cancelled: '🛑', unsupported: '🚫' };
  const label = { pending: 'Đang chờ', scanning: 'Đang quét', completed: 'Hoàn tất', failed: 'Thất bại', cancelled: 'Đã hủy', unsupported: 'Chưa hỗ trợ' };
  wrap.innerHTML =
    `<div style="font-size:12px;font-weight:700;margin-bottom:6px;">Tiến độ: ${batch.done}/${batch.total} tài khoản • ${batch.totalVideos} video • ${batch.status === 'scanning' ? 'đang chạy' : batch.status}</div>` +
    batch.items
      .map(
        (it) => `
      <div class="dl-item">
        <div class="dl-info">
          <div class="dl-name">${icon[it.status] || '•'} <span class="cap-pill ${it.status === 'completed' ? 'verified' : it.status === 'failed' || it.status === 'unsupported' ? 'unsupported' : 'conditional'}">${label[it.status] || it.status}</span> ${escapeHtml(it.accountName || it.input)}</div>
          <div class="dl-sub">${escapeHtml(it.platformName || '')} • ${escapeHtml(it.input)} • ${it.videosFound || 0} video${it.error ? ` • <span style="color:#b91c1c;">${escapeHtml(it.error)}</span>` : ''}</div>
        </div>
        <div class="dl-actions">
          ${it.scanId && it.videosFound > 0 ? `<button class="btn-sm" data-scan="${escapeHtml(it.scanId)}" onclick="openScanResult(this.dataset.scan)">📋 Xem & chọn video</button>` : ''}
        </div>
      </div>`
      )
      .join('');
}

async function openScanResult(scanId) {
  try {
    const res = await fetch(`/api/account/scan/status?scanId=${encodeURIComponent(scanId)}`);
    const data = await res.json();
    if (!data.success || !data.scan) throw new Error('Không tìm thấy kết quả quét');
    currentAccountScan = data.scan;
    selectedAccountVideoKeys.clear();
    renderAccountScanStatus(currentAccountScan);
    renderAccountVideos();
    document.getElementById('accVideoListCard')?.scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    toast('Lỗi mở kết quả quét: ' + e.message, 'error');
  }
}


async function resumeDubbingJobUi(jobId) {
  try {
    const r = await fetch('/api/dubbing/resume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId }) });
    const d = await r.json();
    if (!d.success) throw new Error(d.error);
    activeDubbingJobId = d.job.jobId;
    document.getElementById('dubPipelineStepsWrap').style.display = 'block';
    pollActiveDubbingJob(activeDubbingJobId);
    toast('▶ Đang chạy tiếp tác vụ lồng tiếng (dùng lại phần dịch đã lưu)...');
    loadDubbingConfig(true);
  } catch (e) {
    toast('Không chạy tiếp được: ' + e.message, 'error');
  }
}


/* ==================== TAB: SUBTITLE EDITOR + SMART BLUR + OCR ==================== */
const OCR_PARAM_UI = [
  { key: 'band_top', label: 'Vùng đọc phụ đề — từ', unit: '% chiều cao', min: 0, max: 95, step: 1, pct: true, help: 'Mép trên của vùng tìm phụ đề (0% = đỉnh khung hình). Phụ đề nằm cao hơn thường lệ thì giảm số này.' },
  { key: 'band_bottom', label: 'Vùng đọc phụ đề — đến', unit: '% chiều cao', min: 5, max: 100, step: 1, pct: true, help: 'Mép dưới của vùng tìm phụ đề (100% = đáy khung hình).' },
  { key: 'center_tol', label: 'Lệch tối đa khỏi giữa', unit: '% chiều rộng', min: 5, max: 50, step: 1, pct: true, help: 'Dòng chữ có tâm lệch khỏi giữa quá mức này bị bỏ (biển hiệu, logo ở góc). Phụ đề căn trái/phải thì tăng lên.' },
  { key: 'min_conf', label: 'Độ tin cậy tối thiểu', unit: '%', min: 50, max: 95, step: 1, pct: true, help: 'Chữ OCR đọc kém tin cậy hơn mức này bị bỏ. Tăng để bớt chữ sai; giảm nếu phụ đề nét mảnh bị sót.' },
  { key: 'fps', label: 'Số khung đọc mỗi giây', unit: 'khung/giây', min: 1, max: 10, step: 1, help: 'Nhiều hơn = mốc thời gian câu chính xác hơn, bắt được câu rất ngắn, nhưng chậm hơn.' },
  { key: 'min_duration', label: 'Bỏ dòng hiện dưới', unit: 'giây', min: 0.1, max: 2, step: 0.1, help: 'Dòng chữ chỉ thoáng qua ngắn hơn mức này bị bỏ (chữ nháy, hiệu ứng).' },
  { key: 'static_max_ratio', label: 'Bỏ chữ đứng yên quá', unit: '% thời lượng video', min: 10, max: 100, step: 5, pct: true, help: 'Chữ giống hệt nằm trên màn hình lâu hơn mức này (logo, watermark, tiêu đề cố định) bị bỏ.' }
];
let ocrSettings = null;
let ocrDefaults = null;
let ocrLastPreview = null;

const DEFAULT_SUBED_STYLE = {
  fontFamily: 'Arial',
  fontSize: 44,
  bold: true,
  italic: false,
  textColor: '#FFFFFF',
  outlineEnabled: true,
  outlineColor: '#000000',
  outlineWidth: 3.0,
  shadowEnabled: true,
  shadowColor: '#000000',
  shadowOpacity: 0.65,
  shadowDistance: 2.0,
  shadowBlur: 2.0,
  bgEnabled: false,
  bgColor: '#000000',
  bgOpacity: 0.55,
  bgPadding: 10,
  position: 'bottom',
  alignment: 'center',
  marginH: 36,
  posX: 50,
  posY: 88,
  customX: 0.5,
  customY: 0.88,
  lineSpacing: 6,
  maxCharsPerLine: 42,
  maxWidthPct: 86,
  autoWrap: true,
  textField: 'translatedText'
};

let subEdState = {
  videoPath: '',
  sourceVideoPath: '',
  isDubbed: false,
  eligibleVideos: [],
  videoInfo: { width: 1280, height: 720, duration: 0, fps: 25, hasAudio: true },
  blurRegions: [],
  selectedBlurId: null,
  showBlurPreview: true,
  segments: [],
  selectedSegIdx: -1,
  style: { ...DEFAULT_SUBED_STYLE },
  fonts: [],
  drawMode: false,
  subView: 'studio', // 'studio' | 'ocr_settings'
  cacheInfo: null,
  fileState: null,
  dragState: null,
  activeExportJobId: null,
  exportPollTimer: null,
  saveContextTimer: null,
  lastExportOutputPath: '',
  canvasBound: false,
  offscreenCanvas: null
};

function fmtOcrTime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function fmtSubEdTime(sec) {
  const n = Math.max(0, Number(sec) || 0);
  const m = Math.floor(n / 60);
  const s = (n % 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${s}`;
}
function ocrVideoPathValue() {
  return (document.getElementById('ocrVideoPath')?.value || '').trim() || document.getElementById('ocrVideoSelect')?.value || '';
}

function cloneSegmentsPreservingIdentity(list) {
  if (!Array.isArray(list)) return [];
  return list.map((seg, i) => ({
    ...seg,
    id: seg.id !== undefined && seg.id !== null ? seg.id : seg.index !== undefined ? seg.index : i + 1,
    index: seg.index !== undefined && seg.index !== null ? Number(seg.index) : i + 1,
    speakerId: seg.speakerId || 'speaker_1',
    startSec: Number(Number(seg.startSec || 0).toFixed(3)),
    endSec: Number(Math.max(Number(seg.startSec || 0) + 0.1, Number(seg.endSec || 0)).toFixed(3)),
    sourceText: String(seg.sourceText || ''),
    translatedText: String(seg.translatedText || '')
  }));
}

/**
 * Mục 6: Chuyển đổi giữa chế độ Studio Phụ đề & Smart Blur và khu vực Cài đặt Vùng đọc OCR riêng biệt (2 cột cố định preview).
 */
function switchSubEdSubView(mode = 'studio') {
  subEdState.subView = mode === 'ocr_settings' ? 'ocr_settings' : 'studio';
  const studioEl = document.getElementById('subEdStudioContainer');
  const ocrEl = document.getElementById('subEdOcrSettingsContainer');
  const btnStudio = document.getElementById('subEdViewStudioBtn');
  const btnOcr = document.getElementById('subEdViewOcrBtn');
  if (studioEl) studioEl.style.display = subEdState.subView === 'studio' ? 'grid' : 'none';
  if (ocrEl) ocrEl.style.display = subEdState.subView === 'ocr_settings' ? 'grid' : 'none';
  if (btnStudio && btnStudio.classList) btnStudio.classList.toggle('active', subEdState.subView === 'studio');
  if (btnOcr && btnOcr.classList) btnOcr.classList.toggle('active', subEdState.subView === 'ocr_settings');
  if (subEdState.subView === 'studio') {
    renderSubEdCanvasFrame();
  } else {
    renderOcrParams();
    drawOcrOverlay();
  }
}

/**
 * Mục 2: Trong tab Phụ đề & Smart Blur, CHỈ hiển thị:
 * 1. Video đã hoàn thành quá trình lồng tiếng.
 * 2. Video người dùng chủ động tải riêng từ tệp lên.
 */
function populateEligibleEditorVideoSelect(eligibleList = null, preselectPath = '') {
  const sel = document.getElementById('ocrVideoSelect');
  if (!sel) return;
  if (Array.isArray(eligibleList)) {
    subEdState.eligibleVideos = eligibleList;
  }
  const list = subEdState.eligibleVideos || [];
  const targetVal = preselectPath || sel.value || subEdState.videoPath || '';

  const opts = ['<option value="">— Chọn video đã lồng tiếng hoặc tệp tải riêng —</option>'];
  for (const item of list) {
    const isSel = item.videoPath === targetVal ? 'selected' : '';
    const tag = item.origin === 'dubbed' ? '🎙️ [Đã lồng tiếng]' : '📂 [Tệp tải riêng]';
    const cacheTag = item.hasCachedSegments && item.hasCachedOcr ? ' • ⚡ Đủ Cache OCR & Phụ đề' : item.hasCachedOcr ? ' • ⚡ Có Cache OCR' : '';
    const sizeText = item.fileSize ? ` (${fmtSizeMB(item.fileSize)} MB)` : '';
    opts.push(
      `<option value="${escapeHtml(item.videoPath)}" ${isSel}>${tag} ${escapeHtml(item.fileName)}${sizeText}${cacheTag}</option>`
    );
  }
  sel.innerHTML = opts.join('');
  if (targetVal && list.some((x) => x.videoPath === targetVal)) {
    sel.value = targetVal;
  }
}

function scheduleSaveSubEdContext() {
  if (!subEdState.videoPath) return;
  if (subEdState.saveContextTimer) clearTimeout(subEdState.saveContextTimer);
  subEdState.saveContextTimer = setTimeout(async () => {
    try {
      await fetch('/api/editor/save-context', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoPath: subEdState.videoPath,
          sourceVideoPath: subEdState.sourceVideoPath || subEdState.videoPath,
          blurRegions: subEdState.blurRegions,
          segments: subEdState.segments,
          subtitleStyle: subEdState.style
        })
      });
    } catch (_) {}
  }, 350);
}

async function loadOcrTab() {
  bindSubEdEventsOnce();

  try {
    const [ocrRes, edRes] = await Promise.allSettled([fetch('/api/ocr/settings'), fetch('/api/editor/config')]);
    if (ocrRes.status === 'fulfilled') {
      const d = await ocrRes.value.json();
      if (d && d.settings) {
        ocrSettings = d.settings;
        ocrDefaults = d.defaults;
      }
    }
    if (edRes.status === 'fulfilled') {
      const ed = await edRes.value.json();
      if (ed && ed.success) {
        if (Array.isArray(ed.fonts) && ed.fonts.length > 0) {
          subEdState.fonts = ed.fonts;
          const fontSel = document.getElementById('subStyleFont');
          if (fontSel) {
            const curFont = subEdState.style.fontFamily || 'Arial';
            fontSel.innerHTML = ed.fonts
              .map((f) => `<option value="${escapeHtml(f.family)}" ${f.family === curFont ? 'selected' : ''}>${escapeHtml(f.label)}</option>`)
              .join('');
          }
        }
        if (Array.isArray(ed.eligibleVideos)) {
          populateEligibleEditorVideoSelect(ed.eligibleVideos, subEdState.videoPath);
        }
      }
    }
  } catch (_) {}

  renderOcrParams();
  syncStyleInputsFromState();
  updateSubStyleLiveSampleBox();

  let chosenPath = ocrVideoPathValue();
  // Nếu chưa chọn video nào nhưng có video đã hoàn thành lồng tiếng mới nhất thì chọn sẵn
  if (!chosenPath && subEdState.eligibleVideos.length > 0) {
    const latestDubbed = subEdState.eligibleVideos.find((x) => x.origin === 'dubbed') || subEdState.eligibleVideos[0];
    if (latestDubbed) {
      const sel = document.getElementById('ocrVideoSelect');
      if (sel) sel.value = latestDubbed.videoPath;
      chosenPath = latestDubbed.videoPath;
    }
  }

  if (chosenPath && chosenPath !== subEdState.videoPath) {
    await onOcrVideoChange(false);
  } else {
    renderSubEdBlurList();
    renderSubEdSegmentsList();
    renderSubEdTimeline();
    renderSubEdCanvasFrame();
  }
}

function renderSubEdCacheBanner(ctx) {
  const banner = document.getElementById('subEdCacheStatusBanner');
  const translateOnlyBtn = document.getElementById('subEdTranslateOnlyBtn');
  const inPlaceCheck = document.getElementById('subEdExportInPlaceCheck');
  if (inPlaceCheck && ctx) {
    inPlaceCheck.checked = Boolean(ctx.isDubbed);
  }
  if (translateOnlyBtn) {
    translateOnlyBtn.style.display = ctx?.cacheInfo?.needsTranslationOnly ? 'inline-flex' : 'none';
  }
  if (!banner) return;
  if (!ctx || !ctx.cacheInfo) {
    banner.style.display = 'none';
    return;
  }

  const ci = ctx.cacheInfo;
  const fsState = ctx.fileState || {};
  const parts = [];

  if (ci.fromCache) {
    const segLabel =
      ci.segmentsSource === 'dubbing_metadata' || ci.segmentsSource === 'dubbing_job'
        ? `<strong>${subEdState.segments.length} câu phụ đề & timestamp đã dịch</strong> từ bản Lồng tiếng`
        : ci.segmentsSource === 'project_cache'
        ? `<strong>${subEdState.segments.length} câu phụ đề</strong> từ bộ nhớ dự án`
        : subEdState.segments.length > 0
        ? `<strong>${subEdState.segments.length} câu phụ đề</strong> từ Cache`
        : '';
    const ocrLabel =
      subEdState.blurRegions.length > 0
        ? `<strong>${subEdState.blurRegions.filter((r) => r.enabled).length}/${subEdState.blurRegions.length} vùng Smart Blur</strong> từ Cache OCR`
        : '';
    const joined = [segLabel, ocrLabel].filter(Boolean).join(' + ');
    if (joined) {
      parts.push(`<div>⚡ <strong>Đã tái sử dụng dữ liệu cũ (0 giây chờ):</strong> Nạp tự động ${joined}. Không cần chạy lại OCR hay dịch thuật.</div>`);
    }
  } else {
    parts.push(`<div>ℹ️ <strong>Tệp video mới:</strong> Bấm <strong>"🔍 Quét OCR Tự động"</strong> để lấy vùng che phụ đề cũ và <strong>"📝 Trích xuất & Dịch Phụ đề"</strong> để tạo phụ đề mới.</div>`);
  }

  if (ci.needsTranslationOnly) {
    parts.push(
      `<div style="margin-top:4px;color:#0369a1;">💡 Video đã có sẵn <strong>Cache OCR (${subEdState.segments.length} câu gốc & vùng Blur)</strong> nhưng chưa dịch sang tiếng Việt. Bấm <strong>"🌐 Dịch từ Cache OCR"</strong> ở bảng phụ đề bên dưới để dịch ngay mà không cần OCR lại!</div>`
    );
  }

  if (fsState.resumableDubJobId || fsState.resumableExtractTaskId || fsState.hasIncompletePartFiles) {
    parts.push(
      `<div style="margin-top:4px;color:#b45309;">⚠️ Phát hiện tiến trình/file trung gian chưa hoàn thành trước đó — hệ thống đã giữ lại phần dữ liệu hợp lệ để tiếp tục hoặc tái sinh an toàn.</div>`
    );
  }

  if (Array.isArray(ci.warnings) && ci.warnings.length > 0) {
    for (const w of ci.warnings) {
      parts.push(`<div style="margin-top:3px;color:#b45309;">⚠️ ${escapeHtml(w)}</div>`);
    }
  }

  banner.style.display = 'flex';
  banner.innerHTML = `<div style="flex:1;min-width:260px;">${parts.join('')}</div>`;
}

async function onOcrVideoChange(isUserUpload = false) {
  ocrLastPreview = null;
  const wrap = document.getElementById('ocrPreviewWrap');
  if (wrap) wrap.style.display = 'none';
  const emptyHint = document.getElementById('ocrPreviewEmptyHint');
  if (emptyHint) emptyHint.style.display = '';

  const sel = document.getElementById('ocrVideoSelect');
  const inp = document.getElementById('ocrVideoPath');
  let videoPath = '';
  if (isUserUpload && inp && inp.value.trim()) {
    videoPath = inp.value.trim();
  } else if (sel && sel.value) {
    videoPath = sel.value;
    if (inp) inp.value = '';
  } else if (inp && inp.value.trim()) {
    videoPath = inp.value.trim();
  }

  subEdState.videoPath = videoPath;
  const emptyOverlay = document.getElementById('subEdEmptyOverlay');
  const videoEl = document.getElementById('subEdVideo');
  const metaBadge = document.getElementById('subEdVideoMetaBadge');

  if (!videoPath) {
    if (emptyOverlay) emptyOverlay.style.display = 'flex';
    if (videoEl) videoEl.removeAttribute('src');
    if (metaBadge) metaBadge.textContent = 'Chưa chọn video';
    renderSubEdCacheBanner(null);
    renderSubEdCanvasFrame();
    return;
  }

  if (emptyOverlay) emptyOverlay.style.display = 'none';
  if (videoEl) {
    const playUrl = `/api/play-local?path=${encodeURIComponent(videoPath)}`;
    if (videoEl.getAttribute('src') !== playUrl) {
      videoEl.src = playUrl;
      videoEl.load?.();
    }
  }

  try {
    const res = await fetch('/api/editor/load-context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoPath, registerAsUploaded: Boolean(isUserUpload) })
    });
    const ctx = await res.json();
    if (ctx && ctx.success) {
      subEdState.videoPath = ctx.videoPath || videoPath;
      subEdState.sourceVideoPath = ctx.sourceVideoPath || videoPath;
      subEdState.isDubbed = Boolean(ctx.isDubbed);
      subEdState.cacheInfo = ctx.cacheInfo || null;
      subEdState.fileState = ctx.fileState || null;
      if (Array.isArray(ctx.eligibleVideos)) {
        populateEligibleEditorVideoSelect(ctx.eligibleVideos, subEdState.videoPath);
      }
      if (ctx.video) {
        subEdState.videoInfo = ctx.video;
        const w = ctx.video.width || 1280;
        const h = ctx.video.height || 720;
        const dur = Number(ctx.video.duration || 0);
        const fps = Number(ctx.video.fps || 25);
        if (metaBadge) {
          metaBadge.textContent = `${ctx.isDubbed ? '🎙️ Đã lồng tiếng • ' : '📂 Tệp riêng • '}${w}×${h} • ${fps} FPS • ${fmtSubEdTime(dur)}`;
        }
        const scrubber = document.getElementById('subEdScrubber');
        if (scrubber) scrubber.max = String(Math.max(0.1, dur));
        const ocrRange = document.getElementById('ocrTimeRange');
        if (ocrRange) ocrRange.max = String(Math.max(1, Math.floor(dur)));
      }
      subEdState.segments = cloneSegmentsPreservingIdentity(ctx.segments || []);
      subEdState.blurRegions = Array.isArray(ctx.blurRegions) ? ctx.blurRegions : [];
      subEdState.selectedBlurId = subEdState.blurRegions[0]?.id || null;
      if (ctx.subtitleStyle) {
        subEdState.style = { ...DEFAULT_SUBED_STYLE, ...ctx.subtitleStyle };
        syncStyleInputsFromState();
      }
      const ocrStatusEl = document.getElementById('subEdOcrCacheStatus');
      if (ocrStatusEl) {
        if (subEdState.blurRegions.length > 0 && ctx.cacheInfo?.hasCachedOcr) {
          ocrStatusEl.style.display = 'block';
          const enCount = subEdState.blurRegions.filter((r) => r.enabled).length;
          ocrStatusEl.innerHTML = `⚡ <strong>Đã nạp từ Cache OCR:</strong> Có sẵn <strong>${subEdState.blurRegions.length}</strong> vùng chữ (${enCount} vùng phụ đề đang bật) — không cần quét lại OCR.`;
        } else {
          ocrStatusEl.style.display = 'none';
        }
      }
      if (ctx.fileState?.completedExportPath) {
        subEdState.lastExportOutputPath = ctx.fileState.completedExportPath;
        const doneActions = document.getElementById('subEdExportDoneActions');
        if (doneActions) doneActions.style.display = 'flex';
      }
      renderSubEdCacheBanner(ctx);
    }
  } catch (_) {}

  renderSubEdBlurList();
  renderSubEdSegmentsList();
  renderSubEdTimeline();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
}

/**
 * Mục 9.4: Video đã có OCR (sourceText + bounding box) nhưng chưa có phụ đề mới (translatedText) -> Dịch trực tiếp mà không OCR lại!
 */
async function translateCachedOcrSegmentsInEditor() {
  if (subEdState.segments.length === 0) {
    toast('Chưa có câu phụ đề gốc nào từ OCR để dịch.', 'warn');
    return;
  }
  const btn = document.getElementById('subEdTranslateOnlyBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Đang dịch từ Cache OCR...';
  }
  try {
    const targetLang = document.getElementById('dubTargetLangSelect')?.value || 'vi';
    const subLang = document.getElementById('ocrSubLangSelect')?.value || 'zh';
    const trParams = typeof getDubbingTranslationParams === 'function' ? getDubbingTranslationParams() : { cloudConsent: true, translationProvider: 'auto', translationStyle: 'natural' };
    const res = await fetch('/api/dubbing/retranslate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segments: subEdState.segments,
        sourceLang: subLang,
        targetLang,
        ...trParams
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể dịch phụ đề');
    subEdState.segments = cloneSegmentsPreservingIdentity(data.segments || subEdState.segments);
    if (subEdState.cacheInfo) subEdState.cacheInfo.needsTranslationOnly = false;
    if (btn) btn.style.display = 'none';
    renderSubEdSegmentsList();
    renderSubEdTimeline();
    updateSubStyleLiveSampleBox();
    renderSubEdCanvasFrame();
    scheduleSaveSubEdContext();
    toast(`✅ Đã dịch ${subEdState.segments.length} câu phụ đề trực tiếp từ Cache OCR (không cần quét lại OCR)!`);
  } catch (e) {
    toast('Lỗi dịch phụ đề từ Cache OCR: ' + e.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🌐 Dịch từ Cache OCR (Không quét lại)';
    }
  }
}

async function pickSubEdExternalVideo() {
  try {
    const res = await fetch('/api/pick-file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptText: 'Chọn tệp video riêng cần xử lý Phụ đề & Smart Blur' })
    });
    const data = await res.json();
    if (data.success && data.path) {
      const inp = document.getElementById('ocrVideoPath');
      if (inp) inp.value = data.path;
      await onOcrVideoChange(true);
      toast('📂 Đã nạp tệp video tải riêng vào Studio Phụ đề & Smart Blur!');
    }
  } catch (e) {
    toast('Lỗi mở hộp thoại chọn file: ' + e.message, 'error');
  }
}

function openSubtitleEditorForFile(filePath) {
  if (!filePath) return;
  subEdState.videoPath = '';
  switchWorkspaceTab('ocr');
  const sel = document.getElementById('ocrVideoSelect');
  const inp = document.getElementById('ocrVideoPath');
  if (inp) inp.value = filePath;
  if (sel) sel.value = filePath;
  onOcrVideoChange(false);
}

function openSubtitleEditorFromDubbing() {
  const outPath = lastCompletedDubJob?.outputPath || lastCompletedDubJob?.outputVideoPath;
  if (outPath) {
    openSubtitleEditorForFile(outPath);
    return;
  }
  const dubSrc = getDubVideoSource();
  switchWorkspaceTab('ocr');
  if (dubSrc.videoPath) {
    const inp = document.getElementById('ocrVideoPath');
    if (inp) inp.value = dubSrc.videoPath;
    onOcrVideoChange(true);
  }
}

function syncSubtitleEditorWithDubbing() {
  if (currentDubSegments && currentDubSegments.length > 0) {
    subEdState.segments = cloneSegmentsPreservingIdentity(currentDubSegments);
    renderSubEdSegmentsList();
    renderSubEdTimeline();
    updateSubStyleLiveSampleBox();
    renderSubEdCanvasFrame();
    scheduleSaveSubEdContext();
    toast(`🔄 Đã đồng bộ ${subEdState.segments.length} câu phụ đề (giữ nguyên ID & mốc thời gian) từ tab Lồng tiếng!`);
  }
}

async function extractSubtitlesForEditor() {
  const videoPath = ocrVideoPathValue();
  if (!videoPath) {
    toast('Vui lòng chọn video ở bước 1 trước!', 'warn');
    return;
  }
  // Nếu video đã có sẵn Cache OCR nhưng chưa có bản dịch -> chỉ chạy bước dịch, tuyệt đối không OCR lại!
  if (subEdState.cacheInfo?.needsTranslationOnly && subEdState.segments.length > 0) {
    return translateCachedOcrSegmentsInEditor();
  }
  const subLang = document.getElementById('ocrSubLangSelect')?.value || 'zh';
  const targetLang = document.getElementById('dubTargetLangSelect')?.value || 'vi';
  const trParams = typeof getDubbingTranslationParams === 'function' ? getDubbingTranslationParams() : { cloudConsent: true, translationProvider: 'auto', translationStyle: 'natural' };

  try {
    toast('📝 Đang trích xuất phụ đề & dịch tự động cho video...');
    const res = await fetch('/api/dubbing/extract-task/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath: subEdState.sourceVideoPath || videoPath,
        source: 'user',
        targetLang,
        inputLang: subLang,
        transcriptSource: 'auto',
        autoDiarize: false,
        ...trParams
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể trích xuất phụ đề');
    const finalTask = await followExtractTask(data.task);
    if (finalTask && finalTask.status === 'completed' && finalTask.result?.segments) {
      subEdState.segments = cloneSegmentsPreservingIdentity(finalTask.result.segments);
      if (Array.isArray(finalTask.result.ocrRegions) && finalTask.result.ocrRegions.length > 0 && subEdState.blurRegions.length === 0) {
        subEdState.blurRegions = finalTask.result.ocrRegions;
        subEdState.selectedBlurId = subEdState.blurRegions[0]?.id || null;
      }
      renderSubEdBlurList();
      renderSubEdSegmentsList();
      renderSubEdTimeline();
      updateSubStyleLiveSampleBox();
      renderSubEdCanvasFrame();
      scheduleSaveSubEdContext();
      toast(`✅ Đã nạp ${subEdState.segments.length} câu phụ đề vào trình thiết kế!`);
    }
  } catch (e) {
    toast('Lỗi trích xuất phụ đề: ' + e.message, 'error');
  }
}

/* ---------- SMART BLUR (A1..A8, A10) ---------- */
async function runSubEdOcrDetect(forceRefresh = false) {
  const videoPath = ocrVideoPathValue();
  if (!videoPath) {
    toast('Vui lòng chọn video ở bước 1 trước khi quét OCR!', 'warn');
    return;
  }
  const btn = document.getElementById('subEdAutoOcrBtn');
  const statusEl = document.getElementById('subEdOcrCacheStatus');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Đang quét OCR phát hiện vùng chữ...';
  }
  if (statusEl) {
    statusEl.style.display = 'block';
    statusEl.textContent = '🔍 Đang lấy mẫu khung hình và gom cụm bounding box phụ đề cũ...';
  }

  try {
    const subLang = document.getElementById('ocrSubLangSelect')?.value || 'zh';
    const res = await fetch('/api/editor/ocr-detect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath,
        subLang,
        fps: ocrSettings?.fps || 2.0,
        paddingPct: 0.018,
        forceRefresh: Boolean(forceRefresh)
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Lỗi quét OCR');

    // Giữ lại các vùng thủ công của người dùng, cập nhật các vùng OCR đề xuất
    const manualRegions = subEdState.blurRegions.filter((r) => r.source === 'manual');
    const detectedRegions = (data.regions || []).map((r) => ({
      ...r,
      enabled: r.enabled !== false
    }));
    subEdState.blurRegions = [...manualRegions, ...detectedRegions];
    if (subEdState.blurRegions.length > 0 && !subEdState.selectedBlurId) {
      subEdState.selectedBlurId = subEdState.blurRegions[0].id;
    }

    if (statusEl) {
      const enabledCount = detectedRegions.filter((r) => r.enabled).length;
      const staticCount = detectedRegions.filter((r) => !r.enabled).length;
      statusEl.innerHTML =
        `${data.cached ? '⚡ <strong>Đã lấy từ Cache OCR</strong>' : '✅ <strong>Quét OCR hoàn tất</strong>'}: ` +
        `Phát hiện <strong>${detectedRegions.length}</strong> vùng chữ (${enabledCount} vùng phụ đề lặp lại đã bật sẵn` +
        `${staticCount > 0 ? `, ${staticCount} vùng watermark/chữ tĩnh đang tắt để tránh làm mờ nhầm` : ''}).`;
    }

    renderSubEdBlurList();
    renderSubEdBlurInspector();
    renderSubEdTimeline();
    renderSubEdCanvasFrame();
    toast(`✅ Phát hiện ${detectedRegions.length} vùng chữ bằng OCR!`);
  } catch (e) {
    if (statusEl) statusEl.textContent = '❌ Lỗi quét OCR: ' + e.message;
    toast('Lỗi quét OCR: ' + e.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔍 Quét OCR Tự động (A1/A2)';
    }
  }
}

function updateSubEdBlurPreviewBtnUi() {
  const isVisible = subEdState.showBlurPreview !== false;
  const checkEl = document.getElementById('subEdToggleBlurCheck');
  if (checkEl) checkEl.checked = isVisible;
  const btnEl = document.getElementById('subEdToggleBlurEffectBtn');
  if (btnEl) {
    btnEl.textContent = isVisible ? '👁️ Đang hiện Blur' : '🙈 Đang tắt Blur (Xem ảnh gốc)';
    btnEl.style.background = isVisible ? '#eff6ff' : '#fef3c7';
    btnEl.style.borderColor = isVisible ? '#93c5fd' : '#f59e0b';
    btnEl.style.color = isVisible ? '#1d4ed8' : '#b45309';
  }
}

function setSubEdBlurPreviewVisible(visible) {
  subEdState.showBlurPreview = Boolean(visible);
  updateSubEdBlurPreviewBtnUi();
  renderSubEdCanvasFrame();
}

function toggleSubEdBlurPreviewEffect() {
  setSubEdBlurPreviewVisible(subEdState.showBlurPreview === false);
}

function toggleSubEdDrawMode() {
  subEdState.drawMode = !subEdState.drawMode;
  const btn = document.getElementById('subEdDrawModeBtn');
  const canvas = document.getElementById('subEdCanvas');
  if (btn) {
    btn.style.background = subEdState.drawMode ? '#fef3c7' : '';
    btn.style.borderColor = subEdState.drawMode ? '#f59e0b' : '';
    btn.style.color = subEdState.drawMode ? '#b45309' : '';
    btn.textContent = subEdState.drawMode ? '✋ Đang bật Kéo chuột tạo vùng (Bấm để tắt)' : '✏️ Kéo chuột tạo vùng (A3)';
  }
  if (canvas) {
    canvas.classList.toggle('draw-mode', subEdState.drawMode);
  }
  if (subEdState.drawMode) {
    toast('✏️ Hãy giữ và kéo chuột trực tiếp trên khung hình video bên trái để tạo vùng làm mờ mới.');
  }
}

function addManualBlurRegion(customRect = null) {
  const dur = Math.max(1, Number(subEdState.videoInfo?.duration || 60));
  const idx = subEdState.blurRegions.length + 1;
  const newRegion = {
    id: `blur_manual_${Date.now()}_${idx}`,
    label: `Vùng làm mờ #${idx}`,
    source: 'manual',
    category: 'manual',
    enabled: true,
    effect: 'gaussian',
    strength: 38,
    intensity: 38,
    feather: 12,
    x: customRect ? customRect.x : 0.12,
    y: customRect ? customRect.y : 0.80,
    w: customRect ? customRect.w : 0.76,
    h: customRect ? customRect.h : 0.12,
    startSec: 0,
    endSec: Number(dur.toFixed(2)),
    trackMoving: false,
    keyframes: []
  };
  subEdState.blurRegions.push(newRegion);
  subEdState.selectedBlurId = newRegion.id;
  renderSubEdBlurList();
  renderSubEdBlurInspector();
  renderSubEdTimeline();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
  return newRegion;
}

function setAllBlurRegionsEnabled(enabled) {
  for (const r of subEdState.blurRegions) {
    r.enabled = Boolean(enabled);
  }
  renderSubEdBlurList();
  renderSubEdBlurInspector();
  renderSubEdTimeline();
  renderSubEdCanvasFrame();
}

function clearAllBlurRegions() {
  subEdState.blurRegions = [];
  subEdState.selectedBlurId = null;
  renderSubEdBlurList();
  renderSubEdBlurInspector();
  renderSubEdTimeline();
  renderSubEdCanvasFrame();
}

function selectBlurRegion(id) {
  subEdState.selectedBlurId = id;
  renderSubEdBlurList();
  renderSubEdBlurInspector();
  renderSubEdTimeline();
  renderSubEdCanvasFrame();
}

function toggleBlurRegion(id, enabled) {
  const r = subEdState.blurRegions.find((x) => x.id === id);
  if (!r) return;
  r.enabled = Boolean(enabled);
  renderSubEdBlurList();
  renderSubEdBlurInspector();
  renderSubEdTimeline();
  renderSubEdCanvasFrame();
}

function getSelectedBlurRegion() {
  return subEdState.blurRegions.find((r) => r.id === subEdState.selectedBlurId) || null;
}

function renderSubEdBlurList() {
  const listEl = document.getElementById('subEdBlurRegionsList');
  if (!listEl) return;

  if (subEdState.blurRegions.length === 0) {
    listEl.innerHTML = `<div class="empty-hint" style="padding:10px;font-size:12px;">Chưa có vùng làm mờ nào. Bấm "🔍 Quét OCR Tự động" hoặc "✏️ Kéo chuột tạo vùng" trên khung hình.</div>`;
    renderSubEdBlurInspector();
    return;
  }

  listEl.innerHTML = subEdState.blurRegions
    .map((r) => {
      const isSel = r.id === subEdState.selectedBlurId;
      const effectTag = r.effect === 'mosaic' ? 'Mosaic' : 'Gaussian';
      const featherVal = r.feather !== undefined ? Number(r.feather) : 12;
      const trackTag = r.trackMoving ? ' • 🎯 Tracking' : '';
      return `
        <div class="subed-blur-item ${isSel ? 'selected' : ''}" onclick="selectBlurRegion('${escapeHtml(r.id)}')">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <input type="checkbox" ${r.enabled ? 'checked' : ''} onclick="event.stopPropagation(); toggleBlurRegion('${escapeHtml(r.id)}', this.checked)" />
            <div style="min-width:0;">
              <div style="font-weight:700;color:#0f172a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
                ${escapeHtml(r.label || r.id)}
              </div>
              <div style="font-size:11px;color:#64748b;">
                ${effectTag} (${r.strength ?? r.intensity ?? 38} • Mềm viền ${featherVal}) • ${Number(r.startSec || 0).toFixed(1)}s → ${Number(r.endSec || 0).toFixed(1)}s${trackTag}
              </div>
            </div>
          </div>
          <span class="badge" style="font-size:10px;">${Math.round(r.w * 100)}×${Math.round(r.h * 100)}%</span>
        </div>
      `;
    })
    .join('');

  renderSubEdBlurInspector();
}

function renderSubEdBlurInspector() {
  const box = document.getElementById('subEdBlurInspector');
  if (!box) return;
  const r = getSelectedBlurRegion();
  if (!r) {
    box.style.display = 'none';
    return;
  }
  box.style.display = 'block';
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.value = String(v);
  };
  const setTxt = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(v);
  };
  const curStrength = r.strength ?? r.intensity ?? 38;
  const curFeather = r.feather !== undefined ? Number(r.feather) : 12;
  setTxt('subEdBlurInspectorTitle', `Tùy chỉnh: ${r.label || r.id}`);
  setVal('subEdBlurEffect', r.effect || 'gaussian');
  setVal('subEdBlurStrength', curStrength);
  setTxt('subEdBlurStrengthVal', curStrength);
  setVal('subEdBlurFeather', curFeather);
  setTxt('subEdBlurFeatherVal', curFeather);
  setVal('subEdBlurStart', Number(r.startSec || 0).toFixed(2));
  setVal('subEdBlurEnd', Number(r.endSec || 0).toFixed(2));
  setVal('subEdBlurX', (Number(r.x || 0) * 100).toFixed(1));
  setVal('subEdBlurY', (Number(r.y || 0) * 100).toFixed(1));
  setVal('subEdBlurW', (Number(r.w || 0.2) * 100).toFixed(1));
  setVal('subEdBlurH', (Number(r.h || 0.1) * 100).toFixed(1));
  const trackCheck = document.getElementById('subEdBlurTrackCheck');
  if (trackCheck) trackCheck.checked = Boolean(r.trackMoving);
  const trackStatus = document.getElementById('subEdTrackStatus');
  if (trackStatus) {
    if (r.trackMoving && Array.isArray(r.keyframes) && r.keyframes.length > 0) {
      trackStatus.textContent = `✅ Đã có ${r.keyframes.length} mốc Optical Flow.`;
    } else {
      trackStatus.textContent = '';
    }
  }
}

function updateSelectedBlurProp(prop, val) {
  const r = getSelectedBlurRegion();
  if (!r) return;
  if (prop === 'effect') {
    r.effect = val === 'mosaic' ? 'mosaic' : 'gaussian';
  } else if (prop === 'strength' || prop === 'intensity') {
    const sv = Math.max(1, Math.min(100, Math.round(Number(val) || 35)));
    r.strength = sv;
    r.intensity = sv;
    const lbl = document.getElementById('subEdBlurStrengthVal');
    if (lbl) lbl.textContent = String(sv);
  } else if (prop === 'feather') {
    const fv = Math.max(0, Math.min(50, Math.round(Number(val) ?? 12)));
    r.feather = fv;
    const lbl = document.getElementById('subEdBlurFeatherVal');
    if (lbl) lbl.textContent = String(fv);
  } else if (prop === 'startSec') {
    r.startSec = Math.max(0, Number(val) || 0);
  } else if (prop === 'endSec') {
    r.endSec = Math.max(r.startSec + 0.05, Number(val) || r.startSec + 1);
  } else if (prop === 'trackMoving') {
    r.trackMoving = Boolean(val);
  }
  renderSubEdBlurList();
  renderSubEdTimeline();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
}

function updateSelectedBlurRectFromInputs() {
  const r = getSelectedBlurRegion();
  if (!r) return;
  const x = Math.max(0, Math.min(98, Number(document.getElementById('subEdBlurX')?.value || 0))) / 100;
  const y = Math.max(0, Math.min(98, Number(document.getElementById('subEdBlurY')?.value || 0))) / 100;
  const w = Math.max(1, Math.min(100 - x * 100, Number(document.getElementById('subEdBlurW')?.value || 20))) / 100;
  const h = Math.max(1, Math.min(100 - y * 100, Number(document.getElementById('subEdBlurH')?.value || 10))) / 100;
  r.x = Number(x.toFixed(4));
  r.y = Number(y.toFixed(4));
  r.w = Number(w.toFixed(4));
  r.h = Number(h.toFixed(4));
  renderSubEdBlurList();
  renderSubEdCanvasFrame();
}

function setBlurTimeFromPlayhead(field) {
  const r = getSelectedBlurRegion();
  const video = document.getElementById('subEdVideo');
  if (!r || !video) return;
  const cur = Number((video.currentTime || 0).toFixed(2));
  if (field === 'startSec') {
    r.startSec = cur;
    if (r.endSec <= r.startSec) r.endSec = Number((r.startSec + 1.0).toFixed(2));
  } else {
    r.endSec = Math.max(r.startSec + 0.1, cur);
  }
  renderSubEdBlurList();
  renderSubEdBlurInspector();
  renderSubEdTimeline();
  renderSubEdCanvasFrame();
}

function deleteSelectedBlurRegion() {
  if (!subEdState.selectedBlurId) return;
  subEdState.blurRegions = subEdState.blurRegions.filter((r) => r.id !== subEdState.selectedBlurId);
  subEdState.selectedBlurId = subEdState.blurRegions[0]?.id || null;
  renderSubEdBlurList();
  renderSubEdBlurInspector();
  renderSubEdTimeline();
  renderSubEdCanvasFrame();
}

async function runSelectedBlurOpticalFlow() {
  const r = getSelectedBlurRegion();
  const videoPath = ocrVideoPathValue();
  if (!r || !videoPath) {
    toast('Vui lòng chọn video và 1 vùng làm mờ trước!', 'warn');
    return;
  }
  const btn = document.getElementById('subEdRunTrackBtn');
  const statusEl = document.getElementById('subEdTrackStatus');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Đang chạy Optical Flow...';
  }
  if (statusEl) statusEl.textContent = 'Đang theo dõi chuyển động...';

  try {
    const res = await fetch('/api/editor/track-region', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath,
        region: r,
        fps: 8.0
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Optical Flow thất bại');
    r.keyframes = data.keyframes || [];
    r.trackMoving = true;
    const trackCheck = document.getElementById('subEdBlurTrackCheck');
    if (trackCheck) trackCheck.checked = true;
    if (statusEl) {
      statusEl.textContent = `✅ Đã tạo ${r.keyframes.length} mốc (${data.fallbackUsed ? 'có tự giữ vị trí an toàn khi mất dấu' : 'theo dõi mượt'})`;
    }
    renderSubEdBlurList();
    renderSubEdCanvasFrame();
    toast(`🎯 Đã hoàn tất Optical Flow tracking (${r.keyframes.length} mốc thời gian)!`);
  } catch (e) {
    if (statusEl) statusEl.textContent = '❌ Lỗi: ' + e.message;
    toast('Lỗi Optical Flow: ' + e.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🎯 Chạy Optical Flow ngay';
    }
  }
}

/** Tính tọa độ (x, y, w, h) nội suy của vùng blur tại thời điểm t */
function getInterpolatedBlurRect(region, t) {
  if (region.trackMoving && Array.isArray(region.keyframes) && region.keyframes.length > 0) {
    const kfs = region.keyframes;
    if (t <= kfs[0].t) return { x: kfs[0].x, y: kfs[0].y, w: region.w, h: region.h };
    if (t >= kfs[kfs.length - 1].t) return { x: kfs[kfs.length - 1].x, y: kfs[kfs.length - 1].y, w: region.w, h: region.h };
    for (let i = 0; i < kfs.length - 1; i++) {
      const a = kfs[i];
      const b = kfs[i + 1];
      if (t >= a.t && t <= b.t) {
        const dt = Math.max(0.0001, b.t - a.t);
        const ratio = (t - a.t) / dt;
        return {
          x: a.x + (b.x - a.x) * ratio,
          y: a.y + (b.y - a.y) * ratio,
          w: region.w,
          h: region.h
        };
      }
    }
  }
  return { x: region.x, y: region.y, w: region.w, h: region.h };
}

/* ---------- SUBTITLE STYLING (B1..B13) ---------- */
function syncStyleInputsFromState() {
  const s = subEdState.style;
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.value = String(v);
  };
  const setChk = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(v);
  };
  const setTxt = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(v);
  };
  setVal('subStyleFont', s.fontFamily);
  setVal('subStyleSize', s.fontSize);
  setTxt('subStyleSizeVal', s.fontSize);
  setVal('subStyleTextField', s.textField);
  setVal('subStyleColor', s.textColor);
  setChk('subStyleBold', s.bold);
  setChk('subStyleItalic', s.italic);
  setChk('subStyleOutlineCheck', s.outlineEnabled);
  setVal('subStyleOutlineColor', s.outlineColor);
  setVal('subStyleOutlineWidth', s.outlineWidth);
  setTxt('subStyleOutlineWidthVal', s.outlineWidth);
  setChk('subStyleShadowCheck', s.shadowEnabled);
  setVal('subStyleShadowColor', s.shadowColor);
  setVal('subStyleShadowDist', s.shadowDistance);
  setTxt('subStyleShadowDistVal', s.shadowDistance);
  setVal('subStyleShadowOpacity', Math.round((s.shadowOpacity ?? 0.65) * 100));
  setTxt('subStyleShadowOpacityVal', Math.round((s.shadowOpacity ?? 0.65) * 100));
  setChk('subStyleBgCheck', s.bgEnabled);
  setVal('subStyleBgColor', s.bgColor);
  setVal('subStyleBgOpacity', Math.round((s.bgOpacity ?? 0.55) * 100));
  setTxt('subStyleBgOpacityVal', Math.round((s.bgOpacity ?? 0.55) * 100));
  setVal('subStyleBgPad', s.bgPadding);
  setTxt('subStyleBgPadVal', s.bgPadding);
  setVal('subStylePosition', s.position);
  const posX = s.posX !== undefined ? Number(s.posX) : Number(((s.customX ?? 0.5) * 100).toFixed(1));
  const posY =
    s.posY !== undefined
      ? Number(s.posY)
      : s.position === 'top'
      ? 12
      : s.position === 'middle'
      ? 50
      : s.position === 'custom'
      ? Number(((s.customY ?? 0.88) * 100).toFixed(1))
      : 88;
  setVal('subStylePosX', posX);
  setTxt('subStylePosXVal', posX);
  setVal('subStylePosY', posY);
  setTxt('subStylePosYVal', posY);
  setVal('subStyleLineSpacing', s.lineSpacing);
  setTxt('subStyleLineSpacingVal', s.lineSpacing);
  setVal('subStyleMaxChars', s.maxCharsPerLine);
  setTxt('subStyleMaxCharsVal', s.maxCharsPerLine);
  setVal('subStyleMaxWidthPct', s.maxWidthPct);
  setTxt('subStyleMaxWidthVal', s.maxWidthPct);
  setChk('subStyleAutoWrapCheck', s.autoWrap);
  updateSubEdAlignButtonsUi();
  updateSubEdBlurPreviewBtnUi();
}

function updateSubEdAlignButtonsUi() {
  const align = subEdState.style.alignment || 'center';
  ['left', 'center', 'right'].forEach((a) => {
    const id = a === 'left' ? 'subAlignLeftBtn' : a === 'right' ? 'subAlignRightBtn' : 'subAlignCenterBtn';
    const btn = document.getElementById(id);
    if (btn) {
      btn.style.background = align === a ? '#dbeafe' : '';
      btn.style.borderColor = align === a ? '#3b82f6' : '';
      btn.style.color = align === a ? '#1d4ed8' : '';
    }
  });
}

function updateSubStyleLiveSampleBox() {
  const sampleTextEl = document.getElementById('subStyleLiveSampleText');
  const sampleBoxEl = document.getElementById('subStyleLiveSampleBox');
  if (!sampleTextEl) return;

  const s = subEdState.style || DEFAULT_SUBED_STYLE;
  const activeSeg =
    subEdState.segments[subEdState.selectedSegIdx] ||
    subEdState.segments[0] ||
    { translatedText: 'Xin chào Việt Nam — Phụ đề rõ nét, tự động chia dòng chuẩn xác', sourceText: '大家好，欢迎来到测试频道' };

  let raw = activeSeg.translatedText || activeSeg.sourceText || 'Xin chào Việt Nam — Phụ đề rõ nét, tự động chia dòng chuẩn xác';
  if (s.textField === 'sourceText') {
    raw = activeSeg.sourceText || activeSeg.translatedText || raw;
  } else if (s.textField === 'bilingual') {
    const a = String(activeSeg.translatedText || '').trim();
    const b = String(activeSeg.sourceText || '').trim();
    raw = a && b && a !== b ? `${a}\n${b}` : a || b || raw;
  }

  const lines = wrapSubtitleTextClient(raw, s.maxCharsPerLine || 42, s.autoWrap !== false);
  sampleTextEl.innerHTML = lines.map((l) => escapeHtml(l)).join('<br/>');

  const scaledPx = Math.max(13, Math.min(34, Math.round((Number(s.fontSize) || 44) * 0.45)));
  sampleTextEl.style.fontFamily = `"${s.fontFamily || 'Arial'}", sans-serif`;
  sampleTextEl.style.fontSize = `${scaledPx}px`;
  sampleTextEl.style.fontWeight = s.bold ? '700' : '400';
  sampleTextEl.style.fontStyle = s.italic ? 'italic' : 'normal';
  sampleTextEl.style.color = s.textColor || '#FFFFFF';
  sampleTextEl.style.textAlign = s.alignment || 'center';
  sampleTextEl.style.lineHeight = `${Math.round(scaledPx + (Number(s.lineSpacing) || 6) * 0.5)}px`;

  if (sampleBoxEl) {
    sampleBoxEl.style.justifyContent = s.alignment === 'left' ? 'flex-start' : s.alignment === 'right' ? 'flex-end' : 'center';
  }

  const shadows = [];
  if (s.outlineEnabled && Number(s.outlineWidth) > 0) {
    const ow = Math.max(1, Math.min(4, Math.round(Number(s.outlineWidth) * 0.6)));
    const oc = s.outlineColor || '#000000';
    shadows.push(`-${ow}px -${ow}px 0 ${oc}`, `${ow}px -${ow}px 0 ${oc}`, `-${ow}px ${ow}px 0 ${oc}`, `${ow}px ${ow}px 0 ${oc}`);
  }
  if (s.shadowEnabled && Number(s.shadowDistance) > 0) {
    const sd = Math.max(1, Math.round(Number(s.shadowDistance) * 0.8));
    const sc = hexToRgbaCss(s.shadowColor || '#000000', s.shadowOpacity ?? 0.65);
    shadows.push(`${sd}px ${sd}px 3px ${sc}`);
  }
  sampleTextEl.style.textShadow = shadows.length > 0 ? shadows.join(', ') : 'none';

  if (s.bgEnabled) {
    const pad = Math.max(3, Math.round((Number(s.bgPadding) || 10) * 0.6));
    sampleTextEl.style.background = hexToRgbaCss(s.bgColor || '#000000', s.bgOpacity ?? 0.55);
    sampleTextEl.style.padding = `${pad}px ${pad + 4}px`;
    sampleTextEl.style.borderRadius = '6px';
  } else {
    sampleTextEl.style.background = 'transparent';
    sampleTextEl.style.padding = '2px 4px';
    sampleTextEl.style.borderRadius = '0';
  }
}

function setSubEdAlignment(align) {
  subEdState.style.alignment = ['left', 'center', 'right'].includes(align) ? align : 'center';
  updateSubEdAlignButtonsUi();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
}

function onSubEdPositionPresetChange(presetVal) {
  const s = subEdState.style;
  const pos = ['bottom', 'middle', 'top', 'custom'].includes(presetVal) ? presetVal : 'bottom';
  s.position = pos;
  if (pos === 'bottom') {
    s.posX = 50;
    s.posY = 88;
    s.customX = 0.5;
    s.customY = 0.88;
  } else if (pos === 'middle') {
    s.posX = 50;
    s.posY = 50;
    s.customX = 0.5;
    s.customY = 0.5;
  } else if (pos === 'top') {
    s.posX = 50;
    s.posY = 12;
    s.customX = 0.5;
    s.customY = 0.12;
  }
  syncStyleInputsFromState();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
}

function onSubEdPositionSliderInput() {
  const s = subEdState.style;
  const rawX = Number(document.getElementById('subStylePosX')?.value ?? 50);
  const rawY = Number(document.getElementById('subStylePosY')?.value ?? 88);
  const posX = Math.max(2, Math.min(98, Number(rawX.toFixed(1))));
  const posY = Math.max(2, Math.min(98, Number(rawY.toFixed(1))));
  s.position = 'custom';
  s.posX = posX;
  s.posY = posY;
  s.customX = Number((posX / 100).toFixed(4));
  s.customY = Number((posY / 100).toFixed(4));
  syncStyleInputsFromState();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
}

function resetSubEdPosition() {
  const s = subEdState.style;
  s.position = 'bottom';
  s.alignment = 'center';
  s.posX = 50;
  s.posY = 88;
  s.customX = 0.5;
  s.customY = 0.88;
  syncStyleInputsFromState();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
  toast('↺ Đã đặt lại vị trí phụ đề về mặc định (Dưới đáy: X=50%, Y=88%).');
}

function onSubEdStyleChange() {
  const s = subEdState.style;
  s.fontFamily = document.getElementById('subStyleFont')?.value || 'Arial';
  s.fontSize = Number(document.getElementById('subStyleSize')?.value || 44);
  s.textField = document.getElementById('subStyleTextField')?.value || 'translatedText';
  s.textColor = document.getElementById('subStyleColor')?.value || '#FFFFFF';
  s.bold = Boolean(document.getElementById('subStyleBold')?.checked);
  s.italic = Boolean(document.getElementById('subStyleItalic')?.checked);
  s.outlineEnabled = Boolean(document.getElementById('subStyleOutlineCheck')?.checked);
  s.outlineColor = document.getElementById('subStyleOutlineColor')?.value || '#000000';
  s.outlineWidth = Number(document.getElementById('subStyleOutlineWidth')?.value ?? 3);
  s.shadowEnabled = Boolean(document.getElementById('subStyleShadowCheck')?.checked);
  s.shadowColor = document.getElementById('subStyleShadowColor')?.value || '#000000';
  s.shadowDistance = Number(document.getElementById('subStyleShadowDist')?.value ?? 2);
  s.shadowOpacity = Number(document.getElementById('subStyleShadowOpacity')?.value ?? 65) / 100;
  s.bgEnabled = Boolean(document.getElementById('subStyleBgCheck')?.checked);
  s.bgColor = document.getElementById('subStyleBgColor')?.value || '#000000';
  s.bgOpacity = Number(document.getElementById('subStyleBgOpacity')?.value ?? 55) / 100;
  s.bgPadding = Number(document.getElementById('subStyleBgPad')?.value ?? 10);
  s.position = document.getElementById('subStylePosition')?.value || 'bottom';
  const posXEl = document.getElementById('subStylePosX');
  const posYEl = document.getElementById('subStylePosY');
  if (posXEl) {
    s.posX = Number(posXEl.value || 50);
    s.customX = Number((s.posX / 100).toFixed(4));
  }
  if (posYEl) {
    s.posY = Number(posYEl.value || 88);
    s.customY = Number((s.posY / 100).toFixed(4));
  }
  s.lineSpacing = Number(document.getElementById('subStyleLineSpacing')?.value ?? 6);
  s.maxCharsPerLine = Number(document.getElementById('subStyleMaxChars')?.value ?? 42);
  s.maxWidthPct = Number(document.getElementById('subStyleMaxWidthPct')?.value ?? 86);
  s.autoWrap = Boolean(document.getElementById('subStyleAutoWrapCheck')?.checked);

  syncStyleInputsFromState();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
}

function resetSubEdStyle() {
  subEdState.style = { ...DEFAULT_SUBED_STYLE };
  syncStyleInputsFromState();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
  toast('↺ Đã đặt lại thiết kế phụ đề về mặc định.');
}

/** Chia dòng phụ đề tiếng Việt / đa ngôn ngữ phía client (khớp 100% với wrapSubtitleText ở backend, không cắt giữa từ) */
function wrapSubtitleTextClient(text, maxCharsPerLine = 42, autoWrap = true) {
  if (!text) return [];
  const rawLines = String(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!autoWrap || maxCharsPerLine <= 0) return rawLines;
  const wrapped = [];
  for (const paragraph of rawLines) {
    if (paragraph.length <= maxCharsPerLine) {
      wrapped.push(paragraph);
      continue;
    }
    const hasSpaces = /\s/.test(paragraph);
    if (hasSpaces) {
      const words = paragraph.split(/\s+/).filter(Boolean);
      let currentLine = '';
      for (const word of words) {
        if (!currentLine) {
          currentLine = word;
        } else if (currentLine.length + 1 + word.length <= maxCharsPerLine) {
          currentLine += ' ' + word;
        } else {
          wrapped.push(currentLine);
          currentLine = word;
        }
      }
      if (currentLine) wrapped.push(currentLine);
    } else {
      for (let i = 0; i < paragraph.length; i += maxCharsPerLine) {
        wrapped.push(paragraph.slice(i, i + maxCharsPerLine));
      }
    }
  }
  return wrapped;
}

/* ---------- SUBTITLE LIST & TIMELINE (C6, C7, C8) ---------- */
function renderSubEdSegmentsList() {
  const wrap = document.getElementById('subEdSegmentsList');
  const countBadge = document.getElementById('subEdSegCountBadge');
  if (countBadge) countBadge.textContent = `${subEdState.segments.length} câu`;
  if (!wrap) return;

  if (subEdState.segments.length === 0) {
    wrap.innerHTML = `<div class="empty-hint" style="padding:14px;font-size:12px;">Chưa có câu phụ đề nào. Bấm "📝 Trích xuất & Dịch Phụ đề" ở Bước 1 hoặc "➕ Thêm câu".</div>`;
    return;
  }

  wrap.innerHTML = subEdState.segments
    .map((seg, idx) => {
      const isAct = idx === subEdState.selectedSegIdx;
      const segIdLabel = seg.id ?? seg.index ?? idx + 1;
      return `
        <div class="subed-seg-item ${isAct ? 'active' : ''}" id="subEdSegRow_${idx}">
          <button type="button" class="subed-seg-jump" onclick="jumpSubEdToSeg(${idx})" title="Tua video tới câu #${escapeHtml(segIdLabel)} (C8)">
            #${escapeHtml(segIdLabel)}
          </button>
          <input type="number" step="0.1" min="0" class="folder-input" value="${Number(seg.startSec || 0).toFixed(2)}" onchange="updateSubEdSeg(${idx}, 'startSec', this.value)" />
          <input type="number" step="0.1" min="0" class="folder-input" value="${Number(seg.endSec || 2).toFixed(2)}" onchange="updateSubEdSeg(${idx}, 'endSec', this.value)" />
          <input type="text" class="folder-input" value="${escapeHtml(seg.sourceText || '')}" oninput="updateSubEdSeg(${idx}, 'sourceText', this.value)" placeholder="Chữ gốc..." />
          <input type="text" class="folder-input" style="border-color:#93c5fd;background:#eff6ff;" value="${escapeHtml(seg.translatedText || '')}" oninput="updateSubEdSeg(${idx}, 'translatedText', this.value)" placeholder="Phụ đề tiếng Việt..." />
          <button type="button" class="btn-icon-sm" onclick="removeSubEdSeg(${idx})" title="Xóa câu này">✕</button>
        </div>
      `;
    })
    .join('');
}

function jumpSubEdToSeg(idx) {
  const seg = subEdState.segments[idx];
  if (!seg) return;
  subEdState.selectedSegIdx = idx;
  const video = document.getElementById('subEdVideo');
  if (video) {
    video.currentTime = Math.max(0, Number(seg.startSec || 0) + 0.02);
  }
  renderSubEdSegmentsList();
  renderSubEdTimeline();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
}

function updateSubEdSeg(idx, field, val) {
  const seg = subEdState.segments[idx];
  if (!seg) return;
  // Giữ nguyên ID gốc của phân đoạn (Bắt buộc Phần IV)
  if (field === 'startSec' || field === 'endSec') {
    seg[field] = Math.max(0, parseFloat(val) || 0);
    renderSubEdTimeline();
  } else {
    seg[field] = String(val ?? '');
  }
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
}

function removeSubEdSeg(idx) {
  subEdState.segments.splice(idx, 1);
  if (subEdState.selectedSegIdx >= subEdState.segments.length) {
    subEdState.selectedSegIdx = subEdState.segments.length - 1;
  }
  renderSubEdSegmentsList();
  renderSubEdTimeline();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
}

function addSubEdSegment() {
  const video = document.getElementById('subEdVideo');
  const last = subEdState.segments[subEdState.segments.length - 1];
  const startSec = video && video.currentTime > 0 ? Number(video.currentTime.toFixed(2)) : last ? Number((last.endSec + 0.2).toFixed(2)) : 0.0;
  const endSec = Number((startSec + 2.5).toFixed(2));
  const nextId = subEdState.segments.reduce((m, s) => Math.max(m, Number(s.id ?? s.index) || 0), 0) + 1;
  subEdState.segments.push({
    id: nextId,
    index: subEdState.segments.length + 1,
    speakerId: 'speaker_1',
    startSec,
    endSec,
    sourceText: '',
    translatedText: 'Câu phụ đề mới'
  });
  subEdState.selectedSegIdx = subEdState.segments.length - 1;
  renderSubEdSegmentsList();
  renderSubEdTimeline();
  updateSubStyleLiveSampleBox();
  renderSubEdCanvasFrame();
  scheduleSaveSubEdContext();
}

function renderSubEdTimeline() {
  const blurTrack = document.getElementById('subEdTimelineBlurTrack');
  const subTrack = document.getElementById('subEdTimelineSubTrack');
  const video = document.getElementById('subEdVideo');
  const dur = Math.max(1, Number(subEdState.videoInfo?.duration || video?.duration || 30));
  const cur = Number(video?.currentTime || 0);
  const playheadPct = Math.max(0, Math.min(100, (cur / dur) * 100)).toFixed(2);

  if (blurTrack) {
    const blocks = subEdState.blurRegions
      .filter((r) => r.enabled !== false)
      .map((r) => {
        const left = Math.max(0, Math.min(100, ((Number(r.startSec || 0)) / dur) * 100));
        const width = Math.max(1, Math.min(100 - left, (((Number(r.endSec || dur)) - Number(r.startSec || 0)) / dur) * 100));
        const isSel = r.id === subEdState.selectedBlurId;
        return `<div class="subed-track-block blur-block ${isSel ? 'active' : ''}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%;" onclick="event.stopPropagation(); selectBlurRegion('${escapeHtml(r.id)}')" title="${escapeHtml(r.label || r.id)} (${Number(r.startSec).toFixed(1)}s - ${Number(r.endSec).toFixed(1)}s)">${escapeHtml(r.label || 'Blur')}</div>`;
      })
      .join('');
    blurTrack.innerHTML = `${blocks}<div class="subed-track-playhead" style="left:${playheadPct}%;"></div>`;
  }

  if (subTrack) {
    const blocks = subEdState.segments
      .map((s, idx) => {
        const left = Math.max(0, Math.min(100, ((Number(s.startSec || 0)) / dur) * 100));
        const width = Math.max(0.8, Math.min(100 - left, (((Number(s.endSec || 0)) - Number(s.startSec || 0)) / dur) * 100));
        const isSel = idx === subEdState.selectedSegIdx;
        const txt = s.translatedText || s.sourceText || `#${s.id ?? idx + 1}`;
        return `<div class="subed-track-block sub-block ${isSel ? 'active' : ''}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%;" onclick="event.stopPropagation(); jumpSubEdToSeg(${idx})" title="#${escapeHtml(s.id ?? idx + 1)}: ${escapeHtml(txt)}">${escapeHtml(txt)}</div>`;
      })
      .join('');
    subTrack.innerHTML = `${blocks}<div class="subed-track-playhead" style="left:${playheadPct}%;"></div>`;
  }
}

/* ---------- LIVE PREVIEW CANVAS & ASPECT-RATIO SAFE COORDINATE MAPPING (C1, C2, A3, A6) ---------- */
function toggleSubEdPlay() {
  const video = document.getElementById('subEdVideo');
  if (!video || !subEdState.videoPath) {
    toast('Vui lòng chọn video ở bước 1 trước!', 'warn');
    return;
  }
  if (video.paused || video.ended) {
    video.play().catch((e) => toast('Không thể phát video: ' + e.message, 'error'));
  } else {
    video.pause();
  }
}

function stepSubEdTime(deltaSec) {
  const video = document.getElementById('subEdVideo');
  if (!video || !subEdState.videoPath) return;
  const dur = Number(video.duration || subEdState.videoInfo?.duration || 0);
  video.currentTime = Math.max(0, Math.min(dur > 0 ? dur : 99999, (video.currentTime || 0) + Number(deltaSec || 0)));
  renderSubEdCanvasFrame();
  renderSubEdTimeline();
}

function onSubEdScrub(val) {
  const video = document.getElementById('subEdVideo');
  if (!video) return;
  video.currentTime = Math.max(0, Number(val) || 0);
  renderSubEdCanvasFrame();
  renderSubEdTimeline();
}

/**
 * Tính khung hiển thị thực tế của nội dung video bên trong #subEdCanvas (object-fit: contain),
 * bảo đảm tọa độ vùng blur và phụ đề chính xác tuyệt đối với mọi tỷ lệ khung hình (16:9, 9:16, 1:1, 4:3).
 */
function getSubEdVideoDisplayRect(canvasWidth, canvasHeight) {
  const video = document.getElementById('subEdVideo');
  const vw = Number(video?.videoWidth || subEdState.videoInfo?.width || 1280);
  const vh = Number(video?.videoHeight || subEdState.videoInfo?.height || 720);
  if (!vw || !vh || !canvasWidth || !canvasHeight) {
    return { x: 0, y: 0, w: canvasWidth || 640, h: canvasHeight || 360, vw: 1280, vh: 720 };
  }
  const scale = Math.min(canvasWidth / vw, canvasHeight / vh);
  const w = vw * scale;
  const h = vh * scale;
  const x = (canvasWidth - w) / 2;
  const y = (canvasHeight - h) / 2;
  return { x, y, w, h, vw, vh, scale };
}

function hexToRgbaCss(hex, opacity = 1) {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex || '').trim());
  const h = m ? m[1] : '000000';
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, Number(opacity)))})`;
}

function renderSubEdCanvasFrame() {
  const canvas = document.getElementById('subEdCanvas');
  const video = document.getElementById('subEdVideo');
  if (!canvas || typeof canvas.getContext !== 'function') return;

  const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : { width: 640, height: 360 };
  const cw = Math.max(320, Math.round(rect.width || 640));
  const ch = Math.max(180, Math.round(rect.height || 360));
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, cw, ch);

  const curTime = Number(video?.currentTime || 0);
  const dur = Number(video?.duration || subEdState.videoInfo?.duration || 0);
  const clockEl = document.getElementById('subEdClockLabel');
  if (clockEl) {
    clockEl.textContent = `${fmtSubEdTime(curTime)} / ${fmtSubEdTime(dur)}`;
  }
  const scrubber = document.getElementById('subEdScrubber');
  if (scrubber && document.activeElement !== scrubber) {
    if (dur > 0) scrubber.max = String(dur);
    scrubber.value = String(curTime);
  }

  if (!subEdState.videoPath) return;

  const disp = getSubEdVideoDisplayRect(cw, ch);
  const showBlur = subEdState.showBlurPreview !== false && document.getElementById('subEdToggleBlurCheck')?.checked !== false;
  const showBoxes = document.getElementById('subEdShowBoxesCheck')?.checked !== false;
  const showSub = document.getElementById('subEdToggleSubCheck')?.checked !== false;

  // 1. Vẽ hiệu ứng Smart Blur (Gaussian / Mosaic) trực tiếp từ frame video
  for (const r of subEdState.blurRegions) {
    if (r.enabled === false) continue;
    const inTime = curTime >= Number(r.startSec || 0) - 0.02 && curTime <= Number(r.endSec || 99999) + 0.02;
    if (!inTime) continue;

    const interp = getInterpolatedBlurRect(r, curTime);
    const rx = disp.x + interp.x * disp.w;
    const ry = disp.y + interp.y * disp.h;
    const rw = Math.max(8, interp.w * disp.w);
    const rh = Math.max(8, interp.h * disp.h);

    if (showBlur && video && video.readyState >= 2) {
      const sx = Math.max(0, Math.round(interp.x * disp.vw));
      const sy = Math.max(0, Math.round(interp.y * disp.vh));
      const sw = Math.max(4, Math.min(disp.vw - sx, Math.round(interp.w * disp.vw)));
      const sh = Math.max(4, Math.min(disp.vh - sy, Math.round(interp.h * disp.vh)));

      if (!subEdState.offscreenCanvas && typeof document.createElement === 'function') {
        subEdState.offscreenCanvas = document.createElement('canvas');
      }
      if (!subEdState.offscreenCanvas2 && typeof document.createElement === 'function') {
        subEdState.offscreenCanvas2 = document.createElement('canvas');
      }
      const off = subEdState.offscreenCanvas;
      const offCtx = off && typeof off.getContext === 'function' ? off.getContext('2d') : null;
      const off2 = subEdState.offscreenCanvas2;
      const offCtx2 = off2 && typeof off2.getContext === 'function' ? off2.getContext('2d') : null;

      if (off && offCtx && sw > 0 && sh > 0) {
        const strengthVal = Math.max(1, Math.min(100, Number(r.strength ?? r.intensity ?? 38)));
        const featherVal = Math.max(0, Math.min(50, Number(r.feather ?? 12)));
        const patchW = Math.max(16, Math.round(rw));
        const patchH = Math.max(16, Math.round(rh));

        if (r.effect === 'mosaic') {
          // Mosaic Blur: thu nhỏ theo cường độ rồi phóng lại sắc nét (imageSmoothingEnabled = false)
          const factor = Math.max(3, Math.round(3 + (strengthVal / 100) * 28));
          const mw = Math.max(2, Math.round(patchW / factor));
          const mh = Math.max(2, Math.round(patchH / factor));
          if (off2 && offCtx2) {
            off2.width = mw;
            off2.height = mh;
            offCtx2.imageSmoothingEnabled = true;
            offCtx2.drawImage(video, sx, sy, sw, sh, 0, 0, mw, mh);

            off.width = patchW;
            off.height = patchH;
            offCtx.clearRect(0, 0, patchW, patchH);
            offCtx.imageSmoothingEnabled = false;
            offCtx.drawImage(off2, 0, 0, mw, mh, 0, 0, patchW, patchH);
          } else {
            off.width = mw;
            off.height = mh;
            offCtx.imageSmoothingEnabled = true;
            offCtx.drawImage(video, sx, sy, sw, sh, 0, 0, mw, mh);
          }
        } else {
          // Gaussian Blur: kết hợp đa tầng Bilinear Downscale/Upscale + ctx.filter để hiển thị rõ nét ngay lập tức
          // trên mọi trình duyệt và macOS WKWebView theo đúng mức cường độ (5..100)
          const downRatio = Math.max(1.8, 1.4 + (strengthVal / 100) * 15.5);
          const dw1 = Math.max(3, Math.round(patchW / downRatio));
          const dh1 = Math.max(3, Math.round(patchH / downRatio));
          const dw2 = Math.max(2, Math.round(dw1 * 0.65));
          const dh2 = Math.max(2, Math.round(dh1 * 0.65));
          const blurPx = Math.max(1.5, Number(((strengthVal / 100) * 14).toFixed(1)));

          off.width = patchW;
          off.height = patchH;
          offCtx.clearRect(0, 0, patchW, patchH);

          if (off2 && offCtx2) {
            off2.width = dw1;
            off2.height = dh1;
            offCtx2.imageSmoothingEnabled = true;
            offCtx2.drawImage(video, sx, sy, sw, sh, 0, 0, dw1, dh1);

            // Bước mịn thứ 2 để loại bỏ hoàn toàn răng cưa, tạo phân bố Gaussian mượt
            offCtx.imageSmoothingEnabled = true;
            offCtx.drawImage(off2, 0, 0, dw1, dh1, 0, 0, dw2, dh2);
            offCtx2.clearRect(0, 0, dw1, dw1);
            offCtx2.drawImage(off, 0, 0, dw2, dh2, 0, 0, dw1, dh1);

            offCtx.clearRect(0, 0, patchW, patchH);
            offCtx.save();
            if ('filter' in offCtx) {
              offCtx.filter = `blur(${blurPx}px)`;
            }
            // Vẽ mở rộng nhẹ ra ngoài biên trước khi clip/feather để tránh viền tối khi blur
            const bleed = Math.min(12, Math.round(blurPx));
            offCtx.drawImage(off2, 0, 0, dw1, dh1, -bleed, -bleed, patchW + bleed * 2, patchH + bleed * 2);
            offCtx.restore();
          } else {
            offCtx.save();
            if ('filter' in offCtx) offCtx.filter = `blur(${blurPx}px)`;
            offCtx.drawImage(video, sx, sy, sw, sh, 0, 0, patchW, patchH);
            offCtx.restore();
          }
        }

        // Áp dụng độ mềm viền Feather (0..50) cho cả Gaussian Blur và Mosaic Blur trên Preview
        if (featherVal > 0 && off.width === patchW && off.height === patchH && typeof offCtx.createLinearGradient === 'function') {
          const maxFeather = Math.max(1, Math.floor(Math.min(patchW, patchH) * 0.45));
          const fPx = Math.max(2, Math.min(maxFeather, Math.round(Math.min(patchW, patchH) * (featherVal / 100) * 0.85)));
          const fxRatio = Math.min(0.46, fPx / Math.max(1, patchW));
          const fyRatio = Math.min(0.46, fPx / Math.max(1, patchH));

          offCtx.save();
          offCtx.globalCompositeOperation = 'destination-in';

          // Mặt nạ mềm viền ngang (Trái - Phải)
          const gradH = offCtx.createLinearGradient(0, 0, patchW, 0);
          gradH.addColorStop(0, 'rgba(0,0,0,0)');
          gradH.addColorStop(fxRatio * 0.45, 'rgba(0,0,0,0.45)');
          gradH.addColorStop(fxRatio, 'rgba(0,0,0,1)');
          gradH.addColorStop(1 - fxRatio, 'rgba(0,0,0,1)');
          gradH.addColorStop(1 - fxRatio * 0.45, 'rgba(0,0,0,0.45)');
          gradH.addColorStop(1, 'rgba(0,0,0,0)');
          offCtx.fillStyle = gradH;
          offCtx.fillRect(0, 0, patchW, patchH);

          // Mặt nạ mềm viền dọc (Trên - Dưới)
          const gradV = offCtx.createLinearGradient(0, 0, 0, patchH);
          gradV.addColorStop(0, 'rgba(0,0,0,0)');
          gradV.addColorStop(fyRatio * 0.45, 'rgba(0,0,0,0.45)');
          gradV.addColorStop(fyRatio, 'rgba(0,0,0,1)');
          gradV.addColorStop(1 - fyRatio, 'rgba(0,0,0,1)');
          gradV.addColorStop(1 - fyRatio * 0.45, 'rgba(0,0,0,0.45)');
          gradV.addColorStop(1, 'rgba(0,0,0,0)');
          offCtx.fillStyle = gradV;
          offCtx.fillRect(0, 0, patchW, patchH);

          offCtx.restore();
        }

        ctx.save();
        if (r.effect === 'mosaic' && off.width !== patchW) {
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(off, 0, 0, off.width, off.height, rx, ry, rw, rh);
        } else {
          ctx.drawImage(off, 0, 0, off.width, off.height, rx, ry, rw, rh);
        }
        ctx.restore();
      } else {
        // Fallback bán trong suốt nếu video chưa decode frame
        ctx.fillStyle = 'rgba(15, 23, 42, 0.65)';
        ctx.fillRect(rx, ry, rw, rh);
      }
    }

    // Vẽ khung điều khiển vùng blur (A6)
    if (showBoxes) {
      const isSel = r.id === subEdState.selectedBlurId;
      ctx.save();
      ctx.strokeStyle = isSel ? '#f59e0b' : 'rgba(56, 189, 248, 0.85)';
      ctx.lineWidth = isSel ? 2 : 1.5;
      ctx.setLineDash(isSel ? [] : [5, 3]);
      ctx.strokeRect(rx, ry, rw, rh);

      // Nhãn vùng
      ctx.setLineDash([]);
      ctx.font = '600 10.5px -apple-system, BlinkMacSystemFont, sans-serif';
      const tag = `${r.label || 'Blur'} (${r.effect === 'mosaic' ? 'Mosaic' : 'Gaussian'})`;
      const tw = ctx.measureText(tag).width + 8;
      ctx.fillStyle = isSel ? '#f59e0b' : 'rgba(15, 23, 42, 0.78)';
      ctx.fillRect(rx, Math.max(disp.y, ry - 16), tw, 16);
      ctx.fillStyle = isSel ? '#0f172a' : '#f8fafc';
      ctx.fillText(tag, rx + 4, Math.max(disp.y + 12, ry - 4));

      // 8 điểm kéo (handles) khi vùng đang được chọn
      if (isSel) {
        const handles = getBoxHandles(rx, ry, rw, rh);
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#d97706';
        ctx.lineWidth = 1.5;
        for (const h of handles) {
          ctx.fillRect(h.x - 4, h.y - 4, 8, 8);
          ctx.strokeRect(h.x - 4, h.y - 4, 8, 8);
        }
      }
      ctx.restore();
    }
  }

  // Nếu người dùng đang kéo chuột tạo vùng mới (A3)
  if (subEdState.dragState && subEdState.dragState.mode === 'create') {
    const ds = subEdState.dragState;
    const x = Math.min(ds.startX, ds.curX);
    const y = Math.min(ds.startY, ds.curY);
    const w = Math.abs(ds.curX - ds.startX);
    const h = Math.abs(ds.curY - ds.startY);
    ctx.save();
    ctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 3]);
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
  }

  // 2. Vẽ phụ đề mới với đầy đủ style tiếng Việt Unicode (B1..B13, C1, C2)
  if (showSub && subEdState.segments.length > 0) {
    const activeSeg = subEdState.segments.find((s) => curTime >= Number(s.startSec || 0) && curTime <= Number(s.endSec || 0));
    if (activeSeg) {
      drawStyledSubtitleOnCanvas(ctx, disp, activeSeg, subEdState.style);
    }
  }
}

function drawStyledSubtitleOnCanvas(ctx, disp, seg, style) {
  let rawText = '';
  if (style.textField === 'sourceText') {
    rawText = seg.sourceText || seg.translatedText || '';
  } else if (style.textField === 'bilingual') {
    const a = String(seg.translatedText || '').trim();
    const b = String(seg.sourceText || '').trim();
    rawText = a && b && a !== b ? `${a}\n${b}` : a || b;
  } else {
    rawText = seg.translatedText || seg.sourceText || '';
  }
  if (!rawText || !rawText.trim()) return;

  const lines = wrapSubtitleTextClient(rawText, style.maxCharsPerLine || 42, style.autoWrap !== false);
  if (lines.length === 0) return;

  // Quy đổi kích thước chữ đồng bộ 1:1 với generateAssContent (libass) ở mọi độ phân giải (16:9, 9:16, 1:1, 4:3)
  const playW = Math.max(320, Math.round(Number(disp.vw) || 1920));
  const playH = Math.max(240, Math.round(Number(disp.vh) || 1080));
  const refDim = playW < playH ? playW * (1080 / 608) : playH;
  const assScale = refDim / 1080;
  const videoToCanvasScale = disp.h / playH;
  const scaleFactor = assScale * videoToCanvasScale;
  // Trong libass/FreeType, Fontsize là tổng chiều cao bảng font (ascender + descender + internal leading),
  // tương ứng hệ số 0.78 trên em-square của HTML5 Canvas để chiều cao pixel chữ cái khớp 100% với video xuất thực tế
  const LIBASS_TO_CANVAS_EM_RATIO = 0.78;
  const fontPx = Math.max(8, Number(((Number(style.fontSize) || 44) * scaleFactor * LIBASS_TO_CANVAS_EM_RATIO).toFixed(2)));
  const lineGapPx = (Number(style.lineSpacing) || 6) * scaleFactor;
  const lineHeight = fontPx * 1.18 + lineGapPx;
  const padPx = (Number(style.bgPadding) || 10) * scaleFactor;
  const outlinePx = style.outlineEnabled ? Math.max(0.5, (Number(style.outlineWidth) || 3) * scaleFactor * 0.85) : 0;

  ctx.save();
  const fontWeight = style.bold ? '700' : '400';
  const fontStyle = style.italic ? 'italic' : 'normal';
  ctx.font = `${fontStyle} ${fontWeight} ${fontPx}px "${style.fontFamily || 'Arial'}", sans-serif`;
  ctx.textBaseline = 'middle';

  // Đo chiều rộng từng dòng
  const lineWidths = lines.map((l) => ctx.measureText(l).width);
  const maxLineW = Math.max(...lineWidths, 10);
  const totalBlockH = lines.length * lineHeight - lineGapPx;

  // Tính tọa độ X và Y trực tiếp từ posX / posY (customX / customY) đồng nhất cho cả preset lẫn tùy chỉnh
  const cx = style.customX !== undefined ? Number(style.customX) : style.posX !== undefined ? Number(style.posX) / 100 : 0.5;
  const cy =
    style.customY !== undefined
      ? Number(style.customY)
      : style.posY !== undefined
      ? Number(style.posY) / 100
      : style.position === 'top'
      ? 0.12
      : style.position === 'middle'
      ? 0.5
      : 0.88;
  const anchorX = disp.x + cx * disp.w;
  const blockTopY = disp.y + cy * disp.h - totalBlockH / 2;

  // Vẽ Background Box nếu bật (B7, B8)
  if (style.bgEnabled) {
    let boxX = anchorX - maxLineW / 2 - padPx;
    if (style.alignment === 'left') boxX = anchorX - padPx;
    else if (style.alignment === 'right') boxX = anchorX - maxLineW - padPx;

    const boxY = blockTopY - padPx;
    const boxW = maxLineW + padPx * 2;
    const boxH = totalBlockH + padPx * 2;

    ctx.fillStyle = hexToRgbaCss(style.bgColor || '#000000', style.bgOpacity ?? 0.55);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(boxX, boxY, boxW, boxH, 6);
    } else {
      ctx.rect(boxX, boxY, boxW, boxH);
    }
    ctx.fill();
  }

  // Vẽ từng dòng chữ
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lw = lineWidths[i];
    const lineCenterY = blockTopY + i * lineHeight + fontPx / 2;
    let drawX = anchorX - lw / 2;
    if (style.alignment === 'left') drawX = anchorX;
    else if (style.alignment === 'right') drawX = anchorX - lw;

    // Shadow (B5, B6)
    if (style.shadowEnabled && Number(style.shadowDistance) > 0) {
      ctx.save();
      const sDist = Math.max(1, Number(style.shadowDistance) * scaleFactor);
      ctx.shadowColor = hexToRgbaCss(style.shadowColor || '#000000', style.shadowOpacity ?? 0.65);
      ctx.shadowOffsetX = sDist;
      ctx.shadowOffsetY = sDist;
      ctx.shadowBlur = Math.max(0, (Number(style.shadowBlur) || 2) * scaleFactor);
      ctx.fillStyle = hexToRgbaCss(style.shadowColor || '#000000', style.shadowOpacity ?? 0.65);
      ctx.fillText(line, drawX, lineCenterY);
      ctx.restore();
    }

    // Outline (B4)
    if (style.outlineEnabled && outlinePx > 0) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      ctx.lineWidth = outlinePx * 2;
      ctx.strokeStyle = style.outlineColor || '#000000';
      ctx.strokeText(line, drawX, lineCenterY);
      ctx.restore();
    }

    // Fill Text (B3)
    ctx.fillStyle = style.textColor || '#FFFFFF';
    ctx.fillText(line, drawX, lineCenterY);
  }

  ctx.restore();
}

function getBoxHandles(x, y, w, h) {
  return [
    { code: 'nw', x, y },
    { code: 'n', x: x + w / 2, y },
    { code: 'ne', x: x + w, y },
    { code: 'e', x: x + w, y: y + h / 2 },
    { code: 'se', x: x + w, y: y + h },
    { code: 's', x: x + w / 2, y: y + h },
    { code: 'sw', x, y: y + h },
    { code: 'w', x, y: y + h / 2 }
  ];
}

function bindSubEdEventsOnce() {
  if (subEdState.canvasBound) return;
  const canvas = document.getElementById('subEdCanvas');
  const video = document.getElementById('subEdVideo');
  if (!canvas || !video) return;
  subEdState.canvasBound = true;

  video.addEventListener('timeupdate', () => {
    renderSubEdCanvasFrame();
    renderSubEdTimeline();
  });
  video.addEventListener('play', () => {
    const btn = document.getElementById('subEdPlayBtn');
    if (btn) btn.textContent = '⏸ Tạm dừng';
    const loop = () => {
      if (!video.paused && !video.ended && currentWorkspaceTab === 'ocr') {
        renderSubEdCanvasFrame();
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(loop);
      }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(loop);
  });
  video.addEventListener('pause', () => {
    const btn = document.getElementById('subEdPlayBtn');
    if (btn) btn.textContent = '▶ Phát';
    renderSubEdCanvasFrame();
  });
  video.addEventListener('loadedmetadata', () => {
    renderSubEdCanvasFrame();
    renderSubEdTimeline();
  });

  // Tương tác chuột trên Canvas: Tạo vùng mới (A3), Di chuyển & Resize vùng blur (A6)
  canvas.addEventListener('mousedown', (ev) => {
    if (!subEdState.videoPath) return;
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const disp = getSubEdVideoDisplayRect(canvas.width, canvas.height);
    const curTime = Number(video.currentTime || 0);

    // Kiểm tra hit-test trên vùng đang chọn (8 handles) trước
    const sel = getSelectedBlurRegion();
    if (sel && sel.enabled !== false && !subEdState.drawMode) {
      const interp = getInterpolatedBlurRect(sel, curTime);
      const rx = disp.x + interp.x * disp.w;
      const ry = disp.y + interp.y * disp.h;
      const rw = interp.w * disp.w;
      const rh = interp.h * disp.h;
      const handles = getBoxHandles(rx, ry, rw, rh);
      for (const h of handles) {
        if (Math.abs(mx - h.x) <= 7 && Math.abs(my - h.y) <= 7) {
          subEdState.dragState = {
            mode: 'resize',
            handle: h.code,
            regionId: sel.id,
            startMx: mx,
            startMy: my,
            origX: sel.x,
            origY: sel.y,
            origW: sel.w,
            origH: sel.h,
            disp
          };
          return;
        }
      }
    }

    // Kiểm tra hit-test bên trong bất kỳ vùng blur nào đang hiển thị
    if (!subEdState.drawMode) {
      for (let i = subEdState.blurRegions.length - 1; i >= 0; i--) {
        const r = subEdState.blurRegions[i];
        if (r.enabled === false) continue;
        if (curTime < Number(r.startSec || 0) - 0.05 || curTime > Number(r.endSec || 99999) + 0.05) continue;
        const interp = getInterpolatedBlurRect(r, curTime);
        const rx = disp.x + interp.x * disp.w;
        const ry = disp.y + interp.y * disp.h;
        const rw = interp.w * disp.w;
        const rh = interp.h * disp.h;
        if (mx >= rx && mx <= rx + rw && my >= ry && my <= ry + rh) {
          subEdState.selectedBlurId = r.id;
          subEdState.dragState = {
            mode: 'move',
            regionId: r.id,
            startMx: mx,
            startMy: my,
            origX: r.x,
            origY: r.y,
            disp
          };
          renderSubEdBlurList();
          renderSubEdBlurInspector();
          renderSubEdCanvasFrame();
          return;
        }
      }
    }

    // Nếu đang ở chế độ Kéo chuột tạo vùng (A3)
    if (subEdState.drawMode) {
      subEdState.dragState = {
        mode: 'create',
        startX: mx,
        startY: my,
        curX: mx,
        curY: my,
        disp
      };
    }
  });

  window.addEventListener('mousemove', (ev) => {
    if (!subEdState.dragState) return;
    const ds = subEdState.dragState;
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;

    if (ds.mode === 'create') {
      ds.curX = mx;
      ds.curY = my;
      renderSubEdCanvasFrame();
      return;
    }

    const r = subEdState.blurRegions.find((x) => x.id === ds.regionId);
    if (!r) return;
    const dxNorm = (mx - ds.startMx) / Math.max(1, ds.disp.w);
    const dyNorm = (my - ds.startMy) / Math.max(1, ds.disp.h);

    if (ds.mode === 'move') {
      r.x = Number(Math.max(0, Math.min(1 - r.w, ds.origX + dxNorm)).toFixed(4));
      r.y = Number(Math.max(0, Math.min(1 - r.h, ds.origY + dyNorm)).toFixed(4));
      renderSubEdBlurInspector();
      renderSubEdCanvasFrame();
    } else if (ds.mode === 'resize') {
      let nx = ds.origX;
      let ny = ds.origY;
      let nw = ds.origW;
      let nh = ds.origH;
      const h = ds.handle;
      if (h.includes('e')) nw = Math.max(0.02, Math.min(1 - nx, ds.origW + dxNorm));
      if (h.includes('s')) nh = Math.max(0.02, Math.min(1 - ny, ds.origH + dyNorm));
      if (h.includes('w')) {
        const maxDx = ds.origW - 0.02;
        const d = Math.max(-ds.origX, Math.min(maxDx, dxNorm));
        nx = ds.origX + d;
        nw = ds.origW - d;
      }
      if (h.includes('n')) {
        const maxDy = ds.origH - 0.02;
        const d = Math.max(-ds.origY, Math.min(maxDy, dyNorm));
        ny = ds.origY + d;
        nh = ds.origH - d;
      }
      r.x = Number(nx.toFixed(4));
      r.y = Number(ny.toFixed(4));
      r.w = Number(nw.toFixed(4));
      r.h = Number(nh.toFixed(4));
      renderSubEdBlurInspector();
      renderSubEdCanvasFrame();
    }
  });

  window.addEventListener('mouseup', () => {
    if (!subEdState.dragState) return;
    const ds = subEdState.dragState;
    subEdState.dragState = null;

    if (ds.mode === 'create') {
      const xPx = Math.min(ds.startX, ds.curX);
      const yPx = Math.min(ds.startY, ds.curY);
      const wPx = Math.abs(ds.curX - ds.startX);
      const hPx = Math.abs(ds.curY - ds.startY);
      if (wPx >= 10 && hPx >= 8) {
        const nx = Math.max(0, Math.min(0.96, (xPx - ds.disp.x) / Math.max(1, ds.disp.w)));
        const ny = Math.max(0, Math.min(0.96, (yPx - ds.disp.y) / Math.max(1, ds.disp.h)));
        const nw = Math.max(0.03, Math.min(1 - nx, wPx / Math.max(1, ds.disp.w)));
        const nh = Math.max(0.02, Math.min(1 - ny, hPx / Math.max(1, ds.disp.h)));
        addManualBlurRegion({
          x: Number(nx.toFixed(4)),
          y: Number(ny.toFixed(4)),
          w: Number(nw.toFixed(4)),
          h: Number(nh.toFixed(4))
        });
        toggleSubEdDrawMode();
        toast('✅ Đã tạo vùng làm mờ thủ công mới!');
      } else {
        renderSubEdCanvasFrame();
      }
    } else {
      renderSubEdBlurList();
    }
  });

  // Click trên thanh timeline để tua nhanh
  ['subEdTimelineBlurTrack', 'subEdTimelineSubTrack'].forEach((id) => {
    const lane = document.getElementById(id);
    if (lane) {
      lane.addEventListener('click', (ev) => {
        const r = lane.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width)));
        const dur = Number(video.duration || subEdState.videoInfo?.duration || 0);
        if (dur > 0) {
          video.currentTime = ratio * dur;
          renderSubEdCanvasFrame();
          renderSubEdTimeline();
        }
      });
    }
  });
}

async function renderSubEdFfmpegClip() {
  const videoPath = ocrVideoPathValue();
  const video = document.getElementById('subEdVideo');
  if (!videoPath) {
    toast('Vui lòng chọn video ở bước 1 trước!', 'warn');
    return;
  }
  const atSec = Math.max(0, Number(video?.currentTime || 0) - 0.5);
  try {
    toast('🎞️ Đang kết xuất đoạn preview 4s bằng FFmpeg (Smart Blur + libass)...');
    const res = await fetch('/api/editor/preview-clip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath,
        atSec,
        durationSec: 4.0,
        blurRegions: subEdState.blurRegions,
        segments: subEdState.segments,
        subtitleStyle: subEdState.style
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể tạo clip xem thử');
    playDownloadedVideo(data.clipPath, `Xem thử FFmpeg (${fmtSubEdTime(atSec)})`);
  } catch (e) {
    toast('Lỗi tạo clip preview: ' + e.message, 'error');
  }
}

/* ---------- EXPORT SRT / ASS & HARDSUB VIDEO (D1, D3, D8, D9) ---------- */
async function exportSubEdFile(format = 'srt') {
  const videoPath = ocrVideoPathValue();
  if (subEdState.segments.length === 0) {
    toast('Chưa có câu phụ đề nào để xuất file!', 'warn');
    return;
  }
  try {
    const res = await fetch('/api/editor/export-srt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath,
        segments: subEdState.segments,
        subtitleStyle: subEdState.style,
        format,
        textField: subEdState.style.textField || 'translatedText'
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể xuất file phụ đề');
    subEdState.lastExportOutputPath = data.outputPath;
    const doneActions = document.getElementById('subEdExportDoneActions');
    if (doneActions) doneActions.style.display = 'flex';
    toast(`📄 Đã lưu file phụ đề: ${data.fileName} (${data.count} câu)`);
  } catch (e) {
    toast('Lỗi xuất phụ đề: ' + e.message, 'error');
  }
}

async function startSubEdVideoExport() {
  const videoPath = ocrVideoPathValue();
  if (!videoPath) {
    toast('Vui lòng chọn video ở bước 1 trước khi xuất!', 'warn');
    return;
  }
  const burnSub = document.getElementById('subEdExportBurnSubCheck')?.checked !== false;
  const applyBlur = document.getElementById('subEdExportApplyBlurCheck')?.checked !== false;
  const inPlaceForDubbed = document.getElementById('subEdExportInPlaceCheck')?.checked !== false;

  const progBox = document.getElementById('subEdExportProgressBox');
  const doneActions = document.getElementById('subEdExportDoneActions');
  const exportBtn = document.getElementById('subEdExportVideoBtn');
  if (progBox) progBox.style.display = 'block';
  if (doneActions) doneActions.style.display = 'none';
  if (exportBtn) exportBtn.disabled = true;

  try {
    const res = await fetch('/api/editor/export-video', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath,
        blurRegions: applyBlur ? subEdState.blurRegions : [],
        segments: subEdState.segments,
        subtitleStyle: subEdState.style,
        burnSubtitles: burnSub && subEdState.segments.length > 0,
        inPlaceForDubbed
      })
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.error || 'Không thể bắt đầu render video');

    if (data.job.status === 'completed' && data.job.reusedExistingFile) {
      if (exportBtn) exportBtn.disabled = false;
      subEdState.lastExportOutputPath = data.job.outputPath;
      const stepEl = document.getElementById('subEdExportStepText');
      const pctEl = document.getElementById('subEdExportPctText');
      const fillEl = document.getElementById('subEdExportProgressFill');
      if (stepEl) stepEl.textContent = data.job.step || 'Đã tái sử dụng file video hoàn chỉnh có sẵn!';
      if (pctEl) pctEl.textContent = '100%';
      if (fillEl) fillEl.style.width = '100%';
      if (doneActions) doneActions.style.display = 'flex';
      toast(`⚡ Đã tái sử dụng file video hoàn chỉnh có sẵn: ${data.job.outputFileName}`);
      return;
    }

    subEdState.activeExportJobId = data.job.jobId;
    pollSubEdExportJob(data.job.jobId);
    toast('🎬 Đang ghép phụ đề cứng & Smart Blur vào video (giữ nguyên âm thanh lồng tiếng & FPS gốc)...');
  } catch (e) {
    if (exportBtn) exportBtn.disabled = false;
    toast('Lỗi xuất video: ' + e.message, 'error');
  }
}

function pollSubEdExportJob(jobId) {
  if (subEdState.exportPollTimer) clearInterval(subEdState.exportPollTimer);
  subEdState.exportPollTimer = setInterval(async () => {
    try {
      const res = await fetch(`/api/editor/export-status?jobId=${encodeURIComponent(jobId)}`);
      const data = await res.json();
      if (!data.success || !data.job) return;
      const job = data.job;

      const stepEl = document.getElementById('subEdExportStepText');
      const pctEl = document.getElementById('subEdExportPctText');
      const fillEl = document.getElementById('subEdExportProgressFill');
      const cancelBtn = document.getElementById('subEdCancelExportBtn');
      const exportBtn = document.getElementById('subEdExportVideoBtn');
      const doneActions = document.getElementById('subEdExportDoneActions');

      if (stepEl) stepEl.textContent = `${job.step || 'Đang xử lý...'}${job.speedText ? ` (${job.speedText})` : ''}`;
      if (pctEl) pctEl.textContent = `${job.progress || 0}%`;
      if (fillEl) fillEl.style.width = `${job.progress || 0}%`;

      if (job.status !== 'running') {
        clearInterval(subEdState.exportPollTimer);
        subEdState.exportPollTimer = null;
        subEdState.activeExportJobId = null;
        if (cancelBtn) cancelBtn.style.display = 'none';
        if (exportBtn) exportBtn.disabled = false;

        if (job.status === 'completed') {
          subEdState.lastExportOutputPath = job.outputPath;
          if (doneActions) doneActions.style.display = 'flex';
          toast(`🎉 Xuất video hoàn tất: ${job.outputFileName}`);
          loadDownloads();
        } else if (job.status === 'cancelled') {
          toast('🛑 Đã hủy render và dọn sạch file tạm.', 'warn');
        } else {
          toast(`❌ Lỗi xuất video: ${job.error || 'Không xác định'}`, 'error');
        }
      } else {
        if (cancelBtn) cancelBtn.style.display = 'inline-flex';
      }
    } catch (_) {}
  }, 600);
}

async function cancelSubEdVideoExport() {
  if (!subEdState.activeExportJobId) return;
  try {
    await fetch('/api/editor/export-cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: subEdState.activeExportJobId })
    });
    toast('🛑 Đang dừng tiến trình FFmpeg và dọn file tạm...', 'warn');
  } catch (e) {
    toast('Lỗi hủy render: ' + e.message, 'error');
  }
}

function playLastExportedSubVideo() {
  if (!subEdState.lastExportOutputPath) return;
  playDownloadedVideo(subEdState.lastExportOutputPath, 'Video Phụ đề & Smart Blur');
}

function openLastExportedSubFolder() {
  if (!subEdState.lastExportOutputPath) return;
  openFileInFinder(subEdState.lastExportOutputPath);
}

/* ---------- THAM SỐ OCR NÂNG CAO (GIỮ NGUYÊN TƯƠNG THÍCH) ---------- */
function renderOcrParams() {
  const form = document.getElementById('ocrParamsForm');
  if (!form || !ocrSettings) return;
  form.innerHTML = OCR_PARAM_UI.map((p) => {
    const v = ocrSettings[p.key];
    const shown = p.pct ? Math.round(v * 100) : v;
    const def = ocrDefaults ? (p.pct ? Math.round(ocrDefaults[p.key] * 100) : ocrDefaults[p.key]) : '';
    return `<div class="ocr-param">
      <div class="ocr-param-head"><strong>${escapeHtml(p.label)}</strong>
        <span><input type="number" id="ocrP_${p.key}" value="${shown}" min="${p.min}" max="${p.max}" step="${p.step}" style="width:70px;" oninput="onOcrParamInput('${p.key}', this.value)" /> ${escapeHtml(p.unit)}</span></div>
      <input type="range" id="ocrR_${p.key}" value="${shown}" min="${p.min}" max="${p.max}" step="${p.step}" style="width:100%;" oninput="onOcrParamInput('${p.key}', this.value)" />
      <div class="ocr-param-help">${escapeHtml(p.help)} <span style="color:#94a3b8;">(mặc định ${def})</span></div>
    </div>`;
  }).join('');
}
function onOcrParamInput(key, raw) {
  const p = OCR_PARAM_UI.find((x) => x.key === key);
  const num = Number(raw);
  if (!p || !Number.isFinite(num) || !ocrSettings) return;
  ocrSettings[key] = p.pct ? num / 100 : num;
  const a = document.getElementById(`ocrP_${key}`);
  const b = document.getElementById(`ocrR_${key}`);
  if (a && a.value !== String(raw)) a.value = raw;
  if (b && b.value !== String(raw)) b.value = raw;
  const st = document.getElementById('ocrParamsStatus');
  if (st) st.textContent = 'Chưa lưu — nhấn "Xem thử" để kiểm tra với tham số mới.';
  drawOcrOverlay();
}
async function saveOcrParams() {
  const d = await (await fetch('/api/ocr/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: ocrSettings }) })).json();
  if (d.success) {
    ocrSettings = d.settings;
    renderOcrParams();
    drawOcrOverlay();
    const st = document.getElementById('ocrParamsStatus');
    if (st) st.textContent = '✅ Đã lưu — áp dụng cho lần "Phân đoạn & Dịch" tiếp theo.';
    toast('💾 Đã lưu tham số OCR.');
  }
}
async function resetOcrParams() {
  const d = await (await fetch('/api/ocr/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reset: true }) })).json();
  if (d.success) {
    ocrSettings = d.settings;
    renderOcrParams();
    drawOcrOverlay();
    const st = document.getElementById('ocrParamsStatus');
    if (st) st.textContent = '↩ Đã về mặc định.';
  }
}
async function runOcrPreview() {
  const videoPath = ocrVideoPathValue();
  if (!videoPath) return toast('Hãy chọn video trước.', 'warn');
  const btn = document.getElementById('ocrPreviewBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Đang đọc khung hình...';
  }
  try {
    const at = Number(document.getElementById('ocrTimeRange')?.value) || 0;
    const d = await (await fetch('/api/ocr/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ videoPath, at, settings: ocrSettings, subLang: document.getElementById('ocrSubLangSelect')?.value || 'zh' }) })).json();
    if (!d.success) throw new Error(d.error);
    ocrLastPreview = d.preview;
    const range = document.getElementById('ocrTimeRange');
    if (range) {
      range.max = String(Math.max(1, Math.floor(d.preview.duration)));
      range.value = String(d.preview.t);
    }
    const lbl = document.getElementById('ocrTimeLabel');
    if (lbl) lbl.textContent = fmtOcrTime(d.preview.t);
    const img = document.getElementById('ocrPreviewImg');
    if (img) img.src = d.preview.image;
    const wrap = document.getElementById('ocrPreviewWrap');
    if (wrap) wrap.style.display = '';
    const emptyHint = document.getElementById('ocrPreviewEmptyHint');
    if (emptyHint) emptyHint.style.display = 'none';
    drawOcrOverlay();
    const lines = d.preview.lines || [];
    const linesEl = document.getElementById('ocrPreviewLines');
    if (linesEl) {
      linesEl.innerHTML = lines.length
        ? lines.map((l) => `<div style="padding:4px 8px;margin:3px 0;border-radius:6px;border:1px solid ${l.keep ? '#a7f3d0' : '#fecaca'};background:${l.keep ? '#ecfdf5' : '#fef2f2'};">
            ${l.keep ? '✅ Nhận là phụ đề' : '❌ Bỏ'}: <strong>${escapeHtml(l.text)}</strong> <span style="color:#64748b;">(tin cậy ${Math.round(l.conf * 100)}%)</span>${l.reasons.length ? ` — ${escapeHtml(l.reasons.join('; '))}` : ''}</div>`).join('') +
          `<div style="color:#64748b;margin-top:4px;">Khi đọc cả video, OCR còn so độ cao các dòng giữa nhiều khung để chỉ giữ đúng hàng phụ đề.</div>`
        : `<div class="empty-hint" style="padding:8px;">Không thấy dòng chữ nào trong vùng đọc ở thời điểm này. Thử kéo tới đoạn có phụ đề, hoặc mở rộng vùng đọc.</div>`;
    }
  } catch (e) {
    toast('Lỗi xem thử OCR: ' + e.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔍 Xem thử khung hình';
    }
  }
}
/** Vẽ vùng đọc (xanh dương), giới hạn lệch giữa (nét đứt) và các dòng chữ (xanh lá = nhận, đỏ = bỏ) lên ảnh. */
function drawOcrOverlay() {
  const ov = document.getElementById('ocrOverlay');
  if (!ov || !ocrSettings) return;
  const s = ocrSettings;
  const pct = (v) => `${(v * 100).toFixed(2)}%`;
  let html = `<div style="position:absolute;left:0;right:0;top:${pct(s.band_top)};height:${pct(Math.max(0, s.band_bottom - s.band_top))};background:rgba(37,99,235,0.12);border:2px solid rgba(37,99,235,0.85);box-sizing:border-box;"></div>`;
  html += `<div style="position:absolute;top:${pct(s.band_top)};height:${pct(Math.max(0, s.band_bottom - s.band_top))};left:${pct(0.5 - s.center_tol)};width:${pct(2 * s.center_tol)};border-left:2px dashed rgba(250,204,21,0.95);border-right:2px dashed rgba(250,204,21,0.95);box-sizing:border-box;"></div>`;
  if (ocrLastPreview) {
    for (const l of ocrLastPreview.lines || []) {
      const c = l.keep ? '#10b981' : '#ef4444';
      html += `<div style="position:absolute;left:${pct(l.x0)};top:${pct(l.y0)};width:${pct(l.x1 - l.x0)};height:${pct(l.y1 - l.y0)};border:2px solid ${c};box-sizing:border-box;"></div>`;
    }
  }
  ov.innerHTML = html;
}


/** Ảnh thu nhỏ không tạo được: hiện 🎞️ và đưa lý do từ máy chủ vào chú thích khi rê chuột (để chẩn đoán). */
async function thumbFailed(img) {
  const box = document.createElement('div');
  box.className = 'dl-thumb dl-thumb-empty';
  box.textContent = '🎞️';
  const src = img.getAttribute('src');
  img.replaceWith(box);
  try {
    const r = await fetch(src);
    const j = await r.json();
    box.title = `Không tạo được ảnh: ${j.reason || r.status}`;
  } catch (e) {
    box.title = `Không tạo được ảnh: ${e.message}`;
  }
}
