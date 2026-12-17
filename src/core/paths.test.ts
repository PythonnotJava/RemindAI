import { describe, expect, it } from 'vitest';
import { isLocalPath, resolveLocalImagePath, stripExtendedPrefix } from '@/core/paths';

const WS = '\\\\?\\C:\\Users\\20281\\Desktop\\reborn';

describe('图片路径解析', () => {
  it('绝对路径原样保留（去掉扩展前缀）', () => {
    expect(resolveLocalImagePath('C:\\work\\chart.png')).toBe('C:\\work\\chart.png');
    expect(resolveLocalImagePath('C:/work/chart.png')).toBe('C:/work/chart.png');
  });

  it('去掉 \\\\?\\ 前缀，否则 asset 协议解析不了', () => {
    expect(stripExtendedPrefix('\\\\?\\C:\\x\\y.png')).toBe('C:\\x\\y.png');
    expect(stripExtendedPrefix('C:\\x\\y.png')).toBe('C:\\x\\y.png');
  });

  it('相对路径按工作区根目录拼接（这是之前图片 404 的根因）', () => {
    expect(resolveLocalImagePath('chart.png', WS)).toBe(
      'C:\\Users\\20281\\Desktop\\reborn\\chart.png',
    );
    // 带 ./ 前缀也要处理
    expect(resolveLocalImagePath('./sub/a.png', WS)).toBe(
      'C:\\Users\\20281\\Desktop\\reborn\\sub\\a.png',
    );
    // 正斜杠的相对路径：统一成反斜杠
    expect(resolveLocalImagePath('sub/b.png', WS)).toBe(
      'C:\\Users\\20281\\Desktop\\reborn\\sub\\b.png',
    );
  });

  it('没有工作区时保持原样，不瞎拼', () => {
    expect(resolveLocalImagePath('chart.png', null)).toBe('chart.png');
    expect(resolveLocalImagePath('chart.png', '')).toBe('chart.png');
  });

  it('带协议的地址不动', () => {
    expect(resolveLocalImagePath('https://x/y.png', WS)).toBe('https://x/y.png');
    expect(resolveLocalImagePath('data:image/png;base64,AAA', WS)).toBe(
      'data:image/png;base64,AAA',
    );
    expect(resolveLocalImagePath('asset://localhost/x.png', WS)).toBe(
      'asset://localhost/x.png',
    );
  });

  it('file:// 前缀去掉后当绝对路径', () => {
    expect(resolveLocalImagePath('file:///C:/x/y.png')).toBe('C:/x/y.png');
  });

  // generate_image 落盘路径就靠这一条拼：工作区是 verbatim 路径，
  // 裸拼 `${dir}/name.png` 会让写盘报 os error 123（文件名、目录名或卷标语法不正确）
  it('画图落盘路径：verbatim 工作区 + .toolshell/images 拼出纯反斜杠且无前缀', () => {
    const out = resolveLocalImagePath('1750000000000-一只猫.png', `${WS}\\.toolshell\\images`);
    expect(out).toBe(
      'C:\\Users\\20281\\Desktop\\reborn\\.toolshell\\images\\1750000000000-一只猫.png',
    );
    expect(out).not.toContain('?');
    expect(out).not.toContain('/');
  });

  it('%20 还原成空格', () => {
    expect(resolveLocalImagePath('my%20chart.png', WS)).toBe(
      'C:\\Users\\20281\\Desktop\\reborn\\my chart.png',
    );
  });

  it('isLocalPath 只认盘符与 / 开头', () => {
    expect(isLocalPath('C:\\a.png')).toBe(true);
    expect(isLocalPath('/a.png')).toBe(true);
    expect(isLocalPath('a.png')).toBe(false);
    expect(isLocalPath('//host/a.png')).toBe(false);
  });
});
