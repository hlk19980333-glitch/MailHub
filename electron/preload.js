// 桌面能力桥接：只暴露必要接口，不开放 Node 集成
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mailDesktop', {
  isElectron: true,
  openReader(message) { return ipcRenderer.invoke('mail:reader',message); },
  onReader(callback) { ipcRenderer.on('mail:reader-body',(_event,m)=>callback(m)); },
  setUnread(count) { return ipcRenderer.invoke("mail:unread",count); },
  onInboxCheck(callback) { ipcRenderer.on('mail:check-inbox',(_event,id)=>callback(id)); },
  onArrival(callback) { ipcRenderer.on("mail:arrival",(_event,target)=>callback(target)); },
  notify(title, body, target) {
    return ipcRenderer.invoke('mail:notify', { title, body, target });
  },
  getAutoLaunch() {
    return ipcRenderer.invoke('mail:getAutoLaunch');
  },
  setAutoLaunch(enabled) {
    return ipcRenderer.invoke('mail:setAutoLaunch', { enabled });
  },
  openExternal(url) {
    return ipcRenderer.invoke('mail:open-external', { url });
  }
});
