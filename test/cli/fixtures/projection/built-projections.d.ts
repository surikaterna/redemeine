import type { ProjectionDefinition, ProjectionCommitDefinition } from '../../../../packages/projection/src';

export declare const publicDefinition: ProjectionDefinition<{ built: boolean }>;
export declare const runtimeDefinition: ProjectionDefinition<{ built: string }>;
export declare const commitDefinition: ProjectionCommitDefinition<{ built: number }>;
