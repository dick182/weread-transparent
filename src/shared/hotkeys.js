const KEY_LABELS = { transparent: '透明切换', noImage: '无图切换', boss: '老板键', bookmark: '添加/移除书签' }
const DEFAULT_KEYS = {
  transparent: { key: 'F12', mode: 'app' },
  noImage: { key: 'Alt+X', mode: 'app' },
  boss: { key: 'Alt+Z', mode: 'global' },
  bookmark: { key: 'Alt+B', mode: 'app' }
}
const KEY_MODES = ['global', 'app', 'off']

function normalizeKey(k) {
  if (k == null) return ''
  let s = String(k).toLowerCase()
  const map = {
    ' ': 'space', spacebar: 'space', esc: 'escape',
    arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
    del: 'delete'
  }
  if (s === ' ') s = 'space'
  return map[s] || s
}

function parseAccel(acc) {
  const parts = String(acc || '').split('+')
  const key = normalizeKey(parts.pop())
  const mods = { ctrl: false, alt: false, shift: false, meta: false }
  for (const p of parts) {
    const q = p.toLowerCase()
    if (q === 'ctrl' || q === 'control' || q === 'commandorcontrol') mods.ctrl = true
    else if (q === 'alt' || q === 'option') mods.alt = true
    else if (q === 'shift') mods.shift = true
    else if (q === 'meta' || q === 'super' || q === 'cmd' || q === 'command') mods.meta = true
  }
  return { key, mods }
}

function matchInput(acc, input) {
  const p = parseAccel(acc)
  const m = input.modifiers || []
  const has = x => m.includes(x)
  const alt = has('alt') || has('option')
  const ctrl = has('control') || has('ctrl') || has('command')
  const shift = has('shift')
  const meta = has('meta') || has('super') || has('command')
  if (alt !== p.mods.alt || ctrl !== p.mods.ctrl || shift !== p.mods.shift || meta !== p.mods.meta) return false
  return normalizeKey(input.key) === p.key
}

function validateKey(acc) {
  const p = parseAccel(acc)
  if (!p.key) return '键位为空'
  if (/^(alt\+f4|ctrl\+alt\+delete)$/i.test(acc)) return '该组合被系统占用'
  const bare = !p.mods.ctrl && !p.mods.alt && !p.mods.shift && !p.mods.meta
  const special = /^(f[1-9]|f1[0-2]|escape|tab|space|up|down|left|right|pageup|pagedown|home|end|insert|delete)$/.test(p.key)
  if (bare && !special) return '请带上 Ctrl / Alt / Shift，或改用 F1~F12 等功能键'
  return null
}

function modeLabel(m) { return m === 'global' ? '全局' : m === 'app' ? '应用内' : '关闭' }

function mergeSavedKeys(saved) {
  const out = {}
  for (const a of Object.keys(DEFAULT_KEYS)) {
    const c = (saved && saved[a]) || {}
    out[a] = {
      key: typeof c.key === 'string' && c.key ? c.key : DEFAULT_KEYS[a].key,
      mode: KEY_MODES.includes(c.mode) ? c.mode : DEFAULT_KEYS[a].mode
    }
  }
  return out
}

function sameAccel(left, right) {
  const a = parseAccel(left)
  const b = parseAccel(right)
  return a.key === b.key && JSON.stringify(a.mods) === JSON.stringify(b.mods)
}

module.exports = {
  KEY_LABELS,
  DEFAULT_KEYS,
  KEY_MODES,
  normalizeKey,
  parseAccel,
  matchInput,
  validateKey,
  modeLabel,
  mergeSavedKeys,
  sameAccel
}
