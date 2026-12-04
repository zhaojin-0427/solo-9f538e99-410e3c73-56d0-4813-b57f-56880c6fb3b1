/* 真实浏览器逻辑验证（jsdom + 真 HTTP + 真 gunicorn + 真 SQLite）：
 *  A. 丢回执（请求已到服务端并入库，响应被吞）-> 改词 -> 再提交必须是新 request_id/新序号，
 *     新稿生效、主持人读到新词；旧笔卡片「原样重发」回原版号且不改变生效稿。
 *  B. 旧稿请求被挂起未入库，新改稿先提交生效 -> 释放旧请求 -> 服务端 409 退回，旧稿不入库。
 *  C. 重复段号校验失败 -> 400 提示、当前生效稿不变、表单里刚输入的内容保留。
 *
 * 复跑（Node 18+）：
 *   1) 用全新空库启动服务，例如在仓库根目录：
 *        rm -f /tmp/e2e.sqlite3*
 *        PROMPTER_DB=/tmp/e2e.sqlite3 python3 -m gunicorn \
 *          --bind 127.0.0.1:8012 --workers 1 --threads 8 app:app
 *      （或 python3 app.py 并设置 PROMPTER_PORT=8012）
 *   2) 在仓库根目录安装 jsdom：`npm init -y && npm i jsdom@24`
 *      （ESM 会从 scripts/ 向上找到根目录 node_modules），然后：
 *        E2E_BASE=http://127.0.0.1:8012 node scripts/verify_director_e2e.mjs
 *      脚本会自种一份 v1 种子稿，因此服务端务必使用全新空库。
 */
import { JSDOM } from "jsdom";

const BASE = process.env.E2E_BASE || "http://127.0.0.1:8012";
const results = [];
let failed = 0;
function check(name, cond, detail = "") {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS" : "FAIL") + " - " + name + (detail ? " | " + detail : ""));
  if (!cond) failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 10000, label = "condition") {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(60);
  }
  throw new Error("waitFor timeout: " + label + (last ? " :: " + last.message : ""));
}

// 先种一份 v1 稿（服务端状态），页面打开后会渲染它。
const seed = await fetch(BASE + "/api/script", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    segments: [
      { seg_no: "1", original: "种子开场词", translation: "seed opening" },
      { seg_no: "2", original: "种子第二段", translation: "seed two" },
    ],
  }),
}).then((r) => r.json());
check("种子稿 v1", seed.revision === 1, JSON.stringify(seed).slice(0, 120));

const dom = await JSDOM.fromURL(BASE + "/director", {
  runScripts: "dangerously",
  resources: "usable",
  pretendToBeVisual: true,
  beforeParse(window) {
    // jsdom 没有全局 fetch；注入 Node 的 fetch（页面脚本在 beforeParse 之后才跑）。
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? new URL(input, BASE + "/").toString() : input;
      return globalThis.fetch(url, init);
    };
  },
});
const { window } = dom;
const doc = window.document;

await waitFor(
  () => doc.querySelector("[data-stat-rev]")?.textContent.trim() === "v1",
  10000,
  "director initial render v1"
);
await sleep(300); // 等首屏表格行渲染

// ---- 给页面 fetch 装可控包装 ----
const realFetch = window.fetch.bind(window);
const scriptCalls = [];
let arm = null; // 'loseOnce' | 'holdNext' | null
let releaseHeld = null;
let heldStatus = null;

window.fetch = async (url, opts) => {
  const u = typeof url === "string" ? url : url.url;
  const isScript = u.includes("/api/script") && opts && opts.method === "POST";
  if (!isScript) return realFetch(url, opts);

  const body = JSON.parse(opts.body);
  scriptCalls.push(body);

  if (arm === "loseOnce") {
    arm = null;
    const p = realFetch(url, opts);
    await p.catch(() => {}); // 让请求真正到达并提交，再模拟回执丢失
    throw new TypeError("simulated receipt loss");
  }
  if (arm === "holdNext") {
    arm = null;
    return new Promise((resolve, reject) => {
      releaseHeld = () =>
        realFetch(url, opts).then(
          (r) => {
            heldStatus = r.status;
            resolve(r);
          },
          (e) => reject(e)
        );
    });
  }
  return realFetch(url, opts);
};

const $ = (sel) => doc.querySelector(sel);
const rowAt = (i) => $("[data-rows]").querySelectorAll("tr")[i];
function setRow(i, segNo, original, translation) {
  const tr = rowAt(i);
  const seg = tr.querySelector("input.seg");
  const tas = tr.querySelectorAll("textarea");
  seg.value = segNo;
  seg.dispatchEvent(new window.Event("input", { bubbles: true }));
  tas[0].value = original;
  tas[0].dispatchEvent(new window.Event("input", { bubbles: true }));
  tas[1].value = translation;
  tas[1].dispatchEvent(new window.Event("input", { bubbles: true }));
}
function clickSubmit() {
  $("[data-submit]").click();
}
async function serverState() {
  return fetch(BASE + "/api/state/director").then((r) => r.json());
}
async function hostAdvance(op) {
  return fetch(BASE + "/api/host/advance", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op_id: op }),
  }).then((r) => r.json());
}
const toastText = () => $("[data-toast]")?.textContent || "";
const pendingCards = () => [...doc.querySelectorAll("[data-pending] .pending-card")];

// ================= 场景 A：丢回执 -> 改词新提交 -> 旧笔原样重发 =================
arm = "loseOnce";
setRow(0, "1", "换稿A-第一版词", "A-one");
clickSubmit();

await waitFor(() => scriptCalls.length === 1, 5000, "first script call");
await waitFor(() => pendingCards().length === 1, 5000, "pending card A");
check("提交按钮在途/丢回执后仍可点击（未被禁用）", $("[data-submit]").disabled === false);
const callA = scriptCalls[0];
check("A 笔带 request_id 与单调 seq=1", !!callA.request_id && callA.submit_seq === 1 && !!callA.client_id,
  `rid=${callA.request_id} seq=${callA.submit_seq}`);

// 服务端确实已入库 A（回执丢了但稿在）
const stA = await waitFor(async () => {
  const s = await serverState();
  return s.revision === 2 && s.segments[0].original === "换稿A-第一版词" ? s : null;
}, 6000, "server committed A v2");
check("丢回执但服务端已入库 A=v2", stA.revision === 2 && stA.current_request_id === callA.request_id,
  `rev=${stA.revision} rid=${stA.current_request_id}`);
// 轮询对账后卡片应标出“已入库 v2”
await waitFor(() => pendingCards()[0]?.textContent.includes("已入库 v2"), 5000, "card reconciled v2");
check("待回执卡片轮询对账显示已入库 v2", pendingCards()[0].textContent.includes("已入库 v2"));

// 导播改词（A -> B）后直接再提交：必须是新一笔
setRow(0, "1", "换稿B-改后的词", "B-two");
clickSubmit();
await waitFor(() => scriptCalls.length === 2, 5000, "second script call");
const callB = scriptCalls[1];
check("改词再提交使用【新】request_id", callB.request_id !== callA.request_id,
  `A=${callA.request_id} B=${callB.request_id}`);
check("改词再提交 seq 递增为 2", callB.submit_seq === 2, `seq=${callB.submit_seq}`);
check("第二笔内容是改后的 B 词", callB.segments[0].original === "换稿B-改后的词");

const stB = await waitFor(async () => {
  const s = await serverState();
  return s.revision === 3 && s.segments[0].original === "换稿B-改后的词" ? s : null;
}, 6000, "server committed B v3");
check("新改稿 B 生效为 v3", stB.revision === 3 && stB.current_request_id === callB.request_id);
await waitFor(() => $("[data-stat-rev]").textContent.trim() === "v3", 5000, "director stat v3");
check("导播台版本徽标显示 v3", $("[data-stat-rev]").textContent.trim() === "v3");
check("B 成功后待发队列只剩 A 卡", pendingCards().length === 1 && pendingCards()[0].dataset.rid === callA.request_id,
  `cards=${pendingCards().length}`);

// 主持人窗核对：下一段读到 B 新词
const hostB = await hostAdvance("e2e-host-A");
check("主持人下一段上屏 B 改后词（不再是 A/旧词）",
  hostB.entry && hostB.entry.seg_no === "1" && hostB.entry.original === "换稿B-改后的词" && hostB.entry.revision === 3,
  JSON.stringify(hostB.entry && { seg: hostB.entry.seg_no, o: hostB.entry.original, rev: hostB.entry.revision }));

// 旧 A 笔点「原样重发」：同 rid/seq/快照 -> 回放原版号 v2，不改变 v3 生效稿
pendingCards()[0].querySelector("[data-retry]").click();
await waitFor(() => scriptCalls.length === 3, 5000, "retry call");
const callRetry = scriptCalls[2];
check("重试复用同一 request_id/seq/内容快照",
  callRetry.request_id === callA.request_id && callRetry.submit_seq === 1 &&
  callRetry.segments[0].original === "换稿A-第一版词", `rid=${callRetry.request_id}`);
await waitFor(() => pendingCards().length === 0, 5000, "queue emptied after replay");
check("原样重发提示回原版号 v2", toastText().includes("仍是 v2"), toastText().slice(0, 80));
const stAfterRetry = await serverState();
check("回放旧笔不改变生效稿（仍 v3=B）",
  stAfterRetry.revision === 3 && stAfterRetry.segments[0].original === "换稿B-改后的词");
check("播出记录里段1快照是 B 上屏词",
  stAfterRetry.broadcast[0].original === "换稿B-改后的词" && stAfterRetry.broadcast[0].translation === "B-two");

// ================= 场景 B：旧稿请求挂起晚到，新稿先生效 -> 409 退回 =================
// 表单当前是 v3 两行（段1=B，段2=种子第二段）。把第一行改成“旧稿”，发起挂起的第 3 笔。
arm = "holdNext";
setRow(0, "1", "先前那笔-旧稿晚到", "late-old");
clickSubmit();
await waitFor(() => scriptCalls.length === 4, 5000, "held old call created");
const callOldHeld = scriptCalls[3];
check("旧笔序号=3 且请求被挂起（服务端尚未收到）", callOldHeld.submit_seq === 3);
await sleep(200);
check("挂起期间待发卡显示发送中", pendingCards().some((c) => c.textContent.includes("发送中")));

// 不等旧回执：改词为最新稿，发起第 4 笔（直接放行到服务端）
setRow(0, "1", "改稿-最新词-赢", "new-wins");
clickSubmit();
await waitFor(async () => {
  const s = await serverState();
  return s.revision === 4 && s.segments[0].original === "改稿-最新词-赢" ? true : false;
}, 6000, "newer draft v4 committed first");
const callNew = scriptCalls[4];
check("新改稿第 4 笔 seq=4 先生效 v4", callNew.submit_seq === 4 && callNew.request_id !== callOldHeld.request_id);
check("新稿生效后挂起的旧笔仍在队列", pendingCards().length === 1);

// 释放旧请求（模拟网络晚到）
releaseHeld();
await waitFor(() => heldStatus === 409, 6000, "late old gets 409");
check("晚到旧稿收到 409 stale_submission", heldStatus === 409, `status=${heldStatus}`);
await waitFor(() => pendingCards().length === 0, 6000, "stale card removed");
check("页面提示旧稿晚到已退回", toastText().includes("晚到") && toastText().includes("退回"), toastText().slice(0, 100));
const stB2 = await serverState();
check("旧稿没有入库反超：生效仍是 v4 最新词",
  stB2.revision === 4 && stB2.segments[0].original === "改稿-最新词-赢" &&
  !stB2.segments.some((s) => s.original === "先前那笔-旧稿晚到"),
  `rev=${stB2.revision} first=${stB2.segments[0].original}`);
const hostB2 = await hostAdvance("e2e-host-B");
// 段1 已在场景 A 上屏（B 词），段号唯一 -> 主持人下一段应翻到段2（种子第二段），不会把旧稿段1再上屏
check("主持人不会因旧稿晚到/换稿重复上屏段1",
  hostB2.entry && hostB2.entry.seg_no === "2", JSON.stringify(hostB2.entry && { seg: hostB2.entry.seg_no }));

// ================= 场景 C：校验失败保留生效稿与表单内容 =================
$("[data-add-row]").click();
const nRows = $("[data-rows]").querySelectorAll("tr").length;
// 最后一行与第一行都用段号 7 -> 重复
const allRows = $("[data-rows]").querySelectorAll("tr");
function setRowEl(tr, segNo, original) {
  tr.querySelector("input.seg").value = segNo;
  tr.querySelector("input.seg").dispatchEvent(new window.Event("input", { bubbles: true }));
  tr.querySelectorAll("textarea")[0].value = original;
  tr.querySelectorAll("textarea")[0].dispatchEvent(new window.Event("input", { bubbles: true }));
}
setRowEl(allRows[0], "7", "重复段号-第一处");
setRowEl(allRows[nRows - 1], "7", "重复段号-第二处");
clickSubmit();
await waitFor(() => toastText().includes("重复段号"), 6000, "duplicate toast");
check("重复段号错误提示含段号与当前版本", toastText().includes("7") && toastText().includes("v4"), toastText().slice(0, 120));
const stC = await serverState();
check("校验失败后服务端生效稿仍是 v4", stC.revision === 4 && stC.segments[0].original === "改稿-最新词-赢");
const rowsAfter = $("[data-rows]").querySelectorAll("tr");
const dupValues = [...rowsAfter].map((tr) => tr.querySelector("input.seg").value);
check("表单内容保留：两个段号 7 仍在输入框", dupValues.filter((v) => v === "7").length === 2, JSON.stringify(dupValues));
check("表单里刚输入的原文未被服务端旧稿覆盖",
  [...rowsAfter].some((tr) => tr.querySelectorAll("textarea")[0].value === "重复段号-第二处"));
check("校验失败不产生待回执卡片", pendingCards().length === 0);

console.log("\n" + (failed === 0 ? "JSOM E2E ALL PASS (" + results.length + " checks)" : failed + " CHECKS FAILED"));
dom.window.close();
process.exit(failed === 0 ? 0 : 1);
