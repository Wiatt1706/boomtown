"use client";

/**
 * 无外部资产的合成音效。首次用户交互后恢复 AudioContext，
 * 所有音效都做了音量限制与异常兜底，失败时静默不影响游戏。
 */
class GameAudio {
  private ctx: AudioContext | null = null;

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
      } catch {
        return null;
      }
    }
    if (this.ctx.state === "suspended") void this.ctx.resume();
    return this.ctx;
  }

  private tone(
    frequency: number,
    duration: number,
    type: OscillatorType,
    gain: number,
    slideTo?: number,
  ): void {
    const ctx = this.ensure();
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(frequency, now);
      if (slideTo !== undefined) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), now + duration);
      }
      amp.gain.setValueAtTime(gain, now);
      amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(amp).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + duration);
    } catch {
      // 音频失败不影响玩法
    }
  }

  private noise(duration: number, gain: number, cutoff: number): void {
    const ctx = this.ensure();
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const frames = Math.max(1, Math.floor(ctx.sampleRate * duration));
      const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let index = 0; index < frames; index += 1) {
        data[index] = (Math.random() * 2 - 1) * (1 - index / frames);
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(cutoff, now);
      const amp = ctx.createGain();
      amp.gain.setValueAtTime(gain, now);
      amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      source.connect(filter).connect(amp).connect(ctx.destination);
      source.start(now);
    } catch {
      // 音频失败不影响玩法
    }
  }

  shot(): void {
    this.tone(240, 0.07, "square", 0.045, 90);
    this.noise(0.05, 0.03, 1800);
  }

  /** 脚步：短促低频噪声，左右脚交替时略微变调，避免机械重复 */
  footstep(sprinting: boolean): void {
    const base = sprinting ? 96 : 128;
    this.tone(base, 0.055, "sine", sprinting ? 0.035 : 0.022, base * 0.55);
    this.noise(sprinting ? 0.06 : 0.045, sprinting ? 0.028 : 0.016, 520);
  }

  /** 换弹：弹匣脱出 + 推入两段机械声 */
  reload(): void {
    this.tone(320, 0.05, "square", 0.03, 180);
    window.setTimeout(() => {
      this.tone(190, 0.06, "square", 0.035, 260);
      this.noise(0.035, 0.02, 2400);
    }, 260);
  }

  hit(): void {
    this.tone(920, 0.06, "triangle", 0.05, 620);
  }

  /** 被小怪近战命中：闷响 + 短促撕裂噪声，和开枪命中区分开 */
  hurt(): void {
    this.tone(120, 0.14, "sawtooth", 0.06, 62);
    this.noise(0.09, 0.035, 640);
  }

  stomp(): void {
    this.tone(72, 0.32, "sine", 0.14, 42);
    this.noise(0.22, 0.12, 240);
  }

  breath(): void {
    this.tone(150, 0.55, "sawtooth", 0.05, 340);
    this.noise(0.5, 0.05, 900);
  }

  phase(): void {
    this.tone(180, 0.45, "sawtooth", 0.08, 460);
    this.tone(270, 0.3, "triangle", 0.05, 620);
  }

  down(): void {
    this.tone(160, 0.5, "sine", 0.1, 60);
  }

  roundEnd(): void {
    this.tone(392, 0.25, "triangle", 0.06);
    window.setTimeout(() => this.tone(523, 0.35, "triangle", 0.06), 120);
    window.setTimeout(() => this.tone(659, 0.5, "triangle", 0.06), 240);
  }
}

export const gameAudio = new GameAudio();
