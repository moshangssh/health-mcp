# Body Battery v2 精确数学规格与边界细则

> **配套文档**：[body-battery-v2-plan.md](body-battery-v2-plan.md)（总体设计与 87 天回放标定）、[body-battery-research.md](body-battery-research.md)（文献与开源调研）。
> **定位**：补齐实施方案中省略的全部精确数学公式、统计口径、边界保护、网格无关切分点与参数归属，使 [lib/body-battery.js](../lib/body-battery.js) 实施时无需查阅回放脚本即可逐位复现。

---

## 一、稳健统计原语与 28 天严格因果滚动基线

### 1.1 基础统计定义

记升序排列后的有限数值数组为 $s_0 \le s_1 \le \dots \le s_{n-1}$（$n \ge 1$）：

- **中位数**：
  $$\operatorname{median}(s) = \begin{cases} s_{(n-1)/2}, & n \text{ 为奇数} \\ \dfrac{s_{n/2 - 1} + s_{n/2}}{2}, & n \text{ 为偶数} \end{cases}$$
- **分位数（线性插值型）**：对 $q \in [0, 1]$，令 $p = (n-1)\,q$、$l = \lfloor p \rfloor$、$u = \min(n-1, l+1)$：
  $$\operatorname{quantile}(s, q) = s_l + (s_u - s_l)(p - l)$$
- **稳健离散度（MAD-SD）**：
  $$m = \operatorname{median}(s), \qquad \operatorname{MAD}(s) = \operatorname{median}(|s_i - m|), \qquad \sigma_{\text{MAD}}(s) = 1.4826 \cdot \operatorname{MAD}(s)$$
- **防除零 / 防过度放大下限 $\sigma_{\min}$**：
  - 夜间 $\ln(\text{rMSSD})$：$\sigma_{\min} = 0.10$（约 $\pm 10\%$ 波动下限）
  - 静息心率 `rhr`（副交感饱和保护用）：$\sigma_{\min} = 2.0\text{ bpm}$

### 1.2 严格因果窗口与推入时机

为保证「新增未来数据绝不改写历史电量」且完全兼容午夜检查点缓存，所有个人基线均严格只读历史：

- **夜间窗口 `hist.nights`**：保存最近 `baseline_window_days`（默认 **28**）个**有主夜睡眠记录的醒来日**；每项含 `{ date, lnHrv, nightHr, avgBreath }`。
  - **推入时机**：仅在某主夜续睡链最后一段结束（`t >= activeNightFactors.lastMainEnd`）时推入 **1 条**（由 `recordedNightDates` 防止同一醒来日重复推入）。
  - **同醒来日续睡链分组与跨午夜锁死规则**：`extractBodyBatterySamples` 必须保留 [lib/sleep.js](../lib/sleep.js) 输出的 `continuationOf`。**严禁**粗暴按 `wakingDate` 合并全部 `!nap` 会话（[lib/sleep.js](../lib/sleep.js) 会将白天带分期午睡标为 `nap: false, continuationOf: null`，若全合并会把主夜与午睡拼成 ~15 小时跨度，砸穿 $M_{\text{quality}}$ 并污染 `nightHr`/`nightHrv`）。应仅按**连续续睡链**（同 `wakingDate` 且 `s.start === chainRoot || s.continuationOf === chainRoot`）归并整夜观测与结构指标；同链各续睡段共享同一份在进入首段睡眠时锁定的快照（`hist.nights` 取日期严格 $< \text{wakingDate}$，`hist.days` 取进入睡眠时刻已落档的日期严格 $< \text{sleepStartDate}$，避免跨午夜 00:00 时乘子跳变或使用未结束当日数据）。
  - **当夜未结束时的回算口径**：该机制在**跨日/跨夜维度严格因果**（未来日期绝不改写已结束历史）；在**尚未结束的当夜内部**（如凌晨 01:00 查询 vs 早晨 07:00 醒后补传完整睡眠），因按整夜指标锁死 $M_{\text{night}}$，凌晨 01:00 属于临时值（在 `nightly_factors` 中标记 `provisional: true`），醒后补传将触发 `dirtyTs <= (D-1) 00:00` 自动作废 `D 00:00` 检查点并重算定稿。
- **日间窗口 `hist.days`**：保存最近 `baseline_window_days`（默认 **28**）个**当地自然日**；每项含 `{ date, stressP25, stillAm, stillPm, dayHrv, rhr }`，在到达当地午夜（`t === midnightMs`）时**无条件先结算推入 `hist.days` 并清空 `dayAcc`**（严禁包在 `if (onCheckpoint)` 回调内，否则直调 `walkBodyBattery` 无回调时永不推进日间基线），**随后再执行 `onCheckpoint` 写入午夜检查点快照**。
- **独立过滤 `null` 与最小生效门槛**：读取任意指标基线时先过滤掉该字段为 `null` 的记录，再按有效条数判断是否生效：

| 基线指标 | 来源字段 | 窗口 | 最小生效条数 | 未达门槛时的回退 |
| --- | --- | --- | ---: | --- |
| `nightLnHrv` | `hist.nights[].lnHrv` | 28 晚 | `baseline_min_days`（**10**） | $M_{\text{hrv}} = 1.0$ |
| `nightHr`（睡眠心率惩罚用） | `hist.nights[].nightHr` | 28 晚 | `baseline_min_days`（**10**） | $M_{\text{hr}} = 1.0$ |
| `nightBreath` | `hist.nights[].avgBreath` | 28 晚 | `baseline_min_days`（**10**） | $M_{\text{breath}} = 1.0$ |
| `rhr`（副交感饱和保护用） | `hist.days[].rhr` | 28 天 | `baseline_min_days`（**10**） | 不触发饱和豁免 |
| `awakeStressP25` | `hist.days[].stressP25` | 28 天 | `baseline_min_days`（**10**） | `stress_threshold`（30） |
| `stillAm` / `stillPm` | `hist.days[].stillAm` / `stillPm` | 28 天 | `inferred_baseline_min_days`（**5**） | 缺单侧用另一侧；全缺不推算 |
| `sleepHr`（推算压力 / 浅睡不安稳用） | `hist.nights[].nightHr` | 28 晚 | `inferred_baseline_min_days`（**5**） | 推算压力回退当日 `resting`；浅睡不安稳不触发 |
| `dayHrv` | `hist.days[].dayHrv` | 28 天 | `inferred_baseline_min_days`（**5**） | 推算压力仅用心率 $s_{\text{hr}}$ |

### 1.3 单夜与单日观测值取数细则

- **单夜原始观测值**（主夜连续续睡链各段并集 $\mathcal{I} = \bigcup_i [s_i.\text{start}, s_i.\text{end}]$，起止闭区间 `ms >= start && ms <= end`，不混入起夜清醒间隔）：
  1. `nightHrv`：优先取落在 $\mathcal{I}$ 内的 `hrv.samples`（提取层已过滤 `value > 0` 并按同毫秒去重，防 `Math.log`/`Math.log2` 产 `-Infinity`/`NaN`）算术均值（要求样本数 $\ge 3$）；否则回退当日主夜 `sleep_stats.avg_hrv > 0`；均无为 `null`。若非空，记录 `lnHrv = Math.log(nightHrv)`。
  2. `nightHr`：优先取当日主夜 `sleep_stats.avg_heart_rate > 0`；否则回退落在 $\mathcal{I}$ 内的 `heart_rate.samples`（`bpm > 0`）算术均值（要求样本数 $\ge 5$）；均无为 `null`。
  3. `avgBreath`：取当日主夜 `sleep_stats.avg_breath_rate > 0`；无为 `null`。
  - *注*：[lib/body-battery.js](../lib/body-battery.js) 直接通过 `readDayRecordStrict` 读取原始日文件，提取 `sleep_stats` 时直接调用 [lib/sleep.js](../lib/sleep.js) 的 `latestSleepStats(record)`（其内部已调用 `normalizeSleepStats` 清洗历史日文件中的 `0` 占位值、合并重复报告并匹配主夜、自动排除小睡与续睡空报告）。
  - *流式与检查点预计算要求*：上述 `{ date: wakingDate, lnHrv, nightHr, avgBreath }` 须在**进入主夜首段睡眠时一次计算完成并固化到 `activeNightFactors.obs`**，确保跨午夜 `D 00:00` 检查点续算不再依赖 `(D-1).json` 前半夜原始样本。
- **单日清醒静止观测值采集**（严格防止绘图切分点污染）：
  - **采集前提（同时满足 6 条）**：清醒、非小睡、非活动、非冷却期、`kcalPerMin < 0.3`、`!stepBucketFresh`。
  - **单次入桶铁律**：仅在原始读数真实到达的那一拍（`sample.ts === t`）压入当日累计器，绝不在 `curve_interval_minutes` 绘图切分点重复压入：
    - 心率（`selectedHr[0] === t`）：按 `HEALTH_TZ` 当地小时分桶，`08 ≤ hour < 14` 入 `hrAm`，`14 ≤ hour < 23` 入 `hrPm`（`23:00–08:00` 熬夜段不入白天静止基线）；
    - 压力（`stressFresh && lastStress[0] === t`）：入 `stresses`；
    - HRV（`recentHrvs.length > 0 && recentHrvs.at(-1)[0] === t`）：入 `hrvs`。
  - **跨午夜落档时的日内最少样本门槛**（不足记为 `null`，避免孤点污染窗口）：
    - `stressP25`：`stresses.length >= 6` → `quantile(stresses, 0.25)`
    - `stillAm`：`hrAm.length >= 4` → `median(hrAm)`
    - `stillPm`：`hrPm.length >= 4` → `median(hrPm)`
    - `dayHrv`：`hrvs.length >= 2` → `median(hrvs)`
    - `rhr`：当日最新有效 `resting_heart_rate`（无为 `null`）

---

## 二、夜间睡眠与小睡充电精确公式

### 2.1 主夜总速率

非清醒主夜睡眠段（`stage !== "awake_min"`）的未阻尼充电速率为：
$$c_{\text{sleep}}(t) = c_0 \cdot M_{\text{stage}}(t) \cdot M_{\text{restless}}(t) \cdot M_{\text{night}}$$
其中 $c_0 = \text{sleep\_charge\_per\_minute}$（默认 `0.34`），综合整夜生理乘子为：
$$M_{\text{night}} = \max\!\left(M_{\min},\ M_{\text{hrv}} \cdot M_{\text{hr}} \cdot M_{\text{breath}} \cdot M_{\text{quality}}\right), \qquad M_{\min} = \text{sleep\_combined\_min\_multiplier}\ (0.25)$$

### 2.2 四项整夜乘子与分时乘子

1. **夜间 HRV 乘子 $M_{\text{hrv}}$**（含副交感饱和保护）：
   - 当 `nightHrv != null` 且 `base.lnHrv != null` 时，令：
     $$z_{\text{hrv}} = \frac{\ln(\text{nightHrv}) - \text{base.lnHrv.med}}{\max(\text{base.lnHrv.sd},\ 0.10)}$$
   - **副交感饱和保护**（Altini / `fettle`）：令 `rhrToday = restingByDate.get(wakingDate) ?? null`（跨午夜睡眠统一取**醒来日 `wakingDate`** 的晨间静息心率，不取 `sleepStartDate`）。若 $z_{\text{hrv}} \le -1.0$ 且 `rhrToday != null` 且 `base.rhr != null` 且满足 $\text{rhrToday} \le \text{base.rhr.med} - \max(\text{base.rhr.sd},\ 2.0)$，判定为高迷走张力而非疲劳，$M_{\text{hrv}} = 1.0$（在 `nightly_factors` 中标记 `parasympathetic_saturation_guard: true`）。
   - 否则：
     $$M_{\text{hrv}} = \begin{cases} 1.0, & z_{\text{hrv}} \ge -0.5 \\ 1.0 - \operatorname{clamp}\!\left(\dfrac{-z_{\text{hrv}} - 0.5}{2.0},\ 0,\ 1\right)\cdot(1.0 - m_{\text{hrv,min}}), & z_{\text{hrv}} < -0.5 \end{cases}$$
     默认 $m_{\text{hrv,min}} = \text{sleep\_hrv\_min\_multiplier} = 0.65$（即在 $z \in [-0.5, +\infty)$ 的 SWC 噪声带及以上保持中性 `1.0`，至 $z = -2.5$ 线性降至 `0.65`）。

2. **夜间心率偏高乘子 $M_{\text{hr}}$**（单向惩罚）：
   - 当 `nightHr != null` 且 `base.nightHr != null` 时，令 $\Delta_{\text{hr}} = \text{nightHr} - \text{base.nightHr.med}$：
     $$M_{\text{hr}} = \begin{cases} 1.0, & \Delta_{\text{hr}} \le \delta_{\text{start}} \\ \max\!\left(m_{\text{hr,min}},\ 1.0 - (\Delta_{\text{hr}} - \delta_{\text{start}})\cdot k_{\text{hr}}\right), & \Delta_{\text{hr}} > \delta_{\text{start}} \end{cases}$$
     默认 $\delta_{\text{start}} = 4\text{ bpm}$、$k_{\text{hr}} = 0.03/\text{bpm}$、$m_{\text{hr,min}} = 0.55$。

3. **夜间呼吸率惩罚乘子 $M_{\text{breath}}$**（单向连续惩罚）：
   - 当 `avgBreath != null` 且 `base.breath != null` 时，令 $\Delta_{\text{br}} = \text{avgBreath} - \text{base.breath.med}$：
     $$M_{\text{breath}} = \begin{cases} 1.0, & \Delta_{\text{br}} \le 1.0 \\ \max\!\left(m_{\text{br,min}},\ 1.0 - (\Delta_{\text{br}} - 1.0)\cdot k_{\text{br}}\right), & \Delta_{\text{br}} > 1.0 \end{cases}$$
     默认 $k_{\text{br}} = 0.06/(\text{次/分})$、$m_{\text{br,min}} = 0.75$（从 $\Delta_{\text{br}} > 1.0$ 连续起扣，消除原 $\Delta = 2.0$ 处 `1.0 → 0.94` 的阶跃；对 $\Delta \ge 2$ 病期夜数值保持完全一致）。

4. **连续睡眠结构质量乘子 $M_{\text{quality}}$**（防与时长双计，不读取 `sleep_score`）：
   - 按连续续睡链聚合各段 `stages` 的 `deepMs`、`remMs`、`lightMs`（含续睡内未分期 `nap_min`；若某续睡段 `stages` 为空则将其 `(end - start)` 计入 `lightMs`，不计入 `deepMs + remMs`）、`awakeMs`，并取链首 `t_start = chain[0].start`、链尾 `t_end = chain.at(-1).end`：
     $$\text{asleepMin} = \frac{\text{deepMs} + \text{remMs} + \text{lightMs}}{60000}, \qquad \text{spanMin} = \max\!\left(\text{asleepMin},\ \frac{t_{\text{end}} - t_{\text{start}}}{60000}\right)$$
     $$\text{staged} = (\text{deepMs} > 0) \lor (\text{remMs} > 0)$$
   - 若 `!staged` 或 $\text{asleepMin} < 60$，则 $M_{\text{quality}} = 1.0$；否则令：
     $$\text{efficiency} = \frac{\text{asleepMin}}{\text{spanMin}}, \qquad \text{restorativeShare} = \frac{\text{deepMs} + \text{remMs}}{\text{asleepMin}\cdot 60000}$$
     $$\text{effNorm} = \operatorname{clamp}\!\left(\frac{\text{efficiency} - 0.93}{0.10},\ -1.0,\ +0.7\right)$$
     $$\text{stageNorm} = \operatorname{clamp}\!\left(\frac{\min(\text{restorativeShare},\ 0.55) - 0.42}{0.16},\ -1.0,\ +0.8\right)$$
     $$Q = \operatorname{clamp}\!\left(0.55\cdot\text{effNorm} + 0.45\cdot\text{stageNorm},\ -1.0,\ +1.0\right)$$
     $$M_{\text{quality}} = 1.0 + Q \cdot \text{sleep\_quality\_swing} \qquad (\text{默认 swing}=0.15 \implies M_{\text{quality}} \in [0.85,\ 1.11175] \subset [0.85,\ 1.15])$$

5. **分时阶段倍率 $M_{\text{stage}}(t)$ 与浅睡不安稳折扣 $M_{\text{restless}}(t)$**：
   - `deep_min` → `1.25`；`light_min` / `nap_min` / 无阶段空隙 → `1.0`；`rem_min` → `1.0`。
   - 仅当当前阶段为 `light_min`、且 `hrFresh`、且 `base.sleepHr != null`、且 $\text{HR}(t) > \text{base.sleepHr} + \text{restless\_light\_sleep\_hr\_delta}$（默认 `8 bpm`）时，$M_{\text{restless}}(t) = 0.7$；其余阶段（含深睡与 REM）恒为 `1.0`。

### 2.3 独立白天小睡（`nap_recovery`）

- **适用对象（严格排除纯清醒与小睡内清醒段）**：[lib/sleep.js](../lib/sleep.js) 的 `isNapSession` 会把**纯清醒会话**（`awake_min > 0 && deep+light+rem === 0`）也标为 `nap: true`。因此必须同时满足：
  $$\text{inNap} = (\text{session} \neq \text{null}) \land \text{session.nap} \land !\text{isAwakeOnlySession}(\text{session}) \land (\text{stage}?.[2] \neq \text{"awake\_min"})$$
  （其中 `isAwakeOnlySession(s)` 为 `s.stages.length > 0 && s.stages.every(st => st[2] === "awake_min")`）。小睡不作为全历史起点或终点，不套用 $M_{\text{night}}$。
- 基准充电速率：$c_{\text{nap}} = c_0 \cdot \text{nap\_charge\_multiplier}$（默认 `0.5 × 0.34 = 0.17/min`），耗电 `0`。
- **单次小睡精确封顶**：维护 `currentNapStart` 与本次小睡已累计净充入量 `napCharged`。当进入新小睡会话（`session.start !== currentNapStart`）时置 `currentNapStart = session.start; napCharged = 0`；离开小睡会话（`!session || !session.nap`）时清空 `currentNapStart = null; napCharged = 0`。每段积分结束后取：
  $$L_{\text{next}} = \min\!\left(L + \max(0,\ \text{nap\_max\_charge} - \text{napCharged}),\ \operatorname{integrate}(L, \Delta t, c_{\text{nap}}, 0)\right)$$
  $$\text{napCharged} \mathrel{+}= (L_{\text{next}} - L)$$
  因小睡段内 $L(t)$ 单调不减，此截断在数学上与「在精确达到封顶时刻切段并停止充电」**逐位等价**，严格保持网格无关。

---

## 三、活动耗电、Moore 2021 步频回退与冷却/恢复债

### 3.1 活动能量速率 `kcalPerMin` 的两级获取

对当前时刻 $t$：
1. **一级（分钟级 `active_calories.samples`）**：若存在覆盖 $t$ 的卡路里桶（$t_{\text{bucket}} \le t < t_{\text{bucket}} + \text{calBucketMs}$，`calBucketMs = (record.active_calories?.bucket_seconds ?? 60) * 1000`），按通用速率折算：
   $$\text{kcalPerMin} = \text{value} \cdot \frac{60000}{\text{calBucketMs}} \qquad (\text{默认 60s 桶即直接取 } \text{value}\ \text{kcal/min})$$
   （直调 `walkBodyBattery` 传入 2 元组 `[t, value]` 缺第 3 元组 `bucketMs` 时，默认回退 `60000` ms。）
2. **二级（旧日文件回退：Moore et al. 2021 Table 2 步频公式）**：若当分钟无 `active_calories` 桶、但存在覆盖 $t$ 的步数桶（`steps` $> 0$，桶长 `stepBucketSec = record.steps?.bucket_seconds ?? 300`，直调传入 2 元组时默认 `stepBucketMs = 300000` ms，覆盖半开区间 $[t_{\text{bucket}},\ t_{\text{bucket}} + \text{stepBucketMs})$）且 `data/profile.json` 中 `weight_kg > 0`（由 `bodyBattery()` 经 `readProfile(dataDir)` 传入）：
   - 令有效步频 $c = \min\!\left(\text{steps} \cdot \dfrac{60}{\text{stepBucketSec}},\ 200\right)$（单位 步/分）；
   - 按 **Moore et al. 2021（DOI `10.1249/MSS.0000000000002430`, Table 2）** 计算摄氧量与净活动能耗：
     $$\text{VO}_2(c) = 1.811 + 0.02014\,c + 7.427\times 10^{-4}\,c^2 \quad (\text{ml/kg/min})$$
     $$\text{netMET}(c) = \frac{\text{VO}_2(c)}{3.5} - 1$$
     $$\text{kcalPerMin} = \begin{cases} \text{netMET}(c)\cdot\dfrac{\text{weight\_kg}}{60}, & \text{netMET}(c) > 0\ (\text{约 } c \ge 36) \\ 0, & \text{否则} \end{cases}$$
   - 无 `profile.weight_kg` 时返回 `0`（不猜测默认体重）。

### 3.2 双引擎活动耗电（取最大，绝不叠加）

清醒且心率有效时，计算心率储备 $\text{HRr} = \operatorname{clamp}\!\left(\dfrac{\text{HR} - \text{RHR}}{\text{HR}_{\max} - \text{RHR}},\ 0,\ 1\right)$（缺基线或 $\text{HR}_{\max} \le \text{RHR}$ 沿用现有 `uncomputable` 降级）。

- **活动判定**：满足以下任一条件即进入 `activity`：
  $$\text{isActivityByHr} = (\text{HRr} > 0.30), \quad \text{isActivityByKcal} = (\text{kcalPerMin} \ge 1.2), \quad \text{inWorkout} = (\text{命中 } \text{workouts} \text{ 起止区间})$$
  - *`workouts` 区间提取规则*：仿 [training-load.js](../training-load.js) 兼容缺少 `end_time` 的记录（回退 `start + duration_seconds * 1000`），提取后按 `start` 排序并**合并重叠区间**，以供单游标扫描与 `next` 切分。
- **双引擎各自耗电速率**：
  - 心率 Banister TRIMP（系数 $a, b$ 直接读取根目录 [training-load.json](../training-load.json) 的 `trimp_coefficient_a` / `trimp_coefficient_b`，默认 $0.64 / 1.92$）：
    $$d_{\text{trimp}} = \begin{cases} k_{\text{trimp}} \cdot \text{HRr} \cdot a\,e^{b\cdot\text{HRr}}, & \text{isActivityByHr} \\ 0, & \text{否则} \end{cases} \qquad (k_{\text{trimp}} = 0.16)$$
  - 代谢卡路里耗电：
    $$d_{\text{kcal}} = \begin{cases} k_{\text{kcal}} \cdot \text{kcalPerMin}, & \text{isActivityByKcal} \\ 0, & \text{否则} \end{cases} \qquad (k_{\text{kcal}} = 0.05)$$
- **持续疲劳倍率（整型毫秒防浮点漂移）**：追踪当前连续活动累计时长**整型毫秒** `activeRunMs`（严禁使用浮点分钟累加——5 秒运动心率累加 1080 次至 90 分钟在 float64 中得 `89.99999999999925`，会导致 `t + (90 - activeRunMin)*60000 === t` 死循环或跨网格倍率漂移）：
  $$M_{\text{fatigue}} = \begin{cases} 1.30, & \text{activeRunMs} \ge 90\cdot 60000 \\ 1.15, & 45\cdot 60000 \le \text{activeRunMs} < 90\cdot 60000 \\ 1.00, & \text{activeRunMs} < 45\cdot 60000 \end{cases}$$
- **最终活动耗电速率**：
  $$d_{\text{activity}} = \max(\text{low\_intensity\_drain\_per\_minute},\ d_{\text{trimp}},\ d_{\text{kcal}}) \cdot M_{\text{fatigue}}$$

### 3.3 压力作废滞回、全路径退出转移表与运动后冷却 / 恢复债

- **活动期间状态累计**（步长 $\Delta t_{\text{ms}} = \text{next} - t$，全部为整型毫秒）：
  - 进入 `activity` 段时累计 `activeRunMs += Δt_ms`；
  - 若 $\text{HRr} \ge 0.45$ 置 `activeHadHighIntensity = true`；
  - 若 $\text{HRr} \ge 0.60$（Zone 3+）累计 `activeHighIntensityMs += Δt_ms`；
  - 若命中 `workouts` 置 `activeInWorkout = true`。
- **退出 `activity` 的全路径状态转移表**（当 `activeRunMs > 0` 且当前拍 `t` 不再落入 `activity` 时执行，须在进入新状态判定前或按目标分支确定性结算）：
  - 记滞回达标条件：
    $$\text{qualified} = \text{activeInWorkout} \lor (\text{activeRunMs} \ge \text{activity\_void\_stress\_min\_minutes}\cdot 60000) \lor \text{activeHadHighIntensity}$$
  - **路径 A → 清醒非活动（`hrFresh`，即将进入冷却/压力/休息）**：
    - 若 `qualified`：仅作废运动前/中旧压力 **`if (lastStress && lastStress[0] < t) lastStress = null`**（严禁无条件清零以免误杀 `ts === t` 运动后首条新压力），并设置：
      $$\text{cooldownMin} = \begin{cases} \text{post\_workout\_debt\_minutes}\ (45), & \text{activeHighIntensityMs} \ge 15\cdot 60000 \\ \text{post\_workout\_cooldown\_minutes}\ (10), & \text{否则} \end{cases}$$
      $$\text{cooldownUntil} = \max(\text{cooldownUntil},\ t + \text{cooldownMin}\cdot 60000)$$
    - 若 `!qualified`（例如仅站起倒水 1–2 分钟、$\text{HRr} < 0.45$）：不清空 `lastStress`，不进入冷却期。
    - 随后清零 `activeRunMs = 0`、`activeHighIntensityMs = 0`、`activeHadHighIntensity = false`、`activeInWorkout = false`。
  - **路径 B → `sleep_recovery`**：无条件清零全部 `active*` 并立即置 `cooldownUntil = 0`（不把运动冷却带入夜间睡眠）。
  - **路径 C → `unworn` / `unworn_extended` / `sync_gap` / `nap_recovery`**：若 `qualified` 且 `lastStress && lastStress[0] < t` 则作废旧 `lastStress`，不设新冷却期，并清零全部 `active*`（防止活动累计跨离腕或小睡残留）。
  - **路径 D → `heart_rate_missing` / `heart_rate_unavailable`**：按与路径 A 相同的滞回规则结算（若 `qualified` 则作废旧 `lastStress`、设 `cooldownUntil`，并清零全部 `active*`；正式运动内由 `inWorkout` 兜底，不会因 1 秒心率丢点误退，而在 5s 运动心率结束后的 10–55s 衔接间隙能准确触发恢复债并在下一条常规心率到达后进入冷却期）。
- **冷却期行为（$t < \text{cooldownUntil}$）**：状态为 `post_workout_recovery`，不记为缺测，不触发 `rest_recovery`，不触发 `high_stress` 事件，恒定耗电 `post_workout_drain_per_minute`（默认 `0.045/min`）。

---

## 四、白天压力个人基线化与缺测 `HR + HRV` 合成推算

### 4.1 生效阈值 $T$

$$T = \begin{cases} \operatorname{clamp}(\operatorname{median}(\text{hist.days.stressP25}),\ 25,\ 38), & \text{adaptive\_stress\_threshold} \land \text{有效条数} \ge 10 \\ \text{stress\_threshold}\ (30), & \text{否则} \end{cases}$$

### 4.2 原生压力优先，缺测时用 `HR + HRV` 合成 $s_{\text{eff}}$

1. **原生压力新鲜（`stressFresh`）**：直接取 $s_{\text{eff}} = \text{lastStress}[1]$（**绝不与 HRV 叠加，防止共线双重计分**），标记 `inferred = false`。
2. **原生压力过期或缺失（`!stressFresh`）**：
   - 取 `HEALTH_TZ` 当地小时 `hour`：
     $$\text{stillBase} = \begin{cases} \text{base.stillAm} \ ?? \ \text{base.stillPm}, & \text{hour} < 14 \\ \text{base.stillPm} \ ?? \ \text{base.stillAm}, & \text{hour} \ge 14 \end{cases}, \qquad \text{sleepBase} = \text{base.sleepHr} \ ?? \ \text{resting}$$
   - 若 `stillBase == null` 或 `sleepBase == null` 或 $\text{stillBase} \le \text{sleepBase} + 3$，放弃推算，落入 `stress_unavailable`（耗电 `low_intensity_drain_per_minute`）。
   - 否则计算心率压力分 $s_{\text{hr}}$：
     $$s_{\text{hr}}(\text{HR}) = \begin{cases} T \cdot \max\!\left(0,\ \dfrac{\text{HR} - \text{sleepBase}}{\text{stillBase} - \text{sleepBase}}\right), & \text{HR} \le \text{stillBase} \\[10pt] T + (100 - T) \cdot \min\!\left(1,\ \dfrac{\text{HR} - \text{stillBase}}{\Delta_{\text{span}}}\right), & \text{HR} > \text{stillBase} \end{cases} \qquad (\Delta_{\text{span}} = 22)$$
   - **90 分钟 HRV 滑窗融合**：维护按时间升序的 `recentHrvs`，在每拍开始时用严格 **`t - recentHrvs[0][0] >= 90 * 60000`** 弹出过期项（**必须用 `>=` 而非 `>`，保证边界处与切分粒度完全无关**）。若最新一条 HRV 处于保持窗 $t < t_{\text{hrv,last}} + \text{hrv\_hold\_minutes} \cdot 60000$ 且 `base.dayHrv > 0`：
     $$\text{med}_3 = \operatorname{median}(\text{recentHrvs.slice}(-3).\text{values})$$
     $$s_{\text{hrv}} = \operatorname{clamp}\!\left(T - \Delta_{\text{half}} \cdot \log_2\!\left(\frac{\text{med}_3}{\text{base.dayHrv}}\right),\ 0,\ 100\right) \qquad (\Delta_{\text{half}} = 50)$$
     $$s_{\text{eff}} = \operatorname{clamp}\!\left((1 - w_{\text{hrv}})\,s_{\text{hr}} + w_{\text{hrv}}\,s_{\text{hrv}},\ 0,\ 100\right) \qquad (w_{\text{hrv}} = \text{inferred\_hrv\_share} = 0.30)$$
     否则 $s_{\text{eff}} = \operatorname{clamp}(s_{\text{hr}}, 0, 100)$。标记 `inferred = true`。

### 4.3 统一局部平滑充放电映射

设过渡半宽 $w = \text{stress\_transition\_half\_width}$（默认 `5`）：
$$q = \operatorname{clamp}\!\left(\frac{s_{\text{eff}} - T + w}{2w},\ 0,\ 1\right)$$
$$c = (1 - q) \cdot k_{\text{rest}} \cdot \max(0,\ T - s_{\text{eff}}), \qquad d = q \cdot k_{\text{stress}} \cdot s_{\text{eff}}$$
- **状态归类（含满电纯放松保护）**：
  $$\text{isRest} = \begin{cases} c > 0, & d = 0 \\ c \cdot G(L) - d \cdot H(L) > 0, & d > 0 \end{cases}$$
  （当 $L \ge S$ 且 $f_c = 0$ 时，纯放松区间 $d = 0, c > 0$ 的真实净速率为 `0`，单独以 $d = 0 \implies c > 0$ 判定可避免满电纯放松被误归入 `stress`。）
- **`inferred` 与 `high_stress` 事件口径**：
  - `inferred = true` 时记为 `inferred_rest_recovery` / `inferred_stress`，**同步计入 `estimation`、`daily[].estimated_minutes` 与曲线的 `estimated` / `interval_estimated` 标记，但不生成 `data_gap` 事件**（`isEstimated` 与 `gapReason` 解耦）。
  - `high_stress` 事件标志必须严格限定为 **`state === "stress" && stressFresh && lastStress[1] >= high_stress_level`**——仅由原生清醒压力触发，明确排除 `activity`（V2 延迟清 `lastStress`，严禁沿用 V1 仅判 `!unworn && stressFresh` 导致运动期误报 `high_stress`）、`post_workout_recovery`、`sleep_recovery`、`nap_recovery`、`unworn`/`unworn_extended`/`sync_gap` 以及 `inferred_stress`。

---

## 五、状态优先级、三段对称解析积分与网格无关边界清单

### 5.1 区间状态判定优先级（从高到低取首条成立）

静默定义：`silent = !hrFresh && !stepFresh && !calBucketFresh`；连续静默时长 `silentMin = (t - silentSince) / 60000`。

1. **`sync_gap`**：`silentSince != null && silentMin >= unworn_max_minutes && coverage?.status !== "missing"` → $c=0,\ d=\text{low\_intensity\_drain\_per\_minute}$（`gapReason = "sync_gap"`，记 `data_gap` 事件并计入 `estimated`）；
2. **`unworn_extended`**：`silentSince != null && silentMin >= unworn_max_minutes && coverage?.status === "missing"` → $c=0,\ d=\text{extended\_unworn\_drain\_per\_minute}\ (0.008)$（手环已证实无佩戴超过 5 小时；`gapReason = null`，**在 `events` 中归入 `unworn` 事件且计入 `estimation` / `daily[].estimated_minutes` / 曲线 `estimated`**）；
3. **`unworn`**：`silentSince != null && silentMin >= unworn_min_minutes && coverage?.status !== "observed"` → $c=0,\ d=0$（`events` 归 `unworn`，不计入 `estimated`）；
4. **`sleep_recovery`**：主夜睡眠会话内且当前阶段不是 `awake_min` → 若 `hrFresh` 则沿用现有 `resting` 存在性与 `max_heart_rate > resting` 校验（缺基线仍返回 `uncomputable`，与 V1 降级语义一致）；随后按第二节公式计算 $c_{\text{sleep}}(t),\ d=0$（即使单分钟心率短暂缺失也正常充电）；
5. **`nap_recovery`**：满足 2.3 节 `inNap`（独立非全清醒小睡会话内且当前阶段不是 `awake_min`）→ 按 2.3 节计算 $c_{\text{nap}},\ d=0$（仅记 `contributions`，不新增 `events` 类型）；
6. **`heart_rate_missing` / `heart_rate_unavailable`**：`!hrFresh` → $c=0,\ d=\text{low\_intensity\_drain\_per\_minute}$（记 `data_gap` 与 `estimated`）；
7. **`activity`**：满足 3.2 节活动条件 → $c=0,\ d=d_{\text{activity}}$（`events` 记 `activity`）；
8. **`post_workout_recovery`**：$t < \text{cooldownUntil}$ → $c=0,\ d=\text{post\_workout\_drain\_per\_minute}$（仅记 `contributions`，不记 `data_gap`、不计入 `estimated`）；
9. **压力 / 休息分支**：按第四节输出 `rest_recovery`、`stress`、`inferred_rest_recovery`、`inferred_stress` 或 `stress_unavailable`（仅 `stress_unavailable` 记 `data_gap`；`inferred_*` 计入 `estimated` 但不记 `data_gap`）。

> **`events` 类型集合向后兼容**：保持 `["sleep", "activity", "unworn", "data_gap", "high_stress"]` 五类不变；实现中显式拆分 `gapReason`（驱动 `data_gap` 事件）与 `isEstimated`（驱动 `estimation` / `daily[].estimated_minutes` / 曲线 `estimated` 标记）。

### 5.2 三段对称解析闭式积分（`integrateBodyBattery`，含退化边界与浮点双守卫）

记 $M = \text{min\_level}$、$L_{\max} = \text{max\_level}$，**优先保 $S$ 以防反序配置误抬高饱和点**：
$$S = \operatorname{clamp}(\text{charge\_saturation\_target},\ M,\ L_{\max}), \qquad K = \operatorname{clamp}(\text{drain\_damping\_knee},\ M,\ S)$$
$f_c = \text{charge\_saturation\_floor}$、$f_d = \text{drain\_damping\_floor}$。退化安全阻尼函数定义为：

$$G(L) = \begin{cases} f_c, & S \le M \\ f_c + (1 - f_c)\max\!\left(0,\ \dfrac{S - L}{S - M}\right), & S > M \end{cases}, \qquad H(L) = \begin{cases} 1, & K \le M \\ f_d + (1 - f_d)\min\!\left(1,\ \max\!\left(0,\ \dfrac{L - M}{K - M}\right)\right), & K > M \end{cases}$$

令 $g_1 = \dfrac{1-f_c}{S-M}$（$S \le M$ 时为 0）、$g_0 = f_c + g_1 S$；$h_1 = \dfrac{1-f_d}{K-M}$（$K \le M$ 时为 0）、$h_0 = f_d - h_1 M$。**仅构建宽度严格 `hi > lo` 的有效线性 ODE 区段**（天然消除 $K=M$、$S=M$、$K=S$、$S=L_{\max}$ 等全部退化分支，最多 3 段）：

| 有效条件 | 区段 $[lo, hi]$ | 斜率 $a$ | 截距 $b$ |
| --- | --- | --- | --- |
| `K > M` | Region 0：$[M,\ K]$ | $-c\,g_1 - d\,h_1$ | $c\,g_0 - d\,h_0$ |
| `S > K` | Region 1：$[K,\ S]$ | $-c\,g_1$ | $c\,g_0 - d$ |
| `L_max > S` | Region 2：$[S,\ L_{\max}]$ | $0$ | $c\,f_c - d$ |

- **统一定向与区段选择**（剩余时长 $\tau > 0$，每步先令 $L = \operatorname{clamp}(L, M, L_{\max})$）：
  1. 用全局连续函数求方向速率 `dirRate = c * G(L) - d * H(L)`；若 $|\text{dirRate}| \le 10^{-15}$、或 `dirRate > 0 && L >= L_max`、或 `dirRate < 0 && L <= M`，立即终止；
  2. 按方向选有效区段：**`dirRate > 0` 选满足 `lo <= L < hi` 的区段，`dirRate < 0` 选满足 `lo < L <= hi` 的区段**（严格保证运动目标边界 $B \ne L$，杜绝死循环与相邻区段 1 ULP 符号打架）；
  3. 取区段瞬时速率 $r_0 = aL + b$；若 $|r_0| \le 10^{-15}$ 或 $r_0 \cdot \text{dirRate} \le 0$，终止；目标边界 $B = hi$（若 $\text{dirRate} > 0$）否则 $lo$。
- **单段闭式推进（含 `log1p` 浮点双守卫）**：
  - 穿越时刻 $t_{\text{cross}}$：
    - 当 $|a| \le 10^{-15}$：$t_{\text{cross}} = (B - L) / r_0$；
    - 当 $a < 0$：令 $r_B = aB + b$、$\text{ratio} = \dfrac{a(B - L)}{r_0}$；**必须同时满足 `r_B * r_0 > 0 && ratio > -1`** 才计算 $t_{\text{cross}} = \dfrac{1}{a}\operatorname{log1p}(\text{ratio})$，否则 $t_{\text{cross}} = +\infty$（float64 下即使 `r_B * r_0 > 0`，平衡点紧贴 $B$ 时仍可能因舍入路径不同出现 `ratio = -1.0000000000000002` 使 `log1p` 返回 `NaN`，双守卫可 100% 免疫）；
  - 若 `Number.isFinite(t_cross) && t_cross > 0 && t_cross < tau`：置 $L \leftarrow B$、$\tau \leftarrow \tau - t_{\text{cross}}$，进入下一有效区段继续（最多迭代 `regions.length` 次）；
  - 否则按剩余 $\tau$ 一步积分完成：
    $$L_{\text{end}} = \begin{cases} L + r_0 \tau, & |a| \le 10^{-15} \\ L + \dfrac{r_0}{a}\operatorname{expm1}(a\tau), & a < 0 \end{cases}$$
  - 最终截断到 $[M, L_{\max}]$。当 $f_d = 1$ 时严格退化为现行单饱和闭式公式。

### 5.3 完整 `next` 事件切分点清单与流式循环顶部拉取顺序

#### 5.3.1 流式主循环顶部顺序铁律（防 `pump()` `splice` 裁丢跨午夜入睡首拍样本）

为避免 `feed({ wakingDate })` 触发 `pump()` 时 `splice(0, hrIndex)` / `splice(0, hrvIndex)` 永久裁掉入睡精确拍（如 `23:30:00`）的样本，主循环每步顶部必须按以下固定顺序执行：
1. 若 `t === midnightMs`：先无条件结算前日 `dayAcc` 推入 `hist.days` 并清空 `dayAcc`，推进 `date`、`midnightMs` 与当日 `fourteenMs`，随后若 `onCheckpoint && t < end` 写出午夜检查点（见 6.2 节）；
2. 若 `activeNightFactors && t >= activeNightFactors.lastMainEnd`：将预计算好的 `activeNightFactors.obs` 推入 `hist.nights`、记入 `recordedNightDates`，若 `wakingDate >= fromDate` 写入 `nightly_factors`，清空 `activeNightFactors`；
3. 调用 `feed({ t, date })`（此时所有样本游标仍指向 `>= t`，`splice` 绝不会删除 `>= t` 样本）；
4. 推进 `sleepIndex` 定位当前 `session` / `night`；若 `night !== null` 立即调用 `feed({ t, date, wakingDate })`，若尚未锁定该续睡链则立刻使用 `sleeps[sleepIndex..]`、`hrv[hrvIndex..]`、`heartRate[hrIndex..]` 与 `sleepStatsByDate.get(wakingDate)` 计算并锁定 `activeNightFactors`（含预计算的 `obs` 与 `lastMainEnd`）；
5. **最后**才推进 `hrIndex`、`workoutHrIndex`、`stressIndex`、`hrvIndex`、`stepIndex`、`calIndex`、`coverageIndex`、`workoutSpanIndex` 消费 `<= t` 样本并刷新过期状态与 `dayAcc`。

#### 5.3.2 完整 `next` 切分点清单（保证网格无关）

每步 `next` 取以下全部未来时刻的最小值（均严格满足 $> t$）：
1. **全局与展示边界**：`end`、下一个绘图点 `(Math.floor(t / curveMs) + 1) * curveMs`、下一个当地午夜 `midnightMs`、**下一个当地 `14:00` 时刻 `fourteenMs`**（严禁使用 `dayStart + 14*3600000`，须仿 `localDateStart` 在 `[dayStart, midnightMs]` 上用 `LOCAL_HOUR_FORMAT` 每日二分一次求精确时间戳，抗 DST 偏移）；
2. **原始样本到达**：下一条 `heartRate`、`workoutHeartRate`、`stress`、`hrv`、`steps`、`activeCalories`、`heartRateCoverage` 起止、`workouts`（已合并重叠区间）起止、`sleeps` 起点与当前会话内所有阶段起止；
3. **有效期与窗口边界**：`hrExpires`、`stressExpires`、`stepExpires`（`unworn_after_minutes` 佩戴活跃窗）、当前卡路里桶终点 `lastCal[0] + lastCal[2]`、当前步数桶终点 `lastStep[0] + lastStep[2]`（与 `stepExpires` 为两个独立边界，须同时纳入）、`hrv` 保持窗终点 `lastHrvTs + hrv_hold_minutes * 60000`、90 分钟 HRV 滑窗最老一条弹出时刻 `recentHrvs[0][0] + 90 * 60000`；
4. **状态跳变时刻**：`silentSince + unworn_min_minutes * 60000`、`silentSince + unworn_max_minutes * 60000`、`cooldownUntil`、处于 `activity` 时整型毫秒精确切分点 `t + (45 * 60000 - activeRunMs)` 与 `t + (90 * 60000 - activeRunMs)`（仅在对应值 `> t` 时纳入）。

> 在 87 天真机全量数据上已实测校验：按上述边界切分后，`curve_interval_minutes = 1` vs `60` 全部 87 天单日 `max` / `min` / `charged` / `drained` 最大误差为 **$4.63 \times 10^{-12}$**。

---

## 六、参数归属表、午夜检查点序列化与返回体诊断 Schema

### 6.1 参数归属（奥卡姆剃刀分层）与老配置兜底

- **放入根目录 [body-battery.json](../body-battery.json)**（共 **53 个键**，允许用户调参且改完即刻全史生效）：
  - 完整键表见 [body-battery-v2-plan.md](body-battery-v2-plan.md#42-标定后的-body-batteryjson-推荐配置)（已包含 `inferred_baseline_min_days`、`inferred_stress_hr_span_bpm`、`inferred_stress_hrv_halving_points`）；
  - TRIMP 系数 `trimp_coefficient_a` / `trimp_coefficient_b` 继续由根目录 [training-load.json](../training-load.json) 单源读取（纳入 `configHash`，改完自动失效缓存），不重复存两份。
  - **V1 老配置安全兜底与混跑告警**：[lib/body-battery.js](../lib/body-battery.js) 必须导出并内置完整 `DEFAULT_BODY_BATTERY_PARAMS`（含 `trimp_coefficient_a: 0.64, trimp_coefficient_b: 1.92`），在 `walkBodyBattery` 入口与入参合并并校验关键分母参数（如 `inferred_stress_hr_span_bpm > 0`），保证老宿主机挂载旧 V1 `body-battery.json` 或单测直传精简参数不产 `NaN`；同时当 `bodyBattery()` 检测到磁盘 `body-battery.json` 仍含已废弃键 `activity_drain_per_reserve` 或缺失 V2 关键键（如 `drain_damping_knee`）时，输出一次 `console.warn` 提醒升级配置，防止 V1 充电速率与 V2 低位阻尼静默混跑。
- **保留为算法内置规范常量**（论文拟合值、统计定义或防除零保护，不暴露为 JSON 旋钮）：
  - Moore et al. 2021 Table 2 系数：`1.811`、`0.02014`、`7.427e-4`、`3.5`、`60`、步频上限 `200`；
  - 稳健统计常量：`1.4826`（MAD→SD）、$\sigma_{\min}(\ln\text{HRV}) = 0.10$、$\sigma_{\min}(\text{RHR}) = 2.0\text{ bpm}$、SWC 噪声带 `-0.5 SD`、满惩罚斜坡跨度 `2.0 SD`、$M_{\text{breath}}$ 连续起扣门槛 `1.0 br/min`；
  - $M_{\text{quality}}$ 结构锚点：效率中心 `0.93`（跨度 `0.10`，截断 `[-1.0, +0.7]`）、深睡+REM 中心 `0.42`（上限 `0.55`、跨度 `0.16`，截断 `[-1.0, +0.8]`）、合成权重 `0.55 / 0.45`、生效最短睡眠 `60 min`；
  - 推算压力保护：最小基线间距 `stillBase > sleepBase + 3`、90 分钟滑窗、最近 3 点中位数、当地 `14:00` 昼夜分界、静坐采样过滤 `kcalPerMin < 0.3`、日内最少样本数（`hrAm >= 4` / `hrPm >= 4` / `stressP25 >= 6` / `dayHrv >= 2`）与夜内最少样本数（`hrv >= 3` / `hr >= 5`）；
  - 活动疲劳倍率（45m → `1.15`、90m → `1.30`）、高强度判定（`HRr >= 0.45`）与恢复债门槛（`HRr >= 0.60` 累计 $\ge 15$ min）。

### 6.2 午夜检查点新增序列化状态与缓存失效边界

为保证增量续算与全史重算**逐位一致**，午夜检查点需在 `t === midnightMs` 时**无条件先结算前日 `dayAcc` 推入 `hist.days` 并重置 `dayAcc`，再执行 `onCheckpoint`**，并在现有字段外深拷贝以下轻量状态（总增幅约 3–5 KB）：

- `hist.nights`（最多 28 条标量对象）与 `hist.days`（最多 28 条标量对象）
- `recordedNightDates`（已入窗的醒来日集合，保留最近 7 天即可防止跨午夜续睡重复入窗）
- `activeNightFactors`（若午夜时刻正处于跨午夜主夜续睡链中或链间起夜间隔中，保存该链已锁定的完整自洽快照：`{ wakingDate, chainId, lastMainEnd, sleepHrBaseline, m_night, m_hrv, m_hr, m_breath, m_quality, parasympathetic_saturation_guard, obs: { date, lnHrv, nightHr, avgBreath }, raw: { nightHrv, nightHr, avgBreath, asleepMin, efficiency, restorativeShare } }`——确保续算跳过 `(D-1).json` 前半夜样本后，`t >= lastMainEnd` 推入 `hist.nights` 与写入 `nightly_factors` 仍与冷算逐位一致）
- `recentHrvs`（最近 90 分钟内的 `[t, val]` 列表，最多 ~10 条）
- `lastCal`（`[t, kcal, bucketMs]`）与 `lastStep`（`[t, steps, bucketMs]`）
- `activeRunMs`、`activeHighIntensityMs`、`activeHadHighIntensity`、`activeInWorkout`、`cooldownUntil`（全为整型毫秒或布尔值）
- `currentNapStart`、`napCharged`
- **流式缓冲与缓存失效补齐**：
  - `summarizeDayExtract` 必须将 `hrv`、`activeCalories`（含 `t + calBucketMs`）、`steps`（补充 `t + stepBucketMs`）、`workoutSpans`（`start`/`end`）、`sleepStats` 全部纳入 `maxTs` / `minTs` / `maxEnd`；
  - `bodyBatteryFeed` 的 `starved()` / `pump()` 须同步纳入 `hrv`、`activeCalories`、`workoutSpans` 三个游标；`resume` 过滤中 `workoutSpans` 按 `span.end > checkpointMs`（同 `heartRateCoverage`），`hrv` / `activeCalories` 按 `pair[0] >= checkpointMs`；
  - `configHash` 必须包含版本前缀 `"bb-v2"`、`body-battery.json` 原文、`heart-rate.json` 原文、`training-load.json` 原文、`JSON.stringify(sleepParams)` 与 `JSON.stringify(readProfile(dataDir))`（用内容序列化而非仅 stat 指纹，确保快速覆写与单测 `fs.readFileSync` mock 均准确失效缓存）。

### 6.3 返回体新增诊断块精确 Schema（向后兼容只读扩展）

为保证 `bodyBattery()` 返回契约明确且增量续算与全史冷算逐字段一致，新增两个顶层只读诊断块：

1. **`nightly_factors`**（数组，按 `date` 升序，仅包含 `date >= fromDate` 的主夜睡眠记录；在主夜结束 `t >= activeNightFactors.lastMainEnd` 及循环收尾仍处于进行中主夜时写入，保证 `days = 1` 跨午夜续算不漏当夜）：
   ```json
   [
     {
       "date": "2026-12-20",
       "multiplier": 0.951,
       "factors": {
         "hrv": 1.0,
         "heart_rate": 1.0,
         "breath_rate": 1.0,
         "quality": 0.951
       },
       "observations": {
         "hrv_ms": 78.4,
         "heart_rate_bpm": 54.2,
         "breath_rate_brpm": 15.1,
         "asleep_minutes": 420.0,
         "efficiency": 0.942,
         "restorative_share": 0.398
       },
       "parasympathetic_saturation_guard": false,
       "provisional": false
     }
   ]
   ```
   - 数值取整：`multiplier`、`factors.*`、`efficiency`、`restorative_share` 使用 `round3`；`observations.hrv_ms` / `heart_rate_bpm` / `breath_rate_brpm` / `asleep_minutes` 使用 `round1`；缺失观测值为 `null`；仅当 `end` 时刻尚无醒后观测越过该主夜终点（`end <= lastMainEnd`）时 `provisional: true`（否则 `false`）。

2. **`balance_diagnostics`**（对象，严格基于已输出的展示窗口 `daily` 与当前有效因果基线即时汇总，**不依赖额外跨全史检查点累计状态**，天然 100% 满足续算一致）：
   ```json
   {
     "window_days": 7,
     "avg_charged": 38.2,
     "avg_drained": 37.9,
     "avg_net": 0.3,
     "floor_days": 0,
     "adaptive_stress_threshold": 30.5,
     "baselines_ready": {
       "night_hrv": true,
       "night_hr": true,
       "night_breath": true,
       "rhr": true,
       "stress_threshold": true,
       "inferred_stress": true
     }
   }
   ```
   - 口径说明：`avg_charged` / `avg_drained` / `avg_net` 为展示窗口 `daily` 的按日均值（`round1`，无日记录时为 `null`）；`floor_days` 为窗口内 `day.min <= params.min_level + 1` 的天数；`adaptive_stress_threshold` 为 `end` 时刻实际生效的清醒静息阈值 $T$（`round1`）；`baselines_ready` 为 `end` 时刻各因果滚动基线是否已达对应最小有效天数门槛（布尔值）。
