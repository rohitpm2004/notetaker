import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DatabaseService } from '../database.js';
import { MeetingWorker, WorkerExecutionRecord } from '../types.js';
import { WorkerManager, WorkerReservation } from './workerManager.js';

const execFileAsync = promisify(execFile);

export type OrchestratorMode = 'pool' | 'docker' | 'ecs';

export interface OrchestratorConfig {
  mode: OrchestratorMode;
  minWarmWorkers: number;
  maxWorkerContainers: number; // 0 = unbounded count (bounded by host RAM in docker or AWS quota in ecs)
  minFreeRamMb: number;
  prewarmLeadSeconds: number;
  maxGlobalActiveMeetings: number;
  cpuLimit: string;
  memoryLimit: string;
  startupTimeoutMs: number;
  idleTimeoutMs: number;
  dockerNetwork: string;
  botImage: string;
  chromeCdpImage: string;
  awsRegion: string;
  ecsCluster: string;
  ecsTaskDefinition: string;
  ecsSubnets: string[];
  ecsSecurityGroups: string[];
  ecsAssignPublicIp: 'ENABLED' | 'DISABLED';
  ecsBotContainerName: string;
}

export interface DynamicWorkerHandle {
  driver: 'docker' | 'ecs';
  botContainerId: string;
  cdpContainerId: string;
  ecsTaskArn?: string;
  lastActiveAt: number;
  prewarmProtectedUntil?: number;
}

export function getOrchestratorConfig(): OrchestratorConfig {
  const rawMode = (process.env.WORKER_ORCHESTRATOR_MODE || 'pool').toLowerCase();
  const mode: OrchestratorMode = rawMode === 'docker' ? 'docker' : rawMode === 'ecs' ? 'ecs' : 'pool';
  const parseNonNeg = (val: string | undefined, fallback: number) => {
    if (val === undefined || val.trim() === '') return fallback;
    if (val.trim().toLowerCase() === 'unlimited') return 0;
    const parsed = Number(val);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  return {
    mode,
    minWarmWorkers: parseNonNeg(process.env.MIN_WARM_WORKERS, 0),
    maxWorkerContainers: parseNonNeg(process.env.MAX_WORKER_CONTAINERS, 0),
    minFreeRamMb: Math.max(512, Number(process.env.ELASTIC_MIN_FREE_RAM_MB || 1800)),
    prewarmLeadSeconds: parseNonNeg(process.env.WORKER_PREWARM_LEAD_SECONDS, 90),
    maxGlobalActiveMeetings: parseNonNeg(process.env.MAX_GLOBAL_ACTIVE_MEETINGS, 0),
    cpuLimit: process.env.WORKER_CPU_LIMIT || '2.0',
    memoryLimit: process.env.WORKER_MEMORY_LIMIT || '2g',
    startupTimeoutMs: Math.max(5000, Number(process.env.WORKER_STARTUP_TIMEOUT || 45_000)),
    idleTimeoutMs: Math.max(5_000, Number(process.env.WORKER_IDLE_TIMEOUT || 120_000)),
    dockerNetwork: process.env.WORKER_DOCKER_NETWORK || 'bridge',
    botImage: process.env.WORKER_DOCKER_IMAGE || 'sampark-meeting-bot:latest',
    chromeCdpImage: process.env.CHROME_CDP_DOCKER_IMAGE || 'sampark-chrome-cdp:latest',
    awsRegion: (process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'ap-south-1').trim(),
    ecsCluster: process.env.ECS_CLUSTER || 'sampark-saathi-workers',
    ecsTaskDefinition: process.env.ECS_TASK_DEFINITION || 'sampark-meeting-worker',
    ecsSubnets: (process.env.ECS_SUBNETS || '').split(',').map((s) => s.trim()).filter(Boolean),
    ecsSecurityGroups: (process.env.ECS_SECURITY_GROUPS || '').split(',').map((s) => s.trim()).filter(Boolean),
    ecsAssignPublicIp: process.env.ECS_ASSIGN_PUBLIC_IP === 'ENABLED' ? 'ENABLED' : 'DISABLED',
    ecsBotContainerName: process.env.ECS_BOT_CONTAINER_NAME || 'meeting-bot',
  };
}

function hmacSha256(key: string | Buffer, msg: string): Buffer {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

function sha256Hex(payload: string): string {
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

async function resolveAwsCredentials(): Promise<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}> {
  const staticKey = process.env.AWS_ACCESS_KEY_ID?.trim();
  const staticSecret = process.env.AWS_SECRET_ACCESS_KEY?.trim();
  if (staticKey && staticSecret) {
    return {
      accessKeyId: staticKey,
      secretAccessKey: staticSecret,
      sessionToken: process.env.AWS_SESSION_TOKEN?.trim() || undefined,
    };
  }

  // ECS Task IAM Role credentials endpoint
  const ecsRelUri = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  if (ecsRelUri) {
    const res = await fetch(`http://169.254.170.2${ecsRelUri}`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const data = (await res.json()) as any;
      if (data.AccessKeyId && data.SecretAccessKey) {
        return {
          accessKeyId: data.AccessKeyId,
          secretAccessKey: data.SecretAccessKey,
          sessionToken: data.Token,
        };
      }
    }
  }

  // EC2 Instance Metadata Service v2 (IMDSv2)
  const tokenRes = await fetch('http://169.254.169.254/latest/api/token', {
    method: 'PUT',
    headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' },
    signal: AbortSignal.timeout(1500),
  }).catch(() => null);
  if (tokenRes?.ok) {
    const imdsToken = await tokenRes.text();
    const roleRes = await fetch('http://169.254.169.254/latest/meta-data/iam/security-credentials/', {
      headers: { 'X-aws-ec2-metadata-token': imdsToken },
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    if (roleRes?.ok) {
      const roleName = (await roleRes.text()).trim().split('\n')[0];
      if (roleName) {
        const credsRes = await fetch(
          `http://169.254.169.254/latest/meta-data/iam/security-credentials/${roleName}`,
          { headers: { 'X-aws-ec2-metadata-token': imdsToken }, signal: AbortSignal.timeout(1500) }
        );
        if (credsRes.ok) {
          const data = (await credsRes.json()) as any;
          if (data.AccessKeyId && data.SecretAccessKey) {
            return {
              accessKeyId: data.AccessKeyId,
              secretAccessKey: data.SecretAccessKey,
              sessionToken: data.Token,
            };
          }
        }
      }
    }
  }

  throw new Error(
    'AWS credentials not found (configure IAM Task/Instance Role or AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY).'
  );
}

async function callAwsEcsApi<T = any>(
  cfg: OrchestratorConfig,
  action: 'RunTask' | 'DescribeTasks' | 'StopTask',
  body: Record<string, unknown>
): Promise<T> {
  const { accessKeyId, secretAccessKey, sessionToken } = await resolveAwsCredentials();
  const host = `ecs.${cfg.awsRegion}.amazonaws.com`;
  const endpoint = `https://${host}/`;
  const payload = JSON.stringify(body);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const target = `AmazonEC2ContainerServiceV20141113.${action}`;
  const payloadHash = sha256Hex(payload);

  const baseHeaders: Record<string, string> = {
    'content-type': 'application/x-amz-json-1.1',
    host,
    'x-amz-date': amzDate,
    'x-amz-target': target,
    ...(sessionToken ? { 'x-amz-security-token': sessionToken } : {}),
  };

  const sortedKeys = Object.keys(baseHeaders).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${baseHeaders[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const credentialScope = `${dateStamp}/${cfg.awsRegion}/ecs/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, cfg.awsRegion);
  const kService = hmacSha256(kRegion, 'ecs');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      ...baseHeaders,
      Authorization: authorization,
    },
    body: payload,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 400);
    throw new Error(`AWS ECS ${action} failed (${res.status}): ${errText}`);
  }
  return (await res.json()) as T;
}

/**
 * Elastic worker orchestrator supporting warm pool, dynamic local/EC2 Docker containers,
 * and AWS ECS Fargate tasks with lookahead pre-warming and idle scale-in.
 */
export class WorkerOrchestrator {
  private readonly dynamicWorkers = new Map<string, DynamicWorkerHandle>();
  private inFlightSpawns = 0;

  constructor(
    private readonly db: DatabaseService,
    private readonly workerManager: WorkerManager,
    private readonly getFreeRamMb: () => number = () => Math.floor(os.freemem() / (1024 * 1024)),
    private readonly nowMs: () => number = () => Date.now()
  ) {}

  public getElasticStatus() {
    const cfg = getOrchestratorConfig();
    return {
      mode: cfg.mode,
      minWarmWorkers: cfg.minWarmWorkers,
      maxWorkerContainers: cfg.maxWorkerContainers, // 0 = elastic/unbounded
      minFreeRamMb: cfg.minFreeRamMb,
      prewarmLeadSeconds: cfg.prewarmLeadSeconds,
      idleTimeoutMs: cfg.idleTimeoutMs,
      activeDynamicWorkers: this.dynamicWorkers.size,
      inFlightSpawns: this.inFlightSpawns,
      hostFreeRamMb: this.getFreeRamMb(),
    };
  }

  private getServiceKeyStrict(): string | undefined {
    const key = process.env.BOT_SERVICE_KEY?.trim();
    if (!key && process.env.NODE_ENV === 'production') {
      throw new Error('BOT_SERVICE_KEY is required before spawning dynamic workers in production.');
    }
    return key || undefined;
  }

  private canSpawnAdditionalWorker(cfg: OrchestratorConfig, existingActiveCount: number): boolean {
    if (cfg.mode === 'pool') return false;
    if (cfg.maxWorkerContainers > 0 && existingActiveCount + this.inFlightSpawns >= cfg.maxWorkerContainers) {
      return false;
    }
    if (cfg.mode === 'docker' && this.getFreeRamMb() < cfg.minFreeRamMb) {
      console.warn(`[ORCHESTRATOR] Skipping scale-up: host free RAM ${this.getFreeRamMb()}MB < ${cfg.minFreeRamMb}MB threshold.`);
      return false;
    }
    return true;
  }

  /**
   * Rebuilds dynamicWorkers handles from persisted meeting_workers.metadata after a control-plane restart.
   */
  private async syncDynamicHandlesFromDb(): Promise<void> {
    const workers = await this.db.getWorkers();
    for (const w of workers) {
      const m = (w.metadata || {}) as Record<string, any>;
      if (m.terminatedAt || this.dynamicWorkers.has(w.workerId)) continue;
      if (m.dynamicDocker || m.dynamicEcs) {
        const idleSinceMs = typeof m.idleSince === 'string' ? new Date(m.idleSince).getTime() : this.nowMs();
        this.dynamicWorkers.set(w.workerId, {
          driver: m.dynamicEcs ? 'ecs' : 'docker',
          botContainerId: String(m.containerId || w.workerId),
          cdpContainerId: String(m.cdpContainerId || w.workerId),
          ecsTaskArn: typeof m.taskArn === 'string' ? m.taskArn : undefined,
          lastActiveAt: Number.isFinite(idleSinceMs) ? idleSinceMs : this.nowMs(),
          prewarmProtectedUntil:
            typeof m.prewarmProtectedUntil === 'number' ? m.prewarmProtectedUntil : undefined,
        });
      }
    }
  }

  /**
   * Proactively ensures idle worker capacity is ready ahead of scheduled meeting start times
   * and maintains MIN_WARM_WORKERS baseline.
   */
  public async ensureCapacityForDemand(upcomingDemandSlots: number): Promise<number> {
    const cfg = getOrchestratorConfig();
    if (cfg.mode === 'pool') return 0;

    const workers = await this.db.getWorkers();
    const healthyWorkers = workers.filter((w) => w.status !== 'OFFLINE' && w.status !== 'DRAINING');
    const idleWorkers = healthyWorkers.filter((w) => w.status === 'IDLE' && w.capacity > 0);

    const neededForMinFloor = Math.max(0, cfg.minWarmWorkers - healthyWorkers.length);
    const neededForDemand = Math.max(0, upcomingDemandSlots - idleWorkers.length);
    const toSpawn = Math.max(neededForMinFloor, neededForDemand) - this.inFlightSpawns;
    if (toSpawn <= 0) return 0;

    let spawned = 0;
    const protectUntil = this.nowMs() + cfg.prewarmLeadSeconds * 1000 + 30_000;
    const spawnTasks: Promise<void>[] = [];
    for (let i = 0; i < toSpawn; i++) {
      // canSpawnAdditionalWorker already accounts for this.inFlightSpawns
      if (!this.canSpawnAdditionalWorker(cfg, healthyWorkers.length)) break;
      this.inFlightSpawns++;
      spawnTasks.push(
        this.spawnDynamicWorker(cfg, protectUntil)
          .then((w) => {
            if (w) spawned++;
          })
          .catch(() => {})
          .finally(() => {
            this.inFlightSpawns = Math.max(0, this.inFlightSpawns - 1);
          })
      );
    }

    await Promise.all(spawnTasks);
    return spawned;
  }

  public async reserveWorkerSlot(params: {
    meetingId: string;
    botIdentityId?: string;
    preferredWorkerId?: string;
    excludeWorkerId?: string;
    strictWorkerPinning?: boolean;
  }): Promise<WorkerReservation | null> {
    const cfg = getOrchestratorConfig();

    let reservation = await this.workerManager.reserveWorker(
      params.meetingId,
      params.preferredWorkerId,
      params.excludeWorkerId,
      params.strictWorkerPinning
    );

    if (!reservation && cfg.mode !== 'pool' && !(params.strictWorkerPinning && params.preferredWorkerId)) {
      const workers = await this.db.getWorkers();
      const activeCount = workers.filter((w) => w.status !== 'OFFLINE' && w.status !== 'DRAINING').length;
      if (this.canSpawnAdditionalWorker(cfg, activeCount)) {
        this.inFlightSpawns++;
        try {
          const spawned = await this.spawnDynamicWorker(cfg);
          if (spawned) {
            reservation = await this.workerManager.reserveWorker(
              params.meetingId,
              spawned.workerId,
              params.excludeWorkerId,
              false
            );
          }
        } finally {
          this.inFlightSpawns = Math.max(0, this.inFlightSpawns - 1);
        }
      }
    }

    if (!reservation) return null;

    const handle = this.dynamicWorkers.get(reservation.workerId);
    if (handle) {
      handle.prewarmProtectedUntil = undefined;
    }
    const execRecord: WorkerExecutionRecord = {
      id: `exec_${params.meetingId}_${this.nowMs()}`,
      workerId: reservation.workerId,
      containerId: handle?.ecsTaskArn || handle?.botContainerId,
      meetingId: params.meetingId,
      botIdentityId: params.botIdentityId,
      executionStatus: 'PROVISIONING',
      startedAt: new Date(this.nowMs()).toISOString(),
      heartbeatAt: new Date(this.nowMs()).toISOString(),
    };
    await this.db.upsertWorkerExecution(execRecord).catch(() => {});

    return reservation;
  }

  /** Returns an idle worker endpoint without creating a meeting_workers FK reservation (for ephemeral remote auth). */
  public async pickHealthyWorkerEndpoint(): Promise<string | null> {
    const findIdle = async () => {
      const workers = await this.db.getWorkers();
      return workers.find((w) => w.status === 'IDLE' && w.capacity > 0 && w.endpointUrl)?.endpointUrl || null;
    };
    const existing = await findIdle();
    if (existing) return existing;
    const cfg = getOrchestratorConfig();
    if (cfg.mode !== 'pool') {
      await this.ensureCapacityForDemand(1).catch(() => 0);
      return findIdle();
    }
    return null;
  }

  public async markExecutionRunning(meetingId: string): Promise<void> {
    const existing = await this.db.getWorkerExecutions({ meetingId });
    const latest = existing[0];
    if (!latest) return;
    await this.db
      .upsertWorkerExecution({
        ...latest,
        executionStatus: 'RUNNING',
        heartbeatAt: new Date(this.nowMs()).toISOString(),
      })
      .catch(() => {});
  }

  public async releaseWorkerSlot(
    workerId: string,
    meetingId: string,
    status: 'COMPLETED' | 'FAILED' = 'COMPLETED',
    lastError?: string
  ): Promise<void> {
    await this.workerManager.releaseWorker(workerId, meetingId);
    await this.db.completeWorkerExecutionByMeeting(meetingId, status, lastError).catch(() => {});
    const handle = this.dynamicWorkers.get(workerId);
    if (handle) {
      handle.lastActiveAt = this.nowMs();
      handle.prewarmProtectedUntil = undefined;
    }
  }

  public async registerWorker(input: {
    workerId: string;
    endpointUrl: string;
    maxCapacity?: number;
    containerId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<MeetingWorker> {
    const nowIso = new Date(this.nowMs()).toISOString();
    const existing = (await this.db.getWorkers()).find((w) => w.workerId === input.workerId);
    const maxCap = Math.max(1, input.maxCapacity ?? existing?.maxCapacity ?? 1);
    const worker: MeetingWorker = {
      workerId: input.workerId,
      endpointUrl: input.endpointUrl.replace(/\/+$/, ''),
      status: existing?.status === 'BUSY' ? 'BUSY' : 'IDLE',
      activeMeetingId: existing?.status === 'BUSY' ? existing.activeMeetingId : undefined,
      capacity: existing?.status === 'BUSY' ? 0 : maxCap,
      maxCapacity: maxCap,
      lastHeartbeat: nowIso,
      metadata: {
        ...existing?.metadata,
        ...input.metadata,
        ...(existing?.status !== 'BUSY'
          ? { idleSince: existing?.metadata?.idleSince || nowIso }
          : {}),
        ...(input.containerId ? { containerId: input.containerId } : {}),
        registeredDynamically: true,
      },
      updatedAt: nowIso,
    };
    await this.db.upsertWorkerHeartbeat(worker);
    return worker;
  }

  /**
   * Reclaims crashed/expired leases and scales down idle dynamic workers
   * using true idle-start timestamp (ignoring keepalive heartbeats), preserving minWarmWorkers
   * and active pre-warmed/running workers.
   */
  public async reclaimStaleResources(staleReservationMs = 180_000): Promise<number> {
    const cfg = getOrchestratorConfig();
    const reclaimedLeases = await this.db.reclaimExpiredReservations(staleReservationMs).catch(() => 0);

    // Release any BUSY worker whose activeMeetingId has already reached a terminal session state
    const terminalStates = new Set([
      'COMPLETED',
      'FAILED',
      'CANCELLED',
      'JOIN_FAILED',
      'ADMISSION_TIMEOUT',
      'ACCESS_DENIED',
      'AUTHENTICATION_REQUIRED',
      'ORGANIZATION_POLICY_BLOCKED',
    ]);
    const currentWorkers = await this.db.getWorkers().catch(() => []);
    for (const w of currentWorkers) {
      if (w.status === 'BUSY' && w.activeMeetingId) {
        const sess = await this.db.getSessionById(w.activeMeetingId).catch(() => null);
        if (sess && terminalStates.has(sess.state)) {
          await this.releaseWorkerSlot(
            w.workerId,
            w.activeMeetingId,
            sess.state === 'COMPLETED' ? 'COMPLETED' : 'FAILED',
            sess.errorMessage || sess.state
          ).catch(() => {});
        }
      }
    }

    if (cfg.mode !== 'pool') {
      await this.syncDynamicHandlesFromDb().catch(() => {});
    }

    if (cfg.mode !== 'pool' && this.dynamicWorkers.size > 0) {
      const [workers, activeExecs] = await Promise.all([
        this.db.getWorkers(),
        this.db.getWorkerExecutions().catch(() => [] as WorkerExecutionRecord[]),
      ]);
      let healthyCount = workers.filter((w) => w.status !== 'OFFLINE' && w.status !== 'DRAINING').length;
      const busyWorkerIds = new Set(
        activeExecs
          .filter((e) => e.executionStatus === 'PROVISIONING' || e.executionStatus === 'RUNNING')
          .map((e) => e.workerId)
      );

      for (const [workerId, handle] of Array.from(this.dynamicWorkers.entries())) {
        const w = workers.find((item) => item.workerId === workerId);
        // Clean up orphaned OFFLINE dynamic containers/tasks (not yet terminated) regardless of minWarmWorkers
        if (w && w.status === 'OFFLINE' && !w.metadata?.terminatedAt && !busyWorkerIds.has(workerId)) {
          await this.teardownDynamicWorker(workerId).catch(() => {});
          continue;
        }
        if (healthyCount <= cfg.minWarmWorkers) continue;
        if (!w || w.status !== 'IDLE' || busyWorkerIds.has(workerId)) continue;
        if (handle.prewarmProtectedUntil && this.nowMs() < handle.prewarmProtectedUntil) continue;

        const metaIdle = typeof w.metadata?.idleSince === 'string' ? new Date(w.metadata.idleSince).getTime() : NaN;
        const idleStartMs = Number.isFinite(metaIdle) ? metaIdle : handle.lastActiveAt;
        if (this.nowMs() - idleStartMs > cfg.idleTimeoutMs) {
          // Re-verify immediately before terminating in case reserveWorkerSlot just claimed this worker
          const latestWorker = (await this.db.getWorkers()).find((item) => item.workerId === workerId);
          if (!latestWorker || latestWorker.status !== 'IDLE') continue;
          await this.teardownDynamicWorker(workerId).catch(() => {});
          healthyCount--;
        }
      }
    }

    return reclaimedLeases;
  }

  private async spawnDynamicWorker(
    cfg: OrchestratorConfig,
    prewarmProtectedUntil?: number
  ): Promise<MeetingWorker | null> {
    return cfg.mode === 'ecs'
      ? this.spawnDynamicEcsTask(cfg, prewarmProtectedUntil)
      : this.spawnDynamicDockerWorkerPair(cfg, prewarmProtectedUntil);
  }

  private async spawnDynamicDockerWorkerPair(
    cfg: OrchestratorConfig,
    prewarmProtectedUntil?: number
  ): Promise<MeetingWorker | null> {
    const serviceKey = this.getServiceKeyStrict();
    const workerId = `worker-dyn-${this.nowMs().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const cdpName = `ss-cdp-${workerId}`;
    const botName = `ss-bot-${workerId}`;
    const controlPlaneUrl = process.env.CONTROL_PLANE_PUBLIC_URL || 'http://host.docker.internal:5000';
    const envFilePath = path.join(os.tmpdir(), `ss-worker-${workerId}.env`);

    try {
      const { stdout: cdpOut } = await execFileAsync('docker', [
        'run',
        '-d',
        '--rm',
        '--name',
        cdpName,
        '--network',
        cfg.dockerNetwork,
        '--shm-size=1g',
        '--cpus',
        cfg.cpuLimit,
        '--memory',
        cfg.memoryLimit,
        cfg.chromeCdpImage,
      ]);
      const cdpContainerId = cdpOut.trim().slice(0, 12);

      const hostControlPlane = /^https?:\/\/(host\.docker\.internal|127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(
        controlPlaneUrl
      );
      const skipSelfRegister = cfg.dockerNetwork === 'bridge' || hostControlPlane;

      const envLines = [
        ...(process.env.NODE_ENV ? [`NODE_ENV=${process.env.NODE_ENV}`] : []),
        `WORKER_ID=${workerId}`,
        `GOOGLE_CHROME_CDP_URL=http://${cdpName}:9223`,
        `CONTROL_PLANE_PUBLIC_URL=${controlPlaneUrl}`,
        'NOTIFY_WEBHOOK_ENABLED=true',
        `NOTIFY_WEBHOOK_URL=${controlPlaneUrl}/api/webhooks/bot/recording`,
        ...(skipSelfRegister ? ['WORKER_SKIP_SELF_REGISTER=true'] : []),
        ...(serviceKey ? [`SCREENAPP_BACKEND_SERVICE_API_KEY=${serviceKey}`, `BOT_SERVICE_KEY=${serviceKey}`] : []),
        ...(process.env.BOT_WEBHOOK_SECRET ? [`NOTIFY_WEBHOOK_SECRET=${process.env.BOT_WEBHOOK_SECRET}`] : []),
        ...(process.env.GROQ_API_KEY ? [`GROQ_API_KEY=${process.env.GROQ_API_KEY}`] : []),
        ...(process.env.DEEPSEEK_API_KEY ? [`DEEPSEEK_API_KEY=${process.env.DEEPSEEK_API_KEY}`] : []),
        ...(process.env.S3_BUCKET_NAME ? [`S3_BUCKET_NAME=${process.env.S3_BUCKET_NAME}`] : []),
        ...(process.env.S3_REGION ? [`S3_REGION=${process.env.S3_REGION}`] : []),
      ];
      fs.writeFileSync(envFilePath, envLines.join('\n'), { mode: 0o600 });

      const { stdout: botOut } = await execFileAsync('docker', [
        'run',
        '-d',
        '--rm',
        '--name',
        botName,
        '--network',
        cfg.dockerNetwork,
        '--add-host=host.docker.internal:host-gateway',
        '--cpus',
        cfg.cpuLimit,
        '--memory',
        cfg.memoryLimit,
        '-p',
        '0:3000',
        '--env-file',
        envFilePath,
        cfg.botImage,
      ]);
      const botContainerId = botOut.trim().slice(0, 12);

      const { stdout: portOut } = await execFileAsync('docker', ['port', botName, '3000/tcp']);
      const hostPortMatch = portOut.trim().match(/:(\d+)/);
      const endpointUrl =
        skipSelfRegister && hostPortMatch
          ? `http://127.0.0.1:${hostPortMatch[1]}`
          : `http://${botName}:3000`;

      const ready = await this.waitForWorkerHealth(endpointUrl, cfg.startupTimeoutMs);
      if (!ready) {
        await execFileAsync('docker', ['rm', '-f', botName, cdpName]).catch(() => {});
        return null;
      }

      this.dynamicWorkers.set(workerId, {
        driver: 'docker',
        botContainerId,
        cdpContainerId,
        lastActiveAt: this.nowMs(),
        prewarmProtectedUntil,
      });

      return await this.registerWorker({
        workerId,
        endpointUrl,
        maxCapacity: 1,
        containerId: botContainerId,
        metadata: {
          dynamicDocker: true,
          cdpContainerId,
          idleSince: new Date(this.nowMs()).toISOString(),
          ...(prewarmProtectedUntil ? { prewarmProtectedUntil } : {}),
        },
      });
    } catch (err) {
      await execFileAsync('docker', ['rm', '-f', botName, cdpName]).catch(() => {});
      console.warn('[ORCHESTRATOR] Failed spawning dynamic Docker worker:', (err as Error)?.message);
      return null;
    } finally {
      if (fs.existsSync(envFilePath)) {
        fs.unlinkSync(envFilePath);
      }
    }
  }

  private async spawnDynamicEcsTask(
    cfg: OrchestratorConfig,
    prewarmProtectedUntil?: number
  ): Promise<MeetingWorker | null> {
    if (cfg.ecsSubnets.length === 0) {
      console.warn('[ORCHESTRATOR] ECS mode requires ECS_SUBNETS to spawn Fargate worker tasks.');
      return null;
    }
    const controlPlaneUrl = process.env.CONTROL_PLANE_PUBLIC_URL?.trim().replace(/\/+$/, '');
    if (!controlPlaneUrl || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(controlPlaneUrl)) {
      throw new Error(
        'CONTROL_PLANE_PUBLIC_URL must point to a reachable VPC/public endpoint (not localhost) in WORKER_ORCHESTRATOR_MODE=ecs.'
      );
    }

    const serviceKey = this.getServiceKeyStrict();
    const workerId = `worker-ecs-${this.nowMs().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let taskArn = '';

    try {
      const containerEnv = [
        { name: 'WORKER_ID', value: workerId },
        { name: 'CONTROL_PLANE_PUBLIC_URL', value: controlPlaneUrl },
        { name: 'NOTIFY_WEBHOOK_ENABLED', value: 'true' },
        { name: 'NOTIFY_WEBHOOK_URL', value: `${controlPlaneUrl}/api/webhooks/bot/recording` },
        // Production should load secrets via Task Definition Secrets Manager; allow overrides only when opted in outside prod
        ...(process.env.NODE_ENV !== 'production' &&
        process.env.ECS_ALLOW_SECRET_OVERRIDES === 'true' &&
        serviceKey
          ? [
              { name: 'BOT_SERVICE_KEY', value: serviceKey },
              { name: 'SCREENAPP_BACKEND_SERVICE_API_KEY', value: serviceKey },
            ]
          : []),
      ];

      const runRes = await callAwsEcsApi<{ tasks?: Array<{ taskArn?: string }>; failures?: unknown[] }>(cfg, 'RunTask', {
        cluster: cfg.ecsCluster,
        taskDefinition: cfg.ecsTaskDefinition,
        launchType: 'FARGATE',
        count: 1,
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: cfg.ecsSubnets,
            securityGroups: cfg.ecsSecurityGroups,
            assignPublicIp: cfg.ecsAssignPublicIp,
          },
        },
        overrides: {
          containerOverrides: [
            {
              name: cfg.ecsBotContainerName,
              environment: containerEnv,
            },
          ],
        },
      });
      taskArn = runRes.tasks?.[0]?.taskArn || '';
      if (!taskArn) {
        console.warn('[ORCHESTRATOR] AWS ECS RunTask returned no task:', JSON.stringify(runRes.failures || runRes));
        return null;
      }

      const endpointUrl = await this.waitForEcsWorkerReady(cfg, workerId, taskArn);
      if (!endpointUrl) {
        await callAwsEcsApi(cfg, 'StopTask', {
          cluster: cfg.ecsCluster,
          task: taskArn,
          reason: 'Startup health timeout',
        }).catch(() => {});
        return null;
      }

      this.dynamicWorkers.set(workerId, {
        driver: 'ecs',
        botContainerId: taskArn.split('/').pop() || workerId,
        cdpContainerId: taskArn.split('/').pop() || workerId,
        ecsTaskArn: taskArn,
        lastActiveAt: this.nowMs(),
        prewarmProtectedUntil,
      });

      return await this.registerWorker({
        workerId,
        endpointUrl,
        maxCapacity: 1,
        containerId: taskArn,
        metadata: {
          dynamicEcs: true,
          taskArn,
          cluster: cfg.ecsCluster,
          idleSince: new Date(this.nowMs()).toISOString(),
          ...(prewarmProtectedUntil ? { prewarmProtectedUntil } : {}),
        },
      });
    } catch (err) {
      if (taskArn) {
        await callAwsEcsApi(cfg, 'StopTask', {
          cluster: cfg.ecsCluster,
          task: taskArn,
          reason: 'Spawn failure cleanup',
        }).catch(() => {});
      }
      console.warn('[ORCHESTRATOR] Failed spawning AWS ECS worker task:', (err as Error)?.message);
      return null;
    }
  }

  private async waitForEcsWorkerReady(
    cfg: OrchestratorConfig,
    workerId: string,
    taskArn: string
  ): Promise<string | null> {
    const deadline = Date.now() + cfg.startupTimeoutMs;
    while (Date.now() < deadline) {
      const registered = (await this.db.getWorkers()).find((w) => w.workerId === workerId && w.endpointUrl);
      if (registered?.endpointUrl && (await this.probeWorkerHealth(registered.endpointUrl))) {
        return registered.endpointUrl;
      }

      try {
        const desc = await callAwsEcsApi<{
          tasks?: Array<{
            lastStatus?: string;
            attachments?: Array<{ details?: Array<{ name?: string; value?: string }> }>;
          }>;
        }>(cfg, 'DescribeTasks', { cluster: cfg.ecsCluster, tasks: [taskArn] });
        const task = desc.tasks?.[0];
        if (task?.lastStatus === 'STOPPED') return null;
        const privateIp = task?.attachments
          ?.flatMap((a) => a.details || [])
          .find((d) => d.name === 'privateIPv4Address')?.value;
        if (privateIp) {
          const candidateUrl = `http://${privateIp}:3000`;
          if (await this.probeWorkerHealth(candidateUrl)) {
            return candidateUrl;
          }
        }
      } catch {
        // Retry until timeout
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    return null;
  }

  private async probeWorkerHealth(endpointUrl: string): Promise<boolean> {
    const res = await fetch(`${endpointUrl}/health`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    return Boolean(res && res.ok);
  }

  private async waitForWorkerHealth(endpointUrl: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.probeWorkerHealth(endpointUrl)) return true;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }

  public async teardownDynamicWorker(workerId: string): Promise<void> {
    const handle = this.dynamicWorkers.get(workerId);
    if (!handle) return;
    this.dynamicWorkers.delete(workerId);

    if (handle.driver === 'ecs' && handle.ecsTaskArn) {
      const cfg = getOrchestratorConfig();
      await callAwsEcsApi(cfg, 'StopTask', {
        cluster: cfg.ecsCluster,
        task: handle.ecsTaskArn,
        reason: 'Idle elastic scale-in',
      }).catch(() => {});
    } else {
      // Send SIGTERM first so bot-engine finishes any finalization/upload cleanly before container removal
      await execFileAsync('docker', ['stop', '-t', '30', `ss-bot-${workerId}`]).catch(() => {});
      await execFileAsync('docker', ['rm', '-f', `ss-bot-${workerId}`, `ss-cdp-${workerId}`]).catch(() => {});
    }

    const nowIso = new Date(this.nowMs()).toISOString();
    await this.db
      .upsertWorkerHeartbeat({
        workerId,
        status: 'OFFLINE',
        capacity: 0,
        maxCapacity: 1,
        lastHeartbeat: nowIso,
        metadata: { dynamicDriver: handle.driver, terminatedAt: nowIso },
        updatedAt: nowIso,
      })
      .catch(() => {});
  }
}
