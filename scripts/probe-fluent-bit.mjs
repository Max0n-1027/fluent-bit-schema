#!/usr/bin/env node
// Fluent Bit 本体からプラグイン定義を取り出し、data/ に保存する。
//
//   FLUENT_BIT=/path/to/fluent-bit npm run probe
//
// プラグインの構成は OS によって異なるため（Windows 専用の winevtlog、Linux 専用の systemd など）、
// Linux と Windows でそれぞれ実行して両方のデータを data/ に置く。<platform> は実行した OS
// （linux / windows / macos。環境変数 FLUENT_BIT_PLATFORM で上書き可）。
//
// 出力:
//   data/fluent-bit-<version>-<platform>.plugins.json  `fluent-bit -J` の出力（全プラグインのプロパティ定義）
//   data/fluent-bit-<version>-<platform>.probe.json    `--dry-run` で調べた挙動
//       strict : 未知のプロパティをエラーにするプラグイン（config map による検査あり）
//       multi  : YAML のリストで複数の値を指定できるプロパティ
//                （それ以外のプロパティにリストを書くと "is set N times" エラーになる）
//
// 多重指定の検査は各プラグイン固有の config map でのみ行われる。共通オプション
// （tag, match, host, port, tls.*, net.*, oauth2.*, http_server.* など）は共通処理で
// 設定されるためリストを書いてもエラーにならず最後の値が使われるだけなので、判定対象から外す。
// プロセッサーも同様に判定できないため対象外（generate-schema.mjs 側で明示的に定義する）。
//   data/fluent-bit.version                 プローブした Fluent Bit のバージョン

import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir, cpus } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FLUENT_BIT = process.env.FLUENT_BIT || 'fluent-bit';
const PLATFORM = process.env.FLUENT_BIT_PLATFORM
  || ({ win32: 'windows', darwin: 'macos' }[process.platform] ?? process.platform);
const KINDS = ['inputs', 'filters', 'outputs', 'processors', 'customs'];
const SKIP_TYPES = new Set(['prefixed string', 'deprecated', 'variant']);
const GENERIC = /^(host|port|listen|http2|buffer_max_size|buffer_chunk_size|max_connections|workers|ipv6|tls(\..+)?|net\..+|oauth2\..+|http_server\..+)$/i;
const MULTI_PROBE_KINDS = new Set(['inputs', 'filters', 'outputs', 'customs']);

async function fluentBit(args) {
  try {
    const { stdout, stderr } = await run(FLUENT_BIT, args, { maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, out: stdout + stderr };
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`fluent-bit が見つかりません。FLUENT_BIT 環境変数で実行ファイルを指定してください (${FLUENT_BIT})`);
    }
    return { code: err.code ?? 1, out: (err.stdout ?? '') + (err.stderr ?? '') };
  }
}

// 型に合った無難な値（値の妥当性ではなくプロパティ名と多重指定の検査だけを見たい）
function sampleValue(type) {
  switch (type) {
    case 'boolean': return 'on';
    case 'integer': return '1';
    case 'double': return '1.0';
    case 'size': return '1k';
    case 'time': return '1s';
    default: return 'a b c d';
  }
}

// プラグイン 1 つを含む最小の設定を作る
function configFor(kind, name, props) {
  const plugin = { name, ...props };
  switch (kind) {
    case 'inputs':
      return { pipeline: { inputs: [plugin], outputs: [{ name: 'null', match: '*' }] } };
    case 'filters':
      return { pipeline: { inputs: [{ name: 'dummy' }], filters: [{ match: '*', ...plugin }], outputs: [{ name: 'null', match: '*' }] } };
    case 'outputs':
      return { pipeline: { inputs: [{ name: 'dummy' }], outputs: [{ match: '*', ...plugin }] } };
    case 'processors':
      return { pipeline: { inputs: [{ name: 'dummy', processors: { logs: [plugin] } }], outputs: [{ name: 'null', match: '*' }] } };
    case 'customs':
      return { customs: [plugin], pipeline: { inputs: [{ name: 'dummy' }], outputs: [{ name: 'null', match: '*' }] } };
    default:
      throw new Error(kind);
  }
}

let seq = 0;
async function dryRun(dir, config) {
  const file = join(dir, `probe-${seq++}.yaml`);
  await writeFile(file, YAML.stringify(config));
  const res = await fluentBit(['-c', file, '--dry-run']);
  await rm(file);
  return res;
}

async function pool(items, size, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}

async function main() {
  const help = await fluentBit(['-J']);
  if (help.code !== 0) throw new Error(`fluent-bit -J failed:\n${help.out}`);
  const plugins = JSON.parse(help.out.slice(help.out.indexOf('{')));
  const version = plugins['fluent-bit'].version;
  console.log(`Fluent Bit ${version} (${PLATFORM})`);
  const current = await readFile(join(ROOT, 'data', 'fluent-bit.version'), 'utf8').catch(() => null);
  if (current && current.trim() !== version) {
    console.warn(`注意: data/fluent-bit.version は ${current.trim()}。他の OS のデータも ${version} で取り直すこと`);
  }

  const dir = await mkdtemp(join(tmpdir(), 'fb-probe-'));
  const jobs = [];
  for (const kind of KINDS) {
    for (const p of plugins[kind] ?? []) {
      jobs.push({ kind, name: p.name, test: 'strict' });
      if (!MULTI_PROBE_KINDS.has(kind)) continue;
      const shared = new Set(Object.entries(p.properties ?? {})
        .filter(([group]) => group !== 'options')
        .flatMap(([, opts]) => opts.map((o) => o.name.toLowerCase())));
      const seen = new Set();
      for (const opt of p.properties?.options ?? []) {
        const key = opt.name.toLowerCase();
        if (SKIP_TYPES.has(opt.type) || seen.has(key) || shared.has(key) || GENERIC.test(key)) continue;
        seen.add(key);
        jobs.push({ kind, name: p.name, test: 'multi', prop: opt.name, type: opt.type });
      }
    }
  }
  console.log(`probing ${jobs.length} cases ...`);

  const results = await pool(jobs, Math.max(2, cpus().length), async (job) => {
    if (job.test === 'strict') {
      const { out } = await dryRun(dir, configFor(job.kind, job.name, { zz_schema_probe_unknown: '1' }));
      return { ...job, value: /unknown configuration property 'zz_schema_probe_unknown'/.test(out) };
    }
    const v = sampleValue(job.type);
    const { code, out } = await dryRun(dir, configFor(job.kind, job.name, { [job.prop]: [v, v] }));
    if (/is set \d+ times/.test(out)) return { ...job, value: false };
    if (code === 0) return { ...job, value: true };
    return { ...job, value: null, out };
  });
  await rm(dir, { recursive: true, force: true });

  const probe = { version, strict: {}, multi: {}, unknown: [] };
  for (const kind of KINDS) {
    probe.strict[kind] = [];
    probe.multi[kind] = {};
  }
  for (const r of results) {
    if (r.test === 'strict') {
      if (r.value) probe.strict[r.kind].push(r.name);
    } else if (r.value === true) {
      (probe.multi[r.kind][r.name] ??= []).push(r.prop.toLowerCase());
    } else if (r.value === null) {
      probe.unknown.push({ kind: r.kind, name: r.name, prop: r.prop, output: r.out.split('\n').filter((l) => /error/.test(l)).slice(0, 3).map((l) => l.replace(/^\[[^\]]*\]\s*/, '')) });
    }
  }
  for (const kind of KINDS) probe.strict[kind].sort();

  await mkdir(join(ROOT, 'data'), { recursive: true });
  const base = join(ROOT, 'data', `fluent-bit-${version}-${PLATFORM}`);
  await writeFile(`${base}.plugins.json`, JSON.stringify(plugins, null, 2) + '\n');
  await writeFile(`${base}.probe.json`, JSON.stringify({ platform: PLATFORM, ...probe }, null, 2) + '\n');
  await writeFile(join(ROOT, 'data', 'fluent-bit.version'), version + '\n');

  for (const kind of KINDS) {
    const total = (plugins[kind] ?? []).length;
    const multi = Object.values(probe.multi[kind]).flat().length;
    console.log(`${kind.padEnd(10)} plugins=${total} strict=${probe.strict[kind].length} multi-value props=${multi}`);
  }
  if (probe.unknown.length) {
    console.log(`判定できなかったケース: ${probe.unknown.length}`);
    for (const u of probe.unknown.slice(0, 20)) console.log(' ', u.kind, u.name, u.prop, u.output.join(' / '));
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
