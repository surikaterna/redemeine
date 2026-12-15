import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { type Db, MongoClient } from 'mongodb';

export async function eventually<T>(check: () => Promise<T | undefined>, label: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await check();
    if (result !== undefined) return result;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}

export function topologyClient(address: string): MongoClient {
  return new MongoClient(`mongodb://${address}/?directConnection=true`, {
    appName: 'redemeine-greenfield-topology', readPreference: 'primaryPreferred', timeoutMS: 6000
  });
}

type Node = { client: MongoClient; admin: Db; address: string };

async function setProducer(member: Node, enabled: boolean) {
  const { count } = await member.admin.command({ configureFailPoint: 'stopReplProducer', mode: enabled ? 'off' : 'alwaysOn' });
  if (!enabled) await member.admin.command({ waitForFailPoint: 'stopReplProducer', timesEntered: Number(count) + 1, maxTimeMS: 5000 });
}

async function drain(operations: readonly Promise<unknown>[]) {
  const failure = (await Promise.allSettled(operations)).find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

async function setProducers(followers: readonly Node[], enabled: boolean) {
  await drain(followers.map((member) => setProducer(member, enabled)));
}

async function installPause(primary: Node, followers: readonly Node[]) {
  const rollbackId = (await primary.admin.command({ replSetGetRBID: 1 })).rbid;
  const resume = () => setProducers(followers, true);
  try {
    await setProducers(followers, false);
  } catch (error) {
    // Both pause attempts have settled; neither can arm a failpoint after restoration.
    await resume().catch(() => undefined);
    throw error;
  }
  return { rollbackId, resume };
}

export async function pauseReplication(control: MongoClient, createClient = topologyClient) {
  const hello = await control.db('admin').command({ hello: 1 });
  assert(hello.isWritablePrimary && hello.hosts.length === 3);
  const clients: MongoClient[] = [];
  const close = () => drain(clients.map((client) => client.close()));
  const open = (address: string): Node => {
    const client = createClient(address);
    clients.push(client);
    return { client, admin: client.db('admin'), address };
  };
  try {
    const primary = open(hello.primary);
    const followers = (hello.hosts as string[]).filter((address) => address !== primary.address).map(open);
    const { rollbackId, resume } = await installPause(primary, followers);
    return {
      primary: primary.client,
      resume,
      rollBack: () => rollBack(primary, followers, rollbackId, resume),
      close
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

async function rollBack(primary: Node, followers: readonly Node[], rollbackId: unknown, resume: () => Promise<void>) {
  await primary.admin.command({ replSetStepDown: 90, force: true, secondaryCatchUpPeriodSecs: 0 }).catch(() => undefined);
  await eventually(async () => !(await primary.admin.command({ hello: 1 })).isWritablePrimary || undefined, 'old primary stepped down');
  const leader = await eventually(async () => {
    const leader = (await followers[0]!.admin.command({ hello: 1 })).primary;
    if (leader && leader !== primary.address) return leader as string;
    await followers[0]!.admin.command({ replSetStepUp: 1 }).catch(() => undefined);
    return undefined;
  }, 'a follower elected without the original writes');
  const elected = followers.find(({ address }) => address === leader)!;
  await eventually(async () => (await elected.admin.command({ hello: 1 })).isWritablePrimary || undefined, 'new primary writable');
  await resume();
  await eventually(async () => {
    const id = (await primary.admin.command({ replSetGetRBID: 1 }).catch(() => ({} as { rbid?: number }))).rbid;
    return id !== undefined && id !== rollbackId ? id : undefined;
  }, 'old primary reported a real replication rollback');
  await eventually(async () => (await primary.admin.command({ hello: 1 })).secondary || undefined, 'rolled-back node became secondary');
  await primary.admin.command({ replSetFreeze: 0 });
}
