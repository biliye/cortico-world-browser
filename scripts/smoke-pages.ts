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
    <div id=slots><span>Current</span><span slot=unused>Unused</span></div>
    <form onsubmit="event.preventDefault(); window.sent++">
      <input type=number id=num value=42><input type=range id=range max=10>
      <input id=rewrite onchange="queueMicrotask(() => this.value = '')">
      <select id=sel><option>ok</option><option disabled>no</option><optgroup disabled><option>off</option></optgroup></select>
    </form>
    <button id=real style="position:fixed;left:10px;top:100px" onclick="window.realHits++"><span>real</span></button>
    <button id=other style="position:fixed;left:10px;top:100px;width:100px;height:50px" onclick="window.otherHits++">other</button>
    <script>
      window.sent = window.realHits = window.otherHits = 0;
      document.querySelector('#slots').attachShadow({mode:'open'}).innerHTML='before <slot>Fallback</slot> after';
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
  assert.deepEqual((await evaluate(readExpression('#slots', 200)) as {text:string}).text, 'before Current after');
  await evaluate('document.querySelector("#slots span").remove()');
  assert.equal((await evaluate(readExpression('#slots', 200)) as {text:string}).text, 'before Fallback after');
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
  assert.equal(page.links.length, 2);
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
  await assert.rejects(engine.navigate(target, base + '/broken', timeout), /net::ERR_/);
  await engine.close(target, timeout);
  console.log('PASS: upload and readback, shadow DOM, frame, truncation, Google fixture, forms, failed navigation, close');
} finally {
  await engine?.stop();
  await browser?.close();
  server.close();
  rmSync(profile, {recursive:true, force:true, maxRetries:5});
}
