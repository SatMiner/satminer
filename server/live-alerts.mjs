export function createLiveAlerts({
  now = Date.now,
  remindAfter = 15 * 60_000,
  emit = (event) => console.error(JSON.stringify(event)),
} = {}) {
  const active = new Map();

  return function report(code, unhealthy, details = {}) {
    const at = now();
    const previous = active.get(code);
    if (unhealthy && (previous === undefined || at - previous >= remindAfter)) {
      active.set(code, at);
      emit({ service: 'satminer-live', code, state: 'active', at, ...details });
    } else if (!unhealthy && previous !== undefined) {
      active.delete(code);
      emit({ service: 'satminer-live', code, state: 'resolved', at, ...details });
    }
  };
}
