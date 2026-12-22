# Huawei Band 11 × `health-mcp` 身体电量（Body Battery v2）定稿落地方案

> **状态**：方案已定稿、完成 **Step 0（87 天真机离线回放标定）**，并已通过两仓源码、数学边界、本地构建工具链、真机 ADB 与现网 Docker 拓扑独立复审及修订合入，可直接按本蓝图分阶段实施。
> **精确数学规格**：全部公式、统计原语、边界保护与网格无关切分点详见配套文档 [body-battery-v2-math-spec.md](body-battery-v2-math-spec.md)（本文聚焦范围决策、实测标定、两仓改造清单与分阶段发布顺序）。
> **实机标定数据集**：手机 栩健康 `Gadgetbridge.db` 2026-09-25 ～ 2026-12-21（共 **87 天**、**70 个完整睡眠夜**、**64 晚手环自带基线**、**55 场运动 / 16,388 条运动心率**、**3,503 条 rMSSD HRV**、**5,458 条压力**、**18,187 条分钟级活动卡路里**）。
> **开源参考底座**：`Hale-MTU/health-calculations`、`madebysan/battery`、`CorentinVernet/BodyBattery`、`WilliamWang1721/Health-Connect`、`nekodas-neko/TrainingAi_Open`、`majcheradam/whoop-formulas`、`Deekshith-Dade/fettle`（详见 [body-battery-research.md](body-battery-research.md)）。

---

## 一、已确认范围与边界决策

| 决策项 | 定稿结论 |
| --- | --- |
| **Step 0 离线回放标定** | **已完成**（基于 87 天真机全量数据，已验证参数、修正 2 个实测暴露的模型缺陷，并跑通 $10^{-13}$ 级网格无关校验） |
| **两仓同步推进** | **同步实施**：`band-health-sync`（补传分钟级 `active_calories`/`distance` + 运动 3 字段）与 `health-mcp`（存储/时序兼容 + Body Battery v2）联动落地 |
| **`HUAWEI Band HR-A9A` 心率广播身份** | **永久不纳入 `health-mcp` 上传范围，并做代码级硬拦截**：仅服务本地「运动陪伴」功能，运动最终数据由主设备 `HUAWEI Band 11-A9A` 同步入库。在 `band-health-sync` 侧显式排除 `DeviceType.GENERIC_HEART_RATE` / `GenericHeartRateCoordinator`（设备多选列表隐藏 + Worker 拒绝上传 + `ExerciseSession.finishSamples` 停用运动结束自动触发），彻底杜绝误选后发出 `[]` 空日快照清零主设备当日步数/卡路里/距离的风险 |
| **历史 87 天分时数据回填策略** | **App 内重置上传位置补回近 31 天**：新版 APK 安装验收后在设置页重置上传位置，自动按本地日拆分为 31–32 次串行 `POST /api/health` 补传近 31 天（受 `selfHostedHealthMaxWindowSeconds = 2678400` 封顶，已完整覆盖 28 天因果基线窗；实测单日包体 ~100 KB–693 KB、极端理论满载 ~1.10 MB，远低于 Express 默认 `16mb` 限制）；更早日期继续走旧日文件步数+体重自动回退，不做额外离线库导入 |
| **现网部署形态** | **远端宿主机 Docker Compose 部署**（Cloudflare Edge → `cloudflared` → `127.0.0.1:47831`），6 个根目录 JSON 单文件 `:ro` bind mount；本机仓库补充显式 `HEALTH_MCP_HOST: 0.0.0.0` 防御，上线前在宿主机快检挂载与反代链路 |
| **事件与估算口径（向后兼容）** | **`events` 类型集合保持不变**（`sleep` / `activity` / `unworn` / `data_gap` / `high_stress`），解耦 `isEstimated` 与 `gapReason`：`inferred_*` 与 `unworn_extended` 均诚实计入 `estimation` / `daily[].estimated_minutes` / `curve[].estimated` 但**不产生 `data_gap` 事件**（其中 `unworn_extended` 归入 `unworn` 事件）；`high_stress` 仅由原生清醒 `stress` 触发（排除 `activity`/`post_workout_recovery`/`inferred_stress`/睡眠/离腕）；`nap_recovery` 与 `post_workout_recovery` 仅体现在 `contributions` |
| **参数分层与架构红线（不变）** | 高频调参旋钮集中于根目录 JSON（共 53 键，改完即刻全史生效，且 `training-load.json` 原文与 `data/profile.json` 序列化内容同步纳入缓存失效；入口合并 `DEFAULT_BODY_BATTERY_PARAMS` 兜底旧配置并对 V1 废弃键告警）；结构性算法常数集中声明为只读常量（详见 [body-battery-v2-math-spec.md](body-battery-v2-math-spec.md#六参数归属表午夜检查点序列化与返回体诊断-schema)）；严格跨日因果基线；解析闭式积分（100% 网格无关）；流式读取 + 午夜检查点缓存；向后兼容旧日文件与 `uncomputable` 降级 |

---

## 二、Step 0 实机 87 天回放结果（V1 现网 vs V2 标定版）

### 2.1 实机回放额外发现并修复的两个重大隐患

在跑通 87 天真机回放后，发现两个仅看 5 天仓库样本完全看不出来的问题，均已纳入定稿方案：

1. **真实急性病期（`2026-11-11` ～ `2026-11-13`）暴露仅靠 HRV/呼吸率不够，必须加入“夜间心率偏高乘子 $M_{\text{sleep\_hr}}$”**
   - 实测这 3 晚夜间均心率飙升至 **82 / 90 / 82 bpm**（个人中位 54 bpm）、HRV 暴跌至 **25 / 21 / 22 ms**（个人中位 77 ms）、呼吸率升至 **18 / 21 / 20 次/分**（中位 15）。
   - V1 依然把这 3 个早上分别充到 **73 / 79 / 80**；加入 $M_{\text{sleep\_hr}}$ 后，V2 将这 3 个早上精准压在 **31 / 33 / 30**，且 `11-15` 康复夜（HRV 回升 108、HR 回到 50）立刻恢复到 **85**。
2. **现行 V1 把居家长时间摘表误判为 `sync_gap`，87 天里扣掉 `-882` 幻觉电量**
   - V1 的 51 次 `sync_gap`（28,637 分钟、扣 `-882` 分，超过全部运动耗电 `530` 分！）绝大多数发生在 **17:00 ～ 次日 02:00**。反查数据库证实：手环**已完整同步每分钟记录**且明确标为 `coverage=missing / steps=0 / cal=0`（100% 确证是居家摘表，并非断联）。
   - V2 修正判定：仅在 `coverage !== "missing"` 且静默超 300 分钟时记为 `sync_gap`；对已确证 `coverage === "missing"` 且超 300 分钟的居家摘表拆为 `unworn_extended`，按极温和耗损 `0.008 分/分`（约 `0.48 分/小时`，且受低位阻尼保护）过渡——既不永久冻结数日，也消除居家摘表 8 小时就被扣 34 分砸底的假崩溃。

### 2.2 全历史 87 天宏观指标对比

| 指标（87 天连续积分） | V1（现网） | V2 标定版（推荐） | 改善说明 |
| --- | ---: | ---: | --- |
| 日峰值均值（最低 ～ 最高） | 69.0（5 ～ 87） | **67.1（5 ～ 90）** | 量程张开到 90，不触顶死锁 |
| 日谷值均值 | 17.7 | **26.5** | 低位区分度大幅改善 |
| 砸底贴 5 天数（`min ≤ 6`） | **34 / 87 天（39%）** | **14 / 87 天（16%）** | 减少 59%（剩余基本是 11 月急性病期与 12 月连续多日未戴） |
| 长期收支平衡（日均充 / 耗 / 净） | 47.4 / 47.0 / +0.39 | **38.2 / 37.9 / +0.35** | 87 天稳定收敛，无系统漂移 |
| 睡眠时长梯度（`<4.5h` / `4.5–7h` / `>7h` 峰值） | 74.8 / 82.2 / 85.3（差 **10.5**） | **66.4 / 75.9 / 82.9（差 16.5）** | 短/中/长夜区分度提升 **57%** |
| 急性病期三晚晨起峰值（`11-11/12/13`） | **73 / 79 / 80** | **31 / 33 / 30** | 真正反映高心率+低 HRV+高呼吸的恢复受阻 |
| `stress_unavailable` 缺测时长 | **8,121 分钟（5.6 天）** | **134 分钟** | 减少 **98.4%** |
| 活动耗电贡献（`activity` + `post_workout`） | 530 分 | **844 + 164 = 1,008 分** | 力量训练与步行不再被严重低估 |
| 白天休息回血（`rest` + `inferred_rest` + `nap`） | +68 分（0.8/天） | **+184 + 69 + 44 = +297 分（3.4/天）** | 放松与午睡真正产生可感知回血 |
| 网格无关精度（`curve_interval` 1m vs 15m vs 60m） | 闭式一致 | **末值差 $6.4\times 10^{-13}$ / $2.1\times 10^{-14}$** | 严格机器精度网格无关 |

### 2.3 典型对照日实测表现（V1 → V2）

| 日期 | 场景特征 | V1（最高 / 最低 / 充 / 耗） | V2（最高 / 最低 / 充 / 耗） | 关键生理乘子 $M_{\text{night}}$ |
| --- | --- | --- | --- | --- |
| `2026-11-11` | 病期第 1 晚（3.5h，HRV 25，HR 82，呼吸 18） | 73 / 5 / +46 / -78 | **31 / 5 / +19 / -31** | `0.307`（HRV 0.65 × HR 0.55 × 呼吸 0.88） |
| `2026-11-12` | 病期峰值（5.3h，HRV 21，HR 90，呼吸 21） | 79 / 5 / +103 / -74 | **33 / 5 / +43 / -38** | `0.285`（HRV 0.65 × HR 0.55 × 呼吸 0.75） |
| `2026-11-13` | 病期第 3 晚（5.7h，HRV 22，HR 82，呼吸 20） | 80 / 5 / +47 / -76 | **30 / 5 / +25 / -31** | `0.264` |
| `2026-11-15` | 康复夜（6.3h，HRV **108**，HR **50**） | 84 / 35 / +50 / -51 | **85 / 52 / +35 / -35** | `0.968` |
| `2026-11-25` | 睡久但恢复一般（7.7h，HRV 58，HR 60） | 86 / 14 / +56 / -81 | **76 / 6 / +46 / -79** | `0.641`（准确拉开“长睡低质”） |
| `2026-12-15` | 大训练日（7.0h 正常睡 + 力量+步行 979 kcal） | 86 / 11 / +48 / -82 | **85 / 10 / +45 / -83** | `0.951`（满血到力竭，低位缓降不贴底） |
| `2026-12-17` | 短睡 + 高活动（4.5h 睡 + 664 kcal） | 79 / 17 / +67 / -74 | **72 / 11 / +71 / -72** | `1.007`（短夜峰值压低 7 分） |

---

## 三、Stage 1 实施蓝图：数据链路同步升级

### 3.1 `band-health-sync` 改动清单

| 文件 | 具体改动 |
| --- | --- |
| `gradle.properties` & `app/build.gradle` | 新增 `selfHostedHealthActiveCaloriesBucketSeconds=60`、`selfHostedHealthDistanceBucketSeconds=60` 并注入 `BuildConfig` |
| `app/src/main/java/.../util/selfhostedhealth/SelfHostedHealthPayload.kt` | 将 `active_calories` 与 `distance` 从日汇总 `{ total }` 改为按本地日 60 秒分桶求和的数组 `[{ timestamp, value }]`（仅发 `> 0` 桶；为 `bucketSeries` 补充 `Double` 重载：**`active_calories` 固定保留 3 位小数**以无损保留真机 1,079 条 `1..4 cal` 读数并消除浮点尾差，**`distance` 固定保留 2 位小数**）；当 `date in sampleDates` 时附带 `active_calories_bucket_seconds: 60` / `distance_bucket_seconds: 60`（空日发 `[]` 做整日快照替换，与 `steps` 完全同构；仅 `extras` 有数据而 `samples` 为空时不发 `*_bucket_seconds`） |
| `app/src/main/java/.../util/selfhostedhealth/SelfHostedHealthWorkout.kt` | `WORKOUT_AGGREGATES` 补充 `"anaerobic_training_effect" to ActivitySummaryEntries.TRAINING_EFFECT_ANAEROBIC`；`UNIT_NAMED_AGGREGATES` 补充 `"avg_speed" to ActivitySummaryEntries.SPEED_AVG`、`"max_speed" to ActivitySummaryEntries.SPEED_MAX`（实测华为骑行等运动输出的 JSON 键名为 **`avg_speed_meters_second`** / **`max_speed_meters_second`**） |
| `SelfHostedHealthPreferencesActivity.kt`、`SelfHostedHealthSyncWorker.kt` & `ExerciseSession.kt` | 新增统一判断 `isDeviceSupported(device)` 排除 **`DeviceType.GENERIC_HEART_RATE`**（注意枚举名并非 `GENERIC_HR`）/ `GenericHeartRateCoordinator`：① 设置页 `setupDeviceSelection` 过滤隐藏心率广播设备；② `selectedDevices` 与 `isUploadConfiguredForDevice(deviceAddress: String)`（内部通过 `deviceManager.getDeviceByAddress(deviceAddress)` 反查设备）硬拒绝上传；③ 在 `ExerciseSession.finishSamples` 中移除 `SelfHostedHealthSyncWorker.enqueueUpload` 调用（**不影响**本地运动陪伴与 `GB.signalActivityDataFinish`） |
| `SelfHostedHealthLog.kt` | **无需改业务代码**（`countRecords` 已按 `JSONArray`/`JSONObject` 动态统计），仅在 `SelfHostedHealthLogTest.java` 补充数组形态回归用例 |
| 单测、文档与构建实机 | 更新 **`SelfHostedHealthPayloadTest`**、**`SelfHostedHealthWorkoutTest`**、**`SelfHostedHealthExtrasTest.kt`**（原断言 `getJSONObject("active_calories"/"distance")` 需迁至 `JSONArray`）、**`SelfHostedHealthLogTest.java`**、**`GenericHeartRateCoachingTest.java`**（调整 `verifyUploads` 等广播设备不触发自托管上传的断言）及 `docs/PATCHES.md`（顺手修正步数 5 分钟桶过时描述）；用 `bash ./gradlew` 跑单测并构建 `assembleMainlineDebug`；**ADB 安装与避坑**：WSL2 `mirrored` 下切勿混用 `/usr/bin/adb`（34.0.4），全程显式执行 `/mnt/c/Users/xdd/AppData/Local/Android/Sdk/platform-tools/adb.exe -s 1c0ad122 install -r <apk> < /dev/null`（防 stdin 挂起与 5037 冲突，三方签名 `b8108ae3` 已核实一致），安装时保持小米 12X **解锁亮屏**响应 HyperOS 确认框；单日 App 日志超过 64KB 会截断尾部字段，实机验收以**服务端落盘日 JSON** 与 App 日志 `http_code = 200` 为准；提交时勿 `git add -A`（工作区含未跟踪的 `selfhosted-health-sync.xml` 与 `voice/*.mp3:Zone.Identifier`） |

### 3.2 `health-mcp` 存储、查询与部署改动清单

| 文件 | 具体改动 |
| --- | --- |
| [lib/storage.js](../lib/storage.js#L258-L273) | `active_calories` 与 `distance` 升级为双形态兼容写入（镜像 `steps`）：收到数组时先以 **`arr.length > 0 && arr.some(e => e.calories !== undefined && !(e.timestamp || e.ts || e.time))`** 精确识别旧无时间戳格式 `[{ calories }]`（**严禁**用 `arr.some(e => e.timestamp)`，避免新客户端发的空数组 `[]` 被错判丢失 `samples`/`bucket_seconds`）；新格式分支中若附带 `*_bucket_seconds` 则先清空重建 `samples: []` 并记录 `bucket_seconds`，若未附带 `*_bucket_seconds` 且收到空数组 `[]` 则不破坏既有纯 `{ total }` 记录；写入后计算 `total = round1(sum)` 并删除 `avg`；完整保留旧 `{ total }` 对象及 `type === "calories"/"active_calories"` 向后兼容。**历史 9–12 月日文件零迁移、完全兼容** |
| [lib/timeseries.js](../lib/timeseries.js) & [lib/mcp.js](../lib/mcp.js) | 将 `active_calories`、`distance` 加入 `SERIES_KEYS` 与 `INTRADAY_NUMERIC_KEYS`（不放进 `intraday.json` 的默认 6 项）；降采样聚合口径为按桶求和——**`active_calories` 用 `round3(bucket.sum)`**（保留 `1..4 cal` = `0.001..0.004 kcal` 桶不经 `round1` 归零），**`distance` 用 `round1(bucket.sum)`**（不可沿用 `steps` 的 `Math.round`）；`raw` 模式同步透出 `active_calories_bucket_seconds` / `distance_bucket_seconds`；更新 [lib/mcp.js](../lib/mcp.js) 工具描述文案 |
| [lib/queries.js](../lib/queries.js#L52-L63) | **必改白名单**：`WORKOUT_AGGREGATES` 增加 `"anaerobic_training_effect"`，`WORKOUT_UNIT_NAMED` 增加 `"avg_speed_"`、`"max_speed_"`（覆盖 `avg_speed_meters_second` / `max_speed_meters_second`）；确认 `health_get_status` / `health_get_daily` 读取 `active_calories.total` / `distance.total` 无变化 |
| [docker-compose.yml](../docker-compose.yml) | 在 `environment:` 显式补齐 `HEALTH_MCP_HOST: 0.0.0.0`，防止宿主机 `.env` 未来套用 `.env.example`（`127.0.0.1`）覆盖 `Dockerfile` 默认值导致容器端口映射不通 |

---

## 四、Stage 2 实施蓝图：Body Battery v2 引擎（`health-mcp`）

### 4.1 核心公式汇总（精确定义见 [body-battery-v2-math-spec.md](body-battery-v2-math-spec.md)）

1. **严格因果 28 天滚动基线（Median + MAD）**
   - 第 $d$ 天仅用日期 $< d$ 的过去 28 天窗口，主夜/动态压力满 10 有效日生效、推算压力静息基线满 5 有效日生效，不足则中性回退（1.0 或配置默认值）；
   - 包括：`nightLnHrv`、`nightHr`、`nightBreath`、`rhr`、`awakeStressP25`、`stillAm`（08–14h）、`stillPm`（14–23h）、`dayHrv`；
   - **网格无关、续睡链分组与跨午夜硬约束**：日间样本只在原始读数到达的精确时刻（`ts === t`）且满足静坐前提时写入当日累计器；午夜 `dayAcc → hist.days` 结算在 `t === midnightMs` **无条件执行**（不依赖 `onCheckpoint`）；读日文件 `sleep_stats` 直接调用 [lib/sleep.js](../lib/sleep.js) 的 `latestSleepStats(record)`（内置 `normalizeSleepStats` 清洗历史 `0` 占位与续睡空报告）；同醒来日**仅按 `continuationOf` 连续续睡链分组**（绝不把同日白天带分期午睡与主夜合并），并在进入首段睡眠时一次锁定整夜 $M_{\text{night}}$ 及预计算 `obs`。

2. **夜间睡眠充电**
   $$c_{\text{sleep}}(t) = c_0 \cdot M_{\text{stage}}(t) \cdot M_{\text{restless}}(t) \cdot \max\!\left(M_{\min},\ M_{\text{hrv}} \cdot M_{\text{hr}} \cdot M_{\text{breath}} \cdot M_{\text{quality}}\right)$$
   - **$M_{\text{hrv}}$**：对 $\ln(\text{rMSSD})$ 算稳健 $z$ 分（$\sigma_{\min}=0.10$）；若 $z \le -1.0$ 且醒来日 `rhrToday` $\le \text{rhrMed} - \max(\text{rhrSD}, 2)$ 触发**副交感饱和保护**保持 `1.0`；否则 $z \ge -0.5$ 为 `1.0`，$z \in (-2.5, -0.5)$ 线性降至 `0.65`；
   - **$M_{\text{hr}}$**：当晚均心率超个人 28 晚睡眠均心率中位 $> 4\text{ bpm}$ 后，每高 1 bpm 扣 `0.03`，封底 `0.55`；
   - **$M_{\text{breath}}$**：当晚均呼吸率超个人中位 $\Delta > 1.0\text{ br/min}$ 起连续按 `1 - 0.06 × (Δ - 1)` 扣减，封底 `0.75`（已修正原 $\Delta \ge 2$ 处的 6% 阶跃，对 $\Delta \ge 2$ 病期夜数值保持一致）；
   - **$M_{\text{quality}} \in [0.85, 1.11175] \subset [0.85, 1.15]$**：按连续续睡链聚合，仅在有深睡/REM 分期且睡着 $\ge 60\text{ min}$ 时生效，由连续睡眠效率（中心 0.93，权 0.55）与深睡+REM 占比（中心 0.42、上限 0.55，权 0.45）合成，**不读取 `sleep_score` 防止与时长双重计分**；
   - **$M_{\text{restless}}(t)$**：浅睡期且当前心率 $> \text{baseline.sleepHr} + 8\text{ bpm}$ 时乘 `0.7`（深睡/REM 豁免）；
   - **独立白天小睡（`nap_recovery`）**：严格排除纯清醒小睡与小睡内 `awake_min` 阶段；速率 `0.5 × c_0`，无夜间质量惩罚，单次小睡封顶 `+12` 分（单调截断精确封顶，达到上限后剩余小睡时长保持 0 净变化）。

3. **活动耗电、防抖与冷却/恢复债**
   - **双引擎取最大（绝不相加）**：
     - 心率 Banister TRIMP（复用 [training-load.json](../training-load.json) 的 $a=0.64, b=1.92$）：$d_{\text{trimp}} = k_{\text{trimp}} \cdot \text{HRr} \cdot a e^{b\cdot\text{HRr}}$（$\text{HRr} > 0.30$）
     - 活动能量耗电：优先用分钟级 `active_calories` 桶（通用按 `value * 60000 / calBucketMs` 折算，默认 60s；门槛 $\ge 1.2\text{ kcal/min}$ 过滤静坐微动噪声），$d_{\text{kcal}} = k_{\text{kcal}} \cdot (\text{kcal/min})$；老日文件无分时卡路里时自动回退至 `steps` 桶（**桶长取 `steps.bucket_seconds ?? 300`**，兼容早期无 `bucket_seconds` 的 5 分钟桶，按 `steps * 60 / stepBucketSec` 折算步频）+ `data/profile.json` 的 `weight_kg`（Moore 2021 Table 2 公式，`netMET > 0` 且满足 $\ge 1.2\text{ kcal/min}$ 触发），无体重不猜；
     - 持续疲劳倍率：**全链路使用整型毫秒 `activeRunMs`**（杜绝 5 秒运动心率浮点分钟累加至 90m 时 `next === t` 死循环），连续活动 $\ge 45$ min 乘 `1.15`、$\ge 90$ min 乘 `1.30`（整型精确切分点纳入 `next`）。
   - **压力作废滞回 & 全路径退出转移**：仅在命中 `workouts`（缺 `end_time` 回退 `start + duration_seconds*1000` 并合并重叠区间）、连续活动 $\ge 3$ 分钟或峰值 $\text{HRr} \ge 0.45$ 时按全路径退出转移表作废旧压力（`lastStress[0] < t`，不误杀 `ts === t` 新压力）并触发冷却期 `post_workout_recovery`（常规 10 分钟，若单次连续活动内 Zone 3 $\text{HRr} \ge 0.60$ 累计整型毫秒 `activeHighIntensityMs >= 15 * 60000` 则延长为 45 分钟恢复债，速率 `0.045/min`，期间不判缺测、不静息充电；进入主夜睡眠立即清除 `cooldownUntil = 0` 与全部 `active*`）。

4. **白天压力基线化 + 缺测时 `HR/HRV` 合成推算**
   - 满 10 天后，动态静息阈值 $T = \text{clamp}(\text{baseline.awakeStressP25},\ 25,\ 38)$；原生 `stress` 新鲜时直接用原生 `stress`（不与 HRV 双重计分）；
   - 原生 `stress` 缺失/过期但心率新鲜且基线就绪（满 5 天）时，按 `HEALTH_TZ` 当地 14:00（使用 `LOCAL_HOUR_FORMAT` 每日二分抗 DST）区分上下午静止心率合成 $s_{\text{hr}}$（见 [body-battery-v2-math-spec.md](body-battery-v2-math-spec.md#42-原生压力优先缺测时用-hr--hrv-合成-s_eff)），若 30 分钟内有新鲜 `hrv.samples`（提取层已过滤 `value > 0` 并同毫秒去重，90 分钟滑窗最近 3 点中位数）则以固定权重 `0.30` 融合 $s_{\text{hrv}} = \text{clamp}(T - 50\log_2(\text{med}_3/\text{dayHRV}), 0, 100)$，记为 `inferred_stress` / `inferred_rest_recovery`；**诚实计入 `estimated` / `daily[].estimated_minutes` 但不记 `data_gap` 事件**；`high_stress` 事件严格限定仅由原生清醒 `state === "stress"` 触发。

5. **对称三段解析闭式积分（高饱和 $S=95$ + 低缓降 $K=25$）**
   - 优先保 $S$：`S = clamp(target, M, L_max)`、`K = clamp(knee, M, S)`；**仅构建宽度严格 `hi > lo` 的有效区段**（自动消除 $K=M$ / $S=M$ / $K=S$ / $S=L_{\max}$ 全部退化异常），由全局连续函数 `dirRate = c·G(L) - d·H(L)` 统一定向并选段（保证目标边界 $B \ne L$）；
   - 穿越时刻采用浮点双守卫 **`r_B · r_0 > 0 && a(B - L)/r_0 > -1`**（100% 杜绝 float64 贴平衡点 `log1p` 产 `NaN`），区间内以 `expm1` 推进，**完全保持网格无关**；
   - 清醒恢复/压力状态归类使用 `d === 0 ? c > 0 : (c·G(L) - d·H(L) > 0)`（杜绝满电纯放松被误归 `stress`）；令 `drain_damping_floor = 1.0` 即关闭低位阻尼，与 `charge_saturation_floor = 1.0` 风格一致。

6. **离腕与断联区分**
   - `coverage.status === "missing"` 且静默超过 `unworn_max_minutes`（300m）→ `unworn_extended`（温和耗损 `0.008/min`；**计入 `estimated` / `daily[].estimated_minutes`，在 `events` 中继续归入 `unworn`，不记 `data_gap`**）；
   - `coverage.status !== "missing"` 且静默超过 300m → `sync_gap`（`0.05/min`，记 `data_gap` 与 `estimated`）。

---

### 4.2 标定后的 [body-battery.json](../body-battery.json) 推荐配置

```json
{
  "initial_level": 25,
  "min_level": 5,
  "max_level": 100,
  "stress_threshold": 30,
  "stress_transition_half_width": 5,
  "adaptive_stress_threshold": true,
  "sleep_charge_per_minute": 0.34,
  "charge_saturation_target": 95,
  "charge_saturation_floor": 0,
  "drain_damping_knee": 25,
  "drain_damping_floor": 0.2,
  "deep_sleep_charge_multiplier": 1.25,
  "light_sleep_charge_multiplier": 1.0,
  "rem_sleep_charge_multiplier": 1.0,
  "sleep_hrv_min_multiplier": 0.65,
  "sleep_hr_penalty_start_bpm": 4,
  "sleep_hr_penalty_per_bpm": 0.03,
  "sleep_hr_min_multiplier": 0.55,
  "sleep_breath_penalty_per_bpm": 0.06,
  "sleep_breath_min_multiplier": 0.75,
  "sleep_quality_swing": 0.15,
  "sleep_combined_min_multiplier": 0.25,
  "restless_light_sleep_hr_delta": 8,
  "restless_light_sleep_multiplier": 0.7,
  "nap_charge_multiplier": 0.5,
  "nap_max_charge": 12,
  "rest_charge_per_stress_point": 0.01,
  "stress_drain_per_stress_point": 0.0018,
  "low_intensity_drain_per_minute": 0.05,
  "extended_unworn_drain_per_minute": 0.008,
  "activity_reserve_threshold": 0.3,
  "activity_trimp_drain_scale": 0.16,
  "activity_kcal_threshold_per_minute": 1.2,
  "activity_kcal_drain_per_kcal": 0.05,
  "activity_void_stress_min_minutes": 3,
  "post_workout_cooldown_minutes": 10,
  "post_workout_debt_minutes": 45,
  "post_workout_drain_per_minute": 0.045,
  "unworn_after_minutes": 15,
  "unworn_min_minutes": 60,
  "unworn_max_minutes": 300,
  "workout_heart_rate_hold_seconds": 5,
  "stress_hold_minutes": 30,
  "hrv_hold_minutes": 30,
  "inferred_hrv_share": 0.3,
  "inferred_baseline_min_days": 5,
  "inferred_stress_hr_span_bpm": 22,
  "inferred_stress_hrv_halving_points": 50,
  "baseline_window_days": 28,
  "baseline_min_days": 10,
  "high_stress_level": 60,
  "high_stress_min_minutes": 20,
  "curve_interval_minutes": 15
}
```

> 读取配置时在 `walkBodyBattery` 入口统一合并 `DEFAULT_BODY_BATTERY_PARAMS`（含 `trimp_coefficient_a/b` 默认值与 `lastStep`/`lastCal` 的 `bucketMs` 回退），保证老宿主机挂载旧 V1 `body-battery.json` 或单测直传精简参数不产 `NaN`；检测到废弃键 `activity_drain_per_reserve` 或缺 V2 关键键时打印 `console.warn` 提醒升级配置；与 `training-load.json` 共用 `trimp_coefficient_a` / `trimp_coefficient_b`（读取原文纳入 `configHash`），`profile.weight_kg` 从 `data/profile.json` 读取（将 `JSON.stringify(readProfile(dataDir))` 与缓存版本前缀 `"bb-v2"` 一并纳入 `configHash`，改体重或改 `training-load.json` 均立刻失效缓存）。

### 4.3 `health-mcp` 改动文件与测试清单

- [lib/body-battery.js](../lib/body-battery.js)：
  - 导出并内置 `DEFAULT_BODY_BATTERY_PARAMS`（入口兜底 + 旧配置告警）；
  - `extractBodyBatterySamples` 补充读取 `hrv`（过滤 `value > 0` 并同毫秒去重）、`active_calories.samples`（含 `bucket_seconds`）、`steps.bucket_seconds`、`sleep_stats`（直接调 `latestSleepStats(record)` 清洗历史 `0` 占位与续睡空报告）、`sleeps[].continuationOf`、`workouts` 起止区间（缺 `end_time` 回退 `start + duration_seconds*1000` 并合并重叠区间）；`bodyBattery()` 顶层通过 `readProfile(dataDir)` 读取 `weight_kg` 传入 `walkBodyBattery`，并将 `"bb-v2"`、`training-load.json` 原文与 `JSON.stringify(readProfile(dataDir))` 并入 `configHash`；
  - `integrateBodyBattery` 升级为三段对称解析闭式解（仅构 `hi > lo` 有效区段 + 统一 `dirRate` 定向 + `r_B*r_0 > 0 && ratio > -1` 浮点双守卫）；
  - `walkBodyBattery` 严格按 [body-battery-v2-math-spec.md §5.3.1](body-battery-v2-math-spec.md#531-流式主循环顶部顺序铁律防-pump-splice-裁丢跨午夜入睡首拍样本) 调整循环顶部顺序（先 `feed({ t, date })` → 定位睡眠 → `feed({ t, date, wakingDate })` → 锁定 `activeNightFactors` → 最后消费 `<= t` 游标），接入按 `continuationOf` 续睡链分组的因果滚动基线、睡眠生理乘子（`rhrToday` 取 `wakingDate`；保留主夜 `hrFresh` 时的 `resting` `uncomputable` 校验）、小睡纯清醒/`awake_min` 排除与上限截断、整型毫秒 `activeRunMs`/`activeHighIntensityMs` 双引擎活动 + 全路径退出转移表、HR/HRV 压力补缺（`LOCAL_HOUR_FORMAT` 二分 `14:00`）、`high_stress` 仅限原生清醒 `stress`、`unworn_extended`（解耦 `isEstimated` 与 `gapReason`）；
  - 午夜结算与检查点快照：**在 `t === midnightMs` 无条件先结算当日 `dayAcc` 推入 `hist.days` 并重置 `dayAcc`，随后再调用 `onCheckpoint`**；序列化完整跨午夜状态（`hist.nights`/`hist.days`、`recordedNightDates`、含预计算 `obs` 与 `lastMainEnd` 的 `activeNightFactors`、`recentHrvs`、`lastCal`/`lastStep` 含 `bucketMs`、`activeRunMs`/`activeHighIntensityMs`/`activeHadHighIntensity`/`activeInWorkout`/`cooldownUntil`、`currentNapStart`/`napCharged`），并在 `summarizeDayExtract`/`bodyBatteryFeed`（`starved`/`pump`/`resume`）/`selectBodyBatteryCheckpoint` 中纳入 `hrv`、`activeCalories`、`workoutSpans`、`sleepStats`，确保增量续算与全史重算逐位一致；
  - 返回体向后兼容新增只读诊断块：`nightly_factors`、`balance_diagnostics`（精确 JSON Schema 见 [body-battery-v2-math-spec.md §6.3](body-battery-v2-math-spec.md#63-返回体新增诊断块精确-schema向后兼容只读扩展)）。
- [body-battery.json](../body-battery.json)：更新为 4.2 标定值。
- [health-server.test.js](../health-server.test.js)：
  - **同步迁移约 28–30 条既有 V1 Body Battery 单测**（已逐条盘点 59 条相关测试：主要涉及睡眠优先级反超活动/缺心率 ~13 条、$K=25$ 恰等于 `initial_level` 令线性耗电断言变更 ~10 条、$M_{\text{quality}}$ 在 60m 深睡/REM 单测冷启动生效 4 条、小睡回血/运动冷却/`pump` `spliceCalls <= 5 * 9` 上限更新 ~5 条）；
  - 新增以下必测用例：
    1. 三段解析积分（跨 $K=25$、跨 $S=95$、退化边界 $K=M$ / $S=M$ / $K=S$ / $S=L_{\max}$、压力过渡带平衡点及贴边界 float64 反例 `rB*r0 > 0` 不出 `NaN`、满电纯放松不误归 `stress`、$f_d=1$ 退化校验）与 1m/15m/60m 网格无关（`< 1e-9`）；
    2. 午夜检查点增量续算 vs 全量重算逐位一致（含无回调直调 `walkBodyBattery` 也推进 `hist.days`、`days=1` 跨午夜检查点续算在 `hist.nights` 与 `nightly_factors` 逐位一致、凌晨 01:00 未醒查询后 07:00 补传作废 00:00 检查点、以及改 `training-load.json`/`profile.json` 触发缓存失效）；
    3. 急性异常夜（低 HRV + 高心率 + 高呼吸，$\Delta > 1$ 连续扣减）恢复显著受限 + 副交感饱和保护（低 HRV + 醒来日低 RHR 不惩罚）+ 同日主夜与带分期午睡按 `continuationOf` 不误合并 + 历史 `sleep_stats` 零占位清洗；
    4. 分钟级 `active_calories` 驱动力量训练耗电、旧无分时文件自动回退步频（含 5 分钟旧步数桶折算）+ 体重、`max(TRIMP, kcal)` 不双重叠加、以及 **1080×5s（90 分钟）连续运动整型毫秒无死循环且网格无关**；
    5. 1 分钟心率微抖动不清零压力 vs 连续 3 分钟/高强度/真实运动触发冷却期与 Zone 3 恢复债（含退出活动不误杀 `ts === t` 新压力、运动/冷却期间不误发 `high_stress` 事件、活动切睡眠/离腕/缺心率全路径状态清理）；
    6. `coverage=missing` 超 5 小时归 `unworn_extended`（`events` 归 `unworn` 且计入 `estimated_minutes`）而非 `sync_gap`；`inferred_*` 计入 `estimated_minutes` 且不记 `data_gap` / 不发 `high_stress`；
    7. 独立小睡温和回血且受 `nap_max_charge` 精确封顶（纯清醒小睡与小睡内 `awake_min` 不充电）；
    8. V1 旧 `body-battery.json`（缺失新增 30 键、含 `activity_drain_per_reserve`）与 2 元组 `lastStep` 回退不产 `NaN` 且发出升级告警。
- 文档同步：[README.md](../README.md)、[docs/body-battery-research.md](body-battery-research.md)（补记 2026-12 GitHub 同类开源调研与 87 天实机标定附注）。

---

## 五、正式开工执行顺序（已修正客户端/服务端上线依赖与 Docker 实操检查）

1. **Step 1（Stage 1 服务端开发 + Docker 宿主机快检 + 先上线）**：
   - 改 `health-mcp` 存储/时序/查询双形态兼容与部署加固（[lib/storage.js](../lib/storage.js)、[lib/timeseries.js](../lib/timeseries.js)、[lib/queries.js](../lib/queries.js)、[lib/mcp.js](../lib/mcp.js)、[docker-compose.yml](../docker-compose.yml)）→ 跑 `npm run check && npm test` 全绿；
   - **生产 Docker 宿主机 1 分钟前置快检**：SSH 登录远端宿主机只读核对 ① 宿主机 `docker-compose.yml` 已挂载全部 6 个 JSON 与 `./data:/data`；② `.env` 为 `HEALTH_MCP_HOST=0.0.0.0` 且 `cloudflared` 直连 `127.0.0.1:47831`（无默认 `1m` 上限的 Nginx）；③ 抽检 11–12 月生产落盘日 JSON 无损坏文件；
   - **先部署容器到线上服务端**（避免新版客户端上传数组格式把现网卡路里/距离写 0）。
2. **Step 2（Stage 2 手机端开发 + 实机验收 + 回填近 31 天）**：
   - 改 `band-health-sync` 分时卡路里/距离（3 位/2 位小数）、运动 3 字段与 `DeviceType.GENERIC_HEART_RATE` / `GenericHeartRateCoordinator` / `ExerciseSession.finishSamples` 硬拦截 → `bash ./gradlew :app:testMainlineDebugUnitTest` 跑单测（含 `SelfHostedHealthExtrasTest` / `GenericHeartRateCoachingTest`）并构建 `assembleMainlineDebug`；
   - 保持小米 12X **解锁亮屏**，使用 Windows 侧绝对路径执行 `/mnt/c/Users/xdd/AppData/Local/Android/Sdk/platform-tools/adb.exe -s 1c0ad122 install -r app/build/outputs/apk/mainline/debug/app-mainline-debug.apk < /dev/null` 覆盖安装 → 触发同步并**查服务端落盘日 JSON** 验收 → 在 App 设置页点一次「重置上传位置」自动按日串行回填近 31 天；
3. **Step 3（Stage 3 Body Battery v2 开发与单测）**：改 `health-mcp` Body Battery v2（[lib/body-battery.js](../lib/body-battery.js) + [body-battery.json](../body-battery.json) + 迁移约 28–30 条旧单测 & 新增 8 类单测 + 文档）→ 跑 `npm run check && npm test` 全绿；
4. **Step 4（线上 Docker 部署与宿主机配置同步）**：同步更新宿主机 `body-battery.json` 后执行 `docker compose up -d --build --force-recreate`（规避单文件 `:ro` bind mount 的旧 inode 残留与 V1 参数混跑），观察 7 天体感微调 JSON 参数即可。
