use serde_json::json;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub enum ControlCmd {
    Start,
    Stop,
    Cancel,
    Status,
}

#[derive(Clone)]
pub struct IpcBroadcaster {
    clients: Arc<Mutex<Vec<UnixStream>>>,
    socket_path: String,
}

impl IpcBroadcaster {
    pub fn start<F>(socket_path: &str, on_cmd: F) -> Self
    where
        F: Fn(ControlCmd) + Send + Sync + 'static,
    {
        let _ = std::fs::remove_file(socket_path);
        let clients: Arc<Mutex<Vec<UnixStream>>> = Arc::new(Mutex::new(Vec::new()));
        let clients_accept = clients.clone();
        let path_owned = socket_path.to_string();
        let on_cmd = Arc::new(on_cmd);

        if let Ok(listener) = UnixListener::bind(socket_path) {
            let _ = std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600));
            thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    if let Ok(writer) = stream.try_clone() {
                        let _ = writer.set_write_timeout(Some(Duration::from_millis(200)));
                        if let Ok(mut g) = clients_accept.lock() {
                            if g.len() < 16 {
                                g.push(writer);
                            }
                        }
                    }
                    let cb = on_cmd.clone();
                    thread::spawn(move || {
                        let reader = BufReader::new(stream);
                        for line in reader.lines().flatten() {
                            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                                match v.get("cmd").and_then(|c| c.as_str()) {
                                    Some("start") => cb(ControlCmd::Start),
                                    Some("stop") => cb(ControlCmd::Stop),
                                    Some("cancel") => cb(ControlCmd::Cancel),
                                    Some("status") => cb(ControlCmd::Status),
                                    _ => {}
                                }
                            }
                        }
                    });
                }
            });
        }

        Self {
            clients,
            socket_path: path_owned,
        }
    }

    pub fn emit(&self, state: &str, detail: &str) {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let line = format!(
            "{}\n",
            json!({"ts": ts, "state": state, "detail": detail})
        );
        if let Ok(mut g) = self.clients.lock() {
            g.retain_mut(|stream| stream.write_all(line.as_bytes()).is_ok());
        }
    }
}

impl Drop for IpcBroadcaster {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.socket_path);
    }
}
