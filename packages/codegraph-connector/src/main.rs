//! One client, one private owner stream. Only connection setup is replayable.
use serde_json::{json, value::RawValue, Value};
use std::collections::{HashMap, VecDeque};
use std::env;
use std::io::{self, BufRead, BufReader, Error, Read, Write};
use std::net::{Ipv4Addr, Shutdown, TcpStream};
use std::process::{self, Command, Stdio};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(test)]
mod tests;

const MAX_FRAME: usize = 10 * 1024 * 1024;
const LOST: &str = "Lost the captured shared Codegraph owner. The request was not replayed; it may already have written output. Check before retrying.";
const OPEN_FAILED: &str = "Could not open the private stream to the shared Codegraph owner. No request was sent.";
const HANDOFF: Duration = Duration::from_secs(15);
// Leave room for the launcher to exit inside the client's two-second close window.
const DRAIN: Duration = Duration::from_millis(1500);
const UNCONFIRMED: &str = "Server health endpoint did not prove its lifecycle identity within 15000ms. The request may still run. Check for output before retrying.";

// Charge bytes until written or cancelled, including frames awaiting connection.
// Only the readers apply backpressure; a blocked writer never holds the event loop.
static BYTES: Mutex<usize> = Mutex::new(0);
static SPACE: Condvar = Condvar::new();
struct Frame(Vec<u8>);
impl Frame {
    fn new(bytes: Vec<u8>) -> Self {
        *BYTES.lock().unwrap() += bytes.capacity();
        Self(bytes)
    }
    fn wait_for_space() {
        drop(
            SPACE
                .wait_while(BYTES.lock().unwrap(), |n| *n >= 64 * 1024 * 1024)
                .unwrap(),
        );
    }
}
impl Drop for Frame {
    fn drop(&mut self) {
        *BYTES.lock().unwrap() -= self.0.capacity();
        SPACE.notify_all();
    }
}

fn read_frame(reader: &mut impl BufRead, mut activity: impl FnMut()) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    loop {
        let chunk = match reader.fill_buf() {
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                // Unix clients may hand us a pipe already marked O_NONBLOCK.
                thread::sleep(Duration::from_millis(10));
                continue;
            }
            other => other?,
        };
        if chunk.is_empty() {
            if bytes.is_empty() {
                return Ok(None);
            }
            break;
        }
        activity();
        let newline = chunk.iter().position(|b| *b == b'\n');
        let n = newline.unwrap_or(chunk.len());
        bytes.extend_from_slice(&chunk[..n]);
        if bytes.len() > MAX_FRAME && (bytes.len() > MAX_FRAME + 1 || bytes.last() != Some(&b'\r')) {
            return Err(Error::other("MCP stdio frame exceeded 10 MiB."));
        }
        reader.consume(n + usize::from(newline.is_some()));
        if newline.is_some() {
            break;
        }
    }
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    Ok(Some(bytes))
}

fn upgrade(port: u16, ticket: &str, answer: &str) -> io::Result<BufReader<TcpStream>> {
    let mut socket = TcpStream::connect((Ipv4Addr::LOCALHOST, port))?;
    socket.set_nodelay(true)?;
    socket.set_read_timeout(Some(Duration::from_secs(60)))?;
    let request = format!("GET /stdio HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: Upgrade\r\nUpgrade: codegraph-stdio\r\nX-Codegraph-Ticket: {ticket}\r\n\r\n");
    socket.write_all(request.as_bytes())?;
    let mut input = BufReader::new(socket);
    // Bound even a response from a process that took the port since the helper exited.
    let expected = format!("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: codegraph-stdio\r\nX-Codegraph-Answer: {answer}\r\n\r\n");
    let mut header = vec![0; expected.len()];
    input.read_exact(&mut header)?;
    if header != expected.as_bytes() {
        return Err(Error::other("Unauthenticated stdio upgrade"));
    }
    Ok(input)
}

enum Endpoint {
    Owner(BufReader<TcpStream>, u32),
    Unscoped(String),
}

fn connect(renew: bool) -> io::Result<Endpoint> {
    let args: Vec<_> = env::args_os().collect();
    let mut command = Command::new(&args[1]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    let output = command
        .arg(&args[2])
        .arg("--codegraph-stdio-helper")
        .arg(&args[4])
        .args(&args[8..])
        .stdin(Stdio::null())
        .stderr(Stdio::inherit())
        .output()?;
    if output.status.code() == Some(2) {
        process::exit(2);
    }
    let data: Value = serde_json::from_slice(&output.stdout).map_err(|_| Error::other(OPEN_FAILED))?;
    if let Some(reason) = data["error"].as_str() {
        return Err(Error::other(reason.to_owned()));
    }
    if let Some(reason) = data["scopeError"].as_str() {
        return Ok(Endpoint::Unscoped(reason.to_owned()));
    }
    let port = data["port"].as_u64().and_then(|n| u16::try_from(n).ok());
    let pid = data["pid"].as_u64().and_then(|n| u32::try_from(n).ok());
    match (port, pid, data["ticket"].as_str(), data["answer"].as_str()) {
        (Some(port), Some(pid), Some(ticket), Some(answer)) if output.status.success() => {
            let started = Instant::now();
            match upgrade(port, ticket, answer) {
                Ok(socket) => Ok(Endpoint::Owner(socket, pid)),
                // An owner busy indexing can process the upgrade after the
                // ticket expires. Obtain a new proof before any MCP bytes.
                Err(e) if renew && e.kind() == io::ErrorKind::UnexpectedEof && started.elapsed().as_secs() >= 5 => {
                    connect(false)
                }
                Err(_) => Err(Error::other(OPEN_FAILED)),
            }
        }
        _ => Err(Error::other("Invalid connector descriptor")),
    }
}

// RawValue skips nested payloads without materializing numbers, strings or trees.
// Only routing fields need to fit serde_json's number and Unicode constraints.
type Fields<'a> = HashMap<String, &'a RawValue>;
fn field(fields: &Fields, key: &str) -> Value {
    fields
        .get(key)
        .and_then(|v| serde_json::from_str(v.get()).ok())
        .unwrap_or_default()
}
fn id_of(fields: &Fields) -> Option<Value> {
    rpc_id(field(fields, "id"))
}
fn rpc_id(id: Value) -> Option<Value> {
    if id.is_string() {
        return Some(id);
    }
    let n = id.as_f64()?;
    (n.fract() == 0.0 && n.abs() < 9007199254740992.0).then(|| Value::from(n as i64))
}

#[derive(Clone, Default)]
struct Opening {
    hello: Option<Value>,
    initialized: Option<Value>,
    logging: Option<Value>,
}
impl Opening {
    fn replay(&self, input: &mut BufReader<TcpStream>) -> io::Result<()> {
        for request in [&self.hello, &self.initialized, &self.logging].into_iter().flatten() {
            writeln!(input.get_mut(), "{request}")?;
            if request.get("id").is_some() {
                let line = read_frame(input, || {})?.ok_or_else(|| Error::other(OPEN_FAILED))?;
                let msg: Fields = serde_json::from_slice(&line)?;
                if id_of(&msg) != Some(Value::from(0)) || !msg.contains_key("result") {
                    return Err(Error::other("Owner rejected the MCP opening"));
                }
            }
        }
        input.get_ref().set_read_timeout(None)
    }
}

enum Event {
    Client(Frame),
    Eof,
    Connected(io::Result<Endpoint>),
    Opened(io::Result<(BufReader<TcpStream>, u32)>),
    Reply(u64, Frame),
    Closed(u64),
}
type Sender = mpsc::Sender<Event>;

enum Pending {
    Tool,
    Other(Option<Value>),
}
struct Stream {
    pid: u32,
    epoch: u64,
    pending: HashMap<Value, Pending>,
    socket: TcpStream,
    writer: mpsc::Sender<Frame>,
    handoffs: VecDeque<(Value, Instant)>,
    expired: usize,
    retiring: bool,
}
impl Stream {
    fn start(mut input: BufReader<TcpStream>, pid: u32, epoch: u64, tx: Sender) -> io::Result<Self> {
        let socket = input.get_ref().try_clone()?;
        let mut output = socket.try_clone()?;
        let (writer, writes) = mpsc::channel::<Frame>();
        thread::spawn(move || {
            for frame in writes {
                if output.write_all(&frame.0).is_err() {
                    // Let the reader deliver buffered answers before Closed.
                    break;
                }
            }
            let _ = output.shutdown(Shutdown::Both);
        });
        thread::spawn(move || {
            let mut bytes = Vec::new();
            while let Ok(1..) = input.read_until(b'\n', &mut bytes) {
                if !bytes.ends_with(b"\n") {
                    break;
                }
                Frame::wait_for_space();
                let line = Frame::new(std::mem::take(&mut bytes));
                if tx.send(Event::Reply(epoch, line)).is_err() {
                    return;
                }
            }
            let _ = tx.send(Event::Closed(epoch));
        });
        Ok(Self {
            pid,
            epoch,
            pending: HashMap::new(),
            socket,
            writer,
            handoffs: VecDeque::new(),
            expired: 0,
            retiring: false,
        })
    }
}

struct Relay {
    tx: Sender,
    stdout: mpsc::Sender<Frame>,
    startup: Value,
    opening: Opening,
    connecting: bool,
    ready: Option<Endpoint>,
    // Only the back stream accepts work. A previous one can still complete calls.
    streams: VecDeque<Stream>,
    epoch: u64,
    waiting: Vec<(Option<Value>, Frame, bool)>,
}
impl Relay {
    fn emit(&self, reply: Value) {
        let mut bytes = serde_json::to_vec(&reply).unwrap();
        bytes.push(b'\n');
        let _ = self.stdout.send(Frame::new(bytes));
    }
    fn fail(&self, id: &Value, code: i32, message: &str) {
        self.emit(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}));
    }
    fn find_owner(&mut self) {
        self.connecting = true;
        let tx = self.tx.clone();
        thread::spawn(move || {
            let _ = tx.send(Event::Connected(connect(true)));
        });
    }
    fn active(&mut self) -> Option<&mut Stream> {
        self.streams.back_mut().filter(|s| !s.retiring)
    }
    fn has_tools(&self) -> bool {
        self.waiting.iter().any(|(_, _, tool)| *tool)
            || self
                .streams
                .iter()
                .any(|s| s.pending.values().any(|p| matches!(p, Pending::Tool)))
    }
    fn dispatch(&mut self) {
        if self.connecting || self.waiting.is_empty() {
            return;
        }
        // A subscription can wait for the first tool without starting an owner.
        if !self.waiting.iter().any(|(_, _, tool)| *tool) {
            return;
        }
        if self.active().is_none() && !matches!(self.ready, Some(Endpoint::Unscoped(_))) {
            if let Some(Endpoint::Owner(mut socket, pid)) = self.ready.take() {
                if owner_exited(pid) {
                    return self.find_owner();
                }
                self.connecting = true;
                let tx = self.tx.clone();
                let opening = self.opening.clone();
                thread::spawn(move || {
                    let result = opening
                        .replay(&mut socket)
                        .map(|_| (socket, pid))
                        .map_err(|_| Error::other(OPEN_FAILED));
                    let _ = tx.send(Event::Opened(result));
                });
                return;
            }
            return self.find_owner();
        }
        for (_, frame, _) in std::mem::take(&mut self.waiting) {
            self.request(frame);
        }
    }
    fn disconnect(&mut self, epoch: u64) {
        if let Some(index) = self.streams.iter().position(|s| s.epoch == epoch) {
            let s = self.streams.remove(index).unwrap();
            let _ = s.socket.shutdown(Shutdown::Both);
            for id in s.pending.keys() {
                self.fail(id, -32603, LOST);
            }
        }
    }
    fn request(&mut self, mut frame: Frame) {
        let fields: Fields = match serde_json::from_slice(&frame.0) {
            Ok(v) => v,
            Err(_) => {
                if serde_json::from_slice::<&RawValue>(&frame.0).is_err() {
                    self.fail(&Value::Null, -32700, "Parse error");
                }
                return;
            }
        };
        if field(&fields, "jsonrpc") != "2.0" {
            return;
        }
        let method = field(&fields, "method");
        let method = method.as_str().unwrap_or_default();
        let id = id_of(&fields);
        if fields.contains_key("id") && id.is_none() {
            return;
        }
        if method == "notifications/cancelled" && id.is_none() {
            let mut params = field(&fields, "params");
            let Some(target) = &params.get_mut("requestId").and_then(|v| rpc_id(v.take())) else {
                return;
            };
            if let Some(i) = self.waiting.iter().position(|(key, ..)| key.as_ref() == Some(target)) {
                self.waiting.remove(i);
                return self.fail(target, -32603, "MCP tool call was cancelled.");
            }
            if let Some(s) = self.streams.iter().find(|s| s.pending.contains_key(target)) {
                let _ = s.writer.send(frame);
            }
            return;
        }
        let online = self.active().is_some();
        if !online && method == "notifications/initialized" && id.is_none() {
            self.opening.initialized = Some(json!({"jsonrpc":"2.0","method":method}));
            return;
        }
        let mut log = None;
        if let Some(id) = &id {
            let params = fields
                .get("params")
                .and_then(|v| serde_json::from_str::<Fields>(v.get()).ok())
                .unwrap_or_default();
            let meta = params
                .get("_meta")
                .and_then(|v| serde_json::from_str::<Fields>(v.get()).ok())
                .unwrap_or_default();
            let revision = field(&meta, "io.modelcontextprotocol/protocolVersion");
            let modern = revision.is_string();
            let valid = !modern
                || (self.startup["modern"]["hello"]["supportedVersions"][0] == revision
                    && field(&meta, "io.modelcontextprotocol/clientCapabilities").is_object());
            if !online && !valid {
                let supported = &self.startup["modern"]["hello"]["supportedVersions"];
                if supported[0] != revision {
                    return self.emit(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32022,
                        "message":format!("Unsupported protocol version: {}", revision.as_str().unwrap_or_default()),
                        "data":{"supported":supported,"requested":revision}}}));
                }
                return self.fail(id, -32602, "Invalid client capabilities");
            }
            let era = if modern { "modern" } else { "legacy" };
            let result = match method {
                "ping" if valid && !modern => Some(json!({})),
                "ping" if valid => return self.fail(id, -32601, "Method not found"),
                "tools/list" if valid => Some(self.startup[era]["list"].clone()),
                "initialize" | "server/discover" if !online && valid => {
                    let p = field(&fields, "params");
                    let version = &p["protocolVersion"];
                    let legacy = method == "initialize"
                        && !modern
                        && p["clientInfo"]["name"].is_string()
                        && p["clientInfo"]["version"].is_string()
                        && p["capabilities"].is_object()
                        && version.is_string();
                    if legacy || (method == "server/discover" && modern && p.is_object()) {
                        let mut reply = self.startup[era]["hello"].clone();
                        if legacy && self.startup["versions"].as_array().is_some_and(|v| v.contains(version)) {
                            reply["protocolVersion"] = version.clone();
                        }
                        self.opening.hello = Some(json!({"jsonrpc":"2.0","id":0,"method":method,"params":p}));
                        Some(reply)
                    } else {
                        None
                    }
                }
                "logging/setLevel" if !modern => {
                    let level = field(&params, "level");
                    if matches!(
                        level.as_str(),
                        Some("debug" | "info" | "notice" | "warning" | "error" | "critical" | "alert" | "emergency")
                    ) {
                        log = Some(json!({"jsonrpc":"2.0","id":0,"method":method,"params":{"level":level}}));
                    }
                    if !online && log.is_some() {
                        self.opening.logging = log.take();
                        Some(json!({}))
                    } else {
                        None
                    }
                }
                _ => None,
            };
            if let Some(result) = result {
                return self.emit(json!({"jsonrpc":"2.0","id":id,"result":result}));
            }
            if !online && !matches!(method, "tools/call" | "subscriptions/listen") {
                return match method {
                    "initialize" => self.fail(id, -32603, "Invalid initialization parameters"),
                    "logging/setLevel" | "server/discover" => self.fail(id, -32602, "Invalid parameters"),
                    _ => self.fail(id, -32601, "Method not found"),
                };
            }
            if let Some(Endpoint::Unscoped(reason)) = &self.ready {
                if method != "tools/call" {
                    return self.fail(id, -32601, "Method not found");
                }
                let mut result = json!({"isError":true,"content":[{"type":"text","text":reason}]});
                if modern {
                    for key in ["resultType", "ttlMs", "cacheScope", "_meta"] {
                        result[key] = self.startup[era]["list"][key].clone();
                    }
                }
                return self.emit(json!({"jsonrpc":"2.0","id":id,"result":result}));
            }
        }
        if self
            .active()
            .is_some_and(|s| s.pending.is_empty() && owner_exited(s.pid))
        {
            self.disconnect(self.epoch);
        }
        if !online && id.is_none() {
            return;
        }
        let tool = method == "tools/call" && id.is_some();
        let Some(stream) = self.active() else {
            if !matches!(self.ready, Some(Endpoint::Unscoped(_))) {
                self.waiting.push((id, frame, tool));
            }
            return;
        };
        if let Some(id) = id.filter(|_| !method.is_empty()) {
            if tool {
                // Private blank-line probes cannot collide with a client id. Their
                // echoes arrive in stream order, not in tool completion order.
                frame.0.insert(0, b'\n');
                stream.handoffs.push_back((id.clone(), Instant::now()));
                stream.pending.insert(id, Pending::Tool);
            } else {
                stream.pending.insert(id, Pending::Other(log));
            }
        }
        if stream.writer.send(frame).is_err() {
            self.disconnect(self.epoch);
        }
    }
    fn reply(&mut self, epoch: u64, frame: Frame) {
        let Some(s) = self.streams.iter_mut().find(|s| s.epoch == epoch) else {
            return;
        };
        if frame.0 == b"\n" {
            s.handoffs.pop_front();
            s.expired = s.expired.saturating_sub(1);
            return;
        }
        if frame.0 == b"\r\n" {
            s.retiring = true;
            return;
        }
        if let Ok(msg) = serde_json::from_slice::<Fields>(&frame.0) {
            if let (Some(method), Some(params)) = (msg.get("method"), msg.get("params")) {
                let log = method.get() == "\"notifications/message\"";
                if epoch > 1 && log && params.get().contains("warming the first tool call") {
                    return;
                }
            }
            if !msg.contains_key("method") {
                if let Some(id) = id_of(&msg) {
                    let Some(pending) = s.pending.remove(&id) else {
                        return; // Already failed this handoff. Never deliver a second reply.
                    };
                    if let Pending::Other(Some(log)) = pending {
                        if msg.contains_key("result") {
                            self.opening.logging = Some(log);
                        }
                    }
                }
            }
        }
        let _ = self.stdout.send(frame);
    }
    fn tick(&mut self) {
        while let Some(s) = self.streams.iter_mut().find(|s| {
            s.handoffs
                .get(s.expired)
                .is_some_and(|(_, sent)| sent.elapsed() >= HANDOFF)
        }) {
            let id = s.handoffs[s.expired].0.clone();
            s.expired += 1;
            s.retiring = true;
            s.pending.remove(&id);
            let cancel = json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id}});
            let _ = s.writer.send(Frame::new(format!("{cancel}\n").into_bytes()));
            self.fail(&id, -32603, UNCONFIRMED);
        }
        // Drop the sender to flush cancellations before FIN. Never retain two
        // retired streams: an open subscription can otherwise last forever.
        self.streams.retain(|s| !s.retiring || !s.pending.is_empty());
        if self.streams.len() == 2 && self.streams[1].retiring {
            self.disconnect(self.streams[0].epoch);
        }
    }
}

#[cfg(windows)]
fn owner_exited(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, STILL_ACTIVE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };
    // SAFETY: the handle is local, checked before use and closed once.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return io::Error::last_os_error().raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32);
        }
        // TerminateProcess publishes the exit code before the wait handle signals.
        let mut status = 0;
        let exiting = GetExitCodeProcess(handle, &mut status) != 0 && status != STILL_ACTIVE as u32;
        let done = WaitForSingleObject(handle, 0) == WAIT_OBJECT_0 || exiting;
        CloseHandle(handle);
        done
    }
}
#[cfg(unix)]
fn owner_exited(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    const ESRCH: i32 = 3;
    // SAFETY: POSIX signal zero checks existence without delivering a signal.
    let is_missing = unsafe { kill(pid as i32, 0) < 0 && io::Error::last_os_error().raw_os_error() == Some(ESRCH) };
    is_missing || is_zombie(pid)
}
/// In a Linux container without an init process nobody collects an owner that ended. Other systems have no such file.
#[cfg(unix)]
fn is_zombie(pid: u32) -> bool {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
    stat.rsplit(')')
        .next()
        .is_some_and(|state| state.trim_start().starts_with('Z'))
}

#[cfg(unix)]
fn watch_launcher(pid: u32) {
    // A launcher with a Node IPC channel must stay alive instead of execve.
    if pid != process::id() {
        thread::spawn(move || {
            while !owner_exited(pid) {
                thread::sleep(Duration::from_millis(300));
            }
            process::exit(0);
        });
    }
}

#[cfg(windows)]
fn watch_launcher(pid: u32) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE};
    // Do not let a grandchild keep client pipes open after the launcher exits.
    for handle in [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ] {
        // SAFETY: these borrowed standard handles stay open throughout this call.
        unsafe {
            SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
        }
    }
    thread::spawn(move || {
        // SAFETY: only wait on a valid process handle. Process exit closes it.
        unsafe {
            let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if !process.is_null() {
                WaitForSingleObject(process, INFINITE);
            }
        }
        process::exit(0);
    });
}

fn read_client(tx: Sender, idle: Duration) -> io::Result<()> {
    let last = Arc::new(Mutex::new(Instant::now()));
    if !idle.is_zero() {
        let activity = Arc::clone(&last);
        thread::spawn(move || loop {
            let remaining = idle.saturating_sub(activity.lock().unwrap().elapsed());
            if remaining.is_zero() {
                process::exit(0);
            }
            thread::sleep(remaining);
        });
    }
    let mut stdin = io::stdin().lock();
    while let Some(mut frame) = read_frame(&mut stdin, || *last.lock().unwrap() = Instant::now())? {
        if frame.is_empty() {
            continue;
        }
        Frame::wait_for_space();
        if let std::borrow::Cow::Owned(text) = String::from_utf8_lossy(&frame) {
            frame = text.into_bytes();
        }
        frame.reserve(2); // Allow the probe prefix without changing a charged Frame's capacity.
        frame.push(b'\n');
        if tx.send(Event::Client(Frame::new(frame))).is_err() {
            break;
        }
    }
    let _ = tx.send(Event::Eof);
    Ok(())
}

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args_os().collect();
    if args.len() == 2 && args[1] == "--probe" {
        println!("1:{}", env::consts::ARCH); // Wire revision and build target, before inheriting client pipes.
        return Ok(());
    }
    if args.len() < 9 {
        return Err(Error::other("Launch with codegraph mcp serve --stdio"));
    }
    watch_launcher(args[6].to_string_lossy().parse().map_err(Error::other)?);
    let idle = Duration::from_millis(args[5].to_string_lossy().parse().map_err(Error::other)?);
    let mut startup: Value = serde_json::from_slice(&std::fs::read(&args[3])?)?;
    let info: Value = serde_json::from_slice(args[7].as_encoded_bytes())?;
    startup["legacy"]["hello"]["serverInfo"] = info.clone();
    for reply in ["hello", "list"] {
        startup["modern"][reply]["_meta"]["io.modelcontextprotocol/serverInfo"] = info.clone();
    }
    let (tx, rx) = mpsc::channel();
    let (stdout, replies) = mpsc::channel::<Frame>();
    let output = thread::spawn(move || {
        let mut out = io::stdout().lock();
        for reply in replies {
            if out.write_all(&reply.0).is_err() {
                process::exit(1);
            }
        }
    });
    let mut relay = Relay {
        tx: tx.clone(),
        stdout,
        startup,
        opening: Opening::default(),
        connecting: false,
        ready: None,
        streams: VecDeque::new(),
        epoch: 0,
        waiting: Vec::new(),
    };
    thread::spawn(move || {
        if let Err(error) = read_client(tx, idle) {
            eprintln!("[codegraph] {error}");
            process::exit(1);
        }
    });
    if args[8..].iter().any(|a| a == "--warmup" || a == "--warmup-symbols") {
        relay.find_owner();
    }
    let mut eof = None;
    loop {
        let wait = eof.map_or(Duration::from_secs(1), |end: Instant| {
            DRAIN.saturating_sub(end.elapsed())
        });
        let result = match rx.recv_timeout(wait) {
            Ok(Event::Client(frame)) => {
                relay.request(frame);
                Ok(())
            }
            Ok(Event::Eof) => {
                eof = Some(Instant::now());
                Ok(())
            }
            Ok(Event::Connected(result)) => result.map(|endpoint| {
                relay.connecting = false;
                relay.ready = Some(endpoint);
            }),
            Ok(Event::Opened(result)) => result.and_then(|(socket, pid)| {
                relay.epoch += 1;
                relay
                    .streams
                    .push_back(Stream::start(socket, pid, relay.epoch, relay.tx.clone())?);
                relay.connecting = false;
                Ok(())
            }),
            Ok(Event::Reply(epoch, frame)) => {
                relay.reply(epoch, frame);
                Ok(())
            }
            Ok(Event::Closed(epoch)) => {
                relay.disconnect(epoch);
                Ok(())
            }
            _ => Ok(()),
        };
        if let Err(error) = result {
            relay.connecting = false;
            for (id, _, _) in std::mem::take(&mut relay.waiting) {
                if let Some(id) = id {
                    relay.fail(&id, -32603, &error.to_string());
                }
            }
        }
        relay.tick();
        relay.dispatch();
        if let Some(end) = eof {
            if !relay.has_tools() || end.elapsed() >= DRAIN {
                break;
            }
        }
    }
    drop(relay);
    output.join().unwrap();
    Ok(())
}
