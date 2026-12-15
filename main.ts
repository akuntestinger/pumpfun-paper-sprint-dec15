// Entrypoint: exhaustion-reclaim core + cost-ranked pacing probes.
// The strategy lives in strategy.ts; vendor/makefun-bot.ts is the kit SDK shim.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
