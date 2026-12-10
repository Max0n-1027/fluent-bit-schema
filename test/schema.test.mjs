// スキーマ単体のテスト（Fluent Bit 不要）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { SCHEMA, PLUGINS_BY_PLATFORM, OVERRIDES, compileSchema, loadExamples, parseYamlVariants, allowedProperties } from './helpers.mjs';

const validate = compileSchema();

const summarize = (errors) => errors
  .filter((e) => !['anyOf', 'allOf', 'oneOf', 'if'].includes(e.keyword))
  .slice(0, 5)
  .map((e) => `${e.instancePath || '(root)'} ${e.message}${e.params?.additionalProperty ? ` '${e.params.additionalProperty}'` : ''}`)
  .join('\n  ');

test('スキーマが draft-07 として妥当で strict モードでもコンパイルできる', () => {
  // allowMatchingProperties: tail の parser_ (プレフィックス) と parser_firstline のように両方に当たるキーがあるため
  const ajv = new Ajv({ strict: true, strictTypes: false, strictTuples: false, strictRequired: false, allowMatchingProperties: true });
  assert.equal(ajv.validateSchema(SCHEMA), true, JSON.stringify(ajv.errors));
  ajv.compile(SCHEMA);
});

test('すべての pattern が正規表現として有効（u フラグあり・なしの両方。エディタによって使い分けられるため）', () => {
  const bad = [];
  (function walk(node, path) {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      const patterns = key === 'pattern' && typeof value === 'string' ? [value]
        : key === 'patternProperties' ? Object.keys(value) : [];
      for (const pattern of patterns) {
        for (const flags of ['', 'u']) {
          try { new RegExp(pattern, flags); } catch (err) { bad.push(`${path}/${key} (${flags || 'no flag'}): ${err.message}`); }
        }
      }
      walk(value, `${path}/${key}`);
    }
  })(SCHEMA, '#');
  assert.deepEqual(bad, []);
});

for (const ex of loadExamples('valid')) {
  test(`valid/${ex.file} はスキーマに適合する`, () => {
    for (const [version, doc] of parseYamlVariants(ex.text)) {
      const ok = validate(doc);
      assert.ok(ok, `YAML ${version}:\n  ${ok ? '' : summarize(validate.errors)}`);
    }
  });
}

for (const ex of loadExamples('invalid')) {
  test(`invalid/${ex.file} はスキーマ違反になる`, () => {
    const expected = ex.meta['expect-error'];
    assert.ok(expected, 'ファイル先頭に "# expect-error: <instancePath>" が必要');
    const prefix = expected === '(root)' ? '' : expected;
    for (const [version, doc] of parseYamlVariants(ex.text)) {
      assert.equal(validate(doc), false, `YAML ${version}: エラーにならなかった`);
      const paths = validate.errors.map((e) => e.instancePath);
      assert.ok(
        paths.some((p) => (prefix === '' ? true : p === prefix || p.startsWith(`${prefix}/`))),
        `YAML ${version}: ${expected} 付近のエラーが期待されたが実際は:\n  ${summarize(validate.errors)}`,
      );
    }
  });
}

test('Fluent Bit が示す全プロパティの既定値をスキーマが受け付ける（型定義が厳しすぎないこと）', () => {
  const kinds = { inputs: 'input', filters: 'filter', outputs: 'output' };
  const failures = [];
  for (const [kind, definition] of Object.entries(kinds)) {
    const section = kind;
    const allowed = new Map(allowedProperties(definition).map((c) => [c.name, new Set(c.keys)]));
    // 全 OS 分（同名プラグインは OS ごとに既定値が違うことがあるので、それぞれ確認する）
    for (const [platform, plugins] of Object.entries(PLUGINS_BY_PLATFORM)) for (const plugin of plugins[kind]) {
      const keys = allowed.get(plugin.name);
      // 必須項目はダミー値で埋め、型の検査だけを見る
      const sample = { operation: 'nest', rule: '$key ^value$ new_tag false' };
      const props = Object.fromEntries((OVERRIDES.plugins[kind]?.[plugin.name]?.required ?? []).map((k) => [k, sample[k] ?? 'x']));
      for (const o of Object.values(plugin.properties).flat()) {
        if (o.default === null || o.default === undefined || o.type === 'prefixed string') continue;
        if (/^\(.*\)$/.test(o.default)) continue; // "(5)" のような説明用の表記
        if (keys && !keys.has(o.name.toLowerCase())) continue; // 実機で受け付けないためスキーマから除外したもの
        props[o.name.toLowerCase()] = o.default;
      }
      const item = { name: plugin.name, ...(kind === 'inputs' ? {} : { match: '*' }), ...props };
      const doc = { pipeline: { [section]: [item] } };
      if (!validate(doc)) failures.push(`${platform}: ${kind}/${plugin.name}:\n  ${summarize(validate.errors)}`);
    }
  }
  assert.deepEqual(failures, []);
});

test('未知のプラグイン（外部プラグイン）は任意のプロパティを受け付ける', () => {
  const doc = { pipeline: { inputs: [{ name: 'my_external_plugin', anything: 'goes', nested: { a: 1 } }] } };
  assert.ok(validate(doc), summarize(validate.errors ?? []));
});

test('既知のプラグインの未知プロパティはエラーになる', () => {
  const doc = { pipeline: { outputs: [{ name: 'stdout', match: '*', formatt: 'json' }] } };
  assert.equal(validate(doc), false);
});

test('環境変数参照はどの型のプロパティにも書ける', () => {
  const doc = {
    service: { flush: '${FLUSH}', http_port: '${PORT:-2020}', http_server: '${HTTP}' },
    pipeline: {
      inputs: [{ name: 'tail', path: '${LOG_PATH}', mem_buf_limit: '${BUF}', refresh_interval: '${R}' }],
      outputs: [{ name: 'stdout', match: '*', format: '${FMT}' }],
    },
  };
  assert.ok(validate(doc), summarize(validate.errors ?? []));
});
