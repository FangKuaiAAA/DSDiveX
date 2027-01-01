'use strict';

const TRAY_MENU_WIDTH = 192;
const TRAY_ITEM_HEIGHT = 32;
const TRAY_SEPARATOR_HEIGHT = 7;
const TRAY_MENU_CHROME = 22;

function buildTrayMenuModel(opts = {}) {
  const serviceOn = !!opts.serviceOn;
  const items = [
    { id: 'service', label: serviceOn ? '停止服务' : '启动服务' },
  ];
  if (opts.voiceConfigured) {
    const unavailable = !serviceOn || !!opts.voiceUnavailable;
    items.push({
      id: 'listen',
      label: '监听',
      type: 'checkbox',
      checked: !opts.voiceUnavailable && (serviceOn ? opts.listenEnabled !== false : true),
      disabled: unavailable,
    });
  }
  items.push(
    { id: 'separator', type: 'separator' },
    { id: 'open', label: '打开主窗口…' },
    { id: 'permissions', label: '权限检查…' },
    { id: 'separator', type: 'separator' },
    { id: 'quit', label: '退出 DSDiveX' },
  );
  const height = TRAY_MENU_CHROME + items.reduce(
    (sum, item) => sum + (item.type === 'separator' ? TRAY_SEPARATOR_HEIGHT : TRAY_ITEM_HEIGHT),
    0,
  );
  return { width: TRAY_MENU_WIDTH, height, items };
}

function buildTrayMenuTemplate(opts = {}) {
  const serviceOn = !!opts.serviceOn;
  const items = [
    {
      label: serviceOn ? '停止服务' : '启动服务',
      click: () => { if (typeof opts.onToggleService === 'function') opts.onToggleService(); },
    },
  ];
  if (opts.voiceConfigured) {
    const unavailable = !serviceOn || !!opts.voiceUnavailable;
    items.push({
      label: '监听',
      type: 'checkbox',
      checked: !opts.voiceUnavailable && (serviceOn ? opts.listenEnabled !== false : true),
      enabled: !unavailable,
      click: (item) => {
        if (unavailable) return;
        if (typeof opts.onToggleListen === 'function') opts.onToggleListen(!!(item && item.checked));
      },
    });
  }
  items.push(
    { type: 'separator' },
    { label: '打开主窗口…', click: () => { if (typeof opts.onOpen === 'function') opts.onOpen(); } },
    { label: '权限检查…', click: () => { if (typeof opts.onPermissions === 'function') opts.onPermissions(); } },
    { type: 'separator' },
    { label: '退出 DSDiveX', click: () => { if (typeof opts.onQuit === 'function') opts.onQuit(); } },
  );
  return items;
}

module.exports = { TRAY_MENU_WIDTH, buildTrayMenuModel, buildTrayMenuTemplate };
