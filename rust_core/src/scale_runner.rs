use hdrhistogram::Histogram;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::sleep;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScaleTestStepConfig {
    pub url: String,
    pub method: String,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScaleTestOptions {
    pub step: ScaleTestStepConfig,
    pub concurrency: usize,
    pub duration_seconds: u64,
    pub pipelining: Option<usize>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScaleTickMetric {
    pub elapsed_seconds: f64,
    pub current_rps: f64,
    pub total_requests: u64,
    pub success_requests: u64,
    pub error_requests: u64,
    pub bytes_transferred: u64,
    pub avg_latency_ms: f64,
    pub p50_latency_ms: f64,
    pub p95_latency_ms: f64,
    pub p99_latency_ms: f64,
    pub min_latency_ms: f64,
    pub max_latency_ms: f64,
    pub status_counts: HashMap<u16, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScaleFinalReport {
    pub test_id: String,
    pub target_url: String,
    pub duration_seconds: f64,
    pub total_requests: u64,
    pub successful_requests: u64,
    pub failed_requests: u64,
    pub overall_rps: f64,
    pub total_bytes: u64,
    pub p50_latency_ms: f64,
    pub p90_latency_ms: f64,
    pub p95_latency_ms: f64,
    pub p99_latency_ms: f64,
    pub min_latency_ms: f64,
    pub max_latency_ms: f64,
    pub avg_latency_ms: f64,
    pub status_code_distribution: HashMap<u16, u64>,
}

// Global atomic cancellation flag for active scale benchmark
static IS_SCALE_TEST_RUNNING: AtomicBool = AtomicBool::new(false);

pub fn cancel_active_benchmark() -> bool {
    if IS_SCALE_TEST_RUNNING.load(Ordering::SeqCst) {
        IS_SCALE_TEST_RUNNING.store(false, Ordering::SeqCst);
        true
    } else {
        false
    }
}

pub type TickCallback = Arc<dyn Fn(ScaleTickMetric) + Send + Sync + 'static>;

#[inline]
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

pub async fn run_scale_benchmark(
    options: ScaleTestOptions,
    on_tick: Option<TickCallback>,
) -> Result<ScaleFinalReport, String> {
    if IS_SCALE_TEST_RUNNING.swap(true, Ordering::SeqCst) {
        return Err("A scale benchmark is already currently running.".to_string());
    }

    let url_str = options.step.url.trim().to_string();
    if url_str.is_empty() {
        IS_SCALE_TEST_RUNNING.store(false, Ordering::SeqCst);
        return Err("Target step URL cannot be empty".to_string());
    }

    let parsed_url = match url::Url::parse(&url_str) {
        Ok(u) => u,
        Err(_) => url::Url::parse(&format!("http://{}", url_str))
            .map_err(|e| format!("Invalid URL '{url_str}': {e}"))?,
    };

    let scheme = parsed_url.scheme().to_lowercase();
    let host_str = parsed_url.host_str().unwrap_or("127.0.0.1").to_string();
    let port = parsed_url
        .port_or_known_default()
        .unwrap_or(if scheme == "https" { 443 } else { 80 });

    let path_and_query = match parsed_url.query() {
        Some(q) => format!("{}?{}", parsed_url.path(), q),
        None => {
            let p = parsed_url.path();
            if p.is_empty() {
                "/".to_string()
            } else {
                p.to_string()
            }
        }
    };

    let concurrency = if options.concurrency == 0 {
        20
    } else {
        options.concurrency
    };
    let duration_secs = if options.duration_seconds == 0 {
        10
    } else {
        options.duration_seconds
    };
    let timeout_ms = options.timeout_ms.unwrap_or(10_000);

    // Shared lock-free atomic metrics counters (O(1) without mutex contention)
    let total_requests = Arc::new(AtomicU64::new(0));
    let success_requests = Arc::new(AtomicU64::new(0));
    let error_requests = Arc::new(AtomicU64::new(0));
    let bytes_transferred = Arc::new(AtomicU64::new(0));

    // Lock-free status code buckets
    let status_2xx = Arc::new(AtomicU64::new(0));
    let status_3xx = Arc::new(AtomicU64::new(0));
    let status_4xx = Arc::new(AtomicU64::new(0));
    let status_5xx = Arc::new(AtomicU64::new(0));
    let status_err = Arc::new(AtomicU64::new(0));

    let histogram: Arc<Mutex<Histogram<u64>>> =
        Arc::new(Mutex::new(Histogram::<u64>::new_with_bounds(1, 60_000_000, 3).unwrap()));

    let start_instant = Instant::now();
    let duration_limit = Duration::from_secs(duration_secs);

    // Pre-format HTTP/1.1 static request byte buffer (Zero heap allocation in hot loop)
    let method_str = options.step.method.to_uppercase();
    let method_str = if method_str.is_empty() {
        "GET".to_string()
    } else {
        method_str
    };

    let mut req_bytes = Vec::with_capacity(1024);
    req_bytes.extend_from_slice(format!("{} {} HTTP/1.1\r\n", method_str, path_and_query).as_bytes());

    if port == 80 || port == 443 {
        req_bytes.extend_from_slice(format!("Host: {}\r\n", host_str).as_bytes());
    } else {
        req_bytes.extend_from_slice(format!("Host: {}:{}\r\n", host_str, port).as_bytes());
    }

    let mut has_ua = false;
    let mut has_accept = false;
    let mut has_conn = false;
    let mut has_cl = false;

    if let Some(ref headers) = options.step.headers {
        for (k, v) in headers {
            let kl = k.to_lowercase();
            if kl == "host" {
                continue;
            }
            if kl == "user-agent" {
                has_ua = true;
            }
            if kl == "accept" {
                has_accept = true;
            }
            if kl == "connection" {
                has_conn = true;
            }
            if kl == "content-length" {
                has_cl = true;
            }
            req_bytes.extend_from_slice(format!("{}: {}\r\n", k, v).as_bytes());
        }
    }

    if !has_ua {
        req_bytes.extend_from_slice(b"User-Agent: Putman-Scale-Runner/1.0\r\n");
    }
    if !has_accept {
        req_bytes.extend_from_slice(b"Accept: */*\r\n");
    }
    if !has_conn {
        req_bytes.extend_from_slice(b"Connection: keep-alive\r\n");
    }

    if let Some(ref b) = options.step.body {
        if method_str != "GET" && method_str != "HEAD" {
            if !has_cl {
                req_bytes.extend_from_slice(format!("Content-Length: {}\r\n", b.len()).as_bytes());
            }
            req_bytes.extend_from_slice(b"\r\n");
            req_bytes.extend_from_slice(b.as_bytes());
        } else {
            req_bytes.extend_from_slice(b"\r\n");
        }
    } else {
        req_bytes.extend_from_slice(b"\r\n");
    }
    let req_bytes = Arc::new(req_bytes);

    let mut worker_handles = Vec::with_capacity(concurrency);

    if scheme == "http" {
        // Industry-Grade Raw TCP Socket Engine (AutoCannon-matching zero-copy architecture)
        let addrs = match tokio::net::lookup_host(format!("{}:{}", host_str, port)).await {
            Ok(iter) => iter.collect::<Vec<SocketAddr>>(),
            Err(e) => {
                IS_SCALE_TEST_RUNNING.store(false, Ordering::SeqCst);
                return Err(format!("DNS resolution failed for {host_str}:{port}: {e}"));
            }
        };

        if addrs.is_empty() {
            IS_SCALE_TEST_RUNNING.store(false, Ordering::SeqCst);
            return Err(format!("No IP addresses resolved for {host_str}:{port}"));
        }

        // Prefer IPv4 loopback (127.0.0.1) for maximum local socket throughput
        let target_addr = *addrs.iter().find(|a| a.is_ipv4()).unwrap_or(&addrs[0]);

        for _ in 0..concurrency {
            let req_b = Arc::clone(&req_bytes);
            let total_c = Arc::clone(&total_requests);
            let success_c = Arc::clone(&success_requests);
            let error_c = Arc::clone(&error_requests);
            let bytes_c = Arc::clone(&bytes_transferred);
            let s2xx_c = Arc::clone(&status_2xx);
            let s3xx_c = Arc::clone(&status_3xx);
            let s4xx_c = Arc::clone(&status_4xx);
            let s5xx_c = Arc::clone(&status_5xx);
            let serr_c = Arc::clone(&status_err);
            let hist_c = Arc::clone(&histogram);
            let method_s = method_str.clone();

            let handle = tokio::spawn(async move {
                let mut stream: Option<TcpStream> = None;
                let mut buf = vec![0u8; 32768];
                let mut buf_len = 0;
                let mut local_latencies = Vec::with_capacity(16);

                while IS_SCALE_TEST_RUNNING.load(Ordering::Relaxed)
                    && start_instant.elapsed() < duration_limit
                {
                    // Ensure active TCP connection
                    if stream.is_none() {
                        match tokio::time::timeout(
                            Duration::from_millis(timeout_ms),
                            TcpStream::connect(target_addr),
                        )
                        .await
                        {
                            Ok(Ok(s)) => {
                                let _ = s.set_nodelay(true);
                                stream = Some(s);
                                buf_len = 0;
                            }
                            _ => {
                                error_c.fetch_add(1, Ordering::Relaxed);
                                serr_c.fetch_add(1, Ordering::Relaxed);
                                total_c.fetch_add(1, Ordering::Relaxed);
                                tokio::time::sleep(Duration::from_millis(10)).await;
                                continue;
                            }
                        }
                    }

                    let tcp = stream.as_mut().unwrap();
                    let req_start = Instant::now();

                    // Direct OS socket write of pre-compiled bytes
                    if tcp.write_all(&req_b).await.is_err() {
                        stream = None;
                        error_c.fetch_add(1, Ordering::Relaxed);
                        serr_c.fetch_add(1, Ordering::Relaxed);
                        total_c.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }

                    // Read & Stream Parse HTTP response without buffering body
                    let mut header_len = 0;
                    let mut status_code = 0u16;
                    let mut content_length: Option<usize> = None;
                    let mut is_chunked = false;
                    let mut connection_close = false;
                    let mut req_completed = false;

                    loop {
                        if header_len == 0 && buf_len > 0 {
                            let mut headers_pool = [httparse::EMPTY_HEADER; 64];
                            let mut resp = httparse::Response::new(&mut headers_pool);
                            match resp.parse(&buf[..buf_len]) {
                                Ok(httparse::Status::Complete(hlen)) => {
                                    header_len = hlen;
                                    status_code = resp.code.unwrap_or(0);
                                    for h in resp.headers {
                                        if h.name.eq_ignore_ascii_case("content-length") {
                                            if let Ok(s) = std::str::from_utf8(h.value) {
                                                content_length = s.trim().parse::<usize>().ok();
                                            }
                                        } else if h.name.eq_ignore_ascii_case("transfer-encoding") {
                                            if let Ok(s) = std::str::from_utf8(h.value) {
                                                if s.to_lowercase().contains("chunked") {
                                                    is_chunked = true;
                                                }
                                            }
                                        } else if h.name.eq_ignore_ascii_case("connection") {
                                            if let Ok(s) = std::str::from_utf8(h.value) {
                                                if s.to_lowercase().contains("close") {
                                                    connection_close = true;
                                                }
                                            }
                                        }
                                    }
                                }
                                Ok(httparse::Status::Partial) => {}
                                Err(_) => {
                                    stream = None;
                                    break;
                                }
                            }
                        }

                        if header_len > 0 {
                            if let Some(cl) = content_length {
                                let total_expected = header_len + cl;
                                if buf_len >= total_expected {
                                    req_completed = true;
                                    let remaining = buf_len - total_expected;
                                    if remaining > 0 {
                                        buf.copy_within(total_expected..buf_len, 0);
                                    }
                                    buf_len = remaining;
                                    bytes_c.fetch_add(total_expected as u64, Ordering::Relaxed);
                                    break;
                                }
                            } else if is_chunked {
                                if let Some(pos) = find_subslice(&buf[header_len..buf_len], b"\r\n0\r\n\r\n") {
                                    let total_consumed = header_len + pos + 7;
                                    req_completed = true;
                                    let remaining = buf_len - total_consumed;
                                    if remaining > 0 {
                                        buf.copy_within(total_consumed..buf_len, 0);
                                    }
                                    buf_len = remaining;
                                    bytes_c.fetch_add(total_consumed as u64, Ordering::Relaxed);
                                    break;
                                } else if buf[header_len..buf_len].starts_with(b"0\r\n\r\n") {
                                    let total_consumed = header_len + 5;
                                    req_completed = true;
                                    let remaining = buf_len - total_consumed;
                                    if remaining > 0 {
                                        buf.copy_within(total_consumed..buf_len, 0);
                                    }
                                    buf_len = remaining;
                                    bytes_c.fetch_add(total_consumed as u64, Ordering::Relaxed);
                                    break;
                                }
                            } else if method_s == "HEAD" || status_code == 204 || status_code == 304 {
                                req_completed = true;
                                let remaining = buf_len - header_len;
                                if remaining > 0 {
                                    buf.copy_within(header_len..buf_len, 0);
                                }
                                buf_len = remaining;
                                bytes_c.fetch_add(header_len as u64, Ordering::Relaxed);
                                break;
                            }
                        }

                        // Read next chunk from socket
                        if buf_len >= buf.len() {
                            buf.resize(buf.len() * 2, 0);
                        }
                        match tcp.read(&mut buf[buf_len..]).await {
                            Ok(0) => {
                                if header_len > 0 && content_length.is_none() && !is_chunked {
                                    req_completed = true;
                                    bytes_c.fetch_add(buf_len as u64, Ordering::Relaxed);
                                }
                                stream = None;
                                buf_len = 0;
                                break;
                            }
                            Ok(n) => {
                                buf_len += n;
                            }
                            Err(_) => {
                                stream = None;
                                buf_len = 0;
                                break;
                            }
                        }
                    }

                    if req_completed {
                        let latency_us = req_start.elapsed().as_micros() as u64;
                        total_c.fetch_add(1, Ordering::Relaxed);

                        if status_code >= 200 && status_code < 300 {
                            s2xx_c.fetch_add(1, Ordering::Relaxed);
                            success_c.fetch_add(1, Ordering::Relaxed);
                        } else if status_code >= 300 && status_code < 400 {
                            s3xx_c.fetch_add(1, Ordering::Relaxed);
                            success_c.fetch_add(1, Ordering::Relaxed);
                        } else if status_code >= 400 && status_code < 500 {
                            s4xx_c.fetch_add(1, Ordering::Relaxed);
                            error_c.fetch_add(1, Ordering::Relaxed);
                        } else {
                            s5xx_c.fetch_add(1, Ordering::Relaxed);
                            error_c.fetch_add(1, Ordering::Relaxed);
                        }

                        // Batched lock-free histogram recording (eliminates mutex thrashing)
                        local_latencies.push(latency_us.max(1));
                        if local_latencies.len() >= 16 {
                            if let Ok(mut hist) = hist_c.try_lock() {
                                for &l in &local_latencies {
                                    let _ = hist.record(l);
                                }
                                local_latencies.clear();
                            } else if local_latencies.len() >= 64 {
                                if let Ok(mut hist) = hist_c.lock() {
                                    for &l in &local_latencies {
                                        let _ = hist.record(l);
                                    }
                                    local_latencies.clear();
                                }
                            }
                        }

                        if connection_close {
                            stream = None;
                        }
                    } else {
                        total_c.fetch_add(1, Ordering::Relaxed);
                        error_c.fetch_add(1, Ordering::Relaxed);
                        serr_c.fetch_add(1, Ordering::Relaxed);
                        stream = None;
                    }
                }

                if !local_latencies.is_empty() {
                    if let Ok(mut hist) = hist_c.lock() {
                        for &l in &local_latencies {
                            let _ = hist.record(l);
                        }
                    }
                }
            });
            worker_handles.push(handle);
        }
    } else {
        // HTTPS Fallback: Optimized reqwest client with TCP_NODELAY and zero-allocation body streaming
        let client_builder = reqwest::Client::builder()
            .pool_max_idle_per_host(concurrency * 2)
            .pool_idle_timeout(Duration::from_secs(30))
            .tcp_nodelay(true)
            .timeout(Duration::from_millis(timeout_ms));

        let client = match client_builder.build() {
            Ok(c) => Arc::new(c),
            Err(e) => {
                IS_SCALE_TEST_RUNNING.store(false, Ordering::SeqCst);
                return Err(format!("Failed to build HTTPS client: {e}"));
            }
        };

        let method = match method_str.as_str() {
            "POST" => reqwest::Method::POST,
            "PUT" => reqwest::Method::PUT,
            "DELETE" => reqwest::Method::DELETE,
            "PATCH" => reqwest::Method::PATCH,
            "HEAD" => reqwest::Method::HEAD,
            "OPTIONS" => reqwest::Method::OPTIONS,
            _ => reqwest::Method::GET,
        };

        let headers_map = options.step.headers.clone().unwrap_or_default();
        let body_payload = options.step.body.clone();

        for _ in 0..concurrency {
            let client_c = Arc::clone(&client);
            let url_c = url_str.clone();
            let method_c = method.clone();
            let headers_c = headers_map.clone();
            let body_c = body_payload.clone();

            let total_c = Arc::clone(&total_requests);
            let success_c = Arc::clone(&success_requests);
            let error_c = Arc::clone(&error_requests);
            let bytes_c = Arc::clone(&bytes_transferred);
            let s2xx_c = Arc::clone(&status_2xx);
            let s3xx_c = Arc::clone(&status_3xx);
            let s4xx_c = Arc::clone(&status_4xx);
            let s5xx_c = Arc::clone(&status_5xx);
            let serr_c = Arc::clone(&status_err);
            let hist_c = Arc::clone(&histogram);

            let handle = tokio::spawn(async move {
                let mut local_latencies = Vec::with_capacity(16);

                while IS_SCALE_TEST_RUNNING.load(Ordering::Relaxed)
                    && start_instant.elapsed() < duration_limit
                {
                    let mut req = client_c.request(method_c.clone(), &url_c);
                    for (k, v) in &headers_c {
                        req = req.header(k, v);
                    }
                    if let Some(ref b) = body_c {
                        if method_c != reqwest::Method::GET && method_c != reqwest::Method::HEAD {
                            req = req.body(b.clone());
                        }
                    }

                    let req_start = Instant::now();
                    match req.send().await {
                        Ok(mut resp) => {
                            let latency_us = req_start.elapsed().as_micros() as u64;
                            let status = resp.status().as_u16();

                            if status >= 200 && status < 300 {
                                s2xx_c.fetch_add(1, Ordering::Relaxed);
                                success_c.fetch_add(1, Ordering::Relaxed);
                            } else if status >= 300 && status < 400 {
                                s3xx_c.fetch_add(1, Ordering::Relaxed);
                                success_c.fetch_add(1, Ordering::Relaxed);
                            } else if status >= 400 && status < 500 {
                                s4xx_c.fetch_add(1, Ordering::Relaxed);
                                error_c.fetch_add(1, Ordering::Relaxed);
                            } else {
                                s5xx_c.fetch_add(1, Ordering::Relaxed);
                                error_c.fetch_add(1, Ordering::Relaxed);
                            }

                            // Stream-drain body without accumulating full Bytes in memory
                            let mut body_bytes = 0u64;
                            while let Ok(Some(chunk)) = resp.chunk().await {
                                body_bytes += chunk.len() as u64;
                            }

                            total_c.fetch_add(1, Ordering::Relaxed);
                            bytes_c.fetch_add(body_bytes, Ordering::Relaxed);

                            local_latencies.push(latency_us.max(1));
                            if local_latencies.len() >= 16 {
                                if let Ok(mut hist) = hist_c.try_lock() {
                                    for &l in &local_latencies {
                                        let _ = hist.record(l);
                                    }
                                    local_latencies.clear();
                                }
                            }
                        }
                        Err(_) => {
                            total_c.fetch_add(1, Ordering::Relaxed);
                            error_c.fetch_add(1, Ordering::Relaxed);
                            serr_c.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }

                if !local_latencies.is_empty() {
                    if let Ok(mut hist) = hist_c.lock() {
                        for &l in &local_latencies {
                            let _ = hist.record(l);
                        }
                    }
                }
            });
            worker_handles.push(handle);
        }
    }

    // Live Metrics Telemetry Emitter (fires every 500ms)
    let total_ticker = Arc::clone(&total_requests);
    let success_ticker = Arc::clone(&success_requests);
    let error_ticker = Arc::clone(&error_requests);
    let bytes_ticker = Arc::clone(&bytes_transferred);
    let hist_ticker = Arc::clone(&histogram);
    let s2xx_ticker = Arc::clone(&status_2xx);
    let s3xx_ticker = Arc::clone(&status_3xx);
    let s4xx_ticker = Arc::clone(&status_4xx);
    let s5xx_ticker = Arc::clone(&status_5xx);
    let serr_ticker = Arc::clone(&status_err);

    let ticker_handle = tokio::spawn(async move {
        let mut last_total = 0u64;
        let mut last_tick_instant = Instant::now();

        while IS_SCALE_TEST_RUNNING.load(Ordering::Relaxed)
            && start_instant.elapsed() < duration_limit
        {
            sleep(Duration::from_millis(500)).await;

            let now = Instant::now();
            let elapsed_tick_secs = (now - last_tick_instant).as_secs_f64();
            let current_total = total_ticker.load(Ordering::Relaxed);
            let delta = current_total.saturating_sub(last_total);
            let current_rps = if elapsed_tick_secs > 0.0 {
                delta as f64 / elapsed_tick_secs
            } else {
                0.0
            };

            last_total = current_total;
            last_tick_instant = now;

            let (p50, p95, p99, avg, min_l, max_l) = if let Ok(hist) = hist_ticker.lock() {
                if hist.len() > 0 {
                    (
                        hist.value_at_quantile(0.50) as f64 / 1000.0,
                        hist.value_at_quantile(0.95) as f64 / 1000.0,
                        hist.value_at_quantile(0.99) as f64 / 1000.0,
                        hist.mean() / 1000.0,
                        hist.min() as f64 / 1000.0,
                        hist.max() as f64 / 1000.0,
                    )
                } else {
                    (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
                }
            } else {
                (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
            };

            let mut status_snapshot = HashMap::new();
            status_snapshot.insert(200, s2xx_ticker.load(Ordering::Relaxed));
            status_snapshot.insert(300, s3xx_ticker.load(Ordering::Relaxed));
            status_snapshot.insert(400, s4xx_ticker.load(Ordering::Relaxed));
            status_snapshot.insert(500, s5xx_ticker.load(Ordering::Relaxed));
            status_snapshot.insert(0, serr_ticker.load(Ordering::Relaxed));

            let tick_metric = ScaleTickMetric {
                elapsed_seconds: start_instant.elapsed().as_secs_f64(),
                current_rps,
                total_requests: current_total,
                success_requests: success_ticker.load(Ordering::Relaxed),
                error_requests: error_ticker.load(Ordering::Relaxed),
                bytes_transferred: bytes_ticker.load(Ordering::Relaxed),
                avg_latency_ms: avg,
                p50_latency_ms: p50,
                p95_latency_ms: p95,
                p99_latency_ms: p99,
                min_latency_ms: min_l,
                max_latency_ms: max_l,
                status_counts: status_snapshot,
            };

            if let Some(ref cb) = on_tick {
                cb(tick_metric);
            }
        }
    });

    for h in worker_handles {
        let _ = h.await;
    }
    let _ = ticker_handle.await;

    IS_SCALE_TEST_RUNNING.store(false, Ordering::SeqCst);

    let actual_duration_secs = start_instant.elapsed().as_secs_f64();
    let final_total = total_requests.load(Ordering::Relaxed);
    let final_success = success_requests.load(Ordering::Relaxed);
    let final_errors = error_requests.load(Ordering::Relaxed);
    let final_bytes = bytes_transferred.load(Ordering::Relaxed);
    let overall_rps = if actual_duration_secs > 0.0 {
        final_total as f64 / actual_duration_secs
    } else {
        0.0
    };

    let (p50, p90, p95, p99, min_l, max_l, avg_l) = if let Ok(hist) = histogram.lock() {
        if hist.len() > 0 {
            (
                hist.value_at_quantile(0.50) as f64 / 1000.0,
                hist.value_at_quantile(0.90) as f64 / 1000.0,
                hist.value_at_quantile(0.95) as f64 / 1000.0,
                hist.value_at_quantile(0.99) as f64 / 1000.0,
                hist.min() as f64 / 1000.0,
                hist.max() as f64 / 1000.0,
                hist.mean() / 1000.0,
            )
        } else {
            (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
        }
    } else {
        (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    };

    let mut final_distribution = HashMap::new();
    final_distribution.insert(200, status_2xx.load(Ordering::Relaxed));
    final_distribution.insert(300, status_3xx.load(Ordering::Relaxed));
    final_distribution.insert(400, status_4xx.load(Ordering::Relaxed));
    final_distribution.insert(500, status_5xx.load(Ordering::Relaxed));
    final_distribution.insert(0, status_err.load(Ordering::Relaxed));

    Ok(ScaleFinalReport {
        test_id: format!("scale-{}", start_instant.elapsed().as_millis()),
        target_url: url_str,
        duration_seconds: actual_duration_secs,
        total_requests: final_total,
        successful_requests: final_success,
        failed_requests: final_errors,
        overall_rps,
        total_bytes: final_bytes,
        p50_latency_ms: p50,
        p90_latency_ms: p90,
        p95_latency_ms: p95,
        p99_latency_ms: p99,
        min_latency_ms: min_l,
        max_latency_ms: max_l,
        avg_latency_ms: avg_l,
        status_code_distribution: final_distribution,
    })
}
