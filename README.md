# cortico-world-browser

> **0.4.0 起装完包就是全部**：浏览器引擎在包内，直接对浏览器的调试口说 CDP，不再需要安装任何上游项目。
> 唯一的"外部"是浏览器本身——借操作员日常那个浏览器时，要先在浏览器里打开远程调试开关
> （这是浏览器自己的安全开关，任何包都替你开不了）；给她配专属实例则零配置。
> 步骤见下面「怎么装」。

Owner: `src/definition.ts`

把本机浏览器的调试口（Chromium 的 CDP）接成一个 World：
bot 能在浏览器里搜索、开页、读页、点击、填表、上传、滚动、截图，能查本机的书签与历史，
接的是操作员日常那个浏览器时还能自己看一眼他在干什么（拉取式，见下面的「事件」）。

两种接法：

- **借他日常那个浏览器**（默认）：带着他所有网站的登录态，页面开在后台 tab 里。`browser_close`
  只接受 bot 自己开的页面——关掉他自己开着的页面是不可逆的，机械上就该拦。
- **给她自己的实例**（`ownBrowser: true`）：本 World 拉起一个专属 Chrome（独立 profile 与调试端口），
  每个页面开在**它自己的窗口**里、窗口停在**屏幕外**——媒体照播，但操作员看不见、键盘焦点也不会被抢。
  她要打断他时才用 `browser_focus` 把某个页面搬到他眼前。代价是登录态不共享，要用的站点得在这个
  profile 里登一次。

## 在 Coopanion(Coo)上使用

已在 **Coopanion 0.2.5**(Windows x64 便携版)上装机验收:市场里检查与安装成功,重启后**导入成功**;
搜索面板与 B 站播放面板都能打开,设置页显示搜索配置;专属 Chrome 与引擎连接在线;
六个工具在真实浏览器上依次走通(打开、输入、点击、读回、看标签、关闭),读回了本地测试页里提交的内容;
真模型也跑过一轮(模型自己 `browser_open` 读页面 → 用别的工具干活 → `browser_close`)。
这一次没有测 B 站扫码登录与视频播放,也没测 DeepSeek / Tavily 这类付费搜索 API(要账号与密钥)。
借操作员的浏览器时,"开远程调试开关"这一步在 Coo 上同样要自己动手,Coopanion 不会代劳;
专属实例模式没有这一步。

Coo 的扩展市场默认可能走镜像源(npmmirror),镜像上偶尔还没有新版本 —— 检查时报「registry 没有给出
cortico-world-browser 的 x.y.z 版本」,就把 Coo 的扩展源改成官方 `https://registry.npmjs.org` 再装。
装完或改过配置要**整进程重启** Coo 才生效(只重启 World 不够,端口与 profile 会按旧值走)。

**遇到问题**:去 GitHub 开 issue —— https://github.com/biliye/cortico-world-browser/issues;
或者到 QQ 群里 @筆離嘢(和作者名同名)。附上 Coo 版本、本包版本和报错截图,再说清是「连不上浏览器」
「浏览器没连上」还是「页面没打开」那一类 —— 回执里会写明,照着贴就行。

## 市场标签

按官方索引仓的 [TAGS.md](https://github.com/Pal-AI-Lab/cortico-extensions/blob/main/TAGS.md) 声明了五个标签：

- **`internet`**：搜索、抓取正文、读网页 —— 词表里「让 bot 读取或操作互联网内容」；
- **`browser`**：真正操作一个浏览器（开页、点击、填表、截图），不是只调 HTTP 接口；
- **`video`**：陪看 B 站视频、读字幕与弹幕；
- **`external-setup`**：借操作员的浏览器时，要先在那个浏览器里打开远程调试开关（专属实例模式不用）；
- **`high-cost`**（提示级）：观看视频时每 15 秒投一张画面拼图，还会读字幕与弹幕，token 消耗比普通工具快。

市场维护者还为本包标记了 `unsafe` 和 `sensitive-data`。浏览器能打开和上传本地文件、查询书签和历史。专属 profile 隔离登录态，文件权限仍取决于运行账号。视频观看期间会自动采样。

卡片图标是包内
`assets/icon.svg`，英文界面显示 `Browser`（`cortico.locales.en`）。

## 怎么装

要求 **Cortico 0.2.0 及以上**（扩展契约 `world` 6；0.1.x 不认识这个版本号，装载时直接拒绝）。

- **扩展市场**：控制台「扩展 → 扩展市场」搜 `cortico-world-browser`，点安装，然后重启进程。
  npm 上的包已经带好 `dist/webui.js`，不用自己构建。
- **手动**：在部署目录里 `corepack pnpm add --ignore-workspace cortico-world-browser --registry=https://registry.npmjs.org/`
  （本机默认源常是只读镜像，要显式指官方源），或在控制台里安装本包目录。

装完还要做两件事，否则 `preflight` 会拦住 World：

1. 填 `worlds.browser.browser`（`chrome` / `edge` / `chromium`），必须是你要操作的那一个；
2. 按下一节打开那个浏览器的远程调试开关（**专属实例模式跳过这一步**）。

然后启用 `worlds.browser`，默认会在时间线看到 `browser.ready`；Browser 详情页出现「搜索设置」与「B 站授权」面板。

## 从源码构建

1. `corepack pnpm install && corepack pnpm build:webui` —— 面板产物 `dist/webui.js` 必须先打出来；
   `dist/` 不进包的 git，从仓库克隆后要自己 build（npm 包里已带好）；
2. 装进部署，重启进程，再按上一节启用并填写配置。

| 文件 | 内容 |
|---|---|
| `src/definition.ts` | `WorldDefinition`：id、label、默认配置段、`preflight` |
| `src/config.ts` | 配置段类型、默认值、控制台配置组 |
| `src/world.ts` | `World` 实现：起停、通用与视频工具、闲置回收、`webUi()` |
| `src/cdp-engine.ts` | 包内的 CDP 引擎：浏览器级 WebSocket、扁平会话、端口防探测 |
| `src/browser-discovery.ts` | 借操作员的浏览器时发现调试口（`DevToolsActivePort`，严格匹配） |
| `src/find-url.ts` | 书签与历史检索（书签 JSON + `node:sqlite` 历史） |
| `src/search.ts` | `browser_search` 的引擎表、抽取表达式与回执排版（纯函数，不带浏览器） |
| `src/search-settings.ts` / `src/search-service.ts` | 搜索配置、优先级路由、失败切换和密钥设置 |
| `src/search-api.ts` | DeepSeek Search/Fetch、Tavily Search/Extract 接口适配 |
| `src/own-browser.ts` | 她自己的实例：起停、直接说 CDP（建窗口 / 激活 / 搬窗口） |
| `src/window-raise.ts` | "搬到他眼前"的最后一步：抬 z 序（CDP 做不到，交给 Windows 的 `SetWindowPos`） |
| `src/page-scripts.ts` | 注入页面执行的 JS：读页（穿 Shadow DOM 与 iframe）、填表 |
| `src/ENV_PROMPT.md` | 环境提示词模板，占位符 `{{browser.label}}` / `{{browser.kind}}` / `{{browser.front}}` |
| `scripts/smoke.ts` | 开发用冒烟：对着真的浏览器走一遍开页、读页、截图；`--own` 时含"能不能播"与"抬不抬得起来" |
| `tests/` | 干装载、起停、工具回执、变化聚合、专属实例、focus 回执话术；假浏览器是一个真的会说 CDP 的服务 |

## 配置

`worlds.browser` 段。必填一项：`browser`（`chrome` / `edge` / `chromium`，
必须是你要操作的那一个）；漏填由 `preflight` 拦下。
0.3.x 的 `skillDir` 与 `port` 两项已删除——旧配置里残留的值无害，读进来不再被使用。

借操作员的浏览器时，要打开对应浏览器的远程调试开关：地址栏进 `chrome://inspect#remote-debugging`
（Edge 是 `edge://inspect#remote-debugging`），勾选「Allow remote debugging for this browser instance」。
没打开时 World 会投一条 `browser.down`，工具回失败并说明这一步——不是这个包坏了。

**给她自己的实例**时不用动任何开关，但要把这几项配齐（漏了 `preflight` 会逐条点名）：

| 项 | 填什么 |
|---|---|
| `ownBrowser` | `true` |
| `ownBrowserExe` | `chrome.exe` 的绝对路径（专属实例只拉 Chrome） |
| `ownBrowserHome` | 她的"家"目录。profile 落在 `<home>\Google\Chrome\User Data` |
| `ownBrowserPort` | 这个实例的调试端口，默认 `9223`（别和 9222 上的日常浏览器撞） |
| `bringToFront` | 默认 `true`：**允不允许她打断你**（把某个页面搬到你眼前）。这不是"页面能不能播"的开关——她的页面默认在屏幕外，媒体照样播 |
| `emitReadyEvent` | 默认 `true`。设为 `false` 后，下次启动连接成功不推送 `browser.ready`，连接失败仍推送 `browser.down`。两种浏览器模式均适用 |
| `searchEngine` | 兼容旧部署的默认引擎。`search.order` 为空时优先使用它；保存新排序后由新排序决定 |

专属实例的调试端口是本 World 自己定的，引擎直连它，不走发现；操作员日常那个浏览器**一行都不用改**。

书签与历史检索在包内（`src/find-url.ts`），历史用 Node 内建的 `node:sqlite` 读（要 Node 22.13+ 或
23.4+，官方构建自带），不再要求 `sqlite3` 命令在 PATH 上。专属模式下，书签和历史查询与 Chrome 共用创建 World 时确定的绝对目录。宿主切换工作目录不会改变查询位置。

## 回执长度

| 工具 | 默认回执 | 按需调整 |
| --- | --- | --- |
| `browser_open` | 正文 1800 字符，最多 6 个链接 | 用返回的 target 继续读 |
| `browser_read` | 正文 4000 字符，最多 6 个链接 | `selector` 只读某块，`maxChars` 200–40000，`maxLinks` 0–20，设 0 只读正文 |
| `browser_search` | 5 条，API 摘要每条最多 240 字符 | `count` 3–20 |
| `browser_fetch` | 4000 字符 | `maxChars` 200–40000 |
| `browser_js` | 4000 字符，紧凑 JSON | `maxChars` 200–30000 |
| `browser_video_comments` | 5 条 | `count` 1–50 |

填表回执不复述输入值，提交回执只确认发起了提交请求。请读回页面核对网站是否接受了提交。浏览器丢弃输入、选项禁用或页面改写值、字段名、所属表单时，工具会取消提交。`browser_type` 操作下拉框时优先精确匹配选项值，找不到时再按标签匹配。多项匹配时停止并提示消歧。

文本字段超出 `maxlength` 时不写入。请求提交时还会检查非空文本的 `minlength`，并在填值过程中提交地址或方式改变时停止。未提交的中间输入可以短于最小长度。

两种点击模式都会拒绝禁用的控件。原生点击前会核对落点，命中行内按钮、链接等独立控件时拒绝点击。此检查依赖页面可识别的控件标记，无法识别所有自定义事件处理。

上传要求提供可读普通文件的绝对路径，多文件要求控件支持多选。设置后会按顺序核对数量、文件名和大小，不比较文件内容。原本有表单和字段名的附件还会复核所属表单、名称及禁用状态。核对失败时，页面可能已自行处理附件，请先查看页面再决定是否重试。

读页时隐藏子树不占正文额度。书签和历史按字面匹配关键词中的 `%` 和 `_`。后退时按浏览器历史条目核对结果，没有上一项会明确提示。

读页与标签列表省略内联数据，展示地址超过 2048 字符会标记截断，仍可用 target 操作。

## 搜索与正文抓取（0.3.0）

在 Browser World 的「搜索设置」面板拖拽或用上下箭头调整 DeepSeek、Tavily、Bing、搜狗、百度和 Google 的顺序，并勾选启用项。保存后下次搜索生效。默认取第一个已启用且配置完整的引擎；未填写密钥的 API 引擎自动跳过。

同一面板分别填写 DeepSeek 和 Tavily API key。密钥由宿主写入部署 `.env`，变量名为 `CORTICO_BROWSER_DEEPSEEK_API_KEY`、`CORTICO_BROWSER_TAVILY_API_KEY`；配置和页面状态仅包含是否已配置。无需更换 bot 的模型。

`browser_search {query, engine?, count?}` 返回实际引擎、标题、地址、来源和摘要。显式指定引擎时只调用这一家，禁用或缺密钥会报错。DeepSeek 搜索词最多 128 个 Unicode 字符。Tavily 可在设置中选择 basic / advanced 搜索深度，advanced 消耗更多额度。

「失败后自动切换」默认关闭。开启后，网络失败、超时、限流、服务错误或无效响应会依次尝试后面的可用引擎；成功但无结果、无效参数、鉴权失败、额度不足或主动取消时停止。回执记录实际使用的引擎和前面失败的尝试。各家结果分数不混排。

`browser_fetch {url, engine?, maxChars?}` 按相同顺序选择可用的 DeepSeek / Tavily，调用 DeepSeek Fetch / Tavily Extract，返回 Markdown 正文。默认最多 4000 字符，上限 40000，截断时明确标记；响应读取上限 4 MiB。抓取不打开 tab、不携带本机 cookie；需要登录、交互或 JavaScript 渲染的内容仍走 `browser_open` / `browser_read`。

配置在 `worlds.browser.search`：`order` 是逗号分隔的引擎 id，`fallbackEnabled` 控制切换，`<engine>.enabled` 控制启用，`tavily.searchDepth` 控制深度。`order` 为空时沿用旧 `searchEngine` 的首选顺序。配置项均由扩展声明，也可以在 World 通用配置表单中编辑。

API 文档：[DeepSeek](https://api-docs.deepseek.com/zh-cn/guides/search/)、[Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search)、[Tavily Extract](https://docs.tavily.com/documentation/api-reference/endpoint/extract)。测试使用本地 HTTP 接口，不消耗真实额度。`pnpm smoke:search-ui` 在临时无界面 Chrome 中验证排序、开关、保存和密钥交互。

### 浏览器页面搜索

她原话：「浏览器给我的是『打开这个地址、读正文』，没有『搜』这一步，主题一模糊我就只剩猜域名、翻站内导航两条路。」
`browser_search` 填的就是这一步：一次调用把关键词变成一批**地址**（标题 + 地址 + 一句摘要），她拿地址去 `browser_open`。

网页引擎不需要 API key。2026-10-12 在原部署的 Chrome 中，Google 与 DuckDuckGo 超时；Bing 国内版、搜狗、百度可用，以下三者的选择器来自当天的结果页。Google 默认关闭，需在「搜索设置」勾选并保存，也可以设 `search.google.enabled: true`。仅指定引擎或调整排序不会覆盖禁用状态。

| 引擎 | 结果锚点 | 抽到几条 | 地址是 | 摘要 |
|---|---|---|---|---|
| Bing 国内版（默认） | `#b_results > li.b_algo h2 a` | 10 | **真地址** | `.b_caption p`，来源站名在 `.tptt` |
| 搜狗 | `h3 a` | 8 | `sogou.com/link?url=…` 跳转链接 | `.text-layout` / `.space-txt` |
| 百度 | `#content_left div.result h3 a` | 6 | `baidu.com/link?url=…` 跳转链接 | 有时在 `[class*=abstract]` |
| Google | `#search a:has(h3)` | 本地示例通过，在线遇验证页 | 预期为结果地址 | `.VwiC3b` 等候选 |

Google 首次使用可能打开同意或验证页。先在该浏览器处理页面，再重试 `browser_search`；若结果页结构不同，应按真实 DOM 调整 `src/search.ts` 中的候选选择器。

跳转链接**直接打开**会落到真页（量过搜狗那条落到知乎文章），但地址上看不出站点；百度更差一点 ——
实测有跳转链接打开后落回百度自己的页。旧部署默认 Bing 国内版；工具参数 `engine` 可以按次覆盖。

抽取写成「一串锚点选择器，第一个找得到东西的就用」，并留了退路：一条都没抽到时附最多 600 字符的正文摘录和 target，
回执里说清是「引擎换了结构 / 给了验证页」，而不是让她以为搜索坏了。

## 点链接与「新开的那张页面」

结果页上的链接都是 `target=_blank`。2026-10-12 在她的实例里（独立窗口、屏幕外、`background: true`）量到：

| 怎么点 | 结果 |
|---|---|
| `browser_click` 默认（JS `el.click()`） | **新页面 0 个**，也不报错 |
| `browser_click` + `native: true`（CDP 真鼠标事件） | **新页面 1 个**，落的就是那条结果的真地址 |
| 用那条地址 `browser_open` | 一样到位 —— 所以搜索这条路根本不点 |

顺带补了一个洞：点击的旧回执只说原页面「点击后此刻」，新开出来的页面**一个字都不提**，
而它也不在她的页面表里 —— `browser_close` 拒关、闲置回收也扫不到。现在点完会比对一次页面表，
把新出现的写进回执；**专属实例里**（那个浏览器里没有别人）再顺手登记成她开的，于是能读、能关、闲置会被收。
借操作员日常那个浏览器时**不登记**：两次快照之间也可能有他自己开的东西，认成她的就会将来替她关掉它。


## 起停

引擎的连接是无状态的：World 启动时发现并连上浏览器；连接断了，下一次工具调用自己重连
（浏览器重启换了端口也认得，发现缓存会清）。没有常驻子进程，也就没有"复用一个已在跑的 proxy"。
专属实例仅在端口空闲时启动。若配置的目录是相对路径，World 会在启动时将其转为绝对路径。其他进程报告的相对路径无法证明目录归属，World 不会复用或自动清理这些进程。复用和重连时都会核对 Chrome 类型和实际的 `--user-data-dir`，核验通过后才操作窗口和页面。端口被占用且无法确认归属时，先检查 `ownBrowserPort` 和 `ownBrowserHome`。

新启动的专属 Chrome 带 `--enable-automation`，以便读取启动参数核对目录。浏览器可能显示自动化提示，网站也可能识别出自动化环境。**升级时若旧专属实例无法核验，请保存工作，完全退出该专属 Chrome，再让 World 启动它。** 借用日常浏览器时无需此参数。`stop()` 只关自己拉起的进程。

引擎停机时会顺手关掉**它自己建出来的**那批后台 tab（与当年 proxy 退出时的行为一致）；
她的窗口与操作员自己的页面不在那批里，不受影响。

## 前台与后台（决定她会不会打扰你）

2026-10-01 在本机量到的。这里有三件**互相独立**的事，别混：**页面活不活**、**操作员看不看得见**、
**键盘焦点在谁那儿**。

| 怎么开这一页 | visibility | 媒体 | 抢键盘焦点 | 盖到他屏幕上 |
|---|---|---|---|---|
| 后台 tab（上游 `/new`） | hidden | **播不了**（`readyState` 停在 0） | 不抢 | 不盖 |
| 后台 tab + 调到前台（早些的实装） | visible | 能播 | **抢** | **盖** |
| 新窗口 + 不激活 | visible | 能播 | 不抢 | 盖（新窗口落在 z 序顶上） |
| **新窗口 + 屏幕外**（现在的默认） | **visible** | **能播** | **不抢** | **不盖** |

结论：媒体要的不是"前台"，而是"那个页面是它所在窗口里**被选中的那一个**"。所以她的每个页面开在
自己的窗口里（`Target.createTarget({ newWindow: true, background: true })`，不走上游 `/new`——
那个只建后台 tab），实例启动时带 `--window-position=-32000,-32000`，于是这些窗口都在屏幕外：
媒体照播、截图照截、不抢焦点、不挡他。

要打断他时才搬回来：`browser_focus` = `Browser.setWindowBounds`（回屏幕内）+ `Target.activateTarget`
+ 抬 z 序（下一节）。上游 13 个端点里没有前两个，所以 `own-browser.ts` 直连浏览器自己的 WebSocket
（Node 22 原生 `WebSocket`，不加依赖）。

## "搬到他眼前"里，抬窗口那一步（2026-10-01 加的）

2026-10-01 他报「她想展示到我屏幕上时，如果别的应用占着屏幕，我看不到 Chrome」。量到的实底：
上面那两件（`setWindowBounds` + `activateTarget`）**都不改 z 序**，所以窗口回到屏幕内之后仍然压在
他正在用的程序底下（z 序 35 对前台 30），而他拿到的回执写着「他现在看得见这个页面了」——**是回执
在说谎**。`Browser.*` 域里没有 z 序/置顶这一项，所以这一步走出进程（`src/window-raise.ts`）：

1. 按「同一个 PID + 类名 `Chrome_WidgetWin*` + 标题里含这一页的标题」认出她那个窗口
   （只看 PID 会把"要恢复页面吗？"那种对话框一起抬上来）；
2. `SetWindowPos(HWND_TOPMOST)` → `SetWindowPos(HWND_NOTOPMOST)`：先走到所有窗口（含占着屏幕的那个）
   之上，再落到**普通层的最上面**——看得见，但不会永久霸着最上层（他一点别的程序，那个程序回到上面）；
3. **不调 `SetForegroundWindow`**（量到它当场返回 `false`：Windows 的前台锁不认后台进程，而窗口照样
   到了最上面），并带上 `SWP_NOACTIVATE`（不带它时 `SetWindowPos` 会顺手激活窗口）。但**"不抢焦点"
   不是保证**：带旗子后专门量了三轮（前台全程是他的窗口），随后一次完整冒烟里前台还是落到了她那儿
   ——这一步做的是 z 序，不是"绝不打扰"；
4. 抬完当场量一次 z 序，回执按**量到的结果**说话：抬上去了才说「看得见」；被独占全屏那种程序挡住时
   直说，并让她改用 `browser_shot` 截图。

代价：这一步多花约 950 毫秒（一次 PowerShell + P/Invoke 编译）。只在 `browser_focus` 这条罕见路径上，
没去优化。

## 抬之前要先把窗口"还回来"（当天接着查出来的两件事）

1. **窗口可能是"操作系统层面的隐藏"**（`WS_VISIBLE` 关着，而 Chrome 自己认为是 `normal`）：
   那种窗口看不见、**任务栏连按钮都没有**。来历量到了：spawn 时带 `windowsHide: true` 会把 `SW_HIDE`
   经 STARTUPINFO 传给子进程，Chrome 的**第一个窗口**（启动那次、以及重启后恢复上次会话出来的那个）
   于是生来就是隐藏的。所以：**spawn 不带这面旗**（chrome.exe 是 GUI 程序，不隐藏也不会弹控制台），
   抬窗口那一步里再补一次 `SW_SHOW` 兜底。
2. **窗口可能是最小化着的**：`SW_SHOW` 对最小化窗口只是"显示（仍然最小化）"，只有 `SW_RESTORE` 能还原。
   她自己在 `presence_windows` 里查到过这一条（「最小化，位置不可用」）。
3. 顺带：`--window-position=-32000,-32000` 只管启动那一刻开的窗口；**重启时 Chrome 会按上次保存的位置
   恢复窗口**（很可能就是"上次给他看过、停在屏幕里"的位置）。所以每次就绪之后会把她的窗口统一挪回屏幕外
   （`parkWindowsOffscreen`），免得重启等于替她弹一次窗口。

没量清的写在 `state/design/cortico-world-browser.md`（独占全屏、多显示器、一个窗口里多 tab 且要展示的
不是活动 tab）。

World 每分钟检查自己开的后台标签，浏览器工具调用前也检查独立窗口。两条路径共用 `tabIdleMinutes` 和观看保护，关页失败会保留归属供重试。同一页并发调用共用一次会话初始化。普通工具使用中的页面免于闲置回收，最后一个调用结束后重新计时。

宿主取消调用时，普通页面工具会在点击、填值提交、挂载附件、导航和关闭等操作前检查取消信号。已经发给浏览器的命令可能仍会生效，请先核对页面，避免重复操作。已按下的鼠标仍会释放，打开或搜索时本次新建的页面会尝试关闭。

视频工具也会在发出站内搜索、播放、跳转和自动抬窗等请求前检查取消信号。无效的视频地址和列表序号不会打断观看。浏览器拒绝关闭视频页时保留绑定，可以暂停或重试。播放面板对借用的页面只停止观看并解绑，页面由操作员手动关闭。

## 失败怎么念（哪一类，决定贴哪句话）

工具失败时回执里会写明是**哪一类**。这不是修辞：2026-09-30 那次就是几类被混成同一句把 bot 带偏了
——她连着三次 `browser_open example.com` 拿到「连不上 + 去开远程调试」，于是把
「browser 别再试了」写进了自己的笔记；而浏览器与连接全程都是好的，打不开的是那个域名。

| 哪一类 | 什么情况 | 回执里会说 |
|---|---|---|
| 连不上浏览器 | 调试口都没碰到（开关没开、浏览器没在跑、本地超时掐了） | 末尾贴「去开哪个浏览器的远程调试开关」 |
| 浏览器没连上 | 连上了，但命令被拒（连接刚断、attach 不上） | 同上——**只有这两类与那个开关有关** |
| 页面没打开 | 导航那一段没在窗口内完成：多半是这个地址打不开或太慢 | 说清连接与浏览器都是通的，让它换个地址、过会儿再试，别记成浏览器坏了 |
| 命令没回话 | 命令发出去没回话（页面自己卡着） | 同上 |
| 页面已不在 | target 已经关掉（被回收或被手动关了）——0.4.0 起单列 | 让它 `browser_tabs` 看一眼现在还有哪些，不贴开关那句 |

分类在 `src/cdp-engine.ts` 的 `classifyEngineError()`，文案在 `src/world.ts` 的 `explain()`。

## 开页是两步（认得住页面，不留孤儿）

`browser_open` 先 `Target.createTarget` 建**空白**页（`about:blank`，本机量过 167 毫秒）
**拿到 targetId 就先认下来**，再单独导航去那个地址。一条龙的做法在宿主打不开时会拖到自己的
30 秒 CDP 超时；客户端若在那之前放弃，回执丢了、**tab 就留在他浏览器里没人认领**
（`browser_close` 也拒绝关，2026-09-30 那三条 `example.com` 孤儿就是这么来的）。拆开之后，导航失败的
那个页面仍归 bot：回执里带 target，它稍后可以再读一次或直接关掉。

导航那一段的超时单独放宽到至少 35 秒（`NAV_TIMEOUT_MIN_MS`）：慢站点上把导航卡在普通超时里，
回执只能说「没等到」；宽出来这一截是让引擎把加载等到位、或把真实的失败带回来。

## B 站视频（0.2.0）

B 站视频在同一个 Browser World 内，共用进程、profile 与页面登记，不需要安装独立视频 World。
视频模块用 `puppeteer-core` 直连浏览器的调试口（引擎负责把端口告诉它）。

- `browser_video_open`：给 BV 号、B 站网址或上次列表序号打开视频；不填则回首页。
- `browser_video_attach`：绑定已有 B 站 target；会重新加载并暂停该页，以捕获字幕和弹幕响应。不会取得用户页面的关闭权限。
- `browser_video_play / pause / seek / exit`：播放并观察、暂停、跳转、退出观察。
- `browser_video_look / quality`：看当前大图、查看或切换画质。
- `browser_video_search / related / comments`：站内搜索、推荐和评论。

回执带视频页的 target；截图、滚动、展示、关闭继续用 `browser_shot / scroll / focus / close`。关闭仍受原有页面归属规则约束。
一时只绑定一个视频页，其他网页可继续操作。观看中免于闲置回收；暂停或退出后恢复回收，普通导航和关页会解除观看绑定。

配置子段 `worlds.browser.video` 默认启用，观察最短间隔 15 秒、采样 2 fps、拼图最多 9 格；参数在 Browser 配置页调整。
只有显式播放进入观看后才抽帧、投观察事件；未观看时不采集视频帧。旧延迟观察在暂停、跳转、切换视频或分 P、关页和停止时失效。
没有字幕的视频只有画面；本模块不提供原始音轨或语音识别。

WebUI 新增「B 站授权」与「播放状态」。已有 profile 登录可点「核验登录」，也可手机扫码；二维码结果只在内存暂存，应用到同一 profile 后清空。
面板分别显示扫码进度和最近一次核验的登录状态。开始写入登录信息前可以「取消扫码」，写入和核验期间请等待结果，此时不能取消或重新扫码。停止 World 后旧二维码作废。

「登出」会暂停当前视频、清除该 Browser profile 的 B 站 cookie 并回首页核验，其他网站的 cookie 保留。视频页已关闭或回收时会重新开页。若未能确认登出，请在授权面板重新核验登录。

专属实例默认在屏幕外工作。播放面板与 B 站视频配置中新增「看视频时自动抬到桌面」
（`worlds.browser.video.autoBringToFront`，默认 `false`，保存后无需重启）：开始或恢复观看时抬一次，重复播放调用与观察轮询不会反复抢到前面。
自动抬窗仍受 `worlds.browser.bringToFront` 控制；抬窗失败会写进播放回执，播放与观察继续。
关闭自动抬窗后，她仍可用 `browser_focus {target}` 显式展示（需允许弹窗）。你可随时点播放面板的「抬到桌面」，
这个操作由你直接发起，不受她的弹窗权限限制。两种抬窗方式都需要专属实例和已打开的视频页；关掉自动开关不会隐藏已经展示的窗口。
借操作员浏览器时，新的视频独立窗口可能出现在屏幕上；需要不打扰操作员时使用专属实例。

构建：`pnpm build:webui`；`pnpm prepack` 也会生成随包分发的 `dist/webui.js`。
开发验收可运行 `pnpm smoke:pages`，在临时无界面 Chrome 中用本地页面验证真实上传读回、表单、Shadow DOM、同源 iframe、长文截断、Google 示例和导航错误。
`pnpm smoke:video` 在独立临时 profile 的无界面 Chrome 中跑本地合成视频，不读取部署或日常浏览器登录态。

上游来源与 MIT 许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 事件

服务状态包含 `browser.ready` 和 `browser.down`。如希望重启 Coo 时保持安静，在 Browser 配置中关闭「连接成功时发送事件」（`worlds.browser.emitReadyEvent`）。状态灯、日志、故障与视频通知保留。
视频状态：`browser.video.state`（`flush`）；观看观察：`browser.video.scene`（`debounce`，投递时拼图并附字幕与视频历史弹幕）。

**他自己在浏览器里干什么，是拉取式的，不是推的。** 普通浏览活动不做定时采样或推送；视频观察仅在观看中开启。
bot 想知道浏览活动时调一次 `browser_tabs`：回执给出此刻开着的页面，外加**自它上次调用以来**
他新开、转到、关掉的页面（净变化）。中间开了又关的不留痕——那段时间没在看了，这是「她问才看」
必然的代价，写进工具说明了。

（接了**她自己的实例**时这段没有对象：那个浏览器里只有她，所以变化段不报；`browser_tabs` 回的是
她自己的页面。要保留"看他在干什么"，得另开一条只读的观察通道。）

## 边界与代价

- 搜索与正文抓取会消耗所选服务的额度；DeepSeek 与 Tavily 的 key 可选，网页引擎不需要 key。
- `browser_js` 与点击是在**你的账号与登录态**上执行的真实动作；公开发布、下单、发消息都不可撤回。
  本 World 不替 bot 判断这类语义，判断归 Persona。
- 观看视频时投递的画面拼图会进入上下文，并按模型的附件规则每轮重发；长时间连看会让请求体变大。
- 包只写自己的配置段与部署 `.env` 里的两个搜索密钥，不读写 Memory。
