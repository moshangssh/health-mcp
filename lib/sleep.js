const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { addDays } = require("../training-load");
const {
  LOCAL_HOUR_FORMAT,
  MINUTE_MS,
  ROOT_DIR,
  ensureDataDir,
  formatLocalClock,
  formatLocalDate,
  formatLocalHM,
  localDayStartCached,
  nullableNumber,
  readDayRecordStrict,
  readRecord,
  recordPath,
  round1,
  writeRecordAtomic,
} = require("./common");

const SLEEP_PARAMS_PATH = path.join(ROOT_DIR, "sleep.json");
const WAKE_NOTIFY_PARAMS_PATH = path.join(ROOT_DIR, "wake-notify.json");
const DEFAULT_SLEEP_HR_CURVE_INTERVAL_MINUTES = 15;
const MAX_SLEEP_VITALS_BACKFILL_DAYS = 3;
const DEFAULT_MAX_WAIT_SECONDS = 300;
const SLEEPING_MIN_KEYS = new Set(["deep_min", "light_min", "rem_min"]);

// 这些生理测量及其基线的 0 是旧上传端传出的未测量占位值。次数、时长、RDI、基线所需天数等
// 字段里的 0 有实际含义，保留；这里只列字段语义，不引入可调的生理阈值。
const SLEEP_STATS_POSITIVE_FIELDS = new Set([
  "min_heart_rate", "max_heart_rate", "avg_heart_rate", "min_heart_rate_baseline", "max_heart_rate_baseline",
  "min_oxygen_saturation", "max_oxygen_saturation", "avg_oxygen_saturation", "min_oxygen_saturation_baseline", "max_oxygen_saturation_baseline",
  "min_breath_rate", "max_breath_rate", "avg_breath_rate", "min_breath_rate_baseline", "max_breath_rate_baseline",
  "avg_hrv", "min_hrv_baseline", "max_hrv_baseline",
]);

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
  const record = readDayRecordStrict(filePath) || { date };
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

function sameSleepStats(a, b) {
  // 手机以入睡时刻标识报告。整夜与局部报告可在同一时刻醒来或起身。
  if (a.fall_asleep_time && b.fall_asleep_time) {
    if (Date.parse(a.fall_asleep_time) === Date.parse(b.fall_asleep_time)) return true;
    if (a.wakeup_time || a.rising_time || b.wakeup_time || b.rising_time) return false;
  }
  // 缺入睡时刻或双方都只靠 timestamp 表示结束的旧格式仍支持按 timestamp 更正。
  return Date.parse(a.timestamp) === Date.parse(b.timestamp);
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
  // 同时醒来的报告在明细中先列入睡较早的一份。
  return reports.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)
    || Date.parse(a.fall_asleep_time) - Date.parse(b.fall_asleep_time));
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
    return { report, session, start, end };
  });
  // 报告仍按设备原始会话选择。续睡关联不把前半夜的评分扩展成整晚评分，也不以续睡的
  // 空报告覆盖前半夜报告；每份报告自身的起止时刻明确它的范围。
  const nights = classified.filter(({ session }) => session && !isNapSession(session));
  const candidates = nights.length ? nights : classified.filter(({ session }) => !session);
  // 一份整夜报告可能跨过起夜前后两段会话。只在选代表时排除被完整覆盖的短区间。
  const reports = candidates.filter(({ start, end }) => !candidates.some((other) =>
    other.start < start && start < end && end <= other.end));
  if (nights.length) return reports.at(-1).report;
  // 无法对应会话的旧报告不按时间阈值猜测类型：当天有评分的报告是可识别的夜报；否则保留
  // 当天最新的未知报告。明确对应午睡的报告只留在明细；绝不从别天或别份报告补上缺失评分。
  return reports.filter(({ report }) => nullableNumber(report.sleep_score) !== null).at(-1)?.report
    ?? reports.at(-1)?.report ?? null;
}

// 夜醒通知：睡眠阶段随 App 每次同步上传——后台按小时、解锁屏幕后立刻一次——所以夜里的清醒时段
// 当晚就能到服务器。MCP 客户端都是自己发起请求的拉取方，服务端把见过的夜醒事件记在
// wake-events.json 里，谁问就给谁；health_wait_for_wake 把请求挂住直到事件到达，于是拉取就成了推送。
// 阈值和等待时长在项目根目录的 wake-notify.json 里，每次调用重新读取。
function readWakeNotifyParams() {
  const raw = JSON.parse(fs.readFileSync(WAKE_NOTIFY_PARAMS_PATH, "utf8"));
  const maxWait = raw.max_wait_seconds === undefined ? DEFAULT_MAX_WAIT_SECONDS : raw.max_wait_seconds;
  if (!Number.isSafeInteger(maxWait) || maxWait < 1) {
    throw new Error("wake-notify.json max_wait_seconds must be a positive integer");
  }
  if (typeof raw.poll_interval_seconds !== "number" || !Number.isFinite(raw.poll_interval_seconds) || raw.poll_interval_seconds <= 0) {
    throw new Error("wake-notify.json poll_interval_seconds must be a positive number");
  }
  return { ...raw, max_wait_seconds: maxWait };
}

function wakeEventsPath(dataDir) {
  return path.join(ensureDataDir(dataDir), "wake-events.json");
}

function readWakeEventStore(dataDir) {
  return readRecord(wakeEventsPath(dataDir), { events: [] });
}

function sleepStageSeconds(stages, keys) {
  return stages.reduce((total, stage) => keys.has(sleepStageMetricKey(stage.stage)) ? total + Number(stage.duration_seconds || 0) : total, 0);
}

function sleepSessionNight(session) {
  return formatLocalDate(new Date(session.end));
}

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

function combineAbortSignals(...signals) {
  const active = signals.filter(Boolean);
  if (active.length <= 1) return active[0];
  return AbortSignal.any(active);
}

// 轮询文件而不是等进程内事件：上传端和 MCP server 谁先谁后、服务重启过几次，都不影响结果，
// 事件一旦落盘就有定论。
async function waitForWakeEvents(dataDir, { since, timeoutSeconds, pollIntervalSeconds, signal } = {}) {
  const params = readWakeNotifyParams();
  const waitSeconds = timeoutSeconds ?? params.default_wait_seconds;
  const intervalSeconds = pollIntervalSeconds ?? params.poll_interval_seconds;
  if (!Number.isFinite(waitSeconds) || waitSeconds < 0) {
    throw new Error("timeout_seconds must be a non-negative number");
  }
  if (waitSeconds > params.max_wait_seconds) {
    throw new Error(`timeout_seconds must not exceed ${params.max_wait_seconds}`);
  }
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    throw new Error("poll_interval_seconds must be a positive number");
  }
  if (signal?.aborted) {
    return { timed_out: false, aborted: true, since: since ?? null, next_since: since ?? null, events: [] };
  }
  const cursor = since === undefined ? wakeEventCursor(dataDir) : since;
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    if (signal?.aborted) return { timed_out: false, aborted: true, since: cursor, next_since: cursor, events: [] };
    const events = readWakeEventStore(dataDir).events
      .filter((event) => event.seq > cursor && event.awake_minutes >= params.min_awake_minutes);
    if (events.length) return { timed_out: false, since: cursor, next_since: events[events.length - 1].seq, events };
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { timed_out: true, since: cursor, next_since: cursor, events: [] };
    try {
      await delay(Math.min(intervalSeconds * 1000, remainingMs), undefined, signal ? { signal } : undefined);
    } catch (error) {
      if (signal?.aborted) return { timed_out: false, aborted: true, since: cursor, next_since: cursor, events: [] };
      throw error;
    }
  }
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

module.exports = {
  DEFAULT_MAX_WAIT_SECONDS,
  classifySleepSessions,
  combineAbortSignals,
  isNapSession,
  latestSleepStats,
  mergeSleepSessionsForDate,
  normalizeSleepSession,
  normalizeSleepStats,
  readSleepParams,
  recordWakeEvents,
  sleepSessions,
  sleepStageMetricKey,
  sleepStatsList,
  stageMinutesOf,
  waitForWakeEvents,
};
