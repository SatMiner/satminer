const PREFERENCE_KEY = 'satminer.mining-audio';

function readPreference() {
  try { return globalThis.localStorage.getItem(PREFERENCE_KEY) === 'on'; }
  catch { return false; }
}

function writePreference(enabled) {
  try { globalThis.localStorage.setItem(PREFERENCE_KEY, enabled ? 'on' : 'off'); }
  catch { /* The preference still applies for this page. */ }
}

function filter(context, type, frequency, resonance) {
  const node = context.createBiquadFilter();
  node.type = type;
  node.frequency.value = frequency;
  node.Q.value = resonance;
  return node;
}

function fade(parameter, value, time, timeConstant) {
  if (parameter.cancelAndHoldAtTime) parameter.cancelAndHoldAtTime(time);
  else parameter.cancelScheduledValues(time);
  parameter.setTargetAtTime(value, time, timeConstant);
}

export class MiningAudio {
  #AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  #enabled = this.available && readPreference();
  #document = globalThis.document;
  #context;
  #output;
  #volume;
  #gritBuffer;
  #motorWave;
  #drill;
  #cues = new Set();
  #active = false;
  #intensity = 0;

  constructor() {
    if (!this.available) return;
    const unlock = () => this.#unlock();
    this.#document?.addEventListener('click', unlock, true);
    this.#document?.addEventListener('keydown', unlock, true);
    this.#document?.addEventListener('visibilitychange', () => {
      this.#sync();
      if (this.#context) this.#unlock();
    });
  }

  get available() { return typeof this.#AudioContext === 'function'; }
  get enabled() { return this.#enabled; }

  async toggle() {
    if (!this.available) return false;
    this.#enabled = !this.#enabled;
    this.#sync();
    if (this.#enabled) this.#unlock();
    writePreference(this.#enabled);
    return this.#enabled;
  }

  setState({ phase, multiplier }) {
    const active = phase === 'active';
    const intensity = Number.isFinite(multiplier) ? Math.min(1, Math.log2(Math.max(1, multiplier)) / 4) : 0;
    if (active === this.#active && intensity === this.#intensity) return;
    this.#active = active;
    this.#intensity = intensity;
    this.#sync();
  }

  cue(kind) {
    if (!this.#audible || (kind !== 'extract' && kind !== 'collapse')) return;
    this.#withAudio(() => this.#playCue(kind === 'collapse'));
  }

  #playCue(collapse) {
    const context = this.#context;
    const now = context.currentTime;
    const duration = collapse ? 0.68 : 0.25;
    const sound = context.createGain();
    const grit = this.#gritSource();
    const band = filter(context, 'bandpass', collapse ? 530 : 1650, 0.7);
    const impact = context.createOscillator();
    const impactLevel = context.createGain();
    impact.type = 'triangle';
    impact.frequency.setValueAtTime(collapse ? 123 : 520, now);
    impact.frequency.exponentialRampToValueAtTime(collapse ? 44 : 275, now + duration * 0.62);
    impactLevel.gain.value = collapse ? 0.58 : 0.21;
    grit.connect(band).connect(sound);
    impact.connect(impactLevel).connect(sound);
    sound.connect(this.#output);
    sound.gain.setValueAtTime(0, now);
    sound.gain.linearRampToValueAtTime(collapse ? 0.22 : 0.19, now + 0.012);
    sound.gain.exponentialRampToValueAtTime(0.001, now + duration);

    const voice = { sound, grit, impact };
    this.#cues.add(voice);
    grit.onended = () => {
      this.#cues.delete(voice);
      sound.disconnect();
    };
    grit.start(now, 0.2);
    grit.stop(now + duration);
    impact.start(now);
    impact.stop(now + duration);
  }

  get #audible() {
    return this.#enabled && !this.#document?.hidden && this.#context?.state === 'running';
  }

  #unlock() {
    if (!this.#enabled || this.#document?.hidden) return;
    this.#withAudio(() => {
      if (!this.#context) this.#createContext();
      if (this.#context.state === 'running') {
        this.#sync();
      } else {
        void this.#context.resume().then(() => this.#sync(), () => {});
      }
    });
  }

  #withAudio(update) {
    try { update(); }
    catch {
      const context = this.#context;
      this.#context = undefined;
      this.#AudioContext = undefined;
      this.#enabled = false;
      this.#drill = undefined;
      this.#cues.clear();
      try { void context?.close().catch(() => {}); }
      catch { /* Playback is optional even when the browser cannot release the audio device. */ }
    }
  }

  #createContext() {
    const context = new this.#AudioContext();
    this.#context = context;
    const output = filter(context, 'highpass', 43, 0.7);
    const compressor = context.createDynamicsCompressor();
    const volume = context.createGain();
    compressor.threshold.value = -22;
    compressor.knee.value = 12;
    compressor.ratio.value = 8;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.12;
    volume.gain.value = 0;
    output.connect(compressor).connect(volume).connect(context.destination);

    const sampleRate = context.sampleRate;
    const grit = context.createBuffer(1, Math.floor(2 * sampleRate), sampleRate);
    const samples = grit.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) {
      const time = index / sampleRate;
      const bite = 0.55 + 0.25 * Math.sin(2 * Math.PI * 19 * time) + 0.2 * Math.sin(2 * Math.PI * 4.5 * time);
      samples[index] = (Math.random() * 2 - 1) * bite;
    }

    // Harmonics keep the motor audible on small speakers and soften the buzz of a plain sawtooth.
    this.#motorWave = context.createPeriodicWave(new Float32Array(8), Float32Array.of(0, 0.8, 0.65, 0.42, 0.26, 0.16, 0.09, 0.06));
    this.#gritBuffer = grit;
    this.#output = output;
    this.#volume = volume;
    context.addEventListener('statechange', () => this.#sync());
  }

  #gritSource() {
    const source = this.#context.createBufferSource();
    source.buffer = this.#gritBuffer;
    return source;
  }

  #sync() {
    this.#withAudio(() => this.#updatePlayback());
  }

  #updatePlayback() {
    if (!this.#context) return;
    const audible = this.#audible;
    const now = this.#context.currentTime;
    fade(this.#volume.gain, audible ? 0.65 : 0, now, 0.01);
    if (!audible || !this.#active) this.#stopDrill();
    if (!audible) {
      for (const { sound, grit, impact } of this.#cues) {
        fade(sound.gain, 0, now, 0.008);
        grit.stop(now + 0.04);
        impact.stop(now + 0.04);
      }
      this.#cues.clear();
      return;
    }
    if (!this.#active) return;
    if (!this.#drill) this.#startDrill();
    const { motor, band, sound } = this.#drill;
    fade(motor.frequency, 48 + 19 * this.#intensity, now, 0.19);
    fade(band.frequency, 520 + 390 * this.#intensity, now, 0.18);
    fade(sound.gain, 0.18 + 0.06 * this.#intensity, now, 0.09);
  }

  #startDrill() {
    const context = this.#context;
    const sound = context.createGain();
    const motor = context.createOscillator();
    const motorLevel = context.createGain();
    const grit = this.#gritSource();
    const band = filter(context, 'bandpass', 330, 0.65);
    sound.gain.value = 0;
    motor.setPeriodicWave(this.#motorWave);
    motor.frequency.value = 31;
    motorLevel.gain.value = 0.46;
    grit.loop = true;
    motor.connect(motorLevel).connect(sound);
    grit.connect(band).connect(sound);
    sound.connect(this.#output);
    motor.start();
    grit.start();
    grit.onended = () => sound.disconnect();
    this.#drill = { sound, motor, grit, band };
  }

  #stopDrill() {
    if (!this.#drill) return;
    const { sound, motor, grit } = this.#drill;
    const now = this.#context.currentTime;
    fade(sound.gain, 0, now, 0.027);
    fade(motor.frequency, 31, now, 0.05);
    motor.stop(now + 0.15);
    grit.stop(now + 0.15);
    this.#drill = undefined;
  }
}
