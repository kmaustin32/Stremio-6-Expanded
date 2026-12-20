local mp = require 'mp'

local stall_seconds = 5
local retry_seconds = 4
local cooldown_seconds = 30
local seek_step = 0.25
local minimum_ahead = 5
local property = 'user-data/stremio-playback-recovery'
local enabled_property = property .. '-enabled'

local enabled = mp.get_property_native(enabled_property, true) ~= false
local ready, has_played
local last_position, last_move, last_audio_output
local attempt, failed, cooldown_until, attempts, last_action

local function publish(state, position)
    mp.set_property_native(property, {
        state = state,
        attempts = attempts,
        action = last_action,
        position = position
    })
end

local function clear_attempt()
    if attempt and attempt.command then mp.abort_async_command(attempt.command) end
    attempt = nil
    last_position, last_move = nil, nil
end

local function reset_file()
    clear_attempt()
    ready, has_played, failed = false, false, false
    last_audio_output, last_action = nil, nil
    attempts, cooldown_until = 0, 0
    publish(enabled and 'watching' or 'off')
end

local function blocked()
    return mp.get_property_native('pause') ~= false or
        mp.get_property_native('paused-for-cache') ~= false or
        mp.get_property_native('eof-reached', false) or
        mp.get_property_native('idle-active', false) or
        mp.get_property_native('current-tracks/video/image') ~= false or
        (mp.get_property_native('user-data/stremio-bar-detection', {}).state == 'detecting')
end

local function can_seek(position)
    local duration = mp.get_property_number('duration', 0)
    if duration - position < minimum_ahead or not mp.get_property_native('seekable', false) then
        return false
    end
    local cache = mp.get_property_native('demuxer-cache-state', {})
    if cache.underrun then return false end
    local path = mp.get_property('path', '')
    -- Use the actual cached ranges for streams. The progress bar only shows a cache estimate.
    if path:match('^%a:[/\\]') or path:match('^file://') then return true end
    for _, range in ipairs(cache['seekable-ranges'] or {}) do
        if range.start <= position and range['end'] >= position + minimum_ahead then return true end
    end
    return false
end

local function audio_output_lost()
    local output = mp.get_property('current-ao', '')
    return last_audio_output ~= nil and (output == '' or output == 'null') and
        mp.get_property_number('current-tracks/audio/id') ~= nil
end

local function recover(action, command, now, expected_position)
    last_action = action
    attempts = attempts + 1
    publish('recovering')
    local step = {position = attempt.position, expected_seek = expected_position, deadline = now + retry_seconds}
    attempt = step
    step.command = mp.command_native_async(command, function()
        if attempt == step then step.command = nil end
    end)
end

local function tick()
    if not enabled or not ready then return end
    local now = mp.get_time()
    local position = mp.get_property_number('time-pos')
    local seeking = mp.get_property_native('seeking') ~= false
    if not position or blocked() or (seeking and not attempt) then
        if attempt then
            cooldown_until = now + cooldown_seconds
            publish('watching')
        end
        clear_attempt()
        return
    end

    local output = mp.get_property('current-ao', '')
    if output ~= '' and output ~= 'null' then last_audio_output = output end
    if attempt then
        if not seeking and position >= attempt.position + seek_step + 0.15 then
            clear_attempt()
            cooldown_until = now + cooldown_seconds
            publish('recovered')
        elseif now >= attempt.deadline then
            if attempt.command then mp.abort_async_command(attempt.command) end
            if not seeking and last_action == 'resync' and can_seek(attempt.position + seek_step) then
                local target = attempt.position + seek_step
                recover('short-seek', {'no-osd', 'seek', target, 'absolute+exact'}, now, target)
            elseif not seeking and last_action ~= 'audio-reset' and audio_output_lost() then
                recover('audio-reset', {'no-osd', 'ao-reload'}, now)
            else
                failed = true
                clear_attempt()
                publish('failed', position)
                mp.osd_message('Playback is still stalled. Open Playback Tools to reload the video.', 5)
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
    if not failed and has_played and now >= cooldown_until and now - last_move >= stall_seconds and can_seek(position) then
        attempt = {position = position}
        recover('resync', {'no-osd', 'seek', position, 'absolute+exact'}, now, position)
    end
end

mp.observe_property(enabled_property, 'native', function(_, value)
    local new_enabled = value ~= false
    if new_enabled == enabled then return end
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
        failed = false
        cooldown_until = mp.get_time() + cooldown_seconds
        publish('watching')
    end
    clear_attempt()
end)
mp.observe_property('pause', 'bool', function(_, paused)
    if paused and attempt then
        clear_attempt()
        cooldown_until = mp.get_time() + cooldown_seconds
        publish('watching')
    end
end)
reset_file()
mp.add_periodic_timer(1, tick)
