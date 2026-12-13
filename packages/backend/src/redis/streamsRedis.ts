import { redis } from "./client";
import { buffStateType } from "../../../../types";

const KEYS_SET = "streams:keys";

export type RecordStreamEntry = {
  position: number;
  raw: string;
  entry: buffStateType;
};

// PLAYBACK は長時間運用で無制限に増える。古い録画を捨てる上限を設ける。
// 30チャンク = 1セッションなので、既定 3000 は約100セッション分。
const parsedPlaybackMax = Number.parseInt(
  process.env.PLAYBACK_MAX_CHUNKS ?? "",
  10,
);
export const MAX_PLAYBACK_CHUNKS =
  Number.isFinite(parsedPlaybackMax) && parsedPlaybackMax > 0
    ? parsedPlaybackMax
    : 3_000;

const trimPlayback = async (name: string): Promise<void> => {
  if (name !== "PLAYBACK") return;
  await redis.ltrim(buffKey(name), -MAX_PLAYBACK_CHUNKS, -1);
};

export function buffKey(name: string) {
  return `streams:${name}:buff`;
}
export function indexKey(name: string) {
  return `streams:${name}:index`;
}
export function recordCursorKey(name: string, recordIndex: number) {
  return `streams:${name}:recordCursor:${recordIndex}`;
}

export function serializeStream(buff: buffStateType): string {
  const audioB64 = Buffer.from(buff.audio).toString("base64");
  return JSON.stringify({
    source: buff.source,
    audio: audioB64,
    video: buff.video,
    bufferSize: buff.bufferSize,
    duration: buff.duration,
    from: buff.from,
    floating: buff.floating,
    filter: buff.filter,
    timestamp: buff.timestamp,
    recordIndex: buff.recordIndex,
    id: buff.id,
    faceRotation: buff.faceRotation,
    faceMaskStatus: buff.faceMaskStatus,
    faceMaskedAt: buff.faceMaskedAt,
    faceMaskVersion: buff.faceMaskVersion,
  });
}

export function deserializeStream(raw: string): buffStateType {
  const obj = JSON.parse(raw);
  const buf = Buffer.from(obj.audio, "base64");
  return {
    source: obj.source,
    audio: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
    video: obj.video,
    bufferSize: obj.bufferSize,
    duration: obj.duration,
    from: obj.from,
    floating: obj.floating,
    filter: obj.filter,
    timestamp: obj.timestamp,
    recordIndex: obj.recordIndex,
    id: obj.id,
    faceRotation: obj.faceRotation,
    faceMaskStatus: obj.faceMaskStatus,
    faceMaskedAt: obj.faceMaskedAt,
    faceMaskVersion: obj.faceMaskVersion,
  };
}

export const streamsRedis = {
  async hasKey(name: string): Promise<boolean> {
    return (await redis.sismember(KEYS_SET, name)) === 1;
  },

  async getAllKeys(): Promise<string[]> {
    return redis.smembers(KEYS_SET);
  },

  async initKey(name: string): Promise<void> {
    await redis.sadd(KEYS_SET, name);
    if ((await redis.exists(indexKey(name))) === 0) {
      await redis.set(indexKey(name), 0);
    }
  },

  async push(name: string, buff: buffStateType): Promise<void> {
    const withTs = buff.timestamp !== undefined ? buff : { ...buff, timestamp: Date.now() };
    await redis.rpush(buffKey(name), serializeStream(withTs));
    await trimPlayback(name);
  },

  async pushBatch(name: string, buffs: buffStateType[]): Promise<void> {
    if (buffs.length === 0) return;
    const now = Date.now();
    await redis.rpush(
      buffKey(name),
      ...buffs.map((b) =>
        serializeStream(b.timestamp !== undefined ? b : { ...b, timestamp: now }),
      ),
    );
    await trimPlayback(name);
  },

  async get(name: string, index: number): Promise<buffStateType | null> {
    const raw = await redis.lindex(buffKey(name), index);
    return raw !== null ? deserializeStream(raw) : null;
  },

  async getLength(name: string): Promise<number> {
    return redis.llen(buffKey(name));
  },

  async shift(name: string): Promise<buffStateType | null> {
    const raw = await redis.lpop(buffKey(name));
    return raw !== null ? deserializeStream(raw) : null;
  },

  async clear(name: string): Promise<void> {
    await redis.del(buffKey(name));
  },

  async getRandom(name: string): Promise<buffStateType | null> {
    const len = await redis.llen(buffKey(name));
    if (len === 0) return null;
    return this.get(name, Math.floor(Math.random() * len));
  },

  // Index
  async getIndex(name: string): Promise<number> {
    const val = await redis.get(indexKey(name));
    return val !== null ? parseInt(val, 10) : 0;
  },

  async setIndex(name: string, val: number): Promise<void> {
    await redis.set(indexKey(name), val);
  },

  async incrementIndex(name: string): Promise<number> {
    return redis.incr(indexKey(name));
  },

  async initDefaultKeys(): Promise<void> {
    const defaultKeys = ["PLAYBACK", "TIMELAPSE", "INTERNET", "EMPTY"];
    for (const key of defaultKeys) {
      await this.initKey(key);
    }
  },

  async findClosestByTimestamp(
    name: string,
    timestamp: number,
  ): Promise<{ entry: buffStateType; firstIndex: number } | null> {
    const raws = await redis.lrange(buffKey(name), 0, -1);
    if (raws.length === 0) return null;
    const entries = raws.map(deserializeStream);
    if (entries.every((e) => e.timestamp === undefined)) return null;

    let closestDiff = Infinity;
    let closestTs: number | undefined;
    for (const entry of entries) {
      if (entry.timestamp === undefined) continue;
      const diff = Math.abs(entry.timestamp - timestamp);
      if (diff < closestDiff) {
        closestDiff = diff;
        closestTs = entry.timestamp;
      }
    }

    const firstIndex = entries.findIndex((e) => e.timestamp === closestTs);
    return { entry: entries[firstIndex], firstIndex };
  },

  // recordIndex 単位の送出カーソル（次に送出する positions の序数）
  async getRecordCursor(name: string, recordIndex: number): Promise<number> {
    const val = await redis.get(recordCursorKey(name, recordIndex));
    return val !== null ? parseInt(val, 10) : 0;
  },

  async setRecordCursor(
    name: string,
    recordIndex: number,
    val: number,
  ): Promise<void> {
    await redis.set(recordCursorKey(name, recordIndex), val);
  },

  // recordIndex を持つエントリの {recordIndex, timestamp} 一覧を返す
  async getRecordIndexEntries(
    name: string,
  ): Promise<{ recordIndex: number; timestamp: number }[]> {
    const raws = await redis.lrange(buffKey(name), 0, -1);
    const items: { recordIndex: number; timestamp: number }[] = [];
    for (const raw of raws) {
      const obj = JSON.parse(raw);
      if (obj.recordIndex !== undefined && obj.recordIndex !== null) {
        items.push({ recordIndex: obj.recordIndex, timestamp: obj.timestamp ?? 0 });
      }
    }
    return items;
  },

  // recordIndex に一致するバッファのリスト位置をタイムスタンプ昇順で返す
  // 保存済みバッファの最大 recordIndex を返す。1件も無ければ null。
  async getMaxRecordIndex(name: string): Promise<number | null> {
    const entries = await this.getRecordIndexEntries(name);
    if (entries.length === 0) return null;
    let max = entries[0].recordIndex;
    for (const e of entries) {
      if (e.recordIndex > max) max = e.recordIndex;
    }
    return max;
  },

  async getPositionsByRecordIndex(
    name: string,
    recordIndex: number,
  ): Promise<number[]> {
    const raws = await redis.lrange(buffKey(name), 0, -1);
    if (raws.length === 0) return [];
    const items: { idx: number; timestamp: number }[] = [];
    raws.forEach((raw, idx) => {
      const obj = JSON.parse(raw);
      if (obj.recordIndex === recordIndex) {
        items.push({ idx, timestamp: obj.timestamp ?? 0 });
      }
    });
    items.sort((a, b) => a.timestamp - b.timestamp);
    return items.map((x) => x.idx);
  },

  // recordIndex に一致するエントリを、Redisリスト上の位置と生JSON付きで返す。
  async getEntriesByRecordIndex(
    name: string,
    recordIndex: number,
  ): Promise<RecordStreamEntry[]> {
    const raws = await redis.lrange(buffKey(name), 0, -1);
    const result: RecordStreamEntry[] = [];
    raws.forEach((raw, position) => {
      let obj: any;
      try {
        obj = JSON.parse(raw);
      } catch {
        return;
      }
      if (obj.recordIndex === recordIndex) {
        result.push({ position, raw, entry: deserializeStream(raw) });
      }
    });
    return result;
  },

  // recordIndex / timestamp が一致する場合だけ video とマスク状態を更新する。
  // 処理中に LTRIM が走ってリスト位置がずれるのを防ぐためのCAS。
  async updateVideoAt(
    name: string,
    position: number,
    expected: { recordIndex?: number; timestamp?: number },
    video: string,
    faceMaskStatus: "masked" | "no_face" | "failed",
  ): Promise<"updated" | "missing" | "conflict"> {
    const script = `
      local raw = redis.call('LINDEX', KEYS[1], ARGV[1])
      if not raw then return 0 end
      local ok, obj = pcall(cjson.decode, raw)
      if not ok then return -3 end
      if tostring(obj.recordIndex) ~= ARGV[2] then return -1 end
      if tostring(obj.timestamp) ~= ARGV[3] then return -2 end
      obj.video = ARGV[4]
      obj.faceMaskStatus = ARGV[5]
      obj.faceMaskedAt = tonumber(ARGV[6])
      obj.faceMaskVersion = 1
      redis.call('LSET', KEYS[1], ARGV[1], cjson.encode(obj))
      return 1
    `;
    const result = await redis.eval(
      script,
      1,
      buffKey(name),
      String(position),
      String(expected.recordIndex ?? ""),
      String(expected.timestamp ?? ""),
      video,
      faceMaskStatus,
      String(Date.now()),
    );
    if (result === 1) return "updated";
    if (result === 0) return "missing";
    return "conflict";
  },
};

// Chats (buffStateType queue)
export const chatsRedis = {
  async push(buffer: buffStateType): Promise<void> {
    const audioB64 = Buffer.from(buffer.audio).toString("base64");
    const now = Date.now();
    const entry = JSON.stringify({
      source: buffer.source,
      video: buffer.video,
      audio: audioB64,
      bufferSize: buffer.bufferSize,
      duration: buffer.duration,
      from: buffer.from,
      floating: buffer.floating,
      filter: buffer.filter,
      timestamp: buffer.timestamp ?? now,
    });
    await redis.rpush("chats", entry);
    // /api/face-mask の最新 Web カメラフレーム用に、キューの先頭/末尾とは
    // 独立したキーにも保存する。chats を clear してもこのキーは残す。
    await redis.set("chats:latest", entry);
  },

  async shift(): Promise<buffStateType | null> {
    const raw = await redis.lpop("chats");
    if (!raw) return null;
    return deserializeChat(raw);
  },

  async length(): Promise<number> {
    return redis.llen("chats");
  },

  async clear(): Promise<void> {
    // 再生キューだけを消す。chats:latest は /api/face-mask の最新フレームとして
    // 残し、REDIS CLEAR の initRedis でまとめて削除する。
    await redis.del("chats");
  },

  async get(index: number): Promise<buffStateType | null> {
    const raw = await redis.lindex("chats", index);
    if (!raw) return null;
    return deserializeChat(raw);
  },

  // 最新のチャットフレームをキューから取り出さずに取得する。
  // キューが clear されていてもスナップショットを返せるよう、専用キーを優先し、
  // 旧バージョンで保存されたデータのためにリスト末尾へフォールバックする。
  async peekLatest(): Promise<buffStateType | null> {
    const latest = await redis.get("chats:latest");
    if (latest) return deserializeChat(latest);
    const raw = await redis.lindex("chats", -1);
    if (!raw) return null;
    return deserializeChat(raw);
  },
};

export const countersRedis = {
  async increment(key: string): Promise<number> {
    return redis.incr(`counters:${key}`);
  },

  async get(key: string): Promise<number> {
    const val = await redis.get(`counters:${key}`);
    return val !== null ? parseInt(val, 10) : 0;
  },
};

export function deserializeChat(raw: string): buffStateType {
  const obj = JSON.parse(raw);
  const buf = Buffer.from(obj.audio, "base64");
  return {
    source: obj.source,
    video: obj.video,
    audio: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
    bufferSize: obj.bufferSize,
    duration: obj.duration,
    from: obj.from,
    floating: obj.floating,
    filter: obj.filter,
    timestamp: obj.timestamp,
  };
}
