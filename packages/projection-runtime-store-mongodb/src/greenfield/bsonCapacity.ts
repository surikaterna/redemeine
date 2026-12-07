import { BSON, type Document } from 'mongodb';

const maxDocumentDepth = 100;
export const maxDocumentBytes = 16 * 1024 * 1024;

/** Mongo's stored-document limits, checked before the driver can issue or retry a mutation. */
export function assertBsonCapacity(document: Document): number {
  assertDepth(document, 1);
  const bytes = BSON.calculateObjectSize(document);
  assertDocumentBytes(bytes);
  return bytes;
}

export function assertDocumentBytes(bytes: number): void {
  if (bytes > maxDocumentBytes) throw new Error('Greenfield Mongo document exceeds 16 MiB.');
}

/** Collection bulk writes (including insertMany) reject an item at, not just above, 16 MiB. */
export function assertBulkItemBytes(bytes: number): void {
  if (!fitsBulkItem(bytes)) throw new Error('Greenfield Mongo bulk item must be smaller than 16 MiB.');
}

export function fitsBulkItem(bytes: number): boolean {
  return bytes < maxDocumentBytes;
}

// MongoDB accepts a write command body up to BSONObjMaxInternalSize. The fixed envelope
// (namespace, array index, write concern, session/cluster metadata, server API and OP_MSG
// header) is below 2 KiB for the single update/insert forms used here. The driver caps
// each legacy bulk batch at 16 MiB, so those batches also fit with the envelope added.
export function assertSingleWriteBytes(itemBytes: number): void {
  if (!fitsSingleWrite(itemBytes)) {
    throw new Error('Greenfield Mongo single write exceeds the BSON command envelope limit.');
  }
}

export function fitsSingleWrite(itemBytes: number): boolean {
  return itemBytes + 2048 <= maxDocumentBytes + 16 * 1024;
}

export function valueBytes(value: unknown): number {
  return BSON.calculateObjectSize({ v: value }) - 8; // BSON document framing and the type/name of "v".
}

export function stateBytes(state: unknown): number {
  return nestedValueBytes(state, 2);
}

export function nestedValueBytes(value: unknown, depth: number): number {
  if (value !== null && typeof value === 'object') assertDepth(value, depth);
  return valueBytes(value);
}

function assertDepth(document: object, rootDepth: number): void {
  const pending: [object, number][] = [[document, rootDepth]];
  while (pending.length) {
    const [container, depth] = pending.pop()!;
    if (depth > maxDocumentDepth) throw new Error('Greenfield Mongo document exceeds 100 BSON nesting levels.');
    for (const value of Object.values(container)) {
      if (value !== null && typeof value === 'object') pending.push([value, depth + 1]);
    }
  }
}
