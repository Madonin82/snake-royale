import { buildAIPlan } from '../planner';
import { AIBrain, BrainProfile } from '../types';
import { CONSTRICTOR_PROFILE } from './constrictor';

export const V4_PROFILE: BrainProfile = {
  ...CONSTRICTOR_PROFILE,
  maxSimDepth: 6,
  beamCandidates: 4,
  chainCap: { ...CONSTRICTOR_PROFILE.chainCap, HARD: 6 },
  chainRouteBonus: 30,
  chainLockMinEats: 2,
  earlyTokenBonus: 60,
  routeEndLibertyMargin: 2,
  routeEndExitPenalty: 250,
  coveragePenalty: 120,
};

export const v4Brain: AIBrain = {
  id: 'v4',
  label: 'V4',
  profile: V4_PROFILE,
  plan: args => buildAIPlan(args, V4_PROFILE),
};
