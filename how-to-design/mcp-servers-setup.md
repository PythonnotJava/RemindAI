# 把官方 MCP 服务器接入 RemindAI

本文针对本地这份克隆：`C:\Users\20281\Desktop\modelcontextprotocol-servers`
（7 台服务器：`everything` / `fetch` / `filesystem` / `git` / `memory` / `sequentialthinking` / `time`）

**只讲怎么接，不代替你安装。** 装依赖的命令给出来了，执行与否你自己定。

---

## 0. 先确认这台机器的前提

| 项 | 实测结果 | 影响 |
|---|---|---|
| `node` | v24.21.0（`…\dsh-desktop\harness\.desktop-bin\node.cmd`） | TS 服务器可跑 |
| `npx` | `C:\Dev\nodejs\npx.cmd` 存在 | Rust 能直接 spawn |
| `npm` | `C:\Dev\nodejs\npm.cmd` 存在 | 可装包 |
| `uv` / `uvx` | **未安装** | 官方 README 里的 `uvx mcp-server-xxx` **用不了**，得走 pip |
| `python` | 3.13.2（Miniconda） | 可跑 Python 服务器 |
| `mcp` 包 | 已装 | Python SDK 可用 |

**两份本地副本都没有构建产物**：

```
everything/dist/index.js       不存在
filesystem/dist/index.js        不存在
memory/dist/index.js            不存在
sequentialthinking/dist/index.js 不存在
mcp_server_fetch / git / time   Python 包均未安装
```

所以**现在直接接是接不上的**，得先装。下面每台都给了命令。

---

## 1. RemindAI 的 MCP 配置字段

设置 → MCP → 添加，字段含义：

| 字段 | 说明 |
|---|---|
| `transport` | `stdio`（本地进程）/ `http` / `sse` |
| `command` | **可执行文件**，不要带管道、重定向、`&&` |
| `args` | 参数数组，一项一个元素（有空格也不要加引号） |
| `env` | 环境变量，键值对 |
| `cwd` | 工作目录（可选） |
| `url` / `headers` | 仅 http / sse 用 |

⚠️ `command` 里不要写 `python -m xxx` 这种整串——RemindAI 是直接 spawn 进程，不经过 shell。
要写成 `command=python`、`args=["-m","mcp_server_fetch"]`。

---

## 2. 逐台配置卡

### ① everything — 协议演练用

**作用**：官方参考实现，把所有 MCP 能力都演一遍（tools / resources / prompts / sampling）。
**什么时候接**：验证客户端功能时。**不适合**做真实任务——它的工具是演示性质的。

```powershell
# 安装（二选一）
# A. 从 npm 拉（需要网络，最简单）
npx -y @modelcontextprotocol/server-everything

# B. 用本地克隆（要先构建）
cd C:\Users\20281\Desktop\modelcontextprotocol-servers\everything
npm install
npm run build
```

RemindAI 配置：

| 字段 | 值 |
|---|---|
| transport | `stdio` |
| command | `npx` |
| args | `["-y","@modelcontextprotocol/server-everything"]` |

或者用本地构建产物：

| command | `node` |
|---|---|
| args | `["C:\\Users\\20281\\Desktop\\modelcontextprotocol-servers\\everything\\dist\\index.js"]` |

---

### ② fetch — 抓网页转 Markdown

**作用**：把 URL 内容抓下来转成 Markdown 给模型读。
**注意**：这台服务器**会出网**，是所有服务器里最需要关注审批的一台。

```powershell
cd C:\Users\20281\Desktop\modelcontextprotocol-servers\fetch
pip install -e .
```

RemindAI 配置：

| 字段 | 值 |
|---|---|
| transport | `stdio` |
| command | `python` |
| args | `["-m","mcp_server_fetch"]` |

可选参数（加在 args 里）：

| 参数 | 用途 | 建议 |
|---|---|---|
| `--ignore-robots-txt` | 忽略 robots 限制 | 别加，除非明确需要 |
| `--allowed-hosts example.com` | 域名白名单 | **建议加**，缩小出网面 |
| `--allow-private-ips` | 允许访问内网 | **不要加** |
| `--timeout-ms 20000` | 超时 | 网络慢时加 |

例：`["-m","mcp_server_fetch","--allowed-hosts","docs.python.org","github.com"]`

---

### ③ filesystem — 读写文件（**必须给目录**）

**作用**：在**指定目录内**读写搜索文件。
**最容易配错的一台**：它把允许目录作为**位置参数**，不给目录就直接报错退出。

```powershell
cd C:\Users\20281\Desktop\modelcontextprotocol-servers\filesystem
npm install
npm run build
```

RemindAI 配置：

| 字段 | 值 |
|---|---|
| transport | `stdio` |
| command | `node` |
| args | `["…\\filesystem\\dist\\index.js","D:\\mcp-sandbox"]` |

> **强烈建议单独建一个 `D:\mcp-sandbox` 之类的目录授权**，不要指向整个盘符或用户主目录。
> 这台服务器的白名单和 RemindAI 的「工作区」是两个独立概念——RemindAI 的工作区限制**管不到它**。

---

### ④ git — 仓库操作

**作用**：status / diff / log / commit / branch 等。
**注意**：`commit`、`branch` 这类会改仓库，接之前想清楚。

```powershell
cd C:\Users\20281\Desktop\modelcontextprotocol-servers\git
pip install -e .
```

RemindAI 配置：

| 字段 | 值 |
|---|---|
| transport | `stdio` |
| command | `python` |
| args | `["-m","mcp_server_git","--repository","D:\\code\\some-repo"]` |

一台服务器**只服务一个仓库**（`--repository` 是单值）。要操作多个仓库就加多条配置。

---

### ⑤ memory — 知识图谱记忆

**作用**：把实体/关系存成知识图谱，跨会话保留。
**注意**：它和 RemindAI 自带的三层记忆（Qdrant + 长期记忆）**是两套东西**，别指望自动打通。

```powershell
cd C:\Users\20281\Desktop\modelcontextprotocol-servers\memory
npm install
npm run build
```

RemindAI 配置：

| 字段 | 值 |
|---|---|
| transport | `stdio` |
| command | `node` |
| args | `["…\\memory\\dist\\index.js"]` |
| env | `MEMORY_FILE_PATH = D:\\mcp-data\\memory.json` |

`MEMORY_FILE_PATH` 不设时它用包内默认位置，容易找不到——**建议显式指定**。

---

### ⑥ sequentialthinking — 结构化思考链

**作用**：让模型把思路拆成可修订的序列。
**注意**：RemindAI 自己已经有 reasoning 通道（DeepSeek 的思考流）。这台服务器本质是"用工具调用来模拟思考"，**容易和内置推理重复、白白多耗 token**。建议只在明确需要"可回溯的推理步骤"时接。

```powershell
cd C:\Users\20281\Desktop\modelcontextprotocol-servers\sequentialthinking
npm install
npm run build
```

| 字段 | 值 |
|---|---|
| transport | `stdio` |
| command | `node` |
| args | `["…\\sequentialthinking\\dist\\index.js"]` |

---

### ⑦ time — 时间与时区换算

**作用**：查当前时间、IANA 时区互转。
**说明**：功能最简单，适合作为**第一个接入验证**的服务器——出问题范围最小。

```powershell
cd C:\Users\20281\Desktop\modelcontextprotocol-servers\time
pip install -e .
```

| 字段 | 值 |
|---|---|
| transport | `stdio` |
| command | `python` |
| args | `["-m","mcp_server_time"]` |

可选：追加 `"--local-timezone","Asia/Shanghai"` 覆盖本地时区。

---

## 3. 接入后的验证顺序

**建议按这个顺序，从最不影响数据的开台**：

```
time  →  fetch  →  filesystem  →  git  →  memory  →  sequentialthinking  →  everything
```

每台接完后按四步确认：

1. **MCP 页点「连接」** → 状态变绿、显示工具数
2. **打开调试模式**（设置 → 调试）
3. 对话里问一句需要它的任务，例如时间服务器："现在东京几点？"
4. 看调试控制台，期望出现：

```
[mcp] 已连接 Time：2 个工具
[mcp] 激活 Time（新引入）
[mcp] → Time/convert_time args={"timezone":"Asia/Tokyo"}
[mcp] ← Time/convert_time ok 96 字符
```

四条都出现 = 全链路通。
只有前两条 = 目录读到了但 Agent 没决定用（正常，换个问法）。
连第一条都没有 = 连接失败，看 MCP 页的报错。

---

## 4. 常见坑

| 现象 | 原因 | 处理 |
|---|---|---|
| 点连接后立刻断开 | `command` 写成了整串命令 | 拆成 `command` + `args` |
| `npx` 启动失败 | Rust 直接 spawn，`.ps1` 不认 | 改用 `node <dist>/index.js`，或 `command=cmd` `args=["/c","npx","-y","..."]` |
| filesystem 连上但没有工具 | 没给允许目录 | args 里补目录 |
| 服务器起来了但工具不会被调用 | Agent 没判断出相关性 | 正常行为——目录里只有名字，需要它自己 `mcp_activate`；问得更具体些 |
| 每次调用都要确认，很烦 | 工具没声明 `annotations` | 那是服务器的问题，见 `mcp-server-guide.md` 第 4 节 |
| Python 服务器输出乱码/无响应 | 缓冲未关 | RemindAI 已自动设 `PYTHONUNBUFFERED=1`；自己测时也要设 |

---

## 5. 安全提醒

- **filesystem / git 的白名单范围 = 你的授权范围。** 给整个盘符等于把整机交给一个外部进程。
- **fetch 会出网**，建议用 `--allowed-hosts` 收窄。
- 这些服务器是**独立进程**，RemindAI 的审批弹窗只在 Agent 调用工具时拦一层；
  服务器自己被谁调用、会不会绕过，取决于它自己的实现。
- 不确定的服务器，先在一个**空目录**里试，别指向真实项目。
