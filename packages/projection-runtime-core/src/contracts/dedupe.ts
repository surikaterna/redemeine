export type ProjectionDedupeKeyEncoded = string;

export interface ProjectionDedupeRetentionCleanupPolicy {
  mode: 'lazy' | 'scheduled';
  maxDeletesPerRun?: number;
}

export interface ProjectionDedupeRetentionPolicy {
  /**
   * Safety overlap window that MUST be retained to protect replay/retry overlap.
   */
  windowMs: number;

  /**
   * Time-to-live for dedupe entries. Entries at or beyond this age are cleanup-eligible.
   */
  ttlMs: number;

  /**
   * Optional scheduler contract for cleanup behavior.
   */
  cleanup?: ProjectionDedupeRetentionCleanupPolicy;
}
