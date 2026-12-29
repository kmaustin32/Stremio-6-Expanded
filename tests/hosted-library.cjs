// Exercise the real public WebUI in a fresh browser with dummy data and an in-memory native bridge.
// This test does not use a real account, saved profile, private stream, or streaming provider.
const {chromium} = require('playwright');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const assets = path.join(__dirname, '../src/stremio_app/ezra_assets/');
const manifest = fs.readFileSync(path.join(__dirname, '../Cargo.toml'), 'utf8');
const shellVersion = manifest.match(/^version\s*=\s*"([^"]+)"/m)[1];
const injected = ['next_episode.js','fork-lists.js','library_adapter.js','episode_artwork.js','artwork.js','playback_shortcuts.js']
    .map(name => fs.readFileSync(path.join(assets, name), 'utf8')).join('\n');

(async () => {
    const browser = await chromium.launch({headless:true,
        executablePath:[process.env.STREMIO_TEST_BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(file=>file && fs.existsSync(file))});
    try {
        const page = await browser.newPage();
        page.setDefaultTimeout(15000);
        // A hosted event announcement can cover the first navigation click in a fresh profile.
        await page.addLocatorHandler(page.locator('.modals-container [class*="event-modal-"]'), async () => {
            await page.keyboard.press('Escape');
        });
        const pageErrors = [];
        page.on('pageerror', error => pageErrors.push(error.message));
        const metadataCalls = [];
        await page.route(/^https:\/\/v3-cinemeta\.strem\.io\/meta\/(movie\/tt10[14]|series\/tt103)\.json$/, async route => {
            const id = /tt\d+/.exec(route.request().url())[0];
            metadataCalls.push(id);
            const meta = {
                tt101:{imdbRating:'8.7', releaseInfo:'2022', released:'2022-10-12T00:00:00Z'},
                tt104:{imdbRating:'8.7', releaseInfo:'2019'},
            }[id];
            await route.fulfill({status:meta ? 200 : 404, headers:{'Access-Control-Allow-Origin':'*'}, json:{meta}});
        });
        await page.route('https://kitsu.app/api/edge/anime/2?*', async route => {
            metadataCalls.push('kitsu:2');
            await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},
                json:{data:{attributes:{averageRating:'93.21',startDate:'2022-02-10'}}}});
        });
        await page.route('https://library-art.test/**', route => route.fulfill(route.request().url().includes('broken')
            ? {status:404,body:'missing'} : {contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="150"><rect width="100" height="150" fill="#7272c2"/></svg>'}));
        const findFixtureIds = `(window.webpackChunkstremio ||= []).push([['fixture-ids'], {}, require => {
            const candidates = Object.entries(require.m);
            window.fixtureLibraryId = candidates.find(([,f]) => f.toString().includes('["library-content"]') &&
                f.toString().includes('.useNotifications') && f.toString().includes('detailsVideosFirst:'))?.[0];
        }]);`;
        await page.addInitScript({content: 'window.fixtureShellVersion=' + JSON.stringify(shellVersion) + ';window.chrome ||= {}; window.chrome.webview = new EventTarget();\n' +
            findFixtureIds + '\n' + injected + '\n' + String.raw`
            window.chrome ||= {};
            const bridge = window.chrome.webview;
            window.qt = {webChannelTransport: {send: value => bridge.postMessage(value)}};
            const deliver = value => {
                const message = {data: JSON.stringify(value)};
                window.qt.webChannelTransport.onmessage?.(message);
                bridge.dispatchEvent(new MessageEvent('message', message));
            };
            let saved = {version:1, revision:0, lists:[{id:'favorites',name:'Favorites',items:['tt101']}]};
            bridge.postMessage = raw => {
                const v = JSON.parse(raw);
                if (v.args?.[0] === 'fork-library-store') {
                    const req = v.args[1];
                    if (req.action === 'save') saved = {...saved, revision:saved.revision+1, lists:req.lists};
                    queueMicrotask(() => deliver({id:1,type:1,object:'transport',
                        args:['fork-library-store-result',{requestId:req.requestId,record:saved}]}));
                }
                if (v.id === 0) queueMicrotask(() => deliver({id:0,type:3,object:'transport',data:{transport:{
                    properties:[[],['','shellVersion','',window.fixtureShellVersion]],signals:[],methods:[['onEvent','']],
                }}}));
            };
            const profile = {auth:{user:{_id:'fixture',email:'local@example.invalid'}},settings:{}};
            const movies = [
                {_id:'tt101',name:'Alpha',type:'movie',posterShape:'poster',watched:true,removed:false,temp:false,
                    poster:'https://library-art.test/broken.svg',background:'https://library-art.test/background.svg',
                    state:{timesWatched:2},deepLinks:{metaDetailsStreams:'stremio:///detail/movie/tt101/tt101'}},
                {_id:'kitsu:2',name:'Anime Two',type:'series',posterShape:'poster',watched:false,removed:false,temp:false,
                    background:'https://library-art.test/background.svg',
                    state:{timesWatched:0},deepLinks:{metaDetailsVideos:'stremio:///detail/series/kitsu%3A2'}},
                {_id:'tt103',name:'Zeta',type:'series',posterShape:'poster',watched:false,removed:false,temp:false,
                    state:{timesWatched:0},deepLinks:{metaDetailsVideos:'stremio:///detail/series/tt103'}},
            ];
            const savedOnly = {_id:'tt104',name:'Beta Movie',type:'movie',posterShape:'poster',
                poster:'https://library-art.test/broken.svg',background:'https://library-art.test/recent.svg',
                removed:false,temp:false,state:{timesWatched:0}};
            function seed() {
                localStorage.setItem('profile', JSON.stringify(profile));
                localStorage.setItem('stremio-fork-anime-imdb-index-v1', JSON.stringify({fetchedAt:Date.now(),ids:['tt99999999']}));
                if (window.fixtureSkipLibraryRecords) return;
                localStorage.setItem('library', JSON.stringify({uid:'fixture',
                    items:Object.fromEntries(movies.map(item=>[item._id,item]))}));
                localStorage.setItem('library_recent', JSON.stringify({uid:'fixture',items:{tt104:savedOnly}}));
            }
            (window.webpackChunkstremio ||= []).push([['fixture-layer'],{}, require => {
                for (const [id,factory] of Object.entries(require.m)) {
                    const source = factory.toString();
                    if (id === window.fixtureLibraryId)
                        require.m[id] = function (mod, exp, load) {
                            factory(mod, exp, new Proxy(load, {apply(target,owner,args) {
                                const lib = Reflect.apply(target,owner,args);
                                return typeof lib?.useProfile === 'function' && typeof lib?.useNotifications === 'function'
                                    ? {...lib, useProfile:()=>{seed();return profile;}, useNotifications:()=>({items:{}})}
                                    : lib;
                            }}));
                        };
                    if (source.includes('model:"LibraryWithFilters"') && source.includes('LoadNextPage'))
                        require.m[id] = mod => {
                            mod.exports = () => {
                                const selected = {type:'all',request:{page:1}};
                                const deepLinks = {library:'stremio:///library'};
                                const types = [{type:null,selected:true,deepLinks},
                                    {type:'movie',selected:false,deepLinks:{library:'stremio:///library/movie'}}];
                                const sorts = [{sort:'lastwatched',selected:true,deepLinks:{library:'stremio:///library?sort=lastwatched'}}];
                                return [{selected,selectable:{types,sorts,nextPage:null},catalog:movies},()=>{}];
                            };
                        };
                }
            }]);
        `});
        await page.goto('https://web.stremio.com/#/library');
        await page.waitForFunction(() => window.__stremioForkCustomListsPatched === true, {}, {timeout:12000});
        const toolbar = page.locator('[data-fork-library-toolbar]');
        await toolbar.waitFor({timeout:15000});
        await page.waitForFunction(() => window.__stremioExpandedArtwork === true);
        await page.waitForFunction(() => [...document.querySelectorAll('img')].filter(image =>
            image.src === 'https://library-art.test/background.svg' && image.complete && image.naturalWidth > 0).length >= 2);
        const createList = toolbar.getByRole('button',{name:'Create list',exact:true});
        await page.keyboard.press('Tab');
        await createList.focus();
        assert.ok(await createList.evaluate(button => {
            const style = getComputedStyle(button);
            return button.matches(':focus-visible') && style.outlineStyle === 'solid' &&
                parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) <= 0;
        }), 'The Library toolbar keeps its keyboard focus outline inside the button');
        assert.equal(await page.getByRole('button',{name:'Lists',exact:true}).count(),0);
        await toolbar.getByText('Anime',{exact:true}).click();
        await page.waitForURL('**/*forkList=anime*');
        await page.getByText('Anime Two',{exact:true}).waitFor();
        await page.getByText('Zeta',{exact:true}).waitFor({state:'detached'});
        await toolbar.getByText('Live Action',{exact:true}).click();
        const recent = page.locator('[class*="meta-item-container-"]').filter({hasText:'Beta Movie'}).last();
        await recent.locator('img[src="https://library-art.test/recent.svg"]').waitFor();
        const listChips = toolbar.locator('[class*="chips-"]').first();
        await listChips.getByText('All',{exact:true}).click();
        await page.waitForURL('**/*forkList=all*');
        const alpha = page.locator('[class*="meta-item-container-"]').filter({hasText:'Alpha'}).last();
        await alpha.hover();
        await alpha.locator('[class*="menu-label-container-"]').click();
        await page.getByText('Move to Anime',{exact:true}).waitFor();
        await page.getByText('Add to list',{exact:true}).click();
        let single = page.getByRole('dialog',{name:'Add to list'});
        await single.getByRole('checkbox',{name:'Favorites',exact:true}).check();
        await single.getByRole('button',{name:'Add',exact:true}).click();
        await single.waitFor({state:'hidden'});
        await toolbar.locator('.fork-library-custom').click();
        await page.getByText('Favorites',{exact:true}).click();
        await page.waitForURL('**/*forkList=favorites*');
        await alpha.hover();
        await alpha.locator('[class*="menu-label-container-"]').click();
        await page.getByText('Remove from this list',{exact:true}).click();
        await page.getByText('This list is empty.',{exact:true}).waitFor();
        await listChips.getByText('All',{exact:true}).click();
        await page.waitForURL('**/*forkList=all*');
        await alpha.hover();
        await alpha.locator('[class*="menu-label-container-"]').click();
        await page.getByText('Move to Anime',{exact:true}).click();
        await listChips.getByText('Anime',{exact:true}).click();
        await page.waitForURL('**/*forkList=anime*');
        await page.getByText('Alpha',{exact:true}).waitFor();
        await page.getByText('Anime Two',{exact:true}).waitFor();
        await toolbar.locator('.fork-library-type').click();
        await page.getByText(/^Movies?$/).click();
        await page.waitForURL(url=>url.hash.startsWith('#/library/movie?'));
        await page.getByText('Alpha',{exact:true}).waitFor();
        await page.getByText('Anime Two',{exact:true}).waitFor({state:'detached'});
        await toolbar.locator('.fork-library-type').click();
        await page.locator('[class*="option-"][class*="button-container-"]').filter({hasText:/^All$/}).click();
        await page.waitForURL(url=>url.hash.startsWith('#/library?'));
        await page.getByText('Anime Two',{exact:true}).waitFor();
        await toolbar.locator('.fork-library-sort').click();
        await page.getByText('Z–A',{exact:true}).click();
        await page.waitForURL('**/*sort=namereverse*');
        await page.waitForFunction(() => {
            const cards = [...document.querySelectorAll('[class*="meta-item-container-"]')];
            return cards[0]?.textContent.includes('Anime Two') && cards[1]?.textContent.includes('Alpha');
        });
        const sortedCards = await page.locator('[class*="meta-item-container-"]').allTextContents();
        assert.ok(sortedCards[0].includes('Anime Two') && sortedCards[1].includes('Alpha'), sortedCards);
        assert.deepEqual(metadataCalls, [], 'Existing sorts must not fetch title metadata');
        const sortMenu = toolbar.locator('.fork-library-sort');
        const cardSelector = '[class*="meta-item-container-"]';
        const assertOrder = expected => page.waitForFunction(({selector, titles}) => {
            const cards = [...document.querySelectorAll(selector)];
            return cards.length === titles.length && titles.every((name, index) => cards[index].textContent.includes(name));
        }, {selector:cardSelector, titles:expected});
        const chooseOrder = async (label, value) => {
            await sortMenu.click();
            await page.getByText(label,{exact:true}).click();
            await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).get('forkSort') === value);
        };
        await sortMenu.click();
        const orderOptions = page.locator('[class*="option-"][class*="button-container-"]');
        const orderLabels = await orderOptions.allTextContents();
        assert.deepEqual(orderLabels, ['A–Z', 'Z–A', 'Last Watched', 'Highest Rated', 'Newest', 'Oldest', 'Watched', 'Not Watched']);
        await page.keyboard.press('Tab');
        for (const [option, start] of [[orderOptions.first(), true], [orderOptions.last(), false]]) {
            await option.focus();
            assert.ok(await option.evaluate((item, start) => {
                const menu = getComputedStyle(item.parentElement), style = getComputedStyle(item);
                const corners = start ? ['borderStartStartRadius','borderStartEndRadius'] :
                    ['borderEndStartRadius','borderEndEndRadius'];
                return item.matches(':focus-visible') && style.outlineStyle === 'solid' &&
                    corners.every(corner => parseFloat(menu[corner]) > 0 && menu[corner] === style[corner]);
            }, start), 'The first and last focus outlines follow the dropdown corners');
        }
        await page.getByText('Highest Rated',{exact:true}).click();
        await page.waitForURL(url => url.hash.includes('forkSort=highest-rated') && url.hash.includes('forkList=anime'));
        await assertOrder(['Anime Two', 'Alpha']);
        await chooseOrder('Newest', 'newest');
        await assertOrder(['Alpha', 'Anime Two']);
        await chooseOrder('Oldest', 'oldest');
        await assertOrder(['Anime Two', 'Alpha']);
        assert.deepEqual(metadataCalls.slice().sort(), ['kitsu:2', 'tt101'], 'Changing sort reuses metadata from the selected list');
        await toolbar.locator('.fork-library-type').click();
        await page.getByText(/^Movies?$/).click();
        await page.waitForURL(url => url.hash.startsWith('#/library/movie?') && url.hash.includes('forkSort=oldest'));
        await assertOrder(['Alpha']);
        await toolbar.locator('.fork-library-type').click();
        await page.locator('[class*="option-"][class*="button-container-"]').filter({hasText:/^All$/}).click();
        await page.waitForURL(url => url.hash.startsWith('#/library?'));
        await assertOrder(['Anime Two', 'Alpha']);
        await listChips.getByText('All',{exact:true}).click();
        await page.waitForURL('**/*forkList=all*');
        await assertOrder(['Beta Movie', 'Anime Two', 'Alpha', 'Zeta']);
        await chooseOrder('Highest Rated', 'highest-rated');
        await assertOrder(['Anime Two', 'Alpha', 'Beta Movie', 'Zeta']);
        await chooseOrder('Newest', 'newest');
        await assertOrder(['Alpha', 'Anime Two', 'Beta Movie', 'Zeta']);
        assert.deepEqual(metadataCalls.slice().sort(), ['kitsu:2', 'tt101', 'tt103', 'tt104']);
        await alpha.locator('a').first().click({modifiers:['Control']});
        const zeta = page.locator('[class*="meta-item-container-"]').filter({hasText:'Zeta'}).last();
        await zeta.locator('a').first().click({modifiers:['Control']});
        const selectedPosters = page.locator('[data-fork-list-selected] [class*="poster-container-"]');
        await selectedPosters.last().waitFor();
        assert.deepEqual(await selectedPosters.evaluateAll(posters => posters.map(poster => {
            const style = getComputedStyle(poster);
            return [style.outlineStyle,style.outlineWidth,style.outlineOffset];
        })), [['solid','3px','-3px'],['solid','3px','-3px']]);
        await toolbar.getByRole('button',{name:'Add to list (2)',exact:true}).click({timeout:5000});
        const add = page.getByRole('dialog',{name:'Add to list'});
        await add.getByRole('checkbox',{name:'Favorites',exact:true}).check();
        await add.getByRole('button',{name:'Add',exact:true}).click();
        await add.waitFor({state:'hidden'});
        await toolbar.locator('.fork-library-sort').click();
        await page.getByText('Not Watched',{exact:true}).click();
        await page.waitForURL('**/*sort=notwatched*');
        await page.getByText('Alpha',{exact:true}).waitFor({state:'detached'});
        await toolbar.getByRole('button',{name:'Create list',exact:true}).click();
        const dialog = page.getByRole('dialog',{name:'Create list'});
        await dialog.getByRole('textbox',{name:'List name'}).fill('Weekend');
        await dialog.getByRole('button',{name:'Create',exact:true}).click();
        await page.waitForURL(url => /^[\da-f-]{36}$/i.test(new URLSearchParams(url.hash.split('?')[1]).get('forkList')));
        await toolbar.getByRole('button',{name:'Back up lists',exact:true}).click();
        const backup = page.getByRole('dialog',{name:'Back up and restore lists'});
        const [download] = await Promise.all([
            page.waitForEvent('download'),
            backup.getByRole('button',{name:'Export lists'}).click(),
        ]);
        assert.match(download.suggestedFilename(), /^Stremio-Expanded-Library-\d{4}-\d{2}-\d{2}\.json$/);
        const exported = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
        assert.deepEqual(Object.keys(exported).sort(), ['format','lists','version']);
        assert.ok(exported.lists.find(list => list.id === 'anime').items.includes('tt101'));
        assert.ok(exported.lists.some(list => list.name === 'Weekend'));
        const category = id => page.evaluate(id => window.__stremioForkLists.playbackCategory(id, 'movie'), id);
        assert.equal(await category('tt101'), 'anime', 'Manual Library assignment takes precedence');
        assert.equal(await category('tt99999999'), 'anime', 'The cached anime index identifies IMDb titles');
        assert.equal(await category('unknown:12'), null, 'Unknown providers use the fallback preset');
        const source = backup.locator('input[type=file]');
        const upload = data => source.setInputFiles({
            name:'restore.json', mimeType:'application/json', buffer:Buffer.from(JSON.stringify(data)),
        });
        await upload({format:'wrong',lists:[]});
        await backup.getByRole('alert').getByText('Choose a Stremio 6 Expanded Library backup.').waitFor();
        await upload({...exported, lists:[
            {id:'live-action',name:'Live Action',items:['tt101']},
            {id:'portable-example',name:'From another PC',items:['tt103'],home:false},
        ]});
        await backup.getByText('Add From another PC', {exact:false}).waitFor();
        await backup.getByText('Kept 1 conflicting manual category choices on this device.').waitFor();
        assert.ok(!(await page.evaluate(() => window.__stremioForkLists.exportLists())).lists
            .some(list => list.id === 'portable-example'), 'Preview must not change the Library');
        await backup.getByRole('button',{name:'Restore lists'}).click();
        await backup.getByText('Library lists restored.').waitFor();
        const restored = await page.evaluate(() => window.__stremioForkLists.exportLists());
        assert.deepEqual(restored.lists.find(list => list.id === 'portable-example').items,['tt103']);
        assert.ok(restored.lists.find(list => list.id === 'anime').items.includes('tt101'));
        assert.ok(restored.lists.some(list => list.name === 'Weekend'));
        await backup.getByRole('button',{name:'Done'}).click();
        await page.waitForFunction(() => JSON.parse(localStorage.getItem('stremio-expanded-title-metadata-v1') ?? '[]').length === 3);
        const cachedRequests = metadataCalls.filter(id => id !== 'tt103').length;
        await page.evaluate(() => {location.hash = '#/library?forkSort=newest&forkList=all';});
        await page.waitForURL('**/*forkSort=newest*');
        await page.evaluate(() => {
            // The fixture's minimal account object is not a real stored Stremio profile.
            localStorage.removeItem('profile');
            localStorage.removeItem('library');
            localStorage.removeItem('library_recent');
            location.reload();
        });
        await toolbar.waitFor();
        await assertOrder(['Alpha', 'Anime Two', 'Beta Movie', 'Zeta']);
        assert.equal(metadataCalls.filter(id => id !== 'tt103').length, cachedRequests, 'Reloading the Library uses the saved title metadata');
        const beforeFallback = await page.evaluate(() => window.__stremioForkLists.exportLists());
        await page.evaluate(() => {
            window.fixtureSkipLibraryRecords = true;
            localStorage.removeItem('library');
            localStorage.removeItem('library_recent');
        });
        await page.getByText('Showing the standard Library while saved title information is unavailable.').waitFor();
        await page.getByText('Alpha',{exact:true}).waitFor();
        assert.deepEqual(await page.evaluate(() => window.__stremioForkLists.exportLists()), beforeFallback);
        assert.equal(await page.evaluate(() => window.__stremioForkLists.library(
            {}, null, null, null, {}, {auth:{user:{_id:'fixture'}}}, {route:'library'},
            {props:{children:'a future Library layout'}})), null);
        await page.getByText('Custom lists are temporarily unavailable', {exact:false}).waitFor();
        assert.deepEqual(await page.evaluate(() => window.__stremioForkLists.exportLists()), beforeFallback);
        assert.deepEqual(pageErrors, [], 'The hosted Library must render without uncaught errors');
        console.log('PASS: hosted Library menus, rating and release sorts, watched filters, export and restore.');
    } catch (error) {
        console.error(error);
        process.exitCode = 1;
    } finally {
        await browser.close();
    }
})();
