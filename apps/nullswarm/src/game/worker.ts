import { startSimWorker } from '@terribleturtles/ironstep/runtime';
import { nullSwarmCommandsPayloadEqual } from './sim/config.ts';
import { createNullSwarmSim } from './sim/nullSwarmSim.ts';

startSimWorker(createNullSwarmSim(), {
  commandComparator: nullSwarmCommandsPayloadEqual,
});
