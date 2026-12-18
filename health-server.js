require("dotenv").config();

const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { hostHeaderValidation } = require("@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js");
const { z } = require("zod");
const { buildAllowedHosts, installRequestObservability, mountMcpEndpoint } = require("./shared/http-runtime");
const { METHODS: TRAINING_LOAD_METHODS, METHOD_UNITS, addDays, computeTrainingLoad, localDateStart } = require("./training-load");

const DEFAULT_DATA_DIR = "/var/lib/health-mcp";
const VALID_TYPES = new Set(["steps", "heart_rate", "sleep", "workouts", "all"]);
const DATA_TYPES = ["current_status", "steps", "heart_rate", "sleep", "workouts", "daily_summary", "series", "intraday", "body_battery", "training_load", "all"];
const TIME_RANGES = ["three_days", "today"];
const HEART_RATE_DETAILS = ["daily", "hourly"];
const SLEEP_DETAILS = ["curve", "summary"];
const RESOLUTIONS = ["auto", "raw"];
const TRAINING_LOAD_DETAILS = ["summary", "workouts"];
const MAX_READ_DAYS = 62;
const TZ = process.env.HEALTH_TZ || "Asia/Shanghai";

// Built once: the body battery walk asks for the local date at every local midnight of the whole history.
const LOCAL_DATE_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const LOCAL_CLOCK_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const LOCAL_HM_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function formatLocalDate(date) {
  return LOCAL_DATE_FORMAT.format(date);
}

function validDate(value) {
  return parseDateDay(value) !== null;
}

function ensureDataDir(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

function recordPath(dataDir, date) {
  if (!validDate(date)) throw new Error("date must be YYYY-MM-DD");
  return path.join(ensureDataDir(dataDir), `${date}.json`);
}

function writeRecordAtomic(filePath, record) {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  fs.renameSync(tempPath, filePath);
}

function readRecord(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function parseDateDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const millis = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const date = new Date(millis);
  return date.getUTCFullYear() === Number(match[1]) && date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3])
    ? Math.floor(millis / 86400000) : null;
}

function normalizePositiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`${name} must be a positive integer`);
  return number;
}

function normalizeCycleConfig(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be an object");
  if (body.enabled === false) return { enabled: false };
  if (body.enabled !== true) throw new Error("enabled must be true or false");
  const lastStart = String(body.last_start || "");
  const lastConfirmed = body.last_confirmed ? String(body.last_confirmed) : null;
  if (parseDateDay(lastStart) === null) throw new Error("last_start must be YYYY-MM-DD");
  if (lastConfirmed !== null && parseDateDay(lastConfirmed) === null) throw new Error("last_confirmed must be YYYY-MM-DD");
  const cycleLengthDays = normalizePositiveInteger(body.cycle_length_days, "cycle_length_days");
  const cyclePeriodDays = normalizePositiveInteger(body.cycle_period_days, "cycle_period_days");
  if (cyclePeriodDays > cycleLengthDays) throw new Error("cycle_period_days must not exceed cycle_length_days");
  return { enabled: true, last_start: lastStart, cycle_length_days: cycleLengthDays, cycle_period_days: cyclePeriodDays, ...(lastConfirmed === null ? {} : { last_confirmed: lastConfirmed }) };
}

function cyclePath(dataDir) { return path.join(ensureDataDir(dataDir), "cycle.json"); }
function readCycleConfig(dataDir) {
  const config = readRecord(cyclePath(dataDir), null);
  if (!config) return null;
  try { const normalized = normalizeCycleConfig(config); return normalized.enabled ? normalized : null; } catch { return null; }
}
function storeCycleConfig(dataDir, body) {
  const config = normalizeCycleConfig(body);
  if (!config.enabled) { try { fs.unlinkSync(cyclePath(dataDir)); } catch (error) { if (error.code !== "ENOENT") throw error; } return config; }
  writeRecordAtomic(cyclePath(dataDir), config);
  return config;
}
function cycleContextForDate(config, date) {
  if (!config || config.enabled !== true) return null;
  const targetDay = parseDateDay(date); const anchorDay = parseDateDay(config.last_start);
  const cycleLengthDays = Number(config.cycle_length_days); const cyclePeriodDays = Number(config.cycle_period_days);
  if (targetDay === null || anchorDay === null || !Number.isSafeInteger(cycleLengthDays) || cycleLengthDays <= 0 || !Number.isSafeInteger(cyclePeriodDays) || cyclePeriodDays <= 0 || cyclePeriodDays > cycleLengthDays) return null;
  const offset = ((targetDay - anchorDay) % cycleLengthDays + cycleLengthDays) % cycleLengthDays;
  const cycleStartDay = targetDay - offset;
  const confirmedDay = parseDateDay(config.last_confirmed);
  const confirmed = confirmedDay !== null && confirmedDay >= cycleStartDay && confirmedDay < cycleStartDay + cycleLengthDays;
  const periodDay = offset + 1;
  if (periodDay <= cyclePeriodDays) return { period_day: periodDay, confirmed };
  const daysUntilPeriod = cycleLengthDays - offset;
  return daysUntilPeriod <= 3 ? { days_until_period: daysUntilPeriod, confirmed } : null;
}

// Same shape of problem as the cycle config: the body profile is not day-scoped, so the server
// keeps one copy of it. It arrives inside a day body because that is the only authenticated channel
// the app has, and is hoisted straight back out into its own file here.
function normalizeProfile(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("profile must be an object");
  const profile = {};
  const heightCm = nullableNumber(raw.height_cm);
  const weightKg = nullableNumber(raw.weight_kg);
  const age = nullableNumber(raw.age);
  if (heightCm !== null) profile.height_cm = heightCm;
  if (weightKg !== null) profile.weight_kg = weightKg;
  if (age !== null) profile.age = age;
  if (typeof raw.gender === "string" && raw.gender) profile.gender = raw.gender;
  if (validDate(raw.birthday)) profile.birthday = String(raw.birthday);
  return profile;
}

function profilePath(dataDir) { return path.join(ensureDataDir(dataDir), "profile.json"); }

function storeProfile(dataDir, raw) {
  const profile = normalizeProfile(raw);
  const filePath = profilePath(dataDir);
  // The app repeats the profile on every day body of every run, so this would otherwise rewrite an
  // identical file several times per sync. normalizeProfile fixes the key order, so a plain string
  // compare tells an unchanged profile from an edited one.
  if (JSON.stringify(readRecord(filePath, null)) === JSON.stringify(profile)) {
    return profile;
  }
  writeRecordAtomic(filePath, profile);
  return profile;
}

function readProfile(dataDir) {
  const profile = readRecord(profilePath(dataDir), null);
  return profile && typeof profile === "object" && !Array.isArray(profile) ? profile : null;
}

function normalizeSleepSession(rawSession) {
  if (!rawSession || typeof rawSession !== "object") return null;
  const endDate = new Date(rawSession.session_end_time || rawSession.end || "");
  const durationSeconds = Math.max(0, Number(rawSession.duration_seconds || 0));
  if (Number.isNaN(endDate.getTime()) || durationSeconds <= 0) return null;

  const stages = (Array.isArray(rawSession.stages) ? rawSession.stages : [])
    .map((stage) => {
      const start = new Date(stage.start_time || "");
      const end = new Date(stage.end_time || "");
      const seconds = Math.max(0, Number(stage.duration_seconds || 0));
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return null;
      return {
        stage: String(stage.stage || "unknown"),
        start: start.toISOString(),
        end: end.toISOString(),
        duration_seconds: seconds || Math.round((end - start) / 1000),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.start.localeCompare(b.start));

  const explicitStart = new Date(rawSession.session_start_time || rawSession.start || "");
  const derivedStart = stages[0]?.start || new Date(endDate.getTime() - durationSeconds * 1000).toISOString();
  const start = Number.isNaN(explicitStart.getTime()) ? derivedStart : explicitStart.toISOString();
  const end = endDate.toISOString();
  return {
    session_key: `${end}|${Math.round(durationSeconds)}`,
    start,
    end,
    duration_min: Math.round(durationSeconds / 60),
    stages,
  };
}

function sleepStageMetricKey(stage) {
  const name = String(stage ?? "").trim().toLowerCase();
  if (name === "1" || name === "3" || name === "7" || name.includes("awake") || name.includes("out_of_bed")) {
    return "awake_min";
  }
  // The app's fifth stage, tagged on the watch's own naps. No other bucket claims the name, so it
  // does not matter where it sits in the chain; without it a nap's minutes would be counted in the
  // day's sleep total but in no stage of it.
  if (name.includes("nap")) return "nap_min";
  if (name === "4" || name.includes("light")) return "light_min";
  if (name === "5" || name.includes("deep")) return "deep_min";
  if (name === "6" || name.includes("rem")) return "rem_min";
  return null;
}

function stageMinutesOf(session, keys) {
  return (Array.isArray(session.stages) ? session.stages : []).reduce((total, stage) => keys.includes(sleepStageMetricKey(stage.stage)) ? total + Math.round(Number(stage.duration_seconds || 0) / 60) : total, 0);
}

// 原始小睡标签：手环明确打了 nap 阶段，或整段没有一刻
// 深睡/浅睡/REM、只有清醒。没有阶段信息的会话无从判断，不算小睡——旧版把整夜当一个对象
// 上传的那条路径不能因此被误判成白天的小睡。
function isNapSession(session) {
  return stageMinutesOf(session, ["nap_min"]) > 0
    || (stageMinutesOf(session, ["awake_min"]) > 0 && stageMinutesOf(session, ["deep_min", "light_min", "rem_min"]) === 0);
}

const SLEEP_PARAMS_PATH = path.join(__dirname, "sleep.json");
const INTRADAY_PARAMS_PATH = path.join(__dirname, "intraday.json");
const DEFAULT_SLEEP_HR_CURVE_INTERVAL_MINUTES = 15;
const MAX_SLEEP_VITALS_BACKFILL_DAYS = 3;
const LOCAL_HOUR_FORMAT = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" });

function readSleepParams() {
  const raw = JSON.parse(fs.readFileSync(SLEEP_PARAMS_PATH, "utf8"));
  const interval = raw.hr_curve_interval_minutes === undefined
    ? DEFAULT_SLEEP_HR_CURVE_INTERVAL_MINUTES
    : raw.hr_curve_interval_minutes;
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 1440) {
    throw new Error("sleep.json hr_curve_interval_minutes must be an integer between 1 and 1440");
  }
  return { ...raw, hr_curve_interval_minutes: interval };
}

function readIntradayParams() {
  return JSON.parse(fs.readFileSync(INTRADAY_PARAMS_PATH, "utf8"));
}

// 读取时关联同一醒来日的相邻睡眠。设备的 nap 标签保留在原始阶段里；关联是时间规则推断，
// 不改落盘、不填补间隔，也不把只有清醒阶段的会话当成睡着。展示与身体电量共用这一结果。
function classifySleepSessions(sessions, params = readSleepParams()) {
  const classified = [];
  for (const session of [...sessions].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const sourceNap = isNapSession(session);
    const previous = classified.at(-1);
    const gap = previous ? Date.parse(session.start) - Date.parse(previous.session.end) : null;
    const continues = previous && !previous.nap
      && (!sourceNap || stageMinutesOf(session, ["nap_min"]) > 0)
      && gap >= 0 && gap <= params.continuation_max_gap_minutes * MINUTE_MS
      && formatLocalDate(new Date(previous.session.end)) === formatLocalDate(new Date(session.start))
      && formatLocalDate(new Date(previous.session.end)) === formatLocalDate(new Date(session.end))
      && Number(LOCAL_HOUR_FORMAT.format(new Date(session.start))) < params.continuation_before_hour;
    classified.push({
      session,
      sourceNap,
      nap: sourceNap && !continues,
      continuationOf: continues ? previous.continuationOf ?? previous.session.start : null,
      gapMinutes: continues ? Math.round(gap / MINUTE_MS) : null,
    });
  }
  return classified;
}

function summarizeSleepSessions(sessions, updatedAt) {
  const summary = {
    duration_min: 0,
    deep_min: 0,
    light_min: 0,
    rem_min: 0,
    awake_min: 0,
    nap_min: 0,
    start: sessions[0]?.start || "",
    end: sessions[sessions.length - 1]?.end || "",
    updatedAt,
  };
  for (const session of sessions) {
    summary.duration_min += Number(session.duration_min || 0);
    for (const stage of session.stages || []) {
      const minutes = Math.round(Number(stage.duration_seconds || 0) / 60);
      const key = sleepStageMetricKey(stage.stage);
      if (key) summary[key] += minutes;
    }
  }
  return summary;
}

// Two sessions are the same night when their [start, end] spans overlap. A night that grew between
// uploads (a later fetch extended its tail) comes back with a later end; keyed on end|duration it
// would land beside the stored short version and be summed twice, so instead it replaces it. Truly
// separate sessions on one day (a nap and the night) do not overlap and are both kept.
function sleepSessionsOverlap(a, b) {
  return a.start < b.end && b.start < a.end;
}

// 较晚结束或捕获更多睡眠的版本更完整；同一起止、时长的补传则更新阶段。
function moreCompleteSleepSession(a, b) {
  if (a.end !== b.end) return a.end > b.end ? a : b;
  if (a.start === b.start && a.duration_min === b.duration_min) return b;
  return Number(b.duration_min || 0) > Number(a.duration_min || 0) ? b : a;
}

function upsertSleepSession(sessions, incoming) {
  const overlapIndex = sessions.findIndex((existing) => sleepSessionsOverlap(existing, incoming));
  if (overlapIndex === -1) {
    sessions.push(incoming);
  } else {
    sessions[overlapIndex] = moreCompleteSleepSession(sessions[overlapIndex], incoming);
  }
}

function mergeSleepSessionsForDate(dataDir, date, incoming, updatedAt) {
  const filePath = recordPath(dataDir, date);
  const record = readRecord(filePath, { date });
  const stored = Array.isArray(record.sleep_sessions) ? record.sleep_sessions : [];
  for (const session of stored) delete session.score;
  // Rebuild through the same overlap rule so a file written by the old end|duration merge, which
  // could hold one night twice, heals itself the next time any data for its date arrives.
  const sessions = [];
  for (const session of stored) upsertSleepSession(sessions, session);
  for (const session of incoming) upsertSleepSession(sessions, session);
  record.sleep_sessions = sessions.sort((a, b) => a.end.localeCompare(b.end));
  record.sleep = summarizeSleepSessions(record.sleep_sessions, updatedAt);
  // 这一夜跨日落在别的日文件上时，那个文件也要留下这次上传的时刻。
  record.ingestedAt = updatedAt;
  writeRecordAtomic(filePath, record);
  return record;
}

// 夜醒通知：睡眠阶段随 App 每次同步上传——后台按小时、解锁屏幕后立刻一次——所以夜里的清醒时段
// 当晚就能到服务器。MCP 客户端都是自己发起请求的拉取方，服务端把见过的夜醒事件记在
// wake-events.json 里，谁问就给谁；health_wait_for_wake 把请求挂住直到事件到达，于是拉取就成了推送。
// 阈值和等待时长在项目根目录的 wake-notify.json 里，每次调用重新读取。
const WAKE_NOTIFY_PARAMS_PATH = path.join(__dirname, "wake-notify.json");

function readWakeNotifyParams() {
  return JSON.parse(fs.readFileSync(WAKE_NOTIFY_PARAMS_PATH, "utf8"));
}

function wakeEventsPath(dataDir) { return path.join(ensureDataDir(dataDir), "wake-events.json"); }

function readWakeEventStore(dataDir) {
  return readRecord(wakeEventsPath(dataDir), { events: [] });
}

function sleepStageSeconds(stages, keys) {
  return stages.reduce((total, stage) => keys.has(sleepStageMetricKey(stage.stage)) ? total + Number(stage.duration_seconds || 0) : total, 0);
}

const SLEEPING_MIN_KEYS = new Set(["deep_min", "light_min", "rem_min"]);

function sleepSessionNight(session) { return formatLocalDate(new Date(session.end)); }

// 夜醒 = 一夜的睡眠里头、后面还接着睡眠的清醒时段。收尾那次醒来是起床不是夜醒，小睡也不算
// （它整段都是清醒推断出来的，本就没有「夜里」可言）。时长阈值不在这里判，留给读取时按当时的
// wake-notify.json 过滤，改了阈值对全部历史立刻生效。
function wakeEventsForSession(session) {
  const stages = Array.isArray(session.stages) ? session.stages : [];
  if (sleepStageSeconds(stages, SLEEPING_MIN_KEYS) === 0) return [];
  if (sleepStageSeconds(stages, new Set(["nap_min"])) > 0) return [];
  const night = sleepSessionNight(session);
  const events = [];
  for (let index = 0; index < stages.length; index += 1) {
    const stage = stages[index];
    if (sleepStageMetricKey(stage.stage) !== "awake_min") continue;
    const sleptAgain = stages.slice(index + 1).some((later) => SLEEPING_MIN_KEYS.has(sleepStageMetricKey(later.stage)));
    if (!sleptAgain) continue;
    events.push({
      id: `${night}|${stage.start}`,
      night,
      start: stage.start,
      end: stage.end,
      awake_minutes: Math.round(Number(stage.duration_seconds || 0) / 60),
    });
  }
  return events;
}

// 见过的事件不重发：同一夜每次同步都会重传，重传不是新的夜醒。首次见到的时间就是它的 received_at，
// seq 也一并保留，所以客户端带上次的 next_since 回来，只会拿到此后新收到的事件——同一次上传里的
// 多条也不会漏。这次上传碰到的夜以落盘结果为准，被修正掉的那条不留影子；别的夜原样不动。
function recordWakeEvents(dataDir, sessions, receivedAt) {
  const filePath = wakeEventsPath(dataDir);
  const store = readWakeEventStore(dataDir);
  const nights = new Set(sessions.map(sleepSessionNight));
  const events = store.events.filter((event) => !nights.has(event.night));
  const priorById = new Map(store.events.filter((event) => nights.has(event.night)).map((event) => [event.id, event]));
  let seq = store.events.reduce((max, event) => Math.max(max, event.seq), 0);
  let changed = events.length !== store.events.length;
  for (const event of sessions.flatMap((session) => wakeEventsForSession(session))) {
    const prior = priorById.get(event.id);
    if (prior) {
      events.push(prior);
      priorById.delete(event.id);
      continue;
    }
    seq += 1;
    events.push({ ...event, seq, received_at: receivedAt });
    changed = true;
  }
  if (!changed) return;
  writeRecordAtomic(filePath, { events: events.sort((a, b) => a.seq - b.seq) });
}

function wakeEventCursor(dataDir) {
  return readWakeEventStore(dataDir).events.reduce((max, event) => Math.max(max, event.seq), 0);
}

// 轮询文件而不是等进程内事件：上传端和 MCP server 谁先谁后、服务重启过几次，都不影响结果，
// 事件一旦落盘就有定论。
async function waitForWakeEvents(dataDir, { since, timeoutSeconds, pollIntervalSeconds }) {
  const params = readWakeNotifyParams();
  const cursor = since === undefined ? wakeEventCursor(dataDir) : since;
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const events = readWakeEventStore(dataDir).events
      .filter((event) => event.seq > cursor && event.awake_minutes >= params.min_awake_minutes);
    if (events.length) return { timed_out: false, since: cursor, next_since: events[events.length - 1].seq, events };
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { timed_out: true, since: cursor, next_since: cursor, events: [] };
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalSeconds * 1000, remainingMs)));
  }
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function roundOrNull(value) {
  return value === null || value === undefined ? null : round1(value);
}

// SpO2, stress, HRV, skin temperature and resting heart rate all arrive as timestamped readings
// and are stored the same way: dedup on the ISO timestamp, so a re-sent window overwrites instead
// of appending. `extraFields` keeps the per-reading detail (stress level) alongside the value.
function mergeSeries(record, key, entries, updatedAt, extraFields = []) {
  if (!record[key] || !Array.isArray(record[key].samples)) {
    record[key] = { samples: [] };
  }
  const samples = record[key].samples;
  for (const entry of entries) {
    const ts = entry.timestamp || entry.ts || entry.time;
    const value = Number(entry.value);
    if (!ts || !Number.isFinite(value)) continue;
    let sample = samples.find((existing) => existing.ts === ts);
    if (!sample) {
      sample = { ts, value };
      samples.push(sample);
    } else {
      sample.value = value;
    }
    for (const field of extraFields) {
      if (entry[field] !== undefined) sample[field] = entry[field];
    }
  }
  samples.sort((a, b) => a.ts.localeCompare(b.ts));
  const values = samples.map((sample) => sample.value).filter(Number.isFinite);
  record[key].avg = values.length ? round1(values.reduce((sum, value) => sum + value, 0) / values.length) : undefined;
  record[key].updatedAt = updatedAt;
}

// Whole-object entries keyed on their timestamp: one emotion or sleep apnea reading per slot,
// one workout per start time. A re-send replaces that slot instead of growing the list.
function mergeDatedList(record, key, entries) {
  if (!Array.isArray(record[key])) record[key] = [];
  for (const entry of entries) {
    const ts = entry.timestamp;
    if (!ts) continue;
    const index = record[key].findIndex((existing) => existing.timestamp === ts);
    if (index === -1) {
      record[key].push(entry);
    } else {
      record[key][index] = entry;
    }
  }
  record[key].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
}

// 这些生理测量及其基线的 0 是旧上传端传出的未测量占位值。次数、时长、RDI、基线所需天数等
// 字段里的 0 有实际含义，保留；这里只列字段语义，不引入可调的生理阈值。
const SLEEP_STATS_POSITIVE_FIELDS = new Set([
  "min_heart_rate", "max_heart_rate", "avg_heart_rate", "min_heart_rate_baseline", "max_heart_rate_baseline",
  "min_oxygen_saturation", "max_oxygen_saturation", "avg_oxygen_saturation", "min_oxygen_saturation_baseline", "max_oxygen_saturation_baseline",
  "min_breath_rate", "max_breath_rate", "avg_breath_rate", "min_breath_rate_baseline", "max_breath_rate_baseline",
  "avg_hrv", "min_hrv_baseline", "max_hrv_baseline",
]);

function sameSleepStats(a, b) {
  // 入睡时刻是手机数据库里报告的标识，醒来时间被修正不应生成第二份报告。缺此字段的旧客户端
  // 继续按 timestamp 替换；同 timestamp 的入睡时刻更正也保留原本的替换语义。
  return Date.parse(a.timestamp) === Date.parse(b.timestamp)
    || Boolean(a.fall_asleep_time && b.fall_asleep_time
      && Date.parse(a.fall_asleep_time) === Date.parse(b.fall_asleep_time));
}

function normalizeSleepStats(stored, incoming = []) {
  let reports = [];
  // 旧写入端已按报告时间排序；读取依次保留较后项。新上传永远排在历史之后，
  // 因此醒来时间改早也会替换。只复制到内存，读取历史不改写磁盘。
  for (const entry of [...stored, ...incoming]) {
    if (!entry.timestamp) continue;
    const report = Object.fromEntries(Object.entries(entry).filter(([key, value]) => !(SLEEP_STATS_POSITIVE_FIELDS.has(key) && value === 0)));
    reports = reports.filter((existing) => !sameSleepStats(existing, report));
    reports.push(report);
  }
  return reports.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

// A later upload is the day's authoritative snapshot: a corrected (smaller) total replaces the
// stored one, so a bad reading washes out instead of being pinned forever by Math.max.
function mergeTotal(record, key, incoming, updatedAt) {
  record[key] = { total: incoming, updatedAt };
}

function latestSleepStats(record) {
  const stats = normalizeSleepStats(record?.sleep_stats || []);
  const sessions = record?.sleep_sessions?.length ? record.sleep_sessions : (record?.sleep ? [record.sleep] : []);
  const classified = stats.map((report) => {
    const start = Date.parse(report.fall_asleep_time);
    const end = Date.parse(report.wakeup_time || report.rising_time || report.timestamp);
    const session = sessions.find((candidate) => Number.isFinite(start)
      ? start < Date.parse(candidate.end) && (Date.parse(candidate.start) <= start || Date.parse(candidate.start) < end)
      : Date.parse(candidate.start) < end && end <= Date.parse(candidate.end));
    return { report, session };
  });
  // 报告仍按设备原始会话选择。续睡关联不把前半夜的评分扩展成整晚评分，也不以续睡的
  // 空报告覆盖前半夜报告；每份报告自身的起止时刻明确它的范围。
  const nights = classified.filter(({ session }) => session && !isNapSession(session));
  if (nights.length) return nights.at(-1).report;
  // 无法对应会话的旧报告不按时间阈值猜测类型：当天有评分的报告是可识别的夜报；否则保留
  // 当天最新的未知报告。明确对应午睡的报告只留在明细；绝不从别天或别份报告补上缺失评分。
  const unknown = classified.filter(({ session }) => !session);
  return unknown.filter(({ report }) => nullableNumber(report.sleep_score) !== null).at(-1)?.report
    ?? unknown.at(-1)?.report ?? null;
}

function mergeHealthData(dataDir, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be an object");
  const date = body.date || formatLocalDate(new Date());
  const filePath = recordPath(dataDir, date);
  let current = readRecord(filePath, { date });
  if (!current.date) current.date = date;
  if (current.sleep) delete current.sleep.score;
  for (const session of current.sleep_sessions || []) delete session.score;

  const type = body.type;
  const data = body.data || {};
  const now = new Date().toISOString();
  const sleepSessionsByDate = new Map();

  if (Array.isArray(body.sleep)) {
    for (const rawSession of body.sleep) {
      const session = normalizeSleepSession(rawSession);
      if (!session) continue;
      const sessionDate = formatLocalDate(new Date(session.end));
      if (!sleepSessionsByDate.has(sessionDate)) sleepSessionsByDate.set(sessionDate, []);
      sleepSessionsByDate.get(sessionDate).push(session);
    }
    const storedSessions = [];
    for (const [sessionDate, sessions] of sleepSessionsByDate) {
      const merged = mergeSleepSessionsForDate(dataDir, sessionDate, sessions, now);
      storedSessions.push(...merged.sleep_sessions);
    }
    // 从落盘后的会话推导，而不是从这次上传的原文：合并规则可能保留了更完整的那一版。
    recordWakeEvents(dataDir, storedSessions, now);
    if (sleepSessionsByDate.has(date)) {
      current = readRecord(filePath, current);
    } else if (current.sleep?.end) {
      const incomingEnds = new Set([...sleepSessionsByDate.values()].flat().map((session) => session.end));
      const oldEnd = new Date(current.sleep.end);
      if (!Number.isNaN(oldEnd.getTime()) && incomingEnds.has(oldEnd.toISOString())) {
        delete current.sleep;
        delete current.sleep_sessions;
      }
    }
  }

  if (type === "steps" || body.steps !== undefined) {
    if (Array.isArray(body.steps)) {
      // 带粒度的上传是本地截至当前的整日快照；重建可移除旧粒度桶和已纠正的零步数桶。
      if (body.steps_bucket_seconds !== undefined) {
        current.steps = { samples: [], bucket_seconds: normalizePositiveInteger(body.steps_bucket_seconds, "steps_bucket_seconds") };
      }
      mergeSeries(current, "steps", body.steps, now);
      // mergeSeries publishes a mean, and for steps that would read as a per-bucket average next to
      // every other series' per-day one. The figure that means something here is the day's sum.
      delete current.steps.avg;
      current.steps.total = current.steps.samples.reduce((sum, sample) => sum + sample.value, 0);
    } else {
      const value = type === "steps" ? data : (body.steps || {});
      current.steps = { total: Number(value.total || value.count || value.value || 0), updatedAt: now };
    }
  }

  if (type === "heart_rate" || body.heart_rate !== undefined) {
    if (!current.heart_rate) current.heart_rate = { samples: [] };
    if (!Array.isArray(current.heart_rate.samples)) current.heart_rate.samples = [];
    const entries = Array.isArray(body.heart_rate)
      ? body.heart_rate
      : [(type === "heart_rate" ? data : (body.heart_rate || {}))];
    for (const entry of entries) {
      const ts = entry.timestamp || entry.ts || entry.time || now;
      const bpm = Number(entry.value || entry.bpm || 0);
      // A re-sent reading replaces the one already stored for that timestamp instead of being
      // ignored: the app always sends the day from local midnight, so a reading that changed
      // between uploads arrives again, and the later value is the one worth keeping.
      const existing = current.heart_rate.samples.find((sample) => sample.ts === ts);
      if (bpm > 0) {
        if (existing) existing.bpm = bpm;
        else current.heart_rate.samples.push({ ts, bpm });
      }
      if (entry.resting || entry.resting_bpm) {
        current.heart_rate.resting = Number(entry.resting || entry.resting_bpm);
      }
    }
    current.heart_rate.samples.sort((a, b) => a.ts.localeCompare(b.ts));
    const bpms = current.heart_rate.samples.map((sample) => sample.bpm).filter((bpm) => bpm > 0);
    if (bpms.length) current.heart_rate.avg = Math.round(bpms.reduce((sum, bpm) => sum + bpm, 0) / bpms.length);
    current.heart_rate.updatedAt = now;
  }

  for (const caloriesType of ["active_calories", "total_calories"]) {
    if (body[caloriesType] !== undefined) {
      const total = Array.isArray(body[caloriesType])
        ? body[caloriesType].reduce((sum, entry) => sum + Number(entry.calories || 0), 0)
        : Number(body[caloriesType].total || body[caloriesType].count || body[caloriesType].value || 0);
      mergeTotal(current, caloriesType, total, now);
    }
  }
  if (body.distance !== undefined) {
    mergeTotal(current, "distance", Number(body.distance.total || 0), now);
  }
  if (type === "calories" || type === "active_calories") {
    if (!current.active_calories) current.active_calories = { total: 0, updatedAt: now };
    current.active_calories.total += Number(data.calories || data.total || 0);
    current.active_calories.updatedAt = now;
  }

  for (const [key, extraFields] of [
    ["spo2", []],
    ["stress", ["level"]],
    ["hrv", []],
    ["temperature", []],
    ["resting_heart_rate", []],
  ]) {
    if (Array.isArray(body[key])) mergeSeries(current, key, body[key], now, extraFields);
  }
  if (Array.isArray(body.sleep_stats)) current.sleep_stats = normalizeSleepStats(current.sleep_stats || [], body.sleep_stats);
  for (const key of ["emotions", "sleep_apnea", "workouts"]) {
    if (Array.isArray(body[key])) mergeDatedList(current, key, body[key]);
  }
  if (Array.isArray(body.heart_rate_coverage)) {
    // 原始活动历史的整日覆盖快照，不是佩戴状态或所有传感器同步完成的证明。
    current.heart_rate_coverage = body.heart_rate_coverage.map(({ timestamp, end_time, status }) => {
      const start = Date.parse(timestamp); const end = Date.parse(end_time);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || !["observed", "missing"].includes(status)) {
        throw new Error("heart_rate_coverage requires timestamp < end_time and status observed or missing");
      }
      return { timestamp: new Date(start).toISOString(), end_time: new Date(end).toISOString(), status };
    }).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  if (body.profile !== undefined) storeProfile(dataDir, body.profile);

  if (type === "sleep" || (body.sleep !== undefined && !Array.isArray(body.sleep))) {
    const value = type === "sleep" ? data : (body.sleep || {});
    current.sleep = {
      duration_min: Number(value.duration_min || value.duration || 0),
      deep_min: Number(value.deep_min || value.deep || 0),
      light_min: Number(value.light_min || value.light || 0),
      rem_min: Number(value.rem_min || value.rem || 0),
      awake_min: Number(value.awake_min || value.awake || 0),
      start: value.start || value.startTime || "",
      end: value.end || value.endTime || "",
      updatedAt: now,
    };
  }

  // 这次上传的到达时刻，由写入侧记下：只带 workouts、sleep_stats、profile、heart_rate_coverage
  // 的上传不碰任何 updatedAt，读端推断不出来，这里落一个直接的戳。
  current.ingestedAt = now;
  writeRecordAtomic(filePath, current);
  return current;
}

function readNormalizedDayRecord(dataDir, date, type, cycleConfig) {
  const filePath = recordPath(dataDir, date);
  if (!fs.existsSync(filePath)) return null;
  const record = readRecord(filePath, null);
  if (!record) return null;
  // 历史文件中的旧评分字段也不再输出；读取不改写磁盘。
  if (record.sleep) delete record.sleep.score;
  for (const session of record.sleep_sessions || []) delete session.score;
  if (Array.isArray(record.sleep_stats)) record.sleep_stats = normalizeSleepStats(record.sleep_stats);
  const cycle = cycleContextForDate(cycleConfig, record.date || date);
  if (type && type !== "all") {
    const filtered = { date: record.date || date };
    if (record[type]) filtered[type] = record[type];
    if (type === "sleep" && record.sleep_sessions) filtered.sleep_sessions = record.sleep_sessions;
    if (cycle) filtered.cycle = cycle;
    return filtered;
  }
  if (cycle) record.cycle = cycle;
  return record;
}

function readHealthRecordsForDates(dataDir, dates, type) {
  const records = [];
  const cycleConfig = readCycleConfig(dataDir);
  for (const date of dates) {
    const record = readNormalizedDayRecord(dataDir, date, type, cycleConfig);
    if (record) records.push(record);
  }
  return records;
}

function readHealthRecords(dataDir, days, type, now = new Date()) {
  const dates = [];
  for (let index = 0; index < days; index += 1) {
    const dateValue = new Date(now);
    dateValue.setDate(dateValue.getDate() - index);
    dates.push(formatLocalDate(dateValue));
  }
  return readHealthRecordsForDates(dataDir, dates, type);
}

function nullableNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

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

function formatLocalClock(value) {
  const date = new Date(value || "");
  if (Number.isNaN(date.getTime())) return null;
  const parts = LOCAL_CLOCK_FORMAT.formatToParts(date).reduce((result, part) => { result[part.type] = part.value; return result; }, {});
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

function formatLocalHM(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = LOCAL_HM_FORMAT.formatToParts(date).reduce((result, part) => { result[part.type] = part.value; return result; }, {});
  return `${parts.hour}:${parts.minute}`;
}

function localDayStartCached(dateStr, cache) {
  if (!cache.has(dateStr)) cache.set(dateStr, localDateStart(dateStr, formatLocalDate));
  return cache.get(dateStr);
}

// 睡眠会话按醒来日落盘，跨午夜入睡的前半夜心率/血氧样本存在前一日文件。
// 读取这些前置日文件的采样点仅用于非小睡会话的睡眠反查，不改变返回窗口与 last_ingest_at。
function collectVitalsPool(dataDir, records, sessions) {
  const loadedDates = new Set(records.map((record) => record.date).filter(Boolean));
  const extraRecords = [];
  if (dataDir) {
    const extraDates = new Set();
    for (const session of sessions) {
      const startMs = Date.parse(session.start);
      const endMs = Date.parse(session.end);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) continue;
      // 跳过异常超长跨度的脏会话，防止坏时间戳触发海量日文件探测。
      if (endMs - startMs > MAX_SLEEP_VITALS_BACKFILL_DAYS * 86400000) continue;
      let date = formatLocalDate(new Date(startMs));
      const endDate = formatLocalDate(new Date(endMs));
      while (date <= endDate) {
        if (!loadedDates.has(date)) extraDates.add(date);
        date = addDays(date, 1);
      }
    }
    for (const date of [...extraDates].sort()) {
      const filePath = recordPath(dataDir, date);
      if (!fs.existsSync(filePath)) continue;
      const extra = readRecord(filePath, null);
      if (extra) extraRecords.push(extra);
    }
  }
  const byDate = [...extraRecords, ...records].sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
  const hrMap = new Map();
  const spo2Map = new Map();
  for (const record of byDate) {
    for (const sample of record?.heart_rate?.samples || []) {
      const ms = Date.parse(sample.ts || sample.timestamp || sample.time || "");
      const value = nullableNumber(sample.bpm ?? sample.value);
      if (Number.isFinite(ms) && value !== null && value > 0) hrMap.set(ms, value);
    }
    for (const sample of record?.spo2?.samples || []) {
      const ms = Date.parse(sample.ts || sample.timestamp || sample.time || "");
      const value = nullableNumber(sample.value);
      if (Number.isFinite(ms) && value !== null && value > 0) spo2Map.set(ms, value);
    }
  }
  const byTime = (a, b) => a[0] - b[0];
  return {
    heartRate: [...hrMap.entries()].sort(byTime),
    spo2: [...spo2Map.entries()].sort(byTime),
  };
}

function summarizeVitalSamples(samples, includeMaxTime) {
  if (!samples.length) return null;
  let min = samples[0][1]; let minMs = samples[0][0];
  let max = samples[0][1]; let maxMs = samples[0][0];
  let sum = 0;
  for (const [ms, value] of samples) {
    sum += value;
    // 并列极值保留最早出现时刻，便于判断夜间是否较早触底恢复。
    if (value < min) { min = value; minMs = ms; }
    if (value > max) { max = value; maxMs = ms; }
  }
  return {
    min,
    min_at: new Date(minMs).toISOString(),
    min_local: formatLocalClock(minMs),
    max,
    ...(includeMaxTime ? { max_at: new Date(maxMs).toISOString(), max_local: formatLocalClock(maxMs) } : {}),
    avg: round1(sum / samples.length),
    sample_count: samples.length,
  };
}

function buildSleepHrCurve(samples, intervalMinutes, dayStartCache) {
  if (!samples.length) return [];
  const stepMs = intervalMinutes * MINUTE_MS;
  const buckets = new Map();
  for (const [ms, value] of samples) {
    const dayStart = localDayStartCached(formatLocalDate(new Date(ms)), dayStartCache);
    const bucketMs = dayStart + Math.floor((ms - dayStart) / stepMs) * stepMs;
    let bucket = buckets.get(bucketMs);
    if (!bucket) {
      bucket = { sum: 0, min: value, max: value, n: 0 };
      buckets.set(bucketMs, bucket);
    }
    bucket.sum += value;
    if (value < bucket.min) bucket.min = value;
    if (value > bucket.max) bucket.max = value;
    bucket.n += 1;
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([bucketMs, bucket]) => ({
      t: formatLocalHM(bucketMs),
      hr: Math.round(bucket.sum / bucket.n),
      min: bucket.min,
      max: bucket.max,
      n: bucket.n,
    }));
}

// 用离散分钟样本反查单段睡眠内的心率/血氧极值与走势；与手环原生 sleep_stats 口径独立，互不覆盖。
function sleepVitalsForSession(session, vitalsPool, intervalMinutes, includeCurve, dayStartCache) {
  const startMs = Date.parse(session.start);
  const endMs = Date.parse(session.end);
  const validSpan = Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= endMs;
  const hrSamples = validSpan ? vitalsPool.heartRate.filter(([ms]) => ms >= startMs && ms <= endMs) : [];
  const spo2Samples = validSpan ? vitalsPool.spo2.filter(([ms]) => ms >= startMs && ms <= endMs) : [];
  return {
    source: "discrete_samples",
    ...(includeCurve ? { hr_curve_step_min: intervalMinutes } : {}),
    heart_rate: summarizeVitalSamples(hrSamples, true),
    spo2: summarizeVitalSamples(spo2Samples, false),
    ...(includeCurve ? { hr_curve: buildSleepHrCurve(hrSamples, intervalMinutes, dayStartCache) } : {}),
  };
}

// `hasOwnSessions` 说的是这一天有没有独立存下来的 sleep_sessions。有的话 record.sleep 是它们的
// 合计（含午睡），无 stages 的 session 无从知道自己的阶段，只能报未知；没有的话 record.sleep 就是
// 这一夜本身（旧版把整夜当一个对象上传的那条路径），它的阶段值正是这一夜的，直接读。
function sleepSession(record, classification, hasOwnSessions, sampledVitals) {
  const { session, nap: isNap, sourceNap, continuationOf, gapMinutes } = classification;
  const stages = Array.isArray(session.stages) ? session.stages : [];
  const deep = stageMinutesOf(session, ["deep_min"]); const light = stageMinutesOf(session, ["light_min"]); const rem = stageMinutesOf(session, ["rem_min"]); const awake = stageMinutesOf(session, ["awake_min"]);
  const duration = nullableNumber(session.duration_min) ?? 0;
  const toIso = (value) => Number.isNaN(new Date(value || "").getTime()) ? null : new Date(value).toISOString();
  const result = { type: isNap ? "nap" : "sleep", start: formatLocalClock(session.start), end: formatLocalClock(session.end), start_at: toIso(session.start), end_at: toIso(session.end), total_minutes: duration, duration_text: `${Math.floor(duration / 60)}h ${duration % 60}min` };
  if (isNap) return result;
  if (sampledVitals !== undefined) result.sampled_vitals = sampledVitals;
  if (continuationOf !== null) Object.assign(result, {
    source_type: sourceNap ? "nap" : "sleep", continuation_of: toIso(continuationOf), unrecorded_gap_minutes: gapMinutes,
  });
  if (sourceNap) {
    result.unclassified_sleep_minutes = stageMinutesOf(session, ["nap_min"]);
    // nap 只说明睡过，未提供深/浅/REM 分期。混合阶段保留已记录的分钟，不能把未知写成零。
    if (deep + light + rem === 0) return Object.assign(result, {
      deep_sleep_minutes: null, light_sleep_minutes: null, rem_sleep_minutes: null, awake_minutes: awake,
    });
  }
  // A session that carries stages is summed from them — a zero here is the watch saying it spent no
  // time in that stage tonight, never another session's figure standing in. A session without
  // stages can only be read off the day's own fields when the day holds no separate sessions, so
  // record.sleep is this night itself; where separate sessions exist, record.sleep is their total
  // — naps included — and the minutes read as unknown rather than as that total.
  if (!stages.length) return hasOwnSessions
    ? Object.assign(result, { deep_sleep_minutes: null, light_sleep_minutes: null, rem_sleep_minutes: null, awake_minutes: null })
    : Object.assign(result, { deep_sleep_minutes: nullableNumber(record?.sleep?.deep_min) || 0, light_sleep_minutes: nullableNumber(record?.sleep?.light_min) || 0, rem_sleep_minutes: nullableNumber(record?.sleep?.rem_min) || 0, awake_minutes: nullableNumber(record?.sleep?.awake_min) || 0 });
  return Object.assign(result, { deep_sleep_minutes: deep, light_sleep_minutes: light, rem_sleep_minutes: rem, awake_minutes: awake });
}

function sleepSessions(records, { dataDir = null, includeCurve = true, sleepParams = readSleepParams() } = {}) {
  const intervalMinutes = sleepParams.hr_curve_interval_minutes;
  const perRecord = records.map((record) => {
    // 有独立 session 时 record.sleep 只是合计；没有时这个 fallback 把 record.sleep 自己当那一夜。
    const hasOwnSessions = Array.isArray(record.sleep_sessions) && record.sleep_sessions.length > 0;
    const sessions = hasOwnSessions ? record.sleep_sessions : (record.sleep?.start || record.sleep?.end ? [record.sleep] : []);
    return { record, hasOwnSessions, classified: classifySleepSessions(sessions, sleepParams) };
  });
  const nonNapSessions = perRecord.flatMap(({ classified }) => classified.filter(({ nap }) => !nap).map(({ session }) => session));
  const vitalsPool = nonNapSessions.length
    ? collectVitalsPool(dataDir, records, nonNapSessions)
    : { heartRate: [], spo2: [] };
  const dayStartCache = new Map();
  return perRecord.flatMap(({ record, hasOwnSessions, classified }) => classified.map((classification) => {
    const vitals = classification.nap
      ? undefined
      : sleepVitalsForSession(classification.session, vitalsPool, intervalMinutes, includeCurve, dayStartCache);
    return {
      session: sleepSession(record, classification, hasOwnSessions, vitals),
      end: new Date(classification.session.end || "").getTime(),
    };
  })).sort((a, b) => b.end - a.end).map(({ session }) => session);
}

// The watch's own report for each night, newest first, beside the sessions. It is the only place the
// times a stage-only session cannot show live — the night the watch was gone to bed, the time it
// took to fall asleep, the waking and rising times — so a sleep read carries it rather than making
// the assistant ask for it under another data type.
function sleepStatsList(records) {
  return records
    .flatMap((record) => normalizeSleepStats(record.sleep_stats || []))
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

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
  "workout_load", "aerobic_training_effect", "recovery_time_hours",
];

// Pace and step rate share one key across sports but not one unit — seconds per km on land, seconds
// per 100 m in the water — so the app ends their name in the unit it stored. Whatever unit arrived
// is the one that goes back out.
const WORKOUT_UNIT_NAMED = ["avg_pace_", "max_pace_", "avg_step_rate_"];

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

// Every timestamped series a day file holds, under the keys it stores them as. This is the raw
// material an assistant needs to integrate its own curve — e.g. stress against the sleep window —
// which the per-day aggregates elsewhere in this file have already averaged away.
const SERIES_KEYS = ["steps", "heart_rate", "resting_heart_rate", "spo2", "stress", "hrv", "temperature"];

// Whole-object readings the day file keeps as plain arrays rather than samples, one entry per slot
// the watch reported. Their field names and shapes are the watch's own — an emotion's valence and
// arousal, an apnea reading's level, a night's sleep figures — so they come through as they were
// sent. A series the day holds no entry for stays absent, like the ones above it.
const DATED_LIST_KEYS = ["sleep_stats", "emotions", "sleep_apnea", "workouts", "heart_rate_coverage"];
const INTRADAY_NUMERIC_KEYS = new Set(["heart_rate", "steps", "spo2", "stress", "hrv", "temperature"]);
const ALL_METRIC_KEYS = [...SERIES_KEYS, ...DATED_LIST_KEYS, "sleep_sessions"];

function parseQueryTimestamp(value, name, { endOfDay = false } = {}) {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`${name} must not be empty`);
  const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(text);
  if (dateOnly) {
    if (parseDateDay(dateOnly[1]) === null) throw new Error(`${name} is not a valid calendar date`);
    return endOfDay
      ? localDateStart(addDays(dateOnly[1], 1), formatLocalDate) - 1
      : localDateStart(dateOnly[1], formatLocalDate);
  }
  const localClock = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (localClock) {
    const [, dateStr, hh, mm, ss] = localClock;
    const hour = Number(hh); const minute = Number(mm); const second = ss === undefined ? 0 : Number(ss);
    if (parseDateDay(dateStr) === null || hour > 23 || minute > 59 || second > 59) {
      throw new Error(`${name} is not a valid local timestamp`);
    }
    return localDateStart(dateStr, formatLocalDate) + ((hour * 60 + minute) * 60 + second) * 1000;
  }
  const isoWithZone = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(text);
  if (isoWithZone) {
    const [, dateStr, hh, mm, ss] = isoWithZone;
    const hour = Number(hh); const minute = Number(mm); const second = ss === undefined ? 0 : Number(ss);
    if (parseDateDay(dateStr) === null || hour > 23 || minute > 59 || second > 59) {
      throw new Error(`${name} is not a valid ISO timestamp`);
    }
    const ms = Date.parse(text.replace(" ", "T"));
    if (Number.isFinite(ms)) return ms;
  }
  throw new Error(`${name} must be an ISO 8601 timestamp with timezone, YYYY-MM-DD HH:MM, or YYYY-MM-DD`);
}

function parseTimeWindow(args, defaultDays, now = new Date()) {
  const hasFrom = args.from !== undefined && args.from !== null;
  const hasTo = args.to !== undefined && args.to !== null;
  if (!hasFrom && !hasTo) {
    const today = formatLocalDate(now);
    const dates = Array.from({ length: defaultDays }, (_, index) => addDays(today, -index));
    const fromDate = dates[dates.length - 1];
    return {
      explicit: false,
      fromMs: localDateStart(fromDate, formatLocalDate),
      toMs: localDateStart(addDays(today, 1), formatLocalDate) - 1,
      spanMinutes: defaultDays * 1440,
      dates,
      days: defaultDays,
    };
  }
  let toMs = hasTo ? parseQueryTimestamp(args.to, "to", { endOfDay: true }) : now.getTime();
  let fromMs = hasFrom
    ? parseQueryTimestamp(args.from, "from", { endOfDay: false })
    : localDateStart(formatLocalDate(new Date(toMs)), formatLocalDate);
  if (fromMs >= toMs) throw new Error("from must be earlier than to");
  const startDate = formatLocalDate(new Date(fromMs));
  const endDate = formatLocalDate(new Date(toMs));
  const dates = [];
  for (let date = endDate; date >= startDate; date = addDays(date, -1)) {
    dates.push(date);
    if (dates.length > MAX_READ_DAYS) {
      throw new Error(`requested window spans more than ${MAX_READ_DAYS} days`);
    }
  }
  return {
    explicit: true,
    fromMs,
    toMs,
    spanMinutes: Math.max(1, Math.ceil((toMs - fromMs) / MINUTE_MS)),
    dates,
    days: dates.length,
  };
}

function formatWindowMeta(window) {
  return {
    from: new Date(window.fromMs).toISOString(),
    to: new Date(window.toMs).toISOString(),
    from_local: formatLocalClock(window.fromMs),
    to_local: formatLocalClock(window.toMs),
    span_minutes: window.spanMinutes,
  };
}

function resolveRequestedMetrics(rawMetrics, fallback) {
  if (rawMetrics === undefined) return fallback;
  if (!Array.isArray(rawMetrics) || rawMetrics.length === 0) {
    throw new Error("metrics must be a non-empty array of metric keys");
  }
  const unique = [];
  for (const item of rawMetrics) {
    const key = String(item);
    if (!ALL_METRIC_KEYS.includes(key)) {
      throw new Error(`unknown metric: ${key}`);
    }
    if (!unique.includes(key)) unique.push(key);
  }
  return unique;
}

function resolveStepMinutes(spanMinutes, args, config) {
  if (args.bucket_minutes !== undefined) {
    const step = Number(args.bucket_minutes);
    if (!Number.isSafeInteger(step) || step < 1 || step > 1440) {
      throw new Error("bucket_minutes must be an integer between 1 and 1440");
    }
    return step;
  }
  for (const tier of config.tiers || []) {
    if (spanMinutes <= tier.max_span_minutes) return tier.step_minutes;
  }
  return config.default_step_minutes;
}

function filterSeriesSamples(samples, window) {
  if (!window?.explicit) return samples;
  return samples.filter((sample) => {
    const ms = Date.parse(sample.ts || sample.timestamp || sample.time || "");
    return Number.isFinite(ms) && ms >= window.fromMs && ms <= window.toMs;
  });
}

function filterDatedEntries(key, entries, window) {
  if (!window?.explicit) return entries;
  if (key === "heart_rate_coverage" || key === "workouts") {
    const halfOpen = key === "heart_rate_coverage";
    return entries.filter((entry) => {
      const startMs = Date.parse(entry.timestamp || "");
      const endMs = Date.parse(entry.end_time || "");
      if (!Number.isFinite(startMs)) return false;
      if (Number.isFinite(endMs) && endMs >= startMs) {
        return halfOpen
          ? startMs < window.toMs && endMs > window.fromMs
          : startMs <= window.toMs && endMs >= window.fromMs;
      }
      return startMs >= window.fromMs && startMs <= window.toMs;
    });
  }
  if (key === "sleep_stats") {
    return entries.filter((entry) => {
      const startMs = Date.parse(entry.fall_asleep_time || "");
      const endMs = Date.parse(entry.wakeup_time || entry.rising_time || entry.timestamp || "");
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        return startMs <= window.toMs && endMs >= window.fromMs;
      }
      const ms = Date.parse(entry.timestamp || "");
      return Number.isFinite(ms) && ms >= window.fromMs && ms <= window.toMs;
    });
  }
  return entries.filter((entry) => {
    const ms = Date.parse(entry.timestamp || "");
    return Number.isFinite(ms) && ms >= window.fromMs && ms <= window.toMs;
  });
}

function filterSleepSessionEntries(sessions, window) {
  const cleaned = sessions.map(({ session_key, ...session }) => session);
  if (!window?.explicit) return cleaned;
  return cleaned.filter((session) => {
    const startMs = Date.parse(session.start || "");
    const endMs = Date.parse(session.end || "");
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return false;
    return startMs <= window.toMs && endMs >= window.fromMs;
  });
}

function downsampleNumericSamples(date, key, samples, stepMin, window, dayStartCache) {
  const filtered = filterSeriesSamples(samples, window);
  if (!filtered.length) return [];
  const stepMs = stepMin * MINUTE_MS;
  const dayStart = localDayStartCached(date, dayStartCache);
  const buckets = new Map();
  for (const sample of filtered) {
    const ms = Date.parse(sample.ts || sample.timestamp || sample.time || "");
    const value = nullableNumber(key === "heart_rate" ? sample.bpm ?? sample.value : sample.value);
    if (!Number.isFinite(ms) || value === null) continue;
    if (key !== "temperature" && value <= 0) continue;
    const bucketMs = dayStart + Math.floor((ms - dayStart) / stepMs) * stepMs;
    let bucket = buckets.get(bucketMs);
    if (!bucket) {
      bucket = { sum: 0, min: value, max: value, n: 0 };
      buckets.set(bucketMs, bucket);
    }
    bucket.sum += value;
    if (value < bucket.min) bucket.min = value;
    if (value > bucket.max) bucket.max = value;
    bucket.n += 1;
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([bucketMs, bucket]) => key === "steps"
      ? { t: formatLocalHM(bucketMs), sum: Math.round(bucket.sum) }
      : { t: formatLocalHM(bucketMs), avg: round1(bucket.sum / bucket.n), min: round1(bucket.min), max: round1(bucket.max), n: bucket.n });
}

function formatDownsampleNote(stepMin, raw, config = null) {
  if (raw) return "Raw unaggregated samples within window. Missing timestamps mean no samples (not zero).";
  if (stepMin === 1) return "1-min buckets (empty buckets omitted = no samples, not zero).";
  const oneMinMaxSpan = (config?.tiers || []).find((tier) => tier.step_minutes === 1)?.max_span_minutes;
  const drillHint = Number.isFinite(oneMinMaxSpan)
    ? `Narrow from/to to <=${oneMinMaxSpan} min or set resolution='raw' for 1-min detail.`
    : "Set resolution='raw' for unaggregated detail.";
  return `Aggregated into ${stepMin}-min buckets (empty buckets omitted = no samples, not zero). ${drillHint}`;
}

function seriesForRecord(record, { metrics = null, window = null, stepMin = null, dayStartCache = null } = {}) {
  const allow = (key) => metrics === null || metrics.includes(key);
  const day = { date: record.date };
  if (allow("steps") && record.steps?.bucket_seconds !== undefined && stepMin === null) {
    day.steps_bucket_seconds = record.steps.bucket_seconds;
  }
  for (const key of SERIES_KEYS) {
    if (!allow(key)) continue;
    const samples = record[key]?.samples;
    if (!Array.isArray(samples) || !samples.length) continue;
    const values = stepMin !== null && INTRADAY_NUMERIC_KEYS.has(key)
      ? downsampleNumericSamples(record.date, key, samples, stepMin, window, dayStartCache)
      : filterSeriesSamples(samples, window);
    if (values.length) day[key] = values;
  }
  for (const key of DATED_LIST_KEYS) {
    if (!allow(key)) continue;
    if (!Array.isArray(record[key]) || !record[key].length) continue;
    const entries = filterDatedEntries(key, record[key], window);
    if (entries.length) day[key] = entries;
  }
  if (allow("sleep_sessions") && Array.isArray(record.sleep_sessions) && record.sleep_sessions.length) {
    // session_key is the storage-side dedup key, not something the watch reported.
    const entries = filterSleepSessionEntries(record.sleep_sessions, window);
    if (entries.length) day.sleep_sessions = entries;
  }
  return day;
}

function hourlyHeartRateSummaries(records) {
  const buckets = new Map();
  for (const record of records) for (const sample of record?.heart_rate?.samples || []) {
    const value = nullableNumber(sample.bpm ?? sample.value); const date = new Date(sample.ts || sample.timestamp || sample.time || "");
    if (value === null || Number.isNaN(date.getTime())) continue;
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(date).reduce((result, part) => { result[part.type] = part.value; return result; }, {});
    const hour = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:00`;
    if (!buckets.has(hour)) buckets.set(hour, []); buckets.get(hour).push(value);
  }
  return [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([hour, values]) => ({ hour, hr_max: Math.max(...values), hr_min: Math.min(...values), hr_avg: Math.round(values.reduce((sum, value) => sum + value, 0) / values.length), sample_count: values.length }));
}

// Body battery: a Garmin-style energy reserve walked minute by minute from the first night on record,
// never reset. Every rate and threshold lives in body-battery.json at the project root and is read on
// each call, so a tuned value applies to the whole history at once.
const BODY_BATTERY_PARAMS_PATH = path.join(__dirname, "body-battery.json");
// 最大心率只有这一份，身体电量和训练负荷都读它，两个算法不各存一个值。
const HEART_RATE_PARAMS_PATH = path.join(__dirname, "heart-rate.json");
const TRAINING_LOAD_PARAMS_PATH = path.join(__dirname, "training-load.json");
const MINUTE_MS = 60000;

function readMaxHeartRate() {
  return JSON.parse(fs.readFileSync(HEART_RATE_PARAMS_PATH, "utf8")).max_heart_rate;
}
const BODY_BATTERY_EVENTS = ["sleep", "activity", "unworn", "data_gap", "high_stress"];

// 单个日文件里 walk 需要的读数，解析即抽扁：二元组/小对象按 walk 的取用形状给出，整棵 JSON
// 树在调用方合并完即可回收。字段与读法是身体电量和训练负荷共同的取数规则，只此一份。
function extractBodyBatterySamples(record) {
  const heartRate = []; const workoutHeartRate = new Map(); const heartRateCoverage = [];
  const stress = []; const steps = []; const sleeps = [];
  let observedMaxHeartRate = 0;
  for (const sample of record.heart_rate?.samples || []) {
    heartRate.push([Date.parse(sample.ts), sample.bpm]);
    observedMaxHeartRate = Math.max(observedMaxHeartRate, sample.bpm);
  }
  for (const workout of record.workouts || []) {
    if (Number.isFinite(workout.max_heart_rate)) observedMaxHeartRate = Math.max(observedMaxHeartRate, workout.max_heart_rate);
    // 恢复心率仍随运动开始日存储，不能按 end_time 截断；全历史按实际时间排序。
    for (const sample of workout.heart_rate || []) {
      const t = Date.parse(sample.timestamp); const bpm = Number(sample.value);
      if (Number.isFinite(t) && Number.isFinite(bpm) && bpm > 0) {
        workoutHeartRate.set(t, bpm);
        observedMaxHeartRate = Math.max(observedMaxHeartRate, bpm);
      }
    }
  }
  for (const interval of record.heart_rate_coverage || []) {
    heartRateCoverage.push({ start: Date.parse(interval.timestamp), end: Date.parse(interval.end_time), status: interval.status });
  }
  for (const sample of record.stress?.samples || []) stress.push([Date.parse(sample.ts), sample.value]);
  // 只有走过路才算活动证据；静止桶的零增量不进列表。
  for (const sample of record.steps?.samples || []) {
    const t = Date.parse(sample.ts); const value = Number(sample.value);
    if (Number.isFinite(t) && Number.isFinite(value) && value > 0) steps.push([t, value]);
  }
  // The day's latest resting figure stands for the whole local day (Q29).
  const resting = (record.resting_heart_rate?.samples || []).reduce((latest, sample) => (!latest || Date.parse(sample.ts) > Date.parse(latest.ts) ? sample : latest), null);
  for (const { session, nap } of classifySleepSessions(record.sleep_sessions || [])) {
    sleeps.push({
      start: Date.parse(session.start),
      end: Date.parse(session.end),
      // 续睡按睡眠处理，各段仍独立，间隔没有睡眠覆盖。
      nap,
      // 醒来日的本地日期：夜里的静息心率按它取，逐日拉取也按它决定何时读醒来日的文件。
      wakingDate: formatLocalDate(new Date(session.end)),
      // 全部阶段都进 walk：深睡/REM 的充电倍率要看它，积分也要按它的边界切开。认不出的阶段不参与，
      // 它覆盖的时段就落在「没有阶段信息」那一类里。
      stages: session.stages
        .map((stage) => [Date.parse(stage.start), Date.parse(stage.end), sleepStageMetricKey(stage.stage)])
        .filter(([, , key]) => key !== null),
    });
  }
  return { date: record.date, heartRate, workoutHeartRate: [...workoutHeartRate], heartRateCoverage, stress, steps, resting: resting === null ? null : resting.value, sleeps, observedMaxHeartRate };
}

// 全历史的标量档案：walk 的终点 end（各类最后读数与最后一夜的最大值）、观测到的最大心率、
// 有没有一夜夜睡、每类样本的全史最大时间戳。只留标量不攒样本——历史再长这里也是常数内存，
// 样本本身由 bodyBatteryFeed 按日拉取、边拉边喂。
function scanBodyBatteryHistory(dataDir) {
  const files = fs.readdirSync(dataDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
  const maxTs = { heartRate: 0, workoutHeartRate: 0, heartRateCoverage: 0, stress: 0, steps: 0, sleeps: 0 };
  let end = 0; let observedMaxHeartRate = 0; let hasNight = false;
  for (const name of files) {
    const extract = extractBodyBatterySamples(readRecord(path.join(dataDir, name), null));
    observedMaxHeartRate = Math.max(observedMaxHeartRate, extract.observedMaxHeartRate);
    for (const [t] of extract.heartRate) maxTs.heartRate = Math.max(maxTs.heartRate, t);
    for (const [t] of extract.workoutHeartRate) maxTs.workoutHeartRate = Math.max(maxTs.workoutHeartRate, t);
    for (const interval of extract.heartRateCoverage) {
      maxTs.heartRateCoverage = Math.max(maxTs.heartRateCoverage, interval.start);
      end = Math.max(end, interval.end);
    }
    for (const [t] of extract.stress) maxTs.stress = Math.max(maxTs.stress, t);
    for (const [t] of extract.steps) maxTs.steps = Math.max(maxTs.steps, t);
    for (const session of extract.sleeps) {
      maxTs.sleeps = Math.max(maxTs.sleeps, session.start);
      if (!session.nap) { hasNight = true; end = Math.max(end, session.end); }
    }
  }
  return { files, end: Math.max(end, maxTs.heartRate, maxTs.workoutHeartRate, maxTs.stress), observedMaxHeartRate, hasNight, maxTs };
}

// 逐日拉取的 walk 输入。缓冲里只留游标未消费的尾部，驻留是单日量级、与历史年限无关。
// 拉取时机（pump）有两条，都不假设日文件内部的样本按时间有序——每次拉取把缓冲与新增一并重排：
// - resting 完整性：不晚于当前当地日的文件必须全部在手（restingDates 才能像全量路径一样只向前
//   扫描），夜里的静息心率按醒来日取，拉到醒来日的文件为止。
// - 某类缓冲空了而该类样本的全史最大时间戳还在未来：下一批样本只可能在未拉取的文件里，不拉就
//   会错过 next 在切分边界上的收窄；最大时间戳被 t 越过之后，这一类永远不会再饿。
function bodyBatteryFeed(dataDir, bounds, fromDate) {
  const files = bounds.files; const maxTs = bounds.maxTs;
  let fileIndex = 0;
  const heartRate = []; const workoutHeartRate = []; const heartRateCoverage = [];
  const stress = []; const steps = []; const sleeps = [];
  const restingByDate = new Map(); const restingDates = [];
  const byTime = (a, b) => a[0] - b[0];
  const byStart = (a, b) => a.start - b.start;
  // 拉到的样本立即并入缓冲整体重排，不能攒批：饿判读的是缓冲本身，批量合并会让饿循环在
  // 同一轮把剩余文件全部拉完，缓冲退化成整段历史。
  const pullFile = () => {
    const extract = extractBodyBatterySamples(readRecord(path.join(dataDir, files[fileIndex++]), null));
    heartRate.push(...extract.heartRate); heartRate.sort(byTime);
    // 恢复心率按时间戳去重、后到的文件为准——与旧的全史 Map 同一条语义。
    const deduped = new Map(workoutHeartRate.map((pair) => [pair[0], pair]));
    for (const pair of extract.workoutHeartRate) deduped.set(pair[0], pair);
    workoutHeartRate.length = 0; workoutHeartRate.push(...deduped.values()); workoutHeartRate.sort(byTime);
    heartRateCoverage.push(...extract.heartRateCoverage); heartRateCoverage.sort(byStart);
    stress.push(...extract.stress); stress.sort(byTime);
    steps.push(...extract.steps); steps.sort(byTime);
    sleeps.push(...extract.sleeps); sleeps.sort(byStart);
    if (extract.resting !== null) { restingByDate.set(extract.date, extract.resting); restingDates.push(extract.date); restingDates.sort(); }
  };
  const starved = (t) =>
    (heartRate.length === 0 && maxTs.heartRate > t) || (workoutHeartRate.length === 0 && maxTs.workoutHeartRate > t)
    || (heartRateCoverage.length === 0 && maxTs.heartRateCoverage > t) || (stress.length === 0 && maxTs.stress > t)
    || (steps.length === 0 && maxTs.steps > t) || (sleeps.length === 0 && maxTs.sleeps > t);
  const pump = (context) => {
    // 拉取会重排缓冲：先按游标丢掉已消费的前缀再拉，丢弃数由调用方回退游标，「游标指向未消费
    // 头部」的语义保持不变；此后每次 pullFile 都直接并进未消费尾部。
    const cursors = context.cursors ?? { heartRate: 0, workoutHeartRate: 0, heartRateCoverage: 0, stress: 0, steps: 0, sleeps: 0 };
    if (cursors.heartRate > 0) heartRate.splice(0, cursors.heartRate);
    if (cursors.workoutHeartRate > 0) workoutHeartRate.splice(0, cursors.workoutHeartRate);
    if (cursors.heartRateCoverage > 0) heartRateCoverage.splice(0, cursors.heartRateCoverage);
    if (cursors.stress > 0) stress.splice(0, cursors.stress);
    if (cursors.steps > 0) steps.splice(0, cursors.steps);
    if (cursors.sleeps > 0) sleeps.splice(0, cursors.sleeps);
    if (context.first) {
      // 起点是第一个非小睡会话，把它拉到手为止；扁平 inputs（测试直接构造）没有这一步。
      while (fileIndex < files.length && !sleeps.some((session) => !session.nap)) pullFile();
    } else {
      const through = context.wakingDate && context.wakingDate > context.date ? context.wakingDate : context.date;
      while (fileIndex < files.length && files[fileIndex].slice(0, 10) <= through) pullFile();
      while (fileIndex < files.length && starved(context.t)) pullFile();
    }
    return cursors;
  };
  return { heartRate, workoutHeartRate, heartRateCoverage, stress, steps, sleeps, restingByDate, restingDates, bounds, fromDate, pump };
}

// 睡眠阶段对充电速率的加权。深睡恢复最快；浅睡是基准速率（倍率 1.0），会话里没有阶段信息的时段
// 也按它算，所以手环不分阶段的夜晚数值不变。REM 默认与浅睡同速，但单独留出参数：REM 期交感活跃、
// 将来要单独调只用改参数文件。睡眠恢复不读压力分：手环夜间压力常年在阈值之上（实测凌晨睡眠均值
// 32.7），挂在压力上深睡倍率永远不生效、优质夜整晚掉电；速率 = sleep_charge_per_minute × 倍率。
function sleepChargeMultiplier(stageKey, params) {
  if (stageKey === "deep_min") return params.deep_sleep_charge_multiplier;
  if (stageKey === "rem_min") return params.rem_sleep_charge_multiplier;
  // 续睡的 nap 阶段不具备深/浅/REM 分期，明确使用现有浅睡基准倍率建模。
  if (stageKey === "nap_min") return params.light_sleep_charge_multiplier;
  return params.light_sleep_charge_multiplier;
}

// dL/dt = chargeRate × G(L) − drainRate。目标以下是线性微分方程，目标以上是恒速；
// 穿越目标时按解析的穿越时刻分段，因此增加绘图点或无关读数不改变积分结果。
function integrateBodyBattery(level, minutes, chargeRate, drainRate, params) {
  const target = params.charge_saturation_target;
  const decay = chargeRate * (1 - params.charge_saturation_floor) / (target - params.min_level);
  const targetRate = chargeRate * params.charge_saturation_floor - drainRate;
  const belowTarget = (initial, duration) => initial
    + (targetRate + decay * (target - initial)) * -Math.expm1(-decay * duration) / decay;
  let next;
  if (decay === 0) {
    // 充电速率为零或 floor=1 时，方程本身就是恒速充放电。
    next = level + targetRate * minutes;
  } else if (level >= target) {
    if (targetRate < 0 && level + targetRate * minutes < target) {
      const crossingMinutes = (target - level) / targetRate;
      next = belowTarget(target, minutes - crossingMinutes);
    } else {
      next = level + targetRate * minutes;
    }
  } else if (targetRate > 0) {
    const crossingMinutes = Math.log1p(decay * (target - level) / targetRate) / decay;
    next = minutes > crossingMinutes ? target + targetRate * (minutes - crossingMinutes) : belowTarget(level, minutes);
  } else {
    next = belowTarget(level, minutes);
  }
  return Math.min(params.max_level, Math.max(params.min_level, next));
}

// 从第一晚入睡积分到最后一条数据，始终计算 [t, next) 的实际时长。
// 状态点表示已经积分到该时刻；切分点只有数据驱动的边界（新读数、读数过期、覆盖区间、
// 睡眠阶段、离腕判定、曲线点、当地午夜），每段按解析解积分，不按整分钟切分。
// 缺必需基线时整段算不出来，返回 `{ uncomputable: { reason, date } }`，不抛异常。
function walkBodyBattery(inputs, params) {
  const { heartRate, workoutHeartRate = [], heartRateCoverage = [], stress, steps = [], restingByDate, sleeps } = inputs;
  const pump = inputs.pump;
  // 逐日拉取时先喂到第一个非小睡会话，起点才定得下来；直接构造的 inputs（测试）已整体在手。
  pump?.({ first: true });
  const restingDates = pump ? inputs.restingDates : [...restingByDate.keys()].sort();
  // 小睡不是一夜：负荷曲线不从它起算，也不由它收尾。
  const nights = sleeps.filter((session) => !session.nap);
  const start = nights[0].start;
  // 直接构造的 inputs 在这里算终点；逐日拉取时终点是拉取前的全史扫描给出的标量——最后一段
  // 区间必须精确落在终点上，而「最后一条读数在哪」只有看完全部文件才知道。
  const end = pump ? inputs.bounds.end : Math.max(heartRate.at(-1)?.[0] ?? 0, workoutHeartRate.at(-1)?.[0] ?? 0, stress.at(-1)?.[0] ?? 0,
    ...nights.map((session) => session.end), heartRateCoverage.reduce((latest, interval) => Math.max(latest, interval.end), 0));
  const curveMs = params.curve_interval_minutes * MINUTE_MS;
  // 展示窗口之外的点只算不存：积分链照走，curve/events/days 不攒窗口外的历史。
  const fromDate = inputs.fromDate ?? null;
  const fromMs = fromDate === null ? -Infinity : localDateStart(fromDate, formatLocalDate);
  let level = params.initial_level;
  let hrIndex = 0; let workoutIndex = 0; let coverageIndex = 0; let stressIndex = 0; let sleepIndex = 0; let restingIndex = -1; let stepIndex = 0;
  let lastHr = null; let lastWorkoutHr = null; let lastStress = null; let lastStep = null; let silentSince = null;
  // 当地日期只在当地午夜推进；`midnightMs` 同时是一个切分点，[t, next) 因此不会跨午夜，
  // 一段区间里的充放电始终记在同一天。
  let date = formatLocalDate(new Date(start));
  let midnightMs = localDateStart(addDays(date, 1), formatLocalDate);
  let intervalEstimated = false;
  const estimation = { minutes: 0, charged: 0, drained: 0 };
  const contributions = {};
  const curve = start >= fromMs ? [{ t: start, level, estimated: false, interval_estimated: false }] : [];
  const days = new Map(); const events = []; const open = {};
  const close = (run, endMs, to) => {
    if (run.type === "high_stress" && endMs - run.start < params.high_stress_min_minutes * MINUTE_MS) return;
    if (endMs >= fromMs) events.push({ type: run.type, start: run.start, end: endMs, change: round1(to - run.from), ...(run.reason ? { reason: run.reason } : {}) });
  };
  // 拉取一批新文件会重排缓冲：按返回的丢弃数把游标回退，「游标指向未消费头部」的语义保持不变。
  const feed = (context) => {
    if (!pump) return;
    const drops = pump({ ...context, cursors: { heartRate: hrIndex, workoutHeartRate: workoutIndex, heartRateCoverage: coverageIndex, stress: stressIndex, steps: stepIndex, sleeps: sleepIndex } });
    if (drops) {
      hrIndex -= drops.heartRate; workoutIndex -= drops.workoutHeartRate; coverageIndex -= drops.heartRateCoverage;
      stressIndex -= drops.stress; stepIndex -= drops.steps; sleepIndex -= drops.sleeps;
    }
  };
  // 醒来日的本地日期；夜里的静息心率按它取。逐日拉取时抽取已带，直接构造的 inputs 现算。
  const wakingDateOf = (session) => session.wakingDate ?? formatLocalDate(new Date(session.end));

  for (let t = start; t < end;) {
    // 当地日期跨过午夜才推进，两个日期分支都不再依赖切分粒度或时区偏移。推进要先于拉取：
    // 新一天文件的静息心率必须先于 resting 查找到位，next 对新样本的收窄也一样。
    if (t >= midnightMs) { date = formatLocalDate(new Date(t)); midnightMs = localDateStart(addDays(date, 1), formatLocalDate); }
    feed({ t, date });
    while (hrIndex < heartRate.length && heartRate[hrIndex][0] <= t) lastHr = heartRate[hrIndex++];
    while (workoutIndex < workoutHeartRate.length && workoutHeartRate[workoutIndex][0] <= t) lastWorkoutHr = workoutHeartRate[workoutIndex++];
    while (coverageIndex < heartRateCoverage.length && heartRateCoverage[coverageIndex].end <= t) coverageIndex += 1;
    const coverage = heartRateCoverage[coverageIndex]?.start <= t ? heartRateCoverage[coverageIndex] : null;
    while (stressIndex < stress.length && stress[stressIndex][0] <= t) lastStress = stress[stressIndex++];
    while (stepIndex < steps.length && steps[stepIndex][0] <= t) lastStep = steps[stepIndex++];
    while (sleepIndex < sleeps.length && sleeps[sleepIndex].end <= t) sleepIndex += 1;
    const session = sleeps[sleepIndex]?.start <= t ? sleeps[sleepIndex] : null;
    // 小睡不是夜里的那一觉：它没有睡眠语义，落在里面的时刻按普通清醒区间处理，不产生睡眠事件，
    // 也不按睡眠速率充电。
    const night = session?.nap ? null : session;
    // 会话内当前时刻落在哪个阶段；阶段之间没有覆盖到的空隙是 null。
    const stage = night === null ? null : night.stages.find(([from, to]) => from <= t && t < to) || null;
    const asleep = night !== null && stage?.[2] !== "awake_min";
    // 夜里的静息心率按醒来日取：会话存在醒来日的文件里，先把那个文件拉到位再查 resting。
    if (night !== null) feed({ t, date, wakingDate: wakingDateOf(night) });
    while (restingIndex + 1 < restingDates.length && restingDates[restingIndex + 1] <= date) restingIndex += 1;

    const workoutExpires = lastWorkoutHr === null ? t : lastWorkoutHr[0] + params.workout_heart_rate_hold_seconds * 1000;
    const workoutFresh = t < workoutExpires;
    // 沿用历史配置键；它同时是普通心率有效期和步数活动的有效期，两者都过期才判离腕。
    const ordinaryExpires = lastHr === null ? t : lastHr[0] + params.unworn_after_minutes * MINUTE_MS;
    // 高频点过期后只用更新的普通点。missing 可来自智能采样间隙，不缩短普通点的有效期。
    const ordinaryFresh = lastHr !== null && t < ordinaryExpires
      && (lastWorkoutHr === null || lastHr[0] > lastWorkoutHr[0]);
    const selectedHr = workoutFresh ? lastWorkoutHr : ordinaryFresh ? lastHr : null;
    const hrFresh = selectedHr !== null;
    const hrExpires = workoutFresh ? workoutExpires : ordinaryExpires;
    const stressExpires = lastStress === null ? t : lastStress[0] + params.stress_hold_minutes * MINUTE_MS;
    let stressFresh = t < stressExpires;
    // 手环没有离腕模式：无心率读数、且阈值内也没有步数活动，两条证据都缺失。短暂的抖动不判离腕，
    // 静默连续超过 unworn_min_minutes 才认定为未佩戴。coverage=observed 的时段手环在测，静默只是
    // 样本没传上来（断联/上传滞后），不算离腕——静默计时照旧累计，observed 只挡住判定。
    const stepExpires = lastStep === null ? t : lastStep[0] + params.unworn_after_minutes * MINUTE_MS;
    const stepFresh = lastStep !== null && t < stepExpires;
    const silent = !hrFresh && !stepFresh;
    if (silent) { if (silentSince === null) silentSince = t; } else silentSince = null;
    const unworn = silentSince !== null && t - silentSince >= params.unworn_min_minutes * MINUTE_MS
      && coverage?.status !== "observed";
    // 摘表（充电/洗澡）罕见超过几小时，静默拖过 unworn_max_minutes 之外剩下的只能是断联缺测。
    const syncGap = silentSince !== null && t - silentSince >= params.unworn_max_minutes * MINUTE_MS;
    // 剩余容量阻尼：充电倍率在点数下限处是 1，到 charge_saturation_target 处降到 charge_saturation_floor，
    // 默认 floor=0 时目标之上不再充电。区间起点的净速率只用于区分恢复/压力状态，
    // 实际充耗电由 integrateBodyBattery 对充电和耗电系数一起精确积分。
    const saturation = params.charge_saturation_floor + (1 - params.charge_saturation_floor) * Math.max(0, (params.charge_saturation_target - level) / (params.charge_saturation_target - params.min_level));
    // 只平滑阈值附近：区间外保持原恢复/耗损速率，不整体平移高压力区的消耗。压力块只算清醒时段。
    let pressureDelta = 0;
    let pressureChargeRate = 0; let pressureDrainRate = 0;
    if (!asleep && stressFresh) {
      const score = lastStress[1];
      const weight = Math.min(1, Math.max(0, (score - params.stress_threshold + params.stress_transition_half_width) / (2 * params.stress_transition_half_width)));
      pressureChargeRate = (1 - weight) * params.rest_charge_per_stress_point * Math.max(0, params.stress_threshold - score);
      pressureDrainRate = weight * params.stress_drain_per_stress_point * score;
      pressureDelta = pressureChargeRate * saturation - pressureDrainRate;
    }
    let state; let chargeRate = 0; let drainRate = 0; let gapReason = null;
    if (syncGap) {
      // 断联缺测：静默远超摘表可能，按低强度耗损估算并计入 estimated（同文件内缺口的语义），不再冻结。
      gapReason = "sync_gap"; state = gapReason; drainRate = params.low_intensity_drain_per_minute;
    } else if (unworn) {
      // 离腕期间电量保持不变，既不充电也不消耗，也不计入缺测估算。
      state = "unworn";
    } else if (!hrFresh) {
      gapReason = coverage?.status === "missing" ? "heart_rate_missing" : "heart_rate_unavailable";
      state = gapReason; drainRate = params.low_intensity_drain_per_minute;
    } else {
      // 睡眠会话（含夜醒）取醒来日静息心率，清醒区间沿用当日或最近历史值；小睡按清醒区间取。
      const restingDate = night ? wakingDateOf(night) : restingDates[restingIndex];
      const resting = restingByDate.get(restingDate);
      // 需要心率储备却没有基线时不默认一个静息心率，也不返回假装确定的电量：整段历史没法算，
      // 直接把缺哪一天报出去，交给调用方判断（与训练负荷的 uncomputable 同一种降级）。
      if (resting === undefined) return { uncomputable: { reason: "missing_resting_heart_rate", date: night ? wakingDateOf(night) : date } };
      // 最大心率不高于静息心率时公式没有定义域（除零或负分母），与训练负荷同一条降级。
      if (!(params.max_heart_rate > resting)) return { uncomputable: { reason: "invalid_heart_rate_range", date: night ? wakingDateOf(night) : date } };
      // 噪点心率会推出 reserve > 1，按公式定义域截到 [0, 1]，不给活动耗电留无上限的放大。
      const reserve = Math.min(1, Math.max(0, (selectedHr[1] - resting) / (params.max_heart_rate - resting)));
      if (reserve > params.activity_reserve_threshold) {
        // 活动只使用心率。先作废压力，再生成本段事件；活动期间的新压力也不能留作恢复依据。
        lastStress = null; stressFresh = false;
        state = "activity";
        drainRate = Math.max(params.low_intensity_drain_per_minute, params.activity_drain_per_reserve * (reserve - params.activity_reserve_threshold));
      } else if (!stressFresh && !asleep) {
        gapReason = "stress_unavailable"; state = gapReason; drainRate = params.low_intensity_drain_per_minute;
      } else {
        // 睡眠恢复由阶段和时长驱动（见 sleepChargeMultiplier 的注释），压力缺失同样照充，不缺测；
        // 清醒两支沿用上面的压力块。
        state = asleep ? "sleep_recovery" : pressureDelta > 0 ? "rest_recovery" : "stress";
        chargeRate = asleep ? sleepChargeMultiplier(stage?.[2], params) * params.sleep_charge_per_minute : pressureChargeRate;
        drainRate = asleep ? 0 : pressureDrainRate;
      }
    }

    const flags = { sleep: night !== null, activity: state === "activity", unworn: state === "unworn", data_gap: gapReason !== null, high_stress: !unworn && stressFresh && lastStress[1] >= params.high_stress_level };
    for (const type of BODY_BATTERY_EVENTS) {
      const reason = type === "data_gap" ? gapReason : null;
      if (open[type] && (!flags[type] || open[type].reason !== reason)) { close(open[type], t, level); open[type] = null; }
      if (flags[type] && !open[type]) open[type] = { type, reason, start: t, from: level };
    }

    let next = Math.min(end, (Math.floor(t / curveMs) + 1) * curveMs, midnightMs);
    if (hrIndex < heartRate.length) next = Math.min(next, heartRate[hrIndex][0]);
    if (workoutIndex < workoutHeartRate.length) next = Math.min(next, workoutHeartRate[workoutIndex][0]);
    if (coverage) next = Math.min(next, coverage.end);
    else if (coverageIndex < heartRateCoverage.length) next = Math.min(next, heartRateCoverage[coverageIndex].start);
    if (stressIndex < stress.length) next = Math.min(next, stress[stressIndex][0]);
    if (stepIndex < steps.length) next = Math.min(next, steps[stepIndex][0]);
    if (hrFresh) next = Math.min(next, hrExpires);
    if (stressFresh) next = Math.min(next, stressExpires);
    if (stepFresh) next = Math.min(next, stepExpires);
    // 静默的两个判定跳变点（判离腕、判断联）各自收窄下一段。只在边界还在未来时收缩：observed 会挡住
    // unworn 判定但计时继续，布尔与时刻不再同步，不能再用布尔当「边界已过」的信号。
    if (silentSince !== null) {
      const unwornAt = silentSince + params.unworn_min_minutes * MINUTE_MS;
      const syncGapAt = silentSince + params.unworn_max_minutes * MINUTE_MS;
      if (t < unwornAt) next = Math.min(next, unwornAt);
      if (t < syncGapAt) next = Math.min(next, syncGapAt);
    }
    if (session) {
      next = Math.min(next, session.end);
      for (const [from, to] of session.stages) {
        if (from > t) next = Math.min(next, from);
        if (to > t) next = Math.min(next, to);
      }
    } else if (sleepIndex < sleeps.length) next = Math.min(next, sleeps[sleepIndex].start);

    const before = level; const minutes = (next - t) / MINUTE_MS;
    level = integrateBodyBattery(level, minutes, chargeRate, drainRate, params);
    const charged = Math.max(0, level - before); const drained = Math.max(0, before - level);
    if (fromDate === null || date >= fromDate) {
      if (!days.has(date)) days.set(date, { date, max: before, min: before, charged: 0, drained: 0, estimated_minutes: 0 });
      const day = days.get(date);
      day.max = Math.max(day.max, level); day.min = Math.min(day.min, level);
      day.charged += charged; day.drained += drained;
      if (gapReason !== null) day.estimated_minutes += minutes;
    }
    if (!contributions[state]) contributions[state] = { minutes: 0, charged: 0, drained: 0 };
    contributions[state].minutes += minutes; contributions[state].charged += charged; contributions[state].drained += drained;
    if (gapReason !== null) {
      estimation.minutes += minutes; estimation.charged += charged; estimation.drained += drained;
      intervalEstimated = true;
    }
    if (next % curveMs === 0 || next === end) {
      if (next >= fromMs) curve.push({ t: next, level, estimated: estimation.minutes > 0, interval_estimated: intervalEstimated });
      intervalEstimated = false;
    }
    t = next;
  }
  for (const type of BODY_BATTERY_EVENTS) if (open[type]) close(open[type], end, level);
  return { level, start, end, estimation, contributions, days: [...days.values()], curve, events: events.sort((a, b) => a.start - b.start) };
}

function formatBodyBatteryClock(ms) {
  const clock = formatLocalClock(ms);
  return ms % MINUTE_MS === 0 ? clock : `${clock}:${new Date(ms).toISOString().slice(17, 23).replace(/\.000$/, "")}`;
}

function bodyBattery(dataDir, days) {
  const params = { ...JSON.parse(fs.readFileSync(BODY_BATTERY_PARAMS_PATH, "utf8")), max_heart_rate: readMaxHeartRate() };
  // 先扫一遍全史拿标量档案（终点、观测最大心率、有没有夜睡），再逐日拉取、边拉边喂：
  // 驻留只有单日缓冲与展示窗口，与历史年限无关。补传、修正和参数改动照旧每次调用立即生效。
  const bounds = scanBodyBatteryHistory(dataDir);
  // The walk starts at the first night's sleep; before one is on record there is no battery yet.
  // 记录里只有小睡、一次夜睡都没有的库也属这一类——小睡不是一夜，不从它建曲线。
  if (!bounds.hasNight) return null;
  // The history is always walked whole; `days` only picks how many local days of it are shown.
  const since = new Date();
  since.setDate(since.getDate() - (days - 1));
  const fromDate = formatLocalDate(since);
  const walk = walkBodyBattery(bodyBatteryFeed(dataDir, bounds, fromDate), params);
  // 整段历史算不出来时只有缺什么这一件事可说，没有可以逐日降级的部分——电量是一条连续曲线。
  if (walk.uncomputable) return { status: "uncomputable", ...walk.uncomputable };
  const rounded = (values) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, round1(value)]));
  return {
    level: Math.round(walk.level),
    as_of: formatBodyBatteryClock(walk.end),
    initial: { time: formatBodyBatteryClock(walk.start), level: params.initial_level, source: "configured" },
    estimated: walk.estimation.minutes > 0,
    estimation: rounded(walk.estimation),
    contributions: Object.fromEntries(Object.entries(walk.contributions).map(([key, values]) => [key, rounded(values)])),
    max_heart_rate_setting: params.max_heart_rate,
    observed_max_heart_rate: bounds.observedMaxHeartRate,
    daily: walk.days.map((day) => ({ date: day.date, max: Math.round(day.max), min: Math.round(day.min), charged: Math.round(day.charged), drained: Math.round(day.drained), estimated_minutes: round1(day.estimated_minutes) })),
    events: walk.events.map((event) => ({ type: event.type, start: formatBodyBatteryClock(event.start), end: formatBodyBatteryClock(event.end), change: event.change, ...(event.reason ? { reason: event.reason } : {}) })),
    curve: walk.curve.map((point) => ({ time: formatBodyBatteryClock(point.t), level: Math.round(point.level), ...(point.estimated ? { estimated: true } : {}), ...(point.interval_estimated ? { interval_estimated: true } : {}) })),
  };
}

// 训练负荷：只读历史日文件里的运动原始对象和秒级时长，不用展示层已经四舍五入到整数分钟的结果。
// 每次调用重算全历史，补传、修正和配置改动自然生效，不设缓存失效机制。
function readTrainingLoadInputs(dataDir) {
  const workouts = [];
  const restingByDate = new Map();
  const files = fs.readdirSync(dataDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
  for (const name of files) {
    const record = readRecord(path.join(dataDir, name), null);
    for (const workout of record.workouts || []) workouts.push(workout);
    // 当日最新一条静息心率代表这一天，与身体电量同一条取值规则。
    const latest = (record.resting_heart_rate?.samples || []).reduce((newest, sample) => (!newest || Date.parse(sample.ts) > Date.parse(newest.ts) ? sample : newest), null);
    const value = nullableNumber(latest?.value);
    if (value !== null) restingByDate.set(record.date || name.slice(0, 10), value);
  }
  return { workouts, restingByDate };
}

function trainingLoadDay(day) {
  return {
    date: day.date,
    load: round1(day.load),
    load_status: day.load_status,
    workouts: day.workouts,
    ...(day.uncomputable.length ? { uncomputable: day.uncomputable } : {}),
    ctl: roundOrNull(day.ctl),
    atl: roundOrNull(day.atl),
    tsb: roundOrNull(day.tsb),
    balance_end_of_day: roundOrNull(day.balance_end_of_day),
    ramp_rate: roundOrNull(day.ramp_rate),
    metrics_status: day.metrics_status,
    ...(day.blocked_since ? { blocked_since: day.blocked_since } : {}),
    ...(day.provisional ? { provisional: true } : {}),
  };
}

function trainingLoadWorkout(workout, method) {
  const loads = {};
  for (const name of TRAINING_LOAD_METHODS) {
    const entry = workout.loads[name];
    loads[name] = { load: roundOrNull(entry.load), status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}) };
    if (entry.coverage) {
      loads[name].coverage = {
        span_seconds: roundOrNull(entry.coverage.span_seconds),
        covered_seconds: roundOrNull(entry.coverage.covered_seconds),
        uncovered_seconds: roundOrNull(entry.coverage.uncovered_seconds),
        coverage_ratio: entry.coverage.coverage_ratio === undefined ? null : round3(entry.coverage.coverage_ratio),
        sample_count: entry.coverage.sample_count,
        excluded_recovery_samples: entry.coverage.excluded_recovery_samples,
        excluded_leading_samples: entry.coverage.excluded_leading_samples,
      };
    }
    if (entry.basis) {
      loads[name].basis = entry.basis.hr_ratio === undefined ? entry.basis : { ...entry.basis, hr_ratio: round3(entry.basis.hr_ratio) };
    }
  }
  return {
    type: workout.activity,
    ...(workout.name ? { name: workout.name } : {}),
    start: formatLocalClock(workout.start_ms),
    end: workout.end_ms === null ? null : formatLocalClock(workout.end_ms),
    duration_seconds: workout.duration_seconds,
    dates: workout.span_dates ?? [workout.start_date],
    loads,
    daily_split: (workout.splits[method] ?? []).map((part) => ({ date: part.date, load: round1(part.load), allocation: part.allocation })),
  };
}

function trainingLoad(dataDir, days, args = {}, now = new Date()) {
  const params = JSON.parse(fs.readFileSync(TRAINING_LOAD_PARAMS_PATH, "utf8"));
  const maxHeartRate = readMaxHeartRate();
  const method = TRAINING_LOAD_METHODS.includes(args.method) ? args.method : TRAINING_LOAD_METHODS[0];
  const activity = typeof args.activity === "string" && args.activity.trim() ? args.activity.trim() : null;
  const today = formatLocalDate(now);
  const fromDate = addDays(today, -(days - 1));
  const computed = computeTrainingLoad({
    ...readTrainingLoadInputs(dataDir),
    maxHeartRate,
    params,
    formatDate: (millis) => formatLocalDate(new Date(millis)),
    today,
  });
  // 全历史没有已入库运动时没有可递推的序列；「有运动但算不出来」是另一回事，由每天的缺失状态表达。
  if (computed.start_date === null) return null;
  const full = activity === null ? computed.methods[method].all : (computed.methods[method].activities[activity] ?? []);
  const daily = full.filter((day) => day.date >= fromDate).map(trainingLoadDay);
  const inWindow = (workout) => (workout.span_dates ?? [workout.start_date]).some((date) => date >= fromDate);
  const windowWorkouts = computed.workouts.filter(inWindow);
  const dayLoad = (series) => round1(series.filter((day) => day.date >= fromDate).reduce((sum, day) => sum + day.load, 0));
  return {
    method,
    unit: METHOD_UNITS[method],
    activity: activity ?? "all",
    metadata: {
      timezone: TZ,
      formula: params.formula,
      formula_source: params.formula_source,
      parameters: {
        max_heart_rate: maxHeartRate,
        max_heart_rate_source: "heart-rate.json",
        trimp_coefficient_a: params.trimp_coefficient_a,
        trimp_coefficient_b: params.trimp_coefficient_b,
        ctl_time_constant_days: params.ctl_time_constant_days,
        atl_time_constant_days: params.atl_time_constant_days,
        ramp_rate_days: params.ramp_rate_days,
        initial_ctl: params.initial_ctl,
        initial_atl: params.initial_atl,
        duration_field: params.duration_field,
        hr_hold_seconds: params.hr_hold_seconds,
      },
      resting_heart_rate_rule: "运动开始日当天的一条静息心率，当日没有则沿用最近一个更早的日期，不用全天最低心率代替",
      data_scope: "recorded_workouts",
      sync_completeness: "unverified",
      available_methods: TRAINING_LOAD_METHODS.map((name) => ({ method: name, unit: METHOD_UNITS[name] })),
      workouts_in_history: computed.workouts.length,
      workouts_in_window: windowWorkouts.length,
      unplaced_workouts: computed.unplaced_workouts,
    },
    // 从本地最早运动日期起、以配置里明确声明的初值递推：这是从现有记录建立的模型，不假设用户此前没有训练。
    initialization: {
      start_date: full[0]?.date ?? null,
      initial_ctl: params.initial_ctl,
      initial_atl: params.initial_atl,
      initial_value_source: "configured",
      days_computed: full.length,
      assumes_no_prior_training: false,
    },
    window: { from_date: fromDate, to_date: today, days },
    window_load: dayLoad(full),
    summary: daily.at(-1) ?? null,
    daily,
    ...(activity === null ? {
      activities: computed.activities.map((name) => {
        const series = computed.methods[method].activities[name];
        return {
          activity: name,
          start_date: series[0].date,
          days_computed: series.length,
          load: dayLoad(series),
          workouts: computed.workouts.filter((workout) => workout.activity === name && inWindow(workout)).length,
          summary: trainingLoadDay(series.filter((day) => day.date >= fromDate).at(-1)),
        };
      }),
    } : {}),
    ...(args.training_load_detail === "workouts"
      ? { workouts: [...windowWorkouts].sort((a, b) => b.start_ms - a.start_ms).map((workout) => trainingLoadWorkout(workout, method)) }
      : {}),
  };
}

function parseHealthToolRequest(args = {}) {
  const dataType = DATA_TYPES.includes(args.data_type) ? args.data_type : "current_status";
  const customDays = Number.isSafeInteger(args.days) && args.days >= 1 && args.days <= MAX_READ_DAYS ? args.days : null;
  const timeRange = customDays !== null ? "custom" : (args.time_range === "today" ? "today" : "three_days");
  return { dataType, timeRange, days: customDays ?? (timeRange === "today" ? 1 : 3) };
}

function readHealthToolResult(dataDir, args = {}) {
  const { dataType, timeRange, days } = parseHealthToolRequest(args);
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
  const windowQuery = dataType === "intraday" || dataType === "series"
    ? parseTimeWindow(args, days, now)
    : null;
  const records = windowQuery
    ? readHealthRecordsForDates(dataDir, windowQuery.dates, "all")
    : readHealthRecords(dataDir, dataType === "current_status" ? 3 : days, "all", now);
  const needsSummaries = dataType === "current_status" || dataType === "steps" || dataType === "heart_rate" || dataType === "daily_summary" || dataType === "all";
  const needsSleep = dataType === "current_status" || dataType === "sleep" || dataType === "all";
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
  const currentReadings = dataType === "current_status" || dataType === "all"
    ? Object.assign({}, ...["heart_rate", "spo2", "stress", "hrv", "temperature"].map((key) =>
      readingFields(latestSeriesSample(todayRecord, key), key === "heart_rate" && dataType === "all" ? "today_heart_rate" : key)))
    : {};
  if (dataType === "current_status") {
    const latestMainSleep = sleep.find((session) => session.type === "sleep" && !session.continuation_of)
      || sleep.find((session) => session.type === "sleep")
      || null;
    return withContext({ ...resultBase, today_steps: summaries.find((summary) => summary.date === today)?.steps ?? null, today_calories: summaries.find((summary) => summary.date === today)?.calories ?? null, ...currentReadings, sleep_score: nullableNumber(latestSleepStats(todayRecord)?.sleep_score), sleep_stats: latestSleepStats(todayRecord), latest_sleep: sleep[0] || null, latest_main_sleep: latestMainSleep });
  }
  const range = {
    ...resultBase,
    time_range: windowQuery?.explicit ? "custom" : timeRange,
    days: windowQuery ? windowQuery.days : days,
  };
  if (dataType === "steps") return withContext({ ...range, today_steps: summaries.find((summary) => summary.date === today)?.steps ?? null, summaries: summaries.map(({ date, steps, calories }) => ({ date, steps, calories })) });
  if (dataType === "heart_rate") {
    const result = withContext({ ...range, ...readingFields(records.map((record) => latestSeriesSample(record, "heart_rate")).find((sample) => sample !== null), "latest_heart_rate"), daily_summaries: summaries.map(({ date, hr_max, hr_min, hr_avg, hr_resting }) => ({ date, hr_max, hr_min, hr_avg, hr_resting })) });
    return args.heart_rate_detail === "hourly" ? { ...result, detail: "hourly", hourly_summaries: hourlyHeartRateSummaries(records) } : result;
  }
  if (dataType === "sleep") return withContext({ ...range, recent_sleep_list: sleep, recent_sleep_stats_list: sleepStatsList(records) });
  if (dataType === "workouts") return withContext({ ...range, recent_workout_list: workoutEntries(records) });
  if (dataType === "daily_summary") return withContext({ ...range, summaries });
  if (dataType === "intraday") {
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
      intraday: chronological.map((record) => seriesForRecord(record, { metrics, window: windowQuery, stepMin, dayStartCache })),
    });
  }
  if (dataType === "series") {
    const metrics = resolveRequestedMetrics(args.metrics, null);
    const downsample = args.resolution === "auto" || args.bucket_minutes !== undefined;
    const config = downsample ? readIntradayParams() : null;
    const stepMin = downsample ? resolveStepMinutes(windowQuery.spanMinutes, args, config) : null;
    const dayStartCache = downsample ? new Map() : null;
    return withContext({
      ...range,
      ...(windowQuery.explicit ? { window: formatWindowMeta(windowQuery) } : {}),
      ...(downsample ? {
        step_min: stepMin,
        resolution: args.bucket_minutes !== undefined ? "custom" : "auto",
        note: formatDownsampleNote(stepMin, false, config),
      } : {}),
      series: records.map((record) => seriesForRecord(record, { metrics, window: windowQuery, stepMin, dayStartCache })),
    });
  }
  if (dataType === "body_battery") return withContext({ ...range, body_battery: bodyBattery(dataDir, days) });
  if (dataType === "training_load") return withContext({ ...range, training_load: trainingLoad(dataDir, days, args) });
  return withContext({ ...range, ...readingFields(records.map((record) => latestSeriesSample(record, "heart_rate")).find((sample) => sample !== null), "latest_heart_rate"), ...currentReadings, sleep_score: nullableNumber(latestSleepStats(todayRecord)?.sleep_score), today_steps: summaries.find((summary) => summary.date === today)?.steps ?? null, today_calories: summaries.find((summary) => summary.date === today)?.calories ?? null, recent_sleep_list: sleep, recent_sleep_stats_list: sleepStatsList(records), recent_workout_list: workoutEntries(records), summaries, body_battery: bodyBattery(dataDir, days), training_load: trainingLoad(dataDir, days, args) });
}

function buildSummaryText(records) {
  if (!records.length) return "No health data available.";
  return records.map((record) => {
    const parts = [];
    if (record.steps?.total) parts.push(`步数 ${record.steps.total}`);
    if (record.heart_rate?.avg) {
      const resting = record.heart_rate.resting ? `（静息 ${record.heart_rate.resting}）` : "";
      parts.push(`心率均值 ${record.heart_rate.avg} bpm${resting}`);
    }
    if (record.sleep) {
      const minutes = Number(record.sleep.duration_min || 0);
      const duration = minutes ? `${Math.floor(minutes / 60)}h${minutes % 60}m` : "";
      const deep = record.sleep.deep_min ? ` 深睡 ${record.sleep.deep_min}min` : "";
      const score = nullableNumber(latestSleepStats(record)?.sleep_score);
      parts.push(`睡眠 ${duration}${deep}${score !== null ? ` 评分${score}` : ""}`);
    }
    if (record.cycle?.period_day) {
      parts.push(`${record.cycle.confirmed ? "" : "预计"}经期第${record.cycle.period_day}天`);
    } else if (record.cycle?.days_until_period) {
      parts.push(`预计${record.cycle.days_until_period}天后来经期`);
    }
    return `${record.date}: ${parts.join(", ") || "无数据"}`;
  }).join("\n");
}

const HEALTH_READ_DESCRIPTION = [
  "读取自托管手环健康数据。按需选择 data_type：",
  "- current_status：紧凑当前状态（最新各指标与测量时间、latest_sleep 与 latest_main_sleep）；",
  "- daily_summary / steps / heart_rate / workouts：按日摘要或专题统计；",
  "- sleep：睡眠分段、手环夜间报告，以及非小睡会话的 sampled_vitals（跨午夜反查离散样本得到的夜间最低/最高心率时刻、最低血氧时刻与分桶心率曲线）；",
  "- intraday（查看日内分时曲线首选）：默认按窗口跨度自适应降采样（≤2h→1m、≤6h→5m、≤12h→10m、≤24h→15m、≤3d→30m、>3d→60m），支持 metrics 筛选与 from/to 缩小到 ≤2 小时下钻 1 分钟明细；",
  "- series：未聚合原始读数与离散事件流（体积大，强烈建议配合 metrics 与 from/to 或短 days）；",
  "- body_battery / training_load / all：身体电量估算、训练负荷或不含 series 的综合视图。",
  "严格数据语义（反幻觉契约）：",
  "1. null、缺键、空数组或省略的分桶均表示无数据/未同步，严禁补 0、插值或编造；",
  "2. sleep_stats.deep_part 是 0-100 深睡连续性得分，不是深睡分钟数或占比；",
  "3. sleep_stats.*_day_to_baseline 是建立基线所需的佩戴天数，不是生理偏差；",
  "4. summaries[].sleep.duration_min 是当日全部睡眠合计（可能含午睡），纯主睡眠（含起夜续睡）看 main_sleep_min，独立小睡看 nap_min；",
  "5. sampled_vitals 来自离散同步样本，与手环原始 sleep_stats 口径独立，不可混用或覆盖，也不等同连续监测无低氧；",
  "6. body_battery.estimated 为全历史累计标志，当日是否含估算看 daily[].estimated_minutes。",
].join("\n");

function createHealthMcpServer(dataDir) {
  const server = new McpServer({ name: "health", version: "1.1.0" });
  server.tool("health_read", HEALTH_READ_DESCRIPTION, {
    data_type: z.enum(DATA_TYPES).optional().describe("读取视图类型，默认 current_status。看日内曲线优先 intraday；原始未聚合数据用 series（建议配 metrics/from/to）。"),
    time_range: z.enum(TIME_RANGES).optional().describe("预设时间范围：today（1天）或 three_days（3天，默认）。传入 days 或 from/to 时被覆盖。"),
    days: z.number().int().min(1).max(MAX_READ_DAYS).optional().describe(`自定义读取最近 1～${MAX_READ_DAYS} 天（current_status 忽略）；优先于 time_range，传 from/to 时由时间窗决定。`),
    heart_rate_detail: z.enum(HEART_RATE_DETAILS).optional().describe("仅用于 data_type=heart_rate：daily（默认，日统计）或 hourly（逐小时统计，不吐原始样本）。"),
    sleep_detail: z.enum(SLEEP_DETAILS).optional().describe("仅用于含睡眠会话的视图（sleep/current_status/all）：curve（含 sampled_vitals.hr_curve；sleep/all 默认）或 summary（省略 hr_curve，仅留夜间心率/血氧极值统计；current_status 默认）。"),
    metrics: z.array(z.enum(ALL_METRIC_KEYS)).min(1).optional().describe("仅用于 intraday/series：限定返回哪些序列键（如 ['heart_rate','stress','sleep_sessions']）。intraday 省略时默认 6 类数值曲线；series 省略时返回全部。"),
    from: z.string().optional().describe("仅用于 intraday/series：起始时间（含）。支持带时区 ISO 8601、本地 'YYYY-MM-DD HH:MM(:SS)' 或 'YYYY-MM-DD'，仅读取所覆盖日期的日文件（跨午夜睡眠/运动需将醒来日/开始日含入时间窗）。"),
    to: z.string().optional().describe("仅用于 intraday/series：结束时间（含）。格式同 from；仅传 from 时默认到当前时刻，仅传 to 时默认从该日零点起。跨度不可超过 62 天。"),
    resolution: z.enum(RESOLUTIONS).optional().describe("仅用于 intraday/series：auto（按跨度自适应分桶，intraday 默认）或 raw（未聚合原始点，series 默认）。不可与 bucket_minutes 同用。"),
    bucket_minutes: z.number().int().min(1).max(1440).optional().describe("仅用于 intraday/series：显式指定数值序列的分桶分钟数（1～1440），优先于 resolution='auto'，不可与 resolution='raw' 同用。"),
    training_load_detail: z.enum(TRAINING_LOAD_DETAILS).optional().describe("仅用于 data_type=training_load：summary（默认）或 workouts（附带单场运动明细与覆盖率）。"),
    method: z.enum(TRAINING_LOAD_METHODS).optional().describe("仅用于 data_type=training_load：trimp_average（默认）、trimp_integrated 或 device_load，三种口径独立计算。"),
    activity: z.string().optional().describe("仅用于 data_type=training_load：按运动类型筛选独立训练负荷序列，不传则读取全部运动。"),
  }, async (args) => ({
    content: [{ type: "text", text: JSON.stringify(readHealthToolResult(dataDir, args)) }],
  }));
  server.tool(
    "health_wait_for_wake",
    "等待新的「睡眠中醒来」事件：夜里睡着后又醒、之后接着睡回去的时段，清醒时长达到 wake-notify.json 里的阈值（收尾那次起床不算，小睡不算）。手机把睡眠数据传上来时事件入库，后台按小时、每次解锁屏幕都会同步，所以半夜醒来通常几秒到一小时内到达。请求会一直挂到事件到达或超时。不传 since 表示只等这次调用之后新收到的事件；把上次返回的 next_since 传回来，可以补上断开期间收到的事件，不重不漏。",
    {
      since: z.number().int().min(0).optional().describe("上次返回的 next_since 事件游标；不传则从当前最新游标起仅等待新事件。"),
      timeout_seconds: z.number().int().min(0).optional().describe("最长等待秒数，默认读取 wake-notify.json 的 default_wait_seconds。"),
    },
    async (args) => {
      const params = readWakeNotifyParams();
      const result = await waitForWakeEvents(dataDir, {
        since: args.since,
        timeoutSeconds: args.timeout_seconds ?? params.default_wait_seconds,
        pollIntervalSeconds: params.poll_interval_seconds,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );
  return server;
}

function bearerMiddleware(token) {
  if (!token) return [];
  return [(req, res, next) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  }];
}

function createApp(options = {}) {
  const dataDir = options.dataDir || process.env.HEALTH_DATA_DIR || DEFAULT_DATA_DIR;
  const jsonLimit = options.jsonLimit || process.env.HEALTH_JSON_LIMIT || "16mb";
  const publicUrls = options.publicUrls || String(
    options.publicUrl || process.env.HEALTH_MCP_PUBLIC_URLS || process.env.HEALTH_MCP_PUBLIC_URL || "",
  ).split(",").map((value) => value.trim()).filter(Boolean);
  const ingestToken = options.ingestToken ?? process.env.HEALTH_INGEST_TOKEN ?? "";
  const readToken = options.readToken ?? process.env.HEALTH_MCP_ACCESS_TOKEN ?? "";
  if (!ingestToken || ingestToken.length < 16) throw new Error("HEALTH_INGEST_TOKEN must be at least 16 characters");

  const app = express();
  installRequestObservability(app, { service: "health-mcp" });
  app.use(express.json({ limit: jsonLimit }));
  // 配了才校验 Host；留空 = 任意 Host 放行（反代域名不用登记）
  if (publicUrls.length) app.use(hostHeaderValidation([...new Set(publicUrls.flatMap(buildAllowedHosts))]));
  app.get(["/health", "/healthz"], (_req, res) => res.json({ ok: true, service: "health-mcp" }));
  app.get("/", (_req, res) => res.json({ service: "health-mcp" }));
  app.post("/api/health", ...bearerMiddleware(ingestToken), (req, res) => {
    try {
      const result = mergeHealthData(dataDir, req.body);
      res.json({ ok: true, date: result.date });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });
  app.post("/cycle", ...bearerMiddleware(ingestToken), (req, res) => {
    try {
      const config = storeCycleConfig(dataDir, req.body);
      res.json({ ok: true, enabled: config.enabled });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });
  app.get("/api/health", ...bearerMiddleware(readToken), (req, res) => {
    const days = Math.min(62, Math.max(1, Number.parseInt(req.query.days, 10) || 7));
    const type = VALID_TYPES.has(req.query.type) ? req.query.type : "all";
    res.json(readHealthRecords(dataDir, days, type));
  });
  mountMcpEndpoint(app, {
    path: "/mcp",
    middleware: bearerMiddleware(readToken),
    createServer: () => createHealthMcpServer(dataDir),
  });
  return app;
}

function main() {
  const port = Number(process.env.HEALTH_MCP_PORT || 3100);
  const host = process.env.HEALTH_MCP_HOST || "127.0.0.1";
  const app = createApp();
  // A port already taken by another instance still runs this callback — the line below is printed and
  // the process then exits 0 with nothing on stderr, which reads as a successful start. The error
  // event is the only place the bind failure shows up.
  app.listen(port, host, () => console.log(`Health MCP listening on ${host}:${port}`))
    .on("error", (error) => {
      console.error(`Health MCP failed to start on ${host}:${port}: ${error.message}`);
      process.exitCode = 1;
    });
}

if (require.main === module) main();

module.exports = {
  buildSummaryText,
  cycleContextForDate,
  createApp,
  createHealthMcpServer,
  dailySummary,
  formatLocalDate,
  mergeHealthData,
  normalizeSleepSession,
  extractBodyBatterySamples,
  readHealthRecords,
  readHealthToolResult,
  readProfile,
  storeCycleConfig,
  storeProfile,
  trainingLoad,
  walkBodyBattery,
};
