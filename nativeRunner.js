/**
 * Putman Desktop — Native Execution Bridge
 *
 * Executes workflow steps through the compiled Rust Tokio core (koffi FFI).
 * - Calls run on koffi worker threads (`.async`) so the Electron main process never blocks.
 * - Results come back as Rust heap strings that are freed automatically (no size limit, no leaks).
 * - Variable interpolation, JSONPath extraction and status assertions mirror the website engine
 *   (WakeUpRunner/src/core/engine/runnerEngine.ts) so workflows behave identically on both.
 * - The Node.js socket fallback is used ONLY when the Rust core cannot be loaded, so a request is
 *   never sent twice.
 */
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const koffi = require('koffi');

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_FALLBACK_BODY_BYTES = 25 * 1024 * 1024;

let rustCoreLoaded = false;
let rustLoadError = null;
let executeStepRustFfi = null;
let startScaleBenchmarkRustFfi = null;
let cancelScaleBenchmarkRustFfi = null;
let activeScaleTickCallback = null;
let activeScaleCompleteCallback = null;

const NativeTickFn = koffi.proto('void NativeTickFn(const char* tickJson)');
const NativeCompleteFn = koffi.proto('void NativeCompleteFn(const char* reportJson)');

function resolveRustLibraryPath() {
  const libName =
    process.platform === 'win32'
      ? 'putman_core.dll'
      : process.platform === 'darwin'
        ? 'libputman_core.dylib'
        : 'libputman_core.so';

  const candidates = [];
  try {
    const { app } = require('electron');
    if (app && app.isPackaged && process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'rust_core', libName));
    }
  } catch {}

  candidates.push(path.resolve(__dirname, 'rust_core', 'target', 'release', libName));
  return candidates.find((p) => fs.existsSync(p)) || candidates[candidates.length - 1];
}

try {
  const libPath = resolveRustLibraryPath();
  const lib = koffi.load(libPath);
  const freeStringFfi = lib.func('void free_string_ffi(void *s)');
  // Rust-allocated string, decoded to a JS string and then released via free_string_ffi
  koffi.disposable('RustHeapStr', 'str', freeStringFfi);
  executeStepRustFfi = lib.func('RustHeapStr execute_native_step_ffi(const char *payload_json)');
  startScaleBenchmarkRustFfi = lib.func(
    'int start_scale_benchmark_ffi(const char* options_json, NativeTickFn* on_tick, NativeCompleteFn* on_complete)'
  );
  cancelScaleBenchmarkRustFfi = lib.func('bool cancel_scale_benchmark_ffi()');
  rustCoreLoaded = true;
  console.log('[Putman Desktop] Native Rust core loaded from:', libPath);
} catch (e) {
  rustLoadError = e;
  rustCoreLoaded = false;
  console.warn('[Putman Desktop] Native Rust core unavailable, using Node.js socket fallback:', e.message);
}

// ---------------------------------------------------------------------------
// Shared helpers (kept in sync with the website runner engine)
// ---------------------------------------------------------------------------

/** Replaces {{varName}} placeholders (same grammar as runnerEngine.interpolateVariables). */
function interpolate(template, variables = {}) {
  if (typeof template !== 'string' || !template) return template;
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, name) =>
    variables[name] !== undefined && variables[name] !== null ? String(variables[name]) : match
  );
}

/** Dot-path / JSONPath lookup: data.token, $.user.id, items.0.id and items[0].id. */
function getValueByPath(obj, rawPath) {
  if (!obj || !rawPath) return undefined;
  const cleanPath = String(rawPath)
    .replace(/^(\$\.|data\.)/, '')
    .replace(/\[(\d+)\]/g, '.$1')
    .replace(/^\./, '');
  let current = obj;
  for (const key of cleanPath.split('.')) {
    if (current === undefined || current === null) return undefined;
    current = current[key];
  }
  return current;
}

/** Expected-status assertion (same rule as the website engine). */
function evaluateStatus(step, statusCode) {
  const expected = step.expectedStatusCode || 200;
  const isSuccess =
    statusCode === expected ||
    (expected === 200 && statusCode === 201) ||
    (expected === 201 && statusCode === 200) ||
    (statusCode >= 200 &&
      statusCode < 300 &&
      (!step.expectedStatusCode || step.expectedStatusCode === 200 || step.expectedStatusCode === 201));
  return isSuccess
    ? { status: 'success', errorMessage: undefined }
    : { status: 'failed', errorMessage: `Status code mismatch: Expected ${expected}, received ${statusCode}` };
}

function extractVariables(step, parsedBody) {
  const extracted = {};
  if (!Array.isArray(step.extractVariables) || !parsedBody || typeof parsedBody !== 'object') return extracted;
  for (const rule of step.extractVariables) {
    const varName = rule && (rule.varName || rule.variableName);
    if (!varName) continue;
    const val = getValueByPath(parsedBody, rule.jsonPath || varName);
    if (val !== undefined && val !== null) {
      extracted[varName] = typeof val === 'object' ? JSON.stringify(val) : String(val);
    }
  }
  return extracted;
}

function parseCookieLines(lines) {
  const cookies = {};
  for (const line of lines) {
    const pair = String(line).split(';')[0];
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) {
      const key = pair.slice(0, eqIdx).trim();
      if (key) cookies[key] = pair.slice(eqIdx + 1).trim();
    }
  }
  return cookies;
}

function tryParseJson(text) {
  if (typeof text !== 'string' || !text) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function snippetOf(body) {
  return (typeof body === 'string' ? body : JSON.stringify(body ?? '')).slice(0, 500);
}

/** Resolves URL, query params, headers (incl. carried cookies) and body for a step. */
function prepareRequest(step, variablesContext, cookiesContext) {
  const method = (step.method || 'GET').toUpperCase();
  let resolvedUrl = interpolate(step.url || '', variablesContext);

  if (step.queryParams && typeof step.queryParams === 'object') {
    try {
      const parsedUrl = new URL(resolvedUrl);
      for (const [qk, qv] of Object.entries(step.queryParams)) {
        if (qk && qv !== undefined && qv !== null) {
          parsedUrl.searchParams.set(interpolate(qk, variablesContext), interpolate(String(qv), variablesContext));
        }
      }
      resolvedUrl = parsedUrl.toString();
    } catch {}
  }

  const headers = {
    'User-Agent': 'Putman-Desktop (Rust Native Core)',
    Accept: 'application/json, text/plain, */*',
  };
  for (const [hk, hv] of Object.entries(step.headers || {})) {
    if (!hk || !String(hk).trim()) continue;
    headers[interpolate(hk, variablesContext)] = interpolate(String(hv ?? ''), variablesContext);
  }

  const carryCookies = step.carryCookies !== false && step.useCookies !== false;
  if (carryCookies && cookiesContext && Object.keys(cookiesContext).length > 0) {
    const cookieStr = Object.entries(cookiesContext)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie');
    if (existingKey) headers[existingKey] = `${headers[existingKey]}; ${cookieStr}`;
    else headers.Cookie = cookieStr;
  }

  let resolvedBody = step.bodyPayload ?? '';
  if (typeof resolvedBody !== 'string') resolvedBody = JSON.stringify(resolvedBody);
  resolvedBody = interpolate(resolvedBody, variablesContext);
  const sendsBody = Boolean(resolvedBody) && method !== 'GET' && method !== 'HEAD';

  return { method, resolvedUrl, headers, resolvedBody, sendsBody, carryCookies };
}

function buildTelemetry(step, ctx, fields) {
  return {
    stepIndex: step.stepIndex || 1,
    stepId: step.stepId || step.id,
    stepName: step.name || step.stepName || 'Request',
    method: ctx.method,
    url: ctx.resolvedUrl,
    requestHeaders: ctx.headers,
    requestBody: ctx.resolvedBody,
    timestamp: new Date().toISOString(),
    ...fields,
  };
}

function errorTelemetry(step, ctx, message, latencyMs, statusText = 'Native Engine Error') {
  return buildTelemetry(step, ctx, {
    status: 'error',
    statusCode: 0,
    statusText,
    errorMessage: message,
    latencyMs,
    durationMs: latencyMs,
    responseHeaders: {},
    responseBody: { error: message },
    responseSnippet: message,
    capturedCookies: {},
    cookies: {},
    extractedVars: {},
    extractedVariables: {},
  });
}

function completeTelemetry(step, ctx, { statusCode, statusText, responseHeaders, rawBody, capturedCookies, latencyMs }) {
  const responseBody = tryParseJson(rawBody);
  const { status, errorMessage } = evaluateStatus(step, statusCode);
  const extracted = extractVariables(step, responseBody);
  const cookies = step.captureCookies !== false ? capturedCookies : {};
  return buildTelemetry(step, ctx, {
    status,
    statusCode,
    statusText,
    errorMessage,
    latencyMs,
    durationMs: latencyMs,
    responseHeaders,
    responseBody,
    responseSnippet: snippetOf(responseBody),
    capturedCookies: cookies,
    cookies,
    extractedVars: extracted,
    extractedVariables: extracted,
  });
}

// ---------------------------------------------------------------------------
// Single step execution
// ---------------------------------------------------------------------------

function callRustAsync(payloadJson) {
  return new Promise((resolve, reject) => {
    executeStepRustFfi.async(payloadJson, (err, res) => (err ? reject(err) : resolve(res)));
  });
}

async function executeNativeStep({ step = {}, variablesContext = {}, cookiesContext = {} } = {}) {
  const start = Date.now();
  let ctx;
  try {
    ctx = prepareRequest(step, variablesContext || {}, cookiesContext || {});
  } catch (e) {
    return errorTelemetry(step, { method: 'GET', resolvedUrl: step.url, headers: {}, resolvedBody: '' }, e.message, 0);
  }

  if (!ctx.resolvedUrl) {
    return errorTelemetry(step, ctx, 'Request URL is empty', 0, 'Invalid Request');
  }

  if (!rustCoreLoaded) {
    return executeNodeFallback(step, ctx, start);
  }

  try {
    const payloadJson = JSON.stringify({
      step_id: step.stepId || step.id || 'step-1',
      name: step.name || 'Request',
      url: ctx.resolvedUrl,
      method: ctx.method,
      headers: ctx.headers,
      cookies: {}, // cookies are already merged into the Cookie header above
      carry_cookies: false,
      capture_cookies: step.captureCookies !== false,
      body: ctx.sendsBody ? ctx.resolvedBody : null,
      timeout_ms: step.timeoutMs || DEFAULT_TIMEOUT_MS,
    });

    const rustRes = JSON.parse(await callRustAsync(payloadJson));
    const latencyMs = typeof rustRes.latency_ms === 'number' ? rustRes.latency_ms : Date.now() - start;

    if (!rustRes.status_code) {
      return errorTelemetry(step, ctx, rustRes.error_message || 'Request failed', latencyMs, rustRes.status_text || 'Network Error');
    }

    const responseHeaders = { ...(rustRes.headers || {}) };
    const capturedCookies = {
      ...parseCookieLines(String(responseHeaders['set-cookie'] || '').split(/[\r\n]+/).filter(Boolean)),
      ...(rustRes.captured_cookies || {}),
    };

    return completeTelemetry(step, ctx, {
      statusCode: rustRes.status_code,
      statusText: rustRes.status_text || '',
      responseHeaders,
      rawBody: rustRes.body,
      capturedCookies,
      latencyMs,
    });
  } catch (e) {
    // Do NOT retry through another engine: the request may already have reached the server.
    return errorTelemetry(step, ctx, `Native core error: ${e.message}`, Date.now() - start);
  }
}

/** Node.js socket fallback — only used when the Rust core failed to load. */
function executeNodeFallback(step, ctx, start) {
  return new Promise((resolve) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(ctx.resolvedUrl);
    } catch {
      resolve(errorTelemetry(step, ctx, `Invalid URL: ${ctx.resolvedUrl}`, 0, 'Invalid Request'));
      return;
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const client = isHttps ? https : http;
    const timeoutMs = step.timeoutMs || DEFAULT_TIMEOUT_MS;
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    const req = client.request(
      {
        method: ctx.method,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        headers: ctx.headers,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size <= MAX_FALLBACK_BODY_BYTES) chunks.push(chunk);
        });
        res.on('end', () => {
          const responseHeaders = {};
          for (const [hk, hv] of Object.entries(res.headers)) {
            responseHeaders[hk] = Array.isArray(hv) ? hv.join(hk === 'set-cookie' ? '\n' : ', ') : String(hv);
          }
          const setCookie = res.headers['set-cookie'];
          finish(
            completeTelemetry(step, ctx, {
              statusCode: res.statusCode || 0,
              statusText: res.statusMessage || '',
              responseHeaders,
              rawBody: Buffer.concat(chunks).toString('utf-8'),
              capturedCookies: parseCookieLines(Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []),
              latencyMs: Date.now() - start,
            })
          );
        });
        res.on('error', (err) => finish(errorTelemetry(step, ctx, err.message, Date.now() - start, 'Socket Error')));
      }
    );

    // Overall deadline (http.request's `timeout` option only covers socket idleness)
    const deadline = setTimeout(() => req.destroy(new Error(`Request timed out after ${timeoutMs} ms`)), timeoutMs);
    req.on('close', () => clearTimeout(deadline));
    req.on('error', (err) => finish(errorTelemetry(step, ctx, err.message, Date.now() - start, 'Socket Connection Error')));

    if (ctx.sendsBody) req.write(ctx.resolvedBody);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Scale benchmark
// ---------------------------------------------------------------------------

function startScaleBenchmark(options, onTick, onComplete) {
  if (!rustCoreLoaded || !startScaleBenchmarkRustFfi) {
    throw new Error(
      `Native Rust core is not available for scale testing${rustLoadError ? `: ${rustLoadError.message}` : ''}`
    );
  }

  cancelScaleBenchmark();

  // Each run owns its callback pair; completion releases only its own pair.
  let tickCb = null;
  let completeCb = null;

  tickCb = koffi.register((tickJsonStr) => {
    try {
      if (typeof onTick === 'function') onTick(JSON.parse(tickJsonStr));
    } catch (err) {
      console.error('[Scale Test] Failed to parse tick JSON:', err);
    }
  }, koffi.pointer(NativeTickFn));

  completeCb = koffi.register((reportJsonStr) => {
    try {
      if (typeof onComplete === 'function') onComplete(JSON.parse(reportJsonStr));
    } catch (err) {
      console.error('[Scale Test] Failed to parse completion report:', err);
      if (typeof onComplete === 'function') onComplete({ error: 'Invalid report from native scale engine' });
    } finally {
      // Defer unregistering until the native thread has returned from this callback
      setImmediate(() => releaseScaleCallbacks(tickCb, completeCb));
    }
  }, koffi.pointer(NativeCompleteFn));

  activeScaleTickCallback = tickCb;
  activeScaleCompleteCallback = completeCb;

  const sanitizedOptions = {
    ...options,
    pipelining: options && options.pipelining && options.pipelining !== 8 ? options.pipelining : 1,
  };

  const ret = startScaleBenchmarkRustFfi(
    JSON.stringify(sanitizedOptions),
    activeScaleTickCallback,
    activeScaleCompleteCallback
  );

  if (ret !== 0) {
    releaseScaleCallbacks(tickCb, completeCb);
    throw new Error(`Scale test initialization failed with exit code: ${ret}`);
  }
}

/**
 * Signals the running benchmark to stop. Callbacks stay registered until the native engine
 * reports completion, so Rust never calls into an unregistered (freed) JS callback.
 */
function cancelScaleBenchmark() {
  if (cancelScaleBenchmarkRustFfi) {
    try {
      cancelScaleBenchmarkRustFfi();
    } catch {}
  }
}

function releaseScaleCallbacks(tickCb, completeCb) {
  for (const cb of [tickCb, completeCb]) {
    if (cb) {
      try {
        koffi.unregister(cb);
      } catch {}
    }
  }
  if (activeScaleTickCallback === tickCb) activeScaleTickCallback = null;
  if (activeScaleCompleteCallback === completeCb) activeScaleCompleteCallback = null;
}

function getEngineStatus() {
  return { rustCoreLoaded, error: rustLoadError ? rustLoadError.message : null };
}

module.exports = {
  executeNativeStep,
  startScaleBenchmark,
  cancelScaleBenchmark,
  getEngineStatus,
  // exported for tests
  _internal: { interpolate, getValueByPath, evaluateStatus, prepareRequest },
};
