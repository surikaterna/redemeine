import { createHash } from 'node:crypto';
import { BSON } from 'mongodb';

export const MiB = 1024 ** 2;
const viewsCount = 100_000;
export const perBand = 12;
export const bands = [
  { size: 1, orders: 512, lines: 4 },
  { size: 4, orders: 768, lines: 12 },
  { size: 8, orders: 1120, lines: 17 }
];

export const viewId = (size, i) => `sailing-${size}-${i}`;
const memberId = (size, i) => `shipment-${size}-${i}`;
export const floatingShipment = 'shipment-not-yet-routed';

export function random(seed) {
  let state = seed;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 2 ** 32;
  };
}

export function shuffle(items, rnd) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function line(seed, i, rnd) {
  const reference = createHash('sha256').update(`${seed}:${i}`).digest('hex');
  const quantity = 1 + Math.floor(rnd() * 40);
  return {
    lineId: `line-${i}`,
    sku: `BX-${reference.slice(0, 12)}`,
    bookingReference: reference.slice(12, 32),
    supplierReference: reference.slice(32, 52),
    commodity: ['ceramic fittings', 'replacement bearings', 'insulated cases'][i % 3],
    handling: i % 7 === 0 ? 'protect from moisture; keep upright' : 'dry freight; stack on pallets',
    quantity,
    grossKg: Number((quantity * (1 + rnd() * 30)).toFixed(2)),
    packaging: { unit: 'carton', piecesPerUnit: 6 + (i % 12), pallet: `P${reference.slice(52)}` },
    dimensionsCm: { length: 60 + (i % 37), width: 40 + (i % 21), height: 25 + (i % 17) },
    customs: { countryOfOrigin: i % 2 ? 'DK' : 'SE', code: String(840000 + (i % 97)), declaredValue: quantity * 115, currency: 'EUR' }
  };
}

function order(view, index, lineCount, rnd) {
  const orderId = `${view}-order-${index}`;
  const lineItems = Array.from({ length: lineCount + (index % 5) - 2 }, (_, i) => line(orderId, i, rnd));
  return {
    orderId,
    shipmentId: `${view}-shipment-${index}`,
    consignee: { name: `Receiver ${index % 31}`, terminal: `Gate ${index % 13}`, country: 'SE' },
    origin: index % 2 ? 'DKAAR' : 'DEHAM',
    destination: 'SEGOT',
    serviceLevel: index % 11 ? 'standard' : 'priority',
    scheduledDelivery: `2026-12-${String(1 + (index % 28)).padStart(2, '0')}T18:00:00Z`,
    lineItems
  };
}

function overview(id, orderCount, lineCount, seed) {
  const rnd = random(seed);
  return {
    _id: id,
    revision: 1,
    incarnation: 'lookup-benchmark',
    state: {
      sailingId: id,
      vessel: 'Nordic Trader',
      departure: '2026-12-02T18:00:00Z',
      orders: Array.from({ length: orderCount }, (_, index) => order(id, index, lineCount, rnd))
    }
  };
}

const member = (_id, targetDocumentIds) => ({ _id, kind: 'members', targetDocumentIds });

export async function seed(engine, views) {
  const large = [];
  for (const { size, orders, lines } of bands) {
    for (let i = 0; i < perBand; i++) {
      const doc = overview(viewId(size, i), orders + 4 * (i % 3), lines, size * 1000 + i + 1);
      await views.insertOne(doc);
      large.push({ id: doc._id, orders: doc.state.orders.length, bytes: BSON.calculateObjectSize(doc) });
      await engine.insertOne(member(memberId(size, i), [doc._id]));
    }
  }
  for (let i = 0; i < viewsCount - large.length; i += 1000) {
    const length = Math.min(1000, viewsCount - large.length - i);
    await views.insertMany(Array.from({ length }, (_, j) => overview(`small-${i + j}`, 1, 3, 1 + i + j)));
    await engine.insertMany(Array.from({ length }, (_, j) => member(`member-small-${i + j}`, [`small-${i + j}`])));
  }
  for (let i = 0; i < perBand - 2; i++) {
    await engine.insertOne(member(`move-${i}`, [viewId(8, i), viewId(8, i + 1)]));
  }
  return large;
}

export function scenarios() {
  const singles = bands.flatMap(({ size }) =>
    ['hot', 'rotating'].map((locality) => ({
      name: `one-${size}MiB-${locality}`,
      ids: locality === 'hot' ? [0] : Array.from({ length: perBand - 1 }, (_, i) => i + 1),
      request: (i) => ({ members: [memberId(size, i)], candidates: [viewId(size, i)], existing: 1, routed: 1 })
    }))
  );
  return [
    ...singles,
    {
      name: 'move-3x8MiB',
      ids: Array.from({ length: perBand - 3 }, (_, i) => i + 1),
      request: (i) => ({ members: [`move-${i}`], candidates: [viewId(8, i), viewId(8, i + 2)], existing: 3, routed: 3 })
    },
    {
      name: 'absent-membership-plus-candidate',
      ids: [0],
      request: () => ({ members: [floatingShipment], candidates: [viewId(1, 0), 'absent-view', viewId(1, 0)], existing: 1, routed: 2 })
    },
    { name: 'empty', ids: [0], request: () => ({ members: [floatingShipment], candidates: [], existing: 0, routed: 0 }) }
  ];
}
