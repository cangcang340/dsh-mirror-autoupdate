# Mirror 酱应用更新管家（DSH 插件）

追踪 [Mirror 酱应用一览](https://mirrorchyan.com/zh/projects?source=maaplus-download) 中的 121 款应用，在 DSH 内完成 **提醒 → 下载 → 安装** 全流程，并通过完整备份 + 配置保留规则 + 失败回滚避免丢失配置数据。

适用版本：DSH `^0.4.0-rc.1`，Node `>=20`。

## 安装

1. 在 DSH **插件 → 添加插件 → 本地目录** 选择本仓库目录；或由 DSH 插件管理器安装 `dsh-mirror-autoupdate`。
2. 启用后右下角出现「Mirror 酱更新」胶囊，会话中可使用 `mirror_updater_*` 工具。

## 在插件市场里找到它

DSH 插件市场的公开目录是 `https://awesome-dsh-plugin.com/plugins.json`（仓库 `awesome-dsh-plugin/awesome-dsh-plugin`），收录需要往该目录加条目。两条路：

- **自建目录（立刻可用）**：[`market/plugins.json`](market/plugins.json) 是一份符合市场规范的完整目录文件。仓库发布后，在 **插件市场 → 目录设置 → 添加目录** 填入 `https://raw.githubusercontent.com/<owner>/dsh-mirror-autoupdate/main/market/plugins.json`，即可在市场搜到 `dsh-mirror-autoupdate`。
- **提交官方目录（对所有人可见）**：把 [`market/entry.json`](market/entry.json) 的条目（`name` / `url` / `category: tools` / `npm` / 中英 `description`）提 PR 到 `awesome-dsh-plugin` 清单。字段与市场解析器一致（`RegistryPlugin`：name、url、category、description、npm）。

已发 npm 时市场优先按 `npm: dsh-mirror-autoupdate` 安装；未发 npm 时可按 `url` 指向的 GitHub 仓库从源码安装。

## 免责声明

Mirror 酱是付费第三方分发服务，本插件不内置、不分发 CDK，也不托管任何应用的安装包。GitHub 回退下载直接连接各应用官方发布仓库。安装会备份并改写你选定的安装目录，首次安装前请确认目录正确，并可用 `dryRun` 预演。

**没有购买 Mirror 酱快速通道（CDK）也能用**：插件会检测 Mirror 酱是否可用（未配置 CDK / CDK 过期或无效 / 额度用尽 / 接口不可达），在提醒里写明原因，并自动回退到 **GitHub Releases** 下载——单连接断点续传、失败重试、按 GitHub 资产自带的 `sha256:` 摘要校验。

## 能力

- **目录与平台匹配**：内置应用一览快照（RID、名称、支持平台/通道），支持刷新目录；按 `support` 标记自动匹配 `stable / beta / alpha` 与当前 `os / arch`。
- **本机已安装探测**：只读扫描三类来源——① 卸载注册表（含 `InstallLocation` / `DisplayIcon`）；② **所有固定盘**的安装目录（盘根深度 2 + `Program Files`、`AppData`、桌面、下载目录），因此 `D:\GameTools\BetterGI` 这类自定义路径也能扫到；③ 开始菜单快捷方式（名称 + 目标路径）。匹配只认**词边界**（整名相等 / 完整 token / 连续 token 拼接 / 6 字以上长名包含），并额外接受 GitHub 仓库名作为别名，避免「Pane 匹配到 Control Panel」「MET 匹配到 Telemetry」这类误报。结果带来源（`directory` / `registry` / `shortcut`）与置信度，**需要用户确认**；可用 `roots` 参数补充扫描根目录。
- **关联 / 模糊搜索**：`mirror_updater_catalog` 与 `discover` 的 `query` 支持游戏名与别名——输入「明日方舟」会返回 MAA、MaaEnd、卫戍协议助手、明日方舟速通等同 IP 应用；实现为三层：名称/简介/《书名号》标签命中 → 关键词等价组（同一游戏的别名）→ 二元相似度兜底。每条结果带命中原因（`rid`/`name`/`tag`/`alias`/`fuzzy`）与匹配总数。
- **勾选追踪**：界面气泡的「选择应用」页提供带复选框的表格（应用 / RID / 本机已安装 / 平台 / GitHub 回退），可全选、清空、「追踪所选」；会话里用 `mirror_updater_track(rids=[...])` 批量追踪，已安装项会自动带上扫描到的安装目录与版本。
- **首次安装必须选目录**：表格上方有「首次安装目录」输入框；已安装的应用沿用扫描到的目录，未安装的应用必须在这里（或 `mirror_updater_track(installDir=…)`）指定目标目录才能安装，`mirror_updater_install` 会在缺少目录时直接拒绝并给出提示，避免装到不确定的位置。
- **手动定位（扫不到时）**：`mirror_updater_locate` 让你给出一个路径（可选同时查开始菜单快捷方式与正在运行的应用），插件在该路径下按**相似名称**搜索并判断是否存在，返回候选路径与相似度；界面「选择应用 → 扫不到？手动定位路径」可直接点「用这个」把候选目录写进追踪。相似度分档：完全一致 100 / 完整词 90 / 长名包含 80 / 二元相似度兜底。
- **提醒策略**：可设置**上限**（`maxPendingReminders`，超出丢弃最旧）、**次数**（`maxNotifyTimes`，默认 30）、**方式**（`notifyMethod`：`bubble` 仅界面气泡（默认）/ `session` 仅会话通知 / `both` / `none`）、**范围**（`notifyScope`：`initiator` 仅发起检查的会话（默认）/ `all`）与**重复间隔**（`renotifyHours`，**默认 24，即同一个更新每天提醒一次**，0=不重复）。提醒在忽略、已安装或已启动安装程序后不再重复。可在 `cordis.patch.yml` 配置，也可用 `mirror_updater_config(action="set_reminder_policy", ...)` 运行时修改（写入插件状态，立即生效）。
- **版本检查**：调用 `GET https://mirrorchyan.com/api/resources/{rid}/latest`（始终传 `cdk=`，即使未填写）；SemVer 比较，不降级；`code` 错误码按官方错误表给出中文提示。
- **Mirror 酱不可用检测与提醒**：无 CDK / CDK 过期（7001）/ 无效（7002）/ 额度用尽（7003）/ 不匹配（7004）/ 封禁（7005）/ 接口不可达 / 未返回下载地址，都会写进提醒并标记 `fallback: github`；版本信息在 Mirror 酱不可达时改从 GitHub Releases 获取。
- **会话通知默认关闭**：更新提醒只写进插件状态和界面右下角气泡，**默认不向任何会话发送消息**（`sessionNotice: 'off'`）。可选 `initiator`（只通知发起检查的那个会话）或 `all`；即使开启也只用 `agent.inject()` 追加上下文、**不唤醒会话**，文案固定为「自动通知 · 非用户指令」并明确「不需要执行任何操作」。
- **GitHub 回退下载**：
  - 仓库解析优先级：追踪时显式指定的 `githubRepo` > 内置已核实映射（MAA、M9A、MaaEnd、三月七小助手、BetterGI）> 目录中的 GitHub 主页（121 款中 84 款自带）。
  - 资产匹配：按平台/架构/包类型打分，剔除 checksum、签名、调试符号、依赖组件（如 `MAAComponent-*`）与增量补丁包；可用 `githubAssetPattern` 正则精确指定。
  - 传输：`Range` 断点续传（保留 `.part`）、有限次重试 + 退避、停滞检测（默认 45 秒无数据即重连），单连接不并发。
  - 校验：优先使用 GitHub 资产元数据中的 `digest: sha256:…`，并核对 `size`；不一致则丢弃，不安装。
  - 可选 GitHub Token（`mirror_updater_config action=set_github_token`）把 API 限额从 60 次/小时提升到 5000 次/小时。
- **下载（Mirror 酱路径）**：仅使用 API 返回的带时效 `url` 单连接下载（不使用 Range / 多线程，避免消耗 CDK 下载次数），按 `sha256` 与 `filesize` 校验后才允许安装；下载链接与 CDK 不写入状态文件、工具结果或日志。
- **安装与配置保护**：
  - ZIP：先完整备份安装目录，解压到临时暂存区，校验并拒绝符号链接 / 路径穿越 / 越界 `changes.json` 删除；`config/**`、`data/**`、`settings/**`、`user/**`、`profiles/**`、`*.db`、`*.ini` 等规则命中的文件永不覆盖或删除；写入失败自动从备份回滚。
  - 独立安装包（EXE / MSI / APK）：先备份配置，默认只下载不自动执行；显式 `confirm: true` 才启动安装程序。`.tar.gz` / `.7z` / `.dmg` / `.AppImage` 只下载，不自动安装。
  - 支持 `preserve` 追加自定义 glob、`preservePaths` 备份安装目录外的配置路径、`restore_backup` 手动回滚。
- **凭据存储**：CDK 与 GitHub Token 保存在 DSH 凭据记录 `mirrorchyan-updater/cdk`、`mirrorchyan-updater/github-token`，不进入 `cordis.patch.yml` 或配置导出。

## 快速使用

1. `mirror_updater_catalog(query="MAA")` 搜索应用。
2. `mirror_updater_track` 添加追踪：
   - `rid: "MAA"`、`installDir: "D:\\Apps\\MAA"`（应用安装目录绝对路径）
   - 可选 `source: "auto" | "mirrorchyan" | "github"`、`githubRepo: "owner/repo"`、`githubAssetPattern: "win-x64\\.zip$"`
   - 可选 `preserve: ["my-config/**"]`、`preservePaths: ["C:\\Users\\...\\AppData\\Roaming\\MAA"]`
   - 首次建议不填 `installedVersion`，以当前最新版本为基线；如本地已是旧版，可填本地版本号。
3. （可选）`mirror_updater_config(action="set_cdk", cdk="...")` 保存订阅 CDK；不保存则只用 GitHub 回退。
4. `mirror_updater_check` 检查更新。有新版本会收到提醒，提醒里会写明走 Mirror 酱还是 GitHub。
5. `mirror_updater_download` 下载并校验（`source` 可覆盖本次下载源）。
6. `mirror_updater_install`（可先 `dryRun: true` 预演）安装；ZIP 自动备份并保留配置，独立安装包需 `confirm: true`。

定时检查默认每 60 分钟一次，可在插件配置中调整 `checkIntervalMinutes`、`autoDownload`、`autoInstall`、`githubFallback`、`downloadRetries`、`stallTimeoutMs`、`installerSilentArgs`。

定时检查与界面按钮触发的检查**永不**向会话发通知；只有会话里显式调用 `mirror_updater_check` 且 `sessionNotice` 不为 `off` 时才可能通知发起者。

## 工具一览

| 工具 | 用途 |
|---|---|
| `mirror_updater_catalog` | 搜索/浏览目录与当前平台匹配情况 |
| `mirror_updater_discover` | 扫描本机已安装的目录应用并给出可勾选的表格 |
| `mirror_updater_locate` | 在用户指定路径 / 快捷方式 / 运行中应用里按相似名定位 |
| `mirror_updater_track` | 添加或修改追踪应用、安装/保留策略与 GitHub 回退设置 |
| `mirror_updater_check` | 检查版本、判定 Mirror 酱可用性并生成更新提醒 |
| `mirror_updater_download` | 下载并校验（Mirror 酱单连接 / GitHub 断点续传回退） |
| `mirror_updater_install` | 备份、保留配置、安全安装与回滚 |
| `mirror_updater_status` | 查看追踪、提醒、历史、Mirror 酱可用性与 GitHub 回退仓库 |
| `mirror_updater_github` | 查看某应用的 GitHub 发布、资产与当前平台推荐项 |
| `mirror_updater_config` | 设置/清除 CDK 与 GitHub Token、忽略提醒、取消追踪、恢复备份、刷新目录 |
| `mirror_updater_config`（`reminder_policy` / `set_reminder_policy`） | 读取或修改提醒方式 / 上限 / 次数 / 重复间隔 |

## 状态位置

`%DSH_HOME%\mirror-updater\`：
- `state.json`：追踪配置、提醒、历史（不含 CDK、Token 与下载地址）
- `downloads\`：已校验的安装包（GitHub 未完成时保留 `*.part` 供续传）
- `backups\<rid>-<version>-<time>\install\`：更新前完整快照
- `catalog-override.json`：刷新后的目录快照

## 说明

Mirror 酱是付费第三方分发服务，CDK 需自行订阅；本插件不内置或分发 CDK。版本检查不消耗 Mirror 酱下载次数，但每次向接口请求下载 URL 会消耗一次当日额度；GitHub 回退路径不消耗 CDK 额度，只受 GitHub API 速率限制（未认证 60 次/小时）。
