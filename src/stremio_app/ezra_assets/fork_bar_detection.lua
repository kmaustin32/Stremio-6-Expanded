-- Manual encoded-black-bar detection. No startup or continuous autocropping.
-- Detection uses cropdetect metadata and checks two video frames for picture
-- detail in the proposed bars. The lasting crop is applied by the VO,
-- which supports hardware decoding and the existing ambient border blur.
local mp = require 'mp'
local label = 'stremio-fork-black-bars'
local max_detection_seconds = 16
local timer, started, baseline_crop, locked_crop, locked_geometry
local last_time, stable_since, previous, samples
local edge_candidate, download_format, refresh_position
local feather_width = '2'
local owns_feather = false

local function status(state, message)
    mp.set_property_native('user-data/stremio-bar-detection', {
        state = state, crop = locked_crop or '', message = message or ''
    })
    if message then mp.osd_message(message, 3) end
end

local function stop_sampling()
    if timer then timer:kill(); timer = nil end
    refresh_position = nil
    for _, filter in ipairs(mp.get_property_native('vf', {})) do
        if filter.label == label then
            mp.commandv('no-osd', 'vf', 'remove', '@' .. label)
            break
        end
    end
end

local function cancel_sampling()
    if not timer then return end
    stop_sampling()
    status('cancelled', 'Black-bar detection cancelled: picture unchanged.')
end

local function on_seek()
    if not timer then return end
    local expected = refresh_position
    refresh_position = nil
    local position = mp.get_property_number('time-pos')
    if expected and position and math.abs(position - expected) < 0.002 then return end
    cancel_sampling()
end

local function install_detector_filter(limit)
    -- GPU processing can produce hardware frames even with a copy-back decoder.
    -- Download only while sampling, after the existing filters, and keep the
    -- selected decoder and processing pipeline intact.
    local download = download_format ~= '' and ('hwdownload,format=' .. download_format .. ',') or ''
    local filter = '@' .. label .. ':lavfi=[' .. download .. 'cropdetect=limit=' .. limit .. '/255:round=2:reset=0]'
    -- mpv can refresh a held frame by seeking to its current timestamp when
    -- the filter chain changes. A jump to a different position still cancels.
    refresh_position = mp.get_property_number('time-pos')
    return mp.commandv('no-osd', 'vf', 'add', filter)
end

local function update_edge_feather()
    -- Keep any renderer options from mpv.conf, including a user-set feather.
    local property = 'options/libplacebo-opts'
    local options = mp.get_property_native(property)
    if type(options) ~= 'table' then return end

    local active = locked_crop and mp.get_property('video-crop') == locked_crop and
        mp.get_property('border-background') == 'blur'
    if owns_feather and options.edge_feather ~= feather_width then owns_feather = false end
    if active and options.edge_feather == nil then
        options.edge_feather = feather_width
        owns_feather = mp.set_property_native(property, options) == true
    elseif not active and owns_feather then
        options.edge_feather = nil
        if mp.set_property_native(property, options) then owns_feather = false end
    end
end

local function reset_crop()
    stop_sampling()
    if locked_crop and mp.get_property('video-crop') == locked_crop then
        mp.set_property('file-local-options/video-crop', baseline_crop or '')
    end
    locked_crop, locked_geometry = nil, nil
    update_edge_feather()
end

local function resize_locked_crop()
    local r = locked_geometry
    if not r then return end
    local width = mp.get_property_number('video-out-params/w', 0)
    local height = mp.get_property_number('video-out-params/h', 0)
    if width <= 0 or height <= 0 or (width == r.applied_w and height == r.applied_h) then return end
    local current = mp.get_property('video-crop', '')
    -- mpv clears an oversized crop when GPU processing is switched off. A
    -- different nonempty crop belongs to the user and must not be replaced.
    if current ~= '' and current ~= locked_crop then
        locked_crop, locked_geometry = nil, nil
        update_edge_feather()
        status('idle')
        return
    end
    -- Always map from the original confirmed rectangle to avoid rounding drift
    -- when processing is toggled repeatedly. Round inward at confirmed edges.
    local x = math.ceil(r.x * width / r.frame_w - 0.000001)
    local y = math.ceil(r.y * height / r.frame_h - 0.000001)
    local right = math.floor((r.x + r.w) * width / r.frame_w + 0.000001)
    local bottom = math.floor((r.y + r.h) * height / r.frame_h + 0.000001)
    if right <= x or bottom <= y then
        reset_crop()
        status('idle', 'Video size changed. Ctrl+Shift+C detects black bars again.')
        return
    end
    local crop = string.format('%dx%d+%d+%d', right - x, bottom - y, x, y)
    if not mp.set_property('file-local-options/video-crop', crop) then
        reset_crop()
        status('error', 'Could not update black-bar crop: detect black bars again.')
        return
    end
    r.applied_w, r.applied_h = width, height
    locked_crop = crop
    update_edge_feather()
    status('locked')
end

local function rectangle(meta)
    if not meta then return nil end
    local r = {}
    for _, key in ipairs({'w', 'h', 'x', 'y'}) do
        r[key] = tonumber(meta['lavfi.cropdetect.' .. key])
        if not r[key] or r[key] ~= math.floor(r[key]) then return nil end
    end
    return r
end

local function refined_axis(start, size, candidate_start, candidate_size, minimum)
    local before = candidate_start - start
    local after = start + size - candidate_start - candidate_size
    -- Remove only a measured near-black residue, never an unconditional inset.
    -- Larger disagreements could be actual dark picture content: keep the baseline.
    if before >= 0 and before <= 2 and after >= 0 and after <= 2 and candidate_size >= minimum then
        return candidate_start, candidate_size
    end
    return start, size
end

local function balanced_borders(before, after, full)
    return before >= 4 and after >= 4 and math.abs(before - after) <= math.max(4, full * 0.02)
end

local function picture_fraction(start, size, full)
    if size >= full * 0.5 and balanced_borders(start, full - start - size, full) then
        return size / full
    end
end

local function is_black_grain(rows, last_row, histogram, count)
    if count < 256 then return false end
    local sum, squared = 0, 0
    for level, frequency in pairs(histogram) do
        if level > 10 then return false end
        sum = sum + level * frequency
        squared = squared + level * level * frequency
    end
    local variance = squared / count - (sum / count)^2
    local across_sum, across_pairs, depth_sum, depth_pairs = 0, 0, 0, 0
    for line = 1, last_row do
        local row = rows[line]
        local next_row = line < last_row and rows[line + 1]
        for column, level in ipairs(row) do
            if level <= 10 then
                local across = row[column + 1]
                local deeper = next_row and next_row[column]
                if across and across <= 10 then
                    across_sum = across_sum + (across - level)^2
                    across_pairs = across_pairs + 1
                end
                if deeper and deeper <= 10 then
                    depth_sum = depth_sum + (deeper - level)^2
                    depth_pairs = depth_pairs + 1
                end
            end
        end
    end
    -- Uncorrelated grain has a mean squared difference close to twice its
    -- variance. Dark picture structure can be smoother or more regularly
    -- alternating than noise, so check both sides of that expected value.
    local expected, tolerance = 2 * variance, 0.4 * variance
    return across_pairs > 0 and depth_pairs > 0 and
        math.abs(across_sum / across_pairs - expected) <= tolerance and
        math.abs(depth_sum / depth_pairs - expected) <= tolerance
end

local function picture_edge(frame, across_x, reverse, source_size, fraction, candidate, scaled_transition)
    local depth = across_x and frame.h or frame.w
    local span = across_x and frame.w or frame.h
    local columns = math.min(64, span)
    -- Bars on the perpendicular axis can leave less than 55% of the line
    -- inside the picture. Allow for those bars only when cropdetect found a
    -- balanced pair, and still check the whole line for near-black detail.
    local bright_pixels = fraction and math.min(columns * 0.55, columns * fraction - 1) or columns * 0.55
    local candidate_row = candidate and math.floor(candidate * depth / source_size + 0.5)
    local bright_rows = 0
    local rows = {}
    local edge
    for d = 0, math.min(depth - 1, math.floor(depth * 0.27) + 2) do
        local line = reverse and depth - 1 - d or d
        local values, bright = {}, 0
        for i = 1, columns do
            local cross = math.floor((i - 0.5) * span / columns)
            local x, y = cross, line
            if not across_x then x, y = line, cross end
            local offset = y * frame.stride + x * 4 + 1
            local b, g, r = frame.data:byte(offset, offset + 2)
            local value = math.max(b, g, r)
            if value >= 24 then bright = bright + 1 end
            values[i] = value
        end
        local required_brightness = bright_pixels
        -- Near a balanced cropdetect edge, a dark scene may only reveal part
        -- of the boundary. Require three supported lines near that edge and
        -- still validate the darkness and texture of the whole proposed bar.
        if candidate_row and d >= candidate_row and d <= candidate_row + math.max(2, scaled_transition) + 2 then
            required_brightness = math.min(bright_pixels, columns * 0.125)
        end
        if bright >= required_brightness then
            bright_rows = bright_rows + 1
            if bright_rows == 3 then
                edge = d - 2
                break
            end
        else
            bright_rows = 0
        end
        rows[d + 1] = values
    end
    if not edge then return nil end
    local source_edge = math.floor(edge * source_size / depth + 0.5)
    if source_edge < 4 then return nil end

    if candidate and source_edge > candidate and source_edge - candidate <= scaled_transition then
        -- Scaling can spread the picture into the transition and delay the
        -- first mostly bright line. Check the bar up to the measured edge.
        edge = math.min(edge, candidate_row)
        source_edge = candidate
    end

    -- Skip the last two lines of the bar. The transition can contain faint
    -- residue, which the independent cropdetect pass refines.
    local last_row = edge - 2
    local histogram, dark_count = {}, 0
    local logo_left, logo_right, logo_top, logo_bottom = columns, 0, depth, -1
    for line = 1, last_row do
        for i, value in ipairs(rows[line]) do
            if value < 24 then
                histogram[value] = (histogram[value] or 0) + 1
                dark_count = dark_count + 1
            else
                logo_left, logo_right = math.min(logo_left, i), math.max(logo_right, i)
                logo_top = math.min(logo_top, line - 1)
                logo_bottom = line - 1
            end
        end
    end
    if dark_count == 0 then return nil end
    local flat_count, black_level = 0, 0
    for value = 0, 23 do
        local count = (histogram[value - 1] or 0) + (histogram[value] or 0) + (histogram[value + 1] or 0)
        if count > flat_count then flat_count, black_level = count, value end
    end
    if black_level > 18 or (flat_count < dark_count * 0.92 and
        not is_black_grain(rows, last_row, histogram, dark_count)) then return nil end
    local logo_side
    if logo_bottom >= 0 then
        if logo_right - logo_left + 1 > columns * 0.20 or
            logo_bottom - logo_top + 1 > edge * 0.65 or logo_bottom >= edge - 4 then return nil end
        if logo_right <= columns * 0.33 then logo_side = 'first'
        elseif logo_left >= columns * 0.67 then logo_side = 'last'
        else return nil end
    end
    return {depth = source_edge, logo_side = logo_side}
end

local function scaled_transition_pixels(output, input)
    if input <= 0 or output <= input then return 0 end
    -- Allow at most two decoded pixels of interpolation, capped at eight
    -- filtered pixels so large scale factors cannot mask a wide transition.
    return math.min(8, math.ceil(2 * output / input))
end

local function check_picture(r)
    -- Read the filtered frame at its own resolution, before the renderer's
    -- tone mapping or shaders can flatten texture near black.
    -- This excludes VO crop, letterbox fill, subtitles and the player UI.
    local option = 'options/screenshot-sw'
    local previous_option = mp.get_property_native(option)
    if previous_option == nil or (not previous_option and not mp.set_property_native(option, true)) then return {} end
    local frame = mp.command_native({'screenshot-raw', 'video', 'bgr0'})
    if not previous_option then mp.set_property_native(option, previous_option) end
    -- mpv still adjusts unscaled screenshot dimensions for anamorphic video.
    if not frame or type(frame.data) ~= 'string' or frame.w ~= mp.get_property_number('video-out-params/dw') or
        frame.h ~= mp.get_property_number('video-out-params/dh') or
        frame.stride < frame.w * 4 or #frame.data < frame.stride * frame.h then
        return {}
    end
    local right = r.frame_w - r.x - r.w
    local bottom = r.frame_h - r.y - r.h
    local width_fraction = picture_fraction(r.x, r.w, r.frame_w)
    local height_fraction = picture_fraction(r.y, r.h, r.frame_h)
    local x_transition = scaled_transition_pixels(r.frame_w, mp.get_property_number('video-params/w', 0))
    local y_transition = scaled_transition_pixels(r.frame_h, mp.get_property_number('video-params/h', 0))
    return {
        left = picture_edge(frame, false, false, r.frame_w, height_fraction, width_fraction and r.x, x_transition),
        right = picture_edge(frame, false, true, r.frame_w, height_fraction, width_fraction and right, x_transition),
        top = picture_edge(frame, true, false, r.frame_h, width_fraction, height_fraction and r.y, y_transition),
        bottom = picture_edge(frame, true, true, r.frame_h, width_fraction, height_fraction and bottom, y_transition),
    }
end

local function confirmed_axis(start, size, refined_start, refined_size, full, leading, trailing, first, second)
    local a, b, c, d = first[leading], first[trailing], second[leading], second[trailing]
    if not a or not b or not c or not d or math.abs(a.depth - c.depth) > 2 or
        math.abs(b.depth - d.depth) > 2 then
        return 0, full
    end
    local before, after = math.min(a.depth, c.depth), math.min(b.depth, d.depth)
    if not balanced_borders(before, after, full) or full - before - after < full * 0.5 then
        return 0, full
    end

    local ending = full - start - size
    if balanced_borders(start, ending, full) and
        math.abs(start - before) <= 2 and math.abs(ending - after) <= 2 then
        local refined_end = full - refined_start - refined_size
        if math.abs(refined_start - before) <= 2 and math.abs(refined_end - after) <= 2 then
            return refined_axis(start, size, refined_start, refined_size, full * 0.5)
        end
        return start, size
    end
    -- A small off-center logo can stop cropdetect well before the real edge.
    -- Only recover that crop if both frames saw the same kind of obstruction.
    if (a.logo_side and a.logo_side == c.logo_side) or (b.logo_side and b.logo_side == d.logo_side) then
        return before, full - before - after
    end
    return 0, full
end

local function inset_confirmed_edges(start, size, full, decoded_size)
    if size == full then return start, size end
    -- Use up to three decoded pixels per edge, in the coordinates of the
    -- filtered frame. The half-frame protection still applies after the inset.
    local source_size = decoded_size > 0 and decoded_size or full
    local padding = math.ceil(3 * full / source_size)
    local inset = math.min(padding, math.floor((size - full * 0.5) / 2))
    return start + inset, size - 2 * inset
end

local function finish(r)
    -- The detector runs at the end of the filter chain, in the same pixel
    -- coordinates that the VO uses for video-crop. Keep those dimensions before
    -- removing the temporary filter, which can reconfigure the video output.
    local width = r and r.frame_w or 0
    local height = r and r.frame_h or 0
    stop_sampling()
    if not r or width <= 0 or height <= 0 or r.x < 0 or r.y < 0 or
        r.w < width * 0.5 or r.h < height * 0.5 or
        r.x + r.w > width or r.y + r.h > height then
        status('uncertain', 'Black bars uncertain: picture unchanged. Try a brighter scene.')
        return
    end
    local first, second = r.refined.picture, r.picture
    r.x, r.w = confirmed_axis(r.x, r.w, r.refined.x, r.refined.w, width, 'left', 'right', first, second)
    r.y, r.h = confirmed_axis(r.y, r.h, r.refined.y, r.refined.h, height, 'top', 'bottom', first, second)
    local horizontal, vertical = r.w < width, r.h < height
    if not horizontal and not vertical then
        status('no-bars', 'No clear black bars: picture unchanged.')
        return
    end
    -- Leave clearance for faint encoded seams and for shaders that sample
    -- outside the visible crop. Only the confirmed bar edges move inward.
    r.x, r.w = inset_confirmed_edges(r.x, r.w, width, mp.get_property_number('video-params/w', width))
    r.y, r.h = inset_confirmed_edges(r.y, r.h, height, mp.get_property_number('video-params/h', height))
    local crop = string.format('%dx%d+%d+%d', r.w, r.h, r.x, r.y)
    local ok = mp.set_property('file-local-options/video-crop', crop)
    if not ok then
        status('error', 'Could not apply black-bar crop: picture unchanged.')
        return
    end
    locked_crop = crop
    locked_geometry = {x = r.x, y = r.y, w = r.w, h = r.h,
        frame_w = width, frame_h = height, applied_w = width, applied_h = height}
    update_edge_feather()
    status('locked', 'Black bars removed for this video. Ctrl+Shift+C restores the full frame.')
end

local function sample()
    local now = mp.get_time()
    local position = mp.get_property_number('time-pos')
    if mp.get_property_native('pause') or
        (position and last_time and (position < last_time - 0.1 or position - last_time > 2)) then
        cancel_sampling()
        return
    end
    -- Only advancing playback counts toward either measurement. Allow a
    -- buffering gap or slow frame rate, with a finite deadline for the request.
    if now - started >= max_detection_seconds then
        stop_sampling()
        status('uncertain', 'Black bars uncertain: picture unchanged. Try a brighter scene.')
        return
    end
    if not position or mp.get_property_native('paused-for-cache') or mp.get_property_native('seeking') then return end
    if refresh_position and position > refresh_position + 0.002 then refresh_position = nil end
    if not last_time or position > last_time + 0.01 then
        local r = rectangle(mp.get_property_native('vf-metadata/' .. label))
        if r then
            r.frame_w = mp.get_property_number('video-out-params/w', 0)
            r.frame_h = mp.get_property_number('video-out-params/h', 0)
        end
        local key = r and string.format('%d:%d:%d:%d:%d:%d', r.w, r.h, r.x, r.y, r.frame_w, r.frame_h)
        if key and key == previous then
            samples = samples + 1
        else
            previous = key
            stable_since = now
            samples = key and 1 or 0
        end
        last_time = position
        if samples >= 6 and now - stable_since >= 0.5 then
            if edge_candidate and edge_candidate.frame_w == r.frame_w and edge_candidate.frame_h == r.frame_h then
                r.picture = check_picture(r)
                r.refined = edge_candidate
                finish(r)
            else
                local limit = 32
                if edge_candidate then
                    edge_candidate = nil
                else
                    r.picture = check_picture(r)
                    edge_candidate = r
                    limit = 20
                end
                -- Measure the conservative baseline independently. Replacing our
                -- labelled filter retains unrelated filters and resets metadata.
                if not install_detector_filter(limit) then
                    stop_sampling()
                    status('error', 'Black-bar detection unavailable: picture unchanged.')
                    return
                end
                previous, samples, stable_since = nil, 0, now
            end
            return
        end
    end
end

local function detect()
    if timer then
        status('detecting', 'Detecting black bars...')
        return
    end
    if locked_crop and mp.get_property('video-crop', '') ~= locked_crop then
        locked_crop, locked_geometry = nil, nil
    end
    if locked_crop then
        reset_crop()
        status('idle', 'Full frame restored. Ctrl+Shift+C detects black bars again.')
        return
    end
    if mp.get_property_native('current-tracks/video/image') ~= false or
        mp.get_property_number('width', 0) <= 0 then
        status('idle', 'Play a video before detecting black bars.')
        return
    end
    if mp.get_property_native('pause') then
        status('idle', 'Resume playback, then press Ctrl+Shift+C on a bright scene.')
        return
    end
    baseline_crop = mp.get_property('video-crop', '')
    download_format = mp.get_property('video-out-params/hw-pixelformat', '')
    -- Accumulate the largest bright picture across frames, rather than crop to
    -- a single dark frame. Remove this labelled filter when sampling finishes.
    local ok = install_detector_filter(32)
    if not ok then
        stop_sampling()
        status('error', 'Black-bar detection unavailable: picture unchanged.')
        return
    end
    started = mp.get_time()
    last_time, previous, samples = nil, nil, 0
    edge_candidate = nil
    stable_since = started
    status('detecting', 'Detecting black bars...')
    timer = mp.add_periodic_timer(0.1, sample)
end

mp.register_script_message('detect', detect)
mp.add_key_binding('Ctrl+Shift+c', 'detect-black-bars', detect)
mp.register_event('seek', on_seek)
mp.register_event('video-reconfig', resize_locked_crop)
mp.register_event('start-file', function() reset_crop(); baseline_crop = nil; status('idle') end)
mp.register_event('end-file', function() reset_crop(); baseline_crop = nil; status('idle') end)
mp.observe_property('border-background', 'string', update_edge_feather)
mp.observe_property('video-crop', 'string', update_edge_feather)
mp.register_event('shutdown', stop_sampling)
status('idle')
