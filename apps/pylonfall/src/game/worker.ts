import { startSimWorker } from '@terribleturtles/ironstep/runtime';
import { createInspectableSwarmSim } from './sim/inspect.ts';

startSimWorker(createInspectableSwarmSim());
