import { useRef, useState, type ReactNode, useEffect } from "react";
import { touchMemory } from "@/lib/agent";
import { clearProfile, getProfile, learningStats, PROFILE_SECTIONS, saveProfile, useProfile } from "@/lib/profile";
import { DownloadSimple, SpeakerHigh, Trash, UploadSimple } from "@phosphor-icons/react";
import { clearAll, exportBackup, importBackup } from "@/lib/backup";
import { setSetting, useSettings } from "@/lib/settings";
import { classifyPenProbe, hasPenSideButton, isPenEraserDown, readNativePenState, type CetPathNativeBridge } from "@/exam/stylus";
import { speak, speechSupported, useEnglishVoices } from "@/lib/speech";
import { downloadText } from "@/lib/utils";
import { StickyTab } from "@/components/paper-ui";
import { AgentModel } from "@/components/AgentModel";
import { IS_PREVIEW } from "@/lib/preview";
import { Link } from "react-router";
import { changePassword, currentOfflineLease, disableOfflineLease, enableOfflineLease, signOut, useMe } from "@/lib/auth";
import { importLegacySource, exportLegacySource, pendingSyncCount, previewLegacySources, syncNow, syncState, type LegacyPreview } from "@/lib/sync";
import { isOfflineSession } from "@/lib/learner";
import { Button, Card, PageHeader, Segmented, Switch } from "@/components/ui";

function Row({ title, desc, children }: { title: string; desc?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-[64px] flex-wrap items-center justify-between gap-3 px-5 py-3.5">
      <div className="min-w-0">
        <div className="text-[15px] font-medium">{title}</div>
        {desc && <div className="mt-0.5 text-[13px] text-[var(--ink-500)]">{desc}</div>}
      </div>
      <div className="flex items-center gap-2">{children}</div>
    </div>
  );
}

function Group({ title, id, children }: { title: string; id?: string; children: ReactNode }) {
  return (
    <section id={id} className="mb-7 scroll-mt-6">
      {/* 分组标题是一张从卡片上沿伸出的便签 */}
      <h2 className="ml-4">
        <StickyTab>{title}</StickyTab>
      </h2>
      <Card className="divide-y divide-[var(--line-soft)]">{children}</Card>
    </section>
  );
}

function Account() {
  const me = useMe();
  const [st, setSt] = useState(syncState());
  const [lease, setLease] = useState(() => currentOfflineLease());
  const [legacyList, setLegacyList] = useState<LegacyPreview[] | null>(null);
  const [personalDeviceConfirmed, setPersonalDeviceConfirmed] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [oldPw, setOldPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const on = () => setSt(syncState());
    const onLease = () => setLease(currentOfflineLease());
    addEventListener("yz-sync", on);
    addEventListener("yz-lease-revoked", onLease);
    return () => {
      removeEventListener("yz-sync", on);
      removeEventListener("yz-lease-revoked", onLease);
    };
  }, []);

  const offline = !!(me?.offline ?? isOfflineSession());
  const pend = pendingSyncCount();
  const label = offline
    ? "当前离线（使用 24 小时个人设备许可）"
    : st.status === "syncing"
      ? "正在同步…"
      : st.status === "error"
        ? `同步出错：${st.error}`
        : st.at
          ? `已同步 · ${new Date(st.at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`
          : "等待同步";

  const leaseValid = lease && lease.exp * 1000 > Date.now();

  const doSignOut = async (opts: { clearCache?: boolean; logoutAll?: boolean } = {}) => {
    const dirty = pendingSyncCount();
    if (dirty > 0 && !opts.logoutAll) {
      if (navigator.onLine && !offline) {
        try {
          await syncNow();
        } catch {
          // fall through to confirm
        }
      }
      const left = pendingSyncCount();
      if (left > 0 && !confirm(`还有 ${left} 条本地记录尚未同步到云端。退出会保留在本账号本地隔离库中，下次用同一账号登录后自动续传；确认现在退出吗？`)) {
        return;
      }
    }
    await signOut(opts).catch((e: Error) => alert(e.message));
  };

  return (
    <Group title="账号与隔离">
      {me ? (
        <>
          <Row
            title={`${me.name}（${me.role === "admin" ? "管理员" : "成员"} · UID:${me.uid}）`}
            desc={`${label}${pend ? `（待传 ${pend} 条）` : ""}。本机与云端数据按 UID 彻底隔离。`}
          >
            <div className="flex flex-wrap gap-2">
              {me.role === "admin" && (
                <Link to="/manage" className="inline-flex h-8 items-center rounded-[10px] bg-[var(--ink)] px-3 text-[13px] font-medium text-white">
                  管理后台
                </Link>
              )}
              <Button size="sm" onClick={() => void syncNow()} loading={st.status === "syncing"} disabled={offline}>立即同步</Button>
              <Button size="sm" onClick={() => setPwOpen(!pwOpen)} disabled={offline}>修改密码</Button>
              <Button size="sm" onClick={() => void doSignOut()}>退出此设备</Button>
              <Button size="sm" disabled={offline} onClick={() => confirm("确认在所有已登录设备上强制退出？") && void doSignOut({ logoutAll: true })}>全设备下线</Button>
              <Button size="sm" onClick={() => confirm("退出并清除本机缓存的真题、音频离线资源？（不影响已同步和本账号隔离库数据）") && void doSignOut({ clearCache: true })}>退出并清缓存</Button>
            </div>
          </Row>

          {pwOpen && (
            <div className="space-y-2.5 bg-[var(--paper-50)] px-5 py-4">
              <div className="flex flex-wrap gap-2">
                <input type="password" value={oldPw} onChange={(e) => setOldPw(e.target.value)} placeholder="原密码" className="h-9 flex-1 rounded-[8px] border border-[var(--line)] bg-white px-3 text-[13.5px]" />
                <input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} placeholder="新密码（至少 12 位）" className="h-9 flex-1 rounded-[8px] border border-[var(--line)] bg-white px-3 text-[13.5px]" />
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy}
                  onClick={async () => {
                    if (newPw.length < 12) return alert("新密码至少需要 12 位");
                    setBusy(true);
                    try {
                      await changePassword(oldPw, newPw);
                      setOldPw("");
                      setNewPw("");
                      setPwOpen(false);
                      alert("密码已修改，其他设备旧会话已立即失效");
                    } catch (e) {
                      alert(e instanceof Error ? e.message : "修改失败");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  保存新密码
                </Button>
              </div>
            </div>
          )}

          <Row
            title="个人设备限期离线许可（24 小时）"
            desc={
              leaseValid
                ? `已开启 · 有效期至 ${new Date(lease!.exp * 1000).toLocaleString("zh-CN")}（断网可继续做已缓存真题，恢复联网自动复核同 UID 后同步；共用设备请勿开启）`
                : "默认仅联网可用；在自己的平板上开启后，断网 24 小时内可继续做已缓存真题，断网或后台异常不会自动续期"
            }
          >
            <div className="flex gap-2">
              {leaseValid ? (
                <>
                  <Button
                    size="sm"
                    onClick={async () => {
                      try { setLease(await enableOfflineLease()); }
                      catch (e) { alert(e instanceof Error ? e.message : "续期失败"); }
                    }}
                  >
                    联网续期 24h
                  </Button>
                  <Button size="sm" onClick={() => { void disableOfflineLease().then(() => setLease(null)); }}>关闭离线许可</Button>
                </>
              ) : (
                <Button
                  size="sm"
                  onClick={async () => {
                    if (!confirm("仅在个人专用设备开启 24 小时离线学习；共用平板请勿开启。确认开启？")) return;
                    try { setLease(await enableOfflineLease()); }
                    catch (e) { alert(e instanceof Error ? e.message : "开启失败"); }
                  }}
                >
                  开启个人离线
                </Button>
              )}
            </div>
          </Row>

          <Row
            title="导入本机历史记录（升级前旧版本）"
            desc="仅在个人专用设备开启迁移。请先直接备份选中的旧库文件，再核对来源；已被其他账号认领的旧库不可再次导入。"
          >
            <div className="flex gap-2">
              <Button
                size="sm"
                onClick={async () => {
                  const found = await previewLegacySources();
                  setLegacyList(found);
                  if (!found.length) alert("未检测到包含学习记录的本机旧库。");
                }}
              >
                扫描本机旧库
              </Button>
            </div>
          </Row>

          {legacyList && legacyList.length > 0 && (
            <div className="space-y-3 bg-[var(--paper-50)] px-5 py-3.5 text-[13px]">
              <label className="flex cursor-pointer items-center gap-2 rounded-[8px] border border-[var(--line)] bg-white px-3 py-2 text-[13px] text-[var(--ink-700)]">
                <input
                  type="checkbox"
                  checked={personalDeviceConfirmed}
                  onChange={(e) => setPersonalDeviceConfirmed(e.target.checked)}
                />
                <span>我确认这是个人专用设备（非多人共用平板），允许认领本机无主旧库并绑定到当前账号 {me.name}</span>
              </label>
              {legacyList.map((item) => {
                const claimedByOther = !!item.claimedBy && item.claimedBy.uid !== me.uid;
                const claimedBySelf = !!item.claimedBy && item.claimedBy.uid === me.uid;
                const canAccessLegacy = !claimedByOther && (claimedBySelf || personalDeviceConfirmed);
                const canImport = !offline && canAccessLegacy;
                const claimTag = claimedBySelf
                  ? item.claimedBy?.status === "migrating"
                    ? "（上次迁移未完成 · 已锁定当前账号，可继续导入）"
                    : "（已绑定当前账号）"
                  : claimedByOther
                    ? `（已由 UID:${item.claimedBy!.uid} ${item.claimedBy!.name} 认领，禁止读取或导出）`
                    : "（未认领）";
                return (
                  <div key={item.dbName} className="flex flex-wrap items-center justify-between gap-2 rounded-[9px] bg-white px-3.5 py-2.5 shadow-[var(--elev-1)]">
                    <div>
                      <div className="font-medium">
                        {item.label}
                        {claimTag}
                      </div>
                      <div className="text-[var(--ink-500)]">
                        做题 {item.counts.attempts} · 错题 {item.counts.mastery} · 生词 {item.counts.vocab} · 笔记 {item.counts.marks} · 外刊 {item.counts.articles}（共 {item.counts.total} 项）
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        disabled={!canAccessLegacy}
                        onClick={async () => {
                          try {
                            const data = await exportLegacySource(item.dbName, item.storagePrefix, { personalDeviceConfirmed });
                            downloadText(`英语之道-旧库备份-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data), "application/json");
                          } catch (e) {
                            alert(e instanceof Error ? e.message : "导出失败");
                          }
                        }}
                      >
                        {claimedByOther ? "禁止导出" : "先备份此旧库"}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={!canImport}
                        onClick={async () => {
                          if (!confirm(`确认这些记录（共 ${item.counts.total} 项）都属于当前账号 ${me.name}（UID:${me.uid}）并绑定导入？其他账号将无法再读取或导出此旧库。`)) return;
                          try {
                            const n = await importLegacySource(item.dbName, item.storagePrefix, { personalDeviceConfirmed });
                            alert(`已安全导入 ${n} 条未迁移记录`);
                            setLegacyList(await previewLegacySources());
                          } catch (e) {
                            alert(e instanceof Error ? e.message : "导入失败");
                          }
                        }}
                      >
                        {claimedBySelf ? (item.claimedBy?.status === "migrating" ? "继续导入" : "补导缺失项") : claimedByOther ? "已绑定其他账号" : "确认属于我并导入"}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <Row title="尚未登录" desc="请先登录已通过审核的账号">
          <Link to="/welcome" className="inline-flex h-8 items-center rounded-[10px] bg-[var(--blue)] px-3 text-[13px] font-medium text-white">去登录</Link>
        </Row>
      )}
    </Group>
  );
}

export function SettingsPage() {
  const s = useSettings();
  const voices = useEnglishVoices();
  const fileRef = useRef<HTMLInputElement>(null);
  const [msg, setMsg] = useState<string | null>(null);
  // 从别处链接到某一组（如 /settings#agent）：页面是按需加载的，画好后再滚过去
  useEffect(() => {
    if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
  }, []);

  const doExport = async () => {
    const data = await exportBackup();
    downloadText(`英语之道-备份-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data), "application/json");
    setMsg("备份文件已下载");
  };

  const doImport = async (file: File) => {
    try {
      const json = JSON.parse(await file.text());
      if (!confirm("导入会覆盖当前所有学习数据，确定继续吗？")) return;
      await importBackup(json);
      setMsg("导入成功");
    } catch (e) {
      setMsg(`导入失败：${(e as Error).message}`);
    }
  };

  const doClear = async () => {
    if (!confirm("清空生词本、背词记录、做题记录和设置？此操作不能撤销。")) return;
    if (!confirm("再确认一次：真的要清空所有数据吗？建议先导出备份。")) return;
    try {
      await clearAll();
      setMsg("已清空所有数据");
    } catch (e) {
      setMsg(`清空失败：${(e as Error).message}`);
    }
  };

  return (
    <div className="max-w-2xl">
      <PageHeader title="设置" />
      {!IS_PREVIEW && <Account />}

      <Group title="做题">
        <Row title="整套卷的做题方式" desc="新开一套时直接用这个方式；普通做题还没动笔时，也能在顶栏改成全真模拟">
          <Segmented
            label="整套卷的做题方式"
            value={s.examMode}
            onChange={(v) => setSetting("examMode", v)}
            options={[
              { value: "free", label: "普通做题" },
              { value: "exam", label: "全真模拟" },
            ]}
          />
        </Row>
        <Row title="专项训练的模式" desc="练习模式选完一题马上看对错和解析">
          <Segmented
            label="专项训练的模式"
            value={s.practiceMode}
            onChange={(v) => setSetting("practiceMode", v)}
            options={[
              { value: "exam", label: "考试" },
              { value: "practice", label: "练习" },
            ]}
          />
        </Row>
        <Row title="标出生词" desc="在卷面上标出生词本里的词">
          <Switch label="标出生词" checked={s.showVocabMarks} onChange={(v) => setSetting("showVocabMarks", v)} />
        </Row>
      </Group>

      <Group title="平板与手写笔" id="stylus">
        <Row title="侧键临时擦除" desc="在手写工具中按住 S Pen 侧键直接整笔擦除，松手恢复原工具；若侧键被系统浮窗指令截走，请在平板设置关闭 Air Command 快捷按键">
          <Switch label="侧键临时擦除" checked={s.stylusButtonEraser} onChange={(v) => setSetting("stylusButtonEraser", v)} />
        </Row>
        <Row title="选择模式提笔即写" desc="开启后在真题/专项的“选择”模式下可直接用 S Pen 书写与侧键擦除，手指继续负责翻页和点词（建议先在下方实测信号再决定是否常开）">
          <Switch label="选择模式提笔即写" checked={s.stylusAutoDraw} onChange={(v) => setSetting("stylusAutoDraw", v)} />
        </Row>
        <Row title="手写笔双击查词" desc="用笔在同一处快速连点两下查词；关闭后连点两下会直接留下两个点">
          <Switch label="手写笔双击查词" checked={s.stylusDoubleTapLookup} onChange={(v) => setSetting("stylusDoubleTapLookup", v)} />
        </Row>
        <PenProbePanel />
      </Group>

      <Group title="发音">
        <Row title="自动发音" desc="查词和背词时自动读出单词">
          <Switch label="自动发音" checked={s.autoSpeak} onChange={(v) => setSetting("autoSpeak", v)} />
        </Row>
        <Row title="单词口音" desc="词书里的词播真人录音">
          <Segmented
            label="单词口音"
            value={s.accent}
            onChange={(v) => setSetting("accent", v)}
            options={[
              { value: "us", label: "美音" },
              { value: "uk", label: "英音" },
            ]}
          />
          <Button size="icon" variant="ghost" onClick={() => speak("pronunciation")} aria-label="试听单词">
            <SpeakerHigh className="size-[18px]" />
          </Button>
        </Row>
        <Row title="句子和其他词" desc={speechSupported() ? "没有真人录音的词和句子用浏览器自带的语音，不同系统可选的声音不同" : "当前浏览器不支持语音合成"}>
          <select
            value={s.voiceURI ?? ""}
            onChange={(e) => setSetting("voiceURI", e.target.value || null)}
            className="h-10 rounded-[9px] bg-white px-3 text-[14px] shadow-[var(--elev-1)] outline-none focus:shadow-[0_0_0_2px_var(--blue)] max-w-52"
          >
            <option value="">自动选择</option>
            {voices.map((v) => (
              <option key={v.voiceURI} value={v.voiceURI}>
                {v.name} ({v.lang})
              </option>
            ))}
          </select>
          <Button size="icon" variant="ghost" onClick={() => speak("Practice makes perfect.")} aria-label="试听">
            <SpeakerHigh className="size-[18px]" />
          </Button>
        </Row>
      </Group>

      <Group title="备考目标">
        <Row title="目标考试" desc="显示在首页和真题训练">
          <SettingText value={s.examName} onSave={(v) => setSetting("examName", v)} />
        </Row>
        <Row title="考试日期" desc="设置后显示倒计时">
          <input
            type="date"
            value={s.examDate ?? ""}
            onChange={(e) => setSetting("examDate", e.target.value || null)}
            className="h-10 rounded-[9px] bg-white px-3 text-[14px] shadow-[var(--elev-1)] outline-none focus:shadow-[0_0_0_2px_var(--blue)]"
          />
        </Row>
      </Group>

      <Group title="Agent 模型" id="agent">
        <AgentModel />
      </Group>

      <Group title="学习者档案（Agent 的长期记忆）" id="memory">
        <AgentMemory />
      </Group>

      <Group title="数据">
        <div className="px-5 py-4 text-[13px] leading-[21px] text-[var(--ink-700)]">
          联网且账号状态确认后，做题、错题、背词、笔记与单句听写记录会同步到云端；离线会话、待传变更、本机资源缓存及仅在本机填写的自定义模型保留在这台设备的浏览器里，换设备或清理浏览器数据前建议导出备份。
        </div>
        <Row title="导出备份" desc="生词本、背词进度、做题记录、单句听写记录与设置；跟读录音仅保存在本机">
          <Button onClick={doExport}>
            <DownloadSimple className="size-[18px]" /> 导出
          </Button>
        </Row>
        <Row title="导入备份" desc="会覆盖当前数据">
          <Button onClick={() => fileRef.current?.click()}>
            <UploadSimple className="size-[18px]" /> 导入
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void doImport(f);
              e.target.value = "";
            }}
          />
        </Row>
        <Row title="清空所有数据">
          <Button variant="danger" onClick={doClear}>
            <Trash className="size-[18px]" /> 清空
          </Button>
        </Row>
        {msg && <div className="px-5 py-3 text-[14px] text-[var(--blue)]">{msg}</div>}
      </Group>

      <Group title="关于">
        <AppUpdateRow />
        <div className="space-y-1.5 px-5 py-4 text-[13px] text-[var(--ink-700)]">
          <p>英语之道 v0.1.0</p>
          <p>
            词典数据来自{" "}
            <a className="text-primary hover:underline" href="https://github.com/skywind3000/ECDICT" target="_blank" rel="noreferrer">
              ECDICT
            </a>
            （MIT 协议）；词根词缀和词源来自{" "}
            <a className="text-primary hover:underline" href="https://github.com/openetymology/OpenEtymology" target="_blank" rel="noreferrer">
              OpenEtymology
            </a>
            （CC BY-SA 4.0）；记忆算法使用 FSRS。
          </p>
          <p>标"示例"的试卷是按真题题型原创的模拟题，只用于演示功能。</p>
        </div>
      </Group>
    </div>
  );
}

interface LocalAppInfo {
  packageName: string;
  versionCode: number;
  versionName: string;
}

interface RemoteAppManifest {
  versionCode: number;
  versionName: string;
  sha256: string;
  apkPath: string;
  size?: number;
  notes?: string;
}

function isNativeShell(): boolean {
  const w = window as unknown as { __cetpathNativeBridge?: CetPathNativeBridge };
  return Boolean(w.__cetpathNativeBridge);
}

function readLocalAppInfo(): LocalAppInfo | null {
  const w = window as unknown as { __cetpathNativeBridge?: CetPathNativeBridge };
  const fn = w.__cetpathNativeBridge?.getAppInfoJson;
  if (typeof fn !== "function") return null;
  try {
    const parsed = JSON.parse(fn.call(w.__cetpathNativeBridge)) as Partial<LocalAppInfo>;
    if (typeof parsed.versionCode === "number" && parsed.versionName) {
      return {
        packageName: parsed.packageName ?? "com.cetpath.app",
        versionCode: parsed.versionCode,
        versionName: parsed.versionName,
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function AppUpdateRow() {
  const [inShell] = useState(() => isNativeShell());
  const [localInfo] = useState<LocalAppInfo | null>(() => readLocalAppInfo());
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [remote, setRemote] = useState<RemoteAppManifest | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!localInfo) return;
    const w = window as unknown as {
      __cetpathAppUpdateEvent?: (ev: { status?: string; progress?: number; message?: string }) => void;
    };
    const handler = (ev: { status?: string; progress?: number; message?: string }) => {
      if (ev.message) setStatusMsg(ev.message);
      if (ev.status === "error" || ev.status === "ready" || ev.status === "permission") {
        setBusy(false);
      }
    };
    w.__cetpathAppUpdateEvent = handler;
    return () => {
      if (w.__cetpathAppUpdateEvent === handler) delete w.__cetpathAppUpdateEvent;
    };
  }, [localInfo]);

  useEffect(() => {
    if (!inShell) return;
    let alive = true;
    fetch(`${import.meta.env.BASE_URL}app/version.json`, { cache: "no-store", credentials: "include" })
      .then((r) => (r.ok ? (r.json() as Promise<RemoteAppManifest>) : null))
      .then((manifest) => {
        if (!alive || !manifest || typeof manifest.versionCode !== "number") return;
        const currentCode = localInfo?.versionCode ?? 2;
        if (manifest.versionCode > currentCode) {
          setRemote(manifest);
          setStatusMsg(`发现新版 App v${manifest.versionName}${manifest.notes ? `：${manifest.notes}` : ""}`);
        }
      })
      .catch(() => {
        // 离线打开设置时不报错
      });
    return () => {
      alive = false;
    };
  }, [inShell, localInfo]);

  if (!inShell) return null;

  if (!localInfo) {
    const manualUrl = new URL(`${import.meta.env.BASE_URL}app/cetpath-tablet.apk`, window.location.origin).toString();
    const copyManualUrl = async () => {
      try {
        await navigator.clipboard.writeText(manualUrl);
        setStatusMsg("已复制安装包地址，请粘贴到平板浏览器中打开并安装，之后即可在 App 内一键更新");
      } catch {
        setStatusMsg(`请在平板浏览器中打开：${manualUrl}`);
      }
    };
    return (
      <>
        <Row
          title="平板客户端（旧版 v1.0.x）"
          desc="当前壳版本尚未包含应用内安装器，请用平板浏览器打开下载一次新版，之后所有更新都可直接在 App 内一键安装"
        >
          <Button variant="primary" size="sm" onClick={() => void copyManualUrl()}>
            <DownloadSimple className="size-4" /> 复制新版下载链接
          </Button>
        </Row>
        {statusMsg && <div className="px-5 pb-3 text-[13px] text-[var(--blue)]">{statusMsg}</div>}
      </>
    );
  }

  const checkUpdate = async () => {
    setChecking(true);
    setStatusMsg("正在检查新版平板安装包…");
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}app/version.json`, { cache: "no-store", credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const manifest = (await res.json()) as RemoteAppManifest;
      if (typeof manifest.versionCode !== "number" || !manifest.apkPath || !manifest.sha256) {
        throw new Error("版本清单格式无效");
      }
      if (manifest.versionCode > localInfo.versionCode) {
        setRemote(manifest);
        setStatusMsg(`发现新版 v${manifest.versionName}${manifest.notes ? `：${manifest.notes}` : ""}`);
      } else {
        setRemote(null);
        setStatusMsg(`当前已是最新平板版本（v${localInfo.versionName}）`);
      }
    } catch (e) {
      setStatusMsg(`检查更新失败：${(e as Error).message}`);
    } finally {
      setChecking(false);
    }
  };

  const startInstall = () => {
    if (!remote) return;
    const w = window as unknown as { __cetpathNativeBridge?: CetPathNativeBridge };
    const fn = w.__cetpathNativeBridge?.installAppUpdate;
    if (typeof fn !== "function") {
      setStatusMsg("当前客户端版本过低，请先通过浏览器重新安装一次");
      return;
    }
    setBusy(true);
    setStatusMsg("正在启动下载与完整性校验…");
    const accepted = fn.call(w.__cetpathNativeBridge, remote.apkPath, remote.sha256, remote.versionCode);
    if (!accepted) {
      setBusy(false);
      setStatusMsg("无法发起更新，请确认处于可信站点页面");
    }
  };

  return (
    <>
      <Row
        title={`平板客户端 v${localInfo.versionName}（${localInfo.versionCode}）`}
        desc="网页功能和笔迹修复打开即自动更新；原生安卓壳有新版时可直接在这里一键覆盖升级"
      >
        <div className="flex flex-wrap items-center gap-2">
          {remote ? (
            <Button variant="primary" size="sm" loading={busy} onClick={startInstall}>
              <DownloadSimple className="size-4" /> 更新到 v{remote.versionName}
            </Button>
          ) : null}
          <Button size="sm" loading={checking} disabled={busy} onClick={() => void checkUpdate()}>
            检查更新
          </Button>
        </div>
      </Row>
      {statusMsg && <div className="px-5 pb-3 text-[13px] text-[var(--blue)]">{statusMsg}</div>}
    </>
  );
}

/** Agent 的长期记忆：一份学习者档案，聊完由模型改写，这里能直接改；下面是从本机数据现算的学习情况 */
function AgentMemory() {
  const profile = useProfile();
  const [stats, setStats] = useState("");
  useEffect(() => {
    void getProfile().then(() => learningStats().then(setStats));
  }, []);
  if (profile === undefined) return null;
  return (
    <>
      <div className="space-y-2 px-5 py-4">
        <textarea
          key={profile}
          defaultValue={profile || PROFILE_SECTIONS.map((t) => `## ${t}\n`).join("\n")}
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (v === profile.trim()) return;
            touchMemory();
            void saveProfile(v);
          }}
          rows={14}
          className="block w-full resize-y rounded-[10px] bg-[var(--paper-100)] px-3 py-2.5 font-mono text-[13px] leading-[1.7] outline-none focus:shadow-[0_0_0_2px_var(--blue)]"
          aria-label="学习者档案"
        />
        <p className="text-[12px] leading-[19px] text-[var(--ink-500)]">每次和 Agent 聊完，它会把值得记住的写进这份档案（合并重复、删掉过时的）；也可以直接在这里改，离开输入框就保存。档案只存在这台设备上。</p>
        {stats && <p className="rounded-[10px] bg-[var(--fill-quiet)] px-3 py-2 text-[12px] leading-[19px] whitespace-pre-line text-[var(--ink-700)]">Agent 还会看到这些学习数据（每次现算，不用记）：{"\n"}{stats}</p>}
      </div>
      <Row title="清空档案" desc="清空后 Agent 会重新认识你">
        <Button variant="danger" size="sm" onClick={() => confirm("清空学习者档案？") && (touchMemory(), void clearProfile())}>
          清空
        </Button>
      </Row>
    </>
  );
}

/** 设置里的文字框：输入时只改本地，设置存进本地库是异步的，直接绑设置值会在中文输入法拼字时把拼音也写进去 */
function SettingText({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [text, setText] = useState(value);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(value);
  }, [value]);
  return (
    <input
      value={text}
      onFocus={() => (editing.current = true)}
      onBlur={() => {
        editing.current = false;
        onSave(text);
      }}
      onChange={(e) => {
        setText(e.target.value);
        if (!(e.nativeEvent as InputEvent).isComposing) onSave(e.target.value);
      }}
      onCompositionEnd={(e) => onSave(e.currentTarget.value)}
      placeholder="如：考研英语一"
      className="h-10 rounded-[9px] bg-white px-3 text-[14px] shadow-[var(--elev-1)] outline-none focus:shadow-[0_0_0_2px_var(--blue)] w-40"
    />
  );
}

interface ProbeRow {
  id: number;
  ms: number;
  type: string;
  pointerId: number;
  pointerType: string;
  button: number;
  buttons: number;
  pressure: number;
  bridgeSide: boolean;
  nativeRaw: string;
  verdict: string;
}

/** 折叠式 S Pen 信号检测区：所有事件只留在本机页面内 */
function PenProbePanel() {
  const [rows, setRows] = useState<ProbeRow[]>([]);
  const seq = useRef(0);
  const t0 = useRef<number | null>(null);
  const ended = useRef(false);
  const seenWebSide = rows.some((r) => r.pointerType === "pen" && ((r.buttons & 34) !== 0 || r.button === 5 || r.button === 2));
  const seenBridgeSide = rows.some((r) => r.bridgeSide);
  const seenMenu = rows.some((r) => r.type === "contextmenu");
  const seenHover = rows.some((r) => r.pointerType === "pen" && (r.type === "pointermove" || r.type === "pointerover") && r.buttons === 0);

  const push = (
    type: string,
    e: {
      pointerType?: string;
      pointerId?: number;
      button?: number;
      buttons?: number;
      pressure?: number;
      clientX?: number;
      clientY?: number;
      nativeEvent?: object;
    },
  ) => {
    const now = performance.now();
    const freshDown = type === "pointerdown" && ended.current;
    if (freshDown || t0.current === null) {
      t0.current = now;
      ended.current = false;
    }
    if (type === "pointerup" || type === "pointercancel") ended.current = true;
    const rawButtons = e.buttons ?? 0;
    const st = e.pointerType === "pen" ? readNativePenState() : null;
    const bridgeSide =
      e.pointerType === "pen" && st !== null
        ? type === "pointerdown"
          ? isPenEraserDown({
              pointerType: "pen",
              button: e.button ?? -1,
              buttons: rawButtons,
              clientX: e.clientX,
              clientY: e.clientY,
              nativeEvent: e.nativeEvent,
            })
          : hasPenSideButton({
              pointerType: "pen",
              buttons: rawButtons,
            })
        : false;
    const nativeRaw = st?.raw
      ? `${st.raw.action ?? "-"} ${st.raw.tool ?? "-"} bs=${st.raw.bsText ?? st.raw.bs ?? 0}${st.raw.ab ? ` ab=${st.raw.abText ?? st.raw.ab}` : ""}`
      : "-";
    const sample = {
      type,
      pointerType: e.pointerType ?? "",
      pointerId: e.pointerId ?? -1,
      button: e.button ?? -1,
      buttons: rawButtons,
      pressure: +(e.pressure ?? 0).toFixed(2),
    };
    const row: ProbeRow = {
      id: ++seq.current,
      ms: Math.round(now - (t0.current ?? now)),
      ...sample,
      bridgeSide,
      nativeRaw,
      verdict: bridgeSide && (rawButtons & 34) === 0 ? `${classifyPenProbe(sample)} [原生侧键]` : classifyPenProbe(sample),
    };
    setRows((prev) => {
      const base = freshDown ? [] : prev;
      const last = base[base.length - 1];
      if (
        last &&
        type === "pointermove" &&
        last.type === "pointermove" &&
        last.buttons === row.buttons &&
        last.button === row.button &&
        last.bridgeSide === row.bridgeSide &&
        last.nativeRaw === row.nativeRaw
      ) {
        return [...base.slice(0, -1), row];
      }
      return [...base.slice(-24), row];
    });
  };

  return (
    <details className="group px-5 py-3.5">
      <summary className="flex cursor-pointer list-none items-center justify-between text-[14px] font-medium text-[var(--ink)] select-none">
        <span>测试我的笔（S Pen 信号检测）</span>
        <span className="text-[12px] font-normal text-[var(--ink-500)] group-open:hidden">点开实测侧键与悬停</span>
      </summary>
      <div className="mt-3 space-y-3">
        <p className="text-[12px] leading-[19px] text-[var(--ink-500)]">
          建议在三星浏览器中依次测试：普通落笔、悬停按侧键、按侧键落笔拖动、拖动中松键、快速直落（所有记录仅留在本页，不上传）。
        </p>
        <div
          role="region"
          aria-label="手写笔信号测试区"
          onPointerOver={(e) => e.pointerType === "pen" && push("pointerover", e)}
          onPointerDown={(e) => {
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // ignore
            }
            push("pointerdown", e);
          }}
          onPointerMove={(e) => {
            if (e.pointerType === "pen" || e.buttons !== 0) push("pointermove", e);
          }}
          onPointerUp={(e) => push("pointerup", e)}
          onPointerCancel={(e) => push("pointercancel", e)}
          onContextMenu={(e) => {
            e.preventDefault();
            const pe = e as unknown as { pointerType?: string; pointerId?: number; buttons?: number };
            push("contextmenu", { pointerType: pe.pointerType ?? "", pointerId: pe.pointerId ?? -1, button: e.button, buttons: pe.buttons ?? e.buttons, pressure: 0 });
          }}
          className="flex h-36 touch-none flex-col items-center justify-center rounded-[12px] border border-dashed border-[var(--blue-line)] bg-[var(--paper-50)] px-4 text-center select-none [-webkit-touch-callout:none]"
        >
          <p className="text-[14px] font-medium text-[var(--ink)]">用 S Pen 在这里悬停、按侧键点按或滑动</p>
          <p className="mt-1 text-[12px] text-[var(--ink-500)]">
            {rows.length ? `最近判定：${rows[rows.length - 1].verdict}` : "等待输入…"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className={`rounded-full px-2.5 py-0.5 ${seenWebSide ? "bg-[var(--blue-tint)] text-[var(--blue)]" : "bg-[var(--fill-quiet)] text-[var(--ink-500)]"}`}>
            {seenWebSide ? "✓ Web PointerEvent 收到侧键位" : "Web 未直接传侧键位（buttons & 2/32）"}
          </span>
          {seenBridgeSide && (
            <span className="rounded-full bg-[var(--blue-tint)] px-2.5 py-0.5 text-[var(--blue)]">
              ✓ 原生桥接识别到 Android 侧键
            </span>
          )}
          <span className={`rounded-full px-2.5 py-0.5 ${seenHover ? "bg-[var(--blue-tint)] text-[var(--blue)]" : "bg-[var(--fill-quiet)] text-[var(--ink-500)]"}`}>
            {seenHover ? "✓ 支持悬停" : "暂未测到悬停"}
          </span>
          {seenMenu && !seenWebSide && !seenBridgeSide && (
            <span className="rounded-full bg-[var(--red-tint)] px-2.5 py-0.5 text-[var(--red)]">
              触发了系统菜单且无侧键信号：请检查平板 Air Command 浮窗设置后重测
            </span>
          )}
          {rows.length > 0 && (
            <button
              type="button"
              onClick={() => {
                t0.current = null;
                ended.current = false;
                setRows([]);
              }}
              className="ml-auto text-[var(--ink-500)] hover:text-[var(--ink)]"
            >
              清空记录
            </button>
          )}
        </div>

        {rows.length > 0 && (
          <div className="max-h-56 overflow-auto rounded-[10px] border border-[var(--line-soft)] bg-white">
            <table className="w-full text-left font-mono text-[11px]">
              <thead className="sticky top-0 bg-[var(--paper-50)] text-[var(--ink-500)]">
                <tr>
                  <th className="px-2 py-1.5">+ms</th>
                  <th className="px-2 py-1.5">事件</th>
                  <th className="px-2 py-1.5">type</th>
                  <th className="px-2 py-1.5">id</th>
                  <th className="px-2 py-1.5">btn</th>
                  <th className="px-2 py-1.5">btns</th>
                  <th className="px-2 py-1.5">压感</th>
                  <th className="px-2 py-1.5">原生 Android (MotionEvent)</th>
                  <th className="px-2 py-1.5 font-sans">判定</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line-soft)]">
                {rows.map((r) => (
                  <tr key={r.id} className={hasPenSideButton(r) || r.bridgeSide ? "bg-[var(--blue-tint)]/50" : undefined}>
                    <td className="px-2 py-1 text-[var(--ink-500)]">{r.ms}</td>
                    <td className="px-2 py-1">{r.type}</td>
                    <td className="px-2 py-1">{r.pointerType || "-"}</td>
                    <td className="px-2 py-1">{r.pointerId}</td>
                    <td className="px-2 py-1">{r.button}</td>
                    <td className="px-2 py-1">{r.buttons}</td>
                    <td className="px-2 py-1">{r.pressure}</td>
                    <td className="px-2 py-1">{r.nativeRaw}</td>
                    <td className="px-2 py-1 font-sans">{r.verdict}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </details>
  );
}
