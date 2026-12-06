import https from 'node:https';
import { lookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
const parser = fileURLToPath(new URL('./feed_parser.py',import.meta.url));
const reserved = new BlockList();
for (const [address, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],
  ['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]]) {
  reserved.addSubnet(address,prefix,'ipv4');
}
const agent = 'NewsPaperReader';
function publicLookup(hostname, options, callback) {
  lookup(hostname,{family:4},(error,address,family) => {
    if (error) return callback(error);
    if (reserved.check(address,'ipv4')) return callback(new Error('ARTICLE_ADDRESS_DENIED'));
    callback(null,address,family);
  });
}

function readHttps(url, limit) {
  return new Promise((resolve,reject) => {
    const req=https.get(url,{ family:4, lookup:publicLookup, autoSelectFamily:false, agent:false,
      headers:{'User-Agent':agent},signal:AbortSignal.timeout(5000) }, async response => {
      try {
        if (response.statusCode !== 200) {
          response.destroy();
          return resolve({status:response.statusCode,location:response.headers.location,text:''});
        }
        const chunks=[]; let size=0;
        for await (const chunk of response) {
          size+=chunk.length;
          if (size>limit) throw new Error('ARTICLE_SIZE_LIMIT');
          chunks.push(chunk);
        }
        resolve({status:200,text:new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))});
      } catch(error) {reject(error);}
    });
    req.on('error',reject);
  });
}

// Conservative robots policy: apply disallows from both applicable groups.
// Decline ambiguous wildcards/delays instead of fetching a disallowed page.
export function canRead(robots, url) {
  let agents=[], rulesStarted=false;
  const path=decodeURIComponent(url.pathname+url.search);
  for(const line of robots.split(/\r?\n/)) {
    const entry=/^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(line.split('#')[0]);
    if (!entry) continue;
    const field=entry[1].toLowerCase(), value=entry[2];
    if(field==='user-agent'){
      if(rulesStarted) agents=[];
      rulesStarted=false; agents.push(value.toLowerCase());
      continue;
    }
    rulesStarted=true;
    if(!agents.some(name=>name==='*' || (name && agent.toLowerCase().includes(name)))) continue;
    if(field==='crawl-delay' && !(Number(value)<=1)) return false;
    if(field==='disallow' && value){
      const rule=decodeURIComponent(value);
      const pattern=rule.endsWith('$') ? rule.slice(0,-1) : rule;
      const parts = pattern.split('*');
      if (!path.startsWith(parts[0])) continue;
      let offset = parts[0].length;
      let matched = true;
      for (const part of parts.slice(1)) {
        const position = path.indexOf(part,offset);
        if (position < 0) { matched = false; break; }
        offset = position + part.length;
      }
      if (matched && (!rule.endsWith('$') || (parts.length > 1 ? path.endsWith(parts.at(-1)) : offset === path.length))) return false;
    }
  }
  return true;
}

export function publisherReader(feeds,{ read=readHttps, pause=delay }={}) {
  const lastRequest=new Map(), policies=new Map();
  async function request(url,limit) {
    const remaining=(lastRequest.get(url.host)??0)+1000-Date.now();
    if(remaining>0) await pause(remaining);
    lastRequest.set(url.host,Date.now());
    return read(url,limit);
  }
  return async (job, sourceUrls) => {
    const fallback = status => ({kind:'EXCERPT',text:job.text,status});
    if(job.kind==='BODY') return {kind:'BODY',text:job.text,status:'FEED_BODY'};
    const hosts = new Set(feeds.filter(feed=>sourceUrls.includes(feed.url)).flatMap(feed=>feed.articleHosts ?? []));
    const allowed = url => url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      !isIP(url.hostname) && !url.hostname.startsWith('[') && hosts.has(url.hostname);
    try {
      let url=new URL(job.url);
      for (let hop=0; hop<=5; hop++) {
        if (!allowed(url)) return fallback(hop ? 'ARTICLE_REDIRECT_DENIED' : 'FEED_EXCERPT');
        let policy=policies.get(url.origin);
        if(!policy || policy.until<=Date.now()){
          const robots=await request(new URL('/robots.txt',url),256000);
          if(![200,404,410].includes(robots.status)) return fallback('ROBOTS_UNAVAILABLE');
          policy={text:robots.text,until:Date.now()+3600000}; policies.set(url.origin,policy);
        }
        if(!canRead(policy.text,url)) return fallback('ROBOTS_DENIED');
        const page=await request(url,2*1024*1024);
        if ([301,302,303,307,308].includes(page.status) && page.location) {
          url = new URL(page.location,url);
          continue;
        }
        if(page.status!==200) return fallback('BODY_UNAVAILABLE');
        const child=exec('python3',[parser,'article'],{timeout:4000,maxBuffer:100000});
        child.child.stdin.on('error',()=>{});
        child.child.stdin.end(page.text);
        const {stdout}=await child;
        const body=JSON.parse(stdout);
        return body ? {kind:'BODY',text:body,status:'ARTICLE_BODY'} : fallback('BODY_UNAVAILABLE');
      }
      return fallback('ARTICLE_REDIRECT_LIMIT');
    } catch {return fallback('BODY_UNAVAILABLE');}
  };
}
