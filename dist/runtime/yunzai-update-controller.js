import { updateCommandMessage } from './UpdateCommandPolicy.js';
import { groupMateRelease } from './host/loaded-release.js';
export async function handleUpdateCommand(input, read = groupMateRelease.read) {
    if (!input.isMaster)
        return false;
    const release = read();
    await input.reply(updateCommandMessage({
        isMaster: true,
        version: release?.version ?? '',
        commit: release?.commit ?? null
    }));
    return false;
}
