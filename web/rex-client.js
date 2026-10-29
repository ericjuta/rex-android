import {RexSocket, socketUrl} from './socket.js';

export class RexClient {
  constructor({onStatus, onEvent, onReady}) {
    Object.assign(this, {onStatus, onEvent, onReady});
    this.pending = new Map();
    this.serial = 0;
    this.epoch = 0;
    this.intentional = true;
    this.token = '';
    this.retry = 0;
    this.ready = false;
  }
  connect(host) {
    if (this.host !== host) this.token = '';
    this.disconnect();
    this.host = host;
    this.intentional = false;
    this.retry = 0;
    this.open();
  }
  open() {
    this.socket?.close();
    clearTimeout(this.handshake);
    const epoch = ++this.epoch;
    this.onStatus('connecting', 'Connecting…');
    this.socket = new RexSocket(socketUrl(this.host, '/api/control'), 'rex.control.v1', event => {
      if (epoch !== this.epoch) return;
      if (event.type === 'open') {
        this.socket.text(JSON.stringify({type:'hello', api_revision:7, api_min_revision:7,
          ...(this.token ? {reconnect_token:this.token} : {}),
          client:{kind:'app',platform:'other',name:'Rex Pocket',version:'1.0.0',label:'Android'}}));
        this.handshake = setTimeout(() => this.lost(epoch, 'Server did not welcome this client.'), 10000);
      } else if (event.type === 'text') {
        try { this.message(JSON.parse(event.data)); }
        catch (error) { this.lost(epoch, error.message); }
      } else if (event.type === 'error' || event.type === 'close') {
        const message = event.data || `Connection closed (${event.code}).`;
        // Policy and protocol failures need a deliberate reconnect, not an endless loop.
        if ([1002,1003,1008,1009].includes(event.code)) this.intentional = true;
        this.lost(epoch, message);
      }
    });
  }
  message(message) {
    if (message.type === 'welcome') {
      clearTimeout(this.handshake);
      if (message.protocol !== 'rex.control.v1' || message.api_revision !== 7) {
        this.intentional = true;
        throw new Error('This app requires a Rex server supporting API revision 7.');
      }
      this.limit = Math.min(1048576, message.limits.max_message_bytes);
      this.token = message.client?.reconnect_token || '';
      this.ready = true;
      this.retry = 0;
      this.onStatus('connected', 'Connected');
      Promise.resolve(this.onReady()).catch(error => this.onStatus('error', error.message));
    } else if (message.type === 'response') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) {
        const error = new Error(message.error.message);
        error.code = message.error.code;
        pending.reject(error);
      } else pending.resolve(message.payload);
    } else if (message.type === 'event') this.onEvent(message.payload, message.seq);
  }
  call(method, payload = {}) {
    if (!this.ready) return Promise.reject(new Error('Not connected. Input is never queued while offline.'));
    const id = String(++this.serial);
    const text = JSON.stringify({type:'request',id,method,payload});
    if (new TextEncoder().encode(text).length > this.limit) return Promise.reject(new Error('Request exceeds the server message limit.'));
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Request timed out. It may have run; inspect the remote state before trying again.'));
      }, 15000);
      this.pending.set(id,{resolve,reject,timer});
      try { this.socket.text(text); }
      catch (error) {clearTimeout(timer); this.pending.delete(id); reject(error);}
    });
  }
  rejectPending() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Connection lost. The request may have run; it will not be replayed.'));
    }
    this.pending.clear();
  }
  lost(epoch, message) {
    if (epoch !== this.epoch) return;
    ++this.epoch;
    clearTimeout(this.handshake);
    this.socket?.close();
    this.ready = false;
    this.rejectPending();
    this.onStatus(this.intentional ? 'error' : 'offline', message);
    if (!this.intentional) {
      const delay = Math.min(15000, 1000 * 2 ** Math.min(this.retry++,4));
      this.reconnect = setTimeout(() => this.open(), delay);
    }
  }
  disconnect() {
    this.intentional = true;
    ++this.epoch;
    clearTimeout(this.reconnect);
    clearTimeout(this.handshake);
    this.socket?.close();
    this.socket = null;
    this.ready = false;
    this.rejectPending();
  }
}

export class TerminalStream {
  constructor(client, session, block, onBytes, onError, onWelcome) {
    Object.assign(this,{client,session,block,onBytes,onError,onWelcome});
    this.closed = false;
  }
  async start() {
    try {
      const {ticket} = await this.client.call('data.connect',{
        session_id:this.session,block_id:this.block,data_ref_id:'terminal',subprotocol:'rex.data.terminal.v1'});
      if (this.closed) return;
      const decoded = Uint8Array.from(atob(ticket.replace(/-/g,'+').replace(/_/g,'/')+'=='), c=>c.charCodeAt(0));
      if (decoded.length !== 16) throw new Error('Invalid data ticket.');
      this.socket = new RexSocket(socketUrl(this.client.host,'/api/data'),'rex.data.terminal.v1',event => {
        if (this.closed) return;
        if (event.type === 'open') {
          const hello = new Uint8Array(17); hello[0]=1; hello.set(decoded,1);
          this.socket.binary(hello);
          this.timer = setTimeout(()=>this.fail('Terminal stream handshake timed out.'),10000);
        } else if (event.type === 'bytes') {
          if (!this.welcomed) {
            clearTimeout(this.timer);
            if (event.data.length !== 32 || event.data[0] !== 0x81) {
              this.fail(`Rex rejected the terminal stream (${event.data[1] ?? 'invalid welcome'}).`);
              return;
            }
            this.nonce = new DataView(event.data.buffer,event.data.byteOffset,event.data.byteLength).getBigUint64(24,true).toString();
            this.welcomed = true;
            this.onWelcome?.(this.nonce);
          } else this.onBytes(event.data,this.nonce);
        } else if (event.type === 'close' || event.type === 'error') {
          this.fail(event.data || 'Terminal stream ended. Reopen the pane to get a fresh snapshot.');
        }
      });
    } catch (error) { if (!this.closed) this.fail(error.message); }
  }
  fail(message) {this.close(); this.onError(message);}
  close() {this.closed=true; clearTimeout(this.timer); this.socket?.close();}
}
