# 给 RemindAI 设计一个 MCP 服务器

> 参照标准：<https://github.com/modelcontextprotocol/servers>
> 本文所有字段都能在官方仓库里找到实际用例（`src/*/server.json`、
> `src/filesystem/__tests__/tool-annotations.test.ts`）。

---

## 0. 先分清：这件事该做成 Skill 还是 MCP？

两者在 RemindAI 里的匹配机制**不同**，选错会很难用。

| | Skill | MCP 服务器 |
|---|---|---|
| 载体 | 一个目录 + `SKILL.md` | 一个进程 / HTTP 端点 |
| 元数据来源 | 人手写 YAML frontmatter | **协议自带**（server.json + tools/list） |
| Agent 怎么用 | 读正文，照着步骤做 | 直接按 `inputSchema` 调工具 |
| 适合 | 流程、规范、话术、检查清单 | 需要真正执行的动作（读写文件、调 API、算数） |

**判断口诀**：如果"怎么做"本身是知识 → Skill；如果需要一个**能执行的动作** → MCP。

不要把"操作手册"做成 MCP 工具，也不要把"要跑代码"的事写成 Skill 文档。

---

## 1. 服务器级元数据：`server.json`

放在仓库里，跟代码一起发布，供注册表索引。

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "io.github.<你的账号>/<服务器名>",
  "title": "人类可读名",
  "description": "一句话说清：它能把什么输入变成什么输出",
  "repository": { "url": "https://github.com/...", "source": "github", "subfolder": "src/xxx" },
  "packages": [
    { "registryType": "pypi", "identifier": "mcp-server-xxx", "transport": { "type": "stdio" } }
  ]
}
```

**硬性要求**（我们做了自动化检查，见 `src/mcp/standard.test.ts`）：

- `$schema` 必须写
- `name` 必须是**反域名**：`io.github.owner/name`
- `title` / `description` 必须有
- `packages` 必须是数组

`description` 的写法参考官方：

> `Read, write, search and edit files, with access limited to allowed directories or client Roots`

一句话里同时交代**能力**和**边界**，不要写"这是一个很棒的工具"。

---

## 2. 运行时元数据：`serverInfo.instructions`

握手（`initialize`）时返回，是**服务器自己写的用途说明**，RemindAI 会把它放进系统提示的 MCP 目录。

```python
mcp = FastMCP(
    name="my-toolbox",
    instructions=(
        "提供文本与 JSON 处理工具，工作范围限定在 workspace/ 目录内。"
        "适合处理结构化数据和批量文本，不访问网络。"
    ),
)
```

这段文字是 Agent 判断"这轮要不要引入这台服务器"的**主要依据**。写清：能做什么、边界在哪、什么时候该用、什么时候不该用。

**没有 instructions 的服务器**只能靠 `title` + 工具名猜，匹配质量会明显下降。

---

## 3. 工具级：四个必填字段

```python
@mcp.tool(
    name="read_text",
    title="读取文本",                       # ① 人可读名
    description=(                            # ② 描述：说清输入→输出、边界、失败情况
        "读取 workspace 内某个文本文件。支持指定起止行。"
        "文件不存在或超出工作区时返回错误。"
    ),
    annotations={                            # ④ 注解：见下一节
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": False,
    },
)
def read_text(path: str, start: int = 1, end: int = 0) -> dict:  # ③ inputSchema 由签名生成
    ...
```

### ③ inputSchema 的写法要点

- **每个参数都要有描述**，官方专门有 `input-descriptions.test.ts` 在测这件事
- 用具体的约束（枚举、范围、默认值），别用 `any`
- 必填参数越少越好；能默认的给默认

### ② description 的写法要点

官方把描述当**契约**来测（`search-files-description.test.ts`、`edit-oldtext-description.test.ts`…）。参考写法：

```
动词 + 对象 + 返回什么 + 边界/前提 + 失败时怎样
```

反例：
- ❌ "处理文件"（看不出是读是写）
- ❌ "强大的工具"（无信息量）
- ❌ 只在 docstring 里写，没传 `description`（有些框架不会取）

---

## 4. ④ annotations：决定 RemindAI 的审批行为

这是**标准里的 behavioral hints**，我们直接用它驱动审批，不猜工具名。

| 字段 | 含义 | RemindAI 的行为 |
|---|---|---|
| `readOnlyHint: true` | 不改变任何状态 | **免确认**，可直接执行 |
| `destructiveHint: true` | 会破坏/覆盖数据 | 手动模式下**必须确认** |
| `idempotentHint: false` | 重复调用结果不同 | 失败后**不自动重试** |
| `openWorldHint: true` | 会访问外部网络 | 提示"会出网" |

### 最重要的一条：**缺省是悲观的**

规范里没写某个 hint，语义按**保守的一方**解释。所以我们现在的实现是：

```ts
const readOnly = ann.readOnlyHint === true;
const destructive = ann.destructiveHint ?? !readOnly;   // 没声明 → 当作有破坏性
requiresApproval = destructive && !readOnly;
```

**后果**：四个 hint 一个都不写，你的所有工具都会被要求人工确认——用户会觉得你的服务器很烦。官方测试文件里那句注释说得很直白：

> the spec's defaults for a missing hint are the pessimistic ones, so leaving one out misdescribes the tool

**所以四个必须全部显式写**，哪怕是 `false`。

### 取值要诚实

官方 `filesystem` 的例子：

- `edit_file` / `move_file` 的 `idempotentHint` 是 **false**——因为"再跑一次同样的参数"结果不同（原文已经匹配不上了 / 源文件没了）
- 所有文件系统工具的 `openWorldHint` 都是 **false**——都被限制在允许目录内

不要为了"看起来安全"把 `destructiveHint` 全写 false。Agent 依赖它决定要不要停下来问用户。

---

## 5. 错误语义

工具失败时**返回结构化错误**，别抛未捕获异常：

```python
@mcp.tool(...)
def read_text(path: str) -> dict:
    try:
        ...
    except FileNotFoundError:
        return {"error": "FILE_NOT_FOUND", "path": path, "hint": "先调 list_files 确认路径"}
```

约定：

- 用一个**固定的机器可读码**（`FILE_NOT_FOUND` / `OUT_OF_SCOPE` / `RATE_LIMITED`）
- 附一句**给 Agent 看的下一步建议**（`hint`），它据此自我纠正
- 不要返回几百字堆栈——Agent 会当成内容读进去

---

## 6. 传输与生命周期

| 传输 | 什么时候用 | RemindAI 的支持 |
|---|---|---|
| `stdio` | 本地进程，最常见 | Rust 侧直接 spawn，日志走 stderr |
| `streamable-http` | 远程 / 多客户端 | JS 客户端直接 POST |
| `sse` | 旧版远程 | 保留兼容 |

**stdio 的两条铁律**：

1. **绝对不要往 stdout 写任何非协议内容** —— 一个字符就会破坏 JSON-RPC 帧。调试输出走 stderr 或文件（我们的 toolbox 就是这么做的）。
2. Python 记得 `PYTHONUNBUFFERED=1`（RemindAI 会自动加），否则日志和响应会被缓冲。

---

## 7. 安全默认值

参考官方各服务器的取向：**默认关闭危险能力，用时显式开启**。

- 路径限制在允许目录 / 客户端 Roots 内
- 网络请求做 SSRF 防护（禁私网地址）
- 破坏性操作默认不开（`delete_file`、`run_tests` 之类）
- 密钥从环境变量读，**不要写在配置文件里**

---

## 8. RemindAI 怎么"引入"你的服务器

不是一上来就把所有工具塞进上下文。流程是：

```
1) 握手 → 读 serverInfo.instructions + tools/list（title / description / annotations）
2) 系统提示里只放一份紧凑目录：
     - 服务器名 — instructions 首句
       工具：read_text, write_text, ...
3) Agent 判断这轮用得上 → 调用 mcp_activate("<服务器名>")
4) 该服务器的工具才注册成真正的工具，下一步立即可调用
5) 每次调用都会打日志：[mcp] → 服务器/工具 args={...}
```

因此：

- **instructions 写得越准，被正确引入的概率越高**
- 工具数量不必刻意压缩（目录只列名字），但**描述质量直接影响激活后的选择**
- 工具名尽量**动词+对象**，别用 `do_stuff_2`

---

## 9. 自检清单

发布前逐条过一遍：

- [ ] `server.json` 有 `$schema`、反域名 `name`、`title`、`description`、`packages`
- [ ] `FastMCP(instructions=...)` 写了，且说明了能力 + 边界 + 适用场景
- [ ] 每个工具都有 `title`
- [ ] 每个工具的 `description` 说清"输入→输出 + 边界 + 失败表现"
- [ ] 每个参数都有描述
- [ ] **四个 annotations 全部显式声明**（含 `false`）
- [ ] `destructiveHint` / `idempotentHint` 的取值诚实反映真实行为
- [ ] 错误返回结构化错误码 + 给 Agent 的下一步建议
- [ ] stdio 模式下 stdout 零污染
- [ ] 危险能力默认关闭，路径/网络有限制

---

## 附：最小可跑样例

```python
from typing import Annotated
from pydantic import Field
from mcp.server.fastmcp import FastMCP

mcp = FastMCP(
    name="demo-toolbox",
    instructions="演示用工具箱：只读，不修改任何文件，不访问网络。",
)


@mcp.tool(
    name="peek_file",
    title="查看文件开头",
    description="读取 workspace 内文本文件的前 N 行。文件不存在或越界时返回错误。",
    annotations={
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": False,
    },
)
def peek_file(
    path: Annotated[str, Field(description="相对 workspace 的文件路径")],
    lines: Annotated[int, Field(description="读取前多少行，默认 20", ge=1, le=500)] = 20,
) -> dict:
    try:
        with open(path, encoding="utf-8") as f:
            head = [next(f, "") for _ in range(lines)]
        return {"path": path, "lines": head}
    except FileNotFoundError:
        return {"error": "FILE_NOT_FOUND", "path": path, "hint": "先确认路径拼写"}


if __name__ == "__main__":
    mcp.run(transport="stdio")
```
