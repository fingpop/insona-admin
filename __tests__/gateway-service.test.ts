import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

class MockSocket extends EventEmitter {
  destroyed = false;
  connectBehavior: 'success' | 'econnrefused' | 'hang' = 'success';
  connectErrorMsg = 'connect ECONNREFUSED 172.16.3.250:8091';
  written: string[] = [];

  connect(_port: number, _host: string, cb?: () => void) {
    if (cb) {
      this.once('connect', cb);
    }
    if (this.connectBehavior === 'success') {
      queueMicrotask(() => {
        if (!this.destroyed) {
          this.emit('connect');
        }
      });
    } else if (this.connectBehavior === 'econnrefused') {
      queueMicrotask(() => {
        if (!this.destroyed) {
          const err = new Error(this.connectErrorMsg);
          this.emit('error', err);
          this.emit('close');
        }
      });
    }
    return this;
  }

  write(data: string | Uint8Array, cb?: (err?: Error | null) => void) {
    this.written.push(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    if (cb) cb(null);
    return true;
  }

  destroy() {
    this.destroyed = true;
    return this;
  }
}

const createdSockets: MockSocket[] = [];
const socketBehaviors: Array<'success' | 'econnrefused' | 'hang'> = [];

vi.mock('net', () => {
  const SocketCtor = vi.fn(function () {
    const sock = new MockSocket();
    sock.connectBehavior = socketBehaviors.shift() ?? 'success';
    createdSockets.push(sock);
    return sock;
  });
  return {
    default: { Socket: SocketCtor },
    Socket: SocketCtor,
  };
});

interface MockDbState {
  devices: Map<string, { id: string; name?: string; maxEnergySeq: number; lastPower: number; lastPercent: number }>;
  energyData: Array<{ id: string; deviceId: string; sequence: number; date: string; kwh: number; percent: number; power: number; period: number }>;
  energyHourly: Map<string, { id: string; deviceId: string; date: string; hour: number; kwh: number; peakWatts: number; dataCount: number }>;
  energyRecord: Map<string, { id: string; deviceId: string; date: string; kwh: number; peakWatts: number }>;
  dashboardEvents: Array<{ type: string; deviceId: string; message: string; status: string; metadata: string; timestamp: Date }>;
  dashboardEventBatches: number;
  failNextTransaction: boolean;
  executedSqls: Array<{ sql: string; values: unknown[] }>;
}

const mockDb: MockDbState = {
  devices: new Map(),
  energyData: [],
  energyHourly: new Map(),
  energyRecord: new Map(),
  dashboardEvents: [],
  dashboardEventBatches: 0,
  failNextTransaction: false,
  executedSqls: [],
};

function flattenTaggedQuery(
  stringsOrSql: TemplateStringsArray | { strings?: readonly string[]; sql?: string; values?: unknown[] },
  rawValues: unknown[]
): { sqlText: string; values: unknown[] } {
  const flattenSql = (strings: readonly string[], vals: unknown[]): { sqlText: string; values: unknown[] } => {
    let sqlText = '';
    const flatValues: unknown[] = [];
    for (let i = 0; i < strings.length; i++) {
      sqlText += strings[i];
      if (i < vals.length) {
        const v = vals[i];
        if (v && typeof v === 'object' && 'strings' in v && 'values' in v) {
          const nested = flattenSql(
            (v as { strings: readonly string[] }).strings,
            (v as { values: unknown[] }).values
          );
          sqlText += nested.sqlText;
          flatValues.push(...nested.values);
        } else {
          sqlText += '?';
          flatValues.push(v);
        }
      }
    }
    return { sqlText, values: flatValues };
  };

  if (Array.isArray(stringsOrSql)) {
    return flattenSql(stringsOrSql, rawValues);
  }
  const obj = stringsOrSql as { strings?: readonly string[]; sql?: string; values?: unknown[] };
  if (obj.strings) {
    return flattenSql(obj.strings, obj.values ?? []);
  }
  return { sqlText: obj.sql ?? '', values: obj.values ?? [] };
}

function createTxMock() {
  return {
    $queryRaw: vi.fn(async (stringsOrSql: TemplateStringsArray | { strings?: readonly string[]; sql?: string; values?: unknown[] }, ...rawValues: unknown[]) => {
      const { sqlText, values } = flattenTaggedQuery(stringsOrSql, rawValues);
      if (sqlText.includes('SELECT id, maxEnergySeq FROM Device')) {
        const ids = values.map(String);
        const rows: Array<{ id: string; maxEnergySeq: number }> = [];
        for (const id of ids) {
          const dev = mockDb.devices.get(id);
          if (dev) {
            rows.push({ id: dev.id, maxEnergySeq: dev.maxEnergySeq });
          }
        }
        return rows;
      }
      return [];
    }),
    $executeRaw: vi.fn(async (stringsOrSql: TemplateStringsArray | { strings?: readonly string[]; sql?: string; values?: unknown[] }, ...rawValues: unknown[]) => {
      const { sqlText, values } = flattenTaggedQuery(stringsOrSql, rawValues);
      mockDb.executedSqls.push({ sql: sqlText, values });

      if (sqlText.includes('INSERT OR IGNORE INTO EnergyData')) {
        // Expect 8 columns per row: id, deviceId, sequence, date, kwh, percent, power, period
        for (let i = 0; i + 7 < values.length; i += 8) {
          const [id, deviceId, sequence, date, kwh, percent, power, period] = values.slice(i, i + 8);
          const exists = mockDb.energyData.some(
            (r) => r.deviceId === String(deviceId) && r.sequence === Number(sequence)
          );
          if (!exists) {
            mockDb.energyData.push({
              id: String(id),
              deviceId: String(deviceId),
              sequence: Number(sequence),
              date: String(date),
              kwh: Number(kwh),
              percent: Number(percent),
              power: Number(power),
              period: Number(period),
            });
          }
        }
        return 1;
      }

      if (sqlText.includes('UPDATE Device SET')) {
        const [maxSeq, lastPower, lastPercent, deviceId] = values;
        const dev = mockDb.devices.get(String(deviceId));
        if (dev) {
          dev.maxEnergySeq = Math.max(dev.maxEnergySeq, Number(maxSeq));
          dev.lastPower = Number(lastPower);
          dev.lastPercent = Number(lastPercent);
        }
        return 1;
      }

      if (sqlText.includes('INSERT INTO EnergyHourly')) {
        const [id, deviceId, date, hour, kwh, peakWatts, dataCount] = values;
        const key = `${deviceId}|${date}|${hour}`;
        const existing = mockDb.energyHourly.get(key);
        if (existing) {
          existing.kwh += Number(kwh);
          existing.peakWatts = Math.max(existing.peakWatts, Number(peakWatts));
          existing.dataCount += Number(dataCount);
        } else {
          mockDb.energyHourly.set(key, {
            id: String(id),
            deviceId: String(deviceId),
            date: String(date),
            hour: Number(hour),
            kwh: Number(kwh),
            peakWatts: Number(peakWatts),
            dataCount: Number(dataCount),
          });
        }
        return 1;
      }

      if (sqlText.includes('INSERT INTO EnergyRecord')) {
        const [id, deviceId, date, kwh, peakWatts] = values;
        const key = `${deviceId}|${date}`;
        const existing = mockDb.energyRecord.get(key);
        if (existing) {
          existing.kwh += Number(kwh);
          existing.peakWatts = Math.max(existing.peakWatts, Number(peakWatts));
        } else {
          mockDb.energyRecord.set(key, {
            id: String(id),
            deviceId: String(deviceId),
            date: String(date),
            kwh: Number(kwh),
            peakWatts: Number(peakWatts),
          });
        }
        return 1;
      }

      return 0;
    }),
  };
}

vi.mock('@/lib/prisma', () => {
  const prismaMock = {
    gateway: {
      update: vi.fn(async () => ({})),
      findUnique: vi.fn(async () => null),
    },
    device: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        return mockDb.devices.get(where.id) ?? null;
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    energyData: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    dashboardEvent: {
      createMany: vi.fn(async ({ data }: { data: MockDbState['dashboardEvents'] }) => {
        mockDb.dashboardEventBatches++;
        mockDb.dashboardEvents.push(...data);
        return { count: data.length };
      }),
    },
    $executeRawUnsafe: vi.fn(async () => 0),
    $transaction: vi.fn(async (fn: (tx: ReturnType<typeof createTxMock>) => Promise<unknown>) => {
      if (mockDb.failNextTransaction) {
        mockDb.failNextTransaction = false;
        throw new Error('SQLite transaction failed');
      }
      const tx = createTxMock();
      return fn(tx);
    }),
  };
  return {
    prisma: prismaMock,
    prismaReady: Promise.resolve(),
  };
});

vi.mock('@/lib/gateway/EnergyLogger', () => ({
  logEnergyEvent: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('GatewayService reconnect & energy deduplication', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    createdSockets.length = 0;
    socketBehaviors.length = 0;
    mockDb.devices.clear();
    mockDb.energyData.length = 0;
    mockDb.energyHourly.clear();
    mockDb.energyRecord.clear();
    mockDb.dashboardEvents.length = 0;
    mockDb.dashboardEventBatches = 0;
    mockDb.failNextTransaction = false;
    mockDb.executedSqls.length = 0;
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
  });

  it('schedules only a single reconnect timer on error + close and detaches old sockets', async () => {
    const { GatewayService } = await import('@/lib/gateway/GatewayService');
    const svc = new GatewayService('gw-test');

    // Initial connect succeeds, next 3 reconnect attempts fail with ECONNREFUSED, 4th succeeds
    socketBehaviors.push('success', 'econnrefused', 'econnrefused', 'econnrefused', 'success');

    await svc.connect('172.16.3.250', 8091);
    expect(createdSockets.length).toBe(1);
    expect(svc.isConnected).toBe(true);

    const firstSocket = createdSockets[0];
    // Simulate Node.js emitting both error and close on connection reset
    firstSocket.emit('error', new Error('read ECONNRESET'));
    firstSocket.emit('close');

    // Flush async DB updates in _handleDisconnect (0ms timer tick)
    await vi.advanceTimersByTimeAsync(0);
    expect(svc.status).toBe('reconnecting');
    expect(createdSockets.length).toBe(1);

    // Attempt 1 backoff: 1000ms -> fails with error + close
    await vi.advanceTimersByTimeAsync(999);
    expect(createdSockets.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(createdSockets.length).toBe(2);

    // Attempt 2 backoff: 2000ms -> fails with error + close
    await vi.advanceTimersByTimeAsync(1999);
    expect(createdSockets.length).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(createdSockets.length).toBe(3);

    // Attempt 3 backoff: 4000ms -> fails with error + close
    await vi.advanceTimersByTimeAsync(3999);
    expect(createdSockets.length).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(createdSockets.length).toBe(4);

    // Attempt 4 backoff: 8000ms -> succeeds!
    await vi.advanceTimersByTimeAsync(7999);
    expect(createdSockets.length).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(createdSockets.length).toBe(5);
    expect(svc.isConnected).toBe(true);

    // Ensure no extra timers fire later
    await vi.advanceTimersByTimeAsync(60000);
    expect(createdSockets.length).toBe(5);

    // Spy on SSE broadcast to verify old sockets do not deliver messages
    const receivedEvents: string[] = [];
    svc.subscribeSSE((data) => receivedEvents.push(data));

    const stalePayload = Buffer.from(
      JSON.stringify({ version: 1, uuid: 1, method: 's.event', evt: 'heartbeat' }) + '\r\n'
    );
    firstSocket.emit('data', stalePayload);
    createdSockets[1].emit('data', stalePayload);
    expect(receivedEvents.length).toBe(0);

    // Only the latest active socket delivers messages
    createdSockets[4].emit('data', stalePayload);
    expect(receivedEvents.length).toBe(1);

    await svc.disconnect();
  });

  it('cancels pending reconnect timers when disconnect() is called', async () => {
    const { GatewayService } = await import('@/lib/gateway/GatewayService');
    const svc = new GatewayService('gw-test');

    socketBehaviors.push('success', 'success');
    await svc.connect('172.16.3.250', 8091);
    expect(createdSockets.length).toBe(1);

    createdSockets[0].emit('error', new Error('read ECONNRESET'));
    createdSockets[0].emit('close');
    await vi.advanceTimersByTimeAsync(10);
    expect(svc.status).toBe('reconnecting');

    await svc.disconnect();
    expect(svc.status).toBe('disconnected');

    await vi.advanceTimersByTimeAsync(120000);
    expect(createdSockets.length).toBe(1);
  });

  it('deduplicates 40 concurrent identical energy events and inserts EnergyData with id', async () => {
    const { GatewayService } = await import('@/lib/gateway/GatewayService');
    const svc = new GatewayService('gw-test');

    mockDb.devices.set('DEV001', {
      id: 'DEV001',
      maxEnergySeq: 100,
      lastPower: 0,
      lastPercent: 0,
    });

    socketBehaviors.push('success');
    await svc.connect('172.16.3.250', 8091);

    const activeSocket = createdSockets[0];
    // 2 new sequences: 101 @ 50%, 102 @ 100% with power=12W, period=5min
    // expected kWh: (12*0.5*5/60/1000) + (12*1.0*5/60/1000) = 0.0005 + 0.001 = 0.0015
    const eventPayload = Buffer.from(
      JSON.stringify({
        version: 1,
        uuid: 999,
        method: 's.event',
        evt: 'energy',
        did: 'DEV001',
        power: 12,
        percent: 100,
        period: 5,
        energy: [99, 50, 100, 50, 101, 50, 102, 100],
      }) + '\r\n'
    );

    // Simulate 40 duplicate arrivals in the same tick before batch flushes
    for (let i = 0; i < 40; i++) {
      activeSocket.emit('data', eventPayload);
    }

    // Flush microtasks + 100ms batch timer
    await vi.advanceTimersByTimeAsync(200);

    const record = Array.from(mockDb.energyRecord.values())[0];
    const hourly = Array.from(mockDb.energyHourly.values())[0];
    const dev = mockDb.devices.get('DEV001')!;

    expect(record).toBeDefined();
    expect(record.kwh).toBeCloseTo(0.0015, 8);
    expect(record.peakWatts).toBe(12);

    expect(hourly).toBeDefined();
    expect(hourly.kwh).toBeCloseTo(0.0015, 8);
    expect(hourly.dataCount).toBe(2);

    expect(dev.maxEnergySeq).toBe(102);
    expect(dev.lastPower).toBe(12);
    expect(dev.lastPercent).toBe(100);

    expect(mockDb.energyData.length).toBe(2);
    expect(mockDb.energyData.every((row) => typeof row.id === 'string' && row.id.length > 0)).toBe(true);
    const insertSql = mockDb.executedSqls.find((q) => q.sql.includes('INSERT OR IGNORE INTO EnergyData'));
    expect(insertSql?.sql).toContain('(id, deviceId, sequence, date, kwh, percent, power, period)');

    await svc.disconnect();
  });

  it('rolls back in-memory queued seq on batch failure so subsequent retry succeeds', async () => {
    const { GatewayService } = await import('@/lib/gateway/GatewayService');
    const svc = new GatewayService('gw-test');

    mockDb.devices.set('DEV002', {
      id: 'DEV002',
      maxEnergySeq: 10,
      lastPower: 0,
      lastPercent: 0,
    });

    socketBehaviors.push('success');
    await svc.connect('172.16.3.250', 8091);

    const activeSocket = createdSockets[0];
    const payload = Buffer.from(
      JSON.stringify({
        version: 1,
        uuid: 1001,
        method: 's.event',
        evt: 'energy',
        did: 'DEV002',
        power: 10,
        percent: 100,
        period: 6,
        energy: [11, 100],
      }) + '\r\n'
    );

    mockDb.failNextTransaction = true;
    activeSocket.emit('data', payload);
    await vi.advanceTimersByTimeAsync(200);

    // Transaction failed: DB should still be empty and maxEnergySeq still 10
    expect(mockDb.energyRecord.size).toBe(0);
    expect(mockDb.devices.get('DEV002')!.maxEnergySeq).toBe(10);

    // Gateway retries same sequence 11: must NOT be skipped by stale _lastQueuedEnergySeq
    activeSocket.emit('data', payload);
    await vi.advanceTimersByTimeAsync(200);

    const record = Array.from(mockDb.energyRecord.values())[0];
    expect(record).toBeDefined();
    expect(record.kwh).toBeCloseTo(0.001, 8);
    expect(mockDb.devices.get('DEV002')!.maxEnergySeq).toBe(11);
    expect(mockDb.energyData.length).toBe(1);

    await svc.disconnect();
  });

  it('batches and deduplicates DashboardEvent writes and flushes on disconnect', async () => {
    const { GatewayService } = await import('@/lib/gateway/GatewayService');
    const svc = new GatewayService('gw-test');

    mockDb.devices.set('DEV_A', { id: 'DEV_A', name: '筒灯A', maxEnergySeq: 0, lastPower: 0, lastPercent: 0 });
    mockDb.devices.set('DEV_B', { id: 'DEV_B', name: '筒灯B', maxEnergySeq: 0, lastPower: 0, lastPercent: 0 });

    socketBehaviors.push('success');
    await svc.connect('172.16.3.250', 8091);

    const activeSocket = createdSockets[0];
    const offlineA = Buffer.from(
      JSON.stringify({ version: 1, uuid: 2001, method: 's.event', evt: 'status', did: 'DEV_A', value: [0], extra: 'ignored' }) + '\r\n'
    );
    const offlineB = Buffer.from(
      JSON.stringify({ version: 1, uuid: 2002, method: 's.event', evt: 'status', did: 'DEV_B', value: [0] }) + '\r\n'
    );
    const onoffA = Buffer.from(
      JSON.stringify({ version: 1, uuid: 2003, method: 's.event', evt: 'onoff', did: 'DEV_A', value: [1] }) + '\r\n'
    );

    // Emit duplicate offlineA 3 times + offlineB once in same window
    activeSocket.emit('data', offlineA);
    activeSocket.emit('data', offlineA);
    activeSocket.emit('data', offlineA);
    activeSocket.emit('data', offlineB);

    await vi.advanceTimersByTimeAsync(350);

    // Deduplicated to 2 events (1 DEV_A offline + 1 DEV_B offline) in 1 batch createMany call
    expect(mockDb.dashboardEventBatches).toBe(1);
    expect(mockDb.dashboardEvents.length).toBe(2);
    expect(mockDb.dashboardEvents[0].message).toBe('筒灯A 已离线');
    expect(mockDb.dashboardEvents[1].message).toBe('筒灯B 已离线');
    expect(JSON.parse(mockDb.dashboardEvents[0].metadata)).toEqual({ evt: 'status', value: [0] });

    // Emit another event and disconnect before 300ms timer fires -> disconnect() must flush it
    activeSocket.emit('data', onoffA);
    await vi.advanceTimersByTimeAsync(0);
    await svc.disconnect();

    expect(mockDb.dashboardEventBatches).toBe(2);
    expect(mockDb.dashboardEvents.length).toBe(3);
    expect(mockDb.dashboardEvents[2].type).toBe('device_action');
    expect(mockDb.dashboardEvents[2].message).toBe('筒灯A 已开启');
  });
});
