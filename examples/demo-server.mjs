// SuperLyX Workbench - an offline example transport for the production UI.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';
const base=path.dirname(fileURLToPath(import.meta.url));
const assets=path.resolve(base,'../workbench/src/ui/assets');
const index=await readFile(path.join(assets,'simple.html'));
const local=await readFile(path.join(base,'decay-note/current.tex'),'utf8');
const prior=await readFile(path.join(base,'decay-note/baseline.tex'),'utf8');
const next=await readFile(path.join(base,'decay-note/candidate.tex'),'utf8');
const chart=await readFile(path.join(base,'decay-note/response.svg'),'utf8');
const lyx=await readFile(path.join(base,'decay-note/notebook.lyx'),'utf8');
const note='Decay of a pulse | Synthetic teaching project\n\n1. Inspect the article and its figure.\n2. Compare two proposed time constants.\n3. Use the common ancestor to decide which wording to keep.\n\nThe remote-side project in this walkthrough is an in-memory fixture.\nNo real data, account, cloud service or credentials are involved.\n';
const sha=(b)=>createHash('sha256').update(b).digest('hex');
const localFiles={'notebook.lyx':lyx,'article.tex':local,'figures/response.svg':chart,'notes.txt':note};
const remoteFiles={'article.tex':next,'figures/response.svg':chart,'notes.txt':note};
const allowedAssets=new Set(['simple.css','simple.js','simple-conflict.js','simple-conflict-carryover.js','simple-conflict-continuation.js','simple-sync-settings.js','conflict-state.js','transfer-result.js']);
const mime={'.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8'};
const projectId='pulse-decay';let resolved=false, resolvedText=local;
const project=()=>({projectId,name:'脉冲衰减实验笔记 · 离线示例', conflicts:resolved?0:1,canonicalLyxPath:'demo/pulse-decay/notebook.lyx',rootTexFile:'article.tex',versionTimestamps:{lyxModifiedAt:'2026-01-10T10:00:00Z'}});
const conflict={conflictId:'decay-time',id:'decay-time',kind:'fixture',paths:['article.tex'],status:'open'};
const side=content=>({content,bytes:Buffer.byteLength(content),encoding:'UTF-8',digest:sha(content)});
const deny=(r,code=405,msg='This local demonstration does not perform that operation.')=>json(r,{error:{code:'OFFLINE_DEMO',message:msg}},code);
function reply(r,b,type,code=200){r.writeHead(code,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'"});r.end(b)}
function json(r,x,code=200){reply(r,JSON.stringify(x),'application/json; charset=utf-8',code)}
const app=http.createServer(async(req,res)=>{
 try{
   if(!/^127\.0\.0\.1:\d+$/.test(req.headers.host||''))return deny(res,403);
   if(req.headers.origin&&req.headers.origin!=='http://'+req.headers.host)return deny(res,403);
   const u=new URL(req.url,'http://'+req.headers.host), p=u.pathname, method=req.method;
   if(method==='GET' && p==='/')return reply(res,index,'text/html; charset=utf-8');
   if(method==='GET' && p.startsWith('/assets/')){const f=p.slice(8);if(allowedAssets.has(f))return reply(res,await readFile(path.join(assets,f)),mime[path.extname(f)]);}
   if(method==='GET' && p==='/api/session')return json(res,{sessionId:'offline-demo'});
   if(method==='GET' && p==='/api/projects')return json(res,{projects:[project()],activeProjectId:projectId});
   const prefix='/api/projects/'+projectId;
   if(!p.startsWith(prefix+'/'))return deny(res,404);
   const endpoint=p.slice(prefix.length);
   const files=u.searchParams.get('layer')==='working'?remoteFiles:localFiles;
   if(method==='GET'&&endpoint==='/sources')return json(res,{files:Object.entries(files).map(([name,content])=>({path:name,size:Buffer.byteLength(content),digest:sha(content),encoding:'UTF-8',previewKind:name.endsWith('.svg')?'image':'text'}))});
   if(method==='GET'&&endpoint==='/source'){const key=u.searchParams.get('path');return Object.hasOwn(files,key)?json(res,side(files[key])):deny(res,404)}
   if(method==='GET'&&endpoint==='/source/preview'&&u.searchParams.get('path')==='figures/response.svg')return reply(res,chart,'image/svg+xml; charset=utf-8');
   if(method==='POST'&&endpoint==='/sync/compatibility-check')return json(res,{compatible:false,checkedAt:null,issues:[{label:'离线样例没有远端凭据'}]});
   if(method==='GET'&&endpoint==='/conflicts')return json(res,{conflicts:resolved?[]:[conflict]});
   if(method==='GET'&&endpoint==='/conflicts/decay-time/workshop'&&!resolved)return json(res,{conflict,canonicalReview:{path:'article.tex',baseline:side(prior),current:side(resolvedText),candidate:side(next),leftLabel:'当前手稿',rightLabel:'待审候选',reviewable:true}});
   // Deliberately do not implement writeback. A draft selection lives in the real UI;
   // even a user who clicks Publish cannot send anything outside this process.
   return deny(res);
 }catch{if(!res.headersSent)deny(res,500);else res.end();}
});
const port=Number(process.argv[2]||0); if(!Number.isInteger(port)||port<0||port>65535)throw Error('Port must be an integer (0–65535).');
app.listen(port,'127.0.0.1',()=>console.log('http://127.0.0.1:'+app.address().port+'/'));
