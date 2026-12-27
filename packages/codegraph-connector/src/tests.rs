use super::*;
use std::net::TcpListener;

#[test]
fn refuses_a_listener_that_did_not_receive_the_ticket_answer() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let peer = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut request = BufReader::new(&socket);
        let mut header = String::new();
        while !header.ends_with("\r\n\r\n") {
            assert_ne!(request.read_line(&mut header).unwrap(), 0);
        }
        assert!(header.contains("X-Codegraph-Ticket: nonce\r\n"));
        assert!(!header.contains("private"));
        socket.write_all(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: codegraph-stdio\r\nX-Codegraph-Answer: different\r\n\r\n").unwrap();
        let mut tail = Vec::new();
        socket.read_to_end(&mut tail).unwrap();
        assert!(tail.is_empty());
    });
    assert!(upgrade(port, "nonce", "private").is_err());
    peer.join().unwrap();
}

#[test]
fn frame_limit_counts_bytes_not_characters_or_crlf() {
    let mut frame = "\u{03bb}".repeat(MAX_FRAME / 2).into_bytes();
    frame.extend(b"\r\n");
    assert_eq!(read_frame(&mut &frame[..], || {}).unwrap().unwrap().len(), MAX_FRAME);
    frame.insert(0, b' ');
    assert!(read_frame(&mut &frame[..], || {}).is_err());
}

#[cfg(target_os = "linux")]
#[test]
fn an_owner_that_nobody_collects_has_exited() {
    let mut running = Command::new("sleep").arg("30").spawn().unwrap();
    assert!(!owner_exited(running.id()));
    running.kill().unwrap();
    // Without `wait` the child stays a zombie of this process.
    while !is_zombie(running.id()) {
        thread::sleep(Duration::from_millis(5));
    }
    assert!(owner_exited(running.id()));
    running.wait().unwrap();
    assert!(owner_exited(running.id()));
}
