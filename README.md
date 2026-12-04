# 双语直播提词台

Flask + SQLite 的双语直播提词台：导播整份录稿/换稿，主持人按最新稿顺序上屏，
译员沿**播出记录**追读上屏时的译文快照。两个读稿窗各自持久化游标，刷新后接回原段；
同一次翻段重发只处理一次。

## 启动

Docker Compose：

```sh
docker compose up --build -d
# 打开 http://localhost:8000/
```

页面：

- `/director` 导播台：逐段录入或整份粘贴（`段号 | 原稿 | 译稿`），整份提交换稿；
- `/host` 主持人读稿窗；
- `/interpreter` 译员读稿窗。

数据落在 Compose 卷 `prompter-data`（容器内 `/data/prompter.sqlite3`）；重启容器后稿件、
播出记录与两个游标都保留。

无 Docker 的本地运行（需 Flask）：

```sh
pip install -r requirements.txt
PROMPTER_DB=/tmp/prompter.sqlite3 python3 app.py   # 或 scripts/run_local.sh
```

## 规则实现

| 需求 | 实现 |
| --- | --- |
| 导播按段号录入原稿和译稿 | `POST /api/script` 接收整份 `segments`，按数组顺序写入新版本 |
| 整份换稿时两人仍可翻段 | 换稿只新增 `script_versions` 行；两个读稿游标与播出记录不因换稿变动 |
| 新稿有重复段号就退回，原稿照用 | 入库前校验，重复即 `400 duplicate_segment`，返回重复段号与当前 `active_revision`，不产生新版本 |
| 主持人按最新稿顺序翻到第一个未播段号 | `POST /api/host/advance` 在最新版本中按 `seq` 找 `seg_no` 未出现在 `broadcast_entries` 的首段 |
| 系统记下每次上屏的原文和配对的译文 | 上屏时把 `original`/`translation` 写入 `broadcast_entries` 快照，只增不改 |
| 译员按播出记录追读译文，删改也照读 | `POST /api/interpreter/advance` 沿 `broadcast_entries.id` 前进，读取记录里的快照，不读最新稿 |
| 追平就停在原段 | 没有更大 `id` 的记录时不前进，`lag=0`、`at_end=true` |
| 两个读稿窗刷新后各自接回原段 | 游标持久化在 `host_state` / `interpreter_state`；状态接口只读不推进 |
| 同一次翻段重发只处理一次 | 请求带 `op_id`，`ops(role, op_id)` 唯一；重发返回首次结果并标 `duplicate: true`，在 `BEGIN IMMEDIATE` 事务内复核以防并发重发 |
| 同一次换稿原样重发只处理一次，已入库仍回原版号 | 每笔提交带 `request_id`（+ `submit_seq`/`client_id`）；`ops('director', request_id)` 命中即回放该版本，返回原 `revision` 与原段稿，`replayed: true` |
| 丢回执后改词再提交是新稿，不会被旧 request_id 吞掉 | 导播台为每次点击生成新 `request_id` 与单调 `submit_seq`，并快照当时表单；网络失败只保留**该笔快照**供「原样重发」，绝不拿旧 `request_id` 配新内容 |
| 导播不用等旧回执就能提交改稿 | 提交按钮从不在途禁用；多笔换稿可并发在途，各有独立卡片与状态 |
| 更新改稿生效后，先前旧稿晚到一律退回 | `director_channels(client_id)` 记录已处理的最大 `submit_seq`；新 `request_id` 但序号 ≤ 水位时返回 `409 stale_submission`（带 `active_revision`），不建版本、不覆盖生效稿；同一 `request_id` 的重放走幂等回放，优先于水位 |
| 换稿校验失败保留生效稿与表单 | 入库前 `normalize_segments` 全量校验，失败不写任何表；前端在提交后与轮询刷新中都不重绘已编辑的输入区，重复段号/缺字段提示当前 `active_revision` |

补充约定：

- 一个段号在整场直播中只上屏一次（`broadcast_entries.seg_no` 唯一）。新稿重新排段序后，
  主持人跳到新顺序里第一个**尚未上屏**的段号；已上屏的段号不会因换稿再次出现。
- 译员窗口首次打开落在当时最新一条播出记录上（不倒退重读）；若开播前就已打开，
  游标为空，此后每条新记录都计为落后。
- 换稿的幂等与顺序分两层：`request_id` 标识「同一次提交的原样重发」（同内容快照），
  命中 `ops` 即回原版号；`submit_seq`（配合持久 `client_id`，缺省归入 `__default__` 渠道）
  标识导播侧提交意图的先后，服务端按 `director_channels` 水位拒绝晚到的旧序号新提交。
  不带 `submit_seq` 的旧客户端保持「每次新 request_id 新增版本」的兼容行为。
- 稿件为空、缺段号、缺原稿、段号重复整份退回；失败不会留下半份稿，也不推进顺序水位。
- 导播台页面底部「换稿回执与重发」列出所有未确认回执的提交：轮询发现其 `request_id`
  已成为当前版本时会标注「已入库 vN（回执丢失）」；「原样重发」幂等，「移除记录」只清本地队列。

接口：`GET /api/state/{director,host,interpreter}`、`GET /api/health`、
`POST /api/script`（body 可选 `request_id` / `submit_seq` / `client_id`；
顺序冲突返回 `409 stale_submission`，校验失败返回 `400`）、
`POST /api/{host,interpreter}/advance`。

## 本次修复（换稿回执与旧稿晚到）

事故链条与修复点：

1. **根因（前端）**：旧 `director.js` 把一个 `pendingRequest` 长期存在 `sessionStorage`，
   丢回执后保留该 `request_id`；导播改词再点提交时，新内容却复用旧 `request_id`，
   服务端幂等回放旧版本（页面提示“已经处理过 vN”），改词从未入库，主持人继续读旧词。
   现改为**每笔提交独立 `request_id` + 单调 `submit_seq` + 内容快照**：改词再提交是新一笔；
   丢回执只保留该笔快照，「原样重发」才复用同一幂等键。
2. **顺序保护（后端）**：新增 `director_channels(client_id, last_seq, …)` 水位。
   更新的改稿生效后，先前那笔尚未入库的旧序号新提交晚到时返回 `409 stale_submission`
   并回带 `active_revision`，不产生新版本；同一 `request_id` 的重放仍按幂等回原版号，
   优先于水位判断。
3. **不阻塞、不覆盖**：提交按钮不再因在途请求禁用；校验失败（含重复段号）不写库，
   前端在提交时置脏、轮询不重绘编辑区，表单内容保留；错误提示带当前生效版本。
4. **读稿语义不变**：主持人仍按生效稿顺序翻第一个未播段号；已上屏原文/译文以
   `broadcast_entries` 快照为准，旧稿晚到被退后主持人窗口核对到的是新改稿。

改动文件：`db.py`（顺序水位表、`StaleSubmissionError`、序号/渠道校验、状态暴露
`current_request_id`）、`app.py`（新字段透传、错误状态码）、`static/director.js`
（提交队列/快照/重发/对账重写）、`templates/director.html`（回执面板）、
`static/style.css`（队列样式）、`tests/test_replace_ordering.py`（新增 7 项回归）、
`scripts/verify_director_e2e.mjs`（浏览器级复跑脚本）。

## 实测（本次收尾，2026-12-04）

环境：Linux 7.0 / Node 22.23.4 / Python 3.11.2；Flask 3.1.3、pytest 8.4.2、
gunicorn 23.0.0 安装在 `/tmp/pylibs`（系统无 pip/venv，用 get-pip 装到 target 目录）；
jsdom 24 装在 `/tmp/verify/jsdom`。**本机没有 docker CLI 与守护进程，容器仍未实际构建运行**。

- **自动化**：`PYTHONPATH=/tmp/pylibs python3 -m pytest -q` → **20 passed**
  （原 13 项全过 + 新增 7 项：原样重发回原版号、改词新提交不回放、旧序号晚到 409 且不反超、
  同 rid 回放优先于水位、非法 seq 400、无 seq 旧客户端兼容、stale 后主持人按生效稿翻未播段且快照保留）。
  修复前用 `/tmp/verify/repro_before.py` 复现了两个故障：复用旧 rid 改词被回放 v2 旧词；
  两笔不同 rid 乱序时旧稿晚到新增 v3 反成生效稿。
- **真 HTTP + gunicorn（容器同 CMD：`--workers 1 --threads 8`，`PROMPTER_DB` 指向临时卷路径）**：
  `/tmp/verify/walkthrough_http.py` 13 项检查全过——v1 种子 → A 笔入库 v2（模拟回执丢失）→
  A 原样重发 `replayed=true` 仍回 v2 → 改词 B 以新 rid/seq 提交生效 v3 → 旧稿（seq=1）晚到
  `409 stale_submission active_revision=3` → 重复段号 400 带 `active_revision=3` →
  主持人下一段上屏 B 词（revision=3）→ 导演状态 `current_request_id=walk-rid-B`、
  播出快照为 B 词 → 再翻到段 2。
- **浏览器逻辑（jsdom + 真 HTTP :8012 + 真 gunicorn + 真 SQLite）**：
  `node /tmp/verify/e2e_director.mjs` → **29 checks 全过**，完整演练：
  1. 包装 `fetch` 吞掉第一笔响应（请求已到服务端）→ 待回执卡片出现且轮询对账显示
     「已入库 v2」；提交按钮始终可点；改词后第二次提交使用**新 request_id、seq=2**，
     v3=B 生效，主持人 API 核对到 B 词；点旧 A 卡「原样重发」→ 同 rid/seq/快照，
     提示「仍是 v2」，生效稿保持 v3。
  2. 用受控 Promise 挂起旧稿请求（seq=3，未入库）→ 改词新稿 seq=4 先提交生效 v4 →
     释放旧请求 → 页面收到 **409**，卡片移除并提示「更早的第 3 笔换稿晚到，已被退回；
     当前生效稿为 v4」；数据库无旧稿版本，主持人翻到未播的段 2（段 1 不重复上屏）。
  3. 加一行制造重复段号 `7` → 400 提示含「7 / v4」，生效稿仍 v4，两个段号 7 与刚输入的
     原文都保留在输入框，且不产生待回执卡片。
  另对 `/host` 做 jsdom 冒烟：正确渲染持久游标所在「段 2 / 种子第二段 / 稿 v4 / 已播到最新稿末尾」。
- **持久化/迁移**：把仓库自带的空库 `prompter.sqlite3` 复制到临时路径用新 `Store` 打开，
  `director_channels` 自动建表、原 `host_state` 行保留、换稿正常（验证 SQLite 卷上的老库可平滑升级）。
- **交付物校验**：`docker-compose.yml` 经 YAML 解析通过（服务 `prompter`、端口 `8000:8000`、
  命名卷 `prompter-data:/data`、`PROMPTER_DB=/data/prompter.sqlite3`）；`Dockerfile`
  指令与 `COPY` 源文件齐全，`CMD` 为已实测的 gunicorn 命令，含 `/data` 卷与 `/api/health`
  健康检查；`node --check` 通过两个前端脚本与随仓 E2E 脚本；Python 编译通过。

复跑浏览器 E2E 的方法见 `scripts/verify_director_e2e.mjs` 头部注释
（需另起一个全新空库的 8012 服务，并在仓库根目录 `npm i jsdom@24`）。

## 待补 / 已知限制

- **容器仍未在本机实测**：环境无 docker CLI/守护进程（也无 root/sudo 安装），
  `docker compose up --build` 未执行；已用与 Dockerfile 完全相同的 gunicorn 参数在宿主机
  跑通并完成上述 HTTP/浏览器演练，Compose 与 Dockerfile 仅做了静态校验。
  目标机首次发布请执行 `docker compose up --build -d`、`docker compose ps` 与
  `curl http://localhost:8000/api/health`，并按下面的手工路径过一遍。
- **建议的现场手工验收**：`docker compose up --build` 后开两个浏览器标签 `/director` 与
  `/host`；导播录入 2 段并提交 → 主持人翻第一段；在导播台用浏览器 DevTools 把
  `/api/script` 第一笔请求的响应阻断（或断网瞬间提交）模拟丢回执 → 改词再提交 →
  确认版本号递增、主持人翻到的下一段是新词；再用 `scripts/verify_director_e2e.mjs`
  或抓包重放旧序号请求验证 409。
- **顺序水位是单渠道单调序号**：`client_id` 由导播浏览器持久化生成；多台导播机各自独立
  水位，服务端不跨渠道排序（符合单导播台现场）。若未来多导播协同，需要服务端统一提交
  序列号或引入版本 CAS。
- **单实例假设**：服务端用进程内锁 + SQLite `BEGIN IMMEDIATE`，适合单容器（默认 1 worker）。
  若扩到多 worker/多副本，锁不再跨进程；`ops` 唯一键与 `director_channels` 写入事务仍能
  防重复/防旧稿反超，但状态读取与写入的组合并发需复测。
- **无鉴权**：导播台与两个读稿窗均无登录，依赖内网/现场网络隔离；上公网前需加访问控制。
- **无多场次隔离**：所有页面共用一份数据（Compose 卷 `prompter-data`）；重开一场需清卷或另起卷。
- **无实时推送**：读稿窗以约 0.9 秒轮询刷新（导播台 1.2 秒，`visibilitychange` 恢复即刷）。
  现场若要更低延迟可换 SSE/WebSocket，但需处理断线重连时的幂等重发。
- **换稿无版本回滚 UI**：旧版本仍保存在 `script_versions`，导播台只展示最新稿与播出记录；
  待回执队列的「移除记录」只清浏览器本地跟踪，不删除已入库版本。
- 主持人翻段无「回退上一段」；如需返场补读，应另设纠错操作而不是复用翻段（避免破坏播出记录只增语义）。
