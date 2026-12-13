import type { FaceMaskConfig } from "./config";
import type { FaceMaskBackfillBatchResult } from "./backfill";
import type { FaceMaskStatusRepository } from "./statusRepository";
import { FaceMaskSidecarError, type FaceMaskSidecarClient } from "./sidecarClient";
import type {
  FaceMaskRecordStatus,
  FaceMaskRotation,
  FaceMaskSidecarResult,
} from "./types";
import type { RecordStreamEntry } from "../redis/streamsRedis";

const JPEG_PREFIX = "data:image/jpeg;base64,";
const LOG_PREFIX = "[faceMask]";

type Timer = ReturnType<typeof setTimeout>;

type FaceMaskEntry = {
  recordIndex?: number | null;
  faceMaskStatus?: "masked" | "no_face" | "failed";
};

export type FaceMaskBackfillRunner = {
  runBatch(options: {
    limit: number;
    shouldPause: () => boolean;
  }): Promise<FaceMaskBackfillBatchResult>;
};

export type FaceMaskServiceDependencies = {
  config: FaceMaskConfig;
  statusRepository: Pick<
    FaceMaskStatusRepository,
    "loadAll" | "save" | "remove"
  >;
  sidecar: Pick<FaceMaskSidecarClient, "mask">;
  getEntries: (
    name: string,
    recordIndex: number,
  ) => Promise<RecordStreamEntry[]>;
  updateVideo: (
    name: string,
    position: number,
    expected: { recordIndex?: number; timestamp?: number },
    video: string,
    faceMaskStatus: "masked" | "no_face" | "failed",
  ) => Promise<"updated" | "missing" | "conflict">;
  backfill?: FaceMaskBackfillRunner;
  health?: () => Promise<boolean>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

const defaultSetTimer = (fn: () => void, ms: number): Timer => {
  const timer = setTimeout(fn, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
};

const isTerminalStatus = (
  status: FaceMaskRecordStatus["status"],
): boolean => status === "ready" || status === "failed";

const isBlockingStatus = (
  status: FaceMaskRecordStatus["status"],
): boolean =>
  status === "recording" || status === "pending" || status === "processing";

const isTerminalEntryStatus = (
  status: FaceMaskEntry["faceMaskStatus"],
): boolean =>
  status === "masked" || status === "no_face" || status === "failed";

const newStatus = (
  recordIndex: number,
  status: FaceMaskRecordStatus["status"],
  now: number,
): FaceMaskRecordStatus => ({
  recordIndex,
  status,
  total: 0,
  processed: 0,
  masked: 0,
  noFace: 0,
  failedCount: 0,
  startedAt: now,
  updatedAt: now,
  error: null,
});

/**
 * RECORD終了後の白抜きジョブと、recordIndex単位の再生ブロックを管理する。
 * 画像処理そのものは face-mask sidecar に委譲する。
 */
export class FaceMaskService {
  private readonly config: FaceMaskConfig;
  private readonly statusRepository: FaceMaskServiceDependencies["statusRepository"];
  private readonly sidecar: FaceMaskServiceDependencies["sidecar"];
  private readonly getEntries: FaceMaskServiceDependencies["getEntries"];
  private readonly updateVideo: FaceMaskServiceDependencies["updateVideo"];
  private readonly backfill?: FaceMaskBackfillRunner;
  private readonly healthProbe: () => Promise<boolean>;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;

  private readonly statuses = new Map<number, FaceMaskRecordStatus>();
  private readonly timers = new Map<number, Timer>();
  private readonly queue: number[] = [];
  private readonly retryTerminal = new Set<number>();
  private active = false;
  private initialized = false;
  private statusLoadCompleted = false;
  private backfillDone = false;
  private wireframeWarningLogged = false;

  constructor(dependencies: FaceMaskServiceDependencies) {
    this.config = dependencies.config;
    this.statusRepository = dependencies.statusRepository;
    this.sidecar = dependencies.sidecar;
    this.getEntries = dependencies.getEntries;
    this.updateVideo = dependencies.updateVideo;
    this.backfill = dependencies.backfill;
    this.healthProbe = dependencies.health ?? (async () => true);
    this.now = dependencies.now ?? Date.now;
    this.setTimer = dependencies.setTimer ?? defaultSetTimer;
    this.clearTimer = dependencies.clearTimer ?? clearTimeout;
  }

  getConfig(): FaceMaskConfig {
    return this.config;
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  async health(): Promise<boolean> {
    if (!this.config.enabled) return false;
    try {
      return await this.healthProbe();
    } catch {
      return false;
    }
  }

  async init(): Promise<void> {
    if (!this.config.enabled || this.initialized) return;
    this.initialized = true;
    this.statusLoadCompleted = false;

    let stored: FaceMaskRecordStatus[];
    try {
      // health確認より先に状態を読み込む。sidecarが無応答でも、起動直後の
      // 再生判定が「状態なし」になる時間を最小化する。
      stored = await this.statusRepository.loadAll();
      for (const status of stored) {
        // load中に始まった録画を上書きしない。
        if (!this.statuses.has(status.recordIndex)) {
          this.statuses.set(status.recordIndex, status);
        }
      }
      this.statusLoadCompleted = true;
      await this.pruneStatuses();
    } catch (error) {
      // loadできなくても、以降はオンデマンド処理を許可する。
      this.statusLoadCompleted = true;
      this.initialized = false;
      console.error(`${LOG_PREFIX} failed to load status`, error);
      return;
    }

    let healthy = false;
    try {
      healthy = await this.health();
      if (!healthy) {
        console.warn(
          `${LOG_PREFIX} sidecar health check failed; jobs will retry until FACE_MASK_MAX_WAIT_MS`,
        );
      }
    } catch (error) {
      console.warn(`${LOG_PREFIX} sidecar health check failed`, error);
    }

    for (const status of stored) {
      const current = this.statuses.get(status.recordIndex);
      // load後にbeginRecording/noteChunkが状態を更新した場合はそちらを優先する。
      if (current === undefined || current !== status) continue;
      if (status.status === "pending" || status.status === "processing") {
        status.status = "pending";
        status.updatedAt = this.now();
        this.statuses.set(status.recordIndex, status);
        this.enqueueInMemory(status.recordIndex);
      } else if (status.status === "recording") {
        // 前回プロセスの録画状態。まだ録画中の可能性があるため即処理せず、
        // 通常のsettleに任せる。新しいチャンクが来ればタイマーは延長される。
        this.scheduleSettle(status.recordIndex);
      }
    }

    if (!healthy && this.config.backfillEnabled) {
      this.backfillDone = true;
      console.warn(
        `${LOG_PREFIX} startup backfill skipped: sidecar is not healthy`,
      );
    }
    void this.processNext();
  }

  async beginRecording(recordIndex: number): Promise<void> {
    if (!this.config.enabled) return;
    this.clearStatusTimer(recordIndex);
    const status = newStatus(recordIndex, "recording", this.now());
    this.statuses.set(recordIndex, status);
    await this.persist(status);
  }

  async finishRecording(recordIndex: number): Promise<void> {
    if (!this.config.enabled) return;
    this.scheduleSettle(recordIndex);
  }

  async noteChunk(recordIndex: number): Promise<void> {
    if (!this.config.enabled) return;
    const now = this.now();
    const current =
      this.statuses.get(recordIndex) ?? newStatus(recordIndex, "recording", now);
    current.lastChunkAt = now;
    current.updatedAt = now;
    current.total += 1;
    if (isTerminalStatus(current.status)) {
      current.status = "pending";
    }
    this.statuses.set(recordIndex, current);
    await this.persist(current);
    this.scheduleSettle(recordIndex);
  }

  /**
   * Redisへチャンクをpushする直前に呼ぶ。
   * 処理済みの録画に遅延チャンクが届いた場合、pushからnoteChunkまでの間に
   * 未処理JPEGが再生されないよう、先にrecordIndexをpendingへ戻す。
   */
  markChunkIncoming(recordIndex: number): void {
    if (!this.config.enabled) return;
    const now = this.now();
    const current = this.statuses.get(recordIndex);
    if (current === undefined) {
      this.statuses.set(recordIndex, newStatus(recordIndex, "pending", now));
      this.scheduleSettle(recordIndex);
      return;
    }
    if (!isTerminalStatus(current.status)) return;

    current.status = "pending";
    current.startedAt = now;
    current.updatedAt = now;
    this.statuses.set(recordIndex, current);
    // pushが失敗しても既存フレームを処理できるよう、先にsettleを予約する。
    this.scheduleSettle(recordIndex);
    void this.persist(current);
  }

  /**
   * 再生対象のrecordIndexが再生可能か返す。
   * 状態がない古い録画はキューに積み、今回は再生しない。
   */
  async ensurePlayable(recordIndex: number): Promise<boolean> {
    if (!this.config.enabled) return true;
    const status = this.statuses.get(recordIndex);
    if (!status) {
      // 起動時のstatus load完了前は、まだrecordingかもしれないindexを
      // 即処理しない。load完了後の再生要求で改めてキューに積む。
      if (!this.statusLoadCompleted) return false;
      await this.enqueue(recordIndex);
      return false;
    }
    return isTerminalStatus(status.status);
  }

  /**
   * recordIndex単位の再生可否。状態がない録画は未処理とみなす。
   */
  isBlocked(recordIndex: number | undefined): boolean {
    if (!this.config.enabled || recordIndex === undefined) return false;
    const status = this.statuses.get(recordIndex);
    if (!status) return true;
    return isBlockingStatus(status.status);
  }

  /**
   * 再生候補のエントリが白抜き済みかを返す。
   * recordIndexの状態だけでなく、エントリ自身のfaceMaskStatusも確認する。
   * 処理完了後に届いた遅延チャンクはfaceMaskStatusを持たないため、
   * ここでブロックして再処理キューへ回す。
   */
  isEntryBlocked(entry: FaceMaskEntry | null | undefined): boolean {
    if (!this.config.enabled) return false;
    if (!entry || entry.recordIndex === undefined || entry.recordIndex === null) {
      // recordIndexを持たない古いPLAYBACKデータは対象外。
      return false;
    }
    if (this.isBlocked(entry.recordIndex)) return true;
    return !isTerminalEntryStatus(entry.faceMaskStatus);
  }

  /**
   * 再生候補のエントリを再処理キューへ積む。
   * 状態がない場合は新規に処理し、terminal状態でも未処理エントリが
   * 残っていれば再スキャンする。録画中・処理中の状態には触れない。
   */
  async ensureEntryQueued(
    entry: FaceMaskEntry | null | undefined,
  ): Promise<void> {
    if (!this.config.enabled) return;
    if (!entry || entry.recordIndex === undefined || entry.recordIndex === null) {
      return;
    }
    const recordIndex = entry.recordIndex;
    const status = this.statuses.get(recordIndex);
    if (status === undefined) {
      if (!this.statusLoadCompleted) return;
      await this.enqueue(recordIndex);
      return;
    }
    if (!isTerminalStatus(status.status)) return;
    if (isTerminalEntryStatus(entry.faceMaskStatus)) return;
    // 処理完了後に残った未処理エントリは新しい処理として扱い、
    // 古い startedAt で即fail-openしないようにする。
    status.startedAt = this.now();
    status.updatedAt = this.now();
    this.statuses.set(recordIndex, status);
    await this.enqueue(recordIndex);
  }

  async retry(recordIndex: number): Promise<void> {
    if (!this.config.enabled) return;
    this.clearStatusTimer(recordIndex);
    this.retryTerminal.add(recordIndex);
    const current = this.statuses.get(recordIndex);
    const now = this.now();
    const status = current ?? newStatus(recordIndex, "pending", now);
    status.status = "pending";
    status.failedCount = 0;
    status.error = null;
    status.startedAt = now;
    status.updatedAt = now;
    this.statuses.set(recordIndex, status);
    await this.persist(status);
    this.enqueueInMemory(recordIndex);
    void this.processNext();
  }

  getStatus(recordIndex: number): FaceMaskRecordStatus | null {
    return this.statuses.get(recordIndex) ?? null;
  }

  listStatuses(): FaceMaskRecordStatus[] {
    return [...this.statuses.values()].sort(
      (a, b) => b.recordIndex - a.recordIndex,
    );
  }

  private scheduleSettle(recordIndex: number): void {
    this.clearStatusTimer(recordIndex);
    const timer = this.setTimer(() => {
      this.timers.delete(recordIndex);
      void this.enqueue(recordIndex);
    }, this.config.settleMs);
    this.timers.set(recordIndex, timer);
  }

  private scheduleRetry(recordIndex: number): void {
    this.clearStatusTimer(recordIndex);
    const timer = this.setTimer(() => {
      this.timers.delete(recordIndex);
      void this.enqueue(recordIndex);
    }, this.config.retryDelayMs);
    this.timers.set(recordIndex, timer);
  }

  private clearStatusTimer(recordIndex: number): void {
    const timer = this.timers.get(recordIndex);
    if (timer === undefined) return;
    this.clearTimer(timer);
    this.timers.delete(recordIndex);
  }

  private enqueueInMemory(recordIndex: number): void {
    if (!this.queue.includes(recordIndex)) this.queue.push(recordIndex);
  }

  private async enqueue(recordIndex: number): Promise<void> {
    if (!this.config.enabled) return;
    this.clearStatusTimer(recordIndex);
    const now = this.now();
    const current =
      this.statuses.get(recordIndex) ?? newStatus(recordIndex, "pending", now);
    current.status = "pending";
    current.updatedAt = now;
    if (current.startedAt === undefined) current.startedAt = now;
    this.statuses.set(recordIndex, current);
    await this.persist(current);
    this.enqueueInMemory(recordIndex);
    void this.processNext();
  }

  private async persist(status: FaceMaskRecordStatus): Promise<void> {
    try {
      await this.statusRepository.save(status);
    } catch (error) {
      console.error(`${LOG_PREFIX} failed to save status`, error);
    }
  }

  private async processNext(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      while (true) {
        const recordIndex = this.queue.shift();
        if (recordIndex !== undefined) {
          await this.process(recordIndex);
          continue;
        }
        if (!this.shouldRunBackfill()) break;
        try {
          const result = await this.backfill!.runBatch({
            limit: this.config.backfillBatch,
            shouldPause: () => this.queue.length > 0,
          });
          if (result.error) {
            console.error(`${LOG_PREFIX} backfill stopped: ${result.error}`);
            this.backfillDone = true;
            continue;
          }
          if (result.processed === 0 && !result.paused) {
            this.backfillDone = true;
            continue;
          }
          console.log(
            `${LOG_PREFIX} backfill batch processed=${result.processed} masked=${result.masked} noFace=${result.noFace} failed=${result.failed}${result.paused ? " paused" : ""}`,
          );
          // paused の場合はキューを優先するためループ先頭へ戻る。
        } catch (error) {
          console.error(`${LOG_PREFIX} backfill failed`, error);
          this.backfillDone = true;
        }
      }
    } finally {
      this.active = false;
    }
  }

  private shouldRunBackfill(): boolean {
    return (
      this.config.backfillEnabled &&
      !this.backfillDone &&
      this.backfill !== undefined
    );
  }

  private async pruneStatuses(): Promise<void> {
    const retention = this.config.statusRetention;
    if (!Number.isFinite(retention) || retention <= 0) return;
    const terminal = [...this.statuses.values()]
      .filter((status) => isTerminalStatus(status.status))
      .sort((a, b) => b.recordIndex - a.recordIndex);
    if (terminal.length <= retention) return;

    const keep = new Set(
      terminal.slice(0, retention).map((status) => status.recordIndex),
    );
    const removals: number[] = [];
    for (const status of terminal) {
      if (keep.has(status.recordIndex)) continue;
      this.statuses.delete(status.recordIndex);
      this.clearStatusTimer(status.recordIndex);
      removals.push(status.recordIndex);
    }
    await Promise.all(
      removals.map(async (recordIndex) => {
        try {
          await this.statusRepository.remove(recordIndex);
        } catch (error) {
          console.error(
            `${LOG_PREFIX} failed to remove old status ${recordIndex}`,
            error,
          );
        }
      }),
    );
  }

  private async process(recordIndex: number): Promise<void> {
    const now = this.now();
    const current =
      this.statuses.get(recordIndex) ?? newStatus(recordIndex, "pending", now);
    const forceTerminal = this.retryTerminal.delete(recordIndex);
    current.status = "processing";
    current.startedAt ??= now;
    current.updatedAt = now;
    current.processed = 0;
    current.masked = 0;
    current.noFace = 0;
    current.failedCount = 0;
    current.error = null;
    this.statuses.set(recordIndex, current);
    await this.persist(current);

    let entries: RecordStreamEntry[];
    try {
      entries = await this.getEntries("PLAYBACK", recordIndex);
    } catch (error) {
      current.error = error instanceof Error ? error.message : String(error);
      current.updatedAt = this.now();
      if (!this.isPastMaxWait(current)) {
        current.status = "pending";
        await this.persist(current);
        this.scheduleRetry(recordIndex);
      } else {
        console.warn(
          `${LOG_PREFIX} entry load kept failing; fail-open record ${recordIndex}`,
        );
        current.status = "failed";
        await this.persist(current);
        await this.pruneStatuses();
      }
      return;
    }

    current.total = entries.length;
    await this.persist(current);
    if (entries.length === 0) {
      current.status = "ready";
      current.updatedAt = this.now();
      await this.persist(current);
      await this.pruneStatuses();
      return;
    }

    const failed: RecordStreamEntry[] = [];
    let permanentFailure = false;
    let deadlineExceeded = false;
    for (let i = 0; i < entries.length; i++) {
      const item = entries[i];
      // 1レコードの処理が上限を超えたら、残りをfail-openにして終了する。
      if (this.isPastMaxWait(current)) {
        deadlineExceeded = true;
        current.error = "face mask processing exceeded max wait";
        for (let j = i; j < entries.length; j++) {
          const remaining = entries[j];
          if (!forceTerminal && remaining.entry.faceMaskStatus) {
            current.processed += 1;
            continue;
          }
          current.failedCount += 1;
          current.processed += 1;
          await this.markFailed(remaining);
        }
        break;
      }

      if (!forceTerminal && item.entry.faceMaskStatus) {
        current.processed += 1;
        continue;
      }

      const video = item.entry.video;
      if (
        typeof video !== "string" ||
        !video.startsWith(JPEG_PREFIX) ||
        video.length === JPEG_PREFIX.length
      ) {
        current.failedCount += 1;
        current.processed += 1;
        await this.markFailed(item);
        continue;
      }

      const metadataRotation = item.entry.faceRotation;
      // 古い録画は0度から毎回試す。前のフレームで採用した90/270を
      // 無条件に引き継ぐと、誤検出1回で以降の実顔を見逃すため。
      let rotation: FaceMaskRotation = metadataRotation ?? 0;
      let rotationSource: FaceMaskRecordStatus["rotationSource"] =
        metadataRotation !== undefined ? "metadata" : "auto";
      const autoCandidates: FaceMaskRotation[] =
        current.rotation === 270 ? [270, 90] : [90, 270];

      try {
        let result = await this.maskOne(
          video,
          rotation,
          `record-${recordIndex}-${item.position}`,
        );

        // 古い録画は faceRotation がない。0度で顔が取れない場合だけ
        // 90/270を試す。顔数だけで最初から選ぶと誤検出するため。
        if (
          this.config.rotationAuto &&
          result.facesDetected === 0 &&
          metadataRotation === undefined
        ) {
          for (const candidate of autoCandidates) {
            const detected = await this.maskOne(
              video,
              candidate,
              `record-${recordIndex}-${item.position}-detect-${candidate}`,
              true,
            );
            if (detected.facesDetected > 0) {
              rotation = candidate;
              rotationSource = "auto";
              result = await this.maskOne(
                video,
                candidate,
                `record-${recordIndex}-${item.position}-mask-${candidate}`,
              );
              break;
            }
          }
        }

        if (result.facesDetected > 0) {
          if (this.config.wireframeEnabled && result.masked) {
            if (result.wireframe === true) {
              // sidecar がワイヤーフレームを適用できた。次に未適用へ戻ったら
              // 再度警告できるようフラグをリセットする。
              this.wireframeWarningLogged = false;
            } else if (!this.wireframeWarningLogged) {
              this.wireframeWarningLogged = true;
              console.warn(
                `${LOG_PREFIX} sidecar did not apply the requested wireframe; plain mask will be stored`,
              );
            }
          }
          if (!result.masked || !result.imageBase64) {
            // 顔を検出したのにマスク画像がない状態をno_faceとして扱うと、
            // 顔が残ったまま再生可能になる。恒久エラーとしてfail-openする。
            throw new FaceMaskSidecarError(
              "MASK_MISSING",
              "sidecar detected a face but returned no mask",
              true,
            );
          }
          const updated = await this.updateVideo(
            "PLAYBACK",
            item.position,
            {
              recordIndex: item.entry.recordIndex,
              timestamp: item.entry.timestamp,
            },
            `${JPEG_PREFIX}${result.imageBase64}`,
            "masked",
          );
          if (updated !== "updated") {
            throw new Error(`redis update failed: ${updated}`);
          }
          current.masked += 1;
          current.rotation = rotation;
          current.rotationSource = rotationSource ?? "auto";
        } else {
          const updated = await this.updateVideo(
            "PLAYBACK",
            item.position,
            {
              recordIndex: item.entry.recordIndex,
              timestamp: item.entry.timestamp,
            },
            video,
            "no_face",
          );
          if (updated !== "updated") {
            throw new Error(`redis update failed: ${updated}`);
          }
          current.noFace += 1;
          current.rotation = rotation;
          current.rotationSource = rotationSource ?? "auto";
        }
        current.processed += 1;
      } catch (error) {
        current.failedCount += 1;
        current.processed += 1;
        current.error = error instanceof Error ? error.message : String(error);
        if (error instanceof FaceMaskSidecarError && error.permanent) {
          // 同じ入力を再試行しても成功しないエラーは、その場でfail-openにする。
          permanentFailure = true;
          await this.markFailed(item);
        } else {
          failed.push(item);
        }
      }
      current.updatedAt = this.now();
      await this.persist(current);
    }

    const elapsed = this.now() - (current.startedAt ?? this.now());
    if (
      failed.length > 0 &&
      !deadlineExceeded &&
      elapsed < this.config.maxWaitMs
    ) {
      current.status = "pending";
      current.updatedAt = this.now();
      await this.persist(current);
      this.scheduleRetry(recordIndex);
      return;
    }

    if (failed.length > 0) {
      for (const item of failed) {
        await this.markFailed(item);
      }
    }
    current.status =
      failed.length > 0 || permanentFailure || deadlineExceeded
        ? "failed"
        : "ready";
    current.updatedAt = this.now();
    await this.persist(current);
    await this.pruneStatuses();
  }

  private isPastMaxWait(status: FaceMaskRecordStatus): boolean {
    if (status.startedAt === undefined) return false;
    return this.now() - status.startedAt >= this.config.maxWaitMs;
  }

  private async markFailed(item: RecordStreamEntry): Promise<void> {
    try {
      await this.updateVideo(
        "PLAYBACK",
        item.position,
        {
          recordIndex: item.entry.recordIndex,
          timestamp: item.entry.timestamp,
        },
        item.entry.video,
        "failed",
      );
    } catch (error) {
      console.error(`${LOG_PREFIX} failed to mark entry failed`, error);
    }
  }

  private async maskOne(
    video: string,
    rotation: FaceMaskRotation,
    requestId: string,
    detectOnly = false,
  ): Promise<FaceMaskSidecarResult> {
    const base64 = video.slice(JPEG_PREFIX.length);
    return this.sidecar.mask({
      base64,
      rotation,
      requestId,
      detectOnly,
      upperArchInset: this.config.upperArchInset,
      jpegQuality: this.config.jpegQuality,
      wireframe: this.config.wireframeEnabled,
    });
  }
}
