import { Component, AfterViewInit, OnDestroy, ElementRef, ViewChild, NgZone } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { ConfigService } from '../config.service';
import { BuilderInfoComponent } from '../builder-info/builder-info.component';
import { LiveModelService } from './live-model.service';
import { LiveRenderer, HitResult } from './live-renderer';
import { LiveBuilder, LiveClient, LiveJob, Sample, Palette, basename, formatDuration, setTheme } from './live-model';

@Component({
    selector: 'app-live',
    templateUrl: './live.component.html',
    styleUrls: ['./live.component.css']
})
export class LiveComponent implements AfterViewInit, OnDestroy {
    @ViewChild('canvas') canvasRef: ElementRef<HTMLCanvasElement>;
    @ViewChild('host') hostRef: ElementRef<HTMLDivElement>;
    @ViewChild('tooltip') tooltipRef: ElementRef<HTMLDivElement>;

    private renderer: LiveRenderer;
    private destroyed = false;
    private configKey: number;
    private onResize = () => this.resize();
    private mouse: { x: number; y: number } = undefined;
    private lastTooltip = 0;
    private lastSize = "";
    private darkQuery: MediaQueryList = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : undefined;
    private onSystemTheme = () => this.applyTheme();

    constructor(private live: LiveModelService, private config: ConfigService,
                private zone: NgZone, private dialog: MatDialog) {
    }

    ngAfterViewInit(): void {
        const canvas = this.canvasRef.nativeElement;
        this.renderer = new LiveRenderer(canvas, this.live.model);
        this.applyConfig();
        this.configKey = this.config.onChange(() => this.applyConfig());
        if (this.darkQuery)
            this.darkQuery.addEventListener("change", this.onSystemTheme);

        this.zone.runOutsideAngular(() => {
            window.addEventListener("resize", this.onResize);
            canvas.addEventListener("mousemove", e => this.onMouseMove(e));
            canvas.addEventListener("mouseleave", () => this.onMouseLeave());
            canvas.addEventListener("click", e => this.onClick(e));
            canvas.addEventListener("dblclick", e => this.onDoubleClick(e));
            canvas.addEventListener("contextmenu", e => this.onContextMenu(e));
            const frame = (ts: number) => {
                if (this.destroyed)
                    return;
                // Checked every frame: when switching tabs the previous page
                // is still above us for a moment, and nothing fires when it
                // goes away.
                this.resize();
                const now = Date.now();
                this.renderer.draw(now);
                if (this.mouse && now - this.lastTooltip > 200)
                    this.updateTooltip();
                window.requestAnimationFrame(frame);
            };
            window.requestAnimationFrame(frame);
        });
    }

    ngOnDestroy(): void {
        this.destroyed = true;
        window.removeEventListener("resize", this.onResize);
        if (this.darkQuery)
            this.darkQuery.removeEventListener("change", this.onSystemTheme);
        this.config.remove(this.configKey);
        if (this.renderer)
            this.renderer.destroy();
    }

    private applyConfig(): void {
        const r = this.renderer;
        r.sideWidth = this.config.get("chart-legend-space", 400);
        r.windowMs = Math.max(30, Math.min(1800, this.config.get("live-window", 300) || 300)) * 1000;
        r.animate = !this.config.get("noAnimate", false);
        this.applyTheme();
    }

    // "dark", "light" or "auto" (follow the OS setting).
    private applyTheme(): void {
        const pref = this.config.get("live-theme", "dark");
        const light = pref === "light" || (pref === "auto" && !!this.darkQuery && !this.darkQuery.matches);
        setTheme(light ? "light" : "dark");
        this.hostRef.nativeElement.classList.toggle("light", light);
    }

    private resize(): void {
        if (this.destroyed)
            return;
        const host = this.hostRef.nativeElement;
        const rect = host.getBoundingClientRect();
        const width = host.clientWidth;
        const height = Math.max(420, window.innerHeight - rect.top - 24);
        const dpr = window.devicePixelRatio || 1;
        const size = `${width}x${height}@${dpr}`;
        if (size === this.lastSize)
            return;
        this.lastSize = size;
        this.renderer.resize(width, height, dpr);
    }

    private pos(e: MouseEvent): { x: number; y: number } {
        const rect = this.canvasRef.nativeElement.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    private onMouseMove(e: MouseEvent): void {
        this.mouse = this.pos(e);
        this.updateTooltip();
    }

    private onMouseLeave(): void {
        this.mouse = undefined;
        this.renderer.hoverX = undefined;
        this.tooltipRef.nativeElement.style.display = "none";
        this.canvasRef.nativeElement.style.cursor = "default";
    }

    private onClick(e: MouseEvent): void {
        const hit = this.renderer.hitTest(this.pos(e).x, this.pos(e).y);
        if (hit && hit.kind === "client") {
            this.renderer.focus = this.renderer.focus === hit.client ? undefined : hit.client;
        } else if (hit && hit.kind === "builder" && hit.job) {
            this.renderer.focus = this.renderer.focus === hit.job.client ? undefined : hit.job.client;
        } else if (!hit) {
            this.renderer.focus = undefined;
        }
        this.updateTooltip();
    }

    private onDoubleClick(e: MouseEvent): void {
        const hit = this.renderer.hitTest(this.pos(e).x, this.pos(e).y);
        if (hit && hit.kind === "client" && hit.client.url)
            window.open(hit.client.url, "_blank");
    }

    private onContextMenu(e: MouseEvent): void {
        const hit = this.renderer.hitTest(this.pos(e).x, this.pos(e).y);
        const client = hit && hit.kind === "client" ? hit.client : hit && hit.kind === "builder" && hit.job ? hit.job.client : undefined;
        if (!client)
            return;
        e.preventDefault();
        const jobs = Array.from(client.jobs).map(j => ({
            client: { name: client.name },
            sourcePath: j.sourcePath,
            builder: { ip: j.builder ? j.builder.displayName : "?" },
            date: `${j.state} ${formatDuration(Date.now() - (j.startedAt || j.scheduledAt))}`
        }));
        this.zone.run(() => {
            this.dialog.open(BuilderInfoComponent, {
                data: { client: { name: client.name, modifiedName: client.displayName }, jobs }
            });
        });
    }

    private updateTooltip(): void {
        this.lastTooltip = Date.now();
        const tip = this.tooltipRef.nativeElement;
        if (!this.mouse) {
            tip.style.display = "none";
            return;
        }
        const hit = this.renderer.hitTest(this.mouse.x, this.mouse.y);
        this.renderer.hoverX = hit && hit.kind === "timeline" ? this.mouse.x : undefined;
        this.canvasRef.nativeElement.style.cursor = hit && (hit.kind === "client" || hit.kind === "builder") ? "pointer" : "default";
        const html = hit ? this.tooltipHtml(hit) : "";
        if (!html) {
            tip.style.display = "none";
            return;
        }
        tip.innerHTML = html;
        tip.style.display = "block";
        const host = this.hostRef.nativeElement;
        const tw = tip.offsetWidth, th = tip.offsetHeight;
        let x = this.mouse.x + 16, y = this.mouse.y + 16;
        if (x + tw > host.clientWidth - 4)
            x = this.mouse.x - tw - 16;
        if (y + th > this.renderer.height - 4)
            y = Math.max(4, this.renderer.height - th - 4);
        tip.style.left = Math.max(4, x) + "px";
        tip.style.top = y + "px";
    }

    private tooltipHtml(hit: HitResult): string {
        switch (hit.kind) {
        case "builder": return this.builderTip(hit.builder, hit.job);
        case "client": return this.clientTip(hit.client);
        case "timeline": return this.sampleTip(hit.sample);
        case "kpi": return this.kpiTip(hit.key);
        default: return "";
        }
    }

    private builderTip(b: LiveBuilder, job?: LiveJob): string {
        const now = Date.now();
        const parts: string[] = [];
        if (job) {
            parts.push(`<div class="h">${esc(basename(job.sourcePath))}</div>`);
            parts.push(`<div class="dim">${esc(job.sourcePath)}</div>`);
            parts.push(row("client", swatch(job.client.color) + esc(job.client.displayName)));
            parts.push(row("state", job.state === "compiling"
                ? `compiling for ${formatDuration(now - job.startedAt)}`
                : `<span style="color:${Palette.queued}">waiting ${formatDuration(now - job.scheduledAt)}</span> (upload / builder queue)`));
            if (job.startedAt)
                parts.push(row("dispatch", formatDuration(job.startedAt - job.scheduledAt)));
            if (job.predictedHit !== undefined)
                parts.push(row("routing", job.predictedHit
                    ? `<span style="color:${Palette.hit}">builder has it cached</span>`
                    : "by load (not cached anywhere)"));
            parts.push(`<div class="sep"></div>`);
        }
        let busy = 0;
        b.cells.forEach(j => { if (j) ++busy; });
        const total = b.totalHits + b.totalCompiles;
        parts.push(`<div class="h">${esc(b.displayName)}</div>`);
        parts.push(row("address", esc(`${b.hostname ? b.hostname + " " : ""}${b.ip}:${b.port}`)));
        parts.push(row("slots", `${busy} / ${b.slots}` + (b.overflow.length ? ` <span style="color:${Palette.queued}">+${b.overflow.length} queued</span>` : "")));
        parts.push(row("session", `<span style="color:${Palette.hit}">${b.totalHits} hits</span>, ${b.totalCompiles} compiles` +
                       (b.totalFailures ? `, <span style="color:${Palette.fail}">${b.totalFailures} failed</span>` : "") +
                       (total ? ` (${Math.round(b.totalHits / total * 100)}% hit)` : "")));
        if (b.labels.length)
            parts.push(row("labels", esc(b.labels.join(", "))));
        if (b.npmVersion)
            parts.push(row("version", esc(b.npmVersion)));
        if (b.system)
            parts.push(row("system", esc(b.system)));
        if (!job)
            parts.push(`<div class="dim">click a slot to focus its client</div>`);
        return parts.join("");
    }

    private clientTip(c: LiveClient): string {
        const now = Date.now();
        const parts: string[] = [];
        parts.push(`<div class="h">${swatch(c.color)}${esc(c.displayName)}</div>`);
        parts.push(row("host", esc(`${c.user ? c.user + "@" : ""}${c.hostname || ""} ${c.ip}`)));
        parts.push(row("now", `${c.compiling} compiling` + (c.scheduled ? `, <span style="color:${Palette.queued}">${c.scheduled} waiting</span>` : "")));
        const done = c.totalHits + c.totalCompiles;
        parts.push(row("session", `<span style="color:${Palette.hit}">${c.totalHits} hits</span>, ${c.totalCompiles} compiles` +
                       (c.totalFailures ? `, <span style="color:${Palette.fail}">${c.totalFailures} failed</span>` : "") +
                       (done ? ` (${Math.round(c.totalHits / done * 100)}% hit)` : "")));
        parts.push(row("seen", `${formatDuration(now - c.firstSeen)} ago`));
        const jobs = Array.from(c.jobs).sort((a, b) => a.scheduledAt - b.scheduledAt).slice(0, 8);
        if (jobs.length) {
            parts.push(`<div class="sep"></div>`);
            jobs.forEach(j => {
                const state = j.state === "compiling"
                    ? formatDuration(now - j.startedAt)
                    : `<span style="color:${Palette.queued}">waiting</span>`;
                parts.push(row(esc(basename(j.sourcePath)), `${state} on ${esc(j.builder ? j.builder.displayName : "?")}`));
            });
            if (c.jobs.size > jobs.length)
                parts.push(`<div class="dim">... ${c.jobs.size - jobs.length} more</div>`);
        }
        parts.push(`<div class="dim">click to focus${c.url ? ", double-click to open" : ""}, right-click for job list</div>`);
        return parts.join("");
    }

    private kpiTip(key: string): string {
        const m = this.live.model;
        const now = Date.now();
        const w60 = m.windowStats(60, now);
        const w10 = m.windowStats(10, now);
        const st = m.stats || {};
        const hit = (n: number) => `<span style="color:${Palette.hit}">${n.toLocaleString()}</span>`;
        const rate = (h: number, c: number) => h + c ? ` (${(h / (h + c) * 100).toFixed(1)}%)` : "";
        const parts: string[] = [];
        switch (key) {
        case "slots": {
            const scheduled = m.scheduledCount;
            parts.push(`<div class="h">Slots</div>`);
            parts.push(row("compiling", String(m.jobs.size - scheduled)));
            parts.push(row("waiting", `${scheduled} <span class="dim">(reserved, not started yet)</span>`));
            parts.push(row("capacity", `${m.capacity} on ${m.builders.size} builders`));
            const peaks = Object.keys(st).filter(k => st[k] && typeof st[k] === "object" && "activeJobs" in st[k]);
            if (peaks.length) {
                parts.push(`<div class="sep"></div><div class="dim">peaks reported by the scheduler</div>`);
                peaks.forEach(k => parts.push(row(esc(k), `${st[k].activeJobs} jobs, ${(st[k].utilization * 100).toFixed(1)}%`)));
            }
            break;
        }
        case "cache": {
            parts.push(`<div class="h">Cache hits</div>`);
            parts.push(row("last 10s", `${hit(w10.hits)} / ${w10.started} compiles${rate(w10.hits, w10.started)}`));
            parts.push(row("last 60s", `${hit(w60.hits)} / ${w60.started} compiles${rate(w60.hits, w60.started)}`));
            parts.push(row("this session", `${hit(m.sessionHits)} / ${m.sessionStarted} compiles${rate(m.sessionHits, m.sessionStarted)}`));
            if (st.cacheHits !== undefined)
                parts.push(row("scheduler lifetime", `${hit(st.cacheHits)} / ${(st.jobsStarted || 0).toLocaleString()} compiles${rate(st.cacheHits, st.jobsStarted || 0)}`));
            parts.push(`<div class="sep"></div>`);
            if (m.hasPredictions) {
                const p = m.prediction;
                parts.push(`<div class="dim">routed to a builder that had the object cached:</div>`);
                parts.push(row("came back as hits", `${hit(p.hits)}${rate(p.hits, p.misses)}`));
                parts.push(row("compiled anyway", `${p.misses} <span class="dim">(stale cache info)</span>`));
                parts.push(row("unexpected hits", String(p.unpredictedHits)));
            } else {
                parts.push(`<div class="dim">This scheduler doesn't say which jobs it routed for a cache hit (jobScheduled.objectCache needs a newer fisk).</div>`);
            }
            break;
        }
        case "throughput":
            parts.push(`<div class="h">Finished jobs per second</div>`);
            parts.push(row("last 10s", `${(w10.throughput).toFixed(1)}/s`));
            parts.push(row("last 60s", `${(w60.throughput).toFixed(1)}/s`));
            parts.push(row("jobs scheduled", (st.jobsScheduled || 0).toLocaleString() + ` <span class="dim">lifetime</span>`));
            break;
        case "compile":
            parts.push(`<div class="h">Timing</div>`);
            parts.push(row("compile, 60s avg", formatDuration(w60.avgCompileMs)));
            parts.push(row("compile, long run avg", formatDuration(m.compileMsEma)));
            parts.push(row("dispatch wait, 60s", formatDuration(w60.avgWaitMs)));
            parts.push(`<div class="dim">dispatch wait: from the scheduler picking a builder until the builder starts compiling (upload and builder queue)</div>`);
            break;
        case "saved":
            parts.push(`<div class="h">Estimated compile time saved</div>`);
            parts.push(row("this session", `${m.sessionHits.toLocaleString()} hits x ${formatDuration(w60.avgCompileMs || m.compileMsEma)}`));
            if (st.cacheHits && m.compileMsEma)
                parts.push(row("scheduler lifetime", `~${formatDuration(st.cacheHits * m.compileMsEma)}`));
            parts.push(`<div class="dim">builder CPU time, using the average compile duration</div>`);
            break;
        case "failures":
            parts.push(`<div class="h">Failures</div>`);
            parts.push(row("last 60s", String(w60.failed)));
            parts.push(row("this session", String(m.sessionFailures)));
            parts.push(row("scheduler lifetime", (st.jobsFailed || 0).toLocaleString()));
            parts.push(row("dropped", `${m.sessionDropped} <span class="dim">(${m.hasReleases ? "released without a result" : "timed out without a result"})</span>`));
            break;
        case "builders": {
            parts.push(`<div class="h">Builders</div>`);
            const versions = new Map<string, number>();
            m.builders.forEach(b => versions.set(b.npmVersion || "?", (versions.get(b.npmVersion || "?") || 0) + b.members.size));
            versions.forEach((n, v) => parts.push(row(esc(v), String(n))));
            const shared = Array.from(m.builders.values()).filter(b => b.members.size > 1);
            if (shared.length) {
                parts.push(`<div class="sep"></div>`);
                shared.forEach(b => parts.push(`<div class="dim">${b.members.size} builders share ${esc(b.ip)}:${b.port}; shown as one tile</div>`));
            }
            if (m.schedulerVersion)
                parts.push(row("scheduler", esc(m.schedulerVersion)));
            break;
        }
        }
        return parts.join("");
    }

    private sampleTip(s: Sample): string {
        const parts: string[] = [];
        const ago = Date.now() - s.t;
        let compiling = 0;
        const list: Array<[LiveClient, number]> = [];
        s.compiling.forEach((v, c) => { compiling += v; list.push([c, v]); });
        list.sort((a, b) => b[1] - a[1]);
        const d = new Date(s.t);
        parts.push(`<div class="h">${d.toLocaleTimeString()} <span class="dim">(${formatDuration(ago)} ago)</span></div>`);
        parts.push(row("slots", `${compiling} compiling, <span style="color:${Palette.queued}">${s.scheduled} waiting</span> of ${s.capacity}`));
        const per = 1000 / 500;
        parts.push(row("done/s", `<span style="color:${Palette.hit}">${s.hits * per} hits</span>, ${s.compiled * per} compiles` +
                       (s.failed ? `, <span style="color:${Palette.fail}">${s.failed * per} failed</span>` : "")));
        if (list.length) {
            parts.push(`<div class="sep"></div>`);
            list.slice(0, 10).forEach(([c, v]) => parts.push(row(swatch(c.color) + esc(c.displayName), String(v))));
            if (list.length > 10)
                parts.push(`<div class="dim">... ${list.length - 10} more</div>`);
        }
        return parts.join("");
    }
}

function esc(s: string): string {
    return String(s === undefined || s === null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function row(k: string, v: string): string {
    return `<div class="row"><span class="k">${k}</span><span class="v">${v}</span></div>`;
}

function swatch(color: string): string {
    return `<span class="sw" style="background:${color}"></span>`;
}
