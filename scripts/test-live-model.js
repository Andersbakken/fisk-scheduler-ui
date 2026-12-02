#!/usr/bin/env node
// Unit tests for src/app/live/live-model.ts. The model is plain TypeScript, so
// this transpiles it with the project's typescript and runs it under node,
// without needing a browser or the karma setup.
//
//   node scripts/test-live-model.js

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ts = require("typescript");

const src = path.join(__dirname, "..", "src", "app", "live", "live-model.ts");
const out = ts.transpileModule(fs.readFileSync(src, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
}).outputText;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "live-model-"));
const file = path.join(tmp, "live-model.js");
fs.writeFileSync(file, out);
// The transpiled file lives in a temp dir; let it resolve seedrandom from here.
process.env.NODE_PATH = path.join(__dirname, "..", "node_modules");
require("module").Module._initPaths();
const { LiveModel, Palette, parseClientName } = require(file);

const T0 = 1700000000000;
const client = { name: "ci", hostname: "ci-host", ip: "10.1.0.1", user: "jenkins" };
const other = { name: "dev", hostname: "dev-host", ip: "10.1.0.2", user: "me" };
let created = 0;

function builder(extra) {
    return Object.assign({ type: "builderAdded", ip: "10.0.0.1", port: 8096, name: "b1", hostname: "", slots: 4,
                           created: `c${++created}`, labels: [], npmVersion: "5.0.24" }, extra);
}

function model() {
    const m = new LiveModel();
    const events = [];
    m.onEvent(e => events.push(e));
    return { m, events };
}

function sched(m, id, b, extra, cl, t) {
    m.handle(Object.assign({ type: "jobScheduled", id, client: cl || client, sourcePath: `/src/f${id}.cpp`,
                             builder: { ip: b.ip, port: b.port, name: b.name, hostname: b.hostname, id: b.id } }, extra), t);
}

const tests = [];
function test(name, fn) {
    tests.push({ name, fn });
}

test("scheduled then cache hit", () => {
    const { m, events } = model();
    const b = builder();
    m.handle(b, T0);
    sched(m, 1, b, { objectCache: true }, client, T0);
    const lb = m.sortedBuilders()[0];
    assert.strictEqual(m.scheduledCount, 1);
    assert.strictEqual(lb.cells[0].id, 1);
    m.handle({ type: "cacheHit", id: 1, client, sourcePath: "/src/f1.cpp", builder: { ip: b.ip, port: b.port }, cacheHits: 10 }, T0 + 20);
    assert.strictEqual(m.jobs.size, 0);
    assert.strictEqual(lb.cells[0], undefined);
    assert.strictEqual(lb.cellFx[0].outcome, "hit");
    assert.strictEqual(lb.totalHits, 1);
    assert.strictEqual(m.sessionHits, 1);
    assert.strictEqual(m.prediction.hits, 1);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].outcome, "hit");
    assert.strictEqual(events[0].cell, 0);
    const c = m.sortedClients()[0];
    assert.strictEqual(c.totalHits, 1);
    assert.strictEqual(c.scheduled, 0);
    assert.strictEqual(m.stats.cacheHits, 10);
    assert.strictEqual(m.stats.client, undefined, "job fields must not leak into stats");
});

test("scheduled, started, finished", () => {
    const { m, events } = model();
    const b = builder();
    m.handle(b, T0);
    sched(m, 1, b, { objectCache: false }, client, T0);
    m.handle({ type: "jobStarted", id: 1, client, builder: { ip: b.ip, port: b.port } }, T0 + 100);
    const c = m.sortedClients()[0];
    assert.strictEqual(c.compiling, 1);
    // Compiles count toward hit rates when they start, like hits do.
    assert.strictEqual(c.totalCompiles, 1);
    assert.strictEqual(m.sessionStarted, 1);
    assert.strictEqual(c.scheduled, 0);
    assert.strictEqual(m.compilingCount, 1);
    m.handle({ type: "jobFinished", id: 1, compileDuration: 1500, cacheHits: 0 }, T0 + 1600);
    assert.strictEqual(c.compiling, 0);
    assert.strictEqual(c.totalCompiles, 1);
    assert.strictEqual(events[0].outcome, "compiled");
    assert.strictEqual(events[0].duration, 1500);
    const w = m.windowStats(60, T0 + 2000);
    assert.strictEqual(w.started, 1);
    assert.strictEqual(w.compiled, 1);
    assert.strictEqual(w.avgCompileMs, 1500);
    assert.strictEqual(w.avgWaitMs, 100);
    assert.strictEqual(m.prediction.misses, 0);
});

test("routed for cache but compiled counts as a prediction miss", () => {
    const { m } = model();
    const b = builder();
    m.handle(b, T0);
    sched(m, 1, b, { objectCache: true }, client, T0);
    m.handle({ type: "jobStarted", id: 1, client, builder: { ip: b.ip, port: b.port } }, T0 + 10);
    assert.strictEqual(m.prediction.misses, 1);
    assert.ok(m.hasPredictions);
});

test("old schedulers: no objectCache means no predictions", () => {
    const { m } = model();
    const b = builder();
    m.handle(b, T0);
    sched(m, 1, b, {}, client, T0);
    m.handle({ type: "cacheHit", id: 1, client, builder: { ip: b.ip, port: b.port } }, T0 + 10);
    assert.ok(!m.hasPredictions);
    assert.deepStrictEqual(m.prediction, { hits: 0, misses: 0, unpredictedHits: 0 });
});

test("jobReleased without a result drops the job after the grace period", () => {
    const { m, events } = model();
    const b = builder();
    m.handle(b, T0);
    sched(m, 1, b, {}, client, T0);
    m.handle({ type: "jobReleased", id: 1, reason: "" }, T0 + 50);
    m.tick(T0 + 1000);
    assert.strictEqual(m.jobs.size, 1, "still within grace");
    m.tick(T0 + 4000);
    assert.strictEqual(m.jobs.size, 0);
    assert.strictEqual(m.sessionDropped, 1);
    assert.strictEqual(events.length, 0, "drops are not outcomes");
    assert.strictEqual(m.sortedClients()[0].scheduled, 0);
    assert.strictEqual(m.sortedBuilders()[0].cells[0], undefined);
});

test("jobReleased racing ahead of the cache hit still counts the hit", () => {
    const { m, events } = model();
    const b = builder();
    m.handle(b, T0);
    sched(m, 1, b, {}, client, T0);
    m.handle({ type: "jobReleased", id: 1, reason: "cachehit" }, T0 + 10);
    m.tick(T0 + 500);
    m.handle({ type: "cacheHit", id: 1, client, builder: { ip: b.ip, port: b.port } }, T0 + 600);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].outcome, "hit");
    assert.strictEqual(m.sessionDropped, 0);
});

test("never started jobs time out without jobReleased", () => {
    const { m } = model();
    const b = builder();
    m.handle(b, T0);
    sched(m, 1, b, {}, client, T0);
    m.tick(T0 + 30000);
    assert.strictEqual(m.jobs.size, 1);
    m.tick(T0 + 61000);
    assert.strictEqual(m.jobs.size, 0);
    assert.strictEqual(m.sessionDropped, 1);
});

test("builders sharing ip:port without ids are merged", () => {
    const { m } = model();
    const a = builder({ name: "r" }), b = builder({ name: "r" });
    m.handle(a, T0);
    m.handle(b, T0);
    // A repeated sendInfo must not add members.
    m.handle(Object.assign({}, a), T0);
    const list = m.sortedBuilders();
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].members.size, 2);
    assert.strictEqual(list[0].slots, 8);
    assert.strictEqual(m.capacity, 8);
    assert.strictEqual(list[0].displayName, "r x2");
    m.handle(Object.assign({}, a, { type: "builderRemoved" }), T0);
    assert.strictEqual(m.sortedBuilders()[0].slots, 4);
    assert.strictEqual(m.sortedBuilders()[0].displayName, "r");
    m.handle(Object.assign({}, b, { type: "builderRemoved" }), T0);
    assert.strictEqual(m.builders.size, 0);
});

test("builder ids keep same-address builders apart", () => {
    const { m } = model();
    const a = builder({ id: 1, name: "r" }), b = builder({ id: 2, name: "r" });
    m.handle(a, T0);
    m.handle(b, T0);
    assert.strictEqual(m.builders.size, 2);
    sched(m, 1, b, {}, client, T0);
    const second = m.builders.get("#2");
    assert.strictEqual(second.cells[0].id, 1);
    assert.strictEqual(m.builders.get("#1").cells[0], undefined);
    // Duplicate names fall back to the address.
    assert.strictEqual(second.displayName, "10.0.0.1");
});

test("builders with ids are removed by id alone", () => {
    const { m } = model();
    m.handle(builder({ id: 7 }), T0);
    // created differing between add and remove must not keep it around.
    m.handle(builder({ id: 7, type: "builderRemoved" }), T0);
    assert.strictEqual(m.builders.size, 0);
    // Reconnecting gets a new id; the old one must not linger next to it.
    m.handle(builder({ id: 8 }), T0);
    assert.strictEqual(m.builders.size, 1);
    assert.ok(m.builders.has("#8"));
});

test("jobStarted without builder ip is matched by port and hostname", () => {
    const { m } = model();
    m.handle(builder({ ip: "10.0.0.1", hostname: "h1", name: "x1" }), T0);
    m.handle(builder({ ip: "10.0.0.2", hostname: "h2", name: "x2" }), T0);
    m.handle({ type: "jobStarted", id: 5, client, builder: { port: 8096, hostname: "h2" } }, T0);
    assert.strictEqual(m.builders.get("10.0.0.2:8096").cells[0].id, 5);
    assert.strictEqual(m.compilingCount, 1);
});

test("jobs beyond the slot count queue and get promoted", () => {
    const { m } = model();
    const b = builder({ slots: 2 });
    m.handle(b, T0);
    sched(m, 1, b, {}, client, T0);
    sched(m, 2, b, {}, client, T0);
    sched(m, 3, b, {}, client, T0);
    const lb = m.sortedBuilders()[0];
    assert.strictEqual(lb.overflow.length, 1);
    m.handle({ type: "cacheHit", id: 1, client, builder: { ip: b.ip, port: b.port } }, T0 + 5);
    assert.strictEqual(lb.overflow.length, 0);
    assert.strictEqual(lb.cells[0].id, 3);
    assert.strictEqual(lb.cells[0].cell, 0);
});

test("removing a builder releases its jobs", () => {
    const { m } = model();
    const b = builder();
    m.handle(b, T0);
    sched(m, 1, b, {}, client, T0);
    sched(m, 2, b, {}, other, T0);
    m.handle({ type: "jobStarted", id: 2, client: other, builder: { ip: b.ip, port: b.port } }, T0);
    m.handle(Object.assign({}, b, { type: "builderRemoved" }), T0);
    assert.strictEqual(m.jobs.size, 0);
    m.clients.forEach(c => {
        assert.strictEqual(c.scheduled, 0);
        assert.strictEqual(c.compiling, 0);
        assert.strictEqual(c.jobs.size, 0);
    });
    // Late messages for those jobs are harmless.
    m.handle({ type: "jobFinished", id: 2, compileDuration: 10 }, T0 + 1);
    assert.strictEqual(m.sessionCompiles, 1);
});

test("concurrent clients get distinct colors", () => {
    const { m } = model();
    const b = builder({ slots: 64 });
    m.handle(b, T0);
    for (let i = 0; i < 12; ++i)
        sched(m, i + 1, b, {}, { name: `client${i}`, hostname: `h${i}`, ip: `10.9.0.${i}`, user: "u" }, T0);
    const colors = new Set(m.sortedClients().map(c => c.color));
    assert.strictEqual(colors.size, 12);
    assert.ok(!colors.has(Palette.hit) && !colors.has(Palette.fail) && !colors.has(Palette.queued));
});

test("history samples per client and outcome", () => {
    const { m } = model();
    const b = builder();
    m.handle(b, T0);
    m.tick(T0);
    sched(m, 1, b, {}, client, T0 + 10);
    m.handle({ type: "jobStarted", id: 1, client, builder: { ip: b.ip, port: b.port } }, T0 + 20);
    sched(m, 2, b, {}, client, T0 + 30);
    m.handle({ type: "cacheHit", id: 2, client, builder: { ip: b.ip, port: b.port } }, T0 + 40);
    m.tick(T0 + 600);
    const s = m.history[m.history.length - 1];
    assert.strictEqual(s.hits, 1);
    assert.strictEqual(s.capacity, 4);
    assert.strictEqual(s.compiling.get(m.sortedClients()[0]), 1);
});

test("hit rates count compiles when they start", () => {
    const { m } = model();
    const b = builder({ slots: 8 });
    m.handle(b, T0);
    // One hit and one compile that is still running: 50%, not 100%.
    sched(m, 1, b, {}, client, T0);
    m.handle({ type: "cacheHit", id: 1, client, builder: { ip: b.ip, port: b.port } }, T0 + 20);
    sched(m, 2, b, {}, client, T0);
    m.handle({ type: "jobStarted", id: 2, client, builder: { ip: b.ip, port: b.port } }, T0 + 80);
    const c = m.sortedClients()[0];
    const lb = m.sortedBuilders()[0];
    assert.strictEqual(c.totalHits / (c.totalHits + c.totalCompiles), 0.5);
    assert.strictEqual(lb.totalHits / (lb.totalHits + lb.totalCompiles), 0.5);
    assert.strictEqual(m.sessionHits / (m.sessionHits + m.sessionStarted), 0.5);
    const w = m.windowStats(60, T0 + 100);
    assert.strictEqual(w.hitRate, 0.5);
    // Finishing it must not count it again.
    m.handle({ type: "jobFinished", id: 2, compileDuration: 5000 }, T0 + 5000);
    assert.strictEqual(c.totalCompiles, 1);
    assert.strictEqual(lb.totalCompiles, 1);
});

test("clients sharing a name get their host appended", () => {
    const { m } = model();
    const b = builder({ slots: 8 });
    m.handle(b, T0);
    const agent = (id, ip) => ({ name: "-Release", hostname: `ci-agent-nrdp-i-${id}`, ip, user: "jenkins" });
    sched(m, 1, b, {}, agent("0aa", "10.2.0.1"), T0);
    assert.strictEqual(m.sortedClients()[0].displayName, "dev:jenkins-Release");
    sched(m, 2, b, {}, agent("0bb", "10.2.0.2"), T0);
    assert.deepStrictEqual(m.sortedClients().map(c => c.displayName),
                           ["dev:jenkins-Release @0aa", "dev:jenkins-Release @0bb"]);
    // Same host name on two ips falls back to the ip.
    sched(m, 3, b, {}, { name: "x", hostname: "", ip: "10.3.0.1", user: "u" }, T0);
    sched(m, 4, b, {}, { name: "x", hostname: "", ip: "10.3.0.2", user: "u" }, T0);
    const xs = m.sortedClients().filter(c => c.baseName === "x").map(c => c.displayName);
    assert.deepStrictEqual(xs, ["x @10.3.0.1", "x @10.3.0.2"]);
});

test("client names", () => {
    assert.deepStrictEqual(parseClientName({ name: "{\"name\":\"ci #1\",\"href\":\"http://x\"}" }), { name: "ci #1", url: "http://x" });
    assert.deepStrictEqual(parseClientName({ name: "box", hostname: "box", user: "me" }), { name: "dev:me@box" });
    assert.deepStrictEqual(parseClientName({ name: "-tag", hostname: "box", user: "me" }), { name: "dev:me-tag" });
    assert.deepStrictEqual(parseClientName({ name: "", hostname: "", ip: "1.2.3.4" }), { name: "1.2.3.4" });
    assert.deepStrictEqual(parseClientName({ name: "{not json" }), { name: "{not json" });
});

let failed = 0;
for (const t of tests) {
    try {
        t.fn();
        console.log(`ok   ${t.name}`);
    } catch (err) {
        ++failed;
        console.log(`FAIL ${t.name}\n     ${err.stack.split("\n").slice(0, 3).join("\n     ")}`);
    }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
