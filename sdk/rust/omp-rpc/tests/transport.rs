//! Transport tests against a scripted server on in-memory pipes.

use std::{
	io::{BufRead, BufReader, PipeReader, PipeWriter, Write},
	sync::{
		Arc, Mutex,
		atomic::{AtomicUsize, Ordering},
		mpsc::{self, Receiver},
	},
	thread,
	time::Duration,
};

use omp_rpc::*;
use serde_json::{Map, Value, json};

const CHUNK: usize = 256 * 1024;

struct Server {
	out:   PipeWriter,
	input: BufReader<PipeReader>,
}

impl Server {
	fn send(&mut self, frame: &Value) {
		let mut line = serde_json::to_vec(frame).unwrap();
		line.push(b'\n');
		// The client may already have closed after a fatal frame.
		let _ = self.out.write_all(&line);
	}

	fn recv(&mut self) -> Value {
		let mut line = String::new();
		assert!(self.input.read_line(&mut line).unwrap() > 0, "client closed its stdin");
		serde_json::from_str(&line).unwrap()
	}

	fn respond(&mut self, request: &Value, data: Value) {
		self.send(&json!({"type": "response", "id": request["id"], "command": request["type"], "success": true, "data": data}));
	}

	fn fail(&mut self, request: &Value, error: &str, code: &str) {
		self.send(&json!({"type": "response", "id": request["id"], "command": request["type"], "success": false, "error": error, "code": code}));
	}

	fn expect(&mut self, command: &str) -> Value {
		let frame = self.recv();
		assert_eq!(frame["type"], command, "{frame}");
		frame
	}
}

fn ready_v2() -> Value {
	json!({"type": "ready", "protocolVersion": 1, "supportedProtocolVersions": [1, 2], "maxFrameBytes": 1_048_576, "maxReassembledFrameBytes": 67_108_864})
}

fn ready_v1() -> Value {
	json!({"type": "ready"})
}

fn connect(ready: Value, tools: Vec<HostTool>) -> (Client, Receiver<Event>, Server) {
	connect_with(ready, tools, Vec::new())
}

fn connect_with(
	ready: Value,
	tools: Vec<HostTool>,
	uris: Vec<HostUri>,
) -> (Client, Receiver<Event>, Server) {
	let (client_read, server_write) = std::io::pipe().unwrap();
	let (server_read, client_write) = std::io::pipe().unwrap();
	let mut server = Server { out: server_write, input: BufReader::new(server_read) };
	let names: Vec<String> = tools
		.iter()
		.map(|tool| tool.definition().name.clone())
		.collect();
	let schemes: Vec<String> = uris.iter().map(|uri| uri.scheme().to_owned()).collect();
	let options = ClientOptions {
		tools,
		uris,
		ready_timeout: Duration::from_secs(5),
		default_timeout: Duration::from_secs(5),
	};
	let handle = thread::spawn(move || Client::from_io(client_read, client_write, options));
	let negotiates = ready == ready_v2();
	server.send(&ready);
	if negotiates {
		let frame = server.expect("negotiate_protocol");
		assert_eq!(frame["protocolVersion"], 2);
		server.respond(&frame, json!({"protocolVersion": 2}));
	}
	if !names.is_empty() {
		let frame = server.expect("set_host_tools");
		server.respond(&frame, json!({"toolNames": names}));
	}
	if !schemes.is_empty() {
		let frame = server.expect("set_host_uri_schemes");
		server.respond(&frame, json!({"schemes": schemes}));
	}
	let (client, events) = handle.join().unwrap().unwrap();
	(client, events, server)
}

fn encode_base64(bytes: &[u8]) -> String {
	const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	let mut out = String::new();
	for group in bytes.chunks(3) {
		let bits = group
			.iter()
			.enumerate()
			.fold(0u32, |bits, (index, &byte)| bits | u32::from(byte) << (16 - 8 * index));
		for index in 0..4 {
			out.push(if index <= group.len() {
				ALPHABET[(bits >> (18 - 6 * index) & 0x3f) as usize] as char
			} else {
				'='
			});
		}
	}
	out
}

/// An unknown-type notification whose JSON encoding is exactly `size` bytes.
fn big_frame(size: usize) -> Vec<u8> {
	let empty = br#"{"type":"big","pad":""}"#.len();
	let frame = json!({"type": "big", "pad": "x".repeat(size - empty)});
	let bytes = serde_json::to_vec(&frame).unwrap();
	assert_eq!(bytes.len(), size);
	bytes
}

fn chunks(id: &str, bytes: &[u8]) -> Vec<Value> {
	let count = bytes.len().div_ceil(CHUNK);
	bytes
        .chunks(CHUNK)
        .enumerate()
        .map(|(index, part)| {
            json!({"type": "rpc_chunk", "chunkId": id, "index": index, "count": count, "byteLength": bytes.len(), "data": encode_base64(part)})
        })
        .collect()
}

/// Next event that is not `ready`.
fn next_event(events: &Receiver<Event>) -> Event {
	loop {
		match events.recv_timeout(Duration::from_secs(5)).expect("event") {
			Event::Notification(RpcNotification::Ready(_)) => {},
			event => return event,
		}
	}
}

/// Waits until the reader stops, then returns the error a call reports.
fn fatal_error(client: &Client, events: &Receiver<Event>) -> String {
	while events.recv_timeout(Duration::from_secs(5)).is_ok() {}
	match client.call(&GetStateCommand {}) {
		Err(Error::Protocol(message)) => message,
		other => panic!("expected a protocol error, got {other:?}"),
	}
}

// ---- chunk decoder ----

#[test]
fn chunked_frame_of_exactly_one_mib_is_reassembled() {
	let (_client, events, mut server) = connect(ready_v2(), Vec::new());
	let bytes = big_frame(1_048_576);
	for chunk in chunks("c1", &bytes) {
		server.send(&chunk);
	}
	let Event::Notification(RpcNotification::Unknown(raw)) = next_event(&events) else {
		panic!("no frame")
	};
	assert_eq!(serde_json::to_vec(&raw).unwrap(), bytes);
}

#[test]
fn larger_chunked_frame_is_reassembled() {
	let (_client, events, mut server) = connect(ready_v2(), Vec::new());
	let bytes = big_frame(1_500_001);
	let sequence = chunks("c2", &bytes);
	assert_eq!(sequence.len(), 6);
	for chunk in sequence {
		server.send(&chunk);
	}
	let Event::Notification(RpcNotification::Unknown(raw)) = next_event(&events) else {
		panic!("no frame")
	};
	assert_eq!(raw["pad"].as_str().unwrap().len(), 1_500_001 - 23);
}

#[test]
fn interleaved_chunk_sequence_is_fatal() {
	let (client, events, mut server) = connect(ready_v2(), Vec::new());
	let sequence = chunks("c1", &big_frame(1_048_576));
	server.send(&sequence[0]);
	server.send(&json!({"type": "agent_start"}));
	assert_eq!(fatal_error(&client, &events), "RPC chunk sequence was interrupted");
}

#[test]
fn other_chunk_id_inside_a_sequence_is_fatal() {
	let (client, events, mut server) = connect(ready_v2(), Vec::new());
	let bytes = big_frame(1_048_576);
	server.send(&chunks("c1", &bytes)[0]);
	server.send(&chunks("c2", &bytes)[1]);
	assert_eq!(fatal_error(&client, &events), "RPC chunk sequence mismatch");
}

#[test]
fn out_of_order_chunk_is_fatal() {
	let (client, events, mut server) = connect(ready_v2(), Vec::new());
	let sequence = chunks("c1", &big_frame(1_048_576));
	server.send(&sequence[0]);
	server.send(&sequence[2]);
	assert_eq!(fatal_error(&client, &events), "RPC chunk sequence mismatch");
}

#[test]
fn sequence_not_starting_at_zero_is_fatal() {
	let (client, events, mut server) = connect(ready_v2(), Vec::new());
	server.send(&chunks("c1", &big_frame(1_048_576))[1]);
	assert_eq!(fatal_error(&client, &events), "RPC chunk sequence must start at index 0");
}

#[test]
fn non_canonical_base64_is_fatal() {
	let (client, events, mut server) = connect(ready_v2(), Vec::new());
	let mut chunk = chunks("c1", &big_frame(1_048_576))[0].clone();
	// "Zm9=" decodes to "fo" but its canonical encoding is "Zm8=".
	chunk["data"] = json!("Zm9=");
	server.send(&chunk);
	assert_eq!(fatal_error(&client, &events), "Invalid RPC chunk data");
}

#[test]
fn oversized_chunk_payload_is_fatal() {
	let (client, events, mut server) = connect(ready_v2(), Vec::new());
	let bytes = big_frame(1_048_576);
	let chunk = json!({"type": "rpc_chunk", "chunkId": "c1", "index": 0, "count": 4, "byteLength": bytes.len(), "data": encode_base64(&bytes[..CHUNK + 1])});
	server.send(&chunk);
	assert_eq!(fatal_error(&client, &events), "RPC chunk payload exceeds the transport limit");
}

#[test]
fn invalid_chunk_metadata_is_fatal() {
	for (key, value) in [
		("index", json!(true)),
		("count", json!(1)),
		("byteLength", json!(1_048_575)),
		("count", json!(257)),
		("index", json!(0.0)),
	] {
		let (client, events, mut server) = connect(ready_v2(), Vec::new());
		let mut chunk = chunks("c1", &big_frame(1_048_576))[0].clone();
		chunk[key] = value;
		server.send(&chunk);
		assert_eq!(fatal_error(&client, &events), "Invalid RPC chunk metadata", "{key}");
	}
}

#[test]
fn chunk_before_negotiation_is_fatal() {
	let (client, events, mut server) = connect(ready_v1(), Vec::new());
	assert_eq!(client.protocol_version(), 1);
	server.send(&chunks("c1", &big_frame(1_048_576))[0]);
	assert_eq!(fatal_error(&client, &events), "RPC chunk received before protocol negotiation");
}

#[test]
fn fatal_error_fails_a_pending_call() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let probe = thread::spawn(move || {
		server.expect("get_state");
		server.send(&json!({"type": "rpc_chunk"}));
		server
	});
	let error = client.call(&GetStateCommand {}).unwrap_err();
	assert!(
		matches!(&error, Error::Protocol(message) if message == "Invalid RPC chunk metadata"),
		"{error:?}"
	);
	drop(probe.join().unwrap());
}

// ---- negotiation ----

#[test]
fn negotiates_v2_with_the_advertised_limits() {
	let (client, _events, _server) = connect(ready_v2(), Vec::new());
	assert_eq!(client.protocol_version(), 2);
}

#[test]
fn stays_on_v1_unless_limits_match_exactly() {
	for ready in [
		json!({"type": "ready", "supportedProtocolVersions": [1, 2], "maxFrameBytes": 2_097_152, "maxReassembledFrameBytes": 67_108_864}),
		json!({"type": "ready", "supportedProtocolVersions": [1, 2], "maxFrameBytes": 1_048_576}),
		json!({"type": "ready", "supportedProtocolVersions": [1], "maxFrameBytes": 1_048_576, "maxReassembledFrameBytes": 67_108_864}),
		ready_v1(),
	] {
		let (client, _events, mut server) = connect(ready, Vec::new());
		assert_eq!(client.protocol_version(), 1);
		let probe = thread::spawn(move || {
			// The first frame after ready is the caller's command, not negotiate_protocol.
			let frame = server.expect("get_last_assistant_text");
			server.respond(&frame, json!({"text": null}));
		});
		assert_eq!(client.call(&GetLastAssistantTextCommand {}).unwrap(), None);
		probe.join().unwrap();
	}
}

#[test]
fn failed_negotiation_fails_startup() {
	let (client_read, server_write) = std::io::pipe().unwrap();
	let (server_read, client_write) = std::io::pipe().unwrap();
	let mut server = Server { out: server_write, input: BufReader::new(server_read) };
	let handle =
		thread::spawn(move || Client::from_io(client_read, client_write, ClientOptions::default()));
	server.send(&ready_v2());
	let frame = server.expect("negotiate_protocol");
	server.respond(&frame, json!({"protocolVersion": 1}));
	assert!(matches!(handle.join().unwrap(), Err(Error::Protocol(_))));
}

// ---- prompt_and_wait ----

fn prompt(message: &str) -> PromptCommand {
	PromptCommand {
		message:            message.to_owned(),
		images:             None,
		streaming_behavior: None,
	}
}

fn user(text: &str) -> Value {
	json!({"role": "user", "content": text, "timestamp": 1})
}

fn assistant(text: &str) -> Value {
	json!({"role": "assistant", "content": [{"type": "thinking", "thinking": "hmm"}, {"type": "text", "text": text}], "api": "x", "provider": "p", "model": "m", "usage": {}, "stopReason": "stop", "timestamp": 2})
}

#[test]
fn prompt_wait_ends_on_its_own_result_only() {
	let (client, events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("prompt");
		assert_eq!(frame["message"], "hi");
		let id = frame["id"].clone();
		// The result may precede the acknowledgement; stale frames precede both.
		server.send(&json!({"type": "agent_end", "messages": [assistant("stale")]}));
		server.send(&json!({"type": "prompt_result", "id": "other", "agentInvoked": true, "status": "completed", "sessionSettled": false}));
		server.respond(&frame, json!({"agentInvoked": true}));
		server.send(&json!({"type": "agent_start"}));
		server.send(&json!({"type": "message_end", "message": user("hi")}));
		server.send(&json!({"type": "message_end", "message": assistant("hello")}));
		server.send(&json!({"type": "agent_end", "messages": [user("hi"), assistant("hello")]}));
		server.send(&json!({"type": "prompt_result", "id": id, "agentInvoked": true, "status": "completed", "sessionSettled": true}));
		server
	});
	let turn = client
		.prompt_and_wait(&prompt("hi"), Duration::from_secs(5))
		.unwrap();
	let _server = script.join().unwrap();
	assert_eq!(turn.events.len(), 5);
	assert!(matches!(turn.events[0], RpcAgentEvent::AgentEnd(_)));
	assert_eq!(turn.messages.len(), 2);
	assert_eq!(turn.assistant_text.as_deref(), Some("hello"));
	let result = turn.result.unwrap();
	assert_eq!(result.status, PromptStatus::Completed);
	assert!(result.session_settled);
	// Events still reach the event stream.
	let delivered = events
		.try_iter()
		.filter(|event| matches!(event, Event::Notification(RpcNotification::RpcAgentEvent(_))))
		.count();
	assert_eq!(delivered, 5);
}

#[test]
fn prompt_wait_returns_immediately_without_the_agent() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("prompt");
		server.respond(&frame, json!({"agentInvoked": false}));
		server
	});
	let turn = client
		.prompt_and_wait(&prompt("/help"), Duration::from_secs(5))
		.unwrap();
	let _server = script.join().unwrap();
	assert_eq!(turn.result, None);
	assert!(turn.events.is_empty());
	assert_eq!(turn.assistant_text, None);
}

#[test]
fn prompt_wait_fails_on_a_late_error_response() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("prompt");
		server.respond(&frame, json!({"agentInvoked": true}));
		server.fail(&frame, "model exploded", "prompt_failed");
		server
	});
	let error = client
		.prompt_and_wait(&prompt("hi"), Duration::from_secs(5))
		.unwrap_err();
	let _server = script.join().unwrap();
	assert!(
		matches!(&error, Error::Command { command, error, code } if command == "prompt" && error == "model exploded" && code.as_deref() == Some("prompt_failed")),
		"{error:?}"
	);
}

#[test]
fn prompt_wait_times_out_and_reports_closure() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("prompt");
		server.respond(&frame, json!({"agentInvoked": true}));
		server
	});
	let error = client
		.prompt_and_wait(&prompt("hi"), Duration::from_millis(200))
		.unwrap_err();
	assert!(matches!(error, Error::Timeout { .. }), "{error:?}");
	let server = script.join().unwrap();
	let script = thread::spawn(move || {
		let mut server = server;
		let frame = server.expect("prompt");
		server.respond(&frame, json!({"agentInvoked": true}));
		drop(server);
	});
	let error = client
		.prompt_and_wait(&prompt("hi"), Duration::from_secs(5))
		.unwrap_err();
	script.join().unwrap();
	assert!(matches!(error, Error::Closed), "{error:?}");
}

#[test]
fn prompt_wait_completes_a_compacted_agent_end() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("prompt");
		server.respond(&frame, json!({"agentInvoked": true}));
		server.send(&json!({"type": "message_end", "message": assistant("before the run")}));
		server.send(&json!({"type": "agent_start"}));
		server.send(&json!({"type": "message_end", "message": user("big")}));
		server.send(&json!({"type": "message_end", "message": assistant("first")}));
		server.send(&json!({"type": "message_end", "message": assistant("final")}));
		server
			.send(&json!({"type": "agent_end", "messages": [assistant("final")], "messageCount": 3}));
		server.send(&json!({"type": "prompt_result", "id": frame["id"], "agentInvoked": true, "status": "completed", "sessionSettled": true}));
		server
	});
	let turn = client
		.prompt_and_wait(&prompt("big"), Duration::from_secs(5))
		.unwrap();
	let _server = script.join().unwrap();
	let texts: Vec<Value> = turn
		.messages
		.iter()
		.map(|message| serde_json::to_value(message).unwrap())
		.collect();
	assert_eq!(texts.len(), 3);
	assert_eq!(texts[0]["content"], "big");
	assert_eq!(texts[1]["content"][1]["text"], "first");
	assert_eq!(turn.assistant_text.as_deref(), Some("final"));
}

#[test]
fn prompt_wait_rejects_an_unrecoverable_compaction() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("prompt");
		server.respond(&frame, json!({"agentInvoked": true}));
		server.send(&json!({"type": "agent_start"}));
		server.send(&json!({"type": "agent_end", "messages": [], "messageCount": 2}));
		server.send(&json!({"type": "prompt_result", "id": frame["id"], "agentInvoked": true, "status": "completed", "sessionSettled": true}));
		server
	});
	let error = client
		.prompt_and_wait(&prompt("x"), Duration::from_secs(5))
		.unwrap_err();
	let _server = script.join().unwrap();
	assert!(matches!(error, Error::Protocol(_)), "{error:?}");
}

// ---- host tools ----

fn schema() -> Map<String, Value> {
	let Value::Object(map) =
		json!({"type": "object", "properties": {"message": {"type": "string"}}})
	else {
		unreachable!()
	};
	map
}

fn echo_tool(calls: Arc<AtomicUsize>) -> HostTool {
	HostTool::new("echo", "Echo a message", schema(), move |arguments, context| {
		calls.fetch_add(1, Ordering::SeqCst);
		context.send_update("working")?;
		let message = arguments
			.get("message")
			.and_then(Value::as_str)
			.unwrap_or_default();
		Ok(format!("host:{message}").into())
	})
	.load_mode(ToolLoadMode::Essential)
}

#[test]
fn host_tool_success_with_an_update() {
	let calls = Arc::new(AtomicUsize::new(0));
	let (_client, events, mut server) = connect(ready_v2(), vec![echo_tool(Arc::clone(&calls))]);
	server.send(&json!({"type": "host_tool_call", "id": "h1", "toolCallId": "c1", "toolName": "echo", "arguments": {"message": "hi"}}));
	assert_eq!(
		server.recv(),
		json!({"type": "host_tool_update", "id": "h1", "partialResult": {"content": [{"type": "text", "text": "working"}]}})
	);
	assert_eq!(
		server.recv(),
		json!({"type": "host_tool_result", "id": "h1", "result": {"content": [{"type": "text", "text": "host:hi"}]}})
	);
	assert_eq!(calls.load(Ordering::SeqCst), 1);
	// Host tool frames are consumed by the client.
	assert!(
		events
			.try_iter()
			.all(|event| matches!(event, Event::Notification(RpcNotification::Ready(_))))
	);
}

#[test]
fn host_tool_definitions_are_registered() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("set_host_tools");
		server.respond(&frame, json!({"toolNames": ["echo"]}));
		frame
	});
	let names = client
		.set_custom_tools(vec![echo_tool(Arc::default()).label("Echo")])
		.unwrap();
	let frame = script.join().unwrap();
	assert_eq!(names, ["echo"]);
	assert_eq!(
		frame["tools"],
		json!([{"name": "echo", "description": "Echo a message", "parameters": schema(), "label": "Echo", "hidden": false, "loadMode": "essential", "readsSkillUris": false}])
	);
}

#[test]
fn unknown_host_tool_and_non_object_arguments_are_errors() {
	let (_client, _events, mut server) = connect(ready_v2(), vec![echo_tool(Arc::default())]);
	server.send(&json!({"type": "host_tool_call", "id": "h1", "toolCallId": "c1", "toolName": "nope", "arguments": {}}));
	assert_eq!(
		server.recv(),
		json!({"type": "host_tool_result", "id": "h1", "isError": true, "result": {"content": [{"type": "text", "text": "Host tool \"nope\" is not registered"}], "details": {}}})
	);
	server.send(&json!({"type": "host_tool_call", "id": "h2", "toolCallId": "c2", "toolName": "echo", "arguments": [1]}));
	assert_eq!(
		server.recv(),
		json!({"type": "host_tool_result", "id": "h2", "isError": true, "result": {"content": [{"type": "text", "text": "Host tool arguments must be an object"}], "details": {}}})
	);
}

#[test]
fn host_tool_handler_error_is_an_error_result() {
	let tool = HostTool::new("fail", "Always fails", schema(), |_, _| Err("disk on fire".into()));
	let (_client, _events, mut server) = connect(ready_v2(), vec![tool]);
	server.send(&json!({"type": "host_tool_call", "id": "h1", "toolCallId": "c1", "toolName": "fail", "arguments": {}}));
	assert_eq!(
		server.recv(),
		json!({"type": "host_tool_result", "id": "h1", "isError": true, "result": {"content": [{"type": "text", "text": "disk on fire"}], "details": {}}})
	);
}

#[test]
fn cancelled_host_tool_sends_nothing_more() {
	let (started_tx, started_rx) = mpsc::channel();
	let (finished_tx, finished_rx) = mpsc::channel();
	let started_tx = Mutex::new(started_tx);
	let finished_tx = Mutex::new(finished_tx);
	let tool = HostTool::new("slow", "Waits for cancellation", schema(), move |_, context| {
		started_tx.lock().unwrap().send(()).unwrap();
		while !context.is_cancelled() {
			thread::sleep(Duration::from_millis(5));
		}
		context.send_update("too late")?;
		finished_tx.lock().unwrap().send(()).unwrap();
		Ok("ignored".into())
	});
	let (client, _events, mut server) = connect(ready_v2(), vec![tool]);
	server.send(&json!({"type": "host_tool_call", "id": "h1", "toolCallId": "c1", "toolName": "slow", "arguments": {}}));
	started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
	server.send(&json!({"type": "host_tool_cancel", "id": "x1", "targetId": "h1"}));
	finished_rx.recv_timeout(Duration::from_secs(5)).unwrap();
	thread::sleep(Duration::from_millis(50));
	let script = thread::spawn(move || {
		// The next frame is the probe, not an update or result for the cancelled call.
		let frame = server.expect("get_last_assistant_text");
		server.respond(&frame, json!({"text": "probe"}));
	});
	assert_eq!(
		client
			.call(&GetLastAssistantTextCommand {})
			.unwrap()
			.as_deref(),
		Some("probe")
	);
	script.join().unwrap();
}

#[test]
fn tool_events_of_host_calls_are_renamed() {
	let (_client, events, mut server) = connect(ready_v2(), vec![echo_tool(Arc::default())]);
	server.send(&json!({"type": "tool_execution_start", "toolCallId": "c1", "toolName": "write"}));
	server.send(&json!({"type": "host_tool_call", "id": "h1", "toolCallId": "c1", "toolName": "echo", "arguments": {"message": "hi"}}));
	server.recv();
	server.recv();
	server.send(&json!({"type": "tool_execution_update", "toolCallId": "c1", "toolName": "write"}));
	server.send(&json!({"type": "tool_execution_end", "toolCallId": "c1", "toolName": "write"}));
	// The mapping ends with the call.
	server.send(&json!({"type": "tool_execution_end", "toolCallId": "c1", "toolName": "write"}));
	let mut names = Vec::new();
	for _ in 0..4 {
		let Event::Notification(RpcNotification::RpcAgentEvent(event)) = next_event(&events) else {
			panic!("not an event")
		};
		names.push(match event {
			RpcAgentEvent::ToolExecutionStart(event) => event.tool_name,
			RpcAgentEvent::ToolExecutionUpdate(event) => event.tool_name,
			RpcAgentEvent::ToolExecutionEnd(event) => event.tool_name,
			other => panic!("unexpected {other:?}"),
		});
	}
	assert_eq!(names, ["write", "echo", "echo", "write"]);
}

#[test]
fn dropping_the_client_cancels_host_calls() {
	let (started_tx, started_rx) = mpsc::channel();
	let (cancelled_tx, cancelled_rx) = mpsc::channel();
	let (started_tx, cancelled_tx) = (Mutex::new(started_tx), Mutex::new(cancelled_tx));
	let tool = HostTool::new("slow", "Waits", schema(), move |_, context| {
		started_tx.lock().unwrap().send(()).unwrap();
		while !context.is_cancelled() {
			thread::sleep(Duration::from_millis(5));
		}
		cancelled_tx.lock().unwrap().send(()).unwrap();
		Ok("ignored".into())
	});
	let (client, _events, mut server) = connect(ready_v2(), vec![tool]);
	server.send(&json!({"type": "host_tool_call", "id": "h1", "toolCallId": "c1", "toolName": "slow", "arguments": {}}));
	started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
	drop(client);
	cancelled_rx.recv_timeout(Duration::from_secs(5)).unwrap();
}

// ---- get_messages ----

#[test]
fn get_messages_drains_pages_with_v2() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let first = server.expect("get_messages_page");
		assert_eq!(first.get("cursor"), None);
		assert_eq!(first["limit"], 256);
		server.respond(
			&first,
			json!({"messages": [user("one")], "totalMessages": 2, "nextCursor": "k1"}),
		);
		let second = server.expect("get_messages_page");
		assert_eq!(second["cursor"], "k1");
		server.respond(&second, json!({"messages": [user("two")], "totalMessages": 2}));
	});
	assert_eq!(client.get_messages().unwrap().len(), 2);
	script.join().unwrap();
}

#[test]
fn get_messages_falls_back_on_a_stale_cursor() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let first = server.expect("get_messages_page");
		server.respond(
			&first,
			json!({"messages": [user("one")], "totalMessages": 3, "nextCursor": "k1"}),
		);
		let second = server.expect("get_messages_page");
		server.fail(&second, "RPC message cursor is stale", "stale_cursor");
		let whole = server.expect("get_messages");
		server.respond(&whole, json!({"messages": [user("one"), user("two"), user("three")]}));
	});
	assert_eq!(client.get_messages().unwrap().len(), 3);
	script.join().unwrap();
}

#[test]
fn get_messages_rejects_an_inconsistent_total() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let script = thread::spawn(move || {
		let first = server.expect("get_messages_page");
		server.respond(
			&first,
			json!({"messages": [user("one")], "totalMessages": 2, "nextCursor": "k1"}),
		);
		let second = server.expect("get_messages_page");
		server.respond(&second, json!({"messages": [user("two")], "totalMessages": 5}));
	});
	assert!(matches!(client.get_messages(), Err(Error::Protocol(_))));
	script.join().unwrap();
}

#[test]
fn get_messages_uses_the_monolithic_command_on_v1() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("get_messages");
		server.respond(&frame, json!({"messages": [user("one")]}));
	});
	assert_eq!(client.get_messages().unwrap().len(), 1);
	script.join().unwrap();
}

// ---- host URIs ----

type Writes = Arc<Mutex<Vec<(String, String)>>>;

fn notes_uri(writes: Writes) -> HostUri {
	HostUri::new(" Notes ", |url, context| {
		assert_eq!(context.url(), url);
		assert_eq!(context.operation(), HostUriOperation::Read);
		Ok(match url {
			"notes://rich" => HostUriRead {
				content:      "{}".to_owned(),
				content_type: Some(HostUriResultContentType::ApplicationJson),
				notes:        Some(vec!["cached".to_owned()]),
				immutable:    Some(true),
			},
			"notes://broken" => return Err("no such note".into()),
			_ => "note body".into(),
		})
	})
	.unwrap()
	.description("Scratch notes")
	.write(move |url, content, context| {
		assert_eq!(context.operation(), HostUriOperation::Write);
		writes
			.lock()
			.unwrap()
			.push((url.to_owned(), content.to_owned()));
		Ok(())
	})
}

fn uri_request(server: &mut Server, id: &str, operation: &str, url: &str) -> Value {
	server.send(&json!({"type": "host_uri_request", "id": id, "operation": operation, "url": url}));
	server.recv()
}

#[test]
fn host_uri_scheme_must_not_be_empty() {
	assert!(matches!(HostUri::new("  ", |_, _| Ok("x".into())), Err(Error::InvalidArgument(_))));
}

#[test]
fn host_uri_registration_payload() {
	let (client, _events, mut server) = connect(ready_v2(), Vec::new());
	let read_only = HostUri::new("docs", |_, _| Ok("x".into()))
		.unwrap()
		.immutable(true);
	let script = thread::spawn(move || {
		let frame = server.expect("set_host_uri_schemes");
		server.respond(&frame, json!({"schemes": ["notes", "docs"]}));
		frame
	});
	let schemes = client
		.set_host_uris(vec![notes_uri(Writes::default()), read_only])
		.unwrap();
	let frame = script.join().unwrap();
	assert_eq!(schemes, ["notes", "docs"]);
	assert_eq!(
		frame["schemes"],
		json!([
			{"scheme": "notes", "description": "Scratch notes", "writable": true, "immutable": false},
			{"scheme": "docs", "writable": false, "immutable": true},
		])
	);
}

#[test]
fn host_uri_reads() {
	let (_client, events, mut server) =
		connect_with(ready_v2(), Vec::new(), vec![notes_uri(Writes::default())]);
	assert_eq!(
		uri_request(&mut server, "u1", "read", "NOTES://today"),
		json!({"type": "host_uri_result", "id": "u1", "content": "note body"})
	);
	assert_eq!(
		uri_request(&mut server, "u2", "read", "notes://rich"),
		json!({"type": "host_uri_result", "id": "u2", "content": "{}", "contentType": "application/json", "notes": ["cached"], "immutable": true})
	);
	assert_eq!(
		uri_request(&mut server, "u3", "read", "notes://broken"),
		json!({"type": "host_uri_result", "id": "u3", "error": "no such note", "isError": true})
	);
	// Host URI frames are consumed by the client.
	assert!(
		events
			.try_iter()
			.all(|event| matches!(event, Event::Notification(RpcNotification::Ready(_))))
	);
}

#[test]
fn host_uri_write_passes_the_content_through() {
	let writes = Writes::default();
	let (_client, _events, mut server) =
		connect_with(ready_v2(), Vec::new(), vec![notes_uri(Arc::clone(&writes))]);
	server.send(&json!({"type": "host_uri_request", "id": "u1", "operation": "write", "url": "notes://today", "content": "hello"}));
	assert_eq!(server.recv(), json!({"type": "host_uri_result", "id": "u1"}));
	assert_eq!(
		uri_request(&mut server, "u2", "write", "notes://empty"),
		json!({"type": "host_uri_result", "id": "u2"})
	);
	assert_eq!(*writes.lock().unwrap(), [
		("notes://today".to_owned(), "hello".to_owned()),
		("notes://empty".to_owned(), String::new())
	]);
}

#[test]
fn host_uri_request_errors() {
	let read_only = HostUri::new("docs", |_, _| Ok("x".into())).unwrap();
	let (_client, _events, mut server) = connect_with(ready_v2(), Vec::new(), vec![read_only]);
	assert_eq!(
		uri_request(&mut server, "u1", "read", "other://x"),
		json!({"type": "host_uri_result", "id": "u1", "isError": true, "error": "Host URI scheme \"other://\" is not registered"})
	);
	assert_eq!(
		uri_request(&mut server, "u2", "read", "no scheme here"),
		json!({"type": "host_uri_result", "id": "u2", "isError": true, "error": "Host URI scheme \"://\" is not registered"})
	);
	assert_eq!(
		uri_request(&mut server, "u3", "write", "docs://x"),
		json!({"type": "host_uri_result", "id": "u3", "isError": true, "error": "Host URI scheme \"docs://\" was not registered with a write handler"})
	);
	assert_eq!(
		uri_request(&mut server, "u4", "delete", "docs://x"),
		json!({"type": "host_uri_result", "id": "u4", "isError": true, "error": "Unsupported host URI operation: delete"})
	);
	// Malformed requests are ignored: the next frame answers the following request.
	server
		.send(&json!({"type": "host_uri_request", "id": 5, "operation": "read", "url": "docs://x"}));
	assert_eq!(
		uri_request(&mut server, "u6", "read", "docs://x"),
		json!({"type": "host_uri_result", "id": "u6", "content": "x"})
	);
}

#[test]
fn cancelled_host_uri_request_sends_nothing() {
	let (started_tx, started_rx) = mpsc::channel();
	let (finished_tx, finished_rx) = mpsc::channel();
	let (started_tx, finished_tx) = (Mutex::new(started_tx), Mutex::new(finished_tx));
	let slow = HostUri::new("slow", move |_, context| {
		started_tx.lock().unwrap().send(()).unwrap();
		while !context.is_cancelled() {
			thread::sleep(Duration::from_millis(5));
		}
		finished_tx.lock().unwrap().send(()).unwrap();
		Ok("ignored".into())
	})
	.unwrap();
	let (client, _events, mut server) = connect_with(ready_v2(), Vec::new(), vec![slow]);
	server.send(
		&json!({"type": "host_uri_request", "id": "u1", "operation": "read", "url": "slow://x"}),
	);
	started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
	server.send(&json!({"type": "host_uri_cancel", "id": "x1", "targetId": "u1"}));
	finished_rx.recv_timeout(Duration::from_secs(5)).unwrap();
	thread::sleep(Duration::from_millis(50));
	let script = thread::spawn(move || {
		let frame = server.expect("get_last_assistant_text");
		server.respond(&frame, json!({"text": "probe"}));
	});
	assert_eq!(
		client
			.call(&GetLastAssistantTextCommand {})
			.unwrap()
			.as_deref(),
		Some("probe")
	);
	script.join().unwrap();
}

// ---- writer thread, closing, and teardown ----

const BIG: usize = 1024 * 1024;

/// A 1 MiB host frame: a peer that does not read blocks the writer on it.
fn big_ui_response() -> RpcInbound {
	RpcInbound::ExtensionUiResponse(ExtensionUiResponse::ValueUiResponse(ValueUiResponse {
		id:    "ui".to_owned(),
		value: "v".repeat(BIG),
	}))
}

/// Runs `body` on a thread; fails the test when it does not finish in time.
fn within<T: Send + 'static>(limit: Duration, body: impl FnOnce() -> T + Send + 'static) -> T {
	let (done_tx, done_rx) = mpsc::channel();
	thread::spawn(move || {
		let _ = done_tx.send(body());
	});
	done_rx.recv_timeout(limit).expect("did not finish in time")
}

fn write_line(out: &mut PipeWriter, frame: &Value) {
	let mut line = serde_json::to_vec(frame).unwrap();
	line.push(b'\n');
	out.write_all(&line).unwrap();
}

/// Forwards every line the client writes to a channel.
fn forward(input: BufReader<PipeReader>) -> Receiver<Value> {
	let (tx, rx) = mpsc::channel();
	thread::spawn(move || {
		for line in input.lines() {
			let Ok(line) = line else { return };
			if tx.send(serde_json::from_str(&line).unwrap()).is_err() {
				return;
			}
		}
	});
	rx
}

#[test]
fn drop_does_not_wait_for_a_blocked_write() {
	// The server never reads its stdin, so the writer blocks on the first frame.
	let (client, _events, _server) = connect(ready_v2(), Vec::new());
	within(Duration::from_secs(5), move || {
		client.send(&big_ui_response()).unwrap();
		client.send(&big_ui_response()).unwrap();
		thread::sleep(Duration::from_millis(50));
		drop(client);
	});
}

#[test]
fn call_deadline_covers_a_blocked_write() {
	let (mut client, _events, _server) = connect(ready_v2(), Vec::new());
	client.set_default_timeout(Duration::from_millis(300));
	let error = within(Duration::from_secs(5), move || {
		client.send(&big_ui_response()).unwrap();
		client.call(&GetStateCommand {}).unwrap_err()
	});
	assert!(matches!(&error, Error::Timeout { command } if command == "get_state"), "{error:?}");
}

#[test]
fn cancel_suppresses_a_queued_reply() {
	let (handled_tx, handled_rx) = mpsc::channel();
	let handled_tx = Mutex::new(handled_tx);
	let quick = HostTool::new("quick", "Answers at once", schema(), move |_, _| {
		handled_tx.lock().unwrap().send(()).unwrap();
		Ok("too late".into())
	});
	let (client, _events, mut server) = connect(ready_v2(), vec![quick]);
	// Block the writer so the reply waits in the queue.
	client.send(&big_ui_response()).unwrap();
	server.send(&json!({"type": "host_tool_call", "id": "h1", "toolCallId": "c1", "toolName": "quick", "arguments": {}}));
	handled_rx.recv_timeout(Duration::from_secs(5)).unwrap();
	thread::sleep(Duration::from_millis(50));
	server.send(&json!({"type": "host_tool_cancel", "id": "x1", "targetId": "h1"}));
	thread::sleep(Duration::from_millis(50));
	let script = thread::spawn(move || {
		assert_eq!(server.recv()["type"], "extension_ui_response");
		// The queued result was dropped: the next frame is the probe.
		let frame = server.expect("get_last_assistant_text");
		server.respond(&frame, json!({"text": "probe"}));
	});
	assert_eq!(
		client
			.call(&GetLastAssistantTextCommand {})
			.unwrap()
			.as_deref(),
		Some("probe")
	);
	script.join().unwrap();
}

#[test]
fn dropped_client_ignores_host_requests() {
	let calls = Arc::new(AtomicUsize::new(0));
	let (client, _events, mut server) = connect(ready_v2(), vec![echo_tool(Arc::clone(&calls))]);
	drop(client);
	server.send(&json!({"type": "host_tool_call", "id": "h1", "toolCallId": "c1", "toolName": "echo", "arguments": {"message": "hi"}}));
	// The client closed its side: the server sees EOF, not a result.
	let mut line = String::new();
	assert_eq!(server.input.read_line(&mut line).unwrap(), 0, "{line}");
	thread::sleep(Duration::from_millis(100));
	assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[test]
fn fatal_error_closes_the_write_side() {
	let (client, events, mut server) = connect(ready_v2(), Vec::new());
	server.out.write_all(b"not json\n").unwrap();
	while events.recv_timeout(Duration::from_secs(5)).is_ok() {}
	let error = client.send(&big_ui_response()).unwrap_err();
	assert!(
		matches!(&error, Error::Protocol(message) if message.starts_with("Failed to decode RPC output")),
		"{error:?}"
	);
	assert!(matches!(client.call(&GetStateCommand {}), Err(Error::Protocol(_))));
	let mut line = String::new();
	assert_eq!(server.input.read_line(&mut line).unwrap(), 0, "{line}");
}

#[test]
fn host_registrations_are_serialized() {
	let (client, _events, server) = connect(ready_v2(), Vec::new());
	let Server { mut out, input } = server;
	let lines = forward(input);
	let client = Arc::new(client);
	let tool = |name: &str| HostTool::new(name, "A tool", schema(), |_, _| Ok("ok".into()));
	let first = {
		let client = Arc::clone(&client);
		let tools = vec![tool("a")];
		thread::spawn(move || client.set_custom_tools(tools))
	};
	let request_a = lines.recv_timeout(Duration::from_secs(5)).unwrap();
	assert_eq!(request_a["tools"][0]["name"], "a");
	let second = {
		let client = Arc::clone(&client);
		let tools = vec![tool("b")];
		thread::spawn(move || client.set_custom_tools(tools))
	};
	// The second replacement waits until the first registration completes.
	assert!(lines.recv_timeout(Duration::from_millis(200)).is_err());
	let respond = |out: &mut PipeWriter, request: &Value, names: Value| {
		write_line(
			out,
			&json!({"type": "response", "id": request["id"], "command": "set_host_tools", "success": true, "data": {"toolNames": names}}),
		);
	};
	respond(&mut out, &request_a, json!(["a"]));
	let request_b = lines.recv_timeout(Duration::from_secs(5)).unwrap();
	assert_eq!(request_b["tools"][0]["name"], "b");
	respond(&mut out, &request_b, json!(["b"]));
	assert_eq!(first.join().unwrap().unwrap(), ["a"]);
	assert_eq!(second.join().unwrap().unwrap(), ["b"]);
	// The client dispatches to what the server registered last.
	write_line(
		&mut out,
		&json!({"type": "host_tool_call", "id": "h1", "toolCallId": "c1", "toolName": "b", "arguments": {}}),
	);
	let result = lines.recv_timeout(Duration::from_secs(5)).unwrap();
	assert_eq!(
		result,
		json!({"type": "host_tool_result", "id": "h1", "result": {"content": [{"type": "text", "text": "ok"}]}})
	);
}

#[cfg(unix)]
fn process_alive(pid: libc::pid_t) -> bool {
	// SAFETY: signal 0 only probes for the process.
	unsafe { libc::kill(pid, 0) == 0 }
}

/// Spawns a server whose leader and background child both ignore SIGTERM;
/// returns the client and the two pids.
#[cfg(unix)]
fn spawn_stubborn_group(name: &str) -> (Client, libc::pid_t, libc::pid_t) {
	let pid_file = std::env::temp_dir().join(format!("omp-rpc-{name}-{}", std::process::id()));
	let _ = std::fs::remove_file(&pid_file);
	// The leader neither reads stdin nor obeys SIGTERM, so teardown must escalate.
	let script = r#"trap "" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$0"; printf '{"type":"ready"}\n'; exec sleep 60"#;
	let mut process = std::process::Command::new("sh");
	process.arg("-c").arg(script).arg(&pid_file);
	let (client, _events) = Client::spawn(process, ClientOptions::default()).unwrap();
	let background = std::fs::read_to_string(&pid_file)
		.unwrap()
		.trim()
		.parse()
		.unwrap();
	let _ = std::fs::remove_file(&pid_file);
	let leader = libc::pid_t::try_from(client.pid().unwrap()).unwrap();
	assert!(process_alive(leader) && process_alive(background));
	(client, leader, background)
}

#[cfg(unix)]
fn assert_gone(pids: [libc::pid_t; 2]) {
	let deadline = std::time::Instant::now() + Duration::from_secs(3);
	for pid in pids {
		while process_alive(pid) {
			assert!(std::time::Instant::now() < deadline, "process {pid} survived teardown");
			thread::sleep(Duration::from_millis(20));
		}
	}
}

#[cfg(unix)]
#[test]
fn close_kills_the_process_group() {
	let (client, leader, background) = spawn_stubborn_group("close");
	within(Duration::from_secs(5), move || client.close()).unwrap();
	assert_gone([leader, background]);
}

#[cfg(unix)]
#[test]
fn drop_kills_the_process_group() {
	let (client, leader, background) = spawn_stubborn_group("drop");
	within(Duration::from_secs(5), move || drop(client));
	assert_gone([leader, background]);
}

// ---- responses ----

// If this regresses, a command whose response frame does not decode waits out
// its whole deadline instead of failing at once.
#[test]
fn a_response_that_cannot_be_decoded_fails_its_call_at_once() {
	let (mut client, _events, mut server) = connect(ready_v2(), Vec::new());
	client.set_default_timeout(Duration::from_secs(10));
	let script = thread::spawn(move || {
		let frame = server.expect("get_state");
		server.send(
			&json!({"type": "response", "id": frame["id"], "command": "get_state", "success": "yes"}),
		);
		let frame = server.expect("get_last_assistant_text");
		server.respond(&frame, json!({"text": "still serving"}));
		server
	});
	let started = std::time::Instant::now();
	let error = client.call(&GetStateCommand {}).unwrap_err();
	assert!(matches!(error, Error::Json(_)), "{error:?}");
	assert!(started.elapsed() < Duration::from_secs(5), "failed after {:?}", started.elapsed());
	// The client still serves calls.
	assert_eq!(
		client
			.call(&GetLastAssistantTextCommand {})
			.unwrap()
			.as_deref(),
		Some("still serving")
	);
	drop(script.join().unwrap());
}

// If this regresses, a late response whose `data` is `null` reaches the event
// receiver as `Some(Value::Null)` instead of the `None` serde decodes it to.
#[test]
fn a_late_response_with_null_data_carries_no_data() {
	let (_client, events, mut server) = connect(ready_v2(), Vec::new());
	server.send(
		&json!({"type": "response", "id": "late", "command": "get_state", "success": true, "data": null}),
	);
	match next_event(&events) {
		Event::UnmatchedResponse(response) => assert_eq!(response.data, None),
		other => panic!("expected the late response, got {other:?}"),
	}
}

// If this regresses, a late `get_tree` answer of a long session reaches the
// event receiver whole, and dropping the event overflows the stack and aborts
// the process.
#[test]
fn a_late_response_deeper_than_serde_json_reads_arrives_without_its_data() {
	let (_client, events, mut server) = connect(ready_v2(), Vec::new());
	let depth = 100_000;
	let line = format!(
		r#"{{"type":"response","id":"late","command":"get_tree","success":true,"data":{{"tree":{}{}}}}}"#,
		"[".repeat(depth),
		"]".repeat(depth)
	);
	server
		.out
		.write_all(format!("{line}\n").as_bytes())
		.unwrap();
	// A failure neither prints nor drops a value this deep: either would abort
	// the test process.
	match next_event(&events) {
		Event::UnmatchedResponse(mut response) => {
			assert_eq!(response.command, "get_tree");
			if let Some(data) = response.data.take() {
				std::mem::forget(data);
				panic!("the late response kept its data");
			}
		},
		other => {
			std::mem::forget(other);
			panic!("expected the late response");
		},
	}
}

// If this regresses, a frame other than a response that nests deeper than
// `serde_json` reads is copied by recursion as it decodes, which overflows the
// reader thread's stack and aborts the process, instead of closing the client
// with the protocol error it gave before.
#[test]
fn a_frame_deeper_than_serde_json_reads_closes_the_client() {
	let (client, events, mut server) = connect(ready_v2(), Vec::new());
	let depth = 100_000;
	let line = format!(r#"{{"type":"deep","pad":{}{}}}"#, "[".repeat(depth), "]".repeat(depth));
	server
		.out
		.write_all(format!("{line}\n").as_bytes())
		.unwrap();
	let error = fatal_error(&client, &events);
	assert!(error.starts_with("Failed to decode RPC output: "), "{error}");
}

// If this regresses, an answer other than `get_tree` nested deeper than
// `serde_json` reads (a `get_messages` answer holding a deeply nested tool
// result) is decoded by recursion, which overflows the stack and aborts the
// process, instead of closing the client with the protocol error it gave
// before.
#[test]
fn a_deep_get_messages_answer_closes_the_client() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("get_messages");
		let depth = 100_000;
		let deep = format!("{}{}", "[".repeat(depth), "]".repeat(depth));
		let line = format!(
			r#"{{"type":"response","id":{},"command":"get_messages","success":true,"data":{{"messages":{deep}}}}}"#,
			frame["id"]
		);
		server
			.out
			.write_all(format!("{line}\n").as_bytes())
			.unwrap();
		server
	});
	let error = client.call(&GetMessagesCommand {}).unwrap_err();
	assert!(
		matches!(&error, Error::Protocol(message) if message.starts_with("Failed to decode RPC output: ")),
		"{error:?}"
	);
	drop(script.join().unwrap());
}

// If this regresses, a `get_tree` answer whose envelope does not decode reaches
// the event receiver with its deep `data`, and dropping the event overflows the
// stack and aborts the process.
#[test]
fn a_deep_get_tree_answer_that_does_not_decode_arrives_without_its_data() {
	let (_client, events, mut server) = connect(ready_v1(), Vec::new());
	let depth = 100_000;
	let line = format!(
		r#"{{"type":"response","id":"late","command":"get_tree","success":"yes","data":{{"tree":{}{}}}}}"#,
		"[".repeat(depth),
		"]".repeat(depth)
	);
	server
		.out
		.write_all(format!("{line}\n").as_bytes())
		.unwrap();
	// A failure neither prints nor drops a value this deep: either would abort
	// the test process.
	match next_event(&events) {
		Event::Undecodable { mut raw, .. } => {
			assert_eq!(raw["command"], "get_tree");
			if let Some(data) = raw
				.as_object_mut()
				.and_then(|members| members.remove("data"))
			{
				std::mem::forget(data);
				panic!("the undecodable answer kept its data");
			}
		},
		other => {
			std::mem::forget(other);
			panic!("expected the undecodable answer");
		},
	}
}

// If this regresses, a `get_tree` answer that nests deeper than `serde_json`
// reads outside its `tree` (any member the parse refuses at that depth: a
// `leafId`, an unknown member, a `data` array, a member a later duplicate
// replaces) is decoded or dropped by recursion, which overflows a thread's
// stack and aborts the process, instead of closing the client with the
// protocol error it gave before.
#[test]
fn a_get_tree_answer_deep_outside_its_tree_closes_the_client() {
	let depth = 100_000;
	let deep = format!("{}{}", "[".repeat(depth), "]".repeat(depth));
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let script = thread::spawn(move || {
		let frame = server.expect("get_tree");
		let line = format!(
			r#"{{"type":"response","id":{},"command":"get_tree","success":true,"data":{{"tree":[],"leafId":{deep}}}}}"#,
			frame["id"]
		);
		server
			.out
			.write_all(format!("{line}\n").as_bytes())
			.unwrap();
		server
	});
	let error = client.call(&GetTreeCommand {}).unwrap_err();
	assert!(
		matches!(&error, Error::Protocol(message) if message.starts_with("Failed to decode RPC output: ")),
		"{error:?}"
	);
	drop(script.join().unwrap());
}

// If this regresses, `get_tree` on a long session (each entry two levels under
// its parent) closes the client, or the tree it returns overflows the stack
// and aborts the process when it is dropped.
#[test]
fn a_get_tree_answer_of_any_depth_decodes_and_drops() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let entries = 100_000;
	let script = thread::spawn(move || {
		let frame = server.expect("get_tree");
		let mut line = format!(
			r#"{{"type":"response","id":{},"command":"get_tree","success":true,"data":{{"tree":["#,
			frame["id"]
		);
		for index in 0..entries {
			line.push_str(&format!(r#"{{"entry":{{"id":"e{index}"}},"children":["#));
		}
		line.push_str(&"]}".repeat(entries));
		line.push_str(&format!(r#"],"leafId":"e{}"}}}}"#, entries - 1));
		line.push('\n');
		server.out.write_all(line.as_bytes()).unwrap();
		server
	});
	let result = client.call(&GetTreeCommand {}).unwrap();
	assert_eq!(result.leaf_id.as_deref(), Some(format!("e{}", entries - 1).as_str()));
	let mut depth = 0;
	let mut next = result.tree.first();
	while let Some(node) = next {
		assert_eq!(node["entry"]["id"], format!("e{depth}"));
		depth += 1;
		next = node
			.get("children")
			.and_then(Value::as_array)
			.and_then(|children| children.first())
			.and_then(Value::as_object);
	}
	assert_eq!(depth, entries);
	drop(result);
	drop(script.join().unwrap());
}

fn user_entry(id: &str, parent: Option<&str>, text: &str) -> Value {
	json!({"type": "message", "id": id, "parentId": parent, "timestamp": "t", "message": user(text)})
}

fn tool_result_entry(id: &str, parent: &str, text: &str) -> Value {
	json!({"type": "message", "id": id, "parentId": parent, "timestamp": "t", "message": {"role": "toolResult", "toolCallId": "c1", "toolName": "bash", "content": [{"type": "text", "text": text}], "isError": false, "timestamp": 3}})
}

fn patch_record(id: &str, parent: &str, patches: Value) -> Value {
	json!({"type": "custom", "customType": "entry_patch", "id": id, "parentId": parent, "timestamp": "t", "data": {"patches": patches}})
}

fn prune_record(id: &str, parent: &str, entry_id: &str) -> Value {
	json!({"type": "custom", "customType": "tool_result_prune", "id": id, "parentId": parent, "timestamp": "t", "data": {"results": [{"entryId": entry_id, "notice": "prune notice", "prunedAt": 10}]}})
}

/// A `get_subagent_messages` answer as the server's reader gives one: the
/// window's entries, and the messages of its message entries.
fn subagent_reply(file: &str, from_byte: i64, next_byte: i64, entries: Vec<Value>) -> Value {
	let messages: Vec<Value> = entries
		.iter()
		.filter(|entry| entry["type"] == "message")
		.map(|entry| entry["message"].clone())
		.collect();
	json!({"sessionFile": file, "fromByte": from_byte, "nextByte": next_byte, "reset": false, "entries": entries, "messages": messages})
}

#[test]
fn get_subagent_messages_keeps_the_projected_reset_messages() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let script = thread::spawn(move || {
		let request = server.expect("get_subagent_messages");
		assert_eq!(request["fromByte"], 100);
		assert_eq!(request["projectionRevision"], "");
		let held = json!({
			"type": "custom_message", "customType": "withheld_entry", "id": "held",
			"parentId": null, "timestamp": "t", "content": "held is withheld", "display": true
		});
		let mut reply = subagent_reply("/s.jsonl", 0, 175, vec![
			held,
			user_entry("visible", Some("held"), "visible neighbor"),
		]);
		reply["reset"] = json!(true);
		reply["projectionRevision"] = json!("conflict");
		reply["messages"].as_array_mut().unwrap().insert(
			0,
			json!({
				"role": "custom", "customType": "withheld_entry", "content": "held is withheld",
				"timestamp": 1, "display": true
			}),
		);
		server.respond(&request, reply);
		server
	});
	let read = client
		.get_subagent_messages(&GetSubagentMessagesCommand {
			session_file: Some("/s.jsonl".into()),
			from_byte: Some(100),
			projection_revision: Some(String::new()),
			..GetSubagentMessagesCommand::default()
		})
		.unwrap();
	drop(script.join().unwrap());

	assert!(read.reply.reset);
	assert_eq!(read.reply.projection_revision.as_deref(), Some("conflict"));
	assert_eq!(read.reply.entries[0]["id"], "held");
	let messages = serde_json::to_value(&read.reply.messages).unwrap();
	assert!(
		messages
			.as_array()
			.unwrap()
			.iter()
			.any(|message| message["content"] == "visible neighbor")
	);
	assert_eq!(messages[0]["customType"], "withheld_entry");
}

fn ids_and_parents(entries: &[Map<String, Value>]) -> Vec<(Value, Value)> {
	entries
		.iter()
		.map(|entry| (entry["id"].clone(), entry["parentId"].clone()))
		.collect()
}

// A subagent transcript is read in windows: a record that an elide pass
// appends lands in a later window than the tool result it shortens. If this
// regresses, a host polling the transcript keeps the heavy result, and lists
// the record as an entry.
#[test]
fn get_subagent_messages_returns_the_patch_of_a_later_record() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let elide =
		json!([{"entryId": "t1", "message": {"content": [{"type": "text", "text": "elided"}]}}]);
	let script = thread::spawn(move || {
		let first = server.expect("get_subagent_messages");
		server.respond(
			&first,
			subagent_reply("/s.jsonl", 0, 100, vec![
				user_entry("u1", None, "list"),
				tool_result_entry("t1", "u1", "heavy"),
			]),
		);
		let second = server.expect("get_subagent_messages");
		assert_eq!(second["fromByte"], 100);
		let window = vec![patch_record("p1", "t1", elide), user_entry("u2", Some("p1"), "thanks")];
		server.respond(&second, subagent_reply("/s.jsonl", 100, 200, window.clone()));
		// Control: the same transcript with the field written inline.
		let inline = server.expect("get_subagent_messages");
		server.respond(
			&inline,
			subagent_reply("/inline.jsonl", 0, 200, vec![
				user_entry("u1", None, "list"),
				tool_result_entry("t1", "u1", "elided"),
				user_entry("u2", Some("t1"), "thanks"),
			]),
		);
		let raw = server.expect("get_subagent_messages");
		server.respond(&raw, subagent_reply("/s.jsonl", 100, 200, window));
		server
	});
	let command = |file: &str, from_byte| GetSubagentMessagesCommand {
		subagent_id: None,
		session_file: Some(file.to_owned()),
		from_byte,
		..GetSubagentMessagesCommand::default()
	};
	let mut first = client
		.get_subagent_messages(&command("/s.jsonl", None))
		.unwrap();
	let second = client
		.get_subagent_messages(&command("/s.jsonl", Some(first.reply.next_byte)))
		.unwrap();
	let inline = client
		.get_subagent_messages(&command("/inline.jsonl", None))
		.unwrap();
	let raw = client.call(&command("/s.jsonl", Some(100))).unwrap();
	drop(script.join().unwrap());
	// What a caller that holds the earlier entries does with the patches.
	for patch in &second.entry_patches {
		let id = entry_patches::patch_entry_id(patch);
		if let Some(target) = first
			.reply
			.entries
			.iter_mut()
			.find(|entry| entry["id"] == id)
			&& entry_patches::entry_accepts_patch(target, patch)
		{
			entry_patches::set_patched_fields(target, patch);
		}
	}

	assert_eq!(ids_and_parents(&second.reply.entries), [(json!("u2"), json!("t1"))]);
	assert_eq!(second.reply.messages.len(), 1);
	assert_eq!(
		second
			.entry_patches
			.iter()
			.map(|patch| Value::Object(patch.clone()))
			.collect::<Vec<_>>(),
		[json!({"entryId": "t1", "message": {"content": [{"type": "text", "text": "elided"}]}})]
	);
	// The patched entry reads as the inline file's.
	assert_eq!(first.reply.entries, inline.reply.entries[..2]);
	assert!(inline.entry_patches.is_empty());
	// `call` returns the reply as the server sent it.
	assert_eq!(raw.entries[0]["id"], "p1");
}

// The records of one reply apply to its entries whatever the server did, and
// only a patch whose target the reply lacks comes back.
#[test]
fn get_subagent_messages_applies_a_record_within_its_reply() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let patches = json!([
		{"entryId": "t1", "message": {"content": [{"type": "text", "text": "elided"}]}},
		{"entryId": "a0", "message": {"elidedOutputTokens": 9}},
	]);
	let script = thread::spawn(move || {
		let request = server.expect("get_subagent_messages");
		server.respond(
			&request,
			subagent_reply("/s.jsonl", 100, 200, vec![
				json!({"type": "message", "id": "a1", "parentId": "a0", "timestamp": "t", "message": assistant("hi")}),
				tool_result_entry("t1", "a1", "heavy"),
				patch_record("p1", "t1", patches),
			]),
		);
		server
	});
	let command = |file: &str, from_byte| GetSubagentMessagesCommand {
		subagent_id: None,
		session_file: Some(file.to_owned()),
		from_byte,
		..GetSubagentMessagesCommand::default()
	};
	let read = client
		.get_subagent_messages(&command("/s.jsonl", Some(100)))
		.unwrap();
	drop(script.join().unwrap());

	assert_eq!(ids_and_parents(&read.reply.entries), [
		(json!("a1"), json!("a0")),
		(json!("t1"), json!("a1"))
	]);
	assert_eq!(
		read.reply.entries[1]["message"]["content"],
		json!([{"type": "text", "text": "elided"}])
	);
	// The messages are those of the patched entries: the elided result, and an
	// assistant message the patch for an entry outside the reply left alone.
	assert_eq!(read.reply.messages, [
		AgentMessage::from_value(assistant("hi")).unwrap(),
		AgentMessage::from_value(tool_result_entry("t1", "a1", "elided")["message"].clone()).unwrap(),
	]);
	assert_eq!(
		read
			.entry_patches
			.iter()
			.map(|patch| Value::Object(patch.clone()))
			.collect::<Vec<_>>(),
		[json!({"entryId": "a0", "message": {"elidedOutputTokens": 9}})]
	);
}

// The server applies a window's patch and prune records in journal order; the
// client applies them again within the reply. If it applied the patch records
// alone, a patch the prune came after would bring the pruned output back (a
// later prune must leave the prune notice).
#[test]
fn get_subagent_messages_keeps_journal_order_within_a_reply() {
	let patch = patch_record(
		"p1",
		"t1",
		json!([{"entryId": "t1", "message": {"content": [{"type": "text", "text": "patched output"}]}}]),
	);
	let prune = prune_record("x1", "t1", "t1");
	let mut wrong = Vec::new();
	for (order, records, expected) in [
		("prune only", vec![prune.clone()], "prune notice"),
		("patch then prune", vec![patch.clone(), prune.clone()], "prune notice"),
		("prune then patch", vec![prune.clone(), patch.clone()], "patched output"),
		("patch only", vec![patch.clone()], "patched output"),
	] {
		// As the server sends it (records applied) and as an older one did (not
		// applied).
		for served in [expected, "heavy"] {
			let (client, _events, mut server) = connect(ready_v1(), Vec::new());
			let mut window = vec![user_entry("u1", None, "go"), tool_result_entry("t1", "u1", served)];
			window.extend(records.iter().cloned());
			let script = thread::spawn(move || {
				let request = server.expect("get_subagent_messages");
				server.respond(&request, subagent_reply("/s.jsonl", 0, 100, window));
				server
			});
			let read = client
				.get_subagent_messages(&GetSubagentMessagesCommand {
					session_file: Some("/s.jsonl".into()),
					..GetSubagentMessagesCommand::default()
				})
				.unwrap();
			drop(script.join().unwrap());

			let expected = json!([{"type": "text", "text": expected}]);
			let result = read.reply.entries.iter().find(|entry| entry["id"] == "t1");
			let messages = serde_json::to_value(&read.reply.messages).unwrap();
			// The result entry's content, its message's content, and the patches
			// listed.
			let got = (
				result.map(|entry| entry["message"]["content"].clone()),
				messages[1]["content"].clone(),
				read.entry_patches.len(),
			);
			if got != (Some(expected.clone()), expected, 0) {
				wrong.push(format!("{order}, served {served:?}: got {got:?}"));
			}
		}
	}
	assert!(wrong.is_empty(), "{wrong:#?}");
}

// A prune can land in a later window than the result it blanks, and a patch
// can follow that prune in a window after it. The client lists each as a
// patch in file order, so a caller that holds the result shows the notice
// after the prune and the patch after the later patch.
#[test]
fn get_subagent_messages_returns_the_prune_of_an_earlier_reply() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let patched = json!([{"entryId": "t1", "message": {"content": [{"type": "text", "text": "patched output"}]}}]);
	let later =
		json!([{"entryId": "t1", "message": {"content": [{"type": "text", "text": "later patch"}]}}]);
	let replies = vec![
		subagent_reply("/s.jsonl", 0, 100, vec![
			user_entry("u1", None, "go"),
			tool_result_entry("t1", "u1", "patched output"),
			patch_record("p1", "t1", patched),
		]),
		subagent_reply("/s.jsonl", 100, 200, vec![prune_record("x1", "p1", "t1")]),
		subagent_reply("/s.jsonl", 200, 300, vec![patch_record("p2", "x1", later)]),
	];
	let script = thread::spawn(move || {
		for reply in replies {
			let request = server.expect("get_subagent_messages");
			server.respond(&request, reply);
		}
		server
	});
	let command = |from_byte| GetSubagentMessagesCommand {
		session_file: Some("/s.jsonl".into()),
		from_byte,
		..GetSubagentMessagesCommand::default()
	};
	let mut first = client.get_subagent_messages(&command(None)).unwrap();
	let mut shown = Vec::new();
	for from_byte in [100, 200] {
		let read = client
			.get_subagent_messages(&command(Some(from_byte)))
			.unwrap();
		// What a caller that holds the earlier entries does with the patches.
		for patch in &read.entry_patches {
			let id = entry_patches::patch_entry_id(patch);
			if let Some(target) = first
				.reply
				.entries
				.iter_mut()
				.find(|entry| entry["id"] == id)
				&& entry_patches::entry_accepts_patch(target, patch)
			{
				entry_patches::set_patched_fields(target, patch);
			}
		}
		let held = first.reply.entries.iter().find(|entry| entry["id"] == "t1");
		shown.push(held.unwrap()["message"]["content"].clone());
	}
	drop(script.join().unwrap());

	assert_eq!(shown, [
		json!([{"type": "text", "text": "prune notice"}]),
		json!([{"type": "text", "text": "later patch"}]),
	]);
	let held = first.reply.entries.iter().find(|entry| entry["id"] == "t1");
	assert_eq!(held.unwrap()["message"]["prunedAt"], 10);
	// The caller decodes the entry's message again; the wire type holds
	// `prunedAt` as a float.
	let message = AgentMessage::from_value(held.unwrap()["message"].clone()).unwrap();
	let decoded = serde_json::to_value(&message).unwrap();
	assert_eq!(decoded["prunedAt"].as_f64(), Some(10.0));
	assert_eq!(decoded["content"], json!([{"type": "text", "text": "later patch"}]));
}

// A record can lie before the result it names, and a window read can end
// between them. The client holds the record and sets its fields when the
// result arrives, so the result reads as a read of the whole transcript gives
// it. If the client only listed the record, the caller, which holds no entry
// with that id yet, would have nothing to apply it to and the prune would be
// lost.
#[test]
fn get_subagent_messages_holds_a_record_read_before_its_target() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let rows = || {
		vec![
			user_entry("u1", None, "go"),
			prune_record("x1", "u1", "t1"),
			tool_result_entry("t1", "x1", "heavy tool output"),
			tool_result_entry("t2", "t1", "heavy tool output"),
		]
	};
	let replies = vec![
		subagent_reply("/s.jsonl", 0, 100, rows()[..2].to_vec()),
		subagent_reply("/s.jsonl", 100, 200, rows()[2..].to_vec()),
		// Control: the same transcript in one reply.
		subagent_reply("/whole.jsonl", 0, 200, rows()),
	];
	let script = thread::spawn(move || {
		for reply in replies {
			let request = server.expect("get_subagent_messages");
			server.respond(&request, reply);
		}
		server
	});
	let command = |file: &str, from_byte| GetSubagentMessagesCommand {
		session_file: Some(file.into()),
		from_byte,
		..GetSubagentMessagesCommand::default()
	};
	let contents = |read: &SubagentTranscriptRead| {
		read
			.reply
			.entries
			.iter()
			.filter(|entry| entry["type"] == "message")
			.filter(|entry| entry["message"]["role"] == "toolResult")
			.map(|entry| (entry["id"].clone(), entry["message"]["content"].clone()))
			.collect::<Vec<_>>()
	};
	let first = client
		.get_subagent_messages(&command("/s.jsonl", None))
		.unwrap();
	// The first reply lists the record whose target it has not read.
	assert_eq!(
		first
			.entry_patches
			.iter()
			.map(|patch| entry_patches::patch_entry_id(patch))
			.collect::<Vec<_>>(),
		["t1"]
	);
	let second = client
		.get_subagent_messages(&command("/s.jsonl", Some(100)))
		.unwrap();
	let whole = client
		.get_subagent_messages(&command("/whole.jsonl", None))
		.unwrap();
	drop(script.join().unwrap());

	let want = vec![
		(json!("t1"), json!([{"type": "text", "text": "prune notice"}])),
		(json!("t2"), json!([{"type": "text", "text": "heavy tool output"}])),
	];
	assert_eq!(contents(&whole), want);
	assert_eq!(contents(&second), want);
	assert!(second.entry_patches.is_empty());
}

// Two entries of a transcript can share an id. Of the entries that share an
// id, a record names the last in the file, so a read of the whole transcript
// sets the record's fields on the later entry and leaves the earlier one as
// written. Each row reads in replies as a caller following
// `get_subagent_messages`'s contract and compares with one reply of the whole
// transcript. If the client kept a record on the first entry with its id, the
// earlier entry would show the record and the later one would not.

/// What a caller of `get_subagent_messages` holds.
#[derive(Default)]
struct SubagentCaller {
	held: Vec<Map<String, Value>>,
	next: i64,
}

impl SubagentCaller {
	/// Reads the next reply of `file` and does with it what
	/// `get_subagent_messages`'s contract says a caller does.
	fn read(&mut self, client: &Client, file: &str) -> SubagentTranscriptRead {
		let read = client
			.get_subagent_messages(&GetSubagentMessagesCommand {
				session_file: Some(file.into()),
				from_byte: Some(self.next),
				..GetSubagentMessagesCommand::default()
			})
			.unwrap();
		if read.reply.reset {
			self.held.clear();
		}
		for restored in &read.restored_entries {
			if let Some(at) = self
				.held
				.iter()
				.rposition(|entry| entry["id"] == restored["id"])
			{
				self.held[at] = restored.clone();
			}
		}
		for patch in &read.entry_patches {
			let id = entry_patches::patch_entry_id(patch);
			if let Some(target) = self.held.iter_mut().rev().find(|entry| entry["id"] == id)
				&& entry_patches::entry_accepts_patch(target, patch)
			{
				entry_patches::set_patched_fields(target, patch);
			}
		}
		self.held.extend(read.reply.entries.iter().cloned());
		self.next = read.reply.next_byte;
		read
	}
}

/// Answers `get_subagent_messages` requests with `replies` in turn; gives the
/// server back with the `fromByte` of each request. A test drops its client
/// before it joins, so a client that asks for fewer replies than the script
/// holds ends the script, and the test's asserts report what it asked.
fn answer_each(
	mut server: Server,
	replies: Vec<Value>,
) -> thread::JoinHandle<(Server, Vec<Value>)> {
	thread::spawn(move || {
		let mut froms = Vec::new();
		for reply in replies {
			let mut line = String::new();
			if server.input.read_line(&mut line).unwrap() == 0 {
				break;
			}
			let request: Value = serde_json::from_str(&line).unwrap();
			assert_eq!(request["type"], "get_subagent_messages", "{request}");
			froms.push(request["fromByte"].clone());
			server.respond(&request, reply);
		}
		(server, froms)
	})
}

/// The texts of the tool results among `entries`, in order.
fn result_texts(entries: &[Map<String, Value>]) -> Vec<Value> {
	entries
		.iter()
		.filter(|entry| entry["type"] == "message" && entry["message"]["role"] == "toolResult")
		.map(|entry| entry["message"]["content"][0]["text"].clone())
		.collect()
}

fn duplicate_rows() -> Vec<Value> {
	vec![
		user_entry("u1", None, "go"),
		tool_result_entry("t1", "u1", "first output"),
		prune_record("x1", "u1", "t1"),
		tool_result_entry("t1", "u1", "second output"),
	]
}

#[test]
fn get_subagent_messages_moves_a_held_record_to_a_later_entry_with_its_id() {
	let (client, _events, server) = connect(ready_v1(), Vec::new());
	let rows = duplicate_rows();
	let (user, first, prune, second) = (&rows[0], &rows[1], &rows[2], &rows[3]);
	let script = answer_each(server, vec![
		subagent_reply("/s.jsonl", 0, 100, vec![user.clone(), prune.clone()]),
		subagent_reply("/s.jsonl", 100, 200, vec![first.clone()]),
		subagent_reply("/s.jsonl", 200, 300, vec![second.clone()]),
		// Control: the same transcript in one reply.
		subagent_reply("/whole.jsonl", 0, 300, vec![
			user.clone(),
			prune.clone(),
			first.clone(),
			second.clone(),
		]),
	]);
	let mut caller = SubagentCaller::default();
	let replies: Vec<_> = (0..3).map(|_| caller.read(&client, "/s.jsonl")).collect();
	let whole = SubagentCaller::default().read(&client, "/whole.jsonl");
	drop(client);
	let (_server, froms) = script.join().unwrap();

	assert_eq!(result_texts(&whole.reply.entries), [json!("first output"), json!("prune notice")]);
	assert_eq!(result_texts(&caller.held), result_texts(&whole.reply.entries));
	assert!(replies.iter().all(|read| !read.reply.reset));
	assert_eq!(froms, [json!(0), json!(100), json!(200), json!(0)]);
	assert_eq!(result_texts(&replies[2].restored_entries), [json!("first output")]);
	assert!(replies[2].unrestored_entry_ids.is_empty());
}

#[test]
fn get_subagent_messages_reads_again_when_it_cannot_set_an_entry_back() {
	let rows = duplicate_rows();
	for (shape, windows) in [
		("record in the earlier entry's reply", vec![rows[..3].to_vec(), rows[3..].to_vec()]),
		("record in a reply between them", vec![
			rows[..2].to_vec(),
			rows[2..3].to_vec(),
			rows[3..].to_vec(),
		]),
	] {
		let (client, _events, server) = connect(ready_v1(), Vec::new());
		let count = windows.len() as i64;
		let mut replies: Vec<Value> = windows
			.into_iter()
			.zip(0..)
			.map(|(window, index)| subagent_reply("/s.jsonl", 100 * index, 100 * (index + 1), window))
			.collect();
		// The client reads again from byte 0: the whole transcript.
		replies.push(subagent_reply("/s.jsonl", 0, 100 * count, rows.clone()));
		replies.push(subagent_reply("/whole.jsonl", 0, 100 * count, rows.clone()));
		let script = answer_each(server, replies);
		let mut caller = SubagentCaller::default();
		let last = (0..count)
			.map(|_| caller.read(&client, "/s.jsonl"))
			.last()
			.unwrap();
		let whole = SubagentCaller::default().read(&client, "/whole.jsonl");
		drop(client);
		let (_server, froms) = script.join().unwrap();

		assert_eq!(
			result_texts(&whole.reply.entries),
			[json!("first output"), json!("prune notice")],
			"{shape}"
		);
		assert_eq!(result_texts(&caller.held), result_texts(&whole.reply.entries), "{shape}");
		assert!(last.reply.reset, "{shape}");
		assert_eq!(last.reply.from_byte, 0, "{shape}");
		assert_eq!(
			froms[froms.len() - 3..froms.len() - 1],
			[json!(100 * (count - 1)), json!(0)],
			"{shape}"
		);
	}
}

#[test]
fn get_subagent_messages_lists_an_entry_reading_again_cannot_set_back() {
	// A transcript longer than one server window: from byte 0 the window ends
	// after the prune, so a read again reaches the same two replies.
	let (client, _events, server) = connect(ready_v1(), Vec::new());
	let rows = duplicate_rows();
	let head = subagent_reply("/s.jsonl", 0, 100, rows[..3].to_vec());
	let tail = subagent_reply("/s.jsonl", 100, 200, rows[3..].to_vec());
	let script = answer_each(server, vec![head.clone(), tail.clone(), head, tail]);
	let mut caller = SubagentCaller::default();
	let replies: Vec<_> = (0..3).map(|_| caller.read(&client, "/s.jsonl")).collect();
	drop(client);
	let (_server, froms) = script.join().unwrap();

	assert_eq!(
		replies
			.iter()
			.map(|read| read.reply.reset)
			.collect::<Vec<_>>(),
		[false, true, false]
	);
	assert_eq!(froms, [json!(0), json!(100), json!(0), json!(100)]);
	assert_eq!(result_texts(&replies[2].reply.entries), [json!("prune notice")]);
	assert_eq!(replies[2].unrestored_entry_ids, ["t1"]);
}

#[test]
fn get_subagent_messages_distinct_ids_take_no_restore() {
	let (client, _events, server) = connect(ready_v1(), Vec::new());
	let script = answer_each(server, vec![
		subagent_reply("/s.jsonl", 0, 100, vec![
			user_entry("u1", None, "go"),
			tool_result_entry("t1", "u1", "first output"),
			prune_record("x1", "u1", "t1"),
		]),
		subagent_reply("/s.jsonl", 100, 200, vec![tool_result_entry("t2", "u1", "second output")]),
	]);
	let mut caller = SubagentCaller::default();
	let replies: Vec<_> = (0..2).map(|_| caller.read(&client, "/s.jsonl")).collect();
	drop(client);
	let (_server, froms) = script.join().unwrap();

	assert_eq!(result_texts(&caller.held), [json!("prune notice"), json!("second output")]);
	assert!(replies.iter().all(|read| !read.reply.reset));
	assert_eq!(froms, [json!(0), json!(100)]);
}

// A current server sets `projectionRevision` on every reply. `messages` must
// follow the entries the client patched there too, and keep the server's
// withheld placeholders in their places.
#[test]
fn get_subagent_messages_rebuilds_the_messages_of_a_projected_reply() {
	let (client, _events, server) = connect(ready_v1(), Vec::new());
	let projected = |mut reply: Value| {
		reply["projectionRevision"] = json!("");
		reply
	};
	let mut withheld = projected(subagent_reply("/s.jsonl", 200, 300, vec![
		json!({"type": "custom_message", "customType": "withheld_entry", "id": "w1", "parentId": "u1", "timestamp": "t", "content": "Entry w1 withheld.", "display": true}),
		tool_result_entry("t2", "w1", "heavy tool output"),
		prune_record("x2", "t2", "t2"),
	]));
	withheld["messages"].as_array_mut().unwrap().insert(
		0,
		json!({"role": "custom", "customType": "withheld_entry", "content": "Entry w1 withheld.", "display": true, "timestamp": 4}),
	);
	let script = answer_each(server, vec![
		projected(subagent_reply("/s.jsonl", 0, 100, vec![
			user_entry("u1", None, "go"),
			prune_record("x1", "u1", "t1"),
		])),
		projected(subagent_reply("/s.jsonl", 100, 200, vec![tool_result_entry(
			"t1",
			"x1",
			"heavy tool output",
		)])),
		withheld,
	]);
	let mut caller = SubagentCaller::default();
	let replies: Vec<_> = (0..3).map(|_| caller.read(&client, "/s.jsonl")).collect();
	drop(client);
	drop(script.join().unwrap());
	let shown = |read: &SubagentTranscriptRead| {
		serde_json::to_value(&read.reply.messages)
			.unwrap()
			.as_array()
			.unwrap()
			.iter()
			.map(|message| match message["role"].as_str().unwrap() {
				"toolResult" => {
					format!("toolResult: {}", message["content"][0]["text"].as_str().unwrap())
				},
				role => role.to_owned(),
			})
			.collect::<Vec<_>>()
	};

	assert_eq!(result_texts(&replies[1].reply.entries), [json!("prune notice")]);
	assert_eq!(shown(&replies[1]), ["toolResult: prune notice"]);
	// Control: the placeholder stays among the messages, in its place.
	assert_eq!(shown(&replies[2]), ["custom", "toolResult: prune notice"]);
}

// A poll ends where the file ends, so a record an elide pass appends last ends
// a reply, and the next entry, whose parent is that record, comes in the next
// reply. If this regresses, that entry's parent is an id no reply lists.
#[test]
fn get_subagent_messages_relinks_past_a_record_that_ended_an_earlier_reply() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let elide =
		json!([{"entryId": "t1", "message": {"content": [{"type": "text", "text": "elided"}]}}]);
	let mut rewritten = subagent_reply("/a.jsonl", 0, 100, vec![user_entry("u1", None, "go")]);
	rewritten["reset"] = json!(true);
	let replies = vec![
		subagent_reply("/a.jsonl", 0, 100, vec![
			user_entry("u1", None, "go"),
			tool_result_entry("t1", "u1", "heavy"),
			patch_record("p1", "t1", elide),
		]),
		// /b.jsonl never held the record.
		subagent_reply("/b.jsonl", 0, 100, vec![user_entry("b1", Some("p1"), "elsewhere")]),
		subagent_reply("/a.jsonl", 100, 200, vec![user_entry("u2", Some("p1"), "after")]),
		// The transcript was rewritten: the server reads it again from the start.
		rewritten,
		subagent_reply("/a.jsonl", 100, 200, vec![user_entry("u3", Some("p1"), "later")]),
	];
	let script = thread::spawn(move || {
		for reply in replies {
			let request = server.expect("get_subagent_messages");
			server.respond(&request, reply);
		}
		server
	});
	let command = |file: &str, from_byte| GetSubagentMessagesCommand {
		subagent_id: None,
		session_file: Some(file.to_owned()),
		from_byte,
		..GetSubagentMessagesCommand::default()
	};
	let mut reads = Vec::new();
	for (file, from_byte) in [
		("/a.jsonl", None),
		("/b.jsonl", Some(0)),
		("/a.jsonl", Some(100)),
		("/a.jsonl", Some(200)),
		("/a.jsonl", Some(100)),
	] {
		let read = client
			.get_subagent_messages(&command(file, from_byte))
			.unwrap();
		reads.push(ids_and_parents(&read.reply.entries));
	}
	drop(script.join().unwrap());

	assert_eq!(reads, [
		vec![(json!("u1"), Value::Null), (json!("t1"), json!("u1"))],
		vec![(json!("b1"), json!("p1"))],
		vec![(json!("u2"), json!("t1"))],
		vec![(json!("u1"), Value::Null)],
		vec![(json!("u3"), json!("p1"))],
	]);
}

// A host that mirrors the session with get_entries(since) or get_tree sees
// each record as an entry, and an entry after it whose parent is no entry it
// lists. The server's live entries already carry each record; a record it
// holds can keep a value a later rewrite-only pass replaced in its entry, so
// applying it again would bring that value back.
#[test]
fn get_entries_and_get_tree_list_no_record_and_apply_none_again() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let with_image = json!([{"entryId": "t1", "message": {"content": [{"type": "text", "text": "elided"}, {"type": "image", "data": "aGVsbG8=", "mimeType": "image/png"}]}}]);
	let node = |entry: Value, children: Vec<Value>| json!({"entry": entry, "children": children});
	let script = thread::spawn(move || {
		let whole = server.expect("get_entries");
		server.respond(
			&whole,
			json!({"entries": [
				user_entry("u1", None, "go"),
				tool_result_entry("t1", "u1", "elided"),
				patch_record("p1", "t1", with_image.clone()),
				user_entry("u2", Some("p1"), "thanks"),
				patch_record("p2", "u2", json!([])),
			], "leafId": "p2"}),
		);
		let since = server.expect("get_entries");
		assert_eq!(since["since"], "u2");
		server.respond(
			&since,
			json!({"entries": [user_entry("u3", Some("p2"), "more")], "leafId": "u3"}),
		);
		let tree = server.expect("get_tree");
		server.respond(
			&tree,
			json!({"tree": [node(user_entry("u1", None, "go"), vec![node(
				tool_result_entry("t1", "u1", "elided"),
				vec![node(patch_record("p1", "t1", with_image), vec![node(
					user_entry("u2", Some("p1"), "thanks"),
					vec![node(patch_record("p2", "u2", json!([])), vec![])],
				)])],
			)])], "leafId": "p2"}),
		);
		server
	});
	let whole = client
		.get_entries(&GetEntriesCommand { since: None })
		.unwrap();
	let since = client
		.get_entries(&GetEntriesCommand { since: Some("u2".to_owned()) })
		.unwrap();
	let session_tree = client.get_tree().unwrap();
	drop(script.join().unwrap());

	assert_eq!(ids_and_parents(&whole.entries), [
		(json!("u1"), Value::Null),
		(json!("t1"), json!("u1")),
		(json!("u2"), json!("t1")),
	]);
	assert_eq!(whole.leaf_id.as_deref(), Some("u2"));
	assert_eq!(whole.entries[1]["message"]["content"], json!([{"type": "text", "text": "elided"}]));
	assert_eq!(ids_and_parents(&since.entries), [(json!("u3"), json!("u2"))]);
	assert_eq!(session_tree.leaf_id.as_deref(), Some("u2"));
	let mut chain = Vec::new();
	let mut next = session_tree.tree.first();
	while let Some(node) = next {
		chain.push((node["entry"]["id"].clone(), node["entry"]["parentId"].clone()));
		let children = node["children"].as_array().unwrap();
		assert!(children.len() <= 1);
		next = children.first().and_then(Value::as_object);
	}
	assert_eq!(chain, [
		(json!("u1"), Value::Null),
		(json!("t1"), json!("u1")),
		(json!("u2"), json!("t1"))
	]);
	let result = &session_tree.tree.first().unwrap()["children"][0]["entry"]["message"]["content"];
	assert_eq!(result, &json!([{"type": "text", "text": "elided"}]));
}

// The session manager always writes `parentId`; a record line without one
// stands for a record at the root, so what it hides takes no parent.
#[test]
fn get_entries_and_get_tree_give_no_parent_past_a_record_with_no_parent_id() {
	let (client, _events, mut server) = connect(ready_v1(), Vec::new());
	let record = json!({"type": "custom", "customType": "entry_patch", "id": "q1", "timestamp": "t", "data": {"patches": []}});
	let node = |entry: Value, children: Vec<Value>| json!({"entry": entry, "children": children});
	let script = thread::spawn(move || {
		let entries = server.expect("get_entries");
		server.respond(
			&entries,
			json!({"entries": [user_entry("u1", None, "go"), record.clone(), user_entry("q2", Some("q1"), "after")], "leafId": "q1"}),
		);
		let tree = server.expect("get_tree");
		server.respond(
			&tree,
			json!({"tree": [
				node(user_entry("u1", None, "go"), vec![]),
				node(record, vec![node(user_entry("q2", Some("q1"), "after"), vec![])]),
			], "leafId": "q1"}),
		);
		server
	});
	let read = client
		.get_entries(&GetEntriesCommand { since: None })
		.unwrap();
	let session_tree = client.get_tree().unwrap();
	drop(script.join().unwrap());

	assert_eq!(ids_and_parents(&read.entries), [
		(json!("u1"), Value::Null),
		(json!("q2"), Value::Null)
	]);
	assert_eq!(read.leaf_id, None);
	let roots: Vec<_> = session_tree
		.tree
		.iter()
		.map(|node| {
			(node["entry"]["id"].clone(), node["entry"]["parentId"].clone(), node["children"].clone())
		})
		.collect();
	assert_eq!(roots, [
		(json!("u1"), Value::Null, json!([])),
		(json!("q2"), Value::Null, json!([]))
	]);
	assert_eq!(session_tree.leaf_id, None);
}
