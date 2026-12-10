#!/usr/bin/env node
// Fluent Bit YAML 設定ファイル用 JSON Schema を生成する。
//
//   npm run generate
//
// 入力:
//   data/fluent-bit.version                             対象の Fluent Bit バージョン
//   data/fluent-bit-<version>-<platform>.plugins.json   `fluent-bit -J` の出力（プロパティの存在と型の正）
//   data/fluent-bit-<version>-<platform>.probe.json     `--dry-run` で調べた挙動（scripts/probe-fluent-bit.mjs）
//     <platform> は linux / windows など。プラグインの構成が OS で異なるため、全 OS 分を合わせて
//     1 つのスキーマにする（一部の OS にしかないプラグイン・プロパティは説明にその旨を書く）
//   data/overrides.ja.json                   日本語の説明・補完候補・必須項目（手書き）
// 出力:
//   fluent-bit.schema.json

import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

const VERSION = readFileSync(join(ROOT, 'data', 'fluent-bit.version'), 'utf8').trim();
const OV = readJson('data/overrides.ja.json');
const OUT = join(ROOT, 'fluent-bit.schema.json');
const SCHEMA_ID = 'https://raw.githubusercontent.com/Max0n-1027/fluent-bit-schema/main/fluent-bit.schema.json';

const warnings = [];
const warn = (msg) => { if (!warnings.includes(msg)) warnings.push(msg); };

// ---------------------------------------------------------------------------
// OS ごとのデータを読み、プラグイン定義を合わせる
// ---------------------------------------------------------------------------

const KINDS = ['inputs', 'filters', 'outputs', 'processors', 'customs'];
const PLATFORM_LABEL = { linux: 'Linux', windows: 'Windows', macos: 'macOS' };
const DATA_FILE = new RegExp(`^fluent-bit-${VERSION.replace(/\./g, '\\.')}-([a-z0-9]+)\\.plugins\\.json$`);
const PLATFORMS = readdirSync(join(ROOT, 'data')).map((f) => DATA_FILE.exec(f)?.[1]).filter(Boolean).sort();
if (PLATFORMS.length === 0) throw new Error(`data/fluent-bit-${VERSION}-<platform>.plugins.json がない（npm run probe で作成）`);
const DATA = Object.fromEntries(PLATFORMS.map((pf) => [pf, {
  plugins: readJson(`data/fluent-bit-${VERSION}-${pf}.plugins.json`),
  probe: readJson(`data/fluent-bit-${VERSION}-${pf}.probe.json`),
}]));

/** 一部の OS にしかないものに付ける注記。全 OS にあれば空文字 */
function platformNote(platforms, among = PLATFORMS) {
  const list = among.filter((pf) => platforms.has(pf));
  return list.length < among.length ? `（${list.map((pf) => PLATFORM_LABEL[pf] ?? pf).join(' / ')} のみ）` : '';
}

/**
 * 全 OS のプラグイン定義を合わせる。
 * 返す各プラグインは -J と同じ形（name, description, properties: {group: options[]}）に
 * platforms（そのプラグインがある OS）と keyPlatforms（プロパティ名 → それがある OS）を加えたもの。
 */
function mergePlugins(kind) {
  const byName = new Map();
  for (const pf of PLATFORMS) {
    for (const p of DATA[pf].plugins[kind] ?? []) {
      let m = byName.get(p.name);
      if (!m) {
        m = { name: p.name, description: p.description, properties: {}, platforms: new Set(), keyPlatforms: new Map(), types: new Map() };
        byName.set(p.name, m);
      }
      m.platforms.add(pf);
      for (const [group, opts] of Object.entries(p.properties ?? {})) {
        const dst = (m.properties[group] ??= []);
        for (const o of opts) {
          const key = o.name.toLowerCase();
          if (!m.keyPlatforms.has(key)) m.keyPlatforms.set(key, new Set());
          m.keyPlatforms.get(key).add(pf);
          if (m.types.has(key) && m.types.get(key) !== o.type) warn(`${kind}/${p.name}.${key}: OS によって型が違う (${m.types.get(key)} / ${o.type})`);
          m.types.set(key, o.type);
          if (!dst.some((x) => x.name.toLowerCase() === key)) dst.push(o);
        }
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const PLUGINS = Object.fromEntries(KINDS.map((kind) => [kind, mergePlugins(kind)]));

/** 未知のプロパティを拒否するか（そのプラグインがあるすべての OS で拒否する場合のみ） */
function isStrict(kind, plugin) {
  const results = [...plugin.platforms].map((pf) => DATA[pf].probe.strict[kind]?.includes(plugin.name) ?? false);
  if (new Set(results).size > 1) warn(`${kind}/${plugin.name}: 未知のプロパティの扱いが OS によって違う`);
  return results.every(Boolean);
}

/** リストで複数指定できるプロパティ（いずれかの OS で可能なもの） */
function multiOf(kind, name) {
  const lists = PLATFORMS.filter((pf) => DATA[pf].plugins[kind]?.some((p) => p.name === name))
    .map((pf) => DATA[pf].probe.multi[kind]?.[name] ?? []);
  const union = [...new Set(lists.flat())];
  if (lists.some((l) => l.length !== union.length)) warn(`${kind}/${name}: 複数指定できるプロパティが OS によって違う`);
  return union;
}

// ---------------------------------------------------------------------------
// ソースコード (v5.2.1) から確認したキー一覧
// ---------------------------------------------------------------------------

// src/flb_config.c の service_configs と flb_config.h の定義（大文字小文字は区別しない）
const SERVICE_KEYS = [
  'coro_stack_size', 'daemon', 'dns.mode', 'dns.prefer_ipv4', 'dns.prefer_ipv6', 'dns.resolver',
  'enable_chunk_trace', 'flush', 'flush.adaptive', 'flush.adaptive.down_steps',
  'flush.adaptive.high_pressure', 'flush.adaptive.low_pressure', 'flush.adaptive.max_interval',
  'flush.adaptive.medium_pressure', 'flush.adaptive.min_interval', 'flush.adaptive.up_steps',
  'grace', 'hc_errors_count', 'hc_period', 'hc_retry_failure_count', 'health_check', 'hot_reload',
  'hot_reload.ensure_thread_safety', 'hot_reload.timeout', 'http_client.max_header_count',
  'http_client.max_header_size', 'http_client.max_response_size', 'http_client.max_wire_size',
  'http_client.response_timeout', 'http_listen', 'http_port', 'http_server',
  'json.convert_nan_to_null', 'json.escape_unicode', 'log_file', 'log_level',
  'multiline_buffer_limit', 'parsers_file', 'plugins_file', 'scheduler.base', 'scheduler.cap',
  'security.fips_mode', 'sp.convert_from_str_to_num', 'storage.backlog.flush_on_shutdown',
  'storage.backlog.mem_limit', 'storage.checksum', 'storage.delete_irrecoverable_chunks',
  'storage.inherit', 'storage.keep.rejected', 'storage.max_chunks_up', 'storage.metrics',
  'storage.path', 'storage.rejected.limit', 'storage.rejected.path', 'storage.sync',
  'storage.trim_files', 'storage.type', 'streams_file', 'windows.maxstdio', 'telemetry',
];

// src/flb_output.c で全出力プラグインに共通して受け付けるが -J に現れないもの
const OUTPUT_GENERIC_EXTRA = ['storage.total_limit_size', 'workers'];

// プロセッサーは --dry-run で多重指定を判定できないため、ソースで FLB_CONFIG_MAP_MULT のものを列挙
const PROCESSOR_MULTI = {
  labels: ['update', 'insert', 'upsert', 'delete', 'hash'],
};

// TLS 関連は -J の network_tls に入出力共通の一覧が出るが、実際に受け付けるのは
// src/flb_input.c / src/flb_output.c の共通処理にあるものだけ（それ以外は --dry-run で unknown property）
const TLS_COMMON = ['tls', 'tls.verify', 'tls.verify_hostname', 'tls.debug', 'tls.ca_file', 'tls.ca_path',
  'tls.crt_file', 'tls.key_file', 'tls.key_passwd', 'tls.crl_file', 'tls.vhost', 'tls.min_version',
  'tls.max_version', 'tls.ciphers'];
const TLS_ALLOWED = {
  inputs: new Set([...TLS_COMMON, 'tls.verify_client_cert']),
  outputs: new Set([...TLS_COMMON, 'tls.proxy.ca_file', 'tls.proxy.ca_path', 'tls.proxy.verify',
    'tls.proxy.verify_hostname', 'tls.windows.certstore_name', 'tls.windows.use_enterprise_store',
    'tls.windows.client_thumbprints']),
};
const EXCLUDE_SHARED = Object.fromEntries(Object.entries(TLS_ALLOWED).map(([kind, allowed]) => [kind, {
  test: (key) => /^tls(\.|$)/.test(key) && !allowed.has(key),
}]));


// ---------------------------------------------------------------------------
// 値の型
// ---------------------------------------------------------------------------

const ref = (name) => ({ $ref: `#/definitions/${name}` });

/** 大文字小文字を区別しない完全一致の正規表現（ECMA-262 にはインラインの i フラグがないため） */
function ciPattern(values) {
  const esc = (ch) => (/[a-z]/i.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return `^\\s*(?:${values.map((v) => [...String(v)].map(esc).join('')).join('|')})\\s*$`;
}

const ENV_PATTERN = '\\$\\{[^}]+\\}';

/** 値の正規表現に「環境変数参照を含む文字列」を加える */
const withEnv = (pattern) => `(?:${pattern})|${ENV_PATTERN}`;

/**
 * 値の型はすべて anyOf を使わずに 1 つのスキーマで表す。
 * `pattern` は文字列にしか作用しないので、type に複数の型を並べれば
 * 「数値そのもの」と「数値を表す文字列」を 1 つのスキーマで表現できる。
 * （anyOf を使うと、エディタのホバーで分岐ごとに空の説明が並んでしまう）
 */

/** 大文字小文字を区別しない列挙。候補は examples で補完に出す */
function ciEnum(values) {
  return { type: 'string', pattern: withEnv(ciPattern(values)), examples: values };
}

const BOOL_WORDS = ['on', 'off', 'true', 'false', 'yes', 'no'];

const VALUE_DEFINITIONS = {
  envVar: {
    $comment: '環境変数参照（${VAR} または ${VAR:-default}）',
    type: 'string',
    pattern: ENV_PATTERN,
  },
  text: {
    $comment: '文字列（YAML 上の数値や真偽値も文字列として扱われる）',
    type: ['string', 'number', 'boolean'],
  },
  boolean: {
    $comment: '真偽値。true / false のほか on / off, yes / no も可（大文字小文字は区別しない）',
    type: ['boolean', 'string'],
    pattern: withEnv(ciPattern(BOOL_WORDS)),
  },
  integer: {
    $comment: '整数',
    type: ['integer', 'string'],
    pattern: withEnv('^\\s*[+-]?[0-9]+\\s*$'),
  },
  number: {
    $comment: '数値（小数可）',
    type: ['number', 'string'],
    pattern: withEnv('^\\s*[+-]?[0-9]+(\\.[0-9]+)?\\s*$'),
  },
  size: {
    $comment: 'サイズ。バイト数、または 32K / 5M / 1G / 512KB / 64MiB のような単位付き表記。一部のプロパティは false で無制限',
    type: ['integer', 'string', 'boolean'],
    not: { const: true },
    pattern: withEnv(`^\\s*-?[0-9]+(\\.[0-9]+)?\\s*([kKmMgGtT][iI]?[bB]?|[bB])?\\s*$|${ciPattern(['false', 'off'])}`),
  },
  duration: {
    $comment: '時間。秒数、または 500ms / 10s / 5m / 1h / 1d のような単位付き表記',
    type: ['number', 'string'],
    minimum: 0,
    pattern: withEnv('^\\s*[0-9]+(\\.[0-9]+)?\\s*(ms|[sSmMhHdD])?\\s*$'),
  },
  logLevel: {
    $comment: 'ログレベル（大文字小文字は区別しない）。trace は FLB_TRACE 付きビルドのみ',
    ...ciEnum(['off', 'error', 'warn', 'warning', 'info', 'debug', 'trace']),
  },
  storageType: {
    $comment: 'バッファの保存方式',
    ...ciEnum(['memory', 'filesystem', 'memrb']),
  },
  any: { $comment: '任意の値' },
};

for (let n = 1; n <= 4; n++) {
  VALUE_DEFINITIONS[`words${n}`] = {
    $comment: `スペース区切りの値（${n} 個以上）`,
    type: n === 1 ? ['string', 'number', 'boolean'] : 'string',
    pattern: withEnv(`^\\s*\\S+${n > 1 ? `(\\s+\\S+){${n - 1},}` : ''}`),
  };
}

/** fluent-bit -J の型名 → スキーマ */
function fromFluentBitType(type) {
  const m = /^space delimited strings \(minimum (\d)\)$/.exec(type);
  if (m) return ref(`words${Math.min(4, Number(m[1]))}`);
  switch (type) {
    case 'string':
    case 'multiple comma delimited strings':
    case 'prefixed string':
      return ref('text');
    case 'boolean': return ref('boolean');
    case 'integer': return ref('integer');
    case 'double': return ref('number');
    case 'size': return ref('size');
    case 'time': return ref('duration');
    case 'variant':
    case 'deprecated':
      return ref('any');
    default:
      warn(`unknown fluent-bit type: ${type}`);
      return ref('any');
  }
}

/** overrides.ja.json の型トークン → スキーマ */
function fromToken(token) {
  const map = {
    str: 'text', bool: 'boolean', int: 'integer', num: 'number', size: 'size', dur: 'duration',
    level: 'logLevel', storage: 'storageType', list: 'text', scalar: 'text', any: 'any',
  };
  if (!map[token]) throw new Error(`unknown type token: ${token}`);
  return ref(map[token]);
}

/**
 * 1 プロパティ分のスキーマを組み立てる。
 * @param {object} o
 * @param {object} o.base         値の型スキーマ
 * @param {string} [o.description]
 * @param {*}      [o.default]
 * @param {string[]} [o.enumValues] 補完候補
 * @param {boolean} [o.strictEnum]  true なら候補以外を拒否
 * @param {boolean} [o.multi]       リストでの複数指定を許可
 * @param {boolean} [o.deprecated]
 */
function property({ base, description, default: def, enumValues, strictEnum, multi, deprecated }) {
  let schema = base;
  if (enumValues?.length) {
    // strictEnum: 候補以外を拒否 / それ以外: 型はそのままで候補を補完に出すだけ
    schema = strictEnum ? ciEnum(enumValues) : { ...(base.$ref ? { allOf: [base] } : base), examples: enumValues };
  }
  if (multi) {
    // 単一値とリストを anyOf を使わずに表す（pattern は文字列、items は配列にだけ作用する）
    const single = schema.$ref ? VALUE_DEFINITIONS[schema.$ref.split('/').pop()] : schema;
    const types = [].concat(single.type ?? ['string', 'number', 'boolean']);
    schema = { ...single, type: [...types, 'array'], items: schema, minItems: 1 };
    delete schema.$comment;
  }
  let desc = description ?? '';
  if (deprecated) desc = `（非推奨）${desc}`;
  if (multi) desc = `${desc}${desc ? ' ' : ''}※ リストで複数指定可`;
  if (desc || def !== undefined) {
    schema = schema.$ref ? { allOf: [schema] } : { ...schema };
    if (desc) schema.description = desc;
    if (def !== undefined && def !== null) schema.default = def;
  }
  return schema;
}

/** 大文字小文字の表記ゆれも含めて必須にする（Fluent Bit はキーの大文字小文字を区別しない） */
function requiredAnyCase(key) {
  const title = key.replace(/(^|[_.])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase());
  const variants = [...new Set([key, key.toUpperCase(), key[0].toUpperCase() + key.slice(1), title])];
  return variants.length === 1
    ? { required: [key] }
    : { anyOf: variants.map((v) => ({ required: [v] })) };
}

// 大文字を含むキーは検証しない（小文字表記が正。classic 形式から移行した設定への配慮）
const UPPERCASE_PASSTHROUGH = { '[A-Z]': true };

// ---------------------------------------------------------------------------
// プラグイン
// ---------------------------------------------------------------------------

const optionsOf = (plugin) => Object.entries(plugin.properties ?? {});

/**
 * プロパティの OS 注記。-J にはどの OS でも tls.windows.* が出るが、実際に使えるのは Windows 版だけ
 * @param {Set<string>} platforms そのプロパティが -J に出る OS
 * @param {string[]} among        比較対象の OS（プラグインがある OS）
 */
function keyNote(key, platforms, among = PLATFORMS) {
  if (/(^|\.)windows\./.test(key)) return among.length === 1 && among[0] === 'windows' ? '' : '（Windows のみ）';
  return platformNote(platforms ?? new Set(among), among);
}

function pluginKeyInfo(plugin) {
  // 名前 → { type, description, default, group }（最初に現れたものを採用）
  const info = new Map();
  for (const [group, opts] of optionsOf(plugin)) {
    for (const o of opts) {
      const key = o.name.toLowerCase();
      if (!info.has(key)) info.set(key, { ...o, key, group });
    }
  }
  return info;
}

/**
 * 種別ごとのプラグイン定義を作る。
 * base: 全プラグイン共通のプロパティ（型と説明）。per-plugin の then で許可する名前を絞る。
 */
function buildKind(kind, { label, extraBaseProps = {}, extraAllowed = () => [], multiFor, requireMatch = false }) {
  const list = PLUGINS[kind] ?? [];
  const ovCommon = OV.common[kind] ?? {};
  const ovPlugins = OV.plugins[kind] ?? {};

  // 共通プロパティ = 各プラグインの options 以外のグループ（global_options / networking / network_tls）
  const shared = new Map();
  const sharedPlatforms = new Map();
  for (const p of list) {
    for (const [group, opts] of optionsOf(p)) {
      if (group === 'options') continue;
      for (const o of opts) {
        const key = o.name.toLowerCase();
        if (EXCLUDE_SHARED[kind]?.test(key)) continue;
        if (!shared.has(key)) shared.set(key, o);
        if (!sharedPlatforms.has(key)) sharedPlatforms.set(key, new Set());
        for (const pf of p.keyPlatforms.get(key)) sharedPlatforms.get(key).add(pf);
      }
    }
  }

  const baseProps = {};
  for (const [key, o] of [...shared].sort(([a], [b]) => a.localeCompare(b))) {
    const ov = ovCommon[key] ?? {};
    let base = fromFluentBitType(o.type);
    if (key === 'log_level') base = ref('logLevel');
    if (key === 'storage.type') base = ref('storageType');
    baseProps[key] = property({
      base,
      description: keyNote(key, sharedPlatforms.get(key)) + (ov.description ?? o.description),
      default: o.default ?? undefined,
      enumValues: ov.enum,
      deprecated: o.type === 'deprecated',
    });
  }
  Object.assign(baseProps, extraBaseProps);

  const names = list.map((p) => p.name).sort();
  baseProps.name = {
    description: `${label}プラグイン名（候補以外の外部プラグイン名も可）`,
    type: 'string',
    examples: names,
  };

  const conditionals = [];
  for (const p of list) {
    const info = pluginKeyInfo(p);
    const ovp = ovPlugins[p.name] ?? {};
    const multi = new Set(multiFor(p.name));
    const then = {
      description: platformNote(p.platforms) + (ovp.description ?? p.description),
      properties: { name: true },
      patternProperties: { ...UPPERCASE_PASSTHROUGH },
    };
    const pluginPlatforms = PLATFORMS.filter((pf) => p.platforms.has(pf));
    const typeConflicts = [];

    for (const [key, o] of info) {
      if (EXCLUDE_SHARED[kind]?.test(key)) continue;
      if (o.type === 'prefixed string') {
        then.patternProperties[`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`] = property({
          base: ref('text'), description: keyNote(key, p.keyPlatforms.get(key), pluginPlatforms) + o.description,
        });
        continue;
      }
      if (shared.has(key) || key in extraBaseProps) {
        if (o.group === 'options' && shared.has(key) && shared.get(key).type !== o.type) typeConflicts.push(key);
        then.properties[key] = true;
        continue;
      }
      const ov = ovp.properties?.[key] ?? {};
      then.properties[key] = property({
        base: fromFluentBitType(o.type),
        description: keyNote(key, p.keyPlatforms.get(key), pluginPlatforms) + (ov.description ?? o.description),
        default: o.default ?? undefined,
        enumValues: ov.enum,
        strictEnum: ov.strictEnum,
        multi: multi.has(key),
        deprecated: o.type === 'deprecated',
      });
    }
    for (const key of extraAllowed(p, info)) then.properties[key] = true;
    if (typeConflicts.length) warn(`${kind}/${p.name}: type differs from shared definition: ${typeConflicts.join(', ')}`);

    for (const key of Object.keys(ovp.properties ?? {})) {
      if (!info.has(key)) warn(`overrides: ${kind}/${p.name}.${key} は Fluent Bit ${VERSION} に存在しないため無視`);
    }

    if (isStrict(kind, p)) then.additionalProperties = false;
    const required = (ovp.required ?? []).filter((key) => {
      const o = info.get(key);
      if (!o) { warn(`overrides: required ${kind}/${p.name}.${key} が存在しない`); return false; }
      if (o.default !== null && o.default !== undefined) { warn(`overrides: required ${kind}/${p.name}.${key} には既定値がある`); return false; }
      return true;
    });
    if (required.length) then.allOf = required.map(requiredAnyCase);

    conditionals.push({
      if: { properties: { name: { const: p.name } }, required: ['name'] },
      then,
    });
  }

  for (const name of Object.keys(ovPlugins)) {
    if (!list.some((p) => p.name === name)) warn(`overrides: ${kind}/${name} は Fluent Bit ${VERSION} に存在しないため無視`);
  }

  const allOf = [
    { type: 'object', properties: baseProps },
    requiredAnyCase('name'),
  ];
  if (requireMatch) {
    allOf.push({
      description: 'match または match_regex が必要',
      anyOf: [...requiredAnyCase('match').anyOf, ...requiredAnyCase('match_regex').anyOf],
    });
  }
  return { allOf: [...allOf, ...conditionals] };
}

function buildDefinitions() {
  const defs = { ...VALUE_DEFINITIONS };

  // ---- processors --------------------------------------------------------
  defs.condition = {
    description: '条件付き処理。条件を満たすレコードにのみプロセッサーを適用する',
    type: 'object',
    additionalProperties: false,
    required: ['rules'],
    properties: {
      op: { description: 'ルール同士の結合方法', enum: ['and', 'or'] },
      rules: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['field', 'op', 'value'],
          properties: {
            field: { type: 'string', description: 'レコードアクセサ（例: $level, $kubernetes[\'namespace_name\']）' },
            op: {
              description: '比較演算子',
              enum: ['eq', 'neq', 'gt', 'lt', 'gte', 'lte', 'regex', 'not_regex', 'in', 'not_in'],
            },
            value: {
              description: '比較値。in / not_in では文字列の配列（数値の配列はエラーになる）',
              type: ['string', 'number', 'boolean', 'null', 'array'],
              items: { type: 'string' },
            },
          },
        },
      },
    },
  };

  const conditionProp = {
    description: '条件付き処理 (4.0+)。modify フィルターでは modify 独自の condition（文字列）',
    anyOf: [ref('condition'), ref('text'), { type: 'array', items: ref('text') }],
  };

  // ネイティブプロセッサー
  const native = buildKind('processors', {
    label: 'プロセッサー',
    extraBaseProps: { condition: conditionProp },
    extraAllowed: () => ['condition'],
    multiFor: (name) => PROCESSOR_MULTI[name] ?? [],
  });
  // フィルターをプロセッサーとして使う場合
  const asFilter = buildKind('filters', {
    label: 'フィルター',
    extraBaseProps: { condition: conditionProp },
    extraAllowed: () => ['condition'],
    multiFor: (name) => multiOf('filters', name),
  });
  const processorNames = [
    ...(PLUGINS.processors ?? []).map((p) => p.name),
    ...(PLUGINS.filters ?? []).map((p) => p.name),
  ].sort();
  native.allOf[0].properties = { ...asFilter.allOf[0].properties, ...native.allOf[0].properties };
  native.allOf[0].properties.name = {
    description: 'プロセッサー名（フィルタープラグイン名も指定可）',
    type: 'string',
    examples: processorNames,
  };
  defs.processor = { allOf: [...native.allOf, ...asFilter.allOf.slice(2)] };

  defs.processors = {
    description: 'インプット / アウトプットに直接付けるプロセッサー（YAML 形式のみ）',
    type: 'object',
    additionalProperties: false,
    patternProperties: { ...UPPERCASE_PASSTHROUGH },
    properties: Object.fromEntries(
      [['logs', 'ログ'], ['metrics', 'メトリクス'], ['traces', 'トレース']].map(([sig, label]) => [sig, {
        description: `${label}に適用するプロセッサーのリスト（記述順に実行）`,
        type: 'array',
        items: ref('processor'),
      }]),
    ),
  };

  // ---- pipeline ----------------------------------------------------------
  const httpServerOauth = Object.fromEntries(
    Object.entries(OV.extraProperties.httpServerInputs).map(([key, o]) => [key, property({
      base: fromToken(o.type), description: o.description, default: o.default, multi: o.multi,
    })]),
  );
  defs.input = buildKind('inputs', {
    label: '入力',
    extraBaseProps: { processors: ref('processors'), ...httpServerOauth },
    extraAllowed: (p, info) => [
      'processors',
      ...([...info.keys()].some((k) => k.startsWith('http_server.')) ? Object.keys(httpServerOauth) : []),
    ],
    multiFor: (name) => multiOf('inputs', name),
  });
  const outputExtra = Object.fromEntries(
    OUTPUT_GENERIC_EXTRA.map((key) => {
      const o = OV.extraProperties.outputs[key];
      return [key, property({ base: fromToken(o.type), description: o.description, default: o.default })];
    }),
  );
  defs.filter = buildKind('filters', {
    label: 'フィルター',
    multiFor: (name) => multiOf('filters', name),
    requireMatch: true,
  });
  defs.output = buildKind('outputs', {
    label: '出力',
    extraBaseProps: { processors: ref('processors'), ...outputExtra },
    extraAllowed: () => ['processors', ...OUTPUT_GENERIC_EXTRA],
    multiFor: (name) => multiOf('outputs', name),
    requireMatch: true,
  });
  defs.custom = buildKind('customs', {
    label: 'カスタム',
    multiFor: (name) => multiOf('customs', name),
  });

  defs.pipeline = {
    description: 'データパイプライン（inputs → filters → outputs）',
    type: 'object',
    additionalProperties: false,
    patternProperties: { ...UPPERCASE_PASSTHROUGH },
    properties: {
      inputs: { description: '入力プラグイン', type: 'array', items: ref('input') },
      filters: { description: 'フィルタープラグイン', type: 'array', items: ref('filter') },
      outputs: { description: '出力プラグイン', type: 'array', items: ref('output') },
    },
  };

  // ---- service -----------------------------------------------------------
  const serviceProps = {};
  for (const key of SERVICE_KEYS) {
    const o = OV.service[key];
    if (key === 'telemetry') continue;
    if (!o) { warn(`service.${key} の説明が overrides.ja.json にない`); serviceProps[key] = ref('text'); continue; }
    serviceProps[key] = property({
      base: o.schema ?? fromToken(o.type ?? 'str'),
      description: o.description,
      default: o.default,
      enumValues: o.enum,
      strictEnum: o.strictEnum,
    });
  }
  for (const key of Object.keys(OV.service)) {
    if (!SERVICE_KEYS.includes(key)) warn(`overrides: service.${key} は Fluent Bit ${VERSION} に存在しないため無視`);
  }
  serviceProps.parsers_file = { ...serviceProps.parsers_file };
  const tagRecords = {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: property({ base: ref('boolean'), description: 'タグ別レコード数メトリクスを有効化する', default: false }),
      max_series: property({ base: ref('integer'), description: '系列数の上限（0 以下で無制限）', default: 500 }),
      max_tag_length: property({ base: ref('integer'), description: 'タグ長の上限（0 以下で無制限）', default: 128 }),
    },
  };
  serviceProps.telemetry = {
    description: 'テレメトリ設定（service で唯一ネストできるキー）',
    type: 'object',
    additionalProperties: false,
    properties: {
      metrics: {
        type: 'object', additionalProperties: false,
        properties: {
          logs: {
            type: 'object', additionalProperties: false,
            properties: { tag_records: tagRecords },
          },
        },
      },
    },
  };
  defs.service = {
    description: 'Fluent Bit 本体のグローバル設定。未知のキーは Fluent Bit では黙って無視されるため、スキーマではエラーにする',
    type: 'object',
    additionalProperties: false,
    patternProperties: { ...UPPERCASE_PASSTHROUGH },
    properties: serviceProps,
  };

  // ---- env ---------------------------------------------------------------
  defs.env = {
    description: '設定内で ${NAME} として参照できる変数',
    anyOf: [
      {
        type: 'object',
        propertyNames: { pattern: '^[A-Za-z_][A-Za-z0-9_]*$' },
        additionalProperties: { type: ['string', 'number', 'boolean'] },
      },
      {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          oneOf: [{ required: ['value'] }, { required: ['uri'] }],
          properties: {
            name: { type: 'string', description: '変数名' },
            value: { type: ['string', 'number', 'boolean'], description: '値（uri と排他）' },
            uri: { type: 'string', description: '値の取得元（例: file:///run/secrets/token）。起動時にファイルが存在しないとエラー' },
            refresh_interval: property({ base: ref('duration'), description: 'uri の再読込間隔（0 で起動時のみ）' }),
          },
        },
      },
    ],
  };

  // ---- parsers (src/flb_parser.c, src/flb_parser_decoder.c) -------------
  const decoder = (description) => property({ base: ref('words2'), description, multi: true });
  defs.parser = {
    type: 'object',
    additionalProperties: false,
    patternProperties: { ...UPPERCASE_PASSTHROUGH },
    allOf: [
      requiredAnyCase('name'),
      requiredAnyCase('format'),
      {
        if: { properties: { format: { const: 'regex' } }, required: ['format'] },
        then: requiredAnyCase('regex'),
      },
    ],
    properties: {
      name: { type: 'string', description: 'パーサー名' },
      format: property({ base: ciEnum(['json', 'regex', 'ltsv', 'logfmt']), description: 'パース形式' }),
      regex: property({ base: ref('text'), description: 'format: regex 用の正規表現（Onigmo 形式、名前付きキャプチャ）' }),
      time_key: property({ base: ref('text'), description: 'タイムスタンプとして使うキー' }),
      time_format: property({ base: ref('text'), description: 'time_key の strptime 書式（%L でミリ秒以下）' }),
      time_keep: property({ base: ref('boolean'), description: 'パース後も time_key をレコードに残す', default: 'off' }),
      time_strict: property({ base: ref('boolean'), description: 'time_format に厳密に一致しない場合エラーにする', default: 'on' }),
      time_offset: property({ base: ref('text'), description: 'タイムゾーンオフセット（例: +0900）' }),
      time_zone: property({ base: ref('text'), description: 'タイムゾーン名（例: Asia/Tokyo）' }),
      time_system_timezone: property({ base: ref('boolean'), description: 'システムのタイムゾーンを使う', default: false }),
      types: property({ base: ref('text'), description: '型変換（"key:integer key2:float" のようにスペース区切り）' }),
      skip_empty_values: property({ base: ref('boolean'), description: '空文字の値をスキップする', default: true }),
      logfmt_no_bare_keys: property({ base: ref('boolean'), description: 'logfmt で値のないキーを許可しない', default: false }),
      decode_field: decoder('デコード処理（"<json|escaped|mysql_quoted> <キー>"）'),
      decode_field_as: decoder('デコードして置き換え（"<デコーダ> <キー> [try_next|do_next]"）'),
    },
  };

  defs.multilineParser = {
    type: 'object',
    additionalProperties: false,
    patternProperties: { ...UPPERCASE_PASSTHROUGH },
    allOf: [
      requiredAnyCase('name'),
      requiredAnyCase('type'),
      {
        if: { properties: { type: { const: 'regex' } }, required: ['type'] },
        then: requiredAnyCase('rules'),
      },
    ],
    properties: {
      name: { type: 'string', description: 'マルチラインパーサー名' },
      type: property({ base: ciEnum(['regex', 'endswith', 'equal', 'eq']), description: '判定方式' }),
      parser: property({ base: ref('text'), description: '結合前に適用するパーサー名' }),
      key_content: property({ base: ref('text'), description: '結合対象のキー' }),
      key_pattern: property({ base: ref('text'), description: 'endswith / equal 判定に使うキー' }),
      key_group: property({ base: ref('text'), description: 'グルーピングに使うキー' }),
      match_string: property({ base: ref('text'), description: 'endswith / equal 判定で比較する文字列' }),
      negate: property({ base: ref('boolean'), description: '判定結果を反転する', default: false }),
      flush_timeout: property({ base: ref('integer'), description: '未完了バッファをフラッシュするまでの時間（ミリ秒）', default: 5000 }),
      rules: {
        description: '状態遷移ルール。最初のルールの state は start_state。next_state に書いた状態はすべて定義が必要',
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['state', 'regex', 'next_state'],
          properties: {
            state: { type: 'string', description: '状態名（最初は start_state）' },
            regex: { type: 'string', description: '行に一致させる正規表現（/.../ で囲む）' },
            next_state: { type: 'string', description: '一致時の遷移先状態' },
          },
        },
      },
    },
  };

  // ---- stream_processor (src/stream_processor/flb_sp.c) -----------------
  defs.streamTask = {
    type: 'object',
    additionalProperties: false,
    patternProperties: { ...UPPERCASE_PASSTHROUGH },
    allOf: [requiredAnyCase('name'), requiredAnyCase('exec')],
    properties: {
      name: { type: 'string', description: 'タスク名' },
      exec: { type: 'string', description: '実行する SQL（例: CREATE STREAM s AS SELECT * FROM TAG:\'app.*\';）' },
    },
  };

  // ---- upstream_servers (src/flb_upstream_ha.c) --------------------------
  const tlsKeys = ['tls', 'tls.verify', 'tls.verify_hostname', 'tls.debug', 'tls.ca_file', 'tls.ca_path',
    'tls.crt_file', 'tls.key_file', 'tls.key_passwd', 'tls.vhost'];
  const outputBase = defs.output.allOf[0].properties;
  defs.upstreamNode = {
    description: 'ノードの設定。ここに書いた任意のキーは出力プラグインから参照される（例: forward の shared_key）',
    type: 'object',
    allOf: [requiredAnyCase('name'), requiredAnyCase('host'), requiredAnyCase('port')],
    properties: {
      name: { type: 'string', description: 'ノード名' },
      host: property({ base: ref('text'), description: '接続先ホスト' }),
      port: property({ base: ref('integer'), description: '接続先ポート' }),
      ...Object.fromEntries(tlsKeys.filter((k) => outputBase[k]).map((k) => [k, outputBase[k]])),
    },
  };
  defs.upstreamServer = {
    type: 'object',
    additionalProperties: false,
    patternProperties: { ...UPPERCASE_PASSTHROUGH },
    allOf: [requiredAnyCase('name'), requiredAnyCase('nodes')],
    properties: {
      name: { type: 'string', description: 'upstream グループ名' },
      nodes: { type: 'array', minItems: 1, items: ref('upstreamNode') },
    },
  };

  return defs;
}

function build() {
  const definitions = buildDefinitions();
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: SCHEMA_ID,
    title: 'Fluent Bit YAML configuration',
    description: `Fluent Bit ${VERSION} の YAML 形式設定ファイル（メイン設定・パーサー定義・upstream 定義）用スキーマ。${PLATFORMS.map((pf) => PLATFORM_LABEL[pf] ?? pf).join(" / ")} 版の fluent-bit -J の出力から生成`,
    type: 'object',
    additionalProperties: false,
    patternProperties: { ...UPPERCASE_PASSTHROUGH },
    properties: {
      env: ref('env'),
      includes: {
        description: '読み込む追加設定ファイル（相対パスは読み込み元ファイル基準、* でグロブ可。環境変数は使えない）',
        type: 'array',
        items: { type: 'string' },
      },
      defaults: {
        description: 'YAML アンカー定義用の領域（実行時には使われない）。空にする場合は {} と書く',
        type: 'object',
      },
      service: ref('service'),
      pipeline: ref('pipeline'),
      parsers: { description: 'パーサー定義', type: 'array', items: ref('parser') },
      multiline_parsers: { description: 'マルチラインパーサー定義', type: 'array', items: ref('multilineParser') },
      stream_processor: { description: 'ストリームプロセッサーのタスク', type: 'array', items: ref('streamTask') },
      plugins: {
        description: '読み込む外部プラグイン（.so）のパス',
        type: 'array',
        items: { type: 'string' },
      },
      upstream_servers: {
        description: '負荷分散用 upstream グループ（出力の upstream パラメータで参照する別ファイルに記述）',
        type: 'array',
        items: ref('upstreamServer'),
      },
      customs: { description: 'カスタムプラグイン', type: 'array', items: ref('custom') },
      extensions: {
        description: '任意の拡張データ（パイプラインからは無視される）',
        type: 'object',
      },
    },
    definitions,
  };
}

const schema = build();
writeFileSync(OUT, JSON.stringify(schema, null, 2) + '\n');
console.log(`wrote ${OUT} (Fluent Bit ${VERSION})`);
if (warnings.length) {
  console.log(`warnings (${warnings.length}):`);
  for (const w of warnings) console.log(`  - ${w}`);
}
if (process.argv.includes('--strict') && warnings.length) process.exit(1);
