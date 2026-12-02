"use client";

/**
 * 无外部资产的合成音效系统。
 *
 * 设计要点（参考 3A 演示的单文件实现）：
 * - 总线上挂 compressor + master gain，所有音效经过同一条链路，音量可统一调节；
 * - 白噪声 buffer 只生成一次并复用，避免每次开枪都新建 AudioBuffer 造成 GC 抖动；
 * - 枪声按武器分档，并支持「远端衰减」：队友枪声按距离降低音量与高频；
 * - 首次用户交互后恢复 AudioContext，任何异常都静默降级，不影响玩法。
 */

import { getSettings, subscribeSettings } from "./settings";
import type { WeaponSound } from "./weapons";

interface ShotProfile {
  bodyFreq: number;
  bodySlide: number;
  bodyDur: number;
  bodyGain: number;
  bodyType: OscillatorType;
  crackDur: number;
  crackGain: number;
  crackFreq: number;
  tailDur: number;
  tailGain: number;
  tailFreq: number;
}

const SHOT_PROFILES: Record<WeaponSound, ShotProfile> = {
  pistol: {
    bodyFreq: 210, bodySlide: 70, bodyDur: 0.09, bodyGain: 0.16, bodyType: "square",
    crackDur: 0.05, crackGain: 0.12, crackFreq: 2200,
    tailDur: 0.12, tailGain: 0.05, tailFreq: 700,
  },
  smg: {
    bodyFreq: 235, bodySlide: 95, bodyDur: 0.06, bodyGain: 0.12, bodyType: "square",
    crackDur: 0.035, crackGain: 0.09, crackFreq: 2700,
    tailDur: 0.08, tailGain: 0.035, tailFreq: 950,
  },
  rifle: {
    bodyFreq: 175, bodySlide: 55, bodyDur: 0.11, bodyGain: 0.18, bodyType: "sawtooth",
    crackDur: 0.07, crackGain: 0.14, crackFreq: 1800,
    tailDur: 0.16, tailGain: 0.06, tailFreq: 520,
  },
  shotgun: {
    bodyFreq: 120, bodySlide: 40, bodyDur: 0.18, bodyGain: 0.24, bodyType: "sawtooth",
    crackDur: 0.1, crackGain: 0.18, crackFreq: 1400,
    tailDur: 0.24, tailGain: 0.09, tailFreq: 380,
  },
  sniper: {
    bodyFreq: 150, bodySlide: 45, bodyDur: 0.2, bodyGain: 0.22, bodyType: "sawtooth",
    crackDur: 0.12, crackGain: 0.2, crackFreq: 1600,
    tailDur: 0.3, tailGain: 0.09, tailFreq: 420,
  },
  gatling: {
    bodyFreq: 215, bodySlide: 90, bodyDur: 0.055, bodyGain: 0.11, bodyType: "square",
    crackDur: 0.03, crackGain: 0.08, crackFreq: 2900,
    tailDur: 0.07, tailGain: 0.03, tailFreq: 1000,
  },
  rocket: {
    bodyFreq: 110, bodySlide: 38, bodyDur: 0.26, bodyGain: 0.22, bodyType: "sawtooth",
    crackDur: 0.16, crackGain: 0.14, crackFreq: 900,
    tailDur: 0.35, tailGain: 0.1, tailFreq: 300,
  },
};

class GameAudio {
  private ctx: AudioContext | null = null;

  private master: GainNode | null = null;

  private noiseBuffer: AudioBuffer | null = null;

  private volume = 1;

  private muted = false;

  constructor() {
    if (typeof window === "undefined") return;
    this.volume = getSettings().volume;
    subscribeSettings((settings) => {
      this.volume = settings.volume;
      this.applyVolume();
    });
  }

  private ensure(): AudioContext | null {
    if (typeof window === "undefined") return null;
    if (!this.ctx) {
      const w = window as unknown as {
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      };
      const Ctor = w.AudioContext ?? w.webkitAudioContext;
      if (!Ctor) return null;
      try {
        this.ctx = new Ctor();
        const compressor = this.ctx.createDynamicsCompressor();
        compressor.threshold.value = -18;
        compressor.knee.value = 22;
        compressor.ratio.value = 6;
        compressor.attack.value = 0.003;
        compressor.release.value = 0.24;
        this.master = this.ctx.createGain();
        this.master.gain.value = 0;
        this.master.connect(compressor).connect(this.ctx.destination);
        this.applyVolume();
      } catch {
        this.ctx = null;
        this.master = null;
        return null;
      }
    }
    if (this.ctx.state === "suspended") void this.ctx.resume();
    return this.ctx;
  }

  private applyVolume(): void {
    if (!this.master || !this.ctx) return;
    const target = this.muted ? 0.0001 : Math.max(0.0001, this.volume * 0.9);
    try {
      this.master.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02);
    } catch {
      this.master.gain.value = target;
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyVolume();
  }

  private tone(
    frequency: number,
    duration: number,
    type: OscillatorType,
    gain: number,
    slideTo?: number,
    lowpass?: number,
  ): void {
    const ctx = this.ensure();
    if (!ctx || !this.master) return;
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(frequency, now);
      if (slideTo !== undefined) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), now + duration);
      }
      amp.gain.setValueAtTime(0.0001, now);
      amp.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), now + 0.004);
      amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      let node: AudioNode = osc;
      if (lowpass !== undefined) {
        const filter = ctx.createBiquadFilter();
        filter.type = "lowpass";
        filter.frequency.value = lowpass;
        node = node.connect(filter);
      }
      node.connect(amp).connect(this.master);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    } catch {
      // 音频失败不影响玩法
    }
  }

  /** 复用同一段噪声 buffer，避免每次射击重新分配内存。 */
  private noiseSource(): AudioBufferSourceNode | null {
    const ctx = this.ensure();
    if (!ctx) return null;
    try {
      if (!this.noiseBuffer) {
        const frames = Math.floor(ctx.sampleRate * 1.2);
        const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let index = 0; index < frames; index += 1) {
          data[index] = Math.random() * 2 - 1;
        }
        this.noiseBuffer = buffer;
      }
      const source = ctx.createBufferSource();
      source.buffer = this.noiseBuffer;
      return source;
    } catch {
      return null;
    }
  }

  private noise(
    duration: number,
    gain: number,
    filterType: BiquadFilterType,
    cutoff: number,
    q = 0.9,
  ): void {
    const ctx = this.ensure();
    const source = this.noiseSource();
    if (!ctx || !source || !this.master) return;
    try {
      const now = ctx.currentTime;
      const filter = ctx.createBiquadFilter();
      filter.type = filterType;
      filter.frequency.setValueAtTime(Math.max(80, cutoff), now);
      filter.Q.value = q;
      const amp = ctx.createGain();
      amp.gain.setValueAtTime(gain, now);
      amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      source.connect(filter).connect(amp).connect(this.master);
      source.start(now, Math.random() * 0.5, duration + 0.02);
    } catch {
      // 音频失败不影响玩法
    }
  }

  /**
   * 枪声。local=true 时是玩家自己的枪（无衰减、带高频）；
   * 远端枪声按距离衰减音量和高频，避免全图枪声糊成一片。
   */
  shot(sound: WeaponSound, options: { distance?: number; local?: boolean } = {}): void {
    const local = options.local ?? true;
    const distance = options.distance ?? 0;
    const attenuation = local ? 1 : 1 / (1 + distance * 0.16);
    if (attenuation < 0.03) return;
    const profile = SHOT_PROFILES[sound] ?? SHOT_PROFILES.rifle;
    const hf = local ? 1 : Math.max(0.25, 1 - distance * 0.03);

    this.tone(
      profile.bodyFreq,
      profile.bodyDur,
      profile.bodyType,
      profile.bodyGain * attenuation,
      profile.bodySlide,
      local ? undefined : 900 + 2000 * hf,
    );
    this.noise(
      profile.crackDur,
      profile.crackGain * attenuation,
      "bandpass",
      profile.crackFreq * hf,
      1.1,
    );
    this.noise(
      profile.tailDur,
      profile.tailGain * attenuation,
      "lowpass",
      profile.tailFreq * (0.6 + 0.4 * hf),
    );
    if (local) this.noise(0.02, 0.05, "highpass", 3200, 0.7);
  }

  /** 命中提示音：普通命中是短促高音，高伤害命中更亮更重。 */
  hit(critical = false): void {
    this.tone(critical ? 1250 : 940, 0.06, "triangle", critical ? 0.14 : 0.1, 620);
    if (critical) {
      this.tone(1720, 0.045, "sine", 0.1, 1200);
      this.noise(0.04, 0.05, "bandpass", 2600, 1.4);
    }
  }

  /** 击倒提示：下行双音 + 低频闷响，和普通命中明确区分。 */
  kill(): void {
    this.tone(720, 0.08, "triangle", 0.14, 520);
    window.setTimeout(() => this.tone(480, 0.14, "triangle", 0.12, 300), 60);
    this.tone(95, 0.18, "sine", 0.12, 55);
  }

  empty(): void {
    this.tone(1400, 0.018, "square", 0.08, 900);
    this.noise(0.02, 0.05, "highpass", 2500, 0.8);
  }

  /** 换弹起手：退弹匣的机械声。 */
  reloadStart(sound: WeaponSound = "rifle"): void {
    const heavy = sound === "shotgun" || sound === "sniper" || sound === "rocket";
    this.tone(heavy ? 250 : 320, 0.05, "square", 0.09, heavy ? 150 : 190);
    this.noise(heavy ? 0.05 : 0.035, 0.08, "bandpass", heavy ? 1500 : 2400, 1.2);
  }

  /** 换弹完成：推入弹匣 + 拉栓。 */
  reloadEnd(sound: WeaponSound = "rifle"): void {
    const heavy = sound === "shotgun" || sound === "sniper" || sound === "rocket";
    this.tone(heavy ? 170 : 210, 0.055, "square", 0.11, heavy ? 240 : 280);
    this.noise(0.045, 0.1, "bandpass", heavy ? 1800 : 2800, 1.4);
    window.setTimeout(() => {
      this.tone(90, 0.06, "sine", 0.08, 60);
      this.noise(0.03, 0.05, "highpass", 2200, 0.9);
    }, 90);
  }

  switchWeapon(): void {
    this.noise(0.055, 0.07, "bandpass", 1400, 1);
    this.tone(520, 0.05, "sine", 0.07, 320);
  }

  /** 脚步：短促低频噪声，左右脚交替时略微变调，避免机械重复 */
  footstep(sprinting: boolean): void {
    const base = sprinting ? 96 : 128;
    this.tone(base, 0.055, "sine", sprinting ? 0.035 : 0.022, base * 0.55);
    this.noise(sprinting ? 0.06 : 0.045, sprinting ? 0.028 : 0.016, "lowpass", 520);
  }

  jump(): void {
    this.noise(0.08, 0.05, "lowpass", 700);
  }

  land(): void {
    this.noise(0.1, 0.09, "lowpass", 420);
    this.tone(95, 0.1, "sine", 0.07, 55);
  }

  /** 命中场景：按材质给出不同的冲击声（短促、低增益，连射时不糊） */
  impact(surface: string, strength = 1): void {
    const gain = Math.max(0, Math.min(1, strength));
    if (gain <= 0.02) return;
    switch (surface) {
      case "metal":
        this.tone(1900, 0.045, "sine", 0.05 * gain, 820);
        this.noise(0.03, 0.04 * gain, "bandpass", 3200, 1.7);
        break;
      case "wood":
        this.tone(420, 0.045, "triangle", 0.05 * gain, 240);
        this.noise(0.04, 0.045 * gain, "bandpass", 950, 1.1);
        break;
      case "grass":
        this.noise(0.05, 0.035 * gain, "lowpass", 520, 0.7);
        break;
      case "fabric":
        this.noise(0.04, 0.03 * gain, "lowpass", 640, 0.8);
        break;
      default:
        // concrete / stone / plastic：闷响 + 细碎尘土
        this.tone(220, 0.04, "square", 0.035 * gain, 150);
        this.noise(0.05, 0.05 * gain, "lowpass", 980, 0.8);
        break;
    }
  }

  /** 被小怪近战命中：闷响 + 短促撕裂噪声，和开枪命中区分开 */
  hurt(): void {
    this.tone(120, 0.16, "sawtooth", 0.16, 58);
    this.noise(0.12, 0.12, "lowpass", 560);
  }

  stomp(): void {
    this.tone(72, 0.32, "sine", 0.14, 42);
    this.noise(0.22, 0.12, "lowpass", 240);
  }

  breath(): void {
    this.tone(150, 0.55, "sawtooth", 0.07, 340);
    this.noise(0.5, 0.07, "bandpass", 900, 0.8);
  }

  phase(): void {
    this.tone(180, 0.45, "sawtooth", 0.08, 460);
    this.tone(270, 0.3, "triangle", 0.05, 620);
  }

  down(): void {
    this.tone(160, 0.5, "sine", 0.1, 60);
  }

  roundStart(): void {
    this.tone(392, 0.18, "triangle", 0.09);
    window.setTimeout(() => this.tone(587, 0.24, "triangle", 0.09), 110);
    window.setTimeout(() => this.tone(784, 0.34, "triangle", 0.08), 230);
  }

  roundEnd(): void {
    this.tone(392, 0.25, "triangle", 0.07);
    window.setTimeout(() => this.tone(523, 0.35, "triangle", 0.07), 120);
    window.setTimeout(() => this.tone(659, 0.5, "triangle", 0.07), 240);
  }

  uiClick(): void {
    this.tone(680, 0.035, "sine", 0.07, 460);
  }
}

export const gameAudio = new GameAudio();
