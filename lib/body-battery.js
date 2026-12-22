const fs = require("node:fs");
const path = require("node:path");
const { addDays, localDateStart } = require("../training-load");
const {
  LOCAL_HOUR_FORMAT,
  MINUTE_MS,
  ROOT_DIR,
  corruptDayDegradation,
  formatLocalClock,
  formatLocalDate,
  hashStrings,
  listDayFiles,
  nullableNumber,
  readDayRecordStrict,
  round1,
  round3,
  touchLru,
  validDate,
} = require("./common");
const {
  DEFAULT_BODY_BATTERY_PARAMS,
  computeActivityDrain,
  computeBaselines,
  computeNightlyFactors,
  detectLegacyBodyBatteryConfig,
  findLocalHourBoundaryMs,
  inferStressScore,
  integrateBodyBattery,
  isWakeRestState,
  median,
  normalizeBodyBatteryParams,
  quantile,
  resolveStressThreshold,
  sleepChargeMultiplier,
  stepCadenceKcalPerMin,
  stressChargeDrainRates,
} = require("./body-battery-math");
const {
  classifySleepSessions,
  latestSleepStats,
  readSleepParams,
  sleepStageMetricKey,
} = require("./sleep");
const { readProfile } = require("./storage");

// Body battery: a Garmin-style energy reserve walked minute by minute from the first night on record,
// never reset. Every rate and threshold lives in body-battery.json at the project root and is read on
// each call, so a tuned value applies to the whole history at once.
const BODY_BATTERY_PARAMS_PATH = path.join(ROOT_DIR, "body-battery.json");
// 最大心率只有这一份，身体电量和训练负荷都读它，两个算法不各存一个值。
const HEART_RATE_PARAMS_PATH = path.join(ROOT_DIR, "heart-rate.json");
// Banister TRIMP 系数 a / b 与训练负荷共用 training-load.json，不重复存两份。
const TRAINING_LOAD_PARAMS_PATH = path.join(ROOT_DIR, "training-load.json");
const BODY_BATTERY_EVENTS = ["sleep", "activity", "unworn", "data_gap", "high_stress"];
const MAX_SCAN_CACHE_ENTRIES = 4096;
const MAX_DIR_CACHE_ENTRIES = 16;
const MAX_WARNED_LEGACY_CONFIGS = 32;

const bodyBatteryScanCache = new Map();
const bodyBatteryResultCache = new Map();
const bodyBatteryCheckpointCache = new Map();
const warnedLegacyConfigs = new Set();

function posNum(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === "") return NaN;
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  return Date.parse(value);
}

// 按 start 升序并合并重叠或相邻的 [start, end] 区间，供单游标扫描与切分点计算。
function mergeSpans(spans) {
  if (!spans.length) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i += 1) {
    const span = sorted[i];
    const prev = merged[merged.length - 1];
    if (span.start <= prev.end) {
      prev.end = Math.max(prev.end, span.end);
    } else {
      merged.push({ start: span.start, end: span.end });
    }
  }
  return merged;
}

// 单个日文件里 walk 需要的读数，解析即抽扁：二元组/三元组/小对象按 walk 的取用形状给出，整棵 JSON
// 树在调用方合并完即可回收。字段与读法是身体电量和训练负荷共同的取数规则，只此一份。
function extractBodyBatterySamples(record, sleepParams = readSleepParams()) {
  const heartRate = []; const workoutHeartRate = new Map(); const heartRateCoverage = [];
  const stress = []; const hrv = new Map(); const steps = []; const activeCalories = [];
  const rawWorkoutSpans = []; const sleeps = [];
  let observedMaxHeartRate = 0;
  for (const sample of record.heart_rate?.samples || []) {
    heartRate.push([Date.parse(sample.ts), sample.bpm]);
    observedMaxHeartRate = Math.max(observedMaxHeartRate, sample.bpm);
  }
  for (const workout of record.workouts || []) {
    if (!workout) continue;
    if (Number.isFinite(workout.max_heart_rate)) observedMaxHeartRate = Math.max(observedMaxHeartRate, workout.max_heart_rate);
    const startMs = parseTimestampMs(workout.start_time || workout.start || workout.timestamp);
    if (Number.isFinite(startMs)) {
      const statedEndMs = parseTimestampMs(workout.end_time || workout.end);
      const durationSec = posNum(workout.duration_seconds);
      const endMs = Number.isFinite(statedEndMs) && statedEndMs > startMs
        ? statedEndMs
        : (durationSec !== null ? startMs + durationSec * 1000 : NaN);
      if (Number.isFinite(endMs) && endMs > startMs) rawWorkoutSpans.push({ start: startMs, end: endMs });
    }
    // 恢复心率仍随运动开始日存储，不能按 end_time 截断；全历史按实际时间排序。
    for (const sample of workout.heart_rate || []) {
      const t = Date.parse(sample.timestamp); const bpm = Number(sample.value);
      if (Number.isFinite(t) && Number.isFinite(bpm) && bpm > 0) {
        workoutHeartRate.set(t, bpm);
        observedMaxHeartRate = Math.max(observedMaxHeartRate, bpm);
      }
    }
  }
  const workoutSpans = mergeSpans(rawWorkoutSpans);
  for (const interval of record.heart_rate_coverage || []) {
    heartRateCoverage.push({ start: Date.parse(interval.timestamp), end: Date.parse(interval.end_time), status: interval.status });
  }
  for (const sample of record.stress?.samples || []) stress.push([Date.parse(sample.ts), sample.value]);
  // rMSSD HRV 仅保留正值并按同毫秒去重（后到覆盖前到），避免 0/负值进入对数计算。
  for (const sample of record.hrv?.samples || []) {
    const t = Date.parse(sample.ts); const value = Number(sample.value);
    if (Number.isFinite(t) && Number.isFinite(value) && value > 0) hrv.set(t, value);
  }
  // 只有走过路才算活动证据；静止桶的零增量不进列表。老日文件缺 bucket_seconds 时回退 300s 桶长。
  const stepBucketMs = (posNum(record.steps?.bucket_seconds) ?? 300) * 1000;
  for (const sample of record.steps?.samples || []) {
    const t = Date.parse(sample.ts); const value = Number(sample.value);
    if (Number.isFinite(t) && Number.isFinite(value) && value > 0) steps.push([t, value, stepBucketMs]);
  }
  const calBucketMs = (posNum(record.active_calories?.bucket_seconds) ?? 60) * 1000;
  for (const sample of record.active_calories?.samples || []) {
    const t = Date.parse(sample.ts); const value = Number(sample.value);
    if (Number.isFinite(t) && Number.isFinite(value) && value > 0) activeCalories.push([t, value, calBucketMs]);
  }
  // The day's latest resting figure stands for the whole local day (Q29).
  const resting = (record.resting_heart_rate?.samples || []).reduce((latest, sample) => (!latest || Date.parse(sample.ts) > Date.parse(latest.ts) ? sample : latest), null);
  for (const { session, nap, continuationOf } of classifySleepSessions(record.sleep_sessions || [], sleepParams)) {
    const continuationOfMs = continuationOf === null ? null : Date.parse(continuationOf);
    sleeps.push({
      start: Date.parse(session.start),
      end: Date.parse(session.end),
      // 续睡按睡眠处理，各段仍独立，间隔没有睡眠覆盖；保留 continuationOf 供续睡链分组。
      nap,
      continuationOf: Number.isFinite(continuationOfMs) ? continuationOfMs : null,
      // 醒来日的本地日期：夜里的静息心率按它取，逐日拉取也按它决定何时读醒来日的文件。
      wakingDate: formatLocalDate(new Date(session.end)),
      // 全部阶段都进 walk：深睡/REM 的充电倍率要看它，积分也要按它的边界切开。认不出的阶段不参与，
      // 它覆盖的时段就落在「没有阶段信息」那一类里。
      stages: session.stages
        .map((stage) => [Date.parse(stage.start), Date.parse(stage.end), sleepStageMetricKey(stage.stage)])
        .filter(([, , key]) => key !== null),
    });
  }
  // latestSleepStats 内置 normalizeSleepStats，清洗历史日文件中的 0 占位值并匹配主夜报告。
  const sleepStats = latestSleepStats(record);
  return {
    date: record.date,
    heartRate,
    workoutHeartRate: [...workoutHeartRate],
    heartRateCoverage,
    stress,
    hrv: [...hrv],
    steps,
    activeCalories,
    workoutSpans,
    resting: resting === null ? null : resting.value,
    sleeps,
    sleepStats,
    observedMaxHeartRate,
  };
}

function summarizeDayExtract(extract) {
  const maxTs = {
    heartRate: 0,
    workoutHeartRate: 0,
    heartRateCoverage: 0,
    stress: 0,
    hrv: 0,
    steps: 0,
    activeCalories: 0,
    workoutSpans: 0,
    sleeps: 0,
  };
  let end = 0; let minTs = Infinity; let maxEnd = 0; let hasNight = false;
  const notePoint = (t) => {
    if (!Number.isFinite(t)) return;
    if (t < minTs) minTs = t;
    if (t > maxEnd) maxEnd = t;
  };
  for (const [t] of extract.heartRate) { maxTs.heartRate = Math.max(maxTs.heartRate, t); notePoint(t); }
  for (const [t] of extract.workoutHeartRate) { maxTs.workoutHeartRate = Math.max(maxTs.workoutHeartRate, t); notePoint(t); }
  for (const interval of extract.heartRateCoverage) {
    if (interval.end > interval.start) {
      maxTs.heartRateCoverage = Math.max(maxTs.heartRateCoverage, interval.start);
    }
    end = Math.max(end, interval.end);
    notePoint(interval.start);
    notePoint(interval.end);
  }
  for (const [t] of extract.stress) { maxTs.stress = Math.max(maxTs.stress, t); notePoint(t); }
  for (const [t] of extract.hrv) { maxTs.hrv = Math.max(maxTs.hrv, t); notePoint(t); }
  for (const [t, , bucketMs = 300000] of extract.steps) {
    maxTs.steps = Math.max(maxTs.steps, t);
    notePoint(t);
    notePoint(t + bucketMs);
  }
  for (const [t, , bucketMs = 60000] of extract.activeCalories) {
    maxTs.activeCalories = Math.max(maxTs.activeCalories, t);
    notePoint(t);
    notePoint(t + bucketMs);
  }
  for (const span of extract.workoutSpans) {
    maxTs.workoutSpans = Math.max(maxTs.workoutSpans, span.start);
    notePoint(span.start);
    notePoint(span.end);
  }
  for (const session of extract.sleeps) {
    if (session.end > session.start) {
      maxTs.sleeps = Math.max(maxTs.sleeps, session.start);
    }
    notePoint(session.start);
    notePoint(session.end);
    if (!session.nap) { hasNight = true; end = Math.max(end, session.end); }
  }
  if (extract.sleepStats) {
    notePoint(parseTimestampMs(extract.sleepStats.timestamp));
    notePoint(parseTimestampMs(extract.sleepStats.fall_asleep_time));
    notePoint(parseTimestampMs(extract.sleepStats.wakeup_time));
  }
  return {
    maxTs,
    end,
    minTs,
    maxEnd,
    observedMaxHeartRate: extract.observedMaxHeartRate,
    hasNight,
    restingDate: extract.date ?? null,
    resting: extract.resting,
    sleepStats: extract.sleepStats ?? null,
  };
}

// 全历史的标量档案：walk 的终点 end（各类最后读数与最后一夜的最大值）、观测到的最大心率、
// 有没有一夜夜睡、每类样本的全史最大时间戳。按 (filePath, stat 指纹, sleepParamsKey) 缓存每文件
// 标量摘要，常驻只有几十 KB/年，避免第一遍全史重复 I/O 与 JSON.parse。
function scanBodyBatteryHistory(dataDir, sleepParams = readSleepParams(), prelisted = null) {
  const { entries } = prelisted ?? listDayFiles(dataDir);
  const sleepParamsKey = JSON.stringify(sleepParams);
  const files = [];
  const keptEntries = [];
  const summaries = [];
  const maxTs = {
    heartRate: 0,
    workoutHeartRate: 0,
    heartRateCoverage: 0,
    stress: 0,
    hrv: 0,
    steps: 0,
    activeCalories: 0,
    workoutSpans: 0,
    sleeps: 0,
  };
  let end = 0; let observedMaxHeartRate = 0; let hasNight = false;
  for (const entry of entries) {
    const resolvedPath = path.resolve(entry.filePath);
    const cached = bodyBatteryScanCache.get(resolvedPath);
    let summary;
    if (cached && cached.fingerprint === entry.fingerprint && cached.sleepParamsKey === sleepParamsKey) {
      touchLru(bodyBatteryScanCache, resolvedPath, cached, MAX_SCAN_CACHE_ENTRIES);
      summary = cached.summary;
    } else {
      let record;
      try {
        record = readDayRecordStrict(entry.filePath);
      } catch (error) {
        bodyBatteryScanCache.delete(resolvedPath);
        throw error;
      }
      if (!record) continue;
      summary = summarizeDayExtract(extractBodyBatterySamples(record, sleepParams));
      touchLru(bodyBatteryScanCache, resolvedPath, { fingerprint: entry.fingerprint, sleepParamsKey, summary }, MAX_SCAN_CACHE_ENTRIES);
    }
    files.push(entry.name);
    keptEntries.push(entry);
    summaries.push(summary);
    observedMaxHeartRate = Math.max(observedMaxHeartRate, summary.observedMaxHeartRate);
    maxTs.heartRate = Math.max(maxTs.heartRate, summary.maxTs.heartRate);
    maxTs.workoutHeartRate = Math.max(maxTs.workoutHeartRate, summary.maxTs.workoutHeartRate);
    maxTs.heartRateCoverage = Math.max(maxTs.heartRateCoverage, summary.maxTs.heartRateCoverage);
    maxTs.stress = Math.max(maxTs.stress, summary.maxTs.stress);
    maxTs.hrv = Math.max(maxTs.hrv, summary.maxTs.hrv);
    maxTs.steps = Math.max(maxTs.steps, summary.maxTs.steps);
    maxTs.activeCalories = Math.max(maxTs.activeCalories, summary.maxTs.activeCalories);
    maxTs.workoutSpans = Math.max(maxTs.workoutSpans, summary.maxTs.workoutSpans);
    maxTs.sleeps = Math.max(maxTs.sleeps, summary.maxTs.sleeps);
    end = Math.max(end, summary.end);
    if (summary.hasNight) hasNight = true;
  }
  return { files, entries: keptEntries, summaries, end: Math.max(end, maxTs.heartRate, maxTs.workoutHeartRate, maxTs.stress), observedMaxHeartRate, hasNight, maxTs };
}

// 逐日拉取的 walk 输入。缓冲里只留游标未消费的尾部，驻留是单日量级、与历史年限无关。
// 拉取时机（pump）有两条，都不假设日文件内部的样本按时间有序——每次拉取把缓冲与新增一并重排：
// - resting 完整性：不晚于当前当地日的文件必须全部在手（restingDates 才能像全量路径一样只向前
//   扫描），夜里的静息心率按醒来日取，拉到醒来日的文件为止。
// - 某类缓冲空了而该类样本的全史最大时间戳还在未来：下一批样本只可能在未拉取的文件里，不拉就
//   会错过 next 在切分边界上的收窄；最大时间戳被 t 越过之后，这一类永远不会再饿。
function bodyBatteryFeed(dataDir, bounds, fromDate, sleepParams = readSleepParams(), resume = null) {
  const files = bounds.files; const maxTs = bounds.maxTs;
  let fileIndex = 0;
  const heartRate = []; const workoutHeartRate = []; const heartRateCoverage = [];
  const stress = []; const hrv = []; const steps = []; const activeCalories = [];
  const workoutSpans = []; const sleeps = [];
  const restingByDate = new Map(); const restingDates = [];
  const sleepStatsByDate = new Map();
  const byTime = (a, b) => a[0] - b[0];
  const byStart = (a, b) => a.start - b.start;
  const minMs = resume ? resume.checkpointMs : null;
  const recordResting = (date, value) => {
    if (value === null || date == null) return;
    if (!restingByDate.has(date)) restingDates.push(date);
    restingByDate.set(date, value);
  };
  const mergeFile = (name) => {
    const record = readDayRecordStrict(path.join(dataDir, name));
    if (!record) return;
    const extract = extractBodyBatterySamples(record, sleepParams);
    if (minMs === null) {
      heartRate.push(...extract.heartRate);
    } else {
      for (const pair of extract.heartRate) if (pair[0] >= minMs) heartRate.push(pair);
    }
    heartRate.sort(byTime);
    // 恢复心率按时间戳去重、后到的文件为准——与旧的全史 Map 同一条语义。
    const deduped = new Map(workoutHeartRate.map((pair) => [pair[0], pair]));
    for (const pair of extract.workoutHeartRate) {
      if (minMs === null || pair[0] >= minMs) deduped.set(pair[0], pair);
    }
    workoutHeartRate.length = 0; workoutHeartRate.push(...deduped.values()); workoutHeartRate.sort(byTime);
    // HRV 同毫秒去重、后到的文件为准。
    const dedupedHrv = new Map(hrv.map((pair) => [pair[0], pair]));
    for (const pair of extract.hrv) {
      if (minMs === null || pair[0] >= minMs) dedupedHrv.set(pair[0], pair);
    }
    hrv.length = 0; hrv.push(...dedupedHrv.values()); hrv.sort(byTime);
    if (minMs === null) {
      heartRateCoverage.push(...extract.heartRateCoverage);
      stress.push(...extract.stress);
      steps.push(...extract.steps);
      activeCalories.push(...extract.activeCalories);
      workoutSpans.push(...extract.workoutSpans);
      sleeps.push(...extract.sleeps);
    } else {
      for (const interval of extract.heartRateCoverage) if (interval.end > minMs) heartRateCoverage.push(interval);
      for (const pair of extract.stress) if (pair[0] >= minMs) stress.push(pair);
      for (const pair of extract.steps) if (pair[0] >= minMs) steps.push(pair);
      for (const pair of extract.activeCalories) if (pair[0] >= minMs) activeCalories.push(pair);
      for (const span of extract.workoutSpans) if (span.end > minMs) workoutSpans.push(span);
      for (const session of extract.sleeps) if (session.end > minMs) sleeps.push(session);
    }
    heartRateCoverage.sort(byStart);
    stress.sort(byTime);
    steps.sort(byTime);
    activeCalories.sort(byTime);
    const mergedWorkoutSpans = mergeSpans(workoutSpans);
    workoutSpans.length = 0; workoutSpans.push(...mergedWorkoutSpans);
    sleeps.sort(byStart);
    if (extract.resting !== null) { recordResting(extract.date, extract.resting); restingDates.sort(); }
    if (extract.sleepStats) sleepStatsByDate.set(extract.date ?? name.slice(0, 10), extract.sleepStats);
  };
  if (resume) {
    // 从午夜检查点续算：检查点之前的文件只借用标量缓存里的静息心率与睡眠报告；仅当某历史文件含有跨过
    // 检查点午夜的样本/区间（maxEnd >= checkpointMs）时，才按需补读该文件并滤出未消费部分。
    while (fileIndex < files.length && files[fileIndex].slice(0, 10) < resume.checkpointDate) {
      const summary = bounds.summaries[fileIndex];
      if (summary.resting !== null) recordResting(summary.restingDate, summary.resting);
      if (summary.sleepStats) sleepStatsByDate.set(summary.restingDate ?? files[fileIndex].slice(0, 10), summary.sleepStats);
      if (summary.maxEnd >= resume.checkpointMs) mergeFile(files[fileIndex]);
      fileIndex += 1;
    }
    restingDates.sort();
  }
  // 拉到的样本立即并入缓冲整体重排，不能攒批：饿判读的是缓冲本身，批量合并会让饿循环在
  // 同一轮把剩余文件全部拉完，缓冲退化成整段历史。
  const pullFile = () => {
    const name = files[fileIndex++];
    if (fileIndex >= files.length) pump.exhausted = true;
    mergeFile(name);
  };
  const starved = (t, cursors = null, inclusive = false) => {
    const pendingPoint = (maxVal) => (inclusive ? maxVal >= t : maxVal > t);
    return (heartRate.length <= (cursors?.heartRate || 0) && pendingPoint(maxTs.heartRate))
      || (workoutHeartRate.length <= (cursors?.workoutHeartRate || 0) && pendingPoint(maxTs.workoutHeartRate))
      || (heartRateCoverage.length <= (cursors?.heartRateCoverage || 0) && maxTs.heartRateCoverage >= t)
      || (stress.length <= (cursors?.stress || 0) && pendingPoint(maxTs.stress))
      || (hrv.length <= (cursors?.hrv || 0) && pendingPoint(maxTs.hrv))
      || (steps.length <= (cursors?.steps || 0) && pendingPoint(maxTs.steps))
      || (activeCalories.length <= (cursors?.activeCalories || 0) && pendingPoint(maxTs.activeCalories))
      || (workoutSpans.length <= (cursors?.workoutSpans || 0) && maxTs.workoutSpans >= t)
      || (sleeps.length <= (cursors?.sleeps || 0) && maxTs.sleeps >= t);
  };
  const pump = (context) => {
    if (fileIndex >= files.length) {
      pump.exhausted = true;
      return null;
    }
    const cursors = context.cursors ?? {
      heartRate: 0,
      workoutHeartRate: 0,
      heartRateCoverage: 0,
      stress: 0,
      hrv: 0,
      steps: 0,
      activeCalories: 0,
      workoutSpans: 0,
      sleeps: 0,
    };
    const inclusive = Boolean(context.inclusive);
    let through = null;
    if (context.first) {
      if (sleeps.some((session) => !session.nap)) return null;
    } else {
      through = context.wakingDate && context.wakingDate > context.date ? context.wakingDate : context.date;
      if (files[fileIndex].slice(0, 10) > through && !starved(context.t, cursors, inclusive)) return null;
    }
    // 仅在真正要 pullFile 重排缓冲前，才按游标丢弃已消费的前缀；丢弃数由调用方回退游标，
    // 「游标指向未消费头部」的语义保持不变，此后每次 pullFile 都直接并进未消费尾部。
    if (cursors.heartRate > 0) heartRate.splice(0, cursors.heartRate);
    if (cursors.workoutHeartRate > 0) workoutHeartRate.splice(0, cursors.workoutHeartRate);
    if (cursors.heartRateCoverage > 0) heartRateCoverage.splice(0, cursors.heartRateCoverage);
    if (cursors.stress > 0) stress.splice(0, cursors.stress);
    if (cursors.hrv > 0) hrv.splice(0, cursors.hrv);
    if (cursors.steps > 0) steps.splice(0, cursors.steps);
    if (cursors.activeCalories > 0) activeCalories.splice(0, cursors.activeCalories);
    if (cursors.workoutSpans > 0) workoutSpans.splice(0, cursors.workoutSpans);
    if (cursors.sleeps > 0) sleeps.splice(0, cursors.sleeps);
    if (context.first) {
      // 起点是第一个非小睡会话，把它拉到手为止；扁平 inputs（测试直接构造）没有这一步。
      while (fileIndex < files.length && !sleeps.some((session) => !session.nap)) pullFile();
    } else {
      while (fileIndex < files.length && files[fileIndex].slice(0, 10) <= through) pullFile();
      while (fileIndex < files.length && starved(context.t, null, inclusive)) pullFile();
    }
    return cursors;
  };
  pump.exhausted = fileIndex >= files.length;
  return {
    heartRate,
    workoutHeartRate,
    heartRateCoverage,
    stress,
    hrv,
    steps,
    activeCalories,
    workoutSpans,
    sleeps,
    restingByDate,
    restingDates,
    sleepStatsByDate,
    bounds,
    fromDate,
    pump,
  };
}

const DEFAULT_STEP_BUCKET_MS = 300000;
const DEFAULT_CAL_BUCKET_MS = 60000;
const HRV_WINDOW_MS = 90 * MINUTE_MS;
const FATIGUE_TIER1_MS = 45 * MINUTE_MS;
const FATIGUE_TIER2_MS = 90 * MINUTE_MS;
const HIGH_INTENSITY_RESERVE = 0.45;
const ZONE3_RESERVE = 0.60;
const DEBT_HIGH_INTENSITY_MS = 15 * MINUTE_MS;
const STILL_KCAL_CEIL = 0.3;
const STILL_AM_START_HOUR = 8;
const STILL_PM_START_HOUR = 14;
const STILL_PM_END_HOUR = 23;
const MIN_NIGHT_HRV_SAMPLES = 3;
const MIN_NIGHT_HR_SAMPLES = 5;
const MIN_DAY_STRESS_SAMPLES = 6;
const MIN_DAY_HR_SAMPLES = 4;
const MIN_DAY_HRV_SAMPLES = 2;
const MAX_RECORDED_NIGHT_DATES = 7;

function cloneNightlyFactors(nf) {
  if (!nf) return null;
  return {
    ...nf,
    obs: nf.obs ? { ...nf.obs } : null,
    raw: nf.raw ? { ...nf.raw } : null,
  };
}

function normalizeBucketSample(entry, defaultBucketMs) {
  if (!entry) return null;
  const bucketMs = Number.isFinite(entry[2]) && entry[2] > 0 ? entry[2] : defaultBucketMs;
  return [entry[0], entry[1], bucketMs];
}

function isAwakeOnlySession(session) {
  return Array.isArray(session?.stages)
    && session.stages.length > 0
    && session.stages.every((st) => st[2] === "awake_min");
}

function sleepStatsMatchChain(stats, chain) {
  if (!stats || !Array.isArray(chain) || chain.length === 0) return false;
  const statsStart = parseTimestampMs(stats.fall_asleep_time);
  const statsEnd = parseTimestampMs(stats.wakeup_time || stats.rising_time || stats.timestamp);
  if (Number.isFinite(statsStart) && Number.isFinite(statsEnd) && statsEnd > statsStart) {
    return chain.some((s) => statsStart < s.end && s.start < statsEnd);
  }
  return true;
}

function formatNightlyFactor(nf, provisional) {
  const raw = nf.raw ?? {};
  const round1OrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? round1(value) : null);
  const round3OrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? round3(value) : null);
  return {
    date: nf.wakingDate,
    multiplier: round3(nf.m_night),
    factors: {
      hrv: round3(nf.m_hrv),
      heart_rate: round3(nf.m_hr),
      breath_rate: round3(nf.m_breath),
      quality: round3(nf.m_quality),
    },
    observations: {
      hrv_ms: round1OrNull(raw.nightHrv),
      heart_rate_bpm: round1OrNull(raw.nightHr),
      breath_rate_brpm: round1OrNull(raw.avgBreath),
      asleep_minutes: round1OrNull(raw.asleepMin),
      efficiency: round3OrNull(raw.efficiency),
      restorative_share: round3OrNull(raw.restorativeShare),
    },
    parasympathetic_saturation_guard: Boolean(nf.parasympathetic_saturation_guard),
    provisional: Boolean(provisional),
  };
}

// 从第一晚入睡积分到最后一条数据，始终计算 [t, next) 的实际时长。
// 状态点表示已经积分到该时刻；切分点只有数据驱动的边界（新读数、读数过期、覆盖区间、
// 睡眠阶段、离腕判定、冷却期/疲劳阈值、曲线点、当地午夜与当地 14:00），每段按解析解积分，
// 不按整分钟切分。缺必需基线时整段算不出来，返回 `{ uncomputable: { reason, date } }`，不抛异常。
function walkBodyBattery(inputs, params) {
  const p = normalizeBodyBatteryParams(params);
  const {
    heartRate,
    workoutHeartRate = [],
    heartRateCoverage = [],
    stress,
    hrv = [],
    steps = [],
    activeCalories = [],
    workoutSpans = [],
    restingByDate,
    sleeps,
    sleepStatsByDate = new Map(),
    weightKg = null,
  } = inputs;
  const pump = inputs.pump;
  const checkpoint = inputs.checkpoint ?? null;
  const onCheckpoint = inputs.onCheckpoint ?? null;
  // 逐日拉取时先喂到第一个非小睡会话，起点才定得下来；从午夜检查点续算或直接构造的 inputs 跳过此步。
  if (!checkpoint) pump?.({ first: true });
  const restingDates = pump ? inputs.restingDates : [...restingByDate.keys()].sort();
  // 小睡不是一夜：负荷曲线不从它起算，也不由它收尾。
  const nights = pump && checkpoint ? null : sleeps.filter((session) => !session.nap);
  const start = checkpoint ? inputs.start : nights[0].start;
  // 直接构造的 inputs 在这里算终点；逐日拉取时终点是拉取前的全史扫描给出的标量——最后一段
  // 区间必须精确落在终点上，而「最后一条读数在哪」只有看完全部文件才知道。
  const end = pump ? inputs.bounds.end : Math.max(
    heartRate.at(-1)?.[0] ?? 0,
    workoutHeartRate.at(-1)?.[0] ?? 0,
    stress.at(-1)?.[0] ?? 0,
    ...(nights ?? []).map((session) => session.end),
    heartRateCoverage.reduce((latest, interval) => Math.max(latest, interval.end), 0),
  );
  const curveMs = p.curve_interval_minutes * MINUTE_MS;
  // 展示窗口之外的点只算不存：积分链照走，curve/events/days 不攒窗口外的历史。
  const fromDate = inputs.fromDate ?? null;
  const fromMs = fromDate === null ? -Infinity : localDateStart(fromDate, formatLocalDate);
  let level = checkpoint ? checkpoint.level : p.initial_level;
  let hrIndex = 0;
  let workoutIndex = 0;
  let coverageIndex = 0;
  let stressIndex = 0;
  let hrvIndex = 0;
  let stepIndex = 0;
  let calIndex = 0;
  let workoutSpanIndex = 0;
  let sleepIndex = 0;
  let restingIndex = -1;

  let lastHr = checkpoint?.lastHr ? [checkpoint.lastHr[0], checkpoint.lastHr[1]] : null;
  let lastWorkoutHr = checkpoint?.lastWorkoutHr ? [checkpoint.lastWorkoutHr[0], checkpoint.lastWorkoutHr[1]] : null;
  let lastStress = checkpoint?.lastStress ? [checkpoint.lastStress[0], checkpoint.lastStress[1]] : null;
  let lastStep = normalizeBucketSample(checkpoint?.lastStep, DEFAULT_STEP_BUCKET_MS);
  let lastCal = normalizeBucketSample(checkpoint?.lastCal, DEFAULT_CAL_BUCKET_MS);
  let silentSince = checkpoint ? checkpoint.silentSince : null;
  let intervalEstimated = checkpoint ? checkpoint.intervalEstimated : false;

  const estimation = checkpoint ? { ...checkpoint.estimation } : { minutes: 0, charged: 0, drained: 0 };
  const contributions = checkpoint
    ? Object.fromEntries(Object.entries(checkpoint.contributions).map(([k, v]) => [k, { ...v }]))
    : {};
  const open = checkpoint
    ? Object.fromEntries(Object.entries(checkpoint.open).map(([k, v]) => [k, v ? { ...v } : null]))
    : {};

  // 28 天严格因果滚动历史、跨午夜续睡链锁定快照、HRV 90 分钟滑窗、活动/冷却与小睡状态。
  const hist = {
    nights: Array.isArray(checkpoint?.hist?.nights) ? checkpoint.hist.nights.map((entry) => ({ ...entry })) : [],
    days: Array.isArray(checkpoint?.hist?.days) ? checkpoint.hist.days.map((entry) => ({ ...entry })) : [],
  };
  const recordedNightDates = new Set(Array.isArray(checkpoint?.recordedNightDates) ? checkpoint.recordedNightDates : []);
  let activeNightFactors = cloneNightlyFactors(checkpoint?.activeNightFactors ?? null);
  const recentHrvs = Array.isArray(checkpoint?.recentHrvs)
    ? checkpoint.recentHrvs.map((entry) => [entry[0], entry[1]])
    : [];
  let activeRunMs = checkpoint?.activeRunMs ?? 0;
  let activeHighIntensityMs = checkpoint?.activeHighIntensityMs ?? 0;
  let activeHadHighIntensity = Boolean(checkpoint?.activeHadHighIntensity);
  let activeInWorkout = Boolean(checkpoint?.activeInWorkout);
  let cooldownUntil = checkpoint?.cooldownUntil ?? 0;
  let currentNapStart = checkpoint?.currentNapStart ?? null;
  let napCharged = checkpoint?.napCharged ?? 0;
  // 午夜检查点在结算并清空 dayAcc 之后写出，因此恢复时 dayAcc 恒为空对象。
  let dayAcc = { hrAm: [], hrPm: [], stresses: [], hrvs: [] };

  // 当地日期只在当地午夜推进；`midnightMs` 同时是一个切分点，[t, next) 因此不会跨午夜，
  // 一段区间里的充放电始终记在同一天。
  let date = checkpoint ? checkpoint.date : formatLocalDate(new Date(start));
  let dayStartMs = localDateStart(date, formatLocalDate);
  let midnightMs = localDateStart(addDays(date, 1), formatLocalDate);
  let fourteenMs = findLocalHourBoundaryMs(dayStartMs, midnightMs, STILL_PM_START_HOUR);
  let pendingMidnightCurvePoint = null;

  const curve = checkpoint
    ? (checkpoint.midnightCurvePoint && checkpoint.t >= fromMs ? [{ ...checkpoint.midnightCurvePoint }] : [])
    : (start >= fromMs ? [{ t: start, level, estimated: false, interval_estimated: false }] : []);
  const days = new Map();
  const events = [];
  const nightlyFactorsByDate = new Map();

  const close = (run, endMs, to) => {
    if (run.type === "high_stress" && endMs - run.start < p.high_stress_min_minutes * MINUTE_MS) return;
    if (endMs >= fromMs) {
      events.push({
        type: run.type,
        start: run.start,
        end: endMs,
        change: round1(to - run.from),
        ...(run.reason ? { reason: run.reason } : {}),
      });
    }
  };

  // 拉取一批新文件会重排缓冲：按返回的丢弃数把全部 9 个游标回退，「游标指向未消费头部」的语义保持不变。
  const feed = (context) => {
    if (!pump || pump.exhausted) return false;
    const drops = pump({
      ...context,
      cursors: {
        heartRate: hrIndex,
        workoutHeartRate: workoutIndex,
        heartRateCoverage: coverageIndex,
        stress: stressIndex,
        hrv: hrvIndex,
        steps: stepIndex,
        activeCalories: calIndex,
        workoutSpans: workoutSpanIndex,
        sleeps: sleepIndex,
      },
    });
    if (!drops) return false;
    hrIndex -= drops.heartRate;
    workoutIndex -= drops.workoutHeartRate;
    coverageIndex -= drops.heartRateCoverage;
    stressIndex -= drops.stress;
    hrvIndex -= drops.hrv;
    stepIndex -= drops.steps;
    calIndex -= drops.activeCalories;
    workoutSpanIndex -= drops.workoutSpans;
    sleepIndex -= drops.sleeps;
    return true;
  };

  // 醒来日的本地日期；夜里的静息心率按它取。逐日拉取时抽取已带，直接构造的 inputs 现算。
  const wakingDateOf = (session) => session.wakingDate ?? formatLocalDate(new Date(session.end));

  const settleDayAcc = (prevDate) => {
    const entry = {
      date: prevDate,
      stressP25: dayAcc.stresses.length >= MIN_DAY_STRESS_SAMPLES ? quantile(dayAcc.stresses, 0.25) : null,
      stillAm: dayAcc.hrAm.length >= MIN_DAY_HR_SAMPLES ? median(dayAcc.hrAm) : null,
      stillPm: dayAcc.hrPm.length >= MIN_DAY_HR_SAMPLES ? median(dayAcc.hrPm) : null,
      dayHrv: dayAcc.hrvs.length >= MIN_DAY_HRV_SAMPLES ? median(dayAcc.hrvs) : null,
      rhr: restingByDate.get(prevDate) ?? null,
    };
    hist.days.push(entry);
    if (hist.days.length > p.baseline_window_days) {
      hist.days.splice(0, hist.days.length - p.baseline_window_days);
    }
    dayAcc = { hrAm: [], hrPm: [], stresses: [], hrvs: [] };
  };

  const finalizeActiveNight = (provisional) => {
    if (!activeNightFactors) return;
    const nf = activeNightFactors;
    const alreadyRecorded = Boolean(nf.wakingDate && recordedNightDates.has(nf.wakingDate));
    if (!provisional && nf.wakingDate && !alreadyRecorded) {
      hist.nights.push({ ...nf.obs });
      if (hist.nights.length > p.baseline_window_days) {
        hist.nights.splice(0, hist.nights.length - p.baseline_window_days);
      }
      recordedNightDates.add(nf.wakingDate);
      while (recordedNightDates.size > MAX_RECORDED_NIGHT_DATES) {
        recordedNightDates.delete(recordedNightDates.values().next().value);
      }
    }
    // 同一 wakingDate 已有定稿主夜时，后续同日白天带分期午睡（nap:false, continuationOf:null）
    // 不得覆盖主夜的 nightly_factors 诊断条目。
    if (nf.wakingDate && !alreadyRecorded && (fromDate === null || nf.wakingDate >= fromDate)) {
      nightlyFactorsByDate.set(nf.wakingDate, formatNightlyFactor(nf, provisional));
    }
    activeNightFactors = null;
  };

  // 进入主夜首段睡眠时按 continuationOf 收集同续睡链全部段，并一次预计算整夜观测与生理乘子快照。
  // 此时 hrIndex / hrvIndex 尚未消费 <= t，入睡首拍的样本仍 100% 在缓冲中。
  const lockNightFactors = (night, sleepStartDate) => {
    const wakingDate = wakingDateOf(night);
    const chainId = night.continuationOf ?? night.start;
    const chain = [];
    for (let i = sleepIndex; i < sleeps.length; i += 1) {
      const s = sleeps[i];
      if (!s.nap && wakingDateOf(s) === wakingDate && (s.start === chainId || s.continuationOf === chainId)) {
        chain.push(s);
      }
    }
    if (!chain.includes(night)) chain.push(night);
    chain.sort((a, b) => a.start - b.start);
    const lastMainEnd = chain.at(-1).end;
    const inChain = (ms) => {
      for (const s of chain) {
        if (ms >= s.start && ms <= s.end) return true;
      }
      return false;
    };

    const hrvVals = [];
    for (let i = hrvIndex; i < hrv.length; i += 1) {
      const [ts, val] = hrv[i];
      if (ts > lastMainEnd) break;
      if (val > 0 && inChain(ts)) hrvVals.push(val);
    }
    const hrVals = [];
    for (let i = hrIndex; i < heartRate.length; i += 1) {
      const [ts, bpm] = heartRate[i];
      if (ts > lastMainEnd) break;
      if (bpm > 0 && inChain(ts)) hrVals.push(bpm);
    }

    const candidateStats = !recordedNightDates.has(wakingDate)
      ? (sleepStatsByDate.get(wakingDate) ?? null)
      : null;
    const stats = candidateStats && sleepStatsMatchChain(candidateStats, chain) ? candidateStats : null;
    const mean = (arr) => arr.reduce((sum, v) => sum + v, 0) / arr.length;
    const nightHrv = hrvVals.length >= MIN_NIGHT_HRV_SAMPLES
      ? mean(hrvVals)
      : (posNum(stats?.avg_hrv) ?? null);
    const nightHr = posNum(stats?.avg_heart_rate)
      ?? (hrVals.length >= MIN_NIGHT_HR_SAMPLES ? mean(hrVals) : null);
    const avgBreath = posNum(stats?.avg_breath_rate) ?? null;
    const rhrToday = restingByDate.get(wakingDate) ?? null;
    const base = computeBaselines(hist, p, wakingDate, sleepStartDate);
    activeNightFactors = computeNightlyFactors({
      chain,
      wakingDate,
      nightHrv,
      nightHr,
      avgBreath,
      rhrToday,
      base,
      params: p,
    });
  };

  const resetActiveRun = () => {
    activeRunMs = 0;
    activeHighIntensityMs = 0;
    activeHadHighIntensity = false;
    activeInWorkout = false;
  };

  const isActivityQualified = () => (
    activeInWorkout
    || activeRunMs >= p.activity_void_stress_min_minutes * MINUTE_MS
    || activeHadHighIntensity
  );

  // 退出 activity 时的压力作废滞回与冷却/恢复债结算（见 math-spec §3.3 全路径转移表）。
  const exitActivity = (pathKind, t) => {
    if (pathKind === "sleep") {
      if (activeRunMs > 0) resetActiveRun();
      cooldownUntil = 0;
      return;
    }
    if (activeRunMs <= 0) return;
    const qualified = isActivityQualified();
    if (pathKind === "awake_or_hr_gap") {
      if (qualified) {
        if (lastStress && lastStress[0] < t) lastStress = null;
        const cooldownMin = activeHighIntensityMs >= DEBT_HIGH_INTENSITY_MS
          ? p.post_workout_debt_minutes
          : p.post_workout_cooldown_minutes;
        cooldownUntil = Math.max(cooldownUntil, t + cooldownMin * MINUTE_MS);
      }
    } else if (pathKind === "silent_or_nap") {
      if (qualified && lastStress && lastStress[0] < t) lastStress = null;
    }
    resetActiveRun();
  };

  const buildCheckpointSnapshot = (t, nextDate, midnightCurvePoint) => ({
    t,
    date: nextDate,
    level,
    lastHr: lastHr ? [lastHr[0], lastHr[1]] : null,
    lastWorkoutHr: lastWorkoutHr ? [lastWorkoutHr[0], lastWorkoutHr[1]] : null,
    lastStress: lastStress ? [lastStress[0], lastStress[1]] : null,
    lastStep: lastStep ? [lastStep[0], lastStep[1], lastStep[2]] : null,
    lastCal: lastCal ? [lastCal[0], lastCal[1], lastCal[2]] : null,
    silentSince,
    intervalEstimated,
    estimation: { ...estimation },
    contributions: Object.fromEntries(Object.entries(contributions).map(([k, v]) => [k, { ...v }])),
    open: Object.fromEntries(Object.entries(open).map(([k, v]) => [k, v ? { ...v } : null])),
    hist: {
      nights: hist.nights.map((entry) => ({ ...entry })),
      days: hist.days.map((entry) => ({ ...entry })),
    },
    recordedNightDates: [...recordedNightDates],
    activeNightFactors: cloneNightlyFactors(activeNightFactors),
    recentHrvs: recentHrvs.map((entry) => [entry[0], entry[1]]),
    activeRunMs,
    activeHighIntensityMs,
    activeHadHighIntensity,
    activeInWorkout,
    cooldownUntil,
    currentNapStart,
    napCharged,
    midnightCurvePoint,
  });

  const consumeAt = (nowMs) => {
    while (hrIndex < heartRate.length && heartRate[hrIndex][0] <= nowMs) lastHr = heartRate[hrIndex++];
    while (workoutIndex < workoutHeartRate.length && workoutHeartRate[workoutIndex][0] <= nowMs) {
      lastWorkoutHr = workoutHeartRate[workoutIndex++];
    }
    while (coverageIndex < heartRateCoverage.length && heartRateCoverage[coverageIndex].end <= nowMs) {
      coverageIndex += 1;
    }
    while (stressIndex < stress.length && stress[stressIndex][0] <= nowMs) lastStress = stress[stressIndex++];
    while (hrvIndex < hrv.length && hrv[hrvIndex][0] <= nowMs) {
      const entry = hrv[hrvIndex++];
      if (entry[1] > 0) recentHrvs.push([entry[0], entry[1]]);
    }
    // 严格 >= 90m 淘汰，保证边界处与切分粒度完全无关。
    while (recentHrvs.length > 0 && nowMs - recentHrvs[0][0] >= HRV_WINDOW_MS) recentHrvs.shift();
    while (stepIndex < steps.length && steps[stepIndex][0] <= nowMs) {
      lastStep = normalizeBucketSample(steps[stepIndex++], DEFAULT_STEP_BUCKET_MS);
    }
    while (calIndex < activeCalories.length && activeCalories[calIndex][0] <= nowMs) {
      lastCal = normalizeBucketSample(activeCalories[calIndex++], DEFAULT_CAL_BUCKET_MS);
    }
    while (workoutSpanIndex < workoutSpans.length && workoutSpans[workoutSpanIndex].end <= nowMs) {
      workoutSpanIndex += 1;
    }
    while (restingIndex + 1 < restingDates.length && restingDates[restingIndex + 1] <= date) restingIndex += 1;
  };

  let t = checkpoint ? checkpoint.t : start;
  while (t < end) {
    // Step 1: 当地午夜推进——无条件先结算前日 dayAcc 推入 hist.days，随后写出午夜检查点。
    if (t >= midnightMs) {
      settleDayAcc(date);
      date = formatLocalDate(new Date(t));
      dayStartMs = localDateStart(date, formatLocalDate);
      midnightMs = localDateStart(addDays(date, 1), formatLocalDate);
      fourteenMs = findLocalHourBoundaryMs(dayStartMs, midnightMs, STILL_PM_START_HOUR);
      if (onCheckpoint && t < end) {
        onCheckpoint(date, buildCheckpointSnapshot(t, date, pendingMidnightCurvePoint));
      }
      pendingMidnightCurvePoint = null;
    }

    // Step 2: 若已跨过主夜续睡链最后一段终点，提交 obs 到 hist.nights 并写入 nightly_factors。
    if (activeNightFactors && t >= activeNightFactors.lastMainEnd) {
      finalizeActiveNight(false);
    }

    // Step 3: 拉取不晚于当前当地日的文件（所有样本游标仍指向 >= t，splice 绝不裁掉首拍样本）。
    feed({ t, date, inclusive: true });

    // Step 4: 定位当前睡眠会话；若刚推空 sleeps 且未来文件可能含 start >= t 的睡眠，先补拉再定位。
    while (sleepIndex < sleeps.length && sleeps[sleepIndex].end <= t) sleepIndex += 1;
    if (sleepIndex >= sleeps.length && feed({ t, date, inclusive: true })) {
      while (sleepIndex < sleeps.length && sleeps[sleepIndex].end <= t) sleepIndex += 1;
    }
    const session = sleeps[sleepIndex]?.start <= t ? sleeps[sleepIndex] : null;
    const night = session && !session.nap ? session : null;
    const stage = session === null
      ? null
      : (session.stages.find(([from, to]) => from <= t && t < to) || null);
    const asleep = night !== null && stage?.[2] !== "awake_min";
    const inNap = session !== null
      && Boolean(session.nap)
      && !isAwakeOnlySession(session)
      && stage?.[2] !== "awake_min";

    if (night !== null) {
      feed({ t, date, wakingDate: wakingDateOf(night), inclusive: true });
      const chainId = night.continuationOf ?? night.start;
      if (activeNightFactors && activeNightFactors.chainId !== chainId) {
        finalizeActiveNight(false);
      }
      if (!activeNightFactors) {
        lockNightFactors(night, date);
      }
    }

    // Step 5: 最后推进全部原始样本游标消费 <= t 读数，并在任意缓冲消费空后按需补拉下一日文件，
    // 确保首尾相接的跨文件区间与后续 next 切分点绝不遗漏边界。
    for (;;) {
      consumeAt(t);
      if (!feed({ t, date })) break;
      while (sleepIndex < sleeps.length && sleeps[sleepIndex].end <= t) sleepIndex += 1;
    }
    const coverage = heartRateCoverage[coverageIndex]?.start <= t ? heartRateCoverage[coverageIndex] : null;
    const activeWorkoutSpan = workoutSpans[workoutSpanIndex]?.start <= t ? workoutSpans[workoutSpanIndex] : null;
    const inWorkout = activeWorkoutSpan !== null;

    // 独立白天小睡会话跟踪（离开小睡或切换至新小睡时重置单次封顶累计）。
    if (!session || !session.nap) {
      currentNapStart = null;
      napCharged = 0;
    } else if (session.start !== currentNapStart) {
      currentNapStart = session.start;
      napCharged = 0;
    }

    const workoutExpires = lastWorkoutHr === null ? t : lastWorkoutHr[0] + p.workout_heart_rate_hold_seconds * 1000;
    const workoutFresh = t < workoutExpires;
    const ordinaryExpires = lastHr === null ? t : lastHr[0] + p.unworn_after_minutes * MINUTE_MS;
    const ordinaryFresh = lastHr !== null && t < ordinaryExpires
      && (lastWorkoutHr === null || lastHr[0] > lastWorkoutHr[0]);
    const selectedHr = workoutFresh ? lastWorkoutHr : ordinaryFresh ? lastHr : null;
    const hrFresh = selectedHr !== null;
    const hrExpires = workoutFresh ? workoutExpires : ordinaryExpires;

    const stressExpires = lastStress === null ? t : lastStress[0] + p.stress_hold_minutes * MINUTE_MS;
    let stressFresh = lastStress !== null && t < stressExpires;

    const lastHrvEntry = recentHrvs.length > 0 ? recentHrvs[recentHrvs.length - 1] : null;
    const hrvExpires = lastHrvEntry === null ? t : lastHrvEntry[0] + p.hrv_hold_minutes * MINUTE_MS;
    const hrvFresh = lastHrvEntry !== null && t < hrvExpires;

    const stepExpires = lastStep === null ? t : lastStep[0] + p.unworn_after_minutes * MINUTE_MS;
    const stepFresh = lastStep !== null && t < stepExpires;
    const stepBucketEnd = lastStep === null ? t : lastStep[0] + lastStep[2];
    const stepBucketFresh = lastStep !== null && t < stepBucketEnd;
    const calBucketEnd = lastCal === null ? t : lastCal[0] + lastCal[2];
    const calBucketFresh = lastCal !== null && t < calBucketEnd;

    // 静默与离腕/断联判定：无心率、无步数活跃窗、且无有效卡路里桶。
    const silent = !hrFresh && !stepFresh && !calBucketFresh;
    if (silent) {
      if (silentSince === null) silentSince = t;
    } else {
      silentSince = null;
    }
    const silentMin = silentSince === null ? 0 : (t - silentSince) / MINUTE_MS;
    const syncGap = silentSince !== null && silentMin >= p.unworn_max_minutes && coverage?.status !== "missing";
    const unwornExtended = silentSince !== null && silentMin >= p.unworn_max_minutes && coverage?.status === "missing";
    const unworn = silentSince !== null && silentMin >= p.unworn_min_minutes && coverage?.status !== "observed";

    // 两级活动能量速率：优先分钟级 active_calories，其次旧日文件步频回退（Moore 2021 Table 2 + weightKg）。
    let kcalPerMin = 0;
    if (calBucketFresh) {
      kcalPerMin = (lastCal[1] * MINUTE_MS) / lastCal[2];
    } else if (stepBucketFresh && weightKg !== null && weightKg > 0) {
      kcalPerMin = stepCadenceKcalPerMin(lastStep[1], lastStep[2] / 1000, weightKg);
    }

    const dayBase = computeBaselines(hist, p, null, date);
    let state;
    let chargeRate = 0;
    let drainRate = 0;
    let gapReason = null;
    let isEstimated = false;
    let currentReserve = 0;

    // 9 级状态优先级判定（严格按 math-spec §5.1 与 §3.3 全路径退出转移表）。
    if (syncGap) {
      exitActivity("silent_or_nap", t);
      gapReason = "sync_gap";
      state = gapReason;
      drainRate = p.low_intensity_drain_per_minute;
      isEstimated = true;
    } else if (unwornExtended) {
      exitActivity("silent_or_nap", t);
      state = "unworn_extended";
      drainRate = p.extended_unworn_drain_per_minute;
      isEstimated = true;
    } else if (unworn) {
      exitActivity("silent_or_nap", t);
      state = "unworn";
    } else if (asleep) {
      exitActivity("sleep", t);
      // 保留 V1 降级语义：主夜睡眠内若有心率样本但缺醒来日静息心率或最大心率非法，仍报 uncomputable。
      if (hrFresh) {
        const wakingDate = wakingDateOf(night);
        const resting = restingByDate.get(wakingDate);
        if (resting === undefined) {
          return { uncomputable: { reason: "missing_resting_heart_rate", date: wakingDate } };
        }
        if (!(p.max_heart_rate > resting)) {
          return { uncomputable: { reason: "invalid_heart_rate_range", date: wakingDate } };
        }
      }
      state = "sleep_recovery";
      const stageKey = stage?.[2] ?? null;
      const mStage = sleepChargeMultiplier(stageKey, p);
      const sleepHrBase = activeNightFactors?.sleepHrBaseline ?? null;
      const mRestless = (
        stageKey === "light_min"
        && hrFresh
        && sleepHrBase !== null
        && selectedHr[1] > sleepHrBase + p.restless_light_sleep_hr_delta
      ) ? p.restless_light_sleep_multiplier : 1.0;
      const mNight = activeNightFactors?.m_night ?? 1.0;
      chargeRate = p.sleep_charge_per_minute * mStage * mRestless * mNight;
      drainRate = 0;
    } else if (inNap) {
      exitActivity("silent_or_nap", t);
      state = "nap_recovery";
      chargeRate = p.sleep_charge_per_minute * p.nap_charge_multiplier;
      drainRate = 0;
    } else if (!hrFresh && inWorkout) {
      state = "activity";
      drainRate = computeActivityDrain({
        reserve: 0,
        kcalPerMin,
        activeRunMs,
        params: p,
      });
      isEstimated = true;
    } else if (!hrFresh) {
      exitActivity("awake_or_hr_gap", t);
      gapReason = coverage?.status === "missing" ? "heart_rate_missing" : "heart_rate_unavailable";
      state = gapReason;
      drainRate = p.low_intensity_drain_per_minute;
      isEstimated = true;
    } else {
      const restingDate = night ? wakingDateOf(night) : restingDates[restingIndex];
      const resting = restingByDate.get(restingDate);
      if (resting === undefined) {
        return { uncomputable: { reason: "missing_resting_heart_rate", date: night ? wakingDateOf(night) : date } };
      }
      if (!(p.max_heart_rate > resting)) {
        return { uncomputable: { reason: "invalid_heart_rate_range", date: night ? wakingDateOf(night) : date } };
      }
      currentReserve = Math.min(1, Math.max(0, (selectedHr[1] - resting) / (p.max_heart_rate - resting)));
      const isActivity = currentReserve > p.activity_reserve_threshold
        || kcalPerMin >= p.activity_kcal_threshold_per_minute
        || inWorkout;
      if (isActivity) {
        state = "activity";
        drainRate = computeActivityDrain({
          reserve: currentReserve,
          kcalPerMin,
          activeRunMs,
          params: p,
        });
      } else {
        exitActivity("awake_or_hr_gap", t);
        // 退出活动可能按滞回规则作废了 lastStress，须同步刷新 stressFresh。
        stressFresh = lastStress !== null && t < stressExpires;
        if (t < cooldownUntil) {
          state = "post_workout_recovery";
          drainRate = p.post_workout_drain_per_minute;
        } else {
          const threshold = resolveStressThreshold(dayBase, p);
          const localHour = Number(LOCAL_HOUR_FORMAT.format(new Date(t)));
          if (stressFresh) {
            const rates = stressChargeDrainRates(lastStress[1], threshold, p);
            chargeRate = rates.chargeRate;
            drainRate = rates.drainRate;
            state = isWakeRestState(level, chargeRate, drainRate, p) ? "rest_recovery" : "stress";
          } else {
            const inferred = inferStressScore({
              hr: selectedHr[1],
              hour: localHour,
              base: dayBase,
              resting,
              threshold,
              recentHrvs,
              hrvFresh,
              params: p,
            });
            if (inferred !== null) {
              const rates = stressChargeDrainRates(inferred.score, threshold, p);
              chargeRate = rates.chargeRate;
              drainRate = rates.drainRate;
              state = isWakeRestState(level, chargeRate, drainRate, p)
                ? "inferred_rest_recovery"
                : "inferred_stress";
              isEstimated = true;
            } else {
              gapReason = "stress_unavailable";
              state = gapReason;
              drainRate = p.low_intensity_drain_per_minute;
              isEstimated = true;
            }
          }
        }
      }
    }

    // 任意分支调用 exitActivity 都可能作废 lastStress，统一同步 stressFresh，避免后续解引用或误留过期切分点。
    stressFresh = lastStress !== null && t < stressExpires;

    // 单日清醒静止观测采集（§1.3 单次入桶铁律：仅在原始读数真实到达的精确拍 ts === t 写入）。
    if (
      !asleep
      && !inNap
      && state !== "activity"
      && t >= cooldownUntil
      && kcalPerMin < STILL_KCAL_CEIL
      && !stepBucketFresh
    ) {
      if (hrFresh && selectedHr[0] === t) {
        const localHour = Number(LOCAL_HOUR_FORMAT.format(new Date(t)));
        if (localHour >= STILL_AM_START_HOUR && localHour < STILL_PM_START_HOUR) {
          dayAcc.hrAm.push(selectedHr[1]);
        } else if (localHour >= STILL_PM_START_HOUR && localHour < STILL_PM_END_HOUR) {
          dayAcc.hrPm.push(selectedHr[1]);
        }
      }
      if (stressFresh && lastStress[0] === t) {
        dayAcc.stresses.push(lastStress[1]);
      }
      if (lastHrvEntry !== null && lastHrvEntry[0] === t) {
        dayAcc.hrvs.push(lastHrvEntry[1]);
      }
    }

    // 事件集合保持五类向后兼容；high_stress 严格限定仅由原生清醒 stress 触发。
    const flags = {
      sleep: night !== null,
      activity: state === "activity",
      unworn: state === "unworn" || state === "unworn_extended",
      data_gap: gapReason !== null,
      high_stress: state === "stress" && stressFresh && lastStress[1] >= p.high_stress_level,
    };
    for (const type of BODY_BATTERY_EVENTS) {
      const reason = type === "data_gap" ? gapReason : null;
      if (open[type] && (!flags[type] || open[type].reason !== reason)) {
        close(open[type], t, level);
        open[type] = null;
      }
      if (flags[type] && !open[type]) {
        open[type] = { type, reason, start: t, from: level };
      }
    }

    // 完整 next 事件切分点（严格对照 math-spec §5.3.2 全部 4 大类，保证 100% 网格无关）。
    let next = Math.min(end, (Math.floor(t / curveMs) + 1) * curveMs, midnightMs);
    if (fourteenMs !== null && fourteenMs > t) next = Math.min(next, fourteenMs);

    if (hrIndex < heartRate.length) next = Math.min(next, heartRate[hrIndex][0]);
    if (workoutIndex < workoutHeartRate.length) next = Math.min(next, workoutHeartRate[workoutIndex][0]);
    if (stressIndex < stress.length) next = Math.min(next, stress[stressIndex][0]);
    if (hrvIndex < hrv.length) next = Math.min(next, hrv[hrvIndex][0]);
    if (stepIndex < steps.length) next = Math.min(next, steps[stepIndex][0]);
    if (calIndex < activeCalories.length) next = Math.min(next, activeCalories[calIndex][0]);
    if (coverage) next = Math.min(next, coverage.end);
    else if (coverageIndex < heartRateCoverage.length) next = Math.min(next, heartRateCoverage[coverageIndex].start);
    if (activeWorkoutSpan) next = Math.min(next, activeWorkoutSpan.end);
    else if (workoutSpanIndex < workoutSpans.length) next = Math.min(next, workoutSpans[workoutSpanIndex].start);
    if (session) {
      next = Math.min(next, session.end);
      for (const [from, to] of session.stages) {
        if (from > t) next = Math.min(next, from);
        if (to > t) next = Math.min(next, to);
      }
    } else if (sleepIndex < sleeps.length && sleeps[sleepIndex].start > t) {
      next = Math.min(next, sleeps[sleepIndex].start);
    }

    if (hrFresh && hrExpires > t) next = Math.min(next, hrExpires);
    if (stressFresh && stressExpires > t) next = Math.min(next, stressExpires);
    if (stepFresh && stepExpires > t) next = Math.min(next, stepExpires);
    if (calBucketFresh && calBucketEnd > t) next = Math.min(next, calBucketEnd);
    if (stepBucketFresh && stepBucketEnd > t) next = Math.min(next, stepBucketEnd);
    if (hrvFresh && hrvExpires > t) next = Math.min(next, hrvExpires);
    if (recentHrvs.length > 0) {
      const oldestHrvDropAt = recentHrvs[0][0] + HRV_WINDOW_MS;
      if (oldestHrvDropAt > t) next = Math.min(next, oldestHrvDropAt);
    }

    if (silentSince !== null) {
      const unwornAt = silentSince + p.unworn_min_minutes * MINUTE_MS;
      const extendedOrGapAt = silentSince + p.unworn_max_minutes * MINUTE_MS;
      if (unwornAt > t) next = Math.min(next, unwornAt);
      if (extendedOrGapAt > t) next = Math.min(next, extendedOrGapAt);
    }
    if (cooldownUntil > t) next = Math.min(next, cooldownUntil);
    if (state === "activity") {
      if (activeRunMs < FATIGUE_TIER1_MS) {
        next = Math.min(next, t + (FATIGUE_TIER1_MS - activeRunMs));
      } else if (activeRunMs < FATIGUE_TIER2_MS) {
        next = Math.min(next, t + (FATIGUE_TIER2_MS - activeRunMs));
      }
    }
    if (activeNightFactors && activeNightFactors.lastMainEnd > t) {
      next = Math.min(next, activeNightFactors.lastMainEnd);
    }

    const dtMs = next - t;
    const before = level;
    const minutes = dtMs / MINUTE_MS;
    level = integrateBodyBattery(level, minutes, chargeRate, drainRate, p);
    if (state === "nap_recovery") {
      const remainingCap = Math.max(0, p.nap_max_charge - napCharged);
      level = Math.min(level, before + remainingCap);
      napCharged += Math.max(0, level - before);
    }
    if (state === "activity") {
      activeRunMs += dtMs;
      if (currentReserve >= ZONE3_RESERVE) activeHighIntensityMs += dtMs;
      if (currentReserve >= HIGH_INTENSITY_RESERVE) activeHadHighIntensity = true;
      if (inWorkout) activeInWorkout = true;
    }

    const charged = Math.max(0, level - before);
    const drained = Math.max(0, before - level);
    if (fromDate === null || date >= fromDate) {
      if (!days.has(date)) {
        days.set(date, { date, max: before, min: before, charged: 0, drained: 0, estimated_minutes: 0 });
      }
      const day = days.get(date);
      day.max = Math.max(day.max, level);
      day.min = Math.min(day.min, level);
      day.charged += charged;
      day.drained += drained;
      if (isEstimated) day.estimated_minutes += minutes;
    }
    if (!contributions[state]) contributions[state] = { minutes: 0, charged: 0, drained: 0 };
    contributions[state].minutes += minutes;
    contributions[state].charged += charged;
    contributions[state].drained += drained;
    if (isEstimated) {
      estimation.minutes += minutes;
      estimation.charged += charged;
      estimation.drained += drained;
      intervalEstimated = true;
    }

    if (next % curveMs === 0 || next === end) {
      const point = {
        t: next,
        level,
        estimated: estimation.minutes > 0,
        interval_estimated: intervalEstimated,
      };
      if (next >= fromMs) curve.push(point);
      if (onCheckpoint && next === midnightMs && next < end) {
        pendingMidnightCurvePoint = point;
      }
      intervalEstimated = false;
    }
    t = next;
  }

  // 循环结束收尾：恰好落在当地午夜时结算当日 dayAcc（不触发 onCheckpoint，因为 t === end）。
  if (t >= midnightMs) {
    settleDayAcc(date);
    date = formatLocalDate(new Date(t));
  }
  // 仍存在未落档的主夜时，说明全史数据止步于该主夜终点（或主夜内部），尚无醒后观测越过
  // lastMainEnd，仅作 provisional 诊断输出、不提前定稿入窗。
  if (activeNightFactors) {
    finalizeActiveNight(end <= activeNightFactors.lastMainEnd);
  }
  for (const type of BODY_BATTERY_EVENTS) {
    if (open[type]) close(open[type], end, level);
  }

  const endBaselines = computeBaselines(hist, p);
  const endStressThreshold = resolveStressThreshold(endBaselines, p);
  const nightlyFactors = [...nightlyFactorsByDate.values()].sort((a, b) => a.date.localeCompare(b.date));

  return {
    level,
    start,
    end,
    estimation,
    contributions,
    days: [...days.values()],
    curve,
    events: events.sort((a, b) => a.start - b.start),
    nightlyFactors,
    endBaselines,
    endStressThreshold,
  };
}

function formatBodyBatteryClock(ms) {
  const clock = formatLocalClock(ms);
  return ms % MINUTE_MS === 0 ? clock : `${clock}:${new Date(ms).toISOString().slice(17, 23).replace(/\.000$/, "")}`;
}

function selectBodyBatteryCheckpoint(cpCache, configHash, bounds, fromDate) {
  if (!cpCache || cpCache.configHash !== configHash || !cpCache.checkpoints.size) return null;
  const currMeta = new Map();
  for (let i = 0; i < bounds.files.length; i += 1) {
    const name = bounds.files[i];
    const summary = bounds.summaries[i];
    currMeta.set(name, {
      fingerprint: bounds.entries[i].fingerprint,
      minTs: summary.minTs,
      restingDate: summary.restingDate,
    });
  }
  let dirtyTs = Infinity;
  const noteDirty = (name, prev, curr) => {
    const fileDate = name.slice(0, 10);
    dirtyTs = Math.min(
      dirtyTs,
      prev?.minTs ?? Infinity,
      curr?.minTs ?? Infinity,
      localDateStart(addDays(fileDate, -1), formatLocalDate),
    );
    if (prev?.restingDate && validDate(prev.restingDate)) {
      dirtyTs = Math.min(dirtyTs, localDateStart(addDays(prev.restingDate, -1), formatLocalDate));
    }
    if (curr?.restingDate && validDate(curr.restingDate)) {
      dirtyTs = Math.min(dirtyTs, localDateStart(addDays(curr.restingDate, -1), formatLocalDate));
    }
  };
  for (const [name, curr] of currMeta) {
    const prev = cpCache.fileMeta.get(name);
    if (!prev || prev.fingerprint !== curr.fingerprint) noteDirty(name, prev, curr);
  }
  for (const [name, prev] of cpCache.fileMeta) {
    if (!currMeta.has(name)) noteDirty(name, prev, null);
  }
  const fromMs = localDateStart(fromDate, formatLocalDate);
  const limitMs = Math.min(dirtyTs, fromMs);
  let chosen = null;
  for (const cp of cpCache.checkpoints.values()) {
    if (cp.t <= limitMs && cp.t < bounds.end) chosen = cp;
    else break;
  }
  return chosen ? { checkpoint: chosen, start: cpCache.start, currMeta } : null;
}

function buildCheckpointFileMeta(bounds) {
  const fileMeta = new Map();
  for (let i = 0; i < bounds.files.length; i += 1) {
    fileMeta.set(bounds.files[i], {
      fingerprint: bounds.entries[i].fingerprint,
      minTs: bounds.summaries[i].minTs,
      restingDate: bounds.summaries[i].restingDate,
    });
  }
  return fileMeta;
}

function bodyBattery(dataDir, days, now = new Date()) {
  const rawParams = fs.readFileSync(BODY_BATTERY_PARAMS_PATH, "utf8");
  const rawHeartRate = fs.readFileSync(HEART_RATE_PARAMS_PATH, "utf8");
  const rawTrainingLoad = fs.readFileSync(TRAINING_LOAD_PARAMS_PATH, "utf8");
  const parsedRawParams = JSON.parse(rawParams);
  const parsedHeartRate = JSON.parse(rawHeartRate);
  const parsedTrainingLoad = JSON.parse(rawTrainingLoad);

  const legacyWarnings = detectLegacyBodyBatteryConfig(parsedRawParams);
  if (legacyWarnings && legacyWarnings.length > 0) {
    const legacyKey = hashStrings(rawParams);
    if (warnedLegacyConfigs.has(legacyKey)) {
      warnedLegacyConfigs.delete(legacyKey);
      warnedLegacyConfigs.add(legacyKey);
    } else {
      if (warnedLegacyConfigs.size >= MAX_WARNED_LEGACY_CONFIGS) {
        warnedLegacyConfigs.delete(warnedLegacyConfigs.values().next().value);
      }
      warnedLegacyConfigs.add(legacyKey);
      console.warn(`[body-battery] ${legacyWarnings.join(" ")}`);
    }
  }

  const params = normalizeBodyBatteryParams({
    ...parsedRawParams,
    max_heart_rate: parsedHeartRate.max_heart_rate,
    ...(parsedTrainingLoad.trimp_coefficient_a !== undefined ? { trimp_coefficient_a: parsedTrainingLoad.trimp_coefficient_a } : {}),
    ...(parsedTrainingLoad.trimp_coefficient_b !== undefined ? { trimp_coefficient_b: parsedTrainingLoad.trimp_coefficient_b } : {}),
  });
  const sleepParams = readSleepParams();
  const profile = readProfile(dataDir);
  const rawWeight = nullableNumber(profile?.weight_kg);
  const weightKg = rawWeight !== null && rawWeight > 0 ? rawWeight : null;
  const configHash = hashStrings(
    "bb-v2",
    rawParams,
    rawHeartRate,
    rawTrainingLoad,
    JSON.stringify(sleepParams),
    JSON.stringify(profile),
  );
  const fromDate = addDays(formatLocalDate(now), -(days - 1));
  const resolvedDir = path.resolve(dataDir);

  let listed; let bounds; let walk;
  try {
    listed = listDayFiles(dataDir);
    const resultEntry = bodyBatteryResultCache.get(resolvedDir);
    if (resultEntry && resultEntry.dirSignature === listed.signature && resultEntry.configHash === configHash && resultEntry.results.has(fromDate)) {
      touchLru(bodyBatteryResultCache, resolvedDir, resultEntry, MAX_DIR_CACHE_ENTRIES);
      const cached = resultEntry.results.get(fromDate);
      return cached === null ? null : structuredClone(cached);
    }

    bounds = scanBodyBatteryHistory(dataDir, sleepParams, listed);
    // The walk starts at the first night's sleep; before one is on record there is no battery yet.
    // 记录里只有小睡、一次夜睡都没有的库也属这一类——小睡不是一夜，不从它建曲线。
    if (!bounds.hasNight) {
      const nextEntry = resultEntry && resultEntry.dirSignature === listed.signature && resultEntry.configHash === configHash
        ? resultEntry
        : { dirSignature: listed.signature, configHash, results: new Map() };
      nextEntry.results.set(fromDate, null);
      touchLru(bodyBatteryResultCache, resolvedDir, nextEntry, MAX_DIR_CACHE_ENTRIES);
      return null;
    }

    // 优先从最早变更日之前且不晚于 fromDate 的午夜检查点增量续算；历史补传或配置变动自动回退。
    const cpCache = bodyBatteryCheckpointCache.get(resolvedDir);
    const selected = selectBodyBatteryCheckpoint(cpCache, configHash, bounds, fromDate);
    const recordedCheckpoints = new Map();
    const feed = bodyBatteryFeed(
      dataDir,
      bounds,
      fromDate,
      sleepParams,
      selected ? { checkpointDate: selected.checkpoint.date, checkpointMs: selected.checkpoint.t } : null,
    );
    walk = walkBodyBattery(
      {
        ...feed,
        weightKg,
        ...(selected ? { checkpoint: selected.checkpoint, start: selected.start } : {}),
        onCheckpoint: (cpDate, snapshot) => recordedCheckpoints.set(cpDate, snapshot),
      },
      params,
    );
    if (!walk.uncomputable) {
      const nextCheckpoints = new Map();
      if (selected) {
        for (const [cpDate, cpVal] of cpCache.checkpoints) {
          if (cpDate <= selected.checkpoint.date) nextCheckpoints.set(cpDate, cpVal);
        }
      }
      for (const [cpDate, cpVal] of recordedCheckpoints) nextCheckpoints.set(cpDate, cpVal);
      touchLru(
        bodyBatteryCheckpointCache,
        resolvedDir,
        {
          configHash,
          start: walk.start,
          fileMeta: selected ? selected.currMeta : buildCheckpointFileMeta(bounds),
          checkpoints: nextCheckpoints,
        },
        MAX_DIR_CACHE_ENTRIES,
      );
    }
  } catch (error) {
    return corruptDayDegradation(error);
  }
  // 整段历史算不出来时只有缺什么这一件事可说，没有可以逐日降级的部分——电量是一条连续曲线。
  let answer;
  if (walk.uncomputable) {
    answer = { status: "uncomputable", ...walk.uncomputable };
  } else {
    const rounded = (values) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, round1(value)]));
    const daily = walk.days.map((day) => ({
      date: day.date,
      max: Math.round(day.max),
      min: Math.round(day.min),
      charged: Math.round(day.charged),
      drained: Math.round(day.drained),
      estimated_minutes: round1(day.estimated_minutes),
    }));
    const balanceDiagnostics = {
      window_days: daily.length,
      avg_charged: daily.length ? round1(daily.reduce((sum, day) => sum + day.charged, 0) / daily.length) : null,
      avg_drained: daily.length ? round1(daily.reduce((sum, day) => sum + day.drained, 0) / daily.length) : null,
      avg_net: daily.length ? round1(daily.reduce((sum, day) => sum + (day.charged - day.drained), 0) / daily.length) + 0 : null,
      floor_days: daily.filter((day) => day.min <= params.min_level + 1).length,
      adaptive_stress_threshold: round1(walk.endStressThreshold),
      baselines_ready: {
        night_hrv: walk.endBaselines.lnHrv !== null,
        night_hr: walk.endBaselines.nightHr !== null,
        night_breath: walk.endBaselines.breath !== null,
        rhr: walk.endBaselines.rhr !== null,
        stress_threshold: walk.endBaselines.awakeStressP25 !== null,
        inferred_stress: walk.endBaselines.stillAm !== null || walk.endBaselines.stillPm !== null,
      },
    };
    answer = {
      level: Math.round(walk.level),
      as_of: formatBodyBatteryClock(walk.end),
      initial: { time: formatBodyBatteryClock(walk.start), level: params.initial_level, source: "configured" },
      estimated: walk.estimation.minutes > 0,
      estimation: rounded(walk.estimation),
      contributions: Object.fromEntries(Object.entries(walk.contributions).map(([key, values]) => [key, rounded(values)])),
      max_heart_rate_setting: params.max_heart_rate,
      observed_max_heart_rate: bounds.observedMaxHeartRate,
      daily,
      events: walk.events.map((event) => ({ type: event.type, start: formatBodyBatteryClock(event.start), end: formatBodyBatteryClock(event.end), change: event.change, ...(event.reason ? { reason: event.reason } : {}) })),
      curve: walk.curve.map((point) => ({ time: formatBodyBatteryClock(point.t), level: Math.round(point.level), ...(point.estimated ? { estimated: true } : {}), ...(point.interval_estimated ? { interval_estimated: true } : {}) })),
      nightly_factors: walk.nightlyFactors,
      balance_diagnostics: balanceDiagnostics,
    };
  }
  const existing = bodyBatteryResultCache.get(resolvedDir);
  const nextEntry = existing && existing.dirSignature === listed.signature && existing.configHash === configHash
    ? existing
    : { dirSignature: listed.signature, configHash, results: new Map() };
  nextEntry.results.set(fromDate, answer);
  touchLru(bodyBatteryResultCache, resolvedDir, nextEntry, MAX_DIR_CACHE_ENTRIES);
  return structuredClone(answer);
}

module.exports = {
  DEFAULT_BODY_BATTERY_PARAMS,
  bodyBattery,
  extractBodyBatterySamples,
  integrateBodyBattery,
  walkBodyBattery,
};
