/**
 * Release Notes / Changelog Modal (`#changelogModal`) triggered from the top
 * navigation bar button (`#changelogBtn`).
 *
 * - Renders the full version history from newest to oldest using pure DOM nodes
 *   (zero innerHTML interpolation).
 * - Merges newer official GitHub releases from `/api/update/releases` when online.
 * - Provides per-version interactive action buttons:
 *   - Newer version  -> "更新" (downloads & installs that exact release tag)
 *   - Current version -> "当前版本" (disabled indicator)
 *   - Older version  -> "回退" (downloads & rolls back to that exact release tag)
 */

const BUILTIN_CHANGELOG_ENTRIES = Object.freeze([
  {
    version: "1.5.7",
    date: "2026-12-07",
    title: "浅色模式输入框/状态栏/壁纸全链路适配、修复浅色分块亮线回归 & 上下文占用新旧样式一键切换",
    items: [
      "【浅色模式全链路视觉适配（输入框预设 + 原生状态栏 HUD v2.6.3 + 侧栏时间戳 + 暗色壁纸融合）】重构宿主浅色主题探测（完整支持 CSS Color 4 `oklch`/`color(srgb)` 与宿主打底/前景文字亮度判定，彻底排除输入框与壁纸样式自污染），浅色 Antigravity 下自定义输入框预设、底部状态栏药丸/配额双环、左侧项目活跃时间及烧额横幅自动切换为高对比度浅色配色；同时在浅色壁纸场景引入瓷白柔光纱层，避免暗色壁纸与黑字互相吞字。",
      "【修复浅色模式与跨窗口壁纸共享下的 1024px 拼接亮线回归（PR #14）】收敛大面积卡片 `backdrop-filter` 至深色本机壁纸场景，在浅色画布（`is-light-canvas`）与跨 iframe 透底共享壁纸（`host-css-shared`）下改用高质感半透明玻璃层（覆盖美化页与桌宠面板），消除 Chromium ANGLE/D3D11 分块边界亮线。",
      "【「上下文占用」新旧样式一键切换按钮（通用页）】在「上下文占用」标题右侧新增小巧图标按钮，点击即可在「新版单色圆环 + 四行明细」与「旧版彩色饼图 + 双列图例」间无缝切换并本地持久化记忆，极简新版与经典旧版主题下均支持独立互切。",
    ],
  },
  {
    version: "1.5.6",
    date: "2026-12-06",
    title: "账号「无感秒切（高危）」免重启热切模式 & 修复壁纸模式下会话悬停提示窗暗色残影",
    items: [
      "【账号「无感秒切（高危）」模式（账号页顶部快捷开关 + 账号设置，默认关闭）】新增免重启热切引擎（`account_hot_swap.mjs`）：启用前强制弹出高危风险确认弹窗（需勾选已知晓并接受风控与会话变更风险方可开启）；开启后，所有手动切号、耗尽自动切号、回滚备份及 `agym accounts switch` 均不退出/不重启 Antigravity，直接原地加密备份并覆写系统凭据（注入新 `writer_id`），随后向本机 `language_server` 发送 `HasAuthToken` 唤醒热重载并同步 CDP 前端状态实现秒级生效；关闭即可一键恢复传统安全重启切号。",
      "【修复壁纸模式下左侧会话悬停提示窗残留暗色直角框】收紧宿主壁纸样式 `popupSurfaceBlock` 对 `[data-side]`、`[role=\"tooltip\"]` 与 `[data-radix-popper-content-wrapper] > *` 的匹配条件，排除透明外层定位壳以及空/隐藏/关闭态容器，根治鼠标移出左侧会话列表后偶尔残留空白暗色直角矩形及圆角外露暗角问题。",
    ],
  },
  {
    version: "1.5.5",
    date: "2026-12-06",
    title: "macOS / Linux 多端与 Antigravity CLI（agym）全面适配、8 类精准缓存掉底归因及增强链路瘦身",
    items: [
      "【macOS & Linux 全端适配（零改 `app.asar` · 桌面 + 无桌面 SSH 全覆盖）】新增集中式平台能力检测（`GET /api/platform`）与前端跨端自适应布局：macOS 与 Linux 桌面端默认采用不破坏 Apple 代码签名 / 权限的 CDP 零改包方案并自动生成 `.command` / `.sh` + `.desktop` 启动器；补齐 macOS（`osascript` / `vm_stat` / `launchctl` / `utun` 误报修复）与 Linux（`notify-send` / `/proc/meminfo` / GNOME & KDE 桌面代理识别 / ImageMagick 图片瘦身 / `bash`/`zsh` 兼容）原生系统能力；无桌面 SSH Linux 自动启用 `0o600` AES-256-GCM 本地加密账号保险库与免重启事务切号。",
      "【Antigravity CLI 专属伴侣（`agym` 命令行 + 升级 `/statusline` HUD）】新增零依赖命令行工具 `agym` / `agy-monitor`（POSIX 安装自动写入 `~/.local/bin`），支持 `status` 一屏总览、`usage --drops` 缓存掉底诊断、`watch` 实时分屏盯盘、`boost` 开关同步、`accounts` 查号/切号、`cdp` 启动器、`statusline` 桥接管理及 `web` 独立本地网页版（无桌面 SSH 自动输出 `ssh -L` 端口转发命令）；同步升级官方 `agy` CLI 底部 `/statusline` 实时显示模型、上下文占比、缓存命中率与 `5h`/`7d` 配额。",
      "【8 类精准缓存掉底归因、烧额预警防误报与汇总 CSV 修复】将原先笼统的「前缀改动」细化为 **对话压缩（`/compact`）/ 切换模型 / 切换档位 / 空闲超时 / 异常重试 / 宿主重建 / 部分失效 / 节点穿透** 8 类真实归因；重构异常烧额预警以结合缓存命中率与单次均值排除正常高频编程误报（默认门槛上调至 `600K`、消除 0 触发审查误警），关闭横幅后 60 分钟静默且跨重启持久化防反复弹窗；同步修复汇总 CSV 导出缺少 `await` 导致仅输出表头的缺陷。",
      "【增强规则 51% 瘦身、移除过期 4× 计费统计 & 钩子零空转优化】将注入的增强规则体量压减约 51% 降低常驻上下文开销；按官方最新计费规则移除过期的自定义子代理 4× 计费告警并替换为实时「外审 429 限流」指标；收窄大日志瘦身与命令快照匹配范围避开短命令开销，并为附件压缩钩子增加 `<1ms` 目录 `mtime` 极速短路路径。",
    ],
  },
  {
    version: "1.5.0",
    date: "2026-12-06",
    title: "本地 Diff 金鱼复审、改后未测提醒与连错熔断、提交前密钥防误推扫描及插件体检精准校准",
    items: [
      "【本地未提交 Diff「金鱼复审」（按需技能 + 掌握页一键直达）】内置按需技能 `fresh-diff-review`（零常驻 MCP 负担），融合零历史「金鱼」红队视角与本地 Diff 审查：点击「掌握」页总览或主 Agent 详情顶栏的 **`金鱼复审`** 按钮，一键派发独立只读子代理仅核对未提交改动与关联源码，聚焦 **逻辑回归 / 边界竞态 / 安全密钥 / 过度设计** 4 项硬清单，先输出带文件行号清单再由你决定是否修改。",
      "【改后未测提醒 & 连续报错熔断（工程纪律升级 · 全档零侵入）】「掌握」页新增源码变更核验追踪（识别 `edit_file`、`write_file`、`boost_apply_edits` 与 `run_command` / `boost_run_checks`，自动排除文档/图片与纯 `git status` 类命令），会话停手且改后未测时在列表标 **`未测`**、总览与详情顶栏标 **`改后未测`**；同步为「增强 → 工程纪律」挂载纯本地 `agy-code-discipline` 钩子，同一验证命令连续失败 `≥2` 次自动注入停手查根因熔断提示，通过即清零并在卡片抽屉展示实时熔断统计。",
      "【提交前密钥防误推扫描（防误删护栏升级 · 零日常打扰）】升级 `dangerGuard`（新增只读 `hooks/git_secret_scanner.mjs`）：**不拦截平时排障读 `.env`**，仅在开启护栏且执行 `git commit` / `git push` 时快速扫描暂存或待推新增行中的常见 API Key / 私钥 PEM 及误暂存 `.env` 等敏感文件，命中后脱敏弹窗二次确认（`force_ask`，确认即可放行）。",
      "【插件安全与首轮开销体检校准（「其他」页）】修复静态扫描对防御性 `PreToolUse` 护栏脚本（如 `danger_guard_hook.mjs`）的 `destructive_shell` 误报（支持去注释与真实 Shell 执行能力判定）；支持解析官方 `mcp_config.json` 嵌套 `tools.<name>.eager: true` 格式并按单工具实际 Schema 字节数估算常驻 Token；将首轮开销预警门槛拉高至合理区间（单插件 `6K / 15K`、总计 `12K / 20K`，进度条基线 `8K`），消除正常插件过度标红。",
    ],
  },
  {
    version: "1.4.9",
    date: "2026-12-05",
    title: "四池配额与账单导出、上下文热点与缓存归因、多端烧额预警与离桌推送、命令快照回滚及插件体检",
    items: [
      "【四池配额与账单导出（通用页）】底栏官方配额新增四池明细浮层（Gemini 标准 / Argon / Carbon 与 GPT&Claude），并结合近期燃速估算剩余可用时长；模型 Token 用量新增一键「导出表格 (CSV)」，同时改为按真实像素空间逐个将按钮文字精确收起为纯图标，杜绝各分辨率下的文字重叠。",
      "【上下文热点与缓存归因（通用页）】上下文饼图底栏新增「热点 Top 5」抽屉，一键定位最占上下文的大段内容或工具输出并快捷复制 `/compact`；请求记录列表升级 4 类 Prompt Cache 失效归因标签（切模型 / 空闲过期 / 宿主重启 / 前缀改动）及筛选。",
      "【异常烧额预警与离桌推送（多端联动）】实时监测单次突增烧额、连续工具空转与审查升级，联动侧边栏全局横幅、桌宠告警气泡与 Windows 桌面通知；「其他」页新增离桌推送模块，支持飞书 / 企业微信 / 钉钉 / Bark / 自定义 Webhook 并在任务结束、等待确认或异常烧额时推送到手机。",
      "【命令改文件一键回滚（`shellSnapshot` · 掌握页 + 增强页）】增强页新增全档零侵入「命令快照回滚」开关（总计 13 项），通过官方 `PreToolUse` 钩子以非侵入 `git stash create` 存档，在「掌握」页命令记录旁可直接点击「对比」查看统一 Diff 或一键「撤回」（撤回前自动创建保护备份）。",
      "【插件安全与首轮开销体检（「其他」页）】新增只读体检弹窗，全面扫描本机已装 Antigravity 插件的 Hook、MCP 工具数量、规则/技能首轮 Token 开销及高敏权限标记（修改 `app.asar`、OAuth 凭据、高危 Shell 等）。",
      "【命令大日志自动瘦身 & 沙盒记忆修复（后台）】并入 `contextOpt` 的官方 `PreToolUse` 大日志瘦身钩子在命令输出超过 `8.5KB` 时自动折叠并保留首尾与报错、完整原文落盘（保留原始退出码），大幅减少 10KB 溢盘重读；修复 `sandbox_memory_hook` 对 `0xC0000142` 的误自触发循环。",
    ],
  },
  {
    version: "1.4.8",
    date: "2026-12-05",
    title: "输入框粘贴附件零侵入自动压缩（首字优化）& 零 rAF 动态氛围特效画廊",
    items: [
      "【粘贴附件自动压缩（并入 `ttftBoost` 首字优化 · 全档零侵入）】新增官方 `PreInvocation` 钩子（`hooks/ttft_upload_compress_hook.mjs`）与同格式原地压缩引擎，无需改动 `app.asar` 或开启 CDP，在全部防封档位下自动生效。直接向输入框粘贴或拖拽大体积图片（`>1280px` 或 `≥180KB`）、视频（`≥1.5MB`）或音频（`≥512KB`）时，在模型读盘前自动原地同格式瘦身（图片缩至 `≤1280px` 并保留透明通道与原扩展名魔数，视频按 Gemini 抽帧特性压至 `1fps ≤1280px` 并保留原音轨，音频转单声道 `16kHz`）；仅收益达标时原子替换防膨胀，自动跳过 `/compact` 与 15 分钟前历史附件保护 Prompt Cache，纯文本轮次 `<5ms` 零负担，升级与同步自动保留开关状态。",
      "【动态氛围特效画廊（美化工作台 · 默认关闭按需开启）】「美化」页新增 4×2 动态氛围特效画廊，内置 7 套特效（**落雪冰晶 / 樱花飘落 / 细雨微光 / 荧光流萤 / 枫叶秋意 / 极光流星 / 数字雨阵**）及对应输入框屋檐/边角装饰，支持强度调节与 `控制台` / `原生窗口` / `输入框` / `全屏` 4 项作用域勾选；底层采用零 `requestAnimationFrame` 纯 CSS GPU 合成器引擎（静态 `<svg>` 与轻量动画层分离、双目标 `ResizeObserver` 跟随，原生 HUD 升至 `2.6.2` 并缓存有效配置防落盘闪断），默认关闭零额外消耗，按需开启畅玩。",
    ],
  },
  {
    version: "1.4.7",
    date: "2026-12-05",
    title: "社区实战 5 项增强：沙盒防撞墙、子目录规则、对话快捷交互、缓存过期防踩坑与防送中双端点体检",
    items: [
      "【沙盒防撞墙（`sandboxMemory` · 全档零侵入）】新增官方 `PostToolUse` + `PreInvocation` 双阶段钩子（`hooks/sandbox_memory_hook.mjs`），自动识别 Windows 低权限 `0xC0000142` / `-1073741502` 与沙盒/ADB 权限拦截并按命令指纹去重记忆（上限 40 条、14 天 TTL，过滤纯读命令），下次执行前单次提示优先改走 `boost_run_checks` 或免沙盒；增强页 `?` 抽屉支持实时查看与一键清空。",
      "【子目录规则（`nestedRules` · 全档零侵入）】新增官方 `PreToolUse`（只放行不拦截）+ `PreInvocation` 双阶段钩子（`hooks/nested_rules_hook.mjs`），读写深层模块时自动发现工作区根之下的 `AGENTS.md` / `GEMINI.md`（绝不重复加载根规则），经防提示词注入清洗与 3KB/文件、6KB/批预算裁剪后每会话仅一次性注入；`?` 抽屉可查当前会话已注入目录规则。",
      "【对话快捷交互（`chatUxBoost` · 中危注入，按防封档位锁定/记忆）】原生 HUD 升级至 `2.5.0`：复制 KaTeX 数学公式自动从 `application/x-tex` 还原纯净 `$...$` / `$$...$$` 告别乱码；空闲态新增一键 **「继续 ▶」** 续跑胶囊；无弹窗态支持 **双击 `Esc`** 快捷中断会话。默认「禁中高危」与「全禁」下自动锁定，切至「仅禁高危」或「关闭防封」解锁并记忆偏好。",
      "【上下文缓存过期防踩坑（并入上下文优化与底栏 · 全档零侵入）】长会话 `≥120K` tokens 且空闲静默 `≥10 分钟` 时自动判定 Prompt Cache 大概率已过期，侧边栏底栏亮起琥珀提醒横幅（一键复制 `/compact`、跳转跨窗接力或忽略），开启原生 HUD 时上下文圆环同步呈现琥珀光晕预警，防止冷重灌白烧额度。",
      "【代理防送中检测与双端点校验（并入「其他 → Gemini 网络优化」 · 全档零侵入）】体检新增零凭据 Cloudflare Trace 出口地区探测（仅取国家码与 PoP，不记录公网 IP）及 `daily-cloudcode-pa.googleapis.com` + `generativelanguage.googleapis.com` 双端点校验，命中 `CN`/`HK`/`MO`/`RU` 等受限地区立即置顶预警；Clash/Mihomo 独立 AI 组测速自动标记 `[地区风控]` 并在优选最快节点时主动避开。",
    ],
  },
  {
    version: "1.4.6",
    date: "2026-12-05",
    title: "免打开多端 SQLite 直读采集、安全审查分模型独立行、2026.12 完整定价表与原生登录额度同步",
    items: [
      "【免打开后台采集 & 多端 SQLite 直读】`scan_worker` 升级支持直接只读解码 `conversations/*.db`（含 `-wal` NTFS 缓存绕过）提取精确输入/缓存/输出/思考 Token、耗时与上游真实 `model_id`，按 `originCascadeId` 去重分支父步骤，并自动覆盖 `antigravity-cli` / `antigravity-ide` / `antigravity-backup` 多端目录；借随宿主常驻的 `boost_mcp` 挂载轻量后台采集守护（`mcp_telemetry_daemon`，检测到侧边栏租约活跃自动让权，多窗单主防重），不点开侧边栏也能持续记账与刷新底栏 HUD。",
      "【安全审查方案 B 与 2026.12 完整定价表】安全审查升级为按真实底层模型动态拆行（`safety-flash-lite`、`safety-gemini-4-hydrogen-sonar` 等，零硬编码并从报错日志自动学习别名），补齐 Windows 粘连 glog 切分、CLI 轮转日志发现与 `severity`/`confidence`/`fallback`/`trigger_rule` 诊断，且所有估算行均不污染右上角美元总账单；同步补齐 2026.12 全量模型定价表（修复 `gemini-4-neon` 计费偏差，支持 `carbon`/`argon` 12 月 1 日调价分界及 `hydrogen`/`helix`/`claude-5.5`/`fable-5.2`/`gpt-5.x~6.x`）。",
      "【原生登录账号与浮窗/钩子修复】账号中心新增 4 层当前登录邮箱回退链路（`refreshTokenHash` → 本机 LS `GetUserStatus` → `app_storage.json` → 捕获期 `userinfo`），修复原生登录不含 `id_token` 时无法匹配账号与更新额度的问题；修复输入框附着浮窗深色白底闪烁与 `backdrop-filter` 导致的「用量」二级子菜单裁切及双层边框；吸纳 PR #16 为 `mastery` 进度钩子增加 `Stop` 安全网防裸标签提前停机。",
    ],
  },
  {
    version: "1.4.5",
    date: "2026-12-04",
    title: "输入框风格画廊与浮窗全适配、还原全局提示词、双状态栏防重叠及 PR #15",
    items: [
      "【输入框风格与全浮窗适配】「美化」页新增 **12 套精选输入框风格画廊**、独立属性微调及 **AI 自定义创作**（内置 `composer_style_mcp` / `composer_style_cli` 与 `composer-style-creator` 技能，并修复 Windows 入口路径比对导致的 MCP 初始化 EOF 崩溃）；同步将 **`/` 命令、`@` 提及、模型/权限选择器、`+` 菜单与排队消息** 全部输入框附着浮窗统一适配当前输入框风格。",
      "【还原全局提示词】在 **「其他」** 页以独立卡片恢复 **「全局 Rules 预设 / 默认提示词注入」**（内置预设切换、Token 统计、`导入 .md` 与安全说明弹窗），同步适配极简新版与经典旧版布局。",
      "【双状态栏防重叠与阶段汇报加固】`AgyBackdrop.cs` 新增数据目录/配置消失自退出守护、直接监听 `native_hud_status.json` 心跳让位原生 DOM HUD 杜绝 `···` 重叠并保留 `showOverviewCard`，测试环境隔离不再拉起桌面伴侣；修复原生 DOM 弹窗右上角百分比 `popBadge` 未随 `≥90%` 红 / `≥75%` 琥珀变色的问题；收紧阶段汇报钩子（禁裸标签、非钩子轮严禁重复）降低提前停下任务的概率。",
      "【会话中心升级（PR #15）】吸纳 **PR #15** 并补充细节打磨：支持平滑切窗过渡、精确时间戳排序、正交进行中/待输入/当前状态徽章、极简不透明悬停操作条及常用/最近重复项优化。",
    ],
  },
  {
    version: "1.4.4",
    date: "2026-12-03",
    title: "内存管理首屏重构与吸纳 PR #14（根治极简纯色底合成器闪烁条纹）",
    items: [
      "【内存首屏】重构 **「AGY 内存管理」** 弹窗信息层级：**「AGY 宿主深度瘦身」**（Go / GPU / V8 上限与零侵入 Go 命令）与 **「自动优化」** 直接置顶首屏零滚动可见；精简冗余长文案，将原本霸屏的大块诊断横幅压缩为 **单行紧凑预警条** 并与进程明细一起下放。",
      "【根治闪烁】吸纳 **PR #14（`@GreenNa717`）** 并补齐桌宠分页：将极简新版（`html.ui-minimal`）顶栏、通用、掌握、美化与桌宠共 6 处容器的 `backdrop-filter` 统一收口到壁纸模式（并补齐 `isolation: isolate`），彻底消除无壁纸纯色底在 Windows Chromium 合成器分块处产生的 **垂直闪烁亮线伪影** 并减少 GPU 纹理回读。",
    ],
  },
  {
    version: "1.4.3",
    date: "2026-12-03",
    title: "53 周热力图、`Ctrl+K` 全会话搜索、真实 model_id 分组与核心工具 Eager 加速",
    items: [
      "【热力图与检索】「模型 Token 用量」新增 **53 周 Token / 活跃度热力图**（支持按 Token/请求数零请求切换、按真实 `model_id` 筛选、连续活跃天数与每日 Top 3 模型拆解）；顶栏新增 **`Ctrl+K` 全会话全文搜索**，零侵入检索全部历史 **命令 / 代码块 / 对话**（空搜可直览最近命令与代码，支持一键复制与跳转会话）。",
      "【真实模型分组】Token 用量统计、日志模型列表与单次请求明细统一改为 **优先按上游真实返回的 `model_id`（`upstream_model`）分组**（同槽位灰测切流如 `gemini-4-neon` 与 `gemini-4-neon-control` 自动拆清，悬停仍保留原请求档位对照）。",
      "【核心加速与防错】在 `mcp_config.json` 严格按官方嵌套格式仅将 **3 个高频核心工具（`boost_batch_search` / `boost_apply_edits` / `boost_run_checks`）设为 Eager 预加载**；新增 **全局 MCP 强制 `cwd` 校验** 杜绝相对路径误改插件目录；`boost_read_session` 默认压缩至 **≤8.6KB UTF-8 零落盘**；Windows `run_checks` 常规命令改走轻量 `cmd.exe`（省 **700–1,044ms/命令**，PS 语法自动回退）；`apply_edits` 补齐 **多处重复匹配冲突拦截、同文件多段串联与行号漂移唯一匹配兜底**。",
      "【引擎与卸载加固】补齐 14 项实证审计修复：`boost_mcp` 脚本更新空闲自动重载、多仓分账隔离、超时杀进程树防卡死、`mastery_summary_hook` 彻底跳过 Subagent、`session_handoff_hook` 零 SQLite 秒退、升级/同步自动刷新受控 Boost 规则块、一键卸载新增 `uninstalling.lock` 防抢主与 WSL2 伴生清理；并修复 **桌宠页卡片内边距** 与 **「其他」页免 TUN/Gemini 网络优化上下双行布局**。",
    ],
  },
  {
    version: "1.4.2",
    date: "2026-12-03",
    title: "「其他」页一键修复本机设置并卸载 & 美化工作台画廊重构",
    items: [
      "【一键卸载】「其他」页底部新增 **「卸载」** 按钮与二次确认弹窗（支持可选勾选是否一并清除个人配置与壁纸）：一键自动停止壁纸/桌宠伴侣并恢复主窗口不透明度、清理实时注入样式/汉化与官方 CLI `statusLine` 回调、还原原版 `app.asar`（客户端运行中则自动排入退出后原子还原），并在释放句柄后安全移除插件目录。",
      "【美化重构】美化工作台升级为单行可滚 **4 组预设色调**、左侧紧凑 `1×6` 配色 + 右侧宽幅实时预览，右侧壁纸区改为 **16:9 竖向滚动壁纸画廊** + 控制区双栏并实现左右列底部齐平。",
    ],
  },
  {
    version: "1.4.1",
    date: "2026-12-02",
    title: "极简新版全量重构、全屏壁纸零重叠与紧急内存/软路由修复",
    items: [
      "【极简新版】全面推出 **Apple 极简新版 UI** 并支持美化页顶部 **「极简新版 / 经典旧版」** 无损切换；重塑 7 大分页视觉层次、滑动导航与微交互动画、毛玻璃通透感及全分辨率响应式适配，并将 **「其他」** Tab 移至顶栏最末尾（桌宠右侧）；账号页新增 **条形 / 卡片 / 小卡片** 单钮轮切视图；移除冗余全局 Rules 区块并精简「其他」页与内联更新公告。",
      "【全屏壁纸】原生壁纸引擎升级至 **v10（`2.3.7`）**：排除内置浏览器浮层根治壁纸致浏览器白屏；通过左侧栏感知 + 主对话输入框几何重叠检测，彻底修复全屏（含展开/收起侧栏）底层顶栏、聊天与输入框透出重叠及死黑无壁纸问题，普通分屏零误伤；主进程支持壁纸引擎变更热重载。",
      "【内存与网络】多浏览器并发或本机内存冲至 ≥97% 高压线时自动穿透 10 分钟冷却紧急回收多会话缓存；`proxyAwareFetch` 新增原生 **IPv4 直连兜底**，绕过软路由/OpenWrt IPv6 黑洞与 10 秒硬超时，修复桌宠包与 GitHub 资源下载失败。",
    ],
  },
  {
    version: "1.4.0",
    date: "2026-12-01",
    title: "上下文优化全套实证降耗、AGY 宿主深度内存瘦身与左侧中文时间统一",
    items: [
      "【上下文优化】增强页首位新增 **「上下文优化」**（默认开启）：`boost_run_checks` 全绿压成 2–3 行统计、报错仅留堆栈与日志指针；`boost_read_delta` 支持文件级子区间未变更跳过与改后差量返回；`boost_batch_search` 新增 `git diff`/多文件搜索 **语义提纯 + 骨架清单 + ≤7.2KB 防落盘直给**；`boost_context_ledger` 机械钉死「已改/已测/未核实边界」防压缩幻觉，并给自家进度钩子瘦身 ~60% + 同轮去重。132 轮真实长会话回放：**单窗净省约 226KB（88K–90K tokens，动态上下文降 26%–27%）**，详情弹窗内置实测表图。",
      "【宿主瘦身】内存弹窗新增 **「AGY 宿主深度瘦身」**：支持启动期硬控 Go `language_server`（`GOMEMLIMIT` + `GOGC`）、Chromium GPU 纹理上限与 Electron V8 老生代上限；点击「立即优化」同步向主进程发送真回收信号（清理 HTTP/代码缓存、后台标签节流与 GC），并保留**防封 `medium`/`strict` 零侵入 PowerShell Go 环境变量一键复制**及 Top 进程提交内存透视。",
      "【中文时间】统一左侧项目活跃角标、宿主侧栏原生短时间（热升至 `2.1.0`）与会话中心相对时间为清晰中文（`刚刚 / X分钟 / X小时 / X天 / X个月 / X年`），彻底消除“大几十 `d`”与 `2mo` 混用并加宽悬停留白防遮挡。",
    ],
  },
  {
    version: "1.3.9",
    date: "2026-12-01",
    title: "Gemini 网络优化、三轮异常值剔除体检与独立 AI 组分流",
    items: [
      "【三轮体检】「其他」页新增 **Gemini 网络优化** 卡片，支持一键 **3 轮实测（自动剔除离群毛刺取均值）**，对比 HTTP/2、HTTP/1.1 冷连与热复用耗时、检测 TUN + 系统代理套娃冲突、拆解历史真实请求首字并支持 **保存基线前后对比**。",
      "【隧道保活】内置零解密 **HTTP/2 隧道预热保活**（每 25s 发送 8 字节 PING，不换出口 IP、零账号凭证、全月流量仅约 26MB），实测热通道首包稳定 **82–92ms（比冷连快 ~75%）**；同步支持启动注入 **`--disable-quic`** 避开国内 UDP QoS 黑洞。",
      "【安全分流】节点策略严格可选——默认 **「跟随设置」**（绝不自动切节点，保护固定 IP、养号与前台流量）；可选 **「自动切换」** 仅对接本机 Clash/Mihomo **独立 AI/Gemini 策略组**（屏蔽前台主组 + 30 分钟稳态锁定），并提供 **一键复制 Mihomo 专属分流覆写**。",
    ],
  },
  {
    version: "1.3.8",
    date: "2026-12-01",
    title: "右侧概览栏实时遥测卡、增强页降序分组与全链路 CPU/内存瘦身",
    items: [
      "【概览状态】Antigravity 右侧 Overview 栏下方新增 **实时遥测状态卡**（CDP 与原生注入双端同步），一屏直显 **真实模型 ID、上下文进度条、tok/s、缓存命中率与 5h/周额度条**，支持状态栏弹窗一键显隐并遵循额度隐私总开关。",
      "【增强重排】增强页按实际作用降序重排并拆分为 **「建议开启（默认开 · 5 项）」**（跨窗接力、首字优化、打包合并做、原生少回合、工程纪律）与 **「按需开启（默认关 · 3 项）」**（防误删护栏、防审省额度、额度重置续跑），老用户已保存开关不受影响。",
      "【后端降耗】扫描器空闲时 **跳过 `step_ledger` 全表扫描与 WAL 写盘** 并自动退避，新增 `(step_type, created_at_ms)` 索引；HUD 刷新改用轻量单行查询跳过全表聚合；`storage` 与 `boost_mcp` 接入 `stat` 缓存并过滤无关 WAL 唤醒，消除空闲 CPU 空转。",
      "【注入瘦身】原生主进程 Hook 改为 **< 2 KB 轻量增量同步**（不再周期性重传 ~60 KB 渲染器源码与 Base64 引导图）；宿主汉化合并为 **单遍剪枝 `TreeWalker`**、跳过流式打字与代码块子树；HUD 与额度卡片新增脏检查，数据未变零 DOM 重写。",
    ],
  },
  {
    version: "1.3.7",
    date: "2026-12-01",
    title: "音视频首字压缩、Gemini 提效保活、旧状态栏额度动画与 PR #13",
    items: [
      "【旧栏动画】旧版悬浮状态栏补齐 **5h + 周双环剩余额度**、窄屏三档防截断与 **60fps 幕布滑展/微光过渡动画**（轻量模式自动关闭）。",
      "【音视压帧】首字优化新增 `boost_compress_media`：大视频自动压成 `1fps ≤1280px` 轻量 MP4（实测 **17.4MB → 0.52MB / -97%**），大音频转 `32kbps MP3`，无 `ffmpeg` 自动透传。",
      "【提效保活】`boost_batch_search` 新增 `outline` 大纲定位；规则引导调研子代理显式降档 `flash`；跨窗接力自动原样保活 **活跃文件/硬约束原话/最近验证** 并支持按模块折叠。",
      "【护缓拆思】活跃长会话（`≥80K`）切规则/MCP 开关支持 **「暂存，空闲生效」** 防击穿前缀缓存；请求明细拆分 **思考 token 占比** 并标注 **缓存击穿/过期/切模**。",
      "【壁纸默认】新装默认关闭 **图片壁纸与整机壁纸**（点击开启自动选好默认图），老用户已有配置不受影响。",
      "【macOS修复】吸纳 PR #13（@WhiteNorth）：仅装 CLT 的 macOS 优先使用 `/usr/bin/swiftc` 自动注入 `SDKROOT`，修复桌宠编译失败。",
    ],
  },
  {
    version: "1.3.6",
    date: "2026-12-01",
    title: "默认「禁中高危」、降级条款免责确认弹窗与变灰悬停指引",
    items: [
      "【默认合规】响应新版 Google Antigravity 服务条款，新装默认防封调整为 **禁中高危**（默认零侵入贴背透明 + 旧版浮窗、不改 `app.asar`、禁用多账号与代理注入）；**已保存个人配置的老用户不受影响**。",
      "【风险确认】关闭防封或切向更危险档位时新增 **风险与服务条款确认弹窗**，逐条标明触及的官方条款（`6(a)` / `6(b)` / `6(c)` 与本机内部 RPC）并附 **开源免责声明**，确认后才会生效。",
      "【锁灰指引】鼠标移入「美化 / 其他 / 账号」页任意变灰选项时浮现 **小窗口提示** 指引前往「其他」页修改防封等级；「账号」页锁定状态下醒目展示 **「关闭防封模式才可使用」** 并支持一键直跳。",
      "【作者归来】**谷歌大赦天下，谷考子已归来**。",
    ],
  },
  {
    version: "1.3.5",
    date: "2026-11-30",
    title: "跨窗接力（全史脉络 + 自动识别）、复制会话 ID 与左侧项目活跃时间",
    items: [
      "【跨窗接力】增强页新增第 8 项开关 **跨窗接力**（默认关闭）：提供 `boost_read_session` 工具与 `PreInvocation` 自动识别钩子，新对话贴出本机历史会话 ID 即自动拉取 **全史需求脉络 + 最新压缩摘要 + 压缩后增量**；56MB 主会话实测 **接力额度省 81.1%（5.3×）、上下文轻 5.5×、耗时减半**，详情弹窗内置三方实测对比图。",
      "【一键复制】通用页普通与收藏会话行右侧新增 **一键复制会话 ID** 图标，配合跨窗接力秒开新窗无缝续跑。",
      "【项目时效】左侧项目列表右侧新增 **最近会话距今时间** 角标（常态右对齐、悬停平滑左移至 `⋮` 左侧防遮挡），自动按 `<14天` / `14–29天` / `≥30天` 区分色温，一眼识别久未使用的老项目直接归档。",
      "【作者摸鱼】**Gemini额度已空，暂不继续更新，还有 2.7d 重置，亿万用户必须忍耐**。",
    ],
  },
  {
    version: "1.3.4",
    date: "2026-11-29",
    title: "四项实战增强开关 & 左侧会话悬停防误触",
    items: [
      "【额度续跑】新增 **额度重置续跑**：单账号跑长任务撞 5h/周额度停住后，窗口恢复且确认余量自动唤醒原会话续跑（严格只发 1 次，人工接管自动撤防），**零切号零封号风险**。",
      "【纯规提速】新增 **工程纪律**（先读后改、实证交付、反过度防御）与 **原生少回合**（并行读查少往返）双纯规则开关，**零 MCP 零额外审查开销**。",
      "【防误删盾】新增 **防误删护栏**：纯本地 `PreToolUse` 钩子，0 Token 消耗拦截 `rm -rf /` / `irm | iex` / 外传 `.env` 等毁灭命令，对 `git reset --hard` / 强推等强弹确认。",
      "【防误归档】修复壁纸模式下左侧长会话悬停与右侧图标重叠问题：悬停时 **长标题自动截断留白 8px、0 抖动**，并 **隐藏悬停归档按钮**（归档保留在 `⋮` 菜单内），杜绝手滑误归档。",
    ],
  },
  {
    version: "1.3.3",
    date: "2026-11-29",
    title: "增强页去伪存真瘦身 & Windows 软链入口修复",
    items: [
      "【增强瘦身】直接砍掉「先目录再精读」与「压输出砍废话」——**实测下来基本屁用没有**（Antigravity 原生 `read_file` 分行免审 + 长日志自动截断已够用，绕走 MCP 切片反而多一层审查延迟），只留真正有用的 3 项。",
      "【软链修复】吸纳 PR #12（@Elosiad）：入口改用真实路径比对，解决 Windows `~/.gemini/config` 使用 **NTFS Junction 软链**时侧边栏、MCP 与扫盘进程启动直接退出的问题。",
    ],
  },
  {
    version: "1.3.2",
    date: "2026-11-29",
    title: "防封回调「仅禁高危」、PR #11、多屏缩放与 RPC 节流",
    items: [
      "【默认档位】防封默认切回 **仅禁高危**，只禁多账号切号，**保留原有壁纸、状态栏与免 TUN 代理**不被改动。",
      "【交接防闪】吸纳 PR #11（@GreenNa717）：CDP 失权熔断、**退位保留新实例宿主 DOM**、补注前重读磁盘最新配置，租约变更 30ms 内退位。",
      "【多屏缩放】修复多屏不同缩放比下 **桌宠右键菜单/二级菜单飞偏**、跨屏拖拽跳变与锁徽章错位，全程改用 Win32 物理像素定位。",
      "【RPC 节流】`GetUserStatus` 独立缓存 **30 分钟**，额度轮询活跃 **2 分钟** / 挂机闲置退避 **10 分钟**（防闲置自锁 + 失败指数退避），挂机 scoped RPC 降约 **95%**。",
    ],
  },
  {
    version: "1.3.1",
    date: "2026-11-29",
    title: "更新公告全面瘦身与主次高亮排版",
    items: [
      "【全历史精简】重写 **v1.0.0 至 v1.3.1** 全部公告，每项严控百字以内、砍掉底层流水账。",
      "【悬挂缩进】主标题分层隔断，采用 **固定标签胶囊 + 正文悬挂对齐** 与重点加粗高亮，主次一目了然。",
    ],
  },
  {
    version: "1.3.0",
    date: "2026-11-29",
    title: "四档防封模式、首字优化与防审省额度",
    items: [
      "【四档防封】新增关闭 / 仅禁高危 / **禁中高危（默认）** / 全禁严格四档，**自动记忆各档配置**。",
      "【首字优化】读本地大图先压 **≤1280px WebP**，实测带图续聊平均首字 **9.76s → 5.65s（-42.1%）**，弹窗内置对比图。",
      "【防审省额度】顺应白名单减少误审扣额，内置 **4× 代理自检** 与后台审查实时看板，支持 MCP 开关热刷新。",
      "【稳定修复】根治重启后 **状态栏重叠闪烁** 与 **过期额度锁死**，合入 PR #10 性能与中文输入法失焦修复。",
    ],
  },
  {
    version: "1.2.4",
    date: "2026-11-28",
    title: "修复 /compact 压缩误触发掌握汇报",
    items: [
      "【钩子修复】合入 PR #9（@Elosiad），识别并跳过 **/compact** 指令，不再污染上下文压缩摘要。",
    ],
  },
  {
    version: "1.2.3",
    date: "2026-11-28",
    title: "修复客户端升级后美化失效死锁",
    items: [
      "【退出落盘】新增独立退出原子替换进程，解决 Windows 升级覆盖后文件锁导致 **壁纸/HUD/汉化无法补注**。",
      "【状态提示】美化页明确展示 **「已持久化 · 重启生效」** 引导。",
    ],
  },
  {
    version: "1.2.2",
    date: "2026-11-27",
    title: "深度中文汉化 v2、「增强」页与免 TUN 代理",
    items: [
      "【深度汉化】全新词典驱动汉化引擎，全面覆盖宿主界面，切回英文可 **无损还原**。",
      "【增强分页】新增默认关闭的 **批处理 / 先看目录 / 压日志** 三项加速开关，配悬停与全屏说明。",
      "【免 TUN 代理】支持系统代理与 HTTP/SOCKS5 自定义代理，一键测速并支持强制 HTTP/1.1。",
      "【安全加固】支持 macOS/Linux 系统钥匙串、卸载自动还原原版并自休眠，消除热替换风险。",
    ],
  },
  {
    version: "1.2.1",
    date: "2026-11-27",
    title: "macOS 原生桌宠、界面精简与账号加权总余量",
    items: [
      "【macOS 桌宠】合入 PR #8（@WhiteNorth）原生 Swift 透明桌宠，并加固防误杀、防休眠闪退与节能降频。",
      "【界面精简】全面清理冗余技术说明文案，收紧「其他」分页留白，一屏展示核心开关。",
      "【层级加权】自动识别 Free / Pro / **Ultra 5x / Ultra 20x** 并按真实权益加权汇总总余量。",
    ],
  },
  {
    version: "1.2.0",
    date: "2026-11-27",
    title: "全链路内存/显存深度减负 & 轻量省显存模式",
    items: [
      "【内存大瘦身】流式扫描消除 **300–520 MB** 峰值抖动，后台扫描迁入线程省下独立进程开销。",
      "【显存降载】伴侣禁止放大解码、桌宠按轨懒加载、壁纸离线预模糊，空闲/遮挡自动降频暂停。",
      "【轻量模式】新增可选 **「轻量省显存模式」**，一键关闭毛玻璃与装饰动画进一步省资源。",
    ],
  },
  {
    version: "1.1.9",
    date: "2026-11-27",
    title: "新增「Gemini 猫娘」按需下载桌宠",
    items: [
      "【轻量化内置】主安装包仅留 **69 KB** 透明预览卡，不撑大插件体积。",
      "【按需下载】点击自动从官方 Release 拉取 **144 帧高清动画包**（带代理与 SHA-256 校验），可随时删包释放空间。",
    ],
  },
  {
    version: "1.1.8",
    date: "2026-11-26",
    title: "官方合规额度通道 & 额度总开关",
    items: [
      "【合规通道】优先读取 CLI `statusLine` 零请求快照，**彻底禁绝直连探测接口**防风控。",
      "【一键总开关】新增「其他」分页与 **额度查询总开关**，关闭后前后台全面停查且全界面自动无缝补位。",
    ],
  },
  {
    version: "1.1.7",
    date: "2026-11-26",
    title: "多账号分组管理 & 消除 AT 过期误报",
    items: [
      "【账号分组】预置 `default / pro / ultra 5x / ultra 20x` 并支持自定义分组，总余量与筛选实时联动。",
      "【体验修复】消除闲置账号 **AT 过期误报**，根治异常提示条闪烁并严禁轮询封禁/过期号。",
    ],
  },
  {
    version: "1.1.6",
    date: "2026-11-26",
    title: "异常账号处理、修复侧栏消失 & 吸顶栏壁纸遮罩",
    items: [
      "【异常管理】合入 PR #5（@GreenNa717），精细识别封禁/验证/过期态，支持 **低风控一键刷新 AT** 与快速验证引导。",
      "【紧急修复】合入 PR #6（@Elosiad），彻底解决未开壁纸时 **侧栏 Projects 列表消失** 问题。",
      "【无缝遮罩】全站吸顶栏加上 **1:1 同源壁纸遮罩**，滚动文字不再穿透重叠。",
    ],
  },
  {
    version: "1.1.5",
    date: "2026-11-25",
    title: "修复持久注入报 ENOENT 异常",
    items: [
      "【注入热修】Windows Electron 运行时自动改用 `original-fs` 读写磁盘文件，修复升级后无法写回补丁的问题。",
    ],
  },
  {
    version: "1.1.4",
    date: "2026-11-25",
    title: "持久纯 CSS 整机壁纸、毛玻璃全覆盖 & 额度双圆环",
    items: [
      "【方案三壁纸】新增 **持久纯 CSS 注入**，免快捷方式且文字 **100% 锐利**，主窗与控制台无缝共享连续壁纸。",
      "【原生底栏】升级 Shadow DOM 输入框状态栏，新增 **5h/周双圆环额度** 与丝滑联动帘幕动画。",
      "【保守切号】对齐 Cockpit 低风控策略，关闭闲置号后台轮询，切号更稳健。",
    ],
  },
  {
    version: "1.1.3",
    date: "2026-11-24",
    title: "AGY 全量内存管理 & 桌宠多行进度气泡",
    items: [
      "【内存管理】顶栏新增 **实时 RAM 胶囊** 与诊断弹窗，支持一键安全释放内存及超阈值自动瘦身。",
      "【HUD 修复】彻底隔离控制台 DOM，修复底部上下文圆环乱串，并新增可选 **零 UIA 省内存模式**。",
      "【桌宠气泡】拆分 `{quota5h}/{quota7d}` 变量，新增多行 **「会话进展」** 列表展示。",
    ],
  },
  {
    version: "1.1.2",
    date: "2026-11-24",
    title: "可插拔 AI 桌宠工作室（PR #3）",
    items: [
      "【桌宠工作室】合入 PR #3（@GreenNa717），新增 **6 轨帧动画工作室**、透明桌宠伴侣与 **AI 生图制帧 MCP 工具链**。",
      "【实时额度】桌宠气泡支持实时显示剩余额度，同步补齐高分屏 DPI 与防孤儿守卫。",
    ],
  },
  {
    version: "1.1.1",
    date: "2026-11-24",
    title: "更新公告单版本升降级 & OAuth 自动续签",
    items: [
      "【版本穿越】顶栏新增「更新公告」弹窗，支持任意历史版本 **一键更新或回退**（保留配置）。",
      "【OAuth 修复】修复 401 误报并打通全链路自动续签；移除已合并的 Argon 池并修复回退切模型卡滞。",
    ],
  },
  {
    version: "1.1.0",
    date: "2026-11-24",
    title: "多账号安全管理与自动切号上线",
    items: [
      "【账号中心】新增 **DPAPI 硬件加密保险库**，支持捕获当前号、浏览器 OAuth 授权与批量导入导出。",
      "【自动切号】支持一键安全切号（自动备份回滚）及 **5h/周额度耗尽自动切号**，重启自动续跑运行中会话。",
      "【掌握增强】掌握页新增消息输入框（支持图片与技能指令），并精准核验真实上游模型。",
    ],
  },
  {
    version: "1.0.13",
    date: "2026-11-22",
    title: "精准首字延迟（TTFT）与真实吐字速率",
    items: [
      "【精准测速】解析本地会话纳秒时间戳，为每轮对话补齐 **真实首字（TTFT）**、总耗时与精确速率。",
      "【启动优化】壁纸伴侣冷启动探测改为短轮询，消除高负载误判。",
    ],
  },
  {
    version: "1.0.12",
    date: "2026-11-22",
    title: "伴侣防闪黑加固 & 休眠锁屏自动恢复",
    items: [
      "【防崩防闪】修复壁纸反复闪黑、残留半透明透底与弹窗重入崩溃，新增 **休眠/锁屏自动恢复**。",
      "【多会话同步】切会话实时同步底部 HUD，修复分屏误隐藏圆环。",
    ],
  },
  {
    version: "1.0.11",
    date: "2026-11-22",
    title: "官方 5 小时 / 周配额圆环看板",
    items: [
      "【实时配额】免配置静默直连本机服务，展示 **5h 与周剩余配额圆环** 及精确重置倒计时。",
      "【布局锁定】顶栏双列等高锁定，展开模型明细仅内部滚动不撑高页面。",
    ],
  },
  {
    version: "1.0.10",
    date: "2026-11-21",
    title: "侧边栏防叠色 & WSL2 隧道加固",
    items: [
      "【视觉修复】优化 CDP 图层遍历，解决侧边栏多层叠加发灰遮挡壁纸。",
      "【WSL2 加固】修复大响应截断与跨端路径转换，并支持自更新自动重编伴侣。",
    ],
  },
  {
    version: "1.0.9",
    date: "2026-11-21",
    title: "Win + WSL2 美化适配 & 请求明细弹窗",
    items: [
      "【WSL2 适配】完整支持 **Win + WSL2（含 NAT）** 整机壁纸与免管理员回环隧道。",
      "【请求记录】新增 **10 项单次请求明细弹窗**，掌握页支持常用会话置顶与图片并排画廊。",
    ],
  },
  {
    version: "1.0.8",
    date: "2026-11-21",
    title: "全屏宽窄自适应排版 & 性能优化",
    items: [
      "【自适应布局】全面适配宽屏/矮窗排版，窄输入框按优先级优雅收起指标不截断。",
      "【全屏联动】控制台全屏自动隐藏底部 HUD，同步优化伴侣解码与后端扫描性能。",
    ],
  },
  {
    version: "1.0.7",
    date: "2026-11-21",
    title: "底部状态栏自由勾选 & 双屏熔断防护",
    items: [
      "【自由定制】点击底部圆环弹出菜单，自由勾选 **速率 / 缓存 / 模型 / 上下文** 显示项。",
      "【指引防遮】新增悬停打开控制台图解指引，补齐双屏防覆盖熔断与配额弹窗避让。",
    ],
  },
  {
    version: "1.0.6",
    date: "2026-11-21",
    title: "GPU 硬件加速贴背 & 圆环精度 10 项修复",
    items: [
      "【跟窗丝滑】贴背伴侣升级 **GPU 硬件加速与 VSync 跟窗**，异常退出自动还原主窗不透明度。",
      "【精度修复】修复压缩摘要虚高、跨会话借速与新对话清零等 **10 项统计精度问题**。",
    ],
  },
  {
    version: "1.0.5",
    date: "2026-11-21",
    title: "子 Agent 权威状态 & 安全路径校验",
    items: [
      "【状态准确】接入权威子 Agent 状态防长任务误判结束，修复思考标签泄露并补全精准改行统计。",
      "【安全加固】拦截高危 UNC 与可执行文件直开，隔离各会话 Hook 状态并修多 DPI 灯箱偏移。",
    ],
  },
  {
    version: "1.0.4",
    date: "2026-11-20",
    title: "定时总结默认关闭 & 竞态修复",
    items: [
      "【按需开启】「掌握」页定时总结改为默认关闭，修复中途开启无响应与轮询竞态。",
    ],
  },
  {
    version: "1.0.3",
    date: "2026-11-20",
    title: "原生全窗不透明图片灯箱",
    items: [
      "【高清看图】点击掌握页图片拉起 **100% 不透明原生灯箱**，支持滚轮缩放、拖拽与定位目录。",
    ],
  },
  {
    version: "1.0.2",
    date: "2026-11-20",
    title: "「掌握」页内联图片预览",
    items: [
      "【图片画廊】自动提取对话历程中的本地图片，提供缩略图网格与缩放浮层。",
    ],
  },
  {
    version: "1.0.1",
    date: "2026-11-20",
    title: "一键自更新、会话跳转与防孤儿窗",
    items: [
      "【便捷入口】顶栏新增 **自动检查更新 / 一键升级** 与 GitHub 入口，掌握页支持一键跳转原会话。",
    ],
  },
  {
    version: "1.0.0",
    date: "2026-11-20",
    title: "首个开源正式版",
    items: [
      "【三大核心】首发交付 **通用（遥测与配额）**、**掌握（多 Agent 协作与历程）**、**美化（主题/壁纸/底部 HUD）** 及全平台一键安装脚本。",
    ],
  },
]);

function normalizeVersionText(v) {
  return String(v || "")
    .trim()
    .replace(/^v/i, "");
}

function compareSemverLocal(a, b) {
  const parse = (v) =>
    normalizeVersionText(v)
      .split("-")[0]
      .split(".")
      .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function parseReleaseBodyToItems(bodyText, fallbackTitle) {
  const lines = String(bodyText || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const items = [];
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line) || /^---+$/.test(line) || /^!\[/.test(line) || /^\|/.test(line)) {
      continue;
    }
    const cleaned = line
      .replace(/^[-*•]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .trim();
    if (cleaned.length >= 4) {
      items.push(cleaned);
    }
    if (items.length >= 5) break;
  }
  if (items.length === 0 && fallbackTitle) {
    items.push(fallbackTitle);
  }
  return items;
}

function appendEmphasisRuns(parent, text) {
  const raw = String(text || "");
  const parts = raw.split(/(\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      const strong = document.createElement("strong");
      strong.className = "changelog-item-em";
      strong.textContent = part.slice(2, -2);
      parent.appendChild(strong);
    } else if (typeof document.createTextNode === "function") {
      parent.appendChild(document.createTextNode(part));
    } else {
      const span = document.createElement("span");
      span.textContent = part;
      parent.appendChild(span);
    }
  }
}

function appendFormattedChangelogItem(li, rawText) {
  const text = String(rawText || "").trim();
  const tagMatch = text.match(/^【([^】]{1,12})】\s*(.*)$/);
  if (tagMatch) {
    const tagEl = document.createElement("span");
    tagEl.className = "changelog-item-tag";
    tagEl.textContent = tagMatch[1];
    li.appendChild(tagEl);
    const bodyEl = document.createElement("span");
    bodyEl.className = "changelog-item-body";
    appendEmphasisRuns(bodyEl, tagMatch[2]);
    li.appendChild(bodyEl);
    return;
  }
  const dotEl = document.createElement("span");
  dotEl.className = "changelog-item-dot";
  dotEl.setAttribute("aria-hidden", "true");
  li.appendChild(dotEl);
  const bodyEl = document.createElement("span");
  bodyEl.className = "changelog-item-body";
  appendEmphasisRuns(bodyEl, text);
  li.appendChild(bodyEl);
}

async function requestChangelogJson(apiFetch, url, options = {}) {
  const fetcher =
    typeof apiFetch === "function"
      ? apiFetch
      : typeof window !== "undefined" && typeof window.sidecar?.fetch === "function"
        ? window.sidecar.fetch
        : null;
  if (!fetcher) {
    throw new Error("请求通道暂不可用");
  }
  const res = await fetcher(url, options);
  if (res && typeof res.json === "function") {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    return data;
  }
  return res ?? {};
}

export function createChangelogModal({
  apiFetch,
  t,
  initialVersion = "1.3.2",
  onVersionApplied,
  onToast,
} = {}) {
  const modal = document.getElementById("changelogModal");
  const listEl = document.getElementById("changelogList");
  const inlineListEl = document.getElementById("otherInlineChangelogList");
  const currentVerBadge = document.getElementById("changelogCurrentVer");
  const footerMetaEl = document.getElementById("changelogFooterMeta");
  const triggerBtn = document.getElementById("changelogBtn");

  let translator = typeof t === "function" ? t : (k) => k;
  let currentVersion = normalizeVersionText(initialVersion) || BUILTIN_CHANGELOG_ENTRIES[0].version;
  let mergedEntries = BUILTIN_CHANGELOG_ENTRIES.slice();
  let isOpen = false;
  let applyingVersion = "";
  let applyingAction = "";
  let remoteFetched = false;
  let destroyed = false;
  const cleanups = [];

  const tr = (key, fallback, vars) => {
    let raw = typeof translator === "function" ? translator(key, vars) : "";
    if (!raw || raw === key) raw = fallback;
    if (!vars) return raw;
    return String(raw).replace(/\{\{?(\w+)\}?\}/g, (_, name) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ""
    );
  };

  function mergeRemoteReleases(remoteList) {
    if (!Array.isArray(remoteList) || remoteList.length === 0) return;
    const byVer = new Map();
    for (const entry of BUILTIN_CHANGELOG_ENTRIES) {
      byVer.set(normalizeVersionText(entry.version), entry);
    }
    let changed = false;
    for (const rel of remoteList) {
      const ver = normalizeVersionText(rel?.version || rel?.tag);
      if (!ver || byVer.has(ver)) continue;
      const title = String(rel?.title || `v${ver}`)
        .replace(/^v?\d+\.\d+\.\d+\s*[-—–:]?\s*/i, "")
        .trim() || `版本 v${ver}`;
      byVer.set(ver, {
        version: ver,
        date: String(rel?.date || "").slice(0, 10) || "",
        title,
        items: parseReleaseBodyToItems(rel?.body, title),
      });
      changed = true;
    }
    if (changed) {
      mergedEntries = Array.from(byVer.values()).sort((a, b) => compareSemverLocal(b.version, a.version));
    }
  }

  async function syncRemoteReleases({ force = false } = {}) {
    if (destroyed) return;
    if (remoteFetched && !force) return;
    try {
      const data = await requestChangelogJson(
        apiFetch,
        `/api/update/releases${force ? "?force=1" : ""}`,
        { method: "GET" }
      );
      if (destroyed) return;
      remoteFetched = true;
      if (data?.currentVersion) {
        const cleanCur = normalizeVersionText(data.currentVersion);
        if (cleanCur) currentVersion = cleanCur;
      }
      if (Array.isArray(data?.releases)) {
        mergeRemoteReleases(data.releases);
      }
      render();
    } catch {
      // Offline or rate-limited: builtin changelog remains fully usable
    }
  }

  async function handleVersionAction(targetVer, isRollback) {
    if (destroyed || applyingVersion) return;
    const cleanTarget = normalizeVersionText(targetVer);
    if (!cleanTarget) return;

    applyingVersion = cleanTarget;
    applyingAction = isRollback ? "rollback" : "update";
    render();

    const verb = isRollback ? "回退" : "更新";
    onToast?.(`正在从 GitHub 下载并${verb}至 v${cleanTarget}…`, "info");

    try {
      const res = await requestChangelogJson(apiFetch, "/api/update/apply", {
        method: "POST",
        body: JSON.stringify({ targetVersion: cleanTarget }),
      });
      if (destroyed) return;
      if (res && res.ok) {
        const installedVer = normalizeVersionText(res.version || cleanTarget) || cleanTarget;
        currentVersion = installedVer;
        applyingVersion = "";
        applyingAction = "";
        render();
        onVersionApplied?.(res);
        onToast?.(
          `已${verb}至 v${installedVer}！已保留全部配置，请重载插件或重启 Antigravity 生效`,
          "success"
        );
      } else {
        applyingVersion = "";
        applyingAction = "";
        render();
        onToast?.(res?.error || `${verb}至 v${cleanTarget} 失败，请稍后重试`, "error");
      }
    } catch (err) {
      if (destroyed) return;
      applyingVersion = "";
      applyingAction = "";
      render();
      onToast?.(err?.message || `${verb}至 v${cleanTarget} 失败，请检查网络连接`, "error");
    }
  }

  function renderEntriesInto(targetListEl, { compact = false } = {}) {
    if (!targetListEl) return;
    targetListEl.innerHTML = "";

    mergedEntries.forEach((entry, idx) => {
      const isLatest = idx === 0;
      const cmp = compareSemverLocal(entry.version, currentVersion);
      const isCurrent = cmp === 0;
      const isUpgrade = cmp > 0;
      const isRollback = cmp < 0;
      const isApplyingThis = applyingVersion === normalizeVersionText(entry.version);

      const card = document.createElement("article");
      card.className = `changelog-entry${compact ? " is-inline-compact" : ""}${isLatest ? " is-latest" : ""}${isCurrent ? " is-current" : ""}`;
      card.setAttribute("data-version", entry.version);

      const head = document.createElement("div");
      head.className = "changelog-entry-head";

      const headLeft = document.createElement("div");
      headLeft.className = "changelog-entry-tags";

      const verPill = document.createElement("span");
      verPill.className = "changelog-ver-pill";
      verPill.textContent = `v${entry.version}`;
      headLeft.appendChild(verPill);

      if (isLatest) {
        const latestBadge = document.createElement("span");
        latestBadge.className = "changelog-badge is-latest";
        latestBadge.textContent = tr("changelog.latestBadge", "最新");
        headLeft.appendChild(latestBadge);
      }

      if (entry.date) {
        const dateEl = document.createElement("span");
        dateEl.className = "changelog-entry-date";
        dateEl.textContent = entry.date;
        headLeft.appendChild(dateEl);
      }

      const headRight = document.createElement("div");
      headRight.className = "changelog-entry-right";

      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.setAttribute("data-changelog-action-version", entry.version);

      if (isCurrent) {
        actionBtn.className = "changelog-ver-action-btn is-current";
        actionBtn.disabled = true;
        actionBtn.setAttribute("data-changelog-action", "current");
        actionBtn.textContent = tr("changelog.currentBadge", "当前版本");
        actionBtn.title = `当前已安装 v${entry.version}`;
      } else if (isUpgrade) {
        actionBtn.className = `changelog-ver-action-btn is-upgrade${isApplyingThis ? " is-busy" : ""}`;
        actionBtn.disabled = Boolean(applyingVersion);
        actionBtn.setAttribute("data-changelog-action", "upgrade");
        actionBtn.textContent = isApplyingThis
          ? tr("changelog.actionUpgrading", "更新中…")
          : tr("changelog.actionUpgrade", "更新");
        actionBtn.title = `点击下载并更新至 v${entry.version}（保留个人配置与规则）`;
        actionBtn.addEventListener("click", () => void handleVersionAction(entry.version, false));
      } else if (isRollback) {
        actionBtn.className = `changelog-ver-action-btn is-rollback${isApplyingThis ? " is-busy" : ""}`;
        actionBtn.disabled = Boolean(applyingVersion);
        actionBtn.setAttribute("data-changelog-action", "rollback");
        actionBtn.textContent = isApplyingThis
          ? tr("changelog.actionRollingBack", "回退中…")
          : tr("changelog.actionRollback", "回退");
        actionBtn.title = `点击下载并回退至历史版本 v${entry.version}（保留个人配置与规则）`;
        actionBtn.addEventListener("click", () => void handleVersionAction(entry.version, true));
      }

      headRight.appendChild(actionBtn);
      head.appendChild(headLeft);
      head.appendChild(headRight);
      card.appendChild(head);

      const titleEl = document.createElement("h4");
      titleEl.className = "changelog-entry-title";
      titleEl.textContent = entry.title;
      card.appendChild(titleEl);

      const ul = document.createElement("ul");
      ul.className = "changelog-entry-list";
      const itemsToRender = compact ? (entry.items || []).slice(0, 3) : (entry.items || []);
      itemsToRender.forEach((text) => {
        const li = document.createElement("li");
        appendFormattedChangelogItem(li, text);
        ul.appendChild(li);
      });
      card.appendChild(ul);

      targetListEl.appendChild(card);
    });
  }

  function render() {
    if (currentVerBadge) {
      currentVerBadge.textContent = `v${currentVersion}`;
    }
    if (footerMetaEl) {
      footerMetaEl.textContent = tr("changelog.versionCount", "共 {count} 个版本", {
        count: mergedEntries.length,
      });
    }
    renderEntriesInto(listEl, { compact: false });
    renderEntriesInto(inlineListEl, { compact: true });
  }

  function open() {
    if (!modal) return;
    render();
    modal.hidden = false;
    isOpen = true;
    if (listEl) listEl.scrollTop = 0;
    if (triggerBtn) triggerBtn.setAttribute("aria-expanded", "true");
    void syncRemoteReleases({ force: false });
  }

  function close() {
    if (!modal) return;
    modal.hidden = true;
    isOpen = false;
    if (triggerBtn) triggerBtn.setAttribute("aria-expanded", "false");
  }

  if (triggerBtn) {
    triggerBtn.setAttribute("aria-haspopup", "dialog");
    triggerBtn.setAttribute("aria-expanded", "false");
    const onOpen = () => open();
    triggerBtn.addEventListener("click", onOpen);
    cleanups.push(() => triggerBtn.removeEventListener("click", onOpen));
  }

  if (modal) {
    const closeTargets = modal.querySelectorAll("[data-changelog-close]");
    closeTargets.forEach((el) => {
      const onClose = () => close();
      el.addEventListener("click", onClose);
      cleanups.push(() => el.removeEventListener("click", onClose));
    });
  }

  if (typeof document !== "undefined") {
    const onKeyDown = (e) => {
      if (isOpen && e.key === "Escape") {
        close();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    cleanups.push(() => document.removeEventListener("keydown", onKeyDown));
  }

  render();

  return {
    open,
    close,
    setCurrentVersion(ver) {
      const clean = normalizeVersionText(ver);
      if (clean && clean !== currentVersion) {
        currentVersion = clean;
        render();
      }
    },
    setTranslator(nextT) {
      if (typeof nextT === "function") {
        translator = nextT;
        render();
      }
    },
    syncRemoteReleases,
    getEntries() {
      return mergedEntries;
    },
    destroy() {
      destroyed = true;
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
    },
  };
}
