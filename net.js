// 出站 HTTP 请求：自动使用代理，失败时直连兜底
// Node 内置 fetch 不读 HTTP_PROXY/HTTPS_PROXY，也不读 Windows 系统代理，这里显式交给 undici ProxyAgent。

const { execFileSync } = require('child_process');
const { ProxyAgent } = require('undici');

function windowsProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const script = [
      "$p=Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';",
      "if($p.ProxyEnable -eq 1){$p.ProxyServer}"
    ].join('');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 3000, windowsHide: true
    }).trim();
    if (!out) return '';
    // 可能是 http=host:port;https=host:port 形式
    const m = out.match(/(?:https?=)?([^;]+)/i);
    const raw = m ? m[1].trim() : out;
    if (!raw || raw === '<local>') return '';
    return raw.includes('://') ? raw : 'http://' + raw;
  } catch (e) {
    return '';
  }
}

const PROXY_URL = process.env.MAIL_PROXY ||
  windowsProxy() ||
  process.env.HTTPS_PROXY || process.env.https_proxy ||
  process.env.HTTP_PROXY || process.env.http_proxy || '';

const NO_PROXY = (process.env.NO_PROXY || process.env.no_proxy || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

const DEFAULT_BYPASS = ['localhost', '127.0.0.1', '::1', '192.168.', '10.', '172.16.', '172.17.',
  '172.18.', '172.19.', '172.20.', '172.21.', '172.22.', '172.23.', '172.24.',
  '172.25.', '172.26.', '172.27.', '172.28.', '172.29.', '172.30.', '172.31.'];

function bypassProxy(hostname) {
  const h = String(hostname || '').toLowerCase();
  const rules = NO_PROXY.concat(DEFAULT_BYPASS);
  return rules.some(rule => {
    if (rule === '*') return true;
    const bare = rule.replace(/^\./, '');
    return h === bare || h.startsWith(bare) || h.endsWith('.' + bare);
  });
}

function proxyFor(url) {
  if (!PROXY_URL) return null;
  try {
    const u = new URL(url);
    if (bypassProxy(u.hostname)) return null;
    return new ProxyAgent(PROXY_URL);
  } catch (e) {
    return null;
  }
}

async function externalFetch(url, options = {}) {
  const dispatcher = proxyFor(url);
  if (!dispatcher) return fetch(url, options);
  try {
    return await fetch(url, { ...options, dispatcher });
  } catch (e) {
    // 代理不可用时直连重试一次
    console.warn('[net] proxy request failed, retry direct:', e.message);
    return fetch(url, options);
  }
}

function proxyForHost(hostname) {
  if (!PROXY_URL || bypassProxy(hostname)) return null;
  return PROXY_URL;
}

module.exports = { externalFetch, PROXY_URL, proxyForHost };
