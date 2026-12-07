import { createConnection } from 'node:net';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const local = name => fileURLToPath(new URL(name,import.meta.url));
export function isEntry(url) {
  return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(url);
}

async function endpoint() {
  const path = resolve(process.env.NEWS_DB || join(homedir(),'Library/Application Support/news-paper-trading/news.sqlite'));
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  const canonical = await realpath(path).catch(async()=>resolve(await realpath(dirname(path)),path.slice(path.lastIndexOf('/')+1)));
  const key = createHash('sha256').update(canonical).digest('hex').slice(0,20);
  const dir = join('/tmp','news-paper-engine-'+process.getuid());
  await mkdir(dir,{recursive:true,mode:0o700});
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('엔진 통신 디렉터리 권한 오류');
  return join(dir,key);
}

async function connect(path) {
  return new Promise((accept,reject)=>{
    const socket = createConnection(path);
    socket.once('error',reject);
    socket.once('connect',()=>{ socket.removeListener('error',reject); accept(socket); });
  });
}

export async function engineRequest(script,args,pair) {
  const base = await endpoint(), path = base+'.sock';
  let socket;
  for (let i=0; i<100; i++) {
    try { socket = await connect(path); break; }
    catch (error) {
      if (!['ENOENT','ECONNREFUSED'].includes(error.code)) throw error;
      if (i === 0 || i === 40) {
        const owner = spawn('python3',[local('owner.py'),base+'.lock',process.execPath,local('server.js'),path],
          {detached:true,stdio:'ignore'});
        owner.on('error',()=>{});
        owner.unref();
      }
      await delay(50);
    }
  }
  if (!socket) throw new Error('계좌 엔진을 시작할 수 없습니다. Node 및 Python 3 설치를 확인하세요.');
  const config = process.env.NEWS_CONFIG && resolve(process.env.NEWS_CONFIG);
  const auth = Object.fromEntries(['TOSS_CLIENT_ID','TOSS_CLIENT_SECRET','TOSS_ACCESS_TOKEN']
    .filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
  socket.write(JSON.stringify({script,args,pair,config,auth})+'\n');
  let data = '';
  socket.setEncoding('utf8');
  for await (const chunk of socket) data += chunk;
  if (!data) throw new Error('엔진 연결 종료. 주문 내역에서 처리 상태를 확인하세요.');
  const result = JSON.parse(data);
  if (result.error) throw new Error(result.error);
  return result;
}

export async function runCLI(script,args) {
  if (script === 'connection' && args[0] === 'verify-input') {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const result = await engineRequest(script,args,JSON.parse(input));
    console.log(JSON.stringify(result.value));
    return;
  }
  if (script === 'connection' && args[0] === 'keep-alive') {
    for (;;) {
      try { await engineRequest(script,args); }
      catch (error) { console.error(error.message); }
      // An engine from a previous installation may still be shutting down.
      await delay(95000);
    }
  }
  const watching = args[0] === 'watch';
  do {
    try {
      const result = await engineRequest(script,watching ? ['run',...args.slice(1)] : args);
      console.log(JSON.stringify(result.value,null,2));
      if (result.failed && !watching) process.exitCode = 1;
    } catch (error) {
      if (!watching) throw error;
      console.error(error.message);
    }
    if (watching) await delay(script === 'news' ? 300000 : 15000);
  } while (watching);
}
