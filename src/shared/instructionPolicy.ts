import type { CampaignBriefSpec, EditingPolicy } from './types.ts';

/**
 * Builds a permissive default EditingPolicy (all creative tools allowed unless
 * explicitly forbidden by user/campaign instructions).
 */
export function createDefaultEditingPolicy(): EditingPolicy {
  return {
    allowZoom: true,
    allowInteriorCuts: true,
    allowSubtitles: true,
    allowHookBanner: true,
    allowCoverIntro: true,
    allowBRoll: true,
    allowColorGrade: true,
    allowProgressBar: true,
    allowWatermark: true,
    allowOnScreenText: true,
    allowBackgroundMusic: true,
    allowSfx: true,
    allowAiVoiceover: true,
    allowAudioProcessing: true,
    allowSilenceRemoval: true,
    strictOriginalAudioOnly: false,
    preserveSourceAspect: false,
    prohibitedReasons: {},
    appliedOverrides: [],
    summary: 'Standard creative editing enabled (no restrictions detected).',
  };
}

interface PolicyRule {
  key: keyof Pick<
    EditingPolicy,
    | 'allowZoom'
    | 'allowInteriorCuts'
    | 'allowSubtitles'
    | 'allowHookBanner'
    | 'allowCoverIntro'
    | 'allowBRoll'
    | 'allowColorGrade'
    | 'allowProgressBar'
    | 'allowWatermark'
    | 'allowOnScreenText'
    | 'allowBackgroundMusic'
    | 'allowSfx'
    | 'allowAiVoiceover'
    | 'allowAudioProcessing'
    | 'allowSilenceRemoval'
  >;
  label: string;
  patterns: RegExp[];
  overrideReason: string;
}

const STRICT_DISABLE_RULES: PolicyRule[] = [
  {
    key: 'allowZoom',
    label: 'zoom',
    patterns: [
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:dynamic\s+|auto\s+|camera\s+)?zoom(?:ing|s)?\b/i,
      /\bdo\s*n[o']?t\s+(?:use\s+|add\s+|apply\s+)?(?:dynamic\s+|auto\s+)?zoom\b/i,
      /\bstatic\s+camera\s+only\b/i,
      /\bkeep\s+static\s+framing\b/i,
    ],
    overrideReason: 'Dynamic zoom disabled per instruction',
  },
  {
    key: 'allowInteriorCuts',
    label: 'cuts',
    patterns: [
      /\b(?:no|without|avoid|disable|zero)\s+(?:interior\s+|jump\s+|extra\s+|auto\s+)?cuts\b/i,
      /\bdo\s*n[o']?t\s+(?:cut|trim|chop)\s+(?:the\s+|inside\s+|middle\s+)?(?:clip|video|dialogue|speech)\b/i,
      /\b(?:uncut|continuous\s+take|single\s+take|no\s+trimming|do\s+not\s+trim)\b/i,
    ],
    overrideReason: 'Interior jump-cuts disabled per instruction',
  },
  {
    key: 'allowSilenceRemoval',
    label: 'silence removal',
    patterns: [
      /\b(?:no|without|disable|skip)\s+(?:silence\s+removal|pause\s+removal|removing\s+pauses|cutting\s+pauses)\b/i,
      /\bdo\s*n[o']?t\s+(?:remove|cut|trim)\s+(?:silences?|pauses?|dead\s+air)\b/i,
      /\bkeep\s+(?:all\s+)?(?:silences?|pauses?|natural\s+pauses?|dead\s+air)\b/i,
      /\b(?:uncut|continuous\s+take|single\s+take)\b/i,
    ],
    overrideReason: 'Silence/pause removal disabled per instruction',
  },
  {
    key: 'allowSubtitles',
    label: 'subtitles',
    patterns: [
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:auto\s+|burned[- ]in\s+|ai\s+)?(?:subtitles?|captions?)\b/i,
      /\bdo\s*n[o']?t\s+(?:add|burn|put|show|include|generate)\s+(?:any\s+)?(?:subtitles?|captions?)\b/i,
      /\bclean\s+video\s+without\s+(?:text|captions?|subtitles?)\b/i,
    ],
    overrideReason: 'Subtitles/captions disabled per instruction',
  },
  {
    key: 'allowHookBanner',
    label: 'hook banner',
    patterns: [
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:hook\s+(?:banner|text|card|overlay|title|intro)|opening\s+(?:title|banner|hook\s+text)|intro\s+(?:title|card|banner))\b/i,
      /\bdo\s*n[o']?t\s+(?:add|show|put|use|burn)\s+(?:a\s+|any\s+)?(?:hook\s+(?:banner|text|card|title)|intro\s+(?:title|card|banner))\b/i,
    ],
    overrideReason: 'Opening hook banner disabled per instruction',
  },
  {
    key: 'allowCoverIntro',
    label: 'cover intro frame',
    patterns: [
      /\b(?:no|without|avoid|disable|remove|skip|zero)\s+(?:cover\s+(?:frame|intro|flash)|frame[- ]?0\s+cover|thumbnail\s+intro|thumbnail\s+flash)\b/i,
      /\bdo\s*n[o']?t\s+(?:add|insert|flash|burn)\s+(?:the\s+|a\s+)?(?:cover|thumbnail)\s+(?:frame|intro|at\s+start)\b/i,
    ],
    overrideReason: 'Frame-0 cover flash disabled per instruction',
  },
  {
    key: 'allowBRoll',
    label: 'B-roll',
    patterns: [
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:b[- ]?roll|stock\s+footage|overlay\s+clips?|extra\s+clips?)\b/i,
      /\bdo\s*n[o']?t\s+(?:add|use|insert|mix)\s+(?:any\s+)?(?:b[- ]?roll|stock\s+footage|stock\s+video)\b/i,
    ],
    overrideReason: 'B-roll / stock footage disabled per instruction',
  },
  {
    key: 'allowColorGrade',
    label: 'color grading',
    patterns: [
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:color\s+grad(?:e|ing)|color\s+filters?|lut(?:s)?|filters?|color\s+correction|grading)\b/i,
      /\bdo\s*n[o']?t\s+(?:color\s+grade|apply\s+(?:a\s+)?filter|alter\s+colors?|change\s+colors?)\b/i,
      /\b(?:original|natural|raw|untouched)\s+colors?\b/i,
    ],
    overrideReason: 'Color grading/filters disabled per instruction',
  },
  {
    key: 'allowProgressBar',
    label: 'progress bar',
    patterns: [
      /\b(?:no|without|avoid|disable|remove|skip|zero)\s+(?:progress\s+bar|timeline\s+bar|bottom\s+bar|playback\s+bar)\b/i,
      /\bdo\s*n[o']?t\s+(?:add|show|burn)\s+(?:a\s+|the\s+)?progress\s+bar\b/i,
    ],
    overrideReason: 'Bottom progress bar disabled per instruction',
  },
  {
    key: 'allowWatermark',
    label: 'watermark',
    patterns: [
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:watermarks?|branding|channel\s+watermark|logo\s+overlay)\b/i,
      /\bdo\s*n[o']?t\s+(?:add|put|burn|show)\s+(?:a\s+|any\s+)?(?:watermarks?|logos?)\b/i,
      /\bno\s+logo\b/i,
    ],
    overrideReason: 'Logo/watermark overlay disabled per instruction',
  },
  {
    key: 'allowOnScreenText',
    label: 'on-screen text',
    patterns: [
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:on[- ]?screen\s+text|text\s+overlays?|pop[- ]?up\s+text|floating\s+text)\b/i,
      /\bdo\s*n[o']?t\s+(?:add|put|burn|show)\s+(?:any\s+)?(?:on[- ]?screen\s+text|text\s+overlays?)\b/i,
    ],
    overrideReason: 'On-screen text overlays disabled per instruction',
  },
  {
    key: 'allowBackgroundMusic',
    label: 'background music',
    patterns: [
      /\bbackground\s+music\s*:\s*not\s+allowed\b/i,
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:background\s+|added\s+|bg\s+|synthetic\s+)?music\b/i,
      /\bdo\s*n[o']?t\s+(?:add|use|mix|include)\s+(?:any\s+)?(?:background\s+)?music\b/i,
      /\boriginal\s+(?:trailer\s+|video\s+|source\s+)?audio\s+only\b/i,
    ],
    overrideReason: 'Background music disabled per instruction',
  },
  {
    key: 'allowSfx',
    label: 'sound effects',
    patterns: [
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:sfx|sound\s+effects?|whoosh(?:es)?|risers?|stings?|impact\s+sounds?)\b/i,
      /\bdo\s*n[o']?t\s+(?:add|use|mix|include)\s+(?:any\s+)?(?:sfx|sound\s+effects?)\b/i,
      /\boriginal\s+(?:trailer\s+|video\s+|source\s+)?audio\s+only\b/i,
    ],
    overrideReason: 'Sound effects (SFX) disabled per instruction',
  },
  {
    key: 'allowAiVoiceover',
    label: 'AI voiceover',
    patterns: [
      /\b(?:no|without|avoid|forbid|disable|remove|skip|zero)\s+(?:ai\s+)?(?:voice[- ]?overs?|ai\s+voices?|ai\s+narration|voice[- ]?clones?|tts)\b/i,
      /\bdo\s*n[o']?t\s+(?:add|use|generate)\s+(?:an?\s+)?(?:ai\s+)?(?:voice[- ]?over|narration|voice[- ]?clone)\b/i,
      /\boriginal\s+(?:trailer\s+|video\s+|source\s+)?audio\s+only\b/i,
    ],
    overrideReason: 'AI voiceover/narration disabled per instruction',
  },
  {
    key: 'allowAudioProcessing',
    label: 'audio processing',
    patterns: [
      /\b(?:no|without|avoid|disable|skip)\s+(?:audio\s+(?:processing|effects?|eq|compression|mastering|filters?|enhancement)|voice\s+(?:enhancement|processing|effects?)|denois(?:e|ing))\b/i,
      /\bdo\s*n[o']?t\s+(?:alter|modify|process|enhance|change)\s+(?:the\s+)?audio\b/i,
      /\b(?:raw|untouched|unprocessed|exact\s+original)\s+audio\b/i,
    ],
    overrideReason: 'Audio EQ/compression processing bypassed per instruction',
  },
];

const RAW_VIDEO_PATTERN =
  /\b(?:raw\s+video\s+only|zero\s+edits?|no\s+extra\s+edits?|minimal\s+edits?\s+only|do\s*n[o']?t\s+add\s+(?:any\s+)?overlays?|no\s+overlays?(?:\s+at\s+all)?|completely\s+clean\s+clip)\b/i;

const NO_TEXT_AT_ALL_PATTERN =
  /\b(?:no\s+text\s+at\s+all|zero\s+text|without\s+any\s+text|no\s+text\s+on\s+screen)\b/i;

const PRESERVE_ASPECT_PATTERN =
  /\b(?:keep\s+original\s+aspect(?:\s+ratio)?|preserve\s+aspect(?:\s+ratio)?|no\s+cropping|do\s*n[o']?t\s+crop)\b/i;

/**
 * Parses arbitrary user/campaign instructions into a strict, deterministic EditingPolicy.
 * Any predefined editing tool explicitly contradicted by instructions is strictly disabled
 * so the app never overrides what the user actually asked for.
 */
export function buildEditingPolicyFromInstructions(params: {
  clipPrompt?: string | null;
  campaignInstructions?: string | null;
  campaignBrief?: CampaignBriefSpec | null;
  perClipInstruction?: string | null;
}): EditingPolicy {
  const policy = createDefaultEditingPolicy();
  const combined = [
    params.campaignInstructions || '',
    params.campaignBrief?.rawInstructions || '',
    params.clipPrompt || '',
    params.perClipInstruction || '',
  ]
    .filter(Boolean)
    .join('\n')
    .trim();

  if (!combined) return policy;

  const disable = (
    key: PolicyRule['key'],
    reason: string
  ) => {
    if (policy[key]) {
      policy[key] = false;
      policy.prohibitedReasons[key] = reason;
      if (!policy.appliedOverrides.includes(reason)) {
        policy.appliedOverrides.push(reason);
      }
    }
  };

  // 1. Honor structured campaign brief flags first
  if (params.campaignBrief) {
    if (params.campaignBrief.forbidBackgroundMusic) {
      disable('allowBackgroundMusic', 'Background music forbidden by campaign brief');
    }
    if (params.campaignBrief.originalAudioOnly) {
      policy.strictOriginalAudioOnly = true;
      disable('allowBackgroundMusic', 'Original audio only (campaign brief)');
      disable('allowSfx', 'Original audio only (campaign brief)');
      disable('allowAiVoiceover', 'Original audio only (campaign brief)');
    }
    if (params.campaignBrief.forbidAiVoiceover) {
      disable('allowAiVoiceover', 'AI voiceover forbidden by campaign brief');
    }
  }

  // 2. Global "no overlays / raw video" shorthand
  if (RAW_VIDEO_PATTERN.test(combined)) {
    disable('allowHookBanner', 'Raw/no-overlay instruction disables hook banner');
    disable('allowCoverIntro', 'Raw/no-overlay instruction disables cover flash');
    disable('allowProgressBar', 'Raw/no-overlay instruction disables progress bar');
    disable('allowBRoll', 'Raw/no-overlay instruction disables B-roll');
    disable('allowOnScreenText', 'Raw/no-overlay instruction disables on-screen text');
    if (/\b(?:raw\s+video\s+only|zero\s+edits?|completely\s+clean\s+clip)\b/i.test(combined)) {
      disable('allowZoom', 'Raw video instruction disables zoom');
      disable('allowColorGrade', 'Raw video instruction disables color grading');
      disable('allowSubtitles', 'Raw video instruction disables subtitles');
      disable('allowInteriorCuts', 'Raw video instruction disables interior cuts');
      disable('allowSilenceRemoval', 'Raw video instruction disables silence removal');
    }
  }

  // 3. Global "no text at all"
  if (NO_TEXT_AT_ALL_PATTERN.test(combined)) {
    disable('allowSubtitles', 'No-text instruction disables subtitles');
    disable('allowHookBanner', 'No-text instruction disables hook banner');
    disable('allowOnScreenText', 'No-text instruction disables on-screen text');
  }

  // 4. Explicit original-audio-only
  if (/\boriginal\s+(?:trailer\s+|video\s+|source\s+)?audio\s+only\b/i.test(combined)) {
    policy.strictOriginalAudioOnly = true;
    disable('allowBackgroundMusic', 'Original audio only');
    disable('allowSfx', 'Original audio only');
    disable('allowAiVoiceover', 'Original audio only');
  }

  // 5. Preserve original aspect ratio / no cropping
  if (PRESERVE_ASPECT_PATTERN.test(combined)) {
    policy.preserveSourceAspect = true;
    policy.prohibitedReasons.preserveSourceAspect = 'Keep original aspect ratio (no cropping)';
    policy.appliedOverrides.push('Preserve original aspect ratio');
  }

  // 6. Per-tool negation rules
  for (const rule of STRICT_DISABLE_RULES) {
    if (rule.patterns.some((re) => re.test(combined))) {
      disable(rule.key, rule.overrideReason);
    }
  }

  // 7. Re-enable logo watermark ONLY if brief explicitly mandates it and user did NOT say "no watermark/no logo"
  if (
    params.campaignBrief?.logoWatermarkRequired &&
    !/\b(?:no|without|remove|disable)\s+(?:watermarks?|logos?)\b/i.test(combined)
  ) {
    policy.allowWatermark = true;
    delete policy.prohibitedReasons.allowWatermark;
  }

  // 8. Summarize active restrictions cleanly
  if (policy.appliedOverrides.length === 0) {
    policy.summary = 'All editing tools allowed — no instruction restrictions found.';
  } else {
    policy.summary = `Strict mode active: ${policy.appliedOverrides.length} predefined tool(s) locked off per your instructions.`;
  }

  return policy;
}

/**
 * Returns the concise human-readable lock message for a specific tool key, or null if allowed.
 */
export function getPolicyLockReason(
  policy: EditingPolicy | null | undefined,
  key: keyof EditingPolicy['prohibitedReasons'] | string
): string | null {
  if (!policy) return null;
  if (policy.prohibitedReasons && typeof policy.prohibitedReasons[key] === 'string') {
    return policy.prohibitedReasons[key];
  }
  return null;
}

/**
 * Merges a base deterministic policy with optional AI-detected restrictions.
 * Conservative rule: AI can tighten (disable) a tool, NEVER silently re-enable a tool
 * that the deterministic parser already blocked.
 */
export function mergeEditingPolicies(
  deterministic: EditingPolicy,
  aiTightening?: Partial<
    Pick<
      EditingPolicy,
      | 'allowZoom'
      | 'allowInteriorCuts'
      | 'allowSubtitles'
      | 'allowHookBanner'
      | 'allowCoverIntro'
      | 'allowBRoll'
      | 'allowColorGrade'
      | 'allowProgressBar'
      | 'allowWatermark'
      | 'allowOnScreenText'
      | 'allowBackgroundMusic'
      | 'allowSfx'
      | 'allowAiVoiceover'
      | 'allowAudioProcessing'
      | 'allowSilenceRemoval'
      | 'strictOriginalAudioOnly'
      | 'preserveSourceAspect'
    >
  > | null
): EditingPolicy {
  if (!aiTightening) return deterministic;
  const merged: EditingPolicy = {
    ...deterministic,
    prohibitedReasons: { ...deterministic.prohibitedReasons },
    appliedOverrides: [...deterministic.appliedOverrides],
  };

  const keys = Object.keys(aiTightening) as Array<keyof typeof aiTightening>;
  for (const k of keys) {
    if (k === 'strictOriginalAudioOnly' || k === 'preserveSourceAspect') {
      if (aiTightening[k] === true && !merged[k]) {
        merged[k] = true;
        merged.prohibitedReasons[k] =
          k === 'strictOriginalAudioOnly'
            ? 'Original audio only (AI instruction rule)'
            : 'Preserve original aspect ratio (AI instruction rule)';
        merged.appliedOverrides.push(merged.prohibitedReasons[k]);
      }
      continue;
    }
    if (aiTightening[k] === false && merged[k] !== false) {
      merged[k] = false;
      const reason = `Disabled by instruction rule (${k.replace(/^allow/, '')})`;
      merged.prohibitedReasons[k] = reason;
      if (!merged.appliedOverrides.includes(reason)) {
        merged.appliedOverrides.push(reason);
      }
    }
  }

  merged.summary =
    merged.appliedOverrides.length === 0
      ? 'All editing tools allowed — no instruction restrictions found.'
      : `Strict mode active: ${merged.appliedOverrides.length} predefined tool(s) locked off per your instructions.`;

  return merged;
}
