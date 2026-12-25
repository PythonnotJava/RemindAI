// 工作中指示器。
//
// 只回答一个问题：Agent 还在不在动、动了多久。
// 长任务里模型可能连续调十几次工具、几十秒不吐字，
// 没有这个控件用户会以为卡死了。

import { Loader2 } from 'lucide-react';
import { useT } from '@/ui/i18n';

export function ThinkingBar({ label: phase, seconds }: { label: string; seconds: number }) {
  const t = useT();

  const label =
    seconds < 60
      ? t('chat.thinkingSec', { n: seconds })
      : t('chat.thinkingMin', {
          m: Math.floor(seconds / 60),
          s: String(seconds % 60).padStart(2, '0'),
        });

  return (
    <div className="thinking-bar" aria-live="polite">
      <Loader2 size={13} className="spin" />
      <span>{phase}</span>
      <span className="thinking-time mono">{label}</span>
    </div>
  );
}
