//! Listening-history reporting for tracks played through the built-in librespot player.
//!
//! librespot streams audio but never tells Spotify a track was listened to, so plays in
//! Synapse were missing from Recently played, listening history and Wrapped. The official
//! desktop client reports each finished play as a `RawCoreStream` event to the event
//! gateway (`gabo-receiver-service`) and writes a play-history entry (herodotus). This module
//! builds those protobuf payloads by hand, following the field layout used by
//! librespot-org/librespot#1759 and the clients that shipped it.
//!
//! Only genuine listens are reported: the caller counts real playing time and only reports
//! plays of at least [`MIN_REPORTED_MS`].

/// Spotify counts a stream after 30 seconds of listening.
pub const MIN_REPORTED_MS: u64 = 30_000;

/// Event schema identifiers of the desktop build whose events history ingestion accepts.
pub const REPORTING_VERSION: &str = "1.2.96.518";
pub const REPORTING_VERSION_CODE: i64 = 129_600_518;
const REPORTING_CORE_VERSION: i64 = 6_005_400_000_002_005;
const REPORTING_SDK: &str =
    "0.9.4-rl-essopt-loginsend-onlinesend-bcdsend-heartbeat300.0s/30.0s-modern-payload125kB-batch100";

pub const PLAY_HISTORY_LIST: &str = "spotify:list:play-history:v1";

/// One finished listen, as counted by the player.
#[derive(Debug, Clone)]
pub struct PlayReport {
    pub track_uri: String,
    pub context_uri: Option<String>,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub ms_played: u64,
    pub track_done: bool,
    pub shuffle: bool,
}

/// Identity of the reporting client for this app run.
#[derive(Debug, Clone)]
pub struct ReporterIdentity {
    pub client_id: Vec<u8>,
    pub installation_id: Vec<u8>,
    pub app_session_id: [u8; 16],
    pub device_id: String,
    pub sequence_id: [u8; 20],
}

/// Per-play inputs resolved from Spotify before encoding.
#[derive(Debug, Clone)]
pub struct StreamFile {
    /// 20-byte id of the audio file the player streams.
    pub file_id: Vec<u8>,
    pub audio_format: &'static str,
    /// `audio_id` from the AUDIO_FILES extension.
    pub audio_id: Vec<u8>,
}

// ---------------------------------------------------------------------------
// Minimal protobuf writer
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct Pb(pub Vec<u8>);

impl Pb {
    fn varint(&mut self, mut v: u64) {
        while v >= 0x80 {
            self.0.push((v as u8) | 0x80);
            v >>= 7;
        }
        self.0.push(v as u8);
    }
    fn key(&mut self, field: u32, wire: u8) {
        self.varint(((field as u64) << 3) | wire as u64);
    }
    pub fn int(&mut self, field: u32, v: i64) -> &mut Self {
        self.key(field, 0);
        self.varint(v as u64);
        self
    }
    pub fn boolean(&mut self, field: u32, v: bool) -> &mut Self {
        self.int(field, v as i64)
    }
    pub fn bytes(&mut self, field: u32, v: &[u8]) -> &mut Self {
        self.key(field, 2);
        self.varint(v.len() as u64);
        self.0.extend_from_slice(v);
        self
    }
    pub fn string(&mut self, field: u32, v: &str) -> &mut Self {
        self.bytes(field, v.as_bytes())
    }
    pub fn finish(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.0)
    }
}

// ---------------------------------------------------------------------------
// Minimal protobuf reader (top-level fields only)
// ---------------------------------------------------------------------------

enum PbValue<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

fn read_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut out = 0u64;
    for shift in (0..64).step_by(7) {
        let b = *buf.get(*pos)?;
        *pos += 1;
        out |= ((b & 0x7f) as u64) << shift;
        if b & 0x80 == 0 {
            return Some(out);
        }
    }
    None
}

fn fields(buf: &[u8]) -> Vec<(u32, PbValue<'_>)> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < buf.len() {
        let Some(key) = read_varint(buf, &mut pos) else { break };
        let field = (key >> 3) as u32;
        match key & 7 {
            0 => match read_varint(buf, &mut pos) {
                Some(v) => out.push((field, PbValue::Varint(v))),
                None => break,
            },
            1 => pos += 8,
            2 => {
                let Some(len) = read_varint(buf, &mut pos) else { break };
                let end = pos.saturating_add(len as usize);
                if end > buf.len() {
                    break;
                }
                out.push((field, PbValue::Bytes(&buf[pos..end])));
                pos = end;
            }
            5 => pos += 4,
            _ => break,
        }
    }
    out
}

/// `AudioFilesExtensionResponse.audio_id` (field 4).
pub fn parse_audio_id(extension_response: &[u8]) -> Option<Vec<u8>> {
    fields(extension_response).into_iter().find_map(|(f, v)| match (f, v) {
        (4, PbValue::Bytes(b)) if !b.is_empty() => Some(b.to_vec()),
        _ => None,
    })
}

/// Rejections in a `PublishEventsResponse`: (index, transient, reason).
pub fn parse_rejections(response: &[u8]) -> Vec<(i64, bool, i64)> {
    fields(response)
        .into_iter()
        .filter_map(|(f, v)| match (f, v) {
            (1, PbValue::Bytes(err)) => {
                let (mut index, mut transient, mut reason) = (0, false, 0);
                for (ef, ev) in fields(err) {
                    if let PbValue::Varint(n) = ev {
                        match ef {
                            1 => index = n as i64,
                            2 => transient = n != 0,
                            3 => reason = n as i64,
                            _ => {}
                        }
                    }
                }
                Some((index, transient, reason))
            }
            _ => None,
        })
        .collect()
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

/// `RawCoreStream` message for one listen.
pub fn raw_core_stream(
    report: &PlayReport,
    file: &StreamFile,
    id: &ReporterIdentity,
    playback_id: [u8; 16],
    stream_id: [u8; 16],
) -> Vec<u8> {
    let played = report.ms_played.min(i32::MAX as u64) as i64;
    let context = report
        .context_uri
        .clone()
        .unwrap_or_else(|| report.track_uri.clone());
    let mut m = Pb::default();
    m.bytes(1, &playback_id)
        .bytes(2, &[0u8; 16])
        .string(3, "")
        .bytes(4, &file.file_id)
        .string(5, "audio")
        .string(9, "synapse")
        .string(10, "clickrow")
        .string(11, "synapse")
        .string(12, if report.track_done { "trackdone" } else { "endplay" })
        .int(13, report.started_at_ms)
        .int(14, played)
        .int(15, played)
        .int(16, 0)
        .int(17, 0)
        .int(19, 0)
        .boolean(20, false)
        .boolean(21, report.shuffle)
        .string(22, file.audio_format)
        .string(23, &context)
        .string(24, &report.track_uri)
        .string(25, "")
        .boolean(26, false)
        .boolean(27, false)
        .string(28, "context")
        .string(29, "unknown")
        .string(32, "none")
        .int(37, REPORTING_CORE_VERSION)
        .string(38, "full")
        .boolean(39, true)
        .int(40, 0)
        .boolean(42, false)
        .boolean(43, false)
        .string(44, "local")
        .string(45, "boombox")
        .int(46, 0)
        .int(50, 0)
        .int(51, 0)
        .bytes(53, &stream_id)
        .boolean(54, false)
        .boolean(55, false)
        .int(56, report.ended_at_ms)
        .string(59, &hex_lower(&id.app_session_id))
        .bytes(63, hex_lower(&file.audio_id).as_bytes())
        .string(64, "")
        .int(67, 0)
        .string(69, "boombox")
        .string(71, "context-player")
        .string(78, "synapse")
        .string(79, "synapse")
        .string(80, "computer");
    m.finish()
}

fn fragment(name: &str, data: &[u8]) -> Vec<u8> {
    Pb::default().string(1, name).bytes(2, data).finish()
}

/// `PublishEventsRequest` carrying one `RawCoreStream` envelope.
pub fn publish_events_request(
    stream_message: &[u8],
    id: &ReporterIdentity,
    sequence_number: i64,
    ended_at_ms: i64,
    monotonic_ms: i64,
    os_version: &str,
) -> Vec<u8> {
    let fragments = [
        fragment("message", stream_message),
        fragment("context_client_id", &Pb::default().bytes(1, &id.client_id).finish()),
        fragment(
            "context_installation_id",
            &Pb::default().bytes(1, &id.installation_id).finish(),
        ),
        fragment(
            "context_application_desktop",
            &Pb::default()
                .string(1, REPORTING_VERSION)
                .int(2, REPORTING_VERSION_CODE)
                .bytes(3, &id.app_session_id)
                .finish(),
        ),
        fragment(
            "context_device_desktop",
            &Pb::default()
                .string(1, "windows")
                .string(2, "synapse")
                .string(3, "synapse")
                .string(4, &id.device_id)
                .string(5, os_version)
                .finish(),
        ),
        fragment("context_time", &Pb::default().int(1, ended_at_ms).finish()),
        fragment(
            "context_monotonic_clock",
            &Pb::default().int(1, 1).int(2, monotonic_ms).finish(),
        ),
        fragment(
            "context_sdk",
            &Pb::default().string(1, REPORTING_SDK).string(2, "cpp").finish(),
        ),
        Pb::default().string(1, "context_client_context_id").finish(),
    ];
    let mut envelope = Pb::default();
    envelope.string(2, "RawCoreStream");
    for f in &fragments {
        envelope.bytes(3, f);
    }
    envelope.bytes(4, &id.sequence_id).int(5, sequence_number);
    let envelope = envelope.finish();
    Pb::default().bytes(1, &envelope).finish()
}

/// `CreateResumePointRevisionRequest` adding the track to the play-history list.
pub fn play_history_request(track_uri: &str, ended_at_ms: i64) -> Vec<u8> {
    let secs = ended_at_ms.div_euclid(1000);
    let nanos = ended_at_ms.rem_euclid(1000) * 1_000_000;
    let snapshot = Pb::default().string(6, track_uri).finish();
    let time = Pb::default().int(1, secs).int(2, nanos).finish();
    let revision = Pb::default().bytes(2, &snapshot).bytes(3, &time).finish();
    Pb::default()
        .string(2, PLAY_HISTORY_LIST)
        .bytes(4, &revision)
        .finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity() -> ReporterIdentity {
        ReporterIdentity {
            client_id: vec![0x65; 16],
            installation_id: vec![0x11; 16],
            app_session_id: [0xab; 16],
            device_id: "dev".into(),
            sequence_id: [7; 20],
        }
    }

    #[test]
    fn varints_and_keys_encode_like_protobuf() {
        assert_eq!(Pb::default().int(1, 150).finish(), vec![0x08, 0x96, 0x01]);
        assert_eq!(Pb::default().string(2, "hi").finish(), vec![0x12, 2, b'h', b'i']);
        // field 63, wire type 2 needs a two-byte key
        assert_eq!(&Pb::default().bytes(63, b"a").finish()[..3], &[0xfa, 0x03, 1]);
    }

    #[test]
    fn reads_audio_id_and_rejections() {
        let resp = Pb::default().bytes(1, b"file").bytes(4, &[0xab, 0xcd]).finish();
        assert_eq!(parse_audio_id(&resp), Some(vec![0xab, 0xcd]));
        assert_eq!(
            parse_rejections(&[0x0a, 0x06, 0x08, 0x00, 0x10, 0x01, 0x18, 0x07]),
            vec![(0, true, 7)]
        );
        assert!(parse_rejections(&[]).is_empty());
    }

    #[test]
    fn stream_message_carries_the_listen() {
        let report = PlayReport {
            track_uri: "spotify:track:3wBy12K7BHKHJspUwJw8fq".into(),
            context_uri: None,
            started_at_ms: 1_000,
            ended_at_ms: 343_000,
            ms_played: 342_000,
            track_done: true,
            shuffle: false,
        };
        let file = StreamFile {
            file_id: vec![1; 20],
            audio_format: "Vorbis 320 kbps",
            audio_id: vec![0xab; 4],
        };
        let msg = raw_core_stream(&report, &file, &identity(), [2; 16], [3; 16]);
        let f = fields(&msg);
        let get_str = |n: u32| {
            f.iter().find_map(|(k, v)| match v {
                PbValue::Bytes(b) if *k == n => Some(String::from_utf8_lossy(b).into_owned()),
                _ => None,
            })
        };
        let get_int = |n: u32| {
            f.iter().find_map(|(k, v)| match v {
                PbValue::Varint(x) if *k == n => Some(*x as i64),
                _ => None,
            })
        };
        assert_eq!(get_str(24).as_deref(), Some("spotify:track:3wBy12K7BHKHJspUwJw8fq"));
        assert_eq!(get_str(23), get_str(24));
        assert_eq!(get_str(12).as_deref(), Some("trackdone"));
        assert_eq!(get_str(63).as_deref(), Some("abababab"));
        assert_eq!(get_int(14), Some(342_000));
        assert_eq!(get_int(56), Some(343_000));
        assert_eq!(get_int(37), Some(REPORTING_CORE_VERSION));

        let req = publish_events_request(&msg, &identity(), 1, 343_000, 5, "10.0");
        let outer = fields(&req);
        assert_eq!(outer.len(), 1);
        let PbValue::Bytes(envelope) = &outer[0].1 else { panic!() };
        let env = fields(envelope);
        let names: Vec<String> = env
            .iter()
            .filter(|(k, _)| *k == 3)
            .filter_map(|(_, v)| match v {
                PbValue::Bytes(frag) => fields(frag).into_iter().find_map(|(fk, fv)| match fv {
                    PbValue::Bytes(n) if fk == 1 => Some(String::from_utf8_lossy(n).into_owned()),
                    _ => None,
                }),
                _ => None,
            })
            .collect();
        assert_eq!(names.first().map(String::as_str), Some("message"));
        assert!(names.iter().any(|n| n == "context_application_desktop"));
        assert_eq!(names.last().map(String::as_str), Some("context_client_context_id"));
    }

    #[test]
    fn play_history_splits_time() {
        let req = play_history_request("spotify:track:x", 1_700_000_000_123);
        let f = fields(&req);
        assert!(matches!(f[0], (2, PbValue::Bytes(b)) if b == PLAY_HISTORY_LIST.as_bytes()));
        let PbValue::Bytes(rev) = &f[1].1 else { panic!() };
        let PbValue::Bytes(time) = &fields(rev)[1].1 else { panic!() };
        let t = fields(time);
        assert!(matches!(t[0], (1, PbValue::Varint(1_700_000_000))));
        assert!(matches!(t[1], (2, PbValue::Varint(123_000_000))));
    }
}
