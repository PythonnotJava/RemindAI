"""以访客身份跑一次真实对话，验证沙盒与工具限制。"""
import asyncio
import json
import os
import sys

import websockets

CFG = os.path.join(os.environ["APPDATA"], "com.remindai.v2", "server_cfg.json")
with open(CFG, encoding="utf-8") as f:
    cfg = json.load(f)
# 白名单里有本机条目时必须用它的专属令牌
_wl = cfg["online"].get("allowlist") or []
_me = next((v for v in _wl if v.get("ip") == "127.0.0.1"), None)
TOKEN = (_me or {}).get("token") or cfg["online"]["token"]
print("使用令牌:", TOKEN[:16] + "…", "(访客专属)" if _me else "(全局)")

PROMPT = sys.argv[1] if len(sys.argv) > 1 else "列一下你当前目录里有哪些文件"


async def run(prompt: str) -> None:
    url = "ws://127.0.0.1:2002/ws"
    async with websockets.connect(url, max_size=4 * 1024 * 1024) as ws:
        await ws.send(json.dumps({"type": "auth", "token": TOKEN}))

        ready = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
        print("鉴权结果:", ready)
        if ready.get("type") != "ready":
            return

        await ws.send(json.dumps({"type": "chat", "text": prompt, "model": "", "attachments": []}))

        text = ""
        tools = []
        while True:
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=180)
            except asyncio.TimeoutError:
                print("（超时，已收到部分内容）")
                break
            m = json.loads(raw)
            t = m.get("type")
            if t == "token":
                text += m.get("text", "")
            elif t == "tool_start":
                tools.append(m.get("name"))
                print("  工具调用:", m.get("name"), json.dumps(m.get("args"), ensure_ascii=False)[:120])
            elif t == "tool_result":
                print("  工具结果:", str(m.get("result"))[:160].replace("\n", " "))
            elif t == "error":
                print("  错误:", m.get("message"))
                break
            elif t == "done":
                break

        print()
        print("用到的工具:", tools)
        print("回复:", text.strip()[:600])


asyncio.run(run(PROMPT))
