const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { ErrorCode } = require("@modelcontextprotocol/sdk/types.js");

const { bodyBattery, createApp, createHealthMcpServer, cycleContextForDate, dailySummary, formatLocalDate, mergeHealthData, normalizeSleepSession, extractBodyBatterySamples, parseCliArgs, readDailyToolResult, readHealthRecords, readHealthToolResult, readLiveSleepState, readProfile, storeCycleConfig, storeLiveSleepState, storeProfile, trainingLoad, waitForWakeEvents, walkBodyBattery } = require("./health-server");
const { integrateBodyBattery } = require("./lib/body-battery");
const { normalizeBodyBatteryParams } = require("./lib/body-battery-math");

function tmpDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "health-mcp-test-"));
}

function readDay(dir, date) {
  return JSON.parse(fs.readFileSync(path.join(dir, `${date}.json`), "utf8"));
}

function readJson(name) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, name), "utf8"));
}

test("current readings carry their measurement times even when a later upload has no new readings", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  mergeHealthData(dir, {
    date,
    heart_rate: [{ timestamp: `${date}T08:27:00+08:00`, value: 84 }],
    spo2: [{ timestamp: `${date}T08:10:00+08:00`, value: 98 }],
    stress: [{ timestamp: `${date}T08:21:00+08:00`, value: 48 }],
    hrv: [{ timestamp: `${date}T08:20:00+08:00`, value: 46 }],
  });
  mergeHealthData(dir, { date, steps: { total: 3709 } });
  const result = readHealthToolResult(dir, { data_type: "current_status" });
  assert.equal(result.heart_rate, 84);
  assert.equal(result.heart_rate_at, "2026-09-06T00:27:00.000Z");
  assert.equal(result.spo2_at, "2026-09-06T00:10:00.000Z");
  assert.equal(result.stress_at, "2026-09-06T00:21:00.000Z");
  assert.equal(result.hrv_at, "2026-09-06T00:20:00.000Z");
  assert.equal(result.temperature, null);
  assert.equal(result.temperature_at, null);
  assert.equal(result.last_ingest_at, FROZEN_NOW.toISOString());
});

test("window heart rate pairs its value and timestamp without presenting yesterday's reading as today's", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  // Timestamp aliases are supported by the existing heart-rate reader; select the actual latest instant.
  fs.writeFileSync(path.join(dir, "2026-09-05.json"), JSON.stringify({
    date: "2026-09-05",
    heart_rate: { samples: [
      { timestamp: "2026-09-05T23:20:00+08:00", value: 72 },
      { time: "2026-09-05T14:00:00Z", bpm: 68 },
    ] },
  }));
  const status = readHealthToolResult(dir, { data_type: "current_status" });
  assert.equal(status.heart_rate, null);
  assert.equal(status.heart_rate_at, null);
  const result = readHealthToolResult(dir, { data_type: "heart_rate", days: 2 });
  assert.equal(result.latest_heart_rate, 72);
  assert.equal(result.latest_heart_rate_at, "2026-09-05T15:20:00.000Z");
});

// The read path resolves "today" from the wall clock, and these two flows use fixtures pinned to
// 2026-09-06. Freezing Date there keeps the suite independent of the day it runs on.
const FROZEN_NOW = new Date("2026-09-06T04:00:00Z");

function freezeClock(t) {
  mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW });
  t.after(() => mock.timers.reset());
}

// A night starting 23:00 the previous evening and ending at `endHour` on 2026-09-02 (Shanghai),
// with `durationHours` of sleep captured.
function night(endHour, durationHours) {
  return {
    session_start_time: "2026-09-01T23:00:00+08:00",
    session_end_time: `2026-09-02T${String(endHour).padStart(2, "0")}:00:00+08:00`,
    duration_seconds: durationHours * 3600,
    stages: [],
  };
}

test("the body profile rides in a day body but is stored once for the whole server", () => {
  const dir = tmpDataDir();
  const profile = { height_cm: 175, weight_kg: 70, age: 36, gender: "male", birthday: "1990-05-01" };
  mergeHealthData(dir, { date: "2026-09-06", steps: { total: 1000 }, profile });
  mergeHealthData(dir, { date: "2026-09-07", steps: { total: 2000 }, profile });

  assert.deepEqual(readProfile(dir), profile);
  assert.equal(readDay(dir, "2026-09-06").profile, undefined, "the day file stays day data");
  assert.equal(readDay(dir, "2026-09-07").profile, undefined);
  assert.deepEqual(readDailyToolResult(dir).profile, profile);
});

test("an unchanged profile is not rewritten on every day body", (t) => {
  const dir = tmpDataDir();
  const profile = { height_cm: 175, weight_kg: 70, age: 36, gender: "male", birthday: "1990-05-01" };
  mergeHealthData(dir, { date: "2026-09-06", steps: { total: 1000 }, profile });

  const writeFileSync = mock.method(fs, "writeFileSync");
  t.after(() => writeFileSync.mock.restore());
  mergeHealthData(dir, { date: "2026-09-07", steps: { total: 2000 }, profile });

  const profileWrites = writeFileSync.mock.calls
    .filter((call) => String(call.arguments[0]).endsWith("profile.json"));
  assert.equal(profileWrites.length, 0, "the day still gets written, the profile does not");

  // An edited profile does have to land.
  mergeHealthData(dir, { date: "2026-09-08", steps: { total: 3000 }, profile: { ...profile, weight_kg: 71 } });
  assert.equal(readProfile(dir).weight_kg, 71);
});

test("no profile uploaded means no profile in the answer", () => {
  const dir = tmpDataDir();
  mergeHealthData(dir, { date: "2026-09-06", steps: { total: 1000 } });

  assert.equal(readProfile(dir), null);
  assert.equal(readDailyToolResult(dir).profile, undefined);
});

test("a grown re-send overwrites the short night instead of doubling it", () => {
  const dir = tmpDataDir();
  // First upload: the fetch stopped mid-morning, so the night looks 5h long.
  mergeHealthData(dir, { date: "2026-09-02", sleep: [night(4, 5)] });
  // Second upload: a later fetch extended the same night to 8h.
  mergeHealthData(dir, { date: "2026-09-02", sleep: [night(7, 8)] });

  const record = readDay(dir, "2026-09-02");
  assert.equal(record.sleep_sessions.length, 1, "the night must not be stored twice");
  assert.equal(record.sleep_sessions[0].duration_min, 480);
  assert.equal(record.sleep.duration_min, 480, "the summary must not double-count");
});

test("two separate sessions on one day are both kept", () => {
  const dir = tmpDataDir();
  const nap = {
    session_start_time: "2026-09-02T13:00:00+08:00",
    session_end_time: "2026-09-02T14:00:00+08:00",
    duration_seconds: 3600,
    stages: [],
  };
  mergeHealthData(dir, { date: "2026-09-02", sleep: [night(7, 8)] });
  mergeHealthData(dir, { date: "2026-09-02", sleep: [nap] });

  const record = readDay(dir, "2026-09-02");
  assert.equal(record.sleep_sessions.length, 2, "a nap and the night are distinct sessions");
  assert.equal(record.sleep.duration_min, 480 + 60);
});

test("a stage the watch tagged as a nap reads as a nap, not as the day's night", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, {
    date: "2026-09-06",
    sleep: [
      {
        session_start_time: "2026-09-06T00:00:00+08:00",
        session_end_time: "2026-09-06T08:00:00+08:00",
        duration_seconds: 28800,
        stages: [
          { stage: "deep", start_time: "2026-09-06T00:00:00+08:00", end_time: "2026-09-06T06:00:00+08:00", duration_seconds: 21600 },
          { stage: "light", start_time: "2026-09-06T06:00:00+08:00", end_time: "2026-09-06T08:00:00+08:00", duration_seconds: 7200 },
        ],
      },
      {
        session_start_time: "2026-09-06T11:00:00+08:00",
        session_end_time: "2026-09-06T12:00:00+08:00",
        duration_seconds: 3600,
        stages: [
          { stage: "nap", start_time: "2026-09-06T11:00:00+08:00", end_time: "2026-09-06T12:00:00+08:00", duration_seconds: 3600 },
        ],
      },
    ],
  });

  const record = readDay(dir, "2026-09-06");
  assert.equal(record.sleep.deep_min, 360);
  assert.equal(record.sleep.nap_min, 60, "the nap is a stage of the day, not part of light sleep");
  assert.equal(record.sleep.duration_min, 540, "both sessions still make up the day's sleep");

  const sessions = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list;
  const nap = sessions.find((session) => session.start === "9/6 11:00");
  assert.equal(nap.type, "nap");
  assert.deepEqual(Object.keys(nap).sort(), ["duration_text", "end", "end_at", "start", "start_at", "total_minutes", "type"], "a nap carries no night's stage minutes");
  assert.equal(nap.start_at, "2026-09-06T03:00:00.000Z", "the clock reading is local; the instant beside it is absolute");
  const night = sessions.find((session) => session.start === "9/6 00:00");
  assert.equal(night.type, "sleep");
  assert.equal(night.deep_sleep_minutes, 360);
});

test("a session with nothing but awake stages is still inferred as a nap", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, {
    date: "2026-09-06",
    sleep: [{
      session_start_time: "2026-09-06T11:00:00+08:00",
      session_end_time: "2026-09-06T11:10:00+08:00",
      duration_seconds: 600,
      stages: [
        { stage: "awake", start_time: "2026-09-06T11:00:00+08:00", end_time: "2026-09-06T11:10:00+08:00", duration_seconds: 600 },
      ],
    }],
  });

  const sessions = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list;
  assert.equal(sessions[0].type, "nap", "a source that reports no nap tag is inferred from its stages");
});

function morningSleepSpan(start, end, stage) {
  const startTime = `2026-09-06T${start}+08:00`, endTime = `2026-09-06T${end}+08:00`;
  const seconds = (Date.parse(endTime) - Date.parse(startTime)) / 1000;
  return {
    session_start_time: startTime, session_end_time: endTime, duration_seconds: seconds,
    stages: [{ stage, start_time: startTime, end_time: endTime, duration_seconds: seconds }],
  };
}

test("morning sleep after a bathroom break continues the night even when tagged nap", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  // Same two spans and nap stage as the user's 2026-11-10 record; the first night's stages
  // are reduced to light sleep because their mix does not affect continuation classification.
  const nightReport = { timestamp: `${date}T06:01:00+08:00`, fall_asleep_time: `${date}T02:25:00+08:00`, sleep_score: 63 };
  const resumedReport = { timestamp: `${date}T09:48:00+08:00`, fall_asleep_time: `${date}T07:11:00+08:00` };
  mergeHealthData(dir, { date, sleep: [morningSleepSpan("02:25:00", "06:00:01", "light")], sleep_stats: [nightReport] });
  mergeHealthData(dir, { date, sleep: [morningSleepSpan("07:11:00", "09:47:01", "nap")], sleep_stats: [resumedReport] });
  const beforeRead = fs.readFileSync(path.join(dir, `${date}.json`), "utf8");
  const [resumed, night] = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list;
  assert.equal(resumed.type, "sleep", "resuming the morning's night must not be treated as an independent nap");
  assert.equal(resumed.source_type, "nap");
  assert.equal(resumed.continuation_of, night.start_at);
  assert.equal(resumed.unrecorded_gap_minutes, 71);
  assert.equal(resumed.total_minutes + night.total_minutes, 371);
  assert.equal(resumed.unclassified_sleep_minutes, 156);
  assert.equal(resumed.deep_sleep_minutes, null, "the device did not report sleep stages for the continuation");
  assert.equal(resumed.light_sleep_minutes, null);
  assert.equal(resumed.rem_sleep_minutes, null);
  assert.equal(resumed.awake_minutes, 0, "the gap is not a measured awake stage");
  assert.deepEqual(extractBodyBatterySamples(readDay(dir, date)).sleeps.map((item) => item.nap), [false, false]);
  assert.equal(fs.existsSync(path.join(dir, "wake-events.json")), false, "the gap alone must not manufacture a wake notification");
  const summary = readDailyToolResult(dir, { days: 1 }).summaries[0];
  assert.equal(summary.sleep.duration_min, 371);
  assert.equal(summary.sleep.nap_min, 0);
  assert.equal(summary.sleep.unclassified_min, 156);
  assert.deepEqual(summary.sleep_stats, nightReport, "the original scored report retains its original time scope");
  const status = readHealthToolResult(dir, { data_type: "current_status" });
  assert.equal(Object.hasOwn(status.latest_sleep.sampled_vitals, "hr_curve"), false, "current_status defaults to sleep_detail=summary");
  assert.equal(status.latest_sleep.start_at, resumed.start_at);
  assert.equal(status.latest_main_sleep.start_at, night.start_at, "latest_main_sleep keeps the primary night rather than the continuation");
  assert.deepEqual(status.sleep_stats, nightReport);
  const statusCurve = readHealthToolResult(dir, { data_type: "current_status", sleep_detail: "curve" });
  assert.deepEqual(statusCurve.latest_sleep, resumed);
  assert.deepEqual(statusCurve.latest_main_sleep, night);
  const raw = readHealthToolResult(dir, { data_type: "timeseries", days: 1, resolution: "raw", metrics: ["sleep_sessions", "sleep_stats"] }).timeseries[0];
  assert.equal(raw.sleep_sessions[1].stages[0].stage, "nap");
  assert.deepEqual(raw.sleep_stats, [nightReport, resumedReport]);
  assert.equal(fs.readFileSync(path.join(dir, date + ".json"), "utf8"), beforeRead);
});

test("sleep continuation respects the gap, local clock and evidence of actual sleep", (t) => {
  freezeClock(t);
  for (const [label, previousEnd, start, end, stage, expectedType, continued] of [
    ["at the gap limit", "06:00:00", "07:30:00", "09:00:00", "nap", "sleep", true],
    ["one second beyond the gap limit", "06:00:00", "07:30:01", "09:00:00", "nap", "nap", false],
    ["at local noon", "11:00:00", "12:00:00", "13:00:00", "nap", "nap", false],
    ["before local noon", "11:00:00", "11:59:00", "12:30:00", "nap", "sleep", true],
    ["awake-only record", "06:00:00", "06:10:00", "06:20:00", "awake", "nap", false],
    ["staged continuation", "06:00:00", "07:11:00", "09:47:00", "light", "sleep", true],
  ]) {
    const dir = tmpDataDir();
    t.after(() => fs.rmSync(dir, { recursive: true }));
    mergeHealthData(dir, { date: "2026-09-06", sleep: [
      morningSleepSpan(start, end, stage), morningSleepSpan("02:25:00", previousEnd, "light"),
    ] });
    const [resumed, night] = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list;
    assert.equal(resumed.type, expectedType, label);
    assert.equal(resumed.continuation_of, continued ? night.start_at : undefined, label);
    assert.equal(extractBodyBatterySamples(readDay(dir, "2026-09-06")).sleeps[1].nap, expectedType === "nap", label);
  }
});

test("sleep continuation needs an adjacent night and follows corrections and config on reads", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  const query = () => readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list;
  const night = morningSleepSpan("02:25:00", "06:00:00", "light");
  const first = morningSleepSpan("07:11:00", "08:00:00", "nap");
  const second = morningSleepSpan("08:45:00", "09:47:00", "nap");
  mergeHealthData(dir, { date, sleep: [second, first] });
  assert.deepEqual(query().map((item) => item.type), ["nap", "nap"], "two naps do not create a night");
  mergeHealthData(dir, { date, sleep: [night] });
  assert.deepEqual(query().map((item) => item.type), ["sleep", "sleep", "sleep"], "late arrival of the main sleep reclassifies existing records");
  assert.equal(query()[0].continuation_of, query()[2].start_at);
  assert.equal(query()[1].continuation_of, query()[2].start_at);
  mergeHealthData(dir, { date, sleep: [morningSleepSpan("07:11:00", "08:00:00", "light")] });
  assert.equal(query()[1].source_type, "sleep", "a corrected source stage is reflected immediately");
  assert.equal(query()[1].unclassified_sleep_minutes, undefined);
  const params = readJson("sleep.json");
  const readFileSync = fs.readFileSync;
  const configRead = mock.method(fs, "readFileSync", (file, ...args) => file === path.join(__dirname, "sleep.json")
    ? JSON.stringify({ ...params, continuation_max_gap_minutes: 30 }) : readFileSync(file, ...args));
  t.after(() => configRead.mock.restore());
  assert.equal(query()[0].type, "nap", "a changed root config immediately breaks the 45-minute association");
  assert.equal(query()[1].continuation_of, undefined);
});

test("body battery counts morning continuation as sleep and leaves the intervening gap outside sleep", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  const start = Date.parse(`${date}T02:25:00+08:00`);
  const timestamp = (minute) => new Date(start + minute * 60000).toISOString();
  mergeHealthData(dir, {
    date,
    sleep: [morningSleepSpan("02:25:00", "06:00:00", "light"), morningSleepSpan("07:11:00", "09:47:00", "nap")],
    heart_rate: Array.from({ length: 443 }, (_, minute) => ({ timestamp: timestamp(minute), value: 50 })),
    stress: Array.from({ length: 45 }, (_, index) => ({ timestamp: timestamp(index * 10), value: 25 })),
    resting_heart_rate: [{ timestamp: timestamp(0), value: 50 }],
  });
  const battery = readDailyToolResult(dir, { days: 1, include: ["body_battery"] }).body_battery;
  assert.equal(battery.contributions.sleep_recovery.minutes, 371);
  assert.equal(battery.contributions.rest_recovery.minutes, 71);
  assert.deepEqual(battery.events.filter((event) => event.type === "sleep").map(({ start, end }) => [start, end]), [
    ["9/6 02:25", "9/6 06:00"], ["9/6 07:11", "9/6 09:47"],
  ]);
});

test("a night reports the time it spent awake, which only its own stages know", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, {
    date: "2026-09-06",
    sleep: [{
      session_start_time: "2026-09-06T00:00:00+08:00",
      session_end_time: "2026-09-06T08:20:00+08:00",
      // What the app sends: time actually asleep, the waking excluded.
      duration_seconds: 27600,
      stages: [
        { stage: "deep", start_time: "2026-09-06T00:00:00+08:00", end_time: "2026-09-06T03:00:00+08:00", duration_seconds: 10800 },
        { stage: "awake", start_time: "2026-09-06T03:00:00+08:00", end_time: "2026-09-06T03:20:00+08:00", duration_seconds: 1200 },
        { stage: "light", start_time: "2026-09-06T03:20:00+08:00", end_time: "2026-09-06T08:20:00+08:00", duration_seconds: 18000 },
      ],
    }],
  });

  const [night] = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list;
  assert.equal(night.awake_minutes, 20);
  assert.equal(night.deep_sleep_minutes, 180);
  assert.equal(night.light_sleep_minutes, 300);
  assert.equal(night.total_minutes, 460, "the duration stays time asleep; the waking is the extra");
  assert.equal(night.end, "9/6 08:20", "the span still covers the waking, so both figures read together");
});

test("a night the day holds whole reads its minutes off its own block", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  // The old whole-night upload: one object, no sessions stored beside it, so record.sleep is this
  // night itself and its fields are the night's own.
  mergeHealthData(dir, {
    date: "2026-09-06",
    type: "sleep",
    data: { duration_min: 480, deep_min: 180, light_min: 260, rem_min: 40, awake_min: 25, start: "2026-09-06T00:00:00+08:00", end: "2026-09-06T08:25:00+08:00" },
  });
  assert.equal(readDay(dir, "2026-09-06").sleep_sessions, undefined, "the block path stores no sessions of its own");

  const [night] = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list;
  assert.equal(night.type, "sleep");
  assert.equal(night.total_minutes, 480);
  assert.equal(night.awake_minutes, 25, "with no separate sessions the day's fields are this night's");
  assert.equal(night.deep_sleep_minutes, 180);
  assert.equal(night.rem_sleep_minutes, 40);
});

test("a stage-less session beside an independent one reports no minutes of its own", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, {
    date: "2026-09-06",
    sleep: [
      { session_start_time: "2026-09-06T00:00:00+08:00", session_end_time: "2026-09-06T08:00:00+08:00", duration_seconds: 28800, stages: [] },
      {
        session_start_time: "2026-09-06T13:00:00+08:00",
        session_end_time: "2026-09-06T14:00:00+08:00",
        duration_seconds: 3600,
        stages: [{ stage: "light", start_time: "2026-09-06T13:00:00+08:00", end_time: "2026-09-06T14:00:00+08:00", duration_seconds: 3600 }],
      },
    ],
  });
  assert.equal(readDay(dir, "2026-09-06").sleep.light_min, 60, "the day's light minutes belong to the afternoon session");

  const night = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list.find((session) => session.start === "9/6 00:00");
  assert.equal(night.total_minutes, 480, "the span is still the session's own");
  assert.equal(night.light_sleep_minutes, null, "the day's 60 minutes are not this night's");
  assert.equal(night.deep_sleep_minutes, null);
  assert.equal(night.awake_minutes, null);
});

test("a nap's minutes do not stand in for a stage-less night's", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, {
    date: "2026-09-06",
    sleep: [
      { session_start_time: "2026-09-06T00:00:00+08:00", session_end_time: "2026-09-06T08:00:00+08:00", duration_seconds: 28800, stages: [] },
      {
        session_start_time: "2026-09-06T11:00:00+08:00",
        session_end_time: "2026-09-06T11:10:00+08:00",
        duration_seconds: 600,
        stages: [{ stage: "awake", start_time: "2026-09-06T11:00:00+08:00", end_time: "2026-09-06T11:10:00+08:00", duration_seconds: 600 }],
      },
    ],
  });

  const record = readDay(dir, "2026-09-06");
  assert.equal(record.sleep.awake_min, 10, "the day's awake minutes are the nap's, the night's being unsaid");

  const sessions = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list;
  assert.equal(sessions.find((session) => session.start === "9/6 11:00").type, "nap");
  assert.equal(sessions.find((session) => session.start === "9/6 00:00").awake_minutes, null, "the day's total is not the night's");
});

test("a read carries the time of the last upload the server saw", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  assert.equal(readDailyToolResult(dir).last_ingest_at, null, "a server that has heard nothing says so");

  mergeHealthData(dir, { date: "2026-09-06", steps: { total: 1000 } });
  assert.equal(readDailyToolResult(dir, { days: 1 }).last_ingest_at, FROZEN_NOW.toISOString());

  // 白天断联：最后一次上传停在那一刻，read 的答案也就停在哪一刻。
  mock.timers.setTime(FROZEN_NOW.getTime() + 4 * 3600 * 1000);
  assert.equal(readDailyToolResult(dir, { days: 1 }).last_ingest_at, FROZEN_NOW.toISOString());
});

test("an upload that only touches a list, the coverage or the profile still stamps the time", (t) => {
  freezeClock(t);
  // 这几条写入路径一个 updatedAt 都不写，戳必须由写入侧记下，读端才推断得出来。
  const bodies = {
    workouts: [{ timestamp: "2026-09-06T07:30:00+08:00", activity: "running", end_time: "2026-09-06T08:05:00+08:00", duration_seconds: 2100 }],
    sleep_stats: [{ timestamp: "2026-09-06T07:00:00+08:00", sleep_score: 88 }],
    heart_rate_coverage: [{ timestamp: "2026-09-06T00:00:00+08:00", end_time: "2026-09-06T01:00:00+08:00", status: "observed" }],
    profile: { height_cm: 175, weight_kg: 70, age: 36, gender: "male", birthday: "1990-05-01" },
  };
  for (const [key, value] of Object.entries(bodies)) {
    const dir = tmpDataDir();
    mergeHealthData(dir, { date: "2026-09-06", [key]: value });
    assert.equal(readDay(dir, "2026-09-06").ingestedAt, FROZEN_NOW.toISOString(), `${key}: the write path leaves the stamp`);
    assert.equal(readDailyToolResult(dir, { days: 1 }).last_ingest_at, FROZEN_NOW.toISOString(), key);
  }
});

test("the last upload time follows the newest upload in the window", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, { date: "2026-09-05", steps: { total: 1000 } });
  mergeHealthData(dir, { date: "2026-09-06", steps: { total: 2000 } });
  assert.equal(readDailyToolResult(dir, { days: 3 }).last_ingest_at, FROZEN_NOW.toISOString());

  const later = new Date(FROZEN_NOW.getTime() + 3600 * 1000).toISOString();
  mock.timers.setTime(FROZEN_NOW.getTime() + 3600 * 1000);
  mergeHealthData(dir, { date: "2026-09-06", steps: { total: 3000 } });
  assert.equal(readDailyToolResult(dir, { days: 3 }).last_ingest_at, later, "the newest upload wins");
});

test("a night that lands on another day's file stamps that file too", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  // The night ends 2026-09-02, so it is stored under that date even though the body says 09-06.
  mergeHealthData(dir, { date: "2026-09-06", sleep: [night(7, 8)] });
  assert.equal(readDay(dir, "2026-09-02").ingestedAt, FROZEN_NOW.toISOString(), "the file the night landed in carries the stamp");
  assert.equal(fs.existsSync(path.join(dir, "2026-09-05.json")), false, "a day nothing landed in is not created");
});

test("every read type carries the last-upload time", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, { date: "2026-09-06", steps: { total: 1000 } });

  for (const data_type of ["current_status", "heart_rate", "sleep", "timeseries", "training_load"]) {
    const result = readHealthToolResult(dir, { data_type });
    assert.equal(result.last_ingest_at, FROZEN_NOW.toISOString(), data_type);
    assert.equal(Object.hasOwn(result, "time_range"), false, data_type);
  }
  const daily = readDailyToolResult(dir, { include: ["summary", "workouts", "body_battery"] });
  assert.equal(daily.last_ingest_at, FROZEN_NOW.toISOString(), "daily");
  assert.equal(Object.hasOwn(daily, "time_range"), false, "daily");
});

test("the daily summary's sleep keeps when the night landed and its span", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, { date: "2026-09-02", sleep: [night(7, 8)] });

  const day = readDailyToolResult(dir, { days: 10 }).summaries.find((summary) => summary.date === "2026-09-02");
  assert.equal(day.sleep.updated_at, FROZEN_NOW.toISOString(), "the night's data says when it arrived");
  assert.equal(day.sleep.start, "2026-09-01T15:00:00.000Z");
  assert.equal(day.sleep.end, "2026-09-01T23:00:00.000Z");

  const empty = readDailyToolResult(tmpDataDir(), { days: 1 }).summaries;
  assert.deepEqual(empty, [], "a day with no file has no summary at all");
});

test("sleep scores come only from the watch report across uploads and historical reads", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const date = "2026-09-02";
  mergeHealthData(dir, {
    date,
    sleep: [{ ...night(7, 8), score: 95 }],
    sleep_stats: [{ timestamp: `${date}T07:00:00+08:00`, sleep_score: 88 }],
  });
  const record = readDay(dir, date);
  assert.equal(Object.hasOwn(record.sleep, "score"), false);
  assert.equal(Object.hasOwn(record.sleep_sessions[0], "score"), false);
  assert.equal(dailySummary(record).sleep_score, 88);

  const wholeNight = { duration_min: 480, start: night(7, 8).session_start_time, end: night(7, 8).session_end_time, score: 95 };
  for (const body of [{ sleep: wholeNight }, { type: "sleep", data: wholeNight }]) {
    const legacyDir = tmpDataDir();
    mergeHealthData(legacyDir, { date, ...body });
    const legacy = readDay(legacyDir, date);
    assert.equal(Object.hasOwn(legacy.sleep, "score"), false);
    assert.equal(dailySummary(legacy).sleep_score, null);
  }

  // 已有文件仍带旧评分时，各读取路径也只暴露报告评分，磁盘不被读取操作改写。
  record.sleep.score = 95;
  record.sleep_sessions[0].score = 95;
  fs.writeFileSync(path.join(dir, `${date}.json`), JSON.stringify(record));
  assert.equal(Object.hasOwn(dailySummary(record).sleep, "score"), false);
  for (const type of ["all", "sleep"]) {
    const [raw] = readHealthRecords(dir, 10, type);
    assert.equal(Object.hasOwn(raw.sleep, "score"), false);
    assert.equal(Object.hasOwn(raw.sleep_sessions[0], "score"), false);
  }
  const [summary] = readDailyToolResult(dir, { days: 10 }).summaries;
  assert.equal(Object.hasOwn(summary.sleep, "score"), false);
  assert.equal(summary.sleep_score, 88);
  assert.equal(summary.sleep_stats.sleep_score, 88);
  const [series] = readHealthToolResult(dir, { data_type: "timeseries", days: 10, resolution: "raw", metrics: ["sleep_sessions"] }).timeseries;
  assert.equal(Object.hasOwn(series.sleep_sessions[0], "score"), false);
  assert.deepEqual(readDay(dir, date), record);
  for (const body of [
    { date, steps: { total: 1000 } },
    { date, sleep: [night(4, 5)] },
    { date: "2026-09-03", sleep: [night(4, 5)] },
  ]) {
    fs.writeFileSync(path.join(dir, `${date}.json`), JSON.stringify(record));
    mergeHealthData(dir, body);
    const updated = readDay(dir, date);
    assert.equal(Object.hasOwn(updated.sleep, "score"), false);
    assert.equal(Object.hasOwn(updated.sleep_sessions[0], "score"), false);
    assert.equal(updated.sleep.duration_min, 480);
    assert.deepEqual(updated.sleep_stats, record.sleep_stats);
  }
});

test("a session carries the absolute instant beside the local clock", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, { date: "2026-09-02", sleep: [night(7, 8)] });

  const [session] = readHealthToolResult(dir, { data_type: "sleep", days: 10 }).recent_sleep_list;
  assert.equal(session.start, "9/1 23:00", "the human clock reading is unchanged");
  assert.equal(session.end, "9/2 07:00");
  assert.equal(session.start_at, "2026-09-01T15:00:00.000Z");
  assert.equal(session.end_at, "2026-09-01T23:00:00.000Z");
});

test("a sleep read carries the watch's own report for each night", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const date = formatLocalDate(new Date());
  mergeHealthData(dir, {
    date,
    sleep_stats: [{
      timestamp: `${date}T07:00:00+08:00`,
      sleep_score: 88,
      bed_time: `${date}T22:40:00+08:00`,
      fall_asleep_time: `${date}T23:12:00+08:00`,
      wakeup_time: `${date}T07:00:00+08:00`,
      rising_time: `${date}T07:05:00+08:00`,
    }],
  });
  mergeHealthData(dir, {
    date: "2026-09-05",
    sleep_stats: [{ timestamp: "2026-09-05T07:10:00+08:00", sleep_score: 74, rising_time: "2026-09-05T07:20:00+08:00" }],
  });

  const result = readHealthToolResult(dir, { data_type: "sleep", days: 3 });
  assert.deepEqual(
    result.recent_sleep_stats_list.map((report) => report.timestamp),
    [`${date}T07:00:00+08:00`, "2026-09-05T07:10:00+08:00"],
    "the newest night comes first",
  );
  assert.equal(result.recent_sleep_stats_list[0].bed_time, `${date}T22:40:00+08:00`, "the times a session cannot show come with the read");
  assert.equal(result.recent_sleep_stats_list[1].rising_time, "2026-09-05T07:20:00+08:00");
  assert.deepEqual(result.recent_sleep_list, [], "a day the watch reported on but recorded no session for has none");
});

test("sleep reports replace the same falling-asleep time even when the wake time is corrected", (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  const first = { timestamp: `${date}T08:46:00+08:00`, fall_asleep_time: "2026-09-05T23:00:00+08:00", sleep_score: 85, avg_heart_rate: 62 };
  const corrected = { timestamp: `${date}T09:11:00+08:00`, fall_asleep_time: "2026-09-05T15:00:00.000Z", sleep_score: 84 };
  const nap = { timestamp: `${date}T14:00:00+08:00`, fall_asleep_time: `${date}T13:00:00+08:00` };
  mergeHealthData(dir, { date, sleep_stats: [first, nap] });
  mergeHealthData(dir, { date, sleep_stats: [corrected] });
  assert.deepEqual(readDay(dir, date).sleep_stats, [corrected, nap], "the whole newer report replaces the old one, with no stale fields");
  const shorterCorrection = { ...corrected, timestamp: `${date}T08:30:00+08:00`, sleep_score: 82 };
  mergeHealthData(dir, { date, sleep_stats: [shorterCorrection] });
  assert.deepEqual(readDay(dir, date).sleep_stats, [shorterCorrection, nap], "a later upload may correct the wake time backwards too");

  const legacy = { timestamp: `${date}T07:00:00+08:00`, sleep_score: 70 };
  mergeHealthData(dir, { date, sleep_stats: [legacy] });
  mergeHealthData(dir, { date, sleep_stats: [{ ...legacy, sleep_score: 73 }] });
  assert.equal(readDay(dir, date).sleep_stats.filter((entry) => entry.timestamp === legacy.timestamp).length, 1);
  assert.equal(readDay(dir, date).sleep_stats[0].sleep_score, 73);
  const upgraded = { timestamp: "2026-09-05T23:00:00.000Z", fall_asleep_time: "2026-09-05T22:00:00+08:00", sleep_score: 74 };
  mergeHealthData(dir, { date, sleep_stats: [upgraded] });
  assert.equal(readDay(dir, date).sleep_stats.length, 3, "adding the stable identifier at the same instant replaces the legacy report");
  assert.deepEqual(readDay(dir, date).sleep_stats[0], upgraded);
  const correctedStart = { ...upgraded, fall_asleep_time: "2026-09-05T22:05:00+08:00" };
  mergeHealthData(dir, { date, sleep_stats: [correctedStart] });
  assert.equal(readDay(dir, date).sleep_stats.length, 3, "correcting only the falling-asleep time keeps the existing timestamp identity");
  assert.deepEqual(readDay(dir, date).sleep_stats[0], correctedStart);
});

test("sleep summaries select the night report while keeping the later nap in detail", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  const nightReport = { timestamp: `${date}T07:00:00+08:00`, fall_asleep_time: "2026-09-05T23:12:00+08:00", sleep_score: 75 };
  const napReport = { timestamp: `${date}T14:00:00+08:00`, fall_asleep_time: `${date}T13:00:00+08:00`, sleep_score: 90 };
  mergeHealthData(dir, {
    date,
    sleep: [
      { session_start_time: "2026-09-05T23:00:00+08:00", session_end_time: nightReport.timestamp, duration_seconds: 28800, stages: [] },
      { session_start_time: napReport.fall_asleep_time, session_end_time: napReport.timestamp, duration_seconds: 3600, stages: [
        { stage: "nap", start_time: napReport.fall_asleep_time, end_time: napReport.timestamp, duration_seconds: 3600 },
      ] },
    ],
    sleep_stats: [nightReport, napReport],
  });
  const record = readDay(dir, date);
  assert.deepEqual(dailySummary(record).sleep_stats, nightReport);
  const status = readHealthToolResult(dir, { data_type: "current_status" });
  assert.equal(status.sleep_score, 75);
  assert.deepEqual(status.sleep_stats, nightReport);
  assert.deepEqual(readDailyToolResult(dir, { days: 1 }).summaries[0].sleep_stats, nightReport);
  assert.deepEqual(readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_stats_list, [napReport, nightReport]);

  // 老客户端只有报告 timestamp 也能对应会话；清醒阶段构成的小睡沿用同一判据。
  const legacyRecord = structuredClone(record);
  legacyRecord.sleep_stats.forEach((report) => delete report.fall_asleep_time);
  legacyRecord.sleep_sessions[1].stages[0].stage = "awake";
  assert.equal(dailySummary(legacyRecord).sleep_score, 75);
  assert.equal(dailySummary({ ...record, sleep_stats: [napReport] }).sleep_stats, null);
  assert.equal(dailySummary({ date, sleep_stats: [nightReport, { ...napReport, sleep_score: undefined }] }).sleep_score, 75,
    "report-only historical days retain the scored report when a later report carries no score");
  const unscoredNight = { ...nightReport };
  delete unscoredNight.sleep_score;
  const unscoredNap = { ...napReport };
  delete unscoredNap.sleep_score;
  assert.equal(dailySummary({ ...record, sleep_stats: [unscoredNight, napReport] }).sleep_score, null,
    "a recognized night without a score never borrows the nap's score");
  assert.deepEqual(dailySummary({ date, sleep_stats: [unscoredNight, unscoredNap] }).sleep_stats, unscoredNap,
    "unclassified legacy reports retain latest-report semantics");
  assert.deepEqual(dailySummary({ ...record, sleep_stats: [{ ...unscoredNight, timestamp: unscoredNight.fall_asleep_time }] }).sleep_stats,
    { ...unscoredNight, timestamp: unscoredNight.fall_asleep_time }, "a report anchored on falling asleep still matches its session");
});

test("a contained Huawei report cannot replace the full night at the same wake time", async (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  const at = (hm) => date + "T" + hm + ":00+08:00";
  const start = "2026-09-05T23:30:00+08:00";
  const full = { timestamp: at("07:30"), fall_asleep_time: start, wakeup_time: at("07:30"), sleep_score: 88, deep_part: 73, avg_hrv: 64 };
  const part = { timestamp: at("04:00"), fall_asleep_time: at("02:00"), wakeup_time: at("04:00"), sleep_score: 42, deep_part: 33, rdi: 7 };
  const nap = { timestamp: at("13:30"), fall_asleep_time: at("13:00"), wakeup_time: at("13:30") };
  const sleep = [{
    session_start_time: start, session_end_time: full.wakeup_time, duration_seconds: 470 * 60,
    stages: [
      { stage: "deep", start_time: start, end_time: at("01:00"), duration_seconds: 90 * 60 },
      { stage: "light", start_time: at("01:00"), end_time: at("06:00"), duration_seconds: 300 * 60 },
      { stage: "awake", start_time: at("06:00"), end_time: at("06:10"), duration_seconds: 10 * 60 },
      { stage: "rem", start_time: at("06:10"), end_time: at("07:30"), duration_seconds: 80 * 60 },
    ],
  }, morningSleepSpan("13:00:00", "13:30:00", "nap")];
  mergeHealthData(dir, { date, sleep, sleep_stats: [part, full, nap] });
  const { client, server } = await connectHealthMcp(dir);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  assert.deepEqual((await call("health_get_status", {})).sleep_stats, full);
  assert.deepEqual((await call("health_get_sleep", { days: 1 })).recent_sleep_stats_list, [nap, full, part]);

  // The phone sorts equal wake timestamps in falling-asleep order, sending the shorter row last.
  const sameWake = { ...part, timestamp: full.timestamp, wakeup_time: full.wakeup_time };
  mergeHealthData(dir, { date, sleep_stats: [full, sameWake, nap] });
  const status = await call("health_get_status", {});
  assert.equal(status.sleep_score, 88);
  assert.deepEqual(status.sleep_stats, full);
  const [summary] = (await call("health_get_daily", { days: 1 })).summaries;
  assert.equal(summary.date, date);
  assert.deepEqual(summary.sleep_stats, full);
  const { main_sleep_min, nap_min, duration_min, deep_min, light_min, rem_min, awake_min } = summary.sleep;
  assert.deepEqual([main_sleep_min, nap_min, duration_min], [470, 30, 500]);
  assert.deepEqual([deep_min, light_min, rem_min, awake_min], [90, 300, 80, 10]);
  const detail = await call("health_get_sleep", { days: 1 });
  assert.deepEqual(detail.recent_sleep_list.map((s) => [s.type, s.total_minutes]), [["nap", 30], ["sleep", 470]]);
  assert.deepEqual(detail.recent_sleep_stats_list, [nap, full, sameWake]);
  const raw = await call("health_get_timeseries", { days: 1, resolution: "raw", metrics: ["sleep_stats"] });
  assert.deepEqual(raw.timeseries[0].sleep_stats, [full, sameWake, nap]);

  // A break can split the stage stream while the watch still reports the whole night.
  const split = [{ start, end: at("01:30") }, { start: at("02:00"), end: at("07:30") }];
  assert.deepEqual(dailySummary({ date, sleep_sessions: split, sleep_stats: [full, sameWake] }).sleep_stats, full);
});

test("late Huawei reports use rising time for coverage and keep partial overlaps on replay", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  const end = "2026-09-06T07:30:00+08:00";
  const full = { timestamp: end, fall_asleep_time: "2026-09-05T23:30:00+08:00", rising_time: end, sleep_score: 88 };
  const part = { timestamp: end, fall_asleep_time: "2026-09-06T02:00:00+08:00", wakeup_time: end, sleep_score: 42 };
  const overlap = { timestamp: "2026-09-06T00:30:00+08:00", fall_asleep_time: "2026-09-05T23:00:00+08:00" };
  const open = { timestamp: "2026-09-06T03:00:00+08:00", fall_asleep_time: "2026-09-06T03:00:00+08:00" };
  mergeHealthData(dir, { date, sleep_stats: [part, overlap, open] });
  assert.equal(dailySummary(readDay(dir, date)).sleep_score, 42);
  for (const sleep_stats of [[full], [full, part], [part, full], [part]]) {
    const record = mergeHealthData(dir, { date, sleep_stats });
    assert.deepEqual(dailySummary(record).sleep_stats, full);
    assert.deepEqual(readDay(dir, date).sleep_stats, [overlap, open, full, part]);
  }
  const unscored = { timestamp: end, fall_asleep_time: full.fall_asleep_time, rising_time: end };
  assert.deepEqual(dailySummary({ date, sleep_stats: [part, unscored] }).sleep_stats, unscored);
});

test("historical sleep report reads collapse versions and omit physiological placeholder zeroes without rewriting data", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  const first = { timestamp: `${date}T08:46:00+08:00`, fall_asleep_time: "2026-09-05T23:00:00+08:00", sleep_score: 85 };
  const corrected = { ...first, timestamp: `${date}T09:11:00+08:00`, sleep_score: 84, avg_heart_rate: 61 };
  const zeroFields = [
    "min_heart_rate", "max_heart_rate", "avg_heart_rate", "min_heart_rate_baseline", "max_heart_rate_baseline",
    "min_oxygen_saturation", "max_oxygen_saturation", "avg_oxygen_saturation", "min_oxygen_saturation_baseline", "max_oxygen_saturation_baseline",
    "min_breath_rate", "max_breath_rate", "avg_breath_rate", "min_breath_rate_baseline", "max_breath_rate_baseline",
    "avg_hrv", "min_hrv_baseline", "max_hrv_baseline",
  ];
  const nap = {
    timestamp: `${date}T14:00:00+08:00`, fall_asleep_time: `${date}T13:00:00+08:00`,
    ...Object.fromEntries(zeroFields.map((key) => [key, 0])),
    wake_count: 0, turn_over_count: 0, heart_rate_day_to_baseline: 0, oxygen_saturation_day_to_baseline: 0,
    breath_rate_day_to_baseline: 0, hrv_day_to_baseline: 0, rdi: 0, sleep_latency: 0, snore_freq: 0,
  };
  const cleanNap = Object.fromEntries(Object.entries(nap).filter(([key]) => !zeroFields.includes(key)));
  const raw = JSON.stringify({ date, sleep_stats: [first, corrected, nap] });
  const file = path.join(dir, `${date}.json`);
  fs.writeFileSync(file, raw);
  assert.deepEqual(readHealthRecords(dir, 1, "all")[0].sleep_stats, [corrected, cleanNap]);
  assert.deepEqual(readHealthRecords(dir, 1, "sleep_stats")[0].sleep_stats, [corrected, cleanNap]);
  assert.deepEqual(readHealthToolResult(dir, { data_type: "timeseries", days: 1, resolution: "raw", metrics: ["sleep_stats"] }).timeseries[0].sleep_stats, [corrected, cleanNap]);
  assert.deepEqual(readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_stats_list, [cleanNap, corrected]);
  assert.equal(readHealthToolResult(dir, { data_type: "current_status" }).sleep_score, 84);
  assert.equal(fs.readFileSync(file, "utf8"), raw, "normalizing a read never modifies the source file");
  mergeHealthData(dir, { date, sleep_stats: [nap] });
  assert.deepEqual(readDay(dir, date).sleep_stats, [corrected, cleanNap], "the same normalization applies to old clients still uploading zeroes");
});

test("a file left duplicated by the old merge heals on the next upload", () => {
  const dir = tmpDataDir();
  // Simulate a record written by the old end|duration merge: the same night stored twice.
  fs.writeFileSync(
    path.join(dir, "2026-09-02.json"),
    JSON.stringify({
      date: "2026-09-02",
      sleep_sessions: [normalizeSleepSession(night(4, 5)), normalizeSleepSession(night(7, 8))],
    }),
  );

  // Any further upload for that date triggers the self-heal.
  mergeHealthData(dir, { date: "2026-09-02", sleep: [night(7, 8)] });

  const record = readDay(dir, "2026-09-02");
  assert.equal(record.sleep_sessions.length, 1, "pre-existing duplicates collapse to one");
  assert.equal(record.sleep.duration_min, 480);
});

// 23:00–07:00（+08:00）的一夜，中间一段 `awakeMinutes` 的清醒，之后接着睡回去；`tail` 让清醒落在末尾，
// 也就是天亮那次起床。
function nightWithWaking(awakeMinutes, { awakeAt = "2026-09-01T17:00:00Z", tail = false } = {}) {
  const awakeEnd = new Date(Date.parse(awakeAt) + awakeMinutes * 60000).toISOString();
  const stages = [
    { stage: "light", start_time: "2026-09-01T15:00:00Z", end_time: awakeAt, duration_seconds: (Date.parse(awakeAt) - Date.parse("2026-09-01T15:00:00Z")) / 1000 },
    { stage: "awake", start_time: awakeAt, end_time: awakeEnd, duration_seconds: awakeMinutes * 60 },
  ];
  if (!tail) stages.push({ stage: "light", start_time: awakeEnd, end_time: "2026-09-01T23:00:00Z", duration_seconds: (Date.parse("2026-09-01T23:00:00Z") - Date.parse(awakeEnd)) / 1000 });
  return { session_start_time: "2026-09-01T15:00:00Z", session_end_time: "2026-09-01T23:00:00Z", duration_seconds: 28800, stages };
}

function readWakeEvents(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, "wake-events.json"), "utf8")).events;
}

async function connectHealthMcp(dir) {
  const server = createHealthMcpServer(dir);
  const client = new Client({ name: "wake-notify-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

async function callWaitForWake(client, args) {
  return JSON.parse((await client.callTool({ name: "health_wait_for_wake", arguments: args })).content[0].text);
}

test("a night waking is recorded once, and re-sending the night does not make it new again", () => {
  const dir = tmpDataDir();
  mergeHealthData(dir, { sleep: [nightWithWaking(10)] });
  const first = readWakeEvents(dir);
  assert.deepEqual(first.map(({ seq, night, start, end, awake_minutes }) => ({ seq, night, start, end, awake_minutes })), [
    { seq: 1, night: "2026-09-02", start: "2026-09-01T17:00:00.000Z", end: "2026-09-01T17:10:00.000Z", awake_minutes: 10 },
  ]);

  mergeHealthData(dir, { sleep: [nightWithWaking(10)] });
  const second = readWakeEvents(dir);
  assert.equal(second.length, 1, "the same waking must not be read as a new one");
  assert.equal(second[0].seq, 1);
  assert.equal(second[0].received_at, first[0].received_at);
});

test("a night restated without its waking drops the event it used to have", () => {
  const dir = tmpDataDir();
  mergeHealthData(dir, { sleep: [nightWithWaking(10)] });
  const restated = nightWithWaking(10);
  restated.stages[1] = { ...restated.stages[1], stage: "light" };
  mergeHealthData(dir, { sleep: [restated] });
  assert.deepEqual(readWakeEvents(dir), []);
});

test("an awake stretch under the threshold is kept but never handed out", async () => {
  const dir = tmpDataDir();
  mergeHealthData(dir, { sleep: [nightWithWaking(3)] });
  assert.equal(readWakeEvents(dir).length, 1, "the threshold is applied on read, so it stays in the store");

  const { client, server } = await connectHealthMcp(dir);
  assert.deepEqual(await callWaitForWake(client, { since: 0, timeout_seconds: 0 }), { timed_out: true, since: 0, next_since: 0, events: [] });
  await client.close();
  await server.close();
});

test("the morning wake-up, and a nap, are not night wakings", async () => {
  const dir = tmpDataDir();
  mergeHealthData(dir, { sleep: [nightWithWaking(10, { tail: true })] });
  mergeHealthData(dir, {
    date: "2026-09-02",
    sleep: [{
      session_start_time: "2026-09-02T11:00:00+08:00",
      session_end_time: "2026-09-02T13:00:00+08:00",
      duration_seconds: 7200,
      stages: [
        { stage: "nap", start_time: "2026-09-02T11:00:00+08:00", end_time: "2026-09-02T11:30:00+08:00", duration_seconds: 1800 },
        { stage: "light", start_time: "2026-09-02T11:30:00+08:00", end_time: "2026-09-02T12:00:00+08:00", duration_seconds: 1800 },
        { stage: "awake", start_time: "2026-09-02T12:00:00+08:00", end_time: "2026-09-02T12:10:00+08:00", duration_seconds: 600 },
        { stage: "light", start_time: "2026-09-02T12:10:00+08:00", end_time: "2026-09-02T13:00:00+08:00", duration_seconds: 3000 },
      ],
    }],
  });

  const { client, server } = await connectHealthMcp(dir);
  assert.deepEqual((await callWaitForWake(client, { since: 0, timeout_seconds: 0 })).events, []);
  await client.close();
  await server.close();
});

test("health_wait_for_wake returns as soon as the night's data lands", async () => {
  const dir = tmpDataDir();
  const { client, server } = await connectHealthMcp(dir);
  const pending = client.callTool({ name: "health_wait_for_wake", arguments: { since: 0, timeout_seconds: 10 } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  mergeHealthData(dir, { sleep: [nightWithWaking(10)] });

  const result = JSON.parse((await pending).content[0].text);
  assert.equal(result.timed_out, false);
  assert.deepEqual(result.events.map((event) => event.awake_minutes), [10]);
  assert.equal(result.next_since, 1);
  await client.close();
  await server.close();
});

test("a call with no since waits for what arrives next, and next_since carries the cursor on", async () => {
  const dir = tmpDataDir();
  mergeHealthData(dir, { sleep: [nightWithWaking(10)] });
  const { client, server } = await connectHealthMcp(dir);
  assert.deepEqual(await callWaitForWake(client, { timeout_seconds: 0 }), { timed_out: true, since: 1, next_since: 1, events: [] }, "an event already in the store is not new");

  mergeHealthData(dir, { sleep: [nightWithWaking(12, { awakeAt: "2026-09-01T19:00:00Z" })] });
  const caught = await callWaitForWake(client, { since: 1, timeout_seconds: 0 });
  assert.equal(caught.timed_out, false);
  assert.deepEqual(caught.events.map(({ seq, awake_minutes }) => ({ seq, awake_minutes })), [{ seq: 2, awake_minutes: 12 }]);
  await client.close();
  await server.close();
});

test("health_wait_for_wake enforces max_wait_seconds and validates wake-notify.json defaults", async (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { client, server } = await connectHealthMcp(dir);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  // Huge timeout_seconds must fail fast rather than hanging for 86400s
  const huge = await Promise.race([
    client.callTool({ name: "health_wait_for_wake", arguments: { since: 0, timeout_seconds: 86400 } }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout_seconds=86400 hung instead of failing fast")), 200)),
  ]);
  assert.equal(huge.isError, true);
  assert.match(huge.content[0].text, /300/);

  // Legacy wake-notify.json without max_wait_seconds falls back cleanly to 300
  const origReadFileSync = fs.readFileSync;
  const wakeParamsPath = path.join(__dirname, "wake-notify.json");
  let mockParams = { min_awake_minutes: 5, default_wait_seconds: 50, poll_interval_seconds: 1 };
  t.mock.method(fs, "readFileSync", (filePath, ...rest) => (
    filePath === wakeParamsPath ? JSON.stringify(mockParams) : origReadFileSync.call(fs, filePath, ...rest)
  ));

  assert.deepEqual(await callWaitForWake(client, { since: 0, timeout_seconds: 0 }), { timed_out: true, since: 0, next_since: 0, events: [] });
  const overFallback = await Promise.race([
    client.callTool({ name: "health_wait_for_wake", arguments: { since: 0, timeout_seconds: 301 } }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout_seconds=301 hung under fallback limit")), 200)),
  ]);
  assert.equal(overFallback.isError, true);
  assert.match(overFallback.content[0].text, /300/);

  // Invalid config values fail explicitly instead of spin-looping
  mockParams = { min_awake_minutes: 5, default_wait_seconds: 50, max_wait_seconds: 0, poll_interval_seconds: 1 };
  const badMax = await client.callTool({ name: "health_wait_for_wake", arguments: { since: 0, timeout_seconds: 0 } });
  assert.equal(badMax.isError, true);
  assert.match(badMax.content[0].text, /max_wait_seconds/);

  mockParams = { min_awake_minutes: 5, default_wait_seconds: 50, max_wait_seconds: 60, poll_interval_seconds: 0 };
  const badPoll = await client.callTool({ name: "health_wait_for_wake", arguments: { since: 0, timeout_seconds: 1 } });
  assert.equal(badPoll.isError, true);
  assert.match(badPoll.content[0].text, /poll_interval_seconds/);
});

test("waitForWakeEvents stops immediately on AbortSignal without polling again", async (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wakeEventsFile = path.join(dir, "wake-events.json");
  const origReadFileSync = fs.readFileSync;
  let wakeReads = 0;
  t.mock.method(fs, "readFileSync", (filePath, ...rest) => {
    if (filePath === wakeEventsFile) wakeReads += 1;
    return origReadFileSync.call(fs, filePath, ...rest);
  });

  // Already-aborted signal returns immediately without reading wake-events.json
  const preAborted = new AbortController();
  preAborted.abort();
  const immediate = await waitForWakeEvents(dir, { since: 0, timeoutSeconds: 60, pollIntervalSeconds: 0.02, signal: preAborted.signal });
  assert.deepEqual(immediate, { timed_out: false, aborted: true, since: 0, next_since: 0, events: [] });
  assert.equal(wakeReads, 0);

  // Mid-wait abort terminates promptly and stops subsequent polling
  const controller = new AbortController();
  const startedAt = Date.now();
  setTimeout(() => controller.abort(), 50);
  const res = await waitForWakeEvents(dir, { since: 0, timeoutSeconds: 60, pollIntervalSeconds: 0.02, signal: controller.signal });
  const elapsedMs = Date.now() - startedAt;
  assert.deepEqual(res, { timed_out: false, aborted: true, since: 0, next_since: 0, events: [] });
  assert.ok(elapsedMs < 250, `expected abort within 250ms, took ${elapsedMs}ms`);
  const readsAtReturn = wakeReads;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(wakeReads, readsAtReturn, "must not poll wake-events.json after abort");
});

test("health_wait_for_wake stops polling on MCP cancellation and HTTP client disconnect", async (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wakeParamsPath = path.join(__dirname, "wake-notify.json");
  const wakeEventsFile = path.join(dir, "wake-events.json");
  const origReadFileSync = fs.readFileSync;
  let wakeReads = 0;
  t.mock.method(fs, "readFileSync", (filePath, ...rest) => {
    if (filePath === wakeParamsPath) {
      return JSON.stringify({ min_awake_minutes: 5, default_wait_seconds: 50, max_wait_seconds: 300, poll_interval_seconds: 0.02 });
    }
    if (filePath === wakeEventsFile) wakeReads += 1;
    return origReadFileSync.call(fs, filePath, ...rest);
  });

  // 1) MCP protocol notifications/cancelled via client signal
  const { client, server } = await connectHealthMcp(dir);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const mcpAbort = new AbortController();
  const mcpPending = client.callTool(
    { name: "health_wait_for_wake", arguments: { since: 0, timeout_seconds: 10 } },
    undefined,
    { signal: mcpAbort.signal },
  ).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 60));
  mcpAbort.abort(new Error("mcp cancel"));
  await mcpPending;
  await new Promise((resolve) => setTimeout(resolve, 30));
  const readsAfterMcpCancel = wakeReads;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(wakeReads - readsAfterMcpCancel, 0, "must stop polling after MCP cancellation");

  // 2) Express POST /mcp HTTP client disconnect
  const app = createApp({ dataDir: dir, ingestToken: "1234567890abcdef", readToken: "" });
  const httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    httpServer.closeAllConnections?.();
    return new Promise((resolve) => httpServer.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}/mcp`;
  const initRes = await fetch(baseUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "wake-http-test", version: "1" } },
    }),
  });
  assert.equal(initRes.status, 200);
  const sessionId = initRes.headers.get("mcp-session-id");

  const httpAbort = new AbortController();
  const httpPending = fetch(baseUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "health_wait_for_wake", arguments: { since: 0, timeout_seconds: 10 } },
    }),
    signal: httpAbort.signal,
  }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 60));
  httpAbort.abort(new Error("http disconnect"));
  await httpPending;
  await new Promise((resolve) => setTimeout(resolve, 40));
  const readsAfterHttpDisconnect = wakeReads;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(wakeReads - readsAfterHttpDisconnect, 0, "must stop polling after HTTP disconnect");
});

test("MCP exposes the split read tools, annotations and instructions without legacy health_read", async (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  for (const [date, total] of [["2026-09-02", 2000], ["2026-09-03", 3000], ["2026-09-04", 4000], ["2026-09-05", 5000], ["2026-09-06", 6000]]) {
    mergeHealthData(dir, { date, type: "steps", data: { total } });
  }
  mergeHealthData(dir, {
    date: "2026-09-06",
    heart_rate: [
      { timestamp: "2026-09-05T18:00:00Z", bpm: 56 },
      { timestamp: "2026-09-06T00:10:00Z", bpm: 60, resting_bpm: 58 },
      { timestamp: "2026-09-06T00:50:00Z", bpm: 80 },
    ],
    sleep: [{
      session_start_time: "2026-09-05T15:30:00Z",
      session_end_time: "2026-09-05T23:30:00Z",
      duration_seconds: 28800,
      stages: [],
    }],
    workouts: [{
      timestamp: "2026-09-06T00:10:00Z",
      end_time: "2026-09-06T00:40:00Z",
      duration_seconds: 1800,
      activity: "running",
      avg_heart_rate: 145,
      workout_load: 42,
    }],
  });
  const server = createHealthMcpServer(dir);
  const client = new Client({ name: "public-health-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  // 反幻觉契约提升至 server instructions，不再重复塞进每个工具描述。
  const instructions = client.getInstructions();
  assert.ok(typeof instructions === "string" && instructions.length > 0);
  assert.match(instructions, /deep_part/);
  assert.match(instructions, /day_to_baseline/);
  assert.match(instructions, /main_sleep_min/);
  assert.match(instructions, /sampled_vitals/);
  assert.match(instructions, /body_battery\.estimated/);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), [
    "health_get_status",
    "health_get_daily",
    "health_get_heart_rate",
    "health_get_sleep",
    "health_get_timeseries",
    "health_get_training_load",
    "health_wait_for_wake",
  ]);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  const expectedReadAnnotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const expectedProps = {
    health_get_status: ["sleep_detail"],
    health_get_daily: ["days", "include"],
    health_get_heart_rate: ["days", "detail"],
    health_get_sleep: ["days", "detail"],
    health_get_timeseries: ["from", "to", "days", "metrics", "resolution", "bucket_minutes"],
    health_get_training_load: ["days", "detail", "method", "activity"],
    health_wait_for_wake: ["since", "timeout_seconds"],
  };

  for (const tool of tools) {
    assert.ok(typeof tool.title === "string" && tool.title.length > 0, `missing title on ${tool.name}`);
    assert.ok(typeof tool.description === "string" && tool.description.length > 0, `missing description on ${tool.name}`);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), expectedProps[tool.name], `unexpected schema keys on ${tool.name}`);
    for (const [param, schema] of Object.entries(tool.inputSchema.properties)) {
      assert.ok(typeof schema.description === "string" && schema.description.length > 0, `missing description on ${tool.name}.${param}`);
    }
    if (tool.name === "health_wait_for_wake") {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    } else {
      assert.deepEqual(tool.annotations, expectedReadAnnotations, `unexpected annotations on ${tool.name}`);
    }
  }
  assert.equal(byName.health_get_daily.inputSchema.properties.include.minItems, 1);
  assert.equal(byName.health_get_timeseries.inputSchema.properties.metrics.minItems, 1);

  // 1. health_get_status
  const statusDefault = JSON.parse((await client.callTool({ name: "health_get_status", arguments: {} })).content[0].text);
  assert.equal(statusDefault.data_type, "current_status");
  assert.equal(statusDefault.today_steps, 6000);
  assert.equal(statusDefault.latest_sleep.sampled_vitals.hr_curve, undefined);
  const statusCurve = JSON.parse((await client.callTool({ name: "health_get_status", arguments: { sleep_detail: "curve" } })).content[0].text);
  assert.ok(Array.isArray(statusCurve.latest_sleep.sampled_vitals.hr_curve));

  // 2. health_get_daily
  const dailyDefaultRaw = (await client.callTool({ name: "health_get_daily", arguments: { days: 5 } })).content[0].text;
  assert.equal(dailyDefaultRaw.includes("\n  "), false, "MCP responses use compact JSON");
  const dailyDefault = JSON.parse(dailyDefaultRaw);
  assert.equal(dailyDefault.data_type, "daily");
  assert.deepEqual(dailyDefault.include, ["summary"]);
  assert.equal(dailyDefault.summaries.length, 5);
  assert.equal(dailyDefault.summaries.at(-1).sleep.duration_min, 480);
  assert.equal(dailyDefault.recent_workout_list, undefined);
  assert.equal(dailyDefault.body_battery, undefined);

  const dailyAll = JSON.parse((await client.callTool({
    name: "health_get_daily",
    arguments: { days: 1, include: ["summary", "workouts", "body_battery"] },
  })).content[0].text);
  assert.deepEqual(dailyAll.include, ["summary", "workouts", "body_battery"]);
  assert.equal(dailyAll.summaries.length, 1);
  assert.equal(dailyAll.recent_workout_list.length, 1);
  assert.ok(dailyAll.body_battery && typeof dailyAll.body_battery === "object");

  const dailyWorkoutsOnly = JSON.parse((await client.callTool({
    name: "health_get_daily",
    arguments: { days: 1, include: ["workouts"] },
  })).content[0].text);
  assert.equal(dailyWorkoutsOnly.summaries, undefined);
  assert.equal(dailyWorkoutsOnly.recent_workout_list.length, 1);

  // 3. health_get_heart_rate
  const hrHourly = JSON.parse((await client.callTool({
    name: "health_get_heart_rate",
    arguments: { days: 1, detail: "hourly" },
  })).content[0].text);
  assert.equal(hrHourly.data_type, "heart_rate");
  assert.equal(Object.hasOwn(hrHourly, "time_range"), false);
  assert.equal(hrHourly.detail, "hourly");
  assert.equal(hrHourly.hourly_summaries.length, 2);

  // 4. health_get_sleep
  const sleepSummary = JSON.parse((await client.callTool({
    name: "health_get_sleep",
    arguments: { days: 1, detail: "summary" },
  })).content[0].text);
  assert.equal(sleepSummary.data_type, "sleep");
  assert.equal(Object.hasOwn(sleepSummary, "time_range"), false);
  assert.equal(sleepSummary.recent_sleep_list.length, 1);
  assert.equal(sleepSummary.recent_sleep_list[0].sampled_vitals.hr_curve, undefined);
  const sleepCurve = JSON.parse((await client.callTool({
    name: "health_get_sleep",
    arguments: { days: 1 },
  })).content[0].text);
  assert.ok(Array.isArray(sleepCurve.recent_sleep_list[0].sampled_vitals.hr_curve));

  // 5. health_get_timeseries + Zod schema-level mutual exclusion check
  const tsAuto = JSON.parse((await client.callTool({
    name: "health_get_timeseries",
    arguments: { from: "2026-09-06 08:00", to: "2026-09-06 09:00", metrics: ["heart_rate"] },
  })).content[0].text);
  assert.equal(tsAuto.data_type, "timeseries");
  assert.equal(Object.hasOwn(tsAuto, "time_range"), false);
  assert.equal(Object.hasOwn(tsAuto, "intraday"), false);
  assert.ok(Array.isArray(tsAuto.timeseries));
  assert.equal(tsAuto.resolution, "auto");
  assert.equal(tsAuto.step_min, 1);
  const tsRaw = JSON.parse((await client.callTool({
    name: "health_get_timeseries",
    arguments: { from: "2026-09-06 08:00", to: "2026-09-06 09:00", metrics: ["heart_rate"], resolution: "raw" },
  })).content[0].text);
  assert.equal(tsRaw.data_type, "timeseries");
  assert.equal(Object.hasOwn(tsRaw, "intraday"), false);
  assert.ok(Array.isArray(tsRaw.timeseries));
  assert.equal(tsRaw.resolution, "raw");
  assert.equal(tsRaw.step_min, null);
  const tsConflict = await client.callTool({
    name: "health_get_timeseries",
    arguments: { days: 1, resolution: "raw", bucket_minutes: 15 },
  });
  assert.equal(tsConflict.isError, true);
  assert.match(tsConflict.content[0].text, /Input validation error.*bucket_minutes cannot be used when resolution is raw/s);

  // 6. health_get_training_load
  const tlWorkouts = JSON.parse((await client.callTool({
    name: "health_get_training_load",
    arguments: { days: 1, detail: "workouts", method: "device_load", activity: "running" },
  })).content[0].text);
  assert.equal(tlWorkouts.data_type, "training_load");
  assert.equal(Object.hasOwn(tlWorkouts, "time_range"), false);
  assert.equal(tlWorkouts.training_load.method, "device_load");
  assert.equal(tlWorkouts.training_load.activity, "running");
  assert.equal(tlWorkouts.training_load.workouts.length, 1);

  await client.close();
  await server.close();
});

test("MCP registers health resources, day template and workflow prompts", async (t) => {
  freezeClock(t, "2026-09-06T09:00:00+08:00");
  const dir = tmpDataDir();
  storeCycleConfig(dir, { enabled: true, last_start: "2026-09-04", cycle_length_days: 28, cycle_period_days: 5, last_confirmed: "2026-09-06" });
  mergeHealthData(dir, {
    date: "2026-09-05",
    type: "steps",
    data: { total: 4200 },
  });
  mergeHealthData(dir, {
    date: "2026-09-06",
    type: "steps",
    data: { total: 6800 },
    workouts: [{
      timestamp: "2026-09-06T07:00:00+08:00",
      end_time: "2026-09-06T07:35:00+08:00",
      activity: "running",
      duration_seconds: 2100,
      avg_heart_rate: 152,
      workout_load: 64,
    }],
  });
  mergeHealthData(dir, {
    date: "2026-09-06",
    type: "heart_rate",
    data: { resting: 54, samples: [{ ts: "2026-09-06T08:50:00+08:00", bpm: 66 }] },
  });

  const server = createHealthMcpServer(dir);
  const client = new Client({ name: "resources-prompts-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  // 1. Static resources + ResourceTemplate listing
  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((item) => item.uri), [
    "health://profile",
    "health://status/latest",
    "health://semantics",
    "health://day/2026-09-06",
    "health://day/2026-09-05",
  ]);
  const { resourceTemplates } = await client.listResourceTemplates();
  assert.equal(resourceTemplates.length, 1);
  assert.equal(resourceTemplates[0].uriTemplate, "health://day/{date}");
  assert.equal(resourceTemplates[0].mimeType, "application/json");

  // 2. health://profile (absent -> null, present -> profile object)
  const emptyProfileRes = await client.readResource({ uri: "health://profile" });
  assert.equal(emptyProfileRes.contents[0].mimeType, "application/json");
  assert.equal(JSON.parse(emptyProfileRes.contents[0].text), null);
  mergeHealthData(dir, { date: "2026-09-06", profile: { height_cm: 175, weight_kg: 68, gender: "male" } });
  const profileRes = await client.readResource({ uri: "health://profile" });
  assert.deepEqual(JSON.parse(profileRes.contents[0].text), { height_cm: 175, weight_kg: 68, gender: "male" });

  // 3. health://status/latest matches health_get_status
  const statusRes = await client.readResource({ uri: "health://status/latest" });
  assert.equal(statusRes.contents[0].mimeType, "application/json");
  const statusData = JSON.parse(statusRes.contents[0].text);
  const statusTool = JSON.parse((await client.callTool({ name: "health_get_status", arguments: {} })).content[0].text);
  assert.deepEqual(statusData, statusTool);

  // 4. health://semantics returns markdown with anti-hallucination rules
  const semanticsRes = await client.readResource({ uri: "health://semantics" });
  assert.equal(semanticsRes.contents[0].mimeType, "text/markdown");
  assert.match(semanticsRes.contents[0].text, /deep_part/);
  assert.match(semanticsRes.contents[0].text, /day_to_baseline/);
  assert.match(semanticsRes.contents[0].text, /main_sleep_min/);
  assert.match(semanticsRes.contents[0].text, /sampled_vitals/);
  assert.match(semanticsRes.contents[0].text, /body_battery\.estimated/);

  // 5. health://day/{date} structured summary + completion + validation
  const dayRes = await client.readResource({ uri: "health://day/2026-09-06" });
  assert.equal(dayRes.contents[0].mimeType, "application/json");
  const dayData = JSON.parse(dayRes.contents[0].text);
  assert.equal(dayData.date, "2026-09-06");
  assert.equal(dayData.summary.steps, 6800);
  assert.equal(dayData.summary.resting_hr, 54);
  assert.equal(dayData.workouts.length, 1);
  assert.equal(dayData.workouts[0].type, "running");
  assert.deepEqual(dayData.cycle, { period_day: 3, confirmed: true });

  const completion = await client.complete({
    ref: { type: "ref/resource", uri: "health://day/{date}" },
    argument: { name: "date", value: "2026-09-" },
  });
  assert.deepEqual(completion.completion.values, ["2026-09-06", "2026-09-05"]);

  await assert.rejects(client.readResource({ uri: "health://day/2026-09-01" }), /No health data for 2026-09-01/);
  await assert.rejects(client.readResource({ uri: "health://day/2026-02-30" }), /date must be YYYY-MM-DD/);

  // 6. Prompts: list + get with and without optional arguments
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((item) => item.name), [
    "morning_briefing",
    "weekly_training_report",
    "sleep_deep_dive",
  ]);
  const promptByName = Object.fromEntries(prompts.map((item) => [item.name, item]));
  assert.equal(promptByName.morning_briefing.arguments, undefined);
  assert.deepEqual(promptByName.weekly_training_report.arguments.map((a) => ({ name: a.name, required: a.required })), [
    { name: "activity", required: false },
  ]);
  assert.deepEqual(promptByName.sleep_deep_dive.arguments.map((a) => ({ name: a.name, required: a.required })), [
    { name: "date", required: false },
  ]);

  const morning = await client.getPrompt({ name: "morning_briefing" });
  const morningText = morning.messages[0].content.text;
  assert.match(morningText, /health_get_status/);
  assert.match(morningText, /health_get_sleep\(days: 3\)/);
  assert.match(morningText, /health_get_daily\(days: 3\)/);

  const weeklyAll = await client.getPrompt({ name: "weekly_training_report", arguments: {} });
  assert.match(weeklyAll.messages[0].content.text, /health_get_training_load\(days: 28, detail: "workouts"\)/);
  assert.match(weeklyAll.messages[0].content.text, /health_get_daily\(days: 7\)/);

  const weeklyRun = await client.getPrompt({ name: "weekly_training_report", arguments: { activity: "running" } });
  assert.match(weeklyRun.messages[0].content.text, /activity: "running"/);

  const weeklyQuoted = await client.getPrompt({ name: "weekly_training_report", arguments: { activity: 'trail "run"' } });
  assert.ok(weeklyQuoted.messages[0].content.text.includes('activity: "trail \\"run\\""'));

  const sleepLatest = await client.getPrompt({ name: "sleep_deep_dive", arguments: {} });
  assert.match(sleepLatest.messages[0].content.text, /health_get_sleep\(days: 3, detail: "curve"\)/);
  assert.match(sleepLatest.messages[0].content.text, /health_get_timeseries/);

  const sleepDate = await client.getPrompt({ name: "sleep_deep_dive", arguments: { date: "2026-09-06" } });
  assert.match(sleepDate.messages[0].content.text, /health:\/\/day\/2026-09-06/);
  assert.match(sleepDate.messages[0].content.text, /detail: "curve"/);

  await assert.rejects(
    client.getPrompt({ name: "sleep_deep_dive", arguments: { date: "2026-02-30" } }),
    /date must be YYYY-MM-DD/,
  );

  await client.close();
  await server.close();
});

test("cycle endpoint stores and clears independent cycle context", async (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const app = createApp({ dataDir: dir, ingestToken: "1234567890abcdef" });
  const listener = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => listener.once("listening", resolve));
  const base = `http://127.0.0.1:${listener.address().port}`;
  const config = { enabled: true, last_start: "2026-09-01", cycle_length_days: 28, cycle_period_days: 5, last_confirmed: "2026-09-05" };
  let response = await fetch(`${base}/cycle`, { method: "POST", headers: { authorization: "Bearer 1234567890abcdef", "content-type": "application/json" }, body: JSON.stringify(config) });
  assert.equal(response.status, 200);
  mergeHealthData(dir, { date: "2026-09-05", type: "steps", data: { total: 100 } });
  const result = require("./health-server").readHealthRecords(dir, 2, "all");
  assert.deepEqual(result.find((record) => record.date === "2026-09-05").cycle, { period_day: 5, confirmed: true });
  response = await fetch(`${base}/cycle`, { method: "POST", headers: { authorization: "Bearer 1234567890abcdef", "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
  assert.equal(response.status, 200);
  assert.equal(fs.existsSync(path.join(dir, "cycle.json")), false);
  await new Promise((resolve) => listener.close(resolve));
});

const confirmedCycle = {
  enabled: true,
  last_start: "2026-09-01",
  cycle_length_days: 28,
  cycle_period_days: 5,
  last_confirmed: "2026-09-05",
};

test("cycle context includes only period days and the three-day warning", () => {
  assert.deepEqual(cycleContextForDate(confirmedCycle, "2026-09-01"), { period_day: 1, confirmed: true });
  assert.deepEqual(cycleContextForDate(confirmedCycle, "2026-09-05"), { period_day: 5, confirmed: true });
  assert.equal(cycleContextForDate(confirmedCycle, "2026-09-06"), null);
  assert.deepEqual(cycleContextForDate(confirmedCycle, "2026-09-26"), { days_until_period: 3, confirmed: true });
});

test("cycle annotations are dynamic and never written into day files", () => {
  const dir = tmpDataDir();
  fs.writeFileSync(path.join(dir, "2026-09-05.json"), JSON.stringify({ date: "2026-09-05", steps: { total: 8234 } }));
  storeCycleConfig(dir, confirmedCycle);
  const records = readHealthRecords(dir, 1, "all", new Date("2026-09-05T12:00:00+08:00"));
  assert.deepEqual(records[0].cycle, { period_day: 5, confirmed: true });
  assert.equal(readDay(dir, "2026-09-05").cycle, undefined);
});

test("step buckets are stored as a series and sum to the day total", () => {
  const dir = tmpDataDir();
  const date = "2026-09-02";
  const at = (hour, minute) => `${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00+08:00`;
  mergeHealthData(dir, { date, steps: [
    { timestamp: at(8, 0), value: 100 },
    { timestamp: at(8, 5), value: 250 },
  ] });
  // A later upload re-sends the day from local midnight, so the still-growing last bucket arrives
  // again with more steps in it.
  mergeHealthData(dir, { date, steps: [
    { timestamp: at(8, 0), value: 100 },
    { timestamp: at(8, 5), value: 320 },
  ] });

  const record = readDay(dir, date);
  assert.equal(record.steps.samples.length, 2, "the same bucket must overwrite, not append");
  assert.equal(record.steps.total, 420, "the total follows the corrected bucket");
  assert.equal(dailySummary(record).steps, 420);
});

test("a re-sent heart rate reading replaces the one stored for its minute", () => {
  const dir = tmpDataDir();
  const date = "2026-09-02";
  // 08:17 upload: the watch reported 72 for the minute that began at 08:15.
  mergeHealthData(dir, { date, heart_rate: [{ timestamp: `${date}T08:15:00+08:00`, bpm: 72 }] });
  // 08:47 upload: that same minute comes back corrected, with the day from local midnight.
  mergeHealthData(dir, { date, heart_rate: [{ timestamp: `${date}T08:15:00+08:00`, bpm: 110 }] });

  const record = readDay(dir, date);
  assert.equal(record.heart_rate.samples.length, 1, "the same minute must overwrite, not append");
  assert.equal(record.heart_rate.samples[0].bpm, 110, "the corrected reading wins over the early one");
  assert.equal(record.heart_rate.avg, 110);
});

test("a full day of one-minute heart rate readings is kept whole", () => {
  const dir = tmpDataDir();
  const date = "2026-09-02";
  const at = (i) => `${date}T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00+08:00`;
  // The watch now reports heart rate once a minute, so a day holds 1440 readings rather than 288.
  // The app sends the day from local midnight, which bounds the array; nothing may cap it.
  const heartRate = [];
  for (let i = 0; i < 1440; i += 1) heartRate.push({ timestamp: at(i), bpm: 60 + (i % 40) });
  mergeHealthData(dir, { date, heart_rate: heartRate });

  const record = readDay(dir, date);
  assert.equal(record.heart_rate.samples.length, 1440, "the whole day must survive the merge");
  assert.equal(record.heart_rate.samples[0].ts, at(0), "the earliest reading of the day is still there");
});

test("extra readings merge by timestamp and feed the daily summary", () => {
  const dir = tmpDataDir();
  const date = "2026-09-02";
  mergeHealthData(dir, {
    date,
    spo2: [
      { timestamp: `${date}T08:00:00+08:00`, value: 96 },
      { timestamp: `${date}T09:00:00+08:00`, value: 98 },
    ],
    stress: [{ timestamp: `${date}T08:00:00+08:00`, value: 40, level: 2 }],
    hrv: [{ timestamp: `${date}T08:00:00+08:00`, value: 42 }],
    temperature: [{ timestamp: `${date}T08:00:00+08:00`, value: 36.5 }],
    resting_heart_rate: [{ timestamp: `${date}T08:00:00+08:00`, value: 55 }],
    steps: { total: 8000 },
    active_calories: { total: 320 },
    distance: { total: 4200 },
    sleep_stats: [{ timestamp: `${date}T07:00:00+08:00`, sleep_score: 88 }],
    emotions: [{ timestamp: `${date}T10:00:00+08:00`, status: 2 }],
    sleep_apnea: [{ timestamp: `${date}T03:00:00+08:00`, level: 1 }],
  });
  // A re-sent window corrects the reading in place, and a corrected (smaller) total replaces the
  // stored one instead of being pinned by Math.max.
  mergeHealthData(dir, {
    date,
    spo2: [{ timestamp: `${date}T08:00:00+08:00`, value: 97 }],
    steps: { total: 3000 },
    active_calories: { total: 300 },
    distance: { total: 4000 },
  });

  const record = readDay(dir, date);
  assert.equal(record.spo2.samples.length, 2, "the same timestamp must overwrite, not append");
  assert.equal(record.spo2.samples[0].value, 97);
  assert.equal(record.active_calories.total, 300, "a corrected total replaces the larger one");
  assert.equal(record.steps.total, 3000, "steps follow the same replace-on-correction rule");
  assert.equal(record.distance.total, 4000);
  assert.equal(record.sleep_stats.length, 1, "a night is stored once");
  assert.equal(record.sleep_stats[0].sleep_score, 88);

  const summary = dailySummary(record);
  assert.equal(summary.spo2_avg, 97.5);
  assert.equal(summary.stress_avg, 40);
  assert.equal(summary.hrv_avg, 42);
  assert.equal(summary.temperature_avg, 36.5);
  assert.equal(summary.resting_hr, 55);
  assert.equal(summary.distance_m, 4000);
  assert.equal(summary.sleep_score, 88);
});

test("current status surfaces the latest extra reading", () => {
  const dir = tmpDataDir();
  const today = formatLocalDate(new Date());
  mergeHealthData(dir, {
    date: today,
    spo2: [{ timestamp: `${today}T08:00:00+08:00`, value: 96 }, { timestamp: `${today}T09:00:00+08:00`, value: 97 }],
    stress: [{ timestamp: `${today}T08:00:00+08:00`, value: 40 }],
    hrv: [{ timestamp: `${today}T08:00:00+08:00`, value: 42 }],
    temperature: [{ timestamp: `${today}T08:00:00+08:00`, value: 36.5 }],
    sleep_stats: [{ timestamp: `${today}T07:00:00+08:00`, sleep_score: 88 }],
  });

  const status = readHealthToolResult(dir, { data_type: "current_status" });
  assert.equal(status.spo2, 97, "the newest reading wins");
  assert.equal(status.stress, 40);
  assert.equal(status.hrv, 42);
  assert.equal(status.temperature, 36.5);
  assert.equal(status.sleep_score, 88);
});

test("the night's report reads back whole, not just its score", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const today = formatLocalDate(new Date());
  // What the app sends: the watch's own field names, with everything it did not report left out.
  mergeHealthData(dir, {
    date: today,
    sleep_stats: [{
      timestamp: `${today}T07:00:00+08:00`,
      sleep_score: 88,
      bed_time: `${today}T22:40:00+08:00`,
      fall_asleep_time: `${today}T23:12:00+08:00`,
      wakeup_time: `${today}T07:00:00+08:00`,
      rising_time: `${today}T07:05:00+08:00`,
      sleep_efficiency: 92,
      sleep_latency: 12,
      deep_part: 21,
      min_hrv_baseline: 35,
      hrv_day_to_baseline: 7,
      sleep_version: 2,
    }],
  });
  // A day the watch sent no report for carries null, not an empty object.
  mergeHealthData(dir, { date: "2026-09-05", steps: { total: 1000 } });

  const summaries = readDailyToolResult(dir, { days: 1 }).summaries;
  assert.deepEqual(summaries[0].sleep_stats, readDay(dir, today).sleep_stats[0], "the report goes out as it was sent");
  assert.equal(summaries[0].sleep_stats.fall_asleep_time, `${today}T23:12:00+08:00`);
  assert.equal(summaries[0].sleep_stats.min_hrv_baseline, 35);
  assert.equal(summaries[0].sleep_stats.sleep_version, 2);
  assert.equal(summaries[0].sleep_score, 88, "the single-figure field stays for its existing readers");
  assert.equal(dailySummary(readDay(dir, "2026-09-05")).sleep_stats, null);

  const status = readHealthToolResult(dir, { data_type: "current_status" });
  assert.deepEqual(status.sleep_stats, readDay(dir, today).sleep_stats[0]);
});

test("workouts merge by start time and read back on their own", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const date = "2026-09-06";
  const run = {
    timestamp: `${date}T07:30:00+08:00`,
    activity: "running",
    name: "Morning run",
    end_time: `${date}T08:05:00+08:00`,
    duration_seconds: 2100,
    distance_m: 5200,
    calories: 310,
    avg_heart_rate: 148,
    steps: 4900,
  };
  mergeHealthData(dir, { date, workouts: [run] });
  // A re-send of the same workout, corrected by the watch, replaces it in place.
  mergeHealthData(dir, { date, workouts: [{ ...run, distance_m: 5150 }] });

  const record = readDay(dir, date);
  assert.equal(record.workouts.length, 1, "the same start time must overwrite, not append");
  assert.equal(record.workouts[0].distance_m, 5150);

  const result = readDailyToolResult(dir, { days: 1, include: ["workouts"] });
  assert.deepEqual(result.recent_workout_list, [{
    type: "running",
    name: "Morning run",
    start: "9/6 07:30",
    end: "9/6 08:05",
    duration_minutes: 35,
    duration_text: "0h 35min",
    distance_m: 5150,
    calories: 310,
    avg_heart_rate: 148,
    steps: 4900,
  }]);
});

test("a workout reads back with its zones and the watch's own figures", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, {
    date: "2026-09-06",
    workouts: [{
      timestamp: "2026-09-06T07:30:00+08:00",
      activity: "indoor_walking",
      end_time: "2026-09-06T08:05:00+08:00",
      duration_seconds: 2100,
      max_heart_rate: 153,
      min_heart_rate: 91,
      workout_load: 19,
      aerobic_training_effect: 1.3,
      recovery_time_hours: 8,
      hr_zone_fat_burn_seconds: 110,
      hr_zone_aerobic_seconds: 1005,
      hr_zone_extreme_seconds: 0,
      avg_pace_seconds_km: 906.8,
      avg_step_rate_spm: 74,
      // A metric the watch never reports, on a row that somehow carries one.
      avg_ground_contact_ms: 248,
    }],
  });

  const [workout] = readDailyToolResult(dir, { days: 1, include: ["workouts"] }).recent_workout_list;

  assert.equal(workout.end, "9/6 08:05");
  assert.equal(workout.max_heart_rate, 153);
  assert.equal(workout.min_heart_rate, 91);
  assert.equal(workout.workout_load, 19);
  assert.equal(workout.aerobic_training_effect, 1.3);
  assert.equal(workout.recovery_time_hours, 8);
  assert.equal(workout.avg_pace_seconds_km, 906.8);
  assert.equal(workout.avg_step_rate_spm, 74);
  // The watch split the workout across all five zones, so zero time in one of them is a reading.
  assert.equal(workout.hr_zone_extreme_seconds, 0);
  // A zone the watch did not split stays out of the answer.
  assert.equal(workout.hr_zone_warm_up_seconds, undefined);
  // And so does a metric it has no sensor for, however the row came to hold one.
  assert.equal(workout.avg_ground_contact_ms, undefined);
});

test("a workout the watch reported no numbers for reads as its span alone", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, {
    date: "2026-09-06",
    workouts: [{
      timestamp: "2026-09-06T18:00:00+08:00",
      activity: "walking",
      end_time: "2026-09-06T18:20:00+08:00",
      duration_seconds: 1200,
    }],
  });

  const result = readDailyToolResult(dir, { days: 1, include: ["workouts"] });
  assert.deepEqual(Object.keys(result.recent_workout_list[0]).sort(), ["duration_minutes", "duration_text", "end", "start", "type"]);
});

test("series returns the day's timestamped readings and sleep stages unaggregated", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, {
    date: "2026-09-06",
    stress: [{ timestamp: "2026-09-06T08:00:00+08:00", value: 40, level: 2 }],
    hrv: [{ timestamp: "2026-09-06T08:00:00+08:00", value: 42 }],
    sleep_stats: [{ timestamp: "2026-09-06T07:00:00+08:00", sleep_score: 88, bed_time: "2026-09-05T22:40:00+08:00" }],
    emotions: [{ timestamp: "2026-09-06T10:00:00+08:00", last_timestamp: "2026-09-06T09:55:00+08:00", status: 2, valence: 3, arousal: 4 }],
    sleep_apnea: [{ timestamp: "2026-09-06T03:00:00+08:00", last_timestamp: "2026-09-06T02:55:00+08:00", level: 1 }],
    sleep: [{
      session_start_time: "2026-09-05T15:30:00Z",
      session_end_time: "2026-09-05T23:30:00Z",
      duration_seconds: 28800,
      stages: [{ start_time: "2026-09-05T15:30:00Z", end_time: "2026-09-05T16:00:00Z", duration_seconds: 1800, stage: "deep" }],
    }],
  });
  mergeHealthData(dir, { date: "2026-09-05", steps: { total: 1000 } });

  const result = readHealthToolResult(dir, {
    data_type: "timeseries",
    days: 2,
    resolution: "raw",
    metrics: ["heart_rate", "stress", "hrv", "sleep_sessions", "sleep_stats", "emotions", "sleep_apnea"],
  });
  assert.equal(result.data_type, "timeseries");
  const [prevDay, day] = result.timeseries;
  assert.equal(prevDay.date, "2026-09-05");
  assert.equal(day.date, "2026-09-06");
  assert.deepEqual(day.stress, [{ ts: "2026-09-06T08:00:00+08:00", value: 40, level: 2 }]);
  assert.deepEqual(day.hrv, [{ ts: "2026-09-06T08:00:00+08:00", value: 42 }]);
  assert.equal(day.heart_rate, undefined, "a series the day holds no readings for stays absent");
  assert.deepEqual(day.sleep_sessions[0].stages, [{ stage: "deep", start: "2026-09-05T15:30:00.000Z", end: "2026-09-05T16:00:00.000Z", duration_seconds: 1800 }]);
  assert.equal(day.sleep_sessions[0].session_key, undefined, "the storage dedup key is not part of the series");
  // The readings the day file keeps as whole objects travel with the series, under the watch's names.
  assert.deepEqual(day.sleep_stats, [{ timestamp: "2026-09-06T07:00:00+08:00", sleep_score: 88, bed_time: "2026-09-05T22:40:00+08:00" }]);
  assert.deepEqual(day.emotions[0], { timestamp: "2026-09-06T10:00:00+08:00", last_timestamp: "2026-09-06T09:55:00+08:00", status: 2, valence: 3, arousal: 4 });
  assert.deepEqual(day.sleep_apnea[0], { timestamp: "2026-09-06T03:00:00+08:00", last_timestamp: "2026-09-06T02:55:00+08:00", level: 1 });
  assert.equal(prevDay.emotions, undefined, "a day the watch reported none for carries none");
  assert.equal(prevDay.sleep_stats, undefined);
});

test("invalid calendar dates are rejected and repeated clear stays successful", () => {
  const dir = tmpDataDir();
  assert.throws(() => storeCycleConfig(dir, { ...confirmedCycle, last_start: "2026-02-30" }), /last_start/);
  storeCycleConfig(dir, confirmedCycle);
  assert.deepEqual(storeCycleConfig(dir, { enabled: false }), { enabled: false });
  assert.deepEqual(storeCycleConfig(dir, { enabled: false }), { enabled: false });
  assert.equal(fs.existsSync(path.join(dir, "cycle.json")), false);
});

// Body battery: the walk runs on constructed minute series, so each rule shows on its own against the
// shipped parameter file.
// 最大心率搬到了身体电量和训练负荷共用的 heart-rate.json，TRIMP 系数来自 training-load.json；
// walkBodyBattery 收到的仍是合并后的参数。
const BB_TRIMP = readJson("training-load.json");
const BB_PARAMS = {
  ...readJson("body-battery.json"),
  ...readJson("heart-rate.json"),
  trimp_coefficient_a: BB_TRIMP.trimp_coefficient_a,
  trimp_coefficient_b: BB_TRIMP.trimp_coefficient_b,
};
const BB_T0 = Date.parse("2026-09-01T23:00:00+08:00");
const at = (minute) => BB_T0 + minute * 60000;

function readings(from, to, step, value) {
  const list = [];
  for (let minute = from; minute <= to; minute += step) list.push([at(minute), value]);
  return list;
}

function batteryInputs({ heartRate, workoutHeartRate = [], heartRateCoverage = [], stress = [], steps = [], sleeps, restingByDate = new Map([["2026-09-01", 50], ["2026-09-02", 50]]) }) {
  // walk 收的是阶段列表。`awake` 只是「整段都在清醒」这一种会话的简写，写上就是单个清醒阶段。
  const withStages = sleeps.map(({ awake = [], stages = [], ...session }) => ({
    ...session,
    stages: [...awake.map(([from, to]) => [from, to, "awake_min"]), ...stages],
  }));
  return { heartRate, workoutHeartRate, heartRateCoverage, stress, steps, restingByDate, sleeps: withStages, observedMaxHeartRate: 0 };
}

// 默认 floor=0 的独立解析期望；同速区间任意切分都应得到相同结果。
// 每段是 [分钟数, 未乘阻尼的充电速率]，floor=1 则是恒速充电。
function chargeFor(segments, level = BB_PARAMS.initial_level, params = BB_PARAMS) {
  for (const [minutes, rate] of segments) {
    level += params.charge_saturation_floor === 1 ? rate * minutes
      : Math.max(0, params.charge_saturation_target - level) * -Math.expm1(-rate * minutes / (params.charge_saturation_target - params.min_level));
  }
  return level;
}
// 纯耗电（c = 0）下跨低位阻尼拐点 K 的独立解析期望；同速区间任意切分都应得到相同结果。
function drainFor(segments, level = BB_PARAMS.initial_level, params = BB_PARAMS) {
  const M = params.min_level;
  const S = Math.min(params.max_level, Math.max(M, params.charge_saturation_target));
  const K = Math.min(S, Math.max(M, params.drain_damping_knee));
  const fd = params.drain_damping_floor;
  const h1 = K > M ? (1 - fd) / (K - M) : 0;
  for (const [minutes, rate] of segments) {
    let tau = minutes;
    if (tau <= 0 || rate <= 0 || level <= M) continue;
    if (level > K) {
      const toKnee = (level - K) / rate;
      if (toKnee >= tau) {
        level -= rate * tau;
        continue;
      }
      level = K;
      tau -= toKnee;
    }
    if (h1 === 0 || fd === 1) {
      level = Math.max(M, level - rate * tau);
    } else {
      const H = fd + h1 * (level - M);
      const a = -rate * h1;
      const tFloor = fd > 0 ? Math.log(fd / H) / a : Infinity;
      level = tau >= tFloor ? M : Math.max(M, level + (H / h1) * Math.expm1(a * tau));
    }
  }
  return level;
}
// 独立 Banister TRIMP 活动耗电速率（未乘疲劳倍率），与 low_intensity_drain_per_minute 取大。
function trimpDrain(reserve, params = BB_PARAMS) {
  const r = Math.min(1, Math.max(0, reserve));
  const trimp = r > params.activity_reserve_threshold
    ? params.activity_trimp_drain_scale * r * params.trimp_coefficient_a * Math.exp(params.trimp_coefficient_b * r)
    : 0;
  return Math.max(params.low_intensity_drain_per_minute, trimp);
}
// 独立睡眠结构质量乘子 M_quality（asleepMin >= 60 且含深睡/REM 分期时生效）。
function sleepQualityMultiplier(deepMin, remMin, lightMin, spanMin, params = BB_PARAMS) {
  const asleepMin = deepMin + remMin + lightMin;
  if (!(deepMin > 0 || remMin > 0) || asleepMin < 60) return 1;
  const efficiency = asleepMin / Math.max(asleepMin, spanMin);
  const restorative = (deepMin + remMin) / asleepMin;
  const effNorm = Math.min(0.7, Math.max(-1, (efficiency - 0.93) / 0.10));
  const stageNorm = Math.min(0.8, Math.max(-1, (Math.min(restorative, 0.55) - 0.42) / 0.16));
  const q = Math.min(1, Math.max(-1, 0.55 * effNorm + 0.45 * stageNorm));
  return 1 + q * params.sleep_quality_swing;
}
const minuteSegments = (count, rate) => Array.from({ length: count }, () => [1, rate]);
// contributions 按 0.1 取整后给出，比对时的容差取半个取整步长。
const nearRounded1 = (actual, expected) => assert.ok(Math.abs(actual - expected) <= 0.05 + 1e-9, `实际 ${actual}，预期 ${expected}`);
const nearWithin = (actual, expected, tolerance) => assert.ok(Math.abs(actual - expected) <= tolerance, `实际 ${actual}，预期 ${expected}（容差 ${tolerance}）`);

test("a calm night charges the battery, slower in its awake stages", () => {
  // Five hours at the shipped rates, so the level stays under the ceiling and the two charge rates
  // can be told apart.
  const night = (awake) => batteryInputs({ heartRate: readings(0, 300, 1, 50), stress: readings(0, 300, 10, 25), sleeps: [{ start: at(0), end: at(300), awake }] });
  const calm = walkBodyBattery(night([]), BB_PARAMS);
  assert.ok(calm.level > BB_PARAMS.initial_level + 30, `a calm night charges well, got ${calm.level}`);
  assert.ok(calm.events.find((event) => event.type === "sleep").change > 0);

  const woke = walkBodyBattery(night([[at(120), at(240)]]), BB_PARAMS);
  assert.ok(calm.level - woke.level > 5, "two hours awake in the night charge at the resting rate");
});

test("a stressed night still charges by its stages: sleep recovery ignores the stress score", () => {
  // 手环夜间压力分常年在阈值之上（实测凌晨睡眠均值 32.7），挂在压力上优质夜会整晚掉电；
  // 睡眠恢复只由阶段和时长驱动，压力 45 也照样充。
  const walk = walkBodyBattery(batteryInputs({ heartRate: readings(0, 60, 1, 50), stress: readings(0, 60, 10, 45), sleeps: [{ start: at(0), end: at(60), awake: [] }] }), BB_PARAMS);
  near(walk.level, chargeFor(minuteSegments(60, BB_PARAMS.sleep_charge_per_minute)));
  assert.ok(walk.events.find((event) => event.type === "sleep").change > 0);
});

// 睡眠阶段的充电倍率：每分钟的基准充电量，与压力无关。
const stageRate = (multiplier) => multiplier * BB_PARAMS.sleep_charge_per_minute;
const calmSleep = (stages, cautious = false, params = BB_PARAMS) => walkBodyBattery(batteryInputs({
  heartRate: readings(0, 60, 1, 50), stress: readings(0, 60, 10, 25),
  sleeps: [cautious ? { start: at(0), end: at(60), awake: [] } : { start: at(0), end: at(60), stages }],
}), params);

test("深睡按倍率加速充电，浅睡与没有阶段信息的夜晚仍是基准速率", () => {
  const deep = stageRate(BB_PARAMS.deep_sleep_charge_multiplier); const light = stageRate(BB_PARAMS.light_sleep_charge_multiplier);
  const stages = [[at(0), at(30), "deep_min"], [at(30), at(60), "light_min"]];
  const half = calmSleep(stages);
  const mQuality = sleepQualityMultiplier(30, 0, 30, 60);
  near(half.level, chargeFor([...minuteSegments(30, deep * mQuality), ...minuteSegments(30, light * mQuality)]));
  assert.ok(half.level > chargeFor(minuteSegments(60, light)), "同样是半小时深睡，比整段浅睡充得多");
  // 关闭质量摆幅后，纯阶段倍率精确等于 deep / light 基准速率。
  const pureStage = calmSleep(stages, false, { ...BB_PARAMS, sleep_quality_swing: 0 });
  near(pureStage.level, chargeFor([...minuteSegments(30, deep), ...minuteSegments(30, light)]));
  // 手环不分阶段的会话（以及纯浅睡）不触发分期质量乘子，整段按浅睡基准速率。
  near(calmSleep(null, true).level, chargeFor(minuteSegments(60, light)));
  near(calmSleep([[at(0), at(60), "light_min"]]).level, chargeFor(minuteSegments(60, light)));
});

test("REM 倍率单独可调，默认为 1 与浅睡同速", () => {
  // 关闭整夜分期质量摆幅时，REM 默认倍率 1 与浅睡严格同速。
  const noSwing = { ...BB_PARAMS, sleep_quality_swing: 0 };
  near(calmSleep([[at(0), at(60), "rem_min"]], false, noSwing).level, calmSleep([[at(0), at(60), "light_min"]], false, noSwing).level);
  // 默认 V2 参数下，60 分钟 REM 含恢复期分期会叠加 M_quality。
  const remQuality = sleepQualityMultiplier(0, 60, 0, 60);
  near(calmSleep([[at(0), at(60), "rem_min"]]).level, chargeFor(minuteSegments(60, stageRate(BB_PARAMS.rem_sleep_charge_multiplier) * remQuality)));
  const noCharge = walkBodyBattery(batteryInputs({
    heartRate: readings(0, 60, 1, 50), stress: readings(0, 60, 10, 25),
    sleeps: [{ start: at(0), end: at(60), stages: [[at(0), at(60), "rem_min"]] }],
  }), { ...BB_PARAMS, rem_sleep_charge_multiplier: 0 });
  near(noCharge.level, BB_PARAMS.initial_level);
});

test("阶段边界不落在整分钟时也切开积分", () => {
  const mQuality = sleepQualityMultiplier(30.5, 0, 29.5, 60);
  const deep = stageRate(BB_PARAMS.deep_sleep_charge_multiplier) * mQuality;
  const light = stageRate(BB_PARAMS.light_sleep_charge_multiplier) * mQuality;
  const walk = calmSleep([[at(0), at(30.5), "deep_min"], [at(30.5), at(60), "light_min"]]);
  // 读数逐分钟，阶段边界落在半分钟上，所以深睡是 30 个整分钟加半分钟，之后才是浅睡。
  near(walk.level, chargeFor([...minuteSegments(30, deep), [0.5, deep], [0.5, light], ...minuteSegments(29, light)]));
});

test("落盘的睡眠阶段进 walk，深睡那一半按倍率充", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const start = Date.parse("2026-09-06T01:00:00+08:00");
  const timestamp = (m) => new Date(start + m * 60000).toISOString();
  mergeHealthData(dir, {
    date: "2026-09-06",
    heart_rate: Array.from({ length: 241 }, (_, m) => ({ timestamp: timestamp(m), value: 50 })),
    stress: Array.from({ length: 25 }, (_, m) => ({ timestamp: timestamp(m * 10), value: 25 })),
    resting_heart_rate: [{ timestamp: timestamp(0), value: 50 }],
    sleep: [{
      session_start_time: timestamp(0), session_end_time: timestamp(240), duration_seconds: 14400,
      stages: [
        { stage: "deep", start_time: timestamp(0), end_time: timestamp(60), duration_seconds: 3600 },
        { stage: "light", start_time: timestamp(60), end_time: timestamp(240), duration_seconds: 10800 },
      ],
    }],
  });
  const mQuality = sleepQualityMultiplier(60, 0, 180, 240);
  const deep = stageRate(BB_PARAMS.deep_sleep_charge_multiplier) * mQuality;
  const light = stageRate(BB_PARAMS.light_sleep_charge_multiplier) * mQuality;
  // 充/耗电按 0.1 取整后给出，避开整段电量在 .5 上取整的边界。
  const charged = readDailyToolResult(dir, { days: 1, include: ["body_battery"] }).body_battery.contributions.sleep_recovery.charged;
  nearRounded1(charged, chargeFor([...minuteSegments(60, deep), ...minuteSegments(180, light)]) - BB_PARAMS.initial_level);
  assert.ok(charged > chargeFor(minuteSegments(240, stageRate(BB_PARAMS.light_sleep_charge_multiplier))) - BB_PARAMS.initial_level, "深睡那一小时比浅睡充得更多");
});

test("剩余容量阻尼：从下限和接近目标处按解析曲线充电", () => {
  const rate = BB_PARAMS.sleep_charge_per_minute;
  const nearTarget = BB_PARAMS.charge_saturation_target - 10;
  const oneMinute = (initialLevel, params = BB_PARAMS) => walkBodyBattery(batteryInputs({
    heartRate: readings(0, 1, 1, 50), stress: [[at(0), 25]],
    sleeps: [{ start: at(0), end: at(1), awake: [] }],
  }), { ...params, initial_level: initialLevel }).level;
  near(oneMinute(BB_PARAMS.min_level), chargeFor([[1, rate]], BB_PARAMS.min_level));
  near(oneMinute(nearTarget), chargeFor([[1, rate]], nearTarget));

  // 同一压力、同一时长，从接近目标处起充收到的量明显少于从下限起充。
  const night = (initialLevel, params = BB_PARAMS) => walkBodyBattery(batteryInputs({
    heartRate: readings(0, 60, 1, 50), stress: readings(0, 60, 10, 25),
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  }), { ...params, initial_level: initialLevel }).level;
  assert.ok(night(nearTarget) - nearTarget < 0.6 * (night(BB_PARAMS.min_level) - BB_PARAMS.min_level), "接近目标时充得明显更慢");

  // floor 取 1 就把阻尼整个关掉：与引入阻尼之前的线性充电逐位一致，这是回归锚点。
  near(night(BB_PARAMS.initial_level, { ...BB_PARAMS, charge_saturation_floor: 1 }) - BB_PARAMS.initial_level, 60 * rate);
});

test("电量到 charge_saturation_target 充电项就归零，越过目标不再充电", () => {
  const target = BB_PARAMS.charge_saturation_target;
  const night = (initialLevel, params = BB_PARAMS) => walkBodyBattery(batteryInputs({
    heartRate: readings(0, 60, 1, 50), stress: readings(0, 60, 10, 25),
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  }), { ...params, initial_level: initialLevel }).level;
  // 目标处与目标之上：因子被 Math.max(0, …) 截成 floor（默认 0），充电项没有；低压力下净变化为 0，电量停在原地。
  near(night(target), target);
  near(night(target + 5), target + 5);
  // 目标之下仍在充，但越接近越慢，一小时也到不了目标。
  assert.ok(night(target - 1) > target - 1 && night(target - 1) < target, "向目标是渐近逼近");
  // 归零点跟着 target 走：把目标抬到 100，原本停住的 97 又重新有充电项。
  const raisedTarget = Math.min(BB_PARAMS.max_level, target + 5);
  assert.ok(night(target + 2, { ...BB_PARAMS, charge_saturation_target: raisedTarget }) > target + 2, "目标抬高后同一电量重新开始充");
});

test("解析睡眠积分兼容默认阻尼、非零 floor 上穿目标和关闭阻尼后的上限收支", () => {
  const minutes = 40; const initial = BB_PARAMS.charge_saturation_target - 1;
  const rate = BB_PARAMS.sleep_charge_per_minute;
  for (const floor of [0, 0.2, 1]) {
    const decay = rate * (1 - floor) / (BB_PARAMS.charge_saturation_target - BB_PARAMS.min_level);
    let expected;
    if (floor === 1) {
      expected = Math.min(BB_PARAMS.max_level, initial + rate * minutes);
    } else if (floor === 0) {
      expected = BB_PARAMS.charge_saturation_target - Math.exp(-decay * minutes);
    } else {
      const targetRate = rate * floor;
      const crossing = Math.log1p(decay / targetRate) / decay;
      assert.ok(crossing < minutes, "该案例确实跨过充电目标");
      expected = BB_PARAMS.charge_saturation_target + targetRate * (minutes - crossing);
    }
    for (const curve_interval_minutes of [1, 15, 60]) {
      for (const sampleMinutes of [1, 10, 15]) {
        const walk = walkBodyBattery(batteryInputs({
          heartRate: readings(0, minutes, sampleMinutes, 50),
          sleeps: [{ start: at(0), end: at(minutes), stages: [] }],
        }), { ...BB_PARAMS, initial_level: initial, charge_saturation_floor: floor, curve_interval_minutes });
        near(walk.level, expected);
        near(walk.contributions.sleep_recovery.minutes, minutes);
        near(walk.contributions.sleep_recovery.charged, expected - initial);
        near(walk.contributions.sleep_recovery.drained, 0);
        near(walk.estimation.minutes, 0);
      }
    }
  }
});

test("睡眠添加无关压力采样点不改变充电量", () => {
  const input = batteryInputs({
    heartRate: readings(0, 240, 10, 50),
    sleeps: [{ start: at(0), end: at(240), stages: [] }],
  });
  const plain = walkBodyBattery(input, BB_PARAMS);
  const dense = walkBodyBattery({ ...input, stress: readings(0, 240, 1, 100) }, BB_PARAMS);
  near(plain.level, chargeFor([[240, BB_PARAMS.sleep_charge_per_minute]]));
  near(dense.level, plain.level);
  near(dense.contributions.sleep_recovery.charged, plain.contributions.sleep_recovery.charged);
  near(dense.estimation.minutes, 0);
});

test("清醒混合压力从目标上方下穿目标，解析耗电与切分无关", () => {
  const minutes = 40; const target = BB_PARAMS.charge_saturation_target;
  const initial = target + 0.1; const floor = 0.2;
  const score = BB_PARAMS.stress_threshold - BB_PARAMS.stress_transition_half_width * 0.4;
  const weight = (score - BB_PARAMS.stress_threshold + BB_PARAMS.stress_transition_half_width) / (2 * BB_PARAMS.stress_transition_half_width);
  const charge = (1 - weight) * BB_PARAMS.rest_charge_per_stress_point * (BB_PARAMS.stress_threshold - score);
  const drain = weight * BB_PARAMS.stress_drain_per_stress_point * score;
  const targetRate = charge * floor - drain;
  const crossing = (target - initial) / targetRate;
  assert.ok(targetRate < 0 && crossing > 0 && crossing < minutes, "该案例确实从上方下穿目标");
  const decay = charge * (1 - floor) / (target - BB_PARAMS.min_level);
  const expected = target + targetRate * -Math.expm1(-decay * (minutes - crossing)) / decay;
  for (const curve_interval_minutes of [1, 15, 60]) {
    const walk = walkBodyBattery(batteryInputs({
      heartRate: readings(0, minutes, 10, 50), stress: readings(0, minutes, 10, score),
      sleeps: [{ start: at(0), end: at(minutes), awake: [[at(0), at(minutes)]] }],
    }), { ...BB_PARAMS, initial_level: initial, charge_saturation_floor: floor, curve_interval_minutes });
    near(walk.level, expected);
    near(walk.contributions.stress.drained, initial - expected);
    near(walk.contributions.stress.charged, 0);
    near(walk.contributions.stress.minutes, minutes);
    near(walk.estimation.minutes, 0);
  }
});

test("独立小睡按温和速率充电且不产生睡眠事件，低于夜睡；纯清醒小睡不充电", () => {
  // 四份输入只差 30..60 这一段怎么算：正常小睡、纯清醒小睡、完全没有会话、同长度的夜睡。
  const walks = (second) => walkBodyBattery(batteryInputs({
    heartRate: readings(0, 90, 1, 50), stress: readings(0, 90, 10, 25),
    sleeps: [{ start: at(0), end: at(30), stages: [[at(0), at(30), "deep_min"]] }, ...(second ? [second] : [])],
  }), BB_PARAMS);
  const asNap = walks({ start: at(30), end: at(60), nap: true, stages: [[at(30), at(60), "nap_min"]] });
  const awakeNap = walks({ start: at(30), end: at(60), nap: true, stages: [[at(30), at(60), "awake_min"]] });
  const noSession = walks(null);
  const asNight = walks({ start: at(30), end: at(60), stages: [[at(30), at(60), "light_min"]] });
  const deepRate = stageRate(BB_PARAMS.deep_sleep_charge_multiplier);
  const napRate = BB_PARAMS.sleep_charge_per_minute * BB_PARAMS.nap_charge_multiplier;
  const restRate = BB_PARAMS.rest_charge_per_stress_point * (BB_PARAMS.stress_threshold - 25);
  near(asNap.level, chargeFor([[30, deepRate], [30, napRate], [30, restRate]]));
  near(asNap.contributions.sleep_recovery.minutes, 30);
  near(asNap.contributions.nap_recovery.minutes, 30);
  assert.equal(asNap.events.filter((event) => event.type === "sleep").length, 1);
  assert.ok(asNap.level > noSession.level + 0.1, "独立小睡提供温和回血，高于普通清醒静息");
  assert.ok(asNight.level - asNap.level > 0.1, "同一段会话按夜睡算按主夜速率充，显著高于小睡");
  // 纯清醒小睡不走 nap_recovery，与不在任何会话中逐位一致。
  near(awakeNap.level, noSession.level);
  assert.deepEqual(awakeNap.contributions, noSession.contributions);
});

test("只有清醒阶段、或打了 nap 阶段都标成小睡，没有阶段信息的不算", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const night = { session_start_time: "2026-09-06T00:00:00+08:00", session_end_time: "2026-09-06T08:00:00+08:00", duration_seconds: 28800 };
  mergeHealthData(dir, { date: "2026-09-06", sleep: [
    { ...night, stages: [{ stage: "light", start_time: "2026-09-06T00:00:00+08:00", end_time: "2026-09-06T08:00:00+08:00", duration_seconds: 28800 }] },
    { session_start_time: "2026-09-06T11:00:00+08:00", session_end_time: "2026-09-06T11:30:00+08:00", duration_seconds: 1800, stages: [{ stage: "nap", start_time: "2026-09-06T11:00:00+08:00", end_time: "2026-09-06T11:30:00+08:00", duration_seconds: 1800 }] },
    { session_start_time: "2026-09-06T14:00:00+08:00", session_end_time: "2026-09-06T14:20:00+08:00", duration_seconds: 1200, stages: [{ stage: "awake", start_time: "2026-09-06T14:00:00+08:00", end_time: "2026-09-06T14:20:00+08:00", duration_seconds: 1200 }] },
    { session_start_time: "2026-09-06T16:00:00+08:00", session_end_time: "2026-09-06T16:40:00+08:00", duration_seconds: 2400, stages: [] },
  ] });
  const record = JSON.parse(fs.readFileSync(path.join(dir, "2026-09-06.json"), "utf8"));
  assert.deepEqual(extractBodyBatterySamples(record).sleeps.map((session) => session.nap), [false, true, true, false], "小睡留在列表里并带标记，没有阶段信息的会话不判小睡");
});

test("独立小睡走温和回血贡献且不产生睡眠事件，低于主夜速率，纯清醒小睡不充电", (t) => {
  freezeClock(t);
  const start = Date.parse("2026-09-06T00:00:00+08:00");
  const timestamp = (m) => new Date(start + m * 60000).toISOString();
  const nap = { session_start_time: timestamp(600), session_end_time: timestamp(660), duration_seconds: 3600, stages: [{ stage: "nap", start_time: timestamp(600), end_time: timestamp(660), duration_seconds: 3600 }] };
  const awakeNap = { session_start_time: timestamp(600), session_end_time: timestamp(660), duration_seconds: 3600, stages: [{ stage: "awake", start_time: timestamp(600), end_time: timestamp(660), duration_seconds: 3600 }] };
  const secondNight = { session_start_time: timestamp(600), session_end_time: timestamp(660), duration_seconds: 3600, stages: [{ stage: "light", start_time: timestamp(600), end_time: timestamp(660), duration_seconds: 3600 }] };
  const snapshot = (sleep) => ({
    date: "2026-09-06",
    heart_rate: Array.from({ length: 721 }, (_, m) => ({ timestamp: timestamp(m), value: 50 })),
    stress: Array.from({ length: 73 }, (_, m) => ({ timestamp: timestamp(m * 10), value: 25 })),
    resting_heart_rate: [{ timestamp: timestamp(0), value: 50 }],
    sleep,
  });
  const night = { session_start_time: timestamp(0), session_end_time: timestamp(480), duration_seconds: 28800, stages: [
    { stage: "deep", start_time: timestamp(0), end_time: timestamp(240), duration_seconds: 14400 },
    { stage: "light", start_time: timestamp(240), end_time: timestamp(480), duration_seconds: 14400 },
  ] };
  const withNapDir = tmpDataDir(); const withoutNapDir = tmpDataDir();
  const awakeNapDir = tmpDataDir(); const secondNightDir = tmpDataDir();
  mergeHealthData(withNapDir, snapshot([night, nap]));
  mergeHealthData(withoutNapDir, snapshot([night]));
  mergeHealthData(awakeNapDir, snapshot([night, awakeNap]));
  mergeHealthData(secondNightDir, snapshot([night, secondNight]));
  const query = { days: 1, include: ["body_battery"] };
  const withNap = readDailyToolResult(withNapDir, query).body_battery;
  const withoutNap = readDailyToolResult(withoutNapDir, query).body_battery;
  const withAwakeNap = readDailyToolResult(awakeNapDir, query).body_battery;
  const withSecondNight = readDailyToolResult(secondNightDir, query).body_battery;
  assert.deepEqual(withNap.events, withoutNap.events);
  assert.equal(withNap.events.filter((event) => event.type === "sleep").length, 1, "只有主夜产生睡眠事件");
  assert.deepEqual(withNap.contributions.sleep_recovery, withoutNap.contributions.sleep_recovery);
  assert.equal(withNap.contributions.nap_recovery.minutes, 60);
  assert.ok(withNap.contributions.nap_recovery.charged > 0 && withNap.contributions.nap_recovery.charged <= BB_PARAMS.nap_max_charge);
  assert.ok(withNap.level > withoutNap.level, "小睡温和充电高于清醒静息");
  assert.ok(
    withNap.contributions.nap_recovery.charged < withSecondNight.contributions.sleep_recovery.charged - withoutNap.contributions.sleep_recovery.charged,
    "小睡充电速率低于同长度夜睡",
  );
  assert.deepEqual(withAwakeNap, withoutNap, "纯清醒小睡不产生充电");
});

test("长时间无心率也无步数判为离腕并冻结，有步数活动仍按缺测消耗", () => {
  const input = (steps) => batteryInputs({
    heartRate: [...readings(0, 60, 1, 50), [at(180), 50]],
    stress: readings(0, 60, 10, 18), steps,
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  });
  const walk = walkBodyBattery(input([]), BB_PARAMS);
  const gap = walk.events.find((event) => event.type === "data_gap" && event.reason === "heart_rate_unavailable");
  const unworn = walk.events.find((event) => event.type === "unworn");
  assert.equal(gap.start, at(60) + BB_PARAMS.unworn_after_minutes * 60000);
  assert.ok(gap.change < 0);
  assert.equal(unworn.start, gap.end, "静默够久才由缺测转为离腕");
  assert.equal(unworn.end, at(180));
  near(unworn.change, 0);
  assert.equal(walk.curve.at(-1).estimated, true, "前面的缺测仍标在曲线上");
  assert.equal(walk.end, at(180), "no minute past the last reading is walked");

  const worn = walkBodyBattery(input(Array.from({ length: 9 }, (_, i) => [at(70 + i * 12), 30])), BB_PARAMS);
  assert.ok(worn.events.every((event) => event.type !== "unworn"), "缺测期间有步数活动，说明仍戴着");
  assert.ok(worn.level < walk.level, "戴着时缺测继续消耗，不像离腕那样冻结");
});

test("observed 覆盖的静默是断联不是离腕：不冻结，按缺测消耗", () => {
  // 手环在测（coverage=observed）却长时间没有样本：样本没传上来而已，静默计时照走但离腕判定被挡住。
  const input = (status) => batteryInputs({
    heartRate: [...readings(0, 60, 1, 50), [at(200), 50]],
    stress: readings(0, 60, 10, 18),
    heartRateCoverage: [{ start: at(75), end: at(200), status }],
    sleeps: [{ start: at(0), end: at(1), awake: [] }],
  });
  const observed = walkBodyBattery(input("observed"), BB_PARAMS);
  assert.ok(observed.events.every((event) => event.type !== "unworn"), "手环在测就不判离腕");
  const gap = observed.events.find((event) => event.type === "data_gap" && event.reason === "heart_rate_unavailable");
  assert.equal(gap.start, at(75));
  assert.equal(gap.end, at(200));
  const expectedGapDrain = 125 * BB_PARAMS.low_intensity_drain_per_minute;
  near(observed.contributions.heart_rate_unavailable.drained, expectedGapDrain);
  near(gap.change, Math.round(-expectedGapDrain * 10) / 10);
  assert.equal(observed.curve.at(-1).estimated, true, "断联估算仍标在曲线上");
  // 同样的静默若 coverage 说的是 missing，仍是离腕：observed 挡的只是「在测却没样本」这一种。
  const missing = walkBodyBattery(input("missing"), BB_PARAMS);
  const unworn = missing.events.find((event) => event.type === "unworn");
  assert.equal(unworn.start, at(75) + BB_PARAMS.unworn_min_minutes * 60000);
  near(unworn.change, 0);
});

test("静默超过上限后由离腕转断联缺测，不再冻结", () => {
  // 摘表（充电/洗澡）罕见超过几小时：静默拖过 unworn_max_minutes 之外的只能按缺测估算消耗。
  const walk = walkBodyBattery(batteryInputs({
    heartRate: [...readings(0, 60, 1, 50), [at(460), 50]],
    stress: readings(0, 60, 10, 18),
    sleeps: [{ start: at(0), end: at(1), awake: [] }],
  }), BB_PARAMS);
  const unworn = walk.events.find((event) => event.type === "unworn");
  // 静默从最后读数过期（at(60)+15min）起算：60 分钟缺测、到上限为止的离腕冻结、其后断联估算。
  assert.equal(unworn.start, at(75) + BB_PARAMS.unworn_min_minutes * 60000);
  assert.equal(unworn.end, at(75) + BB_PARAMS.unworn_max_minutes * 60000);
  near(unworn.change, 0);
  const gap = walk.events.find((event) => event.type === "data_gap" && event.reason === "sync_gap");
  assert.equal(gap.start, unworn.end);
  assert.equal(gap.end, at(460));
  const afterRest = chargeFor([
    [1, BB_PARAMS.sleep_charge_per_minute],
    [74, BB_PARAMS.rest_charge_per_stress_point * (BB_PARAMS.stress_threshold - 18)],
  ]);
  const beforeSyncGap = drainFor([[BB_PARAMS.unworn_min_minutes, BB_PARAMS.low_intensity_drain_per_minute]], afterRest);
  const afterSyncGap = drainFor([[460 - 375, BB_PARAMS.low_intensity_drain_per_minute]], beforeSyncGap);
  const syncGapDrain = beforeSyncGap - afterSyncGap;
  near(walk.contributions.sync_gap.drained, syncGapDrain);
  near(gap.change, Math.round(-syncGapDrain * 10) / 10);
  assert.ok((walk.contributions.sync_gap?.minutes ?? 0) > 0, "断联缺测单列一项贡献");
  assert.equal(walk.curve.at(-1).estimated, true);

  // 同样的超长静默若已由 coverage=missing 确证为居家摘表，则归入 unworn_extended（事件归 unworn、温和耗损）。
  const extended = walkBodyBattery(batteryInputs({
    heartRate: [...readings(0, 60, 1, 50), [at(460), 50]],
    stress: readings(0, 60, 10, 18),
    heartRateCoverage: [{ start: at(75), end: at(460), status: "missing" }],
    sleeps: [{ start: at(0), end: at(1), awake: [] }],
  }), BB_PARAMS);
  assert.ok(!extended.events.some((event) => event.reason === "sync_gap"));
  const extendedUnworn = extended.events.find((event) => event.type === "unworn");
  assert.equal(extendedUnworn.start, at(75) + BB_PARAMS.unworn_min_minutes * 60000);
  assert.equal(extendedUnworn.end, at(460));
  near(extended.contributions.unworn_extended.minutes, 460 - 375);
  const afterExtended = drainFor([[460 - 375, BB_PARAMS.extended_unworn_drain_per_minute]], beforeSyncGap);
  near(extended.contributions.unworn_extended.drained, beforeSyncGap - afterExtended);
});

test("a heart rate reserve above the threshold drains as activity", () => {
  const walk = walkBodyBattery(batteryInputs({ heartRate: readings(0, 30, 1, 140), sleeps: [{ start: at(0), end: at(1), awake: [] }] }), BB_PARAMS);
  const activity = walk.events.find((event) => event.type === "activity");
  const afterSleep = chargeFor([[1, BB_PARAMS.sleep_charge_per_minute]]);
  const expectedLevel = drainFor([[29, trimpDrain((140 - 50) / (BB_PARAMS.max_heart_rate - 50))]], afterSleep);
  assert.equal(activity.start, at(1));
  assert.equal(activity.end, at(30));
  near(walk.level, expectedLevel);
  near(walk.contributions.activity.drained, afterSleep - expectedLevel);
  assert.ok(activity.change < -5);
});

test("the battery stays within its bounds", () => {
  // 一段足够长的睡眠向 charge_saturation_target 渐近：充电项在目标处归零，所以再长也顶不到
  // 上限。渐近时间常数为 (charge_saturation_target - min_level) / sleep_charge_per_minute，
  // 1600 分钟（> 6 个时间常数）后落在目标 0.25 分以内。
  const long = walkBodyBattery(batteryInputs({
    heartRate: readings(0, 1600, 1, 50), stress: readings(0, 1600, 10, 15),
    sleeps: [{ start: at(0), end: at(1600), awake: [] }],
    restingByDate: new Map([["2026-09-01", 50], ["2026-09-02", 50], ["2026-09-03", 50]]),
  }), BB_PARAMS);
  assert.ok(long.level < BB_PARAMS.max_level, "阻尼之后不再顶到上限");
  near(long.level, chargeFor([[1600, BB_PARAMS.sleep_charge_per_minute]]));
  nearWithin(long.level, BB_PARAMS.charge_saturation_target, 0.25);
  near(long.days.reduce((sum, day) => sum + day.charged - day.drained, 0), long.level - BB_PARAMS.initial_level);
  const hard = walkBodyBattery(batteryInputs({ heartRate: readings(0, 120, 1, 160), sleeps: [{ start: at(0), end: at(1), awake: [] }] }), BB_PARAMS);
  assert.equal(hard.level, BB_PARAMS.min_level);
  near(hard.days.reduce((sum, day) => sum + day.charged - day.drained, 0), BB_PARAMS.min_level - BB_PARAMS.initial_level);
});

test("body battery reads through the tool, and is absent before the first night", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  assert.equal(readDailyToolResult(dir, { include: ["body_battery"] }).body_battery, null);

  const minutes = Array.from({ length: 420 }, (_, index) => new Date(Date.parse("2026-09-05T23:00:00+08:00") + index * 60000).toISOString());
  mergeHealthData(dir, {
    date: "2026-09-06",
    heart_rate: minutes.map((timestamp) => ({ timestamp, value: 52 })),
    stress: minutes.filter((_, index) => index % 10 === 0).map((timestamp) => ({ timestamp, value: 18, level: 1 })),
    resting_heart_rate: [{ timestamp: "2026-09-06T06:00:00+08:00", value: 50 }],
    sleep: [{ session_start_time: "2026-09-05T23:00:00+08:00", session_end_time: "2026-09-06T06:00:00+08:00", duration_seconds: 25200, stages: [] }],
  });
  const battery = readDailyToolResult(dir, { days: 1, include: ["body_battery"] }).body_battery;
  assert.ok(battery.level > BB_PARAMS.initial_level);
  assert.equal(battery.as_of, "9/6 06:00", "the walk ends at the latest reading, here the night's end");
  assert.equal(battery.observed_max_heart_rate, 52);
  assert.equal(battery.max_heart_rate_setting, BB_PARAMS.max_heart_rate);
  assert.deepEqual(battery.daily.map((day) => day.date), ["2026-09-06"], "only the asked days are shown");
  const history = readDailyToolResult(dir, { days: 3, include: ["body_battery"] }).body_battery;
  assert.equal(history.level, battery.level);
  assert.equal(history.as_of, battery.as_of);
  assert.deepEqual(history.curve.filter((point) => point.time.startsWith("9/6 ")), battery.curve);
});

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `实际 ${actual}，预期 ${expected}`);
}

test("主夜睡眠优先级高于高心率；清醒活动耗电不依赖压力且随心率单调递增", () => {
  // 主夜睡眠期间即使出现高心率与任意压力，仍按 sleep_recovery 充电，不被误判为活动。
  const expectedSleep = chargeFor([[10, BB_PARAMS.sleep_charge_per_minute]]);
  for (const pressure of [null, 18, 70]) {
    for (const bpm of [93, 140]) {
      const sleepWalk = walkBodyBattery(batteryInputs({
        heartRate: readings(0, 10, 1, bpm),
        stress: pressure === null ? [] : readings(0, 10, 1, pressure),
        sleeps: [{ start: at(0), end: at(10), awake: [] }],
      }), BB_PARAMS);
      near(sleepWalk.level, expectedSleep);
      assert.equal(sleepWalk.contributions.activity, undefined);
    }
  }
  // 清醒活动耗电按 Banister TRIMP 随心率单调递增，且不受压力读数影响。
  const bpms = [93, 100, 140];
  const byPressure = [null, 18, 70].map((pressure) => bpms.map((bpm) => walkBodyBattery(batteryInputs({
    heartRate: readings(0, 10, 1, bpm),
    stress: pressure === null ? [] : readings(0, 10, 1, pressure),
    sleeps: [{ start: at(0), end: at(10), awake: [[at(0), at(10)]] }],
  }), BB_PARAMS).level));
  for (const levels of byPressure) {
    for (let i = 1; i < levels.length; i += 1) assert.ok(levels[i] < levels[i - 1], "清醒心率增加后活动耗电严格增加");
    for (let i = 0; i < bpms.length; i += 1) {
      near(levels[i], drainFor([[10, trimpDrain((bpms[i] - 50) / (BB_PARAMS.max_heart_rate - 50))]]));
    }
  }
  assert.deepEqual(byPressure[1], byPressure[0]);
  assert.deepEqual(byPressure[2], byPressure[0]);
});

test("首夜及其夜醒使用醒来日静息心率而非入睡日基线", () => {
  const input = (restingByDate) => batteryInputs({
    heartRate: readings(0, 90, 1, 95), stress: readings(0, 90, 10, 25),
    sleeps: [{ start: at(0), end: at(90), awake: [[at(10), at(20)]] }], restingByDate,
  });
  // 入睡日（2026-09-01）23:10..23:20 夜醒期间：若误用入睡日 RHR=100 会变成 HRr=0 走放松充电，
  // 正确取醒来日（2026-09-02）RHR=50 时 HRr=45/140>0.3 走活动耗电。
  const onlyWakingDay = walkBodyBattery(input(new Map([["2026-09-02", 50]])), BB_PARAMS);
  const previousDayDifferent = walkBodyBattery(input(new Map([["2026-09-01", 100], ["2026-09-02", 50]])), BB_PARAMS);
  const afterFirstSleep = chargeFor([[10, BB_PARAMS.sleep_charge_per_minute]]);
  const afterAwake = drainFor([[10, trimpDrain((95 - 50) / (BB_PARAMS.max_heart_rate - 50))]], afterFirstSleep);
  const expected = chargeFor([[70, BB_PARAMS.sleep_charge_per_minute]], afterAwake);
  near(onlyWakingDay.level, expected);
  near(onlyWakingDay.contributions.activity.minutes, 10);
  near(onlyWakingDay.contributions.sleep_recovery.minutes, 80);
  assert.deepEqual(previousDayDifferent, onlyWakingDay);
});

test("缺少必需的静息心率时整段降级为 uncomputable，心率缺测估算无需基线", () => {
  const inputs = batteryInputs({
    heartRate: readings(0, 1, 1, 140), stress: readings(0, 1, 1, 18),
    sleeps: [{ start: at(0), end: at(1), awake: [] }], restingByDate: new Map(),
  });
  // 需要心率储备却没有基线：整条曲线无从积分，报出缺的是哪一天，不默认一个静息心率。
  assert.deepEqual(walkBodyBattery(inputs, BB_PARAMS), { uncomputable: { reason: "missing_resting_heart_rate", date: "2026-09-01" } });
  // 主夜睡眠无心率时直接按 sleep_recovery 充电，不需基线也不标估算。
  const asleepNoHr = walkBodyBattery({ ...inputs, heartRate: [] }, BB_PARAMS);
  near(asleepNoHr.level, chargeFor([[1, BB_PARAMS.sleep_charge_per_minute]]));
  assert.equal(asleepNoHr.curve.at(-1).estimated, false);
  // 清醒段缺心率按低强度缺测估算，无需静息心率基线。
  const awakeNoHr = walkBodyBattery(batteryInputs({
    heartRate: [], stress: readings(0, 1, 1, 18),
    sleeps: [{ start: at(0), end: at(1), awake: [[at(0), at(1)]] }], restingByDate: new Map(),
  }), BB_PARAMS);
  near(awakeNoHr.level, drainFor([[1, BB_PARAMS.low_intensity_drain_per_minute]]));
  assert.equal(awakeNoHr.curve.at(-1).estimated, true);
});

test("高于最大心率的噪点读数把储备截到 1，活动耗电不再随它放大", () => {
  // 静息 50、最大 190 时，250 bpm 的储备按公式是 1.43，截到 1 后与 190 bpm 逐位一致。
  const noisy = walkBodyBattery(batteryInputs({
    heartRate: readings(0, 10, 1, 250), sleeps: [{ start: at(0), end: at(10), awake: [[at(0), at(10)]] }],
  }), BB_PARAMS);
  const atMax = walkBodyBattery(batteryInputs({
    heartRate: readings(0, 10, 1, BB_PARAMS.max_heart_rate), sleeps: [{ start: at(0), end: at(10), awake: [[at(0), at(10)]] }],
  }), BB_PARAMS);
  const expected = drainFor([[10, trimpDrain(1)]]);
  near(noisy.level, expected);
  near(noisy.contributions.activity.drained, BB_PARAMS.initial_level - expected);
  near(noisy.level, atMax.level);
  assert.deepEqual(noisy.contributions, atMax.contributions);
  assert.deepEqual(noisy.days, atMax.days);
  assert.deepEqual(noisy.curve, atMax.curve);
  assert.deepEqual(noisy.events, atMax.events);
});

test("最大心率不高于静息心率时降级为 invalid_heart_rate_range，日期与缺基线同一条取值", () => {
  const input = (sleeps) => batteryInputs({ heartRate: readings(0, 1, 1, 140), sleeps });
  const range = { ...BB_PARAMS, max_heart_rate: 40 };
  assert.deepEqual(walkBodyBattery(input([{ start: at(0), end: at(1), awake: [] }]), range), { uncomputable: { reason: "invalid_heart_rate_range", date: "2026-09-01" } });
  assert.deepEqual(walkBodyBattery(input([{ start: at(0), end: at(70), awake: [] }]), range), { uncomputable: { reason: "invalid_heart_rate_range", date: "2026-09-02" } });
});

test("一分钟和不足一分钟只按实际经过时长积分", () => {
  for (const duration of [1, 0.5, 1.25]) {
    const start = at(0.25); const end = start + duration * 60000;
    const walk = walkBodyBattery(batteryInputs({
      heartRate: [[start, 140], [end, 50]], stress: [[start, 40]],
      sleeps: [{ start, end, awake: [[start, end]] }],
    }), BB_PARAMS);
    const activityDrain = trimpDrain((140 - 50) / (BB_PARAMS.max_heart_rate - 50));
    near(walk.level, drainFor([[duration, activityDrain]]));
    assert.equal(walk.end, end);
    assert.deepEqual(walk.curve[0], { t: start, level: BB_PARAMS.initial_level, estimated: false, interval_estimated: false });
    assert.equal(walk.curve.at(-1).t, end);
    near(walk.curve.at(-1).level, walk.level);
    assert.ok(walk.events.every((event) => event.start >= start && event.end <= end));
    assert.equal(walk.events.find((event) => event.type === "activity").end, end);
    near(walk.days[0].max, BB_PARAMS.initial_level);
    near(walk.days[0].drained, BB_PARAMS.initial_level - walk.level);
  }
});

test("读数和清醒阶段在带秒的真实边界切换", () => {
  const start = at(0.1); const end = at(1.6);
  const walk = walkBodyBattery(batteryInputs({
    heartRate: [[start, 50], [end, 50]],
    stress: [[start, 25], [at(0.9), 40]],
    sleeps: [{ start, end: at(1.2), awake: [[at(0.4), at(0.7)]] }],
  }), BB_PARAMS);
  const sleepRate = BB_PARAMS.sleep_charge_per_minute; const restRate = BB_PARAMS.rest_charge_per_stress_point * 5;
  // 睡眠段（0.1-0.4、0.7-1.2，后半压力已 40）都按阶段速率充；0.9 的压力新样本仍是切分点，
  // 期望按它分成两段。压力 40 只作用于 1.2 之后的清醒段。
  const charged = chargeFor([[0.3, sleepRate], [0.3, restRate], [0.2, sleepRate], [0.3, sleepRate]]) - BB_PARAMS.initial_level;
  const drained = 0.4 * BB_PARAMS.stress_drain_per_stress_point * 40;
  near(walk.level, BB_PARAMS.initial_level + charged - drained);
  near(walk.days[0].charged, charged);
  near(walk.days[0].drained, drained);
  assert.equal(walk.events.find((event) => event.type === "sleep").end, at(1.2));
});

test("心率和压力在有效期结束的瞬间过期", () => {
  const start = at(0.25);
  const restRate = BB_PARAMS.rest_charge_per_stress_point * (BB_PARAMS.stress_threshold - 25);
  const hrEnd = start + (BB_PARAMS.unworn_after_minutes + 0.5) * 60000;
  const hrWalk = walkBodyBattery(batteryInputs({
    heartRate: [[start, 50]], stress: [[start, 25]],
    sleeps: [{ start, end: hrEnd, awake: [[start, hrEnd]] }],
  }), BB_PARAMS);
  const afterHrValid = chargeFor([[BB_PARAMS.unworn_after_minutes, restRate]]);
  near(hrWalk.level, drainFor([[0.5, BB_PARAMS.low_intensity_drain_per_minute]], afterHrValid));
  assert.equal(hrWalk.events.find((event) => event.reason === "heart_rate_unavailable").start, start + BB_PARAMS.unworn_after_minutes * 60000);

  const stressDuration = BB_PARAMS.stress_hold_minutes + 0.5;
  const stressEnd = start + stressDuration * 60000;
  const stressHr = Array.from({ length: Math.ceil(stressDuration) }, (_, i) => [start + i * 60000, 50]);
  const sleepStressWalk = walkBodyBattery(batteryInputs({
    heartRate: stressHr,
    stress: [[start, 25]], sleeps: [{ start, end: stressEnd, awake: [] }],
  }), BB_PARAMS);
  // 压力过期与曲线切分都不改变睡眠恢复，整段等于一次解析积分。
  near(sleepStressWalk.level, chargeFor([[stressDuration, BB_PARAMS.sleep_charge_per_minute]]));
  assert.equal(sleepStressWalk.curve.at(-1).estimated, false);
  assert.ok(!sleepStressWalk.events.some((event) => event.type === "data_gap"));

  // 清醒期压力在有效期结束的瞬间过期（无基线时落入 stress_unavailable）。
  const awakeStressWalk = walkBodyBattery(batteryInputs({
    heartRate: stressHr,
    stress: [[start, 25]], sleeps: [{ start, end: stressEnd, awake: [[start, stressEnd]] }],
  }), BB_PARAMS);
  const afterStressValid = chargeFor([[BB_PARAMS.stress_hold_minutes, restRate]]);
  near(awakeStressWalk.level, drainFor([[0.5, BB_PARAMS.low_intensity_drain_per_minute]], afterStressValid));
  assert.equal(awakeStressWalk.events.find((event) => event.reason === "stress_unavailable").start, start + BB_PARAMS.stress_hold_minutes * 60000);
});

test("活动仅依赖有效心率，缺少压力不标估算，追加终点读数不倒改历史", () => {
  const input = batteryInputs({ heartRate: readings(0, 5, 1, 100), sleeps: [{ start: at(0), end: at(5), awake: [[at(0), at(5)]] }] });
  const walk = walkBodyBattery(input, BB_PARAMS);
  assert.equal(walk.curve.at(-1).estimated, false);
  const terminalReading = walkBodyBattery({ ...input, stress: [[at(5), 99]] }, BB_PARAMS);
  assert.deepEqual(terminalReading, walk);
});

test("活动的耗电、缺测时长与事件不随绘图间隔改变", () => {
  const input = batteryInputs({
    heartRate: [[at(0), 50], [at(1), 95], [at(11), 95]],
    stress: [[at(1), 100], [at(5), 100]],
    sleeps: [{ start: at(0), end: at(1), stages: [] }],
  });
  const afterSleep = chargeFor([[1, BB_PARAMS.sleep_charge_per_minute]]);
  const expectedLevel = drainFor([[10, trimpDrain((95 - 50) / (BB_PARAMS.max_heart_rate - 50))]], afterSleep);
  const walks = [1, 15, 60].map((curve_interval_minutes) => walkBodyBattery(input, { ...BB_PARAMS, curve_interval_minutes }));
  for (const walk of walks) {
    near(walk.level, expectedLevel);
    near(walk.contributions.activity.minutes, 10);
    near(walk.contributions.activity.drained, afterSleep - expectedLevel);
    near(walk.estimation.minutes, 0);
    assert.deepEqual(walk.events, walks[0].events);
    assert.ok(!walk.events.some((event) => event.type === "high_stress" || event.type === "data_gap"));
  }
});

test("运动前和运动中的压力均不能用于运动后恢复，冷却期后新压力到达才恢复", () => {
  const cooldown = BB_PARAMS.post_workout_cooldown_minutes;
  // 0..1 睡眠，1..11 运动（140 bpm 达标），11..11+cooldown 冷却期（post_workout_recovery），
  // 11+cooldown..16+cooldown 旧压力已作废（虽仍在 30m 有效期内）落入 stress_unavailable，
  // 16+cooldown 新压力到达后才进入 rest_recovery。
  const input = batteryInputs({
    heartRate: [[at(0), 50], [at(1), 140], [at(11), 50], [at(11 + cooldown), 50], [at(21 + cooldown), 50]],
    stress: [[at(0), 0], [at(5), 0], [at(16 + cooldown), 0]],
    sleeps: [{ start: at(0), end: at(1), stages: [] }],
  });
  const walks = [1, 15, 60].map((curve_interval_minutes) => walkBodyBattery(input, { ...BB_PARAMS, curve_interval_minutes }));
  for (const walk of walks) {
    near(walk.contributions.activity.minutes, 10);
    near(walk.contributions.post_workout_recovery.minutes, cooldown);
    near(walk.contributions.stress_unavailable.minutes, 5);
    near(walk.contributions.rest_recovery.minutes, 5);
    near(walk.estimation.minutes, 5);
    near(walk.level, walks[0].level);
    const gap = walk.events.find((event) => event.type === "data_gap");
    assert.equal(gap.start, at(11 + cooldown));
    assert.equal(gap.end, at(16 + cooldown));
    assert.deepEqual(walk.events, walks[0].events);
  }
});

test("午夜分摊真实时长，跨日充放电收支守恒", () => {
  const walk = walkBodyBattery(batteryInputs({
    heartRate: [[at(59.5), 50], [at(60.5), 50]], stress: [[at(59.5), 40]],
    sleeps: [{ start: at(59.5), end: at(60.5), awake: [] }],
  }), BB_PARAMS);
  assert.deepEqual(walk.days.map((day) => day.date), ["2026-09-01", "2026-09-02"]);
  // 整分钟睡眠都在充电（压力 40 不再左右睡眠恢复）：各记半分钟，第二天的起点是第一天的终点，
  // 午夜边界切开收支归属，两半分钟的解析积分等于整分钟的解析积分。
  const afterFirst = chargeFor([[0.5, BB_PARAMS.sleep_charge_per_minute]]);
  near(walk.days[0].charged, afterFirst - BB_PARAMS.initial_level);
  near(walk.days[1].charged, chargeFor([[0.5, BB_PARAMS.sleep_charge_per_minute], [0.5, BB_PARAMS.sleep_charge_per_minute]]) - afterFirst);
  near(walk.days[0].min, BB_PARAMS.initial_level);
  near(walk.days[1].max, walk.level);
  near(walk.level, BB_PARAMS.initial_level + walk.days.reduce((sum, day) => sum + day.charged - day.drained, 0));
});

test("曲线上没有任何边界落在午夜时，日期仍由午夜本身切开", () => {
  // 曲线点落在 13 分钟的倍数上、心率与压力落在 7 分钟的倍数上，没有一个读数、有效期或曲线点
  // 落在整点那一刻。分日的边界只能来自当地午夜本身，否则跨过午夜的那一段会整段记到前一天。
  const night = (endMinute) => walkBodyBattery(batteryInputs({
    heartRate: readings(0, endMinute - 1, 7, 50), stress: readings(0, endMinute - 1, 7, 25),
    sleeps: [{ start: at(0), end: at(endMinute), awake: [] }],
  }), { ...BB_PARAMS, curve_interval_minutes: 13 });
  const walk = night(120);
  assert.deepEqual(walk.days.map((day) => day.date), ["2026-09-01", "2026-09-02"]);
  // 同一条夜睡只记到午夜为止，前一天收到的充电量必须与前者逐位一致：午夜没把积分切开的话，
  // 跨过午夜的那一段会整段记到前一天，这个数就会变大。
  near(walk.days[0].charged, night(60).days[0].charged);
  // 午夜之后那一段记到了第二天，没有跟着前一天一起被吞掉。
  assert.ok(walk.days[1].charged > 0, "午夜之后的充电记在第二天");
  near(walk.level, BB_PARAMS.initial_level + walk.days.reduce((sum, day) => sum + day.charged - day.drained, 0));
});

test("补传同一睡眠的清醒阶段，与一次完整上传得到相同电量", (t) => {
  freezeClock(t);
  const resentDir = tmpDataDir(); const completeDir = tmpDataDir();
  const start = Date.parse("2026-09-06T01:00:00+08:00");
  const timestamp = (m) => new Date(start + m * 60000).toISOString();
  const sleep = { session_start_time: timestamp(0), session_end_time: timestamp(240), duration_seconds: 14400, stages: [] };
  // 补传的是一夜的清醒阶段，两侧的浅睡阶段要一起给：只剩清醒阶段的会话会被判成小睡，
  // 那一层不在这个用例要测的东西里。
  const corrected = { ...sleep, stages: [
    { stage: "light", start_time: timestamp(0), end_time: timestamp(60), duration_seconds: 3600 },
    { stage: "awake", start_time: timestamp(60), end_time: timestamp(180), duration_seconds: 7200 },
    { stage: "light", start_time: timestamp(180), end_time: timestamp(240), duration_seconds: 3600 },
  ] };
  const data = {
    date: "2026-09-06",
    heart_rate: Array.from({ length: 241 }, (_, m) => ({ timestamp: timestamp(m), value: 50 })),
    stress: Array.from({ length: 25 }, (_, m) => ({ timestamp: timestamp(m * 10), value: 25 })),
    resting_heart_rate: [{ timestamp: timestamp(0), value: 50 }],
  };
  mergeHealthData(resentDir, { ...data, sleep: [sleep] });
  mergeHealthData(resentDir, { date: data.date, sleep: [corrected] });
  mergeHealthData(completeDir, { ...data, sleep: [corrected] });
  assert.deepEqual(readDay(resentDir, data.date).sleep_sessions, readDay(completeDir, data.date).sleep_sessions);
  const query = { days: 1, include: ["body_battery"] };
  const resent = readDailyToolResult(resentDir, query).body_battery;
  assert.deepEqual(resent, readDailyToolResult(completeDir, query).body_battery);
  const lightRate = BB_PARAMS.sleep_charge_per_minute; const restRate = BB_PARAMS.rest_charge_per_stress_point * 5;
  assert.equal(resent.level, Math.round(chargeFor([...minuteSegments(60, lightRate), ...minuteSegments(120, restRate), ...minuteSegments(60, lightRate)])));
  mergeHealthData(resentDir, { date: data.date, sleep: [corrected] });
  assert.deepEqual(readDailyToolResult(resentDir, query).body_battery, resent);
});

test("电量工具保留非整分钟时间，缺少基线时降级成结构化的 uncomputable", async (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const start = "2026-09-06T01:00:15.250+08:00";
  const mid = "2026-09-06T01:00:45.250+08:00";
  const end = "2026-09-06T01:01:45.500+08:00";
  mergeHealthData(dir, {
    date: "2026-09-06", heart_rate: [{ timestamp: start, value: 140 }, { timestamp: end, value: 140 }],
    sleep: [{ session_start_time: start, session_end_time: mid, duration_seconds: 30, stages: [] }],
  });
  const server = createHealthMcpServer(dir);
  const client = new Client({ name: "body-battery-error-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const degraded = await client.callTool({ name: "health_get_daily", arguments: { include: ["body_battery"] } });
  const answered = JSON.parse(degraded.content[0].text);
  assert.notEqual(degraded.isError, true, "缺基线不再让整次工具调用失败");
  assert.equal(answered.success, true);
  assert.deepEqual(answered.body_battery, { status: "uncomputable", reason: "missing_resting_heart_rate", date: "2026-09-06" });

  mergeHealthData(dir, { date: "2026-09-06", resting_heart_rate: [{ timestamp: end, value: 50 }] });
  const battery = readDailyToolResult(dir, { days: 1, include: ["body_battery"] }).body_battery;
  assert.equal(battery.as_of, "9/6 01:01:45.500");
  assert.equal(battery.curve[0].time, "9/6 01:00:15.250");
  assert.equal(battery.curve.at(-1).time, battery.as_of);
  assert.equal(battery.events.find((event) => event.type === "activity").end, battery.as_of);
});

test("daily 组合读取返回摘要、运动与身体电量，缺基线仅降级身体电量", (t) => {
  freezeClock(t);
  const date = "2026-09-06";
  const day = {
    date,
    heart_rate: [{ timestamp: "2026-09-05T23:00:00+08:00", value: 52 }, { timestamp: `${date}T07:00:00+08:00`, value: 52 }],
    stress: [{ timestamp: `${date}T06:00:00+08:00`, value: 18, level: 1 }],
    sleep: [{ session_start_time: "2026-09-05T23:00:00+08:00", session_end_time: `${date}T06:00:00+08:00`, duration_seconds: 25200, stages: [] }],
    workouts: [{ timestamp: `${date}T07:30:00+08:00`, activity: "walking", end_time: `${date}T08:05:00+08:00`, duration_seconds: 2100, avg_heart_rate: 120 }],
  };
  const dir = tmpDataDir();
  mergeHealthData(dir, { ...day, resting_heart_rate: [{ timestamp: `${date}T06:00:00+08:00`, value: 50 }] });
  const daily = readDailyToolResult(dir, { include: ["summary", "workouts", "body_battery"] });
  assert.equal(daily.data_type, "daily");
  assert.equal(daily.summaries.length, 1);
  assert.equal(daily.recent_workout_list.length, 1);
  assert.ok(daily.body_battery.level > 0);
  assert.equal(readHealthToolResult(dir, { data_type: "training_load" }).training_load.summary.date, date);

  // 缺静息基线时只有身体电量降级，同一份记录里的其他字段照常给出，整次读取不失败。
  const noBaseline = tmpDataDir();
  mergeHealthData(noBaseline, day);
  const degraded = readDailyToolResult(noBaseline, { include: ["summary", "workouts", "body_battery"] });
  assert.deepEqual(degraded.body_battery, { status: "uncomputable", reason: "missing_resting_heart_rate", date });
  assert.equal(degraded.success, true);
  assert.equal(degraded.recent_workout_list.length, 1);
});

test("一分钟步数整日快照替换旧五分钟桶，重传和清空都不重复累计", (t) => {
  freezeClock(t);
  const dir = tmpDataDir(); const date = "2026-09-06";
  mergeHealthData(dir, { date, steps: [{ timestamp: `${date}T08:00:00+08:00`, value: 50 }, { timestamp: `${date}T08:05:00+08:00`, value: 30 }] });
  const snapshot = { date, steps_bucket_seconds: 60, steps: Array.from({ length: 8 }, (_, i) => ({ timestamp: `${date}T08:0${i}:00+08:00`, value: 10 })) };
  mergeHealthData(dir, snapshot);
  assert.equal(readDay(dir, date).steps.total, 80);
  assert.equal(readDay(dir, date).steps.samples.length, 8);
  mergeHealthData(dir, snapshot);
  assert.equal(readDay(dir, date).steps.total, 80);
  assert.equal(readHealthToolResult(dir, { data_type: "timeseries", resolution: "raw", metrics: ["steps"] }).timeseries[0].steps_bucket_seconds, 60);
  mergeHealthData(dir, { date, steps_bucket_seconds: 60, steps: [] });
  assert.equal(readDay(dir, date).steps.total, 0);
  assert.deepEqual(readDay(dir, date).steps.samples, []);
});

test("覆盖区间采用整日替换，空快照移除旧分段，省略字段保留历史", (t) => {
  freezeClock(t);
  const dir = tmpDataDir(); const date = "2026-09-06";
  const range = (from, to, status) => ({ timestamp: `${date}T${from}:00+08:00`, end_time: `${date}T${to}:00+08:00`, status });
  mergeHealthData(dir, { date, heart_rate_coverage: [range("08:00", "09:00", "missing")] });
  const snapshot = { date, heart_rate_coverage: [range("08:00", "08:30", "observed"), range("08:30", "09:00", "missing")] };
  mergeHealthData(dir, snapshot);
  mergeHealthData(dir, snapshot);
  assert.equal(readDay(dir, date).heart_rate_coverage.length, 2);
  mergeHealthData(dir, { date, stress: [] });
  assert.equal(readDay(dir, date).heart_rate_coverage.length, 2);
  assert.equal(readHealthToolResult(dir, { data_type: "timeseries", resolution: "raw", metrics: ["heart_rate_coverage"] }).timeseries[0].heart_rate_coverage.length, 2);
  mergeHealthData(dir, { date, heart_rate_coverage: [] });
  assert.deepEqual(readDay(dir, date).heart_rate_coverage, []);
  assert.throws(() => mergeHealthData(dir, { date, heart_rate_coverage: [range("09:00", "08:00", "missing")] }), /heart_rate_coverage/);
});

test("压力局部过渡连续，睡眠与清醒恢复按解析积分，活动只按心率耗电", () => {
  const level = (pressure, awake, bpm = 50) => walkBodyBattery(batteryInputs({
    heartRate: readings(0, 1, 1, bpm), stress: [[at(0), pressure]],
    sleeps: [{ start: at(0), end: at(1), awake: awake ? [[at(0), at(1)]] : [] }],
  }), BB_PARAMS).level;
  const threshold = BB_PARAMS.stress_threshold; const width = BB_PARAMS.stress_transition_half_width;
  // 主夜睡眠充电优先级高于压力与高心率，只由阶段和时长驱动。
  const sleepLevel = chargeFor([[1, BB_PARAMS.sleep_charge_per_minute]]);
  for (const awake of [false, true]) {
    for (const bpm of [50, 93, 140]) {
      for (const edge of [threshold - width, threshold, threshold + width]) {
        assert.ok(Math.abs(level(edge - 0.00001, awake, bpm) - level(edge + 0.00001, awake, bpm)) < 0.00001);
      }
      for (const pressure of [0, threshold - width, threshold + width, 60, 100]) {
        const charge = BB_PARAMS.rest_charge_per_stress_point * Math.max(0, threshold - pressure);
        const stressDrain = pressure >= threshold ? BB_PARAMS.stress_drain_per_stress_point * pressure : 0;
        const reserve = (bpm - 50) / (BB_PARAMS.max_heart_rate - 50);
        const expected = !awake
          ? sleepLevel
          : reserve > BB_PARAMS.activity_reserve_threshold
            ? drainFor([[1, trimpDrain(reserve)]])
            : (pressure < threshold ? chargeFor([[1, charge]]) : drainFor([[1, stressDrain]]));
        near(level(pressure, awake, bpm), expected);
      }
    }
    near(level(threshold, awake), awake
      ? drainFor([[1, 0.5 * BB_PARAMS.stress_drain_per_stress_point * threshold]])
      : sleepLevel);
  }
  const missing = batteryInputs({ heartRate: [], stress: [[at(0), threshold]], sleeps: [{ start: at(0), end: at(1), awake: [[at(0), at(1)]] }] });
  near(walkBodyBattery(missing, BB_PARAMS).level, drainFor([[1, BB_PARAMS.low_intensity_drain_per_minute]]));
  near(walkBodyBattery(missing, { ...BB_PARAMS, stress_transition_half_width: 10 }).level, walkBodyBattery(missing, BB_PARAMS).level);
});

test("五秒运动心率覆盖分钟心率，点数增加不重复累计时长", () => {
  const workoutHeartRate = Array.from({ length: 13 }, (_, i) => [at(i / 12), 140]);
  const input = batteryInputs({ heartRate: [], workoutHeartRate, stress: [[at(0), 30]], sleeps: [{ start: at(0), end: at(1), awake: [[at(0), at(1)]] }] });
  const walk = walkBodyBattery(input, BB_PARAMS);
  const withMinute = walkBodyBattery({ ...input, heartRate: readings(0, 1, 1, 180) }, BB_PARAMS);
  assert.deepEqual(withMinute, walk);
  const rate = trimpDrain((140 - 50) / (BB_PARAMS.max_heart_rate - 50));
  near(walk.level, drainFor([[1, rate]]));
  near(walk.contributions.activity.minutes, 1);
  assert.equal(walk.end, at(1));
});

test("高频末点五秒后过期，不复活更早的分钟心率", () => {
  const walk = walkBodyBattery(batteryInputs({
    heartRate: [[at(0), 180]], workoutHeartRate: [[at(0.5), 140]], stress: [[at(0), 30]],
    sleeps: [{ start: at(0), end: at(1), awake: [[at(0), at(1)]] }],
  }), BB_PARAMS);
  const gap = walk.events.find((event) => event.reason === "heart_rate_unavailable");
  assert.equal(gap.start, at(0.5) + 5000);
  near(walk.contributions.heart_rate_unavailable.minutes, 25 / 60);
  const withNewMinute = walkBodyBattery(batteryInputs({
    heartRate: [[at(0), 180], [at(0.75), 50]], workoutHeartRate: [[at(0.5), 140]], stress: [[at(0), 30]],
    sleeps: [{ start: at(0), end: at(1), awake: [[at(0), at(1)]] }],
  }), BB_PARAMS);
  near(withNewMinute.contributions.heart_rate_unavailable.minutes, 10 / 60);
});

test("睡眠会话内压力读数的有无与时机都不再影响电量", () => {
  // 主夜睡眠优先级高于活动、压力与单分钟心率空档：即使中间混入 5 秒高心率噪点、短缺口及
  // 不同位置的压力读数，整段 60 分钟仍完整按 sleep_recovery 充电且三份结果逐位一致。
  const input = (stress) => batteryInputs({
    heartRate: [...readings(0, 10, 1, 50), ...readings(21, 60, 1, 50)],
    workoutHeartRate: Array.from({ length: 121 }, (_, i) => [at(10 + i / 12), 160]),
    stress, sleeps: [{ start: at(0), end: at(60), awake: [] }],
  });
  const stale = walkBodyBattery(input([[at(5), 20]]), BB_PARAMS);
  near(stale.contributions.sleep_recovery.minutes, 60);
  assert.equal(stale.contributions.activity, undefined);
  assert.equal(stale.contributions.heart_rate_unavailable, undefined);
  near(stale.estimation.minutes, 0);
  const none = walkBodyBattery(input([]), BB_PARAMS);
  assert.deepEqual(stale, none);
  const duringActivity = walkBodyBattery(input([[at(12), 20]]), BB_PARAMS);
  assert.deepEqual(duringActivity, none);
});

test("心率按有效期过期后才用原始覆盖区分缺测和未知", () => {
  const expiry = BB_PARAMS.unworn_after_minutes;
  const walk = walkBodyBattery(batteryInputs({
    heartRate: [[at(0), 50]], stress: [[at(0), 25]],
    heartRateCoverage: [{ start: at(1), end: at(expiry + 0.5), status: "missing" }],
    sleeps: [{ start: at(0), end: at(expiry + 1), awake: [[at(0), at(expiry + 1)]] }],
  }), BB_PARAMS);
  assert.deepEqual(walk.events.filter((event) => event.type === "data_gap").map(({ start, end, reason }) => ({ start, end, reason })), [
    { start: at(expiry), end: at(expiry + 0.5), reason: "heart_rate_missing" },
    { start: at(expiry + 0.5), end: at(expiry + 1), reason: "heart_rate_unavailable" },
  ]);
  near(walk.contributions.heart_rate_missing.minutes, 0.5);
  near(walk.contributions.heart_rate_unavailable.minutes, 0.5);
  near(walk.estimation.minutes, 1);
});

test("正常十分钟夜间采样的missing分钟不缩短有效期或扩大估算", () => {
  const input = batteryInputs({
    heartRate: readings(0, 60, 10, 50), stress: readings(0, 60, 10, 25),
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  });
  const coverage = Array.from({ length: 6 }, (_, i) => [
    { start: at(i * 10), end: at(i * 10 + 1), status: "observed" },
    { start: at(i * 10 + 1), end: at(i * 10 + 10), status: "missing" },
  ]).flat();
  const without = walkBodyBattery(input, BB_PARAMS);
  const withCoverage = walkBodyBattery({ ...input, heartRateCoverage: coverage }, BB_PARAMS);
  // 覆盖区间增加切分点，但不改变解析积分或缺测判定。
  assert.deepEqual(withCoverage.events, without.events);
  near(withCoverage.estimation.minutes, 0);
  near(withCoverage.level, without.level);
});

test("五秒心率过期后按原始覆盖区分缺测，不复用更早普通点", () => {
  const walk = walkBodyBattery(batteryInputs({
    heartRate: [[at(0), 50]], workoutHeartRate: [[at(0.5), 140]], stress: [[at(0), 30]],
    heartRateCoverage: [{ start: at(0.25), end: at(0.75), status: "missing" }],
    sleeps: [{ start: at(0), end: at(1), awake: [[at(0), at(1)]] }],
  }), BB_PARAMS);
  near(walk.contributions.activity.minutes, 5 / 60);
  near(walk.contributions.heart_rate_missing.minutes, 10 / 60);
  near(walk.contributions.heart_rate_unavailable.minutes, 15 / 60);
});

test("覆盖区间跨午夜按半开边界切换，已有覆盖不会伪造有效心率", () => {
  const walk = walkBodyBattery(batteryInputs({
    heartRate: [], stress: [],
    heartRateCoverage: [
      { start: at(59.5), end: at(60), status: "missing" },
      { start: at(60), end: at(60.5), status: "observed" },
    ],
    // 59.4..59.5 主夜睡眠段不计估算；59.5..60.5 清醒缺心率按跨午夜半开覆盖区间切换。
    sleeps: [{ start: at(59.4), end: at(59.5), awake: [] }],
  }), BB_PARAMS);
  assert.equal(walk.end, at(60.5));
  near(walk.days[0].estimated_minutes, 0.5);
  near(walk.days[1].estimated_minutes, 0.5);
  assert.equal(walk.events.find((event) => event.reason === "heart_rate_missing").start, at(59.5));
  assert.equal(walk.events.find((event) => event.reason === "heart_rate_missing").end, at(60));
  assert.equal(walk.events.find((event) => event.reason === "heart_rate_unavailable").start, at(60));
});

test("恢复观测后累计估算仍保留，贡献收支等于电量变化", () => {
  const walk = walkBodyBattery(batteryInputs({
    heartRate: readings(20, 60, 1, 50), stress: readings(20, 60, 10, 25),
    sleeps: [{ start: at(0), end: at(60), awake: [[at(0), at(20)]] }],
  }), BB_PARAMS);
  assert.equal(walk.curve.at(-1).estimated, true);
  assert.equal(walk.curve.at(-1).interval_estimated, false);
  near(walk.estimation.minutes, 20);
  near(walk.estimation.drained, BB_PARAMS.initial_level - drainFor([[20, BB_PARAMS.low_intensity_drain_per_minute]]));
  const contributions = Object.values(walk.contributions);
  near(contributions.reduce((sum, value) => sum + value.minutes, 0), 60);
  near(contributions.reduce((sum, value) => sum + value.charged - value.drained, 0), walk.level - BB_PARAMS.initial_level);
});

test("运动恢复心率跨午夜不被运动结束截断，补传与一次上传一致", (t) => {
  freezeClock(t);
  const partialDir = tmpDataDir(); const fullDir = tmpDataDir();
  const day = "2026-09-05"; const nextDay = "2026-09-06";
  const start = Date.parse(`${day}T23:59:30+08:00`);
  const stamp = (seconds) => new Date(start + seconds * 1000).toISOString();
  const points = Array.from({ length: 13 }, (_, i) => ({ timestamp: stamp(i * 5), value: i < 6 ? 140 : 80 }));
  const workout = { timestamp: stamp(0), end_time: stamp(30), duration_seconds: 30, activity: "indoor_cycling", heart_rate: points };
  const base = { date: day, stress: [{ timestamp: stamp(0), value: 30 }], resting_heart_rate: [{ timestamp: stamp(0), value: 50 }] };
  const sleep = { date: day, sleep: [{ session_start_time: stamp(0), session_end_time: stamp(10), duration_seconds: 10, stages: [] }] };
  for (const dir of [partialDir, fullDir]) { mergeHealthData(dir, base); mergeHealthData(dir, sleep); }
  mergeHealthData(partialDir, { date: day, workouts: [{ ...workout, heart_rate: points.slice(0, 6) }] });
  mergeHealthData(partialDir, { date: day, workouts: [workout] });
  mergeHealthData(fullDir, { date: day, workouts: [workout] });
  const request = { days: 3, include: ["body_battery"] };
  const result = readDailyToolResult(partialDir, request).body_battery;
  assert.deepEqual(result, readDailyToolResult(fullDir, request).body_battery);
  assert.equal(result.as_of, "9/6 00:00:30");
  assert.deepEqual(result.daily.map((value) => value.date), [day, nextDay]);
  assert.equal(result.observed_max_heart_rate, 140);
  assert.equal(result.initial.source, "configured");
  // V2 达标运动结束后进入 post_workout_recovery 冷却期（默认 10 分钟），跨午夜的 30 秒恢复心率
  // 未被 end_time 截断且处于冷却期内，不误标为缺测估算。
  assert.equal(result.estimated, false);
  assert.equal(result.contributions.post_workout_recovery.minutes, 0.5);
  assert.equal(result.contributions.activity.minutes, 0.3);
  const raw = readHealthToolResult(partialDir, { data_type: "timeseries", days: 3, resolution: "raw", metrics: ["workouts"] }).timeseries[0];
  assert.deepEqual(raw.workouts[0].heart_rate, points);
  const today = readDailyToolResult(partialDir, { days: 1, include: ["body_battery"] }).body_battery;
  assert.equal(today.level, result.level);
  assert.deepEqual(today.contributions, result.contributions);
  mergeHealthData(partialDir, { date: day, workouts: [workout] });
  assert.deepEqual(readDailyToolResult(partialDir, request).body_battery, result);
});

// 与 formatLocalClock 同一个坑：本地午夜那个小时必须读作 00:00，不能读作 24:00。
test("每小时的桶把本地午夜读作 00:00，不读作 24:00", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  mergeHealthData(dir, { date: "2026-09-06", heart_rate: [{ timestamp: "2026-09-05T16:10:00Z", bpm: 60 }] });
  const result = readHealthToolResult(dir, { data_type: "heart_rate", heart_rate_detail: "hourly", days: 3 });
  assert.deepEqual(result.hourly_summaries.map((summary) => summary.hour), ["2026-09-06 00:00"]);
});

// 训练负荷：走完整读取路径，从落盘的原始运动对象算出三种口径，再按方法和运动类型读回。
const TL_PARAMS = readJson("training-load.json");
const MAX_HEART_RATE = readJson("heart-rate.json").max_heart_rate;

function workoutHeartRate(startIso, segments) {
  const samples = [];
  let second = 0;
  for (const [minutes, bpm] of segments) {
    for (let index = 0; index < minutes * 12; index += 1) {
      samples.push({ timestamp: new Date(Date.parse(startIso) + second * 1000).toISOString(), value: bpm });
      second += 5;
    }
  }
  return samples;
}

// 2026-09-05 一小时跑（心率分段），2026-09-06 半小时骑行，两天各有一条静息心率。
function trainingFixtures(dir) {
  const resting = (date) => ({ resting_heart_rate: [{ timestamp: `${date}T06:00:00+08:00`, value: 50 }] });
  mergeHealthData(dir, { date: "2026-09-05", ...resting("2026-09-05"), workouts: [{
    timestamp: "2026-09-05T07:00:00+08:00", end_time: "2026-09-05T08:00:00+08:00", duration_seconds: 3600,
    activity: "running", avg_heart_rate: 140, workout_load: 42,
    heart_rate: workoutHeartRate("2026-09-05T07:00:00+08:00", [[10, 120], [40, 140], [10, 160]]),
  }] });
  mergeHealthData(dir, { date: "2026-09-06", ...resting("2026-09-06"), workouts: [{
    timestamp: "2026-09-06T07:00:00+08:00", end_time: "2026-09-06T07:30:00+08:00", duration_seconds: 1800,
    activity: "indoor_cycling", avg_heart_rate: 130, workout_load: 21,
    heart_rate: workoutHeartRate("2026-09-06T07:00:00+08:00", [[30, 130]]),
  }] });
  return dir;
}

const tlRead = (dir, args) => readHealthToolResult(dir, { data_type: "training_load", ...args }).training_load;

test("训练负荷按方法和运动类型读取，今天标记为暂定", (t) => {
  freezeClock(t);
  const dir = trainingFixtures(tmpDataDir());
  const result = tlRead(dir, { days: 3 });

  assert.equal(result.method, "trimp_average");
  assert.equal(result.unit, "trimp");
  assert.equal(result.activity, "all");
  assert.equal(result.metadata.parameters.max_heart_rate, MAX_HEART_RATE);
  assert.equal(result.metadata.parameters.max_heart_rate_source, "heart-rate.json");
  assert.equal(result.metadata.parameters.ctl_time_constant_days, TL_PARAMS.ctl_time_constant_days);
  assert.equal(result.metadata.formula_source, TL_PARAMS.formula_source);
  assert.equal(result.metadata.data_scope, "recorded_workouts");
  assert.equal(result.metadata.sync_completeness, "unverified");
  assert.deepEqual(result.initialization, {
    start_date: "2026-09-05", initial_ctl: 0, initial_atl: 0,
    initial_value_source: "configured", days_computed: 2, assumes_no_prior_training: false,
  });
  // 只返回查询窗口内的日期，窗口外的历史照常参与递推。
  assert.deepEqual(result.daily.map((day) => day.date), ["2026-09-05", "2026-09-06"]);
  assert.equal(result.window.days, 3);
  assert.equal(result.daily[0].load, 84.8, "一小时 × 平均心率 140 的 TRIMP");
  assert.equal(result.daily[0].ctl, 2, "首日 CTL 是当日负荷按 42 天时间常数递推");
  assert.equal(result.daily[1].provisional, true);
  assert.equal(result.summary.date, "2026-09-06");
  assert.equal(result.summary.tsb, -9.3, "TSB 是当天训练前的 CTL 与 ATL 之差");
  assert.equal(result.summary.provisional, true);
  assert.equal(result.window_load, 117.7);

  // 三种口径各自独立：设备负荷用 workout_load，积分法按心率序列积分。
  assert.equal(tlRead(dir, { days: 3, method: "device_load" }).daily[0].load, 42);
  assert.equal(tlRead(dir, { days: 3, method: "device_load" }).unit, "workout_load");
  assert.equal(tlRead(dir, { days: 3, method: "trimp_integrated" }).daily[0].load, 87.6);

  const cycling = tlRead(dir, { days: 3, activity: "indoor_cycling" });
  assert.equal(cycling.activity, "indoor_cycling");
  assert.equal(cycling.initialization.start_date, "2026-09-06");
  assert.deepEqual(cycling.daily.map((day) => day.load), [32.9], "按类型读取时序列从该类型的首场运动起算");
  assert.equal(cycling.activities, undefined, "按类型读取时不再另外拆分");

  assert.deepEqual(result.activities.map((entry) => entry.activity), ["indoor_cycling", "running"]);
  near(result.activities.reduce((sum, entry) => sum + entry.load, 0), result.window_load, "全部运动等于各类型之和");
  assert.equal(result.activities[0].workouts, 1);
});

test("训练负荷明细给出每场运动的三种口径、覆盖时间与分日依据", (t) => {
  freezeClock(t);
  const dir = trainingFixtures(tmpDataDir());
  const [cycling, running] = tlRead(dir, { days: 3, training_load_detail: "workouts" }).workouts;

  assert.equal(running.type, "running");
  assert.equal(running.start, "9/5 07:00");
  assert.equal(running.end, "9/5 08:00");
  assert.equal(running.duration_seconds, 3600);
  assert.deepEqual(running.dates, ["2026-09-05"]);
  assert.deepEqual(running.daily_split, [{ date: "2026-09-05", load: 84.8, allocation: "exact" }]);
  assert.deepEqual(running.loads.trimp_average.basis, {
    duration_seconds: 3600, average_heart_rate: 140, resting_heart_rate: 50,
    resting_heart_rate_date: "2026-09-05", max_heart_rate: MAX_HEART_RATE, hr_ratio: 0.643,
  });
  assert.equal(running.loads.trimp_integrated.coverage.covered_seconds, 3600);
  assert.equal(running.loads.trimp_integrated.coverage.uncovered_seconds, 0);
  assert.deepEqual(running.loads.device_load, { load: 42, status: "computed", basis: { field: "workout_load" } });

  assert.equal(cycling.type, "indoor_cycling");
  assert.equal(cycling.loads.trimp_integrated.load, 32.9);
});

test("训练负荷按 activity 筛选时，workouts 明细与历史/窗口计数同步过滤", (t) => {
  freezeClock(t);
  const dir = trainingFixtures(tmpDataDir());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 窗口外再加一场跑步，区分 workouts_in_history 与 workouts_in_window。
  mergeHealthData(dir, {
    date: "2026-09-01",
    resting_heart_rate: [{ timestamp: "2026-09-01T06:00:00+08:00", value: 50 }],
    workouts: [{
      timestamp: "2026-09-01T07:00:00+08:00", duration_seconds: 1800,
      activity: "running", avg_heart_rate: 135, workout_load: 20,
    }],
  });

  const running = tlRead(dir, { days: 2, activity: "running", training_load_detail: "workouts" });
  assert.equal(running.activity, "running");
  assert.equal(running.metadata.workouts_in_history, 2);
  assert.equal(running.metadata.workouts_in_window, 1);
  assert.deepEqual(running.workouts.map((w) => w.type), ["running"]);

  const cycling = tlRead(dir, { days: 2, activity: "indoor_cycling", training_load_detail: "workouts" });
  assert.equal(cycling.metadata.workouts_in_history, 1);
  assert.equal(cycling.metadata.workouts_in_window, 1);
  assert.deepEqual(cycling.workouts.map((w) => w.type), ["indoor_cycling"]);

  const absent = tlRead(dir, { days: 2, activity: "swimming", training_load_detail: "workouts" });
  assert.deepEqual(absent.daily, []);
  assert.equal(absent.summary, null);
  assert.equal(absent.metadata.workouts_in_history, 0);
  assert.equal(absent.metadata.workouts_in_window, 0);
  assert.deepEqual(absent.workouts, []);
});

test("改查询窗口不改变同一天的训练负荷结果", (t) => {
  freezeClock(t);
  const dir = trainingFixtures(tmpDataDir());
  const short = tlRead(dir, { days: 2 });
  const long = tlRead(dir, { days: 30 });
  assert.deepEqual(short.daily, long.daily.slice(-2));
  assert.deepEqual(short.summary, long.summary);
  assert.deepEqual(short.initialization, long.initialization);
});

test("补传和修正后的运动会重算训练负荷", (t) => {
  freezeClock(t);
  const partial = tmpDataDir();
  const complete = tmpDataDir();
  const running = {
    timestamp: "2026-09-05T07:00:00+08:00", end_time: "2026-09-05T08:00:00+08:00", duration_seconds: 3600,
    activity: "running", avg_heart_rate: 140, workout_load: 42,
    heart_rate: workoutHeartRate("2026-09-05T07:00:00+08:00", [[10, 120], [40, 140], [10, 160]]),
  };
  const firstHalf = { ...running, heart_rate: running.heart_rate.slice(0, 2400) };
  for (const dir of [partial, complete]) mergeHealthData(dir, { date: "2026-09-05", resting_heart_rate: [{ timestamp: "2026-09-05T06:00:00+08:00", value: 50 }] });
  // 先传一段残缺的心率序列，再补一次完整的：与一次传完整结果一致。
  mergeHealthData(partial, { date: "2026-09-05", workouts: [firstHalf] });
  mergeHealthData(partial, { date: "2026-09-05", workouts: [running] });
  mergeHealthData(complete, { date: "2026-09-05", workouts: [running] });
  assert.deepEqual(tlRead(partial, { days: 2 }), tlRead(complete, { days: 2 }));

  // 同一开始时间的记录被修正后，负荷跟着变。
  const before = tlRead(complete, { days: 2 }).daily[0].load;
  mergeHealthData(complete, { date: "2026-09-05", workouts: [{ ...running, duration_seconds: 1800, end_time: "2026-09-05T07:30:00+08:00" }] });
  assert.equal(tlRead(complete, { days: 2 }).daily[0].load, before / 2);
});

test("没有运动记录与运动算不出来是两种状态", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  assert.equal(readHealthToolResult(dir, { data_type: "training_load", days: 3 }).training_load, null, "全历史没有运动时没有可递推的序列");

  // 有运动但缺平均心率、缺设备负荷，也不产生静息心率：算不出来的一天保留缺失状态。
  mergeHealthData(dir, { date: "2026-09-05", workouts: [{ timestamp: "2026-09-05T07:00:00+08:00", duration_seconds: 3600, activity: "running" }] });
  const result = tlRead(dir, { days: 3 });
  assert.deepEqual(result.daily.map((day) => day.date), ["2026-09-05", "2026-09-06"]);
  assert.equal(result.daily[0].load_status, "partial");
  assert.equal(result.daily[0].workouts, 1);
  // 每种口径只报自己的缺失原因，互不影响。
  assert.deepEqual(result.daily[0].uncomputable, [{ activity: "running", reason: "missing_average_heart_rate" }]);
  assert.deepEqual(tlRead(dir, { days: 3, method: "trimp_integrated" }).daily[0].uncomputable, [{ activity: "running", reason: "no_heart_rate_samples" }]);
  assert.deepEqual(tlRead(dir, { days: 3, method: "device_load" }).daily[0].uncomputable, [{ activity: "running", reason: "missing_workout_load" }]);
  assert.equal(result.daily[0].load, 0, "已计算部分的负荷小计");
  assert.equal(result.daily[0].ctl, null, "不把缺失的负荷当作零，不给貌似完整的指标");
  assert.equal(result.daily[0].metrics_status, "blocked");
  assert.equal(result.daily[1].metrics_status, "blocked", "缺失状态保留到之后的日期");
  assert.equal(result.daily[1].blocked_since, "2026-09-05");
  assert.equal(result.daily[1].load_status, "complete", "这一天没有已入库运动，不是算不出来");
  assert.equal(result.daily[1].workouts, 0);
  assert.equal(result.summary.ctl, null);

  // 静息心率缺失只影响两种 TRIMP，设备负荷照常。
  mergeHealthData(dir, { date: "2026-09-05", workouts: [{ timestamp: "2026-09-05T07:00:00+08:00", duration_seconds: 3600, activity: "running", workout_load: 30 }] });
  const deviceOnly = tlRead(dir, { days: 3, method: "device_load" });
  assert.equal(deviceOnly.daily[0].load, 30);
  assert.equal(deviceOnly.daily[0].ctl, 0.7, "设备负荷的输入齐全，照常递推");
});

test("最大心率取自两个算法共用的配置文件", (t) => {
  freezeClock(t);
  const dir = trainingFixtures(tmpDataDir());
  const minutes = Array.from({ length: 420 }, (_, index) => new Date(Date.parse("2026-09-05T23:00:00+08:00") + index * 60000).toISOString());
  mergeHealthData(dir, {
    date: "2026-09-06",
    heart_rate: minutes.map((timestamp) => ({ timestamp, value: 52 })),
    stress: minutes.filter((_, index) => index % 10 === 0).map((timestamp) => ({ timestamp, value: 18, level: 1 })),
    sleep: [{ session_start_time: "2026-09-05T23:00:00+08:00", session_end_time: "2026-09-06T06:00:00+08:00", duration_seconds: 25200, stages: [] }],
  });
  const battery = readDailyToolResult(dir, { days: 3, include: ["body_battery"] }).body_battery;
  assert.equal(battery.max_heart_rate_setting, MAX_HEART_RATE);
  assert.equal(readJson("body-battery.json").max_heart_rate, undefined, "身体电量参数文件里不再另存一份最大心率");
  assert.equal(tlRead(dir, { days: 3 }).metadata.parameters.max_heart_rate, MAX_HEART_RATE);
});

test("daily summary separates main_sleep_min from naps and current_status keeps latest_main_sleep", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const date = "2026-09-06";
  mergeHealthData(dir, {
    date,
    sleep: [
      morningSleepSpan("01:00:00", "07:00:00", "deep"),
      morningSleepSpan("13:00:00", "13:45:00", "nap"),
    ],
  });
  const summary = readDailyToolResult(dir, { days: 1 }).summaries[0];
  assert.equal(summary.sleep.duration_min, 405);
  assert.equal(summary.sleep.main_sleep_min, 360);
  assert.equal(summary.sleep.nap_min, 45);
  assert.equal(summary.sleep.main_sleep_min + summary.sleep.nap_min, summary.sleep.duration_min);

  const status = readHealthToolResult(dir, { data_type: "current_status" });
  assert.equal(status.latest_sleep.type, "nap", "latest_sleep keeps chronological order for compatibility");
  assert.equal(status.latest_main_sleep.type, "sleep", "latest_main_sleep is not shadowed by a daytime nap");
  assert.equal(status.latest_main_sleep.total_minutes, 360);

  // 仅午睡、无主睡眠的日期：main_sleep_min 为 0，latest_main_sleep 为 null。
  const napOnlyDir = tmpDataDir();
  t.after(() => fs.rmSync(napOnlyDir, { recursive: true }));
  mergeHealthData(napOnlyDir, { date, sleep: [morningSleepSpan("13:00:00", "13:30:00", "nap")] });
  const napOnlySummary = readDailyToolResult(napOnlyDir, { days: 1 }).summaries[0];
  assert.equal(napOnlySummary.sleep.main_sleep_min, 0);
  assert.equal(napOnlySummary.sleep.nap_min, 30);
  const napOnlyStatus = readHealthToolResult(napOnlyDir, { data_type: "current_status" });
  assert.equal(napOnlyStatus.latest_sleep.type, "nap");
  assert.equal(napOnlyStatus.latest_main_sleep, null);

  // 起夜续睡归入 main_sleep_min，独立午睡仍归入 nap_min。
  const resumedDir = tmpDataDir();
  t.after(() => fs.rmSync(resumedDir, { recursive: true }));
  mergeHealthData(resumedDir, {
    date,
    sleep: [
      morningSleepSpan("02:25:00", "06:00:00", "light"),
      morningSleepSpan("07:11:00", "09:47:00", "nap"),
      morningSleepSpan("14:00:00", "14:30:00", "nap"),
    ],
  });
  const resumedSummary = readDailyToolResult(resumedDir, { days: 1 }).summaries[0];
  assert.equal(resumedSummary.sleep.main_sleep_min, 371);
  assert.equal(resumedSummary.sleep.nap_min, 30);
  assert.equal(resumedSummary.sleep.duration_min, 401);

  // current_status 的 latest_main_sleep 优先非续睡主段，不被后续续睡或午睡遮蔽。
  const resumedStatus = readHealthToolResult(resumedDir, { data_type: "current_status" });
  assert.equal(resumedStatus.latest_sleep.type, "nap");
  assert.equal(resumedStatus.latest_main_sleep.total_minutes, 215);
  assert.equal(resumedStatus.latest_main_sleep.continuation_of, undefined);

  // 无午睡只有主夜+早起续睡时，latest_sleep 为续睡、latest_main_sleep 仍指向主夜段。
  const contOnlyDir = tmpDataDir();
  t.after(() => fs.rmSync(contOnlyDir, { recursive: true }));
  mergeHealthData(contOnlyDir, {
    date,
    sleep: [
      morningSleepSpan("02:25:00", "06:00:00", "light"),
      morningSleepSpan("07:11:00", "08:00:00", "nap"),
    ],
  });
  const contOnlyStatus = readHealthToolResult(contOnlyDir, { data_type: "current_status" });
  assert.equal(contOnlyStatus.latest_sleep.total_minutes, 49);
  assert.ok(contOnlyStatus.latest_sleep.continuation_of);
  assert.equal(contOnlyStatus.latest_main_sleep.total_minutes, 215);
  assert.equal(contOnlyStatus.latest_main_sleep.continuation_of, undefined);
});

test("sleep sampled_vitals backfills cross-midnight samples, isolates watch stats and respects sleep_detail and config", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  // 前一日文件存放跨午夜前半夜的心率与血氧样本，包括全场最低心率 42@23:45 与最低血氧 93@23:50。
  mergeHealthData(dir, {
    date: "2026-09-05",
    heart_rate: [
      { timestamp: "2026-09-05T22:30:00+08:00", value: 38 }, // 入睡前，不计入睡眠
      { timestamp: "2026-09-05T23:15:00+08:00", value: 56 },
      { timestamp: "2026-09-05T23:45:00+08:00", value: 42 },
    ],
    spo2: [
      { timestamp: "2026-09-05T23:50:00+08:00", value: 93 },
    ],
  });
  mergeHealthData(dir, {
    date: "2026-09-06",
    heart_rate: [
      { timestamp: "2026-09-06T00:05:00+08:00", value: 42 }, // 并列最低，应保留最早时刻 23:45
      { timestamp: "2026-09-06T00:10:00+08:00", value: 50 },
      { timestamp: "2026-09-06T06:50:00+08:00", value: 68 },
      { timestamp: "2026-09-06T08:00:00+08:00", value: 95 }, // 醒后，不计入睡眠
    ],
    spo2: [
      { timestamp: "2026-09-06T01:00:00+08:00", value: 97 },
    ],
    sleep: [
      {
        session_start_time: "2026-09-05T23:10:00+08:00",
        session_end_time: "2026-09-06T07:10:00+08:00",
        duration_seconds: 28800,
        stages: [{ stage: "deep", start_time: "2026-09-05T23:10:00+08:00", end_time: "2026-09-06T07:10:00+08:00", duration_seconds: 28800 }],
      },
      morningSleepSpan("13:00:00", "13:30:00", "nap"),
    ],
    sleep_stats: [{
      timestamp: "2026-09-06T07:10:00+08:00",
      fall_asleep_time: "2026-09-05T23:10:00+08:00",
      avg_heart_rate: 49,
      avg_oxygen_saturation: 96,
      sleep_score: 82,
    }],
  });

  // 人为把前一日文件的 ingestedAt 改晚，验证跨午夜回溯不污染 days=1 窗口的 last_ingest_at。
  const prevPath = path.join(dir, "2026-09-05.json");
  const prevRec = JSON.parse(fs.readFileSync(prevPath, "utf8"));
  prevRec.ingestedAt = "2026-09-06T23:59:59.000Z";
  fs.writeFileSync(prevPath, JSON.stringify(prevRec));

  // 只查今天（days=1）也必须自动回溯前一日文件拿到前半夜样本。
  const read = readHealthToolResult(dir, { data_type: "sleep", days: 1 });
  assert.equal(read.last_ingest_at, FROZEN_NOW.toISOString(), "回溯前一日样本不得改变窗口的 last_ingest_at");
  const nap = read.recent_sleep_list.find((item) => item.type === "nap");
  const night = read.recent_sleep_list.find((item) => item.type === "sleep");
  assert.equal(Object.hasOwn(nap, "sampled_vitals"), false, "小睡不附带 sampled_vitals");
  assert.equal(night.sampled_vitals.source, "discrete_samples");
  assert.equal(night.sampled_vitals.hr_curve_step_min, 15);
  assert.deepEqual(night.sampled_vitals.heart_rate, {
    min: 42,
    min_at: "2026-09-05T15:45:00.000Z",
    min_local: "9/5 23:45",
    max: 68,
    max_at: "2026-09-05T22:50:00.000Z",
    max_local: "9/6 06:50",
    avg: 51.6,
    sample_count: 5,
  });
  assert.deepEqual(night.sampled_vitals.spo2, {
    min: 93,
    min_at: "2026-09-05T15:50:00.000Z",
    min_local: "9/5 23:50",
    max: 97,
    avg: 95,
    sample_count: 2,
  });
  assert.deepEqual(night.sampled_vitals.hr_curve, [
    { t: "23:15", hr: 56, min: 56, max: 56, n: 1 },
    { t: "23:45", hr: 42, min: 42, max: 42, n: 1 },
    { t: "00:00", hr: 46, min: 42, max: 50, n: 2 },
    { t: "06:45", hr: 68, min: 68, max: 68, n: 1 },
  ]);
  // 手环原生 sleep_stats 不受反查样本影响。
  assert.equal(read.recent_sleep_stats_list[0].avg_heart_rate, 49);

  // sleep_detail: "summary" 省略 hr_curve，仅留极值统计；current_status 默认 summary，显式 curve 才带曲线。
  const summaryOnly = readHealthToolResult(dir, { data_type: "sleep", days: 1, sleep_detail: "summary" });
  const nightSummary = summaryOnly.recent_sleep_list.find((item) => item.type === "sleep");
  assert.equal(nightSummary.sampled_vitals.heart_rate.min, 42);
  assert.equal(Object.hasOwn(nightSummary.sampled_vitals, "hr_curve"), false);
  assert.equal(Object.hasOwn(nightSummary.sampled_vitals, "hr_curve_step_min"), false);

  const statusDefault = readHealthToolResult(dir, { data_type: "current_status" });
  assert.equal(statusDefault.latest_main_sleep.sampled_vitals.heart_rate.min, 42);
  assert.equal(Object.hasOwn(statusDefault.latest_main_sleep.sampled_vitals, "hr_curve"), false);
  const statusWithCurve = readHealthToolResult(dir, { data_type: "current_status", sleep_detail: "curve" });
  assert.equal(statusWithCurve.latest_main_sleep.sampled_vitals.hr_curve.length, 4);

  // 修改 sleep.json 的 hr_curve_interval_minutes 立即对读取生效；缺省平滑回退 15，非法值明确报错。
  const sleepParams = readJson("sleep.json");
  const readFileSync = fs.readFileSync;
  let sleepJsonOverride = null;
  const configRead = mock.method(fs, "readFileSync", (file, ...args) => file === path.join(__dirname, "sleep.json") && sleepJsonOverride !== null
    ? JSON.stringify(sleepJsonOverride) : readFileSync(file, ...args));
  t.after(() => configRead.mock.restore());

  sleepJsonOverride = { ...sleepParams, hr_curve_interval_minutes: 30 };
  const coarse = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list.find((item) => item.type === "sleep");
  assert.equal(coarse.sampled_vitals.hr_curve_step_min, 30);
  assert.deepEqual(coarse.sampled_vitals.hr_curve.map((point) => point.t), ["23:00", "23:30", "00:00", "06:30"]);

  const { hr_curve_interval_minutes: _dropped, ...legacySleepParams } = sleepParams;
  sleepJsonOverride = legacySleepParams;
  const legacyRead = readHealthToolResult(dir, { data_type: "sleep", days: 1 }).recent_sleep_list.find((item) => item.type === "sleep");
  assert.equal(legacyRead.sampled_vitals.hr_curve_step_min, 15);
  assert.equal(legacyRead.sampled_vitals.hr_curve[0].t, "23:15");

  sleepJsonOverride = { ...sleepParams, hr_curve_interval_minutes: 0 };
  assert.throws(() => readHealthToolResult(dir, { data_type: "sleep", days: 1 }), /hr_curve_interval_minutes/);
  configRead.mock.restore();

  // 无心率/血氧样本时如实输出 null / []，绝不补 0。
  const emptyVitalsDir = tmpDataDir();
  t.after(() => fs.rmSync(emptyVitalsDir, { recursive: true }));
  mergeHealthData(emptyVitalsDir, { date: "2026-09-06", sleep: [morningSleepSpan("01:00:00", "07:00:00", "light")] });
  const [emptyNight] = readHealthToolResult(emptyVitalsDir, { data_type: "sleep", days: 1 }).recent_sleep_list;
  assert.deepEqual(emptyNight.sampled_vitals, {
    source: "discrete_samples",
    hr_curve_step_min: 15,
    heart_rate: null,
    spo2: null,
    hr_curve: [],
  });
});

test("intraday adaptively downsamples across all tiers and supports drill-down, overrides and raw mode", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  mergeHealthData(dir, {
    date: "2026-09-05",
    heart_rate: [
      { timestamp: "2026-09-05T10:01:00+08:00", value: 70 },
      { timestamp: "2026-09-05T10:04:00+08:00", value: 80 },
      { timestamp: "2026-09-05T10:20:00+08:00", value: 90 },
    ],
    steps_bucket_seconds: 60,
    steps: [
      { timestamp: "2026-09-05T10:01:00+08:00", value: 120 },
      { timestamp: "2026-09-05T10:04:00+08:00", value: 80 },
    ],
    spo2: [{ timestamp: "2026-09-05T10:02:00+08:00", value: 98 }],
    stress: [{ timestamp: "2026-09-05T10:02:00+08:00", value: 32, level: 2 }],
    temperature: [{ timestamp: "2026-09-05T10:02:00+08:00", value: 36.4 }],
    heart_rate_coverage: [{ timestamp: "2026-09-05T10:00:00+08:00", end_time: "2026-09-05T11:00:00+08:00", status: "observed" }],
  });
  mergeHealthData(dir, {
    date: "2026-09-06",
    heart_rate: [{ timestamp: "2026-09-06T08:00:00+08:00", value: 64 }],
  });

  // 全部 6 档自适应步长验证。
  const tierCases = [
    [{ from: "2026-09-05 10:00", to: "2026-09-05 12:00" }, 1],
    [{ from: "2026-09-05 08:00", to: "2026-09-05 14:00" }, 5],
    [{ from: "2026-09-05 06:00", to: "2026-09-05 18:00" }, 10],
    [{ from: "2026-09-05", to: "2026-09-05" }, 15],
    [{ days: 3 }, 30],
    [{ days: 5 }, 60],
  ];
  for (const [args, expectedStep] of tierCases) {
    const res = readHealthToolResult(dir, { data_type: "timeseries", ...args });
    assert.equal(res.step_min, expectedStep, JSON.stringify(args));
  }

  // 15 分钟整日聚合：按桶统计 avg/min/max/n，步数求和，默认不带 heart_rate_coverage。
  const oneDay = readHealthToolResult(dir, { data_type: "timeseries", from: "2026-09-05", to: "2026-09-05" });
  assert.equal(oneDay.data_type, "timeseries");
  assert.equal(Object.hasOwn(oneDay, "time_range"), false);
  assert.equal(oneDay.days, 1);
  assert.equal(oneDay.step_min, 15);
  assert.match(oneDay.note, /15-min/);
  assert.equal(oneDay.timeseries.length, 1);
  assert.deepEqual(oneDay.timeseries[0].heart_rate, [
    { t: "10:00", avg: 75, min: 70, max: 80, n: 2 },
    { t: "10:15", avg: 90, min: 90, max: 90, n: 1 },
  ]);
  assert.deepEqual(oneDay.timeseries[0].steps, [{ t: "10:00", sum: 200 }]);
  assert.deepEqual(oneDay.timeseries[0].temperature, [{ t: "10:00", avg: 36.4, min: 36.4, max: 36.4, n: 1 }]);
  assert.equal(oneDay.timeseries[0].heart_rate_coverage, undefined, "默认只返回 6 类数值曲线");

  // 缩小 from/to 到 <=2h 自动下钻为 1 分钟，且精确截窗。
  const drill = readHealthToolResult(dir, { data_type: "timeseries", from: "2026-09-05T10:00:00+08:00", to: "2026-09-05T10:10:00+08:00", metrics: ["heart_rate", "steps"] });
  assert.equal(drill.step_min, 1);
  assert.deepEqual(drill.timeseries[0].heart_rate, [
    { t: "10:01", avg: 70, min: 70, max: 70, n: 1 },
    { t: "10:04", avg: 80, min: 80, max: 80, n: 1 },
  ]);
  assert.deepEqual(drill.timeseries[0].steps, [
    { t: "10:01", sum: 120 },
    { t: "10:04", sum: 80 },
  ]);
  assert.equal(drill.timeseries[0].spo2, undefined);

  // 显式 bucket_minutes 覆盖自适应，resolution='raw' 返回原始点，多日按日期升序。
  const custom = readHealthToolResult(dir, { data_type: "timeseries", days: 2, metrics: ["heart_rate"], bucket_minutes: 30 });
  assert.equal(custom.step_min, 30);
  assert.equal(custom.resolution, "custom");
  assert.deepEqual(custom.timeseries.map((day) => day.date), ["2026-09-05", "2026-09-06"]);
  assert.deepEqual(custom.timeseries[0].heart_rate, [{ t: "10:00", avg: 80, min: 70, max: 90, n: 3 }]);

  const raw = readHealthToolResult(dir, { data_type: "timeseries", from: "2026-09-05 10:00", to: "2026-09-05 10:05", metrics: ["heart_rate"], resolution: "raw" });
  assert.equal(raw.step_min, null);
  assert.equal(raw.resolution, "raw");
  assert.deepEqual(raw.timeseries[0].heart_rate, [
    { ts: "2026-09-05T10:01:00+08:00", bpm: 70 },
    { ts: "2026-09-05T10:04:00+08:00", bpm: 80 },
  ]);

  // 单边 from（默认到 now）、单边 to（默认从当日零点起），以及微秒/空格带时区 ISO 时间戳。
  const fromOnly = readHealthToolResult(dir, { data_type: "timeseries", from: "2026-09-06 07:00", metrics: ["heart_rate"] });
  assert.equal(fromOnly.window.to, FROZEN_NOW.toISOString());
  assert.deepEqual(fromOnly.timeseries[0].heart_rate.map((p) => p.avg), [64]);

  const toOnly = readHealthToolResult(dir, { data_type: "timeseries", to: "2026-09-05 10:10", metrics: ["heart_rate"] });
  assert.equal(toOnly.window.from_local, "9/5 00:00");
  assert.equal(toOnly.timeseries[0].heart_rate.reduce((sum, p) => sum + p.n, 0), 2);

  const isoVariants = readHealthToolResult(dir, {
    data_type: "timeseries",
    from: "2026-09-05T10:00:00.123456+08:00",
    to: "2026-09-05 10:10:00+08:00",
    metrics: ["heart_rate"],
  });
  assert.equal(isoVariants.timeseries[0].heart_rate.length, 2);

  // 修改 intraday.json 立即生效，note 里的下钻阈值同步跟随配置。
  const intradayParams = readJson("intraday.json");
  const readFileSync = fs.readFileSync;
  const intradayMock = mock.method(fs, "readFileSync", (file, ...args) => file === path.join(__dirname, "intraday.json")
    ? JSON.stringify({ ...intradayParams, tiers: [{ max_span_minutes: 60, step_minutes: 1 }, { max_span_minutes: 1440, step_minutes: 20 }] })
    : readFileSync(file, ...args));
  t.after(() => intradayMock.mock.restore());
  const tuned = readHealthToolResult(dir, { data_type: "timeseries", from: "2026-09-05", to: "2026-09-05", metrics: ["heart_rate"] });
  assert.equal(tuned.step_min, 20);
  assert.match(tuned.note, /<=60 min/);
  intradayMock.mock.restore();
});

test("timeseries supports metrics filtering, from/to interval overlap and rejects invalid parameters", async (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  mergeHealthData(dir, {
    date: "2026-09-02",
    heart_rate: [
      { timestamp: "2026-09-02T07:00:00+08:00", value: 60 },
      { timestamp: "2026-09-02T09:00:00+08:00", value: 75 },
    ],
    stress: [{ timestamp: "2026-09-02T07:30:00+08:00", value: 28, level: 1 }],
    workouts: [
      { timestamp: "2026-09-02T06:30:00+08:00", end_time: "2026-09-02T07:15:00+08:00", duration_seconds: 2700, activity: "running" },
      { timestamp: "2026-09-02T18:00:00+08:00", end_time: "2026-09-02T18:30:00+08:00", duration_seconds: 1800, activity: "walking" },
    ],
    heart_rate_coverage: [
      { timestamp: "2026-09-02T05:00:00+08:00", end_time: "2026-09-02T07:00:00+08:00", status: "missing" },
      { timestamp: "2026-09-02T07:00:00+08:00", end_time: "2026-09-02T07:30:00+08:00", status: "observed" },
      { timestamp: "2026-09-02T08:00:00+08:00", end_time: "2026-09-02T09:00:00+08:00", status: "missing" },
    ],
    sleep_stats: [{
      timestamp: "2026-09-02T09:00:00+08:00",
      fall_asleep_time: "2026-09-01T23:00:00+08:00",
      wakeup_time: "2026-09-02T09:00:00+08:00",
      sleep_score: 80,
    }],
    sleep: [{
      session_start_time: "2026-09-01T23:00:00+08:00",
      session_end_time: "2026-09-02T07:10:00+08:00",
      duration_seconds: 29400,
      stages: [{ stage: "deep", start_time: "2026-09-01T23:00:00+08:00", end_time: "2026-09-02T07:10:00+08:00", duration_seconds: 29400 }],
    }],
  });

  // 不传 days，仅凭 from/to 自动定位 4 天前的历史日期，且按重叠关系过滤区间型数据（coverage 按半开区间排除边界相邻段）。
  const filtered = readHealthToolResult(dir, {
    data_type: "timeseries",
    from: "2026-09-02 07:00",
    to: "2026-09-02 08:00",
    resolution: "raw",
    metrics: ["heart_rate", "workouts", "heart_rate_coverage", "sleep_sessions", "sleep_stats"],
  });
  assert.equal(filtered.days, 1);
  assert.equal(filtered.window.span_minutes, 60);
  const [day] = filtered.timeseries;
  assert.equal(day.date, "2026-09-02");
  assert.deepEqual(day.heart_rate, [{ ts: "2026-09-02T07:00:00+08:00", bpm: 60 }]);
  assert.equal(day.stress, undefined, "未请求的指标不返回");
  assert.deepEqual(day.workouts.map((item) => item.activity), ["running"]);
  assert.deepEqual(day.heart_rate_coverage.map((item) => item.status), ["observed"]);
  assert.equal(day.sleep_sessions.length, 1);
  assert.equal(day.sleep_stats.length, 1, "sleep_stats 按入睡-醒来区间与查询窗重叠命中");

  // timeseries 显式开启降采样（resolution='auto' 与 bucket_minutes）。
  const seriesAuto = readHealthToolResult(dir, { data_type: "timeseries", from: "2026-09-02", to: "2026-09-02", metrics: ["heart_rate"], resolution: "auto" });
  assert.equal(seriesAuto.step_min, 15);
  assert.equal(seriesAuto.resolution, "auto");
  assert.deepEqual(seriesAuto.timeseries[0].heart_rate, [
    { t: "07:00", avg: 60, min: 60, max: 60, n: 1 },
    { t: "09:00", avg: 75, min: 75, max: 75, n: 1 },
  ]);
  const seriesCustom = readHealthToolResult(dir, { data_type: "timeseries", from: "2026-09-02", to: "2026-09-02", metrics: ["heart_rate"], bucket_minutes: 600 });
  assert.equal(seriesCustom.step_min, 600);
  assert.equal(seriesCustom.resolution, "custom");
  assert.deepEqual(seriesCustom.timeseries[0].heart_rate, [{ t: "00:00", avg: 67.5, min: 60, max: 75, n: 2 }]);

  // 非法或冲突参数必须明确报错，不静默兜底（含已下线的旧 data_type）。
  assert.throws(() => readHealthToolResult(dir, { data_type: "timeseries", from: "2026-09-02 10:00", to: "2026-09-02 09:00" }), /earlier/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "timeseries", from: "2026-02-30", to: "2026-03-01" }), /valid/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "timeseries", from: "2026-06-01", to: "2026-09-06" }), /62 days/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "timeseries", metrics: [] }), /non-empty/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "timeseries", metrics: ["bogus"] }), /unknown metric/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "timeseries", bucket_minutes: 0 }), /bucket_minutes/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "timeseries", resolution: "raw", bucket_minutes: 10 }), /raw/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "timeseries", resolution: "raw", bucket_minutes: 0 }), /raw/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "intraday" }), /unknown data_type/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "series" }), /unknown data_type/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "all" }), /unknown data_type/);
  assert.throws(() => readHealthToolResult(dir, { data_type: "sleep", sleep_detail: "invalid" }), /sleep_detail/);

  // 通过 MCP 协议调用非法时间窗返回结构化 isError: true。
  const server = createHealthMcpServer(dir);
  const client = new Client({ name: "error-check", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const bad = await client.callTool({ name: "health_get_timeseries", arguments: { from: "2026-09-02 12:00", to: "2026-09-02 10:00" } });
  assert.equal(bad.isError, true);
  await client.close();
  await server.close();
});

test("损坏或非对象日文件使 body_battery 与 training_load 降级为 uncomputable，不炸毁 all 也不静默覆盖原文件", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  mergeHealthData(dir, {
    date: "2026-09-06",
    steps: { total: 4200 },
    heart_rate: [{ timestamp: "2026-09-06T08:00:00+08:00", value: 68 }],
    resting_heart_rate: [{ timestamp: "2026-09-06T06:00:00+08:00", value: 52 }],
    sleep: [{
      session_start_time: "2026-09-05T23:00:00+08:00",
      session_end_time: "2026-09-06T06:30:00+08:00",
      duration_seconds: 27000,
      stages: [],
    }],
    workouts: [{
      timestamp: "2026-09-06T07:00:00+08:00",
      end_time: "2026-09-06T07:30:00+08:00",
      duration_seconds: 1800,
      activity: "running",
      avg_heart_rate: 140,
      workout_load: 30,
    }],
  });

  const corruptFile = path.join(dir, "2026-09-05.json");
  const expected = { status: "uncomputable", reason: "corrupt_day_file", date: "2026-09-05", file: "2026-09-05.json" };

  for (const payload of ["{broken json", "", "null", "123", "[]"]) {
    fs.writeFileSync(corruptFile, payload);

    assert.deepEqual(readDailyToolResult(dir, { days: 3, include: ["body_battery"] }).body_battery, expected);
    assert.deepEqual(readHealthToolResult(dir, { data_type: "training_load", days: 3 }).training_load, expected);

    const daily = readDailyToolResult(dir, { days: 3, include: ["summary", "workouts", "body_battery"] });
    assert.equal(daily.success, true);
    assert.deepEqual(daily.summaries.map((s) => s.date), ["2026-09-06"]);
    assert.equal(daily.recent_workout_list.length, 1);
    assert.deepEqual(daily.body_battery, expected);

    // 写入路径遇到已存在但损坏的日文件必须拒绝覆盖，保留现场。
    assert.throws(
      () => mergeHealthData(dir, { date: "2026-09-05", steps: { total: 100 } }),
      (error) => error.code === "CORRUPT_DAY_FILE" && error.file === "2026-09-05.json",
    );
    assert.equal(fs.readFileSync(corruptFile, "utf8"), payload);

    // 跨日睡眠落盘到损坏日文件时同样拒绝覆盖。
    assert.throws(
      () => mergeHealthData(dir, {
        date: "2026-09-06",
        sleep: [{
          session_start_time: "2026-09-04T23:00:00+08:00",
          session_end_time: "2026-09-05T07:00:00+08:00",
          duration_seconds: 28800,
          stages: [],
        }],
      }),
      (error) => error.code === "CORRUPT_DAY_FILE" && error.file === "2026-09-05.json",
    );
    assert.equal(fs.readFileSync(corruptFile, "utf8"), payload);
  }
});

test("health://day/{date} throws InternalError with filename on corrupt day files and InvalidParams when genuinely missing", async (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  mergeHealthData(dir, { date: "2026-09-06", steps: { total: 5000 } });
  const corruptFile = path.join(dir, "2026-09-05.json");

  const server = createHealthMcpServer(dir);
  const client = new Client({ name: "corrupt-resource-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  // Genuinely missing date keeps InvalidParams / "No health data"
  await assert.rejects(
    client.readResource({ uri: "health://day/2026-09-01" }),
    (error) => error.code === ErrorCode.InvalidParams && /No health data for 2026-09-01/.test(error.message),
  );

  // Listed corrupt day files fail with InternalError naming the corrupt file instead of pretending no data exists
  for (const payload of ["{broken json", "", "null", "123", "[]"]) {
    fs.writeFileSync(corruptFile, payload);
    const { resources } = await client.listResources();
    assert.ok(resources.some((item) => item.uri === "health://day/2026-09-05"));
    await assert.rejects(
      client.readResource({ uri: "health://day/2026-09-05" }),
      (error) => error.code === ErrorCode.InternalError && /corrupt day record: 2026-09-05\.json/.test(error.message),
    );
  }
});

test("POST /api/health and POST /cycle classify storage errors as 500 with structured ingest_error logs and client errors as 400", async (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ingestToken = "ingest-token-for-500-classification";
  const logs = [];
  t.mock.method(console, "log", (line) => {
    try { logs.push(JSON.parse(line)); } catch { /* ignore non-JSON */ }
  });

  const app = createApp({ dataDir: dir, ingestToken });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const postJson = (reqPath, body) => fetch(`${base}${reqPath}`, {
    method: "POST",
    headers: { authorization: `Bearer ${ingestToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  // 1. Corrupt day file -> 500 + structured ingest_error with error_code: CORRUPT_DAY_FILE
  fs.writeFileSync(path.join(dir, "2026-09-05.json"), "{broken json");
  const corruptRes = await postJson("/api/health", { date: "2026-09-05", steps: { total: 100 } });
  assert.equal(corruptRes.status, 500);
  assert.ok(logs.some((e) => e.event === "ingest_error" && e.path === "/api/health" && e.error_code === "CORRUPT_DAY_FILE"));

  // 2. Filesystem errors (EACCES / ENOSPC / EROFS) on POST /api/health and POST /cycle -> 500 + ingest_error
  for (const code of ["EACCES", "ENOSPC", "EROFS"]) {
    logs.length = 0;
    const writeMock = t.mock.method(fs, "writeFileSync", () => {
      const err = new Error(`${code}: simulated storage failure`);
      err.code = code;
      err.syscall = "open";
      throw err;
    });
    const healthRes = await postJson("/api/health", { date: "2026-09-06", steps: { total: 100 } });
    const cycleRes = await postJson("/cycle", { enabled: true, last_start: "2026-09-01", cycle_length_days: 28, cycle_period_days: 5 });
    writeMock.mock.restore();

    assert.equal(healthRes.status, 500);
    assert.equal(cycleRes.status, 500);
    assert.ok(logs.some((e) => e.event === "ingest_error" && e.path === "/api/health" && e.error_code === code));
    assert.ok(logs.some((e) => e.event === "ingest_error" && e.path === "/cycle" && e.error_code === code));
  }

  // 3. Client input validation errors -> 400 and no ingest_error log
  logs.length = 0;
  const badHealth = await postJson("/api/health", { date: "2026-02-30", steps: { total: 100 } });
  const badCycle = await postJson("/cycle", { enabled: "yes" });
  assert.equal(badHealth.status, 400);
  assert.equal(badCycle.status, 400);
  assert.equal(logs.some((e) => e.event === "ingest_error"), false);
});

test("bearerMiddleware uses crypto.timingSafeEqual across HTTP routes for valid, equal-length and different-length tokens", async (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ingestToken = "{{SECRET_04c7yfx3}}";
  const readToken = "read-secret-token-abcdef1234";
  const app = createApp({ dataDir: dir, ingestToken, readToken });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const request = (method, reqPath, headers = {}, body = null) => new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload !== null ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: raw }));
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });

  const timingSafeSpy = t.mock.method(crypto, "timingSafeEqual");

  // Missing header returns 401 cleanly.
  assert.equal((await request("GET", "/api/health")).status, 401);

  // Wrong tokens (empty, shorter, same-length, longer) must all go through timingSafeEqual without throwing.
  const callsBeforeWrong = timingSafeSpy.mock.callCount();
  assert.equal((await request("GET", "/api/health", { authorization: "" })).status, 401);
  assert.equal((await request("GET", "/api/health", { authorization: "Bearer short" })).status, 401);
  assert.equal((await request("GET", "/api/health", { authorization: `Bearer ${readToken.slice(0, -1)}X` })).status, 401);
  assert.equal((await request("GET", "/api/health", { authorization: `Bearer ${readToken}-extra-bytes` })).status, 401);
  assert.equal(timingSafeSpy.mock.callCount() - callsBeforeWrong, 4);

  // Valid read token succeeds on GET /api/health and passes auth on /mcp, while rejected on POST /api/health.
  const callsBeforeValid = timingSafeSpy.mock.callCount();
  assert.equal((await request("GET", "/api/health", { authorization: `Bearer ${readToken}` })).status, 200);
  assert.equal((await request("DELETE", "/mcp", { authorization: `Bearer ${readToken}` })).status, 400);
  assert.equal((await request("POST", "/api/health", { authorization: `Bearer ${readToken}` }, { date: "2026-09-06", steps: { total: 100 } })).status, 401);
  assert.equal((await request("POST", "/api/health", { authorization: `Bearer ${ingestToken}` }, { date: "2026-09-06", steps: { total: 100 } })).status, 200);
  assert.equal(timingSafeSpy.mock.callCount() - callsBeforeValid, 4);

  // Empty readToken disables read auth while still enforcing ingest auth.
  const openApp = createApp({ dataDir: dir, ingestToken, readToken: "" });
  const openServer = await new Promise((resolve) => {
    const s = openApp.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => openServer.close(resolve)));
  const openPort = openServer.address().port;
  const openRes = await new Promise((resolve, reject) => {
    http.get({ hostname: "127.0.0.1", port: openPort, path: "/api/health" }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    }).on("error", reject);
  });
  assert.equal(openRes, 200);
});

test("default port 47831 is aligned across health-server.js, Dockerfile, docker-compose.yml, .env.example and README.md", () => {
  const expectedPort = "47831";
  const serverSrc = fs.readFileSync(path.join(__dirname, "health-server.js"), "utf8");
  const dockerfile = fs.readFileSync(path.join(__dirname, "Dockerfile"), "utf8");
  const compose = fs.readFileSync(path.join(__dirname, "docker-compose.yml"), "utf8");
  const envExample = fs.readFileSync(path.join(__dirname, ".env.example"), "utf8");
  const readme = fs.readFileSync(path.join(__dirname, "README.md"), "utf8");

  assert.match(serverSrc, /DEFAULT_PORT\s*=\s*47831|HEALTH_MCP_PORT\s*\|\|\s*47831/);
  assert.match(dockerfile, /^ENV\s+HEALTH_MCP_PORT=47831$/m);
  assert.match(dockerfile, /^EXPOSE\s+47831$/m);
  assert.match(compose, /^\s+HEALTH_MCP_PORT:\s*\$\{HEALTH_MCP_PORT:-47831\}$/m);
  assert.match(compose, /127\.0\.0\.1:\$\{HEALTH_MCP_PORT:-47831\}:\$\{HEALTH_MCP_PORT:-47831\}/);
  assert.equal(envExample.match(/^HEALTH_MCP_PORT=(\d+)/m)?.[1], expectedPort);
  assert.equal(readme.match(/`HEALTH_MCP_PORT`\s*\|\s*[^|\n]*`(\d+)`/)?.[1], expectedPort);
  assert.equal(readme.match(/curl\s+http:\/\/127\.0\.0\.1:(\d+)\/healthz/)?.[1], expectedPort);
});

test("deploy/health-mcp.service runs as a dedicated non-root user and group with hardening directives", () => {
  const unit = fs.readFileSync(path.join(__dirname, "deploy", "health-mcp.service"), "utf8");
  const user = unit.match(/^User=(.+)$/m)?.[1]?.trim();
  const group = unit.match(/^Group=(.+)$/m)?.[1]?.trim();
  assert.ok(user && user !== "root" && user !== "0", `unexpected User=${user}`);
  assert.ok(group && group !== "root" && group !== "0", `unexpected Group=${group}`);
  assert.match(unit, /^NoNewPrivileges=true$/m);
  assert.match(unit, /^PrivateTmp=true$/m);
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.match(unit, /^ProtectHome=true$/m);
  assert.match(unit, /^ReadWritePaths=\/var\/lib\/health-mcp$/m);
});

test("stdio mode (--stdio) serves MCP JSON-RPC on stdout without HEALTH_INGEST_TOKEN or log pollution", async (t) => {
  const { spawn } = require("node:child_process");
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  mergeHealthData(dir, {
    date: formatLocalDate(new Date()),
    steps: { total: 4321 },
  });

  const env = { ...process.env };
  delete env.HEALTH_INGEST_TOKEN;
  delete env.HEALTH_MCP_ACCESS_TOKEN;

  const child = spawn(process.execPath, [path.join(__dirname, "health-server.js"), "--stdio", "--data-dir", dir], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    if (!child.killed) child.kill("SIGTERM");
  });

  const responses = new Map();
  let stdoutBuf = "";
  let stderrText = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderrText += chunk; });

  const waiters = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      // Every stdout line MUST be valid JSON-RPC (no stray console.log output).
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        responses.set(msg.id, msg);
        const resolve = waiters.get(msg.id);
        if (resolve) {
          waiters.delete(msg.id);
          resolve(msg);
        }
      }
    }
  });

  const waitForId = (id) => {
    if (responses.has(id)) return Promise.resolve(responses.get(id));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for JSON-RPC id=${id}; stderr=${stderrText}`)), 3000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };

  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "stdio-test", version: "1.0.0" },
    },
  })}\n`);
  const initRes = await waitForId(1);
  assert.equal(initRes.result?.serverInfo?.name, "health");

  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "health_get_status", arguments: {} },
  })}\n`);
  const callRes = await waitForId(2);
  const payload = JSON.parse(callRes.result.content[0].text);
  assert.equal(payload.today_steps, 4321);
  assert.match(stderrText, /stdio mode/);

  child.stdin.end();
  await new Promise((resolve) => child.once("exit", resolve));
});

test("parseCliArgs rejects missing/flag-like --data-dir and unknown flags, and stdio redirects log/info/debug to stderr", (t) => {
  const { spawnSync } = require("node:child_process");
  assert.deepEqual(parseCliArgs([]), { stdio: false, dataDir: null });
  assert.deepEqual(parseCliArgs(["--stdio", "--data-dir", "/tmp/h"]), { stdio: true, dataDir: "/tmp/h" });
  assert.deepEqual(parseCliArgs(["--data-dir=/tmp/h", "--stdio"]), { stdio: true, dataDir: "/tmp/h" });
  assert.throws(() => parseCliArgs(["--data-dir", "--stdio"]), /requires a path/);
  assert.throws(() => parseCliArgs(["--data-dir"]), /requires a path/);
  assert.throws(() => parseCliArgs(["--data-dir="]), /requires a path/);
  assert.throws(() => parseCliArgs(["--data-dir=--stdio"]), /requires a path/);
  assert.throws(() => parseCliArgs(["--sdtio"]), /Unknown CLI argument: --sdtio/);
  assert.throws(() => parseCliArgs(["extra"]), /Unknown CLI argument: extra/);

  // 拼错 flag 时进程直接失败退出，不误启 HTTP 服务。
  const badFlag = spawnSync(process.execPath, [path.join(__dirname, "health-server.js"), "--sdtio"], { encoding: "utf8" });
  assert.notEqual(badFlag.status, 0);
  assert.match(badFlag.stderr, /Unknown CLI argument: --sdtio/);

  // startStdioServer 将 console.log / console.info / console.debug 全部转发到 stderr，stdout 保持洁净。
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = `
    const { startStdioServer } = require(${JSON.stringify(path.join(__dirname, "health-server.js"))});
    startStdioServer(${JSON.stringify(dir)}).then(async ({ server, transport }) => {
      console.log("log_probe");
      console.info("info_probe");
      console.debug("debug_probe");
      await transport.close();
      await server.close();
    });
  `;
  const run = spawnSync(process.execPath, ["-e", probe], { input: "", encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /log_probe/);
  assert.match(run.stderr, /info_probe/);
  assert.match(run.stderr, /debug_probe/);
});

test("hourlyHeartRateSummaries 复用模块级格式化器并按 15 分钟桶增量归并", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const baseMs = Date.parse("2026-09-06T00:00:00+08:00");
  // 午夜 00:00-00:59 跨越 4 个 15 分钟桶（min=48 在第 1 桶、max=132 在第 4 桶，样本数不等以检验加权均值为按总和算）
  const midnightSamples = [
    ...Array.from({ length: 10 }, (_, i) => ({ timestamp: new Date(baseMs + i * 60000).toISOString(), bpm: i === 0 ? 48 : 60 })),
    ...Array.from({ length: 20 }, (_, i) => ({ timestamp: new Date(baseMs + (15 + i * 0.5) * 60000).toISOString(), bpm: 70 })),
    ...Array.from({ length: 15 }, (_, i) => ({ timestamp: new Date(baseMs + (30 + i) * 60000).toISOString(), bpm: 80 })),
    ...Array.from({ length: 5 }, (_, i) => ({ timestamp: new Date(baseMs + (45 + i) * 60000).toISOString(), bpm: i === 4 ? 132 : 90 })),
  ];
  // 08:00-08:14 单一 15 分钟桶 15 条样本；23:45-23:59 单一 15 分钟桶 15 条样本
  const morningSamples = Array.from({ length: 15 }, (_, i) => ({
    timestamp: new Date(baseMs + (8 * 60 + i) * 60000).toISOString(),
    bpm: 75 + i,
  }));
  const lateSamples = Array.from({ length: 15 }, (_, i) => ({
    timestamp: new Date(baseMs + (23 * 60 + 45 + i) * 60000).toISOString(),
    bpm: 62 + (i % 5),
  }));
  mergeHealthData(dir, { date: "2026-09-06", heart_rate: [...midnightSamples, ...morningSamples, ...lateSamples] });

  const OrigDTF = Intl.DateTimeFormat;
  const origFormatToParts = OrigDTF.prototype.formatToParts;
  let dtfConstructs = 0;
  let formatToPartsCalls = 0;
  function SpyDTF(...args) {
    dtfConstructs += 1;
    return new OrigDTF(...args);
  }
  SpyDTF.prototype = OrigDTF.prototype;
  SpyDTF.supportedLocalesOf = OrigDTF.supportedLocalesOf;
  Intl.DateTimeFormat = SpyDTF;
  OrigDTF.prototype.formatToParts = function spyFormatToParts(...args) {
    formatToPartsCalls += 1;
    return origFormatToParts.apply(this, args);
  };
  let result;
  try {
    result = readHealthToolResult(dir, { data_type: "heart_rate", heart_rate_detail: "hourly", days: 1 });
  } finally {
    Intl.DateTimeFormat = OrigDTF;
    OrigDTF.prototype.formatToParts = origFormatToParts;
  }

  assert.equal(dtfConstructs, 0, "不得在样本循环内新建 Intl.DateTimeFormat");
  assert.ok(formatToPartsCalls <= 6, `formatToParts 应仅按 15 分钟桶调用（<= 6），实际 ${formatToPartsCalls}`);
  const expectedMidnightSum = 48 + 9 * 60 + 20 * 70 + 15 * 80 + 4 * 90 + 132;
  assert.deepEqual(result.hourly_summaries, [
    { hour: "2026-09-06 00:00", hr_max: 132, hr_min: 48, hr_avg: Math.round(expectedMidnightSum / 50), sample_count: 50 },
    { hour: "2026-09-06 08:00", hr_max: 89, hr_min: 75, hr_avg: 82, sample_count: 15 },
    { hour: "2026-09-06 23:00", hr_max: 66, hr_min: 62, hr_avg: 64, sample_count: 15 },
  ]);
});

test("body_battery 全史计算只读取一次 sleep.json，且保留热更新与 extractBodyBatterySamples 透传/默认兼容", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const baseMs = Date.parse("2026-09-02T00:00:00+08:00");
  for (let d = 0; d < 5; d += 1) {
    const dayStart = baseMs + d * 86400000;
    const date = formatLocalDate(new Date(dayStart));
    const sleepStart = new Date(dayStart).toISOString();
    const sleepEnd = new Date(dayStart + 360 * 60000).toISOString();
    const contStart = new Date(dayStart + 420 * 60000).toISOString();
    const contEnd = new Date(dayStart + 480 * 60000).toISOString();
    mergeHealthData(dir, {
      date,
      heart_rate: Array.from({ length: 48 }, (_, i) => ({ timestamp: new Date(dayStart + i * 30 * 60000).toISOString(), value: 58 })),
      stress: Array.from({ length: 48 }, (_, i) => ({ timestamp: new Date(dayStart + i * 30 * 60000).toISOString(), value: 25 })),
      resting_heart_rate: [{ timestamp: sleepEnd, value: 52 }],
      sleep: [
        { session_start_time: sleepStart, session_end_time: sleepEnd, duration_seconds: 21600, stages: [{ stage: "light", start_time: sleepStart, end_time: sleepEnd, duration_seconds: 21600 }] },
        { session_start_time: contStart, session_end_time: contEnd, duration_seconds: 3600, stages: [{ stage: "nap", start_time: contStart, end_time: contEnd, duration_seconds: 3600 }] },
      ],
    });
  }

  const sleepJsonPath = path.join(__dirname, "sleep.json");
  const defaultParams = readJson("sleep.json");
  let sleepJsonOverride = null;
  let sleepReadCount = 0;
  const origReadFileSync = fs.readFileSync;
  const configRead = mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === sleepJsonPath) {
      sleepReadCount += 1;
      if (sleepJsonOverride !== null) return JSON.stringify(sleepJsonOverride);
    }
    return origReadFileSync.call(fs, file, ...args);
  });
  try {
    const first = readDailyToolResult(dir, { days: 3, include: ["body_battery"] }).body_battery;
    assert.equal(sleepReadCount, 1, `5 天 body_battery 应只读 1 次 sleep.json，实际 ${sleepReadCount}`);

    // 热更新：缩紧 continuation_max_gap_minutes 让 60 分钟后的补觉退回小睡，下次调用立即生效
    sleepJsonOverride = { ...defaultParams, continuation_max_gap_minutes: 30 };
    const second = readDailyToolResult(dir, { days: 3, include: ["body_battery"] }).body_battery;
    assert.equal(sleepReadCount, 2, "热更新后再次调用 body_battery 应重新读 1 次 sleep.json");
    assert.ok(second.contributions.sleep_recovery.minutes < first.contributions.sleep_recovery.minutes, "修改 sleep.json 后补觉不再按主睡眠充电");

    // extractBodyBatterySamples 兼容无第二参（默认读盘）与显式透传（不读盘）
    const dayRecord = JSON.parse(origReadFileSync.call(fs, path.join(dir, "2026-09-06.json"), "utf8"));
    const readsBefore = sleepReadCount;
    assert.deepEqual(
      extractBodyBatterySamples(dayRecord, { ...defaultParams, continuation_max_gap_minutes: 90 }).sleeps.map((s) => s.nap),
      [false, false],
    );
    assert.equal(sleepReadCount, readsBefore, "显式透传 sleepParams 时不应再读 sleep.json");
    assert.deepEqual(
      extractBodyBatterySamples(dayRecord).sleeps.map((s) => s.nap),
      [false, true],
      "不传 sleepParams 时应回退 readSleepParams() 读取当前配置",
    );
    assert.equal(sleepReadCount, readsBefore + 1);
  } finally {
    configRead.mock.restore();
  }
});

test("bodyBatteryFeed.pump 仅在拉取新文件时 splice，且流式结果与全量 walkBodyBattery 一致", (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  const baseMs = Date.parse("2026-09-02T00:00:00+08:00");
  const allHr = []; const allStress = []; const allSteps = []; const allSleeps = [];
  const restingByDate = new Map();
  for (let d = 0; d < 5; d += 1) {
    const dayStart = baseMs + d * 86400000;
    const date = formatLocalDate(new Date(dayStart));
    // 每天 360 条心率、144 条压力、48 条步数，保证循环内步数远大于文件数
    const hr = Array.from({ length: 360 }, (_, i) => ({ timestamp: new Date(dayStart + i * 4 * 60000).toISOString(), value: i < 105 ? 54 : 68 + (i % 15) }));
    const stress = Array.from({ length: 144 }, (_, i) => ({ timestamp: new Date(dayStart + i * 10 * 60000).toISOString(), value: i < 42 ? 18 : 30 + (i % 35) }));
    const steps = Array.from({ length: 48 }, (_, i) => ({ timestamp: new Date(dayStart + (480 + i * 15) * 60000).toISOString(), value: 120 }));
    // 包含跨午夜夜睡（前一天 23:30 入睡到当天 06:30 醒来）以覆盖 wakingDate 拉取路径
    const sleepStart = new Date(dayStart - 30 * 60000).toISOString();
    const sleepMid = new Date(dayStart + 180 * 60000).toISOString();
    const sleepEnd = new Date(dayStart + 390 * 60000).toISOString();
    mergeHealthData(dir, {
      date,
      heart_rate: hr,
      stress,
      steps,
      resting_heart_rate: [{ timestamp: sleepEnd, value: 52 + (d % 3) }],
      sleep: [{
        session_start_time: sleepStart,
        session_end_time: sleepEnd,
        duration_seconds: 25200,
        stages: [
          { stage: "deep", start_time: sleepStart, end_time: sleepMid, duration_seconds: 12600 },
          { stage: "light", start_time: sleepMid, end_time: sleepEnd, duration_seconds: 12600 },
        ],
      }],
    });
    const extracted = extractBodyBatterySamples(JSON.parse(fs.readFileSync(path.join(dir, `${date}.json`), "utf8")));
    allHr.push(...extracted.heartRate);
    allStress.push(...extracted.stress);
    allSteps.push(...extracted.steps);
    allSleeps.push(...extracted.sleeps);
    restingByDate.set(date, extracted.resting);
  }

  const origSplice = Array.prototype.splice;
  let spliceCalls = 0;
  Array.prototype.splice = function spySplice(...args) {
    spliceCalls += 1;
    return origSplice.apply(this, args);
  };
  let streamed;
  try {
    streamed = readDailyToolResult(dir, { days: 3, include: ["body_battery"] }).body_battery;
  } finally {
    Array.prototype.splice = origSplice;
  }

  // 5 个文件，每次真正 pullFile 前最多对 9 个缓冲各 splice 一次
  assert.ok(spliceCalls <= 5 * 9, `pump 不应在无需拉取的步骤 splice（期望 <= 45，实际 ${spliceCalls}）`);

  allHr.sort((a, b) => a[0] - b[0]);
  allStress.sort((a, b) => a[0] - b[0]);
  allSteps.sort((a, b) => a[0] - b[0]);
  allSleeps.sort((a, b) => a.start - b.start);
  const fullWalk = walkBodyBattery({
    heartRate: allHr,
    workoutHeartRate: [],
    heartRateCoverage: [],
    stress: allStress,
    steps: allSteps,
    sleeps: allSleeps,
    restingByDate,
    fromDate: "2026-09-04",
  }, BB_PARAMS);
  assert.equal(streamed.level, Math.round(fullWalk.level));
  assert.equal(streamed.daily.length, fullWalk.days.length);
  for (let i = 0; i < fullWalk.days.length; i += 1) {
    assert.equal(streamed.daily[i].date, fullWalk.days[i].date);
    assert.equal(streamed.daily[i].max, Math.round(fullWalk.days[i].max));
    assert.equal(streamed.daily[i].min, Math.round(fullWalk.days[i].min));
    assert.equal(streamed.daily[i].charged, Math.round(fullWalk.days[i].charged));
    assert.equal(streamed.daily[i].drained, Math.round(fullWalk.days[i].drained));
  }
  assert.equal(streamed.curve.length, fullWalk.curve.length);
});

test("body_battery 与 training_load 缓存命中零日文件读盘，且午夜检查点续算与全量冷算逐字段一致", (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 冻结在 2026-09-10 20:00+08:00，构造 10 天历史（09-01 .. 09-10）
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-09-10T20:00:00+08:00") });
  const baseMs = Date.parse("2026-09-01T00:00:00+08:00");

  const seedDay = (d, extra = {}) => {
    const dayStart = baseMs + d * 86400000;
    const date = formatLocalDate(new Date(dayStart));
    const sleepStart = new Date(dayStart - 30 * 60000).toISOString();
    const sleepMid = new Date(dayStart + 180 * 60000).toISOString();
    const sleepEnd = new Date(dayStart + 390 * 60000).toISOString();
    mergeHealthData(dir, {
      date,
      heart_rate: Array.from({ length: 72 }, (_, i) => ({
        timestamp: new Date(dayStart + i * 20 * 60000).toISOString(),
        value: i < 20 ? 54 : 66 + ((d + i) % 14),
      })),
      stress: Array.from({ length: 72 }, (_, i) => ({
        timestamp: new Date(dayStart + i * 20 * 60000).toISOString(),
        value: i < 20 ? 18 : 28 + ((d * 3 + i) % 45),
      })),
      steps: Array.from({ length: 24 }, (_, i) => ({
        timestamp: new Date(dayStart + (480 + i * 30) * 60000).toISOString(),
        value: 150,
      })),
      resting_heart_rate: [{ timestamp: sleepEnd, value: 50 + (d % 4) }],
      sleep: [{
        session_start_time: sleepStart,
        session_end_time: sleepEnd,
        duration_seconds: 25200,
        stages: [
          { stage: "deep", start_time: sleepStart, end_time: sleepMid, duration_seconds: 12600 },
          { stage: "light", start_time: sleepMid, end_time: sleepEnd, duration_seconds: 12600 },
        ],
      }],
      ...extra,
    });
  };

  for (let d = 0; d < 10; d += 1) {
    // 09-08（d=7）注入跨 09-09 午夜的运动恢复心率与覆盖区间，验证检查点跨午夜补读不丢失
    if (d === 7) {
      const d7Start = baseMs + d * 86400000;
      seedDay(d, {
        heart_rate_coverage: [{
          timestamp: new Date(d7Start + 23 * 3600000 + 50 * 60000).toISOString(),
          end_time: new Date(d7Start + 24 * 3600000 + 25 * 60000).toISOString(),
          status: "observed",
        }],
        workouts: [{
          timestamp: new Date(d7Start + 23 * 3600000 + 30 * 60000).toISOString(),
          end_time: new Date(d7Start + 23 * 3600000 + 55 * 60000).toISOString(),
          duration_seconds: 1500,
          activity: "running",
          avg_heart_rate: 152,
          workout_load: 42,
          heart_rate: [
            { timestamp: new Date(d7Start + 23 * 3600000 + 40 * 60000).toISOString(), value: 155 },
            { timestamp: new Date(d7Start + 24 * 3600000 + 5 * 60000).toISOString(), value: 118 },
          ],
        }],
      });
    } else if (d % 3 === 0) {
      const dayStart = baseMs + d * 86400000;
      seedDay(d, {
        workouts: [{
          timestamp: new Date(dayStart + 10 * 3600000).toISOString(),
          end_time: new Date(dayStart + 10 * 3600000 + 1800000).toISOString(),
          duration_seconds: 1800,
          activity: "running",
          avg_heart_rate: 145,
          workout_load: 35,
        }],
      });
    } else {
      seedDay(d);
    }
  }

  // 把当前目录完整镜像到一个从未访问过的临时目录做冷算基准对照
  const freshMirror = (fn) => {
    const mirror = tmpDataDir();
    try {
      for (const name of fs.readdirSync(dir)) {
        fs.copyFileSync(path.join(dir, name), path.join(mirror, name));
      }
      return fn(mirror);
    } finally {
      fs.rmSync(mirror, { recursive: true, force: true });
    }
  };
  const freshBodyBattery = (days) => freshMirror((mirror) => readDailyToolResult(mirror, { days, include: ["body_battery"] }).body_battery);
  const freshTrainingLoad = (args) => freshMirror((mirror) => readHealthToolResult(mirror, { data_type: "training_load", ...args }).training_load);

  const countDayReads = (fn) => {
    const orig = fs.readFileSync;
    let dayReads = 0;
    const spy = mock.method(fs, "readFileSync", (file, ...rest) => {
      if (typeof file === "string" && file.startsWith(dir) && /\d{4}-\d{2}-\d{2}\.json$/.test(file)) {
        dayReads += 1;
      }
      return orig.call(fs, file, ...rest);
    });
    try {
      return { value: fn(), dayReads };
    } finally {
      spy.mock.restore();
    }
  };

  // 1) 首次冷算 + 命中全结果缓存（0 次日文件读盘）+ 返回值深拷贝防调用方污染
  const bbCold = bodyBattery(dir, 3);
  bbCold.level = -999;
  const bbHit = countDayReads(() => bodyBattery(dir, 3));
  assert.equal(bbHit.dayReads, 0, "数据与配置未变时 bodyBattery 应直接命中全结果缓存（0 次日文件读盘）");
  assert.notEqual(bbHit.value.level, -999, "返回副本不应与缓存共享可变引用");
  assert.deepEqual(bbHit.value, freshBodyBattery(3));

  // 同目录不同 days 窗口命中午夜检查点：days=1 只读今天 1 个文件
  const bbOneDay = countDayReads(() => bodyBattery(dir, 1));
  assert.equal(bbOneDay.dayReads, 1, `days=1 从午夜检查点续算应只读今日 1 个文件，实际 ${bbOneDay.dayReads}`);
  assert.deepEqual(bbOneDay.value, freshBodyBattery(1));

  // 2) 今日（09-10）增量上传：消灭双扫 + 从午夜检查点 O(1 天) 续算，且覆盖 09-08 跨 09-09 午夜样本
  const todayStart = baseMs + 9 * 86400000;
  mergeHealthData(dir, {
    date: "2026-09-10",
    heart_rate: [{ timestamp: new Date(todayStart + 19 * 3600000).toISOString(), value: 148 }],
    stress: [{ timestamp: new Date(todayStart + 19 * 3600000 + 30 * 60000).toISOString(), value: 82 }],
  });
  const bbTodayUpdated = countDayReads(() => bodyBattery(dir, 1));
  // scan 只重读 09-10（1 次），feed 从 09-09 午夜续算读 09-08（跨午夜）+ 09-09 + 09-10（3 次）= 4 次，远小于 10×2=20 次
  assert.equal(bbTodayUpdated.dayReads, 4, `今日增量上传后应走标量缓存 + 午夜检查点续算（4 次读盘），实际 ${bbTodayUpdated.dayReads}`);
  assert.deepEqual(bbTodayUpdated.value, freshBodyBattery(1));

  // 3) 历史日补传（09-04）：自动回退到 09-03 午夜检查点向后重算，跳过 09-01/09-02，且与全量冷算完全一致
  const d3Start = baseMs + 3 * 86400000;
  mergeHealthData(dir, {
    date: "2026-09-04",
    heart_rate: [{ timestamp: new Date(d3Start + 14 * 3600000).toISOString(), value: 165 }],
  });
  const bbBackfill = countDayReads(() => bodyBattery(dir, 3));
  // scan 只重读 09-04（1 次），feed 从 09-03 午夜续算读 09-03..09-10（8 次）= 9 次，远小于全史双扫 20 次
  assert.equal(bbBackfill.dayReads, 9, `历史补传应只重读变更日标量并从该日前午夜续算（9 次），实际 ${bbBackfill.dayReads}`);
  assert.deepEqual(bbBackfill.value, freshBodyBattery(3));

  // 4) 配置文件内容哈希失效（body-battery.json / heart-rate.json，包括非整除午夜的 curve_interval_minutes=7）
  const bbParamsPath = path.join(__dirname, "body-battery.json");
  const hrParamsPath = path.join(__dirname, "heart-rate.json");
  const tlParamsPath = path.join(__dirname, "training-load.json");
  const origReadFileSync = fs.readFileSync;
  let bbParamsOverride = null;
  let hrParamsOverride = null;
  let tlParamsOverride = null;
  let cfgDayReads = 0;
  const cfgMock = mock.method(fs, "readFileSync", (file, ...rest) => {
    if (file === bbParamsPath && bbParamsOverride !== null) return JSON.stringify(bbParamsOverride);
    if (file === hrParamsPath && hrParamsOverride !== null) return JSON.stringify(hrParamsOverride);
    if (file === tlParamsPath && tlParamsOverride !== null) return JSON.stringify(tlParamsOverride);
    if (typeof file === "string" && file.startsWith(dir) && /\d{4}-\d{2}-\d{2}\.json$/.test(file)) cfgDayReads += 1;
    return origReadFileSync.call(fs, file, ...rest);
  });
  try {
    bbParamsOverride = { ...readJson("body-battery.json"), curve_interval_minutes: 7 };
    const bbCustomCurve = bodyBattery(dir, 3);
    assert.deepEqual(bbCustomCurve, freshBodyBattery(3));
    // 非整除午夜曲线间隔下再做一次今日更新，验证 checkpoint 的 intervalEstimated / midnightCurvePoint 精确一致
    mergeHealthData(dir, {
      date: "2026-09-10",
      heart_rate: [{ timestamp: new Date(todayStart + 19 * 3600000 + 45 * 60000).toISOString(), value: 64 }],
    });
    const bbCustomAfter = bodyBattery(dir, 2);
    assert.deepEqual(bbCustomAfter, freshBodyBattery(2));

    // heart-rate.json 热更新同时失效 body_battery 与 training_load
    hrParamsOverride = { max_heart_rate: 175 };
    const bbNewMaxHr = bodyBattery(dir, 3);
    assert.equal(bbNewMaxHr.max_heart_rate_setting, 175);
    assert.deepEqual(bbNewMaxHr, freshBodyBattery(3));

    // 5) training_load 缓存命中（跨 method/days/detail 零日文件读盘）+ 配置/数据变更立即失效
    const tlCold = trainingLoad(dir, 7);
    assert.equal(tlCold.metadata.parameters.max_heart_rate, 175);
    const readsBeforeTlHit = cfgDayReads;
    const tlHit = trainingLoad(dir, 3, {
      method: "device_load",
      activity: "running",
      training_load_detail: "workouts",
    });
    assert.equal(cfgDayReads - readsBeforeTlHit, 0, "trainingLoad 缓存命中时跨不同视图参数应 0 次读盘");
    assert.deepEqual(tlHit, freshTrainingLoad({
      days: 3,
      method: "device_load",
      activity: "running",
      training_load_detail: "workouts",
    }));

    tlParamsOverride = { ...readJson("training-load.json"), atl_time_constant_days: 5 };
    const tlRecomputed = trainingLoad(dir, 7);
    assert.equal(tlRecomputed.metadata.parameters.atl_time_constant_days, 5);
    assert.notEqual(tlRecomputed.summary.atl, tlCold.summary.atl);
  } finally {
    cfgMock.mock.restore();
  }
});

test("readHealthRecords 与 bodyBattery 按 HEALTH_TZ 倒推日历天（不受系统本地时区与夏令时影响），且已移除死代码 buildSummaryText", (t) => {
  const { execFileSync } = require("node:child_process");
  const serverExports = require("./health-server");
  assert.equal(Object.hasOwn(serverExports, "buildSummaryText"), false);

  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const date of ["2026-03-06", "2026-03-07", "2026-03-08", "2026-10-31", "2026-11-01", "2026-11-02"]) {
    mergeHealthData(dir, { date, steps: { total: 100 } });
  }
  const probe = `
    const { readHealthRecords } = require(${JSON.stringify(path.join(__dirname, "health-server.js"))});
    const fallBack = readHealthRecords(${JSON.stringify(dir)}, 3, "all", new Date("2026-11-02T00:30:00+08:00")).map((r) => r.date);
    const springForward = readHealthRecords(${JSON.stringify(dir)}, 3, "all", new Date("2026-03-08T23:30:00+08:00")).map((r) => r.date);
    process.stdout.write(JSON.stringify({ fallBack, springForward }));
  `;
  const out = JSON.parse(execFileSync(process.execPath, ["-e", probe], {
    env: { ...process.env, TZ: "America/New_York", HEALTH_TZ: "Asia/Shanghai" },
    encoding: "utf8",
  }));
  assert.deepEqual(out.fallBack, ["2026-11-02", "2026-11-01", "2026-10-31"]);
  assert.deepEqual(out.springForward, ["2026-03-08", "2026-03-07", "2026-03-06"]);
});

test("active_calories 与 distance 支持分时整日快照写入、清空、小数精度及旧形态向后兼容", (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. 带 *_bucket_seconds 的数组写入：保留 0.001..0.004 kcal 原始精度，total = round1(sum)，无 avg；
  // 再次带 *_bucket_seconds 重传整日快照替换旧桶，空数组 [] 清空为 { samples: [], bucket_seconds: 60, total: 0 }。
  const snapDate = "2026-09-06";
  mergeHealthData(dir, {
    date: snapDate,
    active_calories_bucket_seconds: 60,
    active_calories: [
      { timestamp: `${snapDate}T08:00:00+08:00`, value: 0.001 },
      { timestamp: `${snapDate}T08:01:00+08:00`, value: 0.002 },
      { timestamp: `${snapDate}T08:02:00+08:00`, value: 0.004 },
      { timestamp: `${snapDate}T08:03:00+08:00`, value: 12.34 },
    ],
    distance_bucket_seconds: 60,
    distance: [
      { timestamp: `${snapDate}T08:00:00+08:00`, value: 15.25 },
      { timestamp: `${snapDate}T08:01:00+08:00`, value: 24.31 },
    ],
  });
  let record = readDay(dir, snapDate);
  assert.equal(record.active_calories.bucket_seconds, 60);
  assert.equal(Object.hasOwn(record.active_calories, "avg"), false);
  assert.deepEqual(record.active_calories.samples.map((s) => s.value), [0.001, 0.002, 0.004, 12.34]);
  assert.equal(record.active_calories.total, 12.3);
  assert.equal(record.distance.bucket_seconds, 60);
  assert.equal(Object.hasOwn(record.distance, "avg"), false);
  assert.deepEqual(record.distance.samples.map((s) => s.value), [15.25, 24.31]);
  assert.equal(record.distance.total, 39.6);

  // 整日快照替换旧桶（移除 08:00、08:03 并更新 08:01）。
  mergeHealthData(dir, {
    date: snapDate,
    active_calories_bucket_seconds: 60,
    active_calories: [
      { timestamp: `${snapDate}T08:01:00+08:00`, value: 0.003 },
      { timestamp: `${snapDate}T08:02:00+08:00`, value: 1.56 },
    ],
    distance_bucket_seconds: 60,
    distance: [
      { timestamp: `${snapDate}T08:01:00+08:00`, value: 10.44 },
    ],
  });
  record = readDay(dir, snapDate);
  assert.equal(record.active_calories.samples.length, 2);
  assert.deepEqual(record.active_calories.samples.map((s) => s.value), [0.003, 1.56]);
  assert.equal(record.active_calories.total, 1.6);
  assert.equal(record.distance.samples.length, 1);
  assert.equal(record.distance.total, 10.4);

  // 带 *_bucket_seconds 的空数组 [] 精确清空整日快照。
  mergeHealthData(dir, {
    date: snapDate,
    active_calories_bucket_seconds: 60,
    active_calories: [],
    distance_bucket_seconds: 60,
    distance: [],
  });
  record = readDay(dir, snapDate);
  assert.deepEqual(record.active_calories.samples, []);
  assert.equal(record.active_calories.bucket_seconds, 60);
  assert.equal(record.active_calories.total, 0);
  assert.equal(Object.hasOwn(record.active_calories, "avg"), false);
  assert.deepEqual(record.distance.samples, []);
  assert.equal(record.distance.bucket_seconds, 60);
  assert.equal(record.distance.total, 0);
  assert.equal(Object.hasOwn(record.distance, "avg"), false);

  // 非法 *_bucket_seconds 抛错拒绝。
  assert.throws(
    () => mergeHealthData(dir, { date: snapDate, active_calories_bucket_seconds: 0, active_calories: [] }),
    /active_calories_bucket_seconds/,
  );
  assert.throws(
    () => mergeHealthData(dir, { date: snapDate, distance_bucket_seconds: -60, distance: [] }),
    /distance_bucket_seconds/,
  );

  // 2. 未带 *_bucket_seconds 的空数组 [] 不破坏既有纯 { total } 日文件。
  const legacyTotalDate = "2026-09-05";
  mergeHealthData(dir, {
    date: legacyTotalDate,
    active_calories: { total: 412.5 },
    distance: { total: 5300 },
  });
  mergeHealthData(dir, {
    date: legacyTotalDate,
    active_calories: [],
    distance: [],
  });
  const legacyTotalRec = readDay(dir, legacyTotalDate);
  assert.equal(legacyTotalRec.active_calories.total, 412.5);
  assert.equal(legacyTotalRec.active_calories.samples, undefined);
  assert.equal(legacyTotalRec.active_calories.bucket_seconds, undefined);
  assert.equal(legacyTotalRec.distance.total, 5300);
  assert.equal(legacyTotalRec.distance.samples, undefined);
  assert.equal(legacyTotalRec.distance.bucket_seconds, undefined);

  // 3. 旧无时间戳数组 [{ calories }]、旧对象 { total } 以及旧 type === "calories" / "active_calories" 继续兼容。
  const legacyArrayDate = "2026-09-04";
  mergeHealthData(dir, {
    date: legacyArrayDate,
    active_calories: [{ calories: 120.5 }, { calories: 79.5 }],
    distance: { total: 2450 },
  });
  let legacyArrayRec = readDay(dir, legacyArrayDate);
  assert.equal(legacyArrayRec.active_calories.total, 200);
  assert.equal(legacyArrayRec.active_calories.samples, undefined);
  assert.equal(legacyArrayRec.distance.total, 2450);

  mergeHealthData(dir, { date: legacyArrayDate, type: "calories", data: { calories: 30 } });
  mergeHealthData(dir, { date: legacyArrayDate, type: "active_calories", data: { total: 20 } });
  legacyArrayRec = readDay(dir, legacyArrayDate);
  assert.equal(legacyArrayRec.active_calories.total, 250);
});

test("health_get_timeseries 支持 active_calories/distance 显式降采样求和、raw 粒度透出、旧日文件兼容与 MCP schema", async (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 2026-09-05：旧纯 { total } 日文件（无 samples / bucket_seconds）。
  mergeHealthData(dir, {
    date: "2026-09-05",
    heart_rate: [{ timestamp: "2026-09-05T09:00:00+08:00", value: 68 }],
    active_calories: { total: 350 },
    distance: { total: 4200 },
  });

  // 2026-09-06：新分时双形态日文件，覆盖微小卡路里 0.001 + 0.002 + 0.004 -> 0.007 及小数距离。
  mergeHealthData(dir, {
    date: "2026-09-06",
    heart_rate: [{ timestamp: "2026-09-06T08:01:00+08:00", value: 74 }],
    steps_bucket_seconds: 60,
    steps: [{ timestamp: "2026-09-06T08:01:00+08:00", value: 90 }],
    active_calories_bucket_seconds: 60,
    active_calories: [
      { timestamp: "2026-09-06T08:01:00+08:00", value: 0.001 },
      { timestamp: "2026-09-06T08:02:00+08:00", value: 0.002 },
      { timestamp: "2026-09-06T08:03:00+08:00", value: 0.004 },
      { timestamp: "2026-09-06T08:16:00+08:00", value: 2.345 },
      { timestamp: "2026-09-06T08:17:00+08:00", value: 1.111 },
    ],
    distance_bucket_seconds: 60,
    distance: [
      { timestamp: "2026-09-06T08:01:00+08:00", value: 1.24 },
      { timestamp: "2026-09-06T08:02:00+08:00", value: 2.32 },
      { timestamp: "2026-09-06T08:16:00+08:00", value: 0.34 },
    ],
  });

  // 1. 省略 metrics 默认仍只返回 intraday.json 6 项，不含 active_calories / distance。
  const defaultRes = readHealthToolResult(dir, {
    data_type: "timeseries",
    from: "2026-09-06",
    to: "2026-09-06",
  });
  assert.deepEqual(defaultRes.metrics, ["heart_rate", "steps", "spo2", "stress", "hrv", "temperature"]);
  assert.equal(defaultRes.timeseries[0].active_calories, undefined);
  assert.equal(defaultRes.timeseries[0].distance, undefined);
  assert.equal(defaultRes.timeseries[0].active_calories_bucket_seconds, undefined);
  assert.equal(defaultRes.timeseries[0].distance_bucket_seconds, undefined);

  // 2. 显式传 metrics: ["active_calories", "distance"]：降采样按桶求和，active_calories 走 round3、distance 走 round1；
  // 降采样模式不透出 *_bucket_seconds，且旧纯 { total } 日文件静默省略不报错。
  const downsampled = readHealthToolResult(dir, {
    data_type: "timeseries",
    from: "2026-09-05",
    to: "2026-09-06",
    metrics: ["active_calories", "distance"],
    bucket_minutes: 15,
  });
  assert.equal(downsampled.step_min, 15);
  assert.deepEqual(downsampled.timeseries.map((d) => d.date), ["2026-09-05", "2026-09-06"]);
  assert.deepEqual(downsampled.timeseries[0], { date: "2026-09-05" });
  assert.deepEqual(downsampled.timeseries[1], {
    date: "2026-09-06",
    active_calories: [
      { t: "08:00", sum: 0.007 },
      { t: "08:15", sum: 3.456 },
    ],
    distance: [
      { t: "08:00", sum: 3.6 },
      { t: "08:15", sum: 0.3 },
    ],
  });
  assert.equal(downsampled.timeseries[1].active_calories_bucket_seconds, undefined);
  assert.equal(downsampled.timeseries[1].distance_bucket_seconds, undefined);

  // 3. resolution: "raw" 透出 active_calories_bucket_seconds / distance_bucket_seconds，保留原始样本，旧日文件静默省略。
  const raw = readHealthToolResult(dir, {
    data_type: "timeseries",
    from: "2026-09-05",
    to: "2026-09-06",
    metrics: ["active_calories", "distance"],
    resolution: "raw",
  });
  assert.equal(raw.step_min, null);
  assert.deepEqual(raw.timeseries[0], { date: "2026-09-05" });
  assert.equal(raw.timeseries[1].active_calories_bucket_seconds, 60);
  assert.equal(raw.timeseries[1].distance_bucket_seconds, 60);
  assert.deepEqual(raw.timeseries[1].active_calories.slice(0, 3), [
    { ts: "2026-09-06T08:01:00+08:00", value: 0.001 },
    { ts: "2026-09-06T08:02:00+08:00", value: 0.002 },
    { ts: "2026-09-06T08:03:00+08:00", value: 0.004 },
  ]);
  assert.deepEqual(raw.timeseries[1].distance, [
    { ts: "2026-09-06T08:01:00+08:00", value: 1.24 },
    { ts: "2026-09-06T08:02:00+08:00", value: 2.32 },
    { ts: "2026-09-06T08:16:00+08:00", value: 0.34 },
  ]);

  // 4. MCP health_get_timeseries schema 的 metrics enum 包含 active_calories 与 distance，且可端到端调用。
  const server = createHealthMcpServer(dir);
  const client = new Client({ name: "stage1-timeseries-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const { tools } = await client.listTools();
  const tsTool = tools.find((tool) => tool.name === "health_get_timeseries");
  const metricEnum = tsTool.inputSchema.properties.metrics.items.enum;
  assert.ok(metricEnum.includes("active_calories"), "metrics enum must include active_calories");
  assert.ok(metricEnum.includes("distance"), "metrics enum must include distance");

  const mcpCall = JSON.parse((await client.callTool({
    name: "health_get_timeseries",
    arguments: { from: "2026-09-06 08:00", to: "2026-09-06 08:14", metrics: ["active_calories", "distance"], bucket_minutes: 15 },
  })).content[0].text);
  assert.deepEqual(mcpCall.timeseries[0].active_calories, [{ t: "08:00", sum: 0.007 }]);
  assert.deepEqual(mcpCall.timeseries[0].distance, [{ t: "08:00", sum: 3.6 }]);
});

test("运动白名单透出无氧训练效果与速度字段，且 status/daily 正确读取双形态 active_calories/distance 汇总", async (t) => {
  freezeClock(t);
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 2026-09-05：旧纯 { total } 形态。
  mergeHealthData(dir, {
    date: "2026-09-05",
    active_calories: { total: 285.4 },
    distance: { total: 3120.5 },
  });

  // 2026-09-06（当天）：新分时数组形态 + 含无氧效果与速度字段的骑行运动。
  mergeHealthData(dir, {
    date: "2026-09-06",
    active_calories_bucket_seconds: 60,
    active_calories: [
      { timestamp: "2026-09-06T07:30:00+08:00", value: 120.24 },
      { timestamp: "2026-09-06T07:31:00+08:00", value: 215.32 },
    ],
    distance_bucket_seconds: 60,
    distance: [
      { timestamp: "2026-09-06T07:30:00+08:00", value: 4100.2 },
      { timestamp: "2026-09-06T07:31:00+08:00", value: 6250.45 },
    ],
    workouts: [{
      timestamp: "2026-09-06T07:30:00+08:00",
      end_time: "2026-09-06T08:00:00+08:00",
      duration_seconds: 1800,
      activity: "cycling",
      distance_m: 10350.6,
      calories: 335.6,
      aerobic_training_effect: 3.2,
      anaerobic_training_effect: 1.8,
      avg_speed_meters_second: 5.75,
      max_speed_meters_second: 11.4,
      unknown_sensor_metric: 99,
    }],
  });

  // 直接调用查询层验证双形态 daily / status 与 workouts 白名单。
  const daily = readDailyToolResult(dir, { days: 2, include: ["summary", "workouts"] });
  assert.deepEqual(
    daily.summaries.map((s) => ({ date: s.date, calories: s.calories, distance_m: s.distance_m })),
    [
      { date: "2026-09-05", calories: 285.4, distance_m: 3120.5 },
      { date: "2026-09-06", calories: 335.6, distance_m: 10350.7 },
    ],
  );
  assert.equal(daily.recent_workout_list.length, 1);
  const [ride] = daily.recent_workout_list;
  assert.equal(ride.aerobic_training_effect, 3.2);
  assert.equal(ride.anaerobic_training_effect, 1.8);
  assert.equal(ride.avg_speed_meters_second, 5.75);
  assert.equal(ride.max_speed_meters_second, 11.4);
  assert.equal(ride.unknown_sensor_metric, undefined);

  const status = readHealthToolResult(dir, { data_type: "current_status" });
  assert.equal(status.today_calories, 335.6);

  // 通过 MCP health_get_status 与 health_get_daily 端到端验证。
  const server = createHealthMcpServer(dir);
  const client = new Client({ name: "stage1-queries-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const mcpStatus = JSON.parse((await client.callTool({ name: "health_get_status", arguments: {} })).content[0].text);
  assert.equal(mcpStatus.today_calories, 335.6);

  const mcpDaily = JSON.parse((await client.callTool({
    name: "health_get_daily",
    arguments: { days: 2, include: ["summary", "workouts"] },
  })).content[0].text);
  assert.equal(mcpDaily.summaries[0].calories, 285.4);
  assert.equal(mcpDaily.summaries[0].distance_m, 3120.5);
  assert.equal(mcpDaily.summaries[1].calories, 335.6);
  assert.equal(mcpDaily.summaries[1].distance_m, 10350.7);
  assert.equal(mcpDaily.recent_workout_list[0].anaerobic_training_effect, 1.8);
  assert.equal(mcpDaily.recent_workout_list[0].avg_speed_meters_second, 5.75);
  assert.equal(mcpDaily.recent_workout_list[0].max_speed_meters_second, 11.4);
});

// ==================== Body Battery v2 必测用例（Part 1：类别 1–4） ====================

// 独立 V1 单饱和解析积分（仅充电受 G(L) 阻尼，耗电无低位阻尼即 H(L) ≡ 1），用于校验 drain_damping_floor = 1 退化一致。
function integrateBodyBatteryV1Ref(level, minutes, chargeRate, drainRate, params) {
  const M = params.min_level;
  const Lmax = Math.max(M, params.max_level);
  const S = Math.min(Lmax, Math.max(M, params.charge_saturation_target));
  const fc = Math.min(1, Math.max(0, params.charge_saturation_floor));
  let L = Math.min(Lmax, Math.max(M, level));
  let tau = minutes;
  if (!(tau > 0) || Lmax <= M) return L;
  const c = Math.max(0, chargeRate);
  const d = Math.max(0, drainRate);
  const g1 = S > M ? (1 - fc) / (S - M) : 0;
  const g0 = fc + g1 * S;
  const stepRegion = (lo, hi, a, b) => {
    const r0 = a * L + b;
    if (Math.abs(r0) <= 1e-15) { tau = 0; return; }
    const B = r0 > 0 ? hi : lo;
    if ((r0 > 0 && L >= hi) || (r0 < 0 && L <= lo)) return;
    let tCross = Infinity;
    if (Math.abs(a) <= 1e-15) {
      tCross = (B - L) / r0;
    } else {
      const rB = a * B + b;
      const ratio = (a * (B - L)) / r0;
      if (rB * r0 > 0 && ratio > -1) tCross = Math.log1p(ratio) / a;
    }
    if (Number.isFinite(tCross) && tCross > 0 && tCross < tau) {
      L = B;
      tau -= tCross;
    } else {
      L = Math.abs(a) <= 1e-15 ? L + r0 * tau : L + (r0 / a) * Math.expm1(a * tau);
      tau = 0;
    }
  };
  for (let i = 0; i < 2 && tau > 0; i += 1) {
    const G = S <= M ? fc : fc + (1 - fc) * Math.max(0, (S - L) / (S - M));
    const rate = c * G - d;
    if (Math.abs(rate) <= 1e-15) break;
    if (S > M && ((rate > 0 && L < S) || (rate < 0 && L <= S))) {
      stepRegion(M, S, -c * g1, c * g0 - d);
    } else if (Lmax > S && ((rate > 0 && L >= S) || (rate < 0 && L > S))) {
      stepRegion(S, Lmax, 0, c * fc - d);
    } else {
      break;
    }
  }
  return Math.min(Lmax, Math.max(M, L));
}

// 构造完整 Body Battery v2 单日数据包（含跨午夜分期主夜、夜间 HRV/HR、sleep_stats、RHR 与白天静坐样本）。
function buildV2DayPayload(baseMs, dayIndex, overrides = {}) {
  const dayStart = baseMs + dayIndex * 86400000;
  const date = formatLocalDate(new Date(dayStart));
  const sleepStartMs = dayStart - 60 * 60000; // 前一日 23:00
  const deepEndMs = sleepStartMs + 90 * 60000; // 00:30
  const remEndMs = deepEndMs + 90 * 60000; // 02:00
  const sleepEndMs = sleepStartMs + 420 * 60000; // 06:00（共 7h：深90 + REM90 + 浅240）

  const nightHrv = overrides.nightHrv ?? 80;
  const nightHr = overrides.nightHr ?? 54;
  const avgBreath = overrides.avgBreath ?? 15.0;
  const rhr = overrides.rhr ?? 52;
  const dayStressValues = overrides.dayStressValues ?? [32, 33, 34, 34, 35, 36, 38, 40, 42, 45];
  const stillAmHr = overrides.stillAmHr ?? 64;
  const stillPmHr = overrides.stillPmHr ?? 68;
  const dayHrv = overrides.dayHrv ?? 60;

  const heartRate = [];
  // 夜间心率（00:10..05:50，避开跨文件前夜 23:00 冲突；若提供 preMidnightHr 也可按需注入）
  for (let m = 10; m <= 350; m += 30) {
    heartRate.push({ timestamp: new Date(dayStart + m * 60000).toISOString(), value: nightHr });
  }
  // 上午静坐（09:00..11:30，每 15 分钟一条，共 11 条 >= 4）
  for (let m = 540; m <= 690; m += 15) {
    heartRate.push({ timestamp: new Date(dayStart + m * 60000).toISOString(), value: stillAmHr });
  }
  // 下午静坐（15:00..17:30，每 15 分钟一条，共 11 条 >= 4）
  for (let m = 900; m <= 1050; m += 15) {
    heartRate.push({ timestamp: new Date(dayStart + m * 60000).toISOString(), value: stillPmHr });
  }
  // 晚间读数维持到 22:30
  for (let m = 1140; m <= 1350; m += 30) {
    heartRate.push({ timestamp: new Date(dayStart + m * 60000).toISOString(), value: stillPmHr });
  }

  const stress = dayStressValues.map((value, i) => ({
    timestamp: new Date(dayStart + (540 + i * 15) * 60000).toISOString(),
    value,
  }));
  // 下午补几条压力覆盖至晚间
  for (let i = 0; i < 6; i += 1) {
    stress.push({
      timestamp: new Date(dayStart + (900 + i * 25) * 60000).toISOString(),
      value: dayStressValues[i % dayStressValues.length],
    });
  }

  const hrv = [
    // 夜间 HRV（落在主夜窗口内，>= 3 条）
    ...(nightHrv !== null ? [
      { timestamp: new Date(dayStart + 30 * 60000).toISOString(), value: nightHrv },
      { timestamp: new Date(dayStart + 120 * 60000).toISOString(), value: nightHrv },
      { timestamp: new Date(dayStart + 210 * 60000).toISOString(), value: nightHrv },
      { timestamp: new Date(dayStart + 300 * 60000).toISOString(), value: nightHrv },
    ] : []),
    // 白天清醒静坐 HRV（>= 2 条，与静坐心率对齐）
    { timestamp: new Date(dayStart + 570 * 60000).toISOString(), value: dayHrv },
    { timestamp: new Date(dayStart + 630 * 60000).toISOString(), value: dayHrv },
    { timestamp: new Date(dayStart + 930 * 60000).toISOString(), value: dayHrv },
  ];

  const sleepStats = overrides.sleepStats !== undefined ? overrides.sleepStats : [{
    timestamp: new Date(sleepEndMs).toISOString(),
    fall_asleep_time: new Date(sleepStartMs).toISOString(),
    wakeup_time: new Date(sleepEndMs).toISOString(),
    ...(nightHrv !== null ? { avg_hrv: nightHrv } : {}),
    ...(nightHr !== null ? { avg_heart_rate: nightHr } : {}),
    ...(avgBreath !== null ? { avg_breath_rate: avgBreath } : {}),
  }];

  return {
    date,
    heart_rate: overrides.heart_rate ?? heartRate,
    stress: overrides.stress ?? stress,
    hrv: overrides.hrv ?? hrv,
    resting_heart_rate: [{ timestamp: new Date(sleepEndMs).toISOString(), value: rhr }],
    sleep: overrides.sleep ?? [{
      session_start_time: new Date(sleepStartMs).toISOString(),
      session_end_time: new Date(sleepEndMs).toISOString(),
      duration_seconds: 420 * 60,
      stages: [
        { stage: "deep", start_time: new Date(sleepStartMs).toISOString(), end_time: new Date(deepEndMs).toISOString(), duration_seconds: 90 * 60 },
        { stage: "rem", start_time: new Date(deepEndMs).toISOString(), end_time: new Date(remEndMs).toISOString(), duration_seconds: 90 * 60 },
        { stage: "light", start_time: new Date(remEndMs).toISOString(), end_time: new Date(sleepEndMs).toISOString(), duration_seconds: 240 * 60 },
      ],
    }],
    ...(sleepStats ? { sleep_stats: sleepStats } : {}),
    ...(overrides.extra ?? {}),
  };
}

test("BBv2 三段闭式积分：跨 K/S、全部退化边界、反序保 S、float64 贴边双守卫与 V1 退化一致", () => {
  const stepN = (L, totalMin, n, c, d, params) => {
    let cur = L;
    const dt = totalMin / n;
    for (let i = 0; i < n; i += 1) cur = integrateBodyBattery(cur, dt, c, d, params);
    return cur;
  };

  // 1. 跨 K=25（纯耗电、纯充电、以及压力过渡带混合 c>0, d>0）
  const drainAcrossK = integrateBodyBattery(40, 120, 0, 0.25, BB_PARAMS);
  nearWithin(drainAcrossK, drainFor([[120, 0.25]], 40, BB_PARAMS), 1e-12);
  nearWithin(drainAcrossK, stepN(40, 120, 120, 0, 0.25, BB_PARAMS), 1e-12);
  assert.ok(drainAcrossK < 25 && drainAcrossK > 5, `从 40 耗电应跨过 K=25 且受阻尼不触底，实际 ${drainAcrossK}`);

  const chargeAcrossK = integrateBodyBattery(10, 120, 0.34, 0, BB_PARAMS);
  nearWithin(chargeAcrossK, chargeFor([[120, 0.34]], 10, BB_PARAMS), 1e-12);
  nearWithin(chargeAcrossK, stepN(10, 120, 120, 0.34, 0, BB_PARAMS), 1e-12);
  assert.ok(chargeAcrossK > 25, `从 10 充电应跨过 K=25，实际 ${chargeAcrossK}`);

  const mixUpAcrossK = integrateBodyBattery(12, 180, 0.22, 0.05, BB_PARAMS);
  nearWithin(mixUpAcrossK, stepN(12, 180, 180, 0.22, 0.05, BB_PARAMS), 1e-12);
  assert.ok(mixUpAcrossK > 25, `混合净充电应向上跨过 K=25，实际 ${mixUpAcrossK}`);

  const mixDownAcrossK = integrateBodyBattery(38, 240, 0.04, 0.14, BB_PARAMS);
  nearWithin(mixDownAcrossK, stepN(38, 240, 240, 0.04, 0.14, BB_PARAMS), 1e-12);
  assert.ok(mixDownAcrossK < 25 && mixDownAcrossK > 5, `混合净耗电应向下跨过 K=25，实际 ${mixDownAcrossK}`);

  // 2. 跨 S=95（floor>0 充电跨 S、floor=0 逼近 S、高电三段连续穿越 S 与 K）
  const pFloor = { ...BB_PARAMS, charge_saturation_floor: 0.1 };
  const chargeAcrossS = integrateBodyBattery(85, 400, 0.5, 0, pFloor);
  nearWithin(chargeAcrossS, stepN(85, 400, 200, 0.5, 0, pFloor), 1e-12);
  assert.ok(chargeAcrossS > 95 && chargeAcrossS <= 100, `fc=0.1 时应跨过 S=95 进入 [95, 100]，实际 ${chargeAcrossS}`);

  const approachS = integrateBodyBattery(85, 10000, 0.5, 0, BB_PARAMS);
  assert.ok(approachS <= 95 && approachS > 94.999999, `fc=0 时从下逼近 S=95 绝不越界，实际 ${approachS}`);

  const drainThreeRegions = integrateBodyBattery(98, 200, 0, 0.5, BB_PARAMS);
  nearWithin(drainThreeRegions, drainFor([[200, 0.5]], 98, BB_PARAMS), 1e-12);
  nearWithin(drainThreeRegions, stepN(98, 200, 400, 0, 0.5, BB_PARAMS), 1e-12);
  assert.ok(drainThreeRegions < 25 && drainThreeRegions > 5, `从 98 耗电应连续穿越 S=95 与 K=25，实际 ${drainThreeRegions}`);

  // 3. 全部退化边界：K=M、S=M、K=S、S=Lmax、反序 K>S 优先保 S、M=Lmax
  const pKeM = { ...BB_PARAMS, drain_damping_knee: 5 };
  nearWithin(integrateBodyBattery(30, 80, 0, 0.25, pKeM), 10, 1e-12);
  nearWithin(integrateBodyBattery(30, 80, 0.12, 0.08, pKeM), stepN(30, 80, 80, 0.12, 0.08, pKeM), 1e-12);

  const pSeM = { ...BB_PARAMS, charge_saturation_target: 5, charge_saturation_floor: 0.2 };
  nearWithin(integrateBodyBattery(20, 50, 0.5, 0, pSeM), 20 + 50 * 0.5 * 0.2, 1e-12);
  nearWithin(integrateBodyBattery(20, 50, 0.5, 0.04, pSeM), stepN(20, 50, 50, 0.5, 0.04, pSeM), 1e-12);

  const pKeS = { ...BB_PARAMS, drain_damping_knee: 50, charge_saturation_target: 50, charge_saturation_floor: 0.1 };
  nearWithin(integrateBodyBattery(30, 120, 0.4, 0.05, pKeS), stepN(30, 120, 120, 0.4, 0.05, pKeS), 1e-12);
  nearWithin(integrateBodyBattery(70, 120, 0.05, 0.4, pKeS), stepN(70, 120, 120, 0.05, 0.4, pKeS), 1e-12);

  const pSeLmax = { ...BB_PARAMS, charge_saturation_target: 100, max_level: 100, charge_saturation_floor: 0.1 };
  nearWithin(integrateBodyBattery(80, 300, 0.5, 0, pSeLmax), stepN(80, 300, 300, 0.5, 0, pSeLmax), 1e-12);

  // 反序 K > S（K=80, S=40）：优先保 S=40 并把 K 夹紧至 40，与 (S=40, K=40) 逐位一致。
  const pInverted = { ...BB_PARAMS, charge_saturation_target: 40, drain_damping_knee: 80, charge_saturation_floor: 0 };
  const pClamped = { ...BB_PARAMS, charge_saturation_target: 40, drain_damping_knee: 40, charge_saturation_floor: 0 };
  for (const [L0, c, d] of [[20, 0.3, 0], [50, 0.3, 0], [60, 0, 0.2], [30, 0, 0.2], [35, 0.1, 0.08]]) {
    assert.equal(
      integrateBodyBattery(L0, 60, c, d, pInverted),
      integrateBodyBattery(L0, 60, c, d, pClamped),
      `反序 K>S 必须优先保 S 并与 (S=40, K=40) 逐位一致（L0=${L0}, c=${c}, d=${d}）`,
    );
  }
  assert.equal(integrateBodyBattery(50, 60, 0.3, 0, pInverted), 50, "反序保 S=40 且 fc=0 时在 L=50 纯充电不抬升");
  nearWithin(integrateBodyBattery(60, 50, 0, 0.2, pInverted), 50, 1e-12);
  assert.ok(integrateBodyBattery(30, 50, 0, 0.2, pInverted) > 20, "K 被压至 40 后 L=30 耗电应受低位阻尼");

  const pCollapsed = { ...BB_PARAMS, min_level: 50, max_level: 50 };
  assert.equal(integrateBodyBattery(50, 100, 0.3, 0.1, pCollapsed), 50);

  // 4. 压力过渡带平衡点 & 贴边界 float64 双守卫扫频（确认真实覆盖 rB * r0 > 0 && ratio <= -1 反例且绝不产 NaN）
  // 过渡带：s = 28（T=30, w=5）→ q = 0.3, c = 0.7 * 0.01 * 2 = 0.014, d = 0.3 * 0.0018 * 28 = 0.01512
  // 在 Region 0 [5, 25] 内存在精确平衡点 L* 使 c*G(L*) = d*H(L*)
  const cEq = 0.014;
  const dEq = 0.01512;
  const g1 = 1 / (95 - 5);
  const g0 = g1 * 95;
  const h1 = (1 - 0.2) / (25 - 5);
  const h0 = 0.2 - h1 * 5;
  const lStar = (cEq * g0 - dEq * h0) / (cEq * g1 + dEq * h1);
  assert.ok(lStar > 5 && lStar < 25);
  nearWithin(integrateBodyBattery(lStar, 500, cEq, dEq, BB_PARAMS), lStar, 1e-12);
  const fromBelow = integrateBodyBattery(6, 50000, cEq, dEq, BB_PARAMS);
  const fromAbove = integrateBodyBattery(80, 50000, cEq, dEq, BB_PARAMS);
  nearWithin(fromBelow, lStar, 1e-9);
  nearWithin(fromAbove, lStar, 1e-9);

  // 贴边界扫频：在 Region 0 贴 B=M 与 Region 1 贴 B=S 处按 ULP 扫频微扰，
  // 真实命中「rB*r0 > 0 且 ratio < -1（若无双守卫 Math.log1p 将产 NaN）」的 float64 反例，
  // 并验证 integrateBodyBattery 全程绝不返回 NaN。
  let nanRiskHits = 0;
  for (let ci = 1; ci <= 60; ci += 1) {
    const cSweep = ci * 0.00137;
    const dApprox = cSweep / BB_PARAMS.drain_damping_floor;
    for (let u = -6; u <= 6; u += 1) {
      const dSweep = dApprox * (1 + u * Number.EPSILON);
      const a = -cSweep * g1 - dSweep * h1;
      const b = cSweep * g0 - dSweep * h0;
      const rB = a * 5 + b;
      for (const L0 of [5 + 1e-12, 5.74, 15, 18.69, 25]) {
        const r0 = a * L0 + b;
        if (r0 < 0 && rB * r0 > 0) {
          const ratio = (a * (5 - L0)) / r0;
          if (ratio < -1 && Number.isNaN(Math.log1p(ratio))) nanRiskHits += 1;
        }
        const out = integrateBodyBattery(L0, 1e6, cSweep, dSweep, BB_PARAMS);
        assert.ok(Number.isFinite(out) && out >= 5 && out <= 100, `M 贴边扫频产生非法值：${out}`);
      }
    }
  }
  const pGuard = { ...BB_PARAMS, charge_saturation_floor: 0.1 };
  const g1Guard = (1 - 0.1) / (95 - 5);
  const g0Guard = 0.1 + g1Guard * 95;
  for (let ci = 1; ci <= 40; ci += 1) {
    const cSweep = ci * 0.0031;
    const a = -cSweep * g1Guard;
    const baseB = -a * 95;
    for (let u = -4; u <= 6; u += 1) {
      const dSweep = cSweep * g0Guard - baseB * (1 + u * Number.EPSILON);
      if (dSweep < 0) continue;
      for (const L0 of [25, 60, 95 - 1e-12, 95]) {
        const out = integrateBodyBattery(L0, 1e6, cSweep, dSweep, pGuard);
        assert.ok(Number.isFinite(out) && out >= 5 && out <= 100, `S 贴边扫频产生非法值：${out}`);
      }
    }
  }
  assert.ok(nanRiskHits > 0, `扫频应真实命中 rB*r0 > 0 且 log1p(ratio)=NaN 的 float64 反例，实际命中 ${nanRiskHits}`);

  // 5. drain_damping_floor = 1 退化与 V1 单饱和解析公式逐位一致
  for (const fc of [0, 0.15, 1]) {
    const pV1 = { ...BB_PARAMS, drain_damping_floor: 1, charge_saturation_floor: fc };
    for (const L0 of [5, 12, 25, 60, 95, 98]) {
      for (const [c, d, tau] of [
        [0.34, 0, 180],
        [0, 0.25, 150],
        [0.08, 0.04, 200],
        [0.02, 0.09, 200],
      ]) {
        const actual = integrateBodyBattery(L0, tau, c, d, pV1);
        const expected = integrateBodyBatteryV1Ref(L0, tau, c, d, pV1);
        nearWithin(actual, expected, 1e-12);
      }
    }
  }
});

test("BBv2 满电纯放松归类 rest_recovery 且复杂多日全特性场景 1m/15m/60m 网格无关", () => {
  // 1. 满电纯放松（L >= S 且 charge_saturation_floor = 0, d = 0, c > 0）归 rest_recovery 而非误归 stress
  for (const fullLevel of [95, 98]) {
    const walk = walkBodyBattery(batteryInputs({
      heartRate: readings(0, 31, 1, 55),
      stress: [[at(1), 10]], // s=10 < T-w=25 → q=0, d=0, c>0
      sleeps: [{ start: at(0), end: at(1), awake: [] }],
    }), { ...BB_PARAMS, initial_level: fullLevel, charge_saturation_floor: 0 });
    assert.equal(walk.contributions.rest_recovery?.minutes, 30, `L=${fullLevel} 满电纯放松应归入 rest_recovery`);
    assert.equal(walk.contributions.stress, undefined, `L=${fullLevel} 满电纯放松绝不能误归 stress`);
    nearWithin(walk.level, fullLevel, 1e-12);
  }

  // 2. 复杂 12 日全特性场景（主夜分期+浅睡不安稳、白天小睡封顶、原生压力/过渡带/高压力、
  //    跨 14:00 与 90m HRV 滑窗的合成推算压力、分钟级活动卡路里+50m 连续高心率运动+冷却、unworn_extended）
  //    验证 curve_interval_minutes = 1 / 15 / 60 严格网格无关（末值及全部单日指标差 < 1e-9）。
  const baseMs = Date.parse("2026-09-01T00:00:00+08:00");
  const heartRate = [];
  const stress = [];
  const hrv = [];
  const steps = [];
  const activeCalories = [];
  const heartRateCoverage = [];
  const sleeps = [];
  const restingByDate = new Map();
  const sleepStatsByDate = new Map();

  for (let d = 0; d < 12; d += 1) {
    const dayStart = baseMs + d * 86400000;
    const date = formatLocalDate(new Date(dayStart));
    const sleepStart = dayStart - 60 * 60000;
    const deepEnd = sleepStart + 90 * 60000;
    const remEnd = deepEnd + 90 * 60000;
    const sleepEnd = sleepStart + 420 * 60000;
    restingByDate.set(date, 52);
    sleepStatsByDate.set(date, { avg_hrv: 78, avg_heart_rate: 54, avg_breath_rate: 15.0 });
    sleeps.push({
      start: sleepStart,
      end: sleepEnd,
      nap: false,
      continuationOf: null,
      wakingDate: date,
      stages: [
        [sleepStart, deepEnd, "deep_min"],
        [deepEnd, remEnd, "rem_min"],
        [remEnd, sleepEnd, "light_min"],
      ],
    });
    // 夜间 HRV 与心率（第 12 天浅睡段注入 66 bpm > 54+8 触发浅睡不安稳乘子）
    for (let m = 20; m <= 340; m += 40) {
      hrv.push([dayStart + m * 60000, 78]);
      heartRate.push([dayStart + m * 60000, d === 11 && m >= 160 ? 66 : 54]);
    }
    if (d < 11) {
      // 前 11 天充足白天静坐观测，推进全部 28 天因果基线（含 AM/PM 静止心率与 dayHrv）
      for (let m = 540; m <= 690; m += 15) heartRate.push([dayStart + m * 60000, 64]);
      for (let m = 900; m <= 1050; m += 15) heartRate.push([dayStart + m * 60000, 68]);
      for (let m = 1140; m <= 1350; m += 30) heartRate.push([dayStart + m * 60000, 66]);
      for (let i = 0; i < 8; i += 1) stress.push([dayStart + (540 + i * 20) * 60000, 28 + (i % 5) * 4]);
      for (let i = 0; i < 6; i += 1) stress.push([dayStart + (900 + i * 25) * 60000, 32 + (i % 4) * 5]);
      hrv.push([dayStart + 570 * 60000, 62], [dayStart + 630 * 60000, 60], [dayStart + 930 * 60000, 58]);
    } else {
      // 第 12 天覆盖全部 V2 复杂分支：
      // 07:00..07:50 连续 50 分钟高心率运动（跨越 45m 疲劳倍率，随后触发冷却期）
      for (let m = 420; m <= 469; m += 1) heartRate.push([dayStart + m * 60000, 145]);
      // 07:50..08:20 冷却 + 低心率力量训练（active_calories 5 kcal/min）
      for (let m = 470; m <= 500; m += 5) heartRate.push([dayStart + m * 60000, 72]);
      for (let m = 485; m < 500; m += 1) activeCalories.push([dayStart + m * 60000, 5.0, 60000]);
      // 08:30..10:50 原生高压力 + 过渡带（持续佩戴覆盖至小睡前，避免进入小睡前先触发 unworn）
      for (let m = 510; m <= 650; m += 10) heartRate.push([dayStart + m * 60000, 70]);
      stress.push([dayStart + 510 * 60000, 70], [dayStart + 540 * 60000, 31]);
      // 11:00..12:45 独立白天小睡（105 分钟，佩戴心率并触达 nap_max_charge=12 封顶）
      for (let m = 660; m <= 765; m += 10) heartRate.push([dayStart + m * 60000, 58]);
      sleeps.push({
        start: dayStart + 660 * 60000,
        end: dayStart + 765 * 60000,
        nap: true,
        continuationOf: null,
        wakingDate: date,
        stages: [[dayStart + 660 * 60000, dayStart + 765 * 60000, "nap_min"]],
      });
      // 13:00..15:30 原生压力过期，走 HR+HRV 合成推算，跨越 14:00 昼夜分界与 90m HRV 滑窗淘汰
      for (let m = 780; m <= 930; m += 10) {
        heartRate.push([dayStart + m * 60000, m < 840 ? 60 : 76]);
      }
      hrv.push([dayStart + 790 * 60000, 75], [dayStart + 885 * 60000, 42]);
      // 16:00..22:30 离腕 > 5 小时（coverage=missing → unworn + unworn_extended）
      heartRateCoverage.push({
        start: dayStart + 960 * 60000,
        end: dayStart + 1350 * 60000,
        status: "missing",
      });
      heartRate.push([dayStart + 1350 * 60000, 66]);
    }
  }

  heartRate.sort((a, b) => a[0] - b[0]);
  stress.sort((a, b) => a[0] - b[0]);
  hrv.sort((a, b) => a[0] - b[0]);
  sleeps.sort((a, b) => a.start - b.start);

  const inputs = {
    heartRate,
    workoutHeartRate: [],
    heartRateCoverage,
    stress,
    hrv,
    steps,
    activeCalories,
    workoutSpans: [],
    restingByDate,
    sleeps,
    sleepStatsByDate,
  };
  const [w1, w15, w60] = [1, 15, 60].map((curve_interval_minutes) => (
    walkBodyBattery(inputs, { ...BB_PARAMS, curve_interval_minutes })
  ));

  // 确认复杂场景确实命中了关键 V2 状态
  assert.ok(w1.contributions.activity?.minutes > 50, "应命中活动耗电");
  assert.ok(w1.contributions.post_workout_recovery?.minutes > 0, "应命中运动冷却期");
  assert.ok(w1.contributions.nap_recovery?.minutes > 0, "应命中白天小睡恢复");
  assert.ok(
    (w1.contributions.inferred_rest_recovery?.minutes ?? 0) > 0
      || (w1.contributions.inferred_stress?.minutes ?? 0) > 0,
    "应命中 HR+HRV 合成推算压力/恢复",
  );
  assert.ok(w1.contributions.unworn_extended?.minutes > 0, "应命中长时间离腕 unworn_extended");

  for (const other of [w15, w60]) {
    nearWithin(other.level, w1.level, 1e-9);
    assert.equal(other.days.length, w1.days.length);
    for (let i = 0; i < w1.days.length; i += 1) {
      assert.equal(other.days[i].date, w1.days[i].date);
      nearWithin(other.days[i].max, w1.days[i].max, 1e-9);
      nearWithin(other.days[i].min, w1.days[i].min, 1e-9);
      nearWithin(other.days[i].charged, w1.days[i].charged, 1e-9);
      nearWithin(other.days[i].drained, w1.days[i].drained, 1e-9);
      nearWithin(other.days[i].estimated_minutes, w1.days[i].estimated_minutes, 1e-9);
    }
    assert.deepEqual(Object.keys(other.contributions).sort(), Object.keys(w1.contributions).sort());
    for (const key of Object.keys(w1.contributions)) {
      nearWithin(other.contributions[key].minutes, w1.contributions[key].minutes, 1e-9);
      nearWithin(other.contributions[key].charged, w1.contributions[key].charged, 1e-9);
      nearWithin(other.contributions[key].drained, w1.contributions[key].drained, 1e-9);
    }
    assert.deepEqual(other.nightlyFactors, w1.nightlyFactors);
    nearWithin(other.endStressThreshold, w1.endStressThreshold, 1e-12);
  }
});

test("BBv2 午夜检查点跨午夜增量续算与镜像冷算逐字段一致，且无 onCheckpoint 直调仍推进 hist.days", (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseMs = Date.parse("2026-09-01T00:00:00+08:00");
  // 12 天完整历史（2026-09-01 .. 2026-09-12），白天原生压力 P25 设为 34（偏离默认 30）
  const stressWithP25At34 = [30, 32, 34, 34, 34, 35, 38, 42, 46, 50];
  for (let d = 0; d < 12; d += 1) {
    mergeHealthData(dir, buildV2DayPayload(baseMs, d, {
      nightHrv: 78 + (d % 5),
      nightHr: 54 + (d % 3),
      avgBreath: 15.0 + (d % 2) * 0.2,
      rhr: 51 + (d % 3),
      dayStressValues: stressWithP25At34,
    }));
  }

  // ① 无 onCheckpoint 回调直调 walkBodyBattery 也必须正常推进 hist.days
  const flat = {
    heartRate: [],
    workoutHeartRate: [],
    heartRateCoverage: [],
    stress: [],
    hrv: [],
    steps: [],
    activeCalories: [],
    workoutSpans: [],
    sleeps: [],
    restingByDate: new Map(),
    sleepStatsByDate: new Map(),
  };
  for (let d = 0; d < 12; d += 1) {
    const date = formatLocalDate(new Date(baseMs + d * 86400000));
    const ex = extractBodyBatterySamples(readDay(dir, date));
    flat.heartRate.push(...ex.heartRate);
    flat.stress.push(...ex.stress);
    flat.hrv.push(...ex.hrv);
    flat.sleeps.push(...ex.sleeps);
    if (ex.resting !== null) flat.restingByDate.set(date, ex.resting);
    if (ex.sleepStats) flat.sleepStatsByDate.set(date, ex.sleepStats);
  }
  flat.heartRate.sort((a, b) => a[0] - b[0]);
  flat.stress.sort((a, b) => a[0] - b[0]);
  flat.hrv.sort((a, b) => a[0] - b[0]);
  flat.sleeps.sort((a, b) => a.start - b.start);

  const directWalk = walkBodyBattery(flat, BB_PARAMS);
  assert.notEqual(directWalk.endBaselines.awakeStressP25, null, "无 onCheckpoint 回调时也应推进 hist.days");
  assert.notEqual(directWalk.endBaselines.stillAm, null);
  assert.notEqual(directWalk.endBaselines.stillPm, null);
  assert.notEqual(directWalk.endBaselines.dayHrv, null);
  assert.notEqual(directWalk.endBaselines.lnHrv, null);
  nearWithin(directWalk.endStressThreshold, 34, 0.5);

  // ② bodyBattery() days=1 跨午夜检查点续算 vs 镜像目录全量冷算逐字段 deepStrictEqual
  const now = new Date("2026-09-12T22:30:00+08:00");
  // 首次查询 days=5 建立含 2026-09-12 00:00（跨午夜主夜正中）的午夜检查点缓存
  bodyBattery(dir, 5, now);

  let dayReads = 0;
  const origRead = fs.readFileSync;
  const readSpy = mock.method(fs, "readFileSync", (file, ...rest) => {
    if (typeof file === "string" && file.startsWith(dir) && /\d{4}-\d{2}-\d{2}\.json$/.test(file)) dayReads += 1;
    return origRead.call(fs, file, ...rest);
  });
  let resumed;
  try {
    resumed = bodyBattery(dir, 1, now);
  } finally {
    readSpy.mock.restore();
  }
  assert.ok(dayReads <= 2, `days=1 应命中 09-12 00:00 午夜检查点仅读少量日文件，实际 ${dayReads}`);

  const mirror = tmpDataDir();
  t.after(() => fs.rmSync(mirror, { recursive: true, force: true }));
  for (const name of fs.readdirSync(dir)) {
    fs.copyFileSync(path.join(dir, name), path.join(mirror, name));
  }
  const cold = bodyBattery(mirror, 1, now);

  assert.deepStrictEqual(resumed.level, cold.level);
  assert.deepStrictEqual(resumed.daily, cold.daily);
  assert.deepStrictEqual(resumed.curve, cold.curve);
  assert.deepStrictEqual(resumed.events, cold.events);
  assert.deepStrictEqual(resumed.nightly_factors, cold.nightly_factors);
  assert.deepStrictEqual(resumed.balance_diagnostics, cold.balance_diagnostics);
  assert.deepStrictEqual(resumed, cold);
  assert.equal(resumed.nightly_factors.length, 1);
  assert.equal(resumed.nightly_factors[0].date, "2026-09-12");
  assert.deepStrictEqual(resumed.balance_diagnostics.baselines_ready, {
    night_hrv: true,
    night_hr: true,
    night_breath: true,
    rhr: true,
    stress_threshold: true,
    inferred_stress: true,
  });
});

test("BBv2 凌晨部分睡眠后晨间补传作废 00:00 检查点，且修改 profile 体重或 training-load TRIMP 系数立即失效缓存", (t) => {
  const mirrorCopy = (src) => {
    const m = tmpDataDir();
    t.after(() => fs.rmSync(m, { recursive: true, force: true }));
    for (const name of fs.readdirSync(src)) {
      fs.copyFileSync(path.join(src, name), path.join(m, name));
    }
    return m;
  };

  // 1. 凌晨 01:00 写入部分睡眠查询后，早晨 07:30 补传完整睡眠 → 自动作废 00:00 检查点并重算定稿
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseMs = Date.parse("2026-09-01T00:00:00+08:00");
  for (let d = 0; d < 12; d += 1) {
    mergeHealthData(dir, buildV2DayPayload(baseMs, d));
  }
  const d13Start = baseMs + 12 * 86400000; // 2026-09-13 00:00+08:00
  const sleepStartIso = new Date(d13Start - 60 * 60000).toISOString(); // 09-12 23:00
  const partialEndIso = new Date(d13Start + 60 * 60000).toISOString(); // 09-13 01:00

  // 凌晨 01:00：仅同步前半段 2h 浅睡 + 正常 HRV/HR
  mergeHealthData(dir, {
    date: "2026-09-13",
    heart_rate: [
      { timestamp: new Date(d13Start + 10 * 60000).toISOString(), value: 54 },
      { timestamp: new Date(d13Start + 30 * 60000).toISOString(), value: 54 },
      { timestamp: new Date(d13Start + 50 * 60000).toISOString(), value: 54 },
    ],
    hrv: [
      { timestamp: new Date(d13Start + 15 * 60000).toISOString(), value: 80 },
      { timestamp: new Date(d13Start + 35 * 60000).toISOString(), value: 80 },
      { timestamp: new Date(d13Start + 55 * 60000).toISOString(), value: 80 },
    ],
    resting_heart_rate: [{ timestamp: partialEndIso, value: 52 }],
    sleep: [{
      session_start_time: sleepStartIso,
      session_end_time: partialEndIso,
      duration_seconds: 120 * 60,
      stages: [{ stage: "light", start_time: sleepStartIso, end_time: partialEndIso, duration_seconds: 120 * 60 }],
    }],
  });
  const now0100 = new Date("2026-09-13T01:00:00+08:00");
  const at0100 = bodyBattery(dir, 2, now0100);
  const nf0100 = at0100.nightly_factors.find((n) => n.date === "2026-09-13");
  assert.equal(nf0100.observations.asleep_minutes, 120);
  assert.equal(nf0100.multiplier, 1);

  // 早晨 07:30：补传完整 7.5h 睡眠（含异常生理报告与完整分期）+ 晨间心率/压力
  const deepEndIso = new Date(d13Start + 30 * 60000).toISOString();
  const remEndIso = new Date(d13Start + 120 * 60000).toISOString();
  const fullEndIso = new Date(d13Start + 390 * 60000).toISOString(); // 06:30
  mergeHealthData(dir, {
    date: "2026-09-13",
    heart_rate: [
      { timestamp: new Date(d13Start + 400 * 60000).toISOString(), value: 66 },
      { timestamp: new Date(d13Start + 420 * 60000).toISOString(), value: 68 },
      { timestamp: new Date(d13Start + 450 * 60000).toISOString(), value: 65 },
    ],
    stress: [
      { timestamp: new Date(d13Start + 405 * 60000).toISOString(), value: 35 },
      { timestamp: new Date(d13Start + 435 * 60000).toISOString(), value: 38 },
    ],
    hrv: [
      { timestamp: new Date(d13Start + 150 * 60000).toISOString(), value: 26 },
      { timestamp: new Date(d13Start + 210 * 60000).toISOString(), value: 24 },
      { timestamp: new Date(d13Start + 270 * 60000).toISOString(), value: 25 },
      { timestamp: new Date(d13Start + 330 * 60000).toISOString(), value: 25 },
    ],
    sleep: [{
      session_start_time: sleepStartIso,
      session_end_time: fullEndIso,
      duration_seconds: 450 * 60,
      stages: [
        { stage: "deep", start_time: sleepStartIso, end_time: deepEndIso, duration_seconds: 90 * 60 },
        { stage: "rem", start_time: deepEndIso, end_time: remEndIso, duration_seconds: 90 * 60 },
        { stage: "light", start_time: remEndIso, end_time: fullEndIso, duration_seconds: 270 * 60 },
      ],
    }],
    sleep_stats: [{
      timestamp: fullEndIso,
      fall_asleep_time: sleepStartIso,
      wakeup_time: fullEndIso,
      avg_hrv: 25,
      avg_heart_rate: 78,
      avg_breath_rate: 19,
    }],
  });

  const now0730 = new Date("2026-09-13T07:30:00+08:00");
  const afterFullDays1 = bodyBattery(dir, 1, now0730);
  const afterFullDays2 = bodyBattery(dir, 2, now0730);
  const mirrorAfter = mirrorCopy(dir);
  assert.deepStrictEqual(afterFullDays1, bodyBattery(mirrorAfter, 1, now0730));
  assert.deepStrictEqual(afterFullDays2, bodyBattery(mirrorAfter, 2, now0730));
  const nf0730 = afterFullDays1.nightly_factors.find((n) => n.date === "2026-09-13");
  assert.equal(nf0730.observations.asleep_minutes, 450);
  assert.ok(nf0730.multiplier < 0.6, `补传异常完整睡眠后 00:00 检查点应作废并更新乘子，实际 ${nf0730.multiplier}`);

  // 2. 修改 data/profile.json 体重后缓存立即失效并产出新电量（不改任何日 JSON 文件）
  const dirW = tmpDataDir();
  t.after(() => fs.rmSync(dirW, { recursive: true, force: true }));
  const dayW = "2026-09-02";
  const wStart = Date.parse("2026-09-02T00:00:00+08:00");
  const wSleepStart = new Date(wStart - 60 * 60000).toISOString();
  const wSleepEnd = new Date(wStart + 360 * 60000).toISOString();
  mergeHealthData(dirW, {
    date: dayW,
    heart_rate: Array.from({ length: 10 }, (_, i) => ({
      timestamp: new Date(wStart + (480 + i * 5) * 60000).toISOString(),
      value: 75, // HRr = (75-50)/135 = 0.185 <= 0.30，强制走步频+体重回退
    })),
    stress: [{ timestamp: new Date(wStart + 480 * 60000).toISOString(), value: 30 }],
    steps_bucket_seconds: 60,
    steps: Array.from({ length: 40 }, (_, i) => ({
      timestamp: new Date(wStart + (480 + i) * 60000).toISOString(),
      value: 130, // 130 步/分快走
    })),
    resting_heart_rate: [{ timestamp: wSleepEnd, value: 50 }],
    sleep: [{ session_start_time: wSleepStart, session_end_time: wSleepEnd, duration_seconds: 420 * 60, stages: [] }],
  });
  storeProfile(dirW, { weight_kg: 55 });
  const nowW = new Date("2026-09-02T10:00:00+08:00");
  const bbLight = bodyBattery(dirW, 2, nowW);
  storeProfile(dirW, { weight_kg: 110 });
  const bbHeavy = bodyBattery(dirW, 2, nowW);
  assert.ok(bbHeavy.level < bbLight.level, `体重 55→110kg 后缓存应立即失效且耗电增加（${bbLight.level} → ${bbHeavy.level}）`);
  assert.ok(bbHeavy.contributions.activity.drained > bbLight.contributions.activity.drained);
  assert.deepStrictEqual(bbHeavy, bodyBattery(mirrorCopy(dirW), 2, nowW));

  // 3. mock training-load.json 的 trimp_coefficient_a/b 后缓存立即失效并产出新电量
  const dirT = tmpDataDir();
  t.after(() => fs.rmSync(dirT, { recursive: true, force: true }));
  mergeHealthData(dirT, {
    date: dayW,
    heart_rate: Array.from({ length: 41 }, (_, i) => ({
      timestamp: new Date(wStart + (480 + i) * 60000).toISOString(),
      value: 150, // 高心率走 Banister TRIMP
    })),
    resting_heart_rate: [{ timestamp: wSleepEnd, value: 50 }],
    sleep: [{ session_start_time: wSleepStart, session_end_time: wSleepEnd, duration_seconds: 420 * 60, stages: [] }],
  });
  const bbDefaultTrimp = bodyBattery(dirT, 2, nowW);

  const tlParamsPath = path.join(__dirname, "training-load.json");
  const origReadFileSync = fs.readFileSync;
  const mockedTl = JSON.stringify({ ...readJson("training-load.json"), trimp_coefficient_a: 1.5, trimp_coefficient_b: 2.5 });
  const tlMock = mock.method(fs, "readFileSync", (file, ...rest) => {
    if (file === tlParamsPath) return mockedTl;
    return origReadFileSync.call(fs, file, ...rest);
  });
  try {
    const bbHarderTrimp = bodyBattery(dirT, 2, nowW);
    assert.ok(
      bbHarderTrimp.level < bbDefaultTrimp.level,
      `修改 trimp_coefficient_a/b 后缓存应立即失效（${bbDefaultTrimp.level} → ${bbHarderTrimp.level}）`,
    );
    assert.ok(bbHarderTrimp.contributions.activity.drained > bbDefaultTrimp.contributions.activity.drained);
    assert.deepStrictEqual(bbHarderTrimp, bodyBattery(mirrorCopy(dirT), 2, nowW));
  } finally {
    tlMock.mock.restore();
  }
});

test("BBv2 睡眠生理乘子（HRV/HR/连续呼吸率 Δ>1）与副交感饱和保护精确生效", (t) => {
  const baseMs = Date.parse("2026-09-01T00:00:00+08:00");
  const runScenario = (night13Overrides) => {
    const dir = tmpDataDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // 前 12 天（09-01..09-12）稳定基线：nightHrv=80, nightHr=54, avgBreath=15.0, rhr=52
    // 使第 13 天入睡时（sleepStartDate = 09-12）hist.days 已有 11 天 (< 09-12)、hist.nights 已有 12 晚 (< 09-13)
    for (let d = 0; d < 12; d += 1) {
      mergeHealthData(dir, buildV2DayPayload(baseMs, d, {
        nightHrv: 80,
        nightHr: 54,
        avgBreath: 15.0,
        rhr: 52,
      }));
    }
    mergeHealthData(dir, buildV2DayPayload(baseMs, 12, night13Overrides));
    return bodyBattery(dir, 1, new Date("2026-09-13T22:30:00+08:00"));
  };

  // 1. 正常对照夜 vs 急性异常夜（低 HRV 25 + 高夜间心率 84 + 高呼吸率 20）
  const normal = runScenario({ nightHrv: 80, nightHr: 54, avgBreath: 15.0, rhr: 52 });
  const acute = runScenario({ nightHrv: 25, nightHr: 84, avgBreath: 20.0, rhr: 52 });

  const nfNormal = normal.nightly_factors[0];
  const nfAcute = acute.nightly_factors[0];
  assert.equal(nfNormal.date, "2026-09-13");
  assert.equal(nfNormal.factors.hrv, 1);
  assert.equal(nfNormal.factors.heart_rate, 1);
  assert.equal(nfNormal.factors.breath_rate, 1);

  assert.equal(nfAcute.factors.hrv, 0.65, "极低 HRV 应触发下限 0.65");
  assert.equal(nfAcute.factors.heart_rate, 0.55, "夜间心率超基线 30 bpm 应触发下限 0.55");
  assert.equal(nfAcute.factors.breath_rate, 0.76, "呼吸率 Δ=5 → 1 - 0.06*(5-1) = 0.76");
  const expectedAcuteMult = Math.round(Math.max(0.25, 0.65 * 0.55 * 0.76 * nfNormal.factors.quality) * 1000) / 1000;
  nearWithin(nfAcute.multiplier, expectedAcuteMult, 0.002);
  assert.equal(nfAcute.parasympathetic_saturation_guard, false);
  const normalSleepEv = normal.events.find((e) => e.type === "sleep");
  const acuteSleepEv = acute.events.find((e) => e.type === "sleep");
  assert.ok(
    acuteSleepEv.change < normalSleepEv.change * 0.5
      && acute.daily[0].charged < normal.daily[0].charged * 0.5
      && acute.daily[0].max <= normal.daily[0].max - 15,
    `急性异常夜应显著压低晨起恢复（正常 max=${normal.daily[0].max}/charged=${normal.daily[0].charged}/sleep=${normalSleepEv.change} vs 急性 max=${acute.daily[0].max}/charged=${acute.daily[0].charged}/sleep=${acuteSleepEv.change}）`,
  );

  // 2. 呼吸率 Δ > 1 连续扣减无阶跃（Δ=1.0 → 1.0，Δ=1.05 → 0.997，Δ=1.5 → 0.97）
  const brAt10 = runScenario({ nightHrv: 80, nightHr: 54, avgBreath: 16.0, rhr: 52 });
  const brAt105 = runScenario({ nightHrv: 80, nightHr: 54, avgBreath: 16.05, rhr: 52 });
  const brAt15 = runScenario({ nightHrv: 80, nightHr: 54, avgBreath: 16.5, rhr: 52 });
  assert.equal(brAt10.nightly_factors[0].factors.breath_rate, 1);
  assert.equal(brAt105.nightly_factors[0].factors.breath_rate, 0.997);
  assert.equal(brAt15.nightly_factors[0].factors.breath_rate, 0.97);

  // 3. 副交感饱和保护：低 HRV (z <= -1.0) + 醒来日低 RHR (<= 52 - max(0, 2) = 50) → M_hrv = 1.0 且 guard = true
  // 注意前一天 09-12（sleepStartDate）仍为正常 rhr=52，仅醒来日 09-13（wakingDate）为低 rhr=49
  const guarded = runScenario({ nightHrv: 55, nightHr: 54, avgBreath: 15.0, rhr: 49 });
  const unguarded = runScenario({ nightHrv: 55, nightHr: 54, avgBreath: 15.0, rhr: 52 });
  assert.equal(guarded.nightly_factors[0].factors.hrv, 1);
  assert.equal(guarded.nightly_factors[0].parasympathetic_saturation_guard, true);
  assert.equal(unguarded.nightly_factors[0].factors.hrv, 0.65);
  assert.equal(unguarded.nightly_factors[0].parasympathetic_saturation_guard, false);
  assert.ok(
    guarded.daily[0].charged > unguarded.daily[0].charged,
    `副交感饱和保护应保留正常充电（保护 ${guarded.daily[0].charged} vs 惩罚 ${unguarded.daily[0].charged}）`,
  );
});

test("BBv2 同醒来日按 continuationOf 仅合并起夜续睡（隔离白天带分期午睡），且历史 sleep_stats 零占位正确清洗", (t) => {
  // 1. 续睡链分组与同日白天带分期午睡（nap: false, continuationOf: null）隔离
  const buildChainDir = (includeDaytimeStagedNap) => {
    const dir = tmpDataDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const date = "2026-09-02";
    const s1Start = "2026-09-01T23:00:00+08:00";
    const s1DeepEnd = "2026-09-02T00:30:00+08:00";
    const s1RemEnd = "2026-09-02T01:30:00+08:00";
    const s1End = "2026-09-02T05:00:00+08:00"; // 360m：深90 + REM60 + 浅210
    const s2Start = "2026-09-02T05:30:00+08:00"; // 起夜 30m <= 90m，05 < 12 → 续睡链
    const s2LightEnd = "2026-09-02T06:00:00+08:00";
    const s2End = "2026-09-02T06:30:00+08:00"; // 60m：浅30 + REM30
    const napStart = "2026-09-02T13:30:00+08:00"; // 白天带分期午睡（无 nap 标签，间隔 7h > 90m）
    const napDeepEnd = "2026-09-02T14:00:00+08:00";
    const napEnd = "2026-09-02T14:45:00+08:00";

    const sleeps = [
      {
        session_start_time: s1Start,
        session_end_time: s1End,
        duration_seconds: 360 * 60,
        stages: [
          { stage: "deep", start_time: s1Start, end_time: s1DeepEnd, duration_seconds: 90 * 60 },
          { stage: "rem", start_time: s1DeepEnd, end_time: s1RemEnd, duration_seconds: 60 * 60 },
          { stage: "light", start_time: s1RemEnd, end_time: s1End, duration_seconds: 210 * 60 },
        ],
      },
      {
        session_start_time: s2Start,
        session_end_time: s2End,
        duration_seconds: 60 * 60,
        stages: [
          { stage: "light", start_time: s2Start, end_time: s2LightEnd, duration_seconds: 30 * 60 },
          { stage: "rem", start_time: s2LightEnd, end_time: s2End, duration_seconds: 30 * 60 },
        ],
      },
    ];
    if (includeDaytimeStagedNap) {
      sleeps.push({
        session_start_time: napStart,
        session_end_time: napEnd,
        duration_seconds: 75 * 60,
        stages: [
          { stage: "deep", start_time: napStart, end_time: napDeepEnd, duration_seconds: 30 * 60 },
          { stage: "light", start_time: napDeepEnd, end_time: napEnd, duration_seconds: 45 * 60 },
        ],
      });
    }

    mergeHealthData(dir, {
      date,
      heart_rate: [
        { timestamp: "2026-09-02T00:15:00+08:00", value: 54 },
        { timestamp: "2026-09-02T02:00:00+08:00", value: 54 },
        { timestamp: "2026-09-02T03:30:00+08:00", value: 54 },
        { timestamp: "2026-09-02T04:30:00+08:00", value: 54 },
        { timestamp: "2026-09-02T06:00:00+08:00", value: 54 },
        { timestamp: "2026-09-02T09:00:00+08:00", value: 66 },
        { timestamp: "2026-09-02T13:45:00+08:00", value: 78 },
        { timestamp: "2026-09-02T14:15:00+08:00", value: 78 },
        { timestamp: "2026-09-02T16:00:00+08:00", value: 68 },
      ],
      hrv: [
        { timestamp: "2026-09-02T01:00:00+08:00", value: 80 },
        { timestamp: "2026-09-02T03:00:00+08:00", value: 80 },
        { timestamp: "2026-09-02T06:00:00+08:00", value: 80 },
        // 白天午睡期间放极端不同的 HRV，若被误合并会拉低夜间观测均值
        { timestamp: "2026-09-02T13:45:00+08:00", value: 30 },
        { timestamp: "2026-09-02T14:15:00+08:00", value: 30 },
        { timestamp: "2026-09-02T14:30:00+08:00", value: 30 },
      ],
      stress: [{ timestamp: "2026-09-02T09:00:00+08:00", value: 35 }],
      resting_heart_rate: [{ timestamp: s2End, value: 52 }],
      sleep: sleeps,
    });
    return dir;
  };

  const dirWithDayNap = buildChainDir(true);
  const dirMainOnly = buildChainDir(false);
  const extracted = extractBodyBatterySamples(readDay(dirWithDayNap, "2026-09-02"));
  assert.equal(extracted.sleeps.length, 3);
  assert.equal(extracted.sleeps[0].nap, false);
  assert.equal(extracted.sleeps[0].continuationOf, null);
  assert.equal(extracted.sleeps[1].nap, false);
  assert.equal(extracted.sleeps[1].continuationOf, extracted.sleeps[0].start);
  assert.equal(extracted.sleeps[2].nap, false, "白天带分期午睡在 classifySleepSessions 下仍为 nap:false");
  assert.equal(extracted.sleeps[2].continuationOf, null, "白天带分期午睡 continuationOf 必须为 null");

  const now = new Date("2026-09-02T18:00:00+08:00");
  const bbWithDayNap = bodyBattery(dirWithDayNap, 1, now);
  const bbMainOnly = bodyBattery(dirMainOnly, 1, now);
  assert.equal(bbWithDayNap.nightly_factors.length, 1, "白天带分期午睡绝不新增或覆盖主夜 nightly_factors");
  const nf = bbWithDayNap.nightly_factors[0];
  assert.equal(nf.observations.asleep_minutes, 420, "仅合并主夜 360m + 续睡 60m");
  assert.equal(nf.observations.efficiency, 0.933, "span 仅跨 23:00..06:30（450m），绝不并入 14:45 午睡");
  assert.equal(nf.observations.restorative_share, 0.429);
  assert.equal(nf.observations.hrv_ms, 80, "夜间 HRV 不被白天午睡 30ms 污染");
  assert.deepStrictEqual(nf, bbMainOnly.nightly_factors[0]);

  // 2. 历史日文件 sleep_stats 含 avg_hrv/avg_heart_rate/avg_breath_rate = 0 占位值清洗
  const writeLegacyZeroDay = (dir, { withRawSamples }) => {
    const startIso = "2026-09-01T15:00:00.000Z"; // 2026-09-01 23:00+08:00
    const endIso = "2026-09-01T22:00:00.000Z"; // 2026-09-02 06:00+08:00
    const record = {
      date: "2026-09-02",
      sleep_sessions: [{
        session_key: `${endIso}|25200`,
        start: startIso,
        end: endIso,
        duration_min: 420,
        stages: [],
      }],
      sleep_stats: [{
        timestamp: endIso,
        fall_asleep_time: startIso,
        wakeup_time: endIso,
        avg_hrv: 0,
        avg_heart_rate: 0,
        avg_breath_rate: 0,
      }],
      resting_heart_rate: { samples: [{ ts: endIso, value: 52 }] },
      heart_rate: {
        samples: withRawSamples
          ? [
            { ts: "2026-09-01T16:00:00.000Z", bpm: 56 },
            { ts: "2026-09-01T17:00:00.000Z", bpm: 56 },
            { ts: "2026-09-01T18:00:00.000Z", bpm: 56 },
            { ts: "2026-09-01T19:00:00.000Z", bpm: 56 },
            { ts: "2026-09-01T20:00:00.000Z", bpm: 56 },
          ]
          : [],
      },
      hrv: {
        samples: withRawSamples
          ? [
            { ts: "2026-09-01T16:30:00.000Z", value: 0 }, // 夹杂 0 脏点应被过滤
            { ts: "2026-09-01T17:00:00.000Z", value: 72 },
            { ts: "2026-09-01T18:00:00.000Z", value: 72 },
            { ts: "2026-09-01T19:00:00.000Z", value: 72 },
          ]
          : [{ ts: "2026-09-01T17:00:00.000Z", value: 0 }],
      },
    };
    fs.writeFileSync(path.join(dir, "2026-09-02.json"), JSON.stringify(record));
  };

  const dirRaw = tmpDataDir();
  const dirNull = tmpDataDir();
  t.after(() => fs.rmSync(dirRaw, { recursive: true, force: true }));
  t.after(() => fs.rmSync(dirNull, { recursive: true, force: true }));
  writeLegacyZeroDay(dirRaw, { withRawSamples: true });
  writeLegacyZeroDay(dirNull, { withRawSamples: false });

  const exRaw = extractBodyBatterySamples(readDay(dirRaw, "2026-09-02"));
  assert.equal(exRaw.sleepStats.avg_hrv, undefined, "0 占位 avg_hrv 应被清洗");
  assert.equal(exRaw.sleepStats.avg_heart_rate, undefined, "0 占位 avg_heart_rate 应被清洗");
  assert.equal(exRaw.sleepStats.avg_breath_rate, undefined, "0 占位 avg_breath_rate 应被清洗");
  assert.equal(exRaw.hrv.length, 3, "hrv 样本中的 0 脏点应被过滤");

  const bbRaw = bodyBattery(dirRaw, 1, new Date("2026-09-02T08:00:00+08:00"));
  assert.ok(Number.isFinite(bbRaw.level));
  assert.equal(bbRaw.nightly_factors[0].observations.hrv_ms, 72, "0 占位清洗后应回退原始夜间 HRV 样本均值");
  assert.equal(bbRaw.nightly_factors[0].observations.heart_rate_bpm, 56, "0 占位清洗后应回退原始夜间心率样本均值");
  assert.equal(bbRaw.nightly_factors[0].observations.breath_rate_brpm, null);

  const exNull = extractBodyBatterySamples(readDay(dirNull, "2026-09-02"));
  assert.equal(exNull.hrv.length, 0);
  const bbNull = bodyBattery(dirNull, 1, new Date("2026-09-02T08:00:00+08:00"));
  assert.ok(Number.isFinite(bbNull.level));
  assert.equal(bbNull.nightly_factors[0].observations.hrv_ms, null);
  assert.equal(bbNull.nightly_factors[0].observations.heart_rate_bpm, null);
  assert.equal(bbNull.nightly_factors[0].observations.breath_rate_brpm, null);
  assert.deepStrictEqual(bbNull.nightly_factors[0].factors, { hrv: 1, heart_rate: 1, breath_rate: 1, quality: 1 });
});

test("BBv2 双引擎活动耗电：分钟级 active_calories 力量训练、旧文件 5m 步频+体重回退与 max(TRIMP, kcal) 不相加", (t) => {
  const afterSleep = chargeFor([[60, BB_PARAMS.sleep_charge_per_minute]], BB_PARAMS.initial_level, BB_PARAMS);

  // 1. 分钟级 active_calories：低心率力量训练（HR=80, HRr=30/135=0.222 <= 0.30 但 4.0 kcal/min >= 1.2）触发 activity
  const strength = walkBodyBattery({
    ...batteryInputs({
      heartRate: readings(0, 90, 1, 80),
      stress: [[at(60), 20]],
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    activeCalories: Array.from({ length: 30 }, (_, i) => [at(60 + i), 4.0, 60000]),
  }, BB_PARAMS);
  assert.equal(strength.contributions.activity?.minutes, 30);
  nearWithin(strength.level, drainFor([[30, 4.0 * BB_PARAMS.activity_kcal_drain_per_kcal]], afterSleep, BB_PARAMS), 1e-9);
  assert.ok(strength.events.some((e) => e.type === "activity" && e.end - e.start === 30 * 60000));

  // 低于 1.2 kcal/min 的静坐微动噪声不触发 activity
  const fidget = walkBodyBattery({
    ...batteryInputs({
      heartRate: readings(0, 90, 1, 80),
      stress: [[at(60), 20]],
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    activeCalories: Array.from({ length: 30 }, (_, i) => [at(60 + i), 0.8, 60000]),
  }, BB_PARAMS);
  assert.equal(fidget.contributions.activity, undefined);

  // 2. 旧无分时 active_calories 日文件自动回退缺 bucket_seconds 的 5 分钟旧步数桶 + profile.json 体重（Moore 2021）
  //    且无 profile.json 体重时不猜测、不触发步频活动耗电。
  const writeLegacyStepDir = (withWeightKg) => {
    const dir = tmpDataDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dayStart = Date.parse("2026-09-02T00:00:00+08:00");
    const sleepStart = new Date(dayStart - 60 * 60000).toISOString();
    const sleepEnd = new Date(dayStart + 360 * 60000).toISOString();
    const record = {
      date: "2026-09-02",
      active_calories: { total: 350 }, // 旧格式仅有日汇总，无 samples
      // 故意省略 bucket_seconds，验证默认按 300s（5 分钟）旧桶折算：600 步 / 5 分 = 120 步/分
      steps: {
        samples: Array.from({ length: 6 }, (_, i) => ({
          ts: new Date(dayStart + (480 + i * 5) * 60000).toISOString(),
          value: 600,
        })),
        total: 3600,
      },
      heart_rate: {
        samples: [
          // 夜间与晨间保持佩戴心率，确保 08:00 电量位于线性段（> K=25）
          ...Array.from({ length: 54 }, (_, i) => ({
            ts: new Date(dayStart + (-60 + i * 10) * 60000).toISOString(),
            bpm: i < 42 ? 54 : 64,
          })),
          ...Array.from({ length: 31 }, (_, i) => ({
            ts: new Date(dayStart + (480 + i) * 60000).toISOString(),
            bpm: 75, // HRr = (75-50)/(190-50) = 0.179 <= 0.30
          })),
        ],
      },
      stress: { samples: [{ ts: new Date(dayStart + 480 * 60000).toISOString(), value: 25 }] },
      resting_heart_rate: { samples: [{ ts: sleepEnd, value: 50 }] },
      sleep_sessions: [{
        session_key: `${sleepEnd}|25200`,
        start: sleepStart,
        end: sleepEnd,
        duration_min: 420,
        stages: [],
      }],
    };
    fs.writeFileSync(path.join(dir, "2026-09-02.json"), JSON.stringify(record));
    if (withWeightKg !== null) storeProfile(dir, { weight_kg: withWeightKg });
    return dir;
  };

  const dirWithWeight = writeLegacyStepDir(70);
  const dirNoWeight = writeLegacyStepDir(null);
  const exLegacy = extractBodyBatterySamples(readDay(dirWithWeight, "2026-09-02"));
  assert.equal(exLegacy.steps[0][2], 300000, "缺 bucket_seconds 的旧步数桶必须按 300s 折算");

  // 独立 Moore 2021 Table 2 解析期望：cadence = 600 * 60 / 300 = 120 步/分，weight = 70 kg
  const cadence = 120;
  const vo2 = 1.811 + 0.02014 * cadence + 7.427e-4 * cadence * cadence;
  const expectedKcalPerMin = ((vo2 / 3.5) - 1) * (70 / 60);
  const expectedStepDrain = expectedKcalPerMin * BB_PARAMS.activity_kcal_drain_per_kcal;

  const walkLegacySteps = walkBodyBattery({
    ...batteryInputs({
      heartRate: readings(0, 90, 1, 75),
      stress: [[at(60), 25]],
      steps: Array.from({ length: 6 }, (_, i) => [at(60 + i * 5), 600]), // 2 元组缺第 3 元组也默认 300s
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    weightKg: 70,
  }, BB_PARAMS);
  assert.equal(walkLegacySteps.contributions.activity?.minutes, 30);
  nearWithin(walkLegacySteps.level, drainFor([[30, expectedStepDrain]], afterSleep, BB_PARAMS), 1e-9);

  const nowLegacy = new Date("2026-09-02T09:00:00+08:00");
  const bbWithWeight = bodyBattery(dirWithWeight, 1, nowLegacy);
  const bbNoWeight = bodyBattery(dirNoWeight, 1, nowLegacy);
  assert.equal(bbWithWeight.contributions.activity?.minutes, 30);
  nearRounded1(bbWithWeight.contributions.activity.drained, 30 * expectedStepDrain);
  assert.equal(bbNoWeight.contributions.activity, undefined, "无 profile.json 体重时绝不猜测默认体重触发活动耗电");

  // 3. 高心率 + 高卡路里同时命中严格取 max(TRIMP, kcal) 而非相加
  // 3a. TRIMP 占优（resting=50, max=190, HR=148 → HRr=0.70, d_trimp≈0.275 > d_kcal=0.20）
  const hrOnly = walkBodyBattery(batteryInputs({
    heartRate: readings(0, 90, 1, 148),
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  }), BB_PARAMS);
  const hrAndLowerKcal = walkBodyBattery({
    ...batteryInputs({
      heartRate: readings(0, 90, 1, 148),
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    activeCalories: Array.from({ length: 30 }, (_, i) => [at(60 + i), 4.0, 60000]),
  }, BB_PARAMS);
  nearWithin(hrAndLowerKcal.level, hrOnly.level, 1e-12);
  const sumDrainA = trimpDrain((148 - 50) / (BB_PARAMS.max_heart_rate - 50)) + 4.0 * BB_PARAMS.activity_kcal_drain_per_kcal;
  assert.ok(hrAndLowerKcal.level > drainFor([[30, sumDrainA]], afterSleep, BB_PARAMS) + 2, "双引擎不得相加");

  // 3b. kcal 占优（HR=106 → HRr=0.40, d_trimp≈0.088 < d_kcal=0.30）
  const kcalOnly = walkBodyBattery({
    ...batteryInputs({
      heartRate: readings(0, 90, 1, 75),
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    activeCalories: Array.from({ length: 30 }, (_, i) => [at(60 + i), 6.0, 60000]),
  }, BB_PARAMS);
  const hrAndHigherKcal = walkBodyBattery({
    ...batteryInputs({
      heartRate: readings(0, 90, 1, 106),
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    activeCalories: Array.from({ length: 30 }, (_, i) => [at(60 + i), 6.0, 60000]),
  }, BB_PARAMS);
  nearWithin(hrAndHigherKcal.level, kcalOnly.level, 1e-12);
  const sumDrainB = trimpDrain((106 - 50) / (BB_PARAMS.max_heart_rate - 50)) + 6.0 * BB_PARAMS.activity_kcal_drain_per_kcal;
  assert.ok(hrAndHigherKcal.level > drainFor([[30, sumDrainB]], afterSleep, BB_PARAMS) + 1, "双引擎不得相加");
});

test("BBv2 100 分钟 1201 点 5s 高频运动整型毫秒防死循环、精确切换 45m/90m 疲劳倍率且 1m vs 60m 网格无关", () => {
  // 1 分钟主夜睡眠（初始 85）后立刻接入 100 分钟连续 5s 运动心率（共 1201 点，跨越 1080×5s = 90 分钟边界与当地午夜）。
  // resting=50, max=BB_PARAMS.max_heart_rate(190), bpm=120 → HRr = 70 / 140 = 0.50（精确无浮点尾差）
  const workoutStart = at(1);
  const bpmHalfReserve = 50 + 0.5 * (BB_PARAMS.max_heart_rate - 50);
  const workoutHeartRate = Array.from({ length: 1201 }, (_, i) => [workoutStart + i * 5000, bpmHalfReserve]);
  const baseParams = { ...BB_PARAMS, initial_level: 85 };
  const inputs = batteryInputs({
    heartRate: [[at(0), 54]],
    workoutHeartRate,
    sleeps: [{ start: at(0), end: at(1), awake: [] }],
  });

  const [w1, w7, w15, w60] = [1, 7, 15, 60].map((curve_interval_minutes) => (
    walkBodyBattery(inputs, { ...baseParams, curve_interval_minutes })
  ));

  const afterSleep = chargeFor([[1, baseParams.sleep_charge_per_minute]], 85, baseParams);
  const dBase = trimpDrain(0.5, baseParams);
  const expected = drainFor([[45, dBase], [45, dBase * 1.15], [10, dBase * 1.30]], afterSleep, baseParams);
  const withoutTier2 = drainFor([[45, dBase], [55, dBase * 1.15]], afterSleep, baseParams);
  const withoutFatigue = drainFor([[100, dBase]], afterSleep, baseParams);

  nearWithin(w1.contributions.activity.minutes, 100, 1e-9);
  nearWithin(w1.level, expected, 1e-9);
  assert.ok(w1.level < withoutTier2 - 0.15, "90m 后应准确切换至 1.30 疲劳倍率");
  assert.ok(w1.level < withoutFatigue - 1.0, "45m/90m 疲劳倍率应显著生效");

  for (const other of [w7, w15, w60]) {
    nearWithin(other.level, w1.level, 1e-9);
    assert.equal(other.days.length, w1.days.length);
    for (let i = 0; i < w1.days.length; i += 1) {
      assert.equal(other.days[i].date, w1.days[i].date);
      nearWithin(other.days[i].max, w1.days[i].max, 1e-9);
      nearWithin(other.days[i].min, w1.days[i].min, 1e-9);
      nearWithin(other.days[i].charged, w1.days[i].charged, 1e-9);
      nearWithin(other.days[i].drained, w1.days[i].drained, 1e-9);
    }
  }
});

test("BBv2 压力作废滞回与冷却/恢复债：1m 微抖动不触发、>=3m / HRr>=0.45 / 重叠与缺 end_time workouts 进 10m 冷却、Zone 3 >=15m 延长 45m", (t) => {
  // resting = 50, max = 190 → 分母 140：HR=64 (HRr=0.10), HR=99 (HRr=0.35), HR=106 (HRr=0.40),
  // HR=113 (HRr=0.45), HR=134 (HRr=0.60)。
  const wakeWithActivity = (activityPairs, wakeEndMin, baseParams = BB_PARAMS) => {
    const hrByMin = new Map();
    for (let m = 0; m < 60; m += 1) hrByMin.set(m, 54);
    for (let m = 60; m <= wakeEndMin; m += 1) hrByMin.set(m, 64);
    for (const [m, bpm] of activityPairs) hrByMin.set(m, bpm);
    const heartRate = [...hrByMin.entries()].sort((a, b) => a[0] - b[0]).map(([m, bpm]) => [at(m), bpm]);
    return walkBodyBattery(batteryInputs({
      heartRate,
      stress: [[at(60), 15]], // 原本有效 30m 至 at(90)
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }), baseParams);
  };

  // 1. 1 分钟低强度心率微抖动（HRr=0.35 ∈ (0.30, 0.45)，无 workout）：退出后不清零 lastStress、不进入冷却期
  const blip = wakeWithActivity([[65, 99]], 75);
  assert.equal(blip.contributions.activity?.minutes, 1);
  assert.equal(blip.contributions.post_workout_recovery, undefined);
  assert.equal(blip.contributions.stress_unavailable, undefined);
  assert.equal(blip.contributions.rest_recovery?.minutes, 14, "1m 微抖动不得清空 at(60) 的 lastStress");

  // 2. 连续低强度活动 >= 3 分钟（HRr=0.35，[65, 68)）：退出后作废旧压力并进入 10 分钟冷却期
  const run3m = wakeWithActivity([[65, 99], [66, 99], [67, 99]], 85);
  assert.equal(run3m.contributions.activity?.minutes, 3);
  assert.equal(run3m.contributions.post_workout_recovery?.minutes, 10);
  nearWithin(run3m.contributions.post_workout_recovery.drained, 10 * BB_PARAMS.post_workout_drain_per_minute, 1e-9);
  assert.equal(run3m.contributions.rest_recovery?.minutes, 5);
  assert.equal(run3m.contributions.stress_unavailable?.minutes, 7, "冷却期结束后旧压力已作废应落入 stress_unavailable");

  // 3. 单拍高强度 HRr >= 0.45（仅 1m，HR=113 → HRr=0.45）：退出后作废旧压力并进入 10 分钟冷却期
  const spike1m = wakeWithActivity([[65, 113]], 80);
  assert.equal(spike1m.contributions.activity?.minutes, 1);
  assert.equal(spike1m.contributions.post_workout_recovery?.minutes, 10);
  assert.equal(spike1m.contributions.rest_recovery?.minutes, 5);
  assert.equal(spike1m.contributions.stress_unavailable?.minutes, 4);

  // 4. 真实 workouts（含缺 end_time 回退 duration_seconds 与两段重叠区间合并）：
  //    全程低心率 HRr=0.10 且总时长仅 2m (< 3m)，依然命中 activity 并触发 10 分钟冷却期
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dayStart = Date.parse("2026-09-02T00:00:00+08:00");
  mergeHealthData(dir, {
    date: "2026-09-02",
    heart_rate: [
      ...Array.from({ length: 12 }, (_, i) => ({ timestamp: new Date(dayStart + i * 30 * 60000).toISOString(), value: 54 })),
      ...Array.from({ length: 29 }, (_, i) => ({ timestamp: new Date(dayStart + (360 + i * 5) * 60000).toISOString(), value: 64 })),
    ],
    stress: [
      ...[360, 380, 400, 420, 440, 460, 475].map((m) => ({
        timestamp: new Date(dayStart + m * 60000).toISOString(),
        value: 15, // 07:55 压力原本有效至 08:25
      })),
    ],
    resting_heart_rate: [{ timestamp: "2026-09-02T06:00:00+08:00", value: 50 }],
    sleep: [{
      session_start_time: "2026-09-01T23:00:00+08:00",
      session_end_time: "2026-09-02T06:00:00+08:00",
      duration_seconds: 420 * 60,
      stages: [],
    }],
    workouts: [
      // 缺 end_time：回退 start + duration_seconds(90s) → 08:00:00..08:01:30
      { timestamp: "2026-09-02T08:00:00+08:00", activity: "walking", duration_seconds: 90 },
      // 与前段重叠：08:01:00..08:02:00 → 合并为单一区间 08:00:00..08:02:00（共 2 分钟）
      { timestamp: "2026-09-02T08:01:00+08:00", activity: "walking", end_time: "2026-09-02T08:02:00+08:00", duration_seconds: 60 },
    ],
  });
  const storedDay = readDay(dir, "2026-09-02");
  assert.equal(storedDay.workouts[0].end_time, undefined, "首条 workout 应真实缺少 end_time");
  const exWorkout = extractBodyBatterySamples(storedDay);
  assert.deepStrictEqual(exWorkout.workoutSpans, [{
    start: Date.parse("2026-09-02T08:00:00+08:00"),
    end: Date.parse("2026-09-02T08:02:00+08:00"),
  }], "缺 end_time 回退 duration_seconds 并应合并重叠 workout 区间");

  const bbWorkout = bodyBattery(dir, 1, new Date("2026-09-02T08:20:00+08:00"));
  assert.equal(bbWorkout.contributions.activity?.minutes, 2);
  assert.equal(bbWorkout.contributions.post_workout_recovery?.minutes, 10);
  assert.equal(bbWorkout.contributions.stress_unavailable?.minutes, 8);
  const workoutEvents = bbWorkout.events.filter((e) => e.type === "activity");
  assert.equal(workoutEvents.length, 1);
  assert.equal(workoutEvents[0].start, "9/2 08:00");
  assert.equal(workoutEvents[0].end, "9/2 08:02");

  // 5. 单次连续活动内 Zone 3（HRr >= 0.60, HR=134）累计 14m 仅 10m 冷却；累计 >= 15m 延长为 45m 恢复债
  const highStartParams = { ...BB_PARAMS, initial_level: 80 };
  const z3_14mPairs = [
    ...Array.from({ length: 5 }, (_, i) => [60 + i, 106]), // 5m Zone 2
    ...Array.from({ length: 14 }, (_, i) => [65 + i, 134]), // 14m Zone 3 (< 15m)
  ];
  const walkZ3Short = wakeWithActivity(z3_14mPairs, 130, highStartParams);
  assert.equal(walkZ3Short.contributions.activity?.minutes, 19);
  assert.equal(walkZ3Short.contributions.post_workout_recovery?.minutes, 10, "Zone 3 累计 14m 不应延长恢复债");

  // 同一连续活动内拆两段 Zone 3（8m + 2m Zone 2 + 7m = 累计 15m Zone 3，总活动 22m）
  const z3_15mPairs = [
    ...Array.from({ length: 5 }, (_, i) => [60 + i, 106]),
    ...Array.from({ length: 8 }, (_, i) => [65 + i, 134]),
    ...Array.from({ length: 2 }, (_, i) => [73 + i, 106]),
    ...Array.from({ length: 7 }, (_, i) => [75 + i, 134]),
  ];
  const walkZ3Debt = wakeWithActivity(z3_15mPairs, 135, highStartParams);
  assert.equal(walkZ3Debt.contributions.activity?.minutes, 22);
  assert.equal(walkZ3Debt.contributions.post_workout_recovery?.minutes, 45, "Zone 3 累计 >= 15m 应延长为 45 分钟恢复债");
  nearWithin(walkZ3Debt.contributions.post_workout_recovery.drained, 45 * BB_PARAMS.post_workout_drain_per_minute, 1e-9);
});

test("BBv2 退出活动精确边界与全路径转移：不误杀 ts===t 新压力、运动与冷却期屏蔽 high_stress、切主夜睡眠/离腕/缺心率正确转移", () => {
  // 1. 退出活动仅作废 lastStress[0] < t 旧压力、绝不误杀恰在退出时刻 ts === t 到达的新压力（1ms 边界对照）
  const exitBoundary = (secondStressTs) => walkBodyBattery(batteryInputs({
    heartRate: [
      ...readings(0, 59, 1, 54),
      ...readings(60, 64, 1, 120), // 5m 活动 [60, 65)
      ...readings(65, 85, 1, 64),  // [65, 75) 10m 冷却，[75, 85) 10m 冷却后
    ],
    stress: [
      [at(62), 75],            // 活动内旧压力（< at(65)）
      [secondStressTs, 15],    // 边界压力：at(65) vs at(65) - 1
    ],
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  }), BB_PARAMS);

  const keepExact = exitBoundary(at(65));
  assert.equal(keepExact.contributions.post_workout_recovery?.minutes, 10);
  assert.equal(keepExact.contributions.rest_recovery?.minutes, 10, "恰在退出时刻 ts===t 到达的新压力绝不得被误杀");
  assert.equal(keepExact.contributions.stress_unavailable, undefined);

  const voidPrevMs = exitBoundary(at(65) - 1);
  assert.equal(voidPrevMs.contributions.post_workout_recovery?.minutes, 10);
  assert.equal(voidPrevMs.contributions.rest_recovery, undefined, "ts < t 的旧压力在退出活动时应被作废");
  assert.equal(voidPrevMs.contributions.stress_unavailable?.minutes, 10);

  // 2. 运动（25m）与恢复债冷却（45m）期间持续存在 >= 60 高压力读数不误发 high_stress；
  //    出冷却期进入原生清醒高压力 [130, 155) 才精确于 at(130) 触发唯一 high_stress 事件
  const highStressRun = walkBodyBattery(batteryInputs({
    heartRate: [
      ...readings(0, 59, 1, 54),
      ...readings(60, 84, 1, 134), // 25m Zone 3 → 45m 冷却 [85, 130)
      ...readings(85, 155, 1, 64),
    ],
    stress: readings(60, 150, 10, 80), // 全程 80 >= 60
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  }), { ...BB_PARAMS, initial_level: 80 });
  assert.equal(highStressRun.contributions.activity?.minutes, 25);
  assert.equal(highStressRun.contributions.post_workout_recovery?.minutes, 45);
  const hsEvents = highStressRun.events.filter((e) => e.type === "high_stress");
  assert.equal(hsEvents.length, 1, "运动与冷却期内的高压力读数不得误发 high_stress");
  assert.equal(hsEvents[0].start, at(130));
  assert.equal(hsEvents[0].end, at(155));

  // 3. 路径 B（活动 / 未到期冷却 → 主夜睡眠）：无条件清零 cooldownUntil = 0 与 active*，绝不带入/带出睡眠
  // 3a. 20m Zone 3 活动直切 20m 短主夜睡眠（< 45m），醒后无冷却且紧接 1m 微抖动不继承旧 activeRunMs
  const actToSleep = walkBodyBattery(batteryInputs({
    heartRate: [
      ...readings(0, 9, 1, 54),
      ...readings(10, 29, 1, 134), // 20m Zone 3 活动
      ...readings(30, 49, 1, 54),  // 20m 主夜睡眠
      ...readings(50, 54, 1, 64),  // 5m 清醒休息
      [at(55), 99],                // 1m 低强度微抖动（HRr=0.35）
      ...readings(56, 70, 1, 64),  // 14m 清醒休息
    ],
    stress: [[at(50), 15]],
    sleeps: [
      { start: at(0), end: at(10), awake: [] },
      { start: at(30), end: at(50), awake: [] },
    ],
  }), { ...BB_PARAMS, initial_level: 70 });
  assert.equal(actToSleep.contributions.activity?.minutes, 21);
  assert.equal(actToSleep.contributions.sleep_recovery?.minutes, 30);
  assert.equal(actToSleep.contributions.post_workout_recovery, undefined, "活动直切睡眠应清零 active* 与冷却");
  assert.equal(actToSleep.contributions.rest_recovery?.minutes, 19);

  // 3b. 20m Zone 3 活动先进入 5m 冷却（已设 cooldownUntil = at(75)），再入 15m 短主夜睡眠 → 醒后冷却已被清零
  const cooldownToSleep = walkBodyBattery(batteryInputs({
    heartRate: [
      ...readings(0, 9, 1, 54),
      ...readings(10, 29, 1, 134), // 20m Zone 3
      ...readings(30, 34, 1, 64),  // 5m 冷却（cooldownUntil = at(75)）
      ...readings(35, 49, 1, 54),  // 15m 主夜睡眠（清零 cooldownUntil = 0）
      ...readings(50, 70, 1, 64),  // 20m 醒后恢复（仍在原 at(75) 前，不得残留冷却）
    ],
    stress: [[at(50), 15]],
    sleeps: [
      { start: at(0), end: at(10), awake: [] },
      { start: at(35), end: at(50), awake: [] },
    ],
  }), { ...BB_PARAMS, initial_level: 70 });
  assert.equal(cooldownToSleep.contributions.post_workout_recovery?.minutes, 5, "入睡后必须无条件清零 cooldownUntil，不得带出睡眠");
  assert.equal(cooldownToSleep.contributions.sleep_recovery?.minutes, 25);
  assert.equal(cooldownToSleep.contributions.rest_recovery?.minutes, 20);

  // 4. 路径 C（活动 → 离腕 unworn）：
  // 4a. unworn_min_minutes=0 下活动心率过期直切 unworn：作废旧压力、清零 active*、且不设新冷却期
  const directUnworn = walkBodyBattery(batteryInputs({
    heartRate: [
      ...readings(0, 45, 15, 54),
      [at(60), 120], // 15m 活动 [60, 75)，HRr=0.50
      // [75, 80) 5m 静默直入 unworn
      [at(80), 64],
      [at(85), 64],
      [at(90), 64],
    ],
    stress: [[at(60), 15]], // 设 120m 保持窗，验证路径 C 仍作废旧压力
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  }), { ...BB_PARAMS, initial_level: 60, unworn_min_minutes: 0, stress_hold_minutes: 120 });
  assert.equal(directUnworn.contributions.activity?.minutes, 15);
  assert.equal(directUnworn.contributions.unworn?.minutes, 5);
  assert.equal(directUnworn.contributions.unworn?.drained, 0);
  assert.equal(directUnworn.contributions.post_workout_recovery, undefined, "活动切 unworn 不得设置新冷却期");
  assert.equal(directUnworn.contributions.rest_recovery, undefined, "活动切 unworn 应作废旧 lastStress");
  assert.equal(directUnworn.contributions.stress_unavailable?.minutes, 10);

  // 4b. 默认参数（unworn_min_minutes=60）下活动后在 missing 覆盖中静默 90m：前 60m heart_rate_missing，后 30m unworn
  const defaultUnworn = walkBodyBattery(batteryInputs({
    heartRate: [
      ...readings(0, 45, 15, 54),
      [at(60), 120], // [60, 75) 15m 活动，at(75) 起静默 90m 至 at(165)
      [at(165), 64],
    ],
    heartRateCoverage: [{ start: at(75), end: at(165), status: "missing" }],
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  }), { ...BB_PARAMS, initial_level: 60 });
  assert.equal(defaultUnworn.contributions.heart_rate_missing?.minutes, 60);
  assert.equal(defaultUnworn.contributions.unworn?.minutes, 30);
  assert.equal(defaultUnworn.contributions.unworn?.drained, 0);
  assert.ok(defaultUnworn.events.some((e) => e.type === "data_gap" && e.reason === "heart_rate_missing" && e.start === at(75) && e.end === at(135)));
  assert.ok(defaultUnworn.events.some((e) => e.type === "unworn" && e.start === at(135) && e.end === at(165)));

  // 5. 路径 D（活动 → 缺心率 heart_rate_missing）：
  //    15m Zone 3 5s 运动心率结束 → 1m missing 衔接间隙触发 45m 恢复债并作废旧压力 → 常规心率恢复后走满余下 44m 冷却
  const workoutHr = Array.from({ length: 180 }, (_, i) => [at(60) + i * 5000, 134]); // [60, 75) 整 15m Zone 3
  const actToMissing = walkBodyBattery(batteryInputs({
    heartRate: [
      ...readings(0, 45, 15, 54), // ordinaryExpires = at(60)，不越过活动终点
      ...readings(76, 126, 5, 64), // 1m 缺心率衔接间隙 [75, 76) 后常规心率恢复
      [at(130), 64],
    ],
    workoutHeartRate: workoutHr,
    heartRateCoverage: [{ start: at(75), end: at(76), status: "missing" }],
    stress: [[at(55), 15]], // 原本有效至 at(85)
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  }), { ...BB_PARAMS, initial_level: 80 });
  nearWithin(actToMissing.contributions.activity?.minutes, 15, 1e-9);
  assert.equal(actToMissing.contributions.heart_rate_missing?.minutes, 1);
  assert.equal(actToMissing.contributions.post_workout_recovery?.minutes, 44, "路径 D 应在 at(75) 触发 45m 恢复债，常规心率于 at(76) 恢复后走满余下 44m 冷却");
  assert.equal(actToMissing.contributions.stress_unavailable?.minutes, 10, "at(120) 冷却结束后因旧压力已作废应落入 stress_unavailable");
  assert.ok(actToMissing.events.some((e) => e.type === "data_gap" && e.reason === "heart_rate_missing" && e.start === at(75) && e.end === at(76)));
});

test("BBv2 unworn_extended vs sync_gap：missing 静默超 300m 按 0.008/min 归 unworn 且计入 estimated、非 missing 归 sync_gap 发 data_gap", (t) => {
  const dayStart = Date.parse("2026-09-02T00:00:00+08:00");
  const mAt = (minute) => dayStart + minute * 60000;

  // 1. walkBodyBattery 零干扰精确对照（unworn_min_minutes=0 跳过前 60m 缺心率，直接对比第 300..360m 分叉）
  const buildWalkSilent = (heartRateCoverage) => walkBodyBattery({
    heartRate: [
      ...Array.from({ length: 36 }, (_, i) => [mAt(i * 10), 54]), // 00:00..05:50 睡眠全程有新鲜心率
      [mAt(360), 64], // 06:00 醒后心率，有效至 06:15 (mAt(375))
      [mAt(735), 64], // 12:15 静默 360m 结束并锚定 end
    ],
    heartRateCoverage,
    stress: [[mAt(360), 20]],
    sleeps: [{ start: mAt(0), end: mAt(360), awake: [], stages: [] }],
    restingByDate: new Map([["2026-09-02", 50]]),
    observedMaxHeartRate: 0,
  }, { ...BB_PARAMS, unworn_min_minutes: 0 });

  const walkExtended = buildWalkSilent([{ start: mAt(375), end: mAt(735), status: "missing" }]);
  const walkSyncGap = buildWalkSilent([]);

  assert.equal(walkExtended.contributions.unworn?.minutes, 300);
  assert.equal(walkExtended.contributions.unworn?.drained, 0);
  assert.equal(walkExtended.contributions.unworn_extended?.minutes, 60);
  assert.equal(walkExtended.contributions.sync_gap, undefined);
  nearWithin(walkExtended.contributions.unworn_extended.drained, 60 * BB_PARAMS.extended_unworn_drain_per_minute, 1e-9);
  assert.equal(walkExtended.estimation.minutes, 60);
  nearWithin(walkExtended.estimation.drained, 60 * BB_PARAMS.extended_unworn_drain_per_minute, 1e-9);
  assert.equal(walkExtended.days[0].estimated_minutes, 60);
  assert.equal(walkExtended.events.filter((e) => e.type === "data_gap").length, 0, "unworn_extended 不得发 data_gap");
  const extUnwornEvents = walkExtended.events.filter((e) => e.type === "unworn");
  assert.equal(extUnwornEvents.length, 1);
  assert.equal(extUnwornEvents[0].start, mAt(375));
  assert.equal(extUnwornEvents[0].end, mAt(735));
  // 曲线：300m unworn 区间 estimated/interval_estimated 均为 false；进入 unworn_extended 后翻为 true
  const beforeExt = walkExtended.curve.filter((pt) => pt.t > mAt(375) && pt.t <= mAt(675));
  const duringExt = walkExtended.curve.filter((pt) => pt.t > mAt(675) && pt.t <= mAt(735));
  assert.ok(beforeExt.length > 0 && beforeExt.every((pt) => !pt.estimated && !pt.interval_estimated));
  assert.ok(duringExt.length === 4 && duringExt.every((pt) => pt.estimated && pt.interval_estimated));

  // 非 missing 超 300m 归 sync_gap（0.05/min 且发 data_gap）
  assert.equal(walkSyncGap.contributions.unworn?.minutes, 300);
  assert.equal(walkSyncGap.contributions.sync_gap?.minutes, 60);
  assert.equal(walkSyncGap.contributions.unworn_extended, undefined);
  nearWithin(walkSyncGap.contributions.sync_gap.drained, 60 * BB_PARAMS.low_intensity_drain_per_minute, 1e-9);
  assert.ok(walkSyncGap.events.some((e) => e.type === "unworn" && e.start === mAt(375) && e.end === mAt(675)));
  assert.ok(walkSyncGap.events.some((e) => e.type === "data_gap" && e.reason === "sync_gap" && e.start === mAt(675) && e.end === mAt(735)));

  // 2. bodyBattery() 端到端默认参数（unworn_min_minutes=60, unworn_max_minutes=300）校验
  const writeSilentDir = (withMissingCoverage) => {
    const dir = tmpDataDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    mergeHealthData(dir, {
      date: "2026-09-02",
      heart_rate: [
        ...Array.from({ length: 36 }, (_, i) => ({ timestamp: new Date(mAt(i * 10)).toISOString(), value: 54 })),
        { timestamp: new Date(mAt(360)).toISOString(), value: 64 }, // 06:00 → 06:15 过期
        { timestamp: new Date(mAt(735)).toISOString(), value: 64 }, // 12:15 收尾（静默 360m）
      ],
      stress: [{ timestamp: new Date(mAt(360)).toISOString(), value: 20 }],
      resting_heart_rate: [{ timestamp: new Date(mAt(360)).toISOString(), value: 50 }],
      sleep: [{
        session_start_time: new Date(mAt(0)).toISOString(),
        session_end_time: new Date(mAt(360)).toISOString(),
        duration_seconds: 360 * 60,
        stages: [],
      }],
      ...(withMissingCoverage ? {
        heart_rate_coverage: [{
          timestamp: new Date(mAt(375)).toISOString(),
          end_time: new Date(mAt(735)).toISOString(),
          status: "missing",
        }],
      } : {}),
    });
    return dir;
  };

  const now = new Date("2026-09-02T12:15:00+08:00");
  const bbExt = bodyBattery(writeSilentDir(true), 1, now);
  const bbGap = bodyBattery(writeSilentDir(false), 1, now);

  assert.equal(bbExt.contributions.heart_rate_missing?.minutes, 60);
  assert.equal(bbExt.contributions.unworn?.minutes, 240);
  assert.equal(bbExt.contributions.unworn_extended?.minutes, 60);
  assert.equal(bbExt.contributions.unworn_extended?.drained, 0.5, "60 * 0.008 = 0.48 四舍五入为 0.5");
  assert.equal(bbExt.contributions.sync_gap, undefined);
  assert.equal(bbExt.estimated, true);
  assert.equal(bbExt.estimation.minutes, 120);
  assert.equal(bbExt.daily[0].estimated_minutes, 120);
  assert.ok(bbExt.events.some((e) => e.type === "unworn" && e.start === "9/2 07:15" && e.end === "9/2 12:15"));
  assert.equal(bbExt.events.filter((e) => e.type === "data_gap" && e.reason === "sync_gap").length, 0);
  assert.equal(bbExt.events.filter((e) => e.type === "data_gap" && e.start >= "9/2 11:15").length, 0);
  // unworn 段（07:30..11:15）不含 interval_estimated；unworn_extended 段（11:30..12:15）带 estimated & interval_estimated
  const unwornCurve = bbExt.curve.filter((pt) => pt.time >= "9/2 07:30" && pt.time <= "9/2 11:15");
  const extCurve = bbExt.curve.filter((pt) => pt.time >= "9/2 11:30" && pt.time <= "9/2 12:15");
  assert.ok(unwornCurve.length > 0 && unwornCurve.every((pt) => !pt.interval_estimated));
  assert.ok(extCurve.length === 4 && extCurve.every((pt) => pt.estimated === true && pt.interval_estimated === true));

  assert.equal(bbGap.contributions.unworn?.minutes, 240);
  assert.equal(bbGap.contributions.sync_gap?.minutes, 60);
  assert.equal(bbGap.contributions.sync_gap?.drained, 3);
  assert.equal(bbGap.contributions.unworn_extended, undefined);
  assert.ok(bbGap.events.some((e) => e.type === "unworn" && e.start === "9/2 07:15" && e.end === "9/2 11:15"));
  assert.ok(bbGap.events.some((e) => e.type === "data_gap" && e.reason === "sync_gap" && e.start === "9/2 11:15" && e.end === "9/2 12:15"));
});

test("BBv2 缺测压力 HR+HRV 合成推算：跨当地 14:00 切基线且 1m/60m 网格无关、90m 滑窗 3 点中位 HRV 0.30 融合、estimated 诚实计入且隔离 high_stress/data_gap", (t) => {
  const baseMs = Date.parse("2026-09-01T00:00:00+08:00");
  const dayDates = Array.from({ length: 6 }, (_, d) => formatLocalDate(new Date(baseMs + d * 86400000)));
  const day6Start = baseMs + 5 * 86400000; // 2026-09-06 00:00+08:00
  const d6 = (minute) => day6Start + minute * 60000;

  // 构造前 5 天完整无缺测基线日（stillAm=64, stillPm=84 显著不同，nightHr=54, rhr=52, dayHrv=60；
  // 5 天 < 10 天 → 生效阈值 T=30、stillAm=64、stillPm=84、sleepHr=54、dayHrv=60，且前 5 天 estimated_minutes=0）。
  const buildBaselineDay = (dayIndex) => {
    const dayStart = baseMs + dayIndex * 86400000;
    const heartRate = [];
    for (let m = 0; m <= 1430; m += 10) {
      const bpm = (m < 360 || m >= 1380) ? 54 : (m < 840 ? 64 : 84);
      heartRate.push({ timestamp: new Date(dayStart + m * 60000).toISOString(), value: bpm });
    }
    const stress = [];
    for (let m = 360; m <= 1370; m += 20) {
      stress.push({ timestamp: new Date(dayStart + m * 60000).toISOString(), value: 35 });
    }
    return buildV2DayPayload(baseMs, dayIndex, {
      nightHr: 54,
      rhr: 52,
      stillAmHr: 64,
      stillPmHr: 84,
      dayHrv: 60,
      heart_rate: heartRate,
      stress,
    });
  };

  // 第 6 天（2026-09-06）：
  // - 06:00..13:30：原生压力 35（最后一条 13:00 有效至 13:30），零估算；
  // - 13:30..14:30：原生压力过期，恒定 HR=75（故意在 13:30, 13:45, 13:55, 14:05, 14:15, 14:25 采样，跳过 14:00 整点）
  //   * 13:30..14:00（含 13:55）：stillAm=64 → s_hr = 30 + 70*(75-64)/22 = 65 >= 60 → 30m inferred_stress（耗损 3.51，不发 high_stress）
  //   * 14:00..14:30（含 14:05）：stillPm=84 → s_hr = 30*(75-54)/(84-54) = 21 <= 25 → 30m inferred_rest_recovery（充电 > 0）
  // - 14:30..15:00：原生压力 25 护航；期间注入 HRV 14:40(240), 14:45(30), 14:55(30)
  // - 15:00..15:30：原生压力过期，HR=84（s_hr=30），15:00 到达 HRV(120) → 90m 滑窗 4 点取最近 3 点 [30,30,120] 中位数 30
  //   → s_hrv = 30 - 50*log2(30/60) = 80 → 按 0.30 权重融合 s_eff = 0.7*30 + 0.3*80 = 45 → 30m inferred_stress（耗损 2.43）
  // - 15:30..16:00：恢复原生清醒高压力 65（30m >= 20m）→ 正常触发唯一 high_stress 事件（09/06 15:30..16:00）
  const buildDay6Payload = ({ withAfternoonHrv }) => {
    const heartRate = [];
    for (let m = 0; m < 360; m += 10) heartRate.push({ timestamp: new Date(d6(m)).toISOString(), value: 54 });
    for (let m = 360; m < 810; m += 10) heartRate.push({ timestamp: new Date(d6(m)).toISOString(), value: 64 });
    for (const m of [810, 825, 835, 845, 855, 865]) heartRate.push({ timestamp: new Date(d6(m)).toISOString(), value: 75 });
    for (let m = 870; m < 900; m += 10) heartRate.push({ timestamp: new Date(d6(m)).toISOString(), value: 75 });
    for (const m of [900, 910, 920]) heartRate.push({ timestamp: new Date(d6(m)).toISOString(), value: 84 });
    for (const m of [930, 940, 950, 960]) heartRate.push({ timestamp: new Date(d6(m)).toISOString(), value: 75 });

    const stress = [];
    for (let m = 360; m <= 780; m += 20) stress.push({ timestamp: new Date(d6(m)).toISOString(), value: 35 }); // 13:00 有效至 13:30
    stress.push({ timestamp: new Date(d6(870)).toISOString(), value: 25 }); // 14:30 有效至 15:00
    for (const m of [930, 940, 950, 960]) stress.push({ timestamp: new Date(d6(m)).toISOString(), value: 65 }); // 15:30..16:00 原生高压力

    const hrv = [
      { timestamp: new Date(d6(30)).toISOString(), value: 80 },
      { timestamp: new Date(d6(120)).toISOString(), value: 80 },
      { timestamp: new Date(d6(210)).toISOString(), value: 80 },
      { timestamp: new Date(d6(300)).toISOString(), value: 80 },
      ...(withAfternoonHrv ? [
        { timestamp: new Date(d6(880)).toISOString(), value: 240 }, // 14:40 第 4 旧点，被 slice(-3) 排除
        { timestamp: new Date(d6(885)).toISOString(), value: 30 },  // 14:45
        { timestamp: new Date(d6(895)).toISOString(), value: 30 },  // 14:55
        { timestamp: new Date(d6(900)).toISOString(), value: 120 }, // 15:00 最新点，3 点中位数仍为 30
      ] : []),
    ];

    return buildV2DayPayload(baseMs, 5, {
      nightHr: 54,
      rhr: 52,
      stillAmHr: 64,
      stillPmHr: 84,
      dayHrv: 60,
      heart_rate: heartRate,
      stress,
      hrv,
    });
  };

  const writeScenarioDir = (withAfternoonHrv) => {
    const dir = tmpDataDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (let d = 0; d < 5; d += 1) mergeHealthData(dir, buildBaselineDay(d));
    mergeHealthData(dir, buildDay6Payload({ withAfternoonHrv }));
    return dir;
  };

  const collectWalkInputs = (dir) => {
    const heartRate = [];
    const stress = [];
    const hrvMap = new Map();
    const sleeps = [];
    const restingByDate = new Map();
    const sleepStatsByDate = new Map();
    for (const d of dayDates) {
      const ex = extractBodyBatterySamples(readDay(dir, d));
      heartRate.push(...ex.heartRate);
      stress.push(...ex.stress);
      for (const pair of ex.hrv) hrvMap.set(pair[0], pair);
      sleeps.push(...ex.sleeps);
      if (ex.resting !== null) restingByDate.set(d, ex.resting);
      if (ex.sleepStats) sleepStatsByDate.set(d, ex.sleepStats);
    }
    const byTime = (a, b) => a[0] - b[0];
    heartRate.sort(byTime);
    stress.sort(byTime);
    const hrv = [...hrvMap.values()].sort(byTime);
    sleeps.sort((a, b) => a.start - b.start);
    return { heartRate, stress, hrv, sleeps, restingByDate, sleepStatsByDate };
  };

  const dirWithHrv = writeScenarioDir(true);
  const dirNoHrv = writeScenarioDir(false);
  const now = new Date("2026-09-06T16:00:00+08:00");

  // 1. bodyBattery() 端到端校验估算口径、曲线标记与 high_stress / data_gap 隔离
  const bbWithHrv = bodyBattery(dirWithHrv, 1, now);
  assert.equal(bbWithHrv.balance_diagnostics.baselines_ready.inferred_stress, true);
  assert.equal(bbWithHrv.contributions.inferred_stress?.minutes, 60);
  assert.equal(bbWithHrv.contributions.inferred_rest_recovery?.minutes, 30);
  assert.equal(bbWithHrv.estimated, true);
  assert.equal(bbWithHrv.estimation.minutes, 90);
  assert.equal(bbWithHrv.daily[0].estimated_minutes, 90);
  assert.ok(bbWithHrv.contributions.inferred_rest_recovery.charged > 0);
  assert.equal(bbWithHrv.estimation.charged, bbWithHrv.contributions.inferred_rest_recovery.charged);
  assert.equal(bbWithHrv.estimation.drained, bbWithHrv.contributions.inferred_stress.drained);
  assert.equal(bbWithHrv.contributions.inferred_stress.drained, 5.9, "30*0.0018*65 + 30*0.0018*45 = 5.94 → 5.9");
  assert.equal(bbWithHrv.events.filter((e) => e.type === "data_gap").length, 0, "inferred_* 不得生成 data_gap 事件");
  const hs = bbWithHrv.events.filter((e) => e.type === "high_stress");
  assert.equal(hs.length, 1, "高合成压力持续 30m 不得触发 high_stress，仅原生清醒 stress>=60 触发");
  assert.equal(hs[0].start, "9/6 15:30");
  assert.equal(hs[0].end, "9/6 16:00");

  // 曲线：13:30 之前无 estimated；13:45 起 estimated:true；仅 inferred_* 覆盖的间隔带 interval_estimated:true
  const preInfer = bbWithHrv.curve.filter((pt) => pt.time <= "9/6 13:30");
  assert.ok(preInfer.length > 0 && preInfer.every((pt) => !pt.estimated && !pt.interval_estimated));
  for (const clock of ["9/6 13:45", "9/6 14:00", "9/6 14:15", "9/6 14:30", "9/6 15:15", "9/6 15:30"]) {
    const pt = bbWithHrv.curve.find((p) => p.time === clock);
    assert.ok(pt && pt.estimated === true && pt.interval_estimated === true, `${clock} 应标记 estimated 与 interval_estimated`);
  }
  for (const clock of ["9/6 14:45", "9/6 15:00", "9/6 15:45", "9/6 16:00"]) {
    const pt = bbWithHrv.curve.find((p) => p.time === clock);
    assert.ok(pt && pt.estimated === true && !pt.interval_estimated, `${clock} 非推算区间不应标记 interval_estimated`);
  }

  // 2. walkBodyBattery 精确数值校验：HRV 0.30 权重融合 vs 无 HRV 对照 + 1m/7m/60m 跨 14:00 网格无关
  const inputsWithHrv = collectWalkInputs(dirWithHrv);
  const inputsNoHrv = collectWalkInputs(dirNoHrv);
  const [w1, w7, w60] = [1, 7, 60].map((curve_interval_minutes) => (
    walkBodyBattery(inputsWithHrv, { ...BB_PARAMS, curve_interval_minutes })
  ));
  const wNoHrv = walkBodyBattery(inputsNoHrv, BB_PARAMS);

  const expectedAmDrain = 30 * BB_PARAMS.stress_drain_per_stress_point * 65; // 3.51
  const expectedPmHrvDrain = 30 * BB_PARAMS.stress_drain_per_stress_point * 45; // 2.43
  const expectedPmNoHrvDrain = 30 * 0.5 * BB_PARAMS.stress_drain_per_stress_point * 30; // 0.81
  nearWithin(w1.contributions.inferred_stress.minutes, 60, 1e-9);
  nearWithin(w1.contributions.inferred_rest_recovery.minutes, 30, 1e-9);
  nearWithin(w1.contributions.inferred_stress.drained, expectedAmDrain + expectedPmHrvDrain, 1e-9);
  nearWithin(wNoHrv.contributions.inferred_stress.drained, expectedAmDrain + expectedPmNoHrvDrain, 1e-9);
  nearWithin(
    w1.contributions.inferred_stress.drained - wNoHrv.contributions.inferred_stress.drained,
    expectedPmHrvDrain - expectedPmNoHrvDrain,
    1e-9,
  );
  for (const other of [w7, w60]) {
    nearWithin(other.level, w1.level, 1e-9);
    nearWithin(other.contributions.inferred_stress.minutes, w1.contributions.inferred_stress.minutes, 1e-9);
    nearWithin(other.contributions.inferred_stress.drained, w1.contributions.inferred_stress.drained, 1e-9);
    nearWithin(other.contributions.inferred_rest_recovery.minutes, w1.contributions.inferred_rest_recovery.minutes, 1e-9);
    nearWithin(other.contributions.inferred_rest_recovery.charged, w1.contributions.inferred_rest_recovery.charged, 1e-9);
    for (let i = 0; i < w1.days.length; i += 1) {
      nearWithin(other.days[i].max, w1.days[i].max, 1e-9);
      nearWithin(other.days[i].min, w1.days[i].min, 1e-9);
      nearWithin(other.days[i].charged, w1.days[i].charged, 1e-9);
      nearWithin(other.days[i].drained, w1.days[i].drained, 1e-9);
      nearWithin(other.days[i].estimated_minutes, w1.days[i].estimated_minutes, 1e-9);
    }
  }

  // 3. 90 分钟 HRV 滑窗严格 >= 90m 边界淘汰与网格无关：
  //    在 13:40(30), 14:55(30), 15:00(120) 三点下，15:00..15:10 滑窗 3 点中位数 30 → s_eff=45 (inferred_stress 10m)，
  //    至 15:10:00 整点满足 15:10 - 13:40 === 90m 被弹出，剩 [30, 120] 中位数 75 → 翻转为 inferred_rest_recovery (10m)
  const dirWin = tmpDataDir();
  t.after(() => fs.rmSync(dirWin, { recursive: true, force: true }));
  for (let d = 0; d < 5; d += 1) mergeHealthData(dirWin, buildBaselineDay(d));
  mergeHealthData(dirWin, buildV2DayPayload(baseMs, 5, {
    nightHr: 54,
    rhr: 52,
    stillAmHr: 64,
    stillPmHr: 84,
    dayHrv: 60,
    heart_rate: [
      ...Array.from({ length: 36 }, (_, i) => ({ timestamp: new Date(d6(i * 10)).toISOString(), value: 54 })),
      ...Array.from({ length: 54 }, (_, i) => ({ timestamp: new Date(d6(360 + i * 10)).toISOString(), value: 64 })),
      ...([900, 910, 920].map((m) => ({ timestamp: new Date(d6(m)).toISOString(), value: 84 }))),
    ],
    stress: [
      ...Array.from({ length: 26 }, (_, i) => ({ timestamp: new Date(d6(360 + i * 20)).toISOString(), value: 35 })),
      { timestamp: new Date(d6(870)).toISOString(), value: 35 }, // 14:30 有效至 15:00
    ],
    hrv: [
      { timestamp: new Date(d6(30)).toISOString(), value: 80 },
      { timestamp: new Date(d6(120)).toISOString(), value: 80 },
      { timestamp: new Date(d6(210)).toISOString(), value: 80 },
      { timestamp: new Date(d6(300)).toISOString(), value: 80 },
      { timestamp: new Date(d6(820)).toISOString(), value: 30 },  // 13:40 → 90m 后于 15:10:00 弹出
      { timestamp: new Date(d6(895)).toISOString(), value: 30 },  // 14:55
      { timestamp: new Date(d6(900)).toISOString(), value: 120 }, // 15:00
    ],
  }));
  const winInputs = collectWalkInputs(dirWin);
  const [win1, win7, win60] = [1, 7, 60].map((curve_interval_minutes) => (
    walkBodyBattery(winInputs, { ...BB_PARAMS, curve_interval_minutes })
  ));
  nearWithin(win1.contributions.inferred_stress?.minutes, 10, 1e-9);
  nearWithin(win1.contributions.inferred_stress?.drained, 10 * BB_PARAMS.stress_drain_per_stress_point * 45, 1e-9);
  nearWithin(win1.contributions.inferred_rest_recovery?.minutes, 10, 1e-9);
  assert.ok(win1.contributions.inferred_rest_recovery.charged > 0);
  for (const other of [win7, win60]) {
    nearWithin(other.level, win1.level, 1e-9);
    nearWithin(other.contributions.inferred_stress.minutes, 10, 1e-9);
    nearWithin(other.contributions.inferred_rest_recovery.minutes, 10, 1e-9);
  }
});

test("BBv2 独立小睡温和回血精确封顶、二次小睡独立重置与纯清醒/awake_min 排除", (t) => {
  // 1. 构造 10 天正常基线 + 第 11 天低 HRV/高心率/高呼吸急性异常夜（确认 M_night < 0.4），
  //    再在当天下午安排一次 180 分钟独立小睡：验证按 0.5*c0 温和回血、不受 M_night 惩罚、
  //    净充电严格封顶在 nap_max_charge (+12)、不生成 sleep 事件，且 1m/15m/60m 网格无关。
  const baseMs = Date.parse("2026-09-01T00:00:00+08:00");
  const dirLongNap = tmpDataDir();
  t.after(() => fs.rmSync(dirLongNap, { recursive: true, force: true }));
  for (let d = 0; d < 10; d += 1) {
    mergeHealthData(dirLongNap, buildV2DayPayload(baseMs, d, {
      nightHrv: 80,
      nightHr: 54,
      avgBreath: 15.0,
      rhr: 52,
    }));
  }
  const day10Start = baseMs + 10 * 86400000;
  const d10 = (m) => day10Start + m * 60000;
  const acuteDay = buildV2DayPayload(baseMs, 10, {
    nightHrv: 22,
    nightHr: 84,
    avgBreath: 20.0,
    rhr: 66,
  });
  // 第 11 天白天保持佩戴心率与压力，13:00..16:00 安排 180 分钟独立小睡（超出 continuation_before_hour=12）
  const day10Hr = [...acuteDay.heart_rate];
  for (let m = 360; m <= 1020; m += 10) {
    day10Hr.push({ timestamp: new Date(d10(m)).toISOString(), value: 64 });
  }
  const day10Stress = [...acuteDay.stress];
  for (let m = 360; m <= 1020; m += 20) {
    day10Stress.push({ timestamp: new Date(d10(m)).toISOString(), value: 40 });
  }
  acuteDay.heart_rate = day10Hr;
  acuteDay.stress = day10Stress;
  acuteDay.sleep = [
    ...acuteDay.sleep,
    {
      session_start_time: new Date(d10(780)).toISOString(), // 13:00
      session_end_time: new Date(d10(960)).toISOString(),   // 16:00（180 分钟）
      duration_seconds: 180 * 60,
      stages: [
        { stage: "nap", start_time: new Date(d10(780)).toISOString(), end_time: new Date(d10(960)).toISOString(), duration_seconds: 180 * 60 },
      ],
    },
  ];
  mergeHealthData(dirLongNap, acuteDay);

  const nowDay10 = new Date(d10(1020)); // 17:00
  const bbLongNap = bodyBattery(dirLongNap, 1, nowDay10);
  assert.equal(bbLongNap.nightly_factors.length, 1);
  assert.ok(
    bbLongNap.nightly_factors[0].multiplier < 0.4,
    `急性异常夜综合乘子应显著压低，实际 ${bbLongNap.nightly_factors[0].multiplier}`,
  );
  assert.equal(bbLongNap.contributions.nap_recovery?.minutes, 180);
  assert.equal(bbLongNap.contributions.nap_recovery?.charged, BB_PARAMS.nap_max_charge, "180m 小睡净充电必须精确封顶在 +12");
  assert.equal(bbLongNap.contributions.nap_recovery?.drained, 0);
  // 仅主夜产生 1 条 sleep 事件，独立小睡绝不生成 sleep 事件
  const sleepEvents = bbLongNap.events.filter((e) => e.type === "sleep");
  assert.equal(sleepEvents.length, 1, "独立小睡不得生成 sleep 事件");
  assert.equal(sleepEvents[0].end, "9/11 06:00");

  // 汇总同库原始样本直调 walkBodyBattery，检验短小睡按 0.5*c0 无 M_night 惩罚、长小睡精确封顶 +12 且 1m/15m/60m 网格无关
  const collectNapInputs = (dir, count) => {
    const heartRate = [];
    const stress = [];
    const hrvMap = new Map();
    const sleeps = [];
    const restingByDate = new Map();
    const sleepStatsByDate = new Map();
    for (let d = 0; d < count; d += 1) {
      const date = formatLocalDate(new Date(baseMs + d * 86400000));
      const ex = extractBodyBatterySamples(readDay(dir, date));
      heartRate.push(...ex.heartRate);
      stress.push(...ex.stress);
      for (const pair of ex.hrv) hrvMap.set(pair[0], pair);
      sleeps.push(...ex.sleeps);
      if (ex.resting !== null) restingByDate.set(date, ex.resting);
      if (ex.sleepStats) sleepStatsByDate.set(date, ex.sleepStats);
    }
    const byTime = (a, b) => a[0] - b[0];
    heartRate.sort(byTime);
    stress.sort(byTime);
    const hrv = [...hrvMap.values()].sort(byTime);
    sleeps.sort((a, b) => a.start - b.start);
    return { heartRate, stress, hrv, sleeps, restingByDate, sleepStatsByDate };
  };

  const longInputs = collectNapInputs(dirLongNap, 11);
  const [g1, g15, g60] = [1, 15, 60].map((curve_interval_minutes) => (
    walkBodyBattery(longInputs, { ...BB_PARAMS, curve_interval_minutes })
  ));
  nearWithin(g1.contributions.nap_recovery.charged, BB_PARAMS.nap_max_charge, 1e-9);
  nearWithin(g1.contributions.nap_recovery.minutes, 180, 1e-9);
  for (const other of [g15, g60]) {
    nearWithin(other.level, g1.level, 1e-9);
    nearWithin(other.contributions.nap_recovery.charged, g1.contributions.nap_recovery.charged, 1e-9);
    nearWithin(other.contributions.nap_recovery.minutes, g1.contributions.nap_recovery.minutes, 1e-9);
    for (let i = 0; i < g1.days.length; i += 1) {
      nearWithin(other.days[i].max, g1.days[i].max, 1e-9);
      nearWithin(other.days[i].min, g1.days[i].min, 1e-9);
      nearWithin(other.days[i].charged, g1.days[i].charged, 1e-9);
      nearWithin(other.days[i].drained, g1.days[i].drained, 1e-9);
    }
  }

  // 短小睡（20m，不触达 +12 封顶）对照：精确按 c_nap = 0.5 * c0 积分，不受急性病夜 M_night < 0.4 影响
  const shortNapStart = d10(780);
  const shortNapEnd = d10(800);
  const preShortNapWalk = walkBodyBattery({
    ...longInputs,
    heartRate: longInputs.heartRate.filter(([ts]) => ts <= shortNapStart),
    stress: longInputs.stress.filter(([ts]) => ts <= shortNapStart),
    hrv: longInputs.hrv.filter(([ts]) => ts <= shortNapStart),
    sleeps: longInputs.sleeps.filter((s) => !s.nap),
  }, BB_PARAMS);
  const shortNapWalk = walkBodyBattery({
    ...longInputs,
    heartRate: longInputs.heartRate.filter(([ts]) => ts <= shortNapEnd),
    stress: longInputs.stress.filter(([ts]) => ts <= shortNapEnd),
    hrv: longInputs.hrv.filter(([ts]) => ts <= shortNapEnd),
    sleeps: [
      ...longInputs.sleeps.filter((s) => !s.nap),
      { start: shortNapStart, end: shortNapEnd, nap: true, continuationOf: null, wakingDate: "2026-09-11", stages: [[shortNapStart, shortNapEnd, "nap_min"]] },
    ],
  }, BB_PARAMS);
  const expectedShortNapLevel = chargeFor(
    [[20, BB_PARAMS.sleep_charge_per_minute * BB_PARAMS.nap_charge_multiplier]],
    preShortNapWalk.level,
    BB_PARAMS,
  );
  nearWithin(shortNapWalk.level, expectedShortNapLevel, 1e-9);
  nearWithin(shortNapWalk.contributions.nap_recovery.charged, expectedShortNapLevel - preShortNapWalk.level, 1e-9);
  // 若被病夜 M_night (< 0.4) 乘过，充电量会不足理论值一半；验证确实完全豁免
  const penalizedShortCharge = chargeFor(
    [[20, BB_PARAMS.sleep_charge_per_minute * BB_PARAMS.nap_charge_multiplier * g1.nightlyFactors.at(-1).multiplier]],
    preShortNapWalk.level,
    BB_PARAMS,
  ) - preShortNapWalk.level;
  assert.ok(shortNapWalk.contributions.nap_recovery.charged > penalizedShortCharge * 2);

  // 2. 同一天间隔后第二次独立小睡重置封顶独立计费（验证 currentNapStart 切换重置 napCharged）
  //    主夜 0..60m（+13.9），压力 30 稳态，两次 180m 小睡（120..300m 与 360..540m）各封顶 +12 → 合计 +24
  const twoNaps = walkBodyBattery(batteryInputs({
    heartRate: readings(0, 540, 10, 62),
    stress: readings(60, 540, 20, 30),
    sleeps: [
      { start: at(0), end: at(60), awake: [] },
      { start: at(120), end: at(300), nap: true, stages: [[at(120), at(300), "nap_min"]] },
      { start: at(360), end: at(540), nap: true, stages: [[at(360), at(540), "nap_min"]] },
    ],
  }), BB_PARAMS);
  nearWithin(twoNaps.contributions.nap_recovery.minutes, 360, 1e-9);
  nearWithin(twoNaps.contributions.nap_recovery.charged, BB_PARAMS.nap_max_charge * 2, 1e-9);
  assert.equal(twoNaps.events.filter((e) => e.type === "sleep").length, 1, "两次独立小睡均不得生成 sleep 事件");

  // 3. 纯清醒小睡会话（全部 stage 为 awake_min）与正常小睡内的 awake_min 阶段均不走 nap_recovery、不充电
  // 3a. 纯清醒会话 vs 无小睡会话逐位一致（通过 mergeHealthData 走完 normalizeSleepSession + classifySleepSessions 全链路）
  const writeAwakeNapDir = (mode) => {
    const dir = tmpDataDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dayStart = Date.parse("2026-09-02T00:00:00+08:00");
    const mAt = (m) => new Date(dayStart + m * 60000).toISOString();
    const sleeps = [{
      session_start_time: mAt(0),
      session_end_time: mAt(240),
      duration_seconds: 240 * 60,
      stages: [],
    }];
    if (mode === "awake_only") {
      sleeps.push({
        session_start_time: mAt(780),
        session_end_time: mAt(840),
        duration_seconds: 60 * 60,
        stages: [{ stage: "awake", start_time: mAt(780), end_time: mAt(840), duration_seconds: 60 * 60 }],
      });
    } else if (mode === "mixed_nap") {
      sleeps.push({
        session_start_time: mAt(780),
        session_end_time: mAt(840),
        duration_seconds: 60 * 60,
        stages: [
          { stage: "nap", start_time: mAt(780), end_time: mAt(800), duration_seconds: 20 * 60 },
          { stage: "awake", start_time: mAt(800), end_time: mAt(820), duration_seconds: 20 * 60 },
          { stage: "nap", start_time: mAt(820), end_time: mAt(840), duration_seconds: 20 * 60 },
        ],
      });
    }
    mergeHealthData(dir, {
      date: "2026-09-02",
      heart_rate: Array.from({ length: 91 }, (_, i) => ({ timestamp: mAt(i * 10), value: i < 24 ? 54 : 62 })),
      stress: Array.from({ length: 34 }, (_, i) => ({ timestamp: mAt(240 + i * 20), value: 45 })),
      resting_heart_rate: [{ timestamp: mAt(240), value: 50 }],
      sleep: sleeps,
    });
    return dir;
  };

  const dirNoNap = writeAwakeNapDir("none");
  const dirAwakeOnlyNap = writeAwakeNapDir("awake_only");
  const dirMixedNap = writeAwakeNapDir("mixed_nap");

  const exAwakeOnly = extractBodyBatterySamples(readDay(dirAwakeOnlyNap, "2026-09-02"));
  assert.equal(exAwakeOnly.sleeps.length, 2);
  assert.equal(exAwakeOnly.sleeps[1].nap, true, "classifySleepSessions 确实将纯清醒会话标为 nap:true");

  const walkFromSingleDir = (dir) => {
    const ex = extractBodyBatterySamples(readDay(dir, "2026-09-02"));
    return walkBodyBattery({
      heartRate: ex.heartRate,
      stress: ex.stress,
      sleeps: ex.sleeps,
      restingByDate: new Map([["2026-09-02", ex.resting]]),
    }, BB_PARAMS);
  };
  const wNoNap = walkFromSingleDir(dirNoNap);
  const wAwakeOnly = walkFromSingleDir(dirAwakeOnlyNap);
  assert.equal(wAwakeOnly.contributions.nap_recovery, undefined, "纯清醒小睡不得走 nap_recovery");
  nearWithin(wAwakeOnly.level, wNoNap.level, 1e-12);
  nearWithin(wAwakeOnly.contributions.stress.minutes, wNoNap.contributions.stress.minutes, 1e-12);
  nearWithin(wAwakeOnly.contributions.stress.drained, wNoNap.contributions.stress.drained, 1e-12);

  // 3b. 正常小睡内 20m nap + 20m awake_min + 20m nap：仅 40m 走 nap_recovery，中间 20m awake_min 走原生压力耗电
  const wMixed = walkFromSingleDir(dirMixedNap);
  nearWithin(wMixed.contributions.nap_recovery?.minutes, 40, 1e-9);
  nearWithin(wMixed.contributions.stress.minutes, wNoNap.contributions.stress.minutes - 40, 1e-9);
  // 独立验证整段 13:00..14:00 走势：先 20m 小睡充电 → 中间 20m awake_min 纯压力耗电（不充电）→ 再 20m 小睡充电，
  // 之后 14:00..15:00 60m 纯压力耗电，与手算完全一致
  const exMixed = extractBodyBatterySamples(readDay(dirMixedNap, "2026-09-02"));
  const preMixedNapEnd = Date.parse("2026-09-02T13:00:00+08:00");
  const wPreMixed = walkBodyBattery({
    heartRate: exMixed.heartRate.filter(([ts]) => ts <= preMixedNapEnd),
    stress: exMixed.stress.filter(([ts]) => ts <= preMixedNapEnd),
    sleeps: [exMixed.sleeps[0]],
    restingByDate: new Map([["2026-09-02", exMixed.resting]]),
  }, BB_PARAMS);
  const napRate = BB_PARAMS.sleep_charge_per_minute * BB_PARAMS.nap_charge_multiplier;
  const stress45Rate = BB_PARAMS.stress_drain_per_stress_point * 45;
  const afterFirstNap = chargeFor([[20, napRate]], wPreMixed.level, BB_PARAMS);
  const afterAwakeStage = drainFor([[20, stress45Rate]], afterFirstNap, BB_PARAMS);
  const afterSecondNap = chargeFor([[20, napRate]], afterAwakeStage, BB_PARAMS);
  const expectedMixedEnd = drainFor([[60, stress45Rate]], afterSecondNap, BB_PARAMS);
  nearWithin(wMixed.level, expectedMixedEnd, 1e-9);
  nearWithin(
    wMixed.contributions.nap_recovery.charged,
    (afterFirstNap - wPreMixed.level) + (afterSecondNap - afterAwakeStage),
    1e-9,
  );
  // 中间 20m awake_min 确实发生了压力耗电且未走充电
  assert.ok(afterAwakeStage < afterFirstNap);
});

test("BBv2 V1 旧 body-battery.json 安全兜底告警去重与旧 2 元组 lastStep / lastCal 回退", (t) => {
  // 1. 精简旧 V1 body-battery.json：缺失 V2 新增 30 键、含已废弃键 activity_drain_per_reserve: 1.2
  const legacyV1Config = {
    initial_level: 25,
    min_level: 5,
    max_level: 100,
    stress_threshold: 30,
    stress_transition_half_width: 5,
    sleep_charge_per_minute: 0.5,
    charge_saturation_target: 90,
    charge_saturation_floor: 0,
    deep_sleep_charge_multiplier: 1.2,
    light_sleep_charge_multiplier: 1.0,
    rem_sleep_charge_multiplier: 1.0,
    rest_charge_per_stress_point: 0.004,
    stress_drain_per_stress_point: 0.002,
    low_intensity_drain_per_minute: 0.06,
    activity_reserve_threshold: 0.3,
    activity_drain_per_reserve: 1.2,
    unworn_after_minutes: 15,
    unworn_min_minutes: 60,
    unworn_max_minutes: 300,
    workout_heart_rate_hold_seconds: 5,
    stress_hold_minutes: 30,
    high_stress_level: 60,
    high_stress_min_minutes: 20,
    curve_interval_minutes: 15,
  };
  const legacyRaw = JSON.stringify(legacyV1Config);
  const bodyBatteryJsonPath = path.join(__dirname, "body-battery.json");

  const assertNoNaNDeep = (value, trail = "root") => {
    if (typeof value === "number") {
      assert.ok(Number.isFinite(value), `${trail} 不得为 NaN/Infinity，实际 ${value}`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, idx) => assertNoNaNDeep(item, `${trail}[${idx}]`));
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) assertNoNaNDeep(v, `${trail}.${k}`);
    }
  };

  const makeTwoDayDir = () => {
    const dir = tmpDataDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const baseMs = Date.parse("2026-09-01T00:00:00+08:00");
    mergeHealthData(dir, buildV2DayPayload(baseMs, 0));
    mergeHealthData(dir, buildV2DayPayload(baseMs, 1));
    return dir;
  };
  const dirA = makeTwoDayDir();
  const dirB = makeTwoDayDir();
  const now = new Date("2026-09-02T22:00:00+08:00");

  const origReadFileSync = fs.readFileSync;
  const origWarn = console.warn;
  const warnings = [];
  fs.readFileSync = (filePath, ...args) => (
    path.resolve(String(filePath)) === path.resolve(bodyBatteryJsonPath)
      ? legacyRaw
      : origReadFileSync.call(fs, filePath, ...args)
  );
  console.warn = (...args) => warnings.push(args.map(String).join(" "));

  let firstRes;
  let secondRes;
  try {
    firstRes = bodyBattery(dirA, 2, now);
    secondRes = bodyBattery(dirB, 1, now); // 不同目录 + 不同 days，必然触发真实重算
  } finally {
    fs.readFileSync = origReadFileSync;
    console.warn = origWarn;
  }

  // ① 全程输出不产 NaN（覆盖 level、estimation、contributions、daily、curve、nightly_factors、balance_diagnostics）
  for (const res of [firstRes, secondRes]) {
    assert.ok(res && res.status !== "uncomputable");
    assert.equal(typeof res.level, "number");
    assertNoNaNDeep(res.level, "level");
    assertNoNaNDeep(res.estimation, "estimation");
    assertNoNaNDeep(res.contributions, "contributions");
    assertNoNaNDeep(res.daily, "daily");
    assertNoNaNDeep(res.curve, "curve");
    assertNoNaNDeep(res.nightly_factors, "nightly_factors");
    assertNoNaNDeep(res.balance_diagnostics, "balance_diagnostics");
    assert.ok(res.daily.length >= 1);
    assert.ok(res.curve.length >= 1);
    assert.ok(res.nightly_factors.length >= 1);
  }

  // ② console.warn 精准触发且包含废弃键与缺失 V2 键提示，且相同 V1 原文连续重算仅告警 1 次
  assert.equal(warnings.length, 1, `相同 V1 原文连续调用只应告警 1 次，实际 ${warnings.length}: ${warnings.join(" | ")}`);
  assert.match(warnings[0], /activity_drain_per_reserve/);
  assert.match(warnings[0], /drain_damping_knee/);
  assert.match(warnings[0], /V2/);

  // 2. 直调 walkBodyBattery：传入旧 2 元组 steps/activeCalories 及从 checkpoint 恢复旧 2 元组 lastStep/lastCal
  //    验证自动回退 300000 ms / 60000 ms 桶长并产出精确活动耗电、无 NaN。
  const afterSleep = chargeFor([[60, BB_PARAMS.sleep_charge_per_minute]], BB_PARAMS.initial_level, BB_PARAMS);

  // 2a. 直接传入 2 元组 steps: [[t, value]]（缺第 3 元素 → 回退 300000 ms = 5 分钟桶，600 步 → 120 步/分）
  const cadence = 120;
  const vo2 = 1.811 + 0.02014 * cadence + 7.427e-4 * cadence * cadence;
  const stepKcalPerMin = ((vo2 / 3.5) - 1) * (70 / 60);
  const stepDrainRate = stepKcalPerMin * BB_PARAMS.activity_kcal_drain_per_kcal;

  const walk2TupleSteps = walkBodyBattery({
    ...batteryInputs({
      heartRate: readings(0, 70, 1, 75),
      stress: [[at(60), 30]],
      steps: [[at(60), 600]], // 旧 2 元组，缺 bucketMs
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    weightKg: 70,
  }, BB_PARAMS);
  assertNoNaNDeep(walk2TupleSteps, "walk2TupleSteps");
  nearWithin(walk2TupleSteps.contributions.activity?.minutes, 5, 1e-9);
  nearWithin(
    walk2TupleSteps.contributions.activity?.drained,
    afterSleep - drainFor([[5, stepDrainRate]], afterSleep, BB_PARAMS),
    1e-9,
  );

  // 2b. 直接传入 2 元组 activeCalories: [[t, value]]（缺第 3 元素 → 回退 60000 ms = 1 分钟桶，5.0 kcal/min）
  const calDrainRate = 5.0 * BB_PARAMS.activity_kcal_drain_per_kcal;
  const walk2TupleCal = walkBodyBattery({
    ...batteryInputs({
      heartRate: readings(0, 70, 1, 75),
      stress: [[at(60), 30]],
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    activeCalories: [[at(60), 5.0], [at(61), 5.0], [at(62), 5.0]], // 旧 2 元组，缺 bucketMs
  }, BB_PARAMS);
  assertNoNaNDeep(walk2TupleCal, "walk2TupleCal");
  nearWithin(walk2TupleCal.contributions.activity?.minutes, 3, 1e-9);
  nearWithin(
    walk2TupleCal.contributions.activity?.drained,
    afterSleep - drainFor([[3, calDrainRate]], afterSleep, BB_PARAMS),
    1e-9,
  );

  // 2c. 从 checkpoint 恢复旧 2 元组 checkpoint.lastStep: [t, value] 与 checkpoint.lastCal: [t, value]
  //     checkpoint 位于 2026-09-02 00:00:00+08:00（at(60)）：
  //     - lastCal = [at(59.5), 4.0] → 缺第 3 元组回退 60000ms，跨午夜仍有 0.5 分钟有效（[60, 60.5) 走 kcal=4.0）
  //     - lastStep = [at(57), 600] → 缺第 3 元组回退 300000ms，跨午夜在 [60.5, 62) 仍有 1.5 分钟有效（走步频回退）
  const cpMs = at(60); // 2026-09-02T00:00:00+08:00
  const baseCheckpoint = {
    t: cpMs,
    date: "2026-09-02",
    level: 60,
    lastHr: [cpMs - 30000, 75],
    lastWorkoutHr: null,
    lastStress: [cpMs - 30000, 30],
    lastStep: [cpMs - 3 * 60000, 600],   // 旧 2 元组，有效期至 cpMs + 2m
    lastCal: [cpMs - 30000, 4.0],        // 旧 2 元组，有效期至 cpMs + 0.5m
    silentSince: null,
    intervalEstimated: false,
    estimation: { minutes: 0, charged: 0, drained: 0 },
    contributions: {},
    open: {},
    hist: { nights: [], days: [] },
    recordedNightDates: [],
    activeNightFactors: null,
    recentHrvs: [],
    activeRunMs: 0,
    activeHighIntensityMs: 0,
    activeHadHighIntensity: false,
    activeInWorkout: false,
    cooldownUntil: 0,
    currentNapStart: null,
    napCharged: 0,
    midnightCurvePoint: { t: cpMs, level: 60, estimated: false, interval_estimated: false },
  };
  const walkFromLegacyCp = walkBodyBattery({
    ...batteryInputs({
      heartRate: readings(60, 65, 1, 75),
      stress: [[at(60), 30]],
      sleeps: [{ start: at(0), end: at(55), awake: [] }],
    }),
    start: at(0),
    weightKg: 70,
    checkpoint: baseCheckpoint,
  }, BB_PARAMS);
  assertNoNaNDeep(walkFromLegacyCp, "walkFromLegacyCp");
  // 0.5m 卡路里 (4.0 * 0.05 = 0.20/min) + 1.5m 步频回退 (stepDrainRate) = 2.0m 活动耗电
  const expectedCpActivityDrain = 0.5 * (4.0 * BB_PARAMS.activity_kcal_drain_per_kcal) + 1.5 * stepDrainRate;
  nearWithin(walkFromLegacyCp.contributions.activity?.minutes, 2, 1e-9);
  nearWithin(walkFromLegacyCp.contributions.activity?.drained, expectedCpActivityDrain, 1e-9);
  assert.ok(walkFromLegacyCp.level < 60 && walkFromLegacyCp.level > 55);
});

test("BBv2 回归1：正式运动（inWorkout）内 5s 心率单次丢包不中断活动/不发 data_gap/保留疲劳与恢复债，离开后仍走 Path D", () => {
  // 1. 28 分钟 Zone 3（bpm=134, HRr=0.60）正式运动 [60, 88)，在第 14 分钟（索引 168）丢 1 个 5s 点，
  //    形成 10s 间隔（中间 5s 无有效心率），运动结束后 [88, 89) 为 1m 缺心率衔接间隙，[89, 140) 恢复常规心率。
  const workoutHr = [];
  for (let i = 0; i < 28 * 12; i += 1) {
    if (i === 14 * 12) continue; // 丢弃第 14 分钟整的 1 个 5s 点
    workoutHr.push([at(60) + i * 5000, 134]);
  }
  const dropWalk = walkBodyBattery({
    ...batteryInputs({
      heartRate: [
        ...readings(0, 45, 15, 54), // 睡眠段普通心率，ordinaryExpires = at(60)
        ...readings(89, 139, 5, 64), // 离开 workouts 1m 后恢复常规低心率
        [at(140), 64],
      ],
      workoutHeartRate: workoutHr,
      heartRateCoverage: [{ start: at(88), end: at(89), status: "missing" }],
      stress: [[at(55), 15]], // 原本有效至 at(85)，确保不会在运动内漏进 rest_recovery
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    workoutSpans: [{ start: at(60), end: at(88) }],
  }, { ...BB_PARAMS, initial_level: 95 });

  // 丢包 5s 仍在 activity 内，事件连续不断裂且不发 data_gap
  nearWithin(dropWalk.contributions.activity?.minutes, 28, 1e-9);
  const activityEvents = dropWalk.events.filter((e) => e.type === "activity");
  assert.equal(activityEvents.length, 1, "正式运动内单次 5s 心率丢包不得拆断 activity 事件");
  assert.equal(activityEvents[0].start, at(60));
  assert.equal(activityEvents[0].end, at(88));
  const dataGaps = dropWalk.events.filter((e) => e.type === "data_gap");
  const hrGaps = dataGaps.filter((e) => e.reason === "heart_rate_missing" || e.reason === "heart_rate_unavailable");
  assert.equal(dataGaps.filter((e) => e.start < at(88)).length, 0, "正式运动内丢包不得发出任何 data_gap");
  assert.equal(hrGaps.length, 1, "仅离开 workouts 后的 [88, 89) 缺心率触发 heart_rate_missing");
  assert.equal(hrGaps[0].reason, "heart_rate_missing");
  assert.equal(hrGaps[0].start, at(88));
  assert.equal(hrGaps[0].end, at(89));
  // 冷却结束后的 [133, 140) 为 stress_unavailable，验证旧压力已作废
  assert.ok(dataGaps.some((e) => e.reason === "stress_unavailable" && e.start === at(133) && e.end === at(140)));
  // 丢包 5s + 离场缺心率 1m + 冷却后 6m stress_unavailable 均诚实计入 estimation（确认包含那 5s 估算）
  nearWithin(dropWalk.estimation.minutes, (5 / 60) + 1 + (140 - 133), 1e-9);
  // 丢包前后累计 Zone 3 时长 = 28m - 5s >= 15m，离开 workouts 后走 Path D 触发 45m 恢复债，
  // 常规心率在 at(89) 恢复后走满余下 44m 冷却 [89, 133)
  nearWithin(dropWalk.contributions.heart_rate_missing?.minutes, 1, 1e-9);
  nearWithin(dropWalk.contributions.post_workout_recovery?.minutes, 44, 1e-9);

  // 2. 50 分钟正式运动在第 25 分钟丢 1 个 5s 点，验证 activeRunMs 未被清零、第 45 分钟仍准时切入 1.15x 疲劳倍率
  const longWorkoutHr = [];
  for (let i = 0; i < 50 * 12; i += 1) {
    if (i === 25 * 12) continue;
    longWorkoutHr.push([at(60) + i * 5000, 110]); // HRr = (110-50)/140 = 0.429 > 0.30
  }
  const longWithDrop = walkBodyBattery({
    ...batteryInputs({
      heartRate: [
        ...readings(0, 45, 15, 54),
        [at(110), 64],
      ],
      workoutHeartRate: longWorkoutHr,
      sleeps: [{ start: at(0), end: at(60), awake: [] }],
    }),
    workoutSpans: [{ start: at(60), end: at(110) }],
  }, { ...BB_PARAMS, initial_level: 95 });

  // 对照：若在第 25 分钟被清零重计，后 25 分钟都不会触发 45m 的 1.15x 疲劳倍率
  const hrr110 = (110 - 50) / (BB_PARAMS.max_heart_rate - 50);
  const baseRate = BB_PARAMS.activity_trimp_drain_scale * hrr110
    * BB_PARAMS.trimp_coefficient_a * Math.exp(BB_PARAMS.trimp_coefficient_b * hrr110);
  const lowRate = BB_PARAMS.low_intensity_drain_per_minute;
  const afterSleep = chargeFor([[60, BB_PARAMS.sleep_charge_per_minute]], 95, BB_PARAMS);
  const expectedWithFatigue = drainFor([
    [25, baseRate],
    [5 / 60, lowRate],
    [20 - 5 / 60, baseRate],
    [5, baseRate * 1.15],
  ], afterSleep, BB_PARAMS);
  nearWithin(longWithDrop.contributions.activity?.minutes, 50, 1e-9);
  nearWithin(longWithDrop.estimation.minutes, 5 / 60, 1e-9);
  nearWithin(longWithDrop.level, expectedWithFatigue, 1e-9);
});

test("BBv2 回归2：流式 bodyBattery() 跨文件边界（小睡后接次日主夜与首尾精确相接）网格无关且与扁平 walk 一致", (t) => {
  const buildCrossFileDir = ({ night2StartIso }) => {
    const dir = tmpDataDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const d1Start = Date.parse("2026-09-01T00:00:00+08:00");
    const d2Start = Date.parse("2026-09-02T00:00:00+08:00");
    const isoAt = (base, m) => new Date(base + m * 60000).toISOString();

    // 09-01：主夜 00:00–06:00（全史起点）+ 晚间小睡 22:30–23:05 + 全天 1m 心率
    mergeHealthData(dir, {
      date: "2026-09-01",
      heart_rate: Array.from({ length: 1440 }, (_, m) => ({
        timestamp: isoAt(d1Start, m),
        value: m < 360 ? 54 : 66,
      })),
      stress: Array.from({ length: 36 }, (_, i) => ({
        timestamp: isoAt(d1Start, 360 + i * 30),
        value: 35,
      })),
      resting_heart_rate: [{ timestamp: isoAt(d1Start, 360), value: 50 }],
      sleep: [
        {
          session_start_time: isoAt(d1Start, 0),
          session_end_time: isoAt(d1Start, 360),
          duration_seconds: 360 * 60,
          stages: [],
        },
        {
          session_start_time: "2026-09-01T22:30:00+08:00",
          session_end_time: "2026-09-01T23:05:00+08:00",
          duration_seconds: 35 * 60,
          stages: [{
            stage: "nap",
            start_time: "2026-09-01T22:30:00+08:00",
            end_time: "2026-09-01T23:05:00+08:00",
            duration_seconds: 35 * 60,
          }],
        },
      ],
    });

    // 09-02：跨午夜主夜 night2StartIso..07:00 + 09-02 全天 1m 心率
    const night2StartMs = Date.parse(night2StartIso);
    const night2EndMs = d2Start + 420 * 60000; // 07:00
    mergeHealthData(dir, {
      date: "2026-09-02",
      heart_rate: Array.from({ length: 601 }, (_, m) => ({
        timestamp: isoAt(d2Start, m),
        value: m < 420 ? 54 : 66,
      })),
      stress: Array.from({ length: 8 }, (_, i) => ({
        timestamp: isoAt(d2Start, 420 + i * 25),
        value: 35,
      })),
      resting_heart_rate: [{ timestamp: isoAt(d2Start, 420), value: 50 }],
      sleep: [{
        session_start_time: new Date(night2StartMs).toISOString(),
        session_end_time: new Date(night2EndMs).toISOString(),
        duration_seconds: Math.round((night2EndMs - night2StartMs) / 1000),
        stages: [],
      }],
    });
    return dir;
  };

  const collectFlat = (dir) => {
    const flat = {
      heartRate: [],
      workoutHeartRate: [],
      heartRateCoverage: [],
      stress: [],
      hrv: [],
      steps: [],
      activeCalories: [],
      workoutSpans: [],
      sleeps: [],
      restingByDate: new Map(),
      sleepStatsByDate: new Map(),
    };
    for (const date of ["2026-09-01", "2026-09-02"]) {
      const ex = extractBodyBatterySamples(readDay(dir, date));
      flat.heartRate.push(...ex.heartRate);
      flat.stress.push(...ex.stress);
      flat.sleeps.push(...ex.sleeps);
      if (ex.resting !== null) flat.restingByDate.set(date, ex.resting);
      if (ex.sleepStats) flat.sleepStatsByDate.set(date, ex.sleepStats);
    }
    flat.heartRate.sort((a, b) => a[0] - b[0]);
    flat.stress.sort((a, b) => a[0] - b[0]);
    flat.sleeps.sort((a, b) => a.start - b.start);
    return flat;
  };

  const runWithGrid = (dir, gridMin, now) => {
    const bbPath = path.join(__dirname, "body-battery.json");
    const origRead = fs.readFileSync;
    const mocked = JSON.stringify({ ...readJson("body-battery.json"), curve_interval_minutes: gridMin });
    const spy = mock.method(fs, "readFileSync", (file, ...rest) => (
      path.resolve(String(file)) === path.resolve(bbPath) ? mocked : origRead.call(fs, file, ...rest)
    ));
    try {
      return bodyBattery(dir, 2, now);
    } finally {
      spy.mock.restore();
    }
  };

  const now = new Date("2026-09-02T10:00:00+08:00");

  // 场景 A：09-01 22:30–23:05 小睡 + 09-02 23:10–07:00 跨午夜主夜，1m / 15m / 60m 网格完全一致且精确在 23:10 入睡
  const dirGap = buildCrossFileDir({ night2StartIso: "2026-09-01T23:10:00+08:00" });
  const [bb1, bb15, bb60] = [1, 15, 60].map((grid) => runWithGrid(dirGap, grid, now));
  const flatGap = walkBodyBattery(collectFlat(dirGap), BB_PARAMS);

  for (const res of [bb1, bb15, bb60]) {
    const sleepEvents = res.events.filter((e) => e.type === "sleep");
    assert.equal(sleepEvents.length, 2);
    assert.equal(sleepEvents[1].start, "9/1 23:10", "跨文件主夜必须精确在 23:10 入睡，绝不被 15m/60m 网格推迟");
    assert.equal(sleepEvents[1].end, "9/2 07:00");
    assert.equal(res.level, Math.round(flatGap.level));
    assert.deepStrictEqual(res.daily, bb1.daily);
    assert.deepStrictEqual(res.contributions, bb1.contributions);
    assert.deepStrictEqual(res.events, bb1.events);
    assert.deepStrictEqual(res.nightly_factors, bb1.nightly_factors);
  }
  // 09-01 360m 主夜 + 09-02 470m 主夜 = 830m
  assert.equal(bb15.contributions.sleep_recovery.minutes, 830);
  nearWithin(flatGap.contributions.sleep_recovery.minutes, 830, 1e-9);

  // 场景 B：09-01 22:30–23:05 小睡 + 09-02 23:05–07:00 跨午夜主夜（首尾精确相接，maxTs.sleeps === 23:05）
  const dirTouch = buildCrossFileDir({ night2StartIso: "2026-09-01T23:05:00+08:00" });
  const bbTouch = bodyBattery(dirTouch, 2, now);
  const flatTouch = walkBodyBattery(collectFlat(dirTouch), BB_PARAMS);
  const touchSleepEvents = bbTouch.events.filter((e) => e.type === "sleep");
  assert.equal(touchSleepEvents.length, 2);
  assert.equal(touchSleepEvents[1].start, "9/1 23:05", "首尾精确相接时不得丢失 23:05–00:00 的 55 分钟睡眠");
  assert.equal(touchSleepEvents[1].end, "9/2 07:00");
  // 09-01 360m 主夜 + 09-02 475m 主夜 = 835m
  assert.equal(bbTouch.contributions.sleep_recovery.minutes, 835);
  nearWithin(flatTouch.contributions.sleep_recovery.minutes, 835, 1e-9);
  assert.equal(bbTouch.level, Math.round(flatTouch.level));
  assert.equal(bbTouch.daily[0].charged, Math.round(flatTouch.days[0].charged));
  assert.equal(bbTouch.daily[1].charged, Math.round(flatTouch.days[1].charged));
});

test("BBv2 回归3：nightly_factors[].provisional 在无醒后观测的当夜为 true、醒后补传翻为 false，且与检查点续算一致", (t) => {
  const mirrorCopy = (src) => {
    const m = tmpDataDir();
    t.after(() => fs.rmSync(m, { recursive: true, force: true }));
    for (const name of fs.readdirSync(src)) fs.copyFileSync(path.join(src, name), path.join(m, name));
    return m;
  };

  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseMs = Date.parse("2026-09-01T00:00:00+08:00");
  // 先写 9 个完整历史夜（baseline_min_days = 10），验证未定稿的第 10 夜不会提前满足 night_hrv 基线门槛
  for (let d = 0; d < 9; d += 1) {
    mergeHealthData(dir, buildV2DayPayload(baseMs, d));
  }
  const d10Start = baseMs + 9 * 86400000; // 2026-09-10 00:00+08:00
  const sleepStartIso = new Date(d10Start - 60 * 60000).toISOString(); // 09-09 23:00
  const partialEndIso = new Date(d10Start + 60 * 60000).toISOString(); // 09-10 01:00

  // 凌晨 01:00：仅上传 23:00–01:00 部分睡眠，尚无醒后观测越过 01:00
  mergeHealthData(dir, {
    date: "2026-09-10",
    heart_rate: [
      { timestamp: new Date(d10Start + 10 * 60000).toISOString(), value: 54 },
      { timestamp: new Date(d10Start + 40 * 60000).toISOString(), value: 54 },
    ],
    hrv: [
      { timestamp: new Date(d10Start + 15 * 60000).toISOString(), value: 80 },
      { timestamp: new Date(d10Start + 35 * 60000).toISOString(), value: 80 },
      { timestamp: new Date(d10Start + 55 * 60000).toISOString(), value: 80 },
    ],
    resting_heart_rate: [{ timestamp: partialEndIso, value: 52 }],
    sleep: [{
      session_start_time: sleepStartIso,
      session_end_time: partialEndIso,
      duration_seconds: 120 * 60,
      stages: [{ stage: "light", start_time: sleepStartIso, end_time: partialEndIso, duration_seconds: 120 * 60 }],
    }],
  });

  const now0100 = new Date("2026-09-10T01:00:00+08:00");
  const at0100Days2 = bodyBattery(dir, 2, now0100); // 同时建立 09-10 00:00 午夜检查点
  const nf09 = at0100Days2.nightly_factors.find((n) => n.date === "2026-09-09");
  const nf10Provisional = at0100Days2.nightly_factors.find((n) => n.date === "2026-09-10");
  assert.equal(nf09.provisional, false, "已有后续观测的历史夜应为 provisional: false");
  assert.equal(nf10Provisional.provisional, true, "凌晨 01:00 止步于睡眠终点时应标记 provisional: true");
  assert.equal(at0100Days2.balance_diagnostics.baselines_ready.night_hrv, false, "未定稿的临时夜不得提前推入 hist.nights");

  // 跨午夜检查点续算（days=1）与镜像冷算逐字段一致（均保持 provisional: true）
  const at0100Days1 = bodyBattery(dir, 1, now0100);
  const at0100Cold = bodyBattery(mirrorCopy(dir), 1, now0100);
  assert.deepStrictEqual(at0100Days1, at0100Cold);
  assert.equal(at0100Days1.nightly_factors[0].provisional, true);

  // 早晨 07:30 补传完整睡眠与醒后心率，provisional 翻转为 false，且第 10 夜定稿入窗使 night_hrv 基线就绪
  const fullEndIso = new Date(d10Start + 390 * 60000).toISOString(); // 06:30
  mergeHealthData(dir, {
    date: "2026-09-10",
    heart_rate: [
      { timestamp: new Date(d10Start + 400 * 60000).toISOString(), value: 65 },
      { timestamp: new Date(d10Start + 450 * 60000).toISOString(), value: 66 },
    ],
    stress: [{ timestamp: new Date(d10Start + 410 * 60000).toISOString(), value: 32 }],
    sleep: [{
      session_start_time: sleepStartIso,
      session_end_time: fullEndIso,
      duration_seconds: 450 * 60,
      stages: [{ stage: "light", start_time: sleepStartIso, end_time: fullEndIso, duration_seconds: 450 * 60 }],
    }],
  });

  const now0730 = new Date("2026-09-10T07:30:00+08:00");
  const at0730Days1 = bodyBattery(dir, 1, now0730);
  const at0730Cold = bodyBattery(mirrorCopy(dir), 1, now0730);
  assert.deepStrictEqual(at0730Days1, at0730Cold);
  assert.equal(at0730Days1.nightly_factors[0].provisional, false, "醒后补传并出现醒后观测后应翻转为 provisional: false");
  assert.equal(at0730Days1.balance_diagnostics.baselines_ready.night_hrv, true, "第 10 夜定稿入窗后 night_hrv 基线应就绪");
});

test("BBv2 回归4：同醒来日主夜结束后，下午带分期午睡不再误借早上主夜的 sleep_stats", (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseMs = Date.parse("2026-09-01T00:00:00+08:00");
  // 前 12 天稳定基线：nightHrv=80, nightHr=54, avgBreath=15.0, rhr=52
  for (let d = 0; d < 12; d += 1) {
    mergeHealthData(dir, buildV2DayPayload(baseMs, d, {
      nightHrv: 80,
      nightHr: 54,
      avgBreath: 15.0,
      rhr: 52,
    }));
  }

  // 第 13 天（2026-09-13）：早上主夜为病期睡眠（sleep_stats 带极端低 HRV=25、高心率=84、高呼吸=20），
  // 下午 13:30–14:45 安排 75m 带深/浅分期的独立白天午睡（nap:false, continuationOf:null），自身心率/HRV 完全正常。
  const d13Start = baseMs + 12 * 86400000;
  const isoAt = (m) => new Date(d13Start + m * 60000).toISOString();
  const mainStart = isoAt(-60);   // 09-12 23:00
  const mainEnd = isoAt(360);     // 09-13 06:00
  const napStart = isoAt(810);    // 09-13 13:30
  const napDeepEnd = isoAt(840);  // 09-13 14:00
  const napEnd = isoAt(885);      // 09-13 14:45

  mergeHealthData(dir, {
    date: "2026-09-13",
    heart_rate: [
      // 早上主夜与醒后心率
      ...Array.from({ length: 42 }, (_, i) => ({ timestamp: isoAt(-60 + i * 10), value: 84 })),
      ...Array.from({ length: 45 }, (_, i) => ({ timestamp: isoAt(360 + i * 10), value: 66 })),
      // 下午带分期午睡期间心率完全正常（54 bpm）
      ...Array.from({ length: 8 }, (_, i) => ({ timestamp: isoAt(810 + i * 10), value: 54 })),
      // 午睡后醒来心率
      ...Array.from({ length: 12 }, (_, i) => ({ timestamp: isoAt(890 + i * 10), value: 66 })),
    ],
    hrv: [
      // 主夜低 HRV
      { timestamp: isoAt(60), value: 25 },
      { timestamp: isoAt(180), value: 25 },
      { timestamp: isoAt(300), value: 25 },
      // 下午午睡自身 HRV 完全正常（80 ms）
      { timestamp: isoAt(820), value: 80 },
      { timestamp: isoAt(845), value: 80 },
      { timestamp: isoAt(870), value: 80 },
    ],
    stress: [
      ...Array.from({ length: 24 }, (_, i) => ({ timestamp: isoAt(360 + i * 20), value: 45 })),
      ...Array.from({ length: 6 }, (_, i) => ({ timestamp: isoAt(890 + i * 20), value: 45 })),
    ],
    resting_heart_rate: [{ timestamp: mainEnd, value: 52 }],
    sleep: [
      {
        session_start_time: mainStart,
        session_end_time: mainEnd,
        duration_seconds: 420 * 60,
        stages: [{ stage: "light", start_time: mainStart, end_time: mainEnd, duration_seconds: 420 * 60 }],
      },
      {
        session_start_time: napStart,
        session_end_time: napEnd,
        duration_seconds: 75 * 60,
        stages: [
          { stage: "deep", start_time: napStart, end_time: napDeepEnd, duration_seconds: 30 * 60 },
          { stage: "light", start_time: napDeepEnd, end_time: napEnd, duration_seconds: 45 * 60 },
        ],
      },
    ],
    sleep_stats: [{
      timestamp: mainEnd,
      fall_asleep_time: mainStart,
      wakeup_time: mainEnd,
      avg_hrv: 25,
      avg_heart_rate: 84,
      avg_breath_rate: 20,
    }],
  });

  const bb = bodyBattery(dir, 1, new Date("2026-09-13T18:00:00+08:00"));
  assert.equal(bb.nightly_factors.length, 1, "下午带分期午睡不得新增或覆盖早上主夜 nightly_factors");
  assert.ok(bb.nightly_factors[0].multiplier < 0.4, `早上病期主夜乘子应显著压低，实际 ${bb.nightly_factors[0].multiplier}`);

  const sleepEvents = bb.events.filter((e) => e.type === "sleep");
  assert.equal(sleepEvents.length, 2, "早上主夜与下午带分期午睡各自独立成段");
  const afternoonNapEv = sleepEvents[1];
  assert.equal(afternoonNapEv.start, "9/13 13:30");
  assert.equal(afternoonNapEv.end, "9/13 14:45");

  // 午睡前电量约在 20–40 区间：若未借用早上病期 sleep_stats（m_hrv=1, m_hr=1, m_breath=1），75m 含 30m 深睡可充约 +20 以上；
  // 若错误借用了早上病期 sleep_stats（m_night ≈ 0.27），充电量会被压到不足 8。
  // 用不含早上 sleep_stats 呼吸/心率惩罚的精确预期对照（仅修改 sleep_stats 不存在而保留相同主夜 HRV/HR 样本，验证不污染呼吸率与心率）：
  const dirCleanStats = tmpDataDir();
  t.after(() => fs.rmSync(dirCleanStats, { recursive: true, force: true }));
  for (const name of fs.readdirSync(dir)) fs.copyFileSync(path.join(dir, name), path.join(dirCleanStats, name));
  const rec13 = readDay(dirCleanStats, "2026-09-13");
  delete rec13.sleep_stats;
  fs.writeFileSync(path.join(dirCleanStats, "2026-09-13.json"), JSON.stringify(rec13));
  const bbNoStats = bodyBattery(dirCleanStats, 1, new Date("2026-09-13T18:00:00+08:00"));
  const afternoonNapClean = bbNoStats.events.filter((e) => e.type === "sleep")[1];

  // 因为早上主夜在 bb 中比 bbNoStats 少了 avg_breath_rate=20 的惩罚（电量起点更低所以阻尼略轻、充电反而略高），
  // 两者下午午睡充电都在 +18 以上，绝不会被早上病期 sleep_stats 压到个位数。
  assert.ok(afternoonNapEv.change > 15, `下午带分期午睡不应受早上病期 sleep_stats 污染，实际充电 +${afternoonNapEv.change}`);
  assert.ok(afternoonNapClean.change > 15);
  assert.ok(
    afternoonNapEv.change >= afternoonNapClean.change - 0.5,
    `下午午睡充电（+${afternoonNapEv.change}）不应被早上 sleep_stats 拉低至低于无 sleep_stats 对照（+${afternoonNapClean.change}）`,
  );
});

test("BBv2 回归5：normalizeBodyBatteryParams 防护非法 curve_interval_minutes / 布尔字符串，且 mergeHealthData 忽略 null 载荷", (t) => {
  // 1. curve_interval_minutes 必须为 >= 1 的安全正整数
  for (const bad of [0, -5, 0.5, 1e-12, NaN, Infinity, "abc", 1e15]) {
    const normalized = normalizeBodyBatteryParams({ curve_interval_minutes: bad });
    assert.equal(normalized.curve_interval_minutes, 15, `非法 curve_interval_minutes=${String(bad)} 应回退默认值 15`);
  }
  assert.equal(normalizeBodyBatteryParams({ curve_interval_minutes: 15.9 }).curve_interval_minutes, 15);
  assert.equal(normalizeBodyBatteryParams({ curve_interval_minutes: 1 }).curve_interval_minutes, 1);
  assert.equal(normalizeBodyBatteryParams({ curve_interval_minutes: 60 }).curve_interval_minutes, 60);

  // 2. 布尔参数正确解析字符串与数字，不把 "false" / "0" 误判为 true
  for (const falsy of [false, "false", "FALSE", " false ", "0", 0]) {
    const normalized = normalizeBodyBatteryParams({ adaptive_stress_threshold: falsy });
    assert.equal(normalized.adaptive_stress_threshold, false, `adaptive_stress_threshold=${JSON.stringify(falsy)} 应解析为 false`);
  }
  for (const truthy of [true, "true", "TRUE", " 1 ", 1]) {
    const normalized = normalizeBodyBatteryParams({ adaptive_stress_threshold: truthy });
    assert.equal(normalized.adaptive_stress_threshold, true, `adaptive_stress_threshold=${JSON.stringify(truthy)} 应解析为 true`);
  }
  for (const fallback of [undefined, null, "", "maybe", 2, {}]) {
    const normalized = normalizeBodyBatteryParams({ adaptive_stress_threshold: fallback });
    assert.equal(normalized.adaptive_stress_threshold, true, `非法布尔值 ${JSON.stringify(fallback)} 应回退默认值 true`);
  }

  // 3. mergeHealthData 收到显式 null 的 active_calories / distance / total_calories 不覆写清零已有记录
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const date = "2026-09-06";
  mergeHealthData(dir, {
    date,
    active_calories_bucket_seconds: 60,
    active_calories: [
      { timestamp: `${date}T08:00:00+08:00`, value: 6.5 },
      { timestamp: `${date}T08:01:00+08:00`, value: 5.5 },
    ],
    distance: { total: 4200 },
    total_calories: { total: 1950 },
  });
  const before = readDay(dir, date);
  assert.equal(before.active_calories.total, 12);
  assert.equal(before.active_calories.samples.length, 2);
  assert.equal(before.distance.total, 4200);
  assert.equal(before.total_calories.total, 1950);

  mergeHealthData(dir, {
    date,
    active_calories: null,
    distance: null,
    total_calories: null,
  });
  const after = readDay(dir, date);
  assert.deepStrictEqual(after.active_calories, before.active_calories, "active_calories: null 不得清空已有分时记录");
  assert.deepStrictEqual(after.distance, before.distance, "distance: null 不得清零已有记录");
  assert.deepStrictEqual(after.total_calories, before.total_calories, "total_calories: null 不得清零已有记录");
});

test("live sleep ingest tracks phone-received state, dedups/rejects stale events, and isolates wait_for_wake", async (t) => {
  const dir = tmpDataDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ingestToken = "ingest-token-1234567890";
  const device = { address: "64:79:24:85:8A:9A", name: "HUAWEI Band 11-A9A", type: "HUAWEIBAND11" };

  // 1. 旧客户端只上传历史睡眠时，health_get_status 保持 live_sleep: null。
  mergeHealthData(dir, {
    date: "2026-12-23",
    sleep: [{
      session_start_time: "2026-12-22T23:30:00+08:00",
      session_end_time: "2026-12-23T07:10:00+08:00",
      duration_seconds: 460 * 60,
      stages: [
        { start_time: "2026-12-22T23:30:00+08:00", end_time: "2026-12-23T07:10:00+08:00", stage: "light", duration_seconds: 460 * 60 },
      ],
    }],
  });
  assert.equal(readHealthToolResult(dir, { data_type: "current_status" }).live_sleep, null);

  // 2. 通过 HTTP POST /live-sleep 验收鉴权、基线、03:10 清醒、重复到达、03:19 入睡、旧事件迟到、清晨起床与午睡结束。
  const app = createApp({ dataDir: dir, ingestToken });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  const postLiveSleep = (body, auth = `Bearer ${ingestToken}`) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: "/live-sleep",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
        ...(auth ? { authorization: auth } : {}),
      },
    }, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on("error", reject);
    req.end(payload);
  });

  // 未鉴权拒绝
  assert.equal((await postLiveSleep({ state: "asleep", received_at: "2026-12-24T00:05:00+08:00", transition: false }, null)).status, 401);

  // 首次连接基线（transition: false）
  const baseline = await postLiveSleep({
    state: "asleep",
    received_at: "2026-12-24T00:05:00+08:00",
    transition: false,
    source: "poll",
    device,
  });
  assert.equal(baseline.status, 200);
  assert.equal(baseline.body.accepted, true);
  assert.equal(baseline.body.live_sleep.transition, false);
  assert.equal(baseline.body.live_sleep.last_transition_at, null);

  // 03:10 收到清醒（真实转换）
  const wake0310 = await postLiveSleep({
    state: "awake",
    received_at: "2026-12-24T03:10:00+08:00",
    transition: true,
    previous_state: "asleep",
    source: "push",
    device,
  });
  assert.equal(wake0310.body.accepted, true);
  assert.equal(wake0310.body.live_sleep.state, "awake");
  assert.equal(wake0310.body.live_sleep.last_transition_at, "2026-12-23T19:10:00.000Z");

  // 相同事件重复到达 / 断网重发 -> 幂等忽略
  const dup0310 = await postLiveSleep({
    state: "awake",
    received_at: "2026-12-24T03:10:00+08:00",
    transition: true,
    previous_state: "asleep",
    source: "push",
    device,
  });
  assert.equal(dup0310.body.accepted, false);
  assert.equal(dup0310.body.reason, "duplicate");

  // 实时清醒绝不触发 health_wait_for_wake（历史分期未到）
  const wakeBeforeStages = await waitForWakeEvents(dir, { since: 0, timeoutSeconds: 0 });
  assert.deepEqual(wakeBeforeStages.events, []);

  // 03:19 收到重新入睡
  const sleep0319 = await postLiveSleep({
    state: "asleep",
    received_at: "2026-12-24T03:19:00+08:00",
    transition: true,
    previous_state: "awake",
    source: "push",
    device,
  });
  assert.equal(sleep0319.body.accepted, true);
  assert.equal(sleep0319.body.live_sleep.state, "asleep");

  // 较旧事件 03:10 迟到 -> 拦截不倒退
  const stale0310 = await postLiveSleep({
    state: "awake",
    received_at: "2026-12-24T03:10:00+08:00",
    transition: true,
    previous_state: "asleep",
    source: "poll",
    device,
  });
  assert.equal(stale0310.body.accepted, false);
  assert.equal(stale0310.body.reason, "stale");
  assert.equal(readLiveSleepState(dir).state, "asleep");

  // 非字符串 received_at 被拒
  assert.equal((await postLiveSleep({ state: "asleep", received_at: 1766505900000, transition: false })).status, 400);

  // 清晨 07:30 最终起床 & 午睡 13:10 入睡 / 13:45 结束 -> 只更新 live_sleep，不触发夜醒事件
  await postLiveSleep({
    state: "awake",
    received_at: "2026-12-24T07:30:00+08:00",
    transition: true,
    previous_state: "asleep",
    source: "push",
    device,
  });
  await postLiveSleep({
    state: "asleep",
    received_at: "2026-12-24T13:10:00+08:00",
    transition: true,
    previous_state: "awake",
    source: "push",
    device,
  });
  await postLiveSleep({
    state: "awake",
    received_at: "2026-12-24T13:45:00+08:00",
    transition: true,
    previous_state: "asleep",
    source: "push",
    device,
  });
  assert.deepEqual((await waitForWakeEvents(dir, { since: 0, timeoutSeconds: 0 })).events, []);

  // 3. MCP health_get_status 与 health://status/latest 返回最新 live_sleep 且标明手机接收时间语义
  const mcpServer = createHealthMcpServer(dir);
  const client = new Client({ name: "live-sleep-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await Promise.allSettled([client.close(), mcpServer.close()]);
  });

  const statusTool = JSON.parse((await client.callTool({ name: "health_get_status", arguments: {} })).content[0].text);
  const statusResource = JSON.parse((await client.readResource({ uri: "health://status/latest" })).contents[0].text);
  assert.deepEqual(statusResource, statusTool);
  assert.equal(statusTool.live_sleep.state, "awake");
  assert.equal(statusTool.live_sleep.received_at, "2026-12-24T05:45:00.000Z");
  assert.equal(statusTool.live_sleep.received_local, "12/24 13:45");
  assert.equal(statusTool.live_sleep.last_transition_at, "2026-12-24T05:45:00.000Z");
  assert.equal(statusTool.live_sleep.last_transition_local, "12/24 13:45");
  assert.equal(statusTool.live_sleep.timestamp_semantics, "phone_received_at");
  assert.equal(statusTool.live_sleep.device.address, device.address);

  // 4. 历史分期到达后，health_wait_for_wake 仍按历史分期阈值准确判定夜醒（不混用实时事件，清晨起床和午睡均不触发）
  mergeHealthData(dir, {
    date: "2026-12-24",
    sleep: [
      {
        session_start_time: "2026-12-23T23:30:00+08:00",
        session_end_time: "2026-12-24T07:30:00+08:00",
        duration_seconds: 465 * 60,
        stages: [
          { start_time: "2026-12-23T23:30:00+08:00", end_time: "2026-12-24T03:10:00+08:00", stage: "deep", duration_seconds: 220 * 60 },
          { start_time: "2026-12-24T03:10:00+08:00", end_time: "2026-12-24T03:19:00+08:00", stage: "awake", duration_seconds: 9 * 60 },
          { start_time: "2026-12-24T03:19:00+08:00", end_time: "2026-12-24T07:24:00+08:00", stage: "light", duration_seconds: 245 * 60 },
          { start_time: "2026-12-24T07:24:00+08:00", end_time: "2026-12-24T07:30:00+08:00", stage: "awake", duration_seconds: 6 * 60 },
        ],
      },
      {
        session_start_time: "2026-12-24T13:10:00+08:00",
        session_end_time: "2026-12-24T13:45:00+08:00",
        duration_seconds: 35 * 60,
        stages: [
          { start_time: "2026-12-24T13:10:00+08:00", end_time: "2026-12-24T13:45:00+08:00", stage: "nap", duration_seconds: 35 * 60 },
        ],
      },
    ],
    sleep_stats: [{
      timestamp: "2026-12-24T07:30:00+08:00",
      fall_asleep_time: "2026-12-23T23:30:00+08:00",
      wakeup_time: "2026-12-24T07:30:00+08:00",
      sleep_score: 84,
      deep_part: 78,
    }],
  });
  const wakeAfterStages = await waitForWakeEvents(dir, { since: 0, timeoutSeconds: 0 });
  assert.equal(wakeAfterStages.events.length, 1);
  assert.equal(wakeAfterStages.events[0].awake_minutes, 9);
  assert.equal(wakeAfterStages.events[0].start, "2026-12-23T19:10:00.000Z");
  assert.equal(wakeAfterStages.events[0].end, "2026-12-23T19:19:00.000Z");

  // sleep 与 sleep_stats 原有口径完全保留，不受 live-sleep 干扰（含 12-24 午睡、12-24 主夜与 12-23 主夜）
  const sleepTool = JSON.parse((await client.callTool({ name: "health_get_sleep", arguments: { days: 2, detail: "summary" } })).content[0].text);
  assert.equal(sleepTool.recent_sleep_list.length, 3);
  assert.equal(sleepTool.recent_sleep_list[0].type, "nap");
  assert.equal(sleepTool.recent_sleep_list[1].type, "sleep");
  assert.equal(sleepTool.recent_sleep_list[1].awake_minutes, 15);
  assert.equal(sleepTool.recent_sleep_stats_list[0].sleep_score, 84);
});
