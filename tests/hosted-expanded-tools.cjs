// Exercise the public Settings and Player routes without a real account or stream.
const {chromium} = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const {deflateSync} = require('node:zlib');
const assert = require('node:assert/strict');
const {fixture: subtitleFixture, checkSubtitleSizes} = require('./hosted-subtitle-sizes.cjs');
const assets = path.join(__dirname, '../src/stremio_app/ezra_assets');
const script = (() => {
    const executable = process.argv[2];
    if (!executable) return ['fork-lists.js', 'playback_shortcuts.js', 'subtitle_sizes.js', 'expanded_tools.js']
        .map(name => fs.readFileSync(path.join(assets, name), 'utf8')).join('\n');
    const names = ['next_episode.js', 'fork-lists.js', 'library_adapter.js', 'episode_artwork.js',
        'artwork.js', 'playback_shortcuts.js', 'subtitle_sizes.js', 'expanded_tools.js'];
    const expected = Buffer.from(names.map(name => fs.readFileSync(path.join(assets, name), 'utf8')).join('\n'));
    const binary = fs.readFileSync(executable);
    const offset = binary.indexOf(expected);
    assert.ok(offset >= 0, 'The installed executable must contain the complete WebView2 script in its original order');
    console.log('Testing the combined UI script read from the installed executable.');
    return binary.subarray(offset, offset + expected.length).toString('utf8');
})();
const manifest = fs.readFileSync(path.join(__dirname, '../Cargo.toml'), 'utf8');
const version = manifest.match(/^version\s*=\s*"([^"]+)"/m)[1];
const versionLabel = version.replace(/-custom\.(\d+)$/, ' Beta $1');
const [major, minor, patch] = version.split('-')[0].split('.').map(Number);
const betaUpdate = `${major}.${minor}.${patch + 1}-custom.2`;
const origin = 'https://web.stremio.com';

// Unlike Playwright clicks, this check does not scroll the element into view.
function hitTest(element) {
    const {x,y,width,height} = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(x+width/2,y+height/2));
}

async function waitInView(locator, message) {
    const element = await locator.elementHandle();
    try {
        await locator.page().waitForFunction(hitTest, element, {timeout:5000});
    } catch (error) {
        throw new Error(message, {cause:error});
    } finally {
        await element.dispose();
    }
}

async function assertInsetFocus(control, accent) {
    const focus = await control.evaluate(element => {
        const style = getComputedStyle(element);
        return {visible:element.matches(':focus-visible'), style:style.outlineStyle,
            width:parseFloat(style.outlineWidth), offset:parseFloat(style.outlineOffset), color:style.outlineColor};
    });
    assert.ok(focus.visible && focus.style === 'solid' && focus.width > 0, 'Keyboard focus must be visible');
    assert.ok(focus.width + focus.offset <= 0, 'The focus outline must fit inside the control');
    if (accent) assert.equal(focus.color, accent, 'The focus outline follows the selected theme');
}

(async () => {
    const browser = await chromium.launch({headless:true, executablePath:[process.env.STREMIO_TEST_BROWSER,
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(file => file && fs.existsSync(file))});
    try {
        const page = await browser.newPage({viewport:{width:1280,height:720}});
        page.setDefaultTimeout(15000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('https://expanded-fixture.test/**', route => route.fulfill({status:404,body:'synthetic fixture'}));
        const catalogCalls = [];
        await page.route(/^https:\/\/v3-cinemeta\.strem\.io\/meta\/series\/(tt1234567|tt88888888|tt99999999)\.json$/, route => {
            const id = /tt\d+/.exec(route.request().url())[0];
            catalogCalls.push(id);
            const meta = id === 'tt88888888' ? {id, genres:['Animation', 'Action'], country:'Japan'} :
                {id, genres:['Drama'], country:'United States'};
            return route.fulfill({headers:{'Access-Control-Allow-Origin':'*'}, json:{meta}});
        });
        await page.route('https://raw.githubusercontent.com/Fribb/anime-lists/master/indices/imdb_index.json',
            route => route.fulfill({status:503, headers:{'Access-Control-Allow-Origin':'*'}}));
        await page.addInitScript({content:
            'window.fixtureExpandedVersion = ' + JSON.stringify(version) + ';\n' +
            'window.fixtureBetaUpdate = ' + JSON.stringify(betaUpdate) + ';\n' + String.raw`
            window.chrome ||= {};
            const bridge = window.chrome.webview = new EventTarget();
            window.qt = {webChannelTransport: {send: raw => bridge.postMessage(raw)}};
            window.updateCalls = [];
            window.playerCalls = [];
            const send = (name, data) => {
                const event = {data:JSON.stringify({id:1,type:1,object:'transport',args:[name,data]})};
                window.qt.webChannelTransport.onmessage?.(event);
                bridge.dispatchEvent(new MessageEvent('message',event));
            };
            let blur = false, shader = 0, crop = 'idle', sharpening = 0;
            let presetBaseline, currentLoad = 0;
            window.fixtureVideoReady = (ready, loadId = 1) => {
                if (!ready && loadId > currentLoad) {
                    currentLoad = loadId;
                    if (presetBaseline) ({blur,shader,sharpening} = presetBaseline);
                    presetBaseline = null;
                    crop = 'idle';
                }
                send('mpv-event-video-ready',{ready,loadId});
            };
            bridge.postMessage = raw => {
                const request = JSON.parse(raw);
                if (request.id === 0) {
                    queueMicrotask(() => window.qt.webChannelTransport.onmessage?.({data:JSON.stringify(
                        {id:0,type:3,object:'transport',data:{transport:{
                            properties:[[],['','shellVersion','',window.fixtureExpandedVersion]],signals:[],methods:[['onEvent','']]
                        }}}
                    )}));
                }
                const [method, arg] = request.args ?? [];
                if (method === 'expanded-updates') {
                    window.updateCalls.push(arg);
                    const value = arg.action === 'info' ? {version:window.fixtureExpandedVersion,portable:false} :
                        arg.action === 'check' ? {available:arg.channel === 'beta' ? window.fixtureBetaUpdate : null} :
                        arg.action === 'download' ? {downloaded:true} : {opened:true};
                    queueMicrotask(() => send(method,{requestId:arg.requestId,...value}));
                }
                if (method === 'ezra-playback') {
                    if (arg !== 'status') window.playerCalls.push(arg);
                    if (arg === 'blur') blur = !blur;
                    if (arg === 'detect') {
                        if (crop === 'locked') crop = 'idle';
                        else {
                            crop = 'detecting';
                            setTimeout(() => { crop = 'locked'; }, 950);
                        }
                    }
                    if (/^shader-[1-7]$/.test(arg)) shader = Number(arg.at(-1));
                    if (arg === 'upscaling-off') shader = 0;
                    if (/^sharpen-\d+$/.test(arg)) sharpening = Number(arg.slice(8));
                    const preset = /^(media|apply)-preset-(\d+)-(\d+)-(\d+)-([01])$/.exec(arg);
                    if (preset && Number(preset[2]) === currentLoad && (preset[1] === 'apply' || !presetBaseline)) {
                        presetBaseline ??= {blur,shader,sharpening};
                        shader = Number(preset[3]);
                        sharpening = Number(preset[4]);
                        blur = preset[5] === '1';
                    }
                    if (arg === 'status') queueMicrotask(() => send('expanded-playback-status',{
                        ready:true,blur,shader,crop,sharpening,sharpeningAvailable:!window.fixtureDisableSharpening,cropMessage:crop === 'locked' ?
                            'Black bars cropped. Ctrl+Shift+C restores the full frame.' :
                            crop === 'detecting' ? 'Detecting black bars. Keep the video playing.' : '',
                        report:{version:window.fixtureExpandedVersion,resolution:'1920 x 1080',codec:'h264',hardwareDecoder:'d3d11va',
                            output:'gpu-next',fps:24,renderDropped:2,decoderDropped:0,buffering:true,bufferPercent:33,
                            bufferSeconds:2.4,videoFilters:false,upscaling:shader ? 'FSR' : 'Off',borderBlur:blur,sharpening,
                            blackBarCrop:crop === 'locked',streamUrl:'https://example.invalid/private-token'}
                    }));
                }
            };
            Object.defineProperty(navigator,'clipboard',{value:{writeText:async value => {
                if (window.fixtureDenyClipboard) throw new Error('Clipboard denied by fixture');
                window.copiedReport=value;
            }}});
        ` + '\n' + script + '\n' + subtitleFixture});

        // Reproduce clicking Settings from Home. A direct URL fires a different navigation event.
        await page.goto(origin + '/');
        await page.locator('a[href*="/settings"]').first().click();
        await page.waitForURL(url => url.hash === '#/settings');
        const updates = page.getByRole('region',{name:'Expanded updates'});
        const versionHeading = updates.getByText('Stremio 6 Expanded ' + versionLabel);
        await page.getByText('Help and about',{exact:true}).first().waitFor();
        assert.equal(await updates.count(), 0, 'The update card belongs only on Help and about');
        const checkForUpdates = updates.getByRole('button',{name:'Check for updates'});
        await page.getByText('Help and about',{exact:true}).first().click();
        await page.getByText('About Stremio',{exact:true}).waitFor();
        await versionHeading.waitFor();
        await waitInView(checkForUpdates, 'The update button must be visible on Help and about');
        await page.goto(origin + '/#/settings/interface');
        await updates.waitFor({state:'detached'});
        assert.equal(await updates.count(), 0);
        await page.getByText('Help and about',{exact:true}).first().click();
        await versionHeading.waitFor();
        await waitInView(checkForUpdates, 'The card must reappear after returning to Help and about');
        const channel = updates.getByLabel('Update channel');
        await page.keyboard.press('Tab');
        await channel.focus();
        await assertInsetFocus(channel);
        await checkForUpdates.focus();
        await assertInsetFocus(checkForUpdates);
        const defaultChannel = version.includes('-custom.') ? 'beta' : 'stable';
        assert.equal(await channel.inputValue(), defaultChannel, 'The default channel matches the installed release type');
        await channel.selectOption('stable');
        await checkForUpdates.click();
        await updates.getByText('You are up to date on this channel.').waitFor();
        await channel.selectOption('beta');
        await page.reload();
        await versionHeading.waitFor();
        assert.equal(await channel.inputValue(), 'beta');
        await checkForUpdates.click();
        await updates.getByText('Available: ' + betaUpdate.replace('-custom.', ' Beta ')).waitFor();
        await updates.getByRole('button',{name:'Download update'}).click();
        await updates.getByText('Download verified.',{exact:false}).waitFor();
        assert.ok(!(await page.evaluate(() => window.updateCalls)).some(call => call.action === 'open'));
        await updates.getByRole('button',{name:'Close app and open installer'}).click();
        await page.waitForFunction(() => window.updateCalls.some(call => call.action === 'open'));
        await checkSubtitleSizes(page);

        const stream = deflateSync(JSON.stringify({url:'https://expanded-fixture.test/not-a-real-stream.mp4'}))
            .toString('base64');
        await page.goto(origin + '/#/');
        await updates.waitFor({state:'detached'});
        // Emulate an in-app player transition. pushState does not fire hashchange.
        await page.evaluate(stream => {
            const state = {...history.state, idx: (history.state?.idx ?? 0) + 1};
            history.pushState(state, '', '#/player/' + encodeURIComponent(stream));
            dispatchEvent(new PopStateEvent('popstate', {state}));
        }, stream);
        await page.setViewportSize({width:800,height:550});
        await page.mouse.move(530,450);
        const toolsButton = page.getByRole('button',{name:'Playback Tools'});
        await toolsButton.waitFor();
        const seek = page.locator('[class*="control-bar-container-"] [class*="seek-bar-"]').first();
        assert.ok((await toolsButton.boundingBox()).y < (await seek.boundingBox()).y);
        const nativeButtons = page.locator('[class*="control-bar-buttons-container-"]').first();
        await nativeButtons.evaluate(node => { node.style.maxWidth = '20px'; });
        await waitInView(toolsButton, 'The player button must remain usable when the native row clips');
        const applyPalette = (accent, surface, foreground) => page.evaluate(({accent,surface,foreground}) => {
            const player = document.querySelector('[class*="player-container-"]');
            player.style.setProperty('--accent-color', '#7b5bf5');
            player.style.setProperty('--accent-background-color', accent);
            player.style.setProperty('--modal-background-color', surface);
            player.style.setProperty('--foreground-color-primary', foreground);
        }, {accent,surface,foreground});
        const seekTrack = seek.locator('[class^="track-"]:not([class^="track-before-"]):not([class^="track-after-"])').first();
        const seekAccent = () => seekTrack.evaluate(track => getComputedStyle(track).backgroundColor);
        await applyPalette('#d6492d', '#221411', '#f5ede8');
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await seekAccent(), 'rgb(214, 73, 45)', 'The native seek bar uses the selected theme');
        const normalButton = await toolsButton.boundingBox();
        await toolsButton.hover();
        assert.equal(await toolsButton.evaluate(button => getComputedStyle(button).outlineColor), await seekAccent(),
            'The hover outline follows the seek bar accent');
        assert.ok(await toolsButton.evaluate(button => {
            const style = getComputedStyle(button);
            return parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) <= 0;
        }), 'The hover outline fits inside the Playback Tools button');
        assert.equal(await toolsButton.evaluate(button => getComputedStyle(button).backgroundColor), 'rgba(0, 0, 0, 0)',
            'The fill clears on hover like Skip Outro');
        assert.deepEqual(await toolsButton.boundingBox(), normalButton, 'Hover must not move or resize the button');
        await toolsButton.click();
        const tools = page.getByRole('dialog',{name:'Playback Tools'});
        await tools.getByRole('button',{name:'Ambient Blur: Off'}).waitFor();
        async function geometry() {
            return tools.evaluate(dialog => [dialog,
                ...dialog.querySelectorAll('button, select, input[type="range"]')].map(element => {
                const {x,y,width,height} = element.getBoundingClientRect();
                return [x,y,width,height];
            }));
        }
        const initial = await geometry();
        await tools.getByRole('button',{name:'Ambient Blur: Off'}).click();
        await tools.getByRole('button',{name:'Ambient Blur: On'}).waitFor();
        assert.deepEqual(await geometry(), initial, 'The blur toggle must not move the rows');
        await tools.getByRole('button',{name:'Detect Black Bars'}).click();
        await tools.getByRole('button',{name:'Detecting Black Bars...'}).waitFor();
        assert.deepEqual(await geometry(), initial, 'Detection must leave the rows and footer in place');
        await tools.getByRole('button',{name:'Restore Frame'}).waitFor();
        assert.deepEqual(await geometry(), initial, 'A crop message must not resize the dialog');
        const upscaling = tools.getByLabel('Upscaling');
        const sharpening = tools.getByRole('slider',{name:'Enhancement'});
        assert.equal(await sharpening.inputValue(), '0');
        await page.evaluate(() => {
            window.fixturePlayerGestures = [];
            for (const type of ['pointerdown', 'mousedown', 'click']) {
                window.addEventListener(type, event => {
                    if (event.target.closest?.('.expanded-playback-dialog')) window.fixturePlayerGestures.push(type);
                });
            }
        });
        const slider = await sharpening.boundingBox();
        const middle = slider.y + slider.height / 2;
        await page.mouse.move(slider.x + 7, middle);
        await page.mouse.down();
        await page.mouse.move(slider.x + slider.width * .8, middle, {steps: 6});
        await page.waitForTimeout(650);
        assert.ok(Number(await sharpening.inputValue()) > 50, 'Holding and dragging still moves the slider');
        await page.mouse.up();
        assert.deepEqual(await page.evaluate(() => window.fixturePlayerGestures), [],
            'The player must not receive a press that starts inside Playback Tools');
        await sharpening.evaluate(slider => {
            slider.value = '120';
            slider.dispatchEvent(new Event('input', {bubbles:true}));
        });
        await page.waitForFunction(() => window.playerCalls.includes('sharpen-120'));
        assert.equal(await sharpening.getAttribute('aria-valuetext'), '120%');
        assert.equal(await sharpening.evaluate(input => input.style.getPropertyValue('--expanded-sharpening-fill')), '80%');
        assert.deepEqual(await geometry(), initial, 'Sharpening must leave the rows and footer in place');
        await upscaling.selectOption('7');
        assert.equal(await sharpening.inputValue(), '120', 'Switching upscalers keeps the sharpening amount');
        await tools.getByRole('button',{name:'Copy playback report'}).click();
        await page.waitForFunction(() => window.copiedReport);
        const report = await page.evaluate(() => window.copiedReport);
        assert.match(report, /d3d11va/);
        assert.match(report, /Dropped frames \(renderer \/ decoder\): 2 \/ 0/);
        assert.match(report, /Upscaling: FSR/);
        assert.match(report, /Enhancement: 120%/);
        assert.match(report, /Black-bar crop: Yes/);
        assert.doesNotMatch(report, /example\.invalid|private-token/);
        assert.deepEqual(await geometry(), initial, 'Copy feedback must not move the rows');
        await tools.getByRole('button',{name:'Restore Frame'}).click();
        await tools.getByRole('button',{name:'Detect Black Bars'}).waitFor();
        assert.deepEqual(await geometry(), initial, 'Restoring the frame must not move the rows');

        const readTheme = () => tools.evaluate(dialog => {
            const button = document.querySelector('.expanded-playback-button');
            const pixel = color => {
                const context = document.createElement('canvas').getContext('2d');
                context.fillStyle = color;
                context.fillRect(0,0,1,1);
                return [...context.getImageData(0,0,1,1).data];
            };
            return [pixel(getComputedStyle(button).backgroundColor), pixel(getComputedStyle(dialog).backgroundColor),
                pixel(getComputedStyle(dialog).color), pixel(getComputedStyle(dialog.querySelector('[aria-pressed="true"]')).borderColor),
                pixel(getComputedStyle(button).color), pixel(getComputedStyle(dialog.querySelector('.expanded-playback-done')).backgroundColor)];
        });
        const darkTheme = await readTheme();
        assert.ok(darkTheme[0][3] < 255 && darkTheme[1][3] < 255, 'Both surfaces are slightly translucent');
        assert.deepEqual(darkTheme[3], [214,73,45,255], 'The selected blur toggle uses the warm theme accent');
        assert.deepEqual(darkTheme[5], darkTheme[3], 'Done uses the same warm accent');
        await applyPalette('#28765b', '#f4eddf', '#231b17');
        const lightTheme = await readTheme();
        assert.ok(lightTheme[0][0] > 210 && lightTheme[1][0] > 210, 'Both surfaces adopt the new theme while open');
        assert.deepEqual(lightTheme[2], [35,27,23,255]);
        assert.deepEqual(lightTheme[3], [40,118,91,255]);
        assert.deepEqual(lightTheme[4], lightTheme[2], 'Both the button and popup use the selected foreground');
        assert.deepEqual(lightTheme[5], lightTheme[3], 'Done uses the same selected accent as the controls');
        const detect = tools.getByRole('button',{name:'Detect Black Bars'});
        await detect.hover();
        assert.equal(await detect.evaluate(button => getComputedStyle(button).borderColor), await seekAccent());
        await detect.focus();
        await page.keyboard.press('Tab');
        await assertInsetFocus(upscaling, await seekAccent());
        const profile = tools.getByLabel('Playback preset');
        await profile.focus();
        await assertInsetFocus(profile, await seekAccent());

        await page.setViewportSize({width:390,height:590});
        await page.evaluate(() => { document.documentElement.style.zoom = '1.25'; });
        await tools.getByRole('button',{name:'Done'}).scrollIntoViewIfNeeded();
        const narrow = await geometry();
        await upscaling.selectOption('4');
        assert.deepEqual(await geometry(), narrow, 'A longer preset must keep the same layout on a small, zoomed window');
        assert.ok(await upscaling.evaluate(select => {
            const dialog = select.closest('dialog');
            const style = getComputedStyle(select);
            const context = document.createElement('canvas').getContext('2d');
            context.font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(' ');
            const space = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            return dialog.scrollWidth <= dialog.clientWidth + 1 &&
                context.measureText(select.selectedOptions[0].text).width <= space;
        }), 'The full preset name must fit without horizontal scrolling');

        await page.evaluate(() => { window.fixtureDenyClipboard = true; });
        await tools.getByRole('button',{name:'Copy playback report'}).click();
        await tools.getByRole('textbox',{name:'Playback report text'}).waitFor();
        assert.ok(await tools.getByRole('textbox',{name:'Playback report text'}).inputValue());
        await upscaling.selectOption('0');
        assert.equal(await sharpening.inputValue(), '120', 'Turning off upscaling keeps sharpening');
        await sharpening.focus();
        await page.keyboard.press('End');
        await page.waitForFunction(() => window.playerCalls.includes('sharpen-150'));
        assert.equal(await sharpening.getAttribute('aria-valuetext'), '150%');
        assert.equal(await sharpening.evaluate(input => input.style.getPropertyValue('--expanded-sharpening-fill')), '100%');
        await page.keyboard.press('Home');
        await page.waitForFunction(() => window.playerCalls.includes('sharpen-0'));
        assert.equal(await sharpening.getAttribute('aria-valuetext'), 'Off');
        assert.deepEqual(await page.evaluate(() => window.playerCalls.filter(call => !call.startsWith('sharpen-'))),
            ['blur','detect','shader-7','detect','shader-4','upscaling-off']);
        await page.evaluate(() => { window.fixtureDisableSharpening = true; });
        await page.waitForFunction(() => document.querySelector('#expanded-playback-sharpening')?.disabled);
        await tools.getByRole('button',{name:'Done'}).click();
        await tools.waitFor({state:'detached'});
        await page.setViewportSize({width:800,height:550});
        await page.evaluate(() => { document.documentElement.style.zoom = ''; });
        await page.goBack();
        await toolsButton.waitFor({state:'detached'});
        await page.keyboard.press('Alt+x');
        assert.equal(await tools.count(), 0, 'The shortcut only opens Playback Tools in the player');
        await page.goForward();
        await page.mouse.move(530,450);
        await page.evaluate(() => { window.fixtureDisableSharpening = false; });
        await toolsButton.waitFor();
        assert.equal(await toolsButton.getAttribute('aria-keyshortcuts'), 'Alt+X');
        await toolsButton.evaluate(button => { button.style.visibility = 'hidden'; });
        await toolsButton.waitFor({state:'hidden'});
        await page.keyboard.press('Control+Shift+X');
        assert.equal(await tools.count(), 0, 'The replaced shortcut does not open Playback Tools');
        await page.keyboard.press('Alt+x');
        await tools.waitFor();
        await sharpening.focus();
        await page.keyboard.press('Alt+x');
        await tools.waitFor({state:'detached'});
        assert.match(new URL(page.url()).hash, /^#\/player\//);
        await page.evaluate(() => {
            document.body.dispatchEvent(new KeyboardEvent('keydown', {key:'x', altKey:true, bubbles:true}));
        });
        await tools.waitFor();
        await page.evaluate(() => {
            document.body.dispatchEvent(new KeyboardEvent('keydown', {key:'x', altKey:true, repeat:true, bubbles:true}));
        });
        assert.equal(await tools.count(), 1, 'Holding the shortcut does not dismiss the popup');
        await page.keyboard.press('Escape');
        await tools.waitFor({state:'detached'});
        await page.locator('.expanded-playback-button').evaluate(button => { button.style.visibility = ''; });
        await toolsButton.click();
        await tools.waitFor();
        await tools.evaluate(dialog => dialog.remove());
        await toolsButton.click();
        await tools.waitFor({timeout:3_000});
        await page.goBack();
        await tools.waitFor({state:'detached'});

        const playerPath = (id, video, streamSource = 'https://expanded-fixture.test/stream.json') =>
            '#/player/' + [stream, streamSource, 'https://expanded-fixture.test/meta.json', 'series', id, video]
                .map(encodeURIComponent).join('/');
        const titlePath = playerPath('kitsu:2','kitsu:2:1');
        const playerUrl = origin + '/' + titlePath;
        await page.goto(playerUrl);
        await page.reload();
        await page.mouse.move(530,450);
        await toolsButton.waitFor();
        await page.keyboard.press('j');
        await page.keyboard.press('k');
        await page.keyboard.press('l');
        assert.deepEqual(await page.evaluate(() => window.playerCalls),
            ['seek-back-10','toggle-pause','seek-forward-10']);
        const pauseCount = () => page.evaluate(() => window.playerCalls.filter(call => call === 'toggle-pause').length);
        await toolsButton.focus();
        await page.keyboard.down('Space');
        await page.keyboard.down('Space');
        await page.keyboard.up('Space');
        assert.equal(await tools.count(), 0, 'Space on the focused Playback Tools button must not open it');
        assert.equal(await pauseCount(), 2, 'Holding Space toggles pause only once');
        await toolsButton.press('Enter');
        await tools.waitFor();
        const blurControl = tools.getByRole('button',{name:'Ambient Blur: Off'});
        await blurControl.focus();
        await page.keyboard.press('Space');
        await blurControl.waitFor();
        assert.equal(await pauseCount(), 3, 'Space still toggles pause when Playback Tools is open');
        await sharpening.focus();
        await page.keyboard.press('Space');
        assert.equal(await pauseCount(), 4, 'Space still toggles pause when the Enhancement slider has focus');
        await page.keyboard.press('Escape');
        await tools.waitFor({state:'detached'});
        assert.equal(await toolsButton.evaluate(button => button === document.activeElement), true);
        await page.keyboard.press('Space');
        assert.equal(await pauseCount(), 5, 'Space toggles pause after the dialog returns focus to its button');
        assert.equal(await tools.count(), 0);
        const videoSurface = page.locator('[class*="player-container-"] > [class*="video-container-"]').first();
        const observeSurface = () => videoSurface.evaluate(surface => {
            window.fixtureSurfaceEvents = [];
            for (const type of ['click','dblclick','mousedown','mouseup']) {
                surface.addEventListener(type, () => window.fixtureSurfaceEvents.push(type));
            }
        });
        const surfaceEvents = () => page.evaluate(() => window.fixtureSurfaceEvents);
        await page.evaluate(() => {
            localStorage.setItem('stremio-expanded-click-to-pause', 'off');
            localStorage.setItem('stremio-expanded-playback-default-v1', JSON.stringify({shader:0,sharpening:20,blur:false}));
            localStorage.setItem('stremio-expanded-playback-title-v1:series:kitsu:2', JSON.stringify({shader:7,sharpening:150,blur:true}));
            localStorage.setItem('stremio-fork-anime-imdb-index-v1', JSON.stringify({fetchedAt:Date.now(),ids:['tt99999999']}));
        });
        await observeSurface();
        await videoSurface.dispatchEvent('click', {button:0});
        await videoSurface.dispatchEvent('dblclick', {button:0});
        await videoSurface.dispatchEvent('mousedown', {button:0});
        await videoSurface.dispatchEvent('mouseup', {button:0});
        assert.deepEqual(await surfaceEvents(), ['click','dblclick','mousedown','mouseup'],
            'Native click, double-click and hold work even if the retired toggle was off');
        await page.keyboard.press('Alt+x');
        await tools.waitFor();
        assert.equal(await tools.getByRole('button',{name:'Click video to pause'}).count(), 0);
        const scope = tools.getByLabel('Playback preset');
        const applyPreset = tools.getByRole('button',{name:'Apply preset',exact:true});
        const saveCurrent = tools.getByRole('button',{name:'Save current preset'});
        const clearPreset = tools.getByRole('button',{name:'Clear preset'});
        const savePreset = async () => {
            await saveCurrent.click();
            await tools.getByText('Preset saved for future playback.').waitFor();
        };
        const options = await scope.locator('option').evaluateAll(options =>
            options.map(option => [option.text, option.value]));
        const [defaultKey, animeKey, liveKey, globalKey] = options.map(([, value]) => value);
        assert.deepEqual(options.map(([label]) => label), ['Default','Anime','Live Action','Global']);
        assert.equal(await scope.inputValue(), defaultKey);
        assert.equal(await applyPreset.isDisabled(), true, 'Wait until this media has started');
        assert.equal(await saveCurrent.isDisabled(), true, 'Default cannot be overwritten');
        assert.equal(await clearPreset.isDisabled(), true, 'Default cannot be deleted');
        await scope.selectOption(animeKey);
        await upscaling.selectOption('1');
        await tools.getByRole('button',{name:'Ambient Blur: Off'}).click();
        await tools.getByRole('button',{name:'Ambient Blur: On'}).waitFor();
        await sharpening.fill('75');
        await page.waitForFunction(() => window.playerCalls.includes('sharpen-75'));
        await savePreset();
        assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), animeKey),
            {shader:1,sharpening:75,blur:true});
        await scope.selectOption(liveKey);
        await upscaling.selectOption('0');
        await tools.getByRole('button',{name:'Ambient Blur: On'}).click();
        await tools.getByRole('button',{name:'Ambient Blur: Off'}).waitFor();
        await sharpening.fill('30');
        await page.waitForFunction(() => window.playerCalls.includes('sharpen-30'));
        await savePreset();
        await tools.getByRole('button',{name:'Done'}).click();
        await page.reload();
        await toolsButton.waitFor();
        const navigatePlayer = async hash => {
            await page.evaluate(hash => {location.hash = hash;}, hash);
            await page.waitForURL(url => url.hash === hash);
            await tools.waitFor({state:'detached'});
            await toolsButton.waitFor();
        };
        const applyMedia = async (load, expected, alreadyLoading = false) => {
            const action = 'media-preset-' + load + '-' + expected.join('-');
            if (!alreadyLoading) await page.evaluate(load => window.fixtureVideoReady(false, load), load);
            assert.ok(!(await page.evaluate(() => window.playerCalls)).includes(action), 'Wait until this media is ready');
            await page.evaluate(load => window.fixtureVideoReady(true, load), load);
            await page.waitForFunction(action => window.playerCalls.includes(action), action);
            await page.keyboard.press('Alt+x');
            await tools.getByRole('button',{name:'Ambient Blur: ' + (expected[2] ? 'On' : 'Off')}).waitFor();
            assert.equal(await upscaling.inputValue(), String(expected[0]));
            assert.equal(await sharpening.inputValue(), String(expected[1]));
        };
        await applyMedia(1, [1,75,1]);
        const waitLivePreset = async (mode, level, enabled) => {
            await page.waitForFunction(({mode, level}) =>
                document.querySelector('#expanded-playback-upscaling')?.value === String(mode) &&
                document.querySelector('#expanded-playback-sharpening')?.value === String(level), {mode, level});
            await tools.getByRole('button',{name:'Ambient Blur: ' + (enabled ? 'On' : 'Off')}).waitFor();
        };
        const stagePreset = async (key, previous) => {
            const commands = await page.evaluate(() => window.playerCalls);
            await scope.selectOption(key);
            assert.deepEqual(await page.evaluate(() => window.playerCalls), commands,
                'Choosing a preset must not send a player command');
            await waitLivePreset(...previous);
        };
        await stagePreset(liveKey, [1,75,true]);
        await applyPreset.click();
        await waitLivePreset(0, 30, false);
        await stagePreset(globalKey, [0,30,false]);
        await applyPreset.click();
        await waitLivePreset(0, 20, false);
        await stagePreset(animeKey, [0,20,false]);
        await applyPreset.click();
        await waitLivePreset(1, 75, true);
        await sharpening.fill('45');
        await page.waitForFunction(() => window.playerCalls.includes('sharpen-45'));
        await applyPreset.click();
        await waitLivePreset(1, 75, true);
        await tools.getByRole('button',{name:'Detect Black Bars'}).click();
        const restoreFrame = tools.getByRole('button',{name:'Restore Frame'});
        await restoreFrame.waitFor();
        await tools.getByRole('button',{name:'Ambient Blur: On'}).click();
        await waitLivePreset(1, 75, false);
        await stagePreset(defaultKey, [1,75,false]);
        assert.equal(await saveCurrent.isDisabled(), true);
        assert.equal(await clearPreset.isDisabled(), true);
        await applyPreset.click();
        await waitLivePreset(0, 0, true);
        await restoreFrame.waitFor();
        assert.deepEqual((await page.evaluate(() => window.playerCalls)).filter(action => action.startsWith('apply-preset-')),
            ['apply-preset-1-0-30-0','apply-preset-1-0-20-0','apply-preset-1-1-75-1','apply-preset-1-1-75-1','apply-preset-1-0-0-1']);
        await page.evaluate(() => window.fixtureVideoReady(true, 1));
        assert.equal((await page.evaluate(() => window.playerCalls)).filter(action => action.startsWith('media-preset-')).length, 1);
        await navigatePlayer(playerPath('kitsu:2','kitsu:2:2','https://expanded-fixture.test/another-source.json'));
        await applyMedia(2, [1,75,1]);
        await navigatePlayer(playerPath('kitsu:2','kitsu:2:3'));
        await applyMedia(3, [1,75,1]);
        await page.evaluate(() => window.fixtureVideoReady(false, 4));
        await navigatePlayer(playerPath('tt1234567','tt1234567:1:1'));
        await applyMedia(4, [0,30,0], true);
        const barePath = '#/player/' + encodeURIComponent(stream);
        await navigatePlayer(barePath);
        await applyMedia(5, [0,20,0]);
        assert.equal(await scope.locator('option').count(), 4);
        await stagePreset(globalKey, [0,20,false]);
        await clearPreset.click();
        await tools.getByText('Saved preset cleared.').waitFor();
        await waitLivePreset(0, 20, false);
        await page.evaluate(() => {
            window.fixtureVideoReady(false, 6);
            window.fixtureVideoReady(true, 5);
            window.fixtureVideoReady(true, 6);
        });
        await tools.getByRole('button',{name:'Ambient Blur: Off'}).waitFor();
        await page.waitForFunction(() => document.querySelector('#expanded-playback-sharpening')?.value === '0');
        assert.equal((await page.evaluate(() => window.playerCalls)).filter(action => action.startsWith('media-preset-')).length, 5);
        assert.equal(await applyPreset.isDisabled(), true, 'An unsaved Global preset cannot be applied');
        await stagePreset(defaultKey, [0,0,false]);
        assert.equal(await applyPreset.isEnabled(), true, 'Default remains available without a saved Global preset');
        await navigatePlayer(playerPath('kitsu:3','kitsu:3:1'));
        await page.evaluate(() => {
            const lists = window.__stremioForkLists;
            const previous = lists.playbackCategory;
            lists.playbackCategory = () => new Promise(resolve => {
                window.finishCategoryLookup = () => {lists.playbackCategory = previous; resolve('anime');};
            });
            window.fixtureVideoReady(false, 7);
            window.fixtureVideoReady(true, 7);
        });
        await page.keyboard.press('Alt+x');
        await tools.waitFor();
        await tools.getByRole('button',{name:'Ambient Blur: Off'}).waitFor();
        await stagePreset(liveKey, [0,0,false]);
        await applyPreset.click();
        await waitLivePreset(0, 30, false);
        await page.evaluate(async () => {
            window.finishCategoryLookup();
            await new Promise(requestAnimationFrame);
        });
        assert.ok(!(await page.evaluate(() => window.playerCalls)).some(action => action.startsWith('media-preset-7-')),
            'A delayed category lookup cannot override an explicitly applied preset');
        await navigatePlayer(playerPath('tt99999999','tt99999999:1:1'));
        await applyMedia(8, [1,75,1]);
        assert.ok(!catalogCalls.includes('tt99999999'), 'A known anime uses the index without a title lookup');
        await navigatePlayer(playerPath('tt88888888','tt88888888:1:1'));
        await applyMedia(9, [1,75,1]);
        await navigatePlayer(playerPath('tt88888888','tt88888888:1:2'));
        await applyMedia(10, [1,75,1]);
        assert.equal(catalogCalls.filter(id => id === 'tt88888888').length, 1, 'Episodes share a catalog classification');
        await page.evaluate(() => localStorage.removeItem('stremio-fork-anime-imdb-index-v1'));
        await page.reload();
        await toolsButton.waitFor();
        await applyMedia(1, [1,75,1]);
        await navigatePlayer(playerPath('tt1234567','tt1234567:1:2'));
        await applyMedia(2, [0,30,0]);
        assert.deepEqual(errors, []);
        console.log('PASS: updater, playback tools, native click, category presets, explicit apply and reset, themes and report copy.');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
