<p align="right">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<h1 align="center">
  <img src="images/icon.png" alt="" height="72"><br>
  Usage Insights
</h1>

<h3 align="center">在 Orca 中直观查看 Claude Code、Codex 和 OpenCode 的实际用量。</h3>

<p align="center">
  <a href="#安装">安装</a> •
  <a href="#功能概览">功能概览</a> •
  <a href="#费用拆解">费用拆解</a> •
  <a href="#价格说明">价格说明</a> •
  <a href="#更多设备与目录">更多设备与目录</a> •
  <a href="#性能">性能</a> •
  <a href="#隐私">隐私</a> •
  <a href="https://www.onorca.dev/plugins/Etherll/orca-usage-insights">插件页面</a>
</p>

<p align="center">
  <img src="images/cover.png" alt="Orca 窗口中的 Usage Insights：token 总量、按提供商与设备拆分，以及每日趋势" width="900">
</p>

## 安装

可通过[插件页面](https://www.onorca.dev/plugins/Etherll/orca-usage-insights)安装，或在 Orca 中前往 **Settings → Plugins → Add plugin → From a Git URL** 并粘贴 `https://github.com/Etherll/orca-usage-insights`。由于插件需要读取本机文件，Orca 会先请求你的授权（详见下文[隐私](#隐私)）。

安装后，可从右侧边栏的柱状图图标打开面板。状态栏也会显示今日 tokens；悬停可查看估算费用与缓存命中率，点击可显示或隐藏右侧边栏。

需要 Orca 1.4.248 或更高版本。

## 功能概览

面板会读取本机的 Claude Code 和 Codex 会话记录，以及 OpenCode 和 Antigravity CLI 数据库，并将其转化为：

* **总览指标**：支持今天、7天、30天、90天、全部或自定义日期范围，展示 tokens、估算费用、今日用量、缓存命中率、会话数以及连续使用天数。
* **所选会话**：默认打开此视图。搜索并选择一条会话，即可查看累计 tokens（输入、输出和缓存读取）、估算费用、活动时间线和模型用量排行。缓存写入仍计入估算费用。当前工作区中可识别的开放会话优先显示，其余按最近用量排序。点击侧栏顶部的 **全局用量** 可切换到独立的全局总览。
  * 选择器会显示并搜索本地 Agent 已保存的标题。OpenCode 和 Antigravity CLI 在原始记录含计时数据时显示平均首 token 延时、生成 TPS 和请求耗时；Codex 则显示已记录的轮次计时。Codex 的端到端 TPS 含工具执行和等待，和生成 TPS 的口径不同。
  * **上下文**显示最近一次已记录的模型请求占用。展开「每轮占用」可看首请求、轮内峰值和 Agent 记录的压缩事件。只有已知窗口上限才显示占用百分比；支持分类的日志可展开估算分布，无法归因的部分归入「其他 / 未知」。
* **每日图表**：按 token 类型或按提供商统计的每日 tokens 与费用。
* **26 周活跃度日历**与按星期 × 小时分布的工作节律图。
* **排行榜**：按模型、项目和设备统计，并提供可排序的**日期 × 模型**明细表，展示精确的输入、输出与缓存 token 数量。
* **费用拆解视图**：把花费拆解到具体的文件或命令（详见下文[费用拆解](#费用拆解)）。
* **像素风天际线**：顶部横幅会根据你的每日用量绘制，星星数量代表连续使用天数。

每当 Agent 完成一轮对话后，数据会在几秒内自动更新，工作时无需手动刷新。

默认时间范围为 **7d**，可在 **Settings → Plugins → Usage Insights** 中的 **Default range** 修改。**Today** 指本地时间从零点开始的当天，而非过去 24 小时。**Custom** 支持选择起止日期（本地时间，含首尾；单日请选择同一天）。无论如何切换时间范围，活跃度日历和连续天数始终保留完整历史。

通过**筛选**菜单可按条件过滤：仅统计在 Orca worktree 中运行的会话、指定提供商、指定一个或多个模型、指定设备，或排除缓存 tokens。关闭缓存 tokens 会将其从各项总计、占比与图表中移除，但缓存读写次数和费用仍按原始记录保留。模型筛选是固定列表，后续新出现的模型只有在选择**全部模型**时才会包含。

<table>
  <tr>
    <td><img src="images/screenshot-cost.png" alt="每日费用、活跃度日历、工作节律图与模型明细"></td>
    <td><img src="images/screenshot-filters.png" alt="展开的筛选菜单，已勾选仅 Orca worktrees"></td>
  </tr>
  <tr>
    <td><img src="images/screenshot-activity.png" alt="浅色主题：活跃度日历、工作节律、拆解、Token 构成与项目"></td>
    <td><img src="images/screenshot-sidebar.png" alt="深色与浅色主题下侧边栏宽度的面板"></td>
  </tr>
</table>

费用基于 API 公开价格估算，反映的是相同 tokens 按 API 计费的等价金额，而非你的实际账单。Claude、OpenAI 和 OpenCode 模型均按精确模型名称定价，支持长提示词阶梯价与 1 小时缓存写入（详见下文[价格说明](#价格说明)）。OpenCode 模型名称保留其渠道前缀（Console 为 `opencode/`，Go 为 `opencode-go/`），因为同一模型在不同渠道的价格可能不同。未定价的模型仍计入 tokens，费用以 `+` 标记。

## 费用拆解

将面板切换到**费用拆解（Breakdown）**，即可查看费用具体花在了哪里。它会将与用量视图完全一致的总费用（精确到美分）拆分为：

* **费用类别（Buckets）**：会话启动（系统提示词、工具定义、记忆文件）、工具返回、你的消息、注入上下文、历史回复、压缩摘要、缓存重建与模型输出。
* **费用去向**：点击项目可逐层下钻到文件夹、文件，或命令（`$ git status`、`$ npm test`）、子代理及其他工具。
* **值得关注的开销模式**：长期留在上下文的大体积工具结果、未编辑却重复读取的文件，以及停顿后缓存过期重建。每张卡片都会显示该模式的花费。

<table>
  <tr>
    <td><img src="images/screenshot-breakdown.png" alt="费用拆解：按类别拆分费用，以及某个项目 src 目录按文件拆分"></td>
    <td><img src="images/screenshot-patterns.png" alt="值得关注的开销模式：大体积测试输出、重复读取文件以及停顿后缓存过期，各自附带花费"></td>
  </tr>
</table>

每张模式卡片都带有**解释原因（Explain）**按钮，可生成一段提示词供你粘贴到 Claude Code 或 Codex 中。提示词中只包含统计数字和几条用于打印相关记录简短片段的 `node` 命令，方便你的 Agent 分析原因并给出优化建议。读取这些片段会消耗几千个 tokens（面板会显示估算值），且数据会像 Agent 读取其他普通文件一样发送给其模型提供商。

<p align="center">
  <img src="images/screenshot-explain.png" alt="解释此模式弹窗，已生成可直接复制的提示词" width="720">
</p>

`≈` 表示估算拆分（同一轮中的多个工具结果会按大小比例分摊）。无法拆解的花费（例如 SSH 主机或 OpenCode 的用量）会列在**未拆解部分（Not analysed）**并说明原因。费用拆解跟随时间范围（含自定义日期），但不受模型或缓存 token 筛选影响。首次打开拆解视图会读取范围内发生过变更的会话记录，历史较多时可能需要几秒钟，之后仅增量读取新增行。

## 价格说明

插件内置了一份来自 [LiteLLM](https://github.com/BerriAI/litellm) 和 [models.dev](https://models.dev)（用于 OpenCode Console 与 Go 价格）的价格表。面板底部会显示当前使用的价格来源。

点击**同步价格（Sync prices）**可从 LiteLLM 和 [models.dev](https://models.dev) 拉取最新价格表，并展示哪些条目有变化以及对你最近 30 天费用的影响。只有你勾选的条目才会被应用：两个来源一致的条目会默认预选，大幅波动或异常条目绝不会预选。**撤销（Undo）**可恢复上一次价格，**重置（Reset）**可恢复内置价格。

### 自定义价格

如需为折扣、代理或尚未收录的模型设置自定义价格，请在插件缓存目录创建 `price-overrides.json`：

* Linux：`~/.cache/orca-usage-insights/`
* macOS：`~/Library/Caches/orca-usage-insights/`
* Windows：`%LOCALAPPDATA%\orca-usage-insights\`

价格单位为美元 / 百万 tokens：

```json
{
  "v": 1,
  "models": {
    "claude-opus-5-5": { "output": 18 },
    "my-proxy-model": { "provider": "anthropic", "input": 1, "output": 5, "cacheRead": 0.1, "cacheWrite": { "5m": 1.25, "1h": 2 } }
  },
  "aliases": { "my-proxy-opus": "claude-opus-5-5" }
}
```

第一条仅修改已知模型的单项价格；第二条新增一个模型；`aliases` 则将某个模型名映射到另一个已知模型。除非模型名以 `claude-` 开头，否则新增模型需指定 `provider`：`anthropic` 将缓存写入拆分为 `5m` 和 `1h`，其他提供商（包括默认的 `openai`）使用统一的 `default` 费率。使用 `opencode/` 或 `opencode-go/` 前缀可设置对应渠道的价格。你的覆盖文件优先级始终高于内置和同步价格，且 Sync、Undo 和 Reset 均不会修改它。面板会在下次刷新时自动读取变更，并列出无法解析的配置行。

## 更多设备与目录

插件默认读取本机的 `~/.claude`、`~/.config/claude` 和 `~/.codex`，以及设置好的 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` 和 Orca 管理的每个 Claude / Codex 账户目录。新增账户会在下次扫描时自动出现。

OpenCode 2.x 会从 `${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db`（Windows 上为 `%USERPROFILE%\.local\share\opencode`，而非 `%APPDATA%`）或 `OPENCODE_DB` 指定的路径读取。`opencode-dev.db` 等渠道版本也会被识别，2.x 之前的旧版本也会从旧表读取。数据库以只读方式打开，仅查询有变更的消息。点击**刷新**还会移除在 OpenCode 中已删除的消息。该功能依赖 `node:sqlite`（Node 22.5 及以上，Orca 已内置）；若不可用，来源处会显示警告，其余功能不受影响。SSH 主机暂不支持读取 OpenCode。

Antigravity CLI（`agy`）会从 `~/.gemini/antigravity-cli/conversations/` 只读读取本地 `.db` 会话的用量元数据。旧 `.pb` 会话、IDE 专用存储和 SSH 主机暂不支持。未匹配到定价的模型仍会统计 tokens。

所有来源的历史记录会合并统计。多个账户共享的记录、硬链接或复制的 Codex 轮次只会计入一次。Codex 轮次通过 turn ID 匹配，因此恢复或复制到新会话 ID 下的会话仍只计一次；更早期的 Codex 日志没有 turn ID，无法跨会话去重。由于记录本身不包含具体订阅归属，总计会合并所有账户。筛选栏下方的来源条会显示各目录的状态、文件数、轮次数与最新记录时间，多个目录共享的记录在各自来源中均会计数。

点击来源条中的文件夹即可将其排除，再次点击即可重新计入。停用的目录在重启后依然保持停用，对应列表保存在设置的 **Turned-off transcript folders** 中；重新启用时无需重新扫描文件。

你也可以在 **Settings → Plugins → Usage Insights** 中按行添加更多来源：

**额外文件夹**（用于 WSL、第二个配置目录或旧备份）：

```text
\\wsl.localhost\Ubuntu\home\you\.claude
~/backup/.claude
```

**SSH 主机**（汇总其他机器的用量）：填写 `~/.ssh/config` 中的名称或 `user@host`，也可使用 `别名 = 主机` 以显示简短名称：

```text
devbox
aws = ec2-1-2-3-4.compute.amazonaws.com
```

插件直接调用你本机的 `ssh`（使用密钥或 ssh-agent，不支持密码交互），远程主机需为 Linux 或 macOS。历史较多时首次拉取会稍慢，之后仅同步新增行。每个来源都会在筛选栏下方显示状态和失败原因。

如果你使用 Orca server，可在服务端也安装此插件，或将服务器作为 SSH 主机添加进来。

更新到支持复制轮次去重的版本后，首次扫描会重新读取所有 Codex 记录以完成匹配，Claude 记录不会重读。离线的 SSH 主机在重新连上后会恢复显示其 Codex 历史。

## 性能

在约 5,100 份会话记录、418,000 轮对话的历史数据上实测：

* **打开面板**：有缓存时约 0.3 秒；首次无缓存全量读取约 2 秒。
* **Agent 完成一轮后**：仅读取新增行，且只重新合并发生变更的记录（几毫秒）。OpenCode 仅查询变更消息（50,000 轮数据库约 15 毫秒），重启时若数据库未变则不会打开。
* **费用拆解**：首次运行读取全部记录约几秒钟；之后打开约 0.2 秒，切换视图或点击进入项目约 30 毫秒，有新活动后重建视图约 0.1 秒。
* **内存占用**：基础记录约占 110 MB，打开费用拆解后额外增加约 50 MB；首次并行全量读取期间峰值约 1 GB（持续几秒）。

从 1.1.0 升级后的首次打开会像全新安装一样重读一次，因为新缓存保留了更多每轮字段（如 1 小时缓存写入）。升级到支持 OpenCode 的版本后，首次打开费用拆解也会重读一次，因为超过 512k tokens 的提示词现在有独立的价格档位。

## 隐私

你的会话记录始终留在你自己的设备上。插件不会主动发起任何网络请求，唯一的两个例外均由你手动触发：你自行添加的 SSH 连接，以及点击**同步价格**时从 `raw.githubusercontent.com`（LiteLLM）和 `models.dev` 下载公开价格表。这些请求不会上传任何与你的用量相关的数据。

**读取的内容**：本机的 Claude Code 与 Codex 会话记录（包含 Codex 的 `.jsonl.zst` 压缩文件）、本地 OpenCode SQLite 数据库，以及 Antigravity CLI 会话数据库的用量和时间元数据。OpenCode 和 Antigravity CLI 的费用会列在**未拆解部分**。

**缓存在本地目录的内容**（用于加速后续打开）：

* token 数量、时间、模型名称与项目目录（OpenCode 单独存放在独立文件中）；
* 费用拆解会为每份记录生成一个小缓存文件，记录各分类的 token 数量、文件路径（相对于项目或 `~`，其他绝对路径最多保留前五级目录并将 `home` / `Users` 下的用户名脱敏为 `*`）以及命令族（例如 `$ git status`，参数会被丢弃）。

插件不存储消息正文、工具输出、命令参数或文件内容。会话标题与性能计时仅用于本地面板，不写入插件缓存。“解释原因”提示词仅包含统计数字、路径与读取命令，仅在面板中展示供你复制，除非你主动粘贴给 Agent，否则不会发送到任何地方。

插件之所以需要 Orca 的“完全访问权限”，是因为面板本身无法直接读取本地文件，必须由后台 worker 读取后仅把统计结果传给面板。此外插件还申请了读取工作区列表（用于 worktrees 筛选）、读取自身设置以及监听 Agent 状态变更（用于在对话结束后立即刷新）。

## 开发

使用纯 Node 24，无任何第三方依赖（Node 内置 zstd 需要 23.8 或更高版本）。

```sh
node scripts/build.mjs          # 将 src/panel 打包为 panel/index.html（需提交）
node --test tests/*.test.mjs    # 运行测试
orca plugin dev load .          # 在 Orca 中加载调试
```

另外还提供：`scripts/preview.mjs` 可在浏览器中使用你的本地数据预览面板（`--breakdown` 直接打开费用拆解视图）；`scripts/bench-worker.mjs` 用于性能基准测试；`scripts/prices.mjs` 可从 LiteLLM 和 models.dev 价格文件重新生成内置价格表（`node scripts/prices.mjs <litellm.json> [modelsdev.json] --write`）；`scripts/media/render.mjs` 用于根据示例数据生成上方截图。

## 许可证

MIT
