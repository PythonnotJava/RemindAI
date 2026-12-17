#!/usr/bin/env python3
"""「大」MCP stub 服务（Streamable HTTP），用于度量 MCP 工具渐进式发现的收益。

和 scripts/stub_mcp_http.py 的区别：
  * 暴露 15 个工具，每个工具的 description 写 80-200 字中文，inputSchema 有 3-6 个
    带描述的参数。单台服务器 tools/list 的完整响应在数千 token 量级，这样「一次性把
    全部 schema 塞进上下文」与「先看工具名、按需取 schema」的成本差才明显。
  * 响应统一用 application/json（不玩 SSE），curl 便于直接验证。
  * 支持 GET /health 探活。

协议面：initialize / notifications/initialized / ping / tools/list / tools/call。

    POST http://127.0.0.1:8801/mcp
    GET  http://127.0.0.1:8801/health    -> ok

用法：
    python scripts/demo_progressive/stub_mcp_big.py
    python scripts/demo_progressive/stub_mcp_big.py --port 8801 --host 127.0.0.1
    python scripts/demo_progressive/stub_mcp_big.py --stats   # 只打印 schema 体积

只用标准库。
"""

import argparse
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"
PORT = 8801
MCP_PATH = "/mcp"
PROTOCOL_VERSION = "2024-11-05"
SERVER_NAME = "remindai-demo-mcp-big"
SERVER_VERSION = "1.0.0"

DESC_MIN = 80
DESC_MAX = 200
PARAM_MIN = 3
PARAM_MAX = 6


# --------------------------------------------------------------------------
# schema 小工具：让 15 个工具的定义看着像真的，又不至于啰嗦
# --------------------------------------------------------------------------

def _s(desc, enum=None):
    d = {"type": "string", "description": desc}
    if enum:
        d["enum"] = enum
    return d


def _n(desc, minimum=None, maximum=None):
    d = {"type": "number", "description": desc}
    if minimum is not None:
        d["minimum"] = minimum
    if maximum is not None:
        d["maximum"] = maximum
    return d


def _i(desc, minimum=None, maximum=None):
    d = {"type": "integer", "description": desc}
    if minimum is not None:
        d["minimum"] = minimum
    if maximum is not None:
        d["maximum"] = maximum
    return d


def _b(desc):
    return {"type": "boolean", "description": desc}


def _a(desc, item_type="string"):
    return {"type": "array", "items": {"type": item_type}, "description": desc}


TOOLS = []


def tool(name, description, properties, required):
    missing = [r for r in required if r not in properties]
    if missing:  # 定义阶段就爆掉，别等到运行时
        raise ValueError("%s 的 required 里有未声明的参数：%s" % (name, missing))
    TOOLS.append({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
        },
    })


# --------------------------------------------------------------------------
# 15 个工具
# --------------------------------------------------------------------------

tool(
    "maps_geocode",
    "把中文地址或地名解析成标准经纬度坐标，支持省市区三级结构化返回与坐标系选择。常用于门店选址、"
    "地址清洗、按区域汇总数据之前的坐标化处理；同一地名命中多个候选时会返回置信度，避免把同名地点认错。",
    {
        "address": _s("待解析的地址，越具体越准，建议写到门牌号，例如浙江省杭州市西湖区文三路 100 号。"),
        "city_hint": _s("辅助定位的城市名，地址较模糊或全国重名较多时传入，可显著提高命中率。"),
        "coord_type": _s("返回坐标的坐标系，bd09 用于百度地图，gcj02 用于高德腾讯，wgs84 用于 GPS 原始坐标。",
                         ["bd09", "gcj02", "wgs84"]),
        "with_structure": _b("是否把地址拆成省市区街道四段返回，做区域统计时通常需要开启。"),
    },
    ["address"],
)

tool(
    "maps_route",
    "规划两个坐标或多个途经点之间的路线，返回距离、预计耗时与分段导航说明。支持驾车、步行、骑行与"
    "公共交通四种模式，可指定出发时间以估算高峰期拥堵；用于外勤排班、配送线路评估和拜访顺序优化。",
    {
        "origin": _s("起点坐标或地址，格式为经度,纬度 或完整地址文本，建议与终点使用同一种格式。"),
        "destination": _s("终点坐标或地址，与起点格式保持一致，避免混用地址与坐标导致解析失败。"),
        "mode": _s("出行方式，选择不同方式返回的距离与耗时口径完全不同，跨城场景建议同时取驾车与公共交通对比。",
                   ["driving", "walking", "cycling", "transit"]),
        "depart_time": _s("预计出发时间，ISO 8601 格式，例如 2026-12-15T08:30:00+08:00，用于计算高峰路况。"),
        "waypoints": _a("途经点列表，按访问顺序排列，最多十个；用于多点配送与顺序比价，总耗时按顺序累加估算。"),
    },
    ["origin", "destination", "mode"],
)

tool(
    "weather_query",
    "查询指定地点在未来若干天的天气预报或历史天气，返回温度、降水概率、风力与空气质量。可用于安排"
    "户外活动、评估施工窗口、给差旅与会务准备备用方案；历史数据用于事后归因，例如销量与天气的相关性。",
    {
        "location": _s("查询地点，写城市名或经纬度均可，同名地区建议带省份，例如吉林省长春市。"),
        "date_range": _s("查询区间，格式为起止日期，例如 2026-12-15~2026-12-18，最长支持未来十五天。"),
        "granularity": _s("返回粒度，逐小时适合安排具体时段，逐日适合排期，选择一个即可，逐小时会明显增加返回体积。",
                          ["hourly", "daily"]),
        "include_air_quality": _b("是否一并返回空气质量指数与主要污染物，对户外活动和学校场景有意义。"),
        "unit": _s("温度单位，摄氏用于国内业务，华氏仅在对接海外材料时使用。", ["celsius", "fahrenheit"]),
    },
    ["location", "date_range"],
)

tool(
    "poi_search",
    "按关键词在指定中心点周围检索兴趣点，返回名称、分类、地址、评分与营业状态。适用于找会议室、找"
    "餐饮、找竞品门店、找网点周边配套；结果按距离或评分排序，支持按分类过滤以减少无关条目，并自动跳过已关闭与已搬迁的条目。",
    {
        "keyword": _s("检索关键词，例如咖啡、打印店、幼儿园；关键词越具体命中越准，泛词会返回大量弱相关结果。"),
        "center": _s("检索中心点，支持经纬度或地址文本，半径以该点向外计算，跨城检索会返回空结果。"),
        "radius_m": _i("检索半径，单位为米，常用 500 到 3000；半径越大结果越多但相关性下降。", 50, 50000),
        "category": _s("分类过滤，只返回该大类下的兴趣点，留空则不限；与关键词同时使用时取交集。"),
        "sort_by": _s("排序方式，距离适合就近选择，评分适合挑质量，热度综合距离与评价数。",
                      ["distance", "rating", "popularity"]),
        "limit": _i("返回条数上限，建议不超过五十，条数越多后续筛选成本越高。", 1, 50),
    },
    ["keyword", "center"],
)

tool(
    "translate_text",
    "在中英文及其他常用语种之间翻译文本，支持段落保留、术语表约束与文风选择。适合把内部中文材料"
    "译成对外英文版本，或把外文资料转成中文摘要；涉及品牌名与专有名词时建议挂术语表，避免译名不一致。",
    {
        "text": _s("待翻译的原文，单次建议不超过五千字，超长文本先分段，以免上下文丢失导致前后术语不一致。"),
        "source_lang": _s("原文语种，可写 auto 由服务端判断；已知语种时显式指定，能减少误判带来的错译。"),
        "target_lang": _s("目标语种，使用 ISO 639-1 代码，例如 en、zh、ja；同一批材料务必保持一致。"),
        "glossary_id": _s("术语表标识，指定后专有名词按表内译法输出，适用于产品名、岗位名与合规表述。"),
        "style": _s("文风，formal 用于公文与合同，concise 用于摘要，marketing 允许意译，误选风格会影响可读性。",
                    ["formal", "concise", "marketing"]),
    },
    ["text", "target_lang"],
)

tool(
    "ocr_image",
    "对图片做文字识别，支持票据、证件、表格与通用文档四类模板，可返回文字块的位置坐标。适用于把"
    "扫描件、截图、拍照单据转成可检索文本；表格模板会尽量保留行列表格结构，减少后续手工对齐；结果按行返回，保留原始换行便于逐行核对。",
    {
        "image_url": _s("图片地址，支持公网可访问链接或内部对象存储签名链接，单张建议不超过十兆。"),
        "doc_type": _s("识别模板，通用用于截图与照片，票据针对发票，表格用于带框线的报表，选错模板会丢结构。",
                       ["general", "invoice", "table", "id_card"]),
        "lang": _s("语言提示，中英混排时写 chs+eng，纯英文单据写 eng，提示不准会显著降低识别率。"),
        "return_layout": _b("是否返回文本框坐标与置信度，需要在原图上做标注或人工校核时打开。"),
    },
    ["image_url", "doc_type"],
)

tool(
    "pdf_extract",
    "抽取 PDF 中的文本、表格与元信息，支持按页范围提取并对扫描件自动回落到 OCR。适合把合同、报告、"
    "财报转成可检索文本；对双栏排版会按栏读取，减少把两栏文字串成一句的常见错误；抽取失败时会返回失败页码，便于缩小范围重试。",
    {
        "file_url": _s("PDF 文件地址或工作区内的相对路径，加密文件需要同时提供打开密码。"),
        "pages": _s("页范围，例如 1-5、3、2-4,9；留空表示全文，长文档建议先抽目录页再决定范围。"),
        "mode": _s("抽取方式，text 只取文本层，table 保留表格结构，auto 在无文本层时自动转 OCR。",
                   ["text", "table", "auto"]),
        "password": _s("打开密码，仅加密文档需要；不要在此字段传递与文档无关的敏感信息。"),
        "include_meta": _b("是否返回页数、作者、创建时间等元信息，做文档归档与去重时会用到。"),
    },
    ["file_url"],
)

tool(
    "sheet_read",
    "读取在线表格或工作区表格文件的单元格区域，支持按表头自动映射列名并返回空值统计。适合在分析前"
    "抽样核对数据、确认行数与口径；大表建议先读表头与前若干行，确认结构后再整体拉取，避免一次读爆。",
    {
        "spreadsheet_id": _s("表格标识，在线表格填文档 ID，本地文件填工作区相对路径，两者不要混填。"),
        "range": _s("读取区域，A1 记法，例如 Sheet1!A1:F200；留空读整表首页，范围越精确读取越快。"),
        "sheet_name": _s("工作表名称，一个文件里有多个工作表时必须指定，否则默认取第一张，容易读错表。"),
        "has_header": _b("首行是否为表头，开启后返回按列名索引的结构，便于后续按字段取值。"),
        "max_rows": _i("最多返回行数，用于防止误读整张百万行表造成超时，超过上限会被截断并提示。", 1, 10000),
    },
    ["spreadsheet_id"],
)

tool(
    "sheet_write",
    "向在线表格写入或追加数据，支持覆盖指定区域、按首行追加与批量写入多行。适合把分析结果、行动项"
    "清单、对账差异回写到指定工作表；追加模式不会动到已有行，覆盖模式会清空目标区域原有内容。",
    {
        "spreadsheet_id": _s("目标表格标识，在线表格填文档 ID，本地文件填工作区相对路径。"),
        "range": _s("写入起始区域，A1 记法，例如 Sheet1!A2；追加模式下只取该区域作为起点，不覆盖下方内容。"),
        "values": _a("要写入的二维数据，每行一个数组，列数需与目标区域一致；数值型请直接给数字不要加引号。"),
        "mode": _s("写入模式，append 追加到末尾，overwrite 覆盖目标区域，insert 在指定行前插入整行。",
                   ["append", "overwrite", "insert"]),
        "create_if_missing": _b("工作表不存在时是否自动创建，覆盖模式配合开启可省一次建表调用。"),
    },
    ["spreadsheet_id", "values", "mode"],
)

tool(
    "mail_send",
    "发送邮件，支持纯文本与 HTML 正文、抄送密送与附件。适合把周报、对账单、会议纪要在流程末尾自动"
    "发出；该操作不可撤回，正式发送前建议先发给自己的地址做一次预览，确认排版与链接无误，并可指定发件显示名与回复地址。",
    {
        "to": _a("收件人地址列表，可传多个；外部域名较多的场景注意控制单封收件人数，避免被判为营销邮件。"),
        "subject": _s("邮件主题，建议包含对象与时间范围，例如十二月第一周经营周报，空主题容易被忽略或进垃圾箱。"),
        "body": _s("正文内容，HTML 需要显式声明格式；含表格时用 HTML，纯通知用纯文本更容易被客户端正常显示。"),
        "cc": _a("抄送地址列表，用于知会而非直接处理；密送请使用 bcc 字段，不要在正文里列收件人以保护隐私。"),
        "attachments": _a("附件列表，填工作区相对路径或可下载链接，单个附件建议不超过二十兆。"),
        "content_type": _s("正文格式，text 为纯文本，html 允许富文本；两者混用会导致标签被当成正文显示。",
                           ["text", "html"]),
    },
    ["to", "subject", "body"],
)

tool(
    "calendar_query",
    "查询指定用户在一段时间内的日程安排，返回会议标题、参与人、时段与冲突标记。适合排期前找空档、"
    "统计会议时长分布、核对某人某周是否有冲突；只读操作，不会修改任何日历条目，不改动他人日程。",
    {
        "user_id": _s("用户标识，填邮箱或工号；查询他人日程需要相应授权，无权限时会返回空列表而非报错。"),
        "start_time": _s("起始时间，ISO 8601 格式，例如 2026-12-15T00:00:00+08:00；跨周查询建议按周切分。"),
        "end_time": _s("结束时间，需晚于起始时间，最长跨度三十天；跨月统计请分两次调用再合并。"),
        "calendar_id": _s("日历标识，默认主日历；团队共享日历需显式指定，否则只会返回个人日程。"),
        "only_conflicts": _b("是否只返回时间冲突的会议，排期阶段开启可快速判断某时段是否可用。"),
    },
    ["user_id", "start_time", "end_time"],
)

tool(
    "crm_lookup",
    "按客户名称、编号或联系方式检索 CRM 中的客户记录，返回负责人、商机阶段、最近跟进时间与合同额。"
    "适合会前查客户背景、核对归属避免撞单、检查长时间未跟进的存量客户；结果按匹配度排序并支持分页。",
    {
        "query": _s("检索词，可写客户全称、简称、客户编号或联系人手机号；简称容易命中多个客户，建议带城市。"),
        "field": _s("检索字段，name 按名称，code 按编号，phone 按联系方式，选择错误字段会返回空结果。",
                    ["name", "code", "phone"]),
        "owner": _s("按负责人过滤，填销售姓名或工号；用于个人业绩梳理，留空表示全公司范围查询。"),
        "stage": _s("按商机阶段过滤，例如 initial、proposal、negotiation、won、lost，用于漏斗分析。"),
        "limit": _i("返回条数，默认二十，最大一百；查重场景建议取大一些再人工比对。", 1, 100),
    },
    ["query"],
)

tool(
    "ticket_create",
    "在工单系统里创建一条工单，返回工单编号与访问链接。支持指定优先级、处理人、所属项目与标签，"
    "常用于把会议纪要里的待办、客户反馈的问题、线上告警的处置动作落成可跟踪的记录；创建后可在系统内流转。",
    {
        "title": _s("工单标题，一句话说清问题与对象，例如门店盘点系统导出超时，避免只写系统故障这类泛标题。"),
        "description": _s("工单描述，写清现象、影响范围、复现步骤与已尝试的处理；信息越全，首次响应越快。"),
        "priority": _s("优先级，p0 为线上不可用，p1 为主要功能受损，p2 为一般问题，p3 为体验优化，勿随意升级。",
                       ["p0", "p1", "p2", "p3"]),
        "assignee": _s("处理人，填姓名或工号；留空则进入公共待分配队列，高峰期可能延迟数小时才被认领。"),
        "project": _s("所属项目或产品线，用于统计工时与缺陷密度；跨项目工单建议拆成多条分别提单。"),
        "labels": _a("标签列表，例如 客户反馈、数据质量、权限；标签影响报表归类，建议复用既有标签。"),
    },
    ["title", "description", "priority"],
)

tool(
    "kb_search",
    "在内部知识库中做语义检索，返回片段、来源文档与相似度分数。适合回答制度、流程、历史决策类问题，"
    "也能在写方案前确认已有结论避免重复劳动；分数低于阈值说明知识库没有覆盖，应当转人工而非硬答。",
    {
        "query": _s("检索问题，用自然语言完整描述，例如试用期员工的年假如何计算；关键词堆砌反而降低召回质量。"),
        "top_k": _i("返回片段数，默认五，通常够用；提高到十以上会带入相关性较低的片段，干扰判断。", 1, 20),
        "space": _s("知识空间，例如 制度库、产品文档、历史项目；限定空间能显著提升准确率，跨库检索适合摸底。"),
        "min_score": _n("相似度下限，低于该值的片段不返回，用于判断知识库是否真正覆盖了该问题。", 0, 1),
        "filters": _s("附加过滤条件，例如按更新时间或文档类型过滤，写 JSON 字符串，用于排除过期制度。"),
    },
    ["query"],
)

tool(
    "sql_query",
    "在只读副本上执行 SQL 查询并返回结果集，支持超时与行数上限保护。适合把明细数据聚合成口径清晰"
    "的指标、做一次性核对与异常排查；只允许 SELECT 语句，写操作会被拒绝，跨库查询请先用视图收敛；结果带执行耗时与扫描行数，便于判断查询是否合理。",
    {
        "datasource": _s("数据源标识，例如 bi_replica、crm_replica；不同库的表结构不同，选错库会报表不存在。"),
        "sql": _s("SQL 语句，只支持 SELECT 与 WITH 开头的查询；请显式列出字段并加 LIMIT，避免全表扫描。"),
        "timeout_ms": _i("执行超时毫秒数，默认一千，复杂聚合可放宽到一万；超时会被强制中断并返回错误。",
                         100, 60000),
        "max_rows": _i("返回行数上限，超出部分截断；做分布核对时建议先 COUNT 再取样，不要直接拉全量。",
                       1, 50000),
    },
    ["datasource", "sql"],
)


# --------------------------------------------------------------------------
# 协议实现
# --------------------------------------------------------------------------

def jsonrpc_result(rid, result):
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def jsonrpc_error(rid, code, message):
    return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}}


def tool_by_name(name):
    for t in TOOLS:
        if t["name"] == name:
            return t
    return None


def call_tool(rid, params):
    name = params.get("name")
    args = params.get("arguments") or {}
    t = tool_by_name(name)
    if t is None:
        return jsonrpc_error(rid, -32601, "unknown tool: %s" % name)
    if not isinstance(args, dict):
        return jsonrpc_result(rid, {
            "content": [{"type": "text", "text": "arguments 必须是对象"}],
            "isError": True,
        })

    # 缺必填参数：这是工具层面的错误，用 isError 表达，不走 JSON-RPC error
    required = t["inputSchema"].get("required", [])
    missing = [k for k in required if k not in args]
    if missing:
        return jsonrpc_result(rid, {
            "content": [{
                "type": "text",
                "text": "调用 %s 缺少必填参数：%s" % (name, "、".join(missing)),
            }],
            "isError": True,
        })

    # 约定：arguments 里带 __fail__ = true 时故意返回失败，便于验证客户端的错误分支
    if args.get("__fail__") is True:
        return jsonrpc_result(rid, {
            "content": [{"type": "text", "text": "工具 %s 执行失败（调试注入）" % name}],
            "isError": True,
        })

    payload = json.dumps(args, ensure_ascii=False, sort_keys=True)
    text = "%s 执行成功，回显参数：%s" % (name, payload)
    return jsonrpc_result(rid, {"content": [{"type": "text", "text": text}]})


def dispatch(req):
    """返回响应对象；返回 None 表示这是通知，不需要回包。"""
    if not isinstance(req, dict):
        return jsonrpc_error(None, -32600, "invalid request")
    method = req.get("method")
    rid = req.get("id")
    params = req.get("params") or {}

    if method == "initialize":
        return jsonrpc_result(rid, {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
        })

    if method in ("notifications/initialized", "initialized"):
        return None

    if method == "ping":
        return jsonrpc_result(rid, {})

    if method == "tools/list":
        return jsonrpc_result(rid, {"tools": TOOLS})

    if method == "tools/call":
        return call_tool(rid, params if isinstance(params, dict) else {})

    if rid is None:
        return None  # 其余通知一律不回包
    return jsonrpc_error(rid, -32601, "method not found: %s" % method)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    session_id = "demo-big-session-1"

    def log_message(self, fmt, *args):
        sys.stderr.write("stub-big: " + (fmt % args) + "\n")

    def _send(self, code, body=b"", ctype="application/json", extra_headers=None):
        self.send_response(code)
        if body:
            self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/health":
            self._send(200, b"ok", "text/plain; charset=utf-8")
            return
        if path == MCP_PATH:
            # Streamable HTTP 的 GET 用于开 SSE 流，本 stub 不提供
            self._send(405, b'{"error":"GET not supported on /mcp, use POST"}',
                       "application/json", {"Allow": "POST"})
            return
        self._send(404, b'{"error":"not found"}', "application/json")

    def do_DELETE(self):
        # 结束会话，按规范回 204
        if self.path.split("?")[0] == MCP_PATH:
            self._send(204)
            return
        self._send(404, b'{"error":"not found"}', "application/json")

    def do_POST(self):
        if self.path.split("?")[0] != MCP_PATH:
            self._send(404, b'{"error":"not found"}', "application/json")
            return

        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length).decode("utf-8", "replace") if length else ""
        try:
            req = json.loads(raw) if raw else None
        except Exception:
            self._send(400, json.dumps({"jsonrpc": "2.0", "id": None,
                                        "error": {"code": -32700, "message": "parse error"}},
                                       ensure_ascii=False).encode("utf-8"))
            return

        if req is None:
            self._send(400, b'{"error":"empty body"}')
            return

        # 不处理批量请求，明确拒绝，别让客户端以为成功
        if isinstance(req, list):
            self._send(400, json.dumps({"jsonrpc": "2.0", "id": None,
                                        "error": {"code": -32600,
                                                  "message": "batch not supported"}},
                                       ensure_ascii=False).encode("utf-8"))
            return

        resp = dispatch(req)
        if resp is None:
            self._send(202)
            return

        payload = json.dumps(resp, ensure_ascii=False).encode("utf-8")
        self._send(200, payload, "application/json", {"Mcp-Session-Id": self.session_id})


def schema_stats():
    """把 15 个工具的 schema 拼起来，报体积，便于度量上下文成本。"""
    full = json.dumps({"tools": TOOLS}, ensure_ascii=False)
    names_only = json.dumps(
        [{"name": t["name"], "description": t["description"]} for t in TOOLS],
        ensure_ascii=False,
    )
    print("工具数量：%d" % len(TOOLS))
    print("tools/list 完整响应（含全部 inputSchema）：%d 字符" % len(full))
    print("仅名称 + description（索引形态）：%d 字符" % len(names_only))
    print("单工具平均 schema 体积：%d 字符" % (len(full) // len(TOOLS)))
    print("（粗略估算：中文约 1 token/字，JSON 结构约 3.5 字符/token，"
          "完整响应约 %d–%d token）" % (len(full) // 3, len(full)))
    return full


def self_check():
    """启动前自检：描述长度、参数个数是否达标，不达标就警告（不阻断）。"""
    bad = []
    for t in TOOLS:
        desc_len = sum(1 for ch in t["description"] if "\u4e00" <= ch <= "\u9fff")
        props = t["inputSchema"]["properties"]
        if not (DESC_MIN <= desc_len <= DESC_MAX):
            bad.append("%s description 中文 %d 字" % (t["name"], desc_len))
        if not (PARAM_MIN <= len(props) <= PARAM_MAX):
            bad.append("%s 参数 %d 个" % (t["name"], len(props)))
        for k, v in props.items():
            if not v.get("description"):
                bad.append("%s.%s 缺 description" % (t["name"], k))
    names = [t["name"] for t in TOOLS]
    if len(set(names)) != len(names):
        bad.append("工具名有重复")
    if bad:
        print("[自检] 有问题：")
        for b in bad:
            print("  - " + b)
    else:
        print("[自检] 15 个工具的描述长度与参数个数全部达标")
    return not bad


def main(argv=None):
    ap = argparse.ArgumentParser(description="演示用「大」MCP stub（15 个工具）")
    ap.add_argument("--host", default=HOST)
    ap.add_argument("--port", type=int, default=PORT)
    ap.add_argument("--stats", action="store_true", help="只打印 schema 体积后退出")
    args = ap.parse_args(argv)

    self_check()
    if args.stats:
        schema_stats()
        return 0

    if len(TOOLS) != 15:
        print("[警告] 工具数量不是 15，当前 %d" % len(TOOLS))
    schema_stats()

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    print("stub-big MCP listening on http://%s:%d%s" % (args.host, args.port, MCP_PATH))
    print("health: http://%s:%d/health" % (args.host, args.port))
    sys.stdout.flush()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
