import { beforeEach, describe, expect, test, vi } from "vitest";

const { axiosMock } = vi.hoisted(() => ({
  axiosMock: {
    get: vi.fn(),
    post: vi.fn(),
    isAxiosError: vi.fn(
      (value: unknown) =>
        typeof value === "object" &&
        value !== null &&
        (value as { isAxiosError?: boolean }).isAxiosError === true,
    ),
  },
}));

vi.mock("axios", () => ({ default: axiosMock }));

import { FaceMaskSidecarClient } from "../../src/faceMask/sidecarClient";

const input = {
  base64: "AAAA",
  rotation: 0 as const,
  requestId: "test-1",
};

describe("FaceMaskSidecarClient", () => {
  let client: FaceMaskSidecarClient;

  beforeEach(() => {
    vi.clearAllMocks();
    axiosMock.post.mockReset();
    client = new FaceMaskSidecarClient("http://sidecar", null, 1000);
  });

  test("4xxは恒久エラーとしてコードを保持する", async () => {
    axiosMock.post.mockRejectedValue({
      isAxiosError: true,
      code: "ERR_BAD_REQUEST",
      message: "Request failed with status code 422",
      response: {
        status: 422,
        data: {
          error: { code: "DECODE_FAILED", message: "bad image" },
        },
      },
    });

    await expect(client.mask(input)).rejects.toMatchObject({
      code: "DECODE_FAILED",
      permanent: true,
    });
  });

  test("5xxとネットワークエラーは再試行対象にする", async () => {
    axiosMock.post.mockRejectedValueOnce({
      isAxiosError: true,
      code: "ERR_BAD_RESPONSE",
      message: "server error",
      response: { status: 500, data: {} },
    });
    await expect(client.mask(input)).rejects.toMatchObject({
      code: "SIDECAR_UNAVAILABLE",
      permanent: false,
    });

    axiosMock.post.mockRejectedValueOnce({
      isAxiosError: true,
      code: "ECONNREFUSED",
      message: "connect ECONNREFUSED",
    });
    await expect(client.mask(input)).rejects.toMatchObject({
      code: "SIDECAR_UNAVAILABLE",
      permanent: false,
    });
  });

  test("401/403/404は画像ごとの恒久エラーにしない", async () => {
    axiosMock.post.mockRejectedValue({
      isAxiosError: true,
      code: "ERR_BAD_REQUEST",
      message: "unauthorized",
      response: {
        status: 401,
        data: { error: { code: "UNAUTHORIZED", message: "token required" } },
      },
    });

    await expect(client.mask(input)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      permanent: false,
    });
  });

  test("成功レスポンスを結果へ変換する", async () => {
    axiosMock.post.mockResolvedValue({
      status: 200,
      data: {
        ok: true,
        protocolVersion: 1,
        facesDetected: 1,
        masked: true,
        image: {
          mimeType: "image/jpeg",
          base64: "BBBB",
          width: 640,
          height: 360,
        },
        rotationUsed: 0,
        processingMs: 12.5,
      },
    });

    await expect(client.mask(input)).resolves.toMatchObject({
      facesDetected: 1,
      masked: true,
      imageBase64: "BBBB",
      width: 640,
      height: 360,
    });
  });

  test("wireframe指定をsidecarのoptionsへ送り、応答値を保持する", async () => {
    axiosMock.post.mockResolvedValue({
      status: 200,
      data: {
        ok: true,
        protocolVersion: 1,
        facesDetected: 1,
        masked: true,
        wireframe: true,
        image: {
          mimeType: "image/jpeg",
          base64: "CCCC",
          width: 640,
          height: 360,
        },
        rotationUsed: 0,
        processingMs: 12.5,
      },
    });

    await expect(
      client.mask({ ...input, wireframe: true }),
    ).resolves.toMatchObject({
      masked: true,
      wireframe: true,
    });

    expect(axiosMock.post).toHaveBeenCalledWith(
      "http://sidecar/v1/mask",
      expect.objectContaining({
        options: expect.objectContaining({ wireframe: true }),
      }),
      expect.anything(),
    );
  });

  test("wireframe未指定ならoptionsへ含めない", async () => {
    axiosMock.post.mockResolvedValue({
      status: 200,
      data: {
        ok: true,
        protocolVersion: 1,
        facesDetected: 0,
        masked: false,
        rotationUsed: 0,
        processingMs: 1,
      },
    });

    await client.mask(input);

    const body = axiosMock.post.mock.calls[0][1] as {
      options: Record<string, unknown>;
    };
    expect(body.options).not.toHaveProperty("wireframe");
  });
});
