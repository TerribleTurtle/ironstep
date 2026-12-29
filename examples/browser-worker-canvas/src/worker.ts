import { startSimWorker } from '@terribleturtles/ironstep/runtime';
import { FieldSim } from './sim/fieldSim.js';

startSimWorker(new FieldSim());
