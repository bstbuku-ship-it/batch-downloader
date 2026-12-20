// ─── 工具函数 ────────────────────────────────────────────────────────────────

function extractDriveFileId(url) {
  url = url.trim();
  if (!url) return null;
  const patterns = [
    /drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{10,})/,
    /drive\.google\.com\/open\?.*id=([a-zA-Z0-9_-]{10,})/,
    /drive\.google\.com\/uc\?.*id=([a-zA-Z0-9_-]{10,})/,
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return m[1];
  }
  return null;
}

// Drive 文件夹链接（只认 Google Drive）：/drive/folders/{id}、
// /drive/u/{n}/folders/{id}、embeddedfolderview?id=、folderview?id=。
// resourcekey 如有则保留，读取清单和下载时都要带上。
function extractDriveFolderLink(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (!/(^|\.)drive\.google\.com$/i.test(u.hostname)) return null;
  let id = null;
  const m = /\/drive\/(?:u\/\d+\/)?folders\/([a-zA-Z0-9_-]{10,128})/.exec(u.pathname);
  if (m) id = m[1];
  else if (/\/(embeddedfolderview|folderview)$/.test(u.pathname)) {
    const q = u.searchParams.get('id');
    if (q && /^[a-zA-Z0-9_-]{10,128}$/.test(q)) id = q;
  }
  if (!id) return null;
  const rk = u.searchParams.get('resourcekey');
  return { id, resourcekey: (rk && /^[a-zA-Z0-9_-]{1,128}$/.test(rk)) ? rk : null };
}

function buildDownloadUrl(fileId) {
  return `https://drive.google.com/uc?export=download&confirm=t&id=${fileId}`;
}

function viewUrlFor(fileId) {
  return `https://drive.google.com/file/d/${fileId}/view`;
}

// 把一行/一段文本里夹带的链接抠出来：支持 Markdown [文字](url)、
// <url>、引号包裹、行尾多余标点；无协议头的裸域名补 https://。
function cleanUrlToken(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^<+/, '').replace(/>+$/, '');
  s = s.replace(/^["'“‘]+/, '').replace(/["'”’]+$/, '');
  // Markdown 链接只取括号里的 URL
  const md = /\[.*?\]\((https?:\/\/[^)\s]+)\)/.exec(s);
  if (md) s = md[1];
  // 行尾跟在 URL 后面的中文标点/句号/逗号一律去掉（URL 本身极少以它们结尾）
  s = s.replace(/[。；，、]+$/, '');
  // 末尾不成对的 ) ] } 去掉，成对的保留（如维基式 URL）
  while (/[)\]}]$/.test(s)) {
    const close = s[s.length - 1];
    const open = close === ')' ? '(' : close === ']' ? '[' : '{';
    const opens = s.split(open).length - 1;
    const closes = s.split(close).length - 1;
    if (closes > opens) s = s.slice(0, -1); else break;
  }
  s = s.replace(/[,;]+$/, '');
  return s;
}

function normalizeUrl(raw) {
  const s = cleanUrlToken(raw);
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  // 裸域名：example.com/path/file.zip
  if (/^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}(\/\S*)?$/.test(s)) return 'https://' + s;
  return null;
}

function extractUrlsFromText(text) {
  const found = [];
  // 先找带协议的 URL（可能一行里夹杂文字）
  const re = /https?:\/\/[^\s<>"']+/g;
  let m;
  while ((m = re.exec(text))) {
    const u = normalizeUrl(m[0]);
    if (u && !found.includes(u)) found.push(u);
  }
  // 再找同一行里剩下的裸域名链接（去掉已找到的 URL，避免把它的域名重复算一次）
  const rest = text.replace(/https?:\/\/[^\s<>"']+/g, ' ');
  const bareRe = /(?:^|[\s,，;；<>"'(\[])([a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}(?:\/[^\s<>"'\)\]]*)?)/g;
  while ((m = bareRe.exec(rest))) {
    const u = normalizeUrl(m[1]);
    if (u && !found.includes(u)) found.push(u);
  }
  return found;
}

function guessDisplayName(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    let last = parts.length ? parts[parts.length - 1] : '';
    try { last = decodeURIComponent(last); } catch (e) { /* ignore */ }
    if (last && !/^(download|get|file|files|dl|uc|open|view)$/i.test(last)) return last;
    return u.hostname + (u.pathname && u.pathname !== '/' ? u.pathname : '');
  } catch (e) {
    return url;
  }
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch (e) { return ''; }
}

function statusLabel(s) {
  return {
    pending: '待下载',
    downloading: '下载中…',
    done: '✓ 完成',
    error: '✗ 失败',
    skipped: '↗ 已新开分页',
  }[s] || s;
}

// 文件大小格式化：1024 进制，保留 1 位小数（末尾 .0 去掉）。
// 字节数只能是下载完成后的实际写盘字节（或浏览器下载前响应头给的预估），
// 拿不到时返回 null，界面显示“大小未知”，绝不编一个数。
function formatFileSize(bytes) {
  if (bytes === null || bytes === undefined || typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  const s = (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, '');
  return `${s} ${units[u]}`;
}

function sizeLabel(bytes) {
  const s = formatFileSize(bytes);
  return s === null ? '大小未知' : s;
}

function validByteCount(v) {
  return (typeof v === 'number' && Number.isFinite(v) && v >= 0) ? v : null;
}

// 行右侧大小：下载中显示已下多少（单文件总大小已知时带上总数，
// 文件夹带当前文件大小），不再下载中还写“大小未知”；
// 完成/部分成功显示实际保存大小；还没开始且拿不到才显示“大小未知”。
function rowSizeLabel(f) {
  const saved = formatFileSize(f.sizeBytes);
  if (f.status === 'done' && !f.browserDownloading && saved) return saved;
  const downloaded = validByteCount(f.downloadedBytes);
  const active = f.status === 'downloading' || f.browserDownloading;
  if (active) {
    const downText = `已下 ${formatFileSize(downloaded || 0)}`;
    if (f.kind === 'drive-folder') {
      const cur = formatFileSize(f.currentFileTotalBytes);
      return cur ? `${downText} · 当前文件 ${cur}` : downText;
    }
    const total = formatFileSize(f.knownTotalBytes);
    return total ? `${downText} / ${total}` : downText;
  }
  if ((f.interruptedResumable || f.status === 'error') && downloaded) {
    return `已下 ${formatFileSize(downloaded)}`;
  }
  if (saved) return saved;
  return '大小未知';
}

function resetLiveSize(f) {
  f.downloadedBytes = 0;
  f.knownTotalBytes = null;
  f.currentFileBytes = 0;
  f.currentFileTotalBytes = null;
  f.browserDownloading = false;
}

// 英文原始错误不直接显示：通道断开/上下文失效等统一转中文人话。
function friendlyErrorMessage(err, fallback) {
  const m = err && err.message ? String(err.message) : String(err || '');
  if (/message channel closed|asynchronous response/i.test(m)) {
    return '后台连接被浏览器中断（不是你的操作导致的），已下载的部分已保留';
  }
  if (/Extension context invalidated/i.test(m)) {
    return '插件已被重新加载或更新，这个页面已失效；请重新打开下载页面，未完成下载可断点续传';
  }
  if (/Receiving end does not exist|Could not establish connection/i.test(m)) {
    return '暂时联系不上插件后台，请稍等几秒重试；未完成下载已保留';
  }
  if (/[\u4e00-\u9fff]/.test(m)) return m;
  return fallback || '下载失败，请重试';
}
function isChannelClosedError(err) {
  const m = err && err.message ? String(err.message) : String(err || '');
  return /message channel closed|asynchronous response|Extension context invalidated|Receiving end does not exist/i.test(m);
}

// 页面打开时记住自己这一版构建；后台回复构建不一致说明中途更新/重载过。
const PAGE_BUILD_ID = typeof BD_BUILD_ID === 'string' ? BD_BUILD_ID : '';
let versionMismatchWarned = false;
function checkBuildMismatch(bgBuildId) {
  if (!bgBuildId || !PAGE_BUILD_ID || bgBuildId === PAGE_BUILD_ID) return false;
  if (!versionMismatchWarned) {
    versionMismatchWarned = true;
    const el = document.getElementById('versionWarn');
    if (el) {
      el.style.display = 'block';
      el.textContent = '检测到插件后台与当前页面版本不一致（可能刚更新或重新加载过插件）。' +
        '为免下载中断，请重新打开下载页面后再继续；未完成下载已保留，可断点续传。';
    }
  }
  return true;
}

// 下载期间长连接保活：端口 + 每 20 秒 ping，后台同时周期调用扩展 API，
// 防止长任务被浏览器回收。任务结束断开释放。
let keepAlivePort = null;
let keepAlivePingTimer = null;
function startKeepAlive() {
  if (keepAlivePort) return;
  try {
    if (!chrome.runtime || typeof chrome.runtime.connect !== 'function') return;
    keepAlivePort = chrome.runtime.connect({ name: 'bd-keepalive' });
    keepAlivePort.onMessage.addListener((msg) => {
      if (msg && msg.buildId) checkBuildMismatch(msg.buildId);
    });
    keepAlivePort.onDisconnect.addListener(() => {
      keepAlivePort = null;
      if (keepAlivePingTimer !== null) {
        clearInterval(keepAlivePingTimer);
        keepAlivePingTimer = null;
      }
      // 下载中端口断开：尝试重连一次并核对版本（后台被回收后会重启）。
      if (sessionState === 'running') {
        setTimeout(() => { if (sessionState === 'running') startKeepAlive(); }, 1000);
      }
    });
    const ping = () => {
      try { keepAlivePort && keepAlivePort.postMessage({ type: 'ping' }); } catch (e) { /* ignore */ }
    };
    ping();
    keepAlivePingTimer = setInterval(ping, 20000);
  } catch (e) { keepAlivePort = null; }
}
function stopKeepAlive() {
  if (keepAlivePingTimer !== null) {
    clearInterval(keepAlivePingTimer);
    keepAlivePingTimer = null;
  }
  if (keepAlivePort) {
    try { keepAlivePort.disconnect(); } catch (e) { /* ignore */ }
    keepAlivePort = null;
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      return true;
    } catch (e2) {
      return false;
    }
  }
}

function flashCopied(btn, okText) {
  const original = btn.innerHTML;
  btn.innerHTML = okText;
  btn.classList.add('copied');
  setTimeout(() => {
    btn.innerHTML = original;
    btn.classList.remove('copied');
  }, 1200);
}

// ─── 状态 ────────────────────────────────────────────────────────────────────
let parsedFiles = [];
let invalidLines = [];
let folderStatus = { configured: false };
let sessionState = 'idle'; // idle | running | paused | finished
let pauseRequested = false;
let defaultBtnHTML = '';
// 最近一次下载成功的文件（打开文件夹按钮用）：浏览器下载的有 downloadId
// 可精确定位，固定文件夹模式的只有文件夹名（见 background openDownloadFolder）。
let lastSuccess = null;
let activeFolderJob = null; // { jobId, item } 正在打包的 Drive 文件夹
let selectedPathIndex = null; // 本次打开选中的保存路径；null=还没定，首次状态回来时取默认路径

const MAX_BATCH = 500;

// ─── DOM refs ────────────────────────────────────────────────────────────────
const linkInput = document.getElementById('linkInput');
const linksList = document.getElementById('linksList');
const linkCount = document.getElementById('linkCount');
const parsedCount = document.getElementById('parsedCount');
const downloadBtn = document.getElementById('downloadBtn');
const clearBtn = document.getElementById('clearBtn');
const openFolderBtn = document.getElementById('openFolderBtn');
const summaryLine = document.getElementById('summaryLine');
const progressWrap = document.getElementById('progressWrap');
const progressFill = document.getElementById('progressFill');
const progressText = document.getElementById('progressText');
const settingsBtn = document.getElementById('settingsBtn');
const folderBar = document.getElementById('folderBar');
const folderBarText = document.getElementById('folderBarText');
const folderBarAction = document.getElementById('folderBarAction');
const pathCapsules = document.getElementById('pathCapsules');
const savePreview = document.getElementById('savePreview');
const progressInfo = document.getElementById('progressInfo');
const linkInputHint = document.getElementById('linkInputHint');
const invalidWrap = document.getElementById('invalidWrap');
const invalidList = document.getElementById('invalidList');
const invalidCount = document.getElementById('invalidCount');
const resumeBanner = document.getElementById('resumeBanner');

defaultBtnHTML = downloadBtn.innerHTML;

// ─── 设置入口 ────────────────────────────────────────────────────────────────
settingsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
folderBarAction.addEventListener('click', () => chrome.runtime.openOptionsPage());

// ─── 保存路径 / 下载方式状态检测 ─────────────────────────────────────────────
// 三个路径在设置页添加并各授权一次；下载页顶部点选切换，切换不用重新授权。
// 每次打开下载页默认选中默认路径，切换只对本次打开有效，不记住上次选择。
async function refreshFolderStatus() {
  return new Promise((resolve) => {
    const msg = { action: 'get-folder-status' };
    if (selectedPathIndex !== null) msg.pathIndex = selectedPathIndex;
    chrome.runtime.sendMessage(msg, (res) => {
      if (res && res.buildId) checkBuildMismatch(res.buildId);
      folderStatus = res || { configured: false };
      if (selectedPathIndex === null) {
        selectedPathIndex = (typeof folderStatus.selectedIndex === 'number')
          ? folderStatus.selectedIndex
          : (typeof folderStatus.defaultIndex === 'number' ? folderStatus.defaultIndex : 0);
      }
      renderFolderBar();
      resolve(folderStatus);
    });
  });
}

function selectedPathInfo() {
  if (Array.isArray(folderStatus.paths) && folderStatus.paths[selectedPathIndex]) {
    return folderStatus.paths[selectedPathIndex];
  }
  // 旧版后台/测试桩只给单文件夹字段时，按第一个位置处理。
  return {
    index: selectedPathIndex || 0,
    label: '',
    displayName: (folderStatus.name || '未设置'),
    configured: !!folderStatus.configured,
    name: folderStatus.name || '',
    permission: folderStatus.permission || (folderStatus.configured ? 'granted' : 'no-handle'),
    isDefault: true,
  };
}

function folderReady() {
  if (folderStatus.mode === 'browser') return true;
  if (folderStatus.mode === 'folder') return selectedPathInfo().permission === 'granted';
  return true; // auto：所选路径不可用时改用浏览器下载，不卡住
}

function infoDisplayName(info) {
  if (info && typeof info.displayName === 'string' && info.displayName) return info.displayName;
  const label = info && typeof info.label === 'string' ? info.label.trim() : '';
  if (label && !['路径一', '路径二', '路径三'].includes(label)) return label;
  return (info && info.name) || '未设置';
}

function savePreviewText() {
  const sub = typeof folderStatus.subfolder === 'string' ? folderStatus.subfolder : '';
  const tail = sub ? ` / ${sub} /` : ' /';
  if (folderStatus.mode === 'browser') return `将保存到：浏览器默认下载文件夹${tail}`;
  const info = selectedPathInfo();
  if (!info.configured) return '将保存到：浏览器默认下载文件夹' + tail + '（所选路径尚未设置）';
  if (info.permission !== 'granted') return `「${infoDisplayName(info)}」授权已失效，未修复时将改用浏览器下载`;
  return `将保存到：${infoDisplayName(info)}${tail}`;
}

function renderPathCapsules() {
  if (!pathCapsules) return;
  if (folderStatus.mode === 'browser') {
    pathCapsules.style.display = 'none';
    pathCapsules.innerHTML = '';
    return;
  }
  const paths = Array.isArray(folderStatus.paths) && folderStatus.paths.length
    ? folderStatus.paths
    : [selectedPathInfo()];
  pathCapsules.style.display = 'flex';
  pathCapsules.innerHTML = paths.map((info) => {
    const selected = info.index === selectedPathIndex;
    const stateCls = !info.configured ? 'unset' : (info.permission === 'granted' ? '' : 'expired');
    const state = !info.configured
      ? '<span class="capsule-state muted">未设置，点此去添加</span>'
      : (info.permission === 'granted'
        ? '<span class="capsule-state">已授权</span>'
        : '<span class="capsule-state warn">授权失效，点此重新授权</span>');
    const main = info.configured ? infoDisplayName(info) : '未设置';
    return `<button type="button" class="path-capsule${selected ? ' selected' : ''}${stateCls ? ' ' + stateCls : ''}" data-path-index="${info.index}" title="${escapeHtml(main)}" aria-pressed="${selected ? 'true' : 'false'}">
      <span class="capsule-main">${selected ? '<span class="capsule-check">✓</span>' : ''}<span class="capsule-name">${escapeHtml(main)}</span>${info.isDefault ? '<span class="default-badge">默认</span>' : ''}</span>
      ${state}
    </button>`;
  }).join('');
  if (typeof pathCapsules.querySelectorAll === 'function') {
    pathCapsules.querySelectorAll('.path-capsule').forEach((btn) => {
      btn.addEventListener('click', () => choosePath(parseInt(btn.dataset.pathIndex, 10)));
    });
  }
}

function renderFolderBar() {
  const info = selectedPathInfo();
  if (folderStatus.mode === 'browser') {
    folderBar.className = 'folder-bar ok';
    folderBarText.textContent = '浏览器下载模式：保存到浏览器默认下载文件夹';
    folderBarAction.textContent = '更改';
  } else if (!info.configured) {
    folderBar.className = 'folder-bar warn';
    folderBarText.textContent = '保存到（点胶囊切换）：';
    folderBarAction.textContent = '去设置';
  } else if (info.permission !== 'granted') {
    folderBar.className = 'folder-bar warn';
    folderBarText.textContent = '保存到（点胶囊切换）：';
    folderBarAction.textContent = '设置';
  } else {
    folderBar.className = 'folder-bar ok';
    folderBarText.textContent = '保存到（点胶囊切换）：';
    folderBarAction.textContent = '设置';
  }
  if (savePreview) savePreview.textContent = savePreviewText();
  renderPathCapsules();
  updateDownloadBtnUI();
}

async function choosePath(index) {
  const paths = Array.isArray(folderStatus.paths) ? folderStatus.paths : [];
  const info = paths[index];
  if (!info) return;
  if (!info.configured) {
    showToast('这个位置还没设置，请先在设置里添加文件夹');
    chrome.runtime.openOptionsPage();
    return;
  }
  if (info.permission !== 'granted') {
    // 授权失效：就在这次点击里重新授权（需要用户手势），成功后直接选中。
    let granted = false;
    try {
      if (typeof getDirHandleAt === 'function') {
        const handle = await getDirHandleAt(index);
        if (handle && typeof handle.requestPermission === 'function') {
          granted = (await handle.requestPermission({ mode: 'readwrite' })) === 'granted';
        }
      }
    } catch (e) { granted = false; }
    if (!granted) {
      showToast(`「${infoDisplayName(info)}」重新授权没成功，可以去设置里重新选择文件夹`);
      return;
    }
    selectedPathIndex = index;
    await refreshFolderStatus();
    showToast(`已切换到${infoDisplayName(info)}，之后切换不用重新授权`);
    return;
  }
  const changed = selectedPathIndex !== index;
  selectedPathIndex = index;
  await refreshFolderStatus();
  if (changed) showToast(`已切换到${infoDisplayName(info)}，切换不用重新授权`);
}

refreshFolderStatus();
window.addEventListener('focus', refreshFolderStatus);

// ─── 未完成下载（断点续传入口）──────────────────────────────────────────────
// 打开页面就查检查点：暂停后关页面、后台被回收、浏览器重启后都能继续。
let pendingCheckpoints = [];
function sendBgMessage(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(res || null);
      });
    } catch (e) { resolve(null); }
  });
}
async function refreshResumeBanner() {
  const res = await sendBgMessage({ action: 'folder-checkpoints-list' });
  if (res && res.buildId) checkBuildMismatch(res.buildId);
  pendingCheckpoints = res && Array.isArray(res.checkpoints) ? res.checkpoints : [];
  renderResumeBanner();
}
function renderResumeBanner() {
  if (!resumeBanner) return;
  const list = pendingCheckpoints.filter((cp) =>
    !parsedFiles.some((f) => f.kind === 'drive-folder' && f.id === cp.folderId));
  if (!list.length || sessionState === 'running') {
    resumeBanner.style.display = 'none';
    resumeBanner.innerHTML = '';
    return;
  }
  resumeBanner.style.display = 'block';
  resumeBanner.innerHTML =
    '<div class="resume-title">有未完成的下载（已下载的部分已保留）</div>' +
    list.map((cp) =>
      `<div>${escapeHtml(cp.folderName || cp.zipName || 'Drive 文件夹')}：已完成 ` +
      `${cp.completedCount || 0}/${cp.totalFiles || 0} 个文件，已下载 ` +
      `${formatFileSize(cp.downloadedBytes || 0) || '0 B'}` +
      `${cp.displayFolder ? '，保存在 ' + escapeHtml(cp.displayFolder) : ''}</div>` +
      '<div class="resume-actions">' +
      `<button type="button" class="primary banner-resume" data-folder-id="${escapeHtml(cp.folderId)}">继续未完成下载</button>` +
      `<button type="button" class="banner-abandon" data-folder-id="${escapeHtml(cp.folderId)}">放弃重下</button>` +
      '</div>').join('');
  if (typeof resumeBanner.querySelectorAll === 'function') {
    resumeBanner.querySelectorAll('.banner-resume').forEach((btn) => {
      btn.addEventListener('click', () => resumeFromBanner(btn.dataset.folderId));
    });
    resumeBanner.querySelectorAll('.banner-abandon').forEach((btn) => {
      btn.addEventListener('click', () => abandonCheckpoint(btn.dataset.folderId));
    });
  }
}
async function resumeFromBanner(folderId) {
  const cp = pendingCheckpoints.find((c) => c.folderId === folderId);
  const url = `https://drive.google.com/drive/folders/${folderId}`;
  linkInput.value = linkInput.value && linkInput.value.trim()
    ? linkInput.value.trim() + '\n' + url : url;
  parseLinks();
  renderResumeBanner();
  const item = parsedFiles.find((f) => f.kind === 'drive-folder' && f.id === folderId);
  if (!item) return;
  if (cp && cp.resourcekey) item.resourcekey = cp.resourcekey;
  item.resumeMode = 'resume';
  // 等清单读好再开始，后台会按检查点只续剩余文件。
  for (let i = 0; i < 100 && item.folderState === 'reading'; i++) await sleep(200);
  if (item.folderState === 'ready') startDownload();
}
async function abandonCheckpoint(folderId, item) {
  const ok = typeof confirm !== 'function' ||
    confirm('放弃这次未完成下载？已下载的临时文件会被删除，需要重新下载整个文件夹。');
  if (!ok) return false;
  const res = await sendBgMessage({
    action: 'folder-checkpoint-abandon', folderId,
    zipName: item ? item.displayName + '.zip' : undefined,
    pathIndex: selectedPathIndex,
  });
  if (item) {
    item.resumeInfo = null;
    item.legacyInfo = null;
    item.interruptedResumable = false;
    item.downloadedBytes = 0;
    if (item.status === 'error') item.status = 'pending';
    item.message = res && res.message ? res.message : '已放弃未完成下载';
    renderList();
    updateDownloadBtnUI();
  }
  showToast(res && res.message ? res.message : '已放弃未完成下载');
  await refreshResumeBanner();
  return true;
}
refreshResumeBanner();

// ─── 链接解析：Drive 走文件 ID，别的 http/https 链接原样收 ──────────────────
// 下载运行中锁住粘贴框（不能再粘贴/编辑）；暂停或完成后恢复，
// 暂停后加的新链接正常识别，点继续连同新链接一起下。
function updateInputLock() {
  const locked = sessionState === 'running';
  if (linkInput) linkInput.disabled = locked;
  if (clearBtn) clearBtn.disabled = locked;
  if (linkInputHint) {
    linkInputHint.textContent = locked ? '下载中，暂停或完成后再粘贴新链接' : '';
    linkInputHint.style.display = locked ? 'block' : 'none';
  }
}

linkInput.addEventListener('input', parseLinks);
linkInput.addEventListener('paste', () => setTimeout(parseLinks, 50));

function parseLinks() {
  if (sessionState === 'running') return; // 运行中粘贴框已禁用，这里再兜底
  const rawText = linkInput.value || '';
  const lines = rawText.split(/\n+/).map(l => l.trim()).filter(Boolean);

  const seen = new Set();
  const newFiles = [];
  const prevByKey = new Map(parsedFiles.map(f => [f.key, f]));
  const bad = [];

  for (const line of lines) {
    const urls = extractUrlsFromText(line);
    if (urls.length === 0) {
      bad.push({ line, reason: '没有可识别的 http/https 链接' });
      continue;
    }
    for (const url of urls) {
      const folderLink = extractDriveFolderLink(url);
      if (folderLink) {
        const key = 'drive-folder:' + folderLink.id;
        if (seen.has(key)) continue;
        seen.add(key);
        let item = prevByKey.get(key);
        if (!item || item.resourcekey !== folderLink.resourcekey) {
          item = {
            key, kind: 'drive-folder', id: folderLink.id,
            resourcekey: folderLink.resourcekey,
            url, originalUrl: url,
            displayName: 'Drive 文件夹 · ' + folderLink.id,
            status: 'pending', sizeBytes: null,
            folderState: 'reading', fileCount: null, subfolderCount: null,
            message: '正在读取文件夹…',
          };
          item.needRead = true;
        }
        item.originalUrl = url;
        item.url = url;
        newFiles.push(item);
        if (newFiles.length >= MAX_BATCH) break;
        continue;
      }
      const driveId = extractDriveFileId(url);
      let item;
      if (driveId) {
        const key = 'drive:' + driveId;
        if (seen.has(key)) continue;
        seen.add(key);
        item = prevByKey.get(key) || {
          key, kind: 'drive', id: driveId,
          url: buildDownloadUrl(driveId), originalUrl: url,
          displayName: 'Drive 文件 · ' + driveId, status: 'pending', sizeBytes: null,
        };
        item.originalUrl = url;
      } else {
        let normalized = url;
        try { normalized = new URL(url).href; } catch (e) { /* 保留原样 */ }
        const key = 'url:' + normalized;
        if (seen.has(key)) continue;
        seen.add(key);
        item = prevByKey.get(key) || {
          key, kind: 'generic', id: null,
          url: normalized, originalUrl: url,
          displayName: guessDisplayName(normalized), status: 'pending', sizeBytes: null,
        };
        item.url = normalized;
        item.originalUrl = url;
      }
      newFiles.push(item);
      if (newFiles.length >= MAX_BATCH) break;
    }
    if (newFiles.length >= MAX_BATCH) break;
  }

  parsedFiles = newFiles;
  invalidLines = bad;

  const total = parsedFiles.length;
  linkCount.textContent = `${total} 个`;
  parsedCount.textContent = total;
  parsedCount.className = 'badge' + (total === 0 ? ' zero' : '');

  if (sessionState === 'paused') {
    // 暂停后改链接：完成/失败状态保留（prevByKey），新链接加入待下载，
    // 总进度聚合器同步增删，点继续连同新链接一起下。
    syncTrackerWithParsedFiles();
    maybeFinishPaused();
  } else if (sessionState !== 'running') {
    sessionState = 'idle';
    lastSuccess = null; // 粘贴新链接重新开始：上一轮的“打开文件夹”收起
    batchTracker = null;
    if (progressInfo) progressInfo.textContent = '';
  }
  renderFolderBar();
  renderList();
  renderInvalid();
  // 新粘贴的文件夹链接异步读清单（读完显示文件夹名和文件总数）；
  // 已读好的不重复读，下载时后台也会复用刚读的清单。
  for (const f of parsedFiles) {
    if (f.kind === 'drive-folder' && f.needRead) {
      f.needRead = false;
      readFolderItem(f);
    }
  }
}

function renderInvalid() {
  if (!invalidWrap) return;
  if (invalidLines.length === 0) {
    invalidWrap.style.display = 'none';
    return;
  }
  invalidWrap.style.display = 'block';
  invalidCount.textContent = `${invalidLines.length} 行未识别`;
  invalidList.innerHTML = invalidLines.slice(0, 20).map(b =>
    `<div class="invalid-item"><span class="invalid-line">${escapeHtml(b.line.slice(0, 120))}</span><span class="invalid-reason">${escapeHtml(b.reason)}</span></div>`
  ).join('') + (invalidLines.length > 20 ? `<div class="invalid-more">还有 ${invalidLines.length - 20} 行未列出</div>` : '');
}

// ─── 渲染列表 ────────────────────────────────────────────────────────────────
const GROUPS = [
  { key: 'active', statuses: ['pending', 'downloading'], label: '⏳ 待下载 / 进行中', cls: 'g-active', copy: false },
  { key: 'error', statuses: ['error'], label: '❌ 失败', cls: 'g-failed', copy: true },
  { key: 'skipped', statuses: ['skipped'], label: '↗ 已新开分页', cls: 'g-skipped', copy: true },
  { key: 'done', statuses: ['done'], label: '✓ 成功', cls: 'g-done', copy: false },
];

function copyUrlFor(f) {
  return f.kind === 'drive' && f.id ? viewUrlFor(f.id) : f.originalUrl;
}

function renderList() {
  if (parsedFiles.length === 0) {
    linksList.innerHTML = `
      <div class="empty-hint">
        <span class="empty-icon">🔗</span>
        粘贴任意文件链接后自动识别（每行一个，也可混在文字里；Drive 文件夹链接会整包打包成一个 zip）
      </div>`;
    return;
  }

  let html = '';

  for (const group of GROUPS) {
    const items = parsedFiles
      .map((f, i) => ({ f, i }))
      .filter(({ f }) => group.statuses.includes(f.status));
    if (items.length === 0) continue;

    html += `
      <div class="group-header ${group.cls}">
        <span>${group.label}</span>
        <span class="group-count">(${items.length})</span>
        ${group.copy ? `<button class="group-copy-btn" data-group="${group.key}">📋 复制全部链接</button>` : ''}
      </div>`;

    html += items.map(({ f, i }) => `
      <div class="link-item ${f.status}" data-index="${i}">
        <div class="link-dot"></div>
        <div class="link-id" title="${escapeHtml(f.originalUrl)}">
          <span class="kind-badge ${f.kind === 'generic' ? 'generic' : 'drive'}">${f.kind === 'drive' ? 'Drive' : (f.kind === 'drive-folder' ? 'Drive 文件夹' : '通用')}</span>
          ${escapeHtml(f.displayName)}
          <div class="link-url">${escapeHtml(f.originalUrl)}</div>
          ${f.message ? `<div class="link-message">${escapeHtml(f.message)}</div>` : ''}
          ${f.kind === 'drive-folder' && sessionState !== 'running' && f.resumeInfo ? `
          <div class="item-resume-actions">
            <button type="button" class="primary item-resume" data-index="${i}">继续未完成下载（${f.resumeInfo.completedCount || 0}/${f.resumeInfo.totalFiles || 0}）</button>
            <button type="button" class="item-abandon" data-index="${i}">放弃重下</button>
          </div>` : ''}
          ${f.kind === 'drive-folder' && sessionState !== 'running' && !f.resumeInfo && f.legacyInfo ? `
          <div class="item-resume-actions">
            <button type="button" class="primary item-recover" data-index="${i}">恢复未完成临时文件（${escapeHtml(formatFileSize(f.legacyInfo.crswapSize) || '')}）</button>
            <button type="button" class="item-abandon" data-index="${i}">放弃重下</button>
          </div>` : ''}
        </div>
        <div class="link-side">
          <div class="link-status">${f.kind === 'drive-folder' && f.folderState === 'reading' ? '读取中…' : statusLabel(f.status)}</div>
          <div class="link-size${rowSizeLabel(f) === '大小未知' ? ' unknown' : ''}">${escapeHtml(rowSizeLabel(f))}</div>
        </div>
        <button class="icon-btn open-btn" data-index="${i}" title="在新标签页打开原链接">↗</button>
        <button class="icon-btn copy-btn" data-index="${i}" title="复制链接">📋</button>
        ${f.status === 'pending' && sessionState !== 'running' ? `<button class="icon-btn remove-btn" data-index="${i}" title="移除">✕</button>` : ''}
      </div>`).join('');
  }

  linksList.innerHTML = html;

  linksList.querySelectorAll('.remove-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const idx = parseInt(e.currentTarget.dataset.index);
      parsedFiles.splice(idx, 1);
      if (sessionState === 'paused') { syncTrackerWithParsedFiles(); maybeFinishPaused(); }
      linkCount.textContent = `${parsedFiles.length} 个`;
      parsedCount.textContent = parsedFiles.length;
      parsedCount.className = 'badge' + (parsedFiles.length === 0 ? ' zero' : '');
      renderFolderBar();
      renderList();
    });
  });

  linksList.querySelectorAll('.copy-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const idx = parseInt(e.currentTarget.dataset.index);
      const file = parsedFiles[idx];
      if (!file) return;
      const ok = await copyText(copyUrlFor(file));
      if (ok) flashCopied(e.currentTarget, '✓');
    });
  });

  linksList.querySelectorAll('.open-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const idx = parseInt(e.currentTarget.dataset.index);
      const file = parsedFiles[idx];
      if (!file) return;
      chrome.runtime.sendMessage({ action: 'open-tab', url: file.originalUrl });
    });
  });

  linksList.querySelectorAll('.item-resume').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const file = parsedFiles[parseInt(e.currentTarget.dataset.index)];
      if (!file) return;
      file.resumeMode = 'resume';
      if (file.status === 'error') file.status = 'pending';
      startDownload();
    });
  });
  linksList.querySelectorAll('.item-abandon').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const file = parsedFiles[parseInt(e.currentTarget.dataset.index)];
      if (file) abandonCheckpoint(file.id, file);
    });
  });
  linksList.querySelectorAll('.item-recover').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const file = parsedFiles[parseInt(e.currentTarget.dataset.index)];
      if (file) recoverLegacyItem(file);
    });
  });

  linksList.querySelectorAll('.group-copy-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const key = e.currentTarget.dataset.group;
      const group = GROUPS.find(g => g.key === key);
      if (!group) return;
      const urls = parsedFiles
        .filter(f => group.statuses.includes(f.status))
        .map(f => copyUrlFor(f));
      if (urls.length === 0) return;
      const ok = await copyText(urls.join('\n'));
      if (ok) flashCopied(e.currentTarget, `✓ 已复制 ${urls.length} 条链接`);
    });
  });
}

// ─── 打开文件夹按钮 & 完成汇总行（确认稿改动 1）────────────────────────────
// 出现规矩（确认稿定的）：全部下载结束（finished）且至少成功 1 个时出现；
// 还没下载、下载中、暂停、全部失败、清空、粘贴新链接重新开始时都不出现。
function updateOpenFolderBtn() {
  if (!openFolderBtn) return;
  const show = sessionState === 'finished' && parsedFiles.some((f) => f.status === 'done');
  openFolderBtn.style.display = show ? 'flex' : 'none';
}

function updateSummary() {
  if (!summaryLine) return;
  if (sessionState !== 'finished') {
    summaryLine.className = 'summary-line';
    summaryLine.textContent = '';
    return;
  }
  const done = parsedFiles.filter((f) => f.status === 'done').length;
  const failed = parsedFiles.filter((f) => f.status === 'error').length;
  const anySize = parsedFiles.some((f) => f.status === 'done' && typeof f.sizeBytes === 'number' && Number.isFinite(f.sizeBytes));
  const totalBytes = parsedFiles
    .filter((f) => f.status === 'done')
    .reduce((a, f) => a + (typeof f.sizeBytes === 'number' && Number.isFinite(f.sizeBytes) ? f.sizeBytes : 0), 0);
  const innerFailed = parsedFiles.reduce((a, f) => a + (f.partialFail ? (f.failCount || 0) : 0), 0);
  summaryLine.className = 'summary-line visible' + (done === 0 ? ' bad' : ' ok');
  summaryLine.textContent = `全部完成 · 成功 ${done} 个 · 失败 ${failed} 个` +
    (innerFailed ? ` · 文件夹内失败 ${innerFailed} 个` : '') +
    (anySize ? ` · 共 ${formatFileSize(totalBytes)}` : '');
}

if (openFolderBtn) {
  openFolderBtn.addEventListener('click', () => {
    if (!lastSuccess) return;
    chrome.runtime.sendMessage({ action: 'open-folder', downloadId: lastSuccess.downloadId || null }, (res) => {
      if (chrome.runtime.lastError || !res || !res.success) {
        showToast((res && res.message) || '打开下载文件夹失败');
        return;
      }
      if (res.via === 'show') {
        showToast('已打开下载文件夹，并定位到最近成功的文件');
      } else {
        // 固定文件夹模式：Chrome 只能打开浏览器默认下载文件夹，这里把本次
        // 真正的保存位置报出来，不让用户以为打开的就是它。
        showToast(`已打开浏览器默认下载文件夹（本次保存在「${lastSuccess.folder || '下载文件夹'}」）`);
      }
    });
  });
}

// ─── 下载 / 暂停 / 继续 ────────────────────────────────────────────────────────
downloadBtn.addEventListener('click', onDownloadBtnClick);

function onDownloadBtnClick() {
  if (sessionState === 'running') {
    pauseRequested = true;
    trackerPause(batchTracker, Date.now()); // 速度/剩余立刻冻结，暂停时长不计
    renderBatchProgress();
    downloadBtn.disabled = true;
    downloadBtn.innerHTML = '⏳ 暂停中…（等待当前文件完成）';
    if (activeFolderJob) {
      // 文件夹打包：通知后台停下，不留半成品 zip；继续时重新打包。
      try { chrome.runtime.sendMessage({ action: 'folder-pause', jobId: activeFolderJob.jobId }); } catch (e) { /* ignore */ }
    }
    return;
  }
  startDownload();
}

function updateDownloadBtnUI() {
  updateOpenFolderBtn();
  updateSummary();
  updateInputLock();

  const ready = folderReady();

  if (sessionState === 'running') {
    downloadBtn.disabled = false;
    downloadBtn.innerHTML = '⏸ 暂停';
    return;
  }
  if (sessionState === 'paused') {
    const anyTodo = parsedFiles.some(f => f.status === 'pending' || f.status === 'error' || f.partialFail);
    downloadBtn.disabled = !ready || !anyTodo;
    downloadBtn.innerHTML = '▶ 继续下载';
    return;
  }
  if (sessionState === 'finished') {
    const anyError = parsedFiles.some(f => f.status === 'error' || f.partialFail);
    downloadBtn.disabled = !ready || parsedFiles.length === 0;
    downloadBtn.innerHTML = anyError ? '↻ 重新下载失败项' : '✓ 全部完成';
    return;
  }
  const anyReading = parsedFiles.some(f => f.kind === 'drive-folder' && f.folderState === 'reading');
  if (anyReading) {
    downloadBtn.disabled = true;
    downloadBtn.innerHTML = '⏳ 正在读取文件夹…';
    return;
  }
  downloadBtn.disabled = !ready || parsedFiles.length === 0;
  downloadBtn.innerHTML = defaultBtnHTML;
}

async function startDownload() {
  if (parsedFiles.length === 0 || sessionState === 'running') return;

  await refreshFolderStatus();
  if (!folderReady()) {
    renderFolderBar();
    return;
  }

  const resuming = sessionState === 'paused' && batchTracker;
  sessionState = 'running';
  startKeepAlive();
  pauseRequested = false;
  clearBtn.disabled = true;
  progressWrap.classList.add('visible');
  if (resuming) {
    trackerResume(batchTracker, Date.now());
  } else {
    batchTracker = createBatchTracker(
      parsedFiles.filter(f => !((f.status === 'done' && !f.partialFail) || f.status === 'skipped')),
      Date.now());
    // 断点续传：总进度从已完成处接着算，速度/剩余只按本次新下载估算。
    for (const f of parsedFiles) {
      if (f.kind !== 'drive-folder' || !f.resumeInfo) continue;
      const e = batchTracker.items.get(f.key);
      if (!e) continue;
      const total = f.resumeInfo.totalFiles || f.fileCount || 0;
      e.bytes = f.resumeInfo.downloadedBytes || 0;
      e.unitsDone = total > 0
        ? e.weight * Math.min(1, (f.resumeInfo.completedCount || 0) / total) : 0;
      batchTracker.baselineUnits = (batchTracker.baselineUnits || 0) + e.unitsDone;
      f.downloadedBytes = e.bytes;
    }
  }
  startProgressTicker();
  updateDownloadBtnUI();
  updateProgress();

  let stoppedForFolder = false;

  for (let i = 0; i < parsedFiles.length; i++) {
    if (pauseRequested) break;

    const file = parsedFiles[i];
    if ((file.status === 'done' && !file.partialFail) || file.status === 'skipped') continue;

    file.status = 'downloading';
    const keepBytes = file.resumeInfo ? (file.downloadedBytes || 0) : 0;
    resetLiveSize(file);
    file.downloadedBytes = keepBytes;
    renderList();
    updateProgress();

    try {
      const res = await downloadFile(file);
      if (res.paused) {
        file.status = 'pending';
        file.message = res.message;
        if (res.checkpoint) file.resumeInfo = res.checkpoint;
        file.interruptedResumable = !!res.resumable;
        file.downloadedBytes = Math.max(file.downloadedBytes || 0, res.sizeBytes || 0);
        const e = batchTracker && batchTracker.items.get(file.key);
        if (e && res.checkpoint && res.checkpoint.totalFiles > 0) {
          e.bytes = Math.max(e.bytes, res.sizeBytes || 0);
          e.unitsDone = Math.max(e.unitsDone,
            e.weight * (res.checkpoint.completedCount || 0) / res.checkpoint.totalFiles);
        }
      } else if (res.success) {
        if (res.via === 'browser' && typeof res.downloadId === 'number' && !res.needsBlobDownload) {
          // 浏览器还在下：总进度等轮询到完成再算满，不提前把整文件算已下载。
          trackerUpdateBytes(batchTracker, file, 0, res.sizeBytes);
        } else {
          trackerSettle(batchTracker, file, 'done', res.sizeBytes);
        }
        file.status = 'done';
        file.resumeInfo = null;
        file.legacyInfo = null;
        file.interruptedResumable = false;
        file.partialFail = !!res.partialFail;
        file.failCount = res.failCount || 0;
        if (typeof res.sizeBytes === 'number' && Number.isFinite(res.sizeBytes) && res.sizeBytes >= 0) {
          file.sizeBytes = res.sizeBytes;
          if (res.via === 'browser' && res.sizeBytes > 0) file.knownTotalBytes = res.sizeBytes;
        }
        if (typeof res.downloadId === 'number') file.downloadId = res.downloadId;
        if (res.folder) file.folder = res.folder;
        if (res.filename) file.savedFilename = res.filename;
        lastSuccess = {
          downloadId: file.downloadId || null,
          folder: file.folder || '',
          filename: file.savedFilename || file.displayName,
        };
        if (res.via === 'browser' && typeof res.downloadId === 'number') {
          trackBrowserDownload(file, res.downloadId);
        }
        const notes = [];
        if (file.kind === 'drive-folder') {
          if (res.note || res.message) notes.push(res.note || res.message);
          if (res.filename) notes.push('已保存为 ' + res.filename);
          file.message = notes.length ? notes.join('；') : undefined;
        } else {
        if (res.bypassedInterstitial) notes.push('已自动跳过“病毒扫描确认”页');
        if (res.via === 'browser') notes.push(`已交由浏览器下载${res.folder ? '（' + res.folder + '）' : ''}，请在浏览器下载栏确认`);
        if (res.note) notes.push(res.note);
        if (res.filename) notes.push('已保存为 ' + res.filename);
        if (res.renamed) notes.push(`因文件名含系统不支持的字符，已自动重命名为 ${res.filename}`);
        file.message = notes.length ? notes.join('；') : undefined;
        }
      } else if (res.skipped) {
        file.status = 'skipped';
        file.message = res.message;
        trackerSettle(batchTracker, file, 'skipped', null);
      } else if (res.error === 'NO_FOLDER' || res.error === 'NO_PERMISSION') {
        file.status = 'pending';
        stoppedForFolder = true;
        await refreshFolderStatus();
      } else {
        file.status = 'error';
        file.message = friendlyErrorMessage(res.message, '下载失败，请重试');
        if (res.checkpoint) file.resumeInfo = res.checkpoint;
        file.interruptedResumable = !!res.resumable;
        if (typeof res.sizeBytes === 'number' && Number.isFinite(res.sizeBytes) && res.sizeBytes >= 0) {
          if (res.resumable) {
            file.downloadedBytes = Math.max(file.downloadedBytes || 0, res.sizeBytes);
          } else {
            file.sizeBytes = res.sizeBytes;
          }
        }
        trackerSettle(batchTracker, file, 'error', null);
      }
    } catch (e) {
      file.status = 'error';
      file.message = friendlyErrorMessage(e);
      file.interruptedResumable = isChannelClosedError(e);
      trackerSettle(batchTracker, file, 'error', null);
    }

    renderList();
    updateProgress();

    if (stoppedForFolder) break;
    if (pauseRequested) break;
    if (i < parsedFiles.length - 1) await sleep(400);
  }

  if (pauseRequested || stoppedForFolder) trackerPause(batchTracker, Date.now());
  if (browserDownloads.size === 0) stopProgressTicker();
  updateProgress();

  if (stoppedForFolder) {
    sessionState = 'paused';
    downloadBtn.disabled = true;
    downloadBtn.innerHTML = '⚠ 文件夹异常，请先设置';
  } else {
    sessionState = pauseRequested ? 'paused' : 'finished';
    updateDownloadBtnUI();
  }
  updateInputLock();
  stopKeepAlive();
  refreshResumeBanner();

  renderFolderBar();
}

function downloadFile(file) {
  if (file.kind === 'drive-folder') return downloadDriveFolder(file);
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      {
        action: 'download', url: file.url, originalUrl: file.originalUrl,
        fileId: file.id, kind: file.kind,
        pathIndex: selectedPathIndex, progressKey: file.key,
      },
      (response) => {
        if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
        else resolve(response || { success: false, message: '未知错误' });
      }
    );
  });
}

// ─── Drive 文件夹：读清单 / 打包进度 / OPFS 临时 zip 交浏览器下载 ─────────────
// 查这个文件夹有没有未完成下载（检查点）或旧版留下的临时文件。
async function queryCheckpointForItem(item) {
  const res = await sendBgMessage({
    action: 'folder-checkpoint-status', folderId: item.id,
    zipName: item.displayName + '.zip', pathIndex: selectedPathIndex,
  });
  if (!res || !res.success) return null;
  if (res.buildId) checkBuildMismatch(res.buildId);
  item.preZipExists = !!(res.probe && res.probe.zipExists);
  item.preZipSize = res.probe ? res.probe.zipSize : 0;
  if (res.checkpoint) {
    item.resumeInfo = res.checkpoint;
    item.legacyInfo = null;
    item.downloadedBytes = res.checkpoint.downloadedBytes || 0;
    item.interruptedResumable = true;
    item.message = `发现未完成下载：已完成 ${res.checkpoint.completedCount || 0}/` +
      `${res.checkpoint.totalFiles || item.fileCount || 0} 个文件，已下载 ` +
      `${formatFileSize(res.checkpoint.downloadedBytes || 0) || '0 B'}，` +
      '点“继续未完成下载”只下载剩余文件';
  } else if (res.legacy) {
    item.resumeInfo = null;
    item.legacyInfo = res.legacy;
    item.downloadedBytes = res.legacy.crswapSize || 0;
    item.interruptedResumable = true;
    item.message = `发现上次未完成的临时文件（${formatFileSize(res.legacy.crswapSize) || ''}），` +
      '可以点“恢复未完成临时文件”扫描校验后封包，不用重新下载已完成的部分';
  } else {
    item.resumeInfo = null;
    item.legacyInfo = null;
  }
  renderList();
  renderResumeBanner();
  return res;
}

async function recoverLegacyItem(item) {
  if (sessionState === 'running') return;
  sessionState = 'running';
  startKeepAlive();
  updateInputLock();
  updateDownloadBtnUI();
  item.status = 'downloading';
  item.message = '正在扫描临时文件并校验完整性…';
  const jobId = 'recover-' + Date.now().toString(36);
  activeFolderJob = { jobId, item };
  renderList();
  try {
    const res = await sendBgMessage({
      action: 'folder-recover-legacy', folderId: item.id,
      resourcekey: item.resourcekey, zipName: item.displayName + '.zip',
      folderName: item.displayName, totalFiles: item.fileCount || 0,
      pathIndex: selectedPathIndex, jobId,
    });
    if (res && res.success) {
      item.message = res.message;
      item.downloadedBytes = res.sizeBytes || item.downloadedBytes;
      if (res.resumable && res.checkpoint) {
        item.resumeInfo = res.checkpoint;
        item.legacyInfo = null;
        item.status = 'pending';
        item.interruptedResumable = true;
      } else {
        item.legacyInfo = null;
        item.resumeInfo = null;
        item.status = 'done';
        item.sizeBytes = res.sizeBytes;
        item.interruptedResumable = false;
        item.savedFilename = res.filename;
      }
      showToast(res.message);
    } else {
      item.status = 'error';
      item.message = (res && res.message) ||
        '恢复临时文件失败，原临时文件已保留未删除，只能重新下载';
    }
  } finally {
    activeFolderJob = null;
    sessionState = 'idle';
    stopKeepAlive();
    updateInputLock();
    renderList();
    updateDownloadBtnUI();
    refreshResumeBanner();
  }
}

function readFolderItem(item) {
  const seq = (item.readSeq = (item.readSeq || 0) + 1);
  item.folderState = 'reading';
  item.message = '正在读取文件夹…';
  renderList();
  updateDownloadBtnUI();
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { action: 'list-drive-folder', folderId: item.id, resourcekey: item.resourcekey },
      (res) => {
        if (item.readSeq !== seq) { resolve(item.folderState === 'ready'); return; }
        if (chrome.runtime.lastError || !res || !res.success) {
          item.folderState = 'error';
          item.status = 'error';
          item.message = friendlyErrorMessage(
            chrome.runtime.lastError,
            (res && res.message) || '读取文件夹失败，请检查链接和登录状态后重试');
          renderList();
          updateDownloadBtnUI();
          resolve(false);
          return;
        }
        item.folderState = 'ready';
        if (item.status === 'error') item.status = 'pending';
        item.displayName = res.name || item.displayName;
        item.fileCount = res.fileCount;
        item.subfolderCount = res.subfolderCount;
        const parts = [`共 ${res.fileCount} 个文件`];
        if (res.subfolderCount) parts.push(`子文件夹 ${res.subfolderCount} 个`);
        if (res.unsupportedCount) parts.push(`其中 ${res.unsupportedCount} 个 Google 文档不支持导出`);
        if (res.listErrors && res.listErrors.length) {
          parts.push(`${res.listErrors.length} 个子文件夹读取失败`);
        }
        parts.push('下载时会逐个下载并打包成一个 zip（不会拆成多个压缩包）');
        item.message = parts.join(' · ');
        if (sessionState === 'paused') { syncTrackerWithParsedFiles(); maybeFinishPaused(); }
        renderList();
        updateDownloadBtnUI();
        queryCheckpointForItem(item).finally(() => resolve(true));
      }
    );
  });
}

// 通道断开（后台被回收）后先查真实状态再判定：成品 zip 已完整落盘判成功；
// 有检查点/临时文件判可续传；都查不到才判失败。全程中文，不露英文原文。
async function recoverAfterChannelClose(file, err) {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await sleep(1000);
    const res = await sendBgMessage({
      action: 'folder-checkpoint-status', folderId: file.id,
      zipName: file.displayName + '.zip', pathIndex: selectedPathIndex,
    });
    if (!res || !res.success) continue;
    if (res.buildId) checkBuildMismatch(res.buildId);
    const probe = res.probe || {};
    if (res.checkpoint) {
      const cp = res.checkpoint;
      file.resumeInfo = cp;
      file.interruptedResumable = true;
      file.downloadedBytes = Math.max(file.downloadedBytes || 0, cp.downloadedBytes || 0);
      const sealing = cp.state === 'sealing' || cp.state === 'sealed-fixed' ||
        cp.state === 'sealed-opfs';
      return {
        success: false, resumable: true, error: 'INTERRUPTED',
        sizeBytes: cp.downloadedBytes || file.downloadedBytes || 0,
        completedCount: cp.completedCount || 0, totalFiles: cp.totalFiles || file.fileCount || 0,
        checkpoint: cp,
        message: sealing
          ? `已下载 ${cp.completedCount || 0}/${cp.totalFiles || file.fileCount || 0} 个文件，` +
            '最后封包时后台被浏览器中断（不是你的操作导致的）；临时文件已保留，' +
            '点“继续未完成下载”即可完成封包，不用重新下载'
          : `后台被浏览器中断（不是你的操作导致的），已完成 ${cp.completedCount || 0}/` +
            `${cp.totalFiles || file.fileCount || 0} 个文件，临时文件已保留，` +
            '点“继续未完成下载”只下载剩余文件',
      };
    }
    if (probe.zipExists && probe.zipSize > 0 && !probe.crswapExists &&
        (!file.preZipExists || probe.zipSize !== file.preZipSize)) {
      return {
        success: true, sizeBytes: probe.zipSize,
        filename: file.displayName + '.zip',
        note: '后台连接中断，但压缩包已完整保存到保存文件夹',
        message: '后台连接中断，但压缩包已完整保存',
      };
    }
    if (res.legacy) {
      file.legacyInfo = res.legacy;
      file.interruptedResumable = true;
      file.downloadedBytes = Math.max(file.downloadedBytes || 0, res.legacy.crswapSize || 0);
      return {
        success: false, resumable: true, error: 'INTERRUPTED',
        sizeBytes: file.downloadedBytes,
        message: '后台被浏览器中断（不是你的操作导致的），未完成临时文件已保留，' +
          '点“恢复未完成临时文件”可扫描校验后封包',
      };
    }
    break;
  }
  return {
    success: false, resumable: true, error: 'INTERRUPTED',
    sizeBytes: file.downloadedBytes || 0,
    message: friendlyErrorMessage(err) +
      '；请重新打开下载页面，点“继续未完成下载”断点续传',
  };
}

async function downloadDriveFolder(file) {
  if (file.folderState !== 'ready') {
    const ok = await readFolderItem(file);
    if (!ok) return { success: false, message: file.message || '读取文件夹失败' };
  }
  const jobId = 'job-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  activeFolderJob = { jobId, item: file };
  try {
    let res;
    try {
      res = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(
          {
            action: 'download', kind: 'drive-folder',
            folderId: file.id, resourcekey: file.resourcekey, jobId,
            url: file.originalUrl, originalUrl: file.originalUrl,
            pathIndex: selectedPathIndex, progressKey: file.key,
            resume: file.resumeMode === 'resume',
          },
          (response) => {
            if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
            else resolve(response || { success: false, message: '下载失败，请重试' });
          }
        );
      });
    } catch (e) {
      if (isChannelClosedError(e)) return await recoverAfterChannelClose(file, e);
      throw e;
    }
    if (res && res.needsBlobDownload) {
      trackerSettle(batchTracker, file, 'done', res.sizeBytes);
      try {
        const downloadId = await downloadOpfsZip(res);
        return { ...res, downloadId };
      } catch (e) {
        return {
          success: false, resumable: true,
          message: '压缩包已打包好，但交给浏览器下载失败；点“继续未完成下载”可重试，不用重新打包',
        };
      }
    }
    return res;
  } finally {
    if (activeFolderJob && activeFolderJob.jobId === jobId) activeFolderJob = null;
  }
}

async function downloadOpfsZip(res) {
  const root = await navigator.storage.getDirectory();
  const fh = await root.getFileHandle(res.opfsName);
  const file = await fh.getFile();
  const blobUrl = URL.createObjectURL(file);
  let downloadId;
  try {
    downloadId = await new Promise((resolve, reject) => {
      chrome.downloads.download(
        { url: blobUrl, filename: res.filename, conflictAction: 'uniquify', saveAs: false },
        (id) => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message || '浏览器下载启动失败'));
          else resolve(id);
        }
      );
    });
  } catch (e) {
    // 启动失败保留 OPFS 封包+检查点，点继续可重试，不用重新打包。
    try { URL.revokeObjectURL(blobUrl); } catch (_) { /* ignore */ }
    throw e;
  }
  const cleanup = async (complete) => {
    try { URL.revokeObjectURL(blobUrl); } catch (_) { /* ignore */ }
    if (!complete) return; // 中断保留封包+检查点供重试
    try { await root.removeEntry(res.opfsName); } catch (_) { /* ignore */ }
    if (res.folderId) {
      sendBgMessage({ action: 'folder-job-done', folderId: res.folderId });
    }
    refreshResumeBanner();
  };
  if (chrome.downloads && chrome.downloads.onChanged) {
    const onChanged = (delta) => {
      if (delta.id !== downloadId || !delta.state) return;
      if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
        try { chrome.downloads.onChanged.removeListener(onChanged); } catch (_) { /* ignore */ }
        cleanup(delta.state.current === 'complete');
      }
    };
    chrome.downloads.onChanged.addListener(onChanged);
  } else {
    setTimeout(() => cleanup(true), 120000);
  }
  return downloadId;
}

// 后台打包进度：正在读 / 正在打包第几个 / 当前文件名（渲染节流）。
let lastProgressRenderAt = 0;
if (chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!sender || sender.id !== chrome.runtime.id) return;
    if (!message || message.action !== 'folder-progress') return;
    if (!activeFolderJob || message.jobId !== activeFolderJob.jobId) return;
    const item = activeFolderJob.item;
    if (message.phase === 'listing') {
      item.message = `正在读取文件夹…（已读 ${message.foldersRead || 0} 个文件夹，找到 ${message.filesFound || 0} 个文件）`;
    } else if (message.phase === 'resuming') {
      item.message = '正在准备断点续传（整理已下载的临时文件）…';
      const got = validByteCount(message.bytesReceived);
      if (got !== null) item.downloadedBytes = Math.max(item.downloadedBytes || 0, got);
    } else if (message.phase === 'recovering') {
      const pct = message.copyTotal > 0
        ? Math.floor((message.copyDone || 0) / message.copyTotal * 100) : 0;
      item.message = `正在扫描临时文件并校验完整性… ${pct}%`;
    } else if (message.phase === 'packing') {
      item.message = `正在打包第 ${message.index}/${message.total} 个：${message.currentName || ''}`;
      const got = validByteCount(message.bytesReceived);
      if (got !== null) item.downloadedBytes = Math.max(item.downloadedBytes || 0, got);
      const curGot = validByteCount(message.currentBytes);
      if (curGot !== null) item.currentFileBytes = curGot;
      item.currentFileTotalBytes = validByteCount(message.currentTotalBytes);
      trackerFolderProgress(batchTracker, item, message);
      updateProgress();
    }
    const now = Date.now();
    if (now - lastProgressRenderAt >= 300) {
      lastProgressRenderAt = now;
      renderList();
    }
  });
}

// 后台字节进度（固定文件夹流式写入）：喂总进度聚合。
if (chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (!sender || sender.id !== chrome.runtime.id) return;
    if (!message || message.action !== 'download-progress' || !batchTracker) return;
    const entry = batchTracker.items.get(message.key);
    if (!entry) return;
    const got = validByteCount(message.bytesReceived);
    if (got !== null) entry.file.downloadedBytes = Math.max(entry.file.downloadedBytes || 0, got);
    const total = validByteCount(message.totalBytes);
    if (total !== null && total > 0) entry.file.knownTotalBytes = total;
    trackerUpdateBytes(batchTracker, entry.file, message.bytesReceived, message.totalBytes);
    updateProgress();
    const now = Date.now();
    if (now - lastProgressRenderAt >= 300) {
      lastProgressRenderAt = now;
      renderList();
    }
  });
}

// 清掉上次遗留的 OPFS 临时 zip（页面关掉时下载可能没走完清理）。
(async () => {
  try {
    if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') return;
    const root = await navigator.storage.getDirectory();
    if (typeof root.values !== 'function') return;
    for await (const entry of root.values()) {
      if (entry && entry.kind === 'file' && /^bd-folder-.*\.zip$/.test(entry.name)) {
        try { await root.removeEntry(entry.name); } catch (e) { /* ignore */ }
      }
    }
  } catch (e) { /* OPFS 不可用就算了 */ }
})();

// ─── 总进度 + 速度 + 剩余时间 ────────────────────────────────────────────────
// 总进度是整批的，不是单个文件的。能拿到整批总大小就按大小算；
// 拿不到（服务器不给大小、Drive 文件夹清单无大小）就按文件个数算
// （文件夹按它里面的文件数占权重，正在下的按自身进度折算）。
// 速度=最近约 10 秒滑动平均（平滑处理），每秒更新；
// 剩余=剩余大小÷速度（大小未知时按平均每文件用时估），标“约”，
// 开始几秒显示“正在估算…”；暂停冻结，暂停时长不计入。
let batchTracker = null;
let progressTicker = null;
const browserDownloads = new Map(); // downloadId -> file

function trackerWeight(file) {
  return file.kind === 'drive-folder' ? Math.max(1, file.fileCount || 1) : 1;
}

function createBatchTracker(files, now) {
  const items = new Map();
  let totalUnits = 0;
  for (const file of files) {
    const weight = trackerWeight(file);
    totalUnits += weight;
    items.set(file.key, {
      file, weight, bytes: 0, total: null,
      settled: null, unitsDone: 0,
    });
  }
  return {
    items, totalUnits,
    startedAt: now, pauseAccum: 0, pausedAt: null,
    samples: [], speed: null, maxPct: 0, frozen: null,
  };
}

// 暂停后把待下载链接全删掉：没有要继续的了，直接算完成（或清空回待机）。
function maybeFinishPaused() {
  if (sessionState !== 'paused') return;
  if (parsedFiles.length === 0) {
    sessionState = 'idle';
    batchTracker = null;
    lastSuccess = null;
    progressWrap.classList.remove('visible');
    if (progressInfo) progressInfo.textContent = '';
    return;
  }
  const anyTodo = parsedFiles.some(f => f.status === 'pending' || f.status === 'error' || f.partialFail);
  if (!anyTodo) {
    sessionState = 'finished';
    if (browserDownloads.size === 0) stopProgressTicker();
    updateProgress();
  }
}

// 暂停后增删链接时同步聚合器：新链接加条目，删掉的链接移出分母，
// 已有条目的已下载字节/完成状态保留。
function syncTrackerWithParsedFiles() {
  if (!batchTracker) return;
  const present = new Set(parsedFiles.map(f => f.key));
  for (const [key, e] of [...batchTracker.items.entries()]) {
    if (!present.has(key)) {
      batchTracker.totalUnits -= e.weight;
      batchTracker.items.delete(key);
    }
  }
  for (const file of parsedFiles) {
    const e = batchTracker.items.get(file.key);
    if (!e) {
      if ((file.status === 'done' && !file.partialFail) || file.status === 'skipped') continue;
      const weight = trackerWeight(file);
      batchTracker.totalUnits += weight;
      batchTracker.items.set(file.key, {
        file, weight, bytes: 0, total: null, settled: null, unitsDone: 0,
      });
    } else {
      e.file = file;
      if (!e.settled) {
        const weight = trackerWeight(file);
        if (weight !== e.weight) {
          batchTracker.totalUnits += weight - e.weight;
          e.weight = weight;
        }
      }
    }
  }
  if (batchTracker.totalUnits < 0) batchTracker.totalUnits = 0;
}

function trackerEntry(tracker, file) {
  return tracker && file ? tracker.items.get(file.key) : null;
}

function trackerUpdateBytes(tracker, file, bytes, total) {
  const e = trackerEntry(tracker, file);
  if (!e || e.settled) return;
  if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > e.bytes) e.bytes = bytes;
  if (typeof total === 'number' && Number.isFinite(total) && total > 0) e.total = total;
}

function trackerFolderProgress(tracker, file, message) {
  const e = trackerEntry(tracker, file);
  if (!e || e.settled) return;
  if (typeof message.bytesReceived === 'number' && message.bytesReceived > e.bytes) {
    e.bytes = message.bytesReceived;
  }
  const total = Math.max(1, message.total || e.weight);
  const frac = (typeof message.currentTotalBytes === 'number' && message.currentTotalBytes > 0)
    ? Math.min(1, (message.currentBytes || 0) / message.currentTotalBytes)
    : 0;
  const doneFiles = Math.max(0, (message.index || 1) - 1) + frac;
  e.unitsDone = Math.max(e.unitsDone, Math.min(e.weight, (doneFiles / total) * e.weight));
}

function trackerSettle(tracker, file, outcome, sizeBytes) {
  const e = trackerEntry(tracker, file);
  if (!e) return;
  e.settled = outcome;
  e.unitsDone = e.weight;
  if (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes >= 0) {
    e.bytes = Math.max(e.bytes, sizeBytes);
    if (outcome === 'done') e.total = Math.max(e.total || 0, sizeBytes);
  }
}

function trackerResetItem(tracker, file) {
  const e = trackerEntry(tracker, file);
  if (!e) return;
  e.settled = null;
  e.bytes = 0;
  e.unitsDone = 0;
}

function trackerPause(tracker, now) {
  if (!tracker || tracker.pausedAt !== null) return;
  tracker.pausedAt = now;
  tracker.frozen = trackerSnapshot(tracker, now, true);
}

function trackerResume(tracker, now) {
  if (!tracker || tracker.pausedAt === null) return;
  tracker.pauseAccum += now - tracker.pausedAt;
  tracker.pausedAt = null;
  tracker.frozen = null;
  tracker.samples = []; // 继续后重新按最近速度估算
  tracker.speed = null;
}

function trackerSnapshot(tracker, now, forFreeze) {
  if (!tracker) return null;
  if (tracker.pausedAt !== null && tracker.frozen && !forFreeze) {
    return { ...tracker.frozen, paused: true };
  }
  let downloaded = 0;
  let knownTotal = 0;
  let allKnown = tracker.items.size > 0;
  let unitsDone = 0;
  let settledCount = 0;
  for (const e of tracker.items.values()) {
    downloaded += e.bytes;
    if (e.settled === 'error' || e.settled === 'skipped') {
      unitsDone += e.weight;
      settledCount++;
      continue; // 失败的不进总大小分母
    }
    if (e.total === null) allKnown = false;
    else knownTotal += e.total;
    if (e.settled === 'done') {
      unitsDone += e.weight;
      settledCount++;
    } else if (e.file.kind === 'drive-folder') {
      unitsDone += e.unitsDone;
    } else if (e.total) {
      unitsDone += Math.min(1, e.bytes / e.total) * e.weight;
    }
  }
  const allSettled = settledCount === tracker.items.size && tracker.items.size > 0;
  const mode = allKnown && knownTotal > 0 ? 'bytes' : 'count';
  let pct;
  if (allSettled) pct = 100;
  else if (mode === 'bytes') pct = Math.min(100, (downloaded / knownTotal) * 100);
  else pct = tracker.totalUnits > 0 ? Math.min(100, (unitsDone / tracker.totalUnits) * 100) : 0;
  pct = Math.max(tracker.maxPct, pct); // 单调不倒退（模式切换/分母变化也不回跳）
  if (!allSettled) pct = Math.min(pct, 99);
  tracker.maxPct = pct;

  // 速度：最近约 10 秒滑动平均 + 平滑
  const activeMs = Math.max(0, now - tracker.startedAt - tracker.pauseAccum);
  if (tracker.pausedAt === null) {
    tracker.samples.push({ t: now, bytes: downloaded });
    while (tracker.samples.length > 2 && tracker.samples[1].t <= now - 10000) {
      tracker.samples.shift();
    }
    const first = tracker.samples[0];
    const spanSec = (now - first.t) / 1000;
    if (spanSec >= 2 && downloaded >= first.bytes) {
      const raw = (downloaded - first.bytes) / spanSec;
      tracker.speed = tracker.speed === null ? raw : tracker.speed * 0.7 + raw * 0.3;
    }
  }
  const speed = tracker.speed;
  let etaSec = null;
  if (allSettled) etaSec = 0;
  else if (mode === 'bytes' && speed && speed > 0) {
    etaSec = Math.max(0, knownTotal - downloaded) / speed;
  } else if (mode === 'count' && unitsDone > (tracker.baselineUnits || 0) && activeMs >= 2000) {
    const unitsPerSec = (unitsDone - (tracker.baselineUnits || 0)) / (activeMs / 1000);
    if (unitsPerSec > 0) etaSec = Math.max(0, tracker.totalUnits - unitsDone) / unitsPerSec;
  }
  return {
    pct, mode, downloaded, totalBytes: mode === 'bytes' ? knownTotal : null,
    unitsDone, totalUnits: tracker.totalUnits,
    settledCount, itemCount: tracker.items.size,
    speed, etaSec, paused: tracker.pausedAt !== null, allSettled,
  };
}

function formatSpeed(bytesPerSec) {
  if (typeof bytesPerSec !== 'number' || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return null;
  return formatFileSize(bytesPerSec) + '/s';
}

function formatEta(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return null;
  if (sec < 60) return `约 ${Math.max(1, Math.round(sec))} 秒`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s2 = Math.round(sec % 60);
    return s2 ? `约 ${m} 分 ${s2} 秒` : `约 ${m} 分钟`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return m ? `约 ${h} 小时 ${m} 分` : `约 ${h} 小时`;
}

function renderBatchProgress() {
  if (!batchTracker) return false;
  const snap = trackerSnapshot(batchTracker, Date.now());
  if (!snap) return false;
  progressFill.style.width = `${Math.floor(snap.pct)}%`;
  progressText.textContent = `总进度 ${Math.floor(snap.pct)}% · ${snap.settledCount} / ${snap.itemCount} 个`;
  if (progressInfo) {
    const parts = [];
    if (snap.mode === 'bytes') {
      parts.push(`${formatFileSize(snap.downloaded)} / ${formatFileSize(snap.totalBytes)}`);
    } else {
      parts.push(`已完成 ${Math.floor(snap.unitsDone)} / ${snap.totalUnits} 个文件`);
      if (snap.downloaded > 0) parts.push(`已下载 ${formatFileSize(snap.downloaded)}`);
    }
    if (snap.paused) {
      parts.push('已暂停（暂停时间不算）');
    } else if (snap.allSettled) {
      parts.push('下载完成');
    } else {
      const sp = formatSpeed(snap.speed);
      if (sp) parts.push(sp);
      const eta = formatEta(snap.etaSec);
      parts.push(eta ? `预计还剩 ${eta}` : '预计还剩 正在估算…');
    }
    progressInfo.textContent = parts.join(' · ');
  }
  return true;
}

function startProgressTicker() {
  stopProgressTicker();
  if (typeof setInterval !== 'function') return;
  progressTicker = setInterval(() => {
    pollBrowserDownloads();
    renderBatchProgress();
    if (sessionState !== 'running' && browserDownloads.size === 0) stopProgressTicker();
  }, 1000);
}

function stopProgressTicker() {
  if (progressTicker !== null && typeof clearInterval === 'function') {
    clearInterval(progressTicker);
  }
  progressTicker = null;
}

// 浏览器下载的字节进度：页面侧查 chrome.downloads 拿 bytesReceived/totalBytes。
function trackBrowserDownload(file, downloadId) {
  file.browserDownloading = true;
  browserDownloads.set(downloadId, file);
  pollBrowserDownloads();
}

function pollBrowserDownloads() {
  if (browserDownloads.size === 0) return;
  if (!chrome.downloads || typeof chrome.downloads.search !== 'function') return;
  for (const [id, file] of [...browserDownloads.entries()]) {
    try {
      chrome.downloads.search({ id }, (items) => {
        const d = Array.isArray(items) ? items[0] : null;
        if (!d) { browserDownloads.delete(id); file.browserDownloading = false; return; }
        const total = (typeof d.totalBytes === 'number' && d.totalBytes > 0) ? d.totalBytes : null;
        const got = validByteCount(d.bytesReceived);
        if (got !== null) file.downloadedBytes = Math.max(file.downloadedBytes || 0, got);
        if (total !== null) file.knownTotalBytes = total;
        trackerUpdateBytes(batchTracker, file, d.bytesReceived || 0, total);
        if (d.state === 'complete' || d.state === 'interrupted') {
          browserDownloads.delete(id);
          file.browserDownloading = false;
          if (d.state === 'complete') {
            const finalSize = (typeof d.fileSize === 'number' && d.fileSize >= 0) ? d.fileSize : total;
            if (finalSize !== null && finalSize !== undefined) file.sizeBytes = finalSize;
            trackerSettle(batchTracker, file, 'done', finalSize);
          }
        }
        renderBatchProgress();
        renderList();
      });
    } catch (e) { browserDownloads.delete(id); }
  }
}

function updateProgress() {
  if (batchTracker && renderBatchProgress()) return;
  const total = parsedFiles.length;
  const settled = parsedFiles.filter(f => f.status === 'done' || f.status === 'skipped' || f.status === 'error').length;
  const pct = total > 0 ? Math.round((settled / total) * 100) : 0;
  progressFill.style.width = `${pct}%`;
  progressText.textContent = `${settled} / ${total}  (${pct}%)`;
}

// ─── 清空 ────────────────────────────────────────────────────────────────────
clearBtn.addEventListener('click', () => {
  if (sessionState === 'running') return;
  linkInput.value = '';
  parsedFiles = [];
  invalidLines = [];
  lastSuccess = null;
  sessionState = 'idle';
  pauseRequested = false;
  updateInputLock();
  parsedCount.textContent = '0';
  parsedCount.className = 'badge zero';
  linkCount.textContent = '0 个';
  progressWrap.classList.remove('visible');
  progressFill.style.width = '0%';
  batchTracker = null;
  browserDownloads.clear();
  stopProgressTicker();
  if (progressInfo) progressInfo.textContent = '';
  updateDownloadBtnUI();
  renderList();
  renderInvalid();
});

updateDownloadBtnUI();

// ─── 版本药丸 & 更新检查（照搬提醒助手的成熟模式）────────────────────────
// 更新源：GitHub 公开的最新 Release。实际请求由后台 service worker 发起
// 并做缓存、节流与限流退避；这里只比较版本号、画药丸和弹更新窗口。
// 静默检查：页面打开时做一次，只刷新药丸；有新版才弹更新窗口，无新版不弹任何东西。
// 手动检查：点药丸，1 分钟最多 3 次，超出只弹气泡、不发请求；无新版弹气泡报当前版本。
const UPDATE_REPO_OWNER = 'bstbuku-ship-it';
const UPDATE_REPO_NAME = 'batch-downloader';
const UPDATE_RELEASES_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases`;
const IGNORED_UPDATE_KEY = 'bd_ignored_update';
const updateState = { release: null, dismissedTag: null, manualChecks: [], ignoredTag: null, checkSeq: 0 };
const versionPill = document.getElementById('versionPill');
const toastEl = document.getElementById('toast');
let toastTimer = null;

function showToast(text) {
  if (!toastEl) return;
  toastEl.textContent = text;
  toastEl.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3000);
}

function parseVersionTag(tag) {
  if (typeof tag !== 'string') return null;
  const m = tag.trim().replace(/^v/i, '').match(/^(\d{1,9})\.(\d{1,9})(?:\.(\d{1,9}))?$/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}
function compareVersions(a, b) {
  const pa = parseVersionTag(a);
  const pb = parseVersionTag(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}
function currentVersion() {
  try { return chrome.runtime.getManifest().version; } catch (_) { return '1.1.0'; }
}
function isNewerRelease(release) {
  return !!release && compareVersions(release.tag, `v${currentVersion()}`) > 0;
}

function loadIgnoredTag() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(IGNORED_UPDATE_KEY, (d) => {
        const v = d && d[IGNORED_UPDATE_KEY];
        updateState.ignoredTag = (typeof v === 'string' && parseVersionTag(v)) ? v : null;
        resolve(updateState.ignoredTag);
      });
    } catch (_) { updateState.ignoredTag = null; resolve(null); }
  });
}

function setVersionPill(release) {
  if (!versionPill) return;
  versionPill.textContent = `v${currentVersion()}`;
  const showUpdate = release && isNewerRelease(release) && release.tag !== updateState.ignoredTag;
  versionPill.classList.toggle('update-available', !!showUpdate);
  versionPill.title = showUpdate ? `有新版本 ${release.tag} 可用，点击查看更新` : '点击检查更新';
}

function requestUpdateCheck(force) {
  return new Promise((resolve, reject) => {
    // 20 秒超时兜底：后台请求挂起或 service worker 未唤醒时，不让界面永远等下去。
    const timer = setTimeout(() => reject(new Error('检查更新超时，请稍后再试')), 20000);
    try {
      chrome.runtime.sendMessage({ type: 'checkUpdate', force: !!force }, (res) => {
        clearTimeout(timer);
        const err = chrome.runtime.lastError;
        if (err) { reject(new Error(friendlyErrorMessage(err, '无法联系后台'))); return; }
        if (!res || !res.ok) { reject(new Error((res && res.error) || '检查更新失败')); return; }
        resolve(res.release || null);
      });
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

async function checkForUpdates({ force = false, showDialog = true, showLatestToast = false } = {}) {
  // 序号：后发起的检查优先，先发起的检查晚到时不再弹气泡/窗口，避免盖掉最新的反馈。
  const mySeq = ++updateState.checkSeq;
  if (force) {
    const now = Date.now();
    updateState.manualChecks = updateState.manualChecks.filter((t) => now - t < 60000);
    if (updateState.manualChecks.length >= 3) {
      showToast('操作频繁，请稍后再试。');
      return null;
    }
    updateState.manualChecks.push(now);
  }
  await loadIgnoredTag();
  try {
    const release = await requestUpdateCheck(force);
    updateState.release = release;
    if (release && isNewerRelease(release)) {
      if (force) {
        updateState.dismissedTag = null; // 手动点药丸：本轮内重新提醒，不受之前关掉的影响
        if (release.tag === updateState.ignoredTag) {
          // 手动点药丸：重新提醒一次，清除本次的“暂时忽略”。
          updateState.ignoredTag = null;
          try { chrome.storage.local.remove(IGNORED_UPDATE_KEY); } catch (_) { /* 忽略 */ }
        }
      }
      setVersionPill(release);
      if (mySeq !== updateState.checkSeq) return release; // 已有更新的检查，不再弹窗口
      const ov = document.getElementById('upd-overlay');
      if (showDialog && release.tag !== updateState.dismissedTag && ov && ov.classList.contains('hidden')) showUpdateDialog(release);
      return release;
    }
    setVersionPill(release);
    if (mySeq !== updateState.checkSeq) return release;
    if (force && showLatestToast) showToast(`当前已是最新版本（v${currentVersion()}）。`);
    return release;
  } catch (err) {
    if (mySeq !== updateState.checkSeq) return null;
    if (force) showToast(`检查更新失败：${friendlyErrorMessage(err, '请检查网络后重试')}`);
    else if (typeof console !== 'undefined' && console.error) console.error(err);
    return null;
  }
}

// 发布页链接只接受本仓库的 releases 地址，其余一律用固定 Releases 首页兜底。
function safeReleaseUrl(raw) {
  try {
    const u = new URL(raw);
    const prefix = `/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/`.toLowerCase();
    if (u.origin === 'https://github.com' && u.pathname.toLowerCase().startsWith(prefix)) {
      return u.href.slice(0, 2048);
    }
  } catch (_) { /* 不是合法 URL，用兜底 */ }
  return UPDATE_RELEASES_URL;
}

function showUpdateDialog(release) {
  const ov = document.getElementById('upd-overlay');
  if (!ov) return;
  const curEl = document.getElementById('upd-cur');
  const newEl = document.getElementById('upd-new');
  const nameEl = document.getElementById('upd-name');
  const notesEl = document.getElementById('upd-notes');
  const closeBtn = document.getElementById('upd-close');
  const ignoreBtn = document.getElementById('upd-ignore');
  const goBtn = document.getElementById('upd-go');
  if (curEl) curEl.textContent = `当前版本 v${currentVersion()}`;
  if (newEl) newEl.textContent = release.tag;
  if (nameEl) {
    if (release.name && release.name !== release.tag) {
      nameEl.textContent = release.name;
      nameEl.classList.remove('hidden');
    } else {
      nameEl.textContent = '';
      nameEl.classList.add('hidden');
    }
  }
  if (notesEl) {
    if (release.body) {
      notesEl.textContent = release.body;
      notesEl.classList.remove('hidden');
    } else {
      notesEl.textContent = '';
      notesEl.classList.add('hidden');
    }
  }
  const close = () => {
    updateState.dismissedTag = release.tag;
    if (typeof document !== 'undefined' && document.removeEventListener) document.removeEventListener('keydown', onKey);
    ov.classList.add('hidden');
    // 关闭或前往下载后药丸仍保持橙色，只有“暂时忽略”才恢复灰色。
    setVersionPill(release);
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('keydown', onKey);
  if (closeBtn) closeBtn.onclick = close;
  if (ignoreBtn) ignoreBtn.onclick = () => {
    updateState.ignoredTag = release.tag;
    if (typeof document !== 'undefined' && document.removeEventListener) document.removeEventListener('keydown', onKey);
    try { chrome.storage.local.set({ [IGNORED_UPDATE_KEY]: release.tag }); } catch (_) { /* 忽略 */ }
    setVersionPill(release);
    ov.classList.add('hidden');
  };
  if (goBtn) goBtn.onclick = async () => {
    const url = safeReleaseUrl(release.html_url);
    try {
      if (chrome.tabs && chrome.tabs.create) await chrome.tabs.create({ url });
      else window.open(url, '_blank');
    } catch (_) {
      try { window.open(url, '_blank'); } catch (_) { /* 打开失败时用户可手动访问 Releases 页 */ }
    }
    close();
  };
  ov.onmousedown = (e) => { if (e.target === ov) close(); };
  ov.classList.remove('hidden');
  if (goBtn && goBtn.focus) goBtn.focus();
}

// 点版本号药丸就是一次手动检查：无新版也给气泡，有新版弹更新窗口。
if (versionPill) {
  versionPill.addEventListener('click', () => {
    checkForUpdates({ force: true, showDialog: true, showLatestToast: true });
  });
  // 页面打开时做一次静默检查：只刷新药丸，有新版才弹更新窗口，无新版不弹任何东西。
  setVersionPill(null);
  checkForUpdates({ force: false, showDialog: true, showLatestToast: false });
}
