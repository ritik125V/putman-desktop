pub mod api_runner;
pub mod scale_runner;

use api_runner::{execute_native_http_step, NativeStepPayload};
use scale_runner::{
    cancel_active_benchmark, run_scale_benchmark, ScaleTestOptions, ScaleTickMetric,
};
use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;
use tokio::runtime::Runtime;
use once_cell::sync::Lazy;

// Dedicated multi-threaded Tokio runtime for all native desktop requests
static TOKIO_RT: Lazy<Runtime> = Lazy::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed to initialize Tokio runtime for Putman Core")
});

pub type NativeTickFn = extern "C" fn(*const c_char);
pub type NativeCompleteFn = extern "C" fn(*const c_char);

/// Executes a single native HTTP step with zero CORS restrictions.
/// Takes a JSON string representing `NativeStepPayload` and returns a newly-allocated JSON string
/// containing `NativeStepResult`. Caller must free the returned string using `free_string_ffi`.
#[no_mangle]
pub extern "C" fn execute_native_step_ffi(payload_json: *const c_char) -> *mut c_char {
    // Never let a Rust panic unwind into (and crash) the Electron host process.
    match catch_unwind(AssertUnwindSafe(|| execute_native_step_ffi_inner(payload_json))) {
        Ok(ptr) => ptr,
        Err(_) => CString::new(
            r#"{"status_code":0,"status_text":"Native Core Panic","headers":{},"captured_cookies":{},"body":"","latency_ms":0,"is_success":false,"error_message":"Putman native core recovered from an internal error"}"#,
        )
        .map(|c| c.into_raw())
        .unwrap_or(std::ptr::null_mut()),
    }
}

fn execute_native_step_ffi_inner(payload_json: *const c_char) -> *mut c_char {
    if payload_json.is_null() {
        return CString::new(r#"{"is_success":false,"error_message":"Null payload received"}"#)
            .unwrap()
            .into_raw();
    }

    let c_str = unsafe { CStr::from_ptr(payload_json) };
    let json_str = match c_str.to_str() {
        Ok(s) => s,
        Err(e) => {
            return CString::new(format!(r#"{{"is_success":false,"error_message":"Invalid UTF-8: {e}"}}"#))
                .unwrap()
                .into_raw();
        }
    };

    let payload: NativeStepPayload = match serde_json::from_str(json_str) {
        Ok(p) => p,
        Err(e) => {
            return CString::new(format!(r#"{{"is_success":false,"error_message":"JSON parse error: {e}"}}"#))
                .unwrap()
                .into_raw();
        }
    };

    let result = TOKIO_RT.block_on(async {
        execute_native_http_step(payload).await
    });

    let resp_json = match result {
        Ok(res) => serde_json::to_string(&res).unwrap_or_else(|e| {
            format!(r#"{{"is_success":false,"error_message":"JSON serialize error: {e}"}}"#)
        }),
        Err(e) => serde_json::json!({ "is_success": false, "error_message": e }).to_string(),
    };

    CString::new(resp_json)
        .unwrap_or_else(|_| CString::new(r#"{"is_success":false,"error_message":"Response contained NUL bytes"}"#).unwrap())
        .into_raw()
}

/// Executes a native HTTP step directly into a caller-provided byte buffer.
/// Eliminates C heap allocation, avoids memory leaks, and provides zero-copy V8 integration.
#[no_mangle]
pub extern "C" fn execute_native_step_into_buffer(
    payload_json: *const c_char,
    out_buf: *mut u8,
    out_cap: usize,
) -> i64 {
    catch_unwind(AssertUnwindSafe(|| execute_native_step_into_buffer_inner(payload_json, out_buf, out_cap)))
        .unwrap_or(-3)
}

fn execute_native_step_into_buffer_inner(
    payload_json: *const c_char,
    out_buf: *mut u8,
    out_cap: usize,
) -> i64 {
    if payload_json.is_null() || out_buf.is_null() || out_cap == 0 {
        return -1;
    }

    let c_str = unsafe { CStr::from_ptr(payload_json) };
    let json_str = match c_str.to_str() {
        Ok(s) => s,
        Err(_) => return -2,
    };

    let payload: NativeStepPayload = match serde_json::from_str(json_str) {
        Ok(p) => p,
        Err(e) => {
            let err_json = format!(r#"{{"is_success":false,"error_message":"JSON parse error: {e}"}}"#);
            let bytes = err_json.as_bytes();
            let len = bytes.len().min(out_cap);
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_buf, len);
            }
            return len as i64;
        }
    };

    let result = TOKIO_RT.block_on(async {
        execute_native_http_step(payload).await
    });

    let resp_json = match result {
        Ok(res) => serde_json::to_string(&res).unwrap_or_else(|e| {
            format!(r#"{{"is_success":false,"error_message":"JSON serialize error: {e}"}}"#)
        }),
        Err(e) => serde_json::json!({ "is_success": false, "error_message": e }).to_string(),
    };

    let bytes = resp_json.as_bytes();
    let len = bytes.len();
    if len > out_cap {
        return -(len as i64); // negative indicates buffer too small, returns needed capacity
    }

    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_buf, len);
    }
    len as i64
}

/// Starts an asynchronous scale benchmark test.
/// Triggers `on_tick` every 500ms with JSON string of `ScaleTickMetric`,
/// and `on_complete` once finished with `ScaleFinalReport`.
#[no_mangle]
pub extern "C" fn start_scale_benchmark_ffi(
    options_json: *const c_char,
    on_tick: Option<NativeTickFn>,
    on_complete: Option<NativeCompleteFn>,
) -> i32 {
    catch_unwind(AssertUnwindSafe(|| start_scale_benchmark_inner(options_json, on_tick, on_complete))).unwrap_or(-4)
}

fn start_scale_benchmark_inner(
    options_json: *const c_char,
    on_tick: Option<NativeTickFn>,
    on_complete: Option<NativeCompleteFn>,
) -> i32 {
    if options_json.is_null() {
        return -1;
    }

    let c_str = unsafe { CStr::from_ptr(options_json) };
    let json_str = match c_str.to_str() {
        Ok(s) => s,
        Err(_) => return -2,
    };

    let options: ScaleTestOptions = match serde_json::from_str(json_str) {
        Ok(opt) => opt,
        Err(_) => return -3,
    };

    TOKIO_RT.spawn(async move {
        let tick_cb = on_tick.map(|cb| {
            let func: Arc<dyn Fn(ScaleTickMetric) + Send + Sync + 'static> = Arc::new(move |tick| {
                if let Ok(json) = serde_json::to_string(&tick) {
                    if let Ok(c_string) = CString::new(json) {
                        cb(c_string.into_raw());
                    }
                }
            });
            func
        });

        // Run in a child task so a panic is contained and the UI still receives a completion event
        let report_res = match tokio::spawn(run_scale_benchmark(options, tick_cb)).await {
            Ok(res) => res,
            Err(_) => Err("Native scale engine recovered from an internal error".to_string()),
        };

        if let Some(complete_cb) = on_complete {
            let report_json = match report_res {
                Ok(rep) => serde_json::to_string(&rep).unwrap_or_default(),
                Err(e) => serde_json::json!({ "error": e.to_string() }).to_string(),
            };
            if let Ok(c_string) = CString::new(report_json) {
                complete_cb(c_string.into_raw());
            }
        }
    });

    0
}

/// Cancels the active scale benchmark test.
#[no_mangle]
pub extern "C" fn cancel_scale_benchmark_ffi() -> bool {
    catch_unwind(cancel_active_benchmark).unwrap_or(false)
}

/// Frees memory allocated by Rust for strings passed over FFI.
#[no_mangle]
pub extern "C" fn free_string_ffi(s: *mut c_char) {
    if !s.is_null() {
        unsafe {
            let _ = CString::from_raw(s);
        }
    }
}
