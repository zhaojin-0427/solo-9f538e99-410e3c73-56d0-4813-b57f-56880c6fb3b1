"""SQLite 存取层：稿件版本、播出记录、两个读稿游标、翻段幂等操作。

核心约束：
- script_versions 每次整份换稿产生一个新版本，旧版本保留。
- broadcast_entries 是只读快照，段号全局唯一（一个段号只上屏一次）。
- host_state / interpreter_state 各自保存各自当前所在的播出记录。
- ops(role, op_id) 唯一，保证同一次翻段重发只产生一次副作用。
"""

from __future__ import annotations

import os
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterable

SCHEMA = """
CREATE TABLE IF NOT EXISTS script_versions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    revision    INTEGER NOT NULL UNIQUE,
    request_id  TEXT UNIQUE,
    created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS segments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    version_id  INTEGER NOT NULL REFERENCES script_versions(id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    seg_no      TEXT NOT NULL,
    original    TEXT NOT NULL,
    translation TEXT NOT NULL DEFAULT '',
    UNIQUE (version_id, seg_no)
);
CREATE INDEX IF NOT EXISTS idx_segments_version_seq ON segments(version_id, seq);

CREATE TABLE IF NOT EXISTS broadcast_entries (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    seg_no           TEXT NOT NULL UNIQUE,
    seq              INTEGER NOT NULL,
    original         TEXT NOT NULL,
    translation      TEXT NOT NULL DEFAULT '',
    script_version_id INTEGER NOT NULL REFERENCES script_versions(id),
    revision         INTEGER NOT NULL,
    created_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS host_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    entry_id   INTEGER REFERENCES broadcast_entries(id),
    updated_at TEXT
);

CREATE TABLE IF NOT EXISTS interpreter_state (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    entry_id    INTEGER REFERENCES broadcast_entries(id),
    initialized INTEGER NOT NULL DEFAULT 0,
    updated_at  TEXT
);

CREATE TABLE IF NOT EXISTS ops (
    role       TEXT NOT NULL,
    op_id      TEXT NOT NULL,
    action     TEXT NOT NULL,
    entry_id   INTEGER,
    at_end     INTEGER NOT NULL DEFAULT 0,
    revision   INTEGER,
    created_at TEXT NOT NULL,
    PRIMARY KEY (role, op_id)
);
"""


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class ValidationError(Exception):
    def __init__(self, error: str, message: str, **extra: Any):
        super().__init__(message)
        self.error = error
        self.message = message
        self.extra = extra


class DuplicateSegmentError(ValidationError):
    def __init__(self, duplicates: list[str], active_revision: int | None):
        super().__init__(
            "duplicate_segment",
            "新稿有重复段号，已退回；原稿继续使用。",
            duplicates=duplicates,
            active_revision=active_revision,
        )


def normalize_segments(raw: Any) -> list[dict[str, str]]:
    """校验并规范化整份稿件。任何不合法都抛 ValidationError，不落库。"""
    if not isinstance(raw, list) or not raw:
        raise ValidationError("empty_script", "整份稿件至少需要一段。")
    if len(raw) > 5000:
        raise ValidationError("script_too_large", "单份稿件最多 5000 段。")

    normalized: list[dict[str, str]] = []
    seen: dict[str, int] = {}
    duplicates: list[str] = []

    for index, item in enumerate(raw, start=1):
        if not isinstance(item, dict):
            raise ValidationError(
                "invalid_segment", f"第 {index} 行格式不正确，应为对象。"
            )

        seg_raw = item.get("seg_no")
        if isinstance(seg_raw, bool) or seg_raw is None:
            seg_raw = ""
        seg_no = str(seg_raw).strip()
        if not seg_no:
            raise ValidationError(
                "invalid_segment", f"第 {index} 行缺少段号。"
            )
        if len(seg_no) > 200:
            raise ValidationError(
                "invalid_segment", f"第 {index} 行段号过长（最多 200 字符）。"
            )

        original = _text(item.get("original"))
        if not original:
            raise ValidationError(
                "invalid_segment", f"段号 {seg_no} 缺少原稿。"
            )
        translation = _text(item.get("translation"))

        if seg_no in seen:
            if seg_no not in duplicates:
                duplicates.append(seg_no)
            continue
        seen[seg_no] = index
        normalized.append(
            {
                "seg_no": seg_no,
                "original": original,
                "translation": translation,
            }
        )

    if duplicates:
        raise DuplicateSegmentError(duplicates, None)
    return normalized


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return ""
    return str(value).strip()


class Store:
    def __init__(self, path: str):
        self.path = path
        parent = os.path.dirname(os.path.abspath(path))
        os.makedirs(parent, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    # ---------- 连接与事务 ----------

    @contextmanager
    def _conn(self):
        conn = sqlite3.connect(
            self.path, timeout=15, isolation_level=None, check_same_thread=False
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 15000")
        try:
            yield conn
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._lock, self._conn() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(SCHEMA)
            self._ensure_initialized_column(conn)
            conn.execute(
                "INSERT OR IGNORE INTO host_state(id, entry_id, updated_at) VALUES (1, NULL, NULL)"
            )
            conn.execute(
                "INSERT OR IGNORE INTO interpreter_state(id, entry_id, initialized, updated_at) "
                "VALUES (1, NULL, 0, NULL)"
            )

    @staticmethod
    def _ensure_initialized_column(conn: sqlite3.Connection) -> None:
        """兼容老库：已有 interpreter_state 但缺 initialized 时补列。"""
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(interpreter_state)")}
        if "initialized" not in cols:
            conn.execute(
                "ALTER TABLE interpreter_state ADD COLUMN initialized INTEGER NOT NULL DEFAULT 0"
            )
            # 老库若已有游标，视为已开播定位过。
            conn.execute(
                "UPDATE interpreter_state SET initialized = 1 WHERE entry_id IS NOT NULL"
            )

    # ---------- 读取辅助 ----------

    @staticmethod
    def _latest_version(conn: sqlite3.Connection) -> sqlite3.Row | None:
        return conn.execute(
            "SELECT id, revision, created_at FROM script_versions "
            "ORDER BY revision DESC LIMIT 1"
        ).fetchone()

    @staticmethod
    def _segments_for(conn: sqlite3.Connection, version_id: int) -> list[dict]:
        rows = conn.execute(
            "SELECT seq, seg_no, original, translation FROM segments "
            "WHERE version_id = ? ORDER BY seq",
            (version_id,),
        ).fetchall()
        return [dict(row) for row in rows]

    @staticmethod
    def _entry(conn: sqlite3.Connection, entry_id: int | None) -> dict | None:
        if entry_id is None:
            return None
        row = conn.execute(
            "SELECT id, seg_no, seq, original, translation, revision, created_at "
            "FROM broadcast_entries WHERE id = ?",
            (entry_id,),
        ).fetchone()
        return dict(row) if row else None

    @staticmethod
    def _state_entry_id(conn: sqlite3.Connection, table: str) -> int | None:
        row = conn.execute(f"SELECT entry_id FROM {table} WHERE id = 1").fetchone()
        return row["entry_id"] if row else None

    @staticmethod
    def _op(conn: sqlite3.Connection, role: str, op_id: str) -> sqlite3.Row | None:
        return conn.execute(
            "SELECT role, op_id, action, entry_id, at_end, revision, created_at "
            "FROM ops WHERE role = ? AND op_id = ?",
            (role, op_id),
        ).fetchone()

    @staticmethod
    def _counts(conn: sqlite3.Connection, version_id: int | None) -> tuple[int, int]:
        """返回 (稿件段数, 最新稿中尚未上屏的段数)。"""
        if version_id is None:
            return (0, 0)
        total = conn.execute(
            "SELECT COUNT(*) AS n FROM segments WHERE version_id = ?", (version_id,)
        ).fetchone()["n"]
        unplayed = conn.execute(
            "SELECT COUNT(*) AS n FROM segments s "
            "LEFT JOIN broadcast_entries b ON b.seg_no = s.seg_no "
            "WHERE s.version_id = ? AND b.id IS NULL",
            (version_id,),
        ).fetchone()["n"]
        return (total, unplayed)

    def _write_result(self, conn: sqlite3.Connection, row: sqlite3.Row) -> dict:
        entry = self._entry(conn, row["entry_id"])
        version = self._latest_version(conn)
        total, unplayed = self._counts(conn, version["id"] if version else None)
        return {
            "ok": True,
            "duplicate": True,
            "op_id": row["op_id"],
            "entry": entry,
            "at_end": bool(row["at_end"]),
            "revision": version["revision"] if version else None,
            "segment_count": total,
            "unplayed_count": unplayed,
        }

    # ---------- 整份换稿 ----------

    def _replacement_payload(
        self, conn: sqlite3.Connection, revision: int, duplicate: bool
    ) -> dict:
        row = conn.execute(
            "SELECT id, revision, created_at FROM script_versions WHERE revision = ?",
            (revision,),
        ).fetchone()
        segments = self._segments_for(conn, row["id"]) if row else []
        return {
            "ok": True,
            "replayed": duplicate,
            "revision": revision,
            "segment_count": len(segments),
            "created_at": row["created_at"] if row else None,
            "segments": segments,
        }

    def replace_script(
        self, raw_segments: Any, request_id: str | None = None
    ) -> dict:
        # 先做幂等查重：同一个提交重发时直接返回上次结果，即使本次请求体不完整。
        if request_id:
            with self._lock, self._conn() as conn:
                op = self._op(conn, "director", request_id)
                if op is not None and op["revision"] is not None:
                    return self._replacement_payload(
                        conn, op["revision"], duplicate=True
                    )

        try:
            segments = normalize_segments(raw_segments)
        except DuplicateSegmentError as exc:
            with self._lock, self._conn() as conn:
                version = self._latest_version(conn)
                exc.extra["active_revision"] = (
                    version["revision"] if version else None
                )
                raise

        with self._lock, self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                # BEGIN IMMEDIATE 后再查一次，防止并发重发被插入两次。
                if request_id:
                    op = self._op(conn, "director", request_id)
                    if op is not None and op["revision"] is not None:
                        result = self._replacement_payload(
                            conn, op["revision"], duplicate=True
                        )
                        conn.commit()
                        return result

                latest = self._latest_version(conn)
                revision = (latest["revision"] if latest else 0) + 1
                created_at = now_iso()
                cur = conn.execute(
                    "INSERT INTO script_versions(revision, request_id, created_at) "
                    "VALUES (?, ?, ?)",
                    (revision, request_id, created_at),
                )
                version_id = cur.lastrowid
                for seq, item in enumerate(segments, start=1):
                    conn.execute(
                        "INSERT INTO segments"
                        "(version_id, seq, seg_no, original, translation) "
                        "VALUES (?, ?, ?, ?, ?)",
                        (
                            version_id,
                            seq,
                            item["seg_no"],
                            item["original"],
                            item["translation"],
                        ),
                    )
                if request_id:
                    conn.execute(
                        "INSERT INTO ops"
                        "(role, op_id, action, entry_id, at_end, revision, created_at) "
                        "VALUES ('director', ?, 'replace_script', NULL, 0, ?, ?)",
                        (request_id, revision, created_at),
                    )
                conn.commit()
            except Exception:
                conn.rollback()
                raise

        return {
            "ok": True,
            "replayed": False,
            "revision": revision,
            "segment_count": len(segments),
            "created_at": created_at,
            "segments": segments,
        }

    # ---------- 主持人翻段 ----------

    def advance_host(self, op_id: str) -> dict:
        with self._lock, self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                replay = self._op(conn, "host", op_id)
                if replay is not None:
                    result = self._write_result(conn, replay)
                    conn.commit()
                    return result

                latest = self._latest_version(conn)
                created_at = now_iso()

                if latest is None:
                    current = self._state_entry_id(conn, "host_state")
                    conn.execute(
                        "INSERT INTO ops"
                        "(role, op_id, action, entry_id, at_end, revision, created_at) "
                        "VALUES ('host', ?, 'advance', ?, 1, NULL, ?)",
                        (op_id, current, created_at),
                    )
                    conn.commit()
                    return {
                        "ok": True,
                        "duplicate": False,
                        "entry": self._entry(conn, current),
                        "at_end": True,
                        "revision": None,
                        "segment_count": 0,
                        "unplayed_count": 0,
                    }

                # 最新稿顺序里的第一个尚未上屏段号；已上屏段号不会重复上屏。
                candidate = conn.execute(
                    "SELECT s.seq, s.seg_no, s.original, s.translation "
                    "FROM segments s "
                    "LEFT JOIN broadcast_entries b ON b.seg_no = s.seg_no "
                    "WHERE s.version_id = ? AND b.id IS NULL "
                    "ORDER BY s.seq LIMIT 1",
                    (latest["id"],),
                ).fetchone()

                if candidate is not None:
                    cur = conn.execute(
                        "INSERT INTO broadcast_entries"
                        "(seg_no, seq, original, translation, script_version_id, revision, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (
                            candidate["seg_no"],
                            candidate["seq"],
                            candidate["original"],
                            candidate["translation"],
                            latest["id"],
                            latest["revision"],
                            created_at,
                        ),
                    )
                    entry_id = cur.lastrowid
                    conn.execute(
                        "UPDATE host_state SET entry_id = ?, updated_at = ? WHERE id = 1",
                        (entry_id, created_at),
                    )
                    _, unplayed = self._counts(conn, latest["id"])
                    at_end = unplayed == 0
                    conn.execute(
                        "INSERT INTO ops"
                        "(role, op_id, action, entry_id, at_end, revision, created_at) "
                        "VALUES ('host', ?, 'advance', ?, ?, ?, ?)",
                        (op_id, entry_id, int(at_end), latest["revision"], created_at),
                    )
                    conn.commit()
                    return {
                        "ok": True,
                        "duplicate": False,
                        "entry": self._entry(conn, entry_id),
                        "at_end": at_end,
                        "revision": latest["revision"],
                        "segment_count": self._counts(conn, latest["id"])[0],
                        "unplayed_count": unplayed,
                    }

                # 最新稿全部上屏：停在原段，不新增播出记录。
                current = self._state_entry_id(conn, "host_state")
                conn.execute(
                    "INSERT INTO ops"
                    "(role, op_id, action, entry_id, at_end, revision, created_at) "
                    "VALUES ('host', ?, 'advance', ?, 1, ?, ?)",
                    (op_id, current, latest["revision"], created_at),
                )
                conn.commit()
                return {
                    "ok": True,
                    "duplicate": False,
                    "entry": self._entry(conn, current),
                    "at_end": True,
                    "revision": latest["revision"],
                    "segment_count": self._counts(conn, latest["id"])[0],
                    "unplayed_count": 0,
                }
            except Exception:
                conn.rollback()
                raise

    # ---------- 译员追读 ----------

    def _resolve_interpreter_cursor(
        self, conn: sqlite3.Connection, created_at: str
    ) -> int | None:
        """返回译员当前游标；只有第一次打开/翻段时才定位到最新一条播出记录。

        之后游标只前进不后退：游标之前的记录视为已经读过，之后的记录都算落后。
        """
        row = conn.execute(
            "SELECT entry_id, initialized FROM interpreter_state WHERE id = 1"
        ).fetchone()
        if row is not None and row["initialized"]:
            return row["entry_id"]

        newest = conn.execute(
            "SELECT id FROM broadcast_entries ORDER BY id DESC LIMIT 1"
        ).fetchone()
        entry_id = newest["id"] if newest else None
        conn.execute(
            "UPDATE interpreter_state SET entry_id = ?, initialized = 1, updated_at = ? "
            "WHERE id = 1",
            (entry_id, created_at),
        )
        return entry_id

    def advance_interpreter(self, op_id: str) -> dict:
        with self._lock, self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                replay = self._op(conn, "interpreter", op_id)
                if replay is not None:
                    result = self._write_result(conn, replay)
                    result["lag"] = self._interpreter_lag(
                        conn, replay["entry_id"]
                    )
                    conn.commit()
                    return result

                latest = self._latest_version(conn)
                created_at = now_iso()
                state = self._resolve_interpreter_cursor(conn, created_at)

                # 每次翻段前进到下一条播出记录；没有新记录就停在原段。
                nxt = conn.execute(
                    "SELECT id FROM broadcast_entries WHERE id > ? ORDER BY id LIMIT 1",
                    (state,) if state is not None else (0,),
                ).fetchone()
                if nxt is not None:
                    entry_id = nxt["id"]
                    conn.execute(
                        "UPDATE interpreter_state SET entry_id = ?, updated_at = ? WHERE id = 1",
                        (entry_id, created_at),
                    )
                else:
                    entry_id = state

                lag = self._interpreter_lag(conn, entry_id)
                at_end = lag == 0
                conn.execute(
                    "INSERT INTO ops"
                    "(role, op_id, action, entry_id, at_end, revision, created_at) "
                    "VALUES ('interpreter', ?, 'advance', ?, ?, ?, ?)",
                    (
                        op_id,
                        entry_id,
                        int(at_end),
                        latest["revision"] if latest else None,
                        created_at,
                    ),
                )
                conn.commit()
                return {
                    "ok": True,
                    "duplicate": False,
                    "entry": self._entry(conn, entry_id),
                    "at_end": at_end,
                    "lag": lag,
                    "revision": latest["revision"] if latest else None,
                }
            except Exception:
                conn.rollback()
                raise

    @staticmethod
    def _interpreter_lag(conn: sqlite3.Connection, entry_id: int | None) -> int:
        if entry_id is None:
            return conn.execute(
                "SELECT COUNT(*) AS n FROM broadcast_entries"
            ).fetchone()["n"]
        return conn.execute(
            "SELECT COUNT(*) AS n FROM broadcast_entries WHERE id > ?",
            (entry_id,),
        ).fetchone()["n"]

    def interpreter_view(self) -> dict:
        """译员窗口状态。首次打开时把游标落在最新一条播出记录上（持久化）。"""
        with self._lock, self._conn() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                latest = self._latest_version(conn)
                entry_id = self._resolve_interpreter_cursor(conn, now_iso())
                lag = self._interpreter_lag(conn, entry_id)
                version_id = latest["id"] if latest else None
                result = {
                    "ok": True,
                    "entry": self._entry(conn, entry_id),
                    "at_end": lag == 0,
                    "lag": lag,
                    "revision": latest["revision"] if latest else None,
                    "segment_count": self._counts(conn, version_id)[0],
                }
                conn.commit()
            except Exception:
                conn.rollback()
                raise
        return result

    # ---------- 主持人窗口 / 导播台 ----------

    def host_view(self) -> dict:
        with self._lock, self._conn() as conn:
            latest = self._latest_version(conn)
            entry_id = self._state_entry_id(conn, "host_state")
            total, unplayed = self._counts(
                conn, latest["id"] if latest else None
            )
            played = conn.execute(
                "SELECT COUNT(*) AS n FROM broadcast_entries"
            ).fetchone()["n"]
            return {
                "ok": True,
                "entry": self._entry(conn, entry_id),
                "at_end": latest is not None and unplayed == 0,
                "revision": latest["revision"] if latest else None,
                "segment_count": total,
                "played_count": played,
                "unplayed_count": unplayed,
            }

    def director_state(self) -> dict:
        with self._lock, self._conn() as conn:
            latest = self._latest_version(conn)
            version_id = latest["id"] if latest else None
            segments = self._segments_for(conn, version_id) if version_id else []
            aired = {
                row["seg_no"]
                for row in conn.execute(
                    "SELECT seg_no FROM broadcast_entries"
                ).fetchall()
            }
            for segment in segments:
                segment["aired"] = segment["seg_no"] in aired

            entries = [
                dict(row)
                for row in conn.execute(
                    "SELECT id, seg_no, seq, original, translation, revision, created_at "
                    "FROM broadcast_entries ORDER BY id"
                ).fetchall()
            ]
            host_id = self._state_entry_id(conn, "host_state")
            interpreter_id = self._state_entry_id(conn, "interpreter_state")
            total, unplayed = self._counts(conn, version_id)
            return {
                "ok": True,
                "revision": latest["revision"] if latest else None,
                "script_updated_at": latest["created_at"] if latest else None,
                "segments": segments,
                "broadcast": entries,
                "host": {
                    "entry_id": host_id,
                    "entry": self._entry(conn, host_id),
                    "at_end": version_id is not None and unplayed == 0,
                },
                "interpreter": {
                    "entry_id": interpreter_id,
                    "entry": self._entry(conn, interpreter_id),
                    "at_end": self._interpreter_lag(conn, interpreter_id) == 0,
                    "lag": self._interpreter_lag(conn, interpreter_id),
                },
                "counts": {
                    "segments": total,
                    "broadcast": len(entries),
                    "unplayed": unplayed,
                },
            }

    def health(self) -> dict:
        with self._lock, self._conn() as conn:
            latest = self._latest_version(conn)
            return {
                "ok": True,
                "db": self.path,
                "revision": latest["revision"] if latest else None,
            }
