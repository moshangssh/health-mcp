const fs = require("node:fs");
const path = require("node:path");
const { addDays, localDateStart } = require("../training-load");
const {
  MINUTE_MS,
  ROOT_DIR,
  corruptDayDegradation,
  formatLocalClock,
  formatLocalDate,
  hashStrings,
  listDayFiles,
  readDayRecordStrict,
  round1,
  touchLru,
  validDate,
} = require("./common");
const {
  classifySleepSessions,
  readSleepParams,
  sleepStageMetricKey,
} = require("./sleep");

// Body battery: a Garmin-style energy reserve walked minute by minute from the first night on record,
// never reset. Every rate and threshold lives in body-battery.json at the project root and is read on
// each call, so a tuned value applies to the whole history at once.
const BODY_BATTERY_PARAMS_PATH = path.join(ROOT_DIR, "body-battery.json");
// 最大心率只有这一份，身体电量和训练负荷都读它，两个算法不各存一个值。
const HEART_RATE_PARAMS_PATH = path.join(ROOT_DIR, "heart-rate.json");
const BODY_BATTERY_EVENTS = ["sleep", "activity", "unworn", "data_gap", "high_stress"];
const MAX_SCAN_CACHE_ENTRIES = 4096;
const MAX_DIR_CACHE_ENTRIES = 16;

const bodyBatteryScanCache = new Map();
const bodyBatteryResultCache = new Map();
const bodyBatteryCheckpointCache = new Map();

// 单个日文件里 walk 需要的读数，解析即抽扁：二元组/小对象按 walk 的取用形状给出，整棵 JSON
// 树在调用方合并完即可回收。字段与读法是身体电量和训练负荷共同的取数规则，只此一份。
function extractBodyBatterySamples(record, sleepParams = readSleepParams()) {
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
  for (const { session, nap } of classifySleepSessions(record.sleep_sessions || [], sleepParams)) {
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

function summarizeDayExtract(extract) {
  const maxTs = { heartRate: 0, workoutHeartRate: 0, heartRateCoverage: 0, stress: 0, steps: 0, sleeps: 0 };
  let end = 0; let minTs = Infinity; let maxEnd = 0; let hasNight = false;
  const notePoint = (t) => {
    if (!Number.isFinite(t)) return;
    if (t < minTs) minTs = t;
    if (t > maxEnd) maxEnd = t;
  };
  for (const [t] of extract.heartRate) { maxTs.heartRate = Math.max(maxTs.heartRate, t); notePoint(t); }
  for (const [t] of extract.workoutHeartRate) { maxTs.workoutHeartRate = Math.max(maxTs.workoutHeartRate, t); notePoint(t); }
  for (const interval of extract.heartRateCoverage) {
    maxTs.heartRateCoverage = Math.max(maxTs.heartRateCoverage, interval.start);
    end = Math.max(end, interval.end);
    notePoint(interval.start);
    notePoint(interval.end);
  }
  for (const [t] of extract.stress) { maxTs.stress = Math.max(maxTs.stress, t); notePoint(t); }
  for (const [t] of extract.steps) { maxTs.steps = Math.max(maxTs.steps, t); notePoint(t); }
  for (const session of extract.sleeps) {
    maxTs.sleeps = Math.max(maxTs.sleeps, session.start);
    notePoint(session.start);
    notePoint(session.end);
    if (!session.nap) { hasNight = true; end = Math.max(end, session.end); }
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
  const maxTs = { heartRate: 0, workoutHeartRate: 0, heartRateCoverage: 0, stress: 0, steps: 0, sleeps: 0 };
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
    maxTs.steps = Math.max(maxTs.steps, summary.maxTs.steps);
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
  const stress = []; const steps = []; const sleeps = [];
  const restingByDate = new Map(); const restingDates = [];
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
    if (minMs === null) {
      heartRateCoverage.push(...extract.heartRateCoverage);
      stress.push(...extract.stress);
      steps.push(...extract.steps);
      sleeps.push(...extract.sleeps);
    } else {
      for (const interval of extract.heartRateCoverage) if (interval.end > minMs) heartRateCoverage.push(interval);
      for (const pair of extract.stress) if (pair[0] >= minMs) stress.push(pair);
      for (const pair of extract.steps) if (pair[0] >= minMs) steps.push(pair);
      for (const session of extract.sleeps) if (session.end > minMs) sleeps.push(session);
    }
    heartRateCoverage.sort(byStart);
    stress.sort(byTime);
    steps.sort(byTime);
    sleeps.sort(byStart);
    if (extract.resting !== null) { recordResting(extract.date, extract.resting); restingDates.sort(); }
  };
  if (resume) {
    // 从午夜检查点续算：检查点之前的文件只借用标量缓存里的静息心率；仅当某历史文件含有跨过
    // 检查点午夜的样本/区间（maxEnd >= checkpointMs）时，才按需补读该文件并滤出未消费部分。
    while (fileIndex < files.length && files[fileIndex].slice(0, 10) < resume.checkpointDate) {
      const summary = bounds.summaries[fileIndex];
      if (summary.resting !== null) recordResting(summary.restingDate, summary.resting);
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
  const starved = (t, cursors = null) =>
    (heartRate.length <= (cursors?.heartRate || 0) && maxTs.heartRate > t)
    || (workoutHeartRate.length <= (cursors?.workoutHeartRate || 0) && maxTs.workoutHeartRate > t)
    || (heartRateCoverage.length <= (cursors?.heartRateCoverage || 0) && maxTs.heartRateCoverage > t)
    || (stress.length <= (cursors?.stress || 0) && maxTs.stress > t)
    || (steps.length <= (cursors?.steps || 0) && maxTs.steps > t)
    || (sleeps.length <= (cursors?.sleeps || 0) && maxTs.sleeps > t);
  const pump = (context) => {
    if (fileIndex >= files.length) {
      pump.exhausted = true;
      return null;
    }
    const cursors = context.cursors ?? { heartRate: 0, workoutHeartRate: 0, heartRateCoverage: 0, stress: 0, steps: 0, sleeps: 0 };
    let through = null;
    if (context.first) {
      if (sleeps.some((session) => !session.nap)) return null;
    } else {
      through = context.wakingDate && context.wakingDate > context.date ? context.wakingDate : context.date;
      if (files[fileIndex].slice(0, 10) > through && !starved(context.t, cursors)) return null;
    }
    // 仅在真正要 pullFile 重排缓冲前，才按游标丢弃已消费的前缀；丢弃数由调用方回退游标，
    // 「游标指向未消费头部」的语义保持不变，此后每次 pullFile 都直接并进未消费尾部。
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
      while (fileIndex < files.length && files[fileIndex].slice(0, 10) <= through) pullFile();
      while (fileIndex < files.length && starved(context.t)) pullFile();
    }
    return cursors;
  };
  pump.exhausted = fileIndex >= files.length;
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
  const checkpoint = inputs.checkpoint ?? null;
  const onCheckpoint = inputs.onCheckpoint ?? null;
  // 逐日拉取时先喂到第一个非小睡会话，起点才定得下来；从午夜检查点续算或直接构造的 inputs 跳过此步。
  if (!checkpoint) pump?.({ first: true });
  const restingDates = pump ? inputs.restingDates : [...restingByDate.keys()].sort();
  // 小睡不是一夜：负荷曲线不从它起算，也不由它收尾。
  const nights = checkpoint ? null : sleeps.filter((session) => !session.nap);
  const start = checkpoint ? inputs.start : nights[0].start;
  // 直接构造的 inputs 在这里算终点；逐日拉取时终点是拉取前的全史扫描给出的标量——最后一段
  // 区间必须精确落在终点上，而「最后一条读数在哪」只有看完全部文件才知道。
  const end = pump ? inputs.bounds.end : Math.max(heartRate.at(-1)?.[0] ?? 0, workoutHeartRate.at(-1)?.[0] ?? 0, stress.at(-1)?.[0] ?? 0,
    ...nights.map((session) => session.end), heartRateCoverage.reduce((latest, interval) => Math.max(latest, interval.end), 0));
  const curveMs = params.curve_interval_minutes * MINUTE_MS;
  // 展示窗口之外的点只算不存：积分链照走，curve/events/days 不攒窗口外的历史。
  const fromDate = inputs.fromDate ?? null;
  const fromMs = fromDate === null ? -Infinity : localDateStart(fromDate, formatLocalDate);
  let level = checkpoint ? checkpoint.level : params.initial_level;
  let hrIndex = 0; let workoutIndex = 0; let coverageIndex = 0; let stressIndex = 0; let sleepIndex = 0; let restingIndex = -1; let stepIndex = 0;
  let lastHr = checkpoint?.lastHr ? [checkpoint.lastHr[0], checkpoint.lastHr[1]] : null;
  let lastWorkoutHr = checkpoint?.lastWorkoutHr ? [checkpoint.lastWorkoutHr[0], checkpoint.lastWorkoutHr[1]] : null;
  let lastStress = checkpoint?.lastStress ? [checkpoint.lastStress[0], checkpoint.lastStress[1]] : null;
  let lastStep = checkpoint?.lastStep ? [checkpoint.lastStep[0], checkpoint.lastStep[1]] : null;
  let silentSince = checkpoint ? checkpoint.silentSince : null;
  // 当地日期只在当地午夜推进；`midnightMs` 同时是一个切分点，[t, next) 因此不会跨午夜，
  // 一段区间里的充放电始终记在同一天。
  let date = checkpoint ? checkpoint.date : formatLocalDate(new Date(start));
  let midnightMs = localDateStart(addDays(date, 1), formatLocalDate);
  let intervalEstimated = checkpoint ? checkpoint.intervalEstimated : false;
  const estimation = checkpoint ? { ...checkpoint.estimation } : { minutes: 0, charged: 0, drained: 0 };
  const contributions = checkpoint
    ? Object.fromEntries(Object.entries(checkpoint.contributions).map(([k, v]) => [k, { ...v }]))
    : {};
  const curve = checkpoint
    ? (checkpoint.midnightCurvePoint && checkpoint.t >= fromMs ? [{ ...checkpoint.midnightCurvePoint }] : [])
    : (start >= fromMs ? [{ t: start, level, estimated: false, interval_estimated: false }] : []);
  const days = new Map(); const events = [];
  const open = checkpoint
    ? Object.fromEntries(Object.entries(checkpoint.open).map(([k, v]) => [k, v ? { ...v } : null]))
    : {};
  const close = (run, endMs, to) => {
    if (run.type === "high_stress" && endMs - run.start < params.high_stress_min_minutes * MINUTE_MS) return;
    if (endMs >= fromMs) events.push({ type: run.type, start: run.start, end: endMs, change: round1(to - run.from), ...(run.reason ? { reason: run.reason } : {}) });
  };
  // 拉取一批新文件会重排缓冲：按返回的丢弃数把游标回退，「游标指向未消费头部」的语义保持不变。
  const feed = (context) => {
    if (!pump || pump.exhausted) return;
    const drops = pump({ ...context, cursors: { heartRate: hrIndex, workoutHeartRate: workoutIndex, heartRateCoverage: coverageIndex, stress: stressIndex, steps: stepIndex, sleeps: sleepIndex } });
    if (drops) {
      hrIndex -= drops.heartRate; workoutIndex -= drops.workoutHeartRate; coverageIndex -= drops.heartRateCoverage;
      stressIndex -= drops.stress; stepIndex -= drops.steps; sleepIndex -= drops.sleeps;
    }
  };
  // 醒来日的本地日期；夜里的静息心率按它取。逐日拉取时抽取已带，直接构造的 inputs 现算。
  const wakingDateOf = (session) => session.wakingDate ?? formatLocalDate(new Date(session.end));

  for (let t = checkpoint ? checkpoint.t : start; t < end;) {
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
    let midnightCurvePoint = null;
    if (next % curveMs === 0 || next === end) {
      const point = { t: next, level, estimated: estimation.minutes > 0, interval_estimated: intervalEstimated };
      if (next >= fromMs) curve.push(point);
      if (onCheckpoint && next === midnightMs && next < end) midnightCurvePoint = point;
      intervalEstimated = false;
    }
    t = next;
    if (onCheckpoint && t === midnightMs && t < end) {
      const nextDate = formatLocalDate(new Date(t));
      onCheckpoint(nextDate, {
        t,
        date: nextDate,
        level,
        lastHr: lastHr ? [lastHr[0], lastHr[1]] : null,
        lastWorkoutHr: lastWorkoutHr ? [lastWorkoutHr[0], lastWorkoutHr[1]] : null,
        lastStress: lastStress ? [lastStress[0], lastStress[1]] : null,
        lastStep: lastStep ? [lastStep[0], lastStep[1]] : null,
        silentSince,
        intervalEstimated,
        estimation: { ...estimation },
        contributions: Object.fromEntries(Object.entries(contributions).map(([k, v]) => [k, { ...v }])),
        open: Object.fromEntries(Object.entries(open).map(([k, v]) => [k, v ? { ...v } : null])),
        midnightCurvePoint,
      });
    }
  }
  for (const type of BODY_BATTERY_EVENTS) if (open[type]) close(open[type], end, level);
  return { level, start, end, estimation, contributions, days: [...days.values()], curve, events: events.sort((a, b) => a.start - b.start) };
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
  const params = { ...JSON.parse(rawParams), max_heart_rate: JSON.parse(rawHeartRate).max_heart_rate };
  const sleepParams = readSleepParams();
  const configHash = hashStrings(rawParams, rawHeartRate, JSON.stringify(sleepParams));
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
    answer = {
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
  const existing = bodyBatteryResultCache.get(resolvedDir);
  const nextEntry = existing && existing.dirSignature === listed.signature && existing.configHash === configHash
    ? existing
    : { dirSignature: listed.signature, configHash, results: new Map() };
  nextEntry.results.set(fromDate, answer);
  touchLru(bodyBatteryResultCache, resolvedDir, nextEntry, MAX_DIR_CACHE_ENTRIES);
  return structuredClone(answer);
}

module.exports = {
  bodyBattery,
  extractBodyBatterySamples,
  walkBodyBattery,
};
