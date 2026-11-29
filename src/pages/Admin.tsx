import { useEffect, useState, type FormEvent } from "react";
import { StickyTab } from "@/components/paper-ui";
import { Badge, Button, Card, PageHeader } from "@/components/ui";
import { withBase } from "@/lib/base";
import { resetAgentStatus } from "@/lib/agent";

type RegReq = { id: number; username: string; note: string; status: "pending" | "approved" | "rejected"; ip: string; created: number; reviewedAt?: number; rejectReason?: string };
type UserRow = { id: number; username: string; role: "admin" | "user"; status: "active" | "disabled"; created: number; lastLogin?: number; sessions: number; rows: number };
type AuditRow = { id: number; t: number; actorUid?: number; action: string; target: string; ip: string; detail: string };
type Overview = {
  requests: RegReq[];
  users: UserRow[];
  audits: AuditRow[];
  usage: { today: { calls: number; in: number; out: number }; week: { calls: number; in: number; out: number }; all: { calls: number; in: number; out: number } };
  config: { base_url: string; model: string; models: string[]; temperature?: number | null; api_key_set: boolean; api_key_tail: string };
};

async function api<T = Record<string, unknown>>(path: string, body?: unknown, method?: string): Promise<[number, T & { error?: string }]> {
  const r = await fetch(withBase(path), {
    method: method ?? (body ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", "X-Requested-With": "cetpath" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d = (await r.json().catch(() => ({}))) as T & { error?: string };
  return [r.status, d];
}

const fmtTime = (sec?: number | null) => (sec ? new Date(sec * 1000).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");
const field = "h-10 w-full rounded-[9px] bg-[var(--paper-50)] px-3 text-[14px] outline-none ring-1 ring-[var(--line-soft)] focus:ring-2 focus:ring-[var(--blue)]";

export function AdminPage() {
  const [data, setData] = useState<Overview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [newName, setNewName] = useState("");
  const [newPw, setNewPw] = useState("");
  const [newRole, setNewRole] = useState<"user" | "admin">("user");

  const [cfg, setCfg] = useState({ base_url: "", model: "", models: "", api_key: "", temperature: "" });

  const load = async () => {
    const [s, d] = await api<Overview>("/api/admin/overview");
    if (s !== 200) {
      setErr(d.error || `无法加载管理台（${s}）`);
      return;
    }
    setErr(null);
    setData(d);
    setCfg({
      base_url: d.config?.base_url || "",
      model: d.config?.model || "",
      models: (d.config?.models || []).join(", "),
      api_key: "",
      temperature: d.config?.temperature == null ? "" : String(d.config.temperature),
    });
  };

  useEffect(() => {
    void load();
  }, []);

  const act = async (fn: () => Promise<[number, { error?: string; ok?: boolean; reply?: string; ms?: number }]>, okText?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      const [s, d] = await fn();
      if (s === 200) {
        if (okText) setMsg({ ok: true, text: okText });
        await load();
      } else {
        setMsg({ ok: false, text: d.error || `操作失败（${s}）` });
      }
    } finally {
      setBusy(false);
    }
  };

  const createUser = async (e: FormEvent) => {
    e.preventDefault();
    if (newPw.length < 12) return setMsg({ ok: false, text: "密码至少需要 12 位" });
    await act(async () => {
      const res = await api("/api/admin/users/create", { username: newName.trim(), password: newPw, role: newRole });
      if (res[0] === 200) {
        setNewName("");
        setNewPw("");
      }
      return res;
    }, `已创建账号 ${newName.trim()}`);
  };

  const pending = (data?.requests || []).filter((r) => r.status === "pending");
  const history = (data?.requests || []).filter((r) => r.status !== "pending");

  return (
    <div className="max-w-4xl space-y-7">
      <PageHeader
        title="管理员控制台"
        desc="管理注册申请审批、成员账号状态与跨设备权限、AI 接口配置与审计记录（管理员操作需保持联网）。"
        actions={<Button onClick={() => void load()} loading={busy}>刷新数据</Button>}
      />

      {err && <Card className="p-5 text-[14px] text-[var(--red)]">{err}</Card>}
      {msg && <div className={`rounded-[10px] px-4 py-2.5 text-[13.5px] ${msg.ok ? "bg-[#f0fdf4] text-[#166534]" : "bg-[#fef2f2] text-[#991b1b]"}`}>{msg.text}</div>}

      {data && (
        <>
          <section>
            <h2 className="ml-4"><StickyTab>待审批注册申请（{pending.length}）</StickyTab></h2>
            <Card className="divide-y divide-[var(--line-soft)]">
              {pending.length === 0 ? (
                <div className="px-5 py-4 text-[13.5px] text-[var(--ink-500)]">当前没有等待审核的注册申请。</div>
              ) : (
                pending.map((r) => (
                  <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                    <div>
                      <div className="flex items-center gap-2 text-[15px] font-semibold">
                        <span>{r.username}</span>
                        <Badge tone="accent">待审核</Badge>
                      </div>
                      <div className="mt-1 text-[13px] text-[var(--ink-500)]">
                        {r.note ? `说明：${r.note} · ` : ""}提交于 {fmtTime(r.created)} · 来源 {r.ip || "未知"}
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void act(() => api("/api/admin/requests/approve", { id: r.id }), `已同意创建 ${r.username}`)}
                      >
                        同意创建
                      </Button>
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          const reason = prompt(`拒绝 ${r.username} 的申请（可选填写原因）：`) ?? "";
                          void act(() => api("/api/admin/requests/reject", { id: r.id, reason }), `已拒绝 ${r.username}`);
                        }}
                      >
                        拒绝
                      </Button>
                    </div>
                  </div>
                ))
              )}
              {history.length > 0 && (
                <details className="px-5 py-3 text-[13px]">
                  <summary className="cursor-pointer text-[var(--ink-500)]">最近已处理申请（{history.length}）</summary>
                  <div className="mt-2 space-y-1.5">
                    {history.slice(0, 20).map((r) => (
                      <div key={r.id} className="flex justify-between text-[var(--ink-700)]">
                        <span>{r.username} · {r.status === "approved" ? "已通过" : `已拒绝${r.rejectReason ? `（${r.rejectReason}）` : ""}`}</span>
                        <span className="text-[var(--ink-500)]">{fmtTime(r.reviewedAt)}</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </Card>
          </section>

          <section>
            <h2 className="ml-4"><StickyTab>正式成员与直接发号（{data.users.length}）</StickyTab></h2>
            <Card className="divide-y divide-[var(--line-soft)]">
              <form onSubmit={createUser} className="grid gap-2.5 px-5 py-4 sm:grid-cols-4">
                <input value={newName} onChange={(e) => setNewName(e.target.value)} required minLength={3} placeholder="新建用户名" className={field} />
                <input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} required minLength={12} placeholder="初始密码（≥12位）" className={field} />
                <select value={newRole} onChange={(e) => setNewRole(e.target.value === "admin" ? "admin" : "user")} className={field}>
                  <option value="user">普通学习者</option>
                  <option value="admin">管理员</option>
                </select>
                <Button type="submit" variant="primary" loading={busy}>直接创建</Button>
              </form>
              {data.users.map((u) => (
                <div key={u.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-[15px] font-medium">
                      <span>{u.username}</span>
                      <span className="font-mono text-[12px] text-[var(--ink-500)]">UID:{u.id}</span>
                      {u.role === "admin" && <Badge tone="primary">管理员</Badge>}
                      <Badge tone={u.status === "active" ? "success" : "danger"}>{u.status === "active" ? "正常" : "已停用"}</Badge>
                    </div>
                    <div className="mt-1 text-[12.5px] text-[var(--ink-500)]">
                      云端同步 {u.rows} 条 · 在线会话 {u.sessions} 个 · 最近登录 {fmtTime(u.lastLogin)}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void act(() => api("/api/admin/users/status", { uid: u.id, status: u.status === "active" ? "disabled" : "active" }), u.status === "active" ? `已停用 ${u.username}` : `已恢复 ${u.username}`)}
                    >
                      {u.status === "active" ? "停用" : "启用"}
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => void act(() => api("/api/admin/users/logout-all", { uid: u.id }), `已强制 ${u.username} 全部设备下线`)}
                    >
                      踢下线
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        const p = prompt(`为 ${u.username} 设置新密码（至少 12 位，设置后原设备将全部下线）：`);
                        if (!p) return;
                        void act(() => api("/api/admin/users/reset-password", { uid: u.id, password: p }), `已重置 ${u.username} 密码`);
                      }}
                    >
                      重设密码
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onClick={() => {
                        if (!confirm(`确认永久删除账号 ${u.username}（UID:${u.id}）及该账号云端同步记录？`)) return;
                        void act(() => api("/api/admin/users/delete", { uid: u.id }), `已删除 ${u.username}`);
                      }}
                    >
                      删除
                    </Button>
                  </div>
                </div>
              ))}
            </Card>
          </section>

          <section>
            <h2 className="ml-4"><StickyTab>服务器默认 AI 模型</StickyTab></h2>
            <Card className="space-y-3 px-5 py-4">
              <div className="text-[13px] text-[var(--ink-500)]">
                累计调用：今天 {data.usage.today.calls} 次 · 近 7 天 {data.usage.week.calls} 次 · 总计 {data.usage.all.calls} 次
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block space-y-1 text-[13px]">
                  <span className="text-[var(--ink-500)]">接口地址（到 /v1）</span>
                  <input value={cfg.base_url} onChange={(e) => setCfg({ ...cfg, base_url: e.target.value })} className={field} />
                </label>
                <label className="block space-y-1 text-[13px]">
                  <span className="text-[var(--ink-500)]">默认模型</span>
                  <input value={cfg.model} onChange={(e) => setCfg({ ...cfg, model: e.target.value })} className={field} />
                </label>
                <label className="block space-y-1 text-[13px]">
                  <span className="text-[var(--ink-500)]">可选模型（逗号隔开）</span>
                  <input value={cfg.models} onChange={(e) => setCfg({ ...cfg, models: e.target.value })} className={field} />
                </label>
                <label className="block space-y-1 text-[13px]">
                  <span className="text-[var(--ink-500)]">API Key</span>
                  <input type="password" value={cfg.api_key} onChange={(e) => setCfg({ ...cfg, api_key: e.target.value })} placeholder={data.config.api_key_set ? `已保存（…${data.config.api_key_tail}）` : "sk-..."} className={field} />
                </label>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => {
                    const t = cfg.temperature.trim();
                    void act(async () => {
                      const res = await api("/api/admin/config", {
                        base_url: cfg.base_url,
                        model: cfg.model,
                        models: cfg.models.split(/[,，\s]+/).filter(Boolean),
                        api_key: cfg.api_key,
                        temperature: t ? Number(t) : null,
                      }, "PUT");
                      if (res[0] === 200) resetAgentStatus();
                      return res;
                    }, "AI 模型配置已保存");
                  }}
                >
                  保存配置
                </Button>
                <Button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const [s, d] = await api<{ reply?: string; ms?: number }>("/api/admin/test", {});
                      if (s === 200) setMsg({ ok: true, text: `连通成功（${d.ms ?? 0} ms）：${d.reply ?? ""}` });
                      return [s, d];
                    })
                  }
                >
                  测试连接
                </Button>
              </div>
            </Card>
          </section>

          <section>
            <h2 className="ml-4"><StickyTab>安全审计记录（最近 {data.audits.length} 条）</StickyTab></h2>
            <Card className="max-h-72 overflow-auto p-4 font-mono text-[12px]">
              {data.audits.map((a) => (
                <div key={a.id} className="flex flex-wrap justify-between gap-2 border-b border-[var(--line-soft)] py-1.5 last:border-0">
                  <span>{fmtTime(a.t)} · <b>{a.action}</b> {a.target ? `-> ${a.target}` : ""} {a.detail ? `(${a.detail})` : ""}</span>
                  <span className="text-[var(--ink-500)]">actor={a.actorUid ?? "-"} · {a.ip}</span>
                </div>
              ))}
            </Card>
          </section>
        </>
      )}
    </div>
  );
}
