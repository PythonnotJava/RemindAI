// 工作区树的折叠状态。
//
// 这里踩过一个坑：折叠状态是"用户手动设过就用他的，没设过就看它是不是当前工作区"。
// 而 `selectWorkspace` 会把 activeSessionId 置空，早先的 effect 又依赖了
// activeSessionId —— 于是"点一下折叠"这个动作自己把自己又展开了，
// 表现就是「展开之后怎么点都折叠不了」。所以判定逻辑单独放这里，并用单测钉住。

export type ExpandedMap = Record<string, boolean>;

/** 这个工作区现在是不是展开的 */
export function isOpen(map: ExpandedMap, id: string, activeId: string | null): boolean {
  const v = map[id];
  return v === undefined ? id === activeId : v;
}

/**
 * 翻转某个工作区的展开状态。
 *
 * 注意 base 用的是 isOpen 的结果而不是 `map[id]`：默认值来自"是不是当前工作区"，
 * 直接用 `!map[id]` 会把 undefined 当 false，第一次点击反而"折不起来"。
 */
export function toggle(map: ExpandedMap, id: string, activeId: string | null): ExpandedMap {
  return { ...map, [id]: !isOpen(map, id, activeId) };
}

/** 显式展开（点另一个工作区、导入新工作区时用） */
export function expand(map: ExpandedMap, id: string): ExpandedMap {
  return { ...map, [id]: true };
}

/**
 * 切工作区之后需要自动展开谁。
 *
 * 只有「活动工作区真的换了一个」才展开；同一个工作区被再次 select
 * （不论它内部把 activeSessionId 清成什么）都必须返回 null，
 * 否则用户刚折叠的树会被自己弹回来。
 */
export function autoExpandFor(
  prevActive: string | null,
  activeId: string | null,
): string | null {
  if (!activeId) return null;
  return prevActive === activeId ? null : activeId;
}
