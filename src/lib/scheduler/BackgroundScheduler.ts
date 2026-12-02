/**
 * 后台调度服务 - 在 Next.js 启动时自动运行
 *
 * 每 60 秒检查一次是否有任务需要执行
 */

import { runSchedulerTick } from './SchedulerCore';
import { multiGatewayService } from '@/lib/gateway/MultiGatewayService';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { getLocalDateOffset } from '@/lib/utils';

let schedulerInterval: NodeJS.Timeout | null = null;
let deviceAliveRefreshInterval: NodeJS.Timeout | null = null;
let eventCleanupInterval: NodeJS.Timeout | null = null;
let hourlyCleanupInterval: NodeJS.Timeout | null = null;
let initialCleanupTimer: NodeJS.Timeout | null = null;

let isRunningEventCleanup = false;
let isRunningHourlyCleanup = false;

const DEVICE_ALIVE_REFRESH_INTERVAL = 5 * 60 * 1000; // 5 minutes
const EVENT_CLEANUP_INTERVAL = 60 * 60 * 1000; // 1 hour
const HOURLY_CLEANUP_INTERVAL = 6 * 60 * 60 * 1000; // 6 hours
const INITIAL_CLEANUP_DELAY_MS = 60 * 1000; // 60 seconds
const EVENT_RETENTION_DAYS = Math.max(1, Number(process.env.EVENT_RETENTION_DAYS) || 7);
const ENERGY_HOURLY_RETENTION_DAYS = Math.max(1, Number(process.env.ENERGY_HOURLY_RETENTION_DAYS) || 90);
const CLEANUP_BATCH_SIZE = 500;
const CLEANUP_MAX_BATCHES_PER_RUN = 100;
const CLEANUP_BATCH_DELAY_MS = 50;

export interface CleanupBatchOptions {
  batchSize?: number;
  maxBatches?: number;
  batchDelayMs?: number;
}

async function deleteInBatches(
  fetchIds: (take: number) => Promise<Array<{ id: string }>>,
  deleteByIds: (ids: string[]) => Promise<{ count: number }>,
  options: CleanupBatchOptions = {}
): Promise<number> {
  const batchSize = options.batchSize ?? CLEANUP_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? CLEANUP_MAX_BATCHES_PER_RUN;
  const batchDelayMs = options.batchDelayMs ?? CLEANUP_BATCH_DELAY_MS;
  let totalDeleted = 0;

  for (let i = 0; i < maxBatches; i++) {
    const rows = await fetchIds(batchSize);
    if (rows.length === 0) break;

    const result = await deleteByIds(rows.map((r) => r.id));
    totalDeleted += result.count;

    if (rows.length < batchSize) break;
    if (batchDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, batchDelayMs));
    }
  }

  return totalDeleted;
}

export async function cleanupOldEvents(options: CleanupBatchOptions = {}): Promise<number> {
  if (isRunningEventCleanup) return 0;
  isRunningEventCleanup = true;
  try {
    const cutoff = new Date(Date.now() - EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const totalDeleted = await deleteInBatches(
      (take) =>
        prisma.dashboardEvent.findMany({
          where: { timestamp: { lt: cutoff } },
          select: { id: true },
          take,
        }),
      (ids) =>
        prisma.dashboardEvent.deleteMany({
          where: { id: { in: ids } },
        }),
      options
    );
    if (totalDeleted > 0) {
      logger.info("Scheduler", `清理过期事件: ${totalDeleted} 条（>${EVENT_RETENTION_DAYS} 天）`);
    }
    return totalDeleted;
  } finally {
    isRunningEventCleanup = false;
  }
}

export async function cleanupOldEnergyHourly(
  options: CleanupBatchOptions & { retentionDays?: number } = {}
): Promise<number> {
  if (isRunningHourlyCleanup) return 0;
  isRunningHourlyCleanup = true;
  try {
    const retentionDays = Math.max(1, options.retentionDays ?? ENERGY_HOURLY_RETENTION_DAYS);
    const cutoffDate = getLocalDateOffset(-retentionDays);
    const totalDeleted = await deleteInBatches(
      (take) =>
        prisma.energyHourly.findMany({
          where: { date: { lt: cutoffDate } },
          select: { id: true },
          take,
        }),
      (ids) =>
        prisma.energyHourly.deleteMany({
          where: { id: { in: ids } },
        }),
      options
    );
    if (totalDeleted > 0) {
      logger.info("Scheduler", `清理过期小时能耗: ${totalDeleted} 条（<${cutoffDate}，保留 ${retentionDays} 天）`);
    }
    return totalDeleted;
  } finally {
    isRunningHourlyCleanup = false;
  }
}

async function refreshDeviceAliveForAllGateways() {
  const gateways = multiGatewayService.getConnectedGateways();
  if (gateways.length === 0) return;

  for (const gw of gateways) {
    try {
      const result = await gw.refreshDeviceAlive();
      logger.debug("Scheduler", `Gateway ${gw.id}: 刷新设备在线状态 refreshed=${result.refreshed}, online=${result.online}, offline=${result.offline}`);
    } catch (err) {
      logger.error("Scheduler", `Gateway ${gw.id} 刷新设备在线状态失败:`, (err as Error).message);
    }
  }
}

export function startScheduler() {
  if (schedulerInterval) {
    logger.warn("Scheduler", "调度器已在运行");
    return;
  }

  logger.info("Scheduler", "启动后台调度服务...");

  // 立即执行一次
  runSchedulerTick().then((result) => {
    logger.info("Scheduler", `初始检查完成: executed=${result.executed}, errors=${result.errors}`);
  }).catch((err) => {
    logger.error("Scheduler", "初始检查失败:", err);
  });

  // 每 60 秒执行一次
  schedulerInterval = setInterval(async () => {
    try {
      const result = await runSchedulerTick();
      if (result.executed > 0 || result.errors > 0) {
        logger.info("Scheduler", `定时检查: executed=${result.executed}, errors=${result.errors}, skipped=${result.skipped}`);
      }
    } catch (err) {
      logger.error("Scheduler", "定时检查失败:", err);
    }
  }, 60_000);

  logger.info("Scheduler", "调度服务已启动，每 60 秒检查一次");

  // 启动设备在线状态定时刷新
  deviceAliveRefreshInterval = setInterval(async () => {
    try {
      await refreshDeviceAliveForAllGateways();
    } catch (err) {
      logger.error("Scheduler", "设备在线状态定时刷新失败:", err);
    }
  }, DEVICE_ALIVE_REFRESH_INTERVAL);

  // 延迟 30 秒执行首次刷新，给网关连接和设备同步留出时间
  setTimeout(() => {
    refreshDeviceAliveForAllGateways().catch((err) => {
      logger.error("Scheduler", "设备在线状态首次刷新失败:", err);
    });
  }, 30_000);

  logger.info("Scheduler", `设备在线状态刷新已启动，每 ${DEVICE_ALIVE_REFRESH_INTERVAL / 1000} 秒执行一次`);

  // 启动旧事件清理（每小时检查一次，分批删除 7 天前的事件）
  eventCleanupInterval = setInterval(async () => {
    try {
      await cleanupOldEvents();
    } catch (err) {
      logger.error("Scheduler", "事件定时清理失败:", err);
    }
  }, EVENT_CLEANUP_INTERVAL);

  // 启动过期小时能耗清理（每 6 小时检查一次，分批删除超出保留天数的小时记录）
  hourlyCleanupInterval = setInterval(async () => {
    try {
      await cleanupOldEnergyHourly();
    } catch (err) {
      logger.error("Scheduler", "小时能耗定时清理失败:", err);
    }
  }, HOURLY_CLEANUP_INTERVAL);

  // 启动后延迟 60 秒执行首次清理，避免与启动同步争夺 SQLite 写锁
  initialCleanupTimer = setTimeout(() => {
    initialCleanupTimer = null;
    cleanupOldEvents()
      .catch((err) => {
        logger.error("Scheduler", "事件初始清理失败:", err);
      })
      .then(() => cleanupOldEnergyHourly())
      .catch((err) => {
        logger.error("Scheduler", "小时能耗初始清理失败:", err);
      });
  }, INITIAL_CLEANUP_DELAY_MS);
  initialCleanupTimer.unref();

  logger.info("Scheduler", `事件清理已启动，每 ${EVENT_CLEANUP_INTERVAL / 60000} 分钟执行一次，保留 ${EVENT_RETENTION_DAYS} 天`);
  logger.info("Scheduler", `小时能耗清理已启动，每 ${HOURLY_CLEANUP_INTERVAL / 3600000} 小时执行一次，保留 ${ENERGY_HOURLY_RETENTION_DAYS} 天`);
}

export function stopScheduler() {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
    logger.info("Scheduler", "调度服务已停止");
  }
  if (deviceAliveRefreshInterval) {
    clearInterval(deviceAliveRefreshInterval);
    deviceAliveRefreshInterval = null;
    logger.info("Scheduler", "设备在线状态刷新已停止");
  }
  if (initialCleanupTimer) {
    clearTimeout(initialCleanupTimer);
    initialCleanupTimer = null;
  }
  if (eventCleanupInterval) {
    clearInterval(eventCleanupInterval);
    eventCleanupInterval = null;
    logger.info("Scheduler", "事件清理已停止");
  }
  if (hourlyCleanupInterval) {
    clearInterval(hourlyCleanupInterval);
    hourlyCleanupInterval = null;
    logger.info("Scheduler", "小时能耗清理已停止");
  }
}
