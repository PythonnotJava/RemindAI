import { describe, expect, it } from 'vitest';
import { looksLikePendingIntent } from './loop';

// 这个判断决定了「要不要再推模型一把」。
// 误判成 true 会白花一轮 token；漏判就是用户看到的「干到一半不干了」。

describe('looksLikePendingIntent', () => {
  it('识别真实的预告句（用户实际遇到的）', () => {
    expect(
      looksLikePendingIntent(
        '渲染成功，零报错。现在验证截图不是黑屏，也就是统计像素分布。图片并非黑屏，约 60% 的像素有内容。现在查看实际成品。',
      ),
    ).toBe(true);
  });

  it('识别常见变体', () => {
    for (const t of [
      '好的，接下来我来生成文档。',
      '下一步我检查一下配置。',
      '马上运行测试。',
      '现在开始写代码。',
      '下面我来读取文件。',
    ]) {
      expect(looksLikePendingIntent(t), t).toBe(true);
    }
  });

  it('正常的收尾不算预告', () => {
    for (const t of [
      '已经完成，文件保存在 neural3d/index.html。',
      '做好了，你可以直接打开看。',
      '全部通过，没有报错。',
      '',
      '   ',
    ]) {
      expect(looksLikePendingIntent(t), t).toBe(false);
    }
  });

  it('回顾性的「现在去」不算预告（只看最后一句）', () => {
    expect(
      looksLikePendingIntent('刚才我决定现在去读取配置，读到了 12 项。任务已完成。'),
    ).toBe(false);
  });

  it('第三者的「现在」不误判', () => {
    expect(looksLikePendingIntent('脚本现在运行得很稳定，输出正常。')).toBe(false);
  });
});
