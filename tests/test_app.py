"""场景测试：整份换稿、重复段号、播出快照、译员追读、刷新接回、翻段重发幂等。"""

from __future__ import annotations

import os
import sys
import threading

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import create_app  # noqa: E402


@pytest.fixture()
def client(tmp_path):
    app = create_app(str(tmp_path / "prompter.sqlite3"))
    app.config["TESTING"] = True
    with app.test_client() as c:
        yield c


def script(rows):
    return [
        {"seg_no": str(no), "original": orig, "translation": trans}
        for no, orig, trans in rows
    ]


def post(client, path, payload):
    return client.post(path, json=payload)


def advance(client, role, op_id):
    return post(client, f"/api/{role}/advance", {"op_id": op_id})


def state(client, role):
    return client.get(f"/api/state/{role}").get_json()


def test_duplicate_segment_numbers_rejected_and_original_kept(client):
    r1 = post(client, "/api/script", {"segments": script([("1", "开场", "Opening")])})
    assert r1.status_code == 200
    assert r1.get_json()["revision"] == 1

    dup = post(
        client,
        "/api/script",
        {
            "segments": script(
                [("1", "开场", "Opening"), ("2", "稿二", "Two"), ("2", "重复", "Dup")]
            )
        },
    )
    body = dup.get_json()
    assert dup.status_code == 400
    assert body["error"] == "duplicate_segment"
    assert body["duplicates"] == ["2"]
    assert body["active_revision"] == 1

    # 原稿照用：当前版本仍是 v1，段数不变。
    director = state(client, "director")
    assert director["revision"] == 1
    assert director["counts"]["segments"] == 1
    assert [s["seg_no"] for s in director["segments"]] == ["1"]


def test_script_replace_is_idempotent_on_request_id(client):
    payload = {"segments": script([("1", "A", "a")]), "request_id": "req-fixed-1"}
    first = post(client, "/api/script", payload).get_json()
    second = post(client, "/api/script", payload).get_json()
    assert first["revision"] == 1 and first["replayed"] is False
    assert second["revision"] == 1 and second["replayed"] is True
    assert state(client, "director")["revision"] == 1


def test_host_advances_in_latest_script_order_and_skips_aired(client):
    post(client, "/api/script", {"segments": script([("3", "三", "three"), ("1", "一", "one")])})
    first = advance(client, "host", "h1-op-0001").get_json()
    assert first["entry"]["seg_no"] == "3"
    assert first["entry"]["original"] == "三"
    assert first["entry"]["translation"] == "three"

    # 换一份新稿：段号顺序改变，且 3 已在播出记录里，不应重复上屏。
    post(
        client,
        "/api/script",
        {"segments": script([("3", "三（改）", "three changed"), ("2", "二", "two"), ("1", "一改", "one changed")])},
    )
    second = advance(client, "host", "h1-op-0002").get_json()
    assert second["entry"]["seg_no"] == "2"
    # 已上屏的段号 3 不因新稿排在首位而再次上屏。
    third = advance(client, "host", "h1-op-0003").get_json()
    assert third["entry"]["seg_no"] == "1"
    assert third["entry"]["original"] == "一改"


def test_broadcast_snapshot_survives_later_script_edits(client):
    post(client, "/api/script", {"segments": script([("1", "原稿甲", "译文甲")])})
    advance(client, "host", "h1-op-1001")
    # 上屏之后整份换稿，把第 1 段改写并删掉其它段。
    post(client, "/api/script", {"segments": script([("2", "原稿乙", "译文乙")])})
    broadcast = state(client, "director")["broadcast"]
    assert len(broadcast) == 1
    assert broadcast[0]["seg_no"] == "1"
    assert broadcast[0]["original"] == "原稿甲"
    assert broadcast[0]["translation"] == "译文甲"
    # 旧段（已被新稿删除）依然保留在播出记录中，译员照读。
    assert [e["seg_no"] for e in state(client, "director")["broadcast"]] == ["1"]


def test_interpreter_reads_broadcast_order_even_when_script_changed(client):
    post(client, "/api/script", {"segments": script([("1", "一", "one"), ("2", "二", "two")])})
    # 译员窗口在开播前就已打开：游标初始为空，之后的记录全部算落后。
    assert state(client, "interpreter")["lag"] == 0
    advance(client, "host", "h1-op-2001")
    advance(client, "host", "h1-op-2002")
    assert state(client, "interpreter")["lag"] == 2

    # 译员落后两段时换稿：把 1 改写、2 删除、增加 3。
    post(client, "/api/script", {"segments": script([("1", "一改", "one changed"), ("3", "三", "three")])})

    # 译员按播出记录顺序追读，读到的是上屏时的译文快照，而不是新稿。
    adv = advance(client, "interpreter", "i1-op-2001").get_json()
    assert adv["entry"]["seg_no"] == "1"
    assert adv["entry"]["translation"] == "one"  # 旧快照，不是 one changed
    adv2 = advance(client, "interpreter", "i1-op-2002").get_json()
    assert adv2["entry"]["seg_no"] == "2"
    assert adv2["entry"]["translation"] == "two"  # 段已从新稿删除，记录仍在
    assert adv2["at_end"] is True
    assert adv2["lag"] == 0


def test_interpreter_stops_at_current_record_when_caught_up(client):
    post(client, "/api/script", {"segments": script([("1", "一", "one")])})
    advance(client, "interpreter", "i1-op-3000")  # 开播前打开，游标为空
    advance(client, "host", "h1-op-3001")
    iv = state(client, "interpreter")
    assert iv["lag"] == 1

    adv = advance(client, "interpreter", "i1-op-3001").get_json()
    assert adv["entry"]["seg_no"] == "1"
    assert adv["at_end"] is True
    # 追平后再翻不会越界，停在原段。
    again = advance(client, "interpreter", "i1-op-3002").get_json()
    assert again["entry"]["id"] == adv["entry"]["id"]
    assert again["at_end"] is True
    assert again["lag"] == 0
    assert state(client, "director")["counts"]["broadcast"] == 1


def test_host_stops_at_end_without_new_broadcast_entry(client):
    post(client, "/api/script", {"segments": script([("1", "一", "one")])})
    inair = advance(client, "host", "h1-op-4001").get_json()
    assert inair["at_end"] is True
    again = advance(client, "host", "h1-op-4002").get_json()
    assert again["entry"]["id"] == inair["entry"]["id"]
    assert again["at_end"] is True
    assert state(client, "director")["counts"]["broadcast"] == 1


def test_replay_same_op_id_processed_once(client):
    post(client, "/api/script", {"segments": script([("1", "一", "one"), ("2", "二", "two")])})
    first = advance(client, "host", "same-op-5001").get_json()
    second = advance(client, "host", "same-op-5001").get_json()
    assert second["duplicate"] is True
    assert first["entry"]["id"] == second["entry"]["id"]
    assert state(client, "director")["counts"]["broadcast"] == 1

    i1 = advance(client, "interpreter", "same-iop-5001").get_json()
    i2 = advance(client, "interpreter", "same-iop-5001").get_json()
    assert i2["duplicate"] is True
    assert i1["entry"]["id"] == i2["entry"]["id"]


def test_refresh_resumes_at_saved_cursor(client):
    post(client, "/api/script", {"segments": script([("1", "一", "one"), ("2", "二", "two"), ("3", "三", "three")])})
    advance(client, "host", "h1-op-6001")
    advance(client, "host", "h1-op-6002")
    # 两个只读接口等价于刷新后重新加载：返回持久化游标，不应该推进。
    before = state(client, "host")
    again = state(client, "host")
    assert before["entry"]["id"] == again["entry"]["id"]
    assert again["entry"]["seg_no"] == "2"

    # 译员刷新：同一份状态反复读，游标不变。
    iv = state(client, "interpreter")
    assert iv["entry"]["seg_no"] == "2"  # 首次打开接在最新播出记录，不倒退
    again = state(client, "interpreter")
    assert again["entry"]["id"] == iv["entry"]["id"]
    assert again["lag"] == 0


def test_interpreter_lag_counts_new_broadcasts(client):
    post(client, "/api/script", {"segments": script([("1", "一", "one"), ("2", "二", "two"), ("3", "三", "three")])})
    assert state(client, "interpreter")["lag"] == 0  # 开播前打开，尚无记录
    advance(client, "host", "h1-op-7001")
    iv = state(client, "interpreter")
    assert iv["lag"] == 1
    advance(client, "host", "h1-op-7002")
    assert state(client, "interpreter")["lag"] == 2
    adv = advance(client, "interpreter", "i1-op-7001").get_json()
    assert adv["entry"]["seg_no"] == "1"
    assert adv["lag"] == 1
    adv = advance(client, "interpreter", "i1-op-7002").get_json()
    assert adv["entry"]["seg_no"] == "2"
    assert adv["lag"] == 0


def test_concurrent_replay_only_creates_one_entry(client):
    post(client, "/api/script", {"segments": script([("1", "一", "one")])})
    results = []
    barrier = threading.Barrier(2)

    def worker():
        barrier.wait()
        with client.application.test_client() as c2:
            results.append(advance(c2, "host", "race-op-8001").get_json())

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(results) == 2
    assert results[0]["entry"]["id"] == results[1]["entry"]["id"]
    assert state(client, "director")["counts"]["broadcast"] == 1


def test_invalid_script_rejected_without_side_effect(client):
    post(client, "/api/script", {"segments": script([("1", "一", "one")])})
    bad = post(client, "/api/script", {"segments": [{"seg_no": "2", "original": ""}]})
    assert bad.status_code == 400
    assert bad.get_json()["error"] == "invalid_segment"
    assert state(client, "director")["revision"] == 1


def test_host_advance_before_script_does_not_create_entry(client):
    r = advance(client, "host", "h1-op-9001").get_json()
    assert r["at_end"] is True
    assert r["entry"] is None
    assert state(client, "director")["counts"]["broadcast"] == 0
