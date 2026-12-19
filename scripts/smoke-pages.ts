/** Exercise actual CDP response shapes on local pages with a disposable Chrome profile. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { OwnBrowser, chromeProfileDir } from '../src/own-browser.ts';
import { CdpEngine } from '../src/cdp-engine.ts';
import { readExpression, typeExpression } from '../src/page-scripts.ts';
import { searchExpression } from '../src/search.ts';

const profile = mkdtempSync(join(tmpdir(), 'browser-pages-'));
const server = createServer((req, res) => {
  if (req.url === '/broken') return req.socket.destroy();
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>Local fixture</title>
    <input type=file id=file><input id=pass type=password><input id=locked readonly>
    <div id=plain>unchanged</div>
    <div id=host></div><script>document.querySelector('#host').attachShadow({mode:'open'}).innerHTML='<a href="/more">shadow text</a>'</script>
    <iframe srcdoc="<p>frame text</p>"></iframe>
    <div id=search><div class=MjjYud>
      <a href="/article"><span class=VuuXrf>Source</span><h3>First result</h3></a>
      <div class=VwiC3b>Snippet</div></div></div>
    <form id=shipping onsubmit="event.preventDefault(); orders.push(Object.fromEntries(new FormData(this)))">
      <input id=orphan name=addr onchange="this.setAttribute('form','missing')">
      <input id=unnamed name=addr onchange="this.removeAttribute('name')">
      <input id=renamed name=addr onchange="this.name='moved'">
      <input id=moved name=addr onchange="this.setAttribute('form','elsewhere')">
      <input id=invalid name=addr form=missing>
    </form>
    <form id=elsewhere onsubmit="event.preventDefault(); orders.push(Object.fromEntries(new FormData(this)))"></form>
    <input id=external name=addr form=elsewhere>
    <form onsubmit="event.preventDefault(); orders.push(Object.fromEntries(new FormData(this)))">
      <select id=region name=region>
        <option value=US>CA</option><option value=CA>Canada</option>
        <option value=X>Duplicate</option><option value=Y>Duplicate</option>
      </select>
    </form>
    <button id=off disabled onclick="disabledHits++">Off</button>
    <fieldset disabled><button id=inherited onclick="disabledHits++">Off</button></fieldset>
    <div id=slots><span>Current</span><span slot=unused>Unused</span></div>
    <form onsubmit="event.preventDefault(); window.sent++">
      <input type=number id=num value=42><input type=range id=range max=10>
      <input id=rewrite onchange="queueMicrotask(() => this.value = '')">
      <select id=sel><option>ok</option><option disabled>no</option><optgroup disabled><option>off</option></optgroup></select>
    </form>
    <button id=real style="position:fixed;left:10px;top:100px" onclick="window.realHits++"><span>real</span></button>
    <button id=other style="position:fixed;left:10px;top:100px;width:100px;height:50px" onclick="window.otherHits++">other</button>
    <script>
      window.orders = [];
      window.disabledHits = 0;
      window.sent = window.realHits = window.otherHits = 0;
      document.querySelector('#slots').attachShadow({mode:'open'}).innerHTML='before <a href="#current"><slot>Fallback</slot></a> after';
    </script>
    <article>${'x'.repeat(500)}</article>`);
});
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
let engine: CdpEngine | undefined;
try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  browser = await puppeteer.launch({
    executablePath: process.env.BROWSER_SMOKE_EXE ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true, userDataDir: chromeProfileDir(profile),
  });
  const fixedPort = Number(new URL(browser.wsEndpoint()).port);
  const dedicated = (home: string) => new OwnBrowser({home, cdpPort: fixedPort, exePath: ''});
  const version = await dedicated(profile).probe();
  assert.ok(version);
  await assert.rejects(dedicated(join(profile, 'unrelated')).verify(version), /冲突/);
  engine = new CdpEngine({ browser: 'chrome', fixedPort, verifyEndpoint: info => dedicated(profile).verify(info) });
  const timeout = 8000;
  const target = await engine.openBlank(timeout);
  const evaluate = async (expression: string) => {
    const result = await engine!.evaluate(target, expression, timeout);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  };
  await engine.navigate(target, base, timeout);
  const file = join(profile, 'fixture.txt');
  writeFileSync(file, 'local upload');
  await engine.setFiles(target, '#file', [file], timeout);
  assert.equal(await evaluate('document.querySelector("#file").files[0].text()'), 'local upload');
  await assert.rejects(engine.setFiles(target, '#missing', [file], timeout), /未找到元素/);
  const second = join(profile, 'second.txt');
  writeFileSync(second, 'second');
  await assert.rejects(engine.setFiles(target, '#file', [file, second], timeout), /只允许/);
  await assert.rejects(engine.setFiles(target, '#pass', [file], timeout), /上传控件/);
  await evaluate('document.querySelector("#file").multiple = true');
  await assert.rejects(engine.setFiles(target, '#file', [second, join(profile, 'missing.txt')], timeout), /可读/);
  assert.equal(await evaluate('document.querySelector("#file").files[0].text()'), 'local upload');
  assert.equal(await engine.setFiles(target, '#file', [file, second], timeout), 2);
  assert.deepEqual(await evaluate('Promise.all(Array.from(document.querySelector("#file").files, file => file.text()))'), ['local upload', 'second']);
  await evaluate('document.querySelector("#file").onchange = function(){this.value=""}');
  await assert.rejects(engine.setFiles(target, '#file', [file], timeout), /无法确认/);
  for (const [name, content] of [['other.txt', 'local upload'], ['fixture.txt', 'short']]) {
    await evaluate(`document.querySelector("#file").onchange = function() {
      const data = new DataTransfer();
      data.items.add(new File([${JSON.stringify(content)}], ${JSON.stringify(name)}));
      this.files = data.files;
    }`);
    await assert.rejects(engine.setFiles(target, '#file', [file], timeout), (err: Error) => {
      assert.match(err.message, /无法确认/);
      assert.doesNotMatch(err.message, /fixture|other\.txt/);
      return true;
    });
  }
  const checkSlot = async (label: string) => {
    const slot = await evaluate(readExpression('#slots', 200)) as {text:string; links:{text:string}[]};
    assert.equal(slot.text, 'before ' + label + ' after');
    assert.equal(slot.links[0].text, label);
  };
  await checkSlot('Current');
  await evaluate('document.querySelector("#slots span").remove()');
  await checkSlot('Fallback');
  const fill = async (selector: string, value: string) =>
    (await evaluate(typeExpression(selector, value, true)) as {ok:boolean}).ok;
  for (const selector of ['#orphan', '#unnamed', '#renamed', '#moved', '#invalid']) {
    assert.equal(await fill(selector, 'new'), false, selector);
  }
  assert.equal(await fill('#region', 'Duplicate'), false);
  assert.deepEqual(await evaluate('orders'), []);
  await evaluate('document.querySelector("#moved").remove()');
  assert.equal(await fill('#external', 'new'), true);
  assert.equal(await fill('#region', 'CA'), true);
  await evaluate('document.querySelector("#region").prepend(document.querySelector("#region option[value=CA]"))');
  assert.equal(await fill('#region', 'CA'), true);
  assert.equal(await fill('#region', 'Canada'), true);
  assert.deepEqual(await evaluate('orders'), [{addr:'new'}, {region:'CA'}, {region:'CA'}, {region:'CA'}]);
  for (const native of [false, true]) {
    for (const selector of ['#off', '#inherited']) {
      await assert.rejects(engine.click(target, selector, native, timeout), /禁用/);
    }
  }
  assert.equal(await evaluate('disabledHits'), 0);
  await evaluate('document.querySelector("#off").disabled = false');
  await engine.click(target, '#off', false, timeout);
  assert.equal(await evaluate('disabledHits'), 1);
  for (const [selector, value] of [['#num', 'abc'], ['#range', '20'], ['#sel', 'no'], ['#sel', 'off'], ['#rewrite', 'changed']]) {
    assert.equal((await evaluate(typeExpression(selector, value, true)) as {ok:boolean}).ok, false);
  }
  assert.equal(await evaluate('window.sent'), 0);
  assert.equal(await evaluate('document.querySelector("#num").value'), '42');
  await evaluate(typeExpression('#num', '23', true));
  assert.equal(await evaluate('window.sent'), 1);
  await assert.rejects(engine.click(target, '#real', true, timeout), /遮挡/);
  assert.deepEqual(await evaluate('[realHits, otherHits]'), [0, 0]);
  await evaluate('document.querySelector("#other").remove()');
  await engine.click(target, '#real', true, timeout);
  assert.deepEqual(await evaluate('[realHits, otherHits]'), [1, 0]);
  const page = await evaluate(readExpression(null, 2000)) as {text:string; links:unknown[]};
  assert.match(page.text, /shadow text/);
  assert.match(page.text, /frame text/);
  assert.equal(page.links.length, 3);
  const article = await evaluate(readExpression('article', 200)) as {text:string; truncated:boolean};
  assert.equal(article.text, 'x'.repeat(200));
  assert.equal(article.truncated, true);
  const result = await evaluate(searchExpression('google', 5)) as {hits:unknown[]};
  assert.deepEqual(result.hits, [{title:'First result', url:base+'/article', snippet:'Snippet', source:'Source'}]);
  assert.doesNotMatch(JSON.stringify(await evaluate(typeExpression('#pass', 'private-input', false))), /private-input/);
  assert.equal(await evaluate('document.querySelector("#pass").value.length'), 13);
  assert.equal((await evaluate(typeExpression('#plain', 'oops', false)) as {ok:boolean}).ok, false);
  assert.equal((await evaluate(typeExpression('#locked', 'oops', false)) as {ok:boolean}).ok, false);
  assert.equal(await evaluate('document.querySelector("#plain").textContent'), 'unchanged');
  // 正文预算与链接标签分开，隐藏的操作文案、旧价都不能混进可见标签。
  await evaluate(`document.body.innerHTML = ${JSON.stringify(`
    <div id="labels">
      <a href="#one"><span hidden>Delete</span>Cancel</a>
      <a href="#two"><span style="display:none">From $12</span>$24</a>
      <a href="#three"><span style="visibility:hidden">Old</span>New</a>
      <a href="#four" hidden>Hidden</a>
    </div>
    <div id="layout">
      <a href="#flex" style="display:flex"><span>Plan 1</span><span>2 seats</span></a>
      <a href="#grid" style="display:grid"><span>Plan 1</span><span>2 seats</span></a>
      <a href="#block"><span style="display:block">Order 1</span><span style="display:block">2 items</span></a>
      <a href="#inline"><span>Can</span><em>cel</em></a>
    </div>
    <div id="visibility">
      <a href="#visible" style="visibility:hidden">Hidden<span style="visibility:visible">Visible</span></a>
      <a href="#none" style="display:none"><span style="visibility:visible">Still hidden</span></a>
      <a href="#duplicate"><span hidden>regular</span>Sale</a>
      <a href="#duplicate"><span hidden>old price</span>New</a>
    </div>
    <div id="overLimit">${Array.from({length:21}, (_, i) => '<a href="#n' + i + '">A</a>').join('')}
      <a href="#extra"><span hidden>Secret</span>Final</a>
    </div>
    <div id="limit">${'x'.repeat(196)}<a href="#test">Pay <span>later</span></a></div>
    <div id="long"><a href="#long">${'y'.repeat(130)}</a></div>
    <form onsubmit="event.preventDefault(); times.push(new FormData(this).get('when'))">
      <input id="when" name="when" type="datetime-local" step="1">
    </form>`)}`);
  const labels = async (selector: string, limit = 200) => {
    const result = await evaluate(readExpression(selector, limit)) as {links:{text:string}[]};
    return result.links.map(link => link.text);
  };
  assert.deepEqual(await labels('#labels'), ['Cancel', '$24', 'New']);
  assert.deepEqual(await labels('#layout'), ['Plan 1 2 seats', 'Plan 1 2 seats', 'Order 1 2 items', 'Cancel']);
  assert.equal((await evaluate(readExpression('#layout', 200)) as {text:string}).text,
    'Plan 1 2 seats Plan 1 2 seats Order 1 2 items Cancel');
  const visible = await evaluate(readExpression('#visibility', 200)) as {text:string; links:{text:string}[]};
  assert.deepEqual(visible.links.map(link => link.text), ['Visible', 'Sale']);
  assert.equal(visible.text, 'Visible Sale New');
  const capped = await evaluate(readExpression('#overLimit', 200)) as {text:string; links:unknown[]};
  assert.equal(capped.links.length, 21);
  assert.doesNotMatch(capped.text, /Secret/);
  assert.match(capped.text, /Final$/);
  assert.deepEqual(await labels('#limit'), ['Pay later']);
  assert.deepEqual(await labels('#limit', 400), ['Pay later']);
  assert.equal((await evaluate(readExpression('#limit', 200)) as {truncated:boolean}).truncated, true);
  assert.deepEqual(await labels('#long'), ['y'.repeat(119) + '…']);

  await evaluate('window.times = []');
  assert.equal(await fill('#when', '2026-12-19T15:30:00'), true);
  assert.equal(await fill('#when', '2026-12-19T15:30'), true);
  assert.equal(await fill('#when', '2026-12-19T15:30:45'), true);
  assert.deepEqual(await evaluate('times'), ['2026-12-19T15:30', '2026-12-19T15:30', '2026-12-19T15:30:45']);
  await evaluate('window.times = []');
  assert.equal(await fill('#when', '2026-02-30T15:30:00'), false);
  assert.equal(await evaluate('document.querySelector("#when").value'), '2026-12-19T15:30:45');
  await evaluate('document.querySelector("#when").onchange = function(){ this.value = "2026-12-19T16:30"; }');
  assert.equal(await fill('#when', '2026-12-19T15:30:00'), false);
  assert.deepEqual(await evaluate('times'), []);
  await assert.rejects(engine.navigate(target, base + '/broken', timeout), /net::ERR_/);
  await engine.close(target, timeout);
  console.log('PASS: upload and readback, shadow DOM, frame, truncation, Google fixture, forms, failed navigation, close');
} finally {
  await engine?.stop();
  await browser?.close();
  server.close();
  rmSync(profile, {recursive:true, force:true, maxRetries:5});
}
