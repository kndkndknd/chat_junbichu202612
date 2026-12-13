export type FaceMaskConfig = {
  enabled: boolean;
  sidecarUrl: string;
  sidecarToken: string | null;
  apiToken: string | null;
  timeoutMs: number;
  settleMs: number;
  maxWaitMs: number;
  retryDelayMs: number;
  jpegQuality: number;
  upperArchInset: number;
  wireframeEnabled: boolean;
  statusRetention: number;
  rotationAuto: boolean;
  backfillEnabled: boolean;
  backfillBatch: number;
};

const parsePositiveInteger = (value: string | undefined, fallback: number): number => {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parseNumber = (value: string | undefined, fallback: number): number => {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const parseBoolean = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined || value.trim() === "") return fallback;
  return value.trim().toLowerCase() === "true";
};

/**
 * 環境変数からRECORD白抜き設定を読み出す。
 * .env の読み込み後に呼ばれることを前提にする。
 */
export const loadFaceMaskConfig = (
  env: NodeJS.ProcessEnv = process.env,
): FaceMaskConfig => ({
  enabled: (env.FACE_MASK_ENABLED ?? "false").toLowerCase() === "true",
  sidecarUrl: (env.FACE_MASK_SIDECAR_URL ?? "http://127.0.0.1:8091").replace(/\/+$/, ""),
  sidecarToken: env.FACE_MASK_SIDECAR_TOKEN?.trim() || null,
  apiToken: env.FACE_MASK_API_TOKEN?.trim() || null,
  timeoutMs: parsePositiveInteger(env.FACE_MASK_TIMEOUT_MS, 10_000),
  settleMs: parsePositiveInteger(env.FACE_MASK_SETTLE_MS, 3_000),
  maxWaitMs: parsePositiveInteger(env.FACE_MASK_MAX_WAIT_MS, 60 * 60 * 1000),
  retryDelayMs: parsePositiveInteger(env.FACE_MASK_RETRY_DELAY_MS, 30_000),
  jpegQuality: Math.min(
    100,
    Math.max(1, parsePositiveInteger(env.FACE_MASK_JPEG_QUALITY, 90)),
  ),
  upperArchInset: Math.min(
    0.45,
    Math.max(0, parseNumber(env.FACE_MASK_UPPER_ARCH_INSET, 0.2)),
  ),
  wireframeEnabled: parseBoolean(env.FACE_MASK_WIREFRAME_ENABLED, false),
  statusRetention: parsePositiveInteger(env.FACE_MASK_STATUS_RETENTION, 200),
  rotationAuto: parseBoolean(env.FACE_MASK_ROTATION_AUTO, true),
  backfillEnabled: parseBoolean(env.FACE_MASK_BACKFILL_ENABLED, false),
  backfillBatch: parsePositiveInteger(env.FACE_MASK_BACKFILL_BATCH, 100),
});
