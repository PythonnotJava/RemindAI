import io, os, re
SRC = 'src'
def walk():
    for dp, dn, fs in os.walk(SRC):
        for f in fs:
            if f.endswith(('.ts','.tsx')):
                yield os.path.join(dp, f)

# 1) 可疑的"暂不支持"类提示
pat = re.compile(r'(暂不支持|开发中|敬请期待|暂未开放|coming soon|暂不可用|尚未实现|not yet|TODO:)', re.I)
print('== 可疑提示文案 ==')
n = 0
for p in walk():
    s = io.open(p, encoding='utf-8', errors='replace').read()
    for i, line in enumerate(s.split('\n'), 1):
        if pat.search(line):
            print('   %s:%d  %s' % (p.replace('\\','/'), i, line.strip()[:100]))
            n += 1
if n == 0: print('   （无）')

# 2) 前端 invoke 的命令集合 vs Rust 里注册的命令
api = io.open('src/ui/api.ts', encoding='utf-8').read()
called = set(re.findall(r"call<[^>]*>\(\s*'([a-z_0-9]+)'", api))
called |= set(re.findall(r"call<[^>]*>\(\s*\"([a-z_0-9]+)\"", api))
# 其它文件里直接 call('x') 的
for p in walk():
    s = io.open(p, encoding='utf-8', errors='replace').read()
    called |= set(re.findall(r"call<[^>]*>\(\s*'([a-z_0-9]+)'", s))

lib = io.open('src-tauri/src/lib.rs', encoding='utf-8').read()
i = lib.find('invoke_handler')
seg = lib[i:i+6000]
registered = set(re.findall(r'\b([a-z_0-9]+),', seg))
# 加上别的模块里 #[tauri::command] 并注册的
for extra in ('bins','qdrant','builtin_skills','commands_memory','commands_session','commands_online','commands_system','tray','workspace'):
    for f in ('src-tauri/src/%s.rs' % extra,):
        if os.path.exists(f):
            s2 = io.open(f, encoding='utf-8').read()
            registered |= set(re.findall(r'pub fn ([a-z_0-9]+)\(', s2))

rust_cmds = set()
for dp, dn, fs in os.walk('src-tauri/src'):
    for f in fs:
        if f.endswith('.rs'):
            s2 = io.open(os.path.join(dp,f), encoding='utf-8', errors='replace').read()
            for m in re.finditer(r'#\[tauri::command\][\s\S]{0,200}?fn ([a-z_0-9]+)\(', s2):
                rust_cmds.add(m.group(1))

print()
print('== Rust 命令数:', len(rust_cmds), ' 前端调用到的:', len(called & rust_cmds))
unused = sorted(rust_cmds - called)
print('== Rust 定义了但前端没调用的命令（%d）==' % len(unused))
for u in unused:
    print('   ', u)
