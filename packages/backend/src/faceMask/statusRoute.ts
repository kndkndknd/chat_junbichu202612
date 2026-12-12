import { timingSafeEqual } from "crypto";
import type { Request, Response } from "express";
import { faceMaskConfig, faceMaskService } from "./index";
import type { FaceMaskRecordStatus } from "./types";

type FaceMaskStatusDependencies = {
  authToken: string | null;
  listStatuses: () => FaceMaskRecordStatus[];
  getStatus: (recordIndex: number) => FaceMaskRecordStatus | null;
  retry: (recordIndex: number) => Promise<void>;
  health: () => Promise<boolean>;
};

const defaultDependencies: FaceMaskStatusDependencies = {
  authToken: faceMaskConfig.apiToken,
  listStatuses: () => faceMaskService.listStatuses(),
  getStatus: (recordIndex) => faceMaskService.getStatus(recordIndex),
  retry: (recordIndex) => faceMaskService.retry(recordIndex),
  health: () => faceMaskService.health(),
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

const sendJson = (res: Response, status: number, body: unknown): void => {
  res.set("Cache-Control", "no-store");
  res.status(status).json(body);
};

const authorize = (
  req: Request,
  res: Response,
  dependencies: FaceMaskStatusDependencies,
): boolean => {
  if (!dependencies.authToken) {
    sendJson(res, 503, {
      ok: false,
      error: {
        code: "AUTH_NOT_CONFIGURED",
        message: "FACE_MASK_API_TOKEN is not configured",
      },
    });
    return false;
  }
  const token = readBearerToken(req);
  if (!token || !tokenMatches(token, dependencies.authToken)) {
    sendJson(res, 401, {
      ok: false,
      error: {
        code: "UNAUTHORIZED",
        message: "a valid bearer token is required",
      },
    });
    return false;
  }
  return true;
};

const parseRecordIndex = (value: string): number | null => {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

export const createFaceMaskStatusHandlers = (
  dependencies: FaceMaskStatusDependencies = defaultDependencies,
) => ({
  list: (req: Request, res: Response): void => {
    if (!authorize(req, res, dependencies)) return;
    sendJson(res, 200, {
      ok: true,
      records: dependencies.listStatuses(),
    });
  },

  health: async (req: Request, res: Response): Promise<void> => {
    if (!authorize(req, res, dependencies)) return;
    const sidecarHealthy = await dependencies.health();
    sendJson(res, 200, {
      ok: true,
      enabled: faceMaskConfig.enabled,
      sidecarHealthy,
    });
  },

  get: (req: Request, res: Response): void => {
    if (!authorize(req, res, dependencies)) return;
    const recordIndex = parseRecordIndex(req.params.recordIndex ?? "");
    if (recordIndex === null) {
      sendJson(res, 400, {
        ok: false,
        error: { code: "INVALID_REQUEST", message: "invalid recordIndex" },
      });
      return;
    }
    const status = dependencies.getStatus(recordIndex);
    if (!status) {
      sendJson(res, 404, {
        ok: false,
        error: { code: "NOT_FOUND", message: "recordIndex was not found" },
      });
      return;
    }
    sendJson(res, 200, { ok: true, record: status });
  },

  retry: async (req: Request, res: Response): Promise<void> => {
    if (!authorize(req, res, dependencies)) return;
    const recordIndex = parseRecordIndex(req.params.recordIndex ?? "");
    if (recordIndex === null) {
      sendJson(res, 400, {
        ok: false,
        error: { code: "INVALID_REQUEST", message: "invalid recordIndex" },
      });
      return;
    }
    try {
      await dependencies.retry(recordIndex);
      sendJson(res, 202, {
        ok: true,
        recordIndex,
        record: dependencies.getStatus(recordIndex),
      });
    } catch (error) {
      console.error("[faceMaskStatus] retry failed", error);
      sendJson(res, 500, {
        ok: false,
        error: { code: "INTERNAL_ERROR", message: "retry failed" },
      });
    }
  },
});

export const faceMaskStatusHandlers = createFaceMaskStatusHandlers();
