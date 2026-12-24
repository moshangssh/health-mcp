const { McpServer, ResourceTemplate } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { z } = require("zod/v4");
const { getRequestAbortSignal } = require("../shared/http-runtime");
const { METHODS: TRAINING_LOAD_METHODS } = require("../training-load");
const { MAX_READ_DAYS, TZ, listDayDates, validDate } = require("./common");
const { DEFAULT_MAX_WAIT_SECONDS, combineAbortSignals, waitForWakeEvents } = require("./sleep");
const { readProfile } = require("./storage");
const { ALL_METRIC_KEYS } = require("./timeseries");
const {
  DAILY_INCLUDES,
  HEART_RATE_DETAILS,
  RESOLUTIONS,
  SLEEP_DETAILS,
  TRAINING_LOAD_DETAILS,
  readDailyToolResult,
  readDayResource,
  readHealthToolResult,
} = require("./queries");

const HEALTH_MCP_INSTRUCTIONS = [
  "自托管手环健康数据 MCP 服务。按主题选用只读查询工具：health_get_status（当前状态）、health_get_daily（按日摘要/运动/身体电量）、health_get_heart_rate（心率统计）、health_get_sleep（睡眠与夜间报告）、health_get_timeseries（日内分时曲线或原始序列）、health_get_training_load（训练负荷）；等待夜醒事件用 health_wait_for_wake；只读上下文资源见 health://profile、health://status/latest、health://semantics、health://day/{date}。",
  "严格数据语义（反幻觉契约）：",
  "1. null、缺键、空数组或省略的分桶均表示无数据/未同步，严禁补 0、插值或编造；",
  "2. sleep_stats.deep_part 是 0-100 深睡连续性得分，不是深睡分钟数或占比；",
  "3. sleep_stats.*_day_to_baseline 是建立基线所需的佩戴天数，不是生理偏差；",
  "4. summaries[].sleep.duration_min 是当日全部睡眠合计（可能含午睡），纯主睡眠（含起夜续睡）看 main_sleep_min，独立小睡看 nap_min；",
  "5. sampled_vitals 来自离散同步样本，与手环原始 sleep_stats 口径独立，不可混用或覆盖，也不等同连续监测无低氧；",
  "6. body_battery.estimated 为全历史累计标志，当日是否含估算看 daily[].estimated_minutes；",
  "7. live_sleep 为手环最近一次实时上报的入睡/清醒状态，received_at 为手机接收时间（协议无测量时间戳），回答时须说明手环上次报告的状态与接收时间；transition=false 仅代表连接基线；夜醒时长与 health_wait_for_wake 仍以历史睡眠分期为准。",
].join("\n");

const HEALTH_SEMANTICS_MARKDOWN = `# Health MCP 数据口径与反幻觉规则

- **时区与日期归档**：所有本地日期（\`YYYY-MM-DD\`）按服务时区（\`${TZ}\`）划分；测量时刻（\`*_at\`、\`start_at\`、\`end_at\`）与 \`last_ingest_at\` 为 ISO 8601 UTC。
- **缺失值约定**：\`null\`、缺键、空数组或省略的时间分桶均表示无数据/未同步，严禁补 0、插值或编造；\`last_ingest_at\` 仅表示最近一次上传到达时刻，不保证各项指标均有新测量。
- **睡眠口径**：
  - \`summaries[].sleep.duration_min\` 为当日全部睡眠合计（可能含午睡）；纯主睡眠（含起夜续睡）看 \`main_sleep_min\`，独立小睡看 \`nap_min\`。
  - 睡眠会话 \`duration_min\` 为睡着时长（不含 \`awake_min\`）；无分阶段数据的会话各分期为 \`null\`，不得用当日合计顶替。
  - \`sleep_stats.deep_part\` 是 0–100 深睡连续性得分，**不是**深睡分钟数或占比。
  - \`sleep_stats.*_day_to_baseline\` 是建立个人基线所需的佩戴天数，**不是**生理偏差。
  - \`sampled_vitals\` 来自离散同步样本，与手环原始 \`sleep_stats\` 口径独立，不可混用或覆盖，也不等同连续监测无低氧。
  - \`live_sleep\`（位于 \`health_get_status\`）来自手环实时入睡/清醒报告：\`received_at\` / \`received_local\` 为手机收到报告的时间（\`timestamp_semantics: "phone_received_at"\`，协议不提供测量时间戳）；\`transition: false\` 为首次连接或过期重连建立的基线，\`transition: true\` 才表示状态切换；不得把单条实时清醒直接当作历史分期确认的夜醒或起止时间。
- **身体电量（Body Battery）**：\`body_battery.estimated\` 为全历史累计估算标志；当日是否包含估算看 \`daily[].estimated_minutes\`。
- **训练负荷（CTL / ATL / TSB）**：\`trimp_average\`、\`trimp_integrated\`、\`device_load\` 三种口径独立计算；任一方法返回 \`uncomputable\` 或存在缺口时如实说明，不得自行估算补齐。
`;

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WAIT_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

function jsonToolResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function jsonResourceResult(uri, data) {
  return {
    contents: [{
      uri: uri.href,
      mimeType: "application/json",
      text: JSON.stringify(data),
    }],
  };
}

function createHealthMcpServer(dataDir) {
  const server = new McpServer(
    { name: "health", version: "1.1.0" },
    { instructions: HEALTH_MCP_INSTRUCTIONS },
  );

  server.registerTool("health_get_status", {
    title: "获取当前健康状态",
    description: "返回今日最新体征（心率/血氧/压力/HRV/体温及采样时刻）、步数/热量、最近一次睡眠概览（latest_sleep 与 latest_main_sleep）以及手环最近一次实时入睡/清醒报告（live_sleep，时间以手机接收为准）。",
    inputSchema: {
      sleep_detail: z.enum(SLEEP_DETAILS).optional().describe("睡眠明细粒度：summary（默认，省略夜间心率曲线，仅保留极值统计）或 curve（附带 sampled_vitals.hr_curve）。"),
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  }, async (args) => jsonToolResult(readHealthToolResult(dataDir, { data_type: "current_status", ...args })));

  server.registerTool("health_get_daily", {
    title: "获取每日健康摘要",
    description: "按日返回步数/热量/体征/睡眠摘要，按需附带运动列表（workouts）与身体电量估算（body_battery）。",
    inputSchema: {
      days: z.number().int().min(1).max(MAX_READ_DAYS).optional().describe(`读取最近 1～${MAX_READ_DAYS} 天，默认 3 天。`),
      include: z.array(z.enum(DAILY_INCLUDES)).min(1).optional().describe("需要返回的区块：summary（默认，含每日步数/热量/体征/睡眠摘要）、workouts（运动记录）、body_battery（身体电量估算）；可多选。"),
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  }, async (args) => jsonToolResult(readDailyToolResult(dataDir, args)));

  server.registerTool("health_get_heart_rate", {
    title: "获取心率统计",
    description: "返回窗口内最新心率采样与按日心率统计（最高/最低/均值/静息心率），可选附带逐小时统计。",
    inputSchema: {
      days: z.number().int().min(1).max(MAX_READ_DAYS).optional().describe(`读取最近 1～${MAX_READ_DAYS} 天，默认 3 天。`),
      detail: z.enum(HEART_RATE_DETAILS).optional().describe("统计粒度：daily（默认，日统计）或 hourly（附带逐小时统计，不返回原始样本）。"),
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  }, async (args) => jsonToolResult(readHealthToolResult(dataDir, {
    data_type: "heart_rate",
    days: args.days,
    heart_rate_detail: args.detail,
  })));

  server.registerTool("health_get_sleep", {
    title: "获取睡眠与夜间报告",
    description: "返回最近睡眠会话（含起夜续睡关联、分期时长与非小睡会话的 sampled_vitals）及手环夜间报告列表。",
    inputSchema: {
      days: z.number().int().min(1).max(MAX_READ_DAYS).optional().describe(`读取最近 1～${MAX_READ_DAYS} 天，默认 3 天。`),
      detail: z.enum(SLEEP_DETAILS).optional().describe("明细粒度：curve（默认，附带 sampled_vitals.hr_curve）或 summary（省略曲线，仅留夜间心率/血氧极值统计）。"),
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  }, async (args) => jsonToolResult(readHealthToolResult(dataDir, {
    data_type: "sleep",
    days: args.days,
    sleep_detail: args.detail,
  })));

  server.registerTool("health_get_timeseries", {
    title: "获取日内分时曲线与原始序列",
    description: "按时间窗读取分时数值曲线或原始离散事件流（按日期升序返回在 timeseries 数组中）。默认 resolution='auto' 按窗口跨度自适应降采样（≤2h→1m、≤6h→5m、≤12h→10m、≤24h→15m、≤3d→30m、>3d→60m；steps/active_calories/distance 按桶求和，其余数值序列输出 avg/min/max/n）；需要未聚合原始点时传 resolution='raw'（建议配合 metrics 与窄时间窗，raw 模式对分桶累加序列透出 *_bucket_seconds）。",
    inputSchema: z.object({
      from: z.string().optional().describe("起始时间（含）。支持带时区 ISO 8601、本地 'YYYY-MM-DD HH:MM(:SS)' 或 'YYYY-MM-DD'，仅读取所覆盖日期的日文件（跨午夜睡眠/运动需将醒来日/开始日含入时间窗）。"),
      to: z.string().optional().describe("结束时间（含）。格式同 from；仅传 from 时默认到当前时刻，仅传 to 时默认从该日零点起。跨度不可超过 62 天。"),
      days: z.number().int().min(1).max(MAX_READ_DAYS).optional().describe(`未传 from/to 时读取最近 1～${MAX_READ_DAYS} 天（默认 3 天）；传入 from/to 时由时间窗决定。`),
      metrics: z.array(z.enum(ALL_METRIC_KEYS)).min(1).optional().describe("限定返回哪些序列键（如 ['heart_rate','active_calories','distance','stress','sleep_sessions']）。省略时默认返回 6 类数值曲线（heart_rate/steps/spo2/stress/hrv/temperature）；活动热量（active_calories，kcal）与距离（distance，m）等额外分时序列需通过 metrics 显式指定。"),
      resolution: z.enum(RESOLUTIONS).optional().describe("采样分辨率：auto（默认，按窗口跨度自适应分桶）或 raw（未聚合原始点）。不可与 bucket_minutes 同用。"),
      bucket_minutes: z.number().int().min(1).max(1440).optional().describe("显式指定数值序列的分桶分钟数（1～1440），优先于 resolution='auto'，不可与 resolution='raw' 同用。"),
    }).superRefine((val, ctx) => {
      if (val.resolution === "raw" && val.bucket_minutes !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["bucket_minutes"],
          message: "bucket_minutes cannot be used when resolution is raw",
        });
      }
    }),
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  }, async (args) => jsonToolResult(readHealthToolResult(dataDir, { data_type: "timeseries", ...args })));

  server.registerTool("health_get_training_load", {
    title: "获取训练负荷（CTL / ATL / TSB）",
    description: "基于全历史已记录运动递推训练负荷（CTL/ATL/TSB/Ramp Rate），支持按口径（method）与运动类型（activity）查看，可选附带单场运动明细。",
    inputSchema: {
      days: z.number().int().min(1).max(MAX_READ_DAYS).optional().describe(`读取最近 1～${MAX_READ_DAYS} 天，默认 3 天。`),
      detail: z.enum(TRAINING_LOAD_DETAILS).optional().describe("明细粒度：summary（默认）或 workouts（附带单场运动明细与覆盖率）。"),
      method: z.enum(TRAINING_LOAD_METHODS).optional().describe("负荷口径：trimp_average（默认）、trimp_integrated 或 device_load，三种口径独立计算。"),
      activity: z.string().optional().describe("按运动类型筛选独立训练负荷序列；不传则读取全部运动。"),
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS,
  }, async (args) => jsonToolResult(readHealthToolResult(dataDir, {
    data_type: "training_load",
    days: args.days,
    training_load_detail: args.detail,
    method: args.method,
    activity: args.activity,
  })));

  server.registerTool("health_wait_for_wake", {
    title: "等待夜醒事件",
    description: "等待新的「睡眠中醒来」事件：夜里睡着后又醒、之后接着睡回去的时段，清醒时长达到 wake-notify.json 里的阈值（收尾那次起床不算，小睡不算）。手机把睡眠数据传上来时事件入库，后台按小时、每次解锁屏幕都会同步，所以半夜醒来通常几秒到一小时内到达。请求会一直挂到事件到达或超时。不传 since 表示只等这次调用之后新收到的事件；把上次返回的 next_since 传回来，可以补上断开期间收到的事件，不重不漏。",
    inputSchema: {
      since: z.number().int().min(0).optional().describe("上次返回的 next_since 事件游标；不传则从当前最新游标起仅等待新事件。"),
      timeout_seconds: z.number().int().min(0).optional().describe(`最长等待秒数，默认读取 wake-notify.json 的 default_wait_seconds，上限取 max_wait_seconds（默认 ${DEFAULT_MAX_WAIT_SECONDS}）。`),
    },
    annotations: WAIT_TOOL_ANNOTATIONS,
  }, async (args, extra) => {
    const result = await waitForWakeEvents(dataDir, {
      since: args.since,
      timeoutSeconds: args.timeout_seconds,
      signal: combineAbortSignals(extra?.signal, getRequestAbortSignal()),
    });
    return jsonToolResult(result);
  });

  server.registerResource("health_profile", "health://profile", {
    title: "用户体征档案",
    description: "用户体征档案（身高、体重、生日、性别等；未上传时为 null）。",
    mimeType: "application/json",
  }, async (uri) => jsonResourceResult(uri, readProfile(dataDir)));

  server.registerResource("health_status_latest", "health://status/latest", {
    title: "最新健康状态快照",
    description: "最新紧凑健康状态快照（等价于 health_get_status 默认视图）。",
    mimeType: "application/json",
  }, async (uri) => jsonResourceResult(uri, readHealthToolResult(dataDir, { data_type: "current_status" })));

  server.registerResource("health_semantics", "health://semantics", {
    title: "数据口径与反幻觉规则",
    description: "health-mcp 数据语义、字段口径与反幻觉约束说明（Markdown）。",
    mimeType: "text/markdown",
  }, async (uri) => ({
    contents: [{
      uri: uri.href,
      mimeType: "text/markdown",
      text: HEALTH_SEMANTICS_MARKDOWN,
    }],
  }));

  server.registerResource(
    "health_day_summary",
    new ResourceTemplate("health://day/{date}", {
      // ponytail: cap resources/list at MAX_READ_DAYS so multi-year dataDirs stay bounded; older dates remain directly readable via URI template.
      list: async () => ({
        resources: listDayDates(dataDir).slice(0, MAX_READ_DAYS).map((date) => ({
          uri: `health://day/${date}`,
          name: `day-${date}`,
          title: `${date} 健康摘要`,
          mimeType: "application/json",
        })),
      }),
      complete: {
        date: async (value) => listDayDates(dataDir).filter((date) => date.startsWith(value)).slice(0, 31),
      },
    }),
    {
      title: "单日健康结构化摘要",
      description: "按日期（YYYY-MM-DD）读取单日步数/体征/睡眠摘要、当日运动记录及生理周期上下文。",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const date = Array.isArray(variables.date) ? variables.date[0] : variables.date;
      return jsonResourceResult(uri, readDayResource(dataDir, date));
    },
  );

  server.registerPrompt("morning_briefing", {
    title: "晨间简报",
    description: "编排调用当前状态、近 3 日睡眠与近 3 日摘要，输出今日恢复评估与行动建议。",
  }, () => ({
    description: "晨间健康恢复评估与今日建议工作流",
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          "请为我生成今日晨间健康简报。",
          "执行步骤：",
          "1. 依次调用 `health_get_status`、`health_get_sleep(days: 3)`、`health_get_daily(days: 3)`（如需结合身体电量，可传 `include: [\"summary\", \"body_battery\"]`）。",
          "2. 严格遵守 `health://semantics` 的数据口径与反幻觉规则：缺失字段明确标注“无数据”，区分 `main_sleep_min`、`nap_min` 与 `duration_min`，不要误读 `sleep_stats.deep_part` 与 `*_day_to_baseline`。",
          "3. 按以下固定结构输出：",
          "   - **昨夜睡眠与恢复**：主睡眠时长、分期、手环评分与夜间体征/静息心率/HRV 表现；",
          "   - **当前状态快照**：最新心率、血氧、压力、HRV、体温（注明采样时间）与今日步数/热量；",
          "   - **近 3 日趋势对比**：相对前两日的改善或异常信号；",
          "   - **今日建议**：活动/训练强度与作息恢复建议（仅基于真实数据）。",
        ].join("\n"),
      },
    }],
  }));

  server.registerPrompt("weekly_training_report", {
    title: "训练负荷周报",
    description: "编排调用近 28 日训练负荷与近 7 日健康摘要，分析负荷趋势与过度训练风险。",
    argsSchema: {
      activity: z.string().trim().min(1).optional().describe("可选：按运动类型筛选独立训练负荷（如 running、indoor_cycling）；省略则统计全部运动。"),
    },
  }, ({ activity }) => {
    const loadArgs = activity
      ? `days: 28, detail: "workouts", activity: ${JSON.stringify(activity)}`
      : `days: 28, detail: "workouts"`;
    return {
      description: activity ? `${activity} 训练负荷周报工作流` : "全运动训练负荷周报工作流",
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: [
            `请为我生成近一周的训练负荷周报${activity ? `（仅限运动类型：${activity}）` : ""}。`,
            "执行步骤：",
            `1. 调用 \`health_get_training_load(${loadArgs})\` 与 \`health_get_daily(days: 7)\`。`,
            "2. 严格遵守 `health://semantics` 的口径规则：若负荷返回 `uncomputable` 或存在运动覆盖缺口，如实说明原因，严禁自行估算或填补。",
            "3. 按以下固定结构输出：",
            "   - **28 日负荷趋势**：最新 CTL、ATL、TSB、Ramp Rate 与近 4 周演变；",
            "   - **近 7 日运动明细**：场次、时长、心率/负荷分布与数据覆盖率；",
            "   - **恢复与过度训练风险**：结合近 7 日静息心率、HRV、睡眠与压力判断疲劳累积；",
            "   - **下周训练建议**：增载、维持或减量安排及关键观察指标。",
          ].join("\n"),
        },
      }],
    };
  });

  server.registerPrompt("sleep_deep_dive", {
    title: "夜间睡眠排查",
    description: "分析指定日期（默认最近一夜）的睡眠结构与夜间体征，并对异常时段下钻 1 分钟分时明细。",
    argsSchema: {
      date: z.string().refine(validDate, "date must be YYYY-MM-DD").optional().describe("可选：目标醒来日期 YYYY-MM-DD；省略则排查最近一夜睡眠。"),
    },
  }, ({ date }) => ({
    description: date ? `${date} 夜间睡眠排查工作流` : "最近一夜睡眠排查工作流",
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: [
          `请对${date ? ` ${date} ` : "最近一夜"}的夜间睡眠进行深入排查。`,
          "执行步骤：",
          date
            ? `1. 先读取资源 \`health://day/${date}\` 获取当日结构化摘要，并调用 \`health_get_sleep(days: <覆盖 ${date} 所需的天数>, detail: "curve")\` 获取完整睡眠会话与夜间曲线。`
            : "1. 先调用 `health_get_sleep(days: 3, detail: \"curve\")` 获取最近一夜主睡眠（优先 `type: \"sleep\"` 及关联起夜续睡段）与 `sampled_vitals.hr_curve`。",
          "2. 排查睡眠分期（深睡/浅睡/REM/清醒、起夜续睡）、手环 `sleep_stats` 与 `sampled_vitals`，找出异常时段（如较长清醒段、心率骤升、血氧偏低、压力或体温异常）。",
          "3. 对识别出的异常时段，调用 `health_get_timeseries` 传入精确的 `from` / `to`（窗口 ≤2 小时以自动获得 1 分钟分桶，或显式传 `bucket_minutes: 1`，并按需限定 `metrics`，如 `[\"heart_rate\", \"spo2\", \"stress\", \"hrv\"]`）下钻 1 分钟明细。",
          "4. 严格遵守 `health://semantics` 反幻觉规则：区分 `sampled_vitals` 与手环 `sleep_stats` 口径，离散采样不代表连续监测无低氧，缺数据不得补 0。",
          "5. 按固定结构输出：**睡眠结构总览** → **异常时段与 1 分钟明细证据** → **可能原因与改善建议**。",
        ].join("\n"),
      },
    }],
  }));

  return server;
}

module.exports = {
  createHealthMcpServer,
};
