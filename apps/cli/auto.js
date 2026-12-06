import {runCLI} from '../../src/application/client.js';

await Promise.all([runCLI('news',['watch']),runCLI('trade',['watch'])]);
