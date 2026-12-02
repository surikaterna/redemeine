import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoClient } from 'mongodb';

export async function eventually<T>(check: () => Promise<T | undefined>, label: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await check();
    if (result !== undefined) return result;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}

function node(address: string) {
  const client = new MongoClient(`mongodb://${address}/?directConnection=true`, {
    appName: 'redemeine-greenfield-topology', readPreference: 'primaryPreferred', timeoutMS: 6000
  });
  return { client, admin: client.db('admin'), address };
}

type Node = ReturnType<typeof node>;

async function setProducer(member: Node, enabled: boolean) {
  const { count } = await member.admin.command({ configureFailPoint: 'stopReplProducer', mode: enabled ? 'off' : 'alwaysOn' });
  if (!enabled) await member.admin.command({ waitForFailPoint: 'stopReplProducer', timesEntered: Number(count) + 1, maxTimeMS: 5000 });
}

export async function pauseReplication(control: MongoClient) {
  const hello = await control.db('admin').command({ hello: 1 });
  assert(hello.isWritablePrimary && hello.hosts.length === 3);
  const primary = node(hello.primary);
  const followers = (hello.hosts as string[]).filter((address) => address !== hello.primary).map(node);
  const nodes = [primary, ...followers];
  const rollbackId = (await primary.admin.command({ replSetGetRBID: 1 })).rbid;
  const resume = () => Promise.all(followers.map((member) => setProducer(member, true)));
  const close = () => Promise.all(nodes.map((member) => member.client.close()));
  try {
    await Promise.all(followers.map((member) => setProducer(member, false)));
  } catch (error) {
    await resume().catch(() => undefined);
    await close();
    throw error;
  }
  return {
    primary: primary.client,
    resume,
    async rollBack() {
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
    },
    close
  };
}
