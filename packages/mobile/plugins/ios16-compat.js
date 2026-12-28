// iOS 16 适配：补齐 prebuild 生成目录里无法直接进版本库的改动。
// 1. 模板 SceneDelegate 的 @objc(SceneDelegate) 会把类注册成 SceneDelegate，
//    与 Info.plist 里的 $(PRODUCT_MODULE_NAME).SceneDelegate 对不上，iOS 16 无法创建场景代理。
// 2. 主工程（含 project 级）与 Podfile 的 post_install 把 deployment target 统一到 16.0，
//    避免个别配置或 pod 仍按 16.4 编译。
const fs = require('node:fs')
const path = require('node:path')
const { withDangerousMod, withPodfile, withXcodeProject } = require('expo/config-plugins')

const DEPLOYMENT_TARGET = '16.0'
const PODFILE_ANCHOR = '  post_install do |installer|\n'
const PODFILE_MARKER = "build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '16.0'"
const PODFILE_PATCH = `    installer.pods_project.targets.each do |target|
      target.build_configurations.each do |build_config|
        build_config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${DEPLOYMENT_TARGET}'
      end
    end
`

function patchPodfile(config) {
  let { contents } = config.modResults
  if (!contents.includes(PODFILE_MARKER)) {
    if (!contents.includes(PODFILE_ANCHOR)) {
      throw new Error('ios16-compat: Podfile has no post_install block')
    }
    contents = contents.replace(PODFILE_ANCHOR, `${PODFILE_ANCHOR}${PODFILE_PATCH}`)
  }
  contents = contents.replace(
    "platform :ios, podfile_properties['ios.deploymentTarget'] || '16.4'",
    `platform :ios, podfile_properties['ios.deploymentTarget'] || '${DEPLOYMENT_TARGET}'`
  )
  if (contents.includes("|| '16.4'")) {
    throw new Error('ios16-compat: Podfile platform fallback is still 16.4')
  }
  config.modResults.contents = contents
  return config
}

function patchXcodeProject(config) {
  const configurations = config.modResults.pbxXCBuildConfigurationSection()
  for (const entry of Object.values(configurations)) {
    if (!entry || typeof entry !== 'object' || !entry.buildSettings) continue
    if (entry.buildSettings.IPHONEOS_DEPLOYMENT_TARGET !== undefined) {
      entry.buildSettings.IPHONEOS_DEPLOYMENT_TARGET = DEPLOYMENT_TARGET
    }
  }
  return config
}

function patchSceneDelegate(config) {
  const file = path.join(
    config.modRequest.platformProjectRoot,
    config.modRequest.projectName,
    'SceneDelegate.swift'
  )
  if (!fs.existsSync(file)) {
    throw new Error(`ios16-compat: ${file} not found`)
  }
  const source = fs.readFileSync(file, 'utf8')
  if (!source.includes('@objc(SceneDelegate)')) return config
  const next = source.replace(/^@objc\(SceneDelegate\)\r?\n/m, '')
  if (next === source) {
    throw new Error(`ios16-compat: unexpected @objc(SceneDelegate) in ${file}`)
  }
  fs.writeFileSync(file, next)
  return config
}

module.exports = function withIos16Compat(config) {
  config = withPodfile(config, patchPodfile)
  config = withXcodeProject(config, patchXcodeProject)
  return withDangerousMod(config, ['ios', async (cfg) => patchSceneDelegate(cfg)])
}
