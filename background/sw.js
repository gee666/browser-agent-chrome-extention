import {
  AgentCore, ActionExecutor,
  OpenAIProvider, AnthropicProvider, OllamaProvider, OpenRouterProvider, NvidiaProvider,
  OpenAICodexOAuthProvider, AnthropicOAuthProvider, GeminiOAuthProvider,
  buildOpenAIAuthUrl, buildAnthropicAuthUrl, buildGeminiAuthUrl,
  exchangeOpenAICode, exchangeAnthropicCode, exchangeGeminiCode,
  OPENAI_REDIRECT_URI, ANTHROPIC_REDIRECT_URI, GEMINI_REDIRECT_URI,
  setPendingOAuth, setPendingOAuthTabId, getPendingOAuth, clearPendingOAuth,
  storeOAuthTokens, getOAuthTokens, clearOAuthTokens, parseRedirectUrl,
  formatDebugEntry, makeDebugFilename,
} from '../lib/browser-agent-core/background/index.js';
import * as core from '../lib/browser-agent-core/background/index.js';
// TODO(public-api): importing from the package `src/` entry reaches across
// the pi-browser-agent-bridge package boundary. The sub-library maintainers
// should expose `createBridgeController` and `startBridge` from the package
// entry point so the extension can depend on a stable public API rather than
// internal file paths. Refactor is intentionally out of scope here.
import { createBridgeController, startBridge } from '../lib/pi-browser-agent-bridge/src/index.js';
import { createPiBridgeRuntime } from './pi-bridge-runtime.js';
import { createConfiguredInputControl as createInputControl, createNativeScriptProvider, createNativeScriptRuntime } from './native-script-runtime.js';
import { createKeepalivePump } from './pi-bridge-keepalive.js';
import { DECISION_CONFIG_KEYS, decisionOptions, appendDiscoveryReport } from './decision-settings.js';
import { createPiBridgeReconciler } from './pi-bridge-reconciler.js';
import { createRawScriptEvaluator } from './raw-script-evaluator.js';
import {
  createTaskError,
  isSettledByStatus,
  buildTaskResult,
  buildTaskResultFromRun,
  throwIfCancelled,
  TaskCancelledError,
} from './task-lifecycle.js';

const DEFAULT_INPUT_BACKEND = 'cdp';

let currentAgent = null;
let currentInputControl = null;
let currentTaskRun = null;

function getLocal(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (data) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(data || {});
    });
  });
}

async function appendChatMessage(message) {
  const data = await getLocal(['chatMessages']);
  const chatMessages = Array.isArray(data.chatMessages) ? data.chatMessages : [];
  const next = [
    ...chatMessages,
    {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now(),
      ...message,
    },
  ].slice(-80);
  await chrome.storage.local.set({ chatMessages: next });
  chrome.runtime.sendMessage({ type: 'chat_messages', messages: next }).catch(() => {});
  return next;
}

function buildTaskFromConversation(messages) {
  const recent = (Array.isArray(messages) ? messages : []).slice(-24);
  const transcript = recent
    .filter((m) => ['user', 'assistant'].includes(m.role) && m.content)
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
    .join('\n\n');
  const latest = [...recent].reverse().find((m) => m.role === 'user')?.content || '';
  if (!transcript) return latest;
  return (
    `You are continuing an interactive browser-control chat. Use the full conversation context below.\n` +
    `The latest user message is the task/follow-up to satisfy now; previous assistant messages are what you already reported.\n\n` +
    `<conversation>\n${transcript}\n</conversation>\n\n` +
    `<latest_user_message>\n${latest}\n</latest_user_message>`
  );
}

const nativeScriptRuntime = createNativeScriptRuntime({
  loadConfiguration: loadAgentConfig,
  loadProvider: (config) => createNativeScriptProvider(config, createProvider),
  createInputControl: async ({ config, tabId }) => createInputControl({
    inputBackend: config.inputBackend || DEFAULT_INPUT_BACKEND,
    bridge: config.inputBackend === 'native' ? undefined : await piBridgeRuntime.createAgentBrowserBridge(tabId),
    inspector: piBridgeRuntime.inspector,
  }),
  isTaskRunning: () => currentTaskRun !== null,
  // Arbitrary JS runs AS IS when it cannot be translated. DO NOT REMOVE - see raw-script-evaluator.js.
  rawEvaluate: createRawScriptEvaluator({ getInspector: () => piBridgeRuntime.inspector }),
});

const piBridgeRuntime = createPiBridgeRuntime({
  chromeApi: chrome,
  logger: console,
  executeExternalScript: (request) => nativeScriptRuntime.executeExternalScript(request),
  async onRunTask(params) {
    return await startAgentTask(params, { fromPi: true });
  },
});

function publishAgentStatus(status) {
  chrome.storage.local.set({ agentStatus: status });
  chrome.runtime.sendMessage({ type: 'agent_status', status }).catch(() => {});
}

function normalizeTaskError(error, fallbackCode = 'E_RUNTIME') {
  if (error && typeof error === 'object' && typeof error.message === 'string') {
    return {
      code: typeof error.code === 'string' ? error.code : fallbackCode,
      message: error.message,
      details: error.details,
    };
  }

  return {
    code: fallbackCode,
    message: error instanceof Error ? error.message : String(error),
    details: error,
  };
}

function summarizeAgentHistory(agent) {
  // TODO(public-api): AgentCore currently exposes no public history accessor,
  // so we read the private `_history` field. browser-agent-core should add a
  // public `getHistorySummary()` (or equivalent) and this function should
  // call it. Refactor is intentionally out of scope here — this is a
  // documented cross-boundary read, not a new API addition.
  const historyFromPublicApi = typeof agent?.getHistorySummary === 'function'
    ? agent.getHistorySummary()
    : null;
  if (historyFromPublicApi && Array.isArray(historyFromPublicApi.recentSteps)) {
    return historyFromPublicApi;
  }
  const history = Array.isArray(agent?._history) ? agent._history : [];
  const entries = history.slice(-8).map((step) => ({
    stepNumber: typeof step?.stepNumber === 'number' ? step.stepNumber : null,
    evaluation: typeof step?.evaluation === 'string' ? step.evaluation : '',
    memory: typeof step?.memory === 'string' ? step.memory : '',
    nextGoal: typeof step?.nextGoal === 'string' ? step.nextGoal : '',
    actionResult: typeof step?.actionResult === 'string' ? step.actionResult : '',
  }));

  const lines = entries.map((entry, index) => {
    const parts = [];
    const num = typeof entry.stepNumber === 'number' ? entry.stepNumber + 1 : index + 1;
    if (entry.evaluation) parts.push(`evaluation: ${entry.evaluation}`);
    if (entry.nextGoal) parts.push(`next: ${entry.nextGoal}`);
    if (entry.actionResult) parts.push(`result: ${entry.actionResult}`);
    else if (entry.memory) parts.push(`memory: ${entry.memory}`);
    return `${num}. ${parts.join(' | ') || 'step recorded'}`;
  });

  return {
    steps: history.length,
    recentSteps: entries,
    text: lines.join('\n'),
  };
}

function appendTaskResultToChatOnce(taskRun, result) {
  if (!taskRun || taskRun.chatFinalAppended || !result) return;
  const finalState = result.state || result.status || result.finalStatus?.state;
  if (!['done', 'error', 'stopped'].includes(finalState)) return;
  taskRun.chatFinalAppended = true;
  const isError = finalState === 'error';
  const content = result.message || result.finalStatus?.message || (isError ? 'The task failed.' : 'Done.');
  appendChatMessage({
    role: 'assistant',
    kind: isError ? 'error' : 'final',
    content,
    meta: {
      state: finalState,
      historySummary: result.historySummary || null,
    },
  }).catch((error) => console.warn('[sw] failed to append final chat message', error));
}

function stopCurrentTask() {
  const taskRun = currentTaskRun;
  const hadRunningTask = !!taskRun;
  if (taskRun) taskRun.cancelRequested = true;

  // Abort reasoning and native input first. AgentCore now races every long
  // await (including LLM calls and waits) against this abort, while the input
  // bridge cancels any in-flight CDP key sequence.
  if (currentAgent) currentAgent.stop();
  if (currentInputControl) {
    currentInputControl.abort();
    currentInputControl = null;
  }

  const status = {
    state: 'stopped',
    message: hadRunningTask ? 'Task stopped by user' : null,
    timestamp: Date.now(),
    task: taskRun?.task || null,
    iteration: 0, maxIterations: 0, url: null, title: null,
  };
  publishAgentStatus(status);

  // Settle browser_run_task immediately even if cancellation happened during
  // startup or an underlying browser/LLM API takes time to unwind.
  if (taskRun && typeof taskRun.finish === 'function') {
    taskRun.finish(buildTaskResult(taskRun, 'stopped', {
      cancelled: true,
      message: status.message,
      finalStatus: status,
      historySummary: summarizeAgentHistory(currentAgent),
    }));
  }
  return status;
}

function createDebugLogger(isDebug) {
  return isDebug ? async (entry) => {
    try {
      const baseName = makeDebugFilename(entry).replace(/\.md$/, '');
      const mdFilename = baseName + '.md';
      const jpgFilename = baseName + '.jpg';

      const root = await self.navigator.storage.getDirectory();
      const logsDir = await root.getDirectoryHandle('logs', { create: true });

      let screenshotFile = null;
      if (entry.screenshot) {
        try {
          const b64 = entry.screenshot.split(',')[1];
          const binary = atob(b64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          const fh = await logsDir.getFileHandle(jpgFilename, { create: true });
          const wr = await fh.createWritable();
          await wr.write(bytes.buffer);
          await wr.close();
          screenshotFile = jpgFilename;
        } catch (imgErr) {
          console.warn('[sw] screenshot OPFS write failed:', imgErr);
        }
      }

      const content = formatDebugEntry({ ...entry, screenshotFile });
      const mh = await logsDir.getFileHandle(mdFilename, { create: true });
      const mw = await mh.createWritable();
      await mw.write(content);
      await mw.close();
    } catch (e) {
      console.warn('[sw] debugLog OPFS write failed:', e);
    }
  } : null;
}

async function loadAgentConfig() {
  return await new Promise((resolve, reject) => {
    chrome.storage.local.get(
      ['provider', 'apiKey', 'model', 'baseUrl', 'maxIterations', 'useVision', 'debugMode', 'inputBackend', 'reasoningLevel', ...DECISION_CONFIG_KEYS],
      (config) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(config);
      },
    );
  });
}

// A human starting a task from the extension UI selects the current tab.
// Capture it once at the UI boundary; Pi requests never take this path.
async function startPopupTask(params) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return await startAgentTask({ ...params, tab_id: tab?.id });
}

async function startAgentTask({
  taskId = null,
  task,
  debugMode = false,
  url = null,
  tab_id,
  maxIterations: maxIterationsOverride = null,
  max_iterations = null,
  useVision = null,
  use_vision = null,
} = {}, { fromPi = false } = {}) {
  if (nativeScriptRuntime.busy) {
    throw createTaskError('E_BUSY', 'Desktop input is owned by a browser script');
  }
  if (currentTaskRun) {
    throw createTaskError('E_BUSY', `Browser task ${currentTaskRun.taskId || 'current'} is already running`, {
      taskId: currentTaskRun.taskId || null,
      task: currentTaskRun.task || null,
    });
  }

  const taskRun = {
    taskId,
    task,
    startedAt: Date.now(),
    terminalResult: null,
    settled: false,
    cancelRequested: false,
    resolve: null,
    reject: null,
    promise: null,
    finish: null,
    chatFinalAppended: false,
    executionStarted: false,
  };
  taskRun.promise = new Promise((resolve, reject) => {
    taskRun.resolve = resolve;
    taskRun.reject = reject;
  });
  currentTaskRun = taskRun;

  const settle = (result) => {
    if (taskRun.settled) return taskRun.terminalResult;
    taskRun.settled = true;
    taskRun.terminalResult = result;
    appendTaskResultToChatOnce(taskRun, result);
    // Resolving the RPC and releasing execution ownership are intentionally
    // separate. Stop returns immediately, but a replacement task remains busy
    // until the old run has unwound and detached its input session.
    taskRun.resolve(result);
    return result;
  };
  taskRun.finish = settle;

  try {
    const config = await loadAgentConfig();
    throwIfCancelled(taskRun, 'config load');

    let inputBackend = config.inputBackend;
    if (!inputBackend) {
      inputBackend = DEFAULT_INPUT_BACKEND;
      chrome.storage.local.set({ inputBackend: DEFAULT_INPUT_BACKEND });
    }

    if (fromPi && inputBackend === 'native') {
      throw createTaskError('E_INPUT_BACKEND', 'Pi browser tasks require CDP input: Python desktop input cannot be confined to tab_id');
    }

    const llm = createProvider(config);
    if (config.decisionMode === 'jev' && typeof core.testJevConnection !== 'function') {
      throw new Error('Jev requires a browser-agent-core revision with Jev support. Select normal LLM mode until that core revision is available.');
    }
    const decisions = decisionOptions(config, createProvider, llm);
    taskRun.decisionTrace = [];
    await chrome.storage.local.set({ agentDecisionTrace: [] });
    throwIfCancelled(taskRun, 'decision setup');
    const target = await piBridgeRuntime.resolveRunTaskTab({ tab_id });
    throwIfCancelled(taskRun, 'tab resolution');

    const bridge = await piBridgeRuntime.createAgentBrowserBridge(target.tabId);
    throwIfCancelled(taskRun, 'bridge creation');

    if (url) {
      try {
        await bridge.navigate(url);
      } catch (error) {
        throw createTaskError('E_NAV_TIMEOUT', error?.message || `Failed to navigate task tab to ${url}`, { url, tabId: target.tabId });
      }
      throwIfCancelled(taskRun, 'initial navigation');
    }

    currentInputControl = createInputControl({ inputBackend, bridge, inspector: piBridgeRuntime.inspector });
    const executor = new ActionExecutor({ bridge, inputControl: currentInputControl });
    const runInputControl = currentInputControl;
    const maxIterations = (maxIterationsOverride ?? max_iterations ?? config.maxIterations) || 20;
    const debugLog = createDebugLogger(!!(debugMode || config.debugMode));

    let lastStatus = null;

    // Final cancellation gate before constructing / running the agent.
    throwIfCancelled(taskRun, 'agent construction');

    const runAgent = new AgentCore({
      llm,
      bridge,
      executor,
      ...decisions,
      onDiscovery: recordDiscoveryReport,
      onStatus: (status) => {
        const terminalState = status.state;
        // TODO(public-api): we copy the status into lastStatus and then mutate
        // the original `status` passed in by AgentCore to map recoverable
        // errors to a non-terminal 'thinking' state. This relies on the
        // AgentCore callback contract allowing in-place mutation. The
        // sub-library should expose a structured recoverable-error signal so
        // this mutation is not needed. Refactor is intentionally out of scope
        // here.
        lastStatus = { ...status };
        if (status.decision) {
          taskRun.decisionTrace.push({ ...status.decision, iteration: status.iteration, timestamp: status.timestamp });
          taskRun.decisionTrace = taskRun.decisionTrace.slice(-100);
          chrome.storage.local.set({ agentDecisionTrace: [...taskRun.decisionTrace] }).catch(() => {});
        }

        if (terminalState === 'error') {
          status.state = 'thinking';
          status.recoverable = true;
          status.recoverableErrorMessage = status.message || null;
        }

        if (isSettledByStatus(terminalState)) {
          settle(buildTaskResult(taskRun, terminalState, {
            message: status.message || null,
            finalStatus: lastStatus,
            historySummary: summarizeAgentHistory(runAgent),
          }));
        }
      },
      maxIterations,
      useVision: (useVision ?? use_vision ?? config.useVision) !== false,
      debugLog,
    });
    currentAgent = runAgent;

    if (Array.isArray(taskRun.pendingSteers) && taskRun.pendingSteers.length > 0 && typeof runAgent.addSteer === 'function') {
      for (const steer of taskRun.pendingSteers) runAgent.addSteer(steer);
      taskRun.pendingSteers = [];
    }

    taskRun.executionStarted = true;
    runAgent.run(task)
      .then((runResult) => {
        const result = {
          ...buildTaskResultFromRun(taskRun, { runResult, lastStatus }),
          historySummary: summarizeAgentHistory(runAgent),
        };
        if (result.finalStatus) publishAgentStatus(result.finalStatus);
        settle(result);
      })
      .catch((err) => {
        const normalizedError = normalizeTaskError(err);
        const errorStatus = {
          state: 'error', message: normalizedError.message, timestamp: Date.now(),
          task, iteration: 0, maxIterations,
          url: null, title: null, actionsCount: null,
        };
        bridge.sendStatus(errorStatus);
        settle(buildTaskResult(taskRun, 'error', {
          message: normalizedError.message,
          error: createTaskError(normalizedError.code, normalizedError.message, normalizedError.details),
          finalStatus: errorStatus,
          historySummary: summarizeAgentHistory(runAgent),
        }));
      })
      .finally(() => {
        try {
          if (runInputControl && typeof runInputControl.disconnect === 'function') {
            runInputControl.disconnect();
          }
        } catch (e) {
          console.warn('[sw] inputControl.disconnect() threw:', e);
        }
        if (currentInputControl === runInputControl) currentInputControl = null;
        if (currentAgent === runAgent) currentAgent = null;
        if (currentTaskRun === taskRun) currentTaskRun = null;
      });
  } catch (error) {
    if (error instanceof TaskCancelledError) {
      const cancelStatus = {
        state: 'stopped',
        message: error.message,
        timestamp: Date.now(),
        task,
        iteration: 0,
        maxIterations: 0,
        url: null,
        title: null,
      };
      publishAgentStatus(cancelStatus);
      settle(buildTaskResult(taskRun, 'stopped', {
        cancelled: true,
        message: error.message,
        finalStatus: cancelStatus,
      }));
    } else {
      const normalizedError = normalizeTaskError(error);
      const errorStatus = {
        state: 'error',
        message: normalizedError.message,
        timestamp: Date.now(),
        task,
        iteration: 0,
        maxIterations: 0,
        url: null,
        title: null,
        actionsCount: null,
      };
      publishAgentStatus(errorStatus);
      const result = buildTaskResult(taskRun, 'error', {
        message: normalizedError.message,
        error: createTaskError(normalizedError.code, normalizedError.message, normalizedError.details),
        finalStatus: errorStatus,
        historySummary: summarizeAgentHistory(currentAgent),
      });
      settle(result);
    }
  }

  // Startup failures/cancellation have no AgentCore .finally() to release the
  // slot. Once that pipeline has unwound it is safe to accept another task.
  if (!taskRun.executionStarted && taskRun.settled) {
    if (currentTaskRun === taskRun) currentTaskRun = null;
    currentAgent = null;
  }

  return await taskRun.promise;
}

const piBridgeController = createBridgeController({
  storageArea: chrome.storage.local,
  logger: console,
  startBridgeImpl(config) {
    return startBridge({
      enabled: config.enabled,
      url: config.url,
      urls: config.urls,
      autoConnect: true,
      logger: console,
      helloPayload: {
        v: 1,
        kind: 'hello',
        extensionId: chrome.runtime.id,
        version: chrome.runtime.getManifest().version,
        capabilities: [...piBridgeRuntime.capabilities],
      },
      async handleRequest(frame) {
        try {
          return await piBridgeRuntime.handleRequest(frame);
        } catch (error) {
          throw error?.code ? error : createTaskError('E_INTERNAL', error?.message || String(error), error);
        }
      },
    });
  },
});

const PI_BRIDGE_RECONNECT_ALARM = 'pi-bridge-reconnect';

// MV3 service workers are torn down after ~30s of inactivity. Timers do NOT
// keep the worker alive by themselves, but *received* WebSocket messages reset
// the idle timer (Chrome 116+). The broker replies to every `probe` frame, so
// sending a probe over each live socket on a sub-30s cadence produces a
// received message that keeps the worker — and therefore the bridge socket —
// alive continuously. chrome.alarms cannot fire faster than every 30s (it
// clamps anything smaller), which is too slow to win this race on its own, so
// the alarm is only a cold-start backstop that wakes a fully torn-down worker.
const PI_BRIDGE_KEEPALIVE_INTERVAL_MS = 20_000;

// A connected client must produce a received frame at least once per keepalive
// cycle, because every cycle sends a `probe` and the broker always answers it.
// Two and a half missed cycles means the socket is a zombie: OPEN on our side,
// dead on the wire. Force a reconnect rather than trusting readyState.
const PI_BRIDGE_ZOMBIE_TIMEOUT_MS = PI_BRIDGE_KEEPALIVE_INTERVAL_MS * 2.5;

// If wall-clock jumped far more than one interval, the machine was suspended or
// the worker was frozen. Loopback sockets can survive that as half-open zombies,
// so the pump logs it and re-probes everything (see pi-bridge-keepalive.js for
// why it does not pre-emptively reconnect).
const PI_BRIDGE_WAKE_GAP_MS = PI_BRIDGE_KEEPALIVE_INTERVAL_MS * 3;

// Rebuilding the bridge every 20s would also re-create the backstop alarm on
// every pump and thereby reset its 30s period forever, so the no-client reboot
// gets its own, slower cadence.
const PI_BRIDGE_EMPTY_REBOOT_INTERVAL_MS = 60_000;

let piBridgeKeepaliveTimer = null;
let piBridgeLastEmptyRebootAt = 0;

// All liveness decisions live in a chrome-free module so they are unit-testable.
const piBridgeKeepalivePump = createKeepalivePump({
  intervalMs: PI_BRIDGE_KEEPALIVE_INTERVAL_MS,
  zombieTimeoutMs: PI_BRIDGE_ZOMBIE_TIMEOUT_MS,
  wakeGapMs: PI_BRIDGE_WAKE_GAP_MS,
  logger: console,
});

// Run one keepalive/reconnect cycle. This function owns only the chrome-coupled
// parts — reading the current bridge/clients and rebooting a client-less bridge
// — and delegates every liveness decision to the pure pump above.
// Returns true if at least one connected client was probed.
function pumpBridgeKeepalive() {
  const bridge = piBridgeController.getCurrentBridge();
  if (!bridge || bridge.config?.enabled === false) return false;

  const clients = Array.isArray(bridge.clients) && bridge.clients.length > 0
    ? bridge.clients
    : (bridge.client ? [bridge.client] : []);

  const now = Date.now();
  if (clients.length === 0) {
    if (now - piBridgeLastEmptyRebootAt < PI_BRIDGE_EMPTY_REBOOT_INTERVAL_MS) return false;
    piBridgeLastEmptyRebootAt = now;
    void bootPiBridge();
    return false;
  }

  return piBridgeKeepalivePump.pump({ clients, now }).probedAny;
}

// Self-rescheduling sub-30s keepalive loop. It runs entirely while the worker
// is alive; when the worker is eventually torn down the timer dies with it and
// the alarm (or any other event) restarts the worker, which calls bootPiBridge
// and starts the loop again. The loop stops itself if the bridge is disabled.
function startPiBridgeKeepaliveLoop() {
  if (piBridgeKeepaliveTimer) return;
  // Forget the previous cadence: a stale timestamp from before an idle/disabled
  // stretch would make the first pump see a huge "gap".
  piBridgeKeepalivePump.reset();
  const tick = () => {
    piBridgeKeepaliveTimer = null;
    const bridge = piBridgeController.getCurrentBridge();
    if (bridge && bridge.config?.enabled === false) {
      // Disabled — stop pinging until it is re-enabled (boot restarts us).
      piBridgeKeepalivePump.reset();
      return;
    }
    try {
      pumpBridgeKeepalive();
    } finally {
      piBridgeKeepaliveTimer = setTimeout(tick, PI_BRIDGE_KEEPALIVE_INTERVAL_MS);
      piBridgeKeepaliveTimer.unref?.();
    }
  };
  piBridgeKeepaliveTimer = setTimeout(tick, PI_BRIDGE_KEEPALIVE_INTERVAL_MS);
  piBridgeKeepaliveTimer.unref?.();
}

function stopPiBridgeKeepaliveLoop() {
  if (piBridgeKeepaliveTimer) {
    clearTimeout(piBridgeKeepaliveTimer);
    piBridgeKeepaliveTimer = null;
  }
  piBridgeKeepalivePump.reset();
}

async function ensurePiBridgeReconnectAlarm() {
  try {
    // chrome.alarms.create REPLACES an existing alarm of the same name and
    // restarts its period, so re-creating it on every boot would let a frequent
    // boot cadence starve the cold-start backstop entirely. Only create it when
    // it is actually missing.
    const existing = await chrome.alarms.get(PI_BRIDGE_RECONNECT_ALARM);
    if (existing) return;
    // 0.5 min (30s) is the smallest period MV3 honours; asking for less just
    // gets clamped (and logs a warning). This alarm is only a cold-start
    // backstop — the sub-30s keepalive loop keeps a live worker connected.
    await chrome.alarms.create(PI_BRIDGE_RECONNECT_ALARM, { periodInMinutes: 0.5 });
  } catch (error) {
    console.warn('[sw] failed to schedule pi bridge reconnect alarm', error);
  }
}

async function clearPiBridgeReconnectAlarm() {
  try {
    await chrome.alarms.clear(PI_BRIDGE_RECONNECT_ALARM);
  } catch (error) {
    console.warn('[sw] failed to clear pi bridge reconnect alarm', error);
  }
}

// Serialize the entire refresh/runtime/alarm/keepalive reconciliation, not just
// the controller refresh. Calls made while one pass is running are coalesced
// into one follow-up pass, so a superseded null refresh cannot toggle runtime
// state or create an alarm from an assumed default.
const bootPiBridge = createPiBridgeReconciler({
  refreshBridge: () => piBridgeController.refreshFromStorage(),
  setRuntimeEnabled: (enabled) => piBridgeRuntime.setEnabled(enabled),
  ensureReconnectAlarm: ensurePiBridgeReconnectAlarm,
  clearReconnectAlarm: clearPiBridgeReconnectAlarm,
  startKeepaliveLoop: startPiBridgeKeepaliveLoop,
  stopKeepaliveLoop: stopPiBridgeKeepaliveLoop,
  logger: console,
});

chrome.runtime.onStartup.addListener(() => {
  void bootPiBridge();
});

chrome.runtime.onInstalled.addListener(() => {
  void bootPiBridge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== PI_BRIDGE_RECONNECT_ALARM) return;
  // The alarm may have just woken a cold-started worker. Make sure the in-worker
  // keepalive loop is running again, then pump one cycle immediately so we
  // reconnect without waiting a full keepalive interval.
  const bridge = piBridgeController.getCurrentBridge();
  if (!bridge) {
    // Worker restarted but the async bootPiBridge() kicked off at module load
    // has not finished yet (or failed). Ensure it runs.
    void bootPiBridge();
    return;
  }
  if (bridge.config?.enabled === false) {
    // Reconcile through the same serialized path as storage/startup changes.
    // A direct clear here could race an in-flight enable pass that just found
    // the alarm and leave the newly enabled bridge without its backstop.
    void bootPiBridge();
    return;
  }
  startPiBridgeKeepaliveLoop();
  pumpBridgeKeepalive();
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.piBridgeConfig) {
    void bootPiBridge();
  }
});

void bootPiBridge();

// ─── OAuth callback interception ─────────────────────────────────────────────
// Registered at TOP LEVEL so it survives service worker restarts.
// State is stored in chrome.storage.session so it persists across restarts.

chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  // Only process main frame navigations
  if (details.frameId !== 0) return;

  const pending = await getPendingOAuth();
  if (!pending) return;
  if (details.tabId !== pending.tabId) return;

  const { url } = details;
  const redirectUri = getRedirectUri(pending.provider);
  if (!url.startsWith(redirectUri)) return;

  // We got the callback! Clean up pending state immediately.
  await clearPendingOAuth();

  // Close the auth tab gracefully
  chrome.tabs.remove(details.tabId).catch(() => {});

  // Parse code + state from URL
  const { code, state, error } = parseRedirectUrl(url);

  if (error || !code) {
    await notifyOAuthResult(pending.provider, { success: false, error: error || 'No code in redirect URL' });
    return;
  }

  // Validate state. When a pending state was generated and stored, the
  // returned state MUST match exactly. A callback with no state at all must
  // fail closed — CSRF protection should not be skippable by omitting the
  // parameter.
  if (pending.state && state !== pending.state) {
    await notifyOAuthResult(pending.provider, { success: false, error: 'OAuth state mismatch (CSRF protection)' });
    return;
  }

  try {
    let tokens;
    switch (pending.provider) {
      case 'openai-codex':
        tokens = await exchangeOpenAICode(code, pending.verifier);
        break;
      case 'anthropic':
        tokens = await exchangeAnthropicCode(code, state || pending.verifier, pending.verifier);
        break;
      case 'gemini-cli':
        tokens = await exchangeGeminiCode(code, pending.verifier);
        break;
      default:
        throw new Error(`Unknown OAuth provider: ${pending.provider}`);
    }

    await storeOAuthTokens(pending.provider, tokens);
    await notifyOAuthResult(pending.provider, { success: true, email: tokens.email || tokens.accountId || null });
  } catch (err) {
    await notifyOAuthResult(pending.provider, { success: false, error: err.message });
  }
});

function getRedirectUri(provider) {
  switch (provider) {
    case 'openai-codex': return OPENAI_REDIRECT_URI;
    case 'anthropic':    return ANTHROPIC_REDIRECT_URI;
    case 'gemini-cli':   return GEMINI_REDIRECT_URI;
    default: return '';
  }
}

async function notifyOAuthResult(provider, result) {
  const status = { provider, ...result, timestamp: Date.now() };
  await chrome.storage.local.set({ lastOAuthResult: status });
  chrome.runtime.sendMessage({ type: 'oauth_result', status }).catch(() => {});
}

// ─── Message handler ──────────────────────────────────────────────────────────

function createProvider(config) {
  switch (config.provider) {
    case 'openai-codex':    return new OpenAICodexOAuthProvider({ model: config.model, reasoningLevel: config.reasoningLevel });
    case 'anthropic-oauth': return new AnthropicOAuthProvider({ model: config.model });
    case 'gemini-cli':      return new GeminiOAuthProvider({ model: config.model || 'gemini-2.0-flash' });
    case 'anthropic':       return new AnthropicProvider({ apiKey: config.apiKey, model: config.model });
    case 'ollama':          return new OllamaProvider({ baseUrl: config.baseUrl, model: config.model });
    case 'openrouter':      return new OpenRouterProvider({ apiKey: config.apiKey, model: config.model });
    case 'nvidia':          return new NvidiaProvider({ apiKey: config.apiKey, model: config.model });
    default:                return new OpenAIProvider({ apiKey: config.apiKey, model: config.model });
  }
}

// Serialize investigation updates so 'resolved' cannot overwrite the executed outcome.
let discoveryWrite = Promise.resolve();
function recordDiscoveryReport(entry) {
  discoveryWrite = discoveryWrite.catch(() => {}).then(async () => {
    const stored = await getLocal(['domDiscoveryReports']);
    await chrome.storage.local.set({
      domDiscoveryReports: appendDiscoveryReport(stored.domDiscoveryReports, entry),
    });
  });
  return discoveryWrite;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

  if (message.type === 'test_jev_connection') {
    // Only extension pages may submit credentials to a configurable endpoint.
    if (sender.id !== chrome.runtime.id || (sender.url && !sender.url.startsWith(chrome.runtime.getURL('')))) {
      sendResponse({ ok: false, error: 'Extension settings required' });
      return false;
    }
    if (typeof core.testJevConnection !== 'function') {
      sendResponse({ ok: false, error: 'Jev is unavailable in the installed browser-agent-core.' });
      return false;
    }
    core.testJevConnection(message.config)
      .then(result => sendResponse(result))
      .catch(() => sendResponse({ ok: false, error: 'Connection test failed. Check endpoint, credentials and timeout.' }));
    return true;
  }

  // ── Agent control ────────────────────────────────────────────────────────────
  if (message.type === 'chat_get') {
    getLocal(['chatMessages', 'agentStatus'])
      .then((data) => sendResponse({ messages: data.chatMessages || [], status: data.agentStatus || null }))
      .catch((err) => sendResponse({ messages: [], status: null, error: err.message }));
    return true;
  }

  if (message.type === 'chat_clear') {
    chrome.storage.local.set({ chatMessages: [], agentStatus: { state: 'idle', timestamp: Date.now() } }, () => {
      chrome.runtime.sendMessage({ type: 'chat_messages', messages: [] }).catch(() => {});
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'chat_send') {
    const text = typeof message.message === 'string' ? message.message.trim() : '';
    if (!text) {
      sendResponse({ ok: false, error: 'Message is empty' });
      return true;
    }

    (async () => {
      const messages = await appendChatMessage({ role: 'user', kind: currentTaskRun ? 'steer' : 'message', content: text });

      if (currentTaskRun) {
        if (currentAgent && typeof currentAgent.addSteer === 'function') {
          currentAgent.addSteer(text);
        } else {
          currentTaskRun.pendingSteers = [...(currentTaskRun.pendingSteers || []), text];
        }
        await appendChatMessage({ role: 'system', kind: 'steer-queued', content: 'Steer queued — the agent will see it on the next reasoning step.' });
        sendResponse({ ok: true, queued: true, running: true });
        return;
      }

      const task = buildTaskFromConversation(messages);
      startPopupTask({ task, debugMode: !!message.debugMode })
        .catch((error) => console.warn('[sw] chat task failed', error));
      sendResponse({ ok: true, started: true });
    })().catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message.type === 'start_task') {
    if (currentTaskRun) {
      sendResponse({
        started: false,
        error: `Browser task ${currentTaskRun.taskId || 'current'} is already running`,
        code: 'E_BUSY',
      });
      return true;
    }

    startPopupTask({ task: message.task, debugMode: message.debugMode })
      .catch((error) => {
        console.warn('[sw] start_task failed', error);
      });
    sendResponse({ started: true });
    return true;
  }

  if (message.type === 'stop_task') {
    stopCurrentTask();
    sendResponse({ stopped: true });
    return true;
  }

  // ── OAuth ────────────────────────────────────────────────────────────────────
  if (message.type === 'oauth_start') {
    const provider = message.provider; // 'openai-codex' | 'anthropic' | 'gemini-cli'
    handleOAuthStart(provider)
      .then(() => sendResponse({ started: true }))
      .catch(err => sendResponse({ started: false, error: err.message }));
    return true; // keep channel open for async
  }

  if (message.type === 'oauth_logout') {
    const provider = message.provider;
    clearOAuthTokens(provider)
      .then(() => sendResponse({ ok: true }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === 'oauth_status') {
    // Return login status for all three providers
    Promise.all([
      getOAuthTokens('openai-codex'),
      getOAuthTokens('anthropic'),
      getOAuthTokens('gemini-cli'),
    ]).then(([openai, anthropic, gemini]) => {
      sendResponse({
        'openai-codex': openai ? { loggedIn: true, accountId: openai.accountId || null, email: openai.email || null } : { loggedIn: false },
        'anthropic':    anthropic ? { loggedIn: true } : { loggedIn: false },
        'gemini-cli':   gemini ? { loggedIn: true, email: gemini.email || null, projectId: gemini.projectId || null } : { loggedIn: false },
      });
    });
    return true;
  }

});

async function handleOAuthStart(provider) {
  let authInfo;
  switch (provider) {
    case 'openai-codex': authInfo = await buildOpenAIAuthUrl(); break;
    case 'anthropic':    authInfo = await buildAnthropicAuthUrl(); break;
    case 'gemini-cli':   authInfo = await buildGeminiAuthUrl(); break;
    default: throw new Error(`Unknown OAuth provider: ${provider}`);
  }

  const { url, verifier, state } = authInfo;

  // Store pending OAuth state BEFORE opening the tab
  await setPendingOAuth(provider, { verifier, state });

  // Open the auth tab
  const tab = await chrome.tabs.create({ url });

  // Update pending state with the tab ID
  await setPendingOAuthTabId(tab.id);
}
