// background.js — Service Worker（通用批量下载）
// build: 2026-12-19 v1.1.0 test5 — 长任务保活 + 文件夹断点续传检查点 + 旧临时文件恢复
// 识别逻辑不再限定 Google Drive：
//  1) Drive 链接走原来的 fetch + 确认页跳过 + 固定文件夹写入；
//  2) 任意 http/https 链接走通用路径：先读响应头推断文件名，HTML 网页不
//     当文件写盘、改为新开分页；text/plain 等是正经文件，不再误判为确认页；
//  3) 没设固定文件夹、或固定文件夹不可用时，改走 chrome.downloads 交给
//     浏览器下载（仍按日期分子文件夹，无法推断文件名时由浏览器按服务器
//     建议命名），下载本身不再被文件夹设置卡住。
// 链接只用来向它自己的源站发请求、写入本地磁盘或新开分页，不上传到别处。
// 文件名一律经过 sanitizeName 净化，含 ../ 一律变下划线，不会写出目标目录。

importScripts('idb.js', 'shared.js');
// 注意：idb.js 里数据库名/键名保持原样（gdrive_dl_db / dirHandle），
// 改名后老用户已选的固定文件夹不丢失。

// ── 点击工具栏图标：打开/聚焦一个常驻标签页 ──
chrome.action.onClicked.addListener(async () => {
  const appUrl = chrome.runtime.getURL('app.html');
  try {
    const tabs = await chrome.tabs.query({ url: appUrl });
    if (tabs.length > 0) {
      const tab = tabs[0];
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    } else {
      await chrome.tabs.create({ url: appUrl });
    }
  } catch (e) {
    chrome.tabs.create({ url: appUrl });
  }
});

// ── 日期文件夹 ──────────────────────────────────────────────────────────────
function getTodayDateStr() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}${dd}`;
}

// ── 下载方式设置：auto（默认）/ folder（只用固定文件夹）/ browser（只用浏览器下载） ──
async function getDownloadMode() {
  try {
    if (chrome.storage && chrome.storage.local) {
      const r = await chrome.storage.local.get({ downloadMode: 'auto' });
      const m = r && r.downloadMode;
      if (m === 'folder' || m === 'browser' || m === 'auto') return m;
    }
  } catch (e) { /* 无 storage 时按 auto 处理 */ }
  return 'auto';
}

// ── 本次下载的保存上下文：下载方式 + 所选路径槽位 + 子文件夹名 ─────────────
// 页面传 pathIndex 就用它（下载页点选切换的那条）；没传就用默认路径。
// 子文件夹名按设置里的命名规则算（默认 MMDD，与改版前一致）。
async function resolveSaveContext(message) {
  const settings = await loadPathSettings();
  const mode = await getDownloadMode();
  const requested = normalizePathIndex(message && message.pathIndex);
  const pathIndex = requested === null ? settings.defaultIndex : requested;
  const handle = mode === 'browser' ? null : await getDirHandleAt(pathIndex);
  const permission = handle ? await checkPermission(handle) : 'no-handle';
  return {
    settings, mode, pathIndex, handle, permission,
    displayName: handle
      ? pathDisplayName(settings.labels[pathIndex], handle.name)
      : (pathDisplayName(settings.labels[pathIndex], '') === '未设置'
        ? '所选保存位置' : pathDisplayName(settings.labels[pathIndex], '')),
    folderUsable: !!handle && permission === 'granted',
    subfolder: subfolderNameFor(settings),
    progressKey: (message && typeof message.progressKey === 'string') ? message.progressKey : null,
  };
}

function browserFilename(subfolder, name) {
  return subfolder ? `${subfolder}/${name}` : name;
}

// 字节进度事件发给下载页聚合总进度：节流 250ms 或每满 1MB 发一次。
function makeByteProgressSender(key) {
  if (!key) return null;
  let lastAt = 0;
  let lastBytes = -1;
  return (bytesReceived, totalBytes, force) => {
    const now = Date.now();
    if (!force && now - lastAt < 250 && bytesReceived - lastBytes < 1024 * 1024) return;
    lastAt = now;
    lastBytes = bytesReceived;
    try {
      const r = chrome.runtime.sendMessage({
        action: 'download-progress', key, bytesReceived,
        totalBytes: (typeof totalBytes === 'number' && Number.isFinite(totalBytes) && totalBytes >= 0)
          ? totalBytes : null,
      });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (e) { /* 页面不在了就算了 */ }
  };
}


// 错误文案只给中文人话：原始英文错误（如 message channel closed）不直接
// 显示给用户，统一换成中文说明；已是中文的保留。
function zhMessage(msg, fallback) {
  const m = typeof msg === 'string' ? msg.trim() : '';
  return /[\u4e00-\u9fff]/.test(m) ? m : fallback;
}

// ── 长任务保活 ──────────────────────────────────────────────────────────────
// MV3 service worker 空闲约 30 秒会被浏览器回收；大文件夹下载一小时以上，
// 只靠进度消息不够（写盘/校验阶段可能长时间没有扩展 API 调用）。
// 两道保活：① 页面下载期间开长连接端口并周期 ping；② 后台只要有长任务
// 在跑，就每 20 秒主动调用一次扩展 API 重置空闲计时。任务结束即释放。
const keepAlivePorts = new Set();
let keepAliveTimer = null;
let activeLongJobs = 0;
function pokeServiceWorker() {
  try {
    if (chrome.runtime && typeof chrome.runtime.getPlatformInfo === 'function') {
      chrome.runtime.getPlatformInfo(() => { void (chrome.runtime && chrome.runtime.lastError); });
    }
  } catch (e) { /* ignore */ }
  try {
    if (chrome.storage && chrome.storage.local) {
      const r = chrome.storage.local.get('__bd_keepalive');
      if (r && typeof r.catch === 'function') r.catch(() => {});
    }
  } catch (e) { /* ignore */ }
}
function refreshKeepAlive() {
  const needed = keepAlivePorts.size > 0 || activeLongJobs > 0;
  if (needed && keepAliveTimer === null && typeof setInterval === 'function') {
    pokeServiceWorker();
    keepAliveTimer = setInterval(pokeServiceWorker, 20000);
  } else if (!needed && keepAliveTimer !== null) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}
function beginLongJob() { activeLongJobs++; refreshKeepAlive(); }
function endLongJob() { activeLongJobs = Math.max(0, activeLongJobs - 1); refreshKeepAlive(); }
function bgVersionInfo() {
  let version = '';
  try { version = chrome.runtime.getManifest().version || ''; } catch (e) { /* ignore */ }
  return { version, buildId: typeof BD_BUILD_ID === 'string' ? BD_BUILD_ID : '' };
}
if (chrome.runtime && chrome.runtime.onConnect &&
    typeof chrome.runtime.onConnect.addListener === 'function') {
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== 'bd-keepalive') return;
    if (!port.sender || port.sender.id !== chrome.runtime.id) {
      try { port.disconnect(); } catch (e) { /* ignore */ }
      return;
    }
    keepAlivePorts.add(port);
    refreshKeepAlive();
    try { port.postMessage({ type: 'hello', ...bgVersionInfo() }); } catch (e) { /* ignore */ }
    if (port.onMessage && typeof port.onMessage.addListener === 'function') {
      port.onMessage.addListener((msg) => {
        pokeServiceWorker();
        if (msg && msg.type === 'ping') {
          try { port.postMessage({ type: 'pong', ...bgVersionInfo() }); } catch (e) { /* ignore */ }
        }
      });
    }
    if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
      port.onDisconnect.addListener(() => {
        keepAlivePorts.delete(port);
        refreshKeepAlive();
      });
    }
  });
}

// ── 文件夹打包检查点（断点续传）────────────────────────────────────────────
// 每完成一个文件就把状态落到 chrome.storage.local：已完成条目清单、每个
// 条目的偏移/大小/CRC、安全截断偏移、已下载字节、目标文件名。后台被回收、
// 插件重载、浏览器重启后检查点仍在，再次下载同一文件夹只续剩余文件。
const CHECKPOINT_PREFIX = 'bd_folder_checkpoint_';
function checkpointKey(folderId) { return CHECKPOINT_PREFIX + folderId; }
async function loadCheckpoint(folderId) {
  try {
    if (!chrome.storage || !chrome.storage.local) return null;
    const r = await chrome.storage.local.get(checkpointKey(folderId));
    const cp = r && r[checkpointKey(folderId)];
    return (cp && typeof cp === 'object' && cp.folderId === folderId) ? cp : null;
  } catch (e) { return null; }
}
async function saveCheckpoint(cp) {
  cp.updatedAt = Date.now();
  if (!chrome.storage || !chrome.storage.local) return false;
  await chrome.storage.local.set({ [checkpointKey(cp.folderId)]: cp });
  return true;
}
async function deleteCheckpoint(folderId) {
  try {
    if (chrome.storage && chrome.storage.local) {
      await chrome.storage.local.remove(checkpointKey(folderId));
    }
  } catch (e) { /* ignore */ }
}
async function listCheckpoints() {
  try {
    if (!chrome.storage || !chrome.storage.local) return [];
    const all = await chrome.storage.local.get(null);
    return Object.keys(all || {})
      .filter((k) => k.startsWith(CHECKPOINT_PREFIX))
      .map((k) => all[k])
      .filter((cp) => cp && typeof cp === 'object' && cp.folderId)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch (e) { return []; }
}
function checkpointSummary(cp) {
  if (!cp) return null;
  return {
    folderId: cp.folderId, folderName: cp.folderName || '', zipName: cp.zipName || '',
    finalName: cp.finalName || '', partialName: cp.partialName || '',
    state: cp.state || 'packing', pathIndex: cp.pathIndex,
    subfolder: cp.subfolder || '', storageKind: cp.storageKind || 'fixed',
    totalFiles: cp.totalFiles || 0, completedCount: cp.completedCount || 0,
    successCount: cp.successCount || 0, downloadedBytes: cp.downloadedBytes || 0,
    safeOffset: cp.safeOffset || 0, updatedAt: cp.updatedAt || 0,
    displayFolder: cp.displayFolder || '',
  };
}

// ── 只接受 http/https，拒绝 javascript:/data:/file:/chrome: 等 ───────────────
function validateHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 8192) return null;
  let u;
  try { u = new URL(raw.trim()); } catch (e) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname) return null;
  return u;
}

function isDriveHost(hostname) {
  return /(^|\.)drive\.google\.com$/.test(hostname) ||
    /(^|\.)docs\.google\.com$/.test(hostname) ||
    /(^|\.)drive\.usercontent\.google\.com$/.test(hostname) ||
    /\.googleusercontent\.com$/.test(hostname);
}

// ── 从 Content-Disposition 解析真实文件名 ───────────────────────────────────
function fixLatin1Mojibake(str) {
  try {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 0xFF;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (e) {
    return str;
  }
}

function parseFilenameFromDisposition(cd, fallback) {
  if (!cd) return fallback;
  let m = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(cd);
  if (m) {
    try { return decodeURIComponent(m[1].replace(/^["']|["']$/g, '')); } catch (e) { /* ignore */ }
  }
  m = /filename="?([^";]+)"?/i.exec(cd);
  if (m) return fixLatin1Mojibake(m[1]);
  return fallback;
}

// ── 从 URL 路径取文件名（去掉查询串，解码，空段返回 ''）────────────────────
function basenameFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const parts = u.pathname.split('/').filter(Boolean);
    if (!parts.length) return '';
    let last = parts[parts.length - 1];
    try { last = decodeURIComponent(last); } catch (e) { /* 保留原样 */ }
    return last;
  } catch (e) {
    return '';
  }
}

const CONTENT_TYPE_EXT = {
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
  'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/wav': '.wav', 'audio/ogg': '.ogg',
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
  'image/svg+xml': '.svg', 'image/avif': '.avif',
  'application/pdf': '.pdf', 'application/zip': '.zip', 'application/x-zip-compressed': '.zip',
  'application/x-7z-compressed': '.7z', 'application/x-rar-compressed': '.rar',
  'application/gzip': '.gz', 'application/x-tar': '.tar',
  'application/json': '.json', 'text/csv': '.csv', 'text/plain': '.txt',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/octet-stream': '',
};

function extForContentType(contentType) {
  const base = String(contentType || '').toLowerCase().split(';')[0].trim();
  return CONTENT_TYPE_EXT[base] || '';
}

function hasKnownExtension(name) {
  return /\.[a-zA-Z0-9]{1,10}$/.test(name || '');
}

// 优先级：Content-Disposition > URL 最后一段 > 主机名兜底；
// URL 段无扩展名时按 Content-Type 补扩展名；全程不信任原始字符串，
// 返回值调用方仍需 sanitizeName。
function inferFilename({ disposition, finalUrl, contentType, fallbackBase }) {
  const fromCd = parseFilenameFromDisposition(disposition, '');
  if (fromCd) return fromCd;
  let base = basenameFromUrl(finalUrl);
  // 常见“下载接口”式路径：/download、/uc、/open、/files/123、/get?id=…，最后一段不是文件名
  if (base && !hasKnownExtension(base)) {
    const ext = extForContentType(contentType);
    if (/^(download|get|file|files|dl|uc|open|view)$/i.test(base)) {
      base = '';
    } else if (ext) {
      base += ext;
    }
  }
  if (base) return base;
  if (fallbackBase) return fallbackBase + extForContentType(contentType);
  const host = (() => { try { return new URL(finalUrl).hostname; } catch (e) { return 'download'; } })();
  return host + extForContentType(contentType);
}

function isHtmlContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  return ct.startsWith('text/html') || ct.startsWith('application/xhtml+xml');
}

// ── Drive“病毒扫描确认页”解析（仅 Drive 路径用）────────────────────────────
// 确认表单的 action 只接受 Drive 域名（相对路径按 drive.google.com 解析）：
// 绝对地址指向外站时直接丢弃，绝不带着用户 Cookie 去请求外站、更不把
// 外站返回的正文当文件写盘（A-01）。
function resolveConfirmUrl(actionUrl) {
  try {
    const u = new URL(actionUrl, 'https://drive.google.com');
    if (u.protocol !== 'https:') return null; // 只认 https，防降级带 Cookie 请求
    if (!isDriveHost(u.hostname)) return null;
    return u.href;
  } catch (e) {
    return null;
  }
}

function extractConfirmDownloadUrl(html) {
  if (!html) return null;
  let formMatch = /<form[^>]*id=["']download-form["'][^>]*action=["']([^"']+)["'][^>]*>([\s\S]*?)<\/form>/i.exec(html);
  if (!formMatch) {
    formMatch = /<form[^>]*action=["']([^"']*(?:drive\.usercontent\.google\.com|drive\.google\.com)[^"']*download[^"']*)["'][^>]*>([\s\S]*?)<\/form>/i.exec(html);
  }
  if (formMatch) {
    const actionUrl = formMatch[1];
    const formBody = formMatch[2];
    const params = new URLSearchParams();
    const inputRe = /<input\b[^>]*>/gi;
    let im;
    while ((im = inputRe.exec(formBody))) {
      const tag = im[0];
      const nameM = /\bname=["']([^"']+)["']/i.exec(tag);
      const valueM = /\bvalue=["']([^"']*)["']/i.exec(tag);
      if (nameM) params.set(nameM[1], valueM ? valueM[1] : '');
    }
    const base = resolveConfirmUrl(actionUrl);
    const qs = params.toString();
    if (base && qs) return `${base}?${qs}`;
    // action 指向外站：不直接返回，继续尝试下面的老结构链接兜底。
  }
  const linkMatch = /href="(\/uc\?export=download[^"]*confirm=[^"]*)"/i.exec(html);
  if (linkMatch) {
    return `https://drive.google.com${linkMatch[1].replace(/&amp;/g, '&')}`;
  }
  return null;
}

function looksLikeQuotaExceeded(html) {
  return /配额|quota|exceeded|超出|次数已达上限/i.test(html || '');
}

function sanitizeName(name) {
  const WINDOWS_RESERVED = new Set([
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
  ]);
  let cleaned = String(name)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, '')
    // 双向覆盖/零宽/不可见字符：防止 "report.pdf\u202Eexe" 这类文件名欺骗（A-03）
    .replace(/[\u200B-\u200D\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') cleaned = 'download';
  const dot = cleaned.lastIndexOf('.');
  const base = dot > 0 ? cleaned.slice(0, dot) : cleaned;
  if (WINDOWS_RESERVED.has(base.toUpperCase())) cleaned = '_' + cleaned;
  if (cleaned.length > 150) {
    const d2 = cleaned.lastIndexOf('.');
    const hasExt = d2 > 0 && cleaned.length - d2 <= 12;
    const ext = hasExt ? cleaned.slice(d2) : '';
    const b2 = hasExt ? cleaned.slice(0, d2) : cleaned;
    cleaned = b2.slice(0, 150 - ext.length) + ext;
  }
  return cleaned;
}

async function fileExists(dirHandle, name) {
  try {
    await dirHandle.getFileHandle(name);
    return true;
  } catch (e) {
    if (e && e.name === 'NotFoundError') return false;
    throw e;
  }
}

async function uniqueFileName(dirHandle, name) {
  if (!(await fileExists(dirHandle, name))) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let i = 1;
  while (await fileExists(dirHandle, `${base} (${i})${ext}`)) i++;
  return `${base} (${i})${ext}`;
}

function extractSafeExtension(name) {
  const m = /\.([a-zA-Z0-9]{1,8})$/.exec(name);
  return m ? '.' + m[1] : '';
}

async function createFileHandleSafely(dayDirHandle, desiredName, safeId) {
  try {
    const finalName = await uniqueFileName(dayDirHandle, desiredName);
    const fileHandle = await dayDirHandle.getFileHandle(finalName, { create: true });
    return { fileHandle, name: finalName, renamed: false };
  } catch (e) {
    const ext = extractSafeExtension(desiredName);
    const safeBase = `${safeId}${ext}`;
    const safeName = await uniqueFileName(dayDirHandle, safeBase);
    const fileHandle = await dayDirHandle.getFileHandle(safeName, { create: true });
    return { fileHandle, name: safeName, renamed: true };
  }
}

async function checkPermission(handle) {
  if (!handle) return 'no-handle';
  try {
    return await handle.queryPermission({ mode: 'readwrite' });
  } catch (e) {
    return 'no-handle';
  }
}

async function writeResponseToFolder(resp, handle, filename, safeId, opts) {
  opts = opts || {};
  const subfolder = typeof opts.subfolder === 'string' ? opts.subfolder : getTodayDateStr();
  const totalBytes = resp.headers ? parseContentLength(resp.headers) : null;
  let writable;
  let attemptedName = filename;
  let bytesWritten = 0;
  try {
    const dayDirHandle = subfolder
      ? await handle.getDirectoryHandle(subfolder, { create: true })
      : handle;
    const created = await createFileHandleSafely(dayDirHandle, filename, safeId);
    attemptedName = created.name;
    writable = await created.fileHandle.createWritable();
    if (resp.body) {
      const reader = resp.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytesWritten += value.byteLength;
        await writable.write(value);
        if (opts.onBytes) opts.onBytes(bytesWritten, totalBytes);
      }
    } else {
      const buf = await resp.arrayBuffer();
      bytesWritten = buf.byteLength;
      await writable.write(buf);
      if (opts.onBytes) opts.onBytes(bytesWritten, totalBytes);
    }
    await writable.close();
    if (opts.onBytes) opts.onBytes(bytesWritten, totalBytes, true);
    return {
      success: true, filename: attemptedName,
      folder: subfolder ? `${handle.name}/${subfolder}` : handle.name,
      renamed: created.renamed,
      originalName: created.renamed ? filename : undefined,
      sizeBytes: bytesWritten,
    };
  } catch (e) {
    try { if (writable) await writable.abort(); } catch (e2) { /* ignore */ }
    return {
      success: false, error: 'WRITE_FAILED',
      message: `写入失败（文件名: ${attemptedName}），请确认保存文件夹可写、磁盘空间足够后重试`,
    };
  }
}

// ── 浏览器下载兜底：不读响应体，只把 URL 交给浏览器 ─────────────────────────
// filename 为 undefined 时由浏览器按服务器建议命名（会落在下载根目录，
// 不进日期子文件夹）；能推断出文件名时一律带上日期子文件夹。
// sizeBytes 由调用方从响应头里取到后传进来（浏览器下载本身不等它写完，
// 所以这里只透传，不另外等下载完成再查）。
function downloadViaBrowser(url, filename, sizeBytes) {
  return new Promise((resolve) => {
    try {
      const opts = { url, saveAs: false, conflictAction: 'uniquify' };
      if (filename) opts.filename = filename;
      chrome.downloads.download(opts, (downloadId) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: 'BROWSER_DOWNLOAD_FAILED', message: chrome.runtime.lastError.message || '浏览器下载启动失败' });
          return;
        }
        resolve({ success: true, via: 'browser', downloadId, filename: filename || undefined, sizeBytes: (typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes >= 0) ? sizeBytes : null });
      });
    } catch (e) {
      resolve({ success: false, error: 'BROWSER_DOWNLOAD_FAILED', message: zhMessage(e.message, '浏览器下载启动失败，请重试') });
    }
  });
}

// 只读响应头推断文件名与大小，不下载正文：拿到头就取消 body。
// Content-Length 不是每个服务器都给，给了也可能是分块传输后的近似值，
// 所以返回的 sizeBytes 只作“下载前预估”，真正写盘的大小以后台实际写盘字节为准。
function parseContentLength(headers) {
  const raw = headers.get('content-length');
  if (raw === null || raw === undefined) return null;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) return null;
  return Math.floor(n);
}

async function probeFileInfo(url, timeoutMs) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs || 10000) : null;
  try {
    const resp = await fetch(url, { credentials: 'include', signal: ctrl ? ctrl.signal : undefined });
    const ct = resp.headers.get('content-type') || '';
    const cd = resp.headers.get('content-disposition');
    const name = inferFilename({ disposition: cd, finalUrl: resp.url || url, contentType: ct, fallbackBase: '' });
    const sizeBytes = parseContentLength(resp.headers);
    try { resp.body && resp.body.cancel(); } catch (e) { /* ignore */ }
    if (!resp.ok || isHtmlContentType(ct)) return null;
    return { name: sanitizeName(name), sizeBytes };
  } catch (e) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probeFilename(url, timeoutMs) {
  const info = await probeFileInfo(url, timeoutMs);
  return info ? info.name : null;
}

function openTab(url) {
  try { chrome.tabs.create({ url }); } catch (e) { /* ignore */ }
}

// ── 打开下载文件夹（确认稿改动 1）───────────────────────────────────────────
// 浏览器下载的文件：用 chrome.downloads.show(downloadId) 打开文件夹并定位到该文件。
// 先经 chrome.downloads.search 核实该 id 确实存在，避免拿任意数字去探其它下载记录。
// 固定文件夹模式的文件：Chrome 不提供“打开任意文件夹”的接口，只能打开浏览器
// 默认下载文件夹（chrome.downloads.showDefaultFolder）。如果用户的固定文件夹
// 本来就是默认下载文件夹，结果就是对的；否则打开的是默认文件夹，页面侧会用
// 气泡把本次真正的保存位置报出来，不让用户以为打开的就是它。
async function openDownloadFolder(downloadId) {
  const id = (typeof downloadId === 'number' && Number.isInteger(downloadId) && downloadId >= 0) ? downloadId : null;
  if (id !== null && chrome.downloads && typeof chrome.downloads.search === 'function' && typeof chrome.downloads.show === 'function') {
    let items = [];
    try {
      items = await new Promise((resolve) => {
        try {
          chrome.downloads.search({ id }, (res) => {
            if (chrome.runtime.lastError) resolve([]);
            else resolve(Array.isArray(res) ? res : []);
          });
        } catch (e) { resolve([]); }
      });
    } catch (e) { items = []; }
    if (items.some((d) => d && d.id === id)) {
      try {
        chrome.downloads.show(id);
        return { success: true, via: 'show' };
      } catch (e) { /* 定位失败时继续走默认文件夹兜底 */ }
    }
  }
  try {
    if (chrome.downloads && typeof chrome.downloads.showDefaultFolder === 'function') {
      chrome.downloads.showDefaultFolder();
      return { success: true, via: 'default-folder' };
    }
  } catch (e) {
    return { success: false, error: 'SHOW_FAILED', message: zhMessage(e.message, '打开下载文件夹失败') };
  }
  return { success: false, error: 'NO_SHOW_API', message: '当前浏览器不支持打开下载文件夹' };
}

// ── 更新检查（GitHub Releases，照搬提醒助手的成熟模式）───────────────
// 只请求公开的 Release 信息，不发送任何下载链接或个人信息；
// 返回的字段经过白名单与长度校验。自动检查与手动检查的规则见 app.js。
// 仓库尚未建立：404 当作“还没有 Release”处理，不报错弹窗。
// 不硬编码任何认证 Token（是否加 Token 由用户决定）。
const UPDATE_REPO_OWNER = 'bstbuku-ship-it';
const UPDATE_REPO_NAME = 'batch-downloader';
const UPDATE_API_URL = `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/latest`;
const UPDATE_RELEASES_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases`;
const CACHE_KEY = 'bd_update_cache';
const RATELIMIT_KEY = 'bd_update_ratelimit_until';
const CACHE_TTL_MS = 6 * 3600 * 1000; // 6 小时
const FORCE_THROTTLE_MS = 10000; // 手动检查至少间隔 10 秒
const MAX_BACKOFF_MS = 3600 * 1000; // 限流退避最多 1 小时
const MAX_TAG_LEN = 100;
const MAX_NAME_LEN = 500;
const MAX_BODY_LEN = 20000;
const MAX_URL_LEN = 2048;

let lastForceAt = 0;

// "v1.0" / "1.0" / "v1.2.3" -> [1,0,0] / [1,2,3]；非法返回 null。
// 每段最多 9 位数字，锚定整串匹配，避免 "1.0abc"、"1.0.1.2" 被当成合法版本号。
function parseVersion(tag) {
  if (typeof tag !== 'string') return null;
  const m = tag.trim().replace(/^v/i, '').match(/^(\d{1,9})\.(\d{1,9})(?:\.(\d{1,9}))?$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

// 发布页链接只接受本仓库的 releases 地址，其余一律用固定 Releases 首页兜底。
// 仓库名大小写以 GitHub 实际返回为准，这里按小写比较，避免大小写差异误判。
function safeReleaseUrl(raw) {
  try {
    const u = new URL(raw);
    const prefix = `/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/`.toLowerCase();
    if (u.origin === 'https://github.com' && u.pathname.toLowerCase().startsWith(prefix)) {
      return u.href.slice(0, MAX_URL_LEN);
    }
  } catch (_) { /* 不是合法 URL，用兜底 */ }
  return UPDATE_RELEASES_URL;
}

function sanitizeRelease(data) {
  if (!data || typeof data !== 'object') return null;
  // 接受 GitHub API 的 tag_name，也接受已缓存过的 tag（本函数对缓存再校验时是幂等的）。
  const rawTag = typeof data.tag_name === 'string' ? data.tag_name : (typeof data.tag === 'string' ? data.tag : null);
  if (!rawTag || !parseVersion(rawTag)) return null;
  const tag = rawTag.slice(0, MAX_TAG_LEN);
  const name = typeof data.name === 'string' ? data.name.slice(0, MAX_NAME_LEN) : tag;
  const body = typeof data.body === 'string' ? data.body.slice(0, MAX_BODY_LEN) : '';
  return { tag, name, body, html_url: safeReleaseUrl(data.html_url) };
}

function rateLimitErrorMessage(status, data, headers) {
  const msg = data && typeof data.message === 'string' ? data.message.slice(0, 200) : '';
  let resetMs = 0;
  const reset = headers.get('x-ratelimit-reset');
  if (reset && Number.isFinite(Number(reset))) resetMs = Number(reset) * 1000;
  const retryAfter = headers.get('retry-after');
  if (!resetMs && retryAfter && Number.isFinite(Number(retryAfter))) resetMs = Date.now() + Number(retryAfter) * 1000;
  const until = resetMs ? Math.min(resetMs, Date.now() + MAX_BACKOFF_MS) : Date.now() + 60000;
  const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60000));
  return { until, text: `GitHub 返回 ${status}（API 调用次数已用完，约 ${minutes} 分钟后恢复${msg ? `：${msg}` : ''}）` };
}

async function checkRelease(force) {
  const now = Date.now();
  const cachedRaw = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
  // 缓存也要重新校验：存储里的记录可能被损坏或篡改，不能直接信任上次存的形状。
  const cached = cachedRaw && cachedRaw.release && typeof cachedRaw.checkedAt === 'number'
    ? { release: sanitizeRelease(cachedRaw.release), checkedAt: cachedRaw.checkedAt }
    : null;
  const rateLimitUntil = Number((await chrome.storage.local.get(RATELIMIT_KEY))[RATELIMIT_KEY]) || 0;

  if (force && now - lastForceAt < FORCE_THROTTLE_MS && cached && cached.release) {
    return cached.release; // 10 秒节流：直接用缓存，不再发请求
  }
  if (!force && cached && cached.release && now - cached.checkedAt < CACHE_TTL_MS) {
    return cached.release; // 6 小时缓存
  }
  if (rateLimitUntil > now) {
    if (cached && cached.release) return cached.release; // 退避期内用缓存，不再发请求
    throw new Error(`GitHub API 调用次数已用完，约 ${Math.max(1, Math.ceil((rateLimitUntil - now) / 60000))} 分钟后恢复`);
  }

  if (force) lastForceAt = now;

  let res;
  try {
    // 15 秒超时：请求挂起时不让扩展页面的查询永远等不到回复（页面侧另有 20 秒超时兜底）。
    const timeoutSignal = (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
      ? AbortSignal.timeout(15000)
      : undefined;
    res = await fetch(UPDATE_API_URL, {
      signal: timeoutSignal,
      headers: {
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'batch-downloader-update-check'
      }
    });
  } catch (err) {
    throw new Error('无法连接 GitHub，请检查网络后重试');
  }

  if (res.status === 404) {
    await chrome.storage.local.remove(RATELIMIT_KEY);
    return null; // 还没有任何 Release（仓库未建或未发布）
  }
  if (res.status === 403 || res.status === 429) {
    let data = null;
    try { data = await res.json(); } catch (_) { /* 只有状态码也够用 */ }
    const info = rateLimitErrorMessage(res.status, data, res.headers);
    await chrome.storage.local.set({ [RATELIMIT_KEY]: info.until });
    throw new Error(info.text);
  }
  if (!res.ok) {
    throw new Error(`GitHub 返回 ${res.status}`);
  }

  await chrome.storage.local.remove(RATELIMIT_KEY);
  let data;
  try { data = await res.json(); } catch (_) { return null; }
  const release = sanitizeRelease(data);
  if (release) {
    await chrome.storage.local.set({ [CACHE_KEY]: { release, checkedAt: Date.now() } });
  }
  return release;
}

// ── Drive 文件夹整包下载（v1.1.0）────────────────────────────────────────────
// 只支持 Google Drive 文件夹链接。做法：用 embeddedfolderview 递归读清单，
// 再逐个文件下载、自己流式打成一个 zip（store-only + ZIP64）。
// 不用 Drive 官方文件夹打包接口：官方打包在文件过大时会拆成多个压缩包，
// 这里总大小再大也只出一个 zip，用户不用手动合并。
// 保存方式沿用原有三种（固定文件夹 / 浏览器下载 / 自动），日期子文件夹、
// 暂停、失败重试、打开文件夹都走原有逻辑；文件夹内每个文件遇到确认页
// 同样自动跳过（复用 extractConfirmDownloadUrl，action 域名限制 A-01 不变），
// 跳不过计入失败清单，不逐个开新分页。

const DRIVE_ID_RE = /^[a-zA-Z0-9_-]{10,128}$/;
const RESOURCEKEY_RE = /^[a-zA-Z0-9_-]{1,128}$/;
function validDriveId(id) { return typeof id === 'string' && DRIVE_ID_RE.test(id); }
function validResourceKey(rk) {
  return rk === null || rk === undefined || rk === '' ||
    (typeof rk === 'string' && RESOURCEKEY_RE.test(rk));
}
function folderError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function safeCodePoint(n) {
  if (!Number.isFinite(n) || n < 0 || n > 0x10FFFF || (n >= 0xD800 && n <= 0xDFFF)) return '';
  try { return String.fromCodePoint(n); } catch (e) { return ''; }
}
// 解 HTML 实体（文件名里常见 &amp; &#39; 等）；&amp; 最后解，避免二次解码。
function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

// 把 embeddedfolderview 里一条锚点分类成普通文件 / 子文件夹 / Google 原生文档。
// 只认 drive.google.com 与 docs.google.com，其它域名一律丢弃，
// 清单里的链接不会把请求带去外站。
function classifyDriveEntry(href, name) {
  let u;
  try { u = new URL(href, 'https://drive.google.com'); } catch (e) { return null; }
  const rk = u.searchParams.get('resourcekey');
  const resourcekey = (rk && validResourceKey(rk)) ? rk : null;
  let m;
  if (/(^|\.)drive\.google\.com$/.test(u.hostname)) {
    m = /\/drive\/(?:u\/\d+\/)?folders\/([a-zA-Z0-9_-]{10,128})/.exec(u.pathname);
    if (m) return { kind: 'folder', id: m[1], name, resourcekey };
    m = /\/file\/d\/([a-zA-Z0-9_-]{10,128})/.exec(u.pathname);
    if (m) return { kind: 'file', id: m[1], name, resourcekey };
    if (/^\/(open|uc)$/.test(u.pathname)) {
      const id = u.searchParams.get('id');
      if (validDriveId(id)) return { kind: 'file', id, name, resourcekey };
    }
    return null;
  }
  if (/(^|\.)docs\.google\.com$/.test(u.hostname)) {
    m = /^\/([a-z]+)\/d\/([a-zA-Z0-9_-]{10,128})/.exec(u.pathname);
    if (m) return { kind: 'doc', docKind: m[1], id: m[2], name, resourcekey };
  }
  return null;
}

// 解析 embeddedfolderview 页面：flip-entry 条目 = 锚点 href + flip-entry-title 名称。
function parseEmbeddedFolder(html) {
  const entries = [];
  const seen = new Set();
  const aRe = /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = aRe.exec(html))) {
    const t = /class=["'][^"']*flip-entry-title[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(m[2]) ||
      /flip-entry-title[^>]*>([\s\S]*?)<\//i.exec(m[2]);
    if (!t) continue;
    const name = decodeHtmlEntities(t[1].replace(/<[^>]*>/g, '')).trim();
    const entry = classifyDriveEntry(decodeHtmlEntities(m[1]), name);
    if (!entry) continue;
    const key = entry.kind + ':' + entry.id;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }
  let title = null;
  const tm = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (tm) {
    title = decodeHtmlEntities(tm[1].replace(/<[^>]*>/g, '')).trim()
      .replace(/\s*-\s*Google (Drive|云端硬盘|雲端硬碟)\s*$/i, '').trim() || null;
    if (title && /^(Google Drive|Google 云端硬盘|Google 雲端硬碟)$/i.test(title)) title = null;
  }
  return { entries, title };
}

// 读响应文本并设上限：清单页/确认页都不该是几十 MB，超限截断后按结构变化处理，
// 不让异常页面把内存吃光。
async function readTextCapped(resp, capBytes) {
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > capBytes) {
          try { await reader.cancel(); } catch (e) { /* ignore */ }
          throw folderError('TOO_LARGE', '页面内容过大，已停止读取（没有静默截断）');
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock && reader.releaseLock(); } catch (e) { /* ignore */ }
    }
    const buf = new Uint8Array(chunks.reduce((a, c) => a + c.byteLength, 0));
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    return new TextDecoder('utf-8').decode(buf);
  }
  const text = await resp.text().catch(() => '');
  if (text.length > capBytes) {
    throw folderError('TOO_LARGE', '页面内容过大，已停止读取（没有静默截断）');
  }
  return text;
}

// 0 条目时区分：空文件夹 / 需登录 / 无权限 / 不存在 / 结构变化。
function classifyEmptyFolderPage(html, title) {
  if (/accounts\.google\.com|ServiceLogin|Sign in to continue|请登录|需要登录/i.test(html)) {
    return folderError('NEED_LOGIN', '需要登录 Google 账号才能读取这个文件夹，请先在浏览器里登录后重试');
  }
  if (/You need access|Request access|需要访问权限|请求访问|没有访问权限/i.test(html)) {
    return folderError('NO_ACCESS', '没有权限读取这个文件夹（链接可能没有开放访问，或需要用有权限的账号登录）');
  }
  if (!title && /does not exist|not found|不存在|找不到/i.test(html)) {
    return folderError('NOT_FOUND', '文件夹不存在或链接已失效');
  }
  if (/flip-entr|embeddedfolderview/i.test(html) || title) return null; // 空文件夹
  return folderError('STRUCTURE_CHANGED', '读不懂这个文件夹页面（Drive 页面结构可能已变化），请稍后重试');
}

async function fetchFolderPage(id, resourcekey) {
  const qs = new URLSearchParams({ id });
  if (resourcekey) qs.set('resourcekey', resourcekey);
  const url = `https://drive.google.com/embeddedfolderview?${qs.toString()}`;
  let resp;
  try {
    resp = await fetch(url, { credentials: 'include' });
  } catch (e) {
    throw folderError('FETCH_FAILED', zhMessage(e.message, '读取文件夹失败，请检查网络和登录状态后重试'));
  }
  if (/accounts\.google\.com/.test(resp.url || '')) {
    throw folderError('NEED_LOGIN', '需要登录 Google 账号才能读取这个文件夹，请先在浏览器里登录后重试');
  }
  if (resp.status === 401 || resp.status === 403) {
    throw folderError('NO_ACCESS', '没有权限读取这个文件夹（可能需要登录，或链接没有开放访问）');
  }
  if (resp.status === 404) throw folderError('NOT_FOUND', '文件夹不存在或链接已失效');
  if (!resp.ok) throw folderError('HTTP_' + resp.status, `读取文件夹失败：服务器返回 HTTP ${resp.status}`);
  const html = await readTextCapped(resp, 16 * 1024 * 1024);
  const { entries, title } = parseEmbeddedFolder(html);
  if (entries.length === 0) {
    const err = classifyEmptyFolderPage(html, title);
    if (err) throw err;
  }
  return { entries, title };
}

// 递归读取整个文件夹。去重、防循环（visited folder id）；深度/文件数/子文件夹数
// 都有安全上限，超限明确报错、绝不静默截断冒充全部。子文件夹读失败时记入
// listErrors 并继续读其余部分，最后如实汇报；根文件夹读失败直接抛错。
const FOLDER_LIMITS = { maxDepth: 20, maxFiles: 5000, maxFolders: 1000 };
async function listDriveFolderTree(rootId, resourcekey, opts) {
  opts = opts || {};
  const limits = { ...FOLDER_LIMITS, ...(opts.limits || {}) };
  const state = {
    visited: new Set(), files: [], dirs: [], folderCount: 0,
    listErrors: [], skippedCycles: 0, rootName: null,
  };
  async function walk(id, rk, relSegs, depth, isRoot) {
    if (opts.shouldAbort && opts.shouldAbort()) throw folderError('PAUSED', '已暂停');
    if (depth > limits.maxDepth) {
      throw folderError('LIMIT_DEPTH', `文件夹层级超过 ${limits.maxDepth} 层，已停止读取（没有静默截断，请分开下载子文件夹）`);
    }
    if (state.visited.has(id)) { state.skippedCycles++; return; }
    state.visited.add(id);
    let page;
    try {
      page = await fetchFolderPage(id, rk);
    } catch (e) {
      if (isRoot || (e && e.code === 'PAUSED')) throw e;
      state.listErrors.push({ path: relSegs.join('/'), message: zhMessage(e.message, '子文件夹读取失败') });
      return;
    }
    if (isRoot) {
      state.rootName = page.title;
    } else {
      state.folderCount++;
      if (state.folderCount > limits.maxFolders) {
        throw folderError('LIMIT_FOLDERS', `子文件夹超过 ${limits.maxFolders} 个，已停止读取（没有静默截断，请分开下载）`);
      }
    }
    if (opts.onProgress) {
      opts.onProgress({ phase: 'listing', foldersRead: state.visited.size, filesFound: state.files.length });
    }
    for (const entry of page.entries) {
      if (entry.kind === 'folder') {
        const childSegs = [...relSegs, entry.name || '未命名文件夹'];
        state.dirs.push(childSegs);
        await walk(entry.id, entry.resourcekey, childSegs, depth + 1, false);
      } else {
        state.files.push({ ...entry, relDirSegs: relSegs });
        if (state.files.length > limits.maxFiles) {
          throw folderError('LIMIT_FILES', `文件夹里文件超过 ${limits.maxFiles} 个，已停止读取（没有静默截断，请分开下载子文件夹）`);
        }
      }
    }
  }
  await walk(rootId, resourcekey, [], 0, true);
  return {
    rootId, resourcekey: resourcekey || null,
    name: state.rootName || 'Drive 文件夹',
    files: state.files, dirs: state.dirs,
    subfolderCount: state.dirs.length,
    listErrors: state.listErrors, skippedCycles: state.skippedCycles,
  };
}

// 刚读过的清单短 TTL 缓存：粘贴时读一次，点下载时复用，不重复读。
const folderTreeCache = new Map();
const FOLDER_CACHE_TTL_MS = 5 * 60 * 1000;
async function getFolderTree(id, resourcekey, opts) {
  const key = id + '|' + (resourcekey || '');
  const hit = folderTreeCache.get(key);
  if (hit && Date.now() - hit.at < FOLDER_CACHE_TTL_MS && !(opts && opts.force)) {
    return { ...hit.tree, cached: true };
  }
  const tree = await listDriveFolderTree(id, resourcekey, opts);
  folderTreeCache.set(key, { at: Date.now(), tree });
  while (folderTreeCache.size > 4) {
    folderTreeCache.delete(folderTreeCache.keys().next().value);
  }
  return tree;
}

const DOC_EXPORT = {
  document: { format: 'docx', ext: '.docx' },
  spreadsheets: { format: 'xlsx', ext: '.xlsx' },
  presentation: { format: 'pptx', ext: '.pptx' },
  drawings: { format: 'png', ext: '.png' },
};

function folderTreeSummary(tree) {
  const unsupportedCount = tree.files.filter(
    (f) => f.kind === 'doc' && !DOC_EXPORT[f.docKind]).length;
  return {
    success: true, folderId: tree.rootId, name: tree.name,
    fileCount: tree.files.length, subfolderCount: tree.subfolderCount,
    unsupportedCount, listErrors: tree.listErrors,
    skippedCycles: tree.skippedCycles, cached: !!tree.cached,
  };
}

async function handleListDriveFolder(message) {
  if (!validDriveId(message.folderId) || !validResourceKey(message.resourcekey || null)) {
    return { success: false, error: 'INVALID_FOLDER', message: 'Drive 文件夹链接不合法' };
  }
  try {
    const tree = await getFolderTree(message.folderId, message.resourcekey || null, {});
    return folderTreeSummary(tree);
  } catch (e) {
    return { success: false, error: e.code || 'LIST_FAILED', message: zhMessage(e.message, '读取文件夹失败') };
  }
}

// ── 流式 ZIP 写入（store-only，不压缩：以视频为主，压了也省不了多少）──────
// 自己实现 CRC32 增量、data descriptor、ZIP64：单个文件 >4GB、总偏移 >4GB
// 都正确，总大小再大也只出一个 zip，不分包。无第三方依赖、不加载远程代码。
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32Update(crc, chunk) {
  let c = crc >>> 0;
  for (let i = 0; i < chunk.length; i++) c = CRC32_TABLE[(c ^ chunk[i]) & 0xFF] ^ (c >>> 8);
  return c >>> 0;
}
function crc32Of(chunk) { return (crc32Update(0xFFFFFFFF, chunk) ^ 0xFFFFFFFF) >>> 0; }

function zipDosDateTime(d) {
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  return { time, date };
}

// 本地头：文件大小下载前不知道，一律用 ZIP64 扩展字段 + data descriptor，
// 实际 CRC/大小写在数据后面的 descriptor 里（8 字节大小，>4GB 也对）。
function zipLocalHeader(nameBytes, isDir, dos) {
  const extraLen = isDir ? 0 : 20;
  const buf = new Uint8Array(30 + nameBytes.length + extraLen);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, isDir ? 20 : 45, true); // version needed (45 = ZIP64)
  v.setUint16(6, 0x0800 | (isDir ? 0 : 0x0008), true); // UTF-8 名 + data descriptor
  v.setUint16(8, 0, true); // method 0 = store
  v.setUint16(10, dos.time, true);
  v.setUint16(12, dos.date, true);
  v.setUint32(14, 0, true); // crc（descriptor 里）
  v.setUint32(18, isDir ? 0 : 0xFFFFFFFF, true);
  v.setUint32(22, isDir ? 0 : 0xFFFFFFFF, true);
  v.setUint16(26, nameBytes.length, true);
  v.setUint16(28, extraLen, true);
  buf.set(nameBytes, 30);
  if (!isDir) {
    const o = 30 + nameBytes.length;
    v.setUint16(o, 0x0001, true);
    v.setUint16(o + 2, 16, true);
    v.setBigUint64(o + 4, 0n, true);
    v.setBigUint64(o + 12, 0n, true);
  }
  return buf;
}

function zipDataDescriptor(crc, size) {
  const buf = new Uint8Array(24);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 0x08074b50, true);
  v.setUint32(4, crc >>> 0, true);
  v.setBigUint64(8, BigInt(size), true);
  v.setBigUint64(16, BigInt(size), true);
  return buf;
}

function zipCentralHeader(entry) {
  const nameBytes = entry.nameBytes;
  const compSize = typeof entry.compSize === 'number' ? entry.compSize : entry.size;
  const sizeSat = entry.size >= 0xFFFFFFFF || compSize >= 0xFFFFFFFF;
  const offSat = entry.offset >= 0xFFFFFFFF;
  const need64 = [];
  if (sizeSat) need64.push(entry.size, compSize);
  if (offSat) need64.push(entry.offset);
  const extraLen = need64.length ? 4 + need64.length * 8 : 0;
  const buf = new Uint8Array(46 + nameBytes.length + extraLen);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 0x02014b50, true);
  v.setUint16(4, (3 << 8) | 45, true); // made by: Unix, ZIP64
  v.setUint16(6, entry.isDir ? 20 : 45, true);
  v.setUint16(8, 0x0800 | (entry.isDir ? 0 : 0x0008), true);
  v.setUint16(10, entry.method || 0, true);
  v.setUint16(12, entry.dos.time, true);
  v.setUint16(14, entry.dos.date, true);
  v.setUint32(16, entry.crc >>> 0, true);
  v.setUint32(20, sizeSat ? 0xFFFFFFFF : compSize, true);
  v.setUint32(24, sizeSat ? 0xFFFFFFFF : entry.size, true);
  v.setUint16(28, nameBytes.length, true);
  v.setUint16(30, extraLen, true);
  v.setUint32(38, entry.isDir ? (((0o40775 << 16) | 0x10) >>> 0) : ((0o100644 << 16) >>> 0), true);
  v.setUint32(42, offSat ? 0xFFFFFFFF : entry.offset, true);
  buf.set(nameBytes, 46);
  if (extraLen) {
    let o = 46 + nameBytes.length;
    v.setUint16(o, 0x0001, true);
    v.setUint16(o + 2, need64.length * 8, true);
    o += 4;
    for (const n of need64) { v.setBigUint64(o, BigInt(n), true); o += 8; }
  }
  return buf;
}

function zipEndRecords(count, cdSize, cdOffset) {
  const need64 = count >= 0xFFFF || cdSize >= 0xFFFFFFFF || cdOffset >= 0xFFFFFFFF;
  const parts = [];
  if (need64) {
    const z = new Uint8Array(56);
    const v = new DataView(z.buffer);
    v.setUint32(0, 0x06064b50, true);
    v.setBigUint64(4, 44n, true);
    v.setUint16(12, (3 << 8) | 45, true);
    v.setUint16(14, 45, true);
    v.setBigUint64(24, BigInt(count), true);
    v.setBigUint64(32, BigInt(count), true);
    v.setBigUint64(40, BigInt(cdSize), true);
    v.setBigUint64(48, BigInt(cdOffset), true);
    parts.push(z);
    const loc = new Uint8Array(20);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x07064b50, true);
    lv.setBigUint64(8, BigInt(cdOffset + cdSize), true);
    lv.setUint32(16, 1, true);
    parts.push(loc);
  }
  const e = new Uint8Array(22);
  const ev = new DataView(e.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, need64 ? 0xFFFF : count, true);
  ev.setUint16(10, need64 ? 0xFFFF : count, true);
  ev.setUint32(12, need64 ? 0xFFFFFFFF : cdSize, true);
  ev.setUint32(16, need64 ? 0xFFFFFFFF : cdOffset, true);
  parts.push(e);
  return parts;
}

// 条目序列化进检查点 / 从检查点恢复（nameBytes 不存，恢复时按 name 重编码）。
function serializeZipEntry(e) {
  return {
    name: e.name || new TextDecoder().decode(e.nameBytes),
    isDir: !!e.isDir, crc: e.crc >>> 0, size: e.size,
    compSize: typeof e.compSize === 'number' ? e.compSize : e.size,
    offset: e.offset, method: e.method || 0,
    dosTime: e.dos ? e.dos.time : 0, dosDate: e.dos ? e.dos.date : 0,
  };
}
function deserializeZipEntry(s) {
  const name = String(s.name || '');
  return {
    name, nameBytes: new TextEncoder().encode(name),
    isDir: !!s.isDir, crc: (s.crc || 0) >>> 0, size: s.size || 0,
    compSize: typeof s.compSize === 'number' ? s.compSize : (s.size || 0),
    offset: s.offset || 0, method: s.method || 0,
    dos: { time: s.dosTime || 0, date: s.dosDate || 0 },
  };
}

class ZipWriter {
  // resume: { entries:[已完成条目], offset:安全截断偏移 } 断点续传时传入，
  // writable 已 seek/truncate 到 offset，后续条目接着写，封包时中央目录
  // 包含续传前后的全部条目。
  constructor(writable, resume) {
    this.writable = writable;
    this.offset = resume && typeof resume.offset === 'number' ? resume.offset : 0;
    this.entries = resume && Array.isArray(resume.entries)
      ? resume.entries.map(deserializeZipEntry) : [];
  }
  async writeRaw(u8) {
    await this.writable.write(u8);
    this.offset += u8.byteLength;
  }
  async addDirectory(path) {
    const name = path.endsWith('/') ? path : path + '/';
    const nameBytes = new TextEncoder().encode(name);
    const dos = zipDosDateTime(new Date());
    const entry = { name, nameBytes, isDir: true, crc: 0, size: 0, offset: this.offset, dos, method: 0 };
    await this.writeRaw(zipLocalHeader(nameBytes, true, dos));
    this.entries.push(entry);
    return entry;
  }
  // chunks: 异步可迭代的 Uint8Array。失败时错误带 entryStart，调用方回滚到
  // 条目起点，半截条目不留在 zip 里，其余文件继续打包。
  async addFile(path, chunks, opts) {
    opts = opts || {};
    const nameBytes = new TextEncoder().encode(path);
    const entryStart = this.offset;
    const dos = zipDosDateTime(new Date());
    const entry = { name: path, nameBytes, isDir: false, crc: 0, size: 0, offset: entryStart, dos, method: 0 };
    try {
      await this.writeRaw(zipLocalHeader(nameBytes, false, dos));
      let crc = 0xFFFFFFFF;
      let size = 0;
      for await (const chunk of chunks) {
        if (opts.shouldAbort && opts.shouldAbort()) throw folderError('PAUSED', '已暂停');
        const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        if (u8.byteLength === 0) continue;
        crc = crc32Update(crc, u8);
        size += u8.byteLength;
        await this.writeRaw(u8);
        if (opts.onChunk) opts.onChunk(size);
      }
      entry.crc = (crc ^ 0xFFFFFFFF) >>> 0;
      entry.size = size;
      await this.writeRaw(zipDataDescriptor(entry.crc, size));
    } catch (e) {
      e.entryStart = entryStart;
      throw e;
    }
    this.entries.push(entry);
    return entry;
  }
  async rollbackTo(offset) {
    await this.writable.seek(offset);
    await this.writable.truncate(offset);
    this.offset = offset;
  }
  async finish() {
    const cdOffset = this.offset;
    for (const entry of this.entries) await this.writeRaw(zipCentralHeader(entry));
    const cdSize = this.offset - cdOffset;
    for (const part of zipEndRecords(this.entries.length, cdSize, cdOffset)) {
      await this.writeRaw(part);
    }
    return this.offset;
  }
}

// zip 内路径计划：“主文件夹名/子文件夹/.../文件”，结构原样；空文件夹保留
// 目录项；同目录重名自动加 (1)(2)（大小写不敏感地判重，兼容 Windows/macOS）；
// 每段路径净化（防 ../、绝对路径、盘符、Windows 保留名、控制/双向字符）。
function sanitizePathSegment(seg) { return sanitizeName(String(seg || '')); }
function buildZipPlan(tree) {
  const rootSeg = sanitizePathSegment(tree.name || 'Drive 文件夹');
  const used = new Set();
  const dirPaths = [];
  const seenDir = new Set();
  function claimDir(segs) {
    const path = [rootSeg, ...segs.map(sanitizePathSegment)].join('/');
    const key = path.toLowerCase();
    if (!seenDir.has(key)) {
      seenDir.add(key);
      dirPaths.push(path + '/');
      used.add(key);
    }
    return path;
  }
  claimDir([]);
  for (const segs of tree.dirs) claimDir(segs);
  const items = [];
  for (const f of tree.files) {
    const dirPath = claimDir(f.relDirSegs || []);
    let rawName = f.name || '未命名文件';
    let unsupported = null;
    if (f.kind === 'doc') {
      const ex = DOC_EXPORT[f.docKind];
      if (!ex) unsupported = `不支持导出这种 Google 文档（${f.docKind || '未知类型'}）`;
      else if (!rawName.toLowerCase().endsWith(ex.ext)) rawName += ex.ext;
    }
    let fileSeg = sanitizePathSegment(rawName);
    let path = dirPath + '/' + fileSeg;
    if (used.has(path.toLowerCase())) {
      const dot = fileSeg.lastIndexOf('.');
      const base = dot > 0 ? fileSeg.slice(0, dot) : fileSeg;
      const ext = dot > 0 ? fileSeg.slice(dot) : '';
      let i = 1;
      while (used.has((dirPath + '/' + base + ' (' + i + ')' + ext).toLowerCase())) i++;
      fileSeg = `${base} (${i})${ext}`;
      path = dirPath + '/' + fileSeg;
    }
    used.add(path.toLowerCase());
    items.push({ entry: f, path, unsupported });
  }
  dirPaths.sort((a, b) =>
    (a.split('/').length - b.split('/').length) || a.localeCompare(b));
  return { rootSeg, dirPaths, items };
}

// 文件夹内单个文件的下载地址：普通文件走 uc 下载，Google 原生文档走导出
// （document→docx、spreadsheets→xlsx、presentation→pptx、drawings→png）。
function driveEntryDownloadUrl(entry) {
  const rk = entry.resourcekey ? `&resourcekey=${encodeURIComponent(entry.resourcekey)}` : '';
  if (entry.kind === 'doc') {
    const ex = DOC_EXPORT[entry.docKind];
    return `https://docs.google.com/${entry.docKind}/d/${entry.id}/export?format=${ex.format}${rk}`;
  }
  return `https://drive.google.com/uc?export=download&confirm=t&id=${entry.id}${rk}`;
}

function checkDriveFinalHost(resp, fallbackUrl) {
  let host = '';
  try { host = new URL(resp.url || fallbackUrl).hostname; } catch (e) { return; }
  if (/(^|\.)accounts\.google\.com$/.test(host)) {
    throw folderError('NEED_LOGIN', '需要登录 Google 账号才能下载这个文件');
  }
  if (!isDriveHost(host)) {
    try { resp.body && resp.body.cancel(); } catch (e) { /* ignore */ }
    throw folderError('BAD_REDIRECT', '下载被重定向到非 Google 域名，已拒绝');
  }
}

// 取文件夹内一个文件的响应：确认页自动跳过（复用现有逻辑，action 域名
// 限制不变），跳不过抛错计入失败，绝不逐个开新分页。HTML 绝不当文件塞进 zip。
async function fetchDriveEntryResponse(entry) {
  const url = driveEntryDownloadUrl(entry);
  let resp;
  try {
    resp = await fetch(url, { credentials: 'include' });
  } catch (e) {
    throw folderError('FETCH_FAILED', zhMessage(e.message, '下载失败，请检查网络后重试'));
  }
  checkDriveFinalHost(resp, url);
  if (!resp.ok) throw folderError('HTTP_' + resp.status, `服务器返回 HTTP ${resp.status}`);
  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  if (!isHtmlContentType(ct)) return resp;

  const html = await readTextCapped(resp, 2 * 1024 * 1024);
  const confirmUrl = extractConfirmDownloadUrl(html);
  if (confirmUrl) {
    let resp2;
    try {
      resp2 = await fetch(confirmUrl, { credentials: 'include' });
    } catch (e) {
      throw folderError('FETCH_FAILED', zhMessage(e.message, '下载失败，请检查网络后重试'));
    }
    checkDriveFinalHost(resp2, confirmUrl);
    const ct2 = (resp2.headers.get('content-type') || '').toLowerCase();
    if (resp2.ok && !isHtmlContentType(ct2)) return resp2;
    try { resp2.body && resp2.body.cancel(); } catch (e) { /* ignore */ }
    throw folderError('INTERSTITIAL', looksLikeQuotaExceeded(html)
      ? '该文件今日下载次数已用完（配额），无法自动下载'
      : '无法自动跳过 Drive 确认页');
  }
  throw folderError('INTERSTITIAL', looksLikeQuotaExceeded(html)
    ? '该文件今日下载次数已用完（配额），无法自动下载'
    : '无法自动跳过 Drive 确认页（可能需要登录或确认页结构变化）');
}

async function* responseChunks(resp, shouldAbort) {
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    try {
      while (true) {
        if (shouldAbort && shouldAbort()) {
          try { await reader.cancel(); } catch (e) { /* ignore */ }
          throw folderError('PAUSED', '已暂停');
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value) yield value;
      }
    } finally {
      try { reader.releaseLock && reader.releaseLock(); } catch (e) { /* ignore */ }
    }
  } else {
    const buf = await resp.arrayBuffer();
    yield new Uint8Array(buf);
  }
}

// 把整个文件夹逐个下载、流式打成一个 zip。单文件失败回滚半截条目后继续，
// 最后如实汇报成功/失败；暂停抛 PAUSED，调用方保留临时包+检查点供续传。
// hooks.resume 带已完成条目时只下载剩余文件；hooks.onCheckpoint 每完成一个
// 文件就被 await 调用，调用方把快照落盘（断点续传的安全截断点）。
async function packDriveFolder(tree, writable, hooks) {
  hooks = hooks || {};
  const shouldAbort = hooks.shouldAbort || (() => false);
  const plan = buildZipPlan(tree);
  const resume = hooks.resume || null;
  const writer = new ZipWriter(writable, resume);
  const doneEntryNames = new Set(writer.entries.map((e) => e.name));
  for (const d of plan.dirPaths) {
    if (!doneEntryNames.has(d)) await writer.addDirectory(d);
  }
  const failures = resume && Array.isArray(resume.failures) ? [...resume.failures] : [];
  const failedNames = new Set(failures.map((f) => f.name));
  let successCount = resume ? (resume.successCount || 0) : 0;
  const total = plan.items.length;
  let downloadedBytes = resume ? (resume.downloadedBytes || 0) : 0;
  let knownTotalBytes = 0;
  let knownTotalFiles = 0;
  const completedPaths = new Set(
    writer.entries.filter((e) => !e.isDir).map((e) => e.name));
  const snapshot = () => ({
    entries: writer.entries.map(serializeZipEntry),
    safeOffset: writer.offset,
    successCount,
    completedCount: completedPaths.size,
    failures: failures.slice(0, 100),
    downloadedBytes,
    totalFiles: total,
  });
  const checkpoint = async () => {
    if (hooks.onCheckpoint) {
      try { await hooks.onCheckpoint(snapshot()); } catch (e) { /* 落盘失败不中断下载 */ }
    }
  };
  await checkpoint();
  for (let i = 0; i < total; i++) {
    const item = plan.items[i];
    if (completedPaths.has(item.path)) continue; // 续传：已完成的不重下
    if (shouldAbort()) {
      const e = folderError('PAUSED', '已暂停');
      e.snapshot = snapshot();
      throw e;
    }
    if (hooks.onProgress) {
      hooks.onProgress({
        phase: 'packing', index: i + 1, total, completedCount: completedPaths.size, currentName: item.path,
        bytesReceived: downloadedBytes,
        totalBytes: knownTotalFiles > 0 ? knownTotalBytes : null,
        currentBytes: 0, currentTotalBytes: null,
      });
    }
    if (item.unsupported) {
      if (!failedNames.has(item.path)) {
        failures.push({ name: item.path, message: item.unsupported });
        failedNames.add(item.path);
        await checkpoint();
      }
      continue;
    }
    let entryBytes = 0;
    try {
      const resp = await fetchDriveEntryResponse(item.entry);
      const entryTotal = resp.headers ? parseContentLength(resp.headers) : null;
      if (entryTotal !== null) { knownTotalBytes += entryTotal; knownTotalFiles++; }
      if (hooks.onProgress) {
        hooks.onProgress({
          phase: 'packing', index: i + 1, total, completedCount: completedPaths.size, currentName: item.path,
          bytesReceived: downloadedBytes,
          totalBytes: knownTotalFiles > 0 ? knownTotalBytes : null,
          currentBytes: 0, currentTotalBytes: entryTotal,
        });
      }
      await writer.addFile(item.path, responseChunks(resp, shouldAbort), {
        shouldAbort,
        onChunk: (size) => {
          downloadedBytes += size - entryBytes;
          entryBytes = size;
          if (hooks.onProgress) {
            hooks.onProgress({
              phase: 'packing', index: i + 1, total, completedCount: completedPaths.size, currentName: item.path,
              bytesReceived: downloadedBytes,
              totalBytes: knownTotalFiles > 0 ? knownTotalBytes : null,
              currentBytes: entryBytes, currentTotalBytes: entryTotal,
            });
          }
        },
      });
      successCount++;
      completedPaths.add(item.path);
      if (failedNames.has(item.path)) {
        failedNames.delete(item.path);
        const fi = failures.findIndex((f) => f.name === item.path);
        if (fi >= 0) failures.splice(fi, 1);
      }
      await checkpoint(); // 每完成一个文件落一次检查点
    } catch (e) {
      downloadedBytes = Math.max(0, downloadedBytes - entryBytes);
      if (e && e.code === 'PAUSED') { e.snapshot = snapshot(); throw e; }
      if (hooks.fatalOnQuota && e && e.name === 'QuotaExceededError') {
        const qe = folderError('QUOTA', '临时打包空间不足');
        qe.snapshot = snapshot();
        throw qe;
      }
      if (e && typeof e.entryStart === 'number') {
        try {
          await writer.rollbackTo(e.entryStart);
        } catch (re) {
          const rbe = folderError('ROLLBACK_FAILED',
            '文件下载失败且压缩包回滚失败，已停止打包，临时文件已保留可续传');
          rbe.snapshot = snapshot();
          throw rbe;
        }
      }
      if (!failedNames.has(item.path)) {
        failures.push({ name: item.path, message: zhMessage(e && e.message, '下载失败') });
        failedNames.add(item.path);
      }
      await checkpoint();
    }
  }
  if (hooks.onSealing) {
    try { await hooks.onSealing(snapshot()); } catch (e) { /* ignore */ }
  }
  let zipBytes;
  try {
    zipBytes = await writer.finish();
  } catch (e) {
    if (hooks.fatalOnQuota && e && e.name === 'QuotaExceededError') {
      const qe = folderError('QUOTA', '临时打包空间不足');
      qe.snapshot = snapshot();
      throw qe;
    }
    e.snapshot = snapshot();
    throw e;
  }
  return {
    plan, successCount, failCount: failures.length, failures, zipBytes, total,
    downloadedBytes, completedCount: completedPaths.size,
  };
}

function failureSummary(failures) {
  const names = failures.slice(0, 5).map((f) => f.name.split('/').pop());
  return names.join('、') + (failures.length > 5 ? ` 等 ${failures.length} 个` : '');
}

function folderPackResult(result, extra) {
  const base = {
    ...extra,
    sizeBytes: result.zipBytes,
    successCount: result.successCount,
    failCount: result.failCount,
    failures: result.failures.slice(0, 20),
    totalFiles: result.total,
  };
  if (result.total > 0 && result.successCount === 0) {
    return {
      ...base, success: false, error: 'ALL_FAILED', deleteZip: true,
      message: `文件夹里 ${result.total} 个文件全部下载失败，没有保留空压缩包。失败：${failureSummary(result.failures)}`,
    };
  }
  const note = result.total === 0
    ? '这是个空文件夹，已打包成一个 zip（里面只有空文件夹）'
    : `已打包成一个 zip（共 ${result.total} 个文件，成功 ${result.successCount} 个` +
      (result.failCount ? `，失败 ${result.failCount} 个：${failureSummary(result.failures)}` : '') + '）';
  return { ...base, success: true, partialFail: result.failCount > 0, message: note, note };
}

function pausedFolderResult(cp) {
  if (!cp) {
    return {
      success: false, paused: true, resumable: false, error: 'PAUSED',
      message: '已暂停；点“继续下载”接着下载',
    };
  }
  const done = cp.completedCount || 0;
  const total = cp ? (cp.totalFiles || 0) : 0;
  return {
    success: false, paused: true, resumable: true, error: 'PAUSED',
    sizeBytes: cp ? (cp.downloadedBytes || 0) : null,
    completedCount: done, totalFiles: total,
    checkpoint: checkpointSummary(cp),
    message: `已暂停，已完成 ${done}/${total} 个文件，已下载的部分保存在临时文件里；` +
      '点“继续下载”只下载剩余文件，关掉页面再打开也能继续',
  };
}

async function probeFile(dirHandle, name) {
  if (!dirHandle || !name) return { exists: false, size: 0, handle: null };
  try {
    const handle = await dirHandle.getFileHandle(name);
    const file = await handle.getFile();
    return { exists: true, size: file.size || 0, handle, file };
  } catch (e) {
    return { exists: false, size: 0, handle: null };
  }
}

async function uniqueNameKeepingSuffix(dirHandle, name, suffix) {
  if (!(await fileExists(dirHandle, name))) return name;
  const base = name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
  let i = 1;
  while (await fileExists(dirHandle, `${base} (${i})${suffix}`)) i++;
  return `${base} (${i})${suffix}`;
}

// 把源文件前 limit 字节流式复制到 writable（续传复制 / 改名不支持时兜底）。
async function copyFilePrefix(file, writable, limit, onProgress) {
  const total = Math.min(limit, file.size || 0);
  let done = 0;
  const CHUNK = 8 * 1024 * 1024;
  while (done < total) {
    const end = Math.min(total, done + CHUNK);
    const buf = await file.slice(done, end).arrayBuffer();
    await writable.write(new Uint8Array(buf));
    done = end;
    if (onProgress) onProgress(done, total);
  }
  return done;
}

// 同目录改名：优先 handle.move（不复制大文件），不支持/失败则复制后删源。
async function moveFileInDir(dirHandle, fromName, toName, onProgress) {
  const src = await probeFile(dirHandle, fromName);
  if (!src.exists) throw folderError('NOT_FOUND', `临时文件 ${fromName} 不存在`);
  if (typeof src.handle.move === 'function') {
    try {
      await src.handle.move(toName);
      return { moved: true };
    } catch (e) { /* 走复制兜底 */ }
  }
  const dstHandle = await dirHandle.getFileHandle(toName, { create: true });
  const writable = await dstHandle.createWritable();
  try {
    await copyFilePrefix(src.file, writable, src.size, onProgress);
    await writable.close();
  } catch (e) {
    try { await writable.abort(); } catch (_) { /* ignore */ }
    try { await dirHandle.removeEntry(toName); } catch (_) { /* ignore */ }
    throw e;
  }
  try { await dirHandle.removeEntry(fromName); } catch (_) { /* ignore */ }
  return { moved: false };
}

// 续传打开临时包：找到检查点对应的临时文件（暂停时是 .partial，后台被
// 回收时是 .partial.crswap），截断到检查点安全偏移（丢弃最后半个文件），
// 返回可续写的 writable。找不到/太小则抛错，绝不静默重下或删用户文件。
async function prepareResumeWritable(dirHandle, cp, hooks) {
  const partialName = cp.partialName;
  const candidates = (cp.state === 'paused' || cp.state === 'recovered' ||
      cp.state === 'sealed-fixed' || cp.state === 'sealed-opfs')
    ? [partialName, partialName + '.crswap']
    : [partialName + '.crswap', partialName];
  let found = null;
  for (const name of candidates) {
    const p = await probeFile(dirHandle, name);
    if (p.exists && p.size >= (cp.safeOffset || 0)) { found = { name, ...p }; break; }
    if (p.exists && !found) found = { name, ...p, tooSmall: true };
  }
  if (!found || found.tooSmall) {
    throw folderError('RESUME_FILE_MISSING',
      '找不到之前未完成的临时文件（可能被移动或删除），无法续传；' +
      '确认临时文件不在了，可以点“放弃重下”重新下载');
  }
  let sourceName = found.name;
  if (sourceName.endsWith('.crswap')) {
    // .crswap 是上次没关掉的交换文件：先改名成新的 .partial 再打开续写，
    // 避免新 writable 的交换文件与源文件同名互相覆盖。改名失败则复制
    // 前 safeOffset 字节到新 .partial，原 .crswap 保留到成功后再清理。
    const fresh = await uniqueNameKeepingSuffix(
      dirHandle, (cp.finalName || 'download.zip') + '.partial', '.partial');
    let renamed = false;
    if (typeof found.handle.move === 'function') {
      try { await found.handle.move(fresh); renamed = true; } catch (e) { /* 复制兜底 */ }
    }
    if (renamed) {
      sourceName = fresh;
    } else {
      const dst = await dirHandle.getFileHandle(fresh, { create: true });
      const w = await dst.createWritable();
      try {
        await copyFilePrefix(found.file, w, cp.safeOffset || 0, (done, total) => {
          if (hooks && hooks.onProgress) {
            hooks.onProgress({
              phase: 'resuming', bytesReceived: cp.downloadedBytes || 0,
              copyDone: done, copyTotal: total,
              completedCount: cp.completedCount || 0, total: cp.totalFiles || 0,
            });
          }
        });
        await w.close();
      } catch (e) {
        try { await w.abort(); } catch (_) { /* ignore */ }
        try { await dirHandle.removeEntry(fresh); } catch (_) { /* ignore */ }
        throw folderError('RESUME_COPY_FAILED', '复制未完成临时文件失败，原临时文件已保留，请确认磁盘空间后重试');
      }
      cp.orphanNames = [...(cp.orphanNames || []), found.name];
      sourceName = fresh;
    }
  }
  const fh = await dirHandle.getFileHandle(sourceName);
  const writable = await fh.createWritable({ keepExistingData: true });
  await writable.seek(cp.safeOffset || 0);
  await writable.truncate(cp.safeOffset || 0);
  cp.partialName = sourceName;
  cp.state = 'packing';
  await saveCheckpoint(cp);
  return writable;
}

async function cleanupCheckpointFiles(dirHandle, cp) {
  const names = new Set([
    ...(cp.orphanNames || []),
    cp.partialName, cp.partialName ? cp.partialName + '.crswap' : null,
  ].filter(Boolean));
  for (const name of names) {
    try { await dirHandle.removeEntry(name); } catch (e) { /* ignore */ }
  }
}

// 通用打包：写到 dirHandle 里的 .partial 临时包（固定文件夹或 OPFS），
// 每完成一个文件落检查点；封包后固定模式改名为最终 zip，OPFS 模式交页面
// blob 下载。暂停/出错保留临时包+检查点续传，不删、不覆盖已有完整 zip。
async function packToDirectory(opts) {
  const { tree, dirHandle, zipName, hooks, cpBase, displayFolder } = opts;
  let cp = opts.existingCp || null;
  const isOpfs = cpBase.storageKind === 'opfs';
  try {
    if (!cp) {
      const finalName = isOpfs ? zipName : await uniqueFileName(dirHandle, zipName);
      const partialName = await uniqueNameKeepingSuffix(
        dirHandle, finalName + '.partial', '.partial');
      cp = {
        ...cpBase, finalName, partialName, state: 'packing',
        entries: [], safeOffset: 0, successCount: 0, completedCount: 0,
        failures: [], downloadedBytes: 0, orphanNames: [],
        startedAt: Date.now(),
      };
      await saveCheckpoint(cp);
    } else {
      cp.totalFiles = tree.files.length;
      cp.folderName = tree.name || cp.folderName;
    }
    // 已封包但最后一步没走完（改名/blob 下载前中断）：直接补最后一步。
    if (cp.state === 'sealed-fixed' || cp.state === 'sealed-opfs') {
      return await finalizeSealedPack(dirHandle, cp, hooks, displayFolder);
    }
    let writable;
    if (opts.existingCp) {
      writable = await prepareResumeWritable(dirHandle, cp, hooks);
    } else {
      const fh = await dirHandle.getFileHandle(cp.partialName, { create: true });
      writable = await fh.createWritable();
    }
    const resume = opts.existingCp ? {
      entries: cp.entries || [], offset: cp.safeOffset || 0,
      failures: cp.failures || [], successCount: cp.successCount || 0,
      downloadedBytes: cp.downloadedBytes || 0,
    } : null;
    let result;
    try {
      result = await packDriveFolder(tree, writable, {
        ...hooks,
        resume,
        fatalOnQuota: isOpfs,
        onCheckpoint: async (snap) => {
          Object.assign(cp, snap, { state: 'packing' });
          await saveCheckpoint(cp);
        },
        onSealing: async (snap) => {
          Object.assign(cp, snap, { state: 'sealing' });
          await saveCheckpoint(cp);
        },
      });
      await writable.close();
    } catch (e) {
      const snap = (e && e.snapshot) || null;
      if (snap) Object.assign(cp, snap);
      cp.state = e && e.code === 'PAUSED' ? 'paused' : 'interrupted';
      // 截断到安全偏移再关闭，临时包落盘成 .partial，续传从这里接着写；
      // 关闭也失败就 abort，.crswap 仍在，续传时改名/复制恢复。
      try {
        await writable.truncate(cp.safeOffset || 0);
        await writable.close();
      } catch (_) {
        try { await writable.abort(); } catch (__) { /* ignore */ }
      }
      await saveCheckpoint(cp);
      if (e && e.code === 'PAUSED') return pausedFolderResult(cp);
      return {
        success: false, resumable: true,
        error: (e && e.code) || 'PACK_FAILED',
        sizeBytes: cp.downloadedBytes || 0,
        completedCount: cp.completedCount || 0, totalFiles: cp.totalFiles || 0,
        checkpoint: checkpointSummary(cp),
        message: `${zhMessage(e && e.message, '打包被后台中断')}。已完成 ${cp.completedCount || 0}/${cp.totalFiles || 0} ` +
          '个文件，临时文件已保留，点“继续未完成下载”只下载剩余文件',
      };
    }
    const r = folderPackResult(result, {
      filename: isOpfs ? browserFilename(cp.subfolder, cp.finalName) : cp.finalName,
      folder: displayFolder, zipName,
      completedCount: result.completedCount, totalFiles: result.total,
    });
    if (r.deleteZip) {
      await cleanupCheckpointFiles(dirHandle, cp);
      await deleteCheckpoint(cp.folderId);
      delete r.deleteZip;
      r.sizeBytes = null;
      return r;
    }
    cp.state = isOpfs ? 'sealed-opfs' : 'sealed-fixed';
    cp.result = {
      successCount: result.successCount, failCount: result.failCount,
      failures: result.failures.slice(0, 20), zipBytes: result.zipBytes,
      total: result.total, downloadedBytes: result.downloadedBytes,
      completedCount: result.completedCount, partialFail: !!r.partialFail,
      note: r.note || r.message,
    };
    await saveCheckpoint(cp);
    return await finalizeSealedPack(dirHandle, cp, hooks, displayFolder, r);
  } catch (e) {
    if (e && e.code === 'RESUME_FILE_MISSING') {
      return {
        success: false, resumable: false, error: e.code,
        sizeBytes: cp ? (cp.downloadedBytes || 0) : null,
        checkpoint: checkpointSummary(cp), message: zhMessage(e.message, '无法续传'),
      };
    }
    return {
      success: false, error: (e && e.code) || 'WRITE_FAILED',
      sizeBytes: cp ? (cp.downloadedBytes || 0) : null,
      checkpoint: checkpointSummary(cp),
      message: zhMessage(e && e.message, '无法在保存文件夹里创建压缩包，请确认文件夹可写后重试'),
    };
  }
}

// 封包后的最后一步：固定模式把 .partial 改名为最终 zip（重名加序号，
// 不覆盖已有完整 zip）；OPFS 模式返回 needsBlobDownload 交页面下载，
// 检查点保留到页面确认浏览器下载完成后再删（folder-job-done）。
async function finalizeSealedPack(dirHandle, cp, hooks, displayFolder, packResult) {
  const res = cp.result || {};
  const base = packResult || {
    success: true, partialFail: !!res.partialFail,
    sizeBytes: res.zipBytes || null,
    successCount: res.successCount || 0, failCount: res.failCount || 0,
    failures: res.failures || [], totalFiles: res.total || cp.totalFiles || 0,
    completedCount: res.completedCount || cp.completedCount || 0,
    folder: displayFolder || cp.displayFolder || '',
    zipName: cp.zipName, note: res.note || '已打包成一个 zip',
    message: res.note || '已打包成一个 zip',
  };
  if (cp.storageKind === 'opfs') {
    return {
      ...base, via: 'browser', needsBlobDownload: true,
      opfsName: cp.partialName, folderId: cp.folderId,
      filename: browserFilename(cp.subfolder, cp.finalName),
      note: [hooks && hooks.note, base.note].filter(Boolean).join('；'),
    };
  }
  let finalName = cp.finalName;
  if (await fileExists(dirHandle, finalName)) {
    finalName = await uniqueFileName(dirHandle, cp.zipName || finalName);
  }
  try {
    await moveFileInDir(dirHandle, cp.partialName, finalName);
  } catch (e) {
    cp.state = 'sealed-fixed';
    await saveCheckpoint(cp);
    return {
      ...base, success: true, filename: cp.partialName,
      note: `压缩包已打包好，保存在临时文件名 ${cp.partialName}；改名失败，` +
        '请勿删除，点“继续未完成下载”可重试改名',
      message: `压缩包已打包好，保存在临时文件名 ${cp.partialName}`,
    };
  }
  const orphans = cp.orphanNames || [];
  for (const name of orphans) {
    try { await dirHandle.removeEntry(name); } catch (e) { /* ignore */ }
  }
  await deleteCheckpoint(cp.folderId);
  return { ...base, filename: finalName };
}

// 固定文件夹模式：所选路径/子文件夹/主文件夹名.zip（经 .partial 临时包）。
async function packToFixedFolder(tree, handle, zipName, hooks, subfolder, cpBase, existingCp) {
  const dateFolder = typeof subfolder === 'string' ? subfolder : getTodayDateStr();
  let dayDir;
  try {
    dayDir = dateFolder
      ? await handle.getDirectoryHandle(dateFolder, { create: true })
      : handle;
  } catch (e) {
    return { success: false, error: 'WRITE_FAILED', message: '无法打开保存文件夹，请确认文件夹可写后重试' };
  }
  return packToDirectory({
    tree, dirHandle: dayDir, zipName, hooks, existingCp,
    cpBase: { ...cpBase, storageKind: 'fixed', subfolder: dateFolder },
    displayFolder: dateFolder ? `${handle.name}/${dateFolder}` : handle.name,
  });
}

// OPFS 不可用时的兜底：逐个文件按原结构交给浏览器下载，并明确说明没能
// 打成 zip，绝不冒充。已开始的下载暂停时不会取消，如实说明。
async function fallbackDownloadIndividually(tree, hooks, reason, subfolder) {
  const plan = buildZipPlan(tree);
  const dateFolder = typeof subfolder === 'string' ? subfolder : getTodayDateStr();
  if (plan.items.length === 0) {
    return {
      success: true, via: 'browser', folder: '浏览器默认下载文件夹', sizeBytes: null,
      successCount: 0, failCount: 0, failures: [], partialFail: false,
      note: `${reason}；这是个空文件夹，没有文件可下载`,
    };
  }
  let started = 0;
  const failures = [];
  for (let i = 0; i < plan.items.length; i++) {
    const item = plan.items[i];
    if (hooks.shouldAbort()) {
      return {
        success: false, paused: true, error: 'PAUSED',
        message: `已暂停。${reason}，已开始逐个下载 ${started} 个文件（已开始的不会取消）；继续时会重新逐个下载`,
      };
    }
    if (hooks.onProgress) {
      hooks.onProgress({ phase: 'packing', index: i + 1, total: plan.items.length, currentName: item.path });
    }
    if (item.unsupported) {
      failures.push({ name: item.path, message: item.unsupported });
      continue;
    }
    const r = await downloadViaBrowser(
      driveEntryDownloadUrl(item.entry), browserFilename(dateFolder, item.path), null);
    if (r.success) started++;
    else failures.push({ name: item.path, message: r.message || '浏览器下载启动失败' });
  }
  if (started === 0) {
    return {
      success: false, error: 'ALL_FAILED', failCount: failures.length,
      failures: failures.slice(0, 20),
      message: `${reason}；逐个下载也全部失败：${failureSummary(failures)}`,
    };
  }
  return {
    success: true, via: 'browser', folder: '浏览器默认下载文件夹',
    filename: browserFilename(dateFolder, plan.rootSeg) + '/', sizeBytes: null,
    successCount: started, failCount: failures.length,
    failures: failures.slice(0, 20), partialFail: failures.length > 0,
    note: `${reason}，已逐个按原文件夹结构下载到默认下载文件夹/${browserFilename(dateFolder, plan.rootSeg)}/` +
      `（共 ${plan.items.length} 个，已开始 ${started} 个` +
      (failures.length ? `，失败 ${failures.length} 个：${failureSummary(failures)}` : '') +
      '），请在浏览器下载栏确认',
  };
}

// 浏览器下载模式 / auto 无固定文件夹：后台先把 zip 流式写进 OPFS 临时文件
// （同样带检查点可续传），再让页面侧用 blob URL 交 chrome.downloads 下到
// 默认下载文件夹/日期/。OPFS 不可用且还没开始下载时才逐个兜底。
async function packViaOpfsOrFallback(tree, zipName, hooks, subfolder, cpBase, existingCp) {
  const dateFolder = typeof subfolder === 'string' ? subfolder : getTodayDateStr();
  let opfsRoot = null;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage &&
        typeof navigator.storage.getDirectory === 'function') {
      opfsRoot = await navigator.storage.getDirectory();
    }
  } catch (e) { opfsRoot = null; }
  if (!opfsRoot) {
    if (existingCp) {
      return {
        success: false, resumable: true, error: 'OPFS_UNAVAILABLE',
        sizeBytes: existingCp.downloadedBytes || 0,
        checkpoint: checkpointSummary(existingCp),
        message: '浏览器临时打包空间暂时不可用，未完成下载已保留，稍后点“继续未完成下载”重试',
      };
    }
    return fallbackDownloadIndividually(tree, hooks, '浏览器不支持临时打包空间（OPFS），没能打成 zip', dateFolder);
  }
  const r = await packToDirectory({
    tree, dirHandle: opfsRoot, zipName, hooks, existingCp,
    cpBase: { ...cpBase, storageKind: 'opfs', subfolder: dateFolder },
    displayFolder: '浏览器默认下载文件夹',
  });
  if (!r.success && r.error === 'QUOTA' && !existingCp &&
      !(r.completedCount > 0)) {
    return fallbackDownloadIndividually(tree, hooks, '临时打包空间不足，没能打成 zip', dateFolder);
  }
  return r;
}

// ── 旧临时文件尽力恢复（没有检查点的 .crswap）──────────────────────────────
// 扫描 zip 本地文件头重建条目表：store 条目逐个校验 CRC 与数据描述符，
// 能确认完整的保留；最后半个文件丢弃。校验不过就停在该条目前，绝不冒充。
async function readSlice(file, start, end) {
  const buf = await file.slice(start, Math.min(end, file.size)).arrayBuffer();
  return new Uint8Array(buf);
}

async function scanZipEntries(file, onProgress) {
  const entries = [];
  let offset = 0;
  let truncated = false;
  let centralFound = false;
  while (offset + 4 <= file.size) {
    const sigBytes = await readSlice(file, offset, offset + 4);
    const sig = new DataView(sigBytes.buffer, sigBytes.byteOffset).getUint32(0, true);
    if (sig === 0x02014b50 || sig === 0x06054b50 || sig === 0x06064b50) {
      centralFound = true;
      break;
    }
    if (sig !== 0x04034b50) { truncated = true; break; }
    const head = await readSlice(file, offset, offset + 30);
    if (head.length < 30) { truncated = true; break; }
    const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const flags = hv.getUint16(6, true);
    const method = hv.getUint16(8, true);
    const dos = { time: hv.getUint16(10, true), date: hv.getUint16(12, true) };
    let crc = hv.getUint32(14, true);
    let compSize = hv.getUint32(18, true);
    let size = hv.getUint32(22, true);
    const nameLen = hv.getUint16(26, true);
    const extraLen = hv.getUint16(28, true);
    const nameExtra = await readSlice(file, offset + 30, offset + 30 + nameLen + extraLen);
    if (nameExtra.length < nameLen + extraLen) { truncated = true; break; }
    const name = new TextDecoder().decode(nameExtra.subarray(0, nameLen));
    // ZIP64 扩展字段里的真实大小
    let xo = nameLen;
    while (xo + 4 <= nameExtra.length) {
      const tag = new DataView(nameExtra.buffer, nameExtra.byteOffset + xo).getUint16(0, true);
      const len = new DataView(nameExtra.buffer, nameExtra.byteOffset + xo + 2).getUint16(0, true);
      if (tag === 0x0001) {
        const ev = new DataView(nameExtra.buffer, nameExtra.byteOffset + xo + 4);
        let p = 0;
        if (size === 0xFFFFFFFF && p + 8 <= len) { size = Number(ev.getBigUint64(p, true)); p += 8; }
        if (compSize === 0xFFFFFFFF && p + 8 <= len) { compSize = Number(ev.getBigUint64(p, true)); }
      }
      xo += 4 + len;
    }
    const dataStart = offset + 30 + nameLen + extraLen;
    const isDir = name.endsWith('/');
    if (isDir) {
      entries.push({ name, isDir: true, crc: 0, size: 0, compSize: 0, offset, method: 0, dos });
      offset = dataStart;
      continue;
    }
    const hasDescriptor = (flags & 0x0008) !== 0;
    let entryEnd = null;
    if (!hasDescriptor && compSize !== 0xFFFFFFFF) {
      // 头里有大小：校验数据 CRC（store）后确认完整
      if (dataStart + compSize > file.size) { truncated = true; break; }
      if (method === 0) {
        let state = 0xFFFFFFFF;
        let pos = dataStart;
        while (pos < dataStart + compSize) {
          const chunk = await readSlice(file, pos, Math.min(dataStart + compSize, pos + 4 * 1024 * 1024));
          state = crc32Update(state, chunk);
          pos += chunk.length;
          if (onProgress) onProgress(pos, file.size);
        }
        if (((state ^ 0xFFFFFFFF) >>> 0) !== crc) { truncated = true; break; }
      }
      entryEnd = dataStart + compSize;
    } else if (method === 0) {
      // 大小在数据描述符里：扫描描述符签名，用 CRC+大小双重校验确认。
      const found = await findDataDescriptor(file, dataStart, onProgress);
      if (!found) { truncated = true; break; }
      crc = found.crc;
      compSize = found.size;
      size = found.size;
      entryEnd = found.end;
    } else {
      truncated = true;
      break;
    }
    entries.push({
      name, isDir: false, crc: crc >>> 0, size, compSize, offset, method, dos,
    });
    offset = entryEnd;
  }
  return { entries, safeOffset: offset, truncated, centralFound };
}

// 在数据区扫描数据描述符（签名 PK\x07\x08 + CRC + 压缩大小 + 原始大小，
// 本插件写的是 ZIP64 8 字节大小，也兼容 4 字节）。候选必须 CRC 与大小
// 同时对上才算真描述符，文件内容里碰巧出现的签名不会误判。
async function findDataDescriptor(file, dataStart, onProgress) {
  const CHUNK = 4 * 1024 * 1024;
  let pos = dataStart;
  let crcState = 0xFFFFFFFF;
  let carry = new Uint8Array(0);
  let carryStart = dataStart;
  while (pos < file.size) {
    const chunk = await readSlice(file, pos, Math.min(file.size, pos + CHUNK));
    if (!chunk.length) break;
    const buf = new Uint8Array(carry.length + chunk.length);
    buf.set(carry, 0);
    buf.set(chunk, carry.length);
    const bufStart = carryStart;
    for (let i = 0; i + 4 <= buf.length; i++) {
      if (buf[i] !== 0x50 || buf[i + 1] !== 0x4B || buf[i + 2] !== 0x07 || buf[i + 3] !== 0x08) {
        continue;
      }
      const candPos = bufStart + i;
      if (candPos < dataStart) continue;
      const dataLen = candPos - dataStart;
      // CRC 算到候选位置：carry 之前的部分已在 crcState 里需重算口径——
      // 这里 crcState 只含 carryStart 之前的数据，补上 buf[0..i)。
      const state = crc32Update(crcState, buf.subarray(0, i));
      const candCrc = (state ^ 0xFFFFFFFF) >>> 0;
      const desc = await readSlice(file, candPos, candPos + 24);
      if (desc.length >= 24) {
        const dv = new DataView(desc.buffer, desc.byteOffset, desc.byteLength);
        if (dv.getUint32(4, true) === candCrc &&
            Number(dv.getBigUint64(8, true)) === dataLen &&
            Number(dv.getBigUint64(16, true)) === dataLen) {
          return { crc: candCrc, size: dataLen, end: candPos + 24 };
        }
      }
      if (desc.length >= 16) {
        const dv = new DataView(desc.buffer, desc.byteOffset, desc.byteLength);
        if (dv.getUint32(4, true) === candCrc &&
            dv.getUint32(8, true) === dataLen &&
            dv.getUint32(12, true) === dataLen) {
          return { crc: candCrc, size: dataLen, end: candPos + 16 };
        }
      }
    }
    // 保留尾部 3 字节防签名跨块；crcState 推进到 carryStart
    const keep = Math.min(3, buf.length);
    crcState = crc32Update(crcState, buf.subarray(0, buf.length - keep));
    carry = buf.slice(buf.length - keep);
    carryStart = bufStart + buf.length - keep;
    pos += chunk.length;
    if (onProgress) onProgress(pos, file.size);
  }
  return null;
}

// 解析检查点/消息对应的目标目录（固定路径子文件夹或 OPFS）。
async function resolveCheckpointDir(cp, message, ctx) {
  const storageKind = cp ? cp.storageKind : null;
  if (storageKind === 'opfs' || (!cp && ctx && !ctx.folderUsable)) {
    try {
      if (typeof navigator !== 'undefined' && navigator.storage &&
          typeof navigator.storage.getDirectory === 'function') {
        return { dirHandle: await navigator.storage.getDirectory(), storageKind: 'opfs' };
      }
    } catch (e) { /* ignore */ }
    return { dirHandle: null, storageKind: 'opfs' };
  }
  const pathIndex = cp && typeof cp.pathIndex === 'number'
    ? cp.pathIndex : (ctx ? ctx.pathIndex : normalizePathIndex(message && message.pathIndex));
  const handle = await getDirHandleAt(pathIndex === null ? 0 : pathIndex);
  if (!handle) return { dirHandle: null, storageKind: 'fixed', pathIndex };
  const permission = await checkPermission(handle);
  const subfolder = cp ? (cp.subfolder || '') : (ctx ? ctx.subfolder : '');
  let dirHandle = handle;
  try {
    if (subfolder) dirHandle = await handle.getDirectoryHandle(subfolder);
  } catch (e) {
    return { dirHandle: null, storageKind: 'fixed', pathIndex, handle, permission, subfolder };
  }
  return { dirHandle, storageKind: 'fixed', pathIndex, handle, permission, subfolder };
}


// 找旧临时文件所在目录：先查当前子文件夹，找不到再扫保存路径下一层
// 子文件夹（隔天命名规则变了，旧临时文件还在昨天的子文件夹里）。
async function findLegacyTempDir(message, ctx, zipName) {
  const names = [zipName + '.crswap', zipName + '.partial.crswap', zipName + '.partial'];
  const primary = await resolveCheckpointDir(null, message, ctx);
  const probeDir = async (dirHandle) => {
    if (!dirHandle) return null;
    for (const name of names) {
      const p = await probeFile(dirHandle, name);
      if (p.exists && p.size > 0) return { name, ...p };
    }
    return null;
  };
  const hit = await probeDir(primary.dirHandle);
  if (hit) return { ...primary, found: hit };
  const rootHandle = primary.handle ||
    (ctx && ctx.handle) ||
    await getDirHandleAt(normalizePathIndex(message && message.pathIndex) ?? 0);
  if (rootHandle && typeof rootHandle.values === 'function') {
    try {
      for await (const entry of rootHandle.values()) {
        if (!entry || entry.kind !== 'directory') continue;
        const subHit = await probeDir(entry);
        if (subHit) {
          return {
            dirHandle: entry, storageKind: 'fixed', handle: rootHandle,
            pathIndex: primary.pathIndex, subfolder: entry.name, found: subHit,
          };
        }
      }
    } catch (e) { /* 扫不到就算了 */ }
  }
  return { ...primary, found: null };
}

// 旧 .crswap 恢复：扫描校验 → 复制完整前缀到新恢复包 → 补中央目录封包。
// 原临时文件不覆盖、不删除；没下完的建检查点，之后可继续下载剩余文件。
async function handleRecoverLegacy(message, ctx, onProgress) {
  const folderId = message.folderId;
  if (!validDriveId(folderId)) {
    return { success: false, error: 'INVALID_FOLDER', message: 'Drive 文件夹链接不合法' };
  }
  const zipName = sanitizePathSegment(
    String(message.zipName || 'Drive 文件夹').replace(/\.zip$/i, '')) + '.zip';
  const legacyDir = await findLegacyTempDir(message, ctx, zipName);
  const { dirHandle, storageKind, pathIndex, handle, subfolder } = legacyDir;
  if (!dirHandle) {
    return { success: false, error: 'NO_FOLDER', message: '找不到保存文件夹，无法恢复临时文件' };
  }
  const found = legacyDir.found;
  if (!found) {
    return { success: false, error: 'NOT_FOUND', message: '保存文件夹里没有找到未完成的临时文件' };
  }
  if (onProgress) onProgress({ phase: 'recovering', copyDone: 0, copyTotal: found.size });
  const scan = await scanZipEntries(found.file, (done, total) => {
    if (onProgress) onProgress({ phase: 'recovering', copyDone: done, copyTotal: total });
  });
  const fileEntries = scan.entries.filter((e) => !e.isDir);
  if (fileEntries.length === 0 || scan.safeOffset <= 0) {
    return {
      success: false, error: 'RECOVER_FAILED',
      message: '临时文件扫描后没有确认完整的文件，恢复不了；原临时文件已保留未删除，只能重新下载',
    };
  }
  const recoveredName = await uniqueFileName(
    dirHandle, zipName.replace(/\.zip$/i, '') + '.恢复.zip');
  const dst = await dirHandle.getFileHandle(recoveredName, { create: true });
  const writable = await dst.createWritable();
  let zipBytes;
  try {
    await copyFilePrefix(found.file, writable, scan.safeOffset, (done, total) => {
      if (onProgress) onProgress({ phase: 'recovering', copyDone: done, copyTotal: total });
    });
    const writer = new ZipWriter(writable, {
      entries: scan.entries.map(serializeZipEntry), offset: scan.safeOffset,
    });
    zipBytes = await writer.finish();
    await writable.close();
  } catch (e) {
    try { await writable.abort(); } catch (_) { /* ignore */ }
    try { await dirHandle.removeEntry(recoveredName); } catch (_) { /* ignore */ }
    return {
      success: false, error: 'RECOVER_FAILED',
      message: '恢复封包失败，原临时文件已保留未删除，请确认磁盘空间后重试',
    };
  }
  const totalFiles = typeof message.totalFiles === 'number' ? message.totalFiles : 0;
  const downloadedBytes = fileEntries.reduce((a, e) => a + e.size, 0);
  const complete = totalFiles > 0 && fileEntries.length >= totalFiles;
  if (!complete && totalFiles > 0) {
    // 还没下完：建检查点指向恢复包，继续下载时截掉中央目录续写剩余文件。
    const cp = {
      folderId, resourcekey: message.resourcekey || null,
      folderName: message.folderName || '', zipName,
      finalName: await uniqueFileName(dirHandle, zipName),
      partialName: recoveredName, state: 'recovered',
      storageKind, pathIndex: typeof pathIndex === 'number' ? pathIndex : 0,
      subfolder: subfolder || '',
      displayFolder: handle ? (subfolder ? `${handle.name}/${subfolder}` : handle.name) : '浏览器默认下载文件夹',
      entries: scan.entries.map(serializeZipEntry),
      safeOffset: scan.safeOffset, successCount: fileEntries.length,
      completedCount: fileEntries.length, failures: [],
      downloadedBytes, totalFiles, orphanNames: [found.name],
      startedAt: Date.now(),
    };
    await saveCheckpoint(cp);
    return {
      success: true, recovered: true, resumable: true,
      filename: recoveredName, sizeBytes: zipBytes,
      completedCount: fileEntries.length, totalFiles,
      checkpoint: checkpointSummary(cp),
      message: `已恢复 ${fileEntries.length}/${totalFiles} 个完整文件并封包为 ${recoveredName}；` +
        '点“继续未完成下载”只下载剩余文件。原临时文件未删除，确认无误后可自行删除',
    };
  }
  return {
    success: true, recovered: true, filename: recoveredName, sizeBytes: zipBytes,
    completedCount: fileEntries.length, totalFiles: totalFiles || fileEntries.length,
    message: `已恢复 ${fileEntries.length} 个完整文件并封包为 ${recoveredName}，可以正常解压；` +
      '原临时文件未删除，确认无误后可自行删除',
  };
}

// 查某文件夹的未完成状态：有检查点报检查点；没有则探旧临时文件与成品 zip。
async function handleCheckpointStatus(message, ctx) {
  const folderId = message.folderId;
  if (!validDriveId(folderId)) {
    return { success: false, error: 'INVALID_FOLDER', message: 'Drive 文件夹链接不合法', ...bgVersionInfo() };
  }
  const cp = await loadCheckpoint(folderId);
  const zipName = sanitizePathSegment(
    String(message.zipName || (cp && cp.zipName) || 'Drive 文件夹').replace(/\.zip$/i, '')) + '.zip';
  const { dirHandle } = await resolveCheckpointDir(cp, message, ctx);
  let probe = { zipExists: false, zipSize: 0, crswapExists: false, crswapSize: 0, partialExists: false, partialSize: 0 };
  if (dirHandle) {
    const zipP = await probeFile(dirHandle, cp ? cp.finalName : zipName);
    const crP = await probeFile(dirHandle, (cp ? cp.partialName : zipName) + '.crswap');
    const paP = cp ? await probeFile(dirHandle, cp.partialName) : { exists: false, size: 0 };
    probe = {
      zipExists: zipP.exists, zipSize: zipP.size,
      crswapExists: crP.exists, crswapSize: crP.size,
      partialExists: paP.exists, partialSize: paP.size,
    };
  }
  let legacy = (!cp && (probe.crswapExists || probe.partialExists))
    ? { zipName, crswapSize: probe.crswapSize || probe.partialSize }
    : null;
  if (!cp && !legacy) {
    const legacyDir = await findLegacyTempDir(message, ctx, zipName);
    if (legacyDir.found) {
      legacy = { zipName, crswapSize: legacyDir.found.size, subfolder: legacyDir.subfolder || '' };
    }
  }
  return {
    success: true, checkpoint: checkpointSummary(cp), legacy, probe,
    ...bgVersionInfo(),
  };
}

async function handleCheckpointAbandon(message, ctx) {
  const folderId = message.folderId;
  if (!validDriveId(folderId)) {
    return { success: false, error: 'INVALID_FOLDER', message: 'Drive 文件夹链接不合法' };
  }
  const cp = await loadCheckpoint(folderId);
  if (cp) {
    const { dirHandle } = await resolveCheckpointDir(cp, message, ctx);
    if (dirHandle) await cleanupCheckpointFiles(dirHandle, cp);
    await deleteCheckpoint(folderId);
    return { success: true, message: '已放弃未完成下载，临时文件和续传记录已删除' };
  }
  // 没有检查点的旧临时文件：用户确认放弃后才删 .crswap/.partial，
  // 绝不删同名成品 zip。
  const zipName = sanitizePathSegment(
    String(message.zipName || 'Drive 文件夹').replace(/\.zip$/i, '')) + '.zip';
  const legacyDir = await findLegacyTempDir(message, ctx, zipName);
  if (legacyDir.dirHandle && legacyDir.found) {
    try { await legacyDir.dirHandle.removeEntry(legacyDir.found.name); } catch (e) { /* ignore */ }
  }
  return { success: true, message: '已删除未完成的临时文件' };
}

// 文件夹打包任务登记（暂停按钮用）与进度事件（节流后发给页面）。
const folderJobs = new Map();
function makeProgressSender(jobId) {
  let lastAt = 0;
  let lastPhase = '';
  let lastIndex = -1;
  let lastCurrentKnownFor = -1;
  return (p) => {
    const now = Date.now();
    const indexChanged = typeof p.index === 'number' && p.index !== lastIndex;
    // 当前文件大小刚拿到时立刻发一次，页面行右侧马上能显示，不等节流窗口。
    const currentKnown = typeof p.currentTotalBytes === 'number' &&
      p.currentTotalBytes >= 0 && p.index !== lastCurrentKnownFor;
    if (p.phase === lastPhase && !indexChanged && !currentKnown && now - lastAt < 250) return;
    lastAt = now;
    lastPhase = p.phase;
    if (typeof p.index === 'number') lastIndex = p.index;
    if (currentKnown) lastCurrentKnownFor = p.index;
    try {
      const r = chrome.runtime.sendMessage({ action: 'folder-progress', jobId, ...p });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (e) { /* 页面不在了就算了 */ }
  };
}

async function handleDriveFolderDownload(message, ctx) {
  const folderId = message.folderId;
  const resourcekey = message.resourcekey || null;
  if (!validDriveId(folderId) || !validResourceKey(resourcekey)) {
    return { success: false, error: 'INVALID_FOLDER', message: 'Drive 文件夹链接不合法' };
  }
  const jobId = (typeof message.jobId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(message.jobId))
    ? message.jobId : 'job-' + Date.now();
  folderJobs.set(jobId, { pauseRequested: false });
  const shouldAbort = () => {
    const j = folderJobs.get(jobId);
    return !!(j && j.pauseRequested);
  };
  const onProgress = makeProgressSender(jobId);
  try {
    ctx = ctx || await resolveSaveContext(message);
    const existingCp = await loadCheckpoint(folderId);
    // 已封包只差最后一步：不用重新读清单，直接补改名/blob 下载。
    if (existingCp && (existingCp.state === 'sealed-fixed' ||
        existingCp.state === 'sealed-opfs')) {
      const { dirHandle } = await resolveCheckpointDir(existingCp, message, ctx);
      if (!dirHandle) {
        return {
          success: false, resumable: true, error: 'NO_FOLDER',
          sizeBytes: existingCp.downloadedBytes || 0,
          checkpoint: checkpointSummary(existingCp),
          message: '压缩包已打包好，但保存文件夹暂时打不开；请确认文件夹授权后点“继续未完成下载”',
        };
      }
      return await finalizeSealedPack(dirHandle, existingCp,
        { shouldAbort, onProgress }, existingCp.displayFolder);
    }
    let mode = ctx.mode;
    let handle = ctx.handle;
    let folderUsable = ctx.folderUsable;
    let subfolder = ctx.subfolder;
    let pathIndex = ctx.pathIndex;
    if (existingCp) {
      // 续传回到检查点记录的保存位置，不受本次点选/模式变化影响。
      subfolder = existingCp.subfolder || '';
      pathIndex = typeof existingCp.pathIndex === 'number' ? existingCp.pathIndex : pathIndex;
      if (existingCp.storageKind === 'fixed') {
        handle = await getDirHandleAt(pathIndex);
        const permission = handle ? await checkPermission(handle) : 'no-handle';
        folderUsable = !!handle && permission === 'granted';
        mode = 'folder';
        if (!folderUsable) {
          return {
            success: false, resumable: true,
            error: handle ? 'NO_PERMISSION' : 'NO_FOLDER',
            sizeBytes: existingCp.downloadedBytes || 0,
            checkpoint: checkpointSummary(existingCp),
            message: handle
              ? '未完成下载的保存文件夹授权已失效，请重新授权后再点“继续未完成下载”'
              : '未完成下载的保存文件夹找不到了，请在设置里重新选择后再继续',
          };
        }
      } else {
        folderUsable = false;
        mode = 'browser';
      }
    }
    if (mode === 'folder' && !folderUsable && !existingCp) {
      return handle
        ? { success: false, error: 'NO_PERMISSION', message: `「${ctx.displayName}」授权已失效，请重新授权` }
        : { success: false, error: 'NO_FOLDER', message: `「${ctx.displayName}」尚未设置，请先在设置中选择文件夹` };
    }
    onProgress({ phase: 'listing', foldersRead: 0, filesFound: 0 });
    let tree;
    try {
      tree = await getFolderTree(folderId, resourcekey, { shouldAbort, onProgress });
    } catch (e) {
      if (e && e.code === 'PAUSED') return pausedFolderResult(existingCp);
      return {
        success: false, resumable: !!existingCp,
        error: (e && e.code) || 'LIST_FAILED',
        sizeBytes: existingCp ? (existingCp.downloadedBytes || 0) : null,
        checkpoint: checkpointSummary(existingCp),
        message: zhMessage(e && e.message, '读取文件夹失败'),
      };
    }
    const zipName = sanitizePathSegment(tree.name || 'Drive 文件夹') + '.zip';
    const cpBase = {
      folderId, resourcekey, folderName: tree.name || '',
      zipName, pathIndex, totalFiles: tree.files.length,
      displayFolder: folderUsable
        ? (subfolder ? `${handle.name}/${subfolder}` : handle.name)
        : '浏览器默认下载文件夹',
    };
    if (folderUsable) {
      return await packToFixedFolder(tree, handle, zipName,
        { shouldAbort, onProgress }, subfolder, cpBase, existingCp);
    }
    return await packViaOpfsOrFallback(tree, zipName, {
      shouldAbort, onProgress, jobId,
      note: existingCp || mode === 'browser'
        ? null : `「${ctx.displayName}」尚未设置/授权，已改用浏览器下载`,
    }, subfolder, cpBase, existingCp);
  } finally {
    folderJobs.delete(jobId);
  }
}

// ── 消息路由 ────────────────────────────────────────────────────────────────
// 只回答本扩展自己的页面：sender.id 必须是本扩展的 id（A-02）。
// 未声明 externally_connectable 时外部页面/扩展本来就发不进来，
// 这里是纵深防御，与其他插件的审计结论保持一致。
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) {
    if (message && message.action === 'get-folder-status') sendResponse({ configured: false });
    else if (message && message.action === 'open-tab') sendResponse({ ok: false });
    else if (message && message.action === 'open-folder') sendResponse({ success: false, error: 'FORBIDDEN', message: '拒绝：发送方不是本扩展' });
    else if (message && message.action === 'download') sendResponse({ success: false, error: 'FORBIDDEN', message: '拒绝：发送方不是本扩展' });
    else if (message && message.action === 'list-drive-folder') sendResponse({ success: false, error: 'FORBIDDEN', message: '拒绝：发送方不是本扩展' });
    else if (message && message.action === 'folder-pause') sendResponse({ ok: false });
    else if (message && typeof message.action === 'string' &&
      message.action.startsWith('folder-')) {
      sendResponse({ success: false, error: 'FORBIDDEN', message: '拒绝：发送方不是本扩展' });
    }
    else if (message && message.type === 'checkUpdate') sendResponse({ ok: false, error: '拒绝：发送方不是本扩展' });
    return;
  }

  if (message.action === 'get-folder-status') {
    (async () => {
      const settings = await loadPathSettings();
      const mode = await getDownloadMode();
      const handles = await getAllDirHandles();
      const paths = [];
      for (let i = 0; i < PATH_SLOT_COUNT; i++) {
        const h = handles[i];
        paths.push({
          index: i,
          label: settings.labels[i],
          displayName: pathDisplayName(settings.labels[i], h ? h.name : ''),
          configured: !!h,
          name: h ? h.name : '',
          permission: h ? await checkPermission(h) : 'no-handle',
          isDefault: i === settings.defaultIndex,
        });
      }
      const requested = normalizePathIndex(message.pathIndex);
      const selectedIndex = requested === null ? settings.defaultIndex : requested;
      const sel = paths[selectedIndex];
      sendResponse({
        // 兼容字段：configured/name/permission 指所选路径（没传 pathIndex 时是默认路径）
        configured: sel.configured, name: sel.name, permission: sel.permission, mode,
        effectiveReady: mode !== 'folder' || sel.permission === 'granted',
        paths, selectedIndex, defaultIndex: settings.defaultIndex,
        namingRule: settings.namingRule, namingTemplate: settings.namingTemplate,
        subfolder: subfolderNameFor(settings),
        ...bgVersionInfo(),
      });
    })();
    return true;
  }

  if (message.action === 'open-tab') {
    if (message.url && validateHttpUrl(message.url)) openTab(message.url);
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'open-folder') {
    openDownloadFolder(message.downloadId).then(sendResponse);
    return true;
  }

  if (message.action === 'download') {
    beginLongJob();
    handleDownload(message)
      .then(sendResponse)
      .catch(() => sendResponse({
        success: false, error: 'INTERNAL',
        message: '下载被后台中断，已下载的部分已保留，可点“继续未完成下载”续传',
      }))
      .finally(endLongJob);
    return true;
  }

  if (message.action === 'list-drive-folder') {
    beginLongJob();
    handleListDriveFolder(message).then(sendResponse).finally(endLongJob);
    return true;
  }

  if (message.action === 'folder-checkpoint-status') {
    resolveSaveContext(message)
      .then((ctx) => handleCheckpointStatus(message, ctx))
      .then(sendResponse)
      .catch(() => sendResponse({ success: false, message: '查询未完成下载失败', ...bgVersionInfo() }));
    return true;
  }

  if (message.action === 'folder-checkpoints-list') {
    listCheckpoints()
      .then((cps) => sendResponse({
        success: true, checkpoints: cps.map(checkpointSummary), ...bgVersionInfo(),
      }))
      .catch(() => sendResponse({ success: false, checkpoints: [], ...bgVersionInfo() }));
    return true;
  }

  if (message.action === 'folder-checkpoint-abandon') {
    resolveSaveContext(message)
      .then((ctx) => handleCheckpointAbandon(message, ctx))
      .then(sendResponse)
      .catch(() => sendResponse({ success: false, message: '放弃未完成下载失败，请重试' }));
    return true;
  }

  if (message.action === 'folder-recover-legacy') {
    beginLongJob();
    const jobId = (typeof message.jobId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(message.jobId))
      ? message.jobId : 'recover-' + Date.now();
    resolveSaveContext(message)
      .then((ctx) => handleRecoverLegacy(message, ctx, makeProgressSender(jobId)))
      .then(sendResponse)
      .catch(() => sendResponse({
        success: false, error: 'RECOVER_FAILED',
        message: '恢复临时文件被中断，原临时文件已保留未删除，可重试恢复',
      }))
      .finally(endLongJob);
    return true;
  }

  if (message.action === 'folder-job-done') {
    // OPFS 封包交浏览器下载完成/确认后，页面通知删检查点与临时文件清理已做。
    if (validDriveId(message.folderId)) deleteCheckpoint(message.folderId);
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'folder-pause') {
    const job = folderJobs.get(message.jobId);
    if (job) job.pauseRequested = true;
    sendResponse({ ok: !!job });
    return false;
  }

  if (message.type === 'checkUpdate') {
    // 只回答本扩展自己的页面：sender.id 必须是本扩展的 id。
    if (!sender || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: '拒绝：发送方不是本扩展' });
      return;
    }
    checkRelease(!!message.force)
      .then((release) => sendResponse({ ok: true, release }))
      .catch((err) => sendResponse({ ok: false, error: zhMessage(err && err.message, '检查更新失败，请检查网络后重试') }));
    return true; // 异步回复
  }
});

async function handleDownload(message) {
  const ctx = await resolveSaveContext(message);
  if (message.kind === 'drive-folder') {
    return handleDriveFolderDownload(message, ctx);
  }
  const rawUrl = message.url || message.originalUrl;
  const parsed = validateHttpUrl(rawUrl);
  if (!parsed) {
    return { success: false, error: 'INVALID_URL', message: '不是可下载的 http/https 链接（已拒绝非网页协议）' };
  }
  const url = parsed.href;
  // fileId 只认合法 Drive id 形状：非法值不进预览页 URL 拼接、按通用链接处理。
  const fileId = validDriveId(message.fileId) ? message.fileId : null;
  const kind = fileId && isDriveHost(parsed.hostname) ? 'drive' : 'generic';
  const safeId = fileId || parsed.hostname.replace(/\W+/g, '_') || 'download';

  if (kind === 'drive' && fileId) {
    return handleDriveDownload(url, fileId, ctx);
  }
  return handleGenericDownload(url, safeId, ctx);
}

// ── Drive 路径：保留原有确认页跳过逻辑，只修一个误判 ───────────────────────
// 原版把 text/plain 也当确认页处理，Drive 上的 .txt/.csv 会被误判；
// 现在只有 text/html 才走确认页解析，text/plain 按文件写盘。
async function handleDriveDownload(url, fileId, ctx) {
  ctx = ctx || await resolveSaveContext(null);
  const mode = ctx.mode;
  const onBytes = makeByteProgressSender(ctx.progressKey);
  if (mode === 'browser') {
    const probed = await probeFileInfo(url, 10000);
    const filename = probed ? browserFilename(ctx.subfolder, probed.name) : undefined;
    if (onBytes && probed) onBytes(0, probed.sizeBytes);
    const r = await downloadViaBrowser(url, filename, probed ? probed.sizeBytes : null);
    if (r.success) return { ...r, folder: '浏览器默认下载文件夹' };
    return r;
  }

  const handle = ctx.handle;
  const pathLabel = ctx.displayName;
  if (!handle) {
    if (mode === 'folder') {
      return { success: false, error: 'NO_FOLDER', message: `「${pathLabel}」尚未设置，请先在设置中选择文件夹` };
    }
    const r = await downloadViaBrowser(url, undefined);
    if (r.success) return { ...r, folder: '浏览器默认下载文件夹', note: `「${pathLabel}」尚未设置，已改用浏览器下载` };
    return r;
  }
  if (ctx.permission !== 'granted') {
    if (mode === 'folder') {
      return { success: false, error: 'NO_PERMISSION', message: `「${pathLabel}」授权已失效，请重新授权` };
    }
    const r = await downloadViaBrowser(url, undefined);
    if (r.success) return { ...r, folder: '浏览器默认下载文件夹', note: `「${pathLabel}」授权已失效，已改用浏览器下载` };
    return { success: false, error: 'NO_PERMISSION', message: `「${pathLabel}」授权已失效，请重新授权` };
  }

  let resp;
  try {
    resp = await fetch(url, { credentials: 'include' });
  } catch (e) {
    const r = await downloadViaBrowser(url, undefined);
    if (r.success) return { ...r, folder: '浏览器默认下载文件夹', note: '直接请求失败，已改用浏览器下载' };
    return { success: false, error: 'FETCH_FAILED', message: zhMessage(e.message, '网络请求失败，请检查网络后重试') };
  }
  if (!resp.ok) {
    return { success: false, error: 'HTTP_' + resp.status, message: `服务器返回 HTTP ${resp.status}` };
  }

  let contentType = (resp.headers.get('content-type') || '').toLowerCase();
  let bypassedInterstitial = false;

  if (isHtmlContentType(contentType)) {
    const html = await resp.text().catch(() => '');
    const confirmUrl = extractConfirmDownloadUrl(html);
    let bypassed = false;
    if (confirmUrl) {
      try {
        const resp2 = await fetch(confirmUrl, { credentials: 'include' });
        const ct2 = (resp2.headers.get('content-type') || '').toLowerCase();
        if (resp2.ok && !isHtmlContentType(ct2)) {
          resp = resp2;
          contentType = ct2;
          bypassed = true;
          bypassedInterstitial = true;
        } else {
          try { resp2.body && resp2.body.cancel(); } catch (e) { /* ignore */ }
        }
      } catch (e) { /* 走兜底 */ }
    }
    if (!bypassed) {
      const viewUrl = `https://drive.google.com/file/d/${fileId}/view`;
      openTab(viewUrl);
      const quotaHint = looksLikeQuotaExceeded(html)
        ? '（看起来是该文件今日下载次数已用完，需要等待或更换账号，无法自动跳过）'
        : '（确认页结构变化导致无法自动识别，已在新分页打开，请手动点击“仍然下载”）';
      return {
        success: false, skipped: true, error: 'INTERSTITIAL',
        message: `无法自动跳过确认页，已在新分页打开，请手动下载 ${quotaHint}`,
        viewUrl,
      };
    }
  }

  const cd = resp.headers.get('content-disposition');
  const filename = sanitizeName(inferFilename({
    disposition: cd, finalUrl: resp.url || url, contentType,
    fallbackBase: fileId,
  }) || `${fileId}.bin`);
  if (onBytes) onBytes(0, parseContentLength(resp.headers));
  const written = await writeResponseToFolder(resp, handle, filename, fileId,
    { subfolder: ctx.subfolder, onBytes });
  if (written.success) written.bypassedInterstitial = bypassedInterstitial;
  return written;
}

// ── 通用路径：任意 http/https 文件链接 ──────────────────────────────────────
async function handleGenericDownload(url, safeId, ctx) {
  ctx = ctx || await resolveSaveContext(null);
  const mode = ctx.mode;
  const onBytes = makeByteProgressSender(ctx.progressKey);

  // 浏览器下载模式：不碰固定文件夹，直接交给浏览器。
  if (mode === 'browser') {
    const probed = await probeFileInfo(url, 10000);
    const filename = probed ? browserFilename(ctx.subfolder, probed.name) : undefined;
    if (onBytes && probed) onBytes(0, probed.sizeBytes);
    const r = await downloadViaBrowser(url, filename, probed ? probed.sizeBytes : null);
    if (r.success) return { ...r, folder: '浏览器默认下载文件夹' };
    return r;
  }

  // auto / folder：所选路径可用就写入它，否则 auto 兜底浏览器下载并说明。
  const handle = ctx.handle;
  const pathLabel = ctx.displayName;

  if (!ctx.folderUsable) {
    if (mode === 'folder') {
      return handle
        ? { success: false, error: 'NO_PERMISSION', message: `「${pathLabel}」授权已失效，请重新授权` }
        : { success: false, error: 'NO_FOLDER', message: `「${pathLabel}」尚未设置，请先在设置中选择文件夹` };
    }
    const probed = await probeFileInfo(url, 10000);
    const filename = probed ? browserFilename(ctx.subfolder, probed.name) : undefined;
    if (onBytes && probed) onBytes(0, probed.sizeBytes);
    const r = await downloadViaBrowser(url, filename, probed ? probed.sizeBytes : null);
    if (r.success) {
      return { ...r, folder: '浏览器默认下载文件夹', note: `「${pathLabel}」尚未设置/授权，已改用浏览器下载` };
    }
    return r;
  }

  let resp;
  try {
    resp = await fetch(url, { credentials: 'include' });
  } catch (e) {
    const r = await downloadViaBrowser(url, undefined);
    if (r.success) return { ...r, folder: '浏览器默认下载文件夹', note: '直接请求失败，已改用浏览器下载' };
    return { success: false, error: 'FETCH_FAILED', message: zhMessage(e.message, '网络请求失败，请检查网络后重试') };
  }
  if (!resp.ok) {
    return { success: false, error: 'HTTP_' + resp.status, message: `服务器返回 HTTP ${resp.status}（需要登录或链接已失效时，可点 ↗ 在新分页打开查看）` };
  }

  const contentType = resp.headers.get('content-type') || '';
  // HTML = 网页/登录页/错误页，不是文件：不写盘，改开新分页让用户看。
  if (isHtmlContentType(contentType)) {
    try { resp.body && resp.body.cancel(); } catch (e) { /* ignore */ }
    openTab(url);
    return {
      success: false, skipped: true, error: 'NOT_A_FILE',
      message: '该链接返回的是网页（不是文件），已在新分页打开；如需保存网页内容请在新分页中手动处理',
      viewUrl: url,
    };
  }

  const cd = resp.headers.get('content-disposition');
  const filename = sanitizeName(inferFilename({
    disposition: cd, finalUrl: resp.url || url, contentType, fallbackBase: safeId,
  }));
  if (onBytes) onBytes(0, parseContentLength(resp.headers));
  return writeResponseToFolder(resp, handle, filename, safeId,
    { subfolder: ctx.subfolder, onBytes });
}
