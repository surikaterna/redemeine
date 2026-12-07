import { certifyGreenfieldViewState, isCertifiedGreenfieldViewState, isPortableProjectionChangeJson } from '../src';

test('certification owns new plain data and reuses authenticated immutable branches', () => {
  const member = { count: 1, data: 'a\0b' };
  const before = { nested: [member], patched: 0 };
  expect(certifyGreenfieldViewState(before)).toBe(true);
  expect([before, before.nested, member].every(Object.isFrozen)).toBe(true);
  const after = { ...before, patched: 1 };
  const visits: object[] = [];
  expect(certifyGreenfieldViewState(after, {
    container: (object) => visits.push(object),
    child: () => { throw new Error('Visited a shared branch'); }
  })).toBe(true);
  expect(visits).toEqual([after]);
  expect(isCertifiedGreenfieldViewState(after)).toBe(true);
  expect(isCertifiedGreenfieldViewState(Object.freeze({ ...after }))).toBe(false);
});

test('rejects invalid data consistently with portable state and does not seal a rejected graph', () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const hidden = Object.defineProperty({}, 'hidden', { value: 1 });
  const accessor = { get count(): never { throw new Error('accessor must not execute'); } };
  const cases: unknown[] = [
    { nested: -0 }, { nested: [NaN] }, ['\ud800'], { ['a\0b']: true }, { $ref: 'x', $id: 1 },
    { _bsontype: 'Date' }, { [Symbol('some')]: 1 }, { ['__proto__']: 1 }, Array(1),
    [new Date(0)], cycle, hidden, accessor
  ];
  for (const value of cases) {
    const root = { value };
    expect(isPortableProjectionChangeJson(root)).toBe(false);
    expect(certifyGreenfieldViewState(root)).toBe(false);
    expect(Object.isFrozen(root)).toBe(false);
  }
});
