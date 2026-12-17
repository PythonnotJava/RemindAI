import json
import os
import sqlite3
import sys

sys.stdout.reconfigure(encoding="utf-8")
d = os.path.expandvars(r"%APPDATA%\com.remindai.v2")
msgs = json.load(open(os.path.join(d, "messages.json"), encoding="utf-8"))
sid = "mxohlm8q_u3prc3"
arr = msgs.get(sid, [])
print("会话消息数:", len(arr))
for i, m in enumerate(arr):
    tc = m.get("toolCalls") or []
    print(
        f"#{i} {m.get('role')} content={len(m.get('content') or '')}B reasoning={len(m.get('reasoning') or '')}B "
        f"toolCalls={len(tc)} error={str(m.get('error'))[:120]} interrupted={m.get('interrupted')}"
    )

print("\n--- 最后两条的细节")
for m in arr[-2:]:
    print("role:", m.get("role"))
    print("content:", (m.get("content") or "")[:800])
    print("reasoning tail:", (m.get("reasoning") or "")[-500:])
    print("toolCalls:", [(t.get("name"), str(t.get("result"))[:120]) for t in (m.get("toolCalls") or [])][-5:])
    print("error:", m.get("error"))

print("\n--- logs 最近 40 条")
c = sqlite3.connect("file:%s?mode=ro" % os.path.expandvars(r"%APPDATA%\com.remindai.v2\remindai.db").replace("\\", "/"), uri=True)
for r in c.execute("select id, created_at, level, scope, substr(message,1,200) from logs order by id desc limit 40"):
    print(r)
