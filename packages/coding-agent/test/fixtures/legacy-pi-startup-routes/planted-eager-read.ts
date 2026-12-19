// A configuration read at module evaluation, as an import-time startup reader would run one.
import { plantedConfigRead } from "./plants";

plantedConfigRead();
