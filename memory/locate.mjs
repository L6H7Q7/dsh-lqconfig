#!/usr/bin/env node
/**
 * 会话定位器 —— 翻 DSH 的历史对话原文
 *
 * 用法：
 *   node locate.mjs                       最近 25 个会话
 *   node locate.mjs 浏览器插件             全库搜关键词（多个词用空格 = 都要有）
 *   node locate.mjs --any 油猴 字幕        放宽：任一词命中就算
 *   node locate.mjs --dump 023abaaf        看某个会话里你说过的话
 *   node locate.mjs --dump 023abaaf --all  连我的回复和工具调用一起看
 *   node locate.mjs --stats               整体统计
 *   node locate.mjs --no-cache            强制重新解压
 *
 * 说明：只读 ~/.dsh/sessions，不改任何东西。
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  HERE,
  loadAll,
  readEvents,
  userText,
  assistantText,
  toolInfo,
  isNoise,
  padEnd,
  fmtDate,
  fmtTime,
  shortId,
} from './lib.mjs';

/* ---------- 同义词表：你说的词 vs 当时用的词 ---------- */
// 例如你说「浏览器插件」，但历史里写的是「油猴脚本」——
// 没有这张表就搜不到。aliases.json 存在时用它的内容覆盖。
const DEFAULT_ALIASES = {
  浏览器插件: ['油猴', 'userscript', 'Tampermonkey', 'extension', '扩展程序', 'lq-browser-tools'],
  油猴: ['userscript', 'Tampermonkey', '浏览器插件', 'lq-browser-tools'],
  gguf: ['llama', '启动器', 'LQ-Local', '本地模型', 'llama.cpp'],
  启动器: ['GGUF', 'llama', 'LQ-Local'],
  视频工具: ['VideoTool', '音轨', '字幕', '转码', '分离音轨'],
  网速: ['TrafficMonitor', '悬浮窗'],
  出图: ['ComfyUI', '工作流', '生图', 'LoRA', '三视图'],
  comfyui: ['工作流', '生图', 'LoRA', '出图'],
  记忆: ['memory', '记忆插件', '跨会话'],
  宠物: ['dsh-pet', '肥鱼', '桌宠'],
  破限: ['purge', 'dsh-purge', 'redteam'],
  代理: ['lqconfig', 'proxy', '节点'],
};

function loadAliases() {
  const f = join(HERE, 'aliases.json');
  if (existsSync(f)) {
    try {
      return { ...DEFAULT_ALIASES, ...JSON.parse(readFileSync(f, 'utf8')) };
    } catch {
      /* 写坏了就用默认 */
    }
  }
  return DEFAULT_ALIASES;
}

/* ---------- 模式 1：最近 N 个 ---------- */
function showRecent(list, limit) {
  const sorted = [...list].sort((a, b) => b.created - a.created).slice(0, limit);
  console.log(`最近 ${sorted.length} 个会话（共 ${list.length} 个）\n`);
  console.log(padEnd('日期', 12) + padEnd('句数', 6) + padEnd('我回复', 9) + padEnd('工具', 8) + '标题');
  console.log('-'.repeat(78));
  for (const s of sorted) {
    console.log(
      padEnd(fmtDate(s.created), 12) +
        padEnd(s.n, 6) +
        padEnd(s.myChars + '字', 9) +
        padEnd(s.tools + '次', 8) +
        s.title
    );
  }
  console.log('\n提示：node locate.mjs 关键词          搜内容');
  console.log('      node locate.mjs --dump <ID前8位>  看原文');
}

/* ---------- 模式 2：搜索 ---------- */
function search(list, words, anyMode) {
  const ALIASES = loadAliases();
  const lower = (s) => String(s).toLowerCase();
  const clean = words.filter(Boolean);
  const groups = clean.map((w) => {
    const key = Object.keys(ALIASES).find((k) => k.toLowerCase() === w.toLowerCase());
    const al = key ? ALIASES[key] : [];
    return [...new Set([w, ...al])].map(lower);
  });
  const flat = groups.flat();

  function hitText(text) {
    const t = lower(text);
    if (anyMode) return flat.some((k) => t.includes(k));
    return groups.every((g) => g.some((k) => t.includes(k)));
  }

  const hits = [];
  for (const s of list) {
    const titleHit = hitText(s.title);
    const uIdx = s.userMsgs.findIndex((m) => hitText(m));
    const aIdx = (s.myMsgs || []).findIndex((m) => hitText(m));
    if (!titleHit && uIdx < 0 && aIdx < 0) continue;
    // 优先展示"你说的话"，其次"我说的话"（很多活儿的名字是 AI 起的，只在回复里出现）
    let snippet = '';
    let from = '';
    if (uIdx >= 0) {
      snippet = s.userMsgs[uIdx];
      from = '你说的';
    } else if (aIdx >= 0) {
      snippet = s.myMsgs[aIdx];
      from = '我说的';
    } else {
      snippet = s.title;
      from = '标题';
    }
    hits.push({ ...s, snippet, from });
  }
  hits.sort((a, b) => b.created - a.created);

  console.log(`搜索「${clean.join(' ')}」→ 命中 ${hits.length} / ${list.length} 个会话`);
  const expanded = groups.filter((g) => g.length > 1);
  if (expanded.length) console.log(`（自动带了同义词：${expanded.map((g) => g.join(' / ')).join('；')}）`);
  console.log('');
  if (!hits.length) {
    console.log('一个都没中。试试 --any 放宽条件，或者用 --stats 看看库里都有什么。');
    return;
  }
  for (const s of hits) {
    console.log(`【${fmtDate(s.created)} ${fmtTime(s.created)}】${s.title}`);
    console.log(`   ${s.n} 句 · 我回复 ${s.myChars} 字 · 工具 ${s.tools} 次 · ${(s.size / 1024).toFixed(0)} KB`);
    if (s.snippet) console.log(`   ${s.from}：${s.snippet.slice(0, 150)}`);
    console.log(`   ID ${shortId(s.id).slice(0, 8)}   看原文：node locate.mjs --dump ${shortId(s.id).slice(0, 8)}`);
    console.log('');
  }
}

/* ---------- 模式 3：导出原文 ---------- */
function dump(list, key, withAll) {
  const k = String(key).replace(/^session-/, '').toLowerCase();
  let hit = list.find((s) => s.id.toLowerCase().includes(k));
  if (!hit) {
    const sorted = [...list].sort((a, b) => b.created - a.created);
    const idx = parseInt(key, 10);
    if (!Number.isNaN(idx) && idx >= 1 && idx <= sorted.length) hit = sorted[idx - 1];
  }
  if (!hit) {
    console.log(`没找到 ID 含「${key}」的会话。`);
    return;
  }
  const events = readEvents(hit.file);
  console.log('='.repeat(78));
  console.log(`会话：${hit.title}`);
  console.log(`时间：${fmtDate(hit.created)} ${fmtTime(hit.created)}`);
  console.log(`工作区：${hit.cwd || hit.ws}`);
  console.log(`ID：${hit.id}`);
  console.log('='.repeat(78));

  let turn = 0;
  for (const o of events) {
    if (o.type === 'user/message') {
      if (o.data && o.data.isSynthetic) continue;
      const s = userText(o).replace(/\s+/g, ' ').trim();
      if (!s || isNoise(s)) continue;
      turn++;
      console.log(`\n【你 · 第${turn}句】${s}`);
      continue;
    }
    if (!withAll) continue;
    if (o.type === 'assistant/message') {
      const t = assistantText(o).trim();
      if (t) console.log(`\n【我】${t}`);
      continue;
    }
    if (o.type === 'tool/call') {
      const { name, args } = toolInfo(o);
      const a = JSON.stringify(args);
      const files = [...new Set((a.match(/"[^"]{4,120}\.(?:js|json|md|yml|yaml|ts|tsx|css|html|py|bat|mjs|ps1)"/g) || []))].slice(0, 4);
      console.log(`   - ${name || '(工具)'}${files.length ? '  -> ' + files.join(', ') : ''}`);
    }
  }
  console.log('\n' + '='.repeat(78));
  console.log('（默认只显示你说的话；加 --all 可连我的回复和工具调用一起看）');
}

/* ---------- 模式 4：统计 ---------- */
function stats(list) {
  const byWs = {};
  const byMonth = {};
  let totalMsgs = 0;
  let totalSize = 0;
  for (const s of list) {
    byWs[s.ws] = (byWs[s.ws] || 0) + 1;
    const m = fmtDate(s.created).slice(0, 7);
    byMonth[m] = (byMonth[m] || 0) + 1;
    totalMsgs += s.n;
    totalSize += s.size;
  }
  console.log('=== 会话库体检 ===\n');
  console.log(`会话总数      ${list.length}`);
  console.log(`磁盘占用      ${(totalSize / 1048576).toFixed(1)} MB（压缩）`);
  console.log(`你说过的话    ${totalMsgs} 句`);
  console.log('\n=== 按工作目录 ===');
  for (const [k, v] of Object.entries(byWs).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${padEnd(k, 60)} ${v}`);
  }
  console.log('\n=== 按月 ===');
  for (const [k, v] of Object.entries(byMonth).sort()) {
    console.log(`  ${k}  ${'#'.repeat(Math.min(v, 60))} ${v}`);
  }
}

/* ---------- 入口 ---------- */
const argv = process.argv.slice(2);
const useCache = !argv.includes('--no-cache');
const args = argv.filter((a) => !a.startsWith('--'));
const list = loadAll(useCache);

if (!list.length) {
  console.log('会话目录是空的，或者 DSH_HOME 指错了位置。');
  process.exit(0);
}

if (argv.includes('--stats')) {
  stats(list);
} else if (argv.includes('--dump')) {
  const i = argv.indexOf('--dump');
  const key = argv[i + 1];
  if (!key) {
    console.log('用法：node locate.mjs --dump <ID前8位> [--all]');
    process.exit(1);
  }
  dump(list, key, argv.includes('--all'));
} else if (args.length > 0) {
  search(list, args, argv.includes('--any'));
} else {
  showRecent(list, 25);
}
