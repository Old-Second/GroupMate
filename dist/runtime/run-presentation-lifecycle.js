export function createRunPresentationLifecycle(input) {
    let startedRunId;
    let settledStatus = null;
    let indicator = null;
    let settlePromise;
    return Object.freeze({
        async onRunStarted(started) {
            if (startedRunId !== undefined)
                return;
            startedRunId = started.runId;
            const outbound = await input.outboundFactory.forTarget(input.route.sessionAddress);
            if (settledStatus !== null)
                return;
            const shown = await input.pending.show({
                runRef: started.runRef,
                outbound,
                profile: input.profile,
                enabled: input.pendingEnabled
            });
            if (settledStatus !== null) {
                try {
                    await shown?.dismiss(settledStatus);
                }
                catch { /* best-effort dismiss after race */ }
                return;
            }
            indicator = shown;
            input.progress.attach(Object.freeze({
                runId: started.runId,
                runRef: started.runRef,
                requestKind: input.route.requestKind === 'legacy_unknown'
                    ? 'recovered_legacy_plain_text'
                    : input.route.requestKind,
                observationPolicy: started.observationPolicy,
                resume: started.progressResume ?? Object.freeze({
                    attempts: 0,
                    seenStages: Object.freeze([])
                }),
                outbound,
                indicator
            }));
        },
        async onRunSettled(settled) {
            if (startedRunId === undefined || settled.runId !== startedRunId)
                return;
            if (settledStatus === null)
                settledStatus = settled.status === 'paused' ? 'paused' : 'terminal';
            if (settlePromise === undefined) {
                settlePromise = (async () => {
                    try {
                        await indicator?.dismiss(settledStatus ?? 'terminal');
                    }
                    catch { /* best-effort dismiss */ }
                    try {
                        await input.progress.drain(settled.runId);
                    }
                    catch { /* best-effort drain */ }
                    try {
                        input.progress.detach(settled.runId);
                    }
                    catch { /* best-effort detach */ }
                })();
            }
            await settlePromise;
        }
    });
}
