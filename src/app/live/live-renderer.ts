// Canvas renderer for the live visualizer. Draws a KPI strip, a scrolling
// activity timeline, a slot grid per builder, a client list and a feed of
// recent outcomes. Cache hits are drawn as green flashes on the builder slot
// that served them plus a particle travelling to the requesting client.

import {
    LiveModel, LiveBuilder, LiveClient, LiveEvent, LiveJob, Sample, Palette, SampleMs,
    basename, formatDuration
} from './live-model';

interface Rect { x: number; y: number; w: number; h: number; }

interface TileLayout extends Rect {
    builder: LiveBuilder;
    cellX: number;
    cellY: number;
    cell: number;
    gap: number;
    cols: number;
}

interface RowLayout extends Rect {
    client?: LiveClient;
}

interface Particle {
    x0: number; y0: number;
    x1: number; y1: number;
    cx: number; cy: number;
    t0: number;
    dur: number;
    color: string;
    r: number;
    client?: LiveClient;
}

export type HitResult =
    { kind: "builder"; builder: LiveBuilder; job?: LiveJob } |
    { kind: "client"; client: LiveClient } |
    { kind: "more" } |
    { kind: "timeline"; sample: Sample } |
    { kind: "kpi"; key: string };

const Font = "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const Pad = 12;
const RowH = 40;
const FeedLineH = 17;
const FxMs = 700;
const MaxParticles = 300;
// Particles per second we are willing to spawn per outcome; beyond this the
// flow just looks saturated, which is honest enough.
const ParticleRates = { hit: 70, compiled: 25, failed: 20 };

export class LiveRenderer {
    width = 0;
    height = 0;
    windowMs = 5 * 60 * 1000;
    sideWidth = 360;
    animate = true;
    focus: LiveClient = undefined;
    hoverX: number = undefined;

    private ctx: CanvasRenderingContext2D;
    private dpr = 1;
    private tiles: TileLayout[] = [];
    private tileByBuilder = new Map<LiveBuilder, TileLayout>();
    private rows: RowLayout[] = [];
    private rowByClient = new Map<LiveClient, RowLayout>();
    private moreRow: RowLayout = undefined;
    private timelinePlot: Rect = undefined;
    private kpis: Array<Rect & { key: string }> = [];
    private visibleSamples: Sample[] = [];
    private particles: Particle[] = [];
    private textCache = new Map<string, number>();
    private tokens = { hit: 0, compiled: 0, failed: 0, t: 0 };
    private unsubscribe: () => void;

    constructor(private canvas: HTMLCanvasElement, private model: LiveModel) {
        this.ctx = canvas.getContext("2d", { alpha: false });
        this.unsubscribe = model.onEvent(e => this.spawn(e));
    }

    destroy(): void {
        this.unsubscribe();
    }

    resize(width: number, height: number, dpr: number): void {
        this.width = Math.max(320, Math.floor(width));
        this.height = Math.max(320, Math.floor(height));
        this.dpr = dpr || 1;
        this.canvas.width = Math.floor(this.width * this.dpr);
        this.canvas.height = Math.floor(this.height * this.dpr);
        this.canvas.style.width = this.width + "px";
        this.canvas.style.height = this.height + "px";
        this.textCache.clear();
    }

    hitTest(x: number, y: number): HitResult | undefined {
        for (const t of this.tiles) {
            if (inside(x, y, t)) {
                const col = Math.floor((x - t.cellX) / (t.cell + t.gap));
                const row = Math.floor((y - t.cellY) / (t.cell + t.gap));
                let job: LiveJob = undefined;
                if (col >= 0 && col < t.cols && row >= 0) {
                    const idx = row * t.cols + col;
                    if (idx < t.builder.cells.length)
                        job = t.builder.cells[idx];
                }
                return { kind: "builder", builder: t.builder, job };
            }
        }
        for (const k of this.kpis) {
            if (inside(x, y, k))
                return { kind: "kpi", key: k.key };
        }
        for (const r of this.rows) {
            if (inside(x, y, r))
                return r.client ? { kind: "client", client: r.client } : { kind: "more" };
        }
        const p = this.timelinePlot;
        if (p && inside(x, y, p) && this.visibleSamples.length) {
            const t = Date.now() - (p.x + p.w - x) / p.w * this.windowMs;
            let best = this.visibleSamples[0];
            for (const s of this.visibleSamples) {
                if (Math.abs(s.t - t) < Math.abs(best.t - t))
                    best = s;
            }
            return { kind: "timeline", sample: best };
        }
        return undefined;
    }

    draw(now: number): void {
        const ctx = this.ctx;
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        ctx.fillStyle = Palette.bg;
        ctx.fillRect(0, 0, this.width, this.height);
        ctx.textBaseline = "alphabetic";

        const W = this.width, H = this.height;
        const kpi: Rect = { x: Pad, y: Pad, w: W - Pad * 2, h: 72 };
        const top = kpi.y + kpi.h + Pad;
        const side = Math.round(Math.max(240, Math.min(this.sideWidth, W * 0.38)));
        const main: Rect = { x: Pad, y: top, w: W - side - Pad * 3, h: H - top - Pad };
        const right: Rect = { x: main.x + main.w + Pad, y: top, w: side, h: H - top - Pad };

        const timelineH = Math.round(Math.max(170, Math.min(main.h * 0.45, 340)));
        const timeline: Rect = { x: main.x, y: main.y, w: main.w, h: timelineH };
        const builders: Rect = { x: main.x, y: main.y + timelineH + Pad, w: main.w, h: main.h - timelineH - Pad };

        // Clients get what they need (within reason), the feed gets the rest.
        const minFeed = FeedLineH * 6 + 34;
        const wanted = 34 + Math.max(2, this.model.clients.size) * RowH + 4;
        const clientsH = Math.round(Math.max(Math.min(wanted, right.h - minFeed - Pad), Math.min(160, right.h * 0.5)));
        const clients: Rect = { x: right.x, y: right.y, w: right.w, h: clientsH };
        const feed: Rect = { x: right.x, y: clients.y + clients.h + Pad, w: right.w, h: right.h - clientsH - Pad };

        this.drawKpis(kpi, now);
        this.drawTimeline(timeline, now);
        this.drawBuilders(builders, now);
        this.drawClients(clients, now);
        this.drawFeed(feed, now);
        this.drawParticles(now);
    }

    // ---------------------------------------------------------------- KPIs

    private drawKpis(r: Rect, now: number): void {
        const m = this.model;
        const w60 = m.windowStats(60, now);
        const capacity = m.capacity;
        const scheduled = m.scheduledCount;
        const compiling = m.jobs.size - scheduled;
        const stats = m.stats;
        const lifeHits = stats ? stats.cacheHits || 0 : 0;
        const lifeStarted = stats ? stats.jobsStarted || 0 : 0;
        const lifeRate = lifeHits + lifeStarted ? lifeHits / (lifeHits + lifeStarted) : 0;
        const avgCompile = w60.avgCompileMs || m.compileMsEma;
        const sessionRate = m.sessionHits + m.sessionStarted ? m.sessionHits / (m.sessionHits + m.sessionStarted) : 0;

        type Tile = { key: string; label: string; value: string; sub: string; color?: string; bar?: Array<[number, string]>; prio: number };
        const tiles: Tile[] = [
            {
                prio: 0, key: "slots", label: "SLOTS IN USE",
                value: `${compiling + scheduled} / ${capacity}`,
                sub: `${capacity ? Math.round((compiling + scheduled) / capacity * 100) : 0}% - ${compiling} compiling, ${scheduled} waiting`,
                bar: [[compiling, Palette.compile], [scheduled, Palette.queued], [Math.max(0, capacity - compiling - scheduled), Palette.cellEmpty]]
            },
            {
                prio: 0, key: "cache", label: "CACHE HIT RATE (60s)",
                value: w60.hits + w60.started ? pct(w60.hitRate) : "-",
                color: Palette.hit,
                sub: `session ${pct(sessionRate)} - lifetime ${pct(lifeRate)} of ${compact(lifeHits + lifeStarted)}`,
                bar: [[w60.hits, Palette.hit], [w60.started, Palette.compile]]
            },
            {
                prio: 1, key: "throughput", label: "THROUGHPUT (60s)",
                value: `${w60.throughput.toFixed(w60.throughput < 10 ? 1 : 0)}/s`,
                sub: `${(w60.hits / Math.min(60, Math.max(1, (now - m.sessionStart) / 1000))).toFixed(1)} hits/s + ${(w60.compiled / Math.min(60, Math.max(1, (now - m.sessionStart) / 1000))).toFixed(1)} compiles/s`
            },
            {
                prio: 2, key: "compile", label: "AVG COMPILE",
                value: formatDuration(avgCompile),
                sub: `dispatch wait ${formatDuration(w60.avgWaitMs)}`
            },
            {
                prio: 1, key: "saved", label: "SAVED BY CACHE",
                value: avgCompile ? "~" + formatDuration(m.sessionHits * avgCompile) : "-",
                color: Palette.hit,
                sub: `${compact(m.sessionHits)} hits since ${clock(m.sessionStart)}`
            },
            {
                prio: 2, key: "failures", label: "FAILURES (60s)",
                value: String(w60.failed),
                color: w60.failed ? Palette.fail : undefined,
                sub: `session ${compact(m.sessionFailures)} - lifetime ${compact(stats ? stats.jobsFailed || 0 : 0)}`
            },
            {
                prio: 3, key: "builders", label: "BUILDERS",
                value: String(m.builders.size),
                sub: m.schedulerVersion ? `scheduler ${m.schedulerVersion}` : `${compact(m.clients.size)} clients`
            }
        ];

        const gap = 10;
        let shown = tiles;
        for (let prio = 3; prio > 0; --prio) {
            const tw = (r.w - (shown.length - 1) * gap) / shown.length;
            if (tw >= 150)
                break;
            shown = shown.filter(t => t.prio < prio);
        }
        const tw = (r.w - (shown.length - 1) * gap) / shown.length;
        const ctx = this.ctx;
        this.kpis = [];
        shown.forEach((t, i) => {
            const x = r.x + i * (tw + gap);
            this.kpis.push({ key: t.key, x, y: r.y, w: tw, h: r.h });
            this.panel({ x, y: r.y, w: tw, h: r.h });
            ctx.fillStyle = Palette.dim;
            ctx.font = `600 10px ${Font}`;
            ctx.fillText(this.fit(t.label, tw - 20), x + 10, r.y + 17);
            ctx.fillStyle = t.color || Palette.text;
            ctx.font = `600 22px ${Font}`;
            ctx.fillText(this.fit(t.value, tw - 20), x + 10, r.y + 42);
            ctx.fillStyle = Palette.dim;
            ctx.font = `11px ${Font}`;
            ctx.fillText(this.fit(t.sub, tw - 20), x + 10, r.y + 58);
            if (t.bar)
                this.ratioBar(x + 10, r.y + r.h - 8, tw - 20, 3, t.bar);
        });
    }

    // ------------------------------------------------------------ timeline

    private drawTimeline(r: Rect, now: number): void {
        const ctx = this.ctx;
        this.panel(r);
        // The two halves are explained by captions inside the plot.
        this.title(r, `Activity - last ${formatDuration(this.windowMs)}`, []);

        const plot: Rect = { x: r.x + 44, y: r.y + 30, w: r.w - 56, h: r.h - 52 };
        this.timelinePlot = plot;
        const axisY = plot.y + Math.round(plot.h * 0.64);
        const upperH = axisY - plot.y;
        const lowerH = plot.y + plot.h - axisY;
        const start = now - this.windowMs;

        // Visible samples plus a synthetic one for "now" so the right edge is live.
        const hist = this.model.history;
        let first = hist.length;
        while (first > 0 && hist[first - 1].t >= start - SampleMs)
            --first;
        const samples = hist.slice(first);
        this.visibleSamples = samples;
        const live = new Map<LiveClient, number>();
        this.model.clients.forEach(c => { if (c.compiling) live.set(c, c.compiling); });
        const pts: Sample[] = samples.concat([{
            t: now, capacity: this.model.capacity, scheduled: this.model.scheduledCount, compiling: live,
            hits: 0, compiled: 0, failed: 0
        }]);

        const xOf = (t: number) => plot.x + plot.w - (now - t) / this.windowMs * plot.w;

        // Scales
        let maxActive = 1;
        let maxCapacity = 0;
        const order = new Set<LiveClient>();
        const totals = new Float64Array(pts.length);
        pts.forEach((s, i) => {
            let sum = 0;
            s.compiling.forEach((v, c) => { sum += v; order.add(c); });
            totals[i] = sum;
            maxActive = Math.max(maxActive, sum + s.scheduled);
            maxCapacity = Math.max(maxCapacity, s.capacity);
        });
        // Scale to the activity. Big, mostly idle farms would otherwise squash
        // everything into a sliver at the bottom; capacity is only drawn when
        // it is in the same ballpark.
        const capacityOnScale = maxCapacity > 0 && maxCapacity <= maxActive * 2.5;
        maxActive = niceCeil(Math.max(maxActive * 1.15, capacityOnScale ? maxCapacity * 1.05 : 0, 4));
        const yUp = (v: number) => axisY - v / maxActive * (upperH - 4);

        // Smoothed outcome rates (per second) over a 2 second window.
        const smooth = 4;
        const rates = samples.map((_s, i) => {
            let h = 0, c = 0, f = 0, n = 0;
            for (let k = Math.max(0, i - smooth + 1); k <= i; ++k, ++n) {
                h += samples[k].hits;
                c += samples[k].compiled;
                f += samples[k].failed;
            }
            const scale = 1000 / (SampleMs * Math.max(1, n));
            return [h * scale, c * scale, f * scale];
        });
        let maxRate = 1;
        rates.forEach(v => maxRate = Math.max(maxRate, v[0] + v[1] + v[2]));
        maxRate = niceCeil(maxRate * 1.1);
        const yDown = (v: number) => axisY + v / maxRate * (lowerH - 2);

        // Grid
        ctx.save();
        ctx.beginPath();
        ctx.rect(plot.x, plot.y, plot.w, plot.h);
        ctx.clip();
        ctx.strokeStyle = Palette.grid;
        ctx.lineWidth = 1;
        const step = gridStep(this.windowMs);
        ctx.font = `10px ${Font}`;
        for (let t = Math.ceil(start / step) * step; t <= now; t += step) {
            const x = Math.round(xOf(t)) + 0.5;
            ctx.beginPath();
            ctx.moveTo(x, plot.y);
            ctx.lineTo(x, plot.y + plot.h);
            ctx.stroke();
        }
        [0.5, 1].forEach(f => {
            const y = Math.round(yUp(maxActive * f)) + 0.5;
            ctx.beginPath();
            ctx.moveTo(plot.x, y);
            ctx.lineTo(plot.x + plot.w, y);
            ctx.stroke();
        });

        // Stacked areas, one per client, consistent order.
        const clients = Array.from(order).sort((a, b) => a.displayName.localeCompare(b.displayName));
        const base = new Float64Array(pts.length);
        for (const c of clients) {
            ctx.beginPath();
            for (let i = 0; i < pts.length; ++i) {
                const v = pts[i].compiling.get(c) || 0;
                const x = xOf(pts[i].t), y = yUp(base[i] + v);
                if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            }
            for (let i = pts.length - 1; i >= 0; --i)
                ctx.lineTo(xOf(pts[i].t), yUp(base[i]));
            ctx.closePath();
            ctx.globalAlpha = this.focus && this.focus !== c ? 0.15 : 0.9;
            ctx.fillStyle = c.color;
            ctx.fill();
            for (let i = 0; i < pts.length; ++i)
                base[i] += pts[i].compiling.get(c) || 0;
        }
        ctx.globalAlpha = 1;

        // Waiting (scheduled but not started) band on top.
        ctx.beginPath();
        for (let i = 0; i < pts.length; ++i) {
            const x = xOf(pts[i].t), y = yUp(totals[i] + pts[i].scheduled);
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        for (let i = pts.length - 1; i >= 0; --i)
            ctx.lineTo(xOf(pts[i].t), yUp(totals[i]));
        ctx.closePath();
        ctx.fillStyle = withAlpha(Palette.queued, 0.35);
        ctx.fill();

        // Capacity step line, clipped to the top when it is off the scale.
        ctx.beginPath();
        pts.forEach((s, i) => {
            const x = xOf(s.t), y = Math.round(yUp(Math.min(s.capacity, maxActive))) + 0.5;
            if (i === 0) ctx.moveTo(x, y); else { ctx.lineTo(x, Math.round(yUp(Math.min(pts[i - 1].capacity, maxActive))) + 0.5); ctx.lineTo(x, y); }
        });
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = capacityOnScale ? Palette.capacity : withAlpha(Palette.capacity, 0.35);
        ctx.stroke();
        ctx.setLineDash([]);
        if (!capacityOnScale && maxCapacity) {
            ctx.fillStyle = Palette.dim;
            ctx.font = `10px ${Font}`;
            ctx.textAlign = "right";
            ctx.fillText(`capacity ${compact(maxCapacity)} (above scale)`, plot.x + plot.w - 4, plot.y + 12);
            ctx.textAlign = "left";
        }

        // Outcomes below the axis: hits closest to the axis so green reads first.
        const layers: Array<[number, string]> = [[0, Palette.hit], [1, Palette.compile], [2, Palette.fail]];
        const below = new Float64Array(samples.length);
        for (const [idx, color] of layers) {
            if (!samples.length)
                break;
            ctx.beginPath();
            for (let i = 0; i < samples.length; ++i) {
                const x = xOf(samples[i].t), y = yDown(below[i] + rates[i][idx]);
                if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            }
            for (let i = samples.length - 1; i >= 0; --i)
                ctx.lineTo(xOf(samples[i].t), yDown(below[i]));
            ctx.closePath();
            ctx.fillStyle = withAlpha(color, idx === 1 ? 0.55 : 0.9);
            ctx.fill();
            for (let i = 0; i < samples.length; ++i)
                below[i] += rates[i][idx];
        }

        // Hover crosshair.
        if (this.hoverX !== undefined && this.hoverX >= plot.x && this.hoverX <= plot.x + plot.w) {
            ctx.strokeStyle = Palette.crosshair;
            ctx.beginPath();
            ctx.moveTo(Math.round(this.hoverX) + 0.5, plot.y);
            ctx.lineTo(Math.round(this.hoverX) + 0.5, plot.y + plot.h);
            ctx.stroke();
        }
        ctx.restore();

        // Axis line and labels.
        ctx.strokeStyle = Palette.faint;
        ctx.beginPath();
        ctx.moveTo(plot.x, axisY + 0.5);
        ctx.lineTo(plot.x + plot.w, axisY + 0.5);
        ctx.stroke();

        ctx.fillStyle = Palette.dim;
        ctx.font = `10px ${Font}`;
        ctx.textAlign = "right";
        ctx.fillText(compact(maxActive), plot.x - 6, yUp(maxActive) + 4);
        ctx.fillText(compact(maxActive / 2), plot.x - 6, yUp(maxActive / 2) + 4);
        ctx.fillText("0", plot.x - 6, axisY + 4);
        ctx.fillText(`${compact(maxRate)}/s`, plot.x - 6, plot.y + plot.h);
        ctx.textAlign = "center";
        for (let t = Math.ceil(start / step) * step; t <= now; t += step) {
            if (now - t < step * 0.4)
                continue;
            ctx.fillText(clock(t, step < 60000), xOf(t), plot.y + plot.h + 14);
        }
        ctx.textAlign = "right";
        ctx.fillText("now", plot.x + plot.w, plot.y + plot.h + 14);
        ctx.textAlign = "left";

        // What each half means, in the outer corners where the data rarely
        // reaches. The colored words double as the legend.
        const sep: [string, string] = ["  \u00b7  ", Palette.faint];
        const captionW = capacityOnScale ? plot.w - 12 : plot.w - 190;
        this.caption(plot.x + 6, plot.y + 4, captionW, [
            ["Busy slots", Palette.text], [" by client", Palette.dim], sep,
            ["waiting to start", Palette.queued], sep, ["- - capacity", Palette.capacity]
        ]);
        this.caption(plot.x + 6, plot.y + plot.h - 20, plot.w - 12, [
            ["Finished per second", Palette.text], sep,
            ["cache hits", Palette.hit], sep, ["compiled", Palette.compile], sep, ["failed", Palette.fail]
        ]);
    }

    // Text runs on a translucent backing so they stay readable over the
    // chart. Runs that don't fit in maxW are left out.
    private caption(x: number, y: number, maxW: number, runs: Array<[string, string]>): void {
        const ctx = this.ctx;
        const fonts = runs.map((_r, i) => i === 0 ? `600 11px ${Font}` : `11px ${Font}`);
        let count = 0, width = 0;
        for (let i = 0; i < runs.length; ++i) {
            const w = this.measure(runs[i][0], fonts[i]);
            if (width + w > maxW - 12)
                break;
            width += w;
            ++count;
        }
        // Don't end on a separator.
        while (count > 1 && runs[count - 1][0].trim() === "\u00b7") {
            --count;
            width -= this.measure(runs[count][0], fonts[count]);
        }
        if (!count)
            return;
        ctx.globalAlpha = 0.82;
        ctx.fillStyle = Palette.panel;
        roundRect(ctx, x, y, width + 12, 16, 4);
        ctx.fill();
        ctx.globalAlpha = 1;
        let cx = x + 6;
        for (let i = 0; i < count; ++i) {
            ctx.font = fonts[i];
            ctx.fillStyle = runs[i][1];
            ctx.fillText(runs[i][0], cx, y + 12);
            cx += this.measure(runs[i][0], fonts[i]);
        }
    }

    // ------------------------------------------------------------ builders

    private drawBuilders(r: Rect, now: number): void {
        const ctx = this.ctx;
        this.panel(r);
        const builders = this.model.sortedBuilders();
        this.title(r, `Builders (${builders.length}) - ${this.model.capacity} slots`, [
            ["compiling", Palette.compile], ["waiting", Palette.queued], ["cache hit", Palette.hit], ["failed", Palette.fail]
        ]);
        this.tiles = [];
        this.tileByBuilder.clear();
        if (!builders.length) {
            this.empty(r, "No builders connected");
            return;
        }

        const area: Rect = { x: r.x + 10, y: r.y + 30, w: r.w - 20, h: r.h - 38 };
        let layout: TileLayout[] = undefined;
        for (let cell = 26; cell >= 4; --cell) {
            layout = this.layoutTiles(builders, area, cell, cell === 4);
            if (layout)
                break;
        }

        const animate = this.animate;
        for (const t of layout) {
            if (t.y > r.y + r.h)
                continue;
            const b = t.builder;
            this.tiles.push(t);
            this.tileByBuilder.set(b, t);

            ctx.fillStyle = Palette.tile;
            roundRect(ctx, t.x, t.y, t.w, t.h, 4);
            ctx.fill();
            ctx.strokeStyle = Palette.panelEdge;
            roundRect(ctx, t.x + 0.5, t.y + 0.5, t.w - 1, t.h - 1, 4);
            ctx.stroke();

            // Header
            const headerFont = t.cell >= 10 ? 11 : 9;
            ctx.font = `${headerFont}px ${Font}`;
            let busy = 0;
            b.cells.forEach(j => { if (j) ++busy; });
            const right = b.overflow.length ? `+${b.overflow.length}` : `${busy}/${b.slots}`;
            const rw = this.measure(right, ctx.font);
            ctx.fillStyle = b.overflow.length ? Palette.queued : Palette.dim;
            ctx.fillText(right, t.x + t.w - 6 - rw, t.cellY - 5);
            ctx.fillStyle = Palette.text;
            // Keep the end: addresses and numbered names differ there.
            ctx.fillText(this.fit(b.displayName, t.w - 16 - rw, true), t.x + 6, t.cellY - 5);

            // Cells
            const step = t.cell + t.gap;
            for (let i = 0; i < b.slots; ++i) {
                const cx = t.cellX + (i % t.cols) * step;
                const cy = t.cellY + Math.floor(i / t.cols) * step;
                const job = b.cells[i];
                if (!job) {
                    ctx.fillStyle = Palette.cellEmpty;
                    ctx.fillRect(cx, cy, t.cell, t.cell);
                } else {
                    const dim = this.focus && this.focus !== job.client;
                    ctx.globalAlpha = dim ? 0.18 : 1;
                    if (job.state === "compiling") {
                        ctx.fillStyle = job.client.color;
                        ctx.fillRect(cx, cy, t.cell, t.cell);
                    } else {
                        ctx.fillStyle = Palette.cellEmpty;
                        ctx.fillRect(cx, cy, t.cell, t.cell);
                        ctx.fillStyle = withAlpha(job.client.color, 0.3);
                        ctx.fillRect(cx, cy, t.cell, t.cell);
                        // Green outline: the scheduler picked this builder because it has the object cached.
                        ctx.strokeStyle = job.predictedHit ? Palette.hit : Palette.queued;
                        ctx.strokeRect(cx + 0.5, cy + 0.5, t.cell - 1, t.cell - 1);
                    }
                    ctx.globalAlpha = 1;
                }
                const fx = animate ? b.cellFx[i] : undefined;
                if (fx) {
                    const p = (now - fx.t) / FxMs;
                    if (p >= 1 || p < 0) {
                        b.cellFx[i] = undefined;
                    } else {
                        ctx.globalAlpha = Math.pow(1 - p, 1.5);
                        ctx.fillStyle = fx.outcome === "hit" ? Palette.hit : fx.outcome === "failed" ? Palette.fail
                            : fx.outcome === "dropped" ? Palette.dim : fx.client.color;
                        ctx.fillRect(cx, cy, t.cell, t.cell);
                        if (fx.outcome === "hit" && t.cell >= 8) {
                            ctx.globalAlpha = (1 - p) * 0.7;
                            ctx.strokeStyle = Palette.hit;
                            ctx.beginPath();
                            ctx.arc(cx + t.cell / 2, cy + t.cell / 2, t.cell * (0.45 + p * 0.6), 0, Math.PI * 2);
                            ctx.stroke();
                        }
                        ctx.globalAlpha = 1;
                    }
                }
            }

            // Session hit ratio for this builder.
            // Failed compiles are part of totalCompiles too.
            const total = b.totalHits + b.totalCompiles;
            const by = t.y + t.h - 7;
            if (total) {
                this.ratioBar(t.x + 6, by, t.w - 12, 3, [[b.totalHits, Palette.hit], [Math.max(0, b.totalCompiles - b.totalFailures), withAlpha(Palette.compile, 0.7)], [Math.min(b.totalFailures, b.totalCompiles), Palette.fail]]);
            } else {
                ctx.fillStyle = Palette.cellEmpty;
                ctx.fillRect(t.x + 6, by, t.w - 12, 3);
            }
        }
        if (this.tiles.length < builders.length) {
            ctx.fillStyle = Palette.dim;
            ctx.font = `11px ${Font}`;
            ctx.textAlign = "right";
            ctx.fillText(`+${builders.length - this.tiles.length} more builders`, r.x + r.w - 10, r.y + r.h - 6);
            ctx.textAlign = "left";
        }
    }

    private layoutTiles(builders: LiveBuilder[], area: Rect, cell: number, force: boolean): TileLayout[] | undefined {
        const gap = cell >= 8 ? 2 : 1;
        const header = cell >= 10 ? 18 : 14;
        const inner = 6;
        const ret: TileLayout[] = [];
        let x = area.x, y = area.y, rowH = 0;
        const tileGap = 8;
        for (const b of builders) {
            const slots = Math.max(1, b.slots);
            let cols = Math.min(slots, Math.ceil(Math.sqrt(slots * 3)));
            const minW = cell >= 10 ? 96 : 70;
            while (cols < slots && cols * (cell + gap) - gap + inner * 2 < minW)
                ++cols;
            const rows = Math.ceil(slots / cols);
            const w = Math.max(minW, cols * (cell + gap) - gap + inner * 2);
            const h = header + rows * (cell + gap) - gap + inner + 8;
            if (w > area.w && !force)
                return undefined;
            if (x + w > area.x + area.w && x > area.x) {
                x = area.x;
                y += rowH + tileGap;
                rowH = 0;
            }
            ret.push({ builder: b, x, y, w, h, cellX: x + inner, cellY: y + header, cell, gap, cols });
            x += w + tileGap;
            rowH = Math.max(rowH, h);
        }
        if (!force && y + rowH > area.y + area.h)
            return undefined;
        return ret;
    }

    // ------------------------------------------------------------- clients

    private drawClients(r: Rect, now: number): void {
        const ctx = this.ctx;
        this.panel(r);
        const all = this.model.sortedClients();
        const activeCount = all.filter(c => c.jobs.size).length;
        const titleText = `Clients (${activeCount} active)`;
        this.title(r, titleText, []);
        this.rows = [];
        this.rowByClient.clear();
        this.moreRow = undefined;
        if (!all.length) {
            this.empty(r, "No client activity");
            return;
        }

        const listY = r.y + 30;
        const fit = Math.max(1, Math.floor((r.h - 34) / RowH));
        let list = all;
        if (list.length > fit)
            list = all.filter(c => c.jobs.size || c === this.focus);
        let hidden = all.length - list.length;
        if (list.length > fit) {
            hidden += list.length - fit;
            list = list.slice(0, fit);
        }

        // Note about hidden clients goes in the header, next to the title.
        // Particles for hidden clients fly to it.
        if (hidden > 0) {
            const nx = r.x + 10 + this.measure(titleText, `600 12px ${Font}`) + 8;
            ctx.fillStyle = Palette.dim;
            ctx.font = `11px ${Font}`;
            const shown = new Set(list);
            const onlyIdle = all.every(c => shown.has(c) || !c.jobs.size);
            const note = this.fit(`+${hidden} ${onlyIdle ? "idle " : ""}hidden`, Math.max(0, r.x + r.w - 10 - nx));
            ctx.fillText(note, nx, r.y + 19);
            this.moreRow = { x: nx, y: r.y + 6, w: this.measure(note, ctx.font), h: 18 };
            this.rows.push(this.moreRow);
        }

        const capacity = Math.max(1, this.model.capacity);
        const x = r.x + 8, w = r.w - 16;
        list.forEach((c, i) => {
            const y = listY + i * RowH;
            const row: RowLayout = { x, y, w, h: RowH - 4, client: c };
            this.rows.push(row);
            this.rowByClient.set(c, row);
            const idle = !c.jobs.size;
            const dim = (this.focus && this.focus !== c) || idle;

            ctx.fillStyle = this.focus === c ? Palette.tileFocus : Palette.tile;
            roundRect(ctx, x, y, w, row.h, 4);
            ctx.fill();
            if (this.focus === c) {
                ctx.strokeStyle = c.color;
                roundRect(ctx, x + 0.5, y + 0.5, w - 1, row.h - 1, 4);
                ctx.stroke();
            }

            ctx.globalAlpha = dim ? 0.45 : 1;
            ctx.fillStyle = c.color;
            ctx.fillRect(x, y, 5, row.h);

            // Counts on the right: compiling, waiting.
            ctx.font = `600 13px ${Font}`;
            const active = String(c.compiling);
            const aw = this.measure(active, ctx.font);
            ctx.font = `11px ${Font}`;
            const waiting = c.scheduled ? ` +${c.scheduled}` : "";
            const ww = waiting ? this.measure(waiting, ctx.font) : 0;
            const rx = x + w - 8;
            ctx.fillStyle = Palette.queued;
            ctx.fillText(waiting, rx - ww, y + 16);
            ctx.fillStyle = Palette.text;
            ctx.font = `600 13px ${Font}`;
            ctx.fillText(active, rx - ww - aw, y + 16);

            ctx.font = `13px ${Font}`;
            ctx.fillStyle = Palette.text;
            ctx.fillText(this.fit(c.displayName + (c.url ? " \u2197" : ""), w - 30 - aw - ww), x + 12, y + 16);

            // Share of the farm, then session cache hit ratio.
            const by = y + row.h - 11;
            const shareW = Math.round((w - 20) * 0.55);
            ctx.fillStyle = Palette.cellEmpty;
            ctx.fillRect(x + 12, by, shareW, 5);
            ctx.fillStyle = c.color;
            ctx.fillRect(x + 12, by, Math.min(shareW, shareW * c.compiling / capacity), 5);
            ctx.fillStyle = withAlpha(Palette.queued, 0.8);
            ctx.fillRect(x + 12 + Math.min(shareW, shareW * c.compiling / capacity), by,
                         Math.max(0, Math.min(shareW * (1 - c.compiling / capacity), shareW * c.scheduled / capacity)), 5);

            const done = c.totalHits + c.totalCompiles;
            const hx = x + 20 + shareW;
            const hw = x + w - 8 - hx;
            ctx.font = `10px ${Font}`;
            const label = done ? `${pct(c.totalHits / done)} hit` : "";
            const lw = this.measure(label, ctx.font);
            if (done) {
                ctx.fillStyle = c.totalHits ? Palette.hit : Palette.dim;
                ctx.fillText(label, x + w - 8 - lw, by + 6);
                this.ratioBar(hx, by + 1, Math.max(0, hw - lw - 6), 3, [[c.totalHits, Palette.hit], [c.totalCompiles, withAlpha(Palette.compile, 0.7)]]);
            }
            ctx.globalAlpha = 1;
        });

    }

    // ---------------------------------------------------------------- feed

    private drawFeed(r: Rect, now: number): void {
        const ctx = this.ctx;
        this.panel(r);
        this.title(r, "Recent", [["hit", Palette.hit], ["compiled", Palette.compile], ["failed", Palette.fail]]);
        const events = this.model.events;
        const lines = Math.floor((r.h - 34) / FeedLineH);
        const x = r.x + 10, w = r.w - 20;
        let y = r.y + 30 + 12;
        ctx.font = `11px ${Font}`;
        let shown = 0;
        for (let i = events.length - 1; i >= 0 && shown < lines; --i) {
            const e = events[i];
            if (this.focus && e.client !== this.focus)
                continue;
            ++shown;
            const age = now - e.t;
            ctx.globalAlpha = age < 400 ? 1 : Math.max(0.55, 1 - (age - 400) / 20000);
            const color = e.outcome === "hit" ? Palette.hit : e.outcome === "failed" ? Palette.fail : Palette.compile;
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(x + 4, y - 4, 3.5, 0, Math.PI * 2);
            ctx.fill();

            const tag = e.outcome === "hit" ? "HIT" : e.outcome === "failed" ? "FAIL" : formatDuration(e.duration);
            const tw = this.measure(tag, ctx.font);
            ctx.fillText(tag, x + w - tw, y);

            const who = e.client ? e.client.displayName : "";
            const whoMax = Math.min(w * 0.35, this.measure(who, ctx.font));
            const whoTxt = this.fit(who, whoMax);
            const whoW = this.measure(whoTxt, ctx.font);
            ctx.fillStyle = e.client ? ink(e.client.color) : Palette.dim;
            ctx.fillText(whoTxt, x + w - tw - 10 - whoW, y);

            ctx.fillStyle = Palette.text;
            ctx.fillText(this.fit(basename(e.sourcePath) || `job ${e.cell}`, w - 26 - tw - whoW - 10), x + 14, y);
            y += FeedLineH;
        }
        ctx.globalAlpha = 1;
        if (!shown)
            this.empty(r, "Waiting for jobs...");
    }

    // ----------------------------------------------------------- particles

    private spawn(e: LiveEvent): void {
        if (!this.animate || e.outcome === "dropped" || !e.builder || e.cell < 0)
            return;
        const tile = this.tileByBuilder.get(e.builder);
        if (!tile)
            return;
        const isHit = e.outcome === "hit";
        const now = Date.now();
        const tk = this.tokens;
        const dt = Math.min(1, (now - tk.t) / 1000);
        tk.t = now;
        tk.hit = Math.min(ParticleRates.hit / 4, tk.hit + dt * ParticleRates.hit);
        tk.compiled = Math.min(ParticleRates.compiled / 4, tk.compiled + dt * ParticleRates.compiled);
        tk.failed = Math.min(ParticleRates.failed / 4, tk.failed + dt * ParticleRates.failed);
        if (tk[e.outcome] < 1 || this.particles.length >= MaxParticles)
            return;
        --tk[e.outcome];
        const step = tile.cell + tile.gap;
        const x0 = tile.cellX + (e.cell % tile.cols) * step + tile.cell / 2;
        const y0 = tile.cellY + Math.floor(e.cell / tile.cols) * step + tile.cell / 2;
        const row = (e.client && this.rowByClient.get(e.client)) || this.moreRow;
        if (!row)
            return;
        const x1 = row.x + 3, y1 = row.y + row.h / 2;
        // Head right along the builder row first, then bend into the client
        // column, so the particles stay off the timeline.
        this.particles.push({
            x0, y0, x1, y1,
            cx: x0 + (x1 - x0) * (0.75 + Math.random() * 0.2),
            cy: y0 + (y1 - y0) * Math.random() * 0.15,
            t0: now,
            dur: 750 + Math.random() * 350,
            color: isHit ? Palette.hit : e.outcome === "failed" ? Palette.fail : e.client ? e.client.color : Palette.compile,
            r: isHit || e.outcome === "failed" ? 3 : 1.6,
            client: e.client
        });
    }

    private drawParticles(now: number): void {
        if (!this.particles.length)
            return;
        const ctx = this.ctx;
        const keep: Particle[] = [];
        for (const p of this.particles) {
            const raw = (now - p.t0) / p.dur;
            if (raw >= 1)
                continue;
            keep.push(p);
            if (this.focus && p.client !== this.focus)
                continue;
            ctx.fillStyle = p.color;
            for (let k = 3; k >= 0; --k) {
                const t = ease(Math.max(0, raw - k * 0.035));
                const u = 1 - t;
                const x = u * u * p.x0 + 2 * u * t * p.cx + t * t * p.x1;
                const y = u * u * p.y0 + 2 * u * t * p.cy + t * t * p.y1;
                ctx.globalAlpha = (k === 0 ? 1 : 0.5 - k * 0.12) * (p.r < 2 ? 0.7 : 1);
                ctx.beginPath();
                ctx.arc(x, y, p.r * (1 - k * 0.18), 0, Math.PI * 2);
                ctx.fill();
            }
        }
        ctx.globalAlpha = 1;
        this.particles = keep;
    }

    // ------------------------------------------------------------- helpers

    private panel(r: Rect): void {
        const ctx = this.ctx;
        ctx.fillStyle = Palette.panel;
        roundRect(ctx, r.x, r.y, r.w, r.h, 6);
        ctx.fill();
        ctx.strokeStyle = Palette.panelEdge;
        ctx.lineWidth = 1;
        roundRect(ctx, r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1, 6);
        ctx.stroke();
    }

    private title(r: Rect, text: string, legend: Array<[string, string]>): void {
        const ctx = this.ctx;
        ctx.font = `600 12px ${Font}`;
        ctx.fillStyle = Palette.text;
        ctx.fillText(text, r.x + 10, r.y + 19);
        let x = r.x + r.w - 10;
        ctx.font = `10px ${Font}`;
        const minX = r.x + 20 + this.measure(text, `600 12px ${Font}`);
        for (let i = legend.length - 1; i >= 0; --i) {
            const [label, color] = legend[i];
            const w = this.measure(label, ctx.font);
            if (x - w - 14 < minX)
                break;
            x -= w;
            ctx.fillStyle = Palette.dim;
            ctx.fillText(label, x, r.y + 18);
            ctx.fillStyle = color;
            ctx.fillRect(x - 12, r.y + 10, 8, 8);
            x -= 24;
        }
    }

    private empty(r: Rect, text: string): void {
        const ctx = this.ctx;
        ctx.fillStyle = Palette.faint;
        ctx.font = `13px ${Font}`;
        ctx.textAlign = "center";
        ctx.fillText(text, r.x + r.w / 2, r.y + r.h / 2 + 10);
        ctx.textAlign = "left";
    }

    private ratioBar(x: number, y: number, w: number, h: number, parts: Array<[number, string]>): void {
        const ctx = this.ctx;
        const total = parts.reduce((a, p) => a + p[0], 0);
        ctx.fillStyle = Palette.cellEmpty;
        ctx.fillRect(x, y, w, h);
        if (!total)
            return;
        let cx = x;
        for (const [v, color] of parts) {
            const pw = w * v / total;
            ctx.fillStyle = color;
            ctx.fillRect(cx, y, pw, h);
            cx += pw;
        }
    }

    private measure(text: string, font: string): number {
        const key = font + "\n" + text;
        let w = this.textCache.get(key);
        if (w === undefined) {
            if (this.textCache.size > 20000)
                this.textCache.clear();
            const prev = this.ctx.font;
            this.ctx.font = font;
            w = this.ctx.measureText(text).width;
            this.ctx.font = prev;
            this.textCache.set(key, w);
        }
        return w;
    }

    private fit(text: string, maxW: number, keepEnd?: boolean): string {
        const font = this.ctx.font;
        if (maxW <= 0)
            return "";
        if (this.measure(text, font) <= maxW)
            return text;
        const cut = (n: number) => keepEnd ? "..." + text.substring(text.length - n) : text.substring(0, n) + "...";
        let lo = 0, hi = text.length;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (this.measure(cut(mid), font) <= maxW)
                lo = mid;
            else
                hi = mid - 1;
        }
        return lo ? cut(lo) : "";
    }
}

function inside(x: number, y: number, r: Rect): boolean {
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

// Client colors are tuned for filling areas. As text on a light background the
// pale ones get hard to read, so darken them there.
const inkCache = new Map<string, string>();
function ink(color: string): string {
    if (Palette.dark || !/^#[0-9a-fA-F]{6}$/.test(color))
        return color;
    let ret = inkCache.get(color);
    if (!ret) {
        const v = parseInt(color.substring(1), 16);
        const d = (c: number) => ("0" + Math.round(c * 0.62).toString(16)).slice(-2);
        ret = "#" + d((v >> 16) & 0xff) + d((v >> 8) & 0xff) + d(v & 0xff);
        inkCache.set(color, ret);
    }
    return ret;
}

function withAlpha(hex: string, a: number): string {
    if (!/^#[0-9a-fA-F]{6}$/.test(hex))
        return hex;
    const v = parseInt(hex.substring(1), 16);
    return `rgba(${(v >> 16) & 0xff},${(v >> 8) & 0xff},${v & 0xff},${Math.max(0, Math.min(1, a))})`;
}

function ease(t: number): number {
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

function niceCeil(v: number): number {
    if (v <= 1)
        return 1;
    const mag = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
        if (m * mag >= v)
            return m * mag;
    }
    return 10 * mag;
}

function gridStep(windowMs: number): number {
    const minutes = windowMs / 60000;
    if (minutes <= 2) return 15000;
    if (minutes <= 5) return 60000;
    if (minutes <= 15) return 2 * 60000;
    return 5 * 60000;
}

function pct(v: number): string {
    if (!isFinite(v))
        return "-";
    return `${(v * 100).toFixed(v < 0.1 && v > 0 ? 1 : 0)}%`;
}

function compact(n: number): string {
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e4) return `${(n / 1e3).toFixed(1)}k`;
    return String(Math.round(n * 10) / 10);
}

function clock(t: number, seconds?: boolean): string {
    const d = new Date(t);
    const p = (n: number) => ("0" + n).slice(-2);
    return `${p(d.getHours())}:${p(d.getMinutes())}` + (seconds ? `:${p(d.getSeconds())}` : "");
}
