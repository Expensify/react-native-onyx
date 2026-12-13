// React Native runs setImmediate as a microtask, which would end the batch before the rest of an Onyx.update arrives. A zero timeout fires right after the current task.
function scheduleWriteFlush(callback: () => void) {
    setTimeout(callback, 0);
}

export default scheduleWriteFlush;
