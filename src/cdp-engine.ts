/**
 * 进程内的 CDP 引擎：直接对浏览器说话，不再经过任何外部 proxy。
 *
 * 0.4.0 起 web-access 不再是依赖：原先那个 cdp-proxy 子进程做的事（发现浏览器、一条浏览器级
 * WebSocket、按 target 扁平会话、端口防探测），全部搬进这个类。移植时逐条对照
 * 上游 v2.5.4（eze-is/web-access，MIT）的实现，语义保持一致；THIRD_PARTY_NOTICES 里有说明。
 *
 * 这个类只管机械的事——发现、连接、把命令发出去、把回执拆成人能读的形状。
 * 什么时候用哪个工具、失败了怎么解释，是 World 与 bot 的事。
 */
import { access, constants, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import type { Logger } from 'cortico/core/types.ts';
import { discoverFixedPort, discoverToggledBrowser, type DebugPortDiscovery } from './browser-discovery.ts';

/** `targets()` 里我们关心的字段。 */
export interface PageTarget {
  targetId: string;
  url: string;
  title: string;
}

/** `info()` 的回执。 */
export interface PageInfo {
  title: string;
  url: string;
  ready: string;
}

export type EvalResult = { ok: true; value: unknown } | { ok: false; error: string };

/** 引擎明确报的错。`status` 用来区分「参数问题」（400）与「连接/命令问题」（其余）。 */
export class EngineError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}

/** 失败归类。World 拿它决定该说哪句话；这里只认形状，不写文案。 */
export type EngineFailureKind = 'unreachable' | 'not-connected' | 'command-timeout' | 'relay';

/**
 * 把引擎的报错归成几类。
 *
 * 为什么要分类（2026-09-30 那条诊断）：「连不上浏览器」「命令没回话」「浏览器没连上」原先在
 * World 那边都贴同一句「去开远程调试」，于是「站点打不开」被念成「浏览器没连上」——bot 照着自己
 * 手里 `browser_tabs` 列得出 25 个页面这一点，都读出了矛盾。**只有前两类真的与浏览器/开关有关。**
 *
 * 顺序有讲究：`CDP 命令超时` 是引擎自己报的，先按正文认出来，别落进「连接」那一档。
 * 「页面不存在或已关闭」也不算连接问题——读一个已被回收的页面是常见操作，把它归进「去开开关」
 * 会把她往错的方向带（0.4.0 起有意与上游的 `attach 失败` 分开）。
 */
export function classifyEngineError(err: EngineError): EngineFailureKind {
  if (/CDP 命令超时/.test(err.message)) return 'command-timeout';
  if (err.status === 0) return 'unreachable';
  if (/远程调试|WebSocket 未连接|无法获取|attach 失败/i.test(err.message)) return 'not-connected';
  return 'relay';
}

export interface CdpEngineOptions {
  /** 操作哪个浏览器：`chrome` / `edge` / `chromium`。借操作员的浏览器时用于发现。 */
  browser: string;
  /**
   * 配了专属实例时：直接连这个调试端口，跳过发现。
   * 那个实例由 World 起停（`own-browser.ts`），端口是我们自己定的，不需要发现。
   */
  fixedPort?: number;
  verifyEndpoint?: (version: VersionInfo) => Promise<void>;
}

interface VersionInfo {
  wsUrl: string;
  browser: string;
}

const VERSION_TIMEOUT_MS = 5000;
/** 每条 CDP 命令的兜底超时——上游是固定 30 秒；没有给调用方超时的路径都用它。 */
const COMMAND_TIMEOUT_MS = 30_000;

export class CdpEngine {
  private lifecycle = new AbortController();
  private ws: WebSocket | null = null;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (msg: CdpResponse) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  /** targetId → 扁平会话 id。 */
  private readonly sessions = new Map<string, string>();
  private readonly attaching = new Map<string, Promise<string>>();
  /** 已启用端口拦截的会话，避免重复启用。 */
  private readonly guardedSessions = new Set<string>();
  /** stop() 只关本引擎创建的后台 tab。闲置回收由 World 统一负责。 */
  private readonly managed = new Set<string>();
  private discovery: DebugPortDiscovery | null = null;
  private connecting: Promise<void> | null = null;
  constructor(private readonly opts: CdpEngineOptions) {}

  get socketEndpoint(): string {
    if (!this.connected) throw new EngineError('WebSocket 未连接', 500);
    return this.ws!.url;
  }

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /** 浏览器的 CDP 端口。连上之后才有；专属实例模式在连上之前就知道。 */
  get browserPort(): number {
    return this.opts.fixedPort ?? this.discovery?.port ?? 0;
  }

  /** `/json/version` 报的浏览器名（例如 `Chrome/138.0.7204.97`），没连上时为空。 */
  get browserLabel(): string {
    return this.discovery?.browser ?? '';
  }

  /** 浏览器自己的 HTTP 调试口（视频模块的 puppeteer 从这里进）。 */
  httpEndpoint(): string {
    return `http://127.0.0.1:${this.browserPort}`;
  }

  // ——— 连接 ———

  /**
   * 确保已连上浏览器：没连上就发现 + 建连。返回 null 表示好了，否则是给人看的原因。
   * 不抛错：起不来要让工具去报失败，而不是这个 World 整个消失。
   *
   * 与上游一致的细节：连接断开时**清掉发现缓存**——浏览器可能被重启到了别的端口，下次重新发现。
   */
  async connect(log: Logger | null, timeoutMs: number): Promise<string | null> {
    if (this.connected) return null;
    if (this.ws) this.disconnected(this.ws);
    if (this.connecting) {
      try {
        await this.connecting;
        return null;
      } catch (err) {
        return describe(err);
      }
    }
    if (this.lifecycle.signal.aborted) this.lifecycle = new AbortController();
    const pending = this.connecting = this.establish(log, timeoutMs, this.lifecycle.signal);
    try {
      await pending;
      return null;
    } catch (err) {
      return describe(err);
    } finally {
      if (this.connecting === pending) this.connecting = null;
    }
  }

  private async establish(log: Logger | null, timeoutMs: number, signal: AbortSignal): Promise<void> {
    // 发现是确定性的：开关没开、文件不在，重试也是同样结果——所以只在「端口活着但没应答」
    // 这个真正瞬时的形状上轮询（浏览器可能正在重启）。发现失败当场报，一次工具调用不被拖住。
    if (!this.discovery) {
      const found = await this.discover();
      signal.throwIfAborted();
      this.discovery = found;
      log?.info(
        this.opts.fixedPort ? '连她的专属实例' : '发现浏览器调试口',
        { port: found.port, browser: found.browser },
      );
    }
    const deadline = Date.now() + Math.max(1000, timeoutMs);
    let lastProblem = '';
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const discovery = this.discovery;
      // 候选一：`/json/version` 给的地址（完整的 HTTP 发现面）。专属实例走的一直是这条。
      const version = await readVersion(discovery.port, signal);
      signal.throwIfAborted();
      if (version) {
        if (this.opts.verifyEndpoint) {
          await this.opts.verifyEndpoint(version);
          signal.throwIfAborted();
        }
        this.discovery = { ...discovery, browser: version.browser };
        try {
          await this.openSocket(version.wsUrl, remaining(deadline), signal);
        } catch (err) {
          if (!signal.aborted) this.discovery = null; // ws 地址可能是旧的（浏览器重启过）：作废，下次重新发现
          throw err;
        }
        return;
      }
      // 候选二：发现文件里那行 ws 路径直连。有些浏览器对新式开关只留 WebSocket 这一个口，
      // HTTP 发现端点一律不应答——上游 web-access 走的就是这一条（它从不调 /json/version）。
      if (discovery.wsPath && !this.opts.verifyEndpoint) {
        try {
          await this.openSocket(`ws://127.0.0.1:${discovery.port}${discovery.wsPath}`, Math.min(remaining(deadline), 3000), signal);
          log?.info('HTTP 发现端点不应答，改用发现文件里的 ws 路径直连', { port: discovery.port });
          return;
        } catch {
          // 两条都不通，走下面的报错
        }
      }
      lastProblem = discovery.wsPath
        ? `发现 ${discovery.browser} 的调试口（端口 ${discovery.port}），但它不应答调试请求：` +
          'HTTP 发现端点与 WebSocket 都不工作。这不是开关没开（发现文件在、端口也在听）——' +
          '常见原因是浏览器还没就绪或有安全软件拦本机调试端口；过一会儿重试，或改用她自己的专属实例（ownBrowser）。'
        : this.opts.fixedPort
          ? `她的浏览器的调试口 ${discovery.port} 没响应`
          : `端口 ${discovery.port} 上的浏览器没应答 /json/version`;
      await sleep(500);
    }
    signal.throwIfAborted();
    this.discovery = null;
    throw new Error(lastProblem || '连浏览器超时');
  }

  private async discover(): Promise<DebugPortDiscovery> {
    if (this.opts.fixedPort) return discoverFixedPort(this.opts.fixedPort);
    return discoverToggledBrowser(this.opts.browser);
  }

  private openSocket(wsUrl: string, timeoutMs: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        cleanup();
        try { ws.close(); } catch { /* 没开成无所谓 */ }
        reject(new Error(`连不上浏览器的 WebSocket（${timeoutMs} 毫秒没开成）`));
      }, Math.max(1000, timeoutMs));
      const onOpen = () => { cleanup(); this.attachSocket(ws); resolve(); };
      const onError = () => { cleanup(); try { ws.close(); } catch { /* 同上 */ } reject(new Error('连不上浏览器的 WebSocket')); };
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onError);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
      };
      signal.addEventListener('abort', onError, { once: true });
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
    });
  }

  private attachSocket(ws: WebSocket): void {
    this.ws = ws;
    ws.addEventListener('message', (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String(ev.data)) as CdpMessage;
      } catch {
        return;
      }
      if (process.env.CDP_DEBUG) console.error(`[cdp<<] id=${msg.id ?? '-'} method=${msg.method ?? '-'} len=${String(ev.data).length}`);
      if (msg.method === 'Target.detachedFromTarget' && typeof msg.params?.sessionId === 'string') {
        const detached = msg.params.sessionId;
        this.guardedSessions.delete(detached);
        for (const [target, session] of this.sessions) {
          if (session === detached) this.sessions.delete(target);
        }
      }
      // 端口防探测：页面想摸调试口，当场拒掉。别的本地服务一概不拦。
      if (msg.method === 'Fetch.requestPaused' && msg.params && msg.sessionId) {
        void this.send(
          'Fetch.failRequest',
          { requestId: msg.params.requestId, errorReason: 'ConnectionRefused' },
          msg.sessionId,
          5000,
        ).catch(() => {});
      }
      if (typeof msg.id === 'number') {
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.pending.delete(msg.id);
          waiter.resolve(msg);
        }
      }
    });
    ws.addEventListener('close', () => this.disconnected(ws));
    ws.addEventListener('error', () => {
      try { ws.close(); } catch { /* close 自己会走上面的分支 */ }
    });
  }

  private disconnected(ws: WebSocket): void {
    if (ws !== this.ws) return;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new EngineError('WebSocket 未连接（连接已断开）', 500));
    }
    this.pending.clear();
    this.ws = null;
    this.sessions.clear();
    this.attaching.clear();
    this.guardedSessions.clear();
    // 掉线后页面可能仍在，重连后继续按原归属回收，stop 才清空。
    this.discovery = null;
  }

  // ——— 命令 ———

  private send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = COMMAND_TIMEOUT_MS, signal?: AbortSignal): Promise<CdpResult> {
    signal?.throwIfAborted();
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new EngineError('WebSocket 未连接（浏览器没连上或刚断开）', 500));
    }
    const id = ++this.seq;
    const abort = () => {
      const waiter = this.pending.get(id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      waiter.reject(signal!.reason);
    };
    return new Promise<CdpResult>((resolve, reject) => {
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new EngineError(`CDP 命令超时: ${method}`, 500));
      }, Math.max(1000, timeoutMs));
      this.pending.set(id, {
        resolve: (msg) => {
          if (msg.error) {
            reject(new EngineError(`${method} -> ${JSON.stringify(msg.error)}`, 500));
          } else {
            resolve((msg.result ?? {}) as CdpResult);
          }
        },
        reject,
        timer,
      });
      const wire = JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params });
      if (process.env.CDP_DEBUG) console.error(`[cdp>>] id=${id} method=${method}`);
      ws.send(wire);
    }).finally(() => signal?.removeEventListener('abort', abort));
  }

  /** 拿到一个 target 的扁平会话；顺手把端口防探测装上。 */
  private async session(targetId: string, timeoutMs: number): Promise<string> {
    // 同一页共享整个初始化过程，包括 Fetch.enable。取消一个调用不影响其他等待者。
    const pending = this.attaching.get(targetId);
    if (pending) return pending;
    const known = this.sessions.get(targetId);
    if (known) return known;
    const task = this.attach(targetId, timeoutMs);
    this.attaching.set(targetId, task);
    try { return await task; }
    finally { if (this.attaching.get(targetId) === task) this.attaching.delete(targetId); }
  }

  private async attach(targetId: string, timeoutMs: number): Promise<string> {
    const ws = this.ws;
    let result: { sessionId?: unknown };
    try {
      result = await this.send('Target.attachToTarget', { targetId, flatten: true }, undefined, timeoutMs);
    } catch (err) {
      // 上游把这种错原样抛成 `attach 失败: …`。最常见的两种要分开说：
      // 目标没了是日常（页面被关掉/回收了），连接问题是事故（要去开开关）。
      if (/No target with given id|Not attached/i.test(describe(err))) {
        throw new EngineError(`页面不存在或已关闭（target ${targetId}）。用 browser_tabs 看一眼现在还有哪些页面。`, 500);
      }
      throw new EngineError(`attach 失败: ${describe(err)}`, 500);
    }
    const sessionId = typeof result.sessionId === 'string' ? result.sessionId : '';
    if (!sessionId) throw new EngineError('attach 失败: 没有回 sessionId', 500);
    if (ws !== this.ws || !this.attaching.has(targetId)) throw new EngineError('页面连接已断开', 500);
    this.sessions.set(targetId, sessionId);
    await this.enablePortGuard(sessionId);
    if (ws !== this.ws || this.sessions.get(targetId) !== sessionId) {
      this.guardedSessions.delete(sessionId);
      throw new EngineError('页面连接已断开', 500);
    }
    return sessionId;
  }

  /** 拦截页面对本浏览器调试口的探测（反风控）。Fetch 域装不上不影响主流程。 */
  private async enablePortGuard(sessionId: string): Promise<void> {
    const port = this.browserPort;
    if (!port || this.guardedSessions.has(sessionId)) return;
    try {
      await this.send(
        'Fetch.enable',
        {
          patterns: [
            { urlPattern: `http://127.0.0.1:${port}/*`, requestStage: 'Request' },
            { urlPattern: `http://localhost:${port}/*`, requestStage: 'Request' },
          ],
        },
        sessionId,
        5000,
      );
      this.guardedSessions.add(sessionId);
    } catch {
      // 装不上就算了
    }
  }

  isBackgroundTab(target: string): boolean { return this.managed.has(target); }

  /**
   * 停机：把本引擎建出来的页面关掉（与上游 proxy 退出时的行为一致），然后断开 WebSocket。
   * 她的窗口（`createWindow` 建的）与操作员自己的页面**都不在** `managed` 里，不受影响。
   */
  async stop(): Promise<void> {
    this.lifecycle.abort();
    this.connecting = null;
    const ws = this.ws;
    if (ws) {
      const targets = [...this.managed.keys()];
      for (const targetId of targets) {
        try {
          await this.send('Target.closeTarget', { targetId }, undefined, 1000);
        } catch {
          // 关不掉就算了
        }
      }
    }
    this.managed.clear();
    const closing = ws && ws.readyState !== WebSocket.CLOSED
      ? new Promise<void>(resolve => ws.addEventListener('close', () => resolve(), { once: true }))
      : null;
    try { ws?.close(); } catch { /* 已经关了 */ }
    await closing;
    this.ws = null;
    this.sessions.clear();
    this.attaching.clear();
    this.guardedSessions.clear();
    this.discovery = null;
  }

  // ——— 工具用的那组调用 ———

  /** 列出浏览器里的页面。连不上浏览器时抛 EngineError。 */
  async targets(timeoutMs: number): Promise<PageTarget[]> {
    await this.ensureConnected(timeoutMs);
    const managedBefore = [...this.managed];
    const result = await this.send('Target.getTargets', {}, undefined, timeoutMs);
    const infos = Array.isArray(result.targetInfos) ? result.targetInfos : [];
    const pages = infos
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .filter((item) => item.type === 'page')
      .map((item) => ({
        targetId: typeof item.targetId === 'string' ? item.targetId : '',
        url: typeof item.url === 'string' ? item.url : '',
        title: typeof item.title === 'string' ? item.title : '',
      }))
      .filter((target) => target.targetId !== '');
    const live = new Set(pages.map(page => page.targetId));
    for (const target of managedBefore) {
      if (!live.has(target)) this.managed.delete(target);
    }
    return pages;
  }

  /**
   * 新建一个**空白**后台 tab，返回 targetId。
   *
   * 调用方（world.ts）拆成「建页 → 导航」两步、拿到 id 先认下来，防孤儿页面——这条契约从
   * proxy 时代原样保留。这里只负责建页与登记。
   */
  async openBlank(timeoutMs: number, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    await this.ensureConnected(timeoutMs);
    // 发出后必须等到 targetId，取消时调用者才能回收本次创建的空白页。
    signal?.throwIfAborted();
    const result = await this.send('Target.createTarget', { url: 'about:blank', background: true }, undefined, timeoutMs);
    const targetId = typeof result.targetId === 'string' ? result.targetId : '';
    if (!targetId) throw new EngineError('建页面没拿到 targetId', 500);
    this.managed.add(targetId);
    return targetId;
  }

  async info(target: string, timeoutMs: number): Promise<PageInfo> {
    const sessionId = await this.session(target, timeoutMs);
    const result = await this.send(
      'Runtime.evaluate',
      { expression: 'JSON.stringify({title: document.title, url: location.href, ready: document.readyState})', returnByValue: true },
      sessionId,
      timeoutMs,
    );
    const raw = result.result?.value;
    try {
      const parsed = JSON.parse(String(raw ?? '')) as { title?: unknown; url?: unknown; ready?: unknown };
      return {
        title: typeof parsed.title === 'string' ? parsed.title : '',
        url: typeof parsed.url === 'string' ? parsed.url : '',
        ready: typeof parsed.ready === 'string' ? parsed.ready : '',
      };
    } catch {
      return { title: '', url: '', ready: '' };
    }
  }

  /**
   * 在页面里求值。
   *
   * 异常当值带回来（`wrapExpression` 在页面里接住），所以 `exceptionDetails` 只剩语法错误一种——
   * 与上游 `/eval` 的回执形状一致。
   */
  async evaluate(target: string, expression: string, timeoutMs: number, signal?: AbortSignal): Promise<EvalResult> {
    signal?.throwIfAborted();
    const sessionId = await this.session(target, timeoutMs);
    signal?.throwIfAborted();
    let result: CdpResult;
    try {
      result = await this.send(
        'Runtime.evaluate',
        { expression: wrapExpression(expression), returnByValue: true, awaitPromise: true },
        sessionId,
        timeoutMs,
        signal,
      );
    } catch (err) {
      if (err instanceof EngineError) return { ok: false, error: explainEvalError(err) };
      throw err;
    }
    const details = result.exceptionDetails;
    if (details) {
      // 包装器自己编译不过（几乎总是模型给的表达式有语法错）才会走到这里——
      // 给的话与「页面里抛错」不同：要告诉它这里只收表达式。
      const text = typeof details.text === 'string' ? details.text : '页面里的这段 JS 抛了错';
      return { ok: false, error: explainEvalError(new EngineError(text, 400)) };
    }
    const payload = result.result?.value;
    if (payload && typeof payload === 'object') {
      const outcome = payload as { ok?: unknown; value?: unknown; error?: unknown };
      if (outcome.ok === true) return { ok: true, value: outcome.value };
      if (outcome.ok === false) {
        return { ok: false, error: typeof outcome.error === 'string' ? outcome.error : '页面里的这段 JS 抛了错' };
      }
    }
    return { ok: true, value: payload };
  }

  async click(target: string, selector: string, native: boolean, timeoutMs: number, signal?: AbortSignal): Promise<{ tag: string; text: string }> {
    signal?.throwIfAborted();
    const sessionId = await this.session(target, timeoutMs);
    signal?.throwIfAborted();
    if (!native) {
      // JS 层面点击：简单快速，覆盖大多数场景。
      const selectorJson = JSON.stringify(selector);
      const result = await this.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
        const el = document.querySelector(${selectorJson});
        if (!el) return { error: '未找到元素: ' + ${selectorJson} };
        if (el.matches(':disabled') || el.closest('button:disabled, [inert], [aria-disabled="true"]')) {
          return { error: '目标已禁用，请重新查看页面' };
        }
        el.scrollIntoView({ block: 'center' });
        el.click();
        return { clicked: true, tag: el.tagName, text: (el.textContent || '').slice(0, 100) };
      })()`,
          returnByValue: true,
          awaitPromise: true,
        },
        sessionId,
        timeoutMs,
      );
      const value = result.result?.value as { tag?: unknown; text?: unknown; error?: unknown } | undefined;
      if (!value || value.error) {
        throw new EngineError(typeof value?.error === 'string' ? value.error : '页面上没有这个元素', 400);
      }
      return { tag: typeof value.tag === 'string' ? value.tag : '', text: typeof value.text === 'string' ? value.text : '' };
    }
    // 真鼠标：先量出元素中心，再发一对浏览器级鼠标事件。算用户手势，能触发文件对话框、
    // 绕过反自动化检测；`target=_blank` 的链接只有它能开出新页面。
    const selectorJson = JSON.stringify(selector);
    const coordResult = await this.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
        const el = document.querySelector(${selectorJson});
        if (!el) return { error: '未找到元素: ' + ${selectorJson} };
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        if (el.matches(':disabled') || el.closest('[inert], [aria-disabled="true"]') ||
            !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
          return { error: '目标不可见或已禁用，请重新查看页面' };
        }
        const rect = el.getBoundingClientRect();
        const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
        const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
        if (right <= left || bottom <= top) return { error: '目标没有可见区域，请重新查看页面' };
        const x = (left + right) / 2, y = (top + bottom) / 2;
        const hit = document.elementFromPoint(x, y);
        if (!hit || !el.contains(hit) || hit.closest(':disabled, [aria-disabled="true"]')) {
          return { error: '点击位置被遮挡或不可用，请重新查看页面' };
        }
        // 按钮内的文字或图标可代为命中，列表行内的另一个操作不能代替整行。
        const action = 'button, a[href], area[href], input, select, textarea, label, summary, iframe, ' +
          'audio[controls], video[controls], [contenteditable]:not([contenteditable="false"]), [tabindex], [onclick]';
        const roles = new Set(['button','link','checkbox','radio','switch','combobox','textbox','searchbox',
          'listbox','option','menuitem','menuitemcheckbox','menuitemradio','slider','spinbutton','tab','treeitem','scrollbar']);
        for (let child = hit; child !== el; child = child.parentElement) {
          const interactive = (child.getAttribute('role') || '').toLowerCase().split(/\\s+/).some(r => roles.has(r));
          if (child.matches(action) || child.onclick || interactive) {
            return { error: '点击位置命中另一个可操作控件，未点击，请核对目标选择器' };
          }
        }
        return { x, y, tag: el.tagName, text: (el.textContent || '').slice(0, 100) };
      })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
      timeoutMs,
    );
    const coord = coordResult.result?.value as { x?: unknown; y?: unknown; tag?: unknown; text?: unknown; error?: unknown } | undefined;
    if (!coord || coord.error || typeof coord.x !== 'number' || typeof coord.y !== 'number') {
      throw new EngineError(typeof coord?.error === 'string' ? coord.error : '量不出元素的位置', 400);
    }
    signal?.throwIfAborted();
    // 按下后必须配对释放，不能因为调用中途取消留下按住的鼠标。
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: coord.x, y: coord.y, button: 'left', clickCount: 1 }, sessionId, timeoutMs);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: coord.x, y: coord.y, button: 'left', clickCount: 1 }, sessionId, timeoutMs);
    return {
      tag: typeof coord.tag === 'string' ? coord.tag : '',
      text: typeof coord.text === 'string' ? coord.text : '',
    };
  }

  async setFiles(target: string, selector: string, files: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const sessionId = await this.session(target, timeoutMs);
    signal?.throwIfAborted();
    await this.send('DOM.enable', {}, sessionId, timeoutMs);
    const doc = await this.send('DOM.getDocument', {}, sessionId, timeoutMs);
    const root = (doc.root as { nodeId?: unknown } | undefined)?.nodeId;
    if (typeof root !== 'number') throw new EngineError('拿不到页面的 DOM 根', 500);
    const node = await this.send('DOM.querySelector', { nodeId: root, selector }, sessionId, timeoutMs);
    const nodeId = node.nodeId;
    if (typeof nodeId !== 'number' || nodeId === 0) {
      throw new EngineError(`未找到元素: ${selector}`, 400);
    }
    const expected: Array<{ name: string; size: number }> = [];
    for (const file of files) {
      signal?.throwIfAborted();
      try {
        const info = isAbsolute(file) ? await stat(file) : null;
        if (!info?.isFile()) throw new Error('invalid file');
        await access(file, constants.R_OK);
        expected.push({ name: basename(file), size: info.size });
      } catch {
        throw new EngineError('请提供存在且可读的普通文件的绝对路径，未挂载任何文件', 400);
      }
    }
    // 前后均检查同一个 DOM 对象，避免重新查选择器时读到替换后的控件。
    signal?.throwIfAborted();
    const resolved = await this.send('DOM.resolveNode', { nodeId }, sessionId, timeoutMs);
    const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId;
    if (!objectId) throw new EngineError('无法核验上传控件', 400);
    let checkId: string | undefined;
    try {
      signal?.throwIfAborted();
      // 用页内闭包保留原表单对象，能识别相同 id 的替换表单，也不在 DOM 上写标记。
      const check = await this.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function () {
          const form = this.form, name = this.name;
          return () => {
            if (!this.isConnected || !(this instanceof HTMLInputElement) || this.type !== 'file') return null;
            const files = Array.from(this.files, file => ({name: file.name, size: file.size}));
            const detached = !!(form && name) && (this.form !== form || this.name !== name || this.matches(':disabled'));
            return {disabled: this.matches(':disabled'), multiple: this.multiple, detached, files};
          };
        }`,
      }, sessionId, timeoutMs);
      checkId = check.result?.objectId;
      if (!checkId) throw new EngineError('无法核验上传控件', 400);
      const inspect = async () => {
        const reply = await this.send('Runtime.callFunctionOn', {
          objectId: checkId, returnByValue: true, functionDeclaration: 'function () { return this(); }',
        }, sessionId, timeoutMs);
        return reply.result?.value as { disabled: boolean; multiple: boolean; detached: boolean; files: typeof expected } | null;
      };
      signal?.throwIfAborted();
      const field = await inspect();
      if (!field || field.disabled) throw new EngineError('目标不是可用的文件上传控件', 400);
      if (files.length > 1 && !field.multiple) throw new EngineError('此控件只允许上传一个文件，未挂载任何文件', 400);
      signal?.throwIfAborted();
      await this.send('DOM.setFileInputFiles', { nodeId, files: [...files] }, sessionId, timeoutMs);
      const actual = await inspect().catch(() => null);
      if (actual?.detached) {
        throw new EngineError('附件字段已更改或禁用，无法确认会随原表单提交。页面可能已处理附件，请先核对，勿直接重传', 400);
      }
      const mounted = actual?.files;
      if (!Array.isArray(mounted) || mounted.length !== expected.length ||
          expected.some(({name, size}, i) => mounted[i]?.name !== name || mounted[i]?.size !== size)) {
        throw new EngineError('无法确认全部文件已按原样挂载，请先核对页面上的附件再提交或重试', 500);
      }
      return mounted.length;
    } finally {
      if (checkId) await this.send('Runtime.releaseObject', { objectId: checkId }, sessionId, timeoutMs).catch(() => {});
      await this.send('Runtime.releaseObject', { objectId }, sessionId, timeoutMs).catch(() => {});
    }
  }

  async scroll(target: string, opts: { y?: number; direction?: string }, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const sessionId = await this.session(target, timeoutMs);
    signal?.throwIfAborted();
    const y = typeof opts.y === 'number' && Number.isFinite(opts.y) ? Math.round(Math.abs(opts.y)) : 3000;
    let js: string;
    switch (opts.direction) {
      case 'top':
        js = 'window.scrollTo(0, 0); "scrolled to top"';
        break;
      case 'bottom':
        js = 'window.scrollTo(0, document.body.scrollHeight); "scrolled to bottom"';
        break;
      case 'up':
        js = `window.scrollBy(0, -${y}); "scrolled up ${y}px"`;
        break;
      default:
        js = `window.scrollBy(0, ${y}); "scrolled down ${y}px"`;
        break;
    }
    const result = await this.send('Runtime.evaluate', { expression: js, returnByValue: true }, sessionId, timeoutMs);
    // 等懒加载触发——与上游同样的固定等待。
    await sleep(800);
    return typeof result.result?.value === 'string' ? result.result.value : '';
  }

  /** 导航失败也可能以成功的协议响应返回，先检查 errorText。 */
  async navigate(target: string, url: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const sessionId = await this.session(target, timeoutMs);
    signal?.throwIfAborted();
    const stopLoading = () => { void this.send('Page.stopLoading', {}, sessionId, 1000).catch(() => {}); };
    signal?.addEventListener('abort', stopLoading, { once: true });
    try {
      const result = await this.send('Page.navigate', { url }, sessionId, timeoutMs, signal);
      if (typeof result.errorText === 'string' && result.errorText) throw new EngineError(result.errorText, 400);
      await this.waitForLoad(sessionId, timeoutMs, signal);
    } finally {
      signal?.removeEventListener('abort', stopLoading);
    }
  }

  async back(target: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const sessionId = await this.session(target, timeoutMs);
    const history = async () => {
      signal?.throwIfAborted();
      const { currentIndex, entries } = await this.send('Page.getNavigationHistory', {}, sessionId, timeoutMs);
      if (typeof currentIndex !== 'number' || !Array.isArray(entries) || typeof entries[currentIndex]?.id !== 'number') {
        throw new EngineError('无法读取页面历史', 500);
      }
      return { current: entries[currentIndex].id as number, previous: entries[currentIndex - 1]?.id as number | undefined };
    };
    const { current, previous } = await history();
    if (previous === undefined) return false;
    signal?.throwIfAborted();
    await this.send('Page.navigateToHistoryEntry', { entryId: previous }, sessionId, timeoutMs);
    // 同一 URL 也能有多条历史。旧页可能已 complete，先等条目切换再查加载状态。
    const deadline = Date.now() + Math.min(timeoutMs, 15_000);
    do {
      const id = (await history()).current;
      if (id === previous) {
        await this.waitForLoad(sessionId, timeoutMs, signal);
        if ((await history()).current === previous) return true;
        break;
      }
      if (id !== current) break;
      await sleep(100);
    } while (Date.now() < deadline);
    throw new EngineError('未能确认回到上一条历史记录，请先查看当前页面', 400);
  }

  async close(target: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.ensureConnected(timeoutMs);
    signal?.throwIfAborted();
    try {
      await this.send('Target.closeTarget', { targetId: target }, undefined, timeoutMs);
    } catch (err) {
      // 已由用户或浏览器关闭，目标状态已经达成。其他失败保留归属供重试。
      if (!/No target with given id/i.test(describe(err))) throw err;
    }
    const session = this.sessions.get(target);
    if (session) this.guardedSessions.delete(session);
    this.sessions.delete(target);
    this.attaching.delete(target);
    this.managed.delete(target);
  }

  /** 截图。回原始 PNG 字节，绕开文件路径的编码坑。 */
  async screenshot(target: string, timeoutMs: number): Promise<Uint8Array> {
    const sessionId = await this.session(target, timeoutMs);
    const result = await this.send('Page.captureScreenshot', { format: 'png' }, sessionId, timeoutMs);
    if (typeof result.data !== 'string') throw new EngineError('截图没有回数据', 500);
    return new Uint8Array(Buffer.from(result.data, 'base64'));
  }

  // ——— 内部 ———

  private async ensureConnected(timeoutMs: number): Promise<void> {
    if (this.lifecycle.signal.aborted) throw new EngineError('浏览器已停止', 500);
    if (this.connected) return;
    const problem = await this.connect(null, Math.min(timeoutMs, 8000));
    if (problem) throw new EngineError(problem, 0);
  }

  /**
   * 等页面加载：每 500ms 轮询一次 `readyState`。
   *
   * 为什么不用 `Page.loadEventFired`：上游就是轮询的——事件版会被 SPA 的软导航、错误页的重定向
   * 这些形状坑到，轮询口径虽笨但见到的就是页面自己说的状态。预算用完**不算失败**。
   */
  private async waitForLoad(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.send('Page.enable', {}, sessionId, 5000, signal).catch(() => {});
    const budget = Math.min(15_000, Math.max(3000, timeoutMs));
    const deadline = Date.now() + budget;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      try {
        const result = await this.send(
          'Runtime.evaluate',
          { expression: 'JSON.stringify({ ready: document.readyState, url: location.href })', returnByValue: true },
          sessionId,
          Math.min(10_000, COMMAND_TIMEOUT_MS),
          signal,
        );
        const raw = result.result?.value;
        const state = typeof raw === 'string' ? (JSON.parse(raw) as { ready?: unknown; url?: unknown }) : null;
        if (state?.ready === 'complete') return;
      } catch {
        // 这一次没问到就算了：页面可能正卡着，下一轮再试
      }
      signal?.throwIfAborted();
      if (!this.connected) throw new EngineError('WebSocket 未连接', 500);
      await sleep(500);
    }
  }
}

// ——— 模块级小工具 ———

/**
 * 把模型给的表达式包成「异常也当值」的异步求值。
 *
 * 用 `eval` 的写法在开了 CSP 的站点上会被 `unsafe-eval` 拦掉，所以这里是把源码原样拼进来的；
 * 代价是只收表达式（`SKILL.md` 的约定本来也是表达式）。要跑多行语句时，让模型自己包成
 * `(async () => { ... })()` 并在里面 return。
 */
export function wrapExpression(expression: string): string {
  return [
    '(async () => {',
    '  try {',
    `    const __v = await (${expression});`,
    '    return { ok: true, value: (() => {',
    '      const v = __v;',
    '      if (v === null || v === undefined) return v;',
    '      const t = typeof v;',
    '      if (t === "string" || t === "number" || t === "boolean") return v;',
    '      if (t === "function") return "[function " + (v.name || "anonymous") + "]";',
    '      if (v.nodeType && v.nodeName) return "[DOM " + v.nodeName + (v.id ? "#" + v.id : "") + "]";',
    '      try { JSON.stringify(v); return v; } catch (e) { return "[不可序列化的值] " + String(v); }',
    '    })() };',
    '  } catch (err) {',
    '    return { ok: false, error: String((err && err.stack) || err) };',
    '  }',
    '})()',
  ].join('\n');
}

/** 把语法错误也补上该怎么办。 */
function explainEvalError(err: EngineError): string {
  const message = err.message;
  const looksLikeSyntax = err.status === 400 || /Uncaught|SyntaxError|Unexpected/i.test(message);
  if (looksLikeSyntax) {
    return (
      `页面里那段 JS 没能执行（${message}）。` +
      '这里只收表达式；要跑多行语句，自己包成 (async () => { ... })() 并在里面 return 一个值。'
    );
  }
  return `页面里那段 JS 没能执行（${message}）。`;
}

/** 从浏览器自己的 HTTP 口读 `/json/version`。 */
async function readVersion(port: number, signal: AbortSignal): Promise<VersionInfo | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(VERSION_TIMEOUT_MS)]),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { webSocketDebuggerUrl?: unknown; Browser?: unknown };
    const wsUrl = typeof body.webSocketDebuggerUrl === 'string' ? body.webSocketDebuggerUrl : '';
    if (!wsUrl) return null;
    return { wsUrl, browser: typeof body.Browser === 'string' ? body.Browser : '' };
  } catch {
    return null;
  }
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: { sessionId?: unknown; requestId?: unknown; targetInfo?: { targetId?: unknown } } & Record<string, unknown>;
  sessionId?: string;
  error?: unknown;
  result?: unknown;
}

type CdpResponse = { id?: number; error?: unknown; result?: unknown };
type CdpResult = Record<string, unknown> & {
  result?: { value?: unknown; type?: unknown; objectId?: string };
  exceptionDetails?: { text?: unknown };
  targetInfos?: unknown;
  targetId?: unknown;
  sessionId?: unknown;
  data?: unknown;
  root?: unknown;
  nodeId?: unknown;
};

function remaining(deadline: number): number {
  return Math.max(1000, deadline - Date.now());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
