import { Injectable } from '@angular/core';
import { ConfigService } from './config.service';
import { WebSocketService } from './websocket.service';
import { BackoffService } from './backoff.service';
import { HttpClient } from '@angular/common/http';

@Injectable({
    providedIn: 'root'
})
export class FiskService {
    private pendingConnect: Array<any> = [];
    private dataListeners: any = [];
    private openListeners: any = [];
    private schedulerListeners: any = [];
    private _host: string;
    private _port: number;
    private _secure: boolean;
    private _currentKey: number = 0;

    get host(): string
    {
        return this._host;
    }
    get port(): number
    {
        return this._port;
    }

    constructor(private ws: WebSocketService, private backoff: BackoffService, private config: ConfigService, private httpClient: HttpClient) {
        const path = window.location.pathname.replace(/[^/]*$/, 'package.json');

        this.httpClient.get(`${window.location.protocol}//${window.location.host}/${path}`, { responseType: "json" }).subscribe({
            next: res => {
                if (res)
                    this.emit(this.dataListeners, { type: "uiInfo", package: res });
            },
            // Only used to log the UI version; servers that answer every path
            // with index.html make this fail, which is fine.
            error: () => console.log("no package.json next to the UI")
        });
        const webSocketLocation = WebSocketService.websocketLocation(config, window.location);

        this._host = webSocketLocation.host;
        this._port = webSocketLocation.port;
        this._secure = webSocketLocation.secure;
        if (this._host !== undefined) {
            this.open(this._host, this._port, this._secure);
        }

        this.config.onChange((key: string) => {
            switch (key) {
            case "scheduler":
            case "port":
                this.close();
                const webSocketLocation = WebSocketService.websocketLocation(config, window.location);

                this._host = webSocketLocation.host;
                this._port = webSocketLocation.port;
                this._secure = webSocketLocation.secure;
                if (this._host !== undefined) {
                    this.open(this._host, this._port, this._secure);
                }
                this.emit(this.schedulerListeners, key);
                break;
            }
        });
    }

    get isOpen(): boolean {
        return this.ws.isOpen;
    }

    open(host: string, port: number, secure: boolean) {
        console.log("reoping");
        this.ws.on("message", (data: any) => {
            this.emit(this.dataListeners, data);
        });
        this.ws.on("close", () => {
            // let's retry with an exponential backoff
            this.reconnect(host, port, secure);
        });
        this.ws.on("error", () => {
            this.reconnect(host, port, secure);
        });
        this.ws.on("open", () => {
            this.emit(this.openListeners);

            this.resolvePending(true);
            console.log("ok");
        });
        this.ws.open(host, port, secure);
    }

    close(code?: number, reason?: string) {
        this.backoff.stop("fisk");
        this.ws.close(code, reason);
    }

    on(name: string, on: { (data?: any): void; }) {
        switch (name) {
        case "data":
            this.dataListeners.push({ key: ++this._currentKey, cb: on });
            break;
        case "open":
            this.openListeners.push({ key: ++this._currentKey, cb: on });
            break;
        case "scheduler":
            this.schedulerListeners.push({ key: ++this._currentKey, cb: on });
            break;
        default:
            return -1;
        }
        return this._currentKey;
    }

    remove(name: string, key: number) {
        const removeKey = (items: Array<any>, key: number) => {
            for (let k = 0; k < items.length; ++k) {
                if (items[k].key == key) {
                    items.splice(k, 1);
                    return true;
                }
            }
            return false;
        };

        switch (name) {
        case "data":
            return removeKey(this.dataListeners, key);
        case "open":
            return removeKey(this.openListeners, key);
        case "scheduler":
            return removeKey(this.schedulerListeners, key);
        }
        return false;
    }

    send(message: any) {
        this.ws.send(message);
    }

    private reconnect(host: string, port: number, secure: boolean) {
        if (this.backoff.running("fisk")) {
            this.resolvePending(false);
            return;
        }
        const when = (next: number): number => {
            if (!next)
                return 1000;
            return Math.min(30000, next * 2);
        };
        this.backoff.backoff("fisk", when, (): Promise<any> => {
            return new Promise<any>((resolve, reject) => {
                this.pendingConnect.push({ resolve: resolve, reject: reject });
                this.open(host, port, secure);
            });
        });
    }

    private resolvePending(ok: boolean) {
        if (this.pendingConnect.length > 0) {
            const pending = this.pendingConnect.shift();
            pending.resolve(ok);
        }
    }

    private emit(listeners: any, data?: any) {
        for (let i = 0; i < listeners.length; ++i) {
            listeners[i].cb(data);
        }
    }
}
