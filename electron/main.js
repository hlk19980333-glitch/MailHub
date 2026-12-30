const { app, BrowserWindow, shell, ipcMain, Notification, Tray, Menu, powerMonitor, nativeImage } = require('electron');
const path = require('path');
const net = require('net');

// Keep the existing profile for local accounts, preferences and drafts.
app.setPath('userData', path.join(app.getPath('appData'), 'notion-mail-local'));
app.setName('MailHub');
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // 打包后数据写入用户目录，避免 Program Files 权限问题
  process.env.MAIL_DATA_DIR = path.join(app.getPath('userData'), 'mail-data');

  let server = null;
  let win = null;
  let tray = null;
  let quitting = false;
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png');

  const APP_ORIGINS = new Set(['http://127.0.0.1:8787', 'http://localhost:8787']);
  function isAppUrl(url) {
    try {
      const u = new URL(url);
      return APP_ORIGINS.has(u.origin) && !u.pathname.startsWith('/api/');
    } catch (e) { return false; }
  }
  function openExternalSafe(url) {
    const s = String(url || '');
    if (!/^(https?:|mailto:|tel:)/i.test(s)) return Promise.resolve(false);
    return shell.openExternal(s).then(() => true).catch(() => false);
  }

  function showWindow() {
    if (!win || win.isDestroyed()) {
      createWindow();
      return;
    }
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }

  // ---- 系统托盘：关闭窗口后常驻右下角，继续后台收信和通知 ----
  let baseIcon, unreadIcon, overlayIcon;
  function makeBadge(base) {
    const pixels=base?base.toBitmap():Buffer.alloc(32*32*4);
    for(let y=0;y<32;y++)for(let x=0;x<32;x++){
      const d=Math.hypot(x-(base?24:15.5),y-(base?8:15.5));
      if(d>(base?8:15))continue;
      // Windows nativeImage 使用 BGRA 像素
      pixels.writeUInt32LE(d>(base?6:13)?0xffffffff:0xff2383e2,(32*y+x)*4);
    }
    return nativeImage.createFromBitmap(pixels,{width:32,height:32});
  }
  ipcMain.handle('mail:unread', (event,count)=>{
    if(event.sender!==win?.webContents||!tray||!Number.isSafeInteger(count)||count<0)return;
    const label=count?'MailHub · '+count+' 封未读邮件':'MailHub';
    tray.setImage(count?unreadIcon:baseIcon);
    tray.setToolTip(label);
    if(process.platform==='win32')win.setOverlayIcon(count?overlayIcon:null,label);
  });
  function createTray() {
    if (tray) return;
    const icon = nativeImage.createFromPath(iconPath).resize({ width: 32, height: 32 });
    baseIcon=icon; unreadIcon=makeBadge(icon); overlayIcon=makeBadge();
    tray = new Tray(icon);
    tray.setToolTip('MailHub');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开 MailHub', click: showWindow },
      { type: 'separator' },
      { label: '退出', click: () => { quitting = true; app.quit(); } }
    ]));
    tray.on('click', () => {
      if (win && win.isVisible() && win.isFocused()) win.hide();
      else showWindow();
    });
    tray.on('double-click', showWindow);
  }

  function portOpen() {
    return new Promise(resolve => {
      const socket = net.connect(8787, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
  }

  function createWindow() {
    win = new BrowserWindow({
      width: 1280,
      height: 840,
      minWidth: 980,
      minHeight: 640,
      title: 'MailHub',
      icon: iconPath,
      webPreferences: {
        plugins:true,
        backgroundThrottling: false,
        nodeIntegration: false,
        contextIsolation: true,
        preload: path.join(__dirname, 'preload.js')
      }
    });
    win.setMenu(null);
    win.loadURL('http://127.0.0.1:8787');
    // 点关闭按钮只隐藏窗口，不退出进程；托盘图标继续常驻
    win.on('close', e => {
      if (!quitting) {
        e.preventDefault();
        win.hide();
      }
    });
    // 任何指向外部站点的主框架导航一律拦下，改用系统默认浏览器打开
    win.webContents.on('will-navigate', (e, url) => {
      if (!isAppUrl(url)) {
        e.preventDefault();
        openExternalSafe(url);
      }
    });
    // window.open / target="_blank" 同样交给默认浏览器
    win.webContents.setWindowOpenHandler(({ url }) => {
      openExternalSafe(url);
      return { action: 'deny' };
    });
  }

  const readers=new Set();
  ipcMain.handle('mail:reader',async(event,message)=>{
    if(!win||event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame)throw Error('无法打开独立窗口');
    const child=new BrowserWindow({width:860,height:840,minWidth:430,minHeight:420,show:false,
      title:'邮件',icon:iconPath,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,plugins:true,preload:path.join(__dirname,'preload.js')}});
    readers.add(child);child.once('closed',()=>readers.delete(child));child.setMenu(null);
    child.webContents.on('will-navigate',(e,url)=>{e.preventDefault();openExternalSafe(url);});
    child.webContents.setWindowOpenHandler(({url})=>{openExternalSafe(url);return {action:'deny'};});
    child.webContents.on('did-finish-load',()=>{
      if(!child.isDestroyed()){
        child.webContents.send('mail:reader-body',message);
        if(message?.subject)child.setTitle(String(message.subject).slice(0,120));
        child.show();
      }
    });
    try{await child.loadURL('http://127.0.0.1:8787/#reader');}
    catch(e){if(!child.isDestroyed())child.destroy();throw e;}
    return true;
  });


  function requestInboxCheck(id){
    if(win&&!win.isDestroyed()&&!win.webContents.isDestroyed())win.webContents.send('mail:check-inbox',id);
  }
  async function start() {
    powerMonitor.on('resume',()=>requestInboxCheck());
    if (!(await portOpen())) {
      const expressApp = require('../server.js');
      expressApp.on('inbox-growth',requestInboxCheck);
      server = expressApp.listen(8787, '127.0.0.1');
      server.on('error', () => {});
    }
    createWindow();
  }

  // ---- 桌面通知 ----
  ipcMain.handle('mail:notify', (_event, payload) => {
    if (!Notification.isSupported()) return false;
    const n = new Notification({
      title: payload?.title || 'MailHub',
      body: payload?.body || '',
      icon: iconPath
    });
    n.on('click', () => {
      showWindow();
      if(payload?.target)win.webContents.send('mail:arrival',payload.target);
    });
    n.show();
    return true;
  });

  // ---- 正文链接：用系统默认浏览器打开 ----
  ipcMain.handle('mail:open-external', (_event, payload) => openExternalSafe(payload?.url));

  // ---- 开机自启动（可关闭）----
  ipcMain.handle('mail:getAutoLaunch', () => {
    return !!app.getLoginItemSettings().openAtLogin;
  });

  ipcMain.handle('mail:setAutoLaunch', (_event, payload) => {
    const enabled = !!payload?.enabled;
    app.setLoginItemSettings({
      openAtLogin: enabled,
      ...(app.isPackaged ? { path: process.execPath, args: [] } : {})
    });
    return !!app.getLoginItemSettings().openAtLogin;
  });

  app.whenReady().then(async () => {
    createTray();
    await start();
  });
  // 已运行时再次双击 exe，唤出隐藏的窗口
  app.on('second-instance', () => showWindow());
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showWindow();
  });
  app.on('window-all-closed', () => {
    // 托盘常驻，窗口全部关闭也不退出
    if (quitting) {
      if (server) server.close();
      app.quit();
    }
  });
  app.on('before-quit', () => {
    quitting = true;
    if (server) {
      server.close();
      server = null;
    }
  });
}
