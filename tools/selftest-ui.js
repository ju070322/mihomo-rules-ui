'use strict';
/**
 * 前端联调测试：DOM 桩 + 真实后端。
 * GET 走真实的 127.0.0.1:3085（验证契约），PATCH/DELETE 用 mock（避免真的改线上配置）。
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_DIR = process.env.RULES_UI_PUBLIC_DIR || path.resolve(__dirname, '..', 'public');
const BASE = process.env.RULES_UI_BASE || ('http://127.0.0.1:' + (process.env.PORT || '3085'));
const realFetch = globalThis.fetch;

let failures = 0;
let checks = 0;
function check(name, cond, extra) {
  checks += 1;
  if (!cond) failures += 1;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra && !cond ? '  → ' + extra : ''));
}

/* ---------------- DOM 桩 ---------------- */
class StubEl {
  constructor(tag, id) {
    this.tagName = (tag || 'div').toUpperCase();
    this.id = id || '';
    this.children = [];
    this.dataset = {};
    this.style = {};
    this._text = '';
    this._html = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.classKey = new Set();
    this._listeners = {};
    const self = this;
    this.classList = {
      add: (...c) => c.forEach((x) => self.classKey.add(x)),
      remove: (...c) => c.forEach((x) => self.classKey.delete(x)),
      contains: (c) => self.classKey.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !self.classKey.has(c) : !!force;
        if (on) self.classKey.add(c);
        else self.classKey.delete(c);
        return on;
      },
    };
  }
  get textContent() {
    return this._text;
  }
  set textContent(v) {
    this._text = String(v);
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(v) {
    this._html = String(v);
  }
  setAttribute(k, v) {
    this['attr_' + k] = String(v);
  }
  getAttribute(k) {
    return this['attr_' + k] === undefined ? null : this['attr_' + k];
  }
  removeAttribute(k) {
    delete this['attr_' + k];
  }
  addEventListener(t, fn) {
    (this._listeners[t] = this._listeners[t] || []).push(fn);
  }
  removeEventListener() {}
  appendChild(c) {
    c.parentEl = this;
    this.children.push(c);
    return c;
  }
  insertBefore(c) {
    this.children.push(c);
    return c;
  }
  removeChild(c) {
    this.children = this.children.filter((x) => x !== c);
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get lastElementChild() {
    return this.children[this.children.length - 1] || null;
  }
  remove() {
    if (!this.parentEl) return;
    this.parentEl.children = this.parentEl.children.filter((x) => x !== this);
    this.parentEl = null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  closest(sel) {
    return this.matchesSel(sel) ? this : null;
  }
  matchesSel(sel) {
    if (!sel) return false;
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.classKey.has(sel.slice(1));
    if (sel.startsWith('[')) {
      const m = /\[([\w-]+)(?:="([^"]*)")?\]/.exec(sel);
      if (!m) return false;
      const key = m[1].startsWith('data-')
        ? m[1].slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
        : m[1];
      if (m[1].startsWith('data-')) {
        if (!(key in this.dataset)) return false;
        return m[2] === undefined || String(this.dataset[key]) === m[2];
      }
      return this.getAttribute(m[1]) !== null;
    }
    return this.tagName === sel.toUpperCase();
  }
  focus() {}
  blur() {}
  scrollIntoView() {}
  contains() {
    return false;
  }
  get offsetHeight() {
    return 0;
  }
  get offsetWidth() {
    return 0;
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, width: 0, height: 0 };
  }
}

const registry = new Map();
function el(selector) {
  if (!registry.has(selector)) registry.set(selector, new StubEl('div', selector.replace(/^#/, '')));
  return registry.get(selector);
}

const docListeners = {};
const document = {
  readyState: 'complete',
  body: new StubEl('body'),
  documentElement: new StubEl('html'),
  addEventListener: (t, fn) => {
    (docListeners[t] = docListeners[t] || []).push(fn);
  },
  removeEventListener: () => {},
  createElement: (t) => new StubEl(t),
  getElementById: (id) => el('#' + id),
  querySelector: (sel) => (sel && sel.startsWith('#') ? el(sel) : null),
  querySelectorAll: () => [],
};

/* ---------------- fetch：GET 走真实后端，写操作走 mock ---------------- */
const calls = [];
let mockMode = null; // null=真实；其它值时拦截写操作

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 订阅 mock 数据（updatedAt 刻意带纳秒，验证前端时间解析） */
const MOCK_SUB_PROVIDERS = [
  { name: 'sub', present: true, vehicleType: 'HTTP', type: 'Proxy', nodes: 141, updatedAt: '2026-11-30T14:33:06.578785084Z', subscriptionInfo: null },
  { name: 'sub-1x', present: true, vehicleType: 'HTTP', type: 'Proxy', nodes: 141, updatedAt: '2026-11-30T14:33:06.586785164Z', subscriptionInfo: null },
  { name: 'sub-2x', present: true, vehicleType: 'HTTP', type: 'Proxy', nodes: 141, updatedAt: '2026-11-30T14:33:06.590785205Z', subscriptionInfo: null },
];

function mockSubStatus(mode, overrides) {
  const opts = overrides || {};
  const isHttp = mode === 'http';
  const hasInterval = Object.prototype.hasOwnProperty.call(opts, 'interval');
  const interval = hasInterval ? opts.interval : (isHttp ? 21600 : 3600);
  const hasAuto = Object.prototype.hasOwnProperty.call(opts, 'autoUpdate');
  return Object.assign(
    {
      ok: true,
      mode,
      urlMasked: 'https://cdn.example.org/…NmY2',
      urlConfigured: isHttp,
      canRestoreUrl: true,
      interval,
      autoUpdate: hasAuto ? opts.autoUpdate : interval > 0,
      providers: MOCK_SUB_PROVIDERS.map((p) => Object.assign({}, p)),
      providerError: null,
      quota: isHttp
        ? { usedBytes: 62411932, totalBytes: 536870912000, expireAt: 1798754003000 }
        : null,
      configPath: '/vol1/docker/mihomo/config.yaml',
    },
    opts,
  );
}

function mockJsonResponse(payload, status) {
  return new Response(JSON.stringify(payload), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockSubscriptionResponse(url, method, body) {
  if (mockMode === 'subscription-error') {
    return mockJsonResponse({ ok: false, error: '当前不是 URL 模式，请先填写订阅地址' }, 400);
  }
  if (url.includes('/api/subscription/import')) {
    const keepAuto = /keepAuto=1/.test(url);
    return mockJsonResponse({
      ok: true,
      count: 2,
      files: ['sub.yaml', 'sub-1x.yaml', 'sub-2x.yaml'],
      mode: keepAuto ? 'http' : 'file',
      message: keepAuto ? 'mock 已导入 2 个节点，已触发刷新（下次订阅更新会覆盖）' : 'mock 已导入 2 个节点，并切换为「本地文件」模式（不再自动更新）',
      providers: MOCK_SUB_PROVIDERS,
      state: mockSubStatus(keepAuto ? 'http' : 'file'),
    });
  }
  if (url.includes('/api/subscription/refresh')) {
    return mockJsonResponse({
      ok: true,
      results: [
        { name: 'sub', ok: true, status: 200 },
        { name: 'sub-1x', ok: true, status: 200 },
        { name: 'sub-2x', ok: true, status: 200 },
      ],
      providers: MOCK_SUB_PROVIDERS,
      state: mockSubStatus('http'),
    });
  }
  const interval = body && typeof body.interval === 'number' ? body.interval : 21600;
  return mockJsonResponse({
    ok: true,
    mode: 'http',
    message: interval === 0 ? '已关闭自动更新（可随时手动刷新）' : 'mock 订阅已保存',
    backup: 'mock-backup',
    providers: MOCK_SUB_PROVIDERS,
    state: mockSubStatus('http', { interval, autoUpdate: interval > 0 }),
  });
}

const sandboxFetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  const method = ((init && init.method) || 'GET').toUpperCase();
  const full = new URL(url, BASE).toString();
  if (mockMode && method !== 'GET') {
    let parsedBody = null;
    let rawBody = null;
    if (init && init.body !== undefined) {
      rawBody = typeof init.body === 'string' ? init.body : String(init.body);
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = null;
      }
    }
    calls.push({ url: full, method, body: parsedBody, rawBody, headers: (init && init.headers) || {} });

    // 订阅写操作：PUT / refresh / import（import 的 body 是原始 YAML，不做 JSON 解析）
    if (mockMode === 'subscription' || mockMode === 'subscription-error' || mockMode === 'subscription-slow') {
      if (mockMode === 'subscription-slow') await sleep(120);
      return mockSubscriptionResponse(full, method, parsedBody);
    }

    if (mockMode === 'patch') {
      return new Response(
        JSON.stringify({ ok: true, message: 'mock 修改成功', reloadMs: 321, total: 7594, aligned: true, rule: { i: 1, type: 'DOMAIN-SUFFIX', value: 'x', target: 'DIRECT' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (mockMode === 'conflict') {
      return new Response(JSON.stringify({ ok: false, error: '配置已被外部修改（目标不符），请点「刷新」重新加载' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (mockMode === 'align') {
      return new Response(JSON.stringify({ ok: true, aligned: true, inserted: 1, message: 'mock 已对齐' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, message: 'mock ok', total: 7593, reloadMs: 300 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return realFetch(full, init);
};

/* 二次确认弹窗：submit/delete 会先弹确认，测试里自动点「确定」 */
async function withAutoConfirm(fn, answer) {
  let resolved = false;
  const timer = (async () => {
    for (let i = 0; i < 100 && !resolved; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      if (typeof context.__app.state.confirmResolver === 'function') {
        context.__app.state.confirmResolver(answer !== false);
        resolved = true;
      }
    }
  })();
  const result = await fn();
  await timer;
  return result;
}

/* ---------------- 载入 app.js ---------------- */
const src = fs.readFileSync(path.join(APP_DIR, 'app.js'), 'utf8');
const sandbox = {
  document,
  window: {},
  console,
  fetch: sandboxFetch,
  Response,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  Date,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  alert: () => {},
  confirm: () => true,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
const context = vm.createContext(sandbox);
const expose = `
;globalThis.__toasts = [];
(function () {
  const _toast = toast;
  toast = function (msg) { globalThis.__toasts.push(String(msg)); return _toast.apply(null, arguments); };
})();
;globalThis.__app = {
  state, els,
  switchView, loadMainRules, renderMainTable, getFilteredMainRules,
  openMainRuleModal, submitMainRuleForm, deleteMainRule, alignMainTemplate,
  loadSubscription, renderSubscriptionView, applySubscriptionState,
  submitSubscriptionUrl, refreshSubscriptionProviders, onSubscriptionFileChange,
  importSubscriptionFile, restoreSubscriptionUrl, onSubscriptionInlineIntervalChange,
};`;
vm.runInContext(src + expose, context, { filename: 'app.js' });

const app = context.__app;
if (!app || !app.state) {
  console.error('无法从 vm 上下文取出内部符号');
  process.exit(1);
}

(async () => {
  await new Promise((r) => setTimeout(r, 1500)); // 等 init() 的首屏请求

  /* 1. 首屏 */
  check('init 后拿到 state.data', !!app.state.data, JSON.stringify(app.state.error));
  check('state.meta.installed 为 true', app.state.data && app.state.data.meta && app.state.data.meta.installed === true);
  check('groups 已加载(28)', app.state.data && app.state.data.groups && app.state.data.groups.length === 28, String(app.state.data && app.state.data.groups && app.state.data.groups.length));
  check('typeDefs 已加载(13)', app.state.typeDefs.length === 13, String(app.state.typeDefs.length));
  check('默认视图是 custom', app.state.view === 'custom');
  check('tab 计数已写入', /\d/.test(el('#tab-main-count').textContent) || el('#tab-main-count').textContent.includes('7'), el('#tab-main-count').textContent);
  const indexHtml = fs.readFileSync(path.join(APP_DIR, 'index.html'), 'utf8');
  const tabsPos = indexHtml.indexOf('class="view-tabs"');
  const metaPos = indexHtml.indexOf('id="meta-strip"');
  const firstViewPos = indexHtml.indexOf('id="view-custom"');
  check('meta-strip 位于 tabs 之后、三个视图之前', tabsPos >= 0 && metaPos > tabsPos && metaPos < firstViewPos, tabsPos + '/' + metaPos + '/' + firstViewPos);
  check('meta-strip 已渲染运行信息', el('#meta-strip').innerHTML.includes('主配置'), el('#meta-strip').innerHTML.slice(0, 80));
  const customHtml = indexHtml.slice(indexHtml.indexOf('id="view-custom"'), indexHtml.indexOf('id="view-main"'));
  const mainHtml = indexHtml.slice(indexHtml.indexOf('id="view-main"'), indexHtml.indexOf('id="view-sub"'));
  const subHtml = indexHtml.slice(indexHtml.indexOf('id="view-sub"'));
  check('三个视图都有 .card-head', /class="card-head"/.test(customHtml) && /class="card-head"/.test(mainHtml) && /class="card-head"/.test(subHtml));
  check('订阅四个卡片都使用 .card-head', (subHtml.match(/class="card-head"/g) || []).length === 4, String((subHtml.match(/class="card-head"/g) || []).length));
  check('运行信息已是带卡片头的卡片', /id="meta-card"[\s\S]*?<h2>运行信息<\/h2>[\s\S]*?id="meta-strip"/.test(indexHtml));
  check('meta-strip 已改为行式 KV', /class="kv-row"/.test(el('#meta-strip').innerHTML) && /class="kv-label"/.test(el('#meta-strip').innerHTML) && /class="kv-value/.test(el('#meta-strip').innerHTML) && !/meta-item/.test(el('#meta-strip').innerHTML));
  check('stats 已作为卡片 footer', (indexHtml.match(/class="stats card-footer/g) || []).length === 2, String((indexHtml.match(/class="stats card-footer/g) || []).length));
  check('自定义卡片头显示条数', /共 \d+ 条/.test(el('#custom-rule-count').textContent), el('#custom-rule-count').textContent);
  check('卡片头文案为 运行信息/自定义规则/内置规则', /<h2>运行信息<\/h2>/.test(indexHtml) && /<h2>自定义规则<\/h2>/.test(indexHtml) && /<h2>内置规则<\/h2>/.test(indexHtml));

  /* 2. 切到主配置视图并加载 7594 条 */
  app.switchView('main');
  check('切换后 view=main', app.state.view === 'main');
  check('主配置 tab 高亮', el('#tab-main').classList.contains('is-active'));
  check('自定义 tab 取消高亮', !el('#tab-custom').classList.contains('is-active'));

  // switchView('main') 内部会触发 loadMainRules，此处等它跑完（1.4MB JSON 需要一会儿）
  for (let i = 0; i < 100 && !app.state.main.loaded && !app.state.main.error; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!app.state.main.loaded && !app.state.main.error) {
    await app.loadMainRules();
    for (let i = 0; i < 100 && !app.state.main.loaded && !app.state.main.error; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  check('loadMainRules 成功', app.state.main.loaded === true, app.state.main.error);
  check('主配置规则数 7594', app.state.main.total === 7594, String(app.state.main.total));
  check('aligned=true', app.state.main.aligned === true);
  check('内置规则卡片头显示条数', el('#main-rule-count').textContent.includes('7594'), el('#main-rule-count').textContent);

  /* 3. 分页 */
  app.renderMainTable();
  const pageSize = app.state.main.pageSize;
  const totalPages = Math.ceil(7594 / pageSize);
  check('pageSize=50', pageSize === 50);
  const html = el('#main-rules-body').innerHTML;
  const rowCount = (html.match(/<tr class="rule-row/g) || []).length;
  check('第一页渲染 50 行', rowCount === 50, '实际 ' + rowCount);
  check('分页指示器正确', el('#main-page-indicator').textContent.includes('1') && el('#main-page-indicator').textContent.includes(String(totalPages)), el('#main-page-indicator').textContent);
  check('总数/筛选后文案正确', el('#main-stat-total').textContent === '7594' && el('#main-stat-filtered').textContent === '7594', el('#main-stat-total').textContent + '/' + el('#main-stat-filtered').textContent);

  app.state.main.page = 2;
  app.renderMainTable();
  const html2 = el('#main-rules-body').innerHTML;
  check('翻到第 2 页', app.state.main.page === 2);
  check('第 2 页内容与第 1 页不同', html2 !== html);
  check('主配置 stats 已合并（无独立分页面板）', !/id="main-pagination"/.test(indexHtml) && /id="main-stats"/.test(indexHtml));
  (el('#main-prev')._listeners.click || []).forEach((fn) => fn({}));
  check('stats 合并后「上一页」仍可翻页', app.state.main.page === 1, 'page=' + app.state.main.page);
  (el('#main-next')._listeners.click || []).forEach((fn) => fn({}));
  check('stats 合并后「下一页」仍可翻页', app.state.main.page === 2, 'page=' + app.state.main.page);

  /* 4. 搜索过滤 */
  app.state.main.filter.search = 'github';
  app.state.main.page = 1;
  app.renderMainTable();
  const filteredCount = app.getFilteredMainRules ? app.getFilteredMainRules().length : -1;
  check('搜索 github 有结果', filteredCount > 0 && filteredCount < 7594, String(filteredCount));
  const hits = (el('#main-rules-body').innerHTML.match(/github/gi) || []).length;
  check('渲染结果里含 github', hits > 0, String(hits));

  app.state.main.filter.search = 'zzz-not-exist-zzz';
  app.renderMainTable();
  check('无结果时显示提示', el('#main-table-state').hidden === false && /没有匹配/.test(el('#main-table-state').innerHTML), el('#main-table-state').innerHTML.slice(0, 80));

  app.state.main.filter.search = '';
  app.state.main.page = 1;
  app.renderMainTable();

  /* 5. 打开编辑弹窗 */
  const target = app.state.main.rules[7];
  const snap = { type: target.type, value: target.value, target: target.target };
  app.openMainRuleModal(target);
  check('弹窗打开', app.state.main.editingIndex === 7);
  check('类型只读回填（含原始 type）', String(el('#m-type').value).includes(target.type), el('#m-type').value);
  check('值回填', el('#m-value').value === target.value, el('#m-value').value);
  check('目标下拉回填', el('#m-target').value === target.target, el('#m-target').value);
  check('目标下拉含 optgroup', /optgroup/i.test(el('#m-target').innerHTML));

  /* 6. 提交修改（mock PATCH） */
  mockMode = 'patch';
  el('#m-target').value = 'DIRECT';
  el('#m-value').value = target.value;
  await withAutoConfirm(() => app.submitMainRuleForm({ preventDefault() {} }));
  check('发出了 PATCH', calls.length === 1 && calls[0].method === 'PATCH', JSON.stringify(calls.map((c) => c.method)));
  const body = calls.length ? calls[0].body : {};
  check('PATCH 路径含索引', calls.length && /\/api\/main-rules\/7$/.test(calls[0].url), calls.length ? calls[0].url : '');
  check('PATCH 带 expect.type', body.expect && body.expect.type === snap.type, JSON.stringify(body.expect));
  check('PATCH 带 expect.value', body.expect && body.expect.value === snap.value, JSON.stringify(body.expect));
  check('PATCH 带 expect.target', body.expect && body.expect.target === snap.target, JSON.stringify(body.expect));
  check('PATCH body.target 正确', body.target === 'DIRECT', JSON.stringify(body));

  /* 7. 409 冲突处理 */
  calls.length = 0;
  mockMode = 'conflict';
  app.openMainRuleModal(app.state.main.rules[7]);
  el('#m-target').value = 'REJECT';
  await withAutoConfirm(() => app.submitMainRuleForm({ preventDefault() {} }));
  const toasts = (context.__toasts || []).join(' | ');
  const errText = el('#m-form-error').textContent + ' | ' + toasts;
  check('409 有"外部修改/刷新"提示', /外部修改|刷新/.test(errText), errText.slice(0, 160));

  /* 8. 删除（mock DELETE） */
  calls.length = 0;
  mockMode = null; // -> 走默认 mock（非 GET 都拦截）
  mockMode = 'delete';
  const toDel = app.state.main.rules[9];
  await withAutoConfirm(() => app.deleteMainRule(toDel));
  const delCall = calls.find((c) => c.method === 'DELETE');
  check('发出了 DELETE', !!delCall, JSON.stringify(calls.map((c) => c.method)));
  check('DELETE 路径含索引', delCall && new RegExp('/api/main-rules/' + toDel.i + '$').test(delCall.url), delCall ? delCall.url : '');
  check('DELETE 带 expect', delCall && delCall.body && delCall.body.expect && delCall.body.expect.value === toDel.value, delCall ? JSON.stringify(delCall.body) : '');

  /* 9. 对齐模板 */
  calls.length = 0;
  mockMode = 'align';
  await app.alignMainTemplate();
  const alignCall = calls.find((c) => /\/api\/main-rules\/align$/.test(c.url));
  check('发出了 align 请求', !!alignCall, JSON.stringify(calls.map((c) => c.url)));

  /* 10. 订阅视图：GET 走真实后端（只读验证契约） */
  app.switchView('subscription');
  check('切换后 view=subscription', app.state.view === 'subscription');
  check('订阅 tab 高亮', el('#tab-sub').classList.contains('is-active'));
  check('订阅视图显示、其他视图隐藏', el('#view-sub').hidden === false && el('#view-custom').hidden === true && el('#view-main').hidden === true);

  for (let i = 0; i < 50 && !app.state.subscription.loaded && !app.state.subscription.error; i += 1) {
    await sleep(100);
  }
  check('GET /api/subscription 加载成功', app.state.subscription.loaded === true, app.state.subscription.error);
  const subStatus = app.state.subscription.status;
  check('订阅 mode 契约合法', !!subStatus && (subStatus.mode === 'http' || subStatus.mode === 'file'), subStatus && subStatus.mode);
  check('GET 返回 autoUpdate 并归一化为布尔', !!subStatus && typeof subStatus.autoUpdate === 'boolean', subStatus && String(subStatus.autoUpdate));
  check('订阅 providers 为 3 个', !!subStatus && subStatus.providers.length === 3, String(subStatus && subStatus.providers.length));
  check('provider 节点数 > 0', !!subStatus && subStatus.providers.some((p) => p.nodes > 0), JSON.stringify(subStatus && subStatus.providers.map((p) => p.nodes)));
  check('状态卡渲染模式徽章', /URL 自动更新|本地文件/.test(el('#sub-mode-badge').textContent), el('#sub-mode-badge').textContent);
  check('状态卡渲染脱敏 URL', String(el('#sub-url-masked').textContent).length > 0, el('#sub-url-masked').textContent);
  const inlineExpected = (subStatus.autoUpdate === false || subStatus.interval === 0) ? '0' : String(Math.round(subStatus.interval / 60));
  check('状态卡 inline 间隔 select 存在且选中当前值', el('#sub-interval-inline').value === inlineExpected, el('#sub-interval-inline').value + ' vs ' + inlineExpected);
  check('inline 间隔含 30/60/180/360/720 与「从不」', ['30', '60', '180', '360', '720', '0'].every((v) => el('#sub-interval-inline').innerHTML.includes('value="' + v + '"')));
  check('provider 列表渲染 3 行', (el('#sub-providers').innerHTML.match(/sub-provider-row/g) || []).length === 3, el('#sub-providers').innerHTML.slice(0, 120));
  check('provider 更新时间 title 为绝对时间', /title="\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}"/.test(el('#sub-providers').innerHTML));
  check('间隔下拉包含 30/60/180/360/720', ['30', '60', '180', '360', '720'].every((m) => el('#sub-interval-select').innerHTML.includes('value="' + m + '"')));
  check('间隔下拉最后一项是「从不」value=0', el('#sub-interval-select').innerHTML.trim().endsWith('<option value="0">从不（不自动更新）</option>'), el('#sub-interval-select').innerHTML.slice(-90));
  if (subStatus && subStatus.quota) {
    check('套餐进度条已渲染', el('#sub-quota').hidden === false && String(el('#sub-quota-bar').style.width || '').indexOf('%') > 0, el('#sub-quota-bar').style.width);
    check('套餐已用/总量文案', el('#sub-quota-used').textContent.includes('已用') && el('#sub-quota-total').textContent.includes('共'), el('#sub-quota-used').textContent + ' / ' + el('#sub-quota-total').textContent);
    check('套餐到期日格式正确', /\d{4}-\d{2}-\d{2}/.test(el('#sub-quota-expire').textContent), el('#sub-quota-expire').textContent);
  } else {
    check('无套餐时隐藏配额块', el('#sub-quota').hidden === true);
  }

  // URL 显示 / 隐藏切换
  const fire = (selector, type, ev) => (el(selector)._listeners[type] || []).forEach((fn) => fn(ev || {}));
  el('#sub-url-input').type = 'password';
  fire('#sub-url-toggle', 'click');
  check('URL 显示切换为明文', el('#sub-url-input').type === 'text');
  fire('#sub-url-toggle', 'click');
  check('URL 再次点击恢复密码框', el('#sub-url-input').type === 'password');

  /* 11. 保存订阅 URL（mock PUT） */
  calls.length = 0;
  mockMode = 'subscription';
  el('#sub-url-input').value = 'https://example.com/sub.yaml';
  el('#sub-interval-select').value = '180';
  await withAutoConfirm(() => app.submitSubscriptionUrl({ preventDefault() {} }));
  const putCall = calls.find((c) => c.method === 'PUT');
  check('URL 保存发出 PUT /api/subscription', !!putCall && /\/api\/subscription$/.test(putCall.url), putCall ? putCall.url : JSON.stringify(calls.map((c) => c.url)));
  check('PUT body 含 mode/url/interval', !!putCall && putCall.body.mode === 'http' && putCall.body.url === 'https://example.com/sub.yaml' && putCall.body.interval === 10800, putCall ? JSON.stringify(putCall.body) : '');
  check('保存成功后清空 URL 输入框', el('#sub-url-input').value === '');
  check('保存成功 toast 使用后端 message', (context.__toasts || []).some((m) => m.includes('mock 订阅已保存')), (context.__toasts || []).slice(-3).join(' | '));
  check('表单保存后状态卡 inline 同步', el('#sub-interval-inline').value === '180', el('#sub-interval-inline').value);

  /* 11b. 状态卡 inline 间隔：改动即 PUT */
  calls.length = 0;
  mockMode = 'subscription';
  el('#sub-interval-inline').value = '30';
  await withAutoConfirm(() => app.onSubscriptionInlineIntervalChange());
  const putInline = calls.find((c) => c.method === 'PUT');
  check('inline 间隔发出 PUT /api/subscription', !!putInline && /\/api\/subscription$/.test(putInline.url), putInline ? putInline.url : JSON.stringify(calls.map((c) => c.url)));
  check('inline 间隔 PUT body 为 {mode,interval}', !!putInline && putInline.body.mode === 'http' && putInline.body.interval === 1800 && !Object.prototype.hasOwnProperty.call(putInline.body, 'url'), putInline ? JSON.stringify(putInline.body) : '');
  check('inline 修改后两处间隔控件同步', el('#sub-interval-inline').value === '30' && el('#sub-interval-select').value === '30', el('#sub-interval-inline').value + '/' + el('#sub-interval-select').value);
  check('inline 修改成功 toast 用后端 message', (context.__toasts || []).some((m) => m.includes('mock 订阅已保存')), (context.__toasts || []).slice(-3).join(' | '));

  /* 11c. 取消 confirm：不发请求并恢复原值 */
  const inlineBeforeCancel = el('#sub-interval-inline').value;
  el('#sub-interval-inline').value = '0';
  calls.length = 0;
  await withAutoConfirm(() => app.onSubscriptionInlineIntervalChange(), false);
  check('取消 inline 修改不发 PUT', calls.filter((c) => c.method === 'PUT').length === 0, JSON.stringify(calls.map((c) => c.method)));
  check('取消 inline 修改恢复原值', el('#sub-interval-inline').value === inlineBeforeCancel, el('#sub-interval-inline').value + ' vs ' + inlineBeforeCancel);

  /* 11d. inline 修改失败：红色错误条 + 恢复原值 */
  const inlineBeforeError = el('#sub-interval-inline').value;
  el('#sub-interval-inline').value = '720';
  calls.length = 0;
  mockMode = 'subscription-error';
  await withAutoConfirm(() => app.onSubscriptionInlineIntervalChange());
  check('inline 修改失败显示页面内错误条', el('#sub-error').hidden === false && el('#sub-error-text').textContent.includes('当前不是 URL 模式'), el('#sub-error-text').textContent);
  check('inline 修改失败恢复原值', el('#sub-interval-inline').value === inlineBeforeError, el('#sub-interval-inline').value + ' vs ' + inlineBeforeError);

  /* 12. 留空 URL 保存 = 只改更新间隔（后端新行为） */
  calls.length = 0;
  mockMode = 'subscription';
  el('#sub-url-input').value = '';
  el('#sub-interval-select').value = '360';
  await withAutoConfirm(() => app.submitSubscriptionUrl({ preventDefault() {} }));
  const putNoUrl = calls.find((c) => c.method === 'PUT');
  check('留空 URL 的 PUT 不带 url 字段', !!putNoUrl && putNoUrl.body.mode === 'http' && !Object.prototype.hasOwnProperty.call(putNoUrl.body, 'url'), putNoUrl ? JSON.stringify(putNoUrl.body) : '');
  check('留空 URL 时 interval 正确（360 分钟）', !!putNoUrl && putNoUrl.body.interval === 21600, putNoUrl ? String(putNoUrl.body.interval) : '');
  check('表单改 360 分钟后 inline 同步', el('#sub-interval-inline').value === '360' && el('#sub-interval-select').value === '360', el('#sub-interval-inline').value + '/' + el('#sub-interval-select').value);

  /* 12b. 选择「从不」：PUT interval=0，状态卡显示从不自动更新 */
  calls.length = 0;
  mockMode = 'subscription';
  el('#sub-url-input').value = '';
  el('#sub-interval-select').value = '0';
  await withAutoConfirm(() => app.submitSubscriptionUrl({ preventDefault() {} }));
  const putNever = calls.find((c) => c.method === 'PUT');
  check('选择从先后 PUT body.interval===0', !!putNever && putNever.body.interval === 0, putNever ? JSON.stringify(putNever.body) : '');
  check('选择从先后状态卡显示「从不自动更新」', el('#sub-interval-inline').value === '0' && el('#sub-interval-select').value === '0', el('#sub-interval-inline').value + '/' + el('#sub-interval-select').value);
  check('选择从先后 toast 使用后端 message', (context.__toasts || []).some((m) => m.includes('已关闭自动更新（可随时手动刷新）')), (context.__toasts || []).slice(-3).join(' | '));
  check('选择从先后下拉仍选中 value=0', el('#sub-interval-select').value === '0', el('#sub-interval-select').value);
  // autoUpdate=false 优先于 interval>0；interval=0 也视为从不
  app.applySubscriptionState(mockSubStatus('http', { interval: 3600, autoUpdate: false }));
  app.renderSubscriptionView();
  check('autoUpdate=false 时即使 interval>0 也显示从不', el('#sub-interval-inline').value === '0', el('#sub-interval-inline').value);
  app.applySubscriptionState(mockSubStatus('http', { interval: 0, autoUpdate: true }));
  app.renderSubscriptionView();
  check('interval=0 时显示从不', el('#sub-interval-inline').value === '0', el('#sub-interval-inline').value);

  /* 13. 保存失败：页面内红色错误条（读后端 error） */
  calls.length = 0;
  mockMode = 'subscription-error';
  el('#sub-url-input').value = 'https://bad.example/sub';
  await withAutoConfirm(() => app.submitSubscriptionUrl({ preventDefault() {} }));
  check('失败时显示页面内错误条', el('#sub-error').hidden === false && el('#sub-error-text').textContent.includes('当前不是 URL 模式'), el('#sub-error-text').textContent);
  check('失败后保存按钮恢复可用', el('#sub-save-btn').disabled === false && el('#sub-save-btn').textContent === '保存并应用');

  /* 14. 立即刷新订阅（mock POST refresh） */
  calls.length = 0;
  mockMode = 'subscription';
  await app.refreshSubscriptionProviders();
  check('刷新发出 POST /api/subscription/refresh', calls.some((c) => c.method === 'POST' && /\/api\/subscription\/refresh$/.test(c.url)), JSON.stringify(calls.map((c) => c.method + ' ' + c.url)));
  check('刷新成功 toast', (context.__toasts || []).some((m) => m.includes('订阅已刷新')));

  /* 15. 文件导入（mock，body 必须是原始 YAML） */
  el('#sub-file-input').files = [{
    name: 'nodes.yaml',
    size: 128,
    text: async () => 'proxies:\n  - name: n1\n    type: ss\n',
  }];
  await app.onSubscriptionFileChange();
  check('选择文件后显示文件名+大小', el('#sub-file-info').textContent.includes('nodes.yaml') && /\d/.test(el('#sub-file-info').textContent), el('#sub-file-info').textContent);
  check('选择文件后导入按钮可用', el('#sub-import-btn').disabled === false);
  calls.length = 0;
  await withAutoConfirm(() => app.importSubscriptionFile());
  const impCall = calls.find((c) => /\/api\/subscription\/import/.test(c.url));
  check('导入发出 POST import?keepAuto=0', !!impCall && /keepAuto=0/.test(impCall.url), impCall ? impCall.url : JSON.stringify(calls.map((c) => c.url)));
  check('导入 body 是原始 YAML 文本', !!impCall && typeof impCall.rawBody === 'string' && impCall.rawBody.includes('proxies:'), impCall ? String(impCall.rawBody).slice(0, 40) : '');
  check('导入 Content-Type 为 text/yaml', !!impCall && String((impCall.headers || {})['Content-Type'] || '').includes('text/yaml'), impCall ? JSON.stringify(impCall.headers) : '');
  check('导入成功后清空文件选择、禁用按钮', el('#sub-file-input').value === '' && el('#sub-import-btn').disabled === true);

  /* 15b. 勾选「导入后仍保持自动更新」→ keepAuto=1 */
  el('#sub-file-input').files = [{
    name: 'nodes2.yaml',
    size: 64,
    text: async () => 'proxies:\n  - name: n2\n    type: ss\n',
  }];
  await app.onSubscriptionFileChange();
  el('#sub-keep-auto').checked = true;
  calls.length = 0;
  await withAutoConfirm(() => app.importSubscriptionFile());
  const impKeep = calls.find((c) => /\/api\/subscription\/import/.test(c.url));
  check('勾选保持自动更新时 keepAuto=1', !!impKeep && /keepAuto=1/.test(impKeep.url), impKeep ? impKeep.url : JSON.stringify(calls.map((c) => c.url)));
  check('导入后清空 keepAuto 勾选', el('#sub-keep-auto').checked === false);

  /* 16. file 模式：恢复按钮 / 套餐隐藏 / 引导回 URL 表单 */
  app.applySubscriptionState(mockSubStatus('file', { canRestoreUrl: true }));
  app.renderSubscriptionView();
  check('file 模式显示恢复按钮', el('#sub-restore-btn').hidden === false);
  check('canRestoreUrl=true 时恢复按钮可点', el('#sub-restore-btn').disabled === false);
  check('file 模式隐藏套餐块', el('#sub-quota').hidden === true);
  let urlFocused = false;
  el('#sub-url-input').focus = () => { urlFocused = true; };
  app.restoreSubscriptionUrl();
  check('恢复按钮把焦点带回 URL 输入框', urlFocused === true);
  check('恢复按钮提示重新填写地址', (context.__toasts || []).some((m) => m.includes('填写原来的订阅地址')));

  app.applySubscriptionState(mockSubStatus('file', { canRestoreUrl: false }));
  app.renderSubscriptionView();
  check('canRestoreUrl=false 时恢复按钮禁用', el('#sub-restore-btn').hidden === false && el('#sub-restore-btn').disabled === true);

  /* 17. 保存中 loading 态（mock 延迟 120ms） */
  mockMode = 'subscription-slow';
  calls.length = 0;
  el('#sub-url-input').value = '';
  el('#sub-interval-select').value = '60';
  const slowTask = withAutoConfirm(() => app.submitSubscriptionUrl({ preventDefault() {} }));
  for (let i = 0; i < 100 && app.state.subscription.busy !== 'save'; i += 1) {
    await sleep(10);
  }
  check('保存中按钮进入 loading 态', el('#sub-save-btn').disabled === true && /保存中/.test(el('#sub-save-btn').textContent), el('#sub-save-btn').textContent);
  check('保存中其他操作按钮禁用', el('#sub-refresh-btn').disabled === true && el('#sub-import-btn').disabled === true);
  await slowTask;
  check('保存完成后按钮恢复', el('#sub-save-btn').disabled === false && el('#sub-save-btn').textContent === '保存并应用');

  console.log('\n' + (failures === 0 ? '全部通过' : '失败 ' + failures + ' 项') + '（共 ' + checks + ' 项）');
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常:', e && e.stack ? e.stack : e);
  process.exit(1);
});
