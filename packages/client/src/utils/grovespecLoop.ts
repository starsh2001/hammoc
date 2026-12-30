// ISSUE-193: the GroveSpec loop derivation lives in @hammoc/shared (the G2 accessory module offers
// the same loop buttons on the glasses); this module keeps the client import path.
export {
  buildGrovespecNextLoopScript,
  computeGrovespecLoopState,
  type GrovespecLoopBranch,
  type GrovespecLoopState,
  type GrovespecWaitingItem,
} from '@hammoc/shared';
