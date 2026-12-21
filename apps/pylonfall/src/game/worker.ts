import { startSimWorker } from '@terribleturtles/ironstep/runtime';
import { createSwarmSim } from './sim/swarmSim.ts';

startSimWorker(createSwarmSim());
