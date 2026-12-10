// Fluent Bit 実機とスキーマの整合性テスト。
// FLUENT_BIT 環境変数に fluent-bit の実行ファイル（またはラッパー）を指定したときだけ実行する。
//
//   FLUENT_BIT=/opt/fluent-bit/bin/fluent-bit npm test
//
// プラグインの構成は OS で異なるため、実行中の OS の Fluent Bit にないプラグイン・プロパティ
// （Linux での winevtlog や tls.windows.*、Windows での systemd など）は確認の対象から外す。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import {
  PLUGINS, PLATFORM, OVERRIDES, FLUENT_BIT, EXAMPLES_DIR, loadExamples, dryRun, startBriefly, pool,
  allowedProperties, isForeignKey, hasPlugin,
} from './helpers.mjs';

const skip = !FLUENT_BIT ? 'FLUENT_BIT が未設定のためスキップ'
  : !PLUGINS ? `${PLATFORM} 版の data/fluent-bit-*-${PLATFORM}.plugins.json がないためスキップ（npm run probe で作成）`
    : false;
const CONCURRENCY = 8;

const tmp = mkdtempSync(join(tmpdir(), 'fb-schema-test-'));
mkdirSync(join(tmp, 'out'));
writeFileSync(join(tmp, 'app.log'), '{"log":"hello"}\n');
writeFileSync(join(tmp, 'empty.log'), '');
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));

let seq = 0;
function writeConfig(config) {
  const file = join(tmp, `case-${seq++}.yaml`);
  writeFileSync(file, YAML.stringify(config));
  return file;
}

const showErrors = (res) => (res.errors.length ? res.errors : res.out.split('\n').slice(-5)).join('\n');

// サンプルは examples/ を作業ディレクトリにして実行する（env の file:// の相対パスなどの基準）
const forThisPlatform = (ex) => !ex.meta.platform || ex.meta.platform === PLATFORM;
const dryRunExample = (ex) => dryRun(ex.path, { cwd: EXAMPLES_DIR });
const startExample = (ex) => startBriefly(ex.path, undefined, { cwd: EXAMPLES_DIR });

// ---------------------------------------------------------------------------
// サンプル
// ---------------------------------------------------------------------------

test('valid のサンプルはすべて fluent-bit --dry-run を通る', { skip }, async () => {
  const examples = loadExamples('valid').filter(forThisPlatform);
  const results = await pool(examples, CONCURRENCY, dryRunExample);
  const failures = examples
    .map((ex, i) => [ex, results[i]])
    .filter(([, r]) => r.code !== 0 || r.errors.length)
    .map(([ex, r]) => `${ex.file}:\n${showErrors(r)}`);
  assert.deepEqual(failures, []);
});

test('invalid のサンプルは先頭コメントに書いた通りの挙動を Fluent Bit が示す', { skip }, async () => {
  const examples = loadExamples('invalid').filter(forThisPlatform);
  const failures = [];
  await pool(examples, CONCURRENCY, async (ex) => {
    const expected = ex.meta['fluent-bit'];
    if (!expected) { failures.push(`${ex.file}: "# fluent-bit: ..." がない`); return; }
    const dry = await dryRunExample(ex);
    const dryFailed = dry.code !== 0 || dry.errors.length > 0;
    if (expected === 'dry-run-error') {
      if (!dryFailed) failures.push(`${ex.file}: dry-run でエラーになるはずが成功した`);
      return;
    }
    if (dryFailed) { failures.push(`${ex.file}: dry-run が失敗した (期待: ${expected})\n${showErrors(dry)}`); return; }
    if (expected === 'not-checked') return;
    const run = await startExample(ex);
    if (expected === 'runtime-error' && run.errors.length === 0) failures.push(`${ex.file}: 起動時にエラーになるはずがならなかった`);
    if (expected === 'accepted' && run.errors.length > 0) failures.push(`${ex.file}: 受け付けられるはずがエラーになった\n${showErrors(run)}`);
  });
  assert.deepEqual(failures, []);
});

// ---------------------------------------------------------------------------
// スキーマが許可するプロパティを Fluent Bit が受け付けるか
// ---------------------------------------------------------------------------

const typeOf = new Map(); // "kind/plugin/key" -> fluent-bit type
for (const kind of ['inputs', 'filters', 'outputs', 'processors', 'customs']) {
  for (const p of PLUGINS[kind] ?? []) {
    for (const o of Object.values(p.properties).flat()) {
      const k = `${kind}/${p.name}/${o.name.toLowerCase()}`;
      if (!typeOf.has(k)) typeOf.set(k, o);
    }
  }
}
const extraTypes = {
  'storage.total_limit_size': 'size', workers: 'integer',
  ...Object.fromEntries(Object.entries(OVERRIDES.extraProperties.httpServerInputs)
    .map(([k, v]) => [k, { bool: 'boolean', int: 'integer', size: 'size', dur: 'time', str: 'string' }[v.type]])),
};

// dry-run でも値が検査される共通オプションには妥当な値を入れる
const SPECIAL_VALUES = {
  log_level: 'info', 'storage.type': 'memory', 'rate_gate.resume_ratio': '0.5', tag: 'probe',
  match: '*', match_regex: '.*', retry_limit: '1', 'net.dns.mode': 'UDP', 'net.dns.resolver': 'LEGACY',
  'tls.min_version': 'TLSv1.2', 'tls.max_version': 'TLSv1.3', 'oauth2.validate': 'false',
};

function sampleValue(kind, plugin, key) {
  if (key in SPECIAL_VALUES) return SPECIAL_VALUES[key];
  const o = typeOf.get(`${kind}/${plugin}/${key}`);
  if (o?.default != null && !/^\(.*\)$/.test(o.default)) return String(o.default);
  switch (o?.type ?? extraTypes[key]) {
    case 'boolean': return 'off';
    case 'integer': return '1';
    case 'double': return '1.0';
    case 'size': return '1k';
    case 'time': return '1s';
    default: return 'a b c d';
  }
}

const PROCESSOR_SIGNAL = {
  labels: 'metrics', metrics_selector: 'metrics', cumulative_to_delta: 'metrics', tda: 'metrics',
  sampling: 'traces',
};

function configWith(kind, plugin, props) {
  const item = { name: plugin, ...props };
  switch (kind) {
    case 'inputs':
      return { pipeline: { inputs: [item], outputs: [{ name: 'null', match: '*' }] } };
    case 'filters':
      return { pipeline: { inputs: [{ name: 'dummy', samples: 1 }], filters: [item], outputs: [{ name: 'null', match: '*' }] } };
    case 'outputs':
      // レコードを流さない（外部サービスへ送信しようとしてエラーになるのを避ける）
      return { pipeline: { inputs: [{ name: 'tail', path: join(tmp, 'empty.log') }], outputs: [item] } };
    case 'processors': {
      const signal = PROCESSOR_SIGNAL[plugin] ?? 'logs';
      const input = signal === 'logs' ? { name: 'dummy', samples: 1 } : signal === 'metrics' ? { name: 'fluentbit_metrics', scrape_interval: 1 } : { name: 'dummy', samples: 1 };
      return { pipeline: { inputs: [{ ...input, processors: { [signal]: [item] } }], outputs: [{ name: 'null', match: '*' }] } };
    }
    case 'customs':
      return { customs: [item], pipeline: { inputs: [{ name: 'dummy', samples: 1 }], outputs: [{ name: 'null', match: '*' }] } };
    default:
      throw new Error(kind);
  }
}

const KIND_DEFINITION = { inputs: 'input', filters: 'filter', outputs: 'output', customs: 'custom', processors: 'processor' };

for (const [kind, definition] of Object.entries(KIND_DEFINITION)) {
  test(`${kind}: スキーマが許可する全プロパティ（複数値はリスト）を fluent-bit --dry-run が受け付ける`, { skip }, async () => {
    const cases = allowedProperties(definition)
      .filter(({ name }) => hasPlugin(kind, name))
      .map((c) => ({ ...c, keys: c.keys.filter((k) => !isForeignKey(kind, c.name, k)) }));
    assert.ok(cases.length > 0);
    const failures = [];
    await pool(cases, CONCURRENCY, async ({ name, keys, multi }) => {
      const props = {};
      for (const key of keys) {
        const v = sampleValue(kind, name, key);
        props[key] = multi.has(key) ? [v, v] : v;
      }
      if (kind === 'filters' || kind === 'outputs') props.match = '*';
      const res = await dryRun(writeConfig(configWith(kind, name, props)));
      const bad = res.errors.filter((l) => /unknown configuration property|is set \d+ times|could not configure/.test(l));
      if (bad.length) failures.push(`${name}:\n${bad.join('\n')}`);
    });
    assert.deepEqual(failures, []);
  });
}

// ---------------------------------------------------------------------------
// 値を厳密に制限している列挙が実機と一致するか
// ---------------------------------------------------------------------------

const ENUM_TEMPLATES = {
  'outputs/stdout': () => ({}),
  'outputs/file': () => ({ path: join(tmp, 'out') }),
  'inputs/tail': () => ({ path: join(tmp, 'app.log'), db: join(tmp, `tail-${seq}.db`), read_from_head: true }),
  'filters/grep': () => ({ match: '*', regex: 'message dummy' }),
  'filters/nest': (prop, value) => (String(value).toLowerCase() === 'lift'
    ? { match: '*', nested_under: 'n' }
    : { match: '*', wildcard: 'mess*', nest_under: 'n' }),
  'filters/multiline': () => ({ match: '*', 'multiline.parser': 'docker', 'multiline.key_content': 'log' }),
  'processors/content_modifier': (prop, value) => {
    if (prop === 'converted_type') return { action: 'convert', key: 'message' };
    return {
      insert: { key: 'k', value: 'v' }, upsert: { key: 'k', value: 'v' }, delete: { key: 'message' },
      hash: { key: 'message' }, rename: { key: 'message', value: 'msg' },
      extract: { key: 'message', pattern: '^(?<word>\\w+)' }, convert: { key: 'message', converted_type: 'string' },
    }[value] ?? { key: 'message' };
  },
};

function strictEnums() {
  const out = [];
  for (const [kind, plugins] of Object.entries(OVERRIDES.plugins)) {
    for (const [name, def] of Object.entries(plugins)) {
      for (const [prop, o] of Object.entries(def.properties)) {
        if (o.strictEnum) out.push({ kind, name, prop, values: o.enum });
      }
    }
  }
  return out;
}

function enumConfig({ kind, name, prop }, value) {
  const template = ENUM_TEMPLATES[`${kind}/${name}`];
  if (!template) throw new Error(`ENUM_TEMPLATES に ${kind}/${name} がない`);
  const props = { ...template(prop, value), [prop]: value };
  if (kind === 'outputs') {
    return { pipeline: { inputs: [{ name: 'dummy', samples: 1 }], outputs: [{ match: '*', name, ...props }] } };
  }
  return configWith(kind, name, props);
}

test('strictEnum の値はすべて Fluent Bit で有効、それ以外の値はエラーになる', { skip }, async () => {
  const cases = strictEnums().filter((e) => hasPlugin(e.kind, e.name) && !isForeignKey(e.kind, e.name, e.prop)).flatMap((e) => [
    ...e.values.map((value) => ({ ...e, value, expectError: false })),
    { ...e, value: 'zz_invalid_value', expectError: true },
  ]);
  const failures = [];
  await pool(cases, CONCURRENCY, async (c) => {
    const res = await startBriefly(writeConfig(enumConfig(c, c.value)));
    const hasError = res.errors.length > 0;
    if (hasError !== c.expectError) {
      failures.push(`${c.kind}/${c.name}.${c.prop}=${c.value}: ${c.expectError ? 'エラーにならなかった' : `エラーになった\n${showErrors(res)}`}`);
    }
  });
  assert.deepEqual(failures, []);
});

// ---------------------------------------------------------------------------
// 必須項目: 省略すると Fluent Bit が起動時にエラーを出すか
// ---------------------------------------------------------------------------

const REQUIRED_CASES = {
  'inputs/tail': { path: join(tmp, 'app.log') },
  'inputs/netif': { interface: 'lo' },
  'inputs/exec': { command: 'echo hello', oneshot: true },
  'filters/parser': { match: '*', key_name: 'message', parser: 'json' },
  'filters/lua': { match: '*', call: 'cb', code: 'function cb(tag, ts, record) return 0, ts, record end' },
  'filters/log_to_metrics': { match: '*', metric_mode: 'counter', metric_name: 'n', metric_description: 'd', tag: 'm' },
  'outputs/s3': { match: '*', bucket: 'b', region: 'us-east-1' },
  'outputs/cloudwatch_logs': { match: '*', region: 'us-east-1', log_group_name: 'g', log_stream_prefix: 'p' },
  'outputs/kinesis_firehose': { match: '*', region: 'us-east-1', delivery_stream: 's' },
  'outputs/kinesis_streams': { match: '*', region: 'us-east-1', stream: 's' },
  'outputs/kafka': { match: '*', brokers: '127.0.0.1:9092' },
  'outputs/datadog': { match: '*', apikey: 'k' },
  'outputs/azure_blob': { match: '*', account_name: 'a', container_name: 'c', shared_key: 'a2V5' },
  'processors/content_modifier': { action: 'insert', key: 'k', value: 'v' },
  'processors/sql': { query: 'SELECT * FROM STREAM;' },
  'processors/sampling': { type: 'probabilistic', sampling_settings: { sampling_percentage: 50 } },
};

function requiredConfig(kind, name, props) {
  const config = configWith(kind, name, props);
  if (kind === 'filters' && name === 'parser') config.parsers = [{ name: 'json', format: 'json' }];
  return config;
}

test('required の項目は省略すると初期化に失敗する（すべて指定すれば初期化に成功する）', { skip }, async () => {
  const cases = [];
  for (const [kind, plugins] of Object.entries(OVERRIDES.plugins)) {
    for (const [name, def] of Object.entries(plugins)) {
      if (!def.required || !hasPlugin(kind, name)) continue;
      const full = REQUIRED_CASES[`${kind}/${name}`];
      assert.ok(full, `REQUIRED_CASES に ${kind}/${name} がない`);
      cases.push({ kind, name, omit: null, props: full });
      for (const key of def.required) {
        const props = { ...full };
        delete props[key];
        cases.push({ kind, name, omit: key, props });
      }
    }
  }
  const failures = [];
  await pool(cases, CONCURRENCY, async (c) => {
    const res = await startBriefly(writeConfig(requiredConfig(c.kind, c.name, c.props)));
    const hasError = res.initErrors.length > 0;
    if (c.omit === null && hasError) failures.push(`${c.kind}/${c.name}: 必須項目をすべて指定しても初期化に失敗\n${showErrors(res)}`);
    if (c.omit !== null && !hasError) failures.push(`${c.kind}/${c.name}: ${c.omit} を省略しても初期化に失敗しない\n${showErrors(res)}`);
  });
  assert.deepEqual(failures, []);
});

// ---------------------------------------------------------------------------
// service の列挙値
// ---------------------------------------------------------------------------

test('service の strictEnum の値はすべて Fluent Bit で有効、それ以外の値はエラーになる', { skip }, async () => {
  const cases = Object.entries(OVERRIDES.service)
    .filter(([, o]) => o.enum && o.strictEnum)
    .flatMap(([key, o]) => [
      ...o.enum.map((value) => ({ key, value, expectError: false })),
      { key, value: 'zz_invalid_value', expectError: true },
    ]);
  assert.ok(cases.length > 0);
  const failures = [];
  await pool(cases, CONCURRENCY, async (c) => {
    const service = { flush: 1, [c.key]: c.value };
    if (c.key.startsWith('storage.')) service['storage.path'] = join(tmp, `storage-${seq}`);
    const config = { service, pipeline: { inputs: [{ name: 'dummy', samples: 1 }], outputs: [{ name: 'null', match: '*' }] } };
    const file = writeConfig(config);
    const dry = await dryRun(file);
    const res = dry.errors.length ? dry : await startBriefly(file);
    const hasError = res.errors.length > 0;
    if (hasError !== c.expectError) {
      failures.push(`service.${c.key}=${c.value}: ${c.expectError ? 'エラーにならなかった' : `エラーになった\n${showErrors(res)}`}`);
    }
  });
  assert.deepEqual(failures, []);
});
