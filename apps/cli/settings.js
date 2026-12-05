import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { newsConfigPaths } from '../../src/news/runtime.js';

const { base, editable } = newsConfigPaths();
const source = fileURLToPath(new URL('../macos/Settings.swift', import.meta.url));
const child = spawn('/usr/bin/swift', [source, base instanceof URL ? fileURLToPath(base) : resolve(base), resolve(editable)], { stdio:'inherit' });
child.on('error', () => { console.error('macOS 개발자 명령줄 도구의 Swift가 필요합니다.'); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
