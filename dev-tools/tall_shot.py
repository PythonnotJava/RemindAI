"""把 RemindAI 窗口拉高并截图，用来检查页面下半部分。"""

import ctypes
import ctypes.wintypes as wt
import subprocess
import sys
import time

user32 = ctypes.windll.user32
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

# 找到进程（debug 版叫 remindai-v2，便携版叫 RemindAI）
ps = subprocess.run(
    ['powershell', '-NoProfile', '-Command',
     "Get-Process | Where-Object { $_.ProcessName -match 'RemindAI|remindai' } | "
     "Select-Object -First 1 -ExpandProperty Id"],
    capture_output=True, text=True)
raw = ps.stdout.strip()
if not raw:
    sys.exit('找不到 RemindAI 进程')
pid = int(raw)
print('pid =', pid)


def find_window(pid):
    found = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    def cb(hwnd, _lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
        if p.value == pid and user32.IsWindowVisible(hwnd):
            n = user32.GetWindowTextLengthW(hwnd)
            if n > 0:
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(hwnd, buf, n + 1)
                if 'RemindAI' in buf.value:
                    found.append(hwnd)
        return True

    user32.EnumWindows(cb, 0)
    return found[0] if found else None


hwnd = find_window(pid)
if not hwnd:
    sys.exit('找不到窗口')

HWND_TOP = 0
SWP_SHOWWINDOW = 0x0040
user32.SetWindowPos(hwnd, HWND_TOP, 40, 10, 1296, 1480, SWP_SHOWWINDOW)
time.sleep(1.2)

rect = wt.RECT()
user32.GetWindowRect(hwnd, ctypes.byref(rect))

from PIL import ImageGrab

img = ImageGrab.grab(bbox=(rect.left, rect.top, rect.right, rect.bottom))
out = r'C:\Users\20281\Desktop\RemindAI\RemindAI V2.0\verify-tall.png'
img.save(out)
print('截图:', out, img.size)
