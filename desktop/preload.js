'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// 暴露给主页面：打开/更新悬浮窗
contextBridge.exposeInMainWorld('desktopFloat', {
  open: (frame, state) => ipcMainSend('float-open', { frame, state }),
  close: () => ipcMainSend('float-close'),
  onControl: (handler) => {
    for (const channel of ['float-mic', 'float-cam', 'float-leave', 'float-close-toggle']) {
      ipcRenderer.on(channel, () => handler(channel));
    }
  },
});

// 暴露给悬浮窗：接收状态、发送控制指令
contextBridge.exposeInMainWorld('floatBridge', {
  onState: (handler) => ipcRenderer.on('float-state', (_event, payload) => handler(payload)),
  control: (action) => ipcMainSend(action),
});

function ipcMainSend(channel, payload) {
  ipcRenderer.send(channel, payload);
}
