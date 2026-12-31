# PathBlender

[English](README.md) | **简体中文** | [繁體中文（香港）](README.zh-Hant.md) | [Español](README.es.md) | [Français](README.fr.md) | [Türkçe](README.tr.md) | [Português (Brasil)](README.pt-BR.md) | [עברית](README.he.md)

PathBlender 是免费的开源 FRC 自动路径查看器。把联盟伙伴的路线导入同一块场地和时间轴，比较出发时间，检查潜在碰撞。

[**在线试用**](https://lyt259.github.io/PathBlender/) ·
[下载桌面版](https://github.com/LYT259/pathblender/releases) ·
[**给 PathBlender 点 Star**](https://github.com/LYT259/pathblender) ·
[**在 GitHub 上关注我**](https://github.com/LYT259)

![练习路线：定位重叠、延后机器人出发时间、重新回放](docs/screenshots/first-check.gif)

*演示使用合成练习路线，不是真实比赛。*

如果觉得 PathBlender 有用，欢迎[给仓库点 Star](https://github.com/LYT259/pathblender)，也可以[关注我](https://github.com/LYT259)，了解后续更新和新项目。

## 快速上手

1. **选好应用。**[网页版](https://lyt259.github.io/PathBlender/) 在浏览器里运行，承载最新的 Beta 代码。赛场没有网络时，请提前下载桌面版：在 [GitHub Releases](https://github.com/LYT259/pathblender/releases) 页上，**Latest** 是稳定版，**Pre-release** 是 Beta（见[下载](#下载)）。没有队伍文件时，可以在欢迎页选择**试做第一次路径检查**。
2. **收齐每个伙伴的文件。**向他们要机器人项目里的路线文件，U 盘即可离线交换。每支队的文件放进各自的文件夹：Choreo 的 `.traj`（需先在 Choreo 中生成）、PathPlanner 的 `.auto` 连同它引用的每个 `.path` 再加 `settings.json`，或 `.ghostauto`。要对照实车跑过的路线，再要一份 `.wpilog`（Beta）。用**导入文件夹**逐队导入：一个文件夹成为一支队，自带路线库，并确认每支队从哪一半场地起步。零散文件也能导入，但每个文件都会各成一台机器人。
3. **核对基础，再读检查面板。**确认赛季场地和每支队的蓝方／红方，然后播放或拖动时间轴。点击冲突跳到对应时刻。隐藏的机器人不参与检查；公差滑块（0–1 秒）会列出起步滑移这么多秒时才会出现的冲突。
4. **比较备选，再回源修改。**在**编排时间轴**里调整起步时间或换路线；导入的文件永远不会被改写。商定的改动仍要在各队的规划工具或机器人代码里落实，并在实车上验证。
5. **保存并转交（桌面版）。**保存会话，或导出方案包，内含会话、回放和全部原始文件。任何人都能用**打开已保存的会话**重新打开，网页版也可以。

[完整指南与常见问题](docs/user-guide.zh.md) · [English guide](docs/user-guide.en.md)

## 功能与格式

- 共享时间轴回放、可调整的出发时间和路线库。
- 机器人重叠与场地越界检查，可选的起步滑移公差。
- 内置 FRC 2022–2026 场地的 2D／3D 视图；自定义场地使用 2D 视图。
- 机器人日志（Beta）：导入 `.wpilog` 实跑记录，与规划路线对照。
- 蓝牙就近分享（仅桌面版；Beta）。
- 多语言界面及深浅色主题。

| 文件 | 用途 |
| --- | --- |
| Choreo `.traj` | 回放文件中保存的采样轨迹。 |
| Collaborative PathPlanner `.ghostauto` | 导入轨迹、保险杠几何与队名。 |
| PathPlanner `.path` / `.auto` | 本地生成轨迹；时间说明见下文。`.auto` 需要与它引用的每个 `.path` 同批或在同一队的文件夹里导入。 |
| PathPlanner `settings.json` 或 Choreo `.chor` | 为该队的 `.path` / `.auto` 路线提供机器人尺寸及支持的动力学参数。 |
| WPILib `.wpilog`（Beta） | 导入机器人实际跑出的路线：选择位姿条目与自动时段后，与规划路线一起回放。支持 Struct 与 protobuf 位姿条目及手动字段映射；有 DriverStation 使能／自动信号时自动识别时段，否则手动填写起止时间。注意事项见下文。 |
| PathBlender `.pb` | 在网页版和桌面版打开会话；在桌面版保存。兼容旧 `.ghpb.json` 文件。 |

## 时间与限制

PathBlender 比较导入的规划，不运行机器人代码。碰撞检查取决于提供的路径、时间和机器人尺寸。

**时间从哪里来。**每张机器人卡片都有一个计时徽标：

- **实跑记录**：来自 `.wpilog` 的记录。路线就是机器人实际跑出的样子，等待与停顿都在其中。
- **真实参数计时**：按该队导入的机器人参数生成。仍是规划，不是实测。
- **部分参数计时**：部分动力学参数仍用 PathBlender 默认值；「机器人」页签会列出是哪些。
- **默认估算计时**：没有机器人参数，用的是默认机器人。导入该队的 `settings.json` 即可替换。

Choreo `.traj` 与 `.ghostauto` 没有徽标：采样按导出原样回放。

- **PathPlanner `.path` / `.auto`：**文件自带的速度、加速度约束始终生效；导入 `settings.json` 会重新生成该队的全部路线。在 `.auto` 中，显式等待计入时间；命名命令（你队的代码）耗时未知、不计时；parallel、race、deadline 组按顺序逐一预览，所以真实执行可能不同；不支持的命令类型会跳过并警告。
- **`.wpilog` 导入的是记录，不是规划。**路线按日志原样回放：t=0 取所选自动时段的起点，等待与停顿保留真实时长；没有位姿数据的时间段（记录中断、定位重置）保持最后已知位置，不虚构运动——这类区间内报出的碰撞请自行复核。日志机器人在应用机器人参数之前，以默认保险杠尺寸参与碰撞检查。位姿按 WPILib 蓝方原点场地坐标系（米／弧度）读取；若你的记录方式不同，请在导入对话框中设置单位与坐标系。
- **在实车上验证结果。**生成的时间可能与实际执行不同。时间轴未显示冲突，不代表自动程序一定不会碰撞，尤其是机器人距离很近时。

**CTRE `.hoot` 日志（Beta，仅桌面版）。**首次导入 `.hoot` 时会征得你的同意，从 CTRE 官网下载官方 owlet 转换器；随后转换在本机完成，日志不会上传，转换器也会保留以备后用。**请在有网络时先完成这一次导入，再去赛场**；之后 `.hoot` 就能离线导入。网页版仍需先用 Phoenix Tuner 把 `.hoot` 转成 `.wpilog`。`.wpilog` 导入按 WPILib 官方写入的日志验证；真实 CTRE 日志经 owlet 转换的产物尚未做端到端实测。

## 下载

从 [GitHub Releases](https://github.com/LYT259/pathblender/releases) 获取桌面版。**Latest** 是稳定版，**Pre-release** 是 Beta。机器人日志导入、规划与日志对照和就近分享不在 v0.1.9 里；要用这些请选 Beta。

| 平台 | 下载文件 |
| --- | --- |
| macOS 13+ | Apple Silicon 与 Intel 通用的 Universal DMG |
| Windows x86_64 | `*_x64-setup.exe`（在线）或 `*_x64-offline-setup.exe`（离线版，内嵌 WebView2；Beta 版本） |
| Linux x86_64 | AppImage、DEB 或 RPM |

桌面版提供会话保存、GIF 回放和方案包导出。Linux 的应用内更新使用 AppImage；DEB／RPM 用户安装新版软件包。安装与更新细节见[使用指南](docs/user-guide.zh.md)。

[网页版](https://lyt259.github.io/PathBlender/)支持文件与文件夹导入、回放、检查和规划与日志对照。它可以打开已保存的会话，但不能保存或导出任何东西；另有[备用镜像](https://pathblender-web.pages.dev)。

## 隐私

路径文件在本机解析，不会上传。无需账号，没有遥测或分析统计。浏览器下载应用及资源；桌面版检查更新时连接 GitHub Releases。

## 反馈与支持

通过 [GitHub Issues](https://github.com/LYT259/pathblender/issues)反馈 Bug 或导入问题。[反馈模板](docs/community/feedback-template.md)列出了有帮助的信息，无需公开私有路径文件。

如果觉得有用，欢迎[**给 PathBlender 点 Star**](https://github.com/LYT259/pathblender)，并[**在 GitHub 上关注我**](https://github.com/LYT259)，了解后续更新和新项目。

开发者请参阅[开发检查说明](docs/development-checks.md)。

*本 README 使用 AI 起草和修订。*

## 许可与归因

**Apache-2.0**——见 [LICENSE](./LICENSE) 和 [NOTICE.md](./NOTICE.md)。PathPlanner（MIT）、Choreo（BSD-3）、AdvantageScope 素材（BSD-3）、WPILib（BSD-3）各自保持原有许可，在 NOTICE 中逐一致谢。
SDS 已明确书面许可 PathBlender 使用并分发 SDS MK5i 的 CAD 衍生可视化素材；该许可不覆盖 WCP/Kraken X60 或用户自建车架，详见 NOTICE。

场地美术与赛事名称归 FIRST 所有，按 FIRST 商标与版权材料政策用于非商业队伍策略用途，每次公开发版前复查：

> FIRST®、FIRST® Robotics Competition 和 FIRST® Tech Challenge 是 FIRST®（www.firstinspires.org）的注册商标，FIRST® 未监督、未参与、也不对本活动、产品或服务负责。

> FIRST®, FIRST® Robotics Competition, and FIRST® Tech Challenge, are registered trademarks of FIRST® (www.firstinspires.org) which is not overseeing, involved with, or responsible for this activity, product, or service.

For the FIRST copyrighted materials included in PathBlender:

> ©2025 For Inspiration and Recognition of Science and Technology (FIRST). Used by special permission. All rights reserved. FIRST is not overseeing, involved with, or responsible for this activity, product, or service.
