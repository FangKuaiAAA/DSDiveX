'use strict';

function voiceControlIntent(text) {
  const value = String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[\s，。！？、,.!?；;：:"'“”‘’]/g, '')
    .replace(/dsdivex/g, '');
  if (!value) return '';
  if (/^(?:请|麻烦|帮我)?(?:停止|关闭|关掉|暂停|取消|不要|别)(?:一下)?(?:的)?(?:监听|语音监听|语音输入|麦克风)(?:功能)?(?:吧|啦|了)?$/.test(value)) return 'stop';
  if (/^(?:请|麻烦|帮我)?(?:开始|开启|打开|继续|恢复|启用)(?:一下)?(?:的)?(?:监听|语音监听|语音输入|麦克风)(?:功能)?(?:吧|啦|了)?$/.test(value)) return 'start';
  return '';
}

module.exports = { voiceControlIntent };
