// Native transport omits Origin so Rex need not allow a browser origin.
let nextId = 0;
const channels = new Map();
window.rexSocketEvent = event => channels.get(event.id)?.receive(event);

function encode(bytes) {
  let value = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    value += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(value);
}
function decode(value) {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0));
}
export class RexSocket {
  constructor(url, protocol, handler) {
    this.id = `socket-${++nextId}`;
    this.handler = handler;
    this.closed = false;
    if (window.RexNative) {
      channels.set(this.id, this);
      if (window.RexNative.open(this.id, url, protocol) === false) {
        queueMicrotask(() => this.receive({type:'error',data:'Native connection was refused.'}));
      }
    } else {
      this.ws = new WebSocket(url, protocol);
      this.ws.binaryType = 'arraybuffer';
      this.ws.onopen = () => this.receive({type: 'open'});
      this.ws.onmessage = e => this.receive(typeof e.data === 'string'
        ? {type: 'text', data: e.data} : {type: 'bytes', data: new Uint8Array(e.data)});
      this.ws.onclose = e => this.receive({type: 'close', code: e.code, data: e.reason});
      this.ws.onerror = () => this.receive({type: 'error', data: 'Connection failed. Check Tailscale, host address, and TLS certificate.'});
    }
  }
  receive(event) {
    if (this.closed) return;
    if (event.type === 'binary') event = {...event, type: 'bytes', data: decode(event.data)};
    this.handler(event);
  }
  text(value) {
    if (this.closed) throw new Error('Connection closed');
    if (this.ws) this.ws.send(value);
    else if (window.RexNative.sendText(this.id, value) === false) throw new Error('Native connection could not queue the request.');
  }
  binary(value) {
    if (this.closed) throw new Error('Connection closed');
    if (this.ws) this.ws.send(value);
    else if (window.RexNative.sendBinary(this.id, encode(value)) === false) throw new Error('Native connection could not queue the handshake.');
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    channels.delete(this.id);
    if (this.ws) this.ws.close(); else window.RexNative.close(this.id);
  }
}

export function normalizeHost(value) {
  value = value.trim();
  if (!/^[a-z]+:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !url.hostname || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new Error('Enter a host such as https://build.tailnet.ts.net:9443, without a path or credentials.');
  }
  // Cleartext is only appropriate inside a tailnet, or for the local smoke harness.
  const h = url.hostname;
  if (url.protocol === 'http:' && !h.endsWith('.ts.net') && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) &&
      !['localhost','127.0.0.1','[::1]'].includes(h) && h.includes('.')) {
    throw new Error('Use HTTPS outside Tailscale.');
  }
  return url.origin;
}
export function socketUrl(host, path) {
  return host.replace(/^http/, 'ws') + path;
}
