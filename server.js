const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { performance } = require("perf_hooks");

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");

const PALETTE = [
  "#ef4444", "#3b82f6", "#10b981", "#f97316", "#8b5cf6",
  "#ec4899", "#06b6d4", "#eab308", "#6366f1", "#14b8a6",
  "#84cc16", "#f43f5e"
];

const rooms = new Map();

function sanitizeRoomCode(raw) {
  const cleaned = String(raw || "LCC1").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  return cleaned || "LCC1";
}

function createRoom(code) {
  const teams = Array.from({ length: 9 }, (_, i) => ({
    id: i + 1,
    name: `Kelompok ${i + 1}`,
    badge: String(i + 1),
    color: PALETTE[i],
    score: 0,
    correctCount: 0,
    wrongCount: 0,
    lockedOut: false
  }));

  return {
    code,
    eventTitle: "Lomba Cerdas Cermat",
    round: "Rebutan",
    correctPoints: 10,
    buzzerState: "locked", // "locked" | "open"
    openedAt: 0,
    buzzQueue: [], // [{ teamId, rank, reactionMs, diffMs, timestamp }]
    activeResponderIndex: 0,
    teams,
    history: [],
    undoStack: [],
    redoStack: [],
    lastEvent: null,
    clients: new Map(), // clientId -> { res, role, teamId }
    simTimers: []
  };
}

function getRoom(code) {
  const clean = sanitizeRoomCode(code);
  if (!rooms.has(clean)) {
    rooms.set(clean, createRoom(clean));
  }
  return rooms.get(clean);
}

function getConnectedMap(room) {
  const counts = {};
  for (let i = 1; i <= 9; i++) counts[i] = 0;
  for (const client of room.clients.values()) {
    if (client.role === "peserta" && client.teamId >= 1 && client.teamId <= 9) {
      counts[client.teamId] = (counts[client.teamId] || 0) + 1;
    }
  }
  return counts;
}

function serializeRoom(room) {
  const connected = getConnectedMap(room);
  return {
    code: room.code,
    eventTitle: room.eventTitle,
    round: room.round,
    correctPoints: room.correctPoints,
    buzzerState: room.buzzerState,
    buzzQueue: room.buzzQueue,
    activeResponderIndex: room.activeResponderIndex,
    teams: room.teams.map((t) => ({
      ...t,
      connectedCount: connected[t.id] || 0
    })),
    history: room.history.slice(0, 60),
    canUndo: room.undoStack.length > 0,
    canRedo: room.redoStack.length > 0,
    lastEvent: room.lastEvent,
    serverTime: Date.now()
  };
}

function broadcastRoom(room, eventObj = null) {
  if (eventObj) {
    room.lastEvent = { ...eventObj, seq: Date.now() + "-" + Math.random().toString(16).slice(2, 6) };
  }
  const payload = `event: state\ndata: ${JSON.stringify(serializeRoom(room))}\n\n`;
  for (const [clientId, client] of room.clients.entries()) {
    try {
      client.res.write(payload);
    } catch {
      room.clients.delete(clientId);
    }
  }
}

function clearSimTimers(room) {
  room.simTimers.forEach((t) => clearTimeout(t));
  room.simTimers = [];
}

function handleBuzz(room, teamId) {
  const id = Number(teamId);
  if (id < 1 || id > 9) return { ok: false, error: "Kelompok tidak valid" };
  if (room.buzzerState !== "open") {
    return { ok: false, error: "Bel masih terkunci. Tunggu panitia membuka rebutan!" };
  }
  const team = room.teams.find((t) => t.id === id);
  if (!team) return { ok: false, error: "Kelompok tidak ditemukan" };
  if (team.lockedOut) {
    return { ok: false, error: "Kelompok ini sudah menjawab salah pada soal ini." };
  }
  const existing = room.buzzQueue.find((b) => b.teamId === id);
  if (existing) {
    return { ok: true, already: true, entry: existing };
  }

  const nowPerf = performance.now();
  const reactionMs = Math.max(1, Math.round(nowPerf - room.openedAt));
  const firstMs = room.buzzQueue.length > 0 ? room.buzzQueue[0].reactionMs : reactionMs;
  const diffMs = Math.max(0, reactionMs - firstMs);
  const rank = room.buzzQueue.length + 1;

  const entry = {
    teamId: id,
    rank,
    reactionMs,
    diffMs,
    timestamp: Date.now()
  };
  room.buzzQueue.push(entry);

  broadcastRoom(room, {
    type: "buzz",
    teamId: id,
    rank,
    diffMs,
    isFirst: rank === 1
  });

  return { ok: true, entry };
}

function handleJudge(room, teamId, result) {
  const id = Number(teamId);
  const team = room.teams.find((t) => t.id === id);
  if (!team) return { ok: false, error: "Kelompok tidak ditemukan" };

  const pts = room.correctPoints || 10;
  let delta = 0;
  let correctDelta = 0;
  let wrongDelta = 0;
  let label = "";

  if (result === "correct") {
    delta = pts;
    correctDelta = 1;
    label = "Benar";
    room.buzzerState = "locked";
    room.buzzQueue = [];
    room.activeResponderIndex = 0;
    room.teams.forEach((t) => (t.lockedOut = false));
    clearSimTimers(room);
  } else if (result === "wrong" || result === "wrong_next") {
    delta = 0;
    wrongDelta = 1;
    label = "Salah";
    team.lockedOut = true;
    if (result === "wrong_next") {
      if (room.activeResponderIndex + 1 < room.buzzQueue.length) {
        room.activeResponderIndex += 1;
      } else {
        room.buzzerState = "locked";
        room.buzzQueue = [];
        room.activeResponderIndex = 0;
      }
    }
  } else if (result === "fix") {
    if (team.score <= 0) return { ok: false, error: "Skor sudah 0" };
    delta = -Math.min(team.score, pts);
    correctDelta = team.correctCount > 0 ? -1 : 0;
    label = "Koreksi";
  } else {
    return { ok: false, error: "Aksi tidak dikenali" };
  }

  team.score = Math.max(0, team.score + delta);
  team.correctCount = Math.max(0, team.correctCount + correctDelta);
  team.wrongCount = Math.max(0, team.wrongCount + wrongDelta);

  const histEntry = {
    id: Date.now() + "-" + Math.random().toString(16).slice(2, 7),
    teamId: team.id,
    teamName: team.name,
    teamColor: team.color,
    label,
    delta,
    correctDelta,
    wrongDelta,
    newScore: team.score,
    round: room.round,
    time: new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
  };

  room.history.unshift(histEntry);
  if (room.history.length > 200) room.history.pop();
  room.undoStack.push({ teamId: team.id, delta, correctDelta, wrongDelta, historyId: histEntry.id });
  if (room.undoStack.length > 100) room.undoStack.shift();
  room.redoStack = [];

  broadcastRoom(room, {
    type: result === "correct" ? "correct" : result === "fix" ? "fix" : "wrong",
    teamId: team.id,
    delta,
    label
  });

  return { ok: true };
}

function getLanIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === "IPv4" && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 256 * 1024) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data));
}

function serveFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Halaman tidak ditemukan");
      return;
    }
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store"
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = urlObj.pathname;

  // Static pages
  if (req.method === "GET") {
    if (pathname === "/" || pathname === "/simulasi") {
      return serveFile(res, path.join(PUBLIC_DIR, "simulasi.html"), "text/html; charset=utf-8");
    }
    if (pathname === "/host") {
      return serveFile(res, path.join(PUBLIC_DIR, "host.html"), "text/html; charset=utf-8");
    }
    if (pathname === "/peserta") {
      return serveFile(res, path.join(PUBLIC_DIR, "peserta.html"), "text/html; charset=utf-8");
    }

    if (pathname === "/api/info") {
      const hostHeader = req.headers.host || `localhost:${PORT}`;
      const isLocal = hostHeader.startsWith("localhost") || hostHeader.startsWith("127.0.0.1");
      const lanIps = getLanIps();
      const proto = req.headers["x-forwarded-proto"] || "http";
      const publicOrigin = isLocal && lanIps.length > 0
        ? `http://${lanIps[0]}:${PORT}`
        : `${proto}://${hostHeader}`;
      return sendJson(res, 200, {
        port: PORT,
        lanIps,
        publicOrigin,
        hostOrigin: `${proto}://${hostHeader}`
      });
    }

    if (pathname === "/api/state") {
      const room = getRoom(urlObj.searchParams.get("room"));
      return sendJson(res, 200, serializeRoom(room));
    }

    if (pathname === "/api/events") {
      const room = getRoom(urlObj.searchParams.get("room"));
      const role = urlObj.searchParams.get("role") === "peserta" ? "peserta" : "host";
      const teamId = Number(urlObj.searchParams.get("teamId")) || 0;
      const clientId = urlObj.searchParams.get("clientId") || ("c-" + Date.now() + "-" + Math.random().toString(16).slice(2, 7));

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no"
      });
      res.write(`retry: 1500\n\n`);

      room.clients.set(clientId, { res, role, teamId });

      // Send immediate state to everyone if a participant joined, else just to this client
      if (role === "peserta" && teamId >= 1 && teamId <= 9) {
        broadcastRoom(room, { type: "join", teamId });
      } else {
        res.write(`event: state\ndata: ${JSON.stringify(serializeRoom(room))}\n\n`);
      }

      const heartbeat = setInterval(() => {
        try {
          res.write(`: ping\n\n`);
        } catch {
          clearInterval(heartbeat);
        }
      }, 15000);

      req.on("close", () => {
        clearInterval(heartbeat);
        const existed = room.clients.get(clientId);
        room.clients.delete(clientId);
        if (existed && existed.role === "peserta") {
          broadcastRoom(room, { type: "leave", teamId: existed.teamId });
        }
      });
      return;
    }
  }

  // POST API routes
  if (req.method === "POST") {
    const body = await readJsonBody(req);
    const room = getRoom(body.room || urlObj.searchParams.get("room"));

    if (pathname === "/api/buzz") {
      const out = handleBuzz(room, body.teamId);
      return sendJson(res, out.ok ? 200 : 400, out);
    }

    if (pathname === "/api/host/open") {
      clearSimTimers(room);
      room.buzzerState = "open";
      room.openedAt = performance.now();
      room.buzzQueue = [];
      room.activeResponderIndex = 0;
      room.teams.forEach((t) => (t.lockedOut = false));
      broadcastRoom(room, { type: "open" });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/host/lock") {
      clearSimTimers(room);
      room.buzzerState = "locked";
      room.buzzQueue = [];
      room.activeResponderIndex = 0;
      room.teams.forEach((t) => (t.lockedOut = false));
      broadcastRoom(room, { type: "lock" });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/host/judge") {
      const out = handleJudge(room, body.teamId, body.result);
      return sendJson(res, out.ok ? 200 : 400, out);
    }

    if (pathname === "/api/host/settings") {
      if (typeof body.eventTitle === "string") room.eventTitle = body.eventTitle.slice(0, 60);
      if (typeof body.round === "string") room.round = body.round.slice(0, 30);
      if (body.correctPoints !== undefined) {
        const val = Math.trunc(Number(body.correctPoints));
        if (Number.isFinite(val) && val >= 1 && val <= 1000) room.correctPoints = val;
      }
      if (body.team && body.team.id) {
        const t = room.teams.find((x) => x.id === Number(body.team.id));
        if (t) {
          if (typeof body.team.name === "string" && body.team.name.trim()) t.name = body.team.name.trim().slice(0, 32);
          if (typeof body.team.badge === "string" && body.team.badge.trim()) t.badge = body.team.badge.trim().slice(0, 3);
          if (typeof body.team.color === "string" && /^#[0-9a-fA-F]{6}$/.test(body.team.color)) t.color = body.team.color;
        }
      }
      broadcastRoom(room, { type: "settings" });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/host/undo") {
      const last = room.undoStack.pop();
      if (!last) return sendJson(res, 200, { ok: false });
      const team = room.teams.find((t) => t.id === last.teamId);
      if (team) {
        team.score = Math.max(0, team.score - (last.delta || 0));
        team.correctCount = Math.max(0, team.correctCount - (last.correctDelta || 0));
        team.wrongCount = Math.max(0, team.wrongCount - (last.wrongDelta || 0));
      }
      const idx = room.history.findIndex((h) => h.id === last.historyId);
      const removedEntry = idx !== -1 ? room.history.splice(idx, 1)[0] : null;
      room.redoStack.push({ ...last, removedEntry });
      broadcastRoom(room, { type: "undo", teamId: last.teamId });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/host/redo") {
      const next = room.redoStack.pop();
      if (!next) return sendJson(res, 200, { ok: false });
      const team = room.teams.find((t) => t.id === next.teamId);
      if (team) {
        team.score = Math.max(0, team.score + (next.delta || 0));
        team.correctCount = Math.max(0, team.correctCount + (next.correctDelta || 0));
        team.wrongCount = Math.max(0, team.wrongCount + (next.wrongDelta || 0));
      }
      if (next.removedEntry) room.history.unshift(next.removedEntry);
      room.undoStack.push({
        teamId: next.teamId,
        delta: next.delta,
        correctDelta: next.correctDelta,
        wrongDelta: next.wrongDelta,
        historyId: next.historyId
      });
      broadcastRoom(room, { type: "redo", teamId: next.teamId });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/host/reset-scores") {
      clearSimTimers(room);
      room.teams.forEach((t) => {
        t.score = 0;
        t.correctCount = 0;
        t.wrongCount = 0;
        t.lockedOut = false;
      });
      room.history = [];
      room.undoStack = [];
      room.redoStack = [];
      room.buzzerState = "locked";
      room.buzzQueue = [];
      room.activeResponderIndex = 0;
      broadcastRoom(room, { type: "reset" });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/sim/race") {
      clearSimTimers(room);
      room.buzzerState = "open";
      room.openedAt = performance.now();
      room.buzzQueue = [];
      room.activeResponderIndex = 0;
      room.teams.forEach((t) => (t.lockedOut = false));
      broadcastRoom(room, { type: "open" });

      // Pick 4 to 6 random teams to race with realistic staggered ms delays
      const shuffled = [1, 2, 3, 4, 5, 6, 7, 8, 9].sort(() => Math.random() - 0.5);
      const count = 4 + Math.floor(Math.random() * 3);
      const racers = shuffled.slice(0, count);
      let accDelay = 260 + Math.floor(Math.random() * 220);

      racers.forEach((tid, idx) => {
        if (idx > 0) accDelay += 70 + Math.floor(Math.random() * 190);
        const timer = setTimeout(() => {
          if (room.buzzerState === "open") {
            handleBuzz(room, tid);
          }
        }, accDelay);
        room.simTimers.push(timer);
      });

      return sendJson(res, 200, { ok: true, racers });
    }
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(PORT, "0.0.0.0", () => {
  const ips = getLanIps();
  console.log("====================================================");
  console.log("  CERDAS CERMAT ONLINE — PAPAN SKOR + BEL REBUTAN");
  console.log("====================================================");
  console.log(`  Simulasi (1 Layar) : http://localhost:${PORT}/simulasi`);
  console.log(`  Layar Panitia      : http://localhost:${PORT}/host`);
  console.log(`  Layar HP Peserta   : http://localhost:${PORT}/peserta`);
  if (ips.length > 0) {
    console.log(`  Akses dari HP WiFi : http://${ips[0]}:${PORT}/peserta`);
  }
  console.log("====================================================");
});
