# MongoDB joined document fence preflight

Before starting set-v1 workers, provision an ordinary, unsharded
`_redemeine_join_document_fences` collection in every database that hosts a
joined view collection. Use default collection options and simple (binary)
collation, with only the default unique `_id` index. Do not configure TTL,
additional indexes, a validator, or clustered storage. If the catalog is
incorrect, stop writers and correct it before rollout.

Run this read-only preflight from a deployment project with `mongodb` and
`@redemeine/projection-runtime-store-mongodb` installed. Set `MONGO_URI` to
the deployer's connection string and `MONGO_DB` to the joined view database.
Repeat for every joined view database:

```sh
node --input-type=module <<'JS'
import { MongoClient } from 'mongodb';
import { assertMongoJoinFenceCatalog } from '@redemeine/projection-runtime-store-mongodb';

const { MONGO_URI, MONGO_DB } = process.env;
if (!MONGO_URI || !MONGO_DB) throw new Error('Set MONGO_URI and MONGO_DB.');
const client = new MongoClient(MONGO_URI);
try {
  await assertMongoJoinFenceCatalog(client.db(MONGO_DB));
  console.log(`Joined fence catalog ready in ${MONGO_DB}.`);
} finally {
  await client.close();
}
JS
```

The deployer needs `listCollections` on the database and `listIndexes` on
the sidecar. A missing or misconfigured sidecar fails the command; it does
not create or repair resources, inspect sharding topology, or test data
permissions.

Separately, start each joined store with the worker's own credentials and
await the `initialize()` returned by `createMongoJoinedSourceCommitStore` before consumption.
Its sidecar permission probe attempts the actual transactional upsert and
then aborts. The worker does not need the preflight's sidecar catalog
privileges, and no catalog check runs per message. The deployer preflight
and worker permission probe are both required; neither replaces the other.
