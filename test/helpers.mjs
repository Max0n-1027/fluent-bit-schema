import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import YAML from 'yaml';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

export const VERSION = readFileSync(join(ROOT, 'data', 'fluent-bit.version'), 'utf8').trim();
export const SCHEMA = readJson('fluent-bit.schema.json');
export const OVERRIDES = readJson('data/overrides.ja.json');

// プラグインの構成は OS で異なるため、data/ には OS ごとの `fluent-bit -J` の出力がある
const pluginsFile = (pf) => `data/fluent-bit-${VERSION}-${pf}.plugins.json`;
export const PLATFORMS = readdirSync(join(ROOT, 'data'))
  .map((f) => new RegExp(`^fluent-bit-${VERSION.replace(/\./g, '\\.')}-([a-z0-9]+)\\.plugins\\.json$`).exec(f)?.[1])
  .filter(Boolean).sort();
export const PLUGINS_BY_PLATFORM = Object.fromEntries(PLATFORMS.map((pf) => [pf, readJson(pluginsFile(pf))]));

/** テストを実行している OS（＝ FLUENT_BIT で実行する Fluent Bit の OS）。FLUENT_BIT_PLATFORM で上書き可 */
export const PLATFORM = process.env.FLUENT_BIT_PLATFORM
  || ({ win32: 'windows', darwin: 'macos' }[process.platform] ?? process.platform);
/** 実行中の OS の `fluent-bit -J` の出力（データがない OS では null） */
export const PLUGINS = existsSync(join(ROOT, pluginsFile(PLATFORM))) ? PLUGINS_BY_PLATFORM[PLATFORM] : null;

const keysOf = (plugin) => new Set(Object.values(plugin?.properties ?? {}).flat().map((o) => o.name.toLowerCase()));

/**
 * 実行中の OS の Fluent Bit では使えないプロパティか。
 * 他の OS の -J にだけ出るもの（tail の inotify_watcher など）と、-J にはどの OS でも出るが
 * Windows 版でしか使えない *.windows.*（tls.windows.certstore_name など）
 */
export function isForeignKey(kind, pluginName, key) {
  if (/(^|\.)windows\./.test(key) && PLATFORM !== 'windows') return true;
  const here = keysOf(PLUGINS?.[kind]?.find((p) => p.name === pluginName));
  if (here.has(key)) return false;
  return PLATFORMS.some((pf) => pf !== PLATFORM
    && keysOf(PLUGINS_BY_PLATFORM[pf][kind]?.find((p) => p.name === pluginName)).has(key));
}

/** 実行中の OS の Fluent Bit にあるプラグインか */
export const hasPlugin = (kind, name) => (PLUGINS?.[kind] ?? []).some((p) => p.name === name);

export function compileSchema(options = {}) {
  const ajv = new Ajv({ allErrors: true, strict: false, ...options });
  return ajv.compile(SCHEMA);
}

/** YAML を 1.2（既定）と 1.1（on/off が真偽値になる）の両方で読む */
export function parseYamlVariants(text) {
  return [
    ['1.2', YAML.parse(text, { version: '1.2' })],
    ['1.1', YAML.parse(text, { version: '1.1' })],
  ];
}

export const EXAMPLES_DIR = join(ROOT, 'examples');

/**
 * examples/<kind>/*.yaml を読み、先頭コメントのメタ情報を返す。
 *   # expect-error: <instancePath の前方一致。ルートは (root)>
 *   # fluent-bit: dry-run-error | runtime-error | accepted | not-checked
 *   # platform: linux | windows   （その OS の Fluent Bit でだけ実機確認する。スキーマの検証は常に行う）
 */
export function loadExamples(kind) {
  const dir = join(ROOT, 'examples', kind);
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((file) => {
      const path = join(dir, file);
      const text = readFileSync(path, 'utf8');
      const meta = {};
      for (const m of text.matchAll(/^#\s*(expect-error|fluent-bit|platform):\s*(\S+)/gm)) meta[m[1]] = m[2];
      return { file, path, text, meta };
    });
}

export const FLUENT_BIT = process.env.FLUENT_BIT;

/**
 * fluent-bit を実行する。timeoutMs を過ぎたら SIGKILL で止める（常駐する設定の起動確認用）。
 * @returns {Promise<{code: number|null, out: string, errors: string[], timedOut: boolean}>}
 */
export function runFluentBit(args, { timeoutMs = 20000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    // AWS 系プラグインが EC2 メタデータ (169.254.169.254) へ認証情報を探しに行かないようダミーの認証情報を渡す
    const env = { ...process.env, AWS_ACCESS_KEY_ID: 'dummy-access-key-for-test', AWS_SECRET_ACCESS_KEY: 'dummy-secret-for-test' };
    const child = spawn(FLUENT_BIT, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const errors = out.split('\n').filter((l) => /\[\s*error\]/.test(l));
      // プラグインの初期化失敗（必須項目の欠落など）。接続失敗などの実行時エラーとは区別する
      const initErrors = errors.filter((l) => /initiali[sz]|is missing|not (set|defined|provided)|required/i.test(l));
      resolve({ code, out, errors, initErrors, timedOut });
    });
  });
}

export const dryRun = (file, opts) => runFluentBit(['-c', file, '--dry-run'], opts);

/** 起動して ms ミリ秒動かし、出力された [error] 行を返す */
export const startBriefly = (file, ms = 2500, opts = {}) => runFluentBit(['-c', file], { ...opts, timeoutMs: ms });

/** 並列数を制限して実行する */
export async function pool(items, size, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}

/**
 * スキーマの if/then から、プラグインごとに許可されたプロパティを取り出す（未知のプロパティを拒否するものだけ）。
 * @param {'input'|'filter'|'output'|'processor'|'custom'} definition
 * @returns {{name: string, keys: string[], multi: Set<string>}[]}
 */
export function allowedProperties(definition) {
  const out = [];
  for (const branch of SCHEMA.definitions[definition].allOf) {
    const name = branch.if?.properties?.name?.const;
    if (!name || branch.then.additionalProperties !== false) continue;
    // 複数指定できるプロパティは type に "array" を含み items を持つ
    const multi = new Set(Object.entries(branch.then.properties)
      .filter(([, s]) => s && typeof s === 'object' && s.items !== undefined)
      .map(([k]) => k));
    const keys = Object.keys(branch.then.properties).filter((k) => !['name', 'processors', 'condition'].includes(k));
    out.push({ name, keys, multi });
  }
  return out;
}
