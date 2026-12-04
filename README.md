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

补充约定：

- 一个段号在整场直播中只上屏一次（`broadcast_entries.seg_no` 唯一）。新稿重新排段序后，
  主持人跳到新顺序里第一个**尚未上屏**的段号；已上屏的段号不会因换稿再次出现。
- 译员窗口首次打开落在当时最新一条播出记录上（不倒退重读）；若开播前就已打开，
  游标为空，此后每条新记录都计为落后。
- 换稿同样支持 `request_id` 幂等：同一提交重发不会多生成稿版本。
- 稿件为空、缺段号、缺原稿、段号重复整份退回；失败不会留下半份稿。

接口：`GET /api/state/{director,host,interpreter}`、`GET /api/health`、
`POST /api/script`、`POST /api/{host,interpreter}/advance`。

## 实测

环境：Debian 12 / Python 3.11 / Flask 3.1.3。Docker 守护进程在本机不可用，容器**未实际构建运行**。

自动化（`python3 -m pytest -q`）：13 项全过，覆盖重复段号退回与原件保留、换稿
`request_id` 幂等、按最新稿顺序跳过已播段、播出快照不受后续删改影响、译员按记录追读旧译文、
追平停在原段、同 `op_id` 重发（含两线程并发只产生一条记录）、刷新只读接回、脚本校验。

HTTP 实跑（Flask 开发服务器）：完整走了「录 4 段 → 主持人上屏 1/2/3 → 译员落后 3 段 →
整份换稿（改 1、删 3/4、加 5，并打乱顺序）→ 译员追读仍读到 v1 译文快照 → 主持人跳到 5 →
重发 `op_id` 不重复上屏 → 重复段号 400 退回 → 两窗刷新接回」，结果与预期一致。

浏览器逻辑（jsdom + 真 HTTP，模拟读稿窗/导播台页面脚本）：读稿窗 10 项、导播台 6 项全过，
含点击翻段、轮询不误推进、落后计数、换稿后旧快照、刷新接回、导播台重复段号提示与输入保留、
整份粘贴解析、稿本重发去重。

并发与持久化（gunicorn `--workers 1 --threads 8`，与容器同参数）：20 线程不同 `op_id`
恰好上屏 20 条；20 线程同一 `op_id` 只上屏 1 条（19 次标 duplicate）；20 线程同一换稿
`request_id` 只生成 1 个版本；进程重启后游标、播出记录、稿版本均恢复。

## 待补 / 已知限制

- **容器未实测**：本环境无 Docker，镜像与 Compose 仅做了文件级校验（Dockerfile 指令、
  compose YAML 可解析、端口/卷一致）。首个发布前需在目标机执行 `docker compose up --build`
  并跑 `docker compose ps` 健康检查。
- **单实例假设**：服务端用进程内锁 + SQLite `BEGIN IMMEDIATE`，适合单容器（默认 1 worker）。
  若扩到多 worker/多副本，锁不再跨进程，需改为数据库级串行（目前 `ops` 唯一键与事务已能防重复，
  但状态读取与写入的组合并发需复测）。
- **无鉴权**：导播台与两个读稿窗均无登录，依赖内网/现场网络隔离；上公网前需加访问控制。
- **无多场次隔离**：所有页面共用一份数据；重开一场需手动清库或另起卷。
- **无实时推送**：读稿窗以约 0.9 秒轮询刷新（`visibilitychange` 恢复即刷）。现场若要
  更低延迟可换 SSE/WebSocket，但需处理断线重连时的幂等重发。
- **换稿无版本回滚 UI**：旧版本仍保存在 `script_versions`，但导播台只展示最新稿与播出记录。
- 主持人翻段无「回退上一段」；如需返场补读，应另设纠错操作而不是复用翻段（避免破坏播出记录只增语义）。
