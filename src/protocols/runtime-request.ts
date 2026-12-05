export interface RuntimeRequest {
  readonly version: 1;
  readonly requestId: string;
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function decodeRuntimeRequest(value: unknown): RuntimeRequest {
  if (
    !isObject(value) ||
    value.version !== 1 ||
    typeof value.requestId !== 'string' ||
    value.requestId.length > 100 ||
    typeof value.type !== 'string' ||
    !isObject(value.payload)
  )
    throw new Error('invalid_request');
  return { version: 1, requestId: value.requestId, type: value.type, payload: value.payload };
}
