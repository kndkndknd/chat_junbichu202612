import { redis } from "../redis/client";
import type { FaceMaskRecordStatus } from "./types";

const STATUS_KEY = "facemask:PLAYBACK:status";

const parseStatus = (raw: string): FaceMaskRecordStatus | null => {
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.recordIndex !== "number" ||
      typeof parsed.status !== "string"
    ) {
      return null;
    }
    return parsed as FaceMaskRecordStatus;
  } catch {
    return null;
  }
};

export class FaceMaskStatusRepository {
  async loadAll(): Promise<FaceMaskRecordStatus[]> {
    const raw = await redis.hgetall(STATUS_KEY);
    const statuses: FaceMaskRecordStatus[] = [];
    for (const value of Object.values(raw)) {
      const parsed = parseStatus(value);
      if (parsed) statuses.push(parsed);
    }
    return statuses;
  }

  async save(status: FaceMaskRecordStatus): Promise<void> {
    await redis.hset(
      STATUS_KEY,
      String(status.recordIndex),
      JSON.stringify(status),
    );
  }

  async remove(recordIndex: number): Promise<void> {
    await redis.hdel(STATUS_KEY, String(recordIndex));
  }
}
