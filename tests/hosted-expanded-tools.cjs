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
        // A hosted event announcement can cover the first navigation click in a fresh profile.
        await page.addLocatorHandler(page.locator('.modals-container [class*="event-modal-"]'), async () => {
            await page.keyboard.press('Escape');
        });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('https://expanded-fixture.test/**', route => route.fulfill({status:404,body:'synthetic fixture'}));
        await page.route('https://v3-cinemeta.strem.io/meta/series/tt1234567.json', route =>
            route.fulfill({headers:{'Access-Control-Allow-Origin':'*'}, json:{meta:{id:'tt1234567', genres:['Drama']}}}));
        await page.addInitScript({content:
            'window.fixtureExpandedVersion = ' + JSON.stringify(version) + ';\n' +
            'window.fixtureBetaUpdate = ' + JSON.stringify(betaUpdate) + ';\n' + String.raw`
            window.chrome ||= {};
            const bridge = window.chrome.webview = new EventTarget();
            window.qt = {webChannelTransport: {send: raw => bridge.postMessage(raw)}};
            window.updateCalls = [];
            window.playerCalls = [];
            window.recoveryCalls = [];
            const send = (name, data) => {
                const event = {data:JSON.stringify({id:1,type:1,object:'transport',args:[name,data]})};
                window.qt.webChannelTransport.onmessage?.(event);
                bridge.dispatchEvent(new MessageEvent('message',event));
            };
            let blur = false, shader = 0, crop = 'idle', sharpening = 0;
            let blurStrength = 23;
            let presetBaseline, globalPreset, currentLoad = 0, readyLoad = 0;
            window.reloadSeeks = [];
            window.fixturePosition = 0;
            window.nativePresetLoads = [];
            window.globalPresetUpdates = [];
            window.fixtureVideoReady = (ready, loadId = 1) => {
                let globalPresetApplied = false;
                if (!ready && loadId > currentLoad) {
                    currentLoad = loadId;
                    if (presetBaseline) ({blur,shader,sharpening,blurStrength} = presetBaseline);
                    presetBaseline = null;
                    crop = 'idle';
                }
                if (ready && loadId === currentLoad && readyLoad !== loadId) {
                    readyLoad = loadId;
                    window.nativePresetLoads.push(loadId);
                    presetBaseline = {blur,shader,sharpening,blurStrength};
                    ({blur,shader,sharpening,blurStrength} = globalPreset ?? {blur:true,shader:0,sharpening:0});
                    blurStrength = globalPreset?.blurStrength ?? presetBaseline.blurStrength;
                    globalPresetApplied = Boolean(globalPreset);
                }
                send('mpv-event-video-ready',{ready,loadId,globalPresetApplied});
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
                    if (arg === 'recovery-on' || arg === 'recovery-off') {
                        window.recoveryCalls.push(arg);
                        return;
                    }
                    const resume = /^resume-reload-(\d+)-(\d+)$/.exec(arg);
                    if (resume) {
                        assertFixtureLoad(Number(resume[1]));
                        window.fixturePosition = Number(resume[2]) / 1000;
                        window.reloadSeeks.push(arg);
                        return;
                    }
                    if (arg.startsWith('set-global-preset-')) {
                        const value = arg.slice('set-global-preset-'.length);
                        const [shader, sharpening, blur, blurStrength] = value.split('-').map(Number);
                        globalPreset = value ? {shader,sharpening,blur:blur === 1,blurStrength} : null;
                        window.globalPresetUpdates.push(value);
                        return;
                    }
                    if (arg !== 'status') window.playerCalls.push(arg);
                    if (arg.startsWith('blur-strength-')) blurStrength = Number(arg.slice(14));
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
                    const preset = /^apply-preset-(\d+)-(\d+)-(\d+)-([01])(?:-(\d+))?:(.+)$/.exec(arg);
                    if (preset && Number(preset[1]) === currentLoad && readyLoad === currentLoad) {
                        presetBaseline ??= {blur,shader,sharpening,blurStrength};
                        shader = Number(preset[2]);
                        sharpening = Number(preset[3]);
                        blur = preset[4] === '1';
                        blurStrength = preset[5] ? Number(preset[5]) : presetBaseline.blurStrength;
                        send('expanded-preset-applied', {loadId:currentLoad, key:preset[6]});
                    }
                    if (arg === 'status') queueMicrotask(() => send('expanded-playback-status',{
                        ready:true,loadId:window.fixtureStatusLoad ?? readyLoad,blur,shader,crop,sharpening,blurStrength,recovery:window.fixtureRecovery,sharpeningAvailable:!window.fixtureDisableSharpening,cropMessage:crop === 'locked' ?
                            'Black bars cropped. Ctrl+Shift+C restores the full frame.' :
                            crop === 'detecting' ? 'Detecting black bars. Keep the video playing.' : '',
                        report:{version:window.fixtureExpandedVersion,resolution:'1920 x 1080',codec:'h264',hardwareDecoder:'d3d11va',
                            output:'gpu-next',fps:24,renderDropped:2,decoderDropped:0,buffering:true,bufferPercent:33,
                            details:{audio:'aac',ao:'wasapi',audioId:2,audioPts:80.25,avsync:-0.012,channels:2,sampleRate:48000,
                                outputFormat:'float',outputRate:48000,outputChannels:2},
                            audioEvents:window.fixtureAudioEvents ?? [],
                            bufferSeconds:2.4,recovery:window.fixtureRecovery,videoFilters:false,upscaling:shader ? 'FSR' : 'Off',borderBlur:blur,sharpening,blurStrength,
                            blackBarCrop:crop === 'locked',streamUrl:'https://example.invalid/private-token'}
                    }));
                }
            };
            function assertFixtureLoad(id) {
                if (id !== currentLoad || id !== readyLoad) throw new Error('Seek for stale playback load');
            }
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
        const strength = tools.getByRole('slider',{name:'Blur strength'});
        assert.equal(await strength.inputValue(), '23');
        const track = await strength.boundingBox();
        await page.mouse.move(track.x + 7, track.y + track.height / 2);
        await page.mouse.down();
        await page.mouse.move(track.x + track.width - 7, track.y + track.height / 2, {steps:5});
        await page.waitForFunction(() => window.playerCalls.includes('blur-strength-50'));
        await page.mouse.up();
        assert.deepEqual(await geometry(), initial, 'Changing blur must keep the dialog steady');
        await strength.press('Home');
        await page.waitForFunction(() => window.playerCalls.includes('blur-strength-1'));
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
        assert.match(report, /Audio track \/ codec \/ output: 2 \/ aac \/ wasapi/);
        assert.match(report, /80\.250 s \/ -0\.012 s/);
        assert.match(report, /Audio output format \/ Hz \/ channels: float \/ 48000 \/ 2/);
        assert.match(report, /No audio events reported by mpv/);
        await page.evaluate(() => {
            window.fixtureAudioEvents = [
                {label:'Audio device underrun', age:4.2, position:75.1, audioPts:75.04, avsync:0.06, device:'private-device'},
                {label:'Audio output reconfigured', age:3, position:76, seeking:true}
            ];
        });
        await page.waitForTimeout(850);
        await tools.getByRole('button',{name:'Copy playback report'}).click();
        await page.waitForFunction(() => window.copiedReport?.includes('Audio device underrun'));
        const audioReport = await page.evaluate(() => window.copiedReport);
        assert.match(audioReport, /4\.200 s ago at 75\.100 s · Audio device underrun/);
        assert.match(audioReport, /75\.040 s \/ 0\.060 s/);
        assert.match(audioReport, /Audio output reconfigured \(seeking\)/);
        assert.doesNotMatch(audioReport, /private-device|private-token/);
        await page.evaluate(() => { delete window.fixtureAudioEvents; });
        assert.doesNotMatch(report, /Most recent stall/);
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
        assert.deepEqual(await page.evaluate(() => window.playerCalls.filter(call => !call.startsWith('sharpen-') && !call.startsWith('blur-strength-'))),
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
            localStorage.setItem('stremio-expanded-playback-default-v1', JSON.stringify({shader:7,sharpening:20,blur:false}));
            localStorage.setItem('stremio-expanded-playback-title-v1:series:kitsu:2', JSON.stringify({shader:7,sharpening:150,blur:true}));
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
        await strength.fill('42');
        await sharpening.fill('75');
        await page.waitForFunction(() => window.playerCalls.includes('sharpen-75'));
        await savePreset();
        assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), animeKey),
            {shader:1,sharpening:75,blur:true,blurStrength:42});
        await scope.selectOption(liveKey);
        await upscaling.selectOption('0');
        await tools.getByRole('button',{name:'Ambient Blur: On'}).click();
        await tools.getByRole('button',{name:'Ambient Blur: Off'}).waitFor();
        await strength.fill('12');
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
        const waitLivePreset = async (mode, level, enabled, radius) => {
            await page.waitForFunction(({mode, level}) =>
                document.querySelector('#expanded-playback-upscaling')?.value === String(mode) &&
                document.querySelector('#expanded-playback-sharpening')?.value === String(level), {mode, level});
            await tools.getByRole('button',{name:'Ambient Blur: ' + (enabled ? 'On' : 'Off')}).waitFor();
            if (radius !== undefined) {
                await page.waitForFunction(value =>
                    document.querySelector('#expanded-playback-blur-strength')?.value === String(value), radius);
            }
        };
        const startVideo = async (load, expected, key, {alreadyLoading = false, menuOpen = false} = {}) => {
            if (!alreadyLoading) await page.evaluate(load => window.fixtureVideoReady(false, load), load);
            assert.ok(!(await page.evaluate(() => window.nativePresetLoads)).includes(load), 'Wait until this media is ready');
            await page.evaluate(load => window.fixtureVideoReady(true, load), load);
            await page.waitForFunction(load => window.nativePresetLoads.includes(load), load);
            if (!menuOpen) await page.keyboard.press('Alt+x');
            await waitLivePreset(...expected);
            assert.equal(await scope.inputValue(), key);
        };
        const originalGlobal = [7,20,false,23], editedGlobal = [0,30,false,12], defaultValues = [0,0,true,23];
        assert.deepEqual(await page.evaluate(() => window.globalPresetUpdates), ['7-20-0'],
            'An existing Global preset is sent to the player when the UI starts');
        const animeValues = [1,75,true,42];
        await startVideo(1, animeValues, animeKey);
        await page.evaluate(() => window.chrome.webview.dispatchEvent(new MessageEvent('message', {
            data:{args:['expanded-preset-applied', {loadId:0, key:'default'}]}
        })));
        assert.equal(await scope.inputValue(), animeKey, 'A stale confirmation cannot change the active preset');
        const stagePreset = async (key, previous) => {
            const commands = await page.evaluate(() => window.playerCalls);
            await scope.selectOption(key);
            assert.deepEqual(await page.evaluate(() => window.playerCalls), commands,
                'Choosing a preset must not send a player command');
            await waitLivePreset(...previous);
        };
        await stagePreset(liveKey, animeValues);
        await applyPreset.click();
        await waitLivePreset(...editedGlobal);
        await stagePreset(globalKey, editedGlobal);
        await tools.getByRole('button',{name:'Done'}).click();
        await page.keyboard.press('Alt+x');
        await waitLivePreset(...editedGlobal);
        assert.equal(await scope.inputValue(), liveKey, 'Reopening shows the applied preset, discarding a staged choice');
        await stagePreset(globalKey, [0,30,false]);
        await applyPreset.click();
        await waitLivePreset(...originalGlobal);
        await stagePreset(animeKey, originalGlobal);
        await applyPreset.click();
        await waitLivePreset(...animeValues);
        await sharpening.fill('45');
        await page.waitForFunction(() => window.playerCalls.includes('sharpen-45'));
        await applyPreset.click();
        await waitLivePreset(...animeValues);
        await tools.getByRole('button',{name:'Detect Black Bars'}).click();
        const restoreFrame = tools.getByRole('button',{name:'Restore Frame'});
        await restoreFrame.waitFor();
        await tools.getByRole('button',{name:'Ambient Blur: On'}).click();
        await waitLivePreset(1, 75, false);
        await stagePreset(defaultKey, [1,75,false]);
        assert.equal(await saveCurrent.isDisabled(), true);
        assert.equal(await clearPreset.isDisabled(), true);
        await applyPreset.click();
        await waitLivePreset(...defaultValues);
        await restoreFrame.waitFor();
        assert.deepEqual((await page.evaluate(() => window.playerCalls)).filter(action => action.startsWith('apply-preset-')).map(action => action.split(':')[0]),
            ['apply-preset-1-1-75-1-42','apply-preset-1-0-30-0-12','apply-preset-1-7-20-0','apply-preset-1-1-75-1-42','apply-preset-1-1-75-1-42','apply-preset-1-0-0-1']);
        await stagePreset(animeKey, [0,0,true]);
        await applyPreset.click();
        await waitLivePreset(...animeValues);
        await page.evaluate(() => window.fixtureVideoReady(true, 1));
        await waitLivePreset(...animeValues);
        await navigatePlayer(playerPath('kitsu:2','kitsu:2:2','https://expanded-fixture.test/another-source.json'));
        await startVideo(2, animeValues, animeKey);
        await stagePreset(liveKey, animeValues);
        await applyPreset.click();
        await waitLivePreset(...editedGlobal);
        await stagePreset(globalKey, editedGlobal);
        await savePreset();
        await waitLivePreset(...editedGlobal);
        assert.deepEqual(await page.evaluate(() => window.globalPresetUpdates), ['7-20-0','0-30-0-12']);
        await startVideo(3, animeValues, animeKey, {menuOpen:true});
        await page.evaluate(() => window.fixtureVideoReady(false, 4));
        await navigatePlayer(playerPath('tt1234567','tt1234567:1:1'));
        await startVideo(4, editedGlobal, liveKey, {alreadyLoading:true});
        await page.evaluate(() => {
            const lists = window.__stremioForkLists;
            lists.playbackCategory = () => new Promise(resolve => { window.finishCategory = resolve; });
        });
        await startVideo(5, editedGlobal, globalKey, {menuOpen:true});
        await stagePreset(animeKey, editedGlobal);
        await applyPreset.click();
        await waitLivePreset(...animeValues);
        await page.evaluate(() => window.finishCategory('live-action'));
        await tools.getByRole('button',{name:'Done'}).click();
        await page.keyboard.press('Alt+x');
        await waitLivePreset(...animeValues);
        assert.equal(await scope.inputValue(), animeKey, 'A late classification cannot override a manual preset');
        const barePath = '#/player/' + encodeURIComponent(stream);
        await navigatePlayer(barePath);
        await startVideo(6, editedGlobal, globalKey);
        assert.equal(await scope.locator('option').count(), 4);
        await clearPreset.click();
        await tools.getByText('Saved preset cleared.').waitFor();
        await waitLivePreset(...editedGlobal);
        assert.equal(await applyPreset.isDisabled(), true, 'An unsaved Global preset cannot be applied');
        await page.evaluate(() => {
            window.fixtureVideoReady(false, 7);
            window.fixtureVideoReady(true, 6);
        });
        await startVideo(7, defaultValues, defaultKey, {alreadyLoading:true, menuOpen:true});
        assert.deepEqual(await page.evaluate(() => window.nativePresetLoads), [1,2,3,4,5,6,7]);
        assert.deepEqual(await page.evaluate(() => window.globalPresetUpdates), ['7-20-0','0-30-0-12','']);
        await page.evaluate(key => localStorage.setItem(key, '{"shader":7,"sharpening":123,"blur":false,"blurStrength":51}'), globalKey);
        await page.reload();
        await toolsButton.waitFor();
        await startVideo(1, defaultValues, defaultKey);
        assert.deepEqual(await page.evaluate(() => window.globalPresetUpdates), [''],
            'An invalid Global preset falls back to Default after a reload');
        const recoveryToggle = tools.getByRole('switch', {name:'Automatic playback recovery'});
        const reloadVideo = tools.getByRole('button', {name:'Reload video'});
        assert.equal(await recoveryToggle.getAttribute('aria-checked'), 'true');
        assert.equal(await reloadVideo.isVisible(), false);
        await recoveryToggle.click();
        assert.equal(await recoveryToggle.getAttribute('aria-checked'), 'false');
        assert.deepEqual(await page.evaluate(() => window.recoveryCalls), ['recovery-on','recovery-off']);
        await page.reload();
        await toolsButton.waitFor();
        await startVideo(1, defaultValues, defaultKey);
        assert.equal(await recoveryToggle.getAttribute('aria-checked'), 'false');
        assert.deepEqual(await page.evaluate(() => window.recoveryCalls), ['recovery-off']);
        await recoveryToggle.click();
        assert.equal(await recoveryToggle.getAttribute('aria-checked'), 'true');
        await page.evaluate(() => { window.fixtureRecovery = {state:'recovering', attempts:1, action:'resync'}; });
        await tools.getByText('Trying to resume playback…').waitFor();
        assert.equal(await reloadVideo.isVisible(), false);
        await page.evaluate(() => {
            window.fixtureStatusLoad = 0;
            window.fixtureRecovery = {state:'failed', attempts:2, action:'short-seek', position:91.25};
        });
        await tools.getByText('Playback is still stalled. You can reload this video.').waitFor();
        assert.equal(await reloadVideo.isVisible(), false, 'A report from an older load cannot trigger a reload');
        await page.evaluate(() => { delete window.fixtureStatusLoad; });
        await reloadVideo.waitFor();
        await tools.getByRole('button',{name:'Copy playback report'}).click();
        await page.waitForFunction(() => window.copiedReport?.includes('Automatic recovery attempts: 2') &&
            window.copiedReport.includes('Last recovery action: Short seek'));
        const current = new URL(page.url());
        assert.equal(current.hash.includes('position='), false, 'Recovery never reloads or changes the route automatically');
        const reloaded = page.waitForEvent('load');
        await reloadVideo.click();
        await reloaded;
        assert.equal(page.url(), current.href, 'The original source URL and query survive recovery');
        await toolsButton.waitFor();
        assert.deepEqual(await page.evaluate(() => window.recoveryCalls), ['recovery-on']);
        // The native mpv client outlives the WebView. Return its retained incident
        // alongside the reset current-file counters after a reload.
        await page.evaluate(() => {
            window.fixtureRecovery = {state:'watching', attempts:0, incident:{
                position:91.25, utc:'2026-12-21T14:00:00Z', outcome:'failed', elapsed:13,
                audio:'opus', ao:'wasapi', audioId:1, cache:{gap:1, seconds:125.13},
                steps:[{seconds:5,detail:'resync'}, {seconds:13,detail:'Playback did not advance'}],
                path:'https://example.invalid/private-token'
            }};
        });
        await page.evaluate(() => {
            window.fixturePosition = 37;
            window.fixtureVideoReady(false, 1);
            window.fixtureVideoReady(true, 1);
            window.fixtureVideoReady(false, 2);
        });
        assert.equal(await page.evaluate(() => window.fixturePosition), 37, 'Resume waits for fresh video readiness');
        await startVideo(2, defaultValues, defaultKey, {alreadyLoading:true});
        await page.waitForFunction(() => window.fixturePosition === 91.25);
        assert.deepEqual(await page.evaluate(() => window.reloadSeeks), ['resume-reload-2-91250']);
        assert.equal(await reloadVideo.isVisible(), false);
        await tools.getByRole('button',{name:'Copy playback report'}).click();
        await page.waitForFunction(() => window.copiedReport?.includes('Most recent stall'));
        const saved = await page.evaluate(() => window.copiedReport);
        assert.match(saved, /Blur strength: 23/);
        assert.match(saved, /Automatic recovery attempts: 0/);
        assert.match(saved, /91\.250 s/);
        assert.match(saved, /125\.130 s/);
        assert.match(saved, /\+5 s  Resync/);
        assert.match(saved, /\+13 s  Playback did not advance/);
        assert.doesNotMatch(saved, /example\.invalid|private-token/);
        await startVideo(3, defaultValues, defaultKey, {menuOpen:true});
        assert.deepEqual(await page.evaluate(() => window.reloadSeeks), ['resume-reload-2-91250'],
            'Resume applies only once across subsequent source loads');
        await page.reload();
        await toolsButton.waitFor();
        await startVideo(4, defaultValues, defaultKey);
        assert.deepEqual(await page.evaluate(() => window.reloadSeeks), [],
            'An ordinary refresh cannot reuse a consumed bookmark');
        await page.evaluate(() => {
            window.fixtureRecovery = {state:'failed', attempts:2, position:106};
        });
        await reloadVideo.waitFor();
        const secondReload = page.waitForEvent('load');
        await reloadVideo.click();
        await secondReload;
        await navigatePlayer(titlePath);
        await startVideo(5, animeValues, animeKey);
        assert.deepEqual(await page.evaluate(() => window.reloadSeeks), [],
            'Switching episodes while the reload is pending cancels the seek');
        assert.deepEqual(errors, []);
        console.log('PASS: Playback Tools, Global fallback, presets, themes, recovery settings and manual reload.');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
