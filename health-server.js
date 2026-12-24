#!/usr/bin/env node
require("dotenv").config();

const crypto = require("node:crypto");
const express = require("express");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { hostHeaderValidation } = require("@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js");
const { buildAllowedHosts, installRequestObservability, mountMcpEndpoint } = require("./shared/http-runtime");
const { DEFAULT_DATA_DIR, formatLocalDate } = require("./lib/common");
const { normalizeSleepSession, waitForWakeEvents } = require("./lib/sleep");
const {
  cycleContextForDate,
  mergeHealthData,
  readHealthRecords,
  readLiveSleepState,
  readProfile,
  storeCycleConfig,
  storeLiveSleepState,
  storeProfile,
} = require("./lib/storage");
const { bodyBattery, extractBodyBatterySamples, walkBodyBattery } = require("./lib/body-battery");
const { trainingLoad } = require("./lib/training-load");
const { dailySummary, readDailyToolResult, readHealthToolResult } = require("./lib/queries");
const { createHealthMcpServer } = require("./lib/mcp");

const DEFAULT_PORT = 47831;
const VALID_TYPES = new Set(["steps", "heart_rate", "sleep", "workouts", "all"]);

function isServerError(error) {
  return Boolean(error && (
    error.code === "CORRUPT_DAY_FILE"
    || typeof error.errno === "number"
    || typeof error.syscall === "string"
    || (typeof error.code === "string" && /^E[A-Z0-9_]+$/.test(error.code))
  ));
}

function sendWriteError(req, res, error, event = "ingest_error") {
  if (isServerError(error)) {
    req.logError?.(error, { event });
    res.status(500).json({ error: error.message });
    return;
  }
  res.status(400).json({ error: error.message });
}

function bearerMiddleware(token) {
  if (!token) return [];
  const expectedDigest = crypto.createHash("sha256").update(`Bearer ${token}`, "utf8").digest();
  return [(req, res, next) => {
    const presented = req.headers.authorization;
    if (typeof presented !== "string") {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const presentedDigest = crypto.createHash("sha256").update(presented, "utf8").digest();
    if (!crypto.timingSafeEqual(presentedDigest, expectedDigest)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  }];
}

function createApp(options = {}) {
  const dataDir = options.dataDir || process.env.HEALTH_DATA_DIR || DEFAULT_DATA_DIR;
  const jsonLimit = options.jsonLimit || process.env.HEALTH_JSON_LIMIT || "16mb";
  const publicUrls = options.publicUrls || String(
    options.publicUrl || process.env.HEALTH_MCP_PUBLIC_URLS || process.env.HEALTH_MCP_PUBLIC_URL || "",
  ).split(",").map((value) => value.trim()).filter(Boolean);
  const ingestToken = options.ingestToken ?? process.env.HEALTH_INGEST_TOKEN ?? "";
  const readToken = options.readToken ?? process.env.HEALTH_MCP_ACCESS_TOKEN ?? "";
  if (!ingestToken || ingestToken.length < 16) throw new Error("HEALTH_INGEST_TOKEN must be at least 16 characters");

  const app = express();
  installRequestObservability(app, { service: "health-mcp" });
  app.use(express.json({ limit: jsonLimit }));
  // 配了才校验 Host；留空 = 任意 Host 放行（反代域名不用登记）
  if (publicUrls.length) app.use(hostHeaderValidation([...new Set(publicUrls.flatMap(buildAllowedHosts))]));

  const readMiddleware = bearerMiddleware(readToken);
  app.get(["/health", "/healthz"], (_req, res) => res.json({ ok: true, service: "health-mcp" }));
  app.get("/", (_req, res) => res.json({ service: "health-mcp" }));
  app.post("/api/health", ...bearerMiddleware(ingestToken), (req, res) => {
    try {
      const result = mergeHealthData(dataDir, req.body);
      res.json({ ok: true, date: result.date });
    } catch (error) {
      sendWriteError(req, res, error, "ingest_error");
    }
  });
  app.post("/cycle", ...bearerMiddleware(ingestToken), (req, res) => {
    try {
      const config = storeCycleConfig(dataDir, req.body);
      res.json({ ok: true, enabled: config.enabled });
    } catch (error) {
      sendWriteError(req, res, error, "ingest_error");
    }
  });
  app.post("/live-sleep", ...bearerMiddleware(ingestToken), (req, res) => {
    try {
      const result = storeLiveSleepState(dataDir, req.body);
      res.json({
        ok: true,
        accepted: result.accepted,
        ...(result.reason ? { reason: result.reason } : {}),
        live_sleep: result.live_sleep,
      });
    } catch (error) {
      sendWriteError(req, res, error, "ingest_error");
    }
  });
  app.get("/api/health", ...readMiddleware, (req, res) => {
    const days = Math.min(62, Math.max(1, Number.parseInt(req.query.days, 10) || 7));
    const type = VALID_TYPES.has(req.query.type) ? req.query.type : "all";
    res.json(readHealthRecords(dataDir, days, type));
  });
  mountMcpEndpoint(app, {
    path: "/mcp",
    middleware: readMiddleware,
    createServer: () => createHealthMcpServer(dataDir),
  });
  return app;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  let stdio = false;
  let dataDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stdio") {
      stdio = true;
    } else if (arg === "--data-dir") {
      dataDir = argv[i + 1] || "";
      if (!dataDir || dataDir.startsWith("-")) throw new Error("--data-dir requires a path");
      i += 1;
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
      if (!dataDir || dataDir.startsWith("-")) throw new Error("--data-dir requires a path");
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return { stdio, dataDir };
}

async function startStdioServer(dataDir = process.env.HEALTH_DATA_DIR || DEFAULT_DATA_DIR) {
  // stdio 模式下 stdout 专用于 JSON-RPC 协议帧，常规日志一律转到 stderr。
  const toStderr = (...args) => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  const server = createHealthMcpServer(dataDir);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`Health MCP running in stdio mode (dataDir=${dataDir})`);
  return { server, transport };
}

function main(argv = process.argv.slice(2)) {
  const cli = parseCliArgs(argv);
  if (cli.stdio) {
    const dataDir = cli.dataDir || process.env.HEALTH_DATA_DIR || DEFAULT_DATA_DIR;
    startStdioServer(dataDir).catch((error) => {
      console.error(`Health MCP failed to start in stdio mode: ${error.message}`);
      process.exitCode = 1;
    });
    return;
  }
  const port = Number(process.env.HEALTH_MCP_PORT || DEFAULT_PORT);
  const host = process.env.HEALTH_MCP_HOST || "127.0.0.1";
  const app = createApp(cli.dataDir ? { dataDir: cli.dataDir } : {});
  // A port already taken by another instance still runs this callback — the line below is printed and
  // the process then exits 0 with nothing on stderr, which reads as a successful start. The error
  // event is the only place the bind failure shows up.
  app.listen(port, host, () => console.log(`Health MCP listening on ${host}:${port}`))
    .on("error", (error) => {
      console.error(`Health MCP failed to start on ${host}:${port}: ${error.message}`);
      process.exitCode = 1;
    });
}

if (require.main === module) main();

module.exports = {
  bodyBattery,
  cycleContextForDate,
  createApp,
  createHealthMcpServer,
  dailySummary,
  formatLocalDate,
  mergeHealthData,
  normalizeSleepSession,
  extractBodyBatterySamples,
  parseCliArgs,
  readDailyToolResult,
  readHealthRecords,
  readHealthToolResult,
  readLiveSleepState,
  readProfile,
  startStdioServer,
  storeCycleConfig,
  storeLiveSleepState,
  storeProfile,
  trainingLoad,
  waitForWakeEvents,
  walkBodyBattery,
};
