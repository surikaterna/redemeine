import assert from 'node:assert/strict';
import { BSON } from 'mongodb';

/** Translate only discovery replies so SDAM can discover and select the real replica set through the taps. */
export function relayHello(message: Buffer, aliases: ReadonlyMap<string, string>) {
  const opcode = message.readInt32LE(12);
  assert(opcode === 1 || opcode === 2013, 'Unexpected Mongo discovery reply opcode');
  const offset = opcode === 1 ? 36 : 21;
  assert.equal(offset + message.readInt32LE(offset), message.length, 'Expected one unchecksummed hello BSON document');
  if (opcode === 2013) assert.equal(message[20], 0);
  const hello = BSON.deserialize(message.subarray(offset), { promoteValues: false });
  assert(Object.hasOwn(hello, 'isWritablePrimary') || Object.hasOwn(hello, 'ismaster'), 'Untracked application reply');
  const localAddress = (address: string) => {
    const alias = aliases.get(address);
    assert(alias, `Unlisted replica-set member ${address}`);
    return alias;
  };
  for (const list of ['hosts', 'passives', 'arbiters']) {
    if (hello[list]) hello[list] = hello[list].map(localAddress);
  }
  for (const field of ['primary', 'me']) {
    if (hello[field]) hello[field] = localAddress(hello[field]);
  }
  const result = Buffer.concat([message.subarray(0, offset), BSON.serialize(hello)]);
  result.writeInt32LE(result.length, 0);
  return result;
}
