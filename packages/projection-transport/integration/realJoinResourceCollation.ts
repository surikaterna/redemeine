import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { CommandStartedEvent, Db } from 'mongodb';
import type { ProjectionSourceCommitStorePort } from '@redemeine/projection-runtime-core';
import { snapshot, type State } from './joinMembershipFixture';
export async function checkSnapshotCollation(
  db: Db,
  store: ProjectionSourceCommitStorePort<State>,
  commands: CommandStartedEvent[],
  collated: 'views' | 'memberships' | 'neither'
) {
  const source = randomUUID();
  const collation = { locale: 'en', strength: 2 };
  if (collated !== 'neither') {
    await db.createCollection(collated, { collation });
    assert.equal((await snapshot(store, source, ['A'])).targets[0]?.state, null);
  }

  commands.length = 0;
  await snapshot(store, source, ['A', 'a']);

  for (const name of ['views', 'memberships']) {
    const reads = commands.filter(({ databaseName, command }) => databaseName === db.databaseName && command.find === name);
    assert(reads.length);
    assert(reads.every(({ command }) => command.collation?.locale === 'simple'));
  }
}
