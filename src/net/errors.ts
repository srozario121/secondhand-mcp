/** A request this server chose not to make, or one the site turned away. Retrying it straight away is never right. */
export class OutboundRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** This server's own spacing or caps are used up, or an earlier block is still cooling down. */
export class RateLimitedError extends OutboundRefusedError {
  constructor(message: string, readonly retryAt: number) {
    super(`${message} ${tryAgain(retryAt)}`);
  }
}

/** The marketplace answered with 429, 403 or a challenge page. */
export class BlockedError extends OutboundRefusedError {
  constructor(message: string, readonly retryAt: number) {
    super(`${message} ${tryAgain(retryAt)}`);
  }
}

/** Request counts could not be read or saved, so nothing may be sent. */
export class LimiterStateError extends OutboundRefusedError {}

/** The URL is not one this marketplace is allowed to reach. */
export class ForbiddenUrlError extends OutboundRefusedError {}

/** A rate limit setting that is not a number, or is outside its allowed range. */
export class LimitConfigError extends Error {}

const MS_PER_MINUTE = 60_000;

function tryAgain(retryAt: number): string {
  const minutes = Math.max(1, Math.ceil((retryAt - Date.now()) / MS_PER_MINUTE));
  return `Try again after ${new Date(retryAt).toISOString()} (in about ${minutes} minute${minutes === 1 ? '' : 's'}). Do not retry before then.`;
}
