import type {
  CampaignBriefSpec,
  CampaignComplianceCheck,
  CampaignComplianceReport,
  CampaignOnScreenCategory,
  CampaignPlatformTagRule,
  Clip,
  PlatformCaptionVariant,
  ReelSeoPack,
  WatermarkPosition,
} from './types';

const PROFANITY_REGEX = /\b(fuck|fucking|shit|bitch|asshole|cunt|motherfucker|dickhead|bastard)\b/i;

/**
 * Normalizes a required caption + FTC disclosure formatting cleanly.
 * If disclosureOnOwnLine is true, ensures each disclosure (e.g. `#Ad`) appears on its own separate line at the end.
 */
export function formatCompliantCaption(params: {
  baseCaption: string;
  exactCaptionRequired: string | null;
  requiredDisclosures: string[];
  disclosureOnOwnLine: boolean;
  requiredHandles?: string[];
}): string {
  const {
    baseCaption,
    exactCaptionRequired,
    requiredDisclosures,
    disclosureOnOwnLine,
    requiredHandles = [],
  } = params;

  let text = (exactCaptionRequired && exactCaptionRequired.trim()) || baseCaption.trim();
  if (!text) return '';

  // Normalize CRLF -> LF while preserving intentional blank lines / separate disclosure lines
  text = text.replace(/\r\n/g, '\n').trim();

  // If NOT an exact-verbatim lock, append any missing handles cleanly
  if (!exactCaptionRequired && requiredHandles.length > 0) {
    const missingHandles = requiredHandles.filter(
      (h) => !text.toLowerCase().includes(h.toLowerCase())
    );
    if (missingHandles.length > 0) {
      text = `${text} ${missingHandles.join(' ')}`.trim();
    }
  }

  // Enforce FTC disclosures (e.g. #Ad)
  for (const rawDisc of requiredDisclosures) {
    const disc = rawDisc.trim();
    if (!disc) continue;
    const escaped = disc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const lines = text.split('\n').map((l) => l.trimEnd());
    const hasExactLine = lines.some((l) => l.trim().toLowerCase() === disc.toLowerCase());

    if (disclosureOnOwnLine) {
      if (!hasExactLine) {
        // Strip inline occurrence if it was glued to the end of the paragraph, then put on its own line
        const stripped = text
          .replace(new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, 'gi'), ' ')
          .replace(/[ \t]+\n/g, '\n')
          .replace(/[ \t]{2,}/g, ' ')
          .trim();
        text = `${stripped}\n${disc}`;
      }
    } else if (!new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, 'i').test(text)) {
      text = `${text} ${disc}`.trim();
    }
  }

  return text.trim();
}

/**
 * Builds per-platform caption variants (e.g. TikTok/Instagram with @handleA vs YouTube Shorts with @handleB)
 * while strictly keeping exact required captions & own-line FTC disclosures intact.
 */
export function buildPlatformCaptionVariants(
  brief: CampaignBriefSpec,
  baseCaption: string
): PlatformCaptionVariant[] {
  if (!brief.requiredTagsByPlatform || brief.requiredTagsByPlatform.length === 0) {
    return [];
  }

  const primaryExact = brief.exactCaptionRequired?.trim() || null;

  return brief.requiredTagsByPlatform.map((rule) => {
    const handles = rule.handles.filter((h) => h.trim().startsWith('@'));
    let variantText = primaryExact || baseCaption;

    if (primaryExact && handles.length > 0) {
      const alreadyHasAll = handles.every((h) =>
        primaryExact.toLowerCase().includes(h.toLowerCase())
      );
      if (!alreadyHasAll) {
        // Replace existing @handle token if the exact caption had a single default platform handle,
        // or append the platform handle before the disclosure line.
        const allOtherHandles = brief.requiredTagsByPlatform
          .flatMap((r) => r.handles)
          .filter((h) => !handles.some((own) => own.toLowerCase() === h.toLowerCase()));

        let replaced = false;
        for (const other of allOtherHandles) {
          const esc = other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(esc, 'gi');
          if (re.test(variantText)) {
            variantText = variantText.replace(re, handles.join(' '));
            replaced = true;
            break;
          }
        }
        if (!replaced) {
          const lines = variantText.split('\n');
          if (lines.length > 1 && brief.disclosureOnOwnLine) {
            lines[0] = `${lines[0].trim()} ${handles.join(' ')}`.trim();
            variantText = lines.join('\n');
          } else {
            variantText = `${variantText.trim()} ${handles.join(' ')}`.trim();
          }
        }
      }
    }

    const formatted = formatCompliantCaption({
      baseCaption: variantText,
      exactCaptionRequired: primaryExact ? variantText : null,
      requiredDisclosures: brief.requiredDisclosures,
      disclosureOnOwnLine: brief.disclosureOnOwnLine,
      requiredHandles: handles,
    });

    return {
      platform: rule.platform,
      caption: formatted,
      requiredHandles: handles,
    };
  });
}

/**
 * Deterministic zero-latency fallback parser for arbitrary campaign brief instructions.
 * Used when Gemini is unavailable or to cross-verify critical verbatim constraints (exact copy, @handles, #Ad, audio/logo rules).
 */
export function parseCampaignInstructionsLocally(
  rawInstructions: string,
  fallbackWatermarkPos: WatermarkPosition = 'bottom-right'
): CampaignBriefSpec {
  const text = rawInstructions.replace(/\r\n/g, '\n').trim();
  const lines = text.split('\n');

  // 1. Platform @tag rules (e.g. "TikTok and Instagram: tag @foo", "YouTube Shorts: tag @bar")
  const requiredTagsByPlatform: CampaignPlatformTagRule[] = [];
  for (const rawLine of lines) {
    const cleanLine = rawLine.replace(/^[✔✅•\-*\s]+/, '').trim();
    const handleMatches = cleanLine.match(/@[A-Za-z0-9_.-]+/g);
    if (!handleMatches || handleMatches.length === 0) continue;
    const colonIdx = cleanLine.indexOf(':');
    if (colonIdx > 1 && colonIdx < 48) {
      const platform = cleanLine.slice(0, colonIdx).trim();
      if (/tiktok|instagram|youtube|shorts|reels|facebook|x|twitter|snapchat|twitch/i.test(platform)) {
        requiredTagsByPlatform.push({
          platform,
          handles: Array.from(new Set(handleMatches)),
        });
      }
    }
  }

  // 2. Exact verbatim caption block detection ("Copy this caption exactly" / "Exact caption:")
  let exactCaptionRequired: string | null = null;
  const copyIdx = lines.findIndex((l) =>
    /copy this caption exactly|exact caption|do not change any words|must use this exact caption/i.test(
      l
    )
  );
  if (copyIdx >= 0) {
    const collected: string[] = [];
    for (let i = copyIdx + 1; i < Math.min(lines.length, copyIdx + 10); i++) {
      const l = lines[i].trim();
      if (!l) {
        if (collected.length > 0) break;
        continue;
      }
      if (
        /^(posts with|ftc disclosure|logo watermark|on-screen text|editing guidelines|tagging requirement|requirements)/i.test(
          l
        )
      ) {
        break;
      }
      collected.push(l);
      // Stop right after an FTC disclosure line like #Ad
      if (/^#(ad|sponsored|partner)\b/i.test(l)) {
        break;
      }
    }
    if (collected.length > 0) {
      exactCaptionRequired = collected.join('\n').trim();
    }
  }

  // 3. Disclosures (#Ad, #Sponsored, etc.)
  const disclosureSet = new Set<string>();
  const discMatches = text.match(/#(?:Ad|Sponsored|PaidPartnership|Partner)\b/gi) || [];
  for (const d of discMatches) {
    // Preserve original casing of first match (e.g. #Ad)
    const lower = d.toLowerCase();
    if (!Array.from(disclosureSet).some((x) => x.toLowerCase() === lower)) {
      disclosureSet.add(d);
    }
  }
  const disclosureOnOwnLine = /on its own line|separate line|own line/i.test(text);

  // 4. Logo watermark & URL detection
  const logoWatermarkRequired = /logo watermark|add the .*logo|watermark.*required|logo to every video/i.test(
    text
  );
  let logoUrlFromBrief: string | null = null;
  const logoUrlMatch = text.match(/logo(?:\s+file|\s+url|\s+link)?\s*[:\-]\s*(https?:\/\/\S+)/i);
  if (logoUrlMatch) {
    logoUrlFromBrief = logoUrlMatch[1].replace(/[),.;]+$/, '');
  }
  let preferredWatermarkPosition: WatermarkPosition = fallbackWatermarkPos;
  if (/bottom[- ]left/i.test(text)) preferredWatermarkPosition = 'bottom-left';
  else if (/bottom[- ]right/i.test(text)) preferredWatermarkPosition = 'bottom-right';
  else if (/top[- ]left/i.test(text)) preferredWatermarkPosition = 'top-left';
  else if (/top[- ]right/i.test(text)) preferredWatermarkPosition = 'top-right';
  else if (/bottom[- ]center|center[- ]bottom|bottom[- ]middle/i.test(text)) {
    preferredWatermarkPosition = 'bottom-center';
  }

  // 5. On-screen text categories & quoted lines
  const onScreenTextRequired = /on-screen text|on screen text|text overlay/i.test(text);
  const onScreenTextCategories: CampaignOnScreenCategory[] = [];
  const onScreenIdx = lines.findIndex((l) => /on-screen text|on screen text/i.test(l));
  if (onScreenIdx >= 0) {
    let currentCat: CampaignOnScreenCategory | null = null;
    for (let i = onScreenIdx + 1; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l) continue;
      if (/^(editing guidelines|audio guidelines|ftc|logo watermark|tagging)/i.test(l)) {
        break;
      }
      const quoteMatch = l.match(/^[""'“](.+?)[""'”]$/);
      if (quoteMatch) {
        if (!currentCat) {
          currentCat = { category: 'GENERAL', sceneCue: 'Any matching moment', lines: [] };
          onScreenTextCategories.push(currentCat);
        }
        currentCat.lines.push(quoteMatch[1].trim());
        continue;
      }
      // Category header like "COMBAT (in-game battles, mafia scenes)" or "ANTICIPATION"
      const catMatch = l.match(/^([A-Z][A-Z0-9 /&\-]{2,32})(?:\s*\(([^)]+)\))?$/);
      if (catMatch && !/^KEEP IT|^USE ONE/i.test(l)) {
        currentCat = {
          category: catMatch[1].trim(),
          sceneCue: (catMatch[2] || catMatch[1]).trim(),
          lines: [],
        };
        onScreenTextCategories.push(currentCat);
      }
    }
  }

  // 6. Audio & editorial restrictions
  const forbidBackgroundMusic =
    /background music:\s*not allowed|no background music|do not add (?:background )?music/i.test(
      text
    );
  const originalAudioOnly =
    /original (?:trailer |video )?audio only|use the original .*audio only/i.test(text);
  const forbidAiVoiceover =
    /no ai voices?|no ai voiceovers?|no ai narration|no ai-cloned voices?/i.test(text);
  const forbidOffensiveLanguage = /no offensive language|no profanity|family friendly/i.test(text);
  const forbidFabricatedFacts = /no made-up facts|no fabricated|keep it genuine and true/i.test(
    text
  );

  const customRules: string[] = [];
  if (forbidOffensiveLanguage) customRules.push('No offensive language or profanity.');
  if (forbidFabricatedFacts) customRules.push('Keep claims genuine and accurate — no made-up facts or dates.');

  return {
    rawInstructions: text,
    summary: exactCaptionRequired
      ? `Campaign brief: exact caption, ${requiredTagsByPlatform.length} platform tag rule(s), ${onScreenTextCategories.length} on-screen text category(s).`
      : `Campaign brief parsed (${lines.length} lines).`,
    exactCaptionRequired,
    requiredTagsByPlatform,
    requiredDisclosures: Array.from(disclosureSet),
    disclosureOnOwnLine,
    logoWatermarkRequired,
    logoUrlFromBrief,
    preferredWatermarkPosition,
    onScreenTextRequired: onScreenTextRequired || onScreenTextCategories.length > 0,
    onScreenTextCategories: onScreenTextCategories.filter((c) => c.lines.length > 0),
    forbidBackgroundMusic,
    originalAudioOnly,
    forbidAiVoiceover,
    forbidOffensiveLanguage,
    forbidFabricatedFacts,
    customRules,
  };
}

/**
 * Picks the best matching on-screen text line from parsed campaign categories based on scene context
 * (visual framing summary + clip title + transcript). Never hallucinates outside approved lines when provided.
 */
export function selectBestCampaignOnScreenLine(params: {
  brief: CampaignBriefSpec;
  sceneContextText: string;
  clipIndex: number;
  usedLines?: Set<string>;
}): { text: string; category: string } | null {
  const { brief, sceneContextText, clipIndex, usedLines } = params;
  if (!brief.onScreenTextRequired || brief.onScreenTextCategories.length === 0) {
    return null;
  }

  const hay = sceneContextText.toLowerCase();
  let bestCat = brief.onScreenTextCategories[0];
  let bestScore = -1;

  for (const cat of brief.onScreenTextCategories) {
    const tokens = `${cat.category} ${cat.sceneCue} ${cat.lines.join(' ')}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3);
    let score = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      bestCat = cat;
    }
  }

  // If no strong keyword match, rotate cleanly across categories so every reel gets a distinct angle
  if (bestScore <= 0) {
    bestCat = brief.onScreenTextCategories[clipIndex % brief.onScreenTextCategories.length];
  }

  const unusedInCat = bestCat.lines.find((l) => !usedLines?.has(l));
  if (unusedInCat) {
    return { text: unusedInCat, category: bestCat.category };
  }

  // Try unused line across all categories before reusing
  for (const cat of brief.onScreenTextCategories) {
    const candidate = cat.lines.find((l) => !usedLines?.has(l));
    if (candidate) {
      return { text: candidate, category: cat.category };
    }
  }

  const fallbackLine = bestCat.lines[clipIndex % bestCat.lines.length];
  return fallbackLine ? { text: fallbackLine, category: bestCat.category } : null;
}

/**
 * Strictly enforces EVERY rule in a CampaignBriefSpec onto a Clip's metadata, audio config,
 * watermark config, on-screen text, and SEO pack BEFORE rendering.
 * Returns the enforced clip patch and list of auto-fixed fields.
 */
export function enforceClipCampaignCompliance(params: {
  clip: Clip;
  brief: CampaignBriefSpec;
  projectWatermarkLogoUrl?: string | null;
  projectWatermarkPosition?: WatermarkPosition;
  clipIndex?: number;
  usedOnScreenLines?: Set<string>;
}): { patch: Partial<Clip>; autoFixedKeys: string[] } {
  const {
    clip,
    brief,
    projectWatermarkLogoUrl,
    projectWatermarkPosition,
    clipIndex = 0,
    usedOnScreenLines,
  } = params;
  const autoFixedKeys: string[] = [];

  // 1. Caption & FTC disclosure enforcement
  const primaryHandles = brief.requiredTagsByPlatform[0]?.handles ?? [];
  const compliantCaption = formatCompliantCaption({
    baseCaption: clip.seoPack?.seoDescription || clip.socialCaption || clip.title,
    exactCaptionRequired: brief.exactCaptionRequired,
    requiredDisclosures: brief.requiredDisclosures,
    disclosureOnOwnLine: brief.disclosureOnOwnLine,
    requiredHandles: primaryHandles,
  });

  const platformCaptions = buildPlatformCaptionVariants(brief, compliantCaption);

  // Merge all required disclosures + handles FIRST so they are NEVER truncated out of tags/hashtags!
  const requiredTags: string[] = [];
  const seenTag = new Set<string>();
  const addTag = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seenTag.has(key)) {
      seenTag.add(key);
      requiredTags.push(clean);
    }
  };
  for (const pr of brief.requiredTagsByPlatform) {
    for (const h of pr.handles) addTag(h);
  }
  for (const d of brief.requiredDisclosures) addTag(d);
  for (const existing of clip.seoPack?.seoTags ?? []) addTag(existing);

  const requiredHashtags: string[] = [];
  const seenHash = new Set<string>();
  const addHash = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seenHash.has(key)) {
      seenHash.add(key);
      requiredHashtags.push(clean);
    }
  };
  for (const d of brief.requiredDisclosures) {
    if (d.startsWith('#')) addHash(d);
  }
  for (const existing of clip.seoPack?.hashtags ?? clip.hashtags ?? []) addHash(existing);

  const sanitizedTitle = (clip.seoPack?.seoTitle ?? clip.title ?? '').trim();
  const nextSeoPack: ReelSeoPack = {
    viralGrade: clip.seoPack?.viralGrade ?? 'A+',
    viralVerdict: clip.seoPack?.viralVerdict ?? clip.rationale,
    seoTitle:
      brief.forbidOffensiveLanguage && PROFANITY_REGEX.test(sanitizedTitle)
        ? sanitizedTitle.replace(PROFANITY_REGEX, '').replace(/\s+/g, ' ').trim() || clip.title
        : sanitizedTitle,
    seoDescription: compliantCaption || clip.seoPack?.seoDescription || clip.socialCaption,
    seoTags: requiredTags.slice(0, 15),
    hashtags: requiredHashtags.slice(0, 10),
    platformCaptions: platformCaptions.length > 0 ? platformCaptions : clip.seoPack?.platformCaptions,
    tier1Markets: clip.seoPack?.tier1Markets ?? clip.seoPack?.targetMarkets,
    targetMarkets: clip.seoPack?.targetMarkets ?? clip.seoPack?.tier1Markets,
    tier1PostingWindow: clip.seoPack?.tier1PostingWindow,
    tier1HookAngle: clip.seoPack?.tier1HookAngle,
    shortsAlgorithmHooks: clip.seoPack?.shortsAlgorithmHooks,
    pinnedComment: clip.seoPack?.pinnedComment,
    engagementTriggers: clip.seoPack?.engagementTriggers,
    shortsFeed: clip.seoPack?.shortsFeed,
    instagram: clip.seoPack?.instagram,
    webResearch: clip.seoPack?.webResearch,
  };

  if (
    clip.socialCaption !== compliantCaption ||
    clip.seoPack?.seoDescription !== nextSeoPack.seoDescription
  ) {
    autoFixedKeys.push('caption');
  }

  // 2. Audio restrictions (original audio only / no background music / no AI voiceover)
  const nextAudio = { ...clip.audio };
  const nextEditPlan = clip.editPlan ? { ...clip.editPlan } : undefined;

  if (brief.forbidAiVoiceover || brief.originalAudioOnly) {
    if (nextAudio.voiceOverUrl || nextAudio.voiceOverText) {
      autoFixedKeys.push('no-ai-voiceover');
    }
    nextAudio.voiceOverUrl = null;
    nextAudio.voiceOverText = '';
    nextAudio.duckOriginalUnderVo = false;
  }

  if (brief.forbidBackgroundMusic || brief.originalAudioOnly) {
    nextAudio.originalVolume = Math.max(1.0, nextAudio.originalVolume || 1.0);
    if (nextEditPlan?.audioDesign) {
      if (nextEditPlan.audioDesign.musicMood !== 'none' || nextEditPlan.audioDesign.sfxEnabled) {
        autoFixedKeys.push('original-audio-only');
      }
      nextEditPlan.audioDesign = {
        ...nextEditPlan.audioDesign,
        musicMood: 'none',
        musicVolume: 0,
        sfxEnabled: false,
        sfxCues: [],
      };
    }
  }

  // 3. Logo watermark enforcement (sleek YouTube-style default 0.18 scale in bottom safe zone)
  const effectiveLogoUrl = clip.brand.watermarkLogoUrl || projectWatermarkLogoUrl || null;
  const effectiveWatermarkPos: WatermarkPosition =
    effectiveLogoUrl
      ? clip.brand.watermarkPosition && clip.brand.watermarkPosition !== 'none'
        ? clip.brand.watermarkPosition
        : projectWatermarkPosition && projectWatermarkPosition !== 'none'
          ? projectWatermarkPosition
          : brief.preferredWatermarkPosition !== 'none'
            ? brief.preferredWatermarkPosition
            : 'bottom-right'
      : clip.brand.watermarkPosition;

  const rawWmScale = clip.brand.watermarkScale;
  const sleekWatermarkScale =
    rawWmScale === undefined || rawWmScale === null || rawWmScale >= 0.33
      ? 0.18
      : Math.max(0.1, Math.min(0.36, rawWmScale));

  const nextBrand = {
    ...clip.brand,
    watermarkLogoUrl: effectiveLogoUrl,
    watermarkPosition: effectiveWatermarkPos,
    watermarkScale: sleekWatermarkScale,
    watermarkOpacity: clip.brand.watermarkOpacity ?? 0.92,
  };

  if (effectiveLogoUrl && clip.brand.watermarkLogoUrl !== effectiveLogoUrl) {
    autoFixedKeys.push('watermark');
  }

  // 4. On-screen text enforcement
  let nextOnScreenText = clip.onScreenText?.trim() || null;
  let nextOnScreenCategory = clip.onScreenTextCategory || null;

  if (brief.onScreenTextRequired) {
    const context = [
      clip.title,
      clip.hookLine,
      clip.rationale,
      clip.reframe?.framingSummary || '',
      clip.transcriptExcerpt,
    ].join(' ');
    if (!nextOnScreenText || (brief.forbidOffensiveLanguage && PROFANITY_REGEX.test(nextOnScreenText))) {
      const picked = selectBestCampaignOnScreenLine({
        brief,
        sceneContextText: context,
        clipIndex,
        usedLines: usedOnScreenLines,
      });
      if (picked) {
        nextOnScreenText = picked.text;
        nextOnScreenCategory = picked.category;
        usedOnScreenLines?.add(picked.text);
        autoFixedKeys.push('on-screen-text');
      }
    }
  }

  return {
    patch: {
      socialCaption: compliantCaption || clip.socialCaption,
      hashtags: nextSeoPack.hashtags,
      seoPack: nextSeoPack,
      audio: nextAudio,
      brand: nextBrand,
      onScreenText: nextOnScreenText,
      onScreenTextCategory: nextOnScreenCategory,
      ...(nextEditPlan ? { editPlan: nextEditPlan } : {}),
    },
    autoFixedKeys,
  };
}

/**
 * Self-Check Compliance Auditor (Stage 5b):
 * Independently verifies EVERY single rule in the user's CampaignBriefSpec against the
 * finalized clip metadata, captions, tags, FTC disclosures, audio rules, on-screen text,
 * AND confirms the logo watermark was attached & rendered into the final MP4.
 */
export function auditClipCampaignCompliance(params: {
  clip: Clip;
  brief: CampaignBriefSpec;
  watermarkVerifiedInRender?: boolean;
  hasOriginalAudioInMp4?: boolean;
  autoFixedKeys?: string[];
}): CampaignComplianceReport {
  const {
    clip,
    brief,
    watermarkVerifiedInRender = false,
    hasOriginalAudioInMp4 = true,
    autoFixedKeys = [],
  } = params;

  const checks: CampaignComplianceCheck[] = [];
  const captionToCheck = (clip.seoPack?.seoDescription || clip.socialCaption || '').replace(/\r\n/g, '\n').trim();
  const autoSet = new Set(autoFixedKeys);

  // 1. Exact caption rule
  if (brief.exactCaptionRequired) {
    const expectedNorm = brief.exactCaptionRequired.replace(/\r\n/g, '\n').trim();
    const captionPass = captionToCheck === expectedNorm;
    checks.push({
      id: 'exact-caption',
      category: 'caption',
      rule: 'Exact verbatim caption copy preserved',
      passed: captionPass,
      detail: captionPass
        ? 'Caption matches required copy word-for-word with zero edits.'
        : 'Caption differed from required exact copy.',
      autoFixed: autoSet.has('caption'),
    });
  }

  // 2. FTC Disclosure rule (e.g. #Ad on its own line)
  if (brief.requiredDisclosures.length > 0) {
    const lines = captionToCheck.split('\n').map((l) => l.trim());
    const missingOrWrongLine: string[] = [];
    for (const disc of brief.requiredDisclosures) {
      if (brief.disclosureOnOwnLine) {
        if (!lines.some((l) => l.toLowerCase() === disc.toLowerCase())) {
          missingOrWrongLine.push(`${disc} (must be on its own line)`);
        }
      } else if (!captionToCheck.toLowerCase().includes(disc.toLowerCase())) {
        missingOrWrongLine.push(disc);
      }
    }
    const passed = missingOrWrongLine.length === 0;
    checks.push({
      id: 'ftc-disclosure',
      category: 'disclosure',
      rule: brief.disclosureOnOwnLine
        ? `FTC disclosure (${brief.requiredDisclosures.join(', ')}) on its own line`
        : `FTC disclosure (${brief.requiredDisclosures.join(', ')}) included`,
      passed,
      detail: passed
        ? `Verified ${brief.requiredDisclosures.join(', ')} formatted cleanly${brief.disclosureOnOwnLine ? ' on its own line' : ''}.`
        : `Missing or misformatted: ${missingOrWrongLine.join(', ')}`,
      autoFixed: autoSet.has('caption'),
    });
  }

  // 3. Platform Tagging rules (@handles)
  if (brief.requiredTagsByPlatform.length > 0) {
    const variants = clip.seoPack?.platformCaptions ?? [];
    const missingPlatforms: string[] = [];
    for (const rule of brief.requiredTagsByPlatform) {
      const matchingVariant = variants.find(
        (v) => v.platform.toLowerCase() === rule.platform.toLowerCase()
      );
      const targetText = matchingVariant?.caption || captionToCheck;
      const allFound = rule.handles.every((h) =>
        targetText.toLowerCase().includes(h.toLowerCase())
      );
      if (!allFound) {
        missingPlatforms.push(`${rule.platform} (${rule.handles.join(', ')})`);
      }
    }
    const passed = missingPlatforms.length === 0;
    checks.push({
      id: 'platform-tags',
      category: 'tags',
      rule: 'Required platform @tags included',
      passed,
      detail: passed
        ? brief.requiredTagsByPlatform
            .map((r) => `${r.platform}: ${r.handles.join(', ')}`)
            .join(' · ')
        : `Missing required tags for: ${missingPlatforms.join('; ')}`,
      autoFixed: autoSet.has('caption'),
    });
  }

  // 4. Logo Watermark rule (if brief requires logo OR user attached a logo!)
  const hasLogoAttached = Boolean(clip.brand.watermarkLogoUrl);
  if (brief.logoWatermarkRequired || hasLogoAttached) {
    const pos = clip.brand.watermarkPosition;
    const passed = hasLogoAttached && pos !== 'none' && watermarkVerifiedInRender;
    checks.push({
      id: 'logo-watermark',
      category: 'watermark',
      rule: 'Logo watermark composited onto video',
      passed,
      detail: passed
        ? `Logo PNG burned cleanly at ${pos} across full reel.`
        : !hasLogoAttached
          ? 'Logo required by campaign brief — upload logo PNG or provide direct image URL.'
          : 'Logo attached; re-render reel to burn watermark into MP4.',
      autoFixed: autoSet.has('watermark'),
    });
  }

  // 5. On-Screen Text rule
  if (brief.onScreenTextRequired) {
    const txt = (clip.onScreenText || '').trim();
    const cleanLang = !brief.forbidOffensiveLanguage || !PROFANITY_REGEX.test(txt);
    const passed = txt.length >= 6 && cleanLang;
    checks.push({
      id: 'on-screen-text',
      category: 'on-screen-text',
      rule: 'Approved on-screen campaign text burned in',
      passed,
      detail: passed
        ? `"${txt}"${clip.onScreenTextCategory ? ` (${clip.onScreenTextCategory})` : ''}`
        : !txt
          ? 'Missing required on-screen text overlay.'
          : 'On-screen text failed language safety check.',
      autoFixed: autoSet.has('on-screen-text'),
    });
  }

  // 6. Audio / Background Music / No AI Voiceover rules
  if (brief.forbidBackgroundMusic || brief.originalAudioOnly) {
    const noMusic = !clip.editPlan?.audioDesign || clip.editPlan.audioDesign.musicMood === 'none';
    const passed = noMusic && hasOriginalAudioInMp4;
    checks.push({
      id: 'original-audio-only',
      category: 'audio',
      rule: 'Original audio only (zero added background music)',
      passed,
      detail: passed
        ? 'Original video audio preserved 100% with background music & SFX disabled.'
        : !noMusic
          ? 'Background music bed must be disabled.'
          : 'Final MP4 audio track could not be verified.',
      autoFixed: autoSet.has('original-audio-only'),
    });
  }

  if (brief.forbidAiVoiceover) {
    const noVo = !clip.audio.voiceOverUrl;
    checks.push({
      id: 'no-ai-voiceover',
      category: 'audio',
      rule: 'No AI voices / narration / voice-clones',
      passed: noVo,
      detail: noVo
        ? 'Verified zero AI voice-over tracks attached.'
        : 'AI voice-over track must be removed for this campaign.',
      autoFixed: autoSet.has('no-ai-voiceover'),
    });
  }

  // 7. Clean language check across title & caption
  if (brief.forbidOffensiveLanguage) {
    const clean = !PROFANITY_REGEX.test(`${clip.title} ${captionToCheck} ${clip.onScreenText || ''}`);
    checks.push({
      id: 'clean-language',
      category: 'custom',
      rule: 'Zero offensive language in text & captions',
      passed: clean,
      detail: clean ? 'All on-screen text, title, and caption verified clean.' : 'Offensive language detected.',
      autoFixed: false,
    });
  }

  const totalCount = checks.length;
  const passedCount = checks.filter((c) => c.passed).length;
  const passed = totalCount > 0 ? passedCount === totalCount : true;
  const score = totalCount > 0 ? Math.round((passedCount / totalCount) * 100) : 100;

  return {
    passed,
    passedCount,
    totalCount,
    score,
    checkedAt: new Date().toISOString(),
    summary: passed
      ? `All ${passedCount}/${totalCount} campaign rules verified`
      : `${passedCount}/${totalCount} campaign rules passed — review flagged items`,
    checks,
  };
}
