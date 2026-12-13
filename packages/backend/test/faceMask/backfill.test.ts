import { describe, expect, test, vi } from "vitest";
import {
  runFaceMaskBackfillBatch,
  type FaceMaskBackfillCollection,
  type FaceMaskBackfillDocument,
} from "../../src/faceMask/backfill";
import { FaceMaskSidecarError } from "../../src/faceMask/sidecarClient";

const JPEG = "data:image/jpeg;base64,AAAA";

const makeCollection = (documents: FaceMaskBackfillDocument[]) => {
  const updateOne = vi.fn(async () => ({}));
  const toArray = vi.fn(async () => documents);
  const limit = vi.fn((count: number) => ({
    toArray: async () => documents.slice(0, count),
  }));
  const sort = vi.fn(() => ({ limit }));
  const find = vi.fn(() => ({ sort }));
  const collection = {
    find,
    updateOne,
  } as unknown as FaceMaskBackfillCollection;
  return { collection, find, updateOne, limit };
};

const makeSidecar = (mask: ReturnType<typeof vi.fn>) => ({ mask });

describe("runFaceMaskBackfillBatch", () => {
  test("顔を検出した画像をmaskedで更新する", async () => {
    const { collection, updateOne } = makeCollection([
      {
        _id: "doc-1",
        video: JPEG,
        recordIndex: 1,
        timestamp: 1000,
        faceRotation: 0,
      },
    ]);
    const mask = vi.fn(async (input: { rotation: number }) => ({
      facesDetected: 1,
      masked: true,
      imageBase64: "BBBB",
      rotationUsed: input.rotation,
      processingMs: 1,
    }));

    const result = await runFaceMaskBackfillBatch(
      collection,
      makeSidecar(mask),
      {
        limit: 10,
        rotationAuto: true,
        upperArchInset: 0.2,
        jpegQuality: 90,
      },
    );

    expect(mask).toHaveBeenCalledWith(
      expect.objectContaining({
        base64: "AAAA",
        rotation: 0,
        upperArchInset: 0.2,
        jpegQuality: 90,
      }),
    );
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "doc-1" },
      {
        $set: expect.objectContaining({
          video: "data:image/jpeg;base64,BBBB",
          faceMasked: true,
          faceMaskStatus: "masked",
          faceMaskRotation: 0,
        }),
      },
    );
    expect(result).toMatchObject({ processed: 1, masked: 1, noFace: 0 });
  });

  test("wireframe オプションを sidecar に渡す", async () => {
    const { collection } = makeCollection([
      {
        _id: "doc-wireframe",
        video: JPEG,
        timestamp: 1000,
        faceRotation: 0,
      },
    ]);
    const mask = vi.fn(async (input: { rotation: number }) => ({
      facesDetected: 1,
      masked: true,
      wireframe: true,
      imageBase64: "BBBB",
      rotationUsed: input.rotation,
      processingMs: 1,
    }));

    await runFaceMaskBackfillBatch(collection, makeSidecar(mask), {
      limit: 10,
      rotationAuto: true,
      upperArchInset: 0.2,
      jpegQuality: 90,
      wireframe: true,
    });

    expect(mask).toHaveBeenCalledWith(
      expect.objectContaining({ wireframe: true }),
    );
  });

  test("古い録画は0度で顔が取れない場合だけ90/270を試す", async () => {
    const { collection, updateOne } = makeCollection([
      {
        _id: "doc-2",
        video: JPEG,
        timestamp: 1000,
      },
    ]);
    const mask = vi.fn(async (input: { rotation: number }) => ({
      facesDetected: 0,
      masked: false,
      rotationUsed: input.rotation,
      processingMs: 1,
    }));

    const result = await runFaceMaskBackfillBatch(
      collection,
      makeSidecar(mask),
      {
        limit: 10,
        rotationAuto: true,
        upperArchInset: 0.2,
        jpegQuality: 90,
      },
    );

    expect(mask.mock.calls.map(([input]) => input.rotation)).toEqual([
      0, 90, 270,
    ]);
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "doc-2" },
      {
        $set: expect.objectContaining({
          faceMaskStatus: "no_face",
          faceMaskRotation: 270,
        }),
      },
    );
    expect(result).toMatchObject({ processed: 1, noFace: 1 });
  });

  test("rotationAuto=false のときはmetadataの回転だけを使う", async () => {
    const { collection } = makeCollection([
      {
        _id: "doc-3",
        video: JPEG,
        timestamp: 1000,
      },
    ]);
    const mask = vi.fn(async (input: { rotation: number }) => ({
      facesDetected: 0,
      masked: false,
      rotationUsed: input.rotation,
      processingMs: 1,
    }));

    await runFaceMaskBackfillBatch(collection, makeSidecar(mask), {
      limit: 10,
      rotationAuto: false,
      upperArchInset: 0.2,
      jpegQuality: 90,
    });

    expect(mask).toHaveBeenCalledTimes(1);
    expect(mask).toHaveBeenCalledWith(
      expect.objectContaining({ rotation: 0 }),
    );
  });

  test("sidecarエラー時はドキュメントを変更せずerrorを返す", async () => {
    const { collection, updateOne } = makeCollection([
      {
        _id: "doc-4",
        video: JPEG,
        timestamp: 1000,
      },
    ]);
    const mask = vi.fn(async () => {
      throw new Error("sidecar down");
    });

    const result = await runFaceMaskBackfillBatch(
      collection,
      makeSidecar(mask),
      {
        limit: 10,
        rotationAuto: true,
        upperArchInset: 0.2,
        jpegQuality: 90,
      },
    );

    expect(updateOne).not.toHaveBeenCalled();
    expect(result.error).toBe("sidecar down");
  });

  test("不正なvideoはfailedとして記録する", async () => {
    const { collection, updateOne } = makeCollection([
      {
        _id: "doc-5",
        video: "not-a-jpeg",
        timestamp: 1000,
      },
    ]);
    const mask = vi.fn();

    const result = await runFaceMaskBackfillBatch(
      collection,
      makeSidecar(mask),
      {
        limit: 10,
        rotationAuto: true,
        upperArchInset: 0.2,
        jpegQuality: 90,
      },
    );

    expect(mask).not.toHaveBeenCalled();
    expect(updateOne).toHaveBeenCalledWith(
      { _id: "doc-5" },
      {
        $set: expect.objectContaining({
          faceMaskStatus: "failed",
          faceMaskRotation: 0,
        }),
      },
    );
    expect(result).toMatchObject({ processed: 1, failed: 1 });
  });

  test("shouldPause が true なら次のドキュメントを処理しない", async () => {
    const { collection } = makeCollection([
      { _id: "doc-6", video: JPEG, timestamp: 1 },
      { _id: "doc-7", video: JPEG, timestamp: 2 },
    ]);
    const mask = vi.fn(async (input: { rotation: number }) => ({
      facesDetected: 1,
      masked: true,
      imageBase64: "BBBB",
      rotationUsed: input.rotation,
      processingMs: 1,
    }));
    let calls = 0;

    const result = await runFaceMaskBackfillBatch(
      collection,
      makeSidecar(mask),
      {
        limit: 10,
        rotationAuto: true,
        upperArchInset: 0.2,
        jpegQuality: 90,
        shouldPause: () => ++calls > 1,
      },
    );

    expect(mask).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ processed: 1, paused: true });
  });

  test("恒久エラーはfailedにして次のドキュメントへ進む", async () => {
    const { collection, updateOne } = makeCollection([
      { _id: "doc-a", video: JPEG, timestamp: 1 },
      { _id: "doc-b", video: JPEG, timestamp: 2, faceRotation: 0 },
    ]);
    const mask = vi
      .fn()
      .mockRejectedValueOnce(
        new FaceMaskSidecarError("DECODE_FAILED", "bad image", true),
      )
      .mockResolvedValueOnce({
        facesDetected: 0,
        masked: false,
        rotationUsed: 0,
        processingMs: 1,
      });

    const result = await runFaceMaskBackfillBatch(
      collection,
      makeSidecar(mask),
      {
        limit: 10,
        rotationAuto: true,
        upperArchInset: 0.2,
        jpegQuality: 90,
      },
    );

    expect(mask).toHaveBeenCalledTimes(2);
    expect(updateOne).toHaveBeenNthCalledWith(
      1,
      { _id: "doc-a" },
      {
        $set: expect.objectContaining({ faceMaskStatus: "failed" }),
      },
    );
    expect(updateOne).toHaveBeenNthCalledWith(
      2,
      { _id: "doc-b" },
      {
        $set: expect.objectContaining({ faceMaskStatus: "no_face" }),
      },
    );
    expect(result).toMatchObject({
      processed: 2,
      failed: 1,
      noFace: 1,
    });
  });

  test("顔検出なのにmasked=falseならno_faceにせずfailedにする", async () => {
    const { collection, updateOne } = makeCollection([
      { _id: "doc-c", video: JPEG, timestamp: 1, faceRotation: 0 },
    ]);
    const mask = vi.fn(async () => ({
      facesDetected: 1,
      masked: false,
      rotationUsed: 0,
      processingMs: 1,
    }));

    const result = await runFaceMaskBackfillBatch(
      collection,
      makeSidecar(mask),
      {
        limit: 10,
        rotationAuto: true,
        upperArchInset: 0.2,
        jpegQuality: 90,
      },
    );

    expect(updateOne).toHaveBeenCalledWith(
      { _id: "doc-c" },
      {
        $set: expect.objectContaining({ faceMaskStatus: "failed" }),
      },
    );
    expect(result).toMatchObject({
      processed: 1,
      failed: 1,
      noFace: 0,
    });
  });
});
