const fs = require("node:fs");
const path = require("node:path");
const { addDays } = require("../training-load");
const {
  ensureDataDir,
  formatLocalDate,
  normalizePositiveInteger,
  nullableNumber,
  parseDateDay,
  readDayRecordStrict,
  readRecord,
  recordPath,
  round1,
  validDate,
  writeRecordAtomic,
} = require("./common");
const {
  mergeSleepSessionsForDate,
  normalizeSleepSession,
  normalizeSleepStats,
  recordWakeEvents,
} = require("./sleep");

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

function cyclePath(dataDir) {
  return path.join(ensureDataDir(dataDir), "cycle.json");
}

function readCycleConfig(dataDir) {
  const config = readRecord(cyclePath(dataDir), null);
  if (!config) return null;
  try {
    const normalized = normalizeCycleConfig(config);
    return normalized.enabled ? normalized : null;
  } catch {
    return null;
  }
}

function storeCycleConfig(dataDir, body) {
  const config = normalizeCycleConfig(body);
  if (!config.enabled) {
    try {
      fs.unlinkSync(cyclePath(dataDir));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return config;
  }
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

function profilePath(dataDir) {
  return path.join(ensureDataDir(dataDir), "profile.json");
}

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

const VALID_LIVE_SLEEP_STATES = new Set(["asleep", "awake"]);
const VALID_LIVE_SLEEP_SOURCES = new Set(["push", "poll", "baseline", "unknown"]);

function normalizeLiveSleepDevice(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("device must be an object");
  const device = {};
  for (const key of ["address", "name", "type"]) {
    if (raw[key] !== undefined && raw[key] !== null) {
      const value = String(raw[key]).trim();
      if (value) device[key] = value;
    }
  }
  return Object.keys(device).length ? device : null;
}

function normalizeLiveSleepEvent(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be an object");
  const state = String(body.state || "").trim().toLowerCase();
  if (!VALID_LIVE_SLEEP_STATES.has(state)) throw new Error("state must be asleep or awake");
  if (typeof body.received_at !== "string" || !body.received_at.trim()) {
    throw new Error("received_at must be a valid ISO timestamp");
  }
  const receivedMs = Date.parse(body.received_at);
  if (!Number.isFinite(receivedMs)) throw new Error("received_at must be a valid ISO timestamp");
  if (typeof body.transition !== "boolean") throw new Error("transition must be true or false");
  let previousState = null;
  if (body.previous_state !== undefined && body.previous_state !== null && body.previous_state !== "") {
    previousState = String(body.previous_state).trim().toLowerCase();
    if (!VALID_LIVE_SLEEP_STATES.has(previousState)) throw new Error("previous_state must be asleep or awake");
  }
  if (body.transition && previousState === state) {
    throw new Error("previous_state must differ from state when transition is true");
  }
  const source = body.source === undefined || body.source === null || body.source === ""
    ? "unknown"
    : String(body.source).trim().toLowerCase();
  if (!VALID_LIVE_SLEEP_SOURCES.has(source)) throw new Error("source must be push, poll, baseline or unknown");
  const device = normalizeLiveSleepDevice(body.device);
  return {
    state,
    received_at: new Date(receivedMs).toISOString(),
    transition: body.transition,
    ...(body.transition && previousState ? { previous_state: previousState } : {}),
    source,
    ...(device ? { device } : {}),
  };
}

function liveSleepPath(dataDir) {
  return path.join(ensureDataDir(dataDir), "live-sleep.json");
}

function readLiveSleepState(dataDir) {
  const raw = readRecord(liveSleepPath(dataDir), null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  try {
    const normalized = normalizeLiveSleepEvent(raw);
    const ingestedMs = Date.parse(raw.ingested_at);
    const lastTransitionMs = Date.parse(raw.last_transition_at);
    return {
      ...normalized,
      ingested_at: Number.isFinite(ingestedMs) ? new Date(ingestedMs).toISOString() : normalized.received_at,
      last_transition_at: Number.isFinite(lastTransitionMs) ? new Date(lastTransitionMs).toISOString() : null,
    };
  } catch {
    return null;
  }
}

function liveSleepDeviceKey(record) {
  return record?.device?.address ? record.device.address.toUpperCase() : null;
}

// 实时睡眠状态单独落盘，不碰历史日文件与 wake-events.json：避免把单条实时清醒直接当成夜醒，
// 同时按手机接收时间（received_at）单调去重，拦截断网重发与较旧事件迟到。
function storeLiveSleepState(dataDir, body, now = new Date().toISOString()) {
  const incoming = normalizeLiveSleepEvent(body);
  const incomingMs = Date.parse(incoming.received_at);
  const existing = readLiveSleepState(dataDir);
  if (existing) {
    const existingMs = Date.parse(existing.received_at);
    if (incomingMs < existingMs) {
      return { accepted: false, reason: "stale", live_sleep: existing };
    }
    const sameDevice = liveSleepDeviceKey(existing) === liveSleepDeviceKey(incoming);
    if (incomingMs === existingMs && existing.state === incoming.state && sameDevice
      && (existing.transition || !incoming.transition)) {
      return { accepted: false, reason: "duplicate", live_sleep: existing };
    }
  }
  const sameDevice = existing && liveSleepDeviceKey(existing) === liveSleepDeviceKey(incoming);
  const lastTransitionAt = incoming.transition
    ? incoming.received_at
    : (sameDevice && existing.state === incoming.state ? existing.last_transition_at : null);
  const stored = {
    ...incoming,
    ingested_at: now,
    last_transition_at: lastTransitionAt,
  };
  writeRecordAtomic(liveSleepPath(dataDir), stored);
  return { accepted: true, live_sleep: stored };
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

// A later upload is the day's authoritative snapshot: a corrected (smaller) total replaces the
// stored one, so a bad reading washes out instead of being pinned forever by Math.max.
function mergeTotal(record, key, incoming, updatedAt) {
  record[key] = { total: incoming, updatedAt };
}

function mergeHealthData(dataDir, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be an object");
  const date = body.date || formatLocalDate(new Date());
  const filePath = recordPath(dataDir, date);
  let current = readDayRecordStrict(filePath) || { date };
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
      current = readDayRecordStrict(filePath) || current;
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

  for (const key of ["active_calories", "distance"]) {
    if (body[key] === undefined || body[key] === null) continue;
    if (Array.isArray(body[key])) {
      const arr = body[key];
      const isLegacyCalories = key === "active_calories"
        && arr.length > 0
        && arr.some((entry) => entry && entry.calories !== undefined && !(entry.timestamp || entry.ts || entry.time));
      if (isLegacyCalories) {
        const total = arr.reduce((sum, entry) => sum + Number(entry?.calories || 0), 0);
        mergeTotal(current, key, total, now);
      } else {
        const bucketField = `${key}_bucket_seconds`;
        if (body[bucketField] !== undefined) {
          current[key] = { samples: [], bucket_seconds: normalizePositiveInteger(body[bucketField], bucketField) };
        } else if (arr.length === 0) {
          // 未附带 *_bucket_seconds 的空数组不是整日快照，不破坏既有纯 { total } 记录。
          continue;
        }
        mergeSeries(current, key, arr, now);
        delete current[key].avg;
        current[key].total = round1(current[key].samples.reduce((sum, sample) => sum + sample.value, 0));
      }
    } else {
      const value = body[key] || {};
      mergeTotal(current, key, Number(value.total || value.count || value.value || 0), now);
    }
  }
  if (body.total_calories !== undefined && body.total_calories !== null) {
    const value = body.total_calories || {};
    const total = Array.isArray(body.total_calories)
      ? body.total_calories.reduce((sum, entry) => sum + Number(entry?.calories || 0), 0)
      : Number(value.total || value.count || value.value || 0);
    mergeTotal(current, "total_calories", total, now);
  }
  if (type === "calories" || type === "active_calories") {
    if (!current.active_calories) current.active_calories = { total: 0, updatedAt: now };
    current.active_calories.total = Number(current.active_calories.total || 0) + Number(data.calories || data.total || 0);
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

function readNormalizedDayRecord(dataDir, date, type, cycleConfig, { strict = false } = {}) {
  const filePath = recordPath(dataDir, date);
  const record = strict
    ? readDayRecordStrict(filePath)
    : (fs.existsSync(filePath) ? readRecord(filePath, null) : null);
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
  const today = formatLocalDate(now);
  const dates = Array.from({ length: days }, (_, index) => addDays(today, -index));
  return readHealthRecordsForDates(dataDir, dates, type);
}

module.exports = {
  cycleContextForDate,
  mergeHealthData,
  readCycleConfig,
  readHealthRecords,
  readHealthRecordsForDates,
  readLiveSleepState,
  readNormalizedDayRecord,
  readProfile,
  storeCycleConfig,
  storeLiveSleepState,
  storeProfile,
};
