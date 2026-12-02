import { Component } from '@angular/core';
import { ConfigService } from '../config.service';
import { TabChangedService } from '../tab-changed.service';
import { WebSocketService } from '../websocket.service';

@Component({
    selector: 'app-config',
    templateUrl: './config.component.html',
    styleUrls: ['./config.component.css']
})
export class ConfigComponent {
    scheduler: string;
    port: number;
    chartLegendSpace: number;
    liveWindow: number;
    liveTheme: string;
    fgcolor: string;
    bgcolor: string;
    client: string;
    pieBuilding: boolean;
    noAnimate: boolean;
    minHeight: string = "";
    inited: boolean = false;
    timers: { [key: string]: number } = {};

    constructor(private config: ConfigService, private tabChanged: TabChangedService) {
        const webSocketLocation = WebSocketService.websocketLocation(config, window.location);
        this.port = webSocketLocation.port;
        this.scheduler = webSocketLocation.host;
        this.chartLegendSpace = config.get("chart-legend-space", 400);
        this.liveWindow = config.get("live-window", 300);
        this.liveTheme = config.get("live-theme", "dark");
        this.client = config.get("client", "");
        // An earlier build could store "" for these; treat that as unset.
        this.fgcolor = config.get("fgcolor") || "#ffffff";
        this.bgcolor = config.get("bgcolor") || "#ff0000";
        this.pieBuilding = config.get("pieBuilding", false);
        this.noAnimate = config.get("noAnimate", false);

        this.config.onChange((key: string) => {
            switch (key) {
            case "scheduler":
                this.scheduler = config.get("scheduler");
                break;
            case "port":
                this.port = config.get("port");
                break;
            case "chart-legend-space":
                this.chartLegendSpace = config.get("chart-legend-space");
                break;
            case "live-window":
                this.liveWindow = config.get("live-window");
                break;
            case "live-theme":
                this.liveTheme = config.get("live-theme");
                break;
            case "client":
                this.client = config.get("client");
                break;
            case "fgcolor":
                this.fgcolor = config.get("fgcolor");
                break;
            case "bgcolor":
                this.bgcolor = config.get("bgcolor");
                break;
            case "pieBuilding":
                this.pieBuilding = config.get("pieBuilding");
                break;
            case "noAnimate":
                this.noAnimate = config.get("noAnimate");
                break;
            }
        });

        this.tabChanged.onChanged((index, name) => {
            if (name != "Config" || this.inited) {
                return;
            }
            this.inited = true;

            const tab = document.getElementById("configTab");
            const rect: any = tab.getBoundingClientRect();

            this.minHeight = (window.innerHeight - rect.y - 50) + "px";
        });
    }

    update(key: string, data: string) {
        let ok = false;
        switch (key) {
        case "scheduler":
        case "client":
        case "fgcolor":
        case "bgcolor":
            ok = true;
            this[key] = data;
            break;
        }
        if (ok) {
            if (key in this.timers) {
                clearTimeout(this.timers[key]);
            }
            this.timers[key] = setTimeout(() => { delete this.timers[key]; this.config.set(key, data); }, 500);
        }
    }

    updateInt(key: string, data: string) {
        let ok = false;
        let n: number;
        let configName = key;
        switch (key) {
        case "chartLegendSpace":
            configName = "chart-legend-space";
            // fall through
        case "liveWindow":
            if (key === "liveWindow")
                configName = "live-window";
            // fall through
        case "port":
            n = parseInt(data);
            if (!isNaN(n)) {
                ok = true;
                this[key] = n;
            }
            break;
        }
        if (ok) {
            // Wait for typing to pause, otherwise entering 8098 would connect to
            // 8, 80 and 809 on the way there.
            if (key in this.timers) {
                clearTimeout(this.timers[key]);
            }
            this.timers[key] = setTimeout(() => {
                delete this.timers[key];
                if (key === "port")
                    this.config.set("portExplicit", true, false);
                this.config.set(configName, n);
            }, 500);
        }
    }

    updateTheme(theme: string) {
        this.liveTheme = theme;
        this.config.set("live-theme", theme);
    }

    updateBool(key: string, data: any) {
        let ok = false;
        let val;
        if (typeof data === "boolean")
            val = data;
        else if (typeof data === "string" && data === "true")
            val = true;
        else
            val = false;
        switch (key) {
        case "pieBuilding":
        case "noAnimate":
            ok = true;
            this[key] = val;
            break;
        }
        if (ok) {
            this.config.set(key, val);
        }
    }
}
