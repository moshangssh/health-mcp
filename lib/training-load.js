const fs = require("node:fs");
const path = require("node:path");
const { METHODS: TRAINING_LOAD_METHODS, METHOD_UNITS, addDays, computeTrainingLoad } = require("../training-load");
const {
  ROOT_DIR,
  TZ,
  corruptDayDegradation,
  formatLocalClock,
  formatLocalDate,
  hashStrings,
  listDayFiles,
  nullableNumber,
  readDayRecordStrict,
  round1,
  round3,
  roundOrNull,
  touchLru,
} = require("./common");

const HEART_RATE_PARAMS_PATH = path.join(ROOT_DIR, "heart-rate.json");
const TRAINING_LOAD_PARAMS_PATH = path.join(ROOT_DIR, "training-load.json");
const MAX_DIR_CACHE_ENTRIES = 16;

const trainingLoadComputedCache = new Map();

// 训练负荷：只读历史日文件里的运动原始对象和秒级时长，不用展示层已经四舍五入到整数分钟的结果。
// 全史递推结果按 (目录文件 stat 签名, 配置内容哈希, today) 缓存；数据或配置一变立刻失效重算。
function readTrainingLoadInputs(dataDir, entries = null) {
  const workouts = [];
  const restingByDate = new Map();
  const list = entries ?? listDayFiles(dataDir).entries;
  for (const { name, filePath } of list) {
    const record = readDayRecordStrict(filePath);
    if (!record) continue;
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
  const rawParams = fs.readFileSync(TRAINING_LOAD_PARAMS_PATH, "utf8");
  const rawHeartRate = fs.readFileSync(HEART_RATE_PARAMS_PATH, "utf8");
  const params = JSON.parse(rawParams);
  const maxHeartRate = JSON.parse(rawHeartRate).max_heart_rate;
  const method = TRAINING_LOAD_METHODS.includes(args.method) ? args.method : TRAINING_LOAD_METHODS[0];
  const activity = typeof args.activity === "string" && args.activity.trim() ? args.activity.trim() : null;
  const today = formatLocalDate(now);
  const fromDate = addDays(today, -(days - 1));
  const resolvedDir = path.resolve(dataDir);
  const configHash = hashStrings(rawParams, rawHeartRate);
  let computed;
  try {
    const listed = listDayFiles(dataDir);
    const cached = trainingLoadComputedCache.get(resolvedDir);
    if (cached && cached.dirSignature === listed.signature && cached.configHash === configHash && cached.today === today) {
      touchLru(trainingLoadComputedCache, resolvedDir, cached, MAX_DIR_CACHE_ENTRIES);
      computed = cached.computed;
    } else {
      const inputs = readTrainingLoadInputs(dataDir, listed.entries);
      computed = computeTrainingLoad({
        ...inputs,
        maxHeartRate,
        params,
        formatDate: (millis) => formatLocalDate(new Date(millis)),
        today,
      });
      touchLru(trainingLoadComputedCache, resolvedDir, { dirSignature: listed.signature, configHash, today, computed }, MAX_DIR_CACHE_ENTRIES);
    }
  } catch (error) {
    return corruptDayDegradation(error);
  }
  // 全历史没有已入库运动时没有可递推的序列；「有运动但算不出来」是另一回事，由每天的缺失状态表达。
  if (computed.start_date === null) return null;
  const full = activity === null ? computed.methods[method].all : (computed.methods[method].activities[activity] ?? []);
  const scopedWorkouts = activity === null ? computed.workouts : computed.workouts.filter((workout) => workout.activity === activity);
  const daily = full.filter((day) => day.date >= fromDate).map(trainingLoadDay);
  const inWindow = (workout) => (workout.span_dates ?? [workout.start_date]).some((date) => date >= fromDate);
  const windowWorkouts = scopedWorkouts.filter(inWindow);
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
      workouts_in_history: scopedWorkouts.length,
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

module.exports = {
  trainingLoad,
};
