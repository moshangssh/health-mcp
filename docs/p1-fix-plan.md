# health-mcp P1 缺陷修复落地方案

日期：2026-12-19。依据：代码审查实测复现 + 源码/依赖（`@modelcontextprotocol/sdk@1.29.0`）逐行核查；基线检查 `npm run check && npm test` 为 122/122 全绿。

> 归档说明：本文为模块化拆分前（单文件 `health-server.js` 时期）的 P1 修复方案记录，文中 `health-server.js` 行号链接指向拆分前代码；各项修复已落地，对应实现现已拆分至 `lib/` 与 `shared/http-runtime.js`。

修复原则（沿用 [health-mcp-fix-plan.md](health-mcp-fix-plan.md) 与 [intraday-review-fix-plan.md](intraday-review-fix-plan.md) 既定规则）：第一性原理、奥卡姆剃刀；正向编程，不写无意义的防御性样板与静默兜底；可调参数集中在项目根目录 JSON 参数文件，不引入未要求的新功能；改动保持最小且向后兼容既有契约。

分组总览：

- **建议直接修复（无语义分歧）**：P1-1、P1-3、P1-4、P1-5（含 `timingSafeEqual` / 端口说明对齐 / systemd 降权）
- **含决策点（推荐项明确，确认后直接落地）**：P1-2（损坏日文件处理策略）

---

## 一、P1-1：`training_load` 按 `activity` 筛选时，`workouts` 明细与统计漏过滤

### 1. 现象与根因

位置：[health-server.js](../health-server.js#L1844-L1906)

`trainingLoad()` 在构造返回体时：
- L1844 已按 `activity` 正确筛选了日序列 `full`（`activity === null ? computed.methods[method].all : (computed.methods[method].activities[activity] ?? [])`）；
- 但 L1847 的 `windowWorkouts` 直接过滤 `computed.workouts`，L1874 的 `metadata.workouts_in_history` 直接取 `computed.workouts.length`，L1905 的 `workouts` 明细直接映射 `windowWorkouts`。

**已复现结果**：库内同日含 `running` 与 `cycling` 两场运动，调用：
```js
trainingLoad(dir, 3, { activity: "running", training_load_detail: "workouts" }, now)
```
实际返回：
- `activity`: `"running"`
- `daily` / `summary` / `window_load`: 仅包含 `running`
- `metadata.workouts_in_history`: `2`（错误，混入了 `cycling`）
- `metadata.workouts_in_window`: `2`（错误，混入了 `cycling`）
- `workouts`: `[{ type: "cycling", ... }, { type: "running", ... }]`（错误，泄露了其他运动明细）

### 2. 字段语义界定

当调用方传入 `activity`（如 `"running"`）时：
- `scopedWorkouts` = `activity === null ? computed.workouts : computed.workouts.filter((w) => w.activity === activity)`
- `windowWorkouts` = `scopedWorkouts.filter(inWindow)`
- `metadata.workouts_in_history` = `scopedWorkouts.length`（当前筛选范围的历史运动总数）
- `metadata.workouts_in_window` = `windowWorkouts.length`（当前筛选范围的窗口内运动数）
- `workouts`（当 `training_load_detail === "workouts"`）= `windowWorkouts` 按开始时间倒序映射
- `metadata.unplaced_workouts`：由于缺失合法 `timestamp` 的运动在 [training-load.js](../training-load.js#L194-L195) 阶段已被丢弃、本身无法归入日序列，继续反映全库无法定位时间的异常运动条数即可（无需改动 `training-load.js`）。
- 当请求的 `activity` 在历史中不存在时：`full` 为 `[]`，`scopedWorkouts` 为 `[]`，`workouts_in_history: 0`、`workouts_in_window: 0`、`workouts: []`，各字段自洽。

### 3. 精确改法

仅修改 [health-server.js](../health-server.js#L1844-L1876)：

```js
  const full = activity === null ? computed.methods[method].all : (computed.methods[method].activities[activity] ?? []);
  const scopedWorkouts = activity === null
    ? computed.workouts
    : computed.workouts.filter((workout) => workout.activity === activity);
  const daily = full.filter((day) => day.date >= fromDate).map(trainingLoadDay);
  const inWindow = (workout) => (workout.span_dates ?? [workout.start_date]).some((date) => date >= fromDate);
  const windowWorkouts = scopedWorkouts.filter(inWindow);
```

同步把 L1874 改为：

```js
      workouts_in_history: scopedWorkouts.length,
      workouts_in_window: windowWorkouts.length,
```

（L1905 已使用 `windowWorkouts`，自动生效。）

### 4. 测试影响与新增用例

- 现有测试 [health-server.test.js](../health-server.test.js#L2183-L2249) 全部保持通过（L2217 测 `activity: "indoor_cycling"` 未断言 `workouts_in_history` 与 `workouts`）。
- 新增用例（在 [health-server.test.js](../health-server.test.js) 训练负荷测试段）：
  1. `activity: "indoor_cycling"` + `training_load_detail: "workouts"` 时，断言 `workouts` 仅含 `indoor_cycling`、`metadata.workouts_in_history === 1`、`metadata.workouts_in_window === 1`。
  2. 传入历史中不存在的 `activity: "swimming"` + `training_load_detail: "workouts"` 时，断言 `daily: []`、`summary: null`、`workouts: []`、`workouts_in_history: 0`、`workouts_in_window: 0`。

---

## 二、P1-2：损坏日文件导致 `body_battery` / `training_load` 抛 `TypeError` 崩溃

### 1. 现象与根因

全文件共 12 处调用 `readRecord(filePath, fallback)`（[health-server.js](../health-server.js#L69-L75)）：

| 调用位置 | 作用 | `fallback` | 对 `null` 的处理 |
| --- | --- | --- | --- |
| L108 / L158 / L166 / L356 | 读 `cycle.json` / `profile.json` / `wake-events.json` | `null` / `{events:[]}` | 安全 |
| L327 / L558 / L584 | 写入合并日文件 | `{ date }` / `current` | 见下方注意点 |
| L706 / L863 | `readNormalizedDayRecord` / `collectVitalsPool` | `null` | **已有 `if (!record) return null` / `if (extra)` 判空** |
| **L1406** | `scanBodyBatteryHistory` | `null` | **直接传给 `extractBodyBatterySamples(null)` → `TypeError: Cannot read properties of null (reading 'heart_rate')`** |
| **L1441** | `bodyBatteryFeed` → `pullFile` | `null` | **同上，直接崩溃** |
| **L1768** | `readTrainingLoadInputs` | `null` | **直接访问 `record.workouts` → `TypeError: Cannot read properties of null (reading 'workouts')`** |

**已复现结果**：目录内写入一个截断文件 `2026-09-27.json`（内容 `{broken json`）：
- `daily_summary` 正常返回 `summaries: []`；
- `body_battery`、`training_load`、`all` 均直接抛出未捕获的 `TypeError`，整次 MCP 调用失败。

> 附带隐患检查：`readRecord` 在 `catch` 中不区分 `ENOENT`（文件不存在）与 `SyntaxError`（文件损坏）。写入路径（L327/L558）若遇到已损坏的当日文件会退回 `{ date }` 并覆盖它；虽然落盘本身走原子 `writeRecordAtomic`（临时文件 + `renameSync`）几乎不会半写，但人工误编辑、磁盘故障或外部同步脚本仍可能制造损坏 JSON。

### 2. 方案选项（决策点）

- **方案 A（推荐）：读取历史日文件遇到损坏 JSON 时显式降级为结构化不可计算/明确报错，绝不静默跳过**
  - 为什么不静默跳过：`body_battery` 是一条从首夜开始的连续积分曲线，`training_load` 是从首场运动开始的连续指数递推——静默跳过中间某一天，等价于把那一天当作“零运动/无数据”继续算出看似完整的 CTL/ATL 和电量，直接违背本仓库反幻觉与 `training-load` 既有的“未知即阻断、不拿残缺结果冒充完整值”原则。
  - 具体行为：
    1. 新增最小 helper `readDayRecordStrict(filePath)`（或区分 `ENOENT` 与 `SyntaxError`）：对全史扫描（`scanBodyBatteryHistory`、`bodyBatteryFeed`、`readTrainingLoadInputs`），文件已被 `readdirSync` 列出、必然存在，直接 `JSON.parse(fs.readFileSync(filePath, "utf8"))` 并在外层捕获或抛带明确上下文的错误对象 `{ code: "CORRUPT_DAY_FILE", file: name, date: name.slice(0, 10) }`；
    2. `bodyBattery()` 捕获后返回结构化降级：
       ```json
       { "status": "uncomputable", "reason": "corrupt_day_file", "date": "2026-09-27", "file": "2026-09-27.json" }
       ```
       与现有的 `missing_resting_heart_rate` / `invalid_heart_rate_range` 保持完全一致的降级契约，且不会毒化 `data_type: "all"` 中的其他字段；
    3. `trainingLoad()` 同样返回结构化降级（或 `status: "uncomputable", reason: "corrupt_day_file", date, file`），避免未捕获的 `TypeError`；
    4. 同时在写入路径 `mergeHealthData` / `mergeSleepSessionsForDate` 中，若目标日文件**存在但 JSON 损坏**，拒绝静默用空 `{ date }` 覆盖销毁原文件，而是抛出 `Error("corrupt day record: YYYY-MM-DD.json")`（返回 HTTP 500 或 400 并记录日志），防止二次覆盖毁掉现场。

- **方案 B（轻量兜底）：跳过损坏文件 + `console.error` 记录告警，同时在返回体挂 `corrupt_files: [...]` 提示**
  - 优点：单个旧文件坏掉后其余正常天数仍可读出估算值。
  - 代价：电量曲线与训练负荷递推数值本身会被静默改变（少了一天睡眠/运动），AI 助手若忽略 `corrupt_files` 就会把错误电量/CTL 当事实。

**推荐**：选 **方案 A**（与本仓库“宁可明确报 `uncomputable`，绝不吐看似确定实则失真的数值”哲学完全一致；且在 `all` 视图中只降级受影响块，不炸整个工具调用）。

### 3. 测试用例

1. 在临时目录构造损坏文件 `2026-09-27.json`（含非法 JSON）+ 正常文件 `2026-09-28.json`：
   - 断言 `body_battery` 不抛 `TypeError`，返回 `{ status: "uncomputable", reason: "corrupt_day_file", date: "2026-09-27", file: "2026-09-27.json" }`；
   - 断言 `training_load` 不抛 `TypeError`，返回同样结构化降级；
   - 断言 `all` 整体 `success: true`，正常天 `summaries` 仍返回，仅 `body_battery` / `training_load` 降级；
   - 断言对损坏当日再次 `mergeHealthData` 不会静默覆盖损坏文件。

---

## 三、P1-3：Streamable HTTP `transports` session 泄漏与不支持 `DELETE /mcp`

### 1. 现象与 SDK 源码核查

位置：[shared/http-runtime.js](../shared/http-runtime.js#L142-L182)

经逐行核查 `node_modules/@modelcontextprotocol/sdk/dist/cjs/server/streamableHttp.js` 与 `webStandardStreamableHttp.js`（v1.29.0）：
1. **SDK 原生支持 `DELETE`**：`WebStandardStreamableHTTPServerTransport.handleRequest` 在 `case 'DELETE'` 调用 `handleDeleteRequest(req)`（L156-157、L570-582）：校验 `Mcp-Session-Id` 与 `MCP-Protocol-Version` → 触发 `onsessionclosed(this.sessionId)` → 调用 `await this.close()`（内部触发 `this.onclose?.()`）→ 返回 `200`。
2. **当前封装把 `DELETE` 堵死了**：`mountMcpEndpoint` 只注册了 `app.post(path, ...)`，L181 的 `app.all(path, ...)` 把 `DELETE` 一并打回 `405`（`Allow: POST`）。规范的 MCP 客户端断开时发 `DELETE /mcp` 会收到 405，无法主动释放 session。
3. **`enableJsonResponse: true` 下没有自然关闭信号**：在 JSON 响应模式（`webStandardStreamableHttp.js` L477-495），每次 POST 返回 JSON 后只清理本次请求的 `streamId`，**永远不会调用 `transport.close()`**。如果客户端异常退出、重启、或从不发 `DELETE`，`transports` Map 中的 `{ transport, server }` 条目将永久滞留内存，直到进程重启。
4. **复用契约注意**：[shared/http-runtime.js](../shared/http-runtime.js#L1-L9) 注释说明它是多台 MCP 服务（`memory/journal/mixue/xhs/health-mcp`）共享的薄层，改动必须保持 `mountMcpEndpoint(app, { path, middleware, createServer })` 默认签名完全向后兼容，新增选项均设为带合理默认值的可选参数。

### 2. 精确改法

在 [shared/http-runtime.js](../shared/http-runtime.js#L142-L182) 中扩展 `mountMcpEndpoint`：

```js
const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60 * 1000; // 30 分钟无请求自动回收
const DEFAULT_MAX_SESSIONS = 100;                   // 防止异常客户端反复 initialize 撑爆内存
```

设计要点：
1. **Map 记录活跃时间与 server 引用**：
   - `sessions = new Map()` 存 `id -> { transport, server, lastActiveAt, inFlight }`（`inFlight` 计数避免把正在跑 `health_wait_for_wake` 长挂请求的活跃 session 误回收！这点非常关键）。
   - 利用 JS `Map` 插入顺序实现 O(1) LRU：每次请求命中 session 时 `sessions.delete(id); sessions.set(id, entry)` 更新至队尾，并刷新 `entry.lastActiveAt = now()`；请求进入时 `entry.inFlight += 1`，`finally` 中 `entry.inFlight -= 1` 并再次刷新 `entry.lastActiveAt`。
2. **支持 `DELETE /mcp`**：
   - 注册 `app.delete(path, ...middleware, async (req, res) => { ... })`：
     - 缺 `mcp-session-id` → `400`；
     - 未命中 `sessions` → `404`（与 POST 保持一致）；
     - 命中 → 交给 `await entry.transport.handleRequest(req, res)`（SDK 自动校验、调用 `close()`、触发 `onclose` 删 Map、返回 `200`）。
   - 兜底 `app.all(path, ...)` 改为 `res.status(405).set("Allow", "POST, DELETE").send("Method Not Allowed")`。
3. **空闲 TTL 回收 + 上限淘汰（懒清理 + 轻量定时清理双保险）**：
   - 封装 `evictExpiredSessions()`：遍历队头，对 `entry.inFlight === 0 && now() - entry.lastActiveAt >= sessionIdleTtlMs` 的条目从 Map 移除并异步 `entry.transport.close().catch(() => {})`。
   - 每次 `initialize` 前调用 `evictExpiredSessions()`；若 `sessions.size >= maxSessions`，淘汰队头最早的空闲 session（`inFlight === 0`）；若全部 `inFlight > 0`（极端并发长连接打满上限），拒绝新 `initialize` 返回 `503`（带 JSON-RPC 错误体）。
   - 同时挂一个低频 `setInterval(evictExpiredSessions, Math.min(60_000, sessionIdleTtlMs))` 并调用 **`.unref()`**（**必须 `.unref()`**，防止阻止 Node 进程/测试套件正常退出）。
4. **生命周期钩子**：
   - `transport.onclose` 负责幂等 `sessions.delete(id)` 并调用 `server.close().catch(() => {})`（避免双重关闭循环，删 Map 后再关）。
   - 可选支持 `mountMcpEndpoint` 返回 `{ closeAll }` 或在 `options` 允许注入 `{ sessionIdleTtlMs, maxSessions, now }`，便于单测在不真实 sleep 30 分钟的前提下 100% 确定性验证 TTL 与 LRU。

### 3. 测试用例

新增 HTTP 集成测试（可在 [health-server.test.js](../health-server.test.js) 或独立 `shared/http-runtime.test.js`，注意 `package.json` 的 `"test": "node --test"` 会自动发现所有 `*.test.js`）：
1. `initialize` → 拿到 `Mcp-Session-Id` → `DELETE /mcp` 返回 `200` → 随后再带该 `Mcp-Session-Id` 发 `POST /mcp` 返回 `404`（Session not found）。
2. 无 `Mcp-Session-Id` 的 `DELETE /mcp` 返回 `400`；未知 session 的 `DELETE /mcp` 返回 `404`；`GET /mcp` 返回 `405` 且 `Allow` 头包含 `POST, DELETE`。
3. 注入可控 `now` 时钟与极小 `sessionIdleTtlMs`：空闲超期后自动回收，后续复用该 session 返回 `404`；**但存在 `inFlight > 0` 的长请求期间不会被误回收**。
4. 注入 `maxSessions: 2`：创建第 3 个 session 时最早空闲 session 被淘汰返回 `404`，较新两个仍可用。

---

## 四、P1-4：`health_wait_for_wake` 缺少 `timeout_seconds` 上限与取消信号（`AbortSignal`）

### 1. 现象与 SDK 源码核查（重要发现）

位置：[health-server.js](../health-server.js#L424-L436)、[health-server.js](../health-server.js#L2077-L2093)、[wake-notify.json](../wake-notify.json)

经逐行核查 `@modelcontextprotocol/sdk@1.29.0` 源码（`shared/protocol.js` L173-180、L318-323；`server/mcp.js` L214-215；`server/webStandardStreamableHttp.js` L477-495）：
1. **SDK 已向 tool handler 传入 `extra.signal`**：
   - `server.tool(name, desc, schema, async (args, extra) => ...)` 的第二参数 `extra` 包含 `extra.signal`（由 `Protocol._onrequest` 创建的 `AbortController.signal`）。
   - **当客户端发送标准 MCP `notifications/cancelled` 时**，`Protocol._oncancel` 会立刻触发 `extra.signal.abort()`。
2. **⚠️ 关键发现：HTTP 连接直接断开时，SDK 1.29.0 在 `enableJsonResponse: true` 模式下*不会*自动 abort `extra.signal`！**
   - 原因：`webStandardStreamableHttp.js` L479-494 在 JSON 响应模式下仅返回一个 `new Promise(resolve => ...)`，并没有把 Express/Node `res.on("close")` 绑定到 `Protocol` 的请求 `AbortController` 上。
   - 因此，**只监听 `extra.signal` 只能覆盖 MCP 协议层取消（`notifications/cancelled` / `InMemoryTransport` 测试 / 未来 stdio），覆盖不了“HTTP 客户端直接断网/关连接”导致的孤儿轮询！**
3. **当前缺少超时上限**：`timeout_seconds: z.number().int().min(0).optional()` 未设上限，传入 `86400` 可挂起 24 小时；且 `poll_interval_seconds` 若在 `wake-notify.json` 被误配为 `0` 或负数，还会导致死循环空转。

### 2. 精确改法（两层防护全覆盖）

#### 第 1 层：配置上限（遵循根目录 JSON 参数文件原则）
在 [wake-notify.json](../wake-notify.json) 新增 `max_wait_seconds`：
```json
{
  "min_awake_minutes": 5,
  "default_wait_seconds": 50,
  "max_wait_seconds": 300,
  "poll_interval_seconds": 1
}
```
在 `readWakeNotifyParams()`（[health-server.js](../health-server.js#L349-L351)）中校验：
- `max_wait_seconds`：缺省回退 `300`（保证老宿主机挂载旧 `wake-notify.json` 升级镜像不炸，与 [intraday-review-fix-plan.md](intraday-review-fix-plan.md#L107) 问题 1 策略一致），显式配错（非正整数）则抛错；
- `poll_interval_seconds`：必须为正数（`> 0`），防死循环。
- 工具执行时检查 `timeoutSeconds > params.max_wait_seconds`：直接抛出明确错误 `timeout_seconds must not exceed ${params.max_wait_seconds}`（MCP 返回 `isError: true`，不静默截断，遵守本仓库“非法参数明确失败”原则）；同时在参数 `.describe()` 里注明上限取自 `wake-notify.json` 的 `max_wait_seconds`。

#### 第 2 层：双源取消信号（`extra.signal` + HTTP `res` 断连联动）
1. **在 `waitForWakeEvents(dataDir, { since, timeoutSeconds, pollIntervalSeconds, signal })` 支持 `AbortSignal`**：
   - 封装可取消延时 `sleepAbortable(ms, signal)`：监听 `signal.addEventListener("abort", onAbort, { once: true })`，触发时立刻 `clearTimeout(timer)` 并 resolve，**注意每次唤醒后移除 listener 防止长周期泄漏**。
   - 若 `signal?.aborted` 在循环前或延时被中断时为真，立刻返回 `{ timed_out: false, aborted: true, since: cursor, next_since: cursor, events: [] }`（或直接结束等待不再继续读盘）。
2. **在 MCP handler 接入 `extra?.signal`**：
   ```js
   async (args, extra) => {
     const params = readWakeNotifyParams();
     const timeoutSeconds = args.timeout_seconds ?? params.default_wait_seconds;
     if (timeoutSeconds > params.max_wait_seconds) {
       throw new Error(`timeout_seconds must not exceed ${params.max_wait_seconds}`);
     }
     const signal = combineSignals(extra?.signal, currentHttpAbortSignal());
     const result = await waitForWakeEvents(dataDir, {
       since: args.since,
       timeoutSeconds,
       pollIntervalSeconds: params.poll_interval_seconds,
       signal,
     });
     return { content: [{ type: "text", text: JSON.stringify(result) }] };
   }
   ```
3. **补上 Express HTTP 断连穿透（核心修补）**：
   - 在 [shared/http-runtime.js](../shared/http-runtime.js) 的 `mountMcpEndpoint` POST handler 中，用 Node 内置 `AsyncLocalStorage`（零新依赖，Node 20 原生）为每个 HTTP 请求挂一个 `AbortController`：
     - 监听 `res.once("close", () => { if (!res.writableEnded) reqAbort.abort(new Error("Client disconnected")); })`；
     - 在 `reqAbortStorage.run(reqAbort.signal, () => transport.handleRequest(req, res, req.body))` 内执行；
     - 导出 `getRequestAbortSignal()` 供长轮询工具（如 `health_wait_for_wake`）与 `extra?.signal` 经 `AbortSignal.any(...)`（Node 20.3+ 原生）组合。
   - 这样无论客户端是发 MCP `notifications/cancelled`，还是直接杀连接/反代超时断连，轮询循环都会在 **0 ms** 内停止，不再白跑剩余几十到几百秒的同步磁盘读取。

### 3. 测试用例

1. `timeout_seconds` 超过 `wake-notify.json` 的 `max_wait_seconds` 时，通过 MCP 调用返回 `isError: true` 且报错信息明确；缺省 `max_wait_seconds`（mock 旧配置文件）平滑回退 `300`。
2. 直接测 `waitForWakeEvents` 传入 `AbortController.signal`：设 `timeoutSeconds: 60`，50ms 后 `controller.abort()`，断言函数在 `< 200ms` 内返回且不再轮询读文件。
3. 端到端测 MCP `notifications/cancelled`（或经 Express HTTP 发起 `POST /mcp` 调用 `health_wait_for_wake` 后主动 abort `fetch`）：断言服务端轮询立刻终止（mock `fs.readFileSync` 计数在断连后不再增长）。

---

## 五、P1-5：安全与部署一致性

### 1. `bearerMiddleware` 常量时间比较

- 位置：[health-server.js](../health-server.js#L2097-L2106)
- 现状：`if (req.headers.authorization !== \`Bearer ${token}\`)` 为普通字符串比较。
- 改法：使用 `node:crypto` 的 `crypto.timingSafeEqual`，为避免不同长度直接暴露 token 长度，先对预期值与传入值均做 `SHA-256` 定长摘要（32 字节）再比较，或先比长度再 `timingSafeEqual`（SHA-256 定长方案更简洁、连长度都不泄露，且每次请求仅 ~1 微秒）：

```js
const crypto = require("node:crypto");

function safeTokenEqual(presented, expected) {
  if (typeof presented !== "string") return false;
  const a = crypto.createHash("sha256").update(presented, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function bearerMiddleware(token) {
  if (!token) return [];
  const expected = `Bearer ${token}`;
  return [(req, res, next) => {
    if (!safeTokenEqual(req.headers.authorization, expected)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  }];
}
```

- 附注：对空字符串、非字符串、多字符/Unicode 均安全，无异常风险；衔接 [health-mcp-fix-plan.md](health-mcp-fix-plan.md#L133-L146) 问题 6 选项 a。

### 2. 端口默认值漂移核查与统一

经核查全仓库所有端口定义：

| 文件 | 行号 | 当前值 |
| --- | --- | --- |
| [health-server.js](../health-server.js#L2155) | L2155 | `process.env.HEALTH_MCP_PORT \|\| 3100` |
| [README.md](../README.md#L36) / [L49](../README.md#L49) | L36, L49 | `3100` |
| [.env.example](../.env.example#L18) | L18 | `HEALTH_MCP_PORT=47831` |
| [Dockerfile](../Dockerfile#L12) | L12 | `EXPOSE 47831` |
| [docker-compose.yml](../docker-compose.yml#L23) | L23 | `"127.0.0.1:${HEALTH_MCP_PORT}:${HEALTH_MCP_PORT}"`（未设 fallback，若 `.env` 漏填会报错） |

**漂移根因**：初始提交（`8012d1d`）默认端口为 `3100`；引入 Docker（`534c3b0`）时改为高位端口 `47831`（避免与本机常见 3000/3100 端口冲突），但 `health-server.js` 与 `README.md` 未同步，且 `docker-compose.yml` 未写默认值。

**统一方案**：
- 保持**向后兼容不破坏现有裸跑/systemd 部署**（若有人没在 `.env` 里配 `HEALTH_MCP_PORT`，靠默认 `3100` 跑在反代后面，贸然把 `health-server.js` 默认从 `3100` 改成 `47831` 会导致升级后端口变掉、反代 502）：
  - **推荐做法 A（稳妥，零破坏升级）**：统一以 `3100` 为代码与文档默认端口，或把 `Dockerfile` / `.env.example` / `docker-compose.yml` / `README.md` 说明清楚：
    - 若保留 `47831` 作为 Docker 推荐端口：在 `README.md` 明确写“代码默认 `3100`，`.env.example` 与 Docker 模板预设 `47831`”，并把 [docker-compose.yml](../docker-compose.yml#L23) 改为 `"127.0.0.1:${HEALTH_MCP_PORT:-47831}:${HEALTH_MCP_PORT:-47831}"`，同时在 `docker-compose.yml` 的 `environment` 或 `Dockerfile` 同步设置 `ENV HEALTH_MCP_PORT=47831`（否则 `docker run` 不传 `.env` 时容器内监听 `3100`、而 `EXPOSE` 是 `47831`，端口映射直接不通！这是当前真实 Bug）。
  - **做法 B（强统一）**：全部统一为 `3100`（`Dockerfile` `EXPOSE 3100`、`.env.example` `HEALTH_MCP_PORT=3100`、`docker-compose.yml` `${HEALTH_MCP_PORT:-3100}`），避免任何心智负担。
  - **建议**：若已有生产环境跑在 `47831`（由 `.env` 指定），`.env` 始终显式覆盖默认值，因此无论 A 还是 B 都不会破坏已有 `.env` 部署；**优先修掉 `Dockerfile` 缺少 `ENV HEALTH_MCP_PORT` 与 `docker-compose.yml` 缺少 `:-` 默认值这两个真实坑**，然后与 `README.md` 对齐为单一清晰约定（推荐统一成 `3100` 或明确文档化 `47831`）。

### 3. `deploy/health-mcp.service` 降权

- 位置：[deploy/health-mcp.service](../deploy/health-mcp.service#L8)
- 现状：`User=root`，虽开了 `ProtectSystem=strict` / `NoNewPrivileges=true`，但进程仍以 UID 0 运行，且未设 `Group`。
- 改法：
  1. 改为专用系统用户：
     ```ini
     User=health-mcp
     Group=health-mcp
     ```
     （或使用 systemd 235+ 的 `DynamicUser=yes` + `StateDirectory=health-mcp`，但考虑到 `/etc/health-mcp.env` 与宿主机手工挂载习惯，显式 `User=health-mcp` / `Group=health-mcp` 更直观、可控。）
  2. 在 `deploy/health-mcp.service` 顶部注释及 `README.md` 部署说明补齐一次性初始化命令：
     ```bash
     sudo useradd --system --no-create-home --shell /usr/sbin/nologin health-mcp
     sudo install -d -o health-mcp -g health-mcp -m 0750 /var/lib/health-mcp
     sudo chown root:health-mcp /etc/health-mcp.env && sudo chmod 0640 /etc/health-mcp.env
     ```

---

## 六、实施顺序、改动清单与验收

### 推荐实施顺序

1. **先拍板 2 个轻量决策**：
   - P1-2：确认采用 **方案 A**（结构化 `uncomputable` + 拒绝覆盖损坏日文件）；
   - P1-5 端口：确认统一为 `3100`，还是保持 Docker 预设 `47831` 并补 `ENV HEALTH_MCP_PORT=47831`。
2. **代码改动批次**：
   - **批次 1（核心正确性）**：P1-1（`trainingLoad` 过滤）+ P1-2（损坏日文件处理）+ P1-5（`bearerMiddleware` 常量时间比较）——集中在 [health-server.js](../health-server.js)。
   - **批次 2（运行时健壮性）**：P1-3（`DELETE /mcp` + session TTL/LRU）+ P1-4（`max_wait_seconds` + `AbortSignal` 与 `AsyncLocalStorage` HTTP 断连取消）——涉及 [shared/http-runtime.js](../shared/http-runtime.js)、[health-server.js](../health-server.js)、[wake-notify.json](../wake-notify.json)。
   - **批次 3（部署与文档）**：[Dockerfile](../Dockerfile)、[docker-compose.yml](../docker-compose.yml)、[.env.example](../.env.example)、[deploy/health-mcp.service](../deploy/health-mcp.service)、[README.md](../README.md)。
3. **测试与回归验收**：
   - 新增/更新 [health-server.test.js](../health-server.test.js)（及可选 `shared/http-runtime.test.js`），覆盖上面列出的全部 10+ 组场景（包括 HTTP 层的 `DELETE /mcp`、TTL、并发 `inFlight` 保护、HTTP 断连取消长轮询、`bearerMiddleware` 鉴权测试）。
   - 执行全量校验：
     ```bash
     npm run check && npm test
     ```
   - 手动烟测（容器与本地）：
     - 无 `.env` 时 `docker build` 后端口映射与 `/healthz` 可通；
     - `curl -i -X DELETE http://127.0.0.1:<port>/mcp` 返回预期 `400` / `404` / `200`。
