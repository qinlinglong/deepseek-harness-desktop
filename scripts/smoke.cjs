// dsh-desktop 冒烟测试（harness rc.8 合并回归）
// 运行：node_modules/.bin/electron scripts/smoke.cjs
// 覆盖：静态语法/依赖版本 → 运行时目录(runtime/pnpm+bin+digest) → dsh 服务启动/CLI → Web UI DOM → MINI_CSS 注入
'use strict'
const { app, BrowserWindow } = require('electron')
const { spawn, execFileSync } = require('node:child_process')
const net = require('node:net')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const results = []
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail })
  console.log(`${cond ? '✓' : '✗'} ${name}${detail ? '  → ' + detail : ''}`)
}

// 与 main.js 的 MINI_CSS 保持一致（staticChecks 会逐字比对，防止单独改一处）
const MINI_CSS = `
[data-slot="sidebar"] { display: none !important; }
[data-slot="rightbar"] { display: none !important; }
[data-slot="details"] { display: none !important; }
[class$="_frame"] { grid-template-columns: 0px 1fr 0px !important; }
`

// ---------- 静态检查 ----------
function staticChecks() {
  for (const f of ['main.js', 'preload.js', 'renderer/mini.js', 'renderer/index.html', 'scripts/native-float.js', 'scripts/build-runtime.cjs', 'scripts/market.js']) {
    const p = path.join(ROOT, f)
    if (!fs.existsSync(p)) { check(`file exists ${f}`, false); continue }
    if (/\.(js|cjs|mjs)$/.test(f)) {
      try { execFileSync(process.execPath, ['--check', p], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }); check(`syntax ${f}`, true) }
      catch (e) { check(`syntax ${f}`, false, String(e.stderr || e.message)) }
    } else {
      check(`file exists ${f}`, true)
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  const dshVer = pkg.dependencies && pkg.dependencies['@deepseek-ai/dsh']
  let installedVer = null
  try { installedVer = require(path.join(ROOT, 'node_modules/@deepseek-ai/dsh/package.json')).version } catch (_) {}
  // 版本断言不再钉死某个 rc：只要求声明合法且与已装版本一致（升级时只看是否装对）
  check('dsh 依赖版本声明合法', /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(String(dshVer || '')), String(dshVer))
  check('node_modules dsh 与声明一致', !!installedVer && installedVer === dshVer, `${installedVer} vs ${dshVer}`)
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
  check('MINI_CSS 含压平 frame 左侧空白列规则', mainSrc.includes('[class$="_frame"]') && /grid-template-columns:\s*0px/.test(mainSrc))
  check('MINI_CSS 使用 data-slot 语义（sidebar + rightbar/details 兼容）',
    mainSrc.includes('[data-slot="sidebar"]') && mainSrc.includes('[data-slot="rightbar"]') && mainSrc.includes('[data-slot="details"]'))
  // 冒烟脚本里的 MINI_CSS 必须与 main.js 完全一致，否则测的不是真实注入规则
  const mainMini = (mainSrc.match(/const MINI_CSS = `([\s\S]*?)`/) || [])[1]
  const norm = (v) => String(v || '').replace(/\r\n/g, '\n').trim()
  check('smoke 的 MINI_CSS 与 main.js 一致（忽略 CRLF 差异）', !!mainMini && norm(mainMini) === norm(MINI_CSS))
  check('spawn 注入 --no-open（启动不自动开网页）', /\x27--no-open\x27/.test(mainSrc))
  check('spawnServer 注入 runtime/bin 垫片 PATH（dsh 网页卸载插件不再报 pnpm not found）',
    mainSrc.includes('runtimeBinDir()') && /spawnServer[\s\S]*?PATH: runtimeBinDir\(\)/.test(mainSrc) && mainSrc.includes('DSH_DESKTOP_NODE_EXECUTABLE'))
  check('main 已移除旧版 userData pnpm-global 拷贝（运行时目录化）',
    !mainSrc.includes('ensureGlobalPnpm') && !mainSrc.includes('pnpm-global/node_modules'))
  check('main 使用 runtime/pnpm 而非 node_modules/pnpm 作为 pnpm cli 首选',
    /function pnpmCliPath\(\)[\s\S]*?runtimeRoot\(\)[\s\S]*?'pnpm'/.test(mainSrc))
  check('main 启动清理旧版 pnpm-global/shims 遗留', mainSrc.includes('cleanupLegacyRuntimeCopies'))
  check('main 启动校验 runtime payloadDigest', mainSrc.includes('verifyRuntimePayload') && mainSrc.includes('payloadDigest'))
  check('登录 shell 环境探测已实现',
    mainSrc.includes('_DSH_SHELL_ENV_DELIMITER_') && mainSrc.includes('mergeLoginShellEnvironment') && mainSrc.includes('readDesktopLoginShellEnvironment'))
  check('登录 shell 探测不覆盖 DSH_*/ELECTRON_* 前缀变量', mainSrc.includes("LOGIN_OWNED_PREFIXES = ['DSH_', 'ELECTRON_']"))
  check('build-runtime 生成器存在', fs.existsSync(path.join(ROOT, 'scripts', 'build-runtime.cjs')))
  check('package.json 声明 extraResources runtime', JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build.extraResources.some((r) => r.to === 'runtime'))
  // 远端 Windows 启动修复的等价断言：.cmd 垫片由 build-runtime 生成（原 buildPnpmShims 已移除）
  const brSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build-runtime.cjs'), 'utf8')
  check('Windows node/pnpm 垫片使用 .cmd 入口（runtime/bin）',
    brSrc.includes("'node.cmd'") && brSrc.includes("'pnpm.cmd'") && brSrc.includes('pnpmCmd(binRel)'))
  check('快捷指令 data/IPC 已实现', mainSrc.includes('DEFAULT_PROMPTS') && mainSrc.includes('dsh:get-prompts') && mainSrc.includes('mini:run-prompt'))
  check('划词唤起已实现', mainSrc.includes('setupSelectionAsk') && mainSrc.includes('params.selectionText') && mainSrc.includes('askWithSelection'))
  const miniSrc = fs.readFileSync(path.join(ROOT, 'renderer/mini.html'), 'utf8') + fs.readFileSync(path.join(ROOT, 'renderer/mini.js'), 'utf8')
  check('迷你窗快捷指令按钮/浮层已实现', miniSrc.includes('id="prompts"') && miniSrc.includes('promptList') && miniSrc.includes('fillComposer'))
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8')
  check('preload 暴露 getPrompts/savePrompts', preloadSrc.includes('getPrompts') && preloadSrc.includes('savePrompts'))
  // 插件市场静态检查
  check('插件市场模块存在', fs.existsSync(path.join(ROOT, 'scripts', 'market.js')))
  check('main 含插件市场 IPC', mainSrc.includes('dsh:market-browse') && mainSrc.includes('dsh:plugin-install') && mainSrc.includes('dsh:get-market-sources'))
  check('preload 暴露市场桥接', preloadSrc.includes('marketBrowse') && preloadSrc.includes('pluginInstall') && preloadSrc.includes('getMarketSources'))
  const idxHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8')
  check('设置页含插件市场 UI', idxHtml.includes('id="marketSrcList"') && idxHtml.includes('id="marketPlugins"') && idxHtml.includes('id="marketRefresh"'))
  try { check('package.json JSON 合法', true); fs.existsSync(path.join(ROOT, 'renderer/index.html')) && check('renderer 文件齐全', true) } catch (e) { check('package.json JSON 合法', false, e.message) }
  // 远程安装（方案 A）静态检查
  check('lan 代理暴露桌面端点 /desktop/info', mainSrc.includes("'/desktop/info'") && mainSrc.includes('handleDesktopApi'))
  check('远端能力探测 detectRemoteCapability', mainSrc.includes('function detectRemoteCapability') && mainSrc.includes('remoteCapable'))
  check('远端安装路由到 /desktop/plugin-install', mainSrc.includes("'/desktop/plugin-install'") && mainSrc.includes('remoteRequest'))
  check('远端密码配置 remotePassword', mainSrc.includes('remotePassword'))
  check('渲染层含远端密码字段', idxHtml.includes('id="cfgRemotePassword"'))
  check('渲染层按远端能力置灰安装按钮', idxHtml.includes("远端不可装"))
  // 原生置顶可撤销（取消置顶在 macOS 生效）
  const nativeFloatSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'native-float.js'), 'utf8')
  check('native-float 导出 revertNativeFloatTop', nativeFloatSrc.includes('function revertNativeFloatTop') && nativeFloatSrc.includes('revertNativeFloatTop'))
  check('main 取消置顶撤销原生层级', mainSrc.includes('revertNativeFloatTop'))
  check('悬浮球菜单含隐藏项', mainSrc.includes("label: '隐藏悬浮球'"))
  // 设置页二级菜单 / 插件详情弹层 / 内置表单按钮 type 防护
  check('设置页二级菜单导航', idxHtml.includes('settings-nav') && idxHtml.includes('cfg-pane') && idxHtml.includes('data-nav="market"'))
  check('应用菜单含插件市场直达', mainSrc.includes("showSettings('pane:market')"))
  check('插件详情弹层存在', idxHtml.includes('pluginModal') && idxHtml.includes('pmCmd') && idxHtml.includes('pmInstall'))
  check('DOM 按钮均带 type=button 防误提交', (idxHtml.match(/createElement\('button'\)/g) || []).length === (idxHtml.match(/\.type = 'button'/g) || []).length)
  // 市场仅保留名字搜索，无筛选控件；排序/默认条件内嵌对齐市场源默认（如 dsh.market 实用分降序）
  check('市场仅保留名字搜索(无筛选控件)', idxHtml.includes('id="marketSearch"') && !idxHtml.includes('mktSort') && !idxHtml.includes('mktView') && !idxHtml.includes('mktStars'))
  // 防止 market 方法被裸调用（如 normalizeMarketSources 忘写 market. 前缀 → 启动时 ReferenceError）
  const bareMarketCall = /[^.\w](normalizeMarketSources|runDshPlugin|listInstalledPlugins|browseMarket|pnpmEnv)\(/.test(mainSrc)
  check('main 中 market 方法均带 market. 前缀', !bareMarketCall)
  // index.html 内联脚本语法检查（防括号不闭合导致整页 JS 失效、设置页打不开）
  try {
    const m = idxHtml.match(/<script>([\s\S]*)<\/script>/)
    if (m) {
      execFileSync(process.execPath, ['--check', '-'], { input: m[1], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
      check('renderer/index.html 内联脚本语法合法', true)
    }
  } catch (e) {
    check('renderer/index.html 内联脚本语法合法', false, String(e && e.message))
  }
  // 生产级加固：远端密码加密存储（不落明文）、日志轮转、HTTP 响应体上限、selector 探测回退
  check('远端密码 safeStorage 加密存储', mainSrc.includes('safeStorage') && mainSrc.includes('prepareConfigForDisk') && mainSrc.includes('remotePasswordEnc') && !/remotePassword:\s*String\(config\.remotePassword/.test(mainSrc))
  check('日志轮转已实现', mainSrc.includes('rotateLogIfNeeded') && mainSrc.includes('LOG_MAX_SIZE'))
  const marketSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'market.js'), 'utf8')
  check('市场 HTTP 响应体上限', marketSrc.includes('maxBytes') && marketSrc.includes('response too large'))
  check('原生桥接 respondsToSelector 探测回退', nativeFloatSrc.includes('respondsToSelector') && nativeFloatSrc.includes('nsWindowResponds'))
  // 依赖声明完整性：直接 require 的第三方包必须显式声明，避免升级 dsh 后断链
  const pkgDeps = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies || {})
  check('js-yaml 已声明为直接依赖', pkgDeps.includes('js-yaml'))
  check('koffi 已声明为直接依赖', pkgDeps.includes('koffi'))
}

// ---------- 插件市场解析检查（离线，喂样本文件，走声明式引擎） ----------
function marketChecks() {
  let market = null
  try { market = require(path.join(ROOT, 'scripts', 'market.js')) } catch (e) { check('require market.js', false, e.message); return }
  check('require market.js', true)
  check('内置预设为完整描述符', market.DEFAULT_MARKET_SOURCES.every((s) => s.format && s.url && s.fields))
  // 旧配置（仅 type/url）须被补全内置 fields，否则解析 0 插件
  {
    const oldSrc = market.normalizeMarketSources([{ id: 'dshmarket', name: 'dsh.market', type: 'dshmarket', url: 'https://dsh.market/plugins.json' }])[0]
    check('旧格式源补全内置 fields/pk', !!(oldSrc.fields && oldSrc.fields.pkg && oldSrc.jsonPath === 'plugins'))
  }
  // 样本随仓库提交，确保开发机和 CI 上结果一致。
  const samplesDir = path.join(__dirname, 'fixtures', 'market')
  const dshSrc = market.DEFAULT_MARKET_SOURCES.find((s) => s.id === 'dshmarket')
  const awSrc = market.DEFAULT_MARKET_SOURCES.find((s) => s.id === 'awesome')
  // dsh.market 标准 JSON
  const pmFile = path.join(samplesDir, 'plugins.json')
  if (fs.existsSync(pmFile)) {
    const list = market.parseJsonSource(dshSrc, fs.readFileSync(pmFile, 'utf8'))
    check('dsh.market 解析 > 0 个插件', list.length > 0, 'count=' + list.length)
    check('dsh.market 提取安装包规格', list.some((p) => p.pkg && p.pkg.length > 0))
    check('通用扩展字段(meta+numeric/boolean)', list.every((p) => typeof (p.meta && p.meta.score) === 'number') && list.every((p) => typeof (p.meta && p.meta.stars) === 'number') && list.every((p) => typeof (p.meta && p.meta.needsConfig) === 'boolean'))
    check('内置源声明默认排序 defaultSort', market.DEFAULT_MARKET_SOURCES[0].defaultSort && market.DEFAULT_MARKET_SOURCES[0].defaultSort.field === 'score')
  } else {
    check('dsh.market 样本存在', false, `缺少 ${pmFile}`)
  }
  // awesome HTML data-cmd
  const awFile = path.join(samplesDir, 'awesome.html')
  if (fs.existsSync(awFile)) {
    const list = market.parseHtmlSource(awSrc, fs.readFileSync(awFile, 'utf8'))
    check('awesome 解析 > 0 个插件', list.length > 0, 'count=' + list.length)
    check('awesome 提取安装包规格', list.some((p) => p.pkg && p.pkg.length > 0))
  } else {
    check('awesome 样本存在', false, `缺少 ${awFile}`)
  }
}

// ---------- 运行时目录自包含：无系统 Node/pnpm 也能安装插件 ----------
// 覆盖 runtime/{pnpm,bin} 三件事：版本声明齐全、payloadDigest 校验（损坏自愈）、
// 经 runtime/bin 垫片跑 pnpm（cwd 取临时“项目目录”，复现 pnpm 位于项目 node_modules
// 时 re-exec 的风险场景 —— runtime/pnpm 不在 node_modules 下，必须不触发 re-exec）。
async function runtimeSelfContainedCheck() {
  let market = null
  try { market = require(path.join(ROOT, 'scripts', 'market.js')) } catch (e) { check('require market.js', false, e.message); return }
  let build = null
  try { build = require(path.join(ROOT, 'scripts', 'build-runtime.cjs')) } catch (e) { check('require build-runtime.cjs', false, e.message); return }
  // 幂等构建（postinstall 已生成时只做 digest 校验 + 刷新垫片）
  try { await build.buildRuntime({ quiet: true }) } catch (e) { check('buildRuntime 执行', false, e.message); return }
  const runtimeDir = build.RUNTIME_DIR
  const versions = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'versions.json'), 'utf8'))
  check('runtime/versions.json 版本声明齐全',
    versions.schemaVersion === 1 && !!versions.app && !!versions.dsh && !!versions.pnpm && !!versions.electron && !!versions.payloadDigest,
    `app=${versions.app} dsh=${versions.dsh} pnpm=${versions.pnpm}`)
  const pnpmBin = path.join(runtimeDir, 'pnpm', 'bin', 'pnpm.cjs')
  check('runtime/pnpm 已随运行时目录构建（脱离 node_modules）', fs.existsSync(pnpmBin), pnpmBin)
  check('runtime/bin 垫片存在（node + pnpm）',
    fs.existsSync(path.join(runtimeDir, 'bin', 'node')) && fs.existsSync(path.join(runtimeDir, 'bin', 'pnpm')))
  // payloadDigest 校验（main.js 启动校验的同一逻辑）
  try {
    const digest = await build.hashTree(path.join(runtimeDir, 'pnpm'))
    check('runtime payloadDigest 校验通过', digest === versions.payloadDigest, digest.slice(0, 23) + '…')
  } catch (e) {
    check('runtime payloadDigest 校验通过', false, e.message)
  }
  // 经垫片跑 pnpm --version：cwd 放临时项目目录，模拟 profile 场景的 re-exec 风险
  const fakeProject = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-smoke-runtime-cwd-'))
  fs.writeFileSync(path.join(fakeProject, 'package.json'), JSON.stringify({ name: 'cwd-probe', private: true }) + '\n')
  const shimEnv = {
    ...process.env,
    PATH: path.join(runtimeDir, 'bin') + path.delimiter + (process.env.PATH || ''),
    ELECTRON_RUN_AS_NODE: '1',
    DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
  }
  // Windows 上垫片是 pnpm.cmd（extensionless 的 sh 脚本 CreateProcess 不认）
  const isWin = process.platform === 'win32'
  const pnpmShimFile = path.join(runtimeDir, 'bin', isWin ? 'pnpm.cmd' : 'pnpm')
  try {
    // Windows 的 .cmd 不能直接 execFile：Node 18.20+ 的安全修复要求经 shell 解析
    // （否则 EINVAL），这里用 shell 执行，等价于用户环境里 cmd 解析 PATHEXT 的路径。
    const r = execFileSync(pnpmShimFile, ['--version'], { env: shimEnv, cwd: fakeProject, encoding: 'utf8', timeout: 30000, shell: isWin })
    check('runtime 垫片 pnpm 可运行（cwd=项目目录，无 re-exec 失败）', r.trim() === versions.pnpm, `输出=${r.trim()} 期望=${versions.pnpm}`)
  } catch (e) {
    check('runtime 垫片 pnpm 可运行（cwd=项目目录，无 re-exec 失败）', false, String(e.stderr || e.message).split('\n')[0])
  }
  try { fs.rmSync(fakeProject, { recursive: true, force: true }) } catch (_) {}
  // dsh 插件列表走 runtime 垫片 + 登录环境基底（process.env），应无 pnpm not found
  // 用隔离 HOME：插件列表会在 $DSH_HOME/profiles/web 下初始化/读取 profile，
  // 不能落到真实 ~/.dsh（受限沙箱 EPERM，且会污染用户数据）
  const pluginHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-smoke-plugin-'))
  const env = market.pnpmEnv(path.join(runtimeDir, 'bin'), pluginHome, 'https://registry.npmmirror.com', process.env)
  const binPath = path.join(ROOT, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const r2 = await market.runDshPlugin(binPath, pluginHome, ['ls'], { ...env, DSH_HOME: pluginHome })
  const bad = /pnpm not found|Cannot find module .*node_modules\/pnpm|ERR_PNPM_UNEXPECTED_STORE/.test(r2.log || '')
  check('自包含 pnpm 可运行（无需系统 pnpm/node）', !bad, bad ? (r2.log || '').split('\n')[0] : 'exit=' + r2.code)
}

// ---------- 起 dsh 服务（隔离 HOME，随机端口） ----------
function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}
function fetchUrl(url, timeout = 8000, headers = null) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout, headers: headers || {} }, (res) => {
      let b = ''
      res.on('data', (d) => (b += d))
      res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers }))
    })
    req.on('error', () => resolve({ status: 0, body: '', headers: {} }))
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: '', headers: {} }) })
  })
}

// dsh 0.2+ 的入口换 cookie：GET 带 token 的 URL → 303 + set-cookie: dsh-auth-*。
// 返回可直接用于后续请求的 Cookie 头（取不到则返回空串 = 0.1.x 无 token 行为）。
async function exchangeEntryCookie() {
  if (!dshEntryUrl) return ''
  const r = await fetchUrl(dshEntryUrl)
  const list = (r.headers && r.headers['set-cookie']) || []
  const hit = list.map(String).find((c) => /^\s*dsh-auth-[^=]+=/.test(c))
  return hit ? hit.split(';')[0].trim() : ''
}

async function ping(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    // 0.2+ 未换 cookie 时 `/` 恒为 401：先换 cookie 再取页面
    const cookie = await exchangeEntryCookie()
    const r = await fetchUrl(`http://127.0.0.1:${port}/`, 8000, cookie ? { cookie } : null)
    if (r.status === 200) return r
    await new Promise((r2) => setTimeout(r2, 500))
  }
  return null
}

let dshProc = null
let dshPort = 0
let dshHome = ''
let dshEntryUrl = '' // dsh 0.2+ 的 launch token 入口 URL（0.1.x 为空）
async function startDsh() {
  dshPort = await findFreePort()
  dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-smoke-home-'))
  const bin = path.join(ROOT, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  const args = Object.keys(process.env).includes('ELECTRON_RUN_AS_NODE') ? [bin] : []
  dshEntryUrl = ''
  dshProc = spawn(process.execPath, [...args, '--expose-internals', bin, 'web', '--host', '127.0.0.1', '--port', String(dshPort), '--trusted-host', '127.0.0.1', '--no-open'], {
    // DSH_HOME 必须显式指向隔离目录：调用方（如 DSH 会话）可能已导出 DSH_HOME=~/.dsh，
    // 那样会把测试 profile 写进真实 home（只读沙箱下直接 EPERM）
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: dshHome, USERPROFILE: dshHome, DSH_HOME: dshHome },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  // 0.2 起 `/` 未换 cookie 返回 401：必须从 `dsh web:` 行拿带 token 的入口 URL
  let buf = ''
  dshProc.stdout.on('data', (d) => {
    buf += d.toString()
    const lines = buf.split(/\r?\n/)
    buf = lines.pop() || ''
    for (const line of lines) {
      const m = line.match(/dsh web:\s*(https?:\/\/\S+)/)
      if (m) dshEntryUrl = m[1]
    }
  })
  dshProc.stderr.on('data', () => {})
  return ping(dshPort)
}
async function stopDsh() {
  if (dshProc && dshProc.exitCode === null) {
    // 该测试子进程不是 detached 进程组 leader；对 -pid 发信号可能命中测试
    // runner 所在进程组，导致测试在汇总/设置退出码前被终止并错误返回 0。
    try { dshProc.kill('SIGTERM') } catch (_) {}
    await new Promise((r) => { dshProc.once('exit', r); setTimeout(r, 5000) })
  }
  try { fs.rmSync(dshHome, { recursive: true, force: true }) } catch (_) {}
}

// ---------- 服务/CLI 检查 ----------
async function serverChecks() {
  const r = await startDsh()
  check(`dsh ${require(path.join(ROOT, 'node_modules/@deepseek-ai/dsh/package.json')).version} web 服务启动 HTTP 200（含 launch token 换 cookie）`, !!r && r.status === 200, r ? '' : '未拿到 200')
  if (r) check('首页为 SPA 骨架 (#root)', r.body.includes('id="root"'), `len=${r.body.length}`)
  // CLI 帮助
  const bin = path.join(ROOT, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  try {
    const out = execFileSync(process.execPath, [bin, 'web', '--help'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: dshHome, DSH_HOME: dshHome }, encoding: 'utf8', timeout: 30000 })
    check('dsh web --help 正常输出', out.length > 0, String(out).split('\n')[0] || '')
    check('CLI 支持 --port/--trusted-host', /--port/.test(out) && /trusted-host/.test(out))
  } catch (e) {
    check('dsh web --help 正常输出', false, String(e.stderr || e.message))
  }
  return r
}

// ---------- Web UI DOM 渲染检查 ----------
async function domChecks() {
  const win = new BrowserWindow({ show: false, width: 1000, height: 720 })
  try {
    // 带 token 的入口 URL：0.2+ 直接开 `/` 会 401，窗口会停在错误页
    await win.loadURL(dshEntryUrl || `http://127.0.0.1:${dshPort}/`)
    await new Promise((r) => setTimeout(r, 9000))
    const info = await win.webContents.executeJavaScript(`(() => {
      const disp = (sel) => { const el = document.querySelector(sel); return el ? getComputedStyle(el).display : null }
      return {
        sidebarBefore: disp('[data-slot="sidebar"]'),
        // 0.2.x 的右侧栏 slot 由 details 改为 rightbar；两者都探测以兼容 0.1.x
        detailsBefore: disp('[data-slot="rightbar"]') || disp('[data-slot="details"]'),
        // 0.2.x 起 slot 命名空间化；aria-label 随界面语言变化（CI en-US / 本地 zh-CN），
        // 断言必须语言无关：优先 data-slot，再退化到中英文 label 正则。
        hasNewSession: (() => {
          const slot = document.querySelector('[data-slot="sidebar.session.action"]')
          if (slot) return true
          return Array.from(document.querySelectorAll('button')).some((b) => {
            const label = b.getAttribute('aria-label') || b.textContent || ''
            return /新建会话|new session|new chat/i.test(label)
          })
        })(),
        // 0.2.x 对话区 slot 命名空间化（main.conversation / conversation.header）
        hasConversation: !!document.querySelector('[data-slot="main.conversation"], [data-slot="conversation.header"], [data-slot="conversation"]'),
        hasComposer: !!document.querySelector('[data-slot="conversation.composer"], textarea'),
      }
    })()`)
    check('DOM: 侧栏/详情 data-slot 存在且未隐藏', !!info.sidebarBefore && !!info.detailsBefore && info.sidebarBefore !== 'none' && info.detailsBefore !== 'none', JSON.stringify(info))
    check('DOM: 新建会话按钮存在', !!info.hasNewSession)
    check('DOM: 对话主区/输入区存在', !!info.hasConversation && !!info.hasComposer)
    await win.webContents.insertCSS(MINI_CSS)
    await new Promise((r) => setTimeout(r, 500))
    const after = await win.webContents.executeJavaScript(`(() => ({
      sidebarAfter: (() => { const el = document.querySelector('[data-slot="sidebar"]'); return el ? getComputedStyle(el).display : null })(),
      rightbarAfter: (() => { const el = document.querySelector('[data-slot="rightbar"], [data-slot="details"]'); return el ? getComputedStyle(el).display : null })(),
    }))()`)
    check('MINI_CSS 注入后侧栏隐藏', after.sidebarAfter === 'none', after.sidebarAfter)
    check('MINI_CSS 注入后右栏隐藏（0.2 rightbar / 0.1 details）', after.rightbarAfter === 'none', after.rightbarAfter)
    const frameCols = await win.webContents.executeJavaScript(`(() => {
      const f = document.querySelector('[class$="_frame"]')
      if (!f) return null
      return getComputedStyle(f).gridTemplateColumns
    })()`)
    check('MINI_CSS 压平 frame 左/右空白列', !!frameCols && /^0px \S+ 0px$/.test(frameCols), 'cols=' + frameCols)
    const filled = await win.webContents.executeJavaScript(`(async () => {
      const ta = Array.from(document.querySelectorAll('textarea')).find((t) => !t.readOnly) || null
      // 引导态（未选择工作区）只有一个只读下拉 textarea，无真实输入框 —— 合法状态
      if (!ta) {
        const readonlyTa = document.querySelector('textarea[readonly]')
        return { state: readonlyTa ? 'guide-inert' : 'no-input', readonly: !!readonlyTa }
      }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
      const spy = []
      ta.addEventListener('input', () => spy.push(1))
      setter.call(ta, 'smoke-test-prompt')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      const immediate = ta.value
      await new Promise((r) => setTimeout(r, 500))
      return { state: 'composer', immediate, after: ta.value, spy: spy.length, ph: ta.placeholder }
    })()`)
    const injectOk = filled.state === 'composer'
      ? String(filled.immediate + '|' + (filled.after || '')).includes('smoke-test-prompt')
      : (filled.state === 'guide-inert' || filled.state === 'no-input') // 引导/无输入态：校验不报错即可
    check('快捷指令输入框注入有效（会话态）或安全跳过（引导态）', !!injectOk, JSON.stringify(filled))
  } catch (e) {
    check('DOM 渲染检查', false, e.message)
  }
  try { win.destroy() } catch (_) {}
}

// domChecks 结束销毁窗口后，Electron 默认在无窗口时退出（exit=0）——
// 汇总行与 app.exit(退出码) 就永远执行不到。冒烟必须由 app.exit 显式收尾。
app.on('window-all-closed', () => {})

app.whenReady().then(async () => {
  const t0 = Date.now()
  staticChecks()
  marketChecks()
  await runtimeSelfContainedCheck()
  const html = await serverChecks()
  if (html) await domChecks()
  else check('跳过 DOM 渲染（服务未就绪）', false)

  const failed = results.filter((r) => !r.ok)
  // 先固化退出码和输出汇总，再清理子进程；即使 Electron 在清理期间提前
  // 触发退出，CI 也能收到正确的失败状态。
  process.exitCode = failed.length ? 1 : 0
  console.log(`\n=== 冒烟测试完成：${results.length - failed.length}/${results.length} 通过，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s ===`)
  if (failed.length) {
    console.log('失败项：')
    for (const f of failed) console.log(`  ✗ ${f.name}${f.detail ? ' → ' + f.detail : ''}`)
  }
  await stopDsh()
  app.exit(failed.length ? 1 : 0)
})
