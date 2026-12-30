// ISSUE-193: the BMad loop derivation lives in @hammoc/shared (the G2 accessory module offers the
// same loop button on the glasses); this module keeps the client import path.
export { buildBmadAutoLoopScript, computeBmadLoopState, type BmadLoopBranch, type BmadLoopState } from '@hammoc/shared';
