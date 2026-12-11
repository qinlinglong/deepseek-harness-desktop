#!/usr/bin/env node
// 生成仓库根 runtime/（打包后经 extraResources 落到 Resources/runtime/）：
//   runtime/pnpm/          node_modules/pnpm 完整拷贝（脱离 node_modules → 规避 pnpm
//                          误判项目本地而 re-exec 的风险，取代旧 userData/pnpm-global）
//   runtime/bin/node       Electron-as-Node 垫片（官方同款，依赖 DSH_DESKTOP_NODE_EXECUTABLE）
//   runtime/bin/node.cmd   Windows 对应
//   runtime/bin/pnpm       经垫片 node 转发到 ../pnpm/bin/pnpm.cjs（dsh 内部
//                          spawnSync("pnpm") 走 PATH，必须有可执行的 pnpm 垫片）
//   runtime/versions.json  版本声明 { schemaVersion, app, dsh, pnpm, electron, payloadDigest }
//                          payloadDigest 覆盖 runtime/pnpm 整棵树，启动时校验（log-only 自愈）
//
// 幂等：元数据 + 关键文件 + payloadDigest 全匹配则跳过；否则 tmp 目录重建后原子 rename。
// 调用：node scripts/build-runtime.cjs（postinstall / prestart / predist* 钩子）；
//       main.js dev 下 runtime 缺失时也会 require 本模块补建。
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const ROOT = path.join(__dirname, '..')
const RUNTIME_DIR = path.join(ROOT, 'runtime')

const NODE_SHIM = `#!/bin/sh
export ELECTRON_RUN_AS_NODE=1
if [ -z "$DSH_DESKTOP_NODE_EXECUTABLE" ]; then
  echo "dsh-desktop: DSH_DESKTOP_NODE_EXECUTABLE is not set" >&2
  exit 1
fi
exec "$DSH_DESKTOP_NODE_EXECUTABLE" --expose-internals "$@"
`

const NODE_CMD = `@echo off\r
set ELECTRON_RUN_AS_NODE=1\r
if not defined DSH_DESKTOP_NODE_EXECUTABLE (echo dsh-desktop: DSH_DESKTOP_NODE_EXECUTABLE is not set 1>&2 & exit /b 1)\r
"%DSH_DESKTOP_NODE_EXECUTABLE%" --expose-internals %*\r
`

function pnpmShim(binRel) {
  const posix = binRel.split(path.sep).join('/')
  return `#!/bin/sh
export ELECTRON_RUN_AS_NODE=1
if [ -z "$DSH_DESKTOP_NODE_EXECUTABLE" ]; then
  echo "dsh-desktop: DSH_DESKTOP_NODE_EXECUTABLE is not set" >&2
  exit 1
fi
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DSH_DESKTOP_NODE_EXECUTABLE" --expose-internals "$DIR/../pnpm/${posix}" "$@"
`
}

function pnpmCmd(binRel) {
  const win = binRel.split(path.sep).join('\\')
  return `@echo off\r
set ELECTRON_RUN_AS_NODE=1\r
if not defined DSH_DESKTOP_NODE_EXECUTABLE (echo dsh-desktop: DSH_DESKTOP_NODE_EXECUTABLE is not set 1>&2 & exit /b 1)\r
"%DSH_DESKTOP_NODE_EXECUTABLE%" --expose-internals "%~dp0..\\pnpm\\${win}" %*\r
`
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function safeReadJson(file) {
  try { return readJson(file) } catch (_) { return null }
}

function installedPnpmBin() {
  const pkg = readJson(path.join(ROOT, 'node_modules', 'pnpm', 'package.json'))
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin && pkg.bin.pnpm
  if (!bin) throw new Error('build-runtime: node_modules/pnpm package.json 缺少 bin 字段')
  return { version: pkg.version, bin: bin.split('/').join(path.sep) }
}

// 遍历目录树算 sha256（按相对路径排序 + '\0' 分隔，跨平台确定性）。
// symlink 按链接目标文本参与哈希（pnpm 包内预期无 symlink，防御性处理）。
async function hashTree(dir) {
  const hash = crypto.createHash('sha256')
  const walk = async (abs, rel) => {
    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      const childAbs = path.join(abs, e.name)
      const childRel = rel ? rel + '/' + e.name : e.name
      if (e.isDirectory()) {
        await walk(childAbs, childRel)
      } else if (e.isSymbolicLink()) {
        hash.update(childRel + '\0link\0' + fs.readlinkSync(childAbs) + '\0')
      } else if (e.isFile()) {
        const content = await fs.promises.readFile(childAbs)
        hash.update(childRel + '\0' + crypto.createHash('sha256').update(content).digest('hex') + '\0')
      }
    }
  }
  await walk(dir, '')
  return 'sha256-' + hash.digest('hex')
}

function writeShims(binRel) {
  const binDir = path.join(RUNTIME_DIR, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const files = [
    ['node', NODE_SHIM],
    ['node.cmd', NODE_CMD],
    ['pnpm', pnpmShim(binRel)],
    ['pnpm.cmd', pnpmCmd(binRel)],
  ]
  for (const [name, content] of files) {
    const file = path.join(binDir, name)
    fs.writeFileSync(file, content, { mode: 0o755 })
  }
}

function expectedMeta(pnpm) {
  const app = readJson(path.join(ROOT, 'package.json'))
  const dsh = safeReadJson(path.join(ROOT, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  const electron = safeReadJson(path.join(ROOT, 'node_modules', 'electron', 'package.json'))
  return {
    schemaVersion: 1,
    app: app.version,
    dsh: (dsh && dsh.version) || String((app.dependencies || {})['@deepseek-ai/dsh'] || ''),
    pnpm: pnpm.version,
    electron: (electron && electron.version) || String((app.devDependencies || {}).electron || ''),
  }
}

function metaMatches(expected, existing) {
  if (!existing || typeof existing !== 'object') return false
  return ['schemaVersion', 'app', 'dsh', 'pnpm', 'electron']
    .every((k) => existing[k] === expected[k])
}

async function buildRuntime(options = {}) {
  const quiet = !!options.quiet
  const say = quiet ? () => {} : (m) => console.log(m)
  if (!fs.existsSync(path.join(ROOT, 'node_modules', 'pnpm'))) {
    throw new Error('build-runtime: 缺少 node_modules/pnpm，请先执行 npm install')
  }
  const pnpm = installedPnpmBin()
  const meta = expectedMeta(pnpm)
  const pnpmCli = path.join(RUNTIME_DIR, 'pnpm', pnpm.bin)
  const nodeShim = path.join(RUNTIME_DIR, 'bin', 'node')
  const versionsFile = path.join(RUNTIME_DIR, 'versions.json')

  const existing = safeReadJson(versionsFile)
  if (metaMatches(meta, existing) && fs.existsSync(pnpmCli) && fs.existsSync(nodeShim)) {
    const digest = await hashTree(path.join(RUNTIME_DIR, 'pnpm'))
    if (digest === existing.payloadDigest) {
      writeShims(pnpm.bin) // 垫片是小文件，总是刷新（内容随 bin 路径/版本变化）
      say(`[build-runtime] up-to-date (pnpm ${pnpm.version}, ${digest.slice(0, 23)}…`)
      return existing
    }
    say(`[build-runtime] payloadDigest 不匹配，重建 runtime/pnpm`)
  }

  say(`[build-runtime] 构建 runtime/（pnpm ${pnpm.version}）…`)
  const tmp = path.join(RUNTIME_DIR, '.pnpm.tmp')
  if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true })
  fs.mkdirSync(RUNTIME_DIR, { recursive: true })
  fs.cpSync(path.join(ROOT, 'node_modules', 'pnpm'), tmp, { recursive: true })
  const dst = path.join(RUNTIME_DIR, 'pnpm')
  if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true })
  fs.renameSync(tmp, dst)

  const payloadDigest = await hashTree(dst)
  const versions = { ...meta, payloadDigest }
  fs.writeFileSync(versionsFile, JSON.stringify(versions, null, 2) + '\n')
  writeShims(pnpm.bin)
  say(`[build-runtime] 完成：pnpm ${pnpm.version}，payloadDigest ${payloadDigest.slice(0, 23)}…`)
  return versions
}

if (require.main === module) {
  buildRuntime().then(
    () => process.exit(0),
    (error) => {
      console.error('[build-runtime] 失败：' + (error && error.message))
      process.exit(1)
    },
  )
}

module.exports = { buildRuntime, hashTree, RUNTIME_DIR }
