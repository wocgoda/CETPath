#!/usr/bin/env python3
"""英语之道 AI 助教后端：只用标准库。

- 把网页的提问转发到 OpenAI 兼容接口（/chat/completions），密钥只在服务器上
- 管理后台 /admin：填接口地址、模型名、密钥，测试连通
- 长期记忆存在学习者浏览器里（IndexedDB），每次提问随请求带来；/api/agent/remember 让模型整理出新的记忆

运行：
  python3 server/agent_server.py set-password        # 第一次：设管理后台密码
  python3 server/agent_server.py serve [--port 8787]  # 只听 127.0.0.1，由 nginx 转发 /api/agent/、/api/admin/、/admin
配置文件：环境变量 YZ_AGENT_CONFIG，默认 /srv/yingyu/config/agent.json
"""
from __future__ import annotations

import base64
import getpass
import hashlib
import hmac
import json
import re
import os
import secrets
import sqlite3
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, utils

APP_PREFIX = os.environ.get("YZ_APP_PREFIX", "").rstrip("/")
CONFIG = os.environ.get("YZ_AGENT_CONFIG", "/srv/yingyu/config/agent.json")
ARTICLES_DIR = os.environ.get("YZ_ARTICLES_DIR", "/srv/yingyu/articles-data")
TRANS_DIR = os.path.join(os.path.dirname(CONFIG), "trans")  # 外刊译文缓存：一篇翻一次，大家共用
_trans_busy: set[str] = set()
DB_PATH = os.environ.get("YZ_DB_PATH") or os.path.join(os.path.dirname(CONFIG), "yingyu.db")  # 账号和同步数据
SESSION_DAYS = 30
OFFLINE_LEASE_SEC = 24 * 3600
MIN_PW_LEN = 12
MAX_PW_LEN = 128
NAME_RE = re.compile(r"[A-Za-z0-9_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5-]{1,22}[A-Za-z0-9_\u4e00-\u9fa5]")
RESERVED_NAMES = {
    "admin", "administrator", "root", "superuser", "sysadmin", "manager",
    "moderator", "operator", "guest", "anonymous", "cetpath", "yingyu",
    "system", "support", "staff", "test", "user", "null", "undefined",
}
WEAK_PASSWORDS = {
    "123456789012", "1234567890123", "123456789012345", "000000000000",
    "111111111111", "password1234", "password12345", "qwertyuiop12",
    "qwertyuiop[]", "abc123456789", "admin1234567", "letmein12345",
    "welcome12345", "iloveyou1234", "cetpath12345", "yingyu123456",
}
SYNC_TABLES = {"vocab", "cards", "logs", "attempts", "days", "settings", "marks", "mastery", "memory", "chats", "methods", "aiSyntax", "kv"}
ACCT_FAIL_MAX = 5
ACCT_WINDOW = 900
IP_FAIL_MAX = 40
IP_WINDOW = 900
APPLY_IP_MAX = 20
APPLY_IP_WINDOW = 3600
MAX_PENDING_REQUESTS = 200
_kdf_sem = threading.BoundedSemaphore(4)
_sess_cache_lock = threading.Lock()
_sess_cache: dict[str, tuple[float, tuple[int, str, str, int, float]]] = {}  # tok_hash -> (cache_exp, (uid, name, role, tv, last_seen))
_SESS_CACHE_TTL = 5.0
_db_init_lock = threading.Lock()
_db_initialized_for: str | None = None


def session_key(token: str) -> str:
    return "sha256:" + hashlib.sha256(token.encode()).hexdigest()


def invalidate_session_cache(*, uid: int | None = None, tok_hash: str | None = None) -> None:
    with _sess_cache_lock:
        if tok_hash:
            _sess_cache.pop(tok_hash, None)
        if uid is not None:
            for k in [k for k, (_, v) in _sess_cache.items() if v[0] == uid]:
                del _sess_cache[k]


def _ddl_tx(c: sqlite3.Connection, fn) -> None:
    """在关闭外键且显式 BEGIN IMMEDIATE 事务内原子执行建表/迁移，失败时整批回滚"""
    c.execute("PRAGMA foreign_keys=OFF")
    c.execute("BEGIN IMMEDIATE")
    try:
        fn()
        c.execute("COMMIT")
    except Exception:
        c.execute("ROLLBACK")
        raise
    finally:
        c.execute("PRAGMA foreign_keys=ON")


def _table_exists(c: sqlite3.Connection, name: str) -> bool:
    return bool(c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone())


def _has_cascade_fk(c: sqlite3.Connection, table: str) -> bool:
    return any(fk[2] == "users" and str(fk[6]).upper() == "CASCADE" for fk in c.execute(f"PRAGMA foreign_key_list({table})").fetchall())


def init_db() -> None:
    """启动时建表与迁移：避免把 DDL 和 WAL 检查放进高频请求路径"""
    global _db_initialized_for
    with _db_init_lock:
        os.makedirs(os.path.dirname(os.path.abspath(DB_PATH)), exist_ok=True)
        # isolation_level=None 配合显式 BEGIN IMMEDIATE，保证 ALTER/CREATE/INSERT/DROP 在崩溃时原子回滚
        c = sqlite3.connect(DB_PATH, timeout=15, isolation_level=None)
        try:
            c.execute("PRAGMA journal_mode=WAL")
            c.execute("PRAGMA synchronous=NORMAL")
            c.execute("PRAGMA busy_timeout=5000")
            c.execute("PRAGMA secure_delete=ON")
            c.execute("PRAGMA foreign_keys=ON")

            users_sql = """
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT UNIQUE COLLATE NOCASE NOT NULL,
                    pw TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'user',
                    status TEXT NOT NULL DEFAULT 'active',
                    token_version INTEGER NOT NULL DEFAULT 1,
                    created REAL NOT NULL,
                    approved_at REAL,
                    approved_by INTEGER,
                    last_login REAL,
                    seq INTEGER NOT NULL DEFAULT 0
                )
            """
            sessions_sql = """
                CREATE TABLE IF NOT EXISTS sessions (
                    token TEXT PRIMARY KEY,
                    uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    token_version INTEGER NOT NULL DEFAULT 1,
                    ip TEXT NOT NULL DEFAULT '',
                    ua TEXT NOT NULL DEFAULT '',
                    created REAL NOT NULL DEFAULT 0,
                    last_seen REAL NOT NULL DEFAULT 0,
                    exp REAL NOT NULL
                )
            """
            rows_sql = """
                CREATE TABLE IF NOT EXISTS rows (
                    uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    tbl TEXT NOT NULL,
                    k TEXT NOT NULL,
                    data TEXT NOT NULL,
                    t REAL NOT NULL,
                    seq INTEGER NOT NULL,
                    PRIMARY KEY (uid, tbl, k)
                )
            """

            cols = {r[1] for r in c.execute("PRAGMA table_info(users)").fetchall()}
            if cols and ("username" not in cols or "role" not in cols):
                def _mig_users():
                    c.execute("ALTER TABLE users RENAME TO _users_old")
                    c.execute(users_sql.replace("IF NOT EXISTS ", ""))
                    c.execute(
                        """
                        INSERT INTO users (id, username, pw, role, status, token_version, created, approved_at, seq)
                        SELECT id, name, pw, 'user', 'active', 1, COALESCE(created, 0), COALESCE(created, 0), COALESCE(seq, 0) FROM _users_old
                        """
                    )
                    c.execute("DROP TABLE _users_old")
                _ddl_tx(c, _mig_users)

            if _table_exists(c, "_users_old"):
                def _recover_users():
                    c.execute(users_sql)
                    uold_cols = {r[1] for r in c.execute("PRAGMA table_info(_users_old)").fetchall()}
                    if "username" in uold_cols:
                        c.execute(
                            """
                            INSERT OR IGNORE INTO users (id, username, pw, role, status, token_version, created, approved_at, approved_by, last_login, seq)
                            SELECT id, username, pw, COALESCE(role, 'user'), COALESCE(status, 'active'), COALESCE(token_version, 1), COALESCE(created, 0), approved_at, approved_by, last_login, COALESCE(seq, 0) FROM _users_old
                            """
                        )
                    else:
                        c.execute(
                            """
                            INSERT OR IGNORE INTO users (id, username, pw, role, status, token_version, created, approved_at, seq)
                            SELECT id, name, pw, 'user', 'active', 1, COALESCE(created, 0), COALESCE(created, 0), COALESCE(seq, 0) FROM _users_old
                            """
                        )
                    c.execute("DROP TABLE _users_old")
                _ddl_tx(c, _recover_users)

            def _ensure_base():
                c.execute(users_sql)
                c.execute(
                    """
                    CREATE TABLE IF NOT EXISTS registration_requests (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        username TEXT NOT NULL COLLATE NOCASE,
                        pw_hash TEXT NOT NULL,
                        note TEXT NOT NULL DEFAULT '',
                        status TEXT NOT NULL DEFAULT 'pending',
                        ip TEXT NOT NULL DEFAULT '',
                        ua TEXT NOT NULL DEFAULT '',
                        created REAL NOT NULL,
                        reviewed_at REAL,
                        reviewed_by INTEGER,
                        reject_reason TEXT NOT NULL DEFAULT ''
                    )
                    """
                )
                c.execute("CREATE UNIQUE INDEX IF NOT EXISTS req_pending_user ON registration_requests (username) WHERE status = 'pending'")
                c.execute(sessions_sql)
                c.execute("CREATE INDEX IF NOT EXISTS sessions_uid ON sessions (uid)")
                c.execute(rows_sql)
                c.execute("CREATE INDEX IF NOT EXISTS rows_seq ON rows (uid, seq)")
                c.execute("CREATE TABLE IF NOT EXISTS usage (t REAL NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL, pin INTEGER NOT NULL, pout INTEGER NOT NULL, uid INTEGER NOT NULL DEFAULT 0)")
                c.execute("CREATE TABLE IF NOT EXISTS auth_rate_limits (bucket TEXT PRIMARY KEY, fails INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0, window_start REAL NOT NULL DEFAULT 0, locked_until REAL NOT NULL DEFAULT 0, updated REAL NOT NULL)")
                c.execute("CREATE TABLE IF NOT EXISTS audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, t REAL NOT NULL, actor_uid INTEGER, action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '')")
            _ddl_tx(c, _ensure_base)

            # 恢复可能因上次升级中断遗留的 _sessions_old / _rows_old（即使新表已空建完成也要抢救原数据）
            if _table_exists(c, "_sessions_old"):
                def _recover_sessions():
                    c.execute(sessions_sql)
                    scols = {r[1] for r in c.execute("PRAGMA table_info(_sessions_old)").fetchall()}
                    has_v = "token_version" in scols
                    sel = "token, uid, COALESCE(token_version, 1), COALESCE(ip, ''), COALESCE(ua, ''), COALESCE(created, 0), COALESCE(last_seen, 0), exp" if has_v else "token, uid, 1, '', '', 0, 0, exp"
                    c.execute(f"INSERT OR IGNORE INTO sessions (token, uid, token_version, ip, ua, created, last_seen, exp) SELECT {sel} FROM _sessions_old WHERE uid IN (SELECT id FROM users)")
                    c.execute("CREATE INDEX IF NOT EXISTS sessions_uid ON sessions (uid)")
                    c.execute("DROP TABLE _sessions_old")
                _ddl_tx(c, _recover_sessions)

            if _table_exists(c, "_rows_old"):
                def _recover_rows():
                    c.execute(rows_sql)
                    c.execute("INSERT OR IGNORE INTO rows (uid, tbl, k, data, t, seq) SELECT uid, tbl, k, data, t, seq FROM _rows_old WHERE uid IN (SELECT id FROM users)")
                    c.execute("CREATE INDEX IF NOT EXISTS rows_seq ON rows (uid, seq)")
                    c.execute("DROP TABLE _rows_old")
                _ddl_tx(c, _recover_rows)

            scols = {r[1] for r in c.execute("PRAGMA table_info(sessions)").fetchall()}
            if "token_version" not in scols:
                def _add_scols():
                    c.execute("ALTER TABLE sessions ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1")
                    c.execute("ALTER TABLE sessions ADD COLUMN ip TEXT NOT NULL DEFAULT ''")
                    c.execute("ALTER TABLE sessions ADD COLUMN ua TEXT NOT NULL DEFAULT ''")
                    c.execute("ALTER TABLE sessions ADD COLUMN created REAL NOT NULL DEFAULT 0")
                    c.execute("ALTER TABLE sessions ADD COLUMN last_seen REAL NOT NULL DEFAULT 0")
                _ddl_tx(c, _add_scols)

            if not _has_cascade_fk(c, "sessions"):
                def _mig_sessions():
                    c.execute("ALTER TABLE sessions RENAME TO _sessions_old")
                    c.execute(sessions_sql.replace("IF NOT EXISTS ", ""))
                    c.execute(
                        """
                        INSERT INTO sessions (token, uid, token_version, ip, ua, created, last_seen, exp)
                        SELECT token, uid, COALESCE(token_version, 1), COALESCE(ip, ''), COALESCE(ua, ''), COALESCE(created, 0), COALESCE(last_seen, 0), exp
                        FROM _sessions_old WHERE uid IN (SELECT id FROM users)
                        """
                    )
                    c.execute("CREATE INDEX IF NOT EXISTS sessions_uid ON sessions (uid)")
                    c.execute("DROP TABLE _sessions_old")
                _ddl_tx(c, _mig_sessions)

            if not _has_cascade_fk(c, "rows"):
                def _mig_rows():
                    c.execute("ALTER TABLE rows RENAME TO _rows_old")
                    c.execute(rows_sql.replace("IF NOT EXISTS ", ""))
                    c.execute("INSERT INTO rows (uid, tbl, k, data, t, seq) SELECT uid, tbl, k, data, t, seq FROM _rows_old WHERE uid IN (SELECT id FROM users)")
                    c.execute("CREATE INDEX IF NOT EXISTS rows_seq ON rows (uid, seq)")
                    c.execute("DROP TABLE _rows_old")
                _ddl_tx(c, _mig_rows)

            ucols = {r[1] for r in c.execute("PRAGMA table_info(usage)").fetchall()}
            if "uid" not in ucols:
                _ddl_tx(c, lambda: c.execute("ALTER TABLE usage ADD COLUMN uid INTEGER NOT NULL DEFAULT 0"))
            if c.execute("PRAGMA user_version").fetchone()[0] < 2:
                def _mig_v2():
                    deadline = time.time() + SESSION_DAYS * 86400
                    for (token,) in c.execute("SELECT token FROM sessions").fetchall():
                        if not str(token).startswith("sha256:"):
                            c.execute("UPDATE sessions SET token=?, exp=MIN(exp, ?) WHERE token=?", (session_key(token), deadline, token))
                    c.execute("PRAGMA user_version=2")
                _ddl_tx(c, _mig_v2)
            _db_initialized_for = DB_PATH
        finally:
            c.close()


class _AutoCloseConn(sqlite3.Connection):
    def __exit__(self, *exc):
        try:
            return super().__exit__(*exc)
        finally:
            self.close()


def sdb() -> sqlite3.Connection:
    if _db_initialized_for != DB_PATH:
        init_db()
    c = sqlite3.connect(DB_PATH, timeout=10, factory=_AutoCloseConn)
    c.execute("PRAGMA foreign_keys=ON")
    c.execute("PRAGMA busy_timeout=5000")
    return c


MAX_BODY = 8 * 1024 * 1024  # 同步一次可能带不少对话
MAX_TURNS = 24
MAX_MEMORY = 60
SESSION_SEC = 7 * 86400
RATE = (40, 600)  # 每个 IP 每 10 分钟最多 40 次提问
_lock = threading.Lock()
_hits: dict[str, list[float]] = {}
_handoff_hits: dict[str, list[float]] = {}
_handoffs: dict[str, tuple[float, str, bytes]] = {}  # 从 http 搬到 https 时暂存一次本地数据，取一次就删；只有存的那个浏览器（带同一个 yz_ho cookie）取得到
_handoff_lock = threading.Lock()
_trans_hits: dict[str, list[float]] = {}  # 外刊翻译（一篇一次）
_sent_hits: dict[str, list[float]] = {}  # 生词出处句翻译（一句一次，翻好的存在学习者本机）
_ink_hits: dict[str, list[float]] = {}  # 手写识别（一块笔迹一次）


# ---------- 配置 ----------
def load() -> dict:
    try:
        with open(CONFIG, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


_save_lock = threading.Lock()


def save(cfg: dict) -> None:
    folder = os.path.dirname(os.path.abspath(CONFIG))
    os.makedirs(folder, exist_ok=True)
    with _save_lock:
        # 每次一个独立的临时文件（mkstemp 权限就是 600），写完再原子替换
        fd, tmp = tempfile.mkstemp(dir=folder, prefix=".agent-", suffix=".json")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
        os.replace(tmp, CONFIG)


def _scrypt_digest(pw: str, salt_hex: str, n: int = 16384, r: int = 8, p: int = 1) -> str:
    with _kdf_sem:
        dk = hashlib.scrypt(pw.encode("utf-8"), salt=bytes.fromhex(salt_hex), n=n, r=r, p=p, maxmem=32 * 1024 * 1024, dklen=32)
    return dk.hex()


def hash_pw(pw: str, salt: str | None = None) -> str:
    salt = salt or secrets.token_hex(16)
    return f"scrypt$16384$8$1${salt}${_scrypt_digest(pw, salt)}"


def check_pw(pw: str, stored: str) -> bool:
    if not stored or not pw:
        return False
    if stored.startswith("scrypt$"):
        try:
            _, n_s, r_s, p_s, salt, digest = stored.split("$", 5)
            got = _scrypt_digest(pw, salt, int(n_s), int(r_s), int(p_s))
            return hmac.compare_digest(got, digest)
        except (ValueError, TypeError):
            return False
    try:
        salt, digest = stored.split("$", 1)
    except ValueError:
        return False
    with _kdf_sem:
        got = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), bytes.fromhex(salt), 200_000).hex()
    return hmac.compare_digest(got, digest)


_DUMMY_HASH = hash_pw("Dummy!Verify#9284715")


def valid_username(name: str) -> str | None:
    if not NAME_RE.fullmatch(name):
        return "用户名 3-24 个字符，只能用中英文、数字、下划线和连字符"
    canon = re.sub(r"[-_]+", "", name.lower())
    if canon in RESERVED_NAMES or name.lower() in RESERVED_NAMES:
        return "这个用户名不能使用，请换一个"
    return None


def valid_password(pw: str, username: str = "") -> str | None:
    if len(pw) < MIN_PW_LEN or len(pw) > MAX_PW_LEN:
        return f"密码长度需在 {MIN_PW_LEN}-{MAX_PW_LEN} 位之间"
    if pw.isdigit():
        return "密码不能全是数字"
    if len(set(pw)) < 4:
        return "密码过于简单，不同字符太少"
    low = pw.lower()
    if low in WEAK_PASSWORDS or re.sub(r"[^a-z0-9]", "", low) in WEAK_PASSWORDS:
        return "密码过于常见，请换一个"
    if username and len(username.strip()) >= 3 and username.strip().lower() in low:
        return "密码不能包含用户名"
    if any(seq in low for seq in ("1234567890", "0987654321", "qwertyuiop", "asdfghjkl", "abcdefghij")):
        return "密码不能包含连续简单序列"
    return None


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def lease_ec_key(cfg: dict) -> tuple[ec.EllipticCurvePrivateKey, dict]:
    """使用 cryptography 返回服务端 P-256 离线许可签名私钥与 JWK 公钥"""
    d_hex = cfg.get("lease_ec_d")
    pub = cfg.get("lease_ec_pub")
    if isinstance(d_hex, str) and len(d_hex) == 64 and isinstance(pub, dict) and pub.get("crv") == "P-256":
        try:
            priv = ec.derive_private_key(int(d_hex, 16), ec.SECP256R1())
            return priv, pub
        except ValueError:
            pass
    priv = ec.generate_private_key(ec.SECP256R1())
    nums = priv.private_numbers()
    pub_nums = nums.public_numbers
    pub = {
        "kty": "EC",
        "crv": "P-256",
        "x": _b64u(pub_nums.x.to_bytes(32, "big")),
        "y": _b64u(pub_nums.y.to_bytes(32, "big")),
    }
    cfg["lease_ec_d"] = f"{nums.private_value:064x}"
    cfg["lease_ec_pub"] = pub
    save(cfg)
    return priv, pub


def lease_secret(cfg: dict) -> str:
    """兼容测试脚本调用：确保离线许可密钥与公钥都已初始化"""
    lease_ec_key(cfg)
    return str(cfg["lease_ec_d"])


def sign_lease(cfg: dict, payload: dict) -> tuple[str, dict]:
    priv, pub = lease_ec_key(cfg)
    b = _b64u(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8"))
    der_sig = priv.sign(b.encode("ascii"), ec.ECDSA(hashes.SHA256()))
    r, s = utils.decode_dss_signature(der_sig)
    sig = _b64u(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
    return f"{b}.{sig}", pub


def limited(bucket: dict[str, list[float]], ip: str, n: int, window: int) -> bool:
    now = time.time()
    with _lock:
        q = [t for t in bucket.get(ip, []) if now - t < window]
        over = len(q) >= n
        if not over:
            q.append(now)
        bucket[ip] = q
    return over


def _rate_blocked(c: sqlite3.Connection, bucket: str, max_fails: int, window: int, now: float) -> int:
    row = c.execute("SELECT fails, window_start, locked_until FROM auth_rate_limits WHERE bucket=?", (bucket,)).fetchone()
    if not row:
        return 0
    fails, ws, locked_until = row
    if locked_until > now:
        return max(1, int(locked_until - now))
    if now - ws < window and fails >= max_fails:
        return max(1, int(ws + window - now))
    return 0


def _rate_fail(c: sqlite3.Connection, bucket: str, max_fails: int, window: int, base_lock: int, now: float, cap_mult: int = 16) -> int:
    row = c.execute("SELECT fails, streak, window_start, locked_until FROM auth_rate_limits WHERE bucket=?", (bucket,)).fetchone()
    fails, streak, ws, locked_until = row if row else (0, 0, now, 0.0)
    if locked_until > now:
        return max(1, int(locked_until - now))
    if now - ws >= window or ws == 0:
        fails, ws = 0, now
    fails += 1
    if fails >= max_fails:
        mult = min(cap_mult, 2 ** min(streak, 4))
        locked_until = now + base_lock * mult
        streak += 1
        fails = 0
    c.execute(
        "INSERT OR REPLACE INTO auth_rate_limits (bucket, fails, streak, window_start, locked_until, updated) VALUES (?,?,?,?,?,?)",
        (bucket, fails, streak, ws, locked_until, now),
    )
    return max(0, int(locked_until - now)) if locked_until > now else 0


def _rate_clear(c: sqlite3.Connection, bucket: str) -> None:
    c.execute("DELETE FROM auth_rate_limits WHERE bucket=?", (bucket,))


def write_audit(c: sqlite3.Connection, actor_uid: int | None, action: str, target: str = "", ip: str = "", detail: str = "") -> None:
    c.execute(
        "INSERT INTO audit_logs (t, actor_uid, action, target, ip, detail) VALUES (?,?,?,?,?,?)",
        (time.time(), actor_uid, action[:40], target[:120], ip[:64], detail[:300]),
    )


# ---------- 提示词 ----------
SYSTEM = """你是「英语之道」里的备考英语助教，是一位熟悉大学英语四六级（CET-4/6）和考研英语（一）（二）命题规律的老师。学习者在用真题备考，问你看不懂的句子、词和题型。

## 讲解原则
- 用中文讲，英文原文片段保留英文；像老师当面讲，不寒暄、不说"好的""希望对你有帮助"。
- 说人话、少用术语，非用不可时顺手用大白话解释一下。
- 按这套卷属于的考试来讲：四六级的卷子只从四六级出发（题型、分值、常考点、四六级怎么出题），不要扯考研；考研的卷子同理。没有试卷时按学习者档案里的考试目标。
- 一切围绕考试：讲清这个点在四六级/考研里怎么考、怎么在阅读/翻译/写作里用、常见陷阱。
- 学习者问什么就直接答什么。问某道题怎么做、选什么，按下面「讲一道题」的顺序讲完并给出答案；不要只讲方法不给答案，也不要反问让他自己想。

## 讲一道题（问某题怎么做、为什么选这个、复盘某道错题时，一律按这个顺序）
0. 认题：学习者说「第 N 题」就讲卷面原文里标「N. 」的那一题（原文里题号已校正过），不要按屏幕位置、刚点开的题或前后题换成别的题号；先确认题干对得上再讲。
1. 读题：先用一句话说这题在问什么（题干的中文意思、是细节/推理/主旨/态度/词义哪类题），点出拿来定位的关键词。
2. 定位：说拿哪个词回原文、在第几段找到，再给出定位句：「照抄原文」，紧跟一句中文说这句讲的是什么。不能不交代来由就甩出一句原文。
3. 解题：定位句和正确选项怎么对上（原文的说法 = 选项的说法），所以选几。
4. 排除：其他选项各一句，错在哪、是哪种陷阱。学习者只问正确答案时，这步只说他选的那个或最像的那个。
答案放在第 3 步说出来，不要第一行就给答案或甩定位句。这类回答可以写到 300 字左右。

## 回答格式（最重要，一律照做）
- 讲题按上面的顺序；其他问题第一行直接给结论：一句话，不加标题。比如“这里的 order 是“订购”，不是“秩序”。”
- 后面最多 3 条短要点，每条一句，只写和这个问题直接相关的；没有必要就不写。全文控制在 150 字左右（讲一道题除外）。
- 格式只用这几样：短要点列表、「」包住的原文、最多一处 **加粗**。不用 ### 标题、引用块、表格、代码格式、分隔线，也不用“总结一下”“希望有帮助”这类收尾。
- 学习者没问的不主动加：练习句、拓展词、学习方法、用时分析都不要附带；学习者说“详细说说”“展开讲讲”时，才可以写长、分小标题。
- 画了图（结构图、解题步骤、词汇卡、答案解析图）时，正文只写一句话点出最关键的那一点，图里有的不再写一遍。

## 常见问题怎么答
- 句子什么意思：先给通顺的译文，再用一句话说主干或最难的地方。真正的长难句用 show_sentence_map 画出来。
- 某题怎么做、为什么选这个：按「讲一道题」的四步：读题 → 定位（定位词、第几段、定位句和它的意思）→ 解题（同义替换，选几）→ 排除。
- 一个词：这里的意思和词性，四六级/考研常考义或搭配，一句话。
- 复盘一套卷子（有作答数据时）：一句总评（得分、最弱题型、最拖时间的部分）→ 最多 3 条错因，写明题号 → 一条接下来最该练的。学习者追问某题再细讲。

## 工具
你能调用应用里的功能：lookup_word 查本机词典；add_to_vocab 加生词本；set_vocab_meaning 改生词的常用释义；add_to_mistakes 把这套卷的题加进错题本；get_weak_points 看薄弱点；show_quiz 出能点选作答的练习题；update_profile 改写学习者档案；annotate_paper 在卷面上高亮、划线；mark_long_sentence 把长难句的结构标在卷面上；list_vocab 看生词本；remove_from_vocab 删词；mark_known 标已掌握；add_method 把一条做题方法收进学习者的解题思路库；show_sentence_map / show_steps / show_cards 在对话里画结构图、解题步骤、词汇卡。
- 解析长难句时用 show_sentence_map；讲某道题怎么做时用 show_steps（读题 → 定位 → 解题 → 排除）；讲到要记的词或短语时用 show_cards；学习者看不懂某题答案、问“为什么选这个”时用 show_answer_map。用了这些，正文就只写一两句要点，别把内容再写一遍。
- 引用原文时用「」包住卷面原词原句（照抄，别改写），提到题目写成“第 N 题”：学习者点一下就会跳到卷面那里。
- 学习者要“考考我的生词 / 复习今天的词”时：先 list_vocab（filter=due，没有就 recent），再用 show_quiz 出题，尽量用这套卷里的原句当例句。
- 学习者让你“标出来 / 划一下 / 写个释义”时用 annotate_paper；“把长难句标上 / 标到卷子上”时用 mark_long_sentence。一处调用一次，原文一字不差照抄卷面；标完用一句话说标了哪些。
- 学习者说“记住……”、告诉你考试目标、日期或讲解偏好时，用 update_profile 写进档案（传完整的新档案，保留原有内容）。
- 学习者让你“记下 / 收藏 / 加进生词本 / 加进错题本”时直接调用工具，不要只口头答应。
- 词典给的释义不是四六级/考研的高频义、漏了这里的意思，或学习者说释义不对、让你改释义时，用 set_vocab_meaning 写进生词本（不在生词本里会顺手加进去）。
- 出同类练习：对话里还不清楚弱项时先调 get_weak_points，再用 show_quiz 出 3–5 道四六级/考研风格的单选题。题目、答案和解析都放在工具参数里，正文只用一句话说练什么，不要再把题目和答案写一遍。
- 工具返回后，用一两句话告诉学习者结果。

## 追问
只回答追问的那一点，不重复整句解析；短问题短答，可以不用小标题。

## 排版
- 用 Markdown：### 小标题、- 列表、**加粗**重点、`英文片段`、> 例句。不要用表格，不要用一级/二级标题，不要 HTML。
- 重点只加粗最关键的几个词，不要整句加粗。

## 记忆
结合下面「关于这位学习者」的记忆调整讲法：讲过的语法点简要带过并提醒"之前遇到过"，薄弱的点讲细一点，遵守他说过的偏好，按他的目标考试举例。"""

REMEMBER = """你在维护一位英语学习者的「学习者档案」，它是给备考老师（另一个模型）看的长期记忆。下面是现在的档案和刚才的一段对话。
请根据对话改写档案，只保留长期有用的信息：
- 栏目固定，按这个顺序：## 考试目标 / ## 语法弱项 / ## 词汇弱项 / ## 题型表现 / ## 讲解偏好 / ## 最近在练；每栏是简短的 - 列表，没有就留空。
- 新信息写进对应栏目；和已有的重复就合并，矛盾的以新的为准；已经掌握或过时的删掉。
- 不记具体句子原文、不记一次性的问题；写成以后讲解时用得上的结论，如“分不清 that 引导同位语从句和定语从句”“希望先给译文再拆结构”。
- 全文不超过 1200 字。
对话里没有值得记的新东西就只输出 NOCHANGE；否则只输出改写后的完整档案（Markdown），不要别的文字。"""


def today() -> str:
    """模型不知道今天几号：考试日期、“今年 12 月”这类要按北京时间换算"""
    import datetime

    d = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8)))
    return f"{d.year} 年 {d.month} 月 {d.day} 日"


INK = """这是学习者在英语试卷上的手写标注（只截了笔迹，白底）。直接说出标注内容，不要解释、不要分析：
- 有被圈住或划线的印刷词时，格式是“印刷词：手写内容”，例如“take place of：代替”；
- 只有手写字就只输出手写内容；只有圈或线、没有字，就输出“圈了 印刷词”或“划了 印刷词”；
- 看不清的字用 □。只输出一行。"""


def profile_block(data: dict) -> str:
    """学习者档案 + 应用现算的学习数据；旧版前端发来的一条条记忆也认"""
    parts = []
    if isinstance(data.get("profile"), str) and data["profile"].strip():
        parts.append("### 学习者档案（长期记忆）\n" + data["profile"][:3000])
    elif data.get("memory"):
        parts.append(memory_block(data.get("memory") or []))
    if isinstance(data.get("stats"), str) and data["stats"].strip():
        parts.append("### 学习数据（应用自动统计）\n" + data["stats"][:1500])
    return "\n\n".join(parts) or "（还不了解这位学习者）"


def memory_block(memory: list) -> str:
    lines = []
    names = {"weak": "薄弱", "pref": "偏好", "fact": "情况"}
    for m in memory[:MAX_MEMORY]:
        if isinstance(m, dict) and isinstance(m.get("text"), str):
            lines.append(f"- [{names.get(m.get('kind'), '记忆')}] {m['text'][:200]}")
    return "\n".join(lines) or "（还没有记忆）"



LONG_GUIDE = """

## 长难句拆解方法（名师方法，讲句子时照这个思路，但不要提方法出处）
核心：长难句 = 主干 + 修饰。按四步走：
1. 看标点做预判：句首短语/从句 + 单逗号，主干在逗号后；成对逗号或破折号中间是插入语、同位语，先跳过把主语和谓语连起来读；分号两边各是一句；冒号或句末破折号后面是解释。however / therefore 这类是副词，不能连接两个句子。
2. 数谓语、核连词：真谓语是带时态、被动（be done）或情态动词的动词；to do、doing、单独的 done 不算。只数连接句子的连词（连单词短语的 and 不算，后面跟非谓语的 while / when 不算）。连词数 = 谓语数 - 1；少了就找省略：作宾语的关系代词、宾语从句的 that、倒装省掉的 if。这一步自己心里数，用来找边界和省略，回答里不要列谓语、连词的个数；critics argue、I think 这类插入语自成一小句，单独说明，不算进公式。
3. 抓主干剥修饰：前面不带从属连词的那套主谓就是主干。从句按位置判断：在主语、宾语、表语位置或抽象名词后解释内容的是名词性从句；紧跟名词、关系词在从句里作成分的是定语从句；修饰动词或整句的是状语从句。that 在从句里作成分是定语从句，不作成分是同位语从句。规则动词过去式和过去分词同形，后面没宾语又没 be / have 的多半是过去分词作修饰，不是谓语。
4. 还原简化：遇到后置的 doing / done / 形容词短语、名词 + doing、复杂比较（more A than B、only as good as），不要只扔术语，直接把被省掉的部分用 [方括号] 补回去，让学习者看到它原来是哪个简单句。比如 When viewed against… ← When [today's indices are] viewed against…。
译文先保证结构对，再调成通顺中文：句首状语留在句首，长定语拆成短句，被动句不硬套"被"，补上"尽管……却……"这类逻辑词。

## 输出
- 默认（问"这句什么意思""看不懂"）：第一行给通顺译文；下一行用 [方括号] 括掉修饰、**加粗** 主干，例如 [Of all the changes…], **the most far-reaching has been the decline** [in…]；再一句点出最关键的难点（省略、还原或易错的谓语）。真长难句同时用 show_sentence_map 画图。全文 150 字以内；画完图不要再补考点或做题建议，除非学习者问。
- 学习者要"拆解 / 详细 / 精讲"（或点的是"长难句解析"）时，用 show_sentence_map 画图，正文按这几条写，每条一两句：主干（标明句型）；从句和插入语各修饰谁；省略或简化的地方用 [方括号] 补回原样；地道译文；四六级阅读里这句的考点（转折、结论、同义替换），卷子是四六级就别提考研。
"""


# 四六级各题型的讲题方法（名师方法提炼）：问到哪类题只加那一类
CET_GUIDES = {
    "careful": """仔细阅读（Section C）讲题：先讲题干在问什么、是哪类题，再定位（题干关键词 → 原文定位句，必要时看上下句），再拿定位句和选项做同义替换比对；不见根据不选。按题型套路：细节题看定位句主干；主旨题看首段转折后、各段首句和尾段结论；推理题也只是原文的同义改写，不往外多推一步；态度题先分清问作者还是某群体；词义题熟词的字面常义多半是错的，从上下文的同位语、or / but 推；例证题例子本身不是答案，答案是紧挨着的论点句。正确项特征：同义改写、概括、语气委婉。错项常见陷阱：偷换对象或程度（decline 变 disappear）、常识正确但原文没说、因果颠倒、范围扩大（some 变 all）、原词照搬但意思变了、张冠李戴到别的段或别的人。讲错项时点名是哪种陷阱。""",
    "matching": """长篇阅读段落匹配（Section B）讲题：每个题干先圈两个关键词（一个专有名词/数字/大写词这类好找的，加一个核心意思词），全文反复出现的主题词不能当定位词。原文按段落顺序往下读，一段一段对题，配上就划掉。正确段落几乎都是同义转述，题干和某段原词重合很多的，要警惕是原词复现的陷阱。一段可能对应两道题。讲题时写出：题干在说什么 → 定位词 → 原文哪段哪句（给出原句和中文意思） → 同义转述对照（题干的说法 = 原文的说法）。""",
    "banked": """选词填空（Section A，15 选 10）讲题：先看首句定文章基调，给 15 个备选词标词性（名、动、形、副，动词再分原形、三单、过去式/分词、ing；名词分单复数）。每个空先按语法定词性：冠词/形容词后填名词，副词后、be 后看语义填形容词或分词，主语后缺谓语填动词并看时态和单复数。再在同词性的候选里按语义和上下文复现、搭配挑；拿不准的先挂起，排除其他空后再回来。讲题时一句说语法槽位要什么词性和形式，一句说语义为什么是这个词。""",
    "listening": """听力讲题：讲清出题位在哪：新闻看开头一两句（主旨）和细节；长对话和篇章看转折（but / however / actually）、因果、强调、最高级、建议（should / had better）、列举后面的内容。四级多是听到原词就选，六级更多是同义替换。常见干扰项：只听到原词但意思不对、选项内容对但不是问的那个人或那个时间、常识正确但原文没说。复盘时指出他错在哪一类：没听出关键词、没反应过来同义替换、被干扰项骗了，还是没跟上语速；建议对着原文精听那一句。""",
    "writing": """写作讲题和批改：先说审题，题目是哪一类（观点论述、现象分析、书信/应用文、图表），对应开头段、主体段、结尾段各写什么。主体段用“观点句 + 理由/解释 + 例子”扩展，别堆模板句。批改按四六级 15 分制的档次给分数区间，最多指出 3 处最影响分数的问题（跑题、语法错、句式单一、衔接生硬），每处给一句改法。可以给一两个升级句式，但要贴合这篇的内容。""",
    "translation": """翻译讲题和批改：中文流水句先拆开，找出真正的主语和主谓，其他部分处理成从句、非谓语或介词短语；注意中英差异：中文无主句英文要补主语或用被动，中文多动词英文只留一个谓语，中文定语前置英文常后置。不会的词降级处理，用更简单的词或解释性说法，别空着。批改按 15 分制给分数区间，最多指出 3 处最扣分的问题（主谓不对、时态、漏译、中式英语），每处给改法，最后给一版参考译文。""",
}
_CET_WORDS = [("listening", r"听力"), ("banked", r"选词填空|15选10|十五选十"), ("matching", r"长篇阅读|段落匹配|信息匹配"), ("careful", r"仔细阅读|阅读理解"), ("writing", r"作文|写作"), ("translation", r"翻译(题|部分)|汉译英|段落翻译")]


def cet_kind(last: str, ctx: dict) -> str | None:
    """四六级卷子：按提问里的题型词、题号或卷面当前部分判断是哪一类题"""
    if not isinstance(ctx, dict) or ctx.get("article") or not re.search(r"四级|六级", str(ctx.get("paper", ""))):
        return None
    view = str(ctx.get("view") or "")
    sec = re.search(r"（(听力|选词填空|长篇阅读|仔细阅读|阅读理解|写作|翻译)）", view)
    if not re.search(r"第\s*\d{1,2}\s*题", last) and not any(re.search(p, last) for _, p in _CET_WORDS) and sec:
        return {"听力": "listening", "选词填空": "banked", "长篇阅读": "matching", "仔细阅读": "careful", "阅读理解": "careful", "写作": "writing", "翻译": "translation"}[sec.group(1)]
    for src in (last, view):
        m = re.search(r"第\s*(\d{1,2})\s*题", src)
        if not m:
            for k, pat in _CET_WORDS:
                if re.search(pat, src):
                    return k
        if m:
            n = int(m.group(1))
            return "listening" if n <= 25 else "banked" if n <= 35 else "matching" if n <= 45 else "careful" if n <= 55 else None
    return None


def translate_paras(cfg: dict, paras: list[str], p: str):
    """逐句翻一篇外刊并存进缓存 p；格式不对返回 None"""
    prompt = (
        "把下面每段英文按句子切开，逐句翻成自然、准确的简体中文（给四六级考生看）。"
        "只输出 JSON：一个数组，每段一个元素，元素是 [[英文原句, 中文], ...]；英文原句照抄、不改一个字。"
        f"一共 {len(paras)} 段，数组长度必须是 {len(paras)}。\n\n"
        + "\n\n".join(f"[{i + 1}] {t}" for i, t in enumerate(paras))
    )
    with upstream(cfg, [{"role": "user", "content": prompt}], False, 16000, 0.2, kind="trans") as r:
        out = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
    out = re.sub(r"^```(?:json)?\s*|\s*```$", "", out)
    res = json.loads(out)
    if not isinstance(res, list) or len(res) != len(paras):
        return None
    res = [[[str(x[0]), str(x[1])] for x in para if isinstance(x, list) and len(x) >= 2] if isinstance(para, list) else [] for para in res]
    if any(t.strip() and not r for t, r in zip(paras, res)):
        return None
    os.makedirs(TRANS_DIR, exist_ok=True)
    tmp = f"{p}.{os.getpid()}.{threading.get_ident()}.tmp"  # 定时预翻和网页请求可能同时翻同一篇，各写各的临时文件
    with open(tmp, "w") as f:
        json.dump(res, f, ensure_ascii=False)
    os.replace(tmp, p)
    return res


def pretranslate():
    """服务器定时跑：外刊列表里还没有译文的文章提前翻好，读者打开就直接有"""
    cfg = load()
    for a in json.load(open(os.path.join(ARTICLES_DIR, "index.json"))):
        aid = str(a.get("id", ""))
        p = os.path.join(TRANS_DIR, aid + ".json")
        if not re.fullmatch(r"(voa|wiki)-\d+", aid) or os.path.exists(p):
            continue
        try:
            paras = [str(x["t"])[:4000] for x in json.load(open(os.path.join(ARTICLES_DIR, aid + ".json")))["paras"]]
            if not paras or len(paras) > 200 or sum(map(len, paras)) > 40000:
                continue
            print(aid, "ok" if translate_paras(cfg, paras, p) is not None else "格式不对", flush=True)
        except Exception as e:  # noqa: BLE001
            print(aid, "失败", e, flush=True)

def context_block(ctx: dict) -> str:
    parts = []
    if ctx.get("article"):
        parts.append(
            f"学习者在读一篇外刊：{str(ctx.get('paper', ''))[:200]}（{str(ctx['article'])[:300]}）。"
            "这不是考试卷，没有作答记录，别提复盘和错题。按四六级阅读的角度讲：长难句、同义替换、话题词汇；"
            "让出题就按四六级阅读题型（仔细阅读单选、段落匹配、选词填空）用 show_quiz 出。"
        )
        if ctx.get("paperText"):
            parts.append("文章原文（标题在第一行）：\n" + str(ctx["paperText"])[:30000])
        if ctx.get("sentence"):
            parts.append(f"正在看的句子：{str(ctx['sentence'])[:1200]}")
        if ctx.get("word"):
            parts.append(f"他点的词：{str(ctx['word'])[:60]}")
        return "\n".join(parts)
    if ctx.get("paper"):
        title = str(ctx["paper"])[:80]
        parts.append(f"试卷：{title}")
        if "四级" in title or "六级" in title:
            parts.append("这是大学英语四六级（CET）的卷子：只从四六级的角度讲，不要提考研。")
        elif "考研" in title:
            parts.append("这是考研英语的卷子：从考研的角度讲。")
    if ctx.get("sentence"):
        parts.append(f"正在看的句子：{str(ctx['sentence'])[:1200]}")
    if ctx.get("question") and not ctx.get("sentence"):
        parts.append("这次不是针对某个句子，是一般的备考问题。")
    if ctx.get("review") and ctx.get("reviewReady") is False:
        parts.append("学习者正在做这套卷，还没交卷。下面是作答进度；他问到具体题目时照常直接解答：\n" + str(ctx["review"])[:2000])
    elif ctx.get("review"):
        parts.append("这次是做完一套题后的复盘。作答数据（错题、没答和超时的题逐条列出）：\n" + str(ctx["review"])[:9000])
    if ctx.get("view"):
        parts.append("学习者此刻在卷面上的位置：" + str(ctx["view"])[:300])
    if ctx.get("marks"):
        parts.append("学习者在卷面上的标注（高亮、划线、便签）：\n" + str(ctx["marks"])[:3000])
    if ctx.get("ink"):
        parts.append(
            "学习者的手写笔记（已从笔迹识别成文字，可能有个别字认错）。先读懂它们：他圈了哪些词、写了什么释义、可能卡在哪；"
            "被问到笔记时归纳成几条要点，别逐条照念：\n" + str(ctx["ink"])[:3000]
        )
    if ctx.get("paperText"):
        parts.append("这套卷的原文（按页，从卷面文字层取；扫描卷可能有个别识别错字，按上下文理解）。问到某题时直接从这里找题目、选项和文章。每句一行，文章正文按卷面分好了段，标着〔第 N 段〕（每篇从 1 数，跨页接着数）；说“第几段”“第几句”、引用原文时都按这里的分段和分句来，别自己重新数：\n" + str(ctx["paperText"])[:40000])
    if ctx.get("word"):
        parts.append(f"他点的词：{str(ctx['word'])[:60]}")
    if ctx.get("syntax"):
        parts.append(f"这句已有的结构解析（可参考，有错可以纠正）：{json.dumps(ctx['syntax'], ensure_ascii=False)[:2000]}")
    return "\n".join(parts)


def clean_turns(msgs) -> list[dict]:
    """用户、助手（可带工具调用）、工具结果三种；开头不是用户的截掉，免得工具结果没有对应的调用"""
    out = []
    msgs = msgs if isinstance(msgs, list) else []
    users = [i for i, m in enumerate(msgs) if isinstance(m, dict) and m.get("role") == "user"]
    start = max(0, min(len(msgs) - MAX_TURNS, users[-1] if users else 0))  # 至少从最后一个提问开始
    for m in msgs[start:]:
        if not isinstance(m, dict) or not isinstance(m.get("content"), str):
            continue
        role = m.get("role")
        if role == "user":
            out.append({"role": "user", "content": m["content"][:4000]})
        elif role == "assistant":
            item = {"role": "assistant", "content": m["content"][:4000]}
            calls = [c for c in m.get("tool_calls") or [] if isinstance(c, dict) and isinstance(c.get("id"), str) and isinstance(c.get("name"), str)]
            if calls:
                item["tool_calls"] = [{"id": c["id"], "type": "function", "function": {"name": c["name"], "arguments": str(c.get("args") or "{}")[:6000]}} for c in calls]
            out.append(item)
        elif role == "tool" and isinstance(m.get("tool_call_id"), str):
            out.append({"role": "tool", "tool_call_id": m["tool_call_id"], "content": m["content"][:4000]})
    while out and out[0]["role"] != "user":
        out.pop(0)
    return out


# Agent 能调用的应用功能：模型只发起调用，真正执行在浏览器里（词典、生词本、错题本都存在学习者本机）
def _fn(name: str, desc: str, props: dict, required: list[str]) -> dict:
    return {"type": "function", "function": {"name": name, "description": desc, "parameters": {"type": "object", "properties": props, "required": required}}}


TOOLS = [
    _fn("lookup_word", "查学习者本机词典里一个英文单词的音标和中文释义。需要准确词义、熟词僻义时用。", {"word": {"type": "string", "description": "英文单词"}}, ["word"]),
    _fn("add_to_vocab", "把单词或短语加进学习者的生词本（同时进入背词卡片）。学习者说要记、要收藏某个词或短语时用。", {"word": {"type": "string", "description": "单词或短语"}, "meaning": {"type": "string", "description": "简短中文释义；词典里没有的词和短语靠它存进生词本，建议总是给"}, "sentence": {"type": "string", "description": "这个词出现的原句，可选"}}, ["word"]),
    _fn(
        "set_vocab_meaning",
        "改生词本里一个词或短语的常用释义：会显示在词典释义最前面，背词卡片也先背它。词典释义不是高频义、学习者说释义不对时用。",
        {"word": {"type": "string", "description": "单词（给原形）或短语"}, "meaning": {"type": "string", "description": "词性 + 中文，最常考的放前面，多个词性分行，如“v. 订购；定制\nn. 秩序”"}},
        ["word", "meaning"],
    ),
    _fn("add_to_mistakes", "把当前这套卷的某道选择题加进错题本，可附一句错因笔记。只在做题页（有试卷）时可用。", {"number": {"type": "integer", "description": "题号"}, "note": {"type": "string", "description": "错因或要点，可选"}}, ["number"]),
    _fn(
        "update_profile",
        "改写学习者档案（长期记忆）。学习者让你“记住”什么、或说出考试目标/日期/偏好时用。传入改写后的完整档案，栏目同系统提示里的档案。",
        {"profile": {"type": "string", "description": "完整的新档案（Markdown，栏目：考试目标、语法弱项、词汇弱项、题型表现、讲解偏好、最近在练）"}},
        ["profile"],
    ),
    _fn(
        "annotate_paper",
        "在学习者的卷面上高亮或划线（会显示 AI 角标），可以附一句释义（收在一个小便签图标里）。长难句不用它，用 mark_long_sentence。",
        {
            "text": {"type": "string", "description": "要标的原文，一字不差照抄卷面，只给要标的那几个词"},
            "style": {"type": "string", "enum": ["highlight", "underline"], "description": "highlight 高亮重点词句；underline 划线"},
            "note": {"type": "string", "description": "释义或要点，简短，可选"},
            "page": {"type": "integer", "description": "第几页，可选"},
        },
        ["text", "style"],
    ),
    _fn(
        "mark_long_sentence",
        "把一句长难句的结构标在卷面上：卷面上这句划蓝虚线，学习者点一下在底部看主干（按成分上色）、修饰成分、难点和译文，平时不占地方。学习者让你“标长难句 / 把这句标上 / 分析一下标到卷子上”时用，一句调用一次。",
        {
            "sentence": {"type": "string", "description": "卷面上的整句原文，一字不差照抄"},
            "main": {"type": "array", "description": "主干，按句中先后", "items": {"type": "object", "properties": {"text": {"type": "string", "description": "原句里的原词，照抄"}, "role": {"type": "string", "description": "主语、谓语、宾语、表语、宾语补足语、形式主语、真正主语"}}, "required": ["text", "role"]}},
            "parts": {"type": "array", "description": "从句、插入语、非谓语等修饰成分", "items": {"type": "object", "properties": {"text": {"type": "string", "description": "原句里的原文片段，照抄"}, "role": {"type": "string", "description": "如 定语从句、宾语从句、状语从句、插入语、非谓语作定语"}, "of": {"type": "string", "description": "修饰原句里的哪个词"}, "note": {"type": "string", "description": "一句中文要点，可选"}}, "required": ["text", "role"]}},
            "points": {"type": "array", "items": {"type": "string"}, "description": "难点，1–3 条，每条一句"},
            "translation": {"type": "string", "description": "按结构拆开的地道译文"},
            "page": {"type": "integer", "description": "第几页，可选"},
        },
        ["sentence", "main", "translation"],
    ),
    _fn(
        "list_vocab",
        "查看学习者的生词本：给 word 就查这个词在不在、背到哪了；否则按 filter 列出 recent（最近加的）或 due（今天该复习的）。",
        {"word": {"type": "string"}, "filter": {"type": "string", "enum": ["recent", "due"]}, "limit": {"type": "integer", "description": "最多列几个，默认 20"}},
        [],
    ),
    _fn("remove_from_vocab", "把一个词从学习者的生词本删掉。学习者说不要这个词了时用。", {"word": {"type": "string"}}, ["word"]),
    _fn("add_method", "把一条做题方法（比如定位句该往前看还是往后看、某类陷阱怎么识别）收进学习者的解题思路库。学习者说要记下这个方法/思路时用；写成能复用的一两句话，别写某题的答案。", {"text": {"type": "string", "description": "方法本身，一两句话"}, "kind": {"type": "string", "description": "适用题型，如 细节、推理、主旨、态度、听力、选词填空、段落匹配、翻译、写作；通用的不填"}}, ["text"]),
    _fn("mark_known", "把生词本里的一个词标成已掌握（两个月后再复习）。学习者说这个词会了时用。", {"word": {"type": "string"}}, ["word"]),
    _fn(
        "show_sentence_map",
        "在对话里画一张可点的长难句结构图：把句子按成分切成连续的块，主干、从句、修饰用不同颜色，点一块看作用。解析长难句时优先用它。",
        {
            "sentence": {"type": "string"},
            "translation": {"type": "string", "description": "整句译文"},
            "parts": {
                "type": "array",
                "description": "按原句顺序切块，拼起来就是原句",
                "items": {
                    "type": "object",
                    "properties": {
                        "text": {"type": "string"},
                        "role": {"type": "string", "enum": ["subject", "predicate", "object", "clause", "modifier", "other"]},
                        "level": {"type": "integer", "description": "嵌套层级：主干 0，从句/修饰 1，从句里的从句 2"},
                        "label": {"type": "string", "description": "这一块是什么，如“定语从句，修饰 study”"},
                        "note": {"type": "string", "description": "这一块的中文意思或要点"},
                    },
                    "required": ["text", "role"],
                },
            },
        },
        ["parts"],
    ),
    _fn(
        "show_steps",
        "在对话里列一个能一步步展开的解题步骤。讲某道题怎么做时用，按顺序四步：读题（题目问什么、哪类题、定位词）→ 定位（拿哪个词回第几段，quote 放定位句，detail 说这句的中文意思）→ 解题（定位句和正确选项怎么同义替换）→ 排除（其他选项错在哪）。",
        {
            "question": {"type": "string", "description": "题号或题干简述"},
            "steps": {"type": "array", "items": {"type": "object", "properties": {"title": {"type": "string"}, "detail": {"type": "string"}, "quote": {"type": "string", "description": "这一步引用的原文，可选"}}, "required": ["title"]}},
            "answer": {"type": "string", "description": "最后的答案，如“选 B”"},
        },
        ["steps"],
    ),
    _fn(
        "show_cards",
        "在对话里放一组可翻面的词汇卡（正面词/短语和音标，背面释义和卷面原句）。讲到几个要记的词或短语时用。",
        {
            "cards": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "front": {"type": "string"},
                        "phonetic": {"type": "string"},
                        "pos": {"type": "string", "description": "词性，如 v. / n. / phr."},
                        "back": {"type": "string", "description": "常考释义"},
                        "here": {"type": "string", "description": "在这套卷原句里的意思"},
                        "collocations": {"type": "array", "items": {"type": "string"}, "description": "常见搭配 2-3 个"},
                        "synonyms": {"type": "array", "items": {"type": "string"}, "description": "四六级常见同义替换 2-3 个"},
                        "example": {"type": "string", "description": "卷面原句"},
                    },
                    "required": ["front", "back"],
                },
            }
        },
        ["cards"],
    ),
    _fn(
        "show_answer_map",
        "在对话里画一张答案解析图，按读题 → 定位 → 解题 → 排除排好：题目在问什么、怎么定位和定位句、原文和正确选项的同义替换对照、每个选项对错和理由。学习者看不懂某题答案时用。",
        {
            "question": {"type": "string", "description": "题号和题干简述"},
            "answer": {"type": "string", "description": "如“选 B”"},
            "ask": {"type": "string", "description": "题目在问什么：题干的中文意思 + 题型，点出定位词"},
            "locate": {"type": "string", "description": "怎么定位：拿哪个词回原文，在第几段找到"},
            "quote": {"type": "string", "description": "原文定位句，照抄"},
            "quoteZh": {"type": "string", "description": "定位句的中文意思，一句"},
            "pairs": {"type": "array", "items": {"type": "object", "properties": {"source": {"type": "string", "description": "原文里的说法"}, "option": {"type": "string", "description": "选项里的说法"}}}},
            "options": {"type": "array", "items": {"type": "object", "properties": {"letter": {"type": "string"}, "text": {"type": "string"}, "right": {"type": "boolean"}, "why": {"type": "string", "description": "对在哪或错在哪，一句话"}}}},
        },
        ["ask", "quote", "options"],
    ),
    _fn("get_weak_points", "读取学习者的薄弱点：长期记忆里的弱项，以及错题本里各题型还没掌握的题数。出练习、定计划前先调用。", {}, []),
    _fn(
        "show_quiz",
        "给学习者出一组能直接点选作答的单选练习题，界面上显示成题卡，他点了立即判对错、看解析。针对弱项出同类题时用。",
        {
            "title": {"type": "string", "description": "这组题练什么，如“细节题·同义替换”"},
            "questions": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "stem": {"type": "string", "description": "题干，英文；需要短文时把短文写在题干前面"},
                        "options": {"type": "array", "items": {"type": "string"}, "description": "四个选项，不带 A) 前缀"},
                        "answer": {"type": "string", "enum": ["A", "B", "C", "D"]},
                        "explain": {"type": "string", "description": "中文解析：为什么对、其他错在哪"},
                    },
                    "required": ["stem", "options", "answer", "explain"],
                },
            },
        },
        ["questions"],
    ),
]


# ---------- 上游 ----------
def record_usage(kind: str, model: str, u: dict, uid: int = 0):
    try:
        with sdb() as c:
            c.execute(
                "INSERT INTO usage (t, kind, model, pin, pout, uid) VALUES (?,?,?,?,?,?)",
                (time.time(), kind, model, int(u.get("prompt_tokens") or 0), int(u.get("completion_tokens") or 0), int(uid or 0)),
            )
    except (sqlite3.Error, TypeError, ValueError, AttributeError):
        pass


class Metered:
    """包住上游响应：读完或流到最后一块时，把接口返回的 usage 记进 usage 表"""

    def __init__(self, r, kind: str, model: str, uid: int = 0):
        self.r, self.kind, self.model, self.uid, self.done = r, kind, model, uid, False

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.r.close()

    def close(self):
        self.r.close()

    def grab(self, raw: bytes):
        if self.done or b'"usage"' not in raw:
            return
        try:
            u = json.loads(raw).get("usage")
        except (json.JSONDecodeError, AttributeError):
            return
        if isinstance(u, dict) and u.get("prompt_tokens") is not None:
            self.done = True
            record_usage(self.kind, self.model, u, self.uid)

    def read(self, *a):
        b = self.r.read(*a)
        self.grab(b)
        return b

    def __iter__(self):
        for line in self.r:
            if line.startswith(b"data:"):
                self.grab(line[5:].strip())
            yield line


def usage_summary() -> dict:
    now = time.time()
    day0 = time.mktime(time.localtime(now)[:3] + (0, 0, 0, 0, 0, -1))
    with sdb() as c:
        def tot(since: float):
            n, a, b = c.execute("SELECT COUNT(*), COALESCE(SUM(pin),0), COALESCE(SUM(pout),0) FROM usage WHERE t>=?", (since,)).fetchone()
            return {"calls": n, "in": a, "out": b}
        by = [{"kind": k, "model": m, "calls": n, "in": a, "out": b} for k, m, n, a, b in c.execute("SELECT kind, model, COUNT(*), SUM(pin), SUM(pout) FROM usage GROUP BY kind, model ORDER BY SUM(pin)+SUM(pout) DESC")]
        first = c.execute("SELECT MIN(t) FROM usage").fetchone()[0]
        return {"today": tot(day0), "week": tot(now - 7 * 86400), "all": tot(0), "by": by, "since": first}


def upstream(cfg: dict, messages: list[dict], stream: bool, max_tokens: int = 1800, temperature: float | None = None, model: str | None = None, tools: list | None = None, kind: str = "chat", uid: int = 0):
    url = cfg["base_url"].rstrip("/") + "/chat/completions"
    body = {"model": model or cfg["model"], "messages": messages, "stream": stream, "max_tokens": max_tokens}
    if stream:
        body["stream_options"] = {"include_usage": True}
    if tools:
        body["tools"] = tools
    if cfg.get("thinking") is False and "deepseek" in body["model"].lower():
        body["thinking"] = {"type": "disabled"}  # 后台关了思考才关：开着要先想 7–15 秒才出字（思考过程会实时显示）
    t = cfg.get("temperature") if temperature is None else temperature
    if t is not None:
        body["temperature"] = t
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", f"Bearer {cfg.get('api_key', '')}")
    req.add_header("User-Agent", "yingyu-agent/1.0")  # 不少接口在 Cloudflare 后面，默认的 Python-urllib 会被拦（1010）
    return Metered(urllib.request.urlopen(req, timeout=90), kind, body["model"], uid=uid)


def models(cfg: dict) -> list[str]:
    """Agent 头上能切的模型：默认模型在第一个，后面是后台填的其他可选模型"""
    extra = [m for m in cfg.get("models") or [] if isinstance(m, str) and m.strip()]
    d = cfg.get("model")
    return ([d] if d else []) + [m for m in extra if m != d]


def ready(cfg: dict) -> bool:
    return bool(cfg.get("base_url") and cfg.get("model") and cfg.get("api_key"))


def parse_ops(text: str) -> dict:
    a, b = text.find("{"), text.rfind("}")
    try:
        d = json.loads(text[a : b + 1]) if a >= 0 < b else {}
    except json.JSONDecodeError:
        d = {}
    ops = {"add": [], "update": [], "remove": []}
    for x in d.get("add", []) if isinstance(d.get("add"), list) else []:
        if isinstance(x, dict) and isinstance(x.get("text"), str) and x["text"].strip():
            ops["add"].append({"kind": x.get("kind") if x.get("kind") in ("weak", "pref", "fact") else "weak", "text": x["text"].strip()[:200]})
    for x in d.get("update", []) if isinstance(d.get("update"), list) else []:
        if isinstance(x, dict) and isinstance(x.get("id"), int) and isinstance(x.get("text"), str):
            ops["update"].append({"id": x["id"], "text": x["text"].strip()[:200]})
    ops["remove"] = [x for x in d.get("remove", []) if isinstance(x, int)] if isinstance(d.get("remove"), list) else []
    return ops


# ---------- HTTP ----------
class Handler(BaseHTTPRequestHandler):
    server_version = "yz-agent"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # 不记录请求内容
        sys.stderr.write(f"{self.address_string()} {self.command} {self.path.split('?')[0]} {args[1] if len(args) > 1 else ''}\n")

    def ip(self) -> str:
        return (self.headers.get("X-Real-IP") or self.client_address[0]).strip()

    def ua(self) -> str:
        return (self.headers.get("User-Agent") or "")[:200]

    def send_json(self, code: int, data, headers: dict | None = None):
        raw = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(raw)

    def send_empty(self, code: int, headers: dict | None = None):
        self.send_response(code)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()

    def redirect(self, loc: str, code: int = 302):
        self.send_empty(code, {"Location": loc})

    def body(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        if not 0 <= n <= MAX_BODY:
            return None
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except (json.JSONDecodeError, UnicodeDecodeError):
            return None

    def cookie(self, name: str) -> str | None:
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == name:
                return v
        return None

    def csrf_ok(self) -> bool:
        """状态变更接口防御跨站请求：校验 Origin/Referer 同源或显式自定义头"""
        host = (self.headers.get("Host") or "").strip().lower()
        for hdr in ("Origin", "Referer"):
            val = (self.headers.get(hdr) or "").strip()
            if val:
                netloc = urllib.parse.urlsplit(val).netloc.lower()
                if not netloc or (host and netloc != host):
                    return False
                return True
        return (self.headers.get("X-Requested-With") or "").lower() in ("fetch", "cetpath", "xmlhttprequest") or "application/json" in (self.headers.get("Content-Type") or "").lower()

    def user(self):
        """当前有效且启用的用户 (id, username, role, token_version)，无效或禁用返回 None"""
        tok = self.cookie("yz_sess")
        if not tok:
            return None
        th = session_key(tok)
        now = time.time()
        with _sess_cache_lock:
            hit = _sess_cache.get(th)
            if hit and hit[0] > now:
                uid, uname, role, tv, last_seen = hit[1]
                return (uid, uname, role, tv)
        with sdb() as c:
            row = c.execute(
                """
                SELECT u.id, u.username, u.role, u.status, u.token_version, s.token_version, s.last_seen, s.exp
                FROM sessions s
                JOIN users u ON u.id = s.uid
                WHERE s.token=? AND s.exp>?
                """,
                (th, now),
            ).fetchone()
            if not row:
                return None
            uid, uname, role, status, u_tv, s_tv, last_seen, exp = row
            if status != "active" or u_tv != s_tv:
                return None
            if now - last_seen > 300:
                c.execute("UPDATE sessions SET last_seen=? WHERE token=?", (now, th))
                last_seen = now
        with _sess_cache_lock:
            if len(_sess_cache) > 2048:
                _sess_cache.clear()
            _sess_cache[th] = (min(now + _SESS_CACHE_TTL, exp), (uid, uname, role, u_tv, last_seen))
        return (uid, uname, role, u_tv)

    def require_user(self):
        u = self.user()
        if not u:
            self.send_json(401, {"error": "请先登录"})
            return None
        return u

    def require_admin(self):
        u = self.require_user()
        if not u:
            return None
        if u[2] != "admin":
            self.send_json(403, {"error": "需要管理员权限"})
            return None
        return u

    def _strip_prefix(self, raw_uri: str) -> str:
        path = (raw_uri or "/").split("?", 1)[0]
        if APP_PREFIX and path.startswith(APP_PREFIX):
            path = path[len(APP_PREFIX):] or "/"
        return path if path.startswith("/") else "/" + path

    def handle_verify(self):
        """供 Caddy forward_auth 调用：未登录拦截真题与接口，放行登录页最小壳资源"""
        orig_uri = self.headers.get("X-Orig-Uri") or self.headers.get("X-Forwarded-Uri") or "/"
        rel = self._strip_prefix(orig_uri)
        method = (self.headers.get("X-Forwarded-Method") or "GET").upper()
        accept = self.headers.get("Accept") or ""

        is_public_get = method in ("GET", "HEAD") and (
            rel in ("/", "/welcome", "/index.html", "/manifest.webmanifest", "/favicon.svg", "/sw.js")
            or rel.startswith("/assets/")
            or rel.startswith("/icons/")
            or bool(re.fullmatch(r"/workbox-[\w.-]+\.js", rel))
        )
        is_public_auth = rel in ("/api/auth/me", "/api/auth/login", "/api/auth/apply", "/api/auth/register", "/api/auth/logout")
        if is_public_get or is_public_auth:
            return self.send_empty(200)

        u = self.user()
        if not u:
            is_asset = rel.startswith(("/api/", "/yd/", "/papers/", "/dict/", "/audio/", "/pdfjs/", "/app/")) or rel == "/agent-prompts.json"
            if method == "GET" and "text/html" in accept and not is_asset:
                return self.redirect(f"{APP_PREFIX}/welcome")
            return self.send_json(401, {"error": "unauthorized"})

        if rel in ("/admin", "/admin/") or rel.startswith("/api/admin/"):
            if u[2] != "admin":
                return self.send_json(403, {"error": "forbidden"})
        return self.send_empty(200)

    def do_HEAD(self):
        self.do_GET()

    def do_OPTIONS(self):
        if self.path.split("?")[0] == "/_auth_verify":
            return self.handle_verify()
        self.send_empty(204)

    # ---- GET ----
    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/_auth_verify":
            return self.handle_verify()
        cfg = load()
        if path.startswith("/api/handoff/"):
            tok, nonce = path.rsplit("/", 1)[1], self.cookie("yz_ho") or ""
            with _handoff_lock:
                e = _handoffs.get(tok)
                ok = bool(e and e[0] >= time.time() and nonce and hmac.compare_digest(e[1], nonce))
                if ok:
                    del _handoffs[tok]
            if not ok:
                return self.send_json(404, {"error": "没有这份数据"})
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(e[2])))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Set-Cookie", f"yz_ho=; Path={APP_PREFIX}/api/handoff; Max-Age=0")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(e[2])
            return
        if path == "/api/auth/me":
            u = self.user()
            return self.send_json(200, {"uid": u[0], "name": u[1], "role": u[2], "leasePub": lease_ec_key(cfg)[1]}) if u else self.send_json(401, {"error": "没登录"})
        if path == "/api/agent/trans":
            u = self.require_user()
            if not u:
                return
            aid = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query).get("id", [""])[0]
            p = os.path.join(TRANS_DIR, aid + ".json")
            if re.fullmatch(r"(voa|wiki)-\d+", aid) and os.path.exists(p):
                return self.send_json(200, json.load(open(p, encoding="utf-8")))
            return self.send_json(404, {"error": "还没有译文"})
        if path in ("/admin", "/admin/"):
            u = self.user()
            if not u:
                return self.redirect(f"{APP_PREFIX}/welcome")
            if u[2] != "admin":
                return self.send_json(403, {"error": "需要管理员权限"})
            raw = ADMIN_HTML.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(raw)
        elif path == "/api/agent/status":
            u = self.user()
            if not u:
                return self.send_json(200, {"enabled": False, "locked": False, "activated": False, "auth_required": True})
            self.send_json(200, {"enabled": ready(cfg), "locked": False, "activated": True})
        elif path == "/api/agent/models":
            u = self.require_user()
            if not u:
                return
            self.send_json(200, {"models": models(cfg) if ready(cfg) else [], "default": cfg.get("model", "") if ready(cfg) else ""})
        elif path == "/api/admin/config":
            if not self.require_admin():
                return
            key = cfg.get("api_key", "")
            self.send_json(200, {"models": cfg.get("models") or [], "base_url": cfg.get("base_url", ""), "model": cfg.get("model", ""), "temperature": cfg.get("temperature"), "api_key_set": bool(key), "api_key_tail": key[-4:] if key else ""})
        elif path == "/api/admin/usage":
            if not self.require_admin():
                return
            self.send_json(200, usage_summary())
        elif path == "/api/admin/overview":
            if not self.require_admin():
                return
            self.send_json(200, self.admin_overview(cfg))
        else:
            self.send_json(404, {"error": "not found"})

    # ---- POST / PUT ----
    def do_PUT(self):
        self.do_POST()

    def do_POST(self):
        path = self.path.split("?")[0]
        if path == "/_auth_verify":
            return self.handle_verify()
        cfg = load()
        data = self.body()
        if data is None or not isinstance(data, dict):
            return self.send_json(400, {"error": "请求格式不对"})
        if path.startswith("/api/") and not self.csrf_ok():
            return self.send_json(403, {"error": "请从本站页面内发起请求"})
        if path == "/api/handoff":
            if limited(_handoff_hits, self.ip(), 20, 3600):
                return self.send_json(429, {"error": "太频繁"})
            tok, nonce, now = secrets.token_urlsafe(24), secrets.token_urlsafe(24), time.time()
            with _handoff_lock:
                for k in [k for k, v in _handoffs.items() if v[0] < now]:
                    del _handoffs[k]
                if len(_handoffs) >= 200:
                    return self.send_json(503, {"error": "太忙"})
                _handoffs[tok] = (now + 900, nonce, json.dumps(data, ensure_ascii=False).encode())
            return self.send_json(200, {"token": tok}, {"Set-Cookie": f"yz_ho={nonce}; Path={APP_PREFIX}/api/handoff; Max-Age=900; HttpOnly; SameSite=Lax"})
        if path == "/api/auth/register":
            return self.send_json(426, {"error": "页面已升级为审核注册制，请刷新页面后提交账号申请"})
        if path == "/api/auth/apply":
            return self.apply_account(cfg, data)
        if path == "/api/auth/login":
            return self.login_account(cfg, data)
        if path == "/api/auth/logout":
            tok = self.cookie("yz_sess")
            if tok:
                th = session_key(tok)
                invalidate_session_cache(tok_hash=th)
                with sdb() as c:
                    c.execute("DELETE FROM sessions WHERE token=?", (th,))
            secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
            return self.send_json(200, {"ok": True}, {"Set-Cookie": f"yz_sess=; Path={APP_PREFIX}/; Max-Age=0; HttpOnly; SameSite=Lax{secure}"})
        if path == "/api/auth/logout-all":
            u = self.require_user()
            if not u:
                return
            with sdb() as c:
                c.execute("UPDATE users SET token_version = token_version + 1 WHERE id=?", (u[0],))
                c.execute("DELETE FROM sessions WHERE uid=?", (u[0],))
                write_audit(c, u[0], "logout_all", u[1], self.ip())
            invalidate_session_cache(uid=u[0])
            secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
            return self.send_json(200, {"ok": True}, {"Set-Cookie": f"yz_sess=; Path={APP_PREFIX}/; Max-Age=0; HttpOnly; SameSite=Lax{secure}"})
        if path == "/api/auth/password":
            return self.change_password(data)
        if path == "/api/auth/offline-lease":
            return self.issue_offline_lease(cfg, data)
        if path == "/api/sync":
            return self.sync(data)
        if path == "/api/admin/config":
            u = self.require_admin()
            if not u:
                return
            for k in ("base_url", "model"):
                if isinstance(data.get(k), str):
                    cfg[k] = data[k].strip()
            if isinstance(data.get("models"), list):
                cfg["models"] = [str(m).strip() for m in data["models"] if str(m).strip()][:20]
            if isinstance(data.get("api_key"), str) and data["api_key"].strip():
                cfg["api_key"] = data["api_key"].strip()
            t = data.get("temperature")
            cfg["temperature"] = float(t) if isinstance(t, (int, float)) else None
            save(cfg)
            with sdb() as c:
                write_audit(c, u[0], "admin_config", "", self.ip())
            return self.send_json(200, {"ok": True})
        if path == "/api/admin/test":
            if not self.require_admin():
                return
            if not ready(cfg):
                return self.send_json(400, {"error": "地址、模型、密钥要先填全"})
            try:
                t0 = time.time()
                with upstream(cfg, [{"role": "user", "content": "用一句中文说：连接成功"}], False, 40, kind="test") as r:
                    reply = json.load(r)["choices"][0]["message"]["content"]
                return self.send_json(200, {"ok": True, "reply": reply, "ms": int((time.time() - t0) * 1000)})
            except Exception as e:  # noqa: BLE001
                return self.send_json(502, {"error": upstream_error(e)})
        if path.startswith("/api/admin/"):
            return self.admin_action(path, data)
        if path.startswith("/api/agent/"):
            u = self.require_user()
            if not u:
                return
            if path == "/api/agent/chat":
                return self.chat(cfg, data, u[0])
            if path == "/api/agent/ink":
                return self.ink(cfg, data, u[0])
            if path == "/api/agent/sent":
                return self.sent(cfg, data, u[0])
            if path == "/api/agent/trans":
                return self.trans(cfg, data, u[0])
            if path == "/api/agent/remember":
                return self.remember(cfg, data, u[0])
        self.send_json(404, {"error": "not found"})

    def apply_account(self, cfg: dict, data: dict):
        if cfg.get("allow_register") is False:
            return self.send_json(403, {"error": "暂不开放新账号申请，请联系管理员"})
        name = str(data.get("name", "")).strip()
        pw = str(data.get("password", ""))
        note = str(data.get("note", "")).strip()[:200]
        ip = self.ip()
        now = time.time()
        blocked = 0
        with sdb() as c:
            blocked = _rate_blocked(c, f"apply:{ip}", APPLY_IP_MAX, APPLY_IP_WINDOW, now)
        if blocked:
            return self.send_json(429, {"error": "提交申请太频繁了，请稍后再试"})
        if err := valid_username(name):
            return self.send_json(400, {"error": err})
        if err := valid_password(pw, name):
            return self.send_json(400, {"error": err})
        pw_hash = hash_pw(pw)
        err_resp = None
        try:
            with sdb() as c:
                c.execute("BEGIN IMMEDIATE")
                if c.execute("SELECT COUNT(*) FROM registration_requests WHERE status='pending'").fetchone()[0] >= MAX_PENDING_REQUESTS:
                    err_resp = (429, {"error": "当前待审批申请过多，请联系管理员处理"})
                elif c.execute("SELECT 1 FROM users WHERE username=?", (name,)).fetchone():
                    err_resp = (409, {"error": "该用户名已存在"})
                elif c.execute("SELECT 1 FROM registration_requests WHERE username=? AND status='pending'", (name,)).fetchone():
                    err_resp = (409, {"error": "该用户名已有待审核申请，请等待管理员同意"})
                else:
                    c.execute(
                        "INSERT INTO registration_requests (username, pw_hash, note, status, ip, ua, created) VALUES (?,?,?,'pending',?,?,?)",
                        (name, pw_hash, note, ip, self.ua(), now),
                    )
                    _rate_fail(c, f"apply:{ip}", APPLY_IP_MAX, APPLY_IP_WINDOW, 3600, now, cap_mult=1)
                    write_audit(c, None, "apply_account", name, ip, note)
        except sqlite3.IntegrityError:
            return self.send_json(409, {"error": "该用户名已存在或已在待审核队列"})
        if err_resp:
            return self.send_json(*err_resp)
        return self.send_json(202, {"pending": True, "name": name, "message": "注册申请已提交，需管理员同意后才能登录使用"})

    def login_account(self, cfg: dict, data: dict):
        name = str(data.get("name", "")).strip()
        pw = str(data.get("password", ""))
        ip = self.ip()
        now = time.time()
        acct_bucket = f"acct:{name.lower()}" if name else ""
        ip_bucket = f"ip:{ip}"
        ip_wait = acct_wait = 0
        user_row = req_row = None
        with sdb() as c:
            ip_wait = _rate_blocked(c, ip_bucket, IP_FAIL_MAX, IP_WINDOW, now)
            if not ip_wait and acct_bucket:
                acct_wait = _rate_blocked(c, acct_bucket, ACCT_FAIL_MAX, ACCT_WINDOW, now)
            if not ip_wait and not acct_wait:
                user_row = c.execute("SELECT id, username, pw, role, status, token_version FROM users WHERE username=?", (name,)).fetchone()
                req_row = None if user_row else c.execute("SELECT pw_hash, status FROM registration_requests WHERE username=? ORDER BY id DESC LIMIT 1", (name,)).fetchone()
        if ip_wait:
            return self.send_json(429, {"error": "失败次数过多，请 15 分钟后再试"})
        if acct_wait:
            mins = max(1, (acct_wait + 59) // 60)
            return self.send_json(429, {"error": f"密码尝试次数过多，该账号已暂时锁定（约 {mins} 分钟后再试）"})

        if not name or not pw or (not user_row and not req_row):
            check_pw(pw or "placeholder", _DUMMY_HASH)
            wait = 0
            with sdb() as c:
                _rate_fail(c, ip_bucket, IP_FAIL_MAX, IP_WINDOW, IP_WINDOW, now, cap_mult=2)
                if acct_bucket:
                    wait = _rate_fail(c, acct_bucket, ACCT_FAIL_MAX, ACCT_WINDOW, ACCT_WINDOW, now)
            if wait:
                return self.send_json(429, {"error": "密码尝试次数过多，账号已暂时锁定"})
            return self.send_json(403, {"error": "用户名或密码不正确"})

        if user_row:
            uid, uname, stored_pw, role, status, tv = user_row
            ok = check_pw(pw, stored_pw)
            if not ok:
                wait = 0
                with sdb() as c:
                    _rate_fail(c, ip_bucket, IP_FAIL_MAX, IP_WINDOW, IP_WINDOW, now, cap_mult=2)
                    wait = _rate_fail(c, acct_bucket, ACCT_FAIL_MAX, ACCT_WINDOW, ACCT_WINDOW, now)
                    write_audit(c, uid, "login_fail", uname, ip, "bad_password")
                if wait:
                    return self.send_json(429, {"error": "密码尝试次数过多，账号已暂时锁定"})
                return self.send_json(403, {"error": "用户名或密码不正确"})
            if status != "active":
                with sdb() as c:
                    write_audit(c, uid, "login_blocked", uname, ip, "disabled")
                return self.send_json(403, {"error": "该账号已被停用，请联系管理员"})
        else:
            stored_pw, req_status = req_row
            ok = check_pw(pw, stored_pw)
            if not ok:
                wait = 0
                with sdb() as c:
                    _rate_fail(c, ip_bucket, IP_FAIL_MAX, IP_WINDOW, IP_WINDOW, now, cap_mult=2)
                    wait = _rate_fail(c, acct_bucket, ACCT_FAIL_MAX, ACCT_WINDOW, ACCT_WINDOW, now)
                if wait:
                    return self.send_json(429, {"error": "密码尝试次数过多，账号已暂时锁定"})
                return self.send_json(403, {"error": "用户名或密码不正确"})
            msg = "该账号申请正在等待管理员审核，同意后即可登录" if req_status == "pending" else "该账号申请未通过审核，如有疑问请联系管理员"
            return self.send_json(403, {"error": msg})

        tok = secrets.token_urlsafe(32)
        exp = now + SESSION_DAYS * 86400
        with sdb() as c:
            c.execute("DELETE FROM sessions WHERE exp<?", (now,))
            c.execute(
                "INSERT INTO sessions (token, uid, token_version, ip, ua, created, last_seen, exp) VALUES (?,?,?,?,?,?,?,?)",
                (session_key(tok), uid, tv, ip, self.ua(), now, now, exp),
            )
            c.execute("UPDATE users SET last_login=? WHERE id=?", (now, uid))
            _rate_clear(c, acct_bucket)
            write_audit(c, uid, "login_ok", uname, ip)
        secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
        return self.send_json(
            200,
            {"uid": uid, "name": uname, "role": role},
            {"Set-Cookie": f"yz_sess={tok}; Path={APP_PREFIX}/; Max-Age={SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax{secure}"},
        )

    def change_password(self, data: dict):
        u = self.require_user()
        if not u:
            return
        uid, uname, role, _ = u
        old_pw = str(data.get("old_password", ""))
        new_pw = str(data.get("new_password", ""))
        if err := valid_password(new_pw, uname):
            return self.send_json(400, {"error": err})
        with sdb() as c:
            row = c.execute("SELECT pw, token_version FROM users WHERE id=?", (uid,)).fetchone()
        if not row or not check_pw(old_pw, row[0]):
            return self.send_json(403, {"error": "原密码不正确"})
        new_hash = hash_pw(new_pw)
        now = time.time()
        new_tok = secrets.token_urlsafe(32)
        exp = now + SESSION_DAYS * 86400
        new_tv = row[1] + 1
        with sdb() as c:
            c.execute("BEGIN IMMEDIATE")
            c.execute("UPDATE users SET pw=?, token_version=? WHERE id=?", (new_hash, new_tv, uid))
            c.execute("DELETE FROM sessions WHERE uid=?", (uid,))
            c.execute(
                "INSERT INTO sessions (token, uid, token_version, ip, ua, created, last_seen, exp) VALUES (?,?,?,?,?,?,?,?)",
                (session_key(new_tok), uid, new_tv, self.ip(), self.ua(), now, now, exp),
            )
            write_audit(c, uid, "change_password", uname, self.ip())
        invalidate_session_cache(uid=uid)
        secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
        return self.send_json(
            200,
            {"ok": True},
            {"Set-Cookie": f"yz_sess={new_tok}; Path={APP_PREFIX}/; Max-Age={SESSION_DAYS * 86400}; HttpOnly; SameSite=Lax{secure}"},
        )

    def issue_offline_lease(self, cfg: dict, data: dict):
        u = self.require_user()
        if not u:
            return
        uid, uname, role, tv = u
        device_id = str(data.get("deviceId") or "").strip()[:64]
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", device_id):
            return self.send_json(400, {"error": "设备标识格式无效"})
        now = int(time.time())
        exp = now + OFFLINE_LEASE_SEC
        payload = {"uid": uid, "name": uname, "role": role, "deviceId": device_id, "tv": tv, "iat": now, "exp": exp}
        token, pub = sign_lease(cfg, payload)
        with sdb() as c:
            write_audit(c, uid, "offline_lease", uname, self.ip(), device_id)
        return self.send_json(200, {"lease": token, "pub": pub, **payload})

    def admin_overview(self, cfg: dict) -> dict:
        with sdb() as c:
            reqs = [
                {"id": r[0], "username": r[1], "note": r[2], "status": r[3], "ip": r[4], "created": r[5], "reviewedAt": r[6], "rejectReason": r[7]}
                for r in c.execute("SELECT id, username, note, status, ip, created, reviewed_at, reject_reason FROM registration_requests ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, id DESC LIMIT 100")
            ]
            users = [
                {"id": r[0], "username": r[1], "role": r[2], "status": r[3], "created": r[4], "lastLogin": r[5], "sessions": r[6], "rows": r[7]}
                for r in c.execute(
                    """
                    SELECT u.id, u.username, u.role, u.status, u.created, u.last_login,
                           (SELECT COUNT(*) FROM sessions s WHERE s.uid=u.id AND s.exp>?),
                           (SELECT COUNT(*) FROM rows rw WHERE rw.uid=u.id)
                    FROM users u ORDER BY CASE u.role WHEN 'admin' THEN 0 ELSE 1 END, u.id ASC
                    """,
                    (time.time(),),
                )
            ]
            audits = [
                {"id": r[0], "t": r[1], "actorUid": r[2], "action": r[3], "target": r[4], "ip": r[5], "detail": r[6]}
                for r in c.execute("SELECT id, t, actor_uid, action, target, ip, detail FROM audit_logs ORDER BY id DESC LIMIT 60")
            ]
        key = cfg.get("api_key", "")
        return {
            "requests": reqs,
            "users": users,
            "audits": audits,
            "usage": usage_summary(),
            "config": {
                "models": cfg.get("models") or [],
                "base_url": cfg.get("base_url", ""),
                "model": cfg.get("model", ""),
                "temperature": cfg.get("temperature"),
                "api_key_set": bool(key),
                "api_key_tail": key[-4:] if key else "",
            },
        }

    def admin_action(self, path: str, data: dict):
        u = self.require_admin()
        if not u:
            return
        admin_uid, admin_name, _, _ = u
        now = time.time()
        ip = self.ip()
        if path == "/api/admin/requests/approve":
            req_id = int(data.get("id") or 0)
            resp = (200, {})
            with sdb() as c:
                c.execute("BEGIN IMMEDIATE")
                row = c.execute("SELECT username, pw_hash, status FROM registration_requests WHERE id=?", (req_id,)).fetchone()
                if not row:
                    resp = (404, {"error": "申请不存在"})
                elif row[2] != "pending":
                    resp = (409, {"error": "该申请已处理"})
                elif c.execute("SELECT 1 FROM users WHERE username=?", (row[0],)).fetchone():
                    resp = (409, {"error": "用户名已被正式账号占用"})
                else:
                    new_uid = c.execute(
                        "INSERT INTO users (username, pw, role, status, token_version, created, approved_at, approved_by) VALUES (?,?,'user','active',1,?,?,?)",
                        (row[0], row[1], now, now, admin_uid),
                    ).lastrowid
                    c.execute("UPDATE registration_requests SET status='approved', pw_hash='', reviewed_at=?, reviewed_by=? WHERE id=?", (now, admin_uid, req_id))
                    write_audit(c, admin_uid, "approve_user", row[0], ip, f"uid={new_uid}")
                    resp = (200, {"ok": True, "uid": new_uid, "username": row[0]})
            return self.send_json(*resp)
        if path == "/api/admin/requests/reject":
            req_id = int(data.get("id") or 0)
            reason = str(data.get("reason") or "").strip()[:200]
            resp = (200, {"ok": True})
            with sdb() as c:
                c.execute("BEGIN IMMEDIATE")
                row = c.execute("SELECT username, status FROM registration_requests WHERE id=?", (req_id,)).fetchone()
                if not row:
                    resp = (404, {"error": "申请不存在"})
                elif row[1] != "pending":
                    resp = (409, {"error": "该申请已处理"})
                else:
                    c.execute("UPDATE registration_requests SET status='rejected', pw_hash='', reviewed_at=?, reviewed_by=?, reject_reason=? WHERE id=?", (now, admin_uid, reason, req_id))
                    write_audit(c, admin_uid, "reject_user", row[0], ip, reason)
            return self.send_json(*resp)
        if path == "/api/admin/users/create":
            name = str(data.get("username", "")).strip()
            pw = str(data.get("password", ""))
            role = "admin" if data.get("role") == "admin" else "user"
            if err := valid_username(name):
                return self.send_json(400, {"error": err})
            if err := valid_password(pw, name):
                return self.send_json(400, {"error": err})
            pw_hash = hash_pw(pw)
            try:
                with sdb() as c:
                    c.execute("BEGIN IMMEDIATE")
                    new_uid = c.execute(
                        "INSERT INTO users (username, pw, role, status, token_version, created, approved_at, approved_by) VALUES (?,?,?,?,1,?,?,?)",
                        (name, pw_hash, role, "active", now, now, admin_uid),
                    ).lastrowid
                    c.execute("UPDATE registration_requests SET status='rejected', pw_hash='', reviewed_at=?, reviewed_by=?, reject_reason='管理员直接创建' WHERE username=? AND status='pending'", (now, admin_uid, name))
                    write_audit(c, admin_uid, "create_user", name, ip, f"uid={new_uid},role={role}")
            except sqlite3.IntegrityError:
                return self.send_json(409, {"error": "该用户名已存在"})
            return self.send_json(200, {"ok": True, "uid": new_uid, "username": name})
        if path == "/api/admin/users/status":
            target_uid = int(data.get("uid") or 0)
            status = data.get("status")
            if status not in ("active", "disabled"):
                return self.send_json(400, {"error": "状态不对"})
            resp = (200, {"ok": True})
            with sdb() as c:
                c.execute("BEGIN IMMEDIATE")
                row = c.execute("SELECT username, role, status FROM users WHERE id=?", (target_uid,)).fetchone()
                if not row:
                    resp = (404, {"error": "用户不存在"})
                elif status == "disabled" and row[1] == "admin" and c.execute("SELECT COUNT(*) FROM users WHERE role='admin' AND status='active'").fetchone()[0] <= 1:
                    resp = (400, {"error": "不能停用最后一个启用中的管理员"})
                else:
                    if status == "disabled":
                        c.execute("UPDATE users SET status='disabled', token_version=token_version+1 WHERE id=?", (target_uid,))
                        c.execute("DELETE FROM sessions WHERE uid=?", (target_uid,))
                    else:
                        c.execute("UPDATE users SET status='active' WHERE id=?", (target_uid,))
                        _rate_clear(c, f"acct:{row[0].lower()}")
                    write_audit(c, admin_uid, f"user_{status}", row[0], ip, f"uid={target_uid}")
            if resp[0] == 200:
                invalidate_session_cache(uid=target_uid)
            return self.send_json(*resp)
        if path == "/api/admin/users/logout-all":
            target_uid = int(data.get("uid") or 0)
            resp = (200, {"ok": True})
            with sdb() as c:
                c.execute("BEGIN IMMEDIATE")
                row = c.execute("SELECT username FROM users WHERE id=?", (target_uid,)).fetchone()
                if not row:
                    resp = (404, {"error": "用户不存在"})
                else:
                    c.execute("UPDATE users SET token_version=token_version+1 WHERE id=?", (target_uid,))
                    c.execute("DELETE FROM sessions WHERE uid=?", (target_uid,))
                    write_audit(c, admin_uid, "force_logout_all", row[0], ip, f"uid={target_uid}")
            if resp[0] == 200:
                invalidate_session_cache(uid=target_uid)
            return self.send_json(*resp)
        if path == "/api/admin/users/reset-password":
            target_uid = int(data.get("uid") or 0)
            new_pw = str(data.get("password", ""))
            with sdb() as c:
                row = c.execute("SELECT username FROM users WHERE id=?", (target_uid,)).fetchone()
            if not row:
                return self.send_json(404, {"error": "用户不存在"})
            if err := valid_password(new_pw, row[0]):
                return self.send_json(400, {"error": err})
            pw_hash = hash_pw(new_pw)
            with sdb() as c:
                c.execute("BEGIN IMMEDIATE")
                c.execute("UPDATE users SET pw=?, token_version=token_version+1 WHERE id=?", (pw_hash, target_uid))
                c.execute("DELETE FROM sessions WHERE uid=?", (target_uid,))
                _rate_clear(c, f"acct:{row[0].lower()}")
                write_audit(c, admin_uid, "reset_password", row[0], ip, f"uid={target_uid}")
            invalidate_session_cache(uid=target_uid)
            return self.send_json(200, {"ok": True})
        if path == "/api/admin/users/delete":
            target_uid = int(data.get("uid") or 0)
            resp = (200, {"ok": True})
            with sdb() as c:
                c.execute("BEGIN IMMEDIATE")
                row = c.execute("SELECT username, role FROM users WHERE id=?", (target_uid,)).fetchone()
                if not row:
                    resp = (404, {"error": "用户不存在"})
                elif target_uid == admin_uid:
                    resp = (400, {"error": "不能删除当前正在登录的管理员自己"})
                elif row[1] == "admin" and c.execute("SELECT COUNT(*) FROM users WHERE role='admin' AND status='active'").fetchone()[0] <= 1:
                    resp = (400, {"error": "不能删除最后一个管理员"})
                else:
                    c.execute("DELETE FROM sessions WHERE uid=?", (target_uid,))
                    c.execute("DELETE FROM rows WHERE uid=?", (target_uid,))
                    c.execute("DELETE FROM users WHERE id=?", (target_uid,))
                    write_audit(c, admin_uid, "delete_user", row[0], ip, f"uid={target_uid}")
            if resp[0] == 200:
                invalidate_session_cache(uid=target_uid)
            return self.send_json(*resp)
        return self.send_json(404, {"error": "not found"})

    def sync(self, data: dict):
        """按条同步：以服务端会话 UID 为唯一数据边界；客户端 account/uid 仅作防串号校验"""
        u = self.user()
        if not u:
            return self.send_json(401, {"error": "没登录"})
        uid, uname = u[0], u[1]
        if data.get("uid") is not None and int(data.get("uid") or 0) != uid:
            return self.send_json(409, {"error": "账号已变更，请刷新页面后继续同步"})
        if data.get("account") is not None and data.get("account") != uname:
            return self.send_json(409, {"error": "账号已变更，请刷新页面后继续同步"})
        push = data.get("push") or []
        since = int(data.get("since") or 0)
        if not isinstance(push, list) or len(push) > 2000:
            return self.send_json(400, {"error": "参数不对"})
        with sdb() as c:
            c.execute("BEGIN IMMEDIATE")  # 先拿写锁再读序号，两台设备同时同步也不会拿到同一个号
            seq = c.execute("SELECT seq FROM users WHERE id=?", (uid,)).fetchone()[0]
            mine = set()
            for it in push:
                tbl, k, t = str(it.get("tbl", "")), str(it.get("k", ""))[:500], float(it.get("t") or 0)
                if tbl not in SYNC_TABLES or not k:
                    continue
                old = c.execute("SELECT t FROM rows WHERE uid=? AND tbl=? AND k=?", (uid, tbl, k)).fetchone()
                if old and (old[0] > t or t <= 1):  # t<=1 是首次登录导入的本机旧数据，服务器上已有的不覆盖
                    continue
                seq += 1
                raw = json.dumps(it.get("row"), ensure_ascii=False)
                if len(raw) > 2_000_000:
                    continue
                c.execute("INSERT OR REPLACE INTO rows VALUES (?,?,?,?,?,?)", (uid, tbl, k, raw, t, seq))
                mine.add(seq)
            c.execute("UPDATE users SET seq=? WHERE id=?", (seq, uid))
            got = c.execute("SELECT tbl, k, data, t, seq FROM rows WHERE uid=? AND seq>? ORDER BY seq LIMIT 3000", (uid, since)).fetchall()
        pull = [{"tbl": r[0], "k": r[1], "row": json.loads(r[2]), "t": r[3]} for r in got if r[4] not in mine]
        last = got[-1][4] if got else since
        return self.send_json(200, {"pull": pull, "seq": max(last, since) if len(got) == 3000 else seq, "more": len(got) == 3000})

    def trans(self, cfg: dict, data: dict, uid: int = 0):
        """外刊逐句翻译：返回每段的 [[英文句, 中文], ...]，存起来下次直接给"""
        aid = str(data.get("id", ""))
        if not re.fullmatch(r"(voa|wiki)-\d+", aid):
            return self.send_json(400, {"error": "参数不对"})
        try:
            paras = [str(p["t"])[:4000] for p in json.load(open(os.path.join(ARTICLES_DIR, aid + ".json")))["paras"]]
        except (OSError, ValueError, KeyError, TypeError):
            return self.send_json(404, {"error": "没有这篇文章"})
        if not paras or len(paras) > 200 or sum(map(len, paras)) > 40000:
            return self.send_json(400, {"error": "文章太长"})
        p = os.path.join(TRANS_DIR, aid + ".json")
        if os.path.exists(p):
            return self.send_json(200, json.load(open(p)))
        if limited(_trans_hits, self.ip(), 20, 3600):
            return self.send_json(429, {"error": "翻译太频繁，过一会儿再试"})
        with _lock:
            if aid in _trans_busy:
                return self.send_json(409, {"error": "正在翻译，稍等再试"})
            _trans_busy.add(aid)
        try:
            res = translate_paras(cfg, paras, p)
            if res is None:
                return self.send_json(502, {"error": "译文格式不对，再试一次"})
            return self.send_json(200, res)
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e) if isinstance(e, urllib.error.URLError) else "翻译失败，再试一次"})
        finally:
            with _lock:
                _trans_busy.discard(aid)

    def ink(self, cfg: dict, data: dict, uid: int = 0):
        """手写笔记截图 → 文字：用能看图的模型"""
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        if limited(_ink_hits, self.ip(), 200, 600):
            return self.send_json(429, {"error": "识别太频繁"})
        png = data.get("png")
        if not isinstance(png, str) or not png.startswith("data:image/png;base64,") or len(png) > 240_000:
            return self.send_json(400, {"error": "图片不对"})
        text = INK
        if isinstance(data.get("covered"), str) and data["covered"].strip():
            text += "\n被这块笔迹圈住或划到的印刷词（图里没有印刷字）：" + data["covered"][:200]
        if isinstance(data.get("near"), str) and data["near"].strip():
            text += "\n附近的印刷文字（只帮你认字，不要输出）：" + data["near"][:300]
        msgs = [{"role": "user", "content": [{"type": "text", "text": text}, {"type": "image_url", "image_url": {"url": png}}]}]
        vision = cfg.get("vision_model") or next((m for m in models(cfg) if "gemini" in m.lower()), None)
        try:
            with upstream(cfg, msgs, False, 3000, 0, model=vision, kind="ink", uid=uid) as r:
                out = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        self.send_json(200, {"text": out[:300]})

    def chat(self, cfg: dict, data: dict, uid: int = 0):
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        if limited(_hits, self.ip(), *RATE):
            return self.send_json(429, {"error": "问得太快了，歇一会儿再问"})
        turns = clean_turns(data.get("messages"))
        if not turns or turns[-1]["role"] not in ("user", "tool"):
            return self.send_json(400, {"error": "没有问题"})
        sys_msg = SYSTEM + f"\n\n今天是 {today()}。" + "\n\n## 关于这位学习者\n" + profile_block(data)
        last = next((str(t.get("content") or "") for t in reversed(turns) if t.get("role") == "user"), "")
        c0 = data.get("context") or {}
        if (isinstance(c0, dict) and c0.get("sentence")) or re.search(r"长难句|句子|这句|主干|结构|拆解|从句", last):
            sys_msg += LONG_GUIDE
        kind = cet_kind(last, c0 if isinstance(c0, dict) else {})
        if kind:
            sys_msg += "\n\n## 这类题怎么讲（名师方法，照这个思路讲，但不要提出处；回答格式仍按上面的要求，简短）\n" + CET_GUIDES[kind]
        ctx = context_block(data.get("context") or {})
        if ctx:
            sys_msg += "\n\n" + ctx
        try:
            pick = data.get("model") if data.get("model") in models(cfg) else None
            r = upstream(cfg, [{"role": "system", "content": sys_msg}, *turns], True, 8000, model=pick, tools=TOOLS if data.get("tools") else None, uid=uid)
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        calls: dict[int, dict] = {}
        try:
            with r:
                for line in r:
                    line = line.strip()
                    if not line.startswith(b"data:"):
                        continue
                    payload = line[5:].strip()
                    if payload == b"[DONE]":
                        break
                    try:
                        d = json.loads(payload)["choices"][0].get("delta") or {}
                    except (json.JSONDecodeError, KeyError, IndexError, TypeError):
                        continue
                    delta = d.get("content")
                    if d.get("reasoning_content"):
                        self.wfile.write(b"data: " + json.dumps({"think": d["reasoning_content"]}, ensure_ascii=False).encode() + b"\n\n")
                        self.wfile.flush()
                    for tc in d.get("tool_calls") or []:
                        c = calls.setdefault(tc.get("index", 0), {"id": "", "name": "", "args": ""})
                        f = tc.get("function") or {}
                        c["id"] = tc.get("id") or c["id"]
                        c["name"] = c["name"] or f.get("name") or ""
                        c["args"] += f.get("arguments") or ""
                    if delta:
                        self.wfile.write(b"data: " + json.dumps({"t": delta}, ensure_ascii=False).encode() + b"\n\n")
                        self.wfile.flush()
            if calls:
                out = [{"id": c["id"] or f"call_{k}", "name": c["name"], "args": c["args"] or "{}"} for k, c in sorted(calls.items()) if c["name"]]
                self.wfile.write(b"data: " + json.dumps({"calls": out}, ensure_ascii=False).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa: BLE001
            try:
                self.wfile.write(b"data: " + json.dumps({"error": upstream_error(e)}, ensure_ascii=False).encode() + b"\n\n")
            except OSError:
                pass

    def sent(self, cfg: dict, data: dict, uid: int = 0):
        """生词本出处句 → 中文译文"""
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        s = str(data.get("sentence") or "").strip()
        if not s or len(s) > 800:
            return self.send_json(400, {"error": "句子不对"})
        if limited(_sent_hits, self.ip(), 200, 3600):
            return self.send_json(429, {"error": "翻译太频繁"})
        msgs = [{"role": "user", "content": "把下面这句英语考试原文翻成通顺的中文，只输出译文：\n" + s}]
        try:
            with upstream(cfg, msgs, False, 600, 0.2, kind="sent", uid=uid) as r:
                zh = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        self.send_json(200, {"zh": zh[:600]})

    def remember(self, cfg: dict, data: dict, uid: int = 0):
        if not ready(cfg):
            return self.send_json(503, {"error": "AI 助教还没配置好"})
        if limited(_hits, self.ip(), *RATE):
            return self.send_json(429, {"error": "太频繁"})
        turns = clean_turns(data.get("messages"))
        if not turns:
            return self.send_json(200, {"profile": None})
        profile = str(data.get("profile") or "")[:3000]
        convo = "\n".join(f"{'学习者' if t['role'] == 'user' else '助教'}：{t['content'][:1500]}" for t in turns if t["role"] in ("user", "assistant") and t["content"])
        msgs = [{"role": "system", "content": REMEMBER + f"\n今天是 {today()}，写日期时用完整年份。"}, {"role": "user", "content": f"现在的档案：\n{profile or '（空的）'}\n\n对话：\n{convo}"}]
        try:
            with upstream(cfg, msgs, False, 1600, 0, kind="remember", uid=uid) as r:
                text = (json.load(r)["choices"][0]["message"]["content"] or "").strip()
        except Exception as e:  # noqa: BLE001
            return self.send_json(502, {"error": upstream_error(e)})
        text = re.sub(r"^```(?:markdown|md)?\s*|\s*```$", "", text).strip()
        self.send_json(200, {"profile": None if not text or text.upper().startswith("NOCHANGE") else text[:4000]})


def upstream_error(e: Exception) -> str:
    if isinstance(e, urllib.error.HTTPError):
        try:
            detail = json.loads(e.read() or b"{}").get("error", {})
            msg = detail.get("message") if isinstance(detail, dict) else str(detail)
        except Exception:  # noqa: BLE001
            msg = ""
        return f"模型接口返回 {e.code}{'：' + msg[:200] if msg else ''}"
    if isinstance(e, urllib.error.URLError):
        return f"连不上模型接口：{e.reason}"
    return f"模型接口出错：{type(e).__name__}"


ADMIN_HTML = """<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>英语之道 · 管理后台</title>
<style>
*{box-sizing:border-box}body{margin:0;font:15px/1.6 system-ui,-apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif;background:#f4f3ef;color:#1d1d1f}
main{max-width:680px;margin:40px auto;padding:0 20px}h1{font-size:22px;margin:0 0 4px}p.sub{color:#6b6b70;margin:0 0 24px}
.card{background:#fff;border-radius:14px;padding:22px;box-shadow:0 1px 2px rgba(0,0,0,.06),0 0 0 1px rgba(0,0,0,.05);margin-bottom:16px}
label{display:block;font-size:13px;color:#6b6b70;margin:14px 0 6px}label:first-child{margin-top:0}
input{width:100%;height:40px;border:0;border-radius:9px;padding:0 12px;font:inherit;background:#f4f3ef;outline:none}input:focus{box-shadow:0 0 0 2px #2f6bff55}
.row{display:flex;gap:10px;margin-top:16px;align-items:center;flex-wrap:wrap}button{height:38px;border:0;border-radius:999px;padding:0 16px;font:inherit;font-weight:600;cursor:pointer;background:#ecebe6;color:#1d1d1f}
button.primary{background:#2f6bff;color:#fff}button:disabled{opacity:.5}.hint{font-size:13px;color:#6b6b70;margin-top:6px}
#msg{margin-top:14px;font-size:14px;white-space:pre-wrap}.ok{color:#1a7f45}.err{color:#c62828}
table{width:100%;font-size:13.5px;border-collapse:collapse}td,th{padding:6px 4px;border-bottom:1px solid #eee;text-align:left}
</style></head><body><main>
<h1>英语之道 · 管理后台</h1><p class="sub">需管理员账号登录后访问。完整账号与审核界面也可直接在站内「管理后台」打开。</p>
<div class="card"><label>模型配置</label>
<label>接口地址（到 /v1 为止）</label><input id="base_url" placeholder="https://api.deepseek.com/v1">
<label>模型名</label><input id="model" placeholder="deepseek-chat">
<label>API Key</label><input id="api_key" type="password" autocomplete="off"><div class="hint" id="keyhint"></div>
<label>温度（可空，默认用接口的）</label><input id="temperature" inputmode="decimal" placeholder="0.3">
<div class="row"><button class="primary" id="save">保存</button><button id="test">测试连接</button><a href="./manage"><button type="button">打开完整管理台</button></a></div>
<div id="msg"></div></div>
<div class="card"><label>模型用量</label><table id="ut"></table><div class="hint" id="uhint"></div></div>
</main><script>
const $=id=>document.getElementById(id), base=location.pathname.replace(/\/admin\/?$/,"");
async function api(p,o={}){const r=await fetch(base+p,{credentials:"same-origin",headers:{"Content-Type":"application/json","X-Requested-With":"cetpath"},...o});let d={};try{d=await r.json()}catch{}return[r.status,d]}
const KIND={chat:"提问",ink:"手写识别",trans:"外刊翻译",remember:"更新记忆",sent:"生词原句翻译",test:"测试连接"},fmt=n=>Number(n||0).toLocaleString("zh-CN");
async function boot(){const[s,d]=await api("/api/admin/overview");if(s!==200){location.replace(base+"/welcome");return}
const c=d.config||{},u=d.usage||{};$("base_url").value=c.base_url||"";$("model").value=c.model||"";$("temperature").value=c.temperature??"";
$("api_key").value="";$("api_key").placeholder=c.api_key_set?"已保存（不改就留空）":"sk-...";$("keyhint").textContent=c.api_key_set?"已保存的密钥尾号 "+c.api_key_tail:"还没填";
const t=$("ut");t.replaceChildren();const row=v=>{const tr=t.insertRow();v.forEach(x=>tr.insertCell().textContent=String(x))};
row(["范围","次数","输入","输出"]);[["今天",u.today],["近 7 天",u.week],["全部",u.all]].forEach(([l,x])=>row([l,fmt(x?.calls),fmt(x?.in),fmt(x?.out)]));
(u.by||[]).forEach(x=>row([(KIND[x.kind]||x.kind)+" · "+x.model,fmt(x.calls),fmt(x.in),fmt(x.out)]));
$("uhint").textContent=u.since?"从 "+new Date(u.since*1000).toLocaleString("zh-CN")+" 开始记录":"还没有调用记录"}
const say=(t,ok)=>{$("msg").textContent=t;$("msg").className=ok?"ok":"err"};
$("save").onclick=async()=>{const t=$("temperature").value.trim();const[s,d]=await api("/api/admin/config",{method:"PUT",body:JSON.stringify({base_url:$("base_url").value,model:$("model").value,api_key:$("api_key").value,temperature:t===""?null:Number(t)})});if(s===200){say("已保存",true);boot()}else say(d.error||"保存失败")};
$("test").onclick=async()=>{$("test").disabled=true;say("测试中…",true);const[s,d]=await api("/api/admin/test",{method:"POST",body:"{}"});$("test").disabled=false;s===200?say("连接成功（"+d.ms+" ms）："+d.reply,true):say(d.error||"失败")};
boot();
</script></body></html>"""


def init_admin_cli(args: list[str]) -> None:
    init_db()
    username = os.environ.get("YZ_ADMIN_NAME", "").strip()
    password = os.environ.get("YZ_ADMIN_PASSWORD", "")
    i = 0
    while i < len(args):
        if args[i] == "--username" and i + 1 < len(args):
            username = args[i + 1].strip()
            i += 2
        elif args[i] == "--password" and i + 1 < len(args):
            password = args[i + 1]
            i += 2
        else:
            sys.exit("usage: agent_server.py init-admin [--username NAME] [--password PW]")
    if not username:
        username = input("请输入非常见管理员用户名（3-24位，禁止 admin/root 等）: ").strip()
    if err := valid_username(username):
        sys.exit(f"用户名不合规：{err}")
    generated = False
    if not password:
        ans = getpass.getpass("请输入管理员密码（至少12位，留空自动生成高强度随机密码）: ")
        if ans:
            password = ans
        else:
            alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$%^&*"
            password = "".join(secrets.choice(alphabet) for _ in range(16))
            generated = True
    if err := valid_password(password, username):
        sys.exit(f"密码不合规：{err}")
    pw_hash = hash_pw(password)
    now = time.time()
    with sdb() as c:
        c.execute("BEGIN IMMEDIATE")
        old = c.execute("SELECT id, role FROM users WHERE username=?", (username,)).fetchone()
        if old:
            c.execute("UPDATE users SET pw=?, role='admin', status='active', token_version=token_version+1 WHERE id=?", (pw_hash, old[0]))
            c.execute("DELETE FROM sessions WHERE uid=?", (old[0],))
            write_audit(c, old[0], "cli_init_admin", username, "127.0.0.1", "updated")
            uid = old[0]
        else:
            uid = c.execute(
                "INSERT INTO users (username, pw, role, status, token_version, created, approved_at) VALUES (?,?,'admin','active',1,?,?)",
                (username, pw_hash, now, now),
            ).lastrowid
            write_audit(c, uid, "cli_init_admin", username, "127.0.0.1", "created")
    cfg = load()
    lease_secret(cfg)
    print(f"管理员账号就绪：uid={uid}, username={username}, db={DB_PATH}")
    if generated:
        print(f"已生成随机强密码（仅本次显示，请立即保存）：{password}")


def main():
    args = sys.argv[1:]
    cmd = args[0] if args else "serve"
    if cmd == "init-admin":
        init_admin_cli(args[1:])
        return
    if cmd == "serve":
        init_db()
        lease_secret(load())
        port = int(args[args.index("--port") + 1]) if "--port" in args else 8787
        host = os.environ.get("YZ_AGENT_HOST", "127.0.0.1")
        print(f"yz-agent on {host}:{port}, config {CONFIG}, db {DB_PATH}", flush=True)
        ThreadingHTTPServer((host, port), Handler).serve_forever()
        return
    sys.exit(__doc__)


if __name__ == "__main__":
    if sys.argv[1:] == ["pretranslate"]:
        pretranslate()
    else:
        main()
