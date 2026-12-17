"""用 PrintWindow 抓窗口内容（可抓被遮挡的窗口）。用法：python shot.py <进程名> <输出.png>"""
import ctypes
import ctypes.wintypes as wt
import subprocess
import os
import sys

u = ctypes.windll.user32
gdi = ctypes.windll.gdi32
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass


def find_hwnd(proc_name):
    out = subprocess.run(
        ['powershell', '-NoProfile', '-Command',
         "Get-Process %s -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id" % proc_name],
        capture_output=True, text=True,
    )
    pids = [p.strip() for p in out.stdout.split() if p.strip().isdigit()]
    if not pids:
        return 0
    pid = int(pids[0])
    found = []

    @ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
    def cb(h, _):
        p = wt.DWORD()
        u.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value == pid and u.IsWindowVisible(h):
            r = wt.RECT()
            u.GetWindowRect(h, ctypes.byref(r))
            if (r.right - r.left) > 300 and (r.bottom - r.top) > 300:
                found.append(h)
        return True

    u.EnumWindows(cb, 0)
    if not found:
        raise SystemExit('没找到窗口')
    # 调试模式会额外开一个控制台窗口，它同样属于本进程且尺寸不小。
    # 优先取标题精确等于 proc_name 的那个，避免抓到控制台。
    exact = []
    for h in found:
        n = u.GetWindowTextLengthW(h)
        buf = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, buf, n + 1)
        if buf.value.strip() == proc_name:
            exact.append(h)
    return exact[0] if exact else found[0] if found else 0


def capture(hwnd, path):
    r = wt.RECT()
    u.GetWindowRect(hwnd, ctypes.byref(r))
    w, h = r.right - r.left, r.bottom - r.top

    hdc = u.GetWindowDC(hwnd)
    mem = gdi.CreateCompatibleDC(hdc)
    bmp = gdi.CreateCompatibleBitmap(hdc, w, h)
    gdi.SelectObject(mem, bmp)
    ok = u.PrintWindow(hwnd, mem, 2)

    class BIH(ctypes.Structure):
        _fields_ = [
            ('biSize', wt.DWORD), ('biWidth', wt.LONG), ('biHeight', wt.LONG),
            ('biPlanes', wt.WORD), ('biBitCount', wt.WORD),
            ('biCompression', wt.DWORD), ('biSizeImage', wt.DWORD),
            ('biXPelsPerMeter', wt.LONG), ('biYPelsPerMeter', wt.LONG),
            ('biClrUsed', wt.DWORD), ('biClrImportant', wt.DWORD),
        ]

    class BI(ctypes.Structure):
        _fields_ = [('bmiHeader', BIH), ('bmiColors', wt.DWORD * 3)]

    bi = BI()
    bi.bmiHeader.biSize = ctypes.sizeof(BIH)
    bi.bmiHeader.biWidth = w
    bi.bmiHeader.biHeight = -h
    bi.bmiHeader.biPlanes = 1
    bi.bmiHeader.biBitCount = 32
    bi.bmiHeader.biCompression = 0

    buf = ctypes.create_string_buffer(w * h * 4)
    gdi.GetDIBits(mem, bmp, 0, h, buf, ctypes.byref(bi), 0)
    gdi.DeleteObject(bmp)
    gdi.DeleteDC(mem)
    u.ReleaseDC(hwnd, hdc)

    from PIL import Image
    Image.frombuffer('RGBA', (w, h), buf, 'raw', 'BGRA', 0, 1).convert('RGB').save(path)
    return ok, w, h


if __name__ == '__main__':
    proc = sys.argv[1] if len(sys.argv) > 1 else 'RemindAI'
    out = sys.argv[2] if len(sys.argv) > 2 else 'shot.png'
    os.makedirs('snapshot_temp', exist_ok=True)
    out = os.path.join('snapshot_temp', out)
    hwnd = find_hwnd(proc)
    if not hwnd:
        print('no window')
        sys.exit(1)
    ok, w, h = capture(hwnd, out)
    print('PrintWindow=%d %dx%d -> %s' % (ok, w, h, out))
