/**
 * 开发用冒烟：不经过 Cortico，直接对着本机真的浏览器走一遍（引擎就是包里的那份）。
 *
 * 两种用法：
 *
 *   1) 借操作员日常那个浏览器（原样，没变）：
 *      pnpm smoke [--browser chrome] [--url https://example.com]
 *      要求那个浏览器开着远程调试开关（browser://inspect#remote-debugging）。
 *
 *   2) 她自己的实例（2026-10-01 加的那条路）：
 *      pnpm smoke --own [--exe <chrome.exe>] [--home <她的"家">] [--cdp-port 9223]
 *
 * 第 2 种会：先把她的实例拉起来（探活→复用→才 spawn）→ **在本地跑一次"能不能播"的验证**
 * （起一个本机小服务，页面里不靠用户手势调 play()，看 currentTime 有没有走起来）→
 * **再验一次"搬到他眼前"能成**（窗口回屏幕内、且抬到了当前前台窗口之上），最后截图、关页、
 * 只关自己拉起的进程。
 *
 * 浏览器没开远程调试开关（第 1 种）或实例起不来（第 2 种）时，它会说清卡在哪并以退出码 1 结束——
 * 那是预期结果，不是脚本坏了。
 */
import { createServer, type Server } from 'node:http';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CdpEngine } from '../src/cdp-engine.ts';
import { OwnBrowser, createWindow, showTarget, windowBounds } from '../src/own-browser.ts';
import { readExpression } from '../src/page-scripts.ts';
import {
  normalizeHarvest,
  renderSearch,
  searchExpression,
  searchUrl,
  type SearchEngineId,
} from '../src/search.ts';

function arg(name: string, fallback: string): string {
  const argv = process.argv.slice(2);
  const at = argv.indexOf(`--${name}`);
  if (at >= 0 && argv[at + 1]) return argv[at + 1];
  return fallback;
}
function flag(name: string): boolean {
  return process.argv.slice(2).includes(`--${name}`);
}

const browser = arg('browser', 'chrome');
const own = flag('own');
/** 顺手再开一个真实站点看一眼；她自己的实例那条路默认不开（先看本地那条"能不能播"）。 */
const extraUrl = arg('url', own ? '' : 'https://example.com');
const exePath = arg('exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
const home = arg('home', join(tmpdir(), 'cortico-own-browser-smoke'));
const cdpPort = Number(arg('cdp-port', '9223'));
/** 搜索那一步用哪个引擎：默认 bing（国内版，唯一给真地址的那个）。 */
const searchEngine = (arg('search-engine', 'bing') as SearchEngineId);

const log = {
  child: () => log,
  info: (message: string, meta?: unknown) => console.log(`[info] ${message}`, meta ?? ''),
  warn: (message: string, meta?: unknown) => console.log(`[warn] ${message}`, meta ?? ''),
  error: (message: string, meta?: unknown) => console.log(`[error] ${message}`, meta ?? ''),
  debug: (message: string) => console.log(String(message)),
  trace: () => {},
  emit: () => {},
};

// ——— 本机测试页：验"后台 tab 播不动 / 带到前台就能播"这一条 ———

/** 30 秒的 30 Hz 正弦：样本非零（不算"静音流"），但笔记本喇叭基本发不出 30 Hz。 */
function makeWav(): Buffer {
  const sr = 44100;
  const n = sr * 30;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 30 * i) / sr) * 200), 44 + i * 2);
  return buf;
}

const MEDIA_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>媒体冒烟</title></head><body><p>probe</p>
<script>
window.__probe = { state: 'start', visibility: document.visibilityState, play: null, currentTime: 0, readyState: -1, paused: null };
(async () => {
  const a = document.createElement('audio');
  a.src = '/tone.wav';
  document.body.appendChild(a);
  window.__probe.element = a;
  try { await a.play(); window.__probe.play = 'resolved'; }
  catch (e) { window.__probe.play = 'REJECTED ' + (e && e.name); }
  setInterval(() => {
    window.__probe.visibility = document.visibilityState;
    window.__probe.currentTime = a.currentTime;
    window.__probe.readyState = a.readyState;
    window.__probe.paused = a.paused;
  }, 250);
})();
</script></body></html>`;

const MEDIA_READ = `JSON.stringify({
  visibility: window.__probe.visibility,
  play: window.__probe.play,
  currentTime: Math.round(window.__probe.currentTime * 100) / 100,
  readyState: window.__probe.readyState,
  paused: window.__probe.paused
})`;

async function withMediaServer<T>(fn: (url: string) => Promise<T>): Promise<T> {
  const wav = makeWav();
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/t.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(MEDIA_PAGE);
      return;
    }
    if (path === '/tone.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length });
      res.end(wav);
      return;
    }
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port: p } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${p}/t.html`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ——— 走一遍 ———

let ownBrowser: OwnBrowser | null = null;

if (own) {
  ownBrowser = new OwnBrowser({ exePath, home, cdpPort });
  console.log(`她的实例 = ${exePath}`);
  console.log(`  家       = ${home}`);
  console.log(`  调试口   = 127.0.0.1:${cdpPort}`);
  const problem = await ownBrowser.ensure(log, 30000);
  if (problem) {
    console.error(`实例起不来：${problem}`);
    process.exit(1);
  }
  console.log(`实例就绪（${ownBrowser.owned ? '这次拉起的' : '复用已在跑的'}）`);
}

const engine = new CdpEngine({
  browser,
  ...(ownBrowser ? { fixedPort: cdpPort, verifyEndpoint: ownBrowser.verify.bind(ownBrowser) } : {}),
});

console.log(own ? `引擎直连她的实例（127.0.0.1:${cdpPort}）` : `引擎按配置发现 ${browser} 的调试口`);

const problem = await engine.connect(log, 30000);
if (problem) {
  console.error(`浏览器没连上：${problem}`);
  if (!own) {
    console.error(`提示：${browser}://inspect/#remote-debugging 勾选「Allow remote debugging for this browser instance」。`);
  }
  await engine.stop();
  ownBrowser?.stop();
  process.exit(1);
}
console.log(`浏览器已接上：${engine.browserLabel || '未识别'} · 调试口 127.0.0.1:${engine.browserPort}`);
console.log('开始走一遍：');

/**
 * 与 World 同一条路：专属模式下建"她自己的窗口"（不激活、屏幕外），再单独导航。
 * 借他日常那个浏览器时是引擎开的后台 tab。
 */
async function openAndRead(url: string, maxChars = 1200): Promise<string> {
  let target: string;
  if (own) {
    const created = await createWindow(engine.socketEndpoint, 'about:blank', 5000);
    target = created.targetId;
    console.log(`  开了她的窗口：target=${target}`);
  } else {
    target = await engine.openBlank(30000);
    console.log(`  开了新页：target=${target}`);
  }
  await engine.navigate(target, url, 35000);
  console.log(`  导航到 ${url}`);
  const dump = await engine.evaluate(target, readExpression(null, maxChars), 30000);
  if (dump.ok) {
    const page = dump.value as { title?: string; url?: string; text?: string; links?: unknown[] };
    console.log(`  标题：${page.title ?? ''}`);
    console.log(`  地址：${page.url ?? ''}`);
    console.log(`  正文（前 300 字）：${(page.text ?? '').slice(0, 300)}`);
    console.log(`  链接：${Array.isArray(page.links) ? page.links.length : 0} 条`);
  } else {
    console.log(`  读页失败：${dump.error}`);
  }
  return target;
}

if (own) {
  const verdict = await withMediaServer(async (mediaUrl) => {
    const target = await openAndRead(mediaUrl);

    // ① 窗口该在屏幕外：她自己干活不该占他的屏幕。
    const placed = await windowBounds(engine.socketEndpoint, target, 5000);
    console.log(`  窗口位置：${JSON.stringify(placed)}`);
    const offscreen = placed.left < 0 || placed.top < 0;

    // ② 没有做过任何"调前台"，页面也该是活的、媒体在走。
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const read = await engine.evaluate(target, MEDIA_READ, 15000);
    const state = read.ok ? (read.value as string) : `读不到：${read.error}`;
    console.log(`  媒体状态（未做任何调前台）：${state}`);

    const shot = await engine.screenshot(target, 30000);
    const shotPath = join(tmpdir(), 'cortico-browser-smoke.png');
    writeFileSync(shotPath, shot);
    console.log(`  截图：${shot.length} 字节，写到 ${shotPath}`);

    // ③ "搬到他眼前"：窗口回屏幕内 + 激活 + 抬到别人窗口之上。
    const shown = await showTarget(engine.socketEndpoint, target, 5000);
    const after = await windowBounds(engine.socketEndpoint, target, 5000);
    console.log(`  showTarget 之后：visibility=${shown.visibility} 窗口=${JSON.stringify(after)}`);
    console.log(
      `  抬窗口：attempted=${shown.raise.attempted} ok=${shown.raise.ok} 原本隐藏=${shown.raise.wasHidden} ` +
        `抬的是「${shown.raise.windowTitle}」 挡着的是「${shown.raise.blockedBy}」` +
        `（置顶=${shown.raise.blockerTopmost}）` +
        (shown.raise.why ? ` why=${shown.raise.why}` : ''),
    );

    await engine.close(target, 30000);
    console.log(`  关掉了 ${target}`);

    const parsed = read.ok
      ? (JSON.parse(read.value as string) as { currentTime: number; visibility: string; paused: boolean })
      : null;
    const mediaOk = parsed !== null && parsed.currentTime > 0 && parsed.paused === false;
    const showOk = shown.visibility === 'visible' && after.left >= 0 && after.top >= 0;
    // 抬窗口这一条要真过：窗口回到屏幕内、但没有可见窗口压在它上面，他才是真看得见。
    const raiseOk = shown.raise.attempted && shown.raise.ok && shown.raise.blockedBy === '';
    return {
      pass: mediaOk && offscreen && showOk && raiseOk,
      detail:
        `屏幕外=${offscreen}（${placed.left},${placed.top}） 媒体=${mediaOk}（${state}） ` +
        `搬到眼前=${showOk}（${shown.visibility}，${after.left},${after.top}） ` +
        `抬到最前=${raiseOk}（抬的是「${shown.raise.windowTitle}」，挡着的是「${shown.raise.blockedBy}」` +
        `${shown.raise.why ? `，${shown.raise.why}` : ''}）`,
    };
  });

  if (verdict.pass) console.log(`她的浏览器这条：过 —— ${verdict.detail}`);
  else {
    console.error(`她的浏览器这条：没过 —— ${verdict.detail}`);
    await engine.stop();
    ownBrowser?.stop();
    process.exit(1);
  }
}

if (extraUrl !== '') await openAndRead(extraUrl);

/**
 * 搜索那一条（2026-10-12 加的）：对着**真的**引擎结果页跑一遍包里那段抽取函数，
 * 把她会看到的回执原样打出来。不需要任何密钥，也不碰她自己的实例之外的东西。
 *
 * 判据：条目至少一条，且**每一条都得是真地址**（Bing 那一路；跳转链接的引擎不算，见下面那句提醒）。
 */
async function searchSmoke(id: SearchEngineId): Promise<boolean> {
  const query = '怎么挑机械键盘';
  let target: string;
  if (own) {
    const created = await createWindow(engine.socketEndpoint, 'about:blank', 5000);
    target = created.targetId;
  } else {
    target = await engine.openBlank(30000);
  }
  console.log(`\n搜索（${engine}）：「${query}」`);
  await engine.navigate(target, searchUrl(id, query), 35000);
  const harvest = await engine.evaluate(target, searchExpression(id, 10), 30000);
  const normalized = harvest.ok ? normalizeHarvest(harvest.value, id) : null;
  if (!normalized) {
    console.error(`  抽取这一发没回成形的收获：${harvest.ok ? '形状不认' : harvest.error}`);
    await engine.close(target, 30000).catch(() => {});
    return false;
  }
  console.log(renderSearch(id, query, normalized, { target }));
  const ok = normalized.hits.length > 0;
  // 收页面这件事别默默失败：留一张结果页在她的窗口里，是下一眼会困惑的东西。
  const closed = await engine.close(target, 30000).then(() => true).catch(() => false);
  console.log(`  搜索这条：${ok ? '过' : '没过'}（锚点 ${normalized.anchors} 个，条目 ${normalized.hits.length} 条）${closed ? '' : `，收页面没成：${target} 可能还开着`}`);
  return ok;
}

if (!(await searchSmoke(searchEngine))) {
  console.error('搜索结果页上一条都没抽出来：引擎多半换了页面结构，或者它给了验证页。');
  await engine.stop();
  ownBrowser?.stop();
  process.exit(1);
}

// 引擎停机时会顺手关掉它自己开出来的那批后台 tab；她的窗口不在那批里，不受影响。
const browserWasOurs = ownBrowser?.owned ?? false;
await engine.stop();
ownBrowser?.stop();
if (ownBrowser) console.log(browserWasOurs ? '（她的浏览器是这次拉起的，已关）' : '（她的浏览器是复用的，没关它）');
console.log('（引擎建出来的后台 tab 已随手关掉）');
