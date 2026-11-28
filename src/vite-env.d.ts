/// <reference types="vite/client" />

import type { IpLookupResult } from './lib/types';

declare global {
  const __STATIC_BUILD__: boolean;

  interface Window {
    __INITIAL_LOOKUP__?: IpLookupResult;
  }
}
