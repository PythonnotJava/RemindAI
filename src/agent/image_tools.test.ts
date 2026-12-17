import { describe, expect, it, vi } from 'vitest';

// 这个模块间接引到 Tauri 的 invoke（ui/api），Node 下用不到，挡掉即可
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => undefined }));

const { imageTargetPath } = await import('./image_tools');

/** 真实工作区路径长这样（canonicalize 的 verbatim 形式） */
const WS = '\\\\?\\C:\\Users\\me\\LogoD';

describe('generate_image 落盘路径', () => {
  it('不填 path：直接落在工作区根目录', () => {
    const p = imageTargetPath({ workspacePath: WS, baseName: '1700000000000-一只猫', ext: 'png' });
    expect(p).toBe('C:\\Users\\me\\LogoD\\1700000000000-一只猫.png');
    // 不再藏进 .toolshell
    expect(p).not.toContain('.toolshell');
    // 不带 \\?\ 前缀、不带正斜杠（否则写盘报 os error 123 / asset 协议打不开）
    expect(p).not.toContain('?');
    expect(p).not.toContain('/');
  });

  it('path 给目录：放进去并自动命名', () => {
    expect(
      imageTargetPath({ workspacePath: WS, requested: 'assets/img', baseName: 'a', ext: 'png' }),
    ).toBe('C:\\Users\\me\\LogoD\\assets\\img\\a.png');
    // 结尾分隔符也当目录
    expect(
      imageTargetPath({ workspacePath: WS, requested: 'assets/', baseName: 'a', ext: 'png' }),
    ).toBe('C:\\Users\\me\\LogoD\\assets\\a.png');
  });

  it('path 给文件名：就用这个名', () => {
    expect(
      imageTargetPath({ workspacePath: WS, requested: 'assets/cat.png', baseName: 'a', ext: 'png' }),
    ).toBe('C:\\Users\\me\\LogoD\\assets\\cat.png');
    expect(
      imageTargetPath({ workspacePath: WS, requested: 'cover.jpeg', baseName: 'a', ext: 'png' }),
    ).toBe('C:\\Users\\me\\LogoD\\cover.jpeg');
  });

  it('拒绝写出工作区（save_base64_file 自己不校验边界）', () => {
    expect(() =>
      imageTargetPath({ workspacePath: WS, requested: '../evil.png', baseName: 'a', ext: 'png' }),
    ).toThrow(/\.\./);
    expect(() =>
      imageTargetPath({ workspacePath: WS, requested: 'a/../../evil.png', baseName: 'a', ext: 'png' }),
    ).toThrow(/\.\./);
    expect(() =>
      imageTargetPath({ workspacePath: WS, requested: 'C:\\Windows\\evil.png', baseName: 'a', ext: 'png' }),
    ).toThrow(/相对路径/);
    expect(() =>
      imageTargetPath({ workspacePath: WS, requested: '\\\\srv\\share\\evil.png', baseName: 'a', ext: 'png' }),
    ).toThrow(/相对路径/);
  });

  it('leading slash 当成工作区内的相对路径，不会跳到盘符根', () => {
    expect(
      imageTargetPath({ workspacePath: WS, requested: '/img/a.png', baseName: 'b', ext: 'png' }),
    ).toBe('C:\\Users\\me\\LogoD\\img\\a.png');
  });
});
