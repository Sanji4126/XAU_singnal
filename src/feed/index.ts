import type { AppConfig, PriceFeed } from '../types.ts';
import { createOandaFeed } from './oanda.ts';
import { createSimFeed } from './sim.ts';
import { createSpotFeed } from './spot.ts';
import { createYahooFeed } from './yahoo.ts';

/** Create the configured PriceFeed instance for the given AppConfig. */
export function createFeed(
  cfg: AppConfig,
  onStatus?: (c: boolean) => void,
  fetchFn?: typeof fetch,
): PriceFeed {
  switch (cfg.feed) {
    case 'spot':
      return createSpotFeed({
        url: cfg.spotUrl,
        pollMs: cfg.spotPollMs,
        yahooSymbol: cfg.yahooSymbol,
        fetchFn,
        onStatus,
      });
    case 'oanda':
      if (!cfg.oanda) throw new Error('OANDA credentials missing');
      return createOandaFeed({
        apiKey: cfg.oanda.apiKey,
        accountId: cfg.oanda.accountId,
        env: cfg.oanda.env,
        fetchFn,
        onStatus,
      });
    case 'yahoo':
      return createYahooFeed({
        symbol: cfg.yahooSymbol,
        pollMs: cfg.spotPollMs,
        fetchFn,
        onStatus,
      });
    case 'sim':
      return createSimFeed();
  }
}
