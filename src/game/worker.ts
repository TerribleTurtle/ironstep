import { startSimWorker } from '../engine/runtime/workerRuntime.ts';
import { createSwarmSim } from './sim/swarmSim.ts';

startSimWorker(createSwarmSim());
