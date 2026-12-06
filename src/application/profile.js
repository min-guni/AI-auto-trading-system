import { AsyncLocalStorage } from 'node:async_hooks';

export const profile = new AsyncLocalStorage();
