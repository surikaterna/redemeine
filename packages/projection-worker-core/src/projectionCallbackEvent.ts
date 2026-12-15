import type { ProjectionEvent, ProjectionSourceEvent } from '@redemeine/projection-runtime-core';

export function sourceEventToProjectionEvent(event: ProjectionSourceEvent): ProjectionEvent {
  return {
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    type: event.type,
    payload: event.payload,
    sequence: event.streamVersion,
    timestamp: event.timestamp,
    ...(event.metadata ? { metadata: event.metadata } : {})
  };
}
