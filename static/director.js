/* 导播台：整份换稿 + 进度总览。
 * 每次提交生成一个 request_id，重发同一提交时服务端直接返回上次结果，
 * 不会多产生一个稿版本。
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
  };

  const mode = { tab: "rows", dirty: false };
  let lastSignature = "";

  function showToast(text, kind) {
    els.toast.textContent = text;
    els.toast.className = "toast " + (kind || "");
    els.toast.classList.remove("hidden");
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(function () {
      els.toast.classList.add("hidden");
    }, 5200);
  }

  function setConn(ok) {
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

    // 用户正在编辑时不要覆盖输入框；只有内容确实变了才重绘。
    const signature = JSON.stringify(segments);
    if (!mode.dirty && signature !== lastSignature) {
      renderRows(segments);
      lastSignature = signature;
    }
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

  function opId() {
    const entropy = Math.random().toString(36).slice(2, 10);
    return "director." + Date.now().toString(36) + "." + entropy;
  }

  let pendingRequest = sessionStorage.getItem("prompter:director:pending-request");

  async function submit() {
    const segments = mode.tab === "bulk" ? parseBulk(els.bulk.value) : collectRows();
    if (!segments.length) {
      showToast("稿件为空，未提交。", "error");
      return;
    }
    if (!pendingRequest) {
      pendingRequest = "script." + opId();
      sessionStorage.setItem("prompter:director:pending-request", pendingRequest);
    }
    els.submit.disabled = true;
    try {
      const res = await fetch("/api/script", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ segments: segments, request_id: pendingRequest }),
      });
      const body = await res.json().catch(function () {
        return {};
      });

      if (!res.ok || !body.ok) {
        if (body.error === "duplicate_segment") {
          const dup = (body.duplicates || []).join("、");
          showToast(
            "新稿有重复段号：" + dup + "。已退回本次换稿，原稿 v" +
              (body.active_revision == null ? "—" : body.active_revision) + " 继续使用。",
            "error"
          );
          await refresh();
          return;
        }
        throw new Error(body.message || "换稿失败");
      }

      sessionStorage.removeItem("prompter:director:pending-request");
      pendingRequest = null;
      mode.dirty = false;
      lastSignature = "";
      if (body.replayed) {
        showToast("这次换稿已经处理过（v" + body.revision + "），没有重复生成新稿。", "ok");
      } else {
        showToast("已换稿：v" + body.revision + "，共 " + body.segment_count + " 段。", "ok");
      }
      await refresh();
    } catch (err) {
      // 保留 pendingRequest：重发同一 request_id，服务端只处理一次。
      showToast(err.message || "换稿失败，可重试", "error");
    } finally {
      els.submit.disabled = false;
    }
  }

  els.submit.addEventListener("click", submit);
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

  refresh();
  setInterval(refresh, 1200);
})();
