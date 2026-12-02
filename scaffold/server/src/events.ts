import { getDb, type EventDoc } from './db.js';
import { getRedis } from './redis.js';

export function wsChannelForWorkspace(workspace: string): string {
  return `ws:events:${workspace}`;
}

export async function publishEvent(
  workspace: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<number> {
  const redis = getRedis();
  const seq = await redis.incr(`workspace:seq:${workspace}`);
  const ts = new Date();

  const db = await getDb();
  await db.collection<EventDoc>('events').insertOne({
    workspace,
    seq,
    type,
    payload,
    ts,
  });

  const frame = {
    seq,
    type,
    ...payload,
  };

  await redis.publish(wsChannelForWorkspace(workspace), JSON.stringify(frame));
  return seq;
}
