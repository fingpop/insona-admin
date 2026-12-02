import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getLocalDateOffset } from '@/lib/utils';

const mockEvents: Array<{ id: string; timestamp: Date }> = [];
const mockHourly: Array<{ id: string; date: string }> = [];

vi.mock('@/lib/prisma', () => ({
  prisma: {
    dashboardEvent: {
      findMany: vi.fn(async ({ where, take }: { where: { timestamp: { lt: Date } }; take?: number }) => {
        const filtered = mockEvents.filter((e) => e.timestamp < where.timestamp.lt);
        return (take ? filtered.slice(0, take) : filtered).map((e) => ({ id: e.id }));
      }),
      deleteMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        const idSet = new Set(where.id.in);
        let count = 0;
        for (let i = mockEvents.length - 1; i >= 0; i--) {
          if (idSet.has(mockEvents[i].id)) {
            mockEvents.splice(i, 1);
            count++;
          }
        }
        return { count };
      }),
    },
    energyHourly: {
      findMany: vi.fn(async ({ where, take }: { where: { date: { lt: string } }; take?: number }) => {
        const filtered = mockHourly.filter((h) => h.date < where.date.lt);
        return (take ? filtered.slice(0, take) : filtered).map((h) => ({ id: h.id }));
      }),
      deleteMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        const idSet = new Set(where.id.in);
        let count = 0;
        for (let i = mockHourly.length - 1; i >= 0; i--) {
          if (idSet.has(mockHourly[i].id)) {
            mockHourly.splice(i, 1);
            count++;
          }
        }
        return { count };
      }),
    },
  },
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('@/lib/gateway/MultiGatewayService', () => ({
  multiGatewayService: {
    getConnectedGateways: vi.fn(() => []),
  },
}));

vi.mock('@/lib/scheduler/SchedulerCore', () => ({
  runSchedulerTick: vi.fn(async () => ({ executed: 0, errors: 0, skipped: false })),
}));

describe('BackgroundScheduler batched retention cleanup', () => {
  beforeEach(() => {
    mockEvents.length = 0;
    mockHourly.length = 0;
    vi.clearAllMocks();
  });

  it('cleanupOldEvents deletes expired events in bounded batches and preserves recent ones', async () => {
    const { cleanupOldEvents } = await import('@/lib/scheduler/BackgroundScheduler');
    const { prisma } = await import('@/lib/prisma');

    const oldTs = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const freshTs = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

    for (let i = 0; i < 5; i++) {
      mockEvents.push({ id: `old-${i}`, timestamp: oldTs });
    }
    mockEvents.push({ id: 'fresh-1', timestamp: freshTs });
    mockEvents.push({ id: 'fresh-2', timestamp: freshTs });

    const deleted = await cleanupOldEvents({ batchSize: 2, maxBatches: 10, batchDelayMs: 0 });
    expect(deleted).toBe(5);
    expect(mockEvents.map((e) => e.id)).toEqual(['fresh-1', 'fresh-2']);
    expect(prisma.dashboardEvent.deleteMany).toHaveBeenCalledTimes(3);
  });

  it('cleanupOldEvents respects maxBatches cap per run', async () => {
    const { cleanupOldEvents } = await import('@/lib/scheduler/BackgroundScheduler');

    const oldTs = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 5; i++) {
      mockEvents.push({ id: `old-${i}`, timestamp: oldTs });
    }

    const deleted = await cleanupOldEvents({ batchSize: 2, maxBatches: 2, batchDelayMs: 0 });
    expect(deleted).toBe(4);
    expect(mockEvents.length).toBe(1);
  });

  it('cleanupOldEnergyHourly deletes records older than retentionDays in batches', async () => {
    const { cleanupOldEnergyHourly } = await import('@/lib/scheduler/BackgroundScheduler');
    const { prisma } = await import('@/lib/prisma');

    const oldDate1 = getLocalDateOffset(-120);
    const oldDate2 = getLocalDateOffset(-91);
    const keepDate1 = getLocalDateOffset(-90);
    const keepDate2 = getLocalDateOffset(-1);

    mockHourly.push(
      { id: 'h1', date: oldDate1 },
      { id: 'h2', date: oldDate1 },
      { id: 'h3', date: oldDate2 },
      { id: 'h4', date: keepDate1 },
      { id: 'h5', date: keepDate2 }
    );

    const deleted = await cleanupOldEnergyHourly({
      retentionDays: 90,
      batchSize: 2,
      maxBatches: 10,
      batchDelayMs: 0,
    });

    expect(deleted).toBe(3);
    expect(mockHourly.map((h) => h.id)).toEqual(['h4', 'h5']);
    expect(prisma.energyHourly.deleteMany).toHaveBeenCalledTimes(2);
  });
});
