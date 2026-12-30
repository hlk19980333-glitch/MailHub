// 邮箱服务商 IMAP / SMTP 预设
// authMode: 'password'（授权码/应用密码）| 'oauth'（OAuth2）

const PROVIDERS = {
  qq: {
    name: 'QQ 邮箱',
    imap: { host: 'imap.qq.com', port: 993, secure: true },
    smtp: { host: 'smtp.qq.com', port: 465, secure: true },
    authMode: 'password',
    help: '需要在 QQ 邮箱网页版「设置 → 账户」开启 IMAP/SMTP 并生成授权码'
  },
  '163': {
    name: '网易 163 邮箱',
    imap: { host: 'imap.163.com', port: 993, secure: true },
    smtp: { host: 'smtp.163.com', port: 465, secure: true },
    authMode: 'password',
    help: '需要在 163 邮箱网页版「设置 → POP3/IMAP/SMTP」开启服务并设置客户端授权密码'
  },
  gmail: {
    name: 'Gmail',
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
    authMode: 'oauth',
    oauthProvider: 'google',
    help: '使用 Google 官方登录授权，不需要应用专用密码，也不用 Google 账号密码。'
  },
  outlook: {
    name: 'Outlook / Hotmail',
    imap: { host: 'outlook.office365.com', port: 993, secure: true },
    smtp: { host: 'smtp.office365.com', port: 587, secure: false },
    authMode: 'oauth',
    oauthProvider: 'microsoft',
    oauthTenant: 'consumers',
    help: '个人版 Outlook / Hotmail / Live 邮箱。微软已禁用密码登录，必须走 OAuth 授权。首次使用需先在下方「OAuth 应用密钥」里填一个 Client ID。'
  },
  office365: {
    name: '企业邮箱 (Microsoft 365)',
    imap: { host: 'outlook.office365.com', port: 993, secure: true },
    smtp: { host: 'smtp.office365.com', port: 587, secure: false },
    authMode: 'oauth',
    oauthProvider: 'microsoft',
    oauthTenant: 'organizations',
    help: '公司 Microsoft 365 邮箱，走 OAuth 授权。需公司管理员同意，或在 Azure 注册应用并填 Client ID 与租户 ID。'
  },
  custom: {
    name: '自定义 / 公司 IMAP',
    imap: { host: '', port: 993, secure: true },
    smtp: { host: '', port: 465, secure: true },
    authMode: 'password',
    help: '手动填写 IMAP / SMTP 服务器地址和端口'
  }
};

// 根据邮箱地址猜测服务商
function guessProvider(email) {
  if (!email || !email.includes('@')) return 'custom';
  const domain = email.split('@')[1].toLowerCase();
  if (domain === 'qq.com' || domain === 'foxmail.com') return 'qq';
  if (domain.endsWith('163.com') || domain.endsWith('126.com') || domain.endsWith('yeah.net')) return '163';
  if (domain === 'gmail.com' || domain === 'googlemail.com') return 'gmail';
  if (domain === 'outlook.com' || domain === 'hotmail.com' || domain === 'live.com' || domain === 'msn.com') return 'outlook';
  return 'custom';
}

function getProvider(key) {
  return PROVIDERS[key] || PROVIDERS.custom;
}

module.exports = { PROVIDERS, guessProvider, getProvider };
