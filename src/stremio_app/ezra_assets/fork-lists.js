(() => {
    'use strict';
    const storagePrefix = 'stremio-fork-custom-lists:';
    const changeEvent = 'stremio-fork-lists-changed';
    const indexKey = 'stremio-fork-anime-imdb-index-v1';
    const indexUrl = 'https://raw.githubusercontent.com/Fribb/anime-lists/master/indices/imdb_index.json';
    const indexLifetime = 24 * 60 * 60 * 1000;
    const titleCacheKey = 'stremio-expanded-title-metadata-v1';
    const titleCacheLifetime = 7 * indexLifetime;
    const titleCacheLimit = 2000;
    const defaults = [
        {id: 'anime', name: 'Anime', items: []},
        {id: 'live-action', name: 'Live Action', items: []}
    ];
    const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const accountId = profile => {
        const id = profile?.auth?.user?._id ?? profile?.auth?.user?.id;
        return typeof id === 'string' && id ? id : null;
    };
    const storageKey = uid => storagePrefix + encodeURIComponent(uid);
    const newDefaults = () => defaults.map(list => ({...list, items: []}));
    const categoryIds = new Set(defaults.map(list => list.id));
    const reservedListIds = new Set(['all', 'most-watched', 'watched', 'not-watched']);
    // Keep the dash ASCII-escaped in the script embedded by the Windows compiler.
    const sortLabels = new Map([['name', 'A\u2013Z'], ['namereverse', 'Z\u2013A'], ['lastwatched', 'Last Watched'],
        ['highest-rated', 'Highest Rated'], ['newest', 'Newest'], ['oldest', 'Oldest'],
        ['watched', 'Watched'], ['notwatched', 'Not Watched']]);
    const metadataSorts = new Set(['highest-rated', 'newest', 'oldest']);

    function ratingValue(value, maximum = 10) {
        if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value.trim()))) return null;
        const rating = Number(value);
        return Number.isFinite(rating) && rating >= 0 && rating <= maximum ? rating / (maximum / 10) : null;
    }

    function releaseDateValue(value) {
        if (typeof value !== 'string') return null;
        const match = /^\d{4}-\d{2}-\d{2}(?:$|T)/.exec(value);
        if (!match) return null;
        const date = match[0].slice(0, 10);
        const time = Date.parse(date);
        return Number.isFinite(time) && new Date(time).toISOString().startsWith(date) ? Number(date.replaceAll('-', '')) : null;
    }

    function titleMetadata(item) {
        const dates = [item?.releaseDate, item?.released, item?.releaseInfo].map(releaseDateValue).filter(date => date !== null);
        // Cinemeta's general "released" can refer to a later regional premiere.
        const yearPattern = /^(\d{4})(?:\s*[-~\u2013\u2014]|$)/;
        const year = (yearPattern.exec(item?.releaseInfo) ?? yearPattern.exec(item?.year))?.[1];
        const releaseDate = year ? dates.find(date => Math.floor(date / 10000) === Number(year)) ?? Number(year) * 10000
            : dates[0] ?? null;
        return {rating: ratingValue(item?.imdbRating), releaseDate};
    }

    function titleMetadataUrl({_id, type}) {
        const kitsu = /^kitsu:(\d+)$/.exec(_id);
        if (kitsu) return 'https://kitsu.app/api/edge/anime/' + kitsu[1] + '?fields%5Banime%5D=averageRating,startDate';
        if (/^tt\d+$/.test(_id) && ['movie', 'series', 'anime'].includes(type))
            return 'https://v3-cinemeta.strem.io/meta/' + (type === 'movie' ? type : 'series') + '/' + _id + '.json';
        return null;
    }

    function compareMetadata(a, b, sort) {
        const rating = sort === 'highest-rated';
        const left = rating ? a?.rating : a?.releaseDate;
        const right = rating ? b?.rating : b?.releaseDate;
        if (left == null || right == null) return Number(left == null) - Number(right == null);
        if (left === right) return 0;
        if (rating) return right - left;
        const direction = sort === 'oldest' ? 1 : -1;
        const leftYear = Math.floor(left / 10000), rightYear = Math.floor(right / 10000);
        // A known year remains useful. Place year-only titles after exact dates within that year.
        return direction * (leftYear - rightYear) ||
            Number(left % 10000 === 0) - Number(right % 10000 === 0) || direction * (left - right);
    }

    function createTitleLookup(fetcher, storage, now = Date.now) {
        const entries = new Map();
        const stored = new Map();
        const waiting = [];
        let active = 0, saveTimer;
        const publicTitleUrl = /^https:\/\/(?:v3-cinemeta\.strem\.io\/meta\/(?:movie|series)\/tt\d+\.json|kitsu\.app\/api\/edge\/anime\/\d+\?fields%5Banime%5D=averageRating,startDate)$/;
        try {
            const raw = storage?.getItem(titleCacheKey);
            const rows = raw?.length <= 512000 ? parse(raw) : null;
            for (const row of Array.isArray(rows) ? rows.slice(-titleCacheLimit) : []) {
                if (!Array.isArray(row)) continue;
                const [url, rating, releaseDate, expires] = row;
                if (typeof url !== 'string' || !publicTitleUrl.test(url) || !Number.isFinite(expires) ||
                    expires <= now() || expires > now() + titleCacheLifetime ||
                    (rating !== null && (typeof rating !== 'number' || ratingValue(rating) === null)) ||
                    (releaseDate !== null && (!Number.isInteger(releaseDate) || releaseDate < 10000000 || releaseDate > 99991231)) ||
                    (rating === null && releaseDate === null)) continue;
                const value = {rating, releaseDate};
                entries.set(url, {value, expires, request:Promise.resolve()});
                stored.set(url, row);
            }
        } catch { /* Keep sorting available without storage. */ }
        function flush() {
            if (saveTimer === undefined) return;
            clearTimeout(saveTimer);
            saveTimer = undefined;
            try {storage.setItem(titleCacheKey, JSON.stringify([...stored.values()]));}
            catch { /* The in-memory results are still available. */ }
        }
        function remember(url, {value, expires}) {
            if (!storage || !publicTitleUrl.test(url) || (value.rating === null && value.releaseDate === null)) return;
            stored.delete(url);
            stored.set(url, [url, value.rating, value.releaseDate, expires]);
            if (stored.size > titleCacheLimit) stored.delete(stored.keys().next().value);
            saveTimer ??= setTimeout(flush, 500);
        }
        const start = () => {
            if (active >= 4 || !waiting.length) return;
            active++;
            waiting.shift()().finally(() => {active--; start();});
        };
        return {
            flush,
            read(url) {
                return entries.get(url)?.value;
            },
            needsLoad(url) {
                const expires = entries.get(url)?.expires;
                return expires === undefined || expires === Infinity || expires <= now();
            },
            load(url) {
                const cached = entries.get(url);
                if (cached?.expires > now()) return cached.request;
                const entry = {value: null, expires: Infinity};
                entry.request = new Promise(resolve => {
                    waiting.push(async () => {
                        try {
                            const response = await fetcher(url, {credentials: 'omit', referrerPolicy: 'no-referrer',
                                signal: AbortSignal.timeout(6000)});
                            if (!response.ok) throw new Error('Title metadata unavailable');
                            const data = await response.json();
                            const kitsu = data?.data?.attributes;
                            entry.value = kitsu ? {rating: ratingValue(kitsu.averageRating, 100),
                                releaseDate: releaseDateValue(kitsu.startDate)} : titleMetadata(data?.meta);
                            entry.expires = now() + titleCacheLifetime;
                            remember(url, entry);
                        } catch {
                            entry.expires = now() + 120000;
                        } finally {
                            resolve();
                        }
                    });
                });
                entries.set(url, entry);
                start();
                return entry.request;
            }
        };
    }

    let titleLookup;
    function useTitleMetadata(React, requestKey) {
        const [, refresh] = React.useState(0);
        const [pendingKey, setPendingKey] = React.useState(null);
        if (requestKey !== '[]' && !titleLookup) {
            let storage;
            try {storage = window.localStorage;} catch { /* Keep the cache in memory. */ }
            titleLookup = createTitleLookup(window.fetch.bind(window), storage);
        }
        React.useEffect(() => {
            if (requestKey === '[]') return;
            const urls = JSON.parse(requestKey).filter(url => titleLookup.needsLoad(url));
            if (!urls.length) {setPendingKey(null); return;}
            setPendingKey(requestKey);
            let current = true, frame = 0;
            async function load() {
                while (current && urls.length) {
                    await titleLookup.load(urls.pop());
                    if (current && !frame) frame = requestAnimationFrame(() => {frame = 0; refresh(count => count + 1);});
                }
            }
            const workers = Array.from({length: Math.min(4, urls.length)}, load);
            void Promise.all(workers).then(() => {if (current) setPendingKey(null);});
            return () => {
                current = false;
                if (frame) cancelAnimationFrame(frame);
            };
        }, [requestKey]);
        return {lookup: titleLookup, loading: pendingKey === requestKey};
    }

    function decodeLists(raw) {
        if (raw === null) return newDefaults();
        const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (data?.version !== 1 || !Array.isArray(data.lists)) throw new Error('Saved lists could not be read.');
        const ids = new Set();
        const lists = data.lists.map(list => {
            if (!object(list) || typeof list.id !== 'string' || !/^[a-z0-9-]+$/.test(list.id) ||
                ids.has(list.id) || typeof list.name !== 'string' || !list.name.trim() ||
                !Array.isArray(list.items) || !list.items.every(id => typeof id === 'string' && id))
                throw new Error('Saved lists could not be read.');
            ids.add(list.id);
            return {...list, items: [...new Set(list.items)]};
        });
        for (const [index, list] of newDefaults().entries()) {
            if (!ids.has(list.id)) lists.splice(index, 0, list);
        }
        return lists;
    }

    function previewListImport(current, saved) {
        const incoming = decodeLists(saved);
        const result = current.map(list => ({...list, items: [...list.items]}));
        const restorePreferences = current.length === defaults.length && current.every((list, index) =>
            list.id === defaults[index].id && list.name === defaults[index].name &&
            list.home === undefined && list.items.length === 0);
        const incomingIds = new Set(incoming.map(list => list.id));
        const matched = new Set();
        const names = new Set(result.map(list => list.name.trim().toLowerCase()));
        const rows = [];
        let conflicts = 0;
        for (const list of incoming) {
            if (reservedListIds.has(list.id)) throw new Error('A list ID is reserved.');
            if (!categoryIds.has(list.id) && list.name.trim().length > 60) throw new Error('A list name is too long.');
            let target = result.find(item => item.id === list.id);
            if (!target && !categoryIds.has(list.id)) {
                const name = list.name.trim().toLowerCase();
                // Reserve exact-ID matches across the whole backup, including entries processed later.
                target = result.find(item => !incomingIds.has(item.id) && !matched.has(item.id) &&
                    !categoryIds.has(item.id) && item.name.trim().toLowerCase() === name);
            }
            const members = new Set(target?.items ?? []);
            const otherCategory = categoryIds.has(list.id) && result.find(item => item.id !== list.id && categoryIds.has(item.id));
            const conflicting = new Set(otherCategory?.items ?? []);
            let added = 0;
            for (const id of list.items) {
                if (conflicting.has(id)) { conflicts++; continue; }
                if (members.has(id)) continue;
                members.add(id);
                added++;
            }
            let name = target?.name ?? list.name.trim();
            if (target) {
                target.items = [...members];
                matched.add(target.id);
                if (restorePreferences && typeof list.home === 'boolean') target.home = list.home;
            } else {
                const base = name;
                for (let count = 2; names.has(name.toLowerCase()); count++) {
                    const suffix = ' (' + count + ')';
                    name = base.slice(0, 60 - suffix.length).trimEnd() + suffix;
                }
                names.add(name.toLowerCase());
                result.push({id: list.id, name, home: list.home !== false, items: [...members]});
            }
            if (added || !target) rows.push({name, action: target ? 'Merge' : 'Add', added});
        }
        const preferencesChanged = restorePreferences && (incoming.some((list, index) =>
            result[index]?.id !== list.id || (categoryIds.has(list.id) && list.home === false)));
        if (restorePreferences) {
            const order = new Map(incoming.map((list, index) => [list.id, index]));
            result.sort((a, b) => order.get(a.id) - order.get(b.id));
        }
        return {lists: result, rows, conflicts, preferencesChanged};
    }

    function libraryRecords(uid, buckets) {
        const byId = new Map();
        let available = false;
        for (const bucket of buckets) {
            if (!uid || bucket?.uid !== uid || !object(bucket.items)) continue;
            available = true;
            for (const [id, item] of Object.entries(bucket.items)) {
                if (!id || item?._id !== id || typeof item.name !== 'string' || typeof item.type !== 'string' ||
                    typeof item.removed !== 'boolean' || typeof item.temp !== 'boolean') continue;
                const previous = byId.get(id);
                if (!previous || (Date.parse(item._mtime) || 0) >= (Date.parse(previous._mtime) || 0)) byId.set(id, item);
            }
        }
        for (const [id, item] of byId) if (item.removed || item.temp) byId.delete(id);
        return {byId, available};
    }

    function parse(raw) {
        try { return JSON.parse(raw); } catch { return null; }
    }

    const pendingStore = new Map(), savedLists = new Map();

    function requestStore(action, uid, extra) {
        return new Promise((resolve, reject) => {
            const requestId = crypto.randomUUID();
            const timeout = setTimeout(() => {
                pendingStore.delete(requestId);
                reject(new Error('Local Library storage did not respond.'));
            }, 5000);
            pendingStore.set(requestId, result => {
                clearTimeout(timeout);
                if (result.error) reject(new Error(result.error));
                else resolve(result);
            });
            try {window.chrome.webview.postMessage(JSON.stringify({id: 1, args: ['fork-library-store',
                {requestId, action, uid, ...extra}]}));}
            catch (error) {clearTimeout(timeout); pendingStore.delete(requestId); reject(error);}
        });
    }

    function loadLists(uid) {
        let entry = savedLists.get(uid);
        if (entry && (!entry.error || Date.now() < entry.retryAt)) return entry;
        entry = {};
        savedLists.set(uid, entry);
        entry.ready = Promise.resolve().then(() => {
            return requestStore('load', uid, {legacy: localStorage.getItem(storageKey(uid))});
        }).then(({record, legacyUnreadable}) => {
            entry.record = record;
            entry.legacyUnreadable = legacyUnreadable === true;
        }).catch(() => {
            entry.error = 'Saved lists could not be read.';
            // The Library polls for changes. Retry transient storage failures
            // after a short cooldown without creating a tight error loop.
            entry.retryAt = Date.now() + 5000;
        }).finally(() => window.dispatchEvent(new Event(changeEvent)));
        return entry;
    }

    function streamRecords(uid, raw) {
        const bucket = parse(raw);
        const records = new Map();
        if (!uid || bucket?.uid !== uid || !Array.isArray(bucket.items)) return records;
        for (const pair of bucket.items) {
            if (!Array.isArray(pair)) continue;
            const [key, record] = pair;
            if (typeof key?.metaId !== 'string' || typeof key.videoId !== 'string' ||
                record?.metaId !== key.metaId || record.videoId !== key.videoId || !object(record.stream) ||
                ![record.type, record.streamTransportUrl, record.metaTransportUrl].every(value => typeof value === 'string' && value))
                continue;
            records.set(JSON.stringify([key.metaId, key.videoId]), record);
        }
        return records;
    }

    async function cachedPlayerLink(record, offset) {
        const input = new Blob([JSON.stringify(record.stream)]).stream().pipeThrough(new CompressionStream('deflate'));
        const bytes = new Uint8Array(await new Response(input).arrayBuffer());
        const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
        const segments = [encoded, record.streamTransportUrl, record.metaTransportUrl, record.type, record.metaId, record.videoId];
        const seconds = Math.floor(Number(offset) / 1000);
        return '#/player/' + segments.map(encodeURIComponent).join('/') + (seconds > 0 ? '?position=' + seconds : '');
    }

    function imdbIds(index) {
        const ids = new Set();
        if (object(index)) {
            for (const [key, entry] of Object.entries(index)) {
                if (!Array.isArray(entry?.['anime-list']) || !entry['anime-list'].length) continue;
                for (const id of key.replace(/^\[|\]$/g, '').split(',').map(value => value.trim())) {
                    if (/^tt\d+$/.test(id)) ids.add(id);
                }
            }
        }
        return ids;
    }

    function automaticCategory(item, ids) {
        return item.type === 'anime' || /^(?:kitsu|mal|anilist|anidb):\d+$/.test(item._id) || ids?.has(item._id)
            ? 'anime' : 'live-action';
    }

    function classifyLists(lists, records, ids) {
        const categories = new Map();
        // Beta 1 stored manual picks in the two built-in lists. Honor them
        // directly, with Anime taking priority if a title was in both.
        for (const category of ['live-action', 'anime']) {
            const list = lists.find(list => list.id === category);
            for (const id of list?.items ?? []) categories.set(id, category);
        }
        const members = new Map(defaults.map(list => [list.id, []]));
        for (const item of records.values()) {
            const category = categories.get(item._id) ?? automaticCategory(item, ids);
            categories.set(item._id, category);
            members.get(category).push(item._id);
        }
        return {categories, lists: lists.map(list => members.has(list.id) ? {...list, items: members.get(list.id)} : list)};
    }

    function moveTitles(lists, ids, destination) {
        const moved = new Set(ids);
        for (const list of lists) {
            if (!categoryIds.has(list.id)) continue;
            list.items = list.items.filter(id => !moved.has(id));
            if (list.id === destination) list.items.push(...moved);
        }
    }

    let animeIndex, nextIndexAttempt = 0, indexRequest;
    function refreshAnimeIndex() {
        if (animeIndex === undefined) {
            const saved = parse(localStorage.getItem(indexKey));
            animeIndex = Array.isArray(saved?.ids) ? new Set(saved.ids) : null;
            if (animeIndex && Number.isFinite(saved.fetchedAt)) nextIndexAttempt = saved.fetchedAt + indexLifetime;
        }
        if (indexRequest || Date.now() < nextIndexAttempt) return;
        // Download a public index in one request. The request carries no
        // Library titles, identifiers, or account information.
        indexRequest = fetch(indexUrl, {credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(10000)})
            .then(async response => {
                if (!response.ok) throw new Error('Anime index is unavailable.');
                const ids = imdbIds(await response.json());
                if (ids.size < 1000) throw new Error('Anime index is incomplete.');
                nextIndexAttempt = Date.now() + indexLifetime;
                animeIndex = ids;
                try {localStorage.setItem(indexKey, JSON.stringify({fetchedAt: Date.now(), ids: [...ids]}));}
                catch { /* Continue with the in-memory index. */ }
                window.dispatchEvent(new Event(changeEvent));
            })
            .catch(() => {nextIndexAttempt = Date.now() + 120000;})
            .finally(() => {indexRequest = null;});
    }

    const playbackCategories = new Map();
    async function catalogPlaybackCategory(id, type) {
        const url = titleMetadataUrl({_id:id, type});
        if (!url) return null;
        const cached = playbackCategories.get(url);
        if (cached?.expires > Date.now()) return cached.request;
        if (playbackCategories.size >= 64) playbackCategories.delete(playbackCategories.keys().next().value);
        const entry = {expires:Date.now() + 120000};
        entry.request = (async () => {
            try {
                const response = await fetch(url, {credentials:'omit', referrerPolicy:'no-referrer',
                    signal:AbortSignal.timeout(3500)});
                if (!response.ok) return null;
                const {meta} = await response.json();
                if (meta?.id !== id || !Array.isArray(meta.genres)) return null;
                const genres = meta.genres.filter(genre => typeof genre === 'string' && genre.trim())
                    .map(genre => genre.trim().toLowerCase());
                if (!genres.length) return null;
                const animated = genres.includes('animation');
                const japanese = typeof meta.country === 'string' && /\bJapan\b/i.test(meta.country);
                const category = genres.includes('anime') || (animated && japanese) ? 'anime' :
                    animated ? null : 'live-action';
                if (category) entry.expires = Date.now() + indexLifetime;
                return category;
            } catch {return null;}
        })();
        playbackCategories.set(url, entry);
        return entry.request;
    }

    function useLocalData(React, fixedUid) {
        const [snapshot, setSnapshot] = React.useState(null);
        React.useEffect(() => {
            let previous;
            const refresh = () => {
                try {
                    const uid = fixedUid === undefined ? accountId(parse(localStorage.getItem('profile'))) : fixedUid;
                    if (uid) refreshAnimeIndex();
                    const entry = uid ? loadLists(uid) : null;
                    const parts = uid ? [uid, entry.record, localStorage.getItem('library'), localStorage.getItem('library_recent'),
                         animeIndex, entry.error, fixedUid ? localStorage.getItem('streams') : null, entry.legacyUnreadable] : [null];
                    if (previous && parts.every((part, index) => part === previous[index])) return;
                    previous = parts;
                    let lists, error = entry?.error;
                    try { lists = decodeLists(parts[1] ?? null); }
                    catch { lists = []; error = 'Saved lists could not be read.'; }
                    const records = libraryRecords(uid, [parse(parts[2]), parse(parts[3])]);
                    const classified = error || !uid ? {lists, categories: new Map()} : classifyLists(lists, records.byId, animeIndex);
                     setSnapshot({uid, error, legacyUnreadable: entry?.legacyUnreadable, editable: Boolean(entry?.record && !error),
                         streams: streamRecords(uid, parts[6]), ...records, ...classified});
                } catch {
                    setSnapshot({uid: fixedUid, lists: [], byId: new Map(), error: 'Local storage is unavailable.'});
                }
            };
            refresh();
            // Hosted core can write to localStorage in this window. The
            // storage event only covers writes from a different window.
            const timer = setInterval(refresh, 750);
            window.addEventListener('storage', refresh);
            window.addEventListener(changeEvent, refresh);
            return () => {
                clearInterval(timer);
                window.removeEventListener('storage', refresh);
                window.removeEventListener(changeEvent, refresh);
            };
        }, [fixedUid]);
        return fixedUid === undefined || snapshot?.uid === fixedUid ? snapshot : null;
    }

    async function changeLists(uid, update) {
        const save = async () => {
            const entry = loadLists(uid);
            await entry.ready;
            if (accountId(parse(localStorage.getItem('profile'))) !== uid)
                throw new Error('The signed-in account changed. Open Library and try again.');
            if (!entry.record) throw new Error(entry.error || 'Saved lists could not be read.');
            for (let attempt = 0; attempt < 2; ++attempt) {
                const lists = decodeLists(entry.record);
                update(lists);
                const result = await requestStore('save', uid, {revision: entry.record.revision, lists});
                entry.record = result.record;
                window.dispatchEvent(new Event(changeEvent));
                if (!result.conflict) return;
                if (accountId(parse(localStorage.getItem('profile'))) !== uid)
                    throw new Error('The signed-in account changed. Open Library and try again.');
            }
            throw new Error('The lists changed in another window. Try again.');
        };
        if (navigator.locks) await navigator.locks.request(storageKey(uid), save);
        else await save();
    }

    function listLink(id) {
        return '#/library?forkList=' + encodeURIComponent(id);
    }

    function routeParams(hash = location.hash) {
        const index = hash.indexOf('?');
        return new URLSearchParams(index < 0 ? '' : hash.slice(index + 1));
    }

    function sortValue(value) {
        return routeParams(value).get('sort')?.toLowerCase();
    }

    function libraryView(hash) {
        const path = hash.split('?')[0];
        const params = routeParams(hash);
        let list = params.get('forkList');
        const forkSort = params.get('forkSort');
        let sort = metadataSorts.has(forkSort) ? forkSort : sortValue(hash);
        // Keep links and browser history from earlier versions usable.
        if (list === 'watched' || list === 'not-watched') {
            sort = list === 'watched' ? 'watched' : 'notwatched';
            list = 'all';
        } else if (!list && sort === 'timeswatched') list = 'most-watched';
        if (sort === 'unwatched') sort = 'notwatched';
        return {path, list: list ?? 'all', sort: sortLabels.has(sort) ? sort : null};
    }

    function libraryRoute(path, list, sort) {
        const query = new URLSearchParams();
        // Use a fork parameter so hosted core only sees its own supported sort values.
        if (sort) query.set(metadataSorts.has(sort) ? 'forkSort' : 'sort', sort);
        if (list) query.set('forkList', list);
        return path + (query.size ? '?' + query : '');
    }

    function itemProps(item) {
        const details = '#/detail/' + encodeURIComponent(item.type) + '/' + encodeURIComponent(item._id);
        const duration = Number(item.state?.duration);
        return {_id: item._id, name: item.name, type: item.type, poster: item.poster,
            background: item.background, altPoster: item.altPoster, alternativePoster: item.alternativePoster,
            posters: item.posters,
            posterShape: ['poster', 'landscape', 'square'].includes(item.posterShape) ? item.posterShape : 'poster',
            watched: Number(item.state?.timesWatched) > 0,
            progress: duration > 0 ? Math.min(100, Math.max(0, 100 * Number(item.state?.timeOffset) / duration || 0)) : 0,
            deepLinks: item.type === 'movie' ? {metaDetailsStreams: details + '/' + encodeURIComponent(item._id)}
                : {metaDetailsVideos: details}};
    }

    function ListDialog({React, mode, lists, count, close, save}) {
        const h = React.createElement;
        const dialog = React.useRef(null);
        const [chosen, setChosen] = React.useState(new Set());
        const [error, setError] = React.useState('');
        const [busy, setBusy] = React.useState(false);
        const submitting = React.useRef(false);
        const create = mode === 'create';
        React.useLayoutEffect(() => {
            const element = dialog.current;
            element.showModal();
            return () => {if (element.open) element.close();};
        }, []);
        const dismiss = () => {
            dialog.current?.close();
            close();
        };
        const submit = async event => {
            event.preventDefault();
            if (submitting.current) return;
            const name = new FormData(event.currentTarget).get('name')?.trim();
            if (create && !name) {setError('Enter a name for your list.'); return;}
            submitting.current = true;
            setBusy(true);
            try {await save(create ? name : chosen); dismiss();}
            catch (failure) {
                setError(failure instanceof Error ? failure.message : 'Could not save your lists.');
                submitting.current = false;
                setBusy(false);
            }
        };
        return h('dialog', {ref: dialog, className: 'fork-list-dialog', 'aria-labelledby': 'fork-list-dialog-title',
            onCancel: event => {event.preventDefault(); if (!submitting.current) dismiss();}},
        h('form', {onSubmit: submit},
            h('h2', {id: 'fork-list-dialog-title'}, create ? 'Create list' : 'Add to list'),
            create ? h('label', null, 'List name', h('input', {name: 'name', type: 'text', required: true, maxLength: 60, autoFocus: true}))
                : h('fieldset', null, h('legend', null, 'Choose lists for ' + count + (count === 1 ? ' title' : ' titles')),
                    lists.map(list => h('label', {key: list.id, className: 'fork-list-choice'},
                        h('input', {type: 'checkbox', checked: chosen.has(list.id), onChange: event => {
                            const checked = event.target.checked;
                            setChosen(old => {
                                const next = new Set(old);
                                if (checked) {
                                    if (categoryIds.has(list.id)) for (const id of categoryIds) next.delete(id);
                                    next.add(list.id);
                                } else next.delete(list.id);
                                return next;
                            });
                        }}), list.name))),
            error && h('p', {role: 'alert'}, error),
            h('div', {className: 'fork-list-dialog-actions'},
                h('button', {type: 'button', disabled: busy, onClick: dismiss}, 'Cancel'),
                h('button', {type: 'submit', disabled: busy || (!create && !chosen.size)}, create ? 'Create' : 'Add'))));
    }

    function ManageLists({React, lists, close, save}) {
        const h = React.createElement;
        const [draft, setDraft] = React.useState(() => lists.map(({id, name, home}) => ({id, name, home: home !== false})));
        const [busy, setBusy] = React.useState(false);
        const [error, setError] = React.useState('');
        const dialog = React.useRef(null);
        React.useEffect(() => { dialog.current?.showModal(); }, []);
        const edit = (id, values) => setDraft(items => items.map(item => item.id === id ? {...item, ...values} : item));
        const move = (index, direction) => setDraft(items => {
            const next = [...items], destination = index + direction;
            [next[index], next[destination]] = [next[destination], next[index]];
            return next;
        });
        return h('dialog', {ref: dialog, className: 'fork-list-dialog', 'aria-label': 'Manage lists',
            onCancel: event => {event.preventDefault(); if (!busy) close();}},
        h('form', {onSubmit: async event => {
            event.preventDefault();
            if (busy) return;
            setBusy(true);
            try { await save(draft); close(); }
            catch (failure) {setError(failure.message); setBusy(false);}
        }},
        h('h2', null, 'Manage lists'),
        h('div', {className: 'fork-list-management'}, draft.map((list, index) =>
            h('div', {key: list.id},
                categoryIds.has(list.id) ? h('strong', null, list.name) : h('input', {type: 'text', required: true,
                    maxLength: 60, disabled: busy, value: list.name, 'aria-label': 'List name',
                    onChange: event => edit(list.id, {name: event.target.value})}),
                h('label', {className: 'fork-list-choice'}, h('input', {type: 'checkbox', checked: list.home, disabled: busy,
                    onChange: event => edit(list.id, {home: event.target.checked})}), 'Show on Home'),
                h('div', {className: 'fork-list-dialog-actions'},
                    h('button', {type: 'button', disabled: busy || index === 0, onClick: () => move(index, -1)}, 'Move up'),
                    h('button', {type: 'button', disabled: busy || index === draft.length - 1, onClick: () => move(index, 1)}, 'Move down'),
                    !categoryIds.has(list.id) && h('button', {type: 'button', disabled: busy,
                        onClick: () => setDraft(items => items.filter(item => item.id !== list.id))}, 'Delete'))))),
        draft.length < lists.length && h('p', null, 'Saving removes the deleted lists. Their titles stay in your Library.'),
        error && h('p', {role: 'alert'}, error),
        h('div', {className: 'fork-list-dialog-actions'},
            h('button', {type: 'button', disabled: busy, onClick: close}, 'Cancel'),
            h('button', {type: 'submit', disabled: busy}, 'Save lists'))));
    }

    function ListBackup({React, close}) {
        const h = React.createElement;
        const ref = React.useRef(null);
        const [busy, setBusy] = React.useState(false);
        const [message, setMessage] = React.useState('');
        const [error, setError] = React.useState('');
        const [preview, setPreview] = React.useState(null);
        React.useEffect(() => { ref.current?.showModal(); }, []);
        const run = async task => {
            setBusy(true);
            setError('');
            setMessage('');
            try { await task(); }
            catch (failure) { setError(failure.message); }
            finally { setBusy(false); }
        };
        const exportFile = () => run(async () => {
            const saved = await window.__stremioForkLists.exportLists();
            if (!saved) throw new Error('Sign in before backing up Library lists.');
            const date = new Date().toISOString().slice(0, 10);
            const backup = {format: 'stremio-expanded-library-lists', ...saved};
            const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2) + '\n'],
                {type: 'application/json'}));
            const link = document.createElement('a');
            link.download = 'Stremio-Expanded-Library-' + date + '.json';
            link.href = url;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 30000);
        });
        const readFile = event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            setPreview(null);
            void run(async () => {
                if (file.size > 8 * 1024 * 1024) throw new Error('This backup is too large.');
                const saved = parse(await file.text());
                if (saved?.format !== 'stremio-expanded-library-lists')
                    throw new Error('Choose a Stremio 6 Expanded Library backup.');
                setPreview(await window.__stremioForkLists.previewImport(saved));
            });
        };
        const restore = () => run(async () => {
            await preview.apply();
            setPreview(null);
            setMessage('Library lists restored.');
        });
        return h('dialog', {ref, className: 'fork-list-dialog', 'aria-label': 'Back up and restore lists',
            onCancel: event => { event.preventDefault(); if (!busy) close(); }},
        h('h2', null, 'Back up and restore lists'),
        h('p', null, 'Save your lists, memberships and manual Anime or Live Action choices to a file.'),
        h('div', {className: 'fork-list-dialog-actions'},
            h('button', {type: 'button', disabled: busy, onClick: exportFile}, 'Export lists'),
            h('label', null, 'Choose backup to restore ',
                h('input', {type: 'file', accept: '.json,application/json', disabled: busy, onChange: readFile}))),
        preview && h('div', {className: 'fork-list-management'},
            h('h3', null, 'Restore preview'),
            h('p', null, 'Restoring adds to the lists on this device. List IDs take priority when matching lists.'),
            preview.rows.length ? h('ul', null, preview.rows.map((row, index) =>
                h('li', {key: index}, row.action + ' ' + row.name + ' \u00b7 ' + row.added + ' new memberships'))) :
                !preview.preferencesChanged && h('p', null, 'This backup has no new lists or memberships.'),
            preview.preferencesChanged && h('p', null, 'Restore Home visibility and list order.'),
            preview.conflicts > 0 && h('p', null, 'Kept ' + preview.conflicts + ' conflicting manual category choices on this device.'),
            h('button', {type: 'button', disabled: busy || (!preview.rows.length && !preview.preferencesChanged), onClick: restore}, 'Restore lists')),
        error && h('p', {role: 'alert'}, error),
        message && h('p', {role: 'status'}, message),
        h('div', {className: 'fork-list-dialog-actions'},
            h('button', {type: 'button', disabled: busy, onClick: close}, 'Done')));
    }

    const menuHandlers = new WeakMap();

    function LibraryLists({React, Nav, LibItem, notifications, styles, navProps, body, uid}) {
        const h = React.createElement;
        const data = useLocalData(React, uid);
        const [hash, setHash] = React.useState(location.hash);
        const [selection, setSelection] = React.useState({key: '', ids: new Set()});
        const [dialog, setDialog] = React.useState(null);
        const [notice, setNotice] = React.useState('');
        React.useEffect(() => {
            const changed = () => setHash(location.hash);
            window.addEventListener('hashchange', changed);
            return () => window.removeEventListener('hashchange', changed);
        }, []);
        const lists = data?.lists ?? newDefaults();
        const {path, list: activeId, sort} = libraryView(hash);
        const active = lists.find(list => list.id === activeId);
        const mostWatched = activeId === 'most-watched';
        const watchFilter = sort === 'notwatched' ? false : sort === 'watched' ? true : null;
        const typeFilter = parseType(path.split('/')[2] ?? '');
        const [toolbar, content] = body.props.children;
        const [dropdown, sorting] = toolbar.props.children;
        const cards = Array.isArray(content?.props?.children) ?
            content.props.children.filter(card => card?.type === LibItem && typeof card.props._id === 'string') : [];
        const liveCards = new Map(cards.map(card => [card.props._id, card]));
        const metadataSort = metadataSorts.has(sort);
        const needsLocalLibrary = Boolean(active || mostWatched || watchFilter !== null || metadataSort);
        const localMode = needsLocalLibrary && data?.available === true;
        const canEdit = data?.editable === true;
        const selectionKey = path + '|' + activeId + '|' + watchFilter;
        React.useEffect(() => {
            setSelection(previous => previous.key === selectionKey ? previous : {key: selectionKey, ids: new Set()});
            setDialog(null);
        }, [selectionKey]);
        const selected = new Set();
        if (selection.key === selectionKey) {
            for (const id of selection.ids) {
                const saved = data?.byId.get(id);
                const watched = liveCards.get(id)?.props.watched ?? (Number(saved?.state?.timesWatched) > 0);
                if ((!data?.available || saved) && (!active || active.items.includes(id)) &&
                    (watchFilter === null || Boolean(watched) === watchFilter)) selected.add(id);
            }
        }

        const add = ids => {setNotice(''); setDialog({mode: 'add', ids: [...ids]});};
        const decorate = card => {
            const id = card.props._id;
            const category = data?.categories?.get(id) ?? automaticCategory(card.props, animeIndex);
            const destination = category === 'anime' ? 'live-action' : 'anime';
            const saved = data?.byId.get(id);
            const cached = !card.props.deepLinks?.player && data?.streams?.get(JSON.stringify([id, saved?.state?.video_id]));
            const handle = event => {
                if (event.value === 'fork-play-cached' && cached) {
                    const currentHash = location.hash;
                    cachedPlayerLink(cached, saved.state?.timeOffset).then(link => {
                        if (location.hash === currentHash && accountId(parse(localStorage.getItem('profile'))) === uid)
                            location.hash = link;
                    }).catch(() => setNotice('The saved source could not be opened.'));
                } else if (event.value === 'fork-add-to-list') add(selected.has(id) ? selected : [id]);
                else if (event.value === 'fork-move-category') {
                    changeLists(uid, lists => moveTitles(lists, [id], destination)).catch(error => setNotice(error.message));
                }
                else if (event.value === 'fork-remove-from-list' && active) {
                    changeLists(uid, lists => {
                        const list = lists.find(list => list.id === active.id);
                        if (list) list.items = list.items.filter(member => member !== id);
                    }).catch(error => setNotice(error.message));
                } else card.props.optionOnSelect?.(event);
            };
            if (canEdit || cached)
                menuHandlers.set(handle, {cached, destination: canEdit ? destination : null, removable: canEdit && active && !categoryIds.has(active.id)});
            return React.cloneElement(card, {key: id, optionOnSelect: handle,
                'data-fork-list-selected': selected.has(id) || undefined,
                onClick: event => {
                    if (canEdit && event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
                        event.preventDefault();
                        const next = new Set(selected);
                        if (next.has(id)) next.delete(id); else next.add(id);
                        setSelection({key: selectionKey, ids: next});
                    } else card.props.onClick?.(event);
                }});
        };
        const customOptions = lists.filter(list => !categoryIds.has(list.id))
            .map(list => ({value: listLink(list.id), label: list.name}));
        const nativeLabel = (value, fallback) => sorting.props.options.find(option => sortValue(option.value) === value)?.label ?? fallback;
        const orderOptions = Array.from(sortLabels, ([value, label]) => ({value, label}));
        const quick = [{value: listLink('all'), label: 'All'},
            ...defaults.map(list => ({value: listLink(list.id), label: list.name})),
            {value: listLink('most-watched'), label: nativeLabel('timeswatched', 'Most Watched')}];
        const typeOptions = dropdown.props.options.map(option => ({...option,
            value: option.value.replace(/^stremio:\/\/+/, '#/').replace(/^\/library/, '#/library').split('?')[0]}));
        // The hosted chip retains its initial handler, so read the current route on selection.
        const selectList = React.useCallback(value => {
            const current = libraryView(location.hash);
            const list = routeParams(value).get('forkList');
            const sort = list === 'most-watched' && current.list !== list &&
                current.sort !== 'watched' && current.sort !== 'notwatched' && !metadataSorts.has(current.sort) ? null : current.sort;
            location.hash = libraryRoute(current.path, list, sort);
        }, []);
        const customValue = customOptions.find(option => option.value === listLink(activeId))?.value;
        const dropdownClass = dropdown.props.className;
        const header = React.cloneElement(toolbar, {'data-fork-library-toolbar': ''},
            React.cloneElement(dropdown, {className: dropdownClass + ' fork-library-sort',
                options: orderOptions, value: sort ?? (mostWatched ? undefined : 'lastwatched'),
                title: mostWatched && !sort ? 'Sort by' : undefined, onSelect: value => {
                    const current = libraryView(location.hash);
                    location.hash = libraryRoute(current.path, current.list, value);
                }}),
            React.cloneElement(dropdown, {className: dropdownClass + ' fork-library-type',
                options: typeOptions, value: path, onSelect: value => {
                const current = libraryView(location.hash);
                location.hash = libraryRoute(value, current.list, current.sort);
            }}),
            React.cloneElement(sorting, {options: quick, selected: [listLink(activeId)], onSelect: selectList}),
            customOptions.length > 0 && React.cloneElement(dropdown, {className: dropdownClass + ' fork-library-custom',
                options: customOptions, value: customValue,
                title: customValue ? undefined : 'Custom lists', onSelect: selectList}),
            h('div', {className: 'fork-list-toolbar-actions'},
                selected.size > 0 && h('button', {type: 'button', onClick: () => add(selected)}, 'Add to list (' + selected.size + ')'),
                h('button', {type: 'button', disabled: !canEdit, onClick: () => {setNotice(''); setDialog({mode: 'create'});}}, 'Create list'),
                h('button', {type: 'button', disabled: !canEdit,
                    onClick: () => setDialog({mode: 'manage', lists})}, 'Manage lists'),
                h('button', {type: 'button', disabled: !canEdit,
                    onClick: () => setDialog({mode: 'backup'})}, 'Back up lists')));

        const items = data?.byId ?? new Map();
        let matches = [];
        if (localMode) {
            const ids = active ? active.items : [...new Set([...items.keys(), ...liveCards.keys()])];
            matches = ids.map(id => {
                const original = liveCards.get(id);
                const saved = items.get(id);
                return original || (saved ? h(LibItem, {...itemProps(saved), notifications, removable: true, detailsVideosFirst: true}) : null);
            }).filter(card => card && (!typeFilter || card.props.type === typeFilter) &&
                (!mostWatched || Boolean(card.props.watched)) &&
                (watchFilter === null || Boolean(card.props.watched) === watchFilter));
        }
        const metadata = new Map(), requests = new Set();
        if (localMode && metadataSort) {
            for (const {props} of matches) {
                const saved = titleMetadata(items.get(props._id)), live = titleMetadata(props);
                const rating = live.rating ?? saved.rating;
                const releaseDate = live.releaseDate ?? saved.releaseDate;
                const exactDate = releaseDate !== null && releaseDate % 10000 !== 0;
                const url = rating === null || !exactDate ? titleMetadataUrl(props) : null;
                if (url) requests.add(url);
                metadata.set(props._id, {rating, releaseDate, exactDate, url});
            }
        }
        const {lookup, loading} = useTitleMetadata(React, JSON.stringify([...requests].sort()));
        let view = content;
        if (localMode) {
            const date = card => Date.parse(items.get(card.props._id)?.state?.lastWatched) || 0;
            const times = card => Number(items.get(card.props._id)?.state?.timesWatched) || 0;
            const name = (a, b) => a.props.name.localeCompare(b.props.name);
            if (metadataSort) {
                for (const [id, {rating, releaseDate, exactDate, url}] of metadata) {
                    const fetched = lookup?.read(url);
                    metadata.set(id, {rating: rating ?? fetched?.rating,
                        releaseDate: exactDate ? releaseDate : fetched?.releaseDate ?? releaseDate});
                }
                matches.sort((a, b) => compareMetadata(metadata.get(a.props._id), metadata.get(b.props._id), sort) || name(a, b));
            } else if (sort === 'namereverse') matches.sort((a, b) => name(b, a));
            else if (sort === 'name') matches.sort(name);
            else if (mostWatched && sort !== 'lastwatched') matches.sort((a, b) => times(b) - times(a) || name(a, b));
            else matches.sort((a, b) => date(b) - date(a) || name(a, b));
            view = matches.length ? h('div', {key: hash, className: styles['meta-items-container']}, matches.map(decorate))
                : h('p', {className: 'fork-list-notice', role: 'status'}, active && !active.items.length ? 'This list is empty.' :
                    data?.available || liveCards.size ? 'No matching titles.' : 'Waiting for the saved Library…');
        } else if (cards.length) view = React.cloneElement(content, null, cards.map(decorate));

        return h(Nav, navProps, React.cloneElement(body, null, header,
            loading && h('p', {className: 'fork-list-notice', role: 'status'}, 'Looking up ratings and release dates...'),
            needsLocalLibrary && data && !data.available && !data.error &&
                h('p', {className: 'fork-list-notice', role: 'status'}, 'Showing the standard Library while saved title information is unavailable.'),
            view,
            (data?.error || notice) && h('p', {className: 'fork-list-notice', role: 'alert'}, data?.error || notice),
            data?.legacyUnreadable && h('p', {className: 'fork-list-notice', role: 'status'},
                'Older Library lists could not be imported. Your current lists are available.'),
            dialog?.mode === 'manage' && h(ManageLists, {React, lists: dialog.lists, close: () => setDialog(null),
                save: async draft => {
                    const initial = new Map(dialog.lists.map(list => [list.id, list]));
                    await changeLists(uid, current => {
                        const byId = new Map(current.map(list => [list.id, list]));
                        const ordered = draft.flatMap(list => {
                            const saved = byId.get(list.id), original = initial.get(list.id);
                            if (!saved) return [];
                            return [{...saved, name: list.name === original.name ? saved.name : list.name.trim(),
                                home: list.home === (original.home !== false) ? saved.home : list.home}];
                        });
                        ordered.push(...current.filter(list => !initial.has(list.id)));
                        const names = ordered.map(list => list.name.trim().toLowerCase());
                        if (names.includes('') || new Set(names).size !== names.length)
                            throw new Error('Give each list a distinct name.');
                        current.splice(0, current.length, ...ordered);
                    });
                    if (active && !draft.some(list => list.id === active.id))
                        location.hash = libraryRoute(path, 'all', sort);
                }}),
            dialog?.mode === 'backup' && h(ListBackup, {React, close: () => setDialog(null)}),
            dialog && (dialog.mode === 'create' || dialog.mode === 'add') && h(ListDialog, {React, mode: dialog.mode, lists, count: dialog.ids?.length,
                close: () => setDialog(null), save: async value => {
                    let created;
                    await changeLists(uid, lists => {
                        if (dialog.mode === 'create') {
                            if (lists.some(list => list.name.toLowerCase() === value.toLowerCase()))
                                throw new Error('A list with that name already exists.');
                            created = {id: crypto.randomUUID(), name: value, items: []};
                            lists.push(created);
                        } else {
                            const category = [...value].find(id => categoryIds.has(id));
                            if (category) moveTitles(lists, dialog.ids, category);
                            for (const list of lists) if (!categoryIds.has(list.id) && value.has(list.id))
                                list.items = [...new Set([...list.items, ...dialog.ids])];
                        }
                    });
                    if (created) location.hash = libraryRoute(path, created.id, sort);
                    else setSelection({key: selectionKey, ids: new Set()});
                }})));
    }

    function parseType(type) {
        try { return decodeURIComponent(type); } catch { return type; }
    }

    function HomeLists({React, boardProps, children}) {
        const h = React.createElement;
        const data = useLocalData(React);
        if (!data?.uid || !data.lists.length) return h('div', boardProps, ...children);
        const rows = children.flat().filter(Boolean);
        const featured = rows.findIndex(row => {
            const catalog = row.props?.catalog;
            const title = catalog?.name || row.props?.title;
            return typeof title === 'string' && /^featured(?:\s*[-–]\s*movies?|\s+movies?)?$/i.test(title.trim()) &&
                (catalog?.type === 'movie' || /movies?/i.test(title));
        });
        const template = rows.find(row => row.props?.catalog?.content?.type === 'Ready' && row.props.itemComponent);
        const lists = data.lists.filter(list => list.home !== false).map(list => {
            const items = list.items.map(id => data.byId.get(id)).filter(Boolean).map(itemProps);
            const href = listLink(list.id);
            if (template) return h(template.type, {key: list.id, className: template.props.className,
                title: list.name, catalog: {items, deepLinks: {library: href}}, itemComponent: template.props.itemComponent,
                message: items.length ? null : 'This list is empty.'});
            return h('section', {key: list.id, className: 'fork-list-notice'}, h('h2', null, h('a', {href}, list.name)),
                items.length ? h('ul', null, items.map(item => h('li', {key: item._id}, h('a',
                    {href: item.deepLinks.metaDetailsVideos ?? item.deepLinks.metaDetailsStreams}, item.name)))) : h('p', null, 'This list is empty.'));
        });
        // Keep the hosted Board's direct child indices intact for catalog
        // loading. Lists live inside the slot occupied by Featured Movies.
        const after = featured >= 0 ? featured : rows.length - 1;
        const output = rows.map((row, index) => index === after
            ? h('div', {key: 'fork-home-list-slot', 'data-fork-home-lists': ''}, row, lists)
            : React.cloneElement(row, {key: 'fork-board-' + index}));
        if (after < 0) output.push(h('div', {key: 'fork-home-list-slot', 'data-fork-home-lists': ''}, lists));
        return h('div', boardProps, output);
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {decodeLists, libraryRecords, itemProps, imdbIds, classifyLists, moveTitles, streamRecords,
            cachedPlayerLink, previewListImport, titleMetadata, compareMetadata, createTitleLookup};
        return;
    }
    if (window.top !== window.self || !window.chrome?.webview || window.__stremioForkLists ||
        location.origin !== 'https://web.stremio.com') return;
    window.addEventListener('pagehide', () => titleLookup?.flush());
    let libraryLayoutChanged = false;
    window.__stremioForkLists = {
        async playbackCategory(id, type) {
            const uid = accountId(parse(localStorage.getItem('profile')));
            if (uid) {
                const entry = loadLists(uid);
                await entry.ready;
                if (accountId(parse(localStorage.getItem('profile'))) !== uid) return null;
                if (entry.record) {
                    try {
                        const lists = decodeLists(entry.record);
                        const manual = defaults.find(({id: category}) =>
                            lists.find(list => list.id === category)?.items.includes(id));
                        if (manual) return manual.id;
                    } catch { /* Classify automatically if the stored lists are unreadable. */ }
                }
            }
            if (automaticCategory({_id:id, type}, animeIndex) === 'anime') return 'anime';
            if (!/^tt\d+$/.test(id)) return null;
            refreshAnimeIndex();
            if (animeIndex?.has(id)) return 'anime';
            const catalog = await catalogPlaybackCategory(id, type);
            if (accountId(parse(localStorage.getItem('profile'))) !== uid) return null;
            if (animeIndex?.has(id)) return 'anime';
            return catalog;
        },
        async exportLists() {
            const uid = accountId(parse(localStorage.getItem('profile')));
            if (!uid) return null;
            const entry = loadLists(uid);
            await entry.ready;
            if (!entry.record || accountId(parse(localStorage.getItem('profile'))) !== uid)
                throw new Error('Your saved lists are unavailable. Open Library and try again.');
            return {version: 1, lists: decodeLists(entry.record).map(({id, name, items, home}) => ({id, name, items, home}))};
        },
        async previewImport(saved) {
            const uid = accountId(parse(localStorage.getItem('profile')));
            if (!uid) throw new Error('Sign in before importing Library lists.');
            const entry = loadLists(uid);
            await entry.ready;
            if (!entry.record || accountId(parse(localStorage.getItem('profile'))) !== uid)
                throw new Error('Your saved lists are unavailable.');
            const revision = entry.record.revision;
            const preview = previewListImport(decodeLists(entry.record), saved);
            return {rows: preview.rows, conflicts: preview.conflicts, preferencesChanged: preview.preferencesChanged,
                apply: () => changeLists(uid, current => {
                    if (entry.record.revision !== revision)
                        throw new Error('Your lists changed. Open the backup again to refresh the preview.');
                    current.splice(0, current.length, ...preview.lists);
                })};
        },
        hasListRoute() {
            const params = routeParams();
            return /^#\/library(?:\/[^/?]*)?\?/.test(location.hash) &&
                (params.has('forkList') || metadataSorts.has(params.get('forkSort')) ||
                    ['watched', 'notwatched', 'unwatched', 'timeswatched'].includes(sortValue(location.hash)));
        },
        library(React, Nav, LibItem, notifications, styles, profile, navProps, body) {
            const uid = accountId(profile);
            const toolbar = Array.isArray(body?.props?.children) ? body.props.children[0]?.props?.children : null;
            const supported = Array.isArray(toolbar) &&
                Array.isArray(toolbar[0]?.props?.options) &&
                toolbar[0].props.options.every(option => typeof option?.value === 'string') &&
                Array.isArray(toolbar[1]?.props?.options) &&
                toolbar[1].props.options.every(option => typeof option?.value === 'string');
            if (libraryLayoutChanged !== Boolean(uid && !supported)) {
                libraryLayoutChanged = Boolean(uid && !supported);
                queueMicrotask(showCompatibilityNotice);
            }
            if (!uid || !supported) return null;
            return React.createElement(LibraryLists, {key: uid, React, Nav, LibItem, notifications, styles, navProps, body, uid});
        },
        menu(options, handler) {
            const menu = menuHandlers.get(handler);
            if (!menu) return options;
            const result = [...options];
            if (menu.cached) result.unshift({value: 'fork-play-cached', label: 'Play'});
            if (menu.destination) {
                const destination = defaults.find(list => list.id === menu.destination).name;
                result.push({value: 'fork-add-to-list', label: 'Add to list'},
                    {value: 'fork-move-category', label: 'Move to ' + destination});
            }
            if (menu.removable) result.push({value: 'fork-remove-from-list', label: 'Remove from this list'});
            return result;
        },
        home(React, boardProps, ...children) {
            return React.createElement(HomeLists, {React, boardProps, children});
        }
    };
    window.chrome.webview.addEventListener('message', event => {
        const message = typeof event.data === 'string' ? parse(event.data) : event.data;
        const [name, result] = Array.isArray(message?.args) ? message.args : [];
        if (name !== 'fork-library-store-result' || !result) return;
        const receive = pendingStore.get(result.requestId);
        pendingStore.delete(result.requestId);
        receive?.(result);
    });
    function showCompatibilityNotice() {
        if (!document.body) return;
        const hash = location.hash || '#/';
        const inLibrary = /^#\/library(?:[/?]|$)/.test(hash);
        const unavailable = (window.__stremioForkCustomListsPatched === false &&
            (inLibrary || /^#\/(?:\?|$)/.test(hash))) || (libraryLayoutChanged && inLibrary);
        const existing = document.getElementById('fork-list-compatibility');
        if (!unavailable) existing?.remove();
        else if (!existing) {
            const notice = document.createElement('div');
            notice.id = 'fork-list-compatibility';
            notice.setAttribute('role', 'status');
            notice.textContent = 'Custom lists are temporarily unavailable because the web interface changed. Your saved lists are still on this device.';
            document.body.append(notice);
        }
    }
    window.addEventListener('stremio-fork-compatibility', showCompatibilityNotice);
    window.addEventListener('hashchange', showCompatibilityNotice);
    document.addEventListener('DOMContentLoaded', showCompatibilityNotice, {once: true});
    showCompatibilityNotice();
    setTimeout(() => {
        try {if (accountId(parse(localStorage.getItem('profile')))) refreshAnimeIndex();}
        catch { /* Storage errors are shown when the Library opens. */ }
    }, 0);
    const style = document.createElement('style');
    style.textContent = `
        .fork-list-toolbar-actions {display:flex;flex:none;gap:.5rem;margin-left:auto;padding-left:.75rem}
        .fork-list-toolbar-actions button,.fork-list-dialog button {
            border:1px solid #7272c2;border-radius:.75rem;padding:.55rem .85rem;
            color:var(--primary-foreground-color,#fff);background:var(--modal-background-color,#222635);
            font:inherit;white-space:nowrap;cursor:pointer;
        }
        .fork-list-toolbar-actions button:disabled,.fork-list-dialog button:disabled {opacity:.5;cursor:default}
        .fork-list-toolbar-actions button:focus-visible,.fork-list-dialog :focus-visible {outline:2px solid #aaaaf0;outline-offset:-2px}
        .fork-list-dialog {width:min(28rem,calc(100vw - 2rem));max-height:calc(100vh - 2rem);overflow:auto;
            margin:auto;padding:1.25rem;border:1px solid #7272c2;border-radius:.75rem;
            color:var(--primary-foreground-color,#fff);background:var(--modal-background-color,#222635)}
        .fork-list-dialog::backdrop {background:#000a}
        .fork-list-dialog h2 {margin:0 0 1rem}
        .fork-list-dialog label {display:block}
        .fork-list-dialog input[type="text"] {display:block;width:100%;padding:.55rem;color:inherit;
            border:1px solid #7272c2;border-radius:.5rem;background:#0004}
        .fork-list-dialog fieldset {min-width:0;border:0;padding:0;max-height:45vh;overflow:auto}
        .fork-list-choice {padding:.35rem;overflow-wrap:anywhere}
        .fork-list-choice input {appearance:auto!important;display:inline-block!important;position:static!important;
            opacity:1!important;width:1rem!important;height:1rem!important;margin-right:.5rem;accent-color:#7272c2}
        .fork-list-dialog-actions {display:flex;justify-content:flex-end;gap:.5rem;margin-top:1rem}
        .fork-list-notice {padding:1rem 1.5rem;color:var(--primary-foreground-color,#fff)}
        #fork-list-compatibility {position:fixed;bottom:1rem;left:1rem;right:1rem;z-index:20;padding:.75rem 1rem;
            border:1px solid #e6ae60;border-radius:.75rem;background:#222635;color:#fff}
        [data-fork-list-selected] [class*="poster-container-"] {outline:3px solid #aaaaf0;outline-offset:-3px}
        /* The first and last focus rings should follow the shared menu's corners. */
        [class^="multiselect-menu-"] > [class^="dropdown-"] > [role="option"]:first-child:focus-visible {
            border-start-start-radius:inherit;border-start-end-radius:inherit
        }
        [class^="multiselect-menu-"] > [class^="dropdown-"] > [role="option"]:last-child:focus-visible {
            border-end-start-radius:inherit;border-end-end-radius:inherit
        }
        [data-fork-home-lists] {overflow:visible}
        [data-fork-library-toolbar] {flex-wrap:wrap;gap:.65rem}
        [class*="library-container-"] [class*="library-content-"] [data-fork-library-toolbar][class] > [class*="select-input-container-"] {
            margin-right:0
        }
        [class*="library-container-"] [class*="library-content-"] [data-fork-library-toolbar][class] > [class*="multiselect-menu-"] {
            flex:0 1 auto;min-width:8.5rem;max-width:100%
        }
        [class*="library-container-"] [class*="library-content-"] [data-fork-library-toolbar][class] > [class*="chips-"] {
            flex:0 1 auto;width:auto;min-width:0;height:auto;flex-wrap:wrap
        }
        .fork-list-toolbar-actions {flex-wrap:wrap;padding-left:0;max-width:100%}`;
    if (document.head) document.head.append(style);
    else document.addEventListener('DOMContentLoaded', () => document.head.append(style), {once: true});
})();
