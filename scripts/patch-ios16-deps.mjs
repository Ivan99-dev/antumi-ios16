// iOS 16 适配：pnpm 安装后修改 Expo 依赖包里的 iOS 最低版本与 JSI 运行时判断。
// 这些文件位于 node_modules（不纳入版本库），所以放在 postinstall 中幂等执行。
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pnpmDir = path.join(root, 'node_modules', '.pnpm')
const IOS_DEPLOYMENT_TARGET = '16.0'
const PODSPEC_IOS_164 = /:ios\s*=>\s*(['"])16\.4\1/g

function listExpoPackages() {
  if (!existsSync(pnpmDir)) {
    throw new Error('[ios16] node_modules/.pnpm not found; run pnpm install first')
  }
  const packages = []
  for (const entry of readdirSync(pnpmDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const modulesDir = path.join(pnpmDir, entry.name, 'node_modules')
    if (!existsSync(modulesDir)) continue
    for (const item of readdirSync(modulesDir, { withFileTypes: true })) {
      if (!item.isDirectory() || item.name.startsWith('.')) continue
      if (item.name.startsWith('@')) {
        const scopeDir = path.join(modulesDir, item.name)
        for (const child of readdirSync(scopeDir, { withFileTypes: true })) {
          if (!child.isDirectory()) continue
          const dir = path.join(scopeDir, child.name)
          if (existsSync(path.join(dir, 'package.json'))) {
            packages.push({ name: `${item.name}/${child.name}`, dir })
          }
        }
      } else {
        const dir = path.join(modulesDir, item.name)
        if (existsSync(path.join(dir, 'package.json'))) {
          packages.push({ name: item.name, dir })
        }
      }
    }
  }
  return packages.filter(
    (pkg) => pkg.name === 'expo' || pkg.name.startsWith('expo-') || pkg.name.startsWith('@expo/')
  )
}

function findPodspecs(dir, depth = 0) {
  if (depth > 3) return []
  const results = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) results.push(...findPodspecs(full, depth + 1))
    else if (entry.isFile() && entry.name.endsWith('.podspec')) results.push(full)
  }
  return results
}

function patchPodspecs(packages) {
  let patched = 0
  for (const pkg of packages) {
    for (const file of findPodspecs(pkg.dir)) {
      const source = readFileSync(file, 'utf8')
      if (!new RegExp(PODSPEC_IOS_164.source).test(source)) continue
      const next = source.replace(
        PODSPEC_IOS_164,
        (_, quote) => `:ios => ${quote}${IOS_DEPLOYMENT_TARGET}${quote}`
      )
      if (new RegExp(PODSPEC_IOS_164.source).test(next)) {
        throw new Error(`[ios16] failed to lower iOS deployment target in ${file}`)
      }
      writeFileSync(file, next)
      patched += 1
    }
  }
  return patched
}

function patchJsiPackageSwift(jsiDir) {
  const file = path.join(jsiDir, 'apple', 'Package.swift')
  if (!existsSync(file)) throw new Error(`[ios16] ${file} not found`)
  let source = readFileSync(file, 'utf8')
  if (source.includes('.iOS("16.4")')) {
    source = source.replace('.iOS("16.4")', '.iOS("16.0")')
  }
  if (!source.includes('.iOS("16.0")')) {
    throw new Error('[ios16] expo-modules-jsi Package.swift has no .iOS("16.4"/"16.0") platform')
  }
  if (!source.includes('-disable-availability-checking')) {
    const anchor = '          "-Werror", "NoUsage",\n'
    if (!source.includes(anchor)) {
      throw new Error('[ios16] expo-modules-jsi Package.swift has no swiftSettings anchor')
    }
    const flags = `\n          // Xcode 27 会把从 jsi 导入的 C++ 引用类型当作 iOS 16.4+ API，并折叠 #available；\n          // 以 iOS 16.0 编译，同时把 Task.immediate 的可用性判断留给运行时。\n          "-Xfrontend",\n          "-disable-availability-checking",\n`
    source = source.replace(anchor, `${anchor}${flags}`)
  }
  writeFileSync(file, source)
}

function patchJsiTaskImmediate(jsiDir) {
  const file = path.join(
    jsiDir,
    'apple',
    'Sources',
    'ExpoModulesJSI',
    'Extensions',
    'Task+immediate.swift'
  )
  if (!existsSync(file)) throw new Error(`[ios16] ${file} not found`)
  let source = readFileSync(file, 'utf8')
  if (!source.includes('\nimport Foundation\n')) {
    const header = '// swift-format-ignore-file: AlwaysUseLowerCamelCase\n\n'
    if (!source.startsWith(header)) {
      throw new Error('[ios16] Task+immediate.swift has an unexpected header')
    }
    source = `${header}import Foundation\n\n${source.slice(header.length)}`
  }
  const originalCheck = '    if #available(macOS 26.0, iOS 26.0, watchOS 26.0, tvOS 26.0, *) {'
  const runtimeCheck =
    '    if ProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 26,\n' +
    '      #available(macOS 26.0, iOS 26.0, watchOS 26.0, tvOS 26.0, *)\n' +
    '    {'
  if (source.includes(originalCheck)) {
    source = source.replace(
      originalCheck,
      '    // `#available` 在 `-disable-availability-checking` 下会被折叠为恒真，\n' +
        '    // 因此再用运行时系统版本判断，避免 iOS 16 调用不存在的 `Task.immediate`。\n' +
        runtimeCheck
    )
  } else if (!source.includes('operatingSystemVersion.majorVersion >= 26')) {
    throw new Error('[ios16] Task+immediate.swift has no expected #available check')
  }
  writeFileSync(file, source)
}

const expoPackages = listExpoPackages()
if (expoPackages.length === 0) {
  throw new Error('[ios16] no Expo packages found in node_modules/.pnpm')
}
const patchedPodspecs = patchPodspecs(expoPackages)
const jsi = expoPackages.find((pkg) => pkg.name === 'expo-modules-jsi')
if (!jsi) throw new Error('[ios16] expo-modules-jsi not found in node_modules/.pnpm')
patchJsiPackageSwift(jsi.dir)
patchJsiTaskImmediate(jsi.dir)
console.log(`[ios16] Expo iOS 16 patches applied (${patchedPodspecs} podspec file(s) changed)`)
