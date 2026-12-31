# 发布 Checklist（每次公开发版前过一遍）

> 依据：许可证（Apache-2.0 + 第三方 MIT/BSD 归属）与 GitHub 操作纪律。

## Beta delivery policy / Beta 交付流程 (2026-11-04)

Every feature, fix, or other non-documentation change must pass the **Beta gate** before merging: full repository tests and type/version checks on macOS, Windows and Linux, desktop builds, and installation/launch smoke checks. macOS checks a sealed Universal DMG; Windows installs NSIS; Linux installs DEB and launches AppImage and the expanded RPM payload. These checks use disposable runners and keys, never the production signing key. They do not establish compatibility with every physical device.

Browser walkthroughs pin a hardware-backed ANGLE backend per platform (Metal on macOS, D3D11/WARP on Windows, GL on Mesa under Xvfb on Linux). The headless default on GPU-less runners is SwiftShader, whose WebGL context teardown at page unload freezes the main thread for 20+ seconds and turns every reload into a timeout — verification would test the software renderer's teardown, not the app. The SwiftShader stall itself remains a real limitation for users on software-rendered Chromium browsers and is listed in the release notes' known issues; it is not exercised by CI.

For owner-directed work, the PR app creates the PR; an independent reviewer agent reviews the final diff and evidence, then the executing agent submits the delegated owner approval and merges once required checks pass. External contributions still require the owner's personal approval. A green gate alone does not grant review approval.

Each non-documentation merge to beta receives a unique, increasing beta version and **its own Pre-release**. The push workflow pins the tag to that merge commit and calls the release workflow explicitly; it does not rely on a token-created tag triggering another workflow. Confirm the Release and all six installer assets exist (Universal DMG, Windows online + offline NSIS, DEB, AppImage, RPM) plus updater artifacts and feeds before reporting delivery. Stable promotion retains its separate approval requirements.

Documentation-only PRs retain review and privacy checks but skip platform builds, version bumps, tags and releases. The classifier permits only README/contribution/security prose and Markdown under docs, excluding release-note inputs. Mixed changes, packaged notices, dependencies, workflows, translations, code and assets are not documentation-only. “Direct merge” means the normal approved PR merge, never a bypass of branch protection.

功能、修复及其他非纯文档改动：最终候选三端测试、构建、安装／启动验证全绿 → 独立复核与委托批准 → 合入 beta → 每次发布一个新 Pre-release。纯文档保留复核及隐私检查，合入 beta，不跑三端、不抬号、不发版。Linux RPM 在 Ubuntu 展开验证，不宣称已完成 RPM 系发行版原生安装验收。

## 构建与质量

- [ ] **推送前门禁**：`scripts/pre-push-check.mjs`（git pre-push 钩子自动执行；新克隆后先跑 `scripts/install-hooks.sh`——它安装共享钩子、迁移/创建共享私有匹配规则（`.git/info/pathblender-privacy-rules`，全工作树共用），并以 `--doctor` 报告 READY / NOT READY）。门禁按对象扫描全部待推引用：提交/附注标签的作者、提交者与 tagger 身份和消息、树路径、软链目标、文件内容，外加「绕过 .gitignore 强加的私有文件」检测；命中一律中止，输出只给类别与定位、不回显敏感值；规则缺失/损坏或对象读取失败同样中止而不是放行。2026-09-02 教训：一次性扫描会随日志追加失效，门禁是唯一可靠形态。

- [ ] `npm run typecheck` 零错误
- [ ] `npm run version:check`（七处版本号同源：root / core / web / desktop 的 package.json + tauri.conf.json + Cargo.toml + web `version-info.ts`；SW 缓存名取 root 值）
- [ ] 版本号生命周期（2026-10-01 定稿）：每次非纯文档合 beta 经 `scripts/bump-version.mjs beta "说明"` 抬 `-beta.N`（附用户可懂说明，偏好设置「关于」展示/一键复制）；发版时 `bump-version.mjs release` 去后缀得正式号，再打 `v*` tag；**同一版本号永不对应两种内容**——有问题需重发时用新号，旧版安装包留在 Release 里可回退
- [ ] `npm test` 全绿（core + web e2e）
- [ ] `npm run build` 成功；`packages/web/dist` 体积合理（gzip JS < 300 KB 量级）
- [ ] 本地 `npm run build -w @pathblender/web && npm run preview -w @pathblender/web` 后跑两个真实浏览器走查脚本并全绿：`node scripts/browser-walkthrough.mjs`（鼠标 + 真实文件：四格式导入 → 回放 → 碰撞 → 路线库编排 → 43 语言与 RTL → 会话存/取 → GIF 与方案包导出 → 服务工作者 → 3D）、`node scripts/keyboard-walkthrough.mjs`（纯键盘走通同一成品）。界面一改，脚本同步改在同一个 PR 里，别留下指向已删控件的断言
- [ ] 网站门控自查 `scripts/viewer-check.mjs` 全绿（26 项）：`VITE_VIEWER_ONLY=1 npm run build -w @pathblender/web` + `node scripts/serve-dist.mjs <端口>`，再 `VIEWER_BASE=http://localhost:<端口>/ node scripts/viewer-check.mjs`；查的是发布出去的查看器构建留住导入/回放/检查/编排、首屏零跨域请求、首访跟随系统语言，且任何入口（含没有按钮的 Ctrl/Cmd+S 快捷键）都写不出文件。改动保存/导出类入口时必须重跑
- [ ] 桌面版：`npm run tauri build -w packages/desktop` 出 .app/.dmg；ad-hoc 签名保留（`codesign -dv` 核对）；启动冒烟（进程存活）
- [ ] **深浅色应用图标**：`packages/desktop/src-tauri/icons/AppIcon.icon`（日间红底 / 夜间黑底，第 14 轮定稿）经 `scripts/apply-dark-icon.sh` 注入 Assets.car + `CFBundleIconName`——本地 install-desktop.sh 与 release.yml 均已内置该步；抽查安装包 `Contents/Resources/Assets.car` 存在且 `assetutil --info` 含 `NSAppearanceNameDarkAqua`

## 许可证与素材

- [ ] Read `NOTICE.md` and `docs/asset-licensing.md`: distinguish own-code
  licensing from asset permissions and preserve unresolved scope in every release.
  Verify the actual packaged NOTICE against the source, not just its presence.
  New notices do not retrospectively update historical assets or old installers.


- [ ] NOTICE.md 归属清单与当前代码一致（PathPlanner / Choreo / 103 fork / WPILib / FRC Designs）
- [ ] **MK5i 模组许可与分发文件**：FRCDesignApp GitHub 仓库采用 MIT，`licenses/FRCDesignApp-MIT.txt` 保存该仓库的完整许可证及 `Copyright (c) 2026 FRCDesign.org`，不得把整个 Onshape 模组直接概括成已明确适用 MIT。NOTICE 保留 Onshape Swerve V235 来源和 GLB/2D 转换说明；Discord 原回复仅表示对模型用于教育目的不持异议，项目方认为当前用途相符属于自身理解，免费不当然等于教育用途，公开仓库、GLB 转换、安装包再分发及下游条件未逐项确认。SDS 已明确书面许可本项目使用并分发 SDS MK5i 的 CAD 衍生可视化素材，这是针对本项目的许可，不是标准开源许可证，不覆盖 Kraken X60 电机几何或用户自建车架，也不构成 SDS 赞助、认证或背书；WCP 及其他第三方权利仍未确认。Web 构建须把 `LICENSE`、`NOTICE.md`、`licenses/` 复制进 `packages/web/dist`；Tauri 资源与最终 DMG 查验须含同样文件
- [ ] PathPlanner 轨迹生成移植说明保留在发布说明中（MIT 要求注明）
- [ ] **WebView2 Runtime 再分发复查**：每次公开发版前核对 NOTICE.md 的 WebView2 再分发登记仍与 Microsoft 分发条款（https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution）一致，并确认 offline 安装包确实内嵌运行时（CI 的 100 MiB 体积下限守门）。
- [ ] **FIRST 场地素材条款复查**：核对当赛季（当前：2026 REBUILT）Game Manual / Official Field Drawings 的素材使用条款是否仍允许工具内置场地图片（AdvantageScope / PathPlanner 先例）；若收紧 → 停发内置场地、改走已就位的用户自导入场地路径
  - **2026-10-31 复查记录**：FIRST 官方 [Policy on the Use of FIRST Trademarks and Copyrighted Materials](https://www.firstinspires.org/hubfs/web/about/policy/ip-policy-trademarks-copyrighted-materials-first-lego.pdf?hsLang=en) 仍为 rev 04/19/25。§II.2 的适用主体是已注册 FIRST 队伍或参与者，限于 FIRST 项目相关非商业活动，相关收入须用于支付 FIRST 参与成本；§III 仍禁止以修改形式使用版权材料。§IV.A 的商标免责声明与 §IV.B 的英文版权免责声明是两项不同要求，NOTICE 与各语言 README 现已同时保留这两段原文。2026 REBUILT 的 [Playing Field](https://www.firstinspires.org/resources/library/frc/playing-field) 页面列出 Field Manual（updated Mar 24）及 REBUILT specific drawings，[Season Materials](https://www.firstinspires.org/resources/library/frc/season-materials) 提供官方 Game Manual 入口；本次查阅未见单独的修改／再分发许可，场地裁剪/缩放标定仍按灰区处理，不把社区先例写成官方许可。直接访问 `frc-manual.usfirst.org` 在本环境未能解析，未将该项记为已核查；若条款收紧，继续使用用户自导入场地回退路径。
  - **2026-08-26 复查记录**（依据：FIRST《Policy on the Use of FIRST® Trademarks and Copyrighted Materials》rev. 04/19/25，官方 PDF）：①注册 FIRST 队伍可非商业使用 FIRST 版权材料（**明文含 field designs**）开展 FIRST 项目相关活动，条件是展示 §IV 标准 disclaimer（已落入 NOTICE.md 与 README）；②**「copyrighted materials may never be used in any modified form」**——本项目场地图为裁剪/缩放标定版，处于该条款灰区；社区先例（AdvantageScope / PathPlanner 内置场地多年）支持继续内置，但若 FIRST 收紧执法：立即停发内置场地、启用用户自导入场地路径（已就位）；③FIRST 保留随时终止许可的权利——每次发版重新核对本条；④Logos（图形商标）不可用，仅 word marks 可提及。
- [ ] 场地图来源与标定记录与 `docs/formats/format-facts.md` 一致

## 隐私红线

- [ ] 无任何网络上传/遥测/统计脚本（`grep -rn "fetch\|XMLHttpRequest\|sendBeacon" packages/web/src` 人工复核）。
      **豁免清单（当前全部出站请求，逐处核对）**：web 版零出站请求（2026-09-30 AI 模块整体删除后已无任何 fetch）；
      桌面版仅「检查更新」按用户点击访问 GitHub Releases（feed JSON + 更新包，见 src-tauri/src/lib.rs 的
      FEED_STABLE/FEED_BETA 白名单）——除此之外出现任何新的网络调用都要在本清单登记或删掉。
      **机制保证（2026-10-03 收紧）**：桌面版页面侧 CSP 为 `connect-src 'self'`——页面脚本发起的任何外发连接
      （fetch/XHR/WebSocket，http/https/ws 一律）都会被 WebView 直接拦截；「路径不出机」由机制兜底而非仅靠代码
      纪律。唯一出站通道 = Rust 原生 updater（tauri-plugin-updater 原生网络栈，不受页面 CSP 约束）。

- [ ] README 隐私声明与实际行为一致（文件本地解析）
- [ ] **历史隐私独立核查**：pre-push 只扫描本次实际待推对象，不证明既有提交、GitHub PR/缓存引用、其他克隆或旧 Release 附件已清理。公开前单独记录脱敏核查范围、已知残留与接受/处置决定；未核查或仍有残留的不得写成已清理。

## 未验环境清单 / Not-verified environment registry

以下两项是当前环境**无法验证**的发布要求。任何后续会话在没有新证据前不得把任何一行读作「已通过」；补齐方式随行附上，供将来收口。（原第 3 项 Homebrew tap 未创建已于 2026-11-09 收口：tap 已发布并全链路验证，见下方「Homebrew cask 发布」条目。）

1. **无浏览器裸机冒烟 (spec §7.1)** — NOT performed — no clean Windows 10 (without WebView2), macOS or Linux machine is available. 收口方式：在断网的干净虚拟机/实机安装——offline 安装包必须零网络出站完成安装，且应用通过核心导入/回放/检查流程。CI 的 release-verify 证明的是 GitHub runner（自带 WebView2）上的匿名下载 + 安装 + 启动，不是本项。
2. **SmartScreen / Gatekeeper prompt screenshots: NOT captured** — no physical Windows machine; CI runners show no prompt. zh/en 指南描述的是文档化步骤；真实机器产出截图之前，不得附带或宣称提示截图。

## GitHub（发布操作纪律）

- [ ] 推送 / PR / Pages 配置一律手动单发，不写自动重试循环；失败间隔 ≥60 秒再评估
- [ ] **网站双端同步部署（2026-11-01 用户定稿：双站点常设，取代此前「转公开后 Cloudflare 退役」与「转公开前临时恢复」口径）**：每次分支合并到 `beta` 后，对外 viewer 必须用**同一提交**（即刚推送的 beta 尖端）的 `VITE_VIEWER_ONLY=1` viewer 构建部署到两端，与「本机桌面 App 跟随更新」同属合并后收尾链——
      ① **GitHub Pages＝官方主入口** `https://lyt259.github.io/PathBlender/`：由现有 `.github/workflows/deploy.yml` 按 **push beta** 自动构建部署（公开仓由 `github.event.repository.private == false` 门控，私有期间休眠）；不手工干预、不重复重建或覆盖现有配置，每次合并后确认该工作流本次实际运行成功即可；
      ② **Cloudflare Pages＝备份镜像** `https://pathblender-web.pages.dev`（2026-12-31 迁至个人 LYT 账户 `4e0ccd3aa96796ce80153e6741f1bb8b`；旧 `pathblender.pages.dev` 保留 301 永久重定向至新镜像）：同一工作流的 `deploy-cloudflare` job 下载**同一构建产物**（`viewer-dist` artifact，与 GitHub Pages 部署字节一致）执行 `npx --yes wrangler@4.147.0 pages deploy viewer-dist --project-name=pathblender-web --branch=stable`——token 来自仓库 secret `CLOUDFLARE_API_TOKEN`（LYT 账户 Account API Token，权限仅 Cloudflare Pages: Edit；`CLOUDFLARE_ACCOUNT_ID` 已固化在工作流内，非机密）。secret 未配置时该 job 优雅跳过并输出 warning，此时以本机 `VITE_VIEWER_ONLY=1 npm run build -w packages/web` + `CLOUDFLARE_ACCOUNT_ID=4e0ccd3aa96796ce80153e6741f1bb8b npx wrangler pages deploy packages/web/dist --project-name=pathblender-web --branch=stable` 手动直传作为兜底；
      β 预览站 `pathblender-preview` 仍保持不动（`--branch=beta` + `VITE_SITE_PREVIEW=1` 的旧条款仅存档；**2026-10-07 起 UI 侧的预览站交叉入口与横幅已随 `VITE_SITE_PREVIEW` 构建开关一并删除——网站本身即 beta 通道，构建不再区分站点 flavor**）。
- [ ] **双端回读与失败边界（2026-11-06 起绑定完整构建标识）**：`build` job 从本次 `dist/sw.js` 提取完整缓存名 `pb-<版本>-<时间戳>` 作为 job 输出；`verify` job 先断言 `build`/`deploy`(GitHub Pages)/`deploy-cloudflare` 三个 job 全部 success（任一部署失败即红——此前版本号截断比较让「Pages 失败 + 旧构建在线」也能绿灯，2026-11-06 验收实测），再分别回读两站 `sw.js`（cache-buster + 最多 6 次重试），**两端缓存名必须与本次构建输出逐字节相等**——同版本的新旧构建（时间戳不同）不再通过；secret 未配置的过渡期 verify 只核 GitHub Pages 并对 Cloudflare 输出 warning。Pages 部署带一次平台超时后重试（首试失败日志保留为证据，run 42205751060 syncing_files 600s 超时）。**部署工作流全绿（含 verify）= 两端在线的就是本次同一构建**；任一端部署失败、回读失败或标识不一致都不得宣称「网站已更新」。README 等对外入口以 GitHub Pages 为主链接、Cloudflare 明确标注为 mirror/backup。
- [ ] **转公开日清单（用户决定 2026-10-02：仓库暂不转公开；转公开之后才有 Demo 网站；2026-10-05 增补 Windows 项；2026-10-31 增补社区协作与 PR 审核项）**——按序执行，防止 README 的站点链接先于 Demo 上线：
      ① 给 `stable`（主分支）与 `beta` 打分支保护（禁强推 + 禁删除 + 含管理员）；两者均开启 `Require a pull request before merging` 与 `Require approvals`（至少 1 个批准）；外部贡献者的 PR 必须由用户本人人工审核批准；用户自有任务经独立 reviewer agent 复核通过后，可按用户常设委托以 `LYT259` 提交 `Approve` 并自动合入 `beta`；`stable` 仍按双端验证和发版门槛，不自动合并；禁止未经相应审批直接推送或合并；
      ② 检查 `Settings → General → Features` 中的 `Discussions` 已启用，并在转公开后实测大家可查看、发起和参与 Discussion；
      ③ 检查 `Settings → General → Features` 中的 `Issues` 已启用，并在转公开后实测大家可新建 Issue；
      ④ 确认外部贡献者可通过 fork 向 `stable` / `beta` 提交 PR；分支保护只限制直接推送与合并，不得阻止创建 PR；外部 PR 未经用户本人人工审核批准，不得合并到 `stable` 或 `beta`（自有任务的委托自动审批按①执行）；
      ⑤ **Windows 验证（2026-10-05 PR #198 落地，此前无法真机验证）**：手动 dispatch `.github/workflows/windows-smoke.yml`（公开仓标准 runner 免费），下载 artifact 截图人工核对——原生标题栏无红绿灯让位空隙、暗色渲染正常；然后打当期 `v*` tag，release.yml 的 build-windows 自动产出 NSIS 安装包，Release 资产含 `*-setup.exe`(+`.sig`)、更新器 feed 含 `windows-x86_64` 条目；
      ⑥ Demo 站（2026-11-01 用户定稿：双站点常设同步部署；同日并入 deploy.yml 自动化；2026-12-31 镜像迁至个人 LYT 账户 `pathblender-web.pages.dev`）：GitHub Pages 主入口由 deploy.yml（push beta 自动部署）以 `VITE_VIEWER_ONLY=1` viewer 构建产出，Cloudflare 备份镜像由同一工作流 `deploy-cloudflare` job 用**同一构建产物**自动直传（`CLOUDFLARE_API_TOKEN` secret 配置生效）；`verify` job 自动双端回读 `https://lyt259.github.io/PathBlender/sw.js` 与 `https://pathblender-web.pages.dev/sw.js` 核对缓存名版本部分均与树内一致，任一端失败或落后不得视为完成；
      ⑦ 核对 README 三语的「获取方式」链接与真实可达状态一致（补充 Windows 下载说明）；更新 feed / Release 资产对未认证用户转可达（无需改动——端点本就是 GitHub 公网 URL）；
      ⑧ 反馈渠道=GitHub Issues（转公开即活；README/指南/模板已指向 issues 链接）；Chief Delphi 发布帖由用户本人发（用户决定 2026-10-03）。

- [ ] **Homebrew cask 发布（owner 授权的外部步骤）**：每次发版后，如需经 Homebrew 分发——① 对已发布的 `PathBlender_<version>_universal.dmg` 计算 `shasum -a 256`；② 运行 `node scripts/gen-homebrew-cask.mjs <version> <sha256>` 生成 cask 正文；③ 以该输出在 `LYT259/homebrew-tap` 仓库更新 `Casks/pathblender.rb`。tap 已于 2026-11-09 经用户授权创建并公开（https://github.com/LYT259/homebrew-tap ，单提交 `e1455129`：0.1.10-beta.17 cask + `audit_exceptions/github_prerelease_allowlist.json` 预发布豁免）；当日曾对真实 tap 完成验证（该记录早于后续比较符回退）：`brew style --cask` 0 违规、`brew audit --cask --online` 通过、`brew livecheck` 钉线输出正确（0.1.10-beta.17）、隔离 appdir 真实安装 `brew install --cask` 成功（codesign strict 密封 OK、启动冒烟、卸载干净；Gatekeeper 首启弹窗路径未走，归上方「未验环境清单」第 2 项）。用户安装（Homebrew 7+）：`brew tap LYT259/tap` → `brew trust LYT259/tap`（信任第三方 tap，一次性）→ `brew install --cask LYT259/tap/pathblender`。红线不变：task agent 不得在没有用户明确指令时创建、推送或发布 tap 仓库（2026-11-09 创建属用户授权的验收操作）；本仓只提供生成器与契约测试（`scripts/gen-homebrew-cask.mjs` 零文件写入、零 git、零网络）。Do not let `brew style --fix` replace `depends_on macos: ">= :ventura"` with the bare symbol: on Homebrew 4.x the bare symbol means Ventura only, while the quoted comparator means macOS 13 or later on both old and new Homebrew versions.

- [ ] 发布帖（Chief Delphi）中注明：PathPlanner 移植关系与 MIT 来源、Choreo 互操作定位、零上传承诺

## 对外文案（Release 正文、发布帖与社区宣传）

- [ ] **简洁自然、少 AI 腔（2026-11-06 起，向前生效）**：更新说明一句话与 Release 正文都直说改了什么、为什么值得更新；删掉空话与模板化套话（「我们很高兴地宣布…」「敬请期待」一类）。宁短勿水。不批量回改历史 notes 与旧帖。
- [ ] **每篇 Release 保留一条简短 Star + Follow 邀请**：正文末尾一两句、自然口吻，不写推销段、不重复刷。`release-notes-for.mjs` 组装正文时**已在末尾自动附加一次**（全部语言 details 之外）——发布时**不要**再手动附加；发布后回读 Release 正文确认**恰一条**（多条=有人手动重复，删多余）。
- [ ] 既有文案要求照旧、不因简洁省略：英文为主 + 全量多语言更新说明（40 语，`version-notes.test.ts` 门禁）、第三方许可署名（PathPlanner/Choreo 移植注明）、已知问题如实标注。

## 更新签名密钥（tauri-plugin-updater，2026-08-30 集成）

- **密钥**：ed25519，`npx tauri signer generate` 生成，**无口令**。
  - 主副本：`~/.tauri/pathblender-updater.key`（权限 600，**空口令**——构建时需 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""`，install-desktop.sh 已带）；公钥 `.key.pub` 已写入 `tauri.conf.json`（可公开）。
  - 备份：离线/次要位置一份（本机 README 有恢复流程；保住 ~/.tauri 主副本即可）。
- **红线**：私钥绝不进 git 仓库/截图/日志/会话文件（同 AI 密钥纪律）。
- **本地构建**：`scripts/install-desktop.sh` 检测到 `~/.tauri` 密钥会自动导出 `TAURI_SIGNING_PRIVATE_KEY_PATH`，`createUpdaterArtifacts: true` 产出带签名的 `.app.tar.gz` + `.sig`。
- **发版时**：CI/手工用同一密钥签名上传 `.app.tar.gz` 与 `.sig` 到 GitHub Release，并生成 `latest.json`（版本号、平台产物 URL、签名）。endpoint 与 `tauri.conf.json` 保持一致（仓库名小写）：
  `https://github.com/LYT259/pathblender/releases/latest/download/latest.json`。
- **β 渠道**：`latest-beta.json` 由 `scripts/gen-latest-json.mjs` 随每次发版生成，stable 标签才另存一份为 `latest.json`（stable 抬高 beta）。应用内切换渠道走 `check_update`（Rust 侧决定读哪个 feed——插件 JS 的 `check()` 不接受 endpoint 覆盖）。
- **β feed 落点（2026-10-02 修复）**：GitHub 的 `releases/latest` 永不解析到 prerelease，而客户端 β 地址是 `releases/latest/download/latest-beta.json`——因此 release.yml 在每次 beta tag 发布后会把 `latest-beta.json` 以 `--clobber` 重新上传到**当前 stable release** 上（活指针，不是历史文物；安装包等资产永不改动）。验证口径：发完新 beta 后 `curl -s https://github.com/LYT259/pathblender/releases/latest/download/latest-beta.json | jq .version` 应等于最新 beta 号。
- **打包单一管线（2026-10-02 统一）**：本机 install-desktop.sh 与 CI release.yml 共用 `scripts/package-desktop-artifacts.sh`（图标注入 → ad-hoc 密封 → 严格校验硬门 → 重打 updater tar+sig → 重出 dmg）。此前 CI 注入图标后从不密封，下载版过不了本机装机必过的 strict codesign 校验。
- **统一说明来源（2026-10-02）**：`scripts/release-notes-for.mjs <版本>` 从关于页 VERSION_NOTES（bump-version.mjs 维护）+ `docs/release-notes/known-issues.md` 组装用户可读 Release 正文与更新 feed notes；GitHub Release 用 `-F` + `--generate-notes`（提交列表仅作附录）。修复了问题必须在同版把 known-issues 条目删掉。
- **丢钥后果**：已分发用户永远收不到自动更新，只能手动重装——发版前确认两处副本齐全。
- **应用内入口**：菜单「检查更新…」→ 有更新则下载安装并重启；feed 不可达（离线/私有仓 404）显示「检查失败」toast——按设计绝不误报「已是最新版」。注意：仓库保持私有期间，未认证客户端拿不到 release 资产（更新与下载同限）；转公开后该限制自动解除（GitHub 公网 URL）。

## 姊妹项目协调（发布时）

- GHPaths 侧 ADR-0013/0017/0018 以旧名「GHPathBlender core（MIT）」提及本项目——**不改其冻结的 ADR 正文**（两项目共守的 ADR 纪律）；名称（PathBlender）与许可证（Apache-2.0）的变迁在 GHPaths 实际集成 core 时由其自建新 ADR 记录，届时包名 `@pathblender/core`。
- `@pathblender/core` 首次 npm 发布后通知 GHPaths 侧锁定版本（其 ADR-0013 已把 semver 列为一等约束）。
