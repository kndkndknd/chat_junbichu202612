import { randomUUID, timingSafeEqual } from "crypto";
import type { Request, Response } from "express";
import { RemoveFaceImageError } from "./errors";
import { removeFaceImageConfig, removeFaceImageService } from "./index";
import { getLatestChatSnapshot } from "./snapshotRepository";
import type {
  ChatSnapshot,
  RemoveFaceImageInput,
  RemoveFaceImageResult,
} from "./types";

type FaceMaskDependencies = {
  maxBase64Bytes: number;
  authToken: string | null;
  getSnapshot: (maxBase64Bytes: number) => Promise<ChatSnapshot>;
  maskImage: (input: RemoveFaceImageInput) => Promise<RemoveFaceImageResult>;
  rateLimit: (key: string) => boolean;
};

const RATE_LIMIT_WINDOW_MS = 60_000;

// IP/トークン単位の簡易レート制限。外部ライブラリを増やさず、
// face-mask の Swift 起動を無制限に叩けないようにする。
const createRateLimiter = (limitPerMinute: number): ((key: string) => boolean) => {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    // 古いエントリを時々掃除して Map の肥大化を防ぐ。
    if (buckets.size > 1024) {
      for (const [bucketKey, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(bucketKey);
      }
    }
    const bucket = buckets.get(key);
    if (bucket === undefined || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
      return true;
    }
    if (bucket.count >= limitPerMinute) return false;
    bucket.count += 1;
    return true;
  };
};

const defaultDependencies: FaceMaskDependencies = {
  maxBase64Bytes: removeFaceImageConfig.maxBase64Bytes,
  authToken: removeFaceImageConfig.authToken,
  getSnapshot: getLatestChatSnapshot,
  maskImage: (input) => removeFaceImageService.maskImage(input),
  rateLimit: createRateLimiter(removeFaceImageConfig.rateLimitPerMinute),
};

const readBearerToken = (req: Request): string => {
  const header = req.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return "";
  return header.slice("Bearer ".length).trim();
};

const tokenMatches = (actual: string, expected: string): boolean => {
  const actualBuffer = Buffer.from(actual, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (actualBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actualBuffer, expectedBuffer);
};

const sendError = (
  res: Response,
  status: number,
  requestId: string,
  code: string,
  message: string,
  retryAfterSeconds?: number,
): void => {
  res.set("Cache-Control", "no-store");
  if (retryAfterSeconds !== undefined) {
    res.set("Retry-After", String(retryAfterSeconds));
  }
  res.status(status).json({
    ok: false,
    requestId,
    error: { code, message },
  });
};

export const createFaceMaskHandler = (
  dependencies: FaceMaskDependencies = defaultDependencies,
) => async (req: Request, res: Response): Promise<void> => {
  let requestId: string = randomUUID();

  try {
    // トークン未設定のまま無認証で公開しない。有効化時は必須。
    if (!dependencies.authToken) {
      throw new RemoveFaceImageError(
        "AUTH_NOT_CONFIGURED",
        "REMOVE_FACE_TOKEN is not configured",
      );
    }

    const token = readBearerToken(req);
    if (token === "" || !tokenMatches(token, dependencies.authToken)) {
      sendError(
        res,
        401,
        requestId,
        "UNAUTHORIZED",
        "a valid bearer token is required",
      );
      return;
    }

    const clientKey = req.ip || req.socket?.remoteAddress || "unknown";
    if (!dependencies.rateLimit(clientKey)) {
      sendError(
        res,
        429,
        requestId,
        "RATE_LIMITED",
        "too many face-mask requests",
        Math.ceil(RATE_LIMIT_WINDOW_MS / 1000),
      );
      return;
    }

    const body = req.body;
    if (
      body !== undefined &&
      (body === null || typeof body !== "object" || Array.isArray(body))
    ) {
      throw new RemoveFaceImageError(
        "INVALID_REQUEST",
        "request body must be a JSON object",
      );
    }

    const rawRequestId = (body as Record<string, unknown> | undefined)?.requestId;
    if (rawRequestId !== undefined) {
      if (
        typeof rawRequestId !== "string" ||
        rawRequestId.length === 0 ||
        rawRequestId.length > 128
      ) {
        throw new RemoveFaceImageError(
          "INVALID_REQUEST",
          "requestId must be between 1 and 128 characters",
        );
      }
      requestId = rawRequestId;
    }

    res.set("Cache-Control", "no-store");
    const snapshot = await dependencies.getSnapshot(dependencies.maxBase64Bytes);
    const result = await dependencies.maskImage({
      base64: snapshot.base64,
      mimeType: snapshot.mimeType,
      requestId,
    });

    res.status(200).json({
      ok: true,
      requestId: result.requestId,
      image: {
        mimeType: result.mimeType,
        base64: result.base64,
        width: result.width,
        height: result.height,
      },
      facesDetected: result.facesDetected,
      processingMs: result.processingMs,
      snapshotTimestamp: snapshot.timestamp,
    });
  } catch (error) {
    const known =
      error instanceof RemoveFaceImageError
        ? error
        : new RemoveFaceImageError(
            "INTERNAL_ERROR",
            "internal remove-faces error",
          );
    if (!(error instanceof RemoveFaceImageError)) {
      console.error(
        `[face-mask] requestId=${requestId} unexpected error`,
        error,
      );
    }
    if (!res.headersSent) {
      sendError(
        res,
        known.httpStatus,
        requestId,
        known.code,
        known.message,
      );
    }
  }
};

export const faceMaskHandler = createFaceMaskHandler();
