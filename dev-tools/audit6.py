import io, os, re

def walk():
    for dp, dn, fs in os.walk('src'):
        for f in fs:
            if f.endswith(('.ts','.tsx')):
                yield os.path.join(dp, f).replace('\\','/')

print('== 只弹 toast 就结束的按钮/开关 ==')
pat = re.compile(r'onClick=\{\(\)\s*=>\s*(?:\{\s*)?toast\(', re.S)
for p in walk():
    s = io.open(p, encoding='utf-8', errors='replace').read()
    for m in pat.finditer(s):
        line = s[:m.start()].count('\n') + 1
        snippet = s[m.start():m.start()+120].replace('\n',' ')
        print('   %s:%d  %s' % (p, line, snippet[:100]))

print()
print('== 注释里承认没做的（中文） ==')
pat2 = re.compile(r'(先不做|以后再做|暂不实现|没有实现|尚未实现|没接|未接|假的|假数据|硬编码示例|mock)', re.I)
for p in walk():
    s = io.open(p, encoding='utf-8', errors='replace').read()
    for i, line in enumerate(s.split('\n'), 1):
        t = line.strip()
        if pat2.search(t) and (t.startswith('//') or t.startswith('*') or '/*' in t):
            print('   %s:%d  %s' % (p, i, t[:100]))
