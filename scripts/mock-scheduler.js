#!/usr/bin/env node
// Development helper: serves the built UI and fakes a fisk scheduler monitor
// socket so the visualizations can be worked on without a real build farm.
//
//   npm run build -- --configuration development
//   node scripts/mock-scheduler.js [--port 18097] [--root dist/ui/browser]
//   open http://localhost:18097/
//
// The default port stays clear of a real scheduler's 8097/8098 so both can
// run on the same machine.
//
// With --replay FILE it instead plays back a recording made against a real
// scheduler (one {"t": ms, "m": message} JSON object per line), looping:
//   node scripts/mock-scheduler.js --record ws://scheduler:8097 --seconds 120 > farm.jsonl
//   node scripts/mock-scheduler.js --replay farm.jsonl
//
// It emits the same message sequence the scheduler does:
//   jobScheduled -> cacheHit
//   jobScheduled -> jobStarted -> jobFinished | jobAborted
// plus builderAdded/builderRemoved churn and stats.

const http = require("http");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

function arg(name, def) {
    const idx = process.argv.indexOf(`--${name}`);
    return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : def;
}

const port = parseInt(arg("port", "18097"));
const root = path.resolve(arg("root", path.join(__dirname, "..", "dist", "ui", "browser")));
const speed = parseFloat(arg("speed", "1"));
const replayFile = arg("replay");
// --legacy: behave like schedulers before builder ids, objectCache and jobReleased.
const legacy = process.argv.includes("--legacy");
const recordUrl = arg("record");

if (recordUrl) {
    // Passive: a monitor connection only receives, besides asking for sendInfo.
    const ws = new WebSocket(recordUrl.replace(/\/$/, "") + "/monitor");
    ws.on("open", () => ws.send(JSON.stringify({ type: "sendInfo" })));
    ws.on("message", m => process.stdout.write(JSON.stringify({ t: Date.now(), m: JSON.parse(m.toString()) }) + "\n"));
    ws.on("error", e => { console.error(e.message); process.exit(1); });
    setTimeout(() => { ws.close(); process.exit(0); }, parseFloat(arg("seconds", "60")) * 1000);
    return;
}

const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".json": "application/json" };

const server = http.createServer((req, res) => {
    let file = decodeURIComponent(req.url.split("?")[0]);
    if (file === "/" || !path.extname(file))
        file = "/index.html";
    const full = path.join(root, file);
    if (!full.startsWith(root)) {
        res.writeHead(403);
        res.end();
        return;
    }
    fs.readFile(full, (err, data) => {
        if (err) {
            res.writeHead(404);
            res.end();
            return;
        }
        res.writeHead(200, { "Content-Type": mime[path.extname(full)] || "application/octet-stream" });
        res.end(data);
    });
});

const wss = new WebSocket.Server({ server, path: "/monitor" });
const monitors = new Set();

function broadcast(msg) {
    const text = JSON.stringify(msg);
    monitors.forEach(ws => {
        if (ws.readyState === WebSocket.OPEN)
            ws.send(text);
    });
}

// ---------------------------------------------------------------- the farm

const builders = [];
const slotChoices = [16, 24, 32, 32, 48, 64];
for (let i = 0; i < 12; ++i) {
    builders.push({
        id: i + 1,
        ip: `10.0.0.${10 + i}`,
        port: 8096,
        name: `build-${("0" + (i + 1)).slice(-2)}`,
        hostname: `build-${("0" + (i + 1)).slice(-2)}.example.com`,
        slots: slotChoices[i % slotChoices.length],
        active: 0,
        online: true,
        jobsPerformed: 0,
        labels: i % 4 === 0 ? ["fast"] : []
    });
}

function builderInfo(b, type) {
    return {
        type, id: legacy ? undefined : b.id, created: b.created, ip: b.ip, name: b.name, hostname: b.hostname, slots: b.slots, port: b.port,
        jobsPerformed: b.jobsPerformed, compileSpeed: 0, uploadSpeed: 0, system: "Linux x86_64",
        npmVersion: "5.0.24", environments: ["abc123"], labels: b.labels
    };
}

const clients = [
    { name: JSON.stringify({ name: "nrdp-ci #4512", href: "https://jenkins.example.com/job/nrdp/4512" }), hostname: "ci-agent-1", ip: "10.1.0.5", user: "jenkins", hitRate: 0.7, concurrency: 96 },
    { name: JSON.stringify({ name: "nrdp-pr #881", href: "https://jenkins.example.com/job/nrdp-pr/881" }), hostname: "ci-agent-2", ip: "10.1.0.6", user: "jenkins", hitRate: 0.45, concurrency: 64 },
    { name: "devbox-anders", hostname: "devbox-anders", ip: "10.2.0.11", user: "abakken", hitRate: 0.2, concurrency: 48 },
    { name: "-gibbon", hostname: "laptop-kim", ip: "10.2.0.12", user: "kim", hitRate: 0.05, concurrency: 24 },
    { name: "webgpu-nightly", hostname: "ci-agent-3", ip: "10.1.0.7", user: "jenkins", hitRate: 0.9, concurrency: 128 },
    { name: "devbox-sam", hostname: "devbox-sam", ip: "10.2.0.14", user: "sam", hitRate: 0.35, concurrency: 32 }
];
const files = ["src/gibbon/Widget.cpp", "src/nrdbase/Thread.cpp", "src/net/HttpClient.cpp", "src/media/Decoder.cpp",
    "src/js/Bindings.cpp", "src/webgpu/Device.cpp", "src/webgpu/Queue.cpp", "src/ui/Layout.cpp", "src/base/Log.cpp",
    "src/dpi/Platform.cpp", "3rdparty/skia/src/core/SkCanvas.cpp", "3rdparty/v8/src/heap/heap.cc"];

const now = () => Date.now();
clients.forEach((c, i) => {
    c.inflight = 0;
    c.building = i < 3;
    c.phaseEnd = now() + (5000 + Math.random() * 30000) / speed;
});

let jobId = 0;
const stats = { jobs: 0, jobsFailed: 0, jobsScheduled: 0, jobsFinished: 0, jobsStarted: 0, cacheHits: 0 };

function statsFields() {
    stats.jobs = stats.jobsFailed + stats.jobsFinished + stats.cacheHits;
    return Object.assign({}, stats);
}

function pickBuilder() {
    let best;
    builders.forEach(b => {
        if (!b.online)
            return;
        const score = b.slots - b.active;
        if (!best || score > best.slots - best.active)
            best = b;
    });
    return best;
}

function capacity() {
    return builders.reduce((a, b) => a + (b.online ? b.slots : 0), 0);
}

function inflightTotal() {
    return builders.reduce((a, b) => a + (b.online ? b.active : 0), 0);
}

function after(ms, fn) {
    setTimeout(fn, ms / speed);
}

function scheduleJob(c) {
    const b = pickBuilder();
    if (!b)
        return false;
    const id = ++jobId;
    const sourcePath = "/home/" + c.user + "/dev/nrdp/" + files[Math.floor(Math.random() * files.length)];
    const clientInfo = { name: c.name, hostname: c.hostname, ip: c.ip, user: c.user };
    ++b.active;
    ++c.inflight;
    ++stats.jobsScheduled;
    // Decide up front, like the scheduler routing to a builder that has it cached.
    const willHit = Math.random() < c.hitRate;
    const stale = willHit && Math.random() < 0.03;
    const routedForCache = willHit || Math.random() < 0.01;
    const builderRef = { id: legacy ? undefined : b.id, hostname: b.hostname, ip: b.ip, name: b.name, port: b.port, labels: b.labels };
    const scheduled = { type: "jobScheduled", client: clientInfo, sourcePath, id, builder: builderRef };
    if (!legacy)
        scheduled.objectCache = routedForCache;
    broadcast(scheduled);
    const epoch = b.epoch;
    const release = () => {
        if (b.epoch === epoch)
            --b.active;
        --c.inflight;
    };

    // Waiting for upload, or queued behind other jobs on an oversubscribed builder.
    const wait = 30 + Math.random() * 250 + Math.max(0, b.active - b.slots) * 300;
    after(wait, () => {
        if (b.epoch !== epoch) {
            release();
            return;
        }
        if (Math.random() < 0.005) {
            // Client gave up / compiled locally; only jobReleased tells.
            release();
            released(id, "");
            return;
        }
        if (willHit && !stale) {
            ++stats.cacheHits;
            release();
            broadcast(Object.assign({ type: "cacheHit", client: clientInfo, sourcePath, sha1: "deadbeef", id,
                                      builder: builderRef }, statsFields()));
            released(id, "cachehit");
            return;
        }
        ++stats.jobsStarted;
        // The builder's own ip comes from a header that may be missing.
        const started = { type: "jobStarted", client: clientInfo, sourcePath, id,
                          builder: { id: builderRef.id, hostname: b.hostname, name: b.name, port: b.port } };
        if (!legacy || Math.random() < 0.8)
            started.builder.ip = b.ip;
        broadcast(started);
        const duration = Math.exp(Math.log(1500) + (Math.random() + Math.random() + Math.random() - 1.5) * 1.4);
        after(duration, () => {
            release();
            if (b.epoch !== epoch)
                return;
            ++b.jobsPerformed;
            if (Math.random() < 0.015) {
                ++stats.jobsFailed;
                broadcast({ type: "jobAborted", id });
                released(id, "builderd");
                return;
            }
            ++stats.jobsFinished;
            broadcast(Object.assign({ type: "jobFinished", id, cppSize: 400000 + Math.random() * 3000000,
                                      compileDuration: Math.round(duration), uploadDuration: Math.round(wait) }, statsFields()));
            released(id, "builderd");
        });
    });
    return true;
}

builders.forEach(b => { b.epoch = 0; b.created = new Date(Date.now() - b.id * 1000).toString(); });

function released(id, reason) {
    if (!legacy)
        after(Math.random() * 60, () => broadcast({ type: "jobReleased", id, reason }));
}

setInterval(() => {
    const t = now();
    clients.forEach(c => {
        if (t > c.phaseEnd) {
            c.building = !c.building;
            c.phaseEnd = t + (c.building ? 20000 + Math.random() * 60000 : 5000 + Math.random() * 25000) / speed;
        }
        if (!c.building)
            return;
        let budget = 3;
        while (budget-- > 0 && c.inflight < c.concurrency && inflightTotal() < capacity() * 1.02) {
            if (!scheduleJob(c))
                break;
        }
    });
}, 25);

// Builder churn: take one offline now and then and bring it back.
setInterval(() => {
    const online = builders.filter(b => b.online);
    if (online.length < 9)
        return;
    const b = online[Math.floor(Math.random() * online.length)];
    b.online = false;
    b.active = 0;
    ++b.epoch;
    broadcast(builderInfo(b, "builderRemoved"));
    after(8000 + Math.random() * 8000, () => {
        b.online = true;
        b.created = new Date().toString();
        if (!legacy)
            b.id += 100;
        broadcast(builderInfo(b, "builderAdded"));
    });
}, 45000 / speed);

function replay(ws) {
    const lines = fs.readFileSync(replayFile, "utf8").split("\n").filter(l => l).map(l => JSON.parse(l));
    const isInfo = m => m.type === "builderAdded" || m.type === "stats" || m.type === "schedulerInfo";
    let first = 0;
    while (first < lines.length && isInfo(lines[first].m))
        ++first;
    const info = lines.slice(0, first).map(l => l.m);
    const stream = lines.slice(first);
    if (!stream.length)
        return;
    const span = stream[stream.length - 1].t - stream[0].t + 1000;
    let idx = 0, loop = 0, base = 0;
    let timer;
    ws.on("message", data => {
        if (JSON.parse(data).type !== "sendInfo")
            return;
        info.forEach(m => ws.send(JSON.stringify(m)));
        base = Date.now();
        clearInterval(timer);
        timer = setInterval(() => {
            const elapsed = (Date.now() - base) * speed;
            while (ws.readyState === WebSocket.OPEN) {
                const l = stream[idx];
                if (l.t - stream[0].t + loop * span > elapsed)
                    break;
                // Keep job ids unique across loops.
                const m = Object.assign({}, l.m);
                if (typeof m.id === "number")
                    m.id += loop * 10000000;
                ws.send(JSON.stringify(m));
                if (++idx === stream.length) {
                    idx = 0;
                    ++loop;
                }
            }
        }, 10);
    });
    ws.on("close", () => clearInterval(timer));
}

wss.on("connection", ws => {
    if (replayFile) {
        replay(ws);
        return;
    }
    monitors.add(ws);
    ws.on("close", () => monitors.delete(ws));
    ws.on("message", data => {
        let msg;
        try {
            msg = JSON.parse(data);
        } catch (e) {
            return;
        }
        if (msg.type === "sendInfo") {
            builders.forEach(b => { if (b.online) ws.send(JSON.stringify(builderInfo(b, "builderAdded"))); });
            ws.send(JSON.stringify(Object.assign({ type: "stats",
                                                   "Last hour": { activeJobs: 300, utilization: 0.9 },
                                                   Forever: { activeJobs: 400, utilization: 1 } }, statsFields())));
            ws.send(JSON.stringify({ type: "schedulerInfo", version: "5.0.24-mock" }));
        }
    });
});

if (replayFile) {
    // Nothing to simulate; stop the synthetic farm from scheduling anything.
    clients.forEach(c => c.building = false);
    clients.forEach(c => c.phaseEnd = Infinity);
    builders.forEach(b => b.online = false);
}

server.listen(port, () => {
    console.log(`mock scheduler on http://localhost:${port}/ serving ${root}` + (replayFile ? `, replaying ${replayFile}` : ""));
});
