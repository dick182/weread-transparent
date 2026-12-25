const ALLOWED_HOST_SUFFIXES = ['.qq.com', '.weixin.qq.com', '.wechat.com']
const ALLOWED_HOSTS = new Set(['weread.qq.com', 'qq.com', 'weixin.qq.com', 'wechat.com'])

function parseUrl(raw) {
  try {
    return new URL(String(raw || ''))
  } catch (_) {
    return null
  }
}

function hostAllowed(hostname) {
  const host = String(hostname || '').toLowerCase()
  if (ALLOWED_HOSTS.has(host)) return true
  return ALLOWED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))
}

// 主窗口只允许微信读书及其腾讯登录域，避免 preload 跟着跳到陌生站点
function isAllowedAppUrl(raw) {
  const url = parseUrl(raw)
  if (!url) return false
  if (url.protocol === 'about:' && url.pathname === 'blank') return true
  if (url.protocol !== 'https:') return false
  return hostAllowed(url.hostname)
}

function isSafeExternalUrl(raw) {
  const url = parseUrl(raw)
  return !!url && (url.protocol === 'https:' || url.protocol === 'http:')
}

module.exports = { isAllowedAppUrl, isSafeExternalUrl }
