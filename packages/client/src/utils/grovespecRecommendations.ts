// Story 61.13: the GroveSpec next-step derivation lives in @hammoc/shared (the methodology tools
// recommend exactly what the next-step card shows); this module keeps the client import path.
export {
  computeGrovespecBacklogTotal,
  computeGrovespecNextSteps,
  detectTreeGateKind,
  getGrovespecMilestone,
  getGrovespecSchedulingProblem,
  getGrovespecSealedGate,
  grovespecTreeSealed,
  treeGateOpen,
  type GrovespecBlockedNode,
  type GrovespecEscalation,
  type GrovespecNextStepsResult,
  type GrovespecNodeRecommendation,
  type GrovespecPhase,
  type GrovespecPlanKind,
  type GrovespecRecommendation,
  type GrovespecSpecialRecommendation,
  type GrovespecStuckGate,
  type GrovespecTreeGateKind,
} from '@hammoc/shared';
