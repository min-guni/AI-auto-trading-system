import { createServer } from 'node:net';
import { chmod, unlink } from 'node:fs/promises';
import { news } from '../../apps/cli/news.js';
import { trade } from '../../apps/cli/trade.js';
import { checkConnection, invalidateToken } from '../adapters/toss.js';
import { profile } from '../news/runtime.js';
import { once } from 'node:events';

const path = process.argv[2];
const running = new Map();
async function dispatch({script,args,pair,config,signal}) {
  if (!Array.isArray(args) || !args.every(x=>typeof x === 'string')) throw new Error('명령 형식 오류');
  if (script === 'connection') {
    if (args[0] === 'keep-alive') {
      if (!signal.aborted) await once(signal,'abort');
      return {value:true};
    }
    if (args[0] === 'invalidate') { invalidateToken(); return {value:true}; }
    if (args[0] === 'verify-input' && !(pair?.client_id?.trim() && pair?.client_secret?.trim())) throw new Error('두 키를 입력하세요.');
    if (!['verify-input','check'].includes(args[0])) throw new Error('연결 명령 오류');
    return {value:await checkConnection(args[0] === 'verify-input' ? pair : undefined)};
  }
  const commands = {news,trade};
  if (!Object.hasOwn(commands,script)) throw new Error('엔진 명령 오류');
  const shared = ['news','trade'].includes(script) && ['run','collect','analyze'].includes(args[0]);
  const key = JSON.stringify([script,config]);
  if (shared && running.has(key)) throw new Error('같은 작업이 이미 진행 중입니다.');
  if (shared) running.set(key,true);
  try { return await commands[script](args); }
  finally { if (shared) running.delete(key); }
}

await unlink(path).catch(error=>{if (error.code !== 'ENOENT') throw error;});
let timer, clients=0;
function idle() {
  clearTimeout(timer);
  if (!clients) timer=setTimeout(()=>server.close(),90000);
}
const server = createServer(socket=>{
  clients++;
  clearTimeout(timer);
  socket.on('error',()=>{});
  let buffer='';
  socket.setEncoding('utf8');
  const receive = async chunk=>{
    buffer+=chunk;
    if (buffer.length > 65536) { socket.destroy(); return; }
    if (!buffer.includes('\n')) return;
    socket.removeListener('data',receive);
    const controller = new AbortController();
    socket.once('close',()=>controller.abort());
    let result;
    try {
      const request = JSON.parse(buffer);
      const context = {...request,signal:controller.signal};
      result = await profile.run(context,()=>dispatch(context));
    }
    catch (error) { result = {error:error.message}; }
    if (!socket.destroyed) socket.end(JSON.stringify(result,(_,v)=>typeof v === 'bigint' ? String(v) : v));
  };
  socket.on('data',receive);
  socket.once('close',()=>{clients--; idle();});
});
server.listen(path,async()=>{await chmod(path,0o600); idle();});
