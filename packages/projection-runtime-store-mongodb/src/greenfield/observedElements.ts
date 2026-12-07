import type { Element, ViewCapacity } from './viewCapacity';

type Baseline = NonNullable<ViewCapacity['baseline']>;

function portableValueLength(raw: Buffer, type: number, offset: number): number | undefined {
  switch (type) {
    case 1: // double
    case 18: // long (BSON may promote an exact signed long to a JS number)
      return 8;
    case 2: // string
      return raw.readUInt32LE(offset) + 4;
    case 3: // document
    case 4: // array
      return raw.readUInt32LE(offset);
    case 8: // boolean
      return 1;
    case 10: // null
      return 0;
    case 16: // int32
      return 4;
    default:
      return undefined;
  }
}

class ContainerCursor {
  private readonly end: number;
  private offset: number;
  private readonly fields = new Map<string, Element>();
  certain = true;

  constructor(private readonly raw: Buffer, container: Element) {
    this.offset = container[3] + 4;
    this.end = container[3] + container[4] - 1;
  }

  find(key: string): Element | undefined {
    const cached = this.fields.get(key);
    if (cached) return cached;
    while (this.offset < this.end && this.certain) {
      const field = this.next();
      if (!field) break;
      const name = this.raw.toString('utf8', field[1], field[1] + field[2]);
      this.fields.set(name, field);
      if (name === key) return field;
    }
    return undefined;
  }

  private next(): Element | undefined {
    const type = this.raw[this.offset]!;
    const nameOffset = this.offset + 1;
    const terminator = this.raw.indexOf(0, nameOffset);
    if (terminator < 0 || terminator >= this.end) {
      this.certain = false;
      return undefined;
    }
    const offset = terminator + 1;
    const length = portableValueLength(this.raw, type, offset);
    if (length === undefined || offset + length > this.end) {
      this.certain = false;
      return undefined;
    }
    this.offset = offset + length;
    return [type, nameOffset, terminator - nameOffset, offset, length];
  }
}

/** Search addressed raw BSON paths, skipping payload bytes and stopping at the last requested sibling. */
export class ObservedElements {
  private readonly containers = new Map<number, ContainerCursor>();
  certain = true;

  constructor(private readonly baseline: Baseline) {}

  at(tokens: readonly string[]): Element | undefined {
    let element: Element | undefined = this.baseline.element;
    for (const token of tokens) {
      if (!element || (element[0] !== 3 && element[0] !== 4)) return undefined;
      element = this.in(element, token);
    }
    return element;
  }

  in(element: Element, key: string): Element | undefined {
    const offset = element[3];
    let cursor = this.containers.get(offset);
    if (!cursor) {
      cursor = new ContainerCursor(this.baseline.raw, element);
      this.containers.set(offset, cursor);
    }
    const field = cursor.find(key);
    this.certain &&= cursor.certain;
    return field;
  }
}
