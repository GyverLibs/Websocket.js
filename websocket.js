export default class WebSocketJS {
    onbin(b) { }
    ontext(t) { }

    onopen() { }
    onclose() { }
    onchange(s) { }
    onerror(e) { }

    constructor(params = {}) {
        const def = {
            url: undefined,
            host: "localhost",
            port: 81,
            path: "/",
            proto: undefined,
            secure: false,
            reconnect: 1000,
            connectTimeout: 5000,
            closeTimeout: 2000,
        };

        this.cfg = { ...def, ...params };
        if (params.host === undefined && params.ip !== undefined) this.cfg.host = params.ip;
    }

    config(params = {}) {
        this.cfg = { ...this.cfg, ...params };
        if (params.host === undefined && params.ip !== undefined) this.cfg.host = params.ip;
        if ('reconnect' in params) {
            const pending = this._retryTimer !== null;
            clearTimeout(this._retryTimer);
            this._retryTimer = null;
            this.retry = params.reconnect > 0 && (pending || this._state === 'open' || this._state === 'opening');
            if (pending) this._scheduleReconnect();
        }
    }

    opened() {
        return this._state === 'open' &&
            this.ws &&
            this.ws.readyState === WebSocket.OPEN;
    }

    async open() {
        if (this.opened()) return true;
        if (this._closePromise) {
            await this._closePromise;
            if (this.opened()) return true;
        }
        if (this._openPromise) return this._openPromise;

        if (this.cfg.reconnect) this.retry = true;

        const promise = this._connect();
        this._openPromise = promise;
        try {
            return await promise;
        } finally {
            if (this._openPromise === promise) this._openPromise = null;
        }
    }

    _getUrl() {
        if (this.cfg.url) return this.cfg.url;
        const proto = this.cfg.secure || globalThis.location?.protocol === "https:"
            ? "wss"
            : "ws";
        const port = this.cfg.port === undefined || this.cfg.port === null || this.cfg.port === ""
            ? ""
            : `:${this.cfg.port}`;
        const path = this.cfg.path
            ? (this.cfg.path.startsWith("/") ? this.cfg.path : `/${this.cfg.path}`)
            : "/";
        const host = this.cfg.host.includes(':') && !this.cfg.host.startsWith('[')
            ? `[${this.cfg.host}]` : this.cfg.host;
        return `${proto}://${host}${port}${path}`;
    }

    _connect() {
        this._change('opening');

        let socket;
        try {
            const url = this._getUrl();
            socket = this.cfg.proto
                ? new WebSocket(url, this.cfg.proto)
                : new WebSocket(url);
        } catch (e) {
            this._error(e);
            this._change('closed');
            this._scheduleReconnect();
            return Promise.resolve(false);
        }

        socket.binaryType = "arraybuffer";
        this.ws = socket;

        let resolveOpen;
        let openPending = true;
        let timeout = null;
        const result = new Promise(resolve => resolveOpen = resolve);
        const finishOpen = (value) => {
            if (!openPending) return;
            openPending = false;
            clearTimeout(timeout);
            if (this._finishOpen === finishOpen) this._finishOpen = null;
            resolveOpen(value);
        };
        this._finishOpen = finishOpen;

        timeout = this.cfg.connectTimeout
            ? setTimeout(() => {
                if (socket.readyState === WebSocket.CONNECTING) {
                    this._error('Open timeout');
                    finishOpen(false);
                    if (this.ws === socket) this.ws = null;
                    try { socket.close(); } catch (e) { }
                    this._change('closed');
                    this._finishClose(false);
                    this._scheduleReconnect();
                }
            }, this.cfg.connectTimeout)
            : null;

        socket.onopen = () => {
            if (this.ws !== socket) return;

            clearTimeout(timeout);

            if (this._state === 'closing') {
                socket.close();
                return;
            }

            this._change('open');
            finishOpen(true);
        };

        socket.onclose = (e) => {
            clearTimeout(timeout);
            finishOpen(false);

            if (this.ws !== socket) return;

            this.ws = null;
            this._change('closed', e.code, e.reason, e.wasClean);
            this._finishClose(true);
            this._scheduleReconnect();
        };

        socket.onmessage = async (e) => {
            if (this.ws !== socket) return;

            try {
                if (typeof e.data === "string") this.ontext(e.data);
                else {
                    let data;
                    if (e.data instanceof ArrayBuffer) data = new Uint8Array(e.data);
                    else if (ArrayBuffer.isView(e.data)) {
                        data = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength);
                    } else if (e.data instanceof Blob) {
                        data = new Uint8Array(await e.data.arrayBuffer());
                        if (this.ws !== socket) return;
                    } else throw new Error('Unsupported binary data');
                    this.onbin(data);
                }
            } catch (e) {
                this._error(e);
            }
        };

        socket.onerror = (e) => {
            if (this.ws !== socket) return;
            this._error(e);
        };

        return result;
    }

    async close() {
        this.retry = false;
        clearTimeout(this._retryTimer);
        this._retryTimer = null;
        // открытие завершается даже если браузер не пришлёт событие close
        this._finishOpen?.(false);

        if (!this.ws) {
            this._change('closed');
            return true;
        }
        if (this._closePromise) return this._closePromise;

        this._change('closing');

        const socket = this.ws;
        const promise = new Promise(resolve => this._closeResolve = resolve);
        this._closePromise = promise;
        this._closeTimer = this.cfg.closeTimeout
            ? setTimeout(() => {
                if (this.ws === socket) this.ws = null;
                this._change('closed', 1006, 'Close timeout', false);
                this._finishClose(false);
            }, this.cfg.closeTimeout)
            : null;

        try {
            socket.close();
        } catch (e) {
            this._error(e);
            if (this.ws === socket) this.ws = null;
            this._change('closed');
            this._finishClose(false);
        }

        return promise;
    }

    sendBin(data) {
        return this._send(data);
    }

    sendText(text) {
        return this._send(text);
    }

    // ждёт опустошения буфера именно текущего соединения, не подтверждения доставки
    async drain(timeout = 5000) {
        const socket = this.ws;
        const started = Date.now();
        while (this.ws === socket && this.opened()) {
            if (!(socket.bufferedAmount > 0)) return true;
            if (timeout > 0 && Date.now() - started >= timeout) {
                this._error(new Error('Send buffer timeout'));
                return false;
            }
            await new Promise(resolve => setTimeout(resolve, 4));
        }
        return false;
    }

    _send(data) {
        if (!this.opened()) return false;

        try {
            this.ws.send(data);
            return true;
        } catch (e) {
            this._error(e);
            return false;
        }
    }

    ws = null;
    retry = false;
    _state = 'closed';
    _openPromise = null;
    _finishOpen = null;
    _closePromise = null;
    _closeResolve = null;
    _closeTimer = null;
    _retryTimer = null;

    _finishClose(result) {
        if (!this._closeResolve) return;
        clearTimeout(this._closeTimer);
        this._closeTimer = null;
        this._closeResolve(result);
        this._closeResolve = null;
        this._closePromise = null;
    }

    _scheduleReconnect() {
        if (!this.retry || !this.cfg.reconnect || this._retryTimer) return;
        this._retryTimer = setTimeout(() => {
            this._retryTimer = null;
            if (this.retry) this.open();
        }, this.cfg.reconnect);
    }

    _error(e) {
        this.onerror(e instanceof Error ? e : new Error(e?.message || e?.type || String(e)));
    }

    _change(s, ...args) {
        if (this._state === s) return;

        this._state = s;
        this.onchange(s);

        switch (s) {
            case 'open':
                this.onopen();
                break;

            case 'closed':
                this.onclose(...args);
                break;
        }
    }
}
