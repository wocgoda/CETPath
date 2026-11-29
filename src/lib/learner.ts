import { BASE, withBase } from "./base";

export type LearnerIdentity = {
  uid: number;
  name: string;
  role: "admin" | "user";
};

export type OfflineLeaseRecord = {
  lease: string;
  pub?: JsonWebKey;
  uid: number;
  name: string;
  role: "admin" | "user";
  deviceId: string;
  tv: number;
  iat: number;
  exp: number;
};

export type LegacyClaim = {
  uid: number;
  name: string;
  at: number;
  status?: "migrating" | "done";
};

const activeKey = `cetpath:${BASE}:active_user`;
const legacyActiveKey = `cetpath:${BASE}:active`;
const deviceKey = `cetpath:${BASE}:device_id`;
const leasePrefix = `cetpath:${BASE}:lease:`;
const leasePubKey = `cetpath:${BASE}:lease_pub`;
const pendingLogoutKey = `cetpath:${BASE}:pending_logout`;
const claimPrefix = `cetpath:${BASE}:legacy_claim:`;
const swGateCacheName = "cet-sw-gate";
const swGateUrl = "/_sw_gate";
const prefix = `cetpath:${BASE}:storage:`;

const memory = new Map<string, string>();
const memoryStore = {
  getItem: (k: string) => memory.get(k) ?? null,
  setItem: (k: string, v: string) => {
    memory.set(k, v);
  },
  removeItem: (k: string) => {
    memory.delete(k);
  },
};
const store = (() => {
  try {
    const s = window.localStorage;
    const probe = `${prefix}probe`;
    s.setItem(probe, "1");
    s.removeItem(probe);
    return s;
  } catch {
    return memoryStore;
  }
})();

export const temporaryStorage = store === memoryStore;
export let learnerUid = 0;
export let learnerName = "";
export let learnerRole: "admin" | "user" | "" = "";
/** 兼容旧引用：已登录为 `u:${uid}`，未登录为空串 */
export let learner = "";
let confirmed = false;
let offlineActive = false;
let storageBound = false;

export function getDeviceId(): string {
  let id = store.getItem(deviceKey) || "";
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    id = "dev-" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    store.setItem(deviceKey, id);
  }
  return id;
}

function readStoredActive(): LearnerIdentity | null {
  try {
    const raw = store.getItem(activeKey);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<LearnerIdentity>;
    if (typeof d.uid === "number" && d.uid > 0 && typeof d.name === "string" && d.name) {
      return { uid: d.uid, name: d.name, role: d.role === "admin" ? "admin" : "user" };
    }
  } catch {
    // ignore corrupt active record
  }
  return null;
}

function setMemoryIdentity(id: LearnerIdentity | null) {
  learnerUid = id?.uid ?? 0;
  learnerName = id?.name ?? "";
  learnerRole = id?.role ?? "";
  learner = id ? `u:${id.uid}` : "";
}

function fromB64Url(s: string): Uint8Array {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function syncSwGate(uid: number, exp: number, preview = false) {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(swGateCacheName);
    await cache.put(
      swGateUrl,
      new Response(JSON.stringify({ uid, exp, preview: preview ? 1 : 0 }), {
        headers: { "Content-Type": "application/json" },
      }),
    );
  } catch {
    // ignore CacheStorage unavailability
  }
}

export async function clearSwGate() {
  if (typeof caches === "undefined") return;
  try {
    await caches.delete(swGateCacheName);
  } catch {
    // ignore
  }
}

export const markPendingServerLogout = () => store.setItem(pendingLogoutKey, "1");
export const hasPendingServerLogout = () => store.getItem(pendingLogoutKey) === "1";
export const clearPendingServerLogout = () => store.removeItem(pendingLogoutKey);

function readPinnedLeasePub(): JsonWebKey | null {
  try {
    const raw = store.getItem(leasePubKey);
    if (!raw) return null;
    const jwk = JSON.parse(raw) as JsonWebKey;
    return jwk?.kty === "EC" && jwk.crv === "P-256" && jwk.x && jwk.y ? jwk : null;
  } catch {
    return null;
  }
}

export function readOfflineLease(uid = learnerUid): OfflineLeaseRecord | null {
  if (!uid) return null;
  try {
    const raw = store.getItem(`${leasePrefix}u:${uid}`);
    if (!raw) return null;
    const d = JSON.parse(raw) as OfflineLeaseRecord;
    if (d && typeof d.uid === "number" && d.uid === uid && d.deviceId === getDeviceId() && typeof d.exp === "number" && typeof d.iat === "number") {
      return d;
    }
  } catch {
    // ignore corrupt lease
  }
  return null;
}

export function hasValidOfflineLease(uid = learnerUid, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const l = readOfflineLease(uid);
  if (!l || typeof l.lease !== "string" || !l.lease.includes(".")) return false;
  return l.exp > nowSec && l.iat <= nowSec + 300;
}

/**
 * 浏览器端个人设备 24 小时离线许可校验：校验服务端固定公钥的 ES256 签名与字段一致性。
 * 注意安全边界：浏览器本地存储与设备时钟可被本机持有者通过开发者工具或改系统时间修改，
 * 因此离线许可仅作为“个人设备防误用/限时便利离线”控制，不构成强 DRM；共用平板禁止开启。
 */
export async function verifyOfflineLeaseRecord(rec: OfflineLeaseRecord | null, nowSec = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!rec || rec.uid <= 0 || rec.deviceId !== getDeviceId()) return false;
  if (!(rec.exp > nowSec && rec.iat <= nowSec + 300)) return false;
  if (typeof rec.lease !== "string") return false;
  const parts = rec.lease.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const jwk = readPinnedLeasePub();
  if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) return false;
  if (!globalThis.crypto?.subtle) return false;
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromB64Url(parts[0]))) as Partial<OfflineLeaseRecord>;
    if (
      payload.uid !== rec.uid ||
      payload.name !== rec.name ||
      payload.role !== rec.role ||
      payload.deviceId !== rec.deviceId ||
      payload.tv !== rec.tv ||
      payload.iat !== rec.iat ||
      payload.exp !== rec.exp
    ) {
      return false;
    }
    const sigBytes = fromB64Url(parts[1]);
    if (sigBytes.byteLength !== 64) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const msgBytes = new TextEncoder().encode(parts[0]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sigBytes as BufferSource, msgBytes as BufferSource);
  } catch {
    return false;
  }
}

export function pinLeasePub(jwk?: JsonWebKey | null) {
  if (jwk?.kty === "EC" && jwk.crv === "P-256" && jwk.x && jwk.y) {
    store.setItem(leasePubKey, JSON.stringify(jwk));
  }
}

export function saveOfflineLease(rec: OfflineLeaseRecord) {
  if (!rec?.uid || rec.deviceId !== getDeviceId()) return;
  pinLeasePub(rec.pub);
  store.setItem(`${leasePrefix}u:${rec.uid}`, JSON.stringify(rec));
}

export function clearOfflineLease(uid = learnerUid) {
  if (!uid) return;
  store.removeItem(`${leasePrefix}u:${uid}`);
  if (uid === learnerUid) offlineActive = false;
}

export async function confirmOnlineSession(id: LearnerIdentity, leasePub?: JsonWebKey) {
  pinLeasePub(leasePub);
  setMemoryIdentity(id);
  store.setItem(activeKey, JSON.stringify(id));
  confirmed = true;
  offlineActive = false;
  await syncSwGate(id.uid, 0);
}

/** 联网状态下遇断网或 5xx 降级：若已校验过本设备有效离线许可，原地切换到受到期定时锁监管的离线态 */
export async function enterOfflineSession(id: LearnerIdentity, expSec: number) {
  setMemoryIdentity(id);
  store.setItem(activeKey, JSON.stringify(id));
  confirmed = false;
  offlineActive = true;
  await syncSwGate(id.uid, expSec);
}

export async function lockOfflineSession() {
  store.removeItem(activeKey);
  setMemoryIdentity(null);
  confirmed = false;
  offlineActive = false;
  await clearSwGate();
}

export const isOfflineSession = () => offlineActive;
export const sessionConfirmed = () => confirmed;
export const canUseProtectedCache = () =>
  import.meta.env.VITE_PREVIEW === "1" || (learnerUid > 0 && (confirmed || (offlineActive && hasValidOfflineLease(learnerUid))));

export function selectLearner(id: LearnerIdentity | null, home = false) {
  const prevUid = learnerUid;
  if (id) store.setItem(activeKey, JSON.stringify(id));
  else store.removeItem(activeKey);
  if ((id?.uid ?? 0) !== prevUid || home) {
    if (home) location.replace(withBase(id ? "/" : "/welcome"));
    else location.reload();
  }
}

export async function initializeLearner() {
  if (import.meta.env.VITE_PREVIEW === "1") {
    setMemoryIdentity(null);
    await syncSwGate(0, 0, true);
    return;
  }
  const saved = readStoredActive();
  if (!storageBound) {
    storageBound = true;
    addEventListener("storage", (event) => {
      if (event.key === activeKey || event.key === null) {
        const next = readStoredActive();
        if ((next?.uid ?? 0) !== learnerUid) location.reload();
      }
      if (learnerUid && (event.key === `${leasePrefix}u:${learnerUid}` || event.key === null) && !event.newValue) {
        offlineActive = false;
        dispatchEvent(new Event("yz-lease-revoked"));
      }
      if (event.key === pendingLogoutKey && event.newValue === "1") {
        dispatchEvent(new Event("yz-lease-revoked"));
      }
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    // 若用户上次是在离线状态点击“退出此设备”，恢复联网后先撤销服务端会话 Cookie，禁止自动回登原账号
    if (hasPendingServerLogout()) {
      try {
        const lr = await fetch(withBase("/api/auth/logout"), {
          method: "POST",
          headers: { "X-Requested-With": "cetpath" },
          signal: controller.signal,
        });
        if (lr.ok || lr.status === 401) clearPendingServerLogout();
      } catch {
        // 仍离线时继续保持登出状态，等下次联网再清理服务端 Cookie
      }
      await lockOfflineSession();
      return;
    }

    const r = await fetch(withBase("/api/auth/me"), { cache: "no-store", signal: controller.signal });
    if (r.status === 401) {
      if (saved?.uid) clearOfflineLease(saved.uid);
      await lockOfflineSession();
      confirmed = true;
      return;
    }
    if (r.ok) {
      const account = (await r.json()) as Partial<LearnerIdentity> & { leasePub?: JsonWebKey };
      if (typeof account.uid === "number" && account.uid > 0 && typeof account.name === "string") {
        const id: LearnerIdentity = { uid: account.uid, name: account.name, role: account.role === "admin" ? "admin" : "user" };
        await confirmOnlineSession(id, account.leasePub);
        return;
      }
    }
  } catch {
    // 断网或服务端暂时不可达：仅在本人设备持有签名有效且未到期的离线许可时才允许临时离线学习
  } finally {
    clearTimeout(timeout);
  }

  const lease = saved ? readOfflineLease(saved.uid) : null;
  if (saved && lease && hasValidOfflineLease(saved.uid) && (await verifyOfflineLeaseRecord(lease))) {
    setMemoryIdentity(saved);
    confirmed = false;
    offlineActive = true;
    await syncSwGate(saved.uid, lease.exp);
  } else {
    if (saved?.uid) clearOfflineLease(saved.uid);
    await lockOfflineSession();
  }
}

export function databaseName(scopeKey: string) {
  if (import.meta.env.VITE_PREVIEW === "1" && !scopeKey) return "yingyu-zhidao:preview";
  if (!scopeKey) return `yingyu-zhidao:${BASE}:locked`;
  return `yingyu-zhidao:${BASE}:${scopeKey}`;
}

const legacyKey = (k: string) => /^(yz[-.]|yy-sidebar-collapsed$)/.test(k);

function allStoreKeys(): string[] {
  if (temporaryStorage) return [...memory.keys()];
  const s = store as Storage;
  if (typeof s.key === "function" && typeof s.length === "number") {
    const keys: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k !== null) keys.push(k);
    }
    return keys;
  }
  return Object.keys(store);
}

/** 检查旧版（无主共享库 / 旧访客库 / 旧按用户名分桶库），只读扫描不修改 */
export function legacyStorageCandidates(): { dbName: string; storagePrefix: string; label: string }[] {
  const out: { dbName: string; storagePrefix: string; label: string }[] = [
    { dbName: "yingyu-zhidao", storagePrefix: "", label: "早期本机共享库（yingyu-zhidao）" },
    { dbName: `yingyu-zhidao:${BASE}::guest`, storagePrefix: `${prefix}:guest:`, label: "旧版访客记录" },
  ];
  const oldActive = store.getItem(legacyActiveKey);
  if (oldActive && !oldActive.startsWith("u:")) {
    out.push({ dbName: `yingyu-zhidao:${BASE}:${oldActive}`, storagePrefix: `${prefix}${oldActive}:`, label: `旧按用户名分库（${oldActive}）` });
  }
  const seen = new Set(out.map((x) => x.dbName));
  if (!temporaryStorage) {
    const p = prefix;
    for (const k of allStoreKeys()) {
      if (!k.startsWith(p)) continue;
      const rest = k.slice(p.length);
      const colon = rest.indexOf(":");
      if (colon <= 0) continue;
      const bucket = rest.slice(0, colon);
      if (bucket === "u" || bucket === ":guest") continue;
      const dbName = `yingyu-zhidao:${BASE}:${bucket}`;
      if (!seen.has(dbName)) {
        seen.add(dbName);
        out.push({ dbName, storagePrefix: `${p}${bucket}:`, label: `旧分库（${bucket}）` });
      }
    }
  }
  return out;
}

export function readLegacyClaim(dbName: string): LegacyClaim | null {
  try {
    const raw = store.getItem(`${claimPrefix}${dbName}`);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<LegacyClaim>;
    if (typeof d.uid === "number" && d.uid > 0 && typeof d.name === "string") {
      return {
        uid: d.uid,
        name: d.name,
        at: Number(d.at || 0),
        status: d.status === "migrating" ? "migrating" : "done",
      };
    }
  } catch {
    // ignore corrupt claim
  }
  return null;
}

export function bindLegacyClaim(dbName: string, uid: number, name: string, status: "migrating" | "done" = "done") {
  store.setItem(`${claimPrefix}${dbName}`, JSON.stringify({ uid, name, at: Date.now(), status }));
}

export function isLegacyMigrated(dbName: string): boolean {
  return !!readLegacyClaim(dbName);
}

export function storageFor(scopeKey: string, overridePrefix?: string) {
  const legacy = overridePrefix === "";
  const scope = overridePrefix !== undefined ? overridePrefix : scopeKey ? `${prefix}${scopeKey}:` : `${prefix}:locked:`;
  const key = (k: string) => (legacy ? k : scope + k);
  return {
    getItem: (k: string) => store.getItem(key(k)),
    setItem: (k: string, v: string) => store.setItem(key(k), v),
    removeItem: (k: string) => store.removeItem(key(k)),
    keys() {
      const keys = allStoreKeys();
      return legacy ? keys.filter(legacyKey) : keys.filter((k) => k.startsWith(scope)).map((k) => k.slice(scope.length));
    },
  };
}
