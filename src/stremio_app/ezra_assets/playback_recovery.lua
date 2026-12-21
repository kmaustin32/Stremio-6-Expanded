local mp = require 'mp'

local stall_seconds = 5
local retry_seconds = 4
local buffer_grace = 12
local cooldown_seconds = 30
local seek_step = 0.25
local minimum_ahead = 5
local property = 'user-data/stremio-playback-recovery'
local enabled_property = property .. '-enabled'

local enabled = mp.get_property_native(enabled_property, true) ~= false
local ready, has_played
local last_position, last_move, last_audio_output
local attempt, failed, cooldown_until, attempts, last_action

-- Keep one bounded incident in this native player, independent of the WebView
-- and current file. Only fixed reasons and selected mpv metrics enter the report.
local incident, incident_start
local wait_started, wait_position, wait_reported

local function publish(state, position)
    mp.set_property_native(property, {
        state = state,
        attempts = attempts,
        action = last_action,
        position = position,
        incident = incident
    })
end

local function clear_attempt()
    wait_started, wait_position, wait_reported = nil, nil, nil
    if attempt and attempt.command then mp.abort_async_command(attempt.command) end
    attempt = nil
    last_position, last_move = nil, nil
end

local function record(outcome, detail)
    if not incident_start then return end
    local elapsed = math.floor(mp.get_time() - incident_start)
    incident.outcome = outcome
    incident.elapsed = elapsed
    if #incident.steps < 12 then
        table.insert(incident.steps, {seconds = elapsed, detail = detail})
    end
    if outcome ~= 'recovering' then incident_start = nil end
end

local function reset_file()
    record('interrupted', 'Video closed or reloaded during recovery')
    clear_attempt()
    ready, has_played, failed = false, false, false
    last_audio_output, last_action = nil, nil
    attempts, cooldown_until = 0, 0
    publish(enabled and 'watching' or 'off')
end

local function blocked()
    return mp.get_property_native('pause') ~= false or
        mp.get_property_native('eof-reached', false) or
        mp.get_property_native('idle-active', false) or
        mp.get_property_native('current-tracks/video/image') ~= false or
        (mp.get_property_native('user-data/stremio-bar-detection', {}).state == 'detecting')
end

local function cache_info(position)
    local cache = mp.get_property_native('demuxer-cache-state', {})
    local ahead, gap
    for _, range in ipairs(cache['seekable-ranges'] or {}) do
        if range.start <= position and range['end'] >= position then
            ahead = math.max(ahead or 0, range['end'] - position)
        elseif range.start > position and range['end'] >= range.start + minimum_ahead then
            gap = math.min(gap or math.huge, range.start - position)
        end
    end
    return {
        ahead = ahead, gap = gap, underrun = cache.underrun,
        seconds = mp.get_property_number('demuxer-cache-duration'),
        fill = mp.get_property_number('cache-buffering-state'),
        bytes = cache['fw-bytes'], rate = cache['raw-input-rate']
    }
end

local function local_file()
    local path = mp.get_property('path', '')
    return path:match('^%a:[/\\]') or path:match('^file://')
end

local function can_seek(position, cache)
    return mp.get_property_number('duration', 0) - position >= minimum_ahead and
        mp.get_property_native('seekable', false) and not cache.underrun
end

local function covered(cache)
    return local_file() or (cache.ahead or 0) >= minimum_ahead
end

local function label(name)
    local value = mp.get_property(name, '')
    if #value <= 48 and value:match('^[%w_.-]+$') then return value end
end

local function start_incident(position, cache, since)
    incident_start = since
    incident = {
        utc = os.date('!%Y-%m-%dT%H:%M:%SZ'), position = position, cache = cache,
        duration = mp.get_property_number('duration'), seekable = mp.get_property_native('seekable'),
        video = label('video-format'), decoder = label('hwdec-current'), output = label('current-vo'),
        audio = label('audio-codec-name'), ao = label('current-ao'), audioId = mp.get_property_number('current-tracks/audio/id'),
        sampleRate = mp.get_property_number('audio-params/samplerate'), channels = mp.get_property_number('audio-params/channel-count'),
        audioPts = mp.get_property_number('audio-pts'), avsync = mp.get_property_number('avsync'),
        dropped = mp.get_property_number('frame-drop-count'), decoderDropped = mp.get_property_number('decoder-frame-drop-count'),
        steps = {}
    }
end

-- If mpv is already seeking or waiting for data, keep the reason available
-- after a reload, without interrupting its normal handling of the stream.
local function observe_wait(position, now, reason)
    if not has_played or failed or not position then return end
    if not wait_position or math.abs(position - wait_position) > 0.02 then
        wait_started, wait_position, wait_reported = now, position, false
    elseif not wait_reported and now - wait_started >= stall_seconds then
        start_incident(position, cache_info(position), wait_started)
        record('skipped', reason)
        publish('watching')
        wait_reported = true
    end
end

local function audio_output_lost()
    local output = mp.get_property('current-ao', '')
    return last_audio_output ~= nil and (output == '' or output == 'null') and
        mp.get_property_number('current-tracks/audio/id') ~= nil
end

local function fail(position, reason)
    record('failed', reason)
    failed = true
    clear_attempt()
    last_position = position
    publish('failed', position)
    mp.osd_message('Playback is still stalled. Open Playback Tools to reload the video.', 5)
end

local function recover(action, command, now, expected_position)
    last_action = action
    attempts = attempts + 1
    record('recovering', action)
    publish('recovering')
    local step = {position = attempt.position, expected_seek = expected_position, deadline = now + retry_seconds}
    attempt = step
    step.command = mp.command_native_async(command, function(success)
        if attempt ~= step then return end
        step.command = nil
        if success == false then
            record('recovering', 'Command rejected by player')
            publish('recovering')
        end
    end)
end

local function tick()
    if not enabled or not ready then return end
    local now = mp.get_time()
    local position = mp.get_property_number('time-pos')
    local seeking = mp.get_property_native('seeking') ~= false
    if blocked() then
        if attempt then
            record('cancelled', 'Playback paused or no longer eligible')
            cooldown_until = now + cooldown_seconds
            publish('watching')
        end
        clear_attempt()
        return
    end

    -- A recovery seek can itself enter cache wait. Give it a bounded grace
    -- period without sending any further commands until buffering clears.
    local buffering = mp.get_property_native('paused-for-cache') ~= false
    if not attempt and (buffering or seeking) then
        observe_wait(position, now, buffering and 'Player waiting for buffer' or 'Player already seeking')
        if not failed then last_position, last_move = nil, nil end
        return
    end
    wait_started, wait_position, wait_reported = nil, nil, nil
    if buffering then
        if not attempt.buffer_until then
            attempt.buffer_until = now + buffer_grace
            record('recovering', 'Waiting for buffer after recovery')
            publish('recovering')
        elseif now >= attempt.buffer_until then
            fail(position or attempt.position, 'Buffer wait timed out after recovery')
        end
        return
    end
    if not position then
        if attempt and now >= (attempt.buffer_until or attempt.deadline) then
            fail(attempt.position, 'Playback position unavailable after seek')
        elseif not attempt then
            last_position, last_move = nil, nil
        end
        return
    end
    if attempt and attempt.buffer_until and not attempt.buffer_resumed then
        attempt.deadline = math.max(attempt.deadline, now + 2)
        record('recovering', 'Buffer wait ended')
        publish('recovering')
        attempt.buffer_resumed = true
    end

    local output = mp.get_property('current-ao', '')
    if output ~= '' and output ~= 'null' then last_audio_output = output end
    if attempt then
        if not seeking and position >= attempt.position + seek_step + 0.15 then
            clear_attempt()
            cooldown_until = now + cooldown_seconds
            record('recovered', 'Playback advanced')
            publish('recovered')
        elseif now >= attempt.deadline then
            if attempt.command then
                mp.abort_async_command(attempt.command)
                attempt.command = nil
            end
            local target = attempt.position + seek_step
            local cache = cache_info(target)
            if not seeking and last_action == 'resync' and can_seek(target, cache) and covered(cache) then
                recover('short-seek', {'no-osd', 'seek', target, 'absolute+exact'}, now, target)
            elseif not seeking and last_action ~= 'audio-reset' and audio_output_lost() then
                recover('audio-reset', {'no-osd', 'ao-reload'}, now)
            else
                fail(position, seeking and 'Seek still pending' or 'Playback did not advance')
            end
        end
        return
    end

    if last_position == nil or math.abs(position - last_position) > 0.02 then
        if last_position and position > last_position + 0.02 then
            has_played = true
            if failed then
                failed = false
                cooldown_until = now + cooldown_seconds
                publish('watching')
            end
        end
        last_position, last_move = position, now
        return
    end
    if failed or not has_played or now < cooldown_until or now - last_move < stall_seconds then return end
    local cache = cache_info(position)
    if mp.get_property_number('duration', 0) - position < minimum_ahead then return end
    -- Ordinary network starvation is left to mpv. A gap can still have plenty
    -- of cached data beyond it. Never jump forward more than the normal step.
    local safe = covered(cache)
    if not safe and not cache.gap and (cache.seconds or 0) < minimum_ahead then return end
    if cache.underrun and (cache.seconds or 0) < minimum_ahead then return end
    start_incident(position, cache, last_move)
    if cache.underrun then
        fail(position, 'Player reports an underrun despite buffered data')
        return
    end
    if not can_seek(position, cache) then
        fail(position, 'Stream is not seekable')
        return
    end
    attempt = {position = position}
    if not safe then
        if cache.gap and cache.gap <= seek_step and can_seek(position + seek_step, cache) and
                covered(cache_info(position + seek_step)) then
            record('recovering', 'Small cache gap at playhead')
            recover('short-seek', {'no-osd', 'seek', position + seek_step, 'absolute+exact'}, now, position + seek_step)
            return
        end
        if not cache.gap or (cache.seconds or 0) < minimum_ahead then
            fail(position, 'No safe cached seek target')
            return
        end
        -- Ask a seekable source to refill the missing part at this exact time.
        record('recovering', 'Cache gap at playhead, retrying original position')
    end
    recover('resync', {'no-osd', 'seek', position, 'absolute+exact'}, now, position)
end

mp.observe_property(enabled_property, 'native', function(_, value)
    local new_enabled = value ~= false
    if new_enabled == enabled then return end
    record('cancelled', 'Recovery setting changed')
    enabled = new_enabled
    clear_attempt()
    failed = false
    publish(enabled and 'watching' or 'off')
end)

mp.register_event('start-file', reset_file)
mp.register_event('end-file', reset_file)
mp.register_event('playback-restart', function() ready = true end)
mp.register_event('seek', function()
    if attempt and attempt.expected_seek then
        -- The next seek event after our command belongs to that attempt unless it moved far away.
        local position = mp.get_property_number('time-pos', attempt.position)
        if math.abs(position - attempt.expected_seek) <= 0.5 then
            attempt.expected_seek = nil
            return
        end
    end
    if attempt or failed then
        record('cancelled', 'User seek')
        failed = false
        cooldown_until = mp.get_time() + cooldown_seconds
        publish('watching')
    end
    clear_attempt()
end)
mp.observe_property('pause', 'bool', function(_, paused)
    if paused and attempt then
        record('cancelled', 'User pause')
        clear_attempt()
        cooldown_until = mp.get_time() + cooldown_seconds
        publish('watching')
    end
end)
reset_file()
mp.add_periodic_timer(1, tick)
