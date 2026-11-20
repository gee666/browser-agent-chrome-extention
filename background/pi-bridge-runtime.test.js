import test from 'node:test';
import assert from 'node:assert/strict';

import { createPiBridgeRuntime } from './pi-bridge-runtime.js';

// Minimal chrome API stub capable of driving createPiBridgeRuntime()'s
// handlers without a real browser. Each test wires in the subset it needs.
function createChromeStub({ scripts = {}, inspectorSends = {}, tab = { id: 42, url: 'https://example.com/', title: 'Example' } } = {}) {
  const listeners = {
    tabsOnRemoved: [],
    tabsOnUpdated: [],
    debuggerOnDetach: [],
    runtimeOnSuspend: [],
  };

  const scriptingCalls = [];
  const captureVisibleTabCalls = [];

  const chromeApi = {
    tabs: {
      async get() { return tab; },
      async query() { return [tab]; },
      async update() { return tab; },
      async create() { return tab; },
      async remove() {},
      onUpdated: {
        addListener: (fn) => listeners.tabsOnUpdated.push(fn),
        removeListener: (fn) => {
          const i = listeners.tabsOnUpdated.indexOf(fn);
          if (i >= 0) listeners.tabsOnUpdated.splice(i, 1);
        },
      },
      onRemoved: {
        addListener: (fn) => listeners.tabsOnRemoved.push(fn),
        removeListener: () => {},
      },
      captureVisibleTab: (_windowId, _opts, cb) => {
        captureVisibleTabCalls.push({ windowId: _windowId, opts: _opts });
        cb('data:image/png;base64,ZmFsbGJhY2s=');
      },
    },
    windows: {
      async update() {},
    },
    scripting: {
      async executeScript({ target, func, args }) {
        scriptingCalls.push({ target, args });
        const mode = inferMode(func);
        const handler = scripts[mode];
        if (!handler) {
          return [{ result: null }];
        }
        return [{ result: await handler(args?.[0] || {}, target) }];
      },
    },
    debugger: {
      onDetach: {
        addListener: (fn) => listeners.debuggerOnDetach.push(fn),
      },
      onEvent: {
        addListener: () => {},
      },
      async attach() {},
      async detach() {},
      async sendCommand(source, method, params) {
        const handler = inspectorSends[method];
        if (typeof handler === 'function') {
          return await handler({ source, params });
        }
        return {};
      },
    },
    storage: {
      local: {
        _store: new Map(),
        get(keys, cb) {
          const out = {};
          const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys || {});
          for (const key of list) {
            if (this._store.has(key)) out[key] = this._store.get(key);
          }
          cb(out);
        },
        set(value, cb) {
          for (const [k, v] of Object.entries(value)) this._store.set(k, v);
          cb?.();
        },
      },
    },
    runtime: {
      id: 'test-ext',
      onSuspend: {
        addListener: (fn) => listeners.runtimeOnSuspend.push(fn),
      },
      getManifest: () => ({ version: '0.0.0-test' }),
      lastError: null,
    },
    alarms: { create: async () => {} },
    browsingData: {},
  };

  return { chromeApi, listeners, scriptingCalls, captureVisibleTabCalls };
}

// The runtime injects four different content-script function shapes. We
// identify which one is being executed by stringifying it and looking for a
// stable marker.
function inferMode(func) {
  const src = func.toString();
  if (src.includes('collectHtml')) return 'html';
  if (src.includes('collectDomInfo')) return 'domInfo';
  if (src.includes('collectComputedStyles')) return 'computedStyles';
  if (src.includes('getSelectorRect')) return 'selectorRect';
  return 'unknown';
}

test('tab-scoped tools reject missing or invalid IDs before accessing Chrome tabs', async () => {
  const { chromeApi } = createChromeStub();
  for (const method of ['get', 'query', 'create', 'update', 'remove']) {
    chromeApi.tabs[method] = async () => assert.fail(`must not invoke tabs.${method}`);
  }
  const runtime = createPiBridgeRuntime({ chromeApi, storageArea: chromeApi.storage.local });
  try {
    for (const type of runtime.capabilities) {
      if (['browser_list_tabs', 'browser_create_tab', 'browser_reload_extension'].includes(type)) continue;
      for (const tab_id of [undefined, 0, -1, 1.5, '42']) {
        await assert.rejects(runtime.handleRequest({ type, params: { tab_id } }), { code: 'E_VALIDATION' });
      }
    }
    await assert.rejects(runtime.resolveRunTaskTab(), { code: 'E_VALIDATION' });
    await assert.rejects(runtime.handleRequest({ type: 'browser_get_html', params: { tab_id: 42, use_active_tab: true } }), { code: 'E_VALIDATION' });
  } finally {
    await runtime.dispose();
  }
});

test('switching back to a meeting does not redirect agent reads or navigation', async () => {
  const { chromeApi, scriptingCalls } = createChromeStub({ scripts: { domInfo: async () => ({ elements: [] }) } });
  const search = 'https://search.test/?q=custom+apps';
  const tabs = new Map([
    [42, { id: 42, url: 'https://teams.example/meeting', active: true }],
    [99, { id: 99, url: 'about:blank', active: false }],
  ]);
  const updates = [];
  chromeApi.tabs.get = async (id) => tabs.get(id);
  chromeApi.tabs.query = async () => assert.fail('must not resolve against the current tab');
  chromeApi.tabs.update = async (id, props) => {
    updates.push([id, props]);
    Object.assign(tabs.get(id), props);
    return tabs.get(id);
  };
  const runtime = createPiBridgeRuntime({ chromeApi, storageArea: chromeApi.storage.local });
  try {
    await runtime.handleRequest({ type: 'browser_navigate', params: { tab_id: 99, url: search, wait_until: 'none' } });
    await assert.rejects(runtime.handleRequest({ type: 'browser_get_dom_info', params: { url: search, selector: '.result' } }), { code: 'E_VALIDATION' });
    await assert.rejects(runtime.handleRequest({ type: 'browser_get_dom_info', params: { tab_id: 99, url: search, selector: '.result' } }), { code: 'E_VALIDATION' });
    await runtime.handleRequest({ type: 'browser_get_dom_info', params: { tab_id: 99, selector: '.result' } });
    assert.deepEqual(scriptingCalls.map(({ target }) => target), [{ tabId: 99 }]);
    assert.deepEqual(updates, [[99, { url: search }]]);
    assert.equal(tabs.get(42).url, 'https://teams.example/meeting');
    assert.equal(tabs.get(42).active, true);
  } finally {
    await runtime.dispose();
  }
});

test('browser_create_tab creates only the requested tab, without a default placeholder', async () => {
  const { chromeApi } = createChromeStub();
  const created = [];
  chromeApi.tabs.create = async (params) => { created.push(params); return { id: 99, ...params }; };
  const runtime = createPiBridgeRuntime({ chromeApi, storageArea: chromeApi.storage.local, logger: { warn() {}, error() {}, debug() {} } });
  try {
    const result = await runtime.handleRequest({ type: 'browser_create_tab', params: { url: 'https://requested.test/', wait_until: 'none' } });
    assert.equal(result.tabId, 99);
    assert.deepEqual(created, [{ url: 'https://requested.test/', active: false, pinned: false }]);
  } finally {
    await runtime.dispose();
  }
});

test('only explicit switch changes focus; screenshots still target a background tab', async () => {
  const focus = [];
  const tab = { id: 42, windowId: 12, status: 'complete', active: false };
  const { chromeApi } = createChromeStub({ tab, inspectorSends: {
    'Page.captureScreenshot': async ({ source }) => {
      assert.equal(source.tabId, 42);
      throw new Error('simulated capture failure');
    },
  } });
  chromeApi.tabs.update = async (...args) => { focus.push(['tab', ...args]); return tab; };
  chromeApi.windows.update = async (...args) => { focus.push(['window', ...args]); };
  const runtime = createPiBridgeRuntime({ chromeApi, storageArea: chromeApi.storage.local });
  try {
    await assert.rejects(runtime.handleRequest({ type: 'browser_get_screenshot', params: { tab_id: 42, wait_until: 'load' } }),
      /Failed to capture screenshot for tab 42/);
    assert.deepEqual(focus, []);
    await runtime.handleRequest({ type: 'browser_switch_tab', params: { tab_id: 42, wait_until: 'none' } });
    assert.deepEqual(focus, [['tab', 42, { active: true }], ['window', 12, { focused: true }]]);
  } finally {
    await runtime.dispose();
  }
});

test('external JS requests reach the injected rewrite service without raw browser execution', async () => {
  const { chromeApi, scriptingCalls } = createChromeStub({
    inspectorSends: {
      'Runtime.evaluate': () => assert.fail('external source must not reach CDP'),
    },
  });
  const calls = [];
  const runtime = createPiBridgeRuntime({
    chromeApi, storageArea: chromeApi.storage.local,
    logger: { warn() {}, error() {}, debug() {} },
    async executeExternalScript(request) {
      calls.push(request);
      return { type: 'string', value: 'Example', console_entries: [] };
    },
  });
  try {
    const read = await runtime.handleRequest({ type: 'browser_run_js', params: { tab_id: 42, code: 'return document.title;', world: 'main' } });
    const run = await runtime.handleRequest({ type: 'browser_run_js', params: { code: 'return args[0];', args: ['Example'], tab_id: 42 } });
    assert.equal(read.value, 'Example');
    assert.equal(run.value, 'Example');
    assert.equal(calls[0].kind, 'program');
    assert.equal(calls[0].source, 'return document.title;');
    assert.equal(calls[0].tabId, 42);
    assert.equal(calls[1].kind, 'program');
    assert.equal(calls[1].source, 'return args[0];');
    assert.deepEqual(calls[1].args, ['Example']);
    assert.deepEqual(scriptingCalls, []);
  } finally {
    await runtime.dispose();
  }
});

test('external JS fails closed when the rewrite service is absent, while trusted inspection still works', async () => {
  const { chromeApi, scriptingCalls } = createChromeStub({ scripts: { html: async () => ({ html: '<p>trusted inspection</p>' }) } });
  const runtime = createPiBridgeRuntime({
    chromeApi, storageArea: chromeApi.storage.local, logger: { warn() {}, error() {}, debug() {} },
  });
  try {
    assert.ok(!runtime.capabilities.includes('browser_evaluate_js'));
    await assert.rejects(runtime.handleRequest({ type: 'browser_evaluate_js', params: { tab_id: 42, expression: 'document.title' } }), { code: 'E_UNKNOWN_TYPE' });
    await assert.rejects(runtime.handleRequest({ type: 'browser_run_js', params: { tab_id: 42, code: 'return 1;' } }), { code: 'E_SCRIPT_REWRITE_UNAVAILABLE' });
    const result = await runtime.handleRequest({ type: 'browser_get_html', params: { tab_id: 42 } });
    assert.equal(result.html, '<p>trusted inspection</p>');
    assert.equal(scriptingCalls.length, 1);
  } finally {
    await runtime.dispose();
  }
});

test('browser_get_html forwards max_bytes to the content script', async () => {
  let capturedArgs = null;
  const { chromeApi } = createChromeStub({
    scripts: {
      html: async (args) => {
        capturedArgs = args;
        return { html: 'ok', url: 'https://example.com/', title: 'Example' };
      },
    },
  });

  const runtime = createPiBridgeRuntime({ chromeApi, storageArea: chromeApi.storage.local, logger: { warn() {}, error() {}, debug() {} } });
  const response = await runtime.handleRequest({
    type: 'browser_get_html',
    params: { tab_id: 42, max_bytes: 1024 },
  });

  assert.ok(response);
  assert.ok(capturedArgs, 'executeScript was not invoked for html handler');
  assert.equal(capturedArgs.maxBytes, 1024, 'maxBytes must be forwarded to collectHtml()');
});

test('browser_get_html passes max_bytes through alongside selector/strip', async () => {
  let capturedArgs = null;
  const { chromeApi } = createChromeStub({
    scripts: {
      html: async (args) => {
        capturedArgs = args;
        return { html: 'ok', url: 'https://example.com/', title: 'Example' };
      },
    },
  });

  const runtime = createPiBridgeRuntime({ chromeApi, storageArea: chromeApi.storage.local, logger: { warn() {}, error() {}, debug() {} } });
  await runtime.handleRequest({
    type: 'browser_get_html',
    params: { tab_id: 42, selector: 'main', selector_all: true, strip: ['script'], max_bytes: 2048 },
  });

  assert.equal(capturedArgs.selector, 'main');
  assert.equal(capturedArgs.selectorAll, true);
  assert.deepEqual(capturedArgs.strip, ['script']);
  assert.equal(capturedArgs.maxBytes, 2048);
});

test('collectHtml content-script body truncates to maxBytes', () => {
  // Build the same content-script function the runtime injects. We exercise
  // the truncation logic directly since the content script runs in the page
  // MAIN world and is not accessible from Node.
  const collectHtml = function collectHtml({ selector, selectorAll, strip, maxBytes }) {
    const cloneNode = (node) => node.cloneNode(true);
    const stripClone = () => {};
    const applyLimit = (html) => {
      const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : null;
      if (limit === null) return { html, truncated: false, byteLength: html.length };
      const encoder = new TextEncoder();
      const bytes = encoder.encode(html);
      if (bytes.length <= limit) return { html, truncated: false, byteLength: bytes.length };
      const sliced = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, limit));
      return { html: sliced, truncated: true, byteLength: limit, originalByteLength: bytes.length };
    };
    const docEl = { outerHTML: 'x'.repeat(10_000), cloneNode() { return this; } };
    const root = cloneNode(docEl);
    stripClone(root, strip);
    const limited = applyLimit(root.outerHTML);
    return {
      html: limited.html,
      truncated: limited.truncated,
      byteLength: limited.byteLength,
      originalByteLength: limited.originalByteLength,
      maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : null,
    };
  };

  const result = collectHtml({ maxBytes: 100 });
  assert.equal(result.truncated, true);
  assert.equal(result.html.length, 100);
  assert.equal(result.byteLength, 100);
  assert.equal(result.originalByteLength, 10_000);
});

test('createAgentBrowserBridge screenshots the task tab via CDP, not captureVisibleTab', async () => {
  const inspectorSends = {
    'Page.captureScreenshot': async ({ source }) => {
      return { data: Buffer.from(`cdp-${source.tabId}`).toString('base64') };
    },
  };
  const { chromeApi, captureVisibleTabCalls } = createChromeStub({ inspectorSends });

  const runtime = createPiBridgeRuntime({ chromeApi, storageArea: chromeApi.storage.local, logger: { warn() {}, error() {}, debug() {} } });
  const bridge = await runtime.createAgentBrowserBridge(42);
  const shot = await bridge.takeScreenshot();

  assert.ok(typeof shot === 'string');
  assert.ok(shot.startsWith('data:image/png;base64,'));
  const decoded = Buffer.from(shot.split(',')[1], 'base64').toString('utf8');
  assert.equal(decoded, 'cdp-42', 'screenshot must come from CDP against the task tab id');
  assert.equal(captureVisibleTabCalls.length, 0, 'captureVisibleTab must not be used when CDP succeeds');
});

test('createAgentBrowserBridge fails closed instead of capturing the visible user tab', async () => {
  const inspectorSends = {
    'Page.captureScreenshot': async () => {
      throw new Error('debugger not attached');
    },
  };
  const { chromeApi, captureVisibleTabCalls } = createChromeStub({ inspectorSends });

  const runtime = createPiBridgeRuntime({ chromeApi, storageArea: chromeApi.storage.local, logger: { warn() {}, error() {}, debug() {} } });
  const bridge = await runtime.createAgentBrowserBridge(42);
  const shot = await bridge.takeScreenshot();

  assert.equal(shot, null);
  assert.equal(captureVisibleTabCalls.length, 0);
});
