import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import type { GreenfieldProjectionService } from '../../src/greenfield';
import { failCommand } from '../greenfield/brokerFaults';
import { awaitEvidence, type Fixture, type Row, required } from '../greenfield/fixture';

// Only in proof mode, on the disposable stack, never during a comparative trial.
export async function provePair(f: Fixture, service: GreenfieldProjectionService, siblings: boolean) {
  const client = new MongoClient(required('REDEMEINE_MONGO_URI'));
  try {
    await failCommand(client, { times: 2 }, { appName: 'matched', failCommands: ['update'], blockConnection: true, blockTimeMS: 1500 });
    await service.start();
    await awaitEvidence(
      async () => {
        const { inprog } = await client.db('admin').command({ currentOp: 1, $all: true });
        const ops = (inprog as Row[]).filter((op) => op.active && op.appName === 'matched' && op.command?.$db === f.db.databaseName && op.command.update);
        if (ops.length !== 2) return undefined;
        const [a, b] = ops.map((op) => op.command);
        assert(a.lsid && b.lsid);
        assert.notDeepEqual(a.lsid, b.lsid);
        const targets = ops.map(({ command }) => `${command.update}:${command.updates[0].q._id}`).sort();
        assert.deepEqual(targets, (siblings ? ['views:Order42', 'viewsQ:Order42'] : ['views:Order42', 'views:Independent1']).sort());
        return true;
      },
      'two active server-side updates',
      3000
    );
  } finally {
    try {
      await failCommand(client, 'off');
    } finally {
      await client.close();
    }
  }
}
