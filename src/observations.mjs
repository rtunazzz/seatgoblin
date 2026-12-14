import { isSlot } from "./gate.mjs";

// Persistent observations for dateless offers. The complete scan replaces
// silent state immediately; alerts keep their old value until delivered.
export function observeScan(state, result, { eligible = () => true, today } = {}) {
  const baseline = state.getValue(result.baselineKey) === true;
  const found = [];

  if (baseline) {
    for (const item of result.items) {
      const previous = state.getValue(item.stateKey);
      const next = result.values[item.stateKey];
      let change = null;
      if (next > 0 && (previous === undefined || next > previous)) change = previous === undefined ? "new" : "restock";
      if (change && eligible(item)) found.push({ ...item, key: item.stateKey, change, previous, stateValue: next });
    }
  }

  for (const key of state.valueKeys(`${result.prefix}|`)) {
    if (key !== result.baselineKey && !Object.hasOwn(result.values, key)) state.deleteValue(key);
  }
  for (const [key, value] of Object.entries(result.values)) state.setValue(key, value);
  state.setValue(result.baselineKey, true);

  // A failed delivery must not turn an unseen change into the new baseline.
  for (const item of found) {
    if (item.previous === undefined) state.deleteValue(item.stateKey);
    else state.setValue(item.stateKey, item.previous);
  }
  if (today) state.pruneValues(today, `${result.prefix}|`);
  return found;
}

export function commitObservations(state, found) {
  for (const item of found) {
    if (!isSlot(item)) state.setValue(item.stateKey, item.stateValue);
  }
}
