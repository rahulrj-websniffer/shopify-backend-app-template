import type { Provider } from '@nestjs/common';
import { AppHooks } from './app-hooks.js';

/**
 * Providers available to AppHooks. Add your own services here so they can be
 * injected into AppHooks' constructor.
 */
export const appHookProviders: Provider[] = [AppHooks];
