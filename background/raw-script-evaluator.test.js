// DO NOT DELETE: guards the run-arbitrary-JS path. See raw-script-evaluator.js.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildRawScriptExpression, createRawScriptEvaluator } from './raw-script-evaluator.js';
import { createNativeScriptRuntime } from './native-script-runtime.js';

const run = (source, args, opts) => (0, eval)(buildRawScriptExpression(source, args, opts));

test('function-body scripts run as is with args and return values', async () => {
  globalThis.__clicked = 0;
  const out = await run('globalThis.__clicked += args[0]; return "ok";', [2]);
  assert.equal(globalThis.__clicked, 2);
  assert.deepEqual({ value: out.value, type: out.type }, { value: 'ok', type: 'string' });
});

test('bare expressions return their value', async () => {
  const out = await run('[1, 2].map(x => x * 2)', [], { expression: true });
  assert.deepEqual(out.value, [2, 4]);
  assert.equal(out.subtype, 'array');
});

test('await, console capture and exceptions', async () => {
  const out = await run('console.log("hi", {a: 1}); await null; throw new TypeError("boom");', []);
  assert.equal(out.exception.name, 'TypeError');
  assert.equal(out.exception.message, 'boom');
  assert.deepEqual(out.console_entries, [{ level: 'log', args: ['hi', { a: 1 }] }]);
});

test('evaluator sends the source through CDP Runtime.evaluate', async () => {
  const calls = [];
  const inspector = {
    async sendCommand(tabId, method, params) {
      calls.push({ tabId, method, params });
      if (method === 'Runtime.compileScript') return { exceptionDetails: { text: 'SyntaxError' } };
      return { result: { value: await (0, eval)(params.expression) } };
    },
  };
  const rawEvaluate = createRawScriptEvaluator({ getInspector: () => inspector });
  const out = await rawEvaluate({ tabId: 5, source: 'return 40 + 2;', args: [], captureConsole: true });
  assert.equal(out.value, 42);
  assert.deepEqual(out.console_entries, []);
  const evaluate = calls.find((c) => c.method === 'Runtime.evaluate');
  assert.equal(evaluate.tabId, 5);
  assert.equal(evaluate.params.awaitPromise, true);
  assert.match(evaluate.params.expression, /return 40 \+ 2;/);
});

test('runtime hands rawEvaluate to the script service', async () => {
  const rawEvaluate = async () => ({ value: 1, type: 'number' });
  let seen;
  const runtime = createNativeScriptRuntime({
    loadProvider: async () => ({ complete: async () => '' }),
    createInputControl: async () => ({ execute() {}, abort() {}, disconnect() {} }),
    createService: (options) => { seen = options; return { executeExternalScript: async () => ({ type: 'undefined' }) }; },
    rawEvaluate,
  });
  await runtime.executeExternalScript({ tabId: 1 });
  assert.equal(seen.rawEvaluate, rawEvaluate);
});
