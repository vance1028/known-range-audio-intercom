/**
 * 现场停机呼叫协调的领域状态机（值班员本地服务的核心）。
 *
 * 纯逻辑模块：不碰网络。所有已发生的动作只追加、不改写；
 * 原录（pcm 段、现场观测、读回）始终保留，允许事后追加错听说明。
 * 断开后漏掉的内容只标记缺失，绝不用相似机声补写。
 */

export class StoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.details = details;
  }
}

/** 需要写入维修台的本地动作种类（中心失联时由网络层暂存，恢复后补投）。 */
export const DESK_KINDS = new Set(['open', 'readback', 'close', 'recover', 'release']);

export function createStore(config = {}, hooks = {}) {
  const mod = config.audio?.sequenceMod ?? 65536;
  const requireConfidence = config.audio?.requireConfidence ?? 0.9;
  const needsReadback = config.handover?.needsReadback ?? ['bay', 'action', 'scope'];
  const recoveryRoutes = config.recovery?.channels ?? ['local', 'reserve', 'wired'];
  const qualified = config.qualifiedReceivers ?? ['h2'];
  const radio = {
    one: config.radio?.one ?? 1,
    common: config.radio?.common ?? [],
    confirmUse: config.radio?.confirmUse ?? 17,
    inspectionUse: config.radio?.inspectionUse ?? 16,
  };
  const wiredAt = config.alternative?.wiredAt ?? 39;
  const replyMin = config.alternative?.replyMin ?? 5;
  const oldCall = { ready: config.calls?.old?.ready ?? 0, latest: config.calls?.old?.latest ?? 48 };
  const inspection = { ideal: config.calls?.inspection?.ideal ?? 28, latest: config.calls?.inspection?.latest ?? 65 };
  const clock = hooks.clock ?? (() => new Date().toISOString());

  const knownChannels = new Set([radio.one, ...radio.common, radio.confirmUse, radio.inspectionUse, wiredAt]);

  const state = {
    now: 0,
    shift: config.shift ?? 'A',
    seq: 0,
    audit: [],
    devices: new Map(),
    calls: new Map(),
    pedals: [],
    selects: [],
  };

  function tick(at) {
    if (Number.isFinite(at)) state.now = Math.max(state.now, at);
    return state.now;
  }

  function record(kind, at, details = {}) {
    const entry = { seq: ++state.seq, at, kind, shift: state.shift, ...details };
    state.audit.push(entry);
    hooks.emit?.(entry);
    return entry;
  }

  function routeFor(channel) {
    if (channel === radio.confirmUse) return 'reserve';
    if (channel === wiredAt) return 'wired';
    return 'local';
  }

  function noteDevice(id, boot, at, position) {
    let d = state.devices.get(id);
    if (!d) {
      d = { boot, maxBoot: boot, online: true, position: 0, gaps: [] };
      state.devices.set(id, d);
    }
    if (boot != null && boot > d.maxBoot) {
      d.maxBoot = boot;
      d.restartedAt = at;
    }
    if (boot != null) d.boot = boot;
    d.online = true;
    if (Number.isFinite(position)) d.position = Math.max(d.position, position);
    return d;
  }

  function newCall(id, at) {
    return {
      id, bay: null, device: null, reason: null,
      channel: radio.common[0] ?? radio.one, route: 'local',
      phase: 'open', held: false, holdReason: null,
      segments: [], gaps: [], missed: [],
      audible: [], confirmed: [], confirmations: [],
      readbacks: [], reviews: [], closed: null,
      coveredSince: null, wiredDue: null, pendingChannel: null,
      handovers: [], annotations: [], contacts: [],
      recovery: null,
      createdAt: at, createdByShift: state.shift,
    };
  }

  function ensureCall(id, at) {
    let call = state.calls.get(id);
    if (!call) {
      call = newCall(id, at);
      state.calls.set(id, call);
      record('seen', at, { call: id });
    }
    return call;
  }

  function mustCall(id) {
    const call = state.calls.get(id);
    if (!call) throw new StoreError('unknown-call', `未知呼叫 ${id}`, { call: id });
    return call;
  }

  function touchContact(call, device, boot, at) {
    let c = call.contacts.find((item) => item.device === device && item.boot === boot);
    if (!c) {
      c = { device, boot, firstAt: at, lastAt: at };
      call.contacts.push(c);
    }
    c.lastAt = Math.max(c.lastAt, at);
  }

  function generationCurrent(c) {
    if (!c.contact?.device) return true;
    const d = state.devices.get(c.contact.device);
    return !d || c.contact.boot === d.maxBoot;
  }

  function freshFor(call, at) {
    return call.coveredSince == null || at >= call.coveredSince;
  }

  /**
   * 由现场观测派生的确认。不同设备的观测到岸顺序不定，机号归属（bay-device）
   * 可能在观测之后才登记，因此确认不落地、每次按当前资料现算。
   */
  function audibleConfirmations(call) {
    const expected = call.bay && call.device ? `${call.bay}-${call.device}` : null;
    const out = [];
    for (const r of call.audible) {
      if (!r.verifies) continue;
      const statesDevice = (r.device != null && r.device === call.device)
        || (expected != null && r.stated === expected);
      if (statesDevice || r.scope != null) {
        out.push({
          receiver: r.receiver, device: statesDevice ? call.device : null, scope: r.scope ?? null,
          route: r.route, at: r.at, contact: r.contact, source: 'audible',
        });
      }
    }
    return out;
  }

  const allConfirmations = (call) => [...call.confirmations, ...audibleConfirmations(call)];

  function lastReadbackOk(call) {
    for (let i = call.readbacks.length - 1; i >= 0; i -= 1) {
      const rb = call.readbacks[i];
      const complete = needsReadback.every((f) => typeof rb[f] === 'string' && rb[f].length > 0);
      if (complete && (!call.bay || rb.bay === call.bay)) return rb;
    }
    return null;
  }

  const readbackOk = (call) => lastReadbackOk(call) != null;

  function machineConfirmed(call) {
    return allConfirmations(call).some((c) =>
      c.device != null && c.device === call.device && freshFor(call, c.at) && generationCurrent(c));
  }

  function qualifiedConfirmation(call) {
    const rb = lastReadbackOk(call);
    if (!rb) return null;
    return allConfirmations(call).find((c) =>
      c.device === call.device && c.scope != null && c.scope === rb.scope &&
      qualified.includes(c.receiver) && recoveryRoutes.includes(c.route) &&
      freshFor(call, c.at) && generationCurrent(c)) ?? null;
  }

  function maybeAutoRelease(call, at) {
    // 何时撤销暂停依真实读回：实际读回与现场确认都齐备才解除（人工暂停除外）。
    if (call.held && call.holdReason !== 'manual' && readbackOk(call) && machineConfirmed(call)) {
      const was = call.holdReason;
      call.held = false;
      call.holdReason = null;
      record('release', at, { call: call.id, trigger: 'actual-readback', was });
    }
  }

  function addConfirmation(call, c) {
    call.confirmations.push(c);
    record('confirmation', c.at, {
      call: call.id, receiver: c.receiver, device: c.device, scope: c.scope, route: c.route, source: c.source,
    });
  }

  // ---------- 设备观测入库 ----------

  function ingest(env) {
    tick(env.at);
    noteDevice(env.device, env.boot, env.at, env.position);
    switch (env.kind) {
      case 'talk': return ingestTalk(env);
      case 'audible': return ingestAudible(env);
      case 'pawl': return ingestPawl(env);
      case 'service': return ingestService(env);
      default:
        record('observation', env.at, { device: env.device, kind: env.kind });
        return null;
    }
  }

  function ingestTalk(env) {
    const b = env.body ?? {};
    if (!b.chain) {
      record('observation', env.at, { device: env.device, kind: 'talk', note: '缺少 chain' });
      return null;
    }
    const call = ensureCall(b.chain, env.at);
    if (!call.bay && b.room) call.bay = b.room;
    touchContact(call, env.device, env.boot, env.at);
    const dev = state.devices.get(env.device);
    // 段以话机自报的代次（body.boot）归流；旧机在同一频段重播此前的问答时，
    // 自报代次落后于设备当前代次，或段号在本流已见过，只标记不当作新内容。
    const segBoot = b.boot ?? env.boot;
    const stream = `${env.device}@${segBoot}`;
    const staleBoot = segBoot < (dev?.maxBoot ?? segBoot) || segBoot < env.boot;
    const dupe = call.segments.some((s) => s.stream === stream && s.seq === b.seq);
    const replay = staleBoot || dupe;
    const prev = [...call.segments].reverse().find((s) => s.stream === stream && !s.replay);
    if (!replay && prev && b.seq !== (prev.seq + 1) % mod) {
      call.gaps.push({ stream, after: prev.seq, before: b.seq, at: env.at });
      record('gap', env.at, { call: call.id, stream, after: prev.seq, before: b.seq });
    }
    call.segments.push({
      stream, seq: b.seq, boot: segBoot, handset: b.handset, room: b.room,
      codec: b.codec, pcm: b.pcm, at: env.at, replay,
    });
    if (replay) record('replay', env.at, { call: call.id, stream, seq: b.seq });
    return ticket(call);
  }

  function ingestAudible(env) {
    const b = env.body ?? {};
    if (!b.chain) {
      record('observation', env.at, { device: env.device, kind: 'audible', note: '缺少 chain' });
      return null;
    }
    const call = ensureCall(b.chain, env.at);
    touchContact(call, env.device, env.boot, env.at);
    const accepted = (b.confidence ?? 0) >= requireConfidence;
    const report = {
      receiver: b.receiver, from: b.from, to: b.to, confidence: b.confidence,
      stated: b.stated, scope: b.scope ?? null, device: b.device ?? null, at: env.at, boot: env.boot,
      route: call.route, contact: { device: env.device, boot: env.boot },
      accepted, verifies: accepted && freshFor(call, env.at),
    };
    call.audible.push(report);
    record('audible', env.at, {
      call: call.id, receiver: b.receiver, confidence: b.confidence, accepted: report.accepted, verifies: report.verifies,
    });
    if (report.verifies) {
      call.confirmed.push({
        from: b.from, to: b.to, stated: b.stated, receiver: b.receiver,
        at: env.at, route: call.route, contact: { device: env.device, boot: env.boot },
      });
    }
    maybeAutoRelease(call, env.at);
    return ticket(call);
  }

  function ingestPawl(env) {
    const b = env.body ?? {};
    const item = { pedal: b.pedal, handset: b.handset, active: b.active, at: env.at, device: env.device, boot: env.boot };
    state.pedals.push(item);
    record('pawl', env.at, item);
    return item;
  }

  function ingestService(env) {
    const b = env.body ?? {};
    if (!b.call) {
      record('observation', env.at, { device: env.device, kind: 'service', note: '缺少 call' });
      return null;
    }
    const call = ensureCall(b.call, env.at);
    if (b.bay) call.bay = b.bay;
    if (b.device) call.device = b.device;
    if (b.reason) call.reason = b.reason;
    touchContact(call, env.device, env.boot, env.at);
    const prev = call.phase;
    call.phase = b.phase ?? call.phase;
    if (b.phase === 'held') {
      call.held = true;
      call.holdReason ??= 'desk-hold';
    }
    if (b.phase === 'released') {
      call.held = false;
      call.holdReason = null;
    }
    if (prev !== call.phase) record('phase', env.at, { call: call.id, from: prev, to: call.phase, reason: b.reason });
    // 机号归属可能刚登记，派生确认随之变化，暂停是否撤销按最新状态算。
    maybeAutoRelease(call, env.at);
    return ticket(call);
  }

  /** 历史出现缺口：漏掉的一句只标记缺失，不用相似机声补。 */
  function noteDeviceGap(deviceId, info = {}) {
    const d = state.devices.get(deviceId);
    const gap = { device: deviceId, at: state.now, ...info };
    if (d) d.gaps.push(gap);
    for (const call of state.calls.values()) {
      if (call.contacts.some((c) => c.device === deviceId)) call.missed.push(gap);
    }
    record('missed', gap.at, gap);
    return gap;
  }

  function noteDeviceBoot(id, boot) {
    noteDevice(id, boot, state.now);
  }

  function deviceOffline(id) {
    const d = state.devices.get(id);
    if (!d || !d.online) return; // 重连抖动只记一次
    d.online = false;
    record('device-offline', state.now, { device: id });
  }

  // ---------- 值班员动作 ----------

  function openCall({ call: id, bay = null, device = null, reason = null, channel = null, by = 'duty', at } = {}) {
    const now = tick(at);
    if (!id) throw new StoreError('bad-request', '缺少呼叫编号');
    if (state.calls.has(id)) throw new StoreError('call-exists', '呼叫编号已存在', { call: id });
    const call = newCall(id, now);
    call.bay = bay;
    call.device = device;
    call.reason = reason;
    if (channel != null) {
      if (!knownChannels.has(channel)) throw new StoreError('unknown-channel', '未知通道', { channel });
      call.channel = channel;
      call.route = routeFor(channel);
    }
    state.calls.set(id, call);
    record('open', now, { call: id, bay, device, reason, channel: call.channel, by });
    return ticket(call);
  }

  function transfer({ call: id, channel, by = 'duty', at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    if (call.closed) throw new StoreError('already-closed', '呼叫已结案', { call: id });
    if (!knownChannels.has(channel)) throw new StoreError('unknown-channel', '未知通道', { channel });
    const from = { channel: call.channel, route: call.route };
    call.channel = channel;
    call.route = routeFor(channel);
    if (call.route === 'wired') call.wiredDue = now + replyMin;
    // 独立已确证的设备段与观测区间保留，不随转接抹掉。
    record('transfer', now, { call: id, from, to: { channel, route: call.route }, kept: call.confirmed.length, by });
    return ticket(call);
  }

  function selectChannel({ handset, channel, call: id = null, by = 'duty', at } = {}) {
    const now = tick(at);
    if (!knownChannels.has(channel)) throw new StoreError('unknown-channel', '未知通道', { channel });
    const sel = { handset, channel, call: id, at: now, by };
    state.selects.push(sel);
    if (id) mustCall(id).pendingChannel = channel;
    record('select', now, sel);
    return { selected: sel };
  }

  function readback({ call: id, by = 'operator', bay, action, scope, via = null, at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    const given = { bay, action, scope };
    const missing = needsReadback.filter((f) => typeof given[f] !== 'string' || !given[f]);
    if (missing.length) {
      throw new StoreError('readback-incomplete', '读回缺少必要字段', { missing, needs: needsReadback });
    }
    const rb = { by, bay, action, scope, via: via ?? call.route, at: now, shift: state.shift };
    call.readbacks.push(rb);
    record('readback', now, { call: id, by, bay, action, scope, via: rb.via });
    maybeAutoRelease(call, now);
    return ticket(call);
  }

  function review({ call: id, by = 'duty', result = 'pass', at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    if (call.closed) throw new StoreError('already-closed', '呼叫已结案', { call: id });
    if (!readbackOk(call)) {
      throw new StoreError('review-blocked', '复核前需完成实际读回', { missing: ['readback'] });
    }
    const item = { by, result, at: now, shift: state.shift };
    call.reviews.push(item);
    record('review', now, { call: id, by, result });
    return ticket(call);
  }

  function closeCall({ call: id, by = 'duty', at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    if (call.closed) throw new StoreError('already-closed', '呼叫已结案', { call: id });
    const missing = [];
    if (!readbackOk(call)) missing.push('readback');
    if (!machineConfirmed(call)) missing.push('field-confirmation');
    if (call.reviews.at(-1)?.result !== 'pass') missing.push('review');
    if (call.held) missing.push('held');
    if (missing.length) {
      throw new StoreError('close-blocked', '结案前需完成实际回讲、现场确认与复核', { missing, call: id });
    }
    call.closed = { by, at: now };
    record('close', now, { call: id, by });
    return ticket(call);
  }

  function hold({ call: id, by = 'duty', reason = 'manual', at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    call.held = true;
    call.holdReason = reason;
    record('hold', now, { call: id, by, reason });
    return ticket(call);
  }

  function release({ call: id, by = 'duty', at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    call.held = false;
    call.holdReason = null;
    record('release', now, { call: id, trigger: by });
    return ticket(call);
  }

  /** 工位移进/移出防尘罩：罩内只认现场回读校核过的可懂区间。 */
  function cover({ call: id, covered = true, by = 'duty', at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    call.coveredSince = covered ? now : null;
    record('cover', now, { call: id, covered, by });
    maybeAutoRelease(call, now);
    return ticket(call);
  }

  /** 记录一次来自接收方的实际确认（例如定向有线话机的迟后复述）。 */
  function confirm({ call: id, receiver, device = null, scope = null, route = 'wired', by = 'duty', at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    if (!receiver) throw new StoreError('bad-request', '缺少接收方');
    if (!recoveryRoutes.includes(route)) {
      throw new StoreError('bad-route', '确认通道不在许可范围', { route, allowed: recoveryRoutes });
    }
    addConfirmation(call, {
      receiver, device, scope, route, at: now, contact: { device: null, boot: null, via: by }, source: 'field-report',
    });
    maybeAutoRelease(call, now);
    return ticket(call);
  }

  /**
   * 签发恢复凭据。即使录音在另一端完整可听，也必须先得到有资格接收方
   * 对机号和处置范围的实际确认（路由 receiver-to-service，许可通道内、
   * 当前代次、罩内需新鲜）。台架不观测有效载荷 CRC，不能拿它顶替。
   */
  function recover({ call: id, by = 'duty', at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    if (call.recovery) return { recovery: call.recovery, receipt: call.recovery.receipt, already: true };
    const missing = [];
    const rb = lastReadbackOk(call);
    if (!rb) missing.push('readback');
    const confs = allConfirmations(call).filter((c) =>
      freshFor(call, c.at) && generationCurrent(c) && recoveryRoutes.includes(c.route));
    if (!confs.some((c) => c.device === call.device)) missing.push('machine-number');
    if (rb && !confs.some((c) => c.device === call.device && c.scope === rb.scope)) missing.push('scope');
    const q = qualifiedConfirmation(call);
    if (!q) missing.push('qualified-receiver');
    if (missing.length) {
      throw new StoreError('recovery-blocked', '恢复凭据须先得到有资格接收方对机号和处置范围的实际确认', { missing, call: id });
    }
    const entry = record('recover', now, {
      call: id, device: call.device, scope: rb.scope, receiver: q.receiver, route: q.route, by,
    });
    call.recovery = {
      id: `rec-${entry.seq}`, call: id, device: call.device, scope: rb.scope,
      receiver: q.receiver, route: q.route, contact: q.contact, by, at: now,
      receipt: { id: `rcpt-${entry.seq}`, call: id, device: call.device, issuedAt: clock(), fieldAt: now, by },
    };
    return { recovery: call.recovery, receipt: call.recovery.receipt };
  }

  /** 交班：原录保留，动作不改写；之后可追加错听说明。 */
  function handover({ toShift, by = 'duty', at } = {}) {
    const now = tick(at);
    if (!toShift) throw new StoreError('bad-request', '缺少接班班次');
    const fromShift = state.shift;
    const handed = [];
    for (const call of state.calls.values()) {
      if (call.closed) continue;
      call.handovers.push({ fromShift, toShift, at: now, by });
      handed.push(call.id);
      record('handover', now, { call: call.id, fromShift, toShift, by });
    }
    state.shift = toShift;
    return { fromShift, toShift, handedOver: handed, at: now };
  }

  /** 追加错听说明：只追加，不重写已做的动作。已交班、已结案都可追加。 */
  function annotate({ call: id, by = 'duty', note, at } = {}) {
    const now = tick(at);
    const call = mustCall(id);
    if (typeof note !== 'string' || !note) throw new StoreError('bad-request', '说明不能为空');
    const item = { by, note, at: now, shift: state.shift };
    call.annotations.push(item);
    record('annotate', now, { call: id, by, note });
    return { call: id, annotations: call.annotations };
  }

  /**
   * 通道规划：两条路径（移进高可懂频道 / 保住邻班频道改有线迟后复述）
   * 都按各自最迟关班核算；先交什么、何时撤销暂停依真实读回。
   */
  function plan({ call: id = null, at, apply = false, by = 'duty' } = {}) {
    const now = tick(at);
    const call = id ? mustCall(id)
      : [...state.calls.values()].find((c) => !c.closed && !machineConfirmed(c));
    if (!call) return { now, decision: 'none', reason: '没有待确认的呼叫' };
    const confirmed = machineConfirmed(call) && readbackOk(call);
    const feasible = {
      wired: now + replyMin <= oldCall.latest,
      reserve: Math.max(now, oldCall.ready) <= oldCall.latest && oldCall.latest <= inspection.latest,
    };
    let decision;
    let first;
    let schedule;
    if (confirmed) {
      decision = 'release';
      first = 'call';
      schedule = {
        call: { channel: call.channel, route: call.route, done: now },
        inspection: { channel: radio.inspectionUse, start: inspection.ideal, doneBy: inspection.latest },
      };
    } else if (feasible.wired) {
      decision = 'wired';
      first = 'inspection';
      schedule = {
        call: { channel: wiredAt, route: 'wired', reReadbackDue: now + replyMin, doneBy: oldCall.latest },
        inspection: { channel: radio.inspectionUse, start: inspection.ideal, doneBy: inspection.latest },
      };
    } else if (feasible.reserve) {
      decision = 'reserve';
      first = 'call';
      schedule = {
        call: { channel: radio.confirmUse, route: 'reserve', start: Math.max(now, oldCall.ready), doneBy: oldCall.latest },
        inspection: { channel: radio.inspectionUse, start: '等基站释放', doneBy: inspection.latest },
      };
    } else {
      decision = 'escalate';
      first = null;
      schedule = null;
    }
    if (apply && (decision === 'wired' || decision === 'reserve')) {
      transfer({ call: call.id, channel: schedule.call.channel, at: now, by });
    }
    if (apply) record('plan', now, { call: call.id, decision, by });
    return {
      now, call: call.id, confirmed, decision, first, feasible, schedule,
      liftHold: confirmed && call.held,
      deadlines: { old: oldCall, inspection }, replyMin,
    };
  }

  // ---------- 视图 ----------

  function awaitingFor(call, rbOk, mc) {
    if (call.closed) return [];
    const list = [];
    if (!mc) list.push(`qualified-receiver(${qualified.join('|')})`);
    if (!rbOk) list.push('operator-readback');
    if (rbOk && mc && call.reviews.at(-1)?.result !== 'pass') list.push('review');
    if (call.held) list.push('hold-release');
    return list;
  }

  function ticket(call) {
    const rbOk = readbackOk(call);
    const mc = machineConfirmed(call);
    const review = call.reviews.at(-1) ?? null;
    const status = call.closed ? 'closed'
      : call.recovery ? 'recovered'
        : review?.result === 'pass' ? 'reviewed'
          : rbOk ? 'readback-ok' : 'open';
    return {
      id: call.id, bay: call.bay, device: call.device, reason: call.reason,
      channel: call.channel, route: call.route, phase: call.phase,
      held: call.held, holdReason: call.holdReason,
      status,
      readback: { ok: rbOk, count: call.readbacks.length, last: call.readbacks.at(-1) ?? null },
      machineConfirmed: mc,
      confirmedRanges: call.confirmed,
      gaps: call.gaps, missed: call.missed,
      covered: call.coveredSince != null,
      needsReverify: call.coveredSince != null &&
        !allConfirmations(call).some((c) => c.device === call.device && freshFor(call, c.at) && generationCurrent(c)),
      canContinue: !call.closed && !call.held && rbOk && mc,
      awaiting: awaitingFor(call, rbOk, mc),
      wiredDue: call.wiredDue,
      handovers: call.handovers, annotations: call.annotations,
      review, closed: call.closed,
      recovery: call.recovery, receipt: call.recovery?.receipt ?? null,
      contacts: call.contacts,
      segments: call.segments.length,
      replays: call.segments.filter((s) => s.replay).length,
    };
  }

  function tickets() {
    const list = [...state.calls.values()].map(ticket);
    return {
      now: state.now,
      shift: state.shift,
      tickets: list,
      summary: {
        total: list.length,
        canContinue: list.filter((t) => t.canContinue).map((t) => t.id),
        awaiting: Object.fromEntries(list.filter((t) => t.awaiting.length).map((t) => [t.id, t.awaiting])),
        receipts: list.filter((t) => t.receipt).map((t) => t.receipt.id),
      },
    };
  }

  function receipt({ call: id } = {}) {
    const call = mustCall(id);
    if (!call.recovery) throw new StoreError('no-receipt', '该工位尚无正常启用回执', { call: id });
    return call.recovery.receipt;
  }

  /** 实际原录：段、观测、读回、确认、交接与说明，原样返回。 */
  function recording({ call: id } = {}) {
    const call = mustCall(id);
    return {
      id: call.id,
      segments: call.segments,
      audible: call.audible,
      readbacks: call.readbacks,
      reviews: call.reviews,
      confirmations: call.confirmations,
      contacts: call.contacts,
      gaps: call.gaps,
      missed: call.missed,
      handovers: call.handovers,
      annotations: call.annotations,
      closed: call.closed,
      recovery: call.recovery,
    };
  }

  function snapshot() {
    return {
      now: state.now,
      shift: state.shift,
      devices: [...state.devices].map(([id, d]) => ({ id, ...d })),
      calls: [...state.calls.values()],
      audit: state.audit,
      pedals: state.pedals,
      selects: state.selects,
    };
  }

  return {
    ingest, noteDeviceGap, noteDeviceBoot, deviceOffline,
    openCall, transfer, selectChannel, readback, review, closeCall,
    hold, release, cover, confirm, recover, handover, annotate, plan,
    tickets, ticket: ({ call: id } = {}) => ticket(mustCall(id)),
    receipt, recording, snapshot,
    _state: state,
  };
}
