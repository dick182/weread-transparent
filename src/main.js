const { app, BrowserWindow, ipcMain, shell, session, Menu, globalShortcut, Tray } = require('electron')
const path = require('path')
const fs = require('fs')
const {
  KEY_LABELS,
  DEFAULT_KEYS,
  KEY_MODES,
  matchInput,
  validateKey,
  mergeSavedKeys,
  sameAccel
} = require('./shared/hotkeys')
const { isAllowedAppUrl, isSafeExternalUrl } = require('./shared/navigation')

const HOME_URL = 'https://weread.qq.com/'
const ROOT_DIR = path.join(__dirname, '..')

/* ---------- 数据目录与任务栏标识（便携版关键） ---------- */
// 默认数据目录固定为 %APPDATA%\weread-transparent，保证升级/换壳后登录态不丢。
// 便携模式：exe 同目录放一个空的 portable.txt，数据就存到 exe 旁边的 data\，
// 整个文件夹拷到 U 盘也能带着登录态走。
function resolveUserData() {
  try {
    const exeDir = path.dirname(app.getPath('exe'))
    if (fs.existsSync(path.join(exeDir, 'portable.txt'))) {
      const dir = path.join(exeDir, 'data')
      fs.mkdirSync(dir, { recursive: true })
      return dir
    }
  } catch (_) {}
  return path.join(app.getPath('appData'), 'weread-transparent')
}
try { app.setPath('userData', resolveUserData()) } catch (_) {}
app.setAppUserModelId('com.mao.wereadtransparent')   // 任务栏图标归组，便携版不会被当成陌生程序

function readRequired(filePath) {
  return fs.readFileSync(filePath, 'utf8')
}

// 正文文字是画在 canvas 上的，CSS 无法改色，用运行时补丁按主题画成黑/白
const TEXT_PATCH = readRequired(path.join(__dirname, 'inject', 'black-text-patch.js'))
// 主题同步：维护 <html> 上的 --wr-auto-fg（亮/透明=黑，暗=白）
const THEME_SYNC = readRequired(path.join(__dirname, 'inject', 'theme-sync.js'))
// 沉浸模式翻页补丁：左右点击区 / 滚轮翻页（必须注入页面主世界）
const PAGE_TURN = readRequired(path.join(__dirname, 'inject', 'page-turn.js'))
// 透明模式右上角书签角标的 hover 显隐控制（主世界，幂等）
const BM_HOVER = readRequired(path.join(__dirname, 'inject', 'bookmark-hover.js'))
const CSS_RULES = readRequired(path.join(__dirname, 'styles', 'reader.css'))

let win = null
let cssKey = null
let tray = null

// 阅读样式状态（由悬浮面板控制）
let styleOpts = {
  transparent: false,   // 背景透明（露出桌面）
  hideMedia: false,     // 无图：隐藏书籍封面/插图，只留文字
  fg: null              // 文字颜色覆盖（null=使用网站原色）
}

/* 开发调试用：启动时强制某个模式，不必依赖 UI 点击。
   WR_FORCE_TRANSPARENT=1 / WR_FORCE_NOIMAGE=1 只在设置了环境变量时生效，
   正常双击启动完全无影响。 */
if (process.env.WR_FORCE_TRANSPARENT === '1') styleOpts.transparent = true
if (process.env.WR_FORCE_NOIMAGE === '1') styleOpts.hideMedia = true

/* ---------- 快捷键设置：键位 + 模式（可自定义、持久化） ---------- */
let keyConfig = loadKeys()
let capturing = false          // 正在录制新键位：暂停一切快捷键触发
const lastFire = {}            // 每个动作的去抖（主进程拦截 + 页面兜底会双触发）

function keyFile() { return path.join(app.getPath('userData'), 'hotkeys.json') }
function loadKeys() {
  let saved = null
  try { saved = JSON.parse(fs.readFileSync(keyFile(), 'utf8')) } catch (_) {}
  return mergeSavedKeys(saved)
}
function saveKeys() {
  try { fs.writeFileSync(keyFile(), JSON.stringify(keyConfig, null, 2), 'utf8') } catch (_) {}
}

// 伪装成普通 Chrome，避免被站点风控特殊对待
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function syncAttrsJS(o) {
  return `(() => {
    const d = document.documentElement;
    ${o.transparent ? "d.setAttribute('__wr_t','1')" : "d.removeAttribute('__wr_t')"};
    ${o.hideMedia ? "d.setAttribute('__wr_m','1')" : "d.removeAttribute('__wr_m')"};
    ${o.fg
      ? `d.setAttribute('__wr_fg','1'); d.style.setProperty('--wr-fg', ${JSON.stringify(o.fg)})`
      : `d.removeAttribute('__wr_fg'); d.style.removeProperty('--wr-fg')`};
    // 主题/文字色同步交给页面主世界的 theme-sync（含暗色识别）
    try { window.__wrTheme && window.__wrTheme.sync() } catch (_) {}
  })()`
}

function sanitizeStylePatch(patch) {
  const next = {}
  if (!patch || typeof patch !== 'object') return next
  if ('transparent' in patch) next.transparent = !!patch.transparent
  if ('hideMedia' in patch) next.hideMedia = !!patch.hideMedia
  if ('fg' in patch) next.fg = (patch.fg === '#f2f2f2' || patch.fg === '#000000') ? patch.fg : null
  return next
}

// 串行化执行；cssKey 为 null 表示当前页面尚未注入样式表（跳转/刷新后需重注）
let styleChain = Promise.resolve()
function applyStyle() {
  const p = styleChain.then(async () => {
    if (!win || win.isDestroyed()) return styleOpts
    if (cssKey === null) {
      try {
        cssKey = await win.webContents.insertCSS(CSS_RULES, { cssOrigin: 'user' })
      } catch (e) {
        // 某些环境下 insertCSS 会因参数转换失败（Electron 内部 gin 层报 conversion failure），
        // 退化成往页面里插一个 <style>：效果等价，页面导航后随文档一起销毁、下次重建
        console.error('[wr] insertCSS failed:', e && e.message, '| css:', typeof CSS_RULES, CSS_RULES && CSS_RULES.length)
        cssKey = await win.webContents.executeJavaScript(
          `(() => {
            let s = document.getElementById('wr-style');
            if (!s) { s = document.createElement('style'); s.id = 'wr-style'; (document.head || document.documentElement).appendChild(s) }
            s.textContent = ${JSON.stringify(CSS_RULES)};
            return 'inline-style'
          })()`, true)
      }
    }
    await win.webContents.executeJavaScript(syncAttrsJS(styleOpts), true)
    // 广播状态：preload 用它同步面板按钮高亮与提示
    try { win.webContents.send('wr-state', styleOpts) } catch (_) {}
    // 每次页面加载后重挂主题同步（幂等），顺序在文字补丁之前
    if (THEME_SYNC) {
      try { await win.webContents.executeJavaScript(THEME_SYNC, true) } catch (_) {}
    }
    // 每次页面加载后重新挂上 canvas 文字补黑/补白补丁（内部有幂等保护）
    if (TEXT_PATCH) {
      try { await win.webContents.executeJavaScript(TEXT_PATCH, true) } catch (_) {}
    }
    // 沉浸模式的翻页点击区（同样每次加载后重挂）
    if (PAGE_TURN) {
      try { await win.webContents.executeJavaScript(PAGE_TURN, true) } catch (_) {}
    }
    // 透明模式书签角标的 hover 显隐控制（内部幂等，页面导航后会自动重挂）
    if (BM_HOVER) {
      try { await win.webContents.executeJavaScript(BM_HOVER, true) } catch (_) {}
    }
    return styleOpts
  })
  styleChain = p.catch(e => { console.error('[wr] applyStyle failed:', e && e.message) })
  return p
}

function guardAppNavigation(event, url) {
  if (!isAllowedAppUrl(url)) event.preventDefault()
}

function createWindow() {
  // 使用默认 Session（持久化在 userData），微信扫码登录后 Cookie 一直保留
  session.defaultSession.setUserAgent(UA)

  win = new BrowserWindow({
    width: 1000,
    height: 720,
    minWidth: 400,
    minHeight: 300,
    transparent: true,
    frame: false,
    backgroundColor: '#00000000',
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false   // 释放 F12，避免被 Chromium 的开发者工具快捷键吞掉
    }
  })

  Menu.setApplicationMenu(null)
  win.loadURL(HOME_URL)

  // 主页面加载失败（网络抖动）自动重试
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (isMain && win && !win.isDestroyed()) {
      setTimeout(() => { try { win.loadURL(HOME_URL) } catch (_) {} }, 3000)
    }
  })

  win.once('ready-to-show', () => win.show())

  // 应用内模式的键位：在输入进入渲染进程之前拦截（全局模式由 globalShortcut 处理）
  win.webContents.on('before-input-event', (event, input) => {
    if (capturing || input.type !== 'keyDown') return
    for (const [action, cfg] of Object.entries(keyConfig)) {
      if (cfg.mode !== 'app') continue
      if (matchInput(cfg.key, input)) {
        event.preventDefault()
        fireAction(action)
        return
      }
    }
  })

  win.webContents.on('will-navigate', guardAppNavigation)
  win.webContents.on('will-redirect', guardAppNavigation)

  // 站内弹出新窗口一律拒绝；仅把 http(s) 交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  win.on('closed', () => { win = null })

  // 整页加载/刷新：样式表随页面销毁，重置 key 后重新注入并同步属性
  // （首次启动的 dom-ready 也会走到这里，保证样式表从第一页就位）
  const reloadStyle = () => {
    if (!win || win.isDestroyed()) return
    cssKey = null
    applyStyle()
  }
  // SPA 页内路由切换：页面未销毁、样式表仍在，仅需同步属性开关
  const resyncAttrs = () => {
    if (!win || win.isDestroyed()) return
    applyStyle()
  }
  win.webContents.on('did-navigate', reloadStyle)
  win.webContents.on('dom-ready', reloadStyle)
  // dom-ready 阶段页面还在 loading，insertCSS 有时会失败（样式表随页面销毁后重注失败），
  // 这里在 did-finish-load 再补一次，确保样式表一定就位
  win.webContents.on('did-finish-load', reloadStyle)
  win.webContents.on('did-navigate-in-page', resyncAttrs)
}

/* ---------- 快捷键：三个动作，键位 / 模式可在设置里改 ---------- */

function toggleWindow() {
  if (!win) return
  if (win.isVisible() && win.isFocused()) {
    win.hide()           // 一键消失（老板键）
  } else {
    win.show()
    win.focus()
  }
}
function toggleTransparent() {
  styleOpts.transparent = !styleOpts.transparent
  // 白字/黑字只服务于「透明模式下字浮在桌面上看不清」的场景，
  // 退出透明时应回到站点原色，否则普通模式会被强行改色
  if (!styleOpts.transparent) styleOpts.fg = null
  applyStyle()
}
function toggleMedia() {
  styleOpts.hideMedia = !styleOpts.hideMedia
  applyStyle()
}

// 添加 / 移除书签：直接触发站点右上角的书签按钮。
// DOM 的 .click() 会冒泡到 React 的事件委托，实测可切换 _hasBookmark 状态；
// 用 CDP 合成指针序列反而常丢失 mouseup。找不到按钮时给一句提示。
// source === 'hotkey' 才发「书签添加成功 / 书签移除成功」：
// 手动点站点自己的按钮完全不经过这个函数，所以天然不会弹提示。
async function toggleBookmark(source) {
  if (!win || win.isDestroyed()) return
  const js = `(async () => {
    const SEL = '[class*="float_corner_bookmark_actionArea"]:not([class*="actionArea_"])';
    const btn = document.querySelector(SEL);
    if (!btn) return { status: 'none' };
    const isAdded = function (node) {
      if (!node) return false;
      const w = node.closest('[class*="bookmark_wrapper"]');
      const cls = (w && typeof w.className === 'string' ? w.className : '') + ' ' +
                  (typeof node.className === 'string' ? node.className : '');
      const txt = node.innerText || node.textContent || '';
      if (/移除/.test(txt)) return true;
      if (/添加/.test(txt)) return false;
      return /hasBookmark/i.test(cls);
    };
    const before = isAdded(btn);
    btn.click();
    // 站点在 React 里改文案并可能重建节点，等一帧再读
    await new Promise(r => setTimeout(r, 220));
    const after = isAdded(document.querySelector(SEL));
    // 只有 DOM 确实翻转了才采信 after；否则按 toggle 语义由 before 反推
    const added = (after !== before) ? after : !before;
    return { status: 'ok', added: added };
  })()`
  try {
    const r = await win.webContents.executeJavaScript(js, true)
    if (win.isDestroyed()) return
    if (!r || r.status === 'none') {
      win.webContents.send('wr-notice', '当前页面没有书签按钮，请先打开书籍正文')
    } else if (r.status === 'ok' && source === 'hotkey') {
      win.webContents.send('wr-bookmark-toast', r.added ? '书签添加成功' : '书签移除成功')
    }
  } catch (_) {}
}

const ACTIONS = {
  transparent: toggleTransparent,
  noImage: toggleMedia,
  boss: toggleWindow,
  bookmark: () => toggleBookmark('hotkey')
}
function fireAction(action) {
  if (capturing || !ACTIONS[action]) return
  const now = Date.now()
  if (now - (lastFire[action] || 0) < 250) return  // 主进程拦截 + 页面兜底可能都触发
  lastFire[action] = now
  ACTIONS[action]()
}

function broadcastKeys(message) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('wr-keys', { config: keyConfig, message: message || '' })
  }
}
function setupShortcuts() {
  globalShortcut.unregisterAll()
  let downgraded = ''
  for (const [action, cfg] of Object.entries(keyConfig)) {
    if (cfg.mode !== 'global') continue
    // F12 等键被 Chromium 保留，globalShortcut 注册不上 → 自动降级为「应用内」
    if (!globalShortcut.register(cfg.key, () => fireAction(action))) {
      cfg.mode = 'app'
      downgraded += `${KEY_LABELS[action]}（${cfg.key}）`
    }
  }
  if (downgraded) saveKeys()
  updateTrayLabels()
  broadcastKeys(downgraded ? `${downgraded} 无法作为全局键，已自动改为「应用内」` : '')
  return downgraded ? `${downgraded} 无法作为全局键，已自动改为「应用内」` : ''
}

/* ---------- 托盘：显示当前键位，兜底入口 ---------- */

function updateTrayLabels() {
  if (!tray || tray.isDestroyed()) return
  const k = keyConfig
  tray.setToolTip(`微信读书（透明版）· ${k.boss.key} 显示/隐藏 · ${k.transparent.key} 透明 · ${k.noImage.key} 无图 · ${k.bookmark.key} 书签`)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `显示 / 隐藏窗口（${k.boss.key}）`, click: toggleWindow },
    { label: `切换透明（${k.transparent.key}）`, click: toggleTransparent },
    { label: `切换无图（${k.noImage.key}）`, click: toggleMedia },
    // 托盘菜单属于手动操作，按需求不弹「添加/移除成功」提示
    { label: `添加 / 移除书签（${k.bookmark.key}）`, click: () => toggleBookmark() },
    { type: 'separator' },
    { label: '快捷键设置（面板里点「设置」）', click: () => win && win.webContents.send('wr-open-settings') },
    { type: 'separator' },
    { label: `微信读书 ${app.getVersion()} · 作者 MΛØ`, enabled: false },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ]))
}
function setupTray() {
  tray = new Tray(path.join(ROOT_DIR, 'assets', 'tray.png'))
  updateTrayLabels()
  tray.on('click', toggleWindow)
}

/* ---------- IPC：悬浮面板与主进程通信 ---------- */

ipcMain.handle('wr-style', (_e, patch) => {
  const next = sanitizeStylePatch(patch)
  // 白字/黑字仅在透明模式下有效：非透明时收到的改色请求直接丢弃
  if ('fg' in next) {
    const willBeTransparent = ('transparent' in next) ? !!next.transparent : styleOpts.transparent
    if (next.fg && !willBeTransparent) next.fg = null
  }
  if ('transparent' in next && !next.transparent) next.fg = null
  Object.assign(styleOpts, next)
  return applyStyle()
})
ipcMain.handle('wr-get-style', () => styleOpts)

ipcMain.on('wr-zoom', (_e, factor) => {
  const next = Number(factor)
  if (!win || !Number.isFinite(next)) return
  win.webContents.setZoomFactor(Math.min(2, Math.max(0.5, next)))
})
ipcMain.on('wr-minimize', () => win && win.minimize())
ipcMain.on('wr-close', () => win && win.close())
ipcMain.handle('wr-pin', () => {
  if (!win) return false
  const next = !win.isAlwaysOnTop()
  win.setAlwaysOnTop(next)
  return next
})
ipcMain.on('wr-reload', () => win && win.webContents.reload())

/* ---------- 快捷键设置 IPC ---------- */
ipcMain.handle('wr-get-keys', () => keyConfig)
ipcMain.handle('wr-set-key', (_e, payload) => {
  const action = payload && payload.action
  let key = payload && payload.key
  const mode = payload && payload.mode
  if (!DEFAULT_KEYS[action]) return { ok: false, error: '未知功能' }
  key = String(key || '').trim()
  const nextMode = KEY_MODES.includes(mode) ? mode : keyConfig[action].mode
  const fail = error => {
    capturing = false
    setupShortcuts()   // 结束录制状态，恢复原来的快捷键
    return { ok: false, error }
  }
  if (nextMode !== 'off') {
    const err = validateKey(key)
    if (err) return fail(err)
    for (const [a, c] of Object.entries(keyConfig)) {
      if (a === action || c.mode === 'off') continue
      if (sameAccel(c.key, key)) {
        return fail(`与「${KEY_LABELS[a]}」键位冲突`)
      }
    }
  }
  keyConfig[action] = { key: key || keyConfig[action].key, mode: nextMode }
  capturing = false
  saveKeys()
  const notice = setupShortcuts()
  return { ok: true, config: keyConfig, notice }
})
ipcMain.handle('wr-reset-keys', () => {
  for (const a of Object.keys(DEFAULT_KEYS)) keyConfig[a] = { ...DEFAULT_KEYS[a] }
  capturing = false
  saveKeys()
  setupShortcuts()
  return { ok: true, config: keyConfig }
})
ipcMain.handle('wr-capture-begin', () => {
  capturing = true
  globalShortcut.unregisterAll()   // 录制时先摘掉全局键，避免按键直接触发动作
  return true
})
ipcMain.handle('wr-capture-end', () => {
  capturing = false
  setupShortcuts()
  return true
})
ipcMain.on('wr-fire', (_e, action) => fireAction(action))
// 兼容旧的页面内兜底通道
ipcMain.on('wr-toggle-transparent', () => fireAction('transparent'))

/* ---------- 启动 ---------- */

app.whenReady().then(() => {
  createWindow()
  setupShortcuts()
  setupTray()
})

app.on('will-quit', () => globalShortcut.unregisterAll())
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
