// Live2D 表情预设。
//
// 这个模型没有 .exp3.json 预设表情，但参数是齐的：
//   ParamEyeLSmile / ParamEyeRSmile   笑眼
//   ParamBrowLForm / ParamBrowRForm   眉形
//   ParamMouthForm                    嘴形
//   ParamCheek                        脸红
//   ParamEyeLOpen / ParamEyeROpen     眼开闭
//
// 所以表情靠「参数组合」表达。下面的数值是**归一化 0~1**，
// 实际写入时按模型自己的 Min/Max 映射，避免越界造成诡异变形。

import type { Live2dControl } from '@/ui/components/live2dBridge';

export type EmotionName = 'neutral' | 'happy' | 'curious' | 'confused' | 'shy' | 'sleepy';

export interface EmotionPreset {
  name: EmotionName;
  /** 看板上的按钮文案 */
  label: string;
  /** 参数 / 归一化目标值 */
  params: Record<string, number>;
}

export const EMOTIONS: EmotionPreset[] = [
  {
    name: 'neutral',
    label: '平静',
    params: {
      ParamEyeLSmile: 0.5,
      ParamEyeRSmile: 0.5,
      ParamBrowLForm: 0.5,
      ParamBrowRForm: 0.5,
      ParamMouthForm: 0.5,
      ParamCheek: 0,
      ParamEyeLOpen: 1,
      ParamEyeROpen: 1,
    },
  },
  {
    name: 'happy',
    label: '开心',
    params: {
      ParamEyeLSmile: 1,
      ParamEyeRSmile: 1,
      ParamEyeLOpen: 1,
      ParamEyeROpen: 1,
      ParamBrowLForm: 0.75,
      ParamBrowRForm: 0.75,
      ParamMouthForm: 0.85,
      ParamCheek: 0.35,
      ParamMouthOpenY: 0.25,
    },
  },
  {
    name: 'curious',
    label: '好奇',
    params: {
      ParamEyeLSmile: 0.65,
      ParamEyeRSmile: 0.65,
      ParamBrowLForm: 0.85,
      ParamBrowRForm: 0.8,
      ParamMouthForm: 0.6,
      ParamEyeBallX: 0.35,
      ParamAngleZ: 0.65,
      ParamCheek: 0.15,
    },
  },
  {
    name: 'confused',
    label: '困惑',
    params: {
      ParamEyeLSmile: 0.3,
      ParamEyeRSmile: 0.3,
      ParamBrowLForm: 0.2,
      ParamBrowRForm: 0.75,
      ParamMouthForm: 0.25,
      ParamAngleZ: 0.4,
      ParamEyeBallX: 0.5,
      ParamCheek: 0,
    },
  },
  {
    name: 'shy',
    label: '害羞',
    params: {
      ParamEyeLSmile: 0.7,
      ParamEyeRSmile: 0.7,
      ParamBrowLForm: 0.3,
      ParamBrowRForm: 0.3,
      ParamMouthForm: 0.55,
      ParamCheek: 1,
      ParamEyeBallY: 0.3,
      ParamAngleZ: 0.45,
    },
  },
  {
    name: 'sleepy',
    label: '困了',
    params: {
      ParamEyeLOpen: 0.15,
      ParamEyeROpen: 0.15,
      ParamEyeLSmile: 0.4,
      ParamEyeRSmile: 0.4,
      ParamMouthForm: 0.4,
      ParamBrowLForm: 0.35,
      ParamBrowRForm: 0.35,
      ParamCheek: 0.1,
    },
  },
];

/**
 * 把预设写进模型。
 *
 * 归一化值按模型参数的真实 Min/Max 换算：直接写 1.0 对某些参数是正常的，
 * 对另一些可能越界到 −1..1 之外，造成夸张变形。
 */
export function applyEmotion(control: Live2dControl | null, name: EmotionName): boolean {
  if (!control) return false;
  const preset = EMOTIONS.find((e) => e.name === name);
  if (!preset) return false;

  let applied = 0;
  for (const [id, t] of Object.entries(preset.params)) {
    const range = control.paramRange(id);
    if (!range) continue;
    const value = range.min + (range.max - range.min) * clamp01(t);
    control.setParam(id, value);
    applied += 1;
  }
  return applied > 0;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}
