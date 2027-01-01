'use strict';

const PROJECT_URL = 'https://github.com/FangKuaiAAA/DSDiveX';

function buildAppMenuTemplate(opts = {}) {
  const isMac = !!opts.isMac;
  const onAbout = () => { if (typeof opts.onAbout === 'function') opts.onAbout(); };
  const onGuide = () => { if (typeof opts.onGuide === 'function') opts.onGuide(PROJECT_URL); };
  const template = [];
  if (isMac) {
    template.push({
      label: 'DSDiveX',
      submenu: [
        { label: '关于 DSDiveX', click: onAbout },
        { type: 'separator' },
        { label: '服务', role: 'services' },
        { type: 'separator' },
        { label: '隐藏 DSDiveX', role: 'hide' },
        { label: '隐藏其他应用', role: 'hideOthers' },
        { label: '全部显示', role: 'unhide' },
        { type: 'separator' },
        { label: '退出 DSDiveX', role: 'quit' },
      ],
    });
  }
  template.push(
    {
      label: '文件',
      submenu: [
        { label: '打开主窗口', accelerator: 'CmdOrCtrl+O', click: () => { if (typeof opts.onOpen === 'function') opts.onOpen(); } },
        { type: 'separator' },
        isMac ? { label: '关闭窗口', role: 'close' } : { label: '退出 DSDiveX', role: 'quit' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '切换全屏', role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '缩放', role: 'zoom' },
        { label: '关闭', role: 'close' },
        ...(isMac ? [
          { type: 'separator' },
          { label: '前置全部窗口', role: 'front' },
        ] : []),
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '使用说明', click: onGuide },
        { label: '关于', click: onAbout },
      ],
    },
  );
  return template;
}

module.exports = { PROJECT_URL, buildAppMenuTemplate };
