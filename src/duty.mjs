/**
 * 值班员本地服务：把领域状态机接到真实联机的替身设备上。
 *
 * - 按台架公布的地址连接两处替身话机、脚踏与维修台，断线自动重连；
 *   重连后用 history 追平，出现缺口只标记缺失，不补写内容。
 * - 对外（值班员与办公室）提供本机 JSON 行 API。
 * - 本地动作（open/readback/close/recover/release）写入维修台；
 *   中心失联时暂存，恢复后按原编号补投（台架按编号去重）。
 * - 可选中心上行：审核记录实时同步，断连期间积压，重连后补发。
 */
import { createConnection, createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { frame, consume } from '../tools/bench.mjs';
import { createStore, StoreError, DESK_KINDS } from './store.mjs';

const host = '127.0.0.1';

class TcpLink {
  constructor(id, port, mode, cb, retryMs) {
    this.id = id;
    this.port = port;
    this.mode = mode;
    this.cb = cb;
    this.retryMs = retryMs;
    this.up = false;
    this.closed = false;
    this.lastBoot = undefined;
    this.lastPosition = 0;
    this.pending = new Map();
    this.socket = null;
  }

  start() {
    this.connect();
  }

  connect() {
    if (this.closed) return;
    const socket = createConnection({ port: this.port, host });
    this.socket = socket;
    const read = consume(this.mode, (m) => this.onMessage(m));
    socket.on('data', (block) => {
      try { read(block); } catch { socket.destroy(); }
    });
    socket.on('error', () => {});
    socket.once('close', () => {
      const wasUp = this.up;
      this.up = false;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('link closed'));
      }
      this.pending.clear();
      if (wasUp) this.cb.onDown?.(this.id);
      if (!this.closed) setTimeout(() => this.connect(), this.retryMs);
    });
    socket.once('connect', () => {
      this.up = true;
      // 追平历史：带上最后见到的代次与位置，缺口由台架如实报告。
      this.send({ id: `hist-${this.id}`, op: 'history', boot: this.lastBoot, after: this.lastPosition });
      this.cb.onUp?.(this.id);
    });
  }

  note(env) {
    if (Number.isFinite(env.position)) this.lastPosition = Math.max(this.lastPosition, env.position);
    if (env.boot != null) this.lastBoot = env.boot;
  }

  onMessage(m) {
    if (m.type === 'history') {
      if (m.boot != null) this.cb.onBoot?.(this.id, m.boot);
      if (m.gap) this.cb.onGap?.(this.id, { boot: m.boot, after: this.lastPosition });
      for (const env of m.events ?? []) {
        this.note(env);
        this.cb.onEnvelope(env);
      }
      for (const ack of m.received ?? []) this.cb.onAck?.(this.id, ack.id);
      return;
    }
    if (m.type === 'received') {
      const p = this.pending.get(m.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(m.id);
        p.resolve(m);
      }
      this.cb.onAck?.(this.id, m.id);
      return;
    }
    if (m.type === 'hello') {
      if (m.boot != null) this.cb.onBoot?.(this.id, m.boot);
      return;
    }
    if (m.kind) {
      this.note(m);
      this.cb.onEnvelope(m);
    }
  }

  send(obj) {
    if (this.up && this.socket) this.socket.write(frame(obj, this.mode));
  }

  /** 幂等写入：同一编号重发由台架去重。 */
  write(obj, timeoutMs = 900) {
    return new Promise((resolve, reject) => {
      if (!this.up) {
        reject(new Error('link down'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(obj.id);
        reject(new Error('ack timeout'));
      }, timeoutMs);
      this.pending.set(obj.id, { resolve, reject, timer });
      this.send(obj);
    });
  }

  close() {
    this.closed = true;
    this.socket?.destroy();
  }
}

class UdpLink {
  constructor(id, port, cb, refreshMs) {
    this.id = id;
    this.port = port;
    this.cb = cb;
    this.refreshMs = refreshMs;
    this.socket = null;
    this.timer = null;
  }

  start() {
    this.socket = createSocket('udp4');
    this.socket.on('message', (buf) => {
      try {
        const m = JSON.parse(buf);
        if (m.kind) this.cb.onEnvelope(m);
        else if (m.type === 'hello' && m.boot != null) this.cb.onBoot?.(this.id, m.boot);
      } catch { /* 忽略无效数据报 */ }
    });
    this.socket.on('error', () => {});
    this.listen();
    this.timer = setInterval(() => this.listen(), this.refreshMs);
  }

  listen() {
    this.socket.send(frame({ id: 'duty-listen', op: 'listen' }, 'udp'), this.port, host);
  }

  close() {
    clearInterval(this.timer);
    this.socket?.close();
  }
}

const OPS = {
  'open-call': (store, m) => store.openCall(m),
  transfer: (store, m) => store.transfer(m),
  'select-channel': (store, m) => store.selectChannel(m),
  readback: (store, m) => store.readback(m),
  review: (store, m) => store.review(m),
  close: (store, m) => store.closeCall(m),
  hold: (store, m) => store.hold(m),
  release: (store, m) => store.release(m),
  cover: (store, m) => store.cover(m),
  confirm: (store, m) => store.confirm(m),
  recover: (store, m) => store.recover(m),
  handover: (store, m) => store.handover(m),
  annotate: (store, m) => store.annotate(m),
  plan: (store, m) => store.plan(m),
  tickets: (store) => store.tickets(),
  ticket: (store, m) => store.ticket(m),
  receipt: (store, m) => store.receipt(m),
  recording: (store, m) => store.recording(m),
  snapshot: (store) => store.snapshot(),
};

export async function startDuty(options = {}) {
  const {
    addresses,
    parameters = {},
    qualifiedReceivers,
    shift,
    center = null,
    retryMs = 120,
    listenRefreshMs = 250,
    clock,
  } = options;
  if (!addresses?.devices) throw new Error('缺少台架地址');

  const deskQueue = [];
  const centerBacklog = [];
  let centerUp = false;
  let centerSocket = null;
  let closed = false;

  const store = createStore({ ...parameters, qualifiedReceivers, shift }, {
    clock,
    emit(entry) {
      if (DESK_KINDS.has(entry.kind)) {
        deskQueue.push({ id: `desk-${entry.seq}`, op: 'record', record: entry });
        flushDesk();
      }
      if (center) {
        if (centerUp && centerSocket) centerSocket.write(frame({ op: 'sync', entry }, 'line'));
        else centerBacklog.push(entry);
      }
    },
  });

  const links = {};
  const linkCb = {
    onEnvelope: (env) => store.ingest(env),
    onGap: (id, info) => store.noteDeviceGap(id, info),
    onBoot: (id, boot) => store.noteDeviceBoot(id, boot),
    onDown: (id) => store.deviceOffline(id),
    onUp: (id) => { if (id === 'service') flushDesk(); },
    onAck: (id, ackId) => {
      if (id !== 'service') return;
      const i = deskQueue.findIndex((item) => item.id === ackId);
      if (i >= 0) deskQueue.splice(i, 1);
    },
  };

  for (const [id, info] of Object.entries(addresses.devices)) {
    if (info.mode === 'udp') {
      links[id] = new UdpLink(id, info.port, linkCb, listenRefreshMs);
    } else {
      links[id] = new TcpLink(id, info.port, info.mode, linkCb, retryMs);
    }
    links[id].start();
  }

  let flushing = false;
  async function flushDesk() {
    if (flushing) return;
    flushing = true;
    try {
      while (deskQueue.length && links.service?.up) {
        const item = deskQueue[0];
        try {
          await links.service.write(item);
          const i = deskQueue.indexOf(item);
          if (i >= 0) deskQueue.splice(i, 1);
        } catch {
          break; // 中心失联：本地记录已生效，恢复后再补投。
        }
      }
    } finally {
      flushing = false;
    }
  }

  function connectCenter() {
    if (!center || closed) return;
    const socket = createConnection({ port: center.port, host: center.host ?? host });
    centerSocket = socket;
    socket.on('error', () => {});
    socket.once('connect', () => {
      centerUp = true;
      while (centerBacklog.length) socket.write(frame({ op: 'sync', entry: centerBacklog.shift() }, 'line'));
    });
    socket.once('close', () => {
      centerUp = false;
      centerSocket = null;
      if (!closed) setTimeout(connectCenter, retryMs);
    });
  }
  if (center) connectCenter();

  const api = createServer((conn) => {
    conn.on('error', () => {});
    const read = consume('line', (m) => {
      const reply = (obj) => conn.write(frame({ id: m.id ?? null, ...obj }, 'line'));
      try {
        if (m.op === 'hello') {
          reply({ type: 'result', op: m.op, result: { service: 'duty', shift: store._state.shift } });
          return;
        }
        if (m.op === 'desk-queue') {
          reply({ type: 'result', op: m.op, result: { queued: deskQueue.length, items: deskQueue } });
          return;
        }
        if (m.op === 'center-status') {
          reply({
            type: 'result', op: m.op,
            result: { configured: !!center, up: centerUp, backlog: centerBacklog.length },
          });
          return;
        }
        const handler = OPS[m.op];
        if (!handler) throw new StoreError('unknown-op', `未知动作 ${m.op}`, { op: m.op });
        reply({ type: 'result', op: m.op, result: handler(store, m) });
      } catch (err) {
        if (err instanceof StoreError) {
          reply({ type: 'error', op: m.op, error: err.code, message: err.message, details: err.details });
        } else {
          reply({ type: 'error', op: m.op, error: 'internal', message: String(err?.message ?? err) });
        }
      }
    });
    conn.on('data', (block) => {
      try { read(block); } catch { conn.destroy(); }
    });
  });
  api.listen(0, host);
  await once(api, 'listening');

  return {
    port: api.address().port,
    store,
    links,
    async close() {
      closed = true;
      centerSocket?.destroy();
      for (const link of Object.values(links)) link.close();
      api.close();
      for (const link of Object.values(links)) {
        if (link.socket) await Promise.race([once(link.socket, 'close').catch(() => {}), new Promise((r) => setTimeout(r, 200))]);
      }
    },
  };
}
