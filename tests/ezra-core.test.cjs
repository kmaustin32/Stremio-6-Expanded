const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const assets = path.join(__dirname, '../src/stremio_app/ezra_assets');
const {install} = require(path.join(assets, 'library_adapter.js'));
const {decodeLists, classifyLists, moveTitles, previewListImport, titleMetadata, compareMetadata, createTitleLookup} =
    require(path.join(assets, 'fork-lists.js'));

test('subtitle cue patch handles generated dollar identifiers and skips unknown renderers', () => {
    const script = fs.readFileSync(path.join(assets, 'subtitle_sizes.js'), 'utf8');
    function run(renderer) {
        const window = {chrome:{webview:{}}};
        window.top = window;
        const sizes = [75, 100, 125];
        const require = () => ({SUBTITLES_SIZES:sizes});
        require.m = {
            1: () => ({SUBTITLES_SIZES:[75],DEFAULT_SUBTITLES_LANGUAGE:1}),
            2: () => ({label:"SIZE",onExtraSubtitlesSizeChanged:fixture.SUBTITLES_SIZES}),
            3: renderer,
        };
        vm.runInNewContext(script, {window,location:{origin:'https://web.stremio.com'},console});
        window.webpackChunkstremio[0][2](require);
        return {installed:window.__stremioExpandedSubtitleSizes,sizes,renderer:require.m[3]};
    }
    const result = run(($, $size) => ({name:"HTMLVideo",cue:"::cue",
        size:25*parseInt($().fontSize,10),css:Math.floor(Math.max(0,parseInt($size,10))/25)+"vmin"}));
    assert.equal(result.installed, true);
    assert.deepEqual(result.sizes,[25,50,75,100,125]);
    assert.deepEqual({...result.renderer(() => ({fontSize:'1.5'}), 37.5)},
        {name:'HTMLVideo',cue:'::cue',size:38,css:'1.48vmin'});
    const unknown = () => ({name:"HTMLVideo",cue:"::cue"});
    assert.deepEqual(run(unknown), {installed:false,sizes:[75,100,125],renderer:unknown});
});

test('release sorting uses the original year, prefers exact dates and puts missing values last', () => {
    const regional = titleMetadata({imdbRating:'7.9',releaseInfo:'2000–2004',released:'2002-08-31T00:00:00Z'});
    const exact = titleMetadata({imdbRating:'10',year:2000,released:'2000-10-16T00:00:00Z'});
    const invalid = titleMetadata({imdbRating:'',released:'2000-02-31'});
    assert.deepEqual(regional, {rating:7.9,releaseDate:20000000});
    assert.deepEqual(exact, {rating:10,releaseDate:20001016});
    assert.deepEqual(invalid, {rating:null,releaseDate:null});
    for (const sort of ['newest', 'oldest', 'highest-rated']) {
        assert.ok(compareMetadata(exact, regional, sort) < 0);
        assert.ok(compareMetadata(regional, invalid, sort) < 0);
    }
    assert.equal(compareMetadata(exact, exact, 'highest-rated'), 0);
    assert.ok(compareMetadata(titleMetadata({released:'1999-12-01'}), exact, 'oldest') < 0);
});

test('metadata lookups deduplicate requests and limit concurrent fetches', async () => {
    const flights = [];
    const lookup = createTitleLookup((url, options) => new Promise(resolve => {
        assert.equal(options.credentials, 'omit');
        assert.equal(options.referrerPolicy, 'no-referrer');
        flights.push({url, resolve});
    }));
    const requests = ['a', 'b', 'c', 'd', 'e'].map(url => lookup.load(url));
    assert.equal(lookup.load('a'), requests[0]);
    assert.equal(flights.length, 4);
    flights[0].resolve({ok:true,json:async () => ({data:{attributes:{averageRating:'90',startDate:'2022-01-03'}}})});
    await requests[0];
    await new Promise(setImmediate);
    assert.equal(flights.length, 5);
    assert.deepEqual(lookup.read('a'), {rating:9,releaseDate:20220103});
    assert.equal(lookup.needsLoad('a'), false);
    for (const flight of flights.slice(1)) flight.resolve({ok:false});
    await Promise.all(requests);
    assert.equal(lookup.read('e'), null);
});

test('title metadata survives a fresh lookup and expired or unsuccessful entries are fetched again', async () => {
    const values = new Map();
    const storage = {getItem:key => values.get(key), setItem:(key, value) => values.set(key, value)};
    const known = 'https://v3-cinemeta.strem.io/meta/movie/tt123.json';
    const missing = 'https://v3-cinemeta.strem.io/meta/movie/tt456.json';
    let clock = 1000;
    let requests = 0;
    const fetcher = async url => {
        requests++;
        return url === known ? {ok:true,json:async () => ({meta:{imdbRating:'8.1',releaseInfo:'2004'}})} : {ok:false};
    };
    const first = createTitleLookup(fetcher, storage, () => clock);
    await Promise.all([first.load(known), first.load(missing)]);
    first.flush();
    const second = createTitleLookup(fetcher, storage, () => clock);
    assert.deepEqual(second.read(known), {rating:8.1,releaseDate:20040000});
    assert.equal(second.needsLoad(known), false);
    assert.equal(second.needsLoad(missing), true);
    await second.load(known);
    assert.equal(requests, 2);
    clock += 8 * 86400000;
    const expired = createTitleLookup(fetcher, storage, () => clock);
    assert.equal(expired.read(known), undefined);
    await expired.load(known);
    assert.equal(requests, 3);
    expired.flush();
    storage.setItem([...values.keys()][0], 'bad JSON');
    assert.equal(createTitleLookup(fetcher, storage).needsLoad(known), true);
});

for (const memoized of [false, true]) test(`adapts ${memoized ? 'memoized' : 'plain'} hosted cards and keeps other scopes native`, () => {
    const native = {createElement(type, props, ...children) { return {type, props, children}; }, useEffect() {},
        memo(type, compare) { return {$$typeof:Symbol.for('react.memo'), type, compare}; }};
    const compare = (previous, next) => previous === next;
    const items = {MainNavBars() {}, LibItem() {}};
    const libStyles = {'library-content':'native-content', 'meta-items-container':'native-cards'};
    const profile = {auth:{user:{_id:'local'}}};
    const notifications = {items:{}};
    const hosted = {
        react:native, items, libStyles, memoized, compare,
        hooks:{useProfile:()=>profile, useNotifications:()=>notifications},
        router:{useNavigate:()=>()=>42, useLocation() {}},
    };
    const factories = {
        library(module, _, require) {
            /* ["library-content"] detailsVideosFirst: */
            const react = require('react');
            const {MainNavBars} = require('items');
            require('libStyles');
            const hooks = require('hooks');
            hooks.useProfile();
            hooks.useNotifications();
            module.exports = route => react.createElement(MainNavBars, {route}, 'native body');
        },
        card(module, _, require) {
            /* "LIBRARY_PLAY" detailsVideosFirst */
            const react = require('react');
            const component = _ => react.createElement('card', {options:['native'], optionOnSelect:() => {}});
            component.displayName = 'NativeCard';
            module.exports = require('memoized') ? react.memo(component, require('compare')) : component;
        },
        board(module, _, require) {
            /* ["board-content"] ["board-spotlight"] */
            const react = require('react');
            module.exports = () => react.createElement('div', {className:'board-content-fixture', onScroll:() => {}}, 'Featured Movies');
        },
    };
    const hook = {
        library(react, _, card, notices, css, user, nav, body) {
            assert.equal(react, native);
            assert.equal(card, items.LibItem);
            assert.equal(notices, notifications);
            assert.equal(css, libStyles);
            assert.equal(user, profile);
            assert.equal(nav.route, 'library');
            assert.equal(body, 'native body');
            return 'inline Ezra Library';
        },
        hasListRoute: () => false,
        menu: (options, handler) => [...options, handler()],
        home: (_, __, children) => children + ' then lists',
    };
    assert.equal(install(factories, hook), true);
    function load(key) {
        const module = {exports: {}};
        factories[key](module, module.exports, dependency => hosted[dependency]);
        return module.exports;
    }
    assert.equal(load('library')('library'), 'inline Ezra Library');
    assert.equal(load('library')('continue_watching').children[0], 'native body');
    const card = load('card');
    if (memoized) {
        assert.equal(card.$$typeof, Symbol.for('react.memo'));
        assert.equal(card.compare, compare, 'Keep the hosted memo comparison');
    }
    const render = memoized ? card.type : card;
    assert.equal(render.displayName, 'NativeCard');
    assert.deepEqual(render({optionOnSelect:()=> 'Add to list'}).props.options, ['native', 'Add to list']);
    assert.deepEqual(render({}).props.options, ['native']);
    assert.throws(() => render({optionOnSelect:()=> {throw new Error('menu-failure');}}), /menu-failure/);
    assert.deepEqual(render({}).props.options, ['native'], 'A failed render must not leak a menu handler');
    assert.equal(load('board')(), 'Featured Movies then lists');
    assert.equal(install({}, hook), false);
});

test('retries a timed-out list load, shares the retry, and preserves saved membership', async () => {
    let now = 100000, timerId = 0, recovered = false;
    const timers = new Map(), requests = [], handlers = new Map();
    const record = {version:1, revision:4, lists:[{id:'favorites',name:'Favorites',items:['tt1']}]};
    const profile = JSON.stringify({auth:{user:{_id:'fixture'}}});
    const window = {addEventListener() {}, dispatchEvent() {}};
    window.self = window.top = window;
    window.chrome = {webview:{addEventListener:(name, callback)=>handlers.set(name, callback),
        postMessage(raw) {
            const request = JSON.parse(raw).args[1];
            requests.push(request);
            if (recovered) queueMicrotask(() => handlers.get('message')({data:{args:
                ['fork-library-store-result',{requestId:request.requestId,record}]}}));
        }}};
    const context = {window, location:{origin:'https://web.stremio.com',hash:'#/library'},
        localStorage:{getItem:key => key === 'profile' ? profile : null},
        crypto:require('node:crypto').webcrypto,
        Date:class extends Date {static now() {return now;}},
        setTimeout(callback, delay) {timers.set(++timerId,{callback,delay}); return timerId;},
        clearTimeout:id=>timers.delete(id), Event:class {},
        document:{body:null,head:{append() {}},createElement:()=>({}),addEventListener() {}}};
    vm.runInNewContext(fs.readFileSync(path.join(assets,'fork-lists.js'),'utf8'), context);
    const api = window.__stremioForkLists;
    const initial = assert.rejects(api.exportLists(), /unavailable/);
    await new Promise(setImmediate);
    assert.equal(requests.length, 1);
    now += 5000;
    for (const {callback,delay} of [...timers.values()]) if (delay === 5000) callback();
    await initial;
    recovered = true;
    await assert.rejects(api.exportLists(), /unavailable/);
    assert.equal(requests.length, 1, 'Cooldown must prevent a retry loop');
    now += 5000;
    const [first, second] = await Promise.all([api.exportLists(), api.exportLists()]);
    assert.equal(requests.length, 2, 'Concurrent readers must share one retry');
    assert.deepEqual(JSON.parse(JSON.stringify(first)), JSON.parse(JSON.stringify(second)));
    assert.deepEqual(Array.from(first.lists.find(list=>list.id === 'favorites').items), ['tt1']);
    await api.exportLists();
    assert.equal(requests.length, 2, 'Keep the successfully recovered record cached');
});

test('keeps saved list membership and honors manual Anime/Live Action moves', () => {
    const lists = decodeLists({version:1, lists:[{id:'favorites', name:'Favorites', items:['kitsu:4']}]});
    const titles = new Map([['kitsu:4', {_id:'kitsu:4',type:'series'}], ['tt1',{_id:'tt1',type:'movie'}]]);
    assert.equal(classifyLists(lists, titles, null).categories.get('kitsu:4'), 'anime');
    moveTitles(lists, ['kitsu:4'], 'live-action');
    assert.equal(classifyLists(lists, titles, null).categories.get('kitsu:4'), 'live-action');
    const imported = previewListImport(lists, {version:1, lists:[{id:'favorites', name:'Favorites', items:['tt1']}]});
    assert.deepEqual(imported.lists.find(list => list.id === 'favorites').items, ['kitsu:4','tt1']);
});

test('restores a renamed list by ID before considering a matching name', () => {
    const lists = decodeLists({version:1, lists:[
        {id:'other-id', name:'Weekend', items:['tt1']},
        {id:'same-id', name:'Renamed', items:['tt2'], home:false}
    ]});
    const backup = {version:1, lists:[{id:'same-id', name:'Weekend', items:['tt3']}]};
    const restored = previewListImport(lists, backup);
    assert.deepEqual(restored.lists.find(list => list.id === 'other-id').items, ['tt1']);
    assert.deepEqual(restored.lists.find(list => list.id === 'same-id'), {
        id:'same-id', name:'Renamed', items:['tt2','tt3'], home:false
    });
    assert.deepEqual(restored.rows, [{name:'Renamed', action:'Merge', added:1}]);
});

test('restore keeps distinct lists when an old name was reused', () => {
    const current = decodeLists({version:1, lists:[{id:'first',name:'Weekend',items:['tt1']}]});
    const first = {id:'first',name:'Favorites',items:['tt1','tt2']};
    const second = {id:'second',name:'Weekend',items:['tt3']};
    for (const lists of [[first,second], [second,first]]) {
        const result = previewListImport(current, {version:1,lists}).lists;
        assert.deepEqual(result.find(list => list.id === 'first').items, ['tt1','tt2']);
        assert.deepEqual(result.find(list => list.id === 'second'),
            {id:'second',name:'Weekend (2)',home:true,items:['tt3']});
        const repeated = previewListImport(result, {version:1,lists});
        assert.deepEqual(repeated.lists, result);
        assert.deepEqual(repeated.rows, []);
    }
});

test('a first restore honors Home visibility and list order, including preferences-only backups', () => {
    const current = decodeLists(null);
    const hidden = [...current].reverse().map(list => ({...list,home:false}));
    const preferences = previewListImport(current, {version:1,lists:hidden});
    assert.equal(preferences.preferencesChanged, true);
    assert.deepEqual(preferences.rows, []);
    assert.deepEqual(preferences.lists, hidden);

    const custom = {id:'favorites',name:'Favorites',items:['tt1'],home:true};
    const lists = [custom,...hidden];
    const restored = previewListImport(current, {version:1,lists});
    assert.deepEqual(restored.lists, lists);
    const customized = current.map(list => ({...list,home:true}));
    const merged = previewListImport(customized, {version:1,lists});
    assert.equal(merged.preferencesChanged, false);
    assert.deepEqual(merged.lists, [...customized,custom]);
});

test('only the requested playback shortcuts reach the player', () => {
    const sent = [];
    let down;
    const window = {chrome:{webview:{postMessage: value => sent.push(JSON.parse(value).args)}},
        addEventListener: (_, handler) => { down = handler; }};
    window.top = window;
    const location = {origin:'https://web.stremio.com', hash:'#/player/a'};
    let modal = false;
    const document = {querySelector:() => modal};
    vm.runInNewContext(fs.readFileSync(path.join(assets, 'playback_shortcuts.js'), 'utf8'), {window,location,document});
    const key = (code, more = {}) => down({code, ctrlKey:true, target:{},
        preventDefault() {}, stopImmediatePropagation() {}, ...more});
    key('KeyB');
    key('KeyC',{shiftKey:true});
    for(let i=1;i<=8;i++) key('Digit'+i);
    key('KeyF',{shiftKey:true});
    key('Digit7',{repeat:true});
    key('KeyB',{target:{closest:()=>true}});
    for (const code of ['KeyJ','KeyK','KeyL','Space']) key(code,{ctrlKey:false});
    key('Space',{ctrlKey:false,repeat:true});
    key('Space',{ctrlKey:false,shiftKey:true});
    key('Space',{ctrlKey:false,isComposing:true});
    key('Space',{ctrlKey:false,target:{closest:()=>({matches:()=>false})}});
    key('KeyK',{ctrlKey:false,repeat:true});
    key('KeyK',{ctrlKey:false,shiftKey:true});
    key('KeyL',{ctrlKey:false,target:{closest:()=>true}});
    modal = true;
    key('KeyJ',{ctrlKey:false});
    key('Space',{ctrlKey:false});
    modal = false;
    location.hash='#/library';
    key('KeyB');
    key('KeyL',{ctrlKey:false});
    key('Space',{ctrlKey:false});
    assert.deepEqual(sent, ['blur','detect','shader-1','shader-2','shader-3','shader-4',
        'shader-5','shader-6','shader-7','clear','seek-back-10','toggle-pause','seek-forward-10',
        'toggle-pause','toggle-pause']
        .map(action => ['ezra-playback',action]));
});
