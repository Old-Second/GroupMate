/** Bound the wait even when a host operation ignores cancellation. */
export async function awaitMemoryOperation(pending, signal) {
    let stop = () => undefined;
    const aborted = new Promise((_resolve, reject) => {
        stop = () => reject(new DOMException('Aborted', 'AbortError'));
        if (signal.aborted)
            stop();
        else
            signal.addEventListener('abort', stop, { once: true });
    });
    try {
        return await Promise.race([pending, aborted]);
    }
    finally {
        signal.removeEventListener('abort', stop);
    }
}
