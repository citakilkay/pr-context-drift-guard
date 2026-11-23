// The bundle's entry point, kept apart from main.ts so tests can import main.ts without running it.
import { main } from './main.ts';

await main();
