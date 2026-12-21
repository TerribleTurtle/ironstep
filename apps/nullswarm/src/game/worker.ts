import { startSimWorker } from '@terribleturtles/ironstep/runtime';
import { createNullSwarmSim } from './sim/nullSwarmSim.ts';

startSimWorker(createNullSwarmSim());
