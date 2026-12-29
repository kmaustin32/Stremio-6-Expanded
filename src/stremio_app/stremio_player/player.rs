use super::audio_events::{audio_warning, AudioHistory};
use crate::stremio_app::gpu_video_processing;
use crate::stremio_app::ipc;
use crate::stremio_app::mpv_config;
use crate::stremio_app::RPCResponse;
use flume::{Receiver, Sender};
use libmpv2::{
    events::{mpv_event_id, Event, PropertyData},
    mpv_format, Format, Mpv, SetData,
};
use native_windows_gui::{self as nwg, PartialUi};
use std::{
    collections::VecDeque,
    convert::TryFrom,
    ffi::{CStr, CString},
    mem,
    ops::RangeInclusive,
    os::raw::c_char,
    ptr, slice,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};
use winapi::shared::{
    minwindef::{DWORD, UINT},
    windef::{HMONITOR, HWND},
    winerror::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS},
};
use winapi::um::{
    wingdi::{
        DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_HEADER,
        DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SOURCE_DEVICE_NAME,
        QDC_ONLY_ACTIVE_PATHS,
    },
    winnt::LONG,
    winuser::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
    },
};

use crate::stremio_app::stremio_player::{
    CmdVal, InMsg, InMsgArgs, InMsgFn, PlayerEnded, PlayerEvent, PlayerProprChange, PlayerResponse,
    PropKey, PropVal,
};

struct ObserveProperty {
    name: String,
    format: Format,
}

#[derive(Debug, Eq, PartialEq)]
struct SubtitleCommand {
    name: &'static str,
    args: Vec<String>,
}

impl TryFrom<CmdVal> for SubtitleCommand {
    type Error = CmdVal;

    fn try_from(command: CmdVal) -> Result<Self, Self::Error> {
        match command {
            CmdVal::SubAdd(url, title, language) => Ok(Self {
                name: "sub-add",
                args: vec![
                    "sub-add".to_string(),
                    url,
                    "auto".to_string(),
                    title,
                    language,
                ],
            }),
            CmdVal::SubRemove(track_id) => Ok(Self {
                name: "sub-remove",
                args: vec!["sub-remove".to_string(), track_id],
            }),
            command => Err(command),
        }
    }
}

enum SubtitleWorkerRequest {
    Command(SubtitleCommand),
    BeginMediaChange(Sender<()>),
    EndMediaChange,
}

struct InFlightSubtitle {
    reply_id: u64,
    name: &'static str,
}

enum SubtitleWorkerEvent {
    Request(Result<SubtitleWorkerRequest, flume::RecvError>),
    Wake(Result<(), flume::RecvError>),
}

fn start_next_subtitle(
    mpv: &Mpv,
    queue: &mut VecDeque<SubtitleCommand>,
    in_flight: &mut Option<InFlightSubtitle>,
    next_reply_id: &mut u64,
    media_change: bool,
) {
    while !media_change && in_flight.is_none() {
        let Some(command) = queue.pop_front() else {
            return;
        };
        let args = match command
            .args
            .iter()
            .map(|argument| CString::new(argument.as_str()))
            .collect::<Result<Vec<_>, _>>()
        {
            Ok(args) => args,
            Err(_) => {
                eprintln!("mpv: invalid {} argument", command.name);
                continue;
            }
        };
        let mut arg_ptrs = args
            .iter()
            .map(|arg| arg.as_ptr())
            .chain(std::iter::once(std::ptr::null::<c_char>()))
            .collect::<Vec<_>>();
        let reply_id = *next_reply_id;
        *next_reply_id = (*next_reply_id).wrapping_add(1).max(1);
        let result = unsafe {
            libmpv2_sys::mpv_command_async(mpv.ctx.as_ptr(), reply_id, arg_ptrs.as_mut_ptr())
        };
        if result < 0 {
            eprintln!(
                "mpv: failed to queue {}: {}",
                command.name,
                libmpv2_sys::mpv_error_str(result)
            );
            continue;
        }
        *in_flight = Some(InFlightSubtitle {
            reply_id,
            name: command.name,
        });
    }
}

fn create_subtitle_thread(
    mut mpv: Mpv,
    request_receiver: Receiver<SubtitleWorkerRequest>,
) -> JoinHandle<()> {
    thread::Builder::new()
        .name("subtitle-loader".to_string())
        .spawn(move || {
            let (wake_sender, wake_receiver) = flume::bounded(1);
            mpv.set_wakeup_callback(move || {
                let _ = wake_sender.try_send(());
            });

            let mut queue = VecDeque::new();
            let mut in_flight: Option<InFlightSubtitle> = None;
            let mut next_reply_id = 1;
            let mut media_change = false;
            let mut media_change_ack: Option<Sender<()>> = None;

            loop {
                let event = flume::Selector::new()
                    .recv(&request_receiver, SubtitleWorkerEvent::Request)
                    .recv(&wake_receiver, SubtitleWorkerEvent::Wake)
                    .wait();

                match event {
                    SubtitleWorkerEvent::Request(Ok(SubtitleWorkerRequest::Command(command))) => {
                        queue.push_back(command);
                    }
                    SubtitleWorkerEvent::Request(Ok(SubtitleWorkerRequest::BeginMediaChange(
                        acknowledge,
                    ))) => {
                        media_change = true;
                        queue.clear();
                        if let Some(command) = &in_flight {
                            media_change_ack = Some(acknowledge);
                            unsafe {
                                libmpv2_sys::mpv_abort_async_command(
                                    mpv.ctx.as_ptr(),
                                    command.reply_id,
                                );
                            }
                        } else {
                            let _ = acknowledge.send(());
                        }
                    }
                    SubtitleWorkerEvent::Request(Ok(SubtitleWorkerRequest::EndMediaChange)) => {
                        media_change = false;
                    }
                    SubtitleWorkerEvent::Request(Err(_)) | SubtitleWorkerEvent::Wake(Err(_)) => {
                        break;
                    }
                    SubtitleWorkerEvent::Wake(Ok(())) => loop {
                        let event = unsafe { &*libmpv2_sys::mpv_wait_event(mpv.ctx.as_ptr(), 0.0) };
                        match event.event_id {
                            libmpv2_sys::mpv_event_id_MPV_EVENT_NONE => break,
                            libmpv2_sys::mpv_event_id_MPV_EVENT_SHUTDOWN => return,
                            libmpv2_sys::mpv_event_id_MPV_EVENT_COMMAND_REPLY => {
                                let Some(command) = &in_flight else {
                                    continue;
                                };
                                if command.reply_id != event.reply_userdata {
                                    continue;
                                }
                                let command = in_flight.take().expect("missing subtitle command");
                                if event.error < 0 {
                                    eprintln!(
                                        "mpv: {} failed: {}",
                                        command.name,
                                        libmpv2_sys::mpv_error_str(event.error)
                                    );
                                }
                                if let Some(acknowledge) = media_change_ack.take() {
                                    let _ = acknowledge.send(());
                                }
                            }
                            _ => {}
                        }
                    },
                }

                start_next_subtitle(
                    &mpv,
                    &mut queue,
                    &mut in_flight,
                    &mut next_reply_id,
                    media_change,
                );
            }
        })
        .expect("failed to start subtitle worker")
}

#[derive(Debug, Default)]
struct VideoReadyState {
    next_load_id: u64,
    current_load_id: Option<u64>,
    requested_entries: Option<RangeInclusive<i64>>,
    active_entry: Option<i64>,
    file_loaded_id: Option<u64>,
    ready_sent_id: Option<u64>,
}

impl VideoReadyState {
    fn begin_transition(&mut self) -> u64 {
        self.next_load_id += 1;
        self.current_load_id = Some(self.next_load_id);
        self.requested_entries = None;
        self.file_loaded_id = None;
        self.ready_sent_id = None;
        self.next_load_id
    }

    fn expect_entry(&mut self, entry: i64) {
        self.requested_entries = Some(entry..=entry);
    }

    fn start_file(&mut self, entry: i64) {
        self.active_entry = Some(entry);
        self.file_loaded_id = None;
    }

    fn matches_request(&self, entry: i64) -> bool {
        self.requested_entries
            .as_ref()
            .is_some_and(|entries| entries.contains(&entry))
    }

    fn should_report_end(&self, event: &libmpv2_sys::mpv_event_end_file) -> bool {
        if event.reason == libmpv2::mpv_end_file_reason::Error {
            self.matches_request(event.playlist_entry_id)
        } else {
            event.error >= 0
        }
    }

    fn finish_file(
        &mut self,
        event: &libmpv2_sys::mpv_event_end_file,
    ) -> Option<PlayerResponse<'static>> {
        let report = self.should_report_end(event);
        self.end_file(event);
        report.then(|| {
            PlayerResponse(
                "mpv-event-ended",
                PlayerEvent::End(PlayerEnded::from_end_reason(event.reason)),
            )
        })
    }

    fn end_file(&mut self, event: &libmpv2_sys::mpv_event_end_file) {
        if self.active_entry == Some(event.playlist_entry_id) {
            self.active_entry = None;
            self.file_loaded_id = None;
            self.ready_sent_id = None;
        }
        if event.playlist_insert_num_entries > 0 && self.matches_request(event.playlist_entry_id) {
            // mpv reports a contiguous range when it expands a playlist entry.
            let first = event.playlist_insert_id;
            let last = first + i64::from(event.playlist_insert_num_entries) - 1;
            self.requested_entries = Some(first..=last);
        }
    }

    fn file_loaded(&mut self) {
        if self
            .active_entry
            .is_some_and(|entry| self.matches_request(entry))
        {
            self.file_loaded_id = self.current_load_id;
        }
    }

    fn playback_restarted(&mut self) -> Option<u64> {
        let load_id = self.current_load_id?;
        if self.file_loaded_id != Some(load_id) || self.ready_sent_id == Some(load_id) {
            return None;
        }
        self.ready_sent_id = Some(load_id);
        Some(load_id)
    }

    fn is_ready(&self, load_id: u64) -> bool {
        self.current_load_id == Some(load_id) && self.ready_sent_id == Some(load_id)
    }
}

type SharedVideoReadyState = Arc<Mutex<VideoReadyState>>;

fn send_video_ready(
    rpc_response_sender: &Sender<String>,
    load_id: u64,
    ready: bool,
    global_applied: bool,
) {
    let response = PlayerResponse::video_ready(load_id, ready, global_applied);
    if let Err(error) = rpc_response_sender.send(RPCResponse::response_message(response.to_value()))
    {
        eprintln!("failed to send video readiness: {error}");
    }
}

#[link(name = "user32")]
extern "system" {
    fn GetDisplayConfigBufferSizes(
        flags: UINT,
        num_path_array_elements: *mut UINT,
        num_mode_info_array_elements: *mut UINT,
    ) -> LONG;
    fn QueryDisplayConfig(
        flags: UINT,
        num_path_array_elements: *mut UINT,
        path_array: *mut DISPLAYCONFIG_PATH_INFO,
        num_mode_info_array_elements: *mut UINT,
        mode_info_array: *mut DISPLAYCONFIG_MODE_INFO,
        current_topology_id: *mut u32,
    ) -> LONG;
    fn DisplayConfigGetDeviceInfo(request_packet: *mut DISPLAYCONFIG_DEVICE_INFO_HEADER) -> LONG;
}

const DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO_2: u32 = 15;
const DISPLAYCONFIG_ADVANCED_COLOR_MODE_HDR: u32 = 2;

#[repr(C)]
struct DisplayconfigGetAdvancedColorInfo2 {
    header: DISPLAYCONFIG_DEVICE_INFO_HEADER,
    value: u32,
    color_encoding: u32,
    bits_per_color_channel: u32,
    active_color_mode: u32,
}

fn with_gpu_next_fallback(vo: String) -> String {
    let mut outputs = vo
        .split(',')
        .filter(|output| !output.is_empty())
        .map(String::from)
        .collect::<Vec<String>>();

    let has_gpu_next = outputs.iter().any(|output| output == "gpu-next");
    let has_gpu = outputs.iter().any(|output| output == "gpu");

    if outputs.is_empty() {
        outputs.push("gpu-next".to_string());
        outputs.push("gpu".to_string());
    } else if has_gpu_next && !has_gpu {
        outputs.push("gpu".to_string());
    } else if has_gpu && !has_gpu_next {
        outputs.push("gpu-next".to_string());
    }

    format!("{},", outputs.join(","))
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum DisplayOutputMode {
    Hdr,
    Sdr,
    Auto,
}

#[derive(Clone, Copy, Eq, PartialEq)]
struct DisplayOutputState {
    mode: DisplayOutputMode,
    scale_percent: u32,
}

#[derive(Default)]
pub struct Player {
    pub channel: ipc::Channel,
    pub audio_device: Option<String>,
}

impl PartialUi for Player {
    fn build_partial<W: Into<nwg::ControlHandle>>(
        // @TODO replace with `&mut self`?
        data: &mut Self,
        parent: Option<W>,
    ) -> Result<(), nwg::NwgError> {
        // @TODO replace all `expect`s with proper error handling?

        let window_handle = parent
            .expect("no parent window")
            .into()
            .hwnd()
            .expect("cannot obtain window handle");

        let (in_msg_sender, in_msg_receiver) = flume::unbounded();
        let (rpc_response_sender, rpc_response_receiver) = flume::unbounded();
        let (observe_property_sender, observe_property_receiver) = flume::unbounded();
        let (ready_sender, ready_receiver) = flume::unbounded();
        data.channel = ipc::Channel::new(Some((in_msg_sender, rpc_response_receiver)));
        let video_ready_state = Arc::new(Mutex::new(VideoReadyState::default()));

        let mpv = Arc::new(create_mpv(window_handle, mpv_config::path().as_deref()));
        data.audio_device = mpv.get_property::<String>("audio-device").ok();
        let mpv_event_client = mpv
            .create_client(None)
            .expect("cannot create MPV event client");
        let _event_thread = create_event_thread(
            mpv_event_client,
            observe_property_receiver,
            rpc_response_sender.clone(),
            Arc::clone(&video_ready_state),
            ready_sender,
        );
        let gpu_video_processing = Arc::new(AtomicBool::new(false));
        let _display_thread = create_display_output_thread(
            Arc::clone(&mpv),
            window_handle as isize,
            Arc::clone(&gpu_video_processing),
        );
        let _message_thread = create_message_thread(
            mpv,
            window_handle as isize,
            gpu_video_processing,
            observe_property_sender,
            (in_msg_receiver, ready_receiver),
            rpc_response_sender,
            video_ready_state,
        );
        // @TODO implement a mechanism to stop threads on `Player` drop if needed

        Ok(())
    }
}

fn create_mpv(window_handle: HWND, config: Option<&str>) -> Mpv {
    let mpv = Mpv::with_initializer(|initializer| {
        macro_rules! set_property {
            ($name:literal, $value:expr) => {
                initializer
                    .set_property($name, $value)
                    .expect(concat!("failed to set ", $name));
            };
        }
        set_property!("wid", window_handle as i64);
        set_property!("title", "Stremio");
        set_property!("audio-client-name", "Stremio");
        set_property!("media-controls", "yes");
        set_property!("audio-fallback-to-null", "yes");
        set_property!("terminal", "yes");
        #[cfg(debug_assertions)]
        set_property!("msg-level", "all=no,cplayer=debug");
        #[cfg(not(debug_assertions))]
        set_property!("msg-level", "all=no");
        set_property!("quiet", "yes");
        set_property!("hwdec", "auto");
        // `%23%` escapes the 23-byte HTTP status list as one mpv option value.
        set_property!(
            "stream-lavf-o",
            "reconnect=1,reconnect_on_network_error=1,reconnect_on_http_error=%23%408,429,500,502,503,504,reconnect_delay_max=15"
        );
        let mut options = vec![
            ("gpu-context", "d3d11"),
            ("d3d11-output-format", "auto"),
            ("d3d11-output-csp", "auto"),
            ("target-colorspace-hint", "auto"),
            ("target-colorspace-hint-mode", "target"),
            ("tone-mapping", "bt.2390"),
            ("dither-depth", "auto"),
        ];
        if gpu_video_processing::unified_memory_architecture() {
            options.push(("profile", "fast"));
        } else {
            options.push(("deband", "yes"));
        }
        for (name, value) in options {
            if let Err(error) = initializer.set_property(name, value) {
                eprintln!("mpv: cannot set {name}={value}: {error:?}");
            }
        }
        // Apply the defaults after the GPU profile, then let the chosen file override them.
        for (name, value) in mpv_config::defaults() {
            if let Err(error) = initializer.set_property(name, value) {
                eprintln!("mpv: cannot set {name}={value}: {error:?}");
            }
        }
        if let Some(path) = config {
            if let Err(error) = initializer.load_config(path) {
                eprintln!("mpv: cannot load {path}: {error:?}");
            }
        }
        set_property!("keep-open", "no");
        set_property!("loop-file", "no");
        Ok(())
    });
    mpv.expect("cannot build MPV")
}

fn create_display_output_thread(
    mpv: Arc<Mpv>,
    window_handle: isize,
    gpu_video_processing: Arc<AtomicBool>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut last_state = None;

        loop {
            let state = current_display_output_state(&mpv, window_handle as HWND);
            let gpu = gpu_video_processing.load(Ordering::Relaxed);
            if last_state != Some((state, gpu)) {
                apply_display_output_mode(&mpv, state, gpu);
                last_state = Some((state, gpu));
            }
            thread::sleep(Duration::from_millis(500));
        }
    })
}

fn current_display_output_state(mpv: &Mpv, window_handle: HWND) -> DisplayOutputState {
    DisplayOutputState {
        mode: current_display_output_mode(window_handle),
        scale_percent: current_video_filter_scale(mpv, window_handle),
    }
}

fn current_display_output_mode(window_handle: HWND) -> DisplayOutputMode {
    let monitor = unsafe { MonitorFromWindow(window_handle, MONITOR_DEFAULTTONEAREST) };
    match monitor_hdr_active(monitor) {
        Some(true) => DisplayOutputMode::Hdr,
        Some(false) => DisplayOutputMode::Sdr,
        None => DisplayOutputMode::Auto,
    }
}

fn current_video_filter_scale(mpv: &Mpv, window_handle: HWND) -> u32 {
    let Some(video_height) = current_video_height(mpv) else {
        return 100;
    };
    let Some(display_height) = current_monitor_height(window_handle) else {
        return 100;
    };
    if video_height <= 0.0 || display_height <= video_height {
        return 100;
    }

    ((display_height / video_height).min(4.0) * 100.0).round() as u32
}

fn current_video_height(mpv: &Mpv) -> Option<f64> {
    let video_params = mpv.get_property::<String>("video-params").ok()?;
    let video_params = serde_json::from_str::<serde_json::Value>(&video_params).ok()?;
    video_params.get("h").and_then(serde_json::Value::as_f64)
}

fn current_monitor_height(window_handle: HWND) -> Option<f64> {
    let monitor = unsafe { MonitorFromWindow(window_handle, MONITOR_DEFAULTTONEAREST) };
    if monitor.is_null() {
        return None;
    }

    let mut monitor_info: MONITORINFO = unsafe { mem::zeroed() };
    monitor_info.cbSize = mem::size_of::<MONITORINFO>() as DWORD;
    if unsafe { GetMonitorInfoW(monitor, &mut monitor_info) } == 0 {
        return None;
    }

    Some((monitor_info.rcMonitor.bottom - monitor_info.rcMonitor.top) as f64)
}

fn apply_display_output_mode(mpv: &Mpv, state: DisplayOutputState, gpu_video_processing: bool) {
    // Target colorspace follows the display so native HDR still passes through; the RTX
    // HDR filter is the opt-in part and only makes sense on an HDR display.
    let vf = if gpu_video_processing {
        let scale = state.scale_percent as f64 / 100.0;
        let mut vf = format!("d3d11vpp=scaling-mode=nvidia:scale={scale:.2}");
        if state.mode == DisplayOutputMode::Hdr {
            vf.push_str(":format=x2bgr10:nvidia-true-hdr");
        }
        vf
    } else {
        String::new()
    };
    let color = match state.mode {
        DisplayOutputMode::Hdr | DisplayOutputMode::Auto => [
            ("d3d11-output-csp", "auto"),
            ("target-colorspace-hint", "auto"),
            ("target-trc", "auto"),
            ("target-prim", "auto"),
        ],
        DisplayOutputMode::Sdr => [
            ("d3d11-output-csp", "srgb"),
            ("target-colorspace-hint", "yes"),
            ("target-trc", "auto"),
            ("target-prim", "bt.709"),
        ],
    };

    for (name, value) in std::iter::once(("vf", vf.as_str())).chain(color) {
        if let Err(error) = mpv.set_property(name, value) {
            eprintln!("mpv: cannot set {name}={value}: {error:?}");
        }
    }
}

fn monitor_hdr_active(monitor: HMONITOR) -> Option<bool> {
    if monitor.is_null() {
        return None;
    }

    let device_name = monitor_device_name(monitor)?;
    for path in active_display_paths()? {
        let Some(source_name) = display_source_name(&path) else {
            continue;
        };
        if source_name.viewGdiDeviceName != device_name {
            continue;
        }

        return display_hdr_active(&path);
    }

    None
}

fn monitor_device_name(monitor: HMONITOR) -> Option<[u16; 32]> {
    let mut monitor_info: MONITORINFOEXW = unsafe { mem::zeroed() };
    monitor_info.cbSize = mem::size_of::<MONITORINFOEXW>() as DWORD;

    let result =
        unsafe { GetMonitorInfoW(monitor, &mut monitor_info as *mut _ as *mut MONITORINFO) };
    if result == 0 {
        None
    } else {
        Some(monitor_info.szDevice)
    }
}

fn active_display_paths() -> Option<Vec<DISPLAYCONFIG_PATH_INFO>> {
    for _ in 0..3 {
        let mut path_count = 0;
        let mut mode_count = 0;
        let buffer_status = unsafe {
            GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut path_count, &mut mode_count)
        };
        if buffer_status != ERROR_SUCCESS as LONG {
            return None;
        }

        let mut paths =
            vec![unsafe { mem::zeroed::<DISPLAYCONFIG_PATH_INFO>() }; path_count as usize];
        let mut modes =
            vec![unsafe { mem::zeroed::<DISPLAYCONFIG_MODE_INFO>() }; mode_count as usize];
        let query_status = unsafe {
            QueryDisplayConfig(
                QDC_ONLY_ACTIVE_PATHS,
                &mut path_count,
                paths.as_mut_ptr(),
                &mut mode_count,
                modes.as_mut_ptr(),
                ptr::null_mut(),
            )
        };

        if query_status == ERROR_SUCCESS as LONG {
            paths.truncate(path_count as usize);
            return Some(paths);
        }
        if query_status != ERROR_INSUFFICIENT_BUFFER as LONG {
            return None;
        }
    }

    None
}

fn display_source_name(path: &DISPLAYCONFIG_PATH_INFO) -> Option<DISPLAYCONFIG_SOURCE_DEVICE_NAME> {
    let mut source_name: DISPLAYCONFIG_SOURCE_DEVICE_NAME = unsafe { mem::zeroed() };
    source_name.header = DISPLAYCONFIG_DEVICE_INFO_HEADER {
        _type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
        size: mem::size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32,
        adapterId: path.sourceInfo.adapterId,
        id: path.sourceInfo.id,
    };

    let status = unsafe { DisplayConfigGetDeviceInfo(&mut source_name.header) };
    if status == ERROR_SUCCESS as LONG {
        Some(source_name)
    } else {
        None
    }
}

fn display_hdr_active(path: &DISPLAYCONFIG_PATH_INFO) -> Option<bool> {
    let mut color_info: DisplayconfigGetAdvancedColorInfo2 = unsafe { mem::zeroed() };
    color_info.header = DISPLAYCONFIG_DEVICE_INFO_HEADER {
        _type: DISPLAYCONFIG_DEVICE_INFO_GET_ADVANCED_COLOR_INFO_2,
        size: mem::size_of::<DisplayconfigGetAdvancedColorInfo2>() as u32,
        adapterId: path.targetInfo.adapterId,
        id: path.targetInfo.id,
    };

    let status = unsafe { DisplayConfigGetDeviceInfo(&mut color_info.header) };
    if status == ERROR_SUCCESS as LONG {
        Some(color_info.active_color_mode == DISPLAYCONFIG_ADVANCED_COLOR_MODE_HDR)
    } else {
        None
    }
}

fn loadfile_entry(mpv: &Mpv, args: &[String]) -> anyhow::Result<i64> {
    let parts = args
        .iter()
        .map(|arg| CString::new(arg.as_str()))
        .collect::<Result<Vec<_>, _>>()?;
    let mut pointers: Vec<_> = parts
        .iter()
        .map(|arg| arg.as_ptr())
        .chain([ptr::null()])
        .collect();
    let mut result = mem::MaybeUninit::<libmpv2_sys::mpv_node>::uninit();

    // SAFETY: The arguments stay alive during the call and the array is null terminated.
    unsafe {
        let status = libmpv2_sys::mpv_command_ret(
            mpv.ctx.as_ptr(),
            pointers.as_mut_ptr(),
            result.as_mut_ptr(),
        );
        if status < 0 {
            anyhow::bail!(
                "{}",
                CStr::from_ptr(libmpv2_sys::mpv_error_string(status)).to_string_lossy()
            );
        }
        let mut result = result.assume_init();
        let mut entry = None;
        if result.format == mpv_format::Map {
            let list = &*result.u.list;
            if list.num > 0 {
                let keys = slice::from_raw_parts(list.keys, list.num as usize);
                let values = slice::from_raw_parts(list.values, list.num as usize);
                for (&key, value) in keys.iter().zip(values) {
                    if CStr::from_ptr(key).to_bytes() == b"playlist_entry_id"
                        && value.format == mpv_format::Int64
                    {
                        entry = Some(value.u.int64);
                        break;
                    }
                }
            }
        }
        libmpv2_sys::mpv_free_node_contents(&mut result);
        entry.ok_or_else(|| anyhow::anyhow!("mpv did not return a playlist entry ID"))
    }
}

fn event_property(property: &libmpv2_sys::mpv_event_property) -> Option<(&str, PropertyData<'_>)> {
    if property.data.is_null() {
        return None;
    }
    // SAFETY: mpv keeps event-owned data live until the next wait on this client.
    // Its property format determines the type and alignment of the data.
    unsafe {
        let name = CStr::from_ptr(property.name).to_str().ok()?;
        let data = property.data;
        let value = match property.format {
            mpv_format::Flag => PropertyData::Flag(*data.cast::<i32>() != 0),
            mpv_format::Int64 => PropertyData::Int64(*data.cast::<i64>()),
            mpv_format::Double => PropertyData::Double(*data.cast::<f64>()),
            mpv_format::String | mpv_format::OsdString => {
                let text = CStr::from_ptr(*data.cast::<*const c_char>())
                    .to_str()
                    .ok()?;
                if property.format == mpv_format::String {
                    PropertyData::Str(text)
                } else {
                    PropertyData::OsdStr(text)
                }
            }
            _ => return None,
        };
        Some((name, value))
    }
}

fn create_event_thread(
    mpv_event_client: Mpv,
    observe_property_receiver: Receiver<ObserveProperty>,
    rpc_response_sender: Sender<String>,
    video_ready_state: SharedVideoReadyState,
    ready_sender: Sender<u64>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        mpv_event_client
            .disable_deprecated_events()
            .expect("failed to disable deprecated MPV events");
        mpv_event_client
            .observe_property("audio-device-list", Format::String, 0)
            .expect("failed to observe MPV audio devices");

        // -- Event handler loop --

        loop {
            for ObserveProperty { name, format } in observe_property_receiver.drain() {
                mpv_event_client
                    .observe_property(&name, format, 0)
                    .expect("failed to observer MPV property");
            }

            // The Rust wrapper omits playlist IDs from StartFile and EndFile.
            // Read the event on this client directly so readiness follows the actual entry,
            // even when mpv replaces a queued file before emitting StartFile.
            let event =
                unsafe { &*libmpv2_sys::mpv_wait_event(mpv_event_client.ctx.as_ptr(), 0.1) };
            let player_response = match event.event_id {
                mpv_event_id::StartFile => {
                    let started =
                        unsafe { &*event.data.cast::<libmpv2_sys::mpv_event_start_file>() };
                    video_ready_state
                        .lock()
                        .expect("cannot lock video readiness state")
                        .start_file(started.playlist_entry_id);
                    continue;
                }
                mpv_event_id::FileLoaded => {
                    video_ready_state
                        .lock()
                        .expect("cannot lock video readiness state")
                        .file_loaded();
                    continue;
                }
                mpv_event_id::PlaybackRestart => {
                    let mut state = video_ready_state
                        .lock()
                        .expect("cannot lock video readiness state");
                    if let Some(load_id) = state.playback_restarted() {
                        let _ = ready_sender.send(load_id);
                    }
                    continue;
                }
                mpv_event_id::PropertyChange => {
                    let property =
                        unsafe { &*event.data.cast::<libmpv2_sys::mpv_event_property>() };
                    let Some((name, change)) = event_property(property) else {
                        continue;
                    };
                    if name == "audio-device-list" {
                        let current_ao = mpv_event_client.get_property::<String>("current-ao");
                        if matches!(current_ao.as_deref(), Ok("null")) {
                            if let Err(error) = mpv_event_client.command("ao-reload", &[]) {
                                eprintln!("failed to reload MPV audio output: '{error:#}'");
                            }
                        }
                        continue;
                    }
                    PlayerResponse(
                        "mpv-prop-change",
                        PlayerEvent::PropChange(PlayerProprChange::from_name_value(
                            name.to_string(),
                            change,
                        )),
                    )
                }
                mpv_event_id::EndFile => {
                    let ended = unsafe { &*event.data.cast::<libmpv2_sys::mpv_event_end_file>() };
                    let mut state = video_ready_state
                        .lock()
                        .expect("cannot lock video readiness state");
                    let Some(response) = state.finish_file(ended) else {
                        continue;
                    };
                    // Publish before a new load can send its loading state.
                    if rpc_response_sender
                        .send(RPCResponse::response_message(response.to_value()))
                        .is_err()
                    {
                        break;
                    }
                    continue;
                }
                mpv_event_id::Shutdown => break,
                _ => continue,
            };

            if let Err(error) =
                rpc_response_sender.send(RPCResponse::response_message(player_response.to_value()))
            {
                eprintln!("failed to send RPCResponse: {error}");
                break;
            }
        }
    })
}

/// When `audio-spdif` is set but the audio output can't take passthrough (headphones, speakers,
/// receiver off), mpv falls back to decoding the audio and then never starts playback.
/// Clearing `audio-spdif` gets the file playing, decoded; the web UI sets it again on the next load.
fn start_audio_monitor(mpv: &Mpv) -> AudioHistory {
    let mpv_client = mpv
        .create_client(None)
        .expect("cannot create MPV passthrough fallback client");
    let history = AudioHistory::default();
    let events = history.clone();
    thread::spawn(move || {
        // The fallback is only reported in mpv's verbose log.
        let level = CString::new("v").expect("valid log level");
        let error = unsafe {
            libmpv2_sys::mpv_request_log_messages(mpv_client.ctx.as_ptr(), level.as_ptr())
        };
        if error < 0 {
            eprintln!("mpv: cannot watch for the passthrough fallback: {error}");
            return;
        }
        if let Err(error) = mpv_client.observe_property("audio-device-list", Format::String, 0) {
            eprintln!("mpv: cannot observe audio device changes: {error:#}");
        }
        let mut playing = false;
        loop {
            let label = match mpv_client.wait_event(-1.0) {
                Some(Ok(Event::StartFile)) => {
                    playing = false;
                    events.clear();
                    None
                }
                Some(Ok(Event::PlaybackRestart)) => {
                    playing = true;
                    None
                }
                Some(Ok(Event::EndFile(_))) => {
                    playing = false;
                    None
                }
                Some(Ok(Event::LogMessage { prefix, text, .. })) => {
                    if is_spdif_fallback(prefix, text) {
                        if let Err(error) = mpv_client.set_property("audio-spdif", "") {
                            eprintln!(
                                "mpv: cannot turn off passthrough after the fallback: {error:#}"
                            );
                        }
                        Some("Passthrough fell back to PCM")
                    } else {
                        audio_warning(prefix, text)
                    }
                }
                Some(Ok(Event::AudioReconfig)) => Some("Audio output reconfigured"),
                Some(Ok(Event::PropertyChange {
                    name: "audio-device-list",
                    ..
                })) => Some("Audio device list changed"),
                Some(Ok(Event::QueueOverflow)) => Some("mpv event queue overflow"),
                Some(Ok(Event::Shutdown)) => break,
                _ => None,
            };
            if let Some(label) = label.filter(|_| playing) {
                events.record(&mpv_client, label);
            }
        }
    });
    history
}

fn is_spdif_fallback(prefix: &str, text: &str) -> bool {
    prefix == "cplayer" && text.trim_end() == "Falling back to PCM output."
}

fn create_message_thread(
    mpv: Arc<Mpv>,
    window_handle: isize,
    gpu_video_processing: Arc<AtomicBool>,
    observe_property_sender: Sender<ObserveProperty>,
    (in_msg_receiver, ready_receiver): (Receiver<String>, Receiver<u64>),
    rpc_response_sender: Sender<String>,
    video_ready_state: SharedVideoReadyState,
) -> JoinHandle<()> {
    let audio_history = start_audio_monitor(&mpv);
    thread::spawn(move || {
        // -- Helpers --
        let subtitle_mpv = mpv
            .create_client(None)
            .expect("cannot create MPV subtitle client");
        let (subtitle_request_sender, subtitle_request_receiver) = flume::unbounded();
        let _subtitle_thread = create_subtitle_thread(subtitle_mpv, subtitle_request_receiver);

        let observe_property = |name: String, format: Format| {
            if let Err(error) = observe_property_sender.send(ObserveProperty { name, format }) {
                eprintln!("cannot send ObserveProperty: {error}");
            }
        };

        let send_command = |cmd: CmdVal| {
            let cmd = match SubtitleCommand::try_from(cmd) {
                Ok(command) => {
                    if subtitle_request_sender
                        .send(SubtitleWorkerRequest::Command(command))
                        .is_err()
                    {
                        eprintln!("mpv: subtitle worker stopped");
                    }
                    return;
                }
                Err(command) => command,
            };
            let media_transition = cmd.media_transition();
            let (acknowledge, acknowledged) = flume::bounded(1);
            if subtitle_request_sender
                .send(SubtitleWorkerRequest::BeginMediaChange(acknowledge))
                .is_err()
                || acknowledged.recv().is_err()
            {
                eprintln!("mpv: subtitle worker stopped before media change");
                return;
            }
            let parts: Vec<String> = cmd.into();
            if let Some((name, args)) = parts.split_first() {
                let args = args.iter().map(String::as_str).collect::<Vec<_>>();
                if let Some(loads_file) = media_transition {
                    let mut state = video_ready_state
                        .lock()
                        .expect("cannot lock video readiness state");
                    let load_id = state.begin_transition();
                    send_video_ready(&rpc_response_sender, load_id, false, false);
                    if loads_file {
                        // Install the entry ID before the event thread can handle the start.
                        match loadfile_entry(&mpv, &parts) {
                            Ok(entry) => state.expect_entry(entry),
                            Err(error) => eprintln!("failed to execute MPV loadfile: '{error:#}'"),
                        }
                    } else if let Err(error) = mpv.command(name, &args) {
                        eprintln!("failed to execute MPV command: '{error:#}'");
                    }
                } else if let Err(error) = mpv.command(name, &args) {
                    eprintln!("failed to execute MPV command: '{error:#}'");
                }
            }
            if subtitle_request_sender
                .send(SubtitleWorkerRequest::EndMediaChange)
                .is_err()
            {
                eprintln!("mpv: subtitle worker stopped after media change");
            }
        };

        fn set_property(name: impl ToString, value: impl SetData, mpv: &Mpv) {
            if let Err(error) = mpv.set_property(&name.to_string(), value) {
                eprintln!("cannot set MPV property: '{error:#}'")
            }
        }

        // An empty `audio-spdif` from the web UI (passthrough off) falls back to the user's mpv config.
        let config_audio_spdif = mpv
            .get_property::<String>("audio-spdif")
            .unwrap_or_default();

        // -- InMsg handler loop --

        let mut ezra_playback = crate::stremio_app::ezra_playback::Playback::new(&mpv);
        if let Err(error) = &ezra_playback {
            eprintln!("Could not set up Ezra playback controls: {error:#}");
        }
        loop {
            enum Input {
                Message(Result<String, flume::RecvError>),
                MediaReady(Result<u64, flume::RecvError>),
            }
            let msg = match flume::Selector::new()
                .recv(&in_msg_receiver, Input::Message)
                .recv(&ready_receiver, Input::MediaReady)
                .wait()
            {
                Input::Message(Ok(msg)) => msg,
                Input::MediaReady(Ok(load_id)) => {
                    let state = video_ready_state
                        .lock()
                        .expect("cannot lock video readiness state");
                    if state.is_ready(load_id) {
                        let mut global_applied = false;
                        if let Ok(playback) = &mut ezra_playback {
                            match playback.apply_startup_preset(&mpv) {
                                Ok(applied) => global_applied = applied,
                                Err(error) => eprintln!(
                                    "Could not apply the playback startup preset: {error:#}"
                                ),
                            }
                        }
                        send_video_ready(&rpc_response_sender, load_id, true, global_applied);
                    }
                    continue;
                }
                Input::Message(Err(_)) | Input::MediaReady(Err(_)) => break,
            };
            if let Ok((crate::stremio_app::ezra_playback::COMMAND, action)) =
                serde_json::from_str::<(&str, &str)>(&msg)
            {
                if let Some(selection) =
                    action.strip_prefix(crate::stremio_app::ezra_playback::SET_GLOBAL_PRESET)
                {
                    if let Ok(playback) = &mut ezra_playback {
                        if let Err(error) = playback.set_global_preset(selection) {
                            eprintln!("Could not update the Global playback preset: {error:#}");
                        }
                    }
                    continue;
                }
                if action == "status" {
                    let mut status = ezra_playback
                        .as_ref()
                        .map(|playback| playback.status(&mpv))
                        .unwrap_or_else(
                            |_| serde_json::json!({"error": "Playback tools are unavailable."}),
                        );
                    if let Some(report) = status["report"].as_object_mut() {
                        report.insert(
                            "audioEvents".into(),
                            serde_json::json!(audio_history.snapshot()),
                        );
                    }
                    status["loadId"] = serde_json::json!(
                        video_ready_state
                            .lock()
                            .expect("cannot lock video readiness state")
                            .ready_sent_id
                    );
                    let _ = rpc_response_sender.send(RPCResponse::response_message(Some(
                        serde_json::json!(["expanded-playback-status", status]),
                    )));
                    continue;
                }
                if let Some(resume) = action.strip_prefix("resume-reload-") {
                    let Some((load_id, position_ms)) = resume.split_once('-') else {
                        continue;
                    };
                    let (Ok(load_id), Ok(position_ms)) = (load_id.parse(), position_ms.parse())
                    else {
                        continue;
                    };
                    if !video_ready_state
                        .lock()
                        .expect("cannot lock video readiness state")
                        .is_ready(load_id)
                    {
                        continue;
                    }
                    if let Err(error) =
                        crate::stremio_app::ezra_playback::resume_reloaded_video(&mpv, position_ms)
                    {
                        eprintln!("Could not resume the reloaded video: {error:#}");
                    }
                    continue;
                }
                let selection = if let Some(preset) =
                    action.strip_prefix(crate::stremio_app::ezra_playback::APPLY_PRESET)
                {
                    let Some((load_id, selection)) = preset.split_once('-') else {
                        continue;
                    };
                    let Ok(load_id) = load_id.parse() else {
                        continue;
                    };
                    if !video_ready_state
                        .lock()
                        .expect("cannot lock video readiness state")
                        .is_ready(load_id)
                    {
                        continue;
                    }
                    let (selection, key) = selection.split_once(':').unwrap_or((selection, ""));
                    Some((load_id, selection, key))
                } else {
                    None
                };
                let result = ezra_playback
                    .as_mut()
                    .map_err(|error| error.to_string())
                    .and_then(|playback| {
                        match selection {
                            Some((_, selection, _)) => playback.apply_media_preset(&mpv, selection),
                            None => playback.handle(&mpv, action),
                        }
                        .map_err(|error| error.to_string())
                    });
                if let Err(error) = result {
                    eprintln!("Ezra playback: {error}");
                    let _ = mpv.command("show-text", &["Ezra playback option unavailable"]);
                } else if let Some((load_id, _, key)) = selection {
                    let _ = rpc_response_sender.send(RPCResponse::response_message(Some(
                        serde_json::json!(["expanded-preset-applied", {"loadId": load_id, "key": key}]),
                    )));
                }
                continue;
            }
            let in_msg: InMsg = match serde_json::from_str(&msg) {
                Ok(in_msg) => in_msg,
                Err(error) => {
                    eprintln!("cannot parse InMsg:{:?} {error:#}", msg);
                    continue;
                }
            };

            match in_msg {
                InMsg(InMsgFn::MpvObserveProp, InMsgArgs::ObProp(PropKey::Bool(prop))) => {
                    observe_property(prop.to_string(), Format::Flag);
                }
                InMsg(InMsgFn::MpvObserveProp, InMsgArgs::ObProp(PropKey::Int(prop))) => {
                    observe_property(prop.to_string(), Format::Int64);
                }
                InMsg(InMsgFn::MpvObserveProp, InMsgArgs::ObProp(PropKey::Fp(prop))) => {
                    observe_property(prop.to_string(), Format::Double);
                }
                InMsg(InMsgFn::MpvObserveProp, InMsgArgs::ObProp(PropKey::Str(prop))) => {
                    observe_property(prop.to_string(), Format::String);
                }
                InMsg(InMsgFn::MpvSetProp, InMsgArgs::StProp(name, PropVal::Bool(value))) => {
                    set_property(name, value, &mpv);
                }
                InMsg(InMsgFn::MpvSetProp, InMsgArgs::StProp(name, PropVal::Num(value))) => {
                    set_property(name, value, &mpv);
                }
                InMsg(InMsgFn::MpvSetProp, InMsgArgs::StProp(name, PropVal::Str(value))) => {
                    let is_vo = name.to_string() == "vo";
                    let value = if is_vo {
                        with_gpu_next_fallback(value)
                    } else if name.to_string() == "audio-spdif" && value.is_empty() {
                        config_audio_spdif.clone()
                    } else {
                        value
                    };
                    set_property(name, value, &mpv);
                    // vo reinit reverts color props to defaults; re-assert for the current display.
                    if is_vo {
                        apply_display_output_mode(
                            &mpv,
                            current_display_output_state(&mpv, window_handle as HWND),
                            gpu_video_processing.load(Ordering::Relaxed),
                        );
                    }
                }
                InMsg(InMsgFn::MpvSetGpuVideoProcessing, InMsgArgs::Flag(enabled)) => {
                    gpu_video_processing.store(enabled, Ordering::Relaxed);
                    apply_display_output_mode(
                        &mpv,
                        current_display_output_state(&mpv, window_handle as HWND),
                        enabled,
                    );
                }
                InMsg(InMsgFn::MpvCommand, InMsgArgs::Cmd(cmd)) => {
                    if cmd.media_transition().is_some() {
                        let restored = ezra_playback
                            .as_mut()
                            .ok()
                            .map(|playback| playback.restore_preset_baseline(&mpv));
                        if let Some(Err(error)) = restored {
                            eprintln!("Could not restore playback settings: {error:#}");
                        }
                    }
                    send_command(cmd);
                }
                msg => {
                    eprintln!("MPV unsupported message: '{msg:?}'");
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::{is_spdif_fallback, loadfile_entry, mpv_event_id, Mpv, VideoReadyState};
    use std::time::{Duration, Instant};

    #[test]
    fn bundled_defaults_and_custom_mpv_config() {
        let mpv = super::create_mpv(std::ptr::null_mut(), None);
        let option = |name: &str| {
            mpv.get_property::<String>(&format!("options/{name}"))
                .unwrap()
        };
        assert_eq!(option("vo"), "gpu-next");
        assert_eq!(option("border-background"), "blur");
        assert_eq!(
            option("background-blur-radius").parse::<f64>().unwrap(),
            20.0
        );
        assert_eq!(option("scale"), "ewa_lanczos");
        assert_eq!(option("cscale"), "ewa_lanczos");
        assert_eq!(option("cache"), "yes");
        assert_eq!(option("cache-on-disk"), "no");
        assert_eq!(option("demuxer-max-bytes"), "2147483648");
        assert_eq!(option("demuxer-max-back-bytes"), "1073741824");
        drop(mpv);

        let file = std::env::temp_dir().join(format!("{}.conf", uuid::Uuid::new_v4()));
        std::fs::write(
            &file,
            "cache=no\ndemuxer-max-bytes=1024MiB\nscale=bilinear\n",
        )
        .unwrap();
        let mpv = super::create_mpv(std::ptr::null_mut(), file.to_str());
        std::fs::remove_file(file).unwrap();
        assert_eq!(mpv.get_property::<String>("options/cache").unwrap(), "no");
        assert_eq!(
            mpv.get_property::<String>("options/demuxer-max-bytes")
                .unwrap(),
            "1073741824"
        );
        assert_eq!(
            mpv.get_property::<String>("options/scale").unwrap(),
            "bilinear"
        );
        assert_eq!(
            mpv.get_property::<String>("options/cscale").unwrap(),
            "ewa_lanczos"
        );
    }

    #[test]
    fn mpv_identifies_each_load_request() {
        let mpv = Mpv::with_initializer(|init| {
            init.set_property("config", "no")?;
            init.set_property("load-scripts", "no")?;
            init.set_property("vo", "null")?;
            init.set_property("ao", "null")
        })
        .expect("test mpv");
        let args = ["loadfile", "null://"].map(str::to_string);
        let first = loadfile_entry(&mpv, &args).expect("first playlist entry");
        let second = loadfile_entry(&mpv, &args).expect("second playlist entry");
        assert_ne!(
            first, second,
            "each request has a distinct entry, even for the same URL"
        );
    }

    #[test]
    fn spdif_fallback_is_detected_from_the_mpv_log() {
        assert!(is_spdif_fallback(
            "cplayer",
            "Falling back to PCM output.\n"
        ));
        assert!(!is_spdif_fallback("ao", "Falling back to PCM output.\n"));
        assert!(!is_spdif_fallback("cplayer", "Starting playback...\n"));
    }

    #[test]
    fn ready_follows_file_loaded_restart_once() {
        let mut state = VideoReadyState::default();
        let load_id = state.begin_transition();
        state.expect_entry(10);
        state.start_file(10);
        assert_eq!(state.playback_restarted(), None);
        state.file_loaded();
        assert_eq!(state.playback_restarted(), Some(load_id));
        assert!(state.is_ready(load_id));
        assert!(!state.is_ready(load_id + 1));
        assert_eq!(state.playback_restarted(), None);
        state.begin_transition();
        assert!(!state.is_ready(load_id));
    }

    #[test]
    fn new_transition_ignores_stale_events_and_skipped_loads() {
        let mut state = VideoReadyState::default();
        state.begin_transition();
        state.expect_entry(10);
        state.start_file(10);

        state.begin_transition();
        state.expect_entry(11); // mpv replaces this entry before it starts.
        let current_load = state.begin_transition();
        state.expect_entry(12);
        state.file_loaded(); // A late event from entry 10.
        assert_eq!(state.playback_restarted(), None);
        state.start_file(12);
        state.file_loaded();
        assert_eq!(state.playback_restarted(), Some(current_load));
        assert!(state.is_ready(current_load));
    }

    #[test]
    fn readiness_follows_a_playlist_redirect() {
        let mut state = VideoReadyState::default();
        let load_id = state.begin_transition();
        state.expect_entry(10);
        state.start_file(10);
        state.end_file(&libmpv2_sys::mpv_event_end_file {
            reason: libmpv2::mpv_end_file_reason::Redirect,
            error: 0,
            playlist_entry_id: 10,
            playlist_insert_id: 11,
            playlist_insert_num_entries: 2,
        });
        state.start_file(11);
        state.file_loaded();
        assert_eq!(state.playback_restarted(), Some(load_id));
    }

    #[test]
    fn stop_never_becomes_ready() {
        let mut state = VideoReadyState::default();
        state.begin_transition();
        state.expect_entry(10);
        state.start_file(10);
        state.begin_transition();
        state.file_loaded();
        assert_eq!(state.playback_restarted(), None);
    }

    #[test]
    fn failed_current_load_is_reported_and_failed_superseded_load_is_ignored() {
        let mpv = Mpv::with_initializer(|init| {
            init.set_property("config", "no")?;
            init.set_property("load-scripts", "no")?;
            init.set_property("vo", "null")?;
            init.set_property("ao", "null")
        })
        .expect("test mpv");
        let mut state = VideoReadyState::default();
        let missing = std::env::temp_dir().join(format!("{}.mp4", uuid::Uuid::new_v4()));
        state.begin_transition();
        let entry = loadfile_entry(
            &mpv,
            &["loadfile".into(), missing.to_string_lossy().into_owned()],
        )
        .unwrap();
        state.expect_entry(entry);
        let deadline = Instant::now() + Duration::from_secs(5);
        let response = loop {
            assert!(
                Instant::now() < deadline,
                "mpv did not report the failed load"
            );
            // Read the real event on this test client without observing Windows audio devices.
            let event = unsafe { &*libmpv2_sys::mpv_wait_event(mpv.ctx.as_ptr(), 0.1) };
            if event.event_id == mpv_event_id::EndFile {
                let failed = unsafe { &*event.data.cast::<libmpv2_sys::mpv_event_end_file>() };
                assert!(failed.error < 0);
                let superseded = libmpv2_sys::mpv_event_end_file {
                    playlist_entry_id: entry - 1,
                    ..*failed
                };
                assert!(state.finish_file(&superseded).is_none());
                break state.finish_file(failed).unwrap().to_value().unwrap();
            }
        };
        assert_eq!(response[0], "mpv-event-ended");
        assert_eq!(response[1]["reason"], "error");
    }
}
