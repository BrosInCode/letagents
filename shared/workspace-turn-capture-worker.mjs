import { parentPort, workerData } from 'node:worker_threads';
import { captureSettledTurn, captureWorkspaceTree, compareSettledTurn } from './workspace-turn-capture.mjs';

// Only filesystem/Git observation leaves the daemon. Authority and persistence
// remain with the caller, which waits for this immutable boundary before ACK.
// No operation waits for a remote: the caller's queue is held while one runs.
const operations = { begin: captureWorkspaceTree, settle: captureSettledTurn, compare: compareSettledTurn };
try {
  parentPort.postMessage({ result: await operations[workerData.operation](...workerData.args) });
} catch {
  parentPort.postMessage({ error: 'Workspace observation failed.' });
}
