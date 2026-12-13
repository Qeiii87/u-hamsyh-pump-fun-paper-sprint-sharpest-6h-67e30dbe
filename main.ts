// Pump.fun Paper Sprint: Sharpest 6h Trader Wins.
//
// A breakout rider: buy a new curve only after its price has risen a clear
// step over its last few trades, risk a fixed small stake per coin, and exit
// on take-profit, stop-loss, trailing give-back, or a maximum hold time.
// One buy per coin; the strategy lives in strategy.ts.
//
// The grader runs this as `node /bot/main.ts` with cwd `/`, so nothing here
// reads a relative path: the strategy and the SDK shim are imported by
// module path, and all market data arrives over stdin through runBot.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
