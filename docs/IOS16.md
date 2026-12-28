# iOS 16 适配

本仓库基于上游 [flyhero/antumi](https://github.com/flyhero/antumi)（分支 `main`，提交 `e12cede`）增加 iOS 16 兼容修改，保留上游提交历史与 AGPL-3.0-only 许可。适配目标为 iOS 16.0 及以上，目标设备为 iOS 16.2。

## 问题与根因

上游手机端使用 Expo SDK 58 / React Native 0.88，最低支持 iOS 16.4。降到 iOS 16 需要处理以下问题：

1. **deployment target 与预编译模块**：`expo prebuild` 默认生成 iOS 16.4，且 Expo 模块默认使用按 16.4 构建的预编译 XCFramework。预编译产物无法在 iOS 16 加载。
2. **SceneDelegate 类名不一致**：模板 `SceneDelegate.swift` 带 `@objc(SceneDelegate)`，会覆盖 Swift 模块前缀；而 `Info.plist` 的 `UISceneDelegateClassName` 是 `$(PRODUCT_MODULE_NAME).SceneDelegate`，iOS 16 找不到场景代理。
3. **`Task.immediate` 运行时崩溃**：`expo-modules-jsi` 的 `Task.immediate_polyfill` 用 `#available(iOS 26.0, *)` 选择 `Task.immediate`。在 Xcode 27 下，该包因 C++ `jsi` 引用类型需要 `-Xfrontend -disable-availability-checking`，而该参数会把 `#available` 折叠为恒真。iOS 16.2 进入 JavaScript 线程调度（点击扫码配对、系统设置等触发）时会调用 iOS 26 才有的 `swift_task_isCurrentExecutorWithFlags`，弱导入符号解析为 0，跳转到空地址闪退。
4. **部分 Expo pod 声明 iOS 16.4**：仅降低 Podfile 平台版本时，CocoaPods 仍会因 podspec 的 `:ios => '16.4'` 拒绝解析。

## 修改内容

| 位置 | 作用 |
| --- | --- |
| `packages/mobile/app.json` | `expo.ios.deploymentTarget = "16.0"`，让内置 prebuild 插件写入主工程 `IPHONEOS_DEPLOYMENT_TARGET` 与 `Podfile.properties.json`；`expo-build-properties` 设置 `ios.usePrecompiledModules = false`，改为从源码编译 Expo 模块。 |
| `packages/mobile/plugins/ios16-compat.js` | 本地 config plugin：prebuild 后移除 `SceneDelegate.swift` 的 `@objc(SceneDelegate)`，并在 `Podfile` 的 `post_install` 中把所有 pod target 的 `IPHONEOS_DEPLOYMENT_TARGET` 设为 `16.0`。 |
| `scripts/patch-ios16-deps.mjs` | 根 `postinstall` 脚本，幂等修改 `node_modules` 中 Expo 包：把 podspec 的 `:ios => '16.4'` 降到 `16.0`；把 `expo-modules-jsi` 的 `Package.swift` 平台改为 `.iOS("16.0")` 并加入 `-disable-availability-checking`；给 `Task+immediate.swift` 增加 `import Foundation` 与运行时 `ProcessInfo...majorVersion >= 26` 判断，仅在 iOS 26+ 调用 `Task.immediate`。 |
| `package.json` | `postinstall` 追加 `node scripts/patch-ios16-deps.mjs`，保证干净检出安装依赖后自动应用上述依赖补丁。 |

`packages/mobile/ios/`、`node_modules/` 与 `Pods/` 都是生成或缓存目录，不提交进仓库；上述修改会在 `pnpm install` 与 `expo prebuild` 时自动重建。

## 从干净检出构建

要求：macOS、Xcode（验证版本 27.2 / iOS SDK 27.2）、CocoaPods、Node.js >= 22.14。

```bash
# 1. 安装依赖（postinstall 自动应用 Expo 依赖补丁）
npx --yes pnpm@12.5.1 install

# 2. 生成 iOS 工程并安装 Pods（默认从 repo.reactnative.dev 下载预编译 React Native/Hermes）
cd packages/mobile
npx expo prebuild --platform ios --clean
cd ../..

# 3. Release 归档（未签名，用于 TrollStore 安装）
xcodebuild \
  -workspace packages/mobile/ios/Antumi.xcworkspace \
  -scheme Antumi \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath build/Antumi.xcarchive \
  -derivedDataPath build/DerivedData \
  CODE_SIGNING_ALLOWED=NO \
  archive

# 4. 打包未签名 IPA
mkdir -p build/Payload
cp -R build/Antumi.xcarchive/Products/Applications/Antumi.app build/Payload/
(cd build && zip -qry ../Antumi-0.2.5-iOS16-TrollStore.ipa Payload)
shasum -a 256 Antumi-0.2.5-iOS16-TrollStore.ipa
```

- 使用 Apple 开发者证书正常签名时，去掉 `CODE_SIGNING_ALLOWED=NO`，并按 Xcode 要求配置 Team / Provisioning Profile 后执行同样的 `archive` 即可。
- 内网或离线环境可用 `ENTERPRISE_REPOSITORY=http://127.0.0.1:<port>` 指向本地 Maven 镜像目录（需包含 React Native 0.88.1 与 Hermes 260318099.0.5 的 debug/release 预编译包），再执行 `expo prebuild`。

## 验证要点

- 生成的 `ios/Podfile.properties.json` 含 `"ios.deploymentTarget": "16.0"` 与 `"EXPO_USE_PRECOMPILED_MODULES": "false"`；主工程与 Pods 工程的 `IPHONEOS_DEPLOYMENT_TARGET` 均为 `16.0`；`SceneDelegate.swift` 不含 `@objc(SceneDelegate)`。
- `ExpoModulesJSI.framework/ExpoModulesJSI` 的 `immediate_polyfill` 在进入 `Task.immediate` 前比较运行时系统主版本号（`>= 26`），iOS 16 路径调用普通 `Task` 初始化器（`swift_task_create`），不会调用 iOS 16 不存在的 `swift_task_isCurrentExecutorWithFlags`。
- IPA 的 `Info.plist` 中 `MinimumOSVersion` 为 `16.0`；所有内嵌 Mach-O 的最低系统版本不高于 `16.0`；无代码签名（TrollStore 安装路径）。
- 真机验证需在 iOS 16.2 设备上通过 TrollStore 安装 IPA，确认启动、扫码配对、系统设置三条路径；本仓库文档不替代真机结果。
