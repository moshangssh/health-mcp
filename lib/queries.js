const { ErrorCode, McpError } = require("@modelcontextprotocol/sdk/types.js");
const {
  MAX_READ_DAYS,
  formatLocalClock,
  formatLocalDate,
  nullableNumber,
  validDate,
} = require("./common");
const {
  classifySleepSessions,
  latestSleepStats,
  readSleepParams,
  sleepSessions,
  sleepStatsList,
  stageMinutesOf,
} = require("./sleep");
const {
  readCycleConfig,
  readHealthRecords,
  readHealthRecordsForDates,
  readLiveSleepState,
  readNormalizedDayRecord,
  readProfile,
} = require("./storage");
const {
  formatDownsampleNote,
  formatWindowMeta,
  hourlyHeartRateSummaries,
  parseTimeWindow,
  readIntradayParams,
  resolveRequestedMetrics,
  resolveStepMinutes,
  seriesForRecord,
} = require("./timeseries");
const { bodyBattery } = require("./body-battery");
const { trainingLoad } = require("./training-load");

const DATA_TYPES = ["current_status", "heart_rate", "sleep", "timeseries", "training_load"];
const HEART_RATE_DETAILS = ["daily", "hourly"];
const SLEEP_DETAILS = ["curve", "summary"];
const RESOLUTIONS = ["auto", "raw"];
const TRAINING_LOAD_DETAILS = ["summary", "workouts"];
const DAILY_INCLUDES = ["summary", "workouts", "body_battery"];

// The aggregates a workout carries, under the names the app writes them: totals, heart rate and the
// time it spent in each zone, then what the watch derived from the session. Each name says its own
// unit, so they are passed through as they arrive.
//
// These are the metrics the watch that fills a workout row actually reports. The running form, swim,
// jump rope, power and elevation entries the app's summary class also defines belong to watches with
// sensors this one has not got, and copying them here would only promise the assistant fields that
// never arrive.
const WORKOUT_AGGREGATES = [
  "distance_m", "calories", "steps", "active_seconds",
  "avg_heart_rate", "max_heart_rate", "min_heart_rate",
  "hr_zone_warm_up_seconds", "hr_zone_fat_burn_seconds", "hr_zone_aerobic_seconds",
  "hr_zone_anaerobic_seconds", "hr_zone_extreme_seconds",
  "workout_load", "aerobic_training_effect", "anaerobic_training_effect", "recovery_time_hours",
];

// Pace, speed and step rate share one key across sports but not one unit — seconds per km on land,
// seconds per 100 m in the water, meters per second on the bike — so the app ends their name in
// the unit it stored. Whatever unit arrived is the one that goes back out.
const WORKOUT_UNIT_NAMED = ["avg_pace_", "max_pace_", "avg_speed_", "max_speed_", "avg_step_rate_"];

function latestSeriesSample(record, key) {
  return (record?.[key]?.samples || [])
    .map((sample) => ({ time: new Date(sample.ts || sample.timestamp || sample.time || ""), value: nullableNumber(key === "heart_rate" ? sample.bpm ?? sample.value : sample.value) }))
    .filter((sample) => !Number.isNaN(sample.time.getTime()) && sample.value !== null)
    .sort((a, b) => a.time - b.time).at(-1) ?? null;
}

// 值和测量时间始终来自同一样本；上传到达时间由 last_ingest_at 单独表达。
function readingFields(sample, key) {
  return { [key]: sample?.value ?? null, [`${key}_at`]: sample?.time.toISOString() ?? null };
}

function heartRateSummary(record) {
  const values = (record?.heart_rate?.samples || []).map((sample) => nullableNumber(sample.bpm ?? sample.value)).filter((value) => value !== null);
  return {
    hr_max: values.length ? Math.max(...values) : null,
    hr_min: values.length ? Math.min(...values) : null,
    hr_avg: nullableNumber(record?.heart_rate?.avg) ?? (values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null),
    hr_resting: nullableNumber(record?.heart_rate?.resting),
  };
}

function dailySummary(record, sleepParams = readSleepParams()) {
  const hasOwnSessions = Array.isArray(record.sleep_sessions) && record.sleep_sessions.length > 0;
  const classified = classifySleepSessions(record.sleep_sessions || [], sleepParams);
  const continuationMinutes = classified
    .filter(({ sourceNap, nap }) => sourceNap && !nap)
    .reduce((sum, { session }) => sum + stageMinutesOf(session, ["nap_min"]), 0);
  const mainSleepMinutes = hasOwnSessions
    ? classified.filter(({ nap }) => !nap).reduce((sum, { session }) => sum + (nullableNumber(session.duration_min) ?? 0), 0)
    : nullableNumber(record.sleep?.duration_min);
  return {
    date: record.date,
    steps: nullableNumber(record?.steps?.total),
    calories: nullableNumber(record?.active_calories?.total ?? record?.total_calories?.total),
    distance_m: nullableNumber(record?.distance?.total),
    ...heartRateSummary(record),
    resting_hr: nullableNumber(record?.resting_heart_rate?.avg) ?? nullableNumber(record?.heart_rate?.resting),
    stress_avg: nullableNumber(record?.stress?.avg),
    spo2_avg: nullableNumber(record?.spo2?.avg),
    hrv_avg: nullableNumber(record?.hrv?.avg),
    temperature_avg: nullableNumber(record?.temperature?.avg),
    sleep_score: nullableNumber(latestSleepStats(record)?.sleep_score),
    // The night's report goes out whole rather than field by field: its names are the watch's own,
    // and the app writes only what the watch reported, so passing it through shows the assistant
    // every figure the watch sent and promises none it did not. Null, not an empty object, on a day
    // the watch sent no report for.
    sleep_stats: latestSleepStats(record),
    sleep: record.sleep ? {
      duration_min: nullableNumber(record.sleep.duration_min),
      main_sleep_min: mainSleepMinutes,
      deep_min: nullableNumber(record.sleep.deep_min),
      light_min: nullableNumber(record.sleep.light_min), rem_min: nullableNumber(record.sleep.rem_min),
      awake_min: nullableNumber(record.sleep.awake_min),
      nap_min: continuationMinutes > 0
        ? classified.filter(({ nap }) => nap).reduce((sum, { session }) => sum + stageMinutesOf(session, ["nap_min"]), 0)
        : nullableNumber(record.sleep.nap_min),
      ...(continuationMinutes > 0 ? { unclassified_min: continuationMinutes } : {}),
      start: record.sleep.start || null, end: record.sleep.end || null, updated_at: record.sleep.updatedAt || null,
    } : null,
  };
}

// 服务端最后一次收到上传的时刻，是写入侧在落盘时直接记下的事实（mergeHealthData /
// mergeSleepSessionsForDate），读端只取窗口内最新的一个，不再从各指标的 updatedAt 去推断——
// 只带 workouts、sleep_stats、profile、heart_rate_coverage 的上传不写任何 updatedAt。
// 本字段之前写下的旧文件没有 ingestedAt，在该日首次收到数据前会是 null。
function lastIngestAt(records) {
  const stamps = records.map((record) => record.ingestedAt).filter((stamp) => typeof stamp === "string");
  return stamps.length ? stamps.sort().at(-1) : null;
}

// One workout as the assistant reads it: the span, then whichever aggregates the watch reported.
// The app leaves a metric out entirely when it was never measured, so an absent one stays absent
// here instead of coming back as a zero that reads like a measured value. The zones are the
// exception the app does send a zero for: the watch splits every workout it has a heart rate for
// across all five, so a zero there means it measured no time in that zone.
function workoutEntry(entry) {
  const minutes = Math.round(Number(entry.duration_seconds || 0) / 60);
  const result = {
    type: String(entry.activity || "unknown"),
    start: formatLocalClock(entry.timestamp),
    end: formatLocalClock(entry.end_time),
    duration_minutes: minutes,
    duration_text: `${Math.floor(minutes / 60)}h ${minutes % 60}min`,
  };
  if (entry.name) result.name = entry.name;
  // The only value dropped here is one that is not a number at all.
  const aggregates = [
    ...WORKOUT_AGGREGATES,
    ...Object.keys(entry).filter((key) => WORKOUT_UNIT_NAMED.some((prefix) => key.startsWith(prefix))),
  ];
  for (const key of aggregates) {
    const value = nullableNumber(entry[key]);
    if (value !== null) result[key] = value;
  }
  return result;
}

function workoutEntries(records) {
  return records
    .flatMap((record) => (Array.isArray(record.workouts) ? record.workouts : []))
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
    .map(workoutEntry);
}

function parseDays(rawDays) {
  if (rawDays === undefined) return 3;
  if (!Number.isSafeInteger(rawDays) || rawDays < 1 || rawDays > MAX_READ_DAYS) {
    throw new Error(`days must be an integer between 1 and ${MAX_READ_DAYS}`);
  }
  return rawDays;
}

function readHealthToolResult(dataDir, args = {}) {
  const dataType = args.data_type ?? "current_status";
  if (!DATA_TYPES.includes(dataType)) {
    throw new Error(`unknown data_type: ${dataType}`);
  }
  const days = parseDays(args.days);
  if (args.sleep_detail !== undefined && !SLEEP_DETAILS.includes(args.sleep_detail)) {
    throw new Error("sleep_detail must be curve or summary");
  }
  if (args.resolution !== undefined && !RESOLUTIONS.includes(args.resolution)) {
    throw new Error("resolution must be auto or raw");
  }
  if (args.resolution === "raw" && args.bucket_minutes !== undefined) {
    throw new Error("bucket_minutes cannot be used when resolution is raw");
  }
  const now = new Date();
  const today = formatLocalDate(now);
  const windowQuery = dataType === "timeseries"
    ? parseTimeWindow(args, days, now)
    : null;
  const records = windowQuery
    ? readHealthRecordsForDates(dataDir, windowQuery.dates, "all")
    : readHealthRecords(dataDir, dataType === "current_status" ? 3 : days, "all", now);
  const needsSummaries = dataType === "current_status" || dataType === "heart_rate";
  const needsSleep = dataType === "current_status" || dataType === "sleep";
  const sleepParams = needsSummaries || needsSleep ? readSleepParams() : null;
  const summaries = needsSummaries
    ? records.map((record) => dailySummary(record, sleepParams)).sort((a, b) => a.date.localeCompare(b.date))
    : [];
  const todayRecord = records.find((record) => record.date === today) || {};
  const includeSleepCurve = dataType === "current_status"
    ? args.sleep_detail === "curve"
    : args.sleep_detail !== "summary";
  const sleep = needsSleep
    ? sleepSessions(records, { dataDir, includeCurve: includeSleepCurve, sleepParams })
    : [];
  const resultBase = { success: true, data_type: dataType, last_ingest_at: lastIngestAt(records) };
  // The profile describes the person, not the day, so it is attached once to every answer rather
  // than repeated per day summary.
  const profile = readProfile(dataDir);
  const withContext = (result) => ({ ...result, ...(profile ? { profile } : {}), ...(todayRecord.cycle ? { cycle: todayRecord.cycle } : {}) });
  if (dataType === "current_status") {
    const currentReadings = Object.assign({}, ...["heart_rate", "spo2", "stress", "hrv", "temperature"].map((key) =>
      readingFields(latestSeriesSample(todayRecord, key), key)));
    const latestMainSleep = sleep.find((session) => session.type === "sleep" && !session.continuation_of)
      || sleep.find((session) => session.type === "sleep")
      || null;
    const rawLiveSleep = readLiveSleepState(dataDir);
    const liveSleep = rawLiveSleep ? {
      ...rawLiveSleep,
      received_local: formatLocalClock(rawLiveSleep.received_at),
      last_transition_local: rawLiveSleep.last_transition_at ? formatLocalClock(rawLiveSleep.last_transition_at) : null,
      timestamp_semantics: "phone_received_at",
    } : null;
    return withContext({ ...resultBase, today_steps: summaries.find((summary) => summary.date === today)?.steps ?? null, today_calories: summaries.find((summary) => summary.date === today)?.calories ?? null, ...currentReadings, sleep_score: nullableNumber(latestSleepStats(todayRecord)?.sleep_score), sleep_stats: latestSleepStats(todayRecord), latest_sleep: sleep[0] || null, latest_main_sleep: latestMainSleep, live_sleep: liveSleep });
  }
  const range = { ...resultBase, days: windowQuery ? windowQuery.days : days };
  if (dataType === "heart_rate") {
    const result = withContext({ ...range, ...readingFields(records.map((record) => latestSeriesSample(record, "heart_rate")).find((sample) => sample !== null), "latest_heart_rate"), daily_summaries: summaries.map(({ date, hr_max, hr_min, hr_avg, hr_resting }) => ({ date, hr_max, hr_min, hr_avg, hr_resting })) });
    return args.heart_rate_detail === "hourly" ? { ...result, detail: "hourly", hourly_summaries: hourlyHeartRateSummaries(records) } : result;
  }
  if (dataType === "sleep") return withContext({ ...range, recent_sleep_list: sleep, recent_sleep_stats_list: sleepStatsList(records) });
  if (dataType === "timeseries") {
    const config = readIntradayParams();
    const metrics = resolveRequestedMetrics(args.metrics, config.default_metrics);
    const raw = args.resolution === "raw";
    const stepMin = raw ? null : resolveStepMinutes(windowQuery.spanMinutes, args, config);
    const dayStartCache = new Map();
    const chronological = [...records].sort((a, b) => a.date.localeCompare(b.date));
    return withContext({
      ...range,
      window: formatWindowMeta(windowQuery),
      step_min: stepMin,
      resolution: raw ? "raw" : (args.bucket_minutes !== undefined ? "custom" : "auto"),
      metrics,
      note: formatDownsampleNote(stepMin, raw, config),
      timeseries: chronological.map((record) => seriesForRecord(record, { metrics, window: windowQuery, stepMin, dayStartCache })),
    });
  }
  return withContext({ ...range, training_load: trainingLoad(dataDir, days, args, now) });
}

function resolveDailyIncludes(rawInclude) {
  if (rawInclude === undefined) return ["summary"];
  if (!Array.isArray(rawInclude) || rawInclude.length === 0) {
    throw new Error(`include must be a non-empty array of: ${DAILY_INCLUDES.join(", ")}`);
  }
  const unique = [];
  for (const item of rawInclude) {
    const key = String(item);
    if (!DAILY_INCLUDES.includes(key)) {
      throw new Error(`unknown include section: ${key}`);
    }
    if (!unique.includes(key)) unique.push(key);
  }
  return unique;
}

function readDailyToolResult(dataDir, args = {}) {
  const days = parseDays(args.days);
  const include = resolveDailyIncludes(args.include);
  const now = new Date();
  const today = formatLocalDate(now);
  const records = readHealthRecords(dataDir, days, "all", now);
  const todayRecord = records.find((record) => record.date === today) || {};
  const profile = readProfile(dataDir);
  const result = {
    success: true,
    data_type: "daily",
    last_ingest_at: lastIngestAt(records),
    days,
    include,
  };
  if (include.includes("summary")) {
    const sleepParams = readSleepParams();
    result.summaries = records.map((record) => dailySummary(record, sleepParams)).sort((a, b) => a.date.localeCompare(b.date));
  }
  if (include.includes("workouts")) {
    result.recent_workout_list = workoutEntries(records);
  }
  if (include.includes("body_battery")) {
    result.body_battery = bodyBattery(dataDir, days, now);
  }
  if (profile) result.profile = profile;
  if (todayRecord.cycle) result.cycle = todayRecord.cycle;
  return result;
}

function readDayResource(dataDir, date) {
  if (typeof date !== "string" || !validDate(date)) {
    throw new McpError(ErrorCode.InvalidParams, "date must be YYYY-MM-DD");
  }
  let record;
  try {
    record = readNormalizedDayRecord(dataDir, date, "all", readCycleConfig(dataDir), { strict: true });
  } catch (error) {
    if (error?.code === "CORRUPT_DAY_FILE") {
      throw new McpError(ErrorCode.InternalError, error.message);
    }
    throw error;
  }
  if (!record) {
    throw new McpError(ErrorCode.InvalidParams, `No health data for ${date}`);
  }
  return {
    date: record.date || date,
    last_ingest_at: lastIngestAt([record]),
    summary: dailySummary(record, readSleepParams()),
    workouts: workoutEntries([record]),
    ...(record.cycle ? { cycle: record.cycle } : {}),
  };
}

module.exports = {
  DAILY_INCLUDES,
  HEART_RATE_DETAILS,
  RESOLUTIONS,
  SLEEP_DETAILS,
  TRAINING_LOAD_DETAILS,
  dailySummary,
  readDailyToolResult,
  readDayResource,
  readHealthToolResult,
};
