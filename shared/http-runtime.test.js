const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { getRequestAbortSignal, installRequestObservability, mountMcpEndpoint } = require("./http-runtime");

const INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  },
});

const PING_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 2,
  method: "ping",
});

function sendMcp(port, method, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: "/mcp",
      method,
      agent: false,
      headers: {
        connection: "close",
        ...(body ? {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function startRuntime(options) {
  const app = express();
  app.use(express.json());
  mountMcpEndpoint(app, options);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test("DELETE /mcp enforces middleware, validates session, closes McpServer and advertises Allow", async (t) => {
  let closedCount = 0;
  const auth = [(req, res, next) => {
    if (req.headers.authorization !== "Bearer secret") {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  }];

  const runtime = await startRuntime({
    middleware: auth,
    createServer: () => {
      const server = new McpServer({ name: "test", version: "1.0.0" });
      server.server.onclose = () => { closedCount += 1; };
      return server;
    },
  });
  t.after(() => runtime.close());

  const authHeader = { authorization: "Bearer secret" };
  const init = await sendMcp(runtime.port, "POST", authHeader, INIT_BODY);
  assert.equal(init.status, 200);
  const sid = init.headers["mcp-session-id"];
  assert.ok(sid);

  // Middleware still guards DELETE
  const unauthDel = await sendMcp(runtime.port, "DELETE", { "mcp-session-id": sid });
  assert.equal(unauthDel.status, 401);

  // Missing / unknown session on DELETE matches POST semantics
  const missingDel = await sendMcp(runtime.port, "DELETE", authHeader);
  assert.equal(missingDel.status, 400);
  const unknownDel = await sendMcp(runtime.port, "DELETE", { ...authHeader, "mcp-session-id": "no-such-session" });
  assert.equal(unknownDel.status, 404);

  // Unsupported method advertises POST, GET, DELETE
  const putRes = await sendMcp(runtime.port, "PUT", authHeader);
  assert.equal(putRes.status, 405);
  assert.equal(putRes.headers.allow, "POST, GET, DELETE");

  // Valid DELETE closes transport + McpServer and removes session
  const del = await sendMcp(runtime.port, "DELETE", { ...authHeader, "mcp-session-id": sid });
  assert.equal(del.status, 200);
  assert.equal(closedCount, 1);

  const afterDel = await sendMcp(runtime.port, "POST", { ...authHeader, "mcp-session-id": sid }, PING_BODY);
  assert.equal(afterDel.status, 404);
});

test("idle TTL evicts expired sessions lazily and via background timer without dropping in-flight requests", async (t) => {
  let clock = 1_000_000;
  let closedCount = 0;
  let releaseTool;
  let toolStartedResolve;
  const toolStarted = new Promise((resolve) => { toolStartedResolve = resolve; });

  const runtime = await startRuntime({
    sessionIdleTtlMs: 10_000,
    now: () => clock,
    createServer: () => {
      const server = new McpServer({ name: "test", version: "1.0.0" });
      server.server.onclose = () => { closedCount += 1; };
      server.tool("slow_op", "blocks until released", {}, async () => {
        toolStartedResolve();
        await new Promise((resolve) => { releaseTool = resolve; });
        return { content: [{ type: "text", text: "done" }] };
      });
      return server;
    },
  });
  t.after(() => {
    releaseTool?.();
    return runtime.close();
  });

  const initA = await sendMcp(runtime.port, "POST", {}, INIT_BODY);
  const sidA = initA.headers["mcp-session-id"];
  const initB = await sendMcp(runtime.port, "POST", {}, INIT_BODY);
  const sidB = initB.headers["mcp-session-id"];

  // Start a long-running call on session A
  const slowCallPromise = sendMcp(runtime.port, "POST", { "mcp-session-id": sidA }, JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "slow_op", arguments: {} },
  }));
  await toolStarted;

  // Advance clock past TTL while session A is in-flight and session B is idle
  clock += 15_000;

  // Idle session B is expired -> 404 and closed
  const pingB = await sendMcp(runtime.port, "POST", { "mcp-session-id": sidB }, PING_BODY);
  assert.equal(pingB.status, 404);
  assert.equal(closedCount, 1);

  // Release session A's in-flight call -> still succeeds and refreshes lastActiveAt
  releaseTool();
  const slowRes = await slowCallPromise;
  assert.equal(slowRes.status, 200);
  assert.match(slowRes.body, /done/);

  // Session A remains alive for another TTL window after completion
  clock += 5_000;
  const pingA1 = await sendMcp(runtime.port, "POST", { "mcp-session-id": sidA }, PING_BODY);
  assert.equal(pingA1.status, 200);

  // Once idle past TTL, session A is evicted too
  clock += 10_000;
  const pingA2 = await sendMcp(runtime.port, "POST", { "mcp-session-id": sidA }, PING_BODY);
  assert.equal(pingA2.status, 404);
  assert.equal(closedCount, 2);
});

test("background sweep timer reaps idle sessions even with zero subsequent requests", async (t) => {
  let closedResolve;
  const closed = new Promise((resolve) => { closedResolve = resolve; });

  const runtime = await startRuntime({
    sessionIdleTtlMs: 30,
    createServer: () => {
      const server = new McpServer({ name: "test", version: "1.0.0" });
      server.server.onclose = () => closedResolve();
      return server;
    },
  });
  t.after(() => runtime.close());

  const init = await sendMcp(runtime.port, "POST", {}, INIT_BODY);
  assert.equal(init.status, 200);

  // Wait for background timer without sending any more HTTP requests
  await Promise.race([
    closed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("idle session was not reaped by background timer")), 500)),
  ]);
});

test("maxSessions evicts LRU idle session, rejects with 503 when all in-flight, and cleans up failed initialize", async (t) => {
  let closedCount = 0;
  const releases = [];
  let startedCount = 0;
  let allStartedResolve;
  const allStarted = new Promise((resolve) => { allStartedResolve = resolve; });

  const runtime = await startRuntime({
    maxSessions: 2,
    createServer: () => {
      const server = new McpServer({ name: "test", version: "1.0.0" });
      server.server.onclose = () => { closedCount += 1; };
      server.tool("hold", "holds request open", {}, async () => {
        startedCount += 1;
        if (startedCount === 2) allStartedResolve();
        await new Promise((resolve) => releases.push(resolve));
        return { content: [{ type: "text", text: "ok" }] };
      });
      return server;
    },
  });
  t.after(() => {
    for (const release of releases) release();
    return runtime.close();
  });

  // Failed initialize (missing Accept header -> 406) must not consume a slot or leak server
  const badInit = await sendMcp(runtime.port, "POST", { accept: "application/json" }, INIT_BODY);
  assert.equal(badInit.status, 406);
  assert.equal(closedCount, 1);

  const s1 = (await sendMcp(runtime.port, "POST", {}, INIT_BODY)).headers["mcp-session-id"];
  const s2 = (await sendMcp(runtime.port, "POST", {}, INIT_BODY)).headers["mcp-session-id"];

  // Touch s1 so s2 becomes the LRU session
  assert.equal((await sendMcp(runtime.port, "POST", { "mcp-session-id": s1 }, PING_BODY)).status, 200);

  // Initializing s3 evicts s2 (LRU), keeping s1 and s3 alive
  const s3 = (await sendMcp(runtime.port, "POST", {}, INIT_BODY)).headers["mcp-session-id"];
  assert.ok(s3);
  assert.equal(closedCount, 2);
  assert.equal((await sendMcp(runtime.port, "POST", { "mcp-session-id": s2 }, PING_BODY)).status, 404);
  assert.equal((await sendMcp(runtime.port, "POST", { "mcp-session-id": s1 }, PING_BODY)).status, 200);
  assert.equal((await sendMcp(runtime.port, "POST", { "mcp-session-id": s3 }, PING_BODY)).status, 200);

  // Saturate both slots with in-flight requests -> new initialize returns 503
  const callBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "hold", arguments: {} },
  });
  const p1 = sendMcp(runtime.port, "POST", { "mcp-session-id": s1 }, callBody);
  const p3 = sendMcp(runtime.port, "POST", { "mcp-session-id": s3 }, callBody);
  await allStarted;

  const saturated = await sendMcp(runtime.port, "POST", {}, INIT_BODY);
  assert.equal(saturated.status, 503);

  // Release both in-flight calls -> both complete cleanly, and new initialize succeeds again
  for (const release of releases) release();
  assert.equal((await p1).status, 200);
  assert.equal((await p3).status, 200);

  const s4 = await sendMcp(runtime.port, "POST", {}, INIT_BODY);
  assert.equal(s4.status, 200);
});

test("getRequestAbortSignal aborts on HTTP disconnect, stays non-aborted on normal completion, and releases inFlight", async (t) => {
  let normalSignal;
  let disconnectSignal;
  let abortedResolve;
  const aborted = new Promise((resolve) => { abortedResolve = resolve; });
  let startedResolve;
  const started = new Promise((resolve) => { startedResolve = resolve; });

  const runtime = await startRuntime({
    maxSessions: 1,
    createServer: () => {
      const server = new McpServer({ name: "abort-test", version: "1.0.0" });
      server.tool("fast", "completes normally", {}, async () => {
        normalSignal = getRequestAbortSignal();
        return { content: [{ type: "text", text: "ok" }] };
      });
      server.tool("wait_abort", "waits for disconnect abort", {}, async () => {
        disconnectSignal = getRequestAbortSignal();
        startedResolve();
        await new Promise((resolve) => {
          if (disconnectSignal?.aborted) {
            abortedResolve();
            resolve();
            return;
          }
          disconnectSignal?.addEventListener("abort", () => {
            abortedResolve();
            resolve();
          }, { once: true });
        });
        return { content: [{ type: "text", text: "aborted" }] };
      });
      return server;
    },
  });
  t.after(() => runtime.close());

  const init = await sendMcp(runtime.port, "POST", {}, INIT_BODY);
  const sid = init.headers["mcp-session-id"];

  const fastRes = await sendMcp(runtime.port, "POST", { "mcp-session-id": sid }, JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "fast", arguments: {} },
  }));
  assert.equal(fastRes.status, 200);
  assert.ok(normalSignal instanceof AbortSignal);
  assert.equal(normalSignal.aborted, false, "normal completion must not abort request signal");

  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "wait_abort", arguments: {} },
  });
  const req = http.request({
    host: "127.0.0.1",
    port: runtime.port,
    path: "/mcp",
    method: "POST",
    agent: false,
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      "mcp-session-id": sid,
    },
  });
  req.on("error", () => {});
  req.write(body);
  req.end();

  await started;
  assert.ok(disconnectSignal instanceof AbortSignal);
  assert.equal(disconnectSignal.aborted, false);

  req.destroy();
  await Promise.race([
    aborted,
    new Promise((_, reject) => setTimeout(() => reject(new Error("request signal did not abort on disconnect")), 500)),
  ]);
  assert.equal(disconnectSignal.aborted, true);

  // Give handleRequest finally block a tick to decrement inFlight, then verify maxSessions: 1 can evict the now-idle session
  await new Promise((resolve) => setTimeout(resolve, 30));
  const nextInit = await sendMcp(runtime.port, "POST", {}, INIT_BODY);
  assert.equal(nextInit.status, 200);
});

test("GET /mcp opens SSE stream, validates session/headers, and does not block idle TTL eviction", async (t) => {
  let clock = 2_000_000;
  let closedCount = 0;

  const runtime = await startRuntime({
    sessionIdleTtlMs: 10_000,
    now: () => clock,
    createServer: () => {
      const server = new McpServer({ name: "sse-test", version: "1.0.0" });
      server.server.onclose = () => { closedCount += 1; };
      return server;
    },
  });
  t.after(() => runtime.close());

  // Missing / unknown session on GET matches POST/DELETE semantics
  const missingGet = await sendMcp(runtime.port, "GET", { accept: "text/event-stream" });
  assert.equal(missingGet.status, 400);
  const unknownGet = await sendMcp(runtime.port, "GET", { accept: "text/event-stream", "mcp-session-id": "missing" });
  assert.equal(unknownGet.status, 404);

  const init = await sendMcp(runtime.port, "POST", {}, INIT_BODY);
  assert.equal(init.status, 200);
  const sid = init.headers["mcp-session-id"];

  // Missing Accept: text/event-stream -> 406
  const badAccept = await sendMcp(runtime.port, "GET", { "mcp-session-id": sid, accept: "application/json" });
  assert.equal(badAccept.status, 406);

  // Open valid standalone GET SSE stream
  let sseEndedResolve;
  const sseEnded = new Promise((resolve) => { sseEndedResolve = resolve; });
  const sseHeaders = await new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: runtime.port,
      path: "/mcp",
      method: "GET",
      agent: false,
      headers: {
        accept: "text/event-stream",
        "mcp-session-id": sid,
      },
    }, (res) => {
      res.resume();
      res.on("end", () => sseEndedResolve("end"));
      res.on("close", () => sseEndedResolve("close"));
      resolve({ status: res.statusCode, headers: res.headers });
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(sseHeaders.status, 200);
  assert.match(String(sseHeaders.headers["content-type"] || ""), /text\/event-stream/);

  // Duplicate GET SSE on the same session -> 409
  const dupGet = await sendMcp(runtime.port, "GET", { accept: "text/event-stream", "mcp-session-id": sid });
  assert.equal(dupGet.status, 409);

  // Advance clock past idle TTL while GET SSE is open: session MUST still be evicted (not blocked by SSE)
  clock += 15_000;
  const afterExpire = await sendMcp(runtime.port, "POST", { "mcp-session-id": sid }, PING_BODY);
  assert.equal(afterExpire.status, 404);
  assert.equal(closedCount, 1);

  // Evicting the session closes the SSE stream cleanly
  await Promise.race([
    sseEnded,
    new Promise((_, reject) => setTimeout(() => reject(new Error("GET SSE stream was not closed on idle eviction")), 500)),
  ]);
});

test("installRequestObservability logs normal GET /mcp SSE client disconnect as info/200 while keeping aborted non-SSE requests as error/499", async (t) => {
  const logs = [];
  let waitStartedResolve;
  const waitStarted = new Promise((resolve) => { waitStartedResolve = resolve; });
  let toolStartedResolve;
  const toolStarted = new Promise((resolve) => { toolStartedResolve = resolve; });
  let releaseWait;

  const app = express();
  installRequestObservability(app, { service: "sse-obs-test", logger: (entry) => logs.push(entry), trustProxy: false });
  app.use(express.json());
  app.get("/hang", (_req, _res) => {
    waitStartedResolve();
  });
  mountMcpEndpoint(app, {
    createServer: () => {
      const server = new McpServer({ name: "sse-obs-test", version: "1.0.0" });
      server.tool("hold", "blocks until released", {}, async () => {
        toolStartedResolve();
        await new Promise((resolve) => { releaseWait = resolve; });
        return { content: [{ type: "text", text: "ok" }] };
      });
      return server;
    },
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(() => {
    releaseWait?.();
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });

  const init = await sendMcp(port, "POST", {}, INIT_BODY);
  assert.equal(init.status, 200);
  const sid = init.headers["mcp-session-id"];

  // 1. Client opens GET /mcp SSE stream (200 + text/event-stream) and closes normally -> info / 200
  const sseReq = await new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: "/mcp",
      method: "GET",
      agent: false,
      headers: { accept: "text/event-stream", "mcp-session-id": sid },
    }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers["content-type"] || ""), /text\/event-stream/);
      resolve(req);
    });
    req.on("error", (err) => {
      if (err.code !== "ECONNRESET") reject(err);
    });
    req.end();
  });
  sseReq.destroy();

  await new Promise((resolve) => setTimeout(resolve, 40));
  const sseLog = logs.find((entry) => entry.event === "http_request" && entry.method === "GET" && entry.path === "/mcp");
  assert.ok(sseLog, "expected GET /mcp http_request log entry");
  assert.equal(sseLog.level, "info");
  assert.equal(sseLog.status, 200);

  // 2. Non-SSE GET client disconnect before response ends -> still error / 499
  const hangReq = http.request({ host: "127.0.0.1", port, path: "/hang", method: "GET", agent: false });
  hangReq.on("error", () => {});
  hangReq.end();
  await waitStarted;
  hangReq.destroy();

  await new Promise((resolve) => setTimeout(resolve, 40));
  const hangLog = logs.find((entry) => entry.event === "http_request" && entry.method === "GET" && entry.path === "/hang");
  assert.ok(hangLog, "expected GET /hang http_request log entry");
  assert.equal(hangLog.level, "error");
  assert.equal(hangLog.status, 499);

  // 3. Aborted POST /mcp tool call -> still error / 499
  const callBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "hold", arguments: {} },
  });
  const postReq = http.request({
    host: "127.0.0.1",
    port,
    path: "/mcp",
    method: "POST",
    agent: false,
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "content-length": Buffer.byteLength(callBody),
      "mcp-session-id": sid,
    },
  });
  postReq.on("error", () => {});
  postReq.write(callBody);
  postReq.end();
  await toolStarted;
  postReq.destroy();

  await new Promise((resolve) => setTimeout(resolve, 40));
  const postAbortLog = logs.find((entry) => entry.event === "http_request" && entry.method === "POST" && entry.tool === "hold");
  assert.ok(postAbortLog, "expected aborted POST /mcp http_request log entry");
  assert.equal(postAbortLog.level, "error");
  assert.equal(postAbortLog.status, 499);
});
