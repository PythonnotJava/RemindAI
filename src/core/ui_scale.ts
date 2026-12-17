// 界面缩放：字号（px）→ 缩放系数。
//
// 整套 CSS 都是 px，改根字号不起作用，所以用真正的页面缩放实现。
// 曲线是软的：14px = 100%，上到 22px 约 132%，
// 线性映射会拉到 157%，肉眼太大。

export function scaleOf(fontSize: number): number {
  const raw = 1 + (fontSize - 14) * 0.04;
  return Math.min(1.35, Math.max(0.88, Number(raw.toFixed(3))));
}
