/**
 * 她自己的浏览器实例。
 *
 * 2026-10-01 起可选：不再借操作员日常那个浏览器，而是给她一个独立 profile、独立调试端口的
 * Chrome。理由当场量过：借来的浏览器里 `/new` 建的是**后台 tab**，而后台 tab 里**媒体根本加载
 * 不起来**——页面调了 `play()`，`readyState` 一直是 0、`currentTime` 不动（同步读 DOM 与定时器
 * 却都正常），闲置几分钟后整个 tab 还被冻结。启动参数治不了这一条（试过
 * `--autoplay-policy=...`）：只有把 tab 调到前台它才立刻 `readyState: 4` 播起来。有了专属实例，
 * "调到前台"就只是把她自己的窗口带上来，不会抢操作员正在用的那个窗口。
 *
 * 这个文件做三件事：
 *   1. 起停那个实例（探活 → 复用 → 才 spawn）；引擎（`cdp-engine.ts`）按配置里的端口直连它；
 *   2. 直接对它说几句 CDP：建窗口、`Target.activateTarget`、搬窗口——通用工具面里没有这些口；
 *   3. "搬到他眼前"的最后一步（抬 z 序）交给 `window-raise.ts`：CDP 改不了 z 序，那件事只有
 *      操作系统做得了。2026-10-01 量到的坑就在这：窗口搬回来了，却还压在他正用的程序底下。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { Logger } from 'cortico/core/types.ts';
import { tcpAlive } from './browser-discovery.ts';
import { raiseBrowserWindow, type RaiseResult } from './window-raise.ts';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 探活/取值用的短超时。 */
const PROBE_TIMEOUT_MS = 2000;
/** 起来之后轮询 `/json/version` 的间隔。 */
const READY_POLL_MS = 500;

export interface OwnBrowserOptions {
  /** 浏览器可执行文件（chrome.exe 的绝对路径）。 */
  exePath: string;
  /** 她的"家"：profile 与 discovery 文件都在这个根下。见 `chromeProfileDir`。 */
  home: string;
  /** 这个实例的 CDP 调试端口。 */
  cdpPort: number;
  /** 额外启动参数（给以后用；默认没有）。 */
  extraArgs?: readonly string[];
}

/**
 * profile 目录：**照 Chrome 自己的布局**放（`<home>/Google/Chrome/User Data`）。
 *
 * 为什么照抄布局：这是 Chrome 生态里各路工具（包括本包的书签历史检索）默认会找的位置，
 * 放在这儿就不需要任何额外的"指路"配置。
 */
export function chromeProfileDir(home: string): string {
  return join(home, 'Google', 'Chrome', 'User Data');
}

/**
 * 固定启动参数。每条都有理由，别顺手删：
 *
 * - `--remote-debugging-port`：给她一个调试口，我们与上游都从这里进去。
 * - `--remote-allow-origins=*`：我们直连它的 WebSocket（建窗口、搬窗口、调前台都用它；
 *   Chrome 111 起会挡掉没带来源头的连接）。
 * - `--window-position=-32000,-32000`：**她的窗口起在屏幕外**。这是 2026-10-01 夜定的默认：
 *   量到"页面在一个自己窗口里"就足以让它是 visible、媒体就能播，**根本不需要抬窗口、也不需要抢焦点**；
 *   而窗口起在屏幕外之后，连"盖到操作员屏幕上"也没有了。要给她看东西时再由 `showTarget()` 搬回来。
 * - `CalculateNativeWinOcclusion` **关掉**：Windows 上被别的窗口盖住的窗口会被判成 hidden，
 *   于是**她播着的视频会被掐掉**。关掉之后"被盖住"不再等于"看不见"。
 * - `IntensiveWakeUpThrottling` 与三个 `--disable-background*-throttling/renderer`：
 *   隐藏 tab 的定时器别再被按秒/按分钟夹（量到过：长闲置的 tab 里一个 200 毫秒定时器
 *   30 秒都没响）。
 * - `--autoplay-policy=no-user-gesture-required`：她点播放多半是 JS 点击（不是可信手势），
 *   没有这条，站点自己的 `play()` 会被拒。
 * - `--no-first-run` / `--no-default-browser-check` / `--no-service-autorun`：无人值守的实例，
 *   首次运行的向导、默认浏览器询问、开机自启都别来。
 */
export function ownBrowserArgs(opts: OwnBrowserOptions): string[] {
  const args = [
    `--user-data-dir=${resolve(chromeProfileDir(opts.home))}`,
    `--remote-debugging-port=${opts.cdpPort}`,
    '--enable-automation', // Browser.getBrowserCommandLine 需要此开关才能核对 profile。
    '--remote-allow-origins=*',
    '--window-position=-32000,-32000',
    '--window-size=1100,800',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-service-autorun',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
  ];
  for (const extra of opts.extraArgs ?? []) {
    if (extra.trim() !== '') args.push(extra.trim());
  }
  return args;
}

interface VersionInfo {
  browser: string;
  wsUrl: string;
}

/** 进程清单里的一行（只用于 Windows 上找「占着她 profile 的那个 Chrome」）。 */
export interface ChromeProcessRow {
  pid: number;
  commandLine: string;
}

// 另一个进程的工作目录和当前盘符未知，不能用本进程的 resolve 推断它的目录。
function fullWindowsPath(value: string): boolean {
  return /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value);
}

function normalizeWinPath(value: string): string {
  return value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/**
 * 只接受能明确拆分的 Windows 命令行。引号外的空格或制表符结束参数。
 * 引号前每对反斜杠表示一个反斜杠，字面引号、未闭合引号等有歧义时放弃清理。
 */
function chromeArgs(commandLine: string): string[] | null {
  if (/[\r\n\0]|""/.test(commandLine)) return null;
  const argv: string[] = [];
  let arg = '';
  let quoted = false;
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    if (ch === '"') {
      const slashes = /\\+$/.exec(arg)?.[0].length ?? 0;
      if (slashes % 2 !== 0) return null;
      arg = arg.slice(0, arg.length - slashes / 2);
      quoted = !quoted;
    } else if (!quoted && (ch === ' ' || ch === '\t')) {
      if (arg) argv.push(arg);
      arg = '';
    } else {
      arg += ch;
    }
  }
  if (quoted) return null;
  if (arg) argv.push(arg);
  return argv.slice(1); // 跳过可执行文件名
}

/**
 * 从进程清单里挑出「占着她这个 profile 的浏览器主进程」。
 *
 * Chrome 的子进程（渲染器、GPU、crashpad）命令行里带 `--type=`，它们不是拦住新实例的那一个；
 * 主进程才持有 profile 的单实例锁。比较时忽略大小写与斜杠方向：配置里可能写正斜杠，
 * 而 Windows 的进程命令行是反斜杠。
 */
export function pickProfileHolders(rows: readonly ChromeProcessRow[], profileDir: string): ChromeProcessRow[] {
  const needle = normalizeWinPath(profileDir);
  if (!fullWindowsPath(needle)) return [];
  return rows.filter((row) => {
    const args = chromeArgs(row.commandLine);
    if (!args || args.includes('--') || args.some(arg => /^(?:--?|\/)type(?:=|$)/i.test(arg))) return false;
    const dirs = args.filter(arg => /^(?:--?|\/)user-data-dir(?:=|$)/i.test(arg));
    if (dirs.length !== 1 || !dirs[0].startsWith('--user-data-dir=')) return false;
    return normalizeWinPath(dirs[0].slice('--user-data-dir='.length)) === needle;
  });
}

/** 操作员日常那个 profile 的默认位置；万一 ownBrowserHome 指到这里，绝不代他杀进程。 */
function isDefaultChromeProfile(profileDir: string): boolean {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return false;
  return normalizeWinPath(profileDir) === normalizeWinPath(join(localAppData, 'Google', 'Chrome', 'User Data'));
}

const LIST_CHROME_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ForEach-Object {
  if ($_.CommandLine) {
    $line = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($_.CommandLine))
    "{0}|{1}" -f $_.ProcessId, $line
  }
}
`.trim();

function runPowerShell(script: string, timeoutMs: number): Promise<string | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    let settled = false;
    let output = '';
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child: ChildProcess;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 已经退了
      }
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      finish(output);
    });
  });
}

async function listChromeProcesses(): Promise<ChromeProcessRow[]> {
  const output = await runPowerShell(LIST_CHROME_SCRIPT, 5000);
  if (!output) return [];
  const rows: ChromeProcessRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const separator = line.indexOf('|');
    if (separator <= 0) continue;
    const pid = Number(line.slice(0, separator));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    rows.push({ pid, commandLine: Buffer.from(line.slice(separator + 1), 'base64').toString('utf16le') });
  }
  return rows;
}

function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      const child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      child.on('error', () => resolve());
      child.on('close', () => resolve());
    } catch {
      resolve();
    }
  });
}

/** 从浏览器自己的 HTTP 口读 `/json/version`。 */
async function readVersion(cdpPort: number, timeoutMs: number): Promise<VersionInfo | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as { webSocketDebuggerUrl?: unknown; Browser?: unknown };
    const wsUrl = typeof body.webSocketDebuggerUrl === 'string' ? body.webSocketDebuggerUrl : '';
    if (!wsUrl) return null;
    return { wsUrl, browser: typeof body.Browser === 'string' ? body.Browser : '' };
  } catch {
    return null;
  }
}

export class OwnBrowser {
  private generation = 0;

  /** 只按本次发现的浏览器 WebSocket 核验，不能再用端口重新发现另一个实例。 */
  async verify(version: VersionInfo): Promise<void> {
    const conflict = new Error(`调试端口 ${this.opts.cdpPort} 冲突或无法核验专属 Chrome 的 profile，请检查端口和目录，旧实例需完全退出后重开`);
    if (!/^Chrome\//.test(version.browser) ||
        !version.wsUrl.startsWith(`ws://127.0.0.1:${this.opts.cdpPort}/devtools/browser/`)) throw conflict;
    const result = await withCdp(version.wsUrl, PROBE_TIMEOUT_MS, call => call('Browser.getBrowserCommandLine'))
      .catch(() => null) as { arguments?: unknown } | null;
    const args = result?.arguments;
    if (!Array.isArray(args)) throw conflict;
    const prefix = '--user-data-dir=';
    const profiles = args.filter((arg): arg is string => typeof arg === 'string' && arg.startsWith(prefix));
    const normalize = (path: string) => process.platform === 'win32' ? normalizeWinPath(resolve(path)) : resolve(path);
    if (profiles.length !== 1) throw conflict;
    const actual = profiles[0].slice(prefix.length);
    if (!(process.platform === 'win32' ? fullWindowsPath(actual) : isAbsolute(actual)) ||
        normalize(actual) !== normalize(chromeProfileDir(this.opts.home))) throw conflict;
  }

  private child: ChildProcess | null = null;
  private lastError = '';

  private readonly opts: OwnBrowserOptions;

  constructor(opts: OwnBrowserOptions) {
    const home = opts.home.trim();
    this.opts = { ...opts, home: home ? resolve(home) : '' };
  }

  /** 构造时固定的专属目录，书签和历史也必须从这里查找。 */
  get home(): string {
    return this.opts.home;
  }

  /** 只在自己 spawn 成功后才为真；复用来的实例不动它。 */
  get owned(): boolean {
    return this.child !== null;
  }

  get failure(): string {
    return this.lastError;
  }

  /** 这个实例的 CDP 口（不是 proxy 的口）。 */
  cdpEndpoint(): string {
    return `http://127.0.0.1:${this.opts.cdpPort}`;
  }

  /** 它现在活着吗（活着就把 `/json/version` 的回执带回来）。 */
  async probe(timeoutMs = PROBE_TIMEOUT_MS): Promise<VersionInfo | null> {
    return readVersion(this.opts.cdpPort, timeoutMs);
  }

  /**
   * 保证实例可用：先探活（活着就复用），探不到才拉起，起来后等它就绪。
   *
   * 返回 `null` 表示好了；否则是给人看的原因。不抛错：起不来要让工具去报失败，而不是这个
   * World 整个消失（与引擎那一路一致）。
   */
  async ensure(log: Logger, timeoutMs: number): Promise<string | null> {
    const generation = this.generation;
    const prepare = async (version: VersionInfo) => {
      try { await this.verify(version); } catch (error) { return describe(error); }
      if (generation !== this.generation) return '浏览器已停止';
      await this.parkWindows(log, version.wsUrl);
      return null;
    };
    const existing = await this.probe();
    if (generation !== this.generation) return '浏览器已停止';
    if (existing) return prepare(existing);
    if (await tcpAlive(this.opts.cdpPort)) {
      return `调试端口 ${this.opts.cdpPort} 已占用，无法核验专属 Chrome，请检查端口冲突`;
    }
    if (generation !== this.generation) return '浏览器已停止';

    const exe = this.opts.exePath.trim();
    if (!exe) return '没配 worlds.browser.ownBrowserExe（浏览器可执行文件的路径）';
    if (!existsSync(exe)) return `ownBrowserExe 指向的文件不存在：${exe}`;
    if (!this.opts.home.trim()) return '没配 worlds.browser.ownBrowserHome（她的浏览器"家"目录）';

    try {
      mkdirSync(chromeProfileDir(this.opts.home), { recursive: true });
    } catch (err) {
      return `建不了她的浏览器目录：${describe(err)}`;
    }

    await this.clearStaleProfileHolders(log, generation);
    if (generation !== this.generation) return '浏览器已停止';

    const args = ownBrowserArgs(this.opts);
    try {
      const child = spawn(exe, args, {
        detached: true,
        stdio: 'ignore',
        // 故意**不**用 windowsHide：那面旗会把 SW_HIDE 经 STARTUPINFO 传给子进程，Chrome 的
        // 第一个窗口（启动那次、以及重启后"恢复上次会话"出来的那个窗口）于是生来就是
        // **操作系统层面的隐藏**（量到：`IsWindowVisible=0`，任务栏连按钮都没有），
        // 而她那边 Chrome 自己还认为这窗口是 normal。chrome.exe 是 GUI 程序，不隐藏也不会弹出
        // 控制台窗口；窗口位置由 `--window-position` 定在屏幕外，所以也不会晃到他眼前。
        windowsHide: false,
      });
      child.on('error', (err) => {
        this.lastError = `拉不起浏览器：${err.message}`;
        log.error('拉不起她的浏览器', err);
      });
      child.unref(); // 别跟着本进程的退出走：World 重启时它应该还在，下次探活就能复用
      this.child = child;
      child.once('exit', () => {
        if (this.child === child) this.child = null;
      });
      log.info('已拉起她的浏览器', { exe, cdpPort: this.opts.cdpPort, home: this.opts.home });
    } catch (err) {
      return `拉不起浏览器：${describe(err)}`;
    }

    const deadline = Date.now() + Math.max(2000, timeoutMs);
    while (Date.now() < deadline) {
      const info = await readVersion(this.opts.cdpPort, PROBE_TIMEOUT_MS);
      if (generation !== this.generation) return '浏览器已停止';
      if (info) return prepare(info);
      await sleep(READY_POLL_MS);
    }
    const holders =
      process.platform === 'win32' ? pickProfileHolders(await listChromeProcesses(), chromeProfileDir(this.opts.home)) : [];
    const heldNote =
      holders.length > 0
        ? `；她的 profile 正被 Chrome 占着（PID ${holders.map((row) => row.pid).join('、')}），那个进程没带调试口就结束它再起一次`
        : '；请手动检查是否有旧 Chrome 占用专属目录，归属不明确的进程不会自动结束';
    return `浏览器起来了但调试口 ${this.opts.cdpPort} 没响应（等了 ${Math.round(timeoutMs / 1000)} 秒）${heldNote}`;
  }

  /**
   * 起之前先清掉「占着她的 profile、却没带调试口」的旧 Chrome。
   *
   * 为什么需要这一步：Chrome 认 profile 的单实例锁；同一个 profile 已经有一个进程在跑时，
   * 新启动的 chrome.exe 只是把命令行交给它然后自己退出——老进程不会中途长出调试口，于是
   * 9223 永远等不到，而报错文案却把人往 ownBrowserExe/ownBrowserHome 上引。那个进程是她这个
   * 专属实例的（不是操作员日常那个浏览器），结束它再拉起才是对的。
   *
   * 只认主进程（子进程带 `--type=`），且只动没带调试端口或管道的那些：上一次启动可能还在
   * 开端口，带了口子的进程留给它自己起完。
   */
  private async clearStaleProfileHolders(log: Logger, generation: number): Promise<void> {
    if (process.platform !== 'win32') return;
    const profileDir = chromeProfileDir(this.opts.home);
    if (isDefaultChromeProfile(profileDir)) return;
    const holders = pickProfileHolders(await listChromeProcesses(), profileDir);
    const stale = holders.filter(row => {
      const args = chromeArgs(row.commandLine);
      return args && !args.some(arg => /^(?:--?|\/)remote-debugging-(?:port|pipe)\b/i.test(arg));
    });
    if (stale.length === 0) return;
    log.warn?.('她的 profile 被一个没带调试口的 Chrome 占着：先结束它再拉起', {
      pids: stale.map((row) => row.pid),
    });
    for (const row of stale) {
      if (generation !== this.generation) return;
      await killProcessTree(row.pid);
    }
    await sleep(300);
  }

  /**
   * 把她现有的窗口都挪回屏幕外。
   *
   * 为什么要有这一步：`--window-position=-32000,-32000` 只管**启动那一刻** Chrome 自己开的窗口；
   * 而 Chrome 重启时会**把上次的窗口恢复回来**，位置是上次保存的（很可能就是"上次被他看过，
   * 停在屏幕里"的位置）——不收拾一下，重启就等于替她弹一次窗口到他屏幕上。
   * 顺手也把"上次 raise 过、一直留在屏幕内"的状态清掉。
   */
  private async parkWindows(log: Logger, wsUrl: string): Promise<void> {
    try {
      const moved = await parkWindowsOffscreen(wsUrl, PROBE_TIMEOUT_MS * 2);
      if (moved > 0) log.info('把她留在屏幕里的窗口挪回屏幕外', { moved });
    } catch (err) {
      // 挪不动不是致命错：她的窗口仍然能用，只是可能浮在他屏幕上。日志留一句就够。
      log.warn?.('挪窗口没成', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** 只关自己拉起的那个进程（连同它的子进程）。复用的实例不动。 */
  stop(): void {
    this.generation++;
    const child = this.child;
    if (!child || child.pid === undefined) return;
    this.child = null;
    try {
      child.kill();
      if (process.platform === 'win32') {
        // Chrome 是一棵进程树，杀掉主进程之后子进程不一定跟着走。
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on(
          'error',
          () => {},
        );
      }
    } catch {
      // 关不掉不该把 World 带崩
    }
  }
}

/** 直连浏览器自己的 WebSocket 说几句 CDP。上游 13 个端点里没有这些，只能自己接。 */
type CdpCall = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>;

async function withCdp<T>(cdpPort: number | string, timeoutMs: number, fn: (call: CdpCall) => Promise<T>): Promise<T> {
  const version = typeof cdpPort === 'string' ? { wsUrl: cdpPort } : await readVersion(cdpPort, timeoutMs);
  if (!version) throw new Error(`浏览器的调试口 ${cdpPort} 没响应`);

  const ws = new WebSocket(version.wsUrl);
  let seq = 0;
  const call: CdpCall = (method, params = {}, sessionId) => {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.removeEventListener('message', onMessage);
        reject(new Error(`${method} 超时`));
      }, timeoutMs);
      const onMessage = (ev: MessageEvent) => {
        let msg: { id?: number; error?: unknown; result?: unknown };
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.id !== id) return;
        clearTimeout(timer);
        ws.removeEventListener('message', onMessage);
        if (msg.error) reject(new Error(`${method} -> ${JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      };
      ws.addEventListener('message', onMessage);
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连不上浏览器的 WebSocket')), timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('连不上浏览器的 WebSocket'));
      });
    });
    return await fn(call);
  } finally {
    try {
      ws.close();
    } catch {
      // 关不掉无所谓
    }
  }
}

/** 读一个页面现在的 `document.visibilityState`（用来当回执，也用来判断"活没活"）。 */
async function visibilityOf(call: CdpCall, targetId: string): Promise<string> {
  const attached = (await call('Target.attachToTarget', { targetId, flatten: true })) as { sessionId?: unknown };
  const sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : '';
  const evaluated = (await call(
    'Runtime.evaluate',
    { expression: 'document.visibilityState', returnByValue: true },
    sessionId,
  )) as { result?: { value?: unknown } };
  return typeof evaluated.result?.value === 'string' ? evaluated.result.value : '';
}

/**
 * 建**一个她自己的窗口**装这一页（不激活）。
 *
 * 为什么不是"后台 tab"（上游 `/new` 建的就是那个）：量到过——后台 tab 里页面是 `hidden`，
 * 媒体**根本不加载**（`play()` 既不 resolve 也不 reject、`readyState` 停在 0）；而"页面在一个自己
 * 窗口里"就足以让它是 `visible`、媒体照播，**不需要抬窗口、也不需要抢焦点**。
 * `newWindow: true` + `background: true` 正好是"窗口建出来、但不激活"——他的键盘焦点不会被拿走。
 *
 * 配合启动参数里的 `--window-position=-32000,-32000`，这个窗口连"盖到他屏幕上"都没有。
 */
export async function createWindow(cdpPort: number | string, url: string, timeoutMs = 5000, signal?: AbortSignal): Promise<{ targetId: string }> {
  return withCdp(cdpPort, timeoutMs, async (call) => {
    signal?.throwIfAborted();
    const created = (await call('Target.createTarget', { url, newWindow: true, background: true })) as {
      targetId?: unknown;
    };
    const targetId = typeof created.targetId === 'string' ? created.targetId : '';
    if (!targetId) throw new Error('建窗口没拿到 targetId');
    return { targetId };
  });
}

/** "搬回屏幕内"时窗口落到哪儿：左上角留点余量，大小用它自己的。 */
const SHOW_LEFT = 90;
const SHOW_TOP = 70;

/** 屏幕外的住处：与 `ownBrowserArgs` 的 `--window-position` 同一个坐标。 */
const OFFSCREEN_LEFT = -32000;
const OFFSCREEN_TOP = -32000;

/**
 * 把她现在开着的窗口都挪回屏幕外，返回挪了几个。
 *
 * `--window-position` 只管启动那一刻 Chrome 自己开的窗口；重启时 Chrome 会把上次的窗口按
 * **保存下来的位置**恢复回来（可能是屏幕里），所以每次就绪之后顺手收拾一遍。
 */
export async function parkWindowsOffscreen(cdpPort: number | string, timeoutMs = 5000): Promise<number> {
  return withCdp(cdpPort, timeoutMs, async (call) => {
    const targets = (await call('Target.getTargets')) as { targetInfos?: Array<{ type?: unknown; targetId?: unknown }> };
    let moved = 0;
    for (const target of targets.targetInfos ?? []) {
      if (target.type !== 'page' || typeof target.targetId !== 'string') continue;
      try {
        const win = (await call('Browser.getWindowForTarget', { targetId: target.targetId })) as {
          windowId?: unknown;
          bounds?: { left?: unknown; top?: unknown };
        };
        const windowId = typeof win.windowId === 'number' ? win.windowId : 0;
        if (windowId === 0) continue;
        const left = typeof win.bounds?.left === 'number' ? win.bounds.left : OFFSCREEN_LEFT;
        const top = typeof win.bounds?.top === 'number' ? win.bounds.top : OFFSCREEN_TOP;
        // 已经在屏幕外（或已经在那个坐标上）就不动它：少一次没必要的 setWindowBounds，
        // 也少一次"顺手把窗口激活"的机会（量到过它会偶尔抢一下前台）。
        if (left <= OFFSCREEN_LEFT + 200 && top <= OFFSCREEN_TOP + 200) continue;
        await call('Browser.setWindowBounds', {
          windowId,
          bounds: { left: OFFSCREEN_LEFT, top: OFFSCREEN_TOP, windowState: 'normal' },
        });
        moved += 1;
      } catch {
        // 单个窗口挪不动不影响别的
      }
    }
    return moved;
  });
}

/**
 * 把她的某个页面**搬到他眼前**：窗口从屏幕外搬回来 + 激活 + **抬到别人窗口之上**。
 *
 * 这是"她想让他看"的动作，不是默认行为：平时她的窗口在屏幕外，媒体照样播、也不打扰他。
 * 注意 `setWindowBounds` 本身有时就会把窗口带到前面（量到过两次跑结果不一）；而 CDP 这一路
 * **改不了 z 序**——他的程序只要占着屏幕，窗口搬回来也压在底下（2026-10-01 量的就是这个），
 * 所以最后那一步交给 Windows 自己做（`raiseBrowserWindow`）。
 */
export async function showTarget(
  cdpPort: number | string,
  targetId: string,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<{ visibility: string; raise: RaiseResult }> {
  const placed = await withCdp(cdpPort, timeoutMs, async (call) => {
    const win = (await call('Browser.getWindowForTarget', { targetId })) as { windowId?: unknown };
    const windowId = typeof win.windowId === 'number' ? win.windowId : 0;
    if (windowId === 0) throw new Error('拿不到这个页面的窗口号');
    signal?.throwIfAborted();
    await call('Browser.setWindowBounds', {
      windowId,
      bounds: { left: SHOW_LEFT, top: SHOW_TOP, windowState: 'normal' },
    });
    signal?.throwIfAborted();
    await call('Target.activateTarget', { targetId });
    const visibility = await visibilityOf(call, targetId);

    // 抬窗口要认"进程 + 标题 + 位置尺寸"这三样东西，趁这条连接还在，一并问出来。
    const info = (await call('Target.getTargetInfo', { targetId }).catch(() => null)) as {
      targetInfo?: { title?: unknown };
    } | null;
    const title = typeof info?.targetInfo?.title === 'string' ? info.targetInfo.title : '';
    const procs = (await call('SystemInfo.getProcessInfo').catch(() => null)) as {
      processInfo?: Array<{ type?: unknown; id?: unknown }>;
    } | null;
    const browser = (procs?.processInfo ?? []).find((p) => p.type === 'browser');
    const pid = typeof browser?.id === 'number' ? browser.id : 0;
    const got = (await call('Browser.getWindowBounds', { windowId }).catch(() => null)) as {
      bounds?: { left?: unknown; top?: unknown; width?: unknown; height?: unknown };
    } | null;
    const expect = {
      left: typeof got?.bounds?.left === 'number' ? got.bounds.left : SHOW_LEFT,
      top: typeof got?.bounds?.top === 'number' ? got.bounds.top : SHOW_TOP,
      width: typeof got?.bounds?.width === 'number' ? got.bounds.width : 0,
      height: typeof got?.bounds?.height === 'number' ? got.bounds.height : 0,
    };
    return { visibility, title, pid, expect };
  });

  // 抬窗口那一步在 CDP 连接之外做：它要开一个 PowerShell，慢一点、失败一点，都不该把
  // 这次调用判成失败（窗口已经搬回来了，只是可能还被别的程序压着）。
  signal?.throwIfAborted();
  const raise = await raiseBrowserWindow({ pid: placed.pid, titleLike: placed.title, expect: placed.expect });
  return { visibility: placed.visibility, raise };
}

/** 把某个 tab 调到前台（并读回它的 visibilityState）。窗口在屏幕外时，这个动作不会让他看见东西。 */
export async function activateTarget(
  cdpPort: number,
  targetId: string,
  timeoutMs = 5000,
): Promise<{ visibility: string }> {
  return withCdp(cdpPort, timeoutMs, async (call) => {
    await call('Target.activateTarget', { targetId });
    return { visibility: await visibilityOf(call, targetId) };
  });
}

/**
 * 读某个页面所在窗口的位置与状态。
 *
 * 给验证与诊断用：她开页时这个窗口该是屏幕外那个坐标（`--window-position=-32000,-32000`），
 * `showTarget()` 之后该回到屏幕内。
 */
export async function windowBounds(
  cdpPort: number | string,
  targetId: string,
  timeoutMs = 5000,
): Promise<{ left: number; top: number; windowState: string }> {
  return withCdp(cdpPort, timeoutMs, async (call) => {
    const win = (await call('Browser.getWindowForTarget', { targetId })) as {
      bounds?: { left?: unknown; top?: unknown; windowState?: unknown };
    };
    const bounds = win.bounds ?? {};
    return {
      left: typeof bounds.left === 'number' ? bounds.left : 0,
      top: typeof bounds.top === 'number' ? bounds.top : 0,
      windowState: typeof bounds.windowState === 'string' ? bounds.windowState : '',
    };
  });
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
