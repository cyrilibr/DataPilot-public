import type { ErrorCode } from './types'

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: ErrorCode | 'NETWORK_ERROR' | 'REQUEST_TIMEOUT' | 'BAD_RESPONSE' | 'SNAPSHOT_CHANGED',
    message: string,
    public requestId?: string,
  ) {
    super(message)
  }
  /** Unavailable (retryable outage) vs. other failures. */
  get unavailable() { return this.code === 'DATA_UNAVAILABLE' || this.code === 'NETWORK_ERROR' || this.code === 'REQUEST_TIMEOUT' }
}
