import { ProxyAgent } from 'undici';
import { OutboundRefusedError } from '../../net/errors.js';
import { outboundFetch } from '../../net/outbound.js';
import { GraphQLResponse } from './wire.js';

const GRAPHQL_URL = 'https://www.facebook.com/api/graphql/';

const MAX_ATTEMPTS = 2;
const ATTEMPT_TIMEOUT_MS = 8000;
const RETRYABLE_STATUS = new Set([408, 500, 502, 503, 504]);
// Facebook reports its own rate limit as an error inside a 200 reply.
const RATE_LIMIT_CODE = 1675004;
const RATE_LIMIT_MESSAGE = /rate limit|too many requests|temporarily blocked|try again later/i;

const GRAPHQL_HEADERS: Record<string, string> = {
  'content-type': 'application/x-www-form-urlencoded',
  'sec-fetch-site': 'same-origin',
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};

// The search page only renders results for browser-shaped requests.
const SEARCH_PAGE_HEADERS: Record<string, string> = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

// Residential proxy for Facebook requests (avoids datacenter IP rate limits)
const proxyAgent = process.env.SMARTPROXY_URL
  ? new ProxyAgent(process.env.SMARTPROXY_URL)
  : undefined;

/** Facebook answered, but with an error instead of data. Retrying the same
 *  request will not help; a different route to the same results might. */
export class RefusalError extends Error {}

export async function fetchGraphQL<T>(docId: string, variables: string): Promise<GraphQLResponse<T>> {
  const body = new URLSearchParams({
    variables,
    doc_id: docId,
  });

  let lastError: unknown;
  // Each attempt waits its own turn, and that spacing is the backoff.
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await attemptGraphQL<T>(body);
    } catch (err) {
      if (err instanceof RefusalError || err instanceof OutboundRefusedError) throw err;
      lastError = err;
    }
  }
  throw lastError ?? new Error('Facebook request failed');
}

async function attemptGraphQL<T>(body: URLSearchParams): Promise<GraphQLResponse<T>> {
  const response = await outboundFetch('facebook', GRAPHQL_URL, {
    method: 'POST',
    headers: GRAPHQL_HEADERS,
    body: body.toString(),
    timeoutMs: ATTEMPT_TIMEOUT_MS,
    expect: 'json',
    isChallenge: saysRateLimited,
    dispatcher: proxyAgent,
  });

  if (RETRYABLE_STATUS.has(response.status)) {
    throw new Error(`Facebook API returned status ${response.status}`);
  }
  if (!response.ok) {
    throw new RefusalError(`Facebook API returned status ${response.status}`);
  }

  const json = (await response.json()) as GraphQLResponse<T>;

  // Errors can be partial, such as one listing's field failing server-side,
  // and arrive alongside usable data.
  if (json.errors?.length && !json.data) {
    throw new RefusalError(`Facebook GraphQL error: ${json.errors[0].message}`);
  }
  if (json.errors?.length) {
    console.error('[facebook] partial graphql error, continuing with data:', json.errors[0].message);
  }

  return json;
}

function saysRateLimited(body: string): boolean {
  try {
    const { errors } = JSON.parse(body) as GraphQLResponse<unknown>;
    return errors?.some(({ code, message }) => code === RATE_LIMIT_CODE || RATE_LIMIT_MESSAGE.test(message ?? '')) ?? false;
  } catch {
    return false;
  }
}

export async function fetchSearchPage(url: string): Promise<string> {
  const response = await outboundFetch('facebook', url, {
    headers: SEARCH_PAGE_HEADERS,
    timeoutMs: ATTEMPT_TIMEOUT_MS,
    expect: 'html',
    // A blocked or login-walled page is a 200 without the search payload.
    isChallenge: (html) => !html.includes('marketplace_search'),
    dispatcher: proxyAgent,
  });
  if (!response.ok) throw new Error(`Facebook page returned status ${response.status}`);
  return response.text();
}
