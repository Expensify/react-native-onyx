/**
 * Selector caches hold results built from the stored data, so `Onyx.clear` empties them together with the cache.
 * Selectors are created at module scope and live as long as the app, so they register once and never unregister.
 */
const clearCallbacks = new Set<() => void>();

function registerSelectorCache(clear: () => void): void {
    clearCallbacks.add(clear);
}

function clearSelectorCaches(): void {
    for (const clear of clearCallbacks) {
        clear();
    }
}

export {registerSelectorCache, clearSelectorCaches};
