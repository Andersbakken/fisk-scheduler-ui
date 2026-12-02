import { Injectable, NgZone } from '@angular/core';
import { FiskService } from '../fisk.service';
import { ConfigService } from '../config.service';
import { LiveModel } from './live-model';

// Owns a single LiveModel for the lifetime of the app so the history keeps
// accumulating while other tabs are shown.
@Injectable({
    providedIn: 'root'
})
export class LiveModelService {
    readonly model = new LiveModel();

    constructor(private fisk: FiskService, private config: ConfigService, zone: NgZone) {
        this.applyHighlight();

        this.fisk.on("data", (data: any) => {
            this.model.handle(data);
        });
        this.fisk.on("open", () => {
            this.model.reset();
            this.fisk.send({ type: "sendInfo" });
        });
        this.fisk.on("scheduler", () => {
            this.model.reset();
        });
        if (this.fisk.isOpen) {
            this.fisk.send({ type: "sendInfo" });
        }

        this.config.onChange((key: string) => {
            if (key === "client" || key === "fgcolor" || key === "bgcolor")
                this.applyHighlight();
        });

        zone.runOutsideAngular(() => {
            setInterval(() => this.model.tick(), 250);
        });
    }

    private applyHighlight(): void {
        // Same defaults as the config page; get() stores the default it is given.
        this.model.setHighlight(this.config.get("client", ""), this.config.get("fgcolor") || "#ffffff", this.config.get("bgcolor") || "#ff0000");
    }
}
