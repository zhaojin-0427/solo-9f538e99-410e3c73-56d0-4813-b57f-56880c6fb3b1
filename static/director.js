/* 导播台：整份换稿 + 进度总览 + 丢回执重发。
 *
 * 换稿提交的幂等/顺序约定（与后端 db.Store.replace_script 对应）：
 * - 每点击一次「整份提交换稿」都生成一笔新提交：独立 request_id + 单调 submit_seq
 *   + 持久 client_id，并把当时的稿件内容快照随记录一起保存。
 * - 同一笔提交的「原样重发」（网络丢回执后点重试）复用同一 request_id/seq/快照，
 *   服务端按 ops(request_id) 幂等回放：只处理一次，已入库的仍回原版号。
 * - 导播不必等旧回执：提交按钮从不在途时禁用，改词后再点提交就是新的一笔，
 *   新序号更大；若更新的改稿已生效，先前旧序号的请求晚到会被服务端 409 退回。
 * - 校验失败（400）时不碰表单输入，当前生效稿由服务端保持不变。
 */
(function () {
  "use strict";

  const els = {
    rows: document.querySelector("[data-rows]"),
    bulk: document.querySelector("[data-bulk]"),
    submit: document.querySelector("[data-submit]"),
    addRow: document.querySelector("[data-add-row]"),
    toast: document.querySelector("[data-toast]"),
    conn: document.querySelector("[data-conn]"),
    script: document.querySelector("[data-script]"),
    broadcast: document.querySelector("[data-broadcast]"),
    currentRev: document.querySelector("[data-current-rev]"),
    statRev: document.querySelector("[data-stat-rev]"),
    statSeg: document.querySelector("[data-stat-seg]"),
    statAired: document.querySelector("[data-stat-aired]"),
    statUnplayed: document.querySelector("[data-stat-unplayed]"),
    statLag: document.querySelector("[data-stat-lag]"),
    hostSeg: document.querySelector("[data-host-seg]"),
    interpSeg: document.querySelector("[data-interp-seg]"),
    pendingPanel: document.querySelector("[data-pending-panel]"),
    pending: document.querySelector("[data-pending]"),
  };

  const mode = { tab: "rows", dirty: false };
  let lastSignature = "";

  // ---------- 持久化（localStorage 不可用时退化为内存） ----------

  const memStore = {};
  const storage = {
    get(key) {
      try {
        const v = window.localStorage.getItem(key);
        return v == null ? memStore[key] || null : v;
      } catch (err) {
        return memStore[key] || null;
      }
    },
    set(key, value) {
      try {
        window.localStorage.setItem(key, value);
      } catch (err) {
        memStore[key] = value;
      }
    },
    remove(key) {
      try {
        window.localStorage.removeItem(key);
      } catch (err) {
        /* ignore */
      }
      delete memStore[key];
    },
  };

  const CID_KEY = "prompter:director:client-id";
  const SEQ_KEY = "prompter:director:submit-seq";
  const QUEUE_KEY = "prompter:director:pending-submissions";
  // 旧版导演台把单个 pending request_id 存在 sessionStorage；新流程不再复用它，清掉。
  try {
    window.sessionStorage.removeItem("prompter:director:pending-request");
  } catch (err) {
    /* ignore */
  }

  function clientId() {
    let id = storage.get(CID_KEY);
    if (!id) {
      id = "dir-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
      storage.set(CID_KEY, id);
    }
    return id;
  }

  function nextSeq() {
    const n = (parseInt(storage.get(SEQ_KEY) || "0", 10) || 0) + 1;
    storage.set(SEQ_KEY, String(n));
    return n;
  }

  function loadQueue() {
    try {
      const arr = JSON.parse(storage.get(QUEUE_KEY) || "[]");
      return Array.isArray(arr) ? arr : [];
    } catch (err) {
      return [];
    }
  }

  // 待回执提交队列：每项是一笔不可变快照 + 稳定幂等键。
  let queue = loadQueue();

  function saveQueue() {
    storage.set(QUEUE_KEY, JSON.stringify(queue));
    renderPending();
  }

  function removeRec(rec) {
    const idx = queue.indexOf(rec);
    if (idx >= 0) queue.splice(idx, 1);
    saveQueue();
  }

  function showToast(text, kind, ms) {
    if (!els.toast) return;
    els.toast.textContent = text;
    els.toast.className = "toast " + (kind || "");
    els.toast.classList.remove("hidden");
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(function () {
      els.toast.classList.add("hidden");
    }, ms || 5600);
  }

  function setConn(ok) {
    if (!els.conn) return;
    els.conn.textContent = ok ? "已连接" : "连接中断，重试中";
    els.conn.className = "conn " + (ok ? "live" : "offline");
  }

  function esc(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtTime(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    const p = function (n) {
      return String(n).padStart(2, "0");
    };
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function segmentRow(seg) {
    const tr = document.createElement("tr");
    tr.innerHTML =
      '<td><input class="seg" value="' + esc(seg.seg_no) + '"></td>' +
      '<td><textarea>' + esc(seg.original) + "</textarea></td>" +
      '<td><textarea>' + esc(seg.translation) + "</textarea></td>" +
      '<td><button class="btn small danger" title="移除">✕</button></td>';
    tr.querySelector("button").addEventListener("click", function () {
      mode.dirty = true;
      tr.remove();
    });
    tr.querySelectorAll("input, textarea").forEach(function (el) {
      el.addEventListener("input", function () {
        mode.dirty = true;
      });
    });
    return tr;
  }

  function addRow(seg) {
    els.rows.appendChild(segmentRow(seg || { seg_no: "", original: "", translation: "" }));
  }

  function renderRows(segments) {
    els.rows.innerHTML = "";
    const list = segments && segments.length ? segments : [{ seg_no: "", original: "", translation: "" }];
    list.forEach(function (seg) {
      addRow(seg);
    });
  }

  function previewOf(segments) {
    const first = segments[0] || {};
    const text = (String(first.seg_no || "") + "｜" + String(first.original || "")).trim();
    const more = segments.length > 1 ? " 等 " + segments.length + " 段" : "";
    return (text.length > 72 ? text.slice(0, 72) + "…" : text) + more;
  }

  function renderPending() {
    if (!els.pending) return;
    if (els.pendingPanel) els.pendingPanel.hidden = queue.length === 0;
    if (!queue.length) {
      els.pending.innerHTML = "";
      return;
    }
    els.pending.innerHTML = queue
      .map(function (rec) {
        let statusHtml;
        if (rec.status === "sending") {
          statusHtml = '<span class="pstatus sending">发送中…</span>';
        } else if (rec.rev != null) {
          statusHtml =
            '<span class="pstatus ok">服务端已入库 v' + esc(String(rec.rev)) + "（回执丢失，重发将回原版号）</span>";
        } else {
          statusHtml = '<span class="pstatus warn">未收到回执，快照已保留</span>';
        }
        return (
          '<div class="pending-card" data-rid="' + esc(rec.rid) + '">' +
          '<div class="pending-meta"><strong>第 ' + esc(String(rec.seq)) + " 笔提交</strong>" +
          '<span>' + rec.segments.length + " 段 · " + esc(fmtTime(rec.created)) + "</span>" +
          statusHtml +
          "</div>" +
          '<div class="pending-preview">' + esc(previewOf(rec.segments)) + "</div>" +
          (rec.error ? '<div class="pending-err">' + esc(rec.error) + "</div>" : "") +
          '<div class="btn-row pending-actions">' +
          '<button class="btn small primary" data-retry' +
          (rec.status === "sending" ? " disabled" : "") + ">原样重发</button>" +
          '<button class="btn small" data-dismiss>移除记录</button>' +
          "</div></div>"
        );
      })
      .join("");
  }

  // 事件委托：卡片每次重绘后按钮仍可用。
  if (els.pending) {
    els.pending.addEventListener("click", function (event) {
      const btn = event.target.closest("button");
      const card = event.target.closest(".pending-card");
      if (!btn || !card) return;
      const rid = card.getAttribute("data-rid");
      const rec = queue.find(function (item) {
        return item.rid === rid;
      });
      if (!rec) return;
      if (btn.hasAttribute("data-retry")) {
        if (rec.status === "sending") return;
        sendSubmission(rec);
      } else if (btn.hasAttribute("data-dismiss")) {
        removeRec(rec);
      }
    });
  }

  function reconcileQueue(state) {
    // 轮询发现某笔待回执提交的 request_id 正是当前生效版本 -> 其实已入库。
    const currentRid = state && state.current_request_id;
    if (!currentRid) return;
    let changed = false;
    queue.forEach(function (rec) {
      if (rec.rid === currentRid && rec.rev == null) {
        rec.rev = state.revision;
        changed = true;
      }
    });
    if (changed) saveQueue();
  }

  function renderDirector(state) {
    const segments = state.segments || [];
    els.statRev.textContent = state.revision == null ? "—" : "v" + state.revision;
    els.currentRev.textContent = state.revision == null ? "—" : "v" + state.revision;
    els.statSeg.textContent = state.counts.segments;
    els.statAired.textContent = state.counts.broadcast;
    els.statUnplayed.textContent = state.counts.unplayed;
    els.statLag.textContent = state.interpreter.lag || 0;

    const hostEntry = state.host && state.host.entry;
    els.hostSeg.textContent = hostEntry ? hostEntry.seg_no : "—";
    const interpEntry = state.interpreter && state.interpreter.entry;
    els.interpSeg.textContent = interpEntry
      ? interpEntry.seg_no + " / 落后 " + (state.interpreter.lag || 0) + " 段"
      : "—";

    els.script.innerHTML = segments.length
      ? segments
          .map(function (seg) {
            return (
              "<tr><td class='mono'>" + seg.seq +
              "</td><td class='mono'>" + esc(seg.seg_no) +
              "</td><td>" + esc(seg.original) +
              "</td><td>" + esc(seg.translation) +
              "</td><td>" +
              (seg.aired
                ? '<span class="badge aired">已上屏</span>'
                : '<span class="badge pending">未播</span>') +
              "</td></tr>"
            );
          })
          .join("")
      : '<tr><td colspan="5" class="hint">还没有稿件。</td></tr>';

    els.broadcast.innerHTML = state.broadcast.length
      ? state.broadcast
          .map(function (entry, index) {
            return (
              "<tr><td class='mono'>" + (index + 1) +
              "</td><td class='mono'>" + esc(entry.seg_no) +
              "</td><td>" + esc(entry.original) +
              "</td><td>" + esc(entry.translation) +
              "</td></tr>"
            );
          })
          .join("")
      : '<tr><td colspan="4" class="hint">还没有上屏记录。</td></tr>';

    // 只要用户已编辑/已提交过，轮询就绝不重绘编辑表格，避免覆盖表单内容。
    const signature = JSON.stringify(segments);
    if (!mode.dirty && signature !== lastSignature) {
      renderRows(segments);
      lastSignature = signature;
    }

    reconcileQueue(state);
    renderPending();
  }

  async function refresh() {
    try {
      const res = await fetch("/api/state/director", { cache: "no-store" });
      if (!res.ok) throw new Error("state " + res.status);
      const state = await res.json();
      setConn(true);
      renderDirector(state);
    } catch (err) {
      setConn(false);
    }
  }

  function collectRows() {
    const rows = [];
    els.rows.querySelectorAll("tr").forEach(function (tr) {
      const segNo = tr.querySelector("input.seg").value.trim();
      const original = tr.querySelector("textarea").value;
      const translation = tr.querySelectorAll("textarea")[1].value;
      if (!segNo && !original.trim() && !translation.trim()) return;
      rows.push({ seg_no: segNo, original: original, translation: translation });
    });
    return rows;
  }

  function parseBulk(text) {
    const rows = [];
    text.split(/\r?\n/).forEach(function (line) {
      if (!line.trim()) return;
      const parts = line.split("|");
      rows.push({
        seg_no: (parts[0] || "").trim(),
        original: (parts[1] || "").trim(),
        translation: (parts.slice(2).join("|") || "").trim(),
      });
    });
    return rows;
  }

  function currentFormSegments() {
    return mode.tab === "bulk" ? parseBulk(els.bulk.value) : collectRows();
  }

  function newRequestId(seq) {
    const entropy = Math.random().toString(36).slice(2, 10);
    return "script." + Date.now().toString(36) + ".s" + seq + "." + entropy;
  }

  // 发送一笔已快照的提交。重试与首次提交走同一函数，确保 request_id/seq/内容不变。
  async function sendSubmission(rec) {
    rec.status = "sending";
    rec.error = "";
    rec.attempts = (rec.attempts || 0) + 1;
    saveQueue();

    let res;
    let body = {};
    try {
      res = await fetch("/api/script", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          segments: rec.segments,
          request_id: rec.rid,
          submit_seq: rec.seq,
          client_id: rec.cid,
        }),
      });
      body = await res.json().catch(function () {
        return {};
      });
    } catch (err) {
      // 回执丢失（网络中断/响应没回来）：保留快照与幂等键，等用户原样重发；
      // 不影响导播立刻改词发起新的一笔。
      rec.status = "awaiting";
      rec.error = "请求未收到回执：" + (err && err.message ? err.message : "网络错误");
      saveQueue();
      showToast(
        "第 " + rec.seq + " 笔换稿没收到回执，内容已保留，可在下方「原样重发」；" +
          "直接改词再点提交就是新稿，不用等它。",
        "error",
        8000
      );
      refresh();
      return;
    }

    if (res.ok && body.ok) {
      removeRec(rec);
      if (body.replayed) {
        showToast(
          "同一提交原样重发只处理一次：仍是 v" + body.revision + "（原版号，未重复生成稿）。",
          "ok",
          6500
        );
      } else {
        showToast("已换稿：v" + body.revision + "，共 " + body.segment_count + " 段。", "ok");
      }
      // 表单当前内容与这笔快照一致时，才用服务端规范化结果重绘编辑表；
      // 若导播已在途中继续改词，则保留正在编辑的内容。
      try {
        if (JSON.stringify(currentFormSegments()) === rec.sig) {
          mode.dirty = false;
          lastSignature = "";
        }
      } catch (err) {
        /* 比较失败不影响主流程 */
      }
      await refresh();
      return;
    }

    if (res.status === 409 || body.error === "stale_submission") {
      // 更新的改稿已生效，这笔旧序号晚到：服务端已退回，本地记录一并移除。
      removeRec(rec);
      showToast(
        "更早的第 " + rec.seq + " 笔换稿晚到，已被退回；当前生效稿为 v" +
          (body.active_revision == null ? "—" : body.active_revision) + "，新改稿不受影响。",
        "error",
        8000
      );
      await refresh();
      return;
    }

    if (res.status === 400) {
      // 校验类失败是确定性的：服务端未产生版本，当前生效稿不变；表单内容原样保留。
      removeRec(rec);
      if (body.error === "duplicate_segment") {
        const dup = (body.duplicates || []).join("、");
        showToast(
          "新稿有重复段号：" + dup + "。已退回本次换稿，当前生效稿 v" +
            (body.active_revision == null ? "—" : body.active_revision) + "；表单内容已保留，修改后可重新提交。",
          "error",
          9000
        );
      } else {
        showToast(
          (body.message || "换稿未通过校验") + "；当前生效稿与表单内容均已保留。",
          "error",
          9000
        );
      }
      await refresh();
      return;
    }

    // 5xx 等服务端错误：结果未知，保留快照供原样重发。
    rec.status = "awaiting";
    rec.error = body.message || ("服务端返回 HTTP " + res.status);
    saveQueue();
    showToast("换稿请求失败：" + rec.error + "。快照已保留，可「原样重发」。", "error", 7000);
  }

  async function submit() {
    const segments = mode.tab === "bulk" ? parseBulk(els.bulk.value) : collectRows();
    if (!segments.length) {
      showToast("稿件为空，未提交。", "error");
      return;
    }
    // 提交即把当前表单视为导播意图：轮询不得用服务端旧稿覆盖编辑区。
    mode.dirty = true;

    const seq = nextSeq();
    const rec = {
      rid: newRequestId(seq),
      seq: seq,
      cid: clientId(),
      tab: mode.tab,
      segments: segments,
      sig: JSON.stringify(segments),
      created: new Date().toISOString(),
      status: "sending",
      attempts: 0,
      rev: null,
      error: "",
    };
    queue.push(rec);
    saveQueue();
    // 不禁用提交按钮、不等待在途请求：导播可以立刻改词发起下一笔。
    sendSubmission(rec);
  }

  els.submit.addEventListener("click", function () {
    // submit 内部已兜底所有异步错误；这里再包一层防止同步异常打断页面。
    Promise.resolve()
      .then(submit)
      .catch(function (err) {
        showToast((err && err.message) || "换稿提交失败，请重试。", "error");
      });
  });

  if (els.addRow) {
    els.addRow.addEventListener("click", function () {
      mode.dirty = true;
      addRow();
    });
  }

  document.querySelectorAll("[data-tab]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      mode.tab = btn.dataset.tab;
      document.querySelectorAll("[data-tab]").forEach(function (b) {
        b.classList.toggle("active", b === btn);
      });
      document.querySelector('[data-pane="rows"]').classList.toggle("hidden", mode.tab !== "rows");
      document.querySelector('[data-pane="bulk"]').classList.toggle("hidden", mode.tab !== "bulk");
    });
  });

  els.bulk.addEventListener("input", function () {
    mode.dirty = true;
  });

  renderPending();
  refresh();
  setInterval(refresh, 1200);
})();
