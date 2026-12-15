import assert from 'node:assert/strict';
import { awaitEvidence, type Fixture, type Mode, type wire } from './fixture';
import { requireCommands, type Sample } from './trace';

const view = (op: string, n: number, inline = false) => `views.${op}:${inline ? `inline-marker=${n},` : ''}view=${n}/${op === 'find' ? 0 : n}`;
const engine = (op: string, members: number, cursors = 0) => {
  const roles = [cursors && `cursor=${cursors}`, members && `members=${members}`].filter(Boolean).join(',');
  return `engine.${op}:${roles}/${op === 'find' ? 0 : members + cursors}`;
};
const commit = '$cmd.commitTransaction:write-commit=1/0';
const receipt = 'changes.insert:history=1/1';
export const epochFence = 'engine.find:epoch=1/0';

export function gates([placement, history]: Mode) {
  const inline = placement === 'in_document';
  const cursors = (n: number) => (inline ? [] : [engine('find', 0, n)]);
  const snapshot = (n: number, joined: boolean) => [...(joined ? [engine('find', 1)] : []), view('find', n), ...cursors(n)];
  const writes = (n: number, edit?: 'members' | 'delete') => [
    view('update', n, inline),
    ...(!inline || edit === 'members' ? [engine('update', edit === 'members' ? 1 : 0, inline ? 0 : n)] : []),
    ...(edit === 'delete' ? [engine('delete', 1)] : []),
    ...(history ? [receipt] : []),
    ...(!inline || history || edit || n > 1 ? [commit] : [])
  ];
  const attach = (priorMembers: number) => [
    view('find', 1),
    ...cursors(1),
    engine('find', 1),
    ...(priorMembers ? [`views.find:view-existence=${priorMembers}/0`] : []),
    ...writes(1, 'members')
  ];
  return {
    firstDirect: [...(inline ? [] : [epochFence]), ...snapshot(1, false), ...writes(1)],
    direct: [...snapshot(1, false), ...writes(1)],
    duplicate: snapshot(1, false),
    attach,
    singleRoute: [...snapshot(1, true), ...writes(1)],
    plainRoute: [...snapshot(2, true), ...writes(2)],
    removeAll: [...snapshot(2, true), ...writes(2, 'delete')],
    empty: [engine('find', 1)],
    sailing: [...snapshot(3, true), ...writes(3, 'members')],
    newRecipient: [...snapshot(3, true), ...writes(1, 'members')],
    duplicateSailing: snapshot(2, true)
  };
}

export async function receive(f: Fixture, message: ReturnType<typeof wire>, expected: readonly string[]): Promise<Sample> {
  assert.equal(f.trace.commands.size, 0, 'Mongo commands between deliveries');
  const methods = f.measured?.rabbit.methods;
  const previous = methods?.length ?? 0;
  await f.publish(message);
  const settlement = await awaitEvidence(() => f.trace.settled.shift(), 'delivery settled');
  assert.equal(settlement.event.kind, 'ack');
  assert.equal(settlement.timing.bodyBytes, message.body.length);
  assert(!settlement.timing.redelivered);
  if (methods) {
    await awaitEvidence(() => methods.length > previous || undefined, 'basic.ack on AMQP wire');
    assert.deepEqual(methods.slice(previous), ['60.80'], 'No other application AMQP method per delivery');
  }
  const sample = f.trace.sample(f.db.databaseName, settlement.timing);
  requireCommands(sample, expected);
  for (const command of sample.commands) {
    if (command.roles.view && command.command === 'find') {
      assert(command.fullViewReadBsonBytes >= 1024 * command.roles.view, 'full raw rows contain unrelated retained BSON');
    }
  }
  await f.mark(true);
  return sample;
}
