const endpoint = '/api/practice/activity';
const POLL_MS = 2_500;
const HEARTBEAT_MS = 2_000;
const rigs = ['A', 'B'];
const eventLabels = { drilling: 'Drilling', extracted: 'Extracted', collapsed: 'Collapsed' };
const get = (id) => document.getElementById(id);

function validActivity(item, active) {
  return typeof item?.id === 'string' && item.id.length <= 64
    && /^Miner [a-f0-9]{4,8}$/i.test(item.miner)
    && rigs.includes(item.rig)
    && Number.isFinite(item.multiplier) && item.multiplier >= 1 && item.multiplier <= 100
    && Number.isFinite(active ? item.updatedAt : item.at)
    && (active || Object.hasOwn(eventLabels, item.kind) || item.kind === 'stopped');
}

function activityItem(item, active) {
  const row = document.createElement('li');
  const kind = active ? 'drilling' : item.kind;
  row.dataset.kind = kind;
  const name = document.createElement('strong');
  name.textContent = `${item.miner} / ${item.rig}`;
  const status = document.createElement('span');
  status.textContent = eventLabels[kind];
  const multiplier = document.createElement('span');
  multiplier.className = 'miner-multiplier';
  multiplier.textContent = `${item.multiplier.toFixed(2)}×`;
  row.append(name, status, multiplier);
  return row;
}

export class PracticeActivity {
  constructor() {
    this.session = globalThis.crypto?.randomUUID?.();
    this.lastRound = null;
    this.liveRound = false;
    this.sequence = BigInt(Date.now()) * 1_000n;
    this.transportRound = null;
    this.entries = new Map();
    this.request = null;
    this.posts = new Map();
    this.signature = '';
    this.paused = true;
    if (this.session) {
      setInterval(() => {
        if (!document.hidden) void this.refresh();
      }, POLL_MS);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) void this.refresh();
      });
      window.addEventListener('pagehide', event => {
        if (!event.persisted) this.stop();
      });
    } else {
      this.render(null);
    }
  }

  update(round) {
    if (!this.session || this.paused) return;
    if (!round) {
      this.stop();
      this.lastRound = null;
      this.liveRound = false;
      return;
    }
    if (round.id !== this.lastRound) {
      this.entries.clear();
      this.lastRound = round.id;
      this.transportRound = (++this.sequence).toString();
      this.liveRound = round.phase === 'queued' || round.phase === 'active';
    }
    const now = Date.now();
    for (const rig of rigs) {
      const position = round.rigs[rig];
      const prior = this.entries.get(rig);
      if (position.phase === 'active' && (!prior || now - prior.at >= HEARTBEAT_MS)) {
        this.send(rig, 'drilling', Number(round.multiplierFp) / 1_000_000);
        this.entries.set(rig, { kind: 'drilling', at: now });
      } else if ((!prior || prior.kind === 'drilling') && position.phase === 'collapsed' && this.liveRound) {
        this.send(rig, 'collapsed', Number(position.multiplierFp) / 1_000_000);
        this.entries.set(rig, { kind: 'collapsed', at: now });
      } else if ((!prior || prior.kind === 'drilling') && position.phase === 'paid' && this.liveRound) {
        const kind = position.kind === 'void' ? 'stopped' : 'extracted';
        this.send(rig, kind, Number(position.multiplierFp) / 1_000_000);
        this.entries.set(rig, { kind, at: now });
      }
    }
  }

  stop() {
    for (const [rig, entry] of this.entries) {
      if (entry.kind === 'drilling') this.send(rig, 'stopped', 1);
    }
    this.entries.clear();
  }

  setPaused(paused) {
    if (this.paused === paused) return;
    this.paused = paused;
    if (!paused) void this.refresh();
  }

  send(rig, kind, multiplier) {
    const body = JSON.stringify({ session: this.session, rig, round: this.transportRound, kind, multiplier });
    const previous = this.posts.get(rig);
    if (previous && kind === 'drilling') return;
    const send = () => fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true,
      signal: AbortSignal.timeout(3_000),
    }).catch(() => {});
    const promise = previous ? previous.then(send) : send();
    this.posts.set(rig, promise);
    void promise.finally(() => {
      if (this.posts.get(rig) === promise) this.posts.delete(rig);
    });
  }

  async refresh() {
    if (!this.session || this.paused || this.request) return;
    this.request = fetch(endpoint, {
      headers: { 'X-Practice-Session': this.session }, cache: 'no-store', signal: AbortSignal.timeout(3_500),
    });
    try {
      const response = await this.request;
      if (!response.ok) throw Error('Activity unavailable');
      const data = await response.json();
      if (!Array.isArray(data?.active) || !Array.isArray(data.recent)
          || data.active.length > 12 || data.recent.length > 12
          || !data.active.every(item => validActivity(item, true))
          || !data.recent.every(item => validActivity(item, false))) throw Error('Invalid activity');
      this.render(data);
    } catch {
      this.render(null);
    } finally {
      this.request = null;
    }
  }

  render(data) {
    const active = data?.active ?? [];
    const recent = data?.recent.filter(item => item.kind !== 'stopped') ?? [];
    const signature = JSON.stringify(data);
    if (signature === this.signature) return;
    this.signature = signature;
    get('stage-miners').dataset.state = !data ? 'error' : active.length ? 'active' : 'idle';
    get('stage-miners-count').textContent = active.length ? `${active.length} active` : 'Practice';
    get('stage-miners-status').textContent = !data ? 'Activity unavailable' : recent.length ? 'Latest outcome' : 'No other rigs drilling';
    get('stage-miners-status').hidden = active.length > 0;
    const stageEntries = active.length ? active.slice(0, 2) : recent.slice(0, 1);
    get('stage-miners-list').replaceChildren(...stageEntries.map(item => activityItem(item, active.length > 0)));
    get('miners-active-count').textContent = String(active.length);
    get('miners-active-count').hidden = !active.length;
    get('miners-toggle-count').textContent = String(active.length);
    get('miners-toggle-count').hidden = !active.length;
    get('miners-toggle').dataset.state = active.length ? 'active' : 'idle';
    get('miners-active-empty').textContent = !data ? 'Activity unavailable. Reconnecting…' : 'No other practice rigs are drilling right now.';
    get('miners-active-empty').hidden = active.length > 0;
    get('miners-recent-empty').hidden = recent.length > 0 || !data;
    get('miners-active').replaceChildren(...active.map(item => activityItem(item, true)));
    get('miners-recent').replaceChildren(...recent.map(item => activityItem(item, false)));
  }
}
