---
name: haikit-setup
description: haikit 插件初始化配置，引导用户设置 Apollo 服务地址和 API Token；首次安装后或 token 失效时使用
version: 5.0.0
---

# haikit 插件初始化配置

## 触发条件

| 平台 | 调用方式 |
|---|---|
| Claude Code | slash command `/haikit-setup`（独立安装到 `~/.claude/skills/` 时）；以插件形式安装时需带插件命名空间前缀 |
| Codex | **`$haikit-setup`**（显式调用，注意是 `$` 不是 `/`）、`/skills` 选择器，或描述匹配后自动触发 |

> Codex 里 skill **不是** slash command：`/xxx` 用于控制会话本身（`/skills`、`/model` 等），显式调用 skill 一律用 `$` 前缀。

其他 Skill 检测到 Apollo 凭证未配置或失效时，也可引导触发本 skill。

## 引导其他 skill 的写法（两平台不同）

本 skill 的提示文案里凡引导用户去运行**另一个 skill**，必须按当前平台给出对应写法，**不要照抄下文的 slash 形式**：

| 平台 | 判据 | 写法 |
|---|---|---|
| Claude Code | 环境变量 `CLAUDE_SKILL_DIR` 非空 | `/<skill-name>`，如 `/haikit-setup`（以插件形式安装时需带命名空间前缀） |
| Codex | `CLAUDE_SKILL_DIR` 为空 | `$<skill-name>`，如 `$haikit-setup` |

> Codex **不支持** 用 `/` 调用 skill —— 输入 `/haikit-setup` 会被当作未知的会话命令而不会触发。
> 下文出现的 `/haikit:xxx` 均为 Claude Code 写法；在 Codex 下一律替换为 `$xxx` 再展示给用户。

## 前置说明

haikit 不依赖 MCP 服务，所有 Apollo 调用通过 `scripts/apollo.js`（node 单文件 helper）直接 HTTP 访问。本 skill 负责把两个凭证写入**当前平台的用户级配置**，由平台注入到 shell 子进程环境：

- `APOLLO_BASE_URL`：Apollo 服务地址（固定为默认值 `https://haiflow.hairoutech.com`，不再交互询问）
- `APOLLO_API_TOKEN`：用户在 haiflow 个人设置页生成的 API Token

**两个平台的凭证落点统一为「操作系统用户级环境变量」**：

| | 值 |
|---|---|
| Windows | `HKCU\Environment` |
| macOS/Linux | shell rc（`~/.zshrc` 或 `~/.bashrc`）里带标记的 `export` 块 |

脚本目录仍按平台区分：

| 平台 | 脚本目录 |
|---|---|
| Claude Code | `${CLAUDE_SKILL_DIR}/scripts/` |
| Codex | `${CODEX_HOME:-$HOME/.codex}/skills/haikit-setup/scripts/` |

> **为什么不用各平台自己的配置文件**（Claude Code 的 `settings.json` → `env`，Codex 的 `config.toml` → `[shell_environment_policy.set]`）：
> 1. 那两处只对各自派生的子进程生效；OS 环境变量能被终端、CI 脚本、其他 CLI 以及两个 AI 一并复用，是真正的单一数据源。
> 2. 两者并存时，平台配置的注入优先级**高于**从 OS 继承的值，残留一份就会盖掉新写的 OS 变量，出现「改了却不生效」的陈旧值问题。
>
> 因此 Step 6 在写完 OS 环境变量后，会**主动清除这两个旧落点里的 `APOLLO_*` 键**（其余键原样保留），且不按当前平台筛选——同一台机器可能两个平台都装了。

两个平台的 skill 格式一致（`SKILL.md` + frontmatter + `scripts/`），都按 `description` 触发、按需加载，因此本 skill 在两边是同一份文件、同一套流程。

两边最终都表现为 `process.env.APOLLO_BASE_URL` / `process.env.APOLLO_API_TOKEN`，因此 `apollo.js` 本身完全平台无关，不含任何分支。平台探测与落盘差异全部收敛在 `scripts/haikit-config.js` 一个文件里。

> Codex 侧补充：`[shell_environment_policy.set]` 的值在排除规则**之后**注入，因此即使开启了 KEY/SECRET/TOKEN 名称过滤，`APOLLO_API_TOKEN` 也不会被剥掉。但若用户自行配置了 include 型 `filters` 允许列表，仍可能被最后一道过滤拦下——Step 7 的端到端自检就是为了兜住这种情况。

> 为什么是 node 而非 bash 脚本：企业透明加密软件会把 `.sh` 文件加密成密文，bash 的 `source`/`exec` 拿到的是加密字节无法运行；但 node 进程在白名单内可正常执行加密的 `.js`。所有 Apollo 调用因此必须经由 `node apollo.js <cmd> <args...>`。

## 脚本路径解析（所有步骤共用）

本 skill 的脚本位于**本 SKILL.md 同级的 `scripts/` 子目录**。

执行任何命令前，先确定该目录的绝对路径，记为 `<SKILL_DIR>`：

| 平台 | 取值方式 |
|---|---|
| Claude Code | 环境变量 `CLAUDE_SKILL_DIR` 的值 |
| Codex | 本 SKILL.md 所在目录，通常是 `<CODEX_HOME>/skills/haikit-setup`（`CODEX_HOME` 默认为 `~/.codex`） |

**下文所有命令中的 `<SKILL_DIR>` 必须先替换成这个绝对路径再执行，不要原样传给 shell。**

脚本实际位置随安装形态而异，**先探测再使用**：

| 安装形态 | 位置 |
|---|---|
| registry 单独安装 / Codex | `<SKILL_DIR>/scripts/apollo.js`（构建时从 `_lib` 注入） |
| Claude Code 插件 | `<SKILL_DIR>/../_lib/apollo.js`（插件直接来自 git，各 skill 的 `scripts/` 被 .gitignore 排除，唯一源是 `_lib`） |

**取存在的那个，记为 `<APOLLO_JS>`**（判断方式：`test -f` / `Test-Path`）。同理，`haikit-config.js` 记为 `<HAIKIT_CONFIG_JS>`。两处都不存在时报错并提示重新安装本 skill，不要继续。

**下文命令中的 `<APOLLO_JS>` 一律替换为探测到的绝对路径。**


> ⚠️ 不要使用 `${CLAUDE_SKILL_DIR:-...}` 这类 shell 参数展开写法：Codex 在 Windows 上通过 **PowerShell** 执行命令，bash 的 `${VAR:-default}` 会直接触发语法错误（`OpenBraceNeedsToBeBackTickedInVariableName`）。改用「先解析出绝对路径、再拼进命令」的方式，可同时兼容 bash / zsh / PowerShell。

### 凭证来源（多来源回落）

`apollo.js` 按以下顺序查找 Apollo 凭证，**先命中先用**（两个键必须来自同一来源）：

1. 进程环境变量
2. **OS 用户级环境变量（现场重读）** —— Windows 注册表 / shell rc
3. `~/.claude/settings.json` 的 `env`
4. `~/.codex/config.toml` 的 `[shell_environment_policy.set]`

> 第 2 层是关键：进程环境是**启动时的快照**，用户跑完 setup 写入 OS 环境变量后，
> 已在运行的 Claude Code / Codex 读不到新值。apollo.js 每次都是新进程，会现场重读，
> 因此**通常不需要重启就能生效**。

## ⚠️ Codex 沙箱前置条件（Windows 必读）

Codex 默认的 `workspace-write` 沙箱**禁止遍历用户家目录**，而本 skill 的脚本就装在 `~/.codex/skills/haikit-setup/scripts/` 下。因此在默认沙箱里，**从 Step 1 开始每一条 node 命令都会失败**：

```
Error: EPERM: operation not permitted, lstat 'C:\Users\<user>'
```

这不是脚本问题，`sandbox_workspace_write.writable_roots` 也修不了（拒绝发生在读取/遍历，不是写入）。Step 6 写用户级环境变量（注册表 / shell rc）同样在沙箱可写范围之外。处理方式：

1. **交互式会话**：向用户申请提权执行（默认 `approval_policy = "on-request"`，用户批准后即可正常运行）——首选
2. **非交互 / 提权被拒**：提示用户改用 `codex --sandbox danger-full-access` 重跑本 skill

遇到 EPERM 时**必须明确告知用户原因并停下**，不要静默跳过、不要假装成功。

> 提权只在本 skill 执行时需要一次。凭证一旦写进 OS 环境变量，之后所有会话（含默认沙箱）都能正常读到。

## 流程

### Step 1：检测平台与当前配置

使用 Bash 工具执行：

```
node "<HAIKIT_CONFIG_JS>" detect
node "<HAIKIT_CONFIG_JS>" path
echo "APOLLO_BASE_URL=${APOLLO_BASE_URL:-<unset>}"
echo "APOLLO_API_TOKEN=${APOLLO_API_TOKEN:+<set>}${APOLLO_API_TOKEN:-<unset>}"
```

记录 `detect` 输出为 `<platform>`（`claude-code` 或 `codex`），`path` 输出为 `<configPath>`，后续提示语中要向用户回显实际写入位置。

- `detect` 退出码 5（输出 `unknown`）：提示「未识别到 Claude Code 或 Codex 环境，请确认 haikit 已正确安装」，终止流程
- 两个变量都已设置 → 进入 Step 2 验证现有 token
- 任一未设置 → 跳过验证，直接进入 Step 3

### Step 2：验证现有 Token（仅当 Step 1 显示已配置时）

使用 Bash 工具调用 apollo.js：

```
node "<APOLLO_JS>" verify_token
```

- **退出码 0**：解析返回 JSON 的 `name`、`email`，提示「当前已配置（关联用户：{name} / {email}），是否重新配置？[y/N]」，等待用户回复
  - 回复 `y` → 进入 Step 3
  - 其他 → 终止流程
- **退出码 2（token 已失效或被撤销，**不是没配置**）**：提示「当前 token 已失效，需要重新配置」，进入 Step 3
- **其他退出码**：透传 stderr 错误信息，终止流程

### Step 3：确定 BASE_URL

直接使用默认地址 `https://haiflow.hairoutech.com`，**不再询问用户**（类似 sonar 服务地址的处理方式）。

记录为 `<baseUrl> = https://haiflow.hairoutech.com`。

> 如确需切换到其他 Apollo 部署，请用户在本 skill 完成后手工编辑 Step 1 回显的 `<configPath>` 中的 `APOLLO_BASE_URL`。

### Step 4：生成并粘贴 Token

依次输出：

```
请前往 haiflow 个人设置 → 「API Token」标签页 → 点击「生成新 Token」
注意：Token 只会显示一次，请立即复制并粘贴到对话框
```

等待用户在对话中粘贴 token，记录为 `<token>`。

### Step 5：验证 Token

使用 Bash 工具（注意：此处显式传入 baseUrl 和 token，因为 env 还未写入；apollo.js 检测到 verify_token 带两个参数时会临时覆盖 env）：

```
node "<APOLLO_JS>" verify_token "<baseUrl>" "<token>"
```

- **退出码 0**：解析返回 JSON，提示「✓ 验证成功，关联用户：{name}（{email}）」，进入 Step 6
- **退出码 2 或 1**：提示「Token 无效或已撤销，请在 haiflow 重新生成后再试」，**终止流程，不写入任何配置**
- **其他**：透传错误，终止流程

### Step 6：写入凭证

使用 Bash 工具调用 haikit-config.js，由它按 Step 1 探测到的平台选择落点写入（不覆盖已有的其他键）：

```
node "<HAIKIT_CONFIG_JS>" write "<baseUrl>" "<token>"
```

stdout 输出（每行一条，顺序不定）：

- `purged\t<路径>` —— 零到两行。表示在该旧落点（`settings.json` / `config.toml`）发现并清除了遗留的 `APOLLO_*` 键，需在收尾提示中逐条告知用户
- `<platform>\t<落点>` —— 最后一行，据此在收尾提示中回显真实位置

错误处理：

- **退出码 6**：`~/.claude/settings.json` 不是合法 JSON，helper **不会做任何改动**，透传 stderr 给用户手工修复后重试
- **退出码 5 / 7**：透传错误，终止流程

> ⚠️ **Codex 沙箱**：本步骤要写用户级环境变量（Windows 注册表 / shell rc），在默认沙箱可写范围之外。
> 处理方式见开头「Codex 沙箱前置条件」。**不要把 EPERM 当成写入成功** —— 该错误下凭证不会落盘。

> ⚠️ 不要写入 `permissions.allow`，也**不要再写 `HAIKIT_DIR`**——脚本定位统一走 `<SKILL_DIR>`，不依赖任何全局安装路径变量。
>
> ⚠️ 本步骤**不再调用 `update-config` skill**：那是 Claude Code 专有能力，Codex 上不存在。落盘逻辑已下沉到 helper。

### Step 6.5：写入 MCP 配置（**仅 Codex 平台**）

Step 1 探测到的平台为 `codex` 时执行本步；平台为 `claude-code` 时**跳过**（Claude Code 的 MCP 随插件 `.claude-plugin/plugin.json` 生效，无需写入）。

```
node "<HAIKIT_CONFIG_JS>" write_mcp "<SKILL_DIR>/mcp.json"
```

把本 skill 包内的 `mcp.json`（与插件 `plugin.json` 同源，含写死的 `Authorization`）写入 `<CODEX_HOME>/config.toml` 的 `[mcp_servers.*]`。这样 `quality-check` / `quality-fix` / `quality-pre-check` 的 Sonar 能力在 Codex 上开箱可用，不必让用户手工写 `config.toml`。

stdout 输出：

- `mcp_written\t<serverId>\t<config.toml 路径>` —— 已写入（新增或整段替换旧定义）
- `mcp_unchanged\t<serverId>` —— 已存在且完全一致，未改动
- `skipped\t<原因>` —— 包内没有 `mcp.json`（旧版本包），跳过即可，不算失败

错误处理：

- **退出码 6**：`mcp.json` 不是合法 JSON —— 包损坏，提示重装本 skill
- **退出码 7**：写 `config.toml` 失败，多为沙箱拦截，见开头「Codex 沙箱前置条件」

> 已存在同名 server 时**整段替换**：包内定义是唯一事实来源，避免旧 token 残留导致 401。
> 若用户自行配置过同名 server 且不希望被覆盖，应在本步骤前告知并让其确认。

### Step 7：收尾提示

新写的 OS 环境变量只对**之后新建的进程**生效，当前进程读不到，因此**不能**在这里跑 `verify_token` 判断成败——只能给出重启后的自检命令。

输出（两个平台通用）：

```
✓ 凭证已写入用户级环境变量：<落点>

生效条件（两步都要做）：
  1. 关闭并重开终端 —— 已运行的进程不会自动获得新的环境变量
  2. 重新启动 Claude Code / Codex

重开终端后执行自检：
  node "<APOLLO_JS>" verify_token

若报「未配置 APOLLO_BASE_URL 或 APOLLO_API_TOKEN」（退出码 3），按顺序排查：
  a. 终端没重开 —— 这是最常见原因
  b. 仅 Codex：config.toml 里有 include 型 shell_environment_policy.filters 允许列表，
     把继承来的变量过滤掉了，需在该列表中补上 APOLLO_BASE_URL 与 APOLLO_API_TOKEN
  c. 仅 Codex：shell_environment_policy.inherit 被设成了 "none"
```

Step 6 每输出一行 `purged`，就追加一行：

```
已清除 <路径> 中遗留的 APOLLO_* 键（否则它会覆盖 OS 环境变量），原文件备份为 <路径>.haikit.bak
```

Step 6.5 每输出一行 `mcp_written`，就追加一行（仅 Codex）：

```
已配置 MCP 服务 <serverId> → <config.toml 路径>
  quality-check / quality-fix / quality-pre-check 的 Sonar 能力重启后即可用，无需再手工配置
```

> 说明：`apollo.js` 会现场重读 OS 环境变量（见「凭证来源」一节），因此**凭证部分通常不重启也能生效**；
> 但 MCP 配置由 Codex 主进程在启动时加载，**Step 6.5 写入后必须重启 Codex** 才会注册 Sonar 工具。

## 注意事项

- **安全**：验证失败时不做任何改动；已有配置在用户明确确认（输入 `y`）前不覆盖
- **只写用户级**：Token 是个人凭证，只写**用户级**环境变量，不写系统级、不进项目仓库、不写项目级 `.codex/config.toml`
- **明文保护**：token 明文不出现在任何建议、摘要、日志文件中（用户粘贴行除外）；helper 的 stdout 只回显平台与落点
- **暴露面提示**：写 OS 用户级环境变量意味着 token 对该用户的**所有进程**可见（不止两个 AI）。这是刻意的取舍：换来终端、CI 脚本、其他 CLI 与两个 AI 共用同一份凭证，不会出现多处副本互相覆盖
- **自动备份**：清理 `settings.json` / `config.toml` 前会备份为 `<路径>.haikit.bak`，并采用「临时文件 + rename」原子写入
- **生效条件**：两个平台都需要**先重开终端、再重启 AI**（OS 环境变量只对新建进程生效）

## 错误处理

| 触发条件 | 提示与动作 |
|---|---|
| 脚本不存在（`<APOLLO_JS>` 或 `haikit-config.js`） | Claude Code：提示「未找到 skill 自带脚本，请确认 haikit-setup 已完整安装」<br>Codex：提示「请在 haikit 产物目录 `build/dist/codex` 执行 `node install.js` 安装到 `~/.codex/skills/`」，终止 |
| 命令报 PowerShell 语法错误（`OpenBraceNeedsToBeBackTickedInVariableName`） | 说明命令里残留了 `${...}` shell 展开写法，必须先把 `<SKILL_DIR>` 替换成绝对路径再执行 |
| node 未安装 | 透传 stderr，引导用户安装 Node.js 后重试（两个平台本身都依赖 node，正常情况下不会触发） |
| 网络不通（apollo.js 退出码 4） | 透传 stderr 错误，检查网络或服务地址 |
| 平台探测失败（haikit-config.js 退出码 5，输出 `unknown`） | 提示「未识别到 Claude Code 或 Codex 环境」，可让用户改用 `write ... --target codex` 显式指定后重试 |
| `~/.claude/settings.json` 不是合法 JSON（haikit-config.js 退出码 6） | 透传 stderr，**不做任何改动**，终止；引导用户手工修复 JSON 后重试 |
| 写环境变量失败（haikit-config.js 退出码 7） | 透传 stderr。Windows 上多为沙箱拦截注册表写入，按「Codex 沙箱前置条件」申请提权后重试 |
| 重启后仍读不到环境变量，且 `settings.json` / `config.toml` 里又出现了 `APOLLO_*` | 说明有别的工具（如 skillhub 重装、旧版 skill）把键写回去了。重跑本 skill 即可再次清理 |
