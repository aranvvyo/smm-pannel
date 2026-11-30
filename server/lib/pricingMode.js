// The pricing-floor mode, stored in settings.pricing_floor_mode.
//   'observe' (default): existing prices are not repriced by sync, and services priced below
//                        the 35% minimum are not hidden or refused. Supplier cost increases are
//                        still repriced to the floor, and new manual/bulk writes are still checked.
//   'enforce':           every sale path refuses or hides a below-minimum price.
// Switch to 'enforce' only after the dry-run repricing report has been reviewed and approved.
import { getSetting } from '../db.js';

export const PRICING_FLOOR_MODE_KEY = 'pricing_floor_mode';
export function pricingFloorMode() {
  return getSetting(PRICING_FLOOR_MODE_KEY) === 'enforce' ? 'enforce' : 'observe';
}
export function floorEnforced() {
  return pricingFloorMode() === 'enforce';
}
