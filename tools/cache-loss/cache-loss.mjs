#!/usr/bin/env node
/**
 * DSH 缓存失效 × 距上一步时间（只读分析）。
 *
 * 目标：判断服务端到底按什么节奏回收前缀缓存，从而指导「隔多久要补一句话保温」。
 *
 * 和前一版的区别：
 *   - 参照从「上一轮」改成「上一步」：一轮对话里两步之间只隔几秒，正好用来看短 TTL；
 *   - 失效公式去掉 64 取整（E = 上一步 T − 本步缓存读），由 >255 tok 的阈值滤掉正常步的块尾差（0–3 块 + 尾差）；
 *   - 剔除压缩、剔除请求头变化（模型/模式、工具表）以及新序列起点，
 *     剩下的失效才更像「纯时间导致的回收」。
 *
 * 数据来源：%USERPROFILE%\.dsh\sessions\<工作区>\<会话>\session.vN.jsonl.zstd
 *   - 每个会话目录取版本号最高的文件（v4 > v3 > 无版本）。
 *   - 会话文件由很多个独立 zstd 帧首尾相接（每次 append 一帧），
 *     Node 的流式解压只读第一帧，所以这里按 RFC 8878 手动切帧。
 *   - 只关心 step/start、step/end、assistant/message（usage）、request/header、system/message。
 *
 * 口径：
 *   T_i    = 未缓存 + 缓存读 + 输出（不含缓存写：DeepSeek 侧没有）
 *   失效 E = T_{i-1} − 本步缓存读，夹到本步 prompt 以内；压缩步按 prompt − 缓存读
 *   只统计 E > 255 tok 的失效（正常一步最多 3 块 + 尾差 = 255 tok）。
 *
 * 用法：
 *   node tools/cache-loss/cache-loss.mjs
 *   node tools/cache-loss/cache-loss.mjs --root "D:\other\.dsh\sessions" --out out2
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* ---------------- 参数 ---------------- */

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (!arg.startsWith('--')) continue;
		const key = arg.slice(2);
		const next = argv[i + 1];
		if (next === void 0 || next.startsWith('--')) out[key] = true;
		else { out[key] = next; i += 1; }
	}
	return out;
}

const args = parseArgs(process.argv.slice(2));
const ROOT = path.resolve(args.root ?? path.join(os.homedir(), '.dsh', 'sessions'));
const OUT = path.resolve(HERE, args.out ?? 'out');
const FLOOR = Number(args.floor ?? 255);
const SHRINK = 1024;

/* ---------------- zstd 多帧解压 ---------------- */

if (typeof zlib.zstdDecompressSync !== 'function') {
	console.error('需要 Node >= 22.15（zlib.zstdDecompressSync）。当前 ' + process.version);
	process.exit(1);
}

/**
 * DSH 的 session.jsonl.zstd 是「一帧一帧追加」的：文件开头是标准 zstd 帧，
 * 之后每写一行就再追加一帧。Node 的 createZstdDecompress 解完第一帧就结束，
 * 因此这里按 RFC 8878 的帧头/块头走一遍，拿到每帧的字节区间再分别解压。
 */
function* frames(buf) {
	let off = 0;
	while (off + 5 <= buf.length) {
		if (buf.readUInt32LE(off) !== 0xfd2fb528) break;
		const fhd = buf[off + 4];
		const fcsFlag = fhd >> 6;
		const singleSegment = (fhd >> 5) & 1;
		const checksum = (fhd >> 2) & 1;
		const dictFlag = fhd & 3;
		let p = off + 5;
		if (!singleSegment) p += 1;
		p += [0, 1, 2, 4][dictFlag];
		let fcsSize = [0, 2, 4, 8][fcsFlag];
		if (fcsFlag === 0 && singleSegment) fcsSize = 1;
		p += fcsSize;
		for (;;) {
			const header = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
			p += 3;
			const last = header & 1;
			const type = (header >> 1) & 3;
			const size = header >>> 3;
			p += type === 1 ? 1 : size;
			if (last) break;
		}
		if (checksum) p += 4;
		if (p > buf.length) break;
		yield [off, p];
		off = p;
	}
}

function readRecords(file) {
	const buf = fs.readFileSync(file);
	const records = [];
	for (const [from, to] of frames(buf)) {
		const text = zlib.zstdDecompressSync(buf.subarray(from, to)).toString('utf8');
		for (const line of text.split('\n')) {
			if (line.length === 0 || line.charCodeAt(0) !== 123) continue;
			try { records.push(JSON.parse(line)); } catch { /* 半截行/脏行跳过 */ }
		}
	}
	return records;
}

/* ---------------- 请求头指纹 ---------------- */

/** 稳定 JSON（对象键排序、数组保序）。 */
function stableJson(value) {
	if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
	if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
	return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
}

function hash(value) {
	return createHash('sha1').update(stableJson(value)).digest('hex').slice(0, 12);
}

/** 与 balance-meter 的 headerFingerprint 完全同口径：config（含 adapterDefaults）与 tools。 */
function headerFingerprint(header) {
	if (header === null || typeof header !== 'object') return null;
	return {
		config: hash({ config: header.config ?? null, adapterDefaults: header.adapterDefaults ?? null }),
		tools: hash(header.tools ?? []),
	};
}

/* ---------------- 扫会话 ---------------- */

function listSessions(root) {
	if (!fs.existsSync(root)) throw new Error('找不到会话目录：' + root);
	const sessions = [];
	for (const workspace of fs.readdirSync(root, { withFileTypes: true })) {
		if (!workspace.isDirectory()) continue;
		const workspaceDir = path.join(root, workspace.name);
		for (const entry of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const dir = path.join(workspaceDir, entry.name);
			let best = null;
			for (const name of fs.readdirSync(dir)) {
				if (!name.endsWith('.jsonl.zstd') || name.includes('corrupt')) continue;
				const version = Number(/\.v(\d+)\./.exec(name)?.[1] ?? 1);
				if (best === null || version > best.version) best = { version, file: path.join(dir, name) };
			}
			if (best !== null) sessions.push({ workspace: workspace.name, session: entry.name, file: best.file, version: best.version });
		}
	}
	return sessions;
}

/* ---------------- 逐步计算 ---------------- */

function analyzeSession(meta, records) {
	/** (turn:step) → 该步的记录（重试/重复消息取最后一条）。 */
	const steps = new Map();
	let open = null;
	let currentHeader = null;
	let currentSystem = null;
	/** 请求头里的 startsSeries：挂到下一条完成的步上。 */
	let pendingSeries = false;

	for (const record of records) {
		const data = record.data;
		switch (record.type) {
			case 'step/start':
				open = { turn: data?.turn, step: data?.step, start: record.time };
				break;
			case 'request/header': {
				currentHeader = headerFingerprint(data?.header);
				if (data?.startsSeries === true) pendingSeries = true;
				break;
			}
			case 'system/message': {
				if (data?.message?.content !== void 0) currentSystem = hash(data.message.content);
				break;
			}
			case 'assistant/message': {
				const usage = data?.usage;
				if (usage === void 0 || usage === null || typeof data?.step !== 'number') break;
				const key = data.turn + ':' + data.step;
				const previous = steps.get(key);
				steps.set(key, {
					turn: data.turn,
					step: data.step,
					start: open !== null && open.turn === data.turn && open.step === data.step ? open.start : (previous?.start ?? null),
					end: record.time,
					time: record.time,
					input: usage.inputTokens ?? 0,
					cacheRead: usage.cacheReadTokens ?? 0,
					cacheWrite: usage.cacheWriteTokens ?? 0,
					output: usage.outputTokens ?? 0,
					header: currentHeader,
					system: currentSystem,
					series: pendingSeries,
				});
				break;
			}
			case 'step/end': {
				const key = data?.turn + ':' + data?.step;
				const step = steps.get(key);
				if (step !== undefined) {
					step.end = record.time;
					if (open !== null && open.turn === data?.turn && open.step === data?.step) open = null;
				}
				pendingSeries = false;
				break;
			}
		}
	}

	const ordered = [...steps.values()].sort((a, b) => a.time - b.time);
	const rows = [];
	let previous = null;
	for (const step of ordered) {
		const gapMs = previous === null || step.start === null || previous.end === null ? null : step.start - previous.end;
		let prevT = 0;
		let prompt = step.input + step.cacheRead + step.cacheWrite;
		if (previous !== null) prevT = previous.input + previous.cacheRead + previous.output;
		let lost = null;
		let compacted = false;
		let headerChanged = null;
		let systemChanged = false;
		if (previous !== null && prevT > 0) {
			compacted = prompt + SHRINK < prevT;
			lost = compacted ? Math.max(0, prompt - step.cacheRead) : Math.max(0, Math.min(prevT, prompt) - step.cacheRead);
			const before = previous.header;
			const now = step.header;
			if (before !== null && now !== null) {
				const config = before.config !== now.config;
				const tools = before.tools !== now.tools;
				if (config || tools) headerChanged = config && tools ? 'both' : config ? 'config' : 'tools';
			}
			systemChanged = typeof previous.system === 'string' && typeof step.system === 'string' && previous.system !== step.system;
		}
		rows.push({
			session: meta.session,
			workspace: meta.workspace,
			turn: step.turn,
			step: step.step,
			time: step.time,
			start: step.start,
			gapMs,
			prompt,
			cacheRead: step.cacheRead,
			prevT,
			lost,
			compacted,
			headerChanged,
			systemChanged,
			series: step.series,
		});
		previous = step;
	}
	return rows;
}

/* ---------------- 分桶 ---------------- */

const BUCKETS = [
	{ lo: 0, hi: 1, label: '0–1秒' },
	{ lo: 1, hi: 3, label: '1–3秒' },
	{ lo: 3, hi: 60, label: '3–60秒' },
	{ lo: 60, hi: 300, label: '1–5分' },
	{ lo: 300, hi: 900, label: '5–15分' },
	{ lo: 900, hi: 3600, label: '15–60分' },
	{ lo: 3600, hi: 21600, label: '1–6时' },
	{ lo: 21600, hi: 86400, label: '6–24时' },
	{ lo: 86400, hi: 172800, label: '1–2天' },
	{ lo: 172800, hi: 345600, label: '2–4天' },
	{ lo: 345600, hi: 604800, label: '4–7天' },
	{ lo: 604800, hi: Infinity, label: '>7天' },
];

const seconds = (row) => row.gapMs / 1000;

function bucketize(rows) {
	return BUCKETS.map((bucket) => {
		const set = rows.filter((row) => seconds(row) >= bucket.lo && seconds(row) < bucket.hi);
		const n = set.length;
		const misses = set.filter((row) => row.isMiss);
		const sorted = misses.map((row) => row.lost).sort((a, b) => a - b);
		return {
			...bucket,
			n,
			missTurns: misses.length,
			missRate: n === 0 ? 0 : misses.length / n,
			avgLossPct: n === 0 ? 0 : set.reduce((sum, row) => sum + row.lost / row.prevT, 0) / n,
			avgTokens: misses.length === 0 ? 0 : misses.reduce((sum, row) => sum + row.lost, 0) / misses.length,
			medTokens: misses.length === 0 ? 0 : sorted[Math.floor(misses.length / 2)],
			p90Tokens: misses.length === 0 ? 0 : sorted[Math.floor(misses.length * 0.9)],
		};
	});
}

/* ---------------- 统计 ---------------- */

function mean(values) {
	return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function pearson(xs, ys) {
	const n = xs.length;
	if (n === 0) return 0;
	const mx = mean(xs);
	const my = mean(ys);
	let num = 0;
	let dx = 0;
	let dy = 0;
	for (let i = 0; i < n; i += 1) {
		const a = xs[i] - mx;
		const b = ys[i] - my;
		num += a * b;
		dx += a * a;
		dy += b * b;
	}
	return dx === 0 || dy === 0 ? 0 : num / Math.sqrt(dx * dy);
}

/** 平均秩（并列取平均），Spearman 用。 */
function ranks(values) {
	const order = values.map((value, index) => [value, index]).sort((a, b) => a[0] - b[0]);
	const result = new Array(values.length);
	for (let i = 0; i < order.length;) {
		let j = i;
		while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1;
		const rank = (i + j) / 2 + 1;
		for (let k = i; k <= j; k += 1) result[order[k][1]] = rank;
		i = j + 1;
	}
	return result;
}

/* ---------------- 渲染 ---------------- */

const fmtInt = (value) => Math.round(value).toLocaleString('en-US');
const fmtPct = (value) => (value * 100).toFixed(value >= 0.995 ? 0 : value >= 0.1 ? 0 : 1) + '%';
const fmtK = (value) => value >= 1e6 ? (value / 1e6).toFixed(1) + 'M' : value >= 1e3 ? (value / 1e3).toFixed(value >= 1e4 ? 0 : 1) + 'k' : String(Math.round(value));
const esc = (value) => String(value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function svgBarChart(buckets, pick, options) {
	const width = 980;
	const height = 300;
	const pad = { left: 54, right: 14, top: 22, bottom: 86 };
	const innerW = width - pad.left - pad.right;
	const innerH = height - pad.top - pad.bottom;
	const slot = innerW / buckets.length;
	const barW = Math.min(44, slot * 0.58);
	const { log, max, ticks, tickLabel, valueLabel, color, highlightLast } = options;
	const logMin = options.logMin ?? 100;
	const toY = (value) => {
		if (!log) return pad.top + innerH * (1 - Math.max(0, Math.min(1, value / max)));
		const lo = Math.log10(logMin);
		const hi = Math.log10(max);
		const v = Math.max(logMin, Math.min(max, value));
		return pad.top + innerH * (1 - (Math.log10(v) - lo) / (hi - lo));
	};
	const grid = ticks.map((tick) => {
		const y = toY(tick);
		return `<line x1="${pad.left}" x2="${width - pad.right}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#2a2c31" stroke-width="1"/>
			<text x="${pad.left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#7f858d">${tickLabel(tick)}</text>`;
	}).join('');
	const bars = buckets.map((bucket, index) => {
		const value = pick(bucket);
		const x = pad.left + slot * index + (slot - barW) / 2;
		const y = toY(value);
		const h = pad.top + innerH - y;
		const hot = highlightLast && index === buckets.length - 1;
		const fill = hot ? '#ff9a62' : color;
		const labelY = y - 6 < pad.top ? y + 12 : y - 6;
		return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" rx="3" fill="${fill}" opacity="${bucket.n === 0 ? '.25' : '.9'}"/>
			<text x="${(x + barW / 2).toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" font-size="10.5" fill="${hot ? '#ffb48a' : '#9aa1a9'}">${esc(valueLabel(value))}</text>
			<text x="${(x + barW / 2).toFixed(1)}" y="${(pad.top + innerH + 16).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#8d939b" transform="rotate(-38 ${(x + barW / 2).toFixed(1)} ${(pad.top + innerH + 16).toFixed(1)})">${esc(bucket.label)}（${bucket.n}）</text>`;
	}).join('');
	return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(options.title)}">
		${grid}
		<line x1="${pad.left}" x2="${width - pad.right}" y1="${pad.top + innerH}" y2="${pad.top + innerH}" stroke="#3a3d42" stroke-width="1"/>
		${bars}
	</svg>`;
}

function renderHtml(result) {
	const { meta, buckets, clean, correlation, reasons } = result;
	const cards = [
		['步数样本', String(clean.length), `共 ${meta.steps} 步，剔除 ${meta.steps - clean.length} 步`],
		['失效步占比', fmtPct(meta.missRate), `${meta.missSteps} / ${clean.length} 步 >${FLOOR} tok`],
		['累计失效', fmtK(meta.totalLost) + ' tok', `中位 ${fmtInt(meta.medianLost)} tok`],
		['相关系数 r', correlation.pearson.toFixed(2), 'gap(秒) × 失效 tok'],
		['短间隔失效', fmtPct(meta.shortGapMissRate), '<1 分钟的失效步占比'],
		['>1 小时失效', fmtPct(meta.longGapMissRate), '1 小时以上的失效步占比'],
	].map(([key, value, note]) => `<div class="card"><div class="k">${key}</div><div class="v">${value}</div><div class="n">${note}</div></div>`).join('');

	const rows = buckets.map((bucket) => {
		const hot = bucket.missRate >= 0.9 ? ' class="hi"' : '';
		return `<tr${hot}><td>${esc(bucket.label)}</td><td>${bucket.n}</td><td>${bucket.missTurns}</td><td>${fmtPct(bucket.missRate)}</td><td>${fmtPct(bucket.avgLossPct)}</td><td>${fmtInt(bucket.avgTokens)}</td><td>${fmtInt(bucket.medTokens)}</td><td>${fmtInt(bucket.p90Tokens)}</td></tr>`;
	}).join('');

	const reasonRows = reasons.map((reason) => `<tr><td>${esc(reason.label)}</td><td>${reason.count}</td><td>${fmtInt(reason.tokens)}</td><td>${fmtPct(reason.share)}</td></tr>`).join('');

	const chartRate = svgBarChart(buckets, (bucket) => bucket.missRate, {
		title: '失效步占比（按距上一步时间分桶）',
		max: 1,
		ticks: [0, 0.25, 0.5, 0.75, 1],
		tickLabel: (value) => Math.round(value * 100) + '%',
		valueLabel: (value) => value >= 0.01 ? Math.round(value * 100) + '%' : value > 0 ? '<1%' : '0',
		color: '#6f9dff',
		highlightLast: true,
	});
	const chartTokens = svgBarChart(buckets, (bucket) => bucket.avgTokens, {
		title: '平均失效 token（对数刻度）',
		log: true,
		logMin: 100,
		max: 1e6,
		ticks: [100, 1e3, 1e4, 1e5, 1e6],
		tickLabel: (value) => (value >= 1e6 ? '1M' : value >= 1e3 ? value / 1e3 + 'k' : String(value)),
		valueLabel: (value) => value < 10 ? '<10' : fmtK(value),
		color: '#8f7dff',
		highlightLast: true,
	});

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>DSH 缓存失效 × 距上一步时间</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #141518; color: #d8dbe0; font: 13px/1.6 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
  .wrap { max-width: 1040px; margin: 0 auto; padding: 30px 24px 60px; }
  h1 { font-size: 20px; margin: 0 0 4px; color: #f2f4f7; font-weight: 600; letter-spacing: .2px; }
  .sub { color: #8d939b; font-size: 12px; }
  .cards { display: grid; grid-template-columns: repeat(6, 1fr); gap: 10px; margin: 20px 0 6px; }
  .card { background: #1b1c20; border: 1px solid #2a2c31; border-radius: 10px; padding: 10px 12px; }
  .card .k { color: #8d939b; font-size: 11px; }
  .card .v { color: #f2f4f7; font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; margin-top: 1px; }
  .card .n { color: #71767e; font-size: 10.5px; margin-top: 1px; }
  .panel { background: #1a1b1f; border: 1px solid #2a2c31; border-radius: 12px; padding: 16px 18px 10px; margin-top: 14px; }
  .panel h2 { font-size: 13px; margin: 0 0 8px; color: #e6e8ec; font-weight: 600; }
  .panel h2 span { color: #7f858d; font-weight: 400; font-size: 11px; margin-left: 8px; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { text-align: right; padding: 5px 8px; border-bottom: 1px solid #26282d; font-size: 12px; color: #c3c8cf; }
  th { color: #8d939b; font-weight: 500; }
  td:first-child, th:first-child { text-align: left; }
  tr.hi td { color: #ffb48a; }
  .note { color: #7f858d; font-size: 11.5px; line-height: 1.75; margin: 10px 0 0; }
  .note b { color: #a9b0b8; font-weight: 500; }
  .foot { color: #5f646b; font-size: 11px; margin-top: 18px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>缓存失效 × 距上一步的时间</h1>
  <div class="sub">全部 DSH 会话：每一步（不只是每轮第一步）的缓存失效，按距上一步结束的时长分桶；剔除压缩、请求头变化（模型/模式、工具表）和新序列起点。</div>
  <div class="cards">${cards}</div>

  <div class="panel">
    <h2>失效步占比 <span>每一步里有多大比例真的打丢了缓存；括号里是样本步数</span></h2>
    ${chartRate}
  </div>

  <div class="panel">
    <h2>平均失效 token <span>对数刻度；间隔越长，单次丢得越多</span></h2>
    ${chartTokens}
  </div>

  <div class="panel">
    <h2>分桶明细</h2>
    <table>
      <thead><tr><th>距上一步</th><th>步数</th><th>失效步</th><th>失效步占比</th><th>平均失效比例</th><th>平均失效 tok</th><th>中位 tok</th><th>P90 tok</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>

  <div class="panel">
    <h2>失效原因分布 <span>剔除前；只算绝对量 &gt;${FLOOR} tok 且丢了 &gt;2% 上下文的失效</span></h2>
    <table>
      <thead><tr><th>原因</th><th>次数</th><th>失效 tok</th><th>占失效 token</th></tr></thead>
      <tbody>${reasonRows}</tbody>
    </table>
  </div>

  <div class="panel">
    <h2>结论</h2>
    <p class="note">
      <b>先看短间隔：</b>${meta.shortGapText}。
      1–6 小时 ${fmtPct(buckets[6].missRate)}、6–24 小时 ${fmtPct(buckets[7].missRate)}，
      隔夜大部分也还在。
    </p>
    <p class="note">
      <b>缓存不是到点就全灭，而是按天慢慢掉：</b>1–2 天 ${fmtPct(buckets[8].missRate)}，
      2–4 天 ${fmtPct(buckets[9].missRate)}，4–7 天 ${fmtPct(buckets[10].missRate)}，
      超过 7 天 ${fmtPct(buckets[11].missRate)}（${buckets[11].missTurns}/${buckets[11].n} 步）。
      这个「越放越容易掉」的坡度就是服务端的回收节奏 —— 实战上：<b>隔天继续聊基本无损，隔两三天要先接受一次大失效，隔一周以上就当缓存不存在</b>。
      整体 Pearson r = ${correlation.pearson.toFixed(2)}（gap 秒 × 失效 tok），log-log r = ${correlation.logPearson.toFixed(2)}，Spearman ρ = ${correlation.spearman.toFixed(2)}。
    </p>
    <p class="note">
      <b>口径与剔除：</b>失效 tok = 上一步「未缓存+缓存读+输出」− 本步缓存读（压缩步按压缩后实际输入）。
      判定「真失效」要同时满足：绝对量 &gt;${FLOOR} tok 且丢了 &gt;2% 的上下文 ——
      大上下文里几百 tok 的序列化尾差（&lt;1%）不算。
      剔除：上下文压缩 ${meta.excludedCompacted} 步、请求头变化 ${meta.excludedHeader} 步、上下文注入 ${meta.excludedSystem} 步、新序列起点 ${meta.excludedSeries} 步；
      共 ${meta.steps} 步，剩 ${clean.length} 步。
      「请求头变化」由会话日志里的 request/header 事件还原：config（提供方/模型/推理强度）或 tools（工具表）变了才剔除；
      「上下文注入」由 system/message 事件的内容哈希还原 —— 系统提示词本身就是请求前缀的第一段，它一变缓存必然从那里重来。
      这两种都是确定性原因，剩下的失效才归给「时间」。
      注意：user/developer 消息是追加在末尾的，不会破坏前缀，所以不算「前缀修改」。
    </p>
    <p class="note">
      <b>怎么读：</b>短间隔里零星的大失效（尤其 cacheRead=0）更像是服务端按容量/负载回收，或模型/工具之外的提示词变化 ——
      它们不受「隔多久发一句话」控制。要写进插件提示的话，只在「≥2 天」这种确定性较高的场景提示才有意义。
    </p>
  </div>

  <div class="foot">生成于 ${new Date(meta.generatedAt).toLocaleString('zh-CN', { hour12: false })} · 只读分析，没有修改任何会话文件</div>
</div>
</body>
</html>`;
}

/* ---------------- 主流程 ---------------- */

function main() {
	console.log('扫描 ' + ROOT + ' …');
	const sessions = listSessions(ROOT);
	const allRows = [];
	let workspaces = new Set();
	let sessionCount = 0;
	for (let index = 0; index < sessions.length; index += 1) {
		const meta = sessions[index];
		let records;
		try {
			records = readRecords(meta.file);
		} catch (error) {
			console.warn('跳过 ' + meta.session + '：' + error.message);
			continue;
		}
		const rows = analyzeSession(meta, records);
		if (rows.length === 0) continue;
		sessionCount += 1;
		workspaces.add(meta.workspace);
		allRows.push(...rows);
		if ((index + 1) % 20 === 0) console.log('  已读 ' + (index + 1) + '/' + sessions.length + ' 个会话…');
	}

	const withGap = allRows.filter((row) => row.gapMs !== null && row.gapMs >= 0 && row.lost !== null);
	const excludedCompacted = withGap.filter((row) => row.compacted);
	const excludedHeader = withGap.filter((row) => !row.compacted && row.headerChanged !== null);
	const excludedSystem = withGap.filter((row) => !row.compacted && row.headerChanged === null && row.systemChanged);
	const excludedSeries = withGap.filter((row) => !row.compacted && row.headerChanged === null && !row.systemChanged && row.series);
	const clean = withGap
		.filter((row) => !row.compacted && row.headerChanged === null && !row.systemChanged && !row.series)
		.map((row) => {
			const lost = row.lost ?? 0;
			/* 大上下文里几百 tok 的序列化尾差不算「失效」：绝对量 >255 且丢了 >2% 才算。 */
			return { ...row, isMiss: lost > FLOOR && lost / Math.max(1, row.prevT) > 0.02 };
		});

	const miss = clean.filter((row) => row.isMiss);
	const totalLost = miss.reduce((sum, row) => sum + row.lost, 0);
	const sorted = miss.map((row) => row.lost).sort((a, b) => a - b);
	const buckets = bucketize(clean);
	const shortGapMissRate = (() => {
		const short = clean.filter((row) => row.gapMs < 60000);
		return short.length === 0 ? 0 : short.filter((row) => row.isMiss).length / short.length;
	})();
	const longGapMissRate = (() => {
		const long = clean.filter((row) => row.gapMs >= 3600000);
		return long.length === 0 ? 0 : long.filter((row) => row.isMiss).length / long.length;
	})();
	const correlation = {
		pearson: pearson(clean.map((row) => row.gapMs / 1000), clean.map((row) => row.lost)),
		logPearson: pearson(clean.map((row) => Math.log1p(row.gapMs / 1000)), clean.map((row) => Math.log1p(row.lost))),
		spearman: pearson(ranks(clean.map((row) => row.gapMs)), ranks(clean.map((row) => row.lost))),
	};

	const reasons = [
		{ label: '上下文压缩', rows: withGap.filter((row) => row.compacted) },
		{ label: '模型/模式变更', rows: withGap.filter((row) => row.headerChanged === 'config') },
		{ label: '工具改动', rows: withGap.filter((row) => row.headerChanged === 'tools') },
		{ label: '模型与工具都变', rows: withGap.filter((row) => row.headerChanged === 'both') },
		{ label: '上下文注入（system message 变了）', rows: withGap.filter((row) => !row.compacted && row.headerChanged === null && row.systemChanged) },
		{ label: '新序列起点', rows: withGap.filter((row) => !row.compacted && row.headerChanged === null && !row.systemChanged && row.series) },
		{ label: '缓存回收（整段未命中）', rows: miss.filter((row) => row.cacheRead === 0) },
		{ label: '前缀改写（部分失效）', rows: miss.filter((row) => row.cacheRead > 0) },
	].map((entry) => {
		const counted = entry.rows.filter((row) => (row.lost ?? 0) > FLOOR && (row.lost ?? 0) / Math.max(1, row.prevT) > 0.02);
		const tokens = counted.reduce((sum, row) => sum + row.lost, 0);
		return { label: entry.label, count: counted.length, tokens, share: 0 };
	});
	const reasonTotal = reasons.reduce((sum, reason) => sum + reason.tokens, 0) || 1;
	for (const reason of reasons) reason.share = reason.tokens / reasonTotal;

	const meta = {
		root: ROOT,
		generatedAt: Date.now(),
		sessions: sessionCount,
		workspaces: workspaces.size,
		steps: allRows.length,
		turns: new Set(allRows.map((row) => row.session + ':' + row.turn)).size,
		missSteps: miss.length,
		missRate: miss.length / clean.length,
		totalLost,
		medianLost: sorted[Math.floor(sorted.length / 2)] ?? 0,
		shortGapMissRate,
		longGapMissRate,
		excludedCompacted: excludedCompacted.length,
		excludedHeader: excludedHeader.length,
		excludedSystem: excludedSystem.length,
		excludedSeries: excludedSeries.length,
		shortGapText: shortGapMissRate === 0
			? '1 分钟以内的步几乎不失效（' + clean.filter((row) => row.gapMs < 60000).length + ' 步里 0 步超过阈值），几秒到几十秒的连续请求缓存都还在'
			: '1 分钟以内只有 ' + fmtPct(shortGapMissRate) + ' 的步真正失效（' + clean.filter((row) => row.gapMs < 60000 && row.isMiss).length + '/' + clean.filter((row) => row.gapMs < 60000).length + '），不是时间造成的',
		longGapText: '1 小时以上 ' + fmtPct(longGapMissRate) + ' 的步失效（' + clean.filter((row) => row.gapMs >= 3600000 && row.isMiss).length + '/' + clean.filter((row) => row.gapMs >= 3600000).length + '）',
	};

	fs.mkdirSync(OUT, { recursive: true });
	fs.writeFileSync(path.join(OUT, 'data.json'), JSON.stringify({ meta, correlation, buckets, reasons, steps: clean }, null, 2));
	fs.writeFileSync(path.join(OUT, 'report.html'), renderHtml({ meta, buckets, clean, correlation, reasons }));

	console.log('');
	console.log('会话 ' + meta.sessions + ' · 步 ' + meta.steps + ' · 有效 ' + clean.length + ' · 失效步 ' + miss.length + ' (' + (meta.missRate * 100).toFixed(1) + '%)');
	console.log('r=' + correlation.pearson.toFixed(3) + ' loglog=' + correlation.logPearson.toFixed(3) + ' spearman=' + correlation.spearman.toFixed(3));
	for (const bucket of buckets) {
		console.log('  ' + bucket.label.padEnd(8, ' ') + ' n=' + String(bucket.n).padStart(5) + ' 失效=' + String(bucket.missTurns).padStart(4) + ' 比例=' + (bucket.missRate * 100).toFixed(0).padStart(3) + '%' + ' 平均=' + fmtInt(bucket.avgTokens).padStart(8) + ' tok');
	}
	console.log('');
	console.log('已写 ' + path.join(OUT, 'report.html'));
	console.log('已写 ' + path.join(OUT, 'data.json'));
}

main();
