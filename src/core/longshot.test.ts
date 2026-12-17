import { describe, expect, it, vi } from 'vitest';

// longshot 引到 Tauri 插件与 ipc；这里只测错误描述的纯函数，挡掉即可
vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: async () => null,
  open: async () => null,
}));
vi.mock('@/ui/api', () => ({ call: async () => 0 }));

const { describeCaptureError, assetUrlToPath } = await import('./longshot');

describe('长截图错误描述', () => {
  it('普通 Error 直接取 message', () => {
    expect(describeCaptureError(new Error('boom'))).toBe('boom');
  });

  it('html-to-image 抛的 Event 不再变成 "[object Event]"', () => {
    const e = new Event('error');
    const text = describeCaptureError(e);
    expect(text).not.toContain('[object Event]');
    expect(text).toContain('error');
    expect(text).toContain('渲染图加载失败');
  });

  it('带目标节点的 Event 会把标签和地址带出来', () => {
    const e = new Event('error');
    Object.defineProperty(e, 'target', {
      value: { tagName: 'IMG', src: 'data:image/svg+xml;charset=utf-8,%3Csvg...' },
    });
    const text = describeCaptureError(e);
    expect(text).toContain('IMG');
    expect(text).toContain('data:image/svg+xml');
  });

  it('类 Error 的普通对象取 message，其它退回 String', () => {
    expect(describeCaptureError({ message: '坏了' })).toBe('坏了');
    expect(describeCaptureError('字符串错误')).toBe('字符串错误');
    expect(describeCaptureError(42)).toBe('42');
  });
});

describe('asset 协议 URL 还原成本地路径', () => {
  const p = 'C:\\Users\\x\\Desktop\\LogoD\\assets\\技能图表 1.png';

  it('http(s)://asset.localhost/<encodeURIComponent(路径)> → 原路径', () => {
    expect(assetUrlToPath('http://asset.localhost/' + encodeURIComponent(p))).toBe(p);
    expect(assetUrlToPath('https://asset.localhost/' + encodeURIComponent(p))).toBe(p);
    expect(assetUrlToPath('asset://localhost/' + encodeURIComponent(p))).toBe(p);
  });

  it('不是 asset 协议的地址返回 null（data:/普通 http 不走这条路）', () => {
    expect(assetUrlToPath('data:image/png;base64,AAAA')).toBeNull();
    expect(assetUrlToPath('https://example.com/a.png')).toBeNull();
    expect(assetUrlToPath('')).toBeNull();
  });
});
