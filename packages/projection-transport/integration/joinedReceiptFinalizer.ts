import { chmod, readFile, stat, unlink, writeFile } from 'node:fs/promises';

export interface JoinedReceiptFileOps {
  read(path: string): Promise<string>;
  writeExclusive(path: string, contents: string): Promise<void>;
  makeReadOnly(path: string): Promise<void>;
  mode(path: string): Promise<number>;
  remove(path: string): Promise<void>;
}

export const joinedReceiptFileOps: JoinedReceiptFileOps = {
  read: (path) => readFile(path, 'utf8'),
  writeExclusive: (path, contents) => writeFile(path, contents, { flag: 'wx', mode: 0o444 }),
  makeReadOnly: (path) => chmod(path, 0o444),
  mode: async (path) => (await stat(path)).mode & 0o777,
  remove: (path) => unlink(path)
};

// Keep the expected inventory independent of the cases the scenario runner actually completed.
export function expectedJoinedCases(database: string): string[] {
  const rejected = [
    'missing approval',
    'omitted scoped seed',
    'unscoped ghost',
    'missing scoped',
    'wrong scoped type',
    'unknown scoped',
    'unknown unscoped',
    'tombstoned link',
    'malformed scoped',
    'tombstone target',
    'missing target',
    'overflow',
    'wrong physical link handle'
  ];
  return [
    ...['A', 'B'].flatMap((projection) => [
      `${projection}:new_link_progress_transport_collections_empty_before_seed`,
      `${projection}:operator_insert_only_and_worker_approval_writes_denied_before_activation`,
      ...rejected.map((reason) => `${database}.${projection}:${reason}:rejected_no_adoption_or_coverage`),
      `${projection}:independent_clients_same_approval_one_adoption_conflicting_handle_rejected`,
      `${projection}:post_B_joined_target_updated_by_worker_store`,
      `${projection}:worker_approval_writes_denied_after_activation_unsubscribe_restart`,
      `${projection}:changed_approval_digest_and_physical_handle_rejected_on_restart`
    ]),
    'multi:second_inventory_failure_snapshot_rolled_back_no_adoption_coverage_progress_or_approval_change',
    'multi:independent_clients_same_inventory_single_adoption_conflicting_inventory_rejected',
    'empty:unattested_inventory_rejected_no_adoption',
    'empty:attested_code_domain_review_adopts_only_empty_new_links_without_progress_or_coverage'
  ];
}

function completeInventory(database: unknown, cases: unknown): boolean {
  if (typeof database !== 'string' || !/^zz6h_\d+$/.test(database) || !Array.isArray(cases)) return false;
  const remaining = new Set(expectedJoinedCases(database));
  return cases.length === remaining.size && cases.every((name) => remaining.delete(name));
}

export async function finalizeJoinedReceipt(
  evidencePath: string,
  receiptPath: string,
  sha: string,
  operations: JoinedReceiptFileOps = joinedReceiptFileOps
): Promise<void> {
  const evidence = JSON.parse(await operations.read(evidencePath)) as Record<string, unknown>;
  if (
    evidence.gitSha !== sha ||
    evidence.mongoUsersAndDatabaseCleaned !== true ||
    evidence.scope !== 'mongo_joined_cutover' ||
    !completeInventory(evidence.database, evidence.cases)
  ) {
    throw new Error('Incomplete focused evidence.');
  }
  let created = false;
  try {
    await operations.writeExclusive(receiptPath, JSON.stringify({ ...evidence, containersRemoved: true }));
    created = true;
    await operations.makeReadOnly(receiptPath);
    if ((await operations.mode(receiptPath)) !== 0o444) throw new Error('Focused receipt mode is not 0444.');
  } catch (error) {
    if (created) {
      try {
        await operations.remove(receiptPath);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Failed to finalize and remove incomplete focused receipt.');
      }
    }
    throw error;
  }
}
