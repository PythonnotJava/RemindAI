"""测试用隔离数据根。

背景：之前我在每轮构建前用 glob('*.json') 清 `%APPDATA%\\com.remindai.v2`，
把用户真实导入的模型卡、会话、设置一起删了。这是错的。

规则（以后必须遵守）：
  · 永远不要删除或覆盖真实数据根里的任何文件
  · 测试数据一律写到隔离目录，靠 data-root.txt 指针切换

用法：
  python scripts/test_env.py on      # 切到隔离目录（不动真实数据）
  python scripts/test_env.py off     # 切回默认（删掉指针文件）
  python scripts/test_env.py status  # 看当前指向哪儿
"""

import os
import shutil
import sys

APP_ID = 'com.remindai.v2'
CONFIG_DIR = os.path.join(os.environ['APPDATA'], APP_ID)
POINTER = os.path.join(CONFIG_DIR, 'data-root.txt')
TEST_ROOT = os.path.join(os.environ['TEMP'], 'remindai-test-data')

# 真实数据根的判定：默认就是配置目录本身
REAL_ROOT = CONFIG_DIR


def read_pointer() -> str:
    try:
        with open(POINTER, encoding='utf-8') as f:
            return f.read().strip()
    except FileNotFoundError:
        return ''


def status() -> None:
    p = read_pointer()
    print('指针文件:', POINTER, '(存在)' if os.path.exists(POINTER) else '(不存在)')
    print('当前数据根:', p if p else REAL_ROOT + '  <- 默认（真实数据）')
    print('隔离目录:', TEST_ROOT, '(存在)' if os.path.isdir(TEST_ROOT) else '(不存在)')


def turn_on() -> None:
    os.makedirs(CONFIG_DIR, exist_ok=True)
    os.makedirs(TEST_ROOT, exist_ok=True)
    with open(POINTER, 'w', encoding='utf-8', newline='\n') as f:
        f.write(TEST_ROOT)
    print('已切到隔离目录:', TEST_ROOT)
    print('真实数据', REAL_ROOT, '不会被读写')


def turn_off() -> None:
    if os.path.exists(POINTER):
        os.remove(POINTER)
        print('已删除指针，恢复默认数据根:', REAL_ROOT)
    else:
        print('指针本来就不存在，无需恢复')

    # 只清隔离目录，绝不碰真实数据根
    if os.path.isdir(TEST_ROOT):
        shutil.rmtree(TEST_ROOT, ignore_errors=True)
        print('已清理隔离目录:', TEST_ROOT)


def guard() -> None:
    """任何清理动作前调用：确认当前指向的是隔离目录。"""
    p = read_pointer()
    if not p or os.path.normcase(p) != os.path.normcase(TEST_ROOT):
        raise SystemExit(
            '拒绝执行：当前数据根不是隔离目录。\n'
            '  指针: %r\n  期望: %r\n'
            '先运行 `python scripts/test_env.py on`。' % (p, TEST_ROOT)
        )


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'status'
    if cmd == 'on':
        turn_on()
    elif cmd == 'off':
        turn_off()
    elif cmd == 'guard':
        guard()
        print('OK：当前指向隔离目录')
    else:
        status()
