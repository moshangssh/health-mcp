# health-mcp · 自托管健康数据服务端

把手环的步数、心率、睡眠、运动记录、血氧、压力、HRV、体温等健康数据落到你自己的服务器，并通过 MCP 暴露给 AI 助手读取。

配合手机端的 Gadgetbridge fork 使用：

```text
手环 ──蓝牙──> 手机 App ──HTTPS 上传──> 本服务 ──MCP──> ChatGPT / Claude / Codex / 其他客户端
```

Express + MCP SDK，需 Node 20+。手机端 App 与完整图文教程见文末链接。

## 安装

```bash
git clone https://github.com/xiaoyou5602/health-mcp.git && cd health-mcp
npm install
cp .env.example .env
```

## 配置

编辑 `.env`。两个 token 用随机值，且**必须不一样**——一个在手机 App 里、一个在 AI 客户端里，泄露一个不至于连带另一个：

```bash
openssl rand -hex 24   # → HEALTH_INGEST_TOKEN（上传）
openssl rand -hex 24   # → HEALTH_MCP_ACCESS_TOKEN（读取）
```

| 变量 | 说明 |
| --- | --- |
| `HEALTH_INGEST_TOKEN` | 上传门锁，手机 App 用，至少 16 字符，服务端强制 |
| `HEALTH_MCP_ACCESS_TOKEN` | 读取门锁，AI 客户端用；**留空则任何人可读** |
| `HEALTH_DATA_DIR` | 数据落盘目录，默认 `/var/lib/health-mcp` |
| `HEALTH_MCP_PUBLIC_URLS` | 可选。对外域名白名单，多个逗号分隔；留空则不校验 Host |
| `HEALTH_MCP_PORT` | 监听端口，默认 `47831` |
| `HEALTH_MCP_HOST` | 监听地址，默认 `127.0.0.1`（只回环，公网由反代 / Tunnel 转入）；[`docker-compose.yml`](docker-compose.yml) 在容器内显式设为 `0.0.0.0`（防 `.env` 沿用 `127.0.0.1` 导致端口映射不通），对外仍由宿主机 `ports` 仅绑 `127.0.0.1` |
| `HEALTH_TZ` | 按天落盘、睡眠按「醒来日期」归属、时间显示所用的时区，默认 `Asia/Shanghai` |

## 运行

```bash
npm start        # 等价于 node health-server.js（Streamable HTTP）
npm run start:stdio   # 等价于 node health-server.js --stdio（本地 stdio 模式）
```

本地客户端（Claude Desktop / Cursor / Claude Code）可直接用 stdio 启动（无需 `HEALTH_INGEST_TOKEN`，日志输出到 `stderr`）：

```bash
node health-server.js --stdio --data-dir /var/lib/health-mcp
```

自测服务是否活着：

```bash
curl http://127.0.0.1:47831/healthz   # 返回 {"ok":true,...}
```

生产环境建议配成 systemd 服务（模板见 [`deploy/health-mcp.service`](deploy/health-mcp.service)），以专用非特权用户运行，别用 `nohup` 或 `root` 裸跑：

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin health-mcp
sudo install -d -o health-mcp -g health-mcp -m 0750 /var/lib/health-mcp
sudo chown root:health-mcp /etc/health-mcp.env && sudo chmod 0640 /etc/health-mcp.env
```

也可用 [`docker-compose.yml`](docker-compose.yml) 容器运行（容器内固定 `HEALTH_MCP_HOST=0.0.0.0`、宿主机端口仅绑 `127.0.0.1`，根目录 6 个参数 JSON 以 `:ro` 只读卷挂载；宿主机更新单文件参数或升级镜像后建议用 `docker compose up -d --build --force-recreate` 规避单文件 bind mount 旧 inode 残留）。

公网入口用 Caddy / Nginx 反代，或 Cloudflare Tunnel。**必须走 HTTPS**——token 和健康数据都在明文 body 里。

## MCP 工具

服务通过 `McpServer` 的 `registerTool` 暴露 6 个按主题拆分的只读查询工具与 1 个夜醒等待工具（`health_wait_for_wake`，见本节末尾）。所有只读查询工具均标注 `readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`（`health_wait_for_wake` 为长轮询，设 `idempotentHint: false`），6 条核心口径与反幻觉数据语义契约统一提升至服务端 `instructions`。

| 工具名 | 对应主题 | 专属参数 |
| --- | --- | --- |
| `health_get_status` | 今日最新体征、步数/热量与最近睡眠概览 | `sleep_detail?`（`summary` \| `curve`，默认 `summary`） |
| `health_get_daily` | 按日摘要、运动列表与身体电量 | `days?`（1～62，默认 3）、`include?`（`["summary","workouts","body_battery"]`，默认 `["summary"]`） |
| `health_get_heart_rate` | 心率日/小时统计与窗口最新采样 | `days?`、`detail?`（`daily` \| `hourly`，默认 `daily`） |
| `health_get_sleep` | 睡眠会话、`sampled_vitals` 与夜间报告 | `days?`、`detail?`（`curve` \| `summary`，默认 `curve`） |
| `health_get_timeseries` | 日内自适应分时曲线或未聚合原始序列 | `from?`、`to?`、`days?`、`metrics?`、`resolution?`（`auto` \| `raw`，默认 `auto`）、`bucket_minutes?`（不可与 `resolution: "raw"` 同用） |
| `health_get_training_load` | 全历史递推训练负荷（CTL/ATL/TSB） | `days?`、`detail?`（`summary` \| `workouts`，默认 `summary`）、`method?`、`activity?` |
| `health_wait_for_wake` | 长轮询等待新的夜醒事件 | `since?`、`timeout_seconds?` |

`health_get_status` 返回紧凑的当前状态（含今日步数/热量、各指标当天最新读数，以及 `latest_sleep` 与 `latest_main_sleep`，后者优先非续睡主段，避免白天小睡或短续睡遮蔽主夜睡眠）。`health_get_daily` 默认 `include: ["summary"]` 返回 `summaries`（每天包含步数、卡路里、距离、心率、静息心率、血氧、
压力、HRV、体温、睡眠分数、睡眠摘要和手环的夜间报告；睡眠摘要除各阶段分钟数外还带 `main_sleep_min`——不含独立小睡、含起夜续睡——以及当日睡眠的
`start`/`end` 和服务端写入它的 `updated_at`）；按需在 `include` 中加入 `workouts`（返回 `recent_workout_list`：最近的运动记录，含类型、起止、时长、距离、卡路里、步数、活动时长、平均/最大/最小心率、心率区间分布、配速、速度［如 `avg_speed_meters_second` / `max_speed_meters_second`］、步频、workout load、有氧/无氧训练效果［`aerobic_training_effect` / `anaerobic_training_effect`］、恢复时间；字段名自带单位，仅上传手环真实支持的字段）或 `body_battery`（返回 `body_battery`：身体电量 v2 估算）。`health_get_timeseries` 负责读取日内分时曲线或未聚合原始序列，默认自适应降采样，并在 Schema 层阻止 `resolution: "raw"` 与 `bucket_minutes` 同时传入。支持 `days` 的查询工具均接受 1～62、默认 3 天（`health_get_timeseries` 传入 `from`/`to` 时由时间窗决定）。MCP 返回使用紧凑 JSON（无多余缩进空格）。

每个查询返回都带 `last_ingest_at`：窗口内服务端最后一次收到任何上传的时刻。它由上传写入时记下，
不是从各指标的时间戳推断的；窗口内没有任何上传时为 `null`。它只表示收到过上传，不保证各项指标
都有最新测量。上线前写下的日文件要到该日首次再收到数据才带这个戳。

`health_get_status` 的心率、血氧、压力、HRV、体温均附带对应的 `*_at`（如 `heart_rate_at`、`stress_at`），
表示该数值的采样时间，统一为 ISO 8601 UTC；当天无读数时数值和时间均为 `null`。`health_get_heart_rate`
返回窗口内最新心率（`latest_heart_rate` 与 `latest_heart_rate_at`）及按日统计 `daily_summaries`（最高/最低/均值/静息心率），
传 `detail: "hourly"` 时额外返回逐小时统计 `hourly_summaries`（只返回每小时统计，不返回原始样本）。
重传旧数据不会把这些测量时间更新为上传时间。

`health_get_sleep` 返回最近的睡眠会话 `recent_sleep_list`（类型、起止、时长，以及深睡/浅睡/REM/清醒分钟数。时长是睡着的时间，
不含清醒，清醒分钟数单独给，两者相加就是这段睡眠在床上的跨度。起止给两份：`start`/`end` 是
`M/D HH:MM` 的本地可读形式，`start_at`/`end_at` 是 ISO 8601，要精确比对时刻用后者。没有分阶段
数据的会话，深睡/浅睡/REM/清醒均为 `null`，不拿当天的合计顶替）和手环自己的夜间报告列表
`recent_sleep_stats_list`（上床、入睡、醒来、起身时刻，睡眠效率、入睡潜伏期、RDI 呼吸紊乱指数，当晚心率/血氧/
呼吸率/HRV 及其个人基线区间；`*_day_to_baseline` 是评估基线所需的佩戴天数，单位为天，不是生理偏差。
`deep_part` 是深睡连续性得分，不是深睡分钟数或占比。打鼾、数据质量、醒来感受、醒来与翻身次数的
具体口径尚未确认；可选字段仅在手环上报时出现，负数哨兵不上传）。
小睡（`type: nap`）只给起止和时长，不带夜间各阶段的分钟数或 `sampled_vitals`。

非小睡睡眠会话附带 `sampled_vitals`（`source: "discrete_samples"`）：服务端按 `[start_at, end_at]` 反查已同步的离散心率与血氧样本（跨午夜会话自动只读回溯前一日文件，不改变查询窗口或 `last_ingest_at`），计算夜间 `heart_rate`（`min`/`min_at`/`min_local`/`max`/`max_at`/`max_local`/`avg`/`sample_count`）、`spo2`（`min`/`min_at`/`min_local`/`max`/`avg`/`sample_count`）以及按 `sleep.json` 的 `hr_curve_interval_minutes`（缺省默认 15 分钟，显式配置须为 1～1440 正整数）分桶的整晚 `hr_curve`（`[{t, hr, min, max, n}]`）。无样本时输出 `null` / `[]`，不补 0；极值并列取最早出现时刻。`sampled_vitals` 与手环原生 `sleep_stats` 口径独立、互不覆盖；`health_get_sleep` 默认 `detail: "curve"`（附带 `hr_curve`），传 `detail: "summary"` 可省略 `hr_curve`；`health_get_status` 默认 `sleep_detail: "summary"`，需要整晚曲线时传 `sleep_detail: "curve"`。

起夜后继续睡的关联规则与夜间心率曲线分桶间隔在根目录 `sleep.json`，每次读取重新加载：同一醒来日内，后一段与紧邻的
前段睡眠间隔不超过 `continuation_max_gap_minutes`（默认 90 分钟，包含边界），且在本地
`continuation_before_hour`（默认 12 点，不包含边界）之前再次入睡，视为前段的续睡。前段必须
已经属于睡眠或其续睡；只有清醒阶段的会话不能作为续睡。这是时间规则推断，不能确定一个人的
真实睡眠意图；独立的上午小睡也可能落入此窗口，可按作息调整参数。

各段仍分别返回，续睡的 `type` 为 `sleep`，`source_type` 保留原分类，`continuation_of` 指向这一觉
第一段的 `start_at`，`unrecorded_gap_minutes` 表示与紧邻前段之间没有睡眠记录的分钟数。
间隔不加入睡眠时长或已确认清醒时长，也不凭空产生夜醒通知。原始 `nap` 阶段在续睡中作为
`unclassified_sleep_minutes` 返回；整段未分期时深/浅/REM 为 `null`，混合阶段保留已记录的分钟数。
每日摘要的 `nap_min` 排除这些续睡分钟，另以 `unclassified_min` 给出；总睡眠时长仍是各段之和。
历史记录直接适用，`health_get_timeseries` 返回的 `sleep_sessions` 与磁盘上的原始会话及阶段保持原样。

睡眠评分统一来自夜间报告的 `sleep_stats[].sleep_score`；摘要和当前状态先按报告的入睡/醒来时间对应
当天的原始睡眠会话，取最新夜间会话的报告，小睡报告保留在明细中。续睡关联不扩展报告的起止
范围，也不合成整晚评分；例如前半夜 63 分仍只评价前半夜。只有 `timestamp` 的旧报告按结束时刻
对应会话；无从对应会话时，当天带 `sleep_score` 的报告视为可识别的夜报，均无评分则保留当天最新未知报告。
已识别为小睡的报告不参与此选择；选中报告没有评分时 `sleep_score` 为 `null`，不拿其他报告或别天的分数填充。
睡眠摘要和会话不再写入或输出 `score`；旧文件会在读取或下一次写入时隐藏该字段。
历史睡眠报告读取时同样合并同一入睡时刻的重复版本，并省略心率、血氧、呼吸率、HRV 及其基线的占位 `0`；
次数、时长、RDI、`*_day_to_baseline` 等字段里的有效 `0` 保留。这些读取处理不会改写历史文件。
读取结果可能附带 `cycle` 经期上下文和 `profile` 个人资料。

`health_get_timeseries` 用于查看日内分时曲线或未聚合的原始带时间戳序列，按日期升序放在返回体的 `timeseries` 数组中，并附带 `window`、`step_min`（`raw` 时为 `null`）、`resolution`（`auto` / `custom` / `raw`）、`metrics` 与简洁 `note`。未传 `from`/`to` 时按 `days` 读取最近 1～62 天（默认 3 天）；传入 `from`/`to`（支持带时区 ISO 8601、本地 `YYYY-MM-DD HH:MM(:SS)` 或 `YYYY-MM-DD`；仅传 `from` 时默认到当前时刻，仅传 `to` 时默认从该日零点起）时自动定位所覆盖日期的历史日文件，跨度不超过 62 天（跨午夜睡眠/运动分别按醒来日/开始日落盘，查询时需将对应日期含入时间窗）。默认 `resolution: "auto"` 按查询跨度从根目录 [`intraday.json`](intraday.json) 的阶梯对数值曲线自适应降采样（≤2 小时 1 分钟、≤6 小时 5 分钟、≤12 小时 10 分钟、≤24 小时 15 分钟、≤3 天 30 分钟、>3 天 60 分钟，每次调用重新加载）；累加型分时序列按桶求和输出 `{t, sum}`（`steps` 取整、`active_calories` 用 `round3` 保留 0.001 kcal 级小读数、`distance` 用 `round1`），其余 5 类数值曲线输出 `{t, avg, min, max, n}`，空桶省略（代表无样本而非 0）。想看异常段 1 分钟明细时，缩小 `from`/`to` 到 ≤2 小时或传 `bucket_minutes: 1`（`bucket_minutes` 支持 1～1440，优先于 `resolution: "auto"`）；需要未聚合的原始采样点时传 `resolution: "raw"`（不可与 `bucket_minutes` 同用）。

**不传 `metrics` 时（包括 `resolution: "raw"`）默认仍仅返回 [`intraday.json`](intraday.json) 的 6 类数值曲线**（`heart_rate`、`steps`、`spo2`、`stress`、`hrv`、`temperature`），而非全量 15 类；需要其余序列时通过 `metrics` 显式指定（如 `["heart_rate", "active_calories", "distance", "stress", "sleep_sessions"]`）。全部 15 个可选序列键除上述 6 类默认数值曲线（原始采样下 `heart_rate` 含 `bpm`、`stress` 含 `level`）外，还包括 2 类按需分桶求和数值曲线（`active_calories` 活动热量 kcal、`distance` 距离 m，新 App 默认 60s 桶）与 7 类按需请求的原始序列：`resting_heart_rate`、`sleep_stats`（每段睡眠报告一条，含小睡）、`emotions`（`valence`/`arousal` 是 0–100 的连续值，`status` 是手环自己的分类码，各级含义未定义）、`sleep_apnea`（`level` 取 1–4，同样只有等级没有各级含义）、`sleep_sessions`（含逐段 `stages`：`stage`/`start`/`end`/`duration_seconds`）、`workouts`（保留运动原始对象及 `heart_rate: [{timestamp, value}]`，含运动后恢复心率）和 `heart_rate_coverage`（保留原始活动历史的心率覆盖区间）。这 7 类非分桶序列在 `resolution: "auto"` 下同样按时间窗原样返回；`resolution: "raw"` 且请求 `steps` / `active_calories` / `distance` 时，对已有粒度记录的序列透出对应的 `*_bucket_seconds`（`steps_bucket_seconds`、`active_calories_bucket_seconds`、`distance_bucket_seconds`）。`health_get_daily(include: ["workouts"])` 返回的是紧凑运动摘要，带秒级心率的高频明细需通过 `health_get_timeseries(metrics: ["workouts"])` 读取。某天没有的序列不出现；除上述睡眠报告的历史规范化外，原始序列数值口径与落盘一致，怎么分析由调用方决定。注意体积：多指标 `resolution: "raw"` 返回体积较大（本机实测 5 天全量序列可达数百 KB），拉长窗口时优先使用默认 `resolution: "auto"`，读取原始点时配合 `metrics` 与窄时间窗 `from`/`to`。

`health_get_daily` 在 `include` 中传入 `"body_battery"` 时返回的 `body_battery` 是仿佳明身体电量的 **Body Battery v2** 储能估算（设计方案与精确数学规格见 [`docs/body-battery-v2-plan.md`](docs/body-battery-v2-plan.md) 与 [`docs/body-battery-v2-math-spec.md`](docs/body-battery-v2-math-spec.md)）：`level`（当前电量）、`as_of`（已计算到的数据时刻）、`initial`（第一晚入睡时的配置初值，`source: configured`，不是测量值）、`daily`（每天最高、最低、累计充电、累计耗电、缺测估算分钟数）、`events`（向后兼容保持 5 类：`sleep`、`activity`、`unworn`、`data_gap`、`high_stress`）、`curve`，以及两个只读诊断块——`nightly_factors`（展示窗口内各主夜的综合乘子 `multiplier`、`factors.{hrv,heart_rate,breath_rate,quality}`、原始 `observations`、`parasympathetic_saturation_guard` 与 `provisional`）和 `balance_diagnostics`（展示窗口 `window_days`、`avg_charged`、`avg_drained`、`avg_net`、`floor_days`、当前生效的 `adaptive_stress_threshold` 与 6 项 `baselines_ready` 状态）。时间通常显示到分钟，非整分钟的起止和终点保留秒及非零毫秒。`max_heart_rate_setting` 是配置最大心率，`observed_max_heart_rate` 是普通及运动心率中观测到的最高值，不自动代替配置值。

`estimated` 表示从历史起点至今包含估算区间；曲线每点的同名标记也是累计口径，恢复观测不会清除；`interval_estimated` 表示从上一绘图点到该点的区间是否包含估算。顶层 `estimation` 给出全历史估算的 `minutes`、`charged`、`drained`（不是置信区间，也不等于误差）。`contributions` 按互斥状态给出全历史分钟数和实际充耗电贡献，涵盖 `sleep_recovery`、`nap_recovery`、`rest_recovery`、`inferred_rest_recovery`、`activity`、`post_workout_recovery`、`stress`、`inferred_stress`、`unworn`、`unworn_extended`、`heart_rate_missing`、`heart_rate_unavailable`、`stress_unavailable`、`sync_gap`；事件可能相互重叠，不能再把事件变化相加，`estimation` 是估算贡献的子集，不能另外加到收支上。

`data_gap` 事件带 `reason`：`heart_rate_missing`（原始历史已取得但无有效心率）、`heart_rate_unavailable`（无可用心率且无缺测覆盖证据）、`stress_unavailable`（清醒非活动时心率可用，但原生压力过期且静息基线不足以推算）、`sync_gap`（连续静默满 `unworn_max_minutes` 且覆盖状态不是 `missing`）。`inferred_rest_recovery`、`inferred_stress` 与 `unworn_extended` 诚实计入 `estimation` / `daily[].estimated_minutes` / 曲线估算标记，但**不生成 `data_gap` 事件**（`unworn_extended` 在 `events` 中归入 `unworn`）；`high_stress` 事件严格仅由原生清醒 `stress` 触发（排除运动、运动后冷却、推算压力、睡眠与离腕）。

手环没有离腕模式，只能从数据推断：**无有效期内的普通/运动心率、无步数活动且无有效活动卡路里桶**即为静默。连续静默满 `unworn_min_minutes`（默认 60 分钟）且覆盖不为 `observed` 时判为 `unworn`，电量保持不变且不计估算；达到 `unworn_max_minutes`（默认 300 分钟）后按覆盖证据分流——若 `heart_rate_coverage` 为 `missing`（原始历史已同步证实长时间摘表），转为 `unworn_extended` 按温和速率 `extended_unworn_drain_per_minute`（默认 `0.008/min`，受低位阻尼保护）缓降；否则转为 `sync_gap` 按低强度耗电估算。重新出现心率、步数或活动卡路里即结束静默。

算法从有记录的第一晚主睡眠开始，**从不按天重置**，始终基于全历史递推（支持午夜检查点增量续算，数据或配置变动自动失效重算），`days` 只决定输出显示多少天。所有个人生理基线均采用**严格因果 28 天滚动窗口（Median + MAD）**，第 `d` 天仅使用严格早于 `d` 的历史日/夜：满 `baseline_min_days`（默认 10）个有效日/夜启用主夜 HRV/心率/呼吸乘子、静息心率基线与动态压力阈值；满 `inferred_baseline_min_days`（默认 5）启用推算压力的上下午静止心率/日间 HRV 基线与浅睡不安稳判据；未达门槛一律中性回退（`1.0` 或配置默认值）。主夜连续续睡链按 `continuationOf` 分组（不与同日独立白天小睡混淆），在进入首段睡眠时锁定整夜生理乘子。

区间按新读数、读数/桶过期、覆盖区间、睡眠阶段、运动区间、冷却终点、活动疲劳切分点、绘图点、当地 `14:00` 与**当地午夜**切分，只积分 `[起点, 终点)` 的实际时长，日期归属由当地午夜本身决定。每个区间按以下优先顺序取首条成立规则：

1. **离腕 / 断联**：静默达 `unworn_max_minutes` 且 `coverage !== "missing"` → `sync_gap`（低强度耗电）；静默达 `unworn_max_minutes` 且 `coverage === "missing"` → `unworn_extended`（默认 `0.008/min`）；静默达 `unworn_min_minutes` 且 `coverage !== "observed"` → `unworn`（保持不变）；
2. **主夜睡眠（`sleep_recovery`）**：主夜会话内非清醒阶段，基准充电 `sleep_charge_per_minute`（默认 `0.34`），乘阶段倍率（深睡 `1.25`、浅睡/REM/未分期 `1.0`）、浅睡不安稳折扣 `M_restless`（浅睡期心率高于睡眠均心率基线 `+8 bpm` 乘 `0.7`，深睡/REM 豁免）与整夜综合生理乘子 `M_night = max(0.25, M_hrv × M_hr × M_breath × M_quality)`：
   - `M_hrv`：按夜间 `ln(rMSSD)` 稳健 `z` 分下调（下限 `0.65`），含**副交感饱和保护**（`z ≤ -1.0` 且醒来日静息心率低于基线中位至少 1 SD/2 bpm 时保持 `1.0`）；
   - `M_hr`：当晚均心率超出睡眠均心率中位 `> 4 bpm` 起每高 1 bpm 扣 `0.03`（下限 `0.55`）；
   - `M_breath`：当晚平均呼吸率超出个人中位 `> 1 次/分` 起连续线性扣 `0.06/(次/分)`（下限 `0.75`）；
   - `M_quality`：按续睡链聚合睡眠效率与深睡+REM 占比（有分期且睡着 ≥ 60 分钟生效，摆幅 `±sleep_quality_swing` 默认 `0.15`，不读 `sleep_score` 防与时长重复计分）；
   夜醒（`awake_min`）转入下方清醒规则；
3. **独立白天小睡（`nap_recovery`）**：独立小睡会话（排除纯清醒会话与小睡内 `awake_min` 阶段）按 `nap_charge_multiplier × sleep_charge_per_minute`（默认 `0.5 × 0.34`）温和回血，不套用夜间生理乘子，单次小睡精确封顶 `nap_max_charge`（默认 `+12` 分）；小睡仅计入 `contributions`，不产生 `sleep` 事件，也不作为全历史起终点；
4. **心率选取与缺测**：优先有效期内的运动/恢复心率（默认 5 秒），否则选更新且有效的普通心率（默认 15 分钟）；高频末点过期不复活更早普通点。无有效心率时按低强度速率估算耗电（按覆盖区分 `heart_rate_missing` / `heart_rate_unavailable`）；
5. **双引擎活动耗电（`activity`）**：命中 `workouts` 区间、心率储备 `HRr > 0.30` 或活动能量速率 `≥ 1.2 kcal/min` 即判定活动。心率侧采用 Banister TRIMP（与 [`training-load.json`](training-load.json) 共用 `a = 0.64, b = 1.92`），代谢侧优先分钟级 `active_calories` 桶，历史无分时文件自动回退 `steps` 桶（兼容旧 5 分钟桶）+ `profile.json` 的 `weight_kg` 按 **Moore et al. 2021** 步频公式估算（无体重不猜）；**双引擎与低强度耗电取最大值，绝不叠加**，连续活动满 45 / 90 分钟乘以持续疲劳倍率 `1.15` / `1.30`；
6. **压力作废滞回与运动后冷却/恢复债（`post_workout_recovery`）**：仅当活动命中 `workouts`、连续达 `activity_void_stress_min_minutes`（默认 3 分钟）或峰值 `HRr ≥ 0.45` 时，退出活动才作废运动前旧压力（不误杀同拍新压力）并进入冷却期——常规 `10` 分钟，若单次连续活动内 Zone 3（`HRr ≥ 0.60`）累计 ≥ 15 分钟延长为 `45` 分钟恢复债，恒定耗电 `0.045/min`（期间不判缺测、不静息充电；进入主夜睡眠立即清除）；
7. **清醒压力与 HR/HRV 补缺**：开启 `adaptive_stress_threshold` 且满 10 天后，静息阈值 `T = clamp(28天清醒压力 P25 中位, 25, 38)`（否则取 `stress_threshold` 默认 30）。原生 `stress` 在 `stress_hold_minutes`（默认 30 分钟）内新鲜时直接使用（不与 HRV 重复计分）；缺失或过期时若满 5 天静息基线，按 `HEALTH_TZ` 当地 `14:00` 区分上下午静止心率合成心率压力分，并在 `hrv_hold_minutes`（默认 30 分钟）内有新鲜 HRV（90 分钟滑窗近 3 点中位数）时按 `inferred_hrv_share`（默认 `0.30`）融合，记为 `inferred_rest_recovery` / `inferred_stress`；基线不足才落入 `stress_unavailable`。有效压力分 `s` 经局部连续平滑映射（过渡半宽 `w = stress_transition_half_width`，默认 5，`q = clamp((s − T + w) / (2w), 0, 1)`）拆为恢复速率 `c` 与压力耗损速率 `d`。

充放电采用**三段对称解析闭式积分** `dL/dt = c × G(L) − d × H(L)`：
- 高位充电阻尼 `G(L) = f_c + (1 − f_c) × max(0, (S − L) / (S − M))`（`S = charge_saturation_target` 默认 95，`f_c = charge_saturation_floor` 默认 0）；
- 低位耗电缓降 `H(L) = f_d + (1 − f_d) × min(1, max(0, (L − M) / (K − M)))`（`K = drain_damping_knee` 默认 25，`f_d = drain_damping_floor` 默认 0.2）。
在 `[M, K]`、`[K, S]`、`[S, L_max]` 有效区段内均为一阶线性 ODE，跨 `K` / `S` 按穿越时刻精确分段解析求解，因此修改 `curve_interval_minutes` 或增加无关切分点均**严格网格无关**（仅存浮点尾差）。将 `charge_saturation_floor` 或 `drain_damping_floor` 设为 `1` 可分别关闭高位/低位阻尼。

读数有效期统一为 `[读数时间, 读数时间 + 保留时长)`，积分终点由最后心率、压力、睡眠结束或覆盖终点确定，不外推至服务器当前时钟。恢复心率可超过运动 `end_time` 并跨午夜，计算时按全历史时间排序。睡眠会话（含夜醒）使用**醒来日**最新一条手环静息心率，非睡眠区间使用当日最新值（当日无则沿用最近历史日）。需要计算心率储备但缺静息基线或 `max_heart_rate ≤ resting` 时，整段历史降级返回 `{"status":"uncomputable","reason":"missing_resting_heart_rate"|"invalid_heart_rate_range","date":…}`（顶层 `success` 仍为 `true`）。

所有高频调参旋钮集中在根目录 [`body-battery.json`](body-battery.json)（共 **53 键**，完整键表与标定依据见 [`docs/body-battery-v2-plan.md`](docs/body-battery-v2-plan.md#42-标定后的-body-batteryjson-推荐配置) 与 [`docs/body-battery-v2-math-spec.md`](docs/body-battery-v2-math-spec.md#61-参数归属奥卡姆剃刀分层与老配置兜底)），每次调用重新读取并立刻对全历史生效，无需重启。入口自动合并内置默认值兜底旧 V1 `body-battery.json`（避免 `NaN`），检测到废弃键 `activity_drain_per_reserve` 或缺失 V2 关键键时会打印告警提示升级。与 `training-load.json`（TRIMP 系数）、`heart-rate.json`（最大心率）、`sleep.json`（续睡规则）及 `profile.json`（体重 `weight_kg`）的变更同样自动触发缓存失效重算。默认参数基于 87 天真机离线回放标定，但**并非佳明官方算法**，初始电量与充放电速率仍属模型假设，分数不代表真实剩余能量百分比；`*_day_to_baseline` 只是佩戴天数进度，不作生理偏差加减分。

最大心率（默认 190）在 [`heart-rate.json`](heart-rate.json) 里，身体电量和训练负荷共用同一个值，
两个算法不各存一份；`body_battery` 输出的 `max_heart_rate_setting` 和 `training_load` 的
`metadata.parameters.max_heart_rate` 都来自这里。训练负荷的公式系数、时间常数与采样规则在
[`training-load.json`](training-load.json) 里（其中 `trimp_coefficient_a` / `trimp_coefficient_b` 同时供 Body Battery v2 活动 TRIMP 引擎复用），同样是每次调用重新读取。夜醒通知的时长阈值与等待时长在
[`wake-notify.json`](wake-notify.json) 里，同样每次调用重新读取。睡眠续睡与夜间心率曲线分桶在
[`sleep.json`](sleep.json) 里，日内自适应降采样阶梯在 [`intraday.json`](intraday.json) 里。六个参数文件在容器里都挂了只读卷，
改完不用重启、也不用重建镜像（升级至 Body Battery v2 时注意同步更新宿主机 53 键 [`body-battery.json`](body-battery.json) 等配置文件，并用 `docker compose up -d --build --force-recreate` 重建容器以避免单文件 `:ro` 挂载旧 inode 残留）。

`health_get_training_load` 返回训练负荷（位于返回体的 `training_load` 字段）：由已入库运动算出的每日负荷，
以及在该负荷上按指数时间常数递推的 CTL、ATL、TSB 和 7 天 Ramp Rate。参数为 `days`（1～62，默认 3）、
`method`（`trimp_average` 默认、`trimp_integrated`、`device_load`）、`activity`（按运动类型读取，默认全部运动）和
`detail`（`summary` 默认、`workouts` 附带单场明细）。`training_load` 返回结构分四块：

| 部分 | 内容 |
| --- | --- |
| `metadata` | 方法、单位、时区、公式与参数依据、静息心率取值规则、数据范围与同步完整状态 |
| `initialization` | 递推起始日期、初值及来源、已计算天数、是否假设用户此前没有训练 |
| `summary` / `daily` | 最新一天与窗口内每天的负荷、CTL、ATL、TSB、`balance_end_of_day`、`ramp_rate`、运动场数与缺失情况 |
| `activities` / `workouts` | 按运动类型拆分（仅全部运动时给出），以及按开始时间倒序的单场明细 |

三种口径**分开计算、分别维护指标，不跨方法补值、不混加单位**：

| 方法 | 输入 | 定位 |
| --- | --- | --- |
| `trimp_average` | 秒级运动时长 × 平均心率 | 默认主序列，适合历史摘要记录 |
| `trimp_integrated` | 运动期间的心率序列积分 | 保留强度变化，作为独立序列 |
| `device_load` | 设备上报的 `workout_load` | 展示设备口径，作为独立序列 |

两个 TRIMP 都用 `TRIMP = 时长(分钟) × HRr × a × e^(b × HRr)`，`HRr = (心率 − 静息心率) / (最大心率 − 静息心率)`，
系数 `a`、`b` 和模型来源写在 `training-load.json` 里，不按性别或年龄自动切换。积分法按每个读数的实际采样
间隔积分，读数只在自己之后 `hr_hold_seconds` 内有效；同一时刻的重复点取排序后最后一条；心率裁剪到运动
开始与结束之间，**结束后的恢复心率不产生负荷**。单场明细里的 `coverage` 给出所用时长、覆盖时间、未覆盖
时间和采样条数，可以自己判断积分依据有多厚。

递推用指数时间常数形式，时间常数、Ramp Rate 周期和初值都在 `training-load.json` 里，不写死在计算函数中：

```
CTL_d = CTL_{d-1} + (Load_d − CTL_{d-1})(1 − e^(−1/42))
ATL_d = ATL_{d-1} + (Load_d − ATL_{d-1})(1 − e^(−1/7))
TSB_d = CTL_{d-1} − ATL_{d-1}        当天训练前的状态
Balance_d = CTL_d − ATL_d            日末平衡
RampRate_d = CTL_d − CTL_{d−7}       不足七天为 null
```

**数据范围**：只描述已入库运动，`sync_completeness` 恒为 `unverified`。没有已入库运动的日期按已记录负荷
为 0 参与衰减，但不声称这一天确实休息；当天标记 `provisional`，随补传更新。某场运动缺少该口径需要的
输入时，单场 `load` 为 `null` 并给出 `reason`（`missing_average_heart_rate`、`missing_resting_heart_rate`、
`missing_duration_seconds`、`no_heart_rate_samples`、`no_heart_rate_coverage`、`unknown_workout_span`、
`unallocatable_span`、`missing_workout_load`、`invalid_heart_rate_range`），该天的 `load` 只作为已计算部分的
小计、`load_status` 为 `partial`，并且**该口径当天及之后的 CTL、ATL、TSB、Ramp Rate 保持 `null`**
（`metrics_status: blocked`，`blocked_since` 指明从哪天起）——完整日负荷无从确定时不跳过后继续输出貌似完整的
指标。不同口径互不影响：某一场缺心率序列只挡住积分法，设备负荷和平均法照常。

跨午夜时，积分法按心率所在的实际时间区间分日，平均法和设备负荷按运动墙钟区间的时间比例分日并在
`daily_split` 里标记 `allocation: proportional`（同一天内为 `exact`）；分日后的负荷之和等于该场运动的原值。
缺少能定出墙钟区间的信息时返回 `unallocatable_span`，不猜。

静息心率取运动开始日当天的一条，当日没有则沿用最近一个更早的日期，不用全天最低心率代替；早于全部
历史记录的日期没有可用基线，对应的两种 TRIMP 标记为不可计算。

从本地最早运动日期起、以配置中明确声明的零初值递推，始终基于全历史计算（数据或配置变动自动失效重算），所以补传、同开始时间的修正
和改配置都自然生效；`days` 只决定返回多少天，不改变同一天的结果。`activities` 里每个
运动类型的序列从该类型自己的首场运动起算，是它独立的 CTL/ATL，不是全身负荷的一部分。全历史没有已入库
运动时返回 `null`。

这个模型是从现有记录建立的：`initialization.assumes_no_prior_training` 恒为 `false`，零初值不代表用户
此前没有训练，也不声称 42 天后初值的影响完全消失，`days_computed` 说明递推跑了多少天。

经期配置使用上传门锁调用 `POST /cycle`，请求体包含 `enabled`、`last_start`、
`cycle_length_days`、`cycle_period_days`，以及可选的 `last_confirmed`。关闭时发送 `{ "enabled": false }`，
服务会删除独立的 `cycle.json`，不会写入每日健康记录。

个人资料（身高、体重、年龄、性别、生日）没有单独的端点：App 把它捎在 `POST /api/health` 的日
body 里，服务端收到后提到独立的 `profile.json`，读取时挂在结果顶层。App 只发填过的字段，
没填的键不出现。

MCP 入口 `https://你的域名/mcp`（Streamable HTTP，支持 `POST` / `GET` SSE / `DELETE`）。若设了读取 token，客户端请求头需加 `Authorization: Bearer <读取token>`。

### MCP Resources 与 Prompts

除工具外，服务端通过 `registerResource` 与 `registerPrompt` 提供只读上下文资源和常用分析工作流模板：

| Resource URI | MIME Type | 说明 |
| --- | --- | --- |
| `health://profile` | `application/json` | 用户体征档案（未上传时为 `null`） |
| `health://status/latest` | `application/json` | 最新紧凑状态快照（等价于 `health_get_status` 默认视图） |
| `health://semantics` | `text/markdown` | 数据口径与反幻觉规则说明 |
| `health://day/{date}` | `application/json` | 单日结构化摘要模板（`YYYY-MM-DD`，支持列表与日期补全） |

| Prompt | 可选参数 | 编排工作流 |
| --- | --- | --- |
| `morning_briefing` | 无 | `health_get_status` + `health_get_sleep(days: 3)` + `health_get_daily(days: 3)`，输出恢复评估与今日建议 |
| `weekly_training_report` | `activity?` | `health_get_training_load(days: 28, detail: "workouts")` + `health_get_daily(days: 7)`，分析负荷趋势与过度训练风险 |
| `sleep_deep_dive` | `date?` | 先查 `health_get_sleep(detail: "curve")`（指定日期时先读 `health://day/{date}`），再对异常时段用 `health_get_timeseries` 下钻 1 分钟明细 |

### health_wait_for_wake

`health_wait_for_wake` 用来等**夜醒**：同一夜里先有睡眠、中间一段清醒、之后还有睡眠，清醒时长达到
[`wake-notify.json`](wake-notify.json) 里的 `min_awake_minutes`（默认 5 分钟）。天亮那次收尾的醒来是起床，
不算；小睡也不算。事件在手机把睡眠数据传上来时入库——后台按小时、每次解锁屏幕也同步一次——所以
半夜醒来通常几秒到一小时内到达。请求一直挂到事件到达或超时，于是「拉取」在客户端看来就是「推送」，
不需要客户端强依赖服务端主动推送通道。

参数只有两个：`since`（整数游标，可选）和 `timeout_seconds`（可选，默认 `default_wait_seconds`）。
不传 `since` 表示只等这次调用之后新收到的事件；把上次返回的 `next_since` 传回来，就能取到断开期间
积累的事件。同一夜重传不会重复，同一次上传里的多条也不会漏。返回 `timed_out`、`events` 和 `next_since`，
事件带 `night`（属于哪一夜）、`start`/`end`（那段清醒的起止，ISO）、`awake_minutes`、`received_at`。

同一夜每次同步都会整段重传，服务端按事件自身的起止去重，只认第一次见到的时间；被修正掉的那条
（这一夜重传后已经没有它）会随之消失。事件存在 `<HEALTH_DATA_DIR>/wake-events.json`，服务重启和客户端
断开都不影响。阈值在读取时生效，所以改完立刻对全部历史有效；`poll_interval_seconds` 是等待时的轮询间隔。

## 数据

通过 `POST /api/health` 上传并按天落盘为 `<HEALTH_DATA_DIR>/YYYY-MM-DD.json`。新 App 上传一分钟分桶的 `steps`、`active_calories`、`distance` 并附带对应的 `*_bucket_seconds: 60`（`steps_bucket_seconds`、`active_calories_bucket_seconds`、`distance_bucket_seconds`），表示该日从当地零点到当前已取得数据的整日快照；收到时先清空再重建当天 `samples` 序列、记录 `bucket_seconds` 并求和更新 `total`（`active_calories` 与 `distance` 按 `round1` 汇总并删除 `avg`），空数组 `[]` 清零，不会把旧桶与新 60s 桶重复累计。没有粒度标记的旧步数客户端仍按时间戳合并（同一设备升级后不要交替发送未标粒度的旧桶）。`active_calories` 与 `distance` **双形态兼容**：未附带 `*_bucket_seconds` 的分时数组按时间戳合并（空数组 `[]` 不破坏既有纯 `{ total }` 记录）；旧客户端上传的 `{ total }` 对象、无时间戳旧卡路里数组 `[{ calories }]` 及单条事件 `type: "calories"` / `"active_calories"` 继续按原总量口径写入，历史日文件零迁移。普通心率、血氧、压力、HRV、体温、静息心率按时间戳去重。睡眠 session 按时间跨度重叠判断同一晚并保留更完整版本，同一起止和时长的补传更新阶段。睡眠统计按 `fall_asleep_time` 整条替换，后到的报告会替换同一入睡时刻的旧版本，即使醒来 `timestamp` 被改早或改晚；`timestamp` 仍承担醒来日归档和排序。缺入睡时刻的旧客户端继续按 `timestamp` 替换。历史重复报告没有逐条上传时间，读取时保留原数组中同一入睡时刻最后的一份。情绪、睡眠呼吸暂停、运动记录按时间戳整条替换（运动记录同步保留无氧训练效果 `anaerobic_training_effect` 及带单位速度字段如 `avg_speed_meters_second` / `max_speed_meters_second`）。个人资料单独存成 `profile.json`，夜醒事件单独存成 `wake-events.json`（同一夜重传不重复，被修正掉的那条随之消失）；两者内容没变就不重写。

`workouts[].heart_rate` 为 `[{"timestamp":"ISO 时间","value":心率}]`，运动及恢复点合并、相同时间去重，
保留原始秒级时间；`end_time` 仍为实际运动结束时间，不限制恢复点范围。缺少该数组的历史运动继续使用普通心率。
`heart_rate_coverage` 是按当地日切分的半开区间数组：
`[{"timestamp":"开始时间","end_time":"结束时间","status":"observed 或 missing"}]`。
`observed` 仅表示该原始活动历史区间报告了有效心率，`missing` 表示历史已取得但无有效心率；没有区间是未知，
本身不等于离腕（离腕由心率、步数与活动卡路里证据推断，见上文）。收到该数组时替换整日覆盖快照（空数组清空，
未提供字段则保留旧值），避免重分段产生残留。
这些快照表示手机当前已有记录，不保证手环所有通道已同步完整；本次不改变手机同步调度、上传频率或通知功能。

## 许可

MIT（本服务端为独立代码）。手机端 Gadgetbridge fork 是 AGPLv3、单独的仓库。

---

完整端到端图文教程（含手机端安装、连手环、接入 AI）：
<https://github.com/xiaoyou5602/band-health-sync/blob/master/docs/GUIDE.md>
