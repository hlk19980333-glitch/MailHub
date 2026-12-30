// OAuth2 授权：Microsoft / Google
// 使用 Authorization Code + PKCE 流程；本地回调 http://127.0.0.1:8787/oauth/callback

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { externalFetch } = require('./net');

// pending 持久化：服务重启后授权状态不丢失
const PENDING_FILE = path.join(store.DATA_DIR, 'oauth-pending.json');
let persisted = {};
try { persisted = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8')) || {}; } catch (e) { persisted = {}; }
function persistPending() {
  try { fs.writeFileSync(PENDING_FILE, JSON.stringify(persisted, null, 2)); } catch (e) {}
}

const REDIRECT_URI = 'http://127.0.0.1:8787/oauth/callback';

// Application credentials are configured locally.
const DEFAULT_GOOGLE_CLIENT_ID = '';
const DEFAULT_GOOGLE_CLIENT_SECRET = '';
const GOOGLE_REDIRECT_URI = 'http://localhost:8787';
// 只申请邮件权限。混入 userinfo.email 会让 Google 把授权归一化为
// openid/email 基础登录 scope，导致 IMAP 报 invalid_request。
const GOOGLE_MAIL_SCOPES = 'https://mail.google.com/';

const DEFAULT_MS_CLIENT_ID = '';

// IMAP/SMTP 的 XOAUTH2 必须用 outlook.office.com 的完整 scope，
// 不能用 Graph 的 IMAP.AccessAsUser.All 简写，否则 token 无法登录 IMAP。
const MS_MAIL_SCOPES = [
  'openid',
  'profile',
  'offline_access',
  'https://outlook.office.com/IMAP.AccessAsUser.All',
  'https://outlook.office.com/SMTP.Send'
].join(' ');

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function createPKCE() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

// 待处理的授权请求（state -> {provider, verifier, accountId, ...}）
const pending = new Map();
Object.entries(persisted).forEach(([state, rec]) => {
  if (!rec.expiresAt || rec.expiresAt > Date.now()) pending.set(state, rec);
});
function setPending(state, rec) {
  const value = { ...rec, expiresAt: Date.now() + 15 * 60 * 1000 };
  pending.set(state, value);
  persisted[state] = value;
  persistPending();
}
function deletePending(state) {
  pending.delete(state);
  delete persisted[state];
  persistPending();
}

function buildAuthUrl(provider, cfg, accountId) {
  const { verifier, challenge } = createPKCE();
  const state = b64url(crypto.randomBytes(16));

  let url;
  if (provider === 'microsoft') {
    const tenant = cfg.tenant || 'common';
    const params = new URLSearchParams({
      client_id: cfg.clientId,
      response_type: 'code',
      redirect_uri: REDIRECT_URI,
      response_mode: 'query',
      scope: MS_MAIL_SCOPES,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    });
    // 个人版 Outlook/Hotmail 走 consumers 端点；公司 Microsoft 365 走组织租户或 common
    url = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize?${params}`;
  } else if (provider === 'google') {
    const params = new URLSearchParams({
      client_id: cfg.clientId,
      response_type: 'code',
      redirect_uri: GOOGLE_REDIRECT_URI,
      scope: GOOGLE_MAIL_SCOPES,
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    });
    if (cfg.loginHint) params.set('login_hint', cfg.loginHint);
    url = `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
  } else {
    throw new Error('不支持的 OAuth 提供商: ' + provider);
  }

  setPending(state, {
    provider, verifier, accountId, tenant: cfg.tenant,
    clientId: cfg.clientId || null,
    clientSecret: cfg.clientSecret || null,
    redirectUri: provider === 'google' ? GOOGLE_REDIRECT_URI : REDIRECT_URI
  });
  return { url, state };
}

// 记录授权结果（供前端轮询）：accountId -> { authorized, error }
const results = new Map();
function setResult(accountId, result) { results.set(accountId, result); }
function getResult(accountId) {
  const r = results.get(accountId);
  if (r && r.authorized) results.delete(accountId);
  return r || { authorized: false };
}
function clearResult(accountId) { results.delete(accountId); }
function getPending(state) {
  const rec = pending.get(state);
  if (!rec) return null;
  if (rec.expiresAt && rec.expiresAt < Date.now()) {
    deletePending(state);
    return null;
  }
  return rec;
}

// 已成功回调的结果：重复回调（多标签页）直接返回成功，不再报 state 失效
const completed = new Map();
function setCompleted(state, result) { completed.set(state, result); }
function getCompleted(state) { return completed.get(state) || null; }

async function exchangeCode(provider, code, state, cfg) {
  const rec = getPending(state);
  if (!rec) throw new Error('授权状态已失效，请重试');
  const verifier = rec.verifier;
  // 换 token 必须用与授权页相同的租户，否则会失败
  const effCfg = rec.tenant ? { ...cfg, tenant: rec.tenant } : cfg;

  let tokenUrl, body;
  if (provider === 'microsoft') {
    const tenant = effCfg.tenant || 'common';
    tokenUrl = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
    body = {
      client_id: rec.clientId || cfg.clientId,
      code,
      redirect_uri: rec.redirectUri || REDIRECT_URI,
      grant_type: 'authorization_code',
      code_verifier: verifier
    };
  } else if (provider === 'google') {
    tokenUrl = 'https://oauth2.googleapis.com/token';
    body = {
      client_id: rec.clientId || cfg.clientId || DEFAULT_GOOGLE_CLIENT_ID,
      client_secret: rec.clientSecret || cfg.clientSecret || DEFAULT_GOOGLE_CLIENT_SECRET,
      code,
      redirect_uri: rec.redirectUri || GOOGLE_REDIRECT_URI,
      grant_type: 'authorization_code',
      code_verifier: verifier
    };
  } else {
    throw new Error('不支持的 OAuth 提供商: ' + provider);
  }

  const res = await externalFetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body)
  });
  const json = await res.json();
  if (!res.ok || json.error) {
    // 换 token 失败时保留 pending，避免用户重试时 state 已被消费
    throw new Error('换取 token 失败: ' + (json.error_description || json.error || res.status));
  }
  deletePending(state);
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiry: Date.now() + (json.expires_in || 3600) * 1000,
    clientId: rec.clientId || cfg.clientId || null,
    clientSecret: rec.clientSecret || cfg.clientSecret || null
  };
}

async function refreshAccessToken(provider, refreshToken, cfg) {
  let tokenUrl, body;
  if (provider === 'microsoft') {
    const tenant = cfg.tenant || 'common';
    tokenUrl = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
    body = {
      client_id: cfg.clientId,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
      scope: MS_MAIL_SCOPES
    };
  } else if (provider === 'google') {
    tokenUrl = 'https://oauth2.googleapis.com/token';
    body = {
      client_id: cfg.clientId || DEFAULT_GOOGLE_CLIENT_ID,
      client_secret: cfg.clientSecret || DEFAULT_GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    };
  } else {
    throw new Error('不支持的 OAuth 提供商: ' + provider);
  }

  const res = await externalFetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body)
  });
  const json = await res.json();
  if (!res.ok || json.error) {
    throw new Error('刷新 token 失败: ' + (json.error_description || json.error || res.status));
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token || refreshToken,
    expiry: Date.now() + (json.expires_in || 3600) * 1000
  };
}

// ---------- Device Code 流程（免注册 Azure 应用）----------
// device code 会话：accountId -> { device_code, expires, interval, provider, tenant }
const deviceSessions = new Map();

// 发起 device code 授权，返回给用户看的验证码和登录网址
async function startDeviceCode(provider, cfg, accountId) {
  if (provider !== 'microsoft') throw new Error('device code 目前仅支持 Microsoft');
  const clientId = cfg.clientId || DEFAULT_MS_CLIENT_ID;
  const tenant = cfg.tenant || 'common';
  const res = await externalFetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/devicecode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, scope: MS_MAIL_SCOPES })
  });
  const json = await res.json();
  if (!res.ok || json.error) {
    throw new Error('发起授权失败: ' + (json.error_description || json.error || res.status));
  }
  deviceSessions.set(accountId, {
    device_code: json.device_code,
    clientId,
    tenant,
    expires: Date.now() + (json.expires_in || 900) * 1000,
    interval: json.interval || 5,
    provider
  });
  return {
    userCode: json.user_code,
    verificationUri: json.verification_uri || json.verification_url,
    message: json.message,
    expiresIn: json.expires_in || 900,
    interval: json.interval || 5
  };
}

// 轮询授权结果。返回 { status: 'pending'|'slow_down'|'denied'|'expired'|'ok', tokens? }
async function pollDeviceCode(accountId) {
  const rec = deviceSessions.get(accountId);
  if (!rec) return { status: 'expired' };
  if (Date.now() > rec.expires) {
    deviceSessions.delete(accountId);
    return { status: 'expired' };
  }
  const res = await externalFetch(`https://login.microsoftonline.com/${rec.tenant}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: rec.clientId,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: rec.device_code
    })
  });
  const json = await res.json();
  if (res.ok && json.access_token) {
    deviceSessions.delete(accountId);
    return {
      status: 'ok',
      tokens: {
        accessToken: json.access_token,
        refreshToken: json.refresh_token,
        expiry: Date.now() + (json.expires_in || 3600) * 1000,
        clientId: rec.clientId,
        tenant: rec.tenant
      }
    };
  }
  const err = json.error || '';
  if (err === 'authorization_pending') return { status: 'pending' };
  if (err === 'slow_down') return { status: 'slow_down' };
  if (err === 'access_denied') { deviceSessions.delete(accountId); return { status: 'denied' }; }
  if (err === 'expired_token' || err === 'invalid_client' || err === 'invalid_grant') {
    deviceSessions.delete(accountId);
    return { status: 'expired' };
  }
  return { status: 'pending' };
}

function hasDeviceSession(accountId) { return deviceSessions.has(accountId); }

module.exports = {
  buildAuthUrl, exchangeCode, refreshAccessToken, REDIRECT_URI,
  setResult, getResult, clearResult, getPending, setCompleted, getCompleted,
  DEFAULT_MS_CLIENT_ID, startDeviceCode, pollDeviceCode, hasDeviceSession,
  DEFAULT_GOOGLE_CLIENT_ID, DEFAULT_GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI, GOOGLE_MAIL_SCOPES
};
