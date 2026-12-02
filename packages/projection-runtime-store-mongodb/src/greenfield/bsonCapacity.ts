import { BSON, type Document } from 'mongodb';

const maxDocumentDepth = 100;
const maxDocumentBytes = 16 * 1024 * 1024;

/** Mongo's stored-document limits, checked before the driver can issue or retry a mutation. */
export function assertBsonCapacity(document: Document): void {
  const pending: [object, number][] = [[document, 1]];
  while (pending.length) {
    const [container, depth] = pending.pop()!;
    if (depth > maxDocumentDepth) throw new Error('Greenfield Mongo document exceeds 100 BSON nesting levels.');
    for (const value of Object.values(container)) {
      if (value !== null && typeof value === 'object') pending.push([value, depth + 1]);
    }
  }
  if (BSON.calculateObjectSize(document) > maxDocumentBytes) throw new Error('Greenfield Mongo document exceeds 16 MiB.');
}
