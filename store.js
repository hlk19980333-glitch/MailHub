// 本地数据存储：账号 + OAuth 应用配置 + token
// 网页版与桌面版统一使用同一个用户数据目录，避免账号“消失”

const fs = require('fs');
const os = require('os');
const path = require('path');

const LEGACY_DATA_DIR = path.join(__dirname, 'data');
const LEGACY_STORE_FILE = path.join(LEGACY_DATA_DIR, 'store.json');

function defaultDataDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'notion-mail-local', 'mail-data');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'notion-mail-local', 'mail-data');
  }
  return path.join(os.homedir(), '.config', 'notion-mail-local', 'mail-data');
}

const DATA_DIR = process.env.MAIL_DATA_DIR
  ? path.resolve(process.env.MAIL_DATA_DIR)
  : defaultDataDir();
const STORE_FILE = path.join(DATA_DIR, 'store.json');

const DEFAULT_STORE = {
  accounts: [],
  oauth: {
    microsoft: { clientId: '', tenant: 'common' },
    google: { clientId: '', clientSecret: '' }
  },
  tokens: {}
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function copyDirSync(src, dest) {
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirSync(from, to);
    else if (!fs.existsSync(to)) fs.copyFileSync(from, to);
  }
}

// 首次启动时，把旧项目内 data/store.json 的账号与 token 迁移到统一目录
function migrateLegacy() {
  if (path.resolve(LEGACY_DATA_DIR) === path.resolve(DATA_DIR)) return false;
  if (!fs.existsSync(LEGACY_STORE_FILE)) return false;

  let legacy;
  try {
    legacy = JSON.parse(fs.readFileSync(LEGACY_STORE_FILE, 'utf8'));
  } catch (e) {
    return false;
  }
  if (!Array.isArray(legacy.accounts) || !legacy.accounts.length) return false;

  // 目标已有账号时不覆盖，避免把用户在桌面版上的改动冲掉
  if (fs.existsSync(STORE_FILE)) {
    try {
      const current = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      if (Array.isArray(current.accounts) && current.accounts.length) return false;
    } catch (e) {}
  }

  ensureDataDir();
  fs.copyFileSync(LEGACY_STORE_FILE, STORE_FILE);
  const legacyAttach = path.join(LEGACY_DATA_DIR, 'attachments');
  if (fs.existsSync(legacyAttach)) {
    copyDirSync(legacyAttach, path.join(DATA_DIR, 'attachments'));
  }
  console.log('[store] 已从旧目录导入账号配置:', LEGACY_STORE_FILE);
  return true;
}

function loadStore() {
  migrateLegacy();
  try {
    if (!fs.existsSync(STORE_FILE)) {
      ensureDataDir();
      fs.writeFileSync(STORE_FILE, JSON.stringify(DEFAULT_STORE, null, 2), 'utf8');
      return JSON.parse(JSON.stringify(DEFAULT_STORE));
    }
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_STORE,
      ...parsed,
      oauth: { ...DEFAULT_STORE.oauth, ...(parsed.oauth || {}) },
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      tokens: parsed.tokens || {}
    };
  } catch (e) {
    return JSON.parse(JSON.stringify(DEFAULT_STORE));
  }
}

function save(data) {
  ensureDataDir();
  fs.writeFileSync(STORE_FILE, JSON.stringify(data, null, 2), 'utf8');
}

module.exports = {
  loadStore,
  save,
  saveStore: save,
  DATA_DIR,
  STORE_FILE,
  LEGACY_DATA_DIR,
  DEFAULT_STORE
};
