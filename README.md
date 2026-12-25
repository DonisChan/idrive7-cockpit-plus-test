<div align="center">

<img src="apps/id7_cockpit_plus/icon.png" width="76" alt="Cockpit+">

# Cockpit+ for BMW iDrive 7

**将 CarPlay / Android Auto 导航地图、实景路口与常用车况信息整合到原车全液晶仪表与抬头显示**

[![Version](https://img.shields.io/badge/version-v0.10.6-2b7fff?style=flat-square)](docs/releases/v0.10.6.md)
[![Platform](https://img.shields.io/badge/BMW%20iDrive%207-MGU%20%7C%20KOMBI4%20%7C%20HUD-1e293b?style=flat-square)](#适用范围与前提)
[![Steering](https://img.shields.io/badge/车型-左舵%20%2F%20右舵通用-1e293b?style=flat-square)](#适用范围与前提)
[![License](https://img.shields.io/badge/license-GPL--3.0-475569?style=flat-square)](LICENSE)
[![Support](https://img.shields.io/badge/支持项目-微信%20%7C%20支付宝%20%7C%20PayPal-2563eb?style=flat-square)](https://hyperionism.github.io/cockpit-plus-donate/)

[简体中文](README.md) · [English](README_EN.md)

[功能概览](#功能概览) · [模式与 HUD](#仪表模式与导航兼容性) · [操作界面](#车机操作界面) · [安装指南](#安装与首次配置) · [已知问题](#当前版本已知问题与验证状态) · [支持项目](#支持项目)

</div>

---

## 项目简介

**Cockpit+** 是一款面向 **BMW iDrive 7（MGU 车机 + KOMBI4 全液晶仪表）** 的开源座舱显示增强套件。通过车机 **MGU Store** 安装后，可将 CarPlay 或 Android Auto 的导航画面以全屏或居中窗口方式显示在原车仪表上，并在其上叠加车速、转向提示、车道指引、右侧信息卡片与抬头显示（HUD）信息。

| 基本原则 | 说明 |
| :--- | :--- |
| **只读数据采集** | 仅读取车辆总线与导航状态用于显示，不刷写车辆编码，不向控制单元写入驾驶相关指令。 |
| **保留原厂结构** | 尽量沿用原车表圈、刻度与安全避让区域；菜单内可随时切回纯原厂仪表显示。 |
| **休眠保护** | 锁车休眠后自动暂停数据轮询、视觉分析与诊断录制，降低静态耗电风险。 |
| **语言与开源** | 内置简体中文、繁体中文与英文界面，全部代码按 GPL-3.0 协议开源，无功能付费限制。 |

---

## 功能概览

![Cockpit+ 全屏仪表布局示意](docs/images/hero-overview.png)

- **仪表导航信息**：顶部居中显示转向提示卡（距离、道路名、高速出口徽标），底部预计到达胶囊上方显示车道指引（默认重绘基准尺寸 `312×72`）；转向卡、车道条与 ETA 胶囊均支持独立调节大小或位置。
- **低延迟数字车速**：在全屏模式下提供数字车速显示，可选运动风格或宝马原厂风格字体、四档字号，以及可选的表显速度偏移微调。
- **右侧多功能 BC 卡片**：支持媒体封面与多语言歌词、行程与能耗、四轮胎压胎温预警以及插混车型充电时间预估。方向盘左拨杆切换仅响应真正的 BC 按键信号，避免闪远光灯、转向灯或远光常亮引起误切页。
- **外圈车况显示**：按车型自动识别纯电、插混或燃油车及常见仪表变体，提供机油/冷却液温度、车内温度、制动/能量回收力度条与 12V/高压电量等信息；档位数字显示默认关闭，以确保仪表底部无异常黑框。
- **HUD 抬头显示增强**：支持出口绿牌与路名、三行车况读数、前车距离与相对速度、转向箭头、车道指引及路口放大图；原厂路口图弹出时自动避让。
- **图形化车机菜单与手机辅助工具**：当前版本默认打开图形化菜单，包含组件位置微调、HUD 标定、实时传感器详情分页与扫码导出诊断日志。

### 实车效果参考

![BMW iDrive 7 实车仪表与 HUD 参考](docs/images/real-car-showcase.png)

---

## 仪表模式与导航兼容性

![三种仪表地图模式与 HUD 布局对比](docs/images/map-modes-compare.png)

### 三种仪表模式怎么选

| 模式 | 画面表现 | 适合场景 |
| :--- | :--- | :--- |
| **全屏地图（默认）** | 全宽投屏地图经边缘透明度渐变融入原厂表圈，启用数字车速、右侧 BC 卡片、转向卡与 ETA | 希望获得最大地图视野并保留常用车况 |
| **中央小地图** | 地图回到宝马原生梯形窗口，保留原车数字车速，同时保留 Cockpit+ 右侧 BC 卡片、转向卡与外圈车况 | 偏好原厂表盘与车速观感，但需要增强卡片 |
| **原厂地图** | 完全释放仪表覆盖层，恢复原厂地图（小地图适度放大裁切）与原厂 BC 卡片；HUD 增强照常工作 | 仅需使用 HUD 增强功能，仪表保持原状 |

### 导航应用支持情况

| 导航应用 | 车道指引 | 普通路口图 | 实景路口图 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **高德地图（CarPlay）** | 重绘车道（默认）<br>原厂注入（实验性） | 支持 | 支持 | 原厂车道注入仍受 CarPlay 周期性清空影响，日常建议使用重绘车道 |
| **百度地图（CarPlay）** | 原生支持 | 支持 | 支持 | 仍需更多实车实景路口截图用于精细调优 |
| **Apple Maps** | 原生支持 | 支持 | 未启用 | 仪表已做纯地图适配，仅保留路径与 Cockpit+ 转向提示，界面更清爽 |
| **Google Maps** | 原生支持 | 支持 | 自动暂停 | 低功耗策略：原生车道可用时自动暂停中控视觉识别，降低车机占用 |
| **Android Auto / Waze** | 基础支持 | 待实车验证 | 未启用 | 欢迎回传实车截图与诊断日志 |

> - **普通路口图（仅 HUD）**：直接从投屏画面裁切放大，零额外解码，仅显示在抬头显示（HUD）上，CarPlay 常用地图均支持。
> - **实景路口图（HUD + 仪表右侧 BC 栏）**：从中控画面识别 2D/3D 实景路口图，可同步显示在 HUD 及仪表右侧 BC 栏。
> - 抬头显示可在设置中选择「Cockpit+ 导航」「原厂导航」或混合模式；路口图默认触发距离为 `350 m`，可按个人习惯修改。

![普通路口图与实景路口图实车对照](docs/images/junction-types.png)

---

## 车机操作界面

![Cockpit+ 车机图形化操作界面展示](docs/images/ui-showcase.png)

- **图形化菜单（默认入口）**：支持 iDrive 旋钮与触控操作，左侧选择功能，右侧同步展示当前版本、关键温度、录制状态与简短操作提示。
- **常用功能分组**：涵盖仪表与地图、抬头显示（HUD）、组件位置编辑（`2 / 10 / 30 px` 步长）、HUD 标定与停车演示回放、全部传感器详情分页、诊断与日志（区分基础日志与全量诊断日志，支持手机扫码下载）以及「支持项目与关于」。
- **兼容与回退**：在系统设置末尾保留「传统列表菜单」入口；部分车机硬件左拨会直接退出应用，二级菜单末尾会自动附带 `< 返回上一级`，逆时针旋转一格按下确定即可返回。

---

## 适用范围与前提

- **适用车机**：BMW iDrive 7（MGU 主机，KOMBI4 全液晶仪表），左舵与右舵车型通用。
- **前置环境**：车机已安装并可正常打开 **MGU Store**（需 **`mgu-deploy >= 0.7.0`**）。
- **版本说明**：本说明按最新正式版 **`v0.10.6`** 编写；主软件源为正式仓，测试仓说明见下方提示。

---

## 安装与首次配置

![通过 MGU Store 安装与首次配置流程](docs/images/install-flow.png)

### 安装步骤

1. 将车机连接至手机热点或 Wi-Fi，打开车机 **MGU Store → Sources（软件源）**。
2. 如果此前添加过其他提供 `cluster-render` 或 `waze-on-cluster` 的软件源，请在安装或更新前**先暂时移除那些源**，避免组件版本混杂。
3. 选择 **Releases** 类型添加正式仓库源：
   ```text
   Hyperionism/idrive7-cockpit-plus
   ```
   > 测试版说明：如希望抢先体验后续测试候选版并愿意协助反馈实车日志，可在 Sources 中改用测试仓库源 `Hyperionism/idrive7-cockpit-plus-test`（请勿与正式源同时启用）。
4. 刷新列表后安装 **`Cockpit+`（`id7_cockpit_plus`）**（会自动按依赖安装 `cluster-render`、`waze-on-cluster` 与 `cockpit-fullview`），随后安装 **`地图仪表盘显示`（`robertn_waze_cluster`）**。
5. 长按中控音量旋钮约 **30 秒**，等待 iDrive 主机完成一次完整重启。

### 首次配置（请在停车状态下操作）

1. 打开 **`地图仪表盘显示`**，确认投屏补丁状态正常。
2. 打开 **`Cockpit+`** 图形化菜单，按需确认界面语言、车型类型（纯电 / 插混 / 燃油）与仪表地图模式。
3. 部分车机的硬件左拨由原厂系统直接接管退出，此时二级菜单末尾会自动附带 `< 返回上一级`，逆时针旋转一格按下确定即可返回上一级菜单。

### 安装与使用注意事项

- **切勿卸载 `mgu-store` 和 `mgu-deploy`**：这是车机应用商店与安装器的基础组件，卸载后将失去商店入口，需要通过电脑 SSH 或 USB 重新恢复。
- **避免与同类增强插件同时使用**：请勿同时安装其他仪表或 HUD 地图覆盖、卡片增强类插件。多个工具共用同一显示槽位时，可能引起画面残影、闪烁或显示冲突。
- **不要混装跨版本组件**：更新应用时请同步更新配套组件。当前 `v0.10.6` 对应的版本为 `cockpit-fullview 1.2.24`、`waze-on-cluster 2.9.15`、`cluster-render 2.9.12`。
- **旧版（`v0.9.x`）升级提示**：请确认车机已安装 **`mgu-deploy >= 0.7.0`**，仅保留单一包含同名组件的软件源，停车状态下同步更新四件套（`cluster-render 2.9.12`、`waze-on-cluster 2.9.15`、`cockpit-fullview 1.2.24`、`id7_cockpit_plus 0.10.6`），完成后长按中控音量旋钮约 **30 秒**重启主机；档位数字显示（`gearDisplay`）与刹车提示（`brakeIndicator`）默认保持关闭。
- **行车安全**：涉及地图模式切换、组件位置微调、HUD 标定与日志导出等操作，请在停车状态下进行。
- **更新前做好备份**：如自定义了大量坐标或阈值，建议在升级前记录或备份配置。
- **开源免费与第三方交易提示**：本项目完全免费开源，自愿捐赠不影响任何功能；如通过第三方商家付费购买或安装，相关费用及售后由其自行处理，作者不提供额外商业售后承诺。

---

## 当前版本已知问题与验证状态

以下内容基于 **`v0.10.6`**（配套 `cockpit-fullview 1.2.24`）的实际记录整理，明确区分本地模拟与实车确认状态。详细变更记录见 [v0.10.6 发布说明](docs/releases/v0.10.6.md)。

| 项目 | 状态 | 说明与建议 |
| :--- | :--- | :--- |
| **高德原厂 3D 车道条注入** | `实验性功能` | CarPlay 进程存在约 1 Hz 下发空数据清空车道的行为，虽已加入回显补发、限频与熔断回退，仍可能出现闪烁。日常建议保持默认 **重绘车道** 模式。 |
| **白天浅色 CarPlay 分屏高德车道** | `待实车确认` | 已在本地修复浅色分屏卡片明暗极性与双浅色边界检测并通过原图回放，待实车验证暗黑高德 + 白天分屏、双浅色及夜间/右舵连续切换。 |
| **高德双排文字路口与掉头车道识别边界** | `已知观察（后续优化）` | 偶发双排文字路口可能导致重绘车道略裁切，或最左侧掉头车道在 HUD 误判为直行+掉头；已记录实车样本，本版为保证正式版稳定性暂冻结视觉核心，将于后续版本优化。 |
| **BC 媒体长标题 GPU 跑马灯与 OAP 内存稳定性** | `单车初测通过 / 持续观察` | `v0.10.5` 单车 12.8 分钟路测观察到 5/5 C++ 封面解码（`jsFallback=0`）、GPU 跑马灯无 CPU 回退、封面重复补拉显著下降及当次启动取证正常；`v0.10.6` 补充严重尖峰升级深采、8 KB 旧字库索引与退出去重缓冲清理，跨重启追溯与匿名 RSS 尖峰来源仍待更多实车样本。 |
| **v0.10.6 图形化支持/协议页与轻量内存优化** | `本地与 Node 8 门禁通过 / 待实车回传` | 图形化「支持项目/开源协议」三语排版、退出 `STUDIO_GFX.lastPx` 去重缓冲清理、严重 RSS 尖峰升级深采与 8 KB 旧字库索引已通过本地与 Node 8.16.2 校验，欢迎反馈 10.25"/12.3" 实车扫码与路测日志。 |
| **高德巡航模式 HUD 间歇闪烁** | `待实车确认` | 已在本地修复空轮询误清活跃路口的问题并过滤异常距离值，待实车长时路测确认。 |
| **双手机（CarPlay + 蓝牙）通话后投屏恢复** | `待实车确认` | 已补充通话状态周期性校对与托管掉线自动拉起逻辑，本地模拟通过，待实车验证挂断恢复及休眠表现。 |
| **Android Auto 与蓝牙切源封面细节** | `已知限制（后续优化）` | Android Auto 缺封面及 AA → CarPlay 切源后需切下一首才刷新封面的既有现象暂未修改；蓝牙无本地封面且短时间内密集重复上报播放状态时，封面补拉可能延后约 1–1.5 秒；蓝牙未提供专辑名时可能沿用上一首的专辑字段。 |
| **韩语歌词字体兼容** | `已知限制` | 依赖车机预装字体，不同固件版本的字体目录权限或格式差异可能影响韩文显示。中英文显示始终作为首要保障。 |
| **隔夜深度休眠与静态电耗** | `待实车回传` | 代码层已完成停查、停录及事件唤醒改造，但仍欢迎车友回传锁车静置 8 小时以上的 `uptime` 与 12V 静态电压数据。 |
| **多生态与多车型样本** | `待补充样本` | Android Auto 实车使用、12.3 寸中控屏、更多 G 系车型（如 G30/G05）以及百度 / Apple Maps 中国区实景路口截图仍在持续收集。 |

---

## 常见问题

<details>
<summary><b>1. 安装或更新时报依赖不满足、版本冲突或无法升级到配套版本怎么办？</b></summary>

这种情况通常是因为 MGU Store 中同时启用了其他提供 `cluster-render` 或 `waze-on-cluster` 的软件源，商店解析时选到了旧版或不匹配的组件包。

处理步骤：
1. 打开 **MGU Store → Sources（软件源）**。
2. 暂时移除或关闭除当前仓库（`Hyperionism/idrive7-cockpit-plus` 或测试源 `Hyperionism/idrive7-cockpit-plus-test`，两者勿同时启用）以外、包含同名组件的软件源。
3. 返回商店刷新列表，先更新 `cluster-render`、`waze-on-cluster` 与 `cockpit-fullview`，再安装或更新 `Cockpit+`。
4. 完成后长按中控音量旋钮约 30 秒重启主机。
</details>

<details>
<summary><b>2. 升级或安装时报 <code>cockpit-cid-vision.service is not healthy</code> 怎么办？</b></summary>

这是早期测试版本（`v0.9.37–v0.9.38`）曾出现的动态链接器路径与系统组配置问题，已在后续版本修复。请确保软件源中只保留当前仓库并更新至最新版本，再重启一次主机；若仍报错，请保留截图并导出日志反馈。
</details>

<details>
<summary><b>3. 仪表底部出现黑框或奇怪的文字/图片残影怎么办？</b></summary>

1. 先检查是否同时安装了其他同类仪表/HUD 地图覆盖或卡片增强插件，如有请卸载冲突插件并重启主机。
2. 如开启了自定义档位数字显示，请先在菜单中关闭该选项（默认即为关闭状态）排查是否与原车硬件窗口重合。
3. 若问题依旧，可临时在菜单中切换为「中央小地图」或「原厂地图」模式并导出日志反馈。
</details>

<details>
<summary><b>4. 如何录制并导出诊断日志用于反馈问题？</b></summary>

1. 停车后打开 **Cockpit+ → 诊断与日志**。
2. 菜单会明确区分 **基础日志** 与 **全量诊断日志**；如需排查导航闪烁、视觉识别或内存问题，请选择 **全量诊断日志**。
3. 复现问题后停止并导出日志，使用手机扫描车机屏幕上的二维码即可在浏览器中下载压缩包。
4. 为避免占用存储与影响休眠，日志下载服务会在最近一次导出后约 **15 分钟**自动关闭（手机访问不续期），车机端最多保留 **5 份**（清理目标约 **16 MB**，始终保留最新一份）。锁车休眠时会自动停止录制与共享。
</details>

<details>
<summary><b>5. 如何临时恢复原厂界面或卸载套件？</b></summary>

- **临时恢复**：在菜单中将仪表地图模式切换为「原厂地图」，并在抬头显示中选择「原厂导航」即可。
- **卸载**：可在 MGU Store 中卸载 `id7_cockpit_plus`、`cockpit-fullview`、`waze-on-cluster`、`cluster-render` 等应用组件，但**请务必保留 `mgu-store` 和 `mgu-deploy`**。
</details>

<details>
<summary><b>6. 使用过程中偶发应用退出后数秒自动恢复，是程序崩溃了吗？</b></summary>

不一定。在部分 MGU 固件上观察到全部已安装的 OAP 应用共享约 **1 GB** 内存池（`cgroup`）；当同时安装并运行多个占内存较大的第三方 OAP 应用（例如诊断扫描工具）或车机处于高负荷时，系统可能增加内存回收风险。日志中若记录为 `MainApp` 正常请求停止（`exit code 0`）并随后由 `AUTOSTART` 在数秒内自动拉起，属于系统回收与恢复流程，并非 JavaScript 崩溃。建议减少不必要的后台第三方 OAP 应用，并在排查时导出**全量诊断日志**以便分析。
</details>

---

## 开发者与构建信息

<details>
<summary><b>展开查看组件版本、技术结构与本地构建命令</b></summary>

### 配套组件与版本（`v0.10.6`）

| 组件名 | 类型 | 版本 | 职责 |
| :--- | :--- | :--- | :--- |
| **`id7_cockpit_plus`** | 应用 | `0.10.6` | 主程序：仪表与 HUD 渲染、图形化菜单、媒体/导航/车况逻辑、中繁英三语与扫码入口 |
| **`cockpit-fullview`** | 工具 | `1.2.24` | 槽位配置维护，内含按需 C++ 中控视觉服务（`cockpit-cid-vision`，含 `stb_image` 封面解码卸载）、高德原厂车道注入（`cockpit-lane-inject`）、手机标定页面与日志导出服务 |
| **`waze-on-cluster`** | 工具 | `2.9.15` | FullView CarPlay / Android Auto 视频解码（`1632×720`、`0x100` 原生小地图适度放大裁切与 HUD 路口裁切） |
| **`cluster-render`** | 工具 | `2.9.12` | RAMSES 19 + Dcsm2 仪表/HUD 合成器，支持 `host_layers`、原生 GPU 文本层与透明度羽化遮罩 |
| **`robertn_waze_cluster`** | 应用 | `0.7.1` | 地图仪表盘显示（*Maps on cluster*）车机控制界面（识别 `1632×720` 全屏补丁状态） |

### 运行约束

- 车机端 JavaScript 运行环境为 **Node 8.16.2**，请避免使用新版 JS 语法及接口。
- 维持 OAP 进程常驻内存（RSS）预算低于 `180 MB`；视觉与日志服务均采用按需唤醒与锁车停查机制。
- C++ 视觉组件须保持动态链接器路径 `/lib/ld-linux-x86-64.so.2` 与服务附加组 `tm_oap_app`。

### 本地构建、测试与桌面预览

```sh
# 使用 stub-SDK 构建安装包
python3 vendor/cauliflowermossgrape-idrive7-apps/kit/tools/build.py --app-root . --stub-sdk id7_cockpit_plus

# 运行单元测试（核心 74 项 + 伴侣工具与目录 14 项）
REQUIRE_DIST=1 node test/run_tests.js
node test/fullview_companion_test.js

# 启动本地桌面预览模拟器
npm run bench
```

</details>

---

## 支持项目

> **自愿支持 Cockpit+ 持续开发与实车测试**
>
> Cockpit+ 始终完全开源，所有功能均不因是否支持而受限。如果项目对你的日常驾驶有帮助，欢迎通过下方页面自愿支持，用于实车测试、环境维护与后续适配。
>
> [![支持 Cockpit+](https://img.shields.io/badge/支持%20Cockpit%2B-微信支付%20%7C%20支付宝%20%7C%20PayPal-2b7fff?style=for-the-badge)](https://hyperionism.github.io/cockpit-plus-donate/)
>
> 支持页面：[hyperionism.github.io/cockpit-plus-donate](https://hyperionism.github.io/cockpit-plus-donate/)（支持微信支付、支付宝、PayPal）

---

## 致谢与许可声明

- **测试车友致谢**：特别感谢 **David Leung** 以及所有参与实车路测、日志采集、截图提供与问题反馈的车友。大量仪表布局微调、视觉识别边界修正、双手机通话恢复和车型兼容性改进均源于各位的真实使用数据。
- **作者与官方仓库**：Copyright (C) 2026 **Hyperionism（国境线）** — [`Hyperionism/idrive7-cockpit-plus`](https://github.com/Hyperionism/idrive7-cockpit-plus)
- **开源协议**：
  - `id7_cockpit_plus`、`waze-on-cluster`、`robertn_waze_cluster`：**GPL-3.0-only / GPL-3.0-or-later**（详见 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE)）。
  - `cluster-render` 客户端/协议/工具包：**MPL-2.0**；服务端：**GPL-3.0-or-later**。
- **署名与声明要求（GPL-3.0 Section 7(b)(c)(e) 与 Section 5(d)）**：任何再分发、商业安装或修改版本，均须保留作者署名（`Hyperionism / 国境线`）、`LICENSE` / `NOTICE` 文件及车机内「支持项目与关于」页面的法定声明，明确标注修改内容，并按 GPL-3.0 Section 6 提供或承诺提供完整对应源码。
- **上游致谢**：基于 [`chyiz/idrive7-cluster-plus`](https://github.com/chyiz/idrive7-cluster-plus)、[`cauliflowermossgrape/idrive7-apps`](https://github.com/cauliflowermossgrape/idrive7-apps) 与 [`robertnisipeanu/idrive-apps`](https://github.com/robertnisipeanu/idrive-apps) 构建。字体与第三方库许可详见 [`NOTICE`](NOTICE)。
