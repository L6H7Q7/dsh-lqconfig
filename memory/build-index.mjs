#!/usr/bin/env node
/**
 * 索引生成器 —— 把 331 个会话整理成一份目录
 *
 * 生成两个文件：
 *   会话索引.md    给人看的目录（按月/按项目分组）
 *   会话索引.html  双击打开，能搜索、能折叠、点开就能看当时你说的话
 *
 * 用法：node build-index.mjs
 * 只读会话库，不修改任何原始记录。
 */

import { writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { HERE, loadAll, fmtDate, fmtTime, shortId } from './lib.mjs';

/**
 * 分类规则，分两档：
 *
 * 强特征：提到某个具体项目/产品的名字，一票决定归属（因为这种词不会误伤）。
 * 弱特征：只在强特征全都没命中时才用，避免 "dsh" 这种泛词把全部会话吞掉。
 *
 * 匹配范围 = 标题 + 全部你说的话。
 */
const STRONG = [
  {
    name: '浏览器插件 · 油猴脚本',
    desc: 'lq-browser-tools：YouTube 字幕翻译、抖音增强、网页工具',
    re: /油猴|userscript|tampermonkey|lq-browser-tools/i,
  },
  {
    name: '本地 LLM 启动器 · GGUF',
    desc: 'LQ-Local-GGUF-Launcher：模型加载、参数、打包、路径',
    re: /gguf|llama|lq-local|本地模型|模型配置/i,
  },
  {
    name: 'TrafficMonitor · 网速悬浮窗',
    desc: '网速监控、悬浮窗改造',
    re: /trafficmonitor|网速悬浮窗|悬浮窗|流量监控/i,
  },
  {
    name: '视频 · 音频处理',
    desc: '视频工具、音轨分离、字幕、转码、音色替换',
    re: /videotool|视频工具|音轨|转码|ffmpeg|音色|视频分割|分离音轨/i,
  },
  {
    name: 'AI 出图 · ComfyUI',
    desc: 'ComfyUI 工作流、LoRA、三视图、换装、生图、反推',
    re: /comfyui|三视图|换装|lora|反推|upscayl|工作流|生图|扩图/i,
  },
  {
    name: 'DSH 插件开发 · 规则与代理',
    desc: 'dsh-purge / dsh-pet / lqconfig / 记忆插件 / AGENTS 规则 / profile',
    re: /dsh-purge|dsh-pet|lqconfig|dsh-memory|dsh-context|dsh-pilot|AGENTS\.md|dsh-unrestricted|破限|redteam|cordis/i,
  },
];

const WEAK = [
  {
    name: 'DSH 日常使用',
    desc: '问 DSH 本身、模型、更新、技能、一般性使用',
    re: /dsh|deepseek harness/i,
  },
  {
    name: '系统环境 · 磁盘与硬件',
    desc: '目录整理、磁盘空间、快捷方式、硬件查询、网络排查',
    re: /磁盘|清理|目录|快捷方式|固态|硬盘|显卡|驱动|端口|进程|内存|开机/i,
  },
  {
    name: 'AI 出图 · ComfyUI',
    desc: '出图、改图、提示词、图片处理',
    re: /生图|修图|图片|提示词|角色|模型|出图/i,
  },
];

/**
 * 补充特征：前面都没命中时才试。这里装那些"确实是一件事、但不是项目"的主题。
 */
const AUX = [
  {
    name: '网络 · 代理 · VPN',
    desc: '机场节点、代理规则、Clash、追云、区域限制',
    re: /vpn|机场|节点|代理|proxy|flclash|追云|clash|lqconfig 代理/i,
  },
  {
    name: '网页抓取 · 浏览器自动化',
    desc: '浏览器 MCP、AutoClicker、抓 B 站/抖音/YouTube 内容',
    re: /浏览器mcp|autoclicker|抓取|爬取|b站|bilibili|抖音|youtube|油管|网页内容|聊天记录/i,
  },
  {
    name: '环境排查 · 小毛病',
    desc: '右键菜单、快捷键、OneDrive、路径、PowerShell、扫码跳转',
    re: /右键|快捷键|onedrive|路径|powershell|扫码|跳转|exe|托盘|字体|编码/i,
  },
];

const FALLBACK = { name: '其它', desc: '没命中任何具体分类' };

/** 三层判定：强特征一票决定 → 弱特征算分 → 补充特征 → 其它 */
function classify(s) {
  if (s.n === 0) return { name: '空壳 / 损坏', desc: '没有任何你说的话，可以删' };
  const text = (s.title + ' ' + s.userMsgs.join(' ')).toLowerCase();

  for (const c of STRONG) {
    if (c.re.test(text)) return c;
  }

  let best = null;
  let bestScore = 0;
  for (const c of WEAK) {
    const m = text.match(new RegExp(c.re.source, 'gi'));
    const score = m ? m.length : 0;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  if (best) return best;

  for (const c of AUX) {
    if (c.re.test(text)) return c;
  }
  return FALLBACK;
}

const list = loadAll(true);
if (!list.length) {
  console.log('会话库是空的，没东西可生成。');
  process.exit(0);
}

// 分组
const buckets = new Map();
for (const c of [...STRONG, ...WEAK, ...AUX, FALLBACK, { name: '空壳 / 损坏', desc: '没有任何你说的话，可以删' }]) {
  buckets.set(c.name, { name: c.name, desc: c.desc, items: [] });
}
for (const s of list) {
  const c = classify(s);
  if (!buckets.has(c.name)) buckets.set(c.name, { name: c.name, desc: c.desc || '', items: [] });
  buckets.get(c.name).items.push(s);
}
const groups = [...buckets.values()].filter((g) => g.items.length > 0);
for (const g of groups) g.items.sort((a, b) => b.created - a.created);

const totalMsgs = list.reduce((a, s) => a + s.n, 0);
const totalMB = (list.reduce((a, s) => a + s.size, 0) / 1048576).toFixed(1);
const stamp = new Date();
const stampStr = `${fmtDate(stamp.getTime())} ${fmtTime(stamp.getTime())}`;

/* ---------------- 生成 Markdown ---------------- */
let md = '';
md += '# 会话索引\n\n';
md += `> 生成时间：${stampStr}　共 **${list.length}** 个会话　你说过 **${totalMsgs}** 句话　占用 ${totalMB} MB\n`;
md += '>\n';
md += '> 重新生成：`node build-index.mjs`　　看原文：`node locate.mjs --dump <ID前8位>`\n\n';
md += '---\n\n';

md += '## 分组总览\n\n';
md += '| 分组 | 会话数 |\n|---|---|\n';
for (const g of groups) md += `| ${g.name} | ${g.items.length} |\n`;
md += '\n---\n\n';

for (const g of groups) {
  md += `## ${g.name}（${g.items.length} 个）\n\n`;
  if (g.desc) md += `*${g.desc}*\n\n`;
  for (const s of g.items) {
    const id = shortId(s.id).slice(0, 8);
    md += `- **${fmtDate(s.created)}**　${s.title}　<span>${s.n} 句 · ${(s.size / 1024).toFixed(0)} KB</span>　\`${id}\`\n`;
  }
  md += '\n';
}
writeFileSync(join(HERE, '会话索引.md'), md, 'utf8');

/* ---------------- 生成 HTML ---------------- */
const data = groups.map((g) => ({
  name: g.name,
  desc: g.desc || '',
  items: g.items.map((s) => ({
    id: shortId(s.id).slice(0, 8),
    fullId: s.id,
    t: s.title,
    d: fmtDate(s.created),
    tm: fmtTime(s.created),
    n: s.n,
    my: s.myChars,
    tools: s.tools,
    kb: Math.round(s.size / 1024),
    msgs: s.userMsgs.slice(0, 80),
  })),
}));

const payload = JSON.stringify({
  stamp: stampStr,
  genAt: stamp.getTime(),
  total: list.length,
  totalMsgs,
  totalMB,
  groups: data,
}).replace(/</g, '\\u003c');

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>会话索引 · DSH 历史对话</title>
<style>
  :root{
    --bg:#0d1117; --panel:#161b22; --panel2:#1c2129; --line:#2a313c;
    --fg:#e6edf3; --dim:#8b949e; --acc:#4a9eff; --acc2:#3fb950; --warn:#d29922;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);
       font:14px/1.6 "Microsoft YaHei","Segoe UI",system-ui,sans-serif}
  header{position:sticky;top:0;z-index:10;background:rgba(13,17,23,.96);
         border-bottom:1px solid var(--line);padding:16px 22px}
  h1{margin:0 0 4px;font-size:19px;font-weight:600}
  .meta{color:var(--dim);font-size:12.5px}
  .meta b{color:var(--acc2);font-weight:600}
  .bar{margin-top:12px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
  #q{flex:1;min-width:240px;padding:9px 13px;border-radius:7px;border:1px solid var(--line);
     background:var(--panel);color:var(--fg);font-size:14px;outline:none}
  #q:focus{border-color:var(--acc)}
  .chip{padding:5px 11px;border-radius:999px;border:1px solid var(--line);
        background:var(--panel);color:var(--dim);cursor:pointer;font-size:12.5px;user-select:none}
  .chip:hover{border-color:var(--acc);color:var(--fg)}
  .chip.on{background:var(--acc);border-color:var(--acc);color:#fff}
  main{padding:18px 22px 60px;max-width:1180px;margin:0 auto}
  .group{margin-bottom:14px;border:1px solid var(--line);border-radius:10px;
         background:var(--panel);overflow:hidden}
  .gh{padding:12px 16px;cursor:pointer;display:flex;align-items:center;gap:10px;
      background:var(--panel2);user-select:none}
  .gh:hover{background:#222834}
  .gh .arrow{color:var(--dim);transition:transform .15s;font-size:11px}
  .group.open .gh .arrow{transform:rotate(90deg)}
  .gh .gn{font-weight:600;font-size:14.5px}
  .gh .gd{color:var(--dim);font-size:12px;margin-left:4px}
  .gh .gc{margin-left:auto;color:var(--acc);font-size:12.5px;white-space:nowrap}
  .items{display:none}
  .group.open .items{display:block}
  .item{padding:9px 16px;border-top:1px solid var(--line);display:flex;gap:12px;align-items:baseline}
  .item:hover{background:#1a1f27}
  .item .d{color:var(--dim);font-size:12.5px;white-space:nowrap;font-variant-numeric:tabular-nums}
  .item .t{flex:1;cursor:pointer}
  .item .t:hover{color:var(--acc)}
  .item .s{color:var(--dim);font-size:11.5px;white-space:nowrap}
  .item .id{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:#57606a;
            cursor:pointer}
  .item .id:hover{color:var(--acc)}
  .msgs{display:none;padding:6px 16px 14px 16px;background:#0f141b;border-top:1px dashed var(--line)}
  .item.expanded + .msgs{display:block}
  .msgs .m{padding:5px 0 5px 14px;border-left:2px solid var(--line);margin:3px 0;
           color:#c9d1d9;font-size:13px}
  .msgs .m::before{content:attr(data-i);color:var(--dim);margin-right:8px;font-size:11px}
  .msgs .hint{color:var(--dim);font-size:12px;padding-top:6px}
  .msgs code{background:#1c2129;padding:1px 6px;border-radius:4px;color:var(--acc2);
             font-family:ui-monospace,Consolas,monospace;font-size:12px}
  .empty{padding:40px;text-align:center;color:var(--dim)}
  .toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);
         background:var(--acc2);color:#04120a;padding:9px 18px;border-radius:8px;
         font-size:13px;font-weight:600;opacity:0;transition:opacity .2s;pointer-events:none}
  .toast.show{opacity:1}
  .stale{display:none;background:#2d2410;border:1px solid var(--warn);color:#f0d78c;
         padding:10px 16px;margin:12px 22px 0;border-radius:8px;font-size:13px;line-height:1.7}
  .stale code{background:#3a2f14;padding:1px 6px;border-radius:4px;color:#ffd76e;
              font-family:ui-monospace,Consolas,monospace}
</style>
</head>
<body>
<header>
  <h1>会话索引</h1>
  <div class="meta">生成于 <span id="stamp"></span>　共 <b id="tot"></b> 个会话　你说过 <b id="totm"></b> 句话　占用 <b id="mb"></b> MB</div>
  <div class="bar">
    <input id="q" placeholder="搜索标题、或者你说过的原话…（试试：油猴 / GGUF / 字幕 / 悬浮窗）" autocomplete="off">
    <span class="chip on" data-f="all">全部</span>
    <span class="chip" data-f="recent">近 30 天</span>
    <span class="chip" data-f="big">大工程（10句+）</span>
    <span class="chip" data-f="empty">空壳</span>
  </div>
</header>
<div class="stale" id="stale"></div>
<main id="main"></main>
<div class="toast" id="toast"></div>
<script>
const DB = ${payload};

let filter = 'all';
let keyword = '';

function recentCut(){ return Date.now() - 30*86400*1000; }

function keep(s){
  if (filter === 'big' && s.n < 10) return false;
  if (filter === 'empty' && s.n > 0) return false;
  if (filter === 'recent'){
    const t = new Date(s.d + 'T00:00:00').getTime();
    if (t < recentCut()) return false;
  }
  if (keyword){
    const k = keyword.toLowerCase();
    if (s.t.toLowerCase().includes(k)) return true;
    return s.msgs.some(m => m.toLowerCase().includes(k));
  }
  return true;
}

function render(){
  const main = document.getElementById('main');
  let html = '';
  let shown = 0;
  for (const g of DB.groups){
    const items = g.items.filter(keep);
    if (!items.length) continue;
    shown += items.length;
    html += '<div class="group ' + (keyword || filter!=='all' ? 'open':'open') + '">';
    html += '<div class="gh"><span class="arrow">▶</span><span class="gn">' + esc(g.name) + '</span>';
    if (g.desc) html += '<span class="gd">' + esc(g.desc) + '</span>';
    html += '<span class="gc">' + items.length + ' 个</span></div><div class="items">';
    for (const s of items){
      html += '<div class="item">' +
        '<span class="d">' + s.d.slice(5) + ' ' + s.tm + '</span>' +
        '<span class="t">' + esc(s.t) + '</span>' +
        '<span class="s">' + s.n + '句 · 我' + s.my + '字 · ' + s.tools + '次工具</span>' +
        '<span class="id" title="点击复制原文命令" data-id="' + s.id + '">' + s.id + '</span>' +
        '</div>';
      html += '<div class="msgs">';
      if (s.msgs.length){
        s.msgs.forEach((m,i) => { html += '<div class="m" data-i="' + (i+1) + '">' + esc(m) + '</div>'; });
      } else {
        html += '<div class="hint">这个会话里没有你说过的话（空壳，可以删）。</div>';
      }
      html += '<div class="hint">看完整原文（含我的回复）：<code>node locate.mjs --dump ' + s.id + ' --all</code></div>';
      html += '</div>';
    }
    html += '</div></div>';
  }
  if (!shown) html = '<div class="empty">没有匹配的会话。换个关键词试试。</div>';
  main.innerHTML = html;
  bind();
}

function bind(){
  document.querySelectorAll('.gh').forEach(el => {
    el.onclick = () => el.parentElement.classList.toggle('open');
  });
  document.querySelectorAll('.item .t').forEach(el => {
    el.onclick = () => el.parentElement.classList.toggle('expanded');
  });
  document.querySelectorAll('.item .id').forEach(el => {
    el.onclick = (e) => {
      e.stopPropagation();
      const cmd = 'node locate.mjs --dump ' + el.dataset.id;
      navigator.clipboard.writeText(cmd).then(()=>toast('已复制：' + cmd));
    };
  });
}

function esc(s){
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

let tt;
function toast(msg){
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(tt); tt = setTimeout(()=>t.classList.remove('show'), 1800);
}

document.getElementById('stamp').textContent = DB.stamp;
document.getElementById('tot').textContent = DB.total;
document.getElementById('totm').textContent = DB.totalMsgs;
document.getElementById('mb').textContent = DB.totalMB;

const q = document.getElementById('q');
q.oninput = () => { keyword = q.value.trim(); render(); };

document.querySelectorAll('.chip').forEach(c => {
  c.onclick = () => {
    document.querySelectorAll('.chip').forEach(x => x.classList.remove('on'));
    c.classList.add('on');
    filter = c.dataset.f;
    render();
  };
});

render();

// 过期提醒：索引是快照，超过 3 天就在页面顶部挂条横幅
(function checkStale() {
  const days = (Date.now() - DB.genAt) / 86400000;
  if (days < 3) return;
  const el = document.getElementById('stale');
  el.style.display = 'block';
  el.innerHTML =
    '<b>这份索引是 ' + Math.floor(days) + ' 天前生成的</b>，之后的对话不在本页。<br>' +
    '要看到最新的：双击 <code>刷新索引.bat</code>，或者跟 DSH 说一声「刷新会话索引」。<br>' +
    '（搜索和定位是<b>实时</b>的，不受本页过期影响 —— 只有这个页面会停在生成那一刻）';
})();
</script>
</body>
</html>`;

writeFileSync(join(HERE, '会话索引.html'), html, 'utf8');

/* ---------------- 控制台汇报 ---------------- */
console.log(`生成完成：${list.length} 个会话 / ${totalMsgs} 句真话 / ${totalMB} MB\n`);
console.log('分组结果：');
for (const g of groups) {
  console.log(`  ${g.name.padEnd(24, ' ')} ${String(g.items.length).padStart(4)} 个`);
}
console.log(`\n已写入：\n  ${join(HERE, '会话索引.md')}\n  ${join(HERE, '会话索引.html')}`);

// 追加一行运行记录：被计划任务静默调用时看不到控制台输出，靠这个文件查
try {
  appendFileSync(join(HERE, 'refresh-index.log'), `[${stampStr}] 重建完成 ${list.length} 个会话 / ${totalMsgs} 句真话 / ${totalMB} MB\n`, 'utf8');
} catch {
  /* 日志写不进不影响主流程 */
}
