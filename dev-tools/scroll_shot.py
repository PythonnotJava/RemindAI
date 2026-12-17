"""滚动窗口并截图，用来确认下半部分的内容。"""

import ctypes
import ctypes.wintypes as wt
import io
import subprocess
import sys
import time

user32 = ctypes.windll.user32
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass


def find_window(pid):
    found = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    def cb(hwnd, _lp):
        p = wt.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(p))
        if p.value == pid and user32.IsWindowVisible(hwnd):
            length = user32.GetWindowTextLengthW(hwnd)
            if length > 0:
                buf = ctypes.create_unicode_buffer(length + 1)
                user32.GetWindowTextW(hwnd, buf, length + 1)
                if 'RemindAI' in buf.value:
                    found.append(hwnd)
        return True

    user32.EnumWindows(cb, 0)
    return found[0] if found else None


ps = subprocess.run(
    ['powershell', '-NoProfile', '-Command',
     "(Get-Process RemindAI -ErrorAction SilentlyContinue | Select-Object -First 1).Id"],
    capture_output=True, text=True)
pid = int(ps.stdout.strip() or 0)
if not pid:
    sys.exit('找不到 RemindAI 进程')

hwnd = find_window(pid)
if not hwnd:
    sys.exit('找不到窗口')

user32.SetForegroundWindow(hwnd)
time.sleep(0.4)

# 鼠标移到窗口中央，然后滚轮往下
rect = wt.RECT()
user32.GetWindowRect(hwnd, ctypes.byref(rect))
cx = (rect.left + rect.right) // 2
cy = (rect.top + rect.bottom) // 2
user32.SetCursorPos(cx, cy)
time.sleep(0.2)

WM_MOUSEWHEEL = 0x020A
for _ in range(6):
    wparam = (120 << 16) & 0xFFFFFFFF  # 负值表示向下
    wparam = ctypes.c_ulong(wparam - (1 << 32) if wparam > 0x7FFFFFFF else wparam).value
    # 直接用负 delta
    delta = -120
    wp = (delta << 16) & 0xFFFFFFFF
    user32.SendMessageW(hwnd, WM_MOUSEWHEEL, wp, 0)
    time.sleep(0.12)

time.sleep(0.6)

# 截图
from PIL import ImageGrab

img = ImageGrab.grab(bbox=(rect.left, rect.top, rect.right, rect.bottom))
out = r'C:\Users\20281\Desktop\RemindAI\RemindAI V2.0\verify-scrolled.png'
img.save(out)
print('截图:', out, img.size)
