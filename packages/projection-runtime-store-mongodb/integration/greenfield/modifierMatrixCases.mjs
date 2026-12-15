import { copiedModifierCases } from './copiedModifierCases.mjs';

function initial() {
  return {
    count: 0,
    flag: false,
    nested: { first: 1, line: 'old', obsolete: 'gone' },
    items: [{ count: 1 }, { count: 2 }, { count: 3 }, { count: 4 }],
    'literal.key': 1,
    ballast: 'ü'.repeat(32 * 1024)
  };
}

function move(record, key) {
  const value = record[key];
  delete record[key];
  record[key] = value;
}

function edit(name, ...visits) {
  return { name, initial, visits: visits.map((visit) => (typeof visit === 'function' ? { handler: visit } : visit)) };
}

const wide = `field${'x'.repeat(400)}`;
const fields = Array.from({ length: 64 }, (_, n) => `f${n}`);
const large = 'x'.repeat(Math.floor((16 * 1024 * 1024 - 20_000) / fields.length));

export const cases = [
  edit('noop', () => {}),
  edit('scalar', (d) => {
    d.count = 1;
  }),
  edit('nested-replace', (d) => {
    d.nested.line = 'new 🌊';
  }),
  edit('nested-insert', (d) => {
    d.nested.extra = { a: 10 };
  }),
  edit('nested-unset', (d) => {
    delete d.nested.obsolete;
  }),
  edit('unset-add', (d) => {
    delete d.nested.obsolete;
    d.nested.newer = false;
  }),
  edit('hook-only', {
    handler() {},
    afterEach(d) {
      d.nested.line = 'hook';
    }
  }),
  edit('handler-and-hook', {
    handler(d) {
      d.count++;
    },
    afterEach(d) {
      d.count++;
      d.flag = true;
    }
  }),
  edit(
    'independent-events',
    (d) => {
      d.count++;
    },
    (d) => {
      d.nested.line = 'second';
    }
  ),
  edit(
    'same-leaf-events',
    (d) => {
      d.count++;
    },
    (d) => {
      d.count++;
    }
  ),
  edit(
    'undo-events',
    (d) => {
      d.count++;
    },
    (d) => {
      d.count--;
    }
  ),
  edit(
    'undo-nested-events',
    (d) => {
      d.nested.line = 'new';
    },
    (d) => {
      d.nested.line = 'old';
    }
  ),
  edit('undo-within-visit', (d) => {
    d.count++;
    d.count--;
  }),
  edit(
    'add-remove',
    (d) => {
      d.nested.newer = 'insert';
    },
    (d) => {
      delete d.nested.newer;
    }
  ),
  edit(
    'remove-readd-tail',
    (d) => {
      delete d.nested.obsolete;
    },
    (d) => {
      d.nested.obsolete = 'different';
    }
  ),
  edit('array-cell', (d) => {
    d.items[1].count = 9;
  }),
  edit('array-cell-replace', (d) => {
    d.items[1] = { count: 9 };
  }),
  edit('equal-array-replacement', (d) => {
    d.items = [...d.items];
  }),
  edit('append', (d) => {
    d.items.push({ count: 5 });
  }),
  edit('pop', (d) => {
    d.items.pop();
  }),
  edit(
    'append-pop-undo',
    (d) => {
      d.items.push({ count: 5 });
    },
    (d) => {
      d.items.pop();
    }
  ),
  edit('shift', (d) => {
    d.items.shift();
  }),
  edit('unshift', (d) => {
    d.items.unshift({ count: 8 });
  }),
  edit(
    'splice-remove-edit',
    (d) => {
      d.items.splice(1, 1);
    },
    (d) => {
      d.items[1].count = 20;
    }
  ),
  edit('splice-equal-length', (d) => {
    d.items.splice(1, 2, { count: 7 }, { count: 8 });
  }),
  edit('append-and-leaf', (d) => {
    d.items.push({ count: 5 });
    d.count++;
  }),
  edit('subtree-replace', (d) => {
    d.nested = { first: 1, line: 'replacement', obsolete: 'gone' };
  }),
  edit(
    'subtree-then-child',
    (d) => {
      d.nested = { first: 8, line: 'old', obsolete: 'gone' };
    },
    (d) => {
      d.nested.line = 'new';
    }
  ),
  edit(
    'child-then-subtree',
    (d) => {
      d.nested.line = 'first';
    },
    (d) => {
      d.nested = { first: 1, line: 'last', obsolete: 'gone' };
    }
  ),
  {
    name: 'large-subtree-copy-one-edit',
    initial: () => ({ nested: { line: 1, blob: 'é'.repeat(512 * 1024) } }),
    visits: [
      {
        handler(d) {
          d.nested = { ...d.nested, line: 2 };
        }
      }
    ]
  },
  edit(
    'nested-order-only',
    (d) => {
      move(d.nested, 'first');
    },
    () => {}
  ),
  edit(
    'nested-order-undo',
    (d) => {
      move(d.nested, 'first');
    },
    (d) => {
      move(d.nested, 'line');
    },
    (d) => {
      move(d.nested, 'obsolete');
    }
  ),
  edit(
    'root-order-only',
    (d) => {
      move(d, 'flag');
    },
    () => {}
  ),
  edit('unsafe-root-key', (d) => {
    d['literal.key'] = 2;
  }),
  edit('unsafe-nested-key', (d) => {
    d.nested['literal.key'] = 2;
  }),
  edit('sibling-insertions', (d) => {
    d.newZ = 1;
    d.newA = 2;
  }),
  {
    name: 'large-repeated-root-order',
    initial: () => ({ blob: 'x'.repeat(9 * 1024 * 1024), count: 0, flag: false }),
    visits: [
      {
        handler(d) {
          move(d, 'blob');
        }
      },
      {
        handler(d) {
          move(d, 'count');
        }
      },
      {
        handler(d) {
          move(d, 'blob');
        }
      }
    ]
  },
  {
    name: 'oversized-modifier',
    initial: () => ({ [wide]: Object.fromEntries(fields.map((key) => [key, ''])) }),
    visits: [
      {
        handler(d) {
          for (const key of fields) d[wide][key] = large;
        }
      }
    ],
    // Both adapters count a literal history edit separately; the boundary here is
    // the modifier vs. full statement, not the receipt limit.
    historyOffOnly: true
  },
  ...copiedModifierCases
];
