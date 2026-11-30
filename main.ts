// Crowd-verified launch sniper for the $2 Sprint: 6-Hour Solana Memecoin
// Paper-Trading Bot (make.fun, pumpfun-replay/v2).
//
// The strategy lives in strategy.ts; the wire protocol (hello, batch,
// orders, slot) is handled by the kit's SDK shim, vendored byte for byte
// in vendor/makefun-bot.ts. The grader runs `node main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
