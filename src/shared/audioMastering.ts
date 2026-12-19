import type { AudioMasteringProfile, EditingPolicy } from './types.ts';

export const AUDIO_MASTERING_PROFILES: Array<{
  id: AudioMasteringProfile;
  label: string;
  description: string;
}> = [
  {
    id: 'natural-broadcast',
    label: 'Natural Broadcast',
    description: 'Clear, rich, engaging voice with gentle warmth, air sheen & -14 LUFS loudness.',
  },
  {
    id: 'podcast-warm',
    label: 'Podcast Warm',
    description: 'Deep chest warmth, smooth vocal leveling & soft de-essing for story/talk reels.',
  },
  {
    id: 'crisp-gaming',
    label: 'Crisp Gaming / Stream',
    description: 'Cuts through game SFX with tight vocal presence, hum kill & dynamic control.',
  },
  {
    id: 'raw-original',
    label: 'Raw Original',
    description: '100% untouched source audio (zero EQ, denoise, or compression).',
  },
];

export interface VoiceMasterFilterSpec {
  profile: AudioMasteringProfile;
  filterChain: string;
  targetLufs: number;
  bitrateKbps: number;
  sampleRate: number;
  bypassed: boolean;
}

/**
 * Resolves the effective audio mastering profile while strictly honoring EditingPolicy.
 */
export function resolveEffectiveVoiceProfile(params: {
  requestedProfile?: AudioMasteringProfile | null;
  enhanceAudio?: boolean;
  editingPolicy?: EditingPolicy | null;
}): AudioMasteringProfile {
  if (params.editingPolicy && !params.editingPolicy.allowAudioProcessing) {
    return 'raw-original';
  }
  if (params.enhanceAudio === false) {
    return 'raw-original';
  }
  if (params.requestedProfile && AUDIO_MASTERING_PROFILES.some((p) => p.id === params.requestedProfile)) {
    return params.requestedProfile;
  }
  return 'natural-broadcast';
}

/**
 * Builds an FFmpeg audio mastering filter chain engineered for attractive, clear, natural,
 * engaging speech on YouTube Shorts & Instagram Reels.
 */
export function buildVoiceMasteringFilter(params: {
  requestedProfile?: AudioMasteringProfile | null;
  enhanceAudio?: boolean;
  editingPolicy?: EditingPolicy | null;
  humRemoval?: boolean;
  denoise?: boolean;
}): VoiceMasterFilterSpec {
  const profile = resolveEffectiveVoiceProfile(params);

  if (profile === 'raw-original') {
    return {
      profile,
      filterChain: 'aresample=48000',
      targetLufs: -14,
      bitrateKbps: 320,
      sampleRate: 48000,
      bypassed: true,
    };
  }

  const filters: string[] = [];

  if (params.humRemoval) {
    filters.push('equalizer=f=60:t=q:w=6:g=-14', 'equalizer=f=120:t=q:w=6:g=-10');
  }

  if (profile === 'natural-broadcast') {
    filters.push(
      'highpass=f=75',
      ...(params.denoise ? ['afftdn=nf=-28:tn=1'] : []),
      // Remove boxy low-mid mud so voice sounds open & natural
      'equalizer=f=260:t=q:w=1.4:g=-2.4',
      // Subtle chest warmth for engaging creator presence
      'equalizer=f=135:t=q:w=1.2:g=1.6',
      // Crisp intelligibility / vocal clarity boost
      'equalizer=f=3400:t=q:w=1.5:g=2.7',
      // Gentle sibilance control
      'equalizer=f=6800:t=q:w=2.4:g=-1.5',
      // Silky studio air shelf
      'treble=g=1.8:f=9500',
      // Smooth, natural vocal glue compression (engaging without pumping)
      'acompressor=threshold=-20dB:ratio=2.4:attack=12:release=140:makeup=2.2',
      'loudnorm=I=-14:TP=-1.0:LRA=9',
      'alimiter=limit=0.93',
      'aresample=48000'
    );
  } else if (profile === 'podcast-warm') {
    filters.push(
      'highpass=f=68',
      ...(params.denoise ? ['afftdn=nf=-30:tn=1'] : []),
      'equalizer=f=120:t=q:w=1.1:g=2.6',
      'equalizer=f=290:t=q:w=1.5:g=-2.8',
      'equalizer=f=2800:t=q:w=1.6:g=2.2',
      'equalizer=f=6500:t=q:w=2.5:g=-2.0',
      'treble=g=1.4:f=10000',
      'acompressor=threshold=-22dB:ratio=2.8:attack=15:release=170:makeup=2.6',
      'loudnorm=I=-14:TP=-1.0:LRA=8',
      'alimiter=limit=0.93',
      'aresample=48000'
    );
  } else {
    // 'crisp-gaming' — slices cleanly over game audio / ambient stream noise
    filters.push(
      'highpass=f=90',
      'afftdn=nf=-26:tn=1',
      'equalizer=f=240:t=q:w=1.3:g=-2.2',
      'equalizer=f=3800:t=q:w=1.4:g=3.2',
      'equalizer=f=7200:t=q:w=2.2:g=-1.8',
      'treble=g=2.2:f=9800',
      'acompressor=threshold=-19dB:ratio=3.0:attack=8:release=120:makeup=2.6',
      'loudnorm=I=-13.5:TP=-1.0:LRA=8',
      'alimiter=limit=0.93',
      'aresample=48000'
    );
  }

  return {
    profile,
    filterChain: filters.join(','),
    targetLufs: profile === 'crisp-gaming' ? -13.5 : -14,
    bitrateKbps: 320,
    sampleRate: 48000,
    bypassed: false,
  };
}

/**
 * Resolves output video dimensions and uncrushed bitrate parameters for true 4K or crisp 1080p.
 * Supports honoring preserveSourceAspect when user instructions forbid cropping.
 */
export function resolveRenderQualityProfile(params: {
  quality?: '4k' | '1080p' | null;
  aspectRatio: '9:16' | '1:1' | '16:9';
  sourceWidth?: number;
  sourceHeight?: number;
  preserveSourceAspect?: boolean;
}): {
  quality: '4k' | '1080p';
  w: number;
  h: number;
  crf: number;
  maxRateKbps: number;
  bufSizeKbps: number;
  x264Level: string;
  x264Preset: string;
  sharpnessAmount: number;
} {
  const quality: '4k' | '1080p' = params.quality === '1080p' ? '1080p' : '4k';

  if (params.preserveSourceAspect && params.sourceWidth && params.sourceHeight) {
    const longEdgeTarget = quality === '4k' ? 3840 : 1920;
    const srcLong = Math.max(params.sourceWidth, params.sourceHeight);
    const scale = srcLong > 0 ? Math.min(2, longEdgeTarget / srcLong) : 1;
    const even = (n: number) => Math.max(360, Math.round(n / 2) * 2);
    const w = even(params.sourceWidth * scale);
    const h = even(params.sourceHeight * scale);
    return {
      quality,
      w,
      h,
      crf: quality === '4k' ? 17 : 16,
      maxRateKbps: quality === '4k' ? 28000 : 16000,
      bufSizeKbps: quality === '4k' ? 56000 : 32000,
      x264Level: quality === '4k' ? '5.1' : '4.2',
      x264Preset: quality === '4k' ? 'veryfast' : 'fast',
      sharpnessAmount: quality === '4k' ? 0.35 : 0.3,
    };
  }

  let w = 1080;
  let h = 1920;
  if (quality === '4k') {
    if (params.aspectRatio === '1:1') {
      w = 2160;
      h = 2160;
    } else if (params.aspectRatio === '16:9') {
      w = 3840;
      h = 2160;
    } else {
      w = 2160;
      h = 3840;
    }
    return {
      quality,
      w,
      h,
      crf: 17,
      maxRateKbps: 28000,
      bufSizeKbps: 56000,
      x264Level: '5.1',
      x264Preset: 'veryfast',
      sharpnessAmount: 0.35,
    };
  }

  if (params.aspectRatio === '1:1') {
    w = 1080;
    h = 1080;
  } else if (params.aspectRatio === '16:9') {
    w = 1920;
    h = 1080;
  } else {
    w = 1080;
    h = 1920;
  }
  return {
    quality,
    w,
    h,
    crf: 16,
    maxRateKbps: 16000,
    bufSizeKbps: 32000,
    x264Level: '4.2',
    x264Preset: 'fast',
    sharpnessAmount: 0.3,
  };
}
