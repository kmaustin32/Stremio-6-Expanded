use anyhow::{anyhow, Context, Result};
use libmpv2::Mpv;
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub const COMMAND: &str = "ezra-playback";
pub const APPLY_PRESET: &str = "apply-preset-";
pub const SET_GLOBAL_PRESET: &str = "set-global-preset-";

const PRESETS: &str = include_str!("ezra_assets/presets.json");
const DETECTOR: &str = "fork_bar_detection.lua";
const RECOVERY: &str = "expanded_playback_recovery.lua";
const SHARPENER: &str = "ExpandedSharpness.glsl";
const SHARPNESS_PARAM: &str = "ExpandedSharpness/amount";
const MAX_SHARPENING: u8 = 150;
const BLUR_RADIUS: &str = "background-blur-radius";

fn parse_blur_strength(value: &str) -> Result<u8> {
    value
        .parse::<u8>()
        .ok()
        .filter(|value| (1..=50).contains(value))
        .context("Invalid blur strength")
}

pub fn resume_reloaded_video(mpv: &Mpv, position_ms: u64) -> Result<()> {
    let position = position_ms as f64 / 1000.0;
    if mpv.get_property::<bool>("seekable").unwrap_or(false)
        && mpv
            .get_property::<f64>("duration")
            .is_ok_and(|duration| position < duration)
    {
        mpv.command("seek", &[&position.to_string(), "absolute+exact"])?;
    }
    Ok(())
}

macro_rules! shaders {
    ($($name:literal),+ $(,)?) => {
        &[$(($name, include_bytes!(concat!("ezra_assets/shaders/", $name)).as_slice())),+]
    };
}

const SHADERS: &[(&str, &[u8])] = shaders![
    "Anime4K_AutoDownscalePre_x2.glsl",
    "Anime4K_AutoDownscalePre_x4.glsl",
    "Anime4K_Clamp_Highlights.glsl",
    "Anime4K_Restore_CNN_M.glsl",
    "Anime4K_Restore_CNN_Soft_M.glsl",
    "Anime4K_Restore_CNN_Soft_VL.glsl",
    "Anime4K_Restore_CNN_VL.glsl",
    "Anime4K_Upscale_CNN_x2_M.glsl",
    "Anime4K_Upscale_CNN_x2_VL.glsl",
    "Anime4K_Upscale_Denoise_CNN_x2_VL.glsl",
    "FSR.glsl",
    "ExpandedSharpness.glsl",
];

#[derive(Deserialize)]
struct Preset {
    label: String,
    files: Vec<String>,
}

#[derive(Clone, Copy)]
struct PlaybackPreset {
    shader: usize,
    sharpening: u8,
    blur: bool,
    blur_strength: Option<u8>,
}

const DEFAULT_PLAYBACK_PRESET: PlaybackPreset = PlaybackPreset {
    shader: 0,
    sharpening: 0,
    blur: true,
    blur_strength: None,
};

pub struct Playback {
    directory: PathBuf,
    presets: Vec<Preset>,
    preset_baseline: Option<PresetBaseline>,
    global_preset: Option<PlaybackPreset>,
}

struct PresetBaseline {
    shaders: String,
    shader_options: String,
    border_background: String,
    blur_radius: f64,
}

impl PresetBaseline {
    fn capture(mpv: &Mpv) -> Result<Self> {
        Ok(Self {
            shaders: mpv.get_property("glsl-shaders")?,
            shader_options: mpv.get_property("glsl-shader-opts")?,
            border_background: mpv.get_property("border-background")?,
            blur_radius: mpv.get_property(BLUR_RADIUS)?,
        })
    }

    fn restore(&self, mpv: &Mpv) -> Result<()> {
        mpv.set_property("glsl-shader-opts", self.shader_options.as_str())?;
        mpv.set_property("glsl-shaders", self.shaders.as_str())?;
        mpv.set_property(BLUR_RADIUS, self.blur_radius)?;
        mpv.set_property("border-background", self.border_background.as_str())?;
        Ok(())
    }
}

fn write_asset(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if fs::read(path).ok().as_deref() != Some(bytes) {
        fs::write(path, bytes)?;
    }
    Ok(())
}

impl Playback {
    pub fn new(mpv: &Mpv) -> Result<Self> {
        let directory = dirs::data_local_dir()
            .context("Local application data is unavailable")?
            .join(super::constants::APP_DATA_NAME)
            .join("Playback");
        fs::create_dir_all(&directory)?;
        for (name, bytes) in SHADERS {
            write_asset(&directory.join(name), bytes)?;
        }
        let script = directory.join(DETECTOR);
        write_asset(
            &script,
            include_bytes!("ezra_assets/fork_bar_detection.lua"),
        )?;
        mpv.command("load-script", &[&script.to_string_lossy()])
            .context("Could not load black-bar detector")?;
        let recovery = directory.join(RECOVERY);
        if let Err(error) = (|| -> Result<()> {
            write_asset(
                &recovery,
                include_bytes!("ezra_assets/playback_recovery.lua"),
            )?;
            mpv.command("load-script", &[&recovery.to_string_lossy()])?;
            Ok(())
        })() {
            eprintln!("Could not load automatic playback recovery: {error:#}");
        }

        let state = fs::read_to_string(directory.join("border-blur.txt")).ok();
        if let Some(mode @ ("blur" | "color")) = state.as_deref() {
            if let Err(error) = mpv.set_property("border-background", mode) {
                eprintln!("Could not restore ambient border blur: {error}");
            }
        }
        Ok(Self {
            directory,
            presets: serde_json::from_str(PRESETS)?,
            preset_baseline: None,
            global_preset: None,
        })
    }

    fn active_shaders(mpv: &Mpv) -> String {
        mpv.get_property::<String>("glsl-shaders")
            .unwrap_or_default()
    }

    fn sharpening_path(&self) -> PathBuf {
        self.directory.join(SHARPENER)
    }

    fn is_sharpening_active(&self, shaders: &str) -> bool {
        let path = self.sharpening_path();
        shaders.split(';').any(|item| Path::new(item) == path)
    }

    fn shader(&self, raw: &str) -> (i64, &str) {
        let sharpener = self.sharpening_path();
        let names = raw
            .split(';')
            .filter(|path| !path.is_empty() && Path::new(path) != sharpener)
            .map(|path| Path::new(path).file_name().and_then(|name| name.to_str()));
        if names.clone().next().is_none() {
            return (0, "Off");
        }
        for (index, preset) in self.presets.iter().enumerate() {
            if names
                .clone()
                .eq(preset.files.iter().map(|name| Some(name.as_str())))
            {
                return (index as i64 + 1, &preset.label);
            }
        }
        (-1, "Custom shaders")
    }

    fn set_upscaling(&self, mpv: &Mpv, files: &[String]) -> Result<()> {
        let mut paths = files
            .iter()
            .map(|name| self.directory.join(name).to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        if self.is_sharpening_active(&Self::active_shaders(mpv)) {
            paths.push(self.sharpening_path().to_string_lossy().into_owned());
        }
        if paths.iter().any(|path| path.contains(';')) {
            return Err(anyhow!("Shader paths cannot contain semicolons"));
        }
        mpv.command("change-list", &["glsl-shaders", "set", &paths.join(";")])?;
        Ok(())
    }

    fn set_sharpening(&self, mpv: &Mpv, amount: u8) -> Result<()> {
        let path = self.sharpening_path();
        let active = self.is_sharpening_active(&Self::active_shaders(mpv));
        if amount == 0 {
            if active {
                mpv.command(
                    "change-list",
                    &["glsl-shaders", "remove", &path.to_string_lossy()],
                )?;
            }
            mpv.command(
                "change-list",
                &["glsl-shader-opts", "remove", SHARPNESS_PARAM],
            )?;
            return Ok(());
        }
        if path.to_string_lossy().contains(';') {
            return Err(anyhow!("Shader paths cannot contain semicolons"));
        }
        mpv.command(
            "change-list",
            &[
                "glsl-shader-opts",
                "add",
                &format!("{SHARPNESS_PARAM}={amount}"),
            ],
        )?;
        if !active {
            mpv.command(
                "change-list",
                &["glsl-shaders", "append", &path.to_string_lossy()],
            )?;
        }
        Ok(())
    }

    pub fn status(&self, mpv: &Mpv) -> Value {
        let recovery = mpv
            .get_property::<String>("user-data/stremio-playback-recovery")
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .unwrap_or_default();
        let detector = mpv
            .get_property::<String>("user-data/stremio-bar-detection")
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .unwrap_or_default();
        let shaders = Self::active_shaders(mpv);
        let (shader, shader_name) = self.shader(&shaders);
        let output = mpv.get_property::<String>("current-vo").ok();
        let sharpening_available = output.as_deref() == Some("gpu-next");
        let sharpening = if sharpening_available && self.is_sharpening_active(&shaders) {
            mpv.get_property::<String>("glsl-shader-opts")
                .ok()
                .and_then(|options| {
                    options.split(',').find_map(|option| {
                        let (key, value) = option.split_once('=')?;
                        (key == SHARPNESS_PARAM)
                            .then_some(value)?
                            .parse::<u8>()
                            .ok()
                    })
                })
                .unwrap_or_default()
                .min(MAX_SHARPENING)
        } else {
            0
        };
        let blur_strength = mpv.get_property::<f64>(BLUR_RADIUS).ok();
        let blur = mpv
            .get_property::<String>("border-background")
            .is_ok_and(|mode| mode == "blur");
        let width = mpv
            .get_property::<i64>("video-params/w")
            .unwrap_or_default();
        let height = mpv
            .get_property::<i64>("video-params/h")
            .unwrap_or_default();
        let ready = width > 0 && height > 0;
        let label = |prop| {
            mpv.get_property::<String>(prop).ok().filter(|text| {
                text.len() <= 48
                    && text
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
            })
        };
        let crop = detector["state"].as_str().unwrap_or("idle");
        let crop_active = detector["crop"].as_str().is_some_and(|value| {
            !value.is_empty()
                && mpv.get_property::<String>("video-crop").ok().as_deref() == Some(value)
        });
        let crop = if crop == "locked" && !crop_active {
            "idle"
        } else {
            crop
        };
        let filter = mpv
            .get_property::<String>("vf")
            .ok()
            .filter(|value| !value.is_empty());
        let report = ready.then(|| {
            let details = json!({
                "position": mpv.get_property::<f64>("time-pos").ok(),
                "duration": mpv.get_property::<f64>("duration").ok(),
                "speed": mpv.get_property::<f64>("speed").ok(),
                "paused": mpv.get_property::<bool>("pause").ok(),
                "seekable": mpv.get_property::<bool>("seekable").ok(),
                "audio": label("audio-codec-name"),
                "ao": label("current-ao"),
                "audioId": mpv.get_property::<i64>("current-tracks/audio/id").ok(),
                "sampleRate": mpv.get_property::<i64>("audio-params/samplerate").ok(),
                "channels": mpv.get_property::<i64>("audio-params/channel-count").ok(),
                "outputFormat": label("audio-out-params/format"),
                "outputRate": mpv.get_property::<i64>("audio-out-params/samplerate").ok(),
                "outputChannels": mpv.get_property::<i64>("audio-out-params/channel-count").ok(),
                "audioPts": mpv.get_property::<f64>("audio-pts").ok(),
                "avsync": mpv.get_property::<f64>("avsync").ok(),
                "audioDelay": mpv.get_property::<f64>("audio-delay").ok(),
                "muted": mpv.get_property::<bool>("mute").ok(),
                "volume": mpv.get_property::<f64>("volume").ok(),
                "cacheSpeed": mpv.get_property::<i64>("cache-speed").ok(),
                "displayFps": mpv.get_property::<f64>("display-fps").ok(),
                "mistimed": mpv.get_property::<i64>("mistimed-frame-count").ok(),
                "delayed": mpv.get_property::<i64>("vo-delayed-frame-count").ok(),
            });
            json!({
                "version": env!("CARGO_PKG_VERSION"),
                "resolution": format!("{width} x {height}"),
                "codec": label("video-format"),
                "hardwareDecoder": label("hwdec-current").filter(|value| value != "no"),
                "output": label("current-vo"),
                "fps": mpv.get_property::<f64>("container-fps").ok(),
                "renderDropped": mpv.get_property::<i64>("frame-drop-count").ok(),
                "decoderDropped": mpv.get_property::<i64>("decoder-frame-drop-count").ok(),
                "buffering": mpv.get_property::<bool>("paused-for-cache").ok(),
                "bufferPercent": mpv.get_property::<i64>("cache-buffering-state").ok(),
                "bufferSeconds": mpv.get_property::<f64>("demuxer-cache-duration").ok(),
                "seeking": mpv.get_property::<bool>("seeking").ok(),
                "details": details,
                "recovery": &recovery,
                "videoFilters": filter.is_some(),
            "gpuScaling": filter.as_deref().is_some_and(|value| value.contains("d3d11vpp") &&
                value.contains("scaling-mode=nvidia")),
            "gpuHdr": filter.as_deref().is_some_and(|value| value.contains("d3d11vpp") &&
                value.contains("nvidia-true-hdr")),
                "upscaling": shader_name,
                "sharpening": sharpening,
                "borderBlur": blur,
                "blurStrength": blur_strength,
                "blackBarCrop": crop_active,
            })
        });
        json!({"ready": ready, "blur": blur, "blurStrength": blur_strength, "shader": shader, "crop": crop,
            "cropMessage": detector["message"], "sharpeningAvailable": sharpening_available,
            "sharpening": sharpening, "recovery": recovery, "report": report})
    }

    pub fn set_global_preset(&mut self, selection: &str) -> Result<()> {
        if selection.is_empty() {
            self.global_preset = None;
        } else {
            self.global_preset = Some(self.parse_preset(selection)?);
        }
        Ok(())
    }

    pub fn apply_startup_preset(&mut self, mpv: &Mpv) -> Result<bool> {
        if self.preset_baseline.is_some()
            || mpv.get_property::<i64>("video-params/w").unwrap_or(0) <= 0
        {
            return Ok(false);
        }
        if let Some(preset) = self.global_preset {
            match self.apply_preset(mpv, preset) {
                Ok(()) => return Ok(true),
                Err(error) => eprintln!("Could not apply the Global playback preset: {error:#}"),
            }
        }
        self.apply_preset(mpv, DEFAULT_PLAYBACK_PRESET)?;
        Ok(false)
    }

    pub fn apply_media_preset(&mut self, mpv: &Mpv, selection: &str) -> Result<()> {
        anyhow::ensure!(
            mpv.get_property::<i64>("video-params/w").unwrap_or(0) > 0,
            "Video is not ready for a playback preset"
        );
        self.apply_preset(mpv, self.parse_preset(selection)?)
    }

    fn parse_preset(&self, selection: &str) -> Result<PlaybackPreset> {
        let mut parts = selection.split('-');
        let shader = parts
            .next()
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|value| *value <= self.presets.len())
            .context("Invalid preset upscaler")?;
        let sharpening = parts
            .next()
            .and_then(|value| value.parse::<u8>().ok())
            .filter(|value| *value <= MAX_SHARPENING)
            .context("Invalid preset Enhancement")?;
        let blur = match parts.next() {
            Some("0") => false,
            Some("1") => true,
            _ => return Err(anyhow!("Invalid preset ambient blur")),
        };
        let blur_strength = parts.next().map(parse_blur_strength).transpose()?;
        anyhow::ensure!(parts.next().is_none(), "Invalid playback preset");
        Ok(PlaybackPreset {
            shader,
            sharpening,
            blur,
            blur_strength,
        })
    }

    fn apply_preset(&mut self, mpv: &Mpv, preset: PlaybackPreset) -> Result<()> {
        let files = preset
            .shader
            .checked_sub(1)
            .map_or(&[][..], |index| self.presets[index].files.as_slice());
        let gpu_next = mpv
            .get_property::<String>("current-vo")
            .is_ok_and(|vo| vo == "gpu-next");
        let before = PresetBaseline::capture(mpv)?;
        // Older presets and Default inherit the original mpv.conf radius, even
        // when replacing a preset that supplied a different strength.
        let radius = preset
            .blur_strength
            .map(f64::from)
            .unwrap_or_else(|| self.preset_baseline.as_ref().unwrap_or(&before).blur_radius);
        let result = (|| {
            mpv.set_property(BLUR_RADIUS, radius)?;
            self.set_upscaling(mpv, files)?;
            self.set_sharpening(mpv, if gpu_next { preset.sharpening } else { 0 })?;
            mpv.set_property(
                "border-background",
                if preset.blur { "blur" } else { "color" },
            )?;
            Ok(())
        })();
        if result.is_err() {
            if let Err(error) = before.restore(mpv) {
                self.preset_baseline.get_or_insert(before);
                eprintln!("Could not undo the failed preset change: {error:#}");
            }
            return result;
        }
        // Remember the original settings even when replacing a preset mid-video.
        self.preset_baseline.get_or_insert(before);
        Ok(())
    }

    pub fn restore_preset_baseline(&mut self, mpv: &Mpv) -> Result<()> {
        let Some(baseline) = &self.preset_baseline else {
            return Ok(());
        };
        baseline.restore(mpv)?;
        self.preset_baseline = None;
        Ok(())
    }

    pub fn handle(&self, mpv: &Mpv, action: &str) -> Result<()> {
        if matches!(action, "recovery-on" | "recovery-off") {
            mpv.set_property(
                "user-data/stremio-playback-recovery-enabled",
                action == "recovery-on",
            )?;
            return Ok(());
        }
        if mpv.get_property::<i64>("video-params/w").unwrap_or(0) <= 0 {
            return Ok(());
        }
        match action {
            "toggle-pause" => mpv.command("cycle", &["pause"])?,
            "seek-back-10" | "seek-forward-10" => {
                if mpv.get_property::<bool>("seekable").unwrap_or(false) {
                    let offset = if action == "seek-back-10" {
                        "-10"
                    } else {
                        "10"
                    };
                    mpv.command("seek", &[offset, "relative+exact"])?;
                }
            }
            "detect" => mpv.command("script-message-to", &["fork_bar_detection", "detect"])?,
            action if action.starts_with("blur-strength-") => {
                let strength = parse_blur_strength(&action["blur-strength-".len()..])?;
                mpv.set_property(BLUR_RADIUS, f64::from(strength))?;
            }
            "blur" => {
                let enabled = mpv.get_property::<String>("border-background")? != "blur";
                let mode = if enabled { "blur" } else { "color" };
                mpv.set_property("border-background", mode)?;
                if self.preset_baseline.is_none() {
                    fs::write(self.directory.join("border-blur.txt"), mode)?;
                }
                let text = if enabled {
                    "Ambient border blur: On"
                } else {
                    "Ambient border blur: Off"
                };
                mpv.command("show-text", &[text])?;
            }
            "clear" => {
                self.set_sharpening(mpv, 0)?;
                mpv.command("change-list", &["glsl-shaders", "clr", ""])?;
                mpv.command("show-text", &["GLSL shaders cleared"])?;
            }
            "upscaling-off" => {
                self.set_upscaling(mpv, &[])?;
                mpv.command("show-text", &["Upscaling: Off"])?;
            }
            action if action.starts_with("sharpen-") => {
                let amount = action["sharpen-".len()..]
                    .parse::<u8>()
                    .ok()
                    .filter(|amount| *amount <= MAX_SHARPENING)
                    .ok_or_else(|| anyhow!("Invalid sharpening amount"))?;
                if amount > 0 && mpv.get_property::<String>("current-vo")?.as_str() != "gpu-next" {
                    return Err(anyhow!("Enhancement requires gpu-next"));
                }
                self.set_sharpening(mpv, amount)?;
            }
            preset => {
                let preset = preset
                    .strip_prefix("shader-")
                    .and_then(|number| number.parse::<usize>().ok())
                    .and_then(|number| number.checked_sub(1))
                    .and_then(|index| self.presets.get(index))
                    .ok_or_else(|| anyhow!("Unknown playback action"))?;
                self.set_upscaling(mpv, &preset.files)?;
                mpv.command("show-text", &[&preset.label])?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn a_reloaded_file_seeks_from_saved_progress_to_the_stall() {
        let file = std::env::temp_dir().join(format!("{}.y4m", uuid::Uuid::new_v4()));
        let mut video = b"YUV4MPEG2 W32 H32 F25:1 Ip A1:1 C420jpeg\n".to_vec();
        for _ in 0..300 {
            video.extend_from_slice(b"FRAME\n");
            video.extend_from_slice(&[64; 32 * 32]);
            video.extend_from_slice(&[128; 32 * 32 / 2]);
        }
        fs::write(&file, video).unwrap();
        let mpv = Mpv::with_initializer(|initializer| {
            initializer.set_property("config", "no")?;
            initializer.set_property("load-scripts", "no")?;
            initializer.set_property("vo", "null")?;
            initializer.set_property("ao", "null")?;
            initializer.set_property("pause", true)
        })
        .expect("test mpv");
        let wait_for_position = |target: f64| {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if mpv
                    .get_property::<f64>("time-pos")
                    .is_ok_and(|position| (position - target).abs() < 0.08)
                    && mpv
                        .get_property::<bool>("seeking")
                        .is_ok_and(|value| !value)
                {
                    break;
                }
                assert!(Instant::now() < deadline, "did not reach {}", target);
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        for saved_position in [0, 3] {
            let start = format!("start=+{saved_position}");
            mpv.command(
                "loadfile",
                &[&file.to_string_lossy(), "replace", "-1", &start],
            )
            .unwrap();
            wait_for_position(f64::from(saved_position));
            resume_reloaded_video(&mpv, 99_000).unwrap();
            wait_for_position(f64::from(saved_position));
            resume_reloaded_video(&mpv, 7_240).unwrap();
            wait_for_position(7.24);
            assert!(mpv.get_property::<bool>("pause").unwrap());
        }
        drop(mpv);
        fs::remove_file(file).unwrap();
    }

    #[test]
    fn global_applies_after_load_and_default_takes_over_when_cleared() {
        let file = std::env::temp_dir().join(format!("{}.y4m", uuid::Uuid::new_v4()));
        let mut video = b"YUV4MPEG2 W32 H32 F25:1 Ip A1:1 C420jpeg\n".to_vec();
        for _ in 0..5 {
            video.extend_from_slice(b"FRAME\n");
            video.extend_from_slice(&[64; 32 * 32]);
            video.extend_from_slice(&[128; 32 * 32 / 2]);
        }
        fs::write(&file, video).unwrap();
        let mpv = Mpv::with_initializer(|initializer| {
            initializer.set_property("config", "no")?;
            initializer.set_property("load-scripts", "no")?;
            initializer.set_property("vo", "null")?;
            initializer.set_property("ao", "null")?;
            initializer.set_property("keep-open", "yes")?;
            initializer.set_property("pause", true)
        })
        .expect("test mpv");
        let mut playback = Playback {
            directory: PathBuf::from("test-shaders"),
            presets: serde_json::from_str(PRESETS).unwrap(),
            preset_baseline: None,
            global_preset: None,
        };
        let blur = || mpv.get_property::<String>("border-background").unwrap();
        mpv.set_property("border-background", "blur").unwrap();
        playback.set_global_preset("7-75-0").unwrap();
        assert!(!playback.apply_startup_preset(&mpv).unwrap());
        assert_eq!(blur(), "blur");
        assert!(Playback::active_shaders(&mpv).is_empty());
        mpv.command("loadfile", &[&file.to_string_lossy()]).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while mpv.get_property::<i64>("video-params/w").unwrap_or(0) != 32 {
            assert!(Instant::now() < deadline, "test video did not load");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(playback.apply_startup_preset(&mpv).unwrap());
        assert_eq!(blur(), "color");
        assert_eq!(playback.shader(&Playback::active_shaders(&mpv)).0, 7);
        playback.apply_media_preset(&mpv, "1-0-1").unwrap();
        assert!(!playback.apply_startup_preset(&mpv).unwrap());
        assert_eq!(blur(), "blur");
        assert_eq!(playback.shader(&Playback::active_shaders(&mpv)).0, 1);
        playback.set_global_preset("0-0-0").unwrap();
        assert_eq!(blur(), "blur", "saving Global is for the next load");
        playback.restore_preset_baseline(&mpv).unwrap();
        assert!(playback.apply_startup_preset(&mpv).unwrap());
        assert_eq!(blur(), "color");
        assert!(Playback::active_shaders(&mpv).is_empty());
        playback.set_global_preset("").unwrap();
        assert_eq!(
            blur(),
            "color",
            "clearing Global leaves the current video alone"
        );
        playback.restore_preset_baseline(&mpv).unwrap();
        assert!(!playback.apply_startup_preset(&mpv).unwrap());
        assert_eq!(blur(), "blur");
        assert!(Playback::active_shaders(&mpv).is_empty());

        // A Global preset can fail to apply even after its values were validated.
        playback.restore_preset_baseline(&mpv).unwrap();
        playback.directory = PathBuf::from("test;shaders");
        playback.set_global_preset("7-75-0").unwrap();
        assert!(!playback.apply_startup_preset(&mpv).unwrap());
        assert_eq!(blur(), "blur");
        assert!(Playback::active_shaders(&mpv).is_empty());
        drop(mpv);
        fs::remove_file(file).unwrap();
    }

    #[test]
    fn media_presets_validate_and_restore_the_unprofiled_configuration() {
        let mpv = Mpv::with_initializer(|initializer| {
            initializer.set_property("load-scripts", "no")?;
            initializer.set_property("vo", "null")?;
            Ok(())
        })
        .expect("test mpv");
        let mut playback = Playback {
            directory: PathBuf::from("test-shaders"),
            presets: serde_json::from_str(PRESETS).expect("test presets"),
            preset_baseline: None,
            global_preset: None,
        };
        mpv.set_property("glsl-shaders", "custom-one.glsl;custom-two.glsl")
            .unwrap();
        mpv.set_property("glsl-shader-opts", "other/strength=5")
            .unwrap();
        mpv.set_property("border-background", "color").unwrap();
        let original_shaders = Playback::active_shaders(&mpv);
        mpv.set_property(BLUR_RADIUS, 23.5_f64).unwrap();
        let radius = || mpv.get_property::<f64>(BLUR_RADIUS).unwrap();
        for invalid in [
            "8-40-1",
            "7-151-1",
            "7-40-on",
            "7-40-1-extra",
            "7-40-1-0",
            "7-40-1-51",
            "7-40-1-2-3",
        ] {
            assert!(playback.set_global_preset(invalid).is_err());
            assert!(playback.preset_baseline.is_none());
            assert!(playback.global_preset.is_none());
            assert_eq!(Playback::active_shaders(&mpv), original_shaders);
        }
        playback
            .apply_preset(&mpv, playback.parse_preset("7-120-1-50").unwrap())
            .unwrap();
        assert_eq!(radius(), 50.0);
        assert!(playback.preset_baseline.is_some());
        assert_eq!(playback.shader(&Playback::active_shaders(&mpv)).0, 7);
        assert_eq!(
            mpv.get_property::<String>("border-background").unwrap(),
            "blur"
        );
        assert!(!playback.is_sharpening_active(&Playback::active_shaders(&mpv)));
        playback
            .apply_preset(&mpv, playback.parse_preset("1-80-0").unwrap())
            .unwrap();
        assert_eq!(radius(), 23.5);
        playback
            .apply_preset(&mpv, playback.parse_preset("1-80-0-1").unwrap())
            .unwrap();
        assert_eq!(radius(), 1.0);
        assert_eq!(playback.shader(&Playback::active_shaders(&mpv)).0, 1);
        playback.restore_preset_baseline(&mpv).unwrap();
        assert_eq!(radius(), 23.5);
        assert_eq!(Playback::active_shaders(&mpv), original_shaders);
        assert_eq!(
            mpv.get_property::<String>("border-background").unwrap(),
            "color"
        );
        assert_eq!(
            mpv.get_property::<String>("glsl-shader-opts").unwrap(),
            "other/strength=5"
        );
        playback
            .apply_preset(&mpv, playback.parse_preset("1-0-1").unwrap())
            .unwrap();
        assert_eq!(playback.shader(&Playback::active_shaders(&mpv)).0, 1);
        playback.set_sharpening(&mpv, 75).unwrap();
        assert!(playback.is_sharpening_active(&Playback::active_shaders(&mpv)));
        playback
            .apply_preset(&mpv, playback.parse_preset("0-0-0").unwrap())
            .unwrap();
        assert!(Playback::active_shaders(&mpv).is_empty());
        assert_eq!(
            mpv.get_property::<String>("glsl-shader-opts").unwrap(),
            "other/strength=5"
        );
        assert_eq!(
            mpv.get_property::<String>("border-background").unwrap(),
            "color"
        );
        playback.restore_preset_baseline(&mpv).unwrap();
        assert_eq!(Playback::active_shaders(&mpv), original_shaders);
    }
}
