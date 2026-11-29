const assert = require('node:assert/strict');

const sizes = [25, 50, 75, 100, 125, 150, 175, 200, 250];
const fixture = String.raw`
    (window.webpackChunkstremio ||= []).push([['subtitle-fixture'], {}, require => {
        window.subtitleFixture = {
            find(predicate) {
                const matches = Object.entries(require.m).filter(([, factory]) => predicate(factory.toString()));
                if (matches.length !== 1) throw Error('Unrecognized hosted subtitle component');
                return require(matches[0][0]);
            }
        };
        // Mount the real menu and player hook outside the app while supplying
        // the two providers that normally come from a loaded video route.
        for (const [id, factory] of Object.entries(require.m)) {
            const source = factory.toString();
            const isMenu = source.includes('label:"SIZE"') && source.includes('onExtraSubtitlesSizeChanged:');
            const isHook = source.includes('subtitleSize:e') && source.includes('useShortcut)("subtitlesSize"');
            if (!isMenu && !isHook) continue;
            require.m[id] = function (module, exports, load) {
                return factory.call(this, module, exports, new Proxy(load, {apply(target, owner, args) {
                    const native = Reflect.apply(target, owner, args);
                    if (isMenu && native?.useProfile) return {...native, useProfile: () => window.subtitleFixture.active
                        ? {settings: {interfaceLanguage:'en-US',subtitlesLanguage:'eng'}} : native.useProfile()};
                    if (!isHook || typeof native?.useShortcut !== 'function') return native;
                    return {...native,
                        useToast: () => window.subtitleFixture.active ? {show() {}} : native.useToast(),
                        useFileDropListener(...params) {
                            if (!window.subtitleFixture.active) native.useFileDropListener(...params);
                        },
                        useShortcut(name, callback, enabled) {
                            if (!window.subtitleFixture.active) return native.useShortcut(name, callback, enabled);
                            if (name === 'subtitlesSize' && enabled) window.subtitleFixture.shortcut = callback;
                        }
                    };
                }}));
            };
            require.m[id].toString = () => source;
        }
    }]);
`;

async function checkSubtitleSizes(page) {
    await page.waitForFunction(() => window.__stremioExpandedSubtitleSizes === true);
    await page.getByText('Player', {exact:true}).first().click();
    await page.waitForURL(url => url.hash === '#/settings/player');
    const defaultSize = page.locator('[data-row="subSize"]');
    const select = defaultSize.getByText(/^\d+%$/);
    await select.click();
    const option = page.locator('[class*="option-"][class*="button-container-"]');
    assert.deepEqual(await option.allTextContents(), sizes.map(size => size + '%'));
    await option.filter({hasText:/^50%$/}).click();
    await defaultSize.getByText('50%', {exact:true}).waitFor();
    await page.reload();
    await defaultSize.getByText('50%', {exact:true}).waitFor();
    await select.click();
    await option.filter({hasText:/^100%$/}).click();
    await defaultSize.getByText('100%', {exact:true}).waitFor();

    const fixtureErrors = [];
    page.on('pageerror', error => fixtureErrors.push(error.stack));
    await page.evaluate(() => {
        const fixture = window.subtitleFixture;
        const {find} = fixture;
        const React = find(source => source.includes('react.element') && source.includes('react.forward_ref') &&
            source.includes('createContext'));
        const ReactDOM = find(source => source.includes('createRoot') && source.includes('react-dom'));
        const Menu = find(source => source.includes('label:"SIZE"') && source.includes('onExtraSubtitlesSizeChanged:'));
        const useSubtitles = find(source => source.includes('subtitleSize:e') &&
            source.includes('useShortcut)("subtitlesSize"')).default;
        const HTMLVideo = find(source => source.includes('name:"HTMLVideo"') && source.includes('video::cue'));
        const ShellVideo = find(source => source.includes('name:"ShellVideo"') && source.includes('subtitlesSize:"sub-scale"'));
        const overlay = document.createElement('section');
        overlay.id = 'subtitle-test-menu';
        overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;overflow:auto;background:#222635;';
        document.body.append(overlay);
        const renderTarget = document.createElement('div');
        const shellTarget = document.createElement('div');
        const container = document.createElement('div');
        overlay.append(renderTarget, shellTarget, container);
        const nativeCalls = [];
        const shell = new ShellVideo({containerElement:shellTarget, shellTransport:{
            send(method, args) {if (method === 'mpv-set-prop' && args[0] === 'sub-scale') nativeCalls.push(args[1]);},
            on() {}, off() {}
        }});
        const html = new HTMLVideo({containerElement:renderTarget});
        const values = fixture.values = [];
        let readback;
        html.on('propValue', (name, value) => {if (name === 'subtitlesSize') readback = value;});
        const events = {on() {}, off() {}};
        const track = {id:'EMBEDDED_1',lang:'eng',origin:'EMBEDDED',embedded:true};
        function Fixture() {
            const [size, setSize] = React.useState(75);
            const [extra, setExtra] = React.useState(false);
            const [styled, setStyled] = React.useState(false);
            fixture.configure = (usesExtra, usesStyle, start = 75) => {setExtra(usesExtra); setStyled(usesStyle); setSize(start);};
            const subtitles = useSubtitles({player:{}, video:{events, setSubtitlesTrack() {}, setExtraSubtitlesTrack() {},
                setSubtitlesDelay() {}, state:{
                stream:null, loaded:false,
                subtitlesTracks:extra ? [] : [track], selectedSubtitlesTrackId:extra ? null : track.id,
                extraSubtitlesTracks:extra ? [{...track, id:'EXTRA_1', embedded:false}] : [],
                selectedExtraSubtitlesTrackId:extra ? 'EXTRA_1' : null,
                extraSubtitlesPreview:[], subtitlesSize:size, extraSubtitlesSize:size, assSubtitlesStylingActive:styled
            }, setSubtitlesSize(size) {
                const action = {type:'setProp', propName:'subtitlesSize', propValue:size};
                html.dispatch(action);
                html.dispatch({type:'observeProp', propName:'subtitlesSize'});
                shell.dispatch(action);
                values.push({size, readback, css:renderTarget.querySelector('style').sheet.cssRules[0].style.fontSize,
                    native:nativeCalls.at(-1)});
                setSize(size);
            }}, settings:{subtitlesLanguage:'eng',interfaceLanguage:'en-US'}, streamStateChanged() {}});
            return React.createElement(Menu, subtitles.subtitlesMenuProps);
        }
        fixture.active = true;
        const root = ReactDOM.createRoot(container);
        fixture.cleanup = () => {
            root.unmount();
            delete fixture.active;
            overlay.remove();
        };
        root.render(React.createElement(Fixture));
    });
    const stepper = page.locator('#subtitle-test-menu').getByText('Size', {exact:true}).locator('..');
    const decrement = stepper.locator('[class*="button-"]').first();
    const increment = stepper.locator('[class*="button-"]').last();
    const verify = value => stepper.getByText(value + '%', {exact:true}).waitFor();
    try {await Promise.race([
        stepper.getByText('75%', {exact:true}).waitFor({timeout:8000}),
        page.waitForEvent('pageerror', {timeout:8000}).then(error => {throw error;})
    ]);}
    catch (error) {
        const text = await page.locator('#subtitle-test-menu').innerText();
        throw new Error('Could not mount the subtitle control. ' + [...fixtureErrors, text].join('\n'), {cause:error});
    }
    for (const value of [50, 25]) {
        await decrement.click();
        await verify(value);
    }
    for (const value of [50, 75, 100]) {
        await increment.click();
        await verify(value);
    }
    for (const value of [75, 50, 25]) {
        await page.evaluate(() => window.subtitleFixture.shortcut(0));
        await verify(value);
    }
    await page.evaluate(() => window.subtitleFixture.shortcut(1));
    await verify(50);
    for (const [previous, button, next] of [[33, increment, 50], [67, decrement, 50]]) {
        await page.evaluate(size => window.subtitleFixture.configure(false, false, size), previous);
        await verify(previous);
        await button.click();
        await verify(next);
    }
    await page.evaluate(() => window.subtitleFixture.configure(false, false, 200));
    await verify(200);
    await increment.click();
    await verify(225);
    await increment.click();
    await verify(250);
    await page.evaluate(() => window.subtitleFixture.configure(true, false));
    await verify(75);
    await decrement.click();
    await verify(50);
    await page.evaluate(() => window.subtitleFixture.configure(false, true));
    await stepper.getByText('--', {exact:true}).waitFor();
    const rendered = await page.evaluate(() => window.subtitleFixture.values);
    assert.ok([25, 50].every(size => rendered.some(result => result.size === size)), 'Both smaller sizes reach the renderers');
    assert.ok(rendered.every(result => result.size !== 33 && result.size !== 67), 'Controls never select a retired size');
    for (const {size, readback, css, native} of rendered) {
        assert.equal(readback, size, 'The browser reports the selected size');
        assert.equal(css, size / 25 + 'vmin', 'The browser preserves intermediate sizes');
        assert.ok(Math.abs(native - size * 0.0066) < 0.000001, 'The native player receives the precise scale');
    }
    await page.evaluate(() => window.subtitleFixture.cleanup());
    console.log('PASS: subtitle sizes persist in Settings and step precisely in the player, shortcuts, and both render paths.');
}

module.exports = {fixture, checkSubtitleSizes};
