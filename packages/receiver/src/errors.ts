// These are the only messages exposed over HTTP. Never wrap upstream errors.
export class ReceiverError extends Error {
  constructor(readonly status: number, readonly rpcCode: number, message: string) {
    super(message);
  }
}

export function invalidConfiguration(): never {
  throw new TypeError('Invalid analytics receiver configuration');
}

export function positiveInteger(value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) invalidConfiguration();
  return result;
}

export function byteLimit(): ReceiverError {
  return new ReceiverError(413, 8, 'Analytics request exceeds the configured limit');
}
