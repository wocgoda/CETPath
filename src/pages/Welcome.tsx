import { useState, type FormEvent } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";
import { LogoMark } from "@/components/Logo";
import { applyAccount, loginAccount, useMe } from "@/lib/auth";
import { withBase } from "@/lib/base";
import { IS_PREVIEW } from "@/lib/preview";
import { cn } from "@/lib/utils";

const options = ["A", "B", "C", "D"];

function StudyPass({ password }: { password: string }) {
  const filled = Math.min(password.length, 12);

  return (
    <section className="welcome-pass paper-stack" aria-label="密码长度示意卡">
      <div className="welcome-pass-topline" />
      <header className="welcome-pass-heading">
        <div>
          <div className="welcome-pass-kicker"><span>STUDY DESK · 01</span><span className="welcome-track">CET · 学习记录</span></div>
          <p>英语之道 · 学习账号</p>
        </div>
          <div className="welcome-sync"><i /> 账号隔离</div>
      </header>
      <div className="welcome-pass-account">
        <div>
          <span className="welcome-micro-label">PASSWORD CHECK</span>
          <strong>{password ? "输入中的密码" : "一张为学习准备的答题卡"}</strong>
        </div>
        <span className="welcome-pass-limit">MIN. 12 CHAR</span>
      </div>
      <div className="welcome-pass-grid-wrap">
        <div className="welcome-pass-grid-label">
          <span><i />密码长度示意</span>
          <span className="welcome-pass-count">{filled} / 12</span>
        </div>
        <div className="welcome-pass-grid" aria-label={`已输入 ${filled} 位，最低要求 12 位`}>
          {Array.from({ length: 12 }, (_, index) => (
            <div className="welcome-pass-column" key={index}>
              <span className="welcome-pass-number">{String(index + 1).padStart(2, "0")}</span>
              {options.map((option, row) => (
                <span className={cn("welcome-bubble", filled > index && index % options.length === row && "is-filled")} key={option}>{option}</span>
              ))}
            </div>
          ))}
        </div>
        <p className="welcome-pass-caption">密码至少 12 位 · 填涂仅作长度预览</p>
      </div>
    </section>
  );
}

function VocabSlip() {
  return (
    <article className="welcome-vocab paper-stack" aria-hidden="true">
      <div className="welcome-slip-top"><span>VOCAB DECK</span><span>01 / 05</span></div>
      <div className="welcome-vocab-word">Perspicacious</div>
      <div className="welcome-vocab-ipa">/ˌpɜːspɪˈkeɪʃəs/ <em>adj.</em></div>
      <p>具有敏锐洞察力的：<mark>一眼看穿本质的</mark></p>
    </article>
  );
}

function AnswerSlip() {
  return (
    <article className="welcome-answer paper-stack" aria-hidden="true">
      <div className="welcome-slip-top"><span>MINI OMR · 考场热身</span><span>—</span></div>
      <p>The diplomat's <u>______</u> phrasing left room for both sides to claim victory.</p>
      <div className="welcome-answer-options"><span>Ⓐ candid</span><span>Ⓑ equivocal</span><span>Ⓒ laconic</span><span>Ⓓ lucid</span></div>
    </article>
  );
}

export function WelcomePage() {
  const me = useMe();
  const nav = useNavigate();
  const loc = useLocation() as { state?: { from?: string } };
  const [mode, setMode] = useState<"login" | "apply">("login");
  const [name, setName] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [note, setNote] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);

  if (IS_PREVIEW || me) return <Navigate to={loc.state?.from || "/"} replace />;

  const reg = mode === "apply";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    setDoneMsg(null);
    if (reg) {
      if (pw.length < 12) return setErr("密码至少需要 12 位");
      if (pw !== pw2) return setErr("两次输入的密码不一致");
    }
    setBusy(true);
    try {
      if (reg) {
        const msg = await applyAccount(name.trim(), pw, note.trim());
        setPw("");
        setPw2("");
        setDoneMsg(msg);
      } else {
        await loginAccount(name.trim(), pw);
        nav(loc.state?.from || "/", { replace: true });
      }
    } catch (x) {
      setErr(x instanceof Error ? x.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const selectMode = (next: "login" | "apply") => {
    setMode(next);
    setErr(null);
    setDoneMsg(null);
  };

  return (
    <main className="welcome-client-shell">
      <div className="welcome-desk-texture" aria-hidden="true" />
      <header className="welcome-client-header">
        <a href={withBase("/")} className="welcome-brand" aria-label="英语之道">
          <span className="welcome-brand-mark"><LogoMark className="size-5" /></span>
          <span>英语之道</span>
          <small>学习客户端</small>
        </a>
        <span className="welcome-header-note"><i /> 登录后继续真题、听力和词汇学习</span>
      </header>

      <div className="welcome-client-layout">
        <section className="welcome-study-desk" aria-label="学习桌面预览">
          <div className="welcome-desk-papers">
            <StudyPass password={pw} />
            <VocabSlip />
            <AnswerSlip />
          </div>
          <p className="welcome-desk-caption"><span>+</span> 真题 · 词汇 · 听力 <span>+</span></p>
        </section>

        <section className="welcome-login-area" aria-label="账号登录或注册申请">
          <div className="welcome-folder-tabs" role="group" aria-label="登录与申请注册">
            <button type="button" aria-pressed={!reg} className={!reg ? "is-active" : ""} onClick={() => selectMode("login")}>登录</button>
            <button type="button" aria-pressed={reg} className={reg ? "is-active" : ""} onClick={() => selectMode("apply")}>申请注册</button>
          </div>

          <section className="welcome-login-sheet">
            <div className="welcome-paperclip" aria-hidden="true"><span /></div>
            <p className="welcome-login-eyebrow">CETPATH · LEARNER ACCOUNT</p>
            <h1>{reg ? "申请加入" : "欢迎回来"}<br /><span>{reg ? "英语之道" : "继续你的学习"}</span></h1>
            <p className="welcome-login-intro">{reg ? "提交账号申请，管理员审核通过后即可登录。" : "登录后继续真题、听力和词汇学习。"}</p>

            <form onSubmit={submit} className="welcome-auth-form">
              <label className="welcome-field">
                <span>用户名</span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  autoComplete="username"
                  required
                  minLength={3}
                  maxLength={24}
                  placeholder="输入用户名"
                />
              </label>
              <label className="welcome-field">
                <span>密码</span>
                <div className="welcome-password-control">
                  <input
                    type={showPassword ? "text" : "password"}
                    value={pw}
                    onChange={(e) => setPw(e.target.value)}
                    autoComplete={reg ? "new-password" : "current-password"}
                    required
                    minLength={reg ? 12 : 1}
                    maxLength={128}
                    placeholder={reg ? "至少 12 位" : "输入密码"}
                  />
                  <button type="button" className="welcome-password-toggle" onClick={() => setShowPassword((visible) => !visible)} aria-label={showPassword ? "隐藏密码" : "显示密码"} aria-pressed={showPassword}>
                    {showPassword ? "隐藏" : "显示"}
                  </button>
                </div>
              </label>
              {reg && (
                <>
                  <label className="welcome-field">
                    <span>确认密码</span>
                    <input type={showPassword ? "text" : "password"} value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" required minLength={12} maxLength={128} placeholder="再次输入密码" />
                  </label>
                  <label className="welcome-field">
                    <span>申请说明 <small>选填</small></span>
                    <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="姓名或用途，方便管理员审核" />
                  </label>
                </>
              )}

              {err && <p className="welcome-form-error" role="alert">{err}</p>}
              {doneMsg && <p className="welcome-form-success" role="status">{doneMsg}</p>}

              <button type="submit" disabled={busy} className="welcome-submit-button">
                <span>{busy ? "请稍候…" : reg ? "提交注册申请" : "登录"}</span><span aria-hidden="true">↗</span>
              </button>
            </form>

            <div className="welcome-login-footer">
              {reg
                ? "申请通过后即可使用账号。密码至少 12 位，请勿使用纯数字或常见弱密码。"
                : "账号数据独立保存并支持多设备同步。个人平板可在登录后开启 24 小时离线学习许可。"}
            </div>
          </section>
          <p className="welcome-auth-footnote">账号需要管理员审核 · 个人数据按账号隔离</p>
        </section>
      </div>
    </main>
  );
}
