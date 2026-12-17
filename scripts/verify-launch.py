"""启动验证：真的看界面，而不是只看进程活着。

为什么需要这个脚本
------------------
之前我用「进程存活」判断启动成功，结果窗口里其实是 WebView 的
"无法访问此页面"（因为没启用 custom-protocol 时它去连 devUrl）。
进程活着 ≠ 界面正常。

这个脚本做三件事：
1. 保证前端先构建（custom-protocol 下资源是编译期内嵌的）
2. 启动后把窗口强制置顶（SetForegroundWindow 会被系统拒绝，用 SetWindowPos）
3. 抓窗口区域，用颜色多样性判断是不是渲染出了真界面

用法：
    python scripts/verify-launch.py            # 只验证
    python scripts/verify-launch.py --build    # 先构建再验证
    python scripts/verify-launch.py --keep     # 验证完不杀进程
"""
import argparse
import os
import subprocess
import sys
import time

try:
    import win32con
    import win32gui
    import win32process
    from PIL import ImageGrab
except ImportError as e:
    sys.exit('需要 pywin32 与 Pillow：pip install pywin32 pillow  (%s)' % e)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXE = os.path.join(ROOT, 'src-tauri', 'target', 'debug', 'remindai-v2.exe')
SHOT = os.path.join(ROOT, 'verify-window.png')


def run(cmd, label):
    print('>>', label)
    r = subprocess.run(cmd, cwd=ROOT, shell=True, capture_output=True,
                       text=True, encoding='utf-8', errors='replace')
    for line in (r.stdout or '').strip().split('\n')[-2:]:
        if line.strip():
            print('   ', line.strip())
    if r.returncode != 0:
        print((r.stderr or '')[-1200:])
        sys.exit('构建失败：%s' % label)


def kill():
    subprocess.run(['taskkill', '/F', '/IM', 'remindai-v2.exe'], capture_output=True)


def find_window(pid, tries=40):
    found = []

    def cb(hwnd, _):
        if not win32gui.IsWindowVisible(hwnd):
            return
        if win32gui.GetWindowText(hwnd) != 'RemindAI':
            return
        try:
            _, wpid = win32process.GetWindowThreadProcessId(hwnd)
        except Exception:
            return
        if wpid == pid:
            found.append(hwnd)

    for _ in range(tries):
        found.clear()
        win32gui.EnumWindows(cb, None)
        if found:
            return found[0]
        time.sleep(0.5)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--build', action='store_true', help='先构建前端与 Rust')
    ap.add_argument('--keep', action='store_true', help='验证后不结束进程')
    ap.add_argument('--exe', default='', help='指定可执行文件路径（验证便携版时用）')
    args = ap.parse_args()

    if args.build:
        run('npx vite build', 'vite build')
        run('cargo build --manifest-path src-tauri/Cargo.toml', 'cargo build')

    if args.exe:
        EXE_PATH = os.path.abspath(args.exe)
    else:
        EXE_PATH = EXE

    kill()
    time.sleep(1)


    if not os.path.exists(EXE_PATH):
        sys.exit('找不到可执行文件：%s' % EXE_PATH)

    proc = subprocess.Popen([EXE_PATH])
    print('pid =', proc.pid)

    hwnd = find_window(proc.pid)
    if not hwnd:
        kill()
        sys.exit('没有找到 RemindAI 窗口（进程可能崩了）')

    win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
    time.sleep(0.5)
    # SetForegroundWindow 会被系统拒绝，改 z-order 是可靠做法
    win32gui.SetWindowPos(hwnd, win32con.HWND_TOPMOST, 0, 0, 0, 0,
                          win32con.SWP_NOMOVE | win32con.SWP_NOSIZE | win32con.SWP_SHOWWINDOW)
    time.sleep(3.0)
    win32gui.SetWindowPos(hwnd, win32con.HWND_NOTOPMOST, 0, 0, 0, 0,
                          win32con.SWP_NOMOVE | win32con.SWP_NOSIZE)
    time.sleep(0.3)

    img = ImageGrab.grab(bbox=win32gui.GetWindowRect(hwnd))
    img.save(SHOT)

    sample = img.convert('RGB').resize((160, 100))
    unique = len(sample.getcolors(maxcolors=100000) or [])
    print('截图：%s  %s' % (SHOT, img.size))
    print('颜色多样性（160x100 采样）：%d' % unique)

    if not args.keep:
        kill()

    if unique < 12:
        print('结果：失败 —— 颜色极少，很可能显示的是错误页')
        sys.exit(1)
    if unique < 120:
        print('结果：可疑 —— 颜色偏少，请打开截图人工确认')
        sys.exit(2)

    print('结果：通过 —— 界面已渲染，打开截图可确认细节')


if __name__ == '__main__':
    main()
