"""把 release 构建打包成可直接运行的便携版。

为什么不是 NSIS 安装包：这台机器上 `node` 被 shim 成 DSH Desktop.exe，
Tauri CLI 用 process.execPath 拉起原生二进制时 argv 串了，打包器起不来。
便携版功能完全一致，只是没有安装向导和开始菜单项。
"""

import argparse
import json
import os
import shutil
import sys
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
REL = os.path.join(ROOT, 'src-tauri', 'target', 'release')
EXE = os.path.join(REL, 'remindai-v2.exe')
RES_SRC = os.path.join(ROOT, 'src-tauri', 'resources')
parser = argparse.ArgumentParser(description='打包 RemindAI Windows 便携版')
parser.add_argument('--out-dir', default=os.path.join(ROOT, 'release'))
OUT_DIR = os.path.abspath(parser.parse_args().out_dir)
with open(os.path.join(ROOT, 'src-tauri', 'tauri.conf.json'), encoding='utf-8') as f:
    VERSION = json.load(f)['version']
with open(os.path.join(ROOT, 'package.json'), encoding='utf-8') as f:
    if json.load(f)['version'] != VERSION:
        sys.exit('package.json 与 tauri.conf.json 的版本号不一致')

if not os.path.isfile(EXE):
    print('!! 找不到 release 可执行文件:', EXE)
    sys.exit(1)

print('exe: %s (%.1f MB)' % (EXE, os.path.getsize(EXE) / 1024 / 1024))

# 1. 资源必须放在 exe 同级的 resources/ 下，运行时按资源目录查找
res_dst = os.path.join(REL, 'resources')
shutil.copytree(RES_SRC, res_dst, dirs_exist_ok=True)
qd = os.path.join(res_dst, 'bin', 'qdrant.exe')
print('资源已就位:', os.path.isdir(res_dst), '| qdrant:', os.path.isfile(qd),
      '%.0f MB' % (os.path.getsize(qd) / 1024 / 1024) if os.path.isfile(qd) else '')

# 2. 组装便携目录
# Preserve local version checkpoints and unrelated files in an existing release.
os.makedirs(OUT_DIR, exist_ok=True)
shutil.copy2(EXE, os.path.join(OUT_DIR, 'RemindAI.exe'))
shutil.copytree(RES_SRC, os.path.join(OUT_DIR, 'resources'), dirs_exist_ok=True)

readme = f"""RemindAI V{VERSION} 便携版
====================

直接双击 RemindAI.exe 运行。

目录说明
  RemindAI.exe     主程序
  resources/bin/   内置可执行文件：qdrant（向量库）、rg（ripgrep 搜索）、rtk（输出压缩）

数据位置
  默认在 %APPDATA%\\com.remindai.v2\\
  可在「设置 → 数据 → 更改位置」里改到别处。

首次使用
  1. 「模型」页添加对话模型卡（OpenAI / Anthropic / Gemini 任选）
  2. 左侧导入一个工作目录
  3. 开始对话

扩展与更新
  在对话框中输入 /mcp-cti 或 /plugin-cti，后面写明需求，即可创建、测试并安装扩展。
  在「插件」页启用或停用插件。插件以当前用户权限运行，请仅使用可信代码。
  从旧版升级时先退出程序，将压缩包完整解压到新目录后运行，默认沿用原数据。
  /self-update 可选择兼容的本地 EXE，/self-rollback 可恢复上一次成功切换前的程序。
  这两条命令只切换程序文件，资源、数据和设置保持原样。

向量库
  「设置 → 向量库」里点启动。不启动也能用，只是记忆检索走 SQLite 会慢一些。
"""
with open(os.path.join(OUT_DIR, '使用说明.txt'), 'w', encoding='utf-8') as f:
    f.write(readme)

# 3. 打 zip
zip_path = os.path.join(OUT_DIR, f'RemindAI-V{VERSION}-portable.zip')
if os.path.exists(zip_path):
    os.remove(zip_path)
with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    # The supervisor, previous executable and staged builds must never ship in the ZIP.
    for filename in ('RemindAI.exe', '使用说明.txt'):
        z.write(os.path.join(OUT_DIR, filename), filename)
    for base, _dirs, files in os.walk(RES_SRC):
        for fn in files:
            full = os.path.join(base, fn)
            z.write(full, os.path.join('resources', os.path.relpath(full, RES_SRC)))

print('便携目录: %s' % OUT_DIR)
print('压缩包: %s (%.1f MB)' % (zip_path, os.path.getsize(zip_path) / 1024 / 1024))
