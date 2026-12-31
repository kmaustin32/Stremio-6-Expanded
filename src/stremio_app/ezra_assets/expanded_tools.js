(() => {
    'use strict';
    const bridge = window.chrome?.webview;
    if (window !== window.top || location.origin !== 'https://web.stremio.com' || !bridge) return;

    const updateCommand = 'expanded-updates';
    const playerCommand = 'ezra-playback';
    const channelKey = 'stremio-expanded-update-channel';
    const recoveryKey = 'stremio-expanded-playback-recovery';
    const reloadStateKey = 'expandedPlaybackReload';
    const globalPresetKey = 'stremio-expanded-playback-default-v1';
    const animePresetKey = 'stremio-expanded-playback-anime-v1';
    const liveActionPresetKey = 'stremio-expanded-playback-live-action-v1';
    const defaultPreset = {shader:0, sharpening:0, blur:true};
    const presetNames = ['Off', 'Anime4K Mode A (HQ)', 'Anime4K Mode B (HQ)', 'Anime4K Mode C (HQ)',
        'Anime4K Mode A+A (HQ)', 'Anime4K Mode B+B (HQ)', 'Anime4K Mode C+A (HQ)', 'FSR'];
    const pending = new Map();
    const navigation = window.navigation && 'oncurrententrychange' in window.navigation ? window.navigation : null;
    let updatePanel, playbackButton, playbackDialog, observer, mountQueued, playerLoad;
    const reloadPath = location.hash.split('?')[0];
    let pendingReload;
    if (history.state?.[reloadStateKey]) {
        // Consume the bookmark once and preserve the hosted router's history state.
        const {[reloadStateKey]: saved, ...state} = history.state;
        history.replaceState(state, '');
        if (reloadPath.startsWith('#/player/') && Number.isSafeInteger(saved.positionMs) &&
            saved.positionMs >= 0 && Number.isSafeInteger(saved.previousLoadId) &&
            saved.previousLoadId > 0 && saved.expires > Date.now()) pendingReload = saved;
    }

    function element(tag, label) {
        const node = document.createElement(tag);
        if (label) node.textContent = label;
        return node;
    }

    function button(label, click) {
        const node = element('button', label);
        node.type = 'button';
        node.addEventListener('click', click);
        return node;
    }

    function send(...args) {
        bridge.postMessage(JSON.stringify({id: 1, args}));
    }

    function preference(key) {
        try {return localStorage.getItem(key);} catch {return null;}
    }

    function readPreset(key) {
        try {
            const preset = JSON.parse(preference(key) || 'null');
            return Number.isInteger(preset?.shader) && preset.shader >= 0 && preset.shader < presetNames.length &&
                Number.isInteger(preset.sharpening) && preset.sharpening >= 0 && preset.sharpening <= 150 &&
                (preset.blurStrength === undefined || (Number.isInteger(preset.blurStrength) &&
                    preset.blurStrength >= 1 && preset.blurStrength <= 50)) &&
                typeof preset.blur === 'boolean' ? preset : null;
        } catch {return null;}
    }

    function playerTitle(path) {
        const [, route, , , , type, encodedId] = path.split('/');
        if (route !== 'player' || !['movie', 'series', 'anime'].includes(type) || !encodedId) return null;
        try {
            const id = decodeURIComponent(encodedId);
            if (!/^[\w.:-]{1,256}$/.test(id)) return null;
            return {type, id};
        } catch {return null;}
    }

    async function applyCategoryPreset(load) {
        const title = playerTitle(load.path);
        if (!title || (!readPreset(animePresetKey) && !readPreset(liveActionPresetKey))) return;
        let category;
        try {
            category = await window.__stremioForkLists?.playbackCategory(title.id, title.type);
        } catch {return;}
        if (playerLoad !== load || load.manualPreset || location.hash.split('?')[0] !== load.path) return;
        const key = category === 'anime' ? animePresetKey : category === 'live-action' ? liveActionPresetKey : null;
        const preset = key && readPreset(key);
        if (preset) send(playerCommand, presetCommand(load.id, key, preset));
    }

    function presetCommand(id, key, preset) {
        return 'apply-preset-' + id + '-' + presetValue(preset) + ':' + key;
    }

    function onVideoReady({loadId, ready, globalPresetApplied}) {
        if (!Number.isSafeInteger(loadId) || loadId <= 0) return;
        if (ready === false && (!playerLoad || loadId > playerLoad.id)) {
            playerLoad = {id:loadId};
            playbackDialog?.resetForVideo();
        }
        const load = playerLoad;
        if (ready !== true || !activePlayer() || load?.id !== loadId || load.ready) return;
        load.path = location.hash.split('?')[0];
        load.ready = true;
        load.activePreset = globalPresetApplied ? globalPresetKey : 'default';
        applyCategoryPreset(load);
        if (pendingReload && loadId > pendingReload.previousLoadId) {
            const {positionMs, expires} = pendingReload;
            pendingReload = undefined;
            if (load.path === reloadPath && expires > Date.now()) {
                send(playerCommand, 'resume-reload-' + loadId + '-' + positionMs);
            }
        }
        if (playbackDialog?.open && playbackDialog.playerPath === load.path) playbackDialog.resetForVideo();
    }

    function presetValue(preset) {
        const {shader, sharpening, blur} = preset;
        const values = [shader, sharpening, Number(blur)];
        if (preset.blurStrength !== undefined) values.push(preset.blurStrength);
        return values.join('-');
    }

    function syncGlobalPreset() {
        const preset = readPreset(globalPresetKey);
        try {
            send(playerCommand, 'set-global-preset-' + (preset ? presetValue(preset) : ''));
        } catch (error) {
            console.error('Could not send the Global playback preset to the desktop player.', error);
        }
    }

    function syncPlaybackRecovery() {
        send(playerCommand, preference(recoveryKey) === 'off' ? 'recovery-off' : 'recovery-on');
    }

    function updateRequest(action, details) {
        return new Promise((resolve, reject) => {
            const requestId = crypto.randomUUID();
            const timeout = setTimeout(() => {
                pending.delete(requestId);
                reject(new Error('The app did not respond. Try again.'));
            }, action === 'download' ? 190000 : 25000);
            pending.set(requestId, result => {
                clearTimeout(timeout);
                if (result.error) reject(new Error(result.error));
                else resolve(result);
            });
            try { send(updateCommand, {action, requestId, ...details}); }
            catch (error) {
                pending.delete(requestId);
                clearTimeout(timeout);
                reject(error);
            }
        });
    }

    function versionLabel(version) {
        return version.replace(/-custom\.(\d+)$/, ' Beta $1');
    }

    function createUpdates() {
        const panel = element('section');
        panel.className = 'expanded-tools expanded-update-panel';
        panel.setAttribute('aria-label', 'Expanded updates');
        const title = element('h2', 'Stremio 6 Expanded');
        const row = element('div');
        row.className = 'expanded-tools-row';
        const channel = element('select');
        const channelLabel = element('label', 'Update channel ');
        channelLabel.append(channel);
        channel.append(new Option('Stable', 'stable'), new Option('Beta', 'beta'));
        const savedChannel = localStorage.getItem(channelKey);
        channel.value = savedChannel === 'beta' ? 'beta' : 'stable';
        const message = element('p');
        message.setAttribute('role', 'status');
        let available;
        let portable = false;
        const busy = value => { channel.disabled = check.disabled = next.disabled = value; };
        const check = button('Check for updates', async () => {
            busy(true);
            next.hidden = true;
            message.textContent = 'Checking GitHub for updates...';
            try {
                const result = await updateRequest('check', {channel: channel.value});
                available = result.available;
                message.textContent = available ? 'Available: ' + versionLabel(available) : 'You are up to date on this channel.';
                if (available) {
                    next.textContent = portable ? 'Download portable ZIP' : 'Download update';
                    next.dataset.action = 'download';
                    next.hidden = false;
                }
            } catch (error) { message.textContent = error.message; }
            finally { busy(false); }
        });
        const next = button('Download update', async () => {
            const action = next.dataset.action;
            busy(true);
            if (action === 'download') message.textContent = 'Downloading and verifying the update...';
            try {
                await updateRequest(action, {version: available});
                if (action === 'download') {
                    message.textContent = portable ? 'Verified ZIP saved to Downloads.' :
                        'Download verified. The app will close when you open the installer.';
                    next.textContent = portable ? 'Open download folder' : 'Close app and open installer';
                    next.dataset.action = 'open';
                }
            } catch (error) { message.textContent = error.message; }
            finally { busy(false); }
        });
        channel.addEventListener('change', () => {
            localStorage.setItem(channelKey, channel.value);
            available = undefined;
            next.hidden = true;
            message.textContent = '';
        });
        next.hidden = true;
        check.disabled = true;
        row.append(channelLabel, check, next);
        panel.append(title, row, message);
        updateRequest('info').then(info => {
            title.textContent += ' ' + versionLabel(info.version);
            portable = info.portable;
            if (savedChannel !== 'stable' && savedChannel !== 'beta' && !localStorage.getItem(channelKey) &&
                /-custom\./.test(info.version)) channel.value = 'beta';
            check.disabled = false;
        }).catch(error => { message.textContent = error.message; check.disabled = false; });
        return panel;
    }

    function reportText(report) {
        const number = value => Number.isFinite(value) ? value : 'Unavailable';
        const yesNo = value => typeof value === 'boolean' ? value ? 'Yes' : 'No' : 'Unavailable';
        const seconds = value => Number.isFinite(value) ? value.toFixed(3) + ' s' : 'Unavailable';
        const action = key => ({resync:'Resync', 'short-seek':'Short seek', 'audio-reset':'Audio reset'}[key]);
        const audio = sample => [
            'Audio track / codec / output: ' + number(sample.audioId) + ' / ' +
                (sample.audio || 'Unavailable') + ' / ' + (sample.ao || 'Unavailable'),
            'Sample rate (Hz) / channels: ' + number(sample.sampleRate) + ' / ' + number(sample.channels),
            'Audio timestamp / A/V sync: ' + seconds(sample.audioPts) + ' / ' + seconds(sample.avsync),
        ];
        const details = report.details || {};
        const audioEvents = Array.isArray(report.audioEvents) ? report.audioEvents : [];
        const incident = report.recovery?.incident;
        const cache = incident?.cache || {};
        return [
            'Stremio 6 Expanded ' + versionLabel(report.version),
            'Video: ' + report.resolution + ' / ' + (report.codec ?? 'Unknown codec') + ' / ' + number(report.fps) + ' fps',
            'Hardware decoder: ' + (report.hardwareDecoder ?? 'Inactive or unavailable'),
            'Video output: ' + (report.output ?? 'Unavailable'),
            'Dropped frames (renderer / decoder): ' + number(report.renderDropped) + ' / ' + number(report.decoderDropped),
            'Display Hz / mistimed frames / delayed frames: ' + number(details.displayFps) + ' / ' +
                number(details.mistimed) + ' / ' + number(details.delayed),
            'Position / duration: ' + seconds(details.position) + ' / ' + seconds(details.duration),
            'Speed / paused / seekable: ' + number(details.speed) + ' / ' + yesNo(details.paused) + ' / ' + yesNo(details.seekable),
            ...audio(details),
            'Audio output format / Hz / channels: ' + (details.outputFormat || 'Unavailable') + ' / ' +
                number(details.outputRate) + ' / ' + number(details.outputChannels),
            'Audio delay / volume (%) / muted: ' + seconds(details.audioDelay) + ' / ' + number(details.volume) + ' / ' + yesNo(details.muted),
            'Cache input (bytes/s): ' + number(details.cacheSpeed),
            'Waiting for buffer: ' + yesNo(report.buffering),
            'Seeking or resyncing: ' + yesNo(report.seeking),
            'Buffer fill: ' + (Number.isFinite(report.bufferPercent) ? report.bufferPercent + '%' : 'Unavailable'),
            'Buffered video: ' + (Number.isFinite(report.bufferSeconds) ? report.bufferSeconds.toFixed(2) + ' s' : 'Unavailable'),
            'Video filters active: ' + yesNo(report.videoFilters),
            'NVIDIA video scaling / HDR: ' + yesNo(report.gpuScaling) + ' / ' + yesNo(report.gpuHdr),
            'Upscaling: ' + report.upscaling,
            'Enhancement: ' + (Number.isFinite(report.sharpening) ? report.sharpening + '%' : 'Unavailable'),
            'Ambient blur: ' + yesNo(report.borderBlur),
            'Blur strength: ' + (report.blurStrength ?? 'Unavailable'),
            'Black-bar crop: ' + yesNo(report.blackBarCrop),
            'Recovery state: ' + (report.recovery?.state || 'Unavailable'),
            'Automatic recovery attempts: ' + number(report.recovery?.attempts),
            'Last recovery action: ' + (action(report.recovery?.action) ?? 'None'),
            ...(Array.isArray(report.audioEvents) ? [
                '',
                'Audio events since playback started (last 24, current video)',
                ...(audioEvents.length ? audioEvents.map(event => {
                    const context = [event.paused && 'paused', event.seeking && 'seeking',
                        event.buffering && 'buffering'].filter(Boolean);
                    return seconds(event.age) + ' ago at ' + seconds(event.position) + ' · ' + event.label +
                        (context.length ? ' (' + context.join(', ') + ')' : '') +
                        ' · Audio timestamp / A/V sync: ' + seconds(event.audioPts) + ' / ' + seconds(event.avsync);
                }) : ['No audio events reported by mpv.']),
            ] : []),
            ...(incident ? [
                '',
                'Most recent stall in this app session (may be from a previous video)',
                'Detected (UTC): ' + incident.utc,
                'Outcome: ' + incident.outcome + ' after ' + seconds(incident.elapsed),
                'Position / duration: ' + seconds(incident.position) + ' / ' + seconds(incident.duration),
                'Codec / decoder / output: ' + (incident.video || 'Unavailable') + ' / ' +
                    (incident.decoder || 'Unavailable') + ' / ' + (incident.output || 'Unavailable'),
                'Dropped frames (renderer / decoder): ' + number(incident.dropped) + ' / ' + number(incident.decoderDropped),
                ...audio(incident),
                'Seekable / underrun: ' + yesNo(incident.seekable) + ' / ' + yesNo(cache.underrun),
                'Buffer fill (%) / duration: ' + number(cache.fill) + ' / ' + seconds(cache.seconds),
                'Continuous cache ahead / gap to next range: ' + seconds(cache.ahead) + ' / ' + seconds(cache.gap),
                'Forward bytes / input bytes per second: ' + number(cache.bytes) + ' / ' + number(cache.rate),
                ...(Array.isArray(incident.steps) ? incident.steps.map(step =>
                    '+' + number(step.seconds) + ' s  ' + (action(step.detail) || step.detail)) : []),
            ] : []),
        ].join('\n');
    }

    function field(label, control) {
        const row = element('div');
        row.className = 'expanded-playback-field';
        row.append(label, control);
        return row;
    }

    function showPlayback() {
        if (playbackDialog?.open && playbackDialog.isConnected) return;
        const player = document.querySelector('[class*="player-container-"]');
        if (!player) return;
        playbackDialog?.dispose();
        const popup = element('dialog');
        popup.playerPath = location.hash.split('?')[0];
        popup.className = 'expanded-tools expanded-playback-dialog';
        popup.setAttribute('aria-label', 'Playback Tools');
        // Keep dialog interactions off the player's global gesture handlers.
        const stopPlayerGesture = event => event.stopPropagation();
        for (const type of ['pointerdown', 'mousedown', 'touchstart', 'click', 'dblclick', 'wheel']) {
            popup.addEventListener(type, stopPlayerGesture);
        }
        const title = element('h2', 'Playback Tools');
        const message = element('p', 'Waiting for the player...');
        message.setAttribute('role', 'status');
        message.id = 'expanded-playback-status';
        const blur = button('Off', () => operate('blur'));
        blur.setAttribute('aria-label', 'Ambient Blur: Off');
        blur.setAttribute('aria-pressed', 'false');
        const crop = button('Detect Black Bars', () => operate('detect'));
        const shader = element('select');
        shader.id = 'expanded-playback-upscaling';
        const shaderLabel = element('label', 'Upscaling');
        shaderLabel.htmlFor = shader.id;
        const selectWrap = element('div');
        selectWrap.className = 'expanded-playback-select';
        selectWrap.append(shader);
        shader.append(...presetNames.map((name, index) => new Option(name, index)), new Option('Custom shaders', '-1'));
        shader.lastElementChild.disabled = true;
        shader.addEventListener('change', () => operate(shader.value === '0' ? 'upscaling-off' : 'shader-' + shader.value));
        function slider(name, labelText, min, max, command, suffix = '') {
            const input = element('input');
            input.type = 'range';
            input.id = 'expanded-playback-' + name;
            input.min = min;
            input.max = max;
            input.value = min;
            input.disabled = true;
            const label = element('label', labelText);
            label.htmlFor = input.id;
            const value = element('span');
            value.setAttribute('aria-hidden', 'true');
            const control = element('div');
            control.className = 'expanded-playback-slider';
            control.append(input, value);
            function display() {
                value.textContent = input.value + suffix;
                const fill = (input.valueAsNumber - min) * 100 / (max - min);
                input.style.setProperty('--expanded-sharpening-fill', fill + '%');
                input.setAttribute('aria-valuetext', input.valueAsNumber ? value.textContent : 'Off');
            }
            display();
            let frame;
            function cancel() {
                cancelAnimationFrame(frame);
                frame = undefined;
            }
            function apply() {
                if (frame === undefined) return;
                cancel();
                send(playerCommand, command + input.value);
            }
            input.addEventListener('input', () => {
                display();
                frame ??= requestAnimationFrame(apply);
            });
            input.addEventListener('change', apply);
            function update(amount, available) {
                input.disabled = !available;
                if (frame !== undefined || input.matches(':active') || !Number.isFinite(amount)) return;
                const next = String(Math.min(max, Math.max(min, Math.round(amount))));
                if (input.value !== next) {
                    input.value = next;
                    display();
                }
            }
            return {input, row:field(label, control), apply, cancel, update};
        }
        const strength = slider('blur-strength', 'Blur strength', 1, 50, 'blur-strength-');
        const enhancement = slider('sharpening', 'Enhancement', 0, 150, 'sharpen-', '%');
        const sharpening = enhancement.input;
        const applySliders = () => {
            strength.apply();
            enhancement.apply();
        };
        const fallback = element('textarea');
        fallback.readOnly = true;
        fallback.hidden = true;
        fallback.rows = 3;
        fallback.setAttribute('aria-label', 'Playback report text');
        fallback.setAttribute('aria-describedby', message.id);
        let report;
        let playerMessage = message.textContent, feedback = '';
        const renderMessage = () => {
            const content = feedback || playerMessage;
            if (message.textContent !== content) message.textContent = content;
        };
        const copy = button('Copy playback report', async () => {
            if (!report) return;
            const output = reportText(report);
            try {
                await navigator.clipboard.writeText(output);
                feedback = 'Playback report copied.';
                fallback.hidden = true;
            } catch {
                fallback.value = output;
                fallback.hidden = false;
                fallback.focus();
                fallback.select();
                feedback = 'Press Ctrl+C to copy the selected report.';
            }
            renderMessage();
        });
        const automaticRecovery = button('', () => {
            const enable = automaticRecovery.getAttribute('aria-checked') !== 'true';
            try {
                localStorage.setItem(recoveryKey, enable ? 'on' : 'off');
                syncPlaybackRecovery();
                showRecoveryPreference();
                feedback = '';
            } catch {
                feedback = 'Could not change automatic recovery.';
            }
            renderMessage();
        });
        automaticRecovery.setAttribute('role', 'switch');
        automaticRecovery.setAttribute('aria-label', 'Automatic playback recovery');
        function showRecoveryPreference() {
            const enabled = preference(recoveryKey) !== 'off';
            automaticRecovery.setAttribute('aria-checked', String(enabled));
            automaticRecovery.textContent = enabled ? 'On' : 'Off';
        }
        showRecoveryPreference();
        popup.showRecoveryPreference = showRecoveryPreference;
        const reloadVideo = button('Reload video', () => {
            const path = location.hash.split('?')[0];
            const positionMs = Math.round(videoStatus?.recovery?.position * 1000);
            if (reloadVideo.hidden || !playerLoad?.ready || playerLoad.path !== path || popup.playerPath !== path ||
                videoStatus.loadId !== playerLoad.id || !Number.isSafeInteger(positionMs) || positionMs < 0) return;
            history.replaceState({...history.state, [reloadStateKey]: {
                positionMs, previousLoadId: playerLoad.id, expires: Date.now() + 5 * 60 * 1000,
            }}, '');
            location.reload();
        });
        reloadVideo.hidden = true;
        const scope = element('select');
        scope.id = 'expanded-playback-preset-scope';
        scope.append(new Option('Default', 'default'), new Option('Anime', animePresetKey),
            new Option('Live Action', liveActionPresetKey), new Option('Global', globalPresetKey));
        const presetLabel = element('label', 'Playback preset');
        presetLabel.htmlFor = scope.id;
        const presetSummary = element('span');
        let videoStatus;
        const activeScope = () => playerLoad?.path === popup.playerPath ? playerLoad.activePreset : 'default';
        scope.value = activeScope();
        const selectedPreset = () => scope.value === 'default'
            ? defaultPreset : readPreset(scope.value);
        const canApplyPreset = preset => preset && videoStatus?.ready && playerLoad?.ready &&
            videoStatus.loadId === playerLoad.id && playerLoad.path === popup.playerPath && location.hash.split('?')[0] === popup.playerPath;
        function applySelectedPreset() {
            const preset = selectedPreset();
            if (!canApplyPreset(preset)) return;
            applySliders();
            playerLoad.manualPreset = true;
            operate(presetCommand(playerLoad.id, scope.value, preset));
        }
        const applySaved = button('Apply preset', applySelectedPreset);
        const saveDefault = button('Save current preset', () => {
            applySliders();
            const preset = {shader:Number(shader.value), sharpening:sharpening.valueAsNumber,
                blurStrength:strength.input.valueAsNumber, blur:blur.getAttribute('aria-pressed') === 'true'};
            savePreset(preset);
        });
        const clearDefault = button('Clear preset', () => savePreset(null));
        scope.addEventListener('change', () => {
            popup.stagedPreset = true;
            feedback = '';
            showSavedPreset();
            renderMessage();
        });
        function savePreset(preset) {
            if (scope.value === 'default') return;
            try {
                if (preset) localStorage.setItem(scope.value, JSON.stringify(preset));
                else localStorage.removeItem(scope.value);
                if (scope.value === globalPresetKey) syncGlobalPreset();
                showSavedPreset();
                feedback = preset ? 'Preset saved for future playback.' : 'Saved preset cleared.';
            } catch {
                feedback = 'Could not save the playback preset.';
            }
            renderMessage();
        }
        function updatePresetButtons(preset = selectedPreset()) {
            const isDefault = scope.value === 'default';
            applySaved.disabled = !canApplyPreset(preset);
            saveDefault.disabled = isDefault || !videoStatus?.ready || videoStatus.shader < 0 || strength.input.disabled;
            clearDefault.disabled = isDefault || !preset;
        }
        function showSavedPreset() {
            const preset = selectedPreset();
            presetSummary.textContent = preset
                ? presetNames[preset.shader] + ' / ' + preset.sharpening + '% / Blur ' + (preset.blur ? 'On' : 'Off') +
                    ' (' + (preset.blurStrength ?? 'mpv.conf') + ')'
                : 'No preset saved';
            updatePresetButtons(preset);
        }
        showSavedPreset();
        popup.presetApplied = () => {
            if (popup.stagedPreset || playerLoad.path !== popup.playerPath) return;
            scope.value = activeScope();
            showSavedPreset();
        };
        popup.resetForVideo = () => {
            popup.stagedPreset = false;
            strength.cancel();
            enhancement.cancel();
            scope.value = activeScope();
            feedback = '';
            reloadVideo.hidden = true;
            showSavedPreset();
            renderMessage();
            refresh();
        };
        const show = status => {
            videoStatus = status;
            blur.disabled = shader.disabled = copy.disabled = !status.ready;
            crop.disabled = !status.ready || status.crop === 'detecting';
            strength.update(status.blurStrength, status.ready && Number.isFinite(status.blurStrength));
            enhancement.update(status.sharpening ?? 0, status.ready && status.sharpeningAvailable);
            updatePresetButtons();
            sharpening.title = status.ready && !status.sharpeningAvailable ? 'Enhancement requires GPU Next.' : '';
            if (status.ready) {
                const blurLabel = status.blur ? 'On' : 'Off';
                if (blur.textContent !== blurLabel) {
                    blur.textContent = blurLabel;
                    blur.setAttribute('aria-label', 'Ambient Blur: ' + blurLabel);
                    blur.setAttribute('aria-pressed', String(status.blur));
                }
                const cropLabel = status.crop === 'locked' ? 'Restore Frame' :
                    status.crop === 'detecting' ? 'Detecting Black Bars...' : 'Detect Black Bars';
                if (crop.textContent !== cropLabel) crop.textContent = cropLabel;
                const shaderValue = String(status.shader);
                if (shader.value !== shaderValue) shader.value = shaderValue;
            }
            const recoveryState = status.recovery?.state;
            reloadVideo.hidden = !status.ready || !playerLoad?.ready || recoveryState !== 'failed' ||
                playerLoad.path !== popup.playerPath || status.loadId !== playerLoad.id ||
                !Number.isFinite(status.recovery.position) || status.recovery.position < 0;
            const recoveryMessage = recoveryState === 'recovering' ? 'Trying to resume playback…'
                : recoveryState === 'failed' ? 'Playback is still stalled. You can reload this video.' : '';
            playerMessage = status.error || (status.ready ? recoveryMessage || status.cropMessage || '' : 'Play a video to use these tools.');
            renderMessage();
            report = status.report;
        };
        const operate = action => {
            feedback = '';
            fallback.hidden = true;
            renderMessage();
            send(playerCommand, action);
            refresh();
        };
        const refresh = () => send(playerCommand, 'status');
        blur.disabled = crop.disabled = shader.disabled = copy.disabled = saveDefault.disabled = true;
        const fields = element('div');
        fields.className = 'expanded-playback-fields';
        const presetActions = element('div');
        presetActions.className = 'expanded-preset-actions';
        presetActions.append(applySaved, saveDefault, clearDefault);
        const presetControls = element('div');
        presetControls.className = 'expanded-preset-controls';
        presetControls.append(scope, presetSummary, presetActions);
        fields.append(
            field(element('span', 'Ambient blur'), blur),
            strength.row,
            field(element('span', 'Black bars'), crop),
            field(shaderLabel, selectWrap),
            enhancement.row,
            field(element('span', 'Automatic playback recovery'), automaticRecovery),
            field(presetLabel, presetControls)
        );
        const messages = element('div');
        messages.className = 'expanded-playback-messages';
        messages.append(message, fallback);
        const footer = element('div');
        footer.className = 'expanded-playback-footer';
        const done = button('Done', () => popup.close());
        done.className = 'expanded-playback-done';
        footer.append(copy, reloadVideo, done);
        const content = element('div');
        content.className = 'expanded-playback-content';
        content.append(fields, messages);
        popup.append(title, content, footer);
        // A modal is drawn above the player but still inherits its theme.
        player.append(popup);
        popup.showModal();
        const timer = setInterval(refresh, 750);
        popup.dispose = () => {
            clearInterval(timer);
            strength.cancel();
            enhancement.cancel();
            if (popup.open && popup.isConnected) popup.close();
            popup.remove();
            if (playbackDialog === popup) playbackDialog = undefined;
        };
        popup.addEventListener('close', popup.dispose, {once: true});
        popup.showStatus = show;
        playbackDialog = popup;
        refresh();
    }

    bridge.addEventListener('message', event => {
        let response = event.data;
        if (typeof response === 'string') {
            try { response = JSON.parse(response); } catch { return; }
        }
        if (!Array.isArray(response?.args)) return;
        const [name, payload] = response.args;
        if (!payload) return;
        if (name === updateCommand) {
            const receive = pending.get(payload.requestId);
            pending.delete(payload.requestId);
            receive?.(payload);
        } else if (name === 'expanded-playback-status') playbackDialog?.showStatus(payload);
        else if (name === 'mpv-event-video-ready') onVideoReady(payload);
        else if (name === 'expanded-preset-applied' && playerLoad?.ready && payload.loadId === playerLoad.id &&
            ['default', animePresetKey, liveActionPresetKey, globalPresetKey].includes(payload.key)) {
            playerLoad.activePreset = payload.key;
            playbackDialog?.presetApplied();
        }
    });

    const activeHelp = () => /^#\/settings\/help\/?(?:\?|$)/.test(location.hash);
    const activePlayer = () => /^#\/player(?:[/?]|$)/.test(location.hash);
    function mount() {
        mountQueued = false;
        if (activeHelp()) {
            const pane = document.querySelector('[class*="settings-content-"] [class*="page-container-"]');
            if (pane) {
                updatePanel ??= createUpdates();
                const page = pane.querySelector(':scope > [class*="page-"]') ?? pane;
                const heading = page.querySelector(':scope > [class*="head-"]');
                if (heading) {
                    if (heading.nextElementSibling !== updatePanel) heading.after(updatePanel);
                } else if (page.firstElementChild !== updatePanel) page.prepend(updatePanel);
            }
        } else updatePanel?.remove();
        const inPlayer = activePlayer();
        if (playbackDialog && (!inPlayer || !playbackDialog.isConnected ||
            playbackDialog.playerPath !== location.hash.split('?')[0])) playbackDialog.dispose();
        if (inPlayer) {
            // Attach to the controls layer, not the clipped row that holds the native buttons.
            const bar = document.querySelector('[class*="player-container-"] [class*="control-bar-container-"]');
            if (bar && playbackButton?.parentElement !== bar) {
                if (!playbackButton) {
                    playbackButton = button('Playback Tools', showPlayback);
                    playbackButton.className = 'expanded-tools expanded-playback-button';
                    playbackButton.setAttribute('aria-haspopup', 'dialog');
                    playbackButton.setAttribute('aria-keyshortcuts', 'Alt+X');
                    playbackButton.title = 'Playback Tools (Alt+X)';
                }
                bar.append(playbackButton);
            }
        } else {
            playbackButton?.remove();
        }
    }

    const queueMount = () => {
        if (!mountQueued) {
            mountQueued = true;
            requestAnimationFrame(mount);
        }
    };
    function routeChanged() {
        if (pendingReload && location.hash.split('?')[0] !== reloadPath) pendingReload = undefined;
        observer ??= new MutationObserver(() => {
            if (activeHelp() || activePlayer() || updatePanel?.isConnected ||
                playbackButton?.isConnected || playbackDialog?.open) queueMount();
        });
        observer.disconnect();
        // Older WebViews can detect in-app route changes from the rendered content.
        if (!navigation || activeHelp() || activePlayer())
            observer.observe(document.body, {childList: true, subtree: true});
        queueMount();
    }

    function start() {
        const style = element('style');
        style.textContent = `
            .expanded-tools {
                --expanded-foreground: var(--foreground-color-primary, #f4f3fa);
                --expanded-muted: var(--foreground-color-secondary, #cac5d0);
                --expanded-surface: var(--modal-background-color, #22232c);
                /* Match the seek bar's theme accent; the brand color can stay purple. */
                --expanded-accent: var(--accent-background-color, var(--accent-color, #7b5bf5));
                --expanded-accent-text: var(--accent-foreground-color, white);
                --expanded-line: color-mix(in srgb, var(--expanded-foreground) 18%, transparent);
                --expanded-field: color-mix(in srgb, var(--expanded-foreground) 8%, var(--expanded-surface));
                color: var(--expanded-foreground);
                font: inherit;
            }
            .expanded-tools [hidden] { display: none !important; }
            .expanded-tools h2 { font: inherit; font-weight: 600; margin: 0 0 .75rem; }
            .expanded-tools p { font-size: .9rem; margin: .6rem 0 0; }
            .expanded-tools p:empty { display: none; }
            .expanded-update-panel {
                background: var(--surface-background-color, #22232c);
                border-radius: 1rem;
                padding: 1rem;
            }
            .expanded-tools-row { display: flex; flex-wrap: wrap; gap: .65rem; align-items: center; }
            .expanded-tools button, .expanded-tools select, button.expanded-playback-button {
                background: var(--expanded-surface);
                background: var(--expanded-field);
                color: inherit;
                border: 1px solid transparent;
                border-color: var(--expanded-line);
                border-radius: .65rem;
                padding: .48rem .75rem;
                cursor: pointer;
                font: inherit;
                font-size: .88rem;
            }
            .expanded-tools select { max-inline-size: 100%; }
            .expanded-tools option { color: var(--expanded-foreground); background: var(--expanded-surface); }
            .expanded-tools button:hover:not(:disabled) {
                border-color: var(--expanded-accent);
                background: color-mix(in srgb, var(--expanded-accent) 20%, var(--expanded-field));
            }
            .expanded-tools :is(button, select, input, textarea):focus-visible, button.expanded-playback-button:focus-visible {
                outline: 2px solid var(--expanded-accent);
                /* The hosted UI clips overflow on containers around these controls. */
                outline-offset: -2px;
            }
            .expanded-tools button:disabled, .expanded-tools select:disabled { opacity: .55; cursor: default; }
            button.expanded-playback-button {
                position: absolute;
                inset-inline-start: clamp(.75rem, 2.2vw, 2rem);
                inset-block-end: calc(100% + .4rem);
                white-space: nowrap;
                background: var(--expanded-surface);
                background: color-mix(in srgb, var(--expanded-surface) 91%, transparent);
                backdrop-filter: blur(15px);
                color: var(--expanded-foreground);
                border-radius: 100vw;
                padding-inline: .95rem;
            }
            button.expanded-playback-button:hover {
                background-color: transparent;
                outline: var(--focus-outline-size, 2px) solid var(--expanded-accent);
                outline-offset: calc(-1 * var(--focus-outline-size, 2px));
            }
            .expanded-playback-dialog {
                box-sizing: border-box;
                inline-size: min(32rem, calc(100vw - 1.5rem));
                max-block-size: calc(100% - 1.5rem);
                margin: auto;
                padding: clamp(.85rem, 3vw, 1.35rem);
                overflow: hidden;
                border: 1px solid transparent;
                border-color: var(--expanded-line);
                border-radius: 1.25rem;
                background: var(--expanded-surface);
                background: color-mix(in srgb, var(--expanded-surface) 88%, transparent);
                backdrop-filter: blur(10px);
                box-shadow: 0 1.25rem 3.5rem #0005;
            }
            .expanded-playback-dialog[open] { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; }
            .expanded-playback-content { min-block-size: 0; overflow: auto; scrollbar-width: thin; }
            .expanded-playback-dialog::backdrop { background: var(--modal-backdrop-color, #0006); }
            .expanded-playback-dialog h2 { font-size: 1.2rem; margin: 0 0 1rem; }
            .expanded-playback-fields { display: grid; gap: .5rem; }
            .expanded-playback-field {
                display: grid;
                grid-template-columns: minmax(0, 1fr) minmax(0, 1.55fr);
                gap: .55rem .9rem;
                align-items: center;
                padding: .45rem .6rem;
                border-radius: .75rem;
                background: var(--surface-background-color, #ffffff10);
                font-size: .9rem;
            }
            .expanded-playback-field :is(button, select) {
                box-sizing: border-box;
                inline-size: 100%;
                min-inline-size: 0;
                block-size: 2.55rem;
            }
            .expanded-playback-field button[aria-pressed="true"] {
                border-color: var(--expanded-accent);
                background: color-mix(in srgb, var(--expanded-accent) 24%, var(--expanded-field));
            }
            .expanded-preset-controls { display: grid; gap: .5rem; min-inline-size: 0; overflow-wrap: anywhere; }
            .expanded-preset-actions { display: flex; flex-wrap: wrap; gap: .4rem; }
            .expanded-preset-actions button { inline-size: auto; block-size: auto; min-block-size: 2rem; white-space: normal; }
            .expanded-playback-select { position: relative; min-inline-size: 0; }
            .expanded-playback-select select { appearance: none; padding-inline-end: 2rem; }
            .expanded-playback-select::after {
                content: '';
                position: absolute;
                inset-inline-end: .85rem;
                inset-block-start: 50%;
                width: .42rem;
                height: .42rem;
                border: solid currentColor;
                border-width: 0 1.5px 1.5px 0;
                transform: translateY(-70%) rotate(45deg);
                pointer-events: none;
            }
            .expanded-playback-slider {
                display: grid;
                grid-template-columns: minmax(0, 1fr) 4ch;
                align-items: center;
                gap: .65rem;
                min-block-size: 2.55rem;
                font-variant-numeric: tabular-nums;
                text-align: end;
            }
            .expanded-playback-slider input {
                appearance: none;
                inline-size: 100%;
                min-inline-size: 0;
                block-size: 1.5rem;
                margin: 0;
                padding: 0;
                border: 0;
                background: transparent;
                cursor: pointer;
                --expanded-sharpening-direction: to right;
            }
            .expanded-playback-slider input:dir(rtl) { --expanded-sharpening-direction: to left; }
            .expanded-playback-slider input::-webkit-slider-runnable-track {
                block-size: .25rem;
                border-radius: 1rem;
                background: linear-gradient(var(--expanded-sharpening-direction),
                    var(--expanded-accent) 0 var(--expanded-sharpening-fill),
                    var(--expanded-line) var(--expanded-sharpening-fill) 100%);
            }
            .expanded-playback-slider input::-webkit-slider-thumb {
                appearance: none;
                inline-size: .9rem;
                block-size: .9rem;
                margin-block-start: -.325rem;
                border-radius: 50%;
                background: var(--expanded-accent);
            }
            .expanded-playback-slider input:disabled { opacity: .55; cursor: default; }
            .expanded-playback-messages {
                block-size: 2.7rem;
                overflow: auto;
                margin: .5rem 0 .35rem;
                padding-inline: .25rem;
            }
            .expanded-playback-messages p {
                color: var(--expanded-muted);
                margin: .2rem 0;
                font-size: .82rem;
                line-height: 1.35;
            }
            .expanded-playback-messages textarea {
                box-sizing: border-box;
                inline-size: 100%;
                margin-block: .25rem;
                padding: .4rem;
                color: inherit;
                background: var(--expanded-surface);
                border: 1px solid var(--expanded-accent);
                border-radius: .5rem;
                resize: none;
            }
            .expanded-playback-footer {
                display: flex;
                flex-wrap: wrap;
                gap: .55rem;
                margin-block-start: .35rem;
                justify-content: space-between;
            }
            .expanded-playback-footer button { min-block-size: 2.55rem; }
            .expanded-playback-footer .expanded-playback-done {
                background: var(--expanded-accent);
                color: var(--expanded-accent-text);
                padding-inline: 1.2rem;
            }
            .expanded-playback-footer .expanded-playback-done:hover {
                background: color-mix(in srgb, var(--expanded-accent) 90%, var(--expanded-surface));
            }
            @media (max-width: 440px) {
                .expanded-playback-field { grid-template-columns: minmax(0, 1fr); }
            }
        `;
        document.head.append(style);
        window.addEventListener('hashchange', routeChanged);
        // Stremio's own links update browser history without dispatching hashchange.
        navigation?.addEventListener('currententrychange', routeChanged);
        routeChanged();
    }
    window.addEventListener('keydown', event => {
        const dialogOpen = playbackDialog?.open && playbackDialog.isConnected;
        if (event.key === 'Escape' && dialogOpen) {
            // The hosted shell also uses Escape to navigate back from playback.
            event.preventDefault();
            event.stopImmediatePropagation();
            playbackDialog.close();
            return;
        }
        const isX = event.code === 'KeyX' ||
            ((!event.code || event.code === 'Unidentified') && event.key.toLowerCase() === 'x');
        if (!isX || !event.altKey || event.ctrlKey || event.shiftKey || event.metaKey ||
            event.isComposing || !activePlayer() ||
            (!dialogOpen && event.target.closest?.('input, textarea, select, [contenteditable], [role="textbox"]'))) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.repeat) return;
        if (dialogOpen) playbackDialog.close();
        else showPlayback();
    }, true);
    // Queue the stored preference before the hosted player can request its first load.
    syncGlobalPreset();
    syncPlaybackRecovery();
    window.addEventListener('storage', event => {
        if (event.key === globalPresetKey || event.key === null) syncGlobalPreset();
        if (event.key === recoveryKey || event.key === null) {
            syncPlaybackRecovery();
            playbackDialog?.showRecoveryPreference();
        }
    });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true});
    else start();
})();
