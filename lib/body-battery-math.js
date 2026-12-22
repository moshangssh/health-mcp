const {
  LOCAL_HOUR_FORMAT,
  MINUTE_MS,
  isPlainObject,
} = require("./common");

// 完整的 Body Battery v2 默认参数（53 个 body-battery.json 键 + 来自 training-load.json 的 TRIMP 系数）。
// 用作老 V1 配置或单测精简入参的安全兜底，确保绝不产生 NaN。
const DEFAULT_BODY_BATTERY_PARAMS = Object.freeze({
  initial_level: 25,
  min_level: 5,
  max_level: 100,
  stress_threshold: 30,
  stress_transition_half_width: 5,
  adaptive_stress_threshold: true,
  sleep_charge_per_minute: 0.34,
  charge_saturation_target: 95,
  charge_saturation_floor: 0,
  drain_damping_knee: 25,
  drain_damping_floor: 0.2,
  deep_sleep_charge_multiplier: 1.25,
  light_sleep_charge_multiplier: 1.0,
  rem_sleep_charge_multiplier: 1.0,
  sleep_hrv_min_multiplier: 0.65,
  sleep_hr_penalty_start_bpm: 4,
  sleep_hr_penalty_per_bpm: 0.03,
  sleep_hr_min_multiplier: 0.55,
  sleep_breath_penalty_per_bpm: 0.06,
  sleep_breath_min_multiplier: 0.75,
  sleep_quality_swing: 0.15,
  sleep_combined_min_multiplier: 0.25,
  restless_light_sleep_hr_delta: 8,
  restless_light_sleep_multiplier: 0.7,
  nap_charge_multiplier: 0.5,
  nap_max_charge: 12,
  rest_charge_per_stress_point: 0.01,
  stress_drain_per_stress_point: 0.0018,
  low_intensity_drain_per_minute: 0.05,
  extended_unworn_drain_per_minute: 0.008,
  activity_reserve_threshold: 0.3,
  activity_trimp_drain_scale: 0.16,
  activity_kcal_threshold_per_minute: 1.2,
  activity_kcal_drain_per_kcal: 0.05,
  activity_void_stress_min_minutes: 3,
  post_workout_cooldown_minutes: 10,
  post_workout_debt_minutes: 45,
  post_workout_drain_per_minute: 0.045,
  unworn_after_minutes: 15,
  unworn_min_minutes: 60,
  unworn_max_minutes: 300,
  workout_heart_rate_hold_seconds: 5,
  stress_hold_minutes: 30,
  hrv_hold_minutes: 30,
  inferred_hrv_share: 0.3,
  inferred_baseline_min_days: 5,
  inferred_stress_hr_span_bpm: 22,
  inferred_stress_hrv_halving_points: 50,
  baseline_window_days: 28,
  baseline_min_days: 10,
  high_stress_level: 60,
  high_stress_min_minutes: 20,
  curve_interval_minutes: 15,
  trimp_coefficient_a: 0.64,
  trimp_coefficient_b: 1.92,
});

// 算法内置规范常量（见 docs/body-battery-v2-math-spec.md §6.1）。
const MAD_TO_SD = 1.4826;
const NIGHT_LN_HRV_SD_MIN = 0.10;
const RHR_SD_MIN = 2.0;
const HRV_SWC_Z = -0.5;
const HRV_RAMP_SPAN_Z = 2.0;
const PARASYMPATHETIC_SATURATION_Z = -1.0;
const BREATH_PENALTY_START_BRPM = 1.0;

const QUALITY_MIN_ASLEEP_MIN = 60;
const QUALITY_EFF_CENTER = 0.93;
const QUALITY_EFF_SPAN = 0.10;
const QUALITY_EFF_MIN = -1.0;
const QUALITY_EFF_MAX = 0.7;
const QUALITY_RESTORATIVE_CAP = 0.55;
const QUALITY_RESTORATIVE_CENTER = 0.42;
const QUALITY_RESTORATIVE_SPAN = 0.16;
const QUALITY_RESTORATIVE_MIN = -1.0;
const QUALITY_RESTORATIVE_MAX = 0.8;
const QUALITY_EFF_WEIGHT = 0.55;
const QUALITY_STAGE_WEIGHT = 0.45;

// Moore et al. 2021 (DOI 10.1249/MSS.0000000000002430, Table 2) 步频→VO2 拟合系数。
const MOORE_VO2_INTERCEPT = 1.811;
const MOORE_VO2_LINEAR = 0.02014;
const MOORE_VO2_QUADRATIC = 7.427e-4;
const MOORE_CADENCE_CAP = 200;
const ONE_MET_VO2 = 3.5;

const FATIGUE_TIER1_MS = 45 * MINUTE_MS;
const FATIGUE_TIER2_MS = 90 * MINUTE_MS;
const FATIGUE_TIER1_MULT = 1.15;
const FATIGUE_TIER2_MULT = 1.30;

const ADAPTIVE_STRESS_MIN = 25;
const ADAPTIVE_STRESS_MAX = 38;
const INFERRED_STILL_MIN_GAP_BPM = 3;
const INFERRED_PM_START_HOUR = 14;
const ODE_EPS = 1e-15;

const POSITIVE_REQUIRED_KEYS = [
  "inferred_stress_hr_span_bpm",
  "inferred_stress_hrv_halving_points",
  "stress_transition_half_width",
];
const MIN_ONE_INT_KEYS = [
  "baseline_window_days",
  "baseline_min_days",
  "inferred_baseline_min_days",
  "curve_interval_minutes",
];
const UNIT_INTERVAL_KEYS = [
  "charge_saturation_floor",
  "drain_damping_floor",
  "inferred_hrv_share",
];
const LEGACY_DEPRECATED_KEY = "activity_drain_per_reserve";
const REQUIRED_V2_KEYS = [
  "drain_damping_knee",
  "activity_trimp_drain_scale",
  "sleep_hrv_min_multiplier",
];

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function normalizeBooleanParam(candidate, defaultValue) {
  if (typeof candidate === "boolean") return candidate;
  if (typeof candidate === "number") {
    if (candidate === 1) return true;
    if (candidate === 0) return false;
    return defaultValue;
  }
  if (typeof candidate === "string") {
    const normalized = candidate.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
    return defaultValue;
  }
  return defaultValue;
}

function normalizeBodyBatteryParams(rawParams) {
  const input = isPlainObject(rawParams) ? rawParams : {};
  const merged = { ...input };

  for (const [key, defaultValue] of Object.entries(DEFAULT_BODY_BATTERY_PARAMS)) {
    const candidate = input[key];
    if (typeof defaultValue === "boolean") {
      merged[key] = normalizeBooleanParam(candidate, defaultValue);
    } else if (candidate === undefined || candidate === null || candidate === "") {
      merged[key] = defaultValue;
    } else {
      const numeric = Number(candidate);
      merged[key] = Number.isFinite(numeric) ? numeric : defaultValue;
    }
  }

  for (const key of POSITIVE_REQUIRED_KEYS) {
    if (!(merged[key] > 0)) merged[key] = DEFAULT_BODY_BATTERY_PARAMS[key];
  }
  for (const key of MIN_ONE_INT_KEYS) {
    const floored = Math.floor(merged[key]);
    merged[key] = merged[key] >= 1 && Number.isSafeInteger(floored) ? floored : DEFAULT_BODY_BATTERY_PARAMS[key];
  }
  if (!Number.isSafeInteger(merged.curve_interval_minutes * MINUTE_MS)) {
    merged.curve_interval_minutes = DEFAULT_BODY_BATTERY_PARAMS.curve_interval_minutes;
  }
  for (const key of UNIT_INTERVAL_KEYS) {
    merged[key] = clamp(merged[key], 0, 1);
  }
  if (merged.max_level < merged.min_level) {
    merged.max_level = merged.min_level;
  }

  return merged;
}

function detectLegacyBodyBatteryConfig(parsedRaw) {
  if (!isPlainObject(parsedRaw)) return null;
  const warnings = [];
  if (Object.hasOwn(parsedRaw, LEGACY_DEPRECATED_KEY)) {
    warnings.push(
      `body-battery.json contains deprecated V1 key "${LEGACY_DEPRECATED_KEY}" (ignored in V2); please upgrade to the V2 configuration.`,
    );
  }
  const missing = REQUIRED_V2_KEYS.filter((key) => !Object.hasOwn(parsedRaw, key));
  if (missing.length > 0) {
    warnings.push(
      `body-battery.json is missing V2 key(s): ${missing.join(", ")} (falling back to V2 defaults); please upgrade to the V2 configuration.`,
    );
  }
  return warnings.length > 0 ? warnings : null;
}

function sortedFinite(values) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const out = [];
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) out.push(value);
  }
  out.sort((a, b) => a - b);
  return out;
}

function medianSorted(sorted) {
  const n = sorted.length;
  if (n === 0) return null;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function median(values) {
  return medianSorted(sortedFinite(values));
}

function quantile(values, q) {
  const sorted = sortedFinite(values);
  if (sorted.length === 0) return null;
  const cq = clamp(q, 0, 1);
  const pos = (sorted.length - 1) * cq;
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function madSd(values) {
  const sorted = sortedFinite(values);
  if (sorted.length === 0) return null;
  const med = medianSorted(sorted);
  const absDevs = sorted.map((value) => Math.abs(value - med)).sort((a, b) => a - b);
  const mad = medianSorted(absDevs);
  return { med, mad, sd: MAD_TO_SD * mad };
}

function collectFiniteField(items, key) {
  const out = [];
  for (const item of items) {
    const value = item?.[key];
    if (typeof value === "number" && Number.isFinite(value)) out.push(value);
  }
  return out;
}

function computeBaselines(hist, params = DEFAULT_BODY_BATTERY_PARAMS, cutoffNightDate = null, cutoffDayDate = null) {
  const windowDays = params?.baseline_window_days >= 1
    ? Math.floor(params.baseline_window_days)
    : DEFAULT_BODY_BATTERY_PARAMS.baseline_window_days;
  const minDays = params?.baseline_min_days >= 1
    ? Math.floor(params.baseline_min_days)
    : DEFAULT_BODY_BATTERY_PARAMS.baseline_min_days;
  const inferredMinDays = params?.inferred_baseline_min_days >= 1
    ? Math.floor(params.inferred_baseline_min_days)
    : DEFAULT_BODY_BATTERY_PARAMS.inferred_baseline_min_days;

  const nightsRaw = Array.isArray(hist?.nights) ? hist.nights : [];
  const nightsFiltered = cutoffNightDate !== null && cutoffNightDate !== undefined
    ? nightsRaw.filter((entry) => entry && typeof entry.date === "string" && entry.date < cutoffNightDate)
    : nightsRaw;
  const nights = nightsFiltered.slice(-windowDays);

  const daysRaw = Array.isArray(hist?.days) ? hist.days : [];
  const daysFiltered = cutoffDayDate !== null && cutoffDayDate !== undefined
    ? daysRaw.filter((entry) => entry && typeof entry.date === "string" && entry.date < cutoffDayDate)
    : daysRaw;
  const days = daysFiltered.slice(-windowDays);

  const lnHrvValues = collectFiniteField(nights, "lnHrv");
  const nightHrValues = collectFiniteField(nights, "nightHr");
  const breathValues = collectFiniteField(nights, "avgBreath");
  const rhrValues = collectFiniteField(days, "rhr");
  const stressP25Values = collectFiniteField(days, "stressP25");
  const stillAmValues = collectFiniteField(days, "stillAm");
  const stillPmValues = collectFiniteField(days, "stillPm");
  const dayHrvValues = collectFiniteField(days, "dayHrv");

  return {
    lnHrv: lnHrvValues.length >= minDays ? madSd(lnHrvValues) : null,
    nightHr: nightHrValues.length >= minDays ? madSd(nightHrValues) : null,
    breath: breathValues.length >= minDays ? madSd(breathValues) : null,
    rhr: rhrValues.length >= minDays ? madSd(rhrValues) : null,
    awakeStressP25: stressP25Values.length >= minDays ? median(stressP25Values) : null,
    stillAm: stillAmValues.length >= inferredMinDays ? median(stillAmValues) : null,
    stillPm: stillPmValues.length >= inferredMinDays ? median(stillPmValues) : null,
    sleepHr: nightHrValues.length >= inferredMinDays ? median(nightHrValues) : null,
    dayHrv: dayHrvValues.length >= inferredMinDays ? median(dayHrvValues) : null,
  };
}

function resolveStressThreshold(base, params = DEFAULT_BODY_BATTERY_PARAMS) {
  const adaptive = params?.adaptive_stress_threshold ?? DEFAULT_BODY_BATTERY_PARAMS.adaptive_stress_threshold;
  const fallback = params?.stress_threshold ?? DEFAULT_BODY_BATTERY_PARAMS.stress_threshold;
  if (adaptive && base && typeof base.awakeStressP25 === "number" && Number.isFinite(base.awakeStressP25)) {
    return clamp(base.awakeStressP25, ADAPTIVE_STRESS_MIN, ADAPTIVE_STRESS_MAX);
  }
  return fallback;
}

function sleepChargeMultiplier(stageKey, params = DEFAULT_BODY_BATTERY_PARAMS) {
  if (stageKey === "deep_min") {
    return params?.deep_sleep_charge_multiplier ?? DEFAULT_BODY_BATTERY_PARAMS.deep_sleep_charge_multiplier;
  }
  if (stageKey === "rem_min") {
    return params?.rem_sleep_charge_multiplier ?? DEFAULT_BODY_BATTERY_PARAMS.rem_sleep_charge_multiplier;
  }
  if (stageKey === "nap_min") {
    return params?.light_sleep_charge_multiplier ?? DEFAULT_BODY_BATTERY_PARAMS.light_sleep_charge_multiplier;
  }
  return params?.light_sleep_charge_multiplier ?? DEFAULT_BODY_BATTERY_PARAMS.light_sleep_charge_multiplier;
}

function computeNightlyFactors({
  chain,
  wakingDate,
  nightHrv,
  nightHr,
  avgBreath,
  rhrToday,
  base,
  params = DEFAULT_BODY_BATTERY_PARAMS,
}) {
  const p = params ?? DEFAULT_BODY_BATTERY_PARAMS;
  const b = base ?? {};
  const sessions = Array.isArray(chain) ? chain : [];

  const validNightHrv = typeof nightHrv === "number" && Number.isFinite(nightHrv) && nightHrv > 0 ? nightHrv : null;
  const validNightHr = typeof nightHr === "number" && Number.isFinite(nightHr) && nightHr > 0 ? nightHr : null;
  const validAvgBreath = typeof avgBreath === "number" && Number.isFinite(avgBreath) && avgBreath > 0 ? avgBreath : null;
  const validRhrToday = typeof rhrToday === "number" && Number.isFinite(rhrToday) && rhrToday > 0 ? rhrToday : null;

  // 1. 夜间 HRV 乘子（含副交感饱和保护）。
  let mHrv = 1.0;
  let parasympatheticSaturationGuard = false;
  if (validNightHrv !== null && b.lnHrv != null) {
    const zHrv = (Math.log(validNightHrv) - b.lnHrv.med) / Math.max(b.lnHrv.sd, NIGHT_LN_HRV_SD_MIN);
    if (
      zHrv <= PARASYMPATHETIC_SATURATION_Z
      && validRhrToday !== null
      && b.rhr != null
      && validRhrToday <= b.rhr.med - Math.max(b.rhr.sd, RHR_SD_MIN)
    ) {
      parasympatheticSaturationGuard = true;
      mHrv = 1.0;
    } else if (zHrv < HRV_SWC_Z) {
      const hrvMin = p.sleep_hrv_min_multiplier ?? DEFAULT_BODY_BATTERY_PARAMS.sleep_hrv_min_multiplier;
      mHrv = 1.0 - clamp((-zHrv - 0.5) / HRV_RAMP_SPAN_Z, 0, 1) * (1.0 - hrvMin);
    }
  }

  // 2. 夜间心率偏高乘子（单向惩罚）。
  let mHr = 1.0;
  if (validNightHr !== null && b.nightHr != null) {
    const deltaHr = validNightHr - b.nightHr.med;
    const startBpm = p.sleep_hr_penalty_start_bpm ?? DEFAULT_BODY_BATTERY_PARAMS.sleep_hr_penalty_start_bpm;
    if (deltaHr > startBpm) {
      const perBpm = p.sleep_hr_penalty_per_bpm ?? DEFAULT_BODY_BATTERY_PARAMS.sleep_hr_penalty_per_bpm;
      const hrMin = p.sleep_hr_min_multiplier ?? DEFAULT_BODY_BATTERY_PARAMS.sleep_hr_min_multiplier;
      mHr = Math.max(hrMin, 1.0 - (deltaHr - startBpm) * perBpm);
    }
  }

  // 3. 夜间呼吸率偏高乘子（自 Δ > 1.0 连续线性扣减）。
  let mBreath = 1.0;
  if (validAvgBreath !== null && b.breath != null) {
    const deltaBr = validAvgBreath - b.breath.med;
    if (deltaBr > BREATH_PENALTY_START_BRPM) {
      const perBr = p.sleep_breath_penalty_per_bpm ?? DEFAULT_BODY_BATTERY_PARAMS.sleep_breath_penalty_per_bpm;
      const brMin = p.sleep_breath_min_multiplier ?? DEFAULT_BODY_BATTERY_PARAMS.sleep_breath_min_multiplier;
      mBreath = Math.max(brMin, 1.0 - (deltaBr - BREATH_PENALTY_START_BRPM) * perBr);
    }
  }

  // 4. 连续睡眠结构质量乘子（按传入续睡链聚合，无 stages 续睡段计入 lightMs）。
  let deepMs = 0;
  let remMs = 0;
  let lightMs = 0;
  let tStart = Infinity;
  let tEnd = -Infinity;
  for (const session of sessions) {
    if (Number.isFinite(session.start) && session.start < tStart) tStart = session.start;
    if (Number.isFinite(session.end) && session.end > tEnd) tEnd = session.end;
    const stages = Array.isArray(session.stages) ? session.stages : [];
    if (stages.length === 0) {
      if (Number.isFinite(session.start) && Number.isFinite(session.end) && session.end > session.start) {
        lightMs += session.end - session.start;
      }
    } else {
      for (const [stStart, stEnd, key] of stages) {
        const dur = Number.isFinite(stStart) && Number.isFinite(stEnd) && stEnd > stStart ? stEnd - stStart : 0;
        if (key === "deep_min") deepMs += dur;
        else if (key === "rem_min") remMs += dur;
        else if (key === "light_min" || key === "nap_min") lightMs += dur;
      }
    }
  }

  const asleepMs = deepMs + remMs + lightMs;
  const asleepMin = asleepMs / MINUTE_MS;
  const rawSpanMin = Number.isFinite(tStart) && Number.isFinite(tEnd) && tEnd > tStart
    ? (tEnd - tStart) / MINUTE_MS
    : 0;
  const spanMin = Math.max(asleepMin, rawSpanMin);
  const staged = deepMs > 0 || remMs > 0;
  const efficiency = spanMin > 0 ? asleepMin / spanMin : null;
  const restorativeShare = staged && asleepMs > 0 ? (deepMs + remMs) / asleepMs : null;

  let mQuality = 1.0;
  if (staged && asleepMin >= QUALITY_MIN_ASLEEP_MIN) {
    const effNorm = clamp((efficiency - QUALITY_EFF_CENTER) / QUALITY_EFF_SPAN, QUALITY_EFF_MIN, QUALITY_EFF_MAX);
    const stageNorm = clamp(
      (Math.min(restorativeShare, QUALITY_RESTORATIVE_CAP) - QUALITY_RESTORATIVE_CENTER) / QUALITY_RESTORATIVE_SPAN,
      QUALITY_RESTORATIVE_MIN,
      QUALITY_RESTORATIVE_MAX,
    );
    const q = clamp(QUALITY_EFF_WEIGHT * effNorm + QUALITY_STAGE_WEIGHT * stageNorm, -1.0, 1.0);
    const swing = p.sleep_quality_swing ?? DEFAULT_BODY_BATTERY_PARAMS.sleep_quality_swing;
    mQuality = 1.0 + q * swing;
  }

  const combinedMin = p.sleep_combined_min_multiplier ?? DEFAULT_BODY_BATTERY_PARAMS.sleep_combined_min_multiplier;
  const mNight = Math.max(combinedMin, mHrv * mHr * mBreath * mQuality);

  const firstSession = sessions[0] ?? null;
  const chainId = firstSession ? (firstSession.continuationOf ?? firstSession.start ?? null) : null;
  const lastMainEnd = Number.isFinite(tEnd) ? tEnd : null;

  return {
    wakingDate: wakingDate ?? null,
    chainId,
    lastMainEnd,
    sleepHrBaseline: b.sleepHr ?? null,
    m_night: mNight,
    m_hrv: mHrv,
    m_hr: mHr,
    m_breath: mBreath,
    m_quality: mQuality,
    parasympathetic_saturation_guard: parasympatheticSaturationGuard,
    obs: {
      date: wakingDate ?? null,
      lnHrv: validNightHrv !== null ? Math.log(validNightHrv) : null,
      nightHr: validNightHr,
      avgBreath: validAvgBreath,
    },
    raw: {
      nightHrv: validNightHrv,
      nightHr: validNightHr,
      avgBreath: validAvgBreath,
      asleepMin,
      efficiency,
      restorativeShare,
    },
  };
}

function stepCadenceKcalPerMin(steps, stepBucketSec, weightKg) {
  if (
    typeof steps !== "number" || !Number.isFinite(steps) || steps <= 0
    || typeof stepBucketSec !== "number" || !Number.isFinite(stepBucketSec) || stepBucketSec <= 0
    || typeof weightKg !== "number" || !Number.isFinite(weightKg) || weightKg <= 0
  ) {
    return 0;
  }
  const cadence = Math.min((steps * 60) / stepBucketSec, MOORE_CADENCE_CAP);
  const vo2 = MOORE_VO2_INTERCEPT + MOORE_VO2_LINEAR * cadence + MOORE_VO2_QUADRATIC * cadence * cadence;
  const netMet = vo2 / ONE_MET_VO2 - 1;
  return netMet > 0 ? (netMet * weightKg) / 60 : 0;
}

function activityFatigueMultiplier(activeRunMs) {
  if (typeof activeRunMs !== "number" || !Number.isFinite(activeRunMs) || activeRunMs < FATIGUE_TIER1_MS) {
    return 1.0;
  }
  if (activeRunMs < FATIGUE_TIER2_MS) return FATIGUE_TIER1_MULT;
  return FATIGUE_TIER2_MULT;
}

function computeActivityDrain({ reserve, kcalPerMin, activeRunMs, params = DEFAULT_BODY_BATTERY_PARAMS }) {
  const p = params ?? DEFAULT_BODY_BATTERY_PARAMS;
  const reserveThreshold = p.activity_reserve_threshold ?? DEFAULT_BODY_BATTERY_PARAMS.activity_reserve_threshold;
  const trimpScale = p.activity_trimp_drain_scale ?? DEFAULT_BODY_BATTERY_PARAMS.activity_trimp_drain_scale;
  const trimpA = p.trimp_coefficient_a ?? DEFAULT_BODY_BATTERY_PARAMS.trimp_coefficient_a;
  const trimpB = p.trimp_coefficient_b ?? DEFAULT_BODY_BATTERY_PARAMS.trimp_coefficient_b;
  const kcalThreshold = p.activity_kcal_threshold_per_minute ?? DEFAULT_BODY_BATTERY_PARAMS.activity_kcal_threshold_per_minute;
  const kcalScale = p.activity_kcal_drain_per_kcal ?? DEFAULT_BODY_BATTERY_PARAMS.activity_kcal_drain_per_kcal;
  const lowDrain = p.low_intensity_drain_per_minute ?? DEFAULT_BODY_BATTERY_PARAMS.low_intensity_drain_per_minute;

  const hrr = typeof reserve === "number" && Number.isFinite(reserve) ? clamp(reserve, 0, 1) : 0;
  const kcal = typeof kcalPerMin === "number" && Number.isFinite(kcalPerMin) && kcalPerMin > 0 ? kcalPerMin : 0;

  const dTrimp = hrr > reserveThreshold ? trimpScale * hrr * trimpA * Math.exp(trimpB * hrr) : 0;
  const dKcal = kcal >= kcalThreshold ? kcalScale * kcal : 0;
  return Math.max(lowDrain, dTrimp, dKcal) * activityFatigueMultiplier(activeRunMs ?? 0);
}

function inferStressScore({
  hr,
  hour,
  base,
  resting,
  threshold,
  recentHrvs,
  hrvFresh,
  params = DEFAULT_BODY_BATTERY_PARAMS,
}) {
  if (typeof hr !== "number" || !Number.isFinite(hr)) return null;
  const p = params ?? DEFAULT_BODY_BATTERY_PARAMS;
  const b = base ?? {};
  const T = typeof threshold === "number" && Number.isFinite(threshold)
    ? threshold
    : resolveStressThreshold(b, p);

  const stillBase = hour < INFERRED_PM_START_HOUR
    ? (b.stillAm ?? b.stillPm ?? null)
    : (b.stillPm ?? b.stillAm ?? null);
  const sleepBase = b.sleepHr ?? (typeof resting === "number" && Number.isFinite(resting) ? resting : null);

  if (
    typeof stillBase !== "number" || !Number.isFinite(stillBase)
    || typeof sleepBase !== "number" || !Number.isFinite(sleepBase)
    || stillBase <= sleepBase + INFERRED_STILL_MIN_GAP_BPM
  ) {
    return null;
  }

  const hrSpan = p.inferred_stress_hr_span_bpm > 0
    ? p.inferred_stress_hr_span_bpm
    : DEFAULT_BODY_BATTERY_PARAMS.inferred_stress_hr_span_bpm;
  const sHr = hr <= stillBase
    ? T * Math.max(0, (hr - sleepBase) / (stillBase - sleepBase))
    : T + (100 - T) * Math.min(1, (hr - stillBase) / hrSpan);

  if (hrvFresh && Array.isArray(recentHrvs) && recentHrvs.length > 0 && typeof b.dayHrv === "number" && Number.isFinite(b.dayHrv) && b.dayHrv > 0) {
    const last3 = [];
    for (const entry of recentHrvs.slice(-3)) {
      const value = Array.isArray(entry) ? entry[1] : entry;
      if (typeof value === "number" && Number.isFinite(value) && value > 0) last3.push(value);
    }
    if (last3.length > 0) {
      const med3 = median(last3);
      const halvingPoints = p.inferred_stress_hrv_halving_points > 0
        ? p.inferred_stress_hrv_halving_points
        : DEFAULT_BODY_BATTERY_PARAMS.inferred_stress_hrv_halving_points;
      const hrvShare = clamp(p.inferred_hrv_share ?? DEFAULT_BODY_BATTERY_PARAMS.inferred_hrv_share, 0, 1);
      const sHrv = clamp(T - halvingPoints * Math.log2(med3 / b.dayHrv), 0, 100);
      return { score: clamp((1 - hrvShare) * sHr + hrvShare * sHrv, 0, 100), inferred: true };
    }
  }

  return { score: clamp(sHr, 0, 100), inferred: true };
}

function stressChargeDrainRates(score, threshold, params = DEFAULT_BODY_BATTERY_PARAMS) {
  const p = params ?? DEFAULT_BODY_BATTERY_PARAMS;
  const w = p.stress_transition_half_width > 0
    ? p.stress_transition_half_width
    : DEFAULT_BODY_BATTERY_PARAMS.stress_transition_half_width;
  const kRest = p.rest_charge_per_stress_point ?? DEFAULT_BODY_BATTERY_PARAMS.rest_charge_per_stress_point;
  const kStress = p.stress_drain_per_stress_point ?? DEFAULT_BODY_BATTERY_PARAMS.stress_drain_per_stress_point;

  const q = clamp((score - threshold + w) / (2 * w), 0, 1);
  const chargeRate = (1 - q) * kRest * Math.max(0, threshold - score);
  const drainRate = q * kStress * Math.max(0, score);
  return { chargeRate, drainRate };
}

// 在 [dayStartMs, nextMidnightMs) 内用 LOCAL_HOUR_FORMAT 二分求当地 targetHour:00 的精确毫秒，抗 DST 偏移。
function findLocalHourBoundaryMs(dayStartMs, nextMidnightMs, targetHour) {
  if (!Number.isFinite(dayStartMs) || !Number.isFinite(nextMidnightMs) || nextMidnightMs <= dayStartMs) {
    return null;
  }
  if (!Number.isFinite(targetHour) || targetHour < 0 || targetHour > 23) {
    return null;
  }
  const localHour = (ms) => Number(LOCAL_HOUR_FORMAT.format(new Date(ms)));
  if (localHour(dayStartMs) >= targetHour) return dayStartMs;
  if (localHour(nextMidnightMs - 1) < targetHour) return null;

  let lo = dayStartMs;
  let hi = nextMidnightMs - 1;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (localHour(mid) < targetHour) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function dampingBounds(params) {
  const p = params ?? DEFAULT_BODY_BATTERY_PARAMS;
  const M = p.min_level ?? DEFAULT_BODY_BATTERY_PARAMS.min_level;
  const Lmax = Math.max(M, p.max_level ?? DEFAULT_BODY_BATTERY_PARAMS.max_level);
  // 优先保 S 以防反序配置误抬高饱和点。
  const S = clamp(p.charge_saturation_target ?? DEFAULT_BODY_BATTERY_PARAMS.charge_saturation_target, M, Lmax);
  const K = clamp(p.drain_damping_knee ?? DEFAULT_BODY_BATTERY_PARAMS.drain_damping_knee, M, S);
  const fc = clamp(p.charge_saturation_floor ?? DEFAULT_BODY_BATTERY_PARAMS.charge_saturation_floor, 0, 1);
  const fd = clamp(p.drain_damping_floor ?? DEFAULT_BODY_BATTERY_PARAMS.drain_damping_floor, 0, 1);
  return { M, Lmax, S, K, fc, fd };
}

function dampingFactors(level, params = DEFAULT_BODY_BATTERY_PARAMS) {
  const { M, S, K, fc, fd } = dampingBounds(params);
  const G = S <= M ? fc : fc + (1 - fc) * Math.max(0, (S - level) / (S - M));
  const H = K <= M ? 1 : fd + (1 - fd) * Math.min(1, Math.max(0, (level - M) / (K - M)));
  return { G, H };
}

// 三段对称解析闭式积分：dL/dt = c*G(L) - d*H(L)。
// 仅构建 hi > lo 有效区段，用全局连续 dirRate 统一定向并选段，穿越时刻采用浮点双守卫防 log1p 产 NaN。
function integrateBodyBattery(level, minutes, chargeRate, drainRate, params = DEFAULT_BODY_BATTERY_PARAMS) {
  const { M, Lmax, S, K, fc, fd } = dampingBounds(params);
  let L = clamp(level, M, Lmax);
  let tau = minutes;
  if (!Number.isFinite(tau) || tau <= 0 || Lmax <= M) return L;

  const c = Math.max(0, chargeRate);
  const d = Math.max(0, drainRate);

  const g1 = S > M ? (1 - fc) / (S - M) : 0;
  const g0 = fc + g1 * S;
  const h1 = K > M ? (1 - fd) / (K - M) : 0;
  const h0 = fd - h1 * M;

  const regions = [];
  if (K > M) {
    regions.push({ lo: M, hi: K, a: -c * g1 - d * h1, b: c * g0 - d * h0 });
  }
  if (S > K) {
    regions.push({ lo: K, hi: S, a: -c * g1, b: c * g0 - d });
  }
  if (Lmax > S) {
    regions.push({ lo: S, hi: Lmax, a: 0, b: c * fc - d });
  }

  for (let step = 0; step < regions.length && tau > 0; step += 1) {
    L = clamp(L, M, Lmax);
    const G = S <= M ? fc : fc + (1 - fc) * Math.max(0, (S - L) / (S - M));
    const H = K <= M ? 1 : fd + (1 - fd) * Math.min(1, Math.max(0, (L - M) / (K - M)));
    const dirRate = c * G - d * H;
    if (Math.abs(dirRate) <= ODE_EPS || (dirRate > 0 && L >= Lmax) || (dirRate < 0 && L <= M)) {
      break;
    }

    const region = dirRate > 0
      ? regions.find((r) => r.lo <= L && L < r.hi)
      : regions.find((r) => r.lo < L && L <= r.hi);
    if (!region) break;

    const { lo, hi, a, b } = region;
    const r0 = a * L + b;
    if (Math.abs(r0) <= ODE_EPS || r0 * dirRate <= 0) break;

    const B = dirRate > 0 ? hi : lo;
    let tCross = Infinity;
    if (Math.abs(a) <= ODE_EPS) {
      tCross = (B - L) / r0;
    } else {
      const rB = a * B + b;
      const ratio = (a * (B - L)) / r0;
      if (rB * r0 > 0 && ratio > -1) {
        tCross = Math.log1p(ratio) / a;
      }
    }

    if (Number.isFinite(tCross) && tCross > 0 && tCross < tau) {
      L = B;
      tau -= tCross;
    } else {
      L = Math.abs(a) <= ODE_EPS
        ? L + r0 * tau
        : L + (r0 / a) * Math.expm1(a * tau);
      tau = 0;
      break;
    }
  }

  return clamp(L, M, Lmax);
}

// 满电纯放松保护：当 d === 0 且 L >= S、fc === 0 时净速率为 0，仍应归类为放松恢复而非压力。
function isWakeRestState(level, chargeRate, drainRate, params = DEFAULT_BODY_BATTERY_PARAMS) {
  if (drainRate === 0) return chargeRate > 0;
  const { G, H } = dampingFactors(level, params);
  return chargeRate * G - drainRate * H > 0;
}

module.exports = {
  DEFAULT_BODY_BATTERY_PARAMS,
  activityFatigueMultiplier,
  clamp,
  computeActivityDrain,
  computeBaselines,
  computeNightlyFactors,
  dampingFactors,
  detectLegacyBodyBatteryConfig,
  findLocalHourBoundaryMs,
  inferStressScore,
  integrateBodyBattery,
  isWakeRestState,
  madSd,
  median,
  normalizeBodyBatteryParams,
  quantile,
  resolveStressThreshold,
  sleepChargeMultiplier,
  stepCadenceKcalPerMin,
  stressChargeDrainRates,
};
