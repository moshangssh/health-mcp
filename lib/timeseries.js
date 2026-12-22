const fs = require("node:fs");
const path = require("node:path");
const { addDays, localDateStart } = require("../training-load");
const {
  MAX_READ_DAYS,
  MINUTE_MS,
  ROOT_DIR,
  formatLocalClock,
  formatLocalDate,
  formatLocalDateHour,
  formatLocalHM,
  localDayStartCached,
  nullableNumber,
  parseDateDay,
  round1,
  round3,
} = require("./common");

const INTRADAY_PARAMS_PATH = path.join(ROOT_DIR, "intraday.json");
const QUARTER_HOUR_MS = 15 * 60000;

// Every timestamped series a day file holds, under the keys it stores them as. This is the raw
// material an assistant needs to integrate its own curve — e.g. stress against the sleep window —
// which the per-day aggregates elsewhere in this file have already averaged away.
const SERIES_KEYS = ["steps", "active_calories", "distance", "heart_rate", "resting_heart_rate", "spo2", "stress", "hrv", "temperature"];

// Whole-object readings the day file keeps as plain arrays rather than samples, one entry per slot
// the watch reported. Their field names and shapes are the watch's own — an emotion's valence and
// arousal, an apnea reading's level, a night's sleep figures — so they come through as they were
// sent. A series the day holds no entry for stays absent, like the ones above it.
const DATED_LIST_KEYS = ["sleep_stats", "emotions", "sleep_apnea", "workouts", "heart_rate_coverage"];
const INTRADAY_NUMERIC_KEYS = new Set(["heart_rate", "steps", "active_calories", "distance", "spo2", "stress", "hrv", "temperature"]);
const SUM_BUCKET_ROUNDERS = new Map([
  ["steps", Math.round],
  ["active_calories", round3],
  ["distance", round1],
]);
const ALL_METRIC_KEYS = [...SERIES_KEYS, ...DATED_LIST_KEYS, "sleep_sessions"];

function readIntradayParams() {
  return JSON.parse(fs.readFileSync(INTRADAY_PARAMS_PATH, "utf8"));
}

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
  const toMs = hasTo ? parseQueryTimestamp(args.to, "to", { endOfDay: true }) : now.getTime();
  const fromMs = hasFrom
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
  const sumRounder = SUM_BUCKET_ROUNDERS.get(key);
  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([bucketMs, bucket]) => sumRounder
      ? { t: formatLocalHM(bucketMs), sum: sumRounder(bucket.sum) }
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
  if (stepMin === null) {
    for (const key of SUM_BUCKET_ROUNDERS.keys()) {
      if (allow(key) && record[key]?.bucket_seconds !== undefined) {
        day[`${key}_bucket_seconds`] = record[key].bucket_seconds;
      }
    }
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
  // 全球现行时区偏移与夏令时跳变均为 15 分钟整数倍：先按 15 分钟 epoch 桶增量聚合，
  // 最后仅对极少数时间桶调用 LOCAL_DATE_HOUR_FORMAT 并归并到 YYYY-MM-DD HH:00。
  const quarterBuckets = new Map();
  for (const record of records) for (const sample of record?.heart_rate?.samples || []) {
    const value = nullableNumber(sample.bpm ?? sample.value);
    const rawTs = sample.ts || sample.timestamp || sample.time || "";
    const ms = typeof rawTs === "string" ? Date.parse(rawTs) : new Date(rawTs).getTime();
    if (value === null || Number.isNaN(ms)) continue;
    const quarter = Math.floor(ms / QUARTER_HOUR_MS);
    const stat = quarterBuckets.get(quarter);
    if (stat) {
      stat.sum += value;
      if (value < stat.min) stat.min = value;
      if (value > stat.max) stat.max = value;
      stat.count += 1;
    } else {
      quarterBuckets.set(quarter, { sum: value, min: value, max: value, count: 1 });
    }
  }
  const hourBuckets = new Map();
  for (const [quarter, stat] of quarterBuckets) {
    const hour = formatLocalDateHour(quarter * QUARTER_HOUR_MS);
    const acc = hourBuckets.get(hour);
    if (acc) {
      acc.sum += stat.sum;
      if (stat.min < acc.min) acc.min = stat.min;
      if (stat.max > acc.max) acc.max = stat.max;
      acc.count += stat.count;
    } else {
      hourBuckets.set(hour, { sum: stat.sum, min: stat.min, max: stat.max, count: stat.count });
    }
  }
  return [...hourBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([hour, stat]) => ({
      hour,
      hr_max: stat.max,
      hr_min: stat.min,
      hr_avg: Math.round(stat.sum / stat.count),
      sample_count: stat.count,
    }));
}

module.exports = {
  ALL_METRIC_KEYS,
  formatDownsampleNote,
  formatWindowMeta,
  hourlyHeartRateSummaries,
  parseTimeWindow,
  readIntradayParams,
  resolveRequestedMetrics,
  resolveStepMinutes,
  seriesForRecord,
};
