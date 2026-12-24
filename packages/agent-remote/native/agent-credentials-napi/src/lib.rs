use std::collections::HashMap;
use std::path::PathBuf;

use napi_derive::napi;
use sandbox_agent_agent_credentials::{
    extract_all_credentials, extract_amp_credentials, extract_claude_credentials,
    extract_codex_credentials, extract_opencode_credentials, AuthType, CredentialExtractionOptions,
    ExtractedCredentials, ProviderCredentials,
};

#[napi(object)]
pub struct JsProviderCredential {
    pub api_key: String,
    pub source: String,
    pub auth_type: String,
    pub provider: String,
}

#[napi(object)]
pub struct JsExtractedCredentials {
    pub anthropic: Option<JsProviderCredential>,
    pub openai: Option<JsProviderCredential>,
    pub other: HashMap<String, JsProviderCredential>,
}

fn to_js_cred(cred: ProviderCredentials) -> JsProviderCredential {
    let auth_type = match cred.auth_type {
        AuthType::ApiKey => "api_key".to_string(),
        AuthType::Oauth => "oauth".to_string(),
    };
    JsProviderCredential {
        api_key: cred.api_key,
        source: cred.source,
        auth_type,
        provider: cred.provider,
    }
}

fn extract_from_config_files_only(options: &CredentialExtractionOptions) -> ExtractedCredentials {
    let mut result = ExtractedCredentials::default();

    if result.anthropic.is_none() {
        result.anthropic = extract_amp_credentials(options);
    }
    if result.anthropic.is_none() {
        result.anthropic = extract_claude_credentials(options);
    }
    if result.openai.is_none() {
        result.openai = extract_codex_credentials(options);
    }

    let opencode = extract_opencode_credentials(options);
    if result.anthropic.is_none() {
        result.anthropic = opencode.anthropic;
    }
    if result.openai.is_none() {
        result.openai = opencode.openai;
    }
    for (key, value) in opencode.other {
        result.other.entry(key).or_insert(value);
    }

    result
}

/// Extracts ONLY static API keys from the host environment and agent config files
/// using upstream `sandbox-agent-agent-credentials`.
///
/// Hard-enforces `include_oauth: false` and `AuthType::ApiKey` filtering so personal
/// subscription OAuth tokens are never extracted or proxied.
///
/// When `ignore_env` is `true`, process environment variables are skipped and only
/// config files under `home_dir` are inspected (for deterministic isolated testing).
#[napi]
pub fn extract_host_api_keys(
    home_dir: Option<String>,
    ignore_env: Option<bool>,
) -> JsExtractedCredentials {
    let options = CredentialExtractionOptions {
        home_dir: home_dir.map(PathBuf::from),
        include_oauth: false,
    };

    let extracted = if ignore_env.unwrap_or(false) {
        extract_from_config_files_only(&options)
    } else {
        extract_all_credentials(&options)
    };

    let anthropic = extracted
        .anthropic
        .filter(|c| c.auth_type == AuthType::ApiKey)
        .map(to_js_cred);
    let openai = extracted
        .openai
        .filter(|c| c.auth_type == AuthType::ApiKey)
        .map(to_js_cred);
    let other = extracted
        .other
        .into_iter()
        .filter(|(_, c)| c.auth_type == AuthType::ApiKey)
        .map(|(k, v)| (k, to_js_cred(v)))
        .collect();

    JsExtractedCredentials {
        anthropic,
        openai,
        other,
    }
}
