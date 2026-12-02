import net from "net";
import { Prisma } from "@prisma/client";
import { InSonaRequest, InSonaResponse, isGroupDevice, buildStoredDeviceId, buildStoredRoomId } from "@/lib/types";
import { prisma, prismaReady } from "@/lib/prisma";
import { getLocalDate } from "@/lib/utils";
import { logEnergyEvent } from "./EnergyLogger";
import { logger } from "@/lib/logger";

type SSEConsumer = (data: string) => void;

const gatewayDebugEnabled = process.env.GATEWAY_DEBUG === "true";
const gatewayTraceRawEnabled = process.env.GATEWAY_TRACE_RAW === "true";
const DEVICE_EVENT_DEDUP_WINDOW_MS = 10_000;
const DEVICE_EVENT_BATCH_DELAY_MS = 300;
const DEVICE_EVENT_BATCH_MAX_SIZE = 500;
const DEVICE_EVENT_QUEUE_MAX_SIZE = 5000;

function debug(...args: unknown[]) {
  if (!gatewayDebugEnabled) return;
  logger.debug("Gateway", ...args);
}

function traceRaw(...args: unknown[]) {
  if (!gatewayTraceRawEnabled) return;
  logger.debug("Gateway:Raw", ...args);
}

class GatewayService {
  private gatewayId: string;
  private socket: net.Socket | null = null;
  private ip: string = "";
  private port: number = 8091;
  private _status: "connected" | "disconnected" | "connecting" | "reconnecting" =
    "disconnected";
  private reconnectAttempts: number = 0;
  private maxReconnectAttempts: number = 50;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private buffer: string = "";
  private pendingRequests: Map<
    number,
    { resolve: (value: unknown) => void; reject: (reason?: unknown) => void; timeout: NodeJS.Timeout }
  > = new Map();
  private sseConsumers: Set<SSEConsumer> = new Set();
  // UUID counter capped at 9 digits for inSona gateway compatibility
  private _uuidCounter: number = 0;
  private _isManualDisconnect: boolean = false; // 区分手动断开和意外断开
  private _syncing: boolean = false; // 防止并发同步
  private _connecting: boolean = false; // 防止并发连接
  private _connectPromise: Promise<void> | null = null; // 存储连接中的 Promise，供并发调用等待
  private _syncTimer: NodeJS.Timeout | null = null; // 自动同步定时器
  private _cleanupTimer: NodeJS.Timeout | null = null; // 能耗明细清理定时器
  private _connectSeq: number = 0;
  private _lastQueuedEnergySeq: Map<string, number> = new Map();

  // ── 能耗写入队列：将并发事件合并为单个批量事务 ──────────────────────────
  // SQLite 写锁是数据库级别的，300 个并发事务 = 300 个连接抢一把锁
  // 队列将所有待写事件合并为 1 个事务，消除锁竞争
  private _pendingEnergyWrites: Array<{
    deviceId: string;
    dataPoints: Array<{ sequence: number; percent: number; kwh: number }>;
    power: number;
    period: number;
    totalKwh: number;
    maxPower: number;
    lastPower: number;
    lastPercent: number;
    maxSeqInBatch: number;
    today: string;
    currentHour: number;
  }> = [];
  private _processingEnergyBatch: boolean = false;
  private _energyBatchTimer: NodeJS.Timeout | null = null;

  private _pendingDeviceEvents: Array<{
    type: string;
    deviceId: string;
    message: string;
    status: string;
    metadata: string;
    timestamp: Date;
  }> = [];
  private _processingDeviceEvents: boolean = false;
  private _deviceEventBatchTimer: NodeJS.Timeout | null = null;
  private _lastDeviceEventKey: Map<string, { key: string; at: number }> = new Map();

  constructor(gatewayId: string = "default") {
    this.gatewayId = gatewayId;
  }

  get id() { return this.gatewayId; }
  get connectionIp() { return this.ip; }
  get connectionPort() { return this.port; }

  private _nextUuid(): number {
    this._uuidCounter = (this._uuidCounter + 1) % 1_000_000_000;
    return this._uuidCounter;
  }

  get status() {
    return this._status;
  }

  get isConnected() {
    return this._status === "connected";
  }

  private async _updateGatewayStatus(status: "connected" | "disconnected" | "reconnecting" | "error") {
    try {
      await prisma.gateway.update({
        where: { id: this.gatewayId },
        data: {
          status,
          lastSeen: new Date(),
        },
      });
      debug(`Gateway status updated to ${status} in database`);
    } catch (err) {
      debug(`Failed to update gateway status to ${status} in database:`, err);
    }
  }

  // ─── Connection ────────────────────────────────────────────────────────────

  private _destroyCurrentSocket(): void {
    if (this.socket) {
      const oldSocket = this.socket;
      this.socket = null;
      oldSocket.removeAllListeners();
      try { oldSocket.destroy(); } catch { /* ignore */ }
    }
    this.buffer = "";
  }

  connect(ip: string, port: number = 8091): Promise<void> {
    // 防止并发连接导致 socket 竞态
    if (this._connecting) {
      debug("Connect already in progress, skipping");
      debug("Connect already in progress, waiting...");
      return this._connectPromise || Promise.reject(new Error("Connection lost"));
    }
    this._connecting = true;
    const connectSeq = ++this._connectSeq;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._clearTimers();
    this._destroyCurrentSocket();

    this.ip = ip;
    this.port = port;
    this._status = "connecting";
    this._isManualDisconnect = false; // 重置手动断开标志（用户主动连接）
    this.reconnectAttempts = 0;
    debug(`Connecting to ${ip}:${port}...`);
    logger.info("Gateway", `正在连接网关 ${ip}:${port}`);
    this._connectPromise = this._doConnect(connectSeq).finally(() => {
      if (this._connectSeq === connectSeq) {
        this._connecting = false;
        this._connectPromise = null;
      }
    });
    return this._connectPromise;
  }

  async disconnect() {
    debug("Disconnecting...");
    logger.info("Gateway", `断开网关 ${this.ip}:${this.port}`);
    this._isManualDisconnect = true; // 标记为手动断开
    this._connectSeq++;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._clearTimers();
    // 断开前刷出待写入的能耗数据（避免丢失）
    if (this._energyBatchTimer) {
      clearTimeout(this._energyBatchTimer);
      this._energyBatchTimer = null;
    }
    if (this._pendingEnergyWrites.length > 0) {
      try {
        await this._processEnergyBatch();
        debug(`[ENERGY] Flushed ${this._pendingEnergyWrites.length} pending writes on disconnect`);
      } catch (err) {
        logger.error("Gateway", `断连时能耗刷写失败: ${err instanceof Error ? err.message : err}`);
      }
    }
    this._lastQueuedEnergySeq.clear();
    if (this._deviceEventBatchTimer) {
      clearTimeout(this._deviceEventBatchTimer);
      this._deviceEventBatchTimer = null;
    }
    if (this._pendingDeviceEvents.length > 0) {
      try {
        while (this._pendingDeviceEvents.length > 0 && !this._processingDeviceEvents) {
          await this._processDeviceEventBatch();
        }
      } catch (err) {
        logger.error("Gateway", `断连时设备事件刷写失败: ${err instanceof Error ? err.message : err}`);
      }
    }
    this._lastDeviceEventKey.clear();
    this._destroyCurrentSocket();
    this._status = "disconnected";
    this._connecting = false;
    this._connectPromise = null;

    await this._updateGatewayStatus("disconnected");

    this.pendingRequests.forEach(({ reject, timeout }) => {
      clearTimeout(timeout);
      reject(new Error("disconnected"));
    });
    this.pendingRequests.clear();
  }

  private _doConnect(connectSeq: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this._destroyCurrentSocket();

      const socket = new net.Socket();
      this.socket = socket;

      let settled = false;
      let disconnectHandled = false;
      let connectTimeout: NodeJS.Timeout | null = null;

      const clearConnectTimeout = () => {
        if (connectTimeout) {
          clearTimeout(connectTimeout);
          connectTimeout = null;
        }
      };

      const triggerDisconnect = (err?: Error) => {
        if (disconnectHandled || this._connectSeq !== connectSeq) return;
        disconnectHandled = true;
        clearConnectTimeout();
        if (this.socket === socket) {
          socket.removeAllListeners();
          this.socket = null;
          try { socket.destroy(); } catch { /* ignore */ }
          this.buffer = "";
        }
        void this._handleDisconnect(connectSeq, err);
      };

      socket.connect(this.port, this.ip, async () => {
        if (this._connectSeq !== connectSeq || this.socket !== socket) {
          socket.removeAllListeners();
          try { socket.destroy(); } catch { /* ignore */ }
          return;
        }
        clearConnectTimeout();
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this._status = "connected";
        this.reconnectAttempts = 0;
        debug(`Connected to ${this.ip}:${this.port}`);
        logger.info("Gateway", `已连接网关 ${this.ip}:${this.port}`);
        this._broadcast({ type: "connected" });
        this._startHeartbeatMonitor(connectSeq);
        this._startCleanupTimer();

        try {
          await prisma.gateway.update({
            where: { id: this.gatewayId },
            data: {
              ip: this.ip,
              port: this.port,
              status: "connected",
              lastSeen: new Date(),
            },
          });
          debug("Gateway status updated to connected in database");
        } catch (err) {
          debug("Failed to update gateway status in database:", err);
        }

        // 连接成功后延迟同步设备数据，给前端时间建立 SSE 连接
        // 清除之前的同步定时器，防止重复连接导致并发同步
        if (this._syncTimer) {
          clearTimeout(this._syncTimer);
        }
        this._syncTimer = setTimeout(() => {
          this._syncTimer = null;
          if (this._connectSeq !== connectSeq || this._status !== "connected") {
            return;
          }
          if (this._syncing) {
            debug("Auto-sync skipped: sync already in progress");
            return;
          }
          // syncDevices 内部已广播 sync_complete / sync_failed 事件
          this.syncDevices()
            .then((count) => {
              debug(`Auto-sync completed after connection: ${count} devices`);
              logger.info("Gateway", `设备同步完成: ${count} 个设备`);
            })
            .catch((err) => {
              debug("Auto-sync failed after connection:", err.message);
              logger.error("Gateway", `设备同步失败: ${err.message}`);
            });
        }, 1000); // 延迟1秒，确保前端 SSE 已连接

        if (!settled) {
          settled = true;
          resolve();
        }
      });

      socket.on("data", (chunk: Buffer) => {
        if (this._connectSeq !== connectSeq || this.socket !== socket) return;
        const hex = chunk.toString("hex");
        const utf8 = chunk.toString("utf8");
        traceRaw(`[RECV] hex=${hex} str=${JSON.stringify(utf8)}`);
        // 防止 buffer 无限增长导致 OOM（上限 1MB）
        if (this.buffer.length > 1_048_576) {
          debug(`Buffer overflow (${this.buffer.length} bytes), resetting`);
          this.buffer = "";
        }
        this.buffer += utf8;
        this._drainBuffer();
      });

      socket.on("close", () => {
        if (this._connectSeq !== connectSeq || this.socket !== socket) return;
        debug("Socket closed");
        if (!settled) {
          settled = true;
          reject(new Error("连接已关闭"));
        }
        triggerDisconnect();
      });

      socket.on("error", (err) => {
        if (this._connectSeq !== connectSeq || this.socket !== socket) return;
        const wasConnecting = this._status === "connecting";
        debug(`Socket error: ${err.message}`);
        logger.error("Gateway", `Socket 错误: ${err.message}`);
        if (wasConnecting && !settled) {
          settled = true;
          reject(new Error(`连接失败: ${err.message}`));
        }
        triggerDisconnect(err);
      });

      // Timeout for initial connection
      connectTimeout = setTimeout(() => {
        if (this._connectSeq !== connectSeq || this.socket !== socket) return;
        if (this._status === "connecting") {
          debug("Connection timeout");
          logger.error("Gateway", `连接超时 ${this.ip}:${this.port}`);
          if (!settled) {
            settled = true;
            reject(new Error("连接超时，请检查 IP 地址和网络"));
          }
          triggerDisconnect(new Error("连接超时"));
        }
      }, 10000);
    });
  }

  private async _handleDisconnect(connectSeq: number, err?: Error) {
    if (this._connectSeq !== connectSeq) return;
    this._clearTimers();
    this._status = "disconnected";
    this._broadcast({ type: "disconnected", error: err?.message });

    // 将所有设备标记为离线
    try {
      await prisma.device.updateMany({
        where: { gatewayId: this.gatewayId },
        data: { alive: 0 },
      });
      debug("All devices marked as offline");
    } catch (dbErr) {
      debug("Failed to mark devices offline:", dbErr);
    }

    if (this._connectSeq !== connectSeq) return;

    // 只有非手动断开才自动重连
    if (!this._isManualDisconnect) {
      await this._updateGatewayStatus("reconnecting");
      if (this._connectSeq !== connectSeq || this._isManualDisconnect) return;
      debug("Unexpected disconnect, will attempt to reconnect");
      logger.warn("Gateway", `网关意外断开，准备重连${err ? `: ${err.message}` : ""}`);
      this._scheduleReconnect(connectSeq);
    } else {
      await this._updateGatewayStatus("disconnected");
      debug("Manual disconnect, skipping auto-reconnect");
      this._isManualDisconnect = false; // 重置标志
    }
  }

  private _scheduleReconnect(connectSeq: number) {
    if (this._connectSeq !== connectSeq || this._isManualDisconnect || this._status === "connected") {
      return;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this._updateGatewayStatus("error").catch(() => {});
      debug("Max reconnect attempts reached, giving up");
      return;
    }
    this._status = "reconnecting";
    // 前10次：指数退避快速重连（1s → ~60s）
    // 10次之后：每5分钟重试一次，持续尝试恢复
    const delay = this.reconnectAttempts < 10
      ? Math.min(1000 * Math.pow(2, this.reconnectAttempts), 60000)
      : 300_000; // 5分钟
    this.reconnectAttempts++;
    debug(`Scheduling reconnect in ${delay}ms (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this._connectSeq !== connectSeq || this._isManualDisconnect || this._status === "connected") {
        return;
      }
      const nextSeq = ++this._connectSeq;
      this._status = "connecting";
      this._connecting = true;
      this._connectPromise = this._doConnect(nextSeq)
        .then(() => {
          debug("Reconnected successfully");
          // queryDevices() 已在 _doConnect 中自动调用，无需重复
        })
        .catch(() => {})
        .finally(() => {
          if (this._connectSeq === nextSeq) {
            this._connecting = false;
            this._connectPromise = null;
          }
        });
    }, delay);
  }

  private _clearTimers() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this._syncTimer) {
      clearTimeout(this._syncTimer);
      this._syncTimer = null;
    }
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    this.pendingRequests.forEach(({ timeout }) => clearTimeout(timeout));
    this.pendingRequests.clear();
  }

  private _startHeartbeatMonitor(connectSeq: number) {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatTimer = setInterval(() => {
      if (this._connectSeq !== connectSeq) return;
      if (this.socket?.destroyed) {
        debug("Heartbeat detected dead socket");
        this._destroyCurrentSocket();
        void this._handleDisconnect(connectSeq);
      }
    }, 120_000);
  }

  /**
   * 启动后台能耗明细清理任务（每 5 分钟清理 1 小时前的旧数据）
   * 避免在每次 energy 事件中执行 deleteMany 造成写入竞争
   */
  private _startCleanupTimer() {
    if (this._cleanupTimer) return;
    this._cleanupTimer = setInterval(async () => {
      try {
        const cutoff = new Date(Date.now() - 3600000);
        const result = await prisma.energyData.deleteMany({
          where: { timestamp: { lt: cutoff } },
        });
        if (result.count > 0) {
          debug(`[CLEANUP] Removed ${result.count} old energy data points`);
        }
      } catch (err) {
        debug("[CLEANUP] Failed:", err);
      }
    }, 5 * 60 * 1000); // 5 分钟
    this._cleanupTimer.unref(); // 不阻止进程正常退出
  }

  // ─── Message parsing ────────────────────────────────────────────────────────

  private _drainBuffer() {
    traceRaw(`Buffer now: ${JSON.stringify(this.buffer)}`);
    while (this.buffer.includes("\r\n")) {
      const idx = this.buffer.indexOf("\r\n");
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      if (!line.trim()) continue;
      traceRaw(`[MSG] raw=${JSON.stringify(line)}`);
      try {
        const msg = JSON.parse(line);
        traceRaw(`[MSG] parsed=${JSON.stringify(msg)}`);
        this._handleMessage(msg);
      } catch {
        debug(`[MSG] Failed to parse JSON`);
      }
    }
  }

  private _handleMessage(msg: Record<string, unknown>) {
    const method = msg.method as string;
    const uuid = msg.uuid as number;

    debug(`[HANDLE] method=${method} uuid=${uuid}`);

    if (method === "s.query" || method === "s.control") {
      const pending = this.pendingRequests.get(uuid);
      if (pending) {
        debug(`[MATCH] Found pending request for uuid=${uuid}, response=${JSON.stringify(msg)}`);
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(uuid);
        pending.resolve(msg);
      } else {
        debug(`[WARN] No pending request for uuid=${uuid} — fire-and-forget response`);
      }
      this._broadcast({ type: method, payload: msg });
    } else if (method === "s.event") {
      debug(`[EVENT] ${msg.evt}`);
      this._broadcast({ type: "s.event", payload: msg });

      // 处理能耗上报事件
      if (msg.evt === "energy") {
        this._handleEnergyEvent(msg).catch((err) => {
          debug("[ENERGY] Failed to save:", err);
        });
      }
      // 处理面板按键事件
      else if (msg.evt === "switch.key") {
        this._handleSwitchKeyEvent(msg).catch((err) => {
          debug("[SWITCH.KEY] Failed to process:", err);
        });
      }
      // 处理设备状态变化事件（创建 DashboardEvent）
      else if (msg.evt === "onoff" || msg.evt === "status") {
        this._handleDeviceEvent(msg).catch((err) => {
          debug("[DEVICE EVENT] Failed to save:", err);
        });
      }
    } else {
      debug(`[WARN] Unknown message type: ${method}`);
    }
  }

  // ─── Request/Response ───────────────────────────────────────────────────────

  sendRequest(req: InSonaRequest, timeoutMs: number = 15000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.socket || this._status !== "connected") {
        reject(new Error("Not connected to gateway"));
        return;
      }
      const payload = JSON.stringify(req) + "\r\n";
      debug(`[SEND] method=${req.method} uuid=${req.uuid} payload=${payload.trim()}`);
      this.socket.write(payload, (err) => {
        if (err) {
          debug(`[SEND] Error: ${err.message}`);
          reject(err);
          return;
        }
        debug(`[SEND] Written ${payload.length} bytes, waiting for response uuid=${req.uuid}`);
        const timer = setTimeout(() => {
          const exists = this.pendingRequests.delete(req.uuid);
          debug(`[TIMEOUT] uuid=${req.uuid} still pending=${exists}`);
          reject(new Error(`请求超时: ${req.method}，网关 ${this.ip}:${this.port} 未响应`));
        }, timeoutMs);
        this.pendingRequests.set(req.uuid, { resolve, reject, timeout: timer });
      });
    });
  }

  // ─── Public API ────────────────────────────────────────────────────────────

  async queryDevices(): Promise<InSonaResponse> {
    const uuid = this._nextUuid();
    debug(`[QUERY] Sending c.query with uuid=${uuid}`);
    // Match exact field order expected by inSona gateway
    const req: InSonaRequest = { version: 1, uuid, method: "c.query", type: "all" };
    return (await this.sendRequest(req, 15000)) as InSonaResponse;
  }

  async syncDevices(): Promise<number> {
    // 防止并发同步（同一网关的多个 syncDevices 调用）
    if (this._syncing) {
      debug("[SYNC] Already syncing, skipping duplicate call");
      return -1;
    }
    this._syncing = true;

    try {
      const count = await this._syncDevicesInternal();
      this._broadcast({ type: "sync_complete", deviceCount: count });
      return count;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      this._broadcast({ type: "sync_failed", message });
      return -1;
    } finally {
      this._syncing = false;
    }
  }

  private async _syncDevicesInternal(): Promise<number> {
    debug("[SYNC] Starting device synchronization...");

    // 校验网关是否存在
    let validGatewayId: string | undefined = undefined;
    try {
      const gw = await prisma.gateway.findUnique({ where: { id: this.gatewayId } });
      if (gw) {
        validGatewayId = this.gatewayId;
      } else {
        debug(`[SYNC] Gateway ${this.gatewayId} not found in DB, devices will sync without gatewayId`);
      }
    } catch {
      debug(`[SYNC] Failed to check gateway ${this.gatewayId}, devices will sync without gatewayId`);
    }

    // 查询设备列表
    const result = await this.queryDevices();

    // 保存设备数据到数据库
    if (result && typeof result === "object" && "devices" in result) {
      const gatewayDevices = (result as unknown as { devices: Array<Record<string, unknown>> }).devices;

      // 先同步房间数据（用 gatewayId:roomId 隔离不同网关的房间）
      if ("rooms" in result && Array.isArray(result.rooms)) {
        const gatewayRooms = (result as unknown as { rooms: Array<{ roomId: number; name: string }> }).rooms;
        for (const room of gatewayRooms) {
          try {
            const storedRoomId = buildStoredRoomId(this.gatewayId, room.roomId);
            await prisma.room.upsert({
              where: { id: storedRoomId },
              update: { name: room.name },
              create: {
                id: storedRoomId,
                name: room.name,
                type: this.inferRoomType(room.name),
              },
            });
          } catch (err) {
            debug(`[SYNC] Failed to save room ${room.roomId}:`, err);
          }
        }
      }

      let saveSuccess = 0;
      let saveFail = 0;

      for (const dev of gatewayDevices) {
        const did = String(dev.did);
        const pid = Number(dev.pid ?? 0);
        const ver = String(dev.ver ?? "");
        const type = Number(dev.type);
        const name = String(dev.name || `设备${did.slice(-6)}`);
        const devMeshId = dev.meshid ? String(dev.meshid) : undefined;
        const func = Number(dev.func || 0);
        const alive = Number(dev.alive ?? 1);
        const value = dev.value !== undefined ? JSON.stringify(dev.value) : "[]";
        const funcs = dev.funcs ? JSON.stringify(dev.funcs) : "[]";
        const groups = dev.groups ? JSON.stringify(dev.groups) : "[]";

        // 从 groups 或网关 roomId 提取房间 ID（用 gatewayId:roomId 隔离）
        let roomId: string | undefined = undefined;

        // 优先从 groups 提取
        if (dev.groups && Array.isArray(dev.groups) && dev.groups.length >= 2) {
          // groups 格式：[0, room_id]
          const groupId = dev.groups[1];
          if (groupId && groupId !== 0) {
            roomId = buildStoredRoomId(this.gatewayId, groupId);
          }
        }

        // 如果 groups 为空或无效，使用网关返回的 roomId
        if (!roomId && dev.roomId != null) {
          roomId = buildStoredRoomId(this.gatewayId, dev.roomId as string | number);
        }

        // 校验 roomId 是否存在，避免外键约束错误
        if (roomId) {
          const roomExists = await prisma.room.findUnique({ where: { id: roomId } });
          if (!roomExists) {
            debug(`[SYNC] Room ${roomId} not found for device ${did}, skipping roomId`);
            roomId = undefined;
          }
        }

        // 组设备使用复合 ID（meshId:did），确保同 DID 在不同 mesh 下各自独立存储
        const storedId = isGroupDevice(did) ? buildStoredDeviceId(devMeshId, did) : did;
        const originalDidValue = isGroupDevice(did) ? did : undefined;

        try {
          // 组设备：检查是否存在同网关的旧格式纯 ID 记录（meshId 为空），有则迁移到复合 ID
          // 注意：必须限定 gatewayId，防止将其他网关的同名设备误迁移
          if (isGroupDevice(did)) {
            const existingPlain = validGatewayId
              ? await prisma.device.findFirst({
                  where: { id: did, meshId: null, gatewayId: validGatewayId },
                })
              : null;
            if (existingPlain && existingPlain.id !== storedId) {
              // 检查目标复合 ID 是否已存在（防止迁移冲突，如同设备已由其他同步创建）
              const existingComposite = await prisma.device.findUnique({ where: { id: storedId } });
              if (existingComposite) {
                // 目标复合 ID 已存在，直接更新它并删除旧记录
                await prisma.device.delete({ where: { id: existingPlain.id } });
                await prisma.device.update({
                  where: { id: storedId },
                  data: {
                    pid, ver, type, meshId: devMeshId, func, alive,
                    value, funcs, groups, gatewayName: name,
                    originalDid: originalDidValue,
                    ...(roomId ? { roomId } : {}),
                  },
                });
              } else {
                // 不存在冲突，更新旧记录的 ID 为复合格式
                await prisma.device.update({
                  where: { id: existingPlain.id },
                  data: {
                    id: storedId,
                    pid, ver, type, meshId: devMeshId, func, alive,
                    value, funcs, groups, gatewayName: name,
                    originalDid: originalDidValue,
                  },
                });
              }
              saveSuccess++;
            } else {
              // 不存在旧记录，直接 upsert 复合 ID
              await prisma.device.upsert({
                where: { id: storedId },
                update: {
                  pid, ver, type, meshId: devMeshId, func, alive,
                  value, funcs, groups, gatewayName: name,
                  originalDid: originalDidValue,
                },
                create: {
                  id: storedId, pid, ver, type, name, meshId: devMeshId,
                  func, alive, value, funcs, groups, gatewayName: name,
                  ratedPower: 10.0, roomId,
                  originalDid: originalDidValue,
                  ...(validGatewayId ? { gatewayId: validGatewayId } : {}),
                },
              });
              saveSuccess++;
            }
          } else {
            // 普通设备：保持 upsert 逻辑
            await prisma.device.upsert({
              where: { id: did },
              update: {
                pid, ver, type, meshId: devMeshId, func, alive,
                value, funcs, groups, gatewayName: name,
              },
              create: {
                id: did, pid, ver, type, name, meshId: devMeshId,
                func, alive, value, funcs, groups, gatewayName: name,
                ratedPower: 10.0, roomId,
                ...(validGatewayId ? { gatewayId: validGatewayId } : {}),
              },
            });
            saveSuccess++;
          }
        } catch (err) {
          saveFail++;
          debug(`[SYNC] Failed to save device ${did} (storedId=${storedId}, type=${type}, roomId=${roomId}):`, err instanceof Error ? err.message : String(err));
        }
      }

      debug(`[SYNC] Results: ${saveSuccess} saved, ${saveFail} failed out of ${gatewayDevices.length} total`);
      return saveSuccess;
    } else {
      debug("[SYNC] No devices in response");
      return 0;
    }
  }

  /**
   * 轻量刷新设备在线状态，不执行完整同步
   * 仅查询网关设备列表并批量更新 alive 字段
   */
  async refreshDeviceAlive(): Promise<{ refreshed: number; online: number; offline: number }> {
    debug("[ALIVE] Starting device alive refresh...");

    try {
      const result = await this.queryDevices();

      if (!result || typeof result !== "object" || !("devices" in result)) {
        debug("[ALIVE] No devices in response");
        return { refreshed: 0, online: 0, offline: 0 };
      }

      const gatewayDevices = (result as unknown as { devices: Array<Record<string, unknown>> }).devices;

      // 收集 alive 状态，用事务批量更新
      const updates: Array<{ did: string; alive: number }> = [];
      for (const dev of gatewayDevices) {
        const did = String(dev.did);
        const alive = Number(dev.alive ?? 1);
        const type = Number(dev.type);

        // 组设备使用复合 ID
        const meshId = dev.meshid ? String(dev.meshid) : undefined;
        const storedId = isGroupDevice(did) ? buildStoredDeviceId(meshId, did) : did;

        updates.push({ did: storedId, alive });
      }

      let online = 0;
      let offline = 0;

      await prisma.$transaction(
        updates.map((u) =>
          prisma.device.updateMany({
            where: { id: u.did },
            data: { alive: u.alive },
          })
        )
      );

      for (const u of updates) {
        if (u.alive === 1) online++;
        else offline++;
      }

      debug(`[ALIVE] Refreshed ${updates.length} devices: ${online} online, ${offline} offline`);
      return { refreshed: updates.length, online, offline };
    } catch (err) {
      debug("[ALIVE] Failed to refresh device alive:", err);
      throw err;
    }
  }

  async controlDevice(
    did: string,
    action: string,
    value: number[],
    meshid: string,
    transition: number = 0,
    timeoutMs: number = 15000
  ): Promise<unknown> {
    const uuid = this._nextUuid();
    const req: InSonaRequest = {
      version: 1,
      uuid,
      method: "c.control",
      did,
      meshid,
      action,
      value,
      transition,
    };
    debug(`[CONTROL] did=${did} meshid=${meshid} action=${action} value=${JSON.stringify(value)} transition=${transition} uuid=${uuid}`);
    return this.sendRequest(req, timeoutMs);
  }

  // Fire-and-forget: send control command without waiting for gateway response
  fireControl(did: string, action: string, value: number[], meshid: string, transition: number = 0): void {
    if (!this.socket || this._status !== "connected") return;
    const uuid = this._nextUuid();
    const req: InSonaRequest = {
      version: 1,
      uuid,
      method: "c.control",
      did,
      meshid,
      action,
      value,
      transition,
    };
    const payload = JSON.stringify(req) + "\r\n";
    debug(`[FIRE] did=${did} meshid=${meshid} action=${action} value=${JSON.stringify(value)} transition=${transition}`);
    this.socket.write(payload);
  }

  async queryScenes(): Promise<{ scenes: { sceneId: number; name: string }[] }> {
    const uuid = this._nextUuid();
    const req: InSonaRequest = { version: 1, uuid, method: "c.query.scene" };
    return (await this.sendRequest(req, 10000)) as { scenes: { sceneId: number; name: string }[] };
  }

  async activateScene(sceneId: number, meshid: string): Promise<unknown> {
    const uuid = this._nextUuid();
    const req: InSonaRequest = {
      version: 1,
      uuid,
      method: "c.control",
      meshid,
      action: "scene",
      value: [sceneId],
    };
    debug(`[SCENE] meshid=${meshid} sceneId=${sceneId} uuid=${uuid}`);
    return this.sendRequest(req);
  }

  // ─── SSE subscription ──────────────────────────────────────────────────────

  subscribeSSE(onData: SSEConsumer): () => void {
    this.sseConsumers.add(onData);
    return () => this.sseConsumers.delete(onData);
  }

  private _broadcast(data: unknown) {
    const payload = `data: ${JSON.stringify(data)}\n\n`;
    for (const consumer of Array.from(this.sseConsumers)) {
      try {
        consumer(payload);
      } catch {
        this.sseConsumers.delete(consumer);
      }
    }
  }

  // ─── Switch key event handling ─────────────────────────────────────────────

  private async _handleSwitchKeyEvent(msg: Record<string, unknown>) {
    const { did, func, value } = msg;

    if (!did) {
      debug("[SWITCH.KEY] Missing device ID");
      return;
    }

    // 解析按键值
    if (!Array.isArray(value) || value.length < 2) {
      debug("[SWITCH.KEY] Invalid value format:", value);
      return;
    }

    const buttonIndex = value[0] as number;
    const buttonState = value[1] as number;

    // 只在按下时触发（value[1] === 1），抬起不触发
    if (buttonState !== 1) {
      debug(`[SWITCH.KEY] Ignoring release event for button ${buttonIndex}`);
      return;
    }

    // 查找绑定关系
    const binding = await prisma.panelSceneBinding.findUnique({
      where: {
        panelDid_buttonIndex: {
          panelDid: did as string,
          buttonIndex,
        },
      },
      include: { scene: true },
    });

    if (!binding) {
      debug(`[SWITCH.KEY] No binding found for panel ${did} button ${buttonIndex}`);
      return;
    }

    // 获取场景的 meshId
    const meshId = binding.scene.meshId;
    if (!meshId) {
      debug(`[SWITCH.KEY] Scene ${binding.scene.name} has no meshId`);
      return;
    }

    // 获取场景的网关场景 ID（scene.sceneId，Int 类型）
    if (binding.scene.sceneId === null || binding.scene.sceneId === undefined) {
      debug(`[SWITCH.KEY] Scene ${binding.scene.name} has no gateway sceneId`);
      return;
    }

    try {
      // 激活场景
      await this.activateScene(binding.scene.sceneId, meshId);

      // 记录触发日志到 DashboardEvent
      await prisma.dashboardEvent.create({
        data: {
          type: "panel_button_trigger",
          deviceId: did as string,
          message: `面板 ${(did as string).slice(-6)} 按键${buttonIndex + 1} 触发场景「${binding.scene.name}」`,
          status: "unread",
          metadata: JSON.stringify({
            panelDid: did,
            buttonIndex,
            buttonState,
            func,
            sceneName: binding.scene.name,
            sceneId: binding.scene.sceneId,
            meshId,
          }),
        },
      });

      debug(`[SWITCH.KEY] Activated scene "${binding.scene.name}" from panel ${did} button ${buttonIndex}`);
    } catch (err) {
      debug(`[SWITCH.KEY] Failed to activate scene:`, err);
    }
  }

  // ─── Device event handling ─────────────────────────────────────────────────

  private async _handleDeviceEvent(msg: Record<string, unknown>) {
    const { did, evt, value, meshid } = msg;

    if (!did) {
      debug("[DEVICE EVENT] Missing device ID");
      return;
    }

    await prismaReady;

    // 查询设备信息（组设备在数据库中存储为 meshId:did 复合 ID）
    let deviceId = did as string;
    let device = await prisma.device.findUnique({ where: { id: deviceId } });
    if (!device && isGroupDevice(deviceId) && meshid) {
      deviceId = buildStoredDeviceId(String(meshid), deviceId);
      device = await prisma.device.findUnique({ where: { id: deviceId } });
    }
    if (!device) {
      debug("[DEVICE EVENT] Device not found in database:", did, "meshid:", meshid);
      return;
    }

    // 根据事件类型创建不同的事件记录
    let eventType: string;
    let eventMessage: string;

    if (evt === "onoff") {
      const isOn = Array.isArray(value) && value[0] === 1;
      eventType = "device_action";
      eventMessage = `${device.name} ${isOn ? "已开启" : "已关闭"}`;
    } else if (evt === "status") {
      const isOnline = Array.isArray(value) && value[0] === 1;
      eventType = isOnline ? "online" : "offline";
      eventMessage = `${device.name} ${isOnline ? "已上线" : "已离线"}`;
    } else {
      eventType = "device_event";
      eventMessage = `${device.name}: ${JSON.stringify(msg)}`;
    }

    const nowMs = Date.now();
    const dedupKey = `${eventType}:${eventMessage}`;
    const prev = this._lastDeviceEventKey.get(deviceId);
    if (prev && prev.key === dedupKey && nowMs - prev.at < DEVICE_EVENT_DEDUP_WINDOW_MS) {
      debug(`[DEVICE EVENT] Deduplicated ${deviceId}: ${dedupKey}`);
      return;
    }
    if (this._lastDeviceEventKey.size > DEVICE_EVENT_QUEUE_MAX_SIZE) {
      this._lastDeviceEventKey.clear();
    }
    this._lastDeviceEventKey.set(deviceId, { key: dedupKey, at: nowMs });

    const compactMetadata = JSON.stringify({
      evt,
      value,
      ...(meshid ? { meshid } : {}),
    });

    this._pendingDeviceEvents.push({
      type: eventType,
      deviceId,
      message: eventMessage,
      status: "unread",
      metadata: compactMetadata,
      timestamp: new Date(nowMs),
    });

    if (this._pendingDeviceEvents.length > DEVICE_EVENT_QUEUE_MAX_SIZE) {
      const overflow = this._pendingDeviceEvents.length - DEVICE_EVENT_QUEUE_MAX_SIZE;
      this._pendingDeviceEvents.splice(0, overflow);
    }

    this._scheduleDeviceEventBatch();
  }

  private _scheduleDeviceEventBatch() {
    if (this._deviceEventBatchTimer) return;
    this._deviceEventBatchTimer = setTimeout(() => {
      this._deviceEventBatchTimer = null;
      void this._processDeviceEventBatch();
    }, DEVICE_EVENT_BATCH_DELAY_MS);
    this._deviceEventBatchTimer.unref();
  }

  private async _processDeviceEventBatch() {
    if (this._processingDeviceEvents) return;
    if (this._pendingDeviceEvents.length === 0) return;

    this._processingDeviceEvents = true;
    try {
      const batch = this._pendingDeviceEvents.splice(0, DEVICE_EVENT_BATCH_MAX_SIZE);
      await prisma.dashboardEvent.createMany({ data: batch });
      debug(`[DEVICE EVENT] Batch saved: ${batch.length} events`);
    } catch (err) {
      debug("[DEVICE EVENT] Failed to save batch:", err);
    } finally {
      this._processingDeviceEvents = false;
      if (this._pendingDeviceEvents.length > 0) {
        this._scheduleDeviceEventBatch();
      }
    }
  }

  // ─── Energy event handling ─────────────────────────────────────────────────

  private async _handleEnergyEvent(msg: Record<string, unknown>) {
    const { did, power, percent, period, meshid, energy } = msg;

    if (!did) {
      debug("[ENERGY] Missing device ID");
      return;
    }

    // Log energy event to file for ALL devices
    logEnergyEvent(msg);

    // 确保 SQLite PRAGMAs 已应用（首次调用时等待，后续调用立即返回）
    await prismaReady;

    // 检查设备是否存在（组设备在数据库中存储为 meshId:did 复合 ID）
    let deviceId = did as string;
    let device = await prisma.device.findUnique({ where: { id: deviceId } });
    if (!device && isGroupDevice(deviceId) && meshid) {
      deviceId = buildStoredDeviceId(String(meshid), deviceId);
      device = await prisma.device.findUnique({ where: { id: deviceId } });
    }
    if (!device) {
      debug("[ENERGY] Device not found in database:", did, "meshid:", meshid);
      return;
    }

    // 处理新的能耗数据格式（energy数组）
    if (energy && Array.isArray(energy) && energy.length >= 2) {
      // 防御性校验：energy 数组必须是偶数长度（序号+百分比成对出现）
      if (energy.length % 2 !== 0) {
        debug(`[ENERGY] Malformed energy array for ${deviceId}: odd length ${energy.length}, skipping`);
        return;
      }
      debug(`[ENERGY] Processing ${energy.length / 2} data points for device ${deviceId}`);

      const now = new Date();
      const today = getLocalDate();
      const currentHour = now.getHours();

      // 去重：基于 Device.maxEnergySeq 与内存高水位 _lastQueuedEnergySeq（防止并发竞态）
      // 网关每次上报都携带全部历史序列号，必须只处理 > lastSeq 的新序列
      const lastSeq = Math.max(device.maxEnergySeq, this._lastQueuedEnergySeq.get(deviceId) ?? 0);
      const seenSeqs = new Set<number>();

      const dataPoints: Array<{
        sequence: number;
        percent: number;
        kwh: number;
      }> = [];

      let totalKwh = 0;
      let maxPower = 0;
      let lastPower = 0;
      let lastPercent = 0;
      let maxSeqInBatch = lastSeq;

      // 解析 energy 数组，只取 > lastSeq 的新序列
      for (let i = 0; i < energy.length; i += 2) {
        const sequence = energy[i] as number;      // 序号
        const percentValue = energy[i + 1] as number; // 百分比

        // 跳过已处理的旧序列或同一上报内的重复序列
        if (sequence <= lastSeq || seenSeqs.has(sequence)) {
          continue;
        }
        seenSeqs.add(sequence);

        // 计算能耗
        // 实际功率 = 额定功率 × 百分比
        const actualPowerWatts = (power as number) * (percentValue / 100);
        // 能耗 = 功率(W) × 周期(min) / 60(h) / 1000
        const kwh = actualPowerWatts * (period as number) / 60 / 1000;

        dataPoints.push({
          sequence,
          percent: percentValue,
          kwh
        });

        totalKwh += kwh;
        maxPower = Math.max(maxPower, actualPowerWatts);
        // 记录最新数据点的实际功率和百分比（energy 数组按序号递增，最后一个即最新）
        lastPower = actualPowerWatts;
        lastPercent = percentValue;
        maxSeqInBatch = Math.max(maxSeqInBatch, sequence);
      }

      // 如果没有新数据，直接返回（避免重复累加）
      if (dataPoints.length === 0) {
        return;
      }

      this._lastQueuedEnergySeq.set(deviceId, maxSeqInBatch);

      debug(`[ENERGY] ${dataPoints.length} new data points for device ${deviceId}, seq ${lastSeq} -> ${maxSeqInBatch}`);

      // 入队：放入批量合并队列，由 _processEnergyBatch 统一处理
      // 避免 300 个并发事务抢同一把 SQLite 写锁
      this._pendingEnergyWrites.push({
        deviceId,
        dataPoints,
        power: power as number,
        period: period as number,
        totalKwh,
        maxPower,
        lastPower,
        lastPercent,
        maxSeqInBatch,
        today,
        currentHour,
      });
      this._scheduleEnergyBatch();
    }
  }

  // ── 能耗批量写入 ────────────────────────────────────────────────────────
  // 将短时间内到达的多个设备能耗事件合并为单个事务
  // 解决 SQLite 数据库级写锁 + Prisma 多连接 = 并发超时的根本问题

  private _scheduleEnergyBatch() {
    if (this._energyBatchTimer) return; // 已调度，等待触发
    this._energyBatchTimer = setTimeout(() => {
      this._energyBatchTimer = null;
      this._processEnergyBatch();
    }, 100); // 100ms 等待窗口：让同时到达的事件合并
    this._energyBatchTimer.unref(); // 允许进程优雅退出
  }

  private async _processEnergyBatch() {
    if (this._processingEnergyBatch) return;
    if (this._pendingEnergyWrites.length === 0) return;

    this._processingEnergyBatch = true;
    let batch: typeof this._pendingEnergyWrites = [];

    try {
      // 取出当前批次，允许处理期间新事件继续入队
      batch = this._pendingEnergyWrites.splice(0);
      const startTime = Date.now();

      // 确保聚合表的 Schema 存在（首次运行时）
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS EnergyRecord (
          id TEXT PRIMARY KEY,
          deviceId TEXT NOT NULL,
          date TEXT NOT NULL,
          kwh REAL NOT NULL DEFAULT 0,
          peakWatts REAL NOT NULL DEFAULT 0,
          UNIQUE(deviceId, date)
        )
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS EnergyHourly (
          id TEXT PRIMARY KEY,
          deviceId TEXT NOT NULL,
          date TEXT NOT NULL,
          hour INTEGER NOT NULL,
          kwh REAL NOT NULL DEFAULT 0,
          peakWatts REAL NOT NULL DEFAULT 0,
          dataCount INTEGER NOT NULL DEFAULT 0,
          UNIQUE(deviceId, date, hour)
        )
      `);

      // 单个事务处理整批 —— 300 个设备 = 1 个事务（而非 300 个）
      await prisma.$transaction(async (tx) => {
        const uniqueDeviceIds = Array.from(new Set(batch.map((w) => w.deviceId)));
        const committedSeqMap = new Map<string, number>();
        if (uniqueDeviceIds.length > 0) {
          const dbDevices = await tx.$queryRaw<Array<{ id: string; maxEnergySeq: number }>>`
            SELECT id, maxEnergySeq FROM Device WHERE id IN (${Prisma.join(uniqueDeviceIds)})
          `;
          for (const row of dbDevices) {
            committedSeqMap.set(row.id, Number(row.maxEnergySeq ?? 0));
          }
        }

        for (const write of batch) {
          const { deviceId, dataPoints, power, period, today, currentHour } = write;

          let currentSeq = committedSeqMap.get(deviceId) ?? 0;
          const seenInWrite = new Set<number>();
          const newPoints: Array<{ sequence: number; percent: number; kwh: number }> = [];
          let actualTotalKwh = 0;
          let actualMaxPower = 0;
          let actualLastPower = 0;
          let actualLastPercent = 0;
          let actualMaxSeq = currentSeq;

          for (const p of dataPoints) {
            if (p.sequence <= currentSeq || seenInWrite.has(p.sequence)) {
              continue;
            }
            seenInWrite.add(p.sequence);
            newPoints.push(p);
            const actualPower = power * (p.percent / 100);
            actualTotalKwh += p.kwh;
            actualMaxPower = Math.max(actualMaxPower, actualPower);
            actualLastPower = actualPower;
            actualLastPercent = p.percent;
            actualMaxSeq = Math.max(actualMaxSeq, p.sequence);
          }

          if (newPoints.length === 0) {
            continue;
          }

          committedSeqMap.set(deviceId, actualMaxSeq);

          // 1. 批量写入 EnergyData（补充 id 主键，重复序列自动忽略）
          const values = newPoints.map((p, idx) => {
            const dataId = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}${idx}`;
            return Prisma.sql`(${dataId}, ${deviceId}, ${p.sequence}, ${today}, ${p.kwh}, ${p.percent}, ${power}, ${period})`;
          });
          await tx.$executeRaw`
            INSERT OR IGNORE INTO EnergyData (id, deviceId, sequence, date, kwh, percent, power, period)
            VALUES ${Prisma.join(values)}
          `;

          // 2. 更新 Device（能耗事件到达时设备一定已存在，用纯 UPDATE 避免触发 NOT NULL 约束）
          await tx.$executeRaw`
            UPDATE Device SET
              maxEnergySeq = MAX(maxEnergySeq, ${actualMaxSeq}),
              lastPower = ${actualLastPower},
              lastPercent = ${actualLastPercent}
            WHERE id = ${deviceId}
          `;

          // 3. UPSERT EnergyHourly
          const hourlyId = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
          await tx.$executeRaw`
            INSERT INTO EnergyHourly (id, deviceId, date, hour, kwh, peakWatts, dataCount)
            VALUES (${hourlyId}, ${deviceId}, ${today}, ${currentHour}, ${actualTotalKwh}, ${actualMaxPower}, ${newPoints.length})
            ON CONFLICT(deviceId, date, hour) DO UPDATE SET
              kwh = EnergyHourly.kwh + excluded.kwh,
              peakWatts = MAX(EnergyHourly.peakWatts, excluded.peakWatts),
              dataCount = EnergyHourly.dataCount + excluded.dataCount
          `;

          // 4. UPSERT EnergyRecord
          const recordId = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
          await tx.$executeRaw`
            INSERT INTO EnergyRecord (id, deviceId, date, kwh, peakWatts)
            VALUES (${recordId}, ${deviceId}, ${today}, ${actualTotalKwh}, ${actualMaxPower})
            ON CONFLICT(deviceId, date) DO UPDATE SET
              kwh = EnergyRecord.kwh + excluded.kwh,
              peakWatts = MAX(EnergyRecord.peakWatts, excluded.peakWatts)
          `;
        }
      }, { maxWait: 15000, timeout: 30000 });

      debug(`[ENERGY] Batch saved: ${batch.length} devices in ${Date.now() - startTime}ms`);
    } catch (err) {
      debug(`[ENERGY] Batch save failed:`, err);
      for (const write of batch) {
        if (this._lastQueuedEnergySeq.get(write.deviceId) === write.maxSeqInBatch) {
          this._lastQueuedEnergySeq.delete(write.deviceId);
        }
      }
      // 失败不重试：maxEnergySeq 未更新，下次网关上报会重新包含这些数据
    } finally {
      this._processingEnergyBatch = false;
      // 如果处理期间有新事件入队，继续处理下一批
      if (this._pendingEnergyWrites.length > 0) {
        this._scheduleEnergyBatch();
      }
    }
  }

  // 根据房间名称推断房间类型（参考 import-data/route.ts）
  private inferRoomType(name: string): string {
    if (name.includes('F') && name.match(/\dF/)) {
      const floorMatch = name.match(/(\d)F/);
      if (floorMatch && !name.includes('会议室') && !name.includes('办公室') && !name.includes('卫生间')) {
        return 'floor';
      }
    }
    return 'room';
  }
}

export { GatewayService };
