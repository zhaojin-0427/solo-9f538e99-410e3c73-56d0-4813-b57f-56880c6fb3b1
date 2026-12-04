/* 两个读稿窗共用：轮询刷新、幂等翻段、刷新后接回原段。
 * 所有翻段请求带客户端生成的 op_id；同一页面内重复点击或网络重发都复用同一个
 * op_id，服务端按 ops(role, op_id) 去重。轮询只读状态，不会推进游标。
 */

(function () {
  "use strict";

  const role = document.body.dataset.role;
  const NS = "prompter:" + role + ":";
  const state = {
    opSeq: 0,
    inflight: false,
    lastEntryId: null,
    lastAtEnd: null,
    current: null,
  };

  const els = {
    seg: document.querySelector("[data-seg]"),
    original: document.querySelector("[data-original]"),
    translation: document.querySelector("[data-translation]"),
    empty: document.querySelector("[data-empty]"),
    card: document.querySelector("[data-card]"),
    badges: document.querySelector("[data-badges]"),
    btn: document.querySelector("[data-advance]"),
    hint: document.querySelector("[data-hint]"),
    toast: document.querySelector("[data-toast]"),
    conn: document.querySelector("[data-conn]"),
  };

  function showToast(text, kind) {
    if (!els.toast) return;
    els.toast.textContent = text;
    els.toast.className = "toast " + (kind || "");
    els.toast.classList.remove("hidden");
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(function () {
      els.toast.classList.add("hidden");
    }, 4200);
  }

  function setConn(ok) {
    if (!els.conn) return;
    els.conn.textContent = ok ? "已连接" : "连接中断，重试中";
    els.conn.className = "conn " + (ok ? "live" : "offline");
  }

  function newOpId() {
    state.opSeq += 1;
    const entropy = Math.random().toString(36).slice(2, 10);
    return role + "." + Date.now().toString(36) + "." + state.opSeq + "." + entropy;
  }

  function render(view) {
    state.current = view;
    const entry = view && view.entry;
    if (!entry) {
      if (els.card) els.card.classList.add("hidden");
      if (els.empty) els.empty.classList.remove("hidden");
      if (els.seg) els.seg.textContent = "—";
      const lag = (view && view.lag) || 0;
      if (els.badges) {
        els.badges.innerHTML =
          role === "interpreter"
            ? lag > 0
              ? '<span class="pill warn">落后 ' + lag + " 段（还没开始追）</span>"
              : '<span class="pill ok">已追平</span>'
            : "";
      }
      if (els.btn) {
        if (role === "interpreter") {
          els.btn.disabled = lag === 0;
          els.btn.textContent = lag === 0 ? "已追平" : "追读第一段";
        } else {
          els.btn.disabled = view.segment_count === 0;
          els.btn.textContent = "翻到下一段";
        }
      }
      if (els.hint) {
        els.hint.textContent =
          role === "host"
            ? "还没有上屏内容。导播换稿后按「翻段」开始。"
            : lag > 0
              ? "主持人已上屏 " + lag + " 段，按「追读第一段」开始。"
              : "还没有播出记录。主持人上屏后译文会出现在这里。";
      }
      return;
    }

    if (els.card) els.card.classList.remove("hidden");
    if (els.empty) els.empty.classList.add("hidden");
    if (els.seg) els.seg.textContent = "段 " + entry.seg_no;

    // 主持人先看原稿；译员先看播出记录里配对的译文。
    if (role === "interpreter") {
      els.translation.textContent = entry.translation || entry.original;
      els.original.textContent = entry.original;
      els.original.classList.toggle(
        "hidden",
        !entry.translation || entry.translation === entry.original
      );
    } else {
      els.original.textContent = entry.original;
      els.translation.textContent = entry.translation;
      els.translation.classList.toggle("hidden", !entry.translation);
    }

    const lag = view.lag || 0;
    if (els.badges) {
      let html = "";
      html += '<span class="pill">第 ' + escapeHtml(entry.seg_no) + " 段</span>";
      html +=
        '<span class="pill">稿 v' +
        escapeHtml(String(view.revision == null ? "—" : view.revision)) +
        "</span>";
      if (role === "interpreter") {
        html += lag > 0
          ? '<span class="pill warn">落后 ' + lag + " 段</span>"
          : '<span class="pill ok">已追平</span>';
      } else {
        html += view.at_end
          ? '<span class="pill ok">已播到最新稿末尾</span>'
          : '<span class="pill">尚未播完</span>';
      }
      els.badges.innerHTML = html;
    }

    if (els.btn) {
      if (role === "interpreter") {
        els.btn.disabled = lag === 0;
        els.btn.textContent = lag === 0 ? "已追平，停在原段" : "追读下一段";
      } else {
        els.btn.disabled = view.at_end === true;
        els.btn.textContent = view.at_end ? "已到最后一段" : "翻到下一段";
      }
    }

    if (els.hint) {
      if (role === "interpreter") {
        els.hint.innerHTML =
          "按播出记录顺序追读；记录里的译文是上屏时的快照，后续换稿删改不影响这里。" +
          (lag > 0 ? " 还差 <strong>" + lag + "</strong> 段。" : "");
      } else {
        els.hint.innerHTML =
          view.at_end
            ? "最新稿已全部上屏，翻段会停在原段。"
            : "按最新稿顺序翻到第一个未播段号；翻过的段不会重复上屏。";
      }
    }
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function fetchView() {
    const res = await fetch("/api/state/" + role, { cache: "no-store" });
    if (!res.ok) throw new Error("state " + res.status);
    return res.json();
  }

  async function refresh() {
    try {
      const view = await fetchView();
      setConn(true);
      render(view);
      state.lastEntryId = view.entry ? view.entry.id : null;
      state.lastAtEnd = view.at_end;
    } catch (err) {
      setConn(false);
    }
  }

  // 客户端待发的翻段：同一 op_id 在成功前不更换，保证重发被服务端识别。
  const pending = NS + "pending-op";
  function pendingOp(forceNew) {
    if (forceNew) {
      const opId = newOpId();
      sessionStorage.setItem(pending, opId);
      return opId;
    }
    let opId = sessionStorage.getItem(pending);
    if (!opId) {
      opId = newOpId();
      sessionStorage.setItem(pending, opId);
    }
    return opId;
  }

  async function advance() {
    if (state.inflight) return;
    state.inflight = true;
    const opId = pendingOp(false);
    if (els.btn) els.btn.disabled = true;
    try {
      const res = await fetch("/api/" + role + "/advance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op_id: opId }),
      });
      const body = await res.json().catch(function () {
        return {};
      });
      if (!res.ok || !body.ok) {
        throw new Error(body.message || "翻段失败");
      }
      sessionStorage.removeItem(pending);
      if (body.duplicate) {
        showToast("这次翻段已经处理过，没有重复上屏。", "ok");
      }
      const view = Object.assign({}, state.current || {}, body);
      if (body.entry) {
        state.lastEntryId = body.entry.id;
      }
      render(view);
      showToast("已到段 " + (body.entry ? body.entry.seg_no : "—"), "ok");
      await refresh();
    } catch (err) {
      // 失败时保留 pending op_id：网络恢复后重发同一操作，服务端只处理一次。
      showToast(err.message || "翻段失败，可重试", "error");
      await refresh();
    } finally {
      state.inflight = false;
      if (els.btn) {
        const view = state.current;
        if (view) {
          if (role === "interpreter") els.btn.disabled = (view.lag || 0) === 0;
          else els.btn.disabled = view.at_end === true;
        }
      }
    }
  }

  if (els.btn) els.btn.addEventListener("click", advance);

  // 刷新/重开页面后：从服务端持久化的游标接回原段。
  refresh();
  // 轮询兜底，多窗口 / 多设备同步；页面隐藏时降频。
  setInterval(function () {
    if (document.hidden) return;
    refresh();
  }, 900);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refresh();
  });
})();
