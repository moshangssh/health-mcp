# health-mcp 本轮改造审查修复方案

日期：2026-12-18。依据：对当前工作区未提交改造（`intraday` 自适应分时视图、`series` 时间窗与指标过滤、睡眠 `sampled_vitals` 反查、`main_sleep_min` / `latest_main_sleep`、MCP 紧凑 JSON 与契约描述，以及 `sleep.json` / `intraday.json` / Docker / README 同步改动）的逐行审查与真实数据实测。行号均为当前工作区实际行号，基线测试 `npm run check && npm test` 为 122/122 通过。

> 执行状态（2026-12-18）：已按推荐选项落地全部修复（问题 1 选 **b**、问题 3 决策点 1/2 均选 **a**、问题 4 选 **a**，以及问题 2/5/6/7）。

修复原则（沿用既定规则）：第一性原理、奥卡姆剃刀；正向编程，不引入冗余抽象或未提出的功能；非法/冲突参数明确失败、不静默吞掉；可调参数集中在项目根目录 JSON 参数文件；改动最小化且与现有风格一致。

分组：

- **建议直接修复**：问题 2、问题 5、问题 6、问题 7
- **需用户决策**：问题 1、问题 3、问题 4（涉及配置升级策略或查询契约口径，先拍板再动代码）
- **暂不修 / 仅记录注意点**：问题 8

---

## 一、建议直接修复

### 问题 2：`resolution: "raw"` 与 `bucket_minutes` 同时传入时，`intraday` 与 `series` 行为矛盾且前者跳过校验

**根因**：
- `intraday` 分支（`health-server.js:1937-1938`）：先判断 `const raw = args.resolution === "raw"`，为真时直接跳过 `resolveStepMinutes`，导致 `bucket_minutes` 被静默忽略——甚至传 `bucket_minutes: 0` 都不报错。
- `series` 分支（`health-server.js:1953-1954`）：写的是 `const downsample = args.resolution === "auto" || args.bucket_minutes !== undefined`，导致 `bucket_minutes` 反向覆盖 `resolution: "raw"`，返回 `resolution: "custom"`。
- 实测结果：
  - `{ data_type: "intraday", resolution: "raw", bucket_minutes: 10 }` → `{ resolution: "raw", step_min: null }`
  - `{ data_type: "intraday", resolution: "raw", bucket_minutes: 0 }` → 不报错，返回 `{ resolution: "raw", step_min: null }`
  - `{ data_type: "series", resolution: "raw", bucket_minutes: 10 }` → `{ resolution: "custom", step_min: 10 }`

**修复方案**：
在 `readHealthToolResult` 校验参数处（或抽取到 `intraday`/`series` 共用的分辨率解析函数）显式拒绝冲突组合：
```js
if (args.resolution === "raw" && args.bucket_minutes !== undefined) {
  throw new Error("bucket_minutes cannot be used when resolution is raw");
}
```
同时确保 `bucket_minutes !== undefined` 在任何分支都会校验 `1..1440` 正整数。

**预期行为变化**：`intraday` 与 `series` 在 `{ resolution: "raw", bucket_minutes: ... }` 时均明确报错（MCP 返回 `isError: true`），不再静默按不同优先级各自兜底。

**测试影响**：现有测试不涉及该冲突组合，全部保持通过；新增 `intraday` / `series` 传入 `{ resolution: "raw", bucket_minutes: 10 }` 与 `bucket_minutes: 0` 的 `assert.throws` 用例。

---

### 问题 5：`parseQueryTimestamp` 拒绝合规 ISO 8601 微秒/空格变体与 `metrics` Schema 缺 `minItems`

**根因**：
- `parseQueryTimestamp`（`health-server.js:1101`）的 `isoWithZone` 正则把小数秒限死为 `(?:\.\d{1,3})?`、分隔符限死为 `T`：Python `datetime.isoformat()` 常见的 `.123456Z` 或 `2026-09-05 10:00:00+08:00` 均被拒绝（已实测报错），而 V8 `Date.parse` 原生支持这两种格式。
- MCP 工具 Schema（`health-server.js:2022`）定义为 `z.array(z.enum(ALL_METRIC_KEYS)).optional()`，缺少 `.min(1)`，JSON Schema 未向客户端声明非空约束，只能靠运行时 `resolveRequestedMetrics` 报错。

**修复方案**：
1. `isoWithZone` 放宽为 `/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i`。
2. `metrics` 的 Zod Schema 改为 `z.array(z.enum(ALL_METRIC_KEYS)).min(1).optional()`。

**预期行为变化**：合法的微秒级/空格分隔带时区 ISO 时间戳可正常解析；客户端在工具 Schema 中即可看到 `metrics` 需至少 1 项。

**测试影响**：现有测试保持通过；新增微秒 ISO 与空格+时区 ISO 的解析测试。

---

### 问题 6：无条件计算 `summaries` 导致 `sleep.json` 重复读盘，以及 `collectVitalsPool` 缺少跨度上限

**根因**：
- `readHealthToolResult`（`health-server.js:1905`）对所有 `data_type` 无条件执行 `records.map(dailySummary)`；而 `dailySummary`（`:765`）每条记录都调用 `classifySleepSessions` → `readSleepParams()` 同步读盘 `sleep.json`。查询 62 天 `intraday` / `series` / `sleep` 时，会同步 `readFileSync("sleep.json")` 62~125 次（其中 `intraday` / `series` / `sleep` / `workouts` / `body_battery` / `training_load` 根本不用 `summaries`）。
- `collectVitalsPool`（`health-server.js:840-853`）在 `classifySleepSessions` 之前遍历全部会话（包括不输出 `sampled_vitals` 的小睡），且 `while (date <= endDate)` 没有天数上限，若落盘存在异常起止时间（如 `1970-01-01` 到 `2026-09-06`），会触发数万次 `fs.existsSync`。
- `formatDownsampleNote`（`health-server.js:1262`）硬编码了 `<=120 min`，未取 `intraday.json` 的第一档阈值。

**修复方案**：
1. 仅在 `current_status`、`steps`、`heart_rate`、`daily_summary`、`all` 时计算 `summaries`；`classifySleepSessions(sessions, params = readSleepParams())` 支持由调用方单次读盘后传入，避免 62 天循环重复读 `sleep.json`。
2. `collectVitalsPool` 只为非小睡会话回溯跨日样本，并限制单段睡眠回溯跨度（如超过 2 天或直接按合理上限跳过异常跨度，防止坏数据拖死读取）。
3. `formatDownsampleNote` 从配置读取 `step_minutes === 1` 对应的 `max_span_minutes`（若配置里无 1 分钟档则仅提示 `resolution='raw'`）。

**预期行为变化**：功能输出不变（除调过 `intraday.json` 第一档阈值时 `note` 文本同步跟随）；62 天查询的同步磁盘 I/O 显著下降。

**测试影响**：现有测试保持通过；若测 `intraday.json` 热加载，可一并断言 `note` 跟随配置更新。

---

### 问题 7：补齐本轮改造的测试缺口并清理 mock 泄漏

**根因**：
- `health-server.test.js:2465-2483` 中，测试 `hr_curve_interval_minutes: 30` 热加载后用 `t.after()` 还原 `fs.readFileSync` mock，导致紧随其后的 `emptyNight` 子用例仍在 mock 生效期运行（因此断言了 `hr_curve_step_min: 30` 而非真实配置 `15`），形成隐式耦合。
- 以下新增路径缺少测试覆盖：
  1. `sleep.json` 缺少或非法 `hr_curve_interval_minutes`；
  2. `{ resolution: "raw", bucket_minutes: ... }` 冲突（`intraday` 与 `series`）；
  3. `series` 传入 `resolution: "auto"` / `bucket_minutes`；
  4. 单边 `from`（默认到 `now`）与单边 `to`（默认从当日零点起）；
  5. `sleep` 跨午夜回溯前一日文件时，验证 `last_ingest_at` 不被前一日文件污染；
  6. `intraday.json` 配置热加载生效；
  7. `current_status` 在“有起夜续睡”与“无午睡”场景下 `latest_main_sleep` 与 `sleep_detail` 行为。

**修复方案**：在 `health-server.test.js:2471` 后立刻调用 `configRead.mock.restore()`，并按上述 7 项补齐针对性单元测试。

---

## 二、需用户决策

### 问题 1：`sleep.json` 缺少或非法 `hr_curve_interval_minutes` 时静默产出 `t: null`（高优先级）

**根因**：
`sleepSessions`（`health-server.js:984`）直接读取 `const intervalMinutes = readSleepParams().hr_curve_interval_minutes;`，无默认值也无校验。`docker-compose.yml:18` 挂载宿主机 `./sleep.json:/app/sleep.json:ro`，现有部署升级镜像后若宿主机 `sleep.json` 尚未补入该字段，或被误配为 `<= 0`：
- `stepMs = undefined * 60000 = NaN`（或 `0`）；
- `buildSleepHrCurve`（`:912`）算出 `bucketMs = NaN`，所有样本静默塌缩进单个桶；
- 实测返回：`hr_curve_step_min` 消失，`hr_curve: [{"t":null,"hr":55,"min":50,"max":60,"n":2}]`，全程无报错，且与 `README.md:90` 声称的「默认 15 分钟」矛盾。

**方案选项**：
- **a. 明确校验失败（fail-fast）**：要求 `hr_curve_interval_minutes` 必须是 `1..1440` 的安全整数，缺失或非法直接 `throw new Error("sleep.json hr_curve_interval_minutes must be an integer between 1 and 1440")`；同步把 `README.md:90` 里的「默认 15 分钟」改为「自带配置为 15 分钟，缺失或非法将报错」。最契合本仓库「不写隐式兜底」原则，宿主机漏改配置会立刻暴露而非静默降级。
- **b. 缺省回退 15，非法值报错**：`raw === undefined ? 15 : raw`，再校验 `1..1440` 正整数。优点是老宿主机忘记改 `sleep.json` 也能无缝平滑升级，与 `README.md:90` 现有文案一致；代价是引入了一处隐式默认值（若用户误删字段不会报错）。
- **建议**：按部署安全优先选 **b**（仅缺省时默认 15，显式配错如 `0`/`"15"`/负数仍严格报错）；若坚持与 `body-battery.json` 一致的零默认值哲学，选 **a** 并更新 README。

**预期行为变化**：彻底消除 `t: null` 静默数据损坏；按所选方案决定缺失字段是平滑使用 15 还是直接报错。

**测试影响**：新增 `sleep.json` 缺失与非法 `hr_curve_interval_minutes` 的单元测试。

---

### 问题 3：`current_status` 的 `latest_main_sleep` 被续睡遮蔽且无午睡时重复序列化整晚 `hr_curve`

**根因**：
`readHealthToolResult`（`health-server.js:1908-1920`）中：
1. `latest_main_sleep` 取 `sleep.find((session) => session.type === "sleep") || null`。由于起夜续睡经 `classifySleepSessions` 归为 `type: "sleep"` 且结束更晚、排在最前，在仓库真实数据 `data/2026-10-01.json`（主夜 `03:37–08:35` 274 分钟 + 续睡 `09:57–10:29` 32 分钟，原始标签 `nap`）上实测：`latest_sleep` 和 `latest_main_sleep` **都是 32 分钟续睡**（`deep/light/rem` 全 `null`），而 `sleep_stats` 指向 274 分钟主夜报——真正的主夜睡眠在 `current_status` 中完全消失。
2. `current_status` 默认 `sleep_detail = "curve"`，且无午睡时 `latest_sleep === latest_main_sleep`。在 `data/2026-09-28.json` 实测：`current_status` 体积从 `sleep_detail: "summary"` 的 **2,292 B** 膨胀到 **4,940 B**，超过 53% 都是两份完全一模一样的 28 点 `hr_curve`。

**决策点 1（`latest_main_sleep` 遇到续睡时怎么选）**：
- **a. 优先选非续睡主段**：`sleep.find((s) => s.type === "sleep" && !s.continuation_of) || sleep.find((s) => s.type === "sleep") || null`。在 `10-01` 这类日子里，`latest_sleep` 给出刚结束的 32 分钟续睡，`latest_main_sleep` 给出带完整分期的 274 分钟主夜睡眠，且与 `sleep_stats` 完美对齐；只有在没有非续睡主段时才回退。
- **b. 维持现状（`s.type === "sleep"`）**：保持续睡也是主睡眠的语义，但需在 README 和工具描述中写明有续睡时 `latest_main_sleep` 只代表最后一段续睡、查整晚看 `sleep` 或 `daily_summary.sleep.main_sleep_min`。
- **建议**：**a**。`latest_main_sleep` 的存在价值就是不被短片段遮蔽，a 让它在「午睡」和「短续睡」两种场景都成立。

**决策点 2（`current_status` 的默认 `sleep_detail` 与去重）**：
- **a. `current_status` 默认 `sleep_detail: "summary"`**（仅当调用方显式传 `sleep_detail: "curve"` 时带 `hr_curve`），`sleep` 与 `all` 保持默认 `"curve"`。最贴合 `current_status`「紧凑当前状态」的定位，体积立即腰斩以上；要看整晚曲线时调用 `sleep` 或显式传 `sleep_detail: "curve"`。
- **b. 维持 `current_status` 默认 `"curve"`，但只在 `latest_sleep` / `latest_main_sleep` 不相同时各带，或仅由 `latest_main_sleep` 携带曲线**。缺点是字段结构随当天有没有午睡而变化，反而不如统一规则清晰。
- **c. 维持现状**：接受无午睡时多出 ~2.5 KB 重复曲线（总计约 5 KB，对上下文压力不算大）。
- **建议**：**a**（若希望 `current_status` 一把拿到整晚曲线不想多调一次工具，则选 **c**）。

**预期行为变化**：按所选组合更新 `README.md` 与 `HEALTH_READ_DESCRIPTION` / `sleep_detail` schema 描述。

**测试影响**：新增 `current_status` 在续睡日与无午睡日的断言；若选决策点 2 的 a，需显式断言 `current_status` 默认省略 `hr_curve`、传 `sleep_detail: "curve"` 时返回。

---

### 问题 4：`series` / `intraday` 按 `from`/`to` 查跨午夜区间数据时，相邻日文件中的事件不可见

**根因**：
`parseTimeWindow`（`health-server.js:1135-1143`）仅加载 `[startDate, endDate]` 对应的日文件。但落盘规则是：
- `sleep_sessions` / `sleep_stats` 按**醒来日**落盘：查询 `2026-09-05 23:00`～`23:59` 时，`23:10–06:30` 的睡眠存在 `2026-09-06.json`，根本未加载，尽管 `filterSleepSessionEntries`（`:1219-1228`）特意写了重叠判断，结果仍为空（已实测）。
- `workouts` 按**开始日**落盘：跨午夜运动 `23:30–00:30` 在只查次日 `00:00–02:00` 时同理不可见。
- 次要细节：
  - `sleep_stats`（`:1213-1216`）仅按 `timestamp`（醒来上报时刻）过滤，未按 `[fall_asleep_time, wakeup_time]` 区间重叠过滤，查夜间窗口时会出现 `sleep_sessions` 有而 `sleep_stats` 无。
  - `heart_rate_coverage` 为半开区间 `[timestamp, end_time)`，闭区间判重 `startMs <= window.toMs && endMs >= window.fromMs`（`:1209`）会把紧贴左右边界的相邻段也带进来。

**方案选项**：
- **a. 文档化“按日文件窗口查询”的边界 + 修正两处过滤器细节**：
  - 明确说明 `series`/`intraday` 返回结构按日文件组织，只读 `[startDate, endDate]` 的日文件（查跨午夜睡眠/运动需把醒来日/开始日含进 `from`/`to`）；
  - 只修两处局部准确性：`heart_rate_coverage` 改为半开重叠 `startMs < window.toMs && endMs > window.fromMs`；`sleep_stats` 在有 `fall_asleep_time` 时按区间重叠过滤。
  - 改动最小、不改变 `series`/`intraday` 每条记录对应一个日文件的结构，也不会因为多读邻日文件引发 `days` / `last_ingest_at` 归属混乱。
- **b. 显式 `from`/`to` 且请求了区间类指标时，额外向前后各探一天日文件并只取重叠条目**：跨午夜体验更完整，但需要决定跨日条目挂在哪个 `date` 下（如果挂到 `endDate + 1`，返回数组会出现超出 `from`/`to` 范围的日期；如果拼进当天 `date`，又破坏了“每项忠实反映该日文件”的语义）。
- **建议**：**a**。结构干净、无语义歧义；若将来真需要“跨午夜睡眠+心率联合视图”，走 `sleep`（已自带跨午夜反查 `sampled_vitals`）或扩大 `from`/`to` 覆盖两天即可。

**预期行为变化**：选 a 时，`heart_rate_coverage` 不再多带边界外相邻段，`sleep_stats` 夜间子窗过滤与 `sleep_sessions` 一致，README 写清跨午夜日文件边界。

**测试影响**：新增半开边界 `heart_rate_coverage` 与 `sleep_stats` 区间过滤测试。

---

## 三、暂不修 / 仅记录注意点

### 问题 8：低影响边缘情况

1. **`localClock` 在含夏令时的 `HEALTH_TZ` 换时日偏差 1 小时**：`parseQueryTimestamp`（`health-server.js:1099`）使用 `localDateStart(dateStr) + ((hour * 60 + minute) * 60 + second) * 1000`。默认 `Asia/Shanghai` 无夏令时，完全精确；若未来部署到欧美夏令时区，需改用与 `localDateStart` 同思路的本地时钟二分反解。
2. **`readHealthRecords` 仍用系统时区 `setDate`**：`health-server.js:729-731` 用 `dateValue.setDate(...)`，而 `parseTimeWindow` 用 `addDays(today, -index)`。容器为 UTC + `HEALTH_TZ=Asia/Shanghai` 时两者等价；后续顺手可统一成 `addDays(formatLocalDate(now), -index)`。
3. **`downsampleNumericSamples` 丢弃 `steps` 零值样本**：`health-server.js:1240` 的 `if (key !== "temperature" && value <= 0) continue` 会过滤 `steps` 的 `0` 值桶。当前真实手环数据本身不上传 0 步桶，且与 `extractBodyBatterySamples` 一致，暂无实际影响；若未来接入会上传 0 步静止桶的设备，需区分 `steps`（允许 `>= 0`）与生理哨兵（`> 0`）。
4. **`intraday` 仅查非数值指标时的元信息**：例如传 `metrics: ["workouts"]` 时，返回仍含 `step_min` 与 `"Aggregated into ... buckets"` 的 `note`。属于非典型用法（`intraday` 定位是数值曲线），当前不值得为此增加分支复杂度。

---

## 附：实施顺序与验收清单

1. **待确认决策**：确认 **问题 1**（a 还是 b）、**问题 3**（决策点 1 与决策点 2）、**问题 4**（a 还是 b）。
2. **代码改动**（集中在 [health-server.js](../health-server.js)）：
   - 先落配置与参数校验（问题 1、问题 2、问题 5）；
   - 再改 `current_status` / `collectVitalsPool` / `summaries` 按需计算与过滤器细节（问题 3、问题 4、问题 6）。
3. **文档同步**：按最终决策微调 [README.md](../README.md) 与 `HEALTH_READ_DESCRIPTION` / Zod `.describe`。
4. **测试补齐与回归**（[health-server.test.js](../health-server.test.js)）：
   - 清理 `configRead` mock 作用域；
   - 补齐问题 1~7 的全部新增用例；
   - 运行 `npm run check && npm test` 全绿，并用仓库内 `data/2026-09-27.json` ~ `2026-10-01.json` 复核 `current_status`、`sleep`、`intraday`、`series` 输出。
