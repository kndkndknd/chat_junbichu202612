import { describe, expect, test, vi } from "vitest";
import type { Request, Response } from "express";
import { createFaceMaskStatusHandlers } from "../../src/faceMask/statusRoute";
import type { FaceMaskRecordStatus } from "../../src/faceMask/types";

const status = (recordIndex: number, statusValue: FaceMaskRecordStatus["status"]): FaceMaskRecordStatus => ({
  recordIndex,
  status: statusValue,
  total: 30,
  processed: 30,
  masked: 30,
  noFace: 0,
  failedCount: 0,
});

const makeRes = () => {
  const res = {
    status: vi.fn(),
    json: vi.fn(),
    set: vi.fn(),
  };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  res.set.mockReturnValue(res);
  return res as unknown as Response & typeof res;
};

const makeReq = (
  overrides: Partial<Request> = {},
): Request =>
  ({
    get: vi.fn(() => undefined),
    params: {},
    ...overrides,
  }) as unknown as Request;

describe("face-mask status handlers", () => {
  const handlers = createFaceMaskStatusHandlers({
    authToken: "secret",
    listStatuses: () => [status(2, "processing"), status(1, "ready")],
    getStatus: (index) => (index === 1 ? status(1, "ready") : null),
    retry: vi.fn(async () => undefined),
    health: vi.fn(async () => true),
  });

  test("トークン未指定は401", () => {
    const res = makeRes();
    handlers.list(makeReq(), res);

    expect(res.status).toHaveBeenCalledWith(401);
  });

  test("sidecar health を返す", async () => {
    const req = makeReq({
      get: vi.fn(() => "Bearer secret") as unknown as Request["get"],
    });
    const res = makeRes();
    await handlers.health(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      ok: true,
      enabled: false,
      sidecarHealthy: true,
    });
  });

  test("一覧を返す", () => {
    const req = makeReq({
      get: vi.fn(() => "Bearer secret") as unknown as Request["get"],
    });
    const res = makeRes();
    handlers.list(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      ok: true,
      records: [status(2, "processing"), status(1, "ready")],
    });
  });

  test("recordIndex の状態を返す", () => {
    const req = makeReq({
      get: vi.fn(() => "Bearer secret") as unknown as Request["get"],
      params: { recordIndex: "1" },
    });
    const res = makeRes();
    handlers.get(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      ok: true,
      record: status(1, "ready"),
    });
  });

  test("存在しない recordIndex は404", () => {
    const req = makeReq({
      get: vi.fn(() => "Bearer secret") as unknown as Request["get"],
      params: { recordIndex: "9" },
    });
    const res = makeRes();
    handlers.get(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  test("retry は202を返す", async () => {
    const retry = vi.fn(async () => undefined);
    const localHandlers = createFaceMaskStatusHandlers({
      authToken: "secret",
      listStatuses: () => [],
      getStatus: () => status(3, "pending"),
      retry,
      health: vi.fn(async () => true),
    });
    const req = makeReq({
      get: vi.fn(() => "Bearer secret") as unknown as Request["get"],
      params: { recordIndex: "3" },
    });
    const res = makeRes();

    await localHandlers.retry(req, res);

    expect(retry).toHaveBeenCalledWith(3);
    expect(res.status).toHaveBeenCalledWith(202);
  });
});
