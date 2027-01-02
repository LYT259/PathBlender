/**
 * Release pipeline contract tests — pinned after the v0.1.6-beta.22
 * incident: the packaging script wrote the processed dmg to bundle/macos/
 * while release.yml collected Tauri's untouched pre-seal image from
 * bundle/dmg/, and the release went green because nothing opened the
 * uploaded file. These tests keep the artifact path contract and the
 * verification gates from silently drifting apart again (full behavioral
 * verification happens in CI: the script mounts and checks the finished
 * dmg before staging).
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const script = readFileSync(resolve(ROOT, 'scripts/package-desktop-artifacts.sh'), 'utf-8');
const workflow = readFileSync(resolve(ROOT, '.github/workflows/release.yml'), 'utf-8');

/**
 * Assertion-oriented YAML subset parser for GitHub workflow files (2026-11-01,
 * release-verify contract tests). The repo deliberately ships no YAML
 * dependency (toolchain freeze), so this parses the subset the workflows
 * actually use: nested mappings, sequences of inline mappings or scalars,
 * `|` block scalars, quoted plain scalars and full-line comments. Flow
 * collections, `>` blocks, anchors and tags throw — the parser doubles as a
 * style constraint on the files it covers.
 */
type WorkflowNode = string | { [key: string]: WorkflowNode } | WorkflowNode[];

function parseWorkflowYaml(text: string): { [key: string]: WorkflowNode } {
  const raw = text.split(/\r?\n/);
  let cursor = 0;
  const fail = (line: number, why: string): never => {
    throw new Error(`workflow YAML subset parser: line ${line}: ${why}`);
  };
  const indentOf = (s: string) => s.length - s.trimStart().length;
  const isBlank = (s: string) => s.trim() === '';
  const isComment = (s: string) => s.trimStart().startsWith('#');
  const KEY_VALUE = /^([^:#]+?):(?:\s+(.*))?$/;
  const peek = (): { index: number; indent: number; content: string } | null => {
    let i = cursor;
    while (i < raw.length && (isBlank(raw[i]) || isComment(raw[i]))) i++;
    return i >= raw.length ? null : { index: i, indent: indentOf(raw[i]), content: raw[i].trim() };
  };
  const unquote = (v: string) =>
    v.length > 1 && ((v[0] === "'" && v.endsWith("'")) || (v[0] === '"' && v.endsWith('"'))) ? v.slice(1, -1) : v;

  const readBlockScalar = (from: number, keyIndent: number, key: string): string => {
    let end = from;
    while (end < raw.length && (isBlank(raw[end]) || indentOf(raw[end]) > keyIndent)) end++;
    while (end > from && isBlank(raw[end - 1])) end--;
    if (end === from) fail(from + 1, `empty block scalar for key: ${key}`);
    const first = raw.slice(from, end).findIndex((l) => !isBlank(l));
    const base = indentOf(raw[from + first]);
    const text = raw.slice(from, end).map((l) => l.slice(base)).join('\n');
    cursor = end;
    return text;
  };

  const parseMapping = (indent: number): { [key: string]: WorkflowNode } => {
    const out: { [key: string]: WorkflowNode } = {};
    for (
      let next = peek();
      next && next.indent === indent && next.content !== '-' && !next.content.startsWith('- ');
      next = peek()
    ) {
      const match = KEY_VALUE.exec(next.content);
      if (!match) fail(next.index + 1, `cannot parse mapping entry: ${next.content}`);
      const [, key, value = ''] = match;
      if (key in out) fail(next.index + 1, `duplicate key: ${key}`);
      cursor = next.index + 1;
      if (value === '|') {
        out[key] = readBlockScalar(next.index + 1, indent, key);
      } else if (value === '') {
        const nested = peek();
        out[key] = nested && nested.indent > indent ? parseBlock(nested.indent) : '';
      } else if (value.startsWith('|') || value.startsWith('>') || value.startsWith('{') || value.startsWith('[')) {
        fail(next.index + 1, `unsupported YAML feature on the right of ${key}: ${value}`);
      } else {
        out[key] = unquote(value);
      }
    }
    return out;
  };

  const parseSequence = (indent: number): WorkflowNode[] => {
    const items: WorkflowNode[] = [];
    for (
      let next = peek();
      next && next.indent === indent && (next.content === '-' || next.content.startsWith('- '));
      next = peek()
    ) {
      const rest = next.content === '-' ? '' : next.content.slice(2);
      cursor = next.index;
      if (rest === '') {
        cursor = next.index + 1;
        const nested = peek();
        items.push(nested && nested.indent > indent ? parseBlock(nested.indent) : '');
      } else if (KEY_VALUE.test(rest)) {
        // "- key: value" begins an inline mapping whose first key sits at indent + 2.
        raw[next.index] = ' '.repeat(indent + 2) + rest;
        items.push(parseMapping(indent + 2));
      } else {
        cursor = next.index + 1;
        items.push(unquote(rest));
      }
    }
    return items;
  };

  const parseBlock = (indent: number): WorkflowNode => {
    const next = peek();
    if (!next) return '';
    return next.content === '-' || next.content.startsWith('- ') ? parseSequence(indent) : parseMapping(indent);
  };

  return parseMapping(0);
}

describe('dmg artifact path contract', () => {
  it('the packaging script writes the dmg into bundle/dmg — the path the workflow collects from', () => {
    expect(script).toContain('DMG_DIR="$(dirname "$(dirname "$APP")")/dmg"');
    expect(script).toContain('DMG="$DMG_DIR/PathBlender_${VERSION}_${DMG_ARCH}.dmg"');
  });

  it('the tauri-era dmg directory is wiped before repackaging (no stale pre-seal image survives)', () => {
    expect(script).toMatch(/rm -rf "\$DMG_DIR"/);
  });

  it('the workflow stages the dmg without a failure-swallowing `|| true`', () => {
    const line = workflow.split('\n').find((l) => l.includes('_universal.dmg" release/'));
    expect(line).toBeDefined();
    expect(line!).not.toContain('|| true');
  });
});

describe('third-party legal notices', () => {
  it('ships the project notices and FRC Designs MIT license as desktop resources', () => {
    const config = JSON.parse(readFileSync(resolve(ROOT, 'packages/desktop/src-tauri/tauri.conf.json'), 'utf8'));
    expect(config.bundle.resources).toMatchObject({
      '../../../LICENSE': 'LICENSE',
      '../../../NOTICE.md': 'NOTICE.md',
      '../../../licenses/FRCDesignApp-MIT.txt': 'licenses/FRCDesignApp-MIT.txt',
    });
  });

  it('ships the five BLE dependency licenses as desktop bundle resources', () => {
    const config = JSON.parse(readFileSync(resolve(ROOT, 'packages/desktop/src-tauri/tauri.conf.json'), 'utf8'));
    expect(config.bundle.resources).toMatchObject({
      '../../../licenses/ble-peripheral-rust-MIT.txt': 'licenses/ble-peripheral-rust-MIT.txt',
      '../../../licenses/btleplug-LICENSE.md': 'licenses/btleplug-LICENSE.md',
      '../../../licenses/x25519-dalek-LICENSE': 'licenses/x25519-dalek-LICENSE',
      '../../../licenses/chacha20poly1305-LICENSE': 'licenses/chacha20poly1305-LICENSE',
      '../../../licenses/hkdf-LICENSE': 'licenses/hkdf-LICENSE',
    });
  });

  it('copies the same legal files into the web distribution after Vite empties it', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'packages/web/package.json'), 'utf8'));
    const copyScript = readFileSync(resolve(ROOT, 'scripts/copy-legal-files.mjs'), 'utf8');
    expect(pkg.scripts.build).toContain('vite build && node ../../scripts/copy-legal-files.mjs');
    for (const file of ['LICENSE', 'NOTICE.md', 'licenses']) expect(copyScript).toContain(`'${file}'`);
  });

  it('keeps the upstream copyright and permission notice with the MK5i assets', () => {
    const notice = readFileSync(resolve(ROOT, 'NOTICE.md'), 'utf8');
    const license = readFileSync(resolve(ROOT, 'licenses/FRCDesignApp-MIT.txt'), 'utf8');
    expect(notice).toContain('version V235, with Kraken X60 motors');
    expect(notice).toContain('packages/web/public/models/mk5i-module.glb');
    expect(license).toContain('Copyright (c) 2026 FRCDesign.org');
    expect(license).toContain('Permission is hereby granted, free of charge');
  });

  it('separates the repository license from the Onshape educational-use evidence', () => {
    const notice = readFileSync(resolve(ROOT, 'NOTICE.md'), 'utf8');
    const cad = readFileSync(resolve(ROOT, 'scripts/cad/README.md'), 'utf8');
    expect(notice).not.toContain('MK5i swerve module** (MIT)');
    expect(notice).toContain('The FRCDesignApp GitHub repository is MIT-licensed.');
    expect(notice).toContain("this is the project's interpretation, not an itemized confirmation");
    expect(notice).toContain('the reply expressly leaves their licensing to them');
    expect(cad).toContain('screenshot displays 2026-10-09, timezone unverified');
    expect(cad).toContain('does not separately confirm public-repository distribution, GLB conversion,');
    expect(cad).not.toContain("which covers this free FRC strategy tool's use case");
  });

  it('records SDS permission only for its CAD-derived visualization assets', () => {
    const notice = readFileSync(resolve(ROOT, 'NOTICE.md'), 'utf8');
    expect(notice).toContain('SDS MK5i CAD-derived visualization assets are used and distributed with PathBlender with express permission from Swerve Drive Specialties.');
    expect(notice).toContain('does not relicense these assets under Apache-2.0, MIT, CC0, or any other standard open-source license');
    expect(notice).toContain('does not cover the Kraken X60 geometry or the maintainer-built frame assemblies');
  });

  it('registers the WebView2 Runtime redistribution in the notice', () => {
    const notice = readFileSync(resolve(ROOT, 'NOTICE.md'), 'utf8');
    expect(notice).toContain('**Microsoft Edge WebView2 Runtime** (Microsoft Software License Terms');
    expect(notice).toContain('https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution');
    expect(notice).toContain('Evergreen Standalone Installer');
    const releasing = readFileSync(resolve(ROOT, 'docs/releasing.md'), 'utf8');
    expect(releasing).toContain('WebView2');
  });
});

/**
 * Install-guidance helpers (#468). Three different sources are involved and
 * must not be confused: the two user guides are live documentation and are
 * checked below for what a reader can learn from them; the 2026-11-07 plan
 * under docs/superpowers/plans/ is an archived record whose wording is
 * history; the release assets are per-version files whose names, sizes and
 * availability change with every release, so no test pins them.
 *
 * The guides hard-wrap prose at ~72 columns and get reworded, so nothing here
 * matches a sentence. A prose block is one bullet or paragraph with its
 * continuation lines joined and its whitespace collapsed. `words` is the
 * block without code spans and installer file names, so "offline" inside
 * `_x64-offline-setup.exe` never passes for the word.
 */
type GuideLang = 'en' | 'zh';
type ProseBlock = { text: string; words: string; item: boolean };
type ProseSegment = string | { lines: string[] };

function splitProse(md: string): ProseSegment[] {
  const segments: ProseSegment[] = [];
  let lines: string[] = [];
  let fence = false;
  const flush = () => {
    if (lines.length) { segments.push({ lines }); lines = []; }
  };
  for (const line of md.replace(/\r\n/g, '\n').split('\n')) {
    if (/^```/.test(line)) { flush(); fence = !fence; segments.push(line); continue; }
    if (fence || /^\s*$/.test(line) || /^#{1,6}\s/.test(line) || /^\|/.test(line)) { flush(); segments.push(line); continue; }
    if (/^(?:[-*+]|\d+\.)\s/.test(line)) flush();
    lines.push(line);
  }
  flush();
  return segments;
}

const proseText = (lines: string[]): string => lines.join(' ').replace(/\s+/g, ' ').trim();
const proseBlock = (text: string): ProseBlock => ({
  text,
  words: text.replace(/`[^`]*`/g, ' ').replace(/\S*_x64-(?:offline-)?setup\.exe\S*/g, ' '),
  item: /^(?:[-*+]|\d+\.)\s/.test(text),
});
const guideBlocks = (md: string): ProseBlock[] =>
  splitProse(md).flatMap((seg) => (typeof seg === 'string' ? [] : [proseBlock(proseText(seg.lines))]));

/** Sentence ends: after 。！？ anywhere; after an ASCII ender only when no lowercase word follows (keeps v0.1.9, e.g.). */
const sentences = (text: string): string[] =>
  text.split(/(?<=[。！？])|(?<=[.!?])\s+(?![a-z0-9])/).map((s) => s.trim()).filter(Boolean);

/** Where a fact may live: a list item as a whole, or one sentence of a paragraph, or two adjacent ones. */
function factUnits(block: ProseBlock): ProseBlock[] {
  if (block.item) return [block];
  const parts = sentences(block.text);
  return [...parts, ...parts.slice(1).map((next, i) => `${parts[i]} ${next}`)].map(proseBlock);
}

/** The document with every prose block replaced by what `edit` returns (null deletes it); all other lines stay. */
function editProse(md: string, edit: (block: ProseBlock) => string | null): string {
  return splitProse(md)
    .map((seg) => {
      if (typeof seg === 'string') return seg;
      const next = edit(proseBlock(proseText(seg.lines)));
      return next === null ? '' : next;
    })
    .join('\n');
}

/** The same prose with other line breaks: unwrapped (null) or hard-wrapped at `width` columns. */
function rewrapProse(md: string, width: number | null): string {
  return splitProse(md)
    .map((seg) => {
      if (typeof seg === 'string') return seg;
      const [first, ...rest] = seg.lines;
      const lead = /^(?:[-*+]|\d+\.)\s/.exec(first)?.[0] ?? '';
      const words = `${first.slice(lead.length)} ${rest.join(' ')}`.replace(/\s+/g, ' ').trim().split(' ');
      const lines: string[] = [];
      let line = '';
      for (const word of words) {
        // Never start a line with "2026." — Markdown would read it as an ordered list.
        const keep = /^\d+[.)](?!\d)/.test(word);
        if (!line) line = lead + word;
        else if (width !== null && !keep && line.length + 1 + word.length > width) { lines.push(line); line = ' '.repeat(lead.length) + word; }
        else line += ` ${word}`;
      }
      if (line) lines.push(line);
      return lines.join('\n');
    })
    .join('\n');
}

/**
 * Concept vocabulary. A fact holds when ONE fact unit (see factUnits)
 * mentions all of its concepts; English concepts are whole words, Chinese
 * ones are substrings.
 */
const INSTALLER_WORDS = {
  en: {
    installer: /\binstallers?\b/i,
    section: /installers?/i,
    online: /\bonline\b/i,
    offline: /\boffline\b/i,
    need: /\b(?:needs?|requires?|must have|depends on|runs on)\b/i,
    win10Hedge: /\b(?:most|many|some|few|not all|may|might)\b/i,
    sameApp: /\bsame (?:app|application|program)\b/i,
    download: /\b(?:downloads?|fetch(?:es)?)\b/i,
    carries: /\b(?:carries|contains|includes?|bundles?|embeds?|brings|ships with|built in)\b/i,
    noNetwork: /\b(?:no internet|without an? internet|needs? no|offline|no network|without a network|not online)\b/i,
    larger: /\b(?:larger|bigger|heavier)\b/i,
    installed: /\b(?:already installed|is installed|installed|present|already have)\b/i,
    either: /\b(?:either|both)\b/i,
    missing: /\b(?:missing|lacks?|without|not installed|does ?n[o']t have)\b/i,
    exclusive: /\b(?:only|cannot|can't|stops?|aborts?|will not|won't|fails?)\b/i,
    release: /\breleases?\b/i,
    differ: /\b(?:differ|var(?:y|ies)|change)\b/i,
    fileName: /\bfile ?names?\b/i,
    size: /\bsizes?\b/i,
    whether: /\b(?:whether|if|availability|there|listed|offered|included)\b/i,
    assets: /\bassets?\b/i,
    only: /\b(?:only|just)\b/i,
    noOffline: /\b(?:no |without (?:an |the )?|lacks? (?:an |the )?)offline installer\b|\boffline installer (?:(?:is|has) )?(?:not|never)\b/i,
    machineOnline: /\bonline\b/i,
    machineOffline: /\boffline\b/i,
  },
  zh: {
    installer: /安装包|安装器/,
    section: /安装包/,
    online: /在线/,
    offline: /离线/,
    need: /需要|必须|依赖/,
    win10Hedge: /多数|大多数|绝大多数|少数|有些|部分|并非|可能/,
    sameApp: /同一个(?:应用|程序|软件)/,
    download: /下载/,
    carries: /自带|内嵌|内置|包含|带有|随包/,
    noNetwork: /不需要联网|无需联网|不用联网|不需联网|不联网|离线|断网|没网|无网|没有网络/,
    larger: /大得多|更大|体积大|大很多/,
    installed: /已装|已经装|已有|装好|已经安装/,
    either: /两个都能用|都可以|都能用|两者皆可|都行/,
    missing: /没有|缺少|未装|没装|尚未安装/,
    exclusive: /只能|仅能|无法|不能|中止|失败|会停|不可/,
    release: /版本|Releases|发布页/,
    differ: /不同|不一样|并不相同|各异|有差别|有变化/,
    fileName: /文件名/,
    size: /大小|体积/,
    whether: /有没有|是否|有无/,
    assets: /Assets|资产/,
    only: /仅|只有|只提供|只在/,
    noOffline: /没有离线安装包|无离线安装包|不提供离线安装包|缺少离线安装包|没有离线包/,
    machineOnline: /(?<!不)能联网|可以联网|有网/,
    machineOffline: /不能联网|无法联网|不联网|断网|离线|没网|无网/,
  },
} satisfies Record<GuideLang, Record<string, RegExp>>;
type InstallerWords = (typeof INSTALLER_WORDS)[GuideLang];

type InstallerFact = { fact: string; names?: RegExp; says: RegExp[] };

/** What the Windows installer guidance has to let a reader decide; `names` is matched on the unit, `says` on its words. */
const installerFacts = (L: InstallerWords): InstallerFact[] => [
  { fact: 'the Windows build needs the WebView2 Runtime', says: [/Windows/, /WebView2/, L.need] },
  { fact: 'WebView2 comes with Windows 11', says: [/Windows 11/, /WebView2/] },
  { fact: 'some Windows 10 machines have no WebView2', says: [/Windows 10/, /WebView2/, L.win10Hedge] },
  { fact: 'the online installer file is named and called the online installer', names: /_x64-setup\.exe/, says: [L.online] },
  { fact: 'the offline installer file is named and called the offline installer', names: /_x64-offline-setup\.exe/, says: [L.offline] },
  { fact: 'both installers install the same app', says: [L.sameApp] },
  { fact: 'the online installer downloads WebView2 from Microsoft, so the machine must be online', says: [L.online, L.download, /Microsoft/, /WebView2/] },
  { fact: 'the offline installer carries WebView2, needs no network and is larger', says: [L.offline, L.carries, L.noNetwork, L.larger, /WebView2/] },
  { fact: 'WebView2 already installed: either installer works', says: [L.installed, L.either, /WebView2/] },
  { fact: 'WebView2 missing on an online machine: either installer works, the online one downloads WebView2', says: [L.missing, L.machineOnline, L.either, L.download, /WebView2/] },
  { fact: 'WebView2 missing on an offline machine: the offline installer only — the online one stops', says: [L.missing, L.machineOffline, L.exclusive, L.download, /WebView2/] },
  { fact: 'file names, sizes and availability differ from release to release', says: [L.release, L.differ, L.fileName, L.size] },
  { fact: 'the chosen release’s Assets list gives the exact file name, the size and whether the offline installer is there', says: [L.assets, L.release, L.fileName, L.size, L.offline, L.whether] },
  { fact: 'the offline installer ships in Beta releases only', says: [L.offline, /Beta/, L.only] },
  { fact: 'no offline installer in the chosen release and no WebView2: run the online installer while online', says: [L.noOffline, /WebView2/, L.online] },
];

const holds = (fact: InstallerFact, unit: ProseBlock): boolean =>
  (fact.names?.test(unit.text) ?? true) && fact.says.every((re) => re.test(unit.words));
const statesIn = (fact: InstallerFact, block: ProseBlock): boolean => factUnits(block).some((u) => holds(fact, u));

/** What a reader cannot learn about the Windows installers from this guide; empty when the guidance is complete. */
function missingInstallerFacts(lang: GuideLang, md: string): string[] {
  const L = INSTALLER_WORDS[lang];
  const blocks = guideBlocks(md);
  const missing = installerFacts(L).filter((f) => !blocks.some((b) => statesIn(f, b))).map((f) => f.fact);
  // The download paragraph sends readers to a section by name; that section has to exist.
  const titles = [...md.replace(/\r\n/g, '\n').matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*$/gm)]
    .map((m) => m[1].replace(/\s+/g, ' '))
    .filter((t) => /Windows/.test(t) && L.section.test(t));
  if (!titles.some((t) => blocks.some((b) => b.words.includes(t)))) {
    missing.push('the download paragraph points at a Windows installers section that exists');
  }
  return missing;
}

/** Size figures (≈130 MB, 285MB, 约 300 兆) in any block about the installers or WebView2. */
function installerSizeFigures(lang: GuideLang, md: string): string[] {
  const L = INSTALLER_WORDS[lang];
  return guideBlocks(md)
    .filter((b) => L.installer.test(b.words) || /WebView2/.test(b.words) || /setup\.exe/.test(b.text))
    .flatMap((b) => b.text.match(/(?:≈|~|约)?\s*\d+(?:[.,]\d+)?\s*(?:MB|GB|MiB|GiB|兆)/g)?.map((s) => s.trim()) ?? []);
}

describe('install guidance (offline installer + OS security prompts)', () => {
  const readGuide = (lang: GuideLang) => readFileSync(resolve(ROOT, `docs/user-guide.${lang}.md`), 'utf8');

  it('both user guides explain the offline installer and both OS prompts', () => {
    const en = readFileSync(resolve(ROOT, 'docs/user-guide.en.md'), 'utf8');
    const zh = readFileSync(resolve(ROOT, 'docs/user-guide.zh.md'), 'utf8');
    for (const s of ['_x64-offline-setup.exe', 'Open Anyway', 'More info', 'Run anyway']) expect(en).toContain(s);
    for (const s of ['_x64-offline-setup.exe', '仍要打开', '更多信息', '仍要运行']) expect(zh).toContain(s);
  });
  it('every README download section mentions the offline Windows installer', () => {
    for (const file of ['README.md', 'README.zh-CN.md', 'README.zh-Hant.md', 'README.es.md', 'README.fr.md', 'README.tr.md', 'README.pt-BR.md', 'README.he.md']) {
      expect(readFileSync(resolve(ROOT, file), 'utf8'), file).toContain('_x64-offline-setup.exe');
    }
  });
  for (const lang of ['en', 'zh'] as const) {
    it(`${lang} user guide: a reader can tell the two Windows installers apart, knows the WebView2 prerequisite, and can read the chosen release’s assets`, () => {
      expect(missingInstallerFacts(lang, readGuide(lang)), `${lang} user guide`).toEqual([]);
    });
  }
  it('neither user guide states a size figure for the Windows installers — sizes come from the release’s asset list, never a fixed delta (#468)', () => {
    // v0.1.10-beta.29 measured 299,090,350 bytes between the two installers
    // where the guides said "≈130 MB" (#466): every number here goes stale
    // with the next WebView2 runtime, so "much larger" is as specific as the
    // guides may get. Relative wording and the Bluetooth 2 MB file limit
    // (not about installers) are not size figures.
    for (const lang of ['en', 'zh'] as const) {
      expect(installerSizeFigures(lang, readGuide(lang)), `${lang} user guide`).toEqual([]);
    }
  });
  it('the archived offline-distribution plan keeps its WebView2 estimate as an estimate, not a payload size', () => {
    // History, not guidance: the plan's "~127 MB" is the 2026-11-07 estimate as written.
    const plan = readFileSync(resolve(ROOT, 'docs/superpowers/plans/2026-11-07-offline-install-distribution.md'), 'utf8');
    expect(plan).not.toContain('(larger, ≈130 MB;');
    // Review Focus 2 must not guess the offline exe's total either: ~127 MB
    // is the WebView2 increment over the online exe, never the payload size.
    expect(plan).toContain('~127 MB larger than the online exe');
    expect(plan).not.toContain('would ship a ~127 MB update');
  });

  describe('the installer-guidance checks can fail (mutation controls on in-memory copies)', () => {
    it('writing a size delta back is caught: the old ≈130 MB, the measured 285 MB, ~300 MB or a bare 345 MB', () => {
      const deltas = {
        en: ['It adds ≈130 MB over the online installer.', 'It adds ≈285 MB over the online installer.', 'It is ~300 MB larger than the online installer.', 'It is 345 MB.'],
        zh: ['比在线版约多 130 MB。', '比在线版约多 285 MB。', '约 300 MB。', '345MB。'],
      };
      for (const lang of ['en', 'zh'] as const) {
        for (const delta of deltas[lang]) {
          const mutated = editProse(readGuide(lang), (b) => (/_x64-offline-setup\.exe/.test(b.text) ? `${b.text} ${delta}` : b.text));
          expect(installerSizeFigures(lang, mutated), `${lang} guide + "${delta}"`).not.toEqual([]);
        }
      }
    });
    it('deleting the offline installer bullet, the offline-machine case, the release-page paragraph or the whole guidance is caught', () => {
      for (const lang of ['en', 'zh'] as const) {
        const guide = readGuide(lang);
        const L = INSTALLER_WORDS[lang];
        const fact = (needle: string): InstallerFact => {
          const found = installerFacts(L).find((f) => f.fact.includes(needle));
          if (!found) throw new Error(`no installer fact matching "${needle}"`);
          return found;
        };
        const OFFLINE_FILE = fact('offline installer file is named');
        const OFFLINE_BEHAVIOUR = fact('offline installer carries WebView2');
        const OFFLINE_MACHINE = fact('WebView2 missing on an offline machine');
        const ASSETS = fact('Assets list gives the exact file name');
        const afterDropping = (pick: (b: ProseBlock) => boolean) =>
          missingInstallerFacts(lang, editProse(guide, (b) => (pick(b) ? null : b.text)));
        expect(afterDropping((b) => statesIn(OFFLINE_FILE, b)), `${lang}: offline installer bullet deleted`)
          .toEqual(expect.arrayContaining([OFFLINE_FILE.fact, OFFLINE_BEHAVIOUR.fact]));
        expect(afterDropping((b) => b.item && statesIn(OFFLINE_MACHINE, b)), `${lang}: offline-machine case deleted`)
          .toContain(OFFLINE_MACHINE.fact);
        expect(afterDropping((b) => statesIn(ASSETS, b)), `${lang}: release-page paragraph deleted`)
          .toEqual(expect.arrayContaining([ASSETS.fact, fact('differ from release to release').fact, fact('Beta releases only').fact]));
        const gutted = afterDropping((b) => /WebView2/.test(b.words) || /setup\.exe/.test(b.text));
        expect(gutted.length, `${lang}: whole guidance deleted`).toBeGreaterThan(installerFacts(L).length);
        expect(gutted).toContain(ASSETS.fact);
      }
    });
    it('the checks are local: deleting only the Assets sentence loses exactly the Assets fact', () => {
      for (const lang of ['en', 'zh'] as const) {
        const L = INSTALLER_WORDS[lang];
        const assets = installerFacts(L).find((f) => f.fact.startsWith('the chosen release'));
        if (!assets) throw new Error('no Assets fact');
        const withoutAssetsSentence = editProse(readGuide(lang), (b) => {
          const left = sentences(b.text).filter((s) => !holds(assets, proseBlock(s)));
          return left.length === sentences(b.text).length ? b.text : left.join(' ');
        });
        expect(missingInstallerFacts(lang, withoutAssetsSentence), `${lang}: Assets sentence deleted`).toEqual([assets.fact]);
      }
    });
    it('other line breaks change nothing: unwrapped, 40 or 200 columns, CRLF', () => {
      for (const lang of ['en', 'zh'] as const) {
        const guide = readGuide(lang);
        const variants: Array<[string, string]> = [
          ['unwrapped', rewrapProse(guide, null)],
          ['40 columns', rewrapProse(guide, 40)],
          ['200 columns', rewrapProse(guide, 200)],
          ['CRLF', guide.replace(/\n/g, '\r\n')],
          ['40 columns + CRLF', rewrapProse(guide, 40).replace(/\n/g, '\r\n')],
        ];
        for (const [name, variant] of variants) {
          expect(variant, `${lang}: ${name} really changes the line breaks`).not.toBe(guide);
          expect(missingInstallerFacts(lang, variant), `${lang}: ${name}`).toEqual([]);
          expect(installerSizeFigures(lang, variant), `${lang}: ${name}`).toEqual([]);
        }
      }
    });
    it('the facts read the words, not just the file names: neither guide satisfies the other language’s checks', () => {
      expect(missingInstallerFacts('en', readGuide('zh'))).not.toEqual([]);
      expect(missingInstallerFacts('zh', readGuide('en'))).not.toEqual([]);
    });
  });
});

describe('public plan documents privacy hygiene', () => {
  it('tracked plan docs carry no personal absolute paths', () => {
    const dir = resolve(ROOT, 'docs/superpowers/plans');
    const plans = readdirSync(dir);
    expect(plans.length).toBeGreaterThan(0);
    for (const name of plans) {
      const text = readFileSync(resolve(dir, name), 'utf8');
      expect(text, name).not.toMatch(/\/Users\/[^\s`"')]+/);
      expect(text, name).not.toMatch(/\/home\/[^\s`"')]+/);
    }
  });
});

describe('not-verified environment registry', () => {
  it('releasing.md pins the remaining unverified items with explicit markers', () => {
    const releasing = readFileSync(resolve(ROOT, 'docs/releasing.md'), 'utf8');
    for (const s of [
      '未验环境清单',
      '无浏览器裸机冒烟',
      'NOT performed — no clean Windows 10 (without WebView2), macOS or Linux machine is available',
      'SmartScreen / Gatekeeper prompt screenshots: NOT captured',
    ]) expect(releasing).toContain(s);
    // The Homebrew tap went live 2026-11-09 (LYT259/homebrew-tap@e1455129)
    // and passed brew style / audit --online / livecheck plus a real isolated
    // install; the registry must no longer list it as unverified.
    expect(releasing).not.toContain('not yet created');
    expect(releasing).not.toContain('尚未对实际 tap 运行过');
    expect(releasing).not.toContain('当前无本地 tap');
    expect(releasing).not.toContain('以下三项');
  });
});

describe('homebrew tap distribution', () => {
  it('releasing.md records the published tap and its 2026-11-09 verification', () => {
    const releasing = readFileSync(resolve(ROOT, 'docs/releasing.md'), 'utf8');
    for (const s of [
      'LYT259/homebrew-tap',
      'e1455129',
      'brew style',
      'brew audit --cask --online',
      'brew livecheck',
      '2026-11-09',
      'brew trust LYT259/tap',
    ]) expect(releasing).toContain(s);
  });
  it('both user guides give the Homebrew 7 install steps with Releases as the direct download', () => {
    for (const file of ['docs/user-guide.en.md', 'docs/user-guide.zh.md']) {
      const md = readFileSync(resolve(ROOT, file), 'utf8');
      for (const s of [
        'brew tap LYT259/tap',
        'brew trust LYT259/tap',
        'brew install --cask LYT259/tap/pathblender',
        'https://github.com/LYT259/pathblender/releases',
      ]) expect(md, file).toContain(s);
    }
  });
});

describe('shipped-artifact verification gates', () => {
  it('builds and verifies Universal Mac binaries before collecting the version-matched image', () => {
    expect(workflow).toContain('npx tauri build --target universal-apple-darwin --bundles app');
    expect(workflow).toContain('target/universal-apple-darwin/release/bundle');
    expect(script).toContain('verify_arch arm64');
    expect(script).toContain('verify_arch x86_64');
    expect(script).toContain('lipo "$app/Contents/MacOS/$executable" -verify_arch "$1"');
    expect(script).toContain('verify_architectures "$MNT/PathBlender.app"');
  });

  it('keeps public deployment dormant while private and builds the viewer on beta pushes', () => {
    // Windows checkouts carry CRLF; assert against LF-normalized content.
    const deploy = readFileSync(resolve(ROOT, '.github/workflows/deploy.yml'), 'utf8').replace(/\r\n/g, '\n');
    expect(deploy).toContain('if: github.event.repository.private == false');
    expect(deploy).toContain('branches: [beta]');
    expect(deploy).toContain("VITE_VIEWER_ONLY: '1'");
    expect(workflow).toContain('if: github.event.repository.private == false');
    expect(workflow).toContain('needs: [checks, build-macos, build-windows, build-linux]');
    expect(workflow).toContain('node scripts/prepare-release-artifacts.mjs');
  });
  // Behavioral double for the Pages deploy retry (review 2026-11-09 MAJOR-1):
  // the old shape (no continue-on-error + failure()) could never recover,
  // because a failed step sinks the job before the retry runs and a later
  // success cannot clear it. This test parses the deploy job's steps from
  // deploy.yml and EXECUTES them under a controlled model of GitHub's
  // documented semantics instead of asserting source strings.
  //
  // Simulation scope (deliberately narrow, no real deployment involved):
  // - uses-steps take their outcome from the scenario table below;
  // - plain run-steps (the sleep) succeed when executed;
  // - the closing gate step (a run: step containing `exit 1`) fails the job
  //   when its condition evaluates true;
  // - continue-on-error: a failed step records its outcome but does not
  //   fail the job (docs.github.com actions contexts);
  // - a skipped step has outcome 'skipped' and never runs;
  // - the job fails iff any executed step failed without continue-on-error.
  const deployWorkflow = readFileSync(resolve(ROOT, '.github/workflows/deploy.yml'), 'utf8').replace(/\r\n/g, '\n');
  const deployJob = deployWorkflow.slice(deployWorkflow.indexOf('  deploy:\n'), deployWorkflow.indexOf('  deploy-cloudflare:'));
  const steps: Array<{ name: string; id?: string; if?: string; continueOnError: boolean; kind: 'uses' | 'run' | 'gate' }> = [];
  for (const m of deployJob.matchAll(/      - name: ([^\n]+)\n((?:        .+\n)+?)(?=      - |    outputs:|$)/g)) {
    const body = m[2];
    const id = /        id: (\S+)/.exec(body)?.[1];
    const cond = /        if: ([^\n]+)/.exec(body)?.[1].trim();
    const continueOnError = /        continue-on-error: true/.test(body);
    const kind = body.includes('exit 1') ? 'gate' : body.includes('uses:') ? 'uses' : 'run';
    steps.push({ name: m[1], id, if: cond, continueOnError, kind });
  }
  // Minimal evaluator for the expression grammar this job uses:
  // steps.<id>.outcome [!=|==] 'success' (&& same)*
  const evalCond = (cond: string | undefined, outcomes: Record<string, string>): boolean => {
    if (!cond) return true;
    return cond.split('&&').every((clause) => {
      const m = /steps\.(\w+)\.outcome\s*([!=]=)\s*'success'/.exec(clause.trim());
      if (!m) throw new Error(`unmodeled condition grammar: ${clause.trim()}`);
      const actual = outcomes[m[1]!] ?? 'skipped';
      return m[2] === '!=' ? actual !== 'success' : actual === 'success';
    });
  };
  const runJob = (attempt1: string, retryWhenRun: string): 'success' | 'failure' => {
    const outcomes: Record<string, string> = {};
    let jobFailed = false;
    for (const step of steps) {
      if (!evalCond(step.if, outcomes)) {
        if (step.id) outcomes[step.id] = 'skipped';
        continue;
      }
      let failed = false;
      if (step.kind === 'uses') {
        const outcome = step.id === 'deploy1' ? attempt1 : step.id === 'deploy2' ? retryWhenRun : 'success';
        if (step.id) outcomes[step.id] = outcome;
        failed = outcome !== 'success';
      } else if (step.kind === 'gate') {
        failed = true;
      }
      if (failed && !step.continueOnError) jobFailed = true;
    }
    return jobFailed ? 'failure' : 'success';
  };
  it('retry state machine: first-attempt success needs no retry', () => {
    expect(steps.find((s) => s.id === 'deploy1')?.continueOnError).toBe(true);
    expect(steps.find((s) => s.id === 'deploy2')?.continueOnError).toBeFalsy();
    expect(runJob('success', 'skipped')).toBe('success');
  });
  it('retry state machine: platform timeout then successful retry recovers the job', () => {
    expect(runJob('failure', 'success')).toBe('success');
  });
  it('retry state machine: both attempts failing sinks the job for verify', () => {
    expect(runJob('failure', 'failure')).toBe('failure');
  });
  it('retry state machine: the old shape (no continue-on-error, failure()-keyed) cannot recover', () => {
    // Counterfactual guard: apply the OLD step shape to the same model and
    // show the recovery scenario stays failed — proving this test detects
    // the regression it was written for, not just the happy path.
    const oldShape = steps.map((s) => ({
      ...s,
      continueOnError: false,
      if: s.if?.includes('steps.deploy1.outcome') ? 'failure()' : s.if,
    }));
    const runOld = (attempt1: string, retryWhenRun: string): string => {
      const outcomes: Record<string, string> = {};
      let jobFailed = false;
      for (const step of oldShape) {
        const cond = step.if === 'failure()' ? jobFailed : (() => { try { return evalCond(step.if, outcomes); } catch { return true; } })();
        if (!cond) { if (step.id) outcomes[step.id] = 'skipped'; continue; }
        let failed = false;
        if (step.kind === 'uses') {
          const outcome = step.id === 'deploy1' ? attempt1 : step.id === 'deploy2' ? retryWhenRun : 'success';
          if (step.id) outcomes[step.id] = outcome;
          failed = outcome !== 'success';
        } else if (step.kind === 'gate') failed = true;
        if (failed && !step.continueOnError) jobFailed = true;
      }
      return jobFailed ? 'failure' : 'success';
    };
    expect(runOld('failure', 'success')).toBe('failure');
  });

  it('mirrors the same viewer build to Cloudflare Pages and verifies both sites', () => {
    const deploy = readFileSync(resolve(ROOT, '.github/workflows/deploy.yml'), 'utf8').replace(/\r\n/g, '\n');
    expect(deploy).toContain('name: viewer-dist');
    expect(deploy).toContain('path: packages/web/dist');
    expect(deploy).toContain('actions/download-artifact@v4');
    expect(deploy).toContain('wrangler@4.147.0 pages deploy viewer-dist');
    expect(deploy).toContain('CLOUDFLARE_ACCOUNT_ID: 4e0ccd3aa96796ce80153e6741f1bb8b');
    expect(deploy).toContain('--project-name=pathblender-web');
    expect(deploy).toContain('--branch=stable');
    expect(deploy).toContain('secrets.CLOUDFLARE_API_TOKEN');
    expect(deploy).toContain("if: env.CF_TOKEN_SET == 'true'");
    expect(deploy).not.toMatch(/if:[^\n]*secrets\./);
    expect(deploy).not.toContain('\\\"');
    expect(deploy).toContain('https://lyt259.github.io/PathBlender/sw.js');
    expect(deploy).toContain('https://pathblender-web.pages.dev/sw.js');
    // Verification binds to THIS build's full cache identifier (version +
    // build timestamp) and refuses to go green when any deployment failed
    // (acceptance 2026-11-06: a version-only compare passed while Pages was
    // down and the mirror had the new build).
    expect(deploy).toContain('outputs:\n      cache_name: ${{ steps.cache.outputs.name }}');
    expect(deploy).toContain('needs: [build, deploy, deploy-cloudflare]');
    expect(deploy).toContain('Require every deployment to have succeeded');
    expect(deploy).toContain('"$cache" = "$expected"');
    expect(deploy).not.toContain('"$version" = "$expected"');
  });
  it('installs locked Node dependencies before composing release notes in the publish job', () => {
    const publish = workflow.slice(workflow.indexOf('  publish:'));
    const setupNode = publish.indexOf('actions/setup-node@v4');
    const install = publish.indexOf('run: npm ci');
    const compose = publish.indexOf('name: Compose user-facing release notes');
    expect(setupNode).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(setupNode);
    expect(compose).toBeGreaterThan(install);
  });

  it('the finished dmg is mounted and its content seal-checked before staging', () => {
    expect(script).toContain('hdiutil attach');
    expect(script).toMatch(/codesign --verify --deep --strict "\$MNT\/PathBlender\.app"/);
  });

  it('the mounted dmg must carry the day+night icon catalog', () => {
    expect(script).toContain('Assets.car');
  });

  it('the app and mounted dmg must carry the legal notices', () => {
    expect(script).toContain('verify_legal_notices "$APP"');
    expect(script).toContain('verify_legal_notices "$MNT/PathBlender.app"');
    for (const f of [
      'licenses/FRCDesignApp-MIT.txt',
      'licenses/ble-peripheral-rust-MIT.txt',
      'licenses/btleplug-LICENSE.md',
      'licenses/x25519-dalek-LICENSE',
      'licenses/chacha20poly1305-LICENSE',
      'licenses/hkdf-LICENSE',
    ]) expect(script, `packaging script must check ${f}`).toContain(f);
  });

  it('the updater archive is regenerated from the sealed bundle (never tauri’s pre-seal wrap)', () => {
    expect(script).toContain('rm -f "$UPDATER" "$UPDATER.sig"');
  });
});

describe('Windows smoke installation contract', () => {
  it('removes registry path quotes before joining the installed executable path', () => {
    const smoke = readFileSync(resolve(ROOT, '.github/workflows/windows-smoke.yml'), 'utf8');
    const normalize = smoke.indexOf(String.raw`$installDir = $installDir.Trim(`);
    const join = smoke.indexOf('Join-Path $installDir "pathblender-desktop.exe"');
    expect(normalize).toBeGreaterThan(-1);
    expect(join).toBeGreaterThan(normalize);
    expect(smoke).toContain('Get-Process -Name "pathblender-desktop"');
    expect(smoke).toContain('pathblender-desktop.exe not found at $exe');
  });
});

describe('FIRST copyright disclaimers', () => {
  it('carries both required English disclaimers in the packaged notice and every README', () => {
    const trademark = 'FIRST®, FIRST® Robotics Competition, and FIRST® Tech Challenge, are registered trademarks of FIRST® (www.firstinspires.org) which is not overseeing, involved with, or responsible for this activity, product, or service.';
    const copyright = '©2025 For Inspiration and Recognition of Science and Technology (FIRST). Used by special permission. All rights reserved. FIRST is not overseeing, involved with, or responsible for this activity, product, or service.';
    for (const file of ['NOTICE.md', 'README.md', 'README.zh-CN.md', 'README.zh-Hant.md', 'README.es.md', 'README.fr.md', 'README.he.md', 'README.pt-BR.md', 'README.tr.md']) {
      const text = readFileSync(resolve(ROOT, file), 'utf8');
      expect(text, `${file}: trademark disclaimer`).toContain(trademark);
      expect(text, `${file}: copyright disclaimer`).toContain(copyright);
    }
  });
});

describe('published-release verification workflow (release-verify.yml)', () => {
  const verifyText = readFileSync(resolve(ROOT, '.github/workflows/release-verify.yml'), 'utf-8');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const verify = parseWorkflowYaml(verifyText) as any;
  const jobs = verify.jobs as Record<string, any>;
  const windows = jobs['windows-installer'];
  const macos = jobs['macos-intel-dmg'];
  const linux = jobs['linux-packages'];
  const runText = (job: any) => job.steps.map((step: any) => step.run ?? '').join('\n');

  it('dispatches manually with the stable tag as default and read-only permissions', () => {
    expect(verify.on.workflow_dispatch.inputs.tag).toMatchObject({ default: 'v0.1.9', required: 'true' });
    expect(verify.permissions).toEqual({ contents: 'read' });
  });

  it('runs on the official Intel macOS and ubuntu runners, public-repo guarded like deploy.yml', () => {
    expect(windows['runs-on']).toBe('windows-latest');
    expect(macos['runs-on']).toBe('macos-15-intel');
    expect(linux['runs-on']).toBe('ubuntu-24.04');
    for (const job of [windows, macos, linux]) {
      expect(job.if).toBe('github.event.repository.private == false');
    }
    expect(windows['timeout-minutes']).toBe('30');
    expect(macos['timeout-minutes']).toBe('25');
    expect(linux['timeout-minutes']).toBe('40');
  });

  it('verifies published assets only — no checkout, no rebuild, no secrets', () => {
    for (const job of [windows, macos, linux]) {
      expect(job.steps.some((step: any) => step.uses === 'actions/checkout@v4')).toBe(false);
    }
    // The built-in read-only github.token IS allowed (metadata lookups only);
    // repo secrets and token-bearing downloads stay banned. 'Authorization'
    // is deliberately absent here — its only legal use is the metadata
    // Bearer header, asserted separately below.
    for (const banned of ['npx tauri build', 'npm ci', 'cargo ', 'tauri signer generate', 'secrets.', 'GITHUB_TOKEN', 'GH_TOKEN']) {
      expect(verifyText, `must not contain ${banned}`).not.toContain(banned);
    }
  });

  it('downloads anonymously and pins every asset against the server-side sha256 digest', () => {
    // Metadata lookups go through the built-in read-only github.token — the
    // anonymous API hit shared-runner-IP 403 rate limits in the Windows job.
    // The ASSET download itself stays strictly anonymous (browser URL, no
    // Authorization header), which is what a real user's download proves.
    expect((verifyText.match(/GH_METADATA_TOKEN: \$\{\{ github\.token \}\}/g) ?? []).length).toBe(3);
    expect((verifyText.match(/-H "Authorization: Bearer \$GH_METADATA_TOKEN" "https:\/\/api\.github\.com\/repos\/\$GITHUB_REPOSITORY\/releases\/tags\//g) ?? []).length).toBe(3);
    const downloadLine = verifyText.split('\n').find((l) => l.includes('curl -fL --retry 3'));
    expect(downloadLine).toBeDefined();
    expect(downloadLine).not.toContain('Authorization');
    for (const job of [windows, macos, linux]) {
      const run = runText(job);
      expect(run).toContain('^v[0-9]+\\.[0-9]+\\.[0-9]+');
      expect(run).toContain('browser_download_url');
      expect(run).toContain('/^sha256:[0-9a-f]{64}$/');
      expect(run).toContain('sha256 mismatch');
      expect(run).toContain('size mismatch');
      expect(run).toContain('curl -fL --retry 3 -o "dl/$WANT" "$URL"');
    }
    expect(runText(windows)).toContain('sha256sum "dl/$WANT"');
    expect(runText(linux)).toContain('sha256sum "dl/$WANT"');
    expect(runText(macos)).toContain('shasum -a 256 "dl/$WANT"');
    expect(runText(macos)).toContain('hdiutil verify');
    expect(runText(linux)).toContain('fetch_asset "_amd64.deb"');
    expect(runText(linux)).toContain('fetch_asset "_amd64.AppImage"');
    expect(runText(linux)).toContain('fetch_asset ".x86_64.rpm"');
  });

  it('macOS: proves a native Intel runner, then a Universal, sealed, legal DMG that really launches', () => {
    const run = runText(macos);
    expect(run).toContain('uname -m');
    expect(run).toContain('"x86_64"');
    expect(run).toContain('sysctl.proc_translated');
    expect(run).toContain('-verify_arch x86_64');
    expect(run).toContain('-verify_arch arm64');
    expect(run).toContain('codesign --verify --deep --strict');
    expect(run).toContain('CFBundleShortVersionString');
    expect(run).toContain('hdiutil attach -readonly -mountpoint');
    expect(run).toContain('NOTICE.md');
    for (const f of [
      'licenses/FRCDesignApp-MIT.txt',
      'licenses/ble-peripheral-rust-MIT.txt',
      'licenses/btleplug-LICENSE.md',
      'licenses/x25519-dalek-LICENSE',
      'licenses/chacha20poly1305-LICENSE',
      'licenses/hkdf-LICENSE',
    ]) expect(run, `release-verify mac mount check must cover ${f}`).toContain(f);
    expect(run).toContain('Assets.car');
    expect(run).toContain('open "$APP"');
    expect(run).toContain('pgrep -f "$MNT/PathBlender.app/Contents/MacOS/$EXE"');
    expect(run).toContain('screencapture -x "$PWD/mac-screenshot.png"');
  });

  it('Windows: silently installs, launches and screenshots the published installer with the tag version', () => {
    const run = runText(windows);
    expect(run).toContain('-ArgumentList "/S"');
    expect(run).toContain('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall');
    expect(run).toContain('$installDir.Trim(');
    expect(run).toContain('Join-Path $installDir "pathblender-desktop.exe"');
    expect(run).toContain('Get-Process -Name "pathblender-desktop"');
    expect(run).toContain('MainWindowTitle');
    expect(run).toContain('VersionInfo.ProductVersion');
    expect(run).toContain('$env:RELEASE_TAG -replace "^v", ""');
    expect(run).toContain('CopyFromScreen');
  });

  it('requires real Windows welcome content and zero Win32 menu bar before capturing the release screenshot', () => {
    const run = runText(windows);
    expect(run).toContain('function Wait-NamedElement');
    expect(run).toContain('public static class NativeMenu');
    expect(run).toContain('GetMenu(IntPtr hWnd)');
    expect(run).not.toContain('GetMenuStringW');
    expect(run).toContain('$menuHandle -ne [IntPtr]::Zero');
    expect(run).toContain('$import = Wait-NamedElement $main "Import path files" 60');
    expect(run).toContain('$prefsBtn = Wait-NamedElement $main "Preferences" 60');
    expect(run).toContain('if (-not $import -or -not $prefsBtn)');
    expect(run).toContain('} finally {');
  });

  it('Linux: apt-installs the DEB, runs the AppImage FUSE-free and unpacks the RPM payload', () => {
    const run = runText(linux);
    // Virtual display with a real WM + session bus, and software-rendering
    // guards for WebKit under Xvfb — without them the capture is all-black
    // (run 41269941209: three 1600x900 screenshots with PIL mean=stddev=0
    // while the process and the window both existed).
    expect(run).toContain('Xvfb :99 -screen 0 1600x900x24');
    expect(linux.env.DISPLAY).toBe(':99');
    expect(run).toContain('sudo apt-get install -y xvfb xdotool imagemagick rpm rpm2cpio cpio openbox dbus-x11');
    expect(run).toContain('dbus-launch --sh-syntax');
    expect(run).toContain('openbox > openbox.log 2>&1 &');
    expect(run).toContain('pgrep -x openbox');
    expect((run.match(/GDK_BACKEND=x11 WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1/g) ?? []).length).toBe(3);
    // DEB: a real system install, with version/NOTICE/binary from package metadata.
    expect(run).toContain('sudo apt-get install -y "./$DEB"');
    expect(run).toContain('dpkg-deb -f "$DEB" Version');
    expect(run).toContain('dpkg -L "$PKG" | grep -E "NOTICE\\.md$"');
    expect(run).toContain('bin/pathblender-desktop$');
    // AppImage: no FUSE on hosted runners — extract to inspect, extract-and-run to launch.
    expect(run).toContain('--appimage-extract > /dev/null');
    expect(run).toContain('--appimage-extract-and-run');
    expect(run).toContain('chmod +x "$APPIMG"');
    // Version anchor for the AppImage = the download chain itself (input tag
    // -> that release -> the unique _amd64.AppImage -> server-side digest).
    // The binary is NEVER hashed: the packager rewrites it (run 41268762661:
    // NOTICE hashes matched, binary hashes differed) and no text version
    // exists anywhere in the image (runs 41267274881/41267886164). NOTICE
    // content is still cross-checked against the apt-installed DEB
    // (measured identical in that same run).
    expect(run).not.toContain('grep -lF "$VER"');
    expect(run).not.toContain('grep -aqF "$VER" "$BIN"');
    expect(run).not.toContain('sha256sum "$BIN"');
    expect(run).not.toContain('deb-binary.sha256');
    expect(run).toContain('deb-notice.sha256');
    expect((run.match(/sha256sum "\$NOTICE"/g) ?? []).length).toBe(2);
    expect(run).toContain('AppImage NOTICE differs from the installed DEB NOTICE');
    // RPM: metadata version + staged payload expansion (run from the tree).
    expect(run).toContain('rpm -qp --nosignature --qf "%{version}"');
    // rpm2cpio may exit nonzero AFTER emitting a complete payload (run
    // 41269273195: the pipe died under set -o pipefail with no cpio error,
    // while the same command succeeded without pipefail on the Linux host),
    // so the payload is captured to a file first — empty payload fails
    // loudly — and cpio's own exit status is the authoritative check.
    expect(run).not.toContain('rpm2cpio "../$RPM" | cpio -idm --quiet');
    expect(run).toContain('rpm2cpio "../$RPM" > rpm-payload.cpio 2> rpm2cpio.log || true');
    expect(run).toContain('[[ ! -s rpm-payload.cpio ]]');
    expect(run).toContain('::error::rpm2cpio produced no payload');
    expect(run).toContain('cpio -idm --quiet < rpm-payload.cpio');
    // Each launch must survive 15s and expose a PathBlender window; the
    // screenshot captures the X ROOT screen, not the window id — window-id
    // grabs fail on Xvfb with MIT-SHM EAGAIN ("Resource temporarily
    // unavailable", real run 41266701676), root grabs do not.
    expect((run.match(/sleep 15/g) ?? []).length).toBe(3);
    expect((run.match(/pgrep -f "pathblender-desktop"/g) ?? []).length).toBe(3);
    expect((run.match(/xdotool search --onlyvisible --name "PathBlender"/g) ?? []).length).toBe(3);
    expect(run).not.toContain('xdotool search --name "PathBlender" | head -1');
    expect(run).not.toContain('import -window "$WIN"');
    expect((run.match(/import -window root (\S+-screen\.png)/g) ?? []).length).toBe(3);
    expect(run).toContain('import -window root deb-screen.png');
    expect(run).toContain('import -window root appimage-screen.png');
    expect(run).toContain('import -window root rpm-screen.png');
    // Screenshot evidence is validated: full root geometry via identify…
    expect((run.match(/identify -format "%wx%h" (\S+-screen\.png)/g) ?? []).length).toBe(3);
    expect((run.match(/expected the 1600x900 root screen/g) ?? []).length).toBe(3);
    // …AND not all-black or blank-gray crashed WebView (#503): full-screen
    // gray mean/std > 1, inner WebView content box std > 2, zero EGL crash
    // lines in stderr, and zero bundled libwayland-*.so* in the AppImage.
    expect((run.match(/-colorspace gray -format/g) ?? []).length).toBe(3);
    expect((run.match(/-crop 1200x700\+200\+120 \+repage -colorspace Gray -format/g) ?? []).length).toBe(3);
    expect((run.match(/screenshot looks black or blank-gray \(mean=\$MEAN stddev=\$STD center=\$\{C_MEAN\}\/\$\{C_STD\}/g) ?? []).length).toBe(3);
    expect((run.match(/Could not create default EGL display\|EGL_BAD_PARAMETER/g) ?? []).length).toBe(3);
    expect(run).toContain("find squashfs-root -name 'libwayland-*.so*'");
    // The verification tools themselves never guess runtime library names.
    expect(run).toContain('sudo apt-get install -y xvfb xdotool imagemagick rpm rpm2cpio cpio');
    expect(run).not.toContain('libwebkit2gtk');
  });

  it('uploads screenshot and evidence artifacts that must exist', () => {
    for (const [job, shots] of [
      [windows, ['windows-screenshot.png']],
      [macos, ['mac-screenshot.png']],
      [linux, ['deb-screen.png', 'appimage-screen.png', 'rpm-screen.png', 'deb-notice.sha256', 'rpm-tree/rpm2cpio.log', 'openbox.log']],
    ] as [any, string[]][]) {
      const upload = job.steps.find((step: any) => step.uses === 'actions/upload-artifact@v4');
      expect(upload).toBeDefined();
      expect(upload.with['if-no-files-found']).toBe('error');
      for (const shot of shots) expect(upload.with.path).toContain(shot);
      expect(upload.with.path).toContain('sha256.log');
      expect(upload.with.path).toContain('release.json');
    }
  });

  it('the subset parser also handles the repo’s other real workflow (parser sanity)', () => {
    const smoke = parseWorkflowYaml(readFileSync(resolve(ROOT, '.github/workflows/windows-smoke.yml'), 'utf-8')) as any;
    expect(smoke.jobs.smoke['runs-on']).toBe('windows-latest');
    expect(smoke.jobs.smoke.steps.length).toBeGreaterThanOrEqual(10);
    expect(smoke.jobs.smoke.steps.some((step: any) => (step.run ?? '').includes('-ArgumentList "/S"'))).toBe(true);
    expect(smoke.jobs.smoke.steps.some((step: any) => (step.run ?? '').includes('CopyFromScreen'))).toBe(true);
  });
});

describe('Windows offline NSIS overlay config', () => {
  const read = (p: string) => JSON.parse(readFileSync(resolve(ROOT, p), 'utf8'));
  it('flips only webviewInstallMode to offlineInstaller', () => {
    const overlay = read('packages/desktop/src-tauri/tauri.windows-offline.conf.json');
    expect(overlay.bundle.windows.webviewInstallMode).toEqual({ type: 'offlineInstaller' });
    expect(Object.keys(overlay.bundle.windows)).toEqual(['webviewInstallMode']);
    expect(Object.keys(overlay.bundle)).toEqual(['windows']);
    expect(Object.keys(overlay).filter((k) => k !== '$schema')).toEqual(['bundle']);
  });
  it('keeps the base config on the online installer and updater untouched', () => {
    const base = read('packages/desktop/src-tauri/tauri.conf.json');
    expect(base.bundle.windows.webviewInstallMode).toEqual({ type: 'downloadBootstrapper' });
    expect(base.bundle.createUpdaterArtifacts).toBe(true);
    expect(base.plugins.updater.endpoints).toContain('https://github.com/LYT259/pathblender/releases/latest/download/latest.json');
  });
});

describe('Windows offline installer pipeline', () => {
  it('release.yml builds the overlay, renames to the pinned offline name and uploads windows-offline', () => {
    expect(workflow).toContain('--config src-tauri/tauri.windows-offline.conf.json --bundles nsis');
    expect(workflow).toContain('release-offline/PathBlender_${V}_x64-offline-setup.exe');
    expect(workflow).toContain('name: windows-offline');
    // The online pair is staged BEFORE the offline build overwrites bundle/nsis.
    const stageOnline = workflow.indexOf('cp packages/desktop/src-tauri/target/release/bundle/nsis/*-setup.exe release/');
    const offlineBuild = workflow.indexOf('--config src-tauri/tauri.windows-offline.conf.json');
    expect(stageOnline).toBeGreaterThan(-1);
    expect(offlineBuild).toBeGreaterThan(stageOnline);
  });
  it('beta-verify builds, size-checks, installs and launches the offline installer', () => {
    const beta = readFileSync(resolve(ROOT, '.github/workflows/beta-verify.yml'), 'utf-8');
    const windows = beta.slice(beta.indexOf('  windows-desktop:'), beta.indexOf('  macos-web:'));
    expect(windows).toContain('--config src-tauri/tauri.windows-offline.conf.json');
    expect(windows).toContain('104857600');
    expect(windows).toContain('_x64-offline-setup.exe');
    expect(windows).toContain('-ArgumentList "/S"');
  });
  it('verifies no Win32 menu bar, opens Preferences via the toolbar (or Ctrl+,), loads screenshot support and preserves failure evidence', () => {
    const beta = readFileSync(resolve(ROOT, '.github/workflows/beta-verify.yml'), 'utf-8');
    const windows = beta.slice(beta.indexOf('  windows-desktop:'), beta.indexOf('  macos-web:'));
    const start = windows.indexOf('      - name: Open Preferences on the candidate build');
    const end = windows.indexOf('      - name: Build offline NSIS installer', start);
    const step = windows.slice(start, end);
    expect(step).toContain('Add-Type -AssemblyName System.Windows.Forms');
    expect(step).toContain('function Wait-Element');
    expect(step).toContain('GetMenu(IntPtr hWnd)');
    expect(step).toContain('$mainMenu -ne [IntPtr]::Zero');
    expect(step).toContain('$prefsMenu -ne [IntPtr]::Zero');
    expect(step).not.toContain('Open-HelpMenuItem');
    expect(step).toContain('$prefsBtn = Wait-Element $main "Preferences" 30');
    expect(step).toContain('Invoke-Element $prefsBtn');
    expect(step).toContain('SendWait("^,")');
    expect(step).toContain('$updates = Wait-Element $prefs "Updates" 30');
    expect(step).toContain('Invoke-Element $updates');
    expect(step).toContain('$channel = Wait-Element $prefs "Update channel" 30');
    expect(step).toContain('Wait-ControlType $prefs');
    expect(step).toContain('$checkUpdates = Wait-Element $prefs "Check for updates" 15');
    const uploadStart = windows.indexOf('      - uses: actions/upload-artifact@v4', start);
    expect(uploadStart).toBeGreaterThan(start);
    expect(uploadStart).toBeLessThan(end);
    const upload = windows.slice(uploadStart, end);
    expect(upload).toContain('if: always()');
    expect(upload).toContain('name: beta-verify-windows-preferences');
    expect(upload).toContain('path: preferences-candidate.png');
    expect(upload).toContain('if-no-files-found: error');
  });
  it('release-verify downloads, digest-pins, size-floors, installs and launches the offline asset', () => {
    const verifyText2 = readFileSync(resolve(ROOT, '.github/workflows/release-verify.yml'), 'utf-8');
    const windows = verifyText2.slice(verifyText2.indexOf('  windows-installer:'), verifyText2.indexOf('  macos-intel-dmg:'));
    for (const s of [
      'PathBlender_${VER}_x64-offline-setup.exe',
      'sha256-offline.log',
      '104857600',
      'offline installer is smaller than 100 MiB',
    ]) expect(windows).toContain(s);
    expect((windows.match(/-ArgumentList "\/S"/g) ?? []).length).toBe(2);
  });
  it('stops leftover online-launched PathBlender processes before each offline install', () => {
    const beta = readFileSync(resolve(ROOT, '.github/workflows/beta-verify.yml'), 'utf-8');
    const betaWin = beta.slice(beta.indexOf('  windows-desktop:'), beta.indexOf('  macos-web:'));
    const rel = readFileSync(resolve(ROOT, '.github/workflows/release-verify.yml'), 'utf-8');
    const relWin = rel.slice(rel.indexOf('  windows-installer:'), rel.indexOf('  macos-intel-dmg:'));
    // The online assert step leaves the app running; the offline install
    // must not reinstall over a live process, and the offline launch assert
    // must not be satisfied by that leftover process.
    const cases: Array<[string, string, string]> = [
      ['beta-verify', betaWin, 'Silent install (offline)'],
      ['release-verify', relWin, 'Silently install the offline installer'],
    ];
    for (const [label, job, installStep] of cases) {
      const stop = job.indexOf('Stop the online-installed PathBlender before the offline install');
      const install = job.indexOf(installStep);
      expect(stop, `${label}: stop step missing`).toBeGreaterThan(-1);
      expect(install, `${label}: offline install step missing`).toBeGreaterThan(-1);
      expect(stop, `${label}: stop must precede the offline install`).toBeLessThan(install);
      const stopBlock = job.slice(stop, install);
      // Targeted stop: only the app's own pinned process name, never a
      // broad kill (wildcards, window-title matching) that could hit
      // unrelated processes. The kill itself must be per-PID on exactly
      // those enumerated processes, under pwsh (the syntax is PowerShell),
      // and the wait must poll with a real deadline before giving up.
      expect(stopBlock, label).toContain('shell: pwsh');
      expect(stopBlock, label).toContain('Get-Process -Name "pathblender-desktop"');
      expect(stopBlock, label).toContain('Stop-Process -Id $p.Id -Force');
      expect(stopBlock, label).not.toContain('Stop-Process -Name');
      expect(stopBlock, label).toContain('AddSeconds(30)');
      expect(stopBlock, label).toContain('Start-Sleep -Milliseconds 500');
      expect(stopBlock, label).toContain('$ErrorActionPreference = "Stop"');
      // A survivor must fail the job — the stop must not be swallowed.
      expect(stopBlock, label).toContain('::error::');
      expect(stopBlock, label).toContain('exit 1');
      expect(stopBlock, label).not.toContain('|| true');
    }
  });
});

describe('update chain verification workflow (update-verify.yml)', () => {
  const text = readFileSync(resolve(ROOT, '.github/workflows/update-verify.yml'), 'utf-8');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wf = parseWorkflowYaml(text) as any;
  const job = wf.jobs['windows-update'];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const run = (job.steps as any[]).map((step: any) => step.run ?? '').join('\n');

  it('dispatches manually only, with read-only permissions and a public-repo guard', () => {
    expect(wf.on.workflow_dispatch.inputs.from_tag).toMatchObject({ default: 'v0.1.10-beta.16', required: 'true' });
    expect(wf.on.push).toBeUndefined();
    expect(wf.on.pull_request).toBeUndefined();
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(job['runs-on']).toBe('windows-latest');
    expect(job['timeout-minutes']).toBe('45');
    expect(job.if).toBe('github.event.repository.private == false');
  });

  it('verifies published artifacts only — no checkout, no rebuild, no repo secret material', () => {
    expect((job.steps as any[]).some((step: any) => step.uses === 'actions/checkout@v4')).toBe(false);
    for (const banned of ['npx tauri build', 'npm ci', 'cargo ', 'tauri signer generate', 'secrets.', 'GITHUB_TOKEN', 'GH_TOKEN']) {
      expect(text, `must not contain ${banned}`).not.toContain(banned);
    }
    // The only credential-shaped env var is the built-in read-only token for
    // release METADATA (anonymous API hits shared-runner-IP 403 limits);
    // every asset and feed download stays anonymous.
    expect((text.match(/GH_METADATA_TOKEN: \$\{\{ github\.token \}\}/g) ?? []).length).toBe(1);
  });

  it('takes the TARGET version from the live feed, never from a workflow input', () => {
    expect(run).toContain('releases/latest/download/latest-beta.json');
    expect(run).toContain('platforms["windows-x86_64"]');
    expect(run).toContain('feed has no signed windows-x86_64 entry');
    // The old version must sort below the feed version, or the run is
    // measuring "no update available", not the takeover chain.
    expect(run).toContain('TARGET version');
    expect(run).toContain('must sort below');
  });

  it('downloads the old installer anonymously and pins it against the server-side digest', () => {
    expect(run).toContain('^v[0-9]+\\.[0-9]+\\.[0-9]+');
    expect(run).toContain('browser_download_url');
    expect(run).toContain('/^sha256:[0-9a-f]{64}$/');
    expect(run).toContain('sha256 mismatch');
    expect(run).toContain('size mismatch');
    expect(run).toContain('curl -fL --retry 3 -o "dl/$WANT" "$URL"');
    const downloadLine = text.split('\n').find((l) => l.includes('curl -fL --retry 3'));
    expect(downloadLine).toBeDefined();
    expect(downloadLine).not.toContain('Authorization');
  });

  it('installs and launches the OLD version first and asserts it', () => {
    expect(run).toContain('-ArgumentList "/S"');
    expect(run).toContain('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall');
    expect(run).toContain('Join-Path $installDir "pathblender-desktop.exe"');
    expect(run).toContain('VersionInfo.ProductVersion');
    expect(run).toContain('FROM_VERSION');
    expect(run).toContain('Get-Process -Name "pathblender-desktop"');
    expect(run).toContain('MainWindowTitle');
  });

  it('drives the real UI — no test hooks, no injected state', () => {
    expect(run).toContain('System.Windows.Automation');
    expect(run).toContain('"Update channel"');
    expect(run).toContain('"Beta"');
    expect(run).toContain('"Save"');
    expect(run).toContain('"Check for updates"');
    expect(run).toContain('"Install and relaunch"');
    // Saved-channel semantics: the draft channel must be SAVED before the
    // check, and the fallback clicks are the prefs two-step flow.
    expect(run).toContain('Updates');
  });

  it('watches the real NSIS takeover: old process exits, file bumps, app returns', () => {
    // The install click / channel save is followed by a bounded poll that
    // distinguishes an installer-driven relaunch from a manual one — both
    // recorded, neither assumed.
    expect(run).toContain('old process still running');
    expect(run).toContain('auto-relaunch');
    expect(run).toContain('relaunched manually by the workflow');
    expect(run).toContain('TO_VERSION');
    expect(run).toContain('CopyFromScreen');
    expect((job.steps as any[]).some((step: any) => step.uses === 'actions/upload-artifact@v4')).toBe(true);
  });

  it('detects the takeover by the OLD pid exiting, not by "no same-name process left"', () => {
    // A fast installer can exit the old app and start the new one between
    // two 500ms polls: an all-gone check then never fires while the dead
    // prefs window invites stray clicks on stale UIA elements. The watch
    // must key on the recorded $oldPid, and the all-gone condition must
    // stay out of the watch loop.
    expect(run).toContain('$oldAlive = Get-Process -Id $oldPid');
    expect(run).toContain('if (-not $oldAlive) { $flow = "channel-switch auto"; break }');
    expect(run).not.toContain('if (-not $alive) { $flow = "channel-switch auto"; break }');
  });

  it('re-checks the old pid at every decision point of the drive and reads a dead-window UIA failure as the takeover', () => {
    // The fallback's element waits can span the moment the channel-switch
    // install exits the old process: without re-checks, the next
    // Wait-Element runs $Root.FindAll on a dead window and a normal
    // update fails as a UIA crash. Five probe points are required: the
    // watch entry, the catch arm that must re-throw while the old
    // process is still alive (real UIA errors stay failures), the
    // post-loop guard (own test below), and phase 1's loop condition
    // plus its final re-query.
    expect((run.match(/Get-Process -Id \$oldPid -ErrorAction SilentlyContinue/g) ?? []).length).toBe(5);
    expect(run).toMatch(/\} catch \{\r?\n\s*if \(-not \(Get-Process -Id \$oldPid -ErrorAction SilentlyContinue\)\) \{ \$flow = "channel-switch auto"; break \}\r?\n\s*throw/);
  });

  it('consumes a found update before clicking check, and rate-limits check clicks', () => {
    // PreferencesPanel hides the install button while a check is in
    // flight, and a re-click resets a completed check back to checking
    // (clearing the button). The fallback must therefore (a) poll for
    // the install button FIRST each iteration so a check that completed
    // after the previous poll is consumed, and (b) re-click check at
    // most once per 45s — comfortably longer than a feed check — so an
    // in-flight check is never reset (the review simulated livelocks
    // at 5s and 25s per check; both must terminate with the install
    // button clicked).
    const checkClickIdx = run.indexOf('Invoke-Element $check');
    expect(checkClickIdx).toBeGreaterThan(0);
    const installPollIdx = run.indexOf('Wait-Element $prefs "Install and relaunch" 3');
    expect(installPollIdx).toBeGreaterThan(0);
    expect(installPollIdx).toBeLessThan(checkClickIdx);
    expect((run.match(/Invoke-Element \$check/g) ?? []).length).toBe(1);
    expect(run).toContain('if (($watch.Elapsed.TotalSeconds - $lastCheckAt) -ge 45) {');
    expect(run).toMatch(/Invoke-Element \$check\r?\n\s*\$lastCheckAt = \$watch\.Elapsed\.TotalSeconds/);
  });

  it('reads an empty flow with the old process already gone as a takeover, not a failure', () => {
    // The 150s watch window can expire between the final fallback probe
    // and the next loop-entry check: the takeover lands inside the last
    // element wait, Wait-Element returns null WITHOUT throwing (so the
    // catch arm never runs), and the loop exits with an empty flow while
    // the old process is already gone. The guard must sit OUTSIDE the
    // watch loop — pinned by brace-matching the loop's closing brace,
    // not by indentation (PowerShell scopes by braces) — and before the
    // empty-flow ::error::; a still-live old process keeps the failure
    // semantics (phase 2 then re-asserts the file version).
    const watchIdx = run.indexOf('while ($watch.Elapsed.TotalSeconds -lt 150) {');
    expect(watchIdx).toBeGreaterThan(0);
    let depth = 0;
    let loopEnd = -1;
    for (let i = run.indexOf('{', watchIdx); i < run.length; i++) {
      if (run[i] === '{') depth++;
      else if (run[i] === '}') { depth--; if (depth === 0) { loopEnd = i; break; } }
    }
    expect(loopEnd, 'watch loop closing brace not found').toBeGreaterThan(watchIdx);
    const guardIdx = run.indexOf('if (-not $flow) {', loopEnd);
    expect(guardIdx).toBeGreaterThan(loopEnd);
    const probe = 'if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { $flow = "channel-switch auto" }';
    expect(run.slice(guardIdx, guardIdx + 700)).toContain(probe);
    const failIdx = run.indexOf('::error::neither the channel-switch install nor the prefs two-step produced an install');
    expect(failIdx).toBeGreaterThan(guardIdx);
    const phase1Idx = run.indexOf('# Takeover phase 1:');
    expect(phase1Idx).toBeGreaterThan(failIdx);
  });

  it('phase 1 re-queries the old pid before declaring the takeover failed', () => {
    // The 180s deadline can expire during the last 500ms sleep with the
    // old process exiting inside it: trusting the loop's last
    // observation then fails a takeover that actually happened. The
    // loop condition must query fresh every iteration and the failure
    // branch must re-query again instead of reusing a stale object.
    expect(run).toMatch(/do \{\r?\n\s*Start-Sleep -Milliseconds 500\r?\n\s*\} while \(\(Get-Date\) -lt \$deadline -and \(Get-Process -Id \$oldPid -ErrorAction SilentlyContinue\)\)/);
    expect(run).toMatch(/if \(Get-Process -Id \$oldPid -ErrorAction SilentlyContinue\) \{ Write-Host "::error::old process still running/);
    expect(run).not.toContain('$alive = Get-Process -Name "pathblender-desktop" -ErrorAction SilentlyContinue | Where-Object');
  });

  it('reports every failure path with an explicit ::error:: annotation', () => {
    // Fail-closed alone is not enough on CI: the feed download, the feed
    // parse and the UIA invoke fallback all need a visible ::error:: marker
    // in the step log, not just a bare non-zero exit.
    expect(run).toContain('::error::failed to download latest-beta.json');
    expect(run).toContain('::error::latest-beta.json is not valid JSON');
    expect(run).toContain('::error::element not invokable');
  });

  it('carries the install dir between the pwsh steps via GITHUB_ENV (steps run in separate processes)', () => {
    const steps = job.steps as any[];
    const installStep = steps.find((s: any) => (s.name ?? '').includes('Install, launch and assert'));
    const driveStep = steps.find((s: any) => (s.name ?? '').includes('Drive the real UI'));
    expect(installStep).toBeDefined();
    expect(driveStep).toBeDefined();
    // PowerShell variables do NOT survive across run: steps — the install
    // step must export the resolved dir and the drive step must re-derive
    // $exe from $env:, or the takeover watcher dies on a null -Path.
    expect(installStep.run).toContain('INSTALL_DIR=');
    expect(installStep.run).toContain('$env:GITHUB_ENV');
    expect(driveStep.run).toContain('$installDir = $env:INSTALL_DIR');
    expect(driveStep.run).toContain('$exe = Join-Path $installDir "pathblender-desktop.exe"');
  });

  it('opens the channel combobox even when UIA exposes only ExpandCollapse, not Invoke', () => {
    // The channel control is a role="combobox" <button> (SelectControl.tsx);
    // UIA may expose only ExpandCollapsePattern for it, so the click helper
    // must fall back to Expand before giving up.
    expect(run).toContain('ExpandCollapsePattern');
  });

  it('finds the update channel by native ComboBox role when its text label is not exposed', () => {
    // Run 43393373576 opened Preferences through the native Help menu but
    // could not find Name="Update channel". The single combobox on the
    // Updates pane is SelectControl (PreferencesPanel.tsx). Preserve the
    // accessible-name path, then fall back to the native role and log the
    // remaining UIA names/types instead of failing without diagnostics.
    const nameLookup = run.indexOf('Wait-Element $prefs "Update channel"');
    const roleFallback = run.indexOf('Wait-ControlType $prefs ([System.Windows.Automation.ControlType]::ComboBox)');
    expect(nameLookup).toBeGreaterThan(0);
    expect(run).toContain('function Wait-ControlType');
    expect(roleFallback, 'native ComboBox role fallback missing').toBeGreaterThan(nameLookup);
    expect(run.indexOf('Invoke-Element $channel')).toBeGreaterThan(roleFallback);
    expect(run).toContain('uia diagnostic:');
    // The diagnostics capture the Preferences pane itself and must survive a
    // failed drive, not merely the initial window and the completed update.
    expect(run.match(/prefs-open\.png/g) ?? []).toHaveLength(1);
    expect(text.match(/prefs-open\.png/g) ?? []).toHaveLength(2);
  });

  it('creates the Preferences webview off the synchronous Windows menu thread', () => {
    // The real run 43396146347 shows a native Preferences frame with a blank
    // webview. Tauri documents WebviewWindowBuilder.build() as deadlocking in
    // synchronous commands/event handlers on Windows; creation must move to a
    // separate thread while the existing-window focus/eval path stays intact.
    const rust = readFileSync(resolve(ROOT, 'packages/desktop/src-tauri/src/lib.rs'), 'utf-8');
    const start = rust.indexOf('fn open_prefs(');
    const end = rust.indexOf('\nfn create_prefs_window', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const opener = rust.slice(start, end);
    expect(opener).toContain('#[cfg(target_os = "windows")]');
    expect(opener).toContain('std::thread::spawn');
    expect(opener).toContain('create_prefs_window');
  });

  it('scopes native OS menu bars strictly to macOS so Windows and Linux omit in-window Win32/GTK menu bars', () => {
    const rust = readFileSync(resolve(ROOT, 'packages/desktop/src-tauri/src/lib.rs'), 'utf-8').replaceAll('\r\n', '\n');
    expect(rust).toContain('#[cfg(target_os = "macos")]\nuse tauri::menu::{');
    expect(rust).toContain('#[cfg(target_os = "macos")]\nfn startup_menu(');
    expect(rust).toContain('#[cfg(target_os = "macos")]\n    let builder = builder.on_menu_event(');
    expect(rust).toContain('#[cfg(target_os = "macos")]\n#[tauri::command]\nfn set_menu(');
    expect(rust).toContain('#[cfg(not(target_os = "macos"))]\n#[tauri::command]\nfn set_menu(');
    const setupStart = rust.indexOf('.setup(|app| {');
    const setupEnd = rust.indexOf('.on_page_load(', setupStart);
    expect(setupStart).toBeGreaterThan(0);
    expect(setupEnd).toBeGreaterThan(setupStart);
    const setup = rust.slice(setupStart, setupEnd);
    const cfgIdx = setup.indexOf('#[cfg(target_os = "macos")]');
    const setMenuIdx = setup.indexOf('app.set_menu(menu)');
    expect(cfgIdx).toBeGreaterThan(0);
    expect(setMenuIdx).toBeGreaterThan(cfgIdx);
  });

  it('opens Preferences via the toolbar Preferences button with Ctrl+, fallback — no Win32 Help menu bar', () => {
    // Windows desktop omits the in-window Win32 menu bar; Preferences is
    // opened via the WebView toolbar button (accessible name "Preferences",
    // present in both legacy and no-menubar releases) with Ctrl+, as the
    // keyboard fallback, then navigates to the Updates tab.
    expect(run).not.toContain('Open-HelpMenuItem');
    expect(run).not.toContain('[System.Windows.Automation.ControlType]::MenuBar');
    const btnIdx = run.indexOf('$prefsBtn = Wait-Element $main "Preferences" 30');
    expect(btnIdx, 'toolbar Preferences button lookup missing').toBeGreaterThan(0);
    const invokeIdx = run.indexOf('Invoke-Element $prefsBtn', btnIdx);
    expect(invokeIdx, 'toolbar Preferences invoke missing').toBeGreaterThan(btnIdx);
    const shortcutIdx = run.indexOf('SendWait("^,")', invokeIdx);
    expect(shortcutIdx, 'Ctrl+, fallback missing').toBeGreaterThan(invokeIdx);
    const failIdx = run.indexOf('::error::Preferences window never opened');
    expect(failIdx).toBeGreaterThan(shortcutIdx);
    const updatesTabIdx = run.indexOf('$tab = Wait-Element $prefs "Updates" 30', failIdx);
    expect(updatesTabIdx, 'Updates tab lookup missing').toBeGreaterThan(failIdx);
    expect(run.indexOf('Invoke-Element $tab', updatesTabIdx)).toBeGreaterThan(updatesTabIdx);
  });

  it('logs UIA diagnostics to both console and update-log.txt when opening Preferences or Updates', () => {
    // Because this workflow forbids screenshot viewing for diagnosis, every
    // diagnostic line lands in both the step log and update-log.txt.
    expect(run).toContain('main uia diagnostic:');
    const logFn = run.slice(run.indexOf('function Log-Line'), run.indexOf('function Log-Line') + 400);
    expect(logFn).toContain('Write-Host');
    expect(logFn).toContain('Out-File -FilePath update-log.txt -Append');
  });

  it('orders prerelease identifiers numerically per semver §11 — beta.9 must gate-pass below beta.10', () => {
    // The FROM<TARGET gate runs as an inline node script inside the step.
    // Execute the very script the workflow ships (extracted from the run
    // text) so the contract is behavior, not a string match: lexicographic
    // "beta.9" < "beta.10" is false, which used to misread a real published
    // update as "no update to take" and abort the run before it started.
    // Several node -e scripts live in the run text; each closes at its own
    // trailing quote (they contain no single quotes), and the gate is the
    // one that fails the step with "must sort below".
    const scripts = [...run.matchAll(/node -e '\n([\s\S]*?)'/g)].map((x) => x[1]);
    const gateScript = scripts.find((s) => s.includes('must sort below'));
    if (!gateScript) throw new Error('FROM<TARGET gate script not found in the run text');
    const gateAllows = (from: string, to: string): boolean => {
      let code = 0;
      const fakeProcess = { argv: ['node', from, to], exit: (c: number) => { code = c; } };
      new Function('process', 'console', gateScript)(fakeProcess, { error: () => undefined });
      return code === 0;
    };
    const updates: Array<[string, string]> = [
      ['0.1.10-beta.9', '0.1.10-beta.10'],
      ['0.1.10-beta.16', '0.1.10-beta.17'],
      ['0.1.10-beta.2', '0.1.10-beta.10'],
      ['0.1.10-beta.9', '0.1.10-beta.9.1'],
      ['0.1.10-beta.9', '0.1.10-beta.9x'],
      ['0.1.9-beta.9', '0.1.10-beta.9'],
      ['0.1.10-beta.17', '0.1.10'],
      // Hyphens are legal INSIDE alphanumeric prerelease identifiers
      // (semver §9-§11): the prerelease is everything after the FIRST
      // hyphen, so splitting on every hyphen truncates "beta.9-a" to
      // "beta.9" and misreads a real update as a downgrade.
      ['0.1.10-beta.9-a', '0.1.10-beta.9-b'],
      ['0.1.10-rc.1-x.2', '0.1.10-rc.1-x.10'],
      ['0.1.10-beta.10', '0.1.10-beta.10-a'],
    ];
    for (const [from, to] of updates) {
      expect(gateAllows(from, to), `${from} must be accepted as sorting below ${to}`).toBe(true);
    }
    const notUpdates: Array<[string, string]> = [
      ['0.1.10-beta.17', '0.1.10-beta.17'],
      ['0.1.10-beta.10', '0.1.10-beta.9'],
      ['0.1.10-beta.10', '0.1.10-beta.9.1'],
      ['0.1.10', '0.1.10-beta.17'],
      ['0.1.10-beta.9-b', '0.1.10-beta.9-a'],
      ['0.1.10-beta.9-x', '0.1.10-beta.9-a'],
      // Numeric identifiers sit BELOW alphanumeric ones (semver §11), so
      // beta.10 < beta.9-a: that pair is a downgrade, not an update.
      ['0.1.10-beta.9-a', '0.1.10-beta.10'],
    ];
    for (const [from, to] of notUpdates) {
      expect(gateAllows(from, to), `${from} must be rejected against ${to}`).toBe(false);
    }
  });

  it('uploads the evidence artifacts even when the run fails — without swallowing the failure', () => {
    const steps = job.steps as any[];
    const upload = steps.find((s: any) => s.uses === 'actions/upload-artifact@v4');
    expect(upload).toBeDefined();
    // Failure evidence (screenshots, update-log.txt) is the whole point of
    // this workflow's artifacts: a failed drive/takeover step must still
    // upload what it produced, not only green runs.
    expect(upload?.if).toBe('always()');
    expect(upload?.with?.['if-no-files-found']).toBe('error');
    // always() must not degrade into failure masking: no step may swallow
    // its own failure, and the run steps keep their explicit ::error:: exits.
    for (const step of steps) {
      expect(step['continue-on-error'], `${step.name ?? step.uses}: continue-on-error must stay off`).toBeUndefined();
    }
    expect((run.match(/::error::/g) ?? []).length).toBeGreaterThan(0);
  });

  it('tolerates portal-unmount E_FAIL in Invoke-Element and falls back to combobox keyboard selection (#506)', () => {
    // Run 52932118552 / 52934597738 proved Edge WebView2 on windows-2025-vs2026
    // (20261213+) throws COM E_FAIL and detaches SelectControl's portaled
    // <button role="option"> during UIA Invoke/Select without triggering React
    // onClick. Invoke-Element must keep Invoke first, fall through across
    // SelectionItem/ExpandCollapse, detect node detachment cleanly instead of
    // aborting before checking Save, and fall back to the real WAI-ARIA
    // combobox keyboard sequence (End + Enter) when Save stays disabled.
    const invokeFnStart = run.indexOf('function Invoke-Element($El)');
    const invokeFnEnd = run.indexOf('function Log-Line', invokeFnStart);
    expect(invokeFnStart).toBeGreaterThan(0);
    expect(invokeFnEnd).toBeGreaterThan(invokeFnStart);
    const invokeFn = run.slice(invokeFnStart, invokeFnEnd);
    expect(invokeFn).toContain('$order = @("Invoke", "SelectionItem", "ExpandCollapse")');
    expect(invokeFn).toContain('GetSupportedPatterns()');
    expect(invokeFn).toContain('detached during');
    const betaClickIdx = run.indexOf('Invoke-Element $beta');
    const kbdFallbackIdx = run.indexOf('SendWait("{END}")');
    const kbdEnterIdx = run.indexOf('SendWait("{ENTER}")');
    const saveClickIdx = run.indexOf('Invoke-Element $save');
    expect(betaClickIdx).toBeGreaterThan(0);
    expect(kbdFallbackIdx, 'combobox End keyboard fallback missing').toBeGreaterThan(betaClickIdx);
    expect(kbdEnterIdx, 'combobox Enter keyboard fallback missing').toBeGreaterThan(kbdFallbackIdx);
    expect(saveClickIdx).toBeGreaterThan(kbdEnterIdx);
  });
});

describe('Windows service-worker recovery acceptance', () => {
  it('recovers a legacy profile and proves an offline second launch in the beta gate', () => {
    const workflow = readFileSync(resolve(ROOT, '.github/workflows/beta-verify.yml'), 'utf8');
    expect(workflow).toContain('Seed a legacy Service Worker profile');
    expect(workflow).toContain('PathBlender_0.1.10-beta.25_x64-setup.exe');
    expect(workflow).toContain('Install and close the legacy app');
    expect(workflow).toContain('EBWebView\\Default\\Service Worker\\ScriptCache');
    expect(workflow).toContain('legacy-worker-seed.txt');
    expect(workflow).toContain('Relaunch the offline app after a graceful close');
    expect(workflow).toContain('CloseMainWindow()');
    expect(workflow).toContain('Import path files');
    expect(workflow).toContain('second-launch-result.txt');
  });

  it('proves a real offline second launch against published artifacts', () => {
    const workflow = readFileSync(resolve(ROOT, '.github/workflows/release-verify.yml'), 'utf8');
    expect(workflow).toContain('Relaunch the offline app after a graceful close');
    expect(workflow).toContain('CloseMainWindow()');
    expect(workflow).toContain('Import path files');
    expect(workflow).toContain('Preferences');
    expect(workflow).toContain('second-launch-result.txt');
    expect(workflow).toContain('[NativeMenu]::GetMenu');
    expect(workflow).toContain('$menuHandle -ne [IntPtr]::Zero');
    expect(workflow).toContain('SetForegroundWindow');
  });

  it('unregisters only the legacy Tauri worker without clearing user data', () => {
    const shell = readFileSync(resolve(ROOT, 'packages/desktop/src-tauri/src/lib.rs'), 'utf8').replaceAll('\r\n', '\n');
    expect(shell).toContain('#[cfg(target_os = "windows")]\nconst WINDOWS_SERVICE_WORKER_RECOVERY');
    expect(shell).toContain('.eval(WINDOWS_SERVICE_WORKER_RECOVERY)');
    expect(shell.indexOf('.eval(WINDOWS_SERVICE_WORKER_RECOVERY)')).toBeGreaterThan(shell.indexOf('window.__pbOpenPayload={json}'));
    const start = shell.indexOf('const WINDOWS_SERVICE_WORKER_RECOVERY');
    const script = shell.slice(start, shell.indexOf('"#;', start));
    expect(script).toContain("location.hostname !== 'tauri.localhost'");
    expect(script).toContain('navigator.serviceWorker.controller');
    expect(script).toContain('navigator.serviceWorker.getRegistrations()');
    expect(script).toContain("r.scope === location.origin + '/'");
    expect(script).toContain('r.unregister()');
    expect(script).toContain('removed.length === 0 || !removed.every(Boolean)');
    expect(script).toContain("sessionStorage.setItem('pb.open-files-recovery.v1'");
    expect(script).toContain('if (canReload) location.reload()');
    expect(script).not.toContain('localStorage');
    expect(script).not.toContain('caches.');
    expect(script).not.toContain('clearBrowsingData');
  });
});

describe('beta-verify & release parallelization and caching contracts', () => {
  const beta = readFileSync(resolve(ROOT, '.github/workflows/beta-verify.yml'), 'utf-8').replace(/\r\n/g, '\n');

  it('fans out all 6 platform web/desktop jobs in parallel behind policy and aggregates them in Beta gate', () => {
    for (const job of ['windows-web', 'windows-desktop', 'macos-web', 'macos-desktop', 'linux-web', 'linux-desktop']) {
      expect(beta).toContain(`  ${job}:\n    needs: policy\n`);
    }
    const gate = beta.slice(beta.indexOf('  gate:'));
    expect(gate).toContain('name: Beta gate');
    expect(gate).toContain('needs: [policy, macos-web, macos-desktop, windows-web, windows-desktop, linux-web, linux-desktop]');
    for (const v of ['MACOS_WEB', 'MACOS_DESKTOP', 'WINDOWS_WEB', 'WINDOWS_DESKTOP', 'LINUX_WEB', 'LINUX_DESKTOP']) {
      expect(gate).toContain(`test "$${v}" = skipped`);
      expect(gate).toContain(`test "$${v}" = success`);
    }
  });

  it('shares per-platform Rust caches across beta-verify and release builds and preserves strip=false', () => {
    for (const os of ['macos', 'windows', 'linux']) {
      expect(beta).toContain(`shared-key: desktop-tauri-${os}`);
      expect(workflow).toContain(`shared-key: desktop-tauri-${os}`);
    }
    expect(beta).not.toContain('npx playwright install --with-deps chromium\n      - run: node scripts/candidate-browser-check');
    // release.yml runs checks in parallel with builds while guarding all 4 jobs on public repo.
    expect((workflow.match(/if: github\.event\.repository\.private == false/g) ?? []).length).toBe(4);
    const cargoToml = readFileSync(resolve(ROOT, 'packages/desktop/src-tauri/Cargo.toml'), 'utf-8');
    expect(cargoToml).toContain('strip = false');
    expect(cargoToml).toContain('lto = false');
  });
});

describe('macOS dark icon injection script (#499)', () => {
  it('always resolves canonical absolute paths before invoking actool', () => {
    const iconScript = readFileSync(resolve(ROOT, 'scripts/apply-dark-icon.sh'), 'utf-8').replace(/\r\n/g, '\n');
    expect(iconScript).toContain('REPO_ROOT="$(pwd -P)"');
    expect(iconScript).toContain('ICON_BUNDLE="$REPO_ROOT/packages/desktop/src-tauri/icons/AppIcon.icon"');
    expect(iconScript).toContain('OUT="$(cd "$(mktemp -d)" && pwd -P)"');
    expect(iconScript).not.toContain('ICON_BUNDLE="packages/desktop/src-tauri/icons/AppIcon.icon"');
  });

  it.skipIf(process.platform !== 'darwin')(
    'passes absolute paths to actool and injects Assets.car even when run from an external cwd',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'pb-dark-icon-test-'));
      try {
        const fakeBin = join(work, 'bin');
        const logPath = join(work, 'actool-args.log');
        const fakeApp = join(work, 'PathBlender.app');
        mkdirSync(fakeBin, { recursive: true });
        mkdirSync(join(fakeApp, 'Contents', 'MacOS'), { recursive: true });
        mkdirSync(join(fakeApp, 'Contents', 'Resources'), { recursive: true });
        writeFileSync(
          join(fakeApp, 'Contents', 'Info.plist'),
          '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleName</key><string>PathBlender</string></dict></plist>\n',
        );

        const fakeActool = join(fakeBin, 'fake-actool');
        writeFileSync(
          fakeActool,
          `#!/bin/sh
set -eu
printf '%s\\n' "$@" > "${logPath}"
OUT=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--compile" ]; then OUT="$2"; shift 2; continue; fi
  shift
done
printf 'CAR-STUB' > "$OUT/Assets.car"
`,
        );
        chmodSync(fakeActool, 0o755);

        const fakeAssetutil = join(fakeBin, 'fake-assetutil');
        writeFileSync(fakeAssetutil, '#!/bin/sh\necho "NSAppearanceNameDarkAqua"\n');
        chmodSync(fakeAssetutil, 0o755);

        const fakeXcrun = join(fakeBin, 'xcrun');
        writeFileSync(
          fakeXcrun,
          `#!/bin/sh
if [ "$1" = "--find" ] && [ "$2" = "actool" ]; then echo "${fakeActool}"; exit 0; fi
if [ "$1" = "--find" ] && [ "$2" = "assetutil" ]; then echo "${fakeAssetutil}"; exit 0; fi
exit 1
`,
        );
        chmodSync(fakeXcrun, 0o755);

        const scriptPath = resolve(ROOT, 'scripts/apply-dark-icon.sh');
        execFileSync('zsh', [scriptPath, './PathBlender.app'], {
          cwd: work,
          env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
          encoding: 'utf-8',
        });

        const args = readFileSync(logPath, 'utf-8').trim().split('\n');
        const iconBundleArg = args[0];
        const compileOutArg = args[args.indexOf('--compile') + 1];
        const partialPlistArg = args[args.indexOf('--output-partial-info-plist') + 1];

        expect(isAbsolute(iconBundleArg)).toBe(true);
        expect(iconBundleArg).toMatch(/\/packages\/desktop\/src-tauri\/icons\/AppIcon\.icon$/);
        expect(isAbsolute(compileOutArg)).toBe(true);
        expect(isAbsolute(partialPlistArg)).toBe(true);
        expect(readFileSync(join(fakeApp, 'Contents', 'Resources', 'Assets.car'), 'utf-8')).toBe('CAR-STUB');
        expect(readFileSync(join(fakeApp, 'Contents', 'Info.plist'), 'utf-8')).toContain('<string>AppIcon</string>');
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  );
});

describe('Linux AppImage Wayland strip & blank-gray-window guard (#503)', () => {
  it('wires fix-linux-appimage.sh and squashfs-tools into both release and beta-verify Linux builds', () => {
    const beta = readFileSync(resolve(ROOT, '.github/workflows/beta-verify.yml'), 'utf-8').replace(/\r\n/g, '\n');
    const fixScript = readFileSync(resolve(ROOT, 'scripts/fix-linux-appimage.sh'), 'utf-8').replace(/\r\n/g, '\n');
    const verifyLinux = readFileSync(resolve(ROOT, 'scripts/verify-candidate-linux.sh'), 'utf-8').replace(/\r\n/g, '\n');

    expect(workflow).toContain('squashfs-tools');
    expect(workflow).toContain('bash ../../scripts/fix-linux-appimage.sh "$f"');
    expect(workflow.indexOf('bash ../../scripts/fix-linux-appimage.sh "$f"')).toBeGreaterThan(
      workflow.indexOf('npx tauri build --config src-tauri/tauri.linux.conf.json --bundles deb,appimage,rpm'),
    );
    expect(beta).toContain('squashfs-tools');
    expect(beta).toContain('bash ../../scripts/fix-linux-appimage.sh "$f"');
    expect(beta.indexOf('bash ../../scripts/fix-linux-appimage.sh "$f"')).toBeGreaterThan(
      beta.indexOf('npx tauri build --config src-tauri/tauri.linux.conf.json --bundles deb,appimage,rpm'),
    );

    expect(fixScript).toContain("find \"$WORK/squashfs-root\" -name 'libwayland-*.so*'");
    expect(fixScript).toContain('mksquashfs "$WORK/squashfs-root" "$WORK/payload.sqfs" -root-owned -noappend -comp zstd -b 131072 -quiet');
    expect(fixScript).toContain('npx tauri signer sign "$APPIMG"');
    expect(fixScript).toContain('Refusing to repack');

    expect(verifyLinux).toContain('-crop 1200x700+200+120 +repage -colorspace gray');
    expect(verifyLinux).toContain('Could not create default EGL display|EGL_BAD_PARAMETER');
    expect(verifyLinux).toContain("grep -E '/libwayland-.*\\.so'");
  });

  it.skipIf(process.platform === 'win32')(
    'strips bundled libwayland-*.so*, preserves runtime offset and non-wayland files, refuses stale .sig, and re-signs cleanly',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'pb-appimage-fix-test-'));
      try {
        const fakeBin = join(work, 'bin');
        mkdirSync(fakeBin, { recursive: true });

        // Minimal self-extracting fake AppImage: header = bash script of exact OFFSET bytes,
        // payload = newline-delimited file manifest after OFFSET bytes.
        const appImgPath = join(work, 'PathBlender_0.1.10-beta.34_amd64.AppImage');
        const sigPath = `${appImgPath}.sig`;
        const headerStub = `#!/usr/bin/env bash
set -euo pipefail
SELF="$0"
OFF=$(grep -abo '^__SQFS__$' "$SELF" | head -1 | cut -d: -f1)
OFF=$((OFF + 9))
if [ "\${1:-}" = "--appimage-offset" ]; then echo "$OFF"; exit 0; fi
if [ "\${1:-}" = "--appimage-extract" ]; then
  mkdir -p squashfs-root
  tail -c +"$((OFF + 1))" "$SELF" | while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    mkdir -p "squashfs-root/$(dirname "$rel")"
    printf '%s\\n' "$rel" > "squashfs-root/$rel"
  done
  exit 0
fi
exit 1
__SQFS__
`;
        const initialPayload = [
          'usr/lib/libwayland-client.so.0',
          'usr/lib/libwayland-cursor.so.0',
          'usr/lib/libwayland-egl.so.1',
          'usr/lib/libwayland-server.so.0',
          'usr/lib/libgtk-3.so.0',
          'usr/lib/PathBlender/NOTICE.md',
        ].join('\n') + '\n';
        writeFileSync(appImgPath, headerStub + initialPayload);
        chmodSync(appImgPath, 0o755);
        writeFileSync(sigPath, 'OLD-STALE-SIG\n');

        // Stub mksquashfs: serializes sorted relative file list under source dir.
        const fakeMksquashfs = join(fakeBin, 'mksquashfs');
        writeFileSync(
          fakeMksquashfs,
          `#!/usr/bin/env bash
set -euo pipefail
SRC="$1"
OUT="$2"
(cd "$SRC" && find . -type f | sed 's|^\\./||' | sort) > "$OUT"
`,
        );
        chmodSync(fakeMksquashfs, 0o755);

        // Stub unsquashfs: lists entries prefixed with squashfs-root/ from payload at -o OFFSET.
        const fakeUnsquashfs = join(fakeBin, 'unsquashfs');
        writeFileSync(
          fakeUnsquashfs,
          `#!/usr/bin/env bash
set -euo pipefail
OFF=""
FILE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) OFF="$2"; shift 2 ;;
    -l) shift ;;
    *) FILE="$1"; shift ;;
  esac
done
tail -c +"$((OFF + 1))" "$FILE" | sed 's|^|squashfs-root/|'
`,
        );
        chmodSync(fakeUnsquashfs, 0o755);

        // Stub npx: handles `npx tauri signer sign <file>` and writes a deterministic fresh .sig.
        const fakeNpx = join(fakeBin, 'npx');
        writeFileSync(
          fakeNpx,
          `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = "tauri" ] && [ "$2" = "signer" ] && [ "$3" = "sign" ]; then
  TARGET="$4"
  printf 'FRESH-SIG:%s\\n' "$(wc -c < "$TARGET" | tr -d ' ')" > "$TARGET.sig"
  exit 0
fi
exit 1
`,
        );
        chmodSync(fakeNpx, 0o755);

        const scriptPath = resolve(ROOT, 'scripts/fix-linux-appimage.sh');
        const baseEnv = { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` };
        delete baseEnv.TAURI_SIGNING_PRIVATE_KEY;
        delete baseEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;

        // 1. Must refuse to repack while .sig exists and TAURI_SIGNING_PRIVATE_KEY is missing.
        let failedWithoutKey = false;
        try {
          execFileSync('bash', [scriptPath, appImgPath], { cwd: work, env: baseEnv, encoding: 'utf-8', stdio: 'pipe' });
        } catch {
          failedWithoutKey = true;
        }
        expect(failedWithoutKey).toBe(true);
        expect(readFileSync(sigPath, 'utf-8')).toBe('OLD-STALE-SIG\n');

        // 2. With TAURI_SIGNING_PRIVATE_KEY set, strips all 4 libwayland libs, keeps GTK & NOTICE, and refreshes .sig.
        const out = execFileSync('bash', [scriptPath, appImgPath], {
          cwd: work,
          env: { ...baseEnv, TAURI_SIGNING_PRIVATE_KEY: 'stub-key', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' },
          encoding: 'utf-8',
        });
        expect(out).toContain('removed 4 libwayland libraries');
        const repacked = readFileSync(appImgPath, 'utf-8');
        expect(repacked.startsWith(headerStub)).toBe(true);
        const repackedPayload = repacked.slice(headerStub.length);
        expect(repackedPayload).not.toContain('libwayland-');
        expect(repackedPayload).toContain('usr/lib/libgtk-3.so.0');
        expect(repackedPayload).toContain('usr/lib/PathBlender/NOTICE.md');
        const newSig = readFileSync(sigPath, 'utf-8');
        expect(newSig).toMatch(/^FRESH-SIG:\d+\n$/);
        expect(newSig).not.toBe('OLD-STALE-SIG\n');

        // 3. Idempotent: second run on an already-clean AppImage leaves file and signature untouched.
        const out2 = execFileSync('bash', [scriptPath, appImgPath], {
          cwd: work,
          env: { ...baseEnv, TAURI_SIGNING_PRIVATE_KEY: 'stub-key', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' },
          encoding: 'utf-8',
        });
        expect(out2).toContain('No bundled libwayland-*.so* found');
        expect(readFileSync(sigPath, 'utf-8')).toBe(newSig);

        // 4. Fail-closed verification: a failing unsquashfs after repack must NOT silently pass.
        writeFileSync(appImgPath, headerStub + initialPayload);
        chmodSync(appImgPath, 0o755);
        writeFileSync(fakeUnsquashfs, '#!/usr/bin/env bash\nexit 1\n');
        chmodSync(fakeUnsquashfs, 0o755);
        let failedOnBrokenUnsquashfs = false;
        try {
          execFileSync('bash', [scriptPath, appImgPath], {
            cwd: work,
            env: { ...baseEnv, TAURI_SIGNING_PRIVATE_KEY: 'stub-key', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' },
            encoding: 'utf-8',
            stdio: 'pipe',
          });
        } catch {
          failedOnBrokenUnsquashfs = true;
        }
        expect(failedOnBrokenUnsquashfs).toBe(true);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  );
});
