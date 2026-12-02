// Pure data model for the live visualizer. It digests the scheduler monitor
// messages and keeps enough state around to render the current slot usage,
// a scrolling history and some windowed rates. No Angular in here on purpose.

import seedrandom from 'seedrandom';

export type JobState = "scheduled" | "compiling";
export type Outcome = "hit" | "compiled" | "failed" | "dropped";

export interface LiveClient {
    key: string;
    ip: string;
    name: string;
    hostname: string;
    user: string;
    // Name from the client, e.g. a CI job. Several machines can share one.
    baseName: string;
    // baseName plus enough of the host to tell same-named clients apart.
    displayName: string;
    url?: string;
    color: string;
    fg: string;
    jobs: Set<LiveJob>;
    compiling: number;
    scheduled: number;
    totalHits: number;
    // Counted when the compile starts, the same moment a hit is counted, so
    // hits / (hits + compiles) is not skewed by compiles still running.
    totalCompiles: number;
    totalFailures: number;
    firstSeen: number;
    lastActive: number;
    lastHit: number;
}

export interface LiveBuilder {
    key: string;
    ip: string;
    port: number;
    name: string;
    hostname: string;
    displayName: string;
    // Builders that share an ip:port without a scheduler-provided id can't be
    // told apart, so they are tracked as one entry with several members keyed
    // by their creation time.
    members: Map<string, number>;
    slots: number;
    labels: string[];
    npmVersion: string;
    system: string;
    created: string;
    environments: string[];
    cells: Array<LiveJob | undefined>;
    // Flash left behind in a slot when a job ends. The color is resolved when
    // drawing so a theme switch applies to it as well.
    cellFx: Array<{ outcome: Outcome; client: LiveClient; t: number } | undefined>;
    overflow: LiveJob[];
    totalHits: number;
    // Counted when the compile starts, the same moment a hit is counted, so
    // hits / (hits + compiles) is not skewed by compiles still running.
    totalCompiles: number;
    totalFailures: number;
    lastHit: number;
    added: number;
}

export interface LiveJob {
    id: number;
    state: JobState;
    client: LiveClient;
    builder?: LiveBuilder;
    cell: number;
    sourcePath: string;
    scheduledAt: number;
    startedAt?: number;
    // From jobScheduled.objectCache: the scheduler routed this job to a builder
    // that has the object cached. Undefined on schedulers that don't say.
    predictedHit?: boolean;
    releasedAt?: number;
}

export interface CachePrediction {
    hits: number;
    misses: number;
    unpredictedHits: number;
}

export interface LiveEvent {
    t: number;
    outcome: Outcome;
    client?: LiveClient;
    builder?: LiveBuilder;
    cell: number;
    sourcePath: string;
    duration?: number;
}

export interface Sample {
    t: number;
    capacity: number;
    scheduled: number;
    compiling: Map<LiveClient, number>;
    hits: number;
    compiled: number;
    failed: number;
}

interface Bucket {
    sec: number;
    hits: number;
    started: number;
    compiled: number;
    failed: number;
    compileMs: number;
    compileN: number;
    waitMs: number;
    waitN: number;
}

export interface WindowStats {
    seconds: number;
    hits: number;
    started: number;
    compiled: number;
    failed: number;
    hitRate: number;
    throughput: number;
    avgCompileMs: number;
    avgWaitMs: number;
}

export const SampleMs = 500;
const MaxHistoryMs = 30 * 60 * 1000;
const BucketCount = 15 * 60;
const ScheduledTimeoutMs = 60 * 1000;
const CompilingTimeoutMs = 20 * 60 * 1000;
const ClientIdleMs = 90 * 1000;
// After jobReleased we give the builder's own message (cacheHit, jobFinished,
// ...) this long to arrive over its separate connection before dropping the job.
const ReleaseGraceMs = 3000;
const MaxEvents = 200;

export class LiveModel {
    builders = new Map<string, LiveBuilder>();
    clients = new Map<string, LiveClient>();
    jobs = new Map<number, LiveJob>();
    history: Sample[] = [];
    events: LiveEvent[] = [];
    stats: any = undefined;
    schedulerVersion: string = undefined;
    sessionStart = Date.now();
    sessionHits = 0;
    sessionCompiles = 0;
    // Compiles started this session; the denominator for hit rates.
    sessionStarted = 0;
    sessionFailures = 0;
    sessionDropped = 0;
    compileMsEma = 0;
    prediction: CachePrediction = { hits: 0, misses: 0, unpredictedHits: 0 };
    hasPredictions = false;
    hasReleases = false;
    highlight: { name: string; fg: string; bg: string } = { name: "", fg: "", bg: "" };

    private listeners: Array<(e: LiveEvent) => void> = [];
    private buckets: Bucket[] = [];
    private pending = { hits: 0, compiled: 0, failed: 0 };
    private lastSample = 0;
    private sortedClientsCache: LiveClient[] = undefined;
    private sortedBuildersCache: LiveBuilder[] = undefined;

    onEvent(cb: (e: LiveEvent) => void): () => void {
        this.listeners.push(cb);
        return () => {
            const idx = this.listeners.indexOf(cb);
            if (idx !== -1)
                this.listeners.splice(idx, 1);
        };
    }

    reset(): void {
        this.builders.clear();
        this.clients.clear();
        this.jobs.clear();
        this.history = [];
        this.events = [];
        this.buckets = [];
        this.stats = undefined;
        this.pending = { hits: 0, compiled: 0, failed: 0 };
        this.sessionStart = Date.now();
        this.sessionHits = this.sessionCompiles = this.sessionStarted = this.sessionFailures = this.sessionDropped = 0;
        this.compileMsEma = 0;
        this.prediction = { hits: 0, misses: 0, unpredictedHits: 0 };
        this.hasPredictions = this.hasReleases = false;
        this.invalidate();
    }

    get capacity(): number {
        let ret = 0;
        this.builders.forEach(b => ret += b.slots);
        return ret;
    }

    get scheduledCount(): number {
        let ret = 0;
        this.jobs.forEach(j => { if (j.state === "scheduled") ++ret; });
        return ret;
    }

    get compilingCount(): number {
        return this.jobs.size - this.scheduledCount;
    }

    sortedClients(): LiveClient[] {
        if (!this.sortedClientsCache) {
            this.sortedClientsCache = Array.from(this.clients.values()).sort((a, b) => a.displayName.localeCompare(b.displayName));
        }
        return this.sortedClientsCache;
    }

    sortedBuilders(): LiveBuilder[] {
        if (!this.sortedBuildersCache) {
            this.sortedBuildersCache = Array.from(this.builders.values()).sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { numeric: true }));
        }
        return this.sortedBuildersCache;
    }

    setHighlight(name: string, fg: string, bg: string): void {
        this.highlight = { name: name || "", fg: fg || "", bg: bg || "" };
        const all = Array.from(this.clients.values()).sort((a, b) => a.firstSeen - b.firstSeen);
        all.forEach(c => c.color = "");
        all.forEach(c => this.colorClient(c));
    }

    handle(msg: any, now: number = Date.now()): void {
        switch (msg.type) {
        case "builderAdded":
            this.builderAdded(msg, now);
            break;
        case "builderRemoved":
            this.builderRemoved(msg);
            break;
        case "jobScheduled":
            this.jobScheduled(msg, now);
            break;
        case "jobStarted":
            this.jobStarted(msg, now);
            break;
        case "cacheHit":
            this.cacheHit(msg, now);
            this.updateStats(msg);
            break;
        case "jobFinished":
            this.jobDone(msg, "compiled", now);
            this.updateStats(msg);
            break;
        case "jobAborted":
            this.jobDone(msg, "failed", now);
            break;
        case "jobReleased": {
            this.hasReleases = true;
            const job = this.jobs.get(msg.id);
            if (job && !job.releasedAt)
                job.releasedAt = now;
            break;
        }
        case "stats":
            this.updateStats(msg);
            break;
        case "schedulerInfo":
            this.schedulerVersion = msg.version;
            break;
        }
    }

    // Called periodically; records history samples and expires stale state.
    tick(now: number = Date.now()): void {
        if (!this.lastSample)
            this.lastSample = now - SampleMs;
        while (now - this.lastSample >= SampleMs) {
            this.lastSample += SampleMs;
            if (now - this.lastSample > SampleMs * 4)
                this.lastSample = now;
            this.sample(this.lastSample);
        }

        const expired: Array<LiveJob> = [];
        this.jobs.forEach(job => {
            if (job.releasedAt && now - job.releasedAt > ReleaseGraceMs) {
                expired.push(job);
            } else if (job.state === "scheduled" && now - job.scheduledAt > ScheduledTimeoutMs) {
                expired.push(job);
            } else if (job.state === "compiling" && now - (job.startedAt || job.scheduledAt) > CompilingTimeoutMs) {
                expired.push(job);
            }
        });
        expired.forEach(job => {
            ++this.sessionDropped;
            this.finishJob(job, "dropped", now);
        });

        let removed = false;
        this.clients.forEach((c, key) => {
            if (!c.jobs.size && now - c.lastActive > ClientIdleMs) {
                this.clients.delete(key);
                removed = true;
            }
        });
        if (removed)
            this.invalidate();
    }

    windowStats(seconds: number, now: number = Date.now()): WindowStats {
        const cutoff = Math.floor(now / 1000) - seconds;
        const ret: WindowStats = {
            seconds, hits: 0, started: 0, compiled: 0, failed: 0,
            hitRate: 0, throughput: 0, avgCompileMs: 0, avgWaitMs: 0
        };
        let compileMs = 0, compileN = 0, waitMs = 0, waitN = 0;
        for (let i = this.buckets.length - 1; i >= 0; --i) {
            const b = this.buckets[i];
            if (b.sec <= cutoff)
                break;
            ret.hits += b.hits;
            ret.started += b.started;
            ret.compiled += b.compiled;
            ret.failed += b.failed;
            compileMs += b.compileMs;
            compileN += b.compileN;
            waitMs += b.waitMs;
            waitN += b.waitN;
        }
        const span = Math.max(1, Math.min(seconds, (now - this.sessionStart) / 1000));
        ret.hitRate = ret.hits + ret.started ? ret.hits / (ret.hits + ret.started) : 0;
        ret.throughput = (ret.hits + ret.compiled) / span;
        ret.avgCompileMs = compileN ? compileMs / compileN : 0;
        ret.avgWaitMs = waitN ? waitMs / waitN : 0;
        return ret;
    }

    // ---- message handlers ----

    private builderKey(info: any): string {
        return typeof info.id === "number" ? `#${info.id}` : `${info.ip}:${info.port}`;
    }

    private builderAdded(msg: any, now: number): void {
        const key = this.builderKey(msg);
        let b = this.builders.get(key);
        if (!b) {
            b = {
                key, ip: msg.ip, port: msg.port, name: msg.name || "", hostname: msg.hostname || "",
                displayName: "", members: new Map(), slots: 0, labels: [], npmVersion: "",
                system: "", created: "", environments: [], cells: [], cellFx: [], overflow: [],
                totalHits: 0, totalCompiles: 0, totalFailures: 0, lastHit: 0, added: now
            };
            this.builders.set(key, b);
            this.invalidate();
        }
        b.labels = msg.labels || [];
        b.npmVersion = msg.npmVersion || "";
        b.system = msg.system || "";
        b.created = msg.created || "";
        b.environments = msg.environments || [];
        // Repeated sendInfo replies carry the same created time, so this is idempotent.
        const members = b.members.size;
        b.members.set(String(msg.created || ""), msg.slots || 0);
        if (members !== b.members.size)
            this.invalidate();
        this.resizeBuilder(b, sum(b.members));
    }

    private builderRemoved(msg: any): void {
        const key = this.builderKey(msg);
        const b = this.builders.get(key);
        if (!b)
            return;
        // With a scheduler-provided id the key alone is the builder. Members
        // only exist to tell apart id-less builders sharing an address.
        if (typeof msg.id !== "number")
            b.members.delete(String(msg.created || ""));
        if (typeof msg.id !== "number" && b.members.size) {
            this.resizeBuilder(b, sum(b.members));
            this.invalidate();
            return;
        }
        const jobs = b.cells.filter(j => j).concat(b.overflow);
        jobs.forEach(job => {
            job.builder = undefined;
            this.removeJob(job);
        });
        this.builders.delete(key);
        this.invalidate();
    }

    private resizeBuilder(b: LiveBuilder, slots: number): void {
        if (slots === b.slots)
            return;
        const jobs = b.cells.filter(j => j).concat(b.overflow);
        b.slots = slots;
        b.cells = new Array(slots).fill(undefined);
        b.cellFx = new Array(slots).fill(undefined);
        b.overflow = [];
        jobs.forEach(j => this.placeJob(b, j));
    }

    private jobScheduled(msg: any, now: number): void {
        const existing = this.jobs.get(msg.id);
        if (existing)
            this.removeJob(existing);
        const client = this.client(msg.client, now);
        const job: LiveJob = {
            id: msg.id, state: "scheduled", client, cell: -1,
            sourcePath: msg.sourcePath || "", scheduledAt: now,
            predictedHit: typeof msg.objectCache === "boolean" ? msg.objectCache : undefined
        };
        if (job.predictedHit !== undefined)
            this.hasPredictions = true;
        this.jobs.set(job.id, job);
        client.jobs.add(job);
        ++client.scheduled;
        const b = this.findBuilder(msg.builder);
        if (b)
            this.placeJob(b, job);
        if (this.stats)
            ++this.stats.jobsScheduled;
    }

    private jobStarted(msg: any, now: number): void {
        let job = this.jobs.get(msg.id);
        if (!job) {
            // Connected mid-flight, or an older scheduler without jobScheduled.
            const client = this.client(msg.client, now);
            job = { id: msg.id, state: "scheduled", client, cell: -1, sourcePath: msg.sourcePath || "", scheduledAt: now };
            this.jobs.set(job.id, job);
            client.jobs.add(job);
            ++client.scheduled;
            const b = this.findBuilder(msg.builder);
            if (b)
                this.placeJob(b, job);
        }
        if (job.state === "scheduled") {
            job.state = "compiling";
            job.startedAt = now;
            --job.client.scheduled;
            ++job.client.compiling;
            const bucket = this.bucket(now);
            ++bucket.started;
            bucket.waitMs += now - job.scheduledAt;
            ++bucket.waitN;
            if (job.predictedHit)
                ++this.prediction.misses;
            ++this.sessionStarted;
            ++job.client.totalCompiles;
            if (job.builder)
                ++job.builder.totalCompiles;
        }
        job.client.lastActive = now;
        if (this.stats)
            ++this.stats.jobsStarted;
    }

    private cacheHit(msg: any, now: number): void {
        ++this.sessionHits;
        ++this.pending.hits;
        ++this.bucket(now).hits;
        const job = this.jobs.get(msg.id);
        if (job) {
            if (job.predictedHit === true)
                ++this.prediction.hits;
            else if (job.predictedHit === false)
                ++this.prediction.unpredictedHits;
            this.finishJob(job, "hit", now);
            return;
        }
        // We never saw this job get scheduled; still account for it.
        const client = this.client(msg.client, now);
        ++client.totalHits;
        client.lastHit = now;
        const b = this.findBuilder(msg.builder);
        if (b) {
            ++b.totalHits;
            b.lastHit = now;
        }
        this.emit({ t: now, outcome: "hit", client, builder: b, cell: -1, sourcePath: msg.sourcePath || "" });
    }

    private jobDone(msg: any, outcome: Outcome, now: number): void {
        if (outcome === "compiled") {
            ++this.sessionCompiles;
            ++this.pending.compiled;
            const bucket = this.bucket(now);
            ++bucket.compiled;
            if (typeof msg.compileDuration === "number" && msg.compileDuration >= 0) {
                bucket.compileMs += msg.compileDuration;
                ++bucket.compileN;
                this.compileMsEma = this.compileMsEma ? this.compileMsEma * 0.98 + msg.compileDuration * 0.02 : msg.compileDuration;
            }
        } else {
            ++this.sessionFailures;
            ++this.pending.failed;
            ++this.bucket(now).failed;
        }
        const job = this.jobs.get(msg.id);
        if (job)
            this.finishJob(job, outcome, now, msg.compileDuration);
    }

    private updateStats(msg: any): void {
        if (typeof msg.cacheHits !== "number")
            return;
        const prev = this.stats || {};
        this.stats = Object.assign({}, prev, msg);
        delete this.stats.type;
        delete this.stats.client;
        delete this.stats.builder;
        delete this.stats.id;
        delete this.stats.sourcePath;
    }

    // ---- helpers ----

    private finishJob(job: LiveJob, outcome: Outcome, now: number, duration?: number): void {
        const b = job.builder;
        const cell = job.cell;
        const client = job.client;
        client.lastActive = now;
        if (outcome === "hit") {
            ++client.totalHits;
            client.lastHit = now;
            if (b) {
                ++b.totalHits;
                b.lastHit = now;
            }
        } else if (outcome === "failed") {
            ++client.totalFailures;
            if (b)
                ++b.totalFailures;
        }
        if (b && cell >= 0) {
            b.cellFx[cell] = { outcome, client, t: now };
        }
        if (duration === undefined && job.startedAt)
            duration = now - job.startedAt;
        else if (duration === undefined)
            duration = now - job.scheduledAt;
        this.removeJob(job);
        if (outcome !== "dropped")
            this.emit({ t: now, outcome, client, builder: b, cell, sourcePath: job.sourcePath, duration });
    }

    private removeJob(job: LiveJob): void {
        this.jobs.delete(job.id);
        const client = job.client;
        if (client.jobs.delete(job)) {
            if (job.state === "scheduled")
                --client.scheduled;
            else
                --client.compiling;
        }
        const b = job.builder;
        if (b) {
            if (job.cell >= 0 && b.cells[job.cell] === job) {
                b.cells[job.cell] = undefined;
                // Something queued on the builder takes over the free slot.
                const next = b.overflow.shift();
                if (next) {
                    b.cells[job.cell] = next;
                    next.cell = job.cell;
                }
            } else {
                const idx = b.overflow.indexOf(job);
                if (idx !== -1)
                    b.overflow.splice(idx, 1);
            }
        }
        job.builder = undefined;
        job.cell = -1;
    }

    private placeJob(b: LiveBuilder, job: LiveJob): void {
        job.builder = b;
        const idx = b.cells.indexOf(undefined);
        if (idx !== -1) {
            b.cells[idx] = job;
            job.cell = idx;
        } else {
            b.overflow.push(job);
            job.cell = -1;
        }
    }

    private findBuilder(info: any): LiveBuilder | undefined {
        if (!info)
            return undefined;
        const exact = this.builders.get(this.builderKey(info));
        if (exact)
            return exact;
        let byAddress: LiveBuilder = undefined;
        this.builders.forEach(b => {
            if (!byAddress && b.ip === info.ip && b.port === info.port)
                byAddress = b;
        });
        if (byAddress)
            return byAddress;
        // jobStarted gets the builder ip from a header that might be missing.
        let match: LiveBuilder = undefined;
        this.builders.forEach(b => {
            if (match)
                return;
            if (info.port !== undefined && b.port !== info.port)
                return;
            if ((info.hostname && b.hostname === info.hostname) || (info.name && b.name === info.name))
                match = b;
        });
        return match;
    }

    private client(info: any, now: number): LiveClient {
        info = info || {};
        const ip = info.ip || "";
        const name = info.name || "";
        const key = `${ip}|${name}`;
        let c = this.clients.get(key);
        if (c) {
            c.lastActive = now;
            return c;
        }
        const parsed = parseClientName(info);
        c = {
            key, ip, name, hostname: info.hostname || "", user: info.user || "",
            baseName: parsed.name, displayName: parsed.name, url: parsed.url, color: "", fg: "",
            jobs: new Set(), compiling: 0, scheduled: 0,
            totalHits: 0, totalCompiles: 0, totalFailures: 0,
            firstSeen: now, lastActive: now, lastHit: 0
        };
        this.colorClient(c);
        this.clients.set(key, c);
        this.invalidate();
        return c;
    }

    private colorClient(c: LiveClient): void {
        const h = this.highlight;
        if (h.name && h.bg && (h.name === c.ip || h.name === c.name || h.name === c.hostname || h.name === c.baseName || h.name === c.displayName)) {
            c.color = h.bg;
            c.fg = h.fg || textColorFor(h.bg);
            return;
        }
        // Prefer a palette slot derived from the client so colors are stable,
        // but probe for one nobody else is currently using.
        const used = new Set<string>();
        this.clients.forEach(o => { if (o !== c && o.color) used.add(o.color); });
        const start = Math.floor(seedrandom(c.ip + c.name)() * ClientPalette.length);
        c.color = undefined;
        for (let i = 0; i < ClientPalette.length; ++i) {
            const color = ClientPalette[(start + i) % ClientPalette.length];
            if (!used.has(color)) {
                c.color = color;
                break;
            }
        }
        if (!c.color)
            c.color = clientColor(c.ip + c.name);
        c.fg = textColorFor(c.color);
    }

    private sample(t: number): void {
        const compiling = new Map<LiveClient, number>();
        let scheduled = 0;
        this.clients.forEach(c => {
            if (c.compiling > 0)
                compiling.set(c, c.compiling);
            scheduled += c.scheduled;
        });
        this.history.push({
            t, capacity: this.capacity, scheduled, compiling,
            hits: this.pending.hits, compiled: this.pending.compiled, failed: this.pending.failed
        });
        this.pending = { hits: 0, compiled: 0, failed: 0 };
        const cutoff = t - MaxHistoryMs;
        let drop = 0;
        while (drop < this.history.length && this.history[drop].t < cutoff)
            ++drop;
        if (drop)
            this.history.splice(0, drop);
    }

    private bucket(now: number): Bucket {
        const sec = Math.floor(now / 1000);
        const last = this.buckets[this.buckets.length - 1];
        if (last && last.sec === sec)
            return last;
        const b: Bucket = { sec, hits: 0, started: 0, compiled: 0, failed: 0, compileMs: 0, compileN: 0, waitMs: 0, waitN: 0 };
        this.buckets.push(b);
        if (this.buckets.length > BucketCount)
            this.buckets.splice(0, this.buckets.length - BucketCount);
        return b;
    }

    private emit(e: LiveEvent): void {
        this.events.push(e);
        if (this.events.length > MaxEvents)
            this.events.splice(0, this.events.length - MaxEvents);
        for (let i = 0; i < this.listeners.length; ++i)
            this.listeners[i](e);
    }

    private invalidate(): void {
        this.sortedClientsCache = undefined;
        this.sortedBuildersCache = undefined;
        this.labelBuilders();
        this.labelClients();
    }

    // CI agents often run the same job name; add the shortest trailing part of
    // the host name (or the ip) that tells such clients apart.
    private labelClients(): void {
        const groups = new Map<string, LiveClient[]>();
        this.clients.forEach(c => {
            const list = groups.get(c.baseName) || [];
            list.push(c);
            groups.set(c.baseName, list);
        });
        groups.forEach((list, base) => {
            if (list.length === 1) {
                list[0].displayName = base;
                return;
            }
            const parts = list.map(c => (c.hostname || c.ip).split("-"));
            const longest = Math.max(...parts.map(p => p.length));
            let tags: string[] = [];
            for (let n = 1; n <= longest; ++n) {
                tags = parts.map(p => p.slice(-n).join("-"));
                if (new Set(tags).size === tags.length)
                    break;
            }
            if (new Set(tags).size !== tags.length)
                tags = list.map(c => `${c.hostname || ""} ${c.ip}`.trim());
            list.forEach((c, i) => c.displayName = `${base} @${tags[i]}`);
        });
    }

    // Names are often not unique (every builder called "builder"), so fall back
    // to the address when they aren't.
    private labelBuilders(): void {
        const names = new Map<string, number>();
        this.builders.forEach(b => {
            const n = b.name || b.hostname;
            names.set(n, (names.get(n) || 0) + 1);
        });
        this.builders.forEach(b => {
            const n = b.name || b.hostname;
            const base = n && names.get(n) === 1 ? n : b.ip;
            b.displayName = b.members.size > 1 ? `${base} x${b.members.size}` : base;
        });
    }
}

function sum(m: Map<string, number>): number {
    let ret = 0;
    m.forEach(v => ret += v);
    return ret;
}

export type ThemeName = "dark" | "light";

const DarkPalette = {
    dark: true,
    bg: "#11141b",
    panel: "#181d27",
    panelEdge: "#252c3a",
    tile: "#1d2330",
    tileFocus: "#232b3a",
    grid: "#262d3b",
    cellEmpty: "#222937",
    crosshair: "rgba(255,255,255,0.4)",
    text: "#d7deea",
    dim: "#7c8699",
    faint: "#4a5263",
    hit: "#34d399",
    compile: "#60a5fa",
    queued: "#fbbf24",
    fail: "#f87171",
    capacity: "#94a3b8"
};

// Same roles as the dark palette; status colors are a shade deeper so they
// keep their contrast on white.
const LightPalette: typeof DarkPalette = {
    dark: false,
    bg: "#f3f4f7",
    panel: "#ffffff",
    panelEdge: "#dde1e8",
    tile: "#f6f7f9",
    tileFocus: "#eef1f6",
    grid: "#eceef2",
    cellEmpty: "#e3e6ec",
    crosshair: "rgba(0,0,0,0.35)",
    text: "#1f2533",
    dim: "#667085",
    faint: "#a3aab8",
    hit: "#10b981",
    compile: "#3b82f6",
    queued: "#f59e0b",
    fail: "#ef4444",
    capacity: "#64748b"
};

// The current theme's colors. Everything reads from this object when drawing,
// so switching themes is just replacing its contents.
export const Palette: typeof DarkPalette = Object.assign({}, DarkPalette);

export function setTheme(theme: ThemeName): void {
    Object.assign(Palette, theme === "light" ? LightPalette : DarkPalette);
}

export function parseClientName(info: any): { name: string; url?: string } {
    const name: string = info.name || "";
    const hostname: string = info.hostname || "";
    const user: string = info.user || "nobody";
    if (!name)
        return { name: hostname || info.ip || "unknown" };
    if (name === hostname)
        return { name: `dev:${user}@${hostname}` };
    if (name[0] === "-")
        return { name: `dev:${user}${name}` };
    if (name[0] === "{") {
        try {
            const o = JSON.parse(name);
            if (o && typeof o === "object" && "name" in o)
                return { name: String(o.name), url: o.href };
        } catch (e) {
            // not json, fall through
        }
    }
    return { name };
}

// Distinct client colors that stay clear of the status colors used for hits,
// waiting and failures.
const ClientPalette = [
    "#818cf8", "#f472b6", "#22d3ee", "#fb923c", "#c084fc", "#7c3aed",
    "#6366f1", "#f9a8d4", "#0ea5e9", "#e879f9", "#9333ea", "#db2777",
    "#a5b4fc", "#ea580c", "#67e8f9", "#94a3b8"
];

// Fallback hues stay clear of the status colors (green hit, amber waiting, red
// failure) so a cache hit flash never looks like somebody's job.
const ClientHues: Array<[number, number]> = [[175, 345], [16, 34]];

export function clientColor(key: string): string {
    const random = seedrandom(key);
    const span = ClientHues.reduce((a, r) => a + r[1] - r[0], 0);
    let pick = random() * span;
    let h = ClientHues[0][0];
    for (const [lo, hi] of ClientHues) {
        if (pick <= hi - lo) {
            h = lo + pick;
            break;
        }
        pick -= hi - lo;
    }
    const s = 55 + random() * 35;
    const l = 52 + random() * 16;
    return hslToHex(h, s, l);
}

export function hslToHex(h: number, s: number, l: number): string {
    s /= 100;
    l /= 100;
    const k = (n: number) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    const hex = (x: number) => ("0" + Math.round(x * 255).toString(16)).slice(-2);
    return "#" + hex(f(0)) + hex(f(8)) + hex(f(4));
}

export function textColorFor(color: string): string {
    if (!/^#[0-9a-fA-F]{6}$/.test(color))
        return "black";
    const rgb = parseInt(color.substring(1), 16);
    const luma = 0.2126 * ((rgb >> 16) & 0xff) + 0.7152 * ((rgb >> 8) & 0xff) + 0.0722 * (rgb & 0xff);
    return luma < 140 ? "white" : "black";
}

export function basename(path: string): string {
    if (!path)
        return "";
    const idx = path.lastIndexOf("/");
    return idx === -1 ? path : path.substring(idx + 1);
}

export function formatDuration(ms: number): string {
    if (!isFinite(ms) || ms <= 0)
        return "-";
    if (ms < 1000)
        return `${Math.round(ms)}ms`;
    if (ms < 60000)
        return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
    const m = Math.floor(ms / 60000);
    if (m < 60)
        return `${m}m ${Math.floor(ms / 1000) % 60}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
}
