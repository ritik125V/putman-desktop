use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use once_cell::sync::Lazy;

/// Upper bound for buffered response bodies (protects the desktop app from runaway downloads).
const MAX_RESPONSE_BODY_BYTES: usize = 25 * 1024 * 1024;

/// One shared, connection-pooled client for all single-step requests:
/// keeps TCP/TLS sessions alive between steps instead of rebuilding a client per request.
static HTTP_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_nodelay(true)
        .connect_timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeStepPayload {
    pub step_id: Option<String>,
    pub name: Option<String>,
    pub url: String,
    pub method: String,
    pub headers: Option<HashMap<String, String>>,
    pub cookies: Option<HashMap<String, String>>,
    pub carry_cookies: Option<bool>,
    pub capture_cookies: Option<bool>,
    pub body: Option<String>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeStepResult {
    pub status_code: u16,
    pub status_text: String,
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub captured_cookies: HashMap<String, String>,
    pub body: String,
    pub latency_ms: u64,
    pub is_success: bool,
    pub error_message: Option<String>,
}

pub async fn execute_native_http_step(payload: NativeStepPayload) -> Result<NativeStepResult, String> {
    let start = Instant::now();
    let url_str = payload.url.trim();

    if url_str.is_empty() {
        return Err("URL cannot be empty".to_string());
    }

    let timeout_ms = payload.timeout_ms.unwrap_or(15_000).clamp(100, 600_000);
    let client = &*HTTP_CLIENT;

    let method = match payload.method.to_uppercase().as_str() {
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "DELETE" => reqwest::Method::DELETE,
        "PATCH" => reqwest::Method::PATCH,
        "HEAD" => reqwest::Method::HEAD,
        "OPTIONS" => reqwest::Method::OPTIONS,
        _ => reqwest::Method::GET,
    };

    let mut request = client
        .request(method.clone(), url_str)
        .timeout(Duration::from_millis(timeout_ms));

    // 1. Process custom request headers
    let mut header_map: HashMap<String, String> = HashMap::new();
    if let Some(headers) = payload.headers {
        for (k, v) in headers {
            if !k.trim().is_empty() {
                header_map.insert(k, v);
            }
        }
    }

    // 2. Cookie carryover: Merge cookies into the Cookie header with deduplication
    let should_carry = payload.carry_cookies.unwrap_or(true);
    if should_carry {
        if let Some(cookies) = &payload.cookies {
            if !cookies.is_empty() {
                // Find existing Cookie header case-insensitively
                let existing_cookie_key = header_map
                    .keys()
                    .find(|k| k.eq_ignore_ascii_case("cookie"))
                    .cloned();

                let mut merged_cookies: HashMap<String, String> = HashMap::new();

                // Ingest any manually specified cookies from headers first
                if let Some(ref key) = existing_cookie_key {
                    let existing_val = header_map.get(key).unwrap();
                    for part in existing_val.split(';') {
                        if let Some((k, v)) = part.trim().split_once('=') {
                            let k = k.trim();
                            let v = v.trim();
                            if !k.is_empty() {
                                merged_cookies.insert(k.to_string(), v.to_string());
                            }
                        }
                    }
                }

                // Merge in carried cookies
                for (k, v) in cookies {
                    let k = k.trim();
                    let v = v.trim();
                    if !k.is_empty() {
                        merged_cookies.insert(k.to_string(), v.to_string());
                    }
                }

                if !merged_cookies.is_empty() {
                    let final_cookie_str = merged_cookies
                        .iter()
                        .map(|(k, v)| format!("{k}={v}"))
                        .collect::<Vec<_>>()
                        .join("; ");

                    if let Some(key) = existing_cookie_key {
                        header_map.insert(key, final_cookie_str);
                    } else {
                        header_map.insert("Cookie".to_string(), final_cookie_str);
                    }
                }
            }
        }
    }

    for (k, v) in header_map {
        request = request.header(k, v);
    }

    if let Some(body_text) = payload.body {
        if method != reqwest::Method::GET && method != reqwest::Method::HEAD {
            request = request.body(body_text);
        }
    }

    match request.send().await {
        Ok(mut response) => {
            let latency_ms = start.elapsed().as_millis() as u64;
            let status_code = response.status().as_u16();
            let status_text = response.status().canonical_reason().unwrap_or("").to_string();

            // Extract all headers, collecting multiple Set-Cookie headers properly
            let mut resp_headers: HashMap<String, String> = HashMap::new();
            let mut set_cookie_raw_list: Vec<String> = Vec::new();

            for (name, val) in response.headers() {
                if let Ok(v_str) = val.to_str() {
                    let name_str = name.as_str().to_string();
                    if name_str.eq_ignore_ascii_case("set-cookie") {
                        set_cookie_raw_list.push(v_str.to_string());
                    } else {
                        resp_headers.insert(name_str, v_str.to_string());
                    }
                }
            }

            // In resp_headers, preserve all Set-Cookie lines joined with newline
            if !set_cookie_raw_list.is_empty() {
                resp_headers.insert("set-cookie".to_string(), set_cookie_raw_list.join("\n"));
            }

            // Extract captured cookies into a clean dictionary (key -> value)
            let mut captured_cookies: HashMap<String, String> = HashMap::new();
            let should_capture = payload.capture_cookies.unwrap_or(true);

            if should_capture {
                for cookie_line in &set_cookie_raw_list {
                    // Extract cookie pair (part before the first semicolon)
                    let pair_part = cookie_line.split(';').next().unwrap_or("").trim();
                    if let Some((k, v)) = pair_part.split_once('=') {
                        let k = k.trim();
                        let v = v.trim();
                        if !k.is_empty() {
                            captured_cookies.insert(k.to_string(), v.to_string());
                        }
                    }
                }
            }

            // Read the body in chunks with a hard cap (lossy UTF-8 for binary payloads)
            let mut body_bytes: Vec<u8> = Vec::new();
            let mut truncated = false;
            loop {
                match response.chunk().await {
                    Ok(Some(chunk)) => {
                        let remaining = MAX_RESPONSE_BODY_BYTES.saturating_sub(body_bytes.len());
                        if chunk.len() > remaining {
                            body_bytes.extend_from_slice(&chunk[..remaining]);
                            truncated = true;
                            break;
                        }
                        body_bytes.extend_from_slice(&chunk);
                    }
                    Ok(None) => break,
                    Err(_) => break,
                }
            }
            let mut body = String::from_utf8_lossy(&body_bytes).into_owned();
            if truncated {
                body.push_str("\n\n[Putman Desktop: response truncated at 25 MB]");
            }
            let is_success = status_code >= 200 && status_code < 400;

            Ok(NativeStepResult {
                status_code,
                status_text,
                headers: resp_headers,
                captured_cookies,
                body,
                latency_ms,
                is_success,
                error_message: None,
            })
        }
        Err(err) => {
            let latency_ms = start.elapsed().as_millis() as u64;
            Ok(NativeStepResult {
                status_code: 0,
                status_text: "Network Error".to_string(),
                headers: HashMap::new(),
                captured_cookies: HashMap::new(),
                body: String::new(),
                latency_ms,
                is_success: false,
                error_message: Some(err.to_string()),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_execute_local_get_step() {
        let payload = NativeStepPayload {
            step_id: Some("test-1".into()),
            name: Some("Get Basic".into()),
            url: "http://localhost:4000/api/test/verbs/get-basic".into(),
            method: "GET".into(),
            headers: None,
            cookies: None,
            carry_cookies: None,
            capture_cookies: None,
            body: None,
            timeout_ms: Some(5000),
        };

        let result = execute_native_http_step(payload).await.expect("Execution error");
        assert!(result.is_success);
        assert_eq!(result.status_code, 200);
        assert!(result.body.contains("Basic GET executed successfully"));
    }

    #[tokio::test]
    async fn test_cookie_capture_multiple_and_carryover() {
        // Step 1: Capture multiple cookies from endpoint
        let step1 = NativeStepPayload {
            step_id: Some("cookie-step-1".into()),
            name: Some("Set Multiple Cookies".into()),
            url: "http://localhost:4000/api/test/cookies/set-multiple".into(),
            method: "GET".into(),
            headers: None,
            cookies: None,
            carry_cookies: Some(true),
            capture_cookies: Some(true),
            body: None,
            timeout_ms: Some(5000),
        };

        let res1 = execute_native_http_step(step1).await.expect("Step 1 failed");
        assert!(res1.is_success);
        assert_eq!(res1.status_code, 200);
        // Verify all 3 cookies were captured
        assert!(res1.captured_cookies.contains_key("auth_session"), "Missing auth_session cookie");
        assert!(res1.captured_cookies.contains_key("csrf_token"), "Missing csrf_token cookie");
        assert!(res1.captured_cookies.contains_key("user_preference"), "Missing user_preference cookie");

        // Step 2: Carry forward cookies to validator endpoint
        let step2 = NativeStepPayload {
            step_id: Some("cookie-step-2".into()),
            name: Some("Validate Cookie Jar".into()),
            url: "http://localhost:4000/api/test/cookies/validate-jar".into(),
            method: "POST".into(),
            headers: None,
            cookies: Some(res1.captured_cookies.clone()),
            carry_cookies: Some(true),
            capture_cookies: Some(true),
            body: None,
            timeout_ms: Some(5000),
        };

        let res2 = execute_native_http_step(step2).await.expect("Step 2 failed");
        assert!(res2.is_success, "Step 2 failed: {:?}", res2.error_message);
        assert_eq!(res2.status_code, 200);
        assert!(res2.body.contains("cookieJarValid\":true"), "Body: {}", res2.body);
    }
}
