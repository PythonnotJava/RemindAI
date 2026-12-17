import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { allKeys } from './i18n';

/**
 * 静态扫描：源码里每一处 t('xxx') 的键都必须在字典里存在。
 *
 * 为什么要这个测试：t() 对未知键返回键名本身，界面上会直接显示
 * "settings.pandocHint" 这种字样。TypeScript 无法检查字符串参数，
 * 所以只能靠扫描兜住。
 */
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      walk(p, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name)) {
      out.push(p);
    }
  }
  return out;
}

/** 从源码里抽出所有 t('...') / tr('...') 的字面量键 */
function extractKeys(src: string): string[] {
  const keys: string[] = [];
  const re = /\b(?:t|tr)\(\s*'([a-zA-Z][a-zA-Z0-9_.]*)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const k = m[1];
    if (k) keys.push(k);
  }
  return keys;
}

describe('i18n 键的使用与定义一致', () => {
  const root = join(__dirname, '..');
  const files = walk(root);
  const defs = new Set(allKeys());

  it('源码里引用的每个键都已定义', () => {
    const missing: Array<{ key: string; where: string }> = [];
    for (const f of files) {
      if (f.includes('i18n')) continue; // 字典自己与 hook 本身
      const src = readFileSync(f, 'utf-8');
      for (const k of extractKeys(src)) {
        if (!defs.has(k)) {
          missing.push({ key: k, where: relative(root, f) });
        }
      }
    }
    expect(missing, `未定义的键：\n${missing.map((m) => `${m.key} @ ${m.where}`).join('\n')}`).toEqual(
      [],
    );
  });

  it('扫描到的键数量足够多（确认扫描器在工作）', () => {
    let total = 0;
    for (const f of files) {
      if (f.includes('i18n')) continue;
      total += extractKeys(readFileSync(f, 'utf-8')).length;
    }
    expect(total).toBeGreaterThan(80);
  });
});
