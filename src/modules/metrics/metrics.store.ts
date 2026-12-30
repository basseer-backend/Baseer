import { Injectable } from '@nestjs/common';
import { RedisService } from '../../common/redis/redis.service';
import { METRICS_KEY_PREFIX } from './metrics.constants';

export interface MetricsStore {
  incrementBatch(
    hourBucket: string,
    increments: Record<string, number>,
    ttlSeconds: number,
  ): Promise<void>;
  readHours(hourBuckets: string[]): Promise<Record<string, number>>;
}

const HINCRBY_BATCH_LUA = `
local key = KEYS[1]
local ttl = tonumber(ARGV[1])
for i = 2, #ARGV, 2 do
  redis.call('HINCRBY', key, ARGV[i], tonumber(ARGV[i + 1]))
end
if ttl and ttl > 0 then
  redis.call('EXPIRE', key, ttl)
end
return 1
`;

const HGETALL_LUA = `
return redis.call('HGETALL', KEYS[1])
`;

@Injectable()
export class RedisMetricsStore implements MetricsStore {
  constructor(private readonly redisService: RedisService) {}

  async incrementBatch(
    hourBucket: string,
    increments: Record<string, number>,
    ttlSeconds: number,
  ): Promise<void> {
    const entries = Object.entries(increments);
    if (entries.length === 0) return;

    const key = `${METRICS_KEY_PREFIX}${hourBucket}`;
    const args: (string | number)[] = [ttlSeconds];
    for (const [field, value] of entries) {
      args.push(field, Math.round(value));
    }
    await this.redisService.evalScript(HINCRBY_BATCH_LUA, [key], args);
  }

  async readHours(hourBuckets: string[]): Promise<Record<string, number>> {
    const totals: Record<string, number> = {};
    for (const hour of hourBuckets) {
      const key = `${METRICS_KEY_PREFIX}${hour}`;
      const raw = await this.redisService.evalScript<string[]>(
        HGETALL_LUA,
        [key],
        [],
      );
      if (!Array.isArray(raw)) continue;
      for (let i = 0; i < raw.length; i += 2) {
        const field = raw[i];
        const value = Number(raw[i + 1]);
        if (field && Number.isFinite(value)) {
          totals[field] = (totals[field] ?? 0) + value;
        }
      }
    }
    return totals;
  }
}

export class InMemoryMetricsStore implements MetricsStore {
  private readonly buckets = new Map<
    string,
    { counts: Record<string, number>; ttlSeconds: number }
  >();

  async incrementBatch(
    hourBucket: string,
    increments: Record<string, number>,
    ttlSeconds: number,
  ): Promise<void> {
    const existing = this.buckets.get(hourBucket) ?? {
      counts: {},
      ttlSeconds,
    };
    existing.ttlSeconds = ttlSeconds;
    for (const [field, value] of Object.entries(increments)) {
      existing.counts[field] = (existing.counts[field] ?? 0) + Math.round(value);
    }
    this.buckets.set(hourBucket, existing);
  }

  async readHours(hourBuckets: string[]): Promise<Record<string, number>> {
    const totals: Record<string, number> = {};
    for (const hour of hourBuckets) {
      const bucket = this.buckets.get(hour);
      if (!bucket) continue;
      for (const [field, value] of Object.entries(bucket.counts)) {
        totals[field] = (totals[field] ?? 0) + value;
      }
    }
    return totals;
  }

  getBucket(hourBucket: string) {
    return this.buckets.get(hourBucket);
  }

  clear(): void {
    this.buckets.clear();
  }
}
