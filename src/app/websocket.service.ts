import { Injectable } from '@angular/core';
import { ConfigService } from "./config.service";

export interface WebSocketLocation {
    port: number;
    host: string;
    secure: boolean;
}

@Injectable({
    providedIn: 'root'
})

export class WebSocketService {
    private socket: WebSocket;
    private pending: Array<string>;
    private messageListeners: { (data: any): void; } [];
    private errorListeners: { (data: any): void; } [];
    private closeListeners: { (): void; } [];
    private openListeners: { (): void; } [];
    private isopen: boolean;
    private allListeners: Array<any>;

    constructor() {
        this.reset();
    }

    private addListener(name, listener) {
        this.socket.addEventListener(name, listener);
        this.allListeners.push([name, listener]);
    }

    private removeListeners() {
        for (let i = 0; i < this.allListeners.length; ++i) {
            const item = this.allListeners[i];
            this.socket.removeEventListener(item[0], item[1]);
        }
        this.allListeners = [];
    }

    get isOpen(): boolean {
        return this.socket && this.socket.readyState == WebSocket.OPEN;
    }

    static websocketLocation(config: ConfigService, location: Location): WebSocketLocation {
        const host = config.get("scheduler", location.hostname);
        const secure = location.protocol === "https:";
        let port = parseInt(config.get("port"));
        if (!port)
            port = parseInt(location.port) || (secure ? 8098 : 8097);
        // A port that was only ever filled in automatically follows the page's
        // protocol: 8097 for ws, 8098 for wss. One typed on the config page is
        // used as is, otherwise typing 8098 on an http page turns into 8097.
        if (!config.get("portExplicit", false)) {
            if (secure && port === 8097)
                port = 8098;
            else if (!secure && port === 8098)
                port = 8097;
        }
        return { host, port, secure };
    }

    open(host: string, port: number, secure: boolean) {
        if (this.isopen) {
            return;
        }
        try {
            this.socket = new WebSocket(`${secure ? "wss" : "ws"}://${host}:${port}/monitor`);
        } catch (e) {
            this.socket = undefined;
            for (let i = 0; i < this.errorListeners.length; ++i) {
                this.errorListeners[i](e);
            }
            console.log("ws connect error", e);
            return;
        }

        console.log("ws connected");
        this.addListener('open', event => {
            console.log("ws open");
            this.isopen = true;
            // send all the pending stuff
            if (this.pending !== undefined) {
                for (let i = 0; i < this.pending.length; ++i) {
                    this.socket.send(this.pending[i]);
                }
                this.pending = undefined;
            }

            for (let i = 0; i < this.openListeners.length; ++i) {
                this.openListeners[i]();
            }
        });
        this.addListener('message', event => {
            //console.log("ws msg", event.data);
            let data: any;
            try {
                data = JSON.parse(event.data);
            } catch (e) {
                console.error("unable to parse json", event.data);
                return;
            }
            for (let i = 0; i < this.messageListeners.length; ++i) {
                this.messageListeners[i](data);
            }
        });
        this.addListener('close', () => {
            console.log("ws close");
            const closeListeners = this.closeListeners;

            this.removeListeners();
            this.reset();

            for (let i = 0; i < closeListeners.length; ++i) {
                closeListeners[i]();
            }
        });
        this.addListener('error', err => {
            console.log("ws error", err);
            if (this.socket) {
                this.socket.close();
            }

            const errorListeners = this.errorListeners;

            this.removeListeners();
            this.reset();

            for (let i = 0; i < errorListeners.length; ++i) {
                errorListeners[i](err);
            }
        });
    }

    on(name: string, on: { (data?: any): void; }) {
        if (name == "message") {
            this.messageListeners.push(on);
        } else if (name == "open") {
            this.openListeners.push(on);
        } else if (name == "close") {
            this.closeListeners.push(on);
        } else if (name == "error") {
            this.errorListeners.push(on);
        }
    }

    send(data: any) {
        if (this.isopen) {
            this.socket.send(JSON.stringify(data));
        } else {
            this.pending.push(JSON.stringify(data));
        }
    }

    close(code?: number, reason?: string) {
        if (this.socket) {
            this.socket.close(code, reason);
        }
        this.removeListeners();
        this.reset();
    }

    private reset() {
        this.socket = undefined;
        this.pending = [];
        this.messageListeners = [];
        this.closeListeners = [];
        this.errorListeners = [];
        this.openListeners = [];
        this.isopen = false;
        this.allListeners = [];
    }
}
