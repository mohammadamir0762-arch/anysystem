// Small WebSocket client for the AnySystem signaling server.

export function defaultServerUrl() {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}/ws`;
}

export class Signal {
  /**
   * @param {string} url  ws:// or wss:// URL of the signaling endpoint
   * @param {{reconnect?: boolean}} opts  hosts reconnect forever; viewers don't
   */
  constructor(url, { reconnect = false } = {}) {
    this.url = url;
    this.reconnect = reconnect;
    this.handlers = new Map();
    this.ws = null;
    this.closed = false;
    this.retry = 0;
    this.retryTimer = null;
  }

  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type).add(fn);
    return this;
  }

  emit(type, payload) {
    for (const fn of this.handlers.get(type) || []) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[signal] handler for "${type}" failed`, err);
      }
    }
  }

  connect() {
    this.closed = false;
    clearTimeout(this.retryTimer);
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this.emit('status', { state: 'error', error: err });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.emit('status', { state: 'connecting' });

    ws.onopen = () => {
      this.retry = 0;
      this.emit('status', { state: 'open' });
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg && typeof msg.type === 'string') this.emit(msg.type, msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.emit('status', { state: 'closed' });
      if (!this.closed) this.scheduleReconnect();
    };
    ws.onerror = () => {
      // onclose follows; nothing else to do here.
    };
  }

  scheduleReconnect() {
    if (!this.reconnect || this.closed) return;
    const delay = Math.min(15000, 1000 * 2 ** this.retry);
    this.retry += 1;
    this.emit('status', { state: 'waiting', delay });
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  send(msg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.close();
    }
  }
}
