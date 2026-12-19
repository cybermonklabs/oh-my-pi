// A TOML parse at module evaluation, as an import-time startup reader would parse bunfig.toml.
import { plantedTomlParse } from "./plants";

plantedTomlParse();
