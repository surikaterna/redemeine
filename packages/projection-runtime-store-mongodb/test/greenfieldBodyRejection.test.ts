import { type BulkWriteResult, MongoBulkWriteError } from 'mongodb';
import { rejectedBody } from '../src/greenfield/transactions';

const overflow = { index: 1, code: 17419 };
const conflict = { index: 0, code: 112 };

function concern(items: (typeof overflow)[], ok = 1) {
  // Model contradictory replies that the ordered real-server fixture cannot emit.
  const result = {
    ok,
    getWriteConcernError: () => ({ code: 64 }),
    getWriteErrors: () => items
  } as BulkWriteResult;
  return new MongoBulkWriteError({ code: 64, message: 'test concern' }, result);
}

test('only an unambiguous ordered item overflow overrides the body concern', () => {
  expect(rejectedBody(concern([overflow]))).toEqual({ status: 'terminal', reason: expect.stringContaining('16 MiB') });
  const labelled = concern([overflow]);
  labelled.addErrorLabel('TransientTransactionError');
  const inconsistent = Object.assign(concern([overflow]), { writeErrors: [conflict] });
  for (const error of [
    concern([]),
    concern([conflict]),
    concern([conflict, overflow]),
    concern([{ ...overflow, index: -1 }]),
    concern([overflow], 0),
    labelled,
    inconsistent,
    { ...concern([overflow]) }
  ]) {
    expect(rejectedBody(error).status).toBe('retryable');
  }
});
