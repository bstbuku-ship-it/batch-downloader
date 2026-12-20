// shared.js — 下载页 / 设置页 / 后台共用的保存路径与子文件夹命名规则。
// 三个上下文都加载这一份，避免规则在三处各写一份、改一处漏一处。
//
// 保存路径：一共 3 个槽位。槽位 0 沿用老键 dirHandle（见 idb.js），
// 老用户已选的文件夹自动成为第一个保存位置，不用重新授权；槽位 1/2 用新键。
// 显示名默认直接用文件夹名；只有用户自己在设置里改过名字才存自定义名，
// 存量默认标签（路径一/路径二/路径三）视为未自定义。哪个是默认、命名规则
// 存在 chrome.storage.local。

const PATH_SLOT_COUNT = 3;
// 构建标识：页面打开时记住自己这一版，后台回复带上它这一版；
// 下载中途插件被更新/重载时两边对不上，页面能明确提示版本不一致。
const BD_BUILD_ID = '2026-12-19-test5';
const PATH_DEFAULT_LABELS = ['路径一', '路径二', '路径三'];
const PATH_SETTINGS_KEY = 'bd_path_settings';
const NAMING_RULES = ['mmdd', 'full-date', 'yyyymmdd', 'none', 'custom'];
const NAMING_DEFAULT_TEMPLATE = '素材-[完整日期]';

function normalizePathIndex(v) {
  const n = typeof v === 'number' ? v : parseInt(v, 10);
  return (Number.isInteger(n) && n >= 0 && n < PATH_SLOT_COUNT) ? n : null;
}

function normalizePathSettings(raw) {
  const r = (raw && typeof raw === 'object') ? raw : {};
  const labels = [];
  for (let i = 0; i < PATH_SLOT_COUNT; i++) {
    const v = Array.isArray(r.labels) ? r.labels[i] : null;
    const s = typeof v === 'string' ? v.trim().slice(0, 30) : '';
    // 存量默认标签不是用户改的名字，迁移为未自定义（显示文件夹名）。
    labels.push(PATH_DEFAULT_LABELS.includes(s) ? '' : s);
  }
  const defaultIndex = normalizePathIndex(r.defaultIndex);
  const rule = NAMING_RULES.includes(r.namingRule) ? r.namingRule : 'mmdd';
  const template = typeof r.namingTemplate === 'string' && r.namingTemplate.trim()
    ? r.namingTemplate.slice(0, 80)
    : NAMING_DEFAULT_TEMPLATE;
  return {
    labels,
    defaultIndex: defaultIndex === null ? 0 : defaultIndex,
    namingRule: rule,
    namingTemplate: template,
  };
}

// 读路径设置（名称/默认位/命名规则）。无 storage 或读失败时用默认值，
// 默认值就是改版前的行为：默认第一个位置 + MMDD 日期子文件夹。
async function loadPathSettings() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      const r = await chrome.storage.local.get({ [PATH_SETTINGS_KEY]: null });
      return normalizePathSettings(r && r[PATH_SETTINGS_KEY]);
    }
  } catch (e) { /* 读不到就用默认 */ }
  return normalizePathSettings(null);
}

// 显示名：用户改过名字用改后的，没改过直接用文件夹名；未设置显示“未设置”。
function pathDisplayName(label, folderName) {
  const custom = typeof label === 'string' ? label.trim() : '';
  if (custom && !PATH_DEFAULT_LABELS.includes(custom)) return custom;
  const folder = typeof folderName === 'string' ? folderName.trim() : '';
  return folder || '未设置';
}

async function savePathSettings(settings) {
  const normalized = normalizePathSettings(settings);
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    await chrome.storage.local.set({ [PATH_SETTINGS_KEY]: normalized });
  }
  return normalized;
}

// ── 子文件夹命名 ────────────────────────────────────────────────────────────
// 自定义模板里用户点选插入的是友好片段 [年][月][日][完整日期][月日][时][分]，
// 不让用户手打 {yyyy} 这类写法；这里把片段换成真实数字。
const NAMING_TOKENS = ['[完整日期]', '[月日]', '[年]', '[月]', '[日]', '[时]', '[分]'];
const NAMING_INVALID_CHARS = /[\\/:*?"<>|\u0000-\u001F\u007F]/;

function validateNamingTemplate(template) {
  const t = String(template == null ? '' : template);
  if (!t.trim()) return { ok: false, error: '名字不能为空，点下面的按钮加日期，或自己打几个字' };
  if (NAMING_INVALID_CHARS.test(t)) {
    return { ok: false, error: '名字里不能有 / \\ : * ? " < > | 这些字符，请改掉后再保存' };
  }
  if (/^\.+$/.test(t.trim())) return { ok: false, error: '名字不能只有点号' };
  return { ok: true, error: '' };
}

function pad2(n) { return String(n).padStart(2, '0'); }

function renderNamingTemplate(template, date) {
  const d = (date && typeof date.getFullYear === 'function') ? date : new Date();
  const yyyy = String(d.getFullYear());
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  return String(template == null ? '' : template)
    .split('[完整日期]').join(`${yyyy}-${mm}-${dd}`)
    .split('[月日]').join(`${mm}${dd}`)
    .split('[年]').join(yyyy)
    .split('[月]').join(mm)
    .split('[日]').join(dd)
    .split('[时]').join(pad2(d.getHours()))
    .split('[分]').join(pad2(d.getMinutes()));
}

// 子文件夹名净化：非法字符、控制/双向字符变下划线，Windows 保留名加前缀，
// 尾部点号空格去掉。净化后为空返回 ''，调用方决定兜底。
function sanitizeSubfolderName(name) {
  const WINDOWS_RESERVED = new Set([
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
  ]);
  let cleaned = String(name == null ? '' : name)
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[\u200B-\u200D\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .replace(/^[. ]+/g, '')
    .replace(/[. ]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  if (WINDOWS_RESERVED.has(cleaned.toUpperCase())) cleaned = '_' + cleaned;
  if (cleaned.length > 100) cleaned = cleaned.slice(0, 100).replace(/[. ]+$/g, '');
  return cleaned;
}

// 按规则算子文件夹名。'none' 返回 ''（不建子文件夹）；
// 自定义模板算出来为空时兜底 MMDD，避免文件散落到路径根目录还不自知。
function subfolderNameFor(settings, date) {
  const s = normalizePathSettings(settings);
  const d = (date && typeof date.getFullYear === 'function') ? date : new Date();
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  switch (s.namingRule) {
    case 'none': return '';
    case 'full-date': return `${d.getFullYear()}-${mm}-${dd}`;
    case 'yyyymmdd': return `${d.getFullYear()}${mm}${dd}`;
    case 'custom': {
      const rendered = sanitizeSubfolderName(renderNamingTemplate(s.namingTemplate, d));
      return rendered || `${mm}${dd}`;
    }
    case 'mmdd':
    default:
      return `${mm}${dd}`;
  }
}
