const path = require('path');
const fs = require('fs');
const koffi = require('koffi');
const { URL } = require('url');

let rustCoreLoaded = false;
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

  candidates.push(path.resolve(__dirname, './rust_core/target/release', libName));
  return candidates.find((p) => fs.existsSync(p)) || candidates[candidates.length - 1];
}

try {
  const libPath = resolveRustLibraryPath();
  const lib = koffi.load(libPath);
  executeStepRustFfi = lib.func(
    'int64_t execute_native_step_into_buffer(const char* payload_json, _Out_ uint8_t* out_buf, size_t out_cap)'
  );
  startScaleBenchmarkRustFfi = lib.func(
    'int start_scale_benchmark_ffi(const char* options_json, NativeTickFn* on_tick, NativeCompleteFn* on_complete)'
  );
  cancelScaleBenchmarkRustFfi = lib.func('bool cancel_scale_benchmark_ffi()');
  rustCoreLoaded = true;
  console.log('[Putman Desktop] Native Rust Core Engine loaded successfully from:', libPath);
} catch (e) {
  console.warn('[Putman Desktop] Failed to load native Rust core, using Node raw OS sockets:', e.message);
  rustCoreLoaded = false;
}

/**
 * Starts a native multi-threaded scale benchmark using Tokio asynchronous kernel sockets.
 */
function startScaleBenchmark(options, onTick, onComplete) {
  if (!rustCoreLoaded || !startScaleBenchmarkRustFfi) {
    throw new Error('Native Rust Core Engine is not available for scale testing');
  }

  // Cleanup any previous callbacks
  cancelScaleBenchmark();

  activeScaleTickCallback = koffi.register((tickJsonStr) => {
    try {
      const data = JSON.parse(tickJsonStr);
      if (typeof onTick === 'function') {
        onTick(data);
      }
    } catch (err) {
      console.error('[Scale Test] Failed to parse tick JSON:', err);
    }
  }, koffi.pointer(NativeTickFn));

  activeScaleCompleteCallback = koffi.register((reportJsonStr) => {
    try {
      const report = JSON.parse(reportJsonStr);
      if (typeof onComplete === 'function') {
        onComplete(report);
      }
    } catch (err) {
      console.error('[Scale Test] Failed to parse complete report JSON:', err);
    } finally {
      cleanupScaleCallbacks();
    }
  }, koffi.pointer(NativeCompleteFn));

  // AutoCannon 1:1 concurrency alignment: sanitize pipelining factor to 1 by default
  const sanitizedOptions = {
    ...options,
    pipelining: (options.pipelining && options.pipelining !== 8) ? options.pipelining : 1,
  };

  const optionsJson = JSON.stringify(sanitizedOptions);
  const ret = startScaleBenchmarkRustFfi(
    optionsJson,
    activeScaleTickCallback,
    activeScaleCompleteCallback
  );

  if (ret !== 0) {
    cleanupScaleCallbacks();
    throw new Error(`Scale test initialization failed with exit code: ${ret}`);
  }
}

/**
 * Cancels any active scale benchmark.
 */
function cancelScaleBenchmark() {
  if (cancelScaleBenchmarkRustFfi) {
    try {
      cancelScaleBenchmarkRustFfi();
    } catch {}
  }
  cleanupScaleCallbacks();
}

function cleanupScaleCallbacks() {
  if (activeScaleTickCallback) {
    try {
      koffi.unregister(activeScaleTickCallback);
    } catch {}
    activeScaleTickCallback = null;
  }
  if (activeScaleCompleteCallback) {
    try {
      koffi.unregister(activeScaleCompleteCallback);
    } catch {}
    activeScaleCompleteCallback = null;
  }
}

/**
 * Executes a single API step using the high-performance native Rust core engine.
 * Direct kernel sockets, 0 CORS, sub-millisecond response latency.
 */
async function executeNativeStep({ step, variablesContext = {}, cookiesContext = {} }) {
  const start = Date.now();

  // 1. Interpolate variables into URL and Body
  let resolvedUrl = step.url || '';
  let resolvedBody = step.bodyPayload || '';

  for (const [k, v] of Object.entries(variablesContext)) {
    const pattern = new RegExp(`{{\\s*${k}\\s*}}`, 'g');
    resolvedUrl = resolvedUrl.replace(pattern, v);
    if (typeof resolvedBody === 'string') {
      resolvedBody = resolvedBody.replace(pattern, v);
    }
  }

  // Handle Query Parameters
  try {
    const parsedUrl = new URL(resolvedUrl);
    if (step.queryParams && typeof step.queryParams === 'object') {
      for (const [qk, qv] of Object.entries(step.queryParams)) {
        if (qv !== undefined && qv !== null) {
          parsedUrl.searchParams.set(qk, String(qv));
        }
      }
    }
    resolvedUrl = parsedUrl.toString();
  } catch {}

  // 2. Prepare headers (including carried cookies)
  const headers = {
    'User-Agent': 'Putman-Desktop/1.0 (Rust Kernel Sockets)',
    Accept: 'application/json, text/plain, */*',
    ...step.headers,
  };

  const shouldCarryCookies = step.carryCookies !== false && step.useCookies !== false;
  if (shouldCarryCookies && cookiesContext && Object.keys(cookiesContext).length > 0) {
    const cookieStr = Object.entries(cookiesContext)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');

    const existingCookieKey = Object.keys(headers).find((k) => k.toLowerCase() === 'cookie');
    if (existingCookieKey) {
      headers[existingCookieKey] += `; ${cookieStr}`;
    } else {
      headers['Cookie'] = cookieStr;
    }
  }

  // 3. Execute via Rust Tokio Native Engine FFI
  if (rustCoreLoaded && executeStepRustFfi) {
    try {
      const payload = {
        step_id: step.stepId || step.id || 'step-1',
        name: step.name || 'Request',
        url: resolvedUrl,
        method: (step.method || 'GET').toUpperCase(),
        headers,
        cookies: cookiesContext || {},
        carry_cookies: shouldCarryCookies,
        capture_cookies: step.captureCookies !== false,
        body: resolvedBody && step.method !== 'GET' && step.method !== 'HEAD' ? resolvedBody : null,
        timeout_ms: step.timeoutMs || 15000,
      };

      const payloadJson = JSON.stringify(payload);
      const outBuf = Buffer.alloc(1024 * 1024); // 1MB buffer
      const len = executeStepRustFfi(payloadJson, outBuf, outBuf.length);

      if (len > 0) {
        const jsonStr = outBuf.toString('utf-8', 0, Number(len));
        const rustRes = JSON.parse(jsonStr);

        let parsedBody = rustRes.body;
        try {
          parsedBody = JSON.parse(rustRes.body);
        } catch {}

        // Extract captured Set-Cookie directly from Rust Core
        const capturedCookies = {
          ...(rustRes.captured_cookies || {}),
        };

        // Fallback: Also parse any Set-Cookie lines from rustRes.headers
        for (const [hk, hv] of Object.entries(rustRes.headers || {})) {
          if (hk.toLowerCase() === 'set-cookie' && hv) {
            const lines = String(hv).split(/[\r\n]+/);
            for (const line of lines) {
              const pair = line.split(';')[0];
              const eqIdx = pair.indexOf('=');
              if (eqIdx !== -1) {
                const cKey = pair.slice(0, eqIdx).trim();
                const cVal = pair.slice(eqIdx + 1).trim();
                if (cKey) {
                  capturedCookies[cKey] = cVal;
                }
              }
            }
          }
        }

        // Extract variables if rules defined
        const extractedVars = {};
        if (Array.isArray(step.extractVariables)) {
          for (const rule of step.extractVariables) {
            const varName = rule.varName || rule.variableName;
            if (varName && parsedBody && typeof parsedBody === 'object') {
              const pathParts = (rule.jsonPath || varName).replace(/^\$\.?/, '').split('.');
              let val = parsedBody;
              for (const part of pathParts) {
                if (val && typeof val === 'object' && part in val) {
                  val = val[part];
                } else {
                  val = undefined;
                  break;
                }
              }
              if (val !== undefined) {
                extractedVars[varName] = String(val);
              }
            }
          }
        }

        const latency = rustRes.latency_ms !== undefined ? rustRes.latency_ms : (Date.now() - start);
        const snippet = typeof parsedBody === 'string' 
          ? parsedBody.slice(0, 500) 
          : JSON.stringify(parsedBody || '').slice(0, 500);

        return {
          stepIndex: step.stepIndex || 1,
          stepId: step.stepId || step.id,
          stepName: step.name || step.stepName || 'Request',
          method: (step.method || 'GET').toUpperCase(),
          url: resolvedUrl,
          status: rustRes.is_success ? 'success' : 'failed',
          statusCode: rustRes.status_code,
          statusText: rustRes.status_text,
          latencyMs: latency,
          durationMs: latency,
          requestHeaders: headers,
          requestBody: resolvedBody,
          responseHeaders: rustRes.headers || {},
          responseBody: parsedBody,
          responseSnippet: snippet,
          capturedCookies,
          cookies: capturedCookies,
          extractedVars,
          extractedVariables: extractedVars,
          timestamp: new Date().toISOString(),
        };
      }
    } catch (e) {
      console.warn('[Putman Desktop] Rust FFI execution error, falling back:', e);
    }
  }

  // Fallback: Node.js Raw OS Socket Execution
  return await executeNodeFallback({ step, resolvedUrl, resolvedBody, headers, start });
}

function executeNodeFallback({ step, resolvedUrl, resolvedBody, headers, start }) {
  const http = require('http');
  const https = require('https');
  const parsedUrl = new URL(resolvedUrl);
  const isHttps = parsedUrl.protocol === 'https:';
  const client = isHttps ? https : http;
  const method = (step.method || 'GET').toUpperCase();

  const requestOptions = {
    method,
    protocol: parsedUrl.protocol,
    hostname: parsedUrl.hostname,
    port: parsedUrl.port || (isHttps ? 443 : 80),
    path: parsedUrl.pathname + parsedUrl.search,
    headers,
    timeout: step.timeoutMs || 15000,
  };

  return new Promise((resolve) => {
    const req = client.request(requestOptions, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf-8');
        let responseBody = rawText;
        try {
          responseBody = JSON.parse(rawText);
        } catch {}

        const capturedCookies = {};
        const setCookie = res.headers['set-cookie'];
        if (setCookie) {
          const list = Array.isArray(setCookie) ? setCookie : [setCookie];
          for (const header of list) {
            const pair = header.split(';')[0];
            const eqIdx = pair.indexOf('=');
            if (eqIdx !== -1) {
              capturedCookies[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
            }
          }
        }

        const resHeaders = {};
        for (const [hk, hv] of Object.entries(res.headers)) {
          resHeaders[hk] = Array.isArray(hv) ? hv.join(', ') : String(hv);
        }

        const duration = Date.now() - start;
        const snippet = typeof responseBody === 'string'
          ? responseBody.slice(0, 500)
          : JSON.stringify(responseBody || '').slice(0, 500);

        resolve({
          stepIndex: step.stepIndex || 1,
          stepId: step.stepId || step.id,
          stepName: step.name || step.stepName || 'Request',
          method,
          url: parsedUrl.toString(),
          status: res.statusCode >= 200 && res.statusCode < 400 ? 'success' : 'failed',
          statusCode: res.statusCode || 200,
          statusText: res.statusMessage || 'OK',
          latencyMs: duration,
          durationMs: duration,
          requestHeaders: headers,
          requestBody: resolvedBody,
          responseHeaders: resHeaders,
          responseBody,
          responseSnippet: snippet,
          capturedCookies,
          cookies: capturedCookies,
          extractedVars: {},
          extractedVariables: {},
          timestamp: new Date().toISOString(),
        });
      });
    });

    req.on('error', (err) => {
      const duration = Date.now() - start;
      resolve({
        stepIndex: step.stepIndex || 1,
        stepId: step.stepId || step.id,
        stepName: step.name || step.stepName || 'Request',
        method,
        url: resolvedUrl,
        status: 'error',
        statusCode: 0,
        statusText: 'Socket Connection Error',
        errorMessage: err.message,
        latencyMs: duration,
        durationMs: duration,
        requestHeaders: headers,
        requestBody: resolvedBody,
        responseHeaders: {},
        responseBody: { error: err.message },
        responseSnippet: err.message,
        capturedCookies: {},
        extractedVars: {},
        extractedVariables: {},
        timestamp: new Date().toISOString(),
      });
    });

    if (resolvedBody && method !== 'GET' && method !== 'HEAD') {
      req.write(typeof resolvedBody === 'string' ? resolvedBody : JSON.stringify(resolvedBody));
    }
    req.end();
  });
}

module.exports = {
  executeNativeStep,
  startScaleBenchmark,
  cancelScaleBenchmark,
};
