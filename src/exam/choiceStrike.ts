/** 纯逻辑：选项排除切换与事务前校验（供答题条长按与 Shift+点击共用，也便于单测） */

export interface StrikeCheckInput {
  submitted: boolean;
  practice: boolean;
  chosen?: string;
  key: string;
}

/** 当前状态下是否允许对 key 切换排除状态（已交卷、练习模式已作答、或按在当前已选答案上均不允许） */
export function canToggleStrike({ submitted, practice, chosen, key }: StrikeCheckInput): boolean {
  if (submitted) return false;
  if (practice && !!chosen) return false;
  if (chosen === key) return false;
  return true;
}

/** 计算切换排除后的列表；若传 targetStruck 则按目标幂等设置 */
export function applyStrikeToggle(current: readonly string[] | undefined, key: string, targetStruck?: boolean): string[] {
  const list = new Set(current ?? []);
  const next = targetStruck ?? !list.has(key);
  if (next) list.add(key);
  else list.delete(key);
  return [...list];
}

/** 坐标点是否在元素矩形边界内（用于触屏隐式捕获期间判断滑出按钮） */
export function pointInBox(x: number, y: number, rect: { left: number; right: number; top: number; bottom: number }, pad = 2): boolean {
  return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
}
