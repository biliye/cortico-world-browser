/** Exercise actual CDP response shapes on local pages with a disposable Chrome profile. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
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
    <article>${'x'.repeat(500)}</article>`);
});
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
let engine: CdpEngine | undefined;
try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  browser = await puppeteer.launch({
    executablePath: process.env.BROWSER_SMOKE_EXE ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true, userDataDir: profile,
  });
  engine = new CdpEngine({ browser: 'chrome', fixedPort: Number(new URL(browser.wsEndpoint()).port) });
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
