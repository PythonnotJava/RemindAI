/** 消息分页的纯逻辑，便于单测。 */

export interface Paged<T> {
  /** 当前应渲染的条目 */
  visible: T[];
  /** 尚未渲染的条数 */
  hidden: number;
}

/**
 * 取末尾 windowSize 条。
 *
 * 用「取末尾」而不是「从 0 开始的分页」：对话永远关心最新内容，
 * 首次进来必须停在底部，滚动往下翻才逐步揭示历史。
 */
export function pageTail<T>(items: T[], windowSize: number): Paged<T> {
  const size = Math.max(1, Math.floor(windowSize));
  if (items.length <= size) {
    return { visible: items, hidden: 0 };
  }
  return { visible: items.slice(-size), hidden: items.length - size };
}

/** 加载更早时的新窗口大小（直接加一页） */
export function growWindow(current: number, page: number): number {
  return Math.max(1, current) + Math.max(1, page);
}
