import { useSyncExternalStore } from 'react';
import { subscribeCurrency, currencyVersion, getCurrency } from './currency.js';

export function useCurrency() {
  useSyncExternalStore(subscribeCurrency, currencyVersion);
  return getCurrency();
}
