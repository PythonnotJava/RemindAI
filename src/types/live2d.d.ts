// Live2D 相关模块缺类型声明，这里补上。
// 这些包都是运行时才 import 的，类型精度不影响功能。

declare module 'live2dcubismcore/live2dcubismcore.min.js';

declare module 'pixi-live2d-display/cubism4' {
  import type { Container } from 'pixi.js';
  export const Live2DModel: {
    from: (source: string | string[] | File[], options?: Record<string, unknown>) => Promise<
      Container & {
        internalModel: unknown;
        motion: (group: string, index?: number) => Promise<unknown>;
        scale: { set: (v: number) => void };
        x: number;
        y: number;
        getLocalBounds: () => { width: number; height: number };
        destroy: () => void;
      }
    >;
  };
}
