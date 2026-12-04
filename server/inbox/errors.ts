export type ErrorCode =
  | 'forbidden' | 'not_found' | 'bad_id' | 'stale_version' | 'invalid_state'
  | 'invalid_input' | 'conflict' | 'limit';

export class InboxError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'InboxError';
    this.code = code;
    this.details = details;
  }
}

export const isInboxError = (e: unknown, code?: ErrorCode): e is InboxError =>
  e instanceof InboxError && (code === undefined || e.code === code);
