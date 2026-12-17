#!/usr/bin/env python3
"""本地 MCP stub 服务（Streamable HTTP），只用来验证 RemindAI 的远程 MCP 客户端。

实现 MCP 的最小可用面：
  initialize / notifications/initialized / tools/list / tools/call

故意把 tools/list 的响应用 SSE 格式返回，用来验证客户端「JSON 与 SSE 两种响应都解析」。
"""
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = 8799

TOOLS = [
    {
        "name": "add",
        "description": "把两个数字相加（本地 stub 用）",
        "inputSchema": {
            "type": "object",
            "properties": {"a": {"type": "number"}, "b": {"type": "number"}},
            "required": ["a", "b"],
        },
    },
    {
        "name": "echo",
        "description": "原样回显一段文本",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
    },
]


def dispatch(req):
    method = req.get("method")
    rid = req.get("id")
    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": rid,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "remindai-stub", "version": "0.1.0"},
            },
        }
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": rid, "result": {"tools": TOOLS}}
    if method == "tools/call":
        params = req.get("params") or {}
        name = params.get("name")
        args = params.get("arguments") or {}
        if name == "add":
            try:
                total = float(args.get("a", 0)) + float(args.get("b", 0))
            except (TypeError, ValueError):
                return {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "result": {
                        "content": [{"type": "text", "text": "参数不是数字"}],
                        "isError": True,
                    },
                }
            return {
                "jsonrpc": "2.0",
                "id": rid,
                "result": {"content": [{"type": "text", "text": str(total)}]},
            }
        if name == "echo":
            return {
                "jsonrpc": "2.0",
                "id": rid,
                "result": {"content": [{"type": "text", "text": str(args.get("text", ""))}]},
            }
        return {
            "jsonrpc": "2.0",
            "id": rid,
            "error": {"code": -32601, "message": "unknown tool " + str(name)},
        }
    if rid is None:
        return None  # 通知，不回包
    return {
        "jsonrpc": "2.0",
        "id": rid,
        "error": {"code": -32601, "message": "method not found: " + str(method)},
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 安静一点
        sys.stderr.write("stub: " + (fmt % args) + "\n")

    def do_GET(self):
        # 简单探活
        body = b"ok"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8", "replace")
        try:
            req = json.loads(raw)
        except Exception:
            self.send_response(400)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        resp = dispatch(req)
        if resp is None:
            # 通知：202 无 body
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return

        # 关键：tools/list 用 SSE 格式回，其余用 JSON —— 客户端两种都要能解析
        use_sse = req.get("method") == "tools/list"
        if use_sse:
            payload = ("event: message\ndata: " + json.dumps(resp, ensure_ascii=False) + "\n\n").encode("utf-8")
            ctype = "text/event-stream"
        else:
            payload = json.dumps(resp, ensure_ascii=False).encode("utf-8")
            ctype = "application/json"

        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Mcp-Session-Id", "stub-session-1")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


if __name__ == "__main__":
    srv = HTTPServer(("127.0.0.1", PORT), Handler)
    print(f"stub MCP listening on http://127.0.0.1:{PORT}/mcp")
    srv.serve_forever()
