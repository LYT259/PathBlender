import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const SCRIPT = join(ROOT, 'scripts/gen-winget-manifest.mjs');
const SCRIPT_URL = pathToFileURL(SCRIPT).href;

const VERSION_NAME = 'LYT259.PathBlender.yaml';
const LOCALE_NAME = 'LYT259.PathBlender.locale.en-US.yaml';
const INSTALLER_NAME = 'LYT259.PathBlender.installer.yaml';
const ALL_NAMES = [VERSION_NAME, LOCALE_NAME, INSTALLER_NAME];

const SCHEMA_URLS = {
  version: 'https://aka.ms/winget-manifest.version.1.6.0.schema.json',
  defaultLocale: 'https://aka.ms/winget-manifest.defaultLocale.1.6.0.schema.json',
  installer: 'https://aka.ms/winget-manifest.installer.1.6.0.schema.json',
};

const SHA_LOWER = 'a'.repeat(64);
const SHA_MIXED = 'a1b2c3d4'.repeat(8);
const SHA_UPPER = SHA_MIXED.toUpperCase();

// Official winget-cli 1.6.0 JSON schema facts (microsoft/winget-cli,
// schemas/JSON/manifests/v1.6.0/*.json; $id values verified above).
const VERSION_REQUIRED = ['PackageIdentifier', 'PackageVersion', 'DefaultLocale', 'ManifestType', 'ManifestVersion'];
const VERSION_PROPS = [...VERSION_REQUIRED];
const LOCALE_REQUIRED = [
  'PackageIdentifier', 'PackageVersion', 'PackageLocale', 'Publisher', 'PackageName',
  'License', 'ShortDescription', 'ManifestType', 'ManifestVersion',
];
const LOCALE_PROPS = [
  ...LOCALE_REQUIRED, 'PublisherUrl', 'PublisherSupportUrl', 'PrivacyUrl', 'Author', 'PackageUrl',
  'LicenseUrl', 'Copyright', 'CopyrightUrl', 'Description', 'Moniker', 'Tags', 'Agreements',
  'ReleaseNotes', 'ReleaseNotesUrl', 'PurchaseUrl', 'InstallationNotes', 'Documentations', 'Icons',
];
const INSTALLER_REQUIRED = ['PackageIdentifier', 'PackageVersion', 'Installers', 'ManifestType', 'ManifestVersion'];
const INSTALLER_PROPS = [
  ...INSTALLER_REQUIRED, 'Channel', 'InstallerLocale', 'Platform', 'MinimumOSVersion', 'InstallerType',
  'NestedInstallerType', 'NestedInstallerFiles', 'Scope', 'InstallModes', 'InstallerSwitches',
  'InstallerSuccessCodes', 'ExpectedReturnCodes', 'UpgradeBehavior', 'Commands', 'Protocols',
  'FileExtensions', 'Dependencies', 'PackageFamilyName', 'ProductCode', 'Capabilities',
  'RestrictedCapabilities', 'Markets', 'InstallerAbortsTerminal', 'ReleaseDate', 'InstallLocationRequired',
  'RequireExplicitUpgrade', 'DisplayInstallWarnings', 'UnsupportedOSArchitectures', 'UnsupportedArguments',
  'AppsAndFeaturesEntries', 'ElevationRequirement', 'InstallationMetadata', 'DownloadCommandProhibited',
];
const INSTALLER_ITEM_REQUIRED = ['Architecture', 'InstallerUrl', 'InstallerSha256'];
const INSTALLER_ITEM_PROPS = [
  ...INSTALLER_ITEM_REQUIRED, 'InstallerLocale', 'Platform', 'MinimumOSVersion', 'InstallerType',
  'NestedInstallerType', 'NestedInstallerFiles', 'Scope', 'InstallModes', 'InstallerSwitches',
  'InstallerSuccessCodes', 'ExpectedReturnCodes', 'UpgradeBehavior', 'Commands', 'Protocols',
  'FileExtensions', 'Dependencies', 'PackageFamilyName', 'ProductCode', 'Capabilities',
  'RestrictedCapabilities', 'Markets', 'InstallerAbortsTerminal', 'ReleaseDate', 'InstallLocationRequired',
  'RequireExplicitUpgrade', 'DisplayInstallWarnings', 'UnsupportedOSArchitectures', 'UnsupportedArguments',
  'AppsAndFeaturesEntries', 'ElevationRequirement', 'InstallationMetadata', 'DownloadCommandProhibited',
  'SignatureSha256',
];
const SWITCHES_PROPS = ['Silent', 'SilentWithProgress', 'Interactive', 'InstallLocation', 'Log', 'Upgrade', 'Custom'];
const INSTALLER_TYPE_ENUM = ['msix', 'msi', 'appx', 'exe', 'zip', 'inno', 'nullsoft', 'wix', 'burn', 'pwa', 'portable'];
const ARCH_ENUM = ['x86', 'x64', 'arm', 'arm64', 'neutral'];
const SCOPE_ENUM = ['user', 'machine'];

const PACKAGE_ID_RE = /^[^.\s\\\/:*?"<>|\x01-\x1f]{1,32}(\.[^.\s\\\/:*?"<>|\x01-\x1f]{1,32}){1,7}$/;
const PACKAGE_VERSION_RE = /^[^\\/:*?"<>|\x01-\x1f]+$/;
const LOCALE_RE = /^([a-zA-Z]{2,3}|[iI]-[a-zA-Z]+|[xX]-[a-zA-Z]{1,8})(-[a-zA-Z]{1,8})*$/;
const URL_RE = /^([Hh][Tt][Tt][Pp][Ss]?):\/\/.+$/;

type YamlMap = Record<string, unknown>;
interface Token { indent: number; text: string; line: number }

// Strict parser for the block-style YAML subset emitted by the generator:
// rejects tabs, duplicate keys, flow collections, anchors, tags and bad indent.
function tokenize(yamlText: string): Token[] {
  if (yamlText.includes('\r')) throw new Error('CR line endings are not expected');
  const out: Token[] = [];
  yamlText.split('\n').forEach((raw, idx) => {
    if (raw.includes('\t')) throw new Error(`tab character at line ${idx + 1}`);
    const text = raw.trim();
    if (text === '' || text.startsWith('#')) return;
    out.push({ indent: raw.length - raw.trimStart().length, text, line: idx + 1 });
  });
  return out;
}

function parseScalar(raw: string): string {
  if (raw.startsWith('"')) {
    if (!raw.endsWith('"') || raw.length < 2) throw new Error(`bad double-quoted scalar: ${raw}`);
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'string') throw new Error(`non-string double-quoted scalar: ${raw}`);
    return v;
  }
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'") || raw.length < 2) throw new Error(`bad single-quoted scalar: ${raw}`);
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  if (/:\s/.test(raw) || raw.endsWith(':') || /\s#/.test(raw) || /^[{&*!|>%@`,[\]?]/.test(raw)) {
    throw new Error(`unsupported plain scalar syntax: ${raw}`);
  }
  return raw;
}

function splitEntry(text: string): [string, string | null] {
  const m = /^([A-Za-z][A-Za-z0-9]*):(?:\s+(.*))?$/.exec(text);
  if (!m) throw new Error(`invalid mapping entry: ${text}`);
  return [m[1]!, m[2] === undefined || m[2] === '' ? null : m[2]];
}

function parseBlock(tokens: Token[], pos: { i: number }, indent: number): unknown {
  if (pos.i >= tokens.length) throw new Error('unexpected end of YAML');
  const first = tokens[pos.i]!;
  if (first.indent !== indent) throw new Error(`indent mismatch at line ${first.line}`);

  if (first.text === '-' || first.text.startsWith('- ')) {
    const seq: unknown[] = [];
    while (pos.i < tokens.length) {
      const t = tokens[pos.i]!;
      if (t.indent < indent) break;
      if (t.indent > indent) throw new Error(`unexpected deeper indent at line ${t.line}`);
      if (t.text !== '-' && !t.text.startsWith('- ')) break;
      const rest = t.text === '-' ? '' : t.text.slice(2).trimStart();
      const itemIndent = indent + 2;
      pos.i += 1;
      const item: YamlMap = {};
      if (rest !== '') {
        const [k, valRaw] = splitEntry(rest);
        item[k] = assignValue(tokens, pos, itemIndent, k, valRaw);
      }
      while (pos.i < tokens.length && tokens[pos.i]!.indent === itemIndent && !tokens[pos.i]!.text.startsWith('- ') && tokens[pos.i]!.text !== '-') {
        const mt = tokens[pos.i]!;
        const [k, valRaw] = splitEntry(mt.text);
        if (Object.prototype.hasOwnProperty.call(item, k)) throw new Error(`duplicate key ${k}`);
        pos.i += 1;
        item[k] = assignValue(tokens, pos, itemIndent, k, valRaw);
        if (valRaw !== null && pos.i < tokens.length && tokens[pos.i]!.indent > itemIndent) {
          throw new Error(`unexpected indent after scalar ${k} at line ${mt.line}`);
        }
      }
      seq.push(item);
    }
    return seq;
  }

  const obj: YamlMap = {};
  while (pos.i < tokens.length) {
    const t = tokens[pos.i]!;
    if (t.indent < indent) break;
    if (t.indent > indent) throw new Error(`unexpected indent at line ${t.line}`);
    if (t.text === '-' || t.text.startsWith('- ')) break;
    const [k, valRaw] = splitEntry(t.text);
    if (Object.prototype.hasOwnProperty.call(obj, k)) throw new Error(`duplicate key ${k}`);
    pos.i += 1;
    obj[k] = assignValue(tokens, pos, indent, k, valRaw);
    if (valRaw !== null && pos.i < tokens.length && tokens[pos.i]!.indent > indent) {
      throw new Error(`unexpected indent after scalar ${k} at line ${t.line}`);
    }
  }
  return obj;
}

function assignValue(tokens: Token[], pos: { i: number }, parentIndent: number, key: string, valRaw: string | null): unknown {
  if (valRaw !== null) return parseScalar(valRaw);
  if (pos.i >= tokens.length || tokens[pos.i]!.indent <= parentIndent) {
    throw new Error(`missing child block for ${key}`);
  }
  return parseBlock(tokens, pos, tokens[pos.i]!.indent);
}

function parseYaml(text: string): YamlMap {
  const tokens = tokenize(text);
  expect(tokens.length).toBeGreaterThan(0);
  const pos = { i: 0 };
  const result = parseBlock(tokens, pos, tokens[0]!.indent);
  expect(pos.i).toBe(tokens.length);
  return asMap(result);
}

function parseStdoutDocs(stdout: string): Array<{ name: string; doc: YamlMap }> {
  const segments: string[][] = [[]];
  for (const line of stdout.split('\n')) {
    if (line === '---') segments.push([]);
    else segments[segments.length - 1]!.push(line);
  }
  const result: Array<{ name: string; doc: YamlMap }> = [];
  for (const seg of segments) {
    const body = seg.join('\n');
    if (body.trim() === '') continue;
    const banner = seg.map((l) => /^# ===== (.+) =====$/.exec(l)?.[1]).find((x) => x !== undefined);
    expect(banner).toBeDefined();
    result.push({ name: banner!, doc: parseYaml(body) });
  }
  return result;
}

function asMap(v: unknown): YamlMap {
  expect(v !== null && typeof v === 'object' && !Array.isArray(v)).toBe(true);
  return v as YamlMap;
}

function asList(v: unknown): unknown[] {
  expect(Array.isArray(v)).toBe(true);
  return v as unknown[];
}

function asStr(v: unknown): string {
  expect(typeof v).toBe('string');
  return v as string;
}

function expectKeysAndRequired(map: YamlMap, props: string[], required: string[]) {
  for (const key of Object.keys(map)) expect(props).toContain(key);
  for (const key of required) expect(map).toHaveProperty(key);
}

function expectBoundedString(map: YamlMap, key: string, min: number, max: number, re?: RegExp): string {
  const s = asStr(map[key]);
  expect(s.length).toBeGreaterThanOrEqual(min);
  expect(s.length).toBeLessThanOrEqual(max);
  if (re) expect(s).toMatch(re);
  return s;
}

function assertOfficialSchemaContract(docs: Record<string, YamlMap>, expectedVersion: string, expectedUpperSha: string, expectedScope: string) {
  const version = docs[VERSION_NAME]!;
  const locale = docs[LOCALE_NAME]!;
  const installer = docs[INSTALLER_NAME]!;

  expectKeysAndRequired(version, VERSION_PROPS, VERSION_REQUIRED);
  expectBoundedString(version, 'PackageIdentifier', 1, 128, PACKAGE_ID_RE);
  expect(version.PackageIdentifier).toBe('LYT259.PathBlender');
  expectBoundedString(version, 'PackageVersion', 1, 128, PACKAGE_VERSION_RE);
  expect(version.PackageVersion).toBe(expectedVersion);
  expectBoundedString(version, 'DefaultLocale', 1, 20, LOCALE_RE);
  expect(version.DefaultLocale).toBe('en-US');
  expect(version.ManifestType).toBe('version');
  expect(version.ManifestVersion).toBe('1.6.0');

  expectKeysAndRequired(locale, LOCALE_PROPS, LOCALE_REQUIRED);
  expect(locale.PackageIdentifier).toBe('LYT259.PathBlender');
  expect(locale.PackageVersion).toBe(expectedVersion);
  expect(locale.PackageLocale).toBe('en-US');
  expect(locale.Publisher).toBe('LYT259');
  expect(locale.PackageName).toBe('PathBlender');
  expect(locale.License).toBe('Apache-2.0');
  expectBoundedString(locale, 'Publisher', 2, 256);
  expectBoundedString(locale, 'PackageName', 2, 256);
  expectBoundedString(locale, 'License', 3, 512);
  expectBoundedString(locale, 'ShortDescription', 3, 256);
  expect(locale.ShortDescription).toBe('Free, open-source FRC autonomous path viewer');
  expectBoundedString(locale, 'PackageUrl', 1, 2048, URL_RE);
  expect(locale.PackageUrl).toBe('https://github.com/LYT259/pathblender');
  expectBoundedString(locale, 'LicenseUrl', 1, 2048, URL_RE);
  expect(locale.LicenseUrl).toBe(`https://github.com/LYT259/pathblender/blob/v${expectedVersion}/LICENSE`);
  expect(locale.ManifestType).toBe('defaultLocale');
  expect(locale.ManifestVersion).toBe('1.6.0');

  expectKeysAndRequired(installer, INSTALLER_PROPS, INSTALLER_REQUIRED);
  expect(installer.PackageIdentifier).toBe('LYT259.PathBlender');
  expect(installer.PackageVersion).toBe(expectedVersion);
  expect(installer.ManifestType).toBe('installer');
  expect(installer.ManifestVersion).toBe('1.6.0');
  const installers = asList(installer.Installers);
  expect(installers.length).toBeGreaterThanOrEqual(1);
  expect(installers.length).toBeLessThanOrEqual(1024);
  expect(installers).toHaveLength(1);
  const entry = asMap(installers[0]);
  expectKeysAndRequired(entry, INSTALLER_ITEM_PROPS, INSTALLER_ITEM_REQUIRED);
  expect(ARCH_ENUM).toContain(entry.Architecture);
  expect(entry.Architecture).toBe('x64');
  expect(INSTALLER_TYPE_ENUM).toContain(entry.InstallerType);
  expect(entry.InstallerType).toBe('nullsoft');
  expect(SCOPE_ENUM).toContain(entry.Scope);
  expect(entry.Scope).toBe(expectedScope);
  expect(entry.InstallerSha256).toBe(expectedUpperSha);
  expectBoundedString(entry, 'InstallerSha256', 64, 64, /^[A-Fa-f0-9]{64}$/);
  expect(entry.InstallerSha256).toBe((entry.InstallerSha256 as string).toUpperCase());
  expectBoundedString(entry, 'InstallerUrl', 1, 2048, URL_RE);
  expect(entry.InstallerUrl).toBe(`https://github.com/LYT259/pathblender/releases/download/v${expectedVersion}/PathBlender_${expectedVersion}_x64-setup.exe`);
  const switches = asMap(entry.InstallerSwitches);
  expectKeysAndRequired(switches, SWITCHES_PROPS, []);
  expectBoundedString(switches, 'Silent', 1, 512);
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pb-winget-'));
  dirs.push(dir);
  return dir;
}

function runCli(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; scriptPath?: string } = {}) {
  return spawnSync('node', [opts.scriptPath ?? SCRIPT, ...args], {
    encoding: 'utf8',
    cwd: opts.cwd ?? tempDir(),
    env: { ...process.env, GITHUB_ENV: '', ...opts.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function readGenerated(outDir: string): Record<string, string> {
  return {
    [VERSION_NAME]: readFileSync(join(outDir, VERSION_NAME), 'utf8'),
    [LOCALE_NAME]: readFileSync(join(outDir, LOCALE_NAME), 'utf8'),
    [INSTALLER_NAME]: readFileSync(join(outDir, INSTALLER_NAME), 'utf8'),
  };
}

async function loadModule() {
  return import(SCRIPT_URL) as Promise<{
    buildWingManifests: (input: { version: string; sha256: string; scope: string }) => Record<string, string>;
    resolveNsisScope: (config: unknown) => string;
    validateVersion: (v: string) => string;
    validateSha256: (s: string) => string;
    SILENT_SWITCH: string;
  }>;
}

describe('winget manifest generator — pure functions', () => {
  it('imports without side effects and builds deterministic three-file output', async () => {
    const mod = await loadModule();
    const a = mod.buildWingManifests({ version: '0.1.10', sha256: SHA_MIXED, scope: 'user' });
    const b = mod.buildWingManifests({ version: '0.1.10', sha256: SHA_MIXED, scope: 'user' });
    expect(Object.keys(a)).toEqual(ALL_NAMES);
    expect(a).toEqual(b);
    for (const content of Object.values(a)) {
      expect(content.endsWith('\n')).toBe(true);
      expect(content.endsWith('\n\n')).toBe(false);
      expect(content).not.toContain('\r');
    }
    expect(mod.SILENT_SWITCH).toBe('/S');
  });

  it('maps NSIS installMode to winget Scope and fails closed on unknown modes', async () => {
    const mod = await loadModule();
    expect(mod.resolveNsisScope({ bundle: { windows: { nsis: { installMode: 'currentUser' } } } })).toBe('user');
    expect(mod.resolveNsisScope({ bundle: { windows: { nsis: { installMode: 'perMachine' } } } })).toBe('machine');
    expect(() => mod.resolveNsisScope({ bundle: { windows: { nsis: { installMode: 'both' } } } })).toThrow();
    expect(() => mod.resolveNsisScope({ bundle: { windows: { nsis: {} } } })).toThrow();
    expect(() => mod.resolveNsisScope({})).toThrow();
  });

  it('supports machine scope when explicitly given and validates pure-function inputs too', async () => {
    const mod = await loadModule();
    const files = mod.buildWingManifests({ version: '1.2.3', sha256: SHA_LOWER, scope: 'machine' });
    const doc = parseYaml(files[INSTALLER_NAME]!);
    expect(asMap(asList(doc.Installers)[0]).Scope).toBe('machine');
    expect(() => mod.buildWingManifests({ version: 'v0.1.10', sha256: SHA_LOWER, scope: 'user' })).toThrow();
    expect(() => mod.buildWingManifests({ version: '0.1.10', sha256: 'zz', scope: 'user' })).toThrow();
    expect(() => mod.buildWingManifests({ version: '0.1.10', sha256: SHA_LOWER, scope: 'system' })).toThrow();
  });
});

describe('winget manifest generator — valid CLI inputs, YAML and schema fields', () => {
  it.each([
    ['0.1.10', SHA_LOWER, SHA_LOWER.toUpperCase()],
    ['0.1.10', SHA_MIXED, SHA_UPPER],
    ['0.1.10', SHA_UPPER, SHA_UPPER],
    ['0.1.10-beta.27', SHA_LOWER, SHA_LOWER.toUpperCase()],
    ['0.1.10-beta.27', SHA_MIXED, SHA_UPPER],
    ['1.2.3-rc.1+build.5', SHA_LOWER, SHA_LOWER.toUpperCase()],
  ])('writes schema-valid three-file manifests for version %s (sha input case variant)', (version, shaIn, shaOut) => {
    const base = tempDir();
    const outDir = join(base, 'nested', 'manifests');
    const r = runCli([version, shaIn, '--out-dir', outDir], { cwd: base });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(readdirSync(outDir).sort()).toEqual([...ALL_NAMES].sort());

    const raw = readGenerated(outDir);
    const docs: Record<string, YamlMap> = {
      [VERSION_NAME]: parseYaml(raw[VERSION_NAME]!),
      [LOCALE_NAME]: parseYaml(raw[LOCALE_NAME]!),
      [INSTALLER_NAME]: parseYaml(raw[INSTALLER_NAME]!),
    };
    assertOfficialSchemaContract(docs, version, shaOut, 'user');
    expect(r.stdout).toContain('winget validate');
    expect(r.stdout).not.toContain('winget validate 通过');
  });

  it('keeps an all-digit 64-char sha256 as a quoted string of 64 digits', () => {
    const digits = '01234567'.repeat(8);
    const base = tempDir();
    const outDir = join(base, 'out');
    const r = runCli(['0.1.10', digits, '--out-dir', outDir]);
    expect(r.status).toBe(0);
    const entry = asMap(asList(parseYaml(readGenerated(outDir)[INSTALLER_NAME]!).Installers)[0]);
    expect(entry.InstallerSha256).toBe(digits);
    expect(entry.InstallerSha256).toHaveLength(64);
  });

  it('prints clear three-file preview without --out-dir and writes nothing to cwd or GITHUB_ENV', () => {
    const base = tempDir();
    const envFile = join(base, 'github-env-sentinel');
    writeFileSync(envFile, 'UNCHANGED=1\n');
    const cwd = join(base, 'work');
    mkdirSync(cwd);
    const r = runCli(['0.1.10-beta.27', SHA_MIXED], { cwd, env: { GITHUB_ENV: envFile } });
    expect(r.status).toBe(0);
    expect(readdirSync(cwd)).toEqual([]);
    expect(readFileSync(envFile, 'utf8')).toBe('UNCHANGED=1\n');

    expect(r.stderr).toContain('--out-dir');
    expect(r.stderr).toContain('usage');
    expect(r.stderr).toContain('winget validate');

    const parsed = parseStdoutDocs(r.stdout);
    expect(parsed.map((x) => x.name)).toEqual(ALL_NAMES);
    const docs: Record<string, YamlMap> = {
      [VERSION_NAME]: parsed[0]!.doc,
      [LOCALE_NAME]: parsed[1]!.doc,
      [INSTALLER_NAME]: parsed[2]!.doc,
    };
    assertOfficialSchemaContract(docs, '0.1.10-beta.27', SHA_UPPER, 'user');
  });

  it('supports --out-dir before positionals and relative --out-dir against cwd', () => {
    const base = tempDir();
    const r = runCli(['--out-dir', 'rel-out', '0.1.10', SHA_LOWER], { cwd: base });
    expect(r.status).toBe(0);
    expect(readdirSync(join(base, 'rel-out')).sort()).toEqual([...ALL_NAMES].sort());
  });

  it('touches only the three target files inside an existing --out-dir', () => {
    const base = tempDir();
    const outDir = join(base, 'out');
    mkdirSync(outDir);
    writeFileSync(join(outDir, 'keep-me.txt'), 'untouched');
    const r = runCli(['0.1.10', SHA_LOWER, '--out-dir', outDir], { cwd: base });
    expect(r.status).toBe(0);
    expect(readdirSync(outDir).sort()).toEqual(['keep-me.txt', ...ALL_NAMES].sort());
    expect(readFileSync(join(outDir, 'keep-me.txt'), 'utf8')).toBe('untouched');
    expect(readdirSync(base)).toEqual(['out']);
  });
});

describe('winget manifest generator — strict input rejection with zero writes', () => {
  it.each([
    ['leading v', 'v0.1.10'],
    ['two segments', '0.1'],
    ['trailing dot', '0.1.'],
    ['four segments', '0.1.10.1'],
    ['leading zero major', '01.2.3'],
    ['leading zero minor', '0.01.3'],
    ['leading zero patch', '0.1.03'],
    ['leading zero numeric prerelease', '0.1.10-01'],
    ['empty prerelease', '0.1.10-'],
    ['empty prerelease segment', '0.1.10-beta..1'],
    ['leading zero patch after hyphen', '0.1.10-beta.01'],
    ['underscore in prerelease', '0.1.10-beta_1'],
    ['empty build metadata', '0.1.10+'],
    ['space inside', '0.1 .10'],
    ['leading space', ' 0.1.10'],
    ['trailing space', '0.1.10 '],
    ['newline injection', '0.1.10\nPackageVersion: hacked'],
    ['yaml colon injection', '0.1.10: bad'],
    ['path traversal', '../../0.1.10'],
    ['windows path separator', '0.1.10\\x'],
    ['over 128 chars', '1.2.3-' + 'a'.repeat(130)],
    ['empty version', ''],
  ])('rejects invalid semver (%s) with non-zero exit and no directory/files created', (_label, version) => {
    const base = tempDir();
    const outDir = join(base, 'must-not-exist');
    const r = runCli([String(version), SHA_LOWER, '--out-dir', outDir], { cwd: base });
    expect(r.status).not.toBe(0);
    expect(r.status).not.toBeNull();
    expect(r.stderr).not.toBe('');
    expect(existsSync(outDir)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });

  it.each([
    ['truncated 63 hex', 'a'.repeat(63)],
    ['overlong 65 hex', 'a'.repeat(65)],
    ['non-hex letter g', 'g'.repeat(64)],
    ['0x prefix', '0x' + 'a'.repeat(64)],
    ['embedded space', 'a'.repeat(32) + ' ' + 'a'.repeat(31)],
    ['empty sha', ''],
    ['sha with trailing newline', 'a'.repeat(64) + '\n'],
  ])('rejects invalid SHA-256 (%s) with non-zero exit and no writes', (_label, sha) => {
    const base = tempDir();
    const outDir = join(base, 'must-not-exist');
    const r = runCli(['0.1.10', String(sha), '--out-dir', outDir], { cwd: base });
    expect(r.status).not.toBe(0);
    expect(r.status).not.toBeNull();
    expect(r.stderr).not.toBe('');
    expect(existsSync(outDir)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });

  it.each([
    ['no arguments', () => []],
    ['only version', () => ['0.1.10']],
    ['three positionals', (out: string) => ['0.1.10', SHA_LOWER, out]],
    ['extra positional after --out-dir', (out: string) => ['0.1.10', SHA_LOWER, '--out-dir', out, 'extra']],
    ['--out-dir missing value', () => ['0.1.10', SHA_LOWER, '--out-dir']],
    ['--out-dir before another flag', (out: string) => ['0.1.10', SHA_LOWER, '--out-dir', out, '--bogus']],
    ['duplicate --out-dir', (out: string) => ['0.1.10', SHA_LOWER, '--out-dir', out, '--out-dir', out]],
    ['empty --out-dir value', () => ['0.1.10', SHA_LOWER, '--out-dir', '']],
    ['whitespace --out-dir value', () => ['0.1.10', SHA_LOWER, '--out-dir', '   ']],
    ['unknown --publish flag', () => ['--publish', '0.1.10', SHA_LOWER]],
    ['--out-dir= form rejected explicitly rather than silently misparsed', (out: string) => ['0.1.10', SHA_LOWER, `--out-dir=${out}`]],
  ])('rejects malformed CLI arguments (%s) without writing files', (_label, makeArgs) => {
    const base = tempDir();
    const outDir = join(base, 'never-created');
    const fn = makeArgs as (out: string) => string[];
    const args = fn(outDir);
    const r = runCli(args, { cwd: base });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('usage');
    expect(existsSync(outDir)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });

  it('fails cleanly without creating out-dir when --out-dir points to an existing regular file', () => {
    const base = tempDir();
    const fileTarget = join(base, 'existing-file');
    writeFileSync(fileTarget, 'do not overwrite');
    const r = runCli(['0.1.10', SHA_LOWER, '--out-dir', fileTarget], { cwd: base });
    expect(r.status).not.toBe(0);
    expect(readFileSync(fileTarget, 'utf8')).toBe('do not overwrite');
    expect(r.stderr).not.toContain(base);
  });
});

describe('winget manifest generator — symlink CLI entry (#442)', () => {
  function symlinkedScript(kind: 'dir' | 'script'): { base: string; scriptPath: string; linkEntryName: string } {
    const base = tempDir();
    if (kind === 'dir') {
      const linkDirName = 'scripts-link';
      const linkDir = join(base, linkDirName);
      symlinkSync(join(ROOT, 'scripts'), linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      return { base, scriptPath: join(linkDir, 'gen-winget-manifest.mjs'), linkEntryName: linkDirName };
    }
    const linkFileName = 'gen-winget-link.mjs';
    const linkScript = join(base, linkFileName);
    symlinkSync(SCRIPT, linkScript, 'file');
    return { base, scriptPath: linkScript, linkEntryName: linkFileName };
  }

  it.each(['dir', 'script'] as const)(
    'runs main via %s symlink with valid args and --out-dir, writing three valid YAML manifests',
    (kind) => {
      const { base, scriptPath } = symlinkedScript(kind);
      expect(scriptPath).not.toBe(realpathSync(scriptPath));
      const outDir = join(base, 'out');
      const r = runCli(['0.1.10-beta.27', SHA_MIXED, '--out-dir', outDir], { cwd: base, scriptPath });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain('已生成 winget 三文件清单');
      for (const name of ALL_NAMES) expect(r.stdout).toContain(name);

      expect(readdirSync(outDir).sort()).toEqual([...ALL_NAMES].sort());
      const raw = readGenerated(outDir);
      const docs: Record<string, YamlMap> = {
        [VERSION_NAME]: parseYaml(raw[VERSION_NAME]!),
        [LOCALE_NAME]: parseYaml(raw[LOCALE_NAME]!),
        [INSTALLER_NAME]: parseYaml(raw[INSTALLER_NAME]!),
      };
      assertOfficialSchemaContract(docs, '0.1.10-beta.27', SHA_UPPER, 'user');
    },
  );

  it.each(['dir', 'script'] as const)(
    'rejects invalid args via %s symlink with non-zero exit and stderr error instead of silent exit 0',
    (kind) => {
      const { base, scriptPath, linkEntryName } = symlinkedScript(kind);
      expect(scriptPath).not.toBe(realpathSync(scriptPath));
      const r = runCli(['--totally-invalid-args'], { cwd: base, scriptPath });
      expect(r.status).not.toBe(0);
      expect(r.status).not.toBeNull();
      expect(r.stderr).not.toBe('');
      expect(r.stderr).toContain('错误');
      expect(r.stderr).toContain('usage');
      expect(r.stdout).toBe('');
      expect(readdirSync(base)).toEqual([linkEntryName]);
    },
  );

  it('imports via a symlinked module URL without running main() or touching process.exitCode', async () => {
    const { scriptPath } = symlinkedScript('script');
    expect(scriptPath).not.toBe(realpathSync(scriptPath));
    const beforeExitCode = process.exitCode;
    const mod = await import(pathToFileURL(scriptPath).href) as {
      buildWingManifests: (input: { version: string; sha256: string; scope: string }) => Record<string, string>;
    };
    expect(typeof mod.buildWingManifests).toBe('function');
    expect(process.exitCode).toBe(beforeExitCode);
  });
});

describe('winget manifest generator — real NSIS / workflow / license contracts', () => {
  const tauriConf = JSON.parse(readFileSync(join(ROOT, 'packages/desktop/src-tauri/tauri.conf.json'), 'utf8')) as {
    productName: string;
    bundle: { targets: string[]; windows: { nsis?: { installMode?: string } } };
  };
  const offlineConf = JSON.parse(readFileSync(join(ROOT, 'packages/desktop/src-tauri/tauri.windows-offline.conf.json'), 'utf8')) as {
    bundle?: { windows?: { nsis?: { installMode?: string } } };
  };
  const releaseYml = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');
  const releaseVerifyYml = readFileSync(join(ROOT, '.github/workflows/release-verify.yml'), 'utf8');
  const prepareArtifacts = readFileSync(join(ROOT, 'scripts/prepare-release-artifacts.mjs'), 'utf8');
  const homebrewScript = readFileSync(join(ROOT, 'scripts/gen-homebrew-cask.mjs'), 'utf8');

  it('derives Scope from real NSIS installMode (currentUser -> user) and corroborates HKCU per-user install', () => {
    expect(tauriConf.bundle.windows.nsis?.installMode).toBe('currentUser');
    expect(offlineConf.bundle?.windows?.nsis?.installMode).toBeUndefined();
    expect(releaseVerifyYml).toContain('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall');
    expect(releaseVerifyYml).toContain('$env:LOCALAPPDATA\\PathBlender');

    const base = tempDir();
    const r = runCli(['0.1.10', SHA_LOWER, '--out-dir', base]);
    expect(r.status).toBe(0);
    const entry = asMap(asList(parseYaml(readGenerated(base)[INSTALLER_NAME]!).Installers)[0]);
    expect(entry.Scope).toBe('user');
  });

  it('matches real NSIS installer type, target, asset naming and online (non-offline) release asset', () => {
    expect(tauriConf.productName).toBe('PathBlender');
    expect(tauriConf.bundle.targets).toContain('nsis');
    expect(releaseYml).toContain('run: cd packages/desktop && npx tauri build --bundles nsis');
    expect(releaseYml).toContain('PathBlender_${V}_x64-setup.exe');
    expect(releaseYml).toContain('PathBlender_${V}_x64-offline-setup.exe');
    expect(prepareArtifacts).toContain("const win = one('windows', '-setup.exe');");
    expect(prepareArtifacts).toContain('windows: { nsis: basename(win)');
    expect(releaseVerifyYml).toContain('WANT="PathBlender_${VER}_x64-setup.exe"');

    for (const version of ['0.1.10', '0.1.10-beta.27']) {
      const base = tempDir();
      expect(runCli([version, SHA_LOWER, '--out-dir', base]).status).toBe(0);
      const entry = asMap(asList(parseYaml(readGenerated(base)[INSTALLER_NAME]!).Installers)[0]);
      expect(entry.InstallerType).toBe('nullsoft');
      expect(entry.Architecture).toBe('x64');
      expect(entry.InstallerUrl).toBe(`https://github.com/LYT259/pathblender/releases/download/v${version}/PathBlender_${version}_x64-setup.exe`);
      expect(entry.InstallerUrl).not.toContain('offline');
    }
  });

  it('matches Silent switch to the exact Start-Process ArgumentList used by release-verify.yml', () => {
    const matches = [...releaseVerifyYml.matchAll(/Start-Process -FilePath \$setup\.FullName -ArgumentList "([^"]+)"/g)].map((m) => m[1]);
    expect(matches.length).toBeGreaterThanOrEqual(2);
    const base = tempDir();
    expect(runCli(['0.1.10', SHA_LOWER, '--out-dir', base]).status).toBe(0);
    const switches = asMap(asMap(asList(parseYaml(readGenerated(base)[INSTALLER_NAME]!).Installers)[0]).InstallerSwitches);
    for (const arg of matches) expect(arg).toBe(switches.Silent);
  });

  it('grounds Publisher, PackageName, PackageUrl, License and LicenseUrl in repository facts', () => {
    const licenseText = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
    expect(licenseText).toContain('Apache License');
    expect(licenseText).toContain('Version 2.0');
    expect(homebrewScript).toContain('homepage "https://github.com/LYT259/pathblender"');
    expect(homebrewScript).toContain('desc "Free, open-source FRC autonomous path viewer"');

    const base = tempDir();
    expect(runCli(['0.1.10', SHA_LOWER, '--out-dir', base]).status).toBe(0);
    const locale = parseYaml(readGenerated(base)[LOCALE_NAME]!);
    const pkgUrl = asStr(locale.PackageUrl);
    const u = new URL(pkgUrl);
    expect(u.hostname).toBe('github.com');
    const segments = u.pathname.split('/');
    expect(segments[1]).toBe(asStr(locale.Publisher));
    expect((segments[2] ?? '').toLowerCase()).toBe(asStr(locale.PackageName).toLowerCase());
    expect(locale.LicenseUrl).toBe(`${pkgUrl}/blob/v0.1.10/LICENSE`);
  });
});

describe('winget manifest generator — privacy, honesty and source side-effect boundaries', () => {
  it('emits no personal email, local absolute paths or unverified validation claims', () => {
    const base = tempDir();
    expect(runCli(['0.1.10-beta.27', SHA_LOWER, '--out-dir', base]).status).toBe(0);
    const raw = readGenerated(base);
    const expectedSchema: Record<string, string> = {
      [VERSION_NAME]: SCHEMA_URLS.version,
      [LOCALE_NAME]: SCHEMA_URLS.defaultLocale,
      [INSTALLER_NAME]: SCHEMA_URLS.installer,
    };
    for (const [name, content] of Object.entries(raw)) {
      expect(content).not.toMatch(/\/Users\//);
      expect(content).not.toMatch(/\/home\//);
      expect(content).not.toMatch(/\/tmp\//);
      expect(content).not.toMatch(/[A-Za-z]:\\/);
      expect(content).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      expect(content).not.toMatch(/Validated with winget|winget validate: (OK|PASS)|已通过 winget validate/);
      expect(content.split('\n')[0]).toBe(`# yaml-language-server: $schema=${expectedSchema[name]}`);
      expect(content).toContain('# winget validate has NOT been run on Windows for this manifest.');
      expect(content).toContain('microsoft/winget-pkgs');
    }
  });

  it('generator source never invokes git, child processes, network modules or fetch', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    expect(src).not.toMatch(/node:(child_process|http|https|net|dgram|tls)/);
    expect(src).not.toMatch(/\b(fetch|execSync|execFileSync|spawnSync|spawn|execFile)\s*\(/);
    expect(src).not.toMatch(/GITHUB_ENV/);
    expect(src).not.toMatch(/microsoft\/winget-pkgs\/pull/);
  });
});
