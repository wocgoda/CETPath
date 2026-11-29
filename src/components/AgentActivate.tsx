import { useState } from "react";
import { LockKey } from "@phosphor-icons/react";
import { resetAgentStatus } from "@/lib/agent";

/** 会话失效或尚未登录时的助教提示 */
export function AgentActivate() {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 py-10 text-center">
      <LockKey className="size-7 text-[var(--blue)]" weight="duotone" />
      <p className="text-[15px] font-semibold">请先登录后使用 AI 助教</p>
      <p className="text-[13px] leading-[20px] text-[var(--ink-500)]">
        AI 助教已与个人账号绑定；登录状态失效或处于离线模式时不可调用服务器模型。
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          resetAgentStatus();
          setTimeout(() => setBusy(false), 600);
        }}
        className="rounded-[9px] bg-[var(--blue)] px-4 py-2 text-[14px] font-medium text-white disabled:opacity-50"
      >
        重新校验状态
      </button>
    </div>
  );
}
