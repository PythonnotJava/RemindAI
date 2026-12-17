// 画图真实联调。
//
// 只在设了环境变量时跑，默认跳过，不会在 CI 里假失败：
//   IMG_BASE_URL=https://... IMG_API_KEY=... IMG_MODEL=... pnpm test
//
// 它验证的是我这个客户端（URL 拼接、鉴权头、响应解析）对不对，
// 而不是网关本身好不好用。

import { describe, expect, it } from 'vitest';
import { generateImage, openaiUrl, type ImageCard } from './gen';

const BASE = process.env.IMG_BASE_URL ?? '';
const KEY = process.env.IMG_API_KEY ?? '';
const MODEL = process.env.IMG_MODEL ?? '';
const LIVE = Boolean(BASE && KEY && MODEL);

describe.skipIf(!LIVE)('画图真实联调', () => {
  const card: ImageCard = {
    id: 'live',
    name: 'live',
    protocol: 'openai',
    baseUrl: BASE,
    apiKey: KEY,
    modelId: MODEL,
    size: '1024x1024',
  };

  it('URL 拼接正确', () => {
    expect(openaiUrl(BASE)).toMatch(/\/v1\/images\/generations$/);
  });

  it(
    '能生成一张真实图片',
    async () => {
      const out = await generateImage(card, 'a single red apple on a plain white table');
      expect(out.base64.length).toBeGreaterThan(10_000);

      // 解出来必须是合法 PNG（89 50 4E 47）
      const buf = Buffer.from(out.base64, 'base64');
      expect(buf.length).toBeGreaterThan(10_000);
      expect(buf[0]).toBe(0x89);
      expect(buf[1]).toBe(0x50);
      expect(buf[2]).toBe(0x4e);
      expect(buf[3]).toBe(0x47);
    },
    300_000,
  );

  it(
    '尺寸参数被遵守',
    async () => {
      const out = await generateImage(card, 'a wide banner of rolling hills', {
        size: '1792x1024',
      });
      const buf = Buffer.from(out.base64, 'base64');
      // PNG 的 IHDR 宽高在第 16..24 字节
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      expect([width, height]).toEqual([1792, 1024]);
    },
    300_000,
  );
  it(
    '图生图：带参考图走 images/edits',
    async () => {
      // 一张 8x8 的纯色 PNG，够小，只用来验证 multipart 通路
      const tinyPng =
        'data:image/png;base64,' +
        'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX///+/v7+jQ3Y5AAAADklEQVQI12P4AIX8EAgALgAD/aNpbtEAAAAASUVORK5CYII=';

      const out = await generateImage(card, 'turn this into a watercolor painting of a cat', {
        reference: { data: tinyPng, mime: 'image/png' },
      });

      const buf = Buffer.from(out.base64, 'base64');
      expect(buf.length).toBeGreaterThan(10_000);
      expect(buf[0]).toBe(0x89);
      expect(buf[1]).toBe(0x50);
    },
    300_000,
  );
});
