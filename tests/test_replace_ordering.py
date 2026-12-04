"""整份换稿的回执/乱序回归：

- 同一提交（同 request_id + 同内容快照）原样重发只处理一次，已入库的仍回原版号；
- 导播可连续提交两笔不同改稿（不同 request_id / submit_seq），不等旧回执；
- 更新的改稿先生效后，先前那笔旧序号提交晚到 -> 409 stale_submission 退回，
  不产生新版本，当前生效稿不变；
- 同一 request_id 的重放即使序号落后也回原版号（幂等优先于顺序水位）；
- submit_seq 非法 -> 400，且不落库。
"""

from __future__ import annotations

import os
import sys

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


def replace(client, segments, request_id=None, seq=None, client_id="dir-test"):
    payload: dict = {"segments": segments}
    if request_id is not None:
        payload["request_id"] = request_id
    if seq is not None:
        payload["submit_seq"] = seq
    if client_id is not None:
        payload["client_id"] = client_id
    return client.post("/api/script", json=payload)


def active(client):
    return client.get("/api/state/director").get_json()


def test_identical_resend_returns_original_revision(client):
    payload = script([("1", "词A", "A")])
    first = replace(client, payload, request_id="rid-A", seq=1)
    assert first.status_code == 200
    assert first.get_json()["revision"] == 1
    assert first.get_json()["replayed"] is False

    # 丢回执后原样重发：同 request_id、同序号、同内容。
    second = replace(client, payload, request_id="rid-A", seq=1)
    body = second.get_json()
    assert second.status_code == 200
    assert body["replayed"] is True
    assert body["revision"] == 1
    assert body["segments"][0]["original"] == "词A"
    assert active(client)["revision"] == 1


def test_edited_resubmit_is_a_new_revision_not_replay(client):
    replace(client, script([("1", "词A", "A")]), request_id="rid-base", seq=1)
    # 旧回执丢失；导播改词后以新的一笔提交（新 request_id / 新序号）。
    edited = script([("1", "词B-改过", "B")])
    r = replace(client, edited, request_id="rid-B", seq=2)
    body = r.get_json()
    assert r.status_code == 200
    assert body["replayed"] is False
    assert body["revision"] == 2
    assert body["segments"][0]["original"] == "词B-改过"
    state = active(client)
    assert state["revision"] == 2
    assert state["segments"][0]["original"] == "词B-改过"
    assert state["current_request_id"] == "rid-B"


def test_late_older_submission_after_newer_takes_effect_is_rejected(client):
    replace(client, script([("1", "初始", "init")]), request_id="rid-v1", seq=1)

    old_draft = script([("2", "先前那笔-旧词", "old")])
    new_draft = script([("2", "改稿-最新词", "new")])

    # 新改稿（序号 3）先到先生效。
    newer = replace(client, new_draft, request_id="rid-new", seq=3)
    assert newer.status_code == 200
    assert newer.get_json()["revision"] == 2

    # 先前那笔（序号 2，不同 request_id）此时才晚到。
    late = replace(client, old_draft, request_id="rid-old", seq=2)
    assert late.status_code == 409
    body = late.get_json()
    assert body["error"] == "stale_submission"
    assert body["active_revision"] == 2
    assert body["submit_seq"] == 2
    assert body["last_seq"] == 3

    # 旧稿没有入库反超：生效稿仍是新改稿。
    state = active(client)
    assert state["revision"] == 2
    assert state["segments"][0]["original"] == "改稿-最新词"
    assert state["current_request_id"] == "rid-new"


def test_same_request_id_replay_wins_over_stale_watermark(client):
    # A 先入库为 v2（序号 1）；B 改稿随后入库为 v3（序号 2）。
    a = script([("1", "A词", "a")])
    b = script([("1", "B词", "b")])
    assert replace(client, a, request_id="rid-A", seq=1).get_json()["revision"] == 1
    assert replace(client, b, request_id="rid-B", seq=2).get_json()["revision"] == 2

    # A 的回执丢失后原样重发：即使序号水位已是 2，仍回 A 的原版号 v1。
    replay = replace(client, a, request_id="rid-A", seq=1)
    body = replay.get_json()
    assert replay.status_code == 200
    assert body["replayed"] is True
    assert body["revision"] == 1
    assert body["segments"][0]["original"] == "A词"
    # 生效稿不受回放影响，仍是 B。
    state = active(client)
    assert state["revision"] == 2
    assert state["segments"][0]["original"] == "B词"


def test_invalid_submit_seq_rejected_without_version(client):
    replace(client, script([("1", "一", "one")]), request_id="rid-1", seq=1)
    bad = client.post(
        "/api/script",
        json={"segments": script([("1", "二", "two")]),
              "request_id": "rid-bad-seq", "submit_seq": 0},
    )
    assert bad.status_code == 400
    assert bad.get_json()["error"] == "invalid_submit_seq"
    assert active(client)["revision"] == 1

    bad_bool = client.post(
        "/api/script",
        json={"segments": script([("1", "二", "two")]), "submit_seq": True},
    )
    assert bad_bool.status_code == 400
    assert bad_bool.get_json()["error"] == "invalid_submit_seq"


def test_legacy_request_without_seq_still_appends(client):
    # 旧客户端/既有测试不带 submit_seq：保持原有“每次新 request_id 新增版本”行为。
    r1 = client.post("/api/script", json={"segments": script([("1", "一", "1")])})
    r2 = client.post(
        "/api/script",
        json={"segments": script([("1", "二", "2")]), "request_id": "legacy-rid"},
    )
    assert r1.get_json()["revision"] == 1
    assert r2.status_code == 200
    assert r2.get_json()["revision"] == 2
    assert active(client)["revision"] == 2


def test_stale_rejection_keeps_broadcast_snapshots_and_host_flow(client):
    # v1 段 1 已上屏；随后新稿 v2 把段 1 改写、段 2 加入。
    replace(client, script([("1", "上屏旧词", "aired old")]), request_id="r1", seq=1)
    adv = client.post("/api/host/advance", json={"op_id": "host-order-1"})
    assert adv.get_json()["entry"]["original"] == "上屏旧词"

    replace(
        client,
        script([("1", "改后词", "changed"), ("2", "新段", "new2")]),
        request_id="r-new", seq=2,
    )
    # 旧序号晚到被退回。
    late = replace(
        client,
        script([("1", "更旧的词", "older"), ("3", "旧段", "old3")]),
        request_id="r-old", seq=1,
    )
    assert late.status_code == 409

    # 主持人按生效稿 v2 翻到第一个未播段：段 2（段 1 已上屏，不重复）。
    nxt = client.post("/api/host/advance", json={"op_id": "host-order-2"}).get_json()
    assert nxt["entry"]["seg_no"] == "2"
    assert nxt["entry"]["original"] == "新段"
    # 已上屏的段 1 快照仍是上屏时的旧词。
    broadcast = active(client)["broadcast"]
    assert broadcast[0]["seg_no"] == "1"
    assert broadcast[0]["original"] == "上屏旧词"
    assert broadcast[0]["translation"] == "aired old"
