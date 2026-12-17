// 画图工具。
//
// 设计取舍：工具只负责「生成 + 落盘 + 返回路径」，
// 不负责把图片塞进上下文 —— 图片对模型没用，只会白白吃 token。
// 返回 markdown 图片语法，前端 Markdown 渲染器认得本地路径。

import type { ToolPlugin } from '@/core/types';
import { call } from '@/ui/api';
import { generateImage, extOf, type ImageCard, type ReferenceImage } from '@/image/gen';
import { outputPathIn } from '@/core/paths';
import { modelImageFromPath } from '@/core/model_image';

export interface ImageToolDeps {
  card: ImageCard;
  /**
   * 工作区根目录。
   *
   * 图片默认就落在这里 —— 用户的直觉是「我的工作目录里应该多出一张图」，
   * 而不是去 `<工作区>/.toolshell/images` 里翻（那个目录还是 fs_list 隐藏的）。
   */
  workspacePath: string;
  signal?: AbortSignal;
}

/** 把提示词里不能做文件名的字符换掉 */
function safeName(prompt: string): string {
  const base = prompt
    .replace(/[\\/:*?"<>|\n\r]/g, ' ')
    .trim()
    .slice(0, 40)
    .replace(/\s+/g, '-');
  return base || 'image';
}

/**
 * 算出图片落盘的绝对路径。
 *
 * 语义：
 * - `requested` 不填 → 工作区根目录 + 自动文件名（默认行为）
 * - `requested` 是目录（不带扩展名，或以分隔符结尾）→ 放进该目录，文件名自动生成
 * - `requested` 带扩展名 → 当文件名，覆盖同名文件
 *
 * 两件必须做的事：
 * 1. **不许写工作区外**。`save_base64_file` 是内部命令、不做边界校验，
 *    模型给的路径要在这里挡住（`..`、盘符路径、UNC）。
 * 2. **分隔符与 `\\?\` 前缀归一**，否则 verbatim 工作区路径 + `/` 会报 os error 123。
 */
export function imageTargetPath(o: {
  workspacePath: string;
  requested?: string;
  /** 自动文件名（不含扩展名） */
  baseName: string;
  ext: string;
}): string {
  return outputPathIn(o);
}

export function createImageTool(deps: ImageToolDeps): ToolPlugin {
  return {
    id: 'builtin.image.generate',
    requiresApproval: false,
    definition: {
      name: 'generate_image',
      description:
        '用专业绘图模型生成**写实 / 插画 / 创意**类图片并保存到工作区。' +
        '纯文字描述 → 文生图；要基于已有图片改 → 传 reference_image 走图生图。返回保存路径。' +
        '默认存到工作区根目录，文件名按提示词自动生成；要放到子目录或指定文件名，用 path。\n' +
        '禁止用于数据图表（柱状/折线/饼/雷达/散点等）—— 绘图模型不会算刻度与数值，出来的图数据是错的。' +
        '图表请用 run_python + matplotlib 生成 PNG 再引用。流程图/架构图请写 Mermaid 或 SVG。',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: '图片描述。写清主体、风格、构图、光线；越具体效果越好。',
          },
          size: {
            type: 'string',
            description: '尺寸，如 1024x1024 / 1792x1024 / 1024x1792。不填用模型卡默认值。',
          },
          path: {
            type: 'string',
            description:
              '保存位置（相对工作区根目录，可选）。给目录如 assets/img 就放进去并自动命名；' +
              '给文件名如 assets/cat.png 就用这个名。不填 = 工作区根目录。不允许写工作区外的路径。',
          },
          reference_image: {
            type: 'string',
            description:
              '图生图时必填：参考图的本地路径（用户消息附件里的 path、或之前生成图片的 saved 路径）。' +
              '不填则是纯文生图。',
          },
        },
        required: ['prompt'],
      },
    },
    async execute(args) {
      const prompt = String(args.prompt ?? '').trim();
      if (!prompt) {
        return { ok: false, content: JSON.stringify({ error: 'prompt 不能为空' }) };
      }

      try {
        // 图生图：把参考图读成 data URI 一起送过去
        let reference: ReferenceImage | undefined;
        const refPath = typeof args.reference_image === 'string' ? args.reference_image.trim() : '';
        if (refPath) {
          try {
            const dataUri = await call<string>('read_image_base64', { path: refPath });
            const mime = /^data:([^;]+)/.exec(dataUri)?.[1] ?? 'image/png';
            reference = { data: dataUri, mime };
          } catch (e) {
            return {
              ok: false,
              content: JSON.stringify({
                error: 'REFERENCE_READ_FAILED',
                message: `读不到参考图：${e instanceof Error ? e.message : String(e)}`,
              }),
            };
          }
        }

        const out = await generateImage(deps.card, prompt, {
          size: typeof args.size === 'string' ? args.size : undefined,
          reference,
          signal: deps.signal,
        });

        const stamp = Date.now();
        // 并发画多张时同一毫秒会撞名（提示词相同就更必撞），
        // 加一小段随机后缀，保证每张图各自落一个文件。
        const nonce = Math.random().toString(36).slice(2, 6);
        // 落盘路径统一交给 imageTargetPath：它负责「默认进工作区根目录」「挡住越界路径」
        // 以及「分隔符/\\?\ 前缀归一」（裸拼 `${dir}/${name}` 会报 os error 123）
        const path = imageTargetPath({
          workspacePath: deps.workspacePath,
          requested: typeof args.path === 'string' ? args.path : undefined,
          baseName: `${stamp}-${nonce}-${safeName(prompt)}`,
          ext: extOf(out.mime),
        });
        const bytes = await call<number>('save_base64_file', {
          data: out.base64,
          outPath: path,
        });
        // 模型支持图片时，把画出来的图也塞进上下文（"看看自己画得对不对"）
        const view = await modelImageFromPath(path);

        return {
          ok: true,
          content: JSON.stringify({
            saved: path,
            bytes,
            model: deps.card.modelId,
            prompt,
            mode: reference ? 'image-to-image' : 'text-to-image',
            // 有些网关会改写提示词，告诉用户实际画的是什么
            ...(out.revisedPrompt && out.revisedPrompt !== prompt
              ? { revisedPrompt: out.revisedPrompt }
              : {}),
          }),
          ...(view ? { images: [view] } : {}),
        };
      } catch (e) {
        return {
          ok: false,
          content: JSON.stringify({
            error: 'IMAGE_GEN_FAILED',
            message: e instanceof Error ? e.message : String(e),
          }),
        };
      }
    },
  };
}
