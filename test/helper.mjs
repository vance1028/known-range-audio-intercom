import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { frame, consume } from '../tools/bench.mjs';

const host = '127.0.0.1';

/** 与台架测试同款的客户端：按设备协议收发。 */
export async function open(port, mode) {
  const udp = mode === 'udp';
  const socket = udp ? createSocket('udp4') : createConnection({ port, host });
  const queue = [];
  socket.on(udp ? 'message' : 'data', consume(mode, (message) => queue.push(message)));
  if (!udp) await once(socket, 'connect');
  return {
    socket,
    send(message) {
      const payload = frame(message, mode);
      if (udp) socket.send(payload, port, host);
      else socket.write(payload);
    },
    async read() {
      const deadline = Date.now() + 2000;
      while (!queue.length && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.ok(queue.length, '终端未返回数据');
      return queue.shift();
    },
    close() { if (udp) socket.close(); else socket.destroy(); },
  };
}

/** 值班服务 API 客户端：按 id 配对请求与响应，error 响应抛成异常。 */
export async function apiClient(port) {
  const socket = createConnection({ port, host });
  await once(socket, 'connect');
  const pending = new Map();
  let seq = 0;
  socket.on('data', consume('line', (m) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.type === 'error') {
      const err = new Error(m.message);
      err.code = m.error;
      err.details = m.details;
      p.reject(err);
    } else {
      p.resolve(m.result);
    }
  }));
  return {
    socket,
    call(op, params = {}) {
      const id = `t${++seq}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.write(frame({ id, op, ...params }, 'line'));
      });
    },
    close() { socket.destroy(); },
  };
}

/** 轮询直到条件成立（设备推送与重连都是异步的）。 */
export async function until(fn, timeout = 4000, interval = 25) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await new Promise((done) => setTimeout(done, interval));
  }
  throw last ?? new Error('until 等待超时');
}
