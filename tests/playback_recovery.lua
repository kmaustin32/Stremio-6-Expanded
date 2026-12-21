local real_mp = require 'mp'
local recovery_script = RECOVERY_SCRIPT

local function new_player()
    local data = {
        ['time-pos'] = 10, duration = 100, pause = false, seeking = false,
        ['paused-for-cache'] = false, ['seekable'] = true, ['current-ao'] = 'wasapi',
        ['current-tracks/video/image'] = false, ['current-tracks/audio/id'] = 1,
        path = 'https://example.invalid/fixture',
        ['demuxer-cache-state'] = {['seekable-ranges'] = {{start = 0, ['end'] = 80}}}
    }
    local commands, events, observers = {}, {}, {}
    local timer, time, notice
    time = 0
    local function property(name, default)
        if data[name] == nil then return default end
        return data[name]
    end
    local mp = {
        get_time = function() return time end,
        get_property_native = property, get_property_number = property, get_property = property,
        set_property_native = function(name, value) data[name] = value end,
        register_event = function(name, fn) events[name] = fn end,
        observe_property = function(name, _, fn) observers[name] = fn end,
        add_periodic_timer = function(period, fn) assert(period == 1); timer = fn end,
        osd_message = function(message) notice = message end,
        command_native_async = function(args, callback)
            commands[#commands + 1] = {args = args, callback = callback}
            return #commands
        end,
        abort_async_command = function(id) commands[id].cancelled = true end
    }
    local env = setmetatable({require = function(name) assert(name == 'mp'); return mp end}, {__index = _G})
    local script = assert(loadfile(recovery_script, 't', env))
    if setfenv then setfenv(script, env) end
    script()
    local function advance(seconds)
        for _ = 1, seconds do time = time + 1; timer() end
    end
    local function play()
        events['start-file']()
        events['playback-restart']()
        advance(1)
        data['time-pos'] = 11
        advance(1)
    end
    return {
        data = data, commands = commands, events = events, observers = observers, play = play, advance = advance,
        notice = function() return notice end,
        status = function() return data['user-data/stremio-playback-recovery'] end
    }
end

local function run()
    local p = new_player()
    p.play()
    p.advance(4)
    assert(#p.commands == 0, 'Wait for a full five seconds')
    p.advance(1)
    assert(#p.commands == 1 and p.commands[1].args[2] == 'seek' and p.commands[1].args[3] == 11)
    p.events.seek()
    p.commands[1].callback()
    p.data['time-pos'] = 12
    p.advance(1)
    assert(p.status().state == 'recovered' and p.status().attempts == 1, 'Same-position seek recovered')
    p.advance(15)
    assert(#p.commands == 1, 'Cooldown prevents repeated recovery')

    p = new_player()
    p.play()
    p.advance(9)
    assert(#p.commands == 2 and p.commands[2].args[3] == 11.25, 'Short forward seek follows same-position seek')
    p.data['time-pos'] = 11.25
    p.advance(4)
    assert(p.status().state == 'failed' and p.status().position == 11.25 and p.notice(), 'A seek alone does not prove playback recovered')
    p.advance(60)
    assert(#p.commands == 2, 'A failure stops recovery without issuing a reload')

    p = new_player()
    p.play()
    p.data['current-ao'] = 'null'
    p.advance(13)
    assert(#p.commands == 3 and p.commands[3].args[2] == 'ao-reload', 'Lost audio output permits an audio reset')
    p.data['time-pos'] = 12
    p.advance(1)
    assert(p.status().state == 'recovered')

    p = new_player()
    p.play()
    p.data['demuxer-cache-duration'] = 125.13
    p.data['demuxer-cache-state'] = {['seekable-ranges'] = {{start = 12, ['end'] = 137}}}
    p.data['audio-codec-name'] = 'aac'
    p.data['audio-params/samplerate'] = 48000
    p.data['audio-device'] = 'private device'
    p.data['video-format'] = 'https://example.invalid/private'
    p.advance(5)
    assert(#p.commands == 1 and p.commands[1].args[3] == 11, 'Large gap retries the same timestamp')
    p.advance(4)
    local incident = p.status().incident
    assert(p.status().state == 'failed' and p.notice() and #p.commands == 1, 'Unsafe forward seek offers reload')
    assert(incident.position == 11 and incident.cache.gap == 1 and incident.cache.seconds == 125.13)
    assert(incident.audio == 'aac' and incident.sampleRate == 48000 and not incident.video)
    assert(incident.outcome == 'failed' and incident.steps[2].detail == 'resync')
    local encoded = require('mp.utils').format_json(incident)
    assert(not encoded:find('example.invalid', 1, true) and not encoded:find('private', 1, true))
    p.events['end-file']()
    p.play()
    assert(p.status().attempts == 0 and p.status().position == nil and p.status().state == 'watching')
    assert(p.status().incident == incident and incident.outcome == 'failed', 'Reload preserves the diagnostic only')

    p = new_player()
    p.play()
    p.data['demuxer-cache-state'] = {['seekable-ranges'] = {{start = 11.1, ['end'] = 80}}}
    p.advance(5)
    assert(#p.commands == 1 and p.commands[1].args[3] == 11.25, 'Small gap skips only to a covered point')
    p.data['time-pos'] = 12
    p.advance(1)
    assert(p.status().incident.outcome == 'recovered')
    p.events['end-file']()
    assert(p.status().incident.outcome == 'recovered')

    p = new_player()
    p.play()
    p.advance(5)
    p.events.seek()
    p.data['paused-for-cache'] = true
    p.data['time-pos'] = nil
    p.advance(7)
    assert(p.status().state == 'recovering' and #p.commands == 1 and not p.commands[1].cancelled)
    p.data['paused-for-cache'] = false
    p.data['time-pos'] = 11
    p.advance(3)
    assert(#p.commands == 2 and p.commands[2].args[3] == 11.25, 'Brief buffering resumes retry without cooldown')
    p.data['time-pos'] = 12
    p.advance(1)
    assert(p.status().state == 'recovered' and p.status().incident.steps[3].detail == 'Buffer wait ended')

    p = new_player()
    p.play()
    p.advance(5)
    p.data['paused-for-cache'] = true
    p.advance(20)
    assert(p.status().state == 'failed' and p.status().position == 11 and #p.commands == 1 and p.notice())
    p.data['paused-for-cache'] = false
    p.data['time-pos'] = 14
    p.advance(1)
    assert(p.status().state == 'watching', 'Drop reload prompt once normal playback resumes')

    p = new_player()
    p.play()
    p.advance(5)
    p.data['paused-for-cache'] = true
    p.advance(2)
    p.events['end-file']()
    p.play()
    assert(p.status().incident.outcome == 'interrupted' and p.status().attempts == 0)
    p.data['paused-for-cache'] = false
    p.data['time-pos'] = 15
    p.advance(1)
    p.data['time-pos'] = 16
    p.advance(6)
    p.commands[2].callback(false)
    assert(p.status().incident.position == 16 and p.status().incident.steps[2].detail == 'Command rejected by player')
    p.observers.pause('pause', true)
    assert(p.status().incident.outcome == 'cancelled')

    for _, reason in ipairs({'seeking', 'paused-for-cache'}) do
        p = new_player()
        p.play()
        p.data[reason] = true
        p.advance(8)
        assert(#p.commands == 0 and not p.notice() and p.status().incident.outcome == 'skipped')
        p.events['end-file']()
        assert(p.status().incident.steps[1].detail:find('Player'))
    end

    for _, sample in ipairs({
        {'pause', true}, {'paused-for-cache', true}, {'seeking', true}, {'seekable', false},
        {'idle-active', true}, {'duration', 14}, {'current-tracks/video/image', true}, {'eof-reached', true},
        {'user-data/stremio-bar-detection', {state = 'detecting'}},
        {'demuxer-cache-state', {['seekable-ranges'] = {{start = 12, ['end'] = 80}}}},
        {'demuxer-cache-state', {underrun = true, ['seekable-ranges'] = {{start = 0, ['end'] = 80}}}}
    }) do
        p = new_player()
        p.play()
        p.data[sample[1]] = sample[2]
        p.advance(30)
        assert(#p.commands == 0, 'False recovery for ' .. sample[1])
    end
    p = new_player()
    p.events['playback-restart']()
    p.advance(40)
    assert(#p.commands == 0, 'Wait for initial advancement before treating playback as stalled')

    for _, cancel in ipairs({
        function(player) player.observers.pause('pause', true); player.data.pause = true end,
        function(player) player.data['time-pos'] = 40; player.events.seek() end,
        function(player) player.events['start-file']() end,
        function(player) player.events['end-file']() end,
        function(player) player.observers['user-data/stremio-playback-recovery-enabled']('', false) end
    }) do
        p = new_player()
        p.play()
        p.advance(5)
        cancel(p)
        p.commands[1].callback()
        p.advance(20)
        assert(p.commands[1].cancelled and #p.commands == 1, 'Cancel pending work on user action or file transition')
    end

    p = new_player()
    p.play()
    p.data.path = 'C:/synthetic/video.mp4'
    p.data['demuxer-cache-state'] = {}
    p.advance(5)
    assert(#p.commands == 1, 'Seekable local files can recover without a network cache')
end

local success, message = xpcall(run, debug.traceback)
real_mp.set_property_native('user-data/stremio-recovery-test', success and 'pass' or message)
