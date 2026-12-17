"""抓主窗口（标题精确等于 RemindAI）的截图，避免抓到调试控制台。"""
import ctypes
import ctypes.wintypes as wt
import subprocess
import sys
import time

u = ctypes.windll.user32
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

out = subprocess.run(
    ["powershell", "-NoProfile", "-Command",
     "Get-Process RemindAI | Select-Object -First 1 -ExpandProperty Id"],
    capture_output=True, text=True,
)
pid = int(out.stdout.strip())

found = []


@ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
def cb(h, _):
    p = wt.DWORD()
    u.GetWindowThreadProcessId(h, ctypes.byref(p))
    if p.value == pid and u.IsWindowVisible(h):
        n = u.GetWindowTextLengthW(h)
        buf = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, buf, n + 1)
        if buf.value.strip() == "RemindAI":
            found.append(h)
    return True


u.EnumWindows(cb, 0)
hwnd = found[0]
u.SetForegroundWindow(hwnd)
time.sleep(0.5)

rect = wt.RECT()
u.GetWindowRect(hwnd, ctypes.byref(rect))
w = rect.right - rect.left
h = rect.bottom - rect.top

hdc = u.GetWindowDC(hwnd)
memdc = ctypes.windll.gdi32.CreateCompatibleDC(hdc)
bmp = ctypes.windll.gdi32.CreateCompatibleBitmap(hdc, w, h)
ctypes.windll.gdi32.SelectObject(memdc, bmp)
u.PrintWindow(hwnd, memdc, 1)

# 用 GDI 取出像素，写成 BMP，再交给 Pillow 转 PNG（如果有）
class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wt.DWORD), ("biWidth", wt.LONG), ("biHeight", wt.LONG),
        ("biPlanes", wt.WORD), ("biBitCount", wt.WORD),
        ("biCompression", wt.DWORD), ("biSizeImage", wt.DWORD),
        ("biXPelsPerMeter", wt.LONG), ("biYPelsPerMeter", wt.LONG),
        ("biClrUsed", wt.DWORD), ("biClrImportant", wt.DWORD),
    ]


bmi = BITMAPINFOHEADER()
bmi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
bmi.biWidth = w
bmi.biHeight = -h  # 自上而下
bmi.biPlanes = 1
bmi.biBitCount = 32
bmi.biCompression = 0

buf_len = w * h * 4
buf = ctypes.create_string_buffer(buf_len)
ctypes.windll.gdi32.GetDIBits(memdc, bmp, 0, h, buf, ctypes.byref(bmi), 0)

# BGRA -> RGB
raw = bytearray(buf.raw)
rgb = bytearray(w * h * 3)
for i in range(w * h):
    b = raw[i * 4]
    g = raw[i * 4 + 1]
    r = raw[i * 4 + 2]
    rgb[i * 3] = r
    rgb[i * 3 + 1] = g
    rgb[i * 3 + 2] = b

from PIL import Image  # noqa: E402

img = Image.frombytes("RGB", (w, h), bytes(rgb))
out_path = sys.argv[1] if len(sys.argv) > 1 else "shot.png"
img.save(out_path)
print("saved", out_path, f"{w}x{h}")

ctypes.windll.gdi32.DeleteObject(bmp)
ctypes.windll.gdi32.DeleteDC(memdc)
u.ReleaseDC(hwnd, hdc)
