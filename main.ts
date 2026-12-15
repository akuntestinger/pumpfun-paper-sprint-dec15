// Entrypoint: exhaustion-reclaim core + cost-ranked pacing probes.
// The strategy lives in strategy.ts; vendor/makefun-bot.ts is the kit SDK shim.
//
// PARAMS is passed explicitly (rather than relying on createStrategy's
// default) so the exact parameter set this entry trades is visible at the
// entrypoint, and validateParams runs here first: a parameter set whose
// bands or sizing caps do not nest fails at startup with a named invariant
// instead of silently trading on broken thresholds. createStrategy
// re-validates, so direct library use gets the same guarantee.

import { runBot } from './vendor/makefun-bot.ts';
import { PARAMS, createStrategy, validateParams } from './strategy.ts';

await runBot(createStrategy(validateParams(PARAMS)));
