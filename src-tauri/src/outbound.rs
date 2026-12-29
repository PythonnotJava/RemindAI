//! Shared identity for RemindAI's own HTTP clients. The protocol identifier
//! stays stable across application releases and is independent of MCP clientInfo.
use std::process::Command;

pub(crate) const USER_AGENT: &str = "RemindAI/2.0";

pub(crate) fn builder() -> ureq::AgentBuilder {
    ureq::AgentBuilder::new().user_agent(USER_AGENT)
}

pub(crate) fn agent() -> ureq::Agent {
    builder().build()
}

/// Extra HTTP headers must not replace the client identity, even with mixed case.
/// Reject separators too: curl interprets the entire -H argument as a header line.
pub(crate) fn custom_header(name: &str, value: &str) -> bool {
    !name.is_empty()
        && name == name.trim()
        && !name.starts_with('@')
        && !name.eq_ignore_ascii_case("user-agent")
        && !name.contains([':', ';', '\r', '\n'])
        && !value.contains(['\r', '\n'])
}

pub(crate) fn curl() -> Command {
    let mut cmd = Command::new("curl");
    // -q must be first: a user's curlrc can also supply a second -H User-Agent.
    cmd.args(["-q", "--user-agent", USER_AGENT]);
    #[cfg(windows)]
    {
        use crate::proc::Quiet;
        cmd.quiet();
    }
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_headers_cannot_replace_identity() {
        assert!(custom_header("Authorization", "Bearer example"));
        for name in ["User-Agent", "user-agent", " USER-AGENT ", "User-Agent: x"] {
            assert!(!custom_header(name, "other"));
        }
        assert!(!custom_header("@localfile", "other"));
        assert!(!custom_header("X-Extra", "a\r\nUser-Agent: other"));
    }

    #[test]
    fn native_client_sends_one_stable_identity() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", server.server_addr());
        let receiver = std::thread::spawn(move || {
            let request = server
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap()
                .expect("loopback request");
            let values: Vec<_> = request
                .headers()
                .iter()
                .filter(|h| h.field.equiv("User-Agent"))
                .map(|h| h.value.as_str().to_owned())
                .collect();
            request.respond(tiny_http::Response::empty(200)).unwrap();
            values
        });
        agent()
            .get(&endpoint)
            .timeout(std::time::Duration::from_secs(5))
            .call()
            .unwrap();
        assert_eq!(receiver.join().unwrap(), vec![USER_AGENT]);
    }

    #[test]
    fn curl_uses_the_same_identity() {
        let cmd = curl();
        let args: Vec<_> = cmd.get_args().map(|s| s.to_str().unwrap()).collect();
        assert_eq!(args, ["-q", "--user-agent", USER_AGENT]);
    }
}
