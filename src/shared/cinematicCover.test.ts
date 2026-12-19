import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildCinematicCoverDesignSpec,
  buildEpisodeBannerSpec,
  buildTextFreePhotorealisticScenePrompt,
  splitHeadlineForYellowWhiteHierarchy,
  trimHeadlineToWholeWords,
} from './cinematicCover.ts';

describe('cinematicCover', () => {
  it('trims headlines strictly on whole-word boundaries and strips dangling stop-words', () => {
    assert.equal(trimHeadlineToWholeWords('REMEMBER ME FROM THE STREAM', 22), 'REMEMBER ME');
    assert.equal(trimHeadlineToWholeWords('ONE PIECE IS IN THE BUILDING', 16), 'ONE PIECE');
    assert.equal(trimHeadlineToWholeWords('HE RISKED EVERYTHING 🔥😱 (25s)', 26), 'HE RISKED EVERYTHING');
  });

  it('replaces generic clickbait badges with crisp episodic banners and keeps custom story labels', () => {
    const ep1 = buildEpisodeBannerSpec({ rawBadge: 'WAIT FOR IT', episodeNumber: 1 });
    assert.equal(ep1.label, 'EPISODE 1');
    assert.match(ep1.bgColor, /^#[0-9A-F]{6}$/i);

    const story = buildEpisodeBannerSpec({
      rawBadge: 'MUST WATCH',
      episodeNumber: 3,
      category: 'storytelling',
    });
    assert.equal(story.label, 'STORY EP 3');

    const custom = buildEpisodeBannerSpec({ rawBadge: 'PART 2 FINALE', episodeNumber: 2 });
    assert.equal(custom.label, 'PART 2 FINALE');
  });

  it('splits movie-poster headlines into alternating yellow (#FFE600) and white (#FFFFFF) lines', () => {
    const lines = splitHeadlineForYellowWhiteHierarchy('HE LOST EVERYTHING IN ONE SECOND', '9:16');
    assert.ok(lines.length >= 2 && lines.length <= 3);
    assert.equal(lines[0].fillHex, '#FFE600');
    assert.equal(lines[1].fillHex, '#FFFFFF');
    if (lines[2]) {
      assert.equal(lines[2].fillHex, '#FFE600');
    }
  });

  it('builds hyper-realistic cinematic prompts with anti-cartoon & text-free discipline', () => {
    const prompt = buildTextFreePhotorealisticScenePrompt({
      sceneSummary: 'A shocked gamer reacts as the last-second goal wins the championship',
      aspectRatio: '9:16',
    });
    assert.match(prompt, /ARRI Alexa 65/i);
    assert.match(prompt, /NOT a cartoon/i);
    assert.match(prompt, /ZERO text/i);

    const spec = buildCinematicCoverDesignSpec({
      headline: 'THE CRAZIEST COMEBACK IN HISTORY',
      sceneSummary: 'Last second goal shocks the entire stadium',
      episodeNumber: 2,
      rawBadge: 'HOT TAKE',
      aspectRatio: '9:16',
    });
    assert.equal(spec.episodeBanner.label, 'EPISODE 2');
    assert.ok(spec.headlineLines.length >= 2);
    assert.match(spec.imageEditPrompt, /CRITICAL IDENTITY LOCK/i);
  });
});
