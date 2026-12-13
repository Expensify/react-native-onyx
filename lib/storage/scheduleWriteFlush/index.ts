let channel: MessageChannel | undefined;
let pendingCallback: (() => void) | undefined;

function scheduleWriteFlush(callback: () => void) {
    if (typeof window === 'undefined' || typeof MessageChannel !== 'function') {
        setTimeout(callback, 0);
        return;
    }

    // Browsers clamp nested timers to 4 ms and throttle them to once per second or slower in background tabs. Messages are not throttled.
    if (!channel) {
        channel = new MessageChannel();
        channel.port1.onmessage = () => {
            const flush = pendingCallback;
            pendingCallback = undefined;
            flush?.();
        };
    }
    pendingCallback = callback;
    channel.port2.postMessage(undefined);
}

export default scheduleWriteFlush;
