// MailHub — 本地邮件服务
// 提供 REST API：账号管理、文件夹、邮件列表/正文、发送、OAuth 授权

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { ImapFlow } = require('imapflow');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const { simpleParser } = require('mailparser');

const store = require('./store');
const { PROVIDERS, guessProvider, getProvider } = require('./providers');
const oauth = require('./oauth');
const { externalFetch, proxyForHost } = require('./net');

const app = express();
const PORT = 8787;

// 已删除/移出的 (账号, 文件夹, UID) 墓碑：
// IMAP 删除或移动后，服务器状态同步可能有延迟；并发拉取也可能拿到删除前的旧列表。
// 记录墓碑可避免已删除邮件在下一次拉取时重新出现在列表中。
const REMOVED_TTL = 24 * 60 * 60 * 1000;
const recentlyRemoved = new Map();
function removedKey(accountId, folder, uid) {
  return String(accountId) + '|' + String(folder || 'INBOX') + '|' + String(uid);
}
function isRecentlyRemoved(accountId, folder, uid) {
  const k = removedKey(accountId, folder, uid);
  const at = recentlyRemoved.get(k);
  if (at == null) return false;
  if (Date.now() - at > REMOVED_TTL) { recentlyRemoved.delete(k); return false; }
  return true;
}
function markRemoved(accountId, folder, uid) {
  recentlyRemoved.set(removedKey(accountId, folder, uid), Date.now());
  if (recentlyRemoved.size > 5000) {
    for (const [k, at] of recentlyRemoved) {
      if (Date.now() - at > REMOVED_TTL) recentlyRemoved.delete(k);
    }
  }
}
function unmarkRemoved(accountId, folder, uid) {
  recentlyRemoved.delete(removedKey(accountId, folder, uid));
}

app.use(cors());
app.use(express.json({ limit: '20mb' }));

// Google 使用环回地址 http://localhost:8787 作为回调（不带路径），
// 因此需要在网站根路径识别授权码；普通首页访问不受影响。
function oauthResultPage(ok, message) {
  const title = ok ? '授权成功' : '授权失败';
  const color = ok ? '#0f9d58' : '#e03e3e';
  const hint = ok
    ? '可以关闭这个窗口，回到 MailHub 继续了。'
    : '请回到 MailHub，在账号上点「重新授权」再试一次。';
  return '<!doctype html><meta charset="utf-8"><div style="font-family:system-ui;padding:48px;text-align:center">' +
    '<h2 style="color:' + color + '">' + title + '</h2>' +
    '<p style="color:#787774">' + String(message).replace(/</g, '&lt;') + '</p>' +
    '<p style="color:#787774">' + hint + '</p></div>';
}

async function finishOAuthFlow(code, state, error, source) {
  console.log('[oauth] callback', source || '', {
    hasCode: !!code, hasError: !!error,
    state: state ? String(state).slice(0, 8) + '…' : '(missing)'
  });
  const done = oauth.getCompleted(state);
  if (done) {
    console.log('[oauth] duplicate callback, already completed');
    return done;
  }
  let accountId = null;
  try {
    const rec = oauth.getPending(state);
    accountId = rec?.accountId;
    if (error) throw new Error('授权被拒绝: ' + error);
    if (!code) throw new Error('未收到授权码');
    if (!rec) throw new Error('授权状态已失效，请重试');
    const s = store.loadStore();
    const cfg = { ...(s.oauth[rec.provider] || {}) };
    const tokens = await oauth.exchangeCode(rec.provider, code, state, cfg);
    if (rec.provider === 'google' && tokens.accessToken) {
      // Gmail IMAP 必须有 mail.google.com scope，否则会报 invalid_request
      try {
        const infoRes = await externalFetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(tokens.accessToken), {
          signal: AbortSignal.timeout(8000)
        });
        if (infoRes.ok) {
          const info = await infoRes.json();
          console.log('[oauth] google granted scope:', info.scope);
          if (info.scope && !String(info.scope).includes('https://mail.google.com/')) {
            throw new Error('Google 未授予邮件访问权限，请重新授权并勾选「读取、发送和管理邮件」');
          }
        }
      } catch (e) {
        if (e.message.includes('未授予邮件访问权限')) throw e;
      }
    }
    s.tokens[accountId] = { provider: rec.provider, ...tokens };
    const acc = s.accounts.find(a => a.id === accountId);
    if (acc) {
      acc.connected = true;
      // Google 登录账号可能和填写的地址不同，以实际授权账号为准
      if (rec.provider === 'google' && tokens.accessToken) {
        try {
          const res = await externalFetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: 'Bearer ' + tokens.accessToken },
            signal: AbortSignal.timeout(8000)
          });
          if (res.ok) {
            const info = await res.json();
            if (info.email) acc.email = info.email;
          }
        } catch (e) {}
      }
    }
    store.saveStore(s);
    resetSession(accountId); oauth.setResult(accountId, { authorized: true });
    const result = { ok: true, message: '账号已连接，可以关闭这个窗口了。' };
    oauth.setCompleted(state, result);
    return result;
  } catch (e) {
    console.error('[oauth] callback failed:', e.message);
    if (accountId) oauth.setResult(accountId, { authorized: false, error: errText(e) });
    return { ok: false, message: e.message };
  }
}

app.get('/', (req, res, next) => {
  if (!req.query.code && !req.query.error) return next();
  finishOAuthFlow(req.query.code, req.query.state, req.query.error, 'root')
    .then(r => res.type('html').send(oauthResultPage(r.ok, r.message)));
});

app.use(express.static(path.join(__dirname, 'public')));

// 图片代理：服务端抓取外部图片，绕过防盗链 / 混合内容限制
app.get('/api/image', async (req, res) => {
  try {
    const url = req.query.url;
    if (!url || !/^https?:\/\//i.test(url)) return res.status(400).end();
    const resp = await externalFetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      },
      signal: AbortSignal.timeout(12000)
    });
    if (!resp.ok) return res.status(502).end();
    const ct = resp.headers.get('content-type') || 'image/png';
    if (!ct.startsWith('image/')) return res.status(400).end();
    const buf = Buffer.from(await resp.arrayBuffer());
    res.set('Content-Type', ct);
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(buf);
  } catch (e) {
    res.status(502).end();
  }
});

// 附件落盘缓存：邮件正文解析时写入 data/attachments，服务重启后仍可下载
const ATTACH_DIR = path.join(store.DATA_DIR, 'attachments');
try { fs.mkdirSync(ATTACH_DIR, { recursive: true }); } catch (e) { console.error('附件目录创建失败:', e.message); }

const pendingAttachments=new Map(),activeFiles=new Map(),clearingFiles=new Map();
async function saveAttachment(filename,contentType,content){
  const key=crypto.createHash('sha256').update(JSON.stringify([filename,contentType])).update(content).digest('hex').slice(0,24);
  if(clearingFiles.has(key))await clearingFiles.get(key).catch(()=>{});
  if(pendingAttachments.has(key))return pendingAttachments.get(key);
  const job=(async()=>{
    const bin=path.join(ATTACH_DIR,key+'.bin'),meta=path.join(ATTACH_DIR,key+'.json');
    const stat=await fs.promises.stat(bin).catch(()=>null);
    if(stat?.size!==content.length)await fs.promises.writeFile(bin,content);
    if(!await fs.promises.stat(meta).catch(()=>null))await fs.promises.writeFile(meta,JSON.stringify({filename:filename||'附件',contentType,savedAt:Date.now()}));
    return key;
  })();
  pendingAttachments.set(key,job);
  try{return await job;}finally{pendingAttachments.delete(key);}
}

// ---------- 工具 ----------
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// imapflow 的认证错误 message 可能为空，真实原因在 oauthError / response / _err 里
function errText(e) {
  if (!e) return '';
  const parts = [
    e.message,
    e.oauthError ? 'OAuth: ' + JSON.stringify(e.oauthError) : '',
    e.response,
    e._err && (e._err.message || e._err.code)
  ].filter(Boolean);
  return parts.join(' | ') || String(e);
}

function findAccount(id) {
  const s = store.loadStore();
  return s.accounts.find(a => a.id === id);
}

function safeAccount(a) {
  if (!a) return a;
  return {
    id: a.id,
    email: a.email,
    name: a.name,
    provider: a.provider,
    authMode: a.authMode,
    color: a.color,
    initials: a.initials,
    oauthProvider: a.oauthProvider,
    icon: a.icon || null,
    iconColor: a.iconColor || null,
    connected: a.connected !== false
  };
}

// 获取账号的有效 accessToken（OAuth 时按需刷新）
async function getAccessToken(account) {
  const s = store.loadStore();
  let tok = s.tokens[account.id];
  if (!tok) throw new Error('未找到该账号的授权，请重新授权');
  if (tok.expiry && tok.expiry - 60000 < Date.now()) {
    const cfg = { ...(s.oauth[tok.provider] || {}) };

    if (tok.clientId) cfg.clientId = tok.clientId;
    if (tok.clientSecret) cfg.clientSecret = tok.clientSecret;
    if (tok.tenant) cfg.tenant = tok.tenant;
    if (!cfg.clientId) cfg.clientId = tok.provider === 'google' ? oauth.DEFAULT_GOOGLE_CLIENT_ID : oauth.DEFAULT_MS_CLIENT_ID;
    const acc = s.accounts.find(a => a.id === account.id);
    if (acc && acc.oauthTenant && !tok.tenant) cfg.tenant = acc.oauthTenant;
    const refreshed = await oauth.refreshAccessToken(tok.provider, tok.refreshToken, cfg);
    tok = { ...tok, ...refreshed };
    s.tokens[account.id] = tok;
    store.saveStore(s);
  }
  return tok.accessToken;
}

// 构造 imapflow 连接配置
async function imapConfig(account) {
  const prov = getProvider(account.provider);
  const host = account.imapHost || prov.imap.host;
  const cfg = {
    host,
    port: account.imapPort || prov.imap.port,
    secure: prov.imap.secure !== undefined ? prov.imap.secure : true,
    logger: false,
    connectionTimeout: 25000,
    greetingTimeout: 25000
  };
  const proxy = proxyForHost(host);
  if (proxy) cfg.proxy = proxy;
  if (account.authMode === 'oauth') {
    cfg.auth = { user: account.email, accessToken: await getAccessToken(account) };
  } else {
    cfg.auth = { user: account.email, pass: account.password };
  }
  return cfg;
}

const {createPool,createParts}=require('./imap-runtime');
const sessions=createPool(async account=>{
  const client=new ImapFlow({...await imapConfig(account),autoIdleDelay:1500});
  // 复用当前已选中收件箱的连接，不额外登录或主动打断正在进行的操作。
  client.on('exists',({path,count,prevCount})=>{
    if(String(path).toUpperCase()==='INBOX'&&count>prevCount)app.emit('inbox-growth',account.id);
  });
  return client;
});

const parts=createParts();
const withImap=sessions.use;
function resetSession(id){sessions.invalidate(id);parts.forget(id);}
app.get('/api/part/:ticket',(req,res)=>parts.stream(req.params.ticket,res,{findAccount,use:withImap,checkValidity}));

function decodeHeader(str) {
  if (!str) return '';
  return str;
}

function parseAddrList(list) {
  if (!list || !Array.isArray(list)) return [];
  return list.map(a => ({ name: a.name || '', address: a.address || '' }));
}

function cleanHtml(html) {
  if (!html) return '';
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatDate(d) {
  if (!d) return '';
  try {
    const date = new Date(d);
    const now = new Date();
    if (date.getFullYear() !== now.getFullYear()) return date.getFullYear()+"年"+(date.getMonth()+1)+"月"+date.getDate()+"日";
    const sameDay = date.toDateString() === now.toDateString();
    if (sameDay) {
      return date.toTimeString().slice(0, 5);
    }
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  } catch (e) {
    return '';
  }
}

// ---------- API: 服务商预设 ----------
app.get('/api/providers', (req, res) => {
  res.json({ ok: true, providers: PROVIDERS });
});

app.post('/api/guess-provider', (req, res) => {
  const { email } = req.body || {};
  res.json({ ok: true, provider: guessProvider(email) });
});

// ---------- API: 账号管理 ----------
app.get('/api/accounts', (req, res) => {
  const s = store.loadStore();
  res.json({ ok: true, accounts: s.accounts.map(safeAccount) });
});

app.post('/api/accounts', async (req, res) => {
  try {
    const s = store.loadStore();
    const b = req.body || {};
    if (!b.email) return res.status(400).json({ ok: false, error: '缺少邮箱地址' });

    const prov = getProvider(b.provider);
    const acc = {
      id: uid(),
      email: b.email,
      name: b.name || b.email.split('@')[0],
      provider: b.provider || guessProvider(b.email),
      authMode: b.authMode || prov.authMode,
      imapHost: b.imapHost || prov.imap.host,
      imapPort: b.imapPort || prov.imap.port,
      smtpHost: b.smtpHost || prov.smtp.host,
      smtpPort: b.smtpPort || prov.smtp.port,
      password: b.password || '',
      oauthProvider: prov.oauthProvider || null,
      oauthTenant: prov.oauthTenant || null,
      color: b.color || '#2383e2',
      initials: b.initials || b.email.slice(0, 2).toUpperCase(),
      connected: false
    };
    s.accounts.push(acc);
    store.saveStore(s);
    res.json({ ok: true, account: safeAccount(acc) });
  } catch (e) {
    res.status(500).json({ ok: false, error: errText(e) });
  }
});

// 更新账号显示信息（名称 / 图标 / 颜色），不改动连接凭据
app.patch('/api/accounts/:id', (req, res) => {
  const s = store.loadStore();
  const acc = s.accounts.find(a => a.id === req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const b = req.body || {};
  if (typeof b.name === 'string') {
    const name = b.name.trim();
    if (!name) return res.status(400).json({ ok: false, error: '名称不能为空' });
    acc.name = name.slice(0, 40);
  }
  if (typeof b.icon === 'string') {
    if (b.icon && !/^[a-z0-9_-]{1,32}$/.test(b.icon)) return res.status(400).json({ ok: false, error: '图标标识无效' });
    acc.icon = b.icon || null;
  }
  if (typeof b.color === 'string' && /^#[0-9a-f]{6}$/i.test(b.color)) acc.color = b.color;
  store.saveStore(s);
  res.json({ ok: true, account: safeAccount(acc) });
});

app.delete('/api/accounts/:id', (req, res) => {
  const s = store.loadStore();
  s.accounts = s.accounts.filter(a => a.id !== req.params.id);
  resetSession(req.params.id);
  delete s.tokens[req.params.id];
  store.saveStore(s);
  res.json({ ok: true });
});

// 测试账号连接
app.post('/api/accounts/:id/test', async (req, res) => {
  const acc = findAccount(req.params.id);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  try {
    await withImap(acc, async (client) => {
      await client.list();
    },{fresh:true});
    const s = store.loadStore();
    const target = s.accounts.find(a => a.id === acc.id);
    if (target) target.connected = true;
    store.saveStore(s);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: '连接失败：' + errText(e) });
  }
});

// ---------- API: OAuth ----------
app.get('/api/oauth/config', (req, res) => {
  const s = store.loadStore();
  const cfg = s.oauth || {};
  res.json({
    ok: true,
    config: {
      microsoft: {
        clientId: cfg.microsoft?.clientId || '',
        tenant: cfg.microsoft?.tenant || 'common',
        configured: !!(cfg.microsoft?.clientId),
        defaultClientId: oauth.DEFAULT_MS_CLIENT_ID
      },
      google: {
        clientId: cfg.google?.clientId || '',
        configured: !!(cfg.google?.clientId && cfg.google?.clientSecret),
        defaultClientId: oauth.DEFAULT_GOOGLE_CLIENT_ID,
        redirectUri: oauth.GOOGLE_REDIRECT_URI
      }
    }
  });
});

app.post('/api/oauth/config', (req, res) => {
  const s = store.loadStore();
  const b = req.body || {};
  if (b.microsoft) s.oauth.microsoft = { ...s.oauth.microsoft, ...b.microsoft };
  if (b.google) s.oauth.google = { ...s.oauth.google, ...b.google };
  store.saveStore(s);
  res.json({ ok: true });
});

// 发起授权：302 跳转到服务商授权页（前端用 window.open 打开）
app.get('/api/oauth/login', (req, res) => {
  try {
    const { provider, accountId } = req.query;
    const s = store.loadStore();
    const cfg = { ...(s.oauth[provider] || {}) };
    if (!cfg.clientId) {
      if (provider === 'microsoft') cfg.clientId = oauth.DEFAULT_MS_CLIENT_ID;
      else if (provider === 'google') cfg.clientId = oauth.DEFAULT_GOOGLE_CLIENT_ID;
      else return res.status(400).send('请先在设置里填写该服务商的 OAuth 应用密钥（Client ID）');
    }
    if (!cfg.clientId) return res.status(400).send("请先配置 OAuth 应用密钥");
    // 账号自带租户（个人版 consumers / 公司版 organizations）优先
    const acc = s.accounts.find(a => a.id === accountId);
    if (acc && acc.oauthTenant) cfg.tenant = acc.oauthTenant;
    if (acc && acc.email) cfg.loginHint = acc.email;
    oauth.clearResult(accountId);
    const { url } = oauth.buildAuthUrl(provider, cfg, accountId);
    res.redirect(url);
  } catch (e) {
    res.status(500).send(e.message);
  }
});

// 发起 Google 登录（返回授权页地址，前端用系统默认浏览器打开）
app.get('/api/oauth/google/start', (req, res) => {
  try {
    const accountId = req.query.accountId;
    const s = store.loadStore();
    const acc = s.accounts.find(a => a.id === accountId);
    if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
    const cfg = { ...(s.oauth.google || {}) };
    if (!cfg.clientId || !cfg.clientSecret) return res.status(400).json({ok:false,error:"请先在添加邮箱账号窗口配置 Google OAuth 应用密钥"});
    if (acc.email) cfg.loginHint = acc.email;
    oauth.clearResult(accountId);
    const { url } = oauth.buildAuthUrl('google', cfg, accountId);
    res.json({ ok: true, url });
  } catch (e) {
    res.status(500).json({ ok: false, error: errText(e) });
  }
});

// 授权回调（Microsoft 等使用带路径的回调地址）
app.get('/oauth/callback', async (req, res) => {
  const r = await finishOAuthFlow(req.query.code, req.query.state, req.query.error, 'oauth/callback');
  res.type('html').send(oauthResultPage(r.ok, r.message));
});

// 前端轮询授权结果（网页回调流程）
app.get('/api/oauth/status', (req, res) => {
  const r = oauth.getResult(req.query.accountId);
  res.json({ ok: true, ...r });
});

// ---------- Device Code 授权（免注册 Azure 应用，推荐）----------

app.post('/api/oauth/device/start', async (req, res) => {
  try {
    const accountId = req.body?.accountId;
    const s = store.loadStore();
    const acc = s.accounts.find(a => a.id === accountId);
    if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });

    const cfg = { ...(s.oauth.microsoft || {}) };
    if (!cfg.clientId) return res.status(400).json({ok:false,error:"请先在添加邮箱账号窗口配置 Microsoft 应用 ID"});
    if (acc.oauthTenant) cfg.tenant = acc.oauthTenant;
    oauth.clearResult(accountId);
    const info = await oauth.startDeviceCode('microsoft', cfg, accountId);
    res.json({ ok: true, ...info });
  } catch (e) {
    res.status(400).json({ ok: false, error: errText(e) });
  }
});

// 轮询：用户在微软页面输码后拿到 token 并存盘
app.post('/api/oauth/device/poll', async (req, res) => {
  try {
    const accountId = req.body?.accountId;
    const result = await oauth.pollDeviceCode(accountId);
    if (result.status === 'ok') {
      const s = store.loadStore();
      s.tokens[accountId] = { provider: 'microsoft', ...result.tokens };
      const acc = s.accounts.find(a => a.id === accountId);
      if (acc) acc.connected = true;
      store.saveStore(s);
      resetSession(accountId); oauth.setResult(accountId, { authorized: true });
    } else if (result.status === 'denied') {
      oauth.setResult(accountId, { authorized: false, error: '授权被拒绝' });
    }
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: errText(e) });
  }
});

// 查询是否已有进行中的 device 会话（刷新页面后恢复用）
app.get('/api/oauth/device/status', (req, res) => {
  res.json({ ok: true, active: oauth.hasDeviceSession(req.query.accountId) });
});

// ---------- API: 文件夹 ----------
app.get('/api/folders', async (req, res) => {
  const acc = findAccount(req.query.account);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  try {
    const boxes = await withImap(acc, async (client) => {
      const list = await client.list();
      function flatten(tree, out) {
        (tree || []).forEach(b => {
          out.push({ name: b.name, path: b.path, specialUse: b.specialUse || null });
          if (b.children) flatten(b.children, out);
        });
      }
      const out = [];
      flatten(list, out);
      return out;
    });
    res.json({ ok: true, folders: boxes });
  } catch (e) {
    res.status(400).json({ ok: false, error: errText(e) });
  }
});

// ---------- API: 特殊文件夹映射（跨账号统一视图用）----------
// 返回每个账号的 sent/drafts/archive/trash 文件夹路径，兼容不同服务商的命名差异
app.get('/api/special-folders', async (req, res) => {
  const s = store.loadStore();
  const result = {};
  await Promise.all(s.accounts.map(async (acc) => {
    try {
      const boxes = await withImap(acc, async (client) => {
        const list = await client.list();
        const found = { sent: null, drafts: null, archive: null, trash: null, junk: null };
        function walk(tree) {
          (tree || []).forEach(b => {
            const su = String(b.specialUse || '');
            const nm = String(b.name || '');
            const path = b.path;
            if (!found.sent && (/\\Sent/i.test(su) || /已发送|sent (?:mail|messages|items)|^sent$/i.test(nm))) found.sent = path;
            if (!found.drafts && (/\\Drafts/i.test(su) || /草稿|^drafts$/i.test(nm))) found.drafts = path;
            if (!found.archive && (/\\Archive/i.test(su) || /归档|archive/i.test(nm))) found.archive = path;
            if (!found.trash && (/\\Trash/i.test(su) || /已删除|回收站|deleted (?:messages|items)|^trash$/i.test(nm))) found.trash = path;
            if (!found.junk && (/\\Junk/i.test(su) || /垃圾邮件|垃圾箱|广告邮件|^junk(?: email)?$|^spam$/i.test(nm))) found.junk = path;
            if (b.children) walk(b.children);
          });
        }
        walk(list);
        return found;
      });
      result[acc.id] = boxes;
    } catch (e) {
      result[acc.id] = { sent: null, drafts: null, archive: null, trash: null, junk: null, error: errText(e) };
    }
  }));
  res.json({ ok: true, folders: result });
});

// ---------- API: 邮件列表 ----------
app.get('/api/messages', async (req, res) => {
  const acc = findAccount(req.query.account);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const folder = req.query.folder || 'INBOX';
  const limit=Math.max(1,Math.min(parseInt(req.query.limit)||40,200));
  const before=Number(req.query.before)||0;
  let hasMore=false,validity,cursor,complete=false,unseen=null;
  try {
    const messages=await withImap(acc,async client=>{
      const box=await client.mailboxOpen(folder);
      validity=box.uidValidity?.toString();
      if(folder==='INBOX'){
        try{
          const status=await client.status(folder,{unseen:true});
          if(Number.isSafeInteger(status?.unseen)&&status.unseen>=0)unseen=status.unseen;
        }catch{} // 部分服务商不允许对当前文件夹执行 STATUS
      }
      const out=[];
      let range,byUid=false;
      if(before){
        checkValidity(box,req.query.validity);
        if(!Number.isSafeInteger(before)||before<2)return [];
        const ids=await client.search({uid:'1:'+(before-1)},{uid:true});
        if(!Array.isArray(ids))throw Error('无法获取历史邮件');
        if(!ids.length)return [];
        ids.sort((a,b)=>a-b);hasMore=ids.length>limit;range=ids.slice(-limit).join(',');byUid=true;
      }else{
        const total=box.exists;
        if(!Number.isSafeInteger(total))throw Error('无法读取邮件数');
        hasMore=total>limit;complete=!hasMore;
        if(!total)return [];
        range=Math.max(1,total-limit+1)+':'+total;
      }
      for await(const msg of client.fetch(range,{
        uid: true, size:true, envelope: true, flags: true, bodyStructure: true, internalDate: true,
        headers: ['References']
      },{uid:byUid})){
        cursor=Math.min(cursor??Infinity,msg.uid);
        // 跳过已标记删除但尚未 expunge 的邮件，以及本机刚删除/移出的邮件
        if ((msg.flags || []).has('\\Deleted')) continue;
        if (isRecentlyRemoved(acc.id, folder, msg.uid)) continue;
        out.push(messageSummary(acc,folder,validity,msg));
      }
      return out.reverse();
    },{inbox:folder==='INBOX'});
    // 能成功收信说明账号可用，自动标记为已连接
    try {
      const s = store.loadStore();
      const target = s.accounts.find(a => a.id === acc.id);
      if (target && !target.connected) {
        target.connected = true;
        store.saveStore(s);
      }
    } catch (_) {}
    res.json({ok:true,messages,complete,hasMore,cursor,validity,unseen});
  } catch (e) {
    res.status(400).json({ ok: false, error: errText(e) });
  }
});

// ENVELOPE 不含 References 头；多跳会话在 QQ / Gmail / Outlook 上常依赖它关联。
function parseReferences(raw){
  const text=Buffer.isBuffer(raw)?raw.toString('utf8'):String(raw||'');
  return [...text.matchAll(/<[^<>\r\n]+>/g)].map(m=>m[0]).slice(0,64);
}
function messageSummary(acc,folder,validity,msg){
  const from = parseAddrList(msg.envelope?.from)[0] || {};
  return {
    uid:msg.uid,validity,folder,bytes:msg.size||0,
    messageId:msg.envelope?.messageId||'',inReplyTo:msg.envelope?.inReplyTo||'',
    references:parseReferences(msg.headers),
    from: { name: from.name || from.address || '(未知)', address: from.address || '' },
    to: parseAddrList(msg.envelope?.to),
    subject: decodeHeader(msg.envelope?.subject) || '(无主题)',
    date: formatDate(msg.internalDate || msg.envelope?.date),
    ts: new Date(msg.internalDate || msg.envelope?.date || 0).getTime(),
    unread: !(msg.flags || []).has('\\Seen'),
    starred: (msg.flags || []).has('\\Flagged'),
    hasAttachment:hasAttachment(msg.bodyStructure),
    accountId: acc.id,
    accountEmail: acc.email,
    accountColor: acc.color
  };
}
function hasAttachment(part){
  if(!part)return false;
  return String(part.disposition).toLowerCase()==='attachment'||!!(part.dispositionParameters?.filename||part.parameters?.name)||!!part.childNodes?.some(hasAttachment);
}

// ---------- API: 邮件正文 ----------
app.get('/api/message', async (req, res) => {
  const acc = findAccount(req.query.account);
  if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
  const folder = req.query.folder || 'INBOX';
  const uid = Number(req.query.uid);
  if (!uid) return res.status(400).json({ ok: false, error: '缺少邮件 UID' });
  try {
    const msg = await withImap(acc, async (client) => {
      if(res.destroyed)return null;
      const box=client.mailbox?.path===folder?client.mailbox:await client.mailboxOpen(folder);
      checkValidity(box,req.query.validity);
      const query={uid:true,envelope:true,internalDate:true,headers:['References']};
      let parsed,full;
      if(req.query.parts==='1'){
        full=await client.fetchOne(String(uid),{...query,bodyStructure:true},{uid:true});
        if(!full||full.uid!==uid||res.destroyed)return null;
        const identity={accountId:acc.id,folder,uid,validity:box.uidValidity?.toString()};
        parsed=await parts.read(client,full,identity,stripTags).catch(e=>{
          if(!client.usable)throw e;
          return null;
        });
      }
      if(!parsed){
        if(res.destroyed)return null;
        full=await client.fetchOne(String(uid),{...query,source:true},{uid:true});
        if(!full||full.uid!==uid||!full.source)return null;
        parsed=await simpleParser(full.source);
      }
      const from = parseAddrList(full.envelope?.from)[0] || {};
      // 把内联图片（cid:xxx）替换成 data URI，让前端能直接显示
      let html = parsed.html || '';
      const inlineImages = (parsed.attachments || []).filter(a => a.cid && a.contentType && a.contentType.startsWith('image/'));
      for (const img of inlineImages) {
        const cid = String(img.cid).replace(/^<|>$/g, '');
        const dataUri = `data:${img.contentType};base64,${img.content.toString('base64')}`;
        html = html.replace(new RegExp(`cid:${escapeRegExp(cid)}`, 'gi'), dataUri);
      }
      // 外部图片 URL 改走本地代理（绕过防盗链 / 浏览器拦截）
      html = html.replace(/(<img\b[^>]*\bsrc\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi,
        (m, pre, q, src) => `${pre}${q}/api/image?url=${encodeURIComponent(src)}${q}`);
      // 普通附件（不含内联图片），缓存内容供下载
      const attachments=parsed.lazy||await Promise.all((parsed.attachments||[]).filter(a=>!a.cid||a.contentDisposition==='attachment').map(async a=>{
          const key=await saveAttachment(a.filename,a.contentType||'application/octet-stream',a.content);
          return {
            key,
            filename: a.filename || '附件',
            contentType: a.contentType,
            size: a.size
          };
        }));
      return {
        uid: full.uid,
        folder,
        messageId: full.envelope?.messageId||'',
        inReplyTo: full.envelope?.inReplyTo||'',
        references: parseReferences(full.headers),
        from: { name: from.name || from.address || '(未知)', address: from.address || '' },
        to: parseAddrList(full.envelope?.to),
        cc: parseAddrList(full.envelope?.cc),
        subject: parsed.subject || decodeHeader(full.envelope?.subject) || '(无主题)',
        date: formatDate(full.internalDate || full.envelope?.date),
        text: parsed.text || '',
        html: req.query.layout==='isolated'?html:cleanHtml(html),
        attachments,
        accountId: acc.id,
        accountEmail: acc.email
      };
    });
    if (!msg) return res.status(404).json({ ok: false, error: '邮件不存在' });
    res.json({ ok: true, message: msg });
  } catch (e) {
    res.status(400).json({ ok: false, error: errText(e) });
  }
});

function stripTags(html) {
  return String(html || '')
    .replace(/<(style|script|head)\b[^>]*>[\s\S]*?<\/\1>/gi,'')
    .replace(/<\/(?:div|tr|h[1-6]|li)>/gi,'\n')
    .replace(/<\/t[dh]>/gi,'\t')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

// ---------- API: 发送邮件 ----------
app.post('/api/send', async (req, res) => {
  try {
    const s = store.loadStore();
    const b = req.body || {};
    const acc = s.accounts.find(a => a.id === b.accountId);
    if (!acc) return res.status(404).json({ ok: false, error: '账号不存在' });
    if (!b.to) return res.status(400).json({ ok: false, error: '缺少收件人' });
    if (!b.subject && !b.text) return res.status(400).json({ ok: false, error: '邮件内容为空' });

    const prov = getProvider(acc.provider);
    let auth;
    if (acc.authMode === 'oauth') {
      const token = await getAccessToken(acc);
      const tokRec = s.tokens[acc.id] || {};
      auth = {
        type: 'OAuth2',
        user: acc.email,
        accessToken: token,
        clientId: tokRec.clientId || s.oauth[acc.oauthProvider]?.clientId || oauth.DEFAULT_GOOGLE_CLIENT_ID,
        clientSecret: tokRec.clientSecret || s.oauth[acc.oauthProvider]?.clientSecret || undefined
      };
    } else {
      auth = { user: acc.email, pass: acc.password };
    }

    const smtpHost = acc.smtpHost || prov.smtp.host;
    const smtpProxy = proxyForHost(smtpHost);
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: acc.smtpPort || prov.smtp.port,
      secure: prov.smtp.secure,
      auth,
      ...(smtpProxy ? { proxy: smtpProxy } : {})
    });

    const mailData = {
      from: `"${acc.name}" <${acc.email}>`,
      to: b.to,
      cc: b.cc || '',
      subject: b.subject || '(无主题)',
      text: b.text || stripTags(b.html || ''),
      html: b.html || undefined,
      inReplyTo: b.inReplyTo || undefined,
      references: b.references || undefined
    };

    // 先编译出标准 RFC822 报文，发送和写入"已发送"共用同一份，避免重复编码差异
    let raw;
    try {
      const composer = new MailComposer(mailData);
      raw = await new Promise((resolve, reject) => {
        composer.compile().build((err, msg) => err ? reject(err) : resolve(msg));
      });
    } catch (e) {
      // 编译失败则退化为让 nodemailer 自行组装
      raw = null;
    }

    const recipients = (String(b.to || '') + ',' + String(b.cc || '')).match(/[^<>,\s]+@[^<>,\s]+/g) || [];
    if (raw) {
      await transporter.sendMail({ raw, envelope: { from: acc.email, to: recipients } });
    } else {
      await transporter.sendMail(mailData);
    }

    // 发送成功后写入 IMAP 的"已发送"文件夹（失败不影响发送结果）
    if (raw) {
      try {
        await withImap(acc, async (client) => {
          const boxes = await client.list();
          let sentPath = null;
          function walk(list) {
            for (const box of list || []) {
              const su = String(box.specialUse || '');
              if (!sentPath && (/\\Sent/i.test(su) || /已发送|sent messages|^sent$/i.test(box.name))) {
                sentPath = box.path;
              }
              if (box.children) walk(box.children);
            }
          }
          walk(boxes);
          if (sentPath) {
            await client.append(sentPath, raw, ['\\Seen']);
          }
        });
      } catch (_) {}
    }

    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: '发送失败：' + errText(e) });
  }
});

// One mailbox session per batch. Never guess a destination UID or fall back to permanent deletion.
function checkValidity(box, expected) {
  if (expected && String(box?.uidValidity) !== String(expected)) throw Error('文件夹已重建，请刷新后重试');
}
async function changeMessages(req,res,operation) {
  const body=req.body||{}, acc=findAccount(body.accountId);
  if(!acc) return res.status(404).json({ok:false,error:'账号不存在'});
  const folder=body.folder||'INBOX', uids=Array.isArray(body.uids)?body.uids:[body.uid];
  if(!uids.length || uids.length>500 || uids.some(uid=>!Number.isSafeInteger(uid)||uid<1)) return res.status(400).json({ok:false,error:'无效邮件编号'});
  try {
    const result=await withImap(acc, async client=>{
      const box=await client.mailboxOpen(folder);
      checkValidity(box,body.validity);
      let target=body.target;
      if(operation==='delete') {
        const boxes=await client.list();
        if(!Array.isArray(boxes)) throw Error('无法确认回收站');
        const trash=boxes.find(b=>String(b.specialUse).toLowerCase()==='\\trash') || boxes.find(b=>/^(已删除邮件|已删除|回收站|trash|deleted items|deleted messages)$/i.test(b.name));
        target=trash?.path;
        if(!target) throw Error('没有找到回收站，已停止删除');
      }
      const moved=operation==='delete'||operation==='move';
      if(moved && (!target||target===folder)) throw Error('目标文件夹不可用');
      const results=[];
      // Individual outcomes allow partial rollback without reconnecting per message.
      for(const uid of new Set(uids)) {
        try {
          if(moved) {
            // Avoid library fallback that can expunge unrelated deleted flags.
            let move;
            if(client.capabilities.has('MOVE')||client.enabled?.has('IMAP4REV2')||(client.capabilities.has('IMAP4rev2')&&!client.capabilities.has('IMAP4rev1'))){
              move=await client.messageMove(String(uid),target,{uid:true});
            }else{
              if(!client.capabilities.has('UIDPLUS'))throw Error('服务器不支持安全移动，请使用网页版操作');
              move=await client.messageCopy(String(uid),target,{uid:true});
              if(!move?.uidMap?.get(uid))throw Error('无法确认目标副本，未删除原件，请刷新核对');
              if(!await client.messageDelete(String(uid),{uid:true}))throw Error('已复制但移除原件失败，请刷新核对');
            }
            if(!move) throw Error('移动失败，请刷新核对');
            const dest=Number(move.uidMap?.get(uid)??move.uidMap?.get(String(uid)));
            const targetUid=Number.isSafeInteger(dest)&&dest>0?dest:null;
            markRemoved(acc.id,folder,uid);
            if(targetUid) unmarkRemoved(acc.id,target,targetUid);
            results.push({ok:true,uid,folder,target,targetUid,targetValidity:move.uidValidity?.toString(),moved:true,trash:operation==='delete'?target:undefined});
          } else {
            const star=operation==='mark-star',add=star?!!body.starred:operation==='mark-read';
            const ok=await client[add?'messageFlagsAdd':'messageFlagsRemove'](String(uid),[star?'\\Flagged':'\\Seen'],{uid:true});
            if(!ok) throw Error('标记未完成');
            results.push({ok:true,uid});
          }
        } catch(e) {results.push({ok:false,uid,error:errText(e)});}
      }
      return results;
    });
    if(!Array.isArray(body.uids))return res.status(result[0].ok?200:400).json(result[0]);
    res.json({ok:true,results:result});
  }catch(e){res.status(400).json({ok:false,error:errText(e)});}
}
for(const op of ['move','delete','mark-read','mark-unread','mark-star'])app.post('/api/'+op,(req,res)=>changeMessages(req,res,op));

// ---------- API: 下载附件 ----------
app.get('/api/attachment/:key', (req, res) => {
  const key = req.params.key;
  if (!/^[a-f0-9]{24}$/i.test(key)) return res.status(400).send('附件标识无效');
  const metaPath = path.join(ATTACH_DIR, key + '.json');
  const filePath = path.join(ATTACH_DIR, key + '.bin');
  if (!fs.existsSync(metaPath) || !fs.existsSync(filePath)) return res.status(404).send('附件不存在');
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    res.set('Content-Type', meta.contentType);
    res.set('Content-Disposition', 'attachment; filename*=UTF-8\'\'' + encodeURIComponent(meta.filename));
    activeFiles.set(key,(activeFiles.get(key)||0)+1);
    res.once('close',()=>{const n=activeFiles.get(key)-1;if(n)activeFiles.set(key,n);else activeFiles.delete(key);});
    res.sendFile(filePath);
  } catch (e) {
    res.status(500).send('读取附件失败');
  }
});

// 搜索按账号、文件夹和 UID 分页，正文由 IMAP SEARCH 匹配，不预下载附件。
app.get('/api/history-folders',async(req,res)=>{
  const acc=findAccount(req.query.account);
  if(!acc)return res.status(404).json({ok:false,error:'账号不存在'});
  try{
    const folders=await withImap(acc,async c=>(await c.list()).filter(b=>!b.flags?.has('\\Noselect')&&!b.flags?.has('\\NonExistent')).map(b=>b.path));
    res.json({ok:true,folders:[...new Set(['INBOX',...folders.filter(f=>f.toUpperCase()!=='INBOX')])]});
  }catch(e){res.status(502).json({ok:false,error:errText(e)});}
});
app.post('/api/history',async(req,res)=>{
  const b=req.body||{},acc=findAccount(b.account),folder=b.folder||'INBOX';
  if(!acc)return res.status(404).json({ok:false,error:'账号不存在'});
  try{
    const query={deleted:false};
    if(b.subject)query.subject=String(b.subject).trim().slice(0,240);
    if(b.q)query.text=String(b.q).trim().slice(0,300);
    if(b.from)query.from=String(b.from).trim().slice(0,200);
    function date(s,end){
      if(!/^\d{4}-\d{2}-\d{2}$/.test(s))throw Error('日期格式错误');
      const d=new Date(s+'T00:00:00Z');
      if(!Number.isFinite(+d))throw Error('日期格式错误');
      if(end)d.setUTCDate(d.getUTCDate()+1);
      return d;
    }
    if(b.start)query.since=date(b.start,false);
    if(b.end)query.before=date(b.end,true);
    if(b.start&&b.end&&b.start>b.end)throw Error('日期范围无效');
    if(b.cursor){
      if(!Number.isSafeInteger(b.cursor)||b.cursor<2||!b.validity)throw Error('搜索已过期，请重新搜索');
      query.uid='1:'+(b.cursor-1);
    }
    const result=await withImap(acc,async client=>{
      const box=await client.mailboxOpen(folder,{readOnly:true});
      checkValidity(box,b.validity);
      const validity=box.uidValidity?.toString();
      const ids=await client.search(query,{uid:true});
      if(!Array.isArray(ids))throw Error('服务器未返回搜索结果');
      const page=ids.filter(uid=>!b.cursor||uid<b.cursor).sort((a,b)=>b-a).slice(0,b.attachments?100:40);
      const messages=[];
      if(page.length&&!res.destroyed){
        for await(const msg of client.fetch(page.join(','),{uid:true,envelope:true,flags:true,bodyStructure:true,internalDate:true,headers:['References']},{uid:true})){
          if(msg.flags?.has('\\Deleted')||isRecentlyRemoved(acc.id,folder,msg.uid))continue;
          const attachment=hasAttachment(msg.bodyStructure);
          if(b.attachments&&!attachment)continue;
          if(b.exactSender&&b.from&&String(parseAddrList(msg.envelope?.from)[0]?.address||'').trim().toLowerCase()!==String(b.from).trim().toLowerCase())continue;
          messages.push(messageSummary(acc,folder,validity,msg));
        }
      }
      return {messages,validity,cursor:page.length<ids.length&&page.at(-1)>1?page.at(-1):null};
    },{search:true});
    res.json({ok:true,...result});
  }catch(e){res.status(502).json({ok:false,error:errText(e)});}
});

// 仅管理本客户端生成的成对附件文件，保留下载目录和无法识别的旧文件。
async function inspectAttachments(clear=false){
  const names=new Set(await fs.promises.readdir(ATTACH_DIR));
  let bytes=0,count=0,expired=0,removed=0,skipped=0;
  const cutoff=Date.now()-30*86400000;
  for(const name of names){
    if(!/^[a-f0-9]{24}\.bin$/.test(name))continue;
    const key=name.slice(0,-4);
    if(!names.has(key+'.json')||pendingAttachments.has(key))continue;
    const file=path.join(ATTACH_DIR,name),meta=path.join(ATTACH_DIR,key+'.json');
    try{
      const [stat,info]=await Promise.all([fs.promises.lstat(file),fs.promises.lstat(meta)]);
      if(!stat.isFile()||!info.isFile())continue;
      const old=Math.max(stat.mtimeMs,info.mtimeMs)<cutoff;
      if(old&&clear&&!pendingAttachments.has(key)&&!activeFiles.has(key)){
        const job=(async()=>{await fs.promises.unlink(file);await fs.promises.unlink(meta);})();
        clearingFiles.set(key,job);
        try{await job;removed++;continue;}finally{clearingFiles.delete(key);}
      }
      bytes+=stat.size+info.size;count++;if(old)expired++;
    }catch{skipped++;}
  }
  return {count,bytes,expired,removed,skipped};
}

app.get('/api/cache-info',async(req,res)=>{
  try{res.json({ok:true,...await inspectAttachments()});}
  catch{res.status(500).json({ok:false,error:'无法统计附件缓存'});}
});
let cacheBusy=false;
app.post('/api/cache-prune',async(req,res)=>{
  if(!req.headers.origin||req.headers.origin!=='http://'+req.headers.host||req.body?.days!==30)return res.sendStatus(403);
  if(cacheBusy)return res.status(409).json({ok:false,error:'正在清理'});
  cacheBusy=true;
  try{res.json({ok:true,...await inspectAttachments(true)});}
  catch{res.status(500).json({ok:false,error:'清理未完成，请重试'});}
  finally{cacheBusy=false;}
});


// ---------- 健康检查 ----------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'notion-mail-local', version: require('./package.json').version });
});

if (require.main === module) {
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`\n  MailHub 已启动`);
    console.log(`  打开浏览器访问: http://127.0.0.1:${PORT}`);
    console.log(`  按 Ctrl+C 停止服务\n`);
  });
}

module.exports = app;
