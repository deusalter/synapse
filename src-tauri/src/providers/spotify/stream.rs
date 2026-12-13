use crate::audio::OutputInfo;

#[derive(Default)]
pub(crate) struct StartedStream {
    pub output: OutputInfo,
    pub format: Option<String>,
    pub bitrate: Option<u32>,
    pub duration_ms: u64,
}

/// Each load has its own short-lived listener. The main listener can be busy
/// advancing the queue, and a successful load() only means "request sent".
#[cfg(feature = "spotify-native")]
pub(super) async fn wait_for_start(
    mut events: librespot_playback::player::PlayerEventChannel,
) -> Result<StartedStream, String> {
    use librespot_metadata::audio::AudioFileFormat as F;
    use librespot_playback::player::PlayerEvent as Event;
    let mut stream = StartedStream::default();
    let mut request = None;
    while let Some(event) = events.recv().await {
        match event {
            Event::PlayRequestIdChanged { play_request_id } => {
                if request.replace(play_request_id).is_some() {
                    return Err("Playback superseded".into());
                }
            }
            Event::TrackChanged { audio_item } if request.is_some() => {
                stream.duration_ms = audio_item.duration_ms as u64;
                // Same preference order as librespot 0.8's Bitrate320 decoder.
                let formats = [
                    (F::OGG_VORBIS_320, "OGG", 320),
                    (F::MP3_320, "MP3", 320),
                    (F::MP3_256, "MP3", 256),
                    (F::OGG_VORBIS_160, "OGG", 160),
                    (F::MP3_160, "MP3", 160),
                    (F::OGG_VORBIS_96, "OGG", 96),
                    (F::MP3_96, "MP3", 96),
                ];
                if let Some((_, format, bitrate)) = formats
                    .into_iter()
                    .find(|(fmt, _, _)| audio_item.files.get(fmt).is_some())
                {
                    stream.format = Some(format.into());
                    stream.bitrate = Some(bitrate);
                }
            }
            Event::Playing {
                play_request_id, ..
            } if request == Some(play_request_id) => {
                return Ok(stream);
            }
            Event::Unavailable {
                play_request_id, ..
            }
            | Event::Stopped {
                play_request_id, ..
            } if request == Some(play_request_id) => {
                return Err("Spotify could not play this recording. Try another edition.".into());
            }
            _ => {}
        }
    }
    Err("Spotify session expired during playback".into())
}

#[cfg(all(test, feature = "spotify-native"))]
mod tests {
    use super::wait_for_start;
    use librespot_core::SpotifyUri;
    use librespot_playback::player::PlayerEvent as Event;
    use tokio::sync::mpsc::unbounded_channel;

    fn track() -> SpotifyUri {
        SpotifyUri::from_uri("spotify:track:64SIlhd3BaHCCMSfajXG7l").unwrap()
    }

    fn playing(play_request_id: u64) -> Event {
        Event::Playing {
            play_request_id,
            track_id: track(),
            position_ms: 0,
        }
    }

    #[tokio::test]
    async fn previous_playing_event_cannot_confirm_an_unavailable_track() {
        let (tx, rx) = unbounded_channel();
        tx.send(Event::PlayRequestIdChanged { play_request_id: 2 })
            .unwrap();
        tx.send(playing(1)).unwrap();
        tx.send(Event::Unavailable {
            play_request_id: 2,
            track_id: track(),
        })
        .unwrap();
        drop(tx);
        assert!(wait_for_start(rx)
            .await
            .err()
            .unwrap()
            .contains("could not play"));
    }

    #[tokio::test]
    async fn only_current_request_confirms_playback() {
        let (tx, rx) = unbounded_channel();
        tx.send(Event::PlayRequestIdChanged { play_request_id: 2 })
            .unwrap();
        tx.send(Event::Unavailable {
            play_request_id: 1,
            track_id: track(),
        })
        .unwrap();
        tx.send(playing(2)).unwrap();
        drop(tx);
        assert!(wait_for_start(rx).await.is_ok());
    }

    #[tokio::test]
    async fn replacement_load_cancels_the_old_waiter() {
        let (tx, rx) = unbounded_channel();
        for play_request_id in [1, 2] {
            tx.send(Event::PlayRequestIdChanged { play_request_id })
                .unwrap();
        }
        tx.send(playing(2)).unwrap();
        drop(tx);
        assert_eq!(
            wait_for_start(rx).await.err().as_deref(),
            Some("Playback superseded")
        );
    }
}
