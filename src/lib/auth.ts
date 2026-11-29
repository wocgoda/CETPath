import { useEffect, useState } from "react";
import { withBase } from "./base";
import { startSync, stopSync } from "./sync";
import {
  clearOfflineLease,
  clearPendingServerLogout,
  clearSwGate,
  confirmOnlineSession,
  databaseName,
  enterOfflineSession,
  getDeviceId,
  hasPendingServerLogout,
  hasValidOfflineLease,
  isOfflineSession,
  learner,
  learnerName,
  learnerRole,
  learnerUid,
  lockOfflineSession,
  markPendingServerLogout,
  readOfflineLease,
  saveOfflineLease,
  selectLearner,
  sessionConfirmed,
  syncSwGate,
  verifyOfflineLeaseRecord,
  type OfflineLeaseRecord,
} from "./learner";
import { db } from "./db";
import { learnerStorage } from "./learnerStorage";

export type Me = { uid: number; name: string; role: "admin" | "user"; offline?: boolean } | null;
let me: Me | undefined;
let meP: Promise<Me> | null = null;
let leaseTimer: ReturnType<typeof setTimeout> | null = null;
let expiryListenersBound = false;
const emit = () => dispatchEvent(new Event("yz-auth"));

const authHeaders = (json = true): Record<string, string> => ({
  "X-Requested-With": "cetpath",
  ...(json ? { "Content-Type": "application/json" } : {}),
});

export function clearLeaseTimer() {
  if (leaseTimer !== null) {
    clearTimeout(leaseTimer);
    leaseTimer = null;
  }
}

export async function enforceOfflineExpiry(): Promise<boolean> {
  if (!(me?.offline || isOfflineSession() || hasPendingServerLogout())) return false;
  if (!hasPendingServerLogout() && learnerUid && hasValidOfflineLease(learnerUid)) return false;
  clearLeaseTimer();
  stopSync();
  if (learnerUid) clearOfflineLease(learnerUid);
  await lockOfflineSession();
  await clearProtectedCaches();
  me = null;
  meP = null;
  emit();
  return true;
}

function scheduleLeaseExpiry() {
  clearLeaseTimer();
  const l = readOfflineLease(learnerUid);
  if (!l) {
    void enforceOfflineExpiry();
    return;
  }
  if (!expiryListenersBound && typeof document !== "undefined") {
    expiryListenersBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void enforceOfflineExpiry();
    });
    addEventListener("focus", () => void enforceOfflineExpiry());
  }
  const waitMs = l.exp * 1000 - Date.now() + 100;
  if (waitMs <= 2_147_483_000) {
    leaseTimer = setTimeout(() => void enforceOfflineExpiry(), Math.max(0, waitMs));
  }
}

async function fallbackOfflineOrLock(): Promise<Me> {
  meP = null;
  stopSync();
  const lease = learnerUid ? readOfflineLease(learnerUid) : null;
  if (learnerUid && lease && hasValidOfflineLease(learnerUid) && (await verifyOfflineLeaseRecord(lease))) {
    const id = { uid: learnerUid, name: learnerName, role: (learnerRole || "user") as "admin" | "user" };
    await enterOfflineSession(id, lease.exp);
    me = { ...id, offline: true };
    scheduleLeaseExpiry();
  } else {
    if (learnerUid && lease) clearOfflineLease(learnerUid);
    await lockOfflineSession();
    void clearProtectedCaches();
    clearLeaseTimer();
    me = null;
  }
  emit();
  return me;
}

export function loadMe(force = false): Promise<Me> {
  if (force) meP = null;
  if (!meP)
    meP = (async () => {
      if (hasPendingServerLogout()) {
        const lr = await fetch(withBase("/api/auth/logout"), { method: "POST", headers: authHeaders(false) }).catch(() => null);
        if (lr?.ok || lr?.status === 401) clearPendingServerLogout();
        clearLeaseTimer();
        stopSync();
        await lockOfflineSession();
        me = null;
        emit();
        return null;
      }
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      try {
        const r = await fetch(withBase("/api/auth/me"), { cache: "no-store", signal: ac.signal });
        if (r.status === 401) {
          stopSync();
          clearLeaseTimer();
          if (learnerUid) clearOfflineLease(learnerUid);
          await lockOfflineSession();
          void clearProtectedCaches();
          me = null;
          emit();
          return null;
        }
        if (!r.ok) throw new Error("无法校验账号会话");
        const m = (await r.json()) as { uid: number; name: string; role: "admin" | "user"; leasePub?: JsonWebKey };
        if (m.uid !== learnerUid) {
          selectLearner(m, false);
          return null;
        }
        await confirmOnlineSession({ uid: m.uid, name: m.name, role: m.role }, m.leasePub);
        clearLeaseTimer();
        me = { uid: m.uid, name: m.name, role: m.role, offline: false };
        void startSync(learner);
        emit();
        return me;
      } catch {
        return await fallbackOfflineOrLock();
      } finally {
        clearTimeout(timer);
      }
    })();
  return meP;
}

export function useMe(): Me | undefined {
  const [v, setV] = useState<Me | undefined>(me);
  useEffect(() => {
    let active = true;
    const on = () => setV(me);
    addEventListener("yz-auth", on);
    void loadMe().then((result) => {
      if (active) setV(result);
    });
    return () => {
      active = false;
      removeEventListener("yz-auth", on);
    };
  }, []);
  return v;
}

export async function loginAccount(name: string, password: string) {
  const r = await fetch(withBase("/api/auth/login"), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ name, password }),
  });
  const x = (await r.json().catch(() => ({ error: "服务器没响应" }))) as {
    uid?: number;
    name?: string;
    role?: "admin" | "user";
    error?: string;
  };
  if (!r.ok || !x.uid || !x.name) throw new Error(x.error || "登录失败");
  clearPendingServerLogout();
  stopSync();
  clearLeaseTimer();
  await syncSwGate(x.uid, 0);
  selectLearner({ uid: x.uid, name: x.name, role: x.role === "admin" ? "admin" : "user" }, true);
  return { uid: x.uid, name: x.name, role: x.role || "user" };
}

export async function applyAccount(name: string, password: string, note = "") {
  const r = await fetch(withBase("/api/auth/apply"), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ name, password, note }),
  });
  const x = (await r.json().catch(() => ({ error: "服务器没响应" }))) as {
    pending?: boolean;
    message?: string;
    error?: string;
  };
  if (!r.ok) throw new Error(x.error || "提交申请失败");
  return x.message || "申请已提交，等待管理员同意后即可登录";
}

export async function changePassword(oldPassword: string, newPassword: string) {
  const r = await fetch(withBase("/api/auth/password"), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ old_password: oldPassword, new_password: newPassword }),
  });
  const x = (await r.json().catch(() => ({ error: "服务器没响应" }))) as { ok?: boolean; error?: string };
  if (!r.ok) throw new Error(x.error || "修改密码失败");
}

export async function enableOfflineLease(): Promise<OfflineLeaseRecord> {
  const r = await fetch(withBase("/api/auth/offline-lease"), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ deviceId: getDeviceId() }),
  });
  const x = (await r.json().catch(() => ({ error: "服务器没响应" }))) as OfflineLeaseRecord & { error?: string };
  if (!r.ok || !x.lease) throw new Error(x.error || "无法签发离线许可");
  saveOfflineLease(x);
  return x;
}

export async function disableOfflineLease() {
  if (learnerUid) clearOfflineLease(learnerUid);
  if (me?.offline) {
    await enforceOfflineExpiry();
  } else {
    emit();
  }
}

export function currentOfflineLease() {
  return readOfflineLease(learnerUid);
}

export async function clearProtectedCaches() {
  if (typeof caches === "undefined") return;
  for (const name of ["content", "listening", "paper-data", "word-audio", "indexes", "pdf-assets"]) {
    await caches.delete(name).catch(() => {});
  }
}

export async function signOut(opts: { clearCache?: boolean; clearLocalAccount?: boolean; logoutAll?: boolean } = {}) {
  const endpoint = opts.logoutAll ? "/api/auth/logout-all" : "/api/auth/logout";
  const r = await fetch(withBase(endpoint), { method: "POST", headers: authHeaders(false) }).catch(() => null);
  if (opts.logoutAll && !r?.ok) throw new Error("全设备下线需要联网后才能生效");
  if (!opts.logoutAll) {
    if (r?.ok || r?.status === 401) clearPendingServerLogout();
    else markPendingServerLogout();
  } else {
    clearPendingServerLogout();
  }
  stopSync();
  clearLeaseTimer();
  const prevUid = learnerUid;
  if (prevUid) clearOfflineLease(prevUid);
  await clearSwGate();
  if (opts.clearCache) await clearProtectedCaches();
  if (opts.clearLocalAccount && prevUid) {
    try {
      await db.delete();
      for (const k of learnerStorage.keys()) learnerStorage.removeItem(k);
    } catch {
      // ignore cleanup error
    }
    try {
      void indexedDB.deleteDatabase(databaseName(`u:${prevUid}`));
    } catch {
      // ignore
    }
  }
  await lockOfflineSession();
  me = null;
  meP = null;
  emit();
  selectLearner(null, true);
}

addEventListener("online", () => {
  if (!meP || !sessionConfirmed() || !me || me.offline) {
    void loadMe(true);
  }
});

addEventListener("offline", () => {
  if (!hasPendingServerLogout() && learnerUid) {
    void fallbackOfflineOrLock();
  }
});

addEventListener("yz-lease-revoked", () => {
  if (hasPendingServerLogout() || !sessionConfirmed() || isOfflineSession() || me?.offline) {
    void enforceOfflineExpiry();
  } else {
    emit();
  }
});
