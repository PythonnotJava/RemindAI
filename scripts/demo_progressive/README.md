# 渐进式发现 / 上下文淘汰 —— 度量演示夹具

这套夹具用来给「渐进式技能发现」「MCP 工具渐进式发现」「上下文淘汰（compaction / eviction）」
这类机制做**可重复的度量**：同一份输入，多次跑，比较上下文成本的差异。

设计原则只有一条：**让「全文」足够贵，让「索引」足够便宜**。如果技能正文只有两百字、
MCP 工具只有两个，那么读索引和读全文的成本差在噪声里，测不出任何东西。所以这里的数字
是故意堆出来的。

## 目录内容

```
scripts/demo_progressive/
├── make_workspace.py     # 生成演示工作区（5 个技能目录）
├── stub_mcp_big.py       # 15 工具的 MCP stub（Streamable HTTP，127.0.0.1:8801）
├── README.md             # 本文件
└── workspace/            # make_workspace.py 生成，可随时删除重建
    └── .toolshell/skills/
        ├── data-viz-gen/SKILL.md
        ├── gov-doc-writing/SKILL.md
        ├── meeting-recap/SKILL.md
        ├── saas-metrics-coach/SKILL.md
        └── broken-skill/SKILL.md     # frontmatter 故意缺 name
```

## 一、生成演示工作区

```powershell
python scripts/demo_progressive/make_workspace.py
# 或指定目录
python scripts/demo_progressive/make_workspace.py D:\tmp\demo_ws
```

脚本是幂等的：每次先整体删除目标目录再重建，所以不会累积上一次的残留。

它会在结尾打印每篇 `SKILL.md` 的**正文字符数**与**中文字数**，并校验是否落在 2500–5000
区间；有越界的返回码为 1。当前生成结果的量级：

| 技能 | 正文字符 | 中文 |
| --- | --- | --- |
| data-viz-gen | ~4.1k | ~3.1k |
| gov-doc-writing | ~3.8k | ~2.6k |
| meeting-recap | ~3.6k | ~2.6k |
| saas-metrics-coach | ~3.9k | ~2.6k |
| 合计 | **~15.3k** | **~10.8k** |

四篇正文合计约 1.5 万字符、1.1 万字中文，按中文约 1 token/字估算，**全部读完粗估 11k–13.4k token**。
这是「不淘汰、全量读技能」这条路径的下限成本。

`broken-skill` 是故意的坏样本：`SKILL.md` 有 `---` 包裹的 frontmatter，也有 `description`，
但**没有 `name:`**。用途是验证索引环节会不会把它过滤掉（或标为无效），而不是让它以空名字
进入候选列表、或者让整个列表接口报错。

## 二、起 MCP stub

```powershell
python scripts/demo_progressive/stub_mcp_big.py
# 只打印体积、不起服务：
python scripts/demo_progressive/stub_mcp_big.py --stats
```

- 监听 `http://127.0.0.1:8801/mcp`
- `GET /health` -> `ok`（探活）
- 只接受 `POST`；`GET /mcp` 返回 405，`DELETE /mcp` 返回 204（结束会话）
- 协议面：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`
- 响应统一 `application/json`
- 启动时自检：每个工具的描述中文 80–200 字、`inputSchema` 3–6 个带描述的参数

15 个工具：`maps_geocode`、`maps_route`、`weather_query`、`poi_search`、`translate_text`、
`ocr_image`、`pdf_extract`、`sheet_read`、`sheet_write`、`mail_send`、`calendar_query`、
`crm_lookup`、`ticket_create`、`kb_search`、`sql_query`。

`tools/call` 只回显参数，不做真实动作。错误分支：

- 工具名不存在 -> JSON-RPC `-32601`；
- 缺必填参数 -> `result.isError = true` + 缺哪些参数；
- `arguments` 里带 `"__fail__": true` -> `isError = true`，用来验证客户端的失败分支。

## 三、为什么要做这么大

**技能侧**：4 篇 × ~4k 字。渐进式发现的价值在于「先读 description 决定要不要读全文」。
如果全文只有 200 字，读与不读的差别可以忽略；4k 字/篇、合计 1.5 万字符时，
「读完 4 篇」和「读 4 条 description 再读 1 篇」的上下文差距就是一个量级。

**MCP 侧**：单台服务器 15 个工具，实测 `tools/list` 完整响应 **11279 字符**
（中文 3623 字 + 其余 JSON 结构），粗估 **5.4k–6.5k token**。
而「只先看工具名 + description」的索引形态是 **2144 字符，粗估约 1.4k token**。
字符压缩比约 **5.3:1**，token 口径约 **3.9:1**。工具越多、每个工具的参数越多，这个比值越大——
这就是渐进式发现在多服务器场景下的收益来源。

两条路径的成本差，正是要测的东西：

| 路径 | 上下文成本（单台服务器） |
| --- | --- |
| 一次性把 15 个工具的完整 schema 塞进上下文 | ~5.4k–6.5k token |
| 只注入名称 + 描述，选中后再取 schema | ~1.4k token + 单个工具 ~360 token |

## 四、自测命令

PowerShell 里 `curl` 是 `Invoke-WebRequest` 的别名，验证时建议显式写 `curl.exe`，
否则 `-d` 之类的参数会被 PowerShell 吃掉。

```powershell
# 0) 探活
curl.exe -s http://127.0.0.1:8801/health

# 1) initialize：应返回 200，body 里有 serverInfo
curl.exe -s -i -X POST http://127.0.0.1:8801/mcp `
  -H "Content-Type: application/json" `
  -H "Accept: application/json, text/event-stream" `
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{},\"clientInfo\":{\"name\":\"manual\",\"version\":\"0\"}}}"

# 2) notifications/initialized：通知，应返回 202 且无 body
curl.exe -s -i -X POST http://127.0.0.1:8801/mcp `
  -H "Content-Type: application/json" `
  -d "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}"

# 3) tools/list：应返回 15 个工具
curl.exe -s -X POST http://127.0.0.1:8801/mcp `
  -H "Content-Type: application/json" `
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}"

# 4) tools/call：应回显参数
curl.exe -s -X POST http://127.0.0.1:8801/mcp `
  -H "Content-Type: application/json" `
  -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"weather_query\",\"arguments\":{\"location\":\"杭州市西湖区\",\"date_range\":\"2026-12-15~2026-12-17\"}}}"

# 5) 错误分支：缺必填参数，应返回 isError=true
curl.exe -s -X POST http://127.0.0.1:8801/mcp `
  -H "Content-Type: application/json" `
  -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"sql_query\",\"arguments\":{}}}"
```

算 schema 体积（不依赖服务，直接读模块）：

```powershell
python -c "import sys,json; sys.path.insert(0,'scripts/demo_progressive'); import stub_mcp_big as m; s=json.dumps({'tools':m.TOOLS},ensure_ascii=False); print('tools:',len(m.TOOLS),'chars:',len(s))"
```

或直接用脚本自带的 `--stats`。

## 五、把它接进被测系统

工作区：把 `workspace/` 的绝对路径配置成一个工作区，技能索引应当能列出
`data-viz-gen`、`gov-doc-writing`、`meeting-recap`、`saas-metrics-coach` 四项，
`broken-skill` 应当被过滤或标为无效。

MCP：以 `http://127.0.0.1:8801/mcp` 添加一个「远程 MCP 服务器」（Streamable HTTP，无需鉴权），
然后观察：
1. 首次加载时注入了多少 token（全量 schema）；
2. 完成「查天气 + 排路线」这类任务需要几轮、每次调用前是否重新注入 schema；
3. 淘汰发生后，工具描述是否被动过、调用是否还能成功。

## 六、建议记录的度量指标

- **首轮上下文成本**：系统提示 + 技能索引 + MCP 工具注入的总字符数；
- **到可用工具/技能所需轮次**：从提问到第一次成功调用；
- **无关上下文占比**：被注入但从未被引用的技能正文 / 工具 schema 比例；
- **淘汰后的召回准确率**：淘汰过的技能/工具再次被需要时，能否被正确重新发现；
- **稳定性**：同样的输入跑 5 次，上述指标的方差。

## 七、故障排查

`Address already in use`：8801 被占用，换个端口 `--port 8802`，或者
`Get-NetTCPConnection -LocalPort 8801 | Select-Object OwningProcess` 找到占用进程。

中文变成乱码：Windows 控制台默认不是 UTF-8，先设 `$env:PYTHONIOENCODING="utf-8"`，
再把输出重定向到文件用 `Get-Content -Encoding utf8` 查看。

`curl` 报 `Invalid HTTP request`：在 PowerShell 里用了 `curl` 别名，改用 `curl.exe`。

`GET /mcp` 返回 405 是正常的：这个 stub 不提供 SSE 下行流，只接受 POST。

## 八、注意事项

- 只用 Python 标准库，不需要装任何包，Python 3.8+ 即可；
- 夹具只**新建**文件，不改动 `src/`、`src-tauri/` 里的任何东西；
- `workspace/` 是生成物，可以随时删除；重新生成会覆盖它，不要在里面放手工维护的内容。
