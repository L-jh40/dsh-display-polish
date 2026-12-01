#!/usr/bin/env node
/**
 * DSH 缓存失效 × 空闲时间 分析器（只读，不改任何 DSH 文件）。
 *
 * 目标：回答「缓存失效到底跟『离上一次对话过了多久』有多强的关系」。
 *
 * 数据来源：%USERPROFILE%\.dsh\sessions\<工作区>\<会话>\session.vN.jsonl.zstd
 *   - 每个会话目录取版本号最高的那个文件（v4 > v3 > 无版本）。
 *   - 文件由很多个独立的 zstd 帧首尾相接组成（每次 append 一帧），
 *     所以不能用 zlib 的流式解压（它只读第一帧），这里按 RFC 8878 手动切帧。
 *   - 只关心 turn/start、turn/end、assistant/message（带 usage）。
 *
 * 口径（与面板 0.5.6 一致）：
 *   T_i    = 未缓存 + 缓存读 + 输出（不含缓存写：DeepSeek 侧没有）
 *   该命中 = 64 × ⌊T_{i-1} / 64⌋
 *   失效 E = 该命中 − 本步缓存读（夹到本步 prompt 以内；压缩步按 prompt − 缓存读）
 *   只统计 E > 192 tok 的失效（正常一步最多 3 块 = 192 tok 的尾差）。
 *
 * 「首步」= 每轮第一次请求。只有它的 prompt 里带着上一轮的完整上下文，
 * 所以「首步失效」才是空闲过期最直接的信号；轮内后续步的失效大多是
 * 系统提示词/工具表变化或压缩（本脚本把压缩单独计数）。
 *
 * 排除项（都会在报告里注明）：
 *   - 相邻两轮模型/提供方变了 → 缓存本来就不共享，必然全失效（routeChanged）。
 *   - 本轮首步就是压缩步 → 失效由压缩造成，不是空闲（firstCompacted）。
 *
 * 用法：
 *   node tools/cache-loss/cache-loss.mjs
 *   node tools/cache-loss/cache-loss.mjs --root "D:\other\.dsh\sessions" --out out2
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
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
const FLOOR = Number(args.floor ?? 192);
const BLOCK = 64;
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
			if (line.length === 0 || line.charCodeAt(0) !== 123) continue; // 只解析以 { 开头的行
			try { records.push(JSON.parse(line)); } catch { /* 半截行/脏行跳过 */ }
		}
	}
	return records;
}

/* ---------------- 扫会话 ---------------- */

/** 每个会话目录只取版本最高的文件（v4 > v3 > 无版本）。 */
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

/* ---------------- 逐轮计算 ---------------- */

function analyzeSession(meta, records) {
	const steps = new Map();
	const turnStart = new Map();
	const turnEnd = new Map();
	for (const record of records) {
		if (record.type === 'turn/start') turnStart.set(record.data?.turn, record.time);
		else if (record.type === 'turn/end') turnEnd.set(record.data?.turn, record.time);
		else if (record.type === 'assistant/message') {
			const usage = record.data?.usage;
			if (usage === void 0 || usage === null) continue;
			const source = record.data.message?.source ?? {};
			steps.set(record.data.turn + ':' + record.data.step, {
				turn: record.data.turn,
				step: record.data.step,
				time: record.time,
				input: usage.inputTokens ?? 0,
				cacheRead: usage.cacheReadTokens ?? 0,
				cacheWrite: usage.cacheWriteTokens ?? 0,
				output: usage.outputTokens ?? 0,
				provider: source.provider ?? '?',
				model: source.model ?? '?',
			});
		}
	}
	const byTurn = new Map();
	for (const step of steps.values()) {
		if (!byTurn.has(step.turn)) byTurn.set(step.turn, []);
		byTurn.get(step.turn).push(step);
	}
	const turns = [...byTurn.keys()].sort((a, b) => a - b);
	const rows = [];
	let previousLast = null;
	let previousEnd = null;
	for (const turn of turns) {
		const list = byTurn.get(turn).sort((a, b) => a.step - b.step);
		const start = turnStart.get(turn) ?? list[0].time;
		const end = turnEnd.get(turn) ?? list[list.length - 1].time;
		const first = list[0];
		const routeChanged = previousLast !== null && (previousLast.model !== first.model || previousLast.provider !== first.provider);
		let prevT = previousLast === null ? void 0 : previousLast.input + previousLast.cacheRead + previousLast.output;
		let firstExpected = 0;
		let firstLost = 0;
		let firstCompacted = false;
		const events = [];
		for (const step of list) {
			const prompt = step.input + step.cacheRead + step.cacheWrite;
			if (prevT !== void 0 && prevT > 0) {
				const expected = Math.floor(prevT / BLOCK) * BLOCK;
				const compacted = prompt + SHRINK < expected;
				const lost = compacted ? Math.max(0, prompt - step.cacheRead) : Math.max(0, Math.min(expected, prompt) - step.cacheRead);
				if (step === first) {
					firstExpected = expected;
					firstLost = Math.max(0, Math.min(expected, prompt) - step.cacheRead);
					firstCompacted = compacted;
				}
				if (lost > FLOOR) events.push({ step: step.step, lost, pct: expected > 0 ? Math.min(100, Math.round(lost / expected * 100)) : 100, compacted });
			}
			prevT = prompt + step.output;
		}
		const gapMs = previousEnd === null ? null : start - previousEnd;
		const miss = events.filter((event) => !event.compacted);
		rows.push({
			session: meta.session,
			workspace: meta.workspace,
			turn,
			start,
			gapMs,
			steps: list.length,
			model: first.model,
			provider: first.provider,
			routeChanged,
			firstExpected,
			firstLost,
			firstCompacted,
			events,
			missTokens: miss.reduce((sum, event) => sum + event.lost, 0),
			compactTokens: events.filter((event) => event.compacted).reduce((sum, event) => sum + event.lost, 0),
		});
		previousLast = list[list.length - 1];
		previousEnd = end;
	}
	return rows;
}

/* ---------------- 统计 ---------------- */

const BUCKETS = [
	{ lo: 0, hi: 5 / 60, label: '0–5分', short: '0–5m' },
	{ lo: 5 / 60, hi: 15 / 60, label: '5–15分', short: '5–15m' },
	{ lo: 15 / 60, hi: 30 / 60, label: '15–30分', short: '15–30m' },
	{ lo: 30 / 60, hi: 1, label: '30–60分', short: '30–60m' },
	{ lo: 1, hi: 2, label: '1–2时', short: '1–2h' },
	{ lo: 2, hi: 12, label: '2–12时', short: '2–12h' },
	{ lo: 12, hi: 24, label: '12–24时', short: '12–24h' },
	{ lo: 24, hi: 48, label: '1–2天', short: '1–2d' },
	{ lo: 48, hi: 168, label: '2–7天', short: '2–7d' },
	{ lo: 168, hi: Infinity, label: '>7天', short: '>7d' },
];

function bucketize(rows) {
	return BUCKETS.map((bucket) => {
		const set = rows.filter((row) => row.gapMs / 3600000 >= bucket.lo && row.gapMs / 3600000 < bucket.hi);
		const n = set.length;
		const misses = set.filter((row) => row.firstLost > FLOOR);
		const sum = (fn) => set.reduce((total, row) => total + fn(row), 0);
		const sorted = set.map((row) => row.firstLost).sort((a, b) => a - b);
		return {
			...bucket,
			n,
			missTurns: misses.length,
			missRate: n === 0 ? 0 : misses.length / n,
			avgMissPct: n === 0 ? 0 : sum((row) => row.firstExpected > 0 ? Math.min(1, row.firstLost / row.firstExpected) : 0) / n,
			avgTokens: n === 0 ? 0 : sum((row) => row.firstLost) / n,
			medTokens: n === 0 ? 0 : sorted[Math.floor(n / 2)],
			p90Tokens: n === 0 ? 0 : sorted[Math.floor(n * 0.9)],
		};
	});
}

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

/* ---------------- 报告 ---------------- */

const fmtInt = (value) => Math.round(value).toLocaleString('en-US');
const fmtPct = (value) => (value * 100).toFixed(value >= 0.995 ? 0 : value >= 0.1 ? 0 : 1) + '%';
const fmtK = (value) => value >= 1e6 ? (value / 1e6).toFixed(1) + 'M' : value >= 1e3 ? (value / 1e3).toFixed(value >= 1e4 ? 0 : 1) + 'k' : String(Math.round(value));
const esc = (value) => String(value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function svgBarChart(buckets, pick, options) {
	const width = 920;
	const height = 300;
	const pad = { left: 52, right: 14, top: 22, bottom: 74 };
	const innerW = width - pad.left - pad.right;
	const innerH = height - pad.top - pad.bottom;
	const slot = innerW / buckets.length;
	const barW = Math.min(44, slot * 0.58);
	const { log, max, ticks, tickLabel, valueLabel, color, highlightLast } = options;
	const toY = (value) => {
		if (!log) return pad.top + innerH * (1 - Math.max(0, Math.min(1, value / max)));
		const lo = Math.log10(options.logMin ?? 100);
		const hi = Math.log10(max);
		const v = Math.max(Math.pow(10, lo), Math.min(max, value));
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
		const fill = highlightLast && index === buckets.length - 1 ? '#ff9a62' : color;
		const labelY = y - 6 < pad.top ? y + 12 : y - 6;
		const labelFill = highlightLast && index === buckets.length - 1 ? '#ffb48a' : '#9aa1a9';
		return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" rx="3" fill="${fill}" opacity="${bucket.missTurns === 0 ? '.35' : '.9'}"/>
			<text x="${(x + barW / 2).toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" font-size="10.5" fill="${labelFill}">${esc(valueLabel(value))}</text>
			<text x="${(x + barW / 2).toFixed(1)}" y="${(pad.top + innerH + 16).toFixed(1)}" text-anchor="end" font-size="11" fill="#8d939b" transform="rotate(-38 ${(x + barW / 2).toFixed(1)} ${(pad.top + innerH + 16).toFixed(1)})">${esc(bucket.label)}（${bucket.n}）</text>`;
	}).join('');
	return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(options.title)}">
		${grid}
		<line x1="${pad.left}" x2="${width - pad.right}" y1="${pad.top + innerH}" y2="${pad.top + innerH}" stroke="#3a3d42" stroke-width="1"/>
		${bars}
	</svg>`;
}

function renderHtml(result) {
	const { meta, buckets, clean, correlation } = result;
	const cards = [
		['会话', String(meta.sessions), `${meta.workspaces} 个工作区`],
		['轮数', String(meta.turns), `有效样本 ${clean.length}`],
		['失效轮占比', fmtPct(meta.missTurnRate), `${meta.missTurns} / ${clean.length} 轮首步失效`],
		['首步累计失效', fmtK(meta.totalFirstLost) + ' tok', `中位 ${fmtInt(meta.medianFirstLost)} tok`],
		['相关系数 r', correlation.pearson.toFixed(2), 'gap(小时) × 首步失效 tok'],
		['>7 天失效率', fmtPct(buckets[buckets.length - 1].missRate), `>7 天平均失效 ${fmtPct(buckets[buckets.length - 1].avgMissPct)}`],
	].map(([key, value, note]) => `<div class="card"><div class="k">${key}</div><div class="v">${value}</div><div class="n">${note}</div></div>`).join('');

	const rows = buckets.map((bucket) => {
		const hot = bucket.missRate >= 0.9 ? ' class="hi"' : '';
		return `<tr${hot}><td>${esc(bucket.label)}</td><td>${bucket.n}</td><td>${bucket.missTurns}</td><td>${fmtPct(bucket.missRate)}</td><td>${fmtPct(bucket.avgMissPct)}</td><td>${fmtInt(bucket.avgTokens)}</td><td>${fmtInt(bucket.medTokens)}</td><td>${fmtInt(bucket.p90Tokens)}</td></tr>`;
	}).join('');

	const chartPct = svgBarChart(buckets, (bucket) => bucket.avgMissPct, {
		title: '平均首步失效比例（按距上次对话时间分桶）',
		max: 1,
		ticks: [0, 0.25, 0.5, 0.75, 1],
		tickLabel: (value) => Math.round(value * 100) + '%',
		valueLabel: (value) => value >= 0.01 ? Math.round(value * 100) + '%' : value > 0 ? '<1%' : '0',
		color: '#6f9dff',
		highlightLast: true,
	});
	const chartTokens = svgBarChart(buckets, (bucket) => bucket.avgTokens, {
		title: '平均首步失效 token（对数刻度）',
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
<title>DSH 缓存失效 × 空闲时间</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #141518; color: #d8dbe0; font: 13px/1.6 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
  .wrap { max-width: 1000px; margin: 0 auto; padding: 30px 24px 60px; }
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
  <h1>缓存失效 × 离上一次对话的时间</h1>
  <div class="sub">扫全部 DSH 会话：每次对话（轮）首步的缓存失效量，按距上一轮结束的时长分桶。数据来自 ${esc(meta.root)}。</div>
  <div class="cards">${cards}</div>

  <div class="panel">
    <h2>平均首步失效比例 <span>每轮第一次请求有多大概率打不中缓存；括号里是该桶的轮数</span></h2>
    ${chartPct}
  </div>

  <div class="panel">
    <h2>平均首步失效 token <span>对数刻度；断线越长，单次失效越贵</span></h2>
    ${chartTokens}
  </div>

  <div class="panel">
    <h2>分桶明细</h2>
    <table>
      <thead><tr><th>距上次对话</th><th>轮数</th><th>失效轮</th><th>失效轮占比</th><th>平均失效比例</th><th>平均失效 tok</th><th>中位 tok</th><th>P90 tok</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>

  <div class="panel">
    <h2>结论</h2>
    <p class="note">
      <b>相关是有的，但不是线性的：</b>间隔 15 分钟以内，首步平均只丢 ${fmtPct(buckets[0].avgMissPct)} 的上下文（基本是 3 块尾差）；
      1–2 小时升到 ${fmtPct(buckets[4].avgMissPct)}，隔夜（12–24 小时）${fmtPct(buckets[6].avgMissPct)}；
      <b>2 天以后明显变脸</b>（2–7 天 ${fmtPct(buckets[8].avgMissPct)}），<b>超过 7 天几乎必然全失效</b>（${fmtPct(buckets[9].avgMissPct)}，${fmtPct(buckets[9].missRate)} 的轮次 >${FLOOR} tok）。
      全程 Pearson r = ${correlation.pearson.toFixed(2)}（gap 小时 × 首步失效 tok），log-log r = ${correlation.logPearson.toFixed(2)}，Spearman ρ = ${correlation.spearman.toFixed(2)}。
    </p>
    <p class="note">
      <b>短间隔也会失效：</b>${fmtPct(meta.shortGapMissRate)} 的短间隔轮次（&lt;15 分钟）首步仍有 &gt;${FLOOR} tok 的失效 ——
      这些不是空闲过期，而是服务端缓存回收、系统提示词/工具表变化、或模型切换，所以「距上次对话时间」只能解释一部分。
      因此插件里真正值得提示的是「≥2 天」这种确定性较高的场景，短间隔提示会误报。
    </p>
    <p class="note">
      <b>口径：</b>失效 tok = 64×⌊T/64⌋ − 本步缓存读（压缩步按 prompt − 缓存读），T = 上一步未缓存+缓存读+输出；
      只计 &gt;${FLOOR} tok（正常一步最多 3 块未命中）；失效事件 ${meta.eventCount} 个，其中第 1 步占 ${fmtPct(meta.firstStepTokenShare)} 的失效 token。
      已剔除：相邻轮模型/提供方切换 ${meta.routeChanged} 轮、首步即压缩 ${meta.firstCompacted} 轮（这些失效与空闲无关）。
      ${meta.turnsWithoutGap} 轮是会话第一轮，没有「上一次对话」，不参与统计。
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
	const allTurns = [];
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
		allTurns.push(...rows);
		if ((index + 1) % 20 === 0) console.log('  已读 ' + (index + 1) + '/' + sessions.length + ' 个会话…');
	}

	const withGap = allTurns.filter((row) => row.gapMs !== null && row.gapMs >= 0);
	const routeChanged = withGap.filter((row) => row.routeChanged);
	const firstCompacted = withGap.filter((row) => !row.routeChanged && row.firstCompacted);
	const clean = withGap.filter((row) => !row.routeChanged && !row.firstCompacted && row.gapMs >= 0);

	const events = clean.flatMap((row) => row.events.filter((event) => !event.compacted));
	const firstStepTokens = events.filter((event) => event.step === 1).reduce((sum, event) => sum + event.lost, 0);
	const totalEventTokens = events.reduce((sum, event) => sum + event.lost, 0);
	const missTurns = clean.filter((row) => row.firstLost > FLOOR);
	const sorted = clean.map((row) => row.firstLost).sort((a, b) => a - b);

	const buckets = bucketize(clean);
	const correlation = {
		pearson: pearson(clean.map((row) => row.gapMs / 3600000), clean.map((row) => row.firstLost)),
		logPearson: pearson(clean.map((row) => Math.log1p(row.gapMs / 3600000)), clean.map((row) => Math.log1p(row.firstLost))),
		spearman: pearson(ranks(clean.map((row) => row.gapMs)), ranks(clean.map((row) => row.firstLost))),
	};
	const meta = {
		root: ROOT,
		generatedAt: Date.now(),
		sessions: sessionCount,
		workspaces: workspaces.size,
		turns: allTurns.length,
		turnsWithoutGap: allTurns.length - withGap.length,
		routeChanged: routeChanged.length,
		firstCompacted: firstCompacted.length,
		missTurns: missTurns.length,
		missTurnRate: missTurns.length / clean.length,
		totalFirstLost: clean.reduce((sum, row) => sum + row.firstLost, 0),
		medianFirstLost: sorted[Math.floor(sorted.length / 2)] ?? 0,
		shortGapMissRate: (() => {
			const short = clean.filter((row) => row.gapMs / 60000 < 15);
			return short.length === 0 ? 0 : short.filter((row) => row.firstLost > FLOOR).length / short.length;
		})(),
		eventCount: events.length,
		firstStepTokenShare: totalEventTokens === 0 ? 0 : firstStepTokens / totalEventTokens,
	};

	fs.mkdirSync(OUT, { recursive: true });
	const data = { meta, correlation, buckets, turns: clean };
	fs.writeFileSync(path.join(OUT, 'data.json'), JSON.stringify(data, null, 2));
	const html = renderHtml({ meta, buckets, clean, correlation });
	fs.writeFileSync(path.join(OUT, 'report.html'), html);

	console.log('');
	console.log('会话 ' + meta.sessions + ' · 轮 ' + meta.turns + ' · 有效样本 ' + clean.length);
	console.log('失效轮 ' + missTurns.length + ' (' + (meta.missTurnRate * 100).toFixed(1) + '%) · 首步累计失效 ' + fmtInt(meta.totalFirstLost) + ' tok');
	console.log('r=' + correlation.pearson.toFixed(3) + ' loglog=' + correlation.logPearson.toFixed(3) + ' spearman=' + correlation.spearman.toFixed(3));
	for (const bucket of buckets) {
		console.log('  ' + bucket.label.padEnd(8, ' ') + ' n=' + String(bucket.n).padStart(4) + ' 失效轮=' + String(bucket.missTurns).padStart(3) + ' 比例=' + (bucket.avgMissPct * 100).toFixed(0).padStart(3) + '%' + ' 平均=' + fmtInt(bucket.avgTokens).padStart(8) + ' tok');
	}
	console.log('');
	console.log('已写 ' + path.join(OUT, 'report.html'));
	console.log('已写 ' + path.join(OUT, 'data.json'));
}

main();
