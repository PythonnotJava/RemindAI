"""把 release 构建打包成可直接运行的便携版。

为什么不是 NSIS 安装包：这台机器上 `node` 被 shim 成 DSH Desktop.exe，
Tauri CLI 用 process.execPath 拉起原生二进制时 argv 串了，打包器起不来。
便携版功能完全一致，只是没有安装向导和开始菜单项。
"""

import os
import shutil
import subprocess
import sys
import zipfile

ROOT = os.path.dirname(os.path.abspath(__file__))
REL = os.path.join(ROOT, 'src-tauri', 'target', 'release')
EXE = os.path.join(REL, 'remindai-v2.exe')
RES_SRC = os.path.join(ROOT, 'src-tauri', 'resources')
OUT_DIR = os.path.join(ROOT, 'release')

if not os.path.isfile(EXE):
    print('!! 找不到 release 可执行文件:', EXE)
    sys.exit(1)

print('exe: %s (%.1f MB)' % (EXE, os.path.getsize(EXE) / 1024 / 1024))

# 1. 资源必须放在 exe 同级的 resources/ 下，运行时按资源目录查找
res_dst = os.path.join(REL, 'resources')
if os.path.isdir(res_dst):
    shutil.rmtree(res_dst)
shutil.copytree(RES_SRC, res_dst)
qd = os.path.join(res_dst, 'bin', 'qdrant.exe')
print('资源已就位:', os.path.isdir(res_dst), '| qdrant:', os.path.isfile(qd),
      '%.0f MB' % (os.path.getsize(qd) / 1024 / 1024) if os.path.isfile(qd) else '')

# 2. 组装便携目录
if os.path.isdir(OUT_DIR):
    shutil.rmtree(OUT_DIR)
os.makedirs(OUT_DIR)
shutil.copy2(EXE, os.path.join(OUT_DIR, 'RemindAI.exe'))
shutil.copytree(res_dst, os.path.join(OUT_DIR, 'resources'))

readme = """RemindAI V2.0.1 便携版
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

画图
  「模型」页最下方「画图模型」里添加，然后在输入区的画图 chip 里选用。

向量库
  「设置 → 向量库」里点启动。不启动也能用，只是记忆检索走 SQLite 会慢一些。
"""
with open(os.path.join(OUT_DIR, '使用说明.txt'), 'w', encoding='utf-8') as f:
    f.write(readme)

# 3. 打 zip
zip_path = os.path.join(OUT_DIR, 'RemindAI-V2.0.1-portable.zip')
if os.path.exists(zip_path):
    os.remove(zip_path)
with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for base, _dirs, files in os.walk(OUT_DIR):
        for fn in files:
            full = os.path.join(base, fn)
            arc = os.path.relpath(full, OUT_DIR)
            z.write(full, arc)

print('便携目录: %s' % OUT_DIR)
print('压缩包: %s (%.1f MB)' % (zip_path, os.path.getsize(zip_path) / 1024 / 1024))
