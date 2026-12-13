/** Bound a read or host receipt wait. Never race a durable mutation or resend on abort. */
export async function awaitMemoryOperation(signal, start) {
    if (signal.aborted)
        throw new DOMException('Aborted', 'AbortError');
    let stop;
    const aborted = new Promise((_resolve, reject) => {
        stop = () => reject(new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', stop, { once: true });
    });
    try {
        // Invoke synchronously after registration, including a reentrant abort or throw.
        const pending = new Promise(resolve => resolve(start()));
        const value = await Promise.race([pending, aborted]);
        if (signal.aborted)
            throw new DOMException('Aborted', 'AbortError');
        return value;
    }
    finally {
        signal.removeEventListener('abort', stop);
    }
}
