(() => {
    'use strict';
    if (window !== window.top || location.origin !== 'https://web.stremio.com' || !window.chrome?.webview) return;

    const smallerSizes = [25, 50];
    const readCueSize = /25\*parseInt\(([$\w]+(?:\.sheet\.cssRules\[0\]\.style|\(\))\.fontSize),10\)/g;
    const writeCueSize = /Math\.floor\((Math\.max\(0,parseInt\([$\w]+,10\)\)\/25)\)\+"vmin"/g;

    function wrapSubtitleMenu(factory, sizes, nativeMinimum) {
        const wrapped = function (module, exports, require) {
            let SizeStepper;
            const scoped = new Proxy(require, {apply(target, owner, args) {
                const React = Reflect.apply(target, owner, args);
                if (typeof React?.createElement !== 'function' || typeof React.useRef !== 'function') return React;
                return {...React, createElement(type, props, ...children) {
                    if (props?.label !== 'SIZE' || props.unit !== '%' || props.step !== 25)
                        return React.createElement(type, props, ...children);
                    SizeStepper ??= function SubtitleSizeStepper(props) {
                        const latest = React.useRef(props);
                        React.useLayoutEffect(() => {latest.current = props;}, [props]);
                        const onChange = React.useCallback(requested => {
                            const {value, onChange: apply} = latest.current;
                            // Preserve the native upper steps, including its in-player 225% step.
                            if (value >= nativeMinimum && requested >= nativeMinimum) return apply(requested);
                            if (requested < value) apply(sizes.findLast(size => size < value) ?? sizes[0]);
                            if (requested > value) apply(sizes.find(size => size > value) ?? value);
                        }, []);
                        return React.createElement(type, {...props, onChange});
                    };
                    return React.createElement(SizeStepper, props, ...children);
                }};
            }});
            return factory.call(this, module, exports, scoped);
        };
        wrapped.toString = () => factory.toString();
        return wrapped;
    }

    function install(require) {
        const modules = Object.entries(require.m).map(([id, factory]) => ({id, factory, source: factory.toString()}));
        const constants = modules.filter(({source}) => source.includes('SUBTITLES_SIZES:[') &&
            source.includes('DEFAULT_SUBTITLES_LANGUAGE:'));
        const menus = modules.filter(({source}) => source.includes('.SUBTITLES_SIZES') &&
            source.includes('label:"SIZE"') && source.includes('onExtraSubtitlesSizeChanged:'));
        const renderers = modules.filter(({source}) => source.includes('name:"HTMLVideo"') && source.includes('::cue'));
        if (constants.length !== 1 || menus.length !== 1 || renderers.length !== 1) return false;

        const [renderer] = renderers;
        if ([...renderer.source.matchAll(readCueSize)].length !== 1 || [...renderer.source.matchAll(writeCueSize)].length !== 1)
            return false;
        // Keep fractional vmin in the HTML fallback and round only the displayed percentage.
        const updated = renderer.source.replace(readCueSize, (_, size) => 'Math.round(25*parseFloat(' + size + '))')
            .replace(writeCueSize, (_, size) => size + '+"vmin"');
        const render = Function(`"use strict";return (${updated.replace(/^\d+\(/, 'function(')});`)();
        render.toString = () => updated;

        const sizes = require(constants[0].id)?.SUBTITLES_SIZES;
        if (!Array.isArray(sizes) || !sizes.length || !sizes.every(Number.isFinite) || Object.isFrozen(sizes)) return false;
        const nativeMinimum = sizes.find(size => size > smallerSizes.at(-1)) ?? sizes.at(-1);
        sizes.splice(0, sizes.length, ...new Set([...smallerSizes, ...sizes].sort((a, b) => a - b)));
        require.m[renderer.id] = render;
        require.m[menus[0].id] = wrapSubtitleMenu(menus[0].factory, sizes, nativeMinimum);
        return true;
    }

    (window.webpackChunkstremio ||= []).push([['expanded-subtitle-sizes'], {}, require => {
        try {window.__stremioExpandedSubtitleSizes = install(require);}
        catch (error) {console.error('Subtitle size compatibility check failed.', error);}
    }]);
})();
