// Breakout-pyramid paper bot: 80% max exposure (8 of 10 SOL), reached only by adding
// cap-sized clips into coins that keep stepping to new highs. See strategy.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
