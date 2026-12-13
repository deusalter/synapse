use crate::db::Database;
use crate::models::{
    AlbumDetail, AlbumSummary, NeteaseQrInit, NeteaseQrPoll, ProviderKind, ReleaseType, Track,
};
use aes::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyInit, KeyIvInit};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use md5::{Digest as Md5Digest, Md5};
use num_bigint::BigUint;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::RwLock;
use tracing::warn;

type Aes128CbcEnc = cbc::Encryptor<aes::Aes128>;
type Aes128EcbEnc = ecb::Encryptor<aes::Aes128>;

const WEAPI_PRESET_KEY: &[u8; 16] = b"0CoJUm6Qyw8W8jud";
const WEAPI_IV: &[u8; 16] = b"0102030405060708";
const EAPI_KEY: &[u8; 16] = b"e82ckenh8dichen8";

const WEAPI_RSA_MODULUS_HEX: &str = "00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7";
const WEAPI_RSA_EXPONENT_HEX: &str = "010001";

const BASE62_CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

const KEYRING_SERVICE: &str = "synapse-netease";
const KEYRING_COOKIE_USER: &str = "music_u";
const KEYRING_NICK_USER: &str = "nickname";
const KV_COOKIE_KEY: &str = "netease_music_u";
const KV_NICK_KEY: &str = "netease_nickname";

pub(crate) struct SongStream {
    pub url: String,
    pub format: Option<String>,
    pub bitrate_kbps: Option<u32>,
}

fn full_stream(item: &Value) -> Option<SongStream> {
    // A successful URL response can be a limited trial for non-VIP listeners.
    if !item["freeTrialInfo"].is_null() {
        return None;
    }
    let url = item["url"].as_str()?.trim();
    if url.is_empty() {
        return None;
    }
    Some(SongStream {
        url: url.replacen("http://", "https://", 1),
        format: item["type"].as_str().map(str::to_ascii_uppercase),
        bitrate_kbps: item["br"].as_u64()
            .and_then(|rate| u32::try_from(rate / 1000).ok())
            .filter(|rate| *rate > 0),
    })
}

#[test]
fn trial_urls_are_never_used_as_full_streams() {
    let mut item = json!({"url":"https://example.org/song","type":"flac","br":982000});
    assert_eq!(full_stream(&item).unwrap().bitrate_kbps, Some(982));
    item["freeTrialInfo"] = json!({"start":0,"end":30});
    assert!(full_stream(&item).is_none());
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NeteaseLyricsRaw {
    pub song_id: u64,
    pub yrc: Option<String>,
    pub lrc: Option<String>,
    pub tlyric: Option<String>,
    pub romalrc: Option<String>,
    pub klyric: Option<String>,
    pub is_instrumental: bool,
}

#[derive(Debug, Default, Clone)]
struct NeteaseAuthState {
    music_u: Option<String>,
    nickname: Option<String>,
}

pub struct NeteaseClient {
    http: reqwest::Client,
    auth: RwLock<NeteaseAuthState>,
}

impl NeteaseClient {
    pub fn new(http: reqwest::Client, db: &Database) -> Self {
        let music_u = load_secret(KEYRING_COOKIE_USER, KV_COOKIE_KEY, db);
        let nickname = load_secret(KEYRING_NICK_USER, KV_NICK_KEY, db);
        Self {
            http,
            auth: RwLock::new(NeteaseAuthState { music_u, nickname }),
        }
    }

    pub fn status(&self) -> (bool, Option<String>) {
        let guard = self.auth.read().unwrap_or_else(|p| p.into_inner());
        let connected = guard
            .music_u
            .as_deref()
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        (connected, guard.nickname.clone())
    }

    fn cookie_header(&self) -> String {
        let guard = self.auth.read().unwrap_or_else(|p| p.into_inner());
        match guard.music_u.as_deref() {
            Some(token) if !token.is_empty() => format!("os=pc; appver=2.9.7; MUSIC_U={token}"),
            _ => "os=pc; appver=2.9.7".to_string(),
        }
    }

    pub fn disconnect(&self, db: &Database) -> Result<(), String> {
        {
            let mut guard = self.auth.write().unwrap_or_else(|p| p.into_inner());
            guard.music_u = None;
            guard.nickname = None;
        }
        delete_secret(KEYRING_COOKIE_USER, KV_COOKIE_KEY, db);
        delete_secret(KEYRING_NICK_USER, KV_NICK_KEY, db);
        Ok(())
    }

    async fn post_weapi(&self, path: &str, payload: &Value) -> Result<(Value, Vec<String>), String> {
        let json_str = serde_json::to_string(payload).map_err(|e| format!("serialize weapi: {e}"))?;
        let (params, enc_sec_key) = weapi_encrypt(&json_str)?;

        let url = format!("https://music.163.com{path}");
        let resp = self
            .http
            .post(&url)
            .header("Referer", "https://music.163.com/")
            .header("Origin", "https://music.163.com")
            .header("Cookie", self.cookie_header())
            .header(
                "User-Agent",
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            )
            .form(&[("params", params), ("encSecKey", enc_sec_key)])
            .send()
            .await
            .map_err(|e| format!("NetEase request failed: {e}"))?;

        let set_cookies: Vec<String> = resp
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok().map(String::from))
            .collect();

        let body = resp
            .text()
            .await
            .map_err(|e| format!("NetEase response read failed: {e}"))?;

        let json_val: Value =
            serde_json::from_str(&body).map_err(|e| format!("NetEase JSON parse error: {e}"))?;

        Ok((json_val, set_cookies))
    }

    /// Initializes a NetEase QR code login session and returns a self-contained scannable SVG QR code.
    pub async fn qr_init(&self) -> Result<NeteaseQrInit, String> {
        let (resp, _) = self
            .post_weapi("/weapi/login/qrcode/unikey", &json!({ "type": 1 }))
            .await?;

        let key = resp
            .get("unikey")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("NetEase QR init failed: {resp}"))?
            .to_string();

        let qr_url = format!("https://music.163.com/login?codekey={key}");
        let qr_svg = render_qr_svg(&qr_url)?;

        Ok(NeteaseQrInit {
            key,
            qr_url,
            qr_svg,
        })
    }

    /// Polls NetEase QR code login state. On code 803 (authorized), persists `MUSIC_U` and fetches nickname.
    pub async fn qr_poll(&self, db: &Database, key: &str) -> Result<NeteaseQrPoll, String> {
        let (resp, set_cookies) = self
            .post_weapi(
                "/weapi/login/qrcode/client/login",
                &json!({ "key": key, "type": 1 }),
            )
            .await?;

        let code = resp.get("code").and_then(Value::as_i64).unwrap_or(0) as i32;
        let status = match code {
            800 => "expired",
            801 => "waiting",
            802 => "confirming",
            803 => "authorized",
            _ => "unknown",
        }
        .to_string();

        let mut user: Option<String> = None;

        if code == 803 {
            if let Some(music_u) = extract_music_u(&set_cookies) {
                {
                    let mut guard = self.auth.write().unwrap_or_else(|p| p.into_inner());
                    guard.music_u = Some(music_u.clone());
                }
                store_secret(KEYRING_COOKIE_USER, KV_COOKIE_KEY, &music_u, db);

                if let Ok(nick) = self.fetch_account_nickname().await {
                    user = nick.clone();
                    if let Some(ref n) = nick {
                        {
                            let mut guard = self.auth.write().unwrap_or_else(|p| p.into_inner());
                            guard.nickname = Some(n.clone());
                        }
                        store_secret(KEYRING_NICK_USER, KV_NICK_KEY, n, db);
                    }
                }
            }
        } else if code == 802 {
            user = resp
                .get("nickname")
                .and_then(Value::as_str)
                .map(String::from);
        }

        Ok(NeteaseQrPoll { code, status, user })
    }

    async fn fetch_account_nickname(&self) -> Result<Option<String>, String> {
        let (resp, _) = self
            .post_weapi("/weapi/w/nuser/account/get", &json!({}))
            .await?;
        let nick = resp
            .pointer("/profile/nickname")
            .and_then(Value::as_str)
            .or_else(|| resp.pointer("/account/userName").and_then(Value::as_str))
            .map(String::from);
        Ok(nick)
    }

    pub async fn search_songs(&self, query: &str, limit: usize) -> Result<Vec<Track>, String> {
        let (resp, _) = self
            .post_weapi(
                "/weapi/cloudsearch/get/web",
                &json!({
                    "s": query,
                    "type": 1,
                    "limit": limit.min(50),
                    "offset": 0,
                    "total": true
                }),
            )
            .await?;

        let songs = resp
            .pointer("/result/songs")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        Ok(songs.iter().filter_map(parse_netease_track).collect())
    }

    pub async fn search_albums(
        &self,
        query: &str,
        limit: usize,
    ) -> Result<Vec<AlbumSummary>, String> {
        let (resp, _) = self
            .post_weapi(
                "/weapi/cloudsearch/get/web",
                &json!({
                    "s": query,
                    "type": 10,
                    "limit": limit.min(40),
                    "offset": 0,
                    "total": true
                }),
            )
            .await?;

        let albums = resp
            .pointer("/result/albums")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        Ok(albums.iter().filter_map(parse_netease_album_summary).collect())
    }

    pub async fn get_album(&self, album_id: &str) -> Result<AlbumDetail, String> {
        let numeric_id = album_id
            .strip_prefix("netease:album:")
            .unwrap_or(album_id)
            .trim();
        let path = format!("/weapi/v1/album/{numeric_id}");
        let (resp, _) = self.post_weapi(&path, &json!({})).await?;

        let album_val = resp
            .get("album")
            .ok_or_else(|| format!("NetEase album not found: {album_id}"))?;

        let summary = parse_netease_album_summary(album_val)
            .ok_or_else(|| format!("Failed to parse NetEase album: {album_id}"))?;

        let songs = resp
            .get("songs")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let mut tracks: Vec<Track> = songs
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                let mut t = parse_netease_track(s)?;
                if t.track_number.is_none() {
                    t.track_number = Some((i + 1) as u32);
                }
                if t.artwork_url.is_none() {
                    t.artwork_url = summary.artwork_url.clone();
                    t.public_artwork_url = summary.artwork_url.clone();
                }
                if t.album_id.is_none() {
                    t.album_id = Some(summary.id.clone());
                }
                if t.album_title.is_empty() {
                    t.album_title = summary.title.clone();
                }
                Some(t)
            })
            .collect();

        tracks.sort_by_key(|t| (t.disc_number.unwrap_or(1), t.track_number.unwrap_or(u32::MAX)));
        let duration_ms: u64 = tracks.iter().map(|t| t.duration_ms).sum();
        let description = album_val
            .get("description")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(String::from);

        Ok(AlbumDetail {
            summary,
            duration_ms,
            tracks,
            copyright: album_val
                .get("company")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from),
            upc: None,
            musicbrainz_id: None,
            description,
            more_by_artist: Vec::new(),
        })
    }

    pub(crate) async fn get_song_stream(&self, song_id: &str) -> Result<Option<SongStream>, String> {
        let numeric_str = song_id
            .strip_prefix("netease:track:")
            .or_else(|| song_id.strip_prefix("netease:"))
            .unwrap_or(song_id)
            .trim();
        let id_num: u64 = numeric_str
            .parse()
            .map_err(|_| format!("Invalid NetEase song ID: {song_id}"))?;

        for (level, encode_type) in [
            ("jymaster", "flac"),
            ("hires", "flac"),
            ("lossless", "flac"),
            ("exhigh", "mp3"),
            ("higher", "mp3"),
            ("standard", "mp3"),
        ] {
            let (resp, _) = self
                .post_weapi(
                    "/weapi/song/enhance/player/url/v1",
                    &json!({
                        "ids": format!("[{id_num}]"),
                        "level": level,
                        "encodeType": encode_type
                    }),
                )
                .await?;

            if let Some(stream) = resp.pointer("/data/0").and_then(full_stream) {
                return Ok(Some(stream));
            }
        }

        Ok(None)
    }

    /// Fetches raw YRC (word-by-word), LRC, translated (`tlyric`), and romanized (`romalrc`) lyrics.
    /// Works even without authentication!
    pub async fn get_lyrics_raw(&self, song_id: u64) -> Result<NeteaseLyricsRaw, String> {
        let urls = [
            format!(
                "https://interface3.music.163.com/api/song/lyric/v1?os=pc&id={song_id}&lv=-1&kv=-1&tv=-1&rv=-1&yv=-1"
            ),
            format!(
                "https://music.163.com/api/song/lyric?os=pc&id={song_id}&lv=-1&kv=-1&tv=-1&rv=-1&yv=-1"
            ),
        ];

        let mut last_err = String::new();
        for url in &urls {
            match self
                .http
                .get(url)
                .header("Referer", "https://music.163.com/")
                .header("Cookie", self.cookie_header())
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(json_val) = resp.json::<Value>().await {
                        let yrc = json_val
                            .pointer("/yrc/lyric")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .map(String::from);
                        let lrc = json_val
                            .pointer("/lrc/lyric")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .map(String::from);
                        let tlyric = json_val
                            .pointer("/tlyric/lyric")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .map(String::from);
                        let romalrc = json_val
                            .pointer("/romalrc/lyric")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .map(String::from);
                        let klyric = json_val
                            .pointer("/klyric/lyric")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .map(String::from);

                        let is_instrumental = json_val
                            .get("nolyric")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                            || lrc
                                .as_deref()
                                .map(|s| s.contains("纯音乐，请欣赏") && s.lines().count() <= 3)
                                .unwrap_or(false);

                        return Ok(NeteaseLyricsRaw {
                            song_id,
                            yrc,
                            lrc,
                            tlyric,
                            romalrc,
                            klyric,
                            is_instrumental,
                        });
                    }
                }
                Ok(resp) => {
                    last_err = format!("HTTP {}", resp.status());
                }
                Err(e) => {
                    last_err = e.to_string();
                }
            }
        }

        Err(format!(
            "Failed to fetch NetEase lyrics for song {song_id}: {last_err}"
        ))
    }
}

// ---- Cryptography (Pure Rust WEAPI & EAPI) ----

fn aes_128_cbc_encrypt(plaintext: &[u8], key: &[u8; 16], iv: &[u8; 16]) -> Result<Vec<u8>, String> {
    let padded_len = ((plaintext.len() / 16) + 1) * 16;
    let mut buf = vec![0u8; padded_len];
    buf[..plaintext.len()].copy_from_slice(plaintext);

    let ct = Aes128CbcEnc::new(key.into(), iv.into())
        .encrypt_padded_mut::<Pkcs7>(&mut buf, plaintext.len())
        .map_err(|e| format!("AES-CBC pad error: {e:?}"))?;
    Ok(ct.to_vec())
}

pub fn weapi_encrypt(json_body: &str) -> Result<(String, String), String> {
    let mut rng = rand::thread_rng();
    let mut secret_key = [0u8; 16];
    for b in &mut secret_key {
        let idx = rng.gen_range(0..BASE62_CHARS.len());
        *b = BASE62_CHARS[idx];
    }

    let first_pass = aes_128_cbc_encrypt(json_body.as_bytes(), WEAPI_PRESET_KEY, WEAPI_IV)?;
    let first_b64 = BASE64.encode(&first_pass);

    let second_pass = aes_128_cbc_encrypt(first_b64.as_bytes(), &secret_key, WEAPI_IV)?;
    let params = BASE64.encode(&second_pass);

    let mut reversed_key = secret_key;
    reversed_key.reverse();

    let m = BigUint::from_bytes_be(&reversed_key);
    let e = BigUint::parse_bytes(WEAPI_RSA_EXPONENT_HEX.as_bytes(), 16)
        .ok_or("invalid RSA exponent")?;
    let n = BigUint::parse_bytes(WEAPI_RSA_MODULUS_HEX.as_bytes(), 16)
        .ok_or("invalid RSA modulus")?;
    let enc = m.modpow(&e, &n);
    let enc_sec_key = format!("{enc:0>256x}");

    Ok((params, enc_sec_key))
}

#[allow(dead_code)]
pub fn eapi_encrypt(api_path: &str, json_body: &str) -> Result<String, String> {
    let message = format!("nobody{api_path}use{json_body}md5forencrypt");
    let digest = hex::encode(Md5::digest(message.as_bytes()));
    let text = format!("{api_path}-36cd479b6b5-{json_body}-36cd479b6b5-{digest}");
    let plaintext = text.as_bytes();
    let padded_len = ((plaintext.len() / 16) + 1) * 16;
    let mut buf = vec![0u8; padded_len];
    buf[..plaintext.len()].copy_from_slice(plaintext);

    let ct = Aes128EcbEnc::new(EAPI_KEY.into())
        .encrypt_padded_mut::<Pkcs7>(&mut buf, plaintext.len())
        .map_err(|e| format!("AES-ECB pad error: {e:?}"))?;
    Ok(hex::encode_upper(ct))
}

// ---- Credential Storage Helpers (Keyring + SQLite fallback) ----

fn store_secret(user: &str, kv_key: &str, value: &str, db: &Database) {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, user) {
        if let Err(e) = entry.set_password(value) {
            warn!("Keyring store warning ({user}): {e}");
        }
    }
    if let Err(e) = db.set_kv(kv_key, value) {
        warn!("DB secret store warning ({kv_key}): {e}");
    }
}

fn load_secret(user: &str, kv_key: &str, db: &Database) -> Option<String> {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, user) {
        if let Ok(pw) = entry.get_password() {
            if !pw.is_empty() {
                return Some(pw);
            }
        }
    }
    db.get_kv(kv_key).filter(|s| !s.is_empty())
}

fn delete_secret(user: &str, kv_key: &str, db: &Database) {
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, user) {
        let _ = entry.delete_credential();
    }
    let _ = db.delete_kv(kv_key);
}

fn extract_music_u(set_cookies: &[String]) -> Option<String> {
    for header in set_cookies {
        for part in header.split(';') {
            let trimmed = part.trim();
            if let Some(val) = trimmed.strip_prefix("MUSIC_U=") {
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

// ---- JSON Parsers ----

fn upgrade_netease_pic(url: &str) -> String {
    let https = url.replace("http://", "https://");
    if https.contains("?param=") {
        https
    } else {
        format!("{https}?param=800y800")
    }
}

fn parse_netease_track(v: &Value) -> Option<Track> {
    let id_num = v.get("id")?.as_u64()?;
    let title = v.get("name")?.as_str()?.to_string();

    let artists = v
        .get("ar")
        .or_else(|| v.get("artists"))
        .and_then(Value::as_array);

    let artist_name = artists
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.get("name").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown Artist".to_string());

    let artist_id = artists
        .and_then(|arr| arr.first())
        .and_then(|a| a.get("id").and_then(Value::as_u64))
        .map(|id| format!("netease:artist:{id}"));

    let al = v.get("al").or_else(|| v.get("album"));
    let album_title = al
        .and_then(|a| a.get("name").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let album_id = al
        .and_then(|a| a.get("id").and_then(Value::as_u64))
        .map(|id| format!("netease:album:{id}"));
    let artwork_url = al
        .and_then(|a| a.get("picUrl").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .map(upgrade_netease_pic);

    let duration_ms = v
        .get("dt")
        .or_else(|| v.get("duration"))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let track_number = v.get("no").and_then(Value::as_u64).map(|n| n as u32);
    let disc_number = v
        .get("cd")
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<u32>().ok());

    let publish_year = v
        .get("publishTime")
        .and_then(Value::as_i64)
        .and_then(|ms| chrono::DateTime::from_timestamp_millis(ms))
        .map(|dt| dt.format("%Y").to_string().parse::<i32>().ok())
        .flatten();

    Some(Track {
        id: format!("netease:{id_num}"),
        provider: ProviderKind::Netease,
        provider_id: id_num.to_string(),
        title,
        artist_name,
        artist_id,
        album_title,
        album_id,
        album_artist: None,
        track_number,
        disc_number,
        duration_ms,
        artwork_url: artwork_url.clone(),
        public_artwork_url: artwork_url,
        preview_url: None,
        stream_uri: Some(format!("netease:{id_num}")),
        isrc: None,
        release_year: publish_year,
        explicit: false,
        bitrate_kbps: None,
        format: Some("NETEASE".to_string()),
        is_favorite: false,
        is_preview_only: false,
    })
}

fn parse_netease_album_summary(v: &Value) -> Option<AlbumSummary> {
    let id_num = v.get("id")?.as_u64()?;
    let title = v.get("name")?.as_str()?.to_string();

    let artist_name = v
        .pointer("/artist/name")
        .and_then(Value::as_str)
        .or_else(|| {
            v.get("artists")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(|x| x.get("name"))
                .and_then(Value::as_str)
        })
        .unwrap_or("Unknown Artist")
        .to_string();

    let artist_id = v
        .pointer("/artist/id")
        .and_then(Value::as_u64)
        .map(|id| format!("netease:artist:{id}"));

    let artwork_url = v
        .get("picUrl")
        .or_else(|| v.get("blurPicUrl"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(upgrade_netease_pic);

    let (release_date, release_year) = match v
        .get("publishTime")
        .and_then(Value::as_i64)
        .filter(|&ms| ms > 0)
        .and_then(chrono::DateTime::from_timestamp_millis)
    {
        Some(dt) => {
            let date_str = dt.format("%Y-%m-%d").to_string();
            let yr = dt.format("%Y").to_string().parse::<i32>().ok();
            (Some(date_str), yr)
        }
        None => (None, None),
    };

    let release_type = match v
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "ep/single" | "ep" => ReleaseType::Ep,
        "single" => ReleaseType::Single,
        "compilation" | "合集" => ReleaseType::Compilation,
        _ => ReleaseType::Album,
    };

    let track_count = v.get("size").and_then(Value::as_u64).map(|n| n as u32);
    let label = v
        .get("company")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from);

    Some(AlbumSummary {
        id: format!("netease:album:{id_num}"),
        provider: ProviderKind::Netease,
        provider_id: id_num.to_string(),
        title,
        artist_name,
        artist_id,
        artwork_url,
        release_date,
        release_year,
        release_type,
        track_count,
        genre: None,
        label,
        catalog_number: None,
        is_saved: false,
    })
}

// ---- Pure-Rust ISO/IEC 18004 QR Code (Versions 1..=6, Level L) SVG Generator ----

struct QrVersionSpec {
    version: usize,
    size: usize,
    data_codewords: usize,
    ec_per_block: usize,
    num_blocks: usize,
    align_coord: Option<usize>,
}

const QR_SPECS_L: &[QrVersionSpec] = &[
    QrVersionSpec { version: 1, size: 21, data_codewords: 19,  ec_per_block: 7,  num_blocks: 1, align_coord: None },
    QrVersionSpec { version: 2, size: 25, data_codewords: 34,  ec_per_block: 10, num_blocks: 1, align_coord: Some(18) },
    QrVersionSpec { version: 3, size: 29, data_codewords: 55,  ec_per_block: 15, num_blocks: 1, align_coord: Some(22) },
    QrVersionSpec { version: 4, size: 33, data_codewords: 80,  ec_per_block: 20, num_blocks: 1, align_coord: Some(26) },
    QrVersionSpec { version: 5, size: 37, data_codewords: 108, ec_per_block: 26, num_blocks: 1, align_coord: Some(30) },
    QrVersionSpec { version: 6, size: 41, data_codewords: 136, ec_per_block: 18, num_blocks: 2, align_coord: Some(34) },
];

fn gf_mul(mut a: u8, mut b: u8) -> u8 {
    let mut res = 0u8;
    for _ in 0..8 {
        if (b & 1) != 0 {
            res ^= a;
        }
        let hi = (a & 0x80) != 0;
        a <<= 1;
        if hi {
            a ^= 0x1D; // x^8 + x^4 + x^3 + x^2 + 1
        }
        b >>= 1;
    }
    res
}

fn rs_generator(degree: usize) -> Vec<u8> {
    let mut poly = vec![1u8];
    let mut root = 1u8;
    for _ in 0..degree {
        let mut next = vec![0u8; poly.len() + 1];
        for (i, &c) in poly.iter().enumerate() {
            next[i] ^= c;
            next[i + 1] ^= gf_mul(c, root);
        }
        poly = next;
        root = gf_mul(root, 2);
    }
    poly
}

fn rs_remainder(data: &[u8], ec_len: usize) -> Vec<u8> {
    let gen = rs_generator(ec_len);
    let mut rem = vec![0u8; ec_len];
    for &byte in data {
        let factor = byte ^ rem[0];
        rem.remove(0);
        rem.push(0);
        for i in 0..ec_len {
            rem[i] ^= gf_mul(gen[i + 1], factor);
        }
    }
    rem
}

fn encode_qr_format_bits(mask: usize) -> u16 {
    // EC Level L = 0b01
    let data = ((0b01u16) << 3) | (mask as u16 & 0b111);
    let mut rem = data << 10;
    for i in (0..5).rev() {
        if ((rem >> (i + 10)) & 1) != 0 {
            rem ^= 0x537 << i;
        }
    }
    ((data << 10) | rem) ^ 0x5412
}

pub fn render_qr_svg(text: &str) -> Result<String, String> {
    let bytes = text.as_bytes();
    // Byte mode overhead: 4 bits mode + 8 bits len = 12 bits -> needs ceil((12 + 8*N)/8) = N + 2 bytes
    let spec = QR_SPECS_L
        .iter()
        .find(|s| bytes.len() + 2 <= s.data_codewords)
        .ok_or_else(|| format!("QR payload too long ({} bytes)", bytes.len()))?;

    // 1. Build bit stream: Mode 0100 (Byte), 8-bit length, payload, terminator, pad to bytes, pad codewords
    let mut bits: Vec<bool> = Vec::with_capacity(spec.data_codewords * 8);
    let push_bits = |bits: &mut Vec<bool>, val: u32, count: usize| {
        for i in (0..count).rev() {
            bits.push(((val >> i) & 1) != 0);
        }
    };
    push_bits(&mut bits, 0b0100, 4);
    push_bits(&mut bits, bytes.len() as u32, 8);
    for &b in bytes {
        push_bits(&mut bits, b as u32, 8);
    }
    let cap_bits = spec.data_codewords * 8;
    let term = (cap_bits - bits.len()).min(4);
    push_bits(&mut bits, 0, term);
    while bits.len() % 8 != 0 {
        bits.push(false);
    }
    let mut data_cw: Vec<u8> = bits
        .chunks(8)
        .map(|ch| {
            let mut v = 0u8;
            for &bit in ch {
                v = (v << 1) | u8::from(bit);
            }
            v
        })
        .collect();
    let pad_bytes = [0xECu8, 0x11u8];
    let mut pad_idx = 0;
    while data_cw.len() < spec.data_codewords {
        data_cw.push(pad_bytes[pad_idx % 2]);
        pad_idx += 1;
    }

    // 2. Reed-Solomon EC & interleaving across blocks
    let block_data_len = spec.data_codewords / spec.num_blocks;
    let mut data_blocks: Vec<&[u8]> = Vec::with_capacity(spec.num_blocks);
    let mut ec_blocks: Vec<Vec<u8>> = Vec::with_capacity(spec.num_blocks);
    for b in 0..spec.num_blocks {
        let slice = &data_cw[b * block_data_len..(b + 1) * block_data_len];
        data_blocks.push(slice);
        ec_blocks.push(rs_remainder(slice, spec.ec_per_block));
    }

    let mut final_cw: Vec<u8> =
        Vec::with_capacity(spec.data_codewords + spec.num_blocks * spec.ec_per_block);
    for i in 0..block_data_len {
        for blk in &data_blocks {
            final_cw.push(blk[i]);
        }
    }
    for i in 0..spec.ec_per_block {
        for ec in &ec_blocks {
            final_cw.push(ec[i]);
        }
    }

    // 3. Place function patterns
    let n = spec.size;
    let mut modules = vec![vec![false; n]; n];
    let mut is_func = vec![vec![false; n]; n];

    let set_func = |modules: &mut [Vec<bool>], is_func: &mut [Vec<bool>], r: usize, c: usize, dark: bool| {
        modules[r][c] = dark;
        is_func[r][c] = true;
    };

    // Finder patterns + separators
    for &(fr, fc) in &[(0usize, 0usize), (0, n - 7), (n - 7, 0)] {
        for dr in -1i32..=7 {
            for dc in -1i32..=7 {
                let r = fr as i32 + dr;
                let c = fc as i32 + dc;
                if r < 0 || c < 0 || r >= n as i32 || c >= n as i32 {
                    continue;
                }
                let dark = if dr < 0 || dc < 0 || dr > 6 || dc > 6 {
                    false
                } else {
                    let dist = (dr - 3).abs().max((dc - 3).abs());
                    dist != 2
                };
                set_func(&mut modules, &mut is_func, r as usize, c as usize, dark);
            }
        }
    }

    // Timing patterns
    for i in 8..(n - 8) {
        let dark = i % 2 == 0;
        set_func(&mut modules, &mut is_func, 6, i, dark);
        set_func(&mut modules, &mut is_func, i, 6, dark);
    }

    // Alignment pattern (for versions 2..=6 there is one at (align_coord, align_coord))
    if let Some(ac) = spec.align_coord {
        for dr in -2i32..=2 {
            for dc in -2i32..=2 {
                let dark = dr.abs().max(dc.abs()) != 1;
                set_func(
                    &mut modules,
                    &mut is_func,
                    (ac as i32 + dr) as usize,
                    (ac as i32 + dc) as usize,
                    dark,
                );
            }
        }
    }

    // Reserve format information strips + dark module
    for i in 0..9 {
        if i != 6 {
            is_func[8][i] = true;
            is_func[i][8] = true;
        }
    }
    for i in 0..8 {
        is_func[8][n - 1 - i] = true;
        is_func[n - 1 - i][8] = true;
    }
    set_func(&mut modules, &mut is_func, 4 * spec.version + 9, 8, true);

    // 4. Zig-zag place codeword bits
    let mut bit_idx = 0usize;
    let total_bits = final_cw.len() * 8;
    let mut col = n as i32 - 1;
    let mut upward = true;
    while col >= 0 {
        if col == 6 {
            col -= 1;
        }
        for step in 0..n {
            let row = if upward { n - 1 - step } else { step };
            for dx in 0..2 {
                let c = (col - dx) as usize;
                if !is_func[row][c] {
                    let dark = if bit_idx < total_bits {
                        ((final_cw[bit_idx / 8] >> (7 - (bit_idx % 8))) & 1) != 0
                    } else {
                        false
                    };
                    modules[row][c] = dark;
                    bit_idx += 1;
                }
            }
        }
        upward = !upward;
        col -= 2;
    }

    // 5. Evaluate masks 0..8 and pick lowest penalty
    let mut best_grid = modules.clone();
    let mut best_penalty = u32::MAX;

    for mask in 0..8 {
        let mut grid = modules.clone();
        for r in 0..n {
            for c in 0..n {
                if !is_func[r][c] {
                    let invert = match mask {
                        0 => (r + c) % 2 == 0,
                        1 => r % 2 == 0,
                        2 => c % 3 == 0,
                        3 => (r + c) % 3 == 0,
                        4 => ((r / 2) + (c / 3)) % 2 == 0,
                        5 => (r * c) % 2 + (r * c) % 3 == 0,
                        6 => ((r * c) % 2 + (r * c) % 3) % 2 == 0,
                        _ => ((r + c) % 2 + (r * c) % 3) % 2 == 0,
                    };
                    if invert {
                        grid[r][c] = !grid[r][c];
                    }
                }
            }
        }

        // Write format bits
        let fmt = encode_qr_format_bits(mask);
        for i in 0..15 {
            let bit = ((fmt >> i) & 1) != 0;
            // Copy 1 (around top-left)
            if i < 6 {
                grid[i][8] = bit;
            } else if i < 8 {
                grid[i + 1][8] = bit;
            } else {
                grid[8][14 - i] = bit;
            }
            // Copy 2 (top-right & bottom-left)
            if i < 8 {
                grid[8][n - 1 - i] = bit;
            } else {
                grid[n - 15 + i][8] = bit;
            }
        }

        let penalty = qr_penalty(&grid);
        if penalty < best_penalty {
            best_penalty = penalty;
            best_grid = grid;
        }
    }

    // 6. Render crisp architectural SVG with 4-module quiet zone
    let quiet = 4usize;
    let total = n + quiet * 2;
    let mut path = String::with_capacity(n * n * 6);
    for (r, row) in best_grid.iter().enumerate() {
        for (c, &dark) in row.iter().enumerate() {
            if dark {
                path.push_str(&format!("M{} {}h1v1h-1z", c + quiet, r + quiet));
            }
        }
    }

    Ok(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {total} {total}\" shape-rendering=\"crispEdges\"><rect width=\"{total}\" height=\"{total}\" fill=\"#EAE4D3\"/><path d=\"{path}\" fill=\"#0D0F0C\"/></svg>"
    ))
}

fn qr_penalty(grid: &[Vec<bool>]) -> u32 {
    let n = grid.len();
    let mut penalty = 0u32;

    // Rule 1: runs of >= 5 same color in rows and columns
    for r in 0..n {
        let mut run = 1u32;
        for c in 1..n {
            if grid[r][c] == grid[r][c - 1] {
                run += 1;
            } else {
                if run >= 5 {
                    penalty += 3 + (run - 5);
                }
                run = 1;
            }
        }
        if run >= 5 {
            penalty += 3 + (run - 5);
        }
    }
    for c in 0..n {
        let mut run = 1u32;
        for r in 1..n {
            if grid[r][c] == grid[r - 1][c] {
                run += 1;
            } else {
                if run >= 5 {
                    penalty += 3 + (run - 5);
                }
                run = 1;
            }
        }
        if run >= 5 {
            penalty += 3 + (run - 5);
        }
    }

    // Rule 2: 2x2 blocks
    for r in 0..(n - 1) {
        for c in 0..(n - 1) {
            let v = grid[r][c];
            if grid[r][c + 1] == v && grid[r + 1][c] == v && grid[r + 1][c + 1] == v {
                penalty += 3;
            }
        }
    }

    // Rule 4: dark ratio balance
    let dark: usize = grid.iter().flatten().filter(|&&b| b).count();
    let total = n * n;
    let pct = (dark * 100) / total;
    let diff = pct.abs_diff(50) / 5;
    penalty += (diff as u32) * 10;

    penalty
}
