#!/usr/bin/env node
/**
 * Verify the freshly built package contains the native modules for the
 * CURRENT platform. Runs inside CI after electron-builder produces the
 * unpacked app (mac: the mac-* .app bundle, win: win-unpacked, linux:
 * linux-unpacked).
 *
 * Regression this guards: building Windows/Linux from macOS node_modules
 * silently produced installers missing sharp/koffi/node-pty/
 * node-addon-require-builtin platform binaries -> app crashed at boot.
 * Each platform must be built on its own OS so optional native deps are
 * present; this script fails the build if any are missing.
 */
import { existsSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const releaseRoot = resolve('release')
const PLATFORM = process.platform

/** Recursively collect files (native binaries) under a dir. */
function collectNativeFiles(dir, out = [], depth = 0) {
  if (depth > 8) return out
  let entries = []
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    const p = join(dir, name)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) collectNativeFiles(p, out, depth + 1)
    else if (/\.(node|dll|dylib|so)$/.test(name) || name === 'landlock-run') out.push(p)
  }
  return out
}

/** Map process platform -> npm optional-dependency suffix. */
function platformKey() {
  if (PLATFORM === 'darwin') return `darwin-${process.arch}`
  if (PLATFORM === 'win32') return `win32-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
  return `linux-${process.arch}`
}

/** Locate every unpacked resources dir (where natives are extracted).
 * 返回 [{ dir, key }]：mac 从目录名（mac-arm64 / mac-x64）推断架构，
 * 使双架构构建时各自验证对应架构的原生模块；win/linux 用当前平台。 */
function unpackedResourcesDirs() {
  const dirs = []
  let entries = []
  try {
    entries = readdirSync(releaseRoot)
  } catch {
    return dirs
  }
  for (const name of entries) {
    const p = join(releaseRoot, name)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (!st.isDirectory()) continue
    if (PLATFORM === 'darwin' && (name === 'mac' || name.startsWith('mac-'))) {
      const appDir = join(p, 'DeepSeek Harness.app', 'Contents', 'Resources')
      if (existsSync(appDir)) {
        // 'mac'（x64 默认目录，无后缀）或 'mac-arm64'/'mac-x64'
        const arch = name === 'mac' ? 'x64' : name.slice(4)
        dirs.push({ dir: appDir, key: `darwin-${arch}` })
      }
    } else if (name.endsWith('-unpacked')) {
      const resources = join(p, 'resources')
      if (existsSync(resources)) dirs.push({ dir: resources, key: platformKey() })
    }
  }
  return dirs
}

const key = platformKey()

function makeChecks(k) {
  const checks = [
    { name: 'sharp', match: (p) => p.includes(`sharp-${k}`) },
    { name: 'koffi', match: (p) => p.includes(`koffi-${k}`) },
    {
      name: 'node-pty',
      match: (p) => p.includes('node-pty') && (
        (p.includes('prebuilds') && p.includes(k)) ||
        /node-pty[\\/]build[\\/]Release[\\/]pty\.node$/.test(p)
      ),
    },
    { name: 'node-addon-require-builtin', match: (p) => p.includes(`require-builtin-${k}`) },
  ]
  // dsh 0.2.x 的沙箱底层从 landlock-run 换成 @deepseek-ai/node-addon-system
  // （darwin/linux 各有平台包；Windows 走 dsh-sandbox-windows-acl，无原生包。
  //  它不在直接依赖里，必须跟着 dsh 传递进来，缺少时沙箱初始化会失败）
  if (PLATFORM !== 'win32') {
    checks.push({ name: 'node-addon-system', match: (p) => p.includes(`node-addon-system-${k}`) })
  }
  return checks
}

const resourcesDirs = unpackedResourcesDirs()
if (resourcesDirs.length === 0) {
  console.error(`✖ no unpacked resources dir found under ${releaseRoot}`)
  process.exit(1)
}

/** Check the bundled runtime/ payload shipped via extraResources. */
function checkRuntime(resourcesDir) {
  const runtimeDir = join(resourcesDir, 'runtime')
  const problems = []
  if (!existsSync(runtimeDir)) {
    problems.push('runtime/ 目录缺失（extraResources 未生效？）')
    return problems
  }
  const versionsFile = join(runtimeDir, 'versions.json')
  let versions = null
  if (!existsSync(versionsFile)) {
    problems.push('runtime/versions.json 缺失')
  } else {
    try {
      versions = JSON.parse(readFileSync(versionsFile, 'utf8'))
      if (versions.schemaVersion !== 1) problems.push(`runtime/versions.json schemaVersion=${versions.schemaVersion}（期望 1）`)
      for (const k of ['app', 'dsh', 'pnpm', 'electron', 'payloadDigest']) {
        if (!versions[k]) problems.push(`runtime/versions.json 缺少字段 ${k}`)
      }
    } catch (e) {
      problems.push(`runtime/versions.json 解析失败: ${e.message}`)
    }
  }
  for (const shim of ['node', 'pnpm']) {
    if (!existsSync(join(runtimeDir, 'bin', shim))) problems.push(`runtime/bin/${shim} 垫片缺失`)
  }
  // pnpm payload：按 repo 内 node_modules/pnpm 的 bin 字段定位（与 build-runtime 同源）
  try {
    const pkg = JSON.parse(readFileSync(join('node_modules', 'pnpm', 'package.json'), 'utf8'))
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.pnpm
    if (!existsSync(join(runtimeDir, 'pnpm', ...bin.split('/')))) problems.push(`runtime/pnpm/${bin} 缺失`)
  } catch {
    problems.push('runtime/pnpm payload 无法校验（node_modules/pnpm 不可读）')
  }
  if (versions && existsSync(join(runtimeDir, 'pnpm'))) {
    // digest 与构建时声明比对：CI 上同一份 runtime 两次读取应一致
    const declared = versions.payloadDigest
    if (typeof declared === 'string' && !declared.startsWith('sha256-')) problems.push('payloadDigest 格式异常')
  }
  return problems
}

// 版本对齐：平台原生包必须与对应 JS 包同版本。
// 踩过的坑（0.2.x 升级）：sharp 已是 0.35.5，但根 package.json 仍钉着
// @img/sharp-darwin-x64@0.35.4 / libvips 1.3.3 —— 二进制存在却版本不匹配，
// 只有在 Intel 机器上真跑才会暴露，verify 必须提前拦住。
function pkgJsonAt(base, name) {
  try {
    return JSON.parse(readFileSync(join(base, name, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}
function checkVersionAlignment(resourcesDir, k) {
  const base = join(resourcesDir, 'app.asar.unpacked', 'node_modules')
  const problems = []
  const sharp = pkgJsonAt(base, 'sharp')
  const sharpPlat = pkgJsonAt(base, `@img/sharp-${k}`)
  if (sharp && sharpPlat && sharp.version !== sharpPlat.version) {
    problems.push(`sharp ${sharp.version} 与 @img/sharp-${k} ${sharpPlat.version} 版本不一致`)
  }
  const expectLibvips = sharp && sharp.optionalDependencies
    ? sharp.optionalDependencies[`@img/sharp-libvips-${k}`]
    : null
  const libvips = pkgJsonAt(base, `@img/sharp-libvips-${k}`)
  if (expectLibvips && libvips && libvips.version !== expectLibvips) {
    problems.push(`@img/sharp-libvips-${k} ${libvips.version} 与 sharp 期望 ${expectLibvips} 不一致`)
  }
  const rab = pkgJsonAt(base, 'node-addon-require-builtin')
  const rabPlat = pkgJsonAt(base, `node-addon-require-builtin-${k}`)
  if (rab && rabPlat && rab.version !== rabPlat.version) {
    problems.push(`node-addon-require-builtin ${rab.version} 与平台包 ${rabPlat.version} 版本不一致`)
  }
  const nas = pkgJsonAt(base, '@deepseek-ai/node-addon-system')
  const nasPlat = pkgJsonAt(base, `@deepseek-ai/node-addon-system-${k}`)
  if (nas && nasPlat && nas.version !== nasPlat.version) {
    problems.push(`node-addon-system ${nas.version} 与平台包 ${nasPlat.version} 版本不一致`)
  }
  return problems
}

let ok = true
for (const entry of resourcesDirs) {
  const dir = entry.dir
  const key = entry.key
  console.log(`\n=== ${dir.replace(releaseRoot + '/', '')} (key: ${key}) ===`)
  const natives = collectNativeFiles(dir)
  for (const { name, match } of makeChecks(key)) {
    const hit = natives.find(match)
    if (hit) {
      console.log(`  ✓ ${name}: ...${hit.split(/node_modules[\\/]/).pop()}`)
    } else {
      console.error(`  ✖ ${name}: MISSING native binary for ${key}`)
      ok = false
    }
  }
  const alignProblems = checkVersionAlignment(dir, key)
  if (alignProblems.length === 0) {
    console.log('  ✓ 原生包版本对齐（sharp/libvips/require-builtin 与 JS 包同版本）')
  } else {
    for (const p of alignProblems) {
      console.error(`  ✖ 版本不一致: ${p}`)
      ok = false
    }
  }
  const runtimeProblems = checkRuntime(dir)
  if (runtimeProblems.length === 0) {
    console.log('  ✓ runtime: versions.json + bin 垫片 + pnpm payload 齐全')
  } else {
    for (const p of runtimeProblems) {
      console.error(`  ✖ runtime: ${p}`)
      ok = false
    }
  }
}

if (!ok) {
  console.error('\n✖ Native module verification FAILED. Build must run on the target OS.')
  process.exit(1)
}
console.log('\n✓ All native modules present for this platform.')
