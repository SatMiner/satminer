import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveAlerts } from '../server/live-alerts.mjs';

test('operational alerts report transitions and limit repeated messages', () => {
  let now = 0;
  const events = [];
  const report = createLiveAlerts({ now: () => now, remindAfter: 10, emit: (event) => events.push(event) });
  report('transfer-delay', false);
  report('transfer-delay', true, { affected: 3 });
  report('transfer-delay', true);
  now = 10;
  report('transfer-delay', true, { affected: 2 });
  report('transfer-delay', false);
  report('transfer-delay', false);
  assert.deepEqual(events.map(({ state, at, affected }) => [state, at, affected]), [
    ['active', 0, 3], ['active', 10, 2], ['resolved', 10, undefined],
  ]);
});
