const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { localDateStart } = require("../training-load");

const ROOT_DIR = path.resolve(__dirname, "..");
const DEFAULT_DATA_DIR = "/var/lib/health-mcp";
const MAX_READ_DAYS = 62;
const MINUTE_MS = 60000;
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
const LOCAL_DATE_HOUR_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});
const LOCAL_HOUR_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ,
  hour: "2-digit",
  hourCycle: "h23",
});

function formatLocalDate(date) {
  return LOCAL_DATE_FORMAT.format(date);
}

function formatLocalClock(value) {
  const date = new Date(value || "");
  if (Number.isNaN(date.getTime())) return null;
  const parts = LOCAL_CLOCK_FORMAT.formatToParts(date).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

function formatLocalHM(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = LOCAL_HM_FORMAT.formatToParts(date).reduce((result, part) => {
    result[part.type] = part.value;
    return result;
  }, {});
  return `${parts.hour}:${parts.minute}`;
}

function formatLocalDateHour(ms) {
  let year = ""; let month = ""; let day = ""; let hour = "";
  for (const part of LOCAL_DATE_HOUR_FORMAT.formatToParts(new Date(ms))) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
    else if (part.type === "hour") hour = part.value;
  }
  return `${year}-${month}-${day} ${hour}:00`;
}

function localDayStartCached(dateStr, cache) {
  if (!cache.has(dateStr)) cache.set(dateStr, localDateStart(dateStr, formatLocalDate));
  return cache.get(dateStr);
}

function parseDateDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const millis = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const date = new Date(millis);
  return date.getUTCFullYear() === Number(match[1]) && date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3])
    ? Math.floor(millis / 86400000) : null;
}

function validDate(value) {
  return parseDateDay(value) !== null;
}

function normalizePositiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`${name} must be a positive integer`);
  return number;
}

function nullableNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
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

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return isPlainObject(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function readDayRecordStrict(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 交给下方统一构造损坏文件错误，与非对象 JSON（如 null / [] / 123）走同一条路径。
  }
  if (!isPlainObject(parsed)) {
    const file = path.basename(filePath);
    const error = new Error(`corrupt day record: ${file}`);
    error.code = "CORRUPT_DAY_FILE";
    error.file = file;
    error.date = file.slice(0, 10);
    throw error;
  }
  return parsed;
}

function corruptDayDegradation(error) {
  if (error?.code !== "CORRUPT_DAY_FILE") throw error;
  return { status: "uncomputable", reason: "corrupt_day_file", date: error.date, file: error.file };
}

function touchLru(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}

function hashStrings(...parts) {
  const hash = crypto.createHash("sha256");
  for (const part of parts) {
    hash.update(String(part));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function statFileFingerprint(filePath) {
  let st;
  try {
    st = fs.statSync(filePath, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function listDayFiles(dataDir) {
  const names = fs.readdirSync(dataDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
  const entries = [];
  const hash = crypto.createHash("sha256");
  for (const name of names) {
    const filePath = path.join(dataDir, name);
    const fingerprint = statFileFingerprint(filePath);
    if (fingerprint === null) continue;
    entries.push({ name, filePath, fingerprint });
    hash.update(name);
    hash.update("\0");
    hash.update(fingerprint);
    hash.update("\n");
  }
  return { entries, signature: hash.digest("hex") };
}

function listDayDates(dataDir) {
  if (!fs.existsSync(dataDir)) return [];
  return fs.readdirSync(dataDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .map((name) => name.slice(0, 10))
    .sort()
    .reverse();
}

module.exports = {
  DEFAULT_DATA_DIR,
  LOCAL_HOUR_FORMAT,
  MAX_READ_DAYS,
  MINUTE_MS,
  ROOT_DIR,
  TZ,
  corruptDayDegradation,
  ensureDataDir,
  formatLocalClock,
  formatLocalDate,
  formatLocalDateHour,
  formatLocalHM,
  hashStrings,
  isPlainObject,
  listDayDates,
  listDayFiles,
  localDayStartCached,
  normalizePositiveInteger,
  nullableNumber,
  parseDateDay,
  readDayRecordStrict,
  readRecord,
  recordPath,
  round1,
  round3,
  roundOrNull,
  statFileFingerprint,
  touchLru,
  validDate,
  writeRecordAtomic,
};
