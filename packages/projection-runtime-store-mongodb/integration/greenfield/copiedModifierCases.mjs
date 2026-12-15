function initial() {
  const blob = 'z'.repeat(2 ** 21);
  return { nested: { blob, obsolete: 1, keep: 2 }, items: [blob, 'b', 'c'] };
}

function nearLimit() {
  return { nested: { blob: 'z'.repeat(2 ** 24 - 182) } };
}

function edit(name, handler) {
  return { name, initial, visits: [{ handler }] };
}

function near(name, handler) {
  return { ...edit(name, handler), initial: nearLimit, nearLimit: true };
}

export const copiedModifierCases = [
  edit('large-in-place-add', (d) => {
    d.nested.extra = 1;
  }),
  edit('large-copy-add', (d) => {
    d.nested = { ...d.nested, extra: 1 };
  }),
  edit('large-in-place-remove', (d) => {
    delete d.nested.obsolete;
  }),
  edit('large-copy-remove', (d) => {
    const { obsolete, ...kept } = d.nested;
    d.nested = kept;
  }),
  edit('large-in-place-append', (d) => {
    d.items.push('tail');
  }),
  edit('large-copy-append', (d) => {
    d.items = [...d.items, 'tail'];
  }),
  edit('large-in-place-pop', (d) => {
    d.items.pop();
  }),
  edit('large-copy-pop', (d) => {
    d.items = d.items.slice(0, -1);
  }),
  edit('large-copy-shift', (d) => {
    d.items = d.items.slice(1);
  }),
  edit('large-copy-unshift', (d) => {
    d.items = ['lead', ...d.items];
  }),
  near('near-limit-in-place-add', (d) => {
    d.nested.extra = 1;
  }),
  near('near-limit-copy-add', (d) => {
    d.nested = { ...d.nested, extra: 1 };
  })
];
