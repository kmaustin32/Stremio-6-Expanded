use libmpv2::Mpv;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Instant,
};

const MAX_EVENTS: usize = 24;

// Only fixed labels and timing data leave the native player. Never retain
// device names, identifiers, raw mpv messages or stream URLs.
pub(super) fn audio_warning(prefix: &str, text: &str) -> Option<&'static str> {
    let text = text.trim_end();
    match (prefix, text) {
        ("cplayer", "Audio device underrun detected.") => Some("Audio device underrun"),
        ("cplayer", "restarting audio after underrun") => Some("Audio restarted after underrun"),
        ("ao/wasapi", "Unable to fill buffer fast enough") => Some("WASAPI buffer fill failed"),
        ("ao/wasapi", "Requesting ao reload") => Some("WASAPI requested output reload"),
        ("ao/wasapi", message) if message.starts_with("Under-run: Device delay:") => {
            Some("WASAPI device delay underrun")
        }
        ("ao/wasapi", message) if message.starts_with("Error feeding audio:") => {
            Some("WASAPI audio write failed")
        }
        ("ao/wasapi", message) if message.starts_with("Error getting device delay:") => {
            Some("WASAPI device timing unavailable")
        }
        ("ao/wasapi", message) if message.contains("AUDCLNT_E_DEVICE_INVALIDATED") => {
            Some("WASAPI device invalidated")
        }
        _ => None,
    }
}

#[derive(Clone, Default)]
pub(super) struct AudioHistory {
    events: Arc<Mutex<VecDeque<(Instant, Value)>>>,
}

impl AudioHistory {
    pub fn clear(&self) {
        self.events.lock().unwrap().clear();
    }

    pub fn record(&self, mpv: &Mpv, label: &'static str) {
        let at = Instant::now();
        let event = json!({
            "label": label,
            "position": mpv.get_property::<f64>("time-pos").ok(),
            "audioPts": mpv.get_property::<f64>("audio-pts").ok(),
            "avsync": mpv.get_property::<f64>("avsync").ok(),
            "paused": mpv.get_property::<bool>("pause").ok(),
            "seeking": mpv.get_property::<bool>("seeking").ok(),
            "buffering": mpv.get_property::<bool>("paused-for-cache").ok(),
        });
        self.push(at, event);
    }

    fn push(&self, at: Instant, event: Value) {
        let mut events = self.events.lock().unwrap();
        if events.len() == MAX_EVENTS {
            events.pop_front();
        }
        events.push_back((at, event));
    }

    pub fn snapshot(&self) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .map(|(at, event)| {
                let mut sample = event.clone();
                sample["age"] = json!(at.elapsed().as_secs_f64());
                sample
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_audio_failures_without_copying_private_messages() {
        assert_eq!(
            audio_warning("cplayer", "Audio device underrun detected.\n"),
            Some("Audio device underrun")
        );
        assert_eq!(
            audio_warning("ao/wasapi", "Error feeding audio: private device name\n"),
            Some("WASAPI audio write failed")
        );
        assert_eq!(
            audio_warning("ao/wasapi", "Under-run: Device delay: -42 ns\n"),
            Some("WASAPI device delay underrun")
        );
        assert_eq!(
            audio_warning("ao/wasapi", "Audio device: private name"),
            None
        );
        assert_eq!(audio_warning("ao", "audio end or underrun\n"), None);
        assert_eq!(audio_warning("cplayer", "Normal playback"), None);
    }

    #[test]
    fn history_is_bounded_and_clears_between_videos() {
        let history = AudioHistory::default();
        let reader = history.clone();
        for position in 0..=MAX_EVENTS {
            history.push(Instant::now(), json!({"position": position}));
        }
        let events = reader.snapshot();
        assert_eq!(events.len(), MAX_EVENTS);
        assert_eq!(events[0]["position"], 1);
        assert!(events[0]["age"].as_f64().unwrap() >= 0.0);
        history.clear();
        assert!(reader.snapshot().is_empty());
    }
}
