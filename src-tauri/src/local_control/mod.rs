//! Opt-in desktop transport. The Web API and WebSocket broadcaster never carry
//! these commands. Only the main WebView owns the task scheduler.
mod pipe;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{ipc::Channel, Manager};
use tokio::{sync::oneshot, task::JoinHandle};

const REPLY_TIMEOUT: Duration = Duration::from_secs(5);

enum Access {
    Read,
    Run {
        instance: String,
        task: String,
    },
    Player {
        instance: String,
        session: String,
        allow_run: bool,
        token_hash: [u8; 32],
    },
}

impl Access {
    // Phase 1 developer opt-in. No settings from the editable Web config.
    fn parse(mode: &str, task: Option<String>) -> Option<Self> {
        if mode == "read" {
            return Some(Self::Read);
        }
        let instance = mode.strip_prefix("run:")?;
        let task = task.filter(|v| !v.trim().is_empty() && !v.starts_with("__"))?;
        valid_id(instance).then(|| Self::Run {
            instance: instance.to_owned(),
            task,
        })
    }

    fn player(
        instance: Option<String>,
        session: Option<String>,
        allow_run: bool,
        token: Option<String>,
    ) -> Result<Option<Self>, &'static str> {
        match (instance, session, token) {
            (None, None, None) if !allow_run => Ok(None),
            (Some(instance), Some(session), Some(token))
                if valid_id(&instance)
                    && valid_id(&session)
                    && token.len() == 64
                    && token
                        .bytes()
                        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) =>
            {
                Ok(Some(Self::Player {
                    instance,
                    session,
                    allow_run,
                    token_hash: Sha256::digest(token.as_bytes()).into(),
                }))
            }
            _ => Err("invalid_request"),
        }
    }

    fn grant(&self) -> Value {
        match self {
            Self::Read => Value::Null,
            Self::Run { instance, task } => json!({"instanceId": instance, "task": task}),
            Self::Player {
                instance,
                session,
                allow_run,
                ..
            } => json!({"instanceId": instance, "sessionId": session, "allowRun": allow_run}),
        }
    }

    fn validate(&self, r: &Request) -> Result<(), &'static str> {
        if r.version != 1 || !valid_id(&r.request_id) {
            return Err("invalid_request");
        }
        // No player request can silently fall back to the unauthenticated developer protocol.
        let player = match (self, r.token.as_deref()) {
            (Self::Player { token_hash, .. }, Some(token))
                if token.len() == 64 && Sha256::digest(token.as_bytes())[..] == token_hash[..] =>
            {
                true
            }
            (Self::Run { .. } | Self::Read, None) => false,
            _ => return Err("not_authorized"),
        };
        if let Some(tasks) = &r.tasks {
            if !player || r.command != "preview" || tasks.is_empty() {
                return Err("invalid_draft");
            }
            if tasks.len() > 100 {
                return Err("draft_too_large");
            }
        }
        if (r.command == "inspect") != r.catalog.is_some() {
            return Err("invalid_request");
        }
        let can_run = matches!(
            self,
            Self::Run { .. }
                | Self::Player {
                    allow_run: true,
                    ..
                }
        );
        match (
            r.command.as_str(),
            r.instance_id.as_deref(),
            r.run_id.as_deref(),
            r.plan_id.as_deref(),
        ) {
            ("context", None, None, None) => Ok(()),
            ("preview" | "inspect", Some(id), None, None) if player && valid_id(id) => match self {
                Self::Player { instance, .. } if instance == id => Ok(()),
                _ => Err("not_authorized"),
            },
            ("start", Some(id), None, None) if !player && valid_id(id) => match self {
                Self::Run { instance, .. } if instance == id => Ok(()),
                _ => Err("not_authorized"),
            },
            ("start", None, None, Some(id)) if player && valid_id(id) => {
                can_run.then_some(()).ok_or("not_authorized")
            }
            ("get_run" | "stop", None, Some(id), None) if valid_id(id) => {
                can_run.then_some(()).ok_or("not_authorized")
            }
            _ => Err("invalid_request"),
        }
    }
}

fn valid_id(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CatalogQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    task: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    option: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_size: Option<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DraftTask {
    name: String,
    #[serde(default)]
    options: HashMap<String, Value>,
}

// An explicit null draft must not turn into "run the existing queue".
fn draft_tasks<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Vec<DraftTask>>, D::Error> {
    Vec::<DraftTask>::deserialize(deserializer).map(Some)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    version: u8,
    request_id: String,
    command: String,
    instance_id: Option<String>,
    run_id: Option<String>,
    plan_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    catalog: Option<CatalogQuery>,
    #[serde(
        default,
        deserialize_with = "draft_tasks",
        skip_serializing_if = "Option::is_none"
    )]
    tasks: Option<Vec<DraftTask>>,
    // This is checked at the native boundary. It must never travel over the JS channel.
    #[serde(skip_serializing)]
    token: Option<String>,
}

#[derive(Default)]
struct State {
    access: Option<Access>,
    listener: Option<JoinHandle<()>>,
    channel: Option<Channel<Value>>,
    next_ticket: u32,
    pending: HashMap<u32, oneshot::Sender<Value>>,
}

impl State {
    fn developer(&self) -> bool {
        matches!(self.access, Some(Access::Read | Access::Run { .. }))
    }

    fn revoke(&mut self) -> Option<JoinHandle<()>> {
        self.access = None;
        self.pending.clear();
        let listener = self.listener.take()?;
        listener.abort();
        Some(listener)
    }

    fn attach(&mut self, channel: Option<Channel<Value>>) {
        // A new main page has no record of confirmations or of the paired client.
        self.pending.clear();
        if !self.developer() {
            self.revoke();
        }
        self.channel = channel;
    }
}

#[derive(Default)]
pub(super) struct Bridge {
    state: Mutex<State>,
}

pub(super) fn setup(app: &tauri::App) {
    let bridge = Arc::new(Bridge::default());
    app.manage(bridge.clone());
    // Never let an inherited development flag replace the packaged player's consent.
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    if is_player_exe(&exe) {
        return;
    }
    let access = std::env::var("MXU_LOCAL_CONTROL")
        .ok()
        .and_then(|mode| Access::parse(&mode, std::env::var("MXU_LOCAL_CONTROL_TASK").ok()));
    if let Some(access) = access {
        let runtime = tauri::async_runtime::handle();
        let _guard = runtime.inner().enter();
        if let Err(e) = bridge.enable(access) {
            log::error!("Local control unavailable: {e}");
        }
    }
}

fn error(id: &str, code: &str) -> Value {
    json!({"version": 1, "requestId": id, "ok": false, "error": {"code": code}})
}

impl Bridge {
    fn enable(self: &Arc<Self>, access: Access) -> Result<(), &'static str> {
        let mut state = self.state.lock().unwrap();
        if state.developer() {
            return Err("dev_mode");
        }
        if matches!(access, Access::Player { .. }) && state.channel.is_none() {
            return Err("not_ready");
        }
        state.pending.clear();
        state.access = None;
        if state.listener.as_ref().is_none_or(JoinHandle::is_finished) {
            let weak = Arc::downgrade(self);
            let name = format!(r"\\.\pipe\mxu-local-control-v1-{}", std::process::id());
            let listener = pipe::listen(name, move |bytes| {
                let bridge = weak.upgrade();
                async move {
                    let Some(bridge) = bridge else {
                        return Vec::new();
                    };
                    bridge.handle(&bytes).await.to_string().into_bytes()
                }
            })
            .map_err(|_| "pipe_unavailable")?;
            state.listener = Some(listener);
        }
        state.access = Some(access);
        Ok(())
    }

    async fn handle(&self, bytes: &[u8]) -> Value {
        let Ok(r) = serde_json::from_slice::<Request>(bytes) else {
            return error("", "invalid_request");
        };
        let id = &r.request_id;
        let (channel, grant, ticket, rx) = {
            let mut state = self.state.lock().unwrap();
            let Some(access) = &state.access else {
                return error(id, "not_authorized");
            };
            if let Err(code) = access.validate(&r) {
                return error(id, code);
            }
            let grant = access.grant();
            let Some(channel) = state.channel.clone() else {
                return error(id, "not_ready");
            };
            // A caller's request ID can be retried concurrently.
            let ticket = state.next_ticket;
            state.next_ticket = ticket.wrapping_add(1);
            let (tx, rx) = oneshot::channel();
            state.pending.insert(ticket, tx);
            (channel, grant, ticket, rx)
        };
        let deadline = (SystemTime::now() + REPLY_TIMEOUT)
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let message =
            json!({"ticket": ticket, "expiresAt": deadline, "request": r, "grant": grant});
        let result = if channel.send(message).is_err() {
            error(id, "not_ready")
        } else {
            match tokio::time::timeout(REPLY_TIMEOUT, rx).await {
                Ok(Ok(reply)) if reply.get("data").is_some() => {
                    json!({"version": 1, "requestId": id, "ok": true, "data": reply["data"]})
                }
                Ok(Ok(reply)) => {
                    let mut response =
                        error(id, reply["code"].as_str().unwrap_or("internal_error"));
                    if let Some(field) = reply["field"].as_str().filter(|s| s.len() <= 256) {
                        response["error"]["field"] = json!(field);
                    }
                    response
                }
                Ok(Err(_)) => error(id, "not_authorized"),
                Err(_) => error(id, "reply_timeout"),
            }
        };
        let mut state = self.state.lock().unwrap();
        state.pending.remove(&ticket);
        if state
            .access
            .as_ref()
            .is_none_or(|a| a.validate(&r).is_err())
        {
            return error(id, "not_authorized");
        }
        result
    }
}

fn desktop_origin(url: &tauri::Url) -> bool {
    let embedded = matches!(url.scheme(), "http" | "https")
        && url.host_str() == Some("tauri.localhost")
        && url.port().is_none();
    let dev = cfg!(debug_assertions)
        && url.scheme() == "http"
        && url.host_str() == Some("localhost")
        && url.port() == Some(1420);
    (embedded || dev) && matches!(url.path(), "/" | "/index.html")
}

fn is_player_exe(exe: &std::path::Path) -> bool {
    exe.file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("MaaFgo.exe"))
}

fn is_main(window: &tauri::WebviewWindow) -> bool {
    window.label() == "main" && window.url().is_ok_and(|url| desktop_origin(&url))
}

pub(super) fn page_load(view: &tauri::Webview, payload: &tauri::webview::PageLoadPayload<'_>) {
    if view.label() == "main" && matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
        if let Some(bridge) = view.try_state::<Arc<Bridge>>() {
            bridge.state.lock().unwrap().attach(None);
        }
    }
}

#[tauri::command]
pub(super) fn attach_local_control(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, Arc<Bridge>>,
    channel: Channel<Value>,
) {
    if is_main(&window) {
        bridge.state.lock().unwrap().attach(Some(channel));
    }
}

#[tauri::command]
pub(super) async fn configure_local_control(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, Arc<Bridge>>,
    instance_id: Option<String>,
    allow_run: bool,
    session_id: Option<String>,
    token: Option<String>,
) -> Result<Value, &'static str> {
    if !is_main(&window) {
        return Err("not_authorized");
    }
    let exe = std::env::current_exe().map_err(|_| "not_ready")?;
    if let Some(access) = Access::player(instance_id, session_id, allow_run, token)? {
        let root = exe.parent().ok_or("invalid_install")?;
        if !is_player_exe(&exe)
            || !root.join("python/python.exe").is_file()
            || !root.join("agent/maafgo_mcp.py").is_file()
        {
            return Err("invalid_install");
        }
        bridge.inner().enable(access)?;
    } else {
        let listener = {
            let mut state = bridge.state.lock().unwrap();
            if state.developer() {
                return Err("dev_mode");
            }
            state.revoke()
        };
        if let Some(listener) = listener {
            let _ = listener.await;
        }
    }
    // Also used by the release check to distinguish an older desktop binary
    // from a build supporting both the player pipe and structured task drafts.
    Ok(json!({
        "pid": std::process::id(),
        "exe": exe,
        "capability": "maafgo-mcp:pipe-v1:catalog-v1"
    }))
}

#[tauri::command]
pub(super) fn reply_local_control(
    window: tauri::WebviewWindow,
    bridge: tauri::State<'_, Arc<Bridge>>,
    ticket: u32,
    reply: Value,
) {
    if is_main(&window) {
        if let Some(tx) = bridge.state.lock().unwrap().pending.remove(&ticket) {
            let _ = tx.send(reply);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn player(token: &str, run: bool) -> Access {
        Access::player(
            Some("tab".into()),
            Some("session".into()),
            run,
            Some(token.into()),
        )
        .unwrap()
        .unwrap()
    }

    #[test]
    fn desktop_only_and_incomplete_grants_fail_closed() {
        assert!(is_player_exe(std::path::Path::new("maafgo.EXE")));
        assert!(!is_player_exe(std::path::Path::new("control_fixture.exe")));
        assert!(desktop_origin(&"http://tauri.localhost/".parse().unwrap()));
        for url in [
            "http://tauri.localhost:12701/",
            "http://tauri.localhost/agent.html",
            "https://tauri.localhost.example.org/",
            "http://localhost:12701/",
            "http://127.0.0.1:12701/",
        ] {
            assert!(!desktop_origin(&url.parse().unwrap()));
        }
        let id = Some("tab".to_string());
        for token in ["a".repeat(63), "A".repeat(64), "g".repeat(64)] {
            assert!(Access::player(id.clone(), id.clone(), true, Some(token)).is_err());
        }
        assert!(Access::player(id, None, true, Some("a".repeat(64))).is_err());
        assert!(Access::player(None, None, true, None).is_err());
        assert!(Access::player(None, None, false, None).unwrap().is_none());
    }

    #[test]
    fn player_token_is_required_for_reads_and_run_requires_a_plan() {
        let key = "a".repeat(64);
        let read = player(&key, false);
        let run = player(&key, true);
        let mut request: Request = serde_json::from_value(json!({
            "version": 1, "requestId": "q", "command": "context"
        }))
        .unwrap();
        assert_eq!(read.validate(&request), Err("not_authorized"));
        request.token = Some("b".repeat(64));
        assert_eq!(run.validate(&request), Err("not_authorized"));
        request.token = Some(key);
        assert!(Access::Read.validate(&request).is_err());
        assert!(read.validate(&request).is_ok());
        assert!(serde_json::to_value(&request)
            .unwrap()
            .get("token")
            .is_none());
        assert_eq!(
            read.grant(),
            json!({"instanceId":"tab","sessionId":"session","allowRun":false})
        );
        request.command = "preview".into();
        request.instance_id = Some("other".into());
        assert_eq!(run.validate(&request), Err("not_authorized"));
        request.instance_id = Some("tab".into());
        assert!(read.validate(&request).is_ok());
        request.command = "start".into();
        assert!(run.validate(&request).is_err());
        request.plan_id = Some("plan".into());
        assert!(run.validate(&request).is_err());
        request.instance_id = None;
        assert!(run.validate(&request).is_ok());
        assert_eq!(read.validate(&request), Err("not_authorized"));
        request.plan_id = None;
        request.run_id = Some("run".into());
        for command in ["get_run", "stop"] {
            request.command = command.into();
            assert!(run.validate(&request).is_ok());
            assert_eq!(read.validate(&request), Err("not_authorized"));
        }
    }

    #[tokio::test]
    async fn rotation_rejects_in_flight_and_old_requests_and_reload_revokes() {
        let key = "a".repeat(64);
        let bridge = Arc::new(Bridge::default());
        assert_eq!(bridge.enable(player(&key, false)), Err("not_ready"));
        let (seen, mut received) = tokio::sync::mpsc::unbounded_channel();
        bridge
            .state
            .lock()
            .unwrap()
            .attach(Some(Channel::new(move |_| {
                seen.send(()).unwrap();
                Ok(())
            })));
        bridge.enable(player(&key, false)).unwrap();
        let bytes = serde_json::to_vec(&json!({
            "version": 1, "requestId": "q", "command": "context", "token": key
        }))
        .unwrap();
        let waiting = {
            let bridge = bridge.clone();
            let bytes = bytes.clone();
            tokio::spawn(async move { bridge.handle(&bytes).await })
        };
        tokio::time::timeout(Duration::from_secs(2), received.recv())
            .await
            .unwrap()
            .unwrap();
        bridge.enable(player(&"b".repeat(64), true)).unwrap();
        assert_eq!(waiting.await.unwrap()["error"]["code"], "not_authorized");
        assert_eq!(
            bridge.handle(&bytes).await["error"]["code"],
            "not_authorized"
        );
        let mut state = bridge.state.lock().unwrap();
        state.attach(None);
        assert!(state.listener.is_none());
        assert!(state.access.is_none());
        assert!(state.pending.is_empty());
    }

    #[test]
    fn drafts_only_enter_via_authorized_preview() {
        let key = "a".repeat(64);
        let read = player(&key, false);
        let mut r = json!({"version":1,"token":key,"instanceId":"tab","requestId":"q",
            "command":"inspect","catalog":{"pageSize":20}});
        let check =
            |request: &Value| read.validate(&serde_json::from_value(request.clone()).unwrap());
        assert!(check(&r).is_ok());
        r["tasks"] = json!([{"name":"截图"}]);
        assert!(check(&r).is_err());
        r["command"] = json!("preview");
        r.as_object_mut().unwrap().remove("catalog");
        assert!(check(&r).is_ok());
        r["tasks"] = json!([]);
        assert!(check(&r).is_err());
        r["tasks"] = json!(vec![json!({"name":"截图"}); 101]);
        assert_eq!(check(&r), Err("draft_too_large"));
        for malformed in [Value::Null, json!([{"name":"截图","pipeline_override":{}}])] {
            r["tasks"] = malformed;
            assert!(serde_json::from_value::<Request>(r.clone()).is_err());
        }
    }

    #[test]
    fn local_control_is_opt_in_and_grants_one_instance() {
        for mode in ["", "on", "run:", "run:*", "run:other"] {
            assert!(Access::parse(mode, None).is_none());
        }
        assert!(Access::parse("run:*", Some("capture".into())).is_none());
        assert!(Access::parse("run:x", Some("__MXU_KILLPROC__".into())).is_none());
        let grant = Access::parse("run:tab-2", Some("capture".into())).unwrap();
        let mut r = Request {
            version: 1,
            command: "context".into(),
            request_id: "q1".into(),
            instance_id: None,
            run_id: None,
            token: None,
            plan_id: None,
            tasks: None,
            catalog: None,
        };
        assert!(Access::Read.validate(&r).is_ok());
        r.command = "start".into();
        r.instance_id = Some("tab-2".into());
        assert!(grant.validate(&r).is_ok());
        assert!(Access::Read.validate(&r).is_err());
        r.instance_id = Some("tab-1".into());
        assert!(grant.validate(&r).is_err());
        r.command = "stop".into();
        assert!(grant.validate(&r).is_err());
        r.instance_id = None;
        r.run_id = Some("run-1".into());
        assert!(grant.validate(&r).is_ok());
        assert!(Access::Read.validate(&r).is_err());
        r.version = 0;
        assert!(grant.validate(&r).is_err());
        let with_draft: Request = serde_json::from_value(json!({
            "command": "start", "version": 1, "instanceId": "tab-2",
            "requestId": "a", "tasks": [{"name":"capture"}]
        }))
        .unwrap();
        assert!(grant.validate(&with_draft).is_err());
    }
}
