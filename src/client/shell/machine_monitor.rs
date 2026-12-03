use super::*;
use serde::Deserialize;
use std::io::Read;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::{Duration, Instant};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

const MAX_BYTES: u64 = 256 * 1024;
const HOSTS: [(&str, &str); 5] = [
    ("omen", "Omen"),
    ("sid-vm", "Sid VM"),
    ("helsinki", "VPS Helsinki"),
    ("singapore", "VPS Singapore"),
    ("vgn-cloud01", "VPS VGN Hel"),
];

#[derive(Debug, Deserialize)]
pub(super) struct Snapshot {
    version: u32,
    generated_at: String,
    poll_seconds: u64,
    hosts: Vec<Host>,
    temporary: Temporary,
}
#[derive(Debug, Deserialize)]
struct Host {
    id: String,
    status: String,
    sampled_at: Option<String>,
    cpu_percent: Option<f64>,
    memory_used_bytes: Option<u64>,
    memory_total_bytes: Option<u64>,
    disk_used_bytes: Option<u64>,
    disk_total_bytes: Option<u64>,
    cpu_count: Option<u32>,
}
#[derive(Debug, Deserialize)]
struct Temporary {
    status: String,
    sampled_at: Option<String>,
    providers: Vec<Provider>,
    resources: Vec<Resource>,
}
#[derive(Debug, Deserialize)]
struct Provider {
    id: String,
    status: String,
}
#[derive(Debug, Deserialize)]
struct Resource {
    label: String,
    kind: String,
    state: String,
    elapsed_seconds: Option<u64>,
    elapsed_basis: String,
    cpu_percent: Option<f64>,
    gpu_percent: Option<f64>,
}

#[derive(Debug, PartialEq)]
enum Line {
    Text(String, bool),
    Bar(&'static str, Option<f64>),
    Rule,
    Detail(String),
    Disk(Option<f64>, Option<u64>),
    Pair(String, String),
}

pub(super) struct MonitorPanel {
    pub(super) expanded: bool,
    pub(super) scroll: usize,
    snapshot: Option<Snapshot>,
    error: Option<String>,
    reader: Option<Receiver<Result<Snapshot, String>>>,
    last_tick: Option<Instant>,
    now: i64,
}
impl Default for MonitorPanel {
    fn default() -> Self {
        Self {
            expanded: true,
            scroll: 0,
            snapshot: None,
            error: None,
            reader: None,
            last_tick: None,
            now: OffsetDateTime::now_utc().unix_timestamp(),
        }
    }
}

fn snapshot_path() -> PathBuf {
    std::env::var_os("HERDR_MONITOR_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(crate::config::state_dir)
                .join("herdr")
                .join("monitor")
                .join("snapshot.json")
        })
}
fn read_snapshot(path: &std::path::Path) -> Result<Snapshot, String> {
    let file = std::fs::File::open(path).map_err(|_| "Monitor data unavailable".to_owned())?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Monitor read failed".to_owned())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Monitor file too large".to_owned());
    }
    decode(&bytes)
}
fn decode(bytes: &[u8]) -> Result<Snapshot, String> {
    let snapshot: Snapshot =
        serde_json::from_slice(bytes).map_err(|_| "Invalid monitor data".to_owned())?;
    if snapshot.version != 1
        || snapshot.hosts.len() > 16
        || snapshot.temporary.resources.len() > 32
        || snapshot.temporary.providers.len() > 8
        || timestamp(&snapshot.generated_at).is_none()
    {
        return Err("Unsupported monitor data".to_owned());
    }
    Ok(snapshot)
}
fn timestamp(value: &str) -> Option<i64> {
    OffsetDateTime::parse(value, &Rfc3339)
        .ok()
        .map(|t| t.unix_timestamp())
}
fn fresh(value: Option<&str>, now: i64, max_age: i64) -> bool {
    value
        .and_then(timestamp)
        .is_some_and(|t| t <= now + 5 && now.saturating_sub(t) <= max_age)
}
fn percent(value: Option<f64>) -> Option<f64> {
    value.filter(|n| n.is_finite() && (0.0..=100.0).contains(n))
}
fn clean(value: &str) -> String {
    value.chars().filter(|c| !c.is_control()).take(48).collect()
}
fn elapsed(resource: &Resource, snapshot: &Snapshot, now: i64) -> Option<u64> {
    let seconds = resource
        .elapsed_seconds
        .filter(|_| matches!(resource.elapsed_basis.as_str(), "created" | "uptime"))?;
    let delta = if resource.state == "running" || resource.elapsed_basis == "created" {
        now.saturating_sub(timestamp(&snapshot.generated_at).unwrap_or(now)).max(0) as u64
    } else {
        0
    };
    Some(seconds.saturating_add(delta))
}
fn format_elapsed(seconds: Option<u64>) -> String {
    seconds
        .map(|seconds| format!("{:02}:{:02}:{:02}", seconds / 3600, seconds / 60 % 60, seconds % 60))
        .unwrap_or_else(|| "unknown".into())
}

impl MonitorPanel {
    pub(super) fn new(expanded: bool) -> Self {
        Self {
            expanded,
            ..Self::default()
        }
    }
    pub(super) fn tick(&mut self, now: Instant) -> bool {
        if self
            .last_tick
            .is_some_and(|last| now.saturating_duration_since(last) < Duration::from_secs(1))
        {
            return false;
        }
        let previous = self.lines();
        self.last_tick = Some(now);
        self.now = OffsetDateTime::now_utc().unix_timestamp();
        if self.reader.is_none() {
            let (tx, rx) = mpsc::sync_channel(1);
            let path = snapshot_path();
            match std::thread::Builder::new()
                .name("herdr-monitor".into())
                .spawn(move || loop {
                    match tx.try_send(read_snapshot(&path)) {
                        Err(mpsc::TrySendError::Disconnected(_)) => break,
                        _ => {}
                    }
                    std::thread::sleep(Duration::from_secs(2));
                }) {
                Ok(_) => self.reader = Some(rx),
                Err(_) => self.error = Some("Monitor reader unavailable".into()),
            }
        }
        if let Some(reader) = &self.reader {
            match reader.try_recv() {
                Ok(Ok(snapshot)) => {
                    self.snapshot = Some(snapshot);
                    self.error = None;
                }
                Ok(Err(error)) => {
                    self.snapshot = None;
                    self.error = Some(error);
                }
                Err(TryRecvError::Disconnected) => {
                    self.reader = None;
                    self.error = Some("Monitor reader stopped".into());
                }
                Err(TryRecvError::Empty) => {}
            }
        }
        self.expanded && previous != self.lines()
    }

    fn lines(&self) -> Vec<Line> {
        let mut lines = Vec::new();
        let Some(snapshot) = self.snapshot.as_ref() else {
            lines.push(Line::Text(
                self.error
                    .clone()
                    .unwrap_or_else(|| "Waiting for monitor data".into()),
                false,
            ));
            return lines;
        };
        let age_limit = snapshot
            .poll_seconds
            .clamp(15, 60)
            .saturating_mul(3)
            .max(45) as i64;
        let current = fresh(Some(&snapshot.generated_at), self.now, age_limit);
        if !current {
            lines.push(Line::Text("STALE - last known data".into(), true));
        }
        for (id, label) in HOSTS {
            lines.push(Line::Rule);
            lines.push(Line::Text(label.into(), true));
            let host = snapshot.hosts.iter().find(|host| host.id == id);
            let Some(host) = host.filter(|h| {
                h.status == "ok" && fresh(h.sampled_at.as_deref(), self.now, age_limit) && current
            }) else {
                lines.push(Line::Text(
                    if current {
                        "  unavailable / stale"
                    } else {
                        "  stale"
                    }
                    .into(),
                    false,
                ));
                continue;
            };
            lines.push(Line::Bar("CPU", percent(host.cpu_percent)));
            let total = host.memory_total_bytes.filter(|total| *total > 0);
            let memory = host
                .memory_used_bytes
                .zip(total)
                .filter(|(used, total)| used <= total);
            lines.push(Line::Bar(
                "RAM",
                memory.map(|(used, total)| used as f64 / total as f64 * 100.0),
            ));
            let disk_total = host.disk_total_bytes.filter(|total| *total > 0);
            let disk_percent = host
                .disk_used_bytes
                .zip(disk_total)
                .filter(|(used, total)| used <= total)
                .map(|(used, total)| used as f64 / total as f64 * 100.0);
            lines.push(Line::Disk(disk_percent, disk_total));
            let cores = host
                .cpu_count
                .filter(|n| *n > 0)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "?".into());
            lines.push(Line::Detail(format!("{cores} CPU")));
        }
        let temporary = &snapshot.temporary;
        lines.push(Line::Rule);
        lines.push(Line::Text("Temporary compute".into(), true));
        let temp_fresh = current && fresh(temporary.sampled_at.as_deref(), self.now, 180);
        if !temp_fresh {
            lines.push(Line::Text("  resource data stale".into(), false));
            return lines;
        }
        let inventory_complete = ["hetzner", "runpod"].iter().all(|id| {
            temporary
                .providers
                .iter()
                .any(|provider| provider.id == *id && provider.status == "ok")
        });
        for id in ["hetzner", "runpod"] {
            if !temporary
                .providers
                .iter()
                .any(|provider| provider.id == id && provider.status == "ok")
            {
                lines.push(Line::Text(format!("  {id} unavailable"), false));
            }
        }
        let active: Vec<_> = temporary
            .resources
            .iter()
            .filter(|r| r.kind == "rented_cpu" || r.state != "stopped")
            .collect();
        if active.is_empty() {
            lines.push(Line::Text(
                if temporary.status == "ok" && inventory_complete {
                    "  none active"
                } else {
                    "  active resources unknown"
                }
                .into(),
                false,
            ));
        }
        let rented: Vec<_> = active
            .iter()
            .copied()
            .filter(|resource| resource.kind == "rented_cpu")
            .collect();
        let rented_known = temporary.providers.iter().any(|provider| {
            provider.id == "hetzner" && provider.status == "ok"
        });
        if rented_known {
            let longest = rented.iter().try_fold(0, |longest, resource| {
                elapsed(resource, snapshot, self.now).map(|seconds| longest.max(seconds))
            });
            lines.push(Line::Text(format!("Rented CPU: {}", rented.len()), true));
            lines.push(Line::Text(
                format!("Longest: {}", if rented.is_empty() {
                    "--".into()
                } else {
                    format_elapsed(longest)
                }),
                false,
            ));
        } else {
            lines.push(Line::Text("Rented CPU: unknown".into(), true));
            lines.push(Line::Text("Longest: unknown".into(), false));
        }
        for resource in active {
            if resource.kind == "rented_cpu" {
                continue;
            }
            let kind = if resource.kind == "runpod" {
                "RunPod"
            } else {
                "Rented CPU"
            };
            lines.push(Line::Pair(kind.into(), clean(&resource.state)));
            lines.push(Line::Text(clean(&resource.label), false));
            let elapsed = format_elapsed(elapsed(resource, snapshot, self.now));
            let basis = if resource.elapsed_basis == "created" {
                "age"
            } else {
                "up"
            };
            lines.push(Line::Detail(format!("{basis} {elapsed}")));
            let usage = percent(if resource.kind == "runpod" {
                resource.gpu_percent
            } else {
                resource.cpu_percent
            });
            if usage.is_none() {
                lines.push(Line::Text("usage unavailable".into(), false));
            } else {
                lines.push(Line::Bar(
                    if resource.kind == "runpod" {
                        "GPU"
                    } else {
                        "CPU"
                    },
                    usage,
                ));
            }
        }
        lines
    }

    pub(super) fn height(&self, available: u16) -> u16 {
        if !self.expanded {
            return 0;
        }
        (self.lines().len().saturating_add(1).min(u16::MAX as usize) as u16)
            .min(available.saturating_sub(7))
    }
}

fn format_disk(percent: Option<f64>, total: Option<u64>, width: u16) -> String {
    let usage = percent
        .map(|value| format!("{value:.0}%"))
        .unwrap_or_else(|| "?%".into());
    let gigabytes = total.map(|bytes| bytes as f64 / 1_000_000_000.0);
    let capacity = |precision| {
        gigabytes
            .map(|size| format!("{size:.precision$}"))
            .unwrap_or_else(|| "?".into())
    };
    let full = format!("Disk {usage} used / {} GB", capacity(1));
    if full.len() <= usize::from(width) {
        return full;
    }
    let compact = format!("{usage}/{}GB", capacity(0));
    let separator = if 5 + compact.len() <= usize::from(width) {
        " "
    } else {
        ""
    };
    format!("Disk{separator}{compact}")
}

pub(super) fn render(
    buffer: &mut Buffer,
    area: Rect,
    panel: &MonitorPanel,
    palette: &Palette,
    hits: &mut ShellHitMap,
) {
    if area.is_empty() {
        return;
    }
    hits.monitor_body = area;
    let lines = panel.lines();
    let rows = usize::from(area.height.saturating_sub(1));
    hits.monitor_max_scroll = lines.len().saturating_sub(rows);
    let offset = panel.scroll.min(hits.monitor_max_scroll);
    let title = if lines.len() > rows {
        " Monitor (scroll)"
    } else {
        " Machine monitor"
    };
    render::put_text(
        buffer,
        area.x,
        area.y,
        area.width,
        title,
        Style::default()
            .fg(palette.accent)
            .add_modifier(Modifier::BOLD),
    );
    let inner = Rect::new(
        area.x + area.width.min(1),
        area.y,
        area.width.saturating_sub(2),
        area.height,
    );
    for (index, line) in lines.iter().skip(offset).take(rows).enumerate() {
        let y = area.y + 1 + index as u16;
        let muted = Style::default().fg(palette.overlay1);
        match line {
            Line::Rule => {
                render::put_text(
                    buffer,
                    inner.x,
                    y,
                    inner.width,
                    &"\u{2500}".repeat(usize::from(inner.width)),
                    Style::default().fg(palette.surface1),
                );
            }
            Line::Detail(text) => render::put_right_text(buffer, inner, y, text, muted),
            Line::Disk(used, capacity) => {
                let text = format_disk(*used, *capacity, inner.width);
                render::put_right_text(buffer, inner, y, &text, muted);
            }
            Line::Pair(label, value) => {
                let room = inner.width.saturating_sub(value.chars().count() as u16 + 1);
                render::put_text(
                    buffer,
                    inner.x,
                    y,
                    room,
                    label,
                    Style::default().fg(palette.text),
                );
                render::put_right_text(buffer, inner, y, value, muted);
            }
            Line::Text(text, bold) => {
                render::put_text(
                    buffer,
                    inner.x,
                    y,
                    inner.width,
                    text,
                    if *bold {
                        Style::default()
                            .fg(palette.text)
                            .add_modifier(Modifier::BOLD)
                    } else {
                        muted
                    },
                );
            }
            Line::Bar(label, value) => {
                render::put_text(buffer, inner.x, y, inner.width.min(3), label, muted);
                // Three label cells, two gaps, and four cells for "100%".
                let width = inner.width.saturating_sub(9);
                let color = match value {
                    Some(v) if *v >= 90.0 => palette.red,
                    Some(v) if *v >= 70.0 => palette.yellow,
                    _ => palette.teal,
                };
                if width > 0 {
                    let fill = value
                        .map(|v| (v / 100.0 * f64::from(width)).round() as u16)
                        .unwrap_or(0);
                    for column in 0..width {
                        buffer[(inner.x + 4 + column, y)]
                            .set_symbol(" ")
                            .set_style(Style::default().bg(if column < fill {
                                color
                            } else {
                                palette.surface1
                            }));
                    }
                }
                let value = value
                    .map(|v| format!("{v:.0}%"))
                    .unwrap_or_else(|| "?".into());
                let text_style = Style::default().fg(palette.text);
                if width > 0 {
                    render::put_text(buffer, inner.x + 5 + width, y, 4, &value, text_style);
                } else {
                    render::put_right_text(buffer, inner, y, &value, text_style);
                }
            }
        }
    }
}

impl ClientShellState {
    pub(crate) fn tick_machine_monitor(&mut self, now: Instant) -> bool {
        self.machine_monitor.tick(now) && !self.sidebar_collapsed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "manual native renderer proof from live monitor snapshot"]
    fn monitor_export_native_render() {
        let output = std::env::var("HERDR_MONITOR_RENDER_OUTPUT").unwrap();
        let snapshot = read_snapshot(&snapshot_path()).unwrap();
        let p = MonitorPanel {
            snapshot: Some(snapshot),
            ..Default::default()
        };
        let palette = Palette::catppuccin();
        let area = Rect::new(0, 0, 36, 36);
        let mut buffer = Buffer::empty(area);
        for cell in &mut buffer.content {
            cell.set_bg(palette.sidebar_bg);
        }
        render(&mut buffer, area, &p, &palette, &mut ShellHitMap::default());
        let cells: Vec<_> = buffer.content.iter().map(|cell| serde_json::json!({
            "symbol": cell.symbol(), "fg": format!("{:?}", cell.fg), "bg": format!("{:?}", cell.bg)
        })).collect();
        std::fs::write(
            output,
            serde_json::to_vec(
                &serde_json::json!({"width":area.width,"height":area.height,"cells":cells}),
            )
            .unwrap(),
        )
        .unwrap();
    }
    fn sample() -> serde_json::Value {
        serde_json::json!({"version":1,"generated_at":"2026-11-13T12:00:00Z","poll_seconds":15,
            "hosts":[{"id":"sid-vm","status":"ok","sampled_at":"2026-11-13T12:00:00Z","cpu_percent":34.0,"memory_used_bytes":5368709120u64,"memory_total_bytes":8589934592u64,"load1":0.4,"cpu_count":4}],
            "temporary":{"status":"ok","sampled_at":"2026-11-13T12:00:00Z","providers":[{"id":"hetzner","status":"ok"},{"id":"runpod","status":"ok"}],"resources":[]}})
    }
    fn panel(value: serde_json::Value) -> MonitorPanel {
        MonitorPanel {
            snapshot: Some(decode(&serde_json::to_vec(&value).unwrap()).unwrap()),
            now: timestamp("2026-11-13T12:00:10Z").unwrap(),
            ..Default::default()
        }
    }
    fn texts(panel: &MonitorPanel) -> String {
        panel
            .lines()
            .iter()
            .filter_map(|line| match line {
                Line::Text(text, _) | Line::Detail(text) => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
    #[test]
    fn monitor_known_hosts_and_null_values_never_become_zero() {
        let mut value = sample();
        value["hosts"][0]["cpu_percent"] = serde_json::Value::Null;
        value["hosts"][0]["memory_used_bytes"] = serde_json::Value::Null;
        let panel = panel(value);
        assert!(panel.lines().contains(&Line::Bar("CPU", None)));
        assert!(panel.lines().contains(&Line::Bar("RAM", None)));
        let text = texts(&panel);
        assert!(text.contains("VPS Helsinki"));
        assert!(text.contains("VPS Singapore"));
        assert!(text.contains("Omen"));
        assert!(text.contains("VPS VGN Hel"));
        assert!(!text.contains("Local"));
        assert!(text.contains("none active"));
    }
    #[test]
    fn monitor_omen_and_vgn_render_ram_bars_disk_and_cpu_count() {
        let mut value = sample();
        let timestamp = value["generated_at"].clone();
        value["hosts"] = serde_json::json!([
            {"id":"omen","status":"ok","sampled_at":timestamp,"cpu_percent":27.0,
             "memory_used_bytes":2147483648u64,"memory_total_bytes":8589934592u64,"cpu_count":32,
             "disk_used_bytes":200000000000u64,"disk_total_bytes":500000000000u64},
            {"id":"vgn-cloud01","status":"ok","sampled_at":timestamp,"cpu_percent":44.0,
             "memory_used_bytes":4294967296u64,"memory_total_bytes":8589934592u64,"load1":1.25,"cpu_count":4},
        ]);
        let lines = panel(value).lines();
        assert!(lines.windows(5).any(|rows| rows == [
            Line::Text("Omen".into(), true),
            Line::Bar("CPU", Some(27.0)),
            Line::Bar("RAM", Some(25.0)),
            Line::Disk(Some(40.0), Some(500000000000)),
            Line::Detail("32 CPU".into()),
        ]));
        assert!(lines.windows(5).any(|rows| rows == [
            Line::Text("VPS VGN Hel".into(), true),
            Line::Bar("CPU", Some(44.0)),
            Line::Bar("RAM", Some(50.0)),
            Line::Disk(None, None),
            Line::Detail("4 CPU".into()),
        ]));
    }
    #[test]
    fn monitor_disk_keeps_known_total_when_usage_is_unavailable() {
        for (used, total, capacity) in [
            (None, Some(500000000000u64), Some(500000000000u64)),
            (Some(500000000001u64), Some(500000000000), Some(500000000000)),
            (Some(4294967296), None, None),
            (Some(0), Some(0), None),
        ] {
            let mut value = sample();
            value["hosts"][0]["disk_used_bytes"] = used.into();
            value["hosts"][0]["disk_total_bytes"] = total.into();
            assert!(panel(value).lines().contains(&Line::Disk(None, capacity)));
        }
    }
    #[test]
    fn monitor_disk_details_fit_narrow_sidebars() {
        let capacity = Some(477000000000);
        assert_eq!(format_disk(Some(42.0), capacity, 30), "Disk 42% used / 477.0 GB");
        assert_eq!(format_disk(Some(42.0), capacity, 15), "Disk 42%/477GB");
        assert_eq!(format_disk(None, capacity, 15), "Disk ?%/477GB");
        assert_eq!(format_disk(None, None, 15), "Disk ?%/?GB");
        assert_eq!(format_disk(Some(100.0), Some(1000000000000), 15), "Disk100%/1000GB");
    }
    #[test]
    fn monitor_stale_and_failed_sources_suppress_healthy_bars() {
        let mut p = panel(sample());
        p.now += 46;
        assert!(texts(&p).contains("STALE"));
        assert!(!p.lines().iter().any(|l| matches!(l, Line::Bar(_, Some(_)))));
        let mut value = sample();
        value["hosts"][0]["status"] = "unavailable".into();
        assert!(!panel(value)
            .lines()
            .iter()
            .any(|l| matches!(l, Line::Bar(_, Some(_)))));
    }
    #[test]
    fn monitor_provider_failure_is_not_empty_inventory() {
        let mut value = sample();
        value["temporary"]["status"] = "partial".into();
        value["temporary"]["providers"][1]["status"] = "unavailable".into();
        let text = texts(&panel(value));
        assert!(text.contains("runpod unavailable"));
        assert!(text.contains("resources unknown"));
        assert!(!text.contains("none active"));
    }
    #[test]
    fn monitor_elapsed_uses_snapshot_age_and_valid_basis() {
        let mut value = sample();
        value["temporary"]["resources"] = serde_json::json!([{"label":"work","kind":"runpod","state":"running","elapsed_seconds":65,"elapsed_basis":"uptime","cpu_percent":null,"gpu_percent":null}]);
        assert!(texts(&panel(value.clone())).contains("00:01:15"));
        value["temporary"]["resources"][0]["elapsed_basis"] = "unknown".into();
        assert!(texts(&panel(value)).contains("up unknown"));
    }
    #[test]
    fn monitor_summarizes_rented_cpu_count_and_longest_elapsed() {
        let mut value = sample();
        value["temporary"]["resources"] = serde_json::json!([
            {"label":"one","kind":"rented_cpu","state":"running","elapsed_seconds":65,"elapsed_basis":"uptime","cpu_percent":null,"gpu_percent":null},
            {"label":"two","kind":"rented_cpu","state":"running","elapsed_seconds":3725,"elapsed_basis":"created","cpu_percent":null,"gpu_percent":null},
            {"label":"gpu","kind":"runpod","state":"running","elapsed_seconds":20,"elapsed_basis":"uptime","cpu_percent":null,"gpu_percent":null}
        ]);
        let text = texts(&panel(value));
        assert!(text.contains("Rented CPU: 2"));
        assert!(text.contains("Longest: 01:02:15"));
        assert!(!text.contains("Rented CPU: one"));
        assert!(text.contains("gpu"));
    }
    #[test]
    fn monitor_rented_count_handles_zero_one_and_three() {
        for count in [0, 1, 3] {
            let mut value = sample();
            value["temporary"]["resources"] = (0..count)
                .map(|index| serde_json::json!({"label":format!("worker-{index}"),"kind":"rented_cpu","state":"running","elapsed_seconds":65,"elapsed_basis":"created"}))
                .collect::<Vec<_>>().into();
            let text = texts(&panel(value));
            assert!(text.contains(&format!("Rented CPU: {count}")));
            assert!(text.contains(if count == 0 { "Longest: --" } else { "Longest: 00:01:15" }));
        }
    }
    #[test]
    fn monitor_unknown_worker_age_or_inventory_is_not_a_known_maximum() {
        let mut value = sample();
        value["temporary"]["resources"] = serde_json::json!([
            {"label":"known","kind":"rented_cpu","state":"running","elapsed_seconds":65,"elapsed_basis":"created"},
            {"label":"unknown","kind":"rented_cpu","state":"running","elapsed_seconds":null,"elapsed_basis":"unknown"}
        ]);
        let text = texts(&panel(value.clone()));
        assert!(text.contains("Rented CPU: 2"));
        assert!(text.contains("Longest: unknown"));
        value["temporary"]["providers"][0]["status"] = "unavailable".into();
        let text = texts(&panel(value));
        assert!(text.contains("Rented CPU: unknown"));
        assert!(text.contains("Longest: unknown"));
    }
    #[test]
    fn monitor_rented_summary_renders_complete_elapsed_in_narrow_sidebar() {
        let mut value = sample();
        value["temporary"]["resources"] = serde_json::json!([
            {"label":"worker","kind":"rented_cpu","state":"running","elapsed_seconds":4572,"elapsed_basis":"created"}
        ]);
        let p = panel(value);
        let area = Rect::new(0, 0, 24, 40);
        let mut buffer = Buffer::empty(area);
        render(&mut buffer, area, &p, &Palette::catppuccin(), &mut ShellHitMap::default());
        let rows = (0..area.height).map(|row| {
            (0..area.width).map(|column| buffer[(column, row)].symbol()).collect::<String>()
        }).collect::<Vec<_>>();
        assert!(rows.iter().any(|row| row.contains("Rented CPU: 1")));
        assert!(rows.iter().any(|row| row.contains("Longest: 01:16:22")));
    }
    #[test]
    fn monitor_visual_sections_and_unknown_usage_are_explicit() {
        let mut value = sample();
        value["temporary"]["resources"] = serde_json::json!([{"label":"worker", "kind":"runpod", "state":"running", "elapsed_seconds":65, "elapsed_basis":"uptime", "cpu_percent":null, "gpu_percent":null}]);
        let p = panel(value);
        assert_eq!(
            p.lines()
                .iter()
                .filter(|line| matches!(line, Line::Rule))
                .count(),
            HOSTS.len() + 1
        );
        assert!(texts(&p).contains("usage unavailable"));
        assert!(!p.lines().contains(&Line::Bar("CPU", None)));
    }
    #[test]
    fn monitor_bar_fills_the_track_at_full_percent_and_half_at_fifty() {
        let mut value = sample();
        value["hosts"][0]["cpu_percent"] = 100.0.into();
        value["hosts"][0]["memory_used_bytes"] = 4294967296u64.into();
        let p = panel(value);
        let area = Rect::new(0, 0, 23, 40);
        let mut buffer = Buffer::empty(area);
        let palette = Palette::catppuccin();
        render(&mut buffer, area, &p, &palette, &mut ShellHitMap::default());

        let cpu_y = 1
            + p.lines()
                .iter()
                .position(|line| matches!(line, Line::Bar("CPU", Some(100.0))))
                .unwrap() as u16;
        let ram_y = cpu_y + 1;
        let colors = |row| (5..17).map(|col| buffer[(col, row)].bg).collect::<Vec<_>>();
        let half_track = [palette.teal; 6]
            .into_iter()
            .chain([palette.surface1; 6])
            .collect::<Vec<_>>();
        assert_eq!(colors(cpu_y), [palette.red; 12]);
        assert_eq!(colors(ram_y), half_track);
        assert_eq!(buffer[(17, cpu_y)].bg, ratatui::style::Color::Reset);
        assert_eq!(buffer[(17, cpu_y)].symbol(), " ");
        assert_eq!(
            (18..22)
                .map(|col| buffer[(col, cpu_y)].symbol())
                .collect::<String>(),
            "100%"
        );
    }
    #[test]
    fn monitor_percentages_start_one_cell_after_the_track() {
        let area = Rect::new(0, 0, 23, 40);
        let palette = Palette::catppuccin();
        for (percent, expected) in [(0.0, "0%  "), (10.0, "10% "), (100.0, "100%")] {
            let mut value = sample();
            value["hosts"][0]["cpu_percent"] = percent.into();
            let p = panel(value);
            let cpu_y = 1
                + p.lines()
                    .iter()
                    .position(|line| matches!(line, Line::Bar("CPU", _)))
                    .unwrap() as u16;
            let mut buffer = Buffer::empty(area);
            render(&mut buffer, area, &p, &palette, &mut ShellHitMap::default());
            assert_eq!(buffer[(17, cpu_y)].bg, ratatui::style::Color::Reset);
            assert_eq!(buffer[(17, cpu_y)].symbol(), " ");
            let value_field = (18..22)
                .map(|col| buffer[(col, cpu_y)].symbol())
                .collect::<String>();
            assert_eq!(value_field, expected);
        }
    }
    #[test]
    fn monitor_decode_bounds_and_clock_validation() {
        let mut value = sample();
        value["version"] = 2.into();
        assert!(decode(&serde_json::to_vec(&value).unwrap()).is_err());
        assert!(!fresh(Some("bad"), 0, 45));
        assert!(!fresh(Some("2026-11-13T12:00:00Z"), 0, 45));
        assert_eq!(percent(Some(-1.0)), None);
        assert_eq!(percent(Some(101.0)), None);
        assert_eq!(clean("a\n\x1bb"), "ab");
    }
    #[test]
    fn monitor_layout_leaves_sessions_and_clips_safely() {
        let mut p = panel(sample());
        assert!(p.height(20) <= 13);
        p.expanded = false;
        assert_eq!(p.height(20), 0);
        p.expanded = true;
        for width in 1..28 {
            for height in 1..20 {
                let area = Rect::new(0, 0, width, height);
                let mut b = Buffer::empty(area);
                let mut hits = ShellHitMap::default();
                render(&mut b, area, &p, &Palette::catppuccin(), &mut hits);
                assert_eq!(hits.monitor_body, area);
            }
        }
    }
}
