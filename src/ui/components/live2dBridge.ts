// Live2D 动作控制桥。
//
// 为什么用模块级单例而不是 props/context：
// 需要控制动作的地方有三处（桌宠点击、宠物页预览面板、将来的语音口型），
// 而模型实例只有一份、挂在浮动宠物里。用一个可空的控制对象最省事，
// 谁拿到谁用，画布没挂载时就是 null，调用方空值判断即可。

export interface Live2dControl {
  /** 播放某个动作组；返回是否真的播了 */
  playMotion: (group: string, index?: number) => Promise<boolean>;
  /** 当前模型声明的动作组名 */
  motionGroups: () => string[];
  /** 直接设参数值（用于表情/调试） */
  setParam: (id: string, value: number) => void;
  /** 模型是否有这个参数 */
  hasParam: (id: string) => boolean;
  /** 参数取值范围（写表情时用来归一化，避免越界） */
  paramRange: (id: string) => { min: number; max: number } | null;
}

export const live2dBridge: { current: Live2dControl | null } = { current: null };
