export interface ProjectionInDocumentDeduplication {
  strategy: 'in_document';
}

export interface ProjectionOwnRecordDeduplication {
  strategy: 'own_record';
}

export interface ProjectionNoDeduplication {
  strategy: 'none';
  duplicateEffects: 'acknowledged';
  reason: string;
}

export type ProjectionDeduplicationStrategy = ProjectionInDocumentDeduplication | ProjectionOwnRecordDeduplication | ProjectionNoDeduplication;
