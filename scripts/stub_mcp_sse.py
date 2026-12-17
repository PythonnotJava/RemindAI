#!/usr/bin/env python3
"""本地 MCP stub —— 旧版 HTTP+SSE 传输（GET 事件流 + POST 消息）。

用来验证 RemindAI 远程 MCP 的 sse 分支：
  GET  /sse        → 长连接事件流，先发一条 event: endpoint
  POST /messages   → 返回 202，真正的 JSON-RPC 响应从事件流推回来
"""
import json
import queue
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 8798

# 每个客户端一个队列
subscribers: list[queue.Queue] = []
lock = threading.Lock()

TOOLS = [
    {
        "name": "sse_echo",
        "description": "SSE 传输下的回显工具",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
    }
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
                "serverInfo": {"name": "remindai-stub-sse", "version": "0.1.0"},
            },
        }
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": rid, "result": {"tools": TOOLS}}
    if method == "tools/call":
        params = req.get("params") or {}
        args = params.get("arguments") or {}
        return {
            "jsonrpc": "2.0",
            "id": rid,
            "result": {"content": [{"type": "text", "text": "sse:" + str(args.get("text", ""))}]},
        }
    if rid is None:
        return None
    return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "no method"}}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("stub-sse: " + (fmt % args) + "\n")

    def do_GET(self):
        if not self.path.startswith("/sse"):
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        q: queue.Queue = queue.Queue()
        with lock:
            subscribers.append(q)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        try:
            # 先告诉客户端往哪 POST
            self.wfile.write(b"event: endpoint\ndata: /messages?sessionId=stub\n\n")
            self.wfile.flush()
            while True:
                try:
                    payload = q.get(timeout=30)
                except queue.Empty:
                    # 心跳
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
                    continue
                self.wfile.write(b"event: message\ndata: " + payload + b"\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            with lock:
                if q in subscribers:
                    subscribers.remove(q)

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
        self.send_response(202)
        self.send_header("Content-Length", "0")
        self.end_headers()
        if resp is None:
            return
        payload = json.dumps(resp, ensure_ascii=False).encode("utf-8")
        with lock:
            targets = list(subscribers)
        for q in targets:
            q.put(payload)


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"stub SSE MCP listening on http://127.0.0.1:{PORT}/sse")
    srv.serve_forever()
