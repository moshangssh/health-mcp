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

const { bodyBattery, createApp, createHealthMcpServer, cycleContextForDate, dailySummary, formatLocalDate, mergeHealthData, normalizeSleepSession, extractBodyBatterySamples, parseCliArgs, readDailyToolResult, readHealthRecords, readHealthToolResult, readProfile, storeCycleConfig, trainingLoad, waitForWakeEvents, walkBodyBattery } = require("./health-server");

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
// 最大心率搬到了身体电量和训练负荷共用的 heart-rate.json，walkBodyBattery 收到的仍是合并后的参数。
const BB_PARAMS = { ...readJson("body-battery.json"), ...readJson("heart-rate.json") };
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
const calmSleep = (stages, cautious = false) => walkBodyBattery(batteryInputs({
  heartRate: readings(0, 60, 1, 50), stress: readings(0, 60, 10, 25),
  sleeps: [cautious ? { start: at(0), end: at(60), awake: [] } : { start: at(0), end: at(60), stages }],
}), BB_PARAMS);

test("深睡按倍率加速充电，浅睡与没有阶段信息的夜晚仍是基准速率", () => {
  const deep = stageRate(BB_PARAMS.deep_sleep_charge_multiplier); const light = stageRate(BB_PARAMS.light_sleep_charge_multiplier);
  const half = calmSleep([[at(0), at(30), "deep_min"], [at(30), at(60), "light_min"]]);
  near(half.level, chargeFor([...minuteSegments(30, deep), ...minuteSegments(30, light)]));
  assert.ok(half.level > chargeFor(minuteSegments(60, light)), "同样是半小时深睡，比整段浅睡充得多");
  // 手环不分阶段的会话没有阶段可读，整段按浅睡倍率，数值与只有 awake 区间时一致。
  near(calmSleep(null, true).level, chargeFor(minuteSegments(60, light)));
});

test("REM 倍率单独可调，默认为 1 与浅睡同速", () => {
  const rem = calmSleep([[at(0), at(60), "rem_min"]]);
  near(rem.level, calmSleep([[at(0), at(60), "light_min"]]).level);
  const noCharge = walkBodyBattery(batteryInputs({
    heartRate: readings(0, 60, 1, 50), stress: readings(0, 60, 10, 25),
    sleeps: [{ start: at(0), end: at(60), stages: [[at(0), at(60), "rem_min"]] }],
  }), { ...BB_PARAMS, rem_sleep_charge_multiplier: 0 });
  near(noCharge.level, BB_PARAMS.initial_level);
});

test("阶段边界不落在整分钟时也切开积分", () => {
  const deep = stageRate(BB_PARAMS.deep_sleep_charge_multiplier); const light = stageRate(BB_PARAMS.light_sleep_charge_multiplier);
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
  const deep = stageRate(BB_PARAMS.deep_sleep_charge_multiplier); const light = stageRate(BB_PARAMS.light_sleep_charge_multiplier);
  // 充/耗电按 0.1 取整后给出，避开整段电量在 .5 上取整的边界。
  const charged = readDailyToolResult(dir, { days: 1, include: ["body_battery"] }).body_battery.contributions.sleep_recovery.charged;
  nearRounded1(charged, chargeFor([...minuteSegments(60, deep), ...minuteSegments(180, light)]) - BB_PARAMS.initial_level);
  assert.ok(charged > chargeFor(minuteSegments(240, light)) - BB_PARAMS.initial_level, "深睡那一小时比浅睡充得更多");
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
  // 归零点跟着 target 走：把目标抬到 95，原本停住的 92 又重新有充电项。
  assert.ok(night(target + 2, { ...BB_PARAMS, charge_saturation_target: 95 }) > target + 2, "目标抬高后同一电量重新开始充");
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
  const score = BB_PARAMS.stress_threshold - BB_PARAMS.stress_transition_half_width * 0.7;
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

test("小睡那段与不在任何会话中逐位一致，按夜睡算则更高", () => {
  // 三份输入只差 30..60 这一段怎么算：标了小睡、完全没有会话、同长度的夜睡。
  const walks = (second) => walkBodyBattery(batteryInputs({
    heartRate: readings(0, 90, 1, 50), stress: readings(0, 90, 10, 25),
    sleeps: [{ start: at(0), end: at(30), stages: [[at(0), at(30), "deep_min"]] }, ...(second ? [second] : [])],
  }), BB_PARAMS);
  const asNap = walks({ start: at(30), end: at(60), nap: true, stages: [[at(30), at(60), "nap_min"]] });
  const noSession = walks(null);
  const asNight = walks({ start: at(30), end: at(60), stages: [[at(30), at(60), "light_min"]] });
  near(asNap.level, noSession.level);
  assert.deepEqual(asNap.contributions, noSession.contributions);
  near(asNap.contributions.sleep_recovery.minutes, 30);
  assert.equal(asNap.events.filter((event) => event.type === "sleep").length, 1);
  assert.ok(asNight.level - asNap.level > 0.1, "同一段会话按夜睡算要按睡眠速率充，比按小睡算高得多");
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

test("小睡不按睡眠速率充电，也不产生睡眠事件", (t) => {
  freezeClock(t);
  const start = Date.parse("2026-09-06T00:00:00+08:00");
  const timestamp = (m) => new Date(start + m * 60000).toISOString();
  const nap = { session_start_time: timestamp(600), session_end_time: timestamp(660), duration_seconds: 3600, stages: [{ stage: "nap", start_time: timestamp(600), end_time: timestamp(660), duration_seconds: 3600 }] };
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
  mergeHealthData(withNapDir, snapshot([night, nap]));
  mergeHealthData(withoutNapDir, snapshot([night]));
  const query = { days: 1, include: ["body_battery"] };
  const withNap = readDailyToolResult(withNapDir, query).body_battery;
  const withoutNap = readDailyToolResult(withoutNapDir, query).body_battery;
  near(withNap.level, withoutNap.level);
  assert.deepEqual(withNap.contributions, withoutNap.contributions);
  assert.deepEqual(withNap.events, withoutNap.events);
  assert.equal(withNap.events.filter((event) => event.type === "sleep").length, 1, "只有那一夜产生睡眠事件");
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
  near(gap.change, -125 * BB_PARAMS.low_intensity_drain_per_minute);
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
  near(gap.change, -(460 - 375) * BB_PARAMS.low_intensity_drain_per_minute);
  assert.ok((walk.contributions.sync_gap?.minutes ?? 0) > 0, "断联缺测单列一项贡献");
  assert.equal(walk.curve.at(-1).estimated, true);
});

test("a heart rate reserve above the threshold drains as activity", () => {
  const walk = walkBodyBattery(batteryInputs({ heartRate: readings(0, 30, 1, 140), sleeps: [{ start: at(0), end: at(1), awake: [] }] }), BB_PARAMS);
  assert.ok(walk.events.find((event) => event.type === "activity").change < -10);
});

test("the battery stays within its bounds", () => {
  // 一段长到 16 小时的睡眠向 charge_saturation_target 渐近：充电项在目标处归零，所以再长也顶不到
  // 上限。渐近时间常数为 (charge_saturation_target - min_level) / sleep_charge_per_minute。
  const long = walkBodyBattery(batteryInputs({ heartRate: readings(0, 960, 1, 50), stress: readings(0, 960, 10, 15), sleeps: [{ start: at(0), end: at(960), awake: [] }] }), BB_PARAMS);
  assert.ok(long.level < BB_PARAMS.max_level, "阻尼之后不再顶到上限");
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

test("睡眠中的活动耗电不依赖压力，心率增加后不能少耗电", () => {
  for (const pressure of [null, 18, 70]) {
    const levels = [91, 92, 93, 100, 140].map((bpm) => walkBodyBattery(batteryInputs({
      heartRate: readings(0, 10, 1, bpm),
      stress: pressure === null ? [] : readings(0, 10, 1, pressure),
      sleeps: [{ start: at(0), end: at(10), awake: [] }],
    }), BB_PARAMS).level);
    for (let i = 1; i < levels.length; i += 1) assert.ok(levels[i] <= levels[i - 1], `压力 ${pressure}：心率增加后不能少耗电`);
    // 压力分只在清醒时段参与：睡眠里活动耗电不受它放大，三种压力下同为低强度地板。
    near(levels[2], BB_PARAMS.initial_level - 10 * BB_PARAMS.low_intensity_drain_per_minute);
  }
});

test("首夜及其夜醒使用醒来日静息心率而非入睡日基线", () => {
  const input = (restingByDate) => batteryInputs({
    heartRate: readings(0, 90, 1, 95), stress: readings(0, 90, 10, 25),
    sleeps: [{ start: at(0), end: at(90), awake: [[at(10), at(20)]] }], restingByDate,
  });
  const onlyWakingDay = walkBodyBattery(input(new Map([["2026-09-02", 50]])), BB_PARAMS);
  const previousDayDifferent = walkBodyBattery(input(new Map([["2026-09-01", 100], ["2026-09-02", 50]])), BB_PARAMS);
  near(onlyWakingDay.level, BB_PARAMS.initial_level - 90 * BB_PARAMS.low_intensity_drain_per_minute);
  assert.deepEqual(previousDayDifferent, onlyWakingDay);
});

test("缺少必需的静息心率时整段降级为 uncomputable，心率缺测估算无需基线", () => {
  const inputs = batteryInputs({
    heartRate: readings(0, 1, 1, 140), stress: readings(0, 1, 1, 18),
    sleeps: [{ start: at(0), end: at(1), awake: [] }], restingByDate: new Map(),
  });
  // 需要心率储备却没有基线：整条曲线无从积分，报出缺的是哪一天，不默认一个静息心率。
  assert.deepEqual(walkBodyBattery(inputs, BB_PARAMS), { uncomputable: { reason: "missing_resting_heart_rate", date: "2026-09-01" } });
  const noHeartRate = walkBodyBattery({ ...inputs, heartRate: [] }, BB_PARAMS);
  near(noHeartRate.level, BB_PARAMS.initial_level - BB_PARAMS.low_intensity_drain_per_minute);
  assert.equal(noHeartRate.curve.at(-1).estimated, true);
});

test("高于最大心率的噪点读数把储备截到 1，活动耗电不再随它放大", () => {
  // 静息 50、最大 190 时，250 bpm 的储备按公式是 1.43，截到 1 后十分钟只耗 0.84 分/分。
  const walk = walkBodyBattery(batteryInputs({
    heartRate: readings(0, 10, 1, 250), sleeps: [{ start: at(0), end: at(10), awake: [] }],
  }), BB_PARAMS);
  near(walk.level, BB_PARAMS.initial_level - 10 * BB_PARAMS.activity_drain_per_reserve * (1 - BB_PARAMS.activity_reserve_threshold));
  near(walk.contributions.activity.drained, 10 * BB_PARAMS.activity_drain_per_reserve * (1 - BB_PARAMS.activity_reserve_threshold));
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
      sleeps: [{ start, end, awake: [] }],
    }), BB_PARAMS);
    const activityDrain = BB_PARAMS.activity_drain_per_reserve * ((140 - 50) / (BB_PARAMS.max_heart_rate - 50) - BB_PARAMS.activity_reserve_threshold);
    near(walk.level, BB_PARAMS.initial_level - duration * activityDrain);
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
  const hrEnd = start + (BB_PARAMS.unworn_after_minutes + 0.5) * 60000;
  const hrWalk = walkBodyBattery(batteryInputs({
    heartRate: [[start, 50]], stress: [[start, 25]],
    sleeps: [{ start, end: hrEnd, awake: [] }],
  }), BB_PARAMS);
  near(hrWalk.level, chargeFor([[BB_PARAMS.unworn_after_minutes, BB_PARAMS.sleep_charge_per_minute]]) - 0.5 * BB_PARAMS.low_intensity_drain_per_minute);
  assert.equal(hrWalk.events.find((event) => event.reason === "heart_rate_unavailable").start, start + BB_PARAMS.unworn_after_minutes * 60000);

  const stressDuration = BB_PARAMS.stress_hold_minutes + 0.5;
  const stressEnd = start + stressDuration * 60000;
  const stressWalk = walkBodyBattery(batteryInputs({
    heartRate: Array.from({ length: Math.ceil(stressDuration) }, (_, i) => [start + i * 60000, 50]),
    stress: [[start, 25]], sleeps: [{ start, end: stressEnd, awake: [] }],
  }), BB_PARAMS);
  // 压力过期与曲线切分都不改变睡眠恢复，整段等于一次解析积分。
  near(stressWalk.level, chargeFor([[stressDuration, BB_PARAMS.sleep_charge_per_minute]]));
  assert.equal(stressWalk.curve.at(-1).estimated, false);
  assert.ok(!stressWalk.events.some((event) => event.type === "data_gap"));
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
  const walks = [1, 15, 60].map((curve_interval_minutes) => walkBodyBattery(input, { ...BB_PARAMS, curve_interval_minutes }));
  for (const walk of walks) {
    near(walk.level, chargeFor([[1, BB_PARAMS.sleep_charge_per_minute]]) - 10 * BB_PARAMS.low_intensity_drain_per_minute);
    near(walk.contributions.activity.minutes, 10);
    near(walk.contributions.activity.drained, 10 * BB_PARAMS.low_intensity_drain_per_minute);
    near(walk.estimation.minutes, 0);
    assert.deepEqual(walk.events, walks[0].events);
    assert.ok(!walk.events.some((event) => event.type === "high_stress" || event.type === "data_gap"));
  }
});

test("运动前和运动中的压力均不能用于运动后恢复，新压力到达才恢复", () => {
  const input = batteryInputs({
    heartRate: [[at(0), 50], [at(1), 140], [at(11), 50], [at(21), 50]],
    stress: [[at(0), 0], [at(5), 0], [at(16), 0]],
    sleeps: [{ start: at(0), end: at(1), stages: [] }],
  });
  const walks = [1, 15, 60].map((curve_interval_minutes) => walkBodyBattery(input, { ...BB_PARAMS, curve_interval_minutes }));
  for (const walk of walks) {
    near(walk.contributions.activity.minutes, 10);
    near(walk.contributions.stress_unavailable.minutes, 5);
    near(walk.contributions.rest_recovery.minutes, 5);
    near(walk.estimation.minutes, 5);
    near(walk.level, walks[0].level);
    const gap = walk.events.find((event) => event.type === "data_gap");
    assert.equal(gap.start, at(11));
    assert.equal(gap.end, at(16));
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
  const end = "2026-09-06T01:01:45.500+08:00";
  mergeHealthData(dir, {
    date: "2026-09-06", heart_rate: [{ timestamp: start, value: 140 }, { timestamp: end, value: 140 }],
    sleep: [{ session_start_time: start, session_end_time: end, duration_seconds: 90.25, stages: [] }],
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
  // 睡眠充电只由阶段和时长驱动，压力分不出现在它的公式里。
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
        const expected = reserve > BB_PARAMS.activity_reserve_threshold
          ? BB_PARAMS.initial_level - Math.max(BB_PARAMS.low_intensity_drain_per_minute, BB_PARAMS.activity_drain_per_reserve * (reserve - BB_PARAMS.activity_reserve_threshold))
          : awake ? (pressure < threshold ? chargeFor([[1, charge]]) : BB_PARAMS.initial_level - stressDrain) : sleepLevel;
        near(level(pressure, awake, bpm), expected);
      }
    }
    near(level(threshold, awake), awake
      ? BB_PARAMS.initial_level - 0.5 * BB_PARAMS.stress_drain_per_stress_point * threshold
      : sleepLevel);
  }
  const missing = batteryInputs({ heartRate: [], stress: [[at(0), threshold]], sleeps: [{ start: at(0), end: at(1), awake: [] }] });
  near(walkBodyBattery(missing, BB_PARAMS).level, BB_PARAMS.initial_level - BB_PARAMS.low_intensity_drain_per_minute);
  near(walkBodyBattery(missing, { ...BB_PARAMS, stress_transition_half_width: 10 }).level, walkBodyBattery(missing, BB_PARAMS).level);
});

test("五秒运动心率覆盖分钟心率，点数增加不重复累计时长", () => {
  const workoutHeartRate = Array.from({ length: 13 }, (_, i) => [at(i / 12), 140]);
  const input = batteryInputs({ heartRate: [], workoutHeartRate, stress: [[at(0), 30]], sleeps: [{ start: at(0), end: at(1), awake: [] }] });
  const walk = walkBodyBattery(input, BB_PARAMS);
  const withMinute = walkBodyBattery({ ...input, heartRate: readings(0, 1, 1, 180) }, BB_PARAMS);
  assert.deepEqual(withMinute, walk);
  const rate = BB_PARAMS.activity_drain_per_reserve * ((140 - 50) / (BB_PARAMS.max_heart_rate - 50) - BB_PARAMS.activity_reserve_threshold);
  near(walk.level, BB_PARAMS.initial_level - rate);
  near(walk.contributions.activity.minutes, 1);
  assert.equal(walk.end, at(1));
});

test("高频末点五秒后过期，不复活更早的分钟心率", () => {
  const walk = walkBodyBattery(batteryInputs({
    heartRate: [[at(0), 180]], workoutHeartRate: [[at(0.5), 140]], stress: [[at(0), 30]],
    sleeps: [{ start: at(0), end: at(1), awake: [] }],
  }), BB_PARAMS);
  const gap = walk.events.find((event) => event.reason === "heart_rate_unavailable");
  assert.equal(gap.start, at(0.5) + 5000);
  // 运动一开始就作废了运动前的压力读数，那之后的缺口也计入估算，所以这里只看心率缺测那一项。
  near(walk.contributions.heart_rate_unavailable.minutes, 25 / 60);
  const withNewMinute = walkBodyBattery(batteryInputs({
    heartRate: [[at(0), 180], [at(0.75), 50]], workoutHeartRate: [[at(0.5), 140]], stress: [[at(0), 30]],
    sleeps: [{ start: at(0), end: at(1), awake: [] }],
  }), BB_PARAMS);
  near(withNewMinute.contributions.heart_rate_unavailable.minutes, 10 / 60);
});

test("睡眠会话内压力读数的有无与时机都不再影响电量", () => {
  // 静息 50、最大 190：160 bpm 的储备 0.79 落在活动区。运动心率要每五秒一个点（保持时长只有
  // 5 秒）才连得起活动状态；普通分钟心率只在运动前后给，免得它比运动心率新、把 160 bpm 顶掉。
  // 整段都在睡眠会话里：恢复由阶段驱动，运动前有没有那份低压读数、运动中有没有新读数，
  // 三份结果的充放电与事件逐位一致。
  const input = (stress) => batteryInputs({
    heartRate: [...readings(0, 10, 1, 50), ...readings(21, 60, 1, 50)],
    workoutHeartRate: Array.from({ length: 121 }, (_, i) => [at(10 + i / 12), 160]),
    stress, sleeps: [{ start: at(0), end: at(60), awake: [] }],
  });
  const stale = walkBodyBattery(input([[at(5), 20]]), BB_PARAMS);
  near(stale.contributions.activity.minutes, 10 + 5 / 60);
  near(stale.contributions.sleep_recovery.minutes, 49);
  near(stale.contributions.heart_rate_unavailable.minutes, 55 / 60);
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
    sleeps: [{ start: at(0), end: at(expiry + 1), awake: [] }],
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
    sleeps: [{ start: at(0), end: at(1), awake: [] }],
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
    sleeps: [{ start: at(59.5), end: at(59.6), awake: [] }],
  }), BB_PARAMS);
  assert.equal(walk.end, at(60.5));
  near(walk.days[0].estimated_minutes, 0.5);
  near(walk.days[1].estimated_minutes, 0.5);
  assert.equal(walk.events.find((event) => event.reason === "heart_rate_missing").end, at(60));
  assert.equal(walk.events.find((event) => event.reason === "heart_rate_unavailable").start, at(60));
});

test("恢复观测后累计估算仍保留，贡献收支等于电量变化", () => {
  const walk = walkBodyBattery(batteryInputs({
    heartRate: readings(20, 60, 1, 50), stress: readings(20, 60, 10, 25),
    sleeps: [{ start: at(0), end: at(60), awake: [] }],
  }), BB_PARAMS);
  assert.equal(walk.curve.at(-1).estimated, true);
  assert.equal(walk.curve.at(-1).interval_estimated, false);
  near(walk.estimation.minutes, 20);
  near(walk.estimation.drained, 20 * BB_PARAMS.low_intensity_drain_per_minute);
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
  // 运动一开始就作废了运动前的压力读数（这条记录里只有那一份），运动结束后的 30 秒没有新样本，
  // 按 stress_unavailable 估算，所以整段历史带缺测标记。
  assert.equal(result.estimated, true);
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

  // 5 个文件，每次真正 pullFile 前最多对 6 个缓冲各 splice 一次
  assert.ok(spliceCalls <= 5 * 6, `pump 不应在无需拉取的步骤 splice（期望 <= 30，实际 ${spliceCalls}）`);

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
