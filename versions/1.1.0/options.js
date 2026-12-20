// options.js — 设置页：三个保存路径 + 子文件夹命名规则 + 下载方式。
// 路径句柄存 IndexedDB（槽位 0 沿用老键 dirHandle，老文件夹自动是第一个位置）；
// 路径名称/默认位/命名规则存 chrome.storage.local（见 shared.js）。

const pathCardsEl = document.getElementById('pathCards');
const modeStatus = document.getElementById('modeStatus');
const templateInput = document.getElementById('namingTemplate');
const namingWarn = document.getElementById('namingWarn');
const namingPreview = document.getElementById('namingPreview');
const customBox = document.getElementById('customBox');

let pathSettings = normalizePathSettings(null);
let pathHandles = [null, null, null];
let pathPerms = ['no-handle', 'no-handle', 'no-handle'];

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function refreshPaths() {
  pathSettings = await loadPathSettings();
  pathHandles = await getAllDirHandles();
  pathPerms = [];
  for (const h of pathHandles) {
    if (!h) { pathPerms.push('no-handle'); continue; }
    try { pathPerms.push(await h.queryPermission({ mode: 'readwrite' })); }
    catch (e) { pathPerms.push('error'); }
  }
  renderPathCards();
  renderNaming();
}

function renderPathCards() {
  if (!pathCardsEl) return;
  pathCardsEl.innerHTML = pathHandles.map((handle, i) => {
    const label = pathSettings.labels[i]; // 只有用户改过才有值，否则显示文件夹名
    const isDefault = i === pathSettings.defaultIndex;
    const placeholder = handle ? handle.name : '未设置';
    const head = `<div class="path-head">
        <span>📁</span>
        <input type="text" class="path-label-input" data-label-index="${i}" value="${escapeHtml(label)}" placeholder="${escapeHtml(placeholder)}" maxlength="30" title="默认显示文件夹名；想改名就输入，清空恢复文件夹名" />
        ${isDefault ? '<span class="default-badge">默认</span>' : ''}
      </div>`;
    if (!handle) {
      return `<div class="path-card empty">${head}
        <div class="path-folder">尚未设置</div>
        <div class="path-actions">
          <button type="button" class="btn btn-primary" data-action="choose" data-index="${i}">📂 添加路径</button>
          ${isDefault ? '' : `<button type="button" class="btn btn-secondary" data-action="default" data-index="${i}">设为默认</button>`}
        </div>
      </div>`;
    }
    const granted = pathPerms[i] === 'granted';
    return `<div class="path-card">${head}
      ${label ? `<div class="path-folder">文件夹：${escapeHtml(handle.name)}</div>` : ''}
      <div class="status-line ${granted ? 'ok' : 'warn'}">${granted ? '✓ 已授权，下载会自动存到这里' : '⚠ 授权已失效或文件夹不可用，请重新授权'}</div>
      <div class="path-actions">
        <button type="button" class="btn btn-secondary" data-action="choose" data-index="${i}">📂 更换文件夹</button>
        ${granted ? '' : `<button type="button" class="btn btn-warn" data-action="reauth" data-index="${i}">🔑 重新授权</button>`}
        ${isDefault ? '' : `<button type="button" class="btn btn-secondary" data-action="default" data-index="${i}">设为默认</button>`}
        <button type="button" class="btn btn-danger" data-action="delete" data-index="${i}">删除</button>
      </div>
    </div>`;
  }).join('');

  pathCardsEl.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => onPathAction(btn.dataset.action, parseInt(btn.dataset.index, 10)));
  });
  pathCardsEl.querySelectorAll('[data-label-index]').forEach((input) => {
    input.addEventListener('change', async () => {
      const i = parseInt(input.dataset.labelIndex, 10);
      const v = input.value.trim().slice(0, 30);
      // 清空、填回文件夹名、或填旧默认标签，都视为未自定义，恢复显示文件夹名。
      const folderName = pathHandles[i] ? pathHandles[i].name : '';
      pathSettings.labels[i] = (!v || v === folderName || PATH_DEFAULT_LABELS.includes(v)) ? '' : v;
      pathSettings = await savePathSettings(pathSettings);
      renderPathCards();
      renderNamingPreview();
    });
  });
}

async function onPathAction(action, index) {
  if (action === 'choose') {
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      await saveDirHandleAt(index, handle);
      await refreshPaths();
    } catch (e) {
      if (e.name !== 'AbortError') alert('选择文件夹失败：' + e.message);
    }
    return;
  }
  if (action === 'reauth') {
    const handle = pathHandles[index];
    if (!handle) return;
    try {
      const perm = await handle.requestPermission({ mode: 'readwrite' });
      await refreshPaths();
      if (perm !== 'granted') {
        alert('未获得授权，这个路径暂时用不了。也可以点“更换文件夹”重新选择。');
      }
    } catch (e) {
      alert('授权失败：' + e.message + '\n可以尝试点“更换文件夹”重新选择。');
    }
    return;
  }
  if (action === 'default') {
    pathSettings.defaultIndex = index;
    pathSettings = await savePathSettings(pathSettings);
    renderPathCards();
    renderNamingPreview();
    return;
  }
  if (action === 'delete') {
    await clearDirHandleAt(index);
    pathHandles[index] = null;
    pathSettings.labels[index] = ''; // 删掉后自定义名一并清掉，下次添加显示新文件夹名
    if (pathSettings.defaultIndex === index) {
      const next = pathHandles.findIndex((h) => !!h);
      pathSettings.defaultIndex = next === -1 ? 0 : next;
    }
    pathSettings = await savePathSettings(pathSettings);
    await refreshPaths();
  }
}

// ── 子文件夹命名规则 ────────────────────────────────────────────────────────
function renderNaming() {
  document.querySelectorAll('input[name="namingRule"]').forEach((el) => {
    el.checked = el.value === pathSettings.namingRule;
  });
  if (templateInput && document.activeElement !== templateInput) {
    templateInput.value = pathSettings.namingTemplate;
  }
  if (customBox) {
    customBox.style.opacity = pathSettings.namingRule === 'custom' ? '1' : '0.65';
  }
  renderNamingPreview();
}

function renderNamingPreview() {
  if (!namingPreview) return;
  const i = pathSettings.defaultIndex;
  const handle = pathHandles[i];
  const sub = subfolderNameFor(pathSettings);
  const base = pathDisplayName(pathSettings.labels[i], handle ? handle.name : '');
  namingPreview.textContent = sub
    ? `最终保存位置预览：${base} / ${sub} /`
    : `最终保存位置预览：${base} /（不建子文件夹）`;
}

function showNamingWarn(text) {
  if (!namingWarn) return;
  namingWarn.textContent = text || '';
  namingWarn.style.display = text ? 'flex' : 'none';
}

async function applyNaming(rule, template) {
  if (rule === 'custom') {
    const v = validateNamingTemplate(template);
    if (!v.ok) {
      showNamingWarn(v.error);
      return false;
    }
  }
  showNamingWarn('');
  pathSettings.namingRule = rule;
  if (typeof template === 'string') pathSettings.namingTemplate = template.slice(0, 80);
  pathSettings = await savePathSettings(pathSettings);
  renderNaming();
  return true;
}

document.querySelectorAll('input[name="namingRule"]').forEach((el) => {
  el.addEventListener('change', () => {
    applyNaming(el.value, templateInput ? templateInput.value : pathSettings.namingTemplate);
  });
});

if (templateInput) {
  templateInput.addEventListener('input', () => {
    // 在自定义框里打字/点选，就自动切到自定义规则；非法名字只提醒、不保存。
    const v = validateNamingTemplate(templateInput.value);
    if (!v.ok) {
      showNamingWarn(v.error);
      document.querySelectorAll('input[name="namingRule"]').forEach((el) => {
        el.checked = el.value === 'custom';
      });
      if (customBox) customBox.style.opacity = '1';
      return;
    }
    applyNaming('custom', templateInput.value);
  });
}

// 点选按钮：把 [年] 等友好片段插入光标处，不用手打格式。
document.querySelectorAll('[data-token]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!templateInput) return;
    const token = btn.dataset.token;
    const start = typeof templateInput.selectionStart === 'number'
      ? templateInput.selectionStart : templateInput.value.length;
    const end = typeof templateInput.selectionEnd === 'number'
      ? templateInput.selectionEnd : start;
    templateInput.value = templateInput.value.slice(0, start) + token + templateInput.value.slice(end);
    templateInput.focus();
    const pos = start + token.length;
    try { templateInput.setSelectionRange(pos, pos); } catch (e) { /* ignore */ }
    templateInput.dispatchEvent(new Event('input'));
  });
});

document.querySelectorAll('[data-example]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!templateInput) return;
    templateInput.value = btn.dataset.example;
    templateInput.focus();
    templateInput.dispatchEvent(new Event('input'));
  });
});

const clearTemplateBtn = document.getElementById('clearTemplateBtn');
if (clearTemplateBtn) {
  clearTemplateBtn.addEventListener('click', () => {
    if (!templateInput) return;
    templateInput.value = '';
    templateInput.focus();
    templateInput.dispatchEvent(new Event('input'));
  });
}

// ── 下载方式：存 chrome.storage.local，background 读取 ──
async function loadDownloadMode() {
  let mode = 'auto';
  try {
    const r = await chrome.storage.local.get({ downloadMode: 'auto' });
    if (r && (r.downloadMode === 'auto' || r.downloadMode === 'folder' || r.downloadMode === 'browser')) {
      mode = r.downloadMode;
    }
  } catch (e) { /* 无 storage 时默认 auto */ }
  document.querySelectorAll('input[name="downloadMode"]').forEach((el) => {
    el.checked = el.value === mode;
  });
}

document.querySelectorAll('input[name="downloadMode"]').forEach((el) => {
  el.addEventListener('change', async () => {
    try {
      await chrome.storage.local.set({ downloadMode: el.value });
      if (modeStatus) {
        modeStatus.textContent = '✓ 已保存：' + el.parentElement.textContent.trim();
        modeStatus.className = 'status-line ok';
      }
    } catch (e) {
      if (modeStatus) {
        modeStatus.textContent = '保存失败：' + (e.message || '未知错误');
        modeStatus.className = 'status-line warn';
      }
    }
  });
});

loadDownloadMode();
refreshPaths();
