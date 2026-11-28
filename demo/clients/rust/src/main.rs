// A wall tile. Reads the demo flags through Rosetta with the stock OpenFeature
// Rust SDK and the community OFREP provider, and tells the wall what it got.
// There is no Flagsmith SDK here, and nothing Flagsmith-specific but the API key.

use std::env;
use std::fmt::Display;
use std::time::Duration;

use open_feature::{EvaluationContext, EvaluationResult, OpenFeature, StructValue, Value};
use open_feature_ofrep::{OfrepOptions, OfrepProvider};
use reqwest::header::{HeaderMap, HeaderValue};
use serde_json::json;

const ID: &str = "rust";
const LANGUAGE: &str = "Rust";
const SDK: &str = "open-feature";
const PROVIDER: &str = "open-feature-ofrep";

/// An environment variable, or its default when it is unset or empty.
fn env_or(name: &str, default: &str) -> String {
    env::var(name)
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| default.to_string())
}

/// The evaluated value, or the code default with one line on stderr saying why.
fn or_default<T>(flag_key: &str, result: EvaluationResult<T>, default: T) -> T {
    result.unwrap_or_else(|error| {
        let message = error.message.unwrap_or_default();
        eprintln!("{flag_key} fell back to its code default: {} {message}", error.code);
        default
    })
}

/// The SDK's structure values have no JSON form of their own, so this gives them one.
fn to_json(value: &Value) -> serde_json::Value {
    match value {
        Value::Bool(value) => json!(value),
        Value::Int(value) => json!(value),
        Value::Float(value) => json!(value),
        Value::String(value) => json!(value),
        Value::Array(values) => values.iter().map(to_json).collect(),
        Value::Struct(value) => struct_to_json(value),
    }
}

fn struct_to_json(value: &StructValue) -> serde_json::Value {
    let fields = value.fields.iter().map(|(key, value)| (key.clone(), to_json(value)));
    serde_json::Value::Object(fields.collect())
}

/// Each flag is read as its own type, with the default this program would use without it.
async fn read_flags(client: &open_feature::Client, context: &EvaluationContext) -> serde_json::Value {
    let context = Some(context);
    let (party_mode, headline, accent_colour, pulse_seconds, banner) = tokio::join!(
        client.get_bool_value("party_mode", context, None),
        client.get_string_value("headline", context, None),
        client.get_string_value("accent_colour", context, None),
        client.get_int_value("pulse_seconds", context, None),
        client.get_struct_value::<StructValue>("banner", context, None),
    );
    let banner_default = StructValue::default().with_field("text", "(code default)");
    json!({
        "party_mode": or_default("party_mode", party_mode, false),
        "headline": or_default("headline", headline, "(code default)".to_string()),
        "accent_colour": or_default("accent_colour", accent_colour, "#3a3f4b".to_string()),
        "pulse_seconds": or_default("pulse_seconds", pulse_seconds, 0),
        "banner": struct_to_json(&or_default("banner", banner, banner_default)),
    })
}

async fn report(http: &reqwest::Client, wall_url: &str, flags: serde_json::Value) -> Result<(), String> {
    let tile = json!({ "id": ID, "language": LANGUAGE, "sdk": SDK, "provider": PROVIDER, "flags": flags });
    let response = http
        .post(format!("{wall_url}/api/report"))
        .json(&tile)
        .send()
        .await
        .map_err(|error| format!("Could not report to the wall: {}", describe(&error)))?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        return Err(format!("The wall answered {status}: {body}"));
    }
    Ok(())
}

/// An error with the causes behind it, which is where reqwest keeps the useful part.
fn describe(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text = format!("{text}: {cause}");
        source = cause.source();
    }
    text
}

/// INTERVAL_MS when it is a positive whole number, otherwise two seconds.
fn interval_ms() -> u64 {
    let raw = env_or("INTERVAL_MS", "2000");
    match raw.parse::<u64>() {
        Ok(value) if value > 0 => value,
        _ => {
            eprintln!("INTERVAL_MS must be a positive whole number, not {raw:?}; using 2000");
            2000
        }
    }
}

fn fatal(what: &str, error: impl Display) -> ! {
    eprintln!("{what}: {error}");
    std::process::exit(1);
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let rosetta_url = env_or("ROSETTA_URL", "http://localhost:8080").trim_end_matches('/').to_string();
    let wall_url = env_or("WALL_URL", "http://localhost:3000").trim_end_matches('/').to_string();
    let environment_key = env_or("FLAGSMITH_ENVIRONMENT_KEY", "rosetta-demo-key");
    let interval_ms = interval_ms();

    let mut headers = HeaderMap::new();
    let api_key = HeaderValue::from_str(&environment_key)
        .unwrap_or_else(|error| fatal("FLAGSMITH_ENVIRONMENT_KEY cannot be sent as a header", error));
    headers.insert("X-API-Key", api_key);

    let provider = OfrepProvider::new(OfrepOptions { base_url: rosetta_url.clone(), headers, ..Default::default() })
        .await
        .unwrap_or_else(|error| fatal("Could not set up the OFREP provider", error));
    OpenFeature::singleton_mut().await.set_provider(provider).await;
    let client = OpenFeature::singleton().await.create_client();

    let context = EvaluationContext::default().with_targeting_key(format!("wall-{ID}"));
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_else(|error| fatal("Could not set up the HTTP client", error));

    println!("{LANGUAGE} tile: reading flags from {rosetta_url} every {interval_ms}ms");
    loop {
        let flags = read_flags(&client, &context).await;
        if let Err(message) = report(&http, &wall_url, flags).await {
            eprintln!("{message}");
        }
        tokio::time::sleep(Duration::from_millis(interval_ms)).await;
    }
}
