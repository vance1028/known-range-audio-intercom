import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import test from 'node:test';
import { start } from '../tools/bench.mjs';
import { startDuty } from '../src/duty.mjs';
import { open, apiClient, until } from './helper.mjs';
import { consume } from '../tools/bench.mjs';

const host = '127.0.0.1';
const fixture = JSON.parse(await readFile(new URL('../fixtures/station.json', import.meta.url), 'utf8'));

async function setup(options = {}) {
  const bench = await start(fixture);
  const duty = await startDuty({
    addresses: bench.addresses,
    parameters: fixture.parameters,
    qualifiedReceivers: ['h2'],
    retryMs: 60,
    listenRefreshMs: 60,
    ...options,
  });
  const control = await open(bench.addresses.controller, 'line');
  const api = await apiClient(duty.port);
  const advance = async (to) => {
    control.send({ op: 'advance', to });
    await control.read();
  };
  const inject = async (id, kind, body) => {
    control.send({ op: 'inject', id, kind, body });
    await control.read();
  };
  const ticket = (id) => api.call('ticket', { call: id });
  const closeAll = async () => {
    control.close();
    api.close();
    await duty.close();
    await bench.close();
  };
  return { bench, control, api, advance, inject, ticket, closeAll };
}

test('新停机呼叫：呼叫、回讲、复核、结案实办', async () => {
  const { api, advance, ticket, closeAll } = await setup();
  try {
    await advance(7); // 脚踏按下 + 两段口令（段号 65535 → 0 绕回）
    let c1 = await until(async () => {
      const t = await ticket('c1').catch(() => null);
      return t?.segments === 2 ? t : null;
    });
    assert.equal(c1.gaps.length, 0, '段号绕回不是缺口');
    assert.equal(c1.bay, 'west');

    await advance(21); // 低置信观测 + 维修台登记 c1 pending、r22 held
    c1 = await until(async () => (await ticket('c1')).device === 'bench3' ? ticket('c1') : null);
    assert.equal(c1.machineConfirmed, false, '0.7 的“maybe-12”不算确证');

    await api.call('readback', { call: 'c1', by: 'op1', bay: 'west', action: 'halt-sync', scope: 'line-2' });
    await api.call('review', { call: 'c1', by: 'lead', result: 'pass' });
    await assert.rejects(
      api.call('close', { call: 'c1', by: 'lead' }),
      (err) => err.code === 'close-blocked' && err.details.missing.includes('field-confirmation'),
    );

    await advance(34); // 现场回读 0.95 “west-bench3”
    c1 = await until(async () => (await ticket('c1')).machineConfirmed ? ticket('c1') : null);
    assert.deepEqual(c1.confirmedRanges.map((r) => r.stated), ['west-bench3']);
    const closed = await api.call('close', { call: 'c1', by: 'lead' });
    assert.equal(closed.status, 'closed');

    const rec = await api.call('recording', { call: 'c1' });
    assert.equal(rec.segments.length, 2);
    assert.equal(rec.segments[0].pcm, 'AAAAAA==');
    assert.equal(rec.segments[1].seq, 0);
  } finally {
    await closeAll();
  }
});

test('同一通道相邻两次呼叫分别记录，暂停依真实读回撤销', async () => {
  const { api, advance, inject, ticket, closeAll } = await setup();
  try {
    await advance(21);
    const [c1, r22] = await until(async () => {
      const a = await ticket('c1').catch(() => null);
      const b = await ticket('r22').catch(() => null);
      return a && b?.held ? [a, b] : null;
    });
    assert.equal(c1.channel, r22.channel, '两次呼叫在同一共享通道');

    await api.call('readback', { call: 'c1', by: 'op1', bay: 'west', action: 'halt-sync', scope: 'line-2' });
    await advance(34); // c1 获现场确认
    await until(async () => (await ticket('c1')).machineConfirmed ? true : null);

    let r = await ticket('r22');
    assert.equal(r.machineConfirmed, false, 'r22 仍待现场确认');
    assert.ok(r.awaiting.some((a) => a.startsWith('qualified-receiver')));
    assert.equal(r.held, true);

    await api.call('readback', { call: 'r22', by: 'op2', bay: 'east', action: 'check', scope: 'panel' });
    r = await ticket('r22');
    assert.equal(r.held, true, '只有读回、没有现场确认，暂停不撤');

    await inject('modern', 'audible', { receiver: 'h2', chain: 'r22', from: 0, to: 2, confidence: 0.93, stated: 'east-bench7' });
    r = await until(async () => (await ticket('r22')).held === false ? ticket('r22') : null);
    assert.equal(r.machineConfirmed, true);
    const snap = await api.call('snapshot');
    const rel = snap.audit.find((e) => e.kind === 'release' && e.call === 'r22');
    assert.equal(rel.trigger, 'actual-readback', '撤销暂停依真实读回');

    const c1t = await ticket('c1');
    assert.equal(c1t.readback.last.by, 'op1', '两次呼叫的读回分别记录');
    assert.equal(r.readback.last.by, 'op2');
  } finally {
    await closeAll();
  }
});

test('罩内只认现场回读；低置信与旧机重播不算数', async () => {
  const { api, advance, inject, ticket, closeAll } = await setup();
  try {
    await advance(21);
    await until(async () => (await ticket('c1')).device === 'bench3' ? true : null);
    await advance(25);
    await api.call('cover', { call: 'c1', covered: true, at: 25 }); // 工位移进防尘罩

    await inject('modern', 'audible', { receiver: 'h2', chain: 'c1', from: 5, to: 9, confidence: 0.6, stated: 'west-bench3' });
    let rec = await until(async () => {
      const r = await api.call('recording', { call: 'c1' });
      return r.audible.length === 2 ? r : null;
    });
    let c1 = await ticket('c1');
    assert.equal(c1.machineConfirmed, false, '罩内听不清数字：低置信不算');
    assert.equal(c1.needsReverify, true, '罩内区间需现场回读校核');

    await inject('modern', 'audible', { receiver: 'h2', chain: 'c1', from: 5, to: 9, confidence: 0.95, stated: 'west-bench3' });
    c1 = await until(async () => (await ticket('c1')).machineConfirmed ? ticket('c1') : null);
    assert.equal(c1.needsReverify, false);
    assert.equal(c1.confirmedRanges.length, 1);

    // 旧机在同一频段重播此前的问答：老代次与重复段号只标记
    await inject('legacy', 'talk', { handset: 'h1', boot: 3, room: 'west', chain: 'c1', seq: 5, codec: 'pcm16', pcm: 'AAELBA==' });
    await inject('legacy', 'talk', { handset: 'h1', boot: 4, room: 'west', chain: 'c1', seq: 0, codec: 'pcm16', pcm: 'AAELBA==' });
    rec = await until(async () => {
      const r = await api.call('recording', { call: 'c1' });
      return r.segments.filter((s) => s.replay).length === 2 ? r : null;
    });
    c1 = await ticket('c1');
    assert.equal(c1.replays, 2);
    assert.equal(c1.confirmedRanges.length, 1, '重播不当作新确证');
  } finally {
    await closeAll();
  }
});

test('断开后漏掉的一句只标记缺失，不拿相似机声补', async () => {
  const { api, control, advance, inject, closeAll } = await setup();
  try {
    await advance(12);
    await until(async () => {
      const r = await api.call('recording', { call: 'c1' });
      return r.audible.length === 1 ? r : null;
    });
    control.send({ op: 'isolate', id: 'modern' });
    await control.read();
    for (let i = 0; i < 8; i += 1) {
      await inject('modern', 'audible', { receiver: 'h2', chain: 'c1', from: i, to: i, confidence: 0.99, stated: `seg-${i}` });
    }
    control.send({ op: 'connect', id: 'modern' });
    await control.read();
    // 台架只保留 6 条：seg-0、seg-1 永远丢失
    const rec = await until(async () => {
      const r = await api.call('recording', { call: 'c1' });
      return r.missed.length > 0 ? r : null;
    });
    const stated = rec.audible.filter((a) => a.verifies).map((a) => a.stated).sort();
    assert.deepEqual(stated, ['seg-2', 'seg-3', 'seg-4', 'seg-5', 'seg-6', 'seg-7'].sort());
    assert.equal(rec.missed[0].device, 'modern');
    const c1 = await api.call('ticket', { call: 'c1' });
    assert.ok(c1.missed.length > 0, '缺失如实挂在呼叫上');
  } finally {
    await closeAll();
  }
});

test('交班保留实际原录，允许追加错听说明但不重写动作', async () => {
  const { api, advance, ticket, closeAll } = await setup();
  try {
    await advance(34);
    await until(async () => (await ticket('c1')).machineConfirmed ? true : null);
    await api.call('readback', { call: 'c1', by: 'op1', bay: 'west', action: 'halt-sync', scope: 'line-2' });
    await api.call('review', { call: 'c1', by: 'lead', result: 'pass' });
    const before = await api.call('recording', { call: 'c1' });

    const hand = await api.call('handover', { toShift: 'B', by: 'duty' });
    assert.ok(hand.handedOver.includes('c1') && hand.handedOver.includes('r22'));

    const after = await api.call('recording', { call: 'c1' });
    assert.deepEqual(after.segments, before.segments, '交班后原录保留');

    await api.call('annotate', { call: 'c1', by: 'B-op', note: '当时错听为 west-bench8' });
    await api.call('readback', { call: 'c1', by: 'B-op', bay: 'west', action: 'halt-sync', scope: 'line-2' });
    const rec = await api.call('recording', { call: 'c1' });
    assert.equal(rec.readbacks.length, 2, '新班次的读回是追加');
    assert.equal(rec.readbacks[0].by, 'op1');
    assert.equal(rec.readbacks[0].shift, 'A', '已做的动作不重写');
    assert.equal(rec.readbacks[1].shift, 'B');
    assert.equal(rec.annotations.length, 1);
    assert.deepEqual(rec.segments, before.segments);
  } finally {
    await closeAll();
  }
});

test('通道规划：两条路径按各自关班死线核算，转接不抹已确证段', async () => {
  const { api, advance, ticket, closeAll } = await setup();
  try {
    await advance(21);
    await until(async () => (await ticket('c1')).device === 'bench3' ? true : null);

    // 时间充裕：保住邻班频道，原班改定向有线话机迟后复述
    let p = await api.call('plan', { call: 'c1', at: 30 });
    assert.equal(p.decision, 'wired');
    assert.equal(p.first, 'inspection');
    assert.equal(p.schedule.call.channel, 39);
    assert.equal(p.schedule.call.reReadbackDue, 35);
    assert.equal(p.schedule.inspection.channel, 16);
    assert.equal(p.schedule.inspection.start, 28);
    assert.equal(p.feasible.wired, true);
    assert.equal(p.feasible.reserve, true);

    await advance(34);
    await until(async () => (await ticket('c1')).machineConfirmed ? true : null);
    await api.call('readback', { call: 'c1', by: 'op1', bay: 'west', action: 'halt-sync', scope: 'line-2' });

    // 先确证再转接：独立已确证的设备段保留
    const moved = await api.call('transfer', { call: 'c1', channel: 39, at: 36 });
    assert.equal(moved.route, 'wired');
    assert.equal(moved.confirmedRanges.length, 1);
    assert.equal(moved.segments, 2);
    assert.equal(moved.wiredDue, 41);

    // 已确证：先交这个呼叫
    p = await api.call('plan', { call: 'c1', at: 36 });
    assert.equal(p.decision, 'release');
    assert.equal(p.first, 'call');

    // 来不及有线复述：移进高可懂频道，邻班等基站释放
    p = await api.call('plan', { call: 'r22', at: 46 });
    assert.equal(p.decision, 'reserve');
    assert.equal(p.first, 'call');
    assert.equal(p.schedule.call.channel, 17);
    assert.equal(p.schedule.inspection.doneBy, 65);
  } finally {
    await closeAll();
  }
});

test('恢复凭据：需有资格接收方对机号与处置范围的实际确认', async () => {
  const { api, advance, ticket, closeAll } = await setup();
  try {
    await advance(34);
    await until(async () => (await ticket('c1')).machineConfirmed ? true : null);
    await api.call('readback', { call: 'c1', by: 'op1', bay: 'west', action: 'halt-sync', scope: 'line-2' });

    // 即使录音在另一端完整可听，也不能替代实际确认
    const rec0 = await api.call('recording', { call: 'c1' });
    assert.equal(rec0.segments.length, 2);
    await assert.rejects(
      api.call('recover', { call: 'c1', by: 'mt' }),
      (err) => err.code === 'recovery-blocked'
        && !err.details.missing.includes('machine-number')
        && err.details.missing.includes('scope')
        && err.details.missing.includes('qualified-receiver'),
    );

    // 无资格接收方的确认不算
    await api.call('confirm', { call: 'c1', receiver: 'h9', device: 'bench3', scope: 'line-2', route: 'local' });
    await assert.rejects(
      api.call('recover', { call: 'c1', by: 'mt' }),
      (err) => err.code === 'recovery-blocked' && err.details.missing.includes('qualified-receiver'),
    );

    // 有资格接收方经许可路由实际确认机号与处置范围
    await api.call('confirm', { call: 'c1', receiver: 'h2', device: 'bench3', scope: 'line-2', route: 'wired' });
    const { recovery, receipt } = await api.call('recover', { call: 'c1', by: 'mt' });
    assert.equal(recovery.receiver, 'h2');
    assert.equal(recovery.device, 'bench3');
    assert.equal(recovery.scope, 'line-2');
    assert.ok(!Number.isNaN(Date.parse(receipt.issuedAt)), '回执带日期');

    // 办公室从同一张挂单看到：能继续用、仍待谁答复、正常启用回执
    const t = await api.call('tickets');
    const c1t = t.tickets.find((x) => x.id === 'c1');
    assert.equal(c1t.receipt.id, receipt.id);
    assert.ok(t.summary.receipts.includes(receipt.id));
    const again = await api.call('receipt', { call: 'c1' });
    assert.equal(again.id, receipt.id);
  } finally {
    await closeAll();
  }
});

test('重启后区分原通道代次与另一次联络，旧代次确认失效', async () => {
  const { api, control, advance, inject, ticket, closeAll } = await setup();
  try {
    await advance(34);
    await until(async () => (await ticket('c1')).machineConfirmed ? true : null);
    await api.call('open-call', { call: 'c3', bay: 'west', device: 'bench5', reason: 'inspect' });
    await api.call('readback', { call: 'c3', by: 'op1', bay: 'west', action: 'check', scope: 's1' });

    // 原通道代次（modern boot 10）上的实际确认：机号 + 处置范围
    await inject('modern', 'audible', { receiver: 'h2', chain: 'c3', from: 0, to: 1, confidence: 0.95, stated: 'west-bench5', scope: 's1' });
    await until(async () => (await ticket('c3')).machineConfirmed ? true : null);

    control.send({ op: 'restart', id: 'modern' });
    const rst = await control.read();
    assert.equal(rst.boot, 11);
    const c3 = await until(async () => {
      const x = await ticket('c3');
      return x.machineConfirmed === false && x.missed.length > 0 ? x : null;
    });
    await assert.rejects(
      api.call('recover', { call: 'c3', by: 'mt' }),
      (err) => err.code === 'recovery-blocked',
      );
    assert.ok(c3.contacts.some((c) => c.device === 'modern' && c.boot === 10));

    // 重新开机后的另一次联络：新代次上重新实际确认
    await inject('modern', 'audible', { receiver: 'h2', chain: 'c3', from: 0, to: 1, confidence: 0.95, stated: 'west-bench5', scope: 's1' });
    const c3b = await until(async () => (await ticket('c3')).machineConfirmed ? ticket('c3') : null);
    const boots = c3b.contacts.filter((c) => c.device === 'modern').map((c) => c.boot);
    assert.ok(boots.includes(10) && boots.includes(11), '两次联络按代次区分');
    const { recovery } = await api.call('recover', { call: 'c3', by: 'mt' });
    assert.equal(recovery.contact.boot, 11);
  } finally {
    await closeAll();
  }
});

test('中心失联不挡本班已受理呼叫的实际回讲与停机，恢复后补投', async () => {
  const { api, control, advance, ticket, closeAll } = await setup();
  try {
    await advance(34);
    await until(async () => (await ticket('c1')).machineConfirmed ? true : null);

    control.send({ op: 'isolate', id: 'service' });
    await control.read();
    // 维修台（中心）断联：本地照样写实际回讲、复核与停机结案
    await api.call('readback', { call: 'c1', by: 'op1', bay: 'west', action: 'halt-sync', scope: 'line-2' });
    await api.call('review', { call: 'c1', by: 'lead', result: 'pass' });
    const closed = await api.call('close', { call: 'c1', by: 'lead' });
    assert.equal(closed.status, 'closed');
    const q = await api.call('desk-queue');
    assert.ok(q.queued >= 2, '回讲与结案在本地生效并排隊补投');

    control.send({ op: 'connect', id: 'service' });
    await control.read();
    await until(async () => (await api.call('desk-queue')).queued === 0);
    control.send({ op: 'requests' });
    const { requests } = await control.read();
    const records = requests.filter((r) => r.device === 'service' && r.command.op === 'record');
    const kinds = records.map((r) => r.command.record.kind);
    assert.ok(kinds.includes('readback') && kinds.includes('close'));
    assert.ok(records.every((r) => r.command.record.call === 'c1'));
  } finally {
    await closeAll();
  }
});

test('中心上行：断连期间本地动作积压，重连后补发', async () => {
  const received = [];
  const connections = new Set();
  let centerServer = null;
  const listen = (port = 0) => new Promise((resolve) => {
    centerServer = createServer((conn) => {
      connections.add(conn);
      conn.on('close', () => connections.delete(conn));
      conn.on('data', consume('line', (m) => received.push(m)));
    });
    centerServer.listen(port, host, () => resolve(centerServer.address().port));
  });
  const port = await listen();
  const { api, closeAll } = await setup({ center: { port } });
  try {
    await api.call('open-call', { call: 'c9', bay: 'east', device: 'bench2', reason: 'check' });
    await until(() => received.some((m) => m.entry?.kind === 'open' && m.entry.call === 'c9'));

    for (const conn of [...connections]) conn.destroy();
    await new Promise((done) => centerServer.close(done));
    await until(async () => (await api.call('center-status')).up === false);

    // 中心失联不挡本地动作
    await api.call('readback', { call: 'c9', by: 'op1', bay: 'east', action: 'check', scope: 's9' });
    const st = await api.call('center-status');
    assert.equal(st.up, false);
    assert.ok(st.backlog >= 1);

    await listen(port);
    await until(() => received.some((m) => m.entry?.kind === 'readback' && m.entry.call === 'c9'));
    const kinds = received.map((m) => m.entry?.kind);
    assert.ok(kinds.indexOf('open') < kinds.indexOf('readback'), '补发保持先后顺序');
  } finally {
    await closeAll();
    centerServer?.close();
  }
});
