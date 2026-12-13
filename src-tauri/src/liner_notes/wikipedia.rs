//! Album-level fallback for unavailable release archives. Only accept an exact
//! album infobox title/artist, and never infer track credits from an album credit.
use super::*;

const API: &str = "https://en.wikipedia.org/w/api.php";
const PREFIX: &str = "wiki:";

fn clean(raw: &str) -> String {
    let mut text = raw
        .split("<ref")
        .next()
        .unwrap_or_default()
        .replace("'''", "")
        .replace("''", "");
    while let Some((before, rest)) = text.split_once("[[") {
        let Some((link, after)) = rest.split_once("]]") else {
            break;
        };
        text = format!(
            "{}{}{}",
            before,
            link.rsplit('|').next().unwrap_or_default(),
            after
        );
    }
    text.trim().trim_start_matches('*').trim().to_owned()
}

fn field(body: &str, key: &str) -> Option<String> {
    let val = body.lines().find_map(|line| {
        let (field, val) = line.trim().strip_prefix('|')?.split_once('=')?;
        field.trim().eq_ignore_ascii_case(key).then(|| clean(val))
    })?;
    (!val.is_empty() && !val.contains(['{', '<', '|'])).then_some(val)
}

fn album(page: &Value) -> Option<(&str, String, String)> {
    let body = page.pointer("/revisions/0/slots/main/content")?.as_str()?;
    let at = body.to_lowercase().find("{{infobox album")?;
    let meta = body.get(at..)?;
    Some((body, field(meta, "name")?, field(meta, "artist")?))
}

fn people(body: &str) -> Vec<PersonnelSection> {
    let mut active = false;
    let mut sections: Vec<PersonnelSection> = Vec::new();
    let mut group = SEC_MUSICIANS;
    for line in body.lines().map(str::trim) {
        if line.starts_with("==") && !line.starts_with("===") {
            active = matches!(
                line.trim_matches('=').trim().to_lowercase().as_str(),
                "personnel" | "credits" | "credits and personnel" | "personnel and credits"
            );
            continue;
        }
        if !active {
            continue;
        }
        if !line.starts_with('*') {
            let heading = line.trim_matches(['=', '\'']).trim().to_lowercase();
            if heading.contains("production") {
                group = SEC_PRODUCTION;
            } else if heading.contains("artwork") || heading.contains("design") {
                group = SEC_ART;
            } else if heading.contains("musicians") || heading.contains("performers") {
                group = SEC_MUSICIANS;
            }
            continue;
        }
        let raw = line.trim_start_matches('*').trim();
        let Some((who, role)) = [" – ", " — ", " - "]
            .iter()
            .find_map(|sep| raw.split_once(sep))
        else {
            continue;
        };
        let name = clean(who);
        let role = clean(role);
        if name.is_empty()
            || name.len() > 90
            || role.is_empty()
            || role.len() > 350
            || name.contains(['{', '<', '|'])
            || role.contains(['{', '<', '|'])
        {
            continue;
        }
        let target = who
            .strip_prefix("[[")
            .and_then(|x| x.split_once("]]"))
            .and_then(|(link, _)| link.split('|').next())
            .unwrap_or(&name);
        let mbid = format!("{PREFIX}{target}");
        let section = if role.to_lowercase().contains("produc") {
            SEC_PRODUCTION
        } else {
            group
        };
        let person = PersonnelEntry {
            mbid,
            name,
            roles: vec![role],
            tracks: vec![],
            all_tracks: false,
        };
        if let Some(sec) = sections.iter_mut().find(|s| s.section == section) {
            if !sec.people.iter().any(|p| p.mbid == person.mbid) {
                sec.people.push(person);
            }
        } else {
            sections.push(PersonnelSection {
                section: section.into(),
                people: vec![person],
            });
        }
    }
    sections
}

fn link(title: &str) -> String {
    format!(
        "https://en.wikipedia.org/wiki/{}",
        urlencoding::encode(&title.replace(' ', "_"))
    )
}

async fn pages(ctx: &LinerCtx<'_>, query: &str) -> Option<Vec<Value>> {
    let url=format!("{API}?action=query&format=json&formatversion=2&prop=revisions%7Cextracts&exintro=1&explaintext=1&exchars=800&exlimit=10&rvprop=content&rvslots=main&redirects=1&{query}");
    let value = side_get(ctx.http, &url).await?;
    match value.pointer("/query/pages")? {
        Value::Array(pages) => Some(pages.to_vec()),
        _ => None,
    }
}

pub(super) async fn fallback(ctx: &LinerCtx<'_>, q: &LinerNotesQuery) -> Option<LinerNotes> {
    let mut base = q.title.as_str();
    for sep in [" (", " [", " - "] {
        if let Some((prefix, _)) = base.split_once(sep) {
            if norm_title(prefix) == norm_title(&q.title) {
                base = prefix;
                break;
            }
        }
    }
    if base.is_empty()
        || q.artist_name.is_empty()
        || base.contains('|')
        || q.artist_name.contains('|')
    {
        return None;
    }
    let candidates = format!("{base} ({} album)|{base} (album)|{base}", q.artist_name);
    let results = pages(ctx, &format!("titles={}", urlencoding::encode(&candidates))).await?;
    for page in results {
        let Some((body, title, artist)) = album(&page) else {
            continue;
        };
        if norm_title(&title) != norm_title(base) || norm_name(&artist) != norm_name(&q.artist_name)
        {
            continue;
        }
        let url = link(s(&page, "title")?);
        let mut doc = not_found(q);
        doc.status = "found".into();
        doc.matched_by = Some("Wikipedia album and artist".into());
        doc.confidence = 1.0;
        doc.credits_note = Some(
            "Album credits from Wikipedia. Individual editions and bonus tracks may differ.".into(),
        );
        doc.history = Some(History {
            first_release_date: None,
            edition_count: None,
            summary: owned(&page, "extract"),
            source_title: Some("Wikipedia contributors · CC BY-SA".into()),
            source_url: Some(url.clone()),
        });
        doc.sources.push(SourceLink {
            label: format!("Wikipedia · {title}"),
            url,
            kind: "wikipedia".into(),
        });
        doc.personnel = people(body);
        for section in &doc.personnel {
            for p in &section.people {
                doc.contributors.push(Contributor {
                    mbid: p.mbid.clone(),
                    name: p.name.clone(),
                    disambiguation: None,
                    roles: p.roles.clone(),
                    sections: vec![section.section.clone()],
                    tracks: vec![],
                    is_primary_artist: norm_name(&p.name) == norm_name(&artist),
                    weight: if section.section == SEC_PRODUCTION {
                        10
                    } else {
                        5
                    },
                });
            }
        }
        doc.contributors
            .sort_by_key(|c| std::cmp::Reverse(c.weight));
        doc.release = Some(ReleaseInfo {
            title,
            artist_credit: artist,
            primary_type: Some("Album".into()),
            ..Default::default()
        });
        return Some(doc);
    }
    None
}

pub(super) async fn records(ctx: &LinerCtx<'_>, id: &str) -> Result<ContributorRecords, String> {
    let target = id.strip_prefix(PREFIX).ok_or("Missing contributor")?;
    if target.len() > 125 || target.is_empty() || target.contains(['|', '[', ']', '{', '}', '"']) {
        return Err("Invalid contributor".into());
    }
    let key = format!("liner:wiki:records:v1:{target}");
    if let Some(hit) = ctx.cache_get::<ContributorRecords>(&key) {
        return Ok(hit);
    }
    let name = target.split(" (").next().unwrap_or(target);
    let search = format!("hastemplate:\"Infobox album\" \"{name}\"");
    let query = format!(
        "generator=search&gsrlimit=8&gsrsearch={}",
        urlencoding::encode(&search)
    );
    let results = pages(ctx, &query)
        .await
        .ok_or("No further album credits available from Wikipedia.")?;
    let mut records = Vec::new();
    for page in results {
        let Some((body, title, artist)) = album(&page) else {
            continue;
        };
        let mut roles: Vec<String> = people(body)
            .into_iter()
            .flat_map(|s| s.people)
            .filter(|p| p.mbid == id)
            .flat_map(|p| p.roles)
            .collect();
        if roles.is_empty()
            && field(body, "producer").is_some_and(|p| norm_name(&p) == norm_name(name))
        {
            roles.push("Producer".into());
        }
        let own = norm_name(&artist) == norm_name(name);
        if roles.is_empty() && !own {
            continue;
        }
        records.push(ContributorRecord {
            release_mbid: None,
            release_group_mbid: None,
            url: link(s(&page, "title").unwrap_or(&title)),
            primary_type: Some("Album".into()),
            title,
            artist: Some(artist),
            year: None,
            roles,
            own,
            cover_url: None,
        });
    }
    let data = ContributorRecords {
        mbid: id.into(),
        name: name.into(),
        disambiguation: None,
        kind: None,
        area: None,
        begin: None,
        end: None,
        url: link(target),
        records,
        fetched_at: now_ts(),
    };
    ctx.cache_put(&key, &data, 86400);
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scopes_credits_to_album_personnel() {
        let rows=people("==Personnel==\n* [[One (guitarist)|One]] – guitar\n=== Production ===\n* Two — engineer\n==Notes==\n* Three – author");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].people[0].name, "One");
        assert_eq!(rows[1].section, SEC_PRODUCTION);
    }
    #[tokio::test]
    #[ignore]
    async fn live_grace_fallback() {
        let limiter = MusicBrainzLimiter::new();
        let ctx = LinerCtx {
            http: liner_http(),
            limiter: &limiter,
            db: None,
        };
        let q = LinerNotesQuery {
            title: "Grace (Legacy Edition)".into(),
            artist_name: "Jeff Buckley".into(),
            ..Default::default()
        };
        let notes = fallback(&ctx, &q).await.unwrap();
        let producer = notes
            .contributors
            .iter()
            .find(|c| c.name == "Andy Wallace")
            .unwrap();
        assert!(notes.contributors.iter().any(|c| c.name == "Gary Lucas"));
        assert!(!records(&ctx, &producer.mbid)
            .await
            .unwrap()
            .records
            .is_empty());
    }
}
