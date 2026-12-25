import { describe, expect, expectTypeOf, it } from 'vitest';
import { LANGUAGES, LANG_META, type Lang } from '../src/i18n';
import {
  compareEnglish,
  compareEntryEnglish,
  compareText,
  compareTranslations,
  compareZh,
  createCompareTranslator,
  isCompareKey,
  type CompareDictionary,
  type CompareKey,
} from '../src/compare-copy';
import { DEFAULT_PLAN_VS_LOG_LABELS } from '../src/components/PlanVsLogPanel';

const KEYS = Object.keys(compareEnglish) as CompareKey[];
const EN_KEYS_SORTED = [...KEYS].sort();
const LANG_CODES = LANGUAGES.filter((lang): lang is Lang => lang !== 'system');
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

function placeholders(template: string): string[] {
  return (template.match(PLACEHOLDER_RE) ?? []).map((m) => m.slice(1, -1)).sort();
}

function placeholderSet(template: string): string[] {
  return [...new Set(placeholders(template))].sort();
}

function expectedInterpolation(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(PLACEHOLDER_RE, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
}

const SAMPLE_VARS: Record<string, string | number> = {
  radius: '0.5 s',
  t: '1.50 s',
  x: '1.23 m',
  y: '-0.45 m',
  h: '45.0°',
  n: 4,
  seconds: '2.10 s',
  commands: 'print hello, wait',
  types: 'parallel, race',
  offset: '+0.45 s',
};

describe('compare-copy 43-language full coverage', () => {
  it('types compareTranslations as a complete Record<Lang, CompareDictionary>', () => {
    expectTypeOf(compareTranslations).toEqualTypeOf<Record<Lang, CompareDictionary>>();
  });

  it('ships exactly the 43 UI language codes from LANGUAGES and LANG_META', () => {
    expect(LANG_CODES).toHaveLength(43);
    expect(Object.keys(LANG_META).sort()).toEqual([...LANG_CODES].sort());
    expect(Object.keys(compareTranslations).sort()).toEqual([...LANG_CODES].sort());
  });

  it('covers all 127 keys (entry keys + PlanVsLogLabelKey) in every language, non-blank and trimmed', () => {
    expect(KEYS.length).toBe(127);
    for (const k of Object.keys(DEFAULT_PLAN_VS_LOG_LABELS)) {
      expect(isCompareKey(k), `label key ${k}`).toBe(true);
    }
    for (const k of Object.keys(compareEntryEnglish)) {
      expect(isCompareKey(k), `entry key ${k}`).toBe(true);
    }

    for (const lang of LANG_CODES) {
      const dict = compareTranslations[lang];
      expect(Object.keys(dict).sort(), `${lang} key set`).toEqual(EN_KEYS_SORTED);
      for (const key of KEYS) {
        const value = dict[key];
        expect(typeof value, `${lang}.${key} type`).toBe('string');
        expect(value.trim().length, `${lang}.${key} non-blank`).toBeGreaterThan(0);
        expect(value, `${lang}.${key} untrimmed`).toBe(value.trim());
        expect(value.includes('  '), `${lang}.${key} has double space`).toBe(false);
        expect(value.includes('...'), `${lang}.${key} uses ASCII ellipsis instead of …`).toBe(false);
      }
    }
  });

  it('keeps every {placeholder} name byte-identical to en with no stray braces', () => {
    for (const lang of LANG_CODES) {
      const dict = compareTranslations[lang];
      for (const key of KEYS) {
        const value = dict[key];
        expect(placeholderSet(value), `${lang}.${key} placeholder set`).toEqual(placeholderSet(compareEnglish[key]));
        expect(placeholders(value), `${lang}.${key} placeholder multiplicity`).toEqual(placeholders(compareEnglish[key]));
        expect(value.split('{').length - 1, `${lang}.${key} open braces`).toBe(placeholders(value).length);
        expect(value.split('}').length - 1, `${lang}.${key} close braces`).toBe(placeholders(value).length);
      }
    }
  });

  it('localises rather than echoing English (only en/en-GB may share the whole master)', () => {
    for (const lang of LANG_CODES) {
      const dict = compareTranslations[lang];
      const sameAsEnglish = KEYS.filter((k) => dict[k] === compareEnglish[k]);
      if (lang === 'en') {
        expect(sameAsEnglish.length, lang).toBe(KEYS.length);
      } else if (lang === 'en-GB') {
        expect(sameAsEnglish.length, 'en-GB inherits almost all of en').toBeGreaterThan(KEYS.length - 5);
      } else {
        // Same whole-dictionary echo gate as engagement-copy.test.ts (< half of keys),
        // tightened further to < 1/4 and forbidding verbatim long English sentences.
        expect(sameAsEnglish.length, `${lang} echoes English`).toBeLessThan(KEYS.length / 2);
        expect(sameAsEnglish.length, `${lang} echoes too many English strings`).toBeLessThan(KEYS.length / 4);
        const longVerbatim = sameAsEnglish.filter((k) => compareEnglish[k].length >= 30);
        expect(longVerbatim, `${lang} leaves long English strings untranslated`).toEqual([]);
      }
    }
  });

  it('keeps en-GB on British -ise spelling', () => {
    expect(compareTranslations['en-GB']['caveat.auto-align-applied']).toContain('minimising');
    expect(compareTranslations['en-GB']['caveat.auto-align-applied']).not.toContain('minimizing');
  });

  it('uses the registered script per locale: sr Latin-only, ar Arabic, he Hebrew', () => {
    const sr = compareTranslations.sr;
    for (const [key, value] of Object.entries(sr)) {
      expect(/\p{Script=Cyrillic}/u.test(value), `sr.${key} has Cyrillic`).toBe(false);
    }
    expect(/\p{Script=Latin}/u.test(sr.headingMissingNote)).toBe(true);
    expect(/\p{Script=Arabic}/u.test(compareTranslations.ar.title)).toBe(true);
    expect(/\p{Script=Arabic}/u.test(compareTranslations.ar['entry.tabHint'])).toBe(true);
    expect(/\p{Script=Hebrew}/u.test(compareTranslations.he.title)).toBe(true);
    expect(/\p{Script=Hebrew}/u.test(compareTranslations.he['entry.tabHint'])).toBe(true);
    expect(/\p{Script=Han}/u.test(compareZh.title)).toBe(true);
  });

  it('keeps regional Chinese wording: zh-hk has no 機器人, zh-mo inherits zh-hk, zh-tw uses 機器人', () => {
    const hk = compareTranslations['zh-hk'];
    const tw = compareTranslations['zh-tw'];
    const mo = compareTranslations['zh-mo'];

    for (const [key, value] of Object.entries(hk)) {
      expect(value.includes('機器人'), `zh-hk.${key} contains Taiwan 機器人`).toBe(false);
      expect(value.includes('机器人'), `zh-hk.${key} contains Simplified 机器人`).toBe(false);
    }
    for (const [key, value] of Object.entries(tw)) {
      expect(value.includes('機械人'), `zh-tw.${key} contains HK 機械人`).toBe(false);
      expect(value.includes('机器人'), `zh-tw.${key} contains Simplified 机器人`).toBe(false);
    }

    expect(Object.values(hk).some((v) => v.includes('機械人'))).toBe(true);
    expect(Object.values(hk).some((v) => v.includes('工作階段'))).toBe(true);
    expect(Object.values(tw).some((v) => v.includes('機器人'))).toBe(true);
    expect(Object.values(tw).some((v) => v.includes('工作階段'))).toBe(true);

    expect(mo).toEqual(hk);
    const differing = KEYS.filter((k) => hk[k] !== tw[k]);
    expect(differing.length).toBeGreaterThanOrEqual(5);
    expect(hk.likelyTargetTitle).not.toBe(tw.likelyTargetTitle);
    expect(compareText('zh-hk', 'likelyTargetTitle')).toContain('機械人');
    expect(compareText('zh-tw', 'likelyTargetTitle')).toContain('機器人');
  });

  it('never fabricates a 0° heading or mistranslates unspecified timing source as default config', () => {
    for (const lang of LANG_CODES) {
      const dict = compareTranslations[lang];
      expect(dict.headingMissingNote.includes('0°'), `${lang}.headingMissingNote`).toBe(false);
      expect(dict['caveat.heading-missing'].includes('0°'), `${lang}.caveat.heading-missing`).toBe(false);
      expect(dict.offsetReset, `${lang}.offsetReset`).toBe('0');

      expect(dict.timingSourceUnspecified).not.toBe(dict.timingSourceDefault);
      expect(dict['caveat.timing-source-unspecified']).not.toBe(dict['caveat.timing-source-default-config']);
      const timingCaveats = [
        dict['caveat.timing-source-unspecified'],
        dict['caveat.timing-source-default-config'],
        dict['caveat.timing-source-partial-config'],
        dict['caveat.timing-source-logged'],
      ];
      expect(new Set(timingCaveats).size, `${lang} timing-source caveats distinct`).toBe(4);
    }
    expect(compareText('zh', 'headingMissingNote')).toBe(compareZh.headingMissingNote);
  });
});

describe('compareText and createCompareTranslator', () => {
  it('interpolates every key in every language exactly from its own dictionary template', () => {
    for (const lang of LANG_CODES) {
      const dict = compareTranslations[lang];
      for (const key of KEYS) {
        expect(compareText(lang, key), `${lang}.${key} no-vars`).toBe(dict[key]);
        expect(compareText(lang, key, SAMPLE_VARS), `${lang}.${key} full-vars`).toBe(
          expectedInterpolation(dict[key], SAMPLE_VARS),
        );

        const needed = placeholderSet(compareEnglish[key]);
        if (needed.length > 0) {
          const interpolated = compareText(lang, key, SAMPLE_VARS);
          for (const name of needed) {
            expect(interpolated, `${lang}.${key} substitutes ${name}`).not.toContain(`{${name}}`);
            expect(interpolated, `${lang}.${key} includes value of ${name}`).toContain(
              String(SAMPLE_VARS[name]),
            );
          }
        }
      }
    }
  });

  it('keeps missing variables literal and substitutes the ones provided', () => {
    expect(compareText('en', 'peakAt')).toBe('Peak @ {t}');
    expect(compareText('en', 'peakAt', { t: '1.50 s' })).toBe('Peak @ 1.50 s');
    expect(compareText('zh', 'peakAt', { t: '1.50 s' })).toBe('峰值 @ 1.50 s');
    expect(compareText('zh', 'title')).toBe('规划 vs 实跑日志');
    expect(compareText('en', 'title')).toBe('Plan vs. Log');
    expect(compareText('fr', 'endpointPlanPose', { t: '1.00 s' })).toContain('1.00 s');
    expect(compareText('fr', 'endpointPlanPose', { t: '1.00 s' })).toContain('{x}');

    for (const lang of LANG_CODES) {
      const out = compareText(lang, 'endpointPlanPose', { t: SAMPLE_VARS.t });
      expect(out).toContain('1.50 s');
      expect(out).toContain('{x}');
      expect(out).toContain('{y}');
      expect(out).toContain('{h}');
    }
  });

  it('exposes a PlanVsLogTranslator callback that translates known keys and declines unknown keys', () => {
    for (const lang of LANG_CODES) {
      const t = createCompareTranslator(lang);
      expect(t('title')).toBe(compareTranslations[lang].title);
      expect(t('caveat.likely-target-pose')).toBe(compareTranslations[lang]['caveat.likely-target-pose']);
      expect(t('peakAt', { t: '0.25 s' })).toBe(expectedInterpolation(compareTranslations[lang].peakAt, { t: '0.25 s' }));
      expect(t('not-a-compare-key')).toBeUndefined();
    }
    expect(isCompareKey('title')).toBe(true);
    expect(isCompareKey('not-a-compare-key')).toBe(false);
  });
});
