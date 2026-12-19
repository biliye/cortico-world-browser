/**
 * 注入页面的 JS 片段。都是纯函数表达式，由 `browser_js` 的同一条 `/eval` 通道执行。
 *
 * 上游没有现成的提取代码——`SKILL.md` 只写「eval 递归遍历可穿透 Shadow DOM 与 iframe」这条
 * 技术事实，实现留给了用它的人。这里自己写。
 */

/** `browser_read` 的读页函数：递归穿 Shadow DOM 与同源 iframe，返回正文与链接。 */
const READ_SOURCE = `(selector, maxChars) => {
  const out = { title: document.title, url: location.href, ready: document.readyState, text: '', links: [], truncated: false };
  const root = selector ? document.querySelector(selector) : (document.body || document.documentElement);
  if (!root) { out.error = '这个选择器在页面上找不到: ' + selector; return out; }
  const blocks = ' div p li tr h1 h2 h3 h4 h5 h6 section article header footer nav ul ol table blockquote pre form main aside figure figcaption dl dd dt br hr td th ';
  const links = [];
  const seen = new Set();
  let buf = '';
  let separator = '';
  let truncated = false;
  // 正文截断后，只读完已经进入的链接。嵌套的插槽链接也有各自的标签预算。
  const labelLimit = 120;
  const active = [];
  const done = () => truncated && active.every(label => label.clipped);
  const appendLabel = (value) => {
    for (const label of active) {
      if (label.clipped) continue;
      const text = (label.text + value).replace(/\\s+/g, ' ').trimStart();
      label.clipped = text.trimEnd().length > labelLimit;
      label.text = text.slice(0, labelLimit + 1);
    }
  };
  const addText = (value) => {
    appendLabel(value);
    if (truncated) return;
    const text = String(value ?? '').replace(/\\s+/g, ' ').trim();
    if (!text) return;
    const chunk = (buf ? separator : '') + text;
    const remaining = maxChars - buf.length;
    truncated = chunk.length > remaining;
    buf += chunk.slice(0, remaining);
    separator = ' ';
  };
  const visit = (node, depth) => {
    if (done()) return;
    if (depth > 128) {
      for (const label of active) label.clipped = true;
      return;
    }
    if (node.nodeType === 9 || node.nodeType === 11) {
      // 同源 iframe 的 Document 与开放的 ShadowRoot。
      for (const child of node.childNodes) {
        if (done()) break;
        visit(child, depth + 1);
      }
      return;
    }
    if (node.nodeType === 1) {
      const el = node;
      const tag = el.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template' || tag === 'svg') return;
      const anchor = tag === 'a' && el.href;
      if (anchor || active.length) {
        const style = el.ownerDocument.defaultView.getComputedStyle(el);
        // slot 通常为 display:contents，自身没有盒子，仍需遍历实际分配的内容。
        if (el.hidden || style.display === 'none' || style.visibility !== 'visible' ||
            style.opacity === '0' || style.contentVisibility === 'hidden' ||
            (style.display !== 'contents' && !el.checkVisibility({opacityProperty:true}))) return;
      }
      const isBlock = blocks.indexOf(' ' + tag + ' ') >= 0;
      if (isBlock) { separator = '\\n'; appendLabel(' '); }
      const label = anchor && !truncated && !seen.has(el.href) && links.length < 21
        ? {text:'', clipped:false} : null;
      if (label) active.push(label);
      if (el.shadowRoot) {
        visit(el.shadowRoot, depth + 1);
      } else if (tag === 'iframe' || tag === 'frame') {
        try { const doc = el.contentDocument; if (doc?.body) visit(doc.body, depth + 1); } catch (err) {}
      } else {
        // flatten 会在没有分配时展开备用内容，宿主的其他子节点不再重复遍历。
        const children = tag === 'slot' && el.getRootNode().host ? el.assignedNodes({ flatten: true }) : el.childNodes;
        for (const child of children) {
          if (done()) break;
          visit(child, depth + 1);
        }
      }
      if (label) {
        active.pop();
        const text = label.clipped ? label.text.slice(0, labelLimit - 1).trimEnd() + '…' : label.text.trimEnd();
        if (text && !seen.has(el.href) && links.length < 21) { seen.add(el.href); links.push({text, url:el.href}); }
      }
      if (isBlock) { separator = '\\n'; appendLabel(' '); }
      return;
    }
    if (node.nodeType === 3) addText(node.nodeValue);
  };
  visit(root, 0);
  out.text = buf.trimEnd();
  out.links = links;
  out.truncated = truncated;
  return out;
}`;

/** 读页表达式的完整源码。 */
export function readExpression(selector: string | null, maxChars: number): string {
  return `(${READ_SOURCE})(${JSON.stringify(selector)}, ${Math.max(200, Math.floor(maxChars))})`;
}

/**
 * `browser_type` 的填表函数。
 * 走原型上的原生 value setter：直接 `el.value = x` 在受控组件（React / Vue）里会被框架的值跟踪
 * 判成「没变」而忽略，原生 setter 走的是同一个入口但绕过了框架的劫持。
 */
const TYPE_SOURCE = `async (selector, value, submit) => {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, error: '这个选择器在页面上找不到: ' + selector };
  const tag = el.tagName.toLowerCase();
  if (el.matches(':disabled') || el.readOnly) return { ok: false, error: '字段已禁用或只读' };
  let applied = '';
  let matches;
  const owner = () => 'form' in el ? el.form : el.closest('form');
  const form = owner();
  const name = el.getAttribute('name');
  if (submit && 'form' in el && !form && el.hasAttribute('form')) {
    return { ok: false, error: '字段指定的表单不存在，未请求提交' };
  }
  const rejected = { ok: false, error: '字段未接受输入或页面改写了字段，未请求提交' };
  if (tag === 'select') {
    const options = Array.from(el.options);
    const exact = options.filter(o => o.value === value);
    const candidates = exact.length ? exact : options.filter(o => o.label.trim() === value);
    if (candidates.length > 1) return { ok: false, error: '匹配到多个选项，请提供唯一的选项值' };
    const match = candidates[0];
    if (!match) return { ok: false, error: '这个 select 里没有这个选项' };
    if (match.matches(':disabled')) return { ok: false, error: '选项已禁用' };
    const expected = match.value;
    el.selectedIndex = match.index;
    matches = () => el.selectedOptions.length === 1 && el.selectedOptions[0] === match &&
      !match.matches(':disabled') && el.value === expected;
    applied = 'select';
  } else if (tag === 'input' || tag === 'textarea') {
    if (tag === 'input' && /^(button|checkbox|file|hidden|image|radio|reset|submit)$/.test(el.type)) return { ok: false, error: '该输入类型不支持填值' };
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    const kind = el.type;
    // 用副本保存浏览器认可的本地日期时间（零秒会省略），事件后仍须与它完全一致。
    const probe = el.cloneNode(false);
    probe.value = value;
    if (kind === 'datetime-local' && value !== '' && probe.value === '') return rejected;
    const expected = kind === 'datetime-local' ? probe.value :
      tag === 'textarea' ? value.replace(/\\r\\n?/g, '\\n') : value;
    const acceptsValue = field => field.type === kind && (field.value === expected ||
      (kind === 'color' && /^#[a-f0-9]{6}$/i.test(value) && field.value === value.toLowerCase()) ||
      (kind === 'range' && /^-?(?:\\d+|\\d*\\.\\d+)(?:e[+-]?\\d+)?$/i.test(value) && field.valueAsNumber === Number(value)));
    matches = () => acceptsValue(el);
    if (!acceptsValue(probe)) return rejected;
    el.focus();
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
    applied = 'value';
  } else if (el.isContentEditable) {
    el.focus();
    el.textContent = value;
    matches = () => el.isContentEditable && el.textContent === value;
    applied = 'contenteditable';
  } else {
    return { ok: false, error: '目标不是可编辑字段' };
  }
  const accepted = () => el.isConnected && !el.matches(':disabled') && !el.readOnly &&
    owner() === form && el.getAttribute('name') === name && matches();
  if (!accepted()) return rejected;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await Promise.resolve();
  if (!accepted()) return rejected;
  const out = { ok: true, applied };
  if (submit) {
    if (form && form.requestSubmit) { form.requestSubmit(); out.submitted = 'form'; }
    else {
      for (const type of ['keydown', 'keypress', 'keyup']) {
        el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      }
      out.submitted = 'enter';
    }
  }
  return out;
}`;

/** 填表表达式的完整源码。 */
export function typeExpression(selector: string, value: string, submit: boolean): string {
  return `(${TYPE_SOURCE})(${JSON.stringify(selector)}, ${JSON.stringify(value)}, ${submit ? 'true' : 'false'})`;
}
